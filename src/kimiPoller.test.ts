import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { KimiPoller, kimiTurnState } from "./kimiPoller";
import type { StatusEvent } from "./contract";

const NOW = 1_797_890_900_000;
const msg = (type: string, payload: object = {}) => ({ timestamp: NOW / 1000, message: { type, payload } });

let dir: string;
const write = (id: string, records: object[], { ageMs = 0, state }: { ageMs?: number; state?: object } = {}) => {
  const sdir = join(dir, "19540ebf60bf489bbca93be596a2c37d", id);
  mkdirSync(sdir, { recursive: true });
  const wire = join(sdir, "wire.jsonl");
  writeFileSync(wire, [{ type: "metadata", protocol_version: "1.10" }, ...records].map((r) => JSON.stringify(r)).join("\n") + "\n");
  if (state) writeFileSync(join(sdir, "state.json"), JSON.stringify(state));
  const t = (NOW - ageMs) / 1000;
  utimesSync(wire, t, t);
  return wire;
};
const collect = async (p: KimiPoller) => {
  const out: StatusEvent[] = [];
  await p.poll((e) => out.push(e));
  return out;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kimi-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("kimiTurnState", () => {
  it("tracks turns and unanswered approvals", () => {
    expect(kimiTurnState([msg("TurnBegin"), msg("StepBegin")])).toBe("open");
    expect(kimiTurnState([msg("TurnBegin"), msg("TurnEnd")])).toBe("closed");
    expect(kimiTurnState([msg("TurnBegin"), msg("StepInterrupted")])).toBe("closed");
    expect(kimiTurnState([msg("TurnBegin"), msg("ApprovalRequest", { id: "r1" })])).toBe("approval");
    expect(kimiTurnState([
      msg("TurnBegin"),
      msg("ApprovalRequest", { id: "r1" }),
      msg("ApprovalResponse", { request_id: "r1", response: "approve" }),
      msg("ToolResult"),
    ])).toBe("open");
  });
});

describe("KimiPoller", () => {
  it("emits thinking / permission_required / waiting with titles", async () => {
    write("s1", [msg("TurnBegin", { user_input: "write the release notes" })]);
    write("s2", [msg("TurnBegin", { user_input: [{ type: "text", text: "deploy" }] }), msg("ApprovalRequest", { id: "x" })]);
    write("s3", [msg("TurnBegin", { user_input: "q" }), msg("TurnEnd")], { state: { custom_title: "Nightly digest" } });
    const events = await collect(new KimiPoller({ sessionsDir: dir, nowFn: () => NOW }));
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId: "kimi:s1", status: "thinking", projectLabel: "write the release notes" }),
      expect.objectContaining({ sessionId: "kimi:s2", status: "permission_required", projectLabel: "deploy" }),
      expect.objectContaining({ sessionId: "kimi:s3", status: "waiting", projectLabel: "Nightly digest" }),
    ]));
  });

  it("skips archived, Paseo-owned and long-idle sessions", async () => {
    write("arch", [msg("TurnBegin")], { state: { archived: true } });
    write("paseo", [msg("TurnBegin")]);
    write("idle", [msg("TurnBegin"), msg("TurnEnd")], { ageMs: 11 * 60_000 });
    write("dead", [msg("TurnBegin")], { ageMs: 31 * 60_000 });
    const p = new KimiPoller({ sessionsDir: dir, nowFn: () => NOW, excludeSessionIds: () => new Set(["paseo"]) });
    expect(await collect(p)).toEqual([]);
  });

  it("disconnects a session once it goes quiet", async () => {
    const wire = write("s", [msg("TurnBegin", { user_input: "x" }), msg("TurnEnd")]);
    const p = new KimiPoller({ sessionsDir: dir, nowFn: () => NOW });
    expect(await collect(p)).toHaveLength(1);
    const t = (NOW - 11 * 60_000) / 1000;
    utimesSync(wire, t, t);
    expect(await collect(p)).toEqual([expect.objectContaining({ sessionId: "kimi:s", status: "disconnected" })]);
  });

  it("picks up a new session in a workdir it has already listed", async () => {
    write("first", [msg("TurnBegin", { user_input: "a" })]);
    const p = new KimiPoller({ sessionsDir: dir, nowFn: () => NOW });
    expect(await collect(p)).toHaveLength(1);
    write("second", [msg("TurnBegin", { user_input: "b" })]);
    // A new session dir bumps the workdir mtime; force a distinct value.
    const wd = join(dir, "19540ebf60bf489bbca93be596a2c37d");
    utimesSync(wd, NOW / 1000 + 5, NOW / 1000 + 5);
    expect((await collect(p)).map((e) => e.sessionId)).toEqual(["kimi:second"]);
  });
});
