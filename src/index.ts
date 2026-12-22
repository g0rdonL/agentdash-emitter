import { BackendSender } from "./sender.js";
import { ClaudePoller, firstPrompt, isHelperPrompt } from "./claudePoller.js";
import { OpencodePoller } from "./opencodePoller.js";
import { CodexPoller } from "./codexPoller.js";
import { KimiPoller } from "./kimiPoller.js";
import { DEFAULT_HOOK_PORT, HookRegistry, startHookServer } from "./hookServer.js";
import { cachedPaseoSessionIds, paseoSessionIds } from "./paseoAgents.js";
import type { StatusEvent } from "./contract.js";
import process from "node:process";
import { homedir } from "node:os";
import { join } from "node:path";

const backendUrl = process.env.BACKEND_URL;
const accountToken = process.env.ACCOUNT_TOKEN;
if (!backendUrl || !accountToken) {
  console.error("BACKEND_URL and ACCOUNT_TOKEN are required");
  process.exit(1);
}

const sender = new BackendSender({ backendUrl, accountToken });

const emit = (source: string) => (event: StatusEvent) => {
  sender.sendEvent(event).catch((err) => {
    console.error(`[emitter/${source}] failed to send event for ${event.sessionId}:`, err);
  });
  console.log(`[emitter/${source}] ${event.projectLabel} ${event.sessionId} -> ${event.status}`);
};

interface Source {
  name: string;
  liveEvents(): StatusEvent[];
  stop?(): void;
}
const sources: Source[] = [];

/** Drops hook reports from Claude Code helper sessions (verdict cached per session). */
function claudeHelperFilter() {
  const verdicts = new Map<string, boolean>();
  return (r: { source: string; sessionId: string; transcriptPath?: string }) => {
    if (r.source !== "claude" || !r.transcriptPath) return false;
    const cached = verdicts.get(r.sessionId);
    if (cached !== undefined) return cached;
    // No prompt yet (SessionStart): undecided, look again on the next report.
    const prompt = firstPrompt(r.transcriptPath);
    if (prompt === null) return false;
    const helper = isHelperPrompt(prompt);
    verdicts.set(r.sessionId, helper);
    return helper;
  };
}

// ── Hook protocol (any agent with hooks: Claude Code, Gemini CLI, scripts) ──
// On by default; HOOK_SERVER=0 disables. Started first so the Claude poller
// can ask it for hook-reported statuses.
let claudePoller: ClaudePoller | null = null;
const hooks = process.env.HOOK_SERVER === "0" ? null : new HookRegistry({
  ownedElsewhere: (rowId) => claudePoller?.isLive(rowId) ?? false,
  ignoreSessionIds: cachedPaseoSessionIds(),
  ignoreReport: claudeHelperFilter(),
});
if (hooks) {
  const port = Number(process.env.AGENTDASH_HOOK_PORT) || DEFAULT_HOOK_PORT;
  const server = startHookServer({ port, registry: hooks, onEvent: emit("hook") });
  const expiry = setInterval(() => hooks.expire().forEach(emit("hook")), 60_000);
  sources.push({
    name: `hooks@127.0.0.1:${port}`,
    liveEvents: () => hooks.liveEvents(),
    stop: () => {
      clearInterval(expiry);
      server.close();
    },
  });
}

// ── Claude Code (~/.claude/projects) — on by default; CLAUDE_POLLER=0 disables.
if (process.env.CLAUDE_POLLER !== "0") {
  claudePoller = new ClaudePoller({
    statePath: join(homedir(), ".local", "state", "agentdash-emitter", "claude-known.json"),
    excludeSessionIds: () => paseoSessionIds(),
    statusFor: (id) => hooks?.statusFor(id),
  });
  const emitClaude = emit("claude");
  claudePoller.start((event) => {
    // Process gone (even without a SessionEnd hook): hooks stop vouching too.
    if (event.status === "disconnected") hooks?.forget(event.sessionId);
    emitClaude(event);
  });
  const p = claudePoller;
  // Hook rows for live claude sessions are the same rows: the hook registry
  // already vouches for them, so only heartbeat the ones it doesn't track.
  sources.push({
    name: "claude",
    liveEvents: () => p.liveEvents().filter((e) => !hooks?.statusFor(e.sessionId)),
    stop: () => p.stop(),
  });
}

// ── OpenAI Codex CLI (~/.codex/sessions) — on by default; CODEX_POLLER=0 disables.
if (process.env.CODEX_POLLER !== "0") {
  const p = new CodexPoller({
    excludeSessionIds: () => paseoSessionIds(),
    includeExec: process.env.CODEX_INCLUDE_EXEC === "1",
  });
  p.start(emit("codex"));
  sources.push({ name: "codex", liveEvents: () => p.liveEvents(), stop: () => p.stop() });
}

// ── OpenCode (local sqlite store) — opt in with OPENCODE_POLLER_ENABLED=1.
if (process.env.OPENCODE_POLLER_ENABLED === "1") {
  // Sessions run by Paseo agents are reported by the agentdash Paseo plugin.
  const p = new OpencodePoller({ excludeSessionIds: () => paseoSessionIds() });
  p.start(emit("opencode"));
  sources.push({ name: "opencode", liveEvents: () => p.liveEvents(), stop: () => p.stop() });
}

// ── Kimi CLI (~/.kimi/sessions wire logs) — opt in with KIMI_POLLER_ENABLED=1.
if (process.env.KIMI_POLLER_ENABLED === "1") {
  const p = new KimiPoller({ excludeSessionIds: () => paseoSessionIds() });
  p.start(emit("kimi"));
  sources.push({ name: "kimi", liveEvents: () => p.liveEvents(), stop: () => p.stop() });
}

console.log(
  `[emitter] started; backend=${backendUrl} sources=${sources.map((s) => s.name).join(",") || "none"}`,
);

// ── Heartbeat ───────────────────────────────────────────────────────
// Events are only sent on state change, so without this the backend cannot
// tell a quiet live session from one whose emitter died. Every beat re-vouches
// for each live session (the backend expires rows nobody vouches for) and
// pings so "emitter is up" is visible even with zero sessions.
const HEARTBEAT_MS = 60_000;
const beat = () => {
  sender.sendPing().catch((err) => console.error("[emitter] ping failed:", err));
  for (const event of sources.flatMap((s) => s.liveEvents())) {
    sender.sendHeartbeat(event).catch((err) =>
      console.error(`[emitter] heartbeat failed for ${event.sessionId}:`, err)
    );
  }
};
beat();
const heartbeatTimer = setInterval(beat, HEARTBEAT_MS);

const shutdown = () => {
  clearInterval(heartbeatTimer);
  console.log("[emitter] shutting down");
  for (const s of sources) s.stop?.();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
