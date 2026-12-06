/**
 * Unified Automations (`automations.ts`)
 *
 * Replaces both `watch.ts` and `mcp-events.ts` with one trigger -> action engine:
 *
 * Triggers:
 * - `every` : interval in seconds (e.g. 60, 300)
 * - `at`    : one-shot timestamp ("in 15m", "in 1h30m", ISO-8601, epoch ms)
 * - `cron`  : 5-field cron expression + optional IANA timezone
 * - `event` : zero-token push events via ntfy SSE or lazy local 127.0.0.1 HTTP webhook
 *
 * Actions (zero LLM tokens until they decide to wake the agent):
 * - `code`  : QuickJS codemode script (`pi-codemode`) with `tools.bash`, `tools.read`,
 *             `tools.fetch`, all configured MCP tools (`mcp__<server>__<tool>`),
 *             persistent `state`, and `{ state, now, runs, args, event? }`.
 *             Returning nothing = silent 0-token tick.
 *             Returning a string or `{ state?, done?, send?: { prompt, urgent? } }` wakes the agent.
 * - `shell` : shell command polled/triggered with `wakeOn: "change" | "exit_zero" | "regex"`
 *             (volatile timestamp/duration stripping + SHA-256 diff, exact parity with `watch.ts`).
 * - `prompt`: wakes the agent directly with a prompt (or the raw event payload).
 *
 * Scopes:
 * - `session` (default): lives in this Pi session, persisted in session custom entries
 *   so it survives `/reload` and resume, auto-cleaned on `/new`.
 * - `global`: computer-level automation persisted in `~/.pi/agent/automations.json`.
 *   Coordinated across live Pi sessions via a lightweight leader lease
 *   (`~/.pi/agent/automations.lock.json`): whichever Pi session holds the lease runs
 *   global automations and wakes that session when one fires.
 *
 * All wakes route through `AUTONOMY_EVENTS.WAKE` (`autonomy.ts` arbiter).
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { CustomEntry, ExtensionAPI, ExtensionContext, FileEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import {
	AUTONOMY_EVENTS,
	type QueryActivePayload,
	type WakeSignal,
} from "../lib/autonomy-signals.ts";
import { runAutomationCode } from "../lib/automation-code-runner.ts";
import {
	type AutomationAction,
	type AutomationRecord,
	type AutomationScope,
	type AutomationTrigger,
	readGlobalStore,
	releaseLeaderLease,
	tryAcquireOrRenewLease,
	writeGlobalStore,
} from "../lib/automation-store.ts";
import { nextCronTime, parseAtTime, parseCron } from "../lib/cron.ts";

const STATUS_KEY = "active-automations";
const SESSION_ENTRY_TYPE = "automation-state";

const DEFAULT_NTFY_BASE_URL = "https://ntfy.cloud.abhia.dev";
const DEFAULT_HTTP_HOST = "127.0.0.1";
const MAX_HTTP_BODY_BYTES = 256 * 1024;
const MAX_WAKE_TEXT_CHARS = 8_000;
const MAX_SHELL_OUTPUT_CHARS = 4_000;
const SHELL_TIMEOUT_MS = 30_000;
const MAX_CONSECUTIVE_ERRORS = 5;
const SCHEDULER_TICK_MS = 1_000;
const LEADER_POLL_MS = 10_000;
const RECONNECT_BACKOFF_MS = [2_000, 5_000, 10_000, 30_000, 60_000];

interface EventsConfigFile {
	ntfy?: { baseUrl?: string; token?: string };
	http?: { host?: string; port?: number; secret?: string };
}

interface IncomingEvent {
	id: string;
	transport: "ntfy" | "http";
	topic: string;
	event?: string;
	title?: string;
	tags?: string[];
	priority?: number;
	timestamp: string;
	payload: unknown;
	rawText: string;
}

interface EventRuntime {
	abortController?: AbortController;
	reconnectTimer?: ReturnType<typeof setTimeout>;
	reconnectAttempt: number;
}

function loadEventsConfig(): EventsConfigFile {
	const cfgPath = path.join(os.homedir(), ".pi", "agent", "events.json");
	try {
		if (!fs.existsSync(cfgPath)) return {};
		return JSON.parse(fs.readFileSync(cfgPath, "utf8")) as EventsConfigFile;
	} catch {
		return {};
	}
}

function resolveNtfyToken(cfg: EventsConfigFile): string | undefined {
	return process.env.PI_NTFY_TOKEN?.trim() || cfg.ntfy?.token?.trim() || undefined;
}

function normalizeForHash(text: string): string {
	return text
		.replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<TS>")
		.replace(/\b\d{1,2}:\d{2}:\d{2}\b/g, "<TIME>")
		.replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|m|h|sec|secs|min|mins)\b/gi, "<DUR>")
		.replace(/\b\d+\s+(?:seconds?|minutes?|hours?)\s+ago\b/gi, "<AGO>")
		.replace(/\r\n/g, "\n")
		.trim();
}

function sha256(text: string): string {
	return crypto.createHash("sha256").update(text).digest("hex");
}

function truncateText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}\n… (truncated ${text.length - maxChars} chars)`;
}

function singleLine(text: string, max = 72): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function formatDuration(ms: number): string {
	const sec = Math.max(0, Math.round(ms / 1000));
	if (sec < 60) return `${sec}s`;
	if (sec < 3600) {
		const m = Math.floor(sec / 60);
		const s = sec % 60;
		return s ? `${m}m${s}s` : `${m}m`;
	}
	const h = Math.floor(sec / 3600);
	const m = Math.floor((sec % 3600) / 60);
	return m ? `${h}h${m}m` : `${h}h`;
}

function verifyHmacSignature(secret: string, rawBody: Buffer, header: string | undefined): boolean {
	if (!header) return false;
	const cleaned = header.trim().replace(/^sha256=/i, "");
	const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
	try {
		const a = Buffer.from(cleaned, "hex");
		const b = Buffer.from(expected, "hex");
		return a.length === b.length && crypto.timingSafeEqual(a, b);
	} catch {
		return false;
	}
}

function runShellCommand(
	command: string,
	cwd: string,
	timeoutMs: number,
): Promise<{ output: string; exitCode: number | null; timedOut: boolean }> {
	return new Promise((resolve) => {
		const shell = process.env.SHELL || "/bin/bash";
		let stdout = "";
		let stderr = "";
		let timedOut = false;

		const child = spawn(shell, ["-lc", command], {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: process.env,
		});

		const timer = setTimeout(() => {
			timedOut = true;
			try {
				child.kill("SIGKILL");
			} catch {
				// ignore
			}
		}, timeoutMs);
		timer.unref?.();

		child.stdout?.on("data", (d: Buffer) => {
			if (stdout.length < 256 * 1024) stdout += d.toString("utf8");
		});
		child.stderr?.on("data", (d: Buffer) => {
			if (stderr.length < 256 * 1024) stderr += d.toString("utf8");
		});
		child.on("error", (err) => {
			clearTimeout(timer);
			resolve({ output: `spawn error: ${err.message}`, exitCode: -1, timedOut: false });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			const combined = [stdout, stderr].filter(Boolean).join(stdout && stderr ? "\n" : "");
			resolve({ output: combined, exitCode: code, timedOut });
		});
	});
}

function computeNextRunAt(trigger: AutomationTrigger, now: number): number | undefined {
	switch (trigger.type) {
		case "every":
			return now + trigger.intervalSec * 1000;
		case "at":
			return trigger.atMs;
		case "cron": {
			const sched = parseCron(trigger.expression);
			const next = nextCronTime(sched, now, trigger.timeZone);
			return next ?? undefined;
		}
		case "event":
			return undefined;
	}
}

function describeTrigger(trigger: AutomationTrigger): string {
	switch (trigger.type) {
		case "every":
			return `every ${formatDuration(trigger.intervalSec * 1000)}`;
		case "at":
			return `at ${new Date(trigger.atMs).toISOString()}`;
		case "cron":
			return `cron "${trigger.expression}"${trigger.timeZone ? ` (${trigger.timeZone})` : ""}`;
		case "event":
			return `event ${trigger.transport}:${trigger.topic}${trigger.eventFilter ? ` [${trigger.eventFilter}]` : ""}`;
	}
}

function describeAction(action: AutomationAction): string {
	switch (action.type) {
		case "code":
			return `code (${action.code.split("\n").length}L)`;
		case "shell":
			return `shell [${action.wakeOn}] ${singleLine(action.command, 44)}`;
		case "prompt":
			return `prompt "${singleLine(action.prompt, 44)}"`;
	}
}

function readSessionAutomations(entries: readonly FileEntry[]): AutomationRecord[] {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (e.type === "custom" && (e as CustomEntry).customType === SESSION_ENTRY_TYPE) {
			const data = (e as CustomEntry).data as { automations?: AutomationRecord[] } | undefined;
			if (Array.isArray(data?.automations)) {
				return data.automations.map((a) => ({ ...a }));
			}
		}
	}
	return [];
}

export default function automationsExtension(pi: ExtensionAPI) {
	const ownerId = `pi-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
	const hostname = os.hostname();

	const sessionAutos = new Map<string, AutomationRecord>();
	const globalAutos = new Map<string, AutomationRecord>();
	const inFlight = new Set<string>();
	const eventQueue = new Map<string, IncomingEvent[]>();
	const eventRuntimes = new Map<string, EventRuntime>();

	let nextSessionSeq = 1;
	let isGlobalLeader = false;
	let latestCtx: ExtensionContext | undefined;
	let schedulerTimer: ReturnType<typeof setInterval> | undefined;
	let leaderTimer: ReturnType<typeof setInterval> | undefined;
	let httpServer: http.Server | undefined;
	let httpPort: number | undefined;
	let httpSecret: string | undefined;

	function allVisibleAutomations(): AutomationRecord[] {
		const list = [...sessionAutos.values()];
		for (const g of globalAutos.values()) list.push(g);
		return list;
	}

	function activeAutomations(): AutomationRecord[] {
		return allVisibleAutomations().filter((a) => a.status === "active");
	}

	function persistSession() {
		try {
			pi.appendEntry(SESSION_ENTRY_TYPE, {
				automations: [...sessionAutos.values()],
			});
		} catch {
			// ignore if session not ready
		}
	}

	function syncGlobalFromDisk() {
		const store = readGlobalStore();
		const seen = new Set<string>();
		for (const rec of store.automations) {
			seen.add(rec.id);
			// Don't overwrite an in-flight record's live state mid-execution
			if (!inFlight.has(rec.id)) {
				globalAutos.set(rec.id, rec);
			}
		}
		for (const id of [...globalAutos.keys()]) {
			if (!seen.has(id) && !inFlight.has(id)) {
				globalAutos.delete(id);
			}
		}
	}

	function saveGlobalToDisk() {
		const current = readGlobalStore();
		writeGlobalStore({
			version: 1,
			nextSeq: current.nextSeq,
			automations: [...globalAutos.values()],
		});
	}

	function saveRecord(rec: AutomationRecord) {
		if (rec.scope === "global") {
			globalAutos.set(rec.id, rec);
			saveGlobalToDisk();
		} else {
			sessionAutos.set(rec.id, rec);
			persistSession();
		}
		updateStatusBar();
	}

	function updateStatusBar() {
		if (!latestCtx?.hasUI) return;
		const active = activeAutomations();
		if (active.length === 0) {
			latestCtx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		const theme = latestCtx.ui.theme;
		const sessionCount = active.filter((a) => a.scope === "session").length;
		const globalCount = active.filter((a) => a.scope === "global").length;
		const label =
			globalCount > 0 && sessionCount > 0
				? `${active.length} auto (${sessionCount}s/${globalCount}g)`
				: globalCount > 0
					? `${globalCount} global auto${globalCount === 1 ? "" : "s"}`
					: `${sessionCount} auto${sessionCount === 1 ? "" : "s"}`;
		latestCtx.ui.setStatus(STATUS_KEY, theme.fg("accent", `◷ ${label}`));
	}

	function emitWake(rec: AutomationRecord, summary: string, body: string, urgent = false, meta?: Record<string, unknown>) {
		const now = Date.now();
		if (rec.lastWakeAt && now - rec.lastWakeAt < rec.minWakeIntervalSec * 1000 && !urgent) {
			return false;
		}
		rec.lastWakeAt = now;
		rec.wakes += 1;

		const signal: WakeSignal = {
			source: "automation",
			id: rec.id,
			summary: `${rec.name}: ${summary}`,
			body: truncateText(body, MAX_WAKE_TEXT_CHARS),
			urgent: urgent || rec.urgent,
			meta: {
				automationId: rec.id,
				scope: rec.scope,
				trigger: rec.trigger.type,
				action: rec.action.type,
				...meta,
			},
		};
		pi.events.emit(AUTONOMY_EVENTS.WAKE, signal);
		return true;
	}

	function stopEventRuntime(id: string) {
		const rt = eventRuntimes.get(id);
		if (rt) {
			rt.abortController?.abort();
			if (rt.reconnectTimer) clearTimeout(rt.reconnectTimer);
			eventRuntimes.delete(id);
		}
		eventQueue.delete(id);
		maybeShutdownHttpServer();
	}

	function maybeShutdownHttpServer() {
		if (!httpServer) return;
		const hasActiveHttp = activeAutomations().some(
			(a) =>
				a.trigger.type === "event" &&
				a.trigger.transport === "http" &&
				(a.scope === "session" || isGlobalLeader),
		);
		if (!hasActiveHttp) {
			try {
				httpServer.close();
			} catch {
				// ignore
			}
			httpServer = undefined;
			httpPort = undefined;
		}
	}

	async function ensureHttpServer(preferredPort?: number): Promise<{ host: string; port: number }> {
		if (httpServer && httpPort) {
			return { host: DEFAULT_HTTP_HOST, port: httpPort };
		}
		const cfg = loadEventsConfig();
		const host = cfg.http?.host || DEFAULT_HTTP_HOST;
		const port = preferredPort ?? cfg.http?.port ?? 0;
		httpSecret = process.env.PI_EVENTS_SECRET?.trim() || cfg.http?.secret?.trim() || undefined;

		return new Promise((resolve, reject) => {
			const server = http.createServer((req, res) => {
				const url = new URL(req.url || "/", `http://${host}`);
				if (req.method === "GET" && url.pathname === "/health") {
					const activeHttp = activeAutomations().filter(
						(a) => a.trigger.type === "event" && a.trigger.transport === "http",
					).length;
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ ok: true, activeAutomations: activeHttp }));
					return;
				}
				if (req.method !== "POST" || !url.pathname.startsWith("/events")) {
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "Not found" }));
					return;
				}

				const topicPart = url.pathname.replace(/^\/events\/?/, "").trim();
				const topic = decodeURIComponent(topicPart || "default");

				const chunks: Buffer[] = [];
				let total = 0;
				let tooLarge = false;

				req.on("data", (chunk: Buffer) => {
					total += chunk.length;
					if (total > MAX_HTTP_BODY_BYTES) {
						tooLarge = true;
						res.writeHead(413, { "content-type": "application/json" });
						res.end(JSON.stringify({ error: "Payload too large" }));
						req.destroy();
						return;
					}
					chunks.push(chunk);
				});

				req.on("end", () => {
					if (tooLarge) return;
					const rawBody = Buffer.concat(chunks);
					if (httpSecret) {
						const auth = req.headers.authorization;
						const sig = req.headers["x-signature-256"] as string | undefined;
						const bearerOk = auth === `Bearer ${httpSecret}`;
						const hmacOk = verifyHmacSignature(httpSecret, rawBody, sig);
						if (!bearerOk && !hmacOk) {
							res.writeHead(401, { "content-type": "application/json" });
							res.end(JSON.stringify({ error: "Unauthorized" }));
							return;
						}
					}

					const rawText = rawBody.toString("utf8");
					let payload: unknown = rawText;
					let eventName: string | undefined = req.headers["x-event"] as string | undefined;
					let title: string | undefined;
					try {
						const parsed = JSON.parse(rawText);
						payload = parsed;
						if (parsed && typeof parsed === "object") {
							const obj = parsed as Record<string, unknown>;
							if (!eventName && typeof obj.event === "string") eventName = obj.event;
							if (typeof obj.title === "string") title = obj.title;
						}
					} catch {
						// raw text payload
					}

					const incoming: IncomingEvent = {
						id: `http-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
						transport: "http",
						topic,
						event: eventName,
						title,
						timestamp: new Date().toISOString(),
						payload,
						rawText,
					};

					const matched = dispatchIncomingEvent(incoming);
					res.writeHead(202, { "content-type": "application/json" });
					res.end(JSON.stringify({ accepted: true, topic, matched }));
				});
			});

			server.on("error", reject);
			server.listen(port, host, () => {
				const addr = server.address();
				httpServer = server;
				httpPort = typeof addr === "object" && addr ? addr.port : port;
				resolve({ host, port: httpPort });
			});
		});
	}

	function matchesEventTrigger(rec: AutomationRecord, ev: IncomingEvent): boolean {
		if (rec.trigger.type !== "event") return false;
		if (rec.trigger.transport !== ev.transport) return false;
		if (rec.trigger.topic !== "*" && rec.trigger.topic !== ev.topic) return false;
		if (rec.trigger.eventFilter) {
			const evName = ev.event ?? "";
			const f = rec.trigger.eventFilter;
			if (evName !== f && !evName.startsWith(`${f}.`)) return false;
		}
		if (rec.trigger.matchRegex) {
			try {
				const re = new RegExp(rec.trigger.matchRegex, "m");
				if (!re.test(ev.rawText)) return false;
			} catch {
				return false;
			}
		}
		return true;
	}

	function enqueueEventExecution(rec: AutomationRecord, ev: IncomingEvent) {
		if (inFlight.has(rec.id)) {
			const q = eventQueue.get(rec.id) ?? [];
			if (q.length < 32) {
				q.push(ev);
				eventQueue.set(rec.id, q);
			}
			return;
		}
		void executeAutomation(rec, ev);
	}

	function dispatchIncomingEvent(ev: IncomingEvent): number {
		let matched = 0;
		for (const rec of activeAutomations()) {
			if (rec.scope === "global" && !isGlobalLeader) continue;
			if (!matchesEventTrigger(rec, ev)) continue;
			matched++;
			enqueueEventExecution(rec, ev);
		}
		return matched;
	}

	function startNtfyStream(rec: AutomationRecord) {
		if (rec.trigger.type !== "event" || rec.trigger.transport !== "ntfy") return;
		stopEventRuntime(rec.id);

		const rt: EventRuntime = { reconnectAttempt: 0 };
		eventRuntimes.set(rec.id, rt);

		const cfg = loadEventsConfig();
		const baseUrl = (rec.trigger.baseUrl || cfg.ntfy?.baseUrl || DEFAULT_NTFY_BASE_URL).replace(/\/+$/, "");
		const token = resolveNtfyToken(cfg);
		const url = `${baseUrl}/${encodeURIComponent(rec.trigger.topic)}/sse`;

		const connect = async () => {
			if (rec.status !== "active") return;
			if (rec.scope === "global" && !isGlobalLeader) return;
			if (eventRuntimes.get(rec.id) !== rt) return;

			const ac = new AbortController();
			rt.abortController = ac;

			try {
				const headers: Record<string, string> = { Accept: "text/event-stream" };
				if (token) headers.Authorization = `Bearer ${token}`;

				const res = await fetch(url, { headers, signal: ac.signal });
				if (!res.ok || !res.body) {
					throw new Error(`HTTP ${res.status}`);
				}
				rt.reconnectAttempt = 0;

				const reader = res.body.getReader();
				const decoder = new TextDecoder();
				let buf = "";

				while (true) {
					const { value, done } = await reader.read();
					if (done) break;
					buf += decoder.decode(value, { stream: true });

					let idx: number;
					while ((idx = buf.indexOf("\n\n")) !== -1) {
						const frame = buf.slice(0, idx);
						buf = buf.slice(idx + 2);
						const dataLines: string[] = [];
						for (const line of frame.split("\n")) {
							if (line.startsWith("data:")) {
								dataLines.push(line.slice(5).trimStart());
							}
						}
						if (dataLines.length === 0) continue;
						const rawData = dataLines.join("\n");
						try {
							const parsed = JSON.parse(rawData) as Record<string, unknown>;
							if (parsed.event !== "message") continue;
							const messageText = typeof parsed.message === "string" ? parsed.message : rawData;
							let payload: unknown = messageText;
							let nestedEvent: string | undefined;
							try {
								const inner = JSON.parse(messageText);
								payload = inner;
								if (inner && typeof inner === "object" && typeof (inner as Record<string, unknown>).event === "string") {
									nestedEvent = String((inner as Record<string, unknown>).event);
								}
							} catch {
								// plain text message
							}

							const incoming: IncomingEvent = {
								id: typeof parsed.id === "string" ? parsed.id : `ntfy-${Date.now()}`,
								transport: "ntfy",
								topic: typeof parsed.topic === "string" ? parsed.topic : rec.trigger.topic,
								event: nestedEvent,
								title: typeof parsed.title === "string" ? parsed.title : undefined,
								tags: Array.isArray(parsed.tags) ? parsed.tags.map(String) : undefined,
								priority: typeof parsed.priority === "number" ? parsed.priority : undefined,
								timestamp:
									typeof parsed.time === "number"
										? new Date(parsed.time * 1000).toISOString()
										: new Date().toISOString(),
								payload,
								rawText: messageText,
							};

							if (matchesEventTrigger(rec, incoming)) {
								enqueueEventExecution(rec, incoming);
							}
						} catch {
							// skip malformed frame
						}
					}
				}
			} catch {
				if (ac.signal.aborted) return;
			}

			if (rec.status !== "active" || eventRuntimes.get(rec.id) !== rt) return;
			const delay = RECONNECT_BACKOFF_MS[Math.min(rt.reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1)];
			rt.reconnectAttempt += 1;
			rt.reconnectTimer = setTimeout(() => void connect(), delay);
			rt.reconnectTimer.unref?.();
		};

		void connect();
	}

	async function ensureEventTransport(rec: AutomationRecord) {
		if (rec.status !== "active" || rec.trigger.type !== "event") return;
		if (rec.scope === "global" && !isGlobalLeader) return;
		if (rec.trigger.transport === "ntfy") {
			if (!eventRuntimes.has(rec.id)) startNtfyStream(rec);
		} else {
			await ensureHttpServer(rec.trigger.port);
		}
	}

	async function executeAutomation(rec: AutomationRecord, incomingEvent?: IncomingEvent): Promise<string> {
		if (inFlight.has(rec.id)) return "already running";
		inFlight.add(rec.id);

		const now = Date.now();
		try {
			rec.runs += 1;
			rec.lastRunAt = now;

			if (rec.action.type === "code") {
				const timeoutMs = (rec.action.timeoutSec ?? 30) * 1000;
				const result = await runAutomationCode({
					code: rec.action.code,
					input: {
						state: rec.state,
						now,
						runs: rec.runs,
						args: rec.action.args ?? {},
						event: incomingEvent,
					},
					cwd: rec.cwd,
					timeoutMs,
				});

				if (result.hasState) {
					rec.state = result.state;
				}

				if (!result.ok) {
					rec.consecutiveErrors += 1;
					rec.lastOutcome = "error";
					rec.lastError = result.error || "Unknown script error";
					if (rec.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
						rec.status = "errored";
						stopEventRuntime(rec.id);
						emitWake(
							rec,
							`stopped after ${rec.consecutiveErrors} consecutive errors`,
							`Automation "${rec.name}" (${rec.id}) errored ${rec.consecutiveErrors} times and was stopped.\n\nLast error:\n${rec.lastError}`,
							false,
						);
					}
					saveRecord(rec);
					return `error: ${rec.lastError}`;
				}

				rec.consecutiveErrors = 0;
				rec.lastError = undefined;

				const shouldComplete =
					Boolean(result.done) ||
					rec.trigger.type === "at" ||
					(rec.oneShot && Boolean(result.send));
				if (shouldComplete) {
					rec.status = "completed";
					stopEventRuntime(rec.id);
				}

				if (result.send) {
					rec.lastOutcome = "woke";
					const consoleSection = result.consoleOutput ? `\n\nConsole output:\n${result.consoleOutput}` : "";
					const delivered = emitWake(
						rec,
						singleLine(result.send.prompt, 72),
						`Automation "${rec.name}" (${rec.id}, run #${rec.runs}) triggered:\n\n${result.send.prompt}${consoleSection}`,
						Boolean(result.send.urgent),
						{ durationMs: result.durationMs, toolCalls: result.toolCalls },
					);
					saveRecord(rec);
					return delivered ? `woke (${result.durationMs}ms)` : `throttled (${result.durationMs}ms)`;
				}

				rec.lastOutcome = "silent";
				saveRecord(rec);
				return `silent (${result.durationMs}ms)`;
			}

			if (rec.action.type === "shell") {
				const res = await runShellCommand(rec.action.command, rec.cwd, SHELL_TIMEOUT_MS);
				if (res.timedOut) {
					rec.consecutiveErrors += 1;
					rec.lastOutcome = "error";
					rec.lastError = `Shell command timed out after ${SHELL_TIMEOUT_MS / 1000}s`;
					if (rec.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
						rec.status = "errored";
						stopEventRuntime(rec.id);
						emitWake(rec, "stopped after repeated timeouts", rec.lastError);
					}
					saveRecord(rec);
					return `error: ${rec.lastError}`;
				}

				rec.consecutiveErrors = 0;
				rec.lastError = undefined;

				const output = truncateText(res.output, MAX_SHELL_OUTPUT_CHARS);
				let shouldWake = false;
				let reason = "";

				if (rec.action.wakeOn === "exit_zero") {
					if (res.exitCode === 0) {
						shouldWake = true;
						reason = "command exited 0";
					}
				} else if (rec.action.wakeOn === "regex") {
					if (rec.action.matchRegex) {
						const re = new RegExp(rec.action.matchRegex, "m");
						if (re.test(res.output)) {
							shouldWake = true;
							reason = `output matched /${rec.action.matchRegex}/`;
						}
					}
				} else {
					const normalized = rec.action.normalizeVolatile !== false ? normalizeForHash(res.output) : res.output;
					const hash = sha256(`${res.exitCode ?? "null"}\n${normalized}`);
					if (rec.lastShellHash === undefined) {
						rec.lastShellHash = hash;
						shouldWake = false;
					} else if (rec.lastShellHash !== hash) {
						rec.lastShellHash = hash;
						shouldWake = true;
						reason = `output changed (exit ${res.exitCode ?? "?"})`;
					}
				}

				if (shouldWake) {
					rec.lastOutcome = "woke";
					if (rec.oneShot || rec.trigger.type === "at") {
						rec.status = "completed";
						stopEventRuntime(rec.id);
					}
					emitWake(
						rec,
						reason,
						`Automation "${rec.name}" (${rec.id}, run #${rec.runs}): ${reason}\nCommand: ${rec.action.command}\nExit code: ${res.exitCode}\n\nOutput:\n${output || "(no output)"}`,
					);
					saveRecord(rec);
					return `woke: ${reason}`;
				}

				rec.lastOutcome = "silent";
				if (rec.trigger.type === "at") {
					rec.status = "completed";
				}
				saveRecord(rec);
				return "silent";
			}

			// action.type === "prompt"
			rec.consecutiveErrors = 0;
			rec.lastError = undefined;
			rec.lastOutcome = "woke";
			if (rec.oneShot || rec.trigger.type === "at") {
				rec.status = "completed";
				stopEventRuntime(rec.id);
			}
			const eventBlock = incomingEvent
				? `\n\nEvent (${incomingEvent.transport}:${incomingEvent.topic}${incomingEvent.event ? ` / ${incomingEvent.event}` : ""}):\n${truncateText(incomingEvent.rawText, 4000)}`
				: "";
			const urgent = Boolean(incomingEvent?.priority && incomingEvent.priority >= 4);
			emitWake(
				rec,
				singleLine(rec.action.prompt || incomingEvent?.title || "event received", 72),
				`${rec.action.prompt}${eventBlock}`.trim(),
				urgent,
			);
			saveRecord(rec);
			return "woke";
		} finally {
			if (rec.status === "active") {
				rec.nextRunAt = computeNextRunAt(rec.trigger, Date.now());
				saveRecord(rec);
			}
			inFlight.delete(rec.id);
			// Drain queued events sequentially if this event automation is still active
			const queued = eventQueue.get(rec.id);
			if (queued && queued.length > 0) {
				const nextEv = queued.shift()!;
				if (queued.length === 0) eventQueue.delete(rec.id);
				if (rec.status === "active") {
					void executeAutomation(rec, nextEv);
				}
			}
		}
	}

	function tickScheduler() {
		const now = Date.now();
		for (const rec of activeAutomations()) {
			if (rec.scope === "global" && !isGlobalLeader) continue;

			if (rec.expiresAt && now >= rec.expiresAt) {
				rec.status = "expired";
				stopEventRuntime(rec.id);
				saveRecord(rec);
				continue;
			}

			if (rec.trigger.type === "event") {
				if (rec.trigger.transport === "ntfy" && !eventRuntimes.has(rec.id)) {
					startNtfyStream(rec);
				}
				continue;
			}

			if (rec.nextRunAt && now >= rec.nextRunAt && !inFlight.has(rec.id)) {
				void executeAutomation(rec);
			}
		}
	}

	function syncLeaderAndGlobals() {
		const wasLeader = isGlobalLeader;
		isGlobalLeader = tryAcquireOrRenewLease(ownerId, hostname, Date.now());
		syncGlobalFromDisk();

		if (isGlobalLeader && !wasLeader) {
			for (const rec of globalAutos.values()) {
				if (rec.status === "active" && rec.trigger.type === "event") {
					void ensureEventTransport(rec);
				}
			}
		} else if (!isGlobalLeader && wasLeader) {
			for (const rec of globalAutos.values()) {
				stopEventRuntime(rec.id);
			}
		}
		updateStatusBar();
	}

	function findById(id: string): AutomationRecord | undefined {
		return sessionAutos.get(id) ?? globalAutos.get(id);
	}

	function deleteById(id: string): boolean {
		const rec = findById(id);
		if (!rec) return false;
		stopEventRuntime(id);
		if (rec.scope === "global") {
			globalAutos.delete(id);
			saveGlobalToDisk();
		} else {
			sessionAutos.delete(id);
			persistSession();
		}
		updateStatusBar();
		return true;
	}

	// Report active automations to autonomy.ts settle guard
	pi.events.on(AUTONOMY_EVENTS.QUERY_ACTIVE, (payload) => {
		const q = payload as QueryActivePayload | undefined;
		if (!q?.report) return;
		const items = activeAutomations()
			.filter((a) => a.scope === "session" || isGlobalLeader)
			.map((a) => ({
				source: "automation" as const,
				id: a.id,
				label: `${a.name} (${describeTrigger(a.trigger)})`,
				willWake: true,
			}));
		if (items.length > 0) q.report(items);
	});

	// Lifecycle
	pi.on("session_start", async (_event, ctx) => {
		latestCtx = ctx;

		// Stop any previous runtimes
		for (const id of [...eventRuntimes.keys()]) stopEventRuntime(id);
		sessionAutos.clear();

		// Restore session automations from session entries
		const restored = readSessionAutomations(ctx.sessionManager.getEntries());
		let maxSeq = 0;
		for (const rec of restored) {
			sessionAutos.set(rec.id, rec);
			const m = rec.id.match(/^auto-(\d+)$/);
			if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
			if (rec.status === "active") {
				if (rec.trigger.type === "event") {
					void ensureEventTransport(rec);
				} else if (!rec.nextRunAt) {
					rec.nextRunAt = computeNextRunAt(rec.trigger, Date.now());
				}
			}
		}
		nextSessionSeq = maxSeq + 1;

		// Acquire global leader lease if free and load global automations
		syncLeaderAndGlobals();

		if (schedulerTimer) clearInterval(schedulerTimer);
		schedulerTimer = setInterval(tickScheduler, SCHEDULER_TICK_MS);
		schedulerTimer.unref?.();

		if (leaderTimer) clearInterval(leaderTimer);
		leaderTimer = setInterval(syncLeaderAndGlobals, LEADER_POLL_MS);
		leaderTimer.unref?.();

		updateStatusBar();
	});

	pi.on("session_shutdown", () => {
		if (schedulerTimer) {
			clearInterval(schedulerTimer);
			schedulerTimer = undefined;
		}
		if (leaderTimer) {
			clearInterval(leaderTimer);
			leaderTimer = undefined;
		}
		for (const id of [...eventRuntimes.keys()]) stopEventRuntime(id);
		if (httpServer) {
			try {
				httpServer.close();
			} catch {
				// ignore
			}
			httpServer = undefined;
			httpPort = undefined;
		}
		if (isGlobalLeader) {
			releaseLeaderLease(ownerId);
			isGlobalLeader = false;
		}
	});

	// --- Tools ---

	pi.registerTool({
		name: "automation_create",
		label: "Automation Create",
		description:
			"Create a zero-token background automation that runs a codemode JS script, shell check, or prompt on a schedule (every/at/cron) or push event (ntfy/http), and only wakes the agent when needed. Supports scope='session' (default, survives /reload) or scope='global' (computer-level, persisted in ~/.pi/agent/automations.json).",
		parameters: Type.Object({
			name: Type.String({ description: "Short human-readable name (e.g. 'PR #42 CI check', 'Morning triage')." }),
			scope: Type.Optional(
				Type.Union([Type.Literal("session"), Type.Literal("global")], {
					description: "'session' (default, tied to this Pi session) or 'global' (computer-level across sessions).",
				}),
			),
			trigger: Type.Union([
				Type.Object({
					type: Type.Literal("every"),
					intervalSec: Type.Number({ description: "Interval in seconds (min 5, max 86400)." }),
				}),
				Type.Object({
					type: Type.Literal("at"),
					at: Type.String({ description: "One-shot time: 'in 15m', 'in 1h30m', ISO timestamp, or epoch ms." }),
				}),
				Type.Object({
					type: Type.Literal("cron"),
					expression: Type.String({ description: "5-field cron (e.g. '0 9 * * 1-5') or @hourly/@daily/@weekly." }),
					timeZone: Type.Optional(Type.String({ description: "Optional IANA timezone (e.g. 'America/Los_Angeles')." })),
				}),
				Type.Object({
					type: Type.Literal("event"),
					transport: Type.Union([Type.Literal("ntfy"), Type.Literal("http")]),
					topic: Type.String({ description: "ntfy topic or HTTP path ('*' matches any HTTP topic)." }),
					baseUrl: Type.Optional(Type.String({ description: "Override ntfy base URL." })),
					port: Type.Optional(Type.Number({ description: "Preferred 127.0.0.1 port for http transport." })),
					eventFilter: Type.Optional(Type.String({ description: "Optional event name or dotted prefix filter." })),
					matchRegex: Type.Optional(Type.String({ description: "Optional JS regex on raw event text." })),
				}),
			]),
			action: Type.Union([
				Type.Object({
					type: Type.Literal("code"),
					code: Type.String({
						description:
							"Async JS body run in QuickJS with zero LLM tokens. Has `state`, `now`, `runs`, `args`, `event`, `tools.bash`, `tools.read`, `tools.fetch`, and `tools.mcp__*`. Return nothing for a silent tick, or return `{ state?, done?, send?: { prompt, urgent? } }` (or a string) to wake the agent.",
					}),
					args: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
					timeoutSec: Type.Optional(Type.Number({ description: "Script timeout in seconds (default 30, max 120)." })),
				}),
				Type.Object({
					type: Type.Literal("shell"),
					command: Type.String({ description: "Shell command to run." }),
					wakeOn: Type.Optional(
						Type.Union([Type.Literal("change"), Type.Literal("exit_zero"), Type.Literal("regex")], {
							description: "Wake condition (default 'change').",
						}),
					),
					matchRegex: Type.Optional(Type.String({ description: "JS regex (required when wakeOn='regex')." })),
					normalizeVolatile: Type.Optional(Type.Boolean({ description: "Strip timestamps/durations in 'change' mode (default true)." })),
				}),
				Type.Object({
					type: Type.Literal("prompt"),
					prompt: Type.String({ description: "Prompt delivered when the automation wakes the agent." }),
				}),
			]),
			oneShot: Type.Optional(Type.Boolean({ description: "Auto-complete after the first wake." })),
			urgent: Type.Optional(Type.Boolean({ description: "Steer immediately if busy instead of followUp (default false)." })),
			minWakeIntervalSec: Type.Optional(Type.Number({ description: "Cooldown between wakes in seconds (default 15)." })),
			maxDurationSec: Type.Optional(Type.Number({ description: "Auto-expire after N seconds (optional; omit for no expiry on global/cron)." })),
			runImmediately: Type.Optional(Type.Boolean({ description: "Run once immediately after creation (default true for shell 'change' baseline, false otherwise)." })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			latestCtx = ctx;
			const now = Date.now();
			const scope: AutomationScope = params.scope ?? "session";

			// Validate & normalize trigger
			let trigger: AutomationTrigger;
			if (params.trigger.type === "every") {
				const intervalSec = Math.max(5, Math.min(86_400, Math.round(params.trigger.intervalSec)));
				trigger = { type: "every", intervalSec };
			} else if (params.trigger.type === "at") {
				const atMs = parseAtTime(params.trigger.at, now);
				if (atMs === null) {
					return {
						content: [{ type: "text", text: `Invalid 'at' time: "${params.trigger.at}". Use 'in 15m', ISO-8601, or epoch ms.` }],
						isError: true,
					};
				}
				trigger = { type: "at", atMs, raw: params.trigger.at };
			} else if (params.trigger.type === "cron") {
				try {
					parseCron(params.trigger.expression);
				} catch (err) {
					return {
						content: [{ type: "text", text: `Invalid cron expression: ${(err as Error).message}` }],
						isError: true,
					};
				}
				trigger = { type: "cron", expression: params.trigger.expression, timeZone: params.trigger.timeZone };
			} else {
				if (params.trigger.matchRegex) {
					try {
						new RegExp(params.trigger.matchRegex);
					} catch (err) {
						return {
							content: [{ type: "text", text: `Invalid trigger matchRegex: ${(err as Error).message}` }],
							isError: true,
						};
					}
				}
				trigger = {
					type: "event",
					transport: params.trigger.transport,
					topic: params.trigger.topic,
					baseUrl: params.trigger.baseUrl,
					port: params.trigger.port,
					eventFilter: params.trigger.eventFilter,
					matchRegex: params.trigger.matchRegex,
				};
			}

			// Validate & normalize action
			let action: AutomationAction;
			if (params.action.type === "code") {
				action = {
					type: "code",
					code: params.action.code,
					args: params.action.args,
					timeoutSec: params.action.timeoutSec ? Math.max(1, Math.min(120, params.action.timeoutSec)) : 30,
				};
			} else if (params.action.type === "shell") {
				const wakeOn = params.action.wakeOn ?? "change";
				if (wakeOn === "regex") {
					if (!params.action.matchRegex) {
						return { content: [{ type: "text", text: "matchRegex is required when wakeOn='regex'." }], isError: true };
					}
					try {
						new RegExp(params.action.matchRegex);
					} catch (err) {
						return { content: [{ type: "text", text: `Invalid matchRegex: ${(err as Error).message}` }], isError: true };
					}
				}
				action = {
					type: "shell",
					command: params.action.command,
					wakeOn,
					matchRegex: params.action.matchRegex,
					normalizeVolatile: params.action.normalizeVolatile ?? true,
				};
			} else {
				action = { type: "prompt", prompt: params.action.prompt };
			}

			// Allocate ID
			let id: string;
			if (scope === "global") {
				const store = readGlobalStore();
				id = `gauto-${store.nextSeq}`;
				store.nextSeq += 1;
				writeGlobalStore(store);
			} else {
				id = `auto-${nextSessionSeq++}`;
			}

			const oneShot =
				params.oneShot ??
				(trigger.type === "at" || (action.type === "shell" && (action.wakeOn === "exit_zero" || action.wakeOn === "regex")));
			const expiresAt = params.maxDurationSec ? now + Math.max(10, params.maxDurationSec) * 1000 : undefined;

			const record: AutomationRecord = {
				id,
				name: params.name.trim() || id,
				scope,
				status: "active",
				trigger,
				action,
				cwd: ctx.cwd,
				oneShot,
				urgent: Boolean(params.urgent),
				minWakeIntervalSec: Math.max(0, params.minWakeIntervalSec ?? 15),
				createdAt: now,
				expiresAt,
				runs: 0,
				wakes: 0,
				consecutiveErrors: 0,
				nextRunAt: computeNextRunAt(trigger, now),
			};

			saveRecord(record);

			let extraNote = "";
			if (trigger.type === "event") {
				if (trigger.transport === "http") {
					const endpoint = await ensureHttpServer(trigger.port);
					extraNote = `\nHTTP endpoint: POST http://${endpoint.host}:${endpoint.port}/events/${trigger.topic === "*" ? "<topic>" : encodeURIComponent(trigger.topic)}`;
				} else {
					await ensureEventTransport(record);
				}
			}

			const shouldRunNow =
				params.runImmediately ?? (action.type === "shell" && action.wakeOn === "change" && trigger.type !== "event");
			let immediateOutcome = "";
			if (shouldRunNow && trigger.type !== "event") {
				const outcome = await executeAutomation(record);
				immediateOutcome = `\nInitial run: ${outcome}`;
			}

			return {
				content: [
					{
						type: "text",
						text: [
							`Created ${scope} automation ${record.id} ("${record.name}")`,
							`Trigger: ${describeTrigger(record.trigger)}`,
							`Action: ${describeAction(record.action)}`,
							record.nextRunAt ? `Next run: ${new Date(record.nextRunAt).toISOString()}` : "",
							record.expiresAt ? `Expires: ${new Date(record.expiresAt).toISOString()}` : "",
							scope === "global" ? `Leader: ${isGlobalLeader ? "this session" : "another Pi session (failover automatic)"}` : "",
						]
							.filter(Boolean)
							.join("\n") + extraNote + immediateOutcome,
					},
				],
			};
		},
	});

	pi.registerTool({
		name: "automation_list",
		label: "Automation List",
		description: "List session and global automations with their status, trigger, action, run/wake counts, and next run time.",
		parameters: Type.Object({
			scope: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("session"), Type.Literal("global")])),
		}),
		async execute(_toolCallId, params) {
			syncGlobalFromDisk();
			const filter = params.scope ?? "all";
			const items = allVisibleAutomations().filter((a) => filter === "all" || a.scope === filter);
			if (items.length === 0) {
				return { content: [{ type: "text", text: "No automations configured." }] };
			}
			const lines = items.map((a) => {
				const next = a.status === "active" && a.nextRunAt ? ` · next ${formatDuration(a.nextRunAt - Date.now())}` : "";
				const err = a.lastError ? ` · err: ${singleLine(a.lastError, 60)}` : "";
				return `- [${a.id}] (${a.scope}, ${a.status}) ${a.name} — ${describeTrigger(a.trigger)} → ${describeAction(a.action)} · runs:${a.runs} wakes:${a.wakes}${next}${err}`;
			});
			lines.push(`\nGlobal leader: ${isGlobalLeader ? `this session (${ownerId})` : "another session"}`);
			return { content: [{ type: "text", text: lines.join("\n") }] };
		},
	});

	pi.registerTool({
		name: "automation_toggle",
		label: "Automation Toggle",
		description: "Pause, resume, or immediately run an automation by ID.",
		parameters: Type.Object({
			id: Type.String({ description: "Automation ID (e.g. 'auto-1' or 'gauto-1')." }),
			operation: Type.Union([Type.Literal("pause"), Type.Literal("resume"), Type.Literal("run_now")]),
		}),
		async execute(_toolCallId, params) {
			syncGlobalFromDisk();
			const rec = findById(params.id);
			if (!rec) {
				return { content: [{ type: "text", text: `Automation "${params.id}" not found.` }], isError: true };
			}
			if (params.operation === "pause") {
				rec.status = "paused";
				stopEventRuntime(rec.id);
				saveRecord(rec);
				return { content: [{ type: "text", text: `Paused ${rec.id} ("${rec.name}").` }] };
			}
			if (params.operation === "resume") {
				rec.status = "active";
				rec.consecutiveErrors = 0;
				rec.lastError = undefined;
				rec.nextRunAt = computeNextRunAt(rec.trigger, Date.now());
				saveRecord(rec);
				if (rec.trigger.type === "event") await ensureEventTransport(rec);
				return { content: [{ type: "text", text: `Resumed ${rec.id} ("${rec.name}").` }] };
			}
			const outcome = await executeAutomation(rec);
			return { content: [{ type: "text", text: `Ran ${rec.id} ("${rec.name}"): ${outcome}` }] };
		},
	});

	pi.registerTool({
		name: "automation_delete",
		label: "Automation Delete",
		description: "Delete an automation by ID, or pass id='all' (session only) or id='all-global'.",
		parameters: Type.Object({
			id: Type.String({ description: "Automation ID, 'all' (all session automations), or 'all-global'." }),
		}),
		async execute(_toolCallId, params) {
			syncGlobalFromDisk();
			if (params.id === "all") {
				const count = sessionAutos.size;
				for (const id of [...sessionAutos.keys()]) stopEventRuntime(id);
				sessionAutos.clear();
				persistSession();
				updateStatusBar();
				return { content: [{ type: "text", text: `Deleted ${count} session automation(s).` }] };
			}
			if (params.id === "all-global") {
				const count = globalAutos.size;
				for (const id of [...globalAutos.keys()]) stopEventRuntime(id);
				globalAutos.clear();
				saveGlobalToDisk();
				updateStatusBar();
				return { content: [{ type: "text", text: `Deleted ${count} global automation(s).` }] };
			}
			if (!deleteById(params.id)) {
				return { content: [{ type: "text", text: `Automation "${params.id}" not found.` }], isError: true };
			}
			return { content: [{ type: "text", text: `Deleted automation ${params.id}.` }] };
		},
	});

	// --- Slash command ---

	pi.registerCommand("automations", {
		description: "List or manage automations: /automations [pause <id> | resume <id> | run <id> | delete <id>]",
		handler: async (args, ctx) => {
			latestCtx = ctx;
			syncGlobalFromDisk();
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = parts[0]?.toLowerCase();
			const target = parts[1];

			if (sub === "pause" && target) {
				const rec = findById(target);
				if (!rec) return ctx.ui.notify(`Automation ${target} not found`, "warning");
				rec.status = "paused";
				stopEventRuntime(rec.id);
				saveRecord(rec);
				return ctx.ui.notify(`Paused ${rec.id} (${rec.name})`, "info");
			}
			if (sub === "resume" && target) {
				const rec = findById(target);
				if (!rec) return ctx.ui.notify(`Automation ${target} not found`, "warning");
				rec.status = "active";
				rec.consecutiveErrors = 0;
				rec.nextRunAt = computeNextRunAt(rec.trigger, Date.now());
				saveRecord(rec);
				if (rec.trigger.type === "event") await ensureEventTransport(rec);
				return ctx.ui.notify(`Resumed ${rec.id} (${rec.name})`, "info");
			}
			if (sub === "run" && target) {
				const rec = findById(target);
				if (!rec) return ctx.ui.notify(`Automation ${target} not found`, "warning");
				const outcome = await executeAutomation(rec);
				return ctx.ui.notify(`Ran ${rec.id}: ${outcome}`, "info");
			}
			if ((sub === "delete" || sub === "rm" || sub === "stop") && target) {
				if (deleteById(target)) {
					return ctx.ui.notify(`Deleted ${target}`, "info");
				}
				return ctx.ui.notify(`Automation ${target} not found`, "warning");
			}

			const items = allVisibleAutomations();
			if (items.length === 0) {
				ctx.ui.notify("No automations configured.", "info");
				return;
			}
			const summary = items
				.map(
					(a) =>
						`${a.id} [${a.scope}/${a.status}] ${a.name} (${describeTrigger(a.trigger)} → ${a.action.type}, runs:${a.runs}, wakes:${a.wakes})`,
				)
				.join("\n");
			ctx.ui.notify(summary, "info");
		},
	});
}
