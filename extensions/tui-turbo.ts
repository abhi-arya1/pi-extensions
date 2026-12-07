import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installTuiTurbo } from "../lib/tui-turbo-core.ts";

/**
 * Resolve `AltScreenSearchIndex` from the same `@earendil-works/pi-tui` package
 * instance that Pi loaded, so prototype patching hits the exact live class.
 */
async function loadAltScreenSearchIndexClass(): Promise<{ prototype: Record<string, any> } | undefined> {
	try {
		const tuiEntryUrl = import.meta.resolve("@earendil-works/pi-tui");
		const tuiEntryPath = fileURLToPath(tuiEntryUrl);
		const searchModPath = path.join(path.dirname(tuiEntryPath), "alt-screen-search.js");
		const mod = await import(pathToFileURL(searchModPath).href);
		return mod?.AltScreenSearchIndex;
	} catch {
		return undefined;
	}
}

export default function (_pi: ExtensionAPI) {
	// Install synchronous patches immediately on extension load
	// (Container, TuiMainScreen, TuiAltScreen + ScrollView virtual resize).
	installTuiTurbo();

	// Also patch AltScreenSearchIndex asynchronously once resolved from the live pi-tui dist.
	void loadAltScreenSearchIndexClass().then((AltScreenSearchIndexClass) => {
		if (AltScreenSearchIndexClass) {
			installTuiTurbo({ AltScreenSearchIndexClass });
		}
	});
}
