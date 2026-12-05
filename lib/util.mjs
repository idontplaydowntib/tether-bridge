import { randomBytes } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
export const fail = (code, error, extra = {}) => ({ ok: false, code, error, ...extra });
export const randomId = prefix => `${prefix}_${randomBytes(6).toString('hex')}`;

export const THREAD_ID_RE = /^t_[0-9a-f]{12}$/;
export const MESSAGE_ID_RE = /^m_[0-9a-f]{12}$/;
export const SESSION_ID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export function readVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    if (typeof pkg?.version === 'string') return pkg.version;
  } catch {}
  return '0.0.0';
}

export const VERSION = readVersion();

// Normalizes line endings and drops control characters other than tab and newline.
export function cleanText(raw) {
  return String(raw).replace(/\r\n?/g, '\n').replace(CONTROL_RE, '');
}

export function oneLine(text, max = 160) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function capText(text, max) {
  const value = String(text ?? '');
  if (value.length <= max) return { text: value, truncated: false };
  return { text: `${value.slice(0, max)}\n[truncated by tether-bridge: ${value.length - max} more characters]`, truncated: true };
}

// Resolves a directory to its real path (junctions and symlinks followed). Returns null when it is not an existing directory.
export function realDir(path) {
  try {
    const real = realpathSync.native(resolve(path));
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

export function isInside(child, parent) {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export const clampInt = (value, min, max, fallback) => {
  if (!Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
};

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

// Reads an env var case-insensitively (Windows env blocks copied into plain objects keep their original casing, e.g. "Path").
export function envGet(env, name) {
  if (Object.hasOwn(env, name)) return env[name];
  const key = Object.keys(env).find(k => k.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

export function envKey(env, name) {
  return Object.keys(env).find(k => k.toLowerCase() === name.toLowerCase()) ?? name;
}
