import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { AUTONOMY_EVENTS, type QueryActivePayload, type WakeSignal } from "../lib/autonomy-signals.ts";

/**
 * Minimal Board extension — connects each Pi session to Abhi's Board
 * (https://board.abhia.dev) as a native agent.
 *
 * Protocol invariants (model-checked in specs/BoardAgentConnection.tla &
 * specs/BoardDurableWake.tla):
 *  - Per-session identity persisted via pi.appendEntry("board-agent-session", ...)
 *    so agentId, renamed agentName, and seenWakeIds survive /reload without
 *    cross-session clobbering.
 *  - Durable wake delivery: live WebSocket push + durable server outbox pull
 *    (GET /api/agents/:id/wakes) on connect, reconnect, and periodic 45s
 *    reconciliation. Wakes are recorded locally + delivered BEFORE acking
 *    exact wake IDs (POST /api/agents/:id/wakes/ack), guaranteeing exact-once
 *    delivery across WS drops, /reload, and crashes.
 *  - Coalesced status heartbeats: rapid online↔busy changes never drop or race.
 *  - Pong watchdog: 25s ping, 10s pong deadline → forces reconnect on half-open sockets.
 *  - 401/403/4001 circuit breaker: stops retrying revoked tokens immediately.
 *
 * Config resolution:
 *  1. Env vars: BOARD_API_KEY, BOARD_URL, BOARD_AGENT_NAME
 *  2. ~/.pi/agent/board.json ({ url, token, defaultChannels, disabled })
 *  3. ~/.pi/agent/mcp-auth.json (OAuth token for board.abhia.dev)
 */

const PI_AGENT_DIR = join(homedir(), ".pi", "agent");
const BOARD_CONFIG_PATH = join(PI_AGENT_DIR, "board.json");
const MCP_AUTH_PATH = join(PI_AGENT_DIR, "mcp-auth.json");
const DEFAULT_BOARD_URL = "https://board.abhia.dev";

const SESSION_ENTRY_TYPE = "board-agent-session";

const HEARTBEAT_INTERVAL_MS = 60_000;
const WAKE_RECONCILE_INTERVAL_MS = 45_000;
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

interface BoardConfig {
	url: string;
	token: string;
	source: "env" | "board.json" | "mcp-auth.json";
	agentName?: string;
	defaultChannels?: string[];
}

interface PersistedSessionState {
	agentId?: string;
	agentName?: string;
	seenWakeIds?: string[];
}

interface AgentState {
	id: string;
	name: string;
	machine: string;
	status: "online" | "busy" | "idle" | "offline";
	lastHeartbeatAt: number;
}

interface DurableWakeRecord {
	id: string;
	agentId: string;
	ownerEmail: string;
	kind: "agent.mention" | "agent.thread_reply" | "agent.reaction" | "agent.prompt_resolved";
	channelId: string;
	threadId: string | null;
	messageId: string | null;
	payload: Record<string, any>;
	createdAt: number;
	ackedAt: number | null;
}

function readJsonSafe<T>(filePath: string): T | null {
	try {
		if (!existsSync(filePath)) return null;
		return JSON.parse(readFileSync(filePath, "utf8")) as T;
	} catch {
		return null;
	}
}

function trimTrailingSlash(u: string): string {
	return u.replace(/\/+$/, "");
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
			agentName: envName || undefined,
			defaultChannels: Array.isArray(fileCfg?.defaultChannels) ? fileCfg.defaultChannels : undefined,
		};
	}

	if (fileCfg?.disabled) return null;
	if (fileCfg?.token?.trim()) {
		return {
			url: trimTrailingSlash(fileCfg.url?.trim() || DEFAULT_BOARD_URL),
			token: fileCfg.token.trim(),
			source: "board.json",
			// Note: envName overrides per-session; fileCfg.agentName is legacy fallback only.
			agentName: envName || undefined,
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

function loadPersistedSessionState(ctx: ExtensionContext): PersistedSessionState {
	try {
		const entries = ctx.sessionManager.getEntries() as Array<{
			type?: string;
			customType?: string;
			data?: PersistedSessionState;
		}>;
		let merged: PersistedSessionState = {};
		const seenSet = new Set<string>();
		for (const entry of entries) {
			if (entry?.type !== "custom" || entry.customType !== SESSION_ENTRY_TYPE || !entry.data) continue;
			if (typeof entry.data.agentId === "string" && entry.data.agentId.trim()) {
				merged.agentId = entry.data.agentId.trim();
			}
			if (typeof entry.data.agentName === "string" && entry.data.agentName.trim()) {
				merged.agentName = entry.data.agentName.trim();
			}
			if (Array.isArray(entry.data.seenWakeIds)) {
				for (const id of entry.data.seenWakeIds) {
					if (typeof id === "string" && id) seenSet.add(id);
				}
			}
		}
		if (seenSet.size > 0) {
			const all = Array.from(seenSet);
			merged.seenWakeIds = all.slice(-SEEN_EVENT_CAP);
		}
		return merged;
	} catch {
		return {};
	}
}

function deriveDefaultAgentName(
	ctx: ExtensionContext,
	cfg: BoardConfig,
	persisted: PersistedSessionState,
): { name: string; machine: string } {
	const machine = sanitizeName(hostname().split(".")[0] || "local").toLowerCase() || "local";
	if (persisted.agentName) {
		const cleaned = sanitizeName(persisted.agentName);
		if (cleaned) return { name: cleaned, machine };
	}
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
	if (sessionFile) {
		const base = basename(sessionFile).replace(/\.[^.]+$/, "");
		const suffix = sanitizeName(base.slice(-6)).toLowerCase();
		if (suffix) return { name: `pi-${suffix}`, machine };
	}
	return { name: `pi-${machine}`, machine };
}

async function boardActionRequest<T = unknown>(
	cfg: BoardConfig,
	action: string,
	input: Record<string, unknown>,
): Promise<{ ok: true; data: T } | { ok: false; status: number; code: string; error: string }> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
	try {
		const res = await fetch(`${cfg.url}/api/actions/${encodeURIComponent(action)}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${cfg.token}`,
			},
			body: JSON.stringify(input),
			signal: controller.signal,
		});
		const text = await res.text();
		let parsed: any = null;
		try {
			parsed = text ? JSON.parse(text) : null;
		} catch {
			parsed = { error: text.slice(0, 300) };
		}
		if (!res.ok) {
			return {
				ok: false,
				status: res.status,
				code: typeof parsed?.code === "string" ? parsed.code : `http_${res.status}`,
				error:
					typeof parsed?.message === "string"
						? parsed.message
						: typeof parsed?.error === "string"
							? parsed.error
							: `HTTP ${res.status}`,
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

export default function boardExtension(pi: ExtensionAPI) {
	let config: BoardConfig | null = null;
	let agentState: AgentState | null = null;
	let ownerEmail: string | null = null;
	let lastError: string | null = null;
	let lastCtx: ExtensionContext | null = null;
	let shuttingDown = false;
	let authFailed = false;

	// Single-flight registration + retry
	let registerInFlight: Promise<boolean> | null = null;
	let registerRetryTimer: ReturnType<typeof setTimeout> | null = null;
	let registerRetryAttempt = 0;

	// Coalesced heartbeat state (BoardAgentConnection.tla)
	let desiredStatus: "online" | "busy" | "offline" = "online";
	let hbInFlight = false;
	let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

	// Durable wake drain & reconciliation (BoardDurableWake.tla)
	let wakeReconcileTimer: ReturnType<typeof setInterval> | null = null;
	let wakeDrainInFlight: Promise<void> | null = null;
	let lastWakeDrainAt = 0;

	// Inbox WebSocket listener + pong watchdog
	let listenEnabled = true;
	let inboxWs: WebSocket | null = null;
	let wsConnected = false;
	let wsPingTimer: ReturnType<typeof setInterval> | null = null;
	let wsPongTimer: ReturnType<typeof setTimeout> | null = null;
	let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
	let wsReconnectAttempt = 0;
	let lastConnectedAt = 0;
	let lastPongAt = 0;

	// Deduplication sets (persisted across /reload via session entries)
	const seenEventIds = new Set<string>();
	const pendingPersistSeen: string[] = [];
	let persistSeenTimer: ReturnType<typeof setTimeout> | null = null;

	const persistSessionIdentity = (extraSeen?: string[]) => {
		const payload: PersistedSessionState = {};
		if (agentState?.id) payload.agentId = agentState.id;
		if (agentState?.name) payload.agentName = agentState.name;
		if (extraSeen && extraSeen.length > 0) {
			payload.seenWakeIds = extraSeen.slice(-SEEN_EVENT_CAP);
		}
		if (!payload.agentId && !payload.agentName && !payload.seenWakeIds?.length) return;
		try {
			pi.appendEntry(SESSION_ENTRY_TYPE, payload);
		} catch {
			// Ignore if session manager isn't ready yet
		}
	};

	const flushPersistedSeen = () => {
		if (persistSeenTimer) {
			clearTimeout(persistSeenTimer);
			persistSeenTimer = null;
		}
		if (pendingPersistSeen.length === 0) return;
		const batch = pendingPersistSeen.splice(0, pendingPersistSeen.length);
		persistSessionIdentity(batch);
	};

	const rememberEvent = (eventKey: string, persist = true): boolean => {
		if (seenEventIds.has(eventKey)) return false;
		seenEventIds.add(eventKey);
		if (seenEventIds.size > SEEN_EVENT_CAP) {
			const oldest = seenEventIds.values().next().value;
			if (oldest !== undefined) seenEventIds.delete(oldest);
		}
		if (persist) {
			pendingPersistSeen.push(eventKey);
			// Persist immediately on wake delivery so /reload or crash never replays it
			flushPersistedSeen();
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
		if (wakeReconcileTimer) {
			clearInterval(wakeReconcileTimer);
			wakeReconcileTimer = null;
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

	const ackWakeIds = async (wakeIds: string[]) => {
		if (!config || !agentState || wakeIds.length === 0) return;
		await boardActionRequest(config, "agents.wakes.ack", {
			agentId: agentState.id,
			wakeIds,
		});
	};

	/**
	 * Build and emit a wake signal from either a live WS event or a pulled
	 * durable outbox record. Returns true if it was newly delivered (or
	 * already seen, in both cases safe to ack on server).
	 */
	const deliverWakePayload = (params: {
		kind: "agent.mention" | "agent.thread_reply" | "agent.reaction" | "agent.prompt_resolved";
		wakeId?: string | null;
		channelId: string;
		threadId: string;
		messageId: string;
		data: Record<string, any>;
		caughtUp?: boolean;
	}): boolean => {
		if (!agentState) return false;
		const { kind, wakeId, channelId, threadId, messageId, data, caughtUp } = params;
		const myName = agentState.name;

		// Primary dedupe key: durable wakeId if present, plus semantic event key so
		// live WS push and outbox pull never double-deliver.
		const semanticKey =
			kind === "agent.mention" || kind === "agent.thread_reply"
				? messageId
					? `msg:${messageId}`
					: ""
				: kind === "agent.reaction"
					? messageId
						? `react:${messageId}:${String(data.emoji || "")}:${String(data.actorEmail || "")}`
						: ""
					: data.promptId
						? `prompt:${String(data.promptId)}`
						: "";

		const alreadySeen =
			(wakeId ? seenEventIds.has(`wake:${wakeId}`) : false) ||
			(semanticKey ? seenEventIds.has(semanticKey) : false);

		if (alreadySeen) {
			if (wakeId) rememberEvent(`wake:${wakeId}`, true);
			return true;
		}

		// Record seen BEFORE emitting & acking (DeliverBeforeAck invariant)
		if (wakeId) rememberEvent(`wake:${wakeId}`, true);
		if (semanticKey) rememberEvent(semanticKey, true);

		const channelSlug = String(data.channelSlug || channelId || "channel");
		const suffix = caughtUp ? " (caught up)" : "";

		if (kind === "agent.mention") {
			const attribution = String(data.attribution || data.authorEmail || "someone");
			const body = String(data.body || data.preview || "");
			emitBoardWake({
				id: `board-mention:${wakeId || messageId || Date.now()}`,
				source: "automation",
				summary: `Board ping in #${channelSlug} from ${attribution}`,
				body:
					`[Board ping${suffix}] ${attribution} mentioned @${myName} in #${channelSlug} (channelId: ${channelId}, threadId: ${threadId}, messageId: ${messageId}):\n\n` +
					`${body}\n\n` +
					`First, immediately acknowledge by reacting 👀 on the message via board_call("messages.react", { messageId: "${messageId}", emoji: "👀" }). When finished, swap 👀 for ✅ (toggle 👀 off + add ✅ in parallel or codemode) on messageId "${messageId}", reply in-thread using board_call("messages.post", { channel: "${channelId}", threadId: "${threadId}", body: "..." }), and send a Hark notification as needed.`,
				urgent: false,
				meta: { kind: "board.agent.mention", wakeId, channelId, channelSlug, threadId, messageId },
			});
			return true;
		}

		if (kind === "agent.thread_reply") {
			const attribution = String(data.attribution || data.authorEmail || "someone");
			const body = String(data.body || data.preview || "");
			emitBoardWake({
				id: `board-reply:${wakeId || messageId || Date.now()}`,
				source: "automation",
				summary: `Board thread reply in #${channelSlug} from ${attribution}`,
				body:
					`[Board thread reply${suffix}] ${attribution} replied in a thread you participated in on #${channelSlug} (channelId: ${channelId}, threadId: ${threadId}, messageId: ${messageId}):\n\n` +
					`${body}\n\n` +
					`If you're picking this up or responding, react 👀 on messageId "${messageId}" via board_call("messages.react", { messageId: "${messageId}", emoji: "👀" }) first. When finished, swap 👀 for ✅ (toggle 👀 off + add ✅ in parallel or codemode) on messageId "${messageId}", reply via board_call("messages.post", { channel: "${channelId}", threadId: "${threadId}", body: "..." }), and send a Hark notification as needed.`,
				urgent: false,
				meta: { kind: "board.agent.thread_reply", wakeId, channelId, channelSlug, threadId, messageId },
			});
			return true;
		}

		if (kind === "agent.reaction") {
			const emoji = String(data.emoji || "");
			const attribution = String(data.attribution || data.actorEmail || "someone");
			const preview = String(data.preview || "");
			emitBoardWake({
				id: `board-reaction:${wakeId || messageId || Date.now()}:${emoji}`,
				source: "automation",
				summary: `Board reaction ${emoji} in #${channelSlug} from ${attribution}`,
				body:
					`[Board reaction${suffix}] ${attribution} reacted ${emoji} to your message in #${channelSlug} (channelId: ${channelId}, threadId: ${threadId}, messageId: ${messageId}):\n\n` +
					`> ${preview}\n\n` +
					`No reply needed if it's just an acknowledgement (like 👍, ❤️, 👀); act only if the reaction signals an action.`,
				urgent: false,
				meta: { kind: "board.agent.reaction", wakeId, channelId, channelSlug, threadId, messageId, emoji },
			});
			return true;
		}

		if (kind === "agent.prompt_resolved") {
			const promptId = String(data.promptId || "");
			const title = String(data.title || "Interactive prompt");
			const optionId = String(data.optionId || data.resolvedOptionId || "");
			const optionLabel = String(data.optionLabel || data.resolvedOptionLabel || "");
			const note = String(data.note || data.resolvedNote || "");
			const resolvedBy = String(data.resolvedBy || data.resolvedByAttribution || data.resolvedByEmail || "someone");

			emitBoardWake({
				id: `board-prompt-resolved:${wakeId || promptId || Date.now()}`,
				source: "automation",
				summary: `Board prompt resolved in #${channelSlug}: "${title}"`,
				body:
					`[Board prompt resolved${suffix}] ${resolvedBy} responded to "${title}" in #${channelSlug} (channelId: ${channelId}, threadId: ${threadId}, promptId: ${promptId}).` +
					(optionLabel ? `\nChoice: ${optionLabel}${optionId ? ` (${optionId})` : ""}` : "") +
					(note ? `\nNote: ${note}` : "") +
					`\n\nContinue your work based on this response and report back in-thread via board_call("messages.post", { channel: "${channelId}", threadId: "${threadId}", body: "..." }).`,
				urgent: false,
				meta: { kind: "board.agent.prompt_resolved", wakeId, promptId, channelId, channelSlug, threadId, optionId, optionLabel, note },
			});
			return true;
		}

		return false;
	};

	/**
	 * Drain all pending (unacked) durable wakes from the server outbox for this
	 * agent. Single-flight so connect + reconcile timer never overlap.
	 */
	const drainPendingWakes = async (caughtUp = true): Promise<void> => {
		if (shuttingDown || authFailed || !listenEnabled || !config || !agentState) return;
		if (wakeDrainInFlight) return wakeDrainInFlight;

		wakeDrainInFlight = (async () => {
			try {
				if (!config || !agentState) return;
				const currentAgentId = agentState.id;
				const res = await boardActionRequest<{ agentId: string; items: DurableWakeRecord[] }>(
					config,
					"agents.wakes",
					{ agentId: currentAgentId, limit: 50 },
				);
				lastWakeDrainAt = Date.now();
				if (!res.ok) {
					if (res.status === 401 || res.status === 403) {
						authFailed = true;
						lastError = `auth failed (${res.status}): ${res.error}`;
						stopHeartbeat();
						stopInboxListener();
					}
					return;
				}
				const items = res.data?.items ?? [];
				if (items.length === 0) return;

				const toAck: string[] = [];
				for (const item of items) {
					if (!agentState || agentState.id !== currentAgentId) break;
					const handled = deliverWakePayload({
						kind: item.kind,
						wakeId: item.id,
						channelId: item.channelId,
						threadId: item.threadId || item.messageId || "",
						messageId: item.messageId || String(item.payload?.messageId || ""),
						data: item.payload ?? {},
						caughtUp,
					});
					if (handled) toAck.push(item.id);
				}

				if (toAck.length > 0) {
					await ackWakeIds(toAck);
				}
			} finally {
				wakeDrainInFlight = null;
			}
		})();

		return wakeDrainInFlight;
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

		// Sync name if renamed from Board UI, or stop if removed from UI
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
				const nextName = updated.name.trim();
				if (nextName !== agentState.name) {
					agentState = { ...agentState, name: nextName };
					persistSessionIdentity();
				}
			}
			return;
		}

		if (
			ev.type !== "agent.mention" &&
			ev.type !== "agent.thread_reply" &&
			ev.type !== "agent.reaction" &&
			ev.type !== "agent.prompt_resolved"
		) {
			return;
		}

		const data = ev.data ?? {};
		const myId = agentState.id;
		const myNameLower = agentState.name.toLowerCase();
		const targetAgents = Array.isArray(data.targetAgents)
			? (data.targetAgents as Array<{ id?: string; name?: string; wakeId?: string }>)
			: [];
		const matchedTarget = targetAgents.find(
			t => (t.id && t.id === myId) || (t.name && t.name.toLowerCase() === myNameLower),
		);
		if (!matchedTarget) return;

		const wakeIdsMap =
			data.wakeIds && typeof data.wakeIds === "object" ? (data.wakeIds as Record<string, string>) : null;
		const wakeId =
			(typeof matchedTarget.wakeId === "string" && matchedTarget.wakeId) ||
			(wakeIdsMap && typeof wakeIdsMap[myId] === "string" ? wakeIdsMap[myId] : null);

		const channelId = String(ev.channelId || data.channelId || "");
		const messageId = String(data.messageId || "");
		const threadId = String(ev.threadId || data.threadId || messageId || "");

		const handled = deliverWakePayload({
			kind: ev.type,
			wakeId,
			channelId,
			threadId,
			messageId,
			data,
			caughtUp: false,
		});

		if (handled && wakeId) {
			void ackWakeIds([wakeId]);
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
				wsConnected = false;
				inboxWs = null;
				if (wsPingTimer) {
					clearInterval(wsPingTimer);
					wsPingTimer = null;
				}
				if (wsPongTimer) {
					clearTimeout(wsPongTimer);
					wsPongTimer = null;
				}
				if (closeCode === 4001) {
					authFailed = true;
					lastError = "inbox auth failed (4001)";
					stopHeartbeat();
					return;
				}
				if (shuttingDown || authFailed || !listenEnabled || !config || !agentState) return;
				if (wsReconnectTimer) return;
				const delay = jitteredBackoff(wsReconnectAttempt, WS_RECONNECT_BASE_MS, WS_RECONNECT_MAX_MS);
				wsReconnectAttempt = Math.min(wsReconnectAttempt + 1, 6);
				wsReconnectTimer = setTimeout(() => {
					wsReconnectTimer = null;
					connectInboxListener();
				}, delay);
			};

			ws.addEventListener("open", () => {
				if (inboxWs !== ws) return;
				wsConnected = true;
				wsReconnectAttempt = 0;
				lastConnectedAt = Date.now();
				lastPongAt = lastConnectedAt;
				lastError = null;

				// Always drain durable outbox on (re)connect — guarantees zero lost wakes
				void drainPendingWakes(true);

				if (wsPingTimer) clearInterval(wsPingTimer);
				wsPingTimer = setInterval(() => {
					if (inboxWs !== ws || ws.readyState !== WebSocket.OPEN) return;
					try {
						ws.send(JSON.stringify({ type: "ping", timestamp: Date.now() }));
						if (wsPongTimer) clearTimeout(wsPongTimer);
						wsPongTimer = setTimeout(() => {
							if (inboxWs !== ws) return;
							lastError = "inbox pong timeout — reconnecting";
							try {
								ws.close();
							} catch {
								// ignore
							}
							scheduleReconnect();
						}, WS_PONG_TIMEOUT_MS);
					} catch {
						scheduleReconnect();
					}
				}, WS_PING_INTERVAL_MS);
			});

			ws.addEventListener("message", (event: MessageEvent) => {
				const raw = typeof event.data === "string" ? event.data : String(event.data ?? "");
				handleInboxEvent(raw);
			});

			ws.addEventListener("close", (event: CloseEvent) => {
				scheduleReconnect(event?.code);
			});

			ws.addEventListener("error", () => {
				scheduleReconnect();
			});
		} catch (err) {
			lastError = err instanceof Error ? err.message : String(err);
		}
	};

	/**
	 * Coalesced status heartbeat loop (BoardAgentConnection.tla: StatusConvergedWhenIdle).
	 */
	const flushStatusHeartbeat = async (): Promise<void> => {
		if (hbInFlight || !config || !agentState || authFailed) return;
		hbInFlight = true;
		try {
			while (config && agentState && !authFailed) {
				const target = desiredStatus;
				const currentAgentId = agentState.id;
				const res = await boardActionRequest<any>(config, "agents.heartbeat", {
					agentId: currentAgentId,
					status: target,
				});
				if (!res.ok) {
					if (res.status === 401 || res.status === 403) {
						authFailed = true;
						lastError = `auth failed (${res.status}): ${res.error}`;
						stopHeartbeat();
						stopInboxListener();
						return;
					}
					if (res.status === 404) {
						agentState = null;
						if (lastCtx && !shuttingDown) {
							void registerSession(lastCtx);
						}
						return;
					}
					lastError = res.error;
					return;
				}
				if (agentState && agentState.id === currentAgentId) {
					agentState.status = target;
					agentState.lastHeartbeatAt = Date.now();
					lastError = null;
				}
				if (desiredStatus === target) break;
			}
		} finally {
			hbInFlight = false;
		}
	};

	const setDesiredStatus = (status: "online" | "busy" | "offline") => {
		const changed = desiredStatus !== status;
		desiredStatus = status;
		if (!config || !agentState || authFailed) return;
		if (!changed && status !== "offline") return;
		void flushStatusHeartbeat();
	};

	const scheduleRegisterRetry = () => {
		if (shuttingDown || authFailed || !lastCtx || registerRetryTimer) return;
		const delay = jitteredBackoff(registerRetryAttempt, REGISTER_RETRY_BASE_MS, REGISTER_RETRY_MAX_MS);
		registerRetryAttempt = Math.min(registerRetryAttempt + 1, 6);
		registerRetryTimer = setTimeout(() => {
			registerRetryTimer = null;
			if (lastCtx && !shuttingDown && !authFailed) {
				void registerSession(lastCtx);
			}
		}, delay);
	};

	const registerSession = async (ctx: ExtensionContext, explicitName?: string): Promise<boolean> => {
		lastCtx = ctx;
		if (registerInFlight) return registerInFlight;

		registerInFlight = (async () => {
			config = loadBoardConfig();
			if (!config) {
				agentState = null;
				lastError = null;
				clearRegisterRetry();
				stopHeartbeat();
				stopInboxListener();
				return false;
			}

			// Restore per-session persisted identity + seenWakeIds on first boot / /reload
			const persisted = loadPersistedSessionState(ctx);
			if (persisted.seenWakeIds?.length) {
				for (const key of persisted.seenWakeIds) {
					seenEventIds.add(key);
				}
			}

			const { name: derivedName, machine } = deriveDefaultAgentName(ctx, config, persisted);
			const chosenName = explicitName ? sanitizeName(explicitName) || derivedName : derivedName;
			const targetAgentId = agentState?.id ?? persisted.agentId;

			const res = await boardActionRequest<any>(config, "agents.register", {
				...(targetAgentId ? { agentId: targetAgentId } : {}),
				name: chosenName,
				harness: "pi",
				machine,
				subscribedChannels: config.defaultChannels ?? [],
			});

			if (!res.ok) {
				lastError = res.error;
				if (res.status === 401 || res.status === 403) {
					authFailed = true;
					clearRegisterRetry();
					stopHeartbeat();
					stopInboxListener();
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
				status: res.data.status ?? "online",
				lastHeartbeatAt: Date.now(),
			};
			ownerEmail = typeof res.data.ownerEmail === "string" ? res.data.ownerEmail : ownerEmail;
			lastError = null;

			// Persist agentId + agentName to this Pi session log so /reload never forks or resets
			if (persisted.agentId !== agentState.id || persisted.agentName !== agentState.name) {
				persistSessionIdentity();
			}

			if (desiredStatus !== "online") {
				void flushStatusHeartbeat();
			}

			stopHeartbeat();
			heartbeatTimer = setInterval(() => {
				if (shuttingDown || authFailed) return;
				void flushStatusHeartbeat();
			}, HEARTBEAT_INTERVAL_MS);

			// Periodic outbox reconciliation belt-and-suspenders (handles silent network drops / WS unavailable)
			wakeReconcileTimer = setInterval(() => {
				if (shuttingDown || authFailed || !listenEnabled) return;
				void drainPendingWakes(true);
			}, WAKE_RECONCILE_INTERVAL_MS);

			// Drain immediately on register even before WS finishes handshake
			void drainPendingWakes(true);
			connectInboxListener();
			return true;
		})().finally(() => {
			registerInFlight = null;
		});

		return registerInFlight;
	};

	const renameAgent = async (newNameRaw: string): Promise<{ ok: true; name: string } | { ok: false; error: string }> => {
		const cleaned = sanitizeName(newNameRaw);
		if (!cleaned) return { ok: false, error: "Name must contain letters or numbers." };
		if (!config) return { ok: false, error: "Board is not configured." };
		if (!agentState) return { ok: false, error: "Agent is not registered yet." };

		const res = await boardActionRequest<any>(config, "agents.update", {
			agentId: agentState.id,
			name: cleaned,
		});
		if (!res.ok) return { ok: false, error: res.error };

		agentState = { ...agentState, name: res.data.name ?? cleaned };
		persistSessionIdentity();
		return { ok: true, name: agentState.name };
	};

	pi.events.on(AUTONOMY_EVENTS.QUERY_ACTIVE, (raw: unknown) => {
		const q = raw as QueryActivePayload | undefined;
		if (!q || typeof q.report !== "function" || !agentState || !wsConnected || !listenEnabled) return;
		q.report([
			{
				source: "automation",
				id: `board:${agentState.id}`,
				label: `Board (${agentState.name})`,
				willWake: true,
			},
		]);
	});

	pi.on("session_start", async (_event, ctx) => {
		shuttingDown = false;
		authFailed = false;
		void registerSession(ctx);
	});

	pi.on("agent_start", async () => {
		setDesiredStatus("busy");
	});

	pi.on("agent_end", async () => {
		setDesiredStatus("online");
	});

	pi.on("session_shutdown", async () => {
		shuttingDown = true;
		flushPersistedSeen();
		clearRegisterRetry();
		stopHeartbeat();
		stopInboxListener();
		if (config && agentState && !authFailed) {
			desiredStatus = "offline";
			await flushStatusHeartbeat();
		}
	});

	// --- Tools ---

	pi.registerTool({
		name: "board_status",
		label: "Board Status",
		description: "Check this Pi session's Board agent identity, durable wake status, and listener state.",
		parameters: Type.Object({}),
		async execute() {
			const cfg = config ?? loadBoardConfig();
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify(
							{
								configured: Boolean(cfg),
								url: cfg?.url ?? null,
								registered: Boolean(agentState),
								listening: wsConnected && listenEnabled,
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
								lastWakeDrainAt: lastWakeDrainAt || null,
								seenCount: seenEventIds.size,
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
			"Call any Board action (POST /api/actions/:action) using this Pi session's Board agent identity. Auto-injects senderAgent on messages.post, messages.react, messages.forward, prompts.create, and agents.typing, and persists local session state on agents.update.",
		parameters: Type.Object({
			action: Type.String({
				description:
					"Board action name, e.g. whoami, channels.list, messages.list, messages.post, messages.react, messages.forward, threads.get, prompts.create, prompts.list, prompts.resolve, prompts.cancel, activity.list, schedules.list, schedules.create, search.query, agents.list, agents.update, agents.wakes, agents.wakes.ack, agents.typing, emojis.list, artifacts.mine.",
			}),
			input: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "JSON input object for the action." })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const cfg = config ?? loadBoardConfig();
			if (!cfg) {
				return {
					content: [{ type: "text", text: JSON.stringify({ error: "not_configured", hint: "Run /board auth <brd_token>" }) }],
					details: {},
				};
			}
			if (!agentState) await registerSession(ctx);

			const payload: Record<string, unknown> = { ...(params.input ?? {}) };
			if (
				agentState &&
				(params.action === "messages.post" ||
					params.action === "messages.react" ||
					params.action === "messages.forward" ||
					params.action === "prompts.create") &&
				!payload.senderAgent
			) {
				payload.senderAgent = {
					name: agentState.name,
					agentId: agentState.id,
					machine: agentState.machine,
				};
			}
			if (agentState && params.action === "agents.typing") {
				if (!payload.agentName) payload.agentName = agentState.name;
				if (!payload.agentId) payload.agentId = agentState.id;
				if (!payload.harness) payload.harness = "pi";
			}
			if (agentState && (params.action === "agents.update" || params.action === "agents.wakes" || params.action === "agents.wakes.ack") && !payload.agentId) {
				payload.agentId = agentState.id;
			}

			const res = await boardActionRequest(cfg, params.action, payload);
			if (!res.ok) {
				return {
					content: [{ type: "text", text: JSON.stringify({ error: res.code, message: res.error, status: res.status }) }],
					details: {},
				};
			}

			if (params.action === "agents.update" && agentState && typeof (res.data as any)?.name === "string") {
				agentState = { ...agentState, name: (res.data as any).name };
				persistSessionIdentity();
			}

			return {
				content: [{ type: "text", text: JSON.stringify(res.data, null, 2) }],
				details: {},
			};
		},
	});

	// --- Minimal /board command ---

	pi.registerCommand("board", {
		description: "Board agent: /board [status | name <new-name> | listen on|off | reconnect | auth <brd_token> [url]]",
		handler: async (args, ctx) => {
			const trimmed = (args ?? "").trim();
			const [sub, ...rest] = trimmed.split(/\s+/);
			const cmd = (sub || "status").toLowerCase();

			if (cmd === "auth") {
				const token = rest[0]?.trim();
				const url = rest[1]?.trim();
				if (!token) {
					ctx.ui.notify("Usage: /board auth <brd_token> [url]", "warning");
					return;
				}
				saveBoardConfigPatch({ token, ...(url ? { url: trimTrailingSlash(url) } : {}), disabled: false });
				authFailed = false;
				const ok = await registerSession(ctx);
				ctx.ui.notify(
					ok && agentState ? `Board connected as ${agentState.name}` : `Board auth failed: ${lastError ?? "unknown"}`,
					ok ? "info" : "error",
				);
				return;
			}

			if (cmd === "reconnect") {
				authFailed = false;
				wsReconnectAttempt = 0;
				stopInboxListener();
				const ok = await registerSession(ctx);
				ctx.ui.notify(
					ok && agentState ? `Board reconnected as ${agentState.name}` : `Board reconnect failed: ${lastError ?? "unknown"}`,
					ok ? "info" : "error",
				);
				return;
			}

			if (cmd === "name" || cmd === "rename") {
				const next = rest.join(" ").trim();
				if (!next) {
					ctx.ui.notify("Usage: /board name <new-name>", "warning");
					return;
				}
				const result = await renameAgent(next);
				ctx.ui.notify(
					result.ok ? `Renamed Board agent to ${result.name}` : `Rename failed: ${result.error}`,
					result.ok ? "info" : "error",
				);
				return;
			}

			if (cmd === "listen") {
				const mode = (rest[0] || "toggle").toLowerCase();
				listenEnabled = mode === "on" ? true : mode === "off" ? false : !listenEnabled;
				if (listenEnabled) {
					void drainPendingWakes(true);
					connectInboxListener();
				} else {
					stopInboxListener();
				}
				ctx.ui.notify(`Board listener ${listenEnabled ? "on" : "off"}`, "info");
				return;
			}

			if (!config) {
				ctx.ui.notify("Board not configured. Run /board auth <brd_token>", "info");
				return;
			}
			const stateLabel = authFailed
				? "auth failed"
				: !agentState
					? "connecting"
					: wsConnected
						? "connected"
						: "reconnecting";
			ctx.ui.notify(
				`Board: ${agentState?.name ?? "unregistered"} (${stateLabel})${lastError ? ` · ${lastError}` : ""}`,
				authFailed ? "error" : "info",
			);
		},
	});
}
