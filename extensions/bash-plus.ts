import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, createWriteStream, existsSync, mkdirSync, openSync, readSync, statSync, type WriteStream } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	createBashToolDefinition,
	type BashOperations,
	type ExtensionAPI,
	type ExtensionContext,
	getShellConfig,
	SHELL_COMMAND_ENV_VAR,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { matchesKey } from "@earendil-works/pi-tui";
import {
	AUTONOMY_EVENTS,
	emitOrDeliverWake,
	type ActiveWorkItem,
	type QueryActivePayload,
	type WakeSignal,
} from "../lib/autonomy-signals.ts";
import { formatBytes as sharedFormatBytes, oneLine as sharedOneLine } from "../lib/format.ts";
import { formatDurationSeconds } from "../lib/time.ts";

/**
 * Bash Plus (`bash-plus.ts`)
 *
 * Overrides Pi's built-in `bash` tool (and `!` / `!!` user bash) so any running
 * shell command can be cleanly detached into the background with `Alt+B`
 * (or started directly in the background with `background: true`) instead of
 * being killed.
 *
 * - Press `Alt+B` while a `bash` command is running (or `Ctrl+Enter` via
 *   `interrupt-send.ts` to background + interrupt & send):
 *   - Detaches the process group so it keeps running in the background.
 *   - Streams all stdout/stderr to `~/Temp/pi-cmds/cmd-<n>-<ts>.log`.
 *   - Immediately resolves the tool call with the command id, pid, log path,
 *     and output captured so far — unblocking the agent turn.
 * - OptChat-style `cmd_zoom` tool (plus `cmd_list` / `cmd_kill`) lets the model
 *   inspect status, tail/page/search any command's live log, or stop it later.
 * - `/cmds` command gives a quick interactive overview (`tail`, `kill`, `clear`).
 * - Shows a compact `N command(s)` badge inline on the footer path row and
 *   notifies when a background command exits.
 */

const STATUS_KEY = "running-commands";
const WIDGET_KEY = "bash-plus-hint";
const BG_SENTINEL_PREFIX = "__PI_BG_DETACHED__:";
const PREVIEW_MAX_CHARS = 2400;
const WAKE_TAIL_BYTES = 2048;
const MAX_READ_BYTES = 64 * 1024;
const DEFAULT_WAIT_TIMEOUT_SEC = 180;
const MAX_WAIT_TIMEOUT_SEC = 600;

const DEFAULT_BASH_TIMEOUT_SEC = 120;

export function defaultBashTimeout(value = process.env.PI_BASH_TIMEOUT_SECONDS): number {
	const seconds = Number(value);
	return Number.isFinite(seconds) && seconds > 0 && seconds <= 2147483 ? seconds : DEFAULT_BASH_TIMEOUT_SEC;
}

const BashParamsSchema = Type.Object({
	command: Type.String({ description: "Bash command to execute" }),
	timeout: Type.Optional(
		Type.Number({ description: "Timeout in seconds (optional; defaults to PI_BASH_TIMEOUT_SECONDS or 120s for foreground commands)" }),
	),
	background: Type.Optional(
		Type.Boolean({
			description:
				"If true, start the command detached in the background immediately and return its command ID (cmd-N), PID, and log path. By default Pi automatically wakes you when it exits (wakeOnExit=true).",
		}),
	),
	wakeOnExit: Type.Optional(
		Type.Boolean({
			description:
				"When background=true (or detached via Alt+B), automatically wake the agent when this command exits (default: true). Set false for long-lived servers/daemons you never expect to exit.",
		}),
	),
});

interface BgJob {
	id: string;
	command: string;
	cwd: string;
	pid: number;
	logPath: string;
	startedAt: number;
	detachedAt?: number;
	exitedAt?: number;
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	status: "running" | "exited";
	bytesWritten: number;
	child: ChildProcess;
	logStream: WriteStream;
	/** Called to detach this job if it's currently foregrounded. */
	detachForeground?: () => void;
	/** True while still attached to the foreground tool call. */
	foreground: boolean;
	/** If true, emit an autonomy:wake signal when this job exits in the background. */
	wakeOnExit: boolean;
	/** Pending waiters (cmd_wait) notified synchronously on exit. */
	exitListeners: Set<() => void>;
}

function tempDir(): string {
	const dir = path.join(os.homedir(), "Temp", "pi-cmds");
	mkdirSync(dir, { recursive: true });
	return dir;
}

function formatDuration(ms: number): string {
	return formatDurationSeconds(ms);
}

function formatBytes(n: number): string {
	return sharedFormatBytes(n);
}

function singleLine(text: string, max = 72): string {
	return sharedOneLine(text, max);
}

function killGroup(pid: number, sig: NodeJS.Signals = "SIGTERM"): boolean {
	try {
		process.kill(-pid, sig);
		return true;
	} catch {
		try {
			process.kill(pid, sig);
			return true;
		} catch {
			return false;
		}
	}
}

function readLogSlice(
	logPath: string,
	opts: { tailBytes?: number; offset?: number; limit?: number; grep?: string },
): { text: string; totalBytes: number; startByte: number; endByte: number } {
	if (!existsSync(logPath)) {
		return { text: "(log file not found)", totalBytes: 0, startByte: 0, endByte: 0 };
	}
	const size = statSync(logPath).size;
	if (size === 0) {
		return { text: "(no output yet)", totalBytes: 0, startByte: 0, endByte: 0 };
	}

	const limit = Math.min(Math.max(1, opts.limit ?? 16384), MAX_READ_BYTES);
	let start = 0;
	let length = 0;

	if (opts.grep) {
		// Read last up to 512KB to search quickly without blowing memory
		const searchWindow = Math.min(size, 512 * 1024);
		const windowStart = size - searchWindow;
		const buf = Buffer.allocUnsafe(searchWindow);
		const fd = openSync(logPath, "r");
		try {
			readSync(fd, buf, 0, searchWindow, windowStart);
		} finally {
			closeSync(fd);
		}
		const content = buf.toString("utf8");
		const needle = opts.grep.toLowerCase();
		const lines = content.split("\n");
		const matched: string[] = [];
		let accLen = 0;
		for (let i = 0; i < lines.length; i++) {
			if (lines[i]!.toLowerCase().includes(needle)) {
				const entry = `${i + 1}: ${lines[i]}`;
				if (accLen + entry.length + 1 > limit) break;
				matched.push(entry);
				accLen += entry.length + 1;
			}
		}
		return {
			text: matched.length > 0 ? matched.join("\n") : `(no lines matching "${opts.grep}" in last ${formatBytes(searchWindow)})`,
			totalBytes: size,
			startByte: windowStart,
			endByte: size,
		};
	}

	if (opts.offset !== undefined) {
		start = Math.max(0, Math.min(opts.offset, size));
		length = Math.min(limit, size - start);
	} else {
		const tail = Math.min(Math.max(1, opts.tailBytes ?? limit), MAX_READ_BYTES);
		start = Math.max(0, size - tail);
		length = size - start;
	}

	if (length <= 0) {
		return { text: "(at EOF)", totalBytes: size, startByte: start, endByte: start };
	}

	const buf = Buffer.allocUnsafe(length);
	const fd = openSync(logPath, "r");
	try {
		readSync(fd, buf, 0, length, start);
	} finally {
		closeSync(fd);
	}

	return {
		text: buf.toString("utf8"),
		totalBytes: size,
		startByte: start,
		endByte: start + length,
	};
}

export default function backgroundBashExtension(pi: ExtensionAPI) {
	let nextId = 1;
	const jobs = new Map<string, BgJob>();
	const foregroundStack: BgJob[] = [];
	let latestCtx: ExtensionContext | undefined;
	let disposed = false;

	function runningBgJobs(): BgJob[] {
		return [...jobs.values()].filter((j) => !j.foreground && j.status === "running");
	}

	function allBgJobs(): BgJob[] {
		return [...jobs.values()].filter((j) => !j.foreground);
	}

	let lastDoneBanner: { text: string; ok: boolean; expiresAt: number } | undefined;
	let doneBannerTimer: NodeJS.Timeout | undefined;

	function showDoneBanner(job: BgJob): void {
		const ok = !job.signal && (job.exitCode ?? 0) === 0;
		const dur = formatDuration((job.exitedAt ?? Date.now()) - job.startedAt);
		const icon = ok ? "✓" : "✗";
		const outcome = job.signal ? job.signal : ok ? dur : `exit ${job.exitCode} · ${dur}`;
		lastDoneBanner = {
			text: `${icon} ${job.id} done (${outcome})`,
			ok,
			expiresAt: Date.now() + 4500,
		};
		if (doneBannerTimer) clearTimeout(doneBannerTimer);
		doneBannerTimer = setTimeout(() => {
			doneBannerTimer = undefined;
			if (lastDoneBanner && Date.now() >= lastDoneBanner.expiresAt) {
				lastDoneBanner = undefined;
				updateUi();
			}
		}, 4600);
		doneBannerTimer.unref?.();
	}

	function updateUi(ctx?: ExtensionContext): void {
		if (disposed) return;
		const c = ctx ?? latestCtx;
		if (!c) return;
		try {
			if (!c.hasUI) return;

			if (lastDoneBanner && Date.now() >= lastDoneBanner.expiresAt) {
				lastDoneBanner = undefined;
			}

			const running = runningBgJobs();
			const parts: string[] = [];
			if (running.length > 0) {
				const label = running.length === 1 ? "1 command" : `${running.length} commands`;
				parts.push(c.ui.theme.fg("accent", label));
			}
			if (lastDoneBanner) {
				parts.push(c.ui.theme.fg(lastDoneBanner.ok ? "success" : "error", lastDoneBanner.text));
			}
			if (parts.length > 0) {
				c.ui.setStatus(STATUS_KEY, parts.join(c.ui.theme.fg("dim", " · ")));
			} else {
				c.ui.setStatus(STATUS_KEY, undefined);
			}

			// Show a subtle hint while a foreground bash command is running
			const fg = foregroundStack[foregroundStack.length - 1];
			if (fg) {
				const elapsed = formatDuration(Date.now() - fg.startedAt);
				c.ui.setWidget(
					WIDGET_KEY,
					[c.ui.theme.fg("dim", ` ↳ Alt+B to run in background (${elapsed})`)],
					{ placement: "aboveEditor" },
				);
			} else {
				c.ui.setWidget(WIDGET_KEY, undefined);
			}
		} catch {
			// Context became stale after session replacement or reload
			if (!ctx || c === latestCtx) latestCtx = undefined;
		}
	}

	function notifyJobFinished(job: BgJob, code: number | null, sig: NodeJS.Signals | null): void {
		if (disposed || !latestCtx) return;
		try {
			if (!latestCtx.hasUI) return;
			const statusStr = sig ? `signal ${sig}` : `exit ${code ?? 0}`;
			const dur = formatDuration((job.exitedAt ?? Date.now()) - job.startedAt);
			const prefix = !sig && (code ?? 0) === 0 ? "✓" : "✗";
			latestCtx.ui.notify(
				`${prefix} ${job.id} finished (${statusStr}, ${dur}): ${singleLine(job.command, 48)}`,
				!sig && (code ?? 0) === 0 ? "info" : "warning",
			);
		} catch {
			// Context became stale after session replacement or reload
			latestCtx = undefined;
		}
	}

	// Refresh elapsed timer in the foreground hint while a command is running
	let fgTimer: NodeJS.Timeout | undefined;
	function syncFgTimer(): void {
		if (foregroundStack.length > 0 && !fgTimer) {
			fgTimer = setInterval(() => {
				if (foregroundStack.length === 0) {
					clearInterval(fgTimer);
					fgTimer = undefined;
					return;
				}
				updateUi();
			}, 1000);
			fgTimer.unref?.();
		} else if (foregroundStack.length === 0 && fgTimer) {
			clearInterval(fgTimer);
			fgTimer = undefined;
		}
	}

	function createBackgroundableOps(): BashOperations {
		return {
			exec(command, cwd, { onData, signal, timeout, env }) {
				return new Promise((resolve, reject) => {
					if (signal?.aborted) {
						reject(new Error("aborted"));
						return;
					}

					const shellConfig = getShellConfig();
					const transport = shellConfig.commandTransport ?? "argv";
					const baseEnv = env ?? process.env;
					const id = `cmd-${nextId++}`;
					const logPath = path.join(tempDir(), `${id}-${Date.now()}.log`);
					const logStream = createWriteStream(logPath, { flags: "a" });

					const child = spawn(
						shellConfig.shell,
						transport === "argv" ? [...shellConfig.args, command] : shellConfig.args,
						{
							cwd,
							env: transport === "env" ? { ...baseEnv, [SHELL_COMMAND_ENV_VAR]: command } : baseEnv,
							detached: true,
							stdio: [transport === "stdin" ? "pipe" : "ignore", "pipe", "pipe"],
						},
					);
					if (transport === "stdin" && child.stdin) {
						child.stdin.end(command);
					}

					if (!child.pid) {
						logStream.end();
						reject(new Error("Failed to spawn shell process"));
						return;
					}

					const job: BgJob = {
						id,
						command,
						cwd,
						pid: child.pid,
						logPath,
						startedAt: Date.now(),
						exitCode: null,
						signal: null,
						status: "running",
						bytesWritten: 0,
						child,
						logStream,
						foreground: true,
						wakeOnExit: true,
						exitListeners: new Set(),
					};

					jobs.set(id, job);
					foregroundStack.push(job);
					syncFgTimer();
					updateUi();

					let settled = false;
					let detached = false;
					let timedOut = false;
					let timeoutHandle: NodeJS.Timeout | undefined;

					const cleanupForeground = () => {
						job.foreground = false;
						job.detachForeground = undefined;
						const idx = foregroundStack.indexOf(job);
						if (idx !== -1) foregroundStack.splice(idx, 1);
						if (timeoutHandle) {
							clearTimeout(timeoutHandle);
							timeoutHandle = undefined;
						}
						if (signal) {
							signal.removeEventListener("abort", onAbort);
						}
						syncFgTimer();
						updateUi();
					};

					const onChunk = (chunk: Buffer) => {
						job.bytesWritten += chunk.length;
						logStream.write(chunk);
						if (!detached) {
							onData(chunk);
						}
					};

					child.stdout?.on("data", onChunk);
					child.stderr?.on("data", onChunk);

					const onAbort = () => {
						if (detached || settled) return;
						if (child.pid) killGroup(child.pid, "SIGTERM");
						setTimeout(() => {
							if (job.status === "running" && child.pid) {
								killGroup(child.pid, "SIGKILL");
							}
						}, 3000).unref?.();
					};

					if (signal) {
						if (signal.aborted) onAbort();
						else signal.addEventListener("abort", onAbort, { once: true });
					}

					if (timeout !== undefined && timeout > 0) {
						timeoutHandle = setTimeout(() => {
							if (detached || settled) return;
							timedOut = true;
							if (child.pid) killGroup(child.pid, "SIGTERM");
						}, timeout * 1000);
					}

					job.detachForeground = () => {
						if (detached || settled) return;
						detached = true;
						settled = true;
						job.detachedAt = Date.now();
						// Don't hold Pi open if the user exits later
						child.unref();
						cleanupForeground();
						reject(new Error(`${BG_SENTINEL_PREFIX}${job.id}`));
					};

					child.once("error", (err) => {
						job.status = "exited";
						job.exitedAt = Date.now();
						logStream.end();
						notifyExitListeners(job);
						if (!settled) {
							settled = true;
							cleanupForeground();
							jobs.delete(id);
							reject(err);
						} else {
							updateUi();
							emitJobWake(job);
						}
					});

					child.once("close", (code, sig) => {
						job.status = "exited";
						job.exitedAt = Date.now();
						job.exitCode = code;
						job.signal = sig;
						logStream.end();
						notifyExitListeners(job);

						if (detached) {
							if (!disposed) {
								showDoneBanner(job);
								updateUi();
								notifyJobFinished(job, code, sig);
								emitJobWake(job);
							}
							return;
						}

						if (!settled) {
							settled = true;
							cleanupForeground();
							// Foreground-only completed jobs don't need to clutter /bg
							jobs.delete(id);
							if (signal?.aborted) {
								reject(new Error("aborted"));
							} else if (timedOut) {
								reject(new Error(`timeout:${timeout}`));
							} else {
								resolve({ exitCode: code });
							}
						}
					});
				});
			},
		};
	}

	function notifyExitListeners(job: BgJob): void {
		for (const fn of job.exitListeners) {
			try {
				fn();
			} catch {
				// ignore listener errors
			}
		}
		job.exitListeners.clear();
	}

	function emitJobWake(job: BgJob): void {
		if (disposed || !job.wakeOnExit) return;
		const statusStr = job.signal ? `signal ${job.signal}` : `code ${job.exitCode ?? 0}`;
		const dur = formatDuration((job.exitedAt ?? Date.now()) - job.startedAt);
		const summary = `${job.id} exited (${statusStr}, ${dur})`;
		const slice = readLogSlice(job.logPath, { tailBytes: WAKE_TAIL_BYTES });
		const bodyLines = [
			`Command: ${job.command}`,
			`Cwd: ${job.cwd}`,
			`Status: ${statusStr} | Duration: ${dur} | Output: ${formatBytes(job.bytesWritten)}`,
			`Log: ${job.logPath}`,
		];
		if (slice.totalBytes > 0) {
			bodyLines.push("", "--- Tail ---", slice.text.trimEnd());
		}
		const wake: WakeSignal = {
			source: "cmd",
			id: job.id,
			summary,
			body: bodyLines.join("\n"),
			meta: {
				id: job.id,
				pid: job.pid,
				exitCode: job.exitCode,
				signal: job.signal,
				logPath: job.logPath,
			},
		};
		emitOrDeliverWake(pi, wake, latestCtx);
	}

	function startDetachedCommand(command: string, cwd: string, wakeOnExit = true): BgJob {
		const shellConfig = getShellConfig();
		const transport = shellConfig.commandTransport ?? "argv";
		const id = `cmd-${nextId++}`;
		const logPath = path.join(tempDir(), `${id}-${Date.now()}.log`);
		const logStream = createWriteStream(logPath, { flags: "a" });

		const child = spawn(
			shellConfig.shell,
			transport === "argv" ? [...shellConfig.args, command] : shellConfig.args,
			{
				cwd,
				env: transport === "env" ? { ...process.env, [SHELL_COMMAND_ENV_VAR]: command } : process.env,
				detached: true,
				stdio: [transport === "stdin" ? "pipe" : "ignore", "pipe", "pipe"],
			},
		);
		if (transport === "stdin" && child.stdin) {
			child.stdin.end(command);
		}

		if (!child.pid) {
			logStream.end();
			throw new Error("Failed to spawn shell process");
		}

		const now = Date.now();
		const job: BgJob = {
			id,
			command,
			cwd,
			pid: child.pid,
			logPath,
			startedAt: now,
			detachedAt: now,
			exitCode: null,
			signal: null,
			status: "running",
			bytesWritten: 0,
			child,
			logStream,
			foreground: false,
			wakeOnExit,
			exitListeners: new Set(),
		};

		jobs.set(id, job);
		child.unref();
		updateUi();

		const handleChunk = (chunk: Buffer) => {
			job.bytesWritten += chunk.length;
			logStream.write(chunk);
		};
		child.stdout?.on("data", handleChunk);
		child.stderr?.on("data", handleChunk);

		child.once("error", () => {
			job.status = "exited";
			job.exitedAt = Date.now();
			logStream.end();
			notifyExitListeners(job);
			updateUi();
			emitJobWake(job);
		});

		child.once("close", (code, sig) => {
			job.status = "exited";
			job.exitedAt = Date.now();
			job.exitCode = code;
			job.signal = sig;
			logStream.end();
			notifyExitListeners(job);
			if (disposed) return;
			showDoneBanner(job);
			updateUi();
			notifyJobFinished(job, code, sig);
			emitJobWake(job);
		});

		return job;
	}

	// Override built-in `bash` tool, keeping Pi's built-in structured outputSchema, renderer, and schema (+ optional `background` flag)
	const baseBash = createBashToolDefinition(process.cwd(), {
		operations: createBackgroundableOps(),
	});

	const BashOutputSchema = Type.Object({
		output: Type.String({ description: "Combined stdout and stderr, possibly truncated (or background status message)" }),
		truncated: Type.Boolean(),
		full_output_path: Type.Optional(Type.String({ description: "Full output, when truncated" })),
		full_output_error: Type.Optional(Type.String({ description: "Why the full output could not be saved, when truncated and saving failed" })),
		exit_code: Type.Optional(Type.Number({ description: "Process exit code (omitted while running in background)" })),
		wall_time_seconds: Type.Number(),
		backgrounded: Type.Optional(Type.Boolean({ description: "True when started in or detached to background" })),
		job_id: Type.Optional(Type.String({ description: "Background job id (e.g. cmd-1) when backgrounded" })),
		pid: Type.Optional(Type.Number({ description: "Process PID when backgrounded" })),
		log_path: Type.Optional(Type.String({ description: "Log file path when backgrounded" })),
		wake_on_exit: Type.Optional(Type.Boolean({ description: "Whether Pi will auto-wake when the background job exits" })),
	});

	pi.registerTool({
		name: "bash",
		label: baseBash.label,
		description: `${baseBash.description} Pass background=true to start a long-running command detached immediately; by default Pi automatically wakes you on exit (wakeOnExit=true). Inspect or control with cmd(action="list"|"zoom"|"wait"|"kill").`,
		promptSnippet: baseBash.promptSnippet,
		promptGuidelines: [
			...(baseBash.promptGuidelines ?? []),
			"For long-running commands you don't want to block on (builds, deploys, test suites), pass `background: true` to `bash`. By default `wakeOnExit` is `true`, so Pi will automatically wake you when the command exits — no need to poll or sleep. Set `wakeOnExit: false` for daemons/dev servers that run indefinitely. Use `cmd({ action: 'wait', ids: [...] })` only when you have no parallel work and need the exit result before the next step in the same turn. Use `cmd` (`list` | `zoom` | `kill`) to inspect or stop jobs.",
		],
		parameters: BashParamsSchema,
		outputSchema: BashOutputSchema,
		...(baseBash.renderCall ? { renderCall: baseBash.renderCall } : {}),
		...(baseBash.renderResult ? { renderResult: baseBash.renderResult } : {}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			latestCtx = ctx;
			if (params.background) {
				const wakeOnExit = params.wakeOnExit ?? true;
				const job = startDetachedCommand(params.command, ctx.cwd, wakeOnExit);
				const wakeNote = wakeOnExit
					? "Auto-wake on exit is enabled (Pi will wake you when it finishes; no polling needed)."
					: "Auto-wake on exit is disabled (wakeOnExit=false).";
				const text = [
					`[Started in background as ${job.id} (pid ${job.pid})]`,
					`Command: ${job.command}`,
					`Log: ${job.logPath}`,
					wakeNote,
					`Use cmd(action="zoom", id="${job.id}") to inspect output, cmd(action="wait", ids=["${job.id}"]) to block until exit, or cmd(action="kill", id="${job.id}") to stop it.`,
				].join("\n");
				return {
					content: [{ type: "text", text }],
					structuredContent: {
						output: text,
						truncated: false,
						wall_time_seconds: 0,
						backgrounded: true,
						job_id: job.id,
						pid: job.pid,
						log_path: job.logPath,
						wake_on_exit: wakeOnExit,
					},
					details: {
						backgrounded: true,
						jobId: job.id,
						pid: job.pid,
						logPath: job.logPath,
						wakeOnExit,
					},
				};
			}
			try {
				const timeout = params.timeout ?? defaultBashTimeout();
				return await baseBash.execute(
					toolCallId,
					{ command: params.command, timeout },
					signal,
					onUpdate,
					ctx,
				);
			} catch (err) {
				if (err instanceof Error && err.message.startsWith(BG_SENTINEL_PREFIX)) {
					const id = err.message.slice(BG_SENTINEL_PREFIX.length);
					const job = jobs.get(id);
					if (job) {
						const preview = readLogSlice(job.logPath, { tailBytes: PREVIEW_MAX_CHARS });
						const elapsedMs = Date.now() - job.startedAt;
						const elapsed = formatDuration(elapsedMs);
						const header = [
							`[Running in background as ${job.id} (pid ${job.pid}) after ${elapsed}]`,
							`Command: ${job.command}`,
							`Log: ${job.logPath} (${formatBytes(job.bytesWritten)} so far)`,
							`Use cmd(action="zoom", id="${job.id}") to check status/output later, or cmd(action="kill", id="${job.id}") to stop it.`,
						].join("\n");
						const body =
							preview.totalBytes > 0
								? `\n\n--- Output so far ---\n${preview.text}`
								: "";
						const fullText = `${header}${body}`;
						return {
							content: [{ type: "text", text: fullText }],
							structuredContent: {
								output: fullText,
								truncated: preview.totalBytes > PREVIEW_MAX_CHARS,
								wall_time_seconds: Math.round(elapsedMs / 100) / 10,
								backgrounded: true,
								job_id: job.id,
								pid: job.pid,
								log_path: job.logPath,
								wake_on_exit: job.wakeOnExit,
							},
							details: {
								backgrounded: true,
								jobId: job.id,
								pid: job.pid,
								logPath: job.logPath,
							},
						};
					}
				}
				throw err;
			}
		},
	});

	// Also allow `!` / `!!` user bash commands to be backgrounded with Alt+B
	pi.on("user_bash", (_event, ctx) => {
		latestCtx = ctx;
		return { operations: createBackgroundableOps() };
	});

	// Unified background command inspection & control tool (replaces cmd_zoom/wait/list/kill)
	pi.registerTool({
		name: "cmd",
		label: "cmd",
		exposure: "codemode",
		description:
			"Inspect and control background bash commands: action='list' lists all commands; action='zoom' reads/greps a command's log by id; action='wait' blocks until one or more ids exit (mode='any'|'all'); action='kill' sends SIGTERM (or SIGKILL with force=true) to a running id.",
		parameters: Type.Object({
			action: Type.Union(
				[
					Type.Literal("list"),
					Type.Literal("zoom"),
					Type.Literal("wait"),
					Type.Literal("kill"),
				],
				{
					description: "Action: 'list', 'zoom', 'wait', or 'kill'.",
				},
			),
			id: Type.Optional(Type.String({ description: "[zoom|kill] Command ID, e.g. cmd-1." })),
			ids: Type.Optional(
				Type.Array(Type.String({ description: "Command ID, e.g. cmd-1" }), {
					minItems: 1,
					description: "[wait] Background command IDs to wait on (also accepts single `id`).",
				}),
			),
			tailBytes: Type.Optional(
				Type.Number({
					description: "[zoom|wait] Read the last N bytes of the log (default 16384 for zoom / 4096 for wait, max 65536).",
				}),
			),
			offset: Type.Optional(
				Type.Number({
					description: "[zoom] Start reading the log from this byte offset (for paging forward).",
				}),
			),
			limit: Type.Optional(
				Type.Number({
					description: "[zoom] Max bytes to read (default 16384, max 65536).",
				}),
			),
			grep: Type.Optional(
				Type.String({
					description: "[zoom] Case-insensitive substring filter over the last 512KB of the log.",
				}),
			),
			mode: Type.Optional(
				Type.Union([Type.Literal("any"), Type.Literal("all")], {
					description: "[wait] Wait for 'all' commands (default) or the first ('any') to exit.",
				}),
			),
			timeoutSec: Type.Optional(
				Type.Number({
					description: `[wait] Max seconds to wait (default ${DEFAULT_WAIT_TIMEOUT_SEC}, max ${MAX_WAIT_TIMEOUT_SEC}).`,
				}),
			),
			force: Type.Optional(
				Type.Boolean({ description: "[kill] Send SIGKILL instead of SIGTERM." }),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			latestCtx = ctx;

			if (params.action === "list") {
				const list = allBgJobs();
				if (list.length === 0) {
					return {
						content: [{ type: "text", text: "No background commands." }],
						details: { action: "list", total: 0, running: 0, exited: 0 },
					};
				}
				const lines = list.map((j) => {
					const dur = formatDuration((j.exitedAt ?? Date.now()) - j.startedAt);
					const st =
						j.status === "running"
							? `running ${dur}`
							: `exited(${j.signal ?? j.exitCode ?? 0}) ${dur}`;
					return `${j.id} | pid ${j.pid} | ${st} | ${formatBytes(j.bytesWritten)} | ${singleLine(j.command, 60)} | ${j.logPath}`;
				});
				const running = list.filter((j) => j.status === "running").length;
				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: { action: "list", total: list.length, running, exited: list.length - running },
				};
			}

			if (params.action === "zoom") {
				if (!params.id) {
					return {
						content: [{ type: "text", text: "action='zoom' requires `id` (e.g. 'cmd-1')." }],
						details: undefined,
						isError: true,
					};
				}
				const job = jobs.get(params.id);
				if (!job) {
					const known = allBgJobs().map((j) => j.id).join(", ") || "none";
					return {
						content: [{ type: "text", text: `Unknown command "${params.id}". Known commands: ${known}` }],
						details: undefined,
						isError: true,
					};
				}

				const endTs = job.exitedAt ?? Date.now();
				const elapsed = formatDuration(endTs - job.startedAt);
				const stateStr =
					job.status === "running"
						? `running (${elapsed})`
						: `exited (${job.signal ? `signal ${job.signal}` : `code ${job.exitCode ?? 0}`}, ${elapsed})`;

				const slice = readLogSlice(job.logPath, {
					tailBytes: params.tailBytes,
					offset: params.offset,
					limit: params.limit,
					grep: params.grep,
				});

				const rangeInfo = `bytes ${slice.startByte}-${slice.endByte} of ${slice.totalBytes} (${formatBytes(slice.totalBytes)})`;
				const nextHint =
					slice.endByte < slice.totalBytes
						? ` | more available at offset=${slice.endByte}`
						: "";

				const text = [
					`${job.id} | pid ${job.pid} | ${stateStr}`,
					`Command: ${job.command}`,
					`Cwd: ${job.cwd}`,
					`Log: ${job.logPath} [${rangeInfo}${nextHint}]`,
					"",
					slice.text,
				].join("\n");

				return {
					content: [{ type: "text", text }],
					details: {
						action: "zoom",
						id: job.id,
						pid: job.pid,
						status: job.status,
						exitCode: job.exitCode,
						signal: job.signal,
						elapsed,
						command: job.command,
						logPath: job.logPath,
						startByte: slice.startByte,
						endByte: slice.endByte,
						totalBytes: slice.totalBytes,
						grep: params.grep,
					},
				};
			}

			if (params.action === "wait") {
				const ids = params.ids?.length ? params.ids : params.id ? [params.id] : [];
				if (ids.length === 0) {
					return {
						content: [{ type: "text", text: "action='wait' requires `ids` (or `id`)." }],
						details: undefined,
						isError: true,
					};
				}
				const mode = params.mode ?? "all";
				const timeoutSec = Math.max(
					1,
					Math.min(params.timeoutSec ?? DEFAULT_WAIT_TIMEOUT_SEC, MAX_WAIT_TIMEOUT_SEC),
				);
				const tailBytes = Math.max(
					256,
					Math.min(params.tailBytes ?? WAKE_TAIL_BYTES, MAX_READ_BYTES),
				);

				const targetJobs: BgJob[] = [];
				const missing: string[] = [];
				for (const id of ids) {
					const job = jobs.get(id);
					if (job) targetJobs.push(job);
					else missing.push(id);
				}
				if (missing.length > 0) {
					const known = allBgJobs().map((j) => j.id).join(", ") || "none";
					return {
						content: [
							{
								type: "text",
								text: `Unknown command(s): ${missing.join(", ")}. Known commands: ${known}`,
							},
						],
						details: undefined,
						isError: true,
					};
				}

				const isSatisfied = () =>
					mode === "any"
						? targetJobs.some((j) => j.status === "exited")
						: targetJobs.every((j) => j.status === "exited");

				let timedOut = false;
				let aborted = false;

				if (!isSatisfied()) {
					await new Promise<void>((resolve) => {
						const cleanups: Array<() => void> = [];
						const finish = () => {
							for (const fn of cleanups) fn();
							resolve();
						};

						const check = () => {
							if (isSatisfied()) finish();
						};

						for (const job of targetJobs) {
							if (job.status === "running") {
								job.exitListeners.add(check);
								cleanups.push(() => job.exitListeners.delete(check));
							}
						}

						const timer = setTimeout(() => {
							timedOut = true;
							finish();
						}, timeoutSec * 1000);
						cleanups.push(() => clearTimeout(timer));

						if (signal) {
							const onAbort = () => {
								aborted = true;
								finish();
							};
							if (signal.aborted) {
								onAbort();
								return;
							}
							signal.addEventListener("abort", onAbort, { once: true });
							cleanups.push(() => signal.removeEventListener("abort", onAbort));
						}
					});
				}

				const header = aborted
					? "[cmd wait aborted]"
					: timedOut
						? `[cmd wait timed out after ${timeoutSec}s — commands still running]`
						: `[cmd wait satisfied (${mode})]`;

				const sections = targetJobs.map((job) => {
					const dur = formatDuration((job.exitedAt ?? Date.now()) - job.startedAt);
					const st =
						job.status === "running"
							? `running (${dur})`
							: `exited (${job.signal ? `signal ${job.signal}` : `code ${job.exitCode ?? 0}`}, ${dur})`;
					const slice = readLogSlice(job.logPath, { tailBytes });
					const tailBlock =
						slice.totalBytes > 0 ? `\n--- Tail (${slice.endByte - slice.startByte}B / ${slice.totalBytes}B) ---\n${slice.text.trimEnd()}` : "";
					return `${job.id} | pid ${job.pid} | ${st}\nCommand: ${job.command}\nLog: ${job.logPath}${tailBlock}`;
				});

				return {
					content: [{ type: "text", text: `${header}\n\n${sections.join("\n\n")}` }],
					details: {
						action: "wait",
						mode,
						timedOut,
						aborted,
						jobs: targetJobs.map((j) => ({
							id: j.id,
							status: j.status,
							exitCode: j.exitCode,
							signal: j.signal,
						})),
					},
				};
			}

			// action === "kill"
			if (!params.id) {
				return {
					content: [{ type: "text", text: "action='kill' requires `id` (e.g. 'cmd-1')." }],
					details: undefined,
					isError: true,
				};
			}
			const job = jobs.get(params.id);
			if (!job) {
				return {
					content: [{ type: "text", text: `Unknown command "${params.id}".` }],
					details: undefined,
					isError: true,
				};
			}
			if (job.status !== "running") {
				return {
					content: [{ type: "text", text: `${job.id} already exited (code ${job.exitCode ?? 0}).` }],
					details: { action: "kill", id: job.id, pid: job.pid, alreadyExited: true, exitCode: job.exitCode },
				};
			}
			const sig: NodeJS.Signals = params.force ? "SIGKILL" : "SIGTERM";
			const ok = killGroup(job.pid, sig);
			return {
				content: [
					{
						type: "text",
						text: ok
							? `Sent ${sig} to ${job.id} (pid ${job.pid}).`
							: `Could not signal ${job.id} (pid ${job.pid}) — process may have already exited.`,
					},
				],
				details: { action: "kill", id: job.id, pid: job.pid, signal: sig, ok },
			};
		},
	});

	// Alt+B: detach the currently running foreground bash command.
	// Handled via onTerminalInput instead of registerShortcut to avoid conflicting
	// with Pi's built-in `tui.editor.cursorWordLeft` (`alt+b`) when idle.
	let unsubInput: (() => void) | undefined;
	function bindAltB(ctx: ExtensionContext): void {
		unsubInput?.();
		unsubInput = undefined;
		if (!ctx.hasUI) return;
		unsubInput = ctx.ui.onTerminalInput((data) => {
			if (!matchesKey(data, "alt+b")) return undefined;
			const fg = foregroundStack[foregroundStack.length - 1];
			if (!fg?.detachForeground) return undefined;
			latestCtx = ctx;
			fg.detachForeground();
			ctx.ui.notify(
				`Running in background: ${fg.id} (pid ${fg.pid}) → ${fg.logPath}`,
				"info",
			);
			return { consume: true };
		});
	}

	// /cmds command for interactive inspection & cleanup
	pi.registerCommand("cmds", {
		description: "List or manage background commands: /cmds [tail <id> | kill <id> | clear]",
		handler: async (args, ctx) => {
			latestCtx = ctx;
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = parts[0]?.toLowerCase();

			if (sub === "kill" && parts[1]) {
				const job = jobs.get(parts[1]);
				if (!job) {
					ctx.ui.notify(`Unknown command: ${parts[1]}`, "warning");
					return;
				}
				if (job.status !== "running") {
					ctx.ui.notify(`${job.id} already exited`, "info");
					return;
				}
				killGroup(job.pid, "SIGTERM");
				ctx.ui.notify(`Sent SIGTERM to ${job.id} (pid ${job.pid})`, "info");
				return;
			}

			if (sub === "clear") {
				let cleared = 0;
				for (const [id, job] of jobs) {
					if (!job.foreground && job.status === "exited") {
						jobs.delete(id);
						cleared++;
					}
				}
				updateUi(ctx);
				ctx.ui.notify(`Cleared ${cleared} finished command(s)`, "info");
				return;
			}

			if (sub === "tail" && parts[1]) {
				const job = jobs.get(parts[1]);
				if (!job) {
					ctx.ui.notify(`Unknown command: ${parts[1]}`, "warning");
					return;
				}
				const slice = readLogSlice(job.logPath, { tailBytes: 2000 });
				ctx.ui.notify(`${job.id} (${job.status}):\n${slice.text}`, "info");
				return;
			}

			const list = allBgJobs();
			if (list.length === 0) {
				ctx.ui.notify("No background commands. Press Alt+B while a command is running to detach it.", "info");
				return;
			}
			const summary = list
				.map((j) => {
					const dur = formatDuration((j.exitedAt ?? Date.now()) - j.startedAt);
					const st = j.status === "running" ? `running ${dur}` : `exit ${j.exitCode ?? j.signal ?? 0} (${dur})`;
					return `${j.id} [${st}, ${formatBytes(j.bytesWritten)}] ${singleLine(j.command, 44)}`;
				})
				.join("\n");
			ctx.ui.notify(summary, "info");
		},
	});

	// Allow other extensions (e.g. interrupt-send) to background any running
	// foreground bash command before aborting the agent run.
	pi.events.on("bg-bash:detach-all", (payload: unknown) => {
		const detached: Array<{ id: string; pid: number; logPath: string; command: string }> = [];
		// Detach from top of stack down so every active foreground bash survives abort
		while (foregroundStack.length > 0) {
			const fg = foregroundStack[foregroundStack.length - 1]!;
			if (!fg.detachForeground) break;
			fg.detachForeground();
			detached.push({
				id: fg.id,
				pid: fg.pid,
				logPath: fg.logPath,
				command: fg.command,
			});
		}
		if (
			payload &&
			typeof payload === "object" &&
			"onDetached" in payload &&
			typeof (payload as { onDetached?: unknown }).onDetached === "function"
		) {
			(payload as { onDetached: (jobs: typeof detached) => void }).onDetached(detached);
		}
	});

	// Report active background jobs to the autonomy arbiter
	pi.events.on(AUTONOMY_EVENTS.QUERY_ACTIVE, (payload: unknown) => {
		if (!payload || typeof payload !== "object" || !("report" in payload)) return;
		const report = (payload as QueryActivePayload).report;
		if (typeof report !== "function") return;
		const items: ActiveWorkItem[] = allBgJobs()
			.filter((j) => j.status === "running")
			.map((j) => ({
				source: "cmd",
				id: j.id,
				label: singleLine(j.command, 48),
				willWake: j.wakeOnExit,
			}));
		if (items.length > 0) report(items);
	});

	pi.on("session_start", (_event, ctx) => {
		disposed = false;
		latestCtx = ctx;
		bindAltB(ctx);
		updateUi(ctx);
	});

	pi.on("session_shutdown", () => {
		disposed = true;
		latestCtx = undefined;
		unsubInput?.();
		unsubInput = undefined;
		if (fgTimer) {
			clearInterval(fgTimer);
			fgTimer = undefined;
		}
		if (doneBannerTimer) {
			clearTimeout(doneBannerTimer);
			doneBannerTimer = undefined;
		}
		lastDoneBanner = undefined;
	});
}
