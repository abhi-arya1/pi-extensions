import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const limit = 6000;

type Reply = { text: string; status: "inline" | "saved" | "truncated" };

/** Return socket-ready text and whether the full reply remains available. */
export function formatSubagentReply(final: string): Reply {
	if (final.length <= limit) return { text: final, status: "inline" };

	function preview(notice: string) {
		return final.slice(0, limit - notice.length).replace(/[\uD800-\uDBFF]$/, "") + notice;
	}

	let directory: string | undefined;
	try {
		const temp = join(homedir(), "Temp");
		mkdirSync(temp, { recursive: true, mode: 0o700 });
		directory = mkdtempSync(join(temp, "subagent-"));
		const path = join(directory, "reply.txt");
		writeFileSync(path, final, { flag: "wx", mode: 0o600 });
		return { text: preview("\n[Full response: " + path + "]"), status: "saved" };
	} catch {
		// A storage failure must not prevent the child from reporting completion.
		if (directory) {
			try {
				rmSync(directory, { recursive: true, force: true });
			} catch {
				/* best effort */
			}
		}
		return {
			text: preview("\n[Truncated; could not save full response. Open the Rex terminal.]"),
			status: "truncated",
		};
	}
}
