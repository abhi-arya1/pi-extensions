import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EventEmitter } from "node:events";
import bashPlusExtension from "../extensions/bash-plus.ts";

describe("bash-plus structured output contract", () => {
	it("registers bash with outputSchema and returns structuredContent on exit 0, exit 7, and background=true", async () => {
		const tools = new Map<string, any>();
		const emitter = new EventEmitter();
		const sent: any[] = [];
		const fakePi: any = {
			registerTool(def: any) {
				tools.set(def.name, def);
			},
			registerCommand() {},
			registerShortcut() {},
			on() {},
			sendMessage(msg: any, opts: any) {
				sent.push({ msg, opts });
			},
			events: {
				emit: (c: string, d: unknown) => emitter.emit(c, d),
				on: (c: string, fn: (d: unknown) => void) => {
					emitter.on(c, fn);
					return () => emitter.off(c, fn);
				},
			},
		};
		bashPlusExtension(fakePi);
		const bashTool = tools.get("bash");
		assert.ok(bashTool, "bash tool registered");
		assert.ok(bashTool.outputSchema, "bash tool preserves outputSchema for codemode");

		const fakeCtx: any = {
			cwd: process.cwd(),
			hasUI: false,
			isIdle: () => true,
			sessionManager: {
				getSessionId: () => "test-sid",
				getSessionFile: () => undefined,
			},
		};

		// 1. Exit 0 returns structuredContent with exit_code: 0
		const okRes = await bashTool.execute("tc-1", { command: "echo hello" }, undefined, undefined, fakeCtx);
		assert.equal(okRes.isError, undefined);
		assert.equal(okRes.structuredContent.exit_code, 0);
		assert.equal(okRes.structuredContent.output.trim(), "hello");
		assert.equal(typeof okRes.structuredContent.wall_time_seconds, "number");

		// 2. Nonzero exit returns structuredContent with exit_code: 7 and isError: true (does NOT throw)
		const errRes = await bashTool.execute("tc-2", { command: "echo fail; exit 7" }, undefined, undefined, fakeCtx);
		assert.equal(errRes.isError, true);
		assert.equal(errRes.structuredContent.exit_code, 7);
		assert.ok(errRes.structuredContent.output.includes("fail"));

		// 3. background=true returns structuredContent with backgrounded: true, job_id, pid, log_path
		//    AND delivers a standalone wake via pi.sendMessage when autonomy.ts is not loaded
		const bgRes = await bashTool.execute(
			"tc-3",
			{ command: "echo bg-ok; exit 0", background: true, wakeOnExit: true },
			undefined,
			undefined,
			fakeCtx,
		);
		assert.equal(bgRes.structuredContent.backgrounded, true);
		assert.match(bgRes.structuredContent.job_id, /^cmd-/);
		assert.equal(typeof bgRes.structuredContent.pid, "number");
		assert.equal(bgRes.structuredContent.wake_on_exit, true);

		// Wait for background job to exit and trigger standalone wake
		const cmdTool = tools.get("cmd");
		await cmdTool.execute("tc-4", { action: "wait", id: bgRes.structuredContent.job_id }, undefined, undefined, fakeCtx);
		// Give child close event one tick
		await new Promise((r) => setTimeout(r, 50));
		assert.equal(sent.length, 1, "standalone wake should deliver via pi.sendMessage without autonomy.ts");
		assert.equal(sent[0].msg.customType, "autonomy-wake");
		assert.ok(sent[0].msg.content.includes(bgRes.structuredContent.job_id));
	});
});
