import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	condenseCodemodeSection,
	searchSkills,
	type SkillIndexEntry,
} from "./session-basics-core.ts";

const SAMPLE_SKILLS: SkillIndexEntry[] = [
	{ name: "formal-verification", description: "TLA+ model checking workflow", filePath: "/skills/fv/SKILL.md" },
	{ name: "notify-abhi", description: "Push notifications via Hark", filePath: "/skills/hark/SKILL.md" },
	{ name: "tla-specs", description: "Writing TLA+ state machines", filePath: "/skills/tla/SKILL.md" },
];

describe("session-basics-core", () => {
	it("searches skills by name and description with relevance ranking", () => {
		const hits = searchSkills(SAMPLE_SKILLS, "tla");
		assert.equal(hits.length, 2);
		assert.equal(hits[0].name, "tla-specs");
		assert.equal(hits[1].name, "formal-verification");

		assert.equal(searchSkills(SAMPLE_SKILLS, "hark")[0].name, "notify-abhi");
		assert.equal(searchSkills(SAMPLE_SKILLS, "nonexistent").length, 0);
	});

	it("condenses built-in and OptChat codemode declarations into 1-line signatures", () => {
		const section = [
			"### `read`",
			"Read the contents of a file.",
			"",
			"codemode tool declaration:",
			"```ts",
			"function read(input: { path: string }): Promise<string>;",
			"```",
			"",
			"### `spawn`",
			"Spawn subagents.",
			"",
			"codemode tool declaration:",
			"```ts",
			"function spawn(input: { tasks: unknown[] }): Promise<unknown>;",
			"```",
			"",
			"### `custom_tool`",
			"Keep custom tools intact.",
			"",
			"codemode tool declaration:",
			"```ts",
			"function custom_tool(): Promise<void>;",
			"```",
		].join("\n");
		const out = condenseCodemodeSection(section);
		assert.ok(out.includes("tools.read({path, offset?, limit?})"));
		assert.ok(out.includes("tools.spawn({tasks:[{task, cwd?, model?, thinking?}]})"));
		assert.ok(out.includes("### `custom_tool`"));
	});

	it("only advertises bash background/wakeOnExit when actually declared, and reflects structured output", () => {
		const nativeBashSection = [
			"### `bash`",
			"Execute bash.",
			"",
			"codemode tool declaration:",
			"```ts",
			"function bash(args: { command: string; timeout?: number }): Promise<{ output: string; truncated: boolean; exit_code: number; wall_time_seconds: number }>;",
			"```",
		].join("\n");
		const nativeOut = condenseCodemodeSection(nativeBashSection);
		assert.ok(!nativeOut.includes("background"), "standalone session-basics must not advertise nonexistent background param");
		assert.ok(!nativeOut.includes("wakeOnExit"), "standalone session-basics must not advertise nonexistent wakeOnExit param");
		assert.ok(nativeOut.includes("exit_code"), "native bash signature must advertise structured exit_code return");

		const bashPlusSection = [
			"### `bash`",
			"Execute bash with background support.",
			"",
			"codemode tool declaration:",
			"```ts",
			"function bash(args: { command: string; timeout?: number; background?: boolean; wakeOnExit?: boolean }): Promise<{ output: string; truncated: boolean; exit_code?: number; wall_time_seconds: number; backgrounded?: boolean; job_id?: string }>;",
			"```",
		].join("\n");
		const plusOut = condenseCodemodeSection(bashPlusSection);
		assert.ok(plusOut.includes("background?"));
		assert.ok(plusOut.includes("wakeOnExit?"));
		assert.ok(plusOut.includes("exit_code?"));
		assert.ok(plusOut.includes("job_id?"));
	});
});
