// Finds which Antigravity chat made a claude_send call, the same way the agy-powertools plugin finds the caller of its
// chat tools: while the call is pending, the calling chat's transcript ends with a planner step whose tool call to this
// MCP server has not produced a result yet. Only the chat id is taken from a transcript; nothing else is read or kept.
import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CHAT_ID_RE, normalizeChatId } from './links.mjs';
import { envGet, isPlainObject } from './util.mjs';

export const CALLER_LIMITS = Object.freeze({
  scanChats: 24,
  scanMaxAgeMs: 10 * 60_000,
  brainEntries: 5000,
  tailWindows: [64 * 1024, 512 * 1024, 2 * 1024 * 1024],
  retryDelaysMs: [0, 200, 500, 900]
});

// Same aliases the agent may use for its own chat id; the order of meta keys follows the plugin (parent first, so a
// child run inside a chat resolves to the top-level chat when the client says which one it is).
export const META_ID_KEYS = Object.freeze(['parentConversationId', 'conversationId', 'cascadeId', 'chatId']);

export function antigravityAppDataDir(configured, env = process.env, home = homedir()) {
  if (configured) return configured;
  const fromEnv = String(envGet(env, 'ANTIGRAVITY_APP_DATA_DIR') || '').trim();
  return fromEnv || join(home, '.gemini', 'antigravity');
}

export function transcriptPathFor(appDataDir, chatId) {
  const logs = join(appDataDir, 'brain', chatId, '.system_generated', 'logs');
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const file = join(logs, name);
    try { if (statSync(file).isFile()) return file; } catch {}
  }
  return '';
}

function readSlice(file, start, length) {
  let fd = null;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.allocUnsafe(length);
    const read = readSync(fd, buf, 0, length, start);
    return buf.subarray(0, read).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) try { closeSync(fd); } catch {}
  }
}

// Complete JSON lines from the end of a transcript, widening the window until it holds a planner step.
export function readTranscriptTail(file) {
  let size = 0;
  try { size = statSync(file).size; } catch { return []; }
  if (!size) return [];
  let steps = [];
  for (const window of CALLER_LIMITS.tailWindows) {
    const length = Math.min(size, window);
    const start = size - length;
    const lines = readSlice(file, start, length).split('\n');
    if (start > 0) lines.shift();
    steps = [];
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      try { const obj = JSON.parse(t); if (isPlainObject(obj)) steps.push(obj); } catch {}
    }
    if (start === 0 || steps.some(s => s.type === 'PLANNER_RESPONSE')) return steps;
  }
  return steps;
}

function decodeMaybeJson(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']')) || (t.startsWith('"') && t.endsWith('"'))) {
    try { return JSON.parse(t); } catch {}
  }
  return value;
}

const serverMatches = (name, serverName) => {
  const n = String(name || '').trim().toLowerCase();
  const s = serverName.toLowerCase();
  return n === s || n.endsWith(`_${s}`) || n.endsWith(`/${s}`) || n.endsWith(`:${s}`);
};

// One planner tool call as its arguments when it is a claude_send call to the tether server, else null.
export function extractSendCall(toolCall, serverName = 'tether') {
  if (!isPlainObject(toolCall)) return null;
  const name = String(toolCall.name || '').trim().toLowerCase();
  if (!name) return null;
  let args = decodeMaybeJson(toolCall.args);
  if (!isPlainObject(args)) args = {};
  if (name === 'call_mcp_tool' || name.endsWith(':call_mcp_tool') || name.endsWith('_call_mcp_tool')) {
    const server = decodeMaybeJson(args.ServerName ?? args.serverName ?? args.server_name ?? '');
    const tool = String(decodeMaybeJson(args.ToolName ?? args.toolName ?? args.tool_name ?? '') || '').trim().toLowerCase();
    if (!serverMatches(server, serverName) || tool !== 'claude_send') return null;
    const inner = decodeMaybeJson(args.Arguments ?? args.arguments ?? {});
    return isPlainObject(inner) ? inner : {};
  }
  const s = serverName.toLowerCase();
  if (name.endsWith('claude_send') && name.includes(s)) return args;
  return null;
}

// claude_send calls of the newest planner step that have no result line yet (logic of the plugin's inFlightChatCalls).
export function inFlightSendCalls(steps, serverName = 'tether') {
  let results = 0;
  for (let i = steps.length - 1; i >= 0; i--) {
    const type = String(steps[i]?.type || '');
    if (type === 'PLANNER_RESPONSE') {
      const calls = Array.isArray(steps[i].tool_calls) ? steps[i].tool_calls : [];
      if (!calls.length || results >= calls.length) return [];
      return calls.map(c => extractSendCall(c, serverName)).filter(Boolean);
    }
    if (type === 'GENERIC' || type === 'ERROR_MESSAGE') results += 1;
    else if (type === 'USER_INPUT') return [];
  }
  return [];
}

const normText = v => String(v ?? '').replace(/\r\n?/g, '\n').trim();
export const sendMatches = (recorded, message) => typeof recorded?.message === 'string' && normText(recorded.message) === normText(message);

function chatHasPendingSend(appDataDir, chatId, message, serverName) {
  const file = transcriptPathFor(appDataDir, chatId);
  if (!file) return false;
  return inFlightSendCalls(readTranscriptTail(file), serverName).some(call => sendMatches(call, message));
}

// Recently written transcripts, newest first, bounded.
function recentChats(appDataDir, nowMs) {
  let names = [];
  try { names = readdirSync(join(appDataDir, 'brain')).slice(0, CALLER_LIMITS.brainEntries); } catch { return null; }
  const out = [];
  for (const name of names) {
    if (!CHAT_ID_RE.test(name)) continue;
    const file = transcriptPathFor(appDataDir, name);
    if (!file) continue;
    let mtimeMs = 0;
    try { mtimeMs = statSync(file).mtimeMs; } catch { continue; }
    if (nowMs - mtimeMs <= CALLER_LIMITS.scanMaxAgeMs) out.push({ id: name, mtimeMs });
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, CALLER_LIMITS.scanChats).map(c => c.id);
}

// A chat Antigravity knows has a folder under brain/. Other MCP clients (for example OpenCode) may send ids of their own.
function isAntigravityChat(appDataDir, chatId) {
  try { return statSync(join(appDataDir, 'brain', chatId)).isDirectory(); } catch { return false; }
}

// Returns { id, source } or { id: null, reason }. meta ids come from the MCP client and are taken as given when
// Antigravity has a brain folder for that chat; a declared id (typed by the agent) is linked only when that chat's
// transcript shows this pending call, unless trustDeclared is set. A sender that is not an Antigravity chat at all
// (another MCP client) ends with reason "not-found" and an unlinked thread.
export async function detectCallingChat({
  appDataDir,
  message,
  meta = null,
  declared = '',
  serverName = 'tether',
  trustDeclared = false,
  now = Date.now,
  sleep = ms => new Promise(r => setTimeout(r, ms)),
  retryDelaysMs = CALLER_LIMITS.retryDelaysMs
}) {
  for (const key of META_ID_KEYS) {
    const id = normalizeChatId(meta?.[key]);
    if (id && isAntigravityChat(appDataDir, id)) return { id, source: 'meta' };
  }
  const want = normalizeChatId(declared);
  if (declared && !want) return { id: null, reason: 'invalid-declared-id' };
  let brainMissing = false;
  let matches = [];
  for (const delay of retryDelaysMs) {
    if (delay > 0) await sleep(delay);
    if (want && chatHasPendingSend(appDataDir, want, message, serverName)) return { id: want, source: 'declared+transcript' };
    const recent = recentChats(appDataDir, now());
    if (recent === null) { brainMissing = true; break; }
    matches = recent.filter(id => chatHasPendingSend(appDataDir, id, message, serverName));
    if (matches.length) break;
  }
  if (matches.length === 1) {
    if (want && matches[0] !== want) return { id: matches[0], source: 'transcript', note: 'declared-id-mismatch' };
    return { id: matches[0], source: 'transcript' };
  }
  if (matches.length > 1) return { id: null, reason: 'ambiguous' };
  if (want && trustDeclared) return { id: want, source: 'declared' };
  return { id: null, reason: brainMissing ? 'no-transcripts' : want ? 'declared-id-unverified' : 'not-found' };
}
