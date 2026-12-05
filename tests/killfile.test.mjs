import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { activity, makeBridge, makeSetup, records, waitFor } from './helpers.mjs';

test('with the kill file present no message is accepted and no run starts', async t => {
  const setup = makeSetup(t);
  writeFileSync(setup.paths.defaultKillFile, 'engaged by test\n');
  const bridge = makeBridge(t, setup);
  const refused = bridge.send({ message: 'do something' });
  assert.equal(refused.code, 'kill-switch');
  assert.match(refused.error, /tether resume/);
  const status = bridge.status();
  assert.equal(status.killSwitch.engaged, true);
  assert.match(status.note, /kill switch is engaged/);
  await new Promise(r => setTimeout(r, 200));
  assert.equal(records(setup).length, 0);
});

test('a kill file created after queueing holds the queue; resume lets it run', async t => {
  const setup = makeSetup(t);
  const bridge = makeBridge(t, setup);
  const sent = bridge.send({ message: 'queued before the kill' });
  writeFileSync(setup.paths.defaultKillFile, 'engaged\n');
  const held = await waitFor(() => bridge.status().queue.held, { label: 'kill hold' });
  assert.equal(held.reason, 'kill-switch');
  await new Promise(r => setTimeout(r, 300));
  assert.equal(records(setup).length, 0, 'no run started while the kill file exists');

  assert.equal(bridge.releaseKill().ok, true);
  assert.equal(existsSync(setup.paths.defaultKillFile), false);
  const read = await bridge.read({ threadId: sent.threadId, waitSeconds: 20 });
  assert.equal(read.latestReply.text, 'fake reply to: queued before the kill');
  const events = activity(setup).map(e => e.event);
  assert.ok(events.includes('kill-engaged'));
  assert.ok(events.includes('kill-released'));
});

test('creating the kill file terminates a running run', async t => {
  const setup = makeSetup(t, { config: { claude: { timeoutSeconds: 120 } } });
  const bridge = makeBridge(t, setup);
  const sent = bridge.send({ message: 'FAKE:SLEEP long job' });
  await waitFor(() => records(setup).length === 1 && bridge.status().running, { label: 'run start' });
  const started = Date.now();
  writeFileSync(setup.paths.defaultKillFile, 'engaged from outside the daemon\n');
  const read = await bridge.read({ threadId: sent.threadId, waitSeconds: 30 });
  assert.ok(Date.now() - started < 10_000, 'terminated promptly, not at the timeout');
  assert.equal(read.status, 'idle');
  assert.equal(read.messages[0].status, 'cancelled');
  assert.equal(read.messages[0].reason, 'kill-switch');
  assert.match(read.latestReply.text, /stopped by the kill switch/);
  assert.ok(activity(setup).some(e => e.event === 'run-terminated' && e.reason === 'kill-switch'));
  assert.equal(bridge.status().running, null);
});

test('engageKill through the API writes the kill file and stops the run', async t => {
  const setup = makeSetup(t, { config: { claude: { timeoutSeconds: 120 } } });
  const bridge = makeBridge(t, setup);
  const sent = bridge.send({ message: 'FAKE:SLEEP another long job' });
  await waitFor(() => records(setup).length === 1 && bridge.status().running, { label: 'run start' });
  const res = bridge.engageKill('test');
  assert.deepEqual([res.ok, res.engaged, res.terminatedRun], [true, true, true]);
  assert.equal(existsSync(setup.paths.defaultKillFile), true);
  const read = await bridge.read({ threadId: sent.threadId, waitSeconds: 30 });
  assert.equal(read.messages[0].status, 'cancelled');
});
