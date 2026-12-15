/**
 * Interrupt-and-Send extension for Pi.
 *
 * - `Ctrl+Enter`: Background any running bash command (so it keeps running via
 *   `bash-plus.ts`), interrupt the current agent run, and immediately send
 *   the first queued steering/follow-up message (keeping remaining queued
 *   messages queued and preserving your editor draft). If nothing is queued,
 *   sends the current editor text.
 * - `Ctrl+Alt+Enter`: Hard-abort any running bash command + agent run and
 *   immediately send the first queued message (or editor text).
 *
 * - `Ctrl+Enter` after an aborted run (with an empty editor): immediately sends
 *   `"continue"` (with a subtle `↳ Ctrl+Enter or /c to continue` hint).
 * - `/c [note]` / `/continue [note]`: sends `"continue"` (or `"continue: <note>"`).
 *
 * Also displays a subtle hint right above the editor whenever messages are
 * queued: `↳ Ctrl+Enter to send first queued (bg cmd) · Ctrl+Alt+Enter to abort & send`.
 *
 * Note: Your terminal must forward `Ctrl+Enter` / `Ctrl+Alt+Enter` as distinct
 * key sequences (Kitty keyboard protocol / CSI u — supported by Rex, Ghostty,
 * Kitty, WezTerm, etc.).
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AUTONOMY_EVENTS } from "../lib/autonomy-signals.ts";

function extractText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(c): c is { type: "text"; text: string } =>
				typeof c === "object" && c !== null && c.type === "text" && typeof c.text === "string",
		)
		.map((c) => c.text)
		.join("");
}

export default function interruptSendExtension(pi: ExtensionAPI) {
	let pendingPrompt: string | null = null;
	let queuedSteers: string[] = [];
	let queuedFollowUps: string[] = [];
	let requeueSteers: string[] = [];
	let requeueFollowUps: string[] = [];
	let latestCtx: ExtensionContext | null = null;
	let widgetRegistered = false;
	let lastRunAborted = false;

	function ensureHintWidget(ctx: ExtensionContext) {
		latestCtx = ctx;
		if (widgetRegistered || !ctx.hasUI) return;
		widgetRegistered = true;
		ctx.ui.setWidget(
			"interrupt-send-hint",
			(_tui, theme) => ({
				invalidate() {},
				render(): string[] {
					if (!latestCtx) return [];
					try {
						if (latestCtx.hasPendingMessages()) {
							return [
								theme.fg(
									"dim",
									" ↳ Ctrl+Enter to send first queued (bg running cmd) · Ctrl+Alt+Enter to kill & send",
								),
							];
						}
						if (lastRunAborted && latestCtx.isIdle() && !latestCtx.ui.getEditorText().trim()) {
							return [theme.fg("dim", " ↳ Ctrl+Enter or /c to continue")];
						}
					} catch {
						latestCtx = null;
					}
					return [];
				},
			}),
			{ placement: "aboveEditor" },
		);
	}

	function resetState(ctx?: ExtensionContext) {
		pendingPrompt = null;
		queuedSteers = [];
		queuedFollowUps = [];
		requeueSteers = [];
		requeueFollowUps = [];
		lastRunAborted = false;
		if (ctx?.hasUI) {
			ctx.ui.setStatus("interrupt-send", undefined);
		}
	}

	function flushPending(ctx: ExtensionContext) {
		const prompt = pendingPrompt;
		if (!prompt) return;
		pendingPrompt = null;
		if (ctx.hasUI) {
			ctx.ui.setStatus("interrupt-send", undefined);
		}
		pi.sendUserMessage(prompt, { expandPromptTemplates: true });
	}

	async function interruptAndSend(ctx: ExtensionContext, mode: "background" | "abort") {
		if (!ctx.hasUI) return;
		ensureHintWidget(ctx);

		// When idle, behave like normal submit for whatever is in the editor —
		// or send "continue" if the last run was aborted and the editor is empty.
		if (ctx.isIdle()) {
			const text = ctx.ui.getEditorText().trim();
			if (!text) {
				if (lastRunAborted) {
					lastRunAborted = false;
					pi.events.emit(AUTONOMY_EVENTS.REARM, { reason: "ctrl+enter-continue" });
					pi.sendUserMessage("continue");
				}
				return;
			}
			lastRunAborted = false;
			ctx.ui.setEditorText("");
			pi.events.emit(AUTONOMY_EVENTS.REARM, { reason: "ctrl+enter-submit" });
			pi.sendUserMessage(text, { expandPromptTemplates: true });
			return;
		}

		const editorBeforeAbort = ctx.ui.getEditorText();
		const hasPending = ctx.hasPendingMessages();

		if (!hasPending && !editorBeforeAbort.trim()) {
			ctx.ui.notify("Nothing queued or typed to send", "info");
			return;
		}

		// In background mode, detach any running foreground bash commands BEFORE
		// calling ctx.abort() so their processes survive and keep streaming to logs.
		let backgroundedIds: string[] = [];
		if (mode === "background") {
			pi.events.emit("bg-bash:detach-all", {
				onDetached(jobs: Array<{ id: string; pid: number; logPath: string }>) {
					backgroundedIds = jobs.map((j) => j.id);
				},
			});
			if (backgroundedIds.length > 0) {
				ctx.ui.notify(
					`Backgrounded ${backgroundedIds.join(", ")} and interrupting…`,
					"info",
				);
			}
		}

		if (hasPending) {
			// Pick only the first queued message (steering takes priority over follow-up).
			let firstToSend: string | undefined;
			let restSteers: string[] = [];
			let restFollowUps: string[] = [];

			if (queuedSteers.length > 0) {
				[firstToSend, ...restSteers] = queuedSteers;
				restFollowUps = [...queuedFollowUps];
			} else if (queuedFollowUps.length > 0) {
				[firstToSend, ...restFollowUps] = queuedFollowUps;
			}

			queuedSteers = [];
			queuedFollowUps = [];

			// Abort current run (Pi's ctx.abort() clears queues and dumps them into the editor).
			ctx.abort();

			// Fallback if messages were queued before this extension loaded.
			if (!firstToSend) {
				const combined = ctx.ui.getEditorText().trim();
				if (!combined) return;
				firstToSend = combined;
				ctx.ui.setEditorText("");
			} else {
				// Restore the user's unsent draft in the editor.
				ctx.ui.setEditorText(editorBeforeAbort);
			}

			pendingPrompt = firstToSend;
			requeueSteers = restSteers;
			requeueFollowUps = restFollowUps;
		} else {
			const text = editorBeforeAbort.trim();
			queuedSteers = [];
			queuedFollowUps = [];
			requeueSteers = [];
			requeueFollowUps = [];

			ctx.abort();
			ctx.ui.setEditorText("");
			pendingPrompt = text;
		}

		const statusMsg =
			backgroundedIds.length > 0
				? `⚡ backgrounded ${backgroundedIds.join(", ")} & sending…`
				: mode === "abort"
					? "⚡ aborting & sending…"
					: "⚡ interrupting & sending…";
		ctx.ui.setStatus("interrupt-send", statusMsg);

		// If the run settled synchronously before we armed pendingPrompt, send right away.
		if (ctx.isIdle() && pendingPrompt) {
			flushPending(ctx);
		}
	}

	pi.on("session_start", (_event, ctx) => {
		ensureHintWidget(ctx);
	});

	pi.on("input", (event, ctx) => {
		ensureHintWidget(ctx);
		if (event.streamingBehavior === "steer") {
			queuedSteers.push(event.text);
		} else if (event.streamingBehavior === "followUp") {
			queuedFollowUps.push(event.text);
		}
	});

	pi.on("message_start", (event, ctx) => {
		latestCtx = ctx;
		if (event.message.role !== "user") return;
		const text = extractText(event.message.content);
		const steerIdx = queuedSteers.indexOf(text);
		if (steerIdx !== -1) {
			queuedSteers.splice(steerIdx, 1);
			return;
		}
		const followUpIdx = queuedFollowUps.indexOf(text);
		if (followUpIdx !== -1) {
			queuedFollowUps.splice(followUpIdx, 1);
		}
	});

	pi.on("agent_start", (_event, ctx) => {
		ensureHintWidget(ctx);
		lastRunAborted = false;
		if (requeueSteers.length > 0 || requeueFollowUps.length > 0) {
			const steers = requeueSteers.splice(0);
			const followUps = requeueFollowUps.splice(0);
			for (const text of steers) {
				pi.sendUserMessage(text, { deliverAs: "steer", expandPromptTemplates: true });
			}
			for (const text of followUps) {
				pi.sendUserMessage(text, { deliverAs: "followUp", expandPromptTemplates: true });
			}
		}
	});

	pi.on("agent_settled", (event, ctx) => {
		latestCtx = ctx;
		if (pendingPrompt) {
			lastRunAborted = false;
			flushPending(ctx);
			return;
		}
		lastRunAborted = Boolean((event as { aborted?: boolean }).aborted);
		if (!ctx.hasPendingMessages()) {
			queuedSteers = [];
			queuedFollowUps = [];
		}
	});

	pi.on("session_start", (event, ctx) => {
		if (event.reason === "new" || event.reason === "resume" || event.reason === "fork") {
			widgetRegistered = false;
			resetState(ctx);
			ensureHintWidget(ctx);
		}
	});

	pi.on("session_shutdown", (_event, ctx) => {
		resetState(ctx);
		latestCtx = null;
		widgetRegistered = false;
	});

	pi.registerShortcut("ctrl+enter", {
		description: "Background running cmd, interrupt run, and send first queued message (or editor text)",
		handler: async (ctx) => interruptAndSend(ctx, "background"),
	});

	pi.registerShortcut("ctrl+alt+enter", {
		description: "Abort (kill) running cmd, interrupt run, and send first queued message (or editor text)",
		handler: async (ctx) => interruptAndSend(ctx, "abort"),
	});

	const handleContinueCommand = async (args: string, ctx: ExtensionContext) => {
		const note = args.trim();
		const prompt = note ? `continue: ${note}` : "continue";
		lastRunAborted = false;
		pi.events.emit(AUTONOMY_EVENTS.REARM, { reason: "continue-command" });
		if (ctx.isIdle()) {
			pi.sendUserMessage(prompt, { expandPromptTemplates: true });
		} else {
			pi.sendUserMessage(prompt, { deliverAs: "steer", expandPromptTemplates: true });
		}
	};

	pi.registerCommand("c", {
		description: 'Send "continue" (or "continue: <note>") — handy after aborting a turn',
		handler: handleContinueCommand,
	});

	pi.registerCommand("continue", {
		description: 'Send "continue" (or "continue: <note>") — handy after aborting a turn',
		handler: handleContinueCommand,
	});
}
