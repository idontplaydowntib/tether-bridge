// Talks to the agy-powertools chat service exactly like the plugin's own MCP server (scripts/chat-mcp.mjs): it reads
// the live runtime records <dataDir>/runtime/<pid>-<uuid>.json ({ id: "agy-powertools", port, token }) and POSTs
// { tool, args, meta } to http://127.0.0.1:<port>/chat with the record's bearer token. The sidecar owns all chat state.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { httpJson } from './http.mjs';
import { envGet, fail, isPidAlive, isPlainObject } from './util.mjs';

export const AGY_TRANSPORT_LIMITS = Object.freeze({ requestBytes: 256 * 1024, timeoutMs: 120_000 });
const RECORD_NAME_RE = /^(\d+)-[\da-f-]+\.json$/;

// The plugin's own search order: AGY_POWERTOOLS_DATA_DIR and PLUGIN_DATA first, then its default per-user directory.
export function powertoolsDataDirs(configured, env = process.env, home = homedir()) {
  if (configured) return [configured];
  const dirs = [join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools')];
  for (const raw of [envGet(env, 'AGY_POWERTOOLS_DATA_DIR'), envGet(env, 'PLUGIN_DATA')]) {
    const dir = typeof raw === 'string' ? raw.trim() : '';
    if (dir && !dirs.some(d => resolve(d).toLowerCase() === resolve(dir).toLowerCase())) dirs.unshift(dir);
  }
  return dirs;
}

export function liveRuntimes(dataDirs, { isAlive = isPidAlive } = {}) {
  const out = [];
  for (const dir of dataDirs) {
    const runtimeDir = join(dir, 'runtime');
    let names = [];
    try { names = readdirSync(runtimeDir); } catch { continue; }
    for (const name of names) {
      const m = name.match(RECORD_NAME_RE);
      if (!m || !isAlive(Number(m[1]))) continue;
      const file = join(runtimeDir, name);
      try {
        const record = JSON.parse(readFileSync(file, 'utf8'));
        if (record?.id !== 'agy-powertools' || !Number.isInteger(record.port) || record.port < 1 || record.port > 65535 || !/^[a-f\d]{48}$/.test(record.token)) continue;
        out.push({ port: record.port, token: record.token, version: typeof record.version === 'string' ? record.version : '', mtimeMs: statSync(file).mtimeMs });
      } catch {}
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function createAgyTransport({ dataDirs, timeoutMs = AGY_TRANSPORT_LIMITS.timeoutMs, isAlive } = {}) {
  async function call(tool, args = {}, meta = null, { signal } = {}) {
    const body = { tool, args, ...(meta ? { meta } : {}) };
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > AGY_TRANSPORT_LIMITS.requestBytes) return fail('request-too-large', 'The chat tool call is too large.');
    const runtimes = liveRuntimes(dataDirs, isAlive ? { isAlive } : {});
    if (!runtimes.length) return fail('powertools-not-running', 'The agy-powertools sidecar is not running. The user must open Antigravity with the Powertools plugin enabled.');
    let last = null;
    for (const runtime of runtimes) {
      const res = await httpJson({ port: runtime.port, method: 'POST', path: '/chat', token: runtime.token, body, timeoutMs, signal });
      if (res.error) {
        const code = res.error.code || res.error.name || 'error';
        last = fail('powertools-unreachable', `Could not reach the agy-powertools sidecar (${code}).`);
        // Only a refused connection proves nothing was started; any other failure may have had effects.
        if (code === 'ECONNREFUSED' || code === 'ECONNRESET') continue;
        return last;
      }
      if (res.status === 404) { last = fail('powertools-outdated', 'The running agy-powertools sidecar has no chat tools. Antigravity must be restarted once so it loads the updated plugin.'); continue; }
      if (res.status !== 200) return fail('powertools-error', `The agy-powertools sidecar answered HTTP ${res.status}.`);
      if (!isPlainObject(res.data)) return fail('powertools-error', 'The agy-powertools sidecar returned an unreadable answer.');
      if (res.data.code === 'ui-unavailable' && runtime !== runtimes.at(-1)) { last = res.data; continue; }
      return res.data;
    }
    return last || fail('powertools-unreachable', 'Could not reach the agy-powertools sidecar.');
  }
  return { call };
}
