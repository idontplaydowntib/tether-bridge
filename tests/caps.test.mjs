import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DAY_MS, HOUR_MS, createRunLedger } from '../lib/caps.mjs';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tether-caps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { t: 1_800_000_000_000 };
  return { file: join(dir, 'runs.json'), clock, now: () => clock.t };
}

test('hourly cap holds runs until the rolling hour frees a slot', t => {
  const { file, clock, now } = setup(t);
  const caps = { maxRunsPerHour: 2, maxRunsPerDay: 10 };
  const ledger = createRunLedger(file, { now });
  assert.equal(ledger.check(caps), null);
  const first = clock.t;
  ledger.record({ runId: 'r1' });
  clock.t += 60_000;
  ledger.record({ runId: 'r2' });
  assert.deepEqual(ledger.check(caps), { reason: 'hourly-cap', retryAt: first + HOUR_MS });
  assert.deepEqual(ledger.usage(caps).perHour, { max: 2, used: 2, left: 0 });
  clock.t = first + HOUR_MS + 1;
  assert.equal(ledger.check(caps), null);
  assert.equal(ledger.usage(caps).perHour.left, 1);
});

test('daily cap and persistence across restarts', t => {
  const { file, clock, now } = setup(t);
  const caps = { maxRunsPerHour: 100, maxRunsPerDay: 3 };
  const a = createRunLedger(file, { now });
  const first = clock.t;
  for (let i = 0; i < 3; i++) { a.record({ runId: `r${i}` }); clock.t += HOUR_MS; }
  const b = createRunLedger(file, { now });
  assert.deepEqual(b.check(caps), { reason: 'daily-cap', retryAt: first + DAY_MS });
  assert.equal(b.usage(caps).perDay.used, 3);
  clock.t = first + DAY_MS + 1;
  assert.equal(b.check(caps), null);
});

test('a cap of zero blocks every run; a corrupt ledger fails closed', t => {
  const { file, now } = setup(t);
  assert.deepEqual(createRunLedger(file, { now }).check({ maxRunsPerHour: 0, maxRunsPerDay: 5 }), { reason: 'hourly-cap', retryAt: null });
  writeFileSync(file, '{ corrupt');
  const ledger = createRunLedger(file, { now });
  assert.equal(ledger.check({ maxRunsPerHour: 5, maxRunsPerDay: 50 }).reason, 'daily-cap');
});
