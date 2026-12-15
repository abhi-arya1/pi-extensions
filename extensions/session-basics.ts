/**
 * Session Basics & Lazy Skills Extension (`session-basics.ts`)
 *
 * Lightweight codemode-only session hygiene (zero tool mounting):
 * 1. OSC52 clipboard inside Rex TUI on Linux + NUL-byte bash guard.
 * 2. Condenses verbose built-in codemode tool declarations into 1-line signatures.
 * 3. Strips the large `<available_skills>` prompt wall and exposes `find_skills`
 *    (`exposure: "codemode"`) for on-demand local skill lookup.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	condenseCodemodeSection,
	searchSkills,
	type SkillIndexEntry,
} from "../lib/session-basics-core.ts";

export default function sessionBasicsExtension(pi: ExtensionAPI) {
	let cachedSkills: SkillIndexEntry[] = [];

	// OSC52 clipboard inside Rex TUI on Linux
	pi.on("session_start", (_event, ctx) => {
		if (
			ctx.mode === "tui" &&
			process.platform === "linux" &&
			(process.env.TERM_PROGRAM === "rex" || process.env.TERM === "xterm-rex")
		) {
			process.env.PI_CLIPBOARD_OSC52 ??= "1";
		}
	});

	// Block NUL bytes in bash commands (common JS-string escape mistake in codemode)
	pi.on("tool_call", (event) => {
		if (event.toolName !== "bash") return;
		if (typeof event.input.command === "string" && event.input.command.includes("\0")) {
			return {
				block: true,
				reason:
					"Bash command contains a NUL byte. Use String.raw for literal backslashes or tools.write for source files.",
			};
		}
	});

	// Strip the large <available_skills> wall and expose on-demand search via tools.find_skills
	pi.on("before_agent_start", (event) => {
		if (Array.isArray(event.systemPromptOptions.skills) && event.systemPromptOptions.skills.length > 0) {
			cachedSkills = event.systemPromptOptions.skills.map((s) => ({
				name: s.name,
				description: s.description,
				filePath: s.filePath,
			}));
		}

		if (cachedSkills.length > 0) {
			event.systemPromptOptions.skills = [];
			event.systemPromptOptions.sections.lazy_skills =
				`${cachedSkills.length} skills available on demand (not preloaded to save context). ` +
				`Call tools.find_skills({ query: "<topic>" }) to find relevant skills and their SKILL.md paths, then read them.`;
		}
	});

	// Condense verbose built-in codemode declarations into 1-line signatures
	pi.on("context_with_system", ({ messages }) => {
		let changed = false;
		const next = messages.map((m) => {
			if (m.role !== "system" || !m.sections?.codemode) return m;
			const codemode = condenseCodemodeSection(m.sections.codemode);
			if (codemode === m.sections.codemode) return m;
			changed = true;
			return { ...m, sections: { ...m.sections, codemode } };
		});
		return changed ? { messages: next } : undefined;
	});

	pi.registerTool({
		name: "find_skills",
		label: "find_skills",
		exposure: "codemode",
		description: "Search available local skills by keyword (returns name, description, and SKILL.md path).",
		parameters: Type.Object({
			query: Type.Optional(
				Type.String({
					description: "Keyword(s) to match against skill names and descriptions. Omit to list the first few skills.",
				}),
			),
			limit: Type.Optional(
				Type.Number({
					description: "Maximum number of matching skills to return (default 10).",
				}),
			),
		}),
		async execute(_toolCallId, params) {
			const query = params.query ?? "";
			const limit = typeof params.limit === "number" && params.limit > 0 ? Math.min(params.limit, 50) : 10;
			const hits = searchSkills(cachedSkills, query, limit);
			const text =
				hits.length === 0
					? `Skills matching "${query}": none (total indexed: ${cachedSkills.length})`
					: [
							`Skills matching "${query}" (${hits.length}/${cachedSkills.length}):`,
							...hits.map((s) => `- ${s.name}: ${s.description}\n  path: ${s.filePath}`),
						].join("\n");
			return {
				content: [{ type: "text", text }],
				details: { matched: hits.length, total: cachedSkills.length },
			};
		},
	});
}
