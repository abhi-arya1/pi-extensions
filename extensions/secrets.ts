/**
 * One-off In-Memory Secrets Extension (`secrets.ts`)
 *
 * Gives the user a `/secret` command to supply one-off credentials via a masked
 * TUI prompt — kept strictly in process RAM (never written to disk, never
 * logged to session JSONL, never shown to the LLM) — and gives the agent three
 * clean tools to use them without ever seeing the raw values:
 *
 *   - `secret_list`  : list currently loaded secret names, remaining TTL, host restrictions
 *   - `secret_fetch` : make an HTTP request with `{{SECRET_NAME}}` placeholders in
 *                      URL, headers, or body; enforces optional host allowlists,
 *                      disables cross-origin redirects, and redacts reflected secrets
 *   - `secret_exec`  : run a local CLI command with named secrets injected as env
 *                      vars (requiring interactive user confirmation before running)
 *                      and redacting raw/encoded secret values from stdout/stderr
 *
 * Slash command usage:
 *   /secret              (or /secret list)  -> interactive list & delete UI
 *   /secret add [NAME]                      -> interactive add wizard (name, TTL, hosts, masked value)
 *   /secret <NAME> [--ttl 30m|1h|never] [--host api.example.com]
 *   /secret rm <NAME>
 *   /secret clear
 */

import { spawn } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "@sinclair/typebox";
import {
	SecretStore,
	extractPlaceholderNames,
	formatRemaining,
	isHostAllowed,
	maskBuffer,
	normalizeSecretName,
	parseSecretCommand,
	parseTtl,
	redactText,
	resolvePlaceholders,
} from "../lib/secrets-core.ts";

const STATUS_KEY = "secrets";
const MAX_OUTPUT_BYTES = 50 * 1024;
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const DEFAULT_EXEC_TIMEOUT_MS = 60_000;

const TTL_PRESETS: Array<{ label: string; value: string; ms: number | null }> = [
	{ label: "15 minutes", value: "15m", ms: 15 * 60_000 },
	{ label: "30 minutes (default)", value: "30m", ms: 30 * 60_000 },
	{ label: "1 hour", value: "1h", ms: 60 * 60_000 },
	{ label: "4 hours", value: "4h", ms: 4 * 60 * 60_000 },
	{ label: "Entire session (until exit)", value: "session", ms: null },
	{ label: "Custom duration…", value: "custom", ms: 30 * 60_000 },
];

/**
 * Process-scoped RAM-only store anchored on `globalThis` so secrets survive
 * `/reload` (which re-evaluates the extension module) while still staying
 * strictly in process RAM and being cleared on `session_start` (when
 * `reason !== "reload"`), `session_shutdown`, and `/secret clear`.
 */
const STORE_SYMBOL = Symbol.for("pi-extensions.secrets.store");
const globalBag = globalThis as Record<symbol, SecretStore | undefined>;
const store: SecretStore = globalBag[STORE_SYMBOL] ?? (globalBag[STORE_SYMBOL] = new SecretStore());

/**
 * Masked TUI input modal — handles both single keystrokes and bracketed/multi-char
 * pastes (e.g. Cmd+V / Ctrl+Shift+V from 1Password) while stripping newlines and
 * never echoing the raw value.
 */
function promptMaskedSecret(
	ctx: ExtensionContext,
	name: string,
	opts: { ttlMs: number | null; allowedHosts: string[] },
): Promise<string> {
	if (!ctx.hasUI) {
		return Promise.reject(
			new Error("`/secret` requires an interactive TUI session for masked input."),
		);
	}

	return ctx.ui.custom<string>((tui, theme, _keybindings, done) => {
		let buffer = "";

		const ttlLabel = opts.ttlMs === null ? "session" : formatRemaining(Date.now() + opts.ttlMs);
		const hostLabel =
			opts.allowedHosts.length > 0 ? ` · hosts: ${opts.allowedHosts.join(", ")}` : " · hosts: any";

		const render = (width: number): string[] => {
			const lines: string[] = [];
			lines.push(
				truncateToWidth(
					theme.fg("accent", `  🔐 Secret: ${name}`) +
						theme.fg("muted", ` (TTL: ${ttlLabel}${hostLabel})`),
					width,
				),
			);
			lines.push(
				truncateToWidth(
					theme.fg("dim", "  Stored in RAM only · never written to disk or LLM context"),
					width,
				),
			);
			lines.push("");
			const masked = maskBuffer(buffer);
			const display =
				masked.length > 0
					? `${theme.fg("accent", masked)} ${theme.fg("dim", `(${buffer.length} chars)`)}`
					: theme.fg("dim", "(paste or type secret — hidden)");
			lines.push(truncateToWidth(`  value: ${display}`, width));
			lines.push(theme.fg("dim", "  Enter save · Esc cancel · Backspace delete · Ctrl+U clear"));
			return lines;
		};

		const handleInput = (data: string): void => {
			if (matchesKey(data, Key.ctrl("c")) || matchesKey(data, Key.escape)) {
				done("");
				return;
			}
			if (matchesKey(data, Key.enter)) {
				done(buffer);
				return;
			}
			if (matchesKey(data, Key.ctrl("u"))) {
				buffer = "";
				tui.requestRender();
				return;
			}
			if (matchesKey(data, Key.backspace) || matchesKey(data, Key.delete)) {
				buffer = buffer.slice(0, -1);
				tui.requestRender();
				return;
			}

			// Strip ANSI bracketed paste markers (\x1b[200~ ... \x1b[201~) and
			// ignore other escape sequences; keep printable characters (allowing paste).
			let cleaned = data.replace(/\x1b\[200~|\x1b\[201~/g, "");
			if (cleaned.startsWith("\x1b")) {
				return;
			}
			cleaned = cleaned.replace(/[\r\n]+/g, "");
			let added = "";
			for (const ch of cleaned) {
				const code = ch.codePointAt(0);
				if (code !== undefined && code >= 0x20 && code !== 0x7f) {
					added += ch;
				}
			}
			if (added.length > 0) {
				buffer += added;
				tui.requestRender();
			}
		};

		return {
			focused: true,
			render,
			invalidate: () => {},
			handleInput,
		};
	});
}

/**
 * Interactive `/secret list` modal: browse loaded secrets, delete one (`d`/`x`/`Backspace`),
 * clear all (`c`), or jump into adding a new secret (`a`).
 */
function openSecretListModal(ctx: ExtensionContext): Promise<"done" | "add"> {
	if (!ctx.hasUI) {
		return Promise.resolve("done");
	}

	return ctx.ui.custom<"done" | "add">((tui, theme, _keybindings, done) => {
		let cursor = 0;
		let statusMsg = "";

		const render = (width: number): string[] => {
			const items = store.list();
			if (cursor >= items.length) cursor = Math.max(0, items.length - 1);

			const lines: string[] = [];
			lines.push(
				truncateToWidth(
					theme.fg("accent", "  🔐 Session Secrets") +
						theme.fg("muted", ` (${items.length} loaded · RAM only)`),
					width,
				),
			);
			lines.push("");

			if (items.length === 0) {
				lines.push(truncateToWidth(theme.fg("dim", "  No secrets loaded in RAM."), width));
			} else {
				for (let i = 0; i < items.length; i++) {
					const s = items[i];
					const selected = i === cursor;
					const prefix = selected ? theme.fg("accent", "  ▸ ") : "    ";
					const nameStr = selected ? theme.fg("accent", s.name) : s.name;
					const ttlStr = formatRemaining(s.expiresAt);
					const hostStr = s.allowedHosts?.length ? ` · hosts: ${s.allowedHosts.join(",")}` : "";
					const meta = theme.fg("dim", `  TTL: ${ttlStr} · uses: ${s.uses}${hostStr}`);
					lines.push(truncateToWidth(`${prefix}${nameStr}${meta}`, width));
				}
			}

			lines.push("");
			if (statusMsg) {
				lines.push(truncateToWidth(theme.fg("muted", `  ${statusMsg}`), width));
			}
			const controls =
				items.length > 0
					? "  ↑/↓ select · d/Backspace delete · c clear all · a add · Esc close"
					: "  a add secret · Esc close";
			lines.push(truncateToWidth(theme.fg("dim", controls), width));
			return lines;
		};

		const handleInput = (data: string): void => {
			const items = store.list();
			if (
				matchesKey(data, Key.ctrl("c")) ||
				matchesKey(data, Key.escape) ||
				data === "q"
			) {
				done("done");
				return;
			}
			if (data === "a" || data === "A") {
				done("add");
				return;
			}
			if (items.length === 0) return;

			if (matchesKey(data, Key.up) || data === "k") {
				cursor = (cursor - 1 + items.length) % items.length;
				statusMsg = "";
				tui.requestRender();
				return;
			}
			if (matchesKey(data, Key.down) || data === "j") {
				cursor = (cursor + 1) % items.length;
				statusMsg = "";
				tui.requestRender();
				return;
			}
			if (
				data === "d" ||
				data === "x" ||
				matchesKey(data, Key.backspace) ||
				matchesKey(data, Key.delete)
			) {
				const target = items[cursor];
				if (target && store.delete(target.name)) {
					statusMsg = `Removed ${target.name}.`;
				}
				tui.requestRender();
				return;
			}
			if (data === "c" || data === "C") {
				const count = store.clear();
				statusMsg = `Cleared ${count} secret(s).`;
				tui.requestRender();
				return;
			}
		};

		return {
			focused: true,
			render,
			invalidate: () => {},
			handleInput,
		};
	});
}

/**
 * Interactive `/secret add [NAME]` wizard:
 *   1. Secret name (skipped if pre-filled)
 *   2. TTL picker menu (defaulting to 30m, plus custom duration option)
 *   3. Optional host restriction (blank = all hosts)
 *   4. Masked secret value prompt
 */
async function runInteractiveAdd(ctx: ExtensionContext, initialName?: string): Promise<void> {
	if (!ctx.hasUI) {
		ctx.ui.notify("`/secret add` requires an interactive TUI session.", "error");
		return;
	}

	// 1. Name
	let name = initialName;
	if (!name) {
		const rawName = await ctx.ui.input(
			"Secret name (e.g. STRIPE_KEY)",
			"STRIPE_KEY",
		);
		if (!rawName || !rawName.trim()) {
			ctx.ui.notify("Cancelled.", "info");
			return;
		}
		try {
			name = normalizeSecretName(rawName);
		} catch (err) {
			ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
			return;
		}
	}

	// 2. TTL menu (pre-select 30m default by putting it first in choice order or letting user pick)
	const ttlChoices = TTL_PRESETS.map((p) => p.label);
	const pickedTtl = await ctx.ui.select(`TTL for ${name}`, ttlChoices);
	if (!pickedTtl) {
		ctx.ui.notify(`Cancelled — ${name} was not stored.`, "info");
		return;
	}

	const preset = TTL_PRESETS.find((p) => p.label === pickedTtl);
	let ttlMs: number | null = preset ? preset.ms : 30 * 60_000;

	if (preset?.value === "custom") {
		const customRaw = await ctx.ui.input(
			`Custom TTL for ${name} (e.g. 10m, 2h, 1h30m, never)`,
			"30m",
		);
		if (!customRaw || !customRaw.trim()) {
			ctx.ui.notify(`Cancelled — ${name} was not stored.`, "info");
			return;
		}
		try {
			ttlMs = parseTtl(customRaw);
		} catch (err) {
			ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
			return;
		}
	}

	// 3. Optional host allowlist (blank = all hosts)
	const hostRaw = await ctx.ui.input(
		`Allowed hosts for ${name} (optional, comma-separated; leave empty for any host)`,
		"",
	);
	if (hostRaw === undefined) {
		ctx.ui.notify(`Cancelled — ${name} was not stored.`, "info");
		return;
	}
	const allowedHosts = hostRaw
		.split(",")
		.map((h) => h.trim().toLowerCase())
		.filter(Boolean);

	// 4. Masked secret value
	let value: string;
	try {
		value = await promptMaskedSecret(ctx, name, { ttlMs, allowedHosts });
	} catch (err) {
		ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
		return;
	}

	if (!value) {
		ctx.ui.notify(`Cancelled — ${name} was not stored.`, "info");
		return;
	}

	const meta = store.set(name, value, { ttlMs, allowedHosts });
	const hostNote = meta.allowedHosts?.length ? ` (hosts: ${meta.allowedHosts.join(", ")})` : "";
	ctx.ui.notify(
		`Stored ${meta.name} in RAM (TTL: ${formatRemaining(meta.expiresAt)})${hostNote}.`,
		"info",
	);
}

function truncateBytes(text: string, maxBytes = MAX_OUTPUT_BYTES): string {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;
	const sliced = buf.subarray(0, maxBytes).toString("utf8");
	return `${sliced}\n\n... [truncated at ${maxBytes} bytes; total ${buf.length} bytes]`;
}

function runCommandWithSecrets(opts: {
	command: string;
	cwd: string;
	secretEnv: Record<string, string>;
	timeoutMs: number;
	signal?: AbortSignal;
}): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut: boolean }> {
	return new Promise((resolvePromise) => {
		const child = spawn("bash", ["-c", opts.command], {
			cwd: opts.cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, ...opts.secretEnv },
		});

		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let settled = false;

		const finish = (exitCode: number) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			resolvePromise({ stdout, stderr, exitCode, timedOut });
		};

		const onAbort = () => {
			try {
				child.kill("SIGTERM");
			} catch {
				// ignore
			}
			finish(130);
		};

		if (opts.signal) {
			if (opts.signal.aborted) {
				onAbort();
				return;
			}
			opts.signal.addEventListener("abort", onAbort, { once: true });
		}

		const timer = setTimeout(() => {
			timedOut = true;
			try {
				child.kill("SIGTERM");
			} catch {
				// ignore
			}
			setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// ignore
				}
			}, 2000).unref();
		}, opts.timeoutMs);

		child.stdout.on("data", (chunk: Buffer) => {
			if (stdout.length < MAX_OUTPUT_BYTES * 2) {
				stdout += chunk.toString("utf8");
			}
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (stderr.length < MAX_OUTPUT_BYTES * 2) {
				stderr += chunk.toString("utf8");
			}
		});
		child.on("error", (err) => {
			stderr += `\nSpawn error: ${err.message}`;
			finish(1);
		});
		child.on("close", (code) => {
			finish(code ?? 1);
		});
	});
}

export default function secretsExtension(pi: ExtensionAPI) {
	// Clear secrets when switching/starting a fresh session or shutting down.
	// Also clear any stale footer status key from previous versions.
	pi.on("session_start", (event, ctx) => {
		if (event.reason !== "reload") {
			store.clear();
		}
		if (ctx.hasUI) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
		}
	});

	pi.on("session_shutdown", (event, ctx) => {
		if ((event as { reason?: string })?.reason !== "reload") {
			store.clear();
		}
		if (ctx.hasUI) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
		}
	});

	// ── /secret slash command ──────────────────────────────────────────────────
	pi.registerCommand("secret", {
		description: "Manage one-off in-RAM secrets (add | list | rm | clear)",
		getArgumentCompletions: (prefix: string) => {
			const parts = prefix.split(/\s+/);
			const head = (parts[0] ?? "").toLowerCase();
			const tail = parts.length > 1 ? parts.slice(1).join(" ") : undefined;

			// Second-level completion for `/secret rm <NAME>` from currently loaded secrets.
			if (head === "rm" || head === "del" || head === "delete" || head === "unset") {
				if (tail === undefined || parts.length > 2) return null;
				const upperTail = tail.toUpperCase();
				const items = store
					.list()
					.filter((s) => s.name.startsWith(upperTail))
					.map((s) => ({
						value: `${head} ${s.name}`,
						label: s.name,
						description: `${formatRemaining(s.expiresAt)} remaining`,
					}));
				return items.length > 0 ? items : null;
			}

			// First-level subcommands (mirrors `/sudo` completion style).
			if (tail !== undefined) return null;
			const items = [
				{ value: "add", label: "add", description: "interactively add a secret (name, TTL, hosts, masked value)" },
				{ value: "list", label: "list", description: "view and delete loaded secrets" },
				{ value: "rm", label: "rm", description: "remove a loaded secret by name" },
				{ value: "clear", label: "clear", description: "wipe all loaded secrets from RAM" },
			].filter((i) => i.value.startsWith(head));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			let parsed;
			try {
				parsed = parseSecretCommand(args ?? "");
			} catch (err) {
				ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
				return;
			}

			if (parsed.kind === "list") {
				const action = await openSecretListModal(ctx);
				if (action === "add") {
					await runInteractiveAdd(ctx);
				}
				return;
			}

			if (parsed.kind === "add") {
				await runInteractiveAdd(ctx, parsed.name);
				return;
			}

			if (parsed.kind === "clear") {
				const n = store.clear();
				ctx.ui.notify(n > 0 ? `Cleared ${n} secret(s) from RAM.` : "No secrets were loaded.", "info");
				return;
			}

			if (parsed.kind === "rm") {
				const removed = store.delete(parsed.name);
				ctx.ui.notify(
					removed ? `Removed secret ${parsed.name} from RAM.` : `Secret ${parsed.name} not found.`,
					removed ? "info" : "warning",
				);
				return;
			}

			// parsed.kind === "set" (quick direct path: `/secret STRIPE_KEY [--ttl ...] [--host ...]`)
			let value: string;
			try {
				value = await promptMaskedSecret(ctx, parsed.name, {
					ttlMs: parsed.ttlMs,
					allowedHosts: parsed.allowedHosts,
				});
			} catch (err) {
				ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
				return;
			}

			if (!value) {
				ctx.ui.notify(`Cancelled — ${parsed.name} was not stored.`, "info");
				return;
			}

			const meta = store.set(parsed.name, value, {
				ttlMs: parsed.ttlMs,
				allowedHosts: parsed.allowedHosts,
			});
			const hostNote = meta.allowedHosts?.length ? ` (hosts: ${meta.allowedHosts.join(", ")})` : "";
			ctx.ui.notify(
				`Stored ${meta.name} in RAM (TTL: ${formatRemaining(meta.expiresAt)})${hostNote}.`,
				"info",
			);
		},
	});

	// ── secret_list tool ───────────────────────────────────────────────────────
	pi.registerTool({
		name: "secret_list",
		label: "secret_list",
		description:
			"List the names and metadata (TTL, host restrictions, usage count) of one-off secrets currently loaded in RAM via `/secret`. Never returns secret values. Call this before asking the user to run `/secret <NAME>`.",
		parameters: Type.Object({}),
		async execute() {
			const items = store.list();
			if (items.length === 0) {
				return {
					content: [
						{
							type: "text",
							text: "No secrets are currently loaded in RAM. Ask the user to run `/secret add` or `/secret <NAME>`.",
						},
					],
					details: { secrets: [] },
				};
			}
			const lines = items.map((s) => {
				const hosts = s.allowedHosts?.length ? `, hosts=[${s.allowedHosts.join(", ")}]` : "";
				return `- ${s.name} (remaining=${formatRemaining(s.expiresAt)}, uses=${s.uses}${hosts})`;
			});
			return {
				content: [{ type: "text", text: `Loaded secrets (values hidden):\n${lines.join("\n")}` }],
				details: { secrets: items },
			};
		},
	});

	// ── secret_fetch tool ──────────────────────────────────────────────────────
	pi.registerTool({
		name: "secret_fetch",
		label: "secret_fetch",
		description:
			"Perform an HTTP request substituting `{{SECRET_NAME}}` placeholders in the URL, headers, or body from secrets loaded via `/secret`. Enforces each secret's optional host allowlist, refuses automatic redirects (so credentials are never forwarded cross-origin), and redacts any reflected secret values from response headers and body.",
		parameters: Type.Object({
			url: Type.String({
				description: "Target https:// or http:// URL (may contain `{{SECRET_NAME}}` placeholders).",
			}),
			method: Type.Optional(
				Type.String({
					description: "HTTP method (GET, POST, PUT, PATCH, DELETE, HEAD). Default: GET.",
				}),
			),
			headers: Type.Optional(
				Type.Record(Type.String(), Type.String(), {
					description:
						"Request headers map. Use `{{SECRET_NAME}}` in values, e.g. `{\"Authorization\": \"Bearer {{STRIPE_KEY}}\"}`.",
				}),
			),
			body: Type.Optional(
				Type.String({
					description: "Optional request body string (may contain `{{SECRET_NAME}}` placeholders).",
				}),
			),
			timeoutMs: Type.Optional(
				Type.Number({
					description: `Request timeout in milliseconds (default ${DEFAULT_FETCH_TIMEOUT_MS}, max 120000).`,
					minimum: 1000,
					maximum: 120000,
				}),
			),
		}),
		async execute(_toolCallId, params, signal) {
			const allSecretValues = store.allValues();
			const safeError = (msg: string) => ({
				content: [{ type: "text" as const, text: redactText(msg, allSecretValues) }],
				isError: true,
				details: {},
			});

			// 1. Validate URL syntax (with placeholders temporarily replaced by dummy token so URL parses cleanly)
			let parsedUrl: URL;
			try {
				const dummyUrl = params.url.replace(/\{\{[A-Z][A-Z0-9_]{0,63}\}\}/g, "placeholder");
				parsedUrl = new URL(dummyUrl);
			} catch {
				return safeError(`Invalid URL: ${params.url}`);
			}
			if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
				return safeError(`Unsupported protocol "${parsedUrl.protocol}". Only http: and https: are allowed.`);
			}

			// 2. Discover all referenced placeholders and verify host allowlists before resolving
			const headerValues = params.headers ? Object.values(params.headers) : [];
			const referencedNames = extractPlaceholderNames([params.url, params.body, ...headerValues]);

			for (const name of referencedNames) {
				const entry = store.get(name);
				if (!entry) {
					return safeError(
						`Secret "${name}" is not loaded (or expired). Ask the user to run \`/secret ${name}\`.`,
					);
				}
				if (!isHostAllowed(parsedUrl.hostname, entry.allowedHosts)) {
					return safeError(
						`Secret "${name}" is restricted to host(s) [${entry.allowedHosts?.join(", ")}] and cannot be sent to "${parsedUrl.hostname}".`,
					);
				}
			}

			// 3. Resolve placeholders
			const resolver = (name: string) => store.get(name)?.value ?? null;
			let resolvedUrl: string;
			const resolvedHeaders: Record<string, string> = {};
			let resolvedBody: string | undefined;
			const usedSecrets = new Set<string>();

			try {
				const u = resolvePlaceholders(params.url, resolver);
				resolvedUrl = u.resolved;
				u.used.forEach((n) => usedSecrets.add(n));

				const finalUrl = new URL(resolvedUrl);
				if (finalUrl.hostname !== parsedUrl.hostname) {
					return safeError("Placeholders may not change the target hostname.");
				}

				if (params.headers) {
					for (const [k, v] of Object.entries(params.headers)) {
						const r = resolvePlaceholders(v, resolver);
						resolvedHeaders[k] = r.resolved;
						r.used.forEach((n) => usedSecrets.add(n));
					}
				}
				if (params.body !== undefined) {
					const b = resolvePlaceholders(params.body, resolver);
					resolvedBody = b.resolved;
					b.used.forEach((n) => usedSecrets.add(n));
				}
			} catch (err) {
				return safeError(err instanceof Error ? err.message : String(err));
			}

			for (const name of usedSecrets) {
				store.recordUse(name);
			}

			// 4. Execute fetch with redirect: "manual" so secrets never follow redirects to another origin
			const timeoutMs = Math.min(params.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS, 120_000);
			const controller = new AbortController();
			const onAbort = () => controller.abort();
			signal?.addEventListener("abort", onAbort, { once: true });
			const timer = setTimeout(() => controller.abort(), timeoutMs);

			try {
				const method = (params.method ?? "GET").toUpperCase();
				const res = await fetch(resolvedUrl, {
					method,
					headers: resolvedHeaders,
					body: method === "GET" || method === "HEAD" ? undefined : resolvedBody,
					redirect: "manual",
					signal: controller.signal,
				});

				const rawBody = await res.text();
				const valuesToRedact = store.allValues();
				const safeBody = truncateBytes(redactText(rawBody, valuesToRedact));

				const respHeaders: string[] = [];
				res.headers.forEach((v, k) => {
					respHeaders.push(`${k}: ${redactText(v, valuesToRedact)}`);
				});

				const summary = [
					`HTTP ${res.status} ${res.statusText} (${method} ${parsedUrl.origin}${parsedUrl.pathname})`,
					usedSecrets.size > 0 ? `Secrets used: ${Array.from(usedSecrets).sort().join(", ")}` : undefined,
					"",
					respHeaders.join("\n"),
					"",
					safeBody,
				]
					.filter((line) => line !== undefined)
					.join("\n");

				return {
					content: [{ type: "text", text: summary }],
					details: {
						status: res.status,
						usedSecrets: Array.from(usedSecrets).sort(),
					},
				};
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				return safeError(`secret_fetch failed: ${msg}`);
			} finally {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
			}
		},
	});

	// ── secret_exec tool ───────────────────────────────────────────────────────
	pi.registerTool({
		name: "secret_exec",
		label: "secret_exec",
		description:
			"Run a shell command with named `/secret` values injected as environment variables (never printed in the command string). Always asks the user to confirm the exact command and secret names before running, and redacts raw/encoded secret values from stdout and stderr. Prefer `secret_fetch` for HTTP APIs.",
		parameters: Type.Object({
			command: Type.String({
				description:
					"Shell command to execute. Reference injected secrets via `$SECRET_NAME` environment variables.",
			}),
			secrets: Type.Array(Type.String(), {
				description: "Names of `/secret` entries to inject into the child process environment.",
				minItems: 1,
			}),
			reason: Type.String({
				description: "Short human-readable explanation shown to the user in the confirmation prompt.",
			}),
			cwd: Type.Optional(
				Type.String({
					description: "Working directory (defaults to current session cwd).",
				}),
			),
			timeoutMs: Type.Optional(
				Type.Number({
					description: `Command timeout in milliseconds (default ${DEFAULT_EXEC_TIMEOUT_MS}, max 300000).`,
					minimum: 1000,
					maximum: 300000,
				}),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const allSecretValues = store.allValues();
			const safeError = (msg: string) => ({
				content: [{ type: "text" as const, text: redactText(msg, allSecretValues) }],
				isError: true,
				details: {},
			});

			// 1. Validate requested secret names exist
			const normalizedNames: string[] = [];
			const secretEnv: Record<string, string> = {};
			const missing: string[] = [];

			for (const rawName of params.secrets) {
				let name: string;
				try {
					name = normalizeSecretName(rawName);
				} catch (err) {
					return safeError(err instanceof Error ? err.message : String(err));
				}
				const entry = store.get(name);
				if (!entry) {
					missing.push(name);
				} else {
					normalizedNames.push(name);
					secretEnv[name] = entry.value;
				}
			}

			if (missing.length > 0) {
				return safeError(
					`Missing secret(s): ${missing.join(", ")}. Ask the user to supply them via \`/secret <NAME>\`.`,
				);
			}

			// 2. Require explicit interactive confirmation before giving a child process raw env access
			if (!ctx.hasUI) {
				return safeError(
					"secret_exec requires an interactive TUI session to confirm before exposing secrets to a child process.",
				);
			}

			const confirmMessage = [
				`Secrets to inject into env: ${normalizedNames.join(", ")}`,
				"",
				`$ ${params.command}`,
				"",
				`Reason: ${params.reason}`,
			].join("\n");

			const approved = await ctx.ui.confirm("Confirm secret_exec", confirmMessage);
			if (!approved) {
				return safeError("User declined secret_exec.");
			}

			for (const name of normalizedNames) {
				store.recordUse(name);
			}

			// 3. Execute command and scrub all active secret values from stdout & stderr
			const timeoutMs = Math.min(params.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS, 300_000);
			const result = await runCommandWithSecrets({
				command: params.command,
				cwd: params.cwd ?? ctx.cwd,
				secretEnv,
				timeoutMs,
				signal,
			});

			const valuesToRedact = store.allValues();
			const safeStdout = truncateBytes(redactText(result.stdout, valuesToRedact));
			const safeStderr = truncateBytes(redactText(result.stderr, valuesToRedact));

			const parts: string[] = [
				`exit code: ${result.exitCode}${result.timedOut ? " (timed out)" : ""}`,
				`secrets injected: ${normalizedNames.join(", ")}`,
			];
			if (safeStdout.trim().length > 0) {
				parts.push("", "--- stdout ---", safeStdout);
			}
			if (safeStderr.trim().length > 0) {
				parts.push("", "--- stderr ---", safeStderr);
			}

			return {
				content: [{ type: "text", text: parts.join("\n") }],
				isError: result.exitCode !== 0 || result.timedOut,
				details: {
					exitCode: result.exitCode,
					timedOut: result.timedOut,
					secrets: normalizedNames,
				},
			};
		},
	});
}
