/**
 * Pure core logic for `tool-mount.ts` (dynamic tool mounting + lazy skill index).
 * Zero Pi runtime dependencies so it is fast to test with `node --test`.
 */

export interface ToolBundleDef {
	id: string;
	description: string;
	/** Exact tool names or trailing-wildcard prefixes (e.g. "tla_*"). */
	patterns: string[];
}

export interface SkillIndexEntry {
	name: string;
	description: string;
	filePath: string;
}

/**
 * Core tools kept mounted by default when slim mode is enabled.
 * Matches Freehand's minimal-primitive thesis while preserving OptChat memory navigation
 * and Executor codemode access.
 */
export const CORE_TOOL_NAMES = new Set<string>([
	"read",
	"edit",
	"write",
	"bash",
	"codemode",
	"web__open",
	"web__search",
	"zoom",
	"search",
	"date",
	"session_state",
	"mount_tools",
	"probe",
	"statusbar",
	"goal",
]);

/**
 * Logical specialist bundles that can be mounted/unmounted on demand.
 */
export const DEFAULT_TOOL_BUNDLES: ToolBundleDef[] = [
	{
		id: "bg",
		description: "Background bash command inspection & control (cmd: list, zoom, wait, kill)",
		patterns: ["cmd"],
	},
	{
		id: "web",
		description: "Web search, page/PDF/GitHub fetching, and source verification",
		patterns: ["web_search", "fetch_content", "get_search_content", "source_check"],
	},
	{
		id: "agents",
		description: "OptChat background subagents (spawn, tell, models)",
		patterns: ["spawn", "tell", "models"],
	},
	{
		id: "automations",
		description: "Scheduled & webhook background automations (automation: create, list, toggle, delete)",
		patterns: ["automation"],
	},
	{
		id: "secrets",
		description: "One-off RAM secret HTTP fetch & shell injection (secret: list, fetch, exec)",
		patterns: ["secret"],
	},
	{
		id: "tla",
		description: "TLA+ formal verification & trace conformance (tla_*)",
		patterns: ["tla_*"],
	},
	{
		id: "ui",
		description: "Interactive user questions, elevated sudo, and session self-reload",
		patterns: ["ask_questions", "sudo_exec", "pi_reload"],
	},
];

export function matchesPattern(toolName: string, pattern: string): boolean {
	if (pattern.endsWith("*")) {
		return toolName.startsWith(pattern.slice(0, -1));
	}
	return toolName === pattern;
}

/**
 * Resolve bundle IDs or explicit tool names against the set of all registered tools.
 */
export function resolveToolsToMount(
	requested: readonly string[],
	allRegisteredTools: readonly string[],
	bundles: readonly ToolBundleDef[] = DEFAULT_TOOL_BUNDLES,
): { matched: string[]; unknown: string[] } {
	const registeredSet = new Set(allRegisteredTools);
	const bundleMap = new Map(bundles.map((b) => [b.id, b]));
	const matched = new Set<string>();
	const unknown: string[] = [];

	for (const raw of requested) {
		const item = raw.trim();
		if (!item) continue;
		if (item === "all") {
			for (const t of allRegisteredTools) matched.add(t);
			continue;
		}
		if (item === "core") {
			for (const t of allRegisteredTools) {
				if (CORE_TOOL_NAMES.has(t)) matched.add(t);
			}
			continue;
		}
		const bundle = bundleMap.get(item);
		if (bundle) {
			for (const t of allRegisteredTools) {
				if (bundle.patterns.some((p) => matchesPattern(t, p))) {
					matched.add(t);
				}
			}
			continue;
		}
		if (item.includes("*")) {
			const hits = allRegisteredTools.filter((t) => matchesPattern(t, item));
			if (hits.length > 0) {
				for (const h of hits) matched.add(h);
			} else {
				unknown.push(item);
			}
			continue;
		}
		if (registeredSet.has(item)) {
			matched.add(item);
		} else {
			unknown.push(item);
		}
	}

	return { matched: [...matched], unknown };
}

/**
 * Compute the slim default toolset from all currently registered tools.
 * Always keeps CORE_TOOL_NAMES that exist in `allRegisteredTools`.
 */
export function computeSlimToolSet(allRegisteredTools: readonly string[]): string[] {
	return allRegisteredTools.filter((t) => CORE_TOOL_NAMES.has(t));
}

/**
 * Apply mount/unmount mutations while protecting `mount_tools` itself from accidental unmount.
 */
export function applyToolMountMutation(
	currentActive: readonly string[],
	allRegisteredTools: readonly string[],
	opts: { mount?: readonly string[]; unmount?: readonly string[]; reset?: boolean },
	bundles: readonly ToolBundleDef[] = DEFAULT_TOOL_BUNDLES,
): { nextActive: string[]; added: string[]; removed: string[]; unknown: string[] } {
	const before = new Set(currentActive);
	const next = opts.reset ? new Set(computeSlimToolSet(allRegisteredTools)) : new Set(currentActive);
	const unknown: string[] = [];

	if (opts.mount && opts.mount.length > 0) {
		const res = resolveToolsToMount(opts.mount, allRegisteredTools, bundles);
		for (const t of res.matched) next.add(t);
		unknown.push(...res.unknown);
	}

	if (opts.unmount && opts.unmount.length > 0) {
		const res = resolveToolsToMount(opts.unmount, allRegisteredTools, bundles);
		for (const t of res.matched) {
			if (t !== "mount_tools") next.delete(t);
		}
		unknown.push(...res.unknown);
	}

	// Never let mount_tools lock itself out if it is registered
	if (allRegisteredTools.includes("mount_tools")) {
		next.add("mount_tools");
	}

	// Preserve deterministic ordering based on allRegisteredTools
	const nextActive = allRegisteredTools.filter((t) => next.has(t));
	const added = nextActive.filter((t) => !before.has(t));
	const removed = [...before].filter((t) => !next.has(t));
	return { nextActive, added, removed, unknown };
}

/**
 * Format a compact one-line-per-bundle inventory of available bundles and unmounted tools.
 */
export function formatBundleInventory(
	activeTools: readonly string[],
	allRegisteredTools: readonly string[],
	bundles: readonly ToolBundleDef[] = DEFAULT_TOOL_BUNDLES,
): string {
	const activeSet = new Set(activeTools);
	const lines: string[] = [
		`Active (${activeTools.length}/${allRegisteredTools.length}): ${activeTools.join(", ")}`,
		"",
		"Bundles (pass bundle id or tool name to mount_tools):",
	];
	const covered = new Set<string>(CORE_TOOL_NAMES);
	for (const b of bundles) {
		const members = allRegisteredTools.filter((t) => b.patterns.some((p) => matchesPattern(t, p)));
		if (members.length === 0) continue;
		for (const m of members) covered.add(m);
		const mountedCount = members.filter((m) => activeSet.has(m)).length;
		const status = mountedCount === members.length ? "mounted" : mountedCount > 0 ? `${mountedCount}/${members.length}` : "unmounted";
		lines.push(`- ${b.id} [${status}]: ${members.join(", ")} — ${b.description}`);
	}
	const other = allRegisteredTools.filter((t) => !covered.has(t));
	if (other.length > 0) {
		lines.push(`- other: ${other.join(", ")}`);
	}
	return lines.join("\n");
}

/**
 * Condense verbose built-in codemode tool declarations (`read`, `bash`, `edit`, `write`)
 * into single-line signatures so every turn avoids paying ~500+ tokens of boilerplate.
 */
const CONCISE_CODEMODE_SIGNATURES: Record<string, string> = {
	read: "read({path, offset?, limit?}) → text or image; offset is a 1-based line number",
	bash: "bash({command, timeout?, background?, wakeOnExit?}) → text; preserve regex backslashes: String.raw`rg \"a\\s+b\"`",
	edit: "edit({path, edits:[{oldText,newText}]}) → text; exact unique non-overlapping matches",
	write: "write({path, content}) → text; creates or overwrites",
};

export function condenseCodemodeSection(section: string): string {
	return section.replace(
		/^### `(read|bash|edit|write)`\n(?:(?!^### )[\s\S])*?^codemode tool declaration:\n```ts\n[\s\S]*?^```$/gm,
		(_, name: string) => `tools.${CONCISE_CODEMODE_SIGNATURES[name]}`,
	);
}

/**
 * Simple scored search over skills (name + description).
 */
export function searchSkills(
	skills: readonly SkillIndexEntry[],
	query: string,
	limit = 8,
): SkillIndexEntry[] {
	const q = query.trim().toLowerCase();
	if (!q) return skills.slice(0, limit);
	const terms = q.split(/\s+/).filter(Boolean);
	const scored: Array<{ skill: SkillIndexEntry; score: number }> = [];
	for (const s of skills) {
		const nameL = s.name.toLowerCase();
		const descL = s.description.toLowerCase();
		let score = 0;
		for (const term of terms) {
			if (nameL === term) score += 10;
			else if (nameL.includes(term)) score += 5;
			if (descL.includes(term)) score += 2;
		}
		if (score > 0) scored.push({ skill: s, score });
	}
	scored.sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));
	return scored.slice(0, limit).map((x) => x.skill);
}
