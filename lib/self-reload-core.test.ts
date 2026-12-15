import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	RESUME_ENTRY_TYPE,
	createResumeScheduler,
	findPendingResume,
	formatResumeMessage,
	type PendingResume,
} from "./self-reload-core.ts";

describe("self-reload-core", () => {
	test("findPendingResume returns latest unconsumed fresh marker and ignores consumed/stale ones", () => {
		const now = 1_000_000;
		assert.deepEqual(
			findPendingResume(
				[
					{
						type: "custom",
						customType: RESUME_ENTRY_TYPE,
						data: { reason: "r1", followUp: "go", requestedAt: now - 5_000, consumed: false },
					},
				],
				now,
			),
			{ reason: "r1", followUp: "go" },
		);

		// Consumed later
		assert.equal(
			findPendingResume(
				[
					{
						type: "custom",
						customType: RESUME_ENTRY_TYPE,
						data: { reason: "r1", followUp: "go", requestedAt: now - 5_000, consumed: false },
					},
					{
						type: "custom",
						customType: RESUME_ENTRY_TYPE,
						data: { consumed: true, consumedAt: now - 1_000 },
					},
				],
				now,
			),
			null,
		);

		// Stale (>120s)
		assert.equal(
			findPendingResume(
				[
					{
						type: "custom",
						customType: RESUME_ENTRY_TYPE,
						data: { reason: "r1", followUp: "go", requestedAt: now - 121_000, consumed: false },
					},
				],
				now,
			),
			null,
		);
	});

	test("scheduler waits for resources_discover('reload') instead of firing during slow session_start", async () => {
		const sent: PendingResume[] = [];
		const scheduler = createResumeScheduler({
			isIdle: () => true,
			send: (r) => sent.push(r),
			postDiscoverDelayMs: 20,
			fallbackDelayMs: 5_000,
		});

		scheduler.arm({ reason: "reload cua.ts", followUp: "run benchmark" });

		// Simulate slow downstream session_start hooks (pi-better-devin-auth + pi-optchat openProfile)
		await new Promise((r) => setTimeout(r, 120));
		assert.equal(sent.length, 0);

		// Startup reason must be ignored
		scheduler.onResourcesDiscover("startup");
		await new Promise((r) => setTimeout(r, 40));
		assert.equal(sent.length, 0);

		// Once all session_start hooks finish, Pi emits resources_discover("reload")
		scheduler.onResourcesDiscover("reload");
		await new Promise((r) => setTimeout(r, 50));

		assert.equal(sent.length, 1);
		assert.equal(formatResumeMessage(sent[0]), "[Pi session reloaded: reload cua.ts]\n\nrun benchmark");
		scheduler.cancel();
	});

	test("scheduler waits until session is idle before sending", async () => {
		let idle = false;
		const sent: PendingResume[] = [];
		const scheduler = createResumeScheduler({
			isIdle: () => idle,
			send: (r) => sent.push(r),
			postDiscoverDelayMs: 10,
			idlePollMs: 20,
			fallbackDelayMs: 5_000,
		});

		scheduler.arm({ followUp: "resume" });
		scheduler.onResourcesDiscover("reload");
		await new Promise((r) => setTimeout(r, 50));
		assert.equal(sent.length, 0);

		idle = true;
		await new Promise((r) => setTimeout(r, 50));
		assert.equal(sent.length, 1);
		scheduler.cancel();
	});

	test("scheduler cancel() prevents both fallback and post-discover dispatch", async () => {
		const sent: PendingResume[] = [];
		const scheduler = createResumeScheduler({
			isIdle: () => true,
			send: (r) => sent.push(r),
			postDiscoverDelayMs: 10,
			fallbackDelayMs: 40,
		});

		scheduler.arm({ followUp: "never" });
		scheduler.cancel();
		scheduler.onResourcesDiscover("reload");
		await new Promise((r) => setTimeout(r, 80));
		assert.equal(sent.length, 0);
	});
});
