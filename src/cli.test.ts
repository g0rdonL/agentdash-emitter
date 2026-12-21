import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs module without types
import { parseArgs, launchdPlist, systemdUnit, DEFAULT_BACKEND_URL } from "../bin/agentdash-emitter.mjs";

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
});
