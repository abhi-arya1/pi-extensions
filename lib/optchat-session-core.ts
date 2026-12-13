/**
 * Pure core logic for `optchat-session.ts` profile binding, lock takeover,
 * and fork/clone isolation. Zero Pi runtime dependencies so it is fast to test.
 */

import { cpSync, existsSync, lstatSync, mkdirSync, rmSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";

export interface ProfileOwnerInfo {
	profile: string;
	pid: number;
	host: string;
	cwd: string;
	raw: string;
}

const OWNER_RE = /^([a-z0-9_-]+) · PID (\d+) · (.*?) · ([\s\S]*)$/;

export function parseProfileOwner(description: string): ProfileOwnerInfo | null {
	const match = OWNER_RE.exec(description.trim());
	if (!match) return null;
	const [, profile, pidStr, host, cwd] = match;
	const pid = Number(pidStr);
	if (!Number.isInteger(pid) || pid <= 0) return null;
	return { profile, pid, host, cwd, raw: description };
}

/**
 * Probe `lock.sock` in `profileDirectory` to see if another Pi currently holds it.
 * Returns `null` if no socket exists or nothing is listening (stale socket).
 */
export function probeProfileLock(
	profileDirectory: string,
	timeoutMs = 600,
): Promise<ProfileOwnerInfo | { raw: string; pid?: undefined } | null> {
	const sockPath = path.join(profileDirectory, "lock.sock");
	if (!existsSync(sockPath)) return Promise.resolve(null);
	return new Promise((resolve) => {
		let done = false;
		const finish = (val: ProfileOwnerInfo | { raw: string; pid?: undefined } | null) => {
			if (done) return;
			done = true;
			resolve(val);
		};
		const socket = createConnection(sockPath);
		let message = "";
		socket.setTimeout(timeoutMs, () => {
			socket.destroy();
			finish({ raw: "unresponsive lock holder" });
		});
		socket.on("data", (chunk) => {
			message += chunk.toString("utf8");
		});
		socket.on("end", () => {
			const parsed = parseProfileOwner(message);
			finish(parsed ?? { raw: message || "another Pi instance" });
		});
		socket.on("error", (err: NodeJS.ErrnoException) => {
			if (err.code === "ECONNREFUSED" || err.code === "ENOENT") {
				finish(null);
			} else {
				finish({ raw: err.message });
			}
		});
	});
}

export function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: unknown) {
		const code = (err as NodeJS.ErrnoException | undefined)?.code;
		return code === "EPERM";
	}
}

export function removeStaleProfileSockets(profileDirectory: string): void {
	for (const name of ["lock.sock", "windows.sock"]) {
		const p = path.join(profileDirectory, name);
		try {
			const st = lstatSync(p);
			if (st.isSocket()) unlinkSync(p);
		} catch {
			/* ignore */
		}
	}
}

export interface TakeoverResult {
	takenOver: boolean;
	previousPid?: number;
	reason?: string;
}

/**
 * If `profileDirectory` is currently locked by a *different* live Pi process on
 * this same host, gracefully terminate it (SIGTERM, then SIGKILL fallback) and
 * wait until `lock.sock` is released so `pi-optchat` can open the profile cleanly
 * instead of popping up the "Start a connected subagent conversation here" menu.
 */
export async function takeoverProfileLock(
	profileDirectory: string,
	options: {
		currentPid?: number;
		currentHost?: string;
		gracefulMs?: number;
		killMs?: number;
		pollMs?: number;
		signalProcess?: (pid: number, signal: NodeJS.Signals) => void;
	} = {},
): Promise<TakeoverResult> {
	const currentPid = options.currentPid ?? process.pid;
	const currentHost = options.currentHost ?? os.hostname();
	const gracefulMs = options.gracefulMs ?? 2500;
	const killMs = options.killMs ?? 1500;
	const pollMs = options.pollMs ?? 50;
	const signalProcess = options.signalProcess ?? ((pid, sig) => process.kill(pid, sig));

	const owner = await probeProfileLock(profileDirectory);
	if (!owner) {
		// Socket is absent or stale (ECONNREFUSED) — clean up any dead socket files
		removeStaleProfileSockets(profileDirectory);
		return { takenOver: false, reason: "unlocked" };
	}

	if (!("pid" in owner) || typeof owner.pid !== "number") {
		return { takenOver: false, reason: `unknown owner: ${owner.raw}` };
	}

	if (owner.pid === currentPid) {
		return { takenOver: false, reason: "self" };
	}

	if (owner.host && owner.host !== currentHost) {
		return { takenOver: false, previousPid: owner.pid, reason: `remote host ${owner.host}` };
	}

	// Send SIGTERM so the old Pi runs its clean shutdown and releases lock.sock
	try {
		signalProcess(owner.pid, "SIGTERM");
	} catch (err: unknown) {
		const code = (err as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ESRCH") {
			removeStaleProfileSockets(profileDirectory);
			return { takenOver: true, previousPid: owner.pid };
		}
		return { takenOver: false, previousPid: owner.pid, reason: `SIGTERM failed: ${String(err)}` };
	}

	const waitUntilUnlocked = async (deadlineMs: number): Promise<boolean> => {
		const end = Date.now() + deadlineMs;
		while (Date.now() < end) {
			const stillHeld = await probeProfileLock(profileDirectory, 250);
			if (!stillHeld) {
				removeStaleProfileSockets(profileDirectory);
				return true;
			}
			if (!isProcessAlive(owner.pid)) {
				removeStaleProfileSockets(profileDirectory);
				return true;
			}
			await new Promise((r) => setTimeout(r, pollMs));
		}
		return false;
	};

	if (await waitUntilUnlocked(gracefulMs)) {
		return { takenOver: true, previousPid: owner.pid };
	}

	// Fallback: SIGKILL if the old process hung (e.g. deleted release dir)
	try {
		signalProcess(owner.pid, "SIGKILL");
	} catch {
		/* may have just exited */
	}

	if (await waitUntilUnlocked(killMs)) {
		return { takenOver: true, previousPid: owner.pid };
	}

	return {
		takenOver: false,
		previousPid: owner.pid,
		reason: `PID ${owner.pid} still holds lock after SIGTERM/SIGKILL`,
	};
}

/**
 * Clone an existing OptChat profile directory into a new profile directory for
 * forked/cloned Pi sessions so the fork inherits all OptChat memory without
 * colliding on the parent's `lock.sock` or mutating the parent's memory.
 * Skips runtime sockets, transient pending files, and active run locks.
 */
export function cloneProfileForFork(sourceDir: string, targetDir: string): boolean {
	if (!existsSync(sourceDir) || existsSync(path.join(targetDir, "config.json"))) {
		return false;
	}
	mkdirSync(path.dirname(targetDir), { recursive: true, mode: 0o700 });
	const skipNames = new Set([
		"lock.sock",
		"windows.sock",
		"pending-inputs.json",
		"pending-reports.json",
		"runs",
	]);
	try {
		cpSync(sourceDir, targetDir, {
			recursive: true,
			filter: (src) => {
				if (src === sourceDir) return true;
				const rel = path.relative(sourceDir, src);
				const top = rel.split(path.sep)[0];
				if (skipNames.has(top)) return false;
				try {
					if (lstatSync(src).isSocket()) return false;
				} catch {
					return false;
				}
				return true;
			},
		});
		return true;
	} catch {
		try {
			rmSync(targetDir, { recursive: true, force: true });
		} catch {
			/* ignore */
		}
		return false;
	}
}
