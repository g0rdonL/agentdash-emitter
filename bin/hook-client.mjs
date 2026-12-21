// Client side of the AgentDash local hook protocol (see src/hookServer.ts).
// Plain JS with no dependencies: agent hooks run this on every tool call, so
// it must start fast and must never break the agent.

export const DEFAULT_HOOK_PORT = 47821;
const STATUSES = ["permission_required", "waiting", "thinking", "disconnected"];

const THINKING = new Set([
  // Claude Code
  "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PreCompact",
  // Gemini CLI
  "BeforeAgent", "BeforeModel", "AfterModel", "BeforeTool", "AfterTool", "BeforeToolSelection", "PreCompress",
]);
const WAITING = new Set(["SessionStart", "Stop", "AfterAgent"]);

/**
 * Map one hook payload (Claude Code or Gemini CLI: both send session_id, cwd,
 * transcript_path and hook_event_name on stdin) to a widget status, or null
 * when the event says nothing about status.
 */
export function statusForHook(payload) {
  const event = payload?.hook_event_name;
  if (typeof event !== "string") return null;
  if (event === "SessionEnd") return "disconnected";
  if (event === "PermissionRequest") return "permission_required";
  if (event === "Notification") {
    const type = String(payload.notification_type ?? "");
    if (/permission/i.test(type)) return "permission_required";
    if (/idle/i.test(type)) return "waiting";
    if (/permission/i.test(String(payload.message ?? ""))) return "permission_required";
    return null;
  }
  if (THINKING.has(event)) return "thinking";
  if (WAITING.has(event)) return "waiting";
  return null;
}

/** Protocol report for a hook payload, or null to send nothing. */
export function reportForHook(payload, source) {
  const status = statusForHook(payload);
  const sessionId = payload?.session_id;
  if (!status || typeof sessionId !== "string" || !sessionId) return null;
  const report = { source, sessionId, status };
  if (typeof payload.cwd === "string") report.cwd = payload.cwd;
  if (typeof payload.transcript_path === "string") report.transcriptPath = payload.transcript_path;
  return report;
}

export function hookUrl(port) {
  return `http://127.0.0.1:${port || DEFAULT_HOOK_PORT}/v1/status`;
}

export async function postReport(report, { port, timeoutMs = 1500, fetchFn = fetch } = {}) {
  const res = await fetchFn(hookUrl(port), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(report),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    let detail = "";
    try { detail = (await res.json()).error ?? ""; } catch { /* not JSON */ }
    throw new Error(`emitter refused the report (${res.status}${detail ? `: ${detail}` : ""})`);
  }
}

async function readStdin() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf-8");
}

/** `agentdash-emitter hook [--source claude]`: never fails, never prints. */
export async function runHook({ source = "claude", port } = {}) {
  try {
    const payload = JSON.parse(await readStdin());
    const report = reportForHook(payload, source);
    if (report) await postReport(report, { port });
  } catch {
    // Emitter not running, bad payload, timeout: the agent must not notice.
  }
  process.exit(0);
}

/** `agentdash-emitter notify ...`: for scripts; reports errors. */
export async function runNotify({ source = "custom", session, status, label, cwd, port }) {
  if (!session) throw new Error("--session <id> is required");
  if (!STATUSES.includes(status)) throw new Error(`--status must be one of ${STATUSES.join(", ")}`);
  const report = { source, sessionId: session, status };
  if (label) report.label = label;
  if (cwd) report.cwd = cwd;
  try {
    await postReport(report, { port });
  } catch (e) {
    // undici reports refused/unreachable as TypeError("fetch failed").
    if (e?.name === "TimeoutError" || (e instanceof TypeError && /fetch failed/.test(e.message))) {
      throw new Error(`no emitter listening on ${hookUrl(port)} (is it running? see 'agentdash-emitter status')`);
    }
    throw e;
  }
}
