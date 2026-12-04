import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, normalize } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * MCP Skills Sync Extension (`mcp-skills.ts`)
 *
 * Bridges the MCP Skills extension (`io.modelcontextprotocol/skills`) into Pi's
 * native skill system:
 *
 * 1. Connects to any configured HTTP MCP server in `~/.pi/agent/mcp.json` that
 *    advertises `capabilities.extensions["io.modelcontextprotocol/skills"]`
 *    (using OAuth tokens from `~/.pi/agent/mcp-auth.json`, with automatic
 *    refresh if expired).
 * 2. Calls `skills/list` and `resources/read` to materialize each remote skill
 *    (including companion files like references/, scripts/, assets/) into a
 *    local digest-verified cache at `~/.pi/agent/cache/mcp-skills/<server>/`.
 * 3. Returns the cached skill directory from Pi's `resources_discover` hook so
 *    every MCP skill becomes a first-class Pi skill:
 *      - Automatically listed in `<available_skills>` in the system prompt
 *      - Automatically registered as `/skill:<name>` slash commands (including
 *        inline `/skill:...` autocomplete via `inline-slash.ts`)
 *      - Newly added or updated skills on Executor are picked up automatically
 *        on session start, `/reload`, or `/mcp-skills sync`.
 *
 * Naming:
 *   - For Executor's `skills` app (`skill://skills/<name>/SKILL.md`), uses `<name>`
 *     (e.g. `notify-abhi`, `homelab-maintenance`, `write-like-abhi`).
 *   - For other apps (`skill://<app>/<name>/SKILL.md`):
 *       - if `<name>` === `<app>` (e.g. `chatgpt/chatgpt`, `bucket/bucket`), uses `<app>`.
 *       - otherwise uses `<app>-<name>` (e.g. `executor-app-authoring`, `github-tools`).
 *   - All names are normalized to Pi's Agent Skills spec (`^[a-z0-9-]+$`, <=64 chars).
 */

const PI_AGENT_DIR = process.env.PI_AGENT_DIR || join(homedir(), ".pi", "agent");
const CACHE_ROOT = join(PI_AGENT_DIR, "cache", "mcp-skills");
const MANIFEST_FILENAME = ".manifest.json";
const PROTOCOL_VERSION = "2025-11-25";
const FETCH_TIMEOUT_MS = 12_000;
const MAX_CONCURRENT_READS = 8;

interface McpServerConfig {
	url?: string;
	enabled?: boolean;
	headers?: Record<string, string>;
}

interface McpConfigFile {
	mcpServers?: Record<string, McpServerConfig>;
}

interface McpAuthEntry {
	serverUrl?: string;
	tokens?: {
		access_token?: string;
		refresh_token?: string;
		token_type?: string;
		expires_in?: number;
	};
	tokensExpireAt?: number;
	clientInformation?: {
		client_id?: string;
		client_secret?: string;
	};
	discovery?: {
		authorizationServerMetadata?: {
			token_endpoint?: string;
		};
	};
}

interface McpSkillResource {
	uri: string;
	digest?: string;
	size?: number;
}

interface McpSkillEntry {
	uri: string;
	frontmatter?: {
		name?: string;
		description?: string;
	};
	resources?: McpSkillResource[];
}

interface CacheManifest {
	serverName: string;
	serverUrl: string;
	syncedAt: string;
	/** Maps local skill dir name -> { uri, files: { relPath: digest } } */
	skills: Record<
		string,
		{
			uri: string;
			files: Record<string, string>;
		}
	>;
}

interface SyncSummary {
	serverName: string;
	totalSkills: number;
	updatedFiles: number;
	cachedFiles: number;
	removedSkills: number;
	error?: string;
}

function readJsonSafe<T>(filePath: string): T | null {
	try {
		if (!existsSync(filePath)) return null;
		return JSON.parse(readFileSync(filePath, "utf8")) as T;
	} catch {
		return null;
	}
}

function sanitizeSkillName(raw: string): string {
	const cleaned = raw
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64)
		.replace(/-+$/g, "");
	return cleaned || "mcp-skill";
}

/**
 * Derive a clean, collision-free Pi skill name from a `skill://<app>/<name>/SKILL.md` URI.
 */
function deriveSkillName(entry: McpSkillEntry, usedNames: Set<string>): string {
	const uri = entry.uri;
	const match = /^skill:\/\/([^/]+)\/([^/]+)\//i.exec(uri);
	let base: string;
	if (match) {
		const appSlug = match[1]!;
		const skillSlug = match[2]!;
		if (appSlug === "skills") {
			base = skillSlug;
		} else if (appSlug === skillSlug) {
			base = appSlug;
		} else {
			base = `${appSlug}-${skillSlug}`;
		}
	} else {
		base = entry.frontmatter?.name || createHash("sha256").update(uri).digest("hex").slice(0, 10);
	}

	let candidate = sanitizeSkillName(base);
	if (!usedNames.has(candidate)) {
		usedNames.add(candidate);
		return candidate;
	}

	let suffix = 2;
	while (usedNames.has(`${candidate}-${suffix}`)) suffix++;
	const finalName = sanitizeSkillName(`${candidate}-${suffix}`);
	usedNames.add(finalName);
	return finalName;
}

/**
 * Rewrite the frontmatter `name:` field of a SKILL.md file so it matches the
 * local directory name and satisfies Pi's Agent Skills validation cleanly.
 */
function rewriteSkillFrontmatterName(content: string, skillName: string, fallbackDescription: string): string {
	const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(content);
	if (!fmMatch) {
		const safeDesc = (fallbackDescription || skillName).replace(/\r?\n/g, " ").trim();
		return `---\nname: ${skillName}\ndescription: ${JSON.stringify(safeDesc)}\n---\n\n${content}`;
	}

	const fmBody = fmMatch[1]!;
	const rest = content.slice(fmMatch[0].length);
	const lines = fmBody.split(/\r?\n/);
	let replacedName = false;
	let hasDescription = false;

	const outLines = lines.map((line) => {
		if (/^name\s*:/.test(line)) {
			replacedName = true;
			return `name: ${skillName}`;
		}
		if (/^description\s*:/.test(line)) {
			hasDescription = true;
		}
		return line;
	});

	if (!replacedName) {
		outLines.unshift(`name: ${skillName}`);
	}
	if (!hasDescription) {
		const safeDesc = (fallbackDescription || skillName).replace(/\r?\n/g, " ").trim();
		outLines.push(`description: ${JSON.stringify(safeDesc)}`);
	}

	return `---\n${outLines.join("\n")}\n---\n${rest}`;
}

function getHttpMcpServers(): Array<{ name: string; url: string; headers?: Record<string, string> }> {
	const cfg = readJsonSafe<McpConfigFile>(join(PI_AGENT_DIR, "mcp.json"));
	if (!cfg?.mcpServers) return [];
	const out: Array<{ name: string; url: string; headers?: Record<string, string> }> = [];
	for (const [name, server] of Object.entries(cfg.mcpServers)) {
		if (!server || server.enabled === false || !server.url) continue;
		if (!/^https?:\/\//i.test(server.url)) continue;
		out.push({ name, url: server.url, headers: server.headers });
	}
	return out;
}

function findAuthEntry(serverName: string, serverUrl: string): McpAuthEntry | null {
	const auth = readJsonSafe<Record<string, McpAuthEntry>>(join(PI_AGENT_DIR, "mcp-auth.json"));
	if (!auth) return null;

	const exactKey = `mcp__${serverName}|${serverUrl}`;
	if (auth[exactKey]) return auth[exactKey]!;

	for (const entry of Object.values(auth)) {
		if (entry?.serverUrl === serverUrl) return entry;
	}
	return null;
}

async function getAccessToken(serverName: string, serverUrl: string): Promise<string | null> {
	const entry = findAuthEntry(serverName, serverUrl);
	const accessToken = entry?.tokens?.access_token;
	if (!accessToken) return null;

	// If token is not expired (or expiry unknown), use it directly.
	const expiresAt = entry.tokensExpireAt;
	if (!expiresAt || expiresAt - Date.now() > 60_000) {
		return accessToken;
	}

	// Best-effort refresh without mutating Pi's mcp-auth.json (Pi's own MCP client manages persistence).
	const refreshToken = entry.tokens?.refresh_token;
	const tokenEndpoint = entry.discovery?.authorizationServerMetadata?.token_endpoint;
	const clientId = entry.clientInformation?.client_id;
	if (!refreshToken || !tokenEndpoint || !clientId) {
		return accessToken;
	}

	try {
		const body = new URLSearchParams({
			grant_type: "refresh_token",
			refresh_token: refreshToken,
			client_id: clientId,
		});
		if (entry.clientInformation?.client_secret) {
			body.set("client_secret", entry.clientInformation.client_secret);
		}
		const res = await fetch(tokenEndpoint, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: body.toString(),
			signal: AbortSignal.timeout(8_000),
		});
		if (res.ok) {
			const data = (await res.json()) as { access_token?: string };
			if (data.access_token) return data.access_token;
		}
	} catch {
		// Fall back to existing token
	}
	return accessToken;
}

async function mcpRpc<T>(
	url: string,
	method: string,
	params: Record<string, unknown>,
	opts: { token?: string | null; sessionId?: string | null; extraHeaders?: Record<string, string> },
): Promise<{ result: T; sessionId: string | null }> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
		...(opts.extraHeaders || {}),
	};
	if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
	if (opts.sessionId) headers["Mcp-Session-Id"] = opts.sessionId;

	const res = await fetch(url, {
		method: "POST",
		headers,
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
		signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
	});

	if (!res.ok) {
		throw new Error(`HTTP ${res.status} on ${method}`);
	}

	const nextSessionId = res.headers.get("mcp-session-id") || opts.sessionId || null;
	const contentType = res.headers.get("content-type") || "";
	const rawText = await res.text();

	let jsonText = rawText.trim();
	if (contentType.includes("text/event-stream")) {
		// Extract the last `data:` JSON-RPC payload from SSE framing
		const dataLines = rawText
			.split(/\r?\n/)
			.filter((l) => l.startsWith("data:"))
			.map((l) => l.slice(5).trim())
			.filter(Boolean);
		if (dataLines.length === 0) {
			throw new Error(`Empty SSE response for ${method}`);
		}
		jsonText = dataLines[dataLines.length - 1]!;
	}

	const parsed = JSON.parse(jsonText) as { result?: T; error?: { code: number; message: string } };
	if (parsed.error) {
		throw new Error(`RPC ${method} error ${parsed.error.code}: ${parsed.error.message}`);
	}
	if (parsed.result === undefined) {
		throw new Error(`RPC ${method} returned no result`);
	}
	return { result: parsed.result, sessionId: nextSessionId };
}

async function runPool<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
	let idx = 0;
	const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
		while (idx < items.length) {
			const current = items[idx++]!;
			await worker(current);
		}
	});
	await Promise.all(runners);
}

async function syncServerSkills(server: {
	name: string;
	url: string;
	headers?: Record<string, string>;
}): Promise<SyncSummary> {
	const serverCacheDir = join(CACHE_ROOT, sanitizeSkillName(server.name));
	const manifestPath = join(serverCacheDir, MANIFEST_FILENAME);
	const prevManifest = readJsonSafe<CacheManifest>(manifestPath);

	const token = await getAccessToken(server.name, server.url);

	// 1. Initialize and verify the server advertises io.modelcontextprotocol/skills
	const init = await mcpRpc<{
		capabilities?: {
			extensions?: Record<string, unknown>;
		};
	}>(
		server.url,
		"initialize",
		{
			protocolVersion: PROTOCOL_VERSION,
			capabilities: {
				extensions: {
					"io.modelcontextprotocol/skills": {},
				},
			},
			clientInfo: { name: "pi-mcp-skills", version: "0.1.0" },
		},
		{ token, extraHeaders: server.headers },
	);

	const supportsSkills = Boolean(init.result.capabilities?.extensions?.["io.modelcontextprotocol/skills"]);
	if (!supportsSkills) {
		return {
			serverName: server.name,
			totalSkills: 0,
			updatedFiles: 0,
			cachedFiles: 0,
			removedSkills: 0,
		};
	}

	const sessionId = init.sessionId;

	// 2. List all skills
	const list = await mcpRpc<{ skills?: McpSkillEntry[] }>(
		server.url,
		"skills/list",
		{},
		{ token, sessionId, extraHeaders: server.headers },
	);

	const remoteSkills = list.result.skills ?? [];
	mkdirSync(serverCacheDir, { recursive: true });

	const usedNames = new Set<string>();
	const nextManifest: CacheManifest = {
		serverName: server.name,
		serverUrl: server.url,
		syncedAt: new Date().toISOString(),
		skills: {},
	};

	interface DownloadTask {
		skillName: string;
		skillDescription: string;
		relPath: string;
		uri: string;
		digest: string;
		destPath: string;
		isSkillMd: boolean;
	}

	const tasks: DownloadTask[] = [];
	let cachedFiles = 0;

	for (const entry of remoteSkills) {
		const skillName = deriveSkillName(entry, usedNames);
		const skillDir = join(serverCacheDir, skillName);
		const basePrefix = entry.uri.replace(/SKILL\.md$/i, "");
		const resources =
			entry.resources && entry.resources.length > 0 ? entry.resources : [{ uri: entry.uri }];

		const prevSkill = prevManifest?.skills?.[skillName];
		const nextFiles: Record<string, string> = {};

		for (const res of resources) {
			let relPath = res.uri.startsWith(basePrefix) ? res.uri.slice(basePrefix.length) : "SKILL.md";
			relPath = normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, "");
			if (!relPath || relPath === ".") relPath = "SKILL.md";

			const digest = res.digest || `size:${res.size ?? 0}`;
			nextFiles[relPath] = digest;

			const destPath = join(skillDir, relPath);
			const isUnchanged = prevSkill?.files?.[relPath] === digest && existsSync(destPath);
			if (isUnchanged) {
				cachedFiles++;
			} else {
				tasks.push({
					skillName,
					skillDescription: entry.frontmatter?.description || "",
					relPath,
					uri: res.uri,
					digest,
					destPath,
					isSkillMd: relPath === "SKILL.md",
				});
			}
		}

		// Clean up any stale files inside an existing skill directory
		if (prevSkill) {
			for (const oldRel of Object.keys(prevSkill.files)) {
				if (!(oldRel in nextFiles)) {
					try {
						rmSync(join(skillDir, oldRel), { force: true });
					} catch {
						// ignore
					}
				}
			}
		}

		nextManifest.skills[skillName] = {
			uri: entry.uri,
			files: nextFiles,
		};
	}

	// 3. Download changed/new files concurrently
	let updatedFiles = 0;
	await runPool(tasks, MAX_CONCURRENT_READS, async (task) => {
		const read = await mcpRpc<{
			contents?: Array<{ text?: string; blob?: string }>;
		}>(
			server.url,
			"resources/read",
			{ uri: task.uri },
			{ token, sessionId, extraHeaders: server.headers },
		);

		const item = read.result.contents?.[0];
		if (!item) return;

		mkdirSync(dirname(task.destPath), { recursive: true });
		if (typeof item.text === "string") {
			const content = task.isSkillMd
				? rewriteSkillFrontmatterName(item.text, task.skillName, task.skillDescription)
				: item.text;
			writeFileSync(task.destPath, content, "utf8");
			updatedFiles++;
		} else if (typeof item.blob === "string") {
			writeFileSync(task.destPath, Buffer.from(item.blob, "base64"));
			updatedFiles++;
		}
	});

	// 4. Remove directories for deleted skills
	let removedSkills = 0;
	if (prevManifest) {
		for (const oldSkillName of Object.keys(prevManifest.skills)) {
			if (!(oldSkillName in nextManifest.skills)) {
				try {
					rmSync(join(serverCacheDir, oldSkillName), { recursive: true, force: true });
					removedSkills++;
				} catch {
					// ignore
				}
			}
		}
	}

	writeFileSync(manifestPath, JSON.stringify(nextManifest, null, 2) + "\n", "utf8");

	return {
		serverName: server.name,
		totalSkills: remoteSkills.length,
		updatedFiles,
		cachedFiles,
		removedSkills,
	};
}

async function syncAllMcpSkills(): Promise<{ dirs: string[]; summaries: SyncSummary[] }> {
	const servers = getHttpMcpServers();
	const dirs: string[] = [];
	const summaries: SyncSummary[] = [];

	await Promise.all(
		servers.map(async (server) => {
			const serverCacheDir = join(CACHE_ROOT, sanitizeSkillName(server.name));
			try {
				const summary = await syncServerSkills(server);
				summaries.push(summary);
				if (summary.totalSkills > 0 && existsSync(serverCacheDir)) {
					dirs.push(serverCacheDir);
				}
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				summaries.push({
					serverName: server.name,
					totalSkills: 0,
					updatedFiles: 0,
					cachedFiles: 0,
					removedSkills: 0,
					error: message,
				});
				// Offline fallback: still expose previously cached skills if present
				if (existsSync(join(serverCacheDir, MANIFEST_FILENAME))) {
					dirs.push(serverCacheDir);
				}
			}
		}),
	);

	return { dirs, summaries };
}

export default function (pi: ExtensionAPI) {
	let lastSummaries: SyncSummary[] = [];

	// Hook into Pi's native resource discovery (runs on startup and /reload)
	pi.on("resources_discover", async () => {
		const { dirs, summaries } = await syncAllMcpSkills();
		lastSummaries = summaries;
		if (dirs.length === 0) return {};
		return { skillPaths: dirs };
	});

	// Manual command: `/mcp-skills` (status) or `/mcp-skills sync` (re-sync + prompt /reload)
	pi.registerCommand("mcp-skills", {
		description: "Inspect or re-sync MCP skills (io.modelcontextprotocol/skills) from configured MCP servers",
		handler: async (args: string, ctx: ExtensionContext) => {
			const sub = args.trim().toLowerCase();
			if (sub === "sync" || sub === "refresh") {
				ctx.ui.notify("Syncing MCP skills…", "info");
				const { summaries } = await syncAllMcpSkills();
				lastSummaries = summaries;
				const lines = summaries.map((s) =>
					s.error
						? `${s.serverName}: error (${s.error})`
						: `${s.serverName}: ${s.totalSkills} skills (${s.updatedFiles} updated, ${s.cachedFiles} cached, ${s.removedSkills} removed)`,
				);
				ctx.ui.notify(
					`${lines.join(" | ")}. Run /reload to refresh slash commands if new skills were added.`,
					summaries.some((s) => s.error) ? "warning" : "info",
				);
				return;
			}

			if (lastSummaries.length === 0) {
				ctx.ui.notify("No MCP skills synced yet. Run `/mcp-skills sync` or `/reload`.", "info");
				return;
			}

			const lines = lastSummaries.map((s) =>
				s.error
					? `${s.serverName}: error (${s.error})`
					: `${s.serverName}: ${s.totalSkills} skills (${s.updatedFiles} updated, ${s.cachedFiles} cached)`,
			);
			ctx.ui.notify(`MCP skills: ${lines.join(" | ")}`, "info");
		},
	});
}
