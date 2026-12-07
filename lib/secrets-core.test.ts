import assert from "node:assert/strict";
import test from "node:test";
import {
	DEFAULT_TTL_MS,
	REDACTED,
	SecretStore,
	extractPlaceholderNames,
	formatRemaining,
	isHostAllowed,
	maskBuffer,
	normalizeSecretName,
	parseSecretCommand,
	parseTtl,
	redactText,
	resolvePlaceholders,
} from "./secrets-core.ts";

test("normalizeSecretName uppercases valid names and rejects bad ones", () => {
	assert.equal(normalizeSecretName("stripe_key"), "STRIPE_KEY");
	assert.equal(normalizeSecretName("  AWS_SECRET_ACCESS_KEY "), "AWS_SECRET_ACCESS_KEY");
	assert.throws(() => normalizeSecretName("123BAD"));
	assert.throws(() => normalizeSecretName("bad-name"));
	assert.throws(() => normalizeSecretName(""));
});

test("parseTtl parses durations and session/never", () => {
	assert.equal(parseTtl("30s"), 30_000);
	assert.equal(parseTtl("15m"), 15 * 60_000);
	assert.equal(parseTtl("1h30m"), 90 * 60_000);
	assert.equal(parseTtl("never"), null);
	assert.equal(parseTtl("session"), null);
	assert.throws(() => parseTtl("abc"));
	assert.throws(() => parseTtl("0m"));
});

test("SecretStore stores, expires, tracks uses, and clears cleanly", () => {
	const store = new SecretStore();
	const t0 = 1_000_000;
	const meta = store.set("stripe_key", "sk_live_supersecret123", {
		ttlMs: 60_000,
		allowedHosts: ["api.stripe.com"],
		now: t0,
	});
	assert.equal(meta.name, "STRIPE_KEY");
	assert.deepEqual(meta.allowedHosts, ["api.stripe.com"]);
	assert.equal(store.get("STRIPE_KEY", t0 + 10_000)?.value, "sk_live_supersecret123");

	store.recordUse("STRIPE_KEY", t0 + 10_000);
	assert.equal(store.list(t0 + 10_000)[0].uses, 1);

	// Expired after TTL
	assert.equal(store.get("STRIPE_KEY", t0 + 60_000), null);
	assert.equal(store.size(t0 + 60_000), 0);

	// Session-lifetime secret never expires
	store.set("PERM_KEY", "val_perm_9999", { ttlMs: null, now: t0 });
	assert.equal(store.get("PERM_KEY", t0 + 999_999_999)?.value, "val_perm_9999");
	assert.equal(store.clear(), 1);
	assert.equal(store.size(), 0);
});

test("placeholders extract and resolve, failing cleanly on missing", () => {
	assert.deepEqual(
		extractPlaceholderNames([
			"https://api.example.com?k={{API_KEY}}",
			"Bearer {{TOKEN}} and {{API_KEY}}",
			undefined,
		]),
		["API_KEY", "TOKEN"],
	);

	const res = resolvePlaceholders("Bearer {{TOKEN}} / {{OTHER}}", (n) =>
		n === "TOKEN" ? "tok_12345" : n === "OTHER" ? "oth_67890" : null,
	);
	assert.equal(res.resolved, "Bearer tok_12345 / oth_67890");
	assert.deepEqual(res.used, ["OTHER", "TOKEN"]);

	assert.throws(
		() => resolvePlaceholders("Bearer {{MISSING_KEY}}", () => null),
		/Missing secret\(s\): MISSING_KEY/,
	);
});

test("isHostAllowed enforces exact and wildcard host rules", () => {
	assert.equal(isHostAllowed("api.stripe.com", undefined), true);
	assert.equal(isHostAllowed("api.stripe.com", ["api.stripe.com"]), true);
	assert.equal(isHostAllowed("evil.com", ["api.stripe.com"]), false);
	assert.equal(isHostAllowed("sub.stripe.com", ["*.stripe.com"]), true);
	assert.equal(isHostAllowed("stripe.com", ["*.stripe.com"]), false);
	assert.equal(isHostAllowed("evilstripe.com", ["*.stripe.com"]), false);
	// Full URLs pasted by users should normalize cleanly to hostname
	assert.equal(isHostAllowed("api.morphllm.com", ["https://api.morphllm.com"]), true);
	assert.equal(isHostAllowed("api.morphllm.com", ["https://api.morphllm.com/v1"]), true);
	assert.equal(isHostAllowed("evil.com", ["https://api.morphllm.com"]), false);
});

test("redactText scrubs raw, URL-encoded, base64, and base64url variants", () => {
	const secret = "sk_live+abc/123=xyz!";
	const urlEnc = encodeURIComponent(secret);
	const b64 = Buffer.from(secret, "utf8").toString("base64");
	const b64Url = b64.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

	const input = `raw=${secret} url=${urlEnc} b64=${b64} b64url=${b64Url} ok=hello`;
	const output = redactText(input, [secret]);

	assert.equal(output.includes(secret), false);
	assert.equal(output.includes(urlEnc), false);
	assert.equal(output.includes(b64), false);
	assert.equal(output.includes(b64Url), false);
	assert.equal(
		output,
		`raw=${REDACTED} url=${REDACTED} b64=${REDACTED} b64url=${REDACTED} ok=hello`,
	);
});

test("maskBuffer never returns raw characters", () => {
	assert.equal(maskBuffer(""), "");
	assert.equal(maskBuffer("hunter2"), "•••••••");
});

test("parseSecretCommand handles all subcommands and flags", () => {
	assert.deepEqual(parseSecretCommand(""), { kind: "list" });
	assert.deepEqual(parseSecretCommand("list"), { kind: "list" });
	assert.deepEqual(parseSecretCommand("clear"), { kind: "clear" });
	assert.deepEqual(parseSecretCommand("rm stripe_key"), { kind: "rm", name: "STRIPE_KEY" });
	assert.deepEqual(parseSecretCommand("stripe_key"), {
		kind: "set",
		name: "STRIPE_KEY",
		ttlMs: DEFAULT_TTL_MS,
		allowedHosts: [],
	});
	assert.deepEqual(
		parseSecretCommand("stripe_key --ttl 1h --host api.stripe.com,files.stripe.com"),
		{
			kind: "set",
			name: "STRIPE_KEY",
			ttlMs: 3_600_000,
			allowedHosts: ["api.stripe.com", "files.stripe.com"],
		},
	);
	assert.deepEqual(parseSecretCommand("TOKEN --ttl=never -h api.example.com"), {
		kind: "set",
		name: "TOKEN",
		ttlMs: null,
		allowedHosts: ["api.example.com"],
	});
	assert.deepEqual(parseSecretCommand("add"), { kind: "add" });
	assert.deepEqual(parseSecretCommand("add stripe_key"), { kind: "add", name: "STRIPE_KEY" });
	assert.deepEqual(parseSecretCommand("add stripe_key --ttl 1h"), {
		kind: "set",
		name: "STRIPE_KEY",
		ttlMs: 3_600_000,
		allowedHosts: [],
	});
	assert.throws(() => parseSecretCommand("rm"));
	assert.throws(() => parseSecretCommand("TOKEN --unknown"));
});

test("formatRemaining formats human-friendly durations", () => {
	const now = 10_000;
	assert.equal(formatRemaining(null, now), "session");
	assert.equal(formatRemaining(now - 1, now), "expired");
	assert.equal(formatRemaining(now + 45_000, now), "45s");
	assert.equal(formatRemaining(now + 125_000, now), "2m5s");
	assert.equal(formatRemaining(now + 3_600_000, now), "1h");
});
