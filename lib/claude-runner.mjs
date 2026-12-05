import { spawn, spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { delimiter, extname, isAbsolute, join, resolve } from 'node:path';
import { SESSION_ID_RE, envGet } from './util.mjs';

export const RUNNER_LIMITS = Object.freeze({
  stdoutBytes: 8 * 1024 * 1024,
  stderrTailBytes: 16 * 1024,
  killGraceMs: 3000
});

const isFile = p => { try { return statSync(p).isFile(); } catch { return false; } };

// Finds the executable the way a shell would. On Windows only PATHEXT extensions are considered, so an npm install
// resolves to claude.cmd and a native install to claude.exe.
export function resolveExecutable(command, { env = process.env, platform = process.platform, cwd = process.cwd() } = {}) {
  const exts = platform === 'win32'
    ? (envGet(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').map(e => e.trim()).filter(Boolean)
    : [''];
  const candidates = base => (platform === 'win32' && extname(base) && exts.some(e => e.toLowerCase() === extname(base).toLowerCase()))
    ? [base]
    : exts.map(e => base + e.toLowerCase());
  const pick = file => ({ file, viaCmd: platform === 'win32' && /\.(cmd|bat)$/i.test(file) });

  if (isAbsolute(command) || /[\\/]/.test(command)) {
    const base = resolve(cwd, command);
    for (const c of candidates(base)) if (isFile(c)) return pick(c);
    return null;
  }
  for (const dir of String(envGet(env, 'PATH') || '').split(delimiter)) {
    if (!dir.trim()) continue;
    for (const c of candidates(join(dir.trim().replace(/^"|"$/g, ''), command))) if (isFile(c)) return pick(c);
  }
  return null;
}

// cmd.exe expands %VAR% even inside double quotes and cannot carry a literal double quote, so such arguments are refused.
export function quoteForCmd(arg) {
  const value = String(arg);
  if (/["%\r\n\0]/.test(value)) throw Object.assign(new Error(`Argument cannot be passed safely through cmd.exe: ${value.slice(0, 60)}`), { code: 'unsafe-argument' });
  return `"${value.replace(/(\\+)$/, '$1$1')}"`;
}

// Claude Code permission rules use POSIX-style absolute paths with a leading "//"; on Windows C:\x\y becomes //c/x/y.
export function toRulePath(absPath, platform = process.platform) {
  if (platform === 'win32') {
    const m = String(absPath).match(/^([A-Za-z]):[\\/]*(.*)$/);
    if (m) return `//${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/').replace(/\/+$/, '')}`.replace(/\/$/, '');
  }
  return `/${String(absPath).replace(/\/+$/, '')}`;
}

// Flags verified against `claude --help` of Claude Code 2.1.335; --max-turns is a hidden option of that build.
// --mcp-config takes "JSON files or strings (space-separated)"; a single file path is passed, followed by another flag.
// The prompt itself is sent on stdin, never on the command line.
// Deny rules that always apply. User config lists replace the defaults, so protection that must not depend on the config
// lives here. They stop a headless run from rewriting what the next run, an interactive session or Antigravity will start
// (.mcp.json, .claude, the user's CLAUDE.md/AGENTS.md, .git) and from using git as a file writer, file reader or command runner:
// on Git 2.55 `git log --output=<path>` writes any file, `git diff --no-index <file> NUL` reads any file, and a written
// .git/config can name a core.fsmonitor command.
export const MANDATORY_DENY_RULES = Object.freeze([
  'Edit(./.mcp.json)', 'Edit(./.claude/**)', 'Edit(./CLAUDE.md)', 'Edit(./CLAUDE.local.md)', 'Edit(./AGENTS.md)', 'Edit(./.git/**)',
  'Bash(git * --output*)', 'Bash(git * --no-index*)', 'Bash(git config*)', 'Bash(git -c *)', 'Bash(git * -c *)', 'Bash(git --*)'
]);

export function buildClaudeArgs({ claude, sessionId = null, settingsFile = null, mcpConfigFile = null, extraAllowedTools = [], protectedDirs = [], protectedEditDirs = [], protectedFiles = [], platform = process.platform }) {
  const args = ['-p', '--output-format', 'json', '--max-turns', String(claude.maxTurns), '--permission-mode', claude.permissionMode];
  if (claude.permissionPrompts) args.push('--permission-prompts', claude.permissionPrompts);
  if (claude.strictMcpConfig) args.push('--strict-mcp-config');
  if (mcpConfigFile) args.push('--mcp-config', mcpConfigFile);
  if (settingsFile) args.push('--settings', settingsFile);
  if (claude.model) args.push('--model', claude.model);
  if (sessionId) {
    if (!SESSION_ID_RE.test(sessionId)) throw Object.assign(new Error('Stored session id is not a UUID.'), { code: 'bad-session-id' });
    args.push('--resume', sessionId);
  }
  const allowed = [...claude.allowedTools, ...extraAllowedTools.filter(rule => !claude.allowedTools.includes(rule)), ...claude.addDirs.map(dir => `Edit(${toRulePath(dir, platform)}/**)`)];
  const denied = [...claude.disallowedTools, ...MANDATORY_DENY_RULES.filter(rule => !claude.disallowedTools.includes(rule))];
  for (const dir of protectedEditDirs) denied.push(`Edit(${toRulePath(dir, platform)}/**)`);
  for (const dir of protectedDirs) denied.push(`Edit(${toRulePath(dir, platform)}/**)`, `Read(${toRulePath(dir, platform)}/**)`);
  for (const file of protectedFiles) denied.push(`Edit(${toRulePath(file, platform)})`);
  if (allowed.length) args.push('--allowedTools', ...allowed);
  if (denied.length) args.push('--disallowedTools', ...denied);
  if (claude.addDirs.length) args.push('--add-dir', ...claude.addDirs);
  return args;
}

// Environment for the headless run: the user's own environment minus bridge variables and the markers a parent
// Claude Code session sets, so a daemon started from inside a Claude Code terminal still launches an independent run.
export function childEnv(env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (upper.startsWith('TETHER_') || upper === 'CLAUDECODE' || upper === 'CLAUDE_CODE_ENTRYPOINT') continue;
    out[key] = value;
  }
  return out;
}

export function killTree(child, platform = process.platform) {
  if (!child?.pid) return;
  if (platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    return;
  }
  try { process.kill(-child.pid, 'SIGTERM'); } catch {}
  setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, RUNNER_LIMITS.killGraceMs).unref();
}

export function spawnResolved(exe, args, { cwd, env, platform = process.platform, stdio = ['pipe', 'pipe', 'pipe'] }) {
  if (exe.viaCmd) {
    const comspec = envGet(env, 'ComSpec') || 'cmd.exe';
    const line = [exe.file, ...args].map(quoteForCmd).join(' ');
    return spawn(comspec, ['/d', '/v:off', '/s', '/c', `"${line}"`], { cwd, env, stdio, windowsHide: true, windowsVerbatimArguments: true });
  }
  return spawn(exe.file, args, { cwd, env, stdio, windowsHide: true, detached: platform !== 'win32' });
}

// Runs one headless Claude Code process. Resolves (never rejects) once the process has exited.
export function runClaude({ exe, args, cwd, prompt, env, timeoutMs, signal, platform = process.platform }) {
  return new Promise(resolvePromise => {
    const started = Date.now();
    let child;
    try {
      child = spawnResolved(exe, args, { cwd, env, platform });
    } catch (error) {
      resolvePromise({ exitCode: null, spawnError: error.message, stdout: '', stderrTail: '', durationMs: 0, timedOut: false, aborted: false });
      return;
    }
    const out = [];
    let outBytes = 0;
    let errTail = Buffer.alloc(0);
    let timedOut = false;
    let aborted = false;
    let overflow = false;
    let spawnError = null;
    let done = false;

    const stop = () => killTree(child, platform);
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    const onAbort = () => { aborted = true; stop(); };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', chunk => {
      outBytes += chunk.length;
      if (outBytes > RUNNER_LIMITS.stdoutBytes) { if (!overflow) { overflow = true; stop(); } return; }
      out.push(chunk);
    });
    child.stderr.on('data', chunk => {
      errTail = Buffer.concat([errTail, chunk]);
      if (errTail.length > RUNNER_LIMITS.stderrTailBytes) errTail = errTail.subarray(errTail.length - RUNNER_LIMITS.stderrTailBytes);
    });
    const finish = (code, sig) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolvePromise({
        exitCode: code,
        signal: sig,
        spawnError,
        stdout: Buffer.concat(out).toString('utf8'),
        stderrTail: errTail.toString('utf8'),
        durationMs: Date.now() - started,
        timedOut,
        aborted,
        overflow
      });
    };
    child.stdin.on('error', () => {});
    child.on('error', error => {
      spawnError = error.message;
      // A process that never started emits no 'close'.
      if (!child.pid) finish(null, null);
    });
    child.on('close', finish);
    child.stdin.end(prompt, 'utf8');
  });
}

// --output-format json prints one result object. Older or noisy builds may print other lines first, so the last
// line that parses as an object with type "result" is used when the whole output is not a single object.
export function parseClaudeOutput(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  let obj = null;
  try { obj = JSON.parse(text); } catch {
    for (const line of text.split(/\r?\n/).reverse()) {
      try {
        const candidate = JSON.parse(line);
        if (candidate && candidate.type === 'result') { obj = candidate; break; }
      } catch {}
    }
  }
  if (Array.isArray(obj)) obj = obj.findLast?.(item => item?.type === 'result') ?? null;
  if (!obj || typeof obj !== 'object') return null;
  return {
    type: obj.type ?? null,
    subtype: typeof obj.subtype === 'string' ? obj.subtype : null,
    isError: obj.is_error === true,
    result: typeof obj.result === 'string' ? obj.result : '',
    sessionId: typeof obj.session_id === 'string' && SESSION_ID_RE.test(obj.session_id) ? obj.session_id : null,
    numTurns: Number.isFinite(obj.num_turns) ? obj.num_turns : null,
    costUsd: Number.isFinite(obj.total_cost_usd) ? obj.total_cost_usd : null,
    durationMs: Number.isFinite(obj.duration_ms) ? obj.duration_ms : null,
    errors: Array.isArray(obj.errors) ? obj.errors.filter(e => typeof e === 'string').slice(0, 5) : [],
    permissionDenials: Array.isArray(obj.permission_denials) ? obj.permission_denials.length : 0,
    ...contextFill(obj)
  };
}

// How full the session's context is. Measured on Claude Code 2.1.335: usage.input_tokens + cache_creation_input_tokens
// + cache_read_input_tokens, and modelUsage.<model>.contextWindow. For a run with several turns these usage totals add up
// every turn, so the figure can overstate the real context. That errs toward rolling a thread over early, never late.
export function contextFill(obj) {
  const u = obj?.usage;
  const n = v => (Number.isFinite(v) && v >= 0 ? v : 0);
  const tokens = u ? n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens) : null;
  const windows = Object.values(obj?.modelUsage || {}).map(m => m?.contextWindow).filter(w => Number.isFinite(w) && w > 0);
  return { contextTokens: tokens, contextWindow: windows.length ? Math.min(...windows) : null };
}

// Only consulted for a failed run: the stored session may have been cleaned up by Claude Code.
export const isMissingSession = res => /no conversation found/i.test(`${res.stdout}\n${res.stderrTail}`);
