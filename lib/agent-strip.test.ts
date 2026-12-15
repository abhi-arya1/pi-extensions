import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentStrip } from './agent-strip.ts';
const items = ['reader', 'review', 'docs', 'picker', 'testing', 'deploy'].map((name, i) => ({
  info: { name, status: 'running' },
  started: 0,
  activity: i === 4 ? 'waiting for input' : 'reading',
}));
test('bounded, expandable strip prioritizes blocked agents and maps click regions', () => {
  for (let w = 1; w <= 160; w++) {
    const { lines, hits } = agentStrip(items, w, 92000);
    assert.ok(lines.every((l) => l.length <= w));
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes('!'));
    if (hits.length) {
      assert.equal(hits.length, 1);
      assert.equal(hits[0].info.name, 'testing');
      assert.equal(hits[0].y, 0);
      assert.equal(lines[0].slice(hits[0].from, hits[0].to), '! testing needs input');
    }
    const open = agentStrip(items, w, 92000, undefined, true);
    assert.ok(open.lines.every(l => l.length <= w));
    assert.equal(open.hits.length, 6);
    assert.equal(open.hits[0].info.name, 'testing');
    assert.equal(open.hits[0].y, 1);
    assert.equal(open.lines.length, w >= 100 ? 4 : 7);
    assert.ok(open.hits.every(hit => hit.to <= w && hit.y < open.lines.length));
  }
  assert.deepEqual(agentStrip([], 80, 0).lines, []);
  assert.equal(agentStrip(items, 66, 92000).lines[0], '▸ 6 subagents  ! testing needs input  5 working');
  assert.equal(agentStrip(items.slice(0, 2), 66, 92000).lines[0], '▸ 2 subagents  2 working');
  const blocked = items.map(item => ({ ...item, activity: 'waiting for input' }));
  const all = agentStrip(blocked, 66, 92000);
  assert.equal(all.lines[0], '▸ 6 subagents  ! 6 need input');
  assert.deepEqual(all.hits, []);
});
