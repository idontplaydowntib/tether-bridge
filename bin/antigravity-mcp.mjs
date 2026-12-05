#!/usr/bin/env node
// Antigravity-side MCP server: claude_send, claude_read and claude_status. It validates each call and forwards it to the
// local tether daemon over 127.0.0.1 with the bearer token; the daemon owns all state and runs Claude Code.
import { META_ID_KEYS } from '../lib/agy-caller.mjs';
import { callDaemon } from '../lib/client.mjs';
import { DEFAULT_CONFIG, loadConfig } from '../lib/config.mjs';
import { createMcpServer, isMainModule, startStdioServer } from '../lib/mcp-stdio.mjs';
import { pathsFor, tetherHome } from '../lib/paths.mjs';
import { VERSION, fail, isPlainObject } from '../lib/util.mjs';

export const SERVER_INFO = Object.freeze({ name: 'tether-bridge', version: VERSION });
export const READ_WAIT_MAX = 600;
export const READ_LIMIT_MAX = 50;
export const HTTP_GRACE_MS = 15_000;

const NO_LOOP = 'A message that only acknowledges (OK, thanks, done, got it) needs no reply: do not send one. The bridge stores acknowledgement-only messages and never starts a run for them. Do not loop: never re-send the same message, never echo Claude\'s reply back, and send a follow-up only when you need new work or new information.';

export function buildTools({ maxMessageChars, maxReadWaitSeconds }) {
  return [
    {
      name: 'claude_send',
      description: `Send a message to Claude Code through the user's local tether bridge. The bridge queues it and starts one headless Claude Code run in the chosen workspace; Claude works unattended under a fixed permission profile, reports what it held back instead of asking questions, and writes its reply into the thread. Get the reply with claude_read. Omit threadId to start a new thread; pass the threadId from an earlier claude_send to continue it with Claude's context. Sending also links your chat to Claude, Claude being the orchestrator of this project's agents: Claude may then read your recent turns and message you. The bridge finds your chat by itself; the answer's link field says whether it did. Every run spends the user's Claude plan usage and counts against hourly and daily caps. ${NO_LOOP}`,
      inputSchema: {
        type: 'object',
        properties: {
          message: { type: 'string', description: `What you want Claude to do or answer (at most ${maxMessageChars} characters; for longer content write a file inside the workspace and send its path).` },
          threadId: { type: 'string', description: 'Optional. The threadId returned by an earlier claude_send, to continue that conversation.' },
          workingDir: { type: 'string', description: 'Optional. Absolute path of the directory Claude works in; it must be inside one of the workspaces the user allowed (claude_status lists them). Omit it to use the default workspace. A thread keeps the directory it started in.' },
          agentChatId: { type: 'string', description: 'Optional. Your own Antigravity chat id. Only needed when an earlier answer said link.linked: false; find it with the chat tools\' chat_list (the entry with you: true). It is linked only if your chat\'s transcript shows this call.' }
        },
        required: ['message'],
        additionalProperties: false
      }
    },
    {
      name: 'claude_read',
      description: `Read a tether thread: its latest messages and Claude's latest reply. With waitSeconds (up to ${maxReadWaitSeconds}) it waits for the pending run to finish before answering. Reading never starts a run. When status is "idle" the run is over; if the reply only acknowledges, you are done and must not answer it.`,
      inputSchema: {
        type: 'object',
        properties: {
          threadId: { type: 'string', description: 'The threadId returned by claude_send.' },
          waitSeconds: { type: 'integer', minimum: 0, maximum: READ_WAIT_MAX, description: `Optional. Seconds to wait for the pending run to finish (default 0, capped at ${maxReadWaitSeconds} by the user's config).` },
          afterSeq: { type: 'integer', minimum: 0, description: 'Optional. Wait for a reply newer than this message sequence number instead of for the thread to become idle.' },
          limit: { type: 'integer', minimum: 1, maximum: READ_LIMIT_MAX, description: 'Optional. How many recent messages to return (default 10).' }
        },
        required: ['threadId'],
        additionalProperties: false
      }
    },
    {
      name: 'claude_status',
      description: 'Show the tether bridge state: queued and running messages, runs left this hour and day, whether runs are held (kill switch, caps, usage stop line), and the allowed workspaces. Check it before sending when runs may be capped.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    }
  ];
}

export const TOOL_NAMES = Object.freeze(['claude_send', 'claude_read', 'claude_status']);

// Agents often write thread_id or working_dir instead of the schema names. Accept those spellings instead of failing.
const ALIASES = Object.freeze({
  threadId: ['thread_id', 'threadID', 'thread'],
  workingDir: ['working_dir', 'workingDirectory', 'cwd'],
  waitSeconds: ['wait_seconds', 'wait'],
  afterSeq: ['after_seq'],
  // The same spellings agy-powertools accepts for chat ids (its ID_ALIASES), plus agent-specific ones.
  agentChatId: ['agent_chat_id', 'agentChatID', 'fromChatId', 'from_chat_id', 'fromChatID', 'chatId', 'chat_id', 'chatID', 'conversationId', 'conversation_id', 'cascadeId', 'cascade_id']
});

export function normalizeToolArgs(args) {
  if (!isPlainObject(args)) return args;
  const out = { ...args };
  for (const [canonical, aliases] of Object.entries(ALIASES)) {
    for (const alias of aliases) {
      if (!Object.hasOwn(out, alias)) continue;
      if (out[canonical] === undefined) out[canonical] = out[alias];
      delete out[alias];
    }
  }
  return out;
}

const ALLOWED_KEYS = Object.freeze({
  claude_send: ['message', 'threadId', 'workingDir', 'agentChatId'],
  claude_read: ['threadId', 'waitSeconds', 'afterSeq', 'limit'],
  claude_status: []
});

export function validateToolCall(name, rawArgs, { maxMessageChars }) {
  if (!TOOL_NAMES.includes(name)) return fail('unknown-tool', `Unknown tool: ${name || '(none)'}`);
  if (rawArgs !== undefined && !isPlainObject(rawArgs)) return fail('invalid-arguments', 'Arguments must be an object.');
  const args = normalizeToolArgs(rawArgs ?? {});
  const extra = Object.keys(args).filter(key => !ALLOWED_KEYS[name].includes(key));
  if (extra.length) return fail('invalid-arguments', `Unknown argument(s) for ${name}: ${extra.join(', ')}.`);
  for (const key of ['message', 'threadId', 'workingDir', 'agentChatId']) {
    if (args[key] !== undefined && typeof args[key] !== 'string') return fail('invalid-arguments', `${key} must be a string.`);
  }
  if (args.agentChatId !== undefined && args.agentChatId.length > 128) return fail('invalid-arguments', 'agentChatId is longer than 128 characters.');
  if (name === 'claude_send') {
    if (typeof args.message !== 'string' || !args.message.trim()) return fail('invalid-arguments', 'message is required and must not be empty.');
    if (args.message.length > maxMessageChars) return fail('message-too-large', `message is ${args.message.length} characters; the limit is ${maxMessageChars}. Write long content to a file inside the workspace and send its path instead.`);
  }
  if (name === 'claude_read') {
    if (typeof args.threadId !== 'string' || !args.threadId.trim()) return fail('invalid-arguments', 'threadId is required (from claude_send).');
    if (args.waitSeconds !== undefined && (!Number.isInteger(args.waitSeconds) || args.waitSeconds < 0 || args.waitSeconds > READ_WAIT_MAX)) return fail('invalid-arguments', `waitSeconds must be an integer from 0 to ${READ_WAIT_MAX}.`);
    if (args.afterSeq !== undefined && (!Number.isInteger(args.afterSeq) || args.afterSeq < 0)) return fail('invalid-arguments', 'afterSeq must be a non-negative integer.');
    if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > READ_LIMIT_MAX)) return fail('invalid-arguments', `limit must be an integer from 1 to ${READ_LIMIT_MAX}.`);
  }
  return null;
}

// Chat ids the MCP client may put into params._meta; only these keys are forwarded.
export function clientChatMeta(meta) {
  if (!isPlainObject(meta)) return null;
  const out = {};
  for (const key of META_ID_KEYS) if (typeof meta[key] === 'string' && meta[key].length <= 128) out[key] = meta[key];
  return Object.keys(out).length ? out : null;
}

export function defaultForward({ home }) {
  // The daemon waits up to about 1.6 s for the calling chat's transcript, as the agy-powertools plugin does.
  return (name, args, signal, meta) => {
    if (name === 'claude_send') return callDaemon('POST', '/send', { message: args.message, threadId: args.threadId, workingDir: args.workingDir, agentChatId: args.agentChatId, meta: clientChatMeta(meta) }, { home, signal, timeoutMs: 30_000 });
    if (name === 'claude_read') {
      const waitMs = (args.waitSeconds ?? 0) * 1000;
      return callDaemon('POST', '/read', { threadId: args.threadId, waitSeconds: args.waitSeconds, afterSeq: args.afterSeq, limit: args.limit }, { home, signal, timeoutMs: waitMs + HTTP_GRACE_MS });
    }
    return callDaemon('GET', '/status', undefined, { home, signal });
  };
}

export function createAntigravityMcpServer({ home = tetherHome(), writeMessage, forward } = {}) {
  // The daemon re-checks every limit; the MCP server only uses them to describe the tools and to refuse early.
  const loaded = loadConfig(pathsFor(home).config);
  const caps = loaded.ok ? loaded.config.caps : DEFAULT_CONFIG.caps;
  const limits = { maxMessageChars: caps.maxMessageChars, maxReadWaitSeconds: caps.maxReadWaitSeconds };
  const send = forward || defaultForward({ home });
  return createMcpServer({
    serverInfo: SERVER_INFO,
    tools: buildTools(limits),
    writeMessage,
    validate: (name, args) => validateToolCall(name, args, limits),
    handleTool: (name, args, signal, meta) => send(name, normalizeToolArgs(args ?? {}), signal, meta)
  });
}

if (isMainModule(import.meta.url)) startStdioServer(createAntigravityMcpServer());
