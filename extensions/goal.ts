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
 * - `/goal [--verify "<cmd>"] [--max-turns N] [--budget 500k] <objective>`
 *   Starts a persistent goal (saved in the session JSONL so `/reload` & `--session` resume preserve it)
 *   and kicks off execution.
 * - `/goal status | pause | resume | done [note] | clear | help`
 * - `before_agent_start`: appends `<active_goal>` operating contract to the system prompt.
 * - `agent_before_settle`: while `status === "active"` and the turn completed cleanly
 *   (and did not just ask the user `ask_questions` and wasn't aborted), injects a
 *   Codex-style continuation prompt and returns `{ continue: true }` until the agent
 *   calls `goal_update({ status: "complete" | "blocked" | "paused" })` or hits `--max-turns`.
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
	formatGoalBadge,
	formatGoalDuration,
	formatTokensCompact,
	GOAL_ENTRY_TYPE,
	type GoalState,
	MAX_OBJECTIVE_CHARS,
	parseGoalCommand,
	validateGoalTransition,
} from "../lib/goal-core.ts";

const GOAL_CONTINUATION_TYPE = "goal-continuation";
const GOAL_STATUS_KEY = "goal-mode";

const GoalUpdateParams = Type.Object({
	status: Type.Union([
		Type.Literal("complete"),
		Type.Literal("blocked"),
		Type.Literal("paused"),
	]),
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
});

const GoalCreateParams = Type.Object({
	objective: Type.String({
		description:
			"Explicit persistent objective requested by the user (max 4,000 chars). Only call when the user explicitly asks to start a goal.",
	}),
	verifyCmd: Type.Optional(
		Type.String({
			description: "Optional shell command that must pass during completion audit.",
		}),
	),
	maxTurns: Type.Optional(
		Type.Number({
			minimum: 1,
			description: "Optional maximum number of automatic continuation turns.",
		}),
	),
	tokenBudget: Type.Optional(
		Type.Number({
			minimum: 1000,
			description: "Optional soft token budget (only set when the user explicitly requests one).",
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
				if (typeof d.id === "string" && typeof d.objective === "string" && typeof d.status === "string") {
					return d as GoalState;
				}
			}
		}
	} catch {
		// ignore malformed session history
	}
	return undefined;
}

export default function goalExtension(pi: ExtensionAPI) {
	let goal: GoalState | undefined;
	let calledAskQuestionsThisRun = false;
	let calledGoalUpdateThisRun = false;
	let lastRunTokens = 0;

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
		const badge = formatGoalBadge(goal, 34);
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
		const details = message.details as { turn?: number; maxTurns?: number } | undefined;
		const label = details?.turn
			? `goal continuation · turn ${details.turn}${details.maxTurns ? `/${details.maxTurns}` : ""}`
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
		calledGoalUpdateThisRun = false;
	});

	pi.on("tool_call", (event) => {
		if (event.toolName === "ask_questions") {
			calledAskQuestionsThisRun = true;
		}
		if (event.toolName === "goal_update") {
			calledGoalUpdateThisRun = true;
		}
	});

	pi.on("turn_end", (event) => {
		if (!goal || goal.status !== "active") return;
		const usage = (event.message as { usage?: { totalTokens?: number; input?: number; output?: number } } | undefined)?.usage;
		const delta =
			typeof usage?.totalTokens === "number"
				? usage.totalTokens
				: (usage?.input ?? 0) + (usage?.output ?? 0);
		if (delta > 0) {
			lastRunTokens += delta;
			goal.tokensUsed += delta;
			goal.updatedAt = Date.now();
		}
	});

	pi.on("before_agent_start", (event) => {
		if (!goal || goal.status !== "active") return;
		const addendum = buildGoalSystemAddendum(goal, Date.now());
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

		// Check max-turns cap
		if (typeof goal.maxTurns === "number" && goal.maxTurns > 0 && goal.turnsUsed >= goal.maxTurns) {
			goal.status = "paused";
			goal.updatedAt = Date.now();
			persistGoal(goal);
			syncStatus(ctx);
			emitStatusbar({
				action: "error",
				label: "Goal",
				activity: `Paused at max turns (${goal.turnsUsed}/${goal.maxTurns}) — run /goal resume to continue`,
			});
			if (ctx.hasUI) {
				ctx.ui.notify(
					`Goal reached max turns (${goal.turnsUsed}/${goal.maxTurns}) and paused. Run /goal resume to continue.`,
					"warning",
				);
			}
			return;
		}

		// Advance continuation turn
		goal.turnsUsed += 1;
		goal.updatedAt = Date.now();
		persistGoal(goal);
		syncStatus(ctx);

		const prompt = buildGoalContinuationPrompt(goal, Date.now());
		pi.sendMessage({
			customType: GOAL_CONTINUATION_TYPE,
			content: prompt,
			display: true,
			details: {
				goalId: goal.id,
				turn: goal.turnsUsed,
				maxTurns: goal.maxTurns,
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
			"Inspect the current persistent /goal objective, status, turn count, elapsed time, verification command, and token usage.",
		parameters: Type.Object({}),
		async execute() {
			if (!goal) {
				return {
					content: [{ type: "text", text: "No active or saved goal in this session." }],
					details: { goal: null },
				};
			}
			const elapsed = formatGoalDuration((goal.endedAt ?? Date.now()) - goal.createdAt);
			const lines = [
				`Goal (${goal.status}) · id=${goal.id}`,
				`Objective: ${goal.objective}`,
				`Elapsed: ${elapsed} · Continuation turns: ${goal.turnsUsed}${goal.maxTurns ? `/${goal.maxTurns}` : ""}`,
				`Tokens used: ${formatTokensCompact(goal.tokensUsed)}${goal.tokenBudget ? ` / ${formatTokensCompact(goal.tokenBudget)}` : ""}`,
			];
			if (goal.verifyCmd) lines.push(`Verify command: ${goal.verifyCmd}`);
			if (goal.consecutiveBlockerTurns > 0 && goal.lastBlocker) {
				lines.push(
					`Blocker streak: ${goal.consecutiveBlockerTurns}/${BLOCKED_MIN_CONSECUTIVE_TURNS} (${goal.lastBlocker})`,
				);
			}
			if (goal.summary) lines.push(`Summary: ${goal.summary}`);
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { goal },
			};
		},
	});

	pi.registerTool({
		name: "goal_create",
		label: "Goal Create",
		description:
			"Create a persistent goal ONLY when the user explicitly requests one. Fails if an unfinished goal already exists.",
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
			const created = createGoalState({
				id: crypto.randomUUID().slice(0, 8),
				objective,
				verifyCmd: params.verifyCmd,
				maxTurns: params.maxTurns,
				tokenBudget: params.tokenBudget,
			});
			persistGoal(created);
			syncStatus(ctx);
			emitStatusbar({
				action: "start",
				label: "Goal",
				activity: objective.slice(0, 80),
			});
			return {
				content: [
					{
						type: "text",
						text: `Goal started (${created.id}): ${created.objective}`,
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
			"Update the active goal's lifecycle status: 'complete' (only after verifying all requirements against current evidence), 'blocked' (only after 3 consecutive goal turns on the same genuine blocker), or 'paused' (only if the user explicitly asked to pause).",
		parameters: GoalUpdateParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!goal) {
				return {
					content: [{ type: "text", text: "No active goal to update." }],
					isError: true,
					details: {},
				};
			}

			// Track blocker streak even if the 3-turn gate rejects marking 'blocked' yet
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
				const elapsed = formatGoalDuration(goal.endedAt - goal.createdAt);
				return {
					content: [
						{
							type: "text",
							text: `Goal completed in ${elapsed} (${goal.turnsUsed} continuation turns, ${formatTokensCompact(goal.tokensUsed)} tokens).${params.summary ? ` ${params.summary}` : ""}`,
						},
					],
					details: { goal },
				};
			}

			// paused
			persistGoal(goal);
			syncStatus(ctx);
			emitStatusbar({
				action: "clear",
			});
			return {
				content: [{ type: "text", text: "Goal paused. User can resume with /goal resume." }],
				details: { goal },
			};
		},
	});

	// ── /goal slash command ────────────────────────────────────────────────────

	pi.registerCommand("goal", {
		description:
			"Persistent autonomous goal mode (/goal [--verify \"<cmd>\"] [--max-turns N] [--budget 500k] <objective> | status | pause | resume | done | clear)",
		handler: async (rawArgs, ctx) => {
			const parsed = parseGoalCommand(rawArgs);

			if (parsed.subcommand === "help") {
				ctx.ui.notify(
					[
						"/goal <objective>                    Start a persistent autonomous goal",
						'/goal --verify "<cmd>" <objective>   Require <cmd> to pass before completion',
						"/goal --max-turns N <objective>      Cap auto-continuation turns",
						"/goal --budget 500k <objective>      Soft token budget before wrap-up",
						"/goal status                         Inspect current goal",
						"/goal pause | resume                 Pause or resume the goal",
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
				const elapsed = formatGoalDuration((goal.endedAt ?? Date.now()) - goal.createdAt);
				ctx.ui.notify(
					`Goal [${goal.status}] (${elapsed}, turns ${goal.turnsUsed}${goal.maxTurns ? `/${goal.maxTurns}` : ""}, ${formatTokensCompact(goal.tokensUsed)} tok): ${goal.objective}`,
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
				maxTurns: parsed.maxTurns,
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
