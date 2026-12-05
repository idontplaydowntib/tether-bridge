import test from 'node:test';
import assert from 'node:assert/strict';
import { contextFill } from '../lib/claude-runner.mjs';
import { activity, makeBridge, makeSetup, records } from './helpers.mjs';

test('contextFill adds the three input counters and uses the smallest context window', () => {
  assert.deepEqual(contextFill({ usage: { input_tokens: 2, cache_creation_input_tokens: 43123, cache_read_input_tokens: 10 }, modelUsage: { a: { contextWindow: 1_000_000 }, b: { contextWindow: 200_000 } } }), { contextTokens: 43135, contextWindow: 200_000 });
  assert.deepEqual(contextFill({}), { contextTokens: null, contextWindow: null });
  assert.deepEqual(contextFill({ usage: { input_tokens: -5, cache_read_input_tokens: 'x' } }), { contextTokens: 0, contextWindow: null });
});

test('a thread over the rollover line gets a handoff, then continues in a fresh session that carries it', async t => {
  const setup = makeSetup(t);
  const bridge = makeBridge(t, setup);
  const first = bridge.send({ message: 'FAKE:BIG please review module A' });
  await bridge.read({ threadId: first.threadId, waitSeconds: 20 });
  let runs = records(setup);
  assert.equal(runs.length, 2, 'the reply run plus one handoff run');
  assert.match(runs[1].stdin, /^Write a handoff summary/);
  assert.ok(runs[1].argv.includes('--resume'), 'the handoff is asked of the session that holds the context');
  const rollover = activity(setup).find(e => e.event === 'context-rollover');
  assert.equal(rollover.percent, 70);
  assert.equal(activity(setup).find(e => e.event === 'run-end').contextTokens, 700_000);

  const second = bridge.send({ threadId: first.threadId, message: 'now please review module B' });
  assert.equal(second.ok, true, JSON.stringify(second));
  await bridge.read({ threadId: first.threadId, waitSeconds: 20 });
  runs = records(setup);
  assert.equal(runs.length, 3);
  assert.equal(runs[2].argv.includes('--resume'), false, 'rollover starts a fresh session');
  assert.match(runs[2].stdin, /<<<HANDOFF>>>\nHANDOFF: the agent asked for X/);

  bridge.send({ threadId: first.threadId, message: 'and module C too' });
  await bridge.read({ threadId: first.threadId, waitSeconds: 20 });
  runs = records(setup);
  assert.equal(runs.length, 4, 'a small run triggers no handoff');
  assert.ok(runs[3].argv.includes('--resume'), 'the new session is resumed from now on');
  assert.equal(runs[3].stdin.includes('<<<HANDOFF>>>'), false, 'the handoff is used once');
});

test('below the rollover line, or with the guard off, no handoff run happens', async t => {
  const small = makeSetup(t);
  const b1 = makeBridge(t, small);
  const s1 = b1.send({ message: 'review module A' });
  await b1.read({ threadId: s1.threadId, waitSeconds: 20 });
  assert.equal(records(small).length, 1);

  const off = makeSetup(t, { config: { contextGuard: { enabled: false } } });
  const b2 = makeBridge(t, off);
  const s2 = b2.send({ message: 'FAKE:BIG review module A' });
  await b2.read({ threadId: s2.threadId, waitSeconds: 20 });
  assert.equal(records(off).length, 1);
});
