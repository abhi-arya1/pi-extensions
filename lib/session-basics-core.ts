/**
 * Pure helpers for `session-basics.ts`:
 * - Condensing verbose built-in codemode tool declarations into 1-line signatures
 *   (derived accurately from the actual declaration block so standalone loads never drift)
 * - On-demand skill keyword search (so the 47-skill wall stays out of the system prompt)
 */

export interface SkillIndexEntry {
	name: string;
	description: string;
	filePath: string;
}

type SignatureRenderer = string | ((block: string) => string);

function renderBashSignature(block: string): string {
	const hasBackground = /\bbackground\??\s*:/.test(block);
	const hasWakeOnExit = /\bwakeOnExit\??\s*:/.test(block);
	const hasStructuredExit = /\bexit_code\??\s*:/.test(block);

	const params = ["command", "timeout?"];
	if (hasBackground) params.push("background?");
	if (hasWakeOnExit) params.push("wakeOnExit?");

	const ret = hasStructuredExit
		? hasBackground
			? "{output, truncated, exit_code?, wall_time_seconds, backgrounded?, job_id?, log_path?}"
			: "{output, truncated, exit_code, wall_time_seconds, full_output_path?}"
		: "text";

	return `bash({${params.join(", ")}}) → ${ret}; preserve regex backslashes: String.raw\`rg "a\\s+b"\``;
}

const CONCISE_CODEMODE_SIGNATURES: Record<string, SignatureRenderer> = {
	read: "read({path, offset?, limit?}) → text or image; offset is a 1-based line number",
	bash: renderBashSignature,
	edit: "edit({path, edits:[{oldText,newText}]}) → text; exact unique non-overlapping matches",
	write: "write({path, content}) → text; creates or overwrites",
	zoom: "zoom({id, n?, offset?, limit?}) → open memory view line id+n (n=1 whole msg) or subagent run id",
	date: "date({id}) → date/time of message id",
	search: "search({text, before?}) → find messages containing text (newest first)",
	spawn: "spawn({tasks:[{task, cwd?, model?, thinking?}]}) → start headless OptChat background subagents",
	tell: "tell({id, message}) → send message to running/finished OptChat subagent or window",
	models: "models({provider?}) → list model IDs for OptChat subagents",
	sudo_exec: "sudo_exec({command, reason?}) → run elevated command with user confirmation",
	web_search: "web_search({query?, queries?, numResults?, domainFilter?, includeContent?, provider?}) → multi-provider web search (prefer tools.web.search for fast default search)",
	fetch_content: "fetch_content({url?, urls?, mode?, prompt?, auth?}) → fetch pages/PDFs/GitHub/video (prefer tools.web.open for plain pages)",
	get_search_content: "get_search_content({responseId, offset?, limit?, findText?}) → page/search stored web_search/fetch_content results",
	source_check: "source_check({claim, queries?, numResults?, fetchContent?}) → gather cited passages for a claim",
};

const CONDENSE_NAMES = Object.keys(CONCISE_CODEMODE_SIGNATURES).join("|");
const CONDENSE_RE = new RegExp(
	`^### \`(${CONDENSE_NAMES})\`\\n(?:(?!^### )[\\s\\S])*?^codemode tool declaration:\\n\`\`\`ts\\n[\\s\\S]*?^\`\`\`$`,
	"gm",
);

export function condenseCodemodeSection(section: string): string {
	return section.replace(CONDENSE_RE, (fullMatch: string, name: string) => {
		const entry = CONCISE_CODEMODE_SIGNATURES[name];
		const sig = typeof entry === "function" ? entry(fullMatch) : entry;
		return `tools.${sig}`;
	});
}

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
