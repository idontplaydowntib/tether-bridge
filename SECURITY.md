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
| Bridge to the headless Claude run | Claude may still be persuaded by the message. | **The permission profile is the real boundary.** Default: `dontAsk` mode, prompts answered by nobody (denied), allow list limited to reading and editing inside the working directory and read-only git, deny backstops for push, delete, network and secret files, no MCP servers (`--strict-mcp-config`), writes outside working directories blocked by setting, the bridge's own data directory and kill file protected. Widening requires editing the config file. |
| Claude's reply to the agent | The reply may contain text that tries to steer the agent, or data Claude read. | Replies are redacted for credential-shaped strings and size-limited. The agent should treat replies as data. |
| Time and money | Loops between agents, long runs, quota exhaustion. | One run at a time, `--max-turns`, hard timeout that kills the process tree, rolling hourly and daily caps that survive restarts (a corrupt ledger counts as exhausted), optional usage guard with a stop line that fails closed, kill switch. |

## Autonomy

There is no approval step. Anything the profile allows can happen without a human seeing it first, including as a result of a prompt injection several hops away (web page, agent, bridge, Claude). Choose the profile with that in mind:

- Keep workspaces under version control so edits can be reviewed and reverted.
- Do not allow broad `Bash`, `WebFetch`, MCP tools or `bypassPermissions` unless the workspace is disposable and contains no secrets. Bash rule patterns are prefix matching, not a sandbox.
- Keep the caps low, the usage guard on, and know where the kill switch is (`tether kill`).

## Non-goals

- tether is not a sandbox. It relies on Claude Code's permission system for what a run may do.
- It does not defend against malware or other programs running as your user: they can read the token, edit the config, or remove the kill file.
- It does not authenticate which agent is calling, only that the caller can read the token file.
- Redaction is best-effort pattern matching.

## Data handling

- The bearer token lives only in the per-user data directory, is never logged, never put in the state file, never sent to Claude, and is redacted if it appears in a message.
- Messages, replies and the activity log stay on the local disk in the per-user data directory. Nothing is sent anywhere except to Claude Code, which you run and authenticate yourself.

## Reporting a problem

Open an issue in the repository you got tether-bridge from. Do not include tokens, credentials or private file contents in the report.
