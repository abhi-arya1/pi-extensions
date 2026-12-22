import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildAsidePiArgs,
  buildAsideRexArgs,
  formatLiveMainSnapshot,
  parseAsideCommand,
} from "./aside-core.ts";

test("parseAsideCommand defaults to focused right split with prompt", () => {
  assert.deepEqual(parseAsideCommand("what does auth.ts do?"), {
    prompt: "what does auth.ts do?",
    placement: "split",
    direction: "right",
    focus: true,
  });
  assert.deepEqual(parseAsideCommand(""), {
    prompt: "",
    placement: "split",
    direction: "right",
    focus: true,
  });
});

test("parseAsideCommand parses placement, ratio, model, thinking, name, focus, and -- separator", () => {
  assert.deepEqual(
    parseAsideCommand(
      "--split=below --ratio=40 --model=anthropic/claude-sonnet-4-5 --thinking=medium --name=quick_check --no-focus -- --flag-like prompt",
    ),
    {
      prompt: "--flag-like prompt",
      placement: "split",
      direction: "below",
      ratio: 40,
      model: "anthropic/claude-sonnet-4-5",
      thinking: "medium",
      label: "quick check",
      focus: false,
    },
  );
  assert.deepEqual(parseAsideCommand("--tab check logs"), {
    prompt: "check logs",
    placement: "tab",
    direction: "right",
    focus: true,
  });
});

test("parseAsideCommand rejects conflicting or invalid flags", () => {
  assert.throws(() => parseAsideCommand("--tab --split=right hi"));
  assert.throws(() => parseAsideCommand("--split=diagonal hi"));
  assert.throws(() => parseAsideCommand("--ratio=95 hi"));
  assert.throws(() => parseAsideCommand("--thinking=galaxy hi"));
  assert.throws(() => parseAsideCommand("--bogus hi"));
});

test("buildAsidePiArgs passes optchat join, model, thinking, and prompt", () => {
  const args = buildAsidePiArgs({
    profile: "s-abc123",
    model: "devin/gemini-4-neon",
    thinking: "high",
    label: "aside",
    prompt: "explain this",
    liveContextFile: "/tmp/live.json",
  });
  assert.deepEqual(args, [
    "/usr/bin/env",
    "PI_ASIDE=1",
    "PI_ASIDE_PROFILE=s-abc123",
    "PI_ASIDE_LIVE_FILE=/tmp/live.json",
    "pi",
    "--optchat-profile",
    "s-abc123",
    "--optchat-connect",
    "join",
    "--name",
    "aside",
    "--model",
    "devin/gemini-4-neon",
    "--thinking",
    "high",
    "--",
    "explain this",
  ]);
});

test("buildAsideRexArgs builds split and tab invocations cleanly", () => {
  const defaultSplitArgs = buildAsideRexArgs({
    profile: "s-abc123",
    cwd: "/home/abhia/project",
    sessionId: "session:sess-1",
    parentBlockId: "block:blk-1",
    model: "devin/gemini-4-neon",
    thinking: "high",
    placement: "split",
    direction: "right",
    label: "aside",
    focus: true,
  });
  assert.deepEqual(defaultSplitArgs.slice(0, 14), [
    "run",
    "-s",
    "sess-1",
    "-b",
    "blk-1",
    "--split",
    "right",
    "--ratio",
    "25",
    "--label",
    "aside",
    "--json",
    "--shell=none",
    "-c",
  ]);

  const customRatioArgs = buildAsideRexArgs({
    profile: "s-abc123",
    cwd: "/home/abhia/project",
    sessionId: "session:sess-1",
    parentBlockId: "block:blk-1",
    placement: "split",
    direction: "below",
    ratio: 45,
    label: "aside",
    focus: true,
  });
  assert.deepEqual(customRatioArgs.slice(5, 9), ["--split", "below", "--ratio", "45"]);

  const tabArgs = buildAsideRexArgs({
    profile: "s-abc123",
    cwd: "/home/abhia/project",
    sessionId: "session:sess-1",
    parentBlockId: "block:blk-1",
    placement: "tab",
    direction: "right",
    label: "aside 2",
    focus: false,
  });
  assert.deepEqual(tabArgs.slice(0, 9), [
    "window",
    "new",
    "aside 2",
    "-s",
    "sess-1",
    "--focus=false",
    "--json",
    "--shell=none",
    "-c",
  ]);
});

test("formatLiveMainSnapshot formats streaming status and recent tools", () => {
  const out = formatLiveMainSnapshot({
    profile: "s-abc",
    updatedAt: Date.now() - 5000,
    streaming: true,
    model: "devin/gemini-4-neon",
    thinking: "high",
    currentPrompt: "refactor database pooling",
    recentTools: [
      { name: "read", status: "done", summary: "src/db.ts" },
      { name: "bash", status: "running", summary: "npm test" },
    ],
    lastAssistantExcerpt: "Checking connection pool metrics...",
  });
  assert.match(out, /currently streaming\/working/);
  assert.match(out, /devin\/gemini-4-neon · high/);
  assert.match(out, /refactor database pooling/);
  assert.match(out, /- read \[done\]: src\/db\.ts/);
  assert.match(out, /- bash \[running\]: npm test/);
  assert.match(out, /Checking connection pool metrics/);
});
