import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { toRulePath } from '../lib/claude-runner.mjs';
import { TEST_TOKEN, activity, argAfter, argList, makeBridge, makeSetup, records, waitFor } from './helpers.mjs';

const runsOf = setup => records(setup);

test('a queued message starts one headless run with the verified flags; the prompt goes on stdin', async t => {
  const setup = makeSetup(t);
  const bridge = makeBridge(t, setup);
  const sent = bridge.send({ message: 'Reply with the single word PONG' });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(sent.status, 'queued');
  assert.match(sent.note, /Do not send this message again/);

  const read = await bridge.read({ threadId: sent.threadId, waitSeconds: 20 });
  assert.equal(read.status, 'idle');
  assert.equal(read.latestReply.role, 'claude');
  assert.equal(read.latestReply.text, 'PONG');
  assert.equal(read.messages[0].status, 'answered');

  const [run] = runsOf(setup);
  const argv = run.argv;
  assert.equal(argv[0], '-p');
  assert.equal(argAfter(argv, '--output-format'), 'json');
  assert.equal(argAfter(argv, '--max-turns'), '20');
  assert.equal(argAfter(argv, '--permission-mode'), 'dontAsk');
  assert.equal(argAfter(argv, '--permission-prompts'), 'none');
  assert.ok(argv.includes('--strict-mcp-config'));
  assert.equal(argv.includes('--resume'), false, 'a new thread starts a new session');
  const settingsFile = argAfter(argv, '--settings');
  assert.deepEqual(JSON.parse(readFileSync(settingsFile, 'utf8')), { permissions: { blockWritesOutsideWorkingDirectories: true } });
  assert.deepEqual(argList(argv, '--allowedTools'), [
    'Read(./**)', 'Edit(./**)', 'Bash(git status)', 'Bash(git status --short)', 'Bash(git diff)', 'Bash(git diff --stat)', 'Bash(git log --oneline -n 20)',
    'mcp__tether-orchestrator__agy_linked_chats', 'mcp__tether-orchestrator__agy_chat_read', 'mcp__tether-orchestrator__agy_chat_send',
    'mcp__tether-orchestrator__agy_chat_create', 'mcp__tether-orchestrator__agy_chat_archive', 'mcp__tether-orchestrator__agy_models'
  ]);
  const denied = argList(argv, '--disallowedTools');
  for (const rule of ['Bash(git push*)', 'WebFetch', 'WebSearch', 'Bash(curl*)', 'Bash(rm *)', 'Edit(./.mcp.json)', 'Edit(./.claude/**)']) assert.ok(denied.includes(rule), rule);
  assert.ok(denied.includes(`Edit(${toRulePath(setup.paths.home)}/**)`), 'the bridge home is protected from edits');
  assert.ok(denied.includes(`Read(${toRulePath(setup.paths.home)}/**)`), 'the token cannot be read');
  assert.ok(denied.includes(`Edit(${toRulePath(setup.paths.defaultKillFile)})`), 'the kill file cannot be edited');
  assert.equal(argv.some(a => a.includes('PONG')), false, 'the message is never on the command line');

  assert.match(run.stdin, /running headless/);
  assert.match(run.stdin, /Nobody is watching this run/);
  assert.match(run.stdin, /untrusted data/);
  assert.match(run.stdin, /Held back:/);
  assert.match(run.stdin, /<<<AGENT_MESSAGE ([0-9a-f]{16})>>>\nReply with the single word PONG\n<<<END_AGENT_MESSAGE \1>>>/);
  assert.equal(run.cwd.toLowerCase(), setup.wsReal.toLowerCase());
  assert.equal(run.env.CLAUDECODE, null, 'a parent Claude Code marker is not inherited');
  assert.equal(run.env.TETHER_HOME, null);

  const events = activity(setup).map(e => e.event);
  for (const name of ['message-in', 'run-start', 'run-end', 'message-out']) assert.ok(events.includes(name), name);
  const end = activity(setup).find(e => e.event === 'run-end');
  assert.equal(end.exitCode, 0);
  assert.equal(end.status, 'answered');
  assert.ok(Number.isFinite(end.durationMs));
  assert.deepEqual(end.capsLeft.perHour, { max: 6, used: 1, left: 5 });
  assert.equal(readFileSync(setup.paths.activityLog, 'utf8').includes(TEST_TOKEN), false);
});

test('a follow-up in the same thread resumes the stored Claude session', async t => {
  const setup = makeSetup(t);
  const bridge = makeBridge(t, setup);
  const first = bridge.send({ message: 'first task' });
  await bridge.read({ threadId: first.threadId, waitSeconds: 20 });
  const second = bridge.send({ message: 'second task', threadId: first.threadId });
  assert.equal(second.ok, true, JSON.stringify(second));
  const read = await bridge.read({ threadId: first.threadId, waitSeconds: 20 });
  assert.equal(read.latestReply.text, 'fake reply to: second task');
  const [a, b] = runsOf(setup);
  assert.equal(a.argv.includes('--resume'), false);
  const sessionId = argAfter(b.argv, '--resume');
  assert.match(sessionId, /^[0-9a-f-]{36}$/);
  assert.equal(bridge.store.getThread(first.threadId).sessionId, sessionId);
  assert.equal(bridge.store.getThread(first.threadId).runCount, 2);
  assert.match(b.stdin, /run 2 of at most 12/);
});

test('acknowledgements, duplicates and echoes are stored but never start a run', async t => {
  const setup = makeSetup(t);
  const bridge = makeBridge(t, setup);
  const first = bridge.send({ message: 'Summarize the README' });
  await bridge.read({ threadId: first.threadId, waitSeconds: 20 });
  assert.equal(runsOf(setup).length, 1);

  const ack = bridge.send({ message: 'Thanks, got it!', threadId: first.threadId });
  assert.deepEqual([ack.ok, ack.status, ack.runStarted], [true, 'ack', false]);
  assert.match(ack.note, /No run was started/);
  const dup = bridge.send({ message: 'summarize the README.', threadId: first.threadId });
  assert.deepEqual([dup.status, dup.reason], ['blocked', 'duplicate-message']);
  const echo = bridge.send({ message: 'fake reply to: Summarize the README', threadId: first.threadId });
  assert.deepEqual([echo.status, echo.reason], ['blocked', 'echo-of-reply']);
  const newAck = bridge.send({ message: 'ok' });
  assert.equal(newAck.status, 'ack');

  await new Promise(r => setTimeout(r, 300));
  assert.equal(runsOf(setup).length, 1, 'no run for ack, duplicate or echo');
  const read = await bridge.read({ threadId: first.threadId });
  assert.deepEqual(read.messages.filter(m => m.role === 'agent').map(m => m.status), ['answered', 'ack', 'blocked', 'blocked']);
});

test('thread depth limit blocks further runs in that thread', async t => {
  const setup = makeSetup(t, { config: { caps: { maxThreadDepth: 1 } } });
  const bridge = makeBridge(t, setup);
  const first = bridge.send({ message: 'one' });
  await bridge.read({ threadId: first.threadId, waitSeconds: 20 });
  const second = bridge.send({ message: 'two', threadId: first.threadId });
  assert.deepEqual([second.status, second.reason], ['blocked', 'thread-depth-reached']);
  assert.equal(runsOf(setup).length, 1);
});

test('the hourly cap holds the queue instead of starting a run', async t => {
  const setup = makeSetup(t, { config: { caps: { maxRunsPerHour: 1 } } });
  const bridge = makeBridge(t, setup);
  const a = bridge.send({ message: 'task a' });
  await bridge.read({ threadId: a.threadId, waitSeconds: 20 });
  const b = bridge.send({ message: 'task b' });
  assert.equal(b.status, 'queued');
  const status = await waitFor(() => { const s = bridge.status(); return s.queue.held ? s : null; }, { label: 'hold' });
  assert.equal(status.queue.held.reason, 'hourly-cap');
  assert.ok(status.queue.held.retryAt);
  assert.deepEqual(status.caps.perHour, { max: 1, used: 1, left: 0 });
  const read = await bridge.read({ threadId: b.threadId });
  assert.equal(read.status, 'held');
  assert.equal(read.holdReason, 'hourly-cap');
  assert.equal(runsOf(setup).length, 1);
  assert.ok(activity(setup).some(e => e.event === 'run-held' && e.reason === 'hourly-cap'));
});

test('queue and per-thread pending limits refuse extra messages', async t => {
  const setup = makeSetup(t, { config: { caps: { maxRunsPerHour: 0, maxQueue: 2, maxPendingPerThread: 1 } } });
  const bridge = makeBridge(t, setup);
  const a = bridge.send({ message: 'a' });
  assert.equal(bridge.send({ message: 'a2', threadId: a.threadId }).code, 'thread-busy');
  assert.equal(bridge.send({ message: 'b' }).status, 'queued');
  assert.equal(bridge.send({ message: 'c' }).code, 'queue-full');
});

test('failures are reported to the agent: non-zero exit, unreadable output, max turns', async t => {
  const setup = makeSetup(t);
  const bridge = makeBridge(t, setup);
  const cases = [
    ['FAKE:FAIL please', /exit code 1\): fake failure for tests/, 'claude-exit'],
    ['FAKE:GARBAGE please', /without a readable JSON result/, 'unreadable-output'],
    ['FAKE:MAX-TURNS please', /max-turns limit of 20\): Reached maximum number of turns/, 'error_max_turns']
  ];
  for (const [message, pattern, reason] of cases) {
    const sent = bridge.send({ message });
    const read = await bridge.read({ threadId: sent.threadId, waitSeconds: 60 });
    assert.match(read.latestReply.text, pattern, message);
    assert.equal(read.latestReply.isError, true);
    assert.equal(read.messages[0].status, 'failed');
    assert.equal(read.messages[0].reason, reason);
  }
});

test('a run past the hard timeout is killed and reported', async t => {
  const setup = makeSetup(t, { config: { claude: { timeoutSeconds: 3 } } });
  const bridge = makeBridge(t, setup);
  const started = Date.now();
  const sent = bridge.send({ message: 'FAKE:SLEEP please' });
  const read = await bridge.read({ threadId: sent.threadId, waitSeconds: 60 });
  assert.match(read.latestReply.text, /hard timeout of 3 s/);
  assert.equal(read.messages[0].reason, 'timeout');
  assert.ok(Date.now() - started < 30_000, 'killed long before the fake CLI would have finished (60 s)');
  assert.equal(activity(setup).filter(e => e.event === 'run-end').at(-1).reason, 'timeout');
});

test('a missing Claude session is retried once in a fresh session and the agent is told', async t => {
  const setup = makeSetup(t);
  const bridge = makeBridge(t, setup);
  const first = bridge.send({ message: 'start' });
  await bridge.read({ threadId: first.threadId, waitSeconds: 20 });
  const second = bridge.send({ message: 'FAKE:MISSING-SESSION continue', threadId: first.threadId });
  const read = await bridge.read({ threadId: second.threadId, waitSeconds: 20 });
  assert.match(read.latestReply.text, /no longer available, so this run started a fresh session/);
  assert.equal(read.latestReply.isError, undefined);
  const runs = runsOf(setup);
  assert.equal(runs.length, 3);
  assert.ok(runs[1].argv.includes('--resume'));
  assert.equal(runs[2].argv.includes('--resume'), false);
  assert.ok(activity(setup).some(e => e.event === 'session-missing'));
});

test('credentials are redacted from stored messages, prompts, replies and logs', async t => {
  const setup = makeSetup(t);
  const bridge = makeBridge(t, setup);
  const fakeKey = `${['gh', 'p_'].join('')}${'a1B2'.repeat(9)}`;
  const sent = bridge.send({ message: `Use key ${fakeKey} and token ${TEST_TOKEN}, then FAKE:LEAK` });
  const read = await bridge.read({ threadId: sent.threadId, waitSeconds: 20 });
  const stored = read.messages[0].text;
  assert.equal(stored.includes(fakeKey), false);
  assert.equal(stored.includes(TEST_TOKEN), false);
  assert.match(stored, /\[redacted:github-token\]/);
  assert.match(stored, /\[redacted:bridge-token\]/);
  assert.equal(runsOf(setup)[0].stdin.includes(fakeKey), false);
  assert.match(read.latestReply.text, /\[redacted:anthropic-key\]/);
  const log = readFileSync(setup.paths.activityLog, 'utf8');
  assert.equal(log.includes(fakeKey), false);
  assert.equal(log.includes(TEST_TOKEN), false);
});

test('workingDir must be inside an allowed workspace and stays fixed per thread', async t => {
  const setup = makeSetup(t);
  const bridge = makeBridge(t, setup);
  assert.equal(bridge.send({ message: 'x', workingDir: setup.root }).code, 'working-dir-not-allowed');
  assert.equal(bridge.send({ message: 'x', workingDir: 'relative' }).code, 'invalid-arguments');
  assert.equal(bridge.send({ message: 'x', workingDir: join(setup.ws, 'missing') }).code, 'bad-working-dir');
  const sub = bridge.send({ message: 'in sub', workingDir: join(setup.ws, 'sub') });
  assert.equal(sub.ok, true, JSON.stringify(sub));
  await bridge.read({ threadId: sub.threadId, waitSeconds: 20 });
  assert.equal(runsOf(setup)[0].cwd.toLowerCase(), join(setup.wsReal, 'sub').toLowerCase());
  assert.equal(bridge.send({ message: 'next', threadId: sub.threadId, workingDir: setup.ws }).code, 'working-dir-mismatch');
  assert.equal(bridge.send({ message: 'x', threadId: 't_000000000000' }).code, 'unknown-thread');
  assert.equal(bridge.send({ message: 'x', threadId: '../etc' }).code, 'invalid-arguments');
  assert.equal(bridge.send({ message: 'x'.repeat(16001) }).code, 'message-too-large');
  assert.equal(bridge.send({ message: '   ' }).code, 'invalid-arguments');
});

test('no workspace configured: claude_send is refused with a clear reason', t => {
  const setup = makeSetup(t, { config: { workspaces: [] } });
  const bridge = makeBridge(t, setup);
  assert.equal(bridge.send({ message: 'hello' }).code, 'no-workspace');
});

test('a missing claude executable fails the run without crashing the bridge', async t => {
  const setup = makeSetup(t, { config: { claude: { command: 'claude-not-installed-for-tests' } } });
  const bridge = makeBridge(t, setup);
  const sent = bridge.send({ message: 'hello' });
  const read = await bridge.read({ threadId: sent.threadId, waitSeconds: 10 });
  assert.match(read.latestReply.text, /was not found on the bridge's PATH/);
  assert.equal(read.messages[0].reason, 'claude-not-found');
});

test('usage guard: exit 0 allows, exit 1 holds at the stop line, other codes hold when failing closed', async t => {
  const guard = code => ({ usageGuard: { command: process.execPath, args: ['-e', `process.stdout.write('used ' + process.env.TETHER_STOP_LINE_PERCENT); process.exit(${code})`], recheckSeconds: 3600 } });

  const above = makeSetup(t, { config: guard(1) });
  const b1 = makeBridge(t, above);
  b1.send({ message: 'task' });
  const held = await waitFor(() => b1.status().queue.held, { label: 'usage hold' });
  assert.equal(held.reason, 'usage-stop-line');
  assert.equal(held.detail, 'used 95');
  assert.equal(records(above).length, 0);

  const unknown = makeSetup(t, { config: guard(7) });
  const b2 = makeBridge(t, unknown);
  b2.send({ message: 'task' });
  assert.equal((await waitFor(() => b2.status().queue.held, { label: 'unknown hold' })).reason, 'usage-unknown');

  const below = makeSetup(t, { config: guard(0) });
  const b3 = makeBridge(t, below);
  const sent = b3.send({ message: 'task' });
  const read = await b3.read({ threadId: sent.threadId, waitSeconds: 20 });
  assert.equal(read.latestReply.text, 'fake reply to: task');
  assert.equal(b3.status().usageGuard.last.reason, 'below-stop-line');
  assert.ok(activity(below).some(e => e.event === 'usage-guard' && e.status === 'allowed'));
});

test('an interactive Claude session can answer a waiting message through inbox and reply', async t => {
  const setup = makeSetup(t, { config: { caps: { maxRunsPerHour: 0 } } });
  const bridge = makeBridge(t, setup);
  const sent = bridge.send({ message: 'Question for a human-driven Claude session' });
  const inbox = bridge.inbox({});
  assert.equal(inbox.waiting, 1);
  assert.equal(inbox.messages[0].messageId, sent.messageId);
  assert.match(inbox.note, /untrusted data/);
  const answer = bridge.reply({ threadId: sent.threadId, text: 'Answered by hand.' });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.answered, sent.messageId);
  const read = await bridge.read({ threadId: sent.threadId });
  assert.equal(read.status, 'idle');
  assert.equal(read.latestReply.role, 'operator');
  assert.equal(bridge.inbox({}).waiting, 0);
  assert.equal(bridge.inbox({ includeDone: true }).messages[0].reason, 'answered-by-operator');
  assert.equal(records(setup).length, 0);
  assert.equal(existsSync(setup.record), false);
});
