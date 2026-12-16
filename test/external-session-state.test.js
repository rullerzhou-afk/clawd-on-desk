"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { WebSocket } = require("ws");
const { getAllAgents, getAgent } = require("../agents/registry");
const { makeSessionKey } = require("../src/session-key");
const { buildSessionSnapshot } = require("../src/state-session-snapshot");
const { projectExternalSessions, diffExternalSnapshots } = require("../src/network/external-session-projection");
const { createExternalSessionApi } = require("../src/network/external-session-api");
const { createExternalApiClientStore } = require("../src/network/external-api-token-store");
const { ExternalSessionClient } = require("../src/network/external-session-client");
const { createPermissionIngressHarness, waitUntil } = require("./helpers/permission-ingress-harness");

const snapshotOptions = { resolveAgentDisplayName: id => getAgent(id)?.name || id,
  readCodexThreadName: () => null, focusHostPlatform: "darwin" };

test("all registered harnesses retain their existing normalized states without gaining controls", () => {
  for (const agent of getAllAgents()) {
    const states = new Set(["idle", ...Object.values(agent.eventMap || {})]);
    for (const state of states) {
      const id = makeSessionKey({ rawSessionId: "distribution-" + agent.id });
      const snapshot = buildSessionSnapshot(new Map([[id, { agentId: agent.id, state,
        recentEvents: [{ event: "DistributionFixture", state, at: 123 }] }]]), snapshotOptions);
      const projected = projectExternalSessions(snapshot);
      const row = projected.sessions[0];
      assert.equal(row.agentId, agent.id, agent.id);
      assert.equal(row.state, state, agent.id + ": " + state);
      assert.equal(row.effectiveState, snapshot.sessions[0].effectiveState || state);
      assert.deepEqual(row.recentEvents, [{ name: "DistributionFixture", state, at: 123 }]);
      assert.deepEqual(row.pendingPermissionIds, []);
      assert.equal(row.focus.available, false);
      assert.equal(row.model, null);
      assert.equal(row.contextUsage, null);
      assert.deepEqual(projected.permissions, []);
      for (const action of ["focus", "approve", "answer", "plan", "trust", "pet"]) {
        assert.equal(projected.capabilities[action], false, agent.id + ": " + action);
      }
    }
  }
});

test("CodeBuddy client and source facts remain distinct for identical raw IDs across profiles", () => {
  const rows = [
    { profileId: "local", rawSessionId: "cli-session", codebuddyClient: "CLI", platform: "darwin" },
    { profileId: "local", rawSessionId: "ide-session", codebuddyClient: "CodeBuddyIDE", platform: "win32" },
    { profileId: "cvm-profile", rawSessionId: "cli-session", host: "QA CVM", codebuddyClient: "CLI", platform: "linux" },
    { profileId: "wsl-profile", rawSessionId: "cli-session", host: "wsl:Ubuntu", wslDistro: "Ubuntu", codebuddyClient: "CLI", platform: "wsl" },
  ];
  const sessions = new Map(rows.map(row => [makeSessionKey(row), { ...row, agentId: "codebuddy",
    state: "thinking", cwd: "/private/project", transcriptPath: "/private/transcript.jsonl",
    sourcePid: 12345, sessionAutomationGrantId: "PRIVATE GRANT" }]));
  const snapshot = buildSessionSnapshot(sessions, snapshotOptions);
  const projected = projectExternalSessions(snapshot);
  assert.equal(new Set(projected.sessions.map(row => row.id)).size, 4);
  assert.deepEqual(projected.sessions.map(row => row.codebuddyClient), ["CLI", "CodeBuddyIDE", "CLI", "CLI"]);
  assert.deepEqual(projected.sessions.map(row => row.platform), ["darwin", "win32", "linux", "wsl"]);
  assert.deepEqual(projected.sessions.map(row => row.source.type), ["local", "local", "ssh", "wsl"]);
  assert.equal(projected.sessions[2].source.profileId, "cvm-profile");
  assert.equal(projected.sessions[3].source.displayLabel, "WSL: Ubuntu");
  for (const value of ["/private/", "transcriptPath", "sourcePid", "PRIVATE GRANT"]) {
    assert.equal(JSON.stringify(projected).includes(value), false);
  }
});

test("carrier-only updates are delivered and missing metadata never borrows another session's facts", () => {
  const base = { id: "codebuddy-session", agentId: "codebuddy", state: "working", codebuddyClient: "CLI" };
  const first = projectExternalSessions({ sessions: [base] });
  const next = projectExternalSessions({ sessions: [{ ...base, codebuddyClient: "CodeBuddyIDE", platform: "win32" }] });
  const delta = diffExternalSnapshots(first, next);
  assert.equal(delta.upsert.sessions[0].codebuddyClient, "CodeBuddyIDE");
  assert.equal(delta.upsert.sessions[0].platform, "win32");
  assert.deepEqual(delta.upsert.harnesses, []);
  const missing = projectExternalSessions({ sessions: [
    { id: "unknown-codebuddy", agentId: "codebuddy", state: "idle" },
    { ...base, id: "another-harness", agentId: "pi" },
  ] });
  for (const row of missing.sessions) {
    assert.equal(row.codebuddyClient, null);
    assert.equal(row.platform, null);
    assert.equal(row.model, null);
  }
});

async function liveDistribution(t) {
  const loader = require("../src/theme-loader");
  loader.init(path.resolve(__dirname, "../src"));
  const theme = structuredClone(loader.loadTheme("clawd"));
  theme.timings.minDisplay = {};
  const noop = () => {};
  let api, ingress, directory;
  const clients = [];
  const state = require("../src/state")({ theme, lang: "en", doNotDisturb: false,
    miniMode: false, miniTransitioning: false, mouseOverPet: false, idlePaused: false,
    mouseStillSince: Date.now(), pendingPermissions: [], playSound: noop, sendToRenderer: noop,
    syncHitWin: noop, sendToHitWin: noop, miniPeekIn: noop, miniPeekOut: noop,
    buildContextMenu: noop, buildTrayMenu: noop, resolvePermissionEntry: noop,
    dismissPermissionsForDnd: noop, getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    broadcastSessionSnapshot: () => api?.onSnapshot(), focusHostPlatform: "darwin", t: key => key });
  t.after(async () => {
    for (const client of clients) client.close();
    if (api) await api.cleanup();
    if (ingress) await ingress.close();
    state.cleanup();
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  });
  ingress = await createPermissionIngressHarness({ ctxOverrides: { theme, STATE_SVGS: state.STATE_SVGS,
    sessions: state.sessions, updateSession: (...args) => state.updateSession(...args),
    updateSessionMetadata: (...args) => state.updateSessionMetadata(...args),
    setState: (...args) => state.setState(...args) } });
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-state-distribution-"));
  const store = createExternalApiClientStore({ filePath: path.join(directory, "credentials.json") });
  const credential = store.create({ name: "Read-only state test", scopes: ["state"] });
  const settings = { externalApiEnabled: true, externalApiPort: 23339 };
  api = createExternalSessionApi({ clientStore: store, getSettings: () => settings,
    getSessionSnapshot: () => state.buildSessionSnapshot(), focusSession: () => false, listenPort: 0 });
  await api.reconcile(settings);
  async function connect() {
    let latest = null;
    const client = new ExternalSessionClient({ url: "ws://127.0.0.1:" + api.getStatus().port + "/api/v1/ws",
      token: credential.token, WebSocket, onState: value => { latest = value; } });
    clients.push(client); client.connect();
    await waitUntil(() => latest !== null, "initial distribution snapshot missing");
    return { client, get latest() { return latest; } };
  }
  function post(body) {
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: "127.0.0.1", port: ingress.port, path: "/state", method: "POST",
        headers: { "Content-Type": "application/json" } }, res => {
        let text = ""; res.on("data", chunk => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, text }));
      });
      req.on("error", reject); req.end(JSON.stringify(body));
    });
  }
  return { state, api, post, connect };
}

test("CodeBuddy's existing HTTP states reach the read-only WS client through completion, reconnect and session end", { timeout: 15000 }, async t => {
  const fixture = await liveDistribution(t);
  const peer = await fixture.connect();
  const sid = "codebuddy-native-shaped-session", id = makeSessionKey({ rawSessionId: sid });
  const events = Object.entries(getAgent("codebuddy").eventMap).filter(([event]) => event !== "SessionEnd");
  for (const [event, state] of events) {
    const result = await fixture.post({ agent_id: "codebuddy", session_id: sid, state, event,
      ...(event === "SessionStart" ? { codebuddy_client: "CodeBuddyIDE", cwd: "/private/same-project" } : {}) });
    assert.equal(result.status, 200, event + ": " + result.text);
    const expected = projectExternalSessions(fixture.state.buildSessionSnapshot()).sessions;
    await waitUntil(() => JSON.stringify(peer.latest.sessions) === JSON.stringify(expected),
      event + " distribution differs from the Dashboard snapshot");
    const source = fixture.state.buildSessionSnapshot().sessions.find(row => row.id === id);
    const distributed = peer.latest.sessions.find(row => row.id === id);
    assert.equal(distributed.state, source.state, event);
    assert.equal(distributed.badge, source.badge, event);
    assert.equal(distributed.lastEvent?.name, source.lastEvent?.rawEvent, event);
    assert.equal(distributed.codebuddyClient, "CodeBuddyIDE", "the observed client stays sticky");
    assert.equal(distributed.recentEvents.at(-1).state, source.recentEvents.at(-1).state);
    assert.equal(distributed.planProgress, null);
    assert.deepEqual(distributed.pendingPermissionIds, []);
    assert.deepEqual(peer.latest.permissions, []);
  }
  peer.client.close();
  assert.equal((await fixture.post({ agent_id: "codebuddy", session_id: sid, state: "thinking", event: "UserPromptSubmit" })).status, 200);
  const reconnected = await fixture.connect();
  const latest = reconnected.latest.sessions.find(row => row.id === id);
  assert.equal(latest.state, "thinking");
  assert.equal(latest.lastEvent.name, "UserPromptSubmit");
  assert.equal(latest.codebuddyClient, "CodeBuddyIDE");
  assert.equal((await reconnected.client.command("permission.beginSessionTrust", { requestId: "unsupported" })).status, "forbidden");
  assert.equal((await fixture.post({ agent_id: "codebuddy", session_id: sid, state: "sleeping", event: "SessionEnd" })).status, 200);
  await waitUntil(() => reconnected.latest.sessions.length === 0 && reconnected.latest.harnesses.length === 0,
    "ended CodeBuddy session was not removed");
});
