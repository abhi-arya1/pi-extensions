import type { Theme } from "@earendil-works/pi-coding-agent";

type Item = { info: { name: string; status: string }; started: number; activity: string };
const labels: Record<string, string> = {
	running: "Working",
	starting: "Starting",
	reading: "Reading files",
	editing: "Editing files",
	shell: "Running shell",
	"using tools": "Using tools",
	"waiting for input": "Needs input",
	research: "Researching",
	office: "Using Office",
	pdf: "Reading PDF",
};

// Names are restricted to ASCII at spawn time. Measure before applying ANSI colors.
export function agentStrip<T extends Item>(
	items: T[],
	width: number,
	now: number,
	theme?: Theme,
	expanded = false,
) {
	const lines: string[] = [];
	const hits: { y: number; from: number; to: number; info: T["info"] }[] = [];
	if (!items.length || width < 1) return { lines, hits };
	const waiting = (j: T) => j.activity === "waiting for input";
	const sorted = items.slice().sort((a, b) => Number(waiting(b)) - Number(waiting(a)));
	const columns = width >= 100 && items.length >= 4 ? 2 : 1;
	const size = Math.min(60, Math.floor((width - (columns - 1) * 4) / columns));
	const grouped = items.length > 1;
	const fit = (s: string, n: number) => (n <= 0 ? "" : s.length <= n ? s.padEnd(n) : s.slice(0, n - 1) + "…");
	const paint = (color: "warning" | "muted" | "dim", s: string) => (theme ? theme.fg(color, s) : s);
	if (grouped) {
		const count = sorted.filter(waiting).length;
		const title = (expanded ? "▾ " : "▸ ") + items.length + " subagents";
		const first = sorted[0];
		const alert = count === 1 ? "! " + first.info.name + " needs input" : "! " + count + " need input";
		const rest = items.length - count;
		const suffix = rest ? rest + " working" : "";
		let heading = paint("muted", fit(title, Math.min(title.length, width)));
		let used = title.length;
		if (count) {
			// At very small widths the interruption matters more than the title.
			const compact = "! " + count + " input";
			if (width < used + 2 + compact.length) {
				heading = paint("warning", (width >= alert.length ? alert : compact).slice(0, width));
				used = width;
			} else {
				const named = count === 1 && used + 2 + alert.length <= width;
				const text = used + 2 + alert.length <= width ? alert : compact;
				heading += "  " + paint("warning", text);
				if (named && !expanded) {
					hits.push({ y: 0, from: used + 2, to: used + 2 + text.length, info: first.info });
				}
				used += 2 + text.length;
			}
		}
		if (suffix && used + 2 + suffix.length <= width) heading += "  " + paint("dim", suffix);
		lines.push(heading);
		if (!expanded) return { lines, hits };
	}
	const nameWidth = Math.min(
		Math.max(6, ...sorted.map((j) => j.info.name.length)),
		Math.max(3, Math.floor(size * 0.4)),
	);
	sorted.forEach((job, i) => {
		const y = Math.floor(i / columns) + (grouped ? 1 : 0);
		const from = (i % columns) * (size + 4);
		const seconds = Math.max(0, Math.floor((now - job.started) / 1000));
		const time = Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
		const status = job.info.status === "starting" ? "starting" : job.activity;
		const name = job.info.name;
		const wait = waiting(job);
		const color = wait ? "warning" : "muted";
		const mark = wait ? "!" : "↳";
		let cell: string;
		if (size < 24 || size < nameWidth + time.length + 11) cell = paint(color, fit(mark + " " + name, size));
		else {
			const label = labels[status] ?? "Working";
			const space = Math.max(0, size - nameWidth - time.length - 8);
			const short = wait ? "Input" : label.split(" ")[0];
			cell =
				" " +
				paint(color, mark + " " + fit(name, nameWidth)) +
				"  " +
				paint(wait ? "warning" : "muted", fit(label.length > space ? short : label, space)) +
				"  " +
				paint("dim", time) +
				" ";
		}
		lines[y] = (lines[y] ? lines[y] + "    " : "") + cell;
		hits.push({ y, from, to: from + size, info: job.info });
	});
	return { lines, hits };
}
