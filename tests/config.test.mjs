import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, PERMISSION_MODES, loadConfig, validateConfig, writeDefaultConfig } from '../lib/config.mjs';

const ABS = process.platform === 'win32' ? 'C:\\work\\project' : '/work/project';

test('defaults are valid and documented safe values', () => {
  const r = validateConfig({});
  assert.equal(r.ok, true, r.errors.join('\n'));
  assert.equal(r.config.caps.maxConcurrentRuns, 1);
  assert.equal(r.config.claude.permissionMode, 'dontAsk');
  assert.equal(r.config.claude.permissionPrompts, 'none');
  assert.equal(r.config.usageGuard.command, null, 'usage guard is off by default');
  assert.equal(r.config.usageGuard.stopLinePercent, 95);
  assert.ok(r.config.claude.disallowedTools.includes('Bash(git push*)'));
  assert.ok(r.config.claude.disallowedTools.includes('WebFetch'));
  assert.ok(!r.config.claude.allowedTools.some(rule => rule === 'Bash' || rule.startsWith('Bash(rm')));
  assert.ok(r.warnings.some(w => /No workspaces/.test(w)));
  assert.ok(Object.isFrozen(r.config.caps));
});

test('user values merge over defaults; lists replace, objects merge', () => {
  const r = validateConfig({ workspaces: [ABS], caps: { maxRunsPerHour: 3 }, claude: { allowedTools: ['Read(./**)'] }, _comment: 'ignored' });
  assert.equal(r.ok, true, r.errors.join('\n'));
  assert.equal(r.config.caps.maxRunsPerHour, 3);
  assert.equal(r.config.caps.maxRunsPerDay, DEFAULT_CONFIG.caps.maxRunsPerDay);
  assert.deepEqual(r.config.claude.allowedTools, ['Read(./**)']);
  assert.equal(r.warnings.some(w => /No workspaces/.test(w)), false);
});

test('validation rejects unsafe or malformed settings with readable messages', () => {
  const cases = [
    [{ caps: { maxConcurrentRuns: 2 } }, /maxConcurrentRuns must be 1 \(runs are strictly sequential/],
    [{ caps: { maxRunPerHour: 5 } }, /Unknown setting "caps.maxRunPerHour"/],
    [{ caps: { maxRunsPerHour: 1.5 } }, /maxRunsPerHour must be an integer/],
    [{ caps: { maxRunsPerHour: -1 } }, /maxRunsPerHour must be between 0 and 1000/],
    [{ caps: { maxMessageChars: 5 } }, /maxMessageChars must be between/],
    [{ workspaces: ['relative/dir'] }, /workspaces\[0\] must be an absolute path/],
    [{ workspaces: 'C:\\x' }, /workspaces must be a list/],
    [{ claude: { permissionMode: 'yolo' } }, new RegExp(`permissionMode must be one of: ${PERMISSION_MODES.join(', ')}`)],
    [{ claude: { permissionPrompts: 'maybe' } }, /permissionPrompts must be one of: host, none \(or null\)/],
    [{ claude: { allowedTools: ['Bash(echo "x")'] } }, /allowedTools\[0\] contains characters that are not allowed/],
    [{ claude: { disallowedTools: ['Bash(echo %PATH%)'] } }, /disallowedTools\[0\] contains characters/],
    [{ claude: { model: 'bad model name' } }, /model contains characters/],
    [{ claude: { maxTurns: 0 } }, /maxTurns must be between 1 and 500/],
    [{ killFile: 'KILL' }, /killFile must be an absolute path/],
    [{ usageGuard: { failClosed: 'yes' } }, /failClosed must be true or false/],
    [{ usageGuard: { stopLinePercent: 101 } }, /stopLinePercent must be between 1 and 100/],
    [{ log: { maxBytes: 10 } }, /log.maxBytes must be between/],
    [{ claude: { strictMcpConfig: 1 } }, /strictMcpConfig must be true or false/]
  ];
  for (const [input, pattern] of cases) {
    const r = validateConfig(input);
    assert.equal(r.ok, false, JSON.stringify(input));
    assert.equal(r.config, null);
    assert.ok(r.errors.some(e => pattern.test(e)), `${JSON.stringify(input)} -> ${r.errors.join(' | ')}`);
  }
  assert.equal(validateConfig([]).ok, false);
  assert.equal(validateConfig('x').ok, false);
});

test('defaultWorkspace must be inside a workspace', () => {
  const other = process.platform === 'win32' ? 'D:\\elsewhere' : '/elsewhere';
  assert.match(validateConfig({ workspaces: [ABS], defaultWorkspace: other }).errors.join(), /defaultWorkspace must be one of the workspaces/);
  assert.equal(validateConfig({ workspaces: [ABS], defaultWorkspace: join(ABS, 'sub') }).ok, true);
});

test('widening the profile is allowed only by config and is flagged', () => {
  const r = validateConfig({ workspaces: [ABS], claude: { permissionMode: 'bypassPermissions', allowedTools: ['Bash'] } });
  assert.equal(r.ok, true);
  assert.ok(r.warnings.some(w => /bypassPermissions/.test(w)));
  assert.ok(r.warnings.some(w => /every Bash command/.test(w)));
  assert.ok(validateConfig({ workspaces: [ABS], caps: { maxRunsPerHour: 0 } }).warnings.some(w => /no headless run will ever start/.test(w)));
});

test('loadConfig handles a missing file, a BOM and broken JSON; writeDefaultConfig writes once', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tether-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'config.json');
  const missing = loadConfig(file);
  assert.equal(missing.ok, true);
  assert.equal(missing.exists, false);

  assert.equal(writeDefaultConfig(file), true);
  assert.equal(writeDefaultConfig(file), false);
  const written = loadConfig(file);
  assert.equal(written.ok, true, written.errors.join('\n'));
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).caps.maxConcurrentRuns, 1);

  writeFileSync(file, '\uFEFF' + JSON.stringify({ caps: { maxRunsPerDay: 7 } }));
  assert.equal(loadConfig(file).config.caps.maxRunsPerDay, 7);

  writeFileSync(file, '{ not json');
  const broken = loadConfig(file);
  assert.equal(broken.ok, false);
  assert.match(broken.errors[0], /Could not parse/);
});
