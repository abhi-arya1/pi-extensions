import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	AUTONOMY_EVENTS,
	type ActiveWorkItem,
	type QueryActivePayload,
	type WakeSignal,
} from "../lib/autonomy-signals.ts";

/**
 * Push Event Subscriptions (`mcp-events.ts`)
 *
 * Gives any Pi session zero-token push wakeups from external event producers
 * (Executor apps, webhooks, ntfy topics, cron jobs, CI, etc.) without polling.
 *
 * Two built-in transports:
 *
 * 1. **ntfy SSE (`transport: "ntfy"`)**:
 *    Subscribes to a topic on your private ntfy server (`https://ntfy.cloud.abhia.dev`
 *    or `http://127.0.0.1:8091`) over persistent SSE. Executor apps publish JSON
 *    or plain-text events via `tools.ntfy.messages.publish` and Pi wakes immediately.
 *    Auth token is read from `PI_NTFY_TOKEN` env var or `~/.pi/agent/events.json`
 *    (`{ "ntfy": { "baseUrl": "...", "token": "..." } }`).
 *
 * 2. **Local HTTP Webhook Receiver (`transport: "http"`)**:
 *    Starts an on-demand `127.0.0.1` HTTP server (ephemeral or configured port)
 *    accepting `POST /events` (or `POST /events/<topic>`). Supports optional
 *    HMAC-SHA256 signature verification (`X-Signature-256: sha256=<hex>` or
 *    `X-Hub-Signature-256`) and/or `Authorization: Bearer <secret>`.
 *    Any local process, Executor app (running on the same host), Cloudflare tunnel,
 *    or `curl` can push events straight into the Pi session.
 *
 * All matching events flow into the shared autonomy wake arbiter (`autonomy:wake`),
 * so coalescing, `/auto off`, Escape disarm, hourly wake budgets, and idle/busy
 * delivery (`triggerTurn` vs `followUp` / `steer`) all work identically to
 * `watch.ts` and `background-bash.ts`.
 */

const PI_AGENT_DIR = process.env.PI_AGENT_DIR || join(homedir(), ".pi", "agent");
const EVENTS_CONFIG_PATH = join(PI_AGENT_DIR, "events.json");
const STATUS_KEY = "active-events";
const DEFAULT_NTFY_BASE_URL = "https://ntfy.cloud.abhia.dev";
const DEFAULT_MAX_DURATION_SEC = 14400; // 4 hours
const MAX_ALLOWED_DURATION_SEC = 86400; // 24 hours
const DEFAULT_MIN_WAKE_INTERVAL_SEC = 5;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_EVENT_TEXT_CHARS = 8000;
const RECONNECT_BACKOFF_MS = [2000, 5000, 10000, 30000, 60000];

interface EventsConfigFile {
	ntfy?: {
		baseUrl?: string;
		token?: string;
	};
	http?: {
		host?: string;
		port?: number;
		secret?: string;
	};
}

interface IncomingEvent {
	id?: string;
	topic: string;
	event?: string;
	title?: string;
	tags?: string[];
	priority?: number;
	timestamp?: string;
	payload: unknown;
	rawText: string;
}

interface EventSubscription {
	id: string;
	label: string;
	transport: "ntfy" | "http";
	topic: string;
	baseUrl?: string;
	eventFilter?: string;
	matchRegex?: RegExp;
	matchRegexRaw?: string;
	oneShot: boolean;
	urgent: boolean;
	minWakeIntervalSec: number;
	maxDurationSec: number;
	startedAt: number;
	expiresAt: number;
	receivedCount: number;
	wakes: number;
	lastWakeAt: number;
	status: "active" | "stopped" | "expired" | "completed";
	expiryTimer?: NodeJS.Timeout;
	abortController?: AbortController;
	reconnectTimer?: NodeJS.Timeout;
	lastError?: string;
}

function readEventsConfig(): EventsConfigFile {
	try {
		if (!existsSync(EVENTS_CONFIG_PATH)) return {};
		return JSON.parse(readFileSync(EVENTS_CONFIG_PATH, "utf8")) as EventsConfigFile;
	} catch {
		return {};
	}
}

function formatDuration(ms: number): string {
	const sec = Math.max(0, Math.floor(ms / 1000));
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	const remSec = sec % 60;
	if (min < 60) return `${min}m${remSec}s`;
	const hr = Math.floor(min / 60);
	const remMin = min % 60;
	return `${hr}h${remMin}m`;
}

function singleLine(text: string, maxLen = 64): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > maxLen ? `${flat.slice(0, maxLen - 1)}…` : flat;
}

function truncateText(text: string, maxChars = MAX_EVENT_TEXT_CHARS): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}\n… (truncated ${text.length - maxChars} chars)`;
}

function verifyHmacSignature(secret: string, rawBody: Buffer, sigHeader: string | undefined): boolean {
	if (!sigHeader) return false;
	const cleaned = sigHeader.startsWith("sha256=") ? sigHeader.slice(7) : sigHeader;
	const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
	try {
		const a = Buffer.from(cleaned, "hex");
		const b = Buffer.from(expected, "hex");
		if (a.length !== b.length) return false;
		return timingSafeEqual(a, b);
	} catch {
		return false;
	}
}

export default function (pi: ExtensionAPI) {
	const subscriptions = new Map<string, EventSubscription>();
	let nextSubNum = 1;
	let latestCtx: ExtensionContext | undefined;

	// Lazy local HTTP receiver (only started when an "http" subscription is created)
	let httpServer: http.Server | null = null;
	let httpPort: number | null = null;
	let httpHost = "127.0.0.1";
	let httpSecret: string | undefined;

	function getActiveSubs(): EventSubscription[] {
		return [...subscriptions.values()].filter((s) => s.status === "active");
	}

	function updateStatus(): void {
		if (!latestCtx?.hasUI) return;
		const active = getActiveSubs();
		if (active.length === 0) {
			latestCtx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		const theme = latestCtx.ui.theme;
		const summary =
			active.length === 1
				? `ev:${active[0]!.transport}/${active[0]!.topic}`
				: `ev:${active.length} active`;
		latestCtx.ui.setStatus(STATUS_KEY, theme.fg("dim", summary));
	}

	function stopSubscription(sub: EventSubscription, reason: "stopped" | "expired" | "completed"): void {
		if (sub.status !== "active") return;
		sub.status = reason;
		if (sub.expiryTimer) {
			clearTimeout(sub.expiryTimer);
			sub.expiryTimer = undefined;
		}
		if (sub.reconnectTimer) {
			clearTimeout(sub.reconnectTimer);
			sub.reconnectTimer = undefined;
		}
		if (sub.abortController) {
			sub.abortController.abort();
			sub.abortController = undefined;
		}
		maybeShutdownHttpServer();
		updateStatus();
	}

	function maybeShutdownHttpServer(): void {
		if (!httpServer) return;
		const hasActiveHttp = getActiveSubs().some((s) => s.transport === "http");
		if (!hasActiveHttp) {
			try {
				httpServer.close();
			} catch {
				// ignore
			}
			httpServer = null;
			httpPort = null;
		}
	}

	function matchesSubscription(sub: EventSubscription, ev: IncomingEvent): boolean {
		if (sub.status !== "active") return false;
		if (sub.topic !== "*" && sub.topic !== ev.topic) return false;
		if (sub.eventFilter) {
			const evName = ev.event || "";
			if (evName !== sub.eventFilter && !evName.startsWith(`${sub.eventFilter}.`)) {
				return false;
			}
		}
		if (sub.matchRegex && !sub.matchRegex.test(ev.rawText)) {
			return false;
		}
		return true;
	}

	function dispatchEventToSub(sub: EventSubscription, ev: IncomingEvent): void {
		if (!matchesSubscription(sub, ev)) return;

		sub.receivedCount++;
		const now = Date.now();
		if (sub.lastWakeAt > 0 && now - sub.lastWakeAt < sub.minWakeIntervalSec * 1000) {
			return;
		}

		sub.wakes++;
		sub.lastWakeAt = now;

		const headlineParts = [`Event on ${sub.id} (${sub.transport}:${ev.topic})`];
		if (ev.event) headlineParts.push(`[${ev.event}]`);
		if (ev.title) headlineParts.push(`— ${singleLine(ev.title, 48)}`);
		const summary = headlineParts.join(" ");

		const bodyLines: string[] = [
			`Subscription: ${sub.id} (${sub.label})`,
			`Transport: ${sub.transport} | Topic: ${ev.topic}${ev.event ? ` | Event: ${ev.event}` : ""}`,
		];
		if (ev.title) bodyLines.push(`Title: ${ev.title}`);
		if (ev.tags && ev.tags.length > 0) bodyLines.push(`Tags: ${ev.tags.join(", ")}`);
		if (ev.timestamp) bodyLines.push(`Timestamp: ${ev.timestamp}`);
		bodyLines.push("", "Payload:", truncateText(ev.rawText));

		const signal: WakeSignal = {
			source: "event",
			id: sub.id,
			summary,
			body: bodyLines.join("\n"),
			urgent: sub.urgent || (typeof ev.priority === "number" && ev.priority >= 4),
			meta: {
				transport: sub.transport,
				topic: ev.topic,
				event: ev.event,
				eventId: ev.id,
			},
		};

		pi.events.emit(AUTONOMY_EVENTS.WAKE, signal);

		if (sub.oneShot) {
			stopSubscription(sub, "completed");
		}
	}

	async function ensureHttpServer(requestedPort?: number): Promise<{ host: string; port: number; url: string }> {
		if (httpServer && httpPort !== null) {
			return { host: httpHost, port: httpPort, url: `http://${httpHost}:${httpPort}` };
		}

		const cfg = readEventsConfig();
		httpHost = cfg.http?.host || "127.0.0.1";
		httpSecret = process.env.PI_EVENTS_SECRET || cfg.http?.secret;
		const bindPort = requestedPort ?? cfg.http?.port ?? 0;

		await new Promise<void>((resolve, reject) => {
			const server = http.createServer((req, res) => {
				const urlObj = new URL(req.url || "/", `http://${httpHost}`);
				if (req.method === "GET" && urlObj.pathname === "/health") {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(
						JSON.stringify({
							ok: true,
							activeSubscriptions: getActiveSubs().filter((s) => s.transport === "http").length,
						}),
					);
					return;
				}

				if (req.method !== "POST" || !urlObj.pathname.startsWith("/events")) {
					res.writeHead(404, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ error: "POST /events or POST /events/<topic>" }));
					return;
				}

				const chunks: Buffer[] = [];
				let totalBytes = 0;
				let tooLarge = false;

				req.on("data", (chunk: Buffer) => {
					totalBytes += chunk.length;
					if (totalBytes > MAX_BODY_BYTES) {
						tooLarge = true;
						req.destroy();
						return;
					}
					chunks.push(chunk);
				});

				req.on("end", () => {
					if (tooLarge) {
						res.writeHead(413, { "Content-Type": "application/json" });
						res.end(JSON.stringify({ error: "Payload too large" }));
						return;
					}

					const rawBody = Buffer.concat(chunks);

					// Optional authentication if configured
					if (httpSecret) {
						const authHeader = req.headers.authorization;
						const bearerOk = authHeader === `Bearer ${httpSecret}`;
						const sigHeader =
							(req.headers["x-signature-256"] as string | undefined) ||
							(req.headers["x-hub-signature-256"] as string | undefined) ||
							(req.headers["x-executor-signature"] as string | undefined);
						const hmacOk = verifyHmacSignature(httpSecret, rawBody, sigHeader);
						if (!bearerOk && !hmacOk) {
							res.writeHead(401, { "Content-Type": "application/json" });
							res.end(JSON.stringify({ error: "Unauthorized" }));
							return;
						}
					}

					const pathRest = urlObj.pathname.replace(/^\/events\/?/, "").trim();
					const bodyText = rawBody.toString("utf8");
					let parsed: Record<string, unknown> | null = null;
					try {
						const maybe = JSON.parse(bodyText);
						if (maybe && typeof maybe === "object" && !Array.isArray(maybe)) {
							parsed = maybe as Record<string, unknown>;
						}
					} catch {
						// plain text payload
					}

					const topic =
						pathRest ||
						(typeof parsed?.topic === "string" && parsed.topic) ||
						(typeof parsed?.app === "string" && parsed.app) ||
						"default";

					const eventName =
						(typeof parsed?.event === "string" && parsed.event) ||
						(typeof req.headers["x-github-event"] === "string" ? req.headers["x-github-event"] : undefined) ||
						(typeof req.headers["x-executor-event"] === "string" ? req.headers["x-executor-event"] : undefined);

					const ev: IncomingEvent = {
						id: typeof parsed?.id === "string" ? parsed.id : undefined,
						topic,
						event: eventName,
						title: typeof parsed?.title === "string" ? parsed.title : undefined,
						tags: Array.isArray(parsed?.tags) ? parsed.tags.map(String) : undefined,
						priority: typeof parsed?.priority === "number" ? parsed.priority : undefined,
						timestamp: new Date().toISOString(),
						payload: parsed ?? bodyText,
						rawText: parsed ? JSON.stringify(parsed, null, 2) : bodyText,
					};

					let matched = 0;
					for (const sub of getActiveSubs()) {
						if (sub.transport === "http" && matchesSubscription(sub, ev)) {
							matched++;
							dispatchEventToSub(sub, ev);
						}
					}

					res.writeHead(202, { "Content-Type": "application/json" });
					res.end(JSON.stringify({ accepted: true, topic, matched }));
				});
			});

			server.on("error", reject);
			server.listen(bindPort, httpHost, () => {
				const addr = server.address();
				if (addr && typeof addr === "object") {
					httpServer = server;
					httpPort = addr.port;
					resolve();
				} else {
					reject(new Error("Failed to bind local HTTP event server"));
				}
			});
		});

		return { host: httpHost, port: httpPort!, url: `http://${httpHost}:${httpPort}` };
	}

	function startNtfyStream(sub: EventSubscription, attempt = 0): void {
		if (sub.status !== "active") return;

		const cfg = readEventsConfig();
		const baseUrl = (sub.baseUrl || cfg.ntfy?.baseUrl || DEFAULT_NTFY_BASE_URL).replace(/\/+$/, "");
		const token = process.env.PI_NTFY_TOKEN || cfg.ntfy?.token;
		const sseUrl = `${baseUrl}/${encodeURIComponent(sub.topic)}/sse`;

		const controller = new AbortController();
		sub.abortController = controller;

		const headers: Record<string, string> = {
			Accept: "text/event-stream",
		};
		if (token) {
			headers.Authorization = `Bearer ${token}`;
		}

		(async () => {
			try {
				const res = await fetch(sseUrl, {
					method: "GET",
					headers,
					signal: controller.signal,
				});

				if (!res.ok || !res.body) {
					throw new Error(`ntfy SSE HTTP ${res.status} (${sseUrl})`);
				}

				sub.lastError = undefined;
				attempt = 0;

				const reader = res.body.getReader();
				const decoder = new TextDecoder();
				let buffer = "";

				while (sub.status === "active") {
					const { done, value } = await reader.read();
					if (done) break;

					buffer += decoder.decode(value, { stream: true });
					const lines = buffer.split(/\r?\n/);
					buffer = lines.pop() ?? "";

					for (const line of lines) {
						if (!line.startsWith("data:")) continue;
						const dataStr = line.slice(5).trim();
						if (!dataStr) continue;
						try {
							const msg = JSON.parse(dataStr) as {
								id?: string;
								time?: number;
								event?: string;
								topic?: string;
								title?: string;
								message?: string;
								priority?: number;
								tags?: string[];
							};
							// Ignore ntfy control frames ("open", "keepalive")
							if (msg.event !== "message") continue;

							const rawMsg = msg.message ?? "";
							let parsedPayload: Record<string, unknown> | null = null;
							try {
								const maybe = JSON.parse(rawMsg);
								if (maybe && typeof maybe === "object" && !Array.isArray(maybe)) {
									parsedPayload = maybe as Record<string, unknown>;
								}
							} catch {
								// plain text ntfy message
							}

							const ev: IncomingEvent = {
								id: msg.id,
								topic: msg.topic || sub.topic,
								event: typeof parsedPayload?.event === "string" ? parsedPayload.event : undefined,
								title: msg.title,
								tags: msg.tags,
								priority: msg.priority,
								timestamp: msg.time ? new Date(msg.time * 1000).toISOString() : new Date().toISOString(),
								payload: parsedPayload ?? rawMsg,
								rawText: parsedPayload ? JSON.stringify(parsedPayload, null, 2) : rawMsg,
							};

							dispatchEventToSub(sub, ev);
						} catch {
							// ignore malformed SSE JSON frame
						}
					}
				}
			} catch (err) {
				if (controller.signal.aborted || sub.status !== "active") return;
				sub.lastError = err instanceof Error ? err.message : String(err);
			}

			// Reconnect with backoff if still active
			if (sub.status === "active") {
				const delay = RECONNECT_BACKOFF_MS[Math.min(attempt, RECONNECT_BACKOFF_MS.length - 1)]!;
				sub.reconnectTimer = setTimeout(() => {
					sub.reconnectTimer = undefined;
					startNtfyStream(sub, attempt + 1);
				}, delay);
				sub.reconnectTimer.unref?.();
			}
		})();
	}

	// Report active subscriptions to autonomy.ts settle guard
	pi.events.on(AUTONOMY_EVENTS.QUERY_ACTIVE, (payload) => {
		const { report } = payload as QueryActivePayload;
		const items: ActiveWorkItem[] = getActiveSubs().map((sub) => ({
			source: "event",
			id: sub.id,
			label: `${sub.transport}:${sub.topic} (${sub.label})`,
			willWake: true,
		}));
		if (items.length > 0) report(items);
	});

	pi.on("session_start", (_event, ctx) => {
		latestCtx = ctx;
		updateStatus();
	});

	pi.on("session_shutdown", () => {
		for (const sub of subscriptions.values()) {
			stopSubscription(sub, "stopped");
		}
		maybeShutdownHttpServer();
	});

	// Tool 1: event_subscribe
	pi.registerTool({
		name: "event_subscribe",
		label: "Subscribe to push events",
		description:
			"Subscribe this Pi session to zero-token push events (over private ntfy SSE or a local 127.0.0.1 HTTP webhook receiver). Wakes the agent automatically via the autonomy arbiter whenever a matching event arrives.",
		parameters: Type.Object({
			transport: Type.Union([Type.Literal("ntfy"), Type.Literal("http")], {
				description: "'ntfy' for persistent SSE from ntfy.cloud.abhia.dev, or 'http' for a local 127.0.0.1 webhook endpoint.",
			}),
			topic: Type.String({
				description: "ntfy topic name (e.g. 'agent-triggers', 'agent-acks') or HTTP topic path ('*' matches any topic on HTTP).",
			}),
			label: Type.Optional(Type.String({ description: "Short human-readable label for status bar and wake messages." })),
			baseUrl: Type.Optional(Type.String({ description: "Override ntfy base URL (default: https://ntfy.cloud.abhia.dev)." })),
			port: Type.Optional(Type.Number({ description: "Preferred local port for transport='http' (default: ephemeral 127.0.0.1 port)." })),
			eventFilter: Type.Optional(Type.String({ description: "Optional event name or dotted prefix filter (e.g. 'github.pr')." })),
			matchRegex: Type.Optional(Type.String({ description: "Optional JavaScript regex that the event payload must match." })),
			oneShot: Type.Optional(Type.Boolean({ description: "Auto-unsubscribe after the first matching event (default: false)." })),
			urgent: Type.Optional(Type.Boolean({ description: "Interrupt a busy agent with steer instead of followUp (default: false)." })),
			minWakeIntervalSec: Type.Optional(Type.Number({ description: "Cooldown between wakes in seconds (default: 5)." })),
			maxDurationSec: Type.Optional(Type.Number({ description: "Auto-expire after N seconds (default: 14400 = 4h, max: 86400 = 24h)." })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			latestCtx = ctx;

			let matchRegex: RegExp | undefined;
			if (params.matchRegex) {
				try {
					matchRegex = new RegExp(params.matchRegex);
				} catch (err) {
					return {
						content: [{ type: "text", text: `Invalid matchRegex: ${err instanceof Error ? err.message : String(err)}` }],
						isError: true,
					};
				}
			}

			const maxDurationSec = Math.min(
				Math.max(30, params.maxDurationSec ?? DEFAULT_MAX_DURATION_SEC),
				MAX_ALLOWED_DURATION_SEC,
			);
			const now = Date.now();
			const id = `ev-${nextSubNum++}`;
			const label = params.label?.trim() || `${params.transport}:${params.topic}`;

			const sub: EventSubscription = {
				id,
				label,
				transport: params.transport,
				topic: params.topic.trim(),
				baseUrl: params.baseUrl?.trim(),
				eventFilter: params.eventFilter?.trim(),
				matchRegex,
				matchRegexRaw: params.matchRegex,
				oneShot: params.oneShot ?? false,
				urgent: params.urgent ?? false,
				minWakeIntervalSec: Math.max(0, params.minWakeIntervalSec ?? DEFAULT_MIN_WAKE_INTERVAL_SEC),
				maxDurationSec,
				startedAt: now,
				expiresAt: now + maxDurationSec * 1000,
				receivedCount: 0,
				wakes: 0,
				lastWakeAt: 0,
				status: "active",
			};

			sub.expiryTimer = setTimeout(() => {
				stopSubscription(sub, "expired");
			}, maxDurationSec * 1000);
			sub.expiryTimer.unref?.();

			subscriptions.set(id, sub);

			let endpointInfo = "";
			if (sub.transport === "http") {
				try {
					const srv = await ensureHttpServer(params.port);
					const topicPath = sub.topic === "*" ? "/events" : `/events/${encodeURIComponent(sub.topic)}`;
					endpointInfo = `Endpoint: POST ${srv.url}${topicPath}${httpSecret ? " (auth required: Bearer or X-Signature-256)" : " (loopback only)"}`;
				} catch (err) {
					subscriptions.delete(id);
					clearTimeout(sub.expiryTimer);
					return {
						content: [
							{
								type: "text",
								text: `Failed to start local HTTP receiver: ${err instanceof Error ? err.message : String(err)}`,
							},
						],
						isError: true,
					};
				}
			} else {
				const cfg = readEventsConfig();
				const base = (sub.baseUrl || cfg.ntfy?.baseUrl || DEFAULT_NTFY_BASE_URL).replace(/\/+$/, "");
				const hasToken = Boolean(process.env.PI_NTFY_TOKEN || cfg.ntfy?.token);
				startNtfyStream(sub);
				endpointInfo = `SSE: ${base}/${encodeURIComponent(sub.topic)}/sse${hasToken ? " (authenticated)" : " (no token configured — set PI_NTFY_TOKEN or ~/.pi/agent/events.json if topic requires auth)"}`;
			}

			updateStatus();

			return {
				content: [
					{
						type: "text",
						text: [
							`Subscribed ${id} (${sub.label})`,
							endpointInfo,
							`Filters: event=${sub.eventFilter ?? "*"}, regex=${sub.matchRegexRaw ?? "*"}, oneShot=${sub.oneShot}, expires in ${formatDuration(maxDurationSec * 1000)}`,
						].join("\n"),
					},
				],
			};
		},
	});

	// Tool 2: event_list
	pi.registerTool({
		name: "event_list",
		label: "List event subscriptions",
		description: "List all active and completed push event subscriptions for this Pi session.",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			latestCtx = ctx;
			if (subscriptions.size === 0) {
				return { content: [{ type: "text", text: "No event subscriptions." }] };
			}
			const now = Date.now();
			const lines: string[] = [];
			if (httpServer && httpPort !== null) {
				lines.push(`Local HTTP receiver: http://${httpHost}:${httpPort}/events`);
			}
			for (const sub of subscriptions.values()) {
				const rem = sub.status === "active" ? `, expires in ${formatDuration(Math.max(0, sub.expiresAt - now))}` : "";
				const err = sub.lastError ? `, lastError="${sub.lastError}"` : "";
				lines.push(
					`- ${sub.id} [${sub.status}] ${sub.transport}:${sub.topic} (${sub.label}) — received=${sub.receivedCount}, wakes=${sub.wakes}${rem}${err}`,
				);
			}
			return { content: [{ type: "text", text: lines.join("\n") }] };
		},
	});

	// Tool 3: event_unsubscribe
	pi.registerTool({
		name: "event_unsubscribe",
		label: "Unsubscribe from push events",
		description: "Stop an active event subscription by ID, or pass id='all' to stop all active subscriptions.",
		parameters: Type.Object({
			id: Type.String({ description: "Subscription ID (e.g. 'ev-1') or 'all'." }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			latestCtx = ctx;
			if (params.id === "all") {
				const active = getActiveSubs();
				for (const sub of active) stopSubscription(sub, "stopped");
				return { content: [{ type: "text", text: `Stopped ${active.length} active subscription(s).` }] };
			}
			const sub = subscriptions.get(params.id);
			if (!sub) {
				return { content: [{ type: "text", text: `Subscription '${params.id}' not found.` }], isError: true };
			}
			stopSubscription(sub, "stopped");
			return { content: [{ type: "text", text: `Stopped ${sub.id} (${sub.transport}:${sub.topic}).` }] };
		},
	});

	// Command: /events [status|stop-all]
	pi.registerCommand("events", {
		description: "Inspect or manage active push event subscriptions (ntfy SSE / local HTTP webhook)",
		handler: async (args: string, ctx: ExtensionContext) => {
			latestCtx = ctx;
			const sub = args.trim().toLowerCase();
			if (sub === "stop" || sub === "stop-all" || sub === "clear") {
				const active = getActiveSubs();
				for (const s of active) stopSubscription(s, "stopped");
				ctx.ui.notify(`Stopped ${active.length} event subscription(s).`, "info");
				return;
			}
			const active = getActiveSubs();
			if (active.length === 0) {
				ctx.ui.notify("No active event subscriptions.", "info");
				return;
			}
			const summary = active
				.map((s) => `${s.id} (${s.transport}:${s.topic}, wakes=${s.wakes}${s.lastError ? `, err=${s.lastError}` : ""})`)
				.join(" | ");
			ctx.ui.notify(
				`${summary}${httpPort ? ` | HTTP: http://${httpHost}:${httpPort}/events` : ""}`,
				"info",
			);
		},
	});
}
