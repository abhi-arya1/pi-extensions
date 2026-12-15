/**
 * Shared autonomy signal protocol over `pi.events`.
 *
 * Keeps `autonomy.ts` (arbiter + settle guard), `bash-plus.ts`,
 * `automations.ts`, and `interrupt-send.ts` decoupled while sharing one contract for:
 *   - coalesced async wakes (`autonomy:wake`) with standalone fallback when `autonomy.ts` is not loaded
 *   - active background/automation state queries (`autonomy:query-active`)
 *   - abort disarm / user re-arm (`autonomy:disarm`, `autonomy:rearm`)
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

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
	/**
	 * Set synchronously by a Wake Arbiter (e.g. `autonomy.ts`) when it accepts
	 * the signal. If still falsy after `pi.events.emit`, `emitOrDeliverWake()`
	 * delivers the wake directly via `pi.sendMessage` so producers work
	 * standalone without `autonomy.ts`.
	 */
	handled?: boolean;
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

/**
 * Emit a wake on `AUTONOMY_EVENTS.WAKE`. If `autonomy.ts` (or another arbiter)
 * handles it synchronously, it sets `signal.handled = true` and owns coalescing,
 * abort-disarm, and rate limiting. Otherwise, deliver the wake directly via
 * `pi.sendMessage` so `bash-plus.ts` and `automations.ts` work standalone.
 */
export function emitOrDeliverWake(
	pi: Pick<ExtensionAPI, "events" | "sendMessage">,
	signal: WakeSignal,
	ctx?: Pick<ExtensionContext, "isIdle">,
): boolean {
	try {
		pi.events.emit(AUTONOMY_EVENTS.WAKE, signal);
	} catch {
		return false;
	}
	if (signal.handled) return true;

	const header = `[Async event: ${signal.summary}]`;
	const content = `${header}\n\n### ${signal.summary}\n${signal.body}\n\nAct on this update if work remains, or report the final outcome concisely.`;
	const isIdle = ctx ? ctx.isIdle() : true;
	try {
		pi.sendMessage(
			{
				customType: "autonomy-wake",
				content,
				display: true,
				details: {
					count: 1,
					summaries: [signal.summary],
					sources: [{ source: signal.source, id: signal.id }],
					standalone: true,
					...(signal.meta ? { meta: signal.meta } : {}),
				},
			},
			isIdle
				? { triggerTurn: true }
				: { deliverAs: signal.urgent ? "steer" : "followUp" },
		);
		return true;
	} catch {
		return false;
	}
}
