/**
 * `statusbar` — tqdm-style live progress bar above the composer for
 * long-horizon tasks, with smooth ease-out animations between state updates.
 *
 * Exposes the `statusbar` tool so the agent can report structured progress
 * (percentage / step count, elapsed time, auto-estimated or explicit ETA, and
 * a one-line current activity). Renders as a single compact line directly
 * above the Pi editor (`placement: "aboveEditor"`), ticking every second so
 * elapsed time and ETA stay live even during slow tool calls, and running a
 * smooth ~25fps ease-out tween whenever progress changes from prev_state → new_state.
 *
 * Also supports `/statusbar [clear|status]` for manual inspection/clearing.
 */

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	computeExactPercent,
	computePercent,
	computeRemainingSec,
	DEFAULT_TWEEN_DURATION_MS,
	formatDurationCompact,
	renderStatusbarLine,
	sampleTween,
	sanitizeOneLine,
	type StatusbarPalette,
	type StatusbarState,
	type StatusbarTween,
} from "../lib/statusbar-core.ts";

const WIDGET_KEY = "statusbar-tqdm";
const DONE_AUTO_CLEAR_MS = 6_000;
const ANIM_FRAME_MS = 40; // ~25fps smooth tween, auto-stops immediately when settled

const StatusbarParams = Type.Object({
	action: Type.Union(
		[
			Type.Literal("start"),
			Type.Literal("update"),
			Type.Literal("finish"),
			Type.Literal("error"),
			Type.Literal("clear"),
		],
		{
			description:
				"start: begin a new progress bar (resets timer); update: advance current/total/activity/eta; finish: mark 100% done (auto-clears after 6s); error: mark failed; clear: hide immediately.",
		},
	),
	activity: Type.Optional(
		Type.String({
			description: "One-line summary of what you are doing right now (e.g. 'Running unit tests (auth)').",
		}),
	),
	label: Type.Optional(
		Type.String({
			description: "Optional short task title shown before the activity.",
		}),
	),
	current: Type.Optional(
		Type.Number({
			description: "Completed steps/items so far (0..total).",
			minimum: 0,
		}),
	),
	total: Type.Optional(
		Type.Number({
			description: "Total steps/items (omit for an indeterminate pulsing bar).",
			minimum: 1,
		}),
	),
	etaSec: Type.Optional(
		Type.Number({
			description: "Optional explicit remaining time estimate in seconds (otherwise auto-estimated from elapsed * (total - current) / current).",
			minimum: 0,
		}),
	),
	persist: Type.Optional(
		Type.Boolean({
			description: "If true, keep the bar visible across agent turn settle (for background jobs / automations). Clear manually with action='finish' or 'clear'.",
		}),
	),
});

function themeToPalette(theme: Theme): StatusbarPalette {
	return {
		filled: (s) => theme.fg("accent", s),
		empty: (s) => theme.fg("dim", s),
		accent: (s) => theme.fg("accent", s),
		muted: (s) => theme.fg("muted", s),
		dim: (s) => theme.fg("dim", s),
		text: (s) => theme.fg("text", s),
		success: (s) => theme.fg("success", s),
		error: (s) => theme.fg("error", s),
		warning: (s) => theme.fg("warning", s),
	};
}

export default function statusbarExtension(pi: ExtensionAPI) {
	let state: StatusbarState | null = null;
	let persistOnSettle = false;
	let tween: StatusbarTween | null = null;
	let tickTimer: ReturnType<typeof setInterval> | undefined;
	let animTimer: ReturnType<typeof setInterval> | undefined;
	let autoClearTimer: ReturnType<typeof setTimeout> | undefined;
	let requestRender: (() => void) | undefined;
	let lastCtx: ExtensionContext | undefined;
	let frame = 0;

	const stopTick = () => {
		if (tickTimer) {
			clearInterval(tickTimer);
			tickTimer = undefined;
		}
	};

	const stopAnim = () => {
		if (animTimer) {
			clearInterval(animTimer);
			animTimer = undefined;
		}
		tween = null;
	};

	const stopAutoClear = () => {
		if (autoClearTimer) {
			clearTimeout(autoClearTimer);
			autoClearTimer = undefined;
		}
	};

	const currentVisualPercent = (now: number): number | null => {
		if (tween) {
			return sampleTween(tween, now).percent;
		}
		return state ? computeExactPercent(state) : null;
	};

	const startTween = (fromPct: number | null, toPct: number | null, now: number) => {
		if (fromPct === null || toPct === null || Math.abs(toPct - fromPct) < 0.25) {
			stopAnim();
			return;
		}
		// Scale duration slightly by distance so small jumps feel snappy and big jumps glide
		const delta = Math.abs(toPct - fromPct);
		const durationMs = Math.max(220, Math.min(650, Math.round(DEFAULT_TWEEN_DURATION_MS * (0.65 + delta / 100))));
		tween = {
			fromPct,
			toPct,
			startedAt: now,
			durationMs,
		};
		if (!animTimer) {
			animTimer = setInterval(() => {
				if (!state || !tween) {
					stopAnim();
					return;
				}
				const sample = sampleTween(tween, Date.now());
				if (sample.done) {
					stopAnim();
				}
				requestRender?.();
			}, ANIM_FRAME_MS);
			animTimer.unref?.();
		}
	};

	const unmountWidget = (ctx?: ExtensionContext) => {
		stopTick();
		stopAnim();
		stopAutoClear();
		state = null;
		persistOnSettle = false;
		requestRender = undefined;
		const target = ctx ?? lastCtx;
		if (target?.hasUI) {
			target.ui.setWidget(WIDGET_KEY, undefined);
		}
	};

	const mountWidget = (ctx: ExtensionContext) => {
		lastCtx = ctx;
		if (!ctx.hasUI) return;
		ctx.ui.setWidget(
			WIDGET_KEY,
			(tui, theme) => {
				requestRender = () => tui.requestRender();
				const palette = themeToPalette(theme);
				const ellipsis = theme.fg("dim", "…");
				return {
					dispose() {
						requestRender = undefined;
					},
					invalidate() {},
					render(width: number): string[] {
						if (!state) return [];
						const now = Date.now();
						let displayPercent: number | null | undefined;
						if (tween) {
							const s = sampleTween(tween, now);
							displayPercent = s.percent;
							if (s.done) {
								stopAnim();
								displayPercent = undefined;
							}
						}
						const usableWidth = Math.max(10, width - 1);
						const line = renderStatusbarLine(
							state,
							{ width: usableWidth, nowMs: now, frame, displayPercent },
							palette,
						);
						return [truncateToWidth(` ${line}`, width, ellipsis)];
					},
				};
			},
			{ placement: "aboveEditor" },
		);

		if (!tickTimer) {
			tickTimer = setInterval(() => {
				if (!state) {
					stopTick();
					return;
				}
				if (state.phase === "running") {
					frame = (frame + 1) % 10_000;
					requestRender?.();
				}
			}, 1000);
			tickTimer.unref?.();
		}
	};

	const scheduleAutoClear = (ctx: ExtensionContext) => {
		stopAutoClear();
		autoClearTimer = setTimeout(() => {
			if (state && state.phase !== "running") {
				unmountWidget(ctx);
			}
		}, DONE_AUTO_CLEAR_MS);
		autoClearTimer.unref?.();
	};

	pi.registerTool({
		name: "statusbar",
		label: "Statusbar",
		exposure: "codemode",
		description:
			"Show or update a tqdm-style live progress bar above the composer for long-horizon/multi-step tasks (displays animated % bar, step count, elapsed time, ETA, and one-line current activity). Call with action='start' at the start of any multi-step task, 'update' as steps progress, and 'finish' (or 'clear') when done.",
		parameters: StatusbarParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			lastCtx = ctx;
			const now = Date.now();
			const prevPct = currentVisualPercent(now);

			if (params.action === "clear") {
				unmountWidget(ctx);
				return {
					content: [{ type: "text", text: "Statusbar cleared." }],
					details: { action: "clear" },
				};
			}

			if (params.action === "start" || !state) {
				stopAutoClear();
				stopAnim();
				frame = 0;
				persistOnSettle = Boolean(params.persist);
				state = {
					label: params.label ? sanitizeOneLine(params.label) : undefined,
					activity: sanitizeOneLine(params.activity ?? params.label ?? "Working…"),
					current: params.current ?? 0,
					total: params.total,
					startedAt: now,
					etaSec: params.etaSec,
					phase: "running",
				};
				const targetPct = computeExactPercent(state);
				if (targetPct !== null && targetPct > 0) {
					startTween(0, targetPct, now);
				}
				mountWidget(ctx);
				requestRender?.();
			} else if (params.action === "update") {
				stopAutoClear();
				if (params.label !== undefined) state.label = sanitizeOneLine(params.label);
				if (params.activity !== undefined) state.activity = sanitizeOneLine(params.activity);
				if (params.current !== undefined) state.current = params.current;
				if (params.total !== undefined) state.total = params.total;
				if (params.etaSec !== undefined) state.etaSec = params.etaSec;
				if (params.persist !== undefined) persistOnSettle = Boolean(params.persist);
				state.phase = "running";
				state.endedAt = undefined;
				startTween(prevPct, computeExactPercent(state), now);
				if (!requestRender) mountWidget(ctx);
				requestRender?.();
			} else if (params.action === "finish") {
				if (params.activity !== undefined) state.activity = sanitizeOneLine(params.activity);
				if (params.label !== undefined) state.label = sanitizeOneLine(params.label);
				if (params.total !== undefined) state.total = params.total;
				if (typeof state.total === "number" && state.total > 0) {
					state.current = params.current ?? state.total;
				} else if (params.current !== undefined) {
					state.current = params.current;
				}
				state.phase = "done";
				state.endedAt = now;
				state.etaSec = 0;
				startTween(prevPct, 100, now);
				if (!requestRender) mountWidget(ctx);
				requestRender?.();
				scheduleAutoClear(ctx);
			} else if (params.action === "error") {
				if (params.activity !== undefined) state.activity = sanitizeOneLine(params.activity);
				if (params.label !== undefined) state.label = sanitizeOneLine(params.label);
				state.phase = "error";
				state.endedAt = now;
				stopAnim();
				if (!requestRender) mountWidget(ctx);
				requestRender?.();
				scheduleAutoClear(ctx);
			}

			const pct = computePercent(state);
			const rem = computeRemainingSec(state, now);
			const elapsed = formatDurationCompact((now - state.startedAt) / 1000);
			const summary = [
				pct !== null ? `${pct}%` : "indeterminate",
				typeof state.total === "number" && state.total > 0 ? `${state.current}/${state.total}` : undefined,
				`elapsed ${elapsed}`,
				rem !== null ? `eta ${formatDurationCompact(rem)}` : undefined,
				state.activity,
			]
				.filter(Boolean)
				.join(" · ");

			return {
				content: [{ type: "text", text: `Statusbar (${state.phase}): ${summary}` }],
				details: { action: params.action, state: { ...state } },
			};
		},

		renderCall(args, theme) {
			const act = args?.action ?? "update";
			const count =
				typeof args?.total === "number" && args.total > 0
					? ` ${args.current ?? 0}/${args.total}`
					: typeof args?.current === "number"
						? ` ${args.current}`
						: "";
			const desc = args?.activity ? ` ${sanitizeOneLine(String(args.activity))}` : "";
			return new Text(theme.fg("dim", `statusbar ${act}${count}${desc}`), 0, 0);
		},

		renderResult(result, _opts, theme) {
			const text =
				result.content
					?.filter((c): c is { type: "text"; text: string } => c.type === "text")
					.map((c) => c.text)
					.join(" ") ?? "";
			return new Text(theme.fg("dim", text), 0, 0);
		},
	});

	pi.registerCommand("statusbar", {
		description: "Inspect or clear the tqdm progress statusbar (/statusbar [clear])",
		handler: async (args, ctx) => {
			const sub = args.trim().toLowerCase();
			if (sub === "clear" || sub === "off") {
				unmountWidget(ctx);
				ctx.ui.notify("Statusbar cleared.", "info");
				return;
			}
			if (!state) {
				ctx.ui.notify("Statusbar is inactive.", "info");
				return;
			}
			const line = renderStatusbarLine(state, { width: 100, nowMs: Date.now(), frame });
			ctx.ui.notify(line, "info");
		},
	});

	// Shared event bus bridge so companion extensions (e.g. /goal, automations) can mirror progress
	// into the statusbar without coupling directly to this file.
	pi.events.on("statusbar:set", (raw: unknown) => {
		const payload = raw as
			| {
					action?: "start" | "update" | "finish" | "error" | "clear";
					label?: string;
					activity?: string;
					current?: number;
					total?: number;
					etaSec?: number;
					persist?: boolean;
					owner?: string;
			  }
			| undefined;
		if (!payload || !lastCtx) return;
		const now = Date.now();
		const prevPct = currentVisualPercent(now);
		if (payload.action === "clear") {
			unmountWidget(lastCtx);
			return;
		}
		if (payload.action === "start" || !state) {
			stopAnim();
			persistOnSettle = Boolean(payload.persist);
			state = {
				phase: payload.action === "error" ? "error" : payload.action === "finish" ? "done" : "running",
				label: payload.label ? sanitizeOneLine(payload.label) : undefined,
				activity: sanitizeOneLine(payload.activity ?? ""),
				current: payload.current ?? 0,
				total: payload.total,
				startedAt: now,
				endedAt: payload.action === "finish" || payload.action === "error" ? now : undefined,
				etaSec: payload.etaSec,
			};
			const targetPct = computeExactPercent(state);
			if (targetPct !== null && targetPct > 0) {
				startTween(0, targetPct, now);
			}
			mountWidget(lastCtx);
			if (state.phase === "done" || state.phase === "error") {
				scheduleAutoClear(lastCtx);
			}
			return;
		}
		if (payload.label !== undefined) state.label = sanitizeOneLine(payload.label);
		if (payload.activity !== undefined) state.activity = sanitizeOneLine(payload.activity);
		if (payload.current !== undefined) state.current = payload.current;
		if (payload.total !== undefined) state.total = payload.total;
		if (payload.etaSec !== undefined) state.etaSec = payload.etaSec;
		if (payload.persist !== undefined) persistOnSettle = Boolean(payload.persist);
		if (payload.action === "finish") {
			persistOnSettle = false;
			state.phase = "done";
			state.endedAt = now;
			if (typeof state.total === "number" && state.total > 0) state.current = state.total;
			state.etaSec = 0;
			startTween(prevPct, 100, now);
			mountWidget(lastCtx);
			scheduleAutoClear(lastCtx);
		} else if (payload.action === "error") {
			persistOnSettle = false;
			state.phase = "error";
			state.endedAt = now;
			state.etaSec = undefined;
			stopAnim();
			mountWidget(lastCtx);
			scheduleAutoClear(lastCtx);
		} else {
			state.phase = "running";
			state.endedAt = undefined;
			startTween(prevPct, computeExactPercent(state), now);
			mountWidget(lastCtx);
		}
	});

	// Keep lastCtx fresh on session start so event-bus updates (e.g. automations) work immediately after reload
	pi.on("session_start", (_event, ctx) => {
		lastCtx = ctx;
	});

	// On settle: if the run was aborted (Ctrl+C / Esc), mark the bar as interrupted
	// rather than jumping to 100% done. Only auto-finish on clean, non-aborted settle
	// (unless persist=true, e.g. tracking a background job / automation across turns).
	pi.on("agent_settled", (event, ctx) => {
		if (!state || state.phase !== "running") return;
		if (persistOnSettle && !event.aborted) return;
		const now = Date.now();
		if (event.aborted) {
			stopAnim();
			state.phase = "error";
			state.endedAt = now;
			state.etaSec = undefined;
			if (!state.activity.toLowerCase().includes("interrupt") && !state.activity.toLowerCase().includes("abort")) {
				state.activity = `${state.activity} (interrupted)`;
			}
			requestRender?.();
			scheduleAutoClear(ctx);
			return;
		}
		const prevPct = currentVisualPercent(now);
		state.phase = "done";
		state.endedAt = now;
		state.etaSec = 0;
		if (typeof state.total === "number" && state.total > 0) {
			state.current = state.total;
		}
		startTween(prevPct, 100, now);
		requestRender?.();
		scheduleAutoClear(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		unmountWidget(ctx);
		lastCtx = undefined;
	});
}
