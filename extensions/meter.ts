/**
 * Meter Extension (`meter.ts`)
 *
 * Exposes a single zero-overhead pull tool: `session_state`.
 * Instead of mutating earlier turns or injecting a per-turn footer (which can
 * churn KV prompt caches or add noise on short tasks), the model can call
 * `session_state` whenever it wants to inspect its own runtime budget:
 *   - Context window usage (tokens / window / %)
 *   - Cumulative input, cache-read, output tokens, cache-hit %, total USD cost
 *   - Assistant turns, tool calls, wall-clock elapsed time
 *   - Active vs registered tool count
 *   - OptChat memory stats (profile, view bytes/budget, messages, nodes, agents, compactor cost)
 *
 * Also adds a `/meter` slash command for humans to inspect the same snapshot.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	aggregateSessionUsage,
	formatMeterReport,
	type MeterSnapshot,
} from "../lib/meter-core.ts";
import { boundProfile, optchatStatsFor } from "./optchat-session.ts";

export default function meterExtension(pi: ExtensionAPI) {
	let sessionStartedAt = Date.now();

	const buildSnapshot = (ctx: ExtensionContext): MeterSnapshot => {
		const entries = ctx.sessionManager.getEntries() as Parameters<typeof aggregateSessionUsage>[0];
		const usage = aggregateSessionUsage(entries);
		const ctxUsage = ctx.getContextUsage();
		const activeTools = pi.getActiveTools();
		const totalRegisteredTools = pi.getAllTools().length;
		const sessionId = ctx.sessionManager.getSessionId();
		const bound = boundProfile(ctx.sessionManager.getEntries());
		const oc = optchatStatsFor(sessionId, bound);

		return {
			sessionId,
			model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "unknown",
			thinkingLevel: pi.getThinkingLevel(),
			elapsedSec: Math.max(0, (Date.now() - sessionStartedAt) / 1000),
			context: ctxUsage
				? {
						tokens: ctxUsage.tokens,
						contextWindow: ctxUsage.contextWindow,
						percent: ctxUsage.percent,
					}
				: null,
			usage,
			activeTools,
			totalRegisteredTools,
			optchat: oc
				? {
						profile: oc.profile,
						messages: oc.messages,
						summaryNodes: oc.summaryNodes,
						viewBytes: oc.viewBytes,
						viewBudget: oc.viewBudget,
						viewPercent: oc.viewPercent,
						pending: oc.pending,
						merging: oc.merging,
						compactorCostUsd: oc.compactorCost,
						compactorTokens: oc.compactorTokens,
						runningAgents: oc.runningAgents,
					}
				: null,
		};
	};

	pi.on("session_start", () => {
		sessionStartedAt = Date.now();
	});

	pi.registerTool({
		name: "session_state",
		label: "session_state",
		exposure: "codemode",
		description:
			"Read-only self-regulation meter: returns current context window %, cumulative token/cache/USD usage, elapsed time, active tool count, and OptChat memory budget.",
		parameters: Type.Object({
			verbose: Type.Optional(
				Type.Boolean({
					description: "If true, include full active tool list, model id, and session id.",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const snap = buildSnapshot(ctx);
			const text = formatMeterReport(snap, Boolean(params.verbose));
			return {
				content: [{ type: "text", text }],
				details: snap,
			};
		},
	});

	pi.registerCommand("meter", {
		description: "Show current session meter (context, tokens, cost, OptChat, tools)",
		handler: async (args, ctx) => {
			const snap = buildSnapshot(ctx);
			const text = formatMeterReport(snap, args.trim() === "verbose" || args.trim() === "-v");
			ctx.ui.notify(text, "info");
		},
	});
}
