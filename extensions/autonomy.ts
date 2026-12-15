import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ClassifierModel, ClassifierApi } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
	MessageRenderer,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
	AUTONOMY_EVENTS,
	type ActiveWorkItem,
	type DisarmPayload,
	type QueryActivePayload,
	type WakeSignal,
} from "../lib/autonomy-signals.ts";

/**
 * Autonomy Arbiter & Settle Guard (`autonomy.ts`)
 *
 * Centralizes all autonomous wake and continuation decisions in one place:
 *
 * 1. **Wake Arbiter** (listens on `autonomy:wake` from `bash-plus.ts` & `automations.ts`):
 *    - Coalesces signals arriving within a 1.5s window into a single CustomMessage.
 *    - Respects `Escape` / abort disarm and `/auto off` (silences wakes to TUI notify only).
 *    - Enforces a rolling per-hour wake budget to prevent runaway loops.
 *    - Delivers with `triggerTurn: true` when idle, or `deliverAs: "followUp"` when busy
 *      (or `"steer"` only if `urgent: true`).
 *
 * 2. **Settle Guard** (`agent_before_settle`):
 *    - Runs only on `outcome === "completed"` when `context.canContinue` is true,
 *      armed, enabled, under the 3-continue cap, and `ask_questions` wasn't called.
 *    - **Rule A (Phantom Turn):** 0 tool calls in the run + action-promise text
 *      ("Let me check…", "I'll inspect…") → auto-continues immediately.
 *    - **Rule B (Stall / Polling Handoff):** Trailing `?` or permission/polling handoff
 *      ("Want me to keep polling?", "Should I proceed?"):
 *      - Uses Pi's fast decision classifier (`ctx.modelRegistry.classify()`) when available,
 *        falling back to a conservative regex heuristic when no classifier is configured.
 *      - Cleanly yields when wakeable bg jobs/watches are active *unless* the model
 *        explicitly asked the user to poll or remind it.
 *
 * 3. **Command `/auto`:** `on | off | status | reset`.
 */

const STATUS_KEY = "autonomy";
const WAKE_CUSTOM_TYPE = "autonomy-wake";
const CONTINUE_CUSTOM_TYPE = "autonomy-continue";

const COALESCE_WINDOW_MS = 1500;
const MAX_AUTO_CONTINUES = 3;
const MAX_WAKES_PER_HOUR = 40;
const CLASSIFIER_TIMEOUT_MS = 6000;
const CLASSIFIER_CONFIDENCE_THRESHOLD = 0.72;

// Rule A: 0-tool-call phantom action promises
const PHANTOM_PROMISE_RE =
	/\b(let me (check|look|inspect|verify|run|read|fetch|pull|grep|search|see|investigate|grab|get)|i(?:'ll| will) (check|look|inspect|verify|run|read|fetch|pull|grep|search|investigate|start|wait|watch|monitor)|checking (now|the|if|whether)|looking into|running the|on it\b)/i;

// Rule B fallback regex: obvious polling/permission handoffs
const POLLING_HANDOFF_RE =
	/\b(want me to (keep )?(poll|polling|check|checking|watch|watching|monitor|monitoring|wait|waiting|continue|proceed|go ahead|run|push|deploy|merge|fix)|should i (keep )?(poll|polling|check|checking|watch|watching|monitor|monitoring|wait|waiting|continue|proceed|go ahead|run)|would you like me to (keep )?(poll|polling|check|checking|watch|watching|monitor|monitoring|wait|waiting|continue|proceed)|let me know (if|when) you(?:'d| would)? (like|want) me to (keep )?(check|checking|poll|polling|continue|proceed)|shall i (proceed|continue|keep checking|keep polling|run))\b/i;

// Phrases indicating a genuine user-input blocker (never auto-continue)
const GENUINE_BLOCKER_RE =
	/\b(which (one|option|branch|env|environment|account|region|model)|what (should|value|name|url|key|token|password|secret)|please (provide|confirm|paste|share|choose|select|approve|log in|authenticate)|need your (input|approval|decision|confirmation|credentials)|blocked on (your|human|manual|2fa|mfa|oauth))\b/i;

function extractAssistantText(messages: readonly AgentMessage[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (!msg || msg.role !== "assistant") continue;
		const content = msg.content as unknown;
		if (typeof content === "string") return content.trim();
		if (Array.isArray(content)) {
			const parts: string[] = [];
			for (const block of content) {
				if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
					parts.push(block.text);
				}
			}
			return parts.join("\n").trim();
		}
	}
	return "";
}

function getTailSnippet(text: string, maxChars = 600): string {
	const trimmed = text.trim();
	if (trimmed.length <= maxChars) return trimmed;
	return trimmed.slice(trimmed.length - maxChars);
}

export default function (pi: ExtensionAPI) {
	let enabled = true;
	let disarmedByAbort = false;
	let latestCtx: ExtensionContext | undefined;

	// Per-user-turn tracking
	let toolCallsInRun = 0;
	let calledAskQuestionsInRun = false;
	let autoContinueCount = 0;

	// Wake coalescing + rate limiting
	let pendingWakes: WakeSignal[] = [];
	let coalesceTimer: NodeJS.Timeout | undefined;
	const wakeTimestamps: number[] = [];

	// Cached classifier model lookup
	let cachedClassifier: ClassifierModel<ClassifierApi> | null | undefined;

	function queryActiveWork(): ActiveWorkItem[] {
		const items: ActiveWorkItem[] = [];
		const payload: QueryActivePayload = {
			report(reported) {
				items.push(...reported);
			},
		};
		pi.events.emit(AUTONOMY_EVENTS.QUERY_ACTIVE, payload);
		return items;
	}

	function pruneWakeWindow(now: number): void {
		const cutoff = now - 3600_000;
		while (wakeTimestamps.length > 0 && wakeTimestamps[0]! < cutoff) {
			wakeTimestamps.shift();
		}
	}

	function updateStatus(ctx?: ExtensionContext): void {
		const target = ctx ?? latestCtx;
		if (!target) return;
		try {
			if (!target.hasUI) return;
			if (!enabled) {
				target.ui.setStatus(STATUS_KEY, target.ui.theme.fg("dim", "auto: off"));
			} else if (disarmedByAbort) {
				target.ui.setStatus(STATUS_KEY, target.ui.theme.fg("warning", "auto: paused (Esc)"));
			} else {
				target.ui.setStatus(STATUS_KEY, undefined);
			}
		} catch {
			if (!ctx || target === latestCtx) latestCtx = undefined;
		}
	}

	function flushWakes(): void {
		coalesceTimer = undefined;
		if (pendingWakes.length === 0) return;

		// Dedupe by source:id keeping the latest signal per id
		const byKey = new Map<string, WakeSignal>();
		for (const sig of pendingWakes) {
			byKey.set(`${sig.source}:${sig.id}`, sig);
		}
		const batch = [...byKey.values()];
		pendingWakes = [];

		const ctx = latestCtx;
		const summaryList = batch.map((s) => s.summary).join("; ");

		if (!enabled || disarmedByAbort) {
			if (ctx?.hasUI) {
				const reason = !enabled ? "auto off" : "paused after abort";
				ctx.ui.notify(`◷ [quiet — ${reason}] ${summaryList}`, "info");
			}
			return;
		}

		const now = Date.now();
		pruneWakeWindow(now);
		if (wakeTimestamps.length >= MAX_WAKES_PER_HOUR) {
			if (ctx?.hasUI) {
				ctx.ui.notify(
					`◷ Wake rate limit (${MAX_WAKES_PER_HOUR}/hr) reached — muted: ${summaryList}`,
					"warning",
				);
			}
			return;
		}
		wakeTimestamps.push(now);

		const hasUrgent = batch.some((s) => s.urgent);
		const header =
			batch.length === 1
				? `[Async event: ${batch[0]!.summary}]`
				: `[${batch.length} async events: ${summaryList}]`;
		const body = batch
			.map((s) => `### ${s.summary}\n${s.body}`)
			.join("\n\n");
		const content = `${header}\n\n${body}\n\nAct on this update if work remains, or report the final outcome concisely.`;

		const isIdle = ctx ? ctx.isIdle() : true;
		pi.sendMessage(
			{
				customType: WAKE_CUSTOM_TYPE,
				content,
				display: true,
				details: {
					count: batch.length,
					summaries: batch.map((s) => s.summary),
					sources: batch.map((s) => ({ source: s.source, id: s.id })),
				},
			},
			isIdle
				? { triggerTurn: true }
				: { deliverAs: hasUrgent ? "steer" : "followUp" },
		);
	}

	function enqueueWake(signal: WakeSignal): void {
		pendingWakes.push(signal);
		if (!coalesceTimer) {
			coalesceTimer = setTimeout(flushWakes, COALESCE_WINDOW_MS);
			coalesceTimer.unref?.();
		}
	}

	async function resolveClassifier(ctx: ExtensionContext): Promise<ClassifierModel<ClassifierApi> | null> {
		if (cachedClassifier !== undefined) return cachedClassifier;
		try {
			const available = await ctx.modelRegistry.getAvailableOfType("classifier");
			cachedClassifier = available.length > 0 ? available[0]! : null;
		} catch {
			cachedClassifier = null;
		}
		return cachedClassifier;
	}

	async function classifyTrailingStall(
		ctx: ExtensionContext,
		assistantText: string,
		activeWork: ActiveWorkItem[],
	): Promise<{ shouldContinue: boolean; reason: string }> {
		const tail = getTailSnippet(assistantText, 600);

		// Fast path: obvious genuine blocker
		if (GENUINE_BLOCKER_RE.test(tail)) {
			return { shouldContinue: false, reason: "genuine-blocker-regex" };
		}

		// Fast path: unmistakable polling/permission handoff
		if (POLLING_HANDOFF_RE.test(tail)) {
			return { shouldContinue: true, reason: "polling-handoff-regex" };
		}

		// If there is no question mark near the end, don't bother classifying
		const lastChunk = tail.slice(-260);
		if (!lastChunk.includes("?")) {
			return { shouldContinue: false, reason: "no-trailing-question" };
		}

		// Try Pi's built-in fast decision classifier when available
		const classifier = await resolveClassifier(ctx);
		if (!classifier) {
			return { shouldContinue: false, reason: "no-classifier-available" };
		}

		try {
			const result = await ctx.modelRegistry.classify(
				classifier,
				{
					state: {
						assistant_tail: tail,
						tool_calls_this_run: toolCallsInRun,
						active_background_work: activeWork.map((w) => ({
							id: w.id,
							source: w.source,
							willWake: w.willWake,
							label: w.label,
						})),
					},
					questions: {
						turn_ending: {
							type: "choice",
							instructions:
								"Classify why this coding-agent assistant message ended with a question.",
							criteria: {
								unnecessary_stall:
									"The assistant is asking permission to continue obvious next steps, asking whether to keep polling/checking/waiting, or offering to run the next routine step it could just do itself.",
								legitimate_yield:
									"The assistant genuinely needs a human decision, missing information, credentials, approval for a destructive/risky action, or is cleanly summarizing completed work with an optional follow-up question.",
							},
						},
					},
				},
				{ timeoutMs: CLASSIFIER_TIMEOUT_MS },
			);

			if (result.stopReason === "stop") {
				const ans = result.answers.turn_ending;
				if (
					ans &&
					ans.type === "choice" &&
					ans.choice === "unnecessary_stall" &&
					ans.confidence >= CLASSIFIER_CONFIDENCE_THRESHOLD
				) {
					return {
						shouldContinue: true,
						reason: `classifier(${classifier.id}, conf=${ans.confidence.toFixed(2)})`,
					};
				}
			}
		} catch {
			// Fall through to yield safely on classifier error
		}

		return { shouldContinue: false, reason: "legitimate-yield" };
	}

	// Compact TUI renderer for wake and auto-continue custom messages
	const renderAutonomyMessage: MessageRenderer<{
		summaries?: string[];
		reason?: string;
	}> = (message, { expanded }, theme) => {
		const isWake = message.customType === WAKE_CUSTOM_TYPE;
		const icon = isWake ? theme.fg("accent", "◷") : theme.fg("warning", "↻");
		const headline = isWake
			? theme.fg("muted", message.details?.summaries?.join(" · ") ?? "Async wake")
			: theme.fg("muted", `auto-continue (${message.details?.reason ?? "guard"})`);

		if (!expanded) {
			return new Text(`  ${icon} ${headline}`, 0, 0);
		}
		const content =
			typeof message.content === "string"
				? message.content
				: message.content
						.map((c) => (c.type === "text" ? c.text : "[image]"))
						.join("\n");
		return new Text(
			`  ${icon} ${headline}\n${theme.fg("dim", content)}`,
			0,
			0,
		);
	};

	pi.registerMessageRenderer(WAKE_CUSTOM_TYPE, renderAutonomyMessage);
	pi.registerMessageRenderer(CONTINUE_CUSTOM_TYPE, renderAutonomyMessage);

	// Shared signal bus subscriptions
	pi.events.on(AUTONOMY_EVENTS.WAKE, (payload: unknown) => {
		if (!payload || typeof payload !== "object") {
			console.warn("[autonomy] Ignored malformed wake payload (not an object):", payload);
			return;
		}
		const sig = payload as Partial<WakeSignal>;
		if (typeof sig.id !== "string" || typeof sig.summary !== "string") {
			console.warn("[autonomy] Ignored malformed wake payload (missing id or summary):", Object.keys(payload));
			if (latestCtx?.hasUI) {
				latestCtx.ui.notify(
					`Autonomy dropped malformed wake (keys: ${Object.keys(payload).join(", ")})`,
					"warning",
				);
			}
			return;
		}
		// Claim synchronously so producers know an arbiter owns delivery (no standalone fallback)
		sig.handled = true;
		enqueueWake({
			source: sig.source === "automation" ? "automation" : "cmd",
			id: sig.id,
			summary: sig.summary,
			body: typeof sig.body === "string" ? sig.body : "",
			urgent: Boolean(sig.urgent),
			meta: sig.meta,
		});
	});

	pi.events.on(AUTONOMY_EVENTS.DISARM, (_payload: unknown) => {
		const _p = _payload as DisarmPayload | undefined;
		disarmedByAbort = true;
		updateStatus();
	});

	pi.events.on(AUTONOMY_EVENTS.REARM, () => {
		disarmedByAbort = false;
		autoContinueCount = 0;
		updateStatus();
	});

	// Lifecycle hooks
	pi.on("session_start", (_event, ctx) => {
		latestCtx = ctx;
		cachedClassifier = undefined;
		disarmedByAbort = false;
		autoContinueCount = 0;
		updateStatus(ctx);
	});

	pi.on("input", (_event, ctx) => {
		latestCtx = ctx;
		// Any explicit user prompt re-arms autonomy and resets the continue budget
		if (disarmedByAbort) {
			disarmedByAbort = false;
			updateStatus(ctx);
		}
		autoContinueCount = 0;
	});

	pi.on("agent_start", (_event, ctx) => {
		latestCtx = ctx;
		toolCallsInRun = 0;
		calledAskQuestionsInRun = false;
	});

	pi.on("tool_call", (event) => {
		toolCallsInRun++;
		if (event.toolName === "ask_questions") {
			calledAskQuestionsInRun = true;
		}
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		latestCtx = ctx;

		if (!enabled || disarmedByAbort) return;
		if (event.outcome !== "completed") return;
		if (!event.context.canContinue) return;
		if (event.context.pendingMessages.length > 0) return;
		if (calledAskQuestionsInRun) return;
		if (autoContinueCount >= MAX_AUTO_CONTINUES) return;

		const assistantText = extractAssistantText(event.context.contextMessages);
		if (!assistantText) return;

		const activeWork = queryActiveWork();
		const hasWakeableWork = activeWork.some((w) => w.willWake);

		// Rule A: Phantom turn — 0 tool calls and assistant promised to do something right now
		if (toolCallsInRun === 0 && !hasWakeableWork) {
			const tail = getTailSnippet(assistantText, 400);
			if (PHANTOM_PROMISE_RE.test(tail) && !GENUINE_BLOCKER_RE.test(tail)) {
				autoContinueCount++;
				return {
					continue: true,
					entries: [
						{
							type: "custom_message",
							customType: CONTINUE_CUSTOM_TYPE,
							display: true,
							content:
								"[Autonomy guard] You stated an action without calling a tool. Execute it now instead of narrating.",
							details: { reason: "phantom-turn", attempt: autoContinueCount },
						},
					],
				};
			}
		}

		// If wakeable background jobs or watches are running, yielding is GOOD —
		// only intervene if the assistant explicitly asked the user to poll/remind it.
		if (hasWakeableWork) {
			const tail = getTailSnippet(assistantText, 400);
			if (POLLING_HANDOFF_RE.test(tail)) {
				autoContinueCount++;
				const activeDesc = activeWork
					.filter((w) => w.willWake)
					.map((w) => `${w.id} (${w.label})`)
					.join(", ");
				return {
					continue: true,
					entries: [
						{
							type: "custom_message",
							customType: CONTINUE_CUSTOM_TYPE,
							display: true,
							content: `[Autonomy guard] Auto-wake is already active for: ${activeDesc}. Do not ask the user whether to poll — either continue parallel work or end cleanly knowing Pi will wake you automatically.`,
							details: { reason: "polling-handoff-with-active-wake", attempt: autoContinueCount },
						},
					],
				};
			}
			return;
		}

		// Rule B: Stall / unnecessary permission question when nothing is watching
		const verdict = await classifyTrailingStall(ctx, assistantText, activeWork);
		if (verdict.shouldContinue) {
			autoContinueCount++;
			return {
				continue: true,
				entries: [
					{
						type: "custom_message",
						customType: CONTINUE_CUSTOM_TYPE,
						display: true,
						content:
							"[Autonomy guard] Proceed autonomously without asking for permission to poll or take routine next steps. Use `automation({ op: 'create', ... })` for external async state (CI/PRs/events/schedules) or `bash(background: true)` for long local commands. Only stop to ask the user (via `ask_questions`) when a genuine decision or approval is required.",
						details: { reason: verdict.reason, attempt: autoContinueCount },
					},
				],
			};
		}
	});

	pi.on("agent_settled", (event, ctx) => {
		latestCtx = ctx;
		if (event.aborted) {
			disarmedByAbort = true;
			updateStatus(ctx);
		}
	});

	pi.on("session_shutdown", () => {
		latestCtx = undefined;
		if (coalesceTimer) {
			clearTimeout(coalesceTimer);
			coalesceTimer = undefined;
		}
		pendingWakes = [];
	});

	pi.registerCommand("auto", {
		description: "Control autonomous wakes & settle guard (/auto [on|off|status|reset])",
		handler: async (args, ctx) => {
			latestCtx = ctx;
			const sub = args.trim().toLowerCase();

			if (sub === "on") {
				enabled = true;
				disarmedByAbort = false;
				autoContinueCount = 0;
				updateStatus(ctx);
				ctx.ui.notify("Autonomy enabled and armed.", "info");
				return;
			}
			if (sub === "off") {
				enabled = false;
				updateStatus(ctx);
				ctx.ui.notify("Autonomy disabled (wakes muted to notifications only).", "info");
				return;
			}
			if (sub === "reset") {
				disarmedByAbort = false;
				autoContinueCount = 0;
				wakeTimestamps.length = 0;
				updateStatus(ctx);
				ctx.ui.notify("Autonomy state & rate limits reset.", "info");
				return;
			}

			pruneWakeWindow(Date.now());
			const active = queryActiveWork();
			const classifier = await resolveClassifier(ctx);
			const lines = [
				`Autonomy: ${enabled ? (disarmedByAbort ? "paused (Esc — send a message or /auto on to re-arm)" : "armed") : "off"}`,
				`Auto-continues this turn: ${autoContinueCount}/${MAX_AUTO_CONTINUES}`,
				`Wakes in last hour: ${wakeTimestamps.length}/${MAX_WAKES_PER_HOUR}`,
				`Active wakeable work: ${active.length === 0 ? "none" : active.map((w) => `${w.id}${w.willWake ? "" : " (no-wake)"}`).join(", ")}`,
				`Classifier: ${classifier ? `${classifier.provider}/${classifier.id}` : "regex fallback (no classifier model available)"}`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
