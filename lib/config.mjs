import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';
import { isInside, isPlainObject } from './util.mjs';

// Choices printed by `claude --help` (Claude Code 2.1.335) for --permission-mode and --permission-prompts.
export const PERMISSION_MODES = Object.freeze(['acceptEdits', 'auto', 'bypassPermissions', 'manual', 'dontAsk', 'plan']);
export const PERMISSION_PROMPTS = Object.freeze(['host', 'none']);

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export const DEFAULT_CONFIG = deepFreeze({
  workspaces: [],
  defaultWorkspace: null,
  claude: {
    command: 'claude',
    model: null,
    maxTurns: 20,
    timeoutSeconds: 900,
    permissionMode: 'dontAsk',
    permissionPrompts: 'none',
    strictMcpConfig: true,
    blockWritesOutsideWorkingDirectories: true,
    allowedTools: [
      'Read(./**)',
      'Edit(./**)',
      // Exact commands only: a trailing * would also allow flags such as --output and --no-index.
      'Bash(git status)',
      'Bash(git status --short)',
      'Bash(git diff)',
      'Bash(git diff --stat)',
      'Bash(git log --oneline -n 20)'
    ],
    disallowedTools: [
      'Bash(git push*)',
      'Bash(git remote*)',
      'Bash(gh *)',
      'Bash(npm publish*)',
      'Bash(rm *)',
      'Bash(rmdir *)',
      'Bash(del *)',
      'Bash(rd *)',
      'Bash(Remove-Item*)',
      'Bash(curl*)',
      'Bash(wget*)',
      'Bash(Invoke-WebRequest*)',
      'Bash(Invoke-RestMethod*)',
      'Bash(ssh *)',
      'Bash(scp *)',
      'WebFetch',
      'WebSearch',
      'Read(**/.env)',
      'Read(**/.env.*)',
      'Read(~/.ssh/**)',
      'Read(~/.aws/**)',
      'Read(~/.claude/.credentials.json)',
      'Edit(./.mcp.json)',
      'Edit(./.claude/**)'
    ],
    addDirs: []
  },
  orchestrator: {
    enabled: true,
    powertoolsDataDir: null,
    antigravityAppDataDir: null,
    antigravityServerName: 'tether',
    detectCaller: true,
    trustDeclaredChatId: false,
    readTurnsDefault: 6,
    readTurnChars: 2000,
    maxSendsPerHour: 30,
    maxCreatesPerHour: 4,
    maxOpenCreatedChats: 6,
    maxLinks: 200
  },
  caps: {
    maxRunsPerHour: 6,
    maxRunsPerDay: 30,
    maxConcurrentRuns: 1,
    maxThreadDepth: 12,
    maxPendingPerThread: 2,
    maxQueue: 10,
    maxMessageChars: 16000,
    maxReplyChars: 32000,
    maxThreads: 200,
    maxMessagesPerThread: 100,
    maxReadWaitSeconds: 120
  },
  killFile: null,
  contextGuard: {
    enabled: true,
    rolloverPercent: 60,
    handoffMaxChars: 6000
  },
  usageGuard: {
    command: null,
    args: [],
    timeoutSeconds: 30,
    stopLinePercent: 95,
    failClosed: true,
    recheckSeconds: 60
  },
  log: {
    maxBytes: 5 * 1024 * 1024,
    keepFiles: 2
  }
});

// Arguments may pass through the cmd.exe shim of an npm-installed `claude.cmd` on Windows, where a double quote or a
// percent sign cannot be passed through safely. Config values that become arguments are limited to this set.
const SAFE_ARG_RE = /^[^"%\r\n\0]*$/;

const spec = {
  int: (min, max, note) => ({ kind: 'int', min, max, note }),
  bool: { kind: 'bool' },
  str: (opts = {}) => ({ kind: 'string', ...opts }),
  oneOf: values => ({ kind: 'enum', values }),
  list: (item, max) => ({ kind: 'list', item, max }),
  obj: fields => ({ kind: 'object', fields }),
  nullable: inner => ({ ...inner, nullable: true })
};

const RULE = spec.str({ nonEmpty: true, maxLength: 300, pattern: SAFE_ARG_RE });
const ABS_PATH = spec.str({ nonEmpty: true, maxLength: 1024, absolute: true, pattern: SAFE_ARG_RE });

export const SCHEMA = spec.obj({
  workspaces: spec.list(ABS_PATH, 50),
  defaultWorkspace: spec.nullable(ABS_PATH),
  claude: spec.obj({
    command: spec.str({ nonEmpty: true, maxLength: 1024, pattern: SAFE_ARG_RE }),
    model: spec.nullable(spec.str({ pattern: /^[A-Za-z0-9._:[\]-]{1,100}$/ })),
    maxTurns: spec.int(1, 500),
    timeoutSeconds: spec.int(1, 86_400),
    permissionMode: spec.oneOf(PERMISSION_MODES),
    permissionPrompts: spec.nullable(spec.oneOf(PERMISSION_PROMPTS)),
    strictMcpConfig: spec.bool,
    blockWritesOutsideWorkingDirectories: spec.bool,
    allowedTools: spec.list(RULE, 200),
    disallowedTools: spec.list(RULE, 200),
    addDirs: spec.list(ABS_PATH, 20)
  }),
  orchestrator: spec.obj({
    enabled: spec.bool,
    powertoolsDataDir: spec.nullable(ABS_PATH),
    antigravityAppDataDir: spec.nullable(ABS_PATH),
    antigravityServerName: spec.str({ pattern: /^[A-Za-z0-9._-]{1,64}$/ }),
    detectCaller: spec.bool,
    trustDeclaredChatId: spec.bool,
    readTurnsDefault: spec.int(1, 20),
    readTurnChars: spec.int(200, 8000),
    maxSendsPerHour: spec.int(0, 1000),
    maxCreatesPerHour: spec.int(0, 100),
    maxOpenCreatedChats: spec.int(0, 100),
    maxLinks: spec.int(10, 5000)
  }),
  caps: spec.obj({
    maxRunsPerHour: spec.int(0, 1000),
    maxRunsPerDay: spec.int(0, 10_000),
    maxConcurrentRuns: spec.int(1, 1, 'runs are strictly sequential, so it must be 1'),
    maxThreadDepth: spec.int(1, 1000),
    maxPendingPerThread: spec.int(1, 50),
    maxQueue: spec.int(1, 1000),
    maxMessageChars: spec.int(100, 100_000),
    maxReplyChars: spec.int(1000, 200_000),
    maxThreads: spec.int(1, 10_000),
    maxMessagesPerThread: spec.int(2, 10_000),
    maxReadWaitSeconds: spec.int(0, 600)
  }),
  killFile: spec.nullable(ABS_PATH),
  contextGuard: spec.obj({
    enabled: spec.bool,
    rolloverPercent: spec.int(10, 95),
    handoffMaxChars: spec.int(500, 20000)
  }),
  usageGuard: spec.obj({
    command: spec.nullable(spec.str({ nonEmpty: true, maxLength: 1024, pattern: SAFE_ARG_RE })),
    args: spec.list(spec.str({ maxLength: 1024, pattern: SAFE_ARG_RE }), 20),
    timeoutSeconds: spec.int(1, 300),
    stopLinePercent: spec.int(1, 100),
    failClosed: spec.bool,
    recheckSeconds: spec.int(5, 3600)
  }),
  log: spec.obj({
    maxBytes: spec.int(65_536, 1_073_741_824),
    keepFiles: spec.int(1, 20)
  })
});

function checkValue(value, rule, path, errors) {
  if (value === null && rule.nullable) return;
  switch (rule.kind) {
    case 'int':
      if (!Number.isInteger(value)) errors.push(`${path} must be an integer.`);
      else if (value < rule.min || value > rule.max) errors.push(rule.note ? `${path} must be ${rule.min === rule.max ? rule.min : `between ${rule.min} and ${rule.max}`} (${rule.note}).` : `${path} must be between ${rule.min} and ${rule.max}.`);
      return;
    case 'bool':
      if (typeof value !== 'boolean') errors.push(`${path} must be true or false.`);
      return;
    case 'enum':
      if (!rule.values.includes(value)) errors.push(`${path} must be one of: ${rule.values.join(', ')}${rule.nullable ? ' (or null)' : ''}.`);
      return;
    case 'string':
      if (typeof value !== 'string') { errors.push(`${path} must be a string${rule.nullable ? ' or null' : ''}.`); return; }
      if (rule.nonEmpty && !value.trim()) errors.push(`${path} must not be empty.`);
      if (rule.maxLength && value.length > rule.maxLength) errors.push(`${path} is longer than ${rule.maxLength} characters.`);
      if (rule.pattern && !rule.pattern.test(value)) errors.push(`${path} contains characters that are not allowed (double quote, percent sign or line break, or an invalid format).`);
      if (rule.absolute && !isAbsolute(value)) errors.push(`${path} must be an absolute path.`);
      return;
    case 'list':
      if (!Array.isArray(value)) { errors.push(`${path} must be a list.`); return; }
      if (value.length > rule.max) errors.push(`${path} has more than ${rule.max} entries.`);
      value.forEach((item, i) => checkValue(item, rule.item, `${path}[${i}]`, errors));
      return;
    case 'object':
      if (!isPlainObject(value)) { errors.push(`${path || 'config'} must be an object.`); return; }
      for (const key of Object.keys(value)) {
        if (key.startsWith('_')) continue;
        const keyPath = path ? `${path}.${key}` : key;
        if (!Object.hasOwn(rule.fields, key)) errors.push(`Unknown setting "${keyPath}".`);
        else checkValue(value[key], rule.fields[key], keyPath, errors);
      }
      return;
    default:
      errors.push(`${path}: internal schema error.`);
  }
}

// Objects merge key by key; lists and scalars from the user replace the default. Keys starting with "_" are comments.
function mergeOver(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) return override === undefined ? structuredClone(base) : override;
  const out = {};
  for (const key of Object.keys(base)) out[key] = mergeOver(base[key], override[key]);
  for (const key of Object.keys(override)) if (!Object.hasOwn(base, key) && !key.startsWith('_')) out[key] = override[key];
  return out;
}

export function validateConfig(raw) {
  const errors = [];
  const warnings = [];
  if (raw !== undefined && !isPlainObject(raw)) return { ok: false, config: null, errors: ['The config file must contain a JSON object.'], warnings };
  const config = mergeOver(DEFAULT_CONFIG, raw ?? {});
  checkValue(config, SCHEMA, '', errors);
  if (errors.length) return { ok: false, config: null, errors, warnings };

  if (config.defaultWorkspace && !config.workspaces.some(ws => isInside(config.defaultWorkspace, ws))) {
    errors.push('defaultWorkspace must be one of the workspaces or inside one of them.');
  }
  if (config.claude.permissionMode === 'bypassPermissions') warnings.push('claude.permissionMode is bypassPermissions: headless runs skip every permission check. The allow and deny lists no longer bound what Claude can do.');
  if (config.claude.allowedTools.some(rule => rule === 'Bash' || rule === 'Bash(*)')) warnings.push('claude.allowedTools allows every Bash command: a headless run can then do anything your user account can, including network access and deletes.');
  if (config.caps.maxRunsPerHour > config.caps.maxRunsPerDay) warnings.push('caps.maxRunsPerHour is larger than caps.maxRunsPerDay; the daily cap will be reached first.');
  if (config.caps.maxRunsPerHour === 0 || config.caps.maxRunsPerDay === 0) warnings.push('A run cap is 0: no headless run will ever start.');
  if (config.orchestrator.enabled && config.orchestrator.trustDeclaredChatId) warnings.push('orchestrator.trustDeclaredChatId is true: an agent can link any chat id it names without transcript proof, and Claude can then read and message that chat.');
  if (!config.workspaces.length) warnings.push('No workspaces are configured: claude_send is refused until you add at least one absolute directory to "workspaces".');
  return { ok: errors.length === 0, config: errors.length ? null : deepFreeze(config), errors, warnings };
}

export function loadConfig(file) {
  if (!existsSync(file)) return { ...validateConfig({}), file, exists: false };
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    return { ok: false, config: null, errors: [`Could not parse ${file}: ${error.message}`], warnings: [], file, exists: true };
  }
  return { ...validateConfig(raw), file, exists: true };
}

export function defaultConfigDocument() {
  return {
    _comment: 'tether-bridge config. Every key is documented in the README (Config reference). Add at least one absolute directory to "workspaces".',
    ...structuredClone(DEFAULT_CONFIG)
  };
}

export function writeDefaultConfig(file) {
  if (existsSync(file)) return false;
  atomicWriteJson(file, defaultConfigDocument());
  return true;
}
