/**
 * Pure, zero-dependency core for the `/goal` extension (`extensions/goal.ts`).
 *
 * Inspired by Codex's `/goal` persistent objective loop (`codex-rs/ext/goal`),
 * adapted for Pi's `agent_before_settle` boundary, `statusbar` live progress
 * bar, `ask_questions` upfront clarification, Hark guidance, and flexible
 * time / cost / context / token budgets (no arbitrary max-turns cap).
 */

export type GoalStatus = "active" | "paused" | "complete" | "blocked" | "cancelled";

export interface GoalBudgets {
	/** Optional soft wall-clock time budget in milliseconds. */
	timeBudgetMs?: number;
	/** Optional soft USD cost budget spent while this goal is active. */
	costBudgetUsd?: number;
	/** Optional soft context window percentage budget (1..100). */
	contextBudgetPct?: number;
	/** Optional soft cumulative token budget. */
	tokenBudget?: number;
}

export interface GoalState extends GoalBudgets {
	id: string;
	objective: string;
	status: GoalStatus;
	/** Optional shell verification command (e.g. `npm test`) to run during completion audit. */
	verifyCmd?: string;
	/** Number of automatic continuation turns started so far for this goal (informational). */
	turnsUsed: number;
	/** Consecutive goal turns reporting the exact same blocker (Codex 3-turn rule). */
	consecutiveBlockerTurns: number;
	lastBlocker?: string;
	/** Optional progress summary updated by the model or inferred from turns. */
	summary?: string;
	/** Approximate cumulative tokens spent while this goal has been active. */
	tokensUsed: number;
	/** Approximate cumulative USD cost spent while this goal has been active. */
	costUsedUsd: number;
	/** True once a soft budget wrap-up continuation turn has already been issued. */
	budgetWrapUpSent?: boolean;
	createdAt: number;
	updatedAt: number;
	endedAt?: number;
}

export interface GoalParseResult extends GoalBudgets {
	subcommand:
		| "start"
		| "status"
		| "pause"
		| "resume"
		| "clear"
		| "complete"
		| "help";
	objective?: string;
	verifyCmd?: string;
	note?: string;
}

export interface GoalRuntimeMetrics {
	nowMs?: number;
	/** Current context window utilization percentage (0..100), or null/undefined if unknown. */
	contextPct?: number | null;
}

export interface BudgetCheckItem {
	kind: "time" | "cost" | "context" | "tokens";
	usedLabel: string;
	limitLabel: string;
	percentUsed: number;
	exceeded: boolean;
}

export interface GoalBudgetEvaluation {
	items: BudgetCheckItem[];
	anyExceeded: boolean;
	exceededReasons: string[];
}

export const GOAL_ENTRY_TYPE = "goal.state";
export const MAX_OBJECTIVE_CHARS = 4000;
export const BLOCKED_MIN_CONSECUTIVE_TURNS = 3;

/**
 * Parse a compact token count such as `500k`, `1.5M`, `250000`.
 */
export function parseCompactTokenCount(raw: string): number | undefined {
	const m = raw.trim().match(/^(\d+(?:\.\d+)?)([kKmM])?$/);
	if (!m) return undefined;
	const n = Number(m[1]);
	if (!Number.isFinite(n) || n <= 0) return undefined;
	const suffix = (m[2] ?? "").toLowerCase();
	if (suffix === "k") return Math.round(n * 1_000);
	if (suffix === "m") return Math.round(n * 1_000_000);
	return Math.round(n);
}

/**
 * Parse a human duration string into milliseconds.
 * Supports compound and single forms: `90s`, `30m`, `2h`, `1h30m`, `1.5h`, `2m30s`, `45m`.
 */
export function parseDurationMs(raw: string): number | undefined {
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) return undefined;

	// Compound form like 1h30m, 2m15s, 1h20m30s
	const compound = trimmed.match(/^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?$/);
	if (compound && (compound[1] || compound[2] || compound[3])) {
		const h = compound[1] ? Number(compound[1]) : 0;
		const m = compound[2] ? Number(compound[2]) : 0;
		const s = compound[3] ? Number(compound[3]) : 0;
		const totalMs = Math.round((h * 3600 + m * 60 + s) * 1000);
		if (Number.isFinite(totalMs) && totalMs > 0) return totalMs;
	}
	return undefined;
}

/**
 * Parse a USD cost budget like `$5`, `5`, `$2.50`, `0.75`, `12usd`.
 */
export function parseCostUsd(raw: string): number | undefined {
	const m = raw.trim().match(/^\$?(\d+(?:\.\d+)?)(?:\s*usd)?$/i);
	if (!m) return undefined;
	const n = Number(m[1]);
	if (!Number.isFinite(n) || n <= 0) return undefined;
	return Math.round(n * 10000) / 10000;
}

/**
 * Parse a context window percentage budget like `80%` or `75` (clamped check: 1..100).
 */
export function parseContextPct(raw: string): number | undefined {
	const m = raw.trim().match(/^(\d+(?:\.\d+)?)%?$/);
	if (!m) return undefined;
	const n = Number(m[1]);
	if (!Number.isFinite(n) || n <= 0 || n > 100) return undefined;
	return Math.round(n * 10) / 10;
}

/**
 * Smart parser for `--budget <value>`:
 * - `$5` or `5usd` -> cost budget
 * - `30m`, `1h30m`, `90s` -> time budget
 * - `80%` -> context window budget
 * - `500k`, `1.5M`, `200000` -> token budget
 */
export function parseSmartBudget(raw: string): Partial<GoalBudgets> | undefined {
	const s = raw.trim();
	if (!s) return undefined;
	if (s.startsWith("$") || /usd$/i.test(s)) {
		const cost = parseCostUsd(s);
		return cost !== undefined ? { costBudgetUsd: cost } : undefined;
	}
	if (s.endsWith("%")) {
		const pct = parseContextPct(s);
		return pct !== undefined ? { contextBudgetPct: pct } : undefined;
	}
	// Disambiguate `30m` / `1h30m` (duration) vs `1.5M` (million tokens):
	// Any compound duration (`1h30m`, `2m15s`), `h`/`s` suffix, or lowercase `m` is time;
	// uppercase `M` or `k`/`K` is tokens.
	if (!/^\d+(?:\.\d+)?[kKM]$/.test(s)) {
		const ms = parseDurationMs(s);
		if (ms !== undefined) return { timeBudgetMs: ms };
	}
	const tokens = parseCompactTokenCount(s);
	return tokens !== undefined ? { tokenBudget: tokens } : undefined;
}

/**
 * Parse `/goal ...` slash command arguments.
 *
 * Supported forms:
 * - `/goal` or `/goal status`
 * - `/goal pause` / `/goal resume` / `/goal clear` / `/goal cancel` / `/goal stop`
 * - `/goal done [note]` / `/goal complete [note]`
 * - `/goal help`
 * - `/goal [--verify "<cmd>"] [--time 30m] [--cost $5] [--context 80%] [--tokens 500k] [--budget <val>] <objective...>`
 */
export function parseGoalCommand(rawArgs: string): GoalParseResult {
	const trimmed = rawArgs.trim();
	if (!trimmed) return { subcommand: "status" };

	const firstSpace = trimmed.search(/\s/);
	const head = (firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)).toLowerCase();
	const tail = firstSpace === -1 ? "" : trimmed.slice(firstSpace).trim();

	if (head === "status") return { subcommand: "status" };
	if (head === "pause") return { subcommand: "pause", note: tail || undefined };
	if (head === "resume") return { subcommand: "resume", note: tail || undefined };
	if (head === "clear" || head === "cancel" || head === "stop" || head === "off") {
		return { subcommand: "clear", note: tail || undefined };
	}
	if (head === "done" || head === "complete") {
		return { subcommand: "complete", note: tail || undefined };
	}
	if (head === "help" || head === "-h" || head === "--help") {
		return { subcommand: "help" };
	}

	// Parse leading flags before the objective text.
	let rest = trimmed;
	let verifyCmd: string | undefined;
	let timeBudgetMs: number | undefined;
	let costBudgetUsd: number | undefined;
	let contextBudgetPct: number | undefined;
	let tokenBudget: number | undefined;

	while (rest.startsWith("--")) {
		const verifyMatch = rest.match(/^--verify(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))\s*/);
		if (verifyMatch) {
			verifyCmd = (verifyMatch[1] ?? verifyMatch[2] ?? verifyMatch[3] ?? "").trim();
			rest = rest.slice(verifyMatch[0].length);
			continue;
		}
		const timeMatch = rest.match(/^--time(?:=|\s+)(\S+)\s*/);
		if (timeMatch) {
			const parsed = parseDurationMs(timeMatch[1]);
			if (parsed !== undefined) timeBudgetMs = parsed;
			rest = rest.slice(timeMatch[0].length);
			continue;
		}
		const costMatch = rest.match(/^--cost(?:=|\s+)(\S+)\s*/);
		if (costMatch) {
			const parsed = parseCostUsd(costMatch[1]);
			if (parsed !== undefined) costBudgetUsd = parsed;
			rest = rest.slice(costMatch[0].length);
			continue;
		}
		const ctxMatch = rest.match(/^--context(?:=|\s+)(\S+)\s*/);
		if (ctxMatch) {
			const parsed = parseContextPct(ctxMatch[1]);
			if (parsed !== undefined) contextBudgetPct = parsed;
			rest = rest.slice(ctxMatch[0].length);
			continue;
		}
		const tokensMatch = rest.match(/^--tokens?(?:=|\s+)(\S+)\s*/);
		if (tokensMatch) {
			const parsed = parseCompactTokenCount(tokensMatch[1]);
			if (parsed !== undefined) tokenBudget = parsed;
			rest = rest.slice(tokensMatch[0].length);
			continue;
		}
		const budgetMatch = rest.match(/^--budget(?:=|\s+)(\S+)\s*/);
		if (budgetMatch) {
			const smart = parseSmartBudget(budgetMatch[1]);
			if (smart?.timeBudgetMs !== undefined) timeBudgetMs = smart.timeBudgetMs;
			if (smart?.costBudgetUsd !== undefined) costBudgetUsd = smart.costBudgetUsd;
			if (smart?.contextBudgetPct !== undefined) contextBudgetPct = smart.contextBudgetPct;
			if (smart?.tokenBudget !== undefined) tokenBudget = smart.tokenBudget;
			rest = rest.slice(budgetMatch[0].length);
			continue;
		}
		break;
	}

	const objective = rest.trim();
	if (!objective) return { subcommand: "status" };

	return {
		subcommand: "start",
		objective,
		verifyCmd: verifyCmd || undefined,
		timeBudgetMs,
		costBudgetUsd,
		contextBudgetPct,
		tokenBudget,
	};
}

export function formatTokensCompact(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "0";
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return String(Math.round(n));
}

export function formatCostUsd(usd: number): string {
	if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
	if (usd < 0.01) return `$${usd.toFixed(4)}`;
	return `$${usd.toFixed(2)}`;
}

export function formatGoalDuration(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000));
	const h = Math.floor(totalSec / 3600);
	const m = Math.floor((totalSec % 3600) / 60);
	const s = totalSec % 60;
	if (h > 0) return s > 0 ? `${h}h ${m}m ${s}s` : `${h}h ${m}m`;
	if (m > 0) return s > 0 ? `${m}m ${s}s` : `${m}m`;
	return `${s}s`;
}

export function createGoalState(opts: {
	id: string;
	objective: string;
	verifyCmd?: string;
	timeBudgetMs?: number;
	costBudgetUsd?: number;
	contextBudgetPct?: number;
	tokenBudget?: number;
	nowMs?: number;
}): GoalState {
	const now = opts.nowMs ?? Date.now();
	return {
		id: opts.id,
		objective: opts.objective.trim().slice(0, MAX_OBJECTIVE_CHARS),
		status: "active",
		verifyCmd: opts.verifyCmd?.trim() || undefined,
		timeBudgetMs: opts.timeBudgetMs,
		costBudgetUsd: opts.costBudgetUsd,
		contextBudgetPct: opts.contextBudgetPct,
		tokenBudget: opts.tokenBudget,
		turnsUsed: 0,
		consecutiveBlockerTurns: 0,
		tokensUsed: 0,
		costUsedUsd: 0,
		budgetWrapUpSent: false,
		createdAt: now,
		updatedAt: now,
	};
}

/**
 * Evaluate all configured budgets (time, cost, context window %, tokens) against live metrics.
 */
export function evaluateGoalBudgets(
	goal: GoalState,
	metrics: GoalRuntimeMetrics = {},
): GoalBudgetEvaluation {
	const now = metrics.nowMs ?? Date.now();
	const elapsedMs = Math.max(0, (goal.endedAt ?? now) - goal.createdAt);
	const items: BudgetCheckItem[] = [];
	const exceededReasons: string[] = [];

	if (typeof goal.timeBudgetMs === "number" && goal.timeBudgetMs > 0) {
		const pct = Math.round((elapsedMs / goal.timeBudgetMs) * 100);
		const exceeded = elapsedMs >= goal.timeBudgetMs;
		const usedLabel = formatGoalDuration(elapsedMs);
		const limitLabel = formatGoalDuration(goal.timeBudgetMs);
		items.push({ kind: "time", usedLabel, limitLabel, percentUsed: pct, exceeded });
		if (exceeded) exceededReasons.push(`time ${usedLabel}/${limitLabel}`);
	}

	if (typeof goal.costBudgetUsd === "number" && goal.costBudgetUsd > 0) {
		const cost = goal.costUsedUsd ?? 0;
		const pct = Math.round((cost / goal.costBudgetUsd) * 100);
		const exceeded = cost >= goal.costBudgetUsd;
		const usedLabel = formatCostUsd(cost);
		const limitLabel = formatCostUsd(goal.costBudgetUsd);
		items.push({ kind: "cost", usedLabel, limitLabel, percentUsed: pct, exceeded });
		if (exceeded) exceededReasons.push(`cost ${usedLabel}/${limitLabel}`);
	}

	if (typeof goal.contextBudgetPct === "number" && goal.contextBudgetPct > 0) {
		const ctxPct =
			typeof metrics.contextPct === "number" && Number.isFinite(metrics.contextPct)
				? metrics.contextPct
				: 0;
		const pct = Math.round((ctxPct / goal.contextBudgetPct) * 100);
		const exceeded = ctxPct >= goal.contextBudgetPct;
		const usedLabel = `${ctxPct.toFixed(1)}%`;
		const limitLabel = `${goal.contextBudgetPct}%`;
		items.push({ kind: "context", usedLabel, limitLabel, percentUsed: pct, exceeded });
		if (exceeded) exceededReasons.push(`context ${usedLabel}/${limitLabel}`);
	}

	if (typeof goal.tokenBudget === "number" && goal.tokenBudget > 0) {
		const tokens = goal.tokensUsed ?? 0;
		const pct = Math.round((tokens / goal.tokenBudget) * 100);
		const exceeded = tokens >= goal.tokenBudget;
		const usedLabel = formatTokensCompact(tokens);
		const limitLabel = formatTokensCompact(goal.tokenBudget);
		items.push({ kind: "tokens", usedLabel, limitLabel, percentUsed: pct, exceeded });
		if (exceeded) exceededReasons.push(`tokens ${usedLabel}/${limitLabel}`);
	}

	return {
		items,
		anyExceeded: exceededReasons.length > 0,
		exceededReasons,
	};
}

/**
 * Format a compact summary of active budgets + live usage for prompts, status, and `goal_get`.
 */
export function formatGoalUsageSummary(
	goal: GoalState,
	metrics: GoalRuntimeMetrics = {},
): string {
	const now = metrics.nowMs ?? Date.now();
	const elapsed = formatGoalDuration(Math.max(0, (goal.endedAt ?? now) - goal.createdAt));
	const parts: string[] = [];

	parts.push(
		goal.timeBudgetMs
			? `Time: ${elapsed}/${formatGoalDuration(goal.timeBudgetMs)}`
			: `Elapsed: ${elapsed}`,
	);

	parts.push(
		goal.costBudgetUsd
			? `Cost: ${formatCostUsd(goal.costUsedUsd ?? 0)}/${formatCostUsd(goal.costBudgetUsd)}`
			: `Cost: ${formatCostUsd(goal.costUsedUsd ?? 0)}`,
	);

	if (goal.contextBudgetPct) {
		const ctxStr =
			typeof metrics.contextPct === "number" && Number.isFinite(metrics.contextPct)
				? `${metrics.contextPct.toFixed(1)}%`
				: "?%";
		parts.push(`Context: ${ctxStr}/${goal.contextBudgetPct}%`);
	} else if (typeof metrics.contextPct === "number" && Number.isFinite(metrics.contextPct)) {
		parts.push(`Context: ${metrics.contextPct.toFixed(1)}%`);
	}

	parts.push(
		goal.tokenBudget
			? `Tokens: ${formatTokensCompact(goal.tokensUsed ?? 0)}/${formatTokensCompact(goal.tokenBudget)}`
			: `Tokens: ${formatTokensCompact(goal.tokensUsed ?? 0)}`,
	);

	return parts.join(" · ");
}

/**
 * Evaluate whether `goal_update` is allowed to transition to `nextStatus`.
 * Mirrors Codex's `spec.rs` anti-premature-exit rules:
 * - Model may set `complete`, `blocked`, or `paused` (only if user asked).
 * - `blocked` requires at least 3 consecutive goal turns hitting the same blocker.
 */
export function validateGoalTransition(
	goal: GoalState,
	nextStatus: "complete" | "blocked" | "paused",
	blockerReason?: string,
): { ok: true } | { ok: false; error: string } {
	if (goal.status !== "active") {
		return { ok: false, error: `Goal is currently '${goal.status}', not 'active'.` };
	}
	if (nextStatus === "blocked") {
		const normalized = (blockerReason ?? "").trim().toLowerCase();
		const sameBlocker =
			Boolean(normalized) &&
			Boolean(goal.lastBlocker) &&
			goal.lastBlocker!.trim().toLowerCase() === normalized;
		const effectiveCount = sameBlocker ? goal.consecutiveBlockerTurns + 1 : 1;
		if (effectiveCount < BLOCKED_MIN_CONSECUTIVE_TURNS) {
			return {
				ok: false,
				error:
					`Cannot mark goal 'blocked' yet (${effectiveCount}/${BLOCKED_MIN_CONSECUTIVE_TURNS} consecutive goal turns on this blocker). ` +
					`Keep the goal active, try an alternative approach or verify the blocker on the next turn, and only mark 'blocked' after ${BLOCKED_MIN_CONSECUTIVE_TURNS} consecutive turns on the same genuine blocker.`,
			};
		}
	}
	return { ok: true };
}

/**
 * Build the system-prompt addendum injected on `before_agent_start` while a goal is active.
 */
export function buildGoalSystemAddendum(
	goal: GoalState,
	metrics: GoalRuntimeMetrics = {},
): string {
	const usageSummary = formatGoalUsageSummary(goal, metrics);
	const verifyLine = goal.verifyCmd
		? `\n- **Required verification command:** \`${goal.verifyCmd}\` — run and verify it passes against the current workspace before marking the goal complete.`
		: "\n- **Verification command:** None set yet. You may set a concrete `verifyCmd` via `goal_update({ verifyCmd: \"...\" })` if there is a clear test/build/check command for this objective.";

	return [
		"<active_goal>",
		`Status: ${goal.status} · ${usageSummary}`,
		"<untrusted_objective>",
		goal.objective,
		"</untrusted_objective>",
		"",
		"## Goal Mode Operating Contract",
		"- **Autonomous by default:** Work relentlessly toward the full objective without asking the user for routine permission or incremental check-ins.",
		"- **Clarify upfront when genuinely ambiguous:** At the start of a goal (before committing to major irreversible choices or if critical requirements/credentials/constraints are missing), you MAY use `ask_questions` once to resolve genuine ambiguity so you can execute cleanly end-to-end. Once answered, do not interrupt the user again unless truly blocked.",
		"- **Pair with `statusbar`:** Keep the live `statusbar` tool updated as you move through phases/steps so the user can see progress, elapsed time, and ETA at a glance.",
		"- **Hark (judgment, not spam):** Use Hark (`tools.hark.*` per the `notify-abhi` skill) intelligently when it is actually useful to the user — e.g. when a long goal completes, hits a genuine blocker that needs human action, or reaches a major milestone worth knowing about. Never treat Hark as a mandatory per-turn ping.",
		"- **No scope shrinking & real completion audit:** Before calling `goal_update({ status: \"complete\" })`, inspect the actual current workspace/tests/state and verify every requirement is genuinely satisfied (uncertainty = not achieved)." +
			verifyLine,
		"- **Tools:** Use `goal_get` to inspect status/budgets. Use `goal_update` to mark `complete`, `blocked` (only after 3 consecutive goal turns on the exact same genuine blocker), `paused` (only if the user explicitly asks), set/update `verifyCmd`, or adjust time/cost/context/token budgets when the user asks.",
		"</active_goal>",
	].join("\n");
}

/**
 * Build the Codex-style continuation message injected on `agent_before_settle`
 * when the turn ended normally while a goal is still active.
 */
export function buildGoalContinuationPrompt(
	goal: GoalState,
	metrics: GoalRuntimeMetrics = {},
): string {
	const budgetEval = evaluateGoalBudgets(goal, metrics);
	const usageSummary = formatGoalUsageSummary(goal, metrics);

	const header = budgetEval.anyExceeded
		? `Goal budget reached (${budgetEval.exceededReasons.join(", ")}). Wrap up cleanly on this turn, verify what is complete vs remaining, and report clearly (call \`goal_update({ status: "complete" })\` if done, or summarize remaining work clearly).`
		: `Continue working on the active goal (${usageSummary}).`;

	const verifyHint = goal.verifyCmd
		? `\n- Run the required verification command (\`${goal.verifyCmd}\`) against the current workspace before marking complete.`
		: "";

	return [
		header,
		"",
		"<untrusted_objective>",
		goal.objective,
		"</untrusted_objective>",
		"",
		"Checklist for this continuation turn:",
		"- Treat the current workspace and live external state as authoritative — inspect before relying on earlier assumptions.",
		"- Make concrete forward progress (or poll/check a live background handle if waiting on one) and update `statusbar` to reflect the current phase.",
		"- Do not shrink or substitute an easier goal. Do not ask the user routine check-in questions.",
		"- Only call `goal_update({ status: \"complete\", summary: \"...\" })` after a full completion audit verifying every requirement against current evidence." +
			verifyHint,
		"- If you are genuinely stuck on the exact same blocker across 3 consecutive goal turns, call `goal_update({ status: \"blocked\", blocker: \"...\" })` and consider notifying the user via Hark if human intervention is needed.",
	].join("\n");
}

/**
 * Compact one-line summary for footer / notifications.
 */
export function formatGoalBadge(
	goal: GoalState,
	maxObjectiveChars = 36,
	metrics: GoalRuntimeMetrics = {},
): string {
	const snippet = goal.objective.replace(/\s+/g, " ").trim();
	const short =
		snippet.length > maxObjectiveChars
			? `${snippet.slice(0, maxObjectiveChars - 1)}…`
			: snippet;

	const budgetParts: string[] = [];
	const now = metrics.nowMs ?? Date.now();
	const elapsedMs = Math.max(0, (goal.endedAt ?? now) - goal.createdAt);
	if (goal.timeBudgetMs) {
		budgetParts.push(`${formatGoalDuration(elapsedMs)}/${formatGoalDuration(goal.timeBudgetMs)}`);
	}
	if (goal.costBudgetUsd) {
		budgetParts.push(`${formatCostUsd(goal.costUsedUsd ?? 0)}/${formatCostUsd(goal.costBudgetUsd)}`);
	}
	if (goal.contextBudgetPct && typeof metrics.contextPct === "number") {
		budgetParts.push(`${Math.round(metrics.contextPct)}%/${goal.contextBudgetPct}%ctx`);
	}
	if (goal.tokenBudget) {
		budgetParts.push(`${formatTokensCompact(goal.tokensUsed ?? 0)}/${formatTokensCompact(goal.tokenBudget)}`);
	}

	const meta = budgetParts.length > 0 ? budgetParts.join(" ") : formatGoalDuration(elapsedMs);
	return `goal(${goal.status}·${meta}): ${short}`;
}
