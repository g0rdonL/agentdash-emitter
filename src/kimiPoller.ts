import { readFileSync } from "fs";
import { readdir, stat } from "fs/promises";
import { join } from "path";
import { homedir } from "os";
import type { StatusEvent } from "./contract.js";
import { readHeadJsonl, readTailJsonl, toLabel } from "./jsonlFile.js";

/**
 * Polls Kimi CLI sessions (~/.kimi/sessions/<md5(workdir)>/<session-uuid>/)
 * through their wire-protocol log, wire.jsonl, and emits StatusEvents.
 *
 * Wire facts (verified against real ~/.kimi, kimi 1.50, wire protocol 1.10,
 * 2026-12-22):
 * - Line 1 is {"type":"metadata","protocol_version":...}; every other line is
 *   {"timestamp": <unix seconds>, "message": {"type", "payload"}}.
 * - Turns: TurnBegin ... TurnEnd. A killed/interrupted turn may end with
 *   StepInterrupted and no TurnEnd.
 * - Approvals: ApprovalRequest{id} answered by ApprovalResponse{request_id}.
 * - state.json holds custom_title and archived.
 *
 * Status: unanswered ApprovalRequest => permission_required; open turn =>
 * thinking; otherwise waiting. Shown while wire.jsonl was written within the
 * active window (closed turn) or the stale window (open turn).
 */

export interface KimiPollerOptions {
  sessionsDir?: string;
  intervalMs?: number;
  /** Closed-turn session stays visible this long after its last write. Default 10 min. */
  activeWindowMs?: number;
  /** Open turn with no writes for this long is treated as dead. Default 30 min. */
  openTurnStaleMs?: number;
  nowFn?: () => number;
  /** Kimi session ids owned by Paseo (reported by the agentdash Paseo plugin). */
  excludeSessionIds?: () => Set<string>;
}

interface Known {
  status: StatusEvent["status"];
  projectLabel: string;
}

export const KIMI_PREFIX = "kimi:";

export function kimiTurnState(records: any[]): "open" | "closed" | "approval" | "unknown" {
  const answered = new Set<string>();
  for (let i = records.length - 1; i >= 0; i--) {
    const m = records[i]?.message;
    const t = m?.type;
    if (t === "ApprovalResponse" && typeof m.payload?.request_id === "string") {
      answered.add(m.payload.request_id);
      continue;
    }
    if (t === "ApprovalRequest") {
      if (!answered.has(m.payload?.id)) return "approval";
      continue;
    }
    if (t === "TurnBegin") return "open";
    if (t === "TurnEnd" || t === "StepInterrupted") return "closed";
  }
  return "unknown";
}

export function kimiPromptLabel(records: any[]): string | null {
  for (const r of records) {
    const m = r?.message;
    if (m?.type !== "TurnBegin") continue;
    const input = m.payload?.user_input;
    const text = typeof input === "string"
      ? input
      : Array.isArray(input)
      ? input.find((p: any) => p?.type === "text" && typeof p.text === "string")?.text
      : null;
    const l = toLabel(text);
    if (l) return l;
  }
  return null;
}

export class KimiPoller {
  private readonly sessionsDir: string;
  private readonly intervalMs: number;
  private readonly activeWindowMs: number;
  private readonly openTurnStaleMs: number;
  private readonly nowFn: () => number;
  private readonly excludeSessionIds: () => Set<string>;
  private timer: ReturnType<typeof setInterval> | null = null;
  private known = new Map<string, Known>();
  private labels = new Map<string, string>();
  // workdir -> session ids, re-listed only when the workdir's mtime changes
  // (a new session dir). ~/.kimi/sessions holds thousands of sessions.
  private listing = new Map<string, { mtimeMs: number; ids: string[] }>();
  private running = false;

  constructor(opts: KimiPollerOptions = {}) {
    this.sessionsDir = opts.sessionsDir ?? join(homedir(), ".kimi", "sessions");
    this.intervalMs = opts.intervalMs ?? 30_000;
    this.activeWindowMs = opts.activeWindowMs ?? 10 * 60_000;
    this.openTurnStaleMs = opts.openTurnStaleMs ?? 30 * 60_000;
    this.nowFn = opts.nowFn ?? Date.now;
    this.excludeSessionIds = opts.excludeSessionIds ?? (() => new Set());
  }

  start(onEvent: (event: StatusEvent) => void): void {
    const tick = async () => {
      if (this.running) return; // a slow scan must not overlap the next
      this.running = true;
      try {
        await this.poll(onEvent);
      } catch (err) {
        console.error("[kimi-poller] poll failed:", err);
      } finally {
        this.running = false;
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

  /** Async on purpose: the directory scan must not block the hook listener. */
  async poll(onEvent: (event: StatusEvent) => void): Promise<void> {
    const now = this.nowFn();
    const recent = await this.recentSessions(now);
    const excluded = this.excludeSessionIds();
    const live = new Map<string, Known>();

    for (const { dir, id, mtime } of recent) {
      if (excluded.has(id)) continue;
      const state = this.readState(dir);
      if (state?.archived === true) continue;
      const age = now - mtime;
      const turn = kimiTurnState(readTailJsonl(join(dir, "wire.jsonl")));
      const turnOpen = turn === "open" || turn === "approval";
      if (!(age < this.activeWindowMs || (turnOpen && age < this.openTurnStaleMs))) continue;
      const status: Known["status"] = turn === "approval"
        ? "permission_required"
        : turnOpen
        ? "thinking"
        : "waiting";
      live.set(KIMI_PREFIX + id, { status, projectLabel: this.labelFor(dir, id, state) });
    }

    for (const [sessionId, s] of live) {
      const prev = this.known.get(sessionId);
      if (!prev || prev.status !== s.status || prev.projectLabel !== s.projectLabel) {
        onEvent({ sessionId, ...s, updatedAt: now });
      }
    }
    for (const [sessionId, s] of this.known) {
      if (!live.has(sessionId)) {
        onEvent({ sessionId, status: "disconnected", projectLabel: s.projectLabel, updatedAt: now });
      }
    }
    this.known = live;
  }

  private async recentSessions(now: number): Promise<Array<{ dir: string; id: string; mtime: number }>> {
    const horizon = now - Math.max(this.activeWindowMs, this.openTurnStaleMs);
    let workdirs: string[];
    try {
      workdirs = await readdir(this.sessionsDir);
    } catch {
      return [];
    }
    const perWorkdir = await Promise.all(workdirs.map(async (wd) => {
      const wdPath = join(this.sessionsDir, wd);
      let ids: string[];
      try {
        const { mtimeMs } = await stat(wdPath);
        const cached = this.listing.get(wd);
        if (cached && cached.mtimeMs === mtimeMs) {
          ids = cached.ids;
        } else {
          ids = await readdir(wdPath);
          this.listing.set(wd, { mtimeMs, ids });
        }
      } catch {
        this.listing.delete(wd);
        return [];
      }
      const found: Array<{ dir: string; id: string; mtime: number }> = [];
      for (const id of ids) {
        const dir = join(wdPath, id);
        try {
          const mtime = (await stat(join(dir, "wire.jsonl"))).mtimeMs;
          if (mtime >= horizon) found.push({ dir, id, mtime });
        } catch {
          /* no wire log yet */
        }
      }
      return found;
    }));
    return perWorkdir.flat();
  }

  private readState(dir: string): any {
    try {
      return JSON.parse(readFileSync(join(dir, "state.json"), "utf-8"));
    } catch {
      return null;
    }
  }

  private labelFor(dir: string, id: string, state: any): string {
    const custom = toLabel(state?.custom_title);
    if (custom) return custom;
    const cached = this.labels.get(id);
    if (cached) return cached;
    const prompt = kimiPromptLabel(readHeadJsonl(join(dir, "wire.jsonl")));
    if (prompt) {
      this.labels.set(id, prompt);
      return prompt;
    }
    return `kimi ${id.slice(0, 8)}`;
  }
}
