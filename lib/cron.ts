/**
 * Minimal 5-field cron expression parser + next-run calculator (with optional IANA timezone).
 *
 * Supports:
 *   - `*` (any)
 *   - `N` (exact value)
 *   - `A-B` (range)
 *   - `*\/S`, `A-B\/S`, `A\/S` (steps)
 *   - comma-separated lists
 *   - Day-of-week 0 or 7 = Sunday
 *   - Shorthands: @hourly, @daily, @midnight, @weekly, @monthly
 */

export interface CronSchedule {
	raw: string;
	minutes: Set<number>;
	hours: Set<number>;
	daysOfMonth: Set<number>;
	months: Set<number>;
	daysOfWeek: Set<number>;
	domWildcard: boolean;
	dowWildcard: boolean;
}

const SHORTHANDS: Record<string, string> = {
	"@hourly": "0 * * * *",
	"@daily": "0 0 * * *",
	"@midnight": "0 0 * * *",
	"@weekly": "0 0 * * 0",
	"@monthly": "0 0 1 * *",
};

function parseField(field: string, min: number, max: number, normalizeDow = false): { values: Set<number>; wildcard: boolean } {
	const trimmed = field.trim();
	if (!trimmed) throw new Error("Empty cron field");
	const wildcard = trimmed === "*";
	const values = new Set<number>();

	for (const part of trimmed.split(",")) {
		const [rangePart, stepStr] = part.split("/");
		if (part.split("/").length > 2) {
			throw new Error(`Invalid cron step syntax: "${part}"`);
		}
		const step = stepStr !== undefined ? Number.parseInt(stepStr, 10) : 1;
		if (!Number.isInteger(step) || step <= 0) {
			throw new Error(`Invalid cron step "${stepStr}" in "${part}"`);
		}

		let start: number;
		let end: number;

		if (rangePart === "*") {
			start = min;
			end = max;
		} else if (rangePart.includes("-")) {
			const [aStr, bStr] = rangePart.split("-");
			if (rangePart.split("-").length !== 2) {
				throw new Error(`Invalid cron range "${rangePart}"`);
			}
			start = Number.parseInt(aStr, 10);
			end = Number.parseInt(bStr, 10);
		} else {
			start = Number.parseInt(rangePart, 10);
			end = stepStr !== undefined ? max : start;
		}

		if (!Number.isInteger(start) || !Number.isInteger(end)) {
			throw new Error(`Invalid cron number in "${part}"`);
		}
		const upperMax = normalizeDow ? 7 : max;
		if (start < min || end > upperMax || start > end) {
			throw new Error(`Cron value out of range [${min}-${upperMax}] in "${part}"`);
		}
		for (let v = start; v <= end; v += step) {
			values.add(normalizeDow && v === 7 ? 0 : v);
		}
	}

	if (values.size === 0) {
		throw new Error(`Cron field "${field}" matched no values`);
	}
	return { values, wildcard };
}

export function parseCron(expression: string): CronSchedule {
	const raw = expression.trim();
	const expanded = SHORTHANDS[raw.toLowerCase()] ?? raw;
	const parts = expanded.split(/\s+/);
	if (parts.length !== 5) {
		throw new Error(`Cron expression must have 5 fields (min hour dom mon dow), got ${parts.length}: "${expression}"`);
	}
	const min = parseField(parts[0], 0, 59);
	const hour = parseField(parts[1], 0, 23);
	const dom = parseField(parts[2], 1, 31);
	const mon = parseField(parts[3], 1, 12);
	const dow = parseField(parts[4], 0, 6, true);
	return {
		raw,
		minutes: min.values,
		hours: hour.values,
		daysOfMonth: dom.values,
		months: mon.values,
		daysOfWeek: dow.values,
		domWildcard: dom.wildcard,
		dowWildcard: dow.wildcard,
	};
}

interface LocalParts {
	month: number;
	day: number;
	hour: number;
	minute: number;
	dow: number;
}

const WEEKDAY_MAP: Record<string, number> = {
	Sun: 0,
	Mon: 1,
	Tue: 2,
	Wed: 3,
	Thu: 4,
	Fri: 5,
	Sat: 6,
};

function getDateParts(ms: number, timeZone?: string): LocalParts {
	if (!timeZone) {
		const d = new Date(ms);
		return {
			month: d.getMonth() + 1,
			day: d.getDate(),
			hour: d.getHours(),
			minute: d.getMinutes(),
			dow: d.getDay(),
		};
	}
	const fmt = new Intl.DateTimeFormat("en-US", {
		timeZone,
		month: "numeric",
		day: "numeric",
		hour: "numeric",
		minute: "numeric",
		weekday: "short",
		hour12: false,
	});
	const parts = fmt.formatToParts(new Date(ms));
	let month = 1;
	let day = 1;
	let hour = 0;
	let minute = 0;
	let dow = 0;
	for (const p of parts) {
		if (p.type === "month") month = Number.parseInt(p.value, 10);
		else if (p.type === "day") day = Number.parseInt(p.value, 10);
		else if (p.type === "hour") hour = Number.parseInt(p.value, 10) % 24;
		else if (p.type === "minute") minute = Number.parseInt(p.value, 10);
		else if (p.type === "weekday") dow = WEEKDAY_MAP[p.value] ?? 0;
	}
	return { month, day, hour, minute, dow };
}

function matchesCron(schedule: CronSchedule, parts: LocalParts): boolean {
	if (!schedule.months.has(parts.month)) return false;
	if (!schedule.hours.has(parts.hour)) return false;
	if (!schedule.minutes.has(parts.minute)) return false;

	const domMatch = schedule.daysOfMonth.has(parts.day);
	const dowMatch = schedule.daysOfWeek.has(parts.dow);
	// Standard Vixie cron semantics: if both dom and dow are restricted, either matches; otherwise both must match.
	if (!schedule.domWildcard && !schedule.dowWildcard) {
		return domMatch || dowMatch;
	}
	return domMatch && dowMatch;
}

/**
 * Compute the next UTC timestamp (ms) strictly after `afterMs` matching `schedule`.
 * Validates `timeZone` if provided. Returns `null` if no match within 366 days.
 */
export function nextCronTime(schedule: CronSchedule, afterMs: number, timeZone?: string): number | null {
	if (timeZone) {
		// Validate IANA timezone eagerly
		new Intl.DateTimeFormat("en-US", { timeZone });
	}
	// Start at the next whole minute boundary
	let cursor = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
	const limit = cursor + 366 * 24 * 60 * 60_000;

	while (cursor <= limit) {
		const parts = getDateParts(cursor, timeZone);
		if (!schedule.months.has(parts.month)) {
			// Jump forward by 1 day at a time when month doesn't match
			cursor += 24 * 60 * 60_000;
			cursor = Math.floor(cursor / 60_000) * 60_000;
			continue;
		}
		const dayOk =
			!schedule.domWildcard && !schedule.dowWildcard
				? schedule.daysOfMonth.has(parts.day) || schedule.daysOfWeek.has(parts.dow)
				: schedule.daysOfMonth.has(parts.day) && schedule.daysOfWeek.has(parts.dow);
		if (!dayOk) {
			// Jump to next hour or day
			const minsLeftInDay = (23 - parts.hour) * 60 + (60 - parts.minute);
			cursor += Math.max(1, minsLeftInDay) * 60_000;
			continue;
		}
		if (!schedule.hours.has(parts.hour)) {
			const minsLeftInHour = 60 - parts.minute;
			cursor += Math.max(1, minsLeftInHour) * 60_000;
			continue;
		}
		if (matchesCron(schedule, parts)) {
			return cursor;
		}
		cursor += 60_000;
	}
	return null;
}

/**
 * Parse a relative or absolute time string for `at` triggers.
 * Supports:
 *   - Relative: "in 15m", "30s", "2h", "1d", "1h30m"
 *   - ISO-8601 timestamp: "2026-12-06T18:00:00Z"
 *   - Epoch ms number
 */
export function parseAtTime(input: string | number, nowMs = Date.now()): number {
	if (typeof input === "number") {
		if (!Number.isFinite(input)) throw new Error(`Invalid timestamp: ${input}`);
		return input;
	}
	const trimmed = input.trim();
	if (!trimmed) throw new Error("Empty `at` time");

	// Relative duration: optional "in " prefix followed by one or more <num><unit> tokens
	// (no trailing \b so compact chains like "1h30m" or "2m15s" match cleanly)
	const relBody = trimmed.replace(/^in\s+/i, "");
	const tokenRe = /(\d+(?:\.\d+)?)\s*(ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|hr|h|days?|d)(?=\s|,|$|\d)/gi;
	let matchedLen = 0;
	let totalMs = 0;
	for (const m of relBody.matchAll(tokenRe)) {
		const val = Number.parseFloat(m[1]);
		const unit = m[2].toLowerCase();
		matchedLen += m[0].length;
		if (unit === "ms") totalMs += val;
		else if (unit.startsWith("s")) totalMs += val * 1000;
		else if (unit.startsWith("m")) totalMs += val * 60_000;
		else if (unit.startsWith("h")) totalMs += val * 3_600_000;
		else if (unit.startsWith("d")) totalMs += val * 86_400_000;
	}
	const stripped = relBody.replace(tokenRe, "").replace(/[\s,and]+/gi, "");
	if (matchedLen > 0 && stripped.length === 0) {
		return nowMs + Math.round(totalMs);
	}

	const parsed = Date.parse(trimmed);
	if (Number.isNaN(parsed)) {
		throw new Error(`Could not parse time "${input}". Use relative ("in 15m", "2h") or ISO-8601.`);
	}
	return parsed;
}
