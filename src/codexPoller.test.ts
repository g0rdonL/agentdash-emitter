import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { CodexPoller, codexPromptLabel, turnState } from "./codexPoller";
import type { StatusEvent } from "./contract";

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const ev = (type: string, extra: object = {}) => ({ type: "event_msg", payload: { type, ...extra } });
const meta = (id: string, extra: object = {}) => ({
  type: "session_meta",
  payload: { id, cwd: "/work/app", source: "cli", originator: "codex_cli_rs", ...extra },
});

let dir: string;
const write = (id: string, records: object[], ageMs = 0, extraMeta: object = {}) => {
  const day = join(dir, "2026", "12", "22");
  mkdirSync(day, { recursive: true });
  const file = join(day, `rollout-2026-12-22T12-00-00-${id}.jsonl`);
  writeFileSync(file, [meta(id, extraMeta), ...records].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const t = (NOW - ageMs) / 1000;
  utimesSync(file, t, t);
  return file;
};
const poller = (opts: object = {}) =>
  new CodexPoller({ sessionsDir: dir, nowFn: () => NOW, execFn: () => "", ...opts });
const collect = (p: CodexPoller) => {
  const out: StatusEvent[] = [];
  p.poll((e) => out.push(e));
  return out;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codex-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("turnState", () => {
  it("reads the latest turn marker", () => {
    expect(turnState([ev("task_started"), ev("token_count")])).toBe("open");
    expect(turnState([ev("task_started"), ev("task_complete")])).toBe("closed");
    expect(turnState([ev("task_started"), ev("turn_aborted")])).toBe("closed");
    expect(turnState([ev("task_started"), ev("exec_approval_request")])).toBe("approval");
    expect(turnState([])).toBe("unknown");
  });
});

describe("codexPromptLabel", () => {
  it("prefers user_message and skips injected AGENTS.md / env context", () => {
    const head = [
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for /x" }] } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>" }] } },
      ev("user_message", { message: "fix   the flaky\nlogin test" }),
    ];
    expect(codexPromptLabel(head)).toBe("fix the flaky login test");
  });
});

describe("CodexPoller", () => {
  it("reports an open turn as thinking, a closed one as waiting", () => {
    write("a", [ev("user_message", { message: "one" }), ev("task_started")]);
    write("b", [ev("user_message", { message: "two" }), ev("task_started"), ev("task_complete")]);
    const events = collect(poller());
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: "codex:a", status: "thinking", projectLabel: "one" }),
      expect.objectContaining({ sessionId: "codex:b", status: "waiting", projectLabel: "two" }),
    ]));
  });

  it("skips subagents, exec runs and Paseo-owned threads", () => {
    write("sub", [ev("task_started")], 0, { source: { subagent: { other: "guardian" } } });
    write("child", [ev("task_started")], 0, { parent_thread_id: "x" });
    write("ex", [ev("task_started")], 0, { source: "exec", originator: "codex_exec" });
    write("paseo", [ev("task_started")]);
    expect(collect(poller({ excludeSessionIds: () => new Set(["paseo"]) }))).toEqual([]);
    expect(collect(poller({ includeExec: true })).map((e) => e.sessionId)).toContain("codex:ex");
  });

  it("drops idle sessions after the active window unless a codex TUI runs in the cwd", () => {
    write("old", [ev("task_complete")], 20 * 60_000);
    expect(collect(poller())).toEqual([]);
    const ps = "  4242 /opt/homebrew/bin/codex\n  4243 /opt/homebrew/bin/codex app-server\n";
    const execFn = (cmd: string) => cmd.startsWith("ps") ? ps : cmd.includes("-p 4242") ? "n/work/app\n" : "";
    expect(collect(poller({ execFn }))).toEqual([
      expect.objectContaining({ sessionId: "codex:old", status: "waiting" }),
    ]);
  });

  it("keeps an open turn alive within the stale window, then disconnects once", () => {
    const file = write("long", [ev("task_started")], 15 * 60_000);
    const p = poller();
    expect(collect(p)).toEqual([expect.objectContaining({ status: "thinking" })]);
    expect(collect(p)).toEqual([]); // unchanged: no re-emit
    const t = (NOW - 31 * 60_000) / 1000;
    utimesSync(file, t, t);
    expect(collect(p)).toEqual([expect.objectContaining({ sessionId: "codex:long", status: "disconnected" })]);
    expect(p.liveEvents()).toEqual([]);
  });

  it("reports pending approvals as permission_required", () => {
    write("ap", [ev("task_started"), ev("apply_patch_approval_request")]);
    expect(collect(poller())[0]).toMatchObject({ status: "permission_required" });
  });
});
