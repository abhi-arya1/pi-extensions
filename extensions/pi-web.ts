/**
 * Lightweight codemode web reader + Exa search extension (`pi-web.ts`).
 *
 * Registers `web__open` and `web__search` in the `web` codemode namespace
 * (`tools.web.open({ url })`, `tools.web.search({ query | queries, domain?, limit? })`).
 *
 * Search uses Exa REST API if `EXA_API_KEY` (or `~/.pi/agent/web-search.json` `exaApiKey`)
 * is configured, otherwise falls back to Exa's free MCP endpoint (`https://mcp.exa.ai/mcp`).
 * Heavy multi-provider / YouTube / Chrome-cookie research remains available via
 * `mount_tools({ mount: ["web"] })` (`pi-web-access`).
 */

import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerWeb } from "../lib/pi-web/index.ts";
import { type Hit, type SearchProvider, WebError } from "../lib/pi-web/types.ts";

const EXA_API_URL = "https://api.exa.ai/search";
const EXA_MCP_URL = "https://mcp.exa.ai/mcp?tools=web_search_exa";

function resolveExaApiKey(): string | undefined {
	const envKey = process.env.EXA_API_KEY?.trim();
	if (envKey) return envKey;
	try {
		const cfgPath = path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent"), "web-search.json");
		if (!existsSync(cfgPath)) return undefined;
		const parsed = JSON.parse(readFileSync(cfgPath, "utf8"));
		if (typeof parsed?.exaApiKey === "string" && parsed.exaApiKey.trim()) {
			return parsed.exaApiKey.trim();
		}
	} catch {
		// Ignore malformed optional config
	}
	return undefined;
}

function parseExaMcpText(raw: string): Hit[] {
	const hits: Hit[] = [];
	const blocks = raw.split(/\n(?=Title:\s)/);
	for (const block of blocks) {
		const title = block.match(/^Title:\s*(.+)$/m)?.[1]?.trim();
		const url = block.match(/^URL:\s*(https?:\/\/\S+)$/m)?.[1]?.trim();
		if (!url) continue;
		const publishedAt = block.match(/^Published Date:\s*(.+)$/m)?.[1]?.trim();
		const textMatch = block.match(/^Text:\s*([\s\S]*)$/m);
		const snippet = (textMatch?.[1] ?? "").replace(/\s+/g, " ").trim().slice(0, 600);
		hits.push({
			title: title || url,
			url,
			snippet,
			...(publishedAt ? { publishedAt } : {}),
		});
	}
	return hits;
}

const exaSearchProvider: SearchProvider = async ({ query, limit, domain }, signal) => {
	const effectiveQuery = domain ? `site:${domain} ${query}` : query;
	const apiKey = resolveExaApiKey();

	if (apiKey) {
		const body: Record<string, unknown> = {
			query: effectiveQuery,
			numResults: limit,
			contents: { text: { maxCharacters: 600 } },
		};
		if (domain) body.includeDomains = [domain];
		const res = await fetch(EXA_API_URL, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"x-api-key": apiKey,
			},
			body: JSON.stringify(body),
			signal,
		});
		if (res.status === 429) throw new WebError("Exa search rate limited.", "rate_limited");
		if (!res.ok) throw new WebError(`Exa search failed (${res.status}).`, "network_error");
		const data = (await res.json()) as { results?: Array<Record<string, unknown>> };
		const results: Hit[] = [];
		for (const item of data.results ?? []) {
			if (typeof item.url !== "string") continue;
			results.push({
				title: typeof item.title === "string" && item.title ? item.title : item.url,
				url: item.url,
				snippet: typeof item.text === "string" ? item.text.replace(/\s+/g, " ").trim().slice(0, 600) : "",
				...(typeof item.publishedDate === "string" ? { publishedAt: item.publishedDate } : {}),
			});
		}
		return { results };
	}

	// Free Exa MCP endpoint (zero-config default)
	const res = await fetch(EXA_MCP_URL, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"x-exa-source": "pi-extensions-web",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "web_search_exa",
				arguments: { query: effectiveQuery, numResults: limit },
			},
		}),
		signal,
	});
	if (res.status === 429) throw new WebError("Exa MCP rate limit reached (429).", "rate_limited");
	if (!res.ok) throw new WebError(`Exa MCP error (${res.status}).`, "network_error");

	const contentType = res.headers.get("content-type") ?? "";
	const rawBody = await res.text();
	let payload: any;
	if (contentType.includes("text/event-stream")) {
		const dataLine = rawBody
			.split("\n")
			.filter((l) => l.startsWith("data:"))
			.map((l) => l.slice(5).trim())
			.filter((l) => l && l !== "[DONE]")
			.pop();
		payload = dataLine ? JSON.parse(dataLine) : undefined;
	} else {
		payload = JSON.parse(rawBody);
	}
	if (payload?.error || payload?.result?.isError) {
		throw new WebError("Exa search returned an error.", "network_error");
	}
	const text = (payload?.result?.content ?? [])
		.filter((c: any) => c?.type === "text" && typeof c.text === "string")
		.map((c: any) => c.text)
		.join("\n");
	return { results: parseExaMcpText(text) };
};

export default function piWebExtension(pi: ExtensionAPI) {
	registerWeb(pi, exaSearchProvider);
}
