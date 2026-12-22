/**
 * Pure parsing, formatting, and argv-building helpers for the `/aside` extension.
 */

export type AsidePlacement = "split" | "tab";
export type AsideDirection = "right" | "left" | "above" | "below";

export interface AsideRequest {
  prompt: string;
  placement: AsidePlacement;
  direction: AsideDirection;
  ratio?: number;
  label?: string;
  model?: string;
  thinking?: string;
  focus: boolean;
}

const DIRECTIONS: readonly AsideDirection[] = ["right", "left", "above", "below"];
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Default split percentage given to the new aside pane (75% Main / 25% Aside). */
export const DEFAULT_ASIDE_RATIO = 25;

export const ASIDE_USAGE =
  "Use /aside [--split[=right|left|above|below] | --tab] [--ratio=25] [--model=provider/id] [--thinking=level] [--name=label] [--no-focus] [question]";

/**
 * Parse `/aside` command arguments into a structured request.
 * Leading `--flags` are consumed until the first non-flag token or `--`.
 */
export function parseAsideCommand(line: string): AsideRequest {
  const req: AsideRequest = {
    prompt: line.trim(),
    placement: "split",
    direction: "right",
    focus: true,
  };
  let placementExplicit = false;

  while (req.prompt.startsWith("--")) {
    const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(req.prompt);
    if (!match) break;
    const flag = match[1];
    const rest = (match[2] ?? "").trim();

    if (flag === "--") {
      req.prompt = rest;
      break;
    }

    const eqIdx = flag.indexOf("=");
    const key = eqIdx >= 0 ? flag.slice(2, eqIdx) : flag.slice(2);
    const value = eqIdx >= 0 ? flag.slice(eqIdx + 1) : undefined;

    if (key === "tab") {
      if (placementExplicit || value !== undefined) throw new Error(ASIDE_USAGE);
      req.placement = "tab";
      placementExplicit = true;
    } else if (key === "split") {
      if (placementExplicit) throw new Error(ASIDE_USAGE);
      req.placement = "split";
      placementExplicit = true;
      if (value !== undefined) {
        if (!DIRECTIONS.includes(value as AsideDirection)) {
          throw new Error(`Invalid split direction "${value}". Expected: ${DIRECTIONS.join(", ")}`);
        }
        req.direction = value as AsideDirection;
      }
    } else if (key === "ratio") {
      const pct = Number(value);
      if (!value || !Number.isInteger(pct) || pct < 15 || pct > 85) {
        throw new Error("Invalid --ratio value. Expected an integer between 15 and 85.");
      }
      req.ratio = pct;
    } else if (key === "model") {
      if (!value || value.startsWith("-")) {
        throw new Error("Expected --model=provider/id");
      }
      req.model = value;
    } else if (key === "thinking") {
      if (!value || !(THINKING_LEVELS as readonly string[]).includes(value)) {
        throw new Error(`Invalid --thinking value. Expected: ${THINKING_LEVELS.join(", ")}`);
      }
      req.thinking = value;
    } else if (key === "name") {
      if (!value) throw new Error("Expected --name=<label>");
      req.label = value.replace(/_/g, " ").trim();
    } else if (key === "no-focus") {
      if (value !== undefined) throw new Error(ASIDE_USAGE);
      req.focus = false;
    } else if (key === "focus") {
      if (value !== undefined) throw new Error(ASIDE_USAGE);
      req.focus = true;
    } else {
      throw new Error(`Unknown flag --${key}. ${ASIDE_USAGE}`);
    }

    req.prompt = rest;
  }

  return req;
}

export interface AsideLaunchOptions {
  profile: string;
  cwd: string;
  sessionId: string;
  parentBlockId: string;
  model?: string;
  thinking?: string;
  placement: AsidePlacement;
  direction: AsideDirection;
  ratio?: number;
  label: string;
  focus: boolean;
  prompt?: string;
  liveContextFile?: string;
}

export function stripRexPrefix(id: string): string {
  return id.replace(/^(session|block|window):/, "");
}

/** Build the `pi` argv that runs inside the Rex aside pane. */
export function buildAsidePiArgs(opts: {
  profile: string;
  model?: string;
  thinking?: string;
  label: string;
  prompt?: string;
  liveContextFile?: string;
}): string[] {
  const args: string[] = [
    "/usr/bin/env",
    "PI_ASIDE=1",
    `PI_ASIDE_PROFILE=${opts.profile}`,
    ...(opts.liveContextFile ? [`PI_ASIDE_LIVE_FILE=${opts.liveContextFile}`] : []),
    "pi",
    "--optchat-profile",
    opts.profile,
    "--optchat-connect",
    "join",
    "--name",
    opts.label,
  ];
  if (opts.model) {
    args.push("--model", opts.model);
  }
  if (opts.thinking) {
    args.push("--thinking", opts.thinking);
  }
  if (opts.prompt && opts.prompt.trim()) {
    args.push("--", opts.prompt.trim());
  }
  return args;
}

/** Build the `rex` CLI arguments to open an aside split or tab. */
export function buildAsideRexArgs(opts: AsideLaunchOptions): string[] {
  const session = stripRexPrefix(opts.sessionId);
  const block = stripRexPrefix(opts.parentBlockId);
  const piArgs = buildAsidePiArgs({
    profile: opts.profile,
    model: opts.model,
    thinking: opts.thinking,
    label: opts.label,
    prompt: opts.prompt,
    liveContextFile: opts.liveContextFile,
  });

  if (opts.placement === "tab") {
    return [
      "window",
      "new",
      opts.label,
      "-s",
      session,
      ...(opts.focus ? [] : ["--focus=false"]),
      "--json",
      "--shell=none",
      "-c",
      opts.cwd,
      "--",
      ...piArgs,
    ];
  }

  return [
    "run",
    "-s",
    session,
    "-b",
    block,
    "--split",
    opts.direction,
    "--ratio",
    String(opts.ratio ?? DEFAULT_ASIDE_RATIO),
    "--label",
    opts.label,
    ...(opts.focus ? [] : ["--focus=false"]),
    "--json",
    "--shell=none",
    "-c",
    opts.cwd,
    "--",
    ...piArgs,
  ];
}

export interface LiveMainSnapshot {
  profile: string;
  updatedAt: number;
  streaming: boolean;
  model?: string;
  thinking?: string;
  currentPrompt?: string;
  recentTools: Array<{ name: string; status: "running" | "done" | "error"; summary?: string }>;
  lastAssistantExcerpt?: string;
}

/** Render a concise markdown/text block describing what Main is currently doing in-flight. */
export function formatLiveMainSnapshot(snap: LiveMainSnapshot): string {
  const lines: string[] = [];
  const ageSec = Math.max(0, Math.round((Date.now() - snap.updatedAt) / 1000));
  const status = snap.streaming ? "currently streaming/working" : "idle";
  const modelNote = snap.model ? ` (${snap.model}${snap.thinking ? ` · ${snap.thinking}` : ""})` : "";
  lines.push(`[Main thread live status — ${status}, updated ${ageSec}s ago${modelNote}]`);
  if (snap.currentPrompt) {
    lines.push(`Current/latest user prompt: ${snap.currentPrompt}`);
  }
  if (snap.recentTools.length > 0) {
    lines.push("Recent/in-flight tool calls in Main's current turn:");
    for (const t of snap.recentTools) {
      lines.push(`- ${t.name} [${t.status}]${t.summary ? `: ${t.summary}` : ""}`);
    }
  }
  if (snap.lastAssistantExcerpt) {
    lines.push(`Latest assistant text in Main: ${snap.lastAssistantExcerpt}`);
  }
  return lines.join("\n");
}
