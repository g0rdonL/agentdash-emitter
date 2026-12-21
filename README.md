# AgentDash Emitter

The companion daemon for [AgentDash](https://agentdash.gordonlee.xyz) — the
Android home-screen widget for your AI coding agents' status & usage limits.

Runs on your own machine. Reads local Claude Code / OpenCode session
status, derives a coarse status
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
`agentdash-emitter --token <your-key>`. Add `--opencode` to also report
OpenCode sessions. `agentdash-emitter uninstall` removes the service.

## Develop

1. `cp .env.example .env` and set `BACKEND_URL` + `ACCOUNT_TOKEN`.
2. `npm install && npm run dev`

## Sources

- **Claude Code** (`~/.claude/projects`): reports process-backed sessions as
  `thinking`; emits one `disconnected` when the process exits. Disable with
  `CLAUDE_POLLER=0`.
- **OpenCode** (local sqlite store): opt in with
  `OPENCODE_POLLER_ENABLED=1`.

## Test

`npx vitest run`
