"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { once } = require("node:events");
const { readIdeEndpoint, findIdeEndpoints, connectIdeBridge, nativePending, bridgeIdeNative } = require("../hooks/codebuddy-ide-native");
const sid = "019f9c87-23a9-7d03-a7ac-c11e3270c3b8", turn = "a".repeat(32);

test("IDE endpoint discovery reads only observed ancestors and rejects foreign, symlink and public credentials", () => {
  const reads = [];
  const regular = { isFile: () => true, isSymbolicLink: () => false, size: 200, mode: 0o600,
    uid: process.getuid?.(), ino: 1, dev: 1 };
  let tokenMode = 0o600, symlink = false;
  const fsApi = { lstatSync(file) { reads.push(file); return file.endsWith("b.sock") ? { isSocket: () => true }
    : { ...regular, mode: tokenMode, isSymbolicLink: () => symlink }; },
  openSync: () => 1, fstatSync: () => regular, closeSync() {},
  readFileSync: () => JSON.stringify({ pid: 123, socket: "/tmp/cb-cli-abcdef/b.sock", token: "a".repeat(8) + "-" + "b".repeat(27) }) };
  assert.equal(readIdeEndpoint({ pid_chain: [123] }, { fsApi, alive: () => true, platform: "darwin" }).pid, 123);
  assert.ok(reads.every(file => file.endsWith("123.json") || file.endsWith("b.sock")));
  assert.equal(readIdeEndpoint({ pid_chain: [456] }, { fsApi, alive: () => true, platform: "darwin" }), null);
  tokenMode = 0o644;
  assert.equal(readIdeEndpoint({ pid_chain: [123] }, { fsApi, alive: () => true, platform: "darwin" }), null);
  tokenMode = 0o600; symlink = true;
  assert.equal(readIdeEndpoint({ pid_chain: [123] }, { fsApi, alive: () => true, platform: "darwin" }), null);
});

test("IDE plan approval never picks a broader allow mode and stale turns cannot select an interaction", () => {
  const interaction = { toolName: "ExitPlanMode", toolUseId: "plan" };
  const state = { currentRequestId: turn, pendingPermissions: [{ requestId: "plan", options: [
    { id: "exit-plan-bypass", label: "Bypass", kind: "allow_always" }, { id: "exit-plan-full-access", label: "Full Access", kind: "allow_always" },
    { id: "exit-plan-default", label: "Manual approval", kind: "allow_once" }, { id: "reject", label: "Reject", kind: "reject_once" },
  ] }] };
  assert.equal(nativePending(state, interaction, turn).allow, "exit-plan-default");
  state.pendingPermissions[0].options.push({ id: "exit-plan-restore", label: "Restore previous mode", kind: "allow_once" });
  assert.equal(nativePending(state, interaction, turn).allow, "exit-plan-restore");
  assert.equal(nativePending({ ...state, currentRequestId: "b".repeat(32) }, interaction, turn), null);
  assert.equal(nativePending({ ...state, pendingPermissions: [{ requestId: "plan", options: [{ id: "exit-plan-bypass" }, { id: "reject" }] }] }, interaction, turn), null);
  const singleMode = nativePending({ ...state, pendingPermissions: [{ requestId: "plan", options: [
    { id: "exit-plan-bypass", label: "Yes, and bypass permissions" }, { id: "reject", label: "Keep planning" } ] }] }, interaction, turn);
  assert.equal(singleMode.allow, "exit-plan-bypass");
  assert.equal(singleMode.approvalLabel, "Yes, and bypass permissions");
  assert.equal(nativePending({ ...state, currentRequestId: undefined }, interaction, turn), null);
});

test("Windows native endpoints require the precise CodeBuddy named-pipe shape", () => {
  let socket = "\\\\.\\pipe\\codebuddy-cli-bridge-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const stat = { isFile: () => true, isSymbolicLink: () => false, size: 200, ino: 1, dev: 1, mode: 0o600 };
  const fsApi = { lstatSync: () => stat, openSync: () => 1, fstatSync: () => stat, closeSync() {},
    readFileSync: () => JSON.stringify({ pid: 123, socket, token: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }) };
  const read = () => readIdeEndpoint({ pid_chain: [123] }, { fsApi, platform: "win32", alive: () => true });
  assert.equal(read().pid, 123);
  for (const invalid of ["\\\\.\\pipe\\another-bridge", "\\\\server\\pipe\\codebuddy-cli-bridge-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    "\\\\.\\pipe\\codebuddy-cli-bridge-../escaped", "/tmp/cb-cli-abcdef/b.sock"]) {
    socket = invalid;
    assert.equal(read(), null);
  }
});

test("IDE socket framing preserves Unicode and bounds pending RPC ownership", async t => {
  if (process.platform === "win32") t.skip("Unix fixture; named-pipe validation is covered separately");
  if (process.platform === "win32") return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-cli-")), socketFile = path.join(dir, "b.sock");
  const server = net.createServer(socket => {
    let buffer = ""; socket.setEncoding("utf8");
    socket.on("data", chunk => {
      buffer += chunk; let i;
      while ((i = buffer.indexOf("\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1);
        const value = frame.method === "bridge/initialize" ? { protocolVersion: 1 } : { title: "中文" };
        const bytes = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: value }) + "\n");
        const cut = bytes.indexOf(Buffer.from("中")) + 1;
        if (cut > 0) { socket.write(bytes.subarray(0, cut)); setImmediate(() => socket.write(bytes.subarray(cut))); }
        else socket.write(bytes);
      }
    });
  });
  server.listen(socketFile); await once(server, "listening");
  t.after(async () => { await new Promise(resolve => server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true }); });
  const bridge = await connectIdeBridge({ socket: socketFile, token: "token" });
  assert.deepEqual(await bridge.rpc("conversation/list", {}), { title: "中文" });
  bridge.close();
});

test("IDE question answers use native field IDs and tool completion, never replay an ACK", async () => {
  const interaction = { toolName: "AskUserQuestion", toolUseId: "call1", toolInput: {
    questions: [{ question: "Which?", options: [{ label: "中文", description: "Chinese" }] }] } };
  const nativeState = { currentRequestId: turn, activityState: "waiting", pendingQuestion: {
    requestId: "call1", questions: [{ id: "q_0", question: "Which?", options: ["中文"] }] } };
  const calls = [], clawd = [];
  let finished = false;
  const connectFn = async (_endpoint, { onUpdate }) => ({ closed: false, close() {},
    async rpc(method, params) {
      calls.push({ method, params });
      if (method === "conversation/list") return { conversations: [{ conversationId: sid }] };
      if (method === "conversation/attach") return { subscriptionId: "sub", snapshot: { conversationId: sid, state: nativeState } };
      if (method === "question/respond") {
        finished = true;
        onUpdate({ subscriptionId: "sub", conversationId: sid, state: { currentRequestId: turn, activityState: "idle" } });
      }
      return {};
    } });
  const requestFn = async (_origin, _route, options) => {
    clawd.push(options.body);
    if (options.body.interaction_check) return { status: 200, headers: { "x-clawd-server": "clawd-on-desk" },
      text: JSON.stringify({ authorized: true }) };
    return options.body.interaction_result ? { status: 204, text: "" } : { status: 200,
      headers: { "x-clawd-server": "clawd-on-desk" }, text: JSON.stringify({ confirmation_token: "c".repeat(64),
        decision: { behavior: "allow", answers: { "Which?": "中文" } } }) };
  };
  assert.equal(await bridgeIdeNative({ session_id: sid, generation_id: turn, version: "2.188.1" }, {}, {
    endpoint: {}, connectFn, requestFn, port: 4444, waitMs: 1000, pollMs: 10,
    readInteraction: () => finished ? null : interaction,
    readRecords: () => finished ? [{ type: "function_call_result", sessionId: sid, callId: "call1",
      status: "completed", output: { type: "text", text: " · Which? → 中文" },
      providerData: { conversationRequestId: turn } }] : [] }), true);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.find(call => call.method === "question/respond").params)),
    { conversationId: sid, requestId: "call1", answers: { q_0: ["中文"] } });
  assert.equal(calls.filter(call => call.method === "question/respond").length, 1);
  assert.equal(clawd.at(-1).interaction_result, "accepted");
  assert.equal(calls.at(-1).method, "conversation/detach");
});

test("several IDE workers sharing an app select the endpoint containing the exact conversation", async () => {
  const calls = [];
  const endpoints = [{ pid: 10 }, { pid: 20 }];
  const result = await bridgeIdeNative({ session_id: sid, generation_id: turn }, {}, {
    endpoints, port: 4444, waitMs: 10, readInteraction: () => null, requestFn: async () => { throw new Error("unused"); },
    connectFn: async endpoint => ({ closed: false, close: () => calls.push({ pid: endpoint.pid, method: "close" }),
      async rpc(method) {
        calls.push({ pid: endpoint.pid, method });
        if (method === "conversation/list") return { conversations: [{ conversationId: endpoint.pid === 10 ? "another-session" : sid }] };
        if (method === "conversation/attach") return { subscriptionId: "sub", snapshot: { conversationId: sid,
          state: { currentRequestId: turn, activityState: "completed", hasInflight: false } } };
        return {};
      } }),
  });
  assert.equal(result, false);
  assert.equal(calls.some(call => call.pid === 10 && call.method === "conversation/attach"), false);
  assert.equal(calls.some(call => call.pid === 20 && call.method === "conversation/attach"), true);
  assert.ok(calls.filter(call => call.method === "close").length === 2);
});

test("a shared-harness endpoint must belong to the verified CodeBuddy app ancestry", () => {
  // This fixture deliberately models macOS. Load its path implementation in
  // that platform's namespace even when the test runner is Windows.
  const module = { exports: {} };
  const hookFile = path.join(__dirname, "../hooks/codebuddy-ide-native.js");
  const hookRequire = require("node:module").createRequire(hookFile);
  require("node:vm").runInNewContext(fs.readFileSync(hookFile,"utf8"), {
    module, exports: module.exports, process, Buffer,
    require: name => name === "path" ? path.posix : hookRequire(name),
  }, { filename: hookFile });
  const findPosixIdeEndpoints = module.exports.findIdeEndpoints;
  const regular = { isFile: () => true, isSymbolicLink: () => false, size: 200, mode: 0o600,
    uid: process.getuid?.(), ino: 1, dev: 1 };
  let currentPid;
  const fsApi = {
    readdirSync: () => ["11.json", "22.json", "33.json"],
    lstatSync(file) {
      if (file.endsWith("b.sock")) return { isSocket: () => true };
      if (!["11.json", "22.json", "33.json"].includes(path.basename(file))) {
        const error = new Error("ENOENT"); error.code = "ENOENT"; throw error;
      }
      return regular;
    },
    openSync(file) { currentPid = Number(path.basename(file).replace(".json", "")); return 1; },
    fstatSync: () => regular, closeSync() {},
    readFileSync(file) {
      if (typeof file === "string" && file.endsWith("product.json")) return JSON.stringify({ nameShort: "CodeBuddy CN" });
      return JSON.stringify({ pid: currentPid, socket: "/tmp/cb-cli-abcdef/b.sock", token: "a".repeat(36) });
    },
  };
  const found = findPosixIdeEndpoints({ pid_chain: [10, 5], agent_pid: 10 }, { platform: "darwin", fsApi,
    alive: pid => [5, 11, 22, 33].includes(pid), readImage: () => "/Applications/CodeBuddy CN.app/Contents/MacOS/Electron",
    readChain: pid => [pid, pid === 33 ? 99 : 5] });
  assert.deepEqual(Array.from(found,endpoint => endpoint.pid), [11, 22]);
});
