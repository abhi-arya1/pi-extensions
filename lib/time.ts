/**
 * Zero-dependency time & duration parsing and formatting utilities shared across
 * all pi-extensions (`lib/` and `extensions/`).
 *
 * Replaces hand-rolled copies previously duplicated across goal-core, cron,
 * secrets-core, statusbar-core, meter-core, tla-diff, compact-ui, automations,
 * bash-plus, and optchat-viewer.
 */

export const MS_PER_SECOND = 1_000;
export const MS_PER_MINUTE = 60_000;
export const MS_PER_HOUR = 3_600_000;
export const MS_PER_DAY = 86_400_000;

const DURATION_TOKEN_RE =
	/(\d+(?:\.\d+)?)\s*(ms|milliseconds?|msecs?|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|hr|h|days?|d)(?=\s|,|$|\d)/gi;

/**
 * Parse a human duration string into positive milliseconds, or `undefined` if invalid.
 *
 * Supports single and compound durations, decimals, and optional commas / "and":
 * - `"90s"`, `"30m"`, `"2h"`, `"1d"`, `"500ms"`
 * - `"1h30m"`, `"1h 30m 15s"`, `"2m15s"`, `"1.5h"`, `"2 hours, 15 mins"`
 */
export function parseDurationMs(raw: string): number | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;

	let matched = 0;
	let totalMs = 0;
	for (const m of trimmed.matchAll(DURATION_TOKEN_RE)) {
		const val = Number.parseFloat(m[1]);
		if (!Number.isFinite(val)) return undefined;
		const unit = m[2].toLowerCase();
		matched++;
		if (unit === "ms" || unit.startsWith("milli") || unit.startsWith("msec")) {
			totalMs += val;
		} else if (unit.startsWith("s")) {
			totalMs += val * MS_PER_SECOND;
		} else if (unit.startsWith("m")) {
			totalMs += val * MS_PER_MINUTE;
		} else if (unit.startsWith("h")) {
			totalMs += val * MS_PER_HOUR;
		} else if (unit.startsWith("d")) {
			totalMs += val * MS_PER_DAY;
		}
	}

	if (matched === 0) return undefined;
	const leftover = trimmed.replace(DURATION_TOKEN_RE, "").replace(/[\s,]+|\band\b/gi, "");
	if (leftover.length > 0) return undefined;

	const rounded = Math.round(totalMs);
	if (!Number.isFinite(rounded) || rounded <= 0) return undefined;
	return rounded;
}

/**
 * Format milliseconds as compact human duration:
 * - `"45s"`, `"2m5s"`, `"2m"`, `"1h30m"`, `"2h"`
 *
 * Options:
 * - `spaced`: insert spaces between units (`"1h 30m"`, `"2m 5s"`)
 * - `includeSecondsOverHour`: include seconds when >= 1h (`"1h 2m 3s"`)
 * - `rounding`: `"round"` (default) | `"floor"` | `"ceil"`
 * - `zero`: string when <= 0 (default `"0s"`)
 */
export function formatDurationHuman(
	ms: number,
	opts?: {
		spaced?: boolean;
		includeSecondsOverHour?: boolean;
		rounding?: "round" | "floor" | "ceil";
		zero?: string;
	},
): string {
	if (!Number.isFinite(ms) || ms <= 0) return opts?.zero ?? "0s";

	const rounding = opts?.rounding ?? "round";
	const rawSec = ms / MS_PER_SECOND;
	const totalSec = Math.max(
		0,
		rounding === "floor"
			? Math.floor(rawSec)
			: rounding === "ceil"
				? Math.ceil(rawSec)
				: Math.round(rawSec),
	);

	const sep = opts?.spaced ? " " : "";
	if (totalSec < 60) return `${totalSec}s`;

	const h = Math.floor(totalSec / 3600);
	const m = Math.floor((totalSec % 3600) / 60);
	const s = totalSec % 60;

	if (h === 0) {
		return s > 0 ? `${m}m${sep}${s}s` : `${m}m`;
	}

	if (opts?.includeSecondsOverHour) {
		if (s > 0) return `${h}h${sep}${m}m${sep}${s}s`;
		return m > 0 ? `${h}h${sep}${m}m` : `${h}h`;
	}

	return m > 0 ? `${h}h${sep}${m}m` : `${h}h`;
}

/**
 * Format sub-second / short timings with decimal seconds:
 * - `< 1000ms` -> `"420ms"`
 * - `>= 1000ms` -> `"1.2s"` (precision=1) or `"1.23s"` (precision=2)
 */
export function formatDurationPrecise(ms: number, precision: 1 | 2 = 1): string {
	if (!Number.isFinite(ms) || ms < 0) return "0ms";
	return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(precision)}s`;
}

/**
 * Format shell/command elapsed durations:
 * - `< 60s` -> `"3.4s"`
 * - `>= 60s` -> `"2m15s"`
 */
export function formatDurationSeconds(ms: number): string {
	const secs = Math.max(0, Math.round(ms / 100) / 10);
	if (secs < 60) return `${secs.toFixed(1)}s`;
	const mins = Math.floor(secs / 60);
	const rem = Math.round(secs % 60);
	return `${mins}m${rem}s`;
}

/**
 * Format seconds as tqdm-style `mm:ss` or `h:mm:ss` (`00:05`, `01:23`, `1:01:01`).
 */
export function formatDurationClock(sec: number): string {
	if (!Number.isFinite(sec) || sec < 0) return "00:00";
	const total = Math.floor(sec);
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	const mm = String(m).padStart(2, "0");
	const ss = String(s).padStart(2, "0");
	return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * Format the span between two ISO timestamps in minute/hour resolution (`"12m"`, `"2h 15m"`, `"3h"`).
 */
export function formatDurationSpan(firstIso?: string, lastIso?: string): string {
	if (!firstIso || !lastIso) return "";
	const ms = new Date(lastIso).getTime() - new Date(firstIso).getTime();
	if (!Number.isFinite(ms) || ms < 0) return "";
	const mins = Math.round(ms / MS_PER_MINUTE);
	if (mins < 60) return `${mins}m`;
	const h = Math.floor(mins / 60);
	const m = mins % 60;
	return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

/**
 * Format a timestamp ISO string as local `HH:MM`.
 */
export function formatClockTime(iso?: string): string {
	if (!iso) return "";
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return "";
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
