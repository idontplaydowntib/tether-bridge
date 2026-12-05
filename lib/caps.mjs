import { existsSync, readFileSync } from 'node:fs';
import { atomicWriteJson } from './atomic-fs.mjs';
import { isPlainObject } from './util.mjs';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

// Persistent ledger of run starts, so restarting the daemon does not reset the hourly or daily cap.
// Both windows are rolling: "per hour" is the last 60 minutes, "per day" the last 24 hours.
export function createRunLedger(file, { now = Date.now } = {}) {
  let runs = [];
  try {
    if (existsSync(file)) {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (Array.isArray(data?.runs)) runs = data.runs.filter(r => isPlainObject(r) && Number.isFinite(r.at));
    }
  } catch {
    // A corrupt ledger must not lift the caps: count it as a full day of runs until it is rewritten.
    runs = Array.from({ length: 10_000 }, () => ({ at: now(), runId: 'unknown' }));
  }

  const prune = () => {
    const cutoff = now() - DAY_MS;
    runs = runs.filter(r => r.at > cutoff && r.at <= now() + 60_000);
  };

  function usage(caps) {
    prune();
    const t = now();
    const hourRuns = runs.filter(r => r.at > t - HOUR_MS);
    return {
      perHour: { max: caps.maxRunsPerHour, used: hourRuns.length, left: Math.max(0, caps.maxRunsPerHour - hourRuns.length) },
      perDay: { max: caps.maxRunsPerDay, used: runs.length, left: Math.max(0, caps.maxRunsPerDay - runs.length) }
    };
  }

  // Returns null when a run may start, or why not and when the window frees up.
  function check(caps) {
    prune();
    const t = now();
    // Runs are appended in time order, so the window frees when the run at index (count - max) leaves it.
    const freeAt = (list, max, windowMs) => (max === 0 ? null : list[list.length - max].at + windowMs);
    if (runs.length >= caps.maxRunsPerDay) return { reason: 'daily-cap', retryAt: freeAt(runs, caps.maxRunsPerDay, DAY_MS) };
    const hourRuns = runs.filter(r => r.at > t - HOUR_MS);
    if (hourRuns.length >= caps.maxRunsPerHour) return { reason: 'hourly-cap', retryAt: freeAt(hourRuns, caps.maxRunsPerHour, HOUR_MS) };
    return null;
  }

  function record({ runId, threadId }) {
    prune();
    runs.push({ at: now(), runId, threadId });
    atomicWriteJson(file, { runs });
  }

  return { usage, check, record };
}
