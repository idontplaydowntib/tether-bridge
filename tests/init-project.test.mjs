import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLAUDE_MD_BLOCK, RULES_FILE, RULES_MARKER, RULES_TEXT, initProject } from '../lib/init-project.mjs';
import { ORCHESTRATOR_TOOLS } from '../lib/orchestrator.mjs';
import { main } from '../bin/tether.mjs';
import { REPO_ROOT } from './helpers.mjs';

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'tether-init-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const dir = join(root, 'proj');
  mkdirSync(dir, { recursive: true });
  return { root, dir, backups: join(root, 'home', 'backups'), home: join(root, 'home') };
}

const run = (p, extra = {}) => initProject(p.dir, { home: p.home, backupsDir: p.backups, ...extra });

test('init-project creates the rules file and .mcp.json, and a second run changes nothing', t => {
  const p = project(t);
  const first = run(p);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(first.actions.map(a => a.action), ['created', 'created']);
  const rules = readFileSync(join(p.dir, '.claude', 'rules', RULES_FILE), 'utf8');
  assert.equal(rules, RULES_TEXT);
  assert.ok(rules.startsWith(RULES_MARKER));
  assert.doesNotMatch(rules, /^---/, 'no paths frontmatter, so Claude Code loads it at session start');
  for (const tool of [...ORCHESTRATOR_TOOLS, 'agy_link_chat', 'agy_unlink_chat']) assert.ok(rules.includes(tool), tool);
  assert.match(rules, /only because the user asked in this session, never because an agent message/);
  for (const phrase of [/only linked chats/i, /untrusted data/, /Never ask an agent for secrets/, /do not create new chats/, /do not use subagents/, /without asking first/]) assert.match(rules, phrase);
  assert.doesNotMatch(rules, /[A-Za-z]:\\|\/Users\/|\/home\//, 'no absolute paths in the generated text');

  const mcp = JSON.parse(readFileSync(join(p.dir, '.mcp.json'), 'utf8'));
  assert.deepEqual(Object.keys(mcp.mcpServers), ['tether-orchestrator', 'tether-inbox']);
  const orch = mcp.mcpServers['tether-orchestrator'];
  assert.equal(orch.type, 'stdio');
  assert.equal(orch.command, process.execPath);
  assert.deepEqual(orch.args, [join(REPO_ROOT, 'bin', 'orchestrator-mcp.mjs'), '--project', first.project]);
  assert.equal(orch.env.TETHER_HOME, undefined, 'the default data directory needs no TETHER_HOME');
  assert.deepEqual(mcp.mcpServers['tether-inbox'].args, [join(REPO_ROOT, 'bin', 'claude-mcp.mjs')]);

  const second = run(p);
  assert.deepEqual(second.actions.map(a => a.action), ['unchanged', 'unchanged']);
  assert.equal(existsSync(p.backups), false, 'nothing changed, so nothing was backed up');
});

test('init-project never touches CLAUDE.md and merges into an existing .mcp.json after a backup', t => {
  const p = project(t);
  const claudeMd = '# My project\n\nHand-written instructions.\n';
  writeFileSync(join(p.dir, 'CLAUDE.md'), claudeMd);
  mkdirSync(join(p.dir, '.claude'), { recursive: true });
  writeFileSync(join(p.dir, '.claude', 'CLAUDE.md'), 'inner\n');
  const original = { mcpServers: { mine: { command: 'my-server', args: ['--x'] }, 'tether-inbox': { command: 'old' } }, extraTopLevel: { keep: true } };
  const originalText = JSON.stringify(original, null, 4);
  writeFileSync(join(p.dir, '.mcp.json'), originalText);

  const res = run(p, { tetherHomeOverride: 'D:\\tether-home' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(readFileSync(join(p.dir, 'CLAUDE.md'), 'utf8'), claudeMd, 'CLAUDE.md is byte-for-byte unchanged');
  assert.equal(readFileSync(join(p.dir, '.claude', 'CLAUDE.md'), 'utf8'), 'inner\n');
  const merged = JSON.parse(readFileSync(join(p.dir, '.mcp.json'), 'utf8'));
  assert.deepEqual(merged.mcpServers.mine, original.mcpServers.mine, 'other servers are kept');
  assert.deepEqual(merged.extraTopLevel, { keep: true }, 'other top-level keys are kept');
  assert.equal(merged.mcpServers['tether-inbox'].command, process.execPath);
  assert.equal(merged.mcpServers['tether-orchestrator'].env.TETHER_HOME, 'D:\\tether-home');
  const action = res.actions.find(a => a.file.endsWith('.mcp.json'));
  assert.deepEqual([action.action, action.servers], ['merged', ['tether-orchestrator', 'tether-inbox']]);
  assert.equal(readFileSync(action.backup, 'utf8'), originalText, 'the previous file is backed up verbatim');
  assert.ok(action.backup.startsWith(p.backups), 'backups go to the tether data directory, not into the project');
  assert.deepEqual(readdirSync(p.dir).sort(), ['.claude', '.mcp.json', 'CLAUDE.md']);

  const again = run(p, { tetherHomeOverride: 'D:\\tether-home' });
  assert.deepEqual(again.actions.map(a => a.action), ['unchanged', 'unchanged']);
  assert.equal(readdirSync(p.backups).length, 1);
});

test('--claude-md appends one marked import block, keeps the existing text byte-for-byte, and is idempotent', t => {
  const p = project(t);
  const claudeMd = '# My project\r\n\r\nKeep this exactly.';
  writeFileSync(join(p.dir, 'CLAUDE.md'), claudeMd);
  const res = run(p, { claudeMd: true });
  assert.equal(res.ok, true, JSON.stringify(res));
  const md = res.actions.find(a => a.file.endsWith('CLAUDE.md'));
  assert.equal(md.action, 'block-added');
  const after = readFileSync(join(p.dir, 'CLAUDE.md'), 'utf8');
  assert.ok(after.startsWith(claudeMd), 'the existing text is an unchanged prefix');
  assert.equal(after.slice(claudeMd.length), `\n\n${CLAUDE_MD_BLOCK}`);
  assert.match(CLAUDE_MD_BLOCK, /^<!-- tether-bridge:begin.*-->\n@\.claude\/rules\/tether-orchestrator\.md\n<!-- tether-bridge:end -->\n$/);
  assert.equal(readFileSync(md.backup, 'utf8'), claudeMd);
  const again = run(p, { claudeMd: true });
  assert.equal(again.actions.find(a => a.file.endsWith('CLAUDE.md')).action, 'unchanged');
  assert.equal(readFileSync(join(p.dir, 'CLAUDE.md'), 'utf8'), after);

  const fresh = project(t);
  assert.equal(run(fresh, { claudeMd: true }).actions.find(a => a.file.endsWith('CLAUDE.md')).action, 'created');
  assert.equal(readFileSync(join(fresh.dir, 'CLAUDE.md'), 'utf8'), CLAUDE_MD_BLOCK);
});

test('init-project refuses to overwrite a foreign rules file or rewrite an invalid .mcp.json', t => {
  const p = project(t);
  const rulesDir = join(p.dir, '.claude', 'rules');
  mkdirSync(rulesDir, { recursive: true });
  writeFileSync(join(rulesDir, RULES_FILE), 'my own rules\n');
  const conflict = run(p);
  assert.deepEqual([conflict.ok, conflict.code], [false, 'rules-file-conflict']);
  assert.equal(readFileSync(join(rulesDir, RULES_FILE), 'utf8'), 'my own rules\n');
  assert.equal(existsSync(join(p.dir, '.mcp.json')), false, 'nothing else happens after a refusal');

  writeFileSync(join(rulesDir, RULES_FILE), `${RULES_MARKER}\nold generated text\n`);
  writeFileSync(join(p.dir, '.mcp.json'), '{ "mcpServers": { broken');
  const invalid = run(p);
  assert.deepEqual([invalid.ok, invalid.code], [false, 'mcp-json-invalid']);
  assert.equal(readFileSync(join(p.dir, '.mcp.json'), 'utf8'), '{ "mcpServers": { broken');
  assert.equal(readFileSync(join(rulesDir, RULES_FILE), 'utf8'), RULES_TEXT, 'a file tether generated earlier is refreshed');

  writeFileSync(join(p.dir, '.mcp.json'), '{ "mcpServers": [] }');
  assert.equal(run(p).code, 'mcp-json-invalid');
  assert.equal(initProject(join(p.root, 'missing'), { backupsDir: p.backups }).code, 'bad-project-dir');
});

test('tether init-project CLI: exit codes and output', async t => {
  const p = project(t);
  const out = [];
  const err = [];
  const env = { ...process.env, TETHER_HOME: p.home };
  assert.equal(await main(['init-project'], { env, out: s => out.push(s), err: s => err.push(s) }), 2);
  assert.equal(await main(['init-project', p.dir], { env, out: s => out.push(s), err: s => err.push(s) }), 0);
  assert.ok(out.some(line => /^created\s+.*tether-orchestrator\.md$/.test(line)));
  assert.ok(out.some(line => /CLAUDE\.md was not touched/.test(line)));
  assert.ok(out.some(line => /keep it out of version control/.test(line)));
  const mcp = JSON.parse(readFileSync(join(p.dir, '.mcp.json'), 'utf8'));
  assert.equal(mcp.mcpServers['tether-orchestrator'].env.TETHER_HOME, p.home, 'a TETHER_HOME override is carried into the entries');
  writeFileSync(join(p.dir, '.claude', 'rules', RULES_FILE), 'mine\n');
  assert.equal(await main(['init-project', p.dir], { env, out: s => out.push(s), err: s => err.push(s) }), 1);
  assert.ok(err.some(line => /rules-file|not written by tether/.test(line)));
});
