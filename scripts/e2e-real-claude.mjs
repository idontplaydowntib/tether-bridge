#!/usr/bin/env node
// One real end-to-end run against the installed Claude Code CLI. It SPENDS PLAN USAGE (one short headless run).
// It goes through the real bridge (mailbox, guards, worker, prompt wrapping, permission profile) with a throw-away
// TETHER_HOME and an empty temporary workspace, sends "reply with the single word PONG", and checks the reply.
//
//   npm run e2e                                   uses `claude` from PATH
//   TETHER_E2E_CLAUDE=<full path> npm run e2e     uses that executable
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createActivityLog, readActivity } from '../lib/activity-log.mjs';
import { createBridge } from '../lib/bridge.mjs';
import { resolveExecutable } from '../lib/claude-runner.mjs';
import { loadConfig } from '../lib/config.mjs';
import { pathsFor } from '../lib/paths.mjs';

const command = process.env.TETHER_E2E_CLAUDE || 'claude';
if (!resolveExecutable(command)) {
  console.error(`e2e: "${command}" was not found. Put Claude Code on PATH or set TETHER_E2E_CLAUDE to its full path. No run was made.`);
  process.exit(2);
}

const root = mkdtempSync(join(tmpdir(), 'tether-e2e-'));
const home = join(root, 'home');
const workspace = join(root, 'workspace');
const paths = pathsFor(home);
let exitCode = 1;
try {
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(paths.config, JSON.stringify({ workspaces: [workspace], claude: { command, maxTurns: 2, timeoutSeconds: 300 }, caps: { maxRunsPerHour: 1, maxRunsPerDay: 1 } }));
  const loaded = loadConfig(paths.config);
  if (!loaded.ok) throw new Error(loaded.errors.join('; '));
  const log = createActivityLog(paths.activityLog);
  const bridge = createBridge({ config: loaded.config, paths, env: process.env, log });
  const sent = bridge.send({ message: 'reply with the single word PONG' });
  if (!sent.ok) throw new Error(`send refused: ${sent.code} ${sent.error}`);
  console.log(`e2e: queued ${sent.messageId} in ${sent.threadId}; waiting for the real run (up to 300 s)...`);
  const read = await bridge.read({ threadId: sent.threadId, waitSeconds: 310 });
  await bridge.stop();
  const end = readActivity(paths.activityLog, { limit: 50 }).filter(e => e.event === 'run-end').at(-1);
  const reply = read.latestReply?.text ?? '(no reply)';
  console.log(`e2e: status=${read.messages[0]?.status} exitCode=${end?.exitCode} subtype=${end?.subtype} turns=${end?.numTurns} durationMs=${end?.durationMs}`);
  console.log(`e2e: reply=${JSON.stringify(reply.slice(0, 500))}`);
  // The prompt wrapper asks Claude to add a "Held back" line, so the reply may be longer than one word.
  exitCode = /^\W*pong\b/i.test(reply.trim()) ? 0 : 1;
  console.log(exitCode === 0 ? 'e2e: PASS' : 'e2e: FAIL (reply was not PONG)');
} catch (error) {
  console.error(`e2e: FAIL ${error.message}`);
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(exitCode);
