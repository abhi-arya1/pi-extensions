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

/**
 * Background Commands (`background-bash.ts`)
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
const WIDGET_KEY = "background-bash-hint";
const BG_SENTINEL_PREFIX = "__PI_BG_DETACHED__:";
const PREVIEW_MAX_CHARS = 2400;
const MAX_READ_BYTES = 64 * 1024;

const BashParamsSchema = Type.Object({
	command: Type.String({ description: "Bash command to execute" }),
	timeout: Type.Optional(
		Type.Number({ description: "Timeout in seconds (optional, no default timeout)" }),
	),
	background: Type.Optional(
		Type.Boolean({
			description:
				"If true, start the command detached in the background immediately and return its command ID (cmd-N), PID, and log path so you can continue working and inspect it later with cmd_zoom / cmd_list / cmd_kill.",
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
}

function tempDir(): string {
	const dir = path.join(os.homedir(), "Temp", "pi-cmds");
	mkdirSync(dir, { recursive: true });
	return dir;
}

function formatDuration(ms: number): string {
	const secs = Math.max(0, Math.round(ms / 100) / 10);
	if (secs < 60) return `${secs.toFixed(1)}s`;
	const mins = Math.floor(secs / 60);
	const rem = Math.round(secs % 60);
	return `${mins}m${rem}s`;
}

function formatBytes(n: number): string {
	if (n < 1024) return `${n}B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
	return `${(n / (1024 * 1024)).toFixed(1)}MB`;
}

function singleLine(text: string, max = 72): string {
	const clean = text.replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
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
		const c = ctx ?? latestCtx;
		if (!c?.hasUI) return;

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
						if (!settled) {
							settled = true;
							cleanupForeground();
							jobs.delete(id);
							reject(err);
						} else {
							updateUi();
						}
					});

					child.once("close", (code, sig) => {
						job.status = "exited";
						job.exitedAt = Date.now();
						job.exitCode = code;
						job.signal = sig;
						logStream.end();

						if (detached) {
							showDoneBanner(job);
							updateUi();
							if (latestCtx?.hasUI) {
								const statusStr =
									sig ? `signal ${sig}` : `exit ${code ?? 0}`;
								const dur = formatDuration(job.exitedAt - job.startedAt);
								const prefix = !sig && (code ?? 0) === 0 ? "✓" : "✗";
								latestCtx.ui.notify(
									`${prefix} ${job.id} finished (${statusStr}, ${dur}): ${singleLine(job.command, 48)}`,
									!sig && (code ?? 0) === 0 ? "info" : "warning",
								);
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

	function startDetachedCommand(command: string, cwd: string): BgJob {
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
			updateUi();
		});

		child.once("close", (code, sig) => {
			job.status = "exited";
			job.exitedAt = Date.now();
			job.exitCode = code;
			job.signal = sig;
			logStream.end();
			showDoneBanner(job);
			updateUi();
			if (latestCtx?.hasUI) {
				const statusStr = sig ? `signal ${sig}` : `exit ${code ?? 0}`;
				const dur = formatDuration(job.exitedAt - job.startedAt);
				const prefix = !sig && (code ?? 0) === 0 ? "✓" : "✗";
				latestCtx.ui.notify(
					`${prefix} ${job.id} finished (${statusStr}, ${dur}): ${singleLine(job.command, 48)}`,
					!sig && (code ?? 0) === 0 ? "info" : "warning",
				);
			}
		});

		return job;
	}

	// Override built-in `bash` tool, keeping Pi's built-in renderer and schema (+ optional `background` flag)
	const baseBash = createBashToolDefinition(process.cwd(), {
		operations: createBackgroundableOps(),
	});

	pi.registerTool({
		name: "bash",
		label: baseBash.label,
		description: `${baseBash.description} Pass background=true to start a long-running command detached immediately and inspect it later with cmd_zoom / cmd_list / cmd_kill.`,
		promptSnippet: baseBash.promptSnippet,
		promptGuidelines: [
			...(baseBash.promptGuidelines ?? []),
			"For long-running commands you don't want to block on (builds, test suites, dev servers, watches), pass `background: true` to `bash`. Commands can also be detached mid-run by the user (Alt+B / Ctrl+Enter). Use `cmd_zoom` to inspect progress/output, `cmd_list` to list running/finished commands, or `cmd_kill` to stop one.",
		],
		parameters: BashParamsSchema,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			latestCtx = ctx;
			if (params.background) {
				const job = startDetachedCommand(params.command, ctx.cwd);
				const text = [
					`[Started in background as ${job.id} (pid ${job.pid})]`,
					`Command: ${job.command}`,
					`Log: ${job.logPath}`,
					`Use cmd_zoom(id="${job.id}") to check status/output, or cmd_kill(id="${job.id}") to stop it.`,
				].join("\n");
				return {
					content: [{ type: "text", text }],
					details: {
						backgrounded: true,
						jobId: job.id,
						pid: job.pid,
						logPath: job.logPath,
					},
				};
			}
			try {
				return await baseBash.execute(
					toolCallId,
					{ command: params.command, timeout: params.timeout },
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
						const elapsed = formatDuration(Date.now() - job.startedAt);
						const header = [
							`[Running in background as ${job.id} (pid ${job.pid}) after ${elapsed}]`,
							`Command: ${job.command}`,
							`Log: ${job.logPath} (${formatBytes(job.bytesWritten)} so far)`,
							`Use cmd_zoom(id="${job.id}") to check status/output later, or cmd_kill(id="${job.id}") to stop it.`,
						].join("\n");
						const body =
							preview.totalBytes > 0
								? `\n\n--- Output so far ---\n${preview.text}`
								: "";
						return {
							content: [{ type: "text", text: `${header}${body}` }],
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

	// OptChat-style zoom tool for inspecting background commands
	pi.registerTool({
		name: "cmd_zoom",
		label: "cmd_zoom",
		description:
			"Inspect a background bash command (status, exit code, elapsed time, and log output). Supports tailing the latest bytes, reading from a byte offset, or searching with grep — like OptChat zoom() for running commands.",
		parameters: Type.Object({
			id: Type.String({ description: "Command ID, e.g. cmd-1" }),
			tailBytes: Type.Optional(
				Type.Number({
					description: "Read the last N bytes of the log (default 16384, max 65536). Ignored if offset or grep is set.",
				}),
			),
			offset: Type.Optional(
				Type.Number({
					description: "Start reading the log from this byte offset (for paging forward through output).",
				}),
			),
			limit: Type.Optional(
				Type.Number({
					description: "Max bytes to read (default 16384, max 65536).",
				}),
			),
			grep: Type.Optional(
				Type.String({
					description: "Case-insensitive substring filter over the last 512KB of the log.",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			latestCtx = ctx;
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
		},
	});

	pi.registerTool({
		name: "cmd_list",
		label: "cmd_list",
		description: "List all background bash commands (running and exited) with their IDs, PIDs, status, runtime, and log sizes.",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			latestCtx = ctx;
			const list = allBgJobs();
			if (list.length === 0) {
				return {
					content: [{ type: "text", text: "No background commands." }],
					details: { total: 0, running: 0, exited: 0 },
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
				details: { total: list.length, running, exited: list.length - running },
			};
		},
	});

	pi.registerTool({
		name: "cmd_kill",
		label: "cmd_kill",
		description: "Terminate a running background command (sends SIGTERM, or SIGKILL if force=true).",
		parameters: Type.Object({
			id: Type.String({ description: "Command ID, e.g. cmd-1" }),
			force: Type.Optional(Type.Boolean({ description: "Send SIGKILL instead of SIGTERM" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			latestCtx = ctx;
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
					details: { id: job.id, pid: job.pid, alreadyExited: true, exitCode: job.exitCode },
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
				details: { id: job.id, pid: job.pid, signal: sig, ok },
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

	pi.on("session_start", (_event, ctx) => {
		latestCtx = ctx;
		bindAltB(ctx);
		updateUi(ctx);
	});

	pi.on("session_shutdown", () => {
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
