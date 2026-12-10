/**
 * Pure core logic for `meter.ts` (`session_state` tool).
 * Kept free of Pi runtime imports so it can be unit-tested directly with `node --test`.
 */

export interface MeterUsageTotals {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	costUsd: number;
	assistantTurns: number;
	toolCalls: number;
	latestCacheHitRate: number | null;
}

export interface MeterContextInfo {
	tokens: number | null;
	contextWindow: number;
	percent: number | null;
}

export interface MeterOptchatInfo {
	profile: string;
	messages: number;
	summaryNodes: number;
	viewBytes: number;
	viewBudget: number;
	viewPercent: number;
	pending: number;
	merging: boolean;
	compactorCostUsd: number;
	compactorTokens: number;
	runningAgents: number;
}

export interface MeterSnapshot {
	sessionId: string;
	model: string;
	thinkingLevel: string;
	elapsedSec: number;
	context: MeterContextInfo | null;
	usage: MeterUsageTotals;
	activeTools: string[];
	totalRegisteredTools: number;
	optchat: MeterOptchatInfo | null;
}

interface RawUsage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	totalTokens?: number;
	cost?: { total?: number };
}

interface RawSessionEntry {
	type?: string;
	message?: {
		role?: string;
		usage?: RawUsage;
		content?: unknown;
	};
}

/**
 * Aggregate token, cache, cost, turn, and tool-call totals from Pi session entries.
 */
export function aggregateSessionUsage(entries: readonly RawSessionEntry[]): MeterUsageTotals {
	let inputTokens = 0;
	let outputTokens = 0;
	let cacheReadTokens = 0;
	let cacheWriteTokens = 0;
	let totalTokens = 0;
	let costUsd = 0;
	let assistantTurns = 0;
	let toolCalls = 0;
	let latestCacheHitRate: number | null = null;

	for (const entry of entries) {
		if (entry?.type !== "message") continue;
		const msg = entry.message;
		if (!msg || msg.role !== "assistant") continue;
		assistantTurns++;

		if (Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block && typeof block === "object" && (block as { type?: string }).type === "toolCall") {
					toolCalls++;
				}
			}
		}

		const u = msg.usage;
		if (!u) continue;
		const inp = Number(u.input ?? 0);
		const out = Number(u.output ?? 0);
		const cr = Number(u.cacheRead ?? 0);
		const cw = Number(u.cacheWrite ?? 0);
		const tot = Number(u.totalTokens ?? inp + out + cr + cw);
		const cost = Number(u.cost?.total ?? 0);

		if (Number.isFinite(inp)) inputTokens += inp;
		if (Number.isFinite(out)) outputTokens += out;
		if (Number.isFinite(cr)) cacheReadTokens += cr;
		if (Number.isFinite(cw)) cacheWriteTokens += cw;
		if (Number.isFinite(tot)) totalTokens += tot;
		if (Number.isFinite(cost)) costUsd += cost;

		const promptDenom = inp + cr + cw;
		if (promptDenom > 0 && (cr > 0 || cw > 0)) {
			latestCacheHitRate = Math.round((cr / promptDenom) * 1000) / 10;
		}
	}

	return {
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		totalTokens,
		costUsd,
		assistantTurns,
		toolCalls,
		latestCacheHitRate,
	};
}

export function formatTokensCompact(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "0";
	if (n < 1_000) return String(Math.round(n));
	if (n < 10_000) return `${(n / 1_000).toFixed(1)}k`;
	if (n < 1_000_000) return `${Math.round(n / 1_000)}k`;
	return `${(n / 1_000_000).toFixed(2)}M`;
}

export function formatElapsed(sec: number): string {
	if (!Number.isFinite(sec) || sec < 0) return "0s";
	if (sec < 60) return `${Math.round(sec)}s`;
	const mins = Math.floor(sec / 60);
	const rem = Math.round(sec % 60);
	if (mins < 60) return `${mins}m${rem > 0 ? `${rem}s` : ""}`;
	const hrs = Math.floor(mins / 60);
	const m = mins % 60;
	return `${hrs}h${m}m`;
}

/**
 * Compact one-line summary (Freehand-style) + structured details for the model.
 */
export function formatMeterReport(snap: MeterSnapshot, verbose = false): string {
	const ctxStr = snap.context
		? snap.context.tokens !== null && snap.context.percent !== null
			? `${formatTokensCompact(snap.context.tokens)}/${formatTokensCompact(snap.context.contextWindow)} (${snap.context.percent.toFixed(1)}%)`
			: `?/${formatTokensCompact(snap.context.contextWindow)}`
		: "n/a";

	const totalCost = snap.usage.costUsd + (snap.optchat?.compactorCostUsd ?? 0);
	const cacheStr =
		snap.usage.latestCacheHitRate !== null ? ` cache=${snap.usage.latestCacheHitRate.toFixed(1)}%` : "";

	const header =
		`[meter] turn=${snap.usage.assistantTurns} tools_called=${snap.usage.toolCalls}` +
		` | ctx=${ctxStr}` +
		` | in=${formatTokensCompact(snap.usage.inputTokens)}(R${formatTokensCompact(snap.usage.cacheReadTokens)}) out=${formatTokensCompact(snap.usage.outputTokens)}${cacheStr}` +
		` | $${totalCost.toFixed(4)}` +
		` | ${formatElapsed(snap.elapsedSec)}` +
		` | active_tools=${snap.activeTools.length}/${snap.totalRegisteredTools}`;

	const lines = [header];

	if (snap.optchat) {
		const o = snap.optchat;
		const kb = (o.viewBytes / 1000).toFixed(1);
		const budgetKb = Math.round(o.viewBudget / 1000);
		lines.push(
			`optchat: profile=${o.profile} view=${kb}/${budgetKb}KB (${o.viewPercent.toFixed(1)}%) msgs=${o.messages} nodes=${o.summaryNodes} pending=${o.pending}${o.merging ? " merging" : ""} agents=${o.runningAgents} compactor=$${o.compactorCostUsd.toFixed(4)}`,
		);
	}

	if (verbose) {
		lines.push(`model: ${snap.model} (thinking=${snap.thinkingLevel}) session=${snap.sessionId}`);
		lines.push(`active_tools (${snap.activeTools.length}): ${snap.activeTools.join(", ")}`);
	}

	return lines.join("\n");
}
