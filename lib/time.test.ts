import test from "node:test";
import assert from "node:assert/strict";
import {
	parseDurationMs,
	formatDurationHuman,
	formatDurationPrecise,
	formatDurationSeconds,
	formatDurationClock,
	formatDurationSpan,
	formatClockTime,
} from "./time.ts";

test("parseDurationMs parses single, compound, decimal, and worded durations", () => {
	assert.equal(parseDurationMs("500ms"), 500);
	assert.equal(parseDurationMs("90s"), 90_000);
	assert.equal(parseDurationMs("30m"), 1_800_000);
	assert.equal(parseDurationMs("2h"), 7_200_000);
	assert.equal(parseDurationMs("1d"), 86_400_000);
	assert.equal(parseDurationMs("1h30m"), 5_400_000);
	assert.equal(parseDurationMs("1h 30m 15s"), 5_415_000);
	assert.equal(parseDurationMs("1.5h"), 5_400_000);
	assert.equal(parseDurationMs("2 hours, 15 mins"), 8_100_000);
	assert.equal(parseDurationMs("1 min and 30 secs"), 90_000);
	assert.equal(parseDurationMs(""), undefined);
	assert.equal(parseDurationMs("0s"), undefined);
	assert.equal(parseDurationMs("bad"), undefined);
	assert.equal(parseDurationMs("10m bogus"), undefined);
});

test("formatDurationHuman formats compact, spaced, ceil/floor, and hour-seconds variants", () => {
	assert.equal(formatDurationHuman(0), "0s");
	assert.equal(formatDurationHuman(-500), "0s");
	assert.equal(formatDurationHuman(45_000), "45s");
	assert.equal(formatDurationHuman(125_000), "2m5s");
	assert.equal(formatDurationHuman(120_000), "2m");
	assert.equal(formatDurationHuman(3_600_000), "1h");
	assert.equal(formatDurationHuman(5_400_000), "1h30m");
	assert.equal(formatDurationHuman(5_400_000, { spaced: true }), "1h 30m");
	assert.equal(
		formatDurationHuman(3_723_000, { spaced: true, includeSecondsOverHour: true, rounding: "floor" }),
		"1h 2m 3s",
	);
	assert.equal(formatDurationHuman(100, { rounding: "ceil" }), "1s");
});

test("formatDurationPrecise and formatDurationSeconds format short timings", () => {
	assert.equal(formatDurationPrecise(420), "420ms");
	assert.equal(formatDurationPrecise(1500), "1.5s");
	assert.equal(formatDurationPrecise(1543, 2), "1.54s");
	assert.equal(formatDurationSeconds(3400), "3.4s");
	assert.equal(formatDurationSeconds(135_000), "2m15s");
});

test("formatDurationClock formats mm:ss and h:mm:ss", () => {
	assert.equal(formatDurationClock(0), "00:00");
	assert.equal(formatDurationClock(5), "00:05");
	assert.equal(formatDurationClock(83), "01:23");
	assert.equal(formatDurationClock(3661), "1:01:01");
	assert.equal(formatDurationClock(-10), "00:00");
});

test("formatDurationSpan and formatClockTime handle ISO timestamps", () => {
	assert.equal(formatDurationSpan("2026-12-13T00:00:00Z", "2026-12-13T00:42:00Z"), "42m");
	assert.equal(formatDurationSpan("2026-12-13T00:00:00Z", "2026-12-13T02:15:00Z"), "2h 15m");
	assert.equal(formatDurationSpan("2026-12-13T00:00:00Z", "2026-12-13T03:00:00Z"), "3h");
	assert.equal(formatDurationSpan(undefined, "2026-12-13T03:00:00Z"), "");
	assert.equal(formatClockTime("not-a-date"), "");
	assert.match(formatClockTime("2026-12-13T12:34:00Z"), /^\d{2}:\d{2}$/);
});
