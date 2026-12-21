# AgentDash Emitter

The companion daemon for [AgentDash](https://agentdash.gordonlee.xyz) — the
Android home-screen widget for your AI coding agents' status & usage limits.

Runs on your own machine. Reads local agent session status (Claude Code,
Codex CLI, OpenCode, Kimi CLI) and listens for status reports from any agent
with hooks (Gemini CLI, Claude Code, your own scripts), derives a coarse status
(`thinking | waiting | permission_required | disconnected`), and POSTs
`{ sessionId, status, projectLabel, updatedAt }` to your AgentDash account's
backend. **No message text, code, or prompts ever leave your machine** —
only session status metadata.

## Install

Needs Node 20.6+ on macOS or Linux.

1. Sign in at [agentdash.gordonlee.xyz](https://agentdash.gordonlee.xyz) with
   GitHub or Google and click **Create New Key**.
2. Install the emitter and start it as a background service (launchd on macOS,
   a systemd user unit on Linux), so it keeps reporting after a reboot:

   ```sh
   npm install -g github:g0rdonL/agentdash-emitter
   agentdash-emitter install --token <your-key>
   ```

3. In the AgentDash Android app, paste the same key and tap **Pair**.

To try it without installing a service, run it in the foreground:
`agentdash-emitter --token <your-key>`. Add `--opencode` / `--kimi` to also
report OpenCode / Kimi CLI sessions (see Sources). `agentdash-emitter
uninstall` removes the service.

## Develop

1. `cp .env.example .env` and set `BACKEND_URL` + `ACCOUNT_TOKEN`.
2. `npm install && npm run dev`

## Sources

| Agent | How | Default | Switch |
| --- | --- | --- | --- |
| Claude Code | `~/.claude/projects` + live `claude` processes | on | `CLAUDE_POLLER=0` |
| Codex CLI | `~/.codex/sessions` rollouts (turn start/complete markers) | on | `--no-codex` / `CODEX_POLLER=0` |
| OpenCode | local sqlite store | off | `--opencode` / `OPENCODE_POLLER_ENABLED=1` |
| Kimi CLI | `~/.kimi/sessions/*/*/wire.jsonl` (wire protocol) | off | `--kimi` / `KIMI_POLLER_ENABLED=1` |
| Gemini CLI, Claude Code hooks, anything else | local hook protocol (below) | on | `--no-hooks` / `HOOK_SERVER=0` |

- **Claude Code** reports process-backed sessions as `thinking`; emits one
  `disconnected` when the process exits. Add the hooks below to also get
  `waiting` and `permission_required`.
- **Codex CLI**: an open turn is `thinking`, a finished one `waiting`, a pending
  approval `permission_required`. A session stays on the widget while a `codex`
  process runs in its folder, or for 10 minutes after its last activity.
  Subagent threads and headless `codex exec` runs are skipped
  (`CODEX_INCLUDE_EXEC=1` to include `exec`).
- **Kimi CLI**: open turn `thinking`, unanswered approval `permission_required`,
  otherwise `waiting`, for 10 minutes after its last activity. Off by default
  because scripted `kimi -p` runs would each become a row.
- Sessions run by [Paseo](https://paseo.sh) agents are skipped everywhere: the
  AgentDash Paseo plugin reports them.

## Hook protocol (any agent)

The emitter listens on `127.0.0.1:47821` (`--hook-port` / `AGENTDASH_HOOK_PORT`
to change it). Anything that can run a command on a state change can report.

**Claude Code** — `~/.claude/settings.json`:

```json
{
  "hooks": {
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "agentdash-emitter hook" }] }],
    "PostToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "agentdash-emitter hook" }] }],
    "Notification": [{ "hooks": [{ "type": "command", "command": "agentdash-emitter hook" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "agentdash-emitter hook" }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "command": "agentdash-emitter hook" }] }]
  }
}
```

**Gemini CLI** — `~/.gemini/settings.json` (a Gemini CLI version with hooks):

```json
{
  "hooks": {
    "BeforeAgent": [{ "hooks": [{ "type": "command", "command": "agentdash-emitter hook --source gemini" }] }],
    "AfterTool": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "agentdash-emitter hook --source gemini" }] }],
    "Notification": [{ "hooks": [{ "type": "command", "command": "agentdash-emitter hook --source gemini" }] }],
    "AfterAgent": [{ "hooks": [{ "type": "command", "command": "agentdash-emitter hook --source gemini" }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "command": "agentdash-emitter hook --source gemini" }] }]
  }
}
```

`agentdash-emitter hook` reads the hook JSON on stdin, prints nothing, and
always exits 0 within ~1.5s, so it can never block or break the agent, even
when the emitter is not running.

**Scripts and other agents** (Aider, Cursor, CI jobs, cron):

```sh
agentdash-emitter notify --source aider --session "$id" --status thinking --label "refactor auth"
agentdash-emitter notify --source aider --session "$id" --status disconnected
```

or plain HTTP:

```sh
curl -s -X POST http://127.0.0.1:47821/v1/status -H 'content-type: application/json' \
  -d '{"source":"aider","sessionId":"42","status":"waiting","label":"refactor auth"}'
```

Fields: `source` (`[a-z0-9-]{1,32}`), `sessionId`, `status`
(`thinking | waiting | permission_required | disconnected`), optional `label`,
`cwd` (its folder name becomes the label) and `transcriptPath`. A session that
stops reporting is removed after 2 hours. Only loopback is bound, and requests
from browsers (any `Origin` header) or without a JSON content type are refused.
`GET /v1/health` answers `{"ok":true,"protocol":1}`.

## Test

`npx vitest run`
