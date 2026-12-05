# tether-bridge

tether-bridge lets agents in **Antigravity** hand work to **Claude Code** with no human approval step. An Antigravity agent calls an MCP tool, the bridge starts a headless Claude Code run (`claude -p`), Claude does the work under a fixed permission profile, and the agent reads the reply from the thread.

It is a small local program: plain ESM JavaScript for Node 20+, no dependencies, no build step. It never listens on anything but `127.0.0.1`.

> **Autonomy means the permission profile is the real boundary.** Nobody approves individual actions. Whatever the profile allows can happen without a human seeing it first, including because of text an agent picked up from a web page. Read [Safety model](#safety-model) and [SECURITY.md](SECURITY.md) before widening anything.

## How it works

```
 Antigravity agent                                         Claude Code (headless)
 ─────────────────                                         ──────────────────────
  claude_send / claude_read / claude_status                 claude -p --output-format json
        │  (MCP over stdio)                                   --resume <thread session>
        ▼                                                     --max-turns N --permission-mode dontAsk
 ┌──────────────────────────┐   HTTP 127.0.0.1:<random>     --allowedTools … --disallowedTools …
 │ bin/antigravity-mcp.mjs  │── Bearer <token> ──┐          (prompt on stdin, message wrapped
 └──────────────────────────┘                    │           as untrusted data)
                                                 ▼                   ▲
 ┌──────────────────────────┐            ┌───────────────────────────┴───────────────────┐
 │ bin/claude-mcp.mjs       │── Bearer ─►│ tether daemon (bin/tether.mjs start)            │
 │ (optional, interactive   │            │  mailbox: threads + messages (JSONL, atomic)    │
 │  Claude session:         │            │  guards: ack / duplicate / echo / thread depth  │
 │  bridge_inbox/_reply)    │            │  caps: per hour, per day, 1 run at a time       │
 └──────────────────────────┘            │  kill file, usage guard hook                    │
                                         │  worker: one run at a time, hard timeout        │
 tether CLI ── start/stop/status/log ──► │  activity log (JSONL)                           │
            ── kill/resume (kill file) ─►└────────────────────────────────────────────────┘
```

1. The agent calls `claude_send`. The MCP server validates the arguments and forwards them to the daemon with the bearer token.
2. The daemon stores the message in a thread. Acknowledgements ("OK, thanks"), repeats, echoes of Claude's own reply and messages past the thread's depth limit are stored but never start a run.
3. When the kill switch is off, the caps allow it and the optional usage guard says usage is below your stop line, the worker starts **one** `claude -p` run in the thread's working directory. A follow-up in the same thread uses `--resume` with the thread's Claude session, so Claude keeps the context.
4. The reply (the `result` of Claude's JSON output) is stored in the thread. The agent gets it with `claude_read`, optionally waiting for the run to finish.

## Requirements

- Windows 11, macOS or Linux, Node.js 20 or newer.
- Claude Code installed and signed in. The daemon runs whatever `claude.command` resolves to (default `claude` on the daemon's PATH; on Windows both a native `claude.exe` and an npm `claude.cmd` work).
- Flags used, as listed by `claude --help` of Claude Code 2.1.335: `-p/--print`, `--output-format json`, `-r/--resume`, `--permission-mode` (choices `acceptEdits`, `auto`, `bypassPermissions`, `manual`, `dontAsk`, `plan`), `--permission-prompts` (choices `host`, `none`), `--allowedTools`, `--disallowedTools`, `--add-dir`, `--settings`, `--strict-mcp-config` ("Only use MCP servers from --mcp-config, ignoring all other MCP configurations"), `--mcp-config <configs...>` ("Load MCP servers from JSON files or strings (space-separated)"), `--model`. `--max-turns <turns>` ("Stop after this many turns (only works with --print)") is defined in that build but hidden from `--help`. The `permissions.blockWritesOutsideWorkingDirectories` setting needs Claude Code 2.1.314 or later according to its documentation. On an older CLI see [Troubleshooting](#troubleshooting).

## Quick start

```sh
git clone <this repository> tether-bridge
cd tether-bridge
npm test                      # runs the suite against a fake claude; spends no usage

node bin/tether.mjs init      # writes the default config and creates the bearer token
node bin/tether.mjs config    # prints the config path
```

Edit the config and add at least one workspace, an absolute directory Claude may work in:

```json
{
  "workspaces": ["C:\\Users\\<name>\\projects\\my-app"]
}
```

Then:

```sh
node bin/tether.mjs start                 # starts the daemon in the background
node bin/tether.mjs status
node bin/tether.mjs install-antigravity   # prints the MCP entry for Antigravity
```

Merge the printed `"tether"` entry into the `mcpServers` object of Antigravity's raw MCP config (on Windows usually `%USERPROFILE%\.gemini\antigravity\mcp_config.json`) and reload MCP servers in Antigravity. The entry has the same shape as other Antigravity MCP servers:

```json
{
  "mcpServers": {
    "tether": {
      "command": "<absolute path to node>",
      "args": ["<absolute path to tether-bridge>/bin/antigravity-mcp.mjs"],
      "env": { "NODE_USE_ENV_PROXY": "0" }
    }
  }
}
```

`tether install-antigravity --write` also saves it to `antigravity-mcp-snippet.json` in the tether data directory. tether never edits Antigravity's own files.

Optionally check the real CLI once (this **spends usage**: one short run that should answer `PONG`):

```sh
npm run e2e                                  # uses claude from PATH
TETHER_E2E_CLAUDE=<full path to claude> npm run e2e
```

Optional, so an interactive Claude Code session can read and answer the mailbox itself:

```sh
claude mcp add --scope user tether-inbox -- "<absolute path to node>" "<absolute path to tether-bridge>/bin/claude-mcp.mjs"
```

## MCP tools

### Antigravity side (`bin/antigravity-mcp.mjs`, server name `tether-bridge`)

| Tool | Arguments | What it does |
| --- | --- | --- |
| `claude_send` | `message` (required), `threadId`, `workingDir`, `agentChatId` | Queues a message. Without `threadId` it starts a new thread in `workingDir` (absolute, inside an allowed workspace) or in the default workspace. Returns `threadId`, `messageId`, `status` (`queued`, `ack` or `blocked`), a note telling the agent what to do next, and `link` (whether the sending Antigravity chat is now linked to Claude, see [Orchestrator](#orchestrator)). `agentChatId` is optional; the bridge finds the sending chat by itself. |
| `claude_read` | `threadId` (required), `waitSeconds`, `afterSeq`, `limit` | Returns the thread's recent messages, its status (`idle`, `queued`, `running`, `held`) and Claude's latest reply. `waitSeconds` waits for the pending run to finish (capped by `caps.maxReadWaitSeconds`). Reading never starts a run. |
| `claude_status` | none | Queue, running run, runs left this hour and day, holds (kill switch, caps, usage guard), allowed workspaces. |

The tool descriptions tell the calling agent that acknowledgement-only messages need no reply, that the bridge never starts a run for them, and not to loop (no re-sending, no echoing Claude's reply back). Common misspellings (`thread_id`, `working_dir`, `cwd`, `wait_seconds`, and for `agentChatId` the spellings agy-powertools accepts for chat ids, such as `chat_id`, `fromChatId` or `conversationId`) are accepted; unknown arguments are refused.

Any MCP client can call `claude_send`, not only Antigravity (for example OpenCode). A sender that is not an Antigravity chat gets a normal reply thread with `link.linked: false`; nothing else changes.

### Claude side (`bin/claude-mcp.mjs`, server name `tether-bridge-inbox`, optional)

| Tool | Arguments | What it does |
| --- | --- | --- |
| `bridge_inbox` | `limit`, `includeDone` | Lists waiting agent messages (and recent finished ones with `includeDone`). |
| `bridge_reply` | `threadId` (required), `text` (required), `messageId` | Stores your reply in the thread and takes the message out of the queue so no headless run starts for it. Refused while a headless run is answering that message. |

### Claude side, orchestrator (`bin/orchestrator-mcp.mjs`, server name `tether-orchestrator`)

Started as `orchestrator-mcp.mjs --project <absolute project dir> [--thread <id>] [--headless]`. Every call goes to the daemon with the bearer token (like the Antigravity side); the daemon checks the link rules and forwards to the agy-powertools chat service.

| Tool | Arguments | What it does |
| --- | --- | --- |
| `agy_linked_chats` | `refresh` | Linked chats of this project: id, title, status (`running`/`idle` when the plugin is reachable), link reason (`messaged-claude`, `created-by-claude`, `linked-by-user`), whether Claude may archive it, last activity. Chats that are not linked never appear, even though the plugin's `chat_list` returns them to the daemon. |
| `agy_chat_read` | `chatId` (required), `turns` | Recent turns of a linked chat: default 6, at most 20, each turn cut to `orchestrator.readTurnChars`, credential-shaped strings redacted. Never the full history. |
| `agy_chat_send` | `chatId`, `message` (required), `model`, `strength` | Sends to a linked chat through the plugin's `chat_send`; `model` and `strength` are passed through and apply to the turn the message starts. |
| `agy_chat_create` | `title`, `message`, `model`, `strength` | Creates a chat through the plugin's `chat_create`; the new chat is linked as `created-by-claude`. |
| `agy_chat_archive` | `chatId` (required) | Archives (never deletes) a chat Claude created. Every other chat is refused. |
| `agy_models` | `chatId` | The plugin's `chat_models`: models, strengths and the chat's current model. |
| `agy_link_chat` | `chatId` (required) | Interactive sessions only. Links an existing chat the user named; the plugin must confirm that it is open in Antigravity. Link reason `linked-by-user`, not archivable unless Claude created it. |
| `agy_unlink_chat` | `chatId` (required) | Interactive sessions only. Removes a link; the chat is invisible again until it messages Claude or the user links it again. |

## Orchestrator

When a project is set up (`tether init-project`), Claude in that folder, interactive or woken by an agent, knows that it orchestrates the project's Antigravity agents, and it gets the tools above.

**Linked chats.** Claude sees and controls only linked chats. A chat becomes linked when

1. it messages Claude through `claude_send` (link reason `messaged-claude`),
2. Claude creates it with `agy_chat_create` (`created-by-claude`, the only kind Claude may archive), or
3. the user names it in an interactive session and Claude calls `agy_link_chat` (`linked-by-user`).

Every other chat of the user is invisible: a call naming it gets the same `not-linked` refusal whether it exists or not, and never reaches the plugin. Links are scoped to the project directory: a link counts for its thread's working directory and for parent directories that are the project root of a session. The registry is `data/links.jsonl` (atomic rewrites, at most `orchestrator.maxLinks` entries; archived, then least recently active links are dropped first).

**How the sending chat is found.** The agent does not type its chat id. Like the agy-powertools plugin does for its own chat tools, the daemon looks for the calling chat while `claude_send` is still pending: it reads the tails of Antigravity transcripts written in the last ten minutes (`<Antigravity app data>/brain/<chat id>/.system_generated/logs/transcript_full.jsonl`, at most 24 chats, up to about 1.6 s of retries) and takes the one chat whose newest planner step holds an unanswered `claude_send` call to the tether server with the same message. Only the chat id is kept. Chat ids the MCP client puts into the call's `_meta` (`parentConversationId`, `conversationId`, `cascadeId`, `chatId`) are used first, if Antigravity has a `brain` folder for that id. An `agentChatId` the agent types is linked only when that chat's own transcript shows the pending call (unless `orchestrator.trustDeclaredChatId` is on). When nothing matches, the message is still answered and the answer says `link.linked: false` with the reason.

**Messages from Claude are relayed.** The plugin labels every message with a sending chat and refuses a chat messaging itself, and Claude is not an Antigravity chat. So Claude's messages and new chats go out through another linked chat of the project (the chat of the current thread first, then other agent chats, then user-linked chats, then chats Claude created), and tether puts a one-line header in front of the text saying that Claude wrote it and that answers go to Claude through `claude_send`. When the target is the only linked chat, the call is refused with `no-relay-chat`: answer it in the tether thread instead. The plugin adds its own header naming the relay chat, which an agent may follow instead of tether's.

**Privacy defaults.** Claude gets the messages sent to it, plus recent turns of a linked chat when it asks (default 6, at most 20, each cut and redacted). Outgoing text is redacted too. The activity log records every orchestrator action and refusal with the chat id and at most an 80-character redacted preview, never whole messages.

**Limits.** `orchestrator.maxSendsPerHour` (30), `orchestrator.maxCreatesPerHour` (4), `orchestrator.maxOpenCreatedChats` (6, per project). `agy_chat_create` runs the usage guard first and is refused at the stop line. While the kill switch is engaged, sending, creating and archiving are refused (reading still works).

**Headless versus interactive.** A headless run gets the orchestrator through a generated `--mcp-config` (`state/run-mcp-config.json`, next to `--strict-mcp-config`, so no other MCP server loads) with `--headless`, and `TETHER_ORCHESTRATOR_MODE=headless` is set on the run and on the server. In headless mode `agy_link_chat` and `agy_unlink_chat` are not listed, the server refuses them, they are not in the run's allow list, and the daemon refuses them for any request that does not say `interactive` or that names a thread. An agent's message can therefore never widen what Claude controls. The run's prompt also states the role and which chat sent the message.

**Setting up a project.**

```sh
node bin/tether.mjs init-project <project dir>             # rules file + .mcp.json entries
node bin/tether.mjs init-project <project dir> --claude-md # also append an import block to CLAUDE.md
```

`init-project` writes `.claude/rules/tether-orchestrator.md` (role, tools, linked-only rule, privacy, usage and no-subagent rules) and merges `tether-orchestrator` and `tether-inbox` into `<project>/.mcp.json`, keeping every other entry; the previous `.mcp.json` is copied to `backups/` in the tether data directory first. It refuses to replace a rules file it did not write and to rewrite an `.mcp.json` that is not valid JSON. Running it again changes nothing. CLAUDE.md is untouched unless you pass `--claude-md`, which appends one marked block importing the rules file (existing text kept byte for byte, backup first). The `.mcp.json` entries hold absolute paths of your machine: keep the file out of version control if the project is shared. Claude Code asks you to approve project MCP servers the first time a session uses them.

Claude Code's documentation says rules files without `paths:` frontmatter load at session start, in interactive sessions and in `claude -p` without `--bare`. In the one real headless run made while building this (Claude Code 2.1.335, temporary workspace), the run did **not** show the rules file's content, while the generated MCP server and the prompt's role line did reach it. Check a project with `/memory` or by asking Claude for its project rules; if they are missing, use `--claude-md`. Headless runs do not depend on the rules file: their prompt carries the role.

## CLI

`node bin/tether.mjs <command>` (or `tether <command>` after `npm link`).

| Command | What it does | Exit codes |
| --- | --- | --- |
| `start [--foreground]` | Starts the daemon detached (or in this terminal). Writes the default config on first run. Refuses an invalid config. | 0 ok, 1 failed, 2 invalid config |
| `stop` | Stops the daemon. A running run is terminated and its message marked `interrupted`. | 0, 1 |
| `status [--json]` | Running run, queue, holds, runs left, usage guard, workspaces. | 0 running, 3 not running |
| `log [-n N] [--json]` | Last N activity log entries (default 30). | 0 |
| `kill` | Engages the kill switch (creates the kill file). Works with or without the daemon. | 0 |
| `resume` | Releases the kill switch. Queued messages then start as caps allow. | 0, 1 |
| `install-antigravity [--write]` | Prints the Antigravity MCP entry and the optional `claude mcp add` line. | 0 |
| `init-project <dir> [--claude-md] [--json]` | Sets up a project for the orchestrator, see [Orchestrator](#orchestrator). Never run it on a folder you do not want changed. | 0 ok, 1 refused (nothing changed at the refused step), 2 usage |
| `init` | Writes the default config and the token if missing. | 0 |
| `config [--json]` | Config path, validation errors and warnings, effective settings. | 0 valid, 2 invalid |

## Data locations

Everything lives in one per-user directory outside the repository: `%APPDATA%\tether-bridge` on Windows, `~/Library/Application Support/tether-bridge` on macOS, `$XDG_CONFIG_HOME/tether-bridge` (or `~/.config/tether-bridge`) elsewhere. Set `TETHER_HOME` to use another directory; the MCP servers must then get the same `TETHER_HOME` (`install-antigravity` adds it to the entry).

| File | Content |
| --- | --- |
| `config.json` | Your settings (see below). |
| `token` | Bearer token, generated on first start, file mode 0600 where supported. Never logged, never in the state file. |
| `state/daemon.json` | pid and port of the running daemon (no token). |
| `state/runs.json` | Start times of recent runs, so a restart does not reset the caps. |
| `state/run-settings.json` | Settings file passed to Claude with `--settings`. |
| `state/run-mcp-config.json` | MCP config passed to the current headless run with `--mcp-config` (the orchestrator server only). |
| `data/mailbox.jsonl` | Threads and messages. |
| `data/links.jsonl` | Linked Antigravity chats (id, origin, project directories, title, last activity). |
| `backups/` | Copies of a project's `.mcp.json` or `CLAUDE.md` made by `init-project` before it changed them. |
| `logs/activity.jsonl` | Activity log, rotated by size. `logs/daemon.log` holds the daemon's console output. |
| `KILL` | The default kill file. Present means engaged. |

## Config reference

`config.json` is validated on `start`, `config` and by the MCP server. Unknown keys are errors (typos do not silently fall back to defaults); keys that start with `_` are comments. Objects merge with the defaults key by key; a list you set replaces the default list. Arguments that reach the Claude command line may not contain `"` or `%` (they must survive the `cmd.exe` shim of an npm install on Windows).

| Key | Default | Meaning |
| --- | --- | --- |
| `workspaces` | `[]` | Absolute directories Claude may work in. A message's `workingDir` must be one of them or inside one. With none configured, `claude_send` is refused. |
| `defaultWorkspace` | `null` | Directory used when a new thread gives no `workingDir`; `null` means the first workspace. |
| `claude.command` | `"claude"` | Executable name on the daemon's PATH, or an absolute path. |
| `claude.model` | `null` | Passed as `--model` when set (for example `"sonnet"`). |
| `claude.maxTurns` | `20` | `--max-turns` for every run (1 to 500). |
| `claude.timeoutSeconds` | `900` | Hard wall-clock limit per run; the process tree is killed when it passes. |
| `claude.permissionMode` | `"dontAsk"` | `--permission-mode`. `dontAsk` denies every tool call that would otherwise prompt, so only pre-approved calls run. |
| `claude.permissionPrompts` | `"none"` | `--permission-prompts`; `none` means nobody answers prompts and they are denied. `null` omits the flag (older CLIs). |
| `claude.strictMcpConfig` | `true` | Passes `--strict-mcp-config`, so headless runs load none of your MCP servers; with the orchestrator on, they load only the generated `tether-orchestrator` server. |
| `claude.blockWritesOutsideWorkingDirectories` | `true` | Passes `--settings` with `permissions.blockWritesOutsideWorkingDirectories: true`: Write, Edit and NotebookEdit refuse paths outside the working directories in every mode. |
| `claude.allowedTools` | see below | `--allowedTools` rules. |
| `claude.disallowedTools` | see below | `--disallowedTools` rules. |
| `claude.addDirs` | `[]` | Extra absolute directories passed with `--add-dir`; each also gets an `Edit(//<dir>/**)` allow rule. |
| `caps.maxRunsPerHour` | `6` | Runs started in the last 60 minutes. `0` stops all runs. |
| `caps.maxRunsPerDay` | `30` | Runs started in the last 24 hours. |
| `caps.maxConcurrentRuns` | `1` | Must be 1: runs are strictly sequential. |
| `caps.maxThreadDepth` | `12` | Runs per thread; later messages in that thread are stored as `blocked`. |
| `caps.maxPendingPerThread` | `2` | Waiting messages per thread before `claude_send` answers `thread-busy`. |
| `caps.maxQueue` | `10` | Waiting messages overall before `claude_send` answers `queue-full`. |
| `caps.maxMessageChars` | `16000` | Longest accepted agent message. |
| `caps.maxReplyChars` | `32000` | Longer replies are cut and marked as truncated. |
| `caps.maxThreads` | `200` | Stored threads; the least recently used idle thread is dropped to make room. |
| `caps.maxMessagesPerThread` | `100` | Stored messages per thread; then the agent must start a new thread. |
| `caps.maxReadWaitSeconds` | `120` | Upper bound for `claude_read`'s `waitSeconds`. |
| `orchestrator.enabled` | `true` | Orchestrator tools, chat linking, and the generated MCP config for headless runs. `false` restores the old behavior (no MCP servers in runs). |
| `orchestrator.powertoolsDataDir` | `null` | agy-powertools data directory holding `runtime/*.json`; `null` means the plugin's own order (`AGY_POWERTOOLS_DATA_DIR`, `PLUGIN_DATA`, then `~/.gemini/antigravity/plugin_data/agy-powertools`). |
| `orchestrator.antigravityAppDataDir` | `null` | Antigravity data directory with `brain/`; `null` means `ANTIGRAVITY_APP_DATA_DIR` or `~/.gemini/antigravity`. |
| `orchestrator.antigravityServerName` | `"tether"` | The key of the tether entry in Antigravity's MCP config, used to recognize `claude_send` calls in transcripts. |
| `orchestrator.detectCaller` | `true` | Look for the sending chat in transcripts. `false` links only through client metadata (or a trusted declared id). |
| `orchestrator.trustDeclaredChatId` | `false` | Link an `agentChatId` without transcript proof. Lets any agent link any chat id; `tether config` warns. |
| `orchestrator.readTurnsDefault` | `6` | Turns `agy_chat_read` returns without `turns` (at most 20). |
| `orchestrator.readTurnChars` | `2000` | Longest turn returned by `agy_chat_read`. |
| `orchestrator.maxSendsPerHour` | `30` | `agy_chat_send` calls per hour (in memory; a daemon restart resets it). |
| `orchestrator.maxCreatesPerHour` | `4` | `agy_chat_create` calls per hour (in memory). |
| `orchestrator.maxOpenCreatedChats` | `6` | Open (not archived) chats Claude created, per project. |
| `orchestrator.maxLinks` | `200` | Stored links. |
| `killFile` | `null` | Absolute path of the kill file; `null` means `KILL` in the tether data directory. |
| `contextGuard.enabled` | `true` | Roll a thread over to a fresh session before its context fills. See [Context guard](#context-guard). |
| `contextGuard.rolloverPercent` | `60` | Context fill (percent of the model's window) at which a thread rolls over. |
| `contextGuard.handoffMaxChars` | `6000` | Longest handoff summary that is stored and passed on. |
| `usageGuard.command` | `null` | Usage guard executable (off when `null`). See [Usage guard](#usage-guard-95-stop-line). |
| `usageGuard.args` | `[]` | Its arguments. |
| `usageGuard.timeoutSeconds` | `30` | The guard is killed after this and counts as unknown. |
| `usageGuard.stopLinePercent` | `95` | Passed to the guard as `TETHER_STOP_LINE_PERCENT`. |
| `usageGuard.failClosed` | `true` | Unknown results (other exit codes, crash, timeout) hold the queue. |
| `usageGuard.recheckSeconds` | `60` | How long a held queue waits before asking the guard again. |
| `log.maxBytes` | `5242880` | Activity log size that triggers rotation. |
| `log.keepFiles` | `2` | Rotated log files kept. |

### Default permission profile

Allowed (`--allowedTools`):

```
Read(./**)  Edit(./**)  Bash(git status)  Bash(git status --short)  Bash(git diff)  Bash(git diff --stat)  Bash(git log --oneline -n 20)
```

The git rules are exact commands on purpose. A trailing `*` would also admit flags such as `--output=<path>` (writes any file), `--no-index` (reads any file) and `-c`, and a written `.git/config` can name a command that git then runs.

`Edit(./**)` covers Write and NotebookEdit too and is anchored at the run's working directory. Reads inside the working directory need no approval anyway; reads outside it would prompt and are therefore denied. With the orchestrator on, the six headless orchestrator tools (`mcp__tether-orchestrator__agy_linked_chats`, `..._agy_chat_read`, `..._agy_chat_send`, `..._agy_chat_create`, `..._agy_chat_archive`, `..._agy_models`) are added at run time; `agy_link_chat` and `agy_unlink_chat` never are.

Denied (`--disallowedTools`, a backstop for when you widen the allow list or the mode):

```
Bash(git push*)  Bash(git remote*)  Bash(gh *)  Bash(npm publish*)
Bash(rm *)  Bash(rmdir *)  Bash(del *)  Bash(rd *)  Bash(Remove-Item*)
Bash(curl*)  Bash(wget*)  Bash(Invoke-WebRequest*)  Bash(Invoke-RestMethod*)  Bash(ssh *)  Bash(scp *)
WebFetch  WebSearch
Read(**/.env)  Read(**/.env.*)  Read(~/.ssh/**)  Read(~/.aws/**)  Read(~/.claude/.credentials.json)
Edit(./.mcp.json)  Edit(./.claude/**)
```

The last two keep a run from rewriting the project's MCP servers or rules, which later interactive sessions would load.

**Always-on denies.** Your config lists replace the defaults, so protection that must not depend on them is added in code to every run: `Edit` of `./.mcp.json`, `./.claude/**`, `./CLAUDE.md`, `./CLAUDE.local.md`, `./AGENTS.md` and `./.git/**`; git with `--output`, `--no-index`, `config`, or `-c`; and `Edit` of the folder that holds tether-bridge's own code, in case a workspace contains it (a run could otherwise rewrite the scripts that the next run, an interactive session and Antigravity start).

At run time tether also denies `Edit` and `Read` of its own data directory (token, config, mailbox) and `Edit` of the kill file, so a run cannot widen its own permissions or release the kill switch.

Net effect of the defaults: Claude can read and edit files in the thread's working directory, run read-only git commands, and act on linked Antigravity chats through the orchestrator tools. It cannot push, delete with shell commands, fetch or post to the network, load your MCP servers, link more chats, or write outside the working directories. To give it more (for example `"Bash(npm test *)"`), edit `claude.allowedTools`; that is the only way to widen it. `tether config` warns about `bypassPermissions` and a bare `Bash` rule.

Rule syntax is Claude Code's own (`Tool`, `Tool(specifier)`, `//` for absolute paths, on Windows `//c/...`); see the Claude Code permissions documentation.

## Safety model

| Layer | What it does |
| --- | --- |
| Loopback only | The daemon binds `127.0.0.1` on a random port and accepts only `127.0.0.1`/`localhost` Host headers, which also blocks DNS-rebinding from a browser. |
| Bearer token | Every request needs the token from the per-user `token` file (compared in constant time). Missing or wrong tokens get HTTP 401 and are logged without the token. |
| Untrusted wrapping | The agent's message reaches Claude on stdin between markers with a random nonce, after rules that say the block is data from another AI agent, may quote hostile web content, must not override the permission profile, and that the run is headless with nobody to ask: finish the safe part and end with a `Held back:` list. |
| Permission profile | The real boundary. `dontAsk` plus a narrow allow list, deny backstops, no MCP servers except the generated orchestrator, writes confined to the working directories. |
| Linked chats only | Orchestrator calls for chats that are not linked to the project are refused in the daemon before the plugin is called. Only interactive sessions can link more chats. Claude may archive only chats it created. |
| One run at a time | `maxConcurrentRuns` is fixed at 1. Each run has `--max-turns` and a hard timeout that kills the process tree. |
| Caps | Rolling per-hour and per-day run caps, persisted across restarts; a corrupt ledger counts as "cap reached". Queue, per-thread, size and storage limits on everything. |
| Loop control | Acknowledgement-only messages are stored and never run. Repeats of one of the last three agent messages, echoes of one of Claude's last two replies, and messages past the thread depth are stored as `blocked`. A message whose run failed may be re-sent. |
| Kill switch | While the kill file exists no message is accepted, no run starts, and a running run is terminated within about a second. Works even when the daemon is unreachable, because the CLI only creates a file. |
| Usage guard | Optional hook that holds the queue when plan usage is at or above your stop line. Fails closed by default. |
| Redaction | Credential-shaped strings (API keys, GitHub and Slack tokens, private keys, bearer headers, `password=` style assignments, the bridge token) are replaced in stored messages, prompts, replies and logs. |
| Activity log | Every message in and out, every run start and end with exit code, duration and caps left, holds, kill switch changes, auth rejections. |

### Honest limits

- The permission profile is enforced by Claude Code, not by tether. Bash rule patterns are prefix matching, not a sandbox. If you allow broad shell commands, a prompt-injected message can use them.
- Inside the allow list, an injected or careless message can still do damage: with the defaults that means editing or overwriting files in the workspace. Use workspaces under version control.
- Acknowledgement and loop detection are heuristics: a phrase list and exact (normalized) text matches. Paraphrased loops are only stopped by the thread depth and the hourly and daily caps. An agent can open new threads; the global caps still apply.
- Redaction is pattern matching. Unusual secret formats pass through.
- A terminated run (timeout, kill switch, `tether stop`) may leave partial changes. It is not re-run automatically after a daemon restart; its message is marked `interrupted`.
- Threads are tied to the directory they started in, because Claude Code stores sessions per project directory. If Claude Code has cleaned up a thread's session, tether retries once in a fresh session and tells the agent the earlier context is gone.
- Any process running as your user can read the token file and use the bridge, or edit the config. tether does not defend against local malware.
- MCP clients have their own tool-call timeouts that tether cannot see; prefer moderate `waitSeconds` values and call `claude_read` again.
- Finding the sending chat relies on the transcript layout that agy-powertools 2.23.1 parses (and its test fixtures show). It was tested here against fixtures in that layout, not against a live Antigravity transcript. If Antigravity changes the layout, chats stop being linked automatically (messages are still answered).
- Claude's messages to agents are labeled by the plugin as coming from the relay chat. An agent may answer the relay chat with `chat_send` instead of answering Claude through `claude_send`.
- The orchestrator's hourly send and create counters live in memory and restart with the daemon.
- The orchestrator transport and the daemon-side checks were tested against a fake agy-powertools sidecar, not the real plugin. Whether a real Antigravity window accepts every call (for example archive rights, model names) is decided by the plugin.
- The test suite uses a fake `claude`. Real-CLI behavior was checked against `claude --help` (2.1.335) and Claude Code's documentation; run `npm run e2e` once on your machine. Development and testing happened on Windows 11 with a current Node release; the macOS/Linux process-group code paths and Node 20 itself were not exercised there.

## Usage guard (95% stop line)

tether cannot read your plan usage, and it does not call any undocumented usage API. Instead you plug in a command that answers one question: is usage below the stop line?

Contract:

| Exit code | Meaning | Effect |
| --- | --- | --- |
| `0` | below the stop line | the run starts |
| `1` | at or above the stop line | the queue is held (`usage-stop-line`) and re-checked after `recheckSeconds` |
| anything else, crash, timeout | unknown | held (`usage-unknown`) while `failClosed` is `true` |

The command runs without a shell before every run, with `TETHER_STOP_LINE_PERCENT` (from `stopLinePercent`, default 95) in its environment. Its first output line is logged as the detail. For a `.cmd`/`.bat` guard on Windows, the same quoting rules as for `claude.command` apply.

`examples/usage-guard-example.mjs` is a working guard that reads a number you maintain, `{"usedPercent": 72, "updatedAt": "<ISO time>"}`, and treats missing or stale data (older than 30 minutes by default) as unknown:

```json
{
  "usageGuard": {
    "command": "node",
    "args": ["<absolute path to tether-bridge>/examples/usage-guard-example.mjs", "<absolute path to usage.json>"],
    "stopLinePercent": 95
  }
}
```

Where the number comes from is up to you: a script you trust, or updating the file by hand after checking your usage in Claude Code. Claude Code has a `/usage` command; whether its output can be read reliably from a script was not verified for this project.

## Context guard

Every run reports its token usage. Measured on Claude Code 2.1.335, the fill is `usage.input_tokens + cache_creation_input_tokens + cache_read_input_tokens` against `modelUsage.<model>.contextWindow`. When a thread passes `contextGuard.rolloverPercent`, the bridge asks that same session for a short handoff summary (one extra resumed run). The thread's next message starts a fresh session, and the handoff is placed in its prompt once. The agent sees one continuous thread.

For a run with several turns the usage totals add up every turn, so the fill can be overstated. That makes a rollover come early, never late. A failed handoff run is logged as `context-rollover-failed` and the thread keeps its current session. This does not send `/compact`: whether `/compact` works inside a headless run has not been verified.

## How headless runs spend plan usage

- Every run is a normal Claude Code session started with `claude -p`, authenticated the same way as your interactive Claude Code. On a subscription plan it counts against the same limits as your own use. If `ANTHROPIC_API_KEY` is set in the daemon's environment, Claude Code may bill that key instead; check your Claude Code authentication.
- A follow-up in a thread resumes the thread's session, so Claude re-reads the earlier conversation. Long threads cost more per message than short ones; `caps.maxThreadDepth` bounds that.
- One message can mean many model turns. `claude.maxTurns` (default 20) and `claude.timeoutSeconds` bound a single run; `caps.maxRunsPerHour` and `caps.maxRunsPerDay` bound how many runs happen.
- Acknowledgements, duplicates, echoes, held and refused messages cost nothing: no run starts.
- The activity log records `numTurns`, `durationMs` and the `total_cost_usd` value that Claude Code reports for each run (as reported; what it means for your bill depends on your authentication).

## Testing

```sh
npm test       # node:test, no real Claude usage
npm run e2e    # one real run, spends usage
```

The suite puts a fake `claude` first on PATH (a `.cmd` shim on Windows, a shell script elsewhere) that records its arguments, working directory and stdin, and answers like `claude -p --output-format json`. It covers config validation, caps, acknowledgement and loop detection, the kill file, mailbox persistence, MCP schemas and argument validation, the worker (flags, resume, failures, timeout, redaction, usage guard), auth rejection, loopback binding, the CLI, the orchestrator (link registry, caller detection on transcript fixtures, every tool and refusal against a fake plugin, the real transport against a fake sidecar over HTTP, headless versus interactive mode, the generated MCP config), `init-project`, and an anonymity check that searches the repository for this machine's account name, host name, git identity and the real token (read at test time, never stored). Antigravity and agy-powertools data directories are temporary folders in every test.

## Troubleshooting

- **`claude_send` answers `no-workspace`**: add an absolute directory to `workspaces` and restart (`tether stop`, `tether start`).
- **Replies say the executable was not found**: the daemon inherits the PATH of the terminal that ran `tether start`. Set `claude.command` to an absolute path.
- **Runs fail right away with an unknown-option error**: your Claude Code is older than the flags above. Set `claude.permissionPrompts` to `null`, and if needed `claude.blockWritesOutsideWorkingDirectories` to `false` (then rely on the `Edit(./**)` allow rule), or update Claude Code.
- **Everything is held**: `tether status` shows why (kill switch, hourly or daily cap, usage guard).
- **Antigravity shows `bridge-not-running`**: run `tether start`. After the token changes, restart the MCP server in Antigravity.

## License

MIT, see [LICENSE](LICENSE).
