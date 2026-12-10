import assert from "node:assert";
import { describe, it } from "node:test";
import {
	applyToolMountMutation,
	computeSlimToolSet,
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
	"cmd_zoom",
	"cmd_wait",
	"cmd_list",
	"cmd_kill",
	"web_search",
	"fetch_content",
	"get_search_content",
	"source_check",
	"spawn",
	"tell",
	"models",
	"automation_create",
	"automation_list",
	"secret_fetch",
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
		assert.ok(!slim.includes("tla_check"));
		assert.ok(!slim.includes("web_search"));
		assert.ok(slim.includes("probe"));
		assert.strictEqual(slim.length, 11);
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

	it("resolves wildcards and 'all'", () => {
		const res = resolveToolsToMount(["cmd_*"], ALL_TOOLS);
		assert.deepStrictEqual(res.matched, ["cmd_zoom", "cmd_wait", "cmd_list", "cmd_kill"]);
		const all = resolveToolsToMount(["all"], ALL_TOOLS);
		assert.strictEqual(all.matched.length, ALL_TOOLS.length);
	});

	it("formats bundle inventory and searches skills by relevance", () => {
		const slim = computeSlimToolSet(ALL_TOOLS);
		const inv = formatBundleInventory(slim, ALL_TOOLS);
		assert.match(inv, /Active \(11\/30\)/);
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
});
