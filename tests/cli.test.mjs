import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../bin/tether.mjs';
import { readDaemonState } from '../lib/daemon.mjs';
import { isPidAlive } from '../lib/util.mjs';
import { REPO_ROOT, makeSetup } from './helpers.mjs';

async function run(argv, env) {
  const out = [];
  const err = [];
  const code = await main(argv, { env, out: s => out.push(s), err: s => err.push(s) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('install-antigravity prints an mcpServers entry in the same form as agy-powertools and never touches Antigravity files', async t => {
  const setup = makeSetup(t);
  const env = { ...setup.env, TETHER_HOME: setup.home };
  const res = await run(['install-antigravity', '--write'], env);
  assert.equal(res.code, 0);
  const json = res.out.slice(0, res.out.indexOf('\n}\n') + 2);
  const snippet = JSON.parse(json);
  const entry = snippet.mcpServers.tether;
  assert.deepEqual(Object.keys(entry), ['command', 'args', 'env']);
  assert.equal(entry.command, process.execPath);
  assert.equal(entry.args.length, 1);
  assert.ok(entry.args[0].endsWith(join('bin', 'antigravity-mcp.mjs')));
  assert.equal(entry.env.NODE_USE_ENV_PROXY, '0');
  assert.equal(entry.env.TETHER_HOME, setup.home, 'a non-default home is passed on');
  assert.deepEqual(JSON.parse(readFileSync(setup.paths.snippet, 'utf8')), snippet, 'the snippet is saved inside the tether home only');
  assert.match(res.out, /tether never edits that file itself/);
  assert.match(res.out, /claude mcp add --scope user tether-inbox --/);
});

test('kill and resume create and remove the kill file without a running daemon', async t => {
  const setup = makeSetup(t);
  const env = { ...setup.env, TETHER_HOME: setup.home };
  const killed = await run(['kill'], env);
  assert.equal(killed.code, 0);
  assert.match(killed.out, /Kill switch ENGAGED/);
  assert.equal(existsSync(setup.paths.defaultKillFile), true);
  const status = await run(['status'], env);
  assert.equal(status.code, 3);
  assert.match(status.out, /kill switch: ENGAGED/);
  const resumed = await run(['resume'], env);
  assert.equal(resumed.code, 0);
  assert.equal(existsSync(setup.paths.defaultKillFile), false);
});

test('config reports validation errors; unknown commands exit 2', async t => {
  const setup = makeSetup(t, { config: { caps: { maxConcurrentRuns: 3 } } });
  const env = { ...setup.env, TETHER_HOME: setup.home };
  const res = await run(['config'], env);
  assert.equal(res.code, 2);
  assert.match(res.out, /maxConcurrentRuns must be 1/);
  const start = await run(['start'], env);
  assert.equal(start.code, 2, 'an invalid config refuses to start');
  assert.equal((await run(['frobnicate'], env)).code, 2);
  assert.equal((await run(['help'], env)).code, 0);
});

test('start, status, log and stop drive a real detached daemon', async t => {
  const setup = makeSetup(t);
  const env = { ...setup.env, TETHER_HOME: setup.home };
  const cli = args => spawnSync(process.execPath, [join(REPO_ROOT, 'bin', 'tether.mjs'), ...args], { env, encoding: 'utf8', timeout: 60_000, windowsHide: true });
  t.after(() => {
    const state = readDaemonState(setup.paths);
    if (state && isPidAlive(state.pid)) { try { process.kill(state.pid); } catch {} }
  });

  const started = cli(['start']);
  assert.equal(started.status, 0, started.stderr + started.stdout);
  assert.match(started.stdout, /tether started on 127\.0\.0\.1:\d+ \(pid \d+\)/);
  const state = readDaemonState(setup.paths);
  assert.ok(isPidAlive(state.pid));
  assert.notEqual(state.pid, process.pid);

  const again = cli(['start']);
  assert.equal(again.status, 0);
  assert.match(again.stdout, /already running/);

  const status = cli(['status']);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /running on 127\.0\.0\.1/);
  assert.match(status.stdout, /runs left: {3}6\/6 this hour, 30\/30/);
  assert.match(status.stdout, /kill switch: off/);
  const json = JSON.parse(cli(['status', '--json']).stdout);
  assert.equal(json.ok, true);
  assert.equal(json.queue.length, 0);

  const log = cli(['log', '-n', '5']);
  assert.equal(log.status, 0);
  assert.match(log.stdout, /daemon-start/);

  const stopped = cli(['stop']);
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.match(stopped.stdout, /tether stopped/);
  assert.equal(isPidAlive(state.pid), false);
  assert.equal(cli(['status']).status, 3);
  assert.match(cli(['log']).stdout, /daemon-stop/);
});
