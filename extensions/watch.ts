import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getShellConfig, SHELL_COMMAND_ENV_VAR } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	AUTONOMY_EVENTS,
	type ActiveWorkItem,
	type QueryActivePayload,
	type WakeSignal,
} from "../lib/autonomy-signals.ts";

/**
 * Zero-Token Watch Loop (`watch.ts`)
 *
 * Polls external state machines (CI checks, PR status, deploys, remote jobs)
 * entirely inside Node with 0 LLM tokens while output is unchanged.
 *
 * Wakes the agent via the shared autonomy signal bus (`autonomy:wake`) only
 * when a watch condition fires:
 *   - `change`:    normalized output hash differs from the baseline/previous tick
 *   - `exit_zero`: command exits with code 0
 *   - `regex`:     output matches `matchRegex`
 *
 * Built-in safeguards:
 *   - Default normalization strips volatile timestamps/durations (e.g. `1m23s`,
 *     `42s ago`, ISO timestamps) so `gh pr checks` doesn't churn on elapsed timers.
 *   - Per-watch wake cooldown (`minWakeIntervalSec`) prevents wake storms.
 *   - Exponential backoff on consecutive non-zero command failures (in `change`/`regex`
 *     mode) to handle transient network/API errors without hammering rate limits.
 *   - Hard `maxDurationSec` auto-expires watches cleanly and notifies the agent.
 */

const STATUS_KEY = "active-watches";
const DEFAULT_INTERVAL_SEC = 45;
const MIN_INTERVAL_SEC = 5;
const MAX_INTERVAL_SEC = 3600;
const DEFAULT_MAX_DURATION_SEC = 1800; // 30 min
const MAX_ALLOWED_DURATION_SEC = 14400; // 4 hours
const DEFAULT_MIN_WAKE_INTERVAL_SEC = 20;
const MAX_OUTPUT_BYTES = 16 * 1024;
const TICK_TIMEOUT_MS = 30_000;
const MAX_CONSECUTIVE_ERRORS = 5;

type WakeOnMode = "change" | "exit_zero" | "regex";

interface WatchEntry {
	id: string;
	label: string;
	command: string;
	cwd: string;
	wakeOn: WakeOnMode;
	matchRegex?: RegExp;
	matchRegexRaw?: string;
	intervalSec: number;
	maxDurationSec: number;
	minWakeIntervalSec: number;
	oneShot: boolean;
	normalizeVolatile: boolean;
	startedAt: number;
	expiresAt: number;
	ticks: number;
	wakes: number;
	lastWakeAt: number;
	lastHash?: string;
	lastOutput?: string;
	lastExitCode?: number | null;
	consecutiveErrors: number;
	status: "running" | "stopped" | "expired" | "completed";
	timer?: NodeJS.Timeout;
	inFlight: boolean;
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

function singleLine(text: string, maxLen = 48): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > maxLen ? `${flat.slice(0, maxLen - 1)}…` : flat;
}

/**
 * Strip common volatile tokens (ISO timestamps, relative ages, elapsed timers)
 * so hash-based `change` watches don't wake on every tick of `gh pr checks` or `kubectl get`.
 */
function normalizeOutput(raw: string, stripVolatile: boolean): string {
	let out = raw.replace(/\r\n/g, "\n").trim();
	if (!stripVolatile) return out;
	out = out
		// ISO-8601 timestamps: 2026-12-03T05:42:11Z or with offset/ms
		.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, "<TS>")
		// Clock times HH:MM:SS
		.replace(/\b\d{2}:\d{2}:\d{2}\b/g, "<TIME>")
		// Relative ages: "12s ago", "3m ago", "2 hours ago"
		.replace(/\b\d+\s*(?:ms|s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)\s+ago\b/gi, "<AGE>")
		// Compact elapsed timers: "1h2m3s", "2m14s", "42s" (standalone or after =/:)
		.replace(/(^|[\s\t(|[=:])\d+h\d+m(?:\d+s)?(?=$|[\s\t)|\].,;])/g, "$1<DUR>")
		.replace(/(^|[\s\t(|[=:])\d+m\d+s(?=$|[\s\t)|\].,;])/g, "$1<DUR>")
		.replace(/(^|[\s\t(|[=:])\d+(?:\.\d+)?s(?=$|[\s\t)|\].,;])/g, "$1<DUR>");
	return out;
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function runShellCommand(
	command: string,
	cwd: string,
	timeoutMs: number,
): Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean }> {
	return new Promise((resolve) => {
		const shellConfig = getShellConfig();
		const transport = shellConfig.commandTransport ?? "argv";
		const child = spawn(
			shellConfig.shell,
			transport === "argv" ? [...shellConfig.args, command] : shellConfig.args,
			{
				cwd,
				env: transport === "env" ? { ...process.env, [SHELL_COMMAND_ENV_VAR]: command } : process.env,
				stdio: [transport === "stdin" ? "pipe" : "ignore", "pipe", "pipe"],
			},
		);
		if (transport === "stdin" && child.stdin) {
			child.stdin.end(command);
		}

		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let settled = false;

		const finish = (exitCode: number | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ stdout, stderr, exitCode, timedOut });
		};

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
			}, 2000).unref?.();
		}, timeoutMs);

		child.stdout?.on("data", (chunk: Buffer) => {
			if (stdout.length < MAX_OUTPUT_BYTES) {
				stdout += chunk.toString("utf8").slice(0, MAX_OUTPUT_BYTES - stdout.length);
			}
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderr.length < MAX_OUTPUT_BYTES) {
				stderr += chunk.toString("utf8").slice(0, MAX_OUTPUT_BYTES - stderr.length);
			}
		});
		child.once("error", (err) => {
			stderr = stderr ? `${stderr}\n${err.message}` : err.message;
			finish(-1);
		});
		child.once("close", (code) => {
			finish(code);
		});
	});
}

export default function (pi: ExtensionAPI) {
	const watches = new Map<string, WatchEntry>();
	let nextId = 1;
	let latestCtx: ExtensionContext | undefined;

	function activeWatches(): WatchEntry[] {
		return [...watches.values()].filter((w) => w.status === "running");
	}

	function updateUi(ctx?: ExtensionContext): void {
		const target = ctx ?? latestCtx;
		if (!target?.hasUI) return;
		const running = activeWatches();
		if (running.length === 0) {
			target.ui.setStatus(STATUS_KEY, undefined);
		} else {
			const label =
				running.length === 1
					? `${target.ui.theme.fg("accent", "◉")} ${target.ui.theme.fg("muted", singleLine(running[0]!.label, 24))}`
					: `${target.ui.theme.fg("accent", "◉")} ${target.ui.theme.fg("muted", `${running.length} watches`)}`;
			target.ui.setStatus(STATUS_KEY, label);
		}
	}

	function stopWatch(entry: WatchEntry, status: WatchEntry["status"] = "stopped"): void {
		if (entry.timer) {
			clearTimeout(entry.timer);
			entry.timer = undefined;
		}
		entry.status = status;
		updateUi();
	}

	function emitWake(entry: WatchEntry, reason: string, output: string, exitCode: number | null): void {
		const elapsed = formatDuration(Date.now() - entry.startedAt);
		const summary = `${entry.id} (${entry.label}): ${reason}`;
		const truncated =
			output.length > 3000 ? `${output.slice(0, 3000)}\n… [truncated]` : output;
		const body = [
			`Watch: ${entry.id} (${entry.label})`,
			`Command: ${entry.command}`,
			`Trigger: ${reason} | Tick #${entry.ticks} | Elapsed: ${elapsed} | Exit: ${exitCode ?? "null"}`,
			`Status: ${entry.status === "running" ? "still watching" : entry.status}`,
			"",
			"--- Output ---",
			truncated || "(empty)",
		].join("\n");

		const wake: WakeSignal = {
			source: "watch",
			id: entry.id,
			summary,
			body,
			meta: {
				id: entry.id,
				label: entry.label,
				reason,
				exitCode,
				ticks: entry.ticks,
				status: entry.status,
			},
		};
		pi.events.emit(AUTONOMY_EVENTS.WAKE, wake);
	}

	function scheduleNextTick(entry: WatchEntry, delayMs?: number): void {
		if (entry.status !== "running") return;
		const now = Date.now();
		if (now >= entry.expiresAt) {
			stopWatch(entry, "expired");
			emitWake(
				entry,
				`expired after ${formatDuration(entry.maxDurationSec * 1000)}`,
				entry.lastOutput ?? "(no output captured)",
				entry.lastExitCode ?? null,
			);
			return;
		}
		const baseMs = delayMs ?? entry.intervalSec * 1000;
		const remainingMs = Math.max(250, entry.expiresAt - now);
		entry.timer = setTimeout(() => {
			void runTick(entry);
		}, Math.min(baseMs, remainingMs));
		entry.timer.unref?.();
	}

	async function runTick(entry: WatchEntry): Promise<void> {
		if (entry.status !== "running" || entry.inFlight) return;
		entry.inFlight = true;
		entry.ticks++;

		try {
			const result = await runShellCommand(entry.command, entry.cwd, TICK_TIMEOUT_MS);
			if (entry.status !== "running") return;

			const combined = [result.stdout.trimEnd(), result.stderr.trimEnd()]
				.filter(Boolean)
				.join("\n");
			entry.lastOutput = combined;
			entry.lastExitCode = result.exitCode;

			// Handle transient command failures in change/regex modes with backoff
			if (entry.wakeOn !== "exit_zero" && (result.timedOut || (result.exitCode ?? 0) !== 0)) {
				entry.consecutiveErrors++;
				if (entry.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
					stopWatch(entry, "stopped");
					emitWake(
						entry,
						`stopped after ${entry.consecutiveErrors} consecutive command errors (exit ${result.exitCode ?? "timeout"})`,
						combined,
						result.exitCode,
					);
					return;
				}
				const backoffMultiplier = Math.min(4, 2 ** (entry.consecutiveErrors - 1));
				scheduleNextTick(entry, entry.intervalSec * 1000 * backoffMultiplier);
				return;
			}
			entry.consecutiveErrors = 0;

			const normalized = normalizeOutput(combined, entry.normalizeVolatile);
			const hash = sha256(normalized);
			const prevHash = entry.lastHash;
			entry.lastHash = hash;

			let triggeredReason: string | undefined;

			if (entry.wakeOn === "exit_zero") {
				if (!result.timedOut && result.exitCode === 0) {
					triggeredReason = "command exited 0";
				}
			} else if (entry.wakeOn === "regex") {
				if (entry.matchRegex && entry.matchRegex.test(combined)) {
					triggeredReason = `output matched /${entry.matchRegexRaw}/`;
				}
			} else {
				// wakeOn === "change": tick 1 sets baseline; subsequent hash changes wake
				if (prevHash !== undefined && hash !== prevHash) {
					triggeredReason = "output changed";
				}
			}

			if (triggeredReason) {
				const now = Date.now();
				const sinceLastWake = (now - entry.lastWakeAt) / 1000;
				const canWake = entry.wakes === 0 || sinceLastWake >= entry.minWakeIntervalSec;

				if (canWake) {
					entry.wakes++;
					entry.lastWakeAt = now;
					if (entry.oneShot) {
						stopWatch(entry, "completed");
					}
					emitWake(entry, triggeredReason, combined, result.exitCode);
					if (entry.oneShot) return;
				}
			}

			scheduleNextTick(entry);
		} finally {
			entry.inFlight = false;
		}
	}

	pi.registerTool({
		name: "watch_start",
		label: "watch_start",
		description:
			"Start a zero-token background watch that runs a shell command on an interval inside Node and only wakes you when a condition triggers (output change, exit code 0, or regex match). Use this for CI checks, PR status, deploys, or remote jobs instead of sleep loops or asking the user to poll.",
		promptGuidelines: [
			"For external async state (GitHub Actions / `gh pr checks`, remote deploys, Devin jobs, pods becoming ready), call `watch_start` instead of running `sleep` loops or asking the user if you should keep polling. Pi polls with 0 tokens and automatically wakes you on state transitions.",
			"Use `wakeOn: 'change'` (with volatile timestamp stripping on by default) for status tables, `wakeOn: 'exit_zero'` for readiness checks, or `wakeOn: 'regex'` for specific state transitions.",
		],
		parameters: Type.Object({
			command: Type.String({
				description: "Shell command to poll (e.g. `gh pr checks 42 --json name,state,conclusion`).",
			}),
			label: Type.Optional(
				Type.String({
					description: "Short human-readable label for status bar and wake messages.",
				}),
			),
			wakeOn: Type.Optional(
				Type.Union(
					[Type.Literal("change"), Type.Literal("exit_zero"), Type.Literal("regex")],
					{
						description:
							"Condition that wakes the agent: 'change' (default, normalized output hash changes), 'exit_zero' (exit code 0), or 'regex' (matches matchRegex).",
					},
				),
			),
			matchRegex: Type.Optional(
				Type.String({
					description: "JavaScript regex pattern (required when wakeOn='regex').",
				}),
			),
			intervalSec: Type.Optional(
				Type.Number({
					description: `Poll interval in seconds (default ${DEFAULT_INTERVAL_SEC}, min ${MIN_INTERVAL_SEC}, max ${MAX_INTERVAL_SEC}).`,
				}),
			),
			maxDurationSec: Type.Optional(
				Type.Number({
					description: `Auto-expire after N seconds (default ${DEFAULT_MAX_DURATION_SEC}, max ${MAX_ALLOWED_DURATION_SEC}).`,
				}),
			),
			oneShot: Type.Optional(
				Type.Boolean({
					description:
						"Stop the watch automatically after the first wake (default: true for exit_zero/regex, false for change).",
				}),
			),
			normalizeVolatile: Type.Optional(
				Type.Boolean({
					description:
						"Strip timestamps/elapsed timers before hashing in 'change' mode (default: true).",
				}),
			),
			minWakeIntervalSec: Type.Optional(
				Type.Number({
					description: `Minimum seconds between wakes for multi-shot watches (default ${DEFAULT_MIN_WAKE_INTERVAL_SEC}).`,
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			latestCtx = ctx;
			const wakeOn: WakeOnMode = params.wakeOn ?? "change";
			let matchRegex: RegExp | undefined;
			if (wakeOn === "regex") {
				if (!params.matchRegex) {
					return {
						content: [{ type: "text", text: "matchRegex is required when wakeOn='regex'." }],
						details: undefined,
						isError: true,
					};
				}
				try {
					matchRegex = new RegExp(params.matchRegex, "m");
				} catch (err) {
					return {
						content: [
							{
								type: "text",
								text: `Invalid matchRegex "${params.matchRegex}": ${err instanceof Error ? err.message : String(err)}`,
							},
						],
						details: undefined,
						isError: true,
					};
				}
			}

			const intervalSec = Math.max(
				MIN_INTERVAL_SEC,
				Math.min(params.intervalSec ?? DEFAULT_INTERVAL_SEC, MAX_INTERVAL_SEC),
			);
			const maxDurationSec = Math.max(
				intervalSec,
				Math.min(params.maxDurationSec ?? DEFAULT_MAX_DURATION_SEC, MAX_ALLOWED_DURATION_SEC),
			);
			const oneShot = params.oneShot ?? (wakeOn !== "change");
			const normalizeVolatile = params.normalizeVolatile ?? true;
			const minWakeIntervalSec = Math.max(
				5,
				params.minWakeIntervalSec ?? DEFAULT_MIN_WAKE_INTERVAL_SEC,
			);

			const id = `watch-${nextId++}`;
			const now = Date.now();
			const entry: WatchEntry = {
				id,
				label: params.label?.trim() || singleLine(params.command, 36),
				command: params.command,
				cwd: ctx.cwd,
				wakeOn,
				matchRegex,
				matchRegexRaw: params.matchRegex,
				intervalSec,
				maxDurationSec,
				minWakeIntervalSec,
				oneShot,
				normalizeVolatile,
				startedAt: now,
				expiresAt: now + maxDurationSec * 1000,
				ticks: 0,
				wakes: 0,
				lastWakeAt: 0,
				consecutiveErrors: 0,
				status: "running",
				inFlight: false,
			};

			watches.set(id, entry);
			updateUi(ctx);

			// Run initial baseline tick immediately so the model sees current state right away
			const baseline = await runShellCommand(entry.command, entry.cwd, TICK_TIMEOUT_MS);
			const combined = [baseline.stdout.trimEnd(), baseline.stderr.trimEnd()]
				.filter(Boolean)
				.join("\n");
			entry.ticks = 1;
			entry.lastOutput = combined;
			entry.lastExitCode = baseline.exitCode;
			entry.lastHash = sha256(normalizeOutput(combined, entry.normalizeVolatile));

			// Check if condition is already satisfied on tick 1
			let alreadySatisfied: string | undefined;
			if (wakeOn === "exit_zero" && !baseline.timedOut && baseline.exitCode === 0) {
				alreadySatisfied = "command already exited 0 on initial check";
			} else if (wakeOn === "regex" && matchRegex && matchRegex.test(combined)) {
				alreadySatisfied = `output already matched /${params.matchRegex}/ on initial check`;
			}

			if (alreadySatisfied && entry.oneShot) {
				stopWatch(entry, "completed");
				const text = [
					`[${entry.id} satisfied immediately — ${alreadySatisfied}]`,
					`Command: ${entry.command}`,
					"",
					combined.slice(0, 2400) || "(empty)",
				].join("\n");
				return {
					content: [{ type: "text", text }],
					details: { id, status: "completed", immediate: true },
				};
			}

			scheduleNextTick(entry);

			const preview = combined.length > 1200 ? `${combined.slice(0, 1200)}\n…` : combined;
			const text = [
				`[Started ${entry.id}: ${entry.label}]`,
				`Command: ${entry.command}`,
				`Mode: wakeOn=${wakeOn}${params.matchRegex ? ` (/${params.matchRegex}/)` : ""} | interval=${intervalSec}s | maxDuration=${formatDuration(maxDurationSec * 1000)} | oneShot=${oneShot}`,
				`Pi will poll with 0 tokens and automatically wake you when triggered. You may safely finish this turn without polling.`,
				preview ? `\n--- Baseline (exit ${baseline.exitCode ?? "timeout"}) ---\n${preview}` : "",
			]
				.filter(Boolean)
				.join("\n");

			return {
				content: [{ type: "text", text }],
				details: {
					id,
					label: entry.label,
					wakeOn,
					intervalSec,
					maxDurationSec,
					oneShot,
				},
			};
		},
	});

	pi.registerTool({
		name: "watch_list",
		label: "watch_list",
		description: "List all active and completed watches with their status, tick counts, and next expiry.",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			latestCtx = ctx;
			const all = [...watches.values()];
			if (all.length === 0) {
				return {
					content: [{ type: "text", text: "No watches." }],
					details: { total: 0, running: 0 },
				};
			}
			const lines = all.map((w) => {
				const age = formatDuration(Date.now() - w.startedAt);
				const rem =
					w.status === "running"
						? `, expires in ${formatDuration(Math.max(0, w.expiresAt - Date.now()))}`
						: "";
				return `${w.id} | ${w.status} (${age}${rem}) | ${w.wakeOn} every ${w.intervalSec}s | ticks=${w.ticks} wakes=${w.wakes} | ${w.label}`;
			});
			const running = all.filter((w) => w.status === "running").length;
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { total: all.length, running },
			};
		},
	});

	pi.registerTool({
		name: "watch_stop",
		label: "watch_stop",
		description: "Stop a running watch by ID, or pass id='all' to stop all running watches.",
		parameters: Type.Object({
			id: Type.String({ description: "Watch ID (e.g. watch-1) or 'all'." }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			latestCtx = ctx;
			if (params.id === "all") {
				const running = activeWatches();
				for (const w of running) stopWatch(w, "stopped");
				return {
					content: [{ type: "text", text: `Stopped ${running.length} watch(es).` }],
					details: { stopped: running.length },
				};
			}
			const entry = watches.get(params.id);
			if (!entry) {
				const known = [...watches.keys()].join(", ") || "none";
				return {
					content: [{ type: "text", text: `Unknown watch "${params.id}". Known: ${known}` }],
					details: undefined,
					isError: true,
				};
			}
			if (entry.status !== "running") {
				return {
					content: [{ type: "text", text: `${entry.id} is already ${entry.status}.` }],
					details: { id: entry.id, alreadyStopped: true },
				};
			}
			stopWatch(entry, "stopped");
			return {
				content: [{ type: "text", text: `Stopped ${entry.id} (${entry.label}).` }],
				details: { id: entry.id, stopped: true },
			};
		},
	});

	pi.registerCommand("watch", {
		description: "List or stop active watches (/watch, /watch stop <id|all>, /watch clear)",
		handler: async (args, ctx) => {
			latestCtx = ctx;
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = parts[0];

			if (sub === "stop") {
				const target = parts[1];
				if (!target || target === "all") {
					const running = activeWatches();
					for (const w of running) stopWatch(w, "stopped");
					ctx.ui.notify(`Stopped ${running.length} watch(es).`, "info");
					return;
				}
				const entry = watches.get(target);
				if (!entry) {
					ctx.ui.notify(`Unknown watch: ${target}`, "warning");
					return;
				}
				stopWatch(entry, "stopped");
				ctx.ui.notify(`Stopped ${entry.id} (${entry.label})`, "info");
				return;
			}

			if (sub === "clear") {
				let cleared = 0;
				for (const [id, w] of watches) {
					if (w.status !== "running") {
						watches.delete(id);
						cleared++;
					}
				}
				updateUi(ctx);
				ctx.ui.notify(`Cleared ${cleared} finished watch(es).`, "info");
				return;
			}

			const all = [...watches.values()];
			if (all.length === 0) {
				ctx.ui.notify("No active watches.", "info");
				return;
			}
			const summary = all
				.map((w) => {
					const age = formatDuration(Date.now() - w.startedAt);
					return `${w.id} [${w.status}, ${w.wakeOn}/${w.intervalSec}s, ${age}, ticks=${w.ticks}] ${w.label}`;
				})
				.join("\n");
			ctx.ui.notify(summary, "info");
		},
	});

	// Report active watches to the autonomy arbiter
	pi.events.on(AUTONOMY_EVENTS.QUERY_ACTIVE, (payload: unknown) => {
		if (!payload || typeof payload !== "object" || !("report" in payload)) return;
		const report = (payload as QueryActivePayload).report;
		if (typeof report !== "function") return;
		const items: ActiveWorkItem[] = activeWatches().map((w) => ({
			source: "watch",
			id: w.id,
			label: w.label,
			willWake: true,
		}));
		if (items.length > 0) report(items);
	});

	pi.on("session_start", (_event, ctx) => {
		latestCtx = ctx;
		updateUi(ctx);
	});

	pi.on("session_shutdown", () => {
		for (const w of watches.values()) {
			if (w.timer) {
				clearTimeout(w.timer);
				w.timer = undefined;
			}
		}
	});
}
