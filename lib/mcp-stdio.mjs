import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail } from './util.mjs';

export const MAX_LINE_CHARS = 1024 * 1024;

// Minimal MCP server over newline-delimited JSON-RPC 2.0 on stdio (initialize, ping, tools/list, tools/call,
// notifications/cancelled). handleTool(name, args, signal, meta) returns a plain object; { ok: false } becomes isError.
// meta is the client's params._meta object (or null), passed through untouched.
export function createMcpServer({ serverInfo, tools, validate, handleTool, writeMessage }) {
  const inFlight = new Map();
  const write = typeof writeMessage === 'function' ? writeMessage : msg => { try { process.stdout.write(JSON.stringify(msg) + '\n'); } catch {} };
  const result = (id, value) => write({ jsonrpc: '2.0', id, result: value });
  const error = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });

  async function handleToolCall(params, signal) {
    const name = typeof params?.name === 'string' ? params.name : '';
    const args = params?.arguments === undefined ? {} : params.arguments;
    const meta = params?._meta && typeof params._meta === 'object' && !Array.isArray(params._meta) ? params._meta : null;
    let payload = validate(name, args);
    if (!payload) {
      try {
        payload = await handleTool(name, args, signal, meta);
      } catch (err) {
        payload = fail('internal-error', err?.message || String(err));
      }
    }
    return {
      isError: payload?.ok === false,
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }]
    };
  }

  async function dispatchMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) { error(null, -32600, 'Invalid Request'); return; }
    const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined;
    const method = typeof msg.method === 'string' ? msg.method : '';
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
    if (!hasId) {
      if (method === 'notifications/cancelled') {
        try { inFlight.get(params.requestId)?.abort(new Error('Cancelled by client')); } catch {}
      }
      return;
    }
    if (method === 'initialize') {
      const protocolVersion = typeof params.protocolVersion === 'string' && params.protocolVersion.trim() ? params.protocolVersion.trim() : '2024-11-05';
      result(msg.id, { protocolVersion, capabilities: { tools: {} }, serverInfo });
      return;
    }
    if (method === 'ping') { result(msg.id, {}); return; }
    if (method === 'tools/list') { result(msg.id, { tools }); return; }
    if (method === 'tools/call') {
      const controller = new AbortController();
      inFlight.set(msg.id, controller);
      try {
        result(msg.id, await handleToolCall(params, controller.signal));
      } finally {
        inFlight.delete(msg.id);
      }
      return;
    }
    error(msg.id, -32601, `Method not found: ${method}`);
  }

  return { serverInfo, tools, dispatchMessage, handleToolCall };
}

export function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  const norm = p => { let r = p; try { r = realpathSync(p); } catch { r = resolve(p); } return process.platform === 'win32' ? r.toLowerCase() : r; };
  try { return norm(fileURLToPath(metaUrl)) === norm(process.argv[1]); } catch { return false; }
}

export function startStdioServer(server) {
  const pending = new Set();
  const track = parsed => {
    const task = server.dispatchMessage(parsed).catch(err => {
      if (parsed && Object.hasOwn(parsed, 'id')) {
        try { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, error: { code: -32603, message: err?.message || 'Internal error' } }) + '\n'); } catch {}
      }
    });
    pending.add(task);
    task.finally(() => pending.delete(task));
  };
  const parseLine = line => {
    try { return JSON.parse(line); } catch {
      try { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n'); } catch {}
      return undefined;
    }
  };
  process.stdout.on('error', () => {});
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    buffer += chunk;
    // A single JSON-RPC line is bounded; drop a runaway line instead of growing without limit.
    if (buffer.length > MAX_LINE_CHARS && !buffer.includes('\n')) buffer = '';
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      const parsed = parseLine(line);
      if (parsed !== undefined) track(parsed);
    }
  });
  process.stdin.on('end', () => {
    const line = buffer.trim();
    if (line) { const parsed = parseLine(line); if (parsed !== undefined) track(parsed); }
    Promise.allSettled([...pending]).finally(() => process.exit(0));
  });
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => process.exit(0));
}
