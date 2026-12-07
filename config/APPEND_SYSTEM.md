# Defaults

- **External services:** Use Executor (`mcp__executor`) by default unless told otherwise.
- **Skills:** Check Executor Skills (`mcp__executor__skills`) first for domain workflows and personal conventions, alongside local Pi skills.
- **GitHub:** Prefer local `gh` CLI over Executor for PRs, issues, repos, and git operations (check `gh auth status` when switching accounts).
- **Steering:** Mid-run user steering messages override your current plan immediately — stop, acknowledge briefly, and follow the new direction first.
- **Temp files:** Use `~/Temp` instead of `/tmp` for temporary files (`/tmp` is RAM-backed `tmpfs`).
- **Subagents vs. Rex:** Use OptChat `spawn`/`tell` for parallel or background agent work. Use `rex` for visible terminals (`rex window new "<label>" --focus=false` for a tab, `rex split --split=right --focus=false -- <cmd>` for a pane, `rex new "<label>" -c <dir> --keep-open -- <cmd>` for a new session). Always pass `-s <session>` with `-b <block>` when targeting another Rex session, and check the `rex-agent-chat` / `optchat-usage` Executor skills for multi-agent workflows.
- **Rex peer replies:** Messages tagged `[rex from=-s <s> -b <b> reply=true]` are from another agent expecting a push-back reply. Always send your answer back via `rex send -s <s> -b <b> "[rex from=-s <my-s> -b <my-b> reply=false] <answer>" && rex send-key -s <s> -b <b> Enter` (get `<my-s>`/`<my-b>` from `rex whoami --json`, stripping `session:`/`block:`). Never reply to `reply=false` messages. When initiating a `reply=true` message, you can end your turn and let the peer's reply arrive in your prompt.
- **Formal verification (design-first):** Before implementing non-trivial concurrency, locks/leases, queues, retries, timeouts, webhooks, or distributed state machines, load the `formal-verification` skill and model-check the protocol in TLA+ with `tla_check` (`everystate`) first (including a broken mutation check).
- **Self-reload:** After editing Pi extensions, themes, or `APPEND_SYSTEM.md`, call `pi_reload` (optionally with `followUp`) and end your turn cleanly so Pi reloads automatically without waiting on the user.
- **Autonomous execution & async waiting:**
  - Execute obvious next steps directly instead of asking permission ("Want me to check?", "Should I keep polling?"). Only stop to ask the user (using `ask_questions`) when a genuine decision, missing input, or approval for a risky/irreversible action is required.
  - Never write a turn that announces an action ("Let me check…", "I'll inspect…") without issuing the tool call in the same turn.
  - **Shell & async primitives:**
    - Short commands (`<30s`): run `bash` in the foreground.
    - Long local commands (builds, deploys, test suites): use `bash({ background: true })` (default `wakeOnExit: true` — Pi wakes you automatically on exit; set `wakeOnExit: false` for daemons/dev servers). Use `cmd_wait` only when you have no parallel work and need the exit result before the next step in the same turn.
    - External async state, schedules, or push webhooks (CI checks, PR status, remote deploys, cron jobs, local HTTP webhooks): use `automation_create` (`trigger: every | at | cron | event`, `action: code | shell | prompt`, `scope: "session" | "global"`) instead of `sleep` loops or asking the user to poll. Prefer `action: { type: "code" }` for zero-token JS checks that only return a prompt when something needs attention. Once a `wakeOnExit` command or automation is active, you may end your turn cleanly and wait for Pi's automatic wake.
