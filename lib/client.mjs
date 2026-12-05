import { readDaemonState } from './daemon.mjs';
import { httpJson } from './http.mjs';
import { pathsFor, tetherHome } from './paths.mjs';
import { readToken } from './token.mjs';
import { fail } from './util.mjs';

export { httpJson };

// Calls the running daemon. Returns the daemon's JSON answer, or a { ok: false } object that tells an agent what to do.
export async function callDaemon(method, path, body, { home = tetherHome(), timeoutMs = 15_000, signal } = {}) {
  const paths = pathsFor(home);
  const state = readDaemonState(paths);
  if (!state) return fail('bridge-not-running', 'The tether bridge is not running. The user must start it with `tether start`.');
  const token = readToken(paths.token);
  if (!token) return fail('bridge-token-missing', 'The tether bridge token file is missing or unreadable. The user must run `tether start` again.');
  const res = await httpJson({ port: state.port, method, path, token, body, timeoutMs, signal });
  if (res.error) {
    const code = res.error.code || res.error.name || 'error';
    if (code === 'ECONNREFUSED') return fail('bridge-not-running', 'The tether bridge is not running (connection refused). The user must start it with `tether start`.');
    if (code === 'ETIMEDOUT') return fail('bridge-timeout', 'The tether bridge did not answer in time.');
    return fail('bridge-unreachable', `Could not reach the tether bridge (${code}).`);
  }
  if (res.status === 401) return fail('bridge-unauthorized', 'The tether bridge rejected the token. The user must restart the MCP server after `tether start`.');
  if (!res.data || typeof res.data !== 'object') return fail('bridge-error', `The tether bridge answered HTTP ${res.status} without JSON.`);
  return res.data;
}
