"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { once } = require("node:events");
const { spawn } = require("node:child_process");
const { WebSocket, WebSocketServer } = require("ws");
const { createExternalSessionApi, normalizeSettings, LIMITS } = require("../src/network/external-session-api");
const { createExternalApiClientStore } = require("../src/network/external-api-token-store");
const { projectExternalSessions } = require("../src/network/external-session-projection");
const { ExternalSessionClient } = require("../src/network/external-session-client");
const { waitUntil } = require("./helpers/permission-ingress-harness");

function session(overrides = {}) {
  return { id: "local|claude-code|fixture", agentId: "claude-code", agentName: "Claude Code",
    displayTitle: "Fixture session", displayFolder: "fixture", state: "working", badge: "running",
    sourceType: "local", profileId: "local", model: null, contextUsage: null, canFocus: true,
    focusTarget: { type: "terminal", url: null }, updatedAt: 1,
    cwd: "/private/full/path", sourcePid: 1234, assistantLastOutput: "PRIVATE OUTPUT",
    sessionAutomationGrantId: "PRIVATE GRANT", ...overrides };
}

async function setup(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-external-api-test-"));
  const store = createExternalApiClientStore({ filePath: path.join(directory, "token.json") });
  const issued = store.create({ name: "Fixture client", scopes: options.scopes || ["state", "focus", "approve"] });
  let token = issued.token;
  const clientStore = options.rotateFails ? { ...store, rotate() { throw new Error("test write failure"); } } : store;
  let settings = { externalApiEnabled: true, externalApiFocusEnabled: true, externalApiPort: 23339, ...options.settings };
  let snapshot = { sessions: [session()], orderedIds: [session().id] };
  const focusCalls = [];
  const api = createExternalSessionApi({ clientStore, getSettings: () => settings,
    copyToken: value => { token = value; },
    getSessionSnapshot: () => snapshot, focusSession: (id, source) => { focusCalls.push({ id, source }); return true; },
    listenPort: 0, ...options.dependencies });
  t.after(async () => { await api.cleanup(); fs.rmSync(directory, { recursive: true, force: true }); });
  await api.reconcile(settings);
  const info = api.getStatus();
  assert.equal(info.status, "running");
  return { api, store, directory, focusCalls, get token() { return token; }, clientId: issued.client.id,
    url: `ws://127.0.0.1:${info.port}/api/v1/ws`,
    setSnapshot(value) { snapshot = value; api.onSnapshot(); },
    async setSettings(value) { settings = { ...settings, ...value }; await api.reconcile(settings); },
  };
}

async function connect(t, fixture, token = fixture.token, socketOptions = {}) {
  const ws = new WebSocket(fixture.url, socketOptions);
  const messages = [];
  ws.on("message", bytes => messages.push(JSON.parse(bytes.toString())));
  t.after(() => ws.terminate());
  await once(ws, "open");
  ws.send(JSON.stringify({ version: 1, type: "authenticate", token }));
  await waitUntil(() => messages.some(message => message.type === "snapshot"), "snapshot missing");
  let nextId = 1;
  return { ws, messages,
    async command(name, args, extra = {}) {
      const id = extra.id || `test_${nextId++}`;
      const start = messages.length;
      ws.send(JSON.stringify({ version: 1, type: "command", instanceId: messages[0].instanceId, id, name, args, ...extra }));
      await waitUntil(() => messages.slice(start).some(message => message.type === "command_result" && message.id === id), "command result missing");
      return messages.slice(start).find(message => message.type === "command_result" && message.id === id);
    },
  };
}

test("defaults leave External API and both control capabilities disabled", () => {
  assert.deepEqual(normalizeSettings(), { externalApiEnabled: false, externalApiLanEnabled: false,
    externalApiFocusEnabled: false, externalApiApprovalEnabled: false, externalApiAnswerEnabled: false,
    externalApiPlanReviewEnabled: false, externalApiSessionTrustEnabled: false, externalApiPetEnabled: false, externalApiPort: 23339 });
});

test("allowlist projection preserves unknown values and excludes private Dashboard fields", () => {
  const projected = projectExternalSessions({ sessions: [session()], orderedIds: [session().id] }, [], { externalApiFocusEnabled: true });
  const serialized = JSON.stringify(projected);
  for (const privateValue of ["/private/full/path", "PRIVATE OUTPUT", "PRIVATE GRANT", "sourcePid"]) assert.ok(!serialized.includes(privateValue));
  assert.equal(projected.sessions[0].model, null);
  assert.equal(projected.sessions[0].contextUsage, null);
  assert.equal(projected.harnesses[0].state, "working");
});

test("the Dashboard projection adds bounded history, subagents, input attention and count-only plan progress", () => {
  const input = session({ agentId: "codex", activeSubagentCount: 3, pendingAttention: true, requiresCompletionAck: true,
    planProgress: { completed: 2, total: 4, privateStepText: "PRIVATE PLAN" },
    recentEvents: Array.from({ length: 10 }, (_, i) => ({ rawEvent: "Event" + i, state: "working", at: i, toolInput: "PRIVATE TOOL" })) });
  const projected = projectExternalSessions({ sessions: [input], orderedIds: [input.id] });
  const row = projected.sessions[0];
  assert.equal(row.activeSubagentCount, 3); assert.equal(row.pendingAttention, true); assert.equal(row.requiresCompletionAck, true);
  assert.deepEqual(row.planProgress, { completed: 2, total: 4, percent: 50 });
  assert.equal(row.recentEvents.length, 8); assert.equal(row.recentEvents[0].name, "Event2");
  assert.ok(!JSON.stringify(row).includes("PRIVATE"));
  const unknown = projectExternalSessions({ sessions: [session()] }).sessions[0];
  assert.equal(unknown.activeSubagentCount, null); assert.equal(unknown.pendingAttention, null); assert.equal(unknown.planProgress, null);
});

test("clients receive only their granted capabilities and no approval data through snapshots or updates", async t => {
  let permissions = [{ requestId: "private-request", sessionId: session().id, agentId: "claude-code", summary: "Private approval description", actions: ["allow", "deny"] }];
  const listeners = new Set();
  let approvingConnections = 0;
  const fixture = await setup(t, { settings: { externalApiApprovalEnabled: true }, dependencies: { permissionApi: {
    snapshot: () => permissions, subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    setCapabilities() {}, setConnections: connections => { approvingConnections = connections.filter(connection => connection.scopes.includes("approve")).length; }, markDelivered() {},
    syncTrustClients() {}, snapshotGrants: () => [],
    submit: () => ({ status: "applied" }),
  } } });
  const readonly = fixture.store.create({ name: "Read-only screen" });
  const reader = await connect(t, fixture, readonly.token);
  assert.equal(approvingConnections, 0);
  assert.deepEqual(reader.messages[1].capabilities, { state: true, focus: false, approve: false, answer: false, plan: false, trust: false, pet: false });
  assert.equal(reader.messages[1].client.id, readonly.client.id);
  assert.deepEqual(reader.messages[1].permissions, []);
  assert.equal((await reader.command("session.focus", { sessionId: session().id })).status, "forbidden");
  assert.equal((await reader.command("permission.decide", { requestId: "private-request", decision: "allow" })).status, "forbidden");
  const writer = await connect(t, fixture);
  assert.equal(approvingConnections, 1);
  const readerSeq = reader.messages[1].seq, writerSeq = writer.messages[1].seq;
  permissions = [{ ...permissions[0], summary: "Another private description" }];
  for (const listener of listeners) listener();
  await waitUntil(() => writer.messages.some(message => message.type === "update"), "writer update missing");
  assert.equal(reader.messages.filter(message => message.type === "update").length, 0);
  fixture.setSnapshot({ sessions: [session({ model: "latest-model" })], orderedIds: [session().id] });
  await waitUntil(() => reader.messages.some(message => message.type === "update"), "reader state update missing");
  assert.equal(reader.messages.filter(message => message.type === "update").at(-1).seq, readerSeq + 1);
  await waitUntil(() => writer.messages.filter(message => message.type === "update").length === 2, "writer state update missing");
  assert.equal(writer.messages.filter(message => message.type === "update").at(-1).seq, writerSeq + 2);
  assert.ok(!JSON.stringify(reader.messages).includes("Private approval") && !JSON.stringify(reader.messages.filter(message => message.type !== "command_result")).includes("private-request"));
});

test("scope edits take effect on existing sockets and revoking one client leaves another client usable", async t => {
  const fixture = await setup(t);
  const a = await connect(t, fixture);
  const independent = fixture.store.create({ name: "Independent keyboard", scopes: ["state", "focus"] });
  const b = await connect(t, fixture, independent.token);
  const changed = fixture.api.updateClient({ id: fixture.clientId, name: "A read-only", scopes: ["state"] });
  assert.equal(changed.status, "ok");
  await waitUntil(() => a.messages.some(message => message.type === "update" && message.capabilities.focus === false), "scope withdrawal not published");
  assert.equal((await a.command("session.focus", { sessionId: session().id })).status, "forbidden");
  assert.equal((await b.command("session.focus", { sessionId: session().id })).status, "dispatched");
  const closed = once(a.ws, "close");
  assert.equal(fixture.api.revokeClient({ id: fixture.clientId }).status, "ok");
  assert.equal((await closed)[0], 1008);
  assert.equal((await b.command("session.focus", { sessionId: session().id })).status, "dispatched");
  assert.equal(fixture.api.getClients().clients[0].id, independent.client.id);
  assert.equal(fixture.api.getClients().clients[0].connections, 1);
  assert.ok(!JSON.stringify(fixture.api.getClients()).includes("tokenHash"));
});

test("a client cannot self-grant scopes or manage credentials through the WebSocket", async t => {
  const fixture = await setup(t, { scopes: ["state"] });
  const peer = await connect(t, fixture);
  assert.equal((await peer.command("externalApi.updateClient", { id: fixture.clientId, scopes: ["state", "approve"] })).status, "unsupported");
  assert.equal((await peer.command("session.focus", { sessionId: session().id, scopes: ["focus"] })).status, "invalid");
  assert.deepEqual(fixture.store.list()[0].scopes, ["state"]);
});

test("credential withdrawal closes the target socket even if the Dashboard snapshot is temporarily unavailable", async t => {
  let unreadable = false;
  const fixture = await setup(t, { dependencies: { getSessionSnapshot() {
    if (unreadable) throw new Error("test snapshot failure");
    return { sessions: [session()], orderedIds: [session().id] };
  } } });
  const a = await connect(t, fixture);
  const bCredential = fixture.store.create({ name: "Unaffected reader" });
  const b = await connect(t, fixture, bCredential.token);
  unreadable = true;
  const closed = once(a.ws, "close");
  assert.equal(fixture.api.revokeClient({ id: fixture.clientId }).status, "ok");
  assert.equal((await closed)[0], 1008);
  assert.equal(b.ws.readyState, WebSocket.OPEN);
  assert.equal(fixture.api.getStatus().clients, 1);
  unreadable = false;
  fixture.api.onSnapshot();
  assert.deepEqual(b.messages[1].capabilities, { state: true, focus: false, approve: false, answer: false, plan: false, trust: false, pet: false });
});

test("authentication is first-message only and sends no data for bad credentials", async t => {
  const fixture = await setup(t);
  const ws = new WebSocket(fixture.url);
  const messages = []; ws.on("message", value => messages.push(value));
  await once(ws, "open");
  const closed = once(ws, "close");
  ws.send(JSON.stringify({ version: 1, type: "authenticate", token: "0".repeat(64) }));
  assert.equal((await closed)[0], 1008);
  assert.equal(messages.length, 0);
});

test("deep JSON from a read-only peer is rejected without interrupting other clients or the listener", async t => {
  const fixture = await setup(t);
  const readonly = fixture.store.create({ name: "Depth probe", scopes: ["state"] });
  const probe = await connect(t, fixture, readonly.token), other = await connect(t, fixture);
  const raw = '{"version":1,"type":"command","instanceId":' + JSON.stringify(probe.messages[0].instanceId)
    + ',"id":"nested","name":"unknown","args":{"value":' + "[".repeat(10000) + "0" + "]".repeat(10000) + "}}";
  assert.ok(Buffer.byteLength(raw) < LIMITS.maxPayload);
  const closed = once(probe.ws, "close"); probe.ws.send(raw);
  const [code, reason] = await closed;
  assert.equal(code, 1008); assert.match(reason.toString(), /nesting limit/);
  assert.equal(fixture.api.getStatus().status, "running");
  assert.equal((await other.command("session.focus", { sessionId: session().id })).status, "dispatched");
  const fresh = await connect(t, fixture, readonly.token);
  assert.equal(fresh.messages[1].type, "snapshot");
});

test("JSON depth is bounded before authentication and brackets in strings do not count as nesting", async t => {
  const fixture = await setup(t);
  const peer = new WebSocket(fixture.url); const messages = [];
  peer.on("message", message => messages.push(message)); t.after(() => peer.terminate());
  await once(peer, "open"); const closed = once(peer, "close");
  peer.send('{"version":1,"type":"authenticate","token":' + "[".repeat(30) + "0" + "]".repeat(30) + "}");
  assert.equal((await closed)[0], 1008); assert.equal(messages.length, 0);
  const client = await connect(t, fixture);
  assert.equal((await client.command("unknown", { value: "[".repeat(10000) })).status, "unsupported");
  const bounded = { value: {} }; let cursor = bounded.value;
  for (let i = 0; i < LIMITS.maxJsonDepth - 3; i++) { cursor.child = {}; cursor = cursor.child; }
  assert.equal((await client.command("unknown", bounded)).status, "unsupported");
});

test("fingerprint serialization failure is contained even if an injected depth policy is relaxed", async t => {
  const fixture = await setup(t, { dependencies: { limits: { maxJsonDepth: 20000 } } });
  const probe = await connect(t, fixture), other = await connect(t, fixture);
  const raw = '{"version":1,"type":"command","instanceId":' + JSON.stringify(probe.messages[0].instanceId)
    + ',"id":"nested","name":"unknown","args":' + "[".repeat(10000) + "0" + "]".repeat(10000) + "}";
  const closed = once(probe.ws, "close"); probe.ws.send(raw);
  const [code, reason] = await closed;
  assert.equal(code, 1008); assert.match(reason.toString(), /Invalid command JSON/);
  assert.equal((await other.command("session.focus", { sessionId: session().id })).status, "dispatched");
});

test("ready and full snapshot precede sequential metadata and removal deltas", async t => {
  const fixture = await setup(t);
  const peer = await connect(t, fixture);
  assert.deepEqual(peer.messages.map(message => message.type), ["ready", "snapshot"]);
  assert.equal(peer.messages[0].seq, peer.messages[1].seq);
  fixture.setSnapshot({ sessions: [session({ model: "fixture-model", contextUsage: { used: 120, limit: 1000, percent: 12 }, metadataUpdatedAt: 3 })], orderedIds: [session().id] });
  await waitUntil(() => peer.messages.length === 3, "metadata delta missing");
  assert.equal(peer.messages[2].seq, peer.messages[1].seq + 1);
  assert.equal(peer.messages[2].upsert.sessions[0].contextUsage.percent, 12);
  fixture.setSnapshot({ sessions: [], orderedIds: [] });
  await waitUntil(() => peer.messages.length === 4, "removal delta missing");
  assert.deepEqual(peer.messages[3].removed.sessions, [session().id]);
  assert.deepEqual(peer.messages[3].removed.harnesses, ["claude-code"]);
});

test("focus uses live canonical identity, rejects stale/extra input and does not repeat a command ID", async t => {
  const fixture = await setup(t);
  const peer = await connect(t, fixture);
  assert.equal((await peer.command("session.focus", { sessionId: session().id }, { instanceId: "old-instance" })).status, "stale_instance");
  assert.equal((await peer.command("session.focus", { sessionId: session().id, url: "file:///arbitrary" })).status, "invalid");
  assert.equal((await peer.command("session.focus", { sessionId: "missing" })).status, "not_found");
  assert.equal((await peer.command("session.focus", { sessionId: session().id }, { id: "same" })).status, "dispatched");
  assert.equal((await peer.command("session.focus", { sessionId: session().id }, { id: "same" })).status, "dispatched");
  assert.equal(fixture.focusCalls.length, 1);
  assert.equal(fixture.focusCalls[0].source.requestSource, "external-api");
  fixture.setSnapshot({ sessions: [session({ canFocus: false, focusUnavailableReason: "remote-unavailable" })], orderedIds: [session().id] });
  assert.equal((await peer.command("session.focus", { sessionId: session().id })).status, "unavailable");
  await fixture.setSettings({ externalApiFocusEnabled: false });
  assert.equal((await peer.command("session.focus", { sessionId: session().id })).status, "forbidden");
});

test("token rotation closes old sockets, revokes old credentials and preserves access when saving fails", async t => {
  const fixture = await setup(t);
  const oldToken = fixture.token;
  const peer = await connect(t, fixture);
  const closed = once(peer.ws, "close");
  assert.equal(fixture.api.rotateClientToken({ id: fixture.clientId }).status, "ok");
  assert.equal((await closed)[0], 1008);
  assert.notEqual(fixture.token, oldToken);
  const next = await connect(t, fixture);
  assert.equal((await next.command("session.focus", { sessionId: session().id })).status, "dispatched");
  const bad = new WebSocket(fixture.url); await once(bad, "open");
  const rejected = once(bad, "close"); bad.send(JSON.stringify({ version: 1, type: "authenticate", token: oldToken }));
  assert.equal((await rejected)[0], 1008);

  const failing = await setup(t, { rotateFails: true });
  const surviving = await connect(t, failing);
  assert.equal(failing.api.rotateClientToken({ id: failing.clientId }).status, "error");
  assert.equal((await surviving.command("session.focus", { sessionId: session().id })).status, "dispatched");
});

test("focus preserves long canonical IDs that fit the protocol message limit", async t => {
  const fixture = await setup(t);
  const canonicalId = "s1.bG9jYWw." + Buffer.from("session-" + "x".repeat(500)).toString("base64url");
  assert.ok(canonicalId.length > 512);
  fixture.setSnapshot({ sessions: [session({ id: canonicalId })], orderedIds: [canonicalId] });
  const peer = await connect(t, fixture);
  assert.equal(peer.messages[1].sessions[0].id, canonicalId);
  assert.equal((await peer.command("session.focus", { sessionId: canonicalId })).status, "dispatched");
  assert.equal(fixture.focusCalls[0].id, canonicalId);
});

test("listener reports an occupied port without binding another port", async t => {
  const occupied = http.createServer(); occupied.listen(0, "127.0.0.1"); await once(occupied, "listening");
  t.after(() => occupied.close());
  const api = createExternalSessionApi({ clientStore: { ensure: () => [], subscribe: () => () => {} }, getSessionSnapshot: () => ({}), focusSession: () => false });
  t.after(() => api.cleanup());
  await api.reconcile({ externalApiEnabled: true, externalApiPort: occupied.address().port });
  assert.equal(api.getStatus().status, "error");
  assert.equal(api.getStatus().errorCode, "PORT_IN_USE");
  assert.equal(api.getStatus().port, null);
});

test("authentication timeout and oversized messages cannot retain a data connection", async t => {
  const fixture = await setup(t, { dependencies: { limits: { authTimeoutMs: 40 } } });
  const idle = new WebSocket(fixture.url); await once(idle, "open");
  assert.equal((await once(idle, "close"))[0], 1008);
  const large = new WebSocket(fixture.url); large.on("error", () => {}); await once(large, "open");
  const closed = once(large, "close"); large.send("x".repeat(65 * 1024));
  assert.equal((await closed)[0], 1009);
});

test("connection limit, heartbeat and outbound backpressure bound external clients", async t => {
  const fixture = await setup(t, { dependencies: { limits: { maxClients: 1, heartbeatMs: 10, clientTimeoutMs: 60 } } });
  const peer = await connect(t, fixture, fixture.token, { autoPong: false });
  const extra = new WebSocket(fixture.url);
  await assert.rejects(once(extra, "open"), /503/);
  assert.equal((await once(peer.ws, "close"))[0], 1001);
  const bounded = await setup(t, { dependencies: { limits: { maxBufferedBytes: 512 } } });
  const slow = new WebSocket(bounded.url); await once(slow, "open");
  const closed = once(slow, "close");
  slow.send(JSON.stringify({ version: 1, type: "authenticate", token: bounded.token }));
  assert.equal((await closed)[0], 1013);
  assert.equal(bounded.api.getStatus().status, "running");
});

test("the reusable client reconnects with a latest snapshot and never replays commands", async t => {
  const fixture = await setup(t);
  const client = new ExternalSessionClient({ url: fixture.url, token: fixture.token, WebSocket });
  t.after(() => client.close()); client.connect();
  await waitUntil(() => client.data, "client snapshot missing");
  assert.equal((await client.command("session.focus", { sessionId: session().id })).status, "dispatched");
  client.ws._socket.destroy();
  await waitUntil(() => !client.data, "client did not disconnect");
  fixture.setSnapshot({ sessions: [session({ displayTitle: "Latest title" })], orderedIds: [session().id] });
  await waitUntil(() => client.data?.sessions[0].title === "Latest title", "reconnect snapshot stale");
  assert.equal(fixture.focusCalls.length, 1);
  const bad = { version: 1, instanceId: client.instanceId, seq: client.data.seq + 2, type: "update" };
  assert.throws(() => client.receive(bad), /Sequence gap/);
});

test("only the explicit example assets are served, without tokens or private files", async t => {
  const fixture = await setup(t);
  const base = fixture.url.replace("ws:", "http:").replace("/api/v1/ws", "");
  for (const asset of ["", "app.js", "client.js", "style.css"]) {
    const response = await fetch(`${base}/api/v1/example/${asset}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.ok(!(await response.text()).includes(fixture.token));
  }
  assert.equal((await fetch(`${base}/api/v1/example/../../external-api-token.json`)).status, 404);
});

test("the pet page permits its selected HTTP(S) asset origin while the session board retains its CSP", async t => {
  const fixture = await setup(t);
  const base = fixture.url.replace("ws:", "http:").replace("/api/v1/ws", "");
  const pet = await fetch(base + "/api/v1/pet/"), board = await fetch(base + "/api/v1/example/");
  const directive = response => response.headers.get("content-security-policy").split(";").find(value => value.trim().startsWith("connect-src"));
  assert.match(directive(pet), /\bhttp:/); assert.match(directive(pet), /\bhttps:/);
  assert.equal(directive(board).trim(), "connect-src 'self' ws: wss:");
  const html = await pet.text(); assert.ok(html.includes('src="asset-client.js"'));
  const script = await fetch(base + "/api/v1/pet/asset-client.js");
  assert.equal(script.status, 200); assert.ok((await script.text()).includes("fetchPetAsset"));
});

test("LAN scope is explicitly enabled and withdrawing it closes the old connection", async t => {
  const fixture = await setup(t);
  assert.equal(fixture.api.getStatus().host, "127.0.0.1");
  const original = await connect(t, fixture);
  const closed = once(original.ws, "close");
  await fixture.setSettings({ externalApiLanEnabled: true });
  assert.equal((await closed)[0], 1008);
  assert.equal(fixture.api.getStatus().host, "0.0.0.0");
  fixture.url = `ws://127.0.0.1:${fixture.api.getStatus().port}/api/v1/ws`;
  const lan = await connect(t, fixture);
  assert.equal(lan.messages[1].type, "snapshot");
  const disconnected = once(lan.ws, "close");
  await fixture.setSettings({ externalApiLanEnabled: false });
  assert.equal((await disconnected)[0], 1008);
  assert.equal(fixture.api.getStatus().host, "127.0.0.1");
});

test("the shipped Node example watches state and dispatches a canonical focus command", async t => {
  const fixture = await setup(t);
  const tokenFile = path.join(fixture.directory, "client-token.txt"); fs.writeFileSync(tokenFile, fixture.token);
  const script = path.resolve(__dirname, "../scripts/examples/external-session-client.js");
  const focus = spawn(process.execPath, [script, "--url", fixture.url, "--token-file", tokenFile, "focus", session().id], { stdio: ["ignore", "pipe", "pipe"] });
  let output = ""; focus.stdout.on("data", bytes => { output += bytes; });
  assert.equal((await once(focus, "close"))[0], 0);
  assert.equal(JSON.parse(output).status, "dispatched");
  assert.equal(fixture.focusCalls[0].id, session().id);
  const watch = spawn(process.execPath, [script, "--url", fixture.url, "--token-file", tokenFile, "watch"], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { if (watch.exitCode === null) watch.kill("SIGINT"); });
  let watched = ""; watch.stdout.on("data", bytes => { watched += bytes; });
  await waitUntil(() => watched.includes("\n"), "Node example did not emit a snapshot");
  assert.equal(JSON.parse(watched.split("\n")[0]).sessions[0].id, session().id);
  const stopped = once(watch, "close"); watch.kill("SIGINT");
  // Windows forcefully terminates child.kill("SIGINT") instead of running its signal handler.
  assert.deepEqual(await stopped, process.platform === "win32" ? [null, "SIGINT"] : [0, null]);
});

test("the shipped Node example fails one-shot commands that end before a snapshot", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-external-api-cli-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const tokenFile = path.join(directory, "client-token.txt"); fs.writeFileSync(tokenFile, "a".repeat(64));
  const script = path.resolve(__dirname, "../scripts/examples/external-session-client.js");
  async function runFocus(url) {
    const child = spawn(process.execPath, [script, "--url", url, "--token-file", tokenFile, "focus", session().id], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", bytes => { stdout += bytes; });
    child.stderr.on("data", bytes => { stderr += bytes; });
    const [code] = await once(child, "close");
    return { code, stdout, stderr };
  }

  const unused = http.createServer();
  unused.listen(0, "127.0.0.1"); await once(unused, "listening");
  const unusedPort = unused.address().port;
  await new Promise(resolve => unused.close(resolve));
  const unavailable = await runFocus(`ws://127.0.0.1:${unusedPort}/api/v1/ws`);
  assert.equal(unavailable.code, 1); assert.equal(unavailable.stdout, "");
  assert.match(unavailable.stderr, /no command was sent/);

  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  let authenticated = false;
  server.on("connection", ws => ws.once("message", () => { authenticated = true; ws.close(1011, "Stopped"); }));
  const disconnected = await runFocus(`ws://127.0.0.1:${server.address().port}/api/v1/ws`);
  assert.equal(authenticated, true); assert.equal(disconnected.code, 1); assert.equal(disconnected.stdout, "");
  assert.match(disconnected.stderr, /no command was sent/);
});
