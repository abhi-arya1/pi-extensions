/**
 * Shared autonomy signal protocol over `pi.events`.
 *
 * Keeps `autonomy.ts` (arbiter + settle guard), `bash-plus.ts`,
 * `automations.ts`, and `interrupt-send.ts` decoupled while sharing one contract for:
 *   - coalesced async wakes (`autonomy:wake`)
 *   - active background/automation state queries (`autonomy:query-active`)
 *   - abort disarm / user re-arm (`autonomy:disarm`, `autonomy:rearm`)
 */

export const AUTONOMY_EVENTS = {
	/** Producer -> Arbiter: request an async wake (coalesced + abort-gated). */
	WAKE: "autonomy:wake",
	/** Arbiter -> Producers: synchronous query for currently running wakeable work. */
	QUERY_ACTIVE: "autonomy:query-active",
	/** Interrupt/Abort -> Arbiter: silence automatic wakes until next user turn. */
	DISARM: "autonomy:disarm",
	/** User input / /c -> Arbiter: re-enable automatic wakes and reset counters. */
	REARM: "autonomy:rearm",
} as const;

export type WakeSource = "cmd" | "automation";

export interface WakeSignal {
	/** Source category ("cmd" for bash-plus, "automation" for automations.ts). */
	source: WakeSource;
	/** Stable identifier, e.g. "cmd-4" or "auto-1". */
	id: string;
	/** Short human-readable headline, e.g. "cmd-4 exited (code 0, 12s)". */
	summary: string;
	/** Detailed payload shown to the LLM (tail output, diff, log path, etc.). */
	body: string;
	/** Whether to interrupt a busy agent with steer instead of followUp. Default: false. */
	urgent?: boolean;
	/** Optional structured metadata attached to the CustomMessage details. */
	meta?: Record<string, unknown>;
}

export interface ActiveWorkItem {
	source: WakeSource;
	id: string;
	label: string;
	/** True if this item will automatically wake the agent when it completes/triggers. */
	willWake: boolean;
}

export interface QueryActivePayload {
	report: (items: ActiveWorkItem[]) => void;
}

export interface DisarmPayload {
	reason: string;
}

export interface RearmPayload {
	reason: string;
}
