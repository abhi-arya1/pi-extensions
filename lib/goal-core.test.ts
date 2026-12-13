import assert from "node:assert/strict";
import test from "node:test";
import {
	buildGoalContinuationPrompt,
	buildGoalSystemAddendum,
	createGoalState,
	formatGoalBadge,
	parseCompactTokenCount,
	parseGoalCommand,
	validateGoalTransition,
} from "./goal-core.ts";

test("parseGoalCommand handles subcommands and flags", () => {
	assert.deepEqual(parseGoalCommand(""), { subcommand: "status" });
	assert.deepEqual(parseGoalCommand("status"), { subcommand: "status" });
	assert.deepEqual(parseGoalCommand("pause"), { subcommand: "pause", note: undefined });
	assert.deepEqual(parseGoalCommand("resume focus on tests"), {
		subcommand: "resume",
		note: "focus on tests",
	});
	assert.deepEqual(parseGoalCommand("clear"), { subcommand: "clear", note: undefined });
	assert.deepEqual(parseGoalCommand("done all green"), {
		subcommand: "complete",
		note: "all green",
	});

	const started = parseGoalCommand(
		'--verify "npm test" --max-turns 12 --budget 500k Ship the new auth flow',
	);
	assert.equal(started.subcommand, "start");
	assert.equal(started.verifyCmd, "npm test");
	assert.equal(started.maxTurns, 12);
	assert.equal(started.tokenBudget, 500_000);
	assert.equal(started.objective, "Ship the new auth flow");
});

test("parseCompactTokenCount parses k/m suffixes", () => {
	assert.equal(parseCompactTokenCount("500k"), 500_000);
	assert.equal(parseCompactTokenCount("1.5M"), 1_500_000);
	assert.equal(parseCompactTokenCount("12000"), 12_000);
	assert.equal(parseCompactTokenCount("nope"), undefined);
});

test("validateGoalTransition enforces Codex 3-consecutive-turn blocker rule", () => {
	const g = createGoalState({ id: "g1", objective: "Fix CI" });

	// Turn 1: rejected
	const t1 = validateGoalTransition(g, "blocked", "Missing API key");
	assert.equal(t1.ok, false);
	g.consecutiveBlockerTurns = 1;
	g.lastBlocker = "Missing API key";

	// Turn 2: still rejected
	const t2 = validateGoalTransition(g, "blocked", "Missing API key");
	assert.equal(t2.ok, false);
	g.consecutiveBlockerTurns = 2;

	// Different blocker resets count to 1 -> rejected
	const diff = validateGoalTransition(g, "blocked", "Different error");
	assert.equal(diff.ok, false);

	// Turn 3 on same blocker -> allowed
	const t3 = validateGoalTransition(g, "blocked", "missing api key");
	assert.equal(t3.ok, true);

	// Complete is allowed when active
	assert.deepEqual(validateGoalTransition(g, "complete"), { ok: true });
});

test("system addendum and continuation prompt include untrusted_objective, statusbar, ask_questions, and Hark guidance", () => {
	const g = createGoalState({
		id: "g2",
		objective: "Migrate all routes to v2",
		verifyCmd: "pnpm test",
		maxTurns: 10,
		tokenBudget: 200_000,
		nowMs: 1_000,
	});
	g.turnsUsed = 2;
	g.tokensUsed = 50_000;

	const addendum = buildGoalSystemAddendum(g, 61_000);
	assert.match(addendum, /<untrusted_objective>\nMigrate all routes to v2\n<\/untrusted_objective>/);
	assert.match(addendum, /ask_questions/);
	assert.match(addendum, /statusbar/);
	assert.match(addendum, /Hark/);
	assert.match(addendum, /pnpm test/);

	const cont = buildGoalContinuationPrompt(g, 61_000);
	assert.match(cont, /turn 3\/10/);
	assert.match(cont, /pnpm test/);
	assert.match(cont, /statusbar/);

	const badge = formatGoalBadge(g, 20);
	assert.match(badge, /^goal\(active·2\/10\): /);
});
