import assert from "node:assert/strict";
import test from "node:test";
import {
	computePercent,
	computeRemainingSec,
	formatDurationCompact,
	renderStatusbarLine,
	type StatusbarState,
} from "./statusbar-core.ts";

test("formatDurationCompact formats mm:ss and h:mm:ss", () => {
	assert.equal(formatDurationCompact(0), "00:00");
	assert.equal(formatDurationCompact(5), "00:05");
	assert.equal(formatDurationCompact(83), "01:23");
	assert.equal(formatDurationCompact(3661), "1:01:01");
});

test("computePercent and computeRemainingSec extrapolate linearly", () => {
	const startedAt = 1_000_000;
	const state: StatusbarState = {
		activity: "Testing",
		current: 4,
		total: 10,
		startedAt,
		phase: "running",
	};
	assert.equal(computePercent(state), 40);
	// 40s elapsed for 4 items => 10s/item => 60s remaining for 6 items
	const rem = computeRemainingSec(state, startedAt + 40_000);
	assert.ok(rem !== null && Math.abs(rem - 60) < 0.01);

	// Explicit ETA overrides linear extrapolation
	assert.equal(computeRemainingSec({ ...state, etaSec: 12 }, startedAt + 40_000), 12);
});

test("renderStatusbarLine renders determinate, indeterminate, and done bars within width", () => {
	const startedAt = 1_000_000;
	const det: StatusbarState = {
		label: "Deploy",
		activity: "Building container image",
		current: 5,
		total: 10,
		startedAt,
		phase: "running",
	};
	const line = renderStatusbarLine(det, { width: 100, nowMs: startedAt + 30_000 });
	assert.match(line, /^ 50% █{10}░{10} 5\/10 \[00:30<00:30\] · Deploy: Building container image$/);
	assert.ok(line.length <= 100);

	const indet: StatusbarState = {
		activity: "Scanning logs",
		current: 0,
		startedAt,
		phase: "running",
	};
	const indetLine = renderStatusbarLine(indet, { width: 80, nowMs: startedAt + 12_000, frame: 3 });
	assert.match(indetLine, /^ ··· [░█]+ \[00:12<\?\?:\?\?\] · Scanning logs$/);

	const done: StatusbarState = {
		activity: "Finished migration",
		current: 10,
		total: 10,
		startedAt,
		endedAt: startedAt + 95_000,
		phase: "done",
	};
	const doneLine = renderStatusbarLine(done, { width: 90, nowMs: startedAt + 100_000 });
	assert.match(doneLine, /^100% █+ 10\/10 \[01:35<00:00\] ✓ Finished migration$/);

	// Narrow width clips cleanly without overflowing
	const narrow = renderStatusbarLine(det, { width: 52, nowMs: startedAt + 30_000 });
	assert.ok(narrow.length <= 52);
});
