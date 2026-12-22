import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "net";
import type { Server } from "http";
import { HookRegistry, parseHookReport, startHookServer } from "./hookServer";
import type { StatusEvent } from "./contract";
// @ts-expect-error plain .mjs module without types
import { reportForHook, statusForHook } from "../bin/hook-client.mjs";

describe("parseHookReport", () => {
  it("validates source, session and status", () => {
    expect(parseHookReport({ source: "gemini", sessionId: "s", status: "thinking" })).toMatchObject({ source: "gemini" });
    expect(parseHookReport({ source: "Gemini CLI", sessionId: "s", status: "thinking" })).toMatch(/source/);
    expect(parseHookReport({ source: "x", sessionId: "", status: "thinking" })).toMatch(/sessionId/);
    expect(parseHookReport({ source: "x", sessionId: "s", status: "busy" })).toMatch(/status/);
    expect(parseHookReport(null)).toMatch(/object/);
  });
});

describe("HookRegistry", () => {
  it("namespaces rows, keeps claude ids raw, and only emits changes", () => {
    let now = 1000;
    const r = new HookRegistry({ nowFn: () => now });
    expect(r.report({ source: "gemini", sessionId: "g1", status: "thinking", cwd: "/w/api" }))
      .toEqual({ sessionId: "gemini:g1", status: "thinking", projectLabel: "api", updatedAt: 1000 });
    expect(r.report({ source: "gemini", sessionId: "g1", status: "thinking" })).toBeNull();
    expect(r.report({ source: "claude", sessionId: "c1", status: "permission_required", label: "ship it" }))
      .toMatchObject({ sessionId: "c1", projectLabel: "ship it" });
    expect(r.statusFor("c1")).toBe("permission_required");
    now = 2000;
    expect(r.report({ source: "gemini", sessionId: "g1", status: "disconnected" }))
      .toMatchObject({ sessionId: "gemini:g1", status: "disconnected", projectLabel: "api" });
    expect(r.liveEvents().map((e) => e.sessionId)).toEqual(["c1"]);
  });

  it("ignores Paseo-owned sessions", () => {
    const r = new HookRegistry({ ignoreSessionIds: () => new Set(["p1"]) });
    expect(r.report({ source: "claude", sessionId: "p1", status: "thinking" })).toBeNull();
    expect(r.liveEvents()).toEqual([]);
  });

  it("expires silent sessions, without disconnecting rows another poller owns", () => {
    let now = 0;
    const r = new HookRegistry({ ttlMs: 100, nowFn: () => now, ownedElsewhere: (id) => id === "c1" });
    r.report({ source: "claude", sessionId: "c1", status: "waiting" });
    r.report({ source: "custom", sessionId: "job", status: "thinking" });
    now = 100;
    expect(r.expire()).toEqual([expect.objectContaining({ sessionId: "custom:job", status: "disconnected" })]);
    expect(r.liveEvents()).toEqual([]);
  });
});

describe("hook client mapping", () => {
  it("maps Claude Code and Gemini CLI hook events", () => {
    expect(statusForHook({ hook_event_name: "UserPromptSubmit" })).toBe("thinking");
    expect(statusForHook({ hook_event_name: "BeforeAgent" })).toBe("thinking");
    expect(statusForHook({ hook_event_name: "Stop" })).toBe("waiting");
    expect(statusForHook({ hook_event_name: "AfterAgent" })).toBe("waiting");
    expect(statusForHook({ hook_event_name: "PermissionRequest" })).toBe("permission_required");
    expect(statusForHook({ hook_event_name: "Notification", notification_type: "permission_prompt" })).toBe("permission_required");
    expect(statusForHook({ hook_event_name: "Notification", notification_type: "ToolPermission" })).toBe("permission_required");
    expect(statusForHook({ hook_event_name: "Notification", notification_type: "idle_prompt" })).toBe("waiting");
    expect(statusForHook({ hook_event_name: "Notification", message: "Claude needs your permission to use Bash" })).toBe("permission_required");
    expect(statusForHook({ hook_event_name: "Notification", notification_type: "auth_success" })).toBeNull();
    expect(statusForHook({ hook_event_name: "SessionEnd" })).toBe("disconnected");
    expect(statusForHook({ hook_event_name: "SubagentStop" })).toBeNull();
  });
  it("builds a report only when there is a session and a status", () => {
    expect(reportForHook({ hook_event_name: "Stop", session_id: "s", cwd: "/w", transcript_path: "/t.jsonl" }, "claude"))
      .toEqual({ source: "claude", sessionId: "s", status: "waiting", cwd: "/w", transcriptPath: "/t.jsonl" });
    expect(reportForHook({ hook_event_name: "Stop" }, "claude")).toBeNull();
  });
});

describe("hook HTTP server", () => {
  let server: Server;
  let base: string;
  const events: StatusEvent[] = [];
  beforeAll(async () => {
    server = startHookServer({ port: 0, registry: new HookRegistry(), onEvent: (e) => events.push(e) });
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  const post = (body: unknown, headers: Record<string, string> = { "content-type": "application/json" }) =>
    fetch(`${base}/v1/status`, { method: "POST", headers, body: JSON.stringify(body) });

  it("accepts a valid report and forwards the event", async () => {
    const res = await post({ source: "aider", sessionId: "1", status: "waiting", label: "refactor" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, sessionId: "aider:1" });
    expect(events.at(-1)).toMatchObject({ sessionId: "aider:1", status: "waiting", projectLabel: "refactor" });
  });
  it("refuses browser and non-JSON requests", async () => {
    expect((await post({}, { "content-type": "application/json", origin: "https://evil.example" })).status).toBe(403);
    expect((await post({}, { "content-type": "text/plain" })).status).toBe(415);
  });
  it("rejects invalid reports with a reason", async () => {
    const res = await post({ source: "x", sessionId: "1", status: "nope" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/status/);
  });
  it("answers health checks", async () => {
    expect(await (await fetch(`${base}/v1/health`)).json()).toEqual({ ok: true, protocol: 1 });
  });
});

describe("HookRegistry ignoreReport", () => {
  it("drops reports the filter rejects", () => {
    const r = new HookRegistry({ ignoreReport: (rep) => rep.sessionId === "helper" });
    expect(r.report({ source: "claude", sessionId: "helper", status: "thinking" })).toBeNull();
    expect(r.report({ source: "claude", sessionId: "real", status: "thinking" })).not.toBeNull();
  });
  it("forgets rows without emitting", () => {
    const r = new HookRegistry();
    r.report({ source: "claude", sessionId: "c", status: "waiting" });
    r.forget("c");
    expect(r.statusFor("c")).toBeUndefined();
    expect(r.liveEvents()).toEqual([]);
  });
});
