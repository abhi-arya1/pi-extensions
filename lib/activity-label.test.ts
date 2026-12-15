import assert from "node:assert/strict";
import { test } from "node:test";
import { activityLabel } from "./activity-label.ts";
import { excerptErrorLog } from "./postmortem.ts";
import { defaultBashTimeout } from "../extensions/bash-plus.ts";

test("activityLabel extracts first // comment and skips // @options:", () => {
	assert.equal(activityLabel({ code: "// Check git status\nawait tools.bash({command: 'git status'})" }), "Check git status");
	assert.equal(
		activityLabel({ code: '// @options: {"timeout_ms": 60000}\n// Inspect remote repo\nreturn 1;' }),
		"Inspect remote repo",
	);
	// Incomplete streaming line must not flash partial tokens
	assert.equal(activityLabel({ code: "// Check git" }, false), undefined);
	assert.equal(activityLabel({ code: "// Check git\nconst x = 1" }, false), "Check git");
	// Ignores directives and control characters
	assert.equal(activityLabel({ code: "// @ts-ignore\nreturn 1;" }), undefined);
	assert.equal(activityLabel({ code: "// #pragma\nreturn 1;" }), undefined);
	assert.equal(activityLabel({ code: "// bad\x07bell\nreturn 1;" }), undefined);
	assert.equal(activityLabel({ code: "const x = 1;" }), undefined);
});

test("excerptErrorLog redacts secrets and bounds length", () => {
	const scrubbed = excerptErrorLog("Authorization: Bearer supersecret123\napi_key=topsecret\nsk-abc123456");
	assert.ok(!scrubbed.includes("supersecret123"));
	assert.ok(!scrubbed.includes("topsecret"));
	assert.ok(!scrubbed.includes("sk-abc123456"));
	assert.ok(scrubbed.includes("[redacted]"));
	const big = "A".repeat(3000) + "B".repeat(3000);
	const bounded = excerptErrorLog(big);
	assert.ok(bounded.length <= 4010);
	assert.ok(bounded.includes("…"));
});

test("defaultBashTimeout parses valid seconds and falls back to 120", () => {
	assert.equal(defaultBashTimeout(undefined), 120);
	assert.equal(defaultBashTimeout("invalid"), 120);
	assert.equal(defaultBashTimeout("0"), 120);
	assert.equal(defaultBashTimeout("-5"), 120);
	assert.equal(defaultBashTimeout("45"), 45);
	assert.equal(defaultBashTimeout("600"), 600);
});
