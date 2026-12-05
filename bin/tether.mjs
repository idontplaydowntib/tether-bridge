#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatActivity, readActivity } from '../lib/activity-log.mjs';
import { atomicWriteFile, atomicWriteJson } from '../lib/atomic-fs.mjs';
import { callDaemon } from '../lib/client.mjs';
import { DEFAULT_CONFIG, loadConfig, writeDefaultConfig } from '../lib/config.mjs';
import { readDaemonState, startDaemon } from '../lib/daemon.mjs';
import { initProject } from '../lib/init-project.mjs';
import { isMainModule } from '../lib/mcp-stdio.mjs';
import { pathsFor, tetherHome } from '../lib/paths.mjs';
import { ensureToken } from '../lib/token.mjs';
import { VERSION, isPidAlive } from '../lib/util.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const HELP = `tether ${VERSION} - bridge from Antigravity agents to headless Claude Code runs

Usage: tether <command> [options]

  start [--foreground]          Start the bridge daemon (127.0.0.1, random port). Writes a default config on first run.
  stop                          Stop the daemon; a running Claude run is terminated.
  status [--json]               Queue, running run, caps left, kill switch, usage guard. Exit code 3 when not running.
  log [-n N] [--json]           Show the last N activity log entries (default 30).
  kill                          Engage the kill switch: no runs start, a running run is terminated.
  resume                        Release the kill switch.
  install-antigravity [--write] Print the MCP config entry for Antigravity (--write also saves it to a snippet file).
  init-project <dir> [--claude-md] [--json]
                                Orient Claude in a project: add .claude/rules/tether-orchestrator.md and merge the
                                tether-orchestrator and tether-inbox servers into <dir>/.mcp.json. CLAUDE.md is untouched
                                unless --claude-md, which appends one marked import block (existing text kept).
  init                          Write the default config and the token if they do not exist yet.
  config [--json]               Show the config path, validation result and effective settings.
  help                          Show this help.

Data directory: ${'$'}TETHER_HOME, or the per-user config directory (on Windows %APPDATA%\\tether-bridge).`;

function parseFlags(args) {
  const flags = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-n' || a === '--lines') flags.n = args[++i];
    else if (a.startsWith('--')) flags[a.slice(2)] = true;
    else flags._.push(a);
  }
  return flags;
}

function fileTail(file, lines) {
  try { return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-lines).join('\n'); } catch { return '(no daemon log)'; }
}

function killFileFor(loaded, paths) {
  return (loaded.ok && loaded.config.killFile) || paths.defaultKillFile;
}

export async function main(argv, { env = process.env, out = s => console.log(s), err = s => console.error(s) } = {}) {
  const [command = 'help', ...rest] = argv;
  const flags = parseFlags(rest);
  const home = tetherHome(env);
  const paths = pathsFor(home);

  async function running() {
    const state = readDaemonState(paths);
    if (!state || !isPidAlive(state.pid)) return null;
    const health = await callDaemon('GET', '/health', undefined, { home, timeoutMs: 3000 });
    return health.ok ? state : null;
  }

  switch (command) {
    case 'start': {
      mkdirSync(home, { recursive: true });
      if (writeDefaultConfig(paths.config)) out(`Wrote the default config to ${paths.config}`);
      const loaded = loadConfig(paths.config);
      if (!loaded.ok) {
        err(`The config ${paths.config} is invalid:`);
        for (const e of loaded.errors) err(`  - ${e}`);
        return 2;
      }
      for (const w of loaded.warnings) err(`warning: ${w}`);
      const active = await running();
      if (active) { out(`tether is already running on 127.0.0.1:${active.port} (pid ${active.pid}).`); return 0; }

      if (flags.foreground) {
        let daemon;
        const shutdown = async () => { try { await daemon?.close(); } finally { process.exit(0); } };
        try {
          daemon = await startDaemon({ home, env, onStopRequested: shutdown });
        } catch (error) {
          err(`tether could not start: ${error.message}`);
          return error.code === 'invalid-config' ? 2 : 1;
        }
        for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, shutdown);
        out(`tether ${VERSION} listening on 127.0.0.1:${daemon.port} (pid ${process.pid})`);
        return undefined;
      }

      mkdirSync(dirname(paths.daemonLog), { recursive: true });
      const fd = openSync(paths.daemonLog, 'a');
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'start', '--foreground'], {
        cwd: home,
        detached: true,
        stdio: ['ignore', fd, fd],
        windowsHide: true,
        env: { ...env, TETHER_HOME: home }
      });
      closeSync(fd);
      let exited = false;
      child.once('exit', () => { exited = true; });
      child.unref();
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && !exited) {
        await sleep(150);
        const state = readDaemonState(paths);
        if (state?.pid === child.pid && (await callDaemon('GET', '/health', undefined, { home, timeoutMs: 2000 })).ok) {
          out(`tether started on 127.0.0.1:${state.port} (pid ${state.pid}).`);
          if (existsSync(killFileFor(loaded, paths))) out('Note: the kill switch is engaged; no runs start until `tether resume`.');
          return 0;
        }
      }
      err('tether did not start. Last lines of the daemon log:');
      err(fileTail(paths.daemonLog, 15));
      return 1;
    }

    case 'stop': {
      const state = readDaemonState(paths);
      if (!state) { out('tether is not running.'); return 0; }
      if (!isPidAlive(state.pid)) {
        try { unlinkSync(paths.daemonState); } catch {}
        out('tether is not running (removed a stale state file).');
        return 0;
      }
      const res = await callDaemon('POST', '/stop', {}, { home, timeoutMs: 5000 });
      if (!res.ok) { err(`Could not stop tether: ${res.error}`); return 1; }
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && isPidAlive(state.pid)) await sleep(100);
      if (isPidAlive(state.pid)) { err(`tether did not exit within 15 s (pid ${state.pid}).`); return 1; }
      out('tether stopped.');
      return 0;
    }

    case 'status': {
      const loaded = loadConfig(paths.config);
      const res = readDaemonState(paths) ? await callDaemon('GET', '/status', undefined, { home, timeoutMs: 5000 }) : null;
      if (!res?.ok) {
        if (flags.json) out(JSON.stringify({ ok: false, running: false, killSwitch: existsSync(killFileFor(loaded, paths)), config: paths.config }, null, 2));
        else {
          out('tether is not running.');
          out(`kill switch: ${existsSync(killFileFor(loaded, paths)) ? 'ENGAGED' : 'off'}`);
          out(`config: ${paths.config}${loaded.ok ? '' : ' (invalid: run `tether config`)'}`);
        }
        return 3;
      }
      if (flags.json) { out(JSON.stringify(res, null, 2)); return 0; }
      const c = res.caps;
      out(`tether ${res.version} running on 127.0.0.1:${readDaemonState(paths)?.port} (pid ${res.pid}, up ${res.uptimeSeconds}s)`);
      out(`kill switch: ${res.killSwitch.engaged ? `ENGAGED (${res.killSwitch.file})` : 'off'}`);
      out(`running:     ${res.running ? `thread ${res.running.threadId} message ${res.running.messageId} run ${res.running.runId} for ${res.running.elapsedSeconds}s` : 'nothing'}`);
      out(`queue:       ${res.queue.length}/${res.queue.max} waiting${res.queue.held ? ` (held: ${res.queue.held.reason}${res.queue.held.retryAt ? `, re-check ${res.queue.held.retryAt}` : ''})` : ''}`);
      out(`runs left:   ${c.perHour.left}/${c.perHour.max} this hour, ${c.perDay.left}/${c.perDay.max} in the last 24 h (max concurrent ${c.maxConcurrentRuns}, thread depth ${c.maxThreadDepth})`);
      out(`usage guard: ${res.usageGuard.enabled ? `on, stop line ${res.usageGuard.stopLinePercent}%${res.usageGuard.last ? `, last check ${res.usageGuard.last.reason} at ${res.usageGuard.last.at}` : ''}` : 'off'}`);
      out(`workspaces:  ${res.workspaces.length ? res.workspaces.join(', ') : 'none configured'}`);
      out(`threads:     ${res.threads}`);
      return 0;
    }

    case 'log': {
      const loaded = loadConfig(paths.config);
      const n = Number.parseInt(flags.n ?? '30', 10);
      if (!Number.isInteger(n) || n < 1 || n > 10_000) { err('-n must be a number from 1 to 10000.'); return 2; }
      const entries = readActivity(paths.activityLog, { limit: n, keepFiles: (loaded.ok ? loaded.config : DEFAULT_CONFIG).log.keepFiles });
      if (!entries.length) { out(`No activity yet (${paths.activityLog}).`); return 0; }
      for (const entry of entries) out(flags.json ? JSON.stringify(entry) : formatActivity(entry));
      return 0;
    }

    case 'kill': {
      const loaded = loadConfig(paths.config);
      const killFile = killFileFor(loaded, paths);
      if (!loaded.ok) err('warning: the config is invalid; using the default kill file location.');
      if (!existsSync(killFile)) atomicWriteFile(killFile, JSON.stringify({ engagedAt: new Date().toISOString(), by: 'cli' }) + '\n');
      let terminated = false;
      if (await running()) {
        const res = await callDaemon('POST', '/kill', { by: 'cli' }, { home, timeoutMs: 5000 });
        terminated = res.ok && res.terminatedRun;
      }
      out(`Kill switch ENGAGED (${killFile}). No runs start${terminated ? '; the running run was terminated' : ''}. Undo with \`tether resume\`.`);
      return 0;
    }

    case 'resume': {
      const loaded = loadConfig(paths.config);
      const killFile = killFileFor(loaded, paths);
      try { unlinkSync(killFile); } catch (error) { if (error?.code !== 'ENOENT') { err(`Could not remove ${killFile}: ${error.message}`); return 1; } }
      if (await running()) await callDaemon('POST', '/resume', {}, { home, timeoutMs: 5000 });
      out('Kill switch released. Queued messages start as caps allow.');
      return 0;
    }

    case 'install-antigravity': {
      const entry = {
        command: process.execPath,
        args: [join(ROOT, 'bin', 'antigravity-mcp.mjs')],
        env: { NODE_USE_ENV_PROXY: '0', ...(env.TETHER_HOME ? { TETHER_HOME: home } : {}) }
      };
      const snippet = { mcpServers: { tether: entry } };
      out(JSON.stringify(snippet, null, 2));
      out('');
      out('Merge the "tether" entry into the "mcpServers" object of Antigravity\'s raw MCP config');
      out('(on Windows usually %USERPROFILE%\\.gemini\\antigravity\\mcp_config.json), then reload MCP servers in Antigravity.');
      out('tether never edits that file itself.');
      if (flags.write) {
        atomicWriteJson(paths.snippet, snippet);
        out(`Saved the snippet to ${paths.snippet}`);
      }
      out('');
      out('Optional, for an interactive Claude Code session to read and answer the mailbox:');
      out(`  claude mcp add --scope user tether-inbox -- "${process.execPath}" "${join(ROOT, 'bin', 'claude-mcp.mjs')}"`);
      out('');
      out('To make Claude the orchestrator of a project\'s agents in interactive sessions too: tether init-project <project dir>');
      return 0;
    }

    case 'init-project': {
      const target = flags._[0];
      if (!target) { err('Usage: tether init-project <project directory>'); return 2; }
      const res = initProject(resolve(target), { home, backupsDir: paths.backups, tetherHomeOverride: env.TETHER_HOME ? home : null, claudeMd: Boolean(flags['claude-md']) });
      if (flags.json) out(JSON.stringify(res, null, 2));
      for (const a of res.actions || []) if (!flags.json) out(`${a.action.padEnd(9)} ${a.file}${a.servers ? ` (${a.servers.join(', ')})` : ''}${a.backup ? `; previous file copied to ${a.backup}` : ''}`);
      if (!res.ok) { err(`init-project: ${res.error}`); return 1; }
      if (!flags.json) {
        out('');
        if (!flags['claude-md']) out('CLAUDE.md was not touched. Claude Code documents that it loads .claude/rules/*.md at session start.');
        out('Check in the project with /memory, or ask Claude for its project rules. If the rules are missing, run again with');
        out('--claude-md: it appends one marked block importing the rules file to CLAUDE.md (existing text is kept, backup first).');
        out('.mcp.json now holds absolute paths of this machine (node and tether-bridge): keep it out of version control');
        out('if the project is shared. Claude Code asks you to approve project MCP servers the first time a session uses them.');
      }
      return 0;
    }

    case 'init': {
      mkdirSync(home, { recursive: true });
      out(writeDefaultConfig(paths.config) ? `Wrote the default config to ${paths.config}` : `Config already exists: ${paths.config}`);
      const { created } = ensureToken(paths.token);
      out(created ? `Created a new bearer token in ${paths.token}` : `Token already exists: ${paths.token}`);
      return 0;
    }

    case 'config': {
      const loaded = loadConfig(paths.config);
      out(`config: ${paths.config}${loaded.exists ? '' : ' (not written yet; defaults shown)'}`);
      if (!loaded.ok) {
        out('INVALID:');
        for (const e of loaded.errors) out(`  - ${e}`);
        return 2;
      }
      for (const w of loaded.warnings) out(`warning: ${w}`);
      if (flags.json) out(JSON.stringify(loaded.config, null, 2));
      else out('valid. Use --json to print the effective settings.');
      return 0;
    }

    case 'help':
    case '--help':
    case '-h':
      out(HELP);
      return 0;

    case '--version':
    case 'version':
      out(VERSION);
      return 0;

    default:
      err(`Unknown command: ${command}\n`);
      err(HELP);
      return 2;
  }
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).then(code => {
    if (code !== undefined) process.exitCode = code;
  }, error => {
    console.error(error?.stack || String(error));
    process.exitCode = 1;
  });
}
