/**
 * Shared types & file-backed storage for computer-level (`global`) automations.
 *
 * Session-scoped automations live in Pi session custom entries (`automation-state`),
 * while computer-level (`scope: "global"`) automations live in
 * `~/.pi/agent/automations.json` with a lightweight lease lock at
 * `~/.pi/agent/automations.lock.json` so only one active Pi session runs global
 * automations at a time (and another session seamlessly takes over if the owner
 * exits).
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type AutomationScope = "session" | "global";
export type AutomationStatus = "active" | "paused" | "completed" | "expired" | "errored";

export type AutomationTrigger =
	| { type: "every"; intervalSec: number }
	| { type: "at"; atMs: number; raw?: string }
	| { type: "cron"; expression: string; timeZone?: string }
	| {
			type: "event";
			transport: "ntfy" | "http";
			topic: string;
			baseUrl?: string;
			port?: number;
			eventFilter?: string;
			matchRegex?: string;
	  };

export type AutomationAction =
	| {
			type: "code";
			code: string;
			args?: Record<string, unknown>;
			timeoutSec?: number;
	  }
	| {
			type: "shell";
			command: string;
			cwd?: string;
			wakeOn?: "change" | "exit_zero" | "regex";
			matchRegex?: string;
			normalizeVolatile?: boolean;
			timeoutSec?: number;
	  }
	| {
			type: "prompt";
			prompt: string;
	  };

export interface AutomationRecord {
	id: string;
	name: string;
	scope: AutomationScope;
	status: AutomationStatus;
	trigger: AutomationTrigger;
	action: AutomationAction;
	cwd: string;
	oneShot: boolean;
	urgent: boolean;
	minWakeIntervalSec: number;
	expiresAt?: number;
	createdAt: number;
	updatedAt: number;
	runs: number;
	wakes: number;
	consecutiveErrors: number;
	lastRunAt?: number;
	lastWakeAt?: number;
	nextRunAt?: number;
	lastOutcome?: string;
	lastError?: string;
	/** Arbitrary JSON state persisted across runs for `code` actions (and shell baseline hash). */
	state?: unknown;
	/** Baseline hash for `shell` actions with `wakeOn: "change"`. */
	lastShellHash?: string;
	lastShellOutput?: string;
}

export interface GlobalAutomationsFile {
	version: 1;
	nextSeq: number;
	automations: AutomationRecord[];
}

export interface LeaderLease {
	ownerId: string;
	pid: number;
	hostname: string;
	heartbeatAt: number;
}

export function getPiAgentDir(): string {
	return process.env.PI_AGENT_DIR || join(homedir(), ".pi", "agent");
}

export function getGlobalStorePath(): string {
	return join(getPiAgentDir(), "automations.json");
}

export function getGlobalLockPath(): string {
	return join(getPiAgentDir(), "automations.lock.json");
}

function atomicWriteJson(filePath: string, data: unknown): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
	renameSync(tmp, filePath);
}

export function readGlobalStore(): GlobalAutomationsFile {
	const path = getGlobalStorePath();
	if (!existsSync(path)) {
		return { version: 1, nextSeq: 1, automations: [] };
	}
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<GlobalAutomationsFile>;
		return {
			version: 1,
			nextSeq: typeof raw.nextSeq === "number" && raw.nextSeq >= 1 ? raw.nextSeq : 1,
			automations: Array.isArray(raw.automations) ? (raw.automations as AutomationRecord[]) : [],
		};
	} catch {
		return { version: 1, nextSeq: 1, automations: [] };
	}
}

export function writeGlobalStore(store: GlobalAutomationsFile): void {
	atomicWriteJson(getGlobalStorePath(), store);
}

export const LEASE_TTL_MS = 30_000;

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		return code === "EPERM";
	}
}

export function readLeaderLease(): LeaderLease | null {
	const path = getGlobalLockPath();
	if (!existsSync(path)) return null;
	try {
		return JSON.parse(readFileSync(path, "utf8")) as LeaderLease;
	} catch {
		return null;
	}
}

const STEAL_LOCK_TTL_MS = 10_000;

function isLeaseLive(lease: LeaderLease | null, now: number): boolean {
	return Boolean(
		lease &&
			lease.ownerId &&
			now - lease.heartbeatAt < LEASE_TTL_MS &&
			isPidAlive(lease.pid),
	);
}

function tryCreateExclusiveJson(filePath: string, data: unknown): boolean {
	try {
		mkdirSync(dirname(filePath), { recursive: true });
		writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, {
			encoding: "utf8",
			mode: 0o600,
			flag: "wx",
		});
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === "EEXIST") return false;
		throw err;
	}
}

/**
 * Attempt to acquire or renew the computer-level automation leader lease.
 *
 * Uses O_CREAT|O_EXCL (`flag: "wx"`) for initial acquisition and a guarded
 * `.steal` lock for stale-lease takeover (verified in `specs/AutomationProtocol.tla`)
 * so two concurrent sessions can never both believe they hold the lease.
 */
export function tryAcquireOrRenewLease(ownerId: string, hostname: string, now = Date.now()): boolean {
	const lockPath = getGlobalLockPath();
	const next: LeaderLease = {
		ownerId,
		pid: process.pid,
		hostname,
		heartbeatAt: now,
	};

	try {
		// Fast path 1: no lockfile exists — atomic O_CREAT|O_EXCL create
		if (tryCreateExclusiveJson(lockPath, next)) {
			return true;
		}

		// Lockfile exists: inspect current holder
		const current = readLeaderLease();
		if (current?.ownerId === ownerId) {
			// Fast path 2: we already own it — renew in place
			atomicWriteJson(lockPath, next);
			return true;
		}
		if (isLeaseLive(current, now)) {
			return false;
		}

		// Lease is stale/dead/empty: serialize takeover with a `.steal` O_EXCL lock
		const stealPath = `${lockPath}.steal`;
		if (!tryCreateExclusiveJson(stealPath, next)) {
			// Clean up an abandoned `.steal` lock if its creator crashed or timed out
			try {
				const staleSteal = JSON.parse(readFileSync(stealPath, "utf8")) as LeaderLease;
				if (!staleSteal?.pid || !isPidAlive(staleSteal.pid) || now - staleSteal.heartbeatAt >= STEAL_LOCK_TTL_MS) {
					try {
						unlinkSync(stealPath);
					} catch {
						// another contender already removed it
					}
				}
			} catch {
				// ignore unreadable steal lock
			}
			return false;
		}

		try {
			// Re-check under `.steal` lock before replacing
			const recheck = readLeaderLease();
			if (recheck && recheck.ownerId !== ownerId && isLeaseLive(recheck, now)) {
				return false;
			}
			try {
				unlinkSync(lockPath);
			} catch {
				// already gone
			}
			return tryCreateExclusiveJson(lockPath, next);
		} finally {
			try {
				unlinkSync(stealPath);
			} catch {
				// ignore
			}
		}
	} catch {
		return false;
	}
}

export function releaseLeaderLease(ownerId: string): void {
	const lockPath = getGlobalLockPath();
	const current = readLeaderLease();
	if (current?.ownerId === ownerId) {
		try {
			unlinkSync(lockPath);
		} catch {
			// ignore
		}
	}
}
