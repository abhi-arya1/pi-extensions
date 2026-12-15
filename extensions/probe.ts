/**
 * probe.ts — Copy-on-Write KV-cached side-branch investigation
 *
 * Provides a `probe(label, task, maxTurns?)` tool that:
 *   1. Clones the parent's exact wire prefix (tools + system prompt + messages +
 *      session/cascade IDs captured from `before_provider_request`) into an
 *      isolated side branch.
 *   2. Appends the focused investigation task as a user message and runs a
 *      bounded inner tool loop via `ctx.modelRegistry.complete()` +
 *      `ctx.executeTool()`.
 *   3. Discards the entire noisy side branch and returns ONLY the concise
 *      finding as a single tool result to the parent.
 *
 * Because the parent's prefix is never mutated:
 *   - Turn 1 of the probe reuses the parent's warm KV cache (no cold-start
 *     handoff prompt).
 *   - The parent resumes with its own KV cache completely intact.
 */

import { Type } from "typebox";
import {
	createCodemodeExtension,
	type ExtensionAPI,
	type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import {
	buildProbePrefixMessages,
	extractAssistantText,
	extractLeadingSystemPrompt,
	extractToolCalls,
	formatProbeSummary,
	type ProbeMessage,
	type ProbeStats,
} from "../lib/probe-core.ts";

const DEFAULT_MAX_TURNS = 8;
const MAX_ALLOWED_TURNS = 16;

// Tools disallowed inside a probe side branch (no recursive probe or session/UI mutations).
const PROBE_BLOCKED_TOOLS = new Set(["probe", "pi_reload", "ask_questions"]);

export default function probeExtension(pi: ExtensionAPI) {
	let lastParentMessages: ProbeMessage[] = [];
	let lastSystemPrompt: string | undefined;
	let lastParentRawSessionId: string | undefined;
	let lastParentSystemText: string | undefined;
	let lastParentWireTools: any[] | undefined;
	let lastParentPayloadSessionId: string | undefined;
	let lastParentPayloadCascadeId: string | undefined;
	let lastParentPayloadModelUid: string | undefined;
	let lastParentPayloadMessages: any[] | undefined;
	let activeDepth = 0;
	let innerCodemodeTool: { execute: Function } | undefined;

	function getInnerCodemodeTool(): { execute: Function } | undefined {
		if (innerCodemodeTool) return innerCodemodeTool;
		try {
			let captured: { execute: Function } | undefined;
			createCodemodeExtension()({
				getSettings: () => pi.getSettings(),
				registerTool: (def: any) => {
					if (def?.name === "codemode" && typeof def.execute === "function") {
						captured = def;
					}
				},
				on: () => {},
				appendEntry: () => {}, // Keep probe codemode store writes ephemeral (never mutate parent session)
				getPendingNamespaces: () => pi.getPendingNamespaces?.() ?? [],
				getAllTools: () => pi.getAllTools(),
			} as any);
			innerCodemodeTool = captured;
		} catch {
			innerCodemodeTool = undefined;
		}
		return innerCodemodeTool;
	}

	pi.on("session_start", () => {
		lastParentMessages = [];
		lastSystemPrompt = undefined;
		lastParentRawSessionId = undefined;
		lastParentSystemText = undefined;
		lastParentWireTools = undefined;
		lastParentPayloadSessionId = undefined;
		lastParentPayloadCascadeId = undefined;
		lastParentPayloadModelUid = undefined;
		lastParentPayloadMessages = undefined;
		activeDepth = 0;
	});

	pi.on("context_with_system", (event) => {
		const msgs = event.messages as unknown as ProbeMessage[];
		lastParentMessages = msgs.slice();
		lastSystemPrompt = extractLeadingSystemPrompt(msgs);
	});

	// Capture parent's exact wire payload (tools, messages, session/cascade IDs)
	// so Turn 1 of the probe matches the parent's KV cache prefix byte-for-byte.
	pi.on("before_provider_request", (event, ctx) => {
		try {
			lastParentRawSessionId = ctx.sessionManager.getSessionId();
		} catch {
			// ignore
		}
		const p = event.payload as any;
		if (p && typeof p === "object") {
			if (typeof p.sessionId === "string") lastParentPayloadSessionId = p.sessionId;
			if (typeof p.cascadeId === "string") lastParentPayloadCascadeId = p.cascadeId;
			if (typeof p.modelUid === "string") lastParentPayloadModelUid = p.modelUid;
			if (Array.isArray(p.tools)) {
				lastParentWireTools = p.tools;
			}
			if (Array.isArray(p.messages)) {
				lastParentPayloadMessages = p.messages.slice();
				const sysMsg = p.messages.find((m: any) => m?.role === "system");
				if (sysMsg) {
					if (typeof sysMsg.content === "string") {
						lastParentSystemText = sysMsg.content;
					} else if (Array.isArray(sysMsg.content)) {
						lastParentSystemText = sysMsg.content
							.filter((b: any) => b?.type === "text" && typeof b.text === "string")
							.map((b: any) => b.text)
							.join("\n");
					}
				}
			}
		}
	});

	pi.on("context", (event) => {
		if (lastParentMessages.length === 0) {
			lastParentMessages = (event.messages as unknown as ProbeMessage[]).slice();
		}
	});

	pi.registerTool({
		name: "probe",
		label: "Probe",
		exposure: "codemode",
		description:
			"Run a noisy investigation (scanning large logs, searching across many files, testing hypotheses) in a KV-cached side branch that inherits this conversation's exact prefix. Only the concise final finding returns to the main transcript — the parent's prefix cache is never invalidated.",
		promptSnippet:
			"probe: Run noisy read/bash investigation in a KV-cached side branch; returns only the concise finding without polluting main context.",
		parameters: Type.Object({
			label: Type.String({
				description: "Short label for this probe (e.g. 'scan-service-logs', 'trace-cache-bug').",
			}),
			task: Type.String({
				description:
					"Focused investigation task for the probe. It already has full parent context, so be brief and ask for a concise factual finding.",
			}),
			maxTurns: Type.Optional(
				Type.Number({
					description: "Max inner turns for the probe (default 8, max 16).",
					minimum: 1,
					maximum: MAX_ALLOWED_TURNS,
				}),
			),
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx: ExtensionToolContext) {
			const model = ctx.model;
			if (!model) {
				return {
					content: [{ type: "text", text: "probe error: no active model in session." }],
					details: { error: "no_model" },
					isError: true,
				};
			}
			if (activeDepth > 0) {
				return {
					content: [{ type: "text", text: "probe error: nested probe is disabled." }],
					details: { error: "nested_disabled" },
					isError: true,
				};
			}

			const startedAt = Date.now();
			const maxTurns = Math.min(MAX_ALLOWED_TURNS, Math.max(1, Math.floor(params.maxTurns ?? DEFAULT_MAX_TURNS)));
			const systemPrompt = lastParentSystemText ?? lastSystemPrompt ?? ctx.getSystemPrompt();
			const prefixMessages = buildProbePrefixMessages(lastParentMessages, toolCallId);

			// Preserve the parent's exact wire tool array (order + schemas) for KV cache alignment.
			const activeSet = new Set(pi.getActiveTools());
			const probeTools =
				lastParentWireTools && lastParentWireTools.length > 0
					? lastParentWireTools
					: ctx.tools
							.filter((t) => activeSet.has(t.name))
							.map((t) => ({
								name: t.name,
								description: t.description,
								parameters: t.parameters,
							}));

			const parentSessionId =
				lastParentRawSessionId ??
				(() => {
					try {
						return ctx.sessionManager.getSessionId();
					} catch {
						return undefined;
					}
				})();

			// Splice the parent's exact wire prefix before the branch's new messages
			// so providers with prompt-prefix caching get a Turn-1 cache hit even under OptChat.
			const wirePrefix = lastParentPayloadMessages ? lastParentPayloadMessages.slice() : undefined;
			const branchOnlyMessages: any[] = [
				{
					role: "user",
					content: [
						{
							type: "text",
							text:
								`[Probe side branch "${params.label}" — inherited parent context. ` +
								`Do NOT modify files unless asked; investigate and reply with a concise, factual finding (exact file paths, line numbers, root causes) so the parent can act immediately.]\n\n` +
								params.task,
						},
					],
					timestamp: Date.now(),
				},
			];

			const branchMessages: any[] = [...prefixMessages, ...branchOnlyMessages];

			const stats: ProbeStats = {
				turns: 0,
				toolCalls: 0,
				inputTokens: 0,
				cacheReadTokens: 0,
				outputTokens: 0,
				costUsd: 0,
				firstTurnInput: 0,
				firstTurnCacheRead: 0,
				elapsedMs: 0,
			};

			const parentReasoning = (() => {
				try {
					const lvl = pi.getThinkingLevel?.();
					return lvl && lvl !== "off" ? lvl : undefined;
				} catch {
					return undefined;
				}
			})();

			const buildPayloadPatcher = () => (payload: any) => {
				if (payload && typeof payload === "object") {
					if (lastParentPayloadSessionId) payload.sessionId = lastParentPayloadSessionId;
					if (lastParentPayloadCascadeId) payload.cascadeId = lastParentPayloadCascadeId;
					if (lastParentPayloadModelUid) payload.modelUid = lastParentPayloadModelUid;
					if (wirePrefix && Array.isArray(payload.messages)) {
						const tail = payload.messages.filter(
							(m: any) => !(m?.role === "system" && (!m.content || m.content === "")),
						);
						const lastRole = wirePrefix[wirePrefix.length - 1]?.role;
						const needsBridge =
							(lastRole === "user" || lastRole === "tool") && tail[0]?.role === "user";
						payload.messages = needsBridge
							? [...wirePrefix, { role: "assistant", content: "Starting probe." }, ...tail]
							: [...wirePrefix, ...tail];
					}
				}
				return payload;
			};

			activeDepth += 1;
			let finalFinding = "";
			try {
				for (let turn = 1; turn <= maxTurns; turn++) {
					if (signal?.aborted) {
						finalFinding = "(probe aborted)";
						break;
					}
					stats.turns = turn;
					onUpdate?.({
						content: [{ type: "text", text: `probe[${params.label}] turn ${turn}/${maxTurns}…` }],
						details: { label: params.label, turn, maxTurns },
					});

					const assistantMsg = await ctx.modelRegistry.complete(
						model,
						{
							systemPrompt: wirePrefix ? "" : systemPrompt,
							messages: wirePrefix ? branchOnlyMessages : branchMessages,
							tools: probeTools as any,
						},
						{
							signal,
							sessionId: parentSessionId,
							...(parentReasoning ? { reasoning: parentReasoning } : {}),
							onPayload: buildPayloadPatcher(),
						} as any,
					);

					const u = (assistantMsg as any).usage;
					if (u) {
						const inp = Number(u.input ?? 0);
						const cr = Number(u.cacheRead ?? 0);
						const out = Number(u.output ?? 0);
						const cost = Number(u.cost?.total ?? 0);
						stats.inputTokens += inp;
						stats.cacheReadTokens += cr;
						stats.outputTokens += out;
						stats.costUsd += cost;
						if (turn === 1) {
							stats.firstTurnInput = inp;
							stats.firstTurnCacheRead = cr;
						}
					}

					branchMessages.push(assistantMsg);
					branchOnlyMessages.push(assistantMsg);
					const calls = extractToolCalls(assistantMsg);
					if (calls.length === 0) {
						finalFinding = extractAssistantText(assistantMsg);
						break;
					}

					for (const call of calls) {
						stats.toolCalls += 1;
						if (PROBE_BLOCKED_TOOLS.has(call.name)) {
							const blockedRes = {
								role: "toolResult",
								toolCallId: call.id,
								toolName: call.name,
								content: [{ type: "text", text: `Tool ${call.name} is not available inside probe.` }],
								isError: true,
								timestamp: Date.now(),
							};
							branchMessages.push(blockedRes);
							branchOnlyMessages.push(blockedRes);
							continue;
						}
						let outcome: { result: { content: any; details?: any }; isError?: boolean };
						if (call.name === "codemode") {
							const cmTool = getInnerCodemodeTool();
							if (!cmTool) {
								outcome = {
									result: { content: [{ type: "text", text: "codemode unavailable inside probe" }] },
									isError: true,
								};
							} else {
								const probeCtx: ExtensionToolContext = {
									...ctx,
									tools: ctx.tools.filter((t) => !PROBE_BLOCKED_TOOLS.has(t.name)),
									executeTool: async (nestedName, nestedArgs, opts) => {
										if (PROBE_BLOCKED_TOOLS.has(nestedName)) {
											return {
												toolCall: { type: "toolCall", id: call.id, name: nestedName, arguments: nestedArgs as any },
												result: { content: [{ type: "text", text: `Tool ${nestedName} is not available inside probe.` }], details: {} },
												isError: true,
											};
										}
										return ctx.executeTool(nestedName, nestedArgs, opts);
									},
								};
								try {
									const res = await cmTool.execute(call.id, call.arguments, signal, undefined, probeCtx);
									outcome = { result: res, isError: Boolean(res?.isError) };
								} catch (cmErr: any) {
									outcome = {
										result: { content: [{ type: "text", text: `codemode error: ${cmErr?.message ?? String(cmErr)}` }] },
										isError: true,
									};
								}
							}
						} else {
							outcome = await ctx.executeTool(call.name, call.arguments, { signal });
						}
						const toolRes = {
							role: "toolResult",
							toolCallId: call.id,
							toolName: call.name,
							content: outcome.result.content,
							details: outcome.result.details,
							isError: outcome.isError ?? false,
							timestamp: Date.now(),
						};
						branchMessages.push(toolRes);
						branchOnlyMessages.push(toolRes);
					}

					if (turn === maxTurns) {
						const synthPrompt = {
							role: "user",
							content: [
								{
									type: "text",
									text: "Turn budget reached. Summarize your exact factual findings concisely now (no more tool calls).",
								},
							],
							timestamp: Date.now(),
						};
						branchMessages.push(synthPrompt);
						branchOnlyMessages.push(synthPrompt);
						const synth = await ctx.modelRegistry.complete(
							model,
							{
								systemPrompt: wirePrefix ? "" : systemPrompt,
								messages: wirePrefix ? branchOnlyMessages : branchMessages,
								tools: probeTools as any,
							},
							{
								signal,
								sessionId: parentSessionId,
								...(parentReasoning ? { reasoning: parentReasoning } : {}),
								onPayload: buildPayloadPatcher(),
							} as any,
						);
						const su = (synth as any).usage;
						if (su) {
							stats.inputTokens += Number(su.input ?? 0);
							stats.cacheReadTokens += Number(su.cacheRead ?? 0);
							stats.outputTokens += Number(su.output ?? 0);
							stats.costUsd += Number(su.cost?.total ?? 0);
						}
						finalFinding = extractAssistantText(synth);
					}
				}
			} catch (err: any) {
				finalFinding = `probe error: ${err?.message ?? String(err)}`;
			} finally {
				activeDepth -= 1;
				stats.elapsedMs = Date.now() - startedAt;
			}

			const summary = formatProbeSummary(params.label, finalFinding, stats);
			return {
				content: [{ type: "text", text: summary }],
				details: { label: params.label, stats },
			};
		},
	});
}
