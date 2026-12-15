import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { agentStrip } from '../lib/agent-strip.ts';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createConnection, createServer, type Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { aborted, promisify } from 'node:util';
import { formatSubagentReply } from '../lib/subagent-artifacts.ts';

const run = promisify(execFile);
const placements = ['tab', 'split', 'background'];
const directions = ['right', 'left', 'above', 'below'];
const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const namespace = {
  name: 'subagents',
  description:
    'Delegate independent tasks in named Rex tabs. Each has fresh context and reports back automatically.',
};
type Request = {
  task: string;
  name?: string;
  placement?: string;
  direction?: string;
  model?: string;
  thinking?: string;
  keepOpen?: boolean;
};
type Outcome = 'finished' | 'failed' | 'aborted';
function isOutcome(status: unknown): status is Outcome {
  return status === 'finished' || status === 'failed' || status === 'aborted';
}
type Identity = { id: string; name: string; placement: string };
type Pane = { session?: string; block?: string };
type Status = Identity & Pane & {
  status: 'starting' | 'running' | Outcome | 'stopped' | 'closed' | 'disconnected';
};
const activities = [
  'running',
  'reading',
  'editing',
  'shell',
  'using tools',
  'waiting for input',
  'research',
  'office',
  'pdf',
] as const;
type Activity = (typeof activities)[number];
function toolActivity(name: string): Activity {
  if (['read', 'grep', 'find', 'ls'].includes(name)) return 'reading';
  if (['edit', 'write'].includes(name)) return 'editing';
  if (name.startsWith('web__')) return 'research';
  if (name.startsWith('pdf__')) return 'pdf';
  if (name.startsWith('office__') || name.startsWith('mcp__reducto_office__')) return 'office';
  if (name === 'bash') return 'shell';
  return 'using tools';
}
// Closing waits for the child's decision. Only a confirmed close permits a resume.
type JobState =
  | { kind: Status['status'] | 'resumable' }
  | { kind: 'closing'; done: Promise<void>; finish(next: 'finished' | 'resumable' | 'closed'): void };
type Job = {
  pane: Pane;
  state: JobState;
  launch: Identity & {
    cwd: string;
    model: string;
    thinking: string;
    direction: string;
    sessionId: string;
    keepOpen: boolean;
  };
  turn: number;
  started: number;
  activity: Activity;
  socket?: Socket;
  launching?: Promise<void>;
  startTimer?: NodeJS.Timeout;
  queue: string[];
  dispose: () => void;
};
function snapshot({ launch, pane, state }: Job): Status {
  const { id, name, placement } = launch;
  // Internal close negotiation is not a new public result.
  if (state.kind === 'resumable') return { id, name, placement, status: 'finished' };
  const status = state.kind === 'closing' ? 'finished' : state.kind;
  return { id, name, placement, status, ...pane };
}
const isActive = ({ state }: Job) => state.kind === 'starting' || state.kind === 'running';

function beginClose(job: Job, socket: Socket) {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(() => socket.destroy(), 5000);
  job.state = {
    kind: 'closing',
    done: promise,
    finish(next) {
      clearTimeout(timer);
      job.state = { kind: next };
      resolve();
    },
  };
}

const strip = (id: string) => id.replace(/^(session|block):/, '');
const rex = async (args: string[], signal?: AbortSignal) =>
  (await run('rex', args, { timeout: 12000, signal })).stdout.trim();
function receive(socket: Socket, accept: (message: any) => void) {
  socket.on('error', () => socket.destroy());
  const lines = createInterface({ input: socket });
  lines.on('error', () => socket.destroy());
  lines.on('line', (line) => {
    try {
      accept(JSON.parse(line));
    } catch {
      socket.destroy();
    }
  });
}

// Only an explicitly launched child connects. Do not pass its channel to shell commands.
function child(pi: ExtensionAPI, path: string) {
  delete process.env.PI_REX_AGENT_SOCKET;
  let socket: Socket | undefined;
  let delegatedTurn: number | undefined;
  let running = false;
  function acknowledgeStart() {
    if (delegatedTurn !== undefined && socket?.writable)
      socket.write(JSON.stringify({ started: delegatedTurn }) + '\n');
  }
  let human = false;
  let pending: { turn: number; acknowledge(close: boolean): void } | undefined;
  const interacted = () => {
    human = true;
  };
  pi.on('input', ({ source }) => {
    if (source !== 'extension') interacted();
  });
  pi.on('user_bash', interacted);
  let final = '',
    failed = false;
  pi.on('session_start', (_, ctx) => {
    if (socket) return;
    socket = createConnection(path);
    socket.once('close', () => pending?.acknowledge(false));
    receive(socket, (msg) => {
      if (msg.ack !== undefined) {
        if (pending && pending.turn === msg.ack) pending.acknowledge(msg.close === true);
        return;
      }
      pending?.acknowledge(false);
      if (msg.stop) {
        ctx.abort();
        ctx.shutdown();
        return;
      }
      if (typeof msg.task !== 'string') return;
      delegatedTurn = msg.turn;
      const dispatch = () => {
        if (delegatedTurn !== msg.turn) return;
        pi.sendUserMessage(msg.task, { deliverAs: 'steer' });
        // Steering an existing run won't emit another agent_start.
        if (running) acknowledgeStart();
      };
      // If OptChat is active in this child (optchat-session bound a profile in session_start),
      // wait briefly for pi-optchat (which loads after user extensions) to open the profile
      // and create windows.sock before dispatching the first user message.
      const boundOptchat = (() => {
        const entries = ctx.sessionManager?.getEntries?.() ?? [];
        for (let i = entries.length - 1; i >= 0; i--) {
          const e = entries[i] as any;
          if (e?.type === 'custom' && e?.customType === 'optchat.profile' && typeof e?.data?.name === 'string') {
            return e.data.name as string;
          }
        }
        return undefined;
      })();
      if (boundOptchat && !running) {
        const optHome = resolve(process.env.OPTCHAT_HOME ?? join(homedir(), '.optchat'));
        const readySock = join(optHome, 'profiles', boundOptchat, 'windows.sock');
        if (!existsSync(readySock)) {
          const deadline = Date.now() + 5000;
          const poll = setInterval(() => {
            if (delegatedTurn !== msg.turn) {
              clearInterval(poll);
              return;
            }
            if (existsSync(readySock) || Date.now() >= deadline) {
              clearInterval(poll);
              // Give pi-optchat one tick after serveWindows() to finish assigning `active`.
              setTimeout(dispatch, 30).unref?.();
            }
          }, 25);
          poll.unref?.();
          return;
        }
      }
      dispatch();
    });
  });
  // Nested and parallel tools can finish out of order. Only send a change of label.
  const tools = new Map<string, Activity>();
  let last: Activity = 'running';
  let prompts = 0;
  function progress() {
    const activity = prompts > 0 ? 'waiting for input' : ([...tools.values()].at(-1) ?? 'running');
    if (activity === last || delegatedTurn === undefined || !socket?.writable) return;
    last = activity;
    socket.write(JSON.stringify({ activity }) + '\n');
  }
  pi.on('ui_prompt_start', () => {
    interacted();
    prompts++;
    progress();
  });
  pi.on('ui_prompt_end', () => {
    prompts = Math.max(0, prompts - 1);
    progress();
  });
  pi.on('tool_execution_start', ({ toolCallId, toolName }) => {
    if (delegatedTurn === undefined) return;
    tools.set(toolCallId, toolActivity(toolName));
    progress();
  });
  pi.on('tool_execution_end', ({ toolCallId }) => {
    if (tools.delete(toolCallId)) progress();
  });
  pi.on('agent_start', () => {
    running = true;
    acknowledgeStart();
    final = '';
    failed = false;
  });
  pi.on('message_end', ({ message }) => {
    if (message.role !== 'assistant') return;
    final = message.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
    failed = message.stopReason !== 'stop';
  });
  pi.on('agent_settled', async ({ aborted }, ctx) => {
    running = false;
    if (delegatedTurn === undefined || !socket?.writable) return;
    const turn = delegatedTurn;
    delegatedTurn = undefined;
    tools.clear();
    last = 'running';
    const status = aborted ? 'aborted' : failed ? 'failed' : 'finished';
    const reply = formatSubagentReply(final);
    const file = ctx.sessionManager.getSessionFile();
    const complete = status === 'finished' && final.trim() && reply.status !== 'truncated';
    const saved =
      complete && !human && file && existsSync(file) ? ctx.sessionManager.getSessionId() : undefined;
    socket.write(JSON.stringify({ status, text: reply.text, turn, saved }) + '\n');
    if (!saved) return;

    // Never retire a pane on a lost acknowledgement or a new task.
    const { promise, resolve } = Promise.withResolvers<boolean>();
    pending = { turn, acknowledge: resolve };
    const timer = setTimeout(() => resolve(false), 2000);
    const accepted = await promise;
    clearTimeout(timer);
    if (pending.turn === turn) pending = undefined;
    if (!socket.writable) return;
    const closing =
      accepted &&
      !human &&
      delegatedTurn === undefined &&
      ctx.isIdle() &&
      !ctx.hasPendingMessages() &&
      !ctx.ui.getEditorText() &&
      ctx.sessionManager.getSessionFile() === file &&
      !!file &&
      existsSync(file);
    socket.write(JSON.stringify({ closing, turn }) + '\n');
    if (closing) ctx.shutdown();
  });
  pi.on('session_shutdown', () => {
    socket?.end();
  });
}

export function parseAgentCommand(line: string): Request {
  const req: Request = { task: line.trim() };
  while (req.task.startsWith('--')) {
    const [flag, ...rest] = req.task.split(/\s+/);
    if (flag === '--') {
      req.task = rest.join(' ');
      break;
    }
    const [key, value] = flag.slice(2).split('=');
    if (flag === '--keep-open') req.keepOpen = true;
    else if (key === 'name' && value && !req.name) req.name = value.replace(/_/g, ' ');
    else {
      if (!placements.includes(key) || req.placement)
        throw Error('Use /agent [--name=Task_title] [--keep-open] [--tab | --split=right | --background] task');
      req.placement = key;
      if (value) req.direction = value;
    }
    req.task = req.task.slice(flag.length).trim();
  }
  return req;
}

export default function register(pi: ExtensionAPI) {
  if (process.env.PI_REX_AGENT_SOCKET) return child(pi, process.env.PI_REX_AGENT_SOCKET);
  if (process.env.PI_REX_CHILD === '1') return;
  const jobs = new Map<string, Job>();
  let serial = 0;
  let ui: ExtensionContext['ui'] | undefined;
  let redraw: (() => void) | undefined;
  const activeJobs = () => [...jobs.values()].filter(isActive);
  const focus = (info: Pane) => rex(['block', 'focus', '-s', info.session!, info.block!]);
  function refresh() {
    if (!ui) return;
    if (!activeJobs().length) {
      if (redraw) ui.setWidget('rex-agents', undefined);
      return;
    }
    if (redraw) return redraw();
    ui.setWidget(
      'rex-agents',
      (tui, theme) => {
        redraw = () => tui.requestRender();
        const ticker = setInterval(redraw, 1000);
        ticker.unref();
        let hits: { y: number; from: number; to: number; info: Status }[] = [];
        let expanded = false,
          grouped = false;
        return {
          dispose() {
            clearInterval(ticker);
            redraw = undefined;
          },
          invalidate() {},
          handleMouse(event) {
            if (event.button !== 'left') return;
            const info = hits.find(
              ({ y, from, to }) => event.y === y && event.x >= from && event.x < to,
            )?.info;
            if (!info && grouped && event.y === 0) {
              if (event.type === 'click') {
                expanded = !expanded;
                tui.requestRender();
              }
              return { handled: true };
            }
            if (!info?.session || !info.block) return;
            if (event.type === 'press') return { handled: true };
            if (event.type !== 'click') return;
            void focus(info).catch((err) => ui?.notify(String(err), 'error'));
            return { handled: true };
          },
          render(width) {
            const active = activeJobs().map((job) => ({
              info: snapshot(job),
              started: job.started,
              activity: job.activity,
            }));
            grouped = active.length > 1;
            if (!grouped) expanded = false;
            const view = agentStrip(active, width, Date.now(), theme, expanded);
            hits = view.hits;
            return view.lines;
          },
        };
      },
      { placement: 'aboveEditor' },
    );
  }
  const list = () => Array.from(jobs.values(), snapshot);
  function lookup(id: string) {
    const job = jobs.get(id) ?? [...jobs.values()].find((j) => j.launch.name === id);
    if (!job) throw Error('Unknown agent: ' + id);
    return job;
  }
  async function dispatch(
    id: string,
    command: { task: string } | { stop: true },
    signal?: AbortSignal,
  ): Promise<Status> {
    signal?.throwIfAborted();
    let job = lookup(id);
    if ('task' in command && !command.task.trim()) throw Error('Empty message');

    // A concurrent send may be replacing the pane. Don't queue work on a launch that can still abort.
    for (;;) {
      const done = job.state.kind === 'closing' ? job.state.done : 'task' in command && job.launching;
      if (!done) break;
      await (signal ? Promise.race([done, aborted(signal, done)]) : done);
      signal?.throwIfAborted();
      job = lookup(id);
    }
    const { kind } = job.state;
    if (kind === 'resumable' && 'task' in command) return launch(job.launch, command.task, signal, job);
    if (!isActive(job) && !isOutcome(kind)) throw Error('Agent is no longer connected');

    let data: string;
    if ('stop' in command) {
      job.state = { kind: 'stopped' };
      job.queue = [];
      data = JSON.stringify(command) + '\n';
    } else {
      if (isOutcome(kind)) {
        job.started = Date.now();
        job.activity = 'running';
      }
      job.state = { kind: 'running' };
      data = JSON.stringify({ task: command.task, turn: ++job.turn }) + '\n';
    }
    job.queue.push(data);
    flush(job);
    refresh();
    return snapshot(job);
  }
  async function spawn(req: Request, ctx: ExtensionContext, signal?: AbortSignal) {
    const placement = req.placement ?? process.env.PI_AGENT_PLACEMENT ?? 'tab';
    const direction = req.direction ?? 'right';
    const thinking = req.thinking ?? pi.getThinkingLevel();
    const model =
      req.model ??
      (ctx.model?.provider && ctx.model.id ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
    if (!req.task.trim() || !model || model.startsWith('-')) throw Error('Provide a task and select a model');
    if (
      !placements.includes(placement) ||
      !directions.includes(direction) ||
      (req.direction && placement !== 'split') ||
      !levels.includes(thinking)
    )
      throw Error('Invalid placement, direction or thinking level');
    const id = `a${++serial}`,
      name = req.name === undefined ? `Agent ${id}` : req.name.trim().replace(/ +/g, ' ');
    if (
      !/^[a-zA-Z0-9][\w .&+-]{0,47}$/.test(name) ||
      /^a\d+$/i.test(name) ||
      list().some((j) => j.name.toLowerCase() === name.toLowerCase())
    )
      throw Error('Use a unique short task title like "Context recovery" (1–48 ASCII characters; aN is reserved)');
    if (ctx.hasUI) ui = ctx.ui;
    return launch(
      {
        id,
        name,
        placement,
        cwd: ctx.cwd,
        model,
        thinking,
        direction,
        sessionId: randomUUID(),
        keepOpen: !!req.keepOpen,
      },
      req.task,
      signal,
    );
  }
  function report(job: Job, status: Outcome | 'disconnected', text: string) {
    const { id, name } = job.launch;
    refresh();
    pi.sendMessage(
      {
        customType: 'rex-agent-result',
        display: true,
        content: `[Subagent ${name}: ${status}]\n${text || 'No final text.'}`,
        details: { id, status },
      },
      { triggerTurn: true, deliverAs: 'followUp' },
    );
  }
  function clearStartTimer(job: Job) {
    clearTimeout(job.startTimer);
    delete job.startTimer;
  }
  function flush(job: Job) {
    // A child can connect before Rex returns. Don't deliver a cancelled launch.
    if (job.launching || !job.socket?.writable || !job.queue.length) return;
    for (const data of job.queue) job.socket.write(data);
    job.queue = [];
    clearStartTimer(job);
    if (!isActive(job)) return;
    job.startTimer = setTimeout(() => {
      delete job.startTimer;
      job.state = { kind: 'failed' };
      report(job, 'failed', 'Child did not start the prompt within 60 seconds. Check the Rex pane for errors.');
    }, 60000);
  }
  function disconnect(job: Job, reason: string) {
    clearStartTimer(job);
    if (job.state.kind === 'closing') return job.state.finish('closed');
    if (jobs.get(job.launch.id) !== job) return;
    if (isActive(job)) {
      job.state = { kind: 'disconnected' };
      report(job, 'disconnected', reason);
    } else if (isOutcome(job.state.kind)) {
      job.state = { kind: 'closed' };
    }
  }
  function connect(job: Job, socket: Socket) {
    job.socket = socket;
    if (job.state.kind !== 'stopped') job.state = { kind: 'running' };
    refresh();
    socket.once('close', () => disconnect(job, 'Child closed before returning a result.'));
    receive(socket, (msg) => {
      if (jobs.get(job.launch.id) !== job) return;
      if (job.state.kind === 'closing') {
        if (msg.turn === job.turn && typeof msg.closing === 'boolean')
          job.state.finish(msg.closing ? 'resumable' : 'finished');
        return;
      }
      if (job.state.kind !== 'running') return;
      if (msg.started === job.turn) clearStartTimer(job);
      if (activities.includes(msg.activity)) {
        job.activity = msg.activity;
        refresh();
      }
      if (msg.turn !== job.turn || typeof msg.text !== 'string' || !isOutcome(msg.status)) return;

      clearStartTimer(job);
      const close = !job.launch.keepOpen && msg.status === 'finished' && msg.saved === job.launch.sessionId;
      // Block racing sends before publishing the result, but never ack a failed delivery.
      if (close) beginClose(job, socket);
      else job.state = { kind: msg.status };
      report(job, msg.status, msg.text);
      if (msg.saved) socket.write(JSON.stringify({ ack: msg.turn, close }) + '\n');
    });
    flush(job);
  }
  async function launch(config: Job['launch'], task: string, signal?: AbortSignal, resume?: Job) {
    signal?.throwIfAborted();
    const { id, name, placement, cwd, model, thinking, direction, sessionId } = config;
    const pane: Pane = {};
    const dir = mkdtempSync(join(process.env.XDG_RUNTIME_DIR || tmpdir(), 'pi-agent-'));
    const path = join(dir, 'control.sock');
    const server = createServer();
    const removeSocket = () => rmSync(dir, { recursive: true, force: true });
    process.once('exit', removeSocket);
    const cleanup = () => {
      clearTimeout(timer);
      process.off('exit', removeSocket);
      server.close();
      removeSocket();
    };
    const launched = Promise.withResolvers<void>();
    const job: Job = {
      started: Date.now(),
      activity: 'running',
      pane,
      state: { kind: 'starting' },
      launch: config,
      launching: launched.promise,
      turn: 1,
      queue: [JSON.stringify({ task, turn: 1 }) + '\n'],
      dispose() {
        clearStartTimer(job);
        cleanup();
        job.socket?.destroy();
      },
    };
    jobs.set(id, job);
    const timer = setTimeout(() => {
      cleanup();
      disconnect(job, 'Child did not connect within 60 seconds. Check Rex.');
    }, 60000);
    server.once('connection', (socket) => {
      cleanup();
      connect(job, socket);
    });
    try {
      refresh();
      await new Promise<void>((ok, fail) => {
        server.once('error', fail);
        server.listen(path, ok);
      });
      signal?.throwIfAborted();
      const opts = [
        '--json',
        '--shell=none',
        '-c',
        cwd,
        '--',
        '/usr/bin/env',
        `PI_REX_AGENT_SOCKET=${path}`,
        'PI_REX_CHILD=1',
        'pi',
        resume ? '--session' : '--session-id',
        sessionId,
        '--model',
        model,
        '--thinking',
        thinking,
      ];
      if (placement === 'background') {
        const result = JSON.parse(
          await rex(['new', `pi-${name.replace(/[^\w.-]+/g, '-')}-${randomUUID().slice(0, 6)}`, ...opts], signal),
        );
        pane.session = strip(result.session_id);
        pane.block = strip(result.initial_windows[0].block_ids[0]);
      } else {
        const here = JSON.parse(await rex(['whoami', '--json'], signal));
        signal?.throwIfAborted();
        if (!here.session_id || !here.block_id) throw Error('Run Pi in Rex or choose background');
        pane.session = strip(here.session_id);
        // rex run --label names a block, not the tab in the sidebar.
        const target = placement === 'split'
          ? ['run', '-s', pane.session, '-b', strip(here.block_id), '--split', direction, '--label', name]
          : ['window', 'new', name, '-s', pane.session];
        const result = JSON.parse(await rex([...target, '--focus=false', ...opts], signal));
        pane.block = strip(result.block_ids[0]);
      }
      signal?.throwIfAborted();
      delete job.launching;
      flush(job);
      return snapshot(job);
    } catch (e) {
      if (jobs.get(id) === job) {
        if (resume) jobs.set(id, resume);
        else jobs.delete(id);
      }
      job.dispose();
      refresh();
      throw e;
    } finally {
      launched.resolve();
    }
  }
  pi.on('session_shutdown', () => {
    const active = [...jobs.values()];
    jobs.clear();
    refresh();
    ui = undefined;
    for (const job of active) job.dispose();
  });
  const common = { namespace, exposure: 'codemode' as const, outputSchema: Type.Unknown() };
  const output = (value: Status | Status[]) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    structuredContent: value,
    details: undefined,
  });
  const id = Type.String({ description: 'Agent ID or name' });
  pi.registerTool({
    ...common,
    name: 'subagents__spawn',
    label: 'Spawn agent',
    description:
      'Start Pi in an unfocused tab in this Rex session, sharing the directory but not history. Returns immediately. Successful tabs close after reporting; send resumes them.',
    parameters: Type.Object({
      task: Type.String(),
      keepOpen: Type.Optional(Type.Boolean({ description: 'Leave the pane open after success' })),
      name: Type.String({
        description: 'Unique, human-readable tab title: 2-4 words naming the work, e.g. "Context recovery" or "PDF citations". No IDs, generic roles, or secrets.',
        minLength: 1,
        maxLength: 48,
      }),
      placement: Type.Optional(Type.String({ enum: ['tab', 'split'], description: 'Default: a new tab. Split only when requested.' })),
      direction: Type.Optional(Type.String({ enum: directions })),
      model: Type.Optional(Type.String({ description: 'provider/model' })),
      thinking: Type.Optional(Type.String({ enum: levels })),
    }),
    async execute(_id, args, signal, _update, ctx) {
      if (!args.name?.trim() || args.placement === 'background')
        throw Error('Give the agent a task title and choose a tab or split.');
      return output(await spawn(args, ctx, signal));
    },
  });
  pi.registerTool({
    ...common,
    name: 'subagents__list',
    label: 'List agents',
    description: 'List children and their Rex locations.',
    parameters: Type.Object({}),
    async execute() {
      return output(list());
    },
  });
  pi.registerTool({
    ...common,
    name: 'subagents__send',
    label: 'Message agent',
    description: 'Steer a running child or continue a finished one.',
    parameters: Type.Object({ id, message: Type.String() }),
    async execute(_, args, signal) {
      return output(await dispatch(args.id, { task: args.message }, signal));
    },
  });
  pi.registerTool({
    ...common,
    name: 'subagents__stop',
    label: 'Stop agent',
    description: 'Request cancellation and close the child Pi.',
    parameters: Type.Object({ id }),
    async execute(_, args, signal) {
      return output(await dispatch(args.id, { stop: true }, signal));
    },
  });
  pi.registerCommand('agent', {
    description: '[--name=Task_title] [--keep-open] [--tab | --split=right | --background] task',
    async handler(args, ctx) {
      const job = await spawn(parseAgentCommand(args), ctx);
      ctx.ui.notify(`Started ${job.name} (${job.id}, ${job.placement})`, 'info');
    },
  });
  pi.registerCommand('agents', {
    description: 'List agents or send, focus, stop by name or ID',
    async handler(args, ctx) {
      const [action, id, ...rest] = args.trim().split(/\s+/);
      if (!action) {
        ctx.ui.notify(
          list()
            .map((j) => `${j.id}  ${j.name}  ${j.status}  ${j.placement}  ${j.session ?? ''}`)
            .join('\n') || 'No agents',
          'info',
        );
        return;
      }
      const j = snapshot(lookup(id));
      if (action === 'send') await dispatch(id, { task: rest.join(' ') });
      else if (action === 'stop') await dispatch(id, { stop: true });
      else if (action === 'focus' && j.session && j.block) await focus(j);
      else throw Error('Use /agents [send ID message | stop ID | focus ID]');
    },
  });
}
