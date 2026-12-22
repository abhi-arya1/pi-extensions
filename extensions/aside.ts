/**
 * /aside — Native Pi side-chat in a Rex split/tab backed by OptChat connected windows.
 *
 * Launches a full, native Pi TUI in a Rex split (default: right) or tab joined to
 * the current session's OptChat profile (`--optchat-profile <profile> --optchat-connect join`).
 *
 * - Same UI as Pi (it *is* Pi: full editor, streaming, tool boxes, /model, Ctrl+P, thinking toggle).
 * - Starts on Main's current model & thinking level, freely changeable inside the aside.
 * - Full tools (codemode, bash, read, web, MCP, spawn, zoom, date, search, tell_main).
 * - Reads Main's OptChat memory view + live in-flight Main turn snapshot.
 * - Two-way IPC with Main:
 *   - Side -> Main: `/tell-main <msg>` or the `tell_main` tool (steered straight into Main).
 *   - Main -> Side: Main sees open connected windows and can call `tell(id, msg)`.
 *   - Wrap-up: `/complete` writes a handoff back to Main (and optionally closes the pane).
 */

import { execFile } from "node:child_process";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { boundProfile, profileDir, sessionProfileName } from "./optchat-session.ts";
import {
  ASIDE_USAGE,
  buildAsideRexArgs,
  formatLiveMainSnapshot,
  parseAsideCommand,
  stripRexPrefix,
  type LiveMainSnapshot,
} from "../lib/aside-core.ts";

const run = promisify(execFile);
const LIVE_FILENAME = "aside-main-live.json";
const MAX_RECENT_TOOLS = 12;

async function rex(args: string[]): Promise<string> {
  const { stdout } = await run("rex", args, { timeout: 12_000 });
  return stdout.trim();
}

function resolveCurrentProfile(pi: ExtensionAPI, ctx: ExtensionContext): string {
  const flagProfile = pi.getFlag("optchat-profile");
  if (typeof flagProfile === "string" && flagProfile.trim()) return flagProfile.trim();
  const bound = boundProfile(ctx.sessionManager.getEntries());
  if (bound) return bound;
  if (process.env.OPTCHAT_PROFILE?.trim()) return process.env.OPTCHAT_PROFILE.trim();
  return sessionProfileName(ctx.sessionManager.getSessionId());
}

function clipText(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p: any) => (p && p.type === "text" && typeof p.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join(" ");
}

function summarizeArgs(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const obj = args as Record<string, unknown>;
  for (const key of ["path", "command", "query", "url", "id", "task", "code"]) {
    if (typeof obj[key] === "string" && obj[key].trim()) {
      const firstLine = (obj[key] as string).split("\n")[0] ?? "";
      return clipText(firstLine, 120);
    }
  }
  return undefined;
}

export default function asideExtension(pi: ExtensionAPI): void {
  const isAsideChild = process.env.PI_ASIDE === "1";

  // ---------------------------------------------------------------------------
  // Child aside mode: inject live in-flight Main turn snapshot + nice UX banner
  // ---------------------------------------------------------------------------
  if (isAsideChild) {
    const liveFile = process.env.PI_ASIDE_LIVE_FILE;
    const asideProfile = process.env.PI_ASIDE_PROFILE ?? "";

    pi.on("session_start", (_event, ctx) => {
      if (!ctx.hasUI) return;
      ctx.ui.notify(
        `Aside connected to ${asideProfile || "main"} · full tools + main memory · /tell-main <msg> or tell_main tool for IPC · /model to switch model · /complete to hand off`,
        "info",
      );
    });

    pi.on("before_agent_start", (event) => {
      if (!liveFile || !existsSync(liveFile)) return;
      try {
        const raw = JSON.parse(readFileSync(liveFile, "utf8")) as LiveMainSnapshot;
        if (!raw || typeof raw.updatedAt !== "number") return;
        // Only inject if snapshot is reasonably fresh (< 30 min) and has useful info
        if (Date.now() - raw.updatedAt > 30 * 60_000) return;
        if (!raw.streaming && !raw.currentPrompt && (!raw.recentTools || raw.recentTools.length === 0)) return;
        event.systemPromptOptions.sections.aside_main_live = formatLiveMainSnapshot(raw);
      } catch {
        // Ignore partial/missing live snapshot
      }
    });

    // Also allow opening another nested/sibling aside from inside an aside if desired!
    // Fall through to register /aside below.
  }

  // ---------------------------------------------------------------------------
  // Main owner mode: track live in-flight turn state for aside panes to read
  // ---------------------------------------------------------------------------
  let ownerProfile: string | undefined;
  let livePath: string | undefined;
  let liveSnap: LiveMainSnapshot | undefined;
  const activeToolByCallId = new Map<string, number>();

  const writeLive = () => {
    if (isAsideChild || !livePath || !liveSnap) return;
    try {
      liveSnap.updatedAt = Date.now();
      writeFileSync(livePath, JSON.stringify(liveSnap), { mode: 0o600 });
    } catch {
      // Best-effort snapshot
    }
  };

  if (!isAsideChild) {
    pi.on("session_start", (_event, ctx) => {
      if (pi.getFlag("optchat-connect") === "join") return;
      ownerProfile = resolveCurrentProfile(pi, ctx);
      livePath = path.join(profileDir(ownerProfile), LIVE_FILENAME);
      liveSnap = {
        profile: ownerProfile,
        updatedAt: Date.now(),
        streaming: false,
        model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
        thinking: pi.getThinkingLevel(),
        recentTools: [],
      };
      writeLive();
    });

    pi.on("agent_start", (_event, ctx) => {
      if (!liveSnap) return;
      liveSnap.streaming = true;
      liveSnap.model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
      liveSnap.thinking = pi.getThinkingLevel();
      liveSnap.recentTools = [];
      activeToolByCallId.clear();
      writeLive();
    });

    pi.on("before_agent_start", (event, ctx) => {
      if (!liveSnap) return;
      liveSnap.streaming = true;
      liveSnap.model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
      liveSnap.thinking = pi.getThinkingLevel();
      if (event.prompt) {
        liveSnap.currentPrompt = clipText(event.prompt, 400);
      }
      writeLive();
    });

    pi.on("tool_execution_start", (event) => {
      if (!liveSnap) return;
      const idx = liveSnap.recentTools.length;
      liveSnap.recentTools.push({
        name: event.toolName,
        status: "running",
        summary: summarizeArgs(event.args),
      });
      if (liveSnap.recentTools.length > MAX_RECENT_TOOLS) {
        liveSnap.recentTools.shift();
        activeToolByCallId.clear();
      } else {
        activeToolByCallId.set(event.toolCallId, idx);
      }
      writeLive();
    });

    pi.on("tool_execution_end", (event) => {
      if (!liveSnap) return;
      const idx = activeToolByCallId.get(event.toolCallId);
      if (idx !== undefined && liveSnap.recentTools[idx]) {
        liveSnap.recentTools[idx].status = event.isError ? "error" : "done";
      }
      writeLive();
    });

    pi.on("message_end", (event) => {
      if (!liveSnap) return;
      const msg = event.message as any;
      if (msg?.role === "assistant") {
        const txt = extractText(msg.content);
        if (txt.trim()) liveSnap.lastAssistantExcerpt = clipText(txt, 400);
        writeLive();
      }
    });

    pi.on("agent_end", () => {
      if (!liveSnap) return;
      liveSnap.streaming = false;
      writeLive();
    });

    pi.on("session_shutdown", () => {
      if (livePath && existsSync(livePath)) {
        try {
          unlinkSync(livePath);
        } catch {
          // ignore
        }
      }
      liveSnap = undefined;
      livePath = undefined;
      activeToolByCallId.clear();
    });
  }

  // ---------------------------------------------------------------------------
  // /aside slash command (executes immediately even while Main is streaming!)
  // ---------------------------------------------------------------------------
  let serial = 0;

  pi.registerCommand("aside", {
    description: "Open a connected side-chat Pi pane in Rex sharing this thread's OptChat memory & two-way IPC",
    getArgumentCompletions: (prefix) => {
      const options = [
        "--split=right",
        "--split=below",
        "--split=left",
        "--split=above",
        "--tab",
        "--ratio=25",
        "--ratio=35",
        "--ratio=50",
        "--no-focus",
        "--model=",
        "--thinking=",
        "--name=",
      ];
      return options
        .filter((o) => o.startsWith(prefix))
        .map((value) => ({ value, label: value }));
    },
    handler: async (args, ctx) => {
      let req;
      try {
        req = parseAsideCommand(args);
      } catch (err) {
        ctx.ui.notify(err instanceof Error ? err.message : ASIDE_USAGE, "warning");
        return;
      }

      const profile = isAsideChild
        ? (process.env.PI_ASIDE_PROFILE || resolveCurrentProfile(pi, ctx))
        : (ownerProfile || resolveCurrentProfile(pi, ctx));

      const pDir = profileDir(profile);
      const winSock = path.join(pDir, "windows.sock");
      if (!existsSync(winSock)) {
        ctx.ui.notify(
          `OptChat window socket not ready for profile "${profile}" (${winSock}). Wait a second after startup and try /aside again.`,
          "error",
        );
        return;
      }

      // Default to Main's current model & thinking level (still freely changeable inside the aside via /model or Ctrl+P)
      const currentModel =
        ctx.model?.provider && ctx.model?.id ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
      const model = req.model ?? currentModel;
      const thinking = req.thinking ?? pi.getThinkingLevel();

      // Write a fresh snapshot right before launching so the aside immediately knows Main's in-flight state
      writeLive();

      let here: { session_id?: string; block_id?: string };
      try {
        here = JSON.parse(await rex(["whoami", "--json"]));
      } catch (err) {
        ctx.ui.notify(
          `/aside requires running Pi inside Rex (${err instanceof Error ? err.message : String(err)}).`,
          "error",
        );
        return;
      }

      if (!here.session_id || !here.block_id) {
        ctx.ui.notify("/aside requires running Pi inside a Rex terminal block.", "error");
        return;
      }

      const n = ++serial;
      const label = req.label || (n === 1 ? "aside" : `aside ${n}`);
      const liveFile = path.join(pDir, LIVE_FILENAME);

      const rexArgs = buildAsideRexArgs({
        profile,
        cwd: ctx.cwd,
        sessionId: here.session_id,
        parentBlockId: here.block_id,
        model,
        thinking,
        placement: req.placement,
        direction: req.direction,
        ratio: req.ratio,
        label,
        focus: req.focus,
        prompt: req.prompt || undefined,
        liveContextFile: liveFile,
      });

      try {
        const raw = await rex(rexArgs);
        const created = JSON.parse(raw) as { block_ids?: string[] };
        const blockId = created.block_ids?.[0] ? stripRexPrefix(created.block_ids[0]) : undefined;
        const where = req.placement === "tab" ? "tab" : `${req.direction} split`;
        ctx.ui.notify(
          `Opened "${label}" (${where}${blockId ? ` · ${blockId.slice(0, 8)}` : ""}${model ? ` · ${model}` : ""})`,
          "info",
        );
      } catch (err) {
        ctx.ui.notify(
          `Failed to open aside pane: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
      }
    },
  });
}
