import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { META_ID_KEYS, detectCallingChat, extractSendCall, inFlightSendCalls } from '../lib/agy-caller.mjs';
import { createAgyTransport, liveRuntimes, powertoolsDataDirs } from '../lib/agy-transport.mjs';
import { buildClaudeArgs } from '../lib/claude-runner.mjs';
import { validateConfig } from '../lib/config.mjs';
import { startDaemon } from '../lib/daemon.mjs';
import { openLinkRegistry } from '../lib/links.mjs';
import { ALL_ORCHESTRATOR_TOOLS, ORCHESTRATOR_TOOLS, orchestratorToolRules } from '../lib/orchestrator.mjs';
import { callDaemon } from '../lib/client.mjs';
import { clientChatMeta, normalizeToolArgs as normalizeAgentArgs, validateToolCall as validateAgentCall } from '../bin/antigravity-mcp.mjs';
import { TOOLS, createOrchestratorMcpServer, normalizeToolArgs, parseServerArgs, toolsFor, validateToolCall } from '../bin/orchestrator-mcp.mjs';
import { REPO_ROOT, activity, argAfter, argList, makeBridge, makeSetup, records } from './helpers.mjs';

const A = 'chat-agent-a';
const B = 'chat-agent-b';
const Z = 'chat-private-z';
const SECRET = `${['sk', 'ant', 'api03'].join('-')}-${'Q'.repeat(30)}`;
const fast = detect => opts => detect({ ...opts, retryDelaysMs: [0] });

function tempDir(t, prefix = 'tether-orch-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

// Transcript steps shaped like the agy-powertools test fixtures (call_mcp_tool with ServerName, ToolName, Arguments).
const mcpCall = (tool, args, server = 'tether') => ({ name: 'call_mcp_tool', args: { ServerName: server, ToolName: tool, Arguments: JSON.stringify(args), toolAction: 'Calling' } });
function writeTranscript(appDataDir, chatId, steps) {
  const dir = join(appDataDir, 'brain', chatId, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'transcript_full.jsonl');
  writeFileSync(file, steps.map(s => JSON.stringify(s)).join('\n') + '\n');
  return file;
}
const pendingSend = (appDataDir, chatId, message, server) => writeTranscript(appDataDir, chatId, [
  { step_index: 0, type: 'USER_INPUT', content: 'please ask claude' },
  { step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [mcpCall('claude_send', { message }, server)] }
]);

// A stand-in for the agy-powertools chat service with the parts of its contract tether relies on: a caller is required,
// chat_list returns every chat of the caller's folder (linked or not), a chat cannot message itself.
function fakePlugin({ chats = [A, B, Z] } = {}) {
  const calls = [];
  const state = { titles: Object.fromEntries(chats.map(id => [id, `Title of ${id}`])), next: 0, entries: null, fail: null };
  const transport = {
    async call(tool, args, meta) {
      calls.push({ tool, args, meta });
      if (state.fail) return state.fail;
      const caller = meta?.conversationId;
      if (!caller || !state.titles[caller]) return { ok: false, code: 'caller-unknown', error: 'no caller' };
      const callerInfo = { id: caller, source: 'meta' };
      switch (tool) {
        case 'chat_list': return { ok: true, you: { id: caller, title: state.titles[caller] }, chats: Object.keys(state.titles).map(id => ({ id, title: state.titles[id], status: id === A ? 'running' : 'idle' })), caller: callerInfo };
        case 'chat_read': {
          const entries = state.entries || Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'agent' : 'user', step: i, text: `turn ${i}` }));
          return { ok: true, chatId: args.chatId, title: state.titles[args.chatId], status: 'idle', entries: entries.slice(-args.limit), caller: callerInfo };
        }
        case 'chat_send':
          if (args.chatId === caller) return { ok: false, code: 'self-send', error: 'a chat cannot message itself' };
          return { ok: true, messageId: 'm1', chatId: args.chatId, delivery: 'delivered', model: args.model ? { label: `${args.model} (${args.strength || 'Low'})` } : 'inherited', caller: callerInfo };
        case 'chat_create': {
          const id = `chat-new-${++state.next}`;
          state.titles[id] = args.title || '';
          return { ok: true, chatId: id, title: args.title || '', firstMessage: args.message ? 'delivered' : 'none', model: 'inherited', caller: callerInfo };
        }
        case 'chat_archive': return { ok: true, chatId: args.chatId, archived: true, caller: callerInfo };
        case 'chat_models': return { ok: true, current: { label: 'Model X (High)' }, models: [{ model: 'Model X', strengths: ['Low', 'High'] }], caller: callerInfo };
        default: return { ok: false, code: 'unknown-tool', error: tool };
      }
    }
  };
  return { transport, calls, state };
}

async function linkedSetup(t, { config = {}, chats, waitRun = true } = {}) {
  const setup = makeSetup(t, { config });
  mkdirSync(join(setup.agyApp, 'brain', A), { recursive: true });
  const plugin = fakePlugin({ chats });
  const bridge = makeBridge(t, setup, { agyTransport: plugin.transport, detectCaller: fast(detectCallingChat) });
  const sent = await bridge.sendFromAgent({ message: 'Plan the refactor', meta: { conversationId: A } });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  assert.equal(sent.link?.linked, true, JSON.stringify(sent.link));
  if (waitRun) await bridge.read({ threadId: sent.threadId, waitSeconds: 20 });
  const call = (tool, args = {}, extra = {}) => bridge.agy({ tool, args, projectDir: setup.ws, threadId: sent.threadId, ...extra });
  const interactive = (tool, args = {}) => bridge.agy({ tool, args, projectDir: setup.ws, mode: 'interactive' });
  return { setup, bridge, plugin, sent, call, interactive };
}

// ---- link registry ------------------------------------------------------------------------------------------------

test('link registry: persists as JSONL, keeps origin, scopes by project, survives corrupt lines and stays bounded', t => {
  const dir = tempDir(t);
  const file = join(dir, 'links.jsonl');
  const proj = join(dir, 'proj');
  let clock = 1000;
  const reg = openLinkRegistry(file, { maxLinks: 10, now: () => clock++ });
  reg.linkAgent({ chatId: A, projectDir: proj, threadId: 't_0123456789ab', source: 'transcript' });
  reg.linkCreated({ chatId: 'chat-made-1', projectDir: proj, title: 'Worker', relayChatId: A });
  reg.linkAgent({ chatId: 'chat-made-1', projectDir: join(proj, 'sub'), threadId: 't_0123456789ac', source: 'meta' });
  assert.throws(() => reg.linkAgent({ chatId: '../etc', projectDir: proj }), { code: 'invalid-chat-id' });

  writeFileSync(file, readFileSync(file, 'utf8') + '{not json\n{"chatId":"x y","origin":"agent","projectDirs":["/p"]}\n');
  const again = openLinkRegistry(file, { maxLinks: 10, now: () => clock++ });
  assert.equal(again.size(), 2, 'corrupt and invalid lines are skipped');
  assert.deepEqual([again.get(A).origin, again.get(A).createdByClaude, again.get(A).source], ['agent', false, 'transcript']);
  const made = again.get('chat-made-1');
  assert.deepEqual([made.origin, made.createdByClaude, made.relayChatId], ['claude', true, A], 'a chat Claude created stays created-by-claude after it messages Claude');
  assert.equal(made.projectDirs.length, 2);
  assert.deepEqual(again.visibleTo(proj).map(l => l.chatId).sort(), [A, 'chat-made-1'].sort(), 'links from subdirectories are visible at the project root');
  assert.deepEqual(again.visibleTo(join(dir, 'other')), []);
  assert.deepEqual(again.visibleTo(join(proj, 'sub')).map(l => l.chatId), ['chat-made-1'], 'a subdirectory sees only its own links');

  for (let i = 0; i < 12; i++) again.linkAgent({ chatId: `chat-fill-${i}`, projectDir: proj, source: 'meta' });
  again.markArchived('chat-fill-11');
  again.linkAgent({ chatId: 'chat-fill-12', projectDir: proj, source: 'meta' });
  assert.equal(again.size(), 10);
  assert.equal(again.get('chat-fill-11'), null, 'archived links are evicted first');
  assert.equal(again.get(A), null, 'then the least recently active');
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 10);
});

// ---- caller detection -----------------------------------------------------------------------------------------------

test('caller detection reads only pending claude_send calls to the tether server', async t => {
  const app = tempDir(t);
  const msg = 'Refactor the parser please';
  assert.deepEqual(extractSendCall(mcpCall('claude_send', { message: 'x' })), { message: 'x' });
  assert.equal(extractSendCall(mcpCall('claude_send', { message: 'x' }, 'agy-powertools_chats')), null);
  assert.equal(extractSendCall(mcpCall('claude_read', { threadId: 't' })), null);
  assert.deepEqual(extractSendCall({ name: 'mcp_tether_claude_send', args: { message: 'y' } }), { message: 'y' });
  const planner = { type: 'PLANNER_RESPONSE', tool_calls: [mcpCall('claude_send', { message: msg })] };
  assert.equal(inFlightSendCalls([planner]).length, 1);
  assert.equal(inFlightSendCalls([planner, { type: 'GENERIC' }]).length, 0, 'a call with a result is finished');

  const detect = opts => detectCallingChat({ appDataDir: app, message: msg, retryDelaysMs: [0], ...opts });
  assert.deepEqual(await detect({}), { id: null, reason: 'no-transcripts' });
  mkdirSync(join(app, 'brain'), { recursive: true });
  assert.deepEqual(await detect({}), { id: null, reason: 'not-found' });

  pendingSend(app, A, msg);
  writeTranscript(app, B, [{ type: 'PLANNER_RESPONSE', tool_calls: [mcpCall('claude_send', { message: msg })] }, { type: 'GENERIC' }]);
  writeTranscript(app, Z, [{ type: 'PLANNER_RESPONSE', tool_calls: [mcpCall('claude_send', { message: msg }, 'other-server')] }]);
  assert.deepEqual(await detect({}), { id: A, source: 'transcript' });
  assert.deepEqual(await detect({ declared: A }), { id: A, source: 'declared+transcript' });
  assert.deepEqual(await detect({ declared: B }), { id: A, source: 'transcript', note: 'declared-id-mismatch' }, 'a declared id that did not make the call is not linked');
  assert.deepEqual(await detect({ message: 'something else', declared: B }), { id: null, reason: 'declared-id-unverified' });
  assert.deepEqual(await detect({ message: 'something else', declared: B, trustDeclared: true }), { id: B, source: 'declared' });
  assert.deepEqual(await detect({ declared: '../x' }), { id: null, reason: 'invalid-declared-id' });
  assert.deepEqual(await detect({ meta: { conversationId: Z } }), { id: Z, source: 'meta' }, 'client metadata naming a known Antigravity chat is taken as given');
  assert.deepEqual(await detect({ meta: { parentConversationId: B, conversationId: Z } }), { id: B, source: 'meta' });
  assert.deepEqual(await detect({ message: 'from another client', meta: { conversationId: 'ses-other-client-1' } }), { id: null, reason: 'not-found' }, 'an id Antigravity does not know (another MCP client) is ignored');

  pendingSend(app, B, msg);
  assert.deepEqual(await detect({}), { id: null, reason: 'ambiguous' });
  assert.deepEqual(await detect({ declared: B }), { id: B, source: 'declared+transcript' });

  const old = (Date.now() - 11 * 60_000) / 1000;
  utimesSync(pendingSend(app, B, msg), old, old);
  assert.deepEqual(await detect({}), { id: A, source: 'transcript' }, 'transcripts older than ten minutes are not scanned');
});

test('claude_send links the calling chat; the run gets the orchestrator MCP config, tool rules and role', async t => {
  const setup = makeSetup(t);
  const bridge = makeBridge(t, setup, { detectCaller: fast(detectCallingChat) });
  pendingSend(setup.agyApp, A, 'Please review src');
  const sent = await bridge.sendFromAgent({ message: 'Please review src' });
  assert.deepEqual(sent.link, { linked: true, chatId: A, source: 'transcript' });
  await bridge.read({ threadId: sent.threadId, waitSeconds: 20 });
  const link = bridge.orchestrator.links.get(A);
  assert.deepEqual([link.origin, link.createdByClaude, link.threadIds[0]], ['agent', false, sent.threadId]);
  assert.equal(bridge.store.getThread(sent.threadId).agentChatId, A);

  const [run] = records(setup);
  assert.ok(run.argv.includes('--strict-mcp-config'));
  const cfgFile = argAfter(run.argv, '--mcp-config');
  assert.equal(cfgFile, setup.paths.runMcpConfig);
  assert.ok(run.argv.indexOf('--mcp-config') > run.argv.indexOf('--strict-mcp-config'));
  const cfg = JSON.parse(readFileSync(cfgFile, 'utf8'));
  assert.deepEqual(Object.keys(cfg.mcpServers), ['tether-orchestrator']);
  const entry = cfg.mcpServers['tether-orchestrator'];
  assert.equal(entry.command, process.execPath);
  assert.equal(entry.args[0], join(REPO_ROOT, 'bin', 'orchestrator-mcp.mjs'));
  assert.deepEqual(entry.args.slice(1), ['--project', bridge.store.getThread(sent.threadId).workingDir, '--thread', sent.threadId, '--headless']);
  assert.equal(entry.env.TETHER_HOME, setup.home, 'the server reaches the daemon with the same home and token file');
  assert.equal(entry.env.TETHER_ORCHESTRATOR_MODE, 'headless');
  assert.equal(run.env.TETHER_ORCHESTRATOR_MODE, 'headless', 'processes started under the run inherit the headless marker');
  assert.equal(argList(run.argv, '--allowedTools').some(r => /agy_(un)?link_chat/.test(r)), false, 'a headless run is never allowed to link or unlink');
  for (const rule of orchestratorToolRules()) assert.ok(argList(run.argv, '--allowedTools').includes(rule), rule);
  assert.match(run.stdin, /orchestrator for the Antigravity agents of this project/);
  assert.match(run.stdin, /do not use subagents/);
  assert.match(run.stdin, new RegExp(`came from Antigravity chat ${A}, which is linked to you`));
  assert.ok(activity(setup).some(e => e.event === 'link-added' && e.chatId === A && e.source === 'transcript'));

  const unlinked = await bridge.sendFromAgent({ message: 'nobody made this call', agentChatId: B });
  assert.equal(unlinked.ok, true);
  assert.equal(unlinked.link.linked, false);
  assert.equal(unlinked.link.reason, 'declared-id-unverified');
  assert.match(unlinked.link.note, /cannot read or message the sender/);
  assert.equal(bridge.orchestrator.links.get(B), null, 'an unverified declared id is never linked');
});

test('a sender that is not an Antigravity chat (for example OpenCode) gets a plain reply thread with no link', async t => {
  const setup = makeSetup(t);
  const bridge = makeBridge(t, setup, { detectCaller: fast(detectCallingChat) });
  for (const meta of [null, { conversationId: 'ses-opencode-42' }]) {
    const sent = await bridge.sendFromAgent({ message: `Summarize the changelog ${meta ? 'with meta' : 'plain'}`, meta });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    assert.equal(sent.status, 'queued');
    assert.deepEqual([sent.link.linked, sent.link.reason], [false, 'not-found']);
    assert.match(sent.link.note, /Clients that are not Antigravity chats need nothing more/);
    const read = await bridge.read({ threadId: sent.threadId, waitSeconds: 20 });
    assert.equal(read.status, 'idle');
    assert.match(read.latestReply.text, /^fake reply to: Summarize the changelog/);
    const followUp = bridge.send({ message: 'And the README too', threadId: sent.threadId });
    assert.equal(followUp.ok, true, 'the thread keeps working as a normal reply thread');
    await bridge.read({ threadId: sent.threadId, waitSeconds: 20 });
  }
  assert.equal(bridge.orchestrator.links.size(), 0);
  const runs = records(setup);
  assert.equal(runs.length, 4);
  for (const run of runs) assert.match(run.stdin, /The sender is not an identified Antigravity chat \(it may be another kind of client\), so nothing is linked to it; answer in this thread\./);
});

test('interactive sessions link and unlink chats the user names; headless calls are refused at every layer', async t => {
  const { call, interactive, plugin, bridge, setup } = await linkedSetup(t);
  const before = plugin.calls.length;
  for (const [tool, extra] of [['agy_link_chat', {}], ['agy_unlink_chat', {}], ['agy_link_chat', { mode: 'interactive' }]]) {
    const res = await call(tool, { chatId: Z }, extra);
    assert.deepEqual([res.ok, res.code], [false, 'interactive-only'], `${tool} ${JSON.stringify(extra)}`);
  }
  assert.equal((await bridge.agy({ tool: 'agy_link_chat', args: { chatId: Z }, projectDir: setup.ws })).code, 'interactive-only', 'no mode means headless');
  assert.equal((await bridge.agy({ tool: 'agy_link_chat', args: { chatId: Z }, projectDir: setup.ws, mode: 'interactive', threadId: 'not-a-thread' })).code, 'interactive-only', 'any thread id marks a run');
  assert.equal(plugin.calls.length, before, 'refused link calls never reach the plugin');
  assert.equal(bridge.orchestrator.links.get(Z), null);

  const linked = await interactive('agy_link_chat', { chatId: Z });
  assert.equal(linked.ok, true, JSON.stringify(linked));
  assert.deepEqual([linked.linkReason, linked.archivable, linked.title], ['linked-by-user', false, `Title of ${Z}`]);
  assert.deepEqual(plugin.calls.at(-1).meta, { conversationId: Z }, 'the plugin confirms the chat exists');
  assert.equal((await interactive('agy_link_chat', { chatId: Z })).alreadyLinked, true);
  assert.equal((await interactive('agy_link_chat', { chatId: 'chat-does-not-exist' })).code, 'chat-not-found');

  const listed = await interactive('agy_linked_chats');
  assert.deepEqual(listed.chats.map(c => [c.chatId, c.linkReason]).sort(), [[A, 'messaged-claude'], [Z, 'linked-by-user']].sort());
  assert.equal((await call('agy_chat_read', { chatId: Z })).ok, true, 'user-linked chats are readable, also from headless runs');
  const sent = await call('agy_chat_send', { chatId: Z, message: 'Status?' });
  assert.deepEqual([sent.ok, sent.relayedThrough], [true, A]);
  const archive = await interactive('agy_chat_archive', { chatId: Z });
  assert.deepEqual([archive.ok, archive.code], [false, 'not-created-by-claude']);
  assert.match(archive.error, /was linked by the user/);

  const created = await interactive('agy_chat_create', { title: 'Helper' });
  assert.equal(created.relayedThrough, A);
  assert.equal((await interactive('agy_link_chat', { chatId: created.chatId })).archivable, true, 'a chat Claude created stays archivable');

  const unlinked = await interactive('agy_unlink_chat', { chatId: Z });
  assert.deepEqual([unlinked.ok, unlinked.unlinked], [true, true]);
  assert.equal((await call('agy_chat_read', { chatId: Z })).code, 'not-linked');
  assert.equal((await interactive('agy_unlink_chat', { chatId: Z })).code, 'not-linked');
  const log = activity(setup);
  assert.ok(log.some(e => e.event === 'link-added' && e.chatId === Z && e.origin === 'user'));
  assert.ok(log.some(e => e.event === 'link-removed' && e.chatId === Z));
  assert.ok(log.some(e => e.event === 'agy-refused' && e.code === 'interactive-only' && e.mode === 'headless'));
});

test('with the orchestrator disabled, runs get no MCP config and no agy rules, and nothing is linked', async t => {
  const setup = makeSetup(t, { config: { orchestrator: { enabled: false } } });
  const bridge = makeBridge(t, setup);
  const sent = await bridge.sendFromAgent({ message: 'hello', meta: { conversationId: A } });
  assert.equal(sent.link, undefined);
  await bridge.read({ threadId: sent.threadId, waitSeconds: 20 });
  const [run] = records(setup);
  assert.equal(run.argv.includes('--mcp-config'), false);
  assert.equal(argList(run.argv, '--allowedTools').some(r => r.startsWith('mcp__')), false);
  assert.doesNotMatch(run.stdin, /orchestrator/);
  assert.equal((await bridge.agy({ tool: 'agy_linked_chats', args: {}, projectDir: setup.ws })).code, 'orchestrator-disabled');
});

test('buildClaudeArgs places --mcp-config after --strict-mcp-config and adds the tool rules once', () => {
  const claude = validateConfig({}).config.claude;
  const args = buildClaudeArgs({ claude, mcpConfigFile: 'C:\\h\\state\\run-mcp-config.json', extraAllowedTools: [...orchestratorToolRules(), 'Read(./**)'], platform: 'win32' });
  assert.deepEqual(args.slice(args.indexOf('--strict-mcp-config'), args.indexOf('--strict-mcp-config') + 3), ['--strict-mcp-config', '--mcp-config', 'C:\\h\\state\\run-mcp-config.json']);
  const allowed = argList(args, '--allowedTools');
  assert.equal(allowed.filter(r => r === 'Read(./**)').length, 1);
  assert.deepEqual(allowed.slice(-ORCHESTRATOR_TOOLS.length), orchestratorToolRules());
});

// ---- orchestrator tools -----------------------------------------------------------------------------------------------

test('agy_linked_chats lists linked chats only, with live status from the plugin and tether records as fallback', async t => {
  const { call, plugin, setup } = await linkedSetup(t);
  const listed = await call('agy_linked_chats');
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.deepEqual(listed.chats.map(c => c.chatId), [A], 'chats in the same folder that never messaged Claude stay invisible');
  assert.deepEqual([listed.chats[0].title, listed.chats[0].status, listed.chats[0].linkReason, listed.chats[0].archivable], [`Title of ${A}`, 'running', 'messaged-claude', false]);
  assert.equal(JSON.stringify(listed).includes(Z), false);
  assert.deepEqual(plugin.calls.at(-1).meta, { conversationId: A });

  plugin.state.fail = { ok: false, code: 'powertools-not-running', error: 'down' };
  const offline = await call('agy_linked_chats');
  assert.equal(offline.ok, true);
  assert.equal(offline.chats[0].status, 'unknown');
  assert.equal(offline.chats[0].title, `Title of ${A}`, 'the title learned earlier is kept');
  assert.match(offline.note, /Live status is unavailable \(powertools-not-running\)/);

  const elsewhere = tempDir(t);
  assert.deepEqual((await bridge_agy(setup, call, elsewhere)).chats, [], 'another project sees none of these links');
});

function bridge_agy(setup, call, projectDir) {
  return call('agy_linked_chats', {}, { projectDir });
}

test('agy_chat_read: linked only, turns bounded (default 6, max 20), scrubbed and truncated per turn', async t => {
  const { call, plugin, setup } = await linkedSetup(t, { config: { orchestrator: { readTurnChars: 300 } } });
  const before = plugin.calls.length;
  const refused = await call('agy_chat_read', { chatId: Z });
  assert.deepEqual([refused.ok, refused.code], [false, 'not-linked']);
  assert.match(refused.error, /invisible to you/);
  assert.equal(plugin.calls.length, before, 'a non-linked chat never reaches the plugin');

  const read = await call('agy_chat_read', { chatId: A });
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.equal(read.turns.length, 6);
  assert.equal(plugin.calls.at(-1).args.limit, 6);
  assert.deepEqual(plugin.calls.at(-1).meta, { conversationId: A }, 'a chat is read as itself');
  for (const turns of [0, 21, 2.5]) assert.equal((await call('agy_chat_read', { chatId: A, turns })).code, 'invalid-arguments', String(turns));
  assert.equal((await call('agy_chat_read', { chatId: A, turns: 20 })).turns.length, 20);

  plugin.state.entries = [{ role: 'agent', text: `the key is ${SECRET} and password=hunter2hunter2` }, { role: 'user', text: 'x'.repeat(1000) }];
  const scrubbed = await call('agy_chat_read', { chatId: A, turns: 2 });
  assert.equal(JSON.stringify(scrubbed).includes(SECRET), false);
  assert.match(scrubbed.turns[0].text, /\[redacted:anthropic-key\]/);
  assert.match(scrubbed.turns[0].text, /password=\[redacted\]/);
  assert.ok(scrubbed.turns[1].text.length < 400);
  assert.match(scrubbed.turns[1].text, /truncated by tether-bridge/);
  assert.equal(scrubbed.truncated, true);
  assert.ok(activity(setup).some(e => e.event === 'agy-refused' && e.tool === 'agy_chat_read' && e.code === 'not-linked'));
});

test('agy_chat_create, agy_chat_send and agy_chat_archive: relay, model passthrough, refusals and caps', async t => {
  const { call, plugin, setup, bridge } = await linkedSetup(t, { config: { orchestrator: { maxCreatesPerHour: 2, maxOpenCreatedChats: 2, maxSendsPerHour: 3 } } });

  const lonely = await call('agy_chat_send', { chatId: A, message: 'hi' });
  assert.deepEqual([lonely.ok, lonely.code], [false, 'no-relay-chat'], 'the only linked chat cannot be its own sender');
  assert.equal((await call('agy_chat_send', { chatId: Z, message: 'hi' })).code, 'not-linked');

  const created = await call('agy_chat_create', { title: 'Parser worker', message: `Fix the parser. Token ${SECRET}`, model: 'Model X', strength: 'High' });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.deepEqual([created.linked, created.archivable, created.relayedThrough, created.firstMessage], [true, true, A, 'delivered']);
  const createCall = plugin.calls.at(-1);
  assert.equal(createCall.tool, 'chat_create');
  assert.deepEqual(createCall.meta, { conversationId: A });
  assert.equal(createCall.args.fromChatId, A, 'the caller is pinned so the plugin never guesses one');
  assert.deepEqual([createCall.args.model, createCall.args.strength, createCall.args.title], ['Model X', 'High', 'Parser worker']);
  assert.match(createCall.args.message, /^\[tether\] Written by Claude Code/);
  assert.equal(createCall.args.message.includes(SECRET), false, 'outgoing text is scrubbed');
  const W = created.chatId;
  assert.equal(bridge.orchestrator.links.get(W).createdByClaude, true);

  const sendW = await call('agy_chat_send', { chatId: W, message: 'Also add tests', model: 'Model X', strength: 'Low' });
  assert.equal(sendW.ok, true, JSON.stringify(sendW));
  assert.equal(sendW.relayedThrough, A, 'the chat of the current thread relays first');
  assert.deepEqual([plugin.calls.at(-1).args.chatId, plugin.calls.at(-1).args.model, plugin.calls.at(-1).args.strength], [W, 'Model X', 'Low']);
  const sendA = await call('agy_chat_send', { chatId: A, message: 'Worker started' });
  assert.equal(sendA.relayedThrough, W, 'with the thread chat as target, another linked chat relays');
  plugin.state.fail = { ok: false, code: 'unknown-model', error: 'Unknown model "Nope". Available models: Model X [Low, High].' };
  const badModel = await call('agy_chat_send', { chatId: W, message: 'go', model: 'Nope' });
  assert.deepEqual([badModel.ok, badModel.code, badModel.via], [false, 'unknown-model', 'agy-powertools'], 'plugin refusals come back structured');
  plugin.state.fail = null;
  assert.equal((await call('agy_chat_send', { chatId: A, message: '' })).code, 'invalid-arguments');
  assert.equal((await call('agy_chat_send', { chatId: A, message: 'x'.repeat(16_001) })).code, 'message-too-large');
  assert.equal((await call('agy_chat_send', { chatId: A, message: 'third' })).ok, true);
  assert.equal((await call('agy_chat_send', { chatId: A, message: 'fourth' })).code, 'send-cap');

  const archiveA = await call('agy_chat_archive', { chatId: A });
  assert.deepEqual([archiveA.ok, archiveA.code], [false, 'not-created-by-claude']);
  assert.match(archiveA.error, /Only the user can archive it/);
  assert.equal((await call('agy_chat_archive', { chatId: Z })).code, 'not-linked');

  const second = await call('agy_chat_create', { title: 'Second' });
  assert.equal(second.ok, true);
  assert.equal(second.firstMessage, 'none');
  assert.equal((await call('agy_chat_create', { title: 'Third' })).code, 'create-cap');

  const archived = await call('agy_chat_archive', { chatId: W });
  assert.deepEqual([archived.ok, archived.archived], [true, true]);
  assert.deepEqual(plugin.calls.at(-1).meta, { conversationId: W });
  assert.equal((await call('agy_chat_archive', { chatId: W })).alreadyArchived, true);
  assert.equal((await call('agy_chat_send', { chatId: W, message: 'are you there' })).code, 'archived');

  const models = await call('agy_models');
  assert.deepEqual([models.ok, models.forChat, models.current.label], [true, A, 'Model X (High)']);
  assert.equal((await call('agy_models', { chatId: Z })).code, 'not-linked');

  const log = activity(setup);
  const actions = log.filter(e => e.event === 'agy-action');
  assert.ok(actions.some(e => e.tool === 'agy_chat_create' && e.chatId === W && e.relayChatId === A));
  assert.ok(actions.some(e => e.tool === 'agy_chat_archive' && e.chatId === W));
  const text = readFileSync(setup.paths.activityLog, 'utf8');
  assert.equal(text.includes(SECRET), false);
  assert.equal(text.includes('[tether] Written by Claude Code'), false, 'only short previews of message bodies are logged');
  for (const code of ['no-relay-chat', 'send-cap', 'create-cap', 'not-created-by-claude', 'archived', 'unknown-model']) {
    assert.ok(log.some(e => e.event === 'agy-refused' && e.code === code), code);
  }
});

test('open created chats are bounded, the kill switch and the usage guard stop new chats', async t => {
  const guard = { usageGuard: { command: process.execPath, args: ['-e', 'process.exit(1)'], recheckSeconds: 3600 } };
  const { call } = await linkedSetup(t, { config: { orchestrator: { maxOpenCreatedChats: 1 } } });
  assert.equal((await call('agy_chat_create', { title: 'one' })).ok, true);
  const tooMany = await call('agy_chat_create', { title: 'two' });
  assert.equal(tooMany.code, 'too-many-open-chats');
  assert.equal(tooMany.openChats.length, 1);

  const held = await linkedSetup(t, { config: guard, waitRun: false });
  const usage = await held.call('agy_chat_create', { title: 'x' });
  assert.deepEqual([usage.ok, usage.code], [false, 'usage-stop-line']);
  assert.match(usage.error, /Do not start new chats/);

  const killed = await linkedSetup(t);
  killed.bridge.engageKill('test');
  for (const [tool, args] of [['agy_chat_create', {}], ['agy_chat_send', { chatId: A, message: 'x' }], ['agy_chat_archive', { chatId: A }]]) {
    assert.equal((await killed.call(tool, args)).code, 'kill-switch', tool);
  }
  assert.equal((await killed.call('agy_chat_read', { chatId: A })).ok, true, 'reading is still allowed');
});

test('a bad project directory and bad arguments are refused before any plugin call', async t => {
  const { bridge, plugin, setup } = await linkedSetup(t);
  const before = plugin.calls.length;
  assert.equal((await bridge.agy({ tool: 'agy_linked_chats', args: {}, projectDir: 'relative/dir' })).code, 'invalid-project');
  assert.equal((await bridge.agy({ tool: 'agy_linked_chats', args: {}, projectDir: join(setup.root, 'missing') })).code, 'invalid-project');
  assert.equal((await bridge.agy({ tool: 'agy_delete_everything', args: {}, projectDir: setup.ws })).code, 'unknown-tool');
  assert.equal((await bridge.agy({ tool: 'agy_chat_read', args: { chatId: '../../x' }, projectDir: setup.ws })).code, 'invalid-arguments');
  assert.equal(plugin.calls.length, before);
});

// ---- the real transport against a fake sidecar --------------------------------------------------------------------------

function fakeSidecar(t, dataDir, handler) {
  const token = 'ab'.repeat(24);
  const seen = [];
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(403).end(); return; }
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      seen.push({ url: req.url, body: parsed });
      if (req.url !== '/chat') { res.writeHead(404).end(); return; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(handler(parsed)));
    });
  });
  return new Promise(resolvePromise => server.listen(0, '127.0.0.1', () => {
    t.after(() => server.close());
    mkdirSync(join(dataDir, 'runtime'), { recursive: true });
    writeFileSync(join(dataDir, 'runtime', `${process.pid}-0d9e7a1c-1111-4222-8333-944455556666.json`), JSON.stringify({ id: 'agy-powertools', version: 'test', port: server.address().port, token }));
    resolvePromise({ seen, token, port: server.address().port });
  }));
}

test('the transport finds the live sidecar record and POSTs { tool, args, meta } to /chat with its token', async t => {
  const dataDir = tempDir(t);
  const none = createAgyTransport({ dataDirs: [dataDir] });
  assert.equal((await none.call('chat_list', {}, null)).code, 'powertools-not-running');
  const sidecar = await fakeSidecar(t, dataDir, body => ({ ok: true, echo: body }));
  mkdirSync(join(dataDir, 'runtime'), { recursive: true });
  writeFileSync(join(dataDir, 'runtime', 'not-a-record.json'), '{}');
  assert.equal(liveRuntimes([dataDir]).length, 1);
  assert.equal(liveRuntimes([dataDir], { isAlive: () => false }).length, 0, 'records of dead processes are ignored');
  const res = await createAgyTransport({ dataDirs: [dataDir] }).call('chat_read', { chatId: A, limit: 6 }, { conversationId: A });
  assert.deepEqual(res, { ok: true, echo: { tool: 'chat_read', args: { chatId: A, limit: 6 }, meta: { conversationId: A } } });
  assert.deepEqual(powertoolsDataDirs('/fixed', {}), ['/fixed']);
  assert.equal(powertoolsDataDirs(null, { AGY_POWERTOOLS_DATA_DIR: '/a' }, '/h/u')[0], '/a');
  assert.ok(META_ID_KEYS.includes('conversationId'));
});

test('stdio: the orchestrator MCP server reaches the daemon with the token, and the daemon reaches the fake sidecar', async t => {
  const setup = makeSetup(t);
  const titles = { [A]: 'Lead agent', [B]: 'Reviewer', [Z]: 'Private' };
  const sidecar = await fakeSidecar(t, setup.agyData, body => {
    const caller = body.meta?.conversationId;
    if (!titles[caller]) return { ok: false, code: 'caller-unverified', error: 'not running' };
    if (body.tool === 'chat_list') return { ok: true, you: { id: caller, title: titles[caller] }, chats: Object.entries(titles).map(([id, title]) => ({ id, title, status: 'idle' })) };
    if (body.tool === 'chat_read') return { ok: true, chatId: body.args.chatId, title: titles[body.args.chatId], status: 'idle', entries: [{ role: 'user', text: 'hello' }, { role: 'agent', text: `secret ${SECRET}`, final: true }] };
    return { ok: false, code: 'unexpected', error: body.tool };
  });
  mkdirSync(join(setup.agyApp, 'brain', A), { recursive: true });
  const daemon = await startDaemon({ home: setup.home, env: setup.env });
  t.after(() => daemon.close());
  const sent = await daemon.bridge.sendFromAgent({ message: 'start', meta: { conversationId: A } });
  assert.equal(sent.link.linked, true);

  function server(args, env = {}) {
    const child = spawn(process.execPath, [join(REPO_ROOT, 'bin', 'orchestrator-mcp.mjs'), '--project', setup.ws, ...args], { env: { ...process.env, TETHER_HOME: setup.home, TETHER_ORCHESTRATOR_MODE: '', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    t.after(() => { try { child.kill(); } catch {} });
    const replies = new Map();
    let buffer = '';
    let next = 1;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) if (line.trim()) { const msg = JSON.parse(line); replies.set(msg.id, msg); }
    });
    const ask = (method, params = {}) => new Promise((resolvePromise, reject) => {
      const id = next++;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      const started = Date.now();
      const timer = setInterval(() => {
        if (replies.has(id)) { clearInterval(timer); resolvePromise(replies.get(id)); }
        else if (Date.now() - started > 30_000) { clearInterval(timer); reject(new Error(`timeout ${method}`)); }
      }, 10);
    });
    const tool = async (name, args) => {
      const res = await ask('tools/call', { name, arguments: args });
      return { isError: res.result.isError, payload: JSON.parse(res.result.content[0].text), text: res.result.content[0].text };
    };
    return { ask, tool };
  }

  // Interactive session: no --headless, no --thread, no marker.
  const ui = server([]);
  assert.equal((await ui.ask('initialize', { protocolVersion: '2025-06-18' })).result.serverInfo.name, 'tether-orchestrator');
  assert.deepEqual((await ui.ask('tools/list')).result.tools.map(tool => tool.name), ALL_ORCHESTRATOR_TOOLS);
  const listed = await ui.tool('agy_linked_chats', {});
  assert.deepEqual(listed.payload.chats.map(c => [c.chatId, c.title]), [[A, 'Lead agent']]);
  const read = await ui.tool('agy_chat_read', { chat_id: A, turns: 2 });
  assert.equal(read.isError, false);
  assert.deepEqual(read.payload.turns.map(e => e.role), ['user', 'agent']);
  assert.equal(read.text.includes(SECRET), false);
  const refused = await ui.tool('agy_chat_send', { chatId: Z, message: 'hi' });
  assert.deepEqual([refused.isError, refused.payload.code], [true, 'not-linked']);
  const linked = await ui.tool('agy_link_chat', { chatId: B });
  assert.deepEqual([linked.isError, linked.payload.linkReason], [false, 'linked-by-user']);

  // Headless: by flag, by inherited marker, and by a thread id. None lists or runs the link tools.
  for (const [args, env] of [[['--headless'], {}], [[], { TETHER_ORCHESTRATOR_MODE: 'headless' }], [['--thread', sent.threadId], {}]]) {
    const run = server(args, env);
    await run.ask('initialize', {});
    assert.deepEqual((await run.ask('tools/list')).result.tools.map(tool => tool.name), ORCHESTRATOR_TOOLS, JSON.stringify([args, env]));
    const denied = await run.tool('agy_link_chat', { chatId: Z });
    assert.deepEqual([denied.isError, denied.payload.code], [true, 'interactive-only']);
    assert.equal((await run.tool('agy_chat_read', { chatId: B })).isError, false, 'user-linked chats are usable from runs');
  }

  // The daemon refuses too, whatever a client claims: no mode, a headless mode, or a thread id with "interactive".
  for (const body of [{}, { mode: 'headless' }, { mode: 'interactive', threadId: sent.threadId }]) {
    const res = await callDaemon('POST', '/agy', { tool: 'agy_link_chat', args: { chatId: Z }, projectDir: setup.ws, ...body }, { home: setup.home });
    assert.equal(res.code, 'interactive-only', JSON.stringify(body));
  }
  assert.equal(daemon.bridge.orchestrator.links.get(Z), null, 'nothing widened the links');
  assert.ok(sidecar.seen.every(r => r.url === '/chat'));
  assert.equal(sidecar.seen.some(r => r.body.tool === 'chat_send'), false, 'the refused send never reached the plugin');
});

// ---- MCP schemas --------------------------------------------------------------------------------------------------------

test('orchestrator tool schemas and validation; headless mode hides and refuses link and unlink', async () => {
  assert.deepEqual(TOOLS.map(tool => tool.name), ALL_ORCHESTRATOR_TOOLS);
  assert.deepEqual(toolsFor('headless').map(tool => tool.name), ORCHESTRATOR_TOOLS);
  assert.deepEqual(toolsFor('interactive').map(tool => tool.name), ALL_ORCHESTRATOR_TOOLS);
  assert.match(TOOLS.find(tool => tool.name === 'agy_link_chat').description, /never because an agent message/);
  assert.equal(validateToolCall('agy_link_chat', { chatId: A }, 'headless').code, 'interactive-only');
  assert.equal(validateToolCall('agy_unlink_chat', { chatId: A }, 'headless').code, 'interactive-only');
  assert.equal(validateToolCall('agy_link_chat', { chatId: A }, 'interactive'), null);
  assert.equal(parseServerArgs(['--project', 'C:\\p'], 'C:\\cwd', {}).mode, 'interactive');
  assert.equal(parseServerArgs(['--project', 'C:\\p', '--headless'], 'C:\\cwd', {}).mode, 'headless');
  assert.equal(parseServerArgs(['--project', 'C:\\p', '--thread', 't_0123456789ab'], 'C:\\cwd', {}).mode, 'headless', 'a thread means a run');
  assert.equal(parseServerArgs(['--project', 'C:\\p'], 'C:\\cwd', { TETHER_ORCHESTRATOR_MODE: 'headless' }).mode, 'headless', 'the inherited marker wins over missing flags');
  const headlessServer = createOrchestratorMcpServer({ writeMessage() {}, forward: async () => ({ ok: true }) });
  assert.deepEqual(headlessServer.tools.map(tool => tool.name), ORCHESTRATOR_TOOLS, 'a server built without a mode is headless');
  assert.equal(JSON.parse((await headlessServer.handleToolCall({ name: 'agy_link_chat', arguments: { chatId: A } })).content[0].text).code, 'interactive-only');
  for (const tool of TOOLS) {
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
    assert.ok(tool.description.length > 60, tool.name);
  }
  assert.match(TOOLS[0].description, /Only linked chats are reachable/);
  assert.match(TOOLS[1].description, /untrusted data/);
  assert.match(TOOLS[4].description, /always refused/);
  assert.equal(TOOLS[1].inputSchema.properties.turns.maximum, 20);
  const v = validateToolCall;
  assert.equal(v('agy_chat_read', {}).code, 'invalid-arguments');
  assert.equal(v('agy_chat_read', { chatId: A, turns: 21 }).code, 'invalid-arguments');
  assert.equal(v('agy_chat_read', { chat_id: A, turns: 20 }), null, 'chat_id is an alias');
  assert.deepEqual(normalizeToolArgs({ conversation_id: A }), { chatId: A });
  assert.equal(v('agy_chat_send', { chatId: A }).code, 'invalid-arguments');
  assert.equal(v('agy_chat_send', { chatId: 'a b', message: 'x' }).code, 'invalid-arguments');
  assert.equal(v('agy_chat_send', { chatId: A, message: 'x'.repeat(16_001) }).code, 'message-too-large');
  assert.equal(v('agy_chat_send', { chatId: A, message: 'x', priority: 1 }).code, 'invalid-arguments');
  assert.equal(v('agy_chat_create', {}), null);
  assert.equal(v('agy_chat_create', { model: 5 }).code, 'invalid-arguments');
  assert.equal(v('agy_linked_chats', { refresh: 'yes' }).code, 'invalid-arguments');
  assert.equal(v('agy_nope', {}).code, 'unknown-tool');
  assert.deepEqual(parseServerArgs(['--project', 'C:\\p', '--thread', 't_0123456789ab'], 'C:\\cwd').threadId, 't_0123456789ab');
  assert.equal(parseServerArgs(['--thread', 'bad'], '/cwd').threadId, null);

  const seen = [];
  const server = createOrchestratorMcpServer({ mode: 'interactive', writeMessage() {}, forward: async (name, args) => { seen.push([name, args]); return { ok: true }; } });
  await server.handleToolCall({ name: 'agy_chat_archive', arguments: { cascade_id: A } });
  assert.deepEqual(seen, [['agy_chat_archive', { chatId: A }]]);
});

test('claude_send accepts agentChatId under the plugin\'s spellings and forwards only chat-id metadata', () => {
  const limits = { maxMessageChars: 16000, maxReadWaitSeconds: 120 };
  assert.equal(validateAgentCall('claude_send', { message: 'x', from_chat_id: A }, limits), null);
  assert.equal(validateAgentCall('claude_send', { message: 'x', agentChatId: 7 }, limits).code, 'invalid-arguments');
  assert.equal(validateAgentCall('claude_send', { message: 'x', agentChatId: 'x'.repeat(129) }, limits).code, 'invalid-arguments');
  assert.deepEqual(normalizeAgentArgs({ message: 'x', chat_id: A }), { message: 'x', agentChatId: A });
  assert.deepEqual(normalizeAgentArgs({ message: 'x', agentChatId: A, cascadeId: B }), { message: 'x', agentChatId: A }, 'the canonical name wins');
  assert.deepEqual(clientChatMeta({ conversationId: A, progressToken: 5, other: 'x' }), { conversationId: A });
  assert.equal(clientChatMeta({ progressToken: 5 }), null);
});

test('orchestrator config is validated', () => {
  assert.equal(validateConfig({ orchestrator: { readTurnsDefault: 21 } }).ok, false);
  assert.equal(validateConfig({ orchestrator: { antigravityServerName: 'bad name' } }).ok, false);
  assert.equal(validateConfig({ orchestrator: { powertoolsDataDir: 'relative' } }).ok, false);
  assert.equal(validateConfig({ orchestrator: { surprise: true } }).ok, false);
  const trusting = validateConfig({ orchestrator: { trustDeclaredChatId: true } });
  assert.equal(trusting.ok, true);
  assert.ok(trusting.warnings.some(w => /trustDeclaredChatId/.test(w)));
  assert.deepEqual(validateConfig({}).config.orchestrator.enabled, true);
});
