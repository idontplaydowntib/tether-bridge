import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMailbox } from '../lib/store.mjs';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tether-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let clock = 1_000;
  return { file: join(dir, 'data', 'mailbox.jsonl'), now: () => ++clock };
}

test('threads and messages survive a reload with their sequence numbers', t => {
  const { file, now } = setup(t);
  const a = openMailbox(file, { now });
  const thread = a.createThread({ workingDir: 'W' });
  const m1 = a.addMessage(thread.id, { role: 'agent', text: 'hello', status: 'queued' });
  const m2 = a.addMessage(thread.id, { role: 'claude', text: 'hi', status: 'final', replyTo: m1.id });
  a.updateMessage(m1.id, { status: 'answered' });
  a.updateThread(thread.id, { sessionId: '11111111-2222-4333-8444-555555555555', runCount: 1 });
  assert.equal(m1.seq, 1);
  assert.equal(m2.seq, 2);

  const b = openMailbox(file, { now });
  const t2 = b.getThread(thread.id);
  assert.equal(t2.workingDir, 'W');
  assert.equal(t2.sessionId, '11111111-2222-4333-8444-555555555555');
  assert.equal(t2.lastSeq, 2);
  assert.deepEqual(b.messagesOf(thread.id).map(m => [m.seq, m.role, m.text, m.status]), [[1, 'agent', 'hello', 'answered'], [2, 'claude', 'hi', 'final']]);
  assert.equal(b.addMessage(thread.id, { role: 'agent', text: 'again', status: 'queued' }).seq, 3);
});

test('a truncated last line is skipped and compacted away; a running message becomes interrupted', t => {
  const { file, now } = setup(t);
  const a = openMailbox(file, { now });
  const thread = a.createThread({ workingDir: 'W' });
  const m = a.addMessage(thread.id, { role: 'agent', text: 'work', status: 'running' });
  appendFileSync(file, '{"k":"m","v":{"id":"m_0123');
  const b = openMailbox(file, { now });
  assert.equal(b.getMessage(m.id).status, 'interrupted');
  assert.equal(b.getMessage(m.id).reason, 'daemon-restarted');
  assert.equal(b.stats().skipped, 0, 'the broken line was compacted away');
  for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) JSON.parse(line);
});

test('per-thread message limit, with room for replies', t => {
  const { file, now } = setup(t);
  const box = openMailbox(file, { now, maxMessagesPerThread: 2 });
  const thread = box.createThread({ workingDir: 'W' });
  box.addMessage(thread.id, { role: 'agent', text: '1', status: 'answered' });
  box.addMessage(thread.id, { role: 'claude', text: '2', status: 'final' });
  assert.throws(() => box.addMessage(thread.id, { role: 'agent', text: '3', status: 'queued' }), { code: 'thread-full' });
  assert.equal(box.addMessage(thread.id, { role: 'claude', text: 'reply' }, { force: true }).seq, 3);
});

test('thread limit evicts the oldest idle thread and refuses when all are busy', t => {
  const { file, now } = setup(t);
  const box = openMailbox(file, { now, maxThreads: 2 });
  const t1 = box.createThread({ workingDir: 'W' });
  box.addMessage(t1.id, { role: 'agent', text: 'old', status: 'answered' });
  const t2 = box.createThread({ workingDir: 'W' });
  box.addMessage(t2.id, { role: 'agent', text: 'busy', status: 'queued' });
  const t3 = box.createThread({ workingDir: 'W' });
  assert.equal(box.getThread(t1.id), null, 'idle thread evicted');
  assert.equal(box.getMessage(box.messagesOf(t2.id)[0].id).text, 'busy');
  box.addMessage(t3.id, { role: 'agent', text: 'busy too', status: 'running' });
  assert.throws(() => box.createThread({ workingDir: 'W' }), { code: 'too-many-threads' });

  const reloaded = openMailbox(file, { now, maxThreads: 2 });
  assert.equal(reloaded.getThread(t1.id), null, 'the eviction is persisted');
  assert.equal(reloaded.threadCount(), 2);
});

test('explicit compaction keeps the live state', t => {
  const { file, now } = setup(t);
  const box = openMailbox(file, { now });
  const thread = box.createThread({ workingDir: 'W' });
  const m = box.addMessage(thread.id, { role: 'agent', text: 'x', status: 'queued' });
  for (let i = 0; i < 20; i++) box.updateMessage(m.id, { note: i });
  const before = readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
  box.compact();
  const after = readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
  assert.ok(after < before);
  assert.equal(after, 2);
  assert.equal(openMailbox(file, { now }).getMessage(m.id).note, 19);
});
