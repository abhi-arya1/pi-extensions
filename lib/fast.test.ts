import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import fastMode from '../extensions/fast.ts';

const model = { id: 'gpt-6.3-astra', provider: 'openai-codex' };
const payload = { model: model.id, reasoning: { effort: 'high' }, input: [] };

const previous = process.env.PI_CODING_AGENT_DIR;
let dir: string;
beforeEach(() => {
  const temp = join(homedir(), 'Temp');
  mkdirSync(temp, { recursive: true });
  dir = mkdtempSync(join(temp, 'pi-fast-'));
  process.env.PI_CODING_AGENT_DIR = dir;
});
afterEach(() => {
  if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previous;
  rmSync(dir, { recursive: true, force: true });
});

function setup(initial = model) {
  const events = new Map<string, Function>();
  const statuses = new Map<string, string>();
  const messages: string[] = [];
  let command!: Function;
  const ctx = {
    model: initial,
    ui: {
      setStatus(key: string, text?: string) {
        if (text) statuses.set(key, text);
        else statuses.delete(key);
      },
      notify(text: string) { messages.push(text); },
    },
  };
  fastMode({
    events: { emit(name: string, tier: string) {
      assert.equal(name, 'pi-extensions:fast-request');
      assert.equal(tier, 'priority');
    } },
    on(name: string, fn: Function) { events.set(name, fn); },
    registerCommand(name: string, spec: { handler: Function }) {
      assert.equal(name, 'fast');
      command = spec.handler;
    },
  } as any);
  const start = () => events.get('session_start')!({}, ctx);
  start();
  return {
    ctx, statuses, messages, start,
    run: (args = '') => command(args, ctx),
    request: (body: unknown = payload) => events.get('before_provider_request')!({ payload: body }, ctx),
    switchTo(next: typeof model) {
      ctx.model = next;
      events.get('model_select')!({ model: next }, ctx);
    },
  };
}

test('/fast toggles priority only, without modifying the original request or effort', async () => {
  const { run, request, statuses, messages } = setup();
  assert.equal(request(), undefined);
  await run();
  assert.equal(statuses.get('codex-fast'), 'fast');
  assert.match(messages.at(-1)!, /increased usage/);
  assert.deepEqual(request(), { ...payload, service_tier: 'priority' });
  assert.ok(!('service_tier' in payload));
  assert.equal(request({ model: 'other' }), undefined);
  await run();
  assert.equal(request(), undefined);
  assert.equal(statuses.size, 0);
});

test('/fast rejects arguments without changing priority', async () => {
  const { run, request, messages } = setup();
  for (const arg of ['on', 'off', 'status', 'invalid']) {
    await run(arg);
    assert.equal(messages.at(-1), 'Usage: /fast');
    assert.equal(request(), undefined);
  }
  await run();
  await run('off');
  assert.equal(request().service_tier, 'priority');
});

test('/fast remembers both choices across sessions and extension reloads', async () => {
  const first = setup();
  await first.run();
  first.start();
  assert.equal(first.request().service_tier, 'priority');
  const reloaded = setup();
  assert.equal(reloaded.statuses.get('codex-fast'), 'fast');
  assert.equal(reloaded.request().service_tier, 'priority');
  await reloaded.run();
  const next = setup();
  assert.equal(next.request(), undefined);
  assert.equal(next.statuses.size, 0);
});

test('other models pause priority without clearing the preference', async () => {
  await setup().run();
  for (const other of [{ ...model, provider: 'devin' }, { ...model, id: 'other' }]) {
    const { run, request, switchTo, statuses, messages } = setup(other);
    assert.equal(request(), undefined);
    assert.equal(statuses.size, 0);
    await run();
    assert.match(messages.at(-1)!, /openai-codex\/gpt-6\.3-astra/);
    switchTo(model);
    assert.equal(request().service_tier, 'priority');
    assert.equal(statuses.get('codex-fast'), 'fast');
    switchTo(other);
    assert.equal(request(), undefined);
    assert.equal(statuses.size, 0);
    switchTo(model);
    assert.equal(request().service_tier, 'priority');
  }
});

test('a failed save leaves priority off and warns the user', async () => {
  const { run, request, statuses, messages } = setup();
  rmSync(process.env.PI_CODING_AGENT_DIR!, { recursive: true });
  await run();
  assert.equal(request(), undefined);
  assert.equal(statuses.size, 0);
  assert.match(messages.at(-1)!, /Could not save preference/);
});
