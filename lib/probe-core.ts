/**
 * Pure core for `probe.ts` — Copy-on-Write KV-cached side-branch investigation.
 *
 * Unlike cold-start subagents (which lose the parent's KV cache and require a
 * lossy handoff prompt) and unlike mid-transcript context splicing (which
 * mutates the parent's history and invalidates the prefix cache), `probe`
 * clones the parent's exact message prefix into a side branch:
 *
 *   Parent: [sys, u1, a1, tr1, a2(probe)]  <-- frozen prefix, never mutated
 *                               \
 *   Probe:  [sys, u1, a1, tr1, u_task]     <-- prefix KV cache hit on turn 1
 *                                -> noisy read/bash turns -> concise finding
 *                               /
 *   Parent resumes: [..., a2(probe), tr2(finding)]  <-- parent KV cache intact
 */

export interface ProbeMessage {
	role?: string;
	content?: unknown;
	toolCallId?: string;
	toolName?: string;
	[key: string]: unknown;
}

export interface ProbeStats {
	turns: number;
	toolCalls: number;
	inputTokens: number;
	cacheReadTokens: number;
	outputTokens: number;
	costUsd: number;
	firstTurnInput: number;
	firstTurnCacheRead: number;
	elapsedMs: number;
}

/**
 * Prepare a clean prefix snapshot from the parent's last sent LLM messages.
 *
 * Drops any trailing assistant message that contains the pending `probe`
 * tool call so the side branch starts on a valid turn boundary immediately
 * before the assistant turn that invoked `probe`.
 */
export function buildProbePrefixMessages(
	parentMessages: readonly ProbeMessage[],
	callingToolCallId?: string,
): ProbeMessage[] {
	if (parentMessages.length === 0) return [];

	const nonSystem = parentMessages.filter((m) => m.role !== "system");

	let end = nonSystem.length;
	while (end > 0) {
		const last = nonSystem[end - 1]!;
		if (last.role === "assistant") {
			const hasToolCall =
				Array.isArray(last.content) &&
				last.content.some(
					(b: any) =>
						b &&
						typeof b === "object" &&
						b.type === "toolCall" &&
						(!callingToolCallId || b.id === callingToolCallId),
				);
			if (hasToolCall) {
				end -= 1;
				continue;
			}
		}
		break;
	}

	return nonSystem.slice(0, end);
}

/**
 * Extract the leading system prompt string from a full LLM message array.
 */
export function extractLeadingSystemPrompt(messages: readonly ProbeMessage[]): string | undefined {
	const first = messages[0];
	if (!first || first.role !== "system") return undefined;
	if (typeof first.content === "string") return first.content;
	if (Array.isArray(first.content)) {
		return first.content
			.filter((b: any) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
			.map((b: any) => b.text)
			.join("\n");
	}
	return undefined;
}

export function extractAssistantText(msg: { content?: unknown }): string {
	if (typeof msg.content === "string") return msg.content;
	if (!Array.isArray(msg.content)) return "";
	return msg.content
		.filter((b: any) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
		.map((b: any) => b.text)
		.join("\n")
		.trim();
}

export function extractToolCalls(
	msg: { content?: unknown },
): Array<{ id: string; name: string; arguments: Record<string, unknown> }> {
	if (!Array.isArray(msg.content)) return [];
	const calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];
	for (const b of msg.content) {
		if (b && typeof b === "object" && (b as any).type === "toolCall") {
			calls.push({
				id: String((b as any).id ?? ""),
				name: String((b as any).name ?? ""),
				arguments: ((b as any).arguments && typeof (b as any).arguments === "object"
					? (b as any).arguments
					: {}) as Record<string, unknown>,
			});
		}
	}
	return calls;
}

export function formatProbeSummary(label: string, finding: string, stats: ProbeStats): string {
	const hitPct =
		stats.firstTurnInput + stats.firstTurnCacheRead > 0
			? ((stats.firstTurnCacheRead / (stats.firstTurnInput + stats.firstTurnCacheRead)) * 100).toFixed(0)
			: "0";
	const header = `[probe "${label}" complete · ${stats.turns} turns · ${stats.toolCalls} tool calls · T1 cache=${hitPct}% (${stats.firstTurnCacheRead}R/${stats.firstTurnInput}in) · $${stats.costUsd.toFixed(4)} · ${(stats.elapsedMs / 1000).toFixed(1)}s]`;
	return `${header}\n\n${finding || "(no finding returned)"}`;
}
