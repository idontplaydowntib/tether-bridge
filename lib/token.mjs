import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { atomicWriteFile } from './atomic-fs.mjs';

export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export function readToken(file) {
  try {
    const token = readFileSync(file, 'utf8').trim();
    return TOKEN_RE.test(token) ? token : null;
  } catch {
    return null;
  }
}

// Generated on first daemon start and kept in the per-user config directory (mode 0600 where the OS supports it).
export function ensureToken(file) {
  const existing = readToken(file);
  if (existing) return { token: existing, created: false };
  const token = randomBytes(32).toString('base64url');
  atomicWriteFile(file, token + '\n', { mode: 0o600 });
  return { token, created: true };
}

export function tokenMatches(header, token) {
  if (typeof header !== 'string' || !token) return false;
  const m = header.match(/^Bearer ([A-Za-z0-9_-]+)$/);
  if (!m) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}
