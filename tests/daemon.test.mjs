import test from 'node:test';
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { readFileSync } from 'node:fs';
import { callDaemon, httpJson } from '../lib/client.mjs';
import { readDaemonState, startDaemon } from '../lib/daemon.mjs';
import { TOKEN_RE, readToken } from '../lib/token.mjs';
import { makeSetup } from './helpers.mjs';

async function daemonFor(t, setup) {
  const daemon = await startDaemon({ home: setup.home, env: setup.env });
  t.after(() => daemon.close());
  return daemon;
}

test('the daemon binds to 127.0.0.1 on a random port and records it in the state file without the token', async t => {
  const setup = makeSetup(t);
  const daemon = await daemonFor(t, setup);
  assert.equal(daemon.server.address().address, '127.0.0.1');
  assert.ok(daemon.port > 0);
  const state = readDaemonState(setup.paths);
  assert.equal(state.port, daemon.port);
  assert.equal(state.pid, process.pid);
  const token = readToken(setup.paths.token);
  assert.match(token, TOKEN_RE);
  assert.equal(readFileSync(setup.paths.daemonState, 'utf8').includes(token), false);
  assert.equal(readFileSync(setup.paths.activityLog, 'utf8').includes(token), false);
});

test('a second daemon for the same home is refused', async t => {
  const setup = makeSetup(t);
  await daemonFor(t, setup);
  await assert.rejects(startDaemon({ home: setup.home, env: setup.env }), { code: 'already-running' });
});

test('requests without the token, with a wrong token or a foreign Host header are rejected', async t => {
  const setup = makeSetup(t);
  const daemon = await daemonFor(t, setup);
  const token = readToken(setup.paths.token);
  const none = await httpJson({ port: daemon.port, path: '/status' });
  assert.equal(none.status, 401);
  assert.equal(none.data.code, 'unauthorized');
  const wrong = await httpJson({ port: daemon.port, path: '/status', token: 'x'.repeat(43) });
  assert.equal(wrong.status, 401);
  const short = await httpJson({ port: daemon.port, path: '/status', token: token.slice(0, 20) });
  assert.equal(short.status, 401);
  const send = await httpJson({ port: daemon.port, method: 'POST', path: '/send', body: { message: 'sneaky' } });
  assert.equal(send.status, 401);
  assert.equal(daemon.bridge.store.threadCount(), 0, 'nothing was accepted without the token');
  const rebinding = await httpJson({ port: daemon.port, path: '/health', token, host: 'evil.example' });
  assert.equal(rebinding.status, 403);
  const ok = await httpJson({ port: daemon.port, path: '/health', token });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.id, 'tether-bridge');
  const log = readFileSync(setup.paths.activityLog, 'utf8');
  assert.match(log, /"event":"auth-rejected"/);
  assert.equal(log.includes(token), false);
});

test('the daemon is not reachable on a non-loopback interface', async t => {
  const setup = makeSetup(t);
  const daemon = await daemonFor(t, setup);
  const external = Object.values(networkInterfaces()).flat().find(i => i && i.family === 'IPv4' && !i.internal);
  if (!external) { t.skip('no non-loopback IPv4 interface on this machine'); return; }
  const outcome = await new Promise(resolvePromise => {
    const socket = connect({ host: external.address, port: daemon.port });
    socket.setTimeout(3000);
    socket.once('connect', () => { socket.destroy(); resolvePromise('connected'); });
    socket.once('timeout', () => { socket.destroy(); resolvePromise('timeout'); });
    socket.once('error', error => resolvePromise(error.code));
  });
  assert.notEqual(outcome, 'connected');
});

test('oversized and malformed bodies are refused', async t => {
  const setup = makeSetup(t);
  const daemon = await daemonFor(t, setup);
  const token = readToken(setup.paths.token);
  const big = await httpJson({ port: daemon.port, method: 'POST', path: '/send', token, body: { message: 'x'.repeat(300 * 1024) } });
  assert.ok(big.status === 413 || big.status === 0, `status ${big.status}`);
  const arr = await httpJson({ port: daemon.port, method: 'POST', path: '/send', token, body: [1, 2] });
  assert.equal(arr.status, 400);
  const missing = await httpJson({ port: daemon.port, path: '/nope', token });
  assert.equal(missing.status, 404);
});

test('the client reaches the daemon with the token, and long-poll read returns when the reply lands', async t => {
  const setup = makeSetup(t);
  await daemonFor(t, setup);
  const sent = await callDaemon('POST', '/send', { message: 'Reply with the single word PONG' }, { home: setup.home });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const read = await callDaemon('POST', '/read', { threadId: sent.threadId, waitSeconds: 20 }, { home: setup.home, timeoutMs: 35_000 });
  assert.equal(read.latestReply.text, 'PONG');
  const status = await callDaemon('GET', '/status', undefined, { home: setup.home });
  assert.equal(status.caps.perHour.used, 1);
  assert.equal(status.running, null);
});

test('the client reports a stopped bridge clearly', async t => {
  const setup = makeSetup(t);
  const res = await callDaemon('GET', '/status', undefined, { home: setup.home });
  assert.equal(res.code, 'bridge-not-running');
  const daemon = await startDaemon({ home: setup.home, env: setup.env });
  await daemon.close();
  assert.equal(readDaemonState(setup.paths), null, 'the state file is removed on stop');
  assert.equal((await callDaemon('GET', '/status', undefined, { home: setup.home })).code, 'bridge-not-running');
});
