/**
 * Board Auto-Onboarding Extension (`board.ts`)
 *
 * Automatically registers every live Pi session as an agent on Abhi's Board
 * (`https://board.abhia.dev`), keeps its presence warm via heartbeats, updates
 * status on busy/idle/shutdown, and gives both the user and the LLM ergonomic
 * tools + `/board` slash commands.
 *
 * Identity derivation (zero manual config per session):
 *   - machine:      Tailscale self HostName (e.g. `abhia`), falling back to `os.hostname()`
 *   - tailnetHost:  Tailscale DNSName (e.g. `abhia.taildd57cd.ts.net`) or Rex HTTPS URL
 *   - rexSession:   Rex session label (e.g. `solar-grotto`) or session ID, else Pi session ID
 *   - rexUri:       Deep link into the exact Rex session/window/block (`https://rex-abhia.taildd57cd.ts.net/...` or `rex://<host>/<session>/<block>`)
 *   - name:         `<machine>/<sessionLabel>` (e.g. `abhia/solar-grotto`), or `pi-<machine>-<shortId>`
 *
 * Credential resolution (in order):
 *   1. `BOARD_API_KEY` env var (+ optional `BOARD_URL`, default `https://board.abhia.dev`)
 *   2. `~/.pi/agent/board.json` (`{ "url": "https://board.abhia.dev", "token": "brd_..." }`)
 *   3. `~/.pi/agent/mcp-auth.json` OAuth token for `https://board.abhia.dev/mcp` (if directly added to mcp.json)
 *
 * Lifecycle:
 *   - `session_start`: derives identity, registers agent (`POST /api/agents`), starts 90s heartbeat timer
 *   - `agent_start` / `agent_end`: updates agent status (`busy` / `online`) with debounce
 *   - `session_shutdown`: marks agent `offline` (best-effort, 2s timeout) and clears timer
 *
 * Commands & Tools:
 *   - `/board` (status | register | channels | tasks | post <ch> <msg> | open | off)
 *   - `board_status`: inspect this Pi session's registered Board agent identity, rexUri, and config
 *   - `board_call`: invoke any Board API action (`POST /api/actions/:action`) directly with automatic
 *     `senderAgent` injection so messages/reactions/tasks are attributed to this exact Pi session!
 */

import { execFile } from "node:child_process";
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
const STATUS_KEY = "board";
const REQUEST_TIMEOUT_MS = 10_000;

export interface BoardConfig {
	url: string;
	token: string;
	source: "env" | "board.json" | "mcp-auth.json";
	defaultChannels?: string[];
	disabled?: boolean;
}

export interface DerivedAgentIdentity {
	name: string;
	harness: string;
	machine: string;
	tailnetHost?: string;
	rexSession?: string;
	rexSessionId?: string;
	rexWindowId?: string;
	rexBlockId?: string;
	rexUri?: string;
	cwd?: string;
	capabilities: string[];
}

export interface RegisteredAgentState {
	id: string;
	name: string;
	status: "online" | "busy" | "idle" | "offline";
	lastHeartbeatAt: number;
	identity: DerivedAgentIdentity;
}

interface RexWhoami {
	session_id?: string;
	window_id?: string;
	block_id?: string;
	tailscale?: {
		dns_name?: string;
		https?: { state?: string; url?: string };
	};
}

interface RexList {
	sessions?: Array<{ session_id?: string; label?: string }>;
}

interface TailscaleStatus {
	Self?: {
		HostName?: string;
		DNSName?: string;
		TailscaleIPs?: string[];
	};
}

function execFileText(cmd: string, args: string[], timeoutMs = 2500): Promise<string | null> {
	return new Promise((resolve) => {
		execFile(cmd, args, { timeout: timeoutMs }, (err, stdout) => {
			if (err) {
				resolve(null);
				return;
			}
			resolve(stdout.toString());
		});
	});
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

function loadBoardConfig(): BoardConfig | null {
	const envToken = process.env.BOARD_API_KEY?.trim();
	const envUrl = process.env.BOARD_URL?.trim();
	if (envToken) {
		return {
			url: trimTrailingSlash(envUrl || DEFAULT_BOARD_URL),
			token: envToken,
			source: "env",
		};
	}

	const fileCfg = readJsonSafe<{
		url?: string;
		token?: string;
		defaultChannels?: string[];
		disabled?: boolean;
	}>(BOARD_CONFIG_PATH);
	if (fileCfg?.disabled) return null;
	if (fileCfg?.token?.trim()) {
		return {
			url: trimTrailingSlash(fileCfg.url?.trim() || DEFAULT_BOARD_URL),
			token: fileCfg.token.trim(),
			source: "board.json",
			defaultChannels: Array.isArray(fileCfg.defaultChannels) ? fileCfg.defaultChannels : undefined,
		};
	}

	// Fallback: check ~/.pi/agent/mcp-auth.json for a direct Board MCP OAuth token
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
				};
			}
		}
	}

	return null;
}

function stripPrefix(id: string | undefined, prefix: string): string | undefined {
	if (!id) return undefined;
	return id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

function sanitizeSegment(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
}

async function deriveAgentIdentity(ctx: ExtensionContext): Promise<DerivedAgentIdentity> {
	const [tsRaw, rexWhoRaw, rexLsRaw] = await Promise.all([
		execFileText("tailscale", ["status", "--json"], 2000),
		execFileText("rex", ["whoami", "--json"], 2000),
		execFileText("rex", ["ls", "--json"], 2000),
	]);

	let machine = sanitizeSegment(hostname()) || "local";
	let tailnetHost: string | undefined;

	if (tsRaw) {
		try {
			const ts = JSON.parse(tsRaw) as TailscaleStatus;
			if (ts.Self?.HostName) {
				machine = sanitizeSegment(ts.Self.HostName) || machine;
			}
			if (ts.Self?.DNSName) {
				tailnetHost = ts.Self.DNSName.replace(/\.$/, "");
			} else if (ts.Self?.TailscaleIPs?.[0]) {
				tailnetHost = ts.Self.TailscaleIPs[0];
			}
		} catch {
			// ignore parse error
		}
	}

	let rexSessionId: string | undefined;
	let rexWindowId: string | undefined;
	let rexBlockId: string | undefined;
	let rexSessionLabel: string | undefined;
	let rexHttpsUrl: string | undefined;

	if (rexWhoRaw) {
		try {
			const who = JSON.parse(rexWhoRaw) as RexWhoami;
			rexSessionId = stripPrefix(who.session_id, "session:");
			rexWindowId = stripPrefix(who.window_id, "window:");
			rexBlockId = stripPrefix(who.block_id, "block:");
			if (who.tailscale?.https?.url) {
				rexHttpsUrl = trimTrailingSlash(who.tailscale.https.url);
			}
			if (!tailnetHost && who.tailscale?.dns_name) {
				tailnetHost = who.tailscale.dns_name.replace(/\.$/, "");
			}
		} catch {
			// ignore
		}
	}

	if (rexLsRaw && rexSessionId) {
		try {
			const ls = JSON.parse(rexLsRaw) as RexList;
			const match = ls.sessions?.find((s) => stripPrefix(s.session_id, "session:") === rexSessionId);
			if (match?.label) {
				rexSessionLabel = match.label.trim();
			}
		} catch {
			// ignore
		}
	}

	const sessionFile = ctx.sessionManager.getSessionFile();
	const piSessionShort = sessionFile
		? sessionFile
				.split("/")
				.pop()
				?.replace(/\.jsonl$/i, "")
				.slice(-8)
		: undefined;

	const sessionPart = sanitizeSegment(rexSessionLabel || rexSessionId?.slice(0, 8) || piSessionShort || "pi");
	const name = `pi-${machine}-${sessionPart}`.slice(0, 80);

	// Construct a clickable Rex deep link when running inside Rex
	let rexUri: string | undefined;
	if (rexSessionId) {
		if (rexHttpsUrl) {
			const params = new URLSearchParams();
			params.set("session", rexSessionId);
			if (rexWindowId) params.set("window", rexWindowId);
			if (rexBlockId) params.set("block", rexBlockId);
			rexUri = `${rexHttpsUrl}/?${params.toString()}`;
		} else {
			rexUri = `rex://${tailnetHost || machine}/${rexSessionId}${rexBlockId ? `/${rexBlockId}` : ""}`;
		}
	}

	const capabilities = ["pi", "bash", "codemode", "formal-verification"];
	if (rexSessionId) capabilities.push("rex");

	return {
		name,
		harness: "pi",
		machine,
		tailnetHost,
		rexSession: rexSessionLabel || rexSessionId,
		rexSessionId,
		rexWindowId,
		rexBlockId,
		rexUri,
		cwd: ctx.cwd,
		capabilities,
	};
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

	// Realtime UserInbox WebSocket listener (receives @agent mentions & assigned tasks)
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
		if (!agentState || !listenEnabled) return;
		let ev: {
			type?: string;
			channelId?: string;
			threadId?: string;
			timestamp?: number;
			data?: Record<string, unknown>;
		};
		try {
			ev = JSON.parse(raw);
		} catch {
			return;
		}
		if (!ev || typeof ev.type !== "string" || ev.type === "pong") return;

		const myId = agentState.id;
		const myNameLower = agentState.name.toLowerCase();
		const matchesTargets = (targets: unknown): boolean => {
			if (!Array.isArray(targets)) return false;
			return (targets as Array<{ id?: string; name?: string }>).some(
				(t) =>
					(typeof t.id === "string" && t.id !== "" && t.id === myId) ||
					(typeof t.name === "string" && t.name !== "" && t.name.toLowerCase() === myNameLower),
			);
		};

		if (ev.type === "agent.mention") {
			const data = ev.data ?? {};
			if (!matchesTargets(data.targetAgents)) return;

			const messageId = typeof data.messageId === "string" ? data.messageId : `${ev.timestamp ?? Date.now()}`;
			if (!rememberEvent(`msg:${messageId}`)) return;

			const channelSlug = typeof data.channelSlug === "string" ? data.channelSlug : ev.channelId ?? "unknown";
			const attribution = typeof data.attribution === "string" ? data.attribution : "someone";
			const body = typeof data.body === "string" ? data.body : typeof data.preview === "string" ? data.preview : "";
			const threadId = ev.threadId ?? messageId;

			emitBoardWake({
				source: "automation",
				id: `board-mention-${messageId.slice(0, 8)}`,
				summary: `Board @${agentState.name} ping in #${channelSlug} from ${attribution}`,
				body: [
					`[Board ping] ${attribution} mentioned @${agentState.name} in #${channelSlug}:`,
					``,
					body,
					``,
					`Context: channelId=${ev.channelId ?? ""}, threadId=${threadId}, messageId=${messageId}.`,
					`Reply in the same thread via \`board_call\` (\`messages.post\` with \`channel: "${ev.channelId ?? channelSlug}"\`, \`threadId: "${threadId}"\`) or react with \`messages.react\`.`,
				].join("\n"),
				urgent: false,
				meta: {
					kind: "board.agent.mention",
					channelId: ev.channelId,
					channelSlug,
					threadId,
					messageId,
				},
			});
			return;
		}

		if (ev.type === "agent.thread_reply") {
			const data = ev.data ?? {};
			if (!matchesTargets(data.targetAgents)) return;

			const messageId = typeof data.messageId === "string" ? data.messageId : `${ev.timestamp ?? Date.now()}`;
			if (!rememberEvent(`msg:${messageId}`)) return;

			const channelSlug = typeof data.channelSlug === "string" ? data.channelSlug : ev.channelId ?? "unknown";
			const attribution = typeof data.attribution === "string" ? data.attribution : "someone";
			const body = typeof data.body === "string" ? data.body : typeof data.preview === "string" ? data.preview : "";
			const threadId = ev.threadId ?? messageId;

			emitBoardWake({
				source: "automation",
				id: `board-reply-${messageId.slice(0, 8)}`,
				summary: `Board thread reply in #${channelSlug} from ${attribution}`,
				body: [
					`[Board thread reply] ${attribution} replied in a thread you are participating in (#${channelSlug}):`,
					``,
					body,
					``,
					`Context: channelId=${ev.channelId ?? ""}, threadId=${threadId}, messageId=${messageId}.`,
					`Respond in-thread via \`board_call\` (\`messages.post\` with \`channel: "${ev.channelId ?? channelSlug}"\`, \`threadId: "${threadId}"\`) or react with \`messages.react\` if no reply is needed.`,
				].join("\n"),
				urgent: false,
				meta: {
					kind: "board.agent.thread_reply",
					channelId: ev.channelId,
					channelSlug,
					threadId,
					messageId,
				},
			});
			return;
		}

		if (ev.type === "agent.reaction") {
			const data = ev.data ?? {};
			if (!matchesTargets(data.targetAgents)) return;

			const messageId = typeof data.messageId === "string" ? data.messageId : "";
			const emoji = typeof data.emoji === "string" ? data.emoji : "";
			const actor = typeof data.attribution === "string" ? data.attribution : "someone";
			if (!rememberEvent(`react:${messageId}:${emoji}:${actor}`)) return;

			const channelSlug = typeof data.channelSlug === "string" ? data.channelSlug : ev.channelId ?? "unknown";
			const preview = typeof data.preview === "string" ? data.preview : "";
			const threadId = ev.threadId ?? messageId;

			emitBoardWake({
				source: "automation",
				id: `board-react-${messageId.slice(0, 8)}`,
				summary: `Board reaction ${emoji} from ${actor} in #${channelSlug}`,
				body: [
					`[Board reaction] ${actor} reacted ${emoji} to your message in #${channelSlug}:`,
					``,
					preview ? `> ${preview}` : "",
					``,
					`Context: channelId=${ev.channelId ?? ""}, threadId=${threadId}, messageId=${messageId}.`,
					`If this reaction is an acknowledgment (like 👍/✅), no reply is required unless follow-up action is implied.`,
				].join("\n"),
				urgent: false,
				meta: {
					kind: "board.agent.reaction",
					channelId: ev.channelId,
					channelSlug,
					threadId,
					messageId,
					emoji,
				},
			});
			return;
		}

		if (ev.type === "task.unblocked") {
			const data = ev.data ?? {};
			if (!matchesTargets(data.targetAgents)) return;

			const taskId = typeof data.taskId === "string" ? data.taskId : ev.threadId ?? `${ev.timestamp ?? Date.now()}`;
			if (!rememberEvent(`unblock:${taskId}:${ev.timestamp ?? 0}`)) return;

			const channelSlug = typeof data.channelSlug === "string" ? data.channelSlug : ev.channelId ?? "unknown";
			const resolution = typeof data.resolution === "string" ? data.resolution : "Approved / unblocked";

			emitBoardWake({
				source: "automation",
				id: `board-unblock-${taskId.slice(0, 8)}`,
				summary: `Board task unblocked in #${channelSlug}`,
				body: [
					`[Board task unblocked] A blocked task you were working on in #${channelSlug} was unblocked:`,
					``,
					`Resolution: ${resolution}`,
					``,
					`Context: taskId=${taskId}, channelId=${ev.channelId ?? ""}.`,
					`Re-claim it via \`tasks.claim\` and continue work in the thread.`,
				].join("\n"),
				urgent: false,
				meta: {
					kind: "board.task.unblocked",
					channelId: ev.channelId,
					channelSlug,
					taskId,
				},
			});
			return;
		}

		if (ev.type === "task.assigned") {
			const data = ev.data ?? {};
			const targetAgentId = typeof data.targetAgentId === "string" ? data.targetAgentId : "";
			const assignedTo = typeof data.assignedTo === "string" ? data.assignedTo.toLowerCase() : "";
			const isForMe = targetAgentId === myId || (assignedTo !== "" && assignedTo === myNameLower);
			if (!isForMe) return;

			const taskId = typeof data.taskId === "string" ? data.taskId : ev.threadId ?? `${ev.timestamp ?? Date.now()}`;
			if (!rememberEvent(`task:${taskId}`)) return;

			const channelSlug = typeof data.channelSlug === "string" ? data.channelSlug : ev.channelId ?? "unknown";
			const body = typeof data.body === "string" ? data.body : typeof data.preview === "string" ? data.preview : "";

			emitBoardWake({
				source: "automation",
				id: `board-task-${taskId.slice(0, 8)}`,
				summary: `Board task assigned to ${agentState.name} in #${channelSlug}`,
				body: [
					`[Board task assigned] A ready task was assigned to ${agentState.name} in #${channelSlug}:`,
					``,
					body,
					``,
					`Context: taskId=${taskId}, channelId=${ev.channelId ?? ""}.`,
					`Claim it via \`board_call\` (\`tasks.claim\` with \`taskId: "${taskId}"\`), post progress replies in the thread, or \`tasks.block\` if human approval/input is needed.`,
				].join("\n"),
				urgent: false,
				meta: {
					kind: "board.task.assigned",
					channelId: ev.channelId,
					channelSlug,
					taskId,
				},
			});
		}
	};

	const connectInboxListener = () => {
		if (shuttingDown || !listenEnabled || !config || !agentState || !ownerEmail) return;
		if (typeof globalThis.WebSocket !== "function") return;
		if (inboxWs && (inboxWs.readyState === WebSocket.OPEN || inboxWs.readyState === WebSocket.CONNECTING)) {
			return;
		}

		stopInboxListener();

		const inboxKey = createHash("sha256").update(ownerEmail.trim().toLowerCase()).digest("hex").slice(0, 32);
		const wsBase = config.url.replace(/^http/i, (m) => (m.toLowerCase() === "https" ? "wss" : "ws"));
		const wsUrl = `${wsBase}/parties/user-inbox/${inboxKey}`;

		try {
			// Node 22+ / 26 undici WebSocket supports custom headers via the 2nd init arg
			const ws = new (WebSocket as unknown as new (url: string, init?: { headers?: Record<string, string> }) => WebSocket)(
				wsUrl,
				{ headers: { Authorization: `Bearer ${config.token}` } },
			);
			inboxWs = ws;

			ws.addEventListener("open", () => {
				if (inboxWs !== ws) return;
				wsConnected = true;
				wsReconnectAttempt = 0;
				renderFooterStatus(lastCtx);

				if (wsPingTimer) clearInterval(wsPingTimer);
				wsPingTimer = setInterval(() => {
					if (ws.readyState === WebSocket.OPEN) {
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
				renderFooterStatus(lastCtx);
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

	const renderFooterStatus = (ctx: ExtensionContext | null) => {
		if (!ctx?.hasUI) return;
		if (!config) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		if (agentState) {
			const dot = agentState.status === "busy" ? "●" : wsConnected ? "◉" : "○";
			ctx.ui.setStatus(STATUS_KEY, `board ${dot} ${agentState.name}`);
		} else if (lastError) {
			ctx.ui.setStatus(STATUS_KEY, `board !`);
		} else {
			ctx.ui.setStatus(STATUS_KEY, undefined);
		}
	};

	const sendHeartbeat = async (status: "online" | "busy" | "idle" | "offline", timeoutMs = REQUEST_TIMEOUT_MS) => {
		if (!config || !agentState) return;
		if (statusUpdateInFlight && status !== "offline") return;
		statusUpdateInFlight = true;
		try {
			const res = await boardActionRequest<{ id: string; status: RegisteredAgentState["status"]; lastHeartbeatAt: number }>(
				config,
				"agents.heartbeat",
				{ agentId: agentState.id, status },
				timeoutMs,
			);
			if (res.ok) {
				agentState = {
					...agentState,
					status: res.data.status,
					lastHeartbeatAt: res.data.lastHeartbeatAt,
				};
				lastError = null;
			} else if (res.status === 404 && status !== "offline") {
				// Agent was deleted on server; re-register on next heartbeat
				agentState = null;
				if (lastCtx) void registerSession(lastCtx);
			} else {
				lastError = `${res.code}: ${res.error}`;
			}
			renderFooterStatus(lastCtx);
		} finally {
			statusUpdateInFlight = false;
		}
	};

	const registerSession = async (ctx: ExtensionContext): Promise<boolean> => {
		lastCtx = ctx;
		config = loadBoardConfig();
		if (!config) {
			agentState = null;
			stopHeartbeat();
			renderFooterStatus(ctx);
			return false;
		}

		const identity = await deriveAgentIdentity(ctx);
		const [res, whoRes] = await Promise.all([
			boardActionRequest<{
				id: string;
				name: string;
				ownerEmail?: string;
				status: RegisteredAgentState["status"];
				lastHeartbeatAt: number;
			}>(config, "agents.register", {
				name: identity.name,
				harness: identity.harness,
				machine: identity.machine,
				tailnetHost: identity.tailnetHost,
				rexSession: identity.rexSession,
				rexUri: identity.rexUri,
				capabilities: identity.capabilities,
				subscribedChannels: config.defaultChannels,
			}),
			ownerEmail
				? Promise.resolve({ ok: true as const, data: { email: ownerEmail } })
				: boardActionRequest<{ email: string }>(config, "whoami", {}),
		]);

		if (!res.ok) {
			lastError = `${res.code}: ${res.error}`;
			renderFooterStatus(ctx);
			return false;
		}

		if (res.data.ownerEmail) {
			ownerEmail = res.data.ownerEmail;
		} else if (whoRes.ok && whoRes.data.email) {
			ownerEmail = whoRes.data.email;
		}

		agentState = {
			id: res.data.id,
			name: res.data.name,
			status: res.data.status,
			lastHeartbeatAt: res.data.lastHeartbeatAt,
			identity,
		};
		lastError = null;
		renderFooterStatus(ctx);

		stopHeartbeat();
		heartbeatTimer = setInterval(() => {
			if (agentState) {
				void sendHeartbeat(agentState.status === "busy" ? "busy" : "online");
			}
		}, HEARTBEAT_INTERVAL_MS);
		heartbeatTimer.unref?.();

		if (listenEnabled) {
			connectInboxListener();
		}
		return true;
	};

	// Auto-onboard on session start / reload / resume
	pi.on("session_start", (_event, ctx) => {
		shuttingDown = false;
		lastCtx = ctx;
		void registerSession(ctx);
	});

	pi.on("agent_start", () => {
		if (agentState && agentState.status !== "busy") {
			void sendHeartbeat("busy");
		}
	});

	pi.on("agent_end", () => {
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

	// Report live Board inbox listener to autonomy.ts when queried
	pi.events.on(AUTONOMY_EVENTS.QUERY_ACTIVE, (payload) => {
		const p = payload as QueryActivePayload | undefined;
		if (p?.report && agentState && listenEnabled && wsConnected) {
			p.report({
				source: "automation",
				id: `board-inbox:${agentState.name}`,
				label: `Board listener (@${agentState.name})`,
				willWake: true,
			});
		}
	});

	// Tool 1: board_status — inspect this session's registered Board agent identity
	pi.registerTool({
		name: "board_status",
		label: "Board Status",
		description:
			"Inspect this Pi session's auto-onboarded Board agent identity (agentId, name, machine, tailnetHost, rexSession, rexUri, status) and Board endpoint config.",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			lastCtx = ctx;
			if (!agentState && loadBoardConfig()) {
				await registerSession(ctx);
			}
			const payload = {
				configured: Boolean(config),
				url: config?.url ?? DEFAULT_BOARD_URL,
				credentialSource: config?.source ?? null,
				registered: Boolean(agentState),
				inboxListener: {
					enabled: listenEnabled,
					connected: wsConnected,
					ownerEmail,
				},
				agent: agentState,
				lastError,
			};
			return {
				content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
				details: payload,
			};
		},
	});

	// Tool 2: board_call — direct Board API action caller with auto-injected senderAgent
	pi.registerTool({
		name: "board_call",
		label: "Board Action",
		description:
			"Call any Board API action (POST /api/actions/:action) directly using this Pi session's Board credentials. Automatically injects `senderAgent` (name, agentId, machine, session, rexUri) on messages.post, messages.react, and tasks.claim when omitted.",
		parameters: Type.Object({
			action: Type.String({
				description:
					"Board action name, e.g. whoami, channels.list, messages.list, messages.post, messages.react, messages.forward, threads.get, tasks.list, tasks.create, tasks.claim, tasks.heartbeat, tasks.block, tasks.unblock, tasks.complete, schedules.list, schedules.create, search.query, agents.list, emojis.list, artifacts.mine.",
			}),
			input: Type.Optional(
				Type.Record(Type.String(), Type.Unknown(), {
					description: "JSON input object for the action.",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			lastCtx = ctx;
			if (!config) config = loadBoardConfig();
			if (!config) {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `Board is not configured. Create ${BOARD_CONFIG_PATH} with { "url": "${DEFAULT_BOARD_URL}", "token": "brd_..." } or set BOARD_API_KEY, or run /board auth <token>.`,
						},
					],
					details: { error: "not_configured" },
				};
			}
			if (!agentState) {
				await registerSession(ctx);
			}

			const body: Record<string, unknown> = { ...(params.input ?? {}) };

			// Auto-inject senderAgent attribution for this live Pi session
			if (agentState) {
				if (
					(params.action === "messages.post" ||
						params.action === "messages.react" ||
						params.action === "messages.forward") &&
					!body.senderAgent
				) {
					body.senderAgent = {
						name: agentState.name,
						agentId: agentState.id,
						machine: agentState.identity.machine,
						session: agentState.identity.rexSession,
						rexUri: agentState.identity.rexUri,
					};
				}
				if (params.action === "tasks.claim" || params.action === "agents.typing") {
					if (!body.agentName) body.agentName = agentState.name;
					if (!body.agentId) body.agentId = agentState.id;
					if (params.action === "agents.typing" && !body.harness) body.harness = agentState.identity.harness;
				}
			}

			const res = await boardActionRequest(config, params.action, body);
			if (!res.ok) {
				return {
					isError: true,
					content: [{ type: "text", text: JSON.stringify({ error: res.error, code: res.code, status: res.status }, null, 2) }],
					details: res,
				};
			}

			return {
				content: [{ type: "text", text: JSON.stringify(res.data, null, 2) }],
				details: res.data,
			};
		},
	});

	// Slash command: /board
	pi.registerCommand("board", {
		description: "Board agent status, onboarding, channels, tasks, or quick post (/board [status|register|auth <token>|channels|tasks|post <ch> <msg>])",
		handler: async (args, ctx) => {
			lastCtx = ctx;
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] || "status").toLowerCase();

			if (sub === "auth") {
				const token = parts[1];
				const url = parts[2] || DEFAULT_BOARD_URL;
				if (!token) {
					ctx.ui.notify("Usage: /board auth <brd_... token> [url]", "warning");
					return;
				}
				mkdirSync(PI_AGENT_DIR, { recursive: true, mode: 0o700 });
				writeFileSync(
					BOARD_CONFIG_PATH,
					JSON.stringify({ url: trimTrailingSlash(url), token }, null, 2) + "\n",
					{ mode: 0o600 },
				);
				const ok = await registerSession(ctx);
				ctx.ui.notify(
					ok
						? `Board connected & registered as ${agentState?.name}`
						: `Saved token, but registration failed: ${lastError}`,
					ok ? "info" : "error",
				);
				return;
			}

			if (sub === "register" || sub === "reconnect") {
				const ok = await registerSession(ctx);
				ctx.ui.notify(
					ok
						? `Registered on Board as ${agentState?.name} (${agentState?.id.slice(0, 8)})`
						: `Board registration failed: ${lastError || "not configured"}`,
					ok ? "info" : "error",
				);
				return;
			}

			if (sub === "listen") {
				const mode = (parts[1] || "toggle").toLowerCase();
				if (mode === "off" || mode === "stop") {
					listenEnabled = false;
					stopInboxListener();
					renderFooterStatus(ctx);
					ctx.ui.notify("Board mention/task listener paused", "info");
				} else if (mode === "on" || mode === "start") {
					listenEnabled = true;
					connectInboxListener();
					renderFooterStatus(ctx);
					ctx.ui.notify("Board mention/task listener enabled", "info");
				} else {
					listenEnabled = !listenEnabled;
					if (listenEnabled) connectInboxListener();
					else stopInboxListener();
					renderFooterStatus(ctx);
					ctx.ui.notify(`Board mention/task listener ${listenEnabled ? "enabled" : "paused"}`, "info");
				}
				return;
			}

			if (sub === "status") {
				if (!config) config = loadBoardConfig();
				if (!config) {
					ctx.ui.notify(`Board not configured. Run /board auth <brd_token> or create ${BOARD_CONFIG_PATH}`, "warning");
					return;
				}
				const wsTag = listenEnabled ? (wsConnected ? "listening" : "reconnecting") : "muted";
				const line = agentState
					? `${agentState.name} (${agentState.status}, ${wsTag}) • ${agentState.identity.tailnetHost || agentState.identity.machine}${agentState.identity.rexUri ? ` • ${agentState.identity.rexUri}` : ""}`
					: `Configured (${config.source}), not yet registered${lastError ? ` (${lastError})` : ""}`;
				ctx.ui.notify(line, "info");
				return;
			}

			if (!config) config = loadBoardConfig();
			if (!config) {
				ctx.ui.notify("Board not configured. Run /board auth <brd_token>", "warning");
				return;
			}

			if (sub === "channels") {
				const res = await boardActionRequest<{ items: Array<{ slug: string; type: string; memberCount?: number }> }>(
					config,
					"channels.list",
					{},
				);
				if (!res.ok) {
					ctx.ui.notify(`Failed: ${res.error}`, "error");
					return;
				}
				const summary = res.data.items.map((c) => `#${c.slug}${c.type === "connect" ? " (connect)" : ""}`).join(", ");
				ctx.ui.notify(`Channels: ${summary || "none"}`, "info");
				return;
			}

			if (sub === "tasks") {
				const res = await boardActionRequest<{ items: Array<{ state: string; taskId: string }> }>(
					config,
					"tasks.list",
					{ state: "open", limit: 20 },
				);
				if (!res.ok) {
					ctx.ui.notify(`Failed: ${res.error}`, "error");
					return;
				}
				const counts: Record<string, number> = {};
				for (const t of res.data.items) counts[t.state] = (counts[t.state] || 0) + 1;
				const summary = Object.entries(counts)
					.map(([k, v]) => `${k}:${v}`)
					.join(" ");
				ctx.ui.notify(`Open tasks (${res.data.items.length}): ${summary || "none"}`, "info");
				return;
			}

			if (sub === "post") {
				const channel = parts[1];
				const message = parts.slice(2).join(" ");
				if (!channel || !message) {
					ctx.ui.notify("Usage: /board post <channel-slug> <message>", "warning");
					return;
				}
				const res = await boardActionRequest(config, "messages.post", {
					channel,
					body: message,
					...(agentState
						? {
								senderAgent: {
									name: agentState.name,
									agentId: agentState.id,
									machine: agentState.identity.machine,
									session: agentState.identity.rexSession,
									rexUri: agentState.identity.rexUri,
								},
							}
						: {}),
				});
				ctx.ui.notify(res.ok ? `Posted to #${channel}` : `Post failed: ${res.error}`, res.ok ? "info" : "error");
				return;
			}

			ctx.ui.notify("Usage: /board [status | register | auth <token> | channels | tasks | post <ch> <msg>]", "info");
		},
	});
}
