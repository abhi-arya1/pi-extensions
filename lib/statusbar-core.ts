/**
 * Pure core logic for `statusbar.ts` — tqdm-style live progress bar for
 * long-horizon tasks. Zero Pi runtime dependencies so it is fast to test.
 */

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

export interface StatusbarRenderOptions {
	width: number;
	nowMs?: number;
	/** Width of the bar track in cells (auto-scaled if omitted). */
	barWidth?: number;
	/** Frame counter for indeterminate pulse animation. */
	frame?: number;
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

export function sanitizeOneLine(text: string): string {
	return text.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
}

export function formatDurationCompact(sec: number): string {
	const s = Math.max(0, Math.floor(sec));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const r = s % 60;
	if (h > 0) {
		return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
	}
	return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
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
 * Build a crisp block-character tqdm bar (`━` / `─` or `█` / `░`).
 * Uses `█` + `░` for high visual contrast like classic tqdm, or a sliding
 * highlight pulse when progress is indeterminate.
 */
export function buildBarTrack(
	percent: number | null,
	barWidth: number,
	phase: StatusbarPhase,
	frame: number,
	palette: StatusbarPalette,
): string {
	const w = Math.max(4, barWidth);
	const fillColor =
		phase === "done" ? palette.success : phase === "error" ? palette.error : palette.filled;

	if (percent !== null) {
		const filledCount = Math.max(0, Math.min(w, Math.round((percent / 100) * w)));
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
	const pct = computePercent(state);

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

	const track = buildBarTrack(pct, barWidth, state.phase, opts.frame ?? 0, palette);

	const countStr =
		typeof state.total === "number" && state.total > 0
			? ` ${Math.min(state.current, state.total)}/${state.total}`
			: state.current > 0
				? ` ${state.current}`
				: "";

	const elapsedStr = formatDurationCompact(elapsedSec);
	const remStr = remainingSec !== null ? formatDurationCompact(remainingSec) : "??:??";
	const timeStr = `[${elapsedStr}<${remStr}]`;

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
