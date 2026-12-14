import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CallGroups, changeFor } from "./polish-core.ts";
import { localPath } from "./write-preview.ts";

describe("polish.ts CallGroups", () => {
	it("groups uninterrupted identical tool calls and leaves non-adjacent ones separate", () => {
		const groups = new CallGroups();
		groups.index([
			{ type: "toolCall", id: "c1" },
			{ type: "toolCall", id: "c2" },
			{ type: "toolCall", id: "c3" },
			{ type: "toolCall", id: "c4" },
		]);
		groups.set("c1", { key: "read", summary: "a.ts", count: 1 });
		groups.set("c2", { key: "read", summary: "b.ts", count: 1 });
		groups.set("c3", { key: "bash", summary: "ls", count: 1 });
		groups.set("c4", { key: "read", summary: "c.ts", count: 1 });

		assert.equal(groups.run("c1")?.length, 2);
		assert.deepEqual(groups.run("c2"), []);
		assert.equal(groups.run("c3")?.length, 1);
		assert.equal(groups.run("c4")?.length, 1);
	});

	it("breaks runs across boundaries", () => {
		const groups = new CallGroups();
		groups.index([{ type: "toolCall", id: "a" }]);
		groups.boundary();
		groups.index([{ type: "toolCall", id: "b" }]);
		groups.set("a", { key: "read", summary: "x.ts", count: 1 });
		groups.set("b", { key: "read", summary: "y.ts", count: 1 });
		assert.equal(groups.run("a")?.length, 1);
		assert.equal(groups.run("b")?.length, 1);
	});
});

describe("polish.ts changeFor", () => {
	it("extracts +/- lines from edit edits[]", () => {
		const ch = changeFor("edit", { edits: [{ oldText: "foo", newText: "bar\nbaz" }] });
		assert.ok(ch);
		assert.deepEqual(ch.lines, ["- foo", "+ bar", "+ baz"]);
	});

	it("prefers details.diff when available", () => {
		const ch = changeFor("write", { content: "hello" }, { diff: "- old\n+ hello" });
		assert.ok(ch);
		assert.deepEqual(ch.lines, ["- old", "+ hello"]);
		assert.equal(ch.label, undefined);
	});
});

describe("write-preview.ts localPath", () => {
	it("accepts clean relative paths and rejects traversal/.git/~", () => {
		assert.equal(localPath("/repo", "src/app.ts"), "src/app.ts");
		assert.throws(() => localPath("/repo", "../escape.ts"));
		assert.throws(() => localPath("/repo", ".git/config"));
		assert.throws(() => localPath("/repo", "~/secret"));
	});
});
