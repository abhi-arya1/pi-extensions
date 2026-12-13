import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	cloneProfileForFork,
	parseProfileOwner,
	probeProfileLock,
	takeoverProfileLock,
} from "./optchat-session-core.ts";

test("parseProfileOwner parses pi-optchat describeOwner format", () => {
	const parsed = parseProfileOwner("s-01a26537 · PID 727055 · abhia · /home/abhia/my · dir");
	assert.deepEqual(parsed, {
		profile: "s-01a26537",
		pid: 727055,
		host: "abhia",
		cwd: "/home/abhia/my · dir",
		raw: "s-01a26537 · PID 727055 · abhia · /home/abhia/my · dir",
	});
	assert.equal(parseProfileOwner("garbage"), null);
});

test("takeoverProfileLock cleans stale socket and returns unlocked", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "optchat-lock-test-"));
	try {
		const sock = path.join(dir, "lock.sock");
		const srv = createServer((s) => s.end("dead"));
		await new Promise<void>((res) => srv.listen(sock, res));
		// Close without removing socket path manually — Node removes on close, so simulate by verifying unlocked when absent
		await new Promise<void>((res) => srv.close(() => res()));
		const result = await takeoverProfileLock(dir);
		assert.equal(result.takenOver, false);
		assert.equal(result.reason, "unlocked");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("takeoverProfileLock signals live owner on same host and waits for unlock", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "optchat-takeover-"));
	try {
		const sock = path.join(dir, "lock.sock");
		const fakePid = 999999;
		const host = os.hostname();
		const srv = createServer((s) => {
			s.end(`s-abc · PID ${fakePid} · ${host} · /tmp`);
		});
		await new Promise<void>((res) => srv.listen(sock, res));

		const probed = await probeProfileLock(dir);
		assert.ok(probed && "pid" in probed && probed.pid === fakePid);

		const signals: Array<{ pid: number; sig: NodeJS.Signals }> = [];
		const result = await takeoverProfileLock(dir, {
			currentPid: process.pid,
			currentHost: host,
			gracefulMs: 1000,
			pollMs: 25,
			signalProcess: (pid, sig) => {
				signals.push({ pid, sig });
				// Simulate the previous Pi cleanly closing its lock socket upon SIGTERM
				setTimeout(() => srv.close(), 40);
			},
		});

		assert.equal(result.takenOver, true);
		assert.equal(result.previousPid, fakePid);
		assert.equal(signals.length, 1);
		assert.equal(signals[0].sig, "SIGTERM");
		assert.equal(existsSync(sock), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("takeoverProfileLock skips self and remote hosts", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "optchat-skip-"));
	try {
		const sock = path.join(dir, "lock.sock");
		const srv = createServer((s) => {
			s.end(`s-abc · PID ${process.pid} · ${os.hostname()} · /tmp`);
		});
		await new Promise<void>((res) => srv.listen(sock, res));
		const selfRes = await takeoverProfileLock(dir, { currentPid: process.pid });
		assert.equal(selfRes.takenOver, false);
		assert.equal(selfRes.reason, "self");
		await new Promise<void>((res) => srv.close(() => res()));

		const srv2 = createServer((s) => {
			s.end("s-abc · PID 4242 · other-host · /tmp");
		});
		await new Promise<void>((res) => srv2.listen(sock, res));
		const remoteRes = await takeoverProfileLock(dir, { currentPid: process.pid, currentHost: "local-host" });
		assert.equal(remoteRes.takenOver, false);
		assert.match(remoteRes.reason ?? "", /remote host/);
		await new Promise<void>((res) => srv2.close(() => res()));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("cloneProfileForFork copies memory and skips sockets/runs/pending files", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "optchat-fork-"));
	try {
		const src = path.join(root, "s-parent");
		const dst = path.join(root, "s-child");
		mkdirSync(path.join(src, "main"), { recursive: true });
		mkdirSync(path.join(src, "tree"), { recursive: true });
		mkdirSync(path.join(src, "runs"), { recursive: true });
		writeFileSync(path.join(src, "config.json"), '{"jobs":8}\n');
		writeFileSync(path.join(src, "AGENTS.md"), "# parent\n");
		writeFileSync(path.join(src, "main", "0.jsonl"), '{"id":0}\n');
		writeFileSync(path.join(src, "pending-inputs.json"), '["x"]');
		writeFileSync(path.join(src, "runs", "r1.optchat.json"), "{}");

		const cloned = cloneProfileForFork(src, dst);
		assert.equal(cloned, true);
		assert.equal(readFileSync(path.join(dst, "config.json"), "utf8"), '{"jobs":8}\n');
		assert.equal(readFileSync(path.join(dst, "main", "0.jsonl"), "utf8"), '{"id":0}\n');
		assert.equal(existsSync(path.join(dst, "pending-inputs.json")), false);
		assert.equal(existsSync(path.join(dst, "runs")), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
