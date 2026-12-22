# pi-extensions

Portable Pi coding agent environment — custom extensions, theme, config templates, and bootstrap script so any machine can run the exact same Pi setup and iterate on it directly from git.

![Pi demo screenshot](assets/demo.png)

## What's inside

```text
.
├── extensions/
│   ├── tui-turbo.ts         # Incremental TUI rendering, O(log N) mouse dispatch, and virtualized resize for long threads
│   ├── bash-plus.ts         # Background bash commands (Alt+B / background: true), auto-wake on exit, 120s default timeout, cmd tool
│   ├── automations.ts       # Zero-token background automations (every / at / cron / local HTTP webhook -> JS / shell / prompt)
│   ├── autonomy.ts          # Classifier-gated autonomy monitor that nudges the agent when it stops mid-task or announces without acting
│   ├── goal.ts              # Autonomous /goal loop with time/cost/context/token budgets and verifier gates
│   ├── interrupt-send.ts    # Ctrl+Enter to background running bash, interrupt the agent, and immediately send the next queued message
│   ├── secrets.ts           # /secret one-off in-RAM secret brokering (secret tool) with automatic redaction
│   ├── tla.ts               # Native TLA+ model checking (everystate) with state-diffed counterexamples, mutation matrices, and trace conformance
│   ├── self-reload.ts       # pi_reload tool so the agent can reload its own session cleanly after editing extensions/themes/config
│   ├── compact-ui.ts        # Compact tool rendering, codemode // activity labels, /latency, opt-in /postmortem, thought previews, /clear
│   ├── rex-agents.ts        # Visible named Rex tab/split subagents (tools.subagents.*), /agent & /agents, status strip, 6KB reply overflow
│   ├── session-basics.ts    # Linux Rex OSC52 clipboard, NUL-byte bash guard, on-demand find_skills, 1-line <codemode> signature condensing
│   ├── codex-recovery.ts    # Auto-recovers Pi 1.10 Codex WebSocket fallback after cooldown
│   ├── fast.ts              # /fast priority service-tier toggle for GPT-6.3 Astra
│   ├── rename.ts            # /rename alias for Pi's built-in /name command
│   ├── optchat-session.ts   # Per-session OptChat profiles, right-aligned compact footer stats, native compaction events
│   ├── optchat-viewer.ts    # Read-only OptChat memory timeline overlay (click footer `mem` or `/mem`)
│   ├── meter.ts             # Read-only session_state tool & /meter command (context, cost, cache, OptChat stats)
│   ├── probe.ts             # Copy-on-write KV-cached side-branch probe tool for noisy log/codebase scans
│   ├── pi-web.ts            # Local Exa/Devin web search + local webpage reader (tools.web.search/open)
│   ├── statusbar.ts         # Persistent multi-step task progress widget with ETA
│   ├── prompt-stash.ts      # Native prompt editor: '>' idle caret, inline spinner, persisted interactive stash picker ('≡' badge), compaction border
│   ├── ask-questions.ts     # Restyled interactive structured-question TUI (forked from pi-questions)
│   ├── inline-slash.ts      # Inline `/skill:...` autocomplete & expansion at any point in a prompt
│   ├── mcp-skills.ts        # Syncs MCP Skills (`io.modelcontextprotocol/skills`) into Pi's native skill system & `/skill:` commands
│   └── rex-resume.ts        # OSC 7577 Program Resume reporter so Rex automatically resumes Pi sessions across restarts
├── lib/                     # Pure core modules & unit/integration tests
├── scripts/
│   └── check.sh             # Offline verification harness (sandboxed HOME, node --test, extension import smoke, manifest parity, transpile)
├── specs/                   # TLA+ protocol specs & broken-mutation configs (AutomationProtocol.tla)
├── themes/
│   └── clean-dark.json      # Ghostty/Rex-inspired dark theme with charcoal surfaces and crisp primaries
├── config/
│   ├── APPEND_SYSTEM.md     # Global system prompt addendum (codemode-only, Rex/OptChat subagents, async primitives, TLA+, self-reload)
│   ├── web-search.json      # pi-web-access routing (free Exa default + OpenRouter Responses fallback, no secrets)
│   ├── settings.json        # Portable Pi settings (packages, theme, codemode: only, steering: all, compaction)
│   ├── mcp.json             # Global MCP server template (replace placeholder URL with your MCP endpoint)
│   └── models.json          # Local model provider definitions (llama-cpp)
├── package.json             # Pi package manifest (so this repo is also installable as a Pi package)
└── install.sh               # Idempotent symlink + config-merge bootstrapper
```

## Setup on a new machine

```bash
git clone https://github.com/abhi-arya1/pi-extensions.git ~/Code/pi-extensions
cd ~/Code/pi-extensions
./install.sh
pi update --extensions   # installs external packages from settings.json
```

Then authenticate your providers/MCP as needed (`~/.pi/agent/auth.json` and `~/.pi/agent/mcp-auth.json` are intentionally never tracked in git), and update `~/.pi/agent/mcp.json` if you use an MCP server.

## Running checks

```bash
npm run check            # sandboxed HOME: node --test, 25 extension import smokes, manifest parity, TS transpile
npm test                 # unit & integration tests only
```

## Iterating locally

`install.sh` symlinks `extensions/*.ts` and `themes/*.json` into `~/.pi/agent/`. Edit files right in `~/Code/pi-extensions`, run `/reload` in Pi, and commit/push when happy.

## Using as a Pi package (optional)

Because `package.json` declares the `pi` manifest, you can also install just the extensions + theme directly via:

```bash
pi install git:github.com/abhi-arya1/pi-extensions
```
