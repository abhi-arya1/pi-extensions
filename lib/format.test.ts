import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	formatBytes,
	formatCostUsd,
	formatTokensCompact,
	oneLine,
	readJsonSafe,
} from "./format.ts";

test("oneLine collapses whitespace and truncates cleanly", () => {
	assert.equal(oneLine("  hello\n\tworld   again  "), "hello world again");
	assert.equal(oneLine("abcdefghij", 6), "abcde…");
	assert.equal(oneLine("short", 10), "short");
});

test("formatTokensCompact handles compact and fixed thousand styles", () => {
	assert.equal(formatTokensCompact(0), "0");
	assert.equal(formatTokensCompact(850), "850");
	assert.equal(formatTokensCompact(4_250), "4.3k");
	assert.equal(formatTokensCompact(45_000), "45k");
	assert.equal(formatTokensCompact(45_000, { compactThousands: false }), "45.0k");
	assert.equal(formatTokensCompact(1_250_000), "1.25M");
});

test("formatBytes formats B, KB, and MB", () => {
	assert.equal(formatBytes(0), "0B");
	assert.equal(formatBytes(512), "512B");
	assert.equal(formatBytes(2048), "2.0KB");
	assert.equal(formatBytes(2048, { roundKb: true }), "2KB");
	assert.equal(formatBytes(3 * 1024 * 1024), "3.0MB");
});

test("formatCostUsd formats dollars and sub-cent amounts", () => {
	assert.equal(formatCostUsd(0), "$0.00");
	assert.equal(formatCostUsd(1.5), "$1.50");
	assert.equal(formatCostUsd(0.0042), "$0.0042");
	assert.equal(formatCostUsd(0.0042, { smallStyle: "precision" }), "$0.0042");
});

test("readJsonSafe returns parsed object or null on missing/corrupt file", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-fmt-"));
	try {
		assert.equal(readJsonSafe(join(dir, "missing.json")), null);
		const ok = join(dir, "ok.json");
		writeFileSync(ok, JSON.stringify({ a: 1 }));
		assert.deepEqual(readJsonSafe(ok), { a: 1 });
		const bad = join(dir, "bad.json");
		writeFileSync(bad, "{nope");
		assert.equal(readJsonSafe(bad), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
