import { killTree, resolveExecutable, spawnResolved } from './claude-runner.mjs';
import { oneLine } from './util.mjs';

// Optional hook that decides whether plan usage is below the user's stop line. tether-bridge has no way to read plan
// usage itself; the command does. Contract:
//   exit 0      usage is below the stop line, a run may start
//   exit 1      usage is at or above the stop line, hold the queue
//   anything else, a crash or a timeout: unknown -> hold when failClosed is true, allow otherwise
// The command gets TETHER_STOP_LINE_PERCENT in its environment and runs without a shell.
export async function checkUsageGuard(guard, { env = process.env, cwd, platform = process.platform } = {}) {
  if (!guard?.command) return { enabled: false, allowed: true, reason: 'disabled' };
  const started = Date.now();
  const unknown = detail => ({
    enabled: true,
    allowed: !guard.failClosed,
    reason: guard.failClosed ? 'usage-unknown' : 'usage-unknown-allowed',
    detail,
    durationMs: Date.now() - started
  });
  const exe = resolveExecutable(guard.command, { env, platform, cwd });
  if (!exe) return unknown(`usage guard command not found: ${guard.command}`);

  let child;
  try {
    child = spawnResolved(exe, guard.args, { cwd, env: { ...env, TETHER_STOP_LINE_PERCENT: String(guard.stopLinePercent) }, platform, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    return unknown(`usage guard could not start: ${error.message}`);
  }
  return new Promise(resolvePromise => {
    let output = '';
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child, platform); }, guard.timeoutSeconds * 1000);
    const collect = chunk => { if (output.length < 4096) output += chunk.toString('utf8'); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const done = (code, errorMessage) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const detail = oneLine(output, 200);
      if (errorMessage) return resolvePromise(unknown(`usage guard failed: ${errorMessage}`));
      if (timedOut) return resolvePromise(unknown(`usage guard timed out after ${guard.timeoutSeconds}s`));
      if (code === 0) return resolvePromise({ enabled: true, allowed: true, reason: 'below-stop-line', exitCode: 0, detail, durationMs: Date.now() - started });
      if (code === 1) return resolvePromise({ enabled: true, allowed: false, reason: 'above-stop-line', exitCode: 1, detail, durationMs: Date.now() - started });
      return resolvePromise({ ...unknown(detail || `usage guard exited with code ${code}`), exitCode: code });
    };
    child.on('error', error => { if (!child.pid) done(null, error.message); });
    child.on('close', code => done(code, null));
  });
}
