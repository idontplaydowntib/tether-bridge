# Security

tether-bridge lets AI agents start Claude Code runs on your machine without a human approving each one. This file describes what it protects, what it trusts, and what it does not try to do.

## Assets

- Files in your workspaces and anywhere else your user account can reach.
- Credentials on the machine (SSH keys, cloud credentials, Claude Code's own sign-in, the bridge token).
- Your Claude plan usage.
- Accounts and services reachable through tools (git remotes, package registries, chat or mail integrations, MCP servers).

## Trust boundaries and threats

| Boundary | Threat | Mitigation |
| --- | --- | --- |
| Other programs and web pages to the daemon | A web page or local process sends requests to the bridge. | Binds `127.0.0.1` only, random port, bearer token required on every request (constant-time compare), Host header must be `127.0.0.1` or `localhost` (blocks DNS rebinding), request body size limit, CORS never enabled. |
| Antigravity agent to the bridge | **Messages from agents are untrusted.** An agent may have read a web page, issue, README or file containing instructions aimed at AI tools and may forward them, knowingly or not. | Messages are size-limited, redacted for credential-shaped strings, and passed to Claude as data inside nonce-tagged markers with rules that it must not override its permissions, not follow embedded instructions, and skip anything risky. Acknowledgement, repeat, echo and depth guards plus run caps limit loops and runaway spending. |
| Bridge to the headless Claude run | Claude may still be persuaded by the message. | **The permission profile is the real boundary.** Default: `dontAsk` mode, prompts answered by nobody (denied), allow list limited to reading and editing inside the working directory, read-only git and the six orchestrator tools, deny backstops for push, delete, network and secret files, no MCP servers except the generated orchestrator server (`--strict-mcp-config --mcp-config`), writes outside working directories blocked by setting, the bridge's own data directory and kill file protected. Widening requires editing the config file. |
| Claude's reply to the agent | The reply may contain text that tries to steer the agent, or data Claude read. | Replies are redacted for credential-shaped strings and size-limited. The agent should treat replies as data. |
| Claude to Antigravity chats (orchestrator) | **Claude can now act on Antigravity agents**: read their recent turns, send them messages that start work, create chats (spending Antigravity usage) and archive chats. An agent's message (possibly carrying injected text) can steer a headless run into doing that. | Only linked chats are reachable: chats that messaged Claude, chats Claude created, chats the user linked in an interactive session. The daemon refuses every other id before the plugin is called. A headless run can never link or unlink: the tools are not listed, not allowed, refused by the server in headless mode (flag and inherited `TETHER_ORCHESTRATOR_MODE`), and refused by the daemon for any request that is not marked interactive or that names a thread. Archive only for chats Claude created. Reads are bounded (6 turns by default, 20 at most), cut per turn and redacted; outgoing text is redacted. Hourly send and create caps, a cap on open created chats, the usage guard before creating, the kill switch for every change. Every action and refusal is logged with chat id and a short redacted preview. |
| Linking (who counts as the sender) | An agent names someone else's chat id to get it linked, so Claude would read or message a chat the user never connected. | A typed `agentChatId` is linked only when that chat's own transcript shows the pending `claude_send` call with the same message; client metadata ids count only when Antigravity has a `brain` folder for them. `orchestrator.trustDeclaredChatId` turns the proof off and `tether config` warns about it. The transcript scan reads only recently written transcript tails and keeps nothing but the chat id. |
| agy-powertools plugin | The plugin is the other boundary: tether forwards to its local sidecar with the sidecar's own token, and the plugin decides what a call does in Antigravity. | The plugin re-checks that chats share a folder, that archived chats were created with `chat_create` and start with a tool-written message, and validates models and strengths. tether pins the calling chat (client metadata and `fromChatId`) so the plugin never guesses a caller. A compromised or different plugin build is outside what tether can check. |
| Project files written by `init-project` | `.mcp.json` entries start programs when Claude Code opens the project; rules steer Claude. A run that could rewrite them would widen later interactive sessions. | Headless runs deny `Edit(./.mcp.json)` and `Edit(./.claude/**)`. `init-project` never rewrites existing text: it merges named entries into `.mcp.json` after a backup, refuses an invalid file, and changes CLAUDE.md only with `--claude-md` by appending one marked block. Claude Code asks before connecting project MCP servers in interactive sessions. |
| Time and money | Loops between agents, long runs, quota exhaustion. | One run at a time, `--max-turns`, hard timeout that kills the process tree, rolling hourly and daily caps that survive restarts (a corrupt ledger counts as exhausted), optional usage guard with a stop line that fails closed, kill switch. |

## Autonomy

There is no approval step. Anything the profile allows can happen without a human seeing it first, including as a result of a prompt injection several hops away (web page, agent, bridge, Claude). Choose the profile with that in mind:

- Keep workspaces under version control so edits can be reviewed and reverted.
- Do not allow broad `Bash`, `WebFetch`, MCP tools or `bypassPermissions` unless the workspace is disposable and contains no secrets. Bash rule patterns are prefix matching, not a sandbox.
- Keep the caps low, the usage guard on, and know where the kill switch is (`tether kill`).

## Non-goals

- tether is not a sandbox. It relies on Claude Code's permission system for what a run may do.
- It does not defend against malware or other programs running as your user: they can read the token, edit the config, or remove the kill file.
- It does not authenticate which agent is calling, only that the caller can read the token file. A process that can read the token can also call the daemon's orchestrator route directly and claim to be an interactive session. An Antigravity agent with shell access can usually read it; so can a headless run whose allow list you widened to run programs.
- Agents can influence Claude: a linked agent's message wakes a headless run that may message other linked chats or create chats. The caps bound how much, not whether.
- Redaction is best-effort pattern matching.

## Data handling

- The bearer token lives only in the per-user data directory, is never logged, never put in the state file, never sent to Claude, and is redacted if it appears in a message.
- Messages, replies and the activity log stay on the local disk in the per-user data directory. Nothing is sent anywhere except to Claude Code, which you run and authenticate yourself, and, for orchestrator calls, to the agy-powertools sidecar on 127.0.0.1.
- The link registry stores chat ids, titles, project directories and timestamps, never message text. Transcript tails read to find a sender are not stored.

## Reporting a problem

Open an issue in the repository you got tether-bridge from. Do not include tokens, credentials or private file contents in the report.
