import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFile } from './atomic-fs.mjs';
import { PENDING_STATUSES } from './guards.mjs';
import { MESSAGE_ID_RE, THREAD_ID_RE, isPlainObject, randomId } from './util.mjs';

export const STORE_LIMITS = Object.freeze({
  fileBytes: 8 * 1024 * 1024,
  minRecordsBeforeCompaction: 500
});

const storeError = (code, message) => Object.assign(new Error(message), { code });

// Mailbox persisted as an append-only JSONL file: each line is the full current state of one thread or message
// ({ k: 't' | 'm', v }) or a thread deletion ({ k: 'del', id }). The last line for an id wins. The file is rewritten
// atomically (temp file + rename) when it grows past its size limit or accumulates too many superseded lines.
export function openMailbox(file, { maxThreads = 200, maxMessagesPerThread = 100, now = Date.now } = {}) {
  const threads = new Map();
  const messages = new Map();
  const order = new Map(); // threadId -> message ids, oldest first
  let records = 0;
  let skipped = 0;

  function applyRecord(rec) {
    if (!isPlainObject(rec)) return false;
    if (rec.k === 't' && isPlainObject(rec.v) && THREAD_ID_RE.test(rec.v.id)) {
      threads.set(rec.v.id, rec.v);
      if (!order.has(rec.v.id)) order.set(rec.v.id, []);
      return true;
    }
    if (rec.k === 'm' && isPlainObject(rec.v) && MESSAGE_ID_RE.test(rec.v.id) && threads.has(rec.v.threadId)) {
      if (!messages.has(rec.v.id)) order.get(rec.v.threadId).push(rec.v.id);
      messages.set(rec.v.id, rec.v);
      return true;
    }
    if (rec.k === 'del' && THREAD_ID_RE.test(rec.id)) {
      for (const id of order.get(rec.id) || []) messages.delete(id);
      order.delete(rec.id);
      threads.delete(rec.id);
      return true;
    }
    return false;
  }

  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let rec;
      // A crash mid-append can leave a truncated last line; it is skipped and dropped at the next compaction.
      try { rec = JSON.parse(line); } catch { skipped++; continue; }
      if (applyRecord(rec)) records++;
      else skipped++;
    }
  }

  function append(rec) {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8');
    records++;
    applyRecord(rec);
    maybeCompact();
  }

  function compact() {
    const lines = [];
    for (const thread of threads.values()) {
      lines.push(JSON.stringify({ k: 't', v: thread }));
      for (const id of order.get(thread.id) || []) lines.push(JSON.stringify({ k: 'm', v: messages.get(id) }));
    }
    atomicWriteFile(file, lines.length ? lines.join('\n') + '\n' : '');
    records = lines.length;
    skipped = 0;
  }

  function maybeCompact() {
    const live = threads.size + messages.size;
    let bytes = 0;
    try { bytes = statSync(file).size; } catch {}
    if (bytes > STORE_LIMITS.fileBytes || (records > STORE_LIMITS.minRecordsBeforeCompaction && records > 3 * live)) compact();
  }

  const hasPending = threadId => (order.get(threadId) || []).some(id => {
    const m = messages.get(id);
    return m.role === 'agent' && PENDING_STATUSES.has(m.status);
  });

  // Makes room for a new thread by dropping the least recently updated thread with no pending work.
  function evictForNewThread() {
    if (threads.size < maxThreads) return;
    const idle = [...threads.values()].filter(t => !hasPending(t.id)).sort((a, b) => a.updatedAt - b.updatedAt);
    if (!idle.length) throw storeError('too-many-threads', `All ${maxThreads} threads have pending work; wait for runs to finish.`);
    append({ k: 'del', id: idle[0].id });
  }

  function createThread({ workingDir, from = null }) {
    evictForNewThread();
    let id;
    do { id = randomId('t'); } while (threads.has(id));
    const t = now();
    const thread = { id, createdAt: t, updatedAt: t, workingDir, from, sessionId: null, runCount: 0, lastSeq: 0 };
    append({ k: 't', v: thread });
    return threads.get(id);
  }

  function updateThread(id, patch) {
    const thread = threads.get(id);
    if (!thread) throw storeError('unknown-thread', `No thread ${id}.`);
    append({ k: 't', v: { ...thread, ...patch, id, updatedAt: now() } });
    return threads.get(id);
  }

  // force: replies to an already accepted message are stored even when the thread is at its message limit.
  function addMessage(threadId, fields, { force = false } = {}) {
    const thread = threads.get(threadId);
    if (!thread) throw storeError('unknown-thread', `No thread ${threadId}.`);
    if (!force && (order.get(threadId) || []).length >= maxMessagesPerThread) {
      throw storeError('thread-full', `Thread ${threadId} holds the maximum of ${maxMessagesPerThread} messages; start a new thread.`);
    }
    let id;
    do { id = randomId('m'); } while (messages.has(id));
    const seq = thread.lastSeq + 1;
    const message = { ...fields, id, threadId, seq, createdAt: now() };
    append({ k: 'm', v: message });
    updateThread(threadId, { lastSeq: seq });
    return messages.get(id);
  }

  function updateMessage(id, patch) {
    const message = messages.get(id);
    if (!message) throw storeError('unknown-message', `No message ${id}.`);
    append({ k: 'm', v: { ...message, ...patch, id, threadId: message.threadId, seq: message.seq } });
    return messages.get(id);
  }

  const messagesOf = threadId => (order.get(threadId) || []).map(id => messages.get(id));

  // Pending agent messages across all threads, oldest first.
  function pending(statuses = PENDING_STATUSES) {
    const out = [];
    for (const m of messages.values()) if (m.role === 'agent' && statuses.has(m.status)) out.push(m);
    return out.sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq);
  }

  // A run that was in progress when the daemon died may have done part of its work. It is not re-run automatically.
  for (const m of pending(new Set(['running']))) {
    append({ k: 'm', v: { ...m, status: 'interrupted', reason: 'daemon-restarted' } });
  }
  if (skipped) compact();

  return {
    file,
    createThread,
    updateThread,
    addMessage,
    updateMessage,
    getThread: id => threads.get(id) || null,
    getMessage: id => messages.get(id) || null,
    messagesOf,
    pending,
    hasPending,
    threadCount: () => threads.size,
    allMessages: () => [...messages.values()],
    compact,
    stats: () => ({ threads: threads.size, messages: messages.size, records, skipped })
  };
}
