/**
 * Minimal Board Extension (`board.ts`)
 *
 * Connects Pi to Board (`https://board.abhia.dev`) as an agent:
 *   - Registers on session start (using configured `agentName` or a short deterministic handle)
 *   - Keeps presence warm via 90s heartbeats & marks offline on shutdown
 *   - Listens to UserInbox WebSocket for `@mentions`, thread replies, reactions, and resolved prompts
 *   - Exposes `board_status`, `board_call`, and `/board` (status | name <new> | listen | auth <token>)
 *   - Zero footer clutter, zero Rex coupling.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { AUTONOMY_EVENTS, type QueryActivePayload, type WakeSignal } from "../lib/autonomy-signals.ts";

const PI_AGENT_DIR = process.env.PI_AGENT_DIR || join(homedir(), ".pi", "agent");
const BOARD_CONFIG_PATH = join(PI_AGENT_DIR, "board.json");
const MCP_AUTH_PATH = join(PI_AGENT_DIR, "mcp-auth.json");
const DEFAULT_BOARD_URL = "https://board.abhia.dev";
const HEARTBEAT_INTERVAL_MS = 90_000;
const WS_PING_INTERVAL_MS = 25_000;
const WS_RECONNECT_BASE_MS = 1_500;
const WS_RECONNECT_MAX_MS = 30_000;
const SEEN_EVENT_CAP = 250;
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

export interface RegisteredAgentState {
	id: string;
	name: string;
	machine: string;
	status: "online" | "busy" | "idle" | "offline";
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
			defaultChannels: Array.isArray(fileCfg.defaultChannels) ? fileCfg.defaultChannels : undefined,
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
	let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
	let lastError: string | null = null;
	let lastCtx: ExtensionContext | null = null;
	let statusUpdateInFlight = false;

	let listenEnabled = true;
	let inboxWs: WebSocket | null = null;
	let wsConnected = false;
	let wsPingTimer: ReturnType<typeof setInterval> | null = null;
	let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
	let wsReconnectAttempt = 0;
	let shuttingDown = false;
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

	const stopInboxListener = () => {
		if (wsPingTimer) {
			clearInterval(wsPingTimer);
			wsPingTimer = null;
		}
		if (wsReconnectTimer) {
			clearTimeout(wsReconnectTimer);
			wsReconnectTimer = null;
		}
		if (inboxWs) {
			try {
				inboxWs.close();
			} catch {
				// ignore
			}
			inboxWs = null;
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
		if (!ev || typeof ev.type !== "string" || ev.type === "pong") return;

		// Keep local agent name in sync if renamed from the Board web UI
		if (ev.type === "agent.updated") {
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

	const connectInboxListener = () => {
		if (shuttingDown || !listenEnabled || !config || !agentState || !ownerEmail) return;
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

			ws.addEventListener("open", () => {
				if (inboxWs !== ws) return;
				wsConnected = true;
				wsReconnectAttempt = 0;
				if (wsPingTimer) clearInterval(wsPingTimer);
				wsPingTimer = setInterval(() => {
					if (inboxWs === ws && ws.readyState === WebSocket.OPEN) {
						try {
							ws.send(JSON.stringify({ type: "ping" }));
						} catch {
							// ignore
						}
					}
				}, WS_PING_INTERVAL_MS);
				wsPingTimer.unref?.();
			});

			ws.addEventListener("message", (event) => {
				if (inboxWs !== ws) return;
				const text = typeof event.data === "string" ? event.data : "";
				if (text) handleInboxEvent(text);
			});

			const scheduleReconnect = () => {
				if (inboxWs !== ws) return;
				wsConnected = false;
				inboxWs = null;
				if (wsPingTimer) {
					clearInterval(wsPingTimer);
					wsPingTimer = null;
				}
				if (shuttingDown || !listenEnabled || !config || !agentState) return;
				const delay = Math.min(WS_RECONNECT_MAX_MS, WS_RECONNECT_BASE_MS * Math.pow(2, wsReconnectAttempt));
				wsReconnectAttempt = Math.min(wsReconnectAttempt + 1, 6);
				wsReconnectTimer = setTimeout(() => {
					wsReconnectTimer = null;
					connectInboxListener();
				}, delay);
				wsReconnectTimer.unref?.();
			};

			ws.addEventListener("close", scheduleReconnect);
			ws.addEventListener("error", scheduleReconnect);
		} catch {
			wsConnected = false;
		}
	};

	const stopHeartbeat = () => {
		if (heartbeatTimer) {
			clearInterval(heartbeatTimer);
			heartbeatTimer = null;
		}
	};

	const sendHeartbeat = async (status: "online" | "busy" | "idle" | "offline", timeoutMs = REQUEST_TIMEOUT_MS) => {
		if (!config || !agentState) return;
		if (statusUpdateInFlight && status !== "offline") return;
		statusUpdateInFlight = true;
		try {
			const res = await boardActionRequest<{ id: string; name?: string; status: RegisteredAgentState["status"]; lastHeartbeatAt: number }>(
				config,
				"agents.heartbeat",
				{ agentId: agentState.id, status },
				timeoutMs,
			);
			if (res.ok) {
				agentState = {
					...agentState,
					name: res.data.name || agentState.name,
					status: res.data.status,
					lastHeartbeatAt: res.data.lastHeartbeatAt,
				};
				lastError = null;
			} else if (res.status === 404 && status !== "offline") {
				agentState = null;
				if (lastCtx) void registerSession(lastCtx);
			} else {
				lastError = res.error;
			}
		} finally {
			statusUpdateInFlight = false;
		}
	};

	const registerSession = async (ctx: ExtensionContext): Promise<boolean> => {
		lastCtx = ctx;
		config = loadBoardConfig();
		if (!config) {
			agentState = null;
			lastError = null;
			stopHeartbeat();
			stopInboxListener();
			return false;
		}

		const { name, machine } = deriveDefaultAgentName(ctx, config);
		const res = await boardActionRequest<{
			id: string;
			ownerEmail?: string;
			name: string;
			status: RegisteredAgentState["status"];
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
			return false;
		}

		agentState = {
			id: res.data.id,
			name: res.data.name,
			machine,
			status: res.data.status,
			lastHeartbeatAt: res.data.lastHeartbeatAt,
		};
		if (res.data.ownerEmail) ownerEmail = res.data.ownerEmail;
		lastError = null;

		stopHeartbeat();
		heartbeatTimer = setInterval(() => {
			if (!agentState) return;
			void sendHeartbeat(agentState.status === "busy" ? "busy" : "online");
		}, HEARTBEAT_INTERVAL_MS);
		heartbeatTimer.unref?.();

		connectInboxListener();
		return true;
	};

	const renameAgent = async (newName: string, persist = true): Promise<{ ok: true; name: string } | { ok: false; error: string }> => {
		const cleaned = sanitizeName(newName);
		if (!cleaned) return { ok: false, error: "Name must contain letters or numbers." };
		if (!config) config = loadBoardConfig();
		if (!config) return { ok: false, error: "Board not configured." };
		if (!agentState && lastCtx) await registerSession(lastCtx);
		if (!agentState) return { ok: false, error: lastError || "Agent not registered." };

		const res = await boardActionRequest<{ id: string; name: string; status: RegisteredAgentState["status"]; lastHeartbeatAt: number }>(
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
		lastCtx = ctx;
		// Clear any stale footer status from older extension versions
		if (ctx.hasUI) ctx.ui.setStatus("board", undefined);
		void registerSession(ctx);
	});

	pi.on("agent_start", async (_event, ctx) => {
		lastCtx = ctx;
		if (agentState && agentState.status !== "busy") {
			void sendHeartbeat("busy");
		}
	});

	pi.on("agent_end", async (_event, ctx) => {
		lastCtx = ctx;
		if (agentState && agentState.status !== "online") {
			void sendHeartbeat("online");
		}
	});

	pi.on("session_shutdown", async () => {
		shuttingDown = true;
		stopHeartbeat();
		stopInboxListener();
		if (config && agentState) {
			await sendHeartbeat("offline", 2000);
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
								agent: agentState
									? { id: agentState.id, name: agentState.name, status: agentState.status }
									: null,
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

			if (!agentState) {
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

			// Sync local name if this agent renamed itself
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
		description: "Board agent (status | name <new> | listen on|off | auth <token>)",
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
				saveBoardConfigPatch({ url: trimTrailingSlash(url), token });
				const ok = await registerSession(ctx);
				ctx.ui.notify(ok ? `Board connected as ${agentState?.name}` : `Failed: ${lastError}`, ok ? "info" : "error");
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
			const line = agentState
				? `${agentState.name} (${agentState.status}${listenEnabled ? (wsConnected ? ", listening" : ", reconnecting") : ", muted"})`
				: `Not registered${lastError ? ` (${lastError})` : ""}`;
			ctx.ui.notify(line, "info");
		},
	});
}
