/**
 * Zero-Token Automation Code Runner (`lib/automation-code-runner.ts`)
 *
 * Runs user/agent-defined JS automation scripts inside Pi's own QuickJS sandbox
 * (`@earendil-works/pi-codemode`) with **zero LLM tokens**:
 *
 *   - Sandboxed QuickJS execution (memory capped at 128 MiB, default timeout 30s).
 *   - Receives `input = { state, now, runs, args, event }` as top-level bindings
 *     (`state`, `now`, `runs`, `args`, `event`, and `input`).
 *   - Exposes `tools.*` for:
 *       - `tools.bash({ command, cwd?, timeout? })` — runs a shell command directly
 *       - `tools.read({ path, offset?, limit? })` — reads a local file
 *       - `tools.fetch({ url, method?, headers?, body? })` — HTTP fetch
 *       - `tools.mcp__<server>__<tool>(args)` — calls any configured HTTP MCP
 *         server from `~/.pi/agent/mcp.json` using OAuth tokens from
 *         `~/.pi/agent/mcp-auth.json` (with automatic token refresh)
 *       - Plus `searchTools(query)` / `ALL_TOOLS` discovery
 *   - Returns an optional verdict object:
 *       - `undefined` / `null` / `{}` → silent tick (0 LLM tokens spent!)
 *       - `{ state?: unknown, done?: boolean, send?: { prompt: string, urgent?: boolean } | string }`
 *
 * Dynamically resolves `@earendil-works/pi-codemode` from the running Pi release
 * (`PI_MANAGED_INSTALL_ROOT` or `~/.pi/agent/install/current-version`).
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readJsonSafe } from "./format.ts";

export interface AutomationCodeInput {
	state: unknown;
	now: number;
	runs: number;
	args: Record<string, unknown>;
	event?: unknown;
}

export interface AutomationStatusbarUpdate {
	action?: "start" | "update" | "finish" | "error" | "clear";
	label?: string;
	activity?: string;
	current?: number;
	total?: number;
	etaSec?: number;
	persist?: boolean;
}

export interface AutomationCodeResult {
	ok: boolean;
	state?: unknown;
	hasState: boolean;
	done?: boolean;
	send?: { prompt: string; urgent?: boolean };
	statusbar?: AutomationStatusbarUpdate;
	consoleOutput: string;
	toolCalls: Array<{ name: string; status: string }>;
	error?: string;
	durationMs: number;
}

export interface RunAutomationCodeOptions {
	code: string;
	cwd: string;
	input: AutomationCodeInput;
	timeoutMs?: number;
	signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const MEMORY_LIMIT_BYTES = 128 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 32 * 1024;
const MCP_PROTOCOL_VERSION = "2025-11-25";

// ── Dynamic resolution of Pi's bundled @earendil-works/pi-codemode ───────────

interface PiCodemodeModule {
	CodemodeSandbox: new (options?: {
		timeoutMs?: number;
		memoryLimitBytes?: number;
	}) => {
		execute(
			code: string,
			tools: Array<{
				name: string;
				description?: string;
				execute: (args: unknown, ctx: { signal: AbortSignal }) => Promise<unknown>;
			}>,
			globals?: Record<string, unknown>,
			options?: {
				signal?: AbortSignal;
				timeoutMs?: number;
				store?: Record<string, unknown>;
			},
		): Promise<{
			ok: boolean;
			text: string[];
			console: string[];
			calls: Array<{ name: string; status: string }>;
			storeWrites: Record<string, unknown>;
			error?: { kind: string; message: string; stack?: string };
		}>;
		dispose?: () => Promise<void> | void;
	};
}

let cachedCodemodeModule: Promise<PiCodemodeModule> | null = null;

function resolvePiCodemodePath(): string {
	const piAgentDir = process.env.PI_AGENT_DIR || join(homedir(), ".pi", "agent");
	const installRoot = process.env.PI_MANAGED_INSTALL_ROOT || join(piAgentDir, "install");
	const currentVersionFile = join(installRoot, "current-version");
	if (existsSync(currentVersionFile)) {
		const version = readFileSync(currentVersionFile, "utf8").trim();
		const candidate = join(
			installRoot,
			"releases",
			version,
			"node_modules",
			"@earendil-works",
			"pi-codemode",
			"dist",
			"index.js",
		);
		if (existsSync(candidate)) return candidate;
	}
	// Fallback: check releases directory sorted descending
	throw new Error(
		`Could not locate @earendil-works/pi-codemode under ${installRoot}. Ensure Pi 1.8+ is installed.`,
	);
}

async function loadPiCodemode(): Promise<PiCodemodeModule> {
	if (!cachedCodemodeModule) {
		cachedCodemodeModule = (async () => {
			try {
				// Try bare specifier first in case Pi's loader resolves it
				return (await import("@earendil-works/pi-codemode")) as unknown as PiCodemodeModule;
			} catch {
				const absPath = resolvePiCodemodePath();
				return (await import(pathToFileURL(absPath).href)) as unknown as PiCodemodeModule;
			}
		})();
	}
	return cachedCodemodeModule;
}

// ── Lightweight HTTP MCP client (reuses ~/.pi/agent/mcp.json + mcp-auth.json) ──

interface McpServerConfig {
	url?: string;
	enabled?: boolean;
	headers?: Record<string, string>;
}

interface McpAuthEntry {
	serverUrl?: string;
	tokens?: {
		access_token?: string;
		refresh_token?: string;
		token_type?: string;
		expires_in?: number;
	};
	tokensExpireAt?: number;
	clientInformation?: {
		client_id?: string;
		client_secret?: string;
	};
	discovery?: {
		authorizationServerMetadata?: {
			token_endpoint?: string;
		};
	};
}

interface DiscoveredMcpTool {
	serverName: string;
	serverUrl: string;
	toolName: string;
	fullName: string;
	description: string;
}

interface McpCacheEntry {
	fetchedAt: number;
	tools: DiscoveredMcpTool[];
}

const MCP_TOOLS_CACHE_TTL_MS = 5 * 60_000;
let mcpToolsCache: McpCacheEntry | null = null;
const mcpSessionIds = new Map<string, string>();

/** @internal Exposed for unit tests only. */
export function _resetMcpStateForTests(): void {
	mcpToolsCache = null;
	mcpSessionIds.clear();
}

function getPiAgentDir(): string {
	return process.env.PI_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function readJsonFile<T>(filePath: string): T | null {
	return readJsonSafe<T>(filePath);
}

async function getAccessTokenForServer(
	serverName: string,
	serverUrl: string,
	forceRefresh = false,
): Promise<string | null> {
	const authPath = join(getPiAgentDir(), "mcp-auth.json");
	const authMap = readJsonFile<Record<string, McpAuthEntry>>(authPath);
	if (!authMap) return null;

	const entry = authMap[serverName] ?? Object.values(authMap).find((e) => e.serverUrl === serverUrl);
	if (!entry?.tokens?.access_token) return null;

	const now = Date.now();
	const expiresAt = entry.tokensExpireAt ?? 0;
	if (!forceRefresh && (!expiresAt || expiresAt - now > 60_000)) {
		return entry.tokens.access_token;
	}

	// Attempt refresh if refresh_token + token_endpoint are available
	const refreshToken = entry.tokens.refresh_token;
	const tokenEndpoint = entry.discovery?.authorizationServerMetadata?.token_endpoint;
	if (!refreshToken || !tokenEndpoint) {
		return entry.tokens.access_token;
	}

	try {
		const body = new URLSearchParams({
			grant_type: "refresh_token",
			refresh_token: refreshToken,
		});
		if (entry.clientInformation?.client_id) {
			body.set("client_id", entry.clientInformation.client_id);
		}
		if (entry.clientInformation?.client_secret) {
			body.set("client_secret", entry.clientInformation.client_secret);
		}
		const resp = await fetch(tokenEndpoint, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
			body: body.toString(),
			signal: AbortSignal.timeout(10_000),
		});
		if (!resp.ok) return entry.tokens.access_token;
		const refreshed = (await resp.json()) as {
			access_token?: string;
			refresh_token?: string;
			expires_in?: number;
		};
		if (refreshed.access_token) {
			entry.tokens.access_token = refreshed.access_token;
			if (refreshed.refresh_token) entry.tokens.refresh_token = refreshed.refresh_token;
			if (refreshed.expires_in) entry.tokensExpireAt = Date.now() + refreshed.expires_in * 1000;
			try {
				writeFileSync(authPath, JSON.stringify(authMap, null, 2), { mode: 0o600 });
			} catch {
				// non-fatal
			}
			return refreshed.access_token;
		}
	} catch {
		// fall back to existing token
	}
	return entry.tokens.access_token;
}

function isExpiredSessionFailure(status: number, bodyText: string): boolean {
	if (status === 404) return true;
	return /unknown or expired mcp-session-id|session.*(not found|expired|invalid)/i.test(bodyText);
}

export async function mcpJsonRpc(
	serverName: string,
	serverUrl: string,
	extraHeaders: Record<string, string> | undefined,
	method: string,
	params: unknown,
	signal?: AbortSignal,
	retryState: { sessionRetried?: boolean; authRetried?: boolean } = {},
): Promise<unknown> {
	const token = await getAccessTokenForServer(serverName, serverUrl, Boolean(retryState.authRetried));
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
		"MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
		...(extraHeaders ?? {}),
	};
	if (token) headers.Authorization = `Bearer ${token}`;
	const sid = method === "initialize" ? undefined : mcpSessionIds.get(serverName);
	if (sid) headers["Mcp-Session-Id"] = sid;

	const reqBody = JSON.stringify({
		jsonrpc: "2.0",
		id: Math.floor(Math.random() * 1_000_000_000),
		method,
		params,
	});

	const resp = await fetch(serverUrl, {
		method: "POST",
		headers,
		body: reqBody,
		signal: signal ?? AbortSignal.timeout(15_000),
	});

	const newSid = resp.headers.get("mcp-session-id");
	if (newSid) mcpSessionIds.set(serverName, newSid);

	if (!resp.ok) {
		const text = await resp.text().catch(() => "");
		// Recover transparently from expired/evicted MCP sessions (e.g. HTTP 404 after server restart/TTL).
		if (sid && !retryState.sessionRetried && isExpiredSessionFailure(resp.status, text)) {
			mcpSessionIds.delete(serverName);
			await ensureMcpInitialized(serverName, serverUrl, extraHeaders, signal);
			return mcpJsonRpc(serverName, serverUrl, extraHeaders, method, params, signal, {
				...retryState,
				sessionRetried: true,
			});
		}
		// Recover transparently from a revoked/expired OAuth token (HTTP 401) by forcing a token refresh.
		if (resp.status === 401 && !retryState.authRetried) {
			mcpSessionIds.delete(serverName);
			if (method !== "initialize") {
				await ensureMcpInitialized(serverName, serverUrl, extraHeaders, signal);
			}
			return mcpJsonRpc(serverName, serverUrl, extraHeaders, method, params, signal, {
				...retryState,
				authRetried: true,
			});
		}
		throw new Error(`MCP ${serverName} ${method} HTTP ${resp.status}: ${text.slice(0, 300)}`);
	}

	const contentType = resp.headers.get("content-type") ?? "";
	let rpcResult: { result?: unknown; error?: { code?: number; message?: string } } | null = null;

	if (contentType.includes("text/event-stream")) {
		const raw = await resp.text();
		for (const line of raw.split(/\r?\n/)) {
			if (!line.startsWith("data:")) continue;
			const data = line.slice(5).trim();
			if (!data) continue;
			try {
				const parsed = JSON.parse(data) as { result?: unknown; error?: { code?: number; message?: string } };
				if (parsed.result !== undefined || parsed.error !== undefined) {
					rpcResult = parsed;
				}
			} catch {
				// ignore non-json SSE data
			}
		}
	} else {
		rpcResult = (await resp.json()) as { result?: unknown; error?: { code?: number; message?: string } };
	}

	if (!rpcResult) {
		throw new Error(`MCP ${serverName} ${method}: empty response`);
	}
	if (rpcResult.error) {
		throw new Error(`MCP ${serverName} ${method}: ${rpcResult.error.message ?? JSON.stringify(rpcResult.error)}`);
	}
	return rpcResult.result;
}

async function ensureMcpInitialized(
	serverName: string,
	serverUrl: string,
	extraHeaders: Record<string, string> | undefined,
	signal?: AbortSignal,
): Promise<void> {
	if (mcpSessionIds.has(serverName)) return;
	await mcpJsonRpc(
		serverName,
		serverUrl,
		extraHeaders,
		"initialize",
		{
			protocolVersion: MCP_PROTOCOL_VERSION,
			capabilities: {},
			clientInfo: { name: "pi-automations", version: "1.0.0" },
		},
		signal,
	);
}

export async function discoverMcpTools(signal?: AbortSignal): Promise<DiscoveredMcpTool[]> {
	if (mcpToolsCache && Date.now() - mcpToolsCache.fetchedAt < MCP_TOOLS_CACHE_TTL_MS) {
		return mcpToolsCache.tools;
	}
	const mcpPath = join(getPiAgentDir(), "mcp.json");
	const config = readJsonFile<{ mcpServers?: Record<string, McpServerConfig> }>(mcpPath);
	const servers = config?.mcpServers ?? {};
	const discovered: DiscoveredMcpTool[] = [];
	let hadDiscoveryError = false;

	for (const [serverName, cfg] of Object.entries(servers)) {
		if (!cfg?.url || cfg.enabled === false) continue;
		try {
			await ensureMcpInitialized(serverName, cfg.url, cfg.headers, signal);
			const res = (await mcpJsonRpc(serverName, cfg.url, cfg.headers, "tools/list", {}, signal)) as {
				tools?: Array<{ name: string; description?: string }>;
			};
			for (const t of res?.tools ?? []) {
				const safeServer = serverName.replace(/[^a-zA-Z0-9_]/g, "_");
				const safeTool = t.name.replace(/[^a-zA-Z0-9_]/g, "_");
				discovered.push({
					serverName,
					serverUrl: cfg.url,
					toolName: t.name,
					fullName: `mcp__${safeServer}__${safeTool}`,
					description: t.description ?? "",
				});
			}
		} catch {
			// Drop any cached session ID for the failed server so the next attempt re-initializes cleanly.
			mcpSessionIds.delete(serverName);
			hadDiscoveryError = true;
		}
	}

	// Only cache when discovery succeeded cleanly; never poison the cache with an empty/partial result.
	if (!hadDiscoveryError) {
		mcpToolsCache = { fetchedAt: Date.now(), tools: discovered };
	}
	return discovered;
}

// ── Built-in tools exposed to automation scripts ─────────────────────────────

function execShellForCode(
	command: string,
	cwd: string,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<{ output: string; exit_code: number; truncated: boolean }> {
	return new Promise((resolvePromise, reject) => {
		const child = spawn("bash", ["-lc", command], {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: process.env,
		});
		const chunks: Buffer[] = [];
		let totalBytes = 0;
		let truncated = false;
		let settled = false;

		const finish = (code: number) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (signal) signal.removeEventListener("abort", onAbort);
			resolvePromise({
				output: Buffer.concat(chunks).toString("utf8"),
				exit_code: code,
				truncated,
			});
		};

		const onAbort = () => {
			try {
				child.kill("SIGTERM");
			} catch {
				// ignore
			}
			if (!settled) {
				settled = true;
				clearTimeout(timer);
				reject(new Error("Command aborted"));
			}
		};

		if (signal) {
			if (signal.aborted) {
				onAbort();
				return;
			}
			signal.addEventListener("abort", onAbort, { once: true });
		}

		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// ignore
			}
			finish(124);
		}, timeoutMs);

		const onData = (buf: Buffer) => {
			if (totalBytes >= MAX_OUTPUT_BYTES) {
				truncated = true;
				return;
			}
			const remaining = MAX_OUTPUT_BYTES - totalBytes;
			if (buf.length > remaining) {
				chunks.push(buf.subarray(0, remaining));
				totalBytes = MAX_OUTPUT_BYTES;
				truncated = true;
			} else {
				chunks.push(buf);
				totalBytes += buf.length;
			}
		};

		child.stdout?.on("data", onData);
		child.stderr?.on("data", onData);
		child.once("error", (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (signal) signal.removeEventListener("abort", onAbort);
			reject(err);
		});
		child.once("close", (code) => finish(code ?? 0));
	});
}

// ── Main entry point ─────────────────────────────────────────────────────────

const RESULT_SENTINEL_KEY = "__pi_automation_result__";

/**
 * Wrap the user's automation script so it receives `{ state, now, runs, args, event, input }`
 * and its return value (if any) is captured into `store(RESULT_SENTINEL_KEY, ...)`.
 */
function buildWrappedScript(userCode: string, input: AutomationCodeInput): string {
	const serializedInput = JSON.stringify(input);
	// Support either a function expression `async (input) => { ... }` or a raw async body.
	return `
const input = ${serializedInput};
const { state, now, runs, args, event } = input;
const __run = async () => {
${userCode}
};
const __res = await __run();
if (__res !== undefined) {
  store(${JSON.stringify(RESULT_SENTINEL_KEY)}, __res);
}
`;
}

export async function runAutomationCode(opts: RunAutomationCodeOptions): Promise<AutomationCodeResult> {
	const startedAt = Date.now();
	const timeoutMs = Math.min(Math.max(1_000, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS), MAX_TIMEOUT_MS);

	try {
		const { CodemodeSandbox } = await loadPiCodemode();

		// Discover MCP tools (cached 5 min) so scripts can call `tools.mcp__executor__execute(...)` etc.
		const mcpTools = await discoverMcpTools(opts.signal);
		const mcpConfig = readJsonFile<{ mcpServers?: Record<string, McpServerConfig> }>(
			join(getPiAgentDir(), "mcp.json"),
		);

		const sandboxTools: Array<{
			name: string;
			description?: string;
			execute: (args: unknown, ctx: { signal: AbortSignal }) => Promise<unknown>;
		}> = [
			{
				name: "bash",
				description: "Run a shell command: tools.bash({ command, cwd?, timeout? }) -> { output, exit_code, truncated }",
				execute: async (rawArgs, ctx) => {
					const a = (rawArgs ?? {}) as { command?: string; cwd?: string; timeout?: number };
					if (typeof a.command !== "string" || !a.command.trim()) {
						throw new Error("tools.bash requires a non-empty string `command`");
					}
					const cmdCwd = typeof a.cwd === "string" && a.cwd.trim() ? resolve(opts.cwd, a.cwd) : opts.cwd;
					const cmdTimeout = Math.min(
						typeof a.timeout === "number" && a.timeout > 0 ? a.timeout * 1000 : timeoutMs,
						timeoutMs,
					);
					return execShellForCode(a.command, cmdCwd, cmdTimeout, ctx.signal);
				},
			},
			{
				name: "read",
				description: "Read a local text file: tools.read({ path, offset?, limit? }) -> string",
				execute: async (rawArgs) => {
					const a = (rawArgs ?? {}) as { path?: string; offset?: number; limit?: number };
					if (typeof a.path !== "string" || !a.path.trim()) {
						throw new Error("tools.read requires a string `path`");
					}
					const filePath = resolve(opts.cwd, a.path);
					const content = readFileSync(filePath, "utf8");
					const lines = content.split("\n");
					const start = Math.max(0, (a.offset ?? 1) - 1);
					const end = a.limit ? start + a.limit : lines.length;
					return lines.slice(start, end).join("\n").slice(0, MAX_OUTPUT_BYTES);
				},
			},
			{
				name: "fetch",
				description:
					"HTTP fetch: tools.fetch({ url, method?, headers?, body? }) -> { status, ok, headers, text, json? }",
				execute: async (rawArgs, ctx) => {
					const a = (rawArgs ?? {}) as {
						url?: string;
						method?: string;
						headers?: Record<string, string>;
						body?: string;
					};
					if (typeof a.url !== "string" || !a.url.trim()) {
						throw new Error("tools.fetch requires a string `url`");
					}
					const resp = await fetch(a.url, {
						method: a.method ?? "GET",
						headers: a.headers,
						body: a.body,
						signal: ctx.signal,
					});
					const rawText = (await resp.text()).slice(0, MAX_OUTPUT_BYTES);
					let json: unknown;
					try {
						json = JSON.parse(rawText);
					} catch {
						// not JSON
					}
					const outHeaders: Record<string, string> = {};
					resp.headers.forEach((v, k) => {
						outHeaders[k] = v;
					});
					return { status: resp.status, ok: resp.ok, headers: outHeaders, text: rawText, json };
				},
			},
		];

		for (const mt of mcpTools) {
			const cfg = mcpConfig?.mcpServers?.[mt.serverName];
			sandboxTools.push({
				name: mt.fullName,
				description: mt.description,
				execute: async (rawArgs, ctx) => {
					await ensureMcpInitialized(mt.serverName, mt.serverUrl, cfg?.headers, ctx.signal);
					return mcpJsonRpc(
						mt.serverName,
						mt.serverUrl,
						cfg?.headers,
						"tools/call",
						{ name: mt.toolName, arguments: (rawArgs ?? {}) as Record<string, unknown> },
						ctx.signal,
					);
				},
			});
		}

		const allToolNames = sandboxTools.map((t) => ({ name: t.name, description: t.description ?? "" }));
		const sandbox = new CodemodeSandbox({
			tools: sandboxTools,
			globals: [
				{
					name: "searchTools",
					execute: async (query: unknown) => {
						const q = String(query ?? "").toLowerCase();
						return allToolNames.filter(
							(t) => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q),
						);
					},
				},
			],
			timeoutMs,
			memoryLimitBytes: MEMORY_LIMIT_BYTES,
		});

		try {
			const wrapped = buildWrappedScript(opts.code, opts.input);
			const res = await sandbox.execute(wrapped, {
				signal: opts.signal,
				timeoutMs,
				store: {},
			});

			const outputParts: string[] = [];
			for (const item of res.output ?? []) {
				if (item && typeof item === "object" && "text" in item && typeof item.text === "string") {
					outputParts.push(item.text);
				} else if (item && typeof item === "object" && "args" in item && Array.isArray(item.args)) {
					outputParts.push(item.args.map((a: unknown) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
				}
			}
			const consoleOutput = outputParts.join("\n").slice(0, MAX_OUTPUT_BYTES);
			const durationMs = Date.now() - startedAt;

			if (!res.ok) {
				return {
					ok: false,
					hasState: false,
					consoleOutput,
					toolCalls: res.calls ?? [],
					error: res.error ? `${res.error.kind}: ${res.error.message}` : "Script failed",
					durationMs,
				};
			}

			const rawRet = res.storeWrites?.set?.[RESULT_SENTINEL_KEY] ?? res.value;
			if (rawRet === undefined || rawRet === null) {
				return {
					ok: true,
					hasState: false,
					consoleOutput,
					toolCalls: res.calls ?? [],
					durationMs,
				};
			}

			if (typeof rawRet === "string") {
				// Shorthand: returning a non-empty string wakes the agent with that prompt
				return {
					ok: true,
					hasState: false,
					send: rawRet.trim() ? { prompt: rawRet } : undefined,
					consoleOutput,
					toolCalls: res.calls ?? [],
					durationMs,
				};
			}

			if (typeof rawRet === "object") {
				const obj = rawRet as Record<string, unknown>;
				const hasState = Object.prototype.hasOwnProperty.call(obj, "state");
				const done = typeof obj.done === "boolean" ? obj.done : undefined;
				let send: { prompt: string; urgent?: boolean } | undefined;
				if (typeof obj.send === "string" && obj.send.trim()) {
					send = { prompt: obj.send };
				} else if (obj.send && typeof obj.send === "object") {
					const s = obj.send as Record<string, unknown>;
					if (typeof s.prompt === "string" && s.prompt.trim()) {
						send = { prompt: s.prompt, urgent: Boolean(s.urgent) };
					}
				}
				let statusbar: AutomationStatusbarUpdate | undefined;
				if (obj.statusbar && typeof obj.statusbar === "object") {
					const sb = obj.statusbar as Record<string, unknown>;
					const action =
						sb.action === "start" ||
						sb.action === "update" ||
						sb.action === "finish" ||
						sb.action === "error" ||
						sb.action === "clear"
							? sb.action
							: undefined;
					statusbar = {
						action,
						label: typeof sb.label === "string" ? sb.label : undefined,
						activity: typeof sb.activity === "string" ? sb.activity : undefined,
						current: typeof sb.current === "number" && Number.isFinite(sb.current) ? sb.current : undefined,
						total: typeof sb.total === "number" && Number.isFinite(sb.total) ? sb.total : undefined,
						etaSec: typeof sb.etaSec === "number" && Number.isFinite(sb.etaSec) ? sb.etaSec : undefined,
						persist: typeof sb.persist === "boolean" ? sb.persist : true,
					};
				}
				return {
					ok: true,
					hasState,
					state: hasState ? obj.state : undefined,
					done,
					send,
					statusbar,
					consoleOutput,
					toolCalls: res.calls ?? [],
					durationMs,
				};
			}

			return {
				ok: true,
				hasState: false,
				consoleOutput,
				toolCalls: res.calls ?? [],
				durationMs,
			};
		} finally {
			try {
				await sandbox.dispose?.();
			} catch {
				// ignore
			}
		}
	} catch (err) {
		return {
			ok: false,
			hasState: false,
			consoleOutput: "",
			toolCalls: [],
			error: err instanceof Error ? err.message : String(err),
			durationMs: Date.now() - startedAt,
		};
	}
}
