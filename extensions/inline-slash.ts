import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { stripFrontmatter, type ExtensionAPI, type ExtensionContext, type SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import {
	fuzzyFilter,
	type AutocompleteItem,
	type AutocompleteProvider,
	type AutocompleteSuggestions,
} from "@earendil-works/pi-tui";

/**
 * Inline Slash Skills & Commands Extension
 *
 * Allows typing `/skill:...` (and other inline `/slash` skill commands) at any
 * position in a prompt — not just at column 0 of line 0:
 *
 * 1. Autocomplete: Wraps Pi's autocomplete provider so `/` preceded by
 *    whitespace or opening wrappers (`(`, `[`, `{`, `<`, `` ` ``) anywhere in
 *    the prompt offers fuzzy skill (and prompt template) completions.
 *    Paired with `prompt-stash.ts`'s `NativePromptEditor`, typing `/` mid-prompt
 *    auto-triggers the menu without submitting on Enter.
 * 2. Input expansion: Expands any inline `/skill:<name>` tokens in the submitted
 *    prompt into `<skill name="..." location="...">...</skill>` blocks while
 *    preserving the surrounding prompt text (and skipping fenced/inline code).
 */

const TOKEN_DELIMITERS = new Set([" ", "\t", "\n", "\r", '"', "'", "="]);
const OPENING_WRAPPERS = new Set(["(", "[", "{", "<", "`"]);
const INLINE_SKILL_TOKEN_RE = /^\/([a-zA-Z0-9._:-]*)$/;

interface InlineSlashMatch {
	/** The full matched prefix including leading `/`, e.g. `/rex` or `/skill:rex` */
	prefix: string;
	/** The query after `/`, e.g. `rex` or `skill:rex` */
	query: string;
	/** Start column of `/` in the line */
	slashCol: number;
}

/**
 * Extract an inline `/...` token at the cursor when it is NOT at the start of
 * line 0 (which Pi's built-in CombinedAutocompleteProvider already handles).
 *
 * Returns null if the token contains a second `/` (e.g. `/tmp/foo`), so file
 * path completion continues to work normally.
 */
export function extractInlineSlashPrefix(
	lines: string[],
	cursorLine: number,
	cursorCol: number,
): InlineSlashMatch | null {
	const currentLine = lines[cursorLine] ?? "";
	const textBeforeCursor = currentLine.slice(0, cursorCol);

	// Line 0 at start-of-message is already handled natively by CombinedAutocompleteProvider.
	if (cursorLine === 0 && textBeforeCursor.trimStart().startsWith("/") && !textBeforeCursor.trimStart().includes(" ")) {
		return null;
	}

	// Scan backwards from cursorCol to find the start of the current token.
	let start = cursorCol;
	while (start > 0) {
		const ch = textBeforeCursor[start - 1];
		if (TOKEN_DELIMITERS.has(ch) || OPENING_WRAPPERS.has(ch)) {
			break;
		}
		start--;
	}

	const token = textBeforeCursor.slice(start);
	if (!token.startsWith("/")) return null;

	// If there's another `/` inside the token, it's a path like `/tmp/foo`, not a slash command.
	if (token.indexOf("/", 1) !== -1) return null;

	// Validate allowed command characters after `/`.
	if (!INLINE_SKILL_TOKEN_RE.test(token)) return null;

	// Require `/` to be at line start (for lines > 0) or preceded by a delimiter / opening wrapper.
	if (start > 0) {
		const prev = textBeforeCursor[start - 1];
		if (!TOKEN_DELIMITERS.has(prev) && !OPENING_WRAPPERS.has(prev)) {
			return null;
		}
	}

	return {
		prefix: token,
		query: token.slice(1),
		slashCol: start,
	};
}

interface InlineCommandEntry {
	name: string;
	label: string;
	description?: string;
	source: SlashCommandInfo["source"];
}

function getInlineCommands(pi: ExtensionAPI): InlineCommandEntry[] {
	const commands = pi.getCommands();
	const items: InlineCommandEntry[] = [];
	const seen = new Set<string>();

	// Prioritize skills first, then prompt templates (inline-expandable).
	for (const cmd of commands) {
		if (cmd.source !== "skill" && cmd.source !== "prompt") continue;
		if (seen.has(cmd.name)) continue;
		seen.add(cmd.name);
		items.push({
			name: cmd.name,
			label: cmd.name,
			description: cmd.description || undefined,
			source: cmd.source,
		});
	}

	// Sort skills ahead of prompt templates while preserving relative order
	items.sort((a, b) => {
		if (a.source === b.source) return 0;
		return a.source === "skill" ? -1 : 1;
	});

	return items;
}

function filterInlineCommands(commands: InlineCommandEntry[], query: string): AutocompleteItem[] {
	// Match Pi's CombinedAutocompleteProvider skill fuzzy matching:
	// bare skill name matches first (e.g. "/rex" matches "skill:rex"),
	// followed by full "skill:..." matches.
	const bareNameMatches = fuzzyFilter(commands, query, (item) =>
		item.name.startsWith("skill:") ? item.name.slice("skill:".length) : item.name,
	);
	const bareNameSet = new Set(bareNameMatches);
	const fullNameOnlyMatches = fuzzyFilter(
		commands.filter((item) => item.name.startsWith("skill:") && !bareNameSet.has(item)),
		query,
		(item) => item.name,
	);

	return [...bareNameMatches, ...fullNameOnlyMatches].map((item) => ({
		value: item.name,
		label: item.label,
		...(item.description ? { description: item.description } : {}),
	}));
}

function isInlineSlashApply(lines: string[], cursorLine: number, cursorCol: number, prefix: string): boolean {
	if (!prefix.startsWith("/") || prefix.indexOf("/", 1) !== -1) return false;
	const currentLine = lines[cursorLine] ?? "";
	const beforePrefix = currentLine.slice(0, Math.max(0, cursorCol - prefix.length));
	// Line 0 start-of-message is handled by the base provider.
	if (cursorLine === 0 && beforePrefix.trim() === "") return false;
	if (beforePrefix.length === 0) return true;
	const prev = beforePrefix[beforePrefix.length - 1];
	return TOKEN_DELIMITERS.has(prev) || OPENING_WRAPPERS.has(prev);
}

/**
 * Split text into code and non-code segments so we never expand `/skill:...`
 * inside fenced code blocks (```...```) or inline code spans (`...`).
 */
function splitByCodeSpans(text: string): Array<{ text: string; isCode: boolean }> {
	const segments: Array<{ text: string; isCode: boolean }> = [];
	const codeRe = /```[\s\S]*?```|`[^`\n]*`/g;
	let lastIndex = 0;
	let match: RegExpExecArray | null;

	while ((match = codeRe.exec(text)) !== null) {
		if (match.index > lastIndex) {
			segments.push({ text: text.slice(lastIndex, match.index), isCode: false });
		}
		segments.push({ text: match[0], isCode: true });
		lastIndex = match.index + match[0].length;
	}

	if (lastIndex < text.length) {
		segments.push({ text: text.slice(lastIndex), isCode: false });
	}

	return segments;
}

interface ResolvedSkill {
	name: string;
	filePath: string;
	baseDir: string;
}

function buildSkillMap(pi: ExtensionAPI): Map<string, ResolvedSkill> {
	const map = new Map<string, ResolvedSkill>();
	for (const cmd of pi.getCommands()) {
		if (cmd.source !== "skill") continue;
		const skillName = cmd.name.startsWith("skill:") ? cmd.name.slice("skill:".length) : cmd.name;
		const filePath = cmd.sourceInfo?.path;
		if (!filePath || !existsSync(filePath)) continue;
		const baseDir = cmd.sourceInfo?.baseDir ?? path.dirname(filePath);
		map.set(skillName, { name: skillName, filePath, baseDir });
	}
	return map;
}

function readSkillBlock(skill: ResolvedSkill): string | null {
	try {
		const raw = readFileSync(skill.filePath, "utf-8");
		const body = stripFrontmatter(raw).trim();
		return `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
	} catch {
		return null;
	}
}

/**
 * Expand inline `/skill:<name>` tokens anywhere in `text`.
 *
 * - If the prompt starts with `/skill:<name>` (and has no other inline skills),
 *   leave it untouched so Pi's native `_expandSkillCommand` handles it cleanly
 *   (including Pi's collapsible SkillInvocationMessageComponent rendering).
 * - If there are inline `/skill:<name>` tokens anywhere else (or multiple skills),
 *   prepend the deduplicated `<skill ...>` block(s) before the prompt and replace
 *   each inline `/skill:<name>` mention with a clean skill reference (or strip it
 *   if it was standalone on its own line).
 */
function expandInlineSkills(text: string, skillMap: Map<string, ResolvedSkill>): string | null {
	if (skillMap.size === 0 || !text.includes("/skill:")) return null;

	// Find all `/skill:<name>` matches outside code spans.
	const tokenRe = /(^|[\s(\[{<"'=])\/skill:([a-zA-Z0-9._-]+)(?=$|[\s)\]}>"'.,;:!?])/gm;

	const segments = splitByCodeSpans(text);
	const foundSkills: ResolvedSkill[] = [];
	const seenSkillNames = new Set<string>();
	let hasNonLeadingSkill = false;
	let leadingSkillCount = 0;

	let offset = 0;
	for (const seg of segments) {
		if (!seg.isCode) {
			tokenRe.lastIndex = 0;
			let m: RegExpExecArray | null;
			while ((m = tokenRe.exec(seg.text)) !== null) {
				const skillName = m[2];
				const skill = skillMap.get(skillName);
				if (!skill) continue;

				const tokenStart = offset + m.index + m[1].length;
				if (tokenStart === 0) {
					leadingSkillCount++;
				} else {
					hasNonLeadingSkill = true;
				}

				if (!seenSkillNames.has(skillName)) {
					seenSkillNames.add(skillName);
					foundSkills.push(skill);
				}
			}
		}
		offset += seg.text.length;
	}

	// Nothing to expand, or it's strictly a single leading `/skill:name` which Pi already handles natively.
	if (foundSkills.length === 0 || (!hasNonLeadingSkill && leadingSkillCount === 1)) {
		return null;
	}

	// Build skill blocks
	const blocks: string[] = [];
	const expandedNames = new Set<string>();
	for (const skill of foundSkills) {
		const block = readSkillBlock(skill);
		if (block) {
			blocks.push(block);
			expandedNames.add(skill.name);
		}
	}

	if (blocks.length === 0) return null;

	// Clean up `/skill:<name>` tokens in the user text:
	// - If a leading `/skill:name` was also present, remove it from the start of the user text.
	// - For inline `/skill:name`, replace `/skill:name` with `name` (or keep readable prose),
	//   avoiding broken sentences like "please use  to open a tab" -> "please use rex to open a tab".
	const rewritten = segments
		.map((seg, segIdx) => {
			if (seg.isCode) return seg.text;
			return seg.text.replace(tokenRe, (full, lead: string, name: string, matchOffset: number) => {
				if (!expandedNames.has(name)) return full;
				// If it's at the very beginning of the message, strip it cleanly
				if (segIdx === 0 && matchOffset === 0 && lead === "") {
					return "";
				}
				return `${lead}${name}`;
			});
		})
		.join("")
		.replace(/^[ \t]+/, "")
		.trim();

	const skillsHeader = blocks.join("\n\n");
	return rewritten ? `${skillsHeader}\n\n${rewritten}` : skillsHeader;
}

export default function inlineSlashExtension(pi: ExtensionAPI) {
	let wrapped = false;

	function registerAutocomplete(ctx: ExtensionContext) {
		if (!ctx.hasUI || wrapped) return;
		wrapped = true;

		ctx.ui.addAutocompleteProvider((base: AutocompleteProvider): AutocompleteProvider => {
			return {
				triggerCharacters: base.triggerCharacters,

				async getSuggestions(lines, cursorLine, cursorCol, options): Promise<AutocompleteSuggestions | null> {
					const inline = extractInlineSlashPrefix(lines, cursorLine, cursorCol);
					if (inline) {
						const commands = getInlineCommands(pi);
						if (commands.length > 0) {
							const filtered = filterInlineCommands(commands, inline.query);
							if (filtered.length > 0) {
								return {
									items: filtered,
									prefix: inline.prefix,
								};
							}
						}
						// If no skill/prompt matches (e.g. user typed `/tmp` mid-prompt),
						// fall through to the base provider so file path completion still works!
					}

					return base.getSuggestions(lines, cursorLine, cursorCol, options);
				},

				applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
					if (isInlineSlashApply(lines, cursorLine, cursorCol, prefix)) {
						// Verify this item is one of our inline commands (not a file path completion)
						const knownCommands = getInlineCommands(pi);
						if (knownCommands.some((c) => c.name === item.value)) {
							const currentLine = lines[cursorLine] ?? "";
							const beforePrefix = currentLine.slice(0, cursorCol - prefix.length);
							const afterCursor = currentLine.slice(cursorCol);
							const needsSpace = afterCursor.length === 0 || !/^\s/.test(afterCursor);
							const suffix = needsSpace ? " " : "";
							const inserted = `/${item.value}${suffix}`;
							const newLine = `${beforePrefix}${inserted}${afterCursor}`;
							const newLines = [...lines];
							newLines[cursorLine] = newLine;
							return {
								lines: newLines,
								cursorLine,
								cursorCol: beforePrefix.length + inserted.length,
							};
						}
					}

					return base.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
				},

				shouldTriggerFileCompletion: base.shouldTriggerFileCompletion
					? (lines, cursorLine, cursorCol) => base.shouldTriggerFileCompletion!(lines, cursorLine, cursorCol)
					: undefined,
			};
		});
	}

	pi.on("session_start", (_event, ctx) => {
		wrapped = false;
		registerAutocomplete(ctx);
	});

	pi.on("input", (event) => {
		if (!event.text || !event.text.includes("/skill:")) {
			return { action: "continue" };
		}

		const skillMap = buildSkillMap(pi);
		const expanded = expandInlineSkills(event.text, skillMap);
		if (!expanded) {
			return { action: "continue" };
		}

		return {
			action: "transform",
			text: expanded,
			images: event.images,
		};
	});
}
