// Guards the repository against personal data. The values it looks for (account name, host name, git identity,
// home folder name, the real bridge token) are read from this machine at test time and are never written anywhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { homedir, hostname, userInfo } from 'node:os';
import { pathsFor, tetherHome } from '../lib/paths.mjs';
import { readToken } from '../lib/token.mjs';
import { REPO_ROOT } from './helpers.mjs';

const ANON_NAME = 'tether-bridge';
const ANON_EMAIL = 'tether-bridge@users.noreply.github.com';
// Generic account or host names that would only produce false positives.
const GENERIC = new Set(['user', 'users', 'admin', 'administrator', 'root', 'runner', 'node', 'localhost', 'default', 'owner', 'test', 'dev', 'home', 'public', 'tether-bridge']);

function git(args, cwd = REPO_ROOT) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
  } catch {
    return '';
  }
}

function forbiddenValues() {
  const values = new Set();
  const add = value => {
    const v = String(value ?? '').trim().toLowerCase();
    if (v.length >= 3 && !GENERIC.has(v) && v !== ANON_EMAIL) values.add(v);
  };
  try { add(userInfo().username); } catch {}
  add(process.env.USERNAME);
  add(process.env.USER);
  add(process.env.COMPUTERNAME);
  add(hostname());
  add(basename(homedir()));
  const gitName = git(['config', '--global', '--get', 'user.name']);
  add(gitName);
  for (const part of gitName.split(/\s+/)) if (part.length >= 4) add(part);
  const gitEmail = git(['config', '--global', '--get', 'user.email']);
  add(gitEmail);
  add(gitEmail.split('@')[0]);
  const token = readToken(pathsFor(tetherHome({ ...process.env, TETHER_HOME: '' })).token);
  if (token) values.add(token.toLowerCase());
  return [...values];
}

function repoFiles(dir = REPO_ROOT, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) repoFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function findings(patternTest) {
  const hits = [];
  for (const file of repoFiles()) {
    const rel = relative(REPO_ROOT, file);
    if (patternTest(rel.toLowerCase())) hits.push(`${rel} (file name)`);
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => { if (patternTest(line.toLowerCase(), line)) hits.push(`${rel}:${i + 1}`); });
  }
  return hits;
}

test('no file contains this machine\'s account name, host name, git identity or the real bridge token', () => {
  const values = forbiddenValues();
  assert.ok(values.length > 0, 'at least the account name is checked');
  // Report only locations, never the matched value.
  const hits = findings(lower => values.some(v => lower.includes(v)));
  assert.deepEqual(hits, []);
});

test('no absolute user-profile paths; only placeholders such as %USERPROFILE% or <name>', () => {
  const windowsProfile = /\b[a-z]:[\\/]{1,2}users[\\/]{1,2}(?![<%$])[^\\/\s"'`<>*]+/i;
  const posixProfile = /(?:^|[\s"'`(=])\/(?:home|users)\/(?![<$])[a-z0-9._-]+/i;
  const hits = findings((lower, line = lower) => windowsProfile.test(line) || posixProfile.test(line));
  assert.deepEqual(hits, []);
});

test('no credential-shaped strings are committed', () => {
  const patterns = [
    /sk-ant-[a-z0-9_-]{10,}/i,
    /\bgh[pousr]_[a-z0-9]{20,}/i,
    /\bgithub_pat_[a-z0-9_]{20,}/i,
    /\bakia[0-9a-z]{16}\b/i,
    /\bxox[abposr]-[a-z0-9-]{10,}/i,
    /-----begin [a-z ]*private key-----/i
  ];
  assert.deepEqual(findings(lower => patterns.some(p => p.test(lower))), []);
});

test('git metadata uses only the anonymous local identity and has no remote', t => {
  if (!existsSync(join(REPO_ROOT, '.git'))) { t.skip('not a git repository yet'); return; }
  assert.equal(git(['config', '--local', '--get', 'user.name']), ANON_NAME);
  assert.equal(git(['config', '--local', '--get', 'user.email']), ANON_EMAIL);
  assert.equal(git(['remote']), '', 'no remote is configured, so nothing can be pushed by accident');
  const values = forbiddenValues();
  const localConfig = readFileSync(join(REPO_ROOT, '.git', 'config'), 'utf8').toLowerCase();
  assert.equal(values.some(v => localConfig.includes(v)), false, '.git/config holds no personal data');
  const log = git(['log', '--all', '--format=%an%x00%ae%x00%cn%x00%ce%x00%B%x01']);
  if (!log) return;
  for (const commit of log.split('\x01').map(s => s.trim()).filter(Boolean)) {
    const [an, ae, cn, ce, body] = commit.split('\x00');
    assert.deepEqual([an, ae, cn, ce], [ANON_NAME, ANON_EMAIL, ANON_NAME, ANON_EMAIL]);
    assert.equal(values.some(v => body.toLowerCase().includes(v)), false, 'commit message holds no personal data');
  }
});
