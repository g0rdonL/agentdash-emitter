import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs module without types
import { parseArgs, launchdPlist, systemdUnit, sourceEnv, DEFAULT_BACKEND_URL } from "../bin/agentdash-emitter.mjs";

describe("agentdash-emitter CLI", () => {
  it("defaults to run", () => {
    expect(parseArgs(["--token", "k"])).toMatchObject({ cmd: "run", token: "k" });
  });
  it("parses install flags", () => {
    expect(parseArgs(["install", "--token", "k", "--opencode", "--force"]))
      .toMatchObject({ cmd: "install", token: "k", opencode: true, force: true });
  });
  it("rejects unknown flags", () => {
    expect(() => parseArgs(["--nope"])).toThrow(/unknown argument/);
  });
  it("defaults the backend to the hosted service", () => {
    expect(DEFAULT_BACKEND_URL).toMatch(/^https:\/\/.+\/functions\/v1$/);
  });
  const spec = { node: "/n", script: "/s.mjs", token: "a&b<c", backend: "https://x", opencode: true, path: "/bin" };
  it("escapes the token in the launchd plist", () => {
    const p = launchdPlist({ ...spec, logPath: "/l" });
    expect(p).toContain("<string>a&amp;b&lt;c</string>");
    expect(p).toContain("OPENCODE_POLLER_ENABLED");
  });
  it("quotes the token in the systemd unit", () => {
    expect(systemdUnit(spec)).toContain('Environment=ACCOUNT_TOKEN="a&b<c"');
  });
  it("parses source switches and notify fields", () => {
    expect(parseArgs(["install", "--token", "k", "--kimi", "--no-codex", "--no-hooks", "--hook-port", "5000"]))
      .toMatchObject({ kimi: true, codex: false, hooks: false, hookPort: 5000 });
    expect(parseArgs(["notify", "--session", "s", "--status", "waiting", "--label", "x", "--source", "aider"]))
      .toMatchObject({ cmd: "notify", session: "s", status: "waiting", label: "x", source: "aider" });
    expect(() => parseArgs(["--hook-port", "99999"])).toThrow(/hook-port/);
    expect(() => parseArgs(["--token"])).toThrow(/needs a value/);
  });
  it("only writes env for non-default sources", () => {
    expect(sourceEnv({})).toEqual({});
    expect(sourceEnv({ opencode: true, kimi: true, codex: false, hooks: false, hookPort: 5000 })).toEqual({
      OPENCODE_POLLER_ENABLED: "1", KIMI_POLLER_ENABLED: "1", CODEX_POLLER: "0", HOOK_SERVER: "0", AGENTDASH_HOOK_PORT: "5000",
    });
    const unit = systemdUnit({ ...spec, kimi: true });
    expect(unit).toContain('Environment=KIMI_POLLER_ENABLED="1"');
    expect(unit).toContain('Environment=OPENCODE_POLLER_ENABLED="1"');
  });
});
