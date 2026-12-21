import { createServer, type IncomingMessage, type Server } from "http";
import { basename } from "path";
import { WIDGET_STATUSES, type StatusEvent, type WidgetStatus } from "./contract.js";
import { firstPromptLabel } from "./claudePoller.js";
import { toLabel } from "./jsonlFile.js";

/**
 * AgentDash local hook protocol (v1).
 *
 * Any agent that can run a command or make an HTTP request on a state change
 * can report to the widget through the emitter, without a dedicated poller:
 *
 *   POST http://127.0.0.1:<port>/v1/status      (default port 47821)
 *   Content-Type: application/json
 *   { "source": "gemini", "sessionId": "abc", "status": "thinking",
 *     "label": "fix the tests", "cwd": "/path", "transcriptPath": "/path.jsonl" }
 *
 * - source: [a-z0-9-]{1,32}; the row id becomes "<source>:<sessionId>", except
 *   source "claude", whose ids are Claude Code session ids and merge with the
 *   Claude Code poller's rows (hooks then refine their status).
 * - status: permission_required | waiting | thinking | disconnected.
 * - label (optional) wins; else the first prompt of a Claude transcript; else
 *   basename(cwd); else the source.
 *
 * Only loopback is bound. Requests with an Origin header (browsers) or a
 * non-JSON content type are refused, so web pages cannot forge statuses.
 * Sessions that stop reporting for `ttlMs` (default 2h) are disconnected.
 */

export const DEFAULT_HOOK_PORT = 47821;
const SOURCE_RE = /^[a-z0-9-]{1,32}$/;
const MAX_BODY = 16 * 1024;

export interface HookReport {
  source: string;
  sessionId: string;
  status: WidgetStatus;
  label?: string;
  cwd?: string;
  transcriptPath?: string;
}

export function parseHookReport(body: unknown): HookReport | string {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== "object") return "body must be a JSON object";
  if (typeof b.source !== "string" || !SOURCE_RE.test(b.source)) return "source must match [a-z0-9-]{1,32}";
  if (typeof b.sessionId !== "string" || !b.sessionId || b.sessionId.length > 160) return "sessionId must be a 1-160 char string";
  if (typeof b.status !== "string" || !(WIDGET_STATUSES as readonly string[]).includes(b.status)) {
    return `status must be one of ${WIDGET_STATUSES.join(", ")}`;
  }
  for (const k of ["label", "cwd", "transcriptPath"] as const) {
    if (b[k] !== undefined && (typeof b[k] !== "string" || (b[k] as string).length > 1024)) return `${k} must be a string`;
  }
  return {
    source: b.source,
    sessionId: b.sessionId,
    status: b.status as WidgetStatus,
    label: b.label as string | undefined,
    cwd: b.cwd as string | undefined,
    transcriptPath: b.transcriptPath as string | undefined,
  };
}

export function rowIdFor(source: string, sessionId: string): string {
  return source === "claude" ? sessionId : `${source}:${sessionId}`;
}

interface Tracked {
  status: Exclude<WidgetStatus, "disconnected">;
  projectLabel: string;
  lastReportAt: number;
}

export interface HookRegistryOptions {
  ttlMs?: number;
  nowFn?: () => number;
  /**
   * Rows another source still owns (the Claude Code poller for live claude
   * sessions). They are not disconnected on TTL expiry, only forgotten.
   */
  ownedElsewhere?: (rowId: string) => boolean;
  /** Native session ids to ignore (Paseo-owned agents, reported by the Paseo plugin). */
  ignoreSessionIds?: () => Set<string>;
  /** Reports to drop outright (e.g. Claude Code helper sessions). */
  ignoreReport?: (r: HookReport) => boolean;
}

export class HookRegistry {
  private readonly ttlMs: number;
  private readonly nowFn: () => number;
  private readonly ownedElsewhere: (rowId: string) => boolean;
  private readonly ignoreSessionIds: () => Set<string>;
  private readonly ignoreReport: (r: HookReport) => boolean;
  private sessions = new Map<string, Tracked>();

  constructor(opts: HookRegistryOptions = {}) {
    this.ttlMs = opts.ttlMs ?? 2 * 3600_000;
    this.nowFn = opts.nowFn ?? Date.now;
    this.ownedElsewhere = opts.ownedElsewhere ?? (() => false);
    this.ignoreSessionIds = opts.ignoreSessionIds ?? (() => new Set());
    this.ignoreReport = opts.ignoreReport ?? (() => false);
  }

  /** Apply one report; returns the event to send, or null when nothing changed. */
  report(r: HookReport): StatusEvent | null {
    if (this.ignoreSessionIds().has(r.sessionId) || this.ignoreReport(r)) return null;
    const now = this.nowFn();
    const rowId = rowIdFor(r.source, r.sessionId);
    const prev = this.sessions.get(rowId);
    const projectLabel = toLabel(r.label) ??
      prev?.projectLabel ??
      (r.transcriptPath ? firstPromptLabel(r.transcriptPath) : null) ??
      (r.cwd ? basename(r.cwd) || r.cwd : null) ??
      r.source;
    if (r.status === "disconnected") {
      this.sessions.delete(rowId);
      return { sessionId: rowId, status: "disconnected", projectLabel, updatedAt: now };
    }
    this.sessions.set(rowId, { status: r.status, projectLabel, lastReportAt: now });
    if (prev && prev.status === r.status && prev.projectLabel === projectLabel) return null;
    return { sessionId: rowId, status: r.status, projectLabel, updatedAt: now };
  }

  /** Stop tracking a row another source has disconnected (no event). */
  forget(rowId: string): void {
    this.sessions.delete(rowId);
  }

  /** Status a hook last reported for a row, for pollers that share row ids. */
  statusFor(rowId: string): Exclude<WidgetStatus, "disconnected"> | undefined {
    return this.sessions.get(rowId)?.status;
  }

  /** Drop sessions silent for ttlMs; returns the disconnects to send. */
  expire(): StatusEvent[] {
    const now = this.nowFn();
    const out: StatusEvent[] = [];
    for (const [rowId, s] of this.sessions) {
      if (now - s.lastReportAt < this.ttlMs) continue;
      this.sessions.delete(rowId);
      if (!this.ownedElsewhere(rowId)) {
        out.push({ sessionId: rowId, status: "disconnected", projectLabel: s.projectLabel, updatedAt: now });
      }
    }
    return out;
  }

  liveEvents(): StatusEvent[] {
    const now = this.nowFn();
    return [...this.sessions].map(([sessionId, s]) => ({
      sessionId,
      status: s.status,
      projectLabel: s.projectLabel,
      updatedAt: now,
    }));
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}

export function startHookServer(opts: {
  port: number;
  registry: HookRegistry;
  onEvent: (event: StatusEvent) => void;
  host?: string;
}): Server {
  const server = createServer(async (req, res) => {
    const reply = (code: number, body: object) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.headers.origin !== undefined) return reply(403, { error: "browser requests are not accepted" });
    if (req.method === "GET" && req.url === "/v1/health") return reply(200, { ok: true, protocol: 1 });
    if (req.method !== "POST" || req.url !== "/v1/status") return reply(404, { error: "not found" });
    if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) {
      return reply(415, { error: "content-type must be application/json" });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readBody(req));
    } catch {
      return reply(400, { error: "invalid JSON" });
    }
    const report = parseHookReport(parsed);
    if (typeof report === "string") return reply(400, { error: report });
    const event = opts.registry.report(report);
    if (event) opts.onEvent(event);
    reply(200, { ok: true, sessionId: rowIdFor(report.source, report.sessionId) });
  });
  server.on("error", (err) => {
    console.error(`[hook-server] not listening on ${opts.host ?? "127.0.0.1"}:${opts.port}:`, err.message);
  });
  server.listen(opts.port, opts.host ?? "127.0.0.1");
  return server;
}
