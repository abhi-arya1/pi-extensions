import assert from "node:assert/strict";
import test from "node:test";
import {
	buildGoalContinuationPrompt,
	buildGoalSystemAddendum,
	createGoalState,
	evaluateGoalBudgets,
	formatGoalBadge,
	formatGoalUsageSummary,
	parseCompactTokenCount,
	parseContextPct,
	parseCostUsd,
	parseDurationMs,
	parseGoalCommand,
	parseSmartBudget,
	validateGoalTransition,
} from "./goal-core.ts";

test("parseGoalCommand handles subcommands and time/cost/context/token flags (no max-turns)", () => {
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
		'--verify "npm test" --time 30m --cost $5 --context 80% --tokens 500k Ship the new auth flow',
	);
	assert.equal(started.subcommand, "start");
	assert.equal(started.verifyCmd, "npm test");
	assert.equal(started.timeBudgetMs, 30 * 60 * 1000);
	assert.equal(started.costBudgetUsd, 5);
	assert.equal(started.contextBudgetPct, 80);
	assert.equal(started.tokenBudget, 500_000);
	assert.equal(started.objective, "Ship the new auth flow");

	// Smart --budget shorthand supports $, duration, %, and tokens
	const smartCost = parseGoalCommand("--budget $2.50 Refactor cache");
	assert.equal(smartCost.costBudgetUsd, 2.5);
	assert.equal(smartCost.objective, "Refactor cache");

	const smartTime = parseGoalCommand("--budget 1h30m Migrate DB");
	assert.equal(smartTime.timeBudgetMs, 90 * 60 * 1000);

	const smartCtx = parseGoalCommand("--budget 75% Audit logs");
	assert.equal(smartCtx.contextBudgetPct, 75);

	const smartTok = parseGoalCommand("--budget 1.5M Rebuild index");
	assert.equal(smartTok.tokenBudget, 1_500_000);
});

test("budget parsers handle durations, costs, context %, and tokens", () => {
	assert.equal(parseDurationMs("90s"), 90_000);
	assert.equal(parseDurationMs("30m"), 1_800_000);
	assert.equal(parseDurationMs("1h30m"), 5_400_000);
	assert.equal(parseDurationMs("bad"), undefined);

	assert.equal(parseCostUsd("$5"), 5);
	assert.equal(parseCostUsd("2.50usd"), 2.5);
	assert.equal(parseCostUsd("$0"), undefined);

	assert.equal(parseContextPct("80%"), 80);
	assert.equal(parseContextPct("65.5"), 65.5);
	assert.equal(parseContextPct("120%"), undefined);

	assert.equal(parseCompactTokenCount("500k"), 500_000);
	assert.equal(parseCompactTokenCount("1.5M"), 1_500_000);
	assert.equal(parseCompactTokenCount("12000"), 12_000);
	assert.equal(parseCompactTokenCount("nope"), undefined);

	assert.deepEqual(parseSmartBudget("$10"), { costBudgetUsd: 10 });
	assert.deepEqual(parseSmartBudget("45m"), { timeBudgetMs: 45 * 60 * 1000 });
	assert.deepEqual(parseSmartBudget("85%"), { contextBudgetPct: 85 });
	assert.deepEqual(parseSmartBudget("500k"), { tokenBudget: 500_000 });
});

test("evaluateGoalBudgets detects exceeded time, cost, context, and token budgets", () => {
	const g = createGoalState({
		id: "g-budget",
		objective: "Run migration",
		timeBudgetMs: 60_000,
		costBudgetUsd: 2.0,
		contextBudgetPct: 75,
		tokenBudget: 100_000,
		nowMs: 1_000,
	});
	g.costUsedUsd = 1.0;
	g.tokensUsed = 50_000;

	const under = evaluateGoalBudgets(g, { nowMs: 31_000, contextPct: 40 });
	assert.equal(under.anyExceeded, false);
	assert.equal(under.items.length, 4);

	g.costUsedUsd = 2.5;
	const over = evaluateGoalBudgets(g, { nowMs: 65_000, contextPct: 82 });
	assert.equal(over.anyExceeded, true);
	assert.ok(over.exceededReasons.some((r) => r.startsWith("time ")));
	assert.ok(over.exceededReasons.some((r) => r.startsWith("cost ")));
	assert.ok(over.exceededReasons.some((r) => r.startsWith("context ")));
});

test("validateGoalTransition enforces Codex 3-consecutive-turn blocker rule", () => {
	const g = createGoalState({ id: "g1", objective: "Fix CI" });

	const t1 = validateGoalTransition(g, "blocked", "Missing API key");
	assert.equal(t1.ok, false);
	g.consecutiveBlockerTurns = 1;
	g.lastBlocker = "Missing API key";

	const t2 = validateGoalTransition(g, "blocked", "Missing API key");
	assert.equal(t2.ok, false);
	g.consecutiveBlockerTurns = 2;

	const diff = validateGoalTransition(g, "blocked", "Different error");
	assert.equal(diff.ok, false);

	const t3 = validateGoalTransition(g, "blocked", "missing api key");
	assert.equal(t3.ok, true);

	assert.deepEqual(validateGoalTransition(g, "complete"), { ok: true });
});

test("system addendum, continuation prompt, usage summary, and badge reflect budgets & verifier", () => {
	const g = createGoalState({
		id: "g2",
		objective: "Migrate all routes to v2",
		verifyCmd: "pnpm test",
		timeBudgetMs: 30 * 60 * 1000,
		costBudgetUsd: 5,
		contextBudgetPct: 80,
		tokenBudget: 200_000,
		nowMs: 1_000,
	});
	g.costUsedUsd = 1.25;
	g.tokensUsed = 50_000;

	const metrics = { nowMs: 61_000, contextPct: 42.5 };
	const summary = formatGoalUsageSummary(g, metrics);
	assert.match(summary, /Time: 1m\/30m/);
	assert.match(summary, /Cost: \$1\.25\/\$5\.00/);
	assert.match(summary, /Context: 42\.5%\/80%/);
	assert.match(summary, /Tokens: 50\.0k\/200\.0k/);

	const addendum = buildGoalSystemAddendum(g, metrics);
	assert.match(addendum, /<untrusted_objective>\nMigrate all routes to v2\n<\/untrusted_objective>/);
	assert.match(addendum, /ask_questions/);
	assert.match(addendum, /statusbar/);
	assert.match(addendum, /Hark/);
	assert.match(addendum, /pnpm test/);
	assert.match(addendum, /verifyCmd/);

	const cont = buildGoalContinuationPrompt(g, metrics);
	assert.match(cont, /Time: 1m\/30m/);
	assert.match(cont, /pnpm test/);
	assert.match(cont, /statusbar/);

	// When budget is exceeded, continuation switches to wrap-up guidance
	const wrapCont = buildGoalContinuationPrompt(g, { nowMs: 31 * 60 * 1000 + 1_000, contextPct: 85 });
	assert.match(wrapCont, /Goal budget reached/);

	const badge = formatGoalBadge(g, 20, metrics);
	assert.match(badge, /^goal\(active·1m\/30m \$1\.25\/\$5\.00 43%\/80%ctx 50\.0k\/200\.0k\): /);
});
