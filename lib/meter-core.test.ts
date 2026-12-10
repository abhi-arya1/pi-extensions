import assert from "node:assert";
import { describe, it } from "node:test";
import {
	aggregateSessionUsage,
	formatElapsed,
	formatMeterReport,
	formatTokensCompact,
} from "./meter-core.ts";

describe("meter-core", () => {
	it("aggregates assistant turns, tool calls, tokens, cache hit rate, and cost", () => {
		const entries = [
			{ type: "message", message: { role: "user", content: [{ type: "text", text: "hi" }] } },
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "1", name: "bash" },
						{ type: "toolCall", id: "2", name: "read" },
					],
					usage: { input: 1000, output: 200, cacheRead: 4000, cacheWrite: 0, totalTokens: 5200, cost: { total: 0.012 } },
				},
			},
			{
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "done" }],
					usage: { input: 500, output: 100, cacheRead: 9500, cacheWrite: 0, totalTokens: 10100, cost: { total: 0.008 } },
				},
			},
		];
		const totals = aggregateSessionUsage(entries);
		assert.strictEqual(totals.assistantTurns, 2);
		assert.strictEqual(totals.toolCalls, 2);
		assert.strictEqual(totals.inputTokens, 1500);
		assert.strictEqual(totals.outputTokens, 300);
		assert.strictEqual(totals.cacheReadTokens, 13500);
		assert.strictEqual(totals.totalTokens, 15300);
		assert.ok(Math.abs(totals.costUsd - 0.02) < 1e-9);
		assert.strictEqual(totals.latestCacheHitRate, 95);
	});

	it("formats tokens, elapsed time, and compact report", () => {
		assert.strictEqual(formatTokensCompact(950), "950");
		assert.strictEqual(formatTokensCompact(4200), "4.2k");
		assert.strictEqual(formatTokensCompact(48700), "49k");
		assert.strictEqual(formatTokensCompact(1_250_000), "1.25M");
		assert.strictEqual(formatElapsed(45), "45s");
		assert.strictEqual(formatElapsed(125), "2m5s");

		const text = formatMeterReport(
			{
				sessionId: "abc",
				model: "devin/gemini-4-neon",
				thinkingLevel: "medium",
				elapsedSec: 90,
				context: { tokens: 24000, contextWindow: 200000, percent: 12.0 },
				usage: {
					inputTokens: 12000,
					outputTokens: 3000,
					cacheReadTokens: 80000,
					cacheWriteTokens: 0,
					totalTokens: 95000,
					costUsd: 0.05,
					assistantTurns: 4,
					toolCalls: 9,
					latestCacheHitRate: 88.5,
				},
				activeTools: ["read", "edit", "write", "bash"],
				totalRegisteredTools: 31,
				optchat: {
					profile: "s-abc",
					messages: 20,
					summaryNodes: 12,
					viewBytes: 4200,
					viewBudget: 128000,
					viewPercent: 3.3,
					pending: 0,
					merging: false,
					compactorCostUsd: 0.002,
					compactorTokens: 15000,
					runningAgents: 0,
				},
			},
			true,
		);
		assert.match(text, /\[meter\] turn=4 tools_called=9/);
		assert.match(text, /ctx=24k\/200k \(12\.0%\)/);
		assert.match(text, /\$0\.0520/);
		assert.match(text, /active_tools=4\/31/);
		assert.match(text, /optchat: profile=s-abc/);
	});
});
