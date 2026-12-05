import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

// Per-user home for config, token, state, mailbox and logs. It always lives outside the repository.
// TETHER_HOME overrides it (tests use a temp directory).
export function tetherHome(env = process.env, home = homedir(), platform = process.platform) {
  const override = typeof env.TETHER_HOME === 'string' ? env.TETHER_HOME.trim() : '';
  if (override) return resolve(override);
  if (platform === 'win32') return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'tether-bridge');
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'tether-bridge');
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), 'tether-bridge');
}

export function pathsFor(home) {
  return Object.freeze({
    home,
    config: join(home, 'config.json'),
    token: join(home, 'token'),
    stateDir: join(home, 'state'),
    daemonState: join(home, 'state', 'daemon.json'),
    runsLedger: join(home, 'state', 'runs.json'),
    runSettings: join(home, 'state', 'run-settings.json'),
    runMcpConfig: join(home, 'state', 'run-mcp-config.json'),
    mailbox: join(home, 'data', 'mailbox.jsonl'),
    links: join(home, 'data', 'links.jsonl'),
    backups: join(home, 'backups'),
    activityLog: join(home, 'logs', 'activity.jsonl'),
    daemonLog: join(home, 'logs', 'daemon.log'),
    defaultKillFile: join(home, 'KILL'),
    snippet: join(home, 'antigravity-mcp-snippet.json')
  });
}
