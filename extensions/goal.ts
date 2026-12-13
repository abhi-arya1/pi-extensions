/**
 * Persistent `/goal` Mode Extension for Pi
 *
 * Inspired by Codex's `/goal` persistent objective loop (`codex-rs/ext/goal`),
 * designed to work hand-in-hand with:
 * - `statusbar.ts` (live tqdm progress bar — updated via `statusbar:set` event bus
 *   and by the agent via the `statusbar` tool)
 * - `ask_questions` (upfront clarification when a goal starts with genuine ambiguity,
 *   then rare/zero interruption during execution)
 * - Hark (model-level guidance only — the extension never auto-notifies; the agent
 *   decides intelligently when a completion/blocker/milestone warrants a Hark ping)
 *
 * Lifecycle:
 * - `/goal [--verify "<cmd>"] [--time 30m] [--cost $5] [--context 80%] [--tokens 500k] [--budget <val>] <objective>`
 *   Starts a persistent goal (saved in the session JSONL so `/reload` & `--session` resume preserve it)
 *   and kicks off execution.
 * - `/goal status | pause | resume | done [note] | clear | help`
 * - `goal_create`: lets the model kick off a persistent goal ONLY when the user explicitly asks.
 * - `goal_update`: lets the model mark `complete` / `blocked` / `paused`, set/update `verifyCmd`,
 *   or adjust time / cost / context / token budgets for the user.
 * - `before_agent_start`: appends `<active_goal>` operating contract to the system prompt.
 * - `agent_before_settle`: while `status === "active"` and the turn completed cleanly
 *   (and did not just ask the user `ask_questions` and wasn't aborted), injects a
 *   Codex-style continuation prompt and returns `{ continue: true }` until the agent
 *   calls `goal_update({ status: "complete" | "blocked" | "paused" })` or exhausts a budget
 *   (which triggers one clean wrap-up turn, then pauses if still active).
 * - Escape / Ctrl+C (`agent_settled` with `aborted: true`): pauses the goal so the
 *   user is always in control; `/goal resume` continues cleanly.
 */

import crypto from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "@sinclair/typebox";
import {
	BLOCKED_MIN_CONSECUTIVE_TURNS,
	buildGoalContinuationPrompt,
	buildGoalSystemAddendum,
	createGoalState,
	evaluateGoalBudgets,
	formatCostUsd,
	formatGoalBadge,
	formatGoalDuration,
	formatGoalUsageSummary,
	formatTokensCompact,
	GOAL_ENTRY_TYPE,
	type GoalRuntimeMetrics,
	type GoalState,
	MAX_OBJECTIVE_CHARS,
	parseCompactTokenCount,
	parseContextPct,
	parseCostUsd,
	parseDurationMs,
	parseGoalCommand,
	validateGoalTransition,
} from "../lib/goal-core.ts";

const GOAL_CONTINUATION_TYPE = "goal-continuation";
const GOAL_STATUS_KEY = "goal-mode";

const GoalCreateParams = Type.Object({
	objective: Type.String({
		description:
			"Explicit persistent objective requested by the user (max 4,000 chars). ONLY call when the user explicitly asks to start a goal — never infer or auto-start a goal on your own.",
	}),
	verifyCmd: Type.Optional(
		Type.String({
			description: "Optional shell command that must pass during completion audit.",
		}),
	),
	timeBudget: Type.Optional(
		Type.String({
			description: "Optional soft wall-clock time budget (e.g. '30m', '1h30m', '90s').",
		}),
	),
	costBudgetUsd: Type.Optional(
		Type.Number({
			minimum: 0.01,
			description: "Optional soft USD cost budget for this goal (e.g. 5 or 2.5).",
		}),
	),
	contextBudgetPct: Type.Optional(
		Type.Number({
			minimum: 1,
			maximum: 100,
			description: "Optional soft context window utilization budget in percent (1..100, e.g. 80).",
		}),
	),
	tokenBudget: Type.Optional(
		Type.Number({
			minimum: 1000,
			description: "Optional soft cumulative token budget (e.g. 500000).",
		}),
	),
});

const GoalUpdateParams = Type.Object({
	status: Type.Optional(
		Type.Union([
			Type.Literal("complete"),
			Type.Literal("blocked"),
			Type.Literal("paused"),
		], {
			description:
				"Optional lifecycle transition: 'complete' (only after verifying all requirements against current evidence), 'blocked' (only after 3 consecutive goal turns on the same genuine blocker), or 'paused' (only if the user explicitly asked to pause). Omit when only updating verifyCmd or budgets.",
		}),
	),
	summary: Type.Optional(
		Type.String({
			description: "Concise summary of verified completion evidence or current state.",
		}),
	),
	blocker: Type.Optional(
		Type.String({
			description:
				"Required when status='blocked' (or to record a blocker turn). Exact description of the blocker.",
		}),
	),
	verifyCmd: Type.Optional(
		Type.String({
			description:
				"Set or update the shell verification command for this goal (pass empty string '' to clear).",
		}),
	),
	timeBudget: Type.Optional(
		Type.String({
			description:
				"Set or adjust the soft wall-clock time budget (e.g. '45m', '2h', or '' / 'none' to clear).",
		}),
	),
	costBudgetUsd: Type.Optional(
		Type.Number({
			minimum: 0,
			description:
				"Set or adjust the soft USD cost budget (pass 0 to clear).",
		}),
	),
	contextBudgetPct: Type.Optional(
		Type.Number({
			minimum: 0,
			maximum: 100,
			description:
				"Set or adjust the soft context window percentage budget (1..100, pass 0 to clear).",
		}),
	),
	tokenBudget: Type.Optional(
		Type.Number({
			minimum: 0,
			description:
				"Set or adjust the soft cumulative token budget (pass 0 to clear).",
		}),
	),
});

function loadLatestGoalFromSession(ctx: ExtensionContext): GoalState | undefined {
	try {
		const entries = ctx.sessionManager.getEntries() as Array<{
			type?: string;
			customType?: string;
			data?: unknown;
		}>;
		for (let i = entries.length - 1; i >= 0; i--) {
			const e = entries[i];
			if (e?.type === "custom" && e.customType === GOAL_ENTRY_TYPE) {
				if (e.data === null || e.data === undefined) return undefined;
				const d = e.data as Partial<GoalState>;
				if (
					typeof d.id === "string" &&
					typeof d.objective === "string" &&
					typeof d.status === "string"
				) {
					return {
						...d,
						turnsUsed: typeof d.turnsUsed === "number" ? d.turnsUsed : 0,
						consecutiveBlockerTurns:
							typeof d.consecutiveBlockerTurns === "number" ? d.consecutiveBlockerTurns : 0,
						tokensUsed: typeof d.tokensUsed === "number" ? d.tokensUsed : 0,
						costUsedUsd: typeof d.costUsedUsd === "number" ? d.costUsedUsd : 0,
					} as GoalState;
				}
			}
		}
	} catch {
		// ignore malformed session history
	}
	return undefined;
}

function getLiveMetrics(ctx: ExtensionContext | undefined, nowMs = Date.now()): GoalRuntimeMetrics {
	let contextPct: number | null = null;
	try {
		const cu = ctx?.getContextUsage?.();
		if (cu && typeof cu.percent === "number" && Number.isFinite(cu.percent)) {
			contextPct = cu.percent;
		}
	} catch {
		// ignore if context usage unavailable
	}
	return { nowMs, contextPct };
}

export default function goalExtension(pi: ExtensionAPI) {
	let goal: GoalState | undefined;
	let calledAskQuestionsThisRun = false;

	const persistGoal = (next: GoalState | undefined): void => {
		goal = next;
		try {
			pi.appendEntry(GOAL_ENTRY_TYPE, next ?? null);
		} catch {
			// session may not be ready yet
		}
	};

	const syncStatus = (ctx: ExtensionContext | undefined): void => {
		if (!ctx?.hasUI) return;
		if (!goal || goal.status === "complete" || goal.status === "cancelled") {
			ctx.ui.setStatus(GOAL_STATUS_KEY, undefined);
			return;
		}
		const theme = ctx.ui.theme;
		const badge = formatGoalBadge(goal, 34, getLiveMetrics(ctx));
		const color =
			goal.status === "active"
				? "accent"
				: goal.status === "blocked"
					? "error"
					: "warning";
		ctx.ui.setStatus(GOAL_STATUS_KEY, theme.fg(color, `◎ ${badge}`));
	};

	const emitStatusbar = (payload: {
		action: "start" | "update" | "finish" | "error" | "clear";
		label?: string;
		activity?: string;
		current?: number;
		total?: number;
	}): void => {
		pi.events.emit("statusbar:set", { ...payload, owner: "goal" });
	};

	// Compact custom message renderer for injected continuation turns
	pi.registerMessageRenderer(GOAL_CONTINUATION_TYPE, (message, _options, theme) => {
		const details = message.details as { turn?: number; wrapUp?: boolean } | undefined;
		const label = details?.wrapUp
			? `goal wrap-up · budget reached`
			: details?.turn
				? `goal continuation · #${details.turn}`
				: "goal continuation";
		return new Text(theme.fg("dim", `  ◎ ${label}`), 0, 0);
	});

	// ── Session & turn lifecycle ───────────────────────────────────────────────

	pi.on("session_start", (_event, ctx) => {
		goal = loadLatestGoalFromSession(ctx);
		syncStatus(ctx);
	});

	pi.on("session_shutdown", () => {
		// Leave persisted goal state intact in the session JSONL so --session resume picks it up.
	});

	pi.on("agent_start", () => {
		calledAskQuestionsThisRun = false;
	});

	pi.on("tool_call", (event) => {
		if (event.toolName === "ask_questions") {
			calledAskQuestionsThisRun = true;
		}
	});

	pi.on("turn_end", (event, ctx) => {
		if (!goal || goal.status !== "active") return;
		const usage = (
			event.message as
				| {
						usage?: {
							totalTokens?: number;
							input?: number;
							output?: number;
							cost?: { total?: number };
						};
				  }
				| undefined
		)?.usage;
		const tokenDelta =
			typeof usage?.totalTokens === "number"
				? usage.totalTokens
				: (usage?.input ?? 0) + (usage?.output ?? 0);
		const costDelta = Number(usage?.cost?.total ?? 0);

		let changed = false;
		if (tokenDelta > 0) {
			goal.tokensUsed = (goal.tokensUsed ?? 0) + tokenDelta;
			changed = true;
		}
		if (Number.isFinite(costDelta) && costDelta > 0) {
			goal.costUsedUsd = (goal.costUsedUsd ?? 0) + costDelta;
			changed = true;
		}
		if (changed) {
			goal.updatedAt = Date.now();
			syncStatus(ctx);
		}
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (!goal || goal.status !== "active") return;
		const addendum = buildGoalSystemAddendum(goal, getLiveMetrics(ctx));
		return {
			systemPrompt: `${event.systemPrompt}\n\n${addendum}`,
		};
	});

	pi.on("agent_before_settle", (event, ctx) => {
		if (!goal || goal.status !== "active") return;
		if (!event.canContinue) return;
		if (event.outcome !== "completed") return;
		// If the agent explicitly asked the user clarifying questions this run, yield cleanly
		// so the user can answer (don't steamroll upfront questions).
		if (calledAskQuestionsThisRun) return;
		// If the user already queued steering/follow-up input, let that run first.
		if (ctx.hasPendingMessages()) return;

		const metrics = getLiveMetrics(ctx);
		const budgetEval = evaluateGoalBudgets(goal, metrics);

		// If a budget was already exceeded and we already gave the agent its wrap-up turn,
		// pause the goal cleanly so it doesn't loop forever past budget.
		if (budgetEval.anyExceeded && goal.budgetWrapUpSent) {
			goal.status = "paused";
			goal.updatedAt = Date.now();
			persistGoal(goal);
			syncStatus(ctx);
			emitStatusbar({
				action: "error",
				label: "Goal",
				activity: `Paused at budget (${budgetEval.exceededReasons.join(", ")}) — /goal resume to continue`,
			});
			if (ctx.hasUI) {
				ctx.ui.notify(
					`Goal reached budget (${budgetEval.exceededReasons.join(", ")}) and paused after wrap-up. Adjust budget or run /goal resume to continue.`,
					"warning",
				);
			}
			return;
		}

		// Advance continuation turn (if budget exceeded for the first time, mark wrap-up sent)
		goal.turnsUsed += 1;
		if (budgetEval.anyExceeded) {
			goal.budgetWrapUpSent = true;
		}
		goal.updatedAt = Date.now();
		persistGoal(goal);
		syncStatus(ctx);

		const prompt = buildGoalContinuationPrompt(goal, metrics);
		pi.sendMessage({
			customType: GOAL_CONTINUATION_TYPE,
			content: prompt,
			display: true,
			details: {
				goalId: goal.id,
				turn: goal.turnsUsed,
				wrapUp: budgetEval.anyExceeded,
			},
		});

		return { continue: true };
	});

	pi.on("agent_settled", (event, ctx) => {
		if (!goal) return;
		if (event.aborted && goal.status === "active") {
			goal.status = "paused";
			goal.updatedAt = Date.now();
			persistGoal(goal);
			syncStatus(ctx);
			if (ctx.hasUI) {
				ctx.ui.notify(
					"Goal paused on interrupt. Run /goal resume to continue, or /goal clear to drop it.",
					"info",
				);
			}
		} else {
			syncStatus(ctx);
		}
	});

	// ── Agent tools: goal_get, goal_create, goal_update ────────────────────────

	pi.registerTool({
		name: "goal_get",
		label: "Goal Status",
		description:
			"Inspect the current persistent /goal objective, status, verification command, and live time/cost/context/token budgets.",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			if (!goal) {
				return {
					content: [{ type: "text", text: "No active or saved goal in this session." }],
					details: { goal: null },
				};
			}
			const metrics = getLiveMetrics(ctx);
			const usage = formatGoalUsageSummary(goal, metrics);
			const budgetEval = evaluateGoalBudgets(goal, metrics);
			const lines = [
				`Goal (${goal.status}) · id=${goal.id}`,
				`Objective: ${goal.objective}`,
				`Usage: ${usage}`,
			];
			if (goal.verifyCmd) lines.push(`Verify command: ${goal.verifyCmd}`);
			if (budgetEval.anyExceeded) {
				lines.push(`Budgets exceeded: ${budgetEval.exceededReasons.join(", ")}`);
			}
			if (goal.consecutiveBlockerTurns > 0 && goal.lastBlocker) {
				lines.push(
					`Blocker streak: ${goal.consecutiveBlockerTurns}/${BLOCKED_MIN_CONSECUTIVE_TURNS} (${goal.lastBlocker})`,
				);
			}
			if (goal.summary) lines.push(`Summary: ${goal.summary}`);
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { goal, budgetEval },
			};
		},
	});

	pi.registerTool({
		name: "goal_create",
		label: "Goal Create",
		description:
			"Kick off a persistent /goal ONLY when the user explicitly requests starting a goal (never infer or auto-start a goal unprompted). Fails if an unfinished goal already exists.",
		parameters: GoalCreateParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (goal && (goal.status === "active" || goal.status === "paused")) {
				return {
					content: [
						{
							type: "text",
							text: `An unfinished goal already exists (status=${goal.status}): "${goal.objective}". Complete or clear it first.`,
						},
					],
					isError: true,
					details: { goal },
				};
			}
			const objective = params.objective.trim();
			if (!objective) {
				return {
					content: [{ type: "text", text: "Objective cannot be empty." }],
					isError: true,
					details: {},
				};
			}
			if (objective.length > MAX_OBJECTIVE_CHARS) {
				return {
					content: [
						{
							type: "text",
							text: `Objective is ${objective.length} chars (max ${MAX_OBJECTIVE_CHARS}). Put detailed specs in a file and reference it in the objective.`,
						},
					],
					isError: true,
					details: {},
				};
			}

			let timeBudgetMs: number | undefined;
			if (params.timeBudget) {
				timeBudgetMs = parseDurationMs(params.timeBudget);
				if (timeBudgetMs === undefined) {
					return {
						content: [
							{
								type: "text",
								text: `Invalid timeBudget "${params.timeBudget}". Use formats like '30m', '1h30m', or '90s'.`,
							},
						],
						isError: true,
						details: {},
					};
				}
			}

			const created = createGoalState({
				id: crypto.randomUUID().slice(0, 8),
				objective,
				verifyCmd: params.verifyCmd,
				timeBudgetMs,
				costBudgetUsd: params.costBudgetUsd,
				contextBudgetPct: params.contextBudgetPct,
				tokenBudget: params.tokenBudget,
			});
			persistGoal(created);
			syncStatus(ctx);
			emitStatusbar({
				action: "start",
				label: "Goal",
				activity: objective.slice(0, 80),
			});
			const usage = formatGoalUsageSummary(created, getLiveMetrics(ctx));
			return {
				content: [
					{
						type: "text",
						text: `Goal started (${created.id}): ${created.objective}\n${usage}${created.verifyCmd ? `\nVerify: ${created.verifyCmd}` : ""}`,
					},
				],
				details: { goal: created },
			};
		},
	});

	pi.registerTool({
		name: "goal_update",
		label: "Goal Update",
		description:
			"Update the active goal: set/clear verifyCmd, adjust time/cost/context/token budgets for the user, or transition status ('complete' after full verification, 'blocked' after 3 consecutive turns on the same blocker, or 'paused' if explicitly requested).",
		parameters: GoalUpdateParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!goal) {
				return {
					content: [{ type: "text", text: "No active goal to update." }],
					isError: true,
					details: {},
				};
			}

			const updates: string[] = [];

			// 1. Apply verifier / budget adjustments (allowed while active or paused)
			if (params.verifyCmd !== undefined) {
				const trimmed = params.verifyCmd.trim();
				goal.verifyCmd = trimmed || undefined;
				updates.push(trimmed ? `verifyCmd="${trimmed}"` : "verifyCmd cleared");
			}

			if (params.timeBudget !== undefined) {
				const raw = params.timeBudget.trim();
				if (!raw || raw.toLowerCase() === "none" || raw === "0") {
					goal.timeBudgetMs = undefined;
					goal.budgetWrapUpSent = false;
					updates.push("timeBudget cleared");
				} else {
					const ms = parseDurationMs(raw);
					if (ms === undefined) {
						return {
							content: [
								{
									type: "text",
									text: `Invalid timeBudget "${params.timeBudget}". Use e.g. '30m', '1h30m', '90s', or '' to clear.`,
								},
							],
							isError: true,
							details: { goal },
						};
					}
					goal.timeBudgetMs = ms;
					goal.budgetWrapUpSent = false;
					updates.push(`timeBudget=${formatGoalDuration(ms)}`);
				}
			}

			if (params.costBudgetUsd !== undefined) {
				if (params.costBudgetUsd <= 0) {
					goal.costBudgetUsd = undefined;
					goal.budgetWrapUpSent = false;
					updates.push("costBudget cleared");
				} else {
					goal.costBudgetUsd = params.costBudgetUsd;
					goal.budgetWrapUpSent = false;
					updates.push(`costBudget=${formatCostUsd(params.costBudgetUsd)}`);
				}
			}

			if (params.contextBudgetPct !== undefined) {
				if (params.contextBudgetPct <= 0) {
					goal.contextBudgetPct = undefined;
					goal.budgetWrapUpSent = false;
					updates.push("contextBudget cleared");
				} else {
					goal.contextBudgetPct = params.contextBudgetPct;
					goal.budgetWrapUpSent = false;
					updates.push(`contextBudget=${params.contextBudgetPct}%`);
				}
			}

			if (params.tokenBudget !== undefined) {
				if (params.tokenBudget <= 0) {
					goal.tokenBudget = undefined;
					goal.budgetWrapUpSent = false;
					updates.push("tokenBudget cleared");
				} else {
					goal.tokenBudget = Math.round(params.tokenBudget);
					goal.budgetWrapUpSent = false;
					updates.push(`tokenBudget=${formatTokensCompact(goal.tokenBudget)}`);
				}
			}

			if (params.summary && !params.status) {
				goal.summary = params.summary;
				updates.push("summary updated");
			}

			// If no status transition requested, save config updates and return
			if (!params.status) {
				if (updates.length === 0) {
					return {
						content: [
							{
								type: "text",
								text: "No changes provided. Specify status, verifyCmd, or a budget field.",
							},
						],
						isError: true,
						details: { goal },
					};
				}
				goal.updatedAt = Date.now();
				persistGoal(goal);
				syncStatus(ctx);
				return {
					content: [
						{
							type: "text",
							text: `Goal updated (${updates.join(", ")}). ${formatGoalUsageSummary(goal, getLiveMetrics(ctx))}`,
						},
					],
					details: { goal },
				};
			}

			// 2. Status transitions
			if (params.status === "blocked") {
				const reason = (params.blocker ?? params.summary ?? "").trim();
				if (!reason) {
					return {
						content: [
							{
								type: "text",
								text: "Provide a concrete `blocker` description when attempting to mark a goal blocked.",
							},
						],
						isError: true,
						details: { goal },
					};
				}
				const check = validateGoalTransition(goal, "blocked", reason);
				const same =
					Boolean(goal.lastBlocker) &&
					goal.lastBlocker!.trim().toLowerCase() === reason.toLowerCase();
				goal.consecutiveBlockerTurns = same ? goal.consecutiveBlockerTurns + 1 : 1;
				goal.lastBlocker = reason;
				goal.updatedAt = Date.now();
				if (!check.ok) {
					persistGoal(goal);
					syncStatus(ctx);
					return {
						content: [{ type: "text", text: check.error }],
						isError: true,
						details: { goal },
					};
				}
				goal.status = "blocked";
				goal.endedAt = Date.now();
				if (params.summary) goal.summary = params.summary;
				persistGoal(goal);
				syncStatus(ctx);
				emitStatusbar({
					action: "error",
					label: "Goal blocked",
					activity: reason.slice(0, 80),
				});
				return {
					content: [
						{
							type: "text",
							text: `Goal marked blocked after ${goal.consecutiveBlockerTurns} consecutive turns: ${reason}`,
						},
					],
					details: { goal },
				};
			}

			const check = validateGoalTransition(goal, params.status);
			if (!check.ok) {
				return {
					content: [{ type: "text", text: check.error }],
					isError: true,
					details: { goal },
				};
			}

			goal.status = params.status;
			goal.updatedAt = Date.now();
			if (params.summary) goal.summary = params.summary;

			if (params.status === "complete") {
				goal.endedAt = Date.now();
				persistGoal(goal);
				syncStatus(ctx);
				emitStatusbar({
					action: "finish",
					label: "Goal complete",
					activity: (params.summary ?? goal.objective).slice(0, 80),
				});
				const usage = formatGoalUsageSummary(goal, getLiveMetrics(ctx, goal.endedAt));
				return {
					content: [
						{
							type: "text",
							text: `Goal completed (${usage}).${params.summary ? ` ${params.summary}` : ""}`,
						},
					],
					details: { goal },
				};
			}

			// paused
			persistGoal(goal);
			syncStatus(ctx);
			emitStatusbar({ action: "clear" });
			return {
				content: [{ type: "text", text: "Goal paused. User can resume with /goal resume." }],
				details: { goal },
			};
		},
	});

	// ── /goal slash command ────────────────────────────────────────────────────

	pi.registerCommand("goal", {
		description:
			"Persistent autonomous goal mode (/goal [--verify \"<cmd>\"] [--time 30m] [--cost $5] [--context 80%] [--tokens 500k] <objective> | status | pause | resume | done | clear)",
		handler: async (rawArgs, ctx) => {
			const parsed = parseGoalCommand(rawArgs);

			if (parsed.subcommand === "help") {
				ctx.ui.notify(
					[
						"/goal <objective>                    Start a persistent autonomous goal",
						'/goal --verify "<cmd>" <objective>   Require <cmd> to pass before completion',
						"/goal --time 30m <objective>         Soft wall-clock time budget (e.g. 90s, 30m, 1h30m)",
						"/goal --cost $5 <objective>          Soft USD cost budget (e.g. $5, 2.50)",
						"/goal --context 80% <objective>      Soft context window % budget (1..100%)",
						"/goal --tokens 500k <objective>      Soft token budget (e.g. 500k, 1.5M)",
						"/goal --budget <val> <objective>     Smart shorthand ($5 | 30m | 80% | 500k)",
						"/goal status                         Inspect current goal & budgets",
						"/goal pause | resume [note]          Pause or resume the goal",
						"/goal done [note]                    Mark current goal complete",
						"/goal clear                          Cancel and clear current goal",
					].join("\n"),
					"info",
				);
				return;
			}

			if (parsed.subcommand === "status") {
				if (!goal) {
					ctx.ui.notify("No active goal. Start one with: /goal <objective>", "info");
					return;
				}
				const usage = formatGoalUsageSummary(goal, getLiveMetrics(ctx));
				ctx.ui.notify(
					`Goal [${goal.status}] (${usage}${goal.verifyCmd ? ` · verify: ${goal.verifyCmd}` : ""}): ${goal.objective}`,
					"info",
				);
				return;
			}

			if (parsed.subcommand === "pause") {
				if (!goal || goal.status !== "active") {
					ctx.ui.notify("No active goal to pause.", "warning");
					return;
				}
				goal.status = "paused";
				goal.updatedAt = Date.now();
				persistGoal(goal);
				syncStatus(ctx);
				emitStatusbar({ action: "clear" });
				ctx.ui.notify("Goal paused. Run /goal resume to continue.", "info");
				return;
			}

			if (parsed.subcommand === "resume") {
				if (!goal || (goal.status !== "paused" && goal.status !== "blocked")) {
					ctx.ui.notify("No paused or blocked goal to resume.", "warning");
					return;
				}
				goal.status = "active";
				goal.consecutiveBlockerTurns = 0;
				goal.lastBlocker = undefined;
				goal.budgetWrapUpSent = false;
				goal.endedAt = undefined;
				goal.updatedAt = Date.now();
				persistGoal(goal);
				syncStatus(ctx);
				emitStatusbar({
					action: "start",
					label: "Goal",
					activity: `Resuming: ${goal.objective.slice(0, 72)}`,
				});
				const resumeMsg = parsed.note
					? `Resume the active goal with this update from the user: ${parsed.note}`
					: "Resume the active goal from the current workspace state and continue until complete.";
				pi.sendUserMessage(resumeMsg);
				return;
			}

			if (parsed.subcommand === "complete") {
				if (!goal) {
					ctx.ui.notify("No goal to mark complete.", "warning");
					return;
				}
				goal.status = "complete";
				goal.endedAt = Date.now();
				goal.updatedAt = goal.endedAt;
				if (parsed.note) goal.summary = parsed.note;
				persistGoal(goal);
				syncStatus(ctx);
				emitStatusbar({
					action: "finish",
					label: "Goal complete",
					activity: (parsed.note ?? goal.objective).slice(0, 80),
				});
				ctx.ui.notify("Goal marked complete.", "info");
				return;
			}

			if (parsed.subcommand === "clear") {
				if (!goal) {
					ctx.ui.notify("No goal to clear.", "info");
					return;
				}
				persistGoal(undefined);
				syncStatus(ctx);
				emitStatusbar({ action: "clear" });
				ctx.ui.notify("Goal cleared.", "info");
				return;
			}

			// subcommand === "start"
			const objective = parsed.objective ?? "";
			if (objective.length > MAX_OBJECTIVE_CHARS) {
				ctx.ui.notify(
					`Objective is too long (${objective.length} > ${MAX_OBJECTIVE_CHARS} chars). Put detailed specs in a file and point /goal at it.`,
					"error",
				);
				return;
			}

			const created = createGoalState({
				id: crypto.randomUUID().slice(0, 8),
				objective,
				verifyCmd: parsed.verifyCmd,
				timeBudgetMs: parsed.timeBudgetMs,
				costBudgetUsd: parsed.costBudgetUsd,
				contextBudgetPct: parsed.contextBudgetPct,
				tokenBudget: parsed.tokenBudget,
			});
			persistGoal(created);
			syncStatus(ctx);
			emitStatusbar({
				action: "start",
				label: "Goal",
				activity: objective.slice(0, 80),
			});

			const kickOff = [
				`Start working on this persistent goal:`,
				"",
				objective,
				"",
				"If anything critical is genuinely ambiguous or missing (requirements, target environment, irreversible choices), use `ask_questions` once upfront to clarify before diving in. Otherwise start executing immediately, keep `statusbar` updated as you progress, verify the final result thoroughly before calling `goal_update({ status: \"complete\" })`, and use Hark intelligently if/when a completion or blocker is worth notifying the user about.",
			].join("\n");

			pi.sendUserMessage(kickOff);
		},
	});
}
