import {
	generateDiffString,
	type ExtensionAPI,
	type ExtensionContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { CallGroups, type Change, changeFor, type Row } from "./polish-core.ts";
import { localPath, snapshot } from "./write-preview.ts";

export { CallGroups, type Change, changeFor, type Row };

export function changeLines(change: Change | undefined, theme: Theme, expanded = false): string[] {
	if (!change) return [];
	const { lines, label } = change;
	const result = label ? [`    ${theme.fg("dim", label)}`] : [];
	const shown = expanded || lines.length <= 10 ? lines : [...lines.slice(0, 5), "…", ...lines.slice(-4)];
	for (const line of shown) {
		const color = /^[+│]/.test(line)
			? "toolDiffAdded"
			: line.startsWith("-")
				? "toolDiffRemoved"
				: "toolDiffContext";
		result.push(`    ${theme.fg(color, line)}`);
	}
	return result;
}

export function registerPolish(pi: ExtensionAPI) {
	const groups = new CallGroups();
	const changes = new Map<string, Change>();
	const pending = new Map<string, { path: string; before?: string }>();

	function remember(id: string, change?: Change) {
		if (!change) return;
		changes.set(id, change);
		if (changes.size > 64) changes.delete(changes.keys().next().value!);
	}

	function reset() {
		groups.clear();
		changes.clear();
		pending.clear();
	}

	const restore = (ctx: ExtensionContext) => {
		reset();
		if (!ctx.hasUI) return;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "message") {
				if (entry.type === "custom_message" || entry.type === "compaction" || entry.type === "branch_summary") {
					groups.boundary();
				}
				continue;
			}
			const msg = entry.message;
			if (msg.role === "assistant") groups.index(msg.content);
			else if (msg.role !== "toolResult") groups.boundary();
			if (msg.role === "toolResult") {
				for (const call of (msg as any).nestedCalls?.calls ?? []) {
					if (call.status === "ok") remember(call.id, changeFor(call.name, call.arguments));
				}
			}
		}
	};

	pi.on("session_start", (_, ctx) => restore(ctx));
	pi.on("session_tree", (_, ctx) => restore(ctx));
	pi.on("session_shutdown", reset);
	pi.on("agent_end", () => groups.boundary());
	pi.on("message_end", ({ message }, ctx) => {
		if (!ctx.hasUI) return;
		if (message.role === "assistant") groups.index(message.content);
		else if (message.role !== "toolResult") groups.boundary();
	});

	pi.on("tool_call", (event, ctx) => {
		if (!ctx.hasUI || (event.toolName !== "write" && event.toolName !== "edit")) return;
		const filePath = event.input.path;
		if (typeof filePath !== "string") return;
		try {
			const file = localPath(ctx.cwd, filePath);
			const entry: { path: string; before?: string } = { path: file };
			let overlap = false;
			for (const other of pending.values()) {
				if (other.path === file) {
					delete other.before;
					overlap = true;
				}
			}
			pending.set(event.toolCallId, entry);
			if (overlap || event.toolName !== "write" || pending.size > 32) return;
			const content = event.input.content;
			if (typeof content !== "string" || content.length > 32768 || content.includes("\0")) return;
			const data = snapshot(ctx.cwd, file)?.data;
			if (data && (data.length > 32768 || data.includes(0))) return;
			const before = data?.toString() ?? "";
			if (before.split("\n", 501).length <= 500 && content.split("\n", 501).length <= 500) {
				entry.before = before;
			}
		} catch {
			/* Unsupported path: show written content only. */
		}
	});

	pi.on("tool_execution_end", ({ toolCallId }) => {
		pending.delete(toolCallId);
	});

	pi.on("tool_result", (event, ctx) => {
		const write = pending.get(event.toolCallId);
		pending.delete(event.toolCallId);
		if (!ctx.hasUI || event.isError) return;
		let details = event.details;
		if (write?.before !== undefined && !details && typeof event.input.content === "string") {
			details = generateDiffString(write.before, event.input.content, 2);
		}
		if (event.parentToolCallId || write?.before !== undefined) {
			remember(event.toolCallId, changeFor(event.toolName, event.input, details));
		}
	});

	return { groups, changes };
}
