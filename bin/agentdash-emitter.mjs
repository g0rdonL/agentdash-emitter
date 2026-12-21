#!/usr/bin/env node
// AgentDash emitter CLI.
//   agentdash-emitter --token <key>            run in the foreground
//   agentdash-emitter install --token <key>    run in the background at login
//   agentdash-emitter uninstall                remove the background service
//   agentdash-emitter status                   show whether the service is installed
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

export const DEFAULT_BACKEND_URL = "https://fhtykmlxrvguwgnsrhrm.supabase.co/functions/v1";
const LABEL = "ink.agentdash.emitter";
const SERVICE = "agentdash-emitter";
const here = dirname(realpathSync(fileURLToPath(import.meta.url)));
const pkgRoot = dirname(here);
const entry = join(pkgRoot, "src", "index.ts");
const self = realpathSync(fileURLToPath(import.meta.url));

function usage(code = 0) {
  console.log(`AgentDash emitter — reports your AI coding agents' status to the AgentDash widget.

Usage:
  agentdash-emitter --token <api-key>             run in the foreground
  agentdash-emitter install --token <api-key>     start now and at every login
  agentdash-emitter uninstall                     stop and remove the background service
  agentdash-emitter status                        is the background service installed?

Options:
  --token <key>     API key from https://agentdash.gordonlee.xyz (or env ACCOUNT_TOKEN)
  --backend <url>   backend URL (default ${DEFAULT_BACKEND_URL}; env BACKEND_URL)
  --opencode        also report OpenCode sessions (env OPENCODE_POLLER_ENABLED=1)
  --force           overwrite an existing install

Only session status leaves your machine: no code, prompts or messages.`);
  process.exit(code);
}

export function parseArgs(argv) {
  const out = { cmd: "run", token: undefined, backend: undefined, opencode: false, force: false };
  const args = [...argv];
  if (args[0] && !args[0].startsWith("-")) out.cmd = args.shift();
  while (args.length) {
    const a = args.shift();
    if (a === "--token") out.token = args.shift();
    else if (a === "--backend") out.backend = args.shift();
    else if (a === "--opencode") out.opencode = true;
    else if (a === "--force") out.force = true;
    else if (a === "-h" || a === "--help") out.cmd = "help";
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

function resolveConfig(opts) {
  const token = opts.token ?? process.env.ACCOUNT_TOKEN;
  const backend = (opts.backend ?? process.env.BACKEND_URL ?? DEFAULT_BACKEND_URL).replace(/\/+$/, "");
  const opencode = opts.opencode || process.env.OPENCODE_POLLER_ENABLED === "1";
  return { token, backend, opencode };
}

function tsxLoader() {
  return import.meta.resolve("tsx");
}

function run(cfg) {
  const child = spawn(process.execPath, ["--import", tsxLoader(), entry], {
    stdio: "inherit",
    env: {
      ...process.env,
      BACKEND_URL: cfg.backend,
      ACCOUNT_TOKEN: cfg.token,
      ...(cfg.opencode ? { OPENCODE_POLLER_ENABLED: "1" } : {}),
    },
  });
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
  child.on("exit", (code) => process.exit(code ?? 0));
}

const xml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function launchdPlist({ node, script, token, backend, opencode, logPath, path }) {
  const env = { PATH: path, BACKEND_URL: backend, ACCOUNT_TOKEN: token };
  if (opencode) env.OPENCODE_POLLER_ENABLED = "1";
  const envXml = Object.entries(env)
    .map(([k, v]) => `        <key>${k}</key>\n        <string>${xml(v)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${xml(node)}</string>
        <string>${xml(script)}</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
${envXml}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>10</integer>
    <key>StandardOutPath</key>
    <string>${xml(logPath)}</string>
    <key>StandardErrorPath</key>
    <string>${xml(logPath)}</string>
</dict>
</plist>
`;
}

export function systemdUnit({ node, script, token, backend, opencode, path }) {
  const q = (v) => `"${String(v).replace(/(["\\])/g, "\\$1")}"`;
  return `[Unit]
Description=AgentDash emitter
After=network-online.target

[Service]
ExecStart=${node} ${script}
Environment=PATH=${q(path)}
Environment=BACKEND_URL=${q(backend)}
Environment=ACCOUNT_TOKEN=${q(token)}
${opencode ? "Environment=OPENCODE_POLLER_ENABLED=1\n" : ""}Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`;
}

function paths() {
  const os = platform();
  if (os === "darwin") return { os, file: join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`) };
  if (os === "linux") return { os, file: join(homedir(), ".config", "systemd", "user", `${SERVICE}.service`) };
  return { os, file: null };
}

function install(cfg, force) {
  const { os, file } = paths();
  if (!file) throw new Error(`background install is not supported on ${os}; run in the foreground instead`);
  if (self.includes("/_npx/")) {
    throw new Error("install from a global install, not npx:\n  npm install -g github:g0rdonL/agentdash-emitter\n  agentdash-emitter install --token <key>");
  }
  if (existsSync(file) && !force) throw new Error(`${file} already exists (use --force to replace it)`);
  const path = [dirname(process.execPath), "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
  const spec = { node: process.execPath, script: self, ...cfg, path };
  mkdirSync(dirname(file), { recursive: true });
  if (os === "darwin") {
    const logPath = join(homedir(), "Library", "Logs", "agentdash-emitter.log");
    const uid = process.getuid();
    try { execFileSync("launchctl", ["bootout", `gui/${uid}/${LABEL}`], { stdio: "ignore" }); } catch { /* not loaded */ }
    writeFileSync(file, launchdPlist({ ...spec, logPath }), { mode: 0o600 });
    execFileSync("launchctl", ["bootstrap", `gui/${uid}`, file]);
    console.log(`Installed. Runs at every login. Logs: ${logPath}`);
  } else {
    writeFileSync(file, systemdUnit(spec), { mode: 0o600 });
    execFileSync("systemctl", ["--user", "daemon-reload"]);
    execFileSync("systemctl", ["--user", "enable", "--now", SERVICE]);
    console.log(`Installed. Logs: journalctl --user -u ${SERVICE} -f`);
  }
}

function uninstall() {
  const { os, file } = paths();
  if (!file || !existsSync(file)) return console.log("Not installed.");
  if (os === "darwin") {
    try { execFileSync("launchctl", ["bootout", `gui/${process.getuid()}/${LABEL}`], { stdio: "ignore" }); } catch { /* not loaded */ }
  } else {
    try { execFileSync("systemctl", ["--user", "disable", "--now", SERVICE], { stdio: "ignore" }); } catch { /* not loaded */ }
  }
  rmSync(file);
  console.log("Uninstalled.");
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); usage(1); }
  if (opts.cmd === "help") usage(0);
  if (opts.cmd === "uninstall") return uninstall();
  if (opts.cmd === "status") {
    const { file } = paths();
    return console.log(file && existsSync(file) ? `Installed: ${file}` : "Not installed.");
  }
  const cfg = resolveConfig(opts);
  if (!cfg.token) {
    console.error("An API key is required: --token <key> (create one at https://agentdash.gordonlee.xyz)");
    process.exit(1);
  }
  try {
    if (opts.cmd === "install") return install(cfg, opts.force);
    if (opts.cmd === "run") return run(cfg);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  console.error(`unknown command: ${opts.cmd}`);
  usage(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === self) main();
