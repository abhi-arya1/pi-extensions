import assert from "node:assert";
import { describe, it } from "node:test";
import {
	applyToolMountMutation,
	computeSlimToolSet,
	condenseCodemodeSection,
	formatBundleInventory,
	resolveToolsToMount,
	searchSkills,
} from "./tool-mount-core.ts";

const ALL_TOOLS = [
	"read",
	"edit",
	"write",
	"bash",
	"codemode",
	"zoom",
	"search",
	"date",
	"session_state",
	"mount_tools",
	"probe",
	"statusbar",
	"goal",
	"cmd",
	"web_search",
	"fetch_content",
	"get_search_content",
	"source_check",
	"spawn",
	"tell",
	"models",
	"automation",
	"secret",
	"tla_check",
	"tla_conform",
	"ask_questions",
	"sudo_exec",
	"pi_reload",
];

describe("tool-mount-core", () => {
	it("computes slim default toolset from registered tools", () => {
		const slim = computeSlimToolSet(ALL_TOOLS);
		assert.ok(slim.includes("bash"));
		assert.ok(slim.includes("mount_tools"));
		assert.ok(slim.includes("statusbar"));
		assert.ok(slim.includes("goal"));
		assert.ok(!slim.includes("tla_check"));
		assert.ok(!slim.includes("web_search"));
		assert.ok(!slim.includes("cmd"));
		assert.ok(slim.includes("probe"));
		assert.strictEqual(slim.length, 13);
	});

	it("mounts and unmounts bundles and individual tools while protecting mount_tools", () => {
		const slim = computeSlimToolSet(ALL_TOOLS);
		const m1 = applyToolMountMutation(slim, ALL_TOOLS, { mount: ["tla", "web_search", "nonexistent"] });
		assert.deepStrictEqual(m1.added, ["web_search", "tla_check", "tla_conform"]);
		assert.deepStrictEqual(m1.unknown, ["nonexistent"]);

		const m2 = applyToolMountMutation(m1.nextActive, ALL_TOOLS, { unmount: ["tla", "mount_tools"] });
		assert.ok(!m2.nextActive.includes("tla_check"));
		assert.ok(m2.nextActive.includes("mount_tools"));

		const m3 = applyToolMountMutation(m2.nextActive, ALL_TOOLS, { reset: true });
		assert.deepStrictEqual(m3.nextActive, slim);
	});

	it("resolves wildcards, bundles, and 'all'", () => {
		const res = resolveToolsToMount(["tla_*", "bg", "automations", "secrets"], ALL_TOOLS);
		assert.deepStrictEqual(res.matched, ["tla_check", "tla_conform", "cmd", "automation", "secret"]);
		const all = resolveToolsToMount(["all"], ALL_TOOLS);
		assert.strictEqual(all.matched.length, ALL_TOOLS.length);
	});

	it("formats bundle inventory and searches skills by relevance", () => {
		const slim = computeSlimToolSet(ALL_TOOLS);
		const inv = formatBundleInventory(slim, ALL_TOOLS);
		assert.match(inv, /Active \(13\/28\)/);
		assert.match(inv, /- tla \[unmounted\]: tla_check, tla_conform/);

		const skills = [
			{ name: "formal-verification", description: "Model-check TLA+ specs with everystate", filePath: "/a" },
			{ name: "notify-abhi", description: "Send Hark push notification", filePath: "/b" },
			{ name: "code-audit", description: "Verification and independent audit", filePath: "/c" },
		];
		const hits = searchSkills(skills, "tla everystate");
		assert.strictEqual(hits.length, 1);
		assert.strictEqual(hits[0].name, "formal-verification");
	});

	it("condenses verbose built-in codemode tool declarations", () => {
		const sample = [
			"### `read`",
			"Read a file.",
			"codemode tool declaration:",
			"```ts",
			"declare function read(args: { path: string }): Promise<string>;",
			"```",
			"",
			"### `bash`",
			"Run bash.",
			"codemode tool declaration:",
			"```ts",
			"declare function bash(args: { command: string }): Promise<string>;",
			"```",
		].join("\n");
		const out = condenseCodemodeSection(sample);
		assert.match(out, /^tools\.read\(\{path, offset\?, limit\?\}\)/m);
		assert.match(out, /^tools\.bash\(\{command, timeout\?, background\?, wakeOnExit\?\}\)/m);
		assert.ok(!out.includes("declare function read"));
	});
});
