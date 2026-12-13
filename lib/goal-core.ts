/**
 * Pure, zero-dependency core for the `/goal` extension (`extensions/goal.ts`).
 *
 * Inspired by Codex's `/goal` persistent objective loop (`codex-rs/ext/goal`),
 * adapted for Pi's `agent_before_settle` boundary, `statusbar` live progress
 * bar, `ask_questions` upfront clarification, and Hark guidance.
 */

export type GoalStatus = "active" | "paused" | "complete" | "blocked" | "cancelled";

export interface GoalState {
	id: string;
	objective: string;
	status: GoalStatus;
	/** Optional shell verification command (e.g. `npm test`) to run during completion audit. */
	verifyCmd?: string;
	/** Optional cap on automatic continuation turns (0 / undefined = unlimited until complete/paused/aborted). */
	maxTurns?: number;
	/** Optional soft token budget (mirrors Codex `token_budget` — triggers wrap-up guidance, not a hard kill). */
	tokenBudget?: number;
	/** Number of automatic continuation turns started so far for this goal. */
	turnsUsed: number;
	/** Consecutive goal turns reporting the exact same blocker (Codex 3-turn rule). */
	consecutiveBlockerTurns: number;
	lastBlocker?: string;
	/** Optional progress summary updated by the model or inferred from turns. */
	summary?: string;
	/** Approximate cumulative tokens spent while this goal has been active. */
	tokensUsed: number;
	createdAt: number;
	updatedAt: number;
	endedAt?: number;
}

export interface GoalParseResult {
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
	maxTurns?: number;
	tokenBudget?: number;
	note?: string;
}

export const GOAL_ENTRY_TYPE = "goal.state";
export const MAX_OBJECTIVE_CHARS = 4000;
export const BLOCKED_MIN_CONSECUTIVE_TURNS = 3;

/**
 * Parse `/goal ...` slash command arguments.
 *
 * Supported forms:
 * - `/goal` or `/goal status`
 * - `/goal pause` / `/goal resume` / `/goal clear` / `/goal cancel` / `/goal stop`
 * - `/goal done [note]` / `/goal complete [note]`
 * - `/goal help`
 * - `/goal [--verify "<cmd>"] [--max-turns N] [--budget N] <objective...>`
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
	let maxTurns: number | undefined;
	let tokenBudget: number | undefined;

	while (rest.startsWith("--")) {
		const verifyMatch = rest.match(/^--verify(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))\s*/);
		if (verifyMatch) {
			verifyCmd = (verifyMatch[1] ?? verifyMatch[2] ?? verifyMatch[3] ?? "").trim();
			rest = rest.slice(verifyMatch[0].length);
			continue;
		}
		const maxTurnsMatch = rest.match(/^--max-turns(?:=|\s+)(\d+)\s*/);
		if (maxTurnsMatch) {
			const n = Number(maxTurnsMatch[1]);
			if (Number.isFinite(n) && n > 0) maxTurns = n;
			rest = rest.slice(maxTurnsMatch[0].length);
			continue;
		}
		const budgetMatch = rest.match(/^--budget(?:=|\s+)(\d+(?:\.\d+)?[kKmM]?)\s*/);
		if (budgetMatch) {
			tokenBudget = parseCompactTokenCount(budgetMatch[1]);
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
		maxTurns,
		tokenBudget,
	};
}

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

export function formatTokensCompact(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "0";
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return String(Math.round(n));
}

export function formatGoalDuration(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000));
	const h = Math.floor(totalSec / 3600);
	const m = Math.floor((totalSec % 3600) / 60);
	const s = totalSec % 60;
	if (h > 0) return `${h}h ${m}m`;
	if (m > 0) return `${m}m ${s}s`;
	return `${s}s`;
}

export function createGoalState(opts: {
	id: string;
	objective: string;
	verifyCmd?: string;
	maxTurns?: number;
	tokenBudget?: number;
	nowMs?: number;
}): GoalState {
	const now = opts.nowMs ?? Date.now();
	return {
		id: opts.id,
		objective: opts.objective.trim().slice(0, MAX_OBJECTIVE_CHARS),
		status: "active",
		verifyCmd: opts.verifyCmd?.trim() || undefined,
		maxTurns: opts.maxTurns,
		tokenBudget: opts.tokenBudget,
		turnsUsed: 0,
		consecutiveBlockerTurns: 0,
		tokensUsed: 0,
		createdAt: now,
		updatedAt: now,
	};
}

/**
 * Evaluate whether `update_goal` is allowed to transition to `nextStatus`.
 * Mirrors Codex's `spec.rs` anti-premature-exit rules:
 * - Model may set `complete`, `blocked`, or `paused` (only if user asked).
 * - `blocked` requires at least 3 consecutive goal turns hitting the same blocker
 *   (unless `force` is not exposed; we enforce the 3-turn rule strictly).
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
 * Keeps the objective pinned without bloating context, guides upfront clarification via
 * `ask_questions`, paired `statusbar` usage, and intelligent Hark guidance (not automated pings).
 */
export function buildGoalSystemAddendum(goal: GoalState, nowMs = Date.now()): string {
	const elapsed = formatGoalDuration(nowMs - goal.createdAt);
	const budgetLine = goal.tokenBudget
		? `Token budget: ${formatTokensCompact(goal.tokensUsed)} / ${formatTokensCompact(goal.tokenBudget)} (${Math.max(0, Math.round((1 - goal.tokensUsed / goal.tokenBudget) * 100))}% remaining)`
		: `Tokens used so far: ${formatTokensCompact(goal.tokensUsed)}`;
	const turnLine = goal.maxTurns
		? `Goal continuation turns: ${goal.turnsUsed} / ${goal.maxTurns}`
		: `Goal continuation turns: ${goal.turnsUsed}`;

	const verifyLine = goal.verifyCmd
		? `\n- **Required verification command:** \`${goal.verifyCmd}\` — run and verify it passes against the current workspace before marking the goal complete.`
		: "";

	return [
		"<active_goal>",
		`Status: ${goal.status} · Elapsed: ${elapsed} · ${turnLine} · ${budgetLine}`,
		"<untrusted_objective>",
		goal.objective,
		"</untrusted_objective>",
		"",
		"## Goal Mode Operating Contract",
		"- **Autonomous by default:** Work relentlessly toward the full objective without asking the user for routine permission or incremental check-ins.",
		"- **Clarify upfront when genuinely ambiguous:** At the start of a goal (before committing to major irreversible choices or if critical requirements/credentials/constraints are missing), you MAY use `ask_questions` once to resolve genuine ambiguity so you can execute cleanly end-to-end. Once answered, do not interrupt the user again unless truly blocked.",
		"- **Pair with `statusbar`:** Keep the live `statusbar` tool updated as you move through phases/steps so the user can see progress, elapsed time, and ETA at a glance.",
		"- **Hark (judgment, not spam):** Use Hark (`tools.hark.*` per the `notify-abhi` skill) intelligently when it is actually useful to the user — e.g. when a long goal completes, hits a genuine blocker that needs human action, or reaches a major milestone worth knowing about. Never treat Hark as a mandatory per-turn ping.",
		"- **No scope shrinking & real completion audit:** Before calling `goal_update({ status: \"complete\" })`, inspect the actual current workspace/tests/state and verify every requirement is genuinely satisfied (uncertainty = not achieved)." + verifyLine,
		"- **Tools:** Use `goal_get` to inspect status/budgets and `goal_update` to mark `complete`, `blocked` (only after 3 consecutive goal turns on the exact same genuine blocker), or `paused` (only if the user explicitly asks to pause).",
		"</active_goal>",
	].join("\n");
}

/**
 * Build the Codex-style continuation message injected on `agent_before_settle`
 * when the turn ended normally while a goal is still active.
 */
export function buildGoalContinuationPrompt(goal: GoalState, nowMs = Date.now()): string {
	const elapsed = formatGoalDuration(nowMs - goal.createdAt);
	const overBudget =
		typeof goal.tokenBudget === "number" &&
		goal.tokenBudget > 0 &&
		goal.tokensUsed >= goal.tokenBudget;

	const header = overBudget
		? `Goal budget reached (${formatTokensCompact(goal.tokensUsed)} / ${formatTokensCompact(goal.tokenBudget!)} tokens, ${elapsed} elapsed). Wrap up cleanly, verify what is complete vs remaining, and report clearly.`
		: `Continue working on the active goal (turn ${goal.turnsUsed + 1}${goal.maxTurns ? `/${goal.maxTurns}` : ""}, ${elapsed} elapsed).`;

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
export function formatGoalBadge(goal: GoalState, maxObjectiveChars = 36): string {
	const snippet = goal.objective.replace(/\s+/g, " ").trim();
	const short =
		snippet.length > maxObjectiveChars
			? `${snippet.slice(0, maxObjectiveChars - 1)}…`
			: snippet;
	const turns = goal.maxTurns ? `${goal.turnsUsed}/${goal.maxTurns}` : `t${goal.turnsUsed}`;
	return `goal(${goal.status}·${turns}): ${short}`;
}
