/**
 * Pure TLA+ trace parser and state-diff formatter for `everystate -json` output.
 *
 * Turns verbose full-state traces (where every step dumps all 16+ variables and
 * raw `(s1 :> FALSE @@ s2 :> FALSE)` function literals) into crisp, human-readable
 * diffs that highlight only what changed at each step — including per-key diffs
 * inside TLA+ functions and records.
 */

import { formatDurationPrecise } from "./time.ts";

export interface EverystateTraceStep {
	state?: Record<string, string> | number;
	action?: string | null;
	variables?: Record<string, string>;
}

function getStepVars(step?: EverystateTraceStep): Record<string, string> {
	if (!step) return {};
	if (step.state && typeof step.state === "object") return step.state;
	if (step.variables && typeof step.variables === "object") return step.variables;
	return {};
}

export interface EverystateJsonResult {
	status: string; // "ok" | "invariant" | "deadlock" | "liveness" | "assumption" | "error" | ...
	name?: string; // violated invariant/property name
	message?: string;
	generated?: number;
	distinct?: number;
	queue?: number;
	depth?: number;
	trace?: EverystateTraceStep[];
}

export interface DiffChange {
	key: string;
	from?: string;
	to: string;
}

export interface FormattedStep {
	index: number;
	action: string;
	changes: DiffChange[];
	isFinalFailure: boolean;
}

export interface ParsedCheckRun {
	label: string;
	configPath?: string;
	exitCode: number;
	durationMs: number;
	status: string;
	violatedName?: string;
	errorMessage?: string;
	generated?: number;
	distinct?: number;
	depth?: number;
	steps: FormattedStep[];
	rawOutput?: string;
}

/**
 * Split a top-level delimiter-separated string while respecting nested
 * `(...)`, `[...]`, `{...}`, `<<...>>`, and `"..."`.
 */
function splitTopLevel(input: string, delimiter: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let inQuote = false;
	let start = 0;

	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		if (inQuote) {
			if (ch === "\\" && i + 1 < input.length) {
				i++;
			} else if (ch === '"') {
				inQuote = false;
			}
			continue;
		}
		if (ch === '"') {
			inQuote = true;
			continue;
		}
		if (ch === "(" || ch === "[" || ch === "{") {
			depth++;
			continue;
		}
		if (ch === ")" || ch === "]" || ch === "}") {
			depth = Math.max(0, depth - 1);
			continue;
		}
		if (ch === "<" && input[i + 1] === "<") {
			depth++;
			i++;
			continue;
		}
		if (ch === ">" && input[i + 1] === ">") {
			depth = Math.max(0, depth - 1);
			i++;
			continue;
		}
		if (depth === 0 && input.startsWith(delimiter, i)) {
			parts.push(input.slice(start, i).trim());
			i += delimiter.length - 1;
			start = i + 1;
		}
	}
	parts.push(input.slice(start).trim());
	return parts.filter((p) => p.length > 0);
}

/**
 * Parse a TLA+ function literal `(k1 :> v1 @@ k2 :> v2)` into a Map.
 * Returns null if the value is not a top-level function literal.
 */
export function parseTlaFunction(raw: string): Map<string, string> | null {
	const s = raw.trim();
	if (!s.startsWith("(") || !s.endsWith(")")) return null;
	const inner = s.slice(1, -1).trim();
	if (!inner.includes(":>")) return null;

	const entries = splitTopLevel(inner, "@@");
	if (entries.length === 0) return null;

	const map = new Map<string, string>();
	for (const entry of entries) {
		const pair = splitTopLevel(entry, ":>");
		if (pair.length !== 2) return null;
		map.set(pair[0], pair[1]);
	}
	return map.size > 0 ? map : null;
}

/**
 * Parse a TLA+ record literal `[k1 |-> v1, k2 |-> v2]` into a Map.
 * Returns null if the value is not a top-level record literal.
 */
export function parseTlaRecord(raw: string): Map<string, string> | null {
	const s = raw.trim();
	if (!s.startsWith("[") || !s.endsWith("]")) return null;
	const inner = s.slice(1, -1).trim();
	if (!inner.includes("|->")) return null;

	const entries = splitTopLevel(inner, ",");
	if (entries.length === 0) return null;

	const map = new Map<string, string>();
	for (const entry of entries) {
		const pair = splitTopLevel(entry, "|->");
		if (pair.length !== 2) return null;
		map.set(pair[0], pair[1]);
	}
	return map.size > 0 ? map : null;
}

/**
 * Compact a TLA+ value for single-line display.
 * e.g. `(s1 :> FALSE @@ s2 :> FALSE)` -> `{s1:FALSE, s2:FALSE}`
 */
export function compactTlaValue(raw: string): string {
	const fn = parseTlaFunction(raw);
	if (fn) {
		const pairs = [...fn.entries()].map(([k, v]) => `${k}:${compactTlaValue(v)}`);
		return `{${pairs.join(", ")}}`;
	}
	const rec = parseTlaRecord(raw);
	if (rec) {
		const pairs = [...rec.entries()].map(([k, v]) => `${k}:${compactTlaValue(v)}`);
		return `{${pairs.join(", ")}}`;
	}
	return raw.replace(/\s+/g, " ").trim();
}

/**
 * Diff two TLA+ values for variable `name`, descending into functions and records
 * so only the changed keys are reported (e.g. `believesLeader.s1: FALSE → TRUE`).
 */
export function diffTlaValue(name: string, prev: string | undefined, next: string): DiffChange[] {
	if (prev === next) return [];
	if (prev === undefined) {
		return [{ key: name, to: compactTlaValue(next) }];
	}

	const prevFn = parseTlaFunction(prev) ?? parseTlaRecord(prev);
	const nextFn = parseTlaFunction(next) ?? parseTlaRecord(next);

	if (prevFn && nextFn) {
		const keys = new Set<string>([...prevFn.keys(), ...nextFn.keys()]);
		const changes: DiffChange[] = [];
		for (const k of keys) {
			const pv = prevFn.get(k);
			const nv = nextFn.get(k);
			if (pv !== nv) {
				if (nv === undefined) {
					changes.push({ key: `${name}.${k}`, from: compactTlaValue(pv!), to: "∅" });
				} else {
					changes.push(...diffTlaValue(`${name}.${k}`, pv, nv));
				}
			}
		}
		return changes;
	}

	return [{ key: name, from: compactTlaValue(prev), to: compactTlaValue(next) }];
}

/**
 * Clean up action names like `<NaiveWrite line 120, col 3 to line 125, col 30 of module Foo>`
 * or `ActionName` into a short readable name.
 */
export function shortActionName(action?: string, index?: number): string {
	if (!action || action === "Initial predicate") {
		return index === 0 ? "Init" : "Step";
	}
	const angleMatch = action.match(/^<([^\s>]+)/);
	if (angleMatch) return angleMatch[1];
	return action.trim();
}

/**
 * Compute per-step diffs across an `everystate -json` trace.
 * For step 0 (`Init`), includes only variables that actually change somewhere in the
 * trace (so unchanging background variables don't drown out the signal), falling back
 * to all variables if the trace has only 1 step.
 */
export function buildTraceDiffs(trace: EverystateTraceStep[], isFailure: boolean): FormattedStep[] {
	if (!Array.isArray(trace) || trace.length === 0) return [];

	// Determine which top-level variables ever change across the trace.
	const changingVars = new Set<string>();
	for (let i = 1; i < trace.length; i++) {
		const prevVars = getStepVars(trace[i - 1]);
		const curVars = getStepVars(trace[i]);
		for (const key of new Set([...Object.keys(prevVars), ...Object.keys(curVars)])) {
			if (prevVars[key] !== curVars[key]) {
				changingVars.add(key);
			}
		}
	}

	const steps: FormattedStep[] = [];
	for (let i = 0; i < trace.length; i++) {
		const step = trace[i];
		const curVars = getStepVars(step);
		const action = shortActionName(step.action ?? undefined, i);
		const isFinalFailure = isFailure && i === trace.length - 1;

		if (i === 0) {
			const keysToShow =
				changingVars.size > 0
					? Object.keys(curVars).filter((k) => changingVars.has(k))
					: Object.keys(curVars).slice(0, 6);
			const changes: DiffChange[] = keysToShow.map((k) => ({
				key: k,
				to: compactTlaValue(curVars[k]),
			}));
			steps.push({ index: 0, action, changes, isFinalFailure });
			continue;
		}

		const prevVars = getStepVars(trace[i - 1]);
		const changes: DiffChange[] = [];
		const allKeys = new Set([...Object.keys(prevVars), ...Object.keys(curVars)]);
		for (const k of allKeys) {
			const pv = prevVars[k];
			const nv = curVars[k];
			if (pv !== nv && nv !== undefined) {
				changes.push(...diffTlaValue(k, pv, nv));
			}
		}
		steps.push({ index: i, action, changes, isFinalFailure });
	}

	return steps;
}

export function parseEverystateOutput(
	stdout: string,
	stderr: string,
	exitCode: number,
	label: string,
	durationMs: number,
	configPath?: string,
): ParsedCheckRun {
	const trimmed = stdout.trim();
	// Try to find the JSON object in stdout (everystate -json prints a single JSON object)
	let parsed: EverystateJsonResult | null = null;
	if (trimmed.startsWith("{")) {
		try {
			parsed = JSON.parse(trimmed) as EverystateJsonResult;
		} catch {
			// Fall through to raw text error
		}
	} else {
		const braceIdx = trimmed.indexOf("{");
		if (braceIdx >= 0) {
			try {
				parsed = JSON.parse(trimmed.slice(braceIdx)) as EverystateJsonResult;
			} catch {
				// ignore
			}
		}
	}

	if (!parsed) {
		const raw = [stderr.trim(), trimmed].filter(Boolean).join("\n");
		return {
			label,
			configPath,
			exitCode,
			durationMs,
			status: exitCode === 0 ? "ok" : "error",
			errorMessage: raw || `everystate exited with code ${exitCode}`,
			steps: [],
			rawOutput: raw,
		};
	}

	const isFailure = parsed.status !== "ok";
	const steps = parsed.trace ? buildTraceDiffs(parsed.trace, isFailure) : [];
	return {
		label,
		configPath,
		exitCode,
		durationMs,
		status: parsed.status,
		violatedName: parsed.name,
		errorMessage: parsed.message,
		generated: parsed.generated,
		distinct: parsed.distinct,
		depth: parsed.depth,
		steps,
	};
}

export function formatDiffChanges(changes: DiffChange[], init = false): string {
	if (changes.length === 0) return "(stutter)";
	if (init) {
		return changes.map((c) => `${c.key}=${c.to}`).join("  ");
	}
	return changes
		.map((c) => (c.from !== undefined ? `${c.key}: ${c.from} → ${c.to}` : `${c.key}=${c.to}`))
		.join("  ·  ");
}

export function formatTraceLines(run: ParsedCheckRun): string[] {
	if (run.steps.length === 0) return [];
	const maxAction = Math.min(
		22,
		Math.max(4, ...run.steps.map((s) => s.action.length)),
	);
	const lines: string[] = [];
	for (const step of run.steps) {
		const idx = String(step.index).padStart(2, " ");
		const act = step.action.padEnd(maxAction, " ");
		const diff = formatDiffChanges(step.changes, step.index === 0);
		const tag = step.isFinalFailure
			? run.status === "deadlock"
				? "  ◀ DEADLOCK"
				: "  ◀ VIOLATED"
			: "";
		lines.push(`${idx}  ${act}  ${diff}${tag}`);
	}
	return lines;
}

export function formatNumber(n?: number): string {
	return typeof n === "number" ? n.toLocaleString("en-US") : "?";
}

export function formatDuration(ms: number): string {
	return formatDurationPrecise(ms, 2);
}

/**
 * Format a full plain-text report (for LLM tool output & expanded views).
 */
export function formatCheckReport(
	specLabel: string,
	main: ParsedCheckRun,
	mutations: ParsedCheckRun[] = [],
): string {
	const out: string[] = [];

	if (main.status === "ok") {
		out.push(
			`PASS ${specLabel} — ${formatNumber(main.distinct)} distinct states (${formatNumber(main.generated)} generated, depth ${main.depth ?? "?"}, ${formatDuration(main.durationMs)})`,
		);
	} else {
		const why = main.violatedName
			? `${main.status}: ${main.violatedName}`
			: main.errorMessage
				? `${main.status}: ${main.errorMessage}`
				: main.status;
		out.push(
			`FAIL ${specLabel} — ${why} (${main.steps.length} steps, ${formatNumber(main.distinct)} distinct states, ${formatDuration(main.durationMs)})`,
		);
		const traceLines = formatTraceLines(main);
		if (traceLines.length > 0) {
			out.push("");
			out.push(...traceLines);
		}
	}

	if (mutations.length > 0) {
		out.push("");
		out.push("Mutation checks (expected to FAIL):");
		for (const m of mutations) {
			if (m.status === "ok") {
				out.push(
					`  MISSED  ${m.label} — passed unexpectedly (${formatNumber(m.distinct)} states, ${formatDuration(m.durationMs)})`,
				);
			} else if (m.status === "error") {
				out.push(`  ERROR   ${m.label} — ${m.errorMessage ?? "unknown error"}`);
			} else {
				const why = m.violatedName ?? m.status;
				out.push(
					`  CAUGHT  ${m.label} — ${why} in ${m.steps.length} steps (${formatNumber(m.distinct)} states, ${formatDuration(m.durationMs)})`,
				);
				const traceLines = formatTraceLines(m);
				for (const line of traceLines) {
					out.push(`          ${line}`);
				}
			}
		}
	}

	return out.join("\n");
}
