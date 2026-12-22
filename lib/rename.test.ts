import assert from "node:assert/strict";
import { test } from "node:test";
import renameCommandExtension from "../extensions/rename.ts";

function setup(initialName?: string) {
	let sessionName = initialName;
	const notifications: Array<{ message: string; level: string }> = [];
	let handler!: (args: string, ctx: any) => Promise<void>;

	const ctx = {
		hasUI: true,
		ui: {
			notify(message: string, level = "info") {
				notifications.push({ message, level });
			},
		},
	};

	renameCommandExtension({
		getSessionName: () => sessionName,
		setSessionName(name: string) {
			sessionName = name.replace(/[\r\n]+/g, " ").trim() || undefined;
		},
		registerCommand(name: string, spec: { handler: typeof handler }) {
			assert.equal(name, "rename");
			handler = spec.handler;
		},
	} as any);

	return {
		notifications,
		getName: () => sessionName,
		run: (args = "") => handler(args, ctx),
	};
}

test("/rename with no args shows usage when session is unnamed", async () => {
	const { run, notifications, getName } = setup();
	await run("");
	assert.equal(getName(), undefined);
	assert.deepEqual(notifications, [{ message: "Usage: /rename <name>", level: "warning" }]);
});

test("/rename with no args prints current session name when set", async () => {
	const { run, notifications, getName } = setup("my-session");
	await run("   ");
	assert.equal(getName(), "my-session");
	assert.deepEqual(notifications, [{ message: "Session name: my-session", level: "info" }]);
});

test("/rename <name> sets session name and notifies", async () => {
	const { run, notifications, getName } = setup();
	await run("  fix auth bug  ");
	assert.equal(getName(), "fix auth bug");
	assert.deepEqual(notifications, [{ message: "Session name set: fix auth bug", level: "info" }]);
});

test("/rename warns when session name is normalized (e.g. newlines)", async () => {
	const { run, notifications, getName } = setup();
	await run("line1\nline2");
	assert.equal(getName(), "line1 line2");
	assert.deepEqual(notifications, [
		{
			message: 'Session name was normalized from "line1\\nline2" to "line1 line2"',
			level: "warning",
		},
		{ message: "Session name set: line1 line2", level: "info" },
	]);
});
