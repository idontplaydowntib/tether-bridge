import test from 'node:test';
import assert from 'node:assert/strict';
import { MANDATORY_DENY_RULES, buildClaudeArgs, toRulePath } from '../lib/claude-runner.mjs';
import { DEFAULT_CONFIG as DEFAULTS } from '../lib/config.mjs';
import { argList, makeBridge, makeSetup, records } from './helpers.mjs';

const claude = over => ({ ...DEFAULTS.claude, ...over });

test('mandatory deny rules apply even when the user config lists are empty or replaced', () => {
  const args = buildClaudeArgs({ claude: claude({ disallowedTools: [], allowedTools: ['Bash(git log *)'] }) });
  const denied = argList(args, '--disallowedTools');
  for (const rule of MANDATORY_DENY_RULES) assert.ok(denied.includes(rule), rule);
  for (const rule of ['Edit(./.mcp.json)', 'Edit(./.claude/**)', 'Edit(./CLAUDE.md)', 'Edit(./AGENTS.md)', 'Edit(./.git/**)', 'Bash(git * --output*)', 'Bash(git * --no-index*)', 'Bash(git config*)']) {
    assert.ok(denied.includes(rule), `${rule} is denied`);
  }
});

test('the tether code folder is protected from edits but stays readable', () => {
  const root = process.platform === 'win32' ? 'C:\work\tether-bridge' : '/work/tether-bridge';
  const denied = argList(buildClaudeArgs({ claude: claude({}), protectedEditDirs: [root] }), '--disallowedTools');
  assert.ok(denied.includes(`Edit(${toRulePath(root)}/**)`));
  assert.equal(denied.includes(`Read(${toRulePath(root)}/**)`), false);
});

test('default git allow rules are exact commands with no wildcard that would admit --output or --no-index', () => {
  const git = DEFAULTS.claude.allowedTools.filter(rule => rule.startsWith('Bash(git'));
  assert.ok(git.length >= 3);
  for (const rule of git) assert.equal(rule.includes('*'), false, rule);
});

test('a real run carries the mandatory denies and protects the tether folder', async t => {
  const setup = makeSetup(t);
  const bridge = makeBridge(t, setup);
  const sent = bridge.send({ message: 'review module A' });
  await bridge.read({ threadId: sent.threadId, waitSeconds: 20 });
  const denied = argList(records(setup)[0].argv, '--disallowedTools');
  for (const rule of MANDATORY_DENY_RULES) assert.ok(denied.includes(rule), rule);
  assert.ok(denied.some(rule => /^Edit\(.*tether-bridge.*\/\*\*\)$/i.test(rule) || /^Edit\(\/\/[a-z]\/.*\/\*\*\)$/i.test(rule)), 'an Edit rule for the code folder is present');
});
