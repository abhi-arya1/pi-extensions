import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Alias `/rename` for Pi's built-in `/name` command.
 *
 * Matches built-in `/name` behavior:
 * - `/rename <name>` sets the session display name (and warns if normalized).
 * - `/rename` with no args displays the current session name, or usage if unset.
 */
export default function renameCommandExtension(pi: ExtensionAPI) {
	pi.registerCommand("rename", {
		description: "Set session display name (alias for /name)",
		handler: async (args, ctx) => {
			const name = args.trim();
			if (!name) {
				const currentName = pi.getSessionName();
				if (ctx.hasUI) {
					if (currentName) {
						ctx.ui.notify(`Session name: ${currentName}`, "info");
					} else {
						ctx.ui.notify("Usage: /rename <name>", "warning");
					}
				}
				return;
			}

			pi.setSessionName(name);
			const sessionName = pi.getSessionName();
			if (ctx.hasUI) {
				if (sessionName !== name) {
					ctx.ui.notify(
						`Session name was normalized from ${JSON.stringify(name)} to ${JSON.stringify(sessionName)}`,
						"warning",
					);
				}
				const displayName = sessionName ?? name;
				ctx.ui.notify(`Session name set: ${displayName}`, "info");
			}
		},
	});
}
