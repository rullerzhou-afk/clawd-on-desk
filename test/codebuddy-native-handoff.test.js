"use strict";

const { test } = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os"), http = require("node:http");
const { EventEmitter, once } = require("node:events");
const { spawn, execFileSync } = require("node:child_process");
const cfg = require("../hooks/server-config");
const handoff = require("../hooks/codebuddy-native-handoff");
const { handleStatePost } = require("../src/server-route-state");
const initState = require("../src/state"), loader = require("../src/theme-loader");
const { createTranslator } = require("../src/i18n");
const { resolveSessionIdentity } = require("../src/session-key");
const { createServerWindowsProcessMetadataResolver } = require("../src/server-windows-process-metadata");
const { NESTED_TERMINAL_ENV } = require("../hooks/shared-process");
const sid = "8b4f821d-9c08-4cbe-bc2d-d1a19a5df056", turn = "a".repeat(32);
const transcript = path.join(os.tmpdir(), sid + ".jsonl");
const payload = event => ({ hook_event_name: event, session_id: sid, generation_id: turn,
  transcript_path: transcript, client: "CodeBuddyIDE", version: "2.188.1" });
const observation = port => ({ ownerPid: process.pid, port, version: 1, instanceGeneration: "native-handoff-test",
  agentId: "codebuddy", agentMode: "b1a-authoritative" });
const body = event => ({ agent_id: "codebuddy", hook_source: "codebuddy-hook", session_id: sid,
  codebuddy_client: "CodeBuddyIDE", codebuddy_generation_id: turn, transcript_path: transcript,
  event, state: event === "SessionStart" ? "idle" : "thinking" });

function reply(request, metadata = { agentPid: process.pid, sourcePid: process.pid, pidChain: [process.pid], editor: null }) {
  return handoff.encode({ ...request, metadata: { hookBirth: "639320000000000001", agentBirth: "639320000000000002",
    sourceBirth: "639320000000000003", ...metadata } });
}

test("native handoff is strictly bound to one request, runtime and live authoritative PID tuple", () => {
  assert.equal(handoff.HEADER, cfg.CLAWD_CODEBUDDY_HANDOFF_HEADER);
  const obs = observation(49200), request = handoff.createNativeHandoffRequest(payload("SessionStart"), obs, process.pid);
  assert.ok(request);
  const header = reply(request), read = (value, runtime = obs, port = obs.port) =>
    handoff.readNativeHandoffResponse(value, request, runtime, port, () => true);
  assert.deepEqual(read(header)?.metadata, { agent_pid: process.pid, source_pid: process.pid, pid_chain: [process.pid] });
  assert.equal(read(header)?.authority.hook.birth, "639320000000000001");
  for (const patch of [{ nonce: "b".repeat(64) }, { ownerPid: process.pid + 1 }, { hookPid: process.pid + 1 },
    { port: obs.port + 1 }, { instanceGeneration: "other-runtime" }, { sessionId: "92850b35-875f-4a72-a892-183dc04899f4" },
    { generationId: "b".repeat(32) }, { transcriptPath: path.join(os.tmpdir(), "other", sid + ".jsonl") },
    { event: "UserPromptSubmit" }, { runtimeVersion: "2.189.0" }, { client: "CLI" }]) assert.equal(read(reply({ ...request, ...patch })), null);
  for (const value of [undefined, [header], "bad header", header + "=", "e30=", "A".repeat(8196)]) assert.equal(read(value), null);
  assert.equal(handoff.decode("Zh=="), null, "noncanonical base64 pad bits are rejected");
  for (const metadata of [{ agentPid: 0, sourcePid: process.pid, pidChain: [process.pid], editor: null },
    { agentPid: process.pid, sourcePid: process.pid, pidChain: [process.pid, process.pid], editor: null },
    { agentPid: process.pid, sourcePid: process.pid, pidChain: [process.pid + 1, process.pid], editor: null }]) {
    assert.equal(read(reply(request, metadata)), null);
  }
  assert.equal(read(header, { ...obs, ownerPid: process.pid + 1 }), null);
  assert.equal(read(header, { ...obs, agentMode: "shadow" }), null);
  assert.equal(read(header, obs, obs.port + 1), null);
  assert.equal(handoff.readNativeHandoffResponse(header, request, obs, obs.port, () => false), null);
  for (const patch of [{ client: "CLI" }, { version: "2.188.0" }, { hook_event_name: "Stop" }, { transcript_path: "/bad" }]) {
    assert.equal(handoff.createNativeHandoffRequest({ ...payload("SessionStart"), ...patch }, obs, process.pid), null);
  }
});

test("FILETIME conversion retains 100ns precision and uses the .NET UTC ticks epoch", () => {
  const low = 4294967295, high = 31234567;
  const expected = ((BigInt(high) << 32n) | BigInt(low)) + 504911232000000000n;
  assert.equal(handoff.fileTimeBirth({ high, low }), expected.toString());
  assert.notEqual(expected.toString(), Number(expected).toString(), "conversion must not lose low FILETIME bits");
  for (const value of [null, { high: -1, low: 5 }, { high: 1, low: 4294967296 }, { high: 0, low: 0 }]) {
    assert.equal(handoff.fileTimeBirth(value), null);
  }
});

async function owner(t, options = {}) {
  loader.init(path.join(__dirname, "../src"));
  const requests = [], resolverCalls = [];
  const ctx = { theme: loader.loadTheme("clawd"), t: createTranslator(() => "en"), lang: "en", pendingPermissions: [],
    playSound() {}, sendToRenderer() {}, sendToHitWin() {}, syncHitWin() {}, buildContextMenu() {}, buildTrayMenu() {},
    isAgentEnabled: () => true, isAgentPermissionsEnabled: () => true,
    getBubblePolicy: () => ({ enabled: true, autoCloseMs: 0 }), permLog() {}, ...options.ctx };
  const state = initState(ctx);
  ctx.sessions = state.sessions; ctx.STATE_SVGS = state.STATE_SVGS;
  ctx.updateSession = options.updateSession || state.updateSession; ctx.setState = state.setState;
  const runtime = { version: 1, instanceGeneration: "native-handoff-test", agents: { codebuddy: options.mode || "b1a-authoritative" } };
  const server = http.createServer((req, res) => {
    const received = { headers: req.headers, port: req.socket.localPort };
    const original = res.writeHead.bind(res);
    res.writeHead = (status, headers) => {
      received.status = status;
      if (options.replyPatch && headers?.[handoff.HEADER]) headers = options.replyPatch({ ...headers });
      return original(status, headers);
    };
    requests.push(received);
    if (options.recordBody) {
      let data = "";
      req.on("data", chunk => data += chunk);
      req.once("end", () => { received.body = JSON.parse(data); });
    }
    handleStatePost(req, res, { ctx, shouldDropForDnd: () => ctx.doNotDisturb === true,
      createRequestHookRecorder: () => ({ acceptedUnlessDnd() {}, droppedByDisabled() {}, droppedByDnd() {},
        droppedInvalidAgent() {}, droppedUnsupported() {} }), codexOfficialTurns: new Map(),
      isWinHost: options.isWinHost !== false, windowsProcessChainRuntime: runtime,
      remoteProfile: options.remoteProfile,
      resolveWindowsProcessMetadata: input => { resolverCalls.push(input); return options.result || {
        ...createServerWindowsProcessMetadataResolver({ queryProcess: id => {
          const agentPid = input.hookPid === process.pid ? process.ppid : process.pid;
          const sourcePid = input.hookPid === process.pid ? process.ppid : process.ppid;
          if (id === input.hookPid) return { ok: true, pid: id, parentPid: agentPid, name: "node.exe", creationTime: { high: 30, low: 1001 } };
          if (id === agentPid) return { ok: true, pid: id, parentPid: agentPid === sourcePid ? 4 : sourcePid,
            name: "agent-harness.exe", creationTime: { high: 20, low: 1002 } };
          if (id === sourcePid) return { ok: true, pid: id, parentPid: 4, name: "codebuddy cn.exe", creationTime: { high: 10, low: 1003 } };
          if (id === 4) return { ok: true, pid: id, parentPid: 0, name: "explorer.exe", creationTime: { high: 1, low: 1 } };
          return { ok: false };
        } })(input) }; },
    });
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(async () => { state.cleanup(); server.closeAllConnections(); server.close(); });
  return { server, state, ctx, port: server.address().port, runtime, requests, resolverCalls };
}

async function send(o, packet, request, overrides = {}) {
  return new Promise(resolve => cfg.postStateToRunningServer(JSON.stringify(packet), {
    runtimePort: o.port, preferredPort: o.port, platform: "win32", remote: false, sshSecure: false, timeoutMs: 1000,
    windowsProcessChain: { platform: "win32", agentId: "codebuddy", hookPid: process.pid, runtimeObservation: observation(o.port) },
    codebuddyNativeHandoff: handoff.encode(request), ...overrides,
  }, (ok, port, header, eligible) => resolve({ ok, port, header, eligible })));
}

test("state handoff uses accepted canonical server metadata and ignores all body process claims", async t => {
  const o = await owner(t), request = handoff.createNativeHandoffRequest(payload("SessionStart"), observation(o.port), process.pid);
  const response = await send(o, { ...body("SessionStart"), agent_pid: 123, source_pid: 456, pid_chain: [123, 456] }, request);
  assert.equal(response.ok, true); assert.ok(response.header); assert.equal(response.eligible, true);
  assert.deepEqual(handoff.readNativeHandoffResponse(response.header, request, observation(o.port), response.port, () => true)?.metadata,
    { agent_pid: process.ppid, source_pid: process.ppid, pid_chain: [process.pid, process.ppid, 4] });
  const canonical = o.state.sessions.get(resolveSessionIdentity(sid, "local").sessionId);
  assert.equal(canonical.agentPid, process.ppid);
  assert.deepEqual(canonical.pidChain, [process.ppid, 4], "only the handoff prepends the hook, not canonical metadata");
  assert.equal(o.resolverCalls.length, 1, "handoff reuses the single existing authoritative walk");
});

test("state handoff remains absent on failed updates, unsupported modes, sources and permission gates", async t => {
  for (const options of [{ mode: "legacy" }, { mode: "shadow" }, { isWinHost: false }, { updateSession: () => false },
    { result: { status: "unavailable" } }, { ctx: { doNotDisturb: true } }, { ctx: { isAgentEnabled: () => false } },
    { ctx: { isAgentPermissionsEnabled: () => false } }, { ctx: { getBubblePolicy: () => ({ enabled: false }) } },
    { remoteProfile: { profileId: "test-remote", displayHost: "server" } }]) {
    const o = await owner(t, options), req = handoff.createNativeHandoffRequest(payload("SessionStart"), observation(o.port), process.pid);
    assert.equal((await send(o, body("SessionStart"), req)).header, undefined, JSON.stringify(options));
  }
  for (const patch of [{ host: "remote" }, { wsl_distro: "Ubuntu" }, { wsl_sourced: true }, { headless: true },
    { subagent_id: "child" }, { codebuddy_client: "CLI" }, { codebuddy_generation_id: "b".repeat(32) }]) {
    const o = await owner(t), req = handoff.createNativeHandoffRequest(payload("SessionStart"), observation(o.port), process.pid);
    const result = await send(o, { ...body("SessionStart"), ...patch }, req);
    assert.equal(result.header, undefined, JSON.stringify(patch));
    assert.equal(result.eligible, false, JSON.stringify(patch));
  }
});

test("local CodeBuddy workers require affirmative eligibility from the accepted state POST", async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-native-eligibility-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const runtime = path.join(temp, ".clawd/runtime.json"), result = path.join(temp, "result.json");
  const env = { ...process.env, HOME: temp, USERPROFILE: temp, TMP: temp, TEMP: temp, TMPDIR: temp,
    CLAWD_HANDOFF_RUNTIME: runtime, CLAWD_HANDOFF_RESULT: result, CLAWD_HANDOFF_LOCAL_PID: "1" };
  for (const key of ["CLAWD_REMOTE", "CLAWD_SSH_REMOTE", "CLAWD_REMOTE_IDENTITY_PATH", "WSL_DISTRO_NAME", "NODE_OPTIONS",
    ...NESTED_TERMINAL_ENV]) delete env[key];
  const cli = { ...payload("Notification"), client: "CLI", notification_type: "permission_prompt" };
  for (const mode of ["legacy", "shadow"]) {
    const o = await owner(t, { mode });
    assert.ok(cfg.writeRuntimeConfig(o.port, { runtimeConfigPath: runtime, ownerPid: process.pid, windowsProcessChain: o.runtime }));
    for (const packet of [payload("SessionStart"), payload("UserPromptSubmit"), cli]) {
      for (const enabled of [false, true]) {
        o.ctx.isAgentEnabled = () => enabled;
        const before = o.requests.length;
        const child = spawn(process.execPath, ["-r", path.join(__dirname, "helpers/codebuddy-native-handoff-probe.js"),
          path.join(__dirname, "../hooks/codebuddy-hook.js")], { env, stdio: ["pipe", "pipe", "pipe"] });
        let stdout = "", stderr = "";
        child.stdout.on("data", chunk => stdout += chunk); child.stderr.on("data", chunk => stderr += chunk);
        child.stdin.end(JSON.stringify(packet));
        const [code] = await once(child, "close");
        assert.equal(code, 0, stderr); assert.equal(stdout, "{}\n");
        assert.equal(o.requests.length - before, 1, "204 is a completed state delivery, not a reason to retry");
        assert.equal(o.requests.at(-1).status, enabled ? 200 : 204);
        const report = JSON.parse(fs.readFileSync(result));
        assert.equal(report.handoffs.length, enabled ? 1 : 0, [mode, packet.hook_event_name, enabled].join(":"));
      }
    }
  }
});

test("a delivered state can still be ineligible for native work", async t => {
  for (const options of [{ updateSession: () => false }, { ctx: { doNotDisturb: true } },
    { ctx: { isAgentPermissionsEnabled: () => false } }, { ctx: { getBubblePolicy: () => ({ enabled: false }) } },
    { mode: "b1a-authoritative" }, { remoteProfile: { profileId: "other", displayHost: "server" } }]) {
    const o = await owner(t, { mode: "legacy", ...options });
    const result = await send(o, body("SessionStart"), null, { windowsProcessChain: null });
    assert.equal(result.ok, true);
    assert.equal(result.eligible, false);
  }
});

test("the real authoritative hook preserves Orca state and worker metadata without a process query or cache write", async t => {
  const o = await owner(t, { recordBody: true }), temp = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-native-handoff-"));
  const orcaPaneKey = "8ce1fff7-tab:9813824b-leaf";
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const runtime = path.join(temp, ".clawd/runtime.json");
  assert.equal(cfg.writeRuntimeConfig(o.port, { runtimeConfigPath: runtime, ownerPid: process.pid,
    windowsProcessChain: { version: 1, instanceGeneration: o.runtime.instanceGeneration, agents: o.runtime.agents } }), true);
  const runtimeBefore = fs.readFileSync(runtime);
  for (const event of ["SessionStart", "UserPromptSubmit"]) {
    const resultFile = path.join(temp, event + ".json");
    const env = { ...process.env, HOME: temp, USERPROFILE: temp, TMP: temp, TEMP: temp, TMPDIR: temp,
      CLAWD_HANDOFF_RUNTIME: runtime, CLAWD_HANDOFF_RESULT: resultFile,
      CLAWD_HANDOFF_OWNER: String(process.pid), CLAWD_HANDOFF_SOURCE: String(process.ppid),
      TERM_PROGRAM: "Orca", ORCA_PANE_KEY: orcaPaneKey };
    for (const key of ["CLAWD_REMOTE", "CLAWD_SSH_REMOTE", "CLAWD_REMOTE_IDENTITY_PATH", "WSL_DISTRO_NAME", "NODE_OPTIONS",
      ...NESTED_TERMINAL_ENV]) delete env[key];
    const child = spawn(process.execPath, ["-r", path.join(__dirname, "helpers/codebuddy-native-handoff-probe.js"),
      path.join(__dirname, "../hooks/codebuddy-hook.js")], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = ""; child.stdout.on("data", b => stdout += b); child.stderr.on("data", b => stderr += b);
    child.stdin.end(JSON.stringify(payload(event)));
    const [code] = await once(child, "close"); assert.equal(code, 0, stderr); assert.equal(stdout, "{}\n");
    const report = JSON.parse(fs.readFileSync(resultFile));
    assert.deepEqual(report.attempts, []); assert.equal(report.handoffs.length, 1);
    assert.equal(report.handoffs[0].eligible, true); assert.equal(report.handoffs[0].metadata.agent_pid, process.pid);
    assert.equal(report.handoffs[0].metadata.source_pid, process.ppid);
    assert.equal(report.handoffs[0].metadata.pid_chain[0], child.pid);
    assert.equal(o.requests.at(-1).body.orca_pane_key, orcaPaneKey, "the actual state request keeps the hook's pane key");
    assert.equal(report.handoffs[0].metadata.orca_pane_key, orcaPaneKey, "worker metadata merges into the original state body");
    assert.equal(report.handoffs[0].reservation, true, "the original claim gate consumes the runtime and birth pin");
    assert.equal(report.handoffs[0].released, true);
    assert.equal(o.resolverCalls.at(-1).hookPid, child.pid);
  }
  assert.deepEqual(fs.readFileSync(runtime), runtimeBefore);
  assert.equal(fs.readdirSync(temp).some(file => file.includes("pid-cache")), false);
});

test("the real authoritative hook refuses old, missing and mismatched response handoffs", async t => {
  for (const responsePatch of ["missing", "no-opt-in", "nonce", "owner", "instance", "tuple", "port", "oversized"]) {
    const o = await owner(t, { replyPatch: headers => {
      const decoded = handoff.decode(headers[handoff.HEADER]);
      if (responsePatch === "missing") delete headers[handoff.HEADER];
      else if (responsePatch === "no-opt-in") delete headers[cfg.CLAWD_CODEBUDDY_ELIGIBLE_HEADER];
      else if (responsePatch === "oversized") headers[handoff.HEADER] = "A".repeat(8196);
      else {
        const patch = responsePatch === "nonce" ? { nonce: "b".repeat(64) } : responsePatch === "owner" ? { ownerPid: process.pid + 1 }
          : responsePatch === "instance" ? { instanceGeneration: "previous-runtime" } : responsePatch === "tuple" ? { generationId: "b".repeat(32) }
          : { port: decoded.port + 1 };
        headers[handoff.HEADER] = handoff.encode({ ...decoded, ...patch });
      }
      return headers;
    } });
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-native-handoff-reject-"));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const runtime = path.join(temp, ".clawd/runtime.json"), resultFile = path.join(temp, "result.json");
    assert.equal(cfg.writeRuntimeConfig(o.port, { runtimeConfigPath: runtime, ownerPid: process.pid,
      windowsProcessChain: { version: 1, instanceGeneration: o.runtime.instanceGeneration, agents: o.runtime.agents } }), true);
    const env = { ...process.env, HOME: temp, USERPROFILE: temp, TMP: temp, TEMP: temp, TMPDIR: temp,
      CLAWD_HANDOFF_RUNTIME: runtime, CLAWD_HANDOFF_RESULT: resultFile,
      CLAWD_HANDOFF_OWNER: String(process.pid), CLAWD_HANDOFF_SOURCE: String(process.ppid) };
    for (const key of ["CLAWD_REMOTE", "CLAWD_SSH_REMOTE", "CLAWD_REMOTE_IDENTITY_PATH", "WSL_DISTRO_NAME", "NODE_OPTIONS"]) delete env[key];
    const child = spawn(process.execPath, ["-r", path.join(__dirname, "helpers/codebuddy-native-handoff-probe.js"),
      path.join(__dirname, "../hooks/codebuddy-hook.js")], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = ""; child.stdout.on("data", b => stdout += b); child.stderr.on("data", b => stderr += b);
    child.stdin.end(JSON.stringify(payload("UserPromptSubmit")));
    const [code] = await once(child, "close"); assert.equal(code, 0, stderr); assert.equal(stdout, "{}\n");
    const report = JSON.parse(fs.readFileSync(resultFile));
    assert.deepEqual(report.attempts, [], responsePatch); assert.equal(report.handoffs.length, 0, responsePatch);
  }
});

test("state handoff requires the exact nonce packet and successful live canonical process ancestry", async t => {
  const o = await owner(t);
  const request = handoff.createNativeHandoffRequest(payload("SessionStart"), observation(o.port), process.pid);
  for (const value of [null, "malformed", "A".repeat(8196), handoff.encode({ ...request, hookPid: process.pid + 1 }),
    handoff.encode({ ...request, ownerPid: process.pid + 1 }), handoff.encode({ ...request, port: o.port + 1 }),
    handoff.encode({ ...request, transcriptPath: path.join(os.tmpdir(), "other", sid + ".jsonl") })]) {
    assert.equal((await send(o, body("SessionStart"), request, { codebuddyNativeHandoff: value })).header, undefined);
  }
  const duplicateChain = await owner(t, { result: { status: "ok", sourcePid: process.pid, agentPid: process.pid,
    pidChain: [process.pid, process.pid], editor: null } });
  const req = handoff.createNativeHandoffRequest(payload("SessionStart"), observation(duplicateChain.port), process.pid);
  assert.equal((await send(duplicateChain, body("SessionStart"), req)).header, undefined);
});

test("transport passes handoff once only on an opted-in marked 200 at the observed port", async () => {
  const port = 49200, obs = observation(port), request = handoff.createNativeHandoffRequest(payload("SessionStart"), obs, process.pid);
  const header = reply(request);
  for (const patch of [{}, { status: 204 }, { status: 200, optIn: false }, { status: 200, badServer: true },
    { status: 200, responseHeader: "A".repeat(8196) }, { status: 200, responseHeader: [header] }, { timeout: true }]) {
    let outgoing, req, callbackValues = [];
    const result = new Promise(resolve => cfg.postStateToPort(port, "{}", 100, (...args) => { callbackValues.push(args); resolve(args); }, {
      platform: "win32", remote: false, sshSecure: false,
      windowsProcessChain: { platform: "win32", agentId: "codebuddy", hookPid: process.pid, runtimeObservation: obs },
      ...(patch.optIn === false ? {} : { codebuddyNativeHandoff: handoff.encode(request) }),
      httpRequest(options, callback) {
        outgoing = options.headers; req = new EventEmitter(); req.destroy = () => {}; req.end = () => {
          if (patch.timeout) { req.emit("timeout"); req.emit("error", new Error("late failure")); return; }
          const res = new EventEmitter(); res.statusCode = patch.status || 200;
          res.headers = { [handoff.HEADER.toLowerCase()]: patch.responseHeader || header,
            ...(patch.badServer ? {} : { [cfg.CLAWD_SERVER_HEADER]: cfg.CLAWD_SERVER_ID }) };
          res.resume = () => {}; res.setEncoding = () => {};
          callback(res); res.emit("data", '{"app":"clawd-on-desk"}'); res.emit("end"); req.emit("error", new Error("late failure"));
        }; return req;
      },
    }));
    const values = await result;
    assert.equal(callbackValues.length, 1);
    const expected = !Object.keys(patch).length ? header : undefined;
    assert.equal(values[2], expected);
    if (patch.optIn === false) assert.equal(outgoing[handoff.HEADER], undefined);
  }
});

test("a native opt-in requires a marked 200 and survives fallback port discovery", async () => {
  for (const [status, marker, header, expected] of [
    [200, true, "1", true], [204, true, "1", false], [200, true, undefined, false],
    [200, false, "1", false], [200, true, "1, 1", false], [200, true, ["1"], false],
  ]) {
    const result = await new Promise(resolve => cfg.postStateToRunningServer("{}", {
      remote: false, sshSecure: false, runtimePort: null, probePort: (_port, _timeout, cb) => cb(true),
      httpRequest(_options, callback) {
        const req = new EventEmitter();
        req.end = () => {
          const res = new EventEmitter(); res.statusCode = status;
          res.headers = { [cfg.CLAWD_CODEBUDDY_ELIGIBLE_HEADER.toLowerCase()]: header,
            ...(marker ? { [cfg.CLAWD_SERVER_HEADER]: cfg.CLAWD_SERVER_ID } : {}) };
          res.resume = res.setEncoding = () => {};
          callback(res); res.emit("data", '{"app":"clawd-on-desk"}'); res.emit("end");
        };
        return req;
      },
    }, (ok, port, _handoff, eligible) => resolve({ ok, port, eligible })));
    assert.deepEqual(result, { ok: true, port: cfg.SERVER_PORTS[0], eligible: expected });
  }
});

test("a compatibility fallback port can accept state without supplying native handoff authority", async () => {
  const obs = observation(49200), request = handoff.createNativeHandoffRequest(payload("SessionStart"), obs, process.pid);
  const header = reply(request), attempts = [];
  const result = await new Promise(resolve => cfg.postStateToRunningServer("{}", {
    platform: "win32", remote: false, sshSecure: false, runtimePort: obs.port, preferredPort: obs.port,
    windowsProcessChain: { platform: "win32", agentId: "codebuddy", hookPid: process.pid, runtimeObservation: obs },
    codebuddyNativeHandoff: handoff.encode(request),
    probePort(_port, _timeout, callback) { callback(true); },
    httpRequest(options, callback) {
      const outgoing = options.headers, req = new EventEmitter(); req.destroy = () => {};
      req.end = () => {
        attempts.push({ port: options.port, header: outgoing[handoff.HEADER] });
        if (options.port === obs.port) { req.emit("error", new Error("original owner unavailable")); return; }
        const res = new EventEmitter(); res.statusCode = 200;
        res.headers = { [cfg.CLAWD_SERVER_HEADER]: cfg.CLAWD_SERVER_ID, [handoff.HEADER.toLowerCase()]: header };
        res.resume = () => {}; callback(res);
      };
      return req;
    },
  }, (ok, port, raw) => resolve({ ok, port, raw })));
  assert.equal(result.ok, true); assert.notEqual(result.port, obs.port);
  assert.equal(result.raw, undefined, "an unpinned fallback response is state-only");
  assert.equal(attempts[0].header, handoff.encode(request));
  assert.equal(attempts[1].header, undefined);
});
