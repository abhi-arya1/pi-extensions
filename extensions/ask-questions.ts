/**
 * Interactive structured questions TUI extension (`ask-questions.ts`).
 *
 * Combines our multi-question header pills, final Review screen, vim `j/k/h/l`
 * navigation, and full mouse hitboxes with `pi-ask-user`'s decision-making UX:
 * - Multi-select (`allowMultiple` + `Select all` toggle + Spacebar)
 * - Option `pros` & `cons` rendered in a 2-column split pane (`width >= 76`)
 * - Selection + optional `comment` (`allowComment` — default true)
 * - Optional question `context` line + custom freeform answer
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	Editor,
	type EditorTheme,
	Key,
	matchesKey,
	Text,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";

const TOOL_NAME = "ask_questions";
const CUSTOM_OPTION_LABEL = "Write your own answer";
const COMMENT_OPTION_LABEL = "Add comment…";
const SELECT_ALL_LABEL = "Select all";
const DONE_OPTION_LABEL = "Done";
const UNAVAILABLE_TEXT = "Interactive questions UI is unavailable in this mode.";
const CANCELLED_TEXT = "The user cancelled the questions.";

const OptionSchema = Type.Object({
	label: Type.String({ description: "Short option label shown to the user", minLength: 1, maxLength: 120 }),
	description: Type.Optional(Type.String({ description: "Optional explanation shown under/beside the label", maxLength: 240 })),
	pros: Type.Optional(
		Type.Array(Type.String({ minLength: 1, maxLength: 120 }), {
			description: "Up to 3 short advantages shown in the split detail pane",
			maxItems: 3,
		}),
	),
	cons: Type.Optional(
		Type.Array(Type.String({ minLength: 1, maxLength: 120 }), {
			description: "Up to 3 short trade-offs shown in the split detail pane",
			maxItems: 3,
		}),
	),
});

const QuestionSchema = Type.Object({
	header: Type.Optional(Type.String({ description: "Short label for this question", maxLength: 50 })),
	question: Type.String({ description: "Question shown to the user", minLength: 1, maxLength: 500 }),
	context: Type.Optional(Type.String({ description: "Optional brief context shown above the options", maxLength: 300 })),
	allowMultiple: Type.Optional(Type.Boolean({ description: "Allow selecting multiple options (Space to toggle)" })),
	allowComment: Type.Optional(Type.Boolean({ description: "Allow attaching an optional note to the chosen option(s) (default: true)" })),
	options: Type.Array(OptionSchema, {
		description: "Choices for the user (a custom freeform option is always appended)",
		minItems: 1,
		maxItems: 8,
	}),
});

const AskQuestionsParams = Type.Object({
	questions: Type.Array(QuestionSchema, {
		description: "Ordered list of questions to ask the user",
		minItems: 1,
		maxItems: 6,
	}),
});

type InputOption = Static<typeof OptionSchema>;
type InputQuestion = Static<typeof QuestionSchema>;

interface PreparedOption {
	label: string;
	description?: string;
	pros?: string[];
	cons?: string[];
	kind: "choice" | "select_all" | "custom" | "comment" | "done";
	choiceIndex?: number;
}

interface PreparedQuestion {
	header: string;
	question: string;
	context?: string;
	allowMultiple: boolean;
	allowComment: boolean;
	choices: Array<{ label: string; description?: string; pros?: string[]; cons?: string[] }>;
}

interface QuestionDetails {
	header: string;
	question: string;
	options: string[];
	allowMultiple?: boolean;
}

interface AnswerDetails {
	questionIndex: number;
	header: string;
	question: string;
	answer: string;
	selections?: string[];
	comment?: string;
	wasCustom: boolean;
	optionIndex?: number;
}

interface ToolDetails {
	status: "answered" | "cancelled" | "unavailable";
	questions: QuestionDetails[];
	answers: AnswerDetails[];
}

function cleanText(value: string): string {
	return value.trim().replace(/\s+/g, " ");
}

function cleanList(items?: string[]): string[] | undefined {
	if (!Array.isArray(items) || items.length === 0) return undefined;
	const cleaned = items.map(cleanText).filter(Boolean).slice(0, 3);
	return cleaned.length > 0 ? cleaned : undefined;
}

function prepareQuestions(input: InputQuestion[]): {
	questions: PreparedQuestion[];
	details: QuestionDetails[];
} {
	const questions = input.map((q, index) => {
		const header = cleanText(q.header ?? "") || `Question ${index + 1}`;
		const question = cleanText(q.question);
		const context = q.context ? cleanText(q.context) : undefined;
		const choices = q.options.map((opt) => ({
			label: cleanText(opt.label),
			description: opt.description ? cleanText(opt.description) : undefined,
			pros: cleanList(opt.pros),
			cons: cleanList(opt.cons),
		}));
		return {
			header,
			question,
			context,
			allowMultiple: Boolean(q.allowMultiple),
			allowComment: q.allowComment !== false,
			choices,
		};
	});
	const details = questions.map((q) => ({
		header: q.header,
		question: q.question,
		options: q.choices.map((c) => c.label),
		...(q.allowMultiple ? { allowMultiple: true } : {}),
	}));
	return { questions, details };
}

function formatAnswerText(selections: string[], comment?: string): string {
	const base = selections.join(", ");
	const note = comment?.trim();
	if (base && note) return `${base} — ${note}`;
	return base || note || "";
}

function formatAnswer(answer: AnswerDetails): string {
	const prefix = `${answer.header}: `;
	return answer.wasCustom ? `${prefix}(custom) ${answer.answer}` : `${prefix}${answer.answer}`;
}

function summarize(details: ToolDetails): string {
	return details.answers.map((a) => `- ${formatAnswer(a)}`).join("\n");
}

function textResult(text: string, details: ToolDetails) {
	return {
		content: [{ type: "text" as const, text }],
		details,
	};
}

function padRightVisible(str: string, targetWidth: number): string {
	const w = visibleWidth(str);
	if (w >= targetWidth) return truncateToWidth(str, targetWidth, "…");
	return str + " ".repeat(targetWidth - w);
}

function buildRowsForQuestion(q: PreparedQuestion): PreparedOption[] {
	const rows: PreparedOption[] = q.choices.map((c, idx) => ({
		label: c.label,
		description: c.description,
		pros: c.pros,
		cons: c.cons,
		kind: "choice",
		choiceIndex: idx,
	}));
	if (q.allowMultiple && q.choices.length > 1) {
		rows.push({ label: SELECT_ALL_LABEL, kind: "select_all" });
	}
	rows.push({ label: CUSTOM_OPTION_LABEL, kind: "custom" });
	if (q.allowComment) {
		rows.push({ label: COMMENT_OPTION_LABEL, kind: "comment" });
	}
	if (q.allowMultiple) {
		rows.push({ label: DONE_OPTION_LABEL, kind: "done" });
	}
	return rows;
}

function questionHasRichDetails(q: PreparedQuestion): boolean {
	return q.choices.some((c) => Boolean(c.description || c.pros?.length || c.cons?.length));
}

function askQuestionsInTui(
	ctx: ExtensionContext,
	questions: PreparedQuestion[],
	details: QuestionDetails[],
): Promise<ToolDetails> {
	return ctx.ui.custom<ToolDetails>((tui, theme, _kb, done) => {
		const editorTheme: EditorTheme = {
			borderColor: (s) => theme.fg("accent", s),
			selectList: {
				selectedPrefix: (t) => theme.fg("accent", t),
				selectedText: (t) => theme.fg("accent", t),
				description: (t) => theme.fg("muted", t),
				scrollInfo: (t) => theme.fg("dim", t),
				noMatch: (t) => theme.fg("warning", t),
			},
		};
		const editor = new Editor(tui, editorTheme);

		let screen = 0;
		let editingMode: "none" | "custom" | "comment" = "none";
		let warningMsg = "";
		let cache: { width: number; lines: string[] } | undefined;

		// Per-question UI state
		const cursors = questions.map(() => 0);
		const multiChecked: Array<Set<number>> = questions.map(() => new Set<number>());
		const customDrafts = questions.map(() => "");
		const commentDrafts = questions.map(() => "");
		const answers: Array<AnswerDetails | undefined> = questions.map(() => undefined);

		let optionHits: Array<{ yStart: number; yEnd: number; index: number }> = [];
		let reviewRowHits: Array<{ yStart: number; yEnd: number; questionIndex: number }> = [];
		let reviewSubmitHit: { y: number } | undefined;
		let backHit: { y: number; xStart: number; xEnd: number } | undefined;
		let cancelHit: { y: number; xStart: number; xEnd: number } | undefined;

		const isUp = (d: string) => matchesKey(d, Key.up) || d === "k";
		const isDown = (d: string) => matchesKey(d, Key.down) || d === "j";
		const isBack = (d: string) => matchesKey(d, Key.left) || matchesKey(d, Key.backspace) || d === "h";
		const isSelect = (d: string) => matchesKey(d, Key.enter) || d === "l";
		const isConfirm = (d: string) => matchesKey(d, Key.enter);
		const isSpace = (d: string) => d === " " || matchesKey(d, Key.space);
		const inReview = () => questions.length > 1 && screen === questions.length;
		const currentQ = () => questions[screen];
		const rows = () => buildRowsForQuestion(currentQ());
		const cursor = () => cursors[screen];

		function refresh() {
			cache = undefined;
			tui.requestRender();
		}

		function finish(status: "answered" | "cancelled") {
			done({
				status,
				questions: details,
				answers: status === "answered" ? answers.filter((a): a is AnswerDetails => Boolean(a)) : [],
			});
		}

		function advanceOrFinish() {
			warningMsg = "";
			if (questions.length === 1) {
				finish("answered");
				return;
			}
			screen += 1;
			refresh();
		}

		function closeEditor() {
			editingMode = "none";
			editor.setText("");
		}

		function openEditor(mode: "custom" | "comment") {
			editingMode = mode;
			warningMsg = "";
			editor.setText(mode === "custom" ? customDrafts[screen] : commentDrafts[screen]);
			refresh();
		}

		function commitSingleChoice(choiceIndex: number) {
			const q = currentQ();
			const label = q.choices[choiceIndex].label;
			const comment = commentDrafts[screen].trim() || undefined;
			answers[screen] = {
				questionIndex: screen,
				header: q.header,
				question: q.question,
				answer: formatAnswerText([label], comment),
				selections: [label],
				comment,
				wasCustom: false,
				optionIndex: choiceIndex,
			};
			advanceOrFinish();
		}

		function commitMultiChoices() {
			const q = currentQ();
			const pickedIdx = [...multiChecked[screen]].sort((a, b) => a - b);
			const labels = pickedIdx.map((i) => q.choices[i].label);
			const custom = customDrafts[screen].trim();
			if (custom) labels.push(custom);
			const comment = commentDrafts[screen].trim() || undefined;
			if (labels.length === 0 && !comment) {
				warningMsg = "Select at least one option or write an answer.";
				refresh();
				return;
			}
			answers[screen] = {
				questionIndex: screen,
				header: q.header,
				question: q.question,
				answer: formatAnswerText(labels, comment),
				selections: labels,
				comment,
				wasCustom: pickedIdx.length === 0 && Boolean(custom),
				optionIndex: pickedIdx.length === 1 && !custom ? pickedIdx[0] : undefined,
			};
			advanceOrFinish();
		}

		editor.onSubmit = (value) => {
			const cleaned = cleanText(value);
			const mode = editingMode;
			closeEditor();
			if (mode === "comment") {
				commentDrafts[screen] = cleaned;
				// If an answer was already recorded for this question, update its comment
				const existing = answers[screen];
				if (existing && !existing.wasCustom) {
					const sels = existing.selections ?? [existing.answer];
					existing.comment = cleaned || undefined;
					existing.answer = formatAnswerText(sels, existing.comment);
				}
				refresh();
				return;
			}
			if (mode === "custom") {
				if (!cleaned) {
					refresh();
					return;
				}
				customDrafts[screen] = cleaned;
				const q = currentQ();
				if (q.allowMultiple) {
					// In multi-select, custom text combines with checked options; stay on screen so user can hit Done
					refresh();
					return;
				}
				const comment = commentDrafts[screen].trim() || undefined;
				answers[screen] = {
					questionIndex: screen,
					header: q.header,
					question: q.question,
					answer: formatAnswerText([cleaned], comment),
					selections: [cleaned],
					comment,
					wasCustom: true,
				};
				advanceOrFinish();
			}
		};

		function toggleChoice(choiceIndex: number) {
			const set = multiChecked[screen];
			if (set.has(choiceIndex)) set.delete(choiceIndex);
			else set.add(choiceIndex);
			warningMsg = "";
			refresh();
		}

		function toggleSelectAll() {
			const q = currentQ();
			const set = multiChecked[screen];
			if (set.size === q.choices.length) set.clear();
			else {
				for (let i = 0; i < q.choices.length; i++) set.add(i);
			}
			warningMsg = "";
			refresh();
		}

		function activateRow(rowIndex: number) {
			const q = currentQ();
			const row = rows()[rowIndex];
			if (!row) return;
			if (row.kind === "custom") {
				openEditor("custom");
				return;
			}
			if (row.kind === "comment") {
				openEditor("comment");
				return;
			}
			if (row.kind === "select_all") {
				toggleSelectAll();
				return;
			}
			if (row.kind === "done") {
				commitMultiChoices();
				return;
			}
			if (row.kind === "choice" && row.choiceIndex !== undefined) {
				if (q.allowMultiple) {
					toggleChoice(row.choiceIndex);
				} else {
					commitSingleChoice(row.choiceIndex);
				}
			}
		}

		function renderDetailPane(option: PreparedOption | undefined, paneWidth: number): string[] {
			if (!option || option.kind !== "choice" || paneWidth < 16) return [];
			const out: string[] = [];
			const wrap = (prefix: string, text: string) => {
				const w = Math.max(8, paneWidth - visibleWidth(prefix));
				const wrapped = wrapTextWithAnsi(text, w);
				const cont = " ".repeat(visibleWidth(prefix));
				for (let i = 0; i < wrapped.length; i++) {
					out.push(`${i === 0 ? prefix : cont}${wrapped[i]}`);
				}
			};
			if (option.description) {
				wrap("", theme.fg("text", option.description));
			}
			if (option.pros && option.pros.length > 0) {
				if (out.length > 0) out.push("");
				out.push(theme.fg("success", theme.bold("Pros")));
				for (const p of option.pros) {
					wrap(theme.fg("success", "+ "), theme.fg("muted", p));
				}
			}
			if (option.cons && option.cons.length > 0) {
				if (out.length > 0) out.push("");
				out.push(theme.fg("warning", theme.bold("Cons")));
				for (const c of option.cons) {
					wrap(theme.fg("warning", "- "), theme.fg("muted", c));
				}
			}
			return out;
		}

		function render(width: number): string[] {
			optionHits = [];
			reviewRowHits = [];
			reviewSubmitHit = undefined;
			backHit = undefined;
			cancelHit = undefined;

			const rule = theme.fg("accent", "─".repeat(Math.max(1, width)));
			const lines: string[] = [rule];

			const add = (line = "") => lines.push(truncateToWidth(line, width, "…"));
			const addWrapped = (prefix: string, text: string) => {
				const contentWidth = Math.max(10, width - visibleWidth(prefix));
				const wrapped = wrapTextWithAnsi(text, contentWidth);
				const continuation = " ".repeat(visibleWidth(prefix));
				for (let i = 0; i < wrapped.length; i++) {
					add(`${i === 0 ? prefix : continuation}${wrapped[i]}`);
				}
			};

			// Review screen for multi-question flows
			if (inReview()) {
				add(`  ${theme.fg("accent", theme.bold("Review your answers"))}`);
				add();
				for (const [index, answer] of answers.entries()) {
					if (!answer) continue;
					const yStart = lines.length;
					addWrapped(
						`  ${theme.fg("dim", `${index + 1}.`)} `,
						`${theme.fg("muted", `${answer.header}: `)}${theme.fg("text", answer.answer)}`,
					);
					reviewRowHits.push({ yStart, yEnd: lines.length - 1, questionIndex: index });
				}
				add();
				const submitY = lines.length;
				const submitBtn = "[Submit]";
				const backBtn = "[← Back]";
				const cancelBtn = "[Cancel]";
				reviewSubmitHit = { y: submitY };
				const xBack = 2 + submitBtn.length + 2;
				const xCancel = xBack + backBtn.length + 2;
				backHit = { y: submitY, xStart: xBack, xEnd: xBack + backBtn.length - 1 };
				cancelHit = { y: submitY, xStart: xCancel, xEnd: xCancel + cancelBtn.length - 1 };
				add(
					`  ${theme.fg("accent", theme.bold(submitBtn))}  ${theme.fg("muted", backBtn)}  ${theme.fg("dim", cancelBtn)}`,
				);
				add(theme.fg("dim", "  enter submit  ·  tap row to edit  ·  h/← back  ·  esc cancel"));
				lines.push(rule);
				return lines;
			}

			const q = currentQ();
			const qRows = rows();
			const stepPills = questions
				.map((item, i) => {
					const answered = Boolean(answers[i]);
					if (i === screen) return theme.fg("accent", theme.bold(`● ${item.header}`));
					if (answered) return theme.fg("success", `✓ ${item.header}`);
					return theme.fg("dim", `○ ${item.header}`);
				})
				.join(theme.fg("dim", "  ·  "));

			const headerLine =
				questions.length > 1
					? `  ${stepPills}`
					: `  ${theme.fg("accent", theme.bold(q.header))}${q.allowMultiple ? theme.fg("dim", "  (multi-select)") : ""}`;
			add(headerLine);
			add();
			addWrapped("  ", theme.fg("text", theme.bold(q.question)));
			if (q.context) {
				addWrapped("  ", theme.fg("muted", q.context));
			}
			add();

			const useSplitPane = width >= 76 && questionHasRichDetails(q) && editingMode === "none";
			const leftWidth = useSplitPane ? Math.min(44, Math.floor((width - 5) * 0.48)) : width;
			const rightWidth = useSplitPane ? Math.max(20, width - leftWidth - 3) : 0;

			const leftRows: Array<{ line: string; rowIndex: number }> = [];
			for (const [index, row] of qRows.entries()) {
				const active = index === cursor();
				let marker = "  ";
				let isPicked = false;

				if (row.kind === "choice" && row.choiceIndex !== undefined) {
					if (q.allowMultiple) {
						const checked = multiChecked[screen].has(row.choiceIndex);
						isPicked = checked;
						marker = checked ? theme.fg("success", "[✓] ") : theme.fg("dim", "[ ] ");
					} else {
						isPicked = answers[screen]?.wasCustom === false && answers[screen]?.optionIndex === row.choiceIndex;
						marker = active ? theme.fg("accent", "▸ ") : isPicked ? theme.fg("success", "✓ ") : "  ";
					}
				} else if (row.kind === "select_all") {
					const allChecked = multiChecked[screen].size === q.choices.length;
					marker = allChecked ? theme.fg("success", "[✓] ") : theme.fg("dim", "[ ] ");
				} else if (row.kind === "done") {
					marker = active ? theme.fg("accent", "▸ ") : "  ";
				} else {
					marker = active ? theme.fg("accent", "▸ ") : "  ";
				}

				const pointer = q.allowMultiple ? (active ? theme.fg("accent", "▸") : " ") : "";
				const num = row.kind === "done" ? "" : theme.fg(active ? "accent" : "dim", `${index + 1}. `);
				const baseColor =
					row.kind === "done"
						? "accent"
						: active
							? "accent"
							: isPicked
								? "success"
								: row.kind === "choice"
									? "text"
									: "muted";
				let labelText = theme.fg(baseColor, row.label);
				if (active || row.kind === "done") labelText = theme.bold(labelText);

				let suffix = "";
				if (row.kind === "custom" && customDrafts[screen] && editingMode !== "custom") {
					suffix = ` ${theme.fg("success", `"${customDrafts[screen]}"`)}`;
				} else if (row.kind === "comment" && commentDrafts[screen] && editingMode !== "comment") {
					suffix = ` ${theme.fg("muted", `"${commentDrafts[screen]}"`)}`;
				}

				if (useSplitPane) {
					leftRows.push({
						line: `  ${pointer}${marker}${num}${labelText}${suffix}`,
						rowIndex: index,
					});
				} else {
					const yStart = lines.length;
					addWrapped(`  ${pointer}${marker}${num}`, `${labelText}${suffix}`);
					if (row.kind === "choice" && row.description) {
						addWrapped("       ", theme.fg("dim", row.description));
					}
					if (row.kind === "choice" && active) {
						if (row.pros?.length) {
							for (const p of row.pros) addWrapped("       ", `${theme.fg("success", "+")} ${theme.fg("muted", p)}`);
						}
						if (row.cons?.length) {
							for (const c of row.cons) addWrapped("       ", `${theme.fg("warning", "-")} ${theme.fg("muted", c)}`);
						}
					}
					if (
						(row.kind === "custom" && editingMode === "custom" && active) ||
						(row.kind === "comment" && editingMode === "comment" && active)
					) {
						for (const eline of editor.render(Math.max(10, width - 7))) {
							add(`       ${eline}`);
						}
					}
					optionHits.push({ yStart, yEnd: lines.length - 1, index });
				}
			}

			if (useSplitPane) {
				const detailLines = renderDetailPane(qRows[cursor()], rightWidth);
				const totalRows = Math.max(leftRows.length, detailLines.length);
				const sep = theme.fg("dim", " │ ");
				for (let i = 0; i < totalRows; i++) {
					const left = leftRows[i];
					const right = detailLines[i] ?? "";
					const y = lines.length;
					const leftStr = padRightVisible(left ? left.line : "", leftWidth);
					add(`${leftStr}${sep}${right}`);
					if (left) {
						optionHits.push({ yStart: y, yEnd: y, index: left.rowIndex });
					}
				}
			}

			if (warningMsg) {
				add();
				add(`  ${theme.fg("warning", warningMsg)}`);
			}

			add();
			const hintY = lines.length;
			if (editingMode !== "none") {
				add(
					theme.fg(
						"dim",
						`  type ${editingMode === "comment" ? "comment" : "answer"}  ·  enter save  ·  esc cancel`,
					),
				);
			} else if (width < 56) {
				const parts: string[] = [];
				let x = 2;
				if (screen > 0) {
					const b = "[← Back]";
					parts.push(theme.fg("muted", b));
					backHit = { y: hintY, xStart: x, xEnd: x + b.length - 1 };
					x += b.length + 2;
				}
				const c = "[Cancel]";
				parts.push(theme.fg("dim", c));
				cancelHit = { y: hintY, xStart: x, xEnd: x + c.length - 1 };
				add(`  ${parts.join("  ")}  ${theme.fg("dim", "tap/1-9")}`);
			} else {
				const pickHint = q.allowMultiple ? "space toggle  ·  enter activate/done" : "tap/1-9/enter pick";
				add(
					theme.fg(
						"dim",
						`  ↑↓/jk move  ·  ${pickHint}${screen > 0 ? "  ·  h/← back" : ""}  ·  esc cancel`,
					),
				);
			}
			lines.push(rule);
			return lines;
		}

		function handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
			if (event.type === "press" && event.button === "left") {
				return { handled: true, focus: true };
			}
			if (event.type === "move" && editingMode === "none" && !inReview()) {
				for (const hit of optionHits) {
					if (event.y >= hit.yStart && event.y <= hit.yEnd && cursors[screen] !== hit.index) {
						cursors[screen] = hit.index;
						refresh();
						return { handled: true, render: true };
					}
				}
				return undefined;
			}
			if (event.type !== "click" || event.button !== "left") {
				return undefined;
			}
			const { x, y } = event;
			if (editingMode !== "none") return { handled: true };

			if (cancelHit && y === cancelHit.y && x >= cancelHit.xStart && x <= cancelHit.xEnd) {
				finish("cancelled");
				return { handled: true };
			}
			if (backHit && y === backHit.y && x >= backHit.xStart && x <= backHit.xEnd) {
				if (screen > 0) {
					screen -= 1;
					refresh();
				}
				return { handled: true, render: true };
			}
			if (inReview()) {
				for (const hit of reviewRowHits) {
					if (y >= hit.yStart && y <= hit.yEnd) {
						screen = hit.questionIndex;
						refresh();
						return { handled: true, render: true };
					}
				}
				if (reviewSubmitHit && y === reviewSubmitHit.y) {
					finish("answered");
					return { handled: true };
				}
				return { handled: true };
			}
			for (const hit of optionHits) {
				if (y >= hit.yStart && y <= hit.yEnd) {
					cursors[screen] = hit.index;
					activateRow(hit.index);
					return { handled: true, render: true };
				}
			}
			return { handled: true };
		}

		function handleInput(data: string) {
			if (editingMode !== "none") {
				if (matchesKey(data, Key.escape)) {
					closeEditor();
					refresh();
					return;
				}
				editor.handleInput(data);
				refresh();
				return;
			}
			if (inReview()) {
				if (isConfirm(data)) {
					finish("answered");
					return;
				}
				if (isBack(data)) {
					screen -= 1;
					refresh();
					return;
				}
				if (matchesKey(data, Key.escape)) finish("cancelled");
				return;
			}
			const qRows = rows();
			for (let index = 0; index < Math.min(qRows.length, 9); index++) {
				if (data === String(index + 1)) {
					cursors[screen] = index;
					activateRow(index);
					return;
				}
			}
			if (isUp(data)) {
				cursors[screen] = Math.max(0, cursor() - 1);
				warningMsg = "";
				refresh();
				return;
			}
			if (isDown(data)) {
				cursors[screen] = Math.min(qRows.length - 1, cursor() + 1);
				warningMsg = "";
				refresh();
				return;
			}
			if (isBack(data)) {
				if (screen > 0) {
					screen -= 1;
					warningMsg = "";
					refresh();
				}
				return;
			}
			if (isSpace(data) && currentQ().allowMultiple) {
				const row = qRows[cursor()];
				if (row?.kind === "choice" && row.choiceIndex !== undefined) {
					toggleChoice(row.choiceIndex);
					return;
				}
				if (row?.kind === "select_all") {
					toggleSelectAll();
					return;
				}
			}
			if (isSelect(data)) {
				activateRow(cursor());
				return;
			}
			if (matchesKey(data, Key.escape)) {
				finish("cancelled");
			}
		}

		return {
			render(width: number) {
				if (!cache || cache.width !== width) {
					cache = { width, lines: render(width) };
				}
				return cache.lines;
			},
			invalidate() {
				cache = undefined;
			},
			handleInput,
			handleMouse,
		};
	});
}

export default function askQuestionsExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: TOOL_NAME,
		label: "Ask Questions",
		exposure: "codemode",
		description:
			"Ask the user structured questions in the interactive TUI (supports single/multi-select, pros/cons split pane, and optional comments).",
		promptSnippet: "Ask structured questions for missing user input.",
		promptGuidelines: [
			"Use ask_questions for direct user questions when structured choices help. Supports allowMultiple, option pros/cons, and comments.",
			"Batch related questions. Keep options short and concrete, and put the recommended option first when helpful.",
		],
		parameters: AskQuestionsParams,
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const prepared = prepareQuestions(params.questions);
			if (!ctx.hasUI) {
				return textResult(UNAVAILABLE_TEXT, {
					status: "unavailable",
					questions: prepared.details,
					answers: [],
				});
			}
			const details = await askQuestionsInTui(ctx, prepared.questions, prepared.details);
			return textResult(
				details.status === "cancelled" ? CANCELLED_TEXT : `User answers:\n${summarize(details)}`,
				details,
			);
		},
		renderCall(args, theme) {
			const questions = Array.isArray(args.questions) ? (args.questions as InputQuestion[]) : [];
			const preview = questions[0]?.question;
			return new Text(
				theme.fg("toolTitle", theme.bold(`${TOOL_NAME} `)) +
					theme.fg(
						"muted",
						`${questions.length} question${questions.length === 1 ? "" : "s"}${preview ? ` • ${preview}` : ""}`,
					),
				0,
				0,
			);
		},
		renderResult(result, _options, theme) {
			const details = result.details as ToolDetails | undefined;
			if (!details) {
				const content = result.content[0];
				return new Text(content?.type === "text" ? content.text : "", 0, 0);
			}
			if (details.status === "unavailable") {
				return new Text(theme.fg("warning", "UI unavailable"), 0, 0);
			}
			if (details.status === "cancelled") {
				return new Text(theme.fg("warning", "Cancelled"), 0, 0);
			}
			return new Text(
				details.answers
					.map((answer) => theme.fg("success", "✓ ") + theme.fg("accent", formatAnswer(answer)))
					.join("\n\n"),
				0,
				0,
			);
		},
	});
}
