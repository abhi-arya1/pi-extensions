import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EventEmitter } from "node:events";
import {
	AUTONOMY_EVENTS,
	emitOrDeliverWake,
	type WakeSignal,
} from "./autonomy-signals.ts";

function makeFakePi() {
	const emitter = new EventEmitter();
	const sent: Array<{ message: unknown; options: unknown }> = [];
	const pi = {
		events: {
			emit(channel: string, data: unknown) {
				emitter.emit(channel, data);
			},
			on(channel: string, handler: (data: unknown) => void) {
				emitter.on(channel, handler);
				return () => emitter.off(channel, handler);
			},
		},
		sendMessage(message: unknown, options: unknown) {
			sent.push({ message, options });
		},
	};
	return { pi, sent };
}

describe("emitOrDeliverWake", () => {
	it("delivers directly via pi.sendMessage when no arbiter handles the wake", () => {
		const { pi, sent } = makeFakePi();
		const sig: WakeSignal = {
			source: "cmd",
			id: "cmd-1",
			summary: "cmd-1 exited (code 0, 2s)",
			body: "Command: echo ok",
		};
		const ok = emitOrDeliverWake(pi as any, sig, { isIdle: () => true });
		assert.equal(ok, true);
		assert.equal(sent.length, 1);
		assert.deepEqual(sent[0].options, { triggerTurn: true });
		assert.equal((sent[0].message as any).customType, "autonomy-wake");
		assert.equal((sent[0].message as any).details.standalone, true);
	});

	it("uses followUp or steer when busy in standalone mode", () => {
		const { pi, sent } = makeFakePi();
		emitOrDeliverWake(
			pi as any,
			{ source: "cmd", id: "cmd-2", summary: "done", body: "ok" },
			{ isIdle: () => false },
		);
		emitOrDeliverWake(
			pi as any,
			{ source: "automation", id: "auto-1", summary: "alert", body: "urgent", urgent: true },
			{ isIdle: () => false },
		);
		assert.deepEqual(sent[0].options, { deliverAs: "followUp" });
		assert.deepEqual(sent[1].options, { deliverAs: "steer" });
	});

	it("defers to autonomy arbiter without double-sending when arbiter marks handled=true", () => {
		const { pi, sent } = makeFakePi();
		let arbiterSaw = 0;
		pi.events.on(AUTONOMY_EVENTS.WAKE, (payload: unknown) => {
			(payload as WakeSignal).handled = true;
			arbiterSaw += 1;
		});
		const ok = emitOrDeliverWake(
			pi as any,
			{ source: "cmd", id: "cmd-3", summary: "done", body: "ok" },
			{ isIdle: () => true },
		);
		assert.equal(ok, true);
		assert.equal(arbiterSaw, 1);
		assert.equal(sent.length, 0);
	});
});
