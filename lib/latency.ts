import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getKeybindings, type Component } from "@earendil-works/pi-tui";

type Trace = {
	start: number;
	origin: string;
	queued?: boolean;
	dequeued?: number;
	ready?: number;
	headers?: number;
	event?: number;
	codex?: boolean;
	created?: number;
	requested?: string;
	reported?: string;
	stream?: number;
	delta?: number;
	kind?: string;
	render?: number;
	visible?: string;
};

function tier(body: unknown) {
	if (
		body &&
		typeof body === "object" &&
		"service_tier" in body &&
		typeof body.service_tier === "string" &&
		/^[a-z_-]{1,24}$/.test(body.service_tier)
	) {
		return body.service_tier;
	}
}

function report(t: Trace) {
	const lines = ["Since " + t.origin];
	function duration(ms: number) {
		return ms < 1000 ? Math.round(ms) + " ms" : (ms / 1000).toFixed(2) + " s";
	}
	function row(at: number | undefined, label: string) {
		if (at === undefined) return;
		lines.push(duration(at - t.start).padStart(8) + "  " + label);
	}
	row(t.dequeued, "Queue wait ended");
	const prep =
		t.ready !== undefined && t.dequeued !== undefined ? " · " + duration(t.ready - t.dequeued) + " prep" : "";
	row(t.ready, "Request prepared" + prep);
	row(t.headers, "Response headers");
	if (t.event !== undefined) {
		// Pi 1.10's Codex adapter only calls onResponse on the HTTP path.
		const transport = t.codex ? (t.headers === undefined ? " · WebSocket" : " · HTTP/SSE") : "";
		row(t.event, "First provider event" + transport);
	} else row(t.stream, "Assistant stream started");
	row(t.created, "Response created");
	row(t.delta, "First delta · " + t.kind);
	row(t.render, t.visible + " rendered");
	if (t.requested || t.reported) {
		lines.push("Tier · requested " + (t.requested ?? "unspecified") + " · reported " + (t.reported ?? "unknown"));
	}
	return lines.length > 1 ? lines.join("\n") : "No timing events yet.";
}

// Only the first model call after a user message. No payloads, prompt text or history.
export function registerLatency(pi: ExtensionAPI, now = () => performance.now()) {
	let enter: number | undefined;
	let immediate: Trace | undefined;
	const queues: Record<"steer" | "followUp", Trace[]> = { steer: [], followUp: [] };
	let last: Trace | undefined;
	let active: Trace | undefined;
	let hasText = false;
	const tools = new Set<string>();

	pi.registerCommand("latency", {
		description: "Show timings for the latest prompt’s first reply",
		async handler(_args, ctx) {
			ctx.ui.notify(last ? report(last) : "Send a prompt first, then run /latency.");
		},
	});
	pi.on("session_start", (_, ctx) => {
		enter = immediate = last = active = undefined;
		queues.steer.length = queues.followUp.length = 0;
		tools.clear();
		hasText = false;
		if (ctx.hasUI) {
			ctx.ui.onTerminalInput?.((data) => {
				enter = getKeybindings().matches(data, "tui.input.submit") ? now() : undefined;
				return undefined;
			});
		}
	});
	pi.on("input", ({ source, streamingBehavior }, ctx) => {
		const key = source === "interactive" ? enter : undefined;
		enter = undefined;
		const trace = { start: key ?? now(), origin: key === undefined ? "input" : "Enter", queued: !!streamingBehavior };
		// Pi emits input before enqueueing, including after the user retrieved the queue to edit.
		if (ctx.hasPendingMessages?.() === false) queues.steer.length = queues.followUp.length = 0;
		if (streamingBehavior) queues[streamingBehavior].push(trace);
		else immediate = trace;
	});
	pi.on("message_start", ({ message }) => {
		if (message.role === "user") {
			// Pi drains steering before follow-ups. Consume the whole batch, but time its first input.
			const next = immediate ?? queues.steer.shift() ?? queues.followUp.shift();
			immediate = undefined;
			if (active && active.ready === undefined) return;
			last = active = next ?? { start: now(), origin: "user message" };
			if (active.queued) active.dequeued = now();
			tools.clear();
			hasText = false;
		} else if (message.role === "assistant" && active && message.stopReason !== "error" && message.stopReason !== "aborted") {
			active.stream ??= now();
		}
	});
	pi.events.on("pi-extensions:fast-request", (value) => {
		if (active && value === "priority") active.requested = value;
	});
	// Pi's payload hook precedes serialization and transport, not a socket-write timestamp.
	pi.on("before_provider_request", ({ payload }) => {
		if (!active || active.ready !== undefined) return;
		active.ready = now();
		active.requested = tier(payload) ?? active.requested;
	});
	pi.on("after_provider_response", () => {
		if (active) active.headers ??= now();
	});
	pi.on("provider_stream_event", ({ data, provider, api }) => {
		if (!active) return;
		const first = active.event === undefined;
		if (first) active.codex = provider === "openai-codex" && api === "openai-codex-responses";
		active.event ??= now();
		if (!data || typeof data !== "object" || !("type" in data)) return;
		// Codex may send rate limits before response.created. Its initial tier can be "auto".
		if (data.type === "response.created" && !first && active.created === undefined) active.created = now();
		if ((data.type === "response.completed" || data.type === "response.done") && "response" in data) {
			active.reported = tier(data.response);
		}
	});
	pi.on("message_update", ({ assistantMessageEvent: e }) => {
		if (!active || active.render !== undefined) return;
		if (e.type === "toolcall_start") {
			const block = e.partial.content[e.contentIndex];
			if (block?.type === "toolCall") tools.add(block.id);
		}
		if (e.type !== "text_delta" && e.type !== "thinking_delta" && e.type !== "toolcall_delta") return;
		if (e.type === "text_delta" && e.delta.trim()) hasText = true;
		if (e.delta && active.delta === undefined) {
			active.delta = now();
			active.kind = e.type === "toolcall_delta" ? "tool" : e.type === "text_delta" ? "text" : "thinking";
		}
	});
	pi.on("message_end", ({ message }) => {
		if (!active || message.role !== "assistant") return;
		// Short replies may finish before the TUI draws its first frame.
		if (active.render === undefined) {
			for (const block of message.content) {
				if (block.type === "text" && block.text.trim()) hasText = true;
				if (block.type === "toolCall") tools.add(block.id);
			}
		}
		active = undefined;
	});
	pi.on("agent_end", () => {
		active = undefined;
	});

	function rendered(label: string) {
		if (!last || last.render !== undefined) return;
		last.render = now();
		last.visible = label;
		hasText = false;
		tools.clear();
	}
	return {
		text() {
			if (hasText) rendered("Text");
		},
		activity(id: string, component: Component): Component {
			if (!tools.has(id)) return component;
			return {
				invalidate: () => component.invalidate(),
				render(width) {
					const lines = component.render(width);
					if (lines.length && tools.has(id)) rendered("Activity");
					return lines;
				},
			};
		},
	};
}
