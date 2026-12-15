/**
 * TLA+ Model Checking Extension (`tla.ts`)
 *
 * Wraps `everystate` (fast native TLA+ model checker, no Java) with:
 *   - `tla_check`: model-check a `.tla` spec (plus optional broken-mutation `.cfg`s
 *     in a single verification matrix) and render clean state-diffed traces.
 *   - `tla_conform`: check a JSONL execution trace from real code against a `.tla` spec.
 *
 * Designed to pair with `compact-ui.ts`: concise single-line summary when PASS,
 * crisp per-variable / per-function-key state diffs when an invariant fails or
 * mutations are checked.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import type { ExtensionAPI, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { Container, Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	formatCheckReport,
	formatDiffChanges,
	formatDuration,
	formatNumber,
	parseEverystateOutput,
	type ParsedCheckRun,
} from "../lib/tla-diff.ts";

class TlaLines implements Component {
	private lines: string[];
	constructor(lines: string[]) {
		this.lines = lines;
	}
	invalidate(): void {}
	render(width: number): string[] {
		const w = Math.max(1, width);
		return this.lines.map((l) => truncateToWidth(l, w, "…"));
	}
}

interface ExecResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	durationMs: number;
	timedOut: boolean;
}

function runEverystate(
	args: string[],
	cwd: string,
	timeoutMs = 120_000,
	signal?: AbortSignal,
): Promise<ExecResult> {
	return new Promise((resolvePromise) => {
		const startedAt = Date.now();
		const child = spawn("everystate", args, {
			cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: process.env,
		});

		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let settled = false;

		const finish = (exitCode: number) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			resolvePromise({
				stdout,
				stderr,
				exitCode,
				durationMs: Date.now() - startedAt,
				timedOut,
			});
		};

		const onAbort = () => {
			try {
				child.kill("SIGTERM");
			} catch {
				// ignore
			}
			finish(130);
		};

		if (signal) {
			if (signal.aborted) {
				onAbort();
				return;
			}
			signal.addEventListener("abort", onAbort, { once: true });
		}

		const timer = setTimeout(() => {
			timedOut = true;
			try {
				child.kill("SIGKILL");
			} catch {
				// ignore
			}
		}, timeoutMs);

		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", (err) => {
			stderr += `\n${err.message}`;
			finish(127);
		});
		child.on("close", (code) => {
			finish(code ?? 1);
		});
	});
}

function resolveFile(cwd: string, filePath: string): string {
	return isAbsolute(filePath) ? filePath : resolve(cwd, filePath);
}

interface TlaCheckDetails {
	specLabel: string;
	main: ParsedCheckRun;
	mutations: ParsedCheckRun[];
	allGood: boolean;
}

function renderTraceSteps(
	run: ParsedCheckRun,
	theme: any,
	indent = "    ",
	maxSteps = 20,
): string[] {
	const lines: string[] = [];
	const shown = run.steps.slice(0, maxSteps);
	const maxAction = Math.min(20, Math.max(4, ...shown.map((s) => s.action.length)));

	for (const step of shown) {
		const idx = theme.fg("dim", String(step.index).padStart(2, " "));
		const actText = step.action.padEnd(maxAction, " ");
		const act = step.isFinalFailure
			? theme.fg("error", actText)
			: step.index === 0
				? theme.fg("accent", actText)
				: theme.fg("toolTitle", actText);
		const diffRaw = formatDiffChanges(step.changes, step.index === 0);
		const diff = step.isFinalFailure ? theme.fg("warning", diffRaw) : theme.fg("muted", diffRaw);
		const badge = step.isFinalFailure
			? `  ${theme.fg("error", run.status === "deadlock" ? "◀ DEADLOCK" : "◀ VIOLATED")}`
			: "";
		lines.push(`${indent}${idx}  ${act}  ${diff}${badge}`);
	}
	if (run.steps.length > maxSteps) {
		lines.push(`${indent}${theme.fg("dim", `… +${run.steps.length - maxSteps} more steps`)}`);
	}
	return lines;
}

export default function tlaExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "tla_check",
		label: "TLA+ Check",
		exposure: "codemode",
		description:
			"Model-check a TLA+ specification using `everystate` (fast native TLC-compatible checker, no Java). " +
			"Returns clean per-step state diffs (including inside functions/records) on counterexamples, " +
			"and supports running broken mutation `.cfg` files alongside the main spec in one verification matrix.",
		promptSnippet:
			"Model-check a .tla spec with everystate (supports mutation .cfg checks and crisp state-diffed counterexamples)",
		parameters: Type.Object({
			spec: Type.String({
				description: "Path to the .tla specification file (relative to cwd or absolute).",
			}),
			config: Type.Optional(
				Type.String({
					description: "Optional .cfg file path (defaults to <spec>.cfg).",
				}),
			),
			mutations: Type.Optional(
				Type.Array(
					Type.Object({
						label: Type.Optional(
							Type.String({ description: "Short label for this mutation (defaults to cfg filename)." }),
						),
						config: Type.String({
							description: "Path to a broken mutation .cfg expected to violate an invariant.",
						}),
					}),
					{
						description:
							"Optional list of broken mutation configs to run in the same check (expected to FAIL / be CAUGHT).",
					},
				),
			),
			noDeadlock: Type.Optional(
				Type.Boolean({
					description: "Pass -deadlock to skip deadlock checking (default false; cfg CHECK_DEADLOCK still applies).",
				}),
			),
			simulate: Type.Optional(
				Type.Number({
					description: "If set, run random simulation for N behaviors instead of exhaustive BFS.",
				}),
			),
			workers: Type.Optional(
				Type.String({
					description: "Worker thread count or 'auto' (default 'auto').",
				}),
			),
			timeoutSec: Type.Optional(
				Type.Number({
					description: "Per-run timeout in seconds (default 120).",
				}),
			),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const specPath = resolveFile(ctx.cwd, params.spec);
			if (!existsSync(specPath)) {
				return {
					isError: true,
					content: [{ type: "text", text: `Spec file not found: ${specPath}` }],
					details: undefined,
				};
			}

			const specLabel = basename(specPath);
			const workers = params.workers ?? "auto";
			const timeoutMs = Math.max(5, Math.min(600, params.timeoutSec ?? 120)) * 1000;

			const buildArgs = (cfgPath?: string): string[] => {
				const args = ["-json", "-workers", workers];
				if (params.noDeadlock) args.push("-deadlock");
				if (typeof params.simulate === "number" && params.simulate > 0) {
					args.push("-simulate", `num=${Math.floor(params.simulate)}`);
				}
				if (cfgPath) args.push("-config", cfgPath);
				args.push(specPath);
				return args;
			};

			onUpdate?.({
				content: [{ type: "text", text: `Checking ${specLabel}…` }],
				details: undefined,
			});

			const mainCfg = params.config ? resolveFile(ctx.cwd, params.config) : undefined;
			const mainExec = await runEverystate(buildArgs(mainCfg), ctx.cwd, timeoutMs, signal);
			const mainRun = parseEverystateOutput(
				mainExec.stdout,
				mainExec.stderr,
				mainExec.exitCode,
				specLabel,
				mainExec.durationMs,
				mainCfg,
			);
			if (mainExec.timedOut) {
				mainRun.status = "error";
				mainRun.errorMessage = `Timed out after ${Math.round(timeoutMs / 1000)}s`;
			}

			const mutationRuns: ParsedCheckRun[] = [];
			if (params.mutations && params.mutations.length > 0) {
				for (const m of params.mutations) {
					const mCfg = resolveFile(ctx.cwd, m.config);
					const mLabel = m.label?.trim() || basename(mCfg, ".cfg");
					onUpdate?.({
						content: [{ type: "text", text: `Checking mutation ${mLabel}…` }],
						details: undefined,
					});
					if (!existsSync(mCfg)) {
						mutationRuns.push({
							label: mLabel,
							configPath: mCfg,
							exitCode: 151,
							durationMs: 0,
							status: "error",
							errorMessage: `Config file not found: ${mCfg}`,
							steps: [],
						});
						continue;
					}
					const mExec = await runEverystate(buildArgs(mCfg), ctx.cwd, timeoutMs, signal);
					const parsed = parseEverystateOutput(
						mExec.stdout,
						mExec.stderr,
						mExec.exitCode,
						mLabel,
						mExec.durationMs,
						mCfg,
					);
					if (mExec.timedOut) {
						parsed.status = "error";
						parsed.errorMessage = `Timed out after ${Math.round(timeoutMs / 1000)}s`;
					}
					mutationRuns.push(parsed);
				}
			}

			const missedMutations = mutationRuns.filter((m) => m.status === "ok" || m.status === "error");
			const allGood = mainRun.status === "ok" && missedMutations.length === 0;
			const report = formatCheckReport(specLabel, mainRun, mutationRuns);

			const details: TlaCheckDetails = {
				specLabel,
				main: mainRun,
				mutations: mutationRuns,
				allGood,
			};

			return {
				isError: !allGood,
				content: [{ type: "text", text: report }],
				details,
			};
		},

		renderCall(args: any, theme: any) {
			const spec = args?.spec ? basename(String(args.spec)) : "spec.tla";
			const mutCount = Array.isArray(args?.mutations) ? args.mutations.length : 0;
			const suffix = mutCount > 0 ? ` + ${mutCount} mutation${mutCount > 1 ? "s" : ""}` : "";
			return new Text(
				`  ${theme.fg("warning", "◐")} ${theme.fg("toolTitle", "tla_check")} ${theme.fg("muted", `${spec}${suffix}`)}`,
				0,
				0,
			);
		},

		renderResult(result: any, options: ToolRenderResultOptions, theme: any) {
			const details = result?.details as TlaCheckDetails | undefined;
			if (!details) {
				const txt = result?.content?.[0]?.text ?? "";
				return new Text(txt, 0, 0);
			}

			const { specLabel, main, mutations, allGood } = details;
			const lines: string[] = [];

			// Header line
			const icon = allGood ? theme.fg("success", "✓") : theme.fg("error", "✗");
			const title = theme.fg(allGood ? "toolTitle" : "error", "tla_check");

			if (main.status === "ok") {
				const stats = `${formatNumber(main.distinct)} states · depth ${main.depth ?? "?"} · ${formatDuration(main.durationMs)}`;
				const mutSummary =
					mutations.length > 0
						? ` · ${mutations.filter((m) => m.status !== "ok" && m.status !== "error").length}/${mutations.length} mutations caught`
						: "";
				lines.push(
					`  ${icon} ${title} ${theme.fg("muted", specLabel)} ${theme.fg("dim", `${stats}${mutSummary}`)}`,
				);
			} else {
				const why = main.violatedName
					? `${main.violatedName} violated`
					: main.errorMessage
						? main.errorMessage.split("\n")[0]
						: main.status;
				const stats =
					main.steps.length > 0
						? `${main.steps.length} steps · ${formatNumber(main.distinct)} states · ${formatDuration(main.durationMs)}`
						: formatDuration(main.durationMs);
				lines.push(
					`  ${icon} ${title} ${theme.fg("muted", specLabel)} ${theme.fg("error", why)} ${theme.fg("dim", `(${stats})`)}`,
				);
				// Always show the state-diffed counterexample on failure!
				lines.push(...renderTraceSteps(main, theme, "    ", options.expanded ? 50 : 12));
			}

			// Mutation summary rows (compact when collapsed, full traces when expanded or missed)
			if (mutations.length > 0) {
				for (const m of mutations) {
					const caught = m.status !== "ok" && m.status !== "error";
					const badge = caught
						? theme.fg("success", "CAUGHT")
						: m.status === "ok"
							? theme.fg("error", "MISSED")
							: theme.fg("error", "ERROR ");
					const detail = caught
						? `${m.violatedName ?? m.status} (${m.steps.length} steps · ${formatNumber(m.distinct)} states)`
						: m.status === "ok"
							? `passed unexpectedly (${formatNumber(m.distinct)} states)`
							: (m.errorMessage ?? "error").split("\n")[0];
					lines.push(`    ${badge} ${theme.fg("muted", m.label)} ${theme.fg("dim", `— ${detail}`)}`);
					if (options.expanded && caught && m.steps.length > 0) {
						lines.push(...renderTraceSteps(m, theme, "      ", 25));
					}
				}
			}

			const container = new Container();
			container.addChild(new TlaLines(lines));
			return container;
		},
	});

	pi.registerTool({
		name: "tla_conform",
		label: "TLA+ Conform",
		exposure: "codemode",
		description:
			"Verify that a recorded JSONL execution trace from real code conforms to a TLA+ specification using `everystate conform`.",
		promptSnippet: "Verify a real execution JSONL trace against a .tla spec with everystate conform",
		parameters: Type.Object({
			spec: Type.String({ description: "Path to the .tla specification file." }),
			trace: Type.String({ description: "Path to the JSONL execution trace file." }),
			config: Type.Optional(Type.String({ description: "Optional .cfg file path." })),
			stutter: Type.Optional(
				Type.Boolean({ description: "Allow stuttering steps (no state change)." }),
			),
			hidden: Type.Optional(
				Type.Number({ description: "Allow up to N hidden spec steps between logged trace events." }),
			),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const specPath = resolveFile(ctx.cwd, params.spec);
			const tracePath = resolveFile(ctx.cwd, params.trace);
			if (!existsSync(specPath)) {
				return {
					isError: true,
					content: [{ type: "text", text: `Spec file not found: ${specPath}` }],
					details: undefined,
				};
			}
			if (!existsSync(tracePath)) {
				return {
					isError: true,
					content: [{ type: "text", text: `Trace file not found: ${tracePath}` }],
					details: undefined,
				};
			}

			const args = ["conform", "-json", "-trace", tracePath];
			if (params.config) args.push("-config", resolveFile(ctx.cwd, params.config));
			if (params.stutter) args.push("-stutter");
			if (typeof params.hidden === "number" && params.hidden > 0) {
				args.push("-hidden", String(Math.floor(params.hidden)));
			}
			args.push(specPath);

			const res = await runEverystate(args, ctx.cwd, 120_000, signal);
			const ok = res.exitCode === 0;
			let parsed: Record<string, any> | null = null;
			try {
				const raw = res.stdout.trim();
				const firstBrace = raw.indexOf("{");
				const lastBrace = raw.lastIndexOf("}");
				if (firstBrace >= 0 && lastBrace > firstBrace) {
					parsed = JSON.parse(raw.slice(firstBrace, lastBrace + 1));
				}
			} catch {
				parsed = null;
			}

			const lines: string[] = [];
			if (ok && parsed) {
				lines.push(
					`CONFORMS ${basename(tracePath)} → ${basename(specPath)} (${parsed.matched ?? 0}/${parsed.observations ?? 0} steps · ${formatDuration(res.durationMs)})`,
				);
			} else if (parsed) {
				const statusLabel = String(parsed.status ?? "mismatch").toUpperCase();
				const lineTag = parsed.line ? ` at line ${parsed.line}` : "";
				lines.push(
					`${statusLabel}${lineTag}: ${basename(tracePath)} vs ${basename(specPath)} (${formatDuration(res.durationMs)})`,
				);
				if (parsed.message) lines.push(String(parsed.message));
				if (parsed.failed?.observation) {
					lines.push(`Observed: ${JSON.stringify(parsed.failed.observation)}`);
				}
				if (Array.isArray(parsed.nearest) && parsed.nearest.length > 0) {
					lines.push("Nearest allowed actions:");
					for (const n of parsed.nearest.slice(0, 4)) {
						const diffs = Array.isArray(n.differs)
							? n.differs
									.map((d: any) => `${d.var}: got ${JSON.stringify(d.observed)}, expected ${JSON.stringify(d.expected)}`)
									.join(", ")
							: "";
						lines.push(`  • ${n.action}${diffs ? ` (${diffs})` : ""}`);
					}
				}
			} else {
				const out = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n");
				lines.push(
					ok
						? `CONFORMS ${basename(tracePath)} → ${basename(specPath)} (${formatDuration(res.durationMs)})`
						: `MISMATCH (exit ${res.exitCode}) ${basename(tracePath)} vs ${basename(specPath)} (${formatDuration(res.durationMs)})`,
				);
				if (out) lines.push(out);
			}

			return {
				isError: !ok,
				content: [{ type: "text", text: lines.join("\n") }],
				details: {
					ok,
					specLabel: basename(specPath),
					traceLabel: basename(tracePath),
					durationMs: res.durationMs,
					exitCode: res.exitCode,
					parsed,
				},
			};
		},
		renderCall(args, theme) {
			const spec = typeof args?.spec === "string" ? basename(args.spec) : "spec.tla";
			const trace = typeof args?.trace === "string" ? basename(args.trace) : "trace.jsonl";
			const line = `${theme.fg("warning", "◐")} ${theme.fg("toolTitle", "tla_conform")} ${theme.fg("dim", `${trace} → ${spec}`)}`;
			return new TlaLines([line]);
		},
		renderResult(result, { expanded, isPartial }, theme) {
			if (isPartial) {
				return new TlaLines([theme.fg("warning", "◐ checking trace conformance…")]);
			}
			const details = result.details as
				| {
						ok: boolean;
						specLabel: string;
						traceLabel: string;
						durationMs: number;
						exitCode: number;
						parsed: Record<string, any> | null;
				  }
				| undefined;
			if (!details) {
				const fallback = result.content.find((c) => c.type === "text");
				const text = fallback && "text" in fallback ? fallback.text : "";
				return new TlaLines(text.split("\n").map((l) => theme.fg("error", l)));
			}

			const p = details.parsed;
			const lines: string[] = [];
			if (details.ok) {
				const steps =
					p && typeof p.observations === "number"
						? `${p.matched ?? p.observations}/${p.observations} steps · `
						: "";
				lines.push(
					`${theme.fg("success", "✓")} ${theme.fg("toolTitle", "tla_conform")} ${theme.fg("text", `${details.traceLabel} → ${details.specLabel}`)} ${theme.fg("dim", `${steps}${formatDuration(details.durationMs)}`)}`,
				);
				return new TlaLines(lines);
			}

			const lineTag = p?.line ? `line ${p.line}` : `exit ${details.exitCode}`;
			lines.push(
				`${theme.fg("error", "✗")} ${theme.fg("toolTitle", "tla_conform")} ${theme.fg("text", `${details.traceLabel} → ${details.specLabel}`)} ${theme.fg("error", `${String(p?.status ?? "mismatch")} (${lineTag})`)} ${theme.fg("dim", formatDuration(details.durationMs))}`,
			);
			if (p?.message) {
				lines.push(`  ${theme.fg("muted", String(p.message))}`);
			}
			if (p?.failed?.observation) {
				const obs = p.failed.observation;
				const act = obs.action ? `${obs.action}${obs.params ? `(${JSON.stringify(obs.params)})` : ""}` : "state";
				const st = obs.state ? ` ${JSON.stringify(obs.state)}` : "";
				lines.push(`  ${theme.fg("error", "observed:")} ${theme.fg("text", `${act}${st}`)}`);
			}
			if (Array.isArray(p?.nearest) && p.nearest.length > 0) {
				const limit = expanded ? 8 : 3;
				for (const n of p.nearest.slice(0, limit)) {
					const diffs = Array.isArray(n.differs)
						? n.differs
								.map((d: any) => `${d.var}: ${JSON.stringify(d.observed)} ≠ ${JSON.stringify(d.expected)}`)
								.join(", ")
						: "";
					lines.push(
						`  ${theme.fg("dim", "nearest:")} ${theme.fg("accent", String(n.action))}${diffs ? ` ${theme.fg("muted", `(${diffs})`)}` : ""}`,
					);
				}
			}
			return new TlaLines(lines);
		},
	});
}
