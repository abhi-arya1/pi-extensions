import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerRecovery, SUPPORTED_VERSIONS } from '../extensions/codex-recovery.ts';

const model = { provider: 'openai-codex', api: 'openai-codex-responses' };

function fixture(available = true) {
  let time = 0;
  let request!: Function;
  const resets: string[] = [];
  const fallback = new Map<string, number>();
  const codex = {
    getOpenAICodexWebSocketDebugStats(id: string) {
      return { websocketFallbackActive: fallback.has(id), sseFallbacks: fallback.get(id) ?? 0 };
    },
    resetOpenAICodexWebSocketDebugStats(id: string) {
      assert.ok(id);
      resets.push(id);
      fallback.delete(id);
    },
  };
  registerRecovery({
    on(name: string, fn: Function) {
      assert.equal(name, 'before_provider_request');
      request = fn;
    },
  } as any, () => available ? codex : undefined, () => time);
  return {
    fallback, resets,
    send(at: number, id = 'one', selected = model) {
      time = at;
      const payload = Object.freeze({ service_tier: 'priority', input: [] });
      assert.equal(request({ payload }, { model: selected, sessionManager: { getSessionId: () => id } }), undefined);
    },
  };
}

test('a dropped stream gets a fresh attempt on the next request, not a replay', () => {
  const f = fixture();
  f.send(0);
  assert.deepEqual(f.resets, []);
  f.fallback.set('one', 0);
  f.send(1);
  f.send(2);
  assert.deepEqual(f.resets, ['one']);
  f.fallback.set('one', 0);
  f.send(10);
  f.send(300000);
  assert.deepEqual(f.resets, ['one']);
  f.send(300001);
  assert.deepEqual(f.resets, ['one', 'one']);
});

test('blocked handshakes keep HTTP for a minute, then back off independently per session', () => {
  const f = fixture();
  f.fallback.set('one', 1);
  f.send(0);
  f.send(59999);
  assert.deepEqual(f.resets, []);
  f.send(60000);
  f.fallback.set('one', 1);
  f.fallback.set('two', 0);
  f.send(60001, 'two');
  f.send(359999);
  assert.deepEqual(f.resets, ['one', 'two']);
  f.send(360000);
  assert.deepEqual(f.resets, ['one', 'two', 'one']);
});

test('supported Pi versions include 1.10.0, 1.11.0, and 1.12.0', () => {
  assert.ok(SUPPORTED_VERSIONS.has('1.10.0'));
  assert.ok(SUPPORTED_VERSIONS.has('1.11.0'));
  assert.ok(SUPPORTED_VERSIONS.has('1.12.0'));
});

test('skip other providers, missing IDs and unsupported Pi builds', () => {
  const f = fixture();
  f.fallback.set('', 0);
  f.fallback.set('one', 0);
  f.send(0, '');
  f.send(0, 'one', { ...model, provider: 'another' });
  f.send(0, 'one', { ...model, api: 'another' });
  assert.deepEqual(f.resets, []);
  const unsupported = fixture(false);
  unsupported.fallback.set('one', 0);
  unsupported.send(0);
  assert.deepEqual(unsupported.resets, []);
});
