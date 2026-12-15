/**
 * Self-Reload Extension (`self-reload.ts`)
 *
 * Lets the agent reload its own Pi session after editing extensions, skills,
 * themes, or config — without waiting on the user to type `/reload`.
 *
 * How it works:
 *   Pi's `session.reload()` refuses to run while `isStreaming === true` (i.e. inside
 *   an active tool call or agent turn), and `ctx.reload()` is only exposed to slash
 *   command contexts, not tool execution contexts.
 *
 *   So `pi_reload` schedules a deferred reload that triggers on `agent_end` once the
 *   current turn finishes cleanly (when `isIdle()` is true):
 *     1. If a `followUp` prompt is supplied, it persists a tiny one-shot marker entry
 *        (`self-reload-resume`) in the session before reloading.
 *     2. On `agent_end` (after a short settle delay so Pi finishes streaming), it
 *        injects `/reload` + Enter into this pane via `rex send` / `rex send-key`
 *        (using `rex whoami --json` to target our exact session & block).
 *     3. On the subsequent `session_start` with `reason === "reload"`, if a pending
 *        `self-reload-resume` marker exists, it arms the follow-up and waits until
 *        `resources_discover` (which Pi runs strictly *after* every extension's
 *        `session_start` hook has resolved — including slow async hooks like
 *        `pi-better-devin-auth` and `pi-optchat`'s `openProfile`) before triggering
 *        `pi.sendMessage(..., { triggerTurn: true })`.
 *        Without waiting for `session_start` to finish, `self-reload.ts` (loaded
 *        before `pi-optchat`) can fire `sendMessage` mid-reload before `pi-optchat`
 *        re-opens its profile, causing OptChat to miss `before_agent_start` /
 *        `message_end` for the resume message and abort on the next turn with:
 *        "OptChat has no current user message; refusing to send historical context."
 */

import { execFile } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	RESUME_ENTRY_TYPE,
	createResumeScheduler,
	findPendingResume,
	formatResumeMessage,
	type ResumeScheduler,
} from "../lib/self-reload-core.ts";

const STATUS_KEY = "self-reload";

interface PendingReload {
	reason?: string;
	followUp?: string;
	requestedAt: number;
}

interface RexTarget {
	sessionId: string;
	blockId: string;
}

function execFileText(cmd: string, args: string[], timeoutMs = 5000): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(cmd, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
			if (err) {
				reject(new Error(stderr?.trim() || err.message));
				return;
			}
			resolve(stdout.toString());
		});
	});
}

async function detectRexTarget(): Promise<RexTarget | null> {
	try {
		const raw = await execFileText("rex", ["whoami", "--json"], 3000);
		const parsed = JSON.parse(raw) as { session_id?: string; block_id?: string };
		const sessionId = parsed.session_id?.replace(/^session:/, "");
		const blockId = parsed.block_id?.replace(/^block:/, "");
		if (!sessionId || !blockId) return null;
		return { sessionId, blockId };
	} catch {
		return null;
	}
}

async function sendReloadViaRex(target: RexTarget): Promise<void> {
	await execFileText("rex", [
		"send",
		"-s",
		target.sessionId,
		"-b",
		target.blockId,
		"/reload",
	]);
	await execFileText("rex", [
		"send-key",
		"-s",
		target.sessionId,
		"-b",
		target.blockId,
		"Enter",
	]);
}

export default function selfReloadExtension(pi: ExtensionAPI) {
	let pendingReload: PendingReload | null = null;
	let firingTimer: ReturnType<typeof setTimeout> | null = null;
	let resumeScheduler: ResumeScheduler | null = null;

	const clearTimers = () => {
		if (firingTimer) {
			clearTimeout(firingTimer);
			firingTimer = null;
		}
		resumeScheduler?.cancel();
		resumeScheduler = null;
	};

	const setStatus = (ctx: ExtensionContext, text: string | undefined) => {
		if (!ctx.hasUI) return;
		ctx.ui.setStatus(STATUS_KEY, text);
	};

	// After a reload completes, check if we had a pending followUp prompt to resume with.
	// Do NOT call pi.sendMessage() inside a short fixed timer from session_start:
	// Pi awaits session_start handlers sequentially, so extensions loaded after us
	// (e.g. pi-better-devin-auth doing network auth/quota fetches, then pi-optchat
	// opening its profile) may still be running. Firing early causes pi-optchat to
	// miss before_agent_start/message_end and abort the turn on the next tool step.
	// Instead, arm resumeScheduler and dispatch once `resources_discover` fires (which
	// AgentSession.reload() runs strictly AFTER all session_start handlers finish).
	pi.on("session_start", (event, ctx) => {
		if (event.reason !== "reload") return;

		let pending = null;
		try {
			pending = findPendingResume(ctx.sessionManager.getEntries() as any[]);
		} catch {
			// ignore
		}
		if (!pending) return;

		// Mark consumed immediately so a future manual /reload doesn't re-trigger it.
		try {
			pi.appendEntry(RESUME_ENTRY_TYPE, {
				consumed: true,
				consumedAt: Date.now(),
			});
		} catch {
			// ignore
		}

		if (ctx.hasUI) {
			ctx.ui.notify(
				pending.reason ? `Reloaded (${pending.reason}) — resuming` : "Reloaded — resuming",
				"info",
			);
		}

		resumeScheduler?.cancel();
		resumeScheduler = createResumeScheduler({
			isIdle: () => ctx.isIdle(),
			send: (req) => {
				try {
					pi.sendMessage(
						{
							customType: "self-reload",
							content: formatResumeMessage(req),
							display: true,
						},
						{ triggerTurn: true },
					);
				} catch {
					// ignore
				}
			},
		});
		resumeScheduler.arm(pending);
	});

	// Pi calls extendResourcesFromExtensions("reload") strictly after all session_start
	// handlers (including pi-optchat's async openProfile) have resolved.
	pi.on("resources_discover", (event) => {
		resumeScheduler?.onResourcesDiscover(event.reason);
		return {};
	});

	// Fire the scheduled reload right after the current agent turn finishes cleanly.
	pi.on("agent_end", (_event, ctx) => {
		if (!pendingReload) return;
		const req = pendingReload;
		pendingReload = null;

		setStatus(ctx, "↻ reloading…");

		const tryFire = async (attempt: number) => {
			if (!ctx.isIdle()) {
				if (attempt < 20) {
					firingTimer = setTimeout(() => {
						void tryFire(attempt + 1);
					}, 250);
					return;
				}
				setStatus(ctx, undefined);
				if (ctx.hasUI) {
					ctx.ui.notify("Auto-reload skipped: session stayed busy. Run /reload manually.", "warning");
				}
				return;
			}

			const target = await detectRexTarget();
			if (!target) {
				setStatus(ctx, undefined);
				if (ctx.hasUI) {
					ctx.ui.notify("Auto-reload unavailable outside Rex. Run /reload manually.", "warning");
				}
				return;
			}

			try {
				await sendReloadViaRex(target);
			} catch (err) {
				setStatus(ctx, undefined);
				if (ctx.hasUI) {
					ctx.ui.notify(
						`Auto-reload failed (${err instanceof Error ? err.message : String(err)}). Run /reload manually.`,
						"warning",
					);
				}
			}
		};

		// Wait briefly for InteractiveMode to finish streaming cleanup & refocus editor.
		firingTimer = setTimeout(() => {
			void tryFire(0);
		}, 400);
	});

	pi.on("session_shutdown", () => {
		clearTimers();
		pendingReload = null;
	});

	pi.registerTool({
		name: "pi_reload",
		label: "Reload Pi Session",
		exposure: "codemode",
		description:
			"Schedule an automatic `/reload` of the current Pi session as soon as this turn finishes. " +
			"Use after creating or editing Pi extensions, skills, themes, or APPEND_SYSTEM.md so new tools " +
			"take effect immediately without asking the user to type `/reload`. " +
			"Optionally pass `followUp` to automatically resume in a fresh turn right after reload completes.",
		promptSnippet:
			"Schedule an automatic /reload of this Pi session when the current turn ends (with optional post-reload followUp turn)",
		parameters: Type.Object({
			reason: Type.Optional(
				Type.String({
					description: "Short note for why we're reloading (e.g. 'loaded tla.ts extension').",
				}),
			),
			followUp: Type.Optional(
				Type.String({
					description:
						"Optional prompt delivered in a new turn right after reload completes so you can verify or continue work with the reloaded tools.",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const target = await detectRexTarget();
			if (!target) {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: "Cannot auto-reload: not running inside a Rex pane (rex whoami failed). Ask the user to run /reload.",
						},
					],
					details: undefined,
				};
			}

			const now = Date.now();
			pendingReload = {
				reason: params.reason?.trim() || undefined,
				followUp: params.followUp?.trim() || undefined,
				requestedAt: now,
			};

			if (pendingReload.followUp) {
				pi.appendEntry(RESUME_ENTRY_TYPE, {
					reason: pendingReload.reason,
					followUp: pendingReload.followUp,
					requestedAt: now,
					consumed: false,
				});
			}

			setStatus(ctx, "↻ reload queued");

			return {
				content: [
					{
						type: "text",
						text: [
							`Scheduled automatic /reload for Rex pane ${target.sessionId.slice(0, 8)}/${target.blockId.slice(0, 8)} when this turn ends.`,
							pendingReload.followUp
								? "Post-reload follow-up turn is armed — end your turn cleanly now so reload runs immediately."
								: "End your turn cleanly now so reload runs immediately.",
						].join(" "),
					},
				],
				details: {
					queued: true,
					reason: pendingReload.reason,
					hasFollowUp: Boolean(pendingReload.followUp),
				},
			};
		},
	});
}
