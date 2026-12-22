"use strict";

// Linux real-consumer QA. Keep the application and other desktop agents running;
// every invocation owns a fresh output directory, profile, model and hook owner.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const root = path.resolve(__dirname, "../..");
const sourceFiles = [
  "hooks/codebuddy-hook.js", "hooks/codebuddy-install.js",
  "hooks/codebuddy-native-interactions.js", "hooks/codebuddy-native-worker.js",
  "hooks/codebuddy-native-wire.js", "hooks/codebuddy-ide-native.js",
  "src/server-route-codebuddy.js", "src/server-route-permission.js",
  "src/permission.js", "src/state.js", "src/session-automation-identity.js",
  "src/session-automation-coordinator.js", "scripts/manual/codebuddy-native-smoke.js",
  "scripts/manual/codebuddy-native-linux-gates.js",
];
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name); return i < 0 ? fallback : process.argv[i + 1];
};

function sourceEvidence(sourceCommit) {
  const revision = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  return { baseCommit: sourceCommit || (revision.status === 0 ? revision.stdout.trim() : null),
    platform: process.platform, arch: process.arch, hostname: os.hostname(),
    node: process.version, files: Object.fromEntries(sourceFiles.filter(f => fs.existsSync(path.join(root, f)))
      .map(f => [f, crypto.createHash("sha256").update(fs.readFileSync(path.join(root, f))).digest("hex")])) };
}

function run() {
  if (process.platform !== "linux") throw new Error("Run this fixture on the Linux host");
  const cli = arg("--codebuddy-bin", "");
  const electron = arg("--electron-bin", "");
  const node = arg("--node-bin", process.execPath);
  const display = arg("--display", process.env.DISPLAY || "");
  const out = path.resolve(arg("--out", path.join(os.homedir(), "Downloads", "clawd-codebuddy-linux-" + crypto.randomUUID())));
  if (!cli || !electron || !display) throw new Error("Supply --codebuddy-bin, --electron-bin and an existing --display");
  if (fs.existsSync(out)) throw new Error("Output directory already exists; preserve the earlier evidence");
  const version = spawnSync(cli, ["--version"], { encoding: "utf8", timeout: 15000 });
  if (version.status !== 0) throw new Error("Cannot read the actual CodeBuddy CLI version");
  const screen = spawnSync("xdpyinfo", ["-display", display], { encoding: "utf8", timeout: 10000 });
  if (screen.status !== 0) throw new Error("The requested existing X11 display is unavailable");
  const env = { ...process.env, DISPLAY: display }; delete env.ELECTRON_RUN_AS_NODE;
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "display.txt"), screen.stdout);
  const evidence = { ...sourceEvidence(arg("--source-commit", "")), cliVersion: version.stdout.trim(), display };
  fs.writeFileSync(path.join(out, "source-evidence.json"), JSON.stringify(evidence, null, 2));
  const defaults = ["question", "plan-allow", "plan-feedback", "trust", "unknown",
    "dnd", "disabled", "bubbles-disabled", "agent-permissions-disabled",
    "handoff", "cancel", "session-end", "process-exit", "disable-after-selection",
    "remote-allow", "remote-deny", "remote-native"];
  const cases = arg("--cases", defaults.join(",")).split(",").filter(Boolean);
  const summaries = [];
  for (const name of cases) {
    const positive = ["question", "plan-allow", "plan-feedback", "trust", "unknown"].includes(name);
    const caseOut = path.join(out, name);
    const args = positive ? [path.join(__dirname, "codebuddy-native-smoke.js"),
      "--scenario", name === "unknown" ? "question" : name,
      "--receipt-mode", name === "unknown" ? "unknown" : "accepted"]
      : [path.join(__dirname, "codebuddy-native-linux-gates.js"), "--case", name];
    args.push("--codebuddy-bin", cli, "--node-bin", node, "--out", caseOut);
    const log = fs.openSync(path.join(out, name + ".log"), "wx");
    let result;
    try { result = spawnSync(electron, args, { cwd: root, env, stdio: ["ignore", log, log], timeout: 100000 }); }
    finally { fs.closeSync(log); }
    const reportPath = path.join(caseOut, "report.json");
    const report = fs.existsSync(reportPath) ? JSON.parse(fs.readFileSync(reportPath, "utf8")) : {};
    const summary = { case: name, exit: result.status, signal: result.signal, error: result.error?.message,
      completed: report.completed === true, renderer: report.renderer,
      modelCalls: report.modelCalls, modelObservedAnswer: report.modelObservedAnswer,
      modelObservedFeedback: report.modelObservedFeedback, followupAutoApproved: report.followupAutoApproved,
      decisions: report.decisions, remainingCards: report.remainingCards, grantsAfterExit: report.grantsAfterExit,
      cleanExit: report.cleanExit, failure: report.failure || report.uiError };
    summaries.push(summary);
    fs.writeFileSync(path.join(out, "summary.json"), JSON.stringify({ evidence, cases: summaries }, null, 2));
    console.log(JSON.stringify(summary));
    if (result.status !== 0 || !summary.completed) process.exitCode = 1;
  }
}

module.exports = { sourceEvidence };
if (require.main === module) {
  try { run(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
