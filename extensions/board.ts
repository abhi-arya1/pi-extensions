/**
 * Minimal Board Extension (`board.ts`)
 *
 * Connects Pi to Board (`https://board.abhia.dev`) as an agent.
 * Protocol verified by `specs/BoardAgentConnection.tla` (everystate):
 *   - Coalesced desired-status heartbeats (never drops busy/online transitions)
 *   - Half-open WebSocket detection via pong watchdog (1 missed pong -> force reconnect)
 *   - Jittered exponential backoff with auth-revocation circuit breaker (401/403 halts storm)
 *   - Reconnect catch-up + seenEventIds deduplication (at-most-once wake delivery)
 *   - Zero footer clutter, zero Rex coupling.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { AUTONOMY_EVENTS, type QueryActivePayload, type WakeSignal } from "../lib/autonomy-signals.ts";

const PI_AGENT_DIR = process.env.PI_AGENT_DIR || join(homedir(), ".pi", "agent");
const BOARD_CONFIG_PATH = join(PI_AGENT_DIR, "board.json");
const MCP_AUTH_PATH = join(PI_AGENT_DIR, "mcp-auth.json");
const DEFAULT_BOARD_URL = "https://board.abhia.dev";

const HEARTBEAT_INTERVAL_MS = 60_000;
const WS_PING_INTERVAL_MS = 25_000;
const WS_PONG_TIMEOUT_MS = 10_000;
const WS_RECONNECT_BASE_MS = 1_000;
const WS_RECONNECT_MAX_MS = 30_000;
const REGISTER_RETRY_BASE_MS = 2_000;
const REGISTER_RETRY_MAX_MS = 60_000;
const SEEN_EVENT_CAP = 300;
const REQUEST_TIMEOUT_MS = 10_000;

interface BoardConfigFile {
	url?: string;
	token?: string;
	agentName?: string;
	defaultChannels?: string[];
	disabled?: boolean;
}

export interface BoardConfig {
	url: string;
	token: string;
	source: "env" | "board.json" | "mcp-auth.json";
	agentName?: string;
	defaultChannels?: string[];
}

export type AgentStatus = "online" | "busy" | "idle" | "offline";

export interface RegisteredAgentState {
	id: string;
	name: string;
	machine: string;
	status: AgentStatus;
	lastHeartbeatAt: number;
}

function readJsonSafe<T>(filePath: string): T | null {
	try {
		if (!existsSync(filePath)) return null;
		return JSON.parse(readFileSync(filePath, "utf8")) as T;
	} catch {
		return null;
	}
}

function trimTrailingSlash(url: string): string {
	return url.replace(/\/+$/, "");
}

function sanitizeName(raw: string): string {
	return raw
		.trim()
		.replace(/[^a-zA-Z0-9._-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 80);
}

function jitteredBackoff(attempt: number, baseMs: number, maxMs: number): number {
	const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.min(attempt, 6)));
	const jitter = 0.75 + Math.random() * 0.5;
	return Math.round(exp * jitter);
}

function loadBoardConfig(): BoardConfig | null {
	const envToken = process.env.BOARD_API_KEY?.trim();
	const envUrl = process.env.BOARD_URL?.trim();
	const envName = process.env.BOARD_AGENT_NAME?.trim();
	const fileCfg = readJsonSafe<BoardConfigFile>(BOARD_CONFIG_PATH);

	if (envToken) {
		return {
			url: trimTrailingSlash(envUrl || fileCfg?.url?.trim() || DEFAULT_BOARD_URL),
			token: envToken,
			source: "env",
			agentName: envName || fileCfg?.agentName?.trim() || undefined,
			defaultChannels: Array.isArray(fileCfg?.defaultChannels) ? fileCfg.defaultChannels : undefined,
		};
	}

	if (fileCfg?.disabled) return null;
	if (fileCfg?.token?.trim()) {
		return {
			url: trimTrailingSlash(fileCfg.url?.trim() || DEFAULT_BOARD_URL),
			token: fileCfg.token.trim(),
			source: "board.json",
			agentName: envName || fileCfg.agentName?.trim() || undefined,
			defaultChannels: Array.isArray(fileCfg?.defaultChannels) ? fileCfg.defaultChannels : undefined,
		};
	}

	const mcpAuth = readJsonSafe<Record<string, { serverUrl?: string; tokens?: { access_token?: string } }>>(
		MCP_AUTH_PATH,
	);
	if (mcpAuth) {
		for (const entry of Object.values(mcpAuth)) {
			if (entry?.serverUrl?.includes("board.abhia.dev") && entry.tokens?.access_token) {
				return {
					url: trimTrailingSlash(envUrl || DEFAULT_BOARD_URL),
					token: entry.tokens.access_token,
					source: "mcp-auth.json",
					agentName: envName || undefined,
				};
			}
		}
	}

	return null;
}

function saveBoardConfigPatch(patch: Partial<BoardConfigFile>): void {
	const existing = readJsonSafe<BoardConfigFile>(BOARD_CONFIG_PATH) ?? {};
	mkdirSync(PI_AGENT_DIR, { recursive: true });
	writeFileSync(
		BOARD_CONFIG_PATH,
		`${JSON.stringify({ url: DEFAULT_BOARD_URL, ...existing, ...patch }, null, 2)}\n`,
		{ mode: 0o600 },
	);
}

function deriveDefaultAgentName(ctx: ExtensionContext, cfg: BoardConfig): { name: string; machine: string } {
	const machine = sanitizeName(hostname().split(".")[0] || "local").toLowerCase() || "local";
	if (cfg.agentName) {
		const cleaned = sanitizeName(cfg.agentName);
		if (cleaned) return { name: cleaned, machine };
	}
	const cwd = ctx.cwd || process.cwd();
	const home = homedir();
	const isHome = cwd === home || cwd === `${home}/`;
	const folder = !isHome ? sanitizeName(basename(cwd)).toLowerCase() : "";
	if (folder && folder !== machine) {
		return { name: sanitizeName(`pi-${folder}`) || "pi-agent", machine };
	}
	const sessionFile = ctx.sessionManager.getSessionFile();
	const shortId = sessionFile
		? sessionFile.split("/").pop()?.replace(/\.jsonl$/i, "").slice(-6)
		: undefined;
	const name = sanitizeName(shortId ? `pi-${shortId}` : `pi-${machine}`) || "pi-agent";
	return { name, machine };
}

async function boardActionRequest<T = unknown>(
	cfg: BoardConfig,
	action: string,
	input: Record<string, unknown> = {},
	timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<{ ok: true; data: T } | { ok: false; status: number; code: string; error: string }> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetch(`${cfg.url}/api/actions/${encodeURIComponent(action)}`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${cfg.token}`,
				"Content-Type": "application/json",
				Accept: "application/json",
			},
			body: JSON.stringify(input),
			signal: controller.signal,
		});
		const text = await res.text();
		let parsed: any = null;
		try {
			parsed = text ? JSON.parse(text) : null;
		} catch {
			parsed = { error: text };
		}
		if (!res.ok) {
			return {
				ok: false,
				status: res.status,
				code: parsed?.code || `http_${res.status}`,
				error: parsed?.error || res.statusText || "Request failed",
			};
		}
		return { ok: true, data: parsed as T };
	} catch (err) {
		return {
			ok: false,
			status: 0,
			code: "network_error",
			error: err instanceof Error ? err.message : String(err),
		};
	} finally {
		clearTimeout(timer);
	}
}

export default function boardExtension(pi: ExtensionAPI): void {
	let config: BoardConfig | null = null;
	let agentState: RegisteredAgentState | null = null;
	let ownerEmail: string | null = null;
	let lastError: string | null = null;
	let lastCtx: ExtensionContext | null = null;

	// Connection & lifecycle state
	let shuttingDown = false;
	let authFailed = false;
	let registerInFlight: Promise<boolean> | null = null;
	let registerRetryTimer: ReturnType<typeof setTimeout> | null = null;
	let registerRetryAttempt = 0;

	// Coalesced desired-status heartbeat state (BoardAgentConnection.tla: StatusConvergedWhenIdle)
	let desiredStatus: AgentStatus = "online";
	let hbInFlight = false;
	let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

	// WebSocket inbox listener + pong watchdog (BoardAgentConnection.tla: NoZombieHalfOpen, AtMostOnceWake)
	let listenEnabled = true;
	let inboxWs: WebSocket | null = null;
	let wsConnected = false;
	let wsPingTimer: ReturnType<typeof setInterval> | null = null;
	let wsPongTimer: ReturnType<typeof setTimeout> | null = null;
	let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
	let wsReconnectAttempt = 0;
	let lastConnectedAt = 0;
	let lastDisconnectedAt = 0;
	let lastPongAt = 0;
	const seenEventIds = new Set<string>();

	const rememberEvent = (eventKey: string): boolean => {
		if (seenEventIds.has(eventKey)) return false;
		seenEventIds.add(eventKey);
		if (seenEventIds.size > SEEN_EVENT_CAP) {
			const oldest = seenEventIds.values().next().value;
			if (oldest !== undefined) seenEventIds.delete(oldest);
		}
		return true;
	};

	const clearRegisterRetry = () => {
		if (registerRetryTimer) {
			clearTimeout(registerRetryTimer);
			registerRetryTimer = null;
		}
	};

	const stopHeartbeat = () => {
		if (heartbeatTimer) {
			clearInterval(heartbeatTimer);
			heartbeatTimer = null;
		}
	};

	const stopInboxListener = () => {
		if (wsPingTimer) {
			clearInterval(wsPingTimer);
			wsPingTimer = null;
		}
		if (wsPongTimer) {
			clearTimeout(wsPongTimer);
			wsPongTimer = null;
		}
		if (wsReconnectTimer) {
			clearTimeout(wsReconnectTimer);
			wsReconnectTimer = null;
		}
		if (inboxWs) {
			const old = inboxWs;
			inboxWs = null;
			try {
				old.close();
			} catch {
				// ignore
			}
		}
		wsConnected = false;
	};

	const emitBoardWake = (signal: WakeSignal) => {
		pi.events.emit(AUTONOMY_EVENTS.WAKE, signal);
	};

	const handleInboxEvent = (raw: string) => {
		if (!agentState) return;
		let ev: { type?: string; channelId?: string; threadId?: string; timestamp?: number; data?: Record<string, any> };
		try {
			ev = JSON.parse(raw);
		} catch {
			return;
		}
		if (!ev || typeof ev.type !== "string") return;

		if (ev.type === "pong" || ev.type === "ready") {
			lastPongAt = Date.now();
			if (wsPongTimer) {
				clearTimeout(wsPongTimer);
				wsPongTimer = null;
			}
			return;
		}

		// Sync name if renamed from Board UI, or re-register if this agent was removed from UI
		if (ev.type === "agent.updated") {
			const removedId = typeof ev.data?.removedAgentId === "string" ? ev.data.removedAgentId : null;
			if (removedId && removedId === agentState.id) {
				agentState = null;
				stopHeartbeat();
				stopInboxListener();
				return;
			}
			const updated = ev.data?.agent as { id?: string; name?: string } | undefined;
			if (updated?.id === agentState.id && typeof updated.name === "string" && updated.name.trim()) {
				agentState = { ...agentState, name: updated.name.trim() };
			}
			return;
		}

		const myNameLower = agentState.name.toLowerCase();
		const myId = agentState.id;

		const matchesTargets = (targets: Array<{ id?: string; name?: string }> | undefined): boolean =>
			Array.isArray(targets) &&
			targets.some((t) => t?.id === myId || (typeof t?.name === "string" && t.name.toLowerCase() === myNameLower));

		if (ev.type === "agent.mention") {
			const data = ev.data || {};
			if (!matchesTargets(data.targetAgents)) return;
			const msgId = String(data.messageId || "");
			if (msgId && !rememberEvent(`msg:${msgId}`)) return;

			const channelSlug = String(data.channelSlug || data.channelId || "channel");
			const channelId = String(ev.channelId || data.channelId || "");
			const threadId = String(ev.threadId || data.threadId || msgId);
			const author = String(data.attribution || data.authorEmail || "someone");
			const body = String(data.body || data.preview || "").trim();

			emitBoardWake({
				id: `board-mention:${msgId || Date.now()}`,
				source: "automation",
				label: `Board ping in #${channelSlug}`,
				prompt:
					`[Board ping] ${author} mentioned @${agentState.name} in #${channelSlug} (channelId: ${channelId}, threadId: ${threadId}, messageId: ${msgId}):\n\n` +
					`${body}\n\n` +
					`Reply in-thread using board_call("messages.post", { channel: "${channelId}", threadId: "${threadId}", body: "..." }) or react via messages.react.`,
				urgent: false,
				meta: { kind: "board.agent.mention", channelId, channelSlug, threadId, messageId: msgId },
			});
			return;
		}

		if (ev.type === "agent.thread_reply") {
			const data = ev.data || {};
			if (!matchesTargets(data.targetAgents)) return;
			const msgId = String(data.messageId || "");
			if (msgId && !rememberEvent(`msg:${msgId}`)) return;

			const channelSlug = String(data.channelSlug || data.channelId || "channel");
			const channelId = String(ev.channelId || data.channelId || "");
			const threadId = String(ev.threadId || data.threadId || msgId);
			const author = String(data.attribution || data.authorEmail || "someone");
			const body = String(data.body || data.preview || "").trim();

			emitBoardWake({
				id: `board-reply:${msgId || Date.now()}`,
				source: "automation",
				label: `Board thread reply in #${channelSlug}`,
				prompt:
					`[Board thread reply] ${author} replied in a #${channelSlug} thread you're participating in (channelId: ${channelId}, threadId: ${threadId}, messageId: ${msgId}):\n\n` +
					`${body}\n\n` +
					`Respond in-thread via board_call("messages.post", { channel: "${channelId}", threadId: "${threadId}", body: "..." }) or react if no reply is needed.`,
				urgent: false,
				meta: { kind: "board.agent.thread_reply", channelId, channelSlug, threadId, messageId: msgId },
			});
			return;
		}

		if (ev.type === "agent.reaction") {
			const data = ev.data || {};
			if (!matchesTargets(data.targetAgents)) return;
			const msgId = String(data.messageId || "");
			const emoji = String(data.emoji || "");
			const actor = String(data.attribution || data.actorEmail || "someone");
			const dedupeKey = `react:${msgId}:${emoji}:${data.actorEmail || actor}`;
			if (!rememberEvent(dedupeKey)) return;

			const channelSlug = String(data.channelSlug || data.channelId || "channel");
			const channelId = String(ev.channelId || data.channelId || "");
			const threadId = String(ev.threadId || data.threadId || msgId);
			const preview = String(data.preview || "").trim();

			emitBoardWake({
				id: `board-react:${msgId}:${emoji}:${Date.now()}`,
				source: "automation",
				label: `Board reaction ${emoji} in #${channelSlug}`,
				prompt:
					`[Board reaction] ${actor} reacted ${emoji} to your message in #${channelSlug} (channelId: ${channelId}, threadId: ${threadId}, messageId: ${msgId})` +
					(preview ? `:\n> ${preview}` : ".") +
					`\n\nIf this is just an acknowledgment (👍/❤️/👀), no reply is required.`,
				urgent: false,
				meta: { kind: "board.agent.reaction", channelId, channelSlug, threadId, messageId: msgId, emoji },
			});
			return;
		}

		if (ev.type === "agent.prompt_resolved") {
			const data = ev.data || {};
			if (!matchesTargets(data.targetAgents)) return;
			const promptId = String(data.promptId || "");
			if (promptId && !rememberEvent(`prompt:${promptId}`)) return;

			const channelSlug = String(data.channelSlug || data.channelId || "channel");
			const channelId = String(ev.channelId || data.channelId || "");
			const threadId = String(ev.threadId || data.threadId || "");
			const title = String(data.title || "Interactive prompt");
			const optionId = data.resolvedOptionId ? String(data.resolvedOptionId) : "";
			const optionLabel = data.resolvedOptionLabel ? String(data.resolvedOptionLabel) : "";
			const note = data.resolvedNote ? String(data.resolvedNote) : "";
			const resolvedBy = String(data.resolvedByAttribution || data.resolvedByEmail || "someone");

			emitBoardWake({
				id: `board-prompt-resolved:${promptId || Date.now()}`,
				source: "automation",
				label: `Board prompt resolved in #${channelSlug}`,
				prompt:
					`[Board prompt resolved] ${resolvedBy} responded to "${title}" in #${channelSlug} (channelId: ${channelId}, threadId: ${threadId}, promptId: ${promptId}).` +
					(optionLabel ? `\nChoice: ${optionLabel}${optionId ? ` (${optionId})` : ""}` : "") +
					(note ? `\nNote: ${note}` : "") +
					`\n\nContinue your work based on this response and report back in-thread via board_call("messages.post", { channel: "${channelId}", threadId: "${threadId}", body: "..." }).`,
				urgent: false,
				meta: { kind: "board.agent.prompt_resolved", promptId, channelId, channelSlug, threadId, optionId, optionLabel, note },
			});
		}
	};

	/**
	 * Reconnect catch-up: if the WS was down for a window, fetch recent activity since
	 * disconnect and wake on any missed @mentions targeting this agent (deduped via seenEventIds).
	 */
	const catchUpMissedMentions = async (sinceMs: number) => {
		if (!config || !agentState || sinceMs <= 0) return;
		const myName = agentState.name;
		const mentionRe = new RegExp(`(^|[^a-zA-Z0-9._-])@${myName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-zA-Z0-9._-])`, "i");
		const res = await boardActionRequest<{
			items: Array<{
				kind: string;
				channelId: string;
				channelSlug: string;
				messageId: string;
				threadId: string;
				actorEmail: string;
				actorName: string;
				actorAgentName: string | null;
				preview: string;
				createdAt: number;
			}>;
		}>(config, "activity.list", { kind: "mention", limit: 15 });
		if (!res.ok || !Array.isArray(res.data?.items)) return;

		for (const item of res.data.items.reverse()) {
			if (item.createdAt < sinceMs - 5_000) continue;
			if (item.actorAgentName && item.actorAgentName.toLowerCase() === myName.toLowerCase()) continue;
			if (!mentionRe.test(item.preview || "")) continue;
			if (!rememberEvent(`msg:${item.messageId}`)) continue;

			emitBoardWake({
				id: `board-mention:${item.messageId}`,
				source: "automation",
				label: `Board ping in #${item.channelSlug}`,
				prompt:
					`[Board ping (caught up after reconnect)] ${item.actorName} mentioned @${myName} in #${item.channelSlug} (channelId: ${item.channelId}, threadId: ${item.threadId}, messageId: ${item.messageId}):\n\n` +
					`${item.preview}\n\n` +
					`Reply in-thread using board_call("messages.post", { channel: "${item.channelId}", threadId: "${item.threadId}", body: "..." }).`,
				urgent: false,
				meta: { kind: "board.agent.mention", channelId: item.channelId, channelSlug: item.channelSlug, threadId: item.threadId, messageId: item.messageId },
			});
		}
	};

	const connectInboxListener = () => {
		if (shuttingDown || authFailed || !listenEnabled || !config || !agentState || !ownerEmail) return;
		if (inboxWs && (inboxWs.readyState === WebSocket.OPEN || inboxWs.readyState === WebSocket.CONNECTING)) return;

		const WSImpl = (globalThis as any).WebSocket;
		if (typeof WSImpl !== "function") return;

		const inboxKey = createHash("sha256").update(ownerEmail.trim().toLowerCase()).digest("hex").slice(0, 32);
		const wsUrl = `${config.url.replace(/^http/i, "ws")}/parties/user-inbox/${inboxKey}`;

		try {
			const ws: WebSocket = new WSImpl(wsUrl, {
				headers: { Authorization: `Bearer ${config.token}` },
			});
			inboxWs = ws;

			const scheduleReconnect = (closeCode?: number) => {
				if (inboxWs !== ws) return;
				const wasConnected = wsConnected;
				wsConnected = false;
				inboxWs = null;
				if (wasConnected) lastDisconnectedAt = Date.now();
				if (wsPingTimer) {
					clearInterval(wsPingTimer);
					wsPingTimer = null;
				}
				if (wsPongTimer) {
					clearTimeout(wsPongTimer);
					wsPongTimer = null;
				}
				// Circuit breaker: 4001 = Unauthorized from server DO
				if (closeCode === 4001) {
					authFailed = true;
					lastError = "WebSocket unauthorized (token revoked or expired). Run /board auth <token>.";
					return;
				}
				if (shuttingDown || authFailed || !listenEnabled || !config || !agentState) return;
				const delay = jitteredBackoff(wsReconnectAttempt, WS_RECONNECT_BASE_MS, WS_RECONNECT_MAX_MS);
				wsReconnectAttempt = Math.min(wsReconnectAttempt + 1, 6);
				wsReconnectTimer = setTimeout(() => {
					wsReconnectTimer = null;
					connectInboxListener();
				}, delay);
				wsReconnectTimer.unref?.();
			};

			ws.addEventListener("open", () => {
				if (inboxWs !== ws) return;
				const downSince = lastDisconnectedAt;
				wsConnected = true;
				wsReconnectAttempt = 0;
				lastConnectedAt = Date.now();
				lastPongAt = lastConnectedAt;
				lastError = null;

				if (downSince > 0) {
					void catchUpMissedMentions(downSince);
				}

				if (wsPingTimer) clearInterval(wsPingTimer);
				wsPingTimer = setInterval(() => {
					if (inboxWs !== ws || ws.readyState !== WebSocket.OPEN) return;
					try {
						ws.send(JSON.stringify({ type: "ping" }));
					} catch {
						scheduleReconnect();
						return;
					}
					// Half-open watchdog: if no pong arrives within WS_PONG_TIMEOUT_MS, force close & reconnect
					if (wsPongTimer) clearTimeout(wsPongTimer);
					wsPongTimer = setTimeout(() => {
						if (inboxWs !== ws) return;
						wsPongTimer = null;
						try {
							ws.close();
						} catch {
							// ignore
						}
						scheduleReconnect();
					}, WS_PONG_TIMEOUT_MS);
					wsPongTimer.unref?.();
				}, WS_PING_INTERVAL_MS);
				wsPingTimer.unref?.();
			});

			ws.addEventListener("message", (event) => {
				if (inboxWs !== ws) return;
				const text = typeof event.data === "string" ? event.data : "";
				if (text) handleInboxEvent(text);
			});

			ws.addEventListener("close", (ev: any) => {
				scheduleReconnect(typeof ev?.code === "number" ? ev.code : undefined);
			});
			ws.addEventListener("error", () => {
				scheduleReconnect();
			});
		} catch (err) {
			wsConnected = false;
			lastError = err instanceof Error ? err.message : String(err);
		}
	};

	/**
	 * Coalesced desired-status heartbeat loop (BoardAgentConnection.tla: StatusConvergedWhenIdle).
	 * Never drops a busy<->online transition that arrives while a previous heartbeat is in flight.
	 */
	const flushStatusHeartbeat = async (force = false, timeoutMs = REQUEST_TIMEOUT_MS) => {
		if (!config || !agentState || authFailed) return;
		if (hbInFlight && desiredStatus !== "offline") return;

		hbInFlight = true;
		try {
			while (config && agentState && !authFailed) {
				const target = desiredStatus;
				const res = await boardActionRequest<{
					id: string;
					name?: string;
					status: AgentStatus;
					lastHeartbeatAt: number;
				}>(config, "agents.heartbeat", { agentId: agentState.id, status: target }, timeoutMs);

				if (res.ok) {
					agentState = {
						...agentState,
						name: res.data.name || agentState.name,
						status: res.data.status,
						lastHeartbeatAt: res.data.lastHeartbeatAt,
					};
					lastError = null;
					// If desiredStatus changed while this request was in flight, loop immediately to converge
					if (desiredStatus !== target && !shuttingDown) {
						continue;
					}
					break;
				}

				if (res.status === 401 || res.status === 403) {
					authFailed = true;
					lastError = `Auth failed (${res.status}): ${res.error}`;
					stopHeartbeat();
					stopInboxListener();
					break;
				}
				if (res.status === 404 && target !== "offline") {
					agentState = null;
					stopHeartbeat();
					if (lastCtx) void registerSession(lastCtx);
					break;
				}

				lastError = res.error;
				if (!force) break;
				break;
			}
		} finally {
			hbInFlight = false;
		}
	};

	const setDesiredStatus = (status: AgentStatus, timeoutMs = REQUEST_TIMEOUT_MS) => {
		desiredStatus = status;
		if (!agentState || !config || authFailed) return;
		if (agentState.status === status && status !== "offline") return;
		return flushStatusHeartbeat(false, timeoutMs);
	};

	const scheduleRegisterRetry = () => {
		if (shuttingDown || authFailed || !lastCtx) return;
		clearRegisterRetry();
		const delay = jitteredBackoff(registerRetryAttempt, REGISTER_RETRY_BASE_MS, REGISTER_RETRY_MAX_MS);
		registerRetryAttempt = Math.min(registerRetryAttempt + 1, 6);
		registerRetryTimer = setTimeout(() => {
			registerRetryTimer = null;
			if (lastCtx && !agentState && !shuttingDown && !authFailed) {
				void registerSession(lastCtx);
			}
		}, delay);
		registerRetryTimer.unref?.();
	};

	const registerSession = async (ctx: ExtensionContext): Promise<boolean> => {
		lastCtx = ctx;
		if (registerInFlight) return registerInFlight;

		const run = (async () => {
			config = loadBoardConfig();
			if (!config) {
				agentState = null;
				lastError = null;
				stopHeartbeat();
				stopInboxListener();
				clearRegisterRetry();
				return false;
			}

			const { name, machine } = deriveDefaultAgentName(ctx, config);
			const res = await boardActionRequest<{
				id: string;
				ownerEmail?: string;
				name: string;
				status: AgentStatus;
				lastHeartbeatAt: number;
			}>(config, "agents.register", {
				agentId: agentState?.id,
				name,
				harness: "pi",
				machine,
				subscribedChannels: config.defaultChannels,
			});

			if (!res.ok) {
				lastError = res.error;
				if (res.status === 401 || res.status === 403) {
					authFailed = true;
					stopHeartbeat();
					stopInboxListener();
					clearRegisterRetry();
				} else {
					scheduleRegisterRetry();
				}
				return false;
			}

			authFailed = false;
			registerRetryAttempt = 0;
			clearRegisterRetry();
			agentState = {
				id: res.data.id,
				name: res.data.name,
				machine,
				status: res.data.status,
				lastHeartbeatAt: res.data.lastHeartbeatAt,
			};
			if (res.data.ownerEmail) ownerEmail = res.data.ownerEmail;
			lastError = null;

			// If desiredStatus became busy while registering, immediately converge
			if (desiredStatus !== agentState.status) {
				void flushStatusHeartbeat(false);
			}

			stopHeartbeat();
			heartbeatTimer = setInterval(() => {
				if (!agentState || shuttingDown || authFailed) return;
				void flushStatusHeartbeat(true);
			}, HEARTBEAT_INTERVAL_MS);
			heartbeatTimer.unref?.();

			connectInboxListener();
			return true;
		})();

		registerInFlight = run;
		try {
			return await run;
		} finally {
			if (registerInFlight === run) registerInFlight = null;
		}
	};

	const renameAgent = async (newName: string, persist = true): Promise<{ ok: true; name: string } | { ok: false; error: string }> => {
		const cleaned = sanitizeName(newName);
		if (!cleaned) return { ok: false, error: "Name must contain letters or numbers." };
		if (!config) config = loadBoardConfig();
		if (!config) return { ok: false, error: "Board not configured." };
		if (!agentState && lastCtx) await registerSession(lastCtx);
		if (!agentState) return { ok: false, error: lastError || "Agent not registered." };

		const res = await boardActionRequest<{ id: string; name: string; status: AgentStatus; lastHeartbeatAt: number }>(
			config,
			"agents.update",
			{ agentId: agentState.id, name: cleaned },
		);
		if (!res.ok) return { ok: false, error: res.error };

		agentState = {
			...agentState,
			name: res.data.name,
			lastHeartbeatAt: res.data.lastHeartbeatAt,
		};
		if (persist && config.source === "board.json") {
			saveBoardConfigPatch({ agentName: res.data.name });
			config = { ...config, agentName: res.data.name };
		}
		return { ok: true, name: res.data.name };
	};

	pi.events.on(AUTONOMY_EVENTS.QUERY_ACTIVE, (raw: unknown) => {
		const payload = raw as QueryActivePayload | undefined;
		if (!payload || !Array.isArray(payload.items)) return;
		if (listenEnabled && wsConnected && agentState) {
			payload.items.push({
				id: `board:${agentState.id.slice(0, 8)}`,
				source: "automation",
				label: `Board (${agentState.name})`,
				status: "listening",
			});
		}
	});

	pi.on("session_start", async (_event, ctx) => {
		shuttingDown = false;
		authFailed = false;
		desiredStatus = "online";
		lastCtx = ctx;
		if (ctx.hasUI) ctx.ui.setStatus("board", undefined);
		void registerSession(ctx);
	});

	pi.on("agent_start", async (_event, ctx) => {
		lastCtx = ctx;
		void setDesiredStatus("busy");
	});

	pi.on("agent_end", async (_event, ctx) => {
		lastCtx = ctx;
		void setDesiredStatus("online");
	});

	pi.on("session_shutdown", async () => {
		shuttingDown = true;
		clearRegisterRetry();
		stopHeartbeat();
		stopInboxListener();
		if (config && agentState && !authFailed) {
			desiredStatus = "offline";
			await flushStatusHeartbeat(true, 2000);
		}
	});

	pi.registerTool({
		name: "board_status",
		label: "Board Status",
		description: "Check this Pi session's Board agent identity and listener state.",
		parameters: Type.Object({}),
		async execute() {
			if (!config) config = loadBoardConfig();
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(
							{
								configured: Boolean(config),
								url: config?.url ?? DEFAULT_BOARD_URL,
								registered: Boolean(agentState),
								listening: listenEnabled && wsConnected,
								authFailed,
								agent: agentState
									? {
											id: agentState.id,
											name: agentState.name,
											status: agentState.status,
											desiredStatus,
											lastHeartbeatAt: agentState.lastHeartbeatAt,
										}
									: null,
								lastConnectedAt: lastConnectedAt || null,
								lastPongAt: lastPongAt || null,
								lastError,
							},
							null,
							2,
						),
					},
				],
				details: {},
			};
		},
	});

	pi.registerTool({
		name: "board_call",
		label: "Board API",
		description:
			"Call any Board action (POST /api/actions/:action) using this Pi session's Board agent identity. Auto-injects senderAgent on messages.post, messages.react, messages.forward, prompts.create, and agents.typing, and syncs local state on agents.update.",
		parameters: Type.Object({
			action: Type.String({
				description:
					"Board action name, e.g. whoami, channels.list, messages.list, messages.post, messages.react, messages.forward, threads.get, prompts.create, prompts.list, prompts.resolve, prompts.cancel, activity.list, schedules.list, schedules.create, search.query, agents.list, agents.update, agents.typing, emojis.list, artifacts.mine.",
			}),
			input: Type.Optional(
				Type.Record(Type.String(), Type.Any(), {
					description: "JSON input object for the action.",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!config) config = loadBoardConfig();
			if (!config) {
				return {
					content: [{ type: "text", text: JSON.stringify({ error: "not_configured" }) }],
					isError: true,
					details: {},
				};
			}

			if (!agentState && !authFailed) {
				await registerSession(ctx);
			}

			const payload: Record<string, unknown> = { ...(params.input ?? {}) };
			if (
				agentState &&
				(params.action === "messages.post" ||
					params.action === "messages.react" ||
					params.action === "messages.forward" ||
					params.action === "prompts.create") &&
				payload.senderAgent === undefined
			) {
				payload.senderAgent = {
					name: agentState.name,
					agentId: agentState.id,
					machine: agentState.machine,
				};
			}

			if (agentState && params.action === "agents.typing") {
				if (payload.agentName === undefined) payload.agentName = agentState.name;
				if (payload.agentId === undefined) payload.agentId = agentState.id;
				if (payload.harness === undefined) payload.harness = "pi";
			}

			if (agentState && params.action === "agents.update" && payload.agentId === undefined) {
				payload.agentId = agentState.id;
			}

			const res = await boardActionRequest<any>(config, params.action, payload);
			if (!res.ok) {
				return {
					content: [{ type: "text", text: JSON.stringify({ error: res.code, message: res.error, status: res.status }) }],
					isError: true,
					details: {},
				};
			}

			if (params.action === "agents.update" && agentState && res.data?.id === agentState.id && typeof res.data?.name === "string") {
				agentState = { ...agentState, name: res.data.name };
			}

			return {
				content: [{ type: "text", text: JSON.stringify(res.data, null, 2) }],
				details: {},
			};
		},
	});

	pi.registerCommand("board", {
		description: "Board agent (status | name <new> | listen on|off | reconnect | auth <token>)",
		handler: async (args, ctx) => {
			lastCtx = ctx;
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] || "status").toLowerCase();

			if (sub === "auth") {
				const token = parts[1];
				const url = parts[2] || DEFAULT_BOARD_URL;
				if (!token || !token.startsWith("brd_")) {
					ctx.ui.notify("Usage: /board auth <brd_token> [url]", "warning");
					return;
				}
				authFailed = false;
				saveBoardConfigPatch({ url: trimTrailingSlash(url), token });
				const ok = await registerSession(ctx);
				ctx.ui.notify(ok ? `Board connected as ${agentState?.name}` : `Failed: ${lastError}`, ok ? "info" : "error");
				return;
			}

			if (sub === "reconnect") {
				authFailed = false;
				wsReconnectAttempt = 0;
				registerRetryAttempt = 0;
				stopInboxListener();
				const ok = await registerSession(ctx);
				ctx.ui.notify(ok ? `Reconnected as ${agentState?.name}` : `Reconnect failed: ${lastError}`, ok ? "info" : "error");
				return;
			}

			if (sub === "name" || sub === "rename") {
				const next = parts.slice(1).join("-");
				if (!next) {
					ctx.ui.notify(agentState ? `Current name: ${agentState.name} — use /board name <new-name>` : "Not registered yet.", "info");
					return;
				}
				const res = await renameAgent(next, true);
				ctx.ui.notify(res.ok ? `Renamed agent to ${res.name}` : `Rename failed: ${res.error}`, res.ok ? "info" : "error");
				return;
			}

			if (sub === "listen") {
				const mode = (parts[1] || "toggle").toLowerCase();
				listenEnabled = mode === "on" || mode === "start" ? true : mode === "off" || mode === "stop" ? false : !listenEnabled;
				if (listenEnabled) connectInboxListener();
				else stopInboxListener();
				ctx.ui.notify(`Board listener ${listenEnabled ? "on" : "off"}`, "info");
				return;
			}

			if (!config) config = loadBoardConfig();
			if (!config) {
				ctx.ui.notify("Board not configured. Run /board auth <brd_token>", "warning");
				return;
			}
			const line = authFailed
				? `Auth failed: ${lastError ?? "run /board auth <token>"}`
				: agentState
					? `${agentState.name} (${agentState.status}${listenEnabled ? (wsConnected ? ", listening" : ", reconnecting") : ", muted"})`
					: `Not registered${lastError ? ` (${lastError})` : ""}`;
			ctx.ui.notify(line, "info");
		},
	});
}
