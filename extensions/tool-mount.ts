/**
 * Dynamic Tool Mounting + Lazy Skill Lookup Extension (`tool-mount.ts`)
 *
 * Implements Freehand's "minimal toolset by default, pull specialist tools on demand"
 * thesis inside Pi (always on):
 *
 * 1. Sessions start with only core primitives (`read`, `edit`, `write`, `bash`,
 *    `codemode`, OptChat navigation `zoom`/`search`/`date`, `session_state`,
 *    `mount_tools`, and `fork_*`), trimming ~20 specialist tool schemas from every
 *    provider request.
 * 2. The 35-skill `<available_skills>` wall is stripped from the system prompt on
 *    `before_agent_start` and replaced with a 1-line note pointing to `mount_tools`
 *    (`skill_query` parameter) so skills are pulled on demand.
 * 3. `mount_tools` lets the model list bundles, mount/unmount bundles or individual
 *    tools (`pi.setActiveTools`), reset to core, or search/locate skills.
 * 4. `/tools` slash command lets the user inspect or mount tools (`status` | `slim` | `full`).
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import {
	applyToolMountMutation,
	computeSlimToolSet,
	condenseCodemodeSection,
	DEFAULT_TOOL_BUNDLES,
	formatBundleInventory,
	searchSkills,
	type SkillIndexEntry,
} from "../lib/tool-mount-core.ts";

export default function toolMountExtension(pi: ExtensionAPI) {
	let slimAppliedForSession = false;
	let cachedSkills: SkillIndexEntry[] = [];
	let initTimer: ReturnType<typeof setTimeout> | undefined;

	const applySlimIfNeeded = () => {
		if (slimAppliedForSession) return;
		const all = pi.getAllTools().map((t) => t.name);
		if (all.length === 0) return;
		const slim = computeSlimToolSet(all);
		if (slim.length > 0 && slim.length < all.length) {
			pi.setActiveTools(slim);
			slimAppliedForSession = true;
		}
	};

	const updateStatusBadge = (ctx: ExtensionContext) => {
		const activeCount = pi.getActiveTools().length;
		const totalCount = pi.getAllTools().length;
		ctx.ui.setStatus(
			"tool-mount",
			ctx.ui.theme.fg("muted", `tools:${activeCount}/${totalCount}`),
		);
	};

	pi.on("session_start", (_event, ctx) => {
		slimAppliedForSession = false;
		if (initTimer) clearTimeout(initTimer);
		// Defer one tick so all extensions have finished registering their tools.
		initTimer = setTimeout(() => {
			initTimer = undefined;
			try {
				applySlimIfNeeded();
				updateStatusBadge(ctx);
			} catch {
				// Ignore stale ctx/runtime if session shut down before tick fired
			}
		}, 0);
		initTimer.unref?.();
	});

	pi.on("session_shutdown", () => {
		if (initTimer) {
			clearTimeout(initTimer);
			initTimer = undefined;
		}
	});

	pi.on("before_agent_start", (event, ctx) => {
		applySlimIfNeeded();
		// Capture the full discovered skill catalog before trimming the prompt.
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
				`Call mount_tools({ skill_query: "<topic>" }) to find relevant skills and their SKILL.md paths, then read them.`;
		}
		updateStatusBadge(ctx);
	});

	// Condense verbose built-in codemode declarations (read/bash/edit/write) into 1-line signatures.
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

	// Session basics: OSC52 clipboard inside Rex TUI + NUL-byte bash guard.
	pi.on("session_start", (_event, ctx) => {
		if (
			ctx.mode === "tui" &&
			process.platform === "linux" &&
			(process.env.TERM_PROGRAM === "rex" || process.env.TERM === "xterm-rex")
		) {
			process.env.PI_CLIPBOARD_OSC52 ??= "1";
		}
	});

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

	pi.registerTool({
		name: "mount_tools",
		label: "mount_tools",
		description:
			"Dynamically mount or unmount specialist tool bundles (bg, web, agents, automations, secrets, tla, ui) or individual tools, list available bundles, or search on-demand skills by keyword.",
		parameters: Type.Object({
			mount: Type.Optional(
				Type.Array(Type.String(), {
					description: "Bundle IDs (e.g. 'web', 'tla', 'bg', 'agents', 'automations', 'secrets', 'ui', 'all') or exact tool names to mount.",
				}),
			),
			unmount: Type.Optional(
				Type.Array(Type.String(), {
					description: "Bundle IDs or tool names to unmount when no longer needed.",
				}),
			),
			reset: Type.Optional(
				Type.Boolean({
					description: "Reset active tools back to the slim core set before applying mount/unmount.",
				}),
			),
			skill_query: Type.Optional(
				Type.String({
					description: "Search available skills by keyword (returns name, description, and SKILL.md path).",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const all = pi.getAllTools().map((t) => t.name);
			const current = pi.getActiveTools();
			const out: string[] = [];

			const hasMutation =
				Boolean(params.reset) ||
				(Array.isArray(params.mount) && params.mount.length > 0) ||
				(Array.isArray(params.unmount) && params.unmount.length > 0);

			if (hasMutation) {
				const res = applyToolMountMutation(
					current,
					all,
					{
						mount: params.mount,
						unmount: params.unmount,
						reset: params.reset,
					},
					DEFAULT_TOOL_BUNDLES,
				);
				pi.setActiveTools(res.nextActive);
				slimAppliedForSession = true;
				updateStatusBadge(ctx);
				out.push(
					`Mounted=${res.added.length ? res.added.join(", ") : "none"} | Unmounted=${res.removed.length ? res.removed.join(", ") : "none"} | Active=${res.nextActive.length}/${all.length}`,
				);
				if (res.unknown.length > 0) {
					out.push(`Unknown: ${res.unknown.join(", ")}`);
				}
			} else if (!params.skill_query) {
				out.push(formatBundleInventory(current, all, DEFAULT_TOOL_BUNDLES));
			}

			if (params.skill_query !== undefined) {
				const hits = searchSkills(cachedSkills, params.skill_query, 10);
				if (hits.length === 0) {
					out.push(`Skills matching "${params.skill_query}": none (total indexed: ${cachedSkills.length})`);
				} else {
					out.push(`Skills matching "${params.skill_query}" (${hits.length}/${cachedSkills.length}):`);
					for (const s of hits) {
						out.push(`- ${s.name}: ${s.description}\n  path: ${s.filePath}`);
					}
				}
			}

			return {
				content: [{ type: "text", text: out.join("\n") }],
				details: {
					activeCount: pi.getActiveTools().length,
					totalCount: all.length,
				},
			};
		},
	});

	pi.registerCommand("tools", {
		description: "Inspect or adjust active tools: /tools [status|reset|all]",
		handler: async (args, ctx) => {
			const cmd = args.trim().toLowerCase() || "status";
			const all = pi.getAllTools().map((t) => t.name);
			if (cmd === "reset" || cmd === "slim") {
				slimAppliedForSession = true;
				const slim = computeSlimToolSet(all);
				pi.setActiveTools(slim);
				updateStatusBadge(ctx);
				ctx.ui.notify(`Reset to slim core tools (${slim.length}/${all.length} active).`, "info");
				return;
			}
			if (cmd === "all" || cmd === "full") {
				slimAppliedForSession = true;
				pi.setActiveTools(all);
				updateStatusBadge(ctx);
				ctx.ui.notify(`Mounted all tools (${all.length}/${all.length} active).`, "info");
				return;
			}
			const inv = formatBundleInventory(pi.getActiveTools(), all, DEFAULT_TOOL_BUNDLES);
			ctx.ui.notify(inv, "info");
		},
	});
}
