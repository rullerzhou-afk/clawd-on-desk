"use strict";

// Run the real hook on every host with only the Windows OS identity surface
// represented by a fixture. Any hook-side process walk is a test failure.
const fs = require("node:fs"), path = require("node:path"), cp = require("node:child_process");
const Module = require("node:module");
Object.defineProperty(process, "platform", { value: "win32" });
const root = path.resolve(__dirname, "../..");
const cfg = require(path.join(root, "hooks/server-config"));
const readContext = cfg.readWindowsProcessChainHookContext;
cfg.readWindowsProcessChainHookContext = (agent, options) => readContext(agent,
  { ...options, runtimeConfigPath: process.env.CLAWD_HANDOFF_RUNTIME });
const attempts = [];
for (const method of ["exec", "execFile", "execSync", "execFileSync", "spawn", "spawnSync"]) {
  cp[method] = () => { attempts.push(method); throw new Error("unexpected hook-side process query: " + method); };
}
const native = require(path.join(root, "hooks/codebuddy-native-interactions"));
if (process.env.CLAWD_HANDOFF_LOCAL_PID) {
  // Only replace the local process walk; keep the actual HTTP transport and
  // hook callback. An eligible IDE event must have a usable parent PID.
  require(path.join(root, "hooks/shared-process")).createPidResolver = () => () => ({
    stablePid: process.ppid, agentPid: process.ppid, pidChain: [process.ppid],
  });
}
const { createNativeWorkerClaims } = require(path.join(root, "hooks/codebuddy-native-worker-claims"));
const { fileTimeBirth } = require(path.join(root, "hooks/codebuddy-native-handoff"));
const handoffs = [];
native.startNativeInteractionWorker = async (payload, metadata, options = {}) => {
  const eligible = Number.isSafeInteger(metadata.agent_pid) && metadata.agent_pid > 0;
  const ownerPid = Number(process.env.CLAWD_HANDOFF_OWNER), sourcePid = Number(process.env.CLAWD_HANDOFF_SOURCE);
  const manager = createNativeWorkerClaims({ runtimeConfigPath: process.env.CLAWD_HANDOFF_RUNTIME,
    processIdentities: ids => Object.fromEntries(ids.map(id => {
      try { process.kill(id, 0); } catch { return [id, { status: "dead" }]; }
      const time = id === process.pid ? { high: 30, low: 1001 } : id === ownerPid
        ? { high: 20, low: 1002 } : id === sourcePid ? { high: 10, low: 1003 } : null;
      return [id, time ? { status: "alive", birth: fileTimeBirth(time) } : { status: "unknown" }];
    })) });
  const claim = eligible && options.nativeAuthority ? manager.reserve(payload, options.nativeAuthority) : null;
  const released = claim ? manager.releaseReserved(claim) : false;
  handoffs.push({ payload, metadata, eligible, reservation: !!claim, released });
  return eligible;
};
process.on("exit", () => fs.writeFileSync(process.env.CLAWD_HANDOFF_RESULT, JSON.stringify({ handoffs, attempts })));
if (process.env.CLAWD_HANDOFF_BASELINE) {
  const original = Module._extensions[".js"];
  Module._extensions[".js"] = (mod, filename) => filename === path.join(root, "hooks/codebuddy-hook.js")
    ? mod._compile(fs.readFileSync(process.env.CLAWD_HANDOFF_BASELINE, "utf8"), filename) : original(mod, filename);
}
