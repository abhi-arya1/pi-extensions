/**
 * Pure core logic for `self-reload.ts` post-reload resume scheduling.
 * Zero Pi runtime dependencies so it is fast to test with `bun test`.
 */

export const RESUME_ENTRY_TYPE = "self-reload-resume";
export const RESUME_MAX_AGE_MS = 120_000;
/** Safety fallback if a future Pi build skips `resources_discover` after reload. */
export const RESUME_FALLBACK_MS = 10_000;
/** Short settle delay after `resources_discover("reload")` so post-reload setup finishes. */
export const RESUME_POST_DISCOVER_MS = 100;

export interface ResumeEntryData {
	followUp?: string;
	reason?: string;
	requestedAt?: number;
	consumed?: boolean;
	consumedAt?: number;
}

export interface PendingResume {
	followUp: string;
	reason?: string;
}

/**
 * Inspect session entries (newest first) and return a runnable PendingResume
 * only if the latest `self-reload-resume` marker is unconsumed, has a followUp,
 * and is within `maxAgeMs`.
 */
export function findPendingResume(
	entries: readonly { type?: string; customType?: string; data?: unknown }[],
	now = Date.now(),
	maxAgeMs = RESUME_MAX_AGE_MS,
): PendingResume | null {
	let latest: ResumeEntryData | null = null;
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (e?.type === "custom" && e.customType === RESUME_ENTRY_TYPE && e.data && typeof e.data === "object") {
			latest = e.data as ResumeEntryData;
			break;
		}
	}
	if (!latest || latest.consumed || !latest.followUp) return null;
	if (typeof latest.requestedAt === "number" && now - latest.requestedAt > maxAgeMs) {
		return null;
	}
	return {
		followUp: latest.followUp,
		reason: latest.reason,
	};
}

export function formatResumeMessage(resume: PendingResume): string {
	return [
		resume.reason ? `[Pi session reloaded: ${resume.reason}]` : "[Pi session reloaded]",
		resume.followUp,
	].join("\n\n");
}

export interface ResumeScheduler {
	arm(resume: PendingResume): void;
	onResourcesDiscover(reason: string): void;
	cancel(): void;
}

/**
 * Coordinates post-reload follow-up dispatch so `pi.sendMessage(..., { triggerTurn: true })`
 * never fires while downstream `session_start` handlers (e.g. `pi-better-devin-auth`,
 * `pi-optchat` `openProfile`) are still awaiting async work.
 *
 * Pi's `AgentSession.reload()` emits `session_start("reload")` (awaited sequentially across
 * all extensions) and then `resources_discover("reload")`. Dispatching on
 * `resources_discover("reload")` guarantees `pi-optchat` has already re-opened its profile
 * before the resume turn starts.
 */
export function createResumeScheduler(deps: {
	isIdle: () => boolean;
	send: (resume: PendingResume) => void;
	postDiscoverDelayMs?: number;
	fallbackDelayMs?: number;
	idlePollMs?: number;
	maxIdlePolls?: number;
}): ResumeScheduler {
	const postDiscoverDelayMs = deps.postDiscoverDelayMs ?? RESUME_POST_DISCOVER_MS;
	const fallbackDelayMs = deps.fallbackDelayMs ?? RESUME_FALLBACK_MS;
	const idlePollMs = deps.idlePollMs ?? 150;
	const maxIdlePolls = deps.maxIdlePolls ?? 40;

	let pending: PendingResume | null = null;
	let timer: ReturnType<typeof setTimeout> | null = null;

	const clearTimer = () => {
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
	};

	const dispatch = () => {
		if (!pending) return;
		const req = pending;
		pending = null;
		clearTimer();

		const sendWhenIdle = (attempt: number) => {
			if (!deps.isIdle()) {
				if (attempt < maxIdlePolls) {
					timer = setTimeout(() => sendWhenIdle(attempt + 1), idlePollMs);
				}
				return;
			}
			deps.send(req);
		};

		timer = setTimeout(() => {
			timer = null;
			sendWhenIdle(0);
		}, postDiscoverDelayMs);
	};

	return {
		arm(resume: PendingResume) {
			clearTimer();
			pending = resume;
			timer = setTimeout(() => {
				timer = null;
				dispatch();
			}, fallbackDelayMs);
		},
		onResourcesDiscover(reason: string) {
			if (reason === "reload" && pending) {
				dispatch();
			}
		},
		cancel() {
			clearTimer();
			pending = null;
		},
	};
}
