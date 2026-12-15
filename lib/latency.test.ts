import assert from "node:assert/strict";
import { test } from "node:test";
import { registerLatency } from "./latency.ts";

function fixture() {
	const hooks = new Map<string, Function>();
	let command!: Function;
	let key!: Function;
	let ms = 0;
	let report = "";
	let queued = 0;
	const ctx = { hasUI: true, hasPendingMessages: () => queued > 0, ui: {
		onTerminalInput(fn: Function) { key = fn; },
		notify(s: string) { report = s; },
	} };
	const ui = registerLatency({
		events: { on(name: string, fn: Function) { hooks.set(name, fn); } },
		on(name: string, fn: Function) { hooks.set(name, fn); },
		registerCommand(name: string, spec: { handler: Function }) {
			assert.equal(name, "latency");
			command = spec.handler;
		},
	} as any, () => ms);
	function emit(at: number, name: string, event = {}) {
		ms = at;
		assert.equal(hooks.get(name)!(event, ctx), undefined);
	}
	function input(at: number, streamingBehavior?: "steer" | "followUp") {
		ms = at;
		assert.equal(key("\r"), undefined);
		emit(at + 2, "input", { source: "interactive", streamingBehavior });
		if (streamingBehavior) queued++;
	}
	function deliver(at: number) {
		if (queued) queued--;
		emit(at, "message_start", { message: { role: "user" } });
	}
	function submit(at: number, steer = false) {
		input(at, steer ? "steer" : undefined);
		deliver(at + (steer ? 500 : 4));
	}
	emit(0, "session_start");
	return {
		emit, input, deliver, submit, ui, discardQueue() { queued = 0; }, time(at: number) { ms = at; },
		async show() { await command("", ctx); return report; },
	};
}

test("Codex rate limits, response creation, hidden deltas and text render are distinct", async () => {
	const f = fixture();
	assert.match(await f.show(), /Send a prompt/);
	f.submit(100);
	f.emit(117, "before_provider_request", { payload: { service_tier: "priority", input: "private" } });
	f.emit(600, "provider_stream_event", { data: { type: "codex.rate_limits" } });
	f.emit(640, "message_start", { message: { role: "assistant" } });
	f.emit(800, "provider_stream_event", { data: { type: "response.created", response: { service_tier: "auto" } } });
	f.emit(900, "message_update", { assistantMessageEvent: { type: "thinking_delta", delta: "private" } });
	f.ui.text();
	assert.doesNotMatch(await f.show(), /rendered|private|auto/);
	f.emit(2000, "message_update", { assistantMessageEvent: { type: "text_delta", delta: "Hello" } });
	f.emit(2020, "provider_stream_event", { data: { type: "response.completed", response: { service_tier: "default" } } });
	f.emit(2021, "message_end", { message: { role: "assistant", content: [{ type: "text", text: "Hello" }] } });
	f.emit(2022, "agent_end");
	f.time(2030);
	f.ui.text();
	f.time(2500);
	f.ui.text();
	assert.deepEqual((await f.show()).split("\n").map(s => s.trim()), [
		"Since Enter", "17 ms  Request prepared", "500 ms  First provider event",
		"700 ms  Response created", "800 ms  First delta · thinking", "1.93 s  Text rendered",
		"Tier · requested priority · reported default",
	]);
	f.emit(3000, "session_start");
	assert.match(await f.show(), /Send a prompt/);
});

test("only Codex stream events identify WebSocket versus HTTP", async () => {
	const f = fixture();
	const codex = { provider: "openai-codex", api: "openai-codex-responses" };
	f.submit(0);
	f.emit(10, "before_provider_request", { payload: {} });
	f.emit(20, "provider_stream_event", codex);
	assert.match(await f.show(), /First provider event · WebSocket/);
	f.emit(25, "agent_end");
	f.submit(30);
	f.emit(40, "before_provider_request", { payload: {} });
	f.emit(45, "after_provider_response");
	f.emit(50, "provider_stream_event", codex);
	assert.match(await f.show(), /First provider event · HTTP\/SSE/);
});

test("only the first nonempty live activity frame counts, not history or follow-up calls", async () => {
	const f = fixture();
	f.submit(0);
	f.emit(25, "before_provider_request", { payload: {} });
	f.emit(70, "after_provider_response");
	f.emit(80, "message_start", { message: { role: "assistant" } });
	const content = [{ type: "toolCall", id: "live" }];
	f.emit(100, "message_update", { assistantMessageEvent: { type: "toolcall_start", partial: { content }, contentIndex: 0 } });
	f.emit(110, "message_update", { assistantMessageEvent: { type: "toolcall_delta", delta: "//" } });
	const row = { invalidate() {}, render() { return ["Label"]; } };
	f.ui.activity("old", row).render(80);
	f.ui.activity("live", { ...row, render: () => [] }).render(80);
	assert.doesNotMatch(await f.show(), /rendered/);
	const live = f.ui.activity("live", row);
	f.time(350);
	assert.deepEqual(live.render(80), ["Label"]);
	f.emit(400, "message_end", { message: { role: "assistant", content } });
	const first = await f.show();
	assert.match(first, /70 ms  Response headers/);
	assert.match(first, /80 ms  Assistant stream started/);
	assert.match(first, /110 ms  First delta · tool/);
	assert.match(first, /350 ms  Activity rendered/);
	f.emit(500, "before_provider_request", { payload: { service_tier: "priority" } });
	f.emit(600, "provider_stream_event");
	assert.equal(await f.show(), first);
	f.submit(650, true);
	f.emit(1151, "message_start", { message: { role: "user" } });
	f.emit(1160, "before_provider_request", { payload: {} });
	live.render(80);
	assert.match(await f.show(), /Since Enter\n +500 ms  Queue wait ended\n +510 ms  Request prepared · 10 ms prep$/);
});

test("one-at-a-time follow-ups keep their individual wait and prep times", async () => {
	const f = fixture();
	f.input(100, "followUp");
	f.input(800, "followUp");
	f.deliver(1000);
	f.emit(1010, "before_provider_request", { payload: {} });
	assert.match(await f.show(), /900 ms  Queue wait ended\n +910 ms  Request prepared · 10 ms prep/);
	f.emit(1100, "message_end", { message: { role: "assistant", content: [] } });
	f.deliver(1200);
	f.emit(1220, "before_provider_request", { payload: {} });
	assert.match(await f.show(), /400 ms  Queue wait ended\n +420 ms  Request prepared · 20 ms prep/);
});

test("batched steering uses the first wait and consumes both inputs before a follow-up", async () => {
	const f = fixture();
	f.input(100, "followUp");
	f.input(200, "steer");
	f.input(300, "steer");
	f.deliver(500);
	f.deliver(501);
	f.emit(510, "before_provider_request", { payload: {} });
	assert.match(await f.show(), /300 ms  Queue wait ended\n +310 ms  Request prepared · 10 ms prep/);
	f.emit(600, "message_end", { message: { role: "assistant", content: [] } });
	f.deliver(700);
	assert.match(await f.show(), /600 ms  Queue wait ended/);
});

test("discarded queued inputs and previous sessions do not supply stale waits", async () => {
	const f = fixture();
	f.input(100, "steer");
	f.discardQueue();
	f.input(200, "followUp");
	f.deliver(500);
	assert.match(await f.show(), /300 ms  Queue wait ended/);
	f.input(600, "followUp");
	f.emit(700, "session_start");
	f.deliver(800);
	f.emit(810, "before_provider_request", { payload: {} });
	assert.match(await f.show(), /^Since user message\n +10 ms  Request prepared$/);
});

test("Fast reports priority in either extension order, only on the current request", async () => {
	const f = fixture();
	f.submit(0);
	f.emit(10, "before_provider_request", { payload: {} });
	f.emit(11, "pi-extensions:fast-request", "priority");
	assert.match(await f.show(), /requested priority/);
	f.emit(20, "agent_end");
	f.submit(30);
	f.emit(40, "pi-extensions:fast-request", "priority");
	f.emit(41, "before_provider_request", { payload: { service_tier: "priority" } });
	assert.match(await f.show(), /requested priority/);
	f.emit(50, "agent_end");
	f.submit(60);
	f.emit(70, "before_provider_request", { payload: {} });
	f.emit(80, "agent_end");
	f.emit(90, "pi-extensions:fast-request", "priority");
	assert.doesNotMatch(await f.show(), /Tier/);
});

test("providers without raw events and failed calls do not fabricate response metadata", async () => {
	const f = fixture();
	f.emit(50, "input", { source: "rpc" });
	f.emit(60, "message_start", { message: { role: "user" } });
	f.emit(70, "before_provider_request", { payload: { service_tier: "invalid\nvalue" } });
	f.emit(110, "message_start", { message: { role: "assistant", stopReason: "error" } });
	f.emit(120, "message_end", { message: { role: "assistant", content: [] } });
	assert.match(await f.show(), /^Since input\n +20 ms  Request prepared$/);
});
