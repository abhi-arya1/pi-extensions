/**
 * Pure core helpers for the `/secret` Pi extension (`extensions/secrets.ts`).
 *
 * Kept pure (no Pi / TUI dependencies) so it can be unit-tested directly with
 * `node --test`.
 *
 * Security invariants:
 *   1. Secret values live ONLY in `SecretStore` (RAM) — never persisted, never
 *      returned by `list()`, never included in errors.
 *   2. Placeholders use `{{NAME}}` syntax and are resolved only at the moment
 *      of outbound `fetch` or child-process `spawn`.
 *   3. `redactText()` strips every stored secret (raw, URL-encoded, base64,
 *      base64url, JSON-escaped) plus any explicit extra strings from all
 *      responses, headers, stdout, stderr, and error messages.
 */

export const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
export const PLACEHOLDER_RE = /\{\{([A-Z][A-Z0-9_]{0,63})\}\}/g;
export const DEFAULT_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const REDACTED = "<redacted>";

export interface SecretEntry {
	name: string;
	value: string;
	createdAt: number;
	expiresAt: number | null; // null = session lifetime (no TTL)
	/** Optional host allowlist for `secret_fetch` (e.g. ["api.stripe.com"]). */
	allowedHosts?: string[];
	uses: number;
}

export interface SecretMeta {
	name: string;
	createdAt: number;
	expiresAt: number | null;
	allowedHosts?: string[];
	uses: number;
}

export function normalizeSecretName(raw: string): string {
	const name = raw.trim().toUpperCase();
	if (!SECRET_NAME_RE.test(name)) {
		throw new Error(
			`Invalid secret name "${raw}". Use uppercase letters, digits, and underscores starting with a letter (e.g. STRIPE_KEY, AWS_SECRET_ACCESS_KEY).`,
		);
	}
	return name;
}

/**
 * Parse a human duration like "15m", "2h", "90s", "1h30m", or "never"/"session" (returns null).
 */
export function parseTtl(raw: string): number | null {
	const s = raw.trim().toLowerCase();
	if (s === "never" || s === "session" || s === "none" || s === "0") {
		return null;
	}
	const re = /(\d+)\s*(ms|s|m|h|d)/g;
	let total = 0;
	let matched = 0;
	let m: RegExpExecArray | null;
	while ((m = re.exec(s)) !== null) {
		matched += m[0].length;
		const n = Number(m[1]);
		const unit = m[2];
		if (unit === "ms") total += n;
		else if (unit === "s") total += n * 1000;
		else if (unit === "m") total += n * 60 * 1000;
		else if (unit === "h") total += n * 60 * 60 * 1000;
		else if (unit === "d") total += n * 24 * 60 * 60 * 1000;
	}
	if (matched === 0 || matched !== s.replace(/\s+/g, "").length || total <= 0) {
		throw new Error(`Invalid duration "${raw}". Examples: 10m, 1h, 30s, 1h30m, never`);
	}
	return total;
}

export function formatRemaining(expiresAt: number | null, now = Date.now()): string {
	if (expiresAt === null) return "session";
	const ms = expiresAt - now;
	if (ms <= 0) return "expired";
	const secs = Math.ceil(ms / 1000);
	if (secs < 60) return `${secs}s`;
	const mins = Math.floor(secs / 60);
	const remSecs = secs % 60;
	if (mins < 60) return remSecs > 0 ? `${mins}m${remSecs}s` : `${mins}m`;
	const hrs = Math.floor(mins / 60);
	const remMins = mins % 60;
	return remMins > 0 ? `${hrs}h${remMins}m` : `${hrs}h`;
}

export class SecretStore {
	private entries = new Map<string, SecretEntry>();

	private prune(now = Date.now()): void {
		for (const [name, entry] of this.entries) {
			if (entry.expiresAt !== null && now >= entry.expiresAt) {
				this.entries.delete(name);
			}
		}
	}

	set(
		rawName: string,
		value: string,
		opts?: { ttlMs?: number | null; allowedHosts?: string[]; now?: number },
	): SecretMeta {
		const name = normalizeSecretName(rawName);
		if (!value) {
			throw new Error(`Secret "${name}" cannot be empty.`);
		}
		const now = opts?.now ?? Date.now();
		const ttlMs = opts?.ttlMs === undefined ? DEFAULT_TTL_MS : opts.ttlMs;
		const allowedHosts = opts?.allowedHosts
			?.map((h) => normalizeHostPattern(h))
			.filter(Boolean);
		const entry: SecretEntry = {
			name,
			value,
			createdAt: now,
			expiresAt: ttlMs === null ? null : now + ttlMs,
			allowedHosts: allowedHosts && allowedHosts.length > 0 ? allowedHosts : undefined,
			uses: 0,
		};
		this.entries.set(name, entry);
		return toMeta(entry);
	}

	get(rawName: string, now = Date.now()): SecretEntry | null {
		this.prune(now);
		const name = normalizeSecretName(rawName);
		const entry = this.entries.get(name);
		if (!entry) return null;
		return entry;
	}

	has(rawName: string, now = Date.now()): boolean {
		return this.get(rawName, now) !== null;
	}

	recordUse(rawName: string, now = Date.now()): void {
		const entry = this.get(rawName, now);
		if (entry) entry.uses += 1;
	}

	delete(rawName: string): boolean {
		const name = normalizeSecretName(rawName);
		return this.entries.delete(name);
	}

	clear(): number {
		const count = this.entries.size;
		this.entries.clear();
		return count;
	}

	list(now = Date.now()): SecretMeta[] {
		this.prune(now);
		return Array.from(this.entries.values())
			.sort((a, b) => a.name.localeCompare(b.name))
			.map(toMeta);
	}

	/** Return all currently active secret values (for redaction). */
	allValues(now = Date.now()): string[] {
		this.prune(now);
		return Array.from(this.entries.values()).map((e) => e.value);
	}

	size(now = Date.now()): number {
		this.prune(now);
		return this.entries.size;
	}
}

function toMeta(entry: SecretEntry): SecretMeta {
	return {
		name: entry.name,
		createdAt: entry.createdAt,
		expiresAt: entry.expiresAt,
		allowedHosts: entry.allowedHosts ? [...entry.allowedHosts] : undefined,
		uses: entry.uses,
	};
}

/**
 * Extract all unique `{{SECRET_NAME}}` names referenced in one or more strings.
 */
export function extractPlaceholderNames(inputs: Array<string | undefined>): string[] {
	const found = new Set<string>();
	for (const input of inputs) {
		if (!input) continue;
		PLACEHOLDER_RE.lastIndex = 0;
		let m: RegExpExecArray | null;
		while ((m = PLACEHOLDER_RE.exec(input)) !== null) {
			found.add(m[1]);
		}
	}
	return Array.from(found).sort();
}

/**
 * Replace `{{SECRET_NAME}}` placeholders in a string using a resolver map.
 * Throws listing missing secret names if any referenced placeholder is absent.
 */
export function resolvePlaceholders(
	input: string,
	resolver: (name: string) => string | null,
): { resolved: string; used: string[] } {
	const missing = new Set<string>();
	const used = new Set<string>();
	const resolved = input.replace(PLACEHOLDER_RE, (_full, name: string) => {
		const val = resolver(name);
		if (val === null) {
			missing.add(name);
			return _full;
		}
		used.add(name);
		return val;
	});
	if (missing.size > 0) {
		const names = Array.from(missing).sort().join(", ");
		throw new Error(
			`Missing secret(s): ${names}. Ask the user to supply them via \`/secret <NAME>\`.`,
		);
	}
	return { resolved, used: Array.from(used).sort() };
}

/**
 * Normalize a host allowlist entry: accepts bare hostnames ("api.stripe.com"),
 * wildcard subdomains ("*.stripe.com"), or full URLs ("https://api.stripe.com/v1")
 * and extracts the lowercase hostname (preserving leading "*." if present).
 */
export function normalizeHostPattern(raw: string): string {
	let s = raw.trim().toLowerCase();
	if (!s) return "";
	if (s.startsWith("*.")) {
		const rest = s.slice(2).replace(/\/.*$/, "").replace(/:\d+$/, "");
		return rest ? `*.${rest}` : "";
	}
	if (s.includes("://")) {
		try {
			return new URL(s).hostname.toLowerCase();
		} catch {
			s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
		}
	}
	// Strip any path/query/port if someone typed "api.example.com/v1" or "api.example.com:8443"
	return s.replace(/[/?#].*$/, "").replace(/:\d+$/, "");
}

/**
 * Check whether a target hostname is permitted by a secret's optional host allowlist.
 * Supports exact host ("api.stripe.com"), wildcard subdomain ("*.stripe.com"),
 * and full URLs ("https://api.stripe.com") which are normalized to their hostname.
 */
export function isHostAllowed(hostname: string, allowedHosts?: string[]): boolean {
	if (!allowedHosts || allowedHosts.length === 0) return true;
	const host = normalizeHostPattern(hostname);
	for (const pattern of allowedHosts) {
		const p = normalizeHostPattern(pattern);
		if (!p) continue;
		if (p === host) return true;
		if (p.startsWith("*.")) {
			const suffix = p.slice(1); // ".stripe.com"
			if (host.endsWith(suffix) && host.length > suffix.length) return true;
		}
	}
	return false;
}

/**
 * Generate encoded variants of a secret so reflected or re-encoded copies
 * (URL-encoded, base64, base64url, JSON-escaped) are also scrubbed.
 * Very short values (< 4 chars) are skipped to avoid mangling normal output.
 */
export function secretRedactionVariants(value: string): string[] {
	if (value.length < 4) return [];
	const variants = new Set<string>();
	variants.add(value);

	const trimmed = value.trim();
	if (trimmed.length >= 4) variants.add(trimmed);

	try {
		const urlEnc = encodeURIComponent(value);
		if (urlEnc.length >= 4) variants.add(urlEnc);
	} catch {
		// ignore
	}

	const b64 = Buffer.from(value, "utf8").toString("base64");
	if (b64.length >= 6) {
		variants.add(b64);
		// Also strip trailing padding in case of base64url or trimmed encoding
		const b64NoPad = b64.replace(/=+$/, "");
		if (b64NoPad.length >= 6) variants.add(b64NoPad);
		const b64Url = b64NoPad.replace(/\+/g, "-").replace(/\//g, "_");
		if (b64Url.length >= 6) variants.add(b64Url);
	}

	// JSON-escaped form (without surrounding quotes)
	const jsonEsc = JSON.stringify(value).slice(1, -1);
	if (jsonEsc.length >= 4) variants.add(jsonEsc);

	// Longest first so partial variants don't leave fragments behind
	return Array.from(variants).sort((a, b) => b.length - a.length);
}

/**
 * Scrub all secret values (and their common encoded forms) from text.
 */
export function redactText(text: string, secretValues: string[]): string {
	if (!text || secretValues.length === 0) return text;
	const needles = new Set<string>();
	for (const val of secretValues) {
		for (const variant of secretRedactionVariants(val)) {
			needles.add(variant);
		}
	}
	if (needles.size === 0) return text;

	const sorted = Array.from(needles).sort((a, b) => b.length - a.length);
	let out = text;
	for (const needle of sorted) {
		if (out.includes(needle)) {
			out = out.split(needle).join(REDACTED);
		}
	}
	return out;
}

/**
 * Pure helper for rendering a masked password buffer (one bullet per char).
 */
export function maskBuffer(buffer: string): string {
	return "•".repeat(buffer.length);
}

/**
 * Parse `/secret` slash command arguments.
 *
 * Supported forms:
 *   /secret                         -> { kind: "list" }
 *   /secret list                    -> { kind: "list" }
 *   /secret add [NAME]              -> { kind: "add", name?: string }
 *   /secret clear                   -> { kind: "clear" }
 *   /secret rm <NAME>               -> { kind: "rm", name }
 *   /secret <NAME> [--ttl 1h] [--host api.stripe.com]
 *                                   -> { kind: "set", name, ttlMs, allowedHosts }
 */
export type ParsedSecretCommand =
	| { kind: "list" }
	| { kind: "add"; name?: string }
	| { kind: "clear" }
	| { kind: "rm"; name: string }
	| { kind: "set"; name: string; ttlMs: number | null; allowedHosts: string[] };

export function parseSecretCommand(rawArgs: string): ParsedSecretCommand {
	const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return { kind: "list" };

	const first = tokens[0].toLowerCase();
	if (first === "list" || first === "ls") {
		return { kind: "list" };
	}
	if (first === "add" || first === "new") {
		if (tokens.length === 1) return { kind: "add" };
		if (tokens.length === 2) return { kind: "add", name: normalizeSecretName(tokens[1]) };
		// If flags were passed after `add <NAME>`, fall through to standard `set` parsing
		return parseSecretCommand(tokens.slice(1).join(" "));
	}
	if (first === "clear" || first === "forget") {
		return { kind: "clear" };
	}
	if (first === "rm" || first === "del" || first === "delete" || first === "unset") {
		if (tokens.length < 2) {
			throw new Error("Usage: /secret rm <NAME>");
		}
		return { kind: "rm", name: normalizeSecretName(tokens[1]) };
	}

	const name = normalizeSecretName(tokens[0]);
	let ttlMs: number | null = DEFAULT_TTL_MS;
	const allowedHosts: string[] = [];

	for (let i = 1; i < tokens.length; i++) {
		const tok = tokens[i];
		if (tok === "--ttl" || tok === "-t") {
			const val = tokens[++i];
			if (!val) throw new Error("Missing value for --ttl (e.g. --ttl 1h or --ttl never)");
			ttlMs = parseTtl(val);
		} else if (tok.startsWith("--ttl=")) {
			ttlMs = parseTtl(tok.slice("--ttl=".length));
		} else if (tok === "--host" || tok === "-h") {
			const val = tokens[++i];
			if (!val) throw new Error("Missing value for --host (e.g. --host api.stripe.com)");
			for (const h of val.split(",")) {
				const norm = normalizeHostPattern(h);
				if (norm) allowedHosts.push(norm);
			}
		} else if (tok.startsWith("--host=")) {
			for (const h of tok.slice("--host=".length).split(",")) {
				const norm = normalizeHostPattern(h);
				if (norm) allowedHosts.push(norm);
			}
		} else {
			throw new Error(
				`Unexpected argument "${tok}". Usage: /secret <NAME> [--ttl 30m|never] [--host api.example.com]`,
			);
		}
	}

	return { kind: "set", name, ttlMs, allowedHosts };
}
