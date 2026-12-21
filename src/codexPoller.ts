import { execSync as nodeExecSync } from "child_process";
import { readdirSync, statSync } from "fs";
import { basename, join } from "path";
import { homedir } from "os";
import type { StatusEvent, StatusEventMetadata } from "./contract.js";
import { readHeadJsonl, readTailJsonl, toLabel } from "./jsonlFile.js";

/**
 * Polls OpenAI Codex CLI rollout files
 * (~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl) and emits
 * StatusEvents per session.
 *
 * Rollout facts (verified against real ~/.codex, codex 0.175, 2026-12-22):
 * - Line 1 is `session_meta` with payload.id (the thread id, which is also
 *   what Paseo stores as persistence.sessionId), cwd, source, originator.
 * - Turns are bracketed by event_msg `task_started` / `task_complete`; an
 *   interrupted turn ends with `turn_aborted`.
 * - Approval prompts, when persisted, are event_msg `*_approval_request`.
 * - Subagent threads (e.g. the guardian reviewer) carry source.subagent and
 *   a parent_thread_id; `codex exec` runs carry source "exec".
 *
 * Status: an open turn is `thinking` (or `permission_required` when an
 * approval request is the latest event); a closed turn is `waiting`.
 * Liveness: a session is shown while its file was written within the active
 * window, or while a codex TUI process is running in its cwd (newest session
 * for that cwd), or while a turn is open and the file is not stale.
 */

export interface CodexPollerOptions {
  sessionsDir?: string;
  intervalMs?: number;
  /** Closed-turn session stays visible this long after its last write. Default 10 min. */
  activeWindowMs?: number;
  /** Open turn with no writes for this long is treated as dead. Default 30 min. */
  openTurnStaleMs?: number;
  /** How many day-folders back to look. Default 7. */
  lookbackDays?: number;
  /** Report headless `codex exec` runs too. Default false. */
  includeExec?: boolean;
  nowFn?: () => number;
  /** Injectable for tests; defaults to child_process.execSync. */
  execFn?: (cmd: string) => string;
  /** Codex thread ids owned by Paseo (reported by the agentdash Paseo plugin). */
  excludeSessionIds?: () => Set<string>;
}

interface SessionMeta {
  id: string;
  cwd: string;
  skip: boolean;
  label: string;
  modelId?: string;
}

interface Known {
  status: StatusEvent["status"];
  projectLabel: string;
}

export const CODEX_PREFIX = "codex:";
const OPEN_TURN = new Set(["task_started"]);
const CLOSE_TURN = new Set(["task_complete", "turn_aborted"]);
// session_meta embeds the base instructions (20-30 KB) and turn_context can
// start past 150 KB, so the header window is generous; it is read once per file.
const HEAD_BYTES = 512 * 1024;
const APPROVAL_RE = /_approval_request$|^request_user_input$/;

/** Derive the turn state from the tail of a rollout. */
export function turnState(
  records: any[],
): "open" | "closed" | "approval" | "unknown" {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r?.type !== "event_msg") continue;
    const t = r.payload?.type;
    if (typeof t !== "string") continue;
    if (APPROVAL_RE.test(t)) return "approval";
    if (OPEN_TURN.has(t)) return "open";
    if (CLOSE_TURN.has(t)) return "closed";
  }
  return "unknown";
}

/** First human prompt in a rollout head, as a widget label. */
export function codexPromptLabel(records: any[]): string | null {
  for (const r of records) {
    if (r?.type === "event_msg" && r.payload?.type === "user_message") {
      const l = toLabel(r.payload.message);
      if (l) return l;
    }
  }
  for (const r of records) {
    const p = r?.payload;
    if (r?.type !== "response_item" || p?.type !== "message" || p.role !== "user") continue;
    for (const c of Array.isArray(p.content) ? p.content : []) {
      const text = typeof c?.text === "string" ? c.text : "";
      if (/^\s*#\s*AGENTS\.md\b/.test(text)) continue; // injected instructions
      const l = toLabel(text);
      if (l) return l;
    }
  }
  return null;
}

export class CodexPoller {
  private readonly sessionsDir: string;
  private readonly intervalMs: number;
  private readonly activeWindowMs: number;
  private readonly openTurnStaleMs: number;
  private readonly lookbackDays: number;
  private readonly includeExec: boolean;
  private readonly nowFn: () => number;
  private readonly execFn: (cmd: string) => string;
  private readonly excludeSessionIds: () => Set<string>;
  private timer: ReturnType<typeof setInterval> | null = null;
  private known = new Map<string, Known>();
  // Per-file metadata never changes after line 1; labels are cached once found.
  private metaCache = new Map<string, SessionMeta>();

  constructor(opts: CodexPollerOptions = {}) {
    this.sessionsDir = opts.sessionsDir ?? join(homedir(), ".codex", "sessions");
    this.intervalMs = opts.intervalMs ?? 30_000;
    this.activeWindowMs = opts.activeWindowMs ?? 10 * 60_000;
    this.openTurnStaleMs = opts.openTurnStaleMs ?? 30 * 60_000;
    this.lookbackDays = opts.lookbackDays ?? 7;
    this.includeExec = opts.includeExec ?? false;
    this.nowFn = opts.nowFn ?? Date.now;
    this.execFn = opts.execFn ??
      ((cmd: string) => nodeExecSync(cmd, { encoding: "utf-8" }) as string);
    this.excludeSessionIds = opts.excludeSessionIds ?? (() => new Set());
  }

  start(onEvent: (event: StatusEvent) => void): void {
    const tick = () => {
      try {
        this.poll(onEvent);
      } catch (err) {
        console.error("[codex-poller] poll failed:", err);
      }
    };
    tick();
    this.timer = setInterval(tick, this.intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  liveEvents(): StatusEvent[] {
    const now = this.nowFn();
    return [...this.known].map(([sessionId, s]) => ({
      sessionId,
      status: s.status,
      projectLabel: s.projectLabel,
      updatedAt: now,
    }));
  }

  poll(onEvent: (event: StatusEvent) => void): void {
    const now = this.nowFn();
    const files = this.recentFiles(now);
    const excluded = this.excludeSessionIds();
    const tuiCwds = files.length ? this.tuiCwds() : new Set<string>();

    // Old files only matter when a codex TUI might still own them; skip the
    // header read entirely otherwise.
    const candidates = files.filter((f) =>
      now - f.mtime < this.openTurnStaleMs || tuiCwds.size > 0
    );

    // Newest session per cwd, for process-backed liveness.
    const newestForCwd = new Map<string, { file: string; mtime: number }>();
    const metas: Array<{ file: string; mtime: number; meta: SessionMeta }> = [];
    for (const f of candidates) {
      const meta = this.metaFor(f.file);
      if (!meta || meta.skip || excluded.has(meta.id)) continue;
      metas.push({ ...f, meta });
      const prev = newestForCwd.get(meta.cwd);
      if (!prev || f.mtime > prev.mtime) newestForCwd.set(meta.cwd, f);
    }

    const live = new Map<string, Known>();
    const metadataById = new Map<string, StatusEventMetadata>();
    for (const { file, mtime, meta } of metas) {
      const age = now - mtime;
      const processBacked = tuiCwds.has(meta.cwd) && newestForCwd.get(meta.cwd)?.file === file;
      // Past the stale window only a running TUI can keep a session alive.
      if (age >= this.openTurnStaleMs && !processBacked) continue;
      const state = turnState(readTailJsonl(file));
      const turnOpen = state === "open" || state === "approval";
      const alive = age < this.activeWindowMs ||
        processBacked ||
        (turnOpen && age < this.openTurnStaleMs);
      if (!alive) continue;
      const status: Known["status"] = state === "approval"
        ? "permission_required"
        : turnOpen
        ? "thinking"
        : "waiting";
      const sessionId = CODEX_PREFIX + meta.id;
      live.set(sessionId, { status, projectLabel: meta.label });
      if (meta.modelId) metadataById.set(sessionId, { modelId: meta.modelId });
    }

    for (const [sessionId, s] of live) {
      const prev = this.known.get(sessionId);
      if (!prev || prev.status !== s.status || prev.projectLabel !== s.projectLabel) {
        const event: StatusEvent = { sessionId, ...s, updatedAt: now };
        const md = metadataById.get(sessionId);
        if (md) event.metadata = md;
        onEvent(event);
      }
    }
    for (const [sessionId, s] of this.known) {
      if (!live.has(sessionId)) {
        onEvent({ sessionId, status: "disconnected", projectLabel: s.projectLabel, updatedAt: now });
      }
    }
    this.known = live;
  }

  /** Rollout files in the last `lookbackDays` day-folders, written within the stale window. */
  private recentFiles(now: number): Array<{ file: string; mtime: number }> {
    const horizon = now - Math.max(this.lookbackDays * 86_400_000, this.openTurnStaleMs);
    const out: Array<{ file: string; mtime: number }> = [];
    const seen = new Set<string>();
    for (let d = 0; d <= this.lookbackDays; d++) {
      const day = new Date(now - d * 86_400_000);
      for (const date of [localParts(day), utcParts(day)]) {
        const dir = join(this.sessionsDir, ...date);
        if (seen.has(dir)) continue;
        seen.add(dir);
        let names: string[];
        try {
          names = readdirSync(dir);
        } catch {
          continue;
        }
        for (const name of names) {
          if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) continue;
          const file = join(dir, name);
          try {
            const mtime = statSync(file).mtimeMs;
            if (mtime >= horizon) out.push({ file, mtime });
          } catch {
            /* vanished */
          }
        }
      }
    }
    return out;
  }

  private metaFor(file: string): SessionMeta | null {
    const cached = this.metaCache.get(file);
    if (cached) return cached;
    const head = readHeadJsonl(file, HEAD_BYTES);
    const metaRec = head.find((r) => r?.type === "session_meta");
    const p = metaRec?.payload;
    if (!p || typeof p.id !== "string") return null;
    const source = p.source;
    const isSubagent = (source && typeof source === "object" && "subagent" in source) ||
      typeof p.parent_thread_id === "string";
    const isExec = source === "exec" || p.originator === "codex_exec";
    const cwd = typeof p.cwd === "string" ? p.cwd : "";
    const ctx = head.find((r) => r?.type === "turn_context")?.payload;
    const prompt = codexPromptLabel(head);
    const meta: SessionMeta = {
      id: p.id,
      cwd,
      skip: Boolean(isSubagent || (isExec && !this.includeExec)),
      label: prompt ?? (basename(cwd) || "codex"),
      modelId: typeof ctx?.model === "string" ? ctx.model : undefined,
    };
    // Cache once the answer can't improve: a prompt was found, the session is
    // skipped, or the file has outgrown the header window. A brand-new
    // session is re-read until its first prompt lands.
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      /* vanished */
    }
    if (prompt || meta.skip || size >= HEAD_BYTES) this.metaCache.set(file, meta);
    return meta;
  }

  /** cwds of interactive codex processes (not app-server / exec / mcp-server). */
  private tuiCwds(): Set<string> {
    const cwds = new Set<string>();
    let ps: string;
    try {
      ps = this.execFn("ps -axo pid=,command=");
    } catch {
      return cwds;
    }
    for (const line of ps.split("\n")) {
      const m = line.match(/^\s*(\d+)\s+(\S+)(.*)$/);
      if (!m) continue;
      if (!/(^|\/)codex$/.test(m[2])) continue;
      if (/^\s+(app-server|exec|mcp-server|mcp|proto|login|logout)\b/.test(m[3])) continue;
      try {
        const cwd = this.execFn(`lsof -a -d cwd -p ${m[1]} -Fn 2>/dev/null | grep '^n' | head -1`)
          .trim()
          .replace(/^n/, "");
        if (cwd) cwds.add(cwd);
      } catch {
        /* process gone */
      }
    }
    return cwds;
  }
}

const pad = (n: number) => String(n).padStart(2, "0");
function localParts(d: Date): [string, string, string] {
  return [String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate())];
}
function utcParts(d: Date): [string, string, string] {
  return [String(d.getUTCFullYear()), pad(d.getUTCMonth() + 1), pad(d.getUTCDate())];
}
