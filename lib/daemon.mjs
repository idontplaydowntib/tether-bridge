import { createServer } from 'node:http';
import { readFileSync, unlinkSync } from 'node:fs';
import { createActivityLog } from './activity-log.mjs';
import { atomicWriteJson } from './atomic-fs.mjs';
import { createBridge } from './bridge.mjs';
import { loadConfig } from './config.mjs';
import { httpJson } from './http.mjs';
import { pathsFor } from './paths.mjs';
import { ensureToken, tokenMatches } from './token.mjs';
import { VERSION, fail, isPidAlive, isPlainObject } from './util.mjs';

export const DAEMON_LIMITS = Object.freeze({
  requestBytes: 256 * 1024,
  authLogIntervalMs: 10_000
});

export const BIND_HOST = '127.0.0.1';

export function readDaemonState(paths) {
  try {
    const state = JSON.parse(readFileSync(paths.daemonState, 'utf8'));
    if (Number.isInteger(state?.port) && state.port > 0 && state.port < 65536 && Number.isInteger(state.pid)) return state;
  } catch {}
  return null;
}

function readBody(req, maxBytes) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (error, value) => { if (!done) { done = true; error ? reject(error) : resolvePromise(value); } };
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) { finish(Object.assign(new Error('Request too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!size) return finish(null, {});
      try { finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { finish(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', error => finish(error));
  });
}

// Only loopback host names are accepted, which also defeats DNS-rebinding attempts from a browser.
function hostAllowed(host, port) {
  return host === `${BIND_HOST}:${port}` || host === `localhost:${port}`;
}

// Starts the bridge and its HTTP API on 127.0.0.1 with a random port. The port goes to state/daemon.json; the bearer
// token stays in the token file and is never written to the state file or the logs.
export async function startDaemon({ home, env = process.env, port = 0, platform = process.platform, now = Date.now, onStopRequested = null, agyTransport = null, detectCaller = undefined } = {}) {
  const paths = pathsFor(home);
  const loaded = loadConfig(paths.config);
  if (!loaded.ok) throw Object.assign(new Error(`Invalid config ${paths.config}:\n- ${loaded.errors.join('\n- ')}`), { code: 'invalid-config' });
  const config = loaded.config;

  const { token } = ensureToken(paths.token);
  // A state file can outlive a crashed daemon and its pid can be reused, so only a daemon that answers counts.
  const existing = readDaemonState(paths);
  if (existing && isPidAlive(existing.pid)) {
    const probe = await httpJson({ port: existing.port, path: '/health', token, timeoutMs: 2000 });
    if (probe.status === 200 && probe.data?.id === 'tether-bridge') {
      throw Object.assign(new Error(`A tether daemon already runs (pid ${existing.pid}, port ${existing.port}).`), { code: 'already-running' });
    }
  }

  const log = createActivityLog(paths.activityLog, { maxBytes: config.log.maxBytes, keepFiles: config.log.keepFiles, secrets: () => [token] });
  const bridge = createBridge({ config, paths, token, env, now, log, platform, agyTransport, detectCaller });
  for (const warning of loaded.warnings) log.write('config-warning', { detail: warning });

  let lastAuthLog = 0;
  let authRejected = 0;
  let closing = null;

  const server = createServer(async (req, res) => {
    const reply = (status, body) => {
      if (res.headersSent || res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const address = server.address();
    if (!hostAllowed(req.headers.host, address?.port)) return reply(403, fail('bad-host', 'Only loopback host names are accepted.'));
    if (!tokenMatches(req.headers.authorization, token)) {
      authRejected++;
      if (now() - lastAuthLog > DAEMON_LIMITS.authLogIntervalMs) {
        log.write('auth-rejected', { reason: req.headers.authorization ? 'wrong-token' : 'no-token', count: authRejected });
        lastAuthLog = now();
        authRejected = 0;
      }
      res.setHeader('www-authenticate', 'Bearer');
      return reply(401, fail('unauthorized', 'Missing or wrong bearer token.'));
    }

    const url = new URL(req.url, `http://${BIND_HOST}`);
    const route = `${req.method} ${url.pathname}`;
    let body = {};
    if (req.method === 'POST') {
      try { body = await readBody(req, DAEMON_LIMITS.requestBytes); } catch (error) { return reply(error.status || 400, fail('bad-request', error.message)); }
      if (!isPlainObject(body)) return reply(400, fail('bad-request', 'The request body must be a JSON object.'));
    }
    try {
      switch (route) {
        case 'GET /health': return reply(200, { ok: true, id: 'tether-bridge', version: VERSION, pid: process.pid });
        case 'GET /status': return reply(200, bridge.status());
        case 'POST /send': return reply(200, await bridge.sendFromAgent({ message: body.message, threadId: body.threadId, workingDir: body.workingDir, from: body.from ?? null, agentChatId: body.agentChatId, meta: isPlainObject(body.meta) ? body.meta : null }));
        case 'POST /agy': {
          const controller = new AbortController();
          res.on('close', () => controller.abort());
          return reply(200, await bridge.agy({ tool: body.tool, args: isPlainObject(body.args) ? body.args : {}, projectDir: body.projectDir, threadId: body.threadId ?? null, mode: body.mode === 'interactive' ? 'interactive' : 'headless' }, { signal: controller.signal }));
        }
        case 'POST /read': {
          const controller = new AbortController();
          res.on('close', () => controller.abort());
          return reply(200, await bridge.read({ threadId: body.threadId, waitSeconds: body.waitSeconds, afterSeq: body.afterSeq, limit: body.limit }, { signal: controller.signal }));
        }
        case 'POST /inbox': return reply(200, bridge.inbox({ limit: body.limit, includeDone: body.includeDone }));
        case 'POST /reply': return reply(200, bridge.reply({ threadId: body.threadId, messageId: body.messageId, text: body.text }));
        case 'POST /kill': return reply(200, bridge.engageKill(typeof body.by === 'string' ? body.by.slice(0, 40) : 'api'));
        case 'POST /resume': return reply(200, bridge.releaseKill());
        case 'POST /stop':
          reply(200, { ok: true, stopping: true });
          setImmediate(() => { (onStopRequested ? onStopRequested() : close()).catch(() => {}); });
          return undefined;
        default: return reply(404, fail('not-found', `No route ${route}.`));
      }
    } catch (error) {
      log.write('api-error', { detail: error.message });
      return reply(500, fail('internal-error', error.message));
    }
  });
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;

  await new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, BIND_HOST, resolvePromise);
  });
  const boundPort = server.address().port;
  atomicWriteJson(paths.daemonState, { pid: process.pid, port: boundPort, host: BIND_HOST, startedAt: new Date(now()).toISOString(), version: VERSION });
  log.write('daemon-start', { port: boundPort, detail: `pid ${process.pid}, ${bridge.workspaces.dirs.length} workspace(s)` });

  async function close() {
    if (closing) return closing;
    closing = (async () => {
      await bridge.stop();
      await new Promise(resolvePromise => {
        server.close(() => resolvePromise());
        server.closeAllConnections?.();
      });
      const state = readDaemonState(paths);
      if (state?.pid === process.pid) { try { unlinkSync(paths.daemonState); } catch {} }
      log.write('daemon-stop', { detail: `pid ${process.pid}` });
    })();
    return closing;
  }

  return { port: boundPort, host: BIND_HOST, server, bridge, paths, config, close };
}
