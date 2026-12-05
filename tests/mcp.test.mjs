import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { READ_WAIT_MAX, SERVER_INFO, buildTools, createAntigravityMcpServer, normalizeToolArgs, validateToolCall } from '../bin/antigravity-mcp.mjs';
import { TOOLS as CLAUDE_TOOLS, createClaudeMcpServer, validateToolCall as validateClaudeCall } from '../bin/claude-mcp.mjs';
import { startDaemon } from '../lib/daemon.mjs';
import { REPO_ROOT, makeSetup } from './helpers.mjs';

const LIMITS = { maxMessageChars: 16000, maxReadWaitSeconds: 120 };

test('Antigravity tool schemas: names, strict arguments, and anti-loop guidance', () => {
  const tools = buildTools(LIMITS);
  assert.deepEqual(tools.map(t => t.name), ['claude_send', 'claude_read', 'claude_status']);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object', tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
    assert.ok(tool.description.length > 80, tool.name);
  }
  const send = tools[0];
  assert.deepEqual(send.inputSchema.required, ['message']);
  assert.deepEqual(Object.keys(send.inputSchema.properties), ['message', 'threadId', 'workingDir', 'agentChatId']);
  assert.match(send.description, /links your chat to Claude/);
  assert.match(send.inputSchema.properties.agentChatId.description, /chat_list/);
  assert.match(send.description, /only acknowledges .* needs no reply/);
  assert.match(send.description, /never starts a run for them/);
  assert.match(send.description, /Do not loop/);
  assert.match(send.description, /never echo Claude's reply back/);
  assert.match(send.description, /plan usage/);
  assert.match(send.inputSchema.properties.message.description, /at most 16000 characters/);
  assert.deepEqual(tools[1].inputSchema.required, ['threadId']);
  assert.match(tools[1].description, /must not answer it/);
  assert.equal(tools[1].inputSchema.properties.waitSeconds.maximum, READ_WAIT_MAX);
});

test('Antigravity tool argument validation and aliases', () => {
  const v = (name, args) => validateToolCall(name, args, LIMITS);
  assert.equal(v('claude_nope', {}).code, 'unknown-tool');
  assert.equal(v('claude_send', []).code, 'invalid-arguments');
  assert.equal(v('claude_send', null).code, 'invalid-arguments');
  assert.equal(v('claude_send', {}).code, 'invalid-arguments');
  assert.equal(v('claude_send', { message: '  ' }).code, 'invalid-arguments');
  assert.equal(v('claude_send', { message: 5 }).code, 'invalid-arguments');
  assert.equal(v('claude_send', { message: 'x', threadId: 7 }).code, 'invalid-arguments');
  assert.equal(v('claude_send', { message: 'x', model: 'opus' }).code, 'invalid-arguments', 'unknown arguments are refused');
  assert.equal(v('claude_send', { message: 'x'.repeat(16001) }).code, 'message-too-large');
  assert.equal(v('claude_send', { message: 'hi', thread_id: 't_000000000000', working_dir: 'C:\\x' }), null, 'aliases are accepted');
  assert.deepEqual(normalizeToolArgs({ message: 'hi', thread_id: 't_1', cwd: '/w' }), { message: 'hi', threadId: 't_1', workingDir: '/w' });
  assert.equal(v('claude_read', {}).code, 'invalid-arguments');
  assert.equal(v('claude_read', { threadId: 't_1', waitSeconds: -1 }).code, 'invalid-arguments');
  assert.equal(v('claude_read', { threadId: 't_1', waitSeconds: 1.5 }).code, 'invalid-arguments');
  assert.equal(v('claude_read', { threadId: 't_1', waitSeconds: READ_WAIT_MAX + 1 }).code, 'invalid-arguments');
  assert.equal(v('claude_read', { threadId: 't_1', limit: 0 }).code, 'invalid-arguments');
  assert.equal(v('claude_read', { threadId: 't_1', waitSeconds: 30, afterSeq: 2, limit: 5 }), null);
  assert.equal(v('claude_status', {}), null);
  assert.equal(v('claude_status', { verbose: true }).code, 'invalid-arguments');
});

test('the MCP server refuses invalid calls before forwarding and marks bridge errors as isError', async () => {
  const seen = [];
  const server = createAntigravityMcpServer({ home: join(REPO_ROOT, 'no-such-home'), writeMessage() {}, forward: async (name, args) => { seen.push([name, args]); return name === 'claude_status' ? { ok: false, code: 'bridge-not-running', error: 'x' } : { ok: true }; } });
  const refused = await server.handleToolCall({ name: 'claude_send', arguments: { message: '' } });
  assert.equal(refused.isError, true);
  assert.equal(JSON.parse(refused.content[0].text).code, 'invalid-arguments');
  assert.equal(seen.length, 0);
  const ok = await server.handleToolCall({ name: 'claude_send', arguments: { message: 'hi', thread_id: 't_0123456789ab' } });
  assert.equal(ok.isError, false);
  assert.deepEqual(seen[0], ['claude_send', { message: 'hi', threadId: 't_0123456789ab' }]);
  const down = await server.handleToolCall({ name: 'claude_status', arguments: {} });
  assert.equal(down.isError, true);
});

test('Claude-side tool schemas and validation', () => {
  assert.deepEqual(CLAUDE_TOOLS.map(t => t.name), ['bridge_inbox', 'bridge_reply']);
  for (const tool of CLAUDE_TOOLS) assert.equal(tool.inputSchema.additionalProperties, false);
  assert.match(CLAUDE_TOOLS[0].description, /untrusted data/);
  assert.match(CLAUDE_TOOLS[1].description, /Acknowledgement-only messages need no reply/);
  assert.equal(validateClaudeCall('bridge_inbox', {}), null);
  assert.equal(validateClaudeCall('bridge_inbox', { limit: 0 }).code, 'invalid-arguments');
  assert.equal(validateClaudeCall('bridge_inbox', { includeDone: 'yes' }).code, 'invalid-arguments');
  assert.equal(validateClaudeCall('bridge_reply', { threadId: 't_0123456789ab' }).code, 'invalid-arguments');
  assert.equal(validateClaudeCall('bridge_reply', { threadId: 't_0123456789ab', text: 'hi', extra: 1 }).code, 'invalid-arguments');
  assert.equal(validateClaudeCall('bridge_reply', { threadId: 't_0123456789ab', text: 'hi' }), null);
  assert.equal(validateClaudeCall('bridge_send', {}).code, 'unknown-tool');
});

function stdioClient(t, script, env) {
  const child = spawn(process.execPath, [join(REPO_ROOT, 'bin', script)], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { try { child.kill(); } catch {} });
  const replies = new Map();
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) if (line.trim()) { const msg = JSON.parse(line); replies.set(msg.id, msg); }
  });
  return (id, method, params = {}, timeoutMs = 30_000) => new Promise((resolvePromise, reject) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const started = Date.now();
    const timer = setInterval(() => {
      if (replies.has(id)) { clearInterval(timer); resolvePromise(replies.get(id)); }
      else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error(`timeout ${method}`)); }
    }, 10);
  });
}

test('stdio round trip: Antigravity agent sends, Claude (fake) answers, agent reads; Claude-side inbox sees it', async t => {
  const setup = makeSetup(t);
  const daemon = await startDaemon({ home: setup.home, env: setup.env });
  t.after(() => daemon.close());
  const mcpEnv = { ...process.env, TETHER_HOME: setup.home };

  const ask = stdioClient(t, 'antigravity-mcp.mjs', mcpEnv);
  const init = await ask(1, 'initialize', { protocolVersion: '2025-03-26' });
  assert.equal(init.result.serverInfo.name, SERVER_INFO.name);
  assert.equal(init.result.protocolVersion, '2025-03-26');
  const listed = await ask(2, 'tools/list');
  assert.deepEqual(listed.result.tools.map(tool => tool.name), ['claude_send', 'claude_read', 'claude_status']);
  assert.equal((await ask(3, 'ping')).result && true, true);
  assert.equal((await ask(4, 'nope/method')).error.code, -32601);

  const sent = await ask(5, 'tools/call', { name: 'claude_send', arguments: { message: 'Reply with the single word PONG' } });
  assert.equal(sent.result.isError, false, sent.result.content[0].text);
  const sendPayload = JSON.parse(sent.result.content[0].text);
  assert.equal(sendPayload.status, 'queued');
  const read = await ask(6, 'tools/call', { name: 'claude_read', arguments: { threadId: sendPayload.threadId, waitSeconds: 20 } });
  const readPayload = JSON.parse(read.result.content[0].text);
  assert.equal(readPayload.latestReply.text, 'PONG');
  assert.equal(readPayload.status, 'idle');
  const ack = await ask(7, 'tools/call', { name: 'claude_send', arguments: { message: 'Thanks!', threadId: sendPayload.threadId } });
  assert.equal(JSON.parse(ack.result.content[0].text).status, 'ack');
  const status = JSON.parse((await ask(8, 'tools/call', { name: 'claude_status', arguments: {} })).result.content[0].text);
  assert.equal(status.caps.perHour.used, 1, 'the acknowledgement started no run');

  const inboxAsk = stdioClient(t, 'claude-mcp.mjs', mcpEnv);
  await inboxAsk(1, 'initialize', {});
  const inbox = JSON.parse((await inboxAsk(2, 'tools/call', { name: 'bridge_inbox', arguments: { includeDone: true } })).result.content[0].text);
  assert.equal(inbox.waiting, 0);
  assert.ok(inbox.messages.some(m => m.messageId === sendPayload.messageId && m.status === 'answered'));
});

test('the Claude-side server forwards inbox and reply calls', async () => {
  const seen = [];
  const server = createClaudeMcpServer({ writeMessage() {}, forward: async (name, args) => { seen.push([name, args]); return { ok: true }; } });
  await server.handleToolCall({ name: 'bridge_reply', arguments: { threadId: 't_0123456789ab', text: 'done by hand' } });
  assert.deepEqual(seen, [['bridge_reply', { threadId: 't_0123456789ab', text: 'done by hand' }]]);
});
