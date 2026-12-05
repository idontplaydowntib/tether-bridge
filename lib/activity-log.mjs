import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { redact } from './redact.mjs';

// Visible activity log: one JSON object per line, rotated by size (activity.jsonl -> activity.1.jsonl -> ...).
// String fields are passed through redaction; the bridge token is never written.
export function createActivityLog(file, { maxBytes = 5 * 1024 * 1024, keepFiles = 2, secrets = () => [], now = () => new Date() } = {}) {
  const rotated = n => file.replace(/\.jsonl$/, `.${n}.jsonl`);

  function rotate() {
    try { unlinkSync(rotated(keepFiles)); } catch {}
    for (let n = keepFiles - 1; n >= 1; n--) {
      try { renameSync(rotated(n), rotated(n + 1)); } catch {}
    }
    try { renameSync(file, rotated(1)); } catch {}
  }

  function clean(value, depth = 0) {
    if (typeof value === 'string') return redact(value, secrets());
    if (depth > 4 || value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.slice(0, 50).map(v => clean(v, depth + 1));
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v, depth + 1)]));
  }

  function write(event, fields = {}) {
    const entry = { ts: now().toISOString(), event, ...clean(fields) };
    try {
      mkdirSync(dirname(file), { recursive: true });
      if (existsSync(file) && statSync(file).size > maxBytes) rotate();
      appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8');
    } catch {
      // Logging must never take the bridge down.
    }
    return entry;
  }

  return { file, write };
}

export function readActivity(file, { limit = 50, keepFiles = 2 } = {}) {
  const files = [];
  for (let n = keepFiles; n >= 1; n--) files.push(file.replace(/\.jsonl$/, `.${n}.jsonl`));
  files.push(file);
  const entries = [];
  for (const f of files) {
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { entries.push(JSON.parse(line)); } catch {}
    }
  }
  return entries.slice(-limit);
}

const pad = (s, n) => String(s ?? '').padEnd(n);

export function formatActivity(entry) {
  const time = String(entry.ts || '').replace('T', ' ').replace(/\.\d+Z$/, 'Z');
  const ids = [entry.threadId, entry.messageId, entry.runId].filter(Boolean).join(' ');
  const parts = [];
  for (const key of ['tool', 'chatId', 'relayChatId', 'origin', 'source', 'code', 'status', 'reason', 'exitCode', 'subtype', 'count', 'chars', 'port', 'by']) {
    if (entry[key] !== undefined && entry[key] !== null) parts.push(`${key}=${entry[key]}`);
  }
  if (Number.isFinite(entry.durationMs)) parts.push(`${(entry.durationMs / 1000).toFixed(1)}s`);
  if (entry.capsLeft) parts.push(`left hour=${entry.capsLeft.perHour?.left}/${entry.capsLeft.perHour?.max} day=${entry.capsLeft.perDay?.left}/${entry.capsLeft.perDay?.max}`);
  if (entry.preview) parts.push(`"${entry.preview}"`);
  if (entry.detail) parts.push(entry.detail);
  return `${time}  ${pad(entry.event, 14)} ${pad(ids, 46)} ${parts.join('  ')}`.trimEnd();
}
