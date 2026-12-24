import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { _resetMcpStateForTests, discoverMcpTools, mcpJsonRpc } from "./automation-code-runner.ts";

let tempDir: string | null = null;
let server: http.Server | null = null;
const origPiAgentDir = process.env.PI_AGENT_DIR;

afterEach(async () => {
	_resetMcpStateForTests();
	if (origPiAgentDir === undefined) delete process.env.PI_AGENT_DIR;
	else process.env.PI_AGENT_DIR = origPiAgentDir;
	if (server) {
		await new Promise<void>((r) => server?.close(() => r()));
		server = null;
	}
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
		tempDir = null;
	}
});

async function startMockMcpServer(
	handler: (
		req: http.IncomingMessage,
		body: { id: number; method: string; params?: unknown },
		res: http.ServerResponse,
	) => void,
): Promise<string> {
	server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			handler(req, parsed, res);
		});
	});
	await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
	const addr = server.address();
	if (!addr || typeof addr === "string") throw new Error("unexpected address");
	return `http://127.0.0.1:${addr.port}/mcp`;
}

describe("automation-code-runner MCP session recovery", () => {
	it("re-initializes transparently when a cached MCP-Session-Id expires (HTTP 404)", async () => {
		let activeSid = "sid-1";
		let initCount = 0;
		let listCalls = 0;
		const url = await startMockMcpServer((req, body, res) => {
			if (body.method === "initialize") {
				initCount += 1;
				activeSid = `sid-${initCount}`;
				res.writeHead(200, {
					"Content-Type": "application/json",
					"Mcp-Session-Id": activeSid,
				});
				res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-11-25" } }));
				return;
			}
			const gotSid = req.headers["mcp-session-id"];
			if (gotSid !== activeSid) {
				res.writeHead(404, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						jsonrpc: "2.0",
						id: body.id,
						error: { code: -32600, message: "Unknown or expired MCP-Session-Id" },
					}),
				);
				return;
			}
			if (body.method === "tools/list") {
				listCalls += 1;
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						jsonrpc: "2.0",
						id: body.id,
						result: { tools: [{ name: "mercury", description: "Mercury tool" }] },
					}),
				);
				return;
			}
			if (body.method === "tools/call") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { ok: true, sid: gotSid } }));
				return;
			}
			res.writeHead(400);
			res.end();
		});

		tempDir = mkdtempSync(join(tmpdir(), "pi-auto-mcp-"));
		process.env.PI_AGENT_DIR = tempDir;
		writeFileSync(join(tempDir, "mcp.json"), JSON.stringify({ mcpServers: { executor: { url } } }));

		// Initial discovery creates sid-1
		const tools1 = await discoverMcpTools();
		assert.equal(tools1.length, 1);
		assert.equal(tools1[0].fullName, "mcp__executor__mercury");
		assert.equal(initCount, 1);
		assert.equal(listCalls, 1);

		// Simulate server restarting / evicting sid-1
		activeSid = "evicted";

		// Next tool call should hit 404 on sid-1, re-initialize to sid-2, and succeed
		const callRes = (await mcpJsonRpc("executor", url, undefined, "tools/call", {
			name: "mercury",
			arguments: {},
		})) as { ok: boolean; sid: string };
		assert.equal(callRes.ok, true);
		assert.equal(callRes.sid, "sid-2");
		assert.equal(initCount, 2);
	});

	it("does not poison the MCP tool cache when discovery transiently fails", async () => {
		let failFirst = true;
		const url = await startMockMcpServer((_req, body, res) => {
			if (failFirst) {
				failFirst = false;
				res.writeHead(503, { "Content-Type": "text/plain" });
				res.end("temporarily unavailable");
				return;
			}
			if (body.method === "initialize") {
				res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "sid-ok" });
				res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }));
				return;
			}
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id: body.id,
					result: { tools: [{ name: "mercury", description: "Mercury tool" }] },
				}),
			);
		});

		tempDir = mkdtempSync(join(tmpdir(), "pi-auto-mcp-"));
		process.env.PI_AGENT_DIR = tempDir;
		writeFileSync(join(tempDir, "mcp.json"), JSON.stringify({ mcpServers: { executor: { url } } }));

		const first = await discoverMcpTools();
		assert.equal(first.length, 0);

		// Immediate retry must NOT return the cached empty array; it must discover tools cleanly
		const second = await discoverMcpTools();
		assert.equal(second.length, 1);
		assert.equal(second[0].fullName, "mcp__executor__mercury");
	});
});
