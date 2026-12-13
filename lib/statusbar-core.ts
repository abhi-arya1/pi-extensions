/**
 * Pure core logic for `statusbar.ts` — tqdm-style live progress bar for
 * long-horizon tasks, with smooth ease-out tweening between progress states.
 * Zero Pi runtime dependencies so it is fast to test.
 */

import { oneLine } from "./format.ts";
import { formatDurationClock } from "./time.ts";

export type StatusbarPhase = "running" | "done" | "error";

export interface StatusbarState {
	/** Short task title/label (optional; activity is shown alongside it). */
	label?: string;
	/** One-line description of what the agent is currently doing. */
	activity: string;
	/** Completed units (0..total when total > 0). */
	current: number;
	/** Total units (optional; omit or <= 0 for indeterminate pulse bar). */
	total?: number;
	/** Epoch ms when the task started. */
	startedAt: number;
	/** Epoch ms when the task finished (if phase !== "running"). */
	endedAt?: number;
	/** Explicit ETA override in seconds (if provided by caller). */
	etaSec?: number;
	/** Current lifecycle phase. */
	phase: StatusbarPhase;
}

export interface StatusbarTween {
	fromPct: number;
	toPct: number;
	startedAt: number;
	durationMs: number;
}

export interface StatusbarRenderOptions {
	width: number;
	nowMs?: number;
	/** Width of the bar track in cells (auto-scaled if omitted). */
	barWidth?: number;
	/** Frame counter for indeterminate pulse animation. */
	frame?: number;
	/**
	 * Optional animated percentage override (0..100, may be fractional for
	 * sub-cell block rendering during smooth prev_state → new_state transitions).
	 */
	displayPercent?: number | null;
}

export interface StatusbarPalette {
	filled: (s: string) => string;
	empty: (s: string) => string;
	accent: (s: string) => string;
	muted: (s: string) => string;
	dim: (s: string) => string;
	text: (s: string) => string;
	success: (s: string) => string;
	error: (s: string) => string;
	warning: (s: string) => string;
}

export const PLAIN_PALETTE: StatusbarPalette = {
	filled: (s) => s,
	empty: (s) => s,
	accent: (s) => s,
	muted: (s) => s,
	dim: (s) => s,
	text: (s) => s,
	success: (s) => s,
	error: (s) => s,
	warning: (s) => s,
};

export const DEFAULT_TWEEN_DURATION_MS = 450;

/** Eighth-block glyphs for silky sub-cell fill during animation. */
const SUB_BLOCKS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];

export function sanitizeOneLine(text: string): string {
	return oneLine(text);
}

export function formatDurationCompact(sec: number): string {
	return formatDurationClock(sec);
}

export function computePercent(state: StatusbarState): number | null {
	if (state.phase === "done") return 100;
	if (typeof state.total !== "number" || !Number.isFinite(state.total) || state.total <= 0) {
		return null;
	}
	const clamped = Math.max(0, Math.min(state.total, state.current));
	return Math.round((clamped / state.total) * 100);
}

/**
 * Exact (unrounded) percentage in [0, 100], or null if indeterminate.
 */
export function computeExactPercent(state: StatusbarState): number | null {
	if (state.phase === "done") return 100;
	if (typeof state.total !== "number" || !Number.isFinite(state.total) || state.total <= 0) {
		return null;
	}
	const clamped = Math.max(0, Math.min(state.total, state.current));
	return (clamped / state.total) * 100;
}

/**
 * Cubic ease-out: fast, eager launch that settles gently onto the target.
 */
export function easeOutCubic(t: number): number {
	const c = Math.max(0, Math.min(1, t));
	return 1 - (1 - c) ** 3;
}

/**
 * Sample an active tween at `nowMs`. Returns `{ percent, done }`.
 */
export function sampleTween(
	tween: StatusbarTween,
	nowMs: number,
): { percent: number; done: boolean } {
	if (tween.durationMs <= 0 || nowMs >= tween.startedAt + tween.durationMs) {
		return { percent: tween.toPct, done: true };
	}
	if (nowMs <= tween.startedAt) {
		return { percent: tween.fromPct, done: false };
	}
	const t = (nowMs - tween.startedAt) / tween.durationMs;
	const eased = easeOutCubic(t);
	return {
		percent: tween.fromPct + (tween.toPct - tween.fromPct) * eased,
		done: false,
	};
}

/**
 * Compute remaining seconds:
 * - 0 when phase === "done"
 * - explicit `etaSec` if provided and finite >= 0
 * - linear extrapolation from elapsed * (total - current) / current when 0 < current < total
 * - null when indeterminate or current === 0
 */
export function computeRemainingSec(state: StatusbarState, nowMs: number): number | null {
	if (state.phase === "done") return 0;
	if (state.phase === "error") return null;
	if (typeof state.etaSec === "number" && Number.isFinite(state.etaSec) && state.etaSec >= 0) {
		return state.etaSec;
	}
	if (typeof state.total !== "number" || state.total <= 0) return null;
	if (state.current <= 0) return null;
	if (state.current >= state.total) return 0;
	const elapsedSec = Math.max(0, (nowMs - state.startedAt) / 1000);
	if (elapsedSec < 0.2) return null;
	const rate = state.current / elapsedSec;
	if (rate <= 0) return null;
	return (state.total - state.current) / rate;
}

/**
 * Build a crisp block-character tqdm bar (`█` / `░`).
 * When `subCell` is true (during active animation), renders fractional
 * eighth-block leading tips (`▏▎▍▌▋▊▉`) so the bar glides smoothly cell-by-cell.
 * When indeterminate (`percent === null`), renders a bouncing highlight pulse.
 */
export function buildBarTrack(
	percent: number | null,
	barWidth: number,
	phase: StatusbarPhase,
	frame: number,
	palette: StatusbarPalette,
	subCell = false,
): string {
	const w = Math.max(4, barWidth);
	const fillColor =
		phase === "done" ? palette.success : phase === "error" ? palette.error : palette.filled;

	if (percent !== null) {
		const clampedPct = Math.max(0, Math.min(100, percent));
		if (subCell && clampedPct > 0 && clampedPct < 100) {
			const exactCells = (clampedPct / 100) * w;
			const fullCells = Math.floor(exactCells);
			const frac = exactCells - fullCells;
			const subIdx = Math.min(SUB_BLOCKS.length - 1, Math.floor(frac * SUB_BLOCKS.length));
			const hasPartial = subIdx > 0 && fullCells < w;
			const partialChar = hasPartial ? SUB_BLOCKS[subIdx] : "";
			const emptyCount = Math.max(0, w - fullCells - (hasPartial ? 1 : 0));
			return (
				fillColor("█".repeat(fullCells) + partialChar) +
				palette.empty("░".repeat(emptyCount))
			);
		}
		const filledCount = Math.max(0, Math.min(w, Math.round((clampedPct / 100) * w)));
		const emptyCount = w - filledCount;
		return fillColor("█".repeat(filledCount)) + palette.empty("░".repeat(emptyCount));
	}

	// Indeterminate sliding pulse (bounces smoothly back and forth)
	const pulseLen = Math.max(2, Math.min(4, Math.floor(w / 3)));
	const span = Math.max(1, w - pulseLen);
	const cycle = span * 2;
	const posInCycle = Math.abs(frame) % cycle;
	const start = posInCycle <= span ? posInCycle : cycle - posInCycle;
	const left = "░".repeat(start);
	const mid = "█".repeat(pulseLen);
	const right = "░".repeat(Math.max(0, w - start - pulseLen));
	return palette.empty(left) + fillColor(mid) + palette.empty(right);
}

/**
 * Render a single-line tqdm-style status bar, truncated cleanly to `width`.
 *
 * Example (determinate):
 *   42% ████████░░░░░░░░░░░░ 5/12 [01:23<01:55] · Running integration tests
 *
 * Example (indeterminate):
 *  ░░░░████░░░░░░░░░░░░ [00:42<??:??] · Indexing repository files
 *
 * Example (done):
 *  100% ████████████████████ 12/12 [02:18<00:00] ✓ All checks passed
 */
export function renderStatusbarLine(
	state: StatusbarState,
	opts: StatusbarRenderOptions,
	palette: StatusbarPalette = PLAIN_PALETTE,
): string {
	const nowMs = opts.nowMs ?? Date.now();
	const endMs = state.phase === "running" ? nowMs : (state.endedAt ?? nowMs);
	const elapsedSec = Math.max(0, (endMs - state.startedAt) / 1000);
	const remainingSec = computeRemainingSec(state, nowMs);
	const hasOverride = opts.displayPercent !== undefined;
	const rawPct = hasOverride ? opts.displayPercent : computePercent(state);
	const pct = rawPct !== null ? Math.round(Math.max(0, Math.min(100, rawPct))) : null;

	const narrow = opts.width < 72;
	const barWidth = opts.barWidth ?? (narrow ? 10 : opts.width < 100 ? 14 : 20);

	const pctStr = pct !== null ? `${String(pct).padStart(3, " ")}%` : "";
	const pctStyled = pctStr
		? state.phase === "done"
			? palette.success(pctStr)
			: state.phase === "error"
				? palette.error(pctStr)
				: palette.accent(pctStr)
		: "";
	const pctLeadPlain = pctStr ? `${pctStr} ` : "";
	const pctLeadStyled = pctStyled ? `${pctStyled} ` : "";

	// Use fractional sub-cell blocks only when actively tweening (displayPercent passed)
	const track = buildBarTrack(rawPct, barWidth, state.phase, opts.frame ?? 0, palette, hasOverride);

	const countStr =
		typeof state.total === "number" && state.total > 0
			? ` ${Math.min(state.current, state.total)}/${state.total}`
			: state.current > 0
				? ` ${state.current}`
				: "";

	const elapsedStr = formatDurationCompact(elapsedSec);
	let timeStr: string;
	if (state.phase === "running" && remainingSec !== null) {
		const estTotalSec = Math.max(elapsedSec, elapsedSec + remainingSec);
		timeStr = `[${elapsedStr}/~${formatDurationCompact(estTotalSec)}]`;
	} else {
		timeStr = `[${elapsedStr}]`;
	}

	const sepIcon =
		state.phase === "done"
			? palette.success("✓")
			: state.phase === "error"
				? palette.error("✗")
				: palette.dim("·");

	const labelPart = state.label ? sanitizeOneLine(state.label) : "";
	const actPart = sanitizeOneLine(state.activity);
	const desc =
		labelPart && actPart && labelPart !== actPart
			? `${labelPart}: ${actPart}`
			: actPart || labelPart;

	// Compute plain prefix length so we can truncate `desc` cleanly without breaking ANSI codes
	const plainPrefix = `${pctLeadPlain}${"█".repeat(barWidth)}${countStr} ${timeStr}${desc ? " · " : ""}`;
	const styledPrefix =
		`${pctLeadStyled}${track}${countStr ? palette.muted(countStr) : ""} ${palette.muted(timeStr)}` +
		(desc ? ` ${sepIcon} ` : "");

	if (!desc) {
		return styledPrefix;
	}

	const avail = opts.width - plainPrefix.length;
	if (avail <= 2) {
		return `${pctLeadStyled}${track} ${palette.muted(timeStr)}`;
	}
	const clipped = desc.length > avail ? `${desc.slice(0, Math.max(1, avail - 1))}…` : desc;
	return `${styledPrefix}${palette.text(clipped)}`;
}
