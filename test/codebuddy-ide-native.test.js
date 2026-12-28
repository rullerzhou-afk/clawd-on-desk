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
const modelState = { currentRequestId: turn, activityState: "model", hasInflight: true };
const settledState = { currentRequestId: turn, activityState: "completed", hasInflight: false };
const interactionFor = toolName => ({ toolName, toolUseId: "pending-call", toolInput: toolName === "AskUserQuestion"
  ? { questions: [{ question: "Which?", options: [{ label: "A" }] }] } : {} });
const pendingStateFor = toolName => ({ currentRequestId: turn, activityState: "waiting",
  ...(toolName === "AskUserQuestion" ? { pendingQuestion: { requestId: "pending-call",
    questions: [{ id: "q0", question: "Which?", options: ["A"] }] } } : { pendingPermissions: [{
    requestId: "pending-call", options: toolName === "ExitPlanMode"
      ? [{ id: "exit-plan-default", label: "Manual approval" }, { id: "reject", label: "Reject" }]
      : [{ id: "allow_once", label: "Allow" }, { id: "reject_once", label: "Reject" }] }] }) });
const updateFrame = (state, options = {}) => ({ jsonrpc: "2.0", method: options.method || "conversation/state",
  params: { conversationId: options.sid || sid, subscriptionId: options.subscription || "sub",
    ...(state === undefined ? {} : { state }), ...(options.messages ? { messages: options.messages } : {}) } });

async function socketOwner(t, options = {}) {
  const sockets = new Set(), clients = new Set(), calls = [], reads = [];
  const server = net.createServer(socket => {
    sockets.add(socket); socket.setEncoding("utf8"); socket.setNoDelay(true);
    socket.on("close", () => sockets.delete(socket)); socket.on("error", () => {});
    let buffer = "";
    socket.on("data", chunk => {
      buffer += chunk; let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, index)); buffer = buffer.slice(index + 1); calls.push(frame);
        if (options.onRpc?.(frame, socket) === false) continue;
        if (frame.method === "conversation/attach" && options.closeOnAttach) { socket.destroy(); continue; }
        const result = frame.method === "bridge/initialize" ? { protocolVersion: 1 }
          : frame.method === "conversation/list" ? { conversations: [{ conversationId: options.listSid || sid }] }
          : frame.method === "conversation/attach" ? { subscriptionId: "sub",
            snapshot: { conversationId: options.snapshotSid || sid, state: options.snapshot || modelState } } : {};
        const reply = options.failAttach && frame.method === "conversation/attach"
          ? { jsonrpc: "2.0", id: frame.id, error: { code: -32000 } } : { jsonrpc: "2.0", id: frame.id, result };
        const updates = frame.method === "conversation/attach" ? options.updates || [] : [];
        const frames = options.updatesBeforeReply ? [...updates, reply] : [reply, ...updates];
        // One write deterministically exercises the production parser's
        // synchronous frame dispatch before the attach await can resume.
        socket.write(frames.map(value => JSON.stringify(value) + "\n").join(""));
      }
    });
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(async () => {
    for (const socket of clients) socket.destroy();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  return { calls, reads,
    disconnect: () => { for (const socket of sockets) socket.destroy(); },
    send: frames => { for (const socket of sockets) socket.write(frames.map(frame => JSON.stringify(frame) + "\n").join("")); },
    connectFn: (endpoint, callbacks) => connectIdeBridge(endpoint, { ...callbacks, connect: () => {
      const socket = net.connect(server.address().port, "127.0.0.1"); clients.add(socket); socket.setNoDelay(true);
      socket.on("data", chunk => reads.push(String(chunk))); socket.on("close", () => clients.delete(socket));
      return socket;
    } }),
  };
}

async function discoverWithOwner(owner, toolName = "AskUserQuestion", options = {}) {
  const posts = [], traces = [];
  let transcriptReads = 0;
  const result = await bridgeIdeNative({ session_id: sid, generation_id: turn, version: "2.188.1" }, {}, {
    endpoint: { socket: "isolated-loopback-fixture", token: "fixture" }, port: 4444, waitMs: 60, pollMs: 5,
    connectFn: owner.connectFn,
    readInteraction: () => { transcriptReads++; return interactionFor(toolName); },
    requestFn: async (_origin, _route, request) => { posts.push(request.body); return { status: 204, text: "" }; },
    ...options, trace: value => { traces.push(value); options.trace?.(value); },
  });
  return { result, posts, traces, transcriptReads };
}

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

test("a Windows IDE registry file needs exact file IDs even when lstat omits the device", () => {
  const fileId = 2n ** 54n;
  const regular = { isFile: () => true, isSymbolicLink: () => false, size: 200n, mode: 0o600n };
  const socket = "\\\\.\\pipe\\codebuddy-cli-bridge-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  function read(pathId, fdId, pathDevice = 0n) {
    const fsApi = {
      lstatSync: () => ({ ...regular, ino: pathId, dev: pathDevice }),
      realpathSync: file => file,
      openSync: () => 1,
      fstatSync: () => ({ ...regular, ino: fdId, dev: 17n }),
      readFileSync: () => JSON.stringify({ pid: 123, socket, token: "a".repeat(36) }),
      closeSync() {},
    };
    return readIdeEndpoint({ pid_chain: [123] }, { fsApi, platform: "win32", alive: () => true });
  }
  assert.equal(read(fileId, fileId)?.pid, 123);
  assert.equal(read(fileId, fileId + 1n), null, "adjacent NTFS file IDs must not round together");
  assert.equal(read(0n, 0n), null, "unknown file ID");
  assert.equal(read(fileId, fileId, 12n), null, "different known volume");
});

// A Windows registry with endpoints for PIDs 11 and 33, below one readable product.json.
function windowsRegistry(product) {
  let reading;
  const socket = "\\\\.\\pipe\\codebuddy-cli-bridge-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const stat = { isFile: () => true, isSymbolicLink: () => false, size: 200n, mode: 0o600n, ino: 1n, dev: 1n };
  return {
    readdirSync: () => ["11.json", "33.json"], realpathSync: file => file, closeSync() {}, fstatSync: () => stat,
    lstatSync(file) {
      if (!/[\\/](11|33)\.json$/.test(file)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return stat;
    },
    openSync(file) { reading = Number(path.basename(file, ".json")); return 1; },
    readFileSync(file) {
      if (typeof file === "string" && file.endsWith("product.json")) {
        assert.equal(file, "C:\\Programs\\App\\resources\\app\\product.json");
        if (!product) throw new Error("ENOENT");
        return JSON.stringify(product);
      }
      return JSON.stringify({ pid: reading, socket, token: "a".repeat(36) });
    },
  };
}

test("a Windows IDE is found by its own executable name and product identity", () => {
  const intl = { nameShort: "CodeBuddy", nameLong: "WorkBuddy Code", applicationName: "buddy", urlProtocol: "codebuddy" };
  for (const [image, product, expected] of [
    ["CodeBuddy.exe", { nameShort: "CodeBuddy", applicationName: "buddy", urlProtocol: "codebuddy" }, [11]],
    ["CodeBuddy CN.exe", { nameShort: "CodeBuddy CN", applicationName: "buddycn", urlProtocol: "codebuddycn" }, [11]],
    ["CodeBuddy CN Insiders.exe", { nameShort: "CodeBuddy CN Insiders", applicationName: "buddycn-insiders" }, [11]],
    ["WorkBuddy Code.exe", intl, [11]],
    ["workbuddy code.exe", intl, [11]],
    ["WorkBuddy.exe", intl, []],
    ["WorkBuddy AI.exe", intl, []],
    ["WorkBuddy Code Helper.exe", intl, []],
    ["WorkBuddy Code.exe", { nameShort: "Other", nameLong: "WorkBuddy Code", applicationName: "buddy" }, []],
    ["WorkBuddy Code.exe", null, []],
  ]) {
    // 33 belongs to an unrelated app, so its harness must never be picked.
    const found = findIdeEndpoints({ pid_chain: [10, 5], agent_pid: 10 }, { platform: "win32", fsApi: windowsRegistry(product),
      alive: pid => [5, 11, 33].includes(pid), readImage: () => "C:\\Programs\\App\\" + image,
      readChain: pid => [pid, pid === 33 ? 99 : 5] });
    assert.deepEqual(found.map(endpoint => endpoint.pid), expected, image + " " + product?.nameShort);
  }
});

test("the Windows 5.1.0 harness launcher is not mistaken for the main app", () => {
  const product = { nameShort: "CodeBuddy", applicationName: "buddy", urlProtocol: "codebuddy" };
  const app = "C:\\Programs\\App\\WorkBuddy Code.exe";
  // hook 10 <- harness 9 <- launcher 7 <- main app 5 <- 3; chat worker 11 is a child of 5.
  const find = (images, dead = []) => findIdeEndpoints({ pid_chain: [10, 9, 7, 5, 3], agent_pid: 9 }, {
    platform: "win32", fsApi: windowsRegistry(product), alive: pid => !dead.includes(pid),
    readImage: pid => { if (!images[pid]) throw new Error("no such process"); return images[pid] + "\r\n"; },
    readChain: pid => pid === 11 ? [11, 5, 3] : [33, 3],
  }).map(endpoint => endpoint.pid);
  assert.deepEqual(find({ 7: app, 5: app, 3: app }), [11], "only one launcher is stepped over");
  assert.deepEqual(find({ 7: app, 5: app.replace("C:", "c:"), 3: "C:\\Windows\\explorer.exe" }), [11]);
  assert.deepEqual(find({ 7: app, 5: "C:\\Other\\WorkBuddy Code.exe" }), [], "another install is another app");
  assert.deepEqual(find({ 7: app }), [], "an unreadable parent is not trusted");
  assert.deepEqual(find({ 7: app, 5: app }, [5]), []);
  // Older builds have no launcher, and whatever started the app may be unreadable.
  assert.deepEqual(findIdeEndpoints({ pid_chain: [10, 9, 5, 3], agent_pid: 9 }, {
    platform: "win32", fsApi: windowsRegistry(product), alive: () => true,
    readImage: pid => { if (pid !== 5) throw new Error("access denied"); return app; },
    readChain: pid => pid === 11 ? [11, 5, 3] : [33, 3],
  }).map(endpoint => endpoint.pid), [11]);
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

for (const method of ["conversation/state", "conversation/messages"]) {
  for (const toolName of ["AskUserQuestion", "ExitPlanMode", "Bash"]) {
    test(`IDE attach retains coalesced ${method} pending ${toolName} state`, async t => {
      const state = pendingStateFor(toolName);
      const owner = await socketOwner(t, { updates: [updateFrame(state, { method, messages: [{ text: "not cached" }] })] });
      const report = await discoverWithOwner(owner, toolName);
      assert.ok(owner.reads.some(chunk => chunk.includes("snapshot") && chunk.includes(method)), "reply and update share one parser read");
      assert.equal(report.posts.length, 1); assert.equal(report.posts[0].tool_name, toolName);
      assert.equal(report.posts[0].tool_use_id, "pending-call");
      assert.deepEqual(report.traces.find(value => value.stage === "attached").state, state);
      assert.equal(owner.calls.at(-1).method, "conversation/detach");
    });
  }
}

test("IDE attach uses the latest matching state, including resolved, cancelled and new turns", async t => {
  for (const final of [settledState, { ...settledState, activityState: "cancelled" },
    { ...pendingStateFor("AskUserQuestion"), currentRequestId: "b".repeat(32) }]) {
    const owner = await socketOwner(t, { snapshot: pendingStateFor("AskUserQuestion"), updates: [
      updateFrame(pendingStateFor("AskUserQuestion")), updateFrame(final, { method: "conversation/messages" })] });
    const report = await discoverWithOwner(owner);
    assert.deepEqual(report.traces.find(value => value.stage === "attached").state, final);
    assert.equal(report.posts.length, 0); assert.equal(report.transcriptReads, 0, "stale pending snapshots never trigger transcript reads");
  }
});

test("IDE attach ignores foreign identities and messages without a valid state", async t => {
  const state = pendingStateFor("AskUserQuestion");
  const ignored = [updateFrame(settledState, { sid: "another-session" }), updateFrame(settledState, { subscription: "foreign-sub" }),
    updateFrame(undefined, { method: "conversation/messages", messages: [{ text: "body only" }] }),
    updateFrame(null), updateFrame([]), updateFrame("invalid"), updateFrame(settledState, { method: "unrelated/event" })];
  const owner = await socketOwner(t, { updates: [updateFrame(state), ...ignored] });
  const report = await discoverWithOwner(owner);
  assert.equal(report.posts.length, 1); assert.deepEqual(report.traces.find(value => value.stage === "attached").state, state);
  const foreignOwner = await socketOwner(t, { updates: [updateFrame(state, { sid: "another-session" }),
    updateFrame(state, { subscription: "foreign-sub" })] });
  const foreign = await discoverWithOwner(foreignOwner);
  assert.equal(foreign.posts.length, 0); assert.equal(foreign.transcriptReads, 0);
});

test("IDE live updates keep state after message-only frames and ignore wrong subscriptions", async t => {
  const owner = await socketOwner(t);
  const state = pendingStateFor("AskUserQuestion");
  const report = await discoverWithOwner(owner, "AskUserQuestion", { trace: value => {
    if (value.stage === "attached") setImmediate(() => owner.send([updateFrame(state, { method: "conversation/messages" }),
      updateFrame(undefined, { method: "conversation/messages" }), updateFrame(settledState, { subscription: "foreign-sub" })]));
  } });
  assert.deepEqual(report.traces.find(value => value.stage === "attached").state, modelState);
  assert.ok(report.traces.some(value => value.stage === "state" && value.state?.pendingQuestion));
  assert.equal(report.posts.length, 1);
});

test("abandoned IDE candidate callbacks cannot overwrite the selected subscription", async t => {
  const first = await socketOwner(t, { listSid: "another-session" }), second = await socketOwner(t);
  let abandonedCallback;
  const report = await discoverWithOwner(second, "AskUserQuestion", { endpoints: [{ pid: 1 }, { pid: 2 }],
    connectFn: (endpoint, callbacks) => {
      if (endpoint.pid === 1) { abandonedCallback = callbacks.onUpdate; return first.connectFn(endpoint, callbacks); }
      return second.connectFn(endpoint, callbacks);
    }, trace: value => { if (value.stage === "attached") abandonedCallback(updateFrame(pendingStateFor("AskUserQuestion")).params); },
  });
  assert.equal(first.calls.some(value => value.method === "conversation/attach"), false);
  assert.equal(report.posts.length, 0); assert.equal(report.transcriptReads, 0);
});

test("IDE attach cancels on count or byte overflow instead of reviving its snapshot", async t => {
  const state = pendingStateFor("AskUserQuestion");
  const overflows = [{ updatesBeforeReply: true, updates: [updateFrame(state), ...Array.from({ length: 16 }, (_value, index) =>
    updateFrame(modelState, { subscription: "foreign-" + index }))] },
    // A large frame may span socket reads. Sending it before the reply keeps
    // it inside attachment even when TCP splits the server's single write.
    { updatesBeforeReply: true, updates: [updateFrame({ ...state, padding: "x".repeat(256 * 1024) })] }];
  for (const options of overflows) {
    const owner = await socketOwner(t, { snapshot: state, ...options });
    const report = await discoverWithOwner(owner);
    assert.equal(report.result, false); assert.equal(report.posts.length, 0); assert.equal(report.transcriptReads, 0);
    assert.equal(report.traces.some(value => value.stage === "attached"), false);
  }
});

test("IDE attach replaces one subscription's early state without retaining older updates", async t => {
  const state = pendingStateFor("AskUserQuestion");
  const owner = await socketOwner(t, { updates: [
    ...Array.from({ length: 32 }, () => updateFrame(modelState)), updateFrame(state)] });
  const report = await discoverWithOwner(owner);
  assert.equal(report.posts.length, 1); assert.deepEqual(report.traces.find(value => value.stage === "attached").state, state);
});

test("IDE attach abandons a state that cannot be bounded by serialization", async () => {
  const cyclic = {}; cyclic.state = cyclic;
  let update, closed = false, reads = 0, posts = 0;
  const result = await bridgeIdeNative({ session_id: sid, generation_id: turn }, {}, {
    endpoint: {}, port: 4444, readInteraction: () => { reads++; return interactionFor("AskUserQuestion"); },
    requestFn: async () => { posts++; return { status: 204, text: "" }; },
    connectFn: async (_endpoint, callbacks) => {
      update = callbacks.onUpdate;
      return { closed: false, close() { closed = true; }, async rpc(method) {
        if (method === "conversation/list") return { conversations: [{ conversationId: sid }] };
        if (method === "conversation/attach") {
          assert.doesNotThrow(() => update(updateFrame(cyclic).params));
          return { subscriptionId: "sub", snapshot: { conversationId: sid, state: pendingStateFor("AskUserQuestion") } };
        }
        return {};
      } };
    },
  });
  assert.equal(result, false); assert.equal(posts, 0); assert.equal(reads, 0); assert.equal(closed, true);
  update(updateFrame(pendingStateFor("AskUserQuestion")).params);
  assert.equal(posts, 0);
});

test("IDE attach failures and disconnects discard early state and late callbacks", async t => {
  for (const options of [{ failAttach: true }, { closeOnAttach: true }, { snapshotSid: "another-session" }]) {
    const owner = await socketOwner(t, { ...options, updates: [updateFrame(pendingStateFor("AskUserQuestion"))] });
    let update;
    const report = await discoverWithOwner(owner, "AskUserQuestion", { connectFn: (endpoint, callbacks) => {
      update = callbacks.onUpdate; return owner.connectFn(endpoint, callbacks);
    } });
    assert.equal(report.result, false); assert.equal(report.posts.length, 0); assert.equal(report.transcriptReads, 0);
    update(updateFrame(pendingStateFor("AskUserQuestion")).params);
    assert.equal(report.posts.length, 0);
  }
});

test("IDE disconnect still rejects pending RPCs when a close observer throws", async t => {
  const owner = await socketOwner(t, { onRpc: (frame, socket) => {
    if (frame.method !== "fixture/wait") return;
    socket.destroy(); return false;
  } });
  let closes = 0;
  const bridge = await owner.connectFn({ socket: "isolated-loopback-fixture", token: "fixture" }, {
    onClose() { closes++; throw new Error("observer failure"); },
  });
  await assert.rejects(bridge.rpc("fixture/wait", {}), /IDE disconnected/);
  assert.equal(bridge.closed, true); assert.equal(closes, 1);
});

for (const outcome of ["error", "timeout", "disconnect", "queued", "missing-id", "blank-id", "wrong-id", "success", "plain-reject"]) {
  test(`IDE plan feedback ${outcome} reports only its confirmed delivery and never retries`, async t => {
    const owner = await socketOwner(t, { snapshot: pendingStateFor("ExitPlanMode"), onRpc: (frame, socket) => {
      if (frame.method === "permission/respond") {
        socket.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {} }) + "\n"
          + JSON.stringify(updateFrame(settledState)) + "\n");
        return false;
      }
      if (frame.method !== "prompt/submit") return;
      if (outcome === "timeout") return false;
      if (outcome === "disconnect") { socket.destroy(); return false; }
      const response = outcome === "error" ? { error: { code: -32000 } }
        : { result: { ...(outcome === "missing-id" ? {} : { requestId: outcome === "blank-id" ? " "
          : outcome === "wrong-id" ? 17 : "b".repeat(32) }), queued: outcome === "queued" } };
      socket.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, ...response }) + "\n");
      return false;
    } });
    const requests = [];
    const result = await bridgeIdeNative({ session_id: sid, generation_id: turn, version: "2.188.1" }, {}, {
      endpoint: { socket: "isolated-loopback-fixture", token: "fixture" }, port: 4444, waitMs: 120, pollMs: 5,
      readInteraction: () => interactionFor("ExitPlanMode"),
      connectFn: async (endpoint, callbacks) => {
        const connection = await owner.connectFn(endpoint, callbacks), rpc = connection.rpc;
        connection.rpc = (method, params, timeoutMs) => rpc(method, params, method === "prompt/submit" ? 30 : timeoutMs);
        return connection;
      },
      requestFn: async (_origin, _route, options) => {
        requests.push(options.body);
        if (options.body.interaction_check) return { status: 200, headers: { "x-clawd-server": "clawd-on-desk" },
          text: JSON.stringify({ authorized: true }) };
        if (options.body.interaction_result) return { status: 204, text: "" };
        return { status: 200, headers: { "x-clawd-server": "clawd-on-desk" }, text: JSON.stringify({
          confirmation_token: "c".repeat(64), decision: { behavior: "deny",
            ...(outcome === "plain-reject" ? {} : { message: "Refine the plan" }) } }) };
      },
    });
    const accepted = ["success", "plain-reject"].includes(outcome);
    assert.equal(requests.at(-1).interaction_result, accepted ? "accepted" : "unknown");
    assert.equal(result, accepted);
    assert.equal(owner.calls.filter(frame => frame.method === "permission/respond").length, 1);
    const prompts = owner.calls.filter(frame => frame.method === "prompt/submit");
    assert.equal(prompts.length, outcome === "plain-reject" ? 0 : 1);
    if (prompts.length) assert.equal(prompts[0].params.prompt, "Refine the plan");
    assert.equal(requests.filter(body => body.interaction_result).length, 1);
  });
}

for (const change of ["new-turn", "same-turn-inflight", "same-turn-pending", "same-turn-question", "disconnect", "authorization-denied", "stable"]) {
  test(`IDE feedback rechecks ${change} after its second authorization`, async t => {
    const next = change === "new-turn" ? { ...modelState, currentRequestId: "b".repeat(32) }
      : change === "same-turn-inflight" ? { ...settledState, hasInflight: true }
      : change === "same-turn-pending" ? { ...settledState, pendingPermissions: pendingStateFor("Bash").pendingPermissions }
      : change === "same-turn-question" ? { ...settledState, pendingQuestion: pendingStateFor("AskUserQuestion").pendingQuestion }
      : settledState;
    const owner = await socketOwner(t, { snapshot: pendingStateFor("ExitPlanMode"), onRpc: (frame, socket) => {
      if (frame.method === "prompt/submit") {
        socket.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { requestId: "b".repeat(32), queued: false } }) + "\n");
        return false;
      }
      if (frame.method !== "permission/respond") return;
      socket.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {} }) + "\n"
        + JSON.stringify(updateFrame(settledState)) + "\n");
      return false;
    } });
    let checks = 0, closed = false, changedObserved = false, release;
    const requests = [];
    const result = await bridgeIdeNative({ session_id: sid, generation_id: turn, version: "2.188.1" }, {}, {
      endpoint: { socket: "isolated-loopback-fixture", token: "fixture" }, port: 4444, waitMs: 120, pollMs: 5,
      readInteraction: () => interactionFor("ExitPlanMode"),
      connectFn: (endpoint, callbacks) => owner.connectFn(endpoint, {
        onUpdate(value) {
          callbacks.onUpdate(value);
          if (checks === 2) { changedObserved = true; release?.(); }
        },
        onClose() { closed = true; callbacks.onClose(); release?.(); },
      }),
      requestFn: async (_origin, _route, options) => {
        requests.push(options.body);
        if (options.body.interaction_check) {
          checks++;
          if (checks === 2 && change !== "authorization-denied") {
            await new Promise(resolve => {
              release = resolve;
              if (change === "disconnect") owner.disconnect();
              else owner.send([updateFrame(next)]);
            });
          }
          return { status: 200, headers: { "x-clawd-server": "clawd-on-desk" },
            text: JSON.stringify({ authorized: checks !== 2 || change !== "authorization-denied" }) };
        }
        if (options.body.interaction_result) return { status: 204, text: "" };
        return { status: 200, headers: { "x-clawd-server": "clawd-on-desk" }, text: JSON.stringify({
          confirmation_token: "c".repeat(64), decision: { behavior: "deny", message: "Refine the plan" } }) };
      },
    });
    assert.equal(checks, 2);
    if (!["disconnect", "authorization-denied"].includes(change)) assert.equal(changedObserved, true, "the actual parser consumed the change before authorization returned");
    if (change === "disconnect") assert.equal(closed, true);
    const submitted = owner.calls.filter(frame => frame.method === "prompt/submit");
    assert.equal(submitted.length, change === "stable" ? 1 : 0, "superseded feedback must never be sent");
    assert.equal(result, change === "stable");
    assert.equal(requests.at(-1).interaction_result, change === "stable" ? "accepted" : "unknown");
    assert.equal(requests.filter(body => body.interaction_result).length, 1);
  });
}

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

function posixRegistry(product) {
  // Exercise POSIX endpoint paths even when the test runner is Windows.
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
      if (typeof file === "string" && file.endsWith("product.json")) return JSON.stringify(product);
      return JSON.stringify({ pid: currentPid, socket: "/tmp/cb-cli-abcdef/b.sock", token: "a".repeat(36) });
    },
  };
  return { findPosixIdeEndpoints, fsApi };
}

test("a shared-harness endpoint must belong to the verified CodeBuddy app ancestry", () => {
  for (const [bundle, info, expected] of [
    ["CodeBuddy CN.app", { nameShort: "CodeBuddy CN" }, [11, 22]],
    // 5.1.0 renamed the bundle and kept the product identity.
    ["WorkBuddy Code.app", { nameShort: "CodeBuddy", applicationName: "buddy", urlProtocol: "codebuddy" }, [11, 22]],
    ["WorkBuddy Code.app", { nameShort: "WorkBuddy Code", applicationName: "buddy", urlProtocol: "codebuddy" }, [11, 22]],
    ["WorkBuddy.app", { nameShort: "WorkBuddy", applicationName: "workbuddy", urlProtocol: "workbuddy" }, []],
    ["CodeBuddy.app", { nameShort: "Other", applicationName: "other" }, []],
  ]) {
    const { findPosixIdeEndpoints, fsApi } = posixRegistry(info);
    const found = findPosixIdeEndpoints({ pid_chain: [10, 5], agent_pid: 10 }, { platform: "darwin", fsApi,
      alive: pid => [5, 11, 22, 33].includes(pid), readImage: () => "/Applications/" + bundle + "/Contents/MacOS/Electron",
      readChain: pid => [pid, pid === 33 ? 99 : 5] });
    assert.deepEqual(Array.from(found, endpoint => endpoint.pid), expected, bundle + " " + info.nameShort);
  }
  // Only Windows has the launcher: a parent running the same app is another app instance here.
  const { findPosixIdeEndpoints, fsApi } = posixRegistry({ nameShort: "CodeBuddy", urlProtocol: "codebuddy" });
  assert.deepEqual(Array.from(findPosixIdeEndpoints({ pid_chain: [10, 5, 99], agent_pid: 10 }, { platform: "darwin", fsApi,
    alive: () => true, readImage: () => "/Applications/WorkBuddy Code.app/Contents/MacOS/Electron",
    readChain: pid => pid === 33 ? [33, 99] : [pid, 5, 99] }), endpoint => endpoint.pid), [11, 22]);
});

test("Linux shared harness selects only a sibling from the same running IDE", () => {
  for (const name of ["buddycn", "buddycn-insiders"]) {
    const image = "/opt/WorkBuddy Code/" + name;
    const product = { nameShort: "CodeBuddy CN", applicationName: name };
    const { findPosixIdeEndpoints, fsApi } = posixRegistry(product);
    const read = fsApi.readFileSync;
    fsApi.readFileSync = file => {
      if (typeof file === "string" && file !== "/opt/WorkBuddy Code/resources/app/product.json") throw Error("unexpected file");
      return read(file);
    };
    // 11 has exited, 22 is our chat worker, 33 is the same binary in another instance.
    fsApi.readlinkSync = file => {
      if (file === "/proc/11/exe") throw Error("gone");
      if (!["/proc/5/exe", "/proc/22/exe", "/proc/33/exe"].includes(file)) throw Error("unexpected image");
      return image;
    };
    const lookup = (extra = {}) => Array.from(findPosixIdeEndpoints({ agent_pid: 10, pid_chain: [10, 5] }, {
      platform: "linux", fsApi, alive: () => true,
      readChain: pid => pid === 33 ? [33, 99, 5] : [pid, 5], ...extra,
    }), endpoint => endpoint.pid);
    assert.deepEqual(lookup(), [22]);
    assert.deepEqual(lookup({ fsApi: { ...fsApi, readlinkSync: file =>
      file === "/proc/5/exe" ? image : "/other/" + name } }), []);
    assert.deepEqual(lookup({ alive: pid => pid !== 5 }), []);
    product.nameShort = "WorkBuddy";
    assert.deepEqual(lookup(), []);
    product.nameShort = "CodeBuddy CN";
    product.applicationName = "other";
    assert.deepEqual(lookup(), []);
  }
});

const clawdHeaders = { "x-clawd-server": "clawd-on-desk" };
const allowReply = { status: 200, headers: clawdHeaders,
  text: JSON.stringify({ confirmation_token: "c".repeat(64), decision: { behavior: "allow" } }) };
const authorizedReply = { status: 200, headers: clawdHeaders, text: JSON.stringify({ authorized: true }) };

const approvalId = "abcdecaf-1234-4821-b900-111111111111";
function approvalFixture(toolName = "Bash") {
  const args = toolName === "Bash" ? { command: "npm test" } : {};
  const state = { ...pendingStateFor(toolName), activityState: "waiting_user_input", hasInflight: true,
    streamingMessageId: "acp-asst-" + turn };
  Object.assign(state.pendingPermissions[0], { requestId: approvalId, title: toolName });
  const tool = { id: "pending-call", name: toolName, status: "pending", args };
  const message = { id: state.streamingMessageId, messageType: "assistant", content: [
    { type: "tool-call", tool: { id: "earlier", status: "executed" } }, { type: "tool-call", tool },
  ] };
  return { state, message, tool };
}

async function runSplitApproval(t, { version = "5.2.0", toolName = "Bash", reply = allowReply,
  onSnapshot, checkUpdate, replyUpdates = [], readInteraction, readRecords } = {}) {
  const { state, tool } = approvalFixture(toolName);
  let checks = 0, responded = false;
  const owner = await socketOwner(t, { snapshot: state, onRpc(frame, socket) {
    if (frame.method === "conversation/attach" && checks++ > 0) {
      const fixture = approvalFixture(toolName);
      onSnapshot?.(fixture, checks - 1);
      const result = { subscriptionId: "extra" + checks,
        snapshot: { conversationId: sid, state: fixture.state, messages: [fixture.message] } };
      socket.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) + "\n");
      return false;
    }
    if (frame.method === "permission/respond") {
      responded = true;
      for (const update of replyUpdates) socket.write(JSON.stringify(update) + "\n");
    }
    if (frame.method === "prompt/submit") {
      const result = { requestId: "b".repeat(32), queued: false };
      socket.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) + "\n");
      return false;
    }
  } });
  const posts = [];
  const observed = Promise.withResolvers();
  const result = await bridgeIdeNative({ session_id: sid, generation_id: turn, version }, {}, {
    endpoint: {}, port: 4444, waitMs: 180, pollMs: 5,
    connectFn: (endpoint, callbacks) => owner.connectFn(endpoint, {
      ...callbacks, onUpdate(value, method) { callbacks.onUpdate(value, method); observed.resolve(); },
    }),
    readInteraction: readInteraction || (() => ({ ...interactionFor(toolName), toolInput: tool.args })),
    readRecords: readRecords || (() => responded ? [{ sessionId: sid, type: "function_call_result", callId: "pending-call",
      providerData: { conversationRequestId: turn }, status: "completed" }] : []),
    requestFn: async (_origin, _route, { body }) => {
      posts.push(body);
      if (body.interaction_check && checkUpdate) {
        owner.send([checkUpdate]);
        await observed.promise;
      }
      return body.interaction_check ? authorizedReply : reply;
    },
  });
  return { result, posts, owner };
}

test("5.1.1 routes a matching tool ID without a second subscription", async t => {
  const { bridgeNativeInteraction } = require("../hooks/codebuddy-native-interactions");
  const { state, tool } = approvalFixture();
  state.pendingPermissions[0].requestId = tool.id;
  const owner = await socketOwner(t, { snapshot: state });
  const posts = [];
  const result = await bridgeNativeInteraction({ session_id: sid, generation_id: turn,
    client: "CodeBuddyIDE", version: "5.1.1", hook_event_name: "SessionStart" }, {}, {
    endpoint: {}, port: 4444, connectFn: owner.connectFn, waitMs: 180, pollMs: 5,
    readInteraction: () => ({ ...interactionFor("Bash"), toolInput: tool.args }),
    readRecords: () => [{ sessionId: sid, type: "function_call_result", callId: tool.id,
      providerData: { conversationRequestId: turn }, status: "completed" }],
    requestFn: async (_origin, _route, { body }) => {
      posts.push(body);
      return body.interaction_check ? authorizedReply : allowReply;
    },
  });
  assert.equal(result, true);
  assert.equal(posts[0].version, "5.1.1");
  assert.equal(posts.at(-1).interaction_result, "accepted");
  assert.equal(owner.calls.filter(f => f.method === "conversation/attach").length, 1);
  assert.deepEqual(owner.calls.filter(f => f.method === "permission/respond").map(f => f.params),
    [{ conversationId: sid, requestId: tool.id, optionId: "allow_once" }]);
});

test("5.2 uses the approval UUID on the IDE socket and the original call ID on Clawd and the transcript", async t => {
  const { result, posts, owner } = await runSplitApproval(t);
  assert.equal(result, true);
  assert.deepEqual(posts.map(post => post.tool_use_id), Array(3).fill("pending-call"));
  assert.equal(posts.at(-1).interaction_result, "accepted");
  assert.deepEqual(owner.calls.filter(f => f.method === "permission/respond").map(f => f.params),
    [{ conversationId: sid, requestId: approvalId, optionId: "allow_once" }]);
  assert.deepEqual(owner.calls.filter(f => f.method === "conversation/detach").map(f => f.params.subscriptionId),
    ["extra2", "extra3", "sub"]);
});

test("an approval UUID alone never identifies the tool, even with one matching title", async t => {
  const failures = [
    { version: "2.190.0" },
    { onSnapshot: ({ state }) => { state.activityState = "idle"; state.hasInflight = false; } },
    { onSnapshot: ({ state }) => { state.currentRequestId = "b".repeat(32); } },
    { onSnapshot: ({ state }) => { state.pendingQuestion = { requestId: "other" }; } },
    { onSnapshot: ({ message }) => { message.id = "earlier"; } },
    { onSnapshot: ({ tool }) => { tool.status = "cancelled"; } },
    { onSnapshot: ({ tool }) => { tool.id = "another-call"; } },
    { onSnapshot: ({ tool }) => { tool.name = "Write"; } },
    { onSnapshot: ({ tool }) => { tool.args = { command: "different" }; } },
    { onSnapshot: ({ state }) => { state.pendingPermissions.push(state.pendingPermissions[0]); } },
    { onSnapshot: ({ message, tool }) => { message.content.push({ type: "tool-call", tool: { ...tool, id: "second" } }); } },
  ];
  for (const options of failures) {
    const { result, posts, owner } = await runSplitApproval(t, options);
    assert.equal(result, false);
    assert.equal(posts.length, 0);
    assert.ok(!owner.calls.some(frame => frame.method === "permission/respond"));
    assert.equal(owner.calls.filter(frame => frame.method === "conversation/detach").length, options.version ? 1 : 2);
  }
});

function replacementApproval(toolName) {
  const { state } = approvalFixture(toolName);
  state.pendingPermissions[0].requestId = "22222222-0000-4000-a000-333333333333";
  return updateFrame(state);
}

test("a changed tool or replaced approval cannot consume a decision or trigger a second card", async t => {
  const { state } = approvalFixture();
  const edit = { method: "conversation/messages", messages: [{ id: state.streamingMessageId }] };
  for (const options of [
    { onSnapshot: ({ tool }, n) => { if (n === 2) tool.args.command = "changed"; } },
    { checkUpdate: updateFrame(state, edit) },
    { checkUpdate: updateFrame(undefined, edit) },
    { checkUpdate: replacementApproval() },
  ]) {
    const { result, posts, owner } = await runSplitApproval(t, options);
    assert.equal(result, false);
    assert.deepEqual(posts.filter(p => !p.interaction_check).map(p => p.interaction_result), [undefined, "unknown"]);
    assert.ok(!owner.calls.some(frame => frame.method === "permission/respond"));
  }
});

test("a foreign message-only update leaves the verified split approval intact", async t => {
  const { result } = await runSplitApproval(t, {
    checkUpdate: updateFrame(undefined, { method: "conversation/messages", subscription: "foreign", messages: [{}] }),
  });
  assert.equal(result, true);
});

test("a mid-append transcript before the first offer can recover with a fresh split approval snapshot", async t => {
  let reads = 0;
  const { result, posts, owner } = await runSplitApproval(t, {
    readInteraction: () => ++reads === 2 ? undefined : { ...interactionFor("Bash"), toolInput: { command: "npm test" } },
  });
  assert.equal(result, true);
  assert.equal(posts.length, 3);
  assert.equal(owner.calls.filter(frame => frame.method === "conversation/attach").length, 4);
  assert.equal(owner.calls.filter(frame => frame.method === "permission/respond").length, 1);
});

test("a split approval retries only a concurrent append, at most once before offering", async t => {
  for (const [latest, snapshots] of [[undefined, 2], [null, 1], [interactionFor("Bash"), 1]]) {
    let reads = 0;
    const { posts, owner } = await runSplitApproval(t, {
      readInteraction: () => ++reads === 1 ? { ...interactionFor("Bash"), toolInput: { command: "npm test" } } : latest,
    });
    assert.equal(posts.length, 0);
    assert.equal(owner.calls.filter(frame => frame.method === "conversation/attach").length, 1 + snapshots);
  }
});

test("the original or a replacement approval UUID prevents a premature tool receipt", async t => {
  const running = updateFrame({ currentRequestId: turn, activityState: "running", hasInflight: false });
  for (const replyUpdates of [[], [replacementApproval()], [replacementApproval(), running]]) {
    let polls = 0;
    const { result, posts, owner } = await runSplitApproval(t, { replyUpdates, readRecords: () => ++polls === 1 ? [] : [{
      sessionId: sid, type: "function_call_result", callId: "pending-call",
      providerData: { conversationRequestId: turn }, status: "incomplete",
    }] });
    assert.equal(polls, 2);
    assert.equal(result, false);
    assert.equal(posts.at(-1).interaction_result, "unknown");
    assert.equal(owner.calls.filter(frame => frame.method === "permission/respond").length, 1);
  }
  const { result } = await runSplitApproval(t, { replyUpdates: [running], readRecords: () => [] });
  assert.equal(result, true, "a long-running tool can still start without an immediate transcript result");
});

test("split plan feedback stays with the rejected approval even if its replacement settles immediately", async t => {
  const reply = { ...allowReply, text: JSON.stringify({ confirmation_token: "c".repeat(64),
    decision: { behavior: "deny", message: "Refine the plan" } }) };
  for (const replaced of [false, true]) {
    const { result, owner, posts } = await runSplitApproval(t, { toolName: "ExitPlanMode", reply,
      replyUpdates: replaced ? [replacementApproval("ExitPlanMode"), updateFrame(settledState)] : [updateFrame(settledState)],
      readRecords: () => [{ sessionId: sid, type: "function_call_result", callId: "pending-call",
        providerData: { conversationRequestId: turn }, status: "incomplete" }],
    });
    assert.deepEqual(owner.calls.filter(f => f.method === "permission/respond").map(f => f.params),
      [{ conversationId: sid, requestId: approvalId, optionId: "reject" }]);
    assert.equal(result, !replaced);
    assert.equal(posts.at(-1).interaction_result, replaced ? "unknown" : "accepted");
    assert.deepEqual(owner.calls.filter(f => f.method === "prompt/submit").map(f => f.params.prompt),
      replaced ? [] : ["Refine the plan"]);
  }
});

test("an attached IDE worker leaves once Clawd stops wanting native cards", async t => {
  const owner = await socketOwner(t, { snapshot: pendingStateFor("AskUserQuestion") });
  let gates = 0;
  const offered = [];
  const started = Date.now();
  const { transcriptReads } = await discoverWithOwner(owner, "AskUserQuestion", {
    waitMs: 5000, gateCheckMs: 40,
    requestFn: async (_origin, _route, { body }) => {
      if (body.interaction_gate) return { status: ++gates < 3 ? 200 : 204, headers: clawdHeaders, text: "" };
      offered.push(body.tool_use_id); return { status: 204, headers: clawdHeaders, text: "" };
    },
  });
  assert.equal(gates, 3, "it stays while the gate is open and leaves on the first refusal");
  assert.ok(Date.now() - started < 3000, "it must not wait for its own deadline");
  assert.equal(transcriptReads, 1, "a question handed back to CodeBuddy is not read again");
  assert.ok(owner.calls.some(frame => frame.method === "conversation/detach"));
  assert.deepEqual(offered, ["pending-call"]);
});

test("only Clawd's own refusal ends an attached IDE worker", async t => {
  for (const reply of [() => { throw new Error("offline"); }, () => ({ status: 204, headers: {}, text: "" }),
    () => ({ status: 500, headers: clawdHeaders, text: "" })]) {
    const owner = await socketOwner(t);
    let gates = 0;
    const started = Date.now();
    await discoverWithOwner(owner, "AskUserQuestion", { waitMs: 150, gateCheckMs: 20,
      requestFn: async (_origin, _route, { body }) => { if (body.interaction_gate) gates++; return reply(); } });
    assert.ok(gates > 1);
    assert.ok(Date.now() - started >= 150);
  }
});

test("an unreadable transcript withdraws a question only until it can be read again", async t => {
  const owner = await socketOwner(t, { snapshot: pendingStateFor("AskUserQuestion") });
  let reads = 0;
  const offered = [];
  await discoverWithOwner(owner, "AskUserQuestion", { waitMs: 150,
    readInteraction: () => ++reads === 3 ? null : interactionFor("AskUserQuestion"),
    requestFn: (_origin, _route, { body, signal }) => new Promise((_resolve, reject) => {
      offered.push(body.tool_use_id); signal.addEventListener("abort", () => reject(new Error("aborted")));
    }) });
  assert.deepEqual(offered, ["pending-call", "pending-call"]);
});

test("a request Clawd already decided is reported, never offered a second time", async t => {
  const owner = await socketOwner(t, { snapshot: pendingStateFor("Write") });
  const offered = [], results = [];
  let unreadable = false;
  await discoverWithOwner(owner, "Write", { waitMs: 200,
    readInteraction: () => unreadable ? undefined : interactionFor("Write"),
    requestFn: async (_origin, _route, { body, signal }) => {
      if (body.interaction_result) { results.push(body.interaction_result); return { status: 204, headers: clawdHeaders, text: "" }; }
      if (!body.interaction_check) { offered.push(body.tool_use_id); return allowReply; }
      // The transcript breaks while Clawd is still checking, then recovers.
      unreadable = true;
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      unreadable = false;
      throw new Error("aborted");
    } });
  assert.deepEqual(offered, ["pending-call"]);
  assert.deepEqual(results, ["unknown"]);
  assert.ok(!owner.calls.some(frame => frame.method === "permission/respond"));
});

for (const [name, change] of [
  ["nothing", null],
  ["the tool input", { input: { command: "other" } }],
  ["the plan text", { plan: "Another plan" }],
  ["the native options", { options: [{ id: "allow_once", label: "Allow" }, { id: "reject", label: "Reject" }] }],
]) {
  test(`an approval is ${change ? "dropped" : "sent"} when authorization returns and ${name} changed`, async t => {
    const snapshot = pendingStateFor("Bash");
    const owner = await socketOwner(t, { snapshot });
    let interaction = { ...interactionFor("Bash"), toolInput: { command: "npm test" } };
    await discoverWithOwner(owner, "Bash", { waitMs: 300, readInteraction: () => interaction,
      requestFn: async (_origin, _route, { body }) => {
        if (body.interaction_result) return { status: 204, headers: clawdHeaders, text: "" };
        if (!body.interaction_check) return allowReply;
        if (change?.plan) interaction = { ...interaction, plan: change.plan };
        if (change?.input) interaction = { ...interaction, toolInput: change.input };
        if (change?.options) {
          owner.send([updateFrame({ ...snapshot, pendingPermissions: [{ requestId: "pending-call", options: change.options }] })]);
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        return authorizedReply;
      } });
    assert.equal(owner.calls.filter(frame => frame.method === "permission/respond").length, change ? 0 : 1);
  });
}

test("a long running tool is confirmed once its prompt leaves the running turn", async t => {
  const turnState = activityState => ({ currentRequestId: turn, activityState, hasInflight: false });
  // The rejected cases each wait out the whole receipt window, so run them together.
  await Promise.all([[turnState("running"), "accepted"], [turnState("waiting_user_input"), "accepted"],
    [null, "unknown"], [turnState("cancelled"), "unknown"], [settledState, "unknown"]].map(async ([after, expected]) => {
    const owner = await socketOwner(t, { snapshot: { ...pendingStateFor("Bash"), activityState: "waiting_user_input" }, onRpc(frame, socket) {
      if (frame.method === "permission/respond" && after) socket.write(JSON.stringify(updateFrame(after)) + "\n");
      return true;
    } });
    const results = [];
    const started = Date.now();
    await discoverWithOwner(owner, "Bash", { waitMs: 100, readRecords: () => [],
      requestFn: async (_origin, _route, { body }) => {
        if (body.interaction_result) { results.push(body.interaction_result); return { status: 204, headers: clawdHeaders, text: "" }; }
        return body.interaction_check ? authorizedReply : allowReply;
      } });
    assert.deepEqual(results, [expected], "neither an open prompt nor an ended turn proves delivery");
    if (expected === "accepted") assert.ok(Date.now() - started < 3000, "it must not wait for the tool to finish");
  }));
});
