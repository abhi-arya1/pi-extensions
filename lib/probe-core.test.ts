import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	buildProbePrefixMessages,
	extractAssistantText,
	extractLeadingSystemPrompt,
	extractToolCalls,
	formatProbeSummary,
	type ProbeMessage,
} from "./probe-core.ts";

describe("probe-core", () => {
	it("extracts leading system prompt and trims trailing unanswered probe tool call", () => {
		const msgs: ProbeMessage[] = [
			{ role: "system", content: [{ type: "text", text: "SYS PROMPT" }] },
			{ role: "user", content: [{ type: "text", text: "Fix billing bugs" }] },
			{ role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "a.ts" } }] },
			{ role: "toolResult", toolCallId: "tc-1", toolName: "read", content: [{ type: "text", text: "code" }] },
			{ role: "assistant", content: [{ type: "toolCall", id: "tc-probe", name: "probe", arguments: { task: "scan logs" } }] },
		];

		assert.equal(extractLeadingSystemPrompt(msgs), "SYS PROMPT");
		const prefix = buildProbePrefixMessages(msgs, "tc-probe");
		assert.equal(prefix.length, 3);
		assert.equal(prefix[0]?.role, "user");
		assert.equal(prefix[2]?.role, "toolResult");
	});

	it("extracts text, toolCalls, and formats summary with T1 cache hit rate", () => {
		const msg = {
			content: [
				{ type: "text", text: "Root cause is billing-ledger.log line 215." },
				{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
			],
		};
		assert.equal(extractAssistantText(msg), "Root cause is billing-ledger.log line 215.");
		assert.equal(extractToolCalls(msg).length, 1);
		assert.equal(extractToolCalls(msg)[0]?.name, "bash");

		const out = formatProbeSummary("scan-logs", "Found bug at line 215", {
			turns: 3,
			toolCalls: 4,
			inputTokens: 1200,
			cacheReadTokens: 14000,
			outputTokens: 350,
			costUsd: 0.0142,
			firstTurnInput: 200,
			firstTurnCacheRead: 4800,
			elapsedMs: 4200,
		});
		assert.match(out, /\[probe "scan-logs" complete/);
		assert.match(out, /T1 cache=96% \(4800R\/200in\)/);
		assert.match(out, /Found bug at line 215/);
	});
});
