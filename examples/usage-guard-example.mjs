#!/usr/bin/env node
// Example usage guard for tether-bridge (README, "Usage guard").
//
// tether runs the configured guard command before every headless Claude run and looks only at its exit code:
//   0  usage is below the stop line        -> the run may start
//   1  usage is at or above the stop line  -> the queue is held
//   2+ anything else (unknown)             -> the queue is held while usageGuard.failClosed is true
//
// This example does NOT know your plan usage, and tether has no way to read it either. The number must come from you
// or from a tool you trust. This script reads it from a small JSON file you keep up to date:
//   { "usedPercent": 72, "updatedAt": "2026-12-05T10:00:00Z" }
// and treats a missing, malformed or stale file as unknown, so an outdated number cannot keep the queue open.
//
// Usage: node usage-guard-example.mjs <absolute path to usage.json> [--max-age-minutes 30]
// The stop line comes from TETHER_STOP_LINE_PERCENT (set by tether from usageGuard.stopLinePercent, default 95).
import { readFileSync } from 'node:fs';

const [file, ...rest] = process.argv.slice(2);
const ageFlag = rest.indexOf('--max-age-minutes');
const maxAgeMinutes = ageFlag >= 0 ? Number(rest[ageFlag + 1]) : 30;
const stopLine = Number(process.env.TETHER_STOP_LINE_PERCENT || 95);

function unknown(reason) {
  console.log(`unknown: ${reason}`);
  process.exit(2);
}

if (!file) unknown('no usage file given');
if (!Number.isFinite(maxAgeMinutes) || maxAgeMinutes <= 0) unknown('bad --max-age-minutes');
if (!Number.isFinite(stopLine) || stopLine <= 0 || stopLine > 100) unknown('bad TETHER_STOP_LINE_PERCENT');

let data;
try {
  data = JSON.parse(readFileSync(file, 'utf8'));
} catch (error) {
  unknown(`cannot read ${file}: ${error.code || error.message}`);
}
const used = data?.usedPercent;
const updatedAt = Date.parse(data?.updatedAt);
if (!Number.isFinite(used) || used < 0 || used > 100) unknown('usedPercent must be a number from 0 to 100');
if (!Number.isFinite(updatedAt)) unknown('updatedAt must be an ISO date');
const ageMinutes = (Date.now() - updatedAt) / 60_000;
if (ageMinutes > maxAgeMinutes) unknown(`usage data is ${Math.round(ageMinutes)} minutes old`);

if (used >= stopLine) {
  console.log(`held: ${used}% used, stop line ${stopLine}%`);
  process.exit(1);
}
console.log(`ok: ${used}% used, stop line ${stopLine}%`);
process.exit(0);
