import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createActivityLog } from '../lib/activity-log.mjs';
import { createBridge } from '../lib/bridge.mjs';
import { loadConfig } from '../lib/config.mjs';
import { pathsFor } from '../lib/paths.mjs';
import { envKey, isPlainObject, realDir } from '../lib/util.mjs';

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const FAKE_CLAUDE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
export const TEST_TOKEN = 'T'.repeat(43);

// Puts a `claude` command that runs the fake CLI first on PATH. On Windows it is a .cmd shim, like an npm install.
export function installFakeClaude(binDir, name = 'claude') {
  mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    writeFileSync(join(binDir, `${name}.cmd`), `@"${process.execPath}" "${FAKE_CLAUDE}" %*\r\n`);
  } else {
    const file = join(binDir, name);
    writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_CLAUDE}" "$@"\n`);
    chmodSync(file, 0o755);
  }
}

export function envWithPath(binDir, extra = {}) {
  const env = { ...process.env, ...extra };
  const key = envKey(env, 'PATH');
  env[key] = `${binDir}${delimiter}${env[key] || ''}`;
  delete env.TETHER_HOME;
  return env;
}

function merge(base, over) {
  if (!isPlainObject(base) || !isPlainObject(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = merge(base[k], v);
  return out;
}

export function makeSetup(t, { config = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tether-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const home = join(root, 'home');
  const ws = join(root, 'ws');
  const bin = join(root, 'bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(ws, 'sub'), { recursive: true });
  installFakeClaude(bin);
  const record = join(root, 'record.jsonl');
  // Antigravity and agy-powertools data live in temp folders too, so no test ever looks at this machine's real ones.
  const agyApp = join(root, 'agy-app');
  const agyData = join(root, 'agy-data');
  mkdirSync(join(agyApp, 'brain'), { recursive: true });
  mkdirSync(agyData, { recursive: true });
  const full = merge({ workspaces: [ws], claude: { timeoutSeconds: 30 }, orchestrator: { antigravityAppDataDir: agyApp, powertoolsDataDir: agyData } }, config);
  writeFileSync(join(home, 'config.json'), JSON.stringify(full, null, 2));
  const env = envWithPath(bin, { FAKE_CLAUDE_RECORD: record, CLAUDECODE: '1' });
  return { root, home, ws, wsReal: realDir(ws), bin, record, env, agyApp, agyData, paths: pathsFor(home) };
}

export function makeBridge(t, setup, { now, token = TEST_TOKEN, agyTransport, detectCaller } = {}) {
  const loaded = loadConfig(setup.paths.config);
  assert.ok(loaded.ok, loaded.errors?.join('\n'));
  const log = createActivityLog(setup.paths.activityLog, { secrets: () => [token] });
  const bridge = createBridge({ config: loaded.config, paths: setup.paths, token, env: setup.env, log, tickMs: 50, ...(now ? { now } : {}), ...(agyTransport ? { agyTransport } : {}), ...(detectCaller ? { detectCaller } : {}) });
  t.after(() => bridge.stop());
  return bridge;
}

export function records(setup) {
  if (!existsSync(setup.record)) return [];
  return readFileSync(setup.record, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

export function activity(setup) {
  if (!existsSync(setup.paths.activityLog)) return [];
  return readFileSync(setup.paths.activityLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

export async function waitFor(check, { timeoutMs = 15_000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export function argAfter(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

// Values of a variadic flag: everything after it up to the next --option.
export function argList(argv, flag) {
  const i = argv.indexOf(flag);
  if (i < 0) return [];
  const out = [];
  for (let j = i + 1; j < argv.length && !argv[j].startsWith('--'); j++) out.push(argv[j]);
  return out;
}
