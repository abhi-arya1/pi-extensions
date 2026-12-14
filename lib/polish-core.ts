/**
 * Pure core logic for `polish.ts` (zero Pi runtime dependencies so `node --test` works standalone).
 */

export type Change = { lines: string[]; label?: string };

function clean(line: string): string {
	return line.replace(/\t/g, "    ").replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}

/**
 * Extract bounded diff/change preview lines for `edit` and `write` calls.
 */
export function changeFor(name: string, args: any, details?: any): Change | undefined {
	if (name !== "edit" && name !== "write") return;
	const diff = details?.diff ?? details?.patch;
	if (typeof diff === "string" && diff) {
		const lines = diff.split("\n", 201).map((line) => clean(line.slice(0, 512)));
		if (lines.length > 200) lines[200] = "…";
		return { lines };
	}
	if (name === "write" && typeof args?.content === "string") {
		return {
			label: "written content",
			lines: args.content
				.split("\n", 201)
				.map((s: string, i: number) => (i === 200 ? "…" : `│ ${clean(s.slice(0, 512))}`)),
		};
	}
	if (name === "edit") {
		const lines: string[] = [];
		for (const edit of Array.isArray(args?.edits) ? args.edits : [args]) {
			if (typeof edit?.oldText !== "string" || typeof edit.newText !== "string") continue;
			for (const [sign, value] of [
				["-", edit.oldText],
				["+", edit.newText],
			] as const) {
				if (!value) continue;
				for (const line of value.split("\n", 201)) {
					if (lines.length === 200) return { lines: [...lines, "…"] };
					lines.push(`${sign} ${clean(line.slice(0, 512))}`);
				}
			}
		}
		if (lines.length) return { lines };
	}
}

export type Row = { key: string; summary: string; count: number };

/**
 * Tracks uninterrupted runs of adjacent same-tool calls so compact-ui can collapse
 * consecutive `read` / `bash` / etc. rows into a single `✓ read ×3 a.ts · b.ts · c.ts` line
 * while keeping each call independently expandable via Ctrl+O or click.
 */
export class CallGroups {
	private links = new Map<string, { prev?: string; next?: string }>();
	private rows = new Map<string, Row>();
	private tail?: string;
	private ambiguous = new Set<string>();

	clear(): void {
		this.links.clear();
		this.rows.clear();
		this.ambiguous.clear();
		this.tail = undefined;
	}

	index(content: readonly { type: string; id?: string }[]): void {
		let prev = this.tail;
		for (const part of content) {
			const id = part.type === "toolCall" ? part.id : undefined;
			if (id && this.links.has(id)) {
				this.ambiguous.add(id);
				this.rows.delete(id);
				prev = undefined;
				continue;
			}
			if (id) {
				this.links.set(id, { prev });
				if (prev) this.links.get(prev)!.next = id;
			}
			prev = id;
		}
		this.tail = prev;
	}

	boundary(): void {
		this.tail = undefined;
	}

	set(id: string, row?: Row): void {
		if (row && this.links.has(id) && !this.ambiguous.has(id)) this.rows.set(id, row);
		else this.rows.delete(id);
	}

	run(id: string): Row[] | undefined {
		const row = this.rows.get(id);
		if (!row) return;
		const { prev, next } = this.links.get(id)!;
		if (prev && this.rows.get(prev)?.key === row.key) return [];
		const rows = [row];
		let cursor = next;
		while (cursor && this.rows.get(cursor)?.key === row.key) {
			rows.push(this.rows.get(cursor)!);
			cursor = this.links.get(cursor)?.next;
		}
		return rows;
	}
}
