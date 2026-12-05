"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { WebSocket } = require("ws");
const { createExternalSessionApi } = require("../src/network/external-session-api");
const { createExternalApiClientStore } = require("../src/network/external-api-token-store");
const { ExternalSessionClient } = require("../src/network/external-session-client");
const { classifyPermissionInteraction } = require("../src/permission-automation-policy");
const { createPermissionIngressHarness, postPermission, waitUntil } = require("./helpers/permission-ingress-harness");

async function setup(t, overrides = {}, render = false) {
  let harness;
  let settings = { externalApiEnabled: true, externalApiApprovalEnabled: true };
  harness = await createPermissionIngressHarness({ render, ctxOverrides: {
    maybeStartRemoteApproval: entry => harness.permission.maybeStartRemoteApproval(entry),
    ...overrides,
  } });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-permission-clients-"));
  const store = createExternalApiClientStore({ filePath: path.join(directory, "clients.json") });
  const issued = store.create({ name: "Approval fixture", scopes: ["state", "approve"] });
  const token = issued.token;
  const api = createExternalSessionApi({ clientStore: store, copyToken() {},
    getSettings: () => settings, getSessionSnapshot: () => ({ sessions: [], orderedIds: [] }),
    focusSession: () => false, permissionApi: harness.permission.externalApi, listenPort: 0 });
  t.after(async () => { await api.cleanup(); await harness.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  await api.reconcile(settings);
  const clients = [];
  async function client(credentials = issued) {
    const value = new ExternalSessionClient({ url: `ws://127.0.0.1:${api.getStatus().port}/api/v1/ws`,
      token: credentials.token, WebSocket, reconnect: false });
    clients.push(value); t.after(() => value.close()); value.connect();
    await waitUntil(() => value.data, "external client did not connect");
    return value;
  }
  function request(label = "fixture") {
    return postPermission(harness.port, { agent_id: "claude-code", session_id: "fixture-session",
      tool_name: "Bash", tool_input: { command: `echo ${label}`, description: `Run ${label}` } });
  }
  return { harness, api, store, issued, client, request,
    async setSettings(values) { settings = { ...settings, ...values }; await api.reconcile(settings); },
  };
}

test("late subscriptions receive exact pending request IDs; external Allow/Deny reaches real hook HTTP responses", async t => {
  const fixture = await setup(t);
  const pending = fixture.request("allow-fixture");
  await waitUntil(() => fixture.harness.permission.externalApi.snapshot().length === 1, "manual request not projected");
  const client = await fixture.client();
  const record = client.data.permissions[0];
  assert.match(record.requestId, /^[a-f0-9-]{36}$/);
  assert.equal(record.summary, "Run allow-fixture");
  assert.ok(!JSON.stringify(record).includes("echo allow-fixture"));
  assert.equal((await client.command("permission.decide", { requestId: record.requestId, decision: "allow" })).status, "applied");
  const allowed = await pending.response;
  assert.equal(allowed.status, 200);
  assert.equal(JSON.parse(allowed.body).hookSpecificOutput.decision.behavior, "allow");
  assert.equal((await client.command("permission.decide", { requestId: record.requestId, decision: "deny" })).status, "resolved");
  await waitUntil(() => client.data.permissions.length === 0, "resolved permission not retracted");

  const second = fixture.request("deny-fixture");
  await waitUntil(() => client.data.permissions.length === 1, "next request missing");
  const nextId = client.data.permissions[0].requestId;
  assert.notEqual(nextId, record.requestId);
  assert.equal((await client.command("permission.decide", { requestId: nextId, decision: "deny" })).status, "applied");
  assert.equal(JSON.parse((await second.response).body).hookSpecificOutput.decision.behavior, "deny");
});

test("desktop and multiple external clients race through the same first-decision owner", async t => {
  const fixture = await setup(t);
  const a = await fixture.client(); const b = await fixture.client();
  const pending = fixture.request();
  await waitUntil(() => a.data.permissions.length && b.data.permissions.length, "request missing");
  const requestId = a.data.permissions[0].requestId;
  const results = await Promise.all([
    a.command("permission.decide", { requestId, decision: "allow" }),
    b.command("permission.decide", { requestId, decision: "deny" }),
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), ["applied", "resolved"]);
  const behavior = JSON.parse((await pending.response).body).hookSpecificOutput.decision.behavior;
  assert.equal(behavior, results[0].status === "applied" ? "allow" : "deny");

  const local = fixture.request("desktop");
  await waitUntil(() => a.data.permissions.length, "desktop request missing");
  const staleId = a.data.permissions[0].requestId;
  fixture.harness.permission.resolvePermissionEntry(fixture.harness.permission.pendingPermissions[0], "deny");
  assert.equal((await a.command("permission.decide", { requestId: staleId, decision: "allow" })).status, "resolved");
  assert.equal(JSON.parse((await local.response).body).hookSpecificOutput.decision.behavior, "deny");
});

test("native cancellation and live DND/agent gates invalidate stale external commands", async t => {
  let enabled = true;
  const fixture = await setup(t, { isAgentEnabled: () => enabled });
  const client = await fixture.client();
  const pending = fixture.request();
  await waitUntil(() => client.data.permissions.length, "request missing");
  const id = client.data.permissions[0].requestId;
  fixture.harness.ctx.doNotDisturb = true;
  assert.equal((await client.command("permission.decide", { requestId: id, decision: "allow" })).status, "unavailable");
  assert.equal(pending.settled, false);
  fixture.harness.ctx.doNotDisturb = false; enabled = false;
  assert.equal((await client.command("permission.decide", { requestId: id, decision: "deny" })).status, "unavailable");
  enabled = true; pending.request.destroy(); await pending.response;
  await waitUntil(() => fixture.harness.permission.pendingPermissions.length === 0, "native request not cancelled");
  assert.equal((await client.command("permission.decide", { requestId: id, decision: "allow" })).status, "resolved");
});

test("withdrawing approval authorization and disconnecting leave a desktop-owned request pending", async t => {
  const fixture = await setup(t);
  const client = await fixture.client();
  const pending = fixture.request();
  await waitUntil(() => client.data.permissions.length, "request missing");
  const id = client.data.permissions[0].requestId;
  await fixture.setSettings({ externalApiApprovalEnabled: false });
  assert.equal((await client.command("permission.decide", { requestId: id, decision: "allow" })).status, "forbidden");
  client.close();
  await waitUntil(() => fixture.api.getStatus().clients === 0, "client still connected");
  assert.equal(pending.settled, false);
  assert.equal(fixture.harness.permission.pendingPermissions.length, 1);
  fixture.harness.permission.resolvePermissionEntry(fixture.harness.permission.pendingPermissions[0], "allow");
  assert.equal(JSON.parse((await pending.response).body).hookSpecificOutput.decision.behavior, "allow");
});

test("external remote-only approval accepts a decision and disconnect falls back without a fabricated deny", async t => {
  const fixture = await setup(t, { getBubblePolicy: () => ({ enabled: false, autoCloseMs: 0 }) });
  const client = await fixture.client();
  const pending = fixture.request("remote-only");
  await waitUntil(() => client.data.permissions.length, "remote-only request missing");
  assert.equal(fixture.harness.permission.pendingPermissions[0].remoteOnly, true);
  assert.equal((await client.command("permission.decide", { requestId: client.data.permissions[0].requestId, decision: "allow" })).status, "applied");
  assert.equal(JSON.parse((await pending.response).body).hookSpecificOutput.decision.behavior, "allow");
  const disconnected = fixture.request("disconnect");
  await waitUntil(() => client.data.permissions.length, "disconnect request missing");
  client.close();
  const result = await disconnected.response;
  assert.ok(result.error || (result.status === 204 && !result.body));
  assert.ok(!result.body?.includes("deny"));
  assert.equal(fixture.harness.permission.pendingPermissions.length, 0);
});

test("external disconnect does not consume remote-only approval when another decision channel is waiting", async t => {
  let resolveTelegram;
  const fixture = await setup(t, { getBubblePolicy: () => ({ enabled: false, autoCloseMs: 0 }), getTelegramApprovalClient: () => ({
    isEnabled: () => true, requestApproval: () => new Promise(resolve => { resolveTelegram = resolve; }),
  }) });
  const client = await fixture.client(); const pending = fixture.request();
  await waitUntil(() => client.data.permissions.length, "request missing");
  assert.equal(fixture.harness.permission.pendingPermissions[0].remoteOnly, true);
  client.close(); await waitUntil(() => fixture.api.getStatus().clients === 0, "client still connected");
  assert.equal(pending.settled, false);
  resolveTelegram("deny");
  assert.equal(JSON.parse((await pending.response).body).hookSpecificOutput.decision.behavior, "deny");
});

test("questions, plan review, unknown and state-only agents never acquire external Allow/Deny capability", async t => {
  const fixture = await setup(t);
  const client = await fixture.client();
  for (const [agentId, toolName] of [["claude-code", "AskUserQuestion"], ["claude-code", "ExitPlanMode"],
    ["workbuddy", "Bash"], ["pi", "Bash"], ["unknown", "Bash"]]) {
    const entry = { res: { destroyed: false, writableEnded: false }, sessionId: "fixture", agentId, toolName,
      toolInput: {}, interaction: classifyPermissionInteraction({ agentId, toolName, eventKind: "permission" }) };
    fixture.harness.permission.addPendingPermission(entry);
    fixture.harness.permission.maybeStartRemoteApproval(entry);
    assert.equal(fixture.harness.permission.externalApi.snapshot().length, 0, `${agentId}/${toolName}`);
    fixture.harness.permission.removePendingPermission(entry);
  }
  assert.equal(client.data.permissions.length, 0);
});

test("a late external subscriber joins an existing remote-only request before sibling fallback", async t => {
  let resolveTelegram;
  const fixture = await setup(t, { getBubblePolicy: () => ({ enabled: false, autoCloseMs: 0 }),
    getTelegramApprovalClient: () => ({ isEnabled: () => true, requestApproval: () => new Promise(resolve => { resolveTelegram = resolve; }) }) });
  const pending = fixture.request("late-client");
  await waitUntil(() => fixture.harness.permission.pendingPermissions.length === 1, "remote request missing");
  assert.equal(fixture.harness.permission.pendingPermissions[0].remoteOnly, true);
  const client = await fixture.client();
  assert.equal(client.data.permissions.length, 1);
  resolveTelegram(null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending.settled, false);
  assert.equal((await client.command("permission.decide", { requestId: client.data.permissions[0].requestId, decision: "allow" })).status, "applied");
  assert.equal(JSON.parse((await pending.response).body).hookSpecificOutput.decision.behavior, "allow");
});

test("automatic approvals are resolved before an external request is ever published", async t => {
  const fixture = await setup(t, { getPermissionAutomationMode: () => "auto-tools", getEffectivePermissionAutomationMode: () => "auto-tools" }, true);
  const client = await fixture.client();
  const states = []; client.onState = value => { if (value) states.push(value); };
  const pending = fixture.request("automatic");
  const result = await pending.response;
  assert.equal(result.status, 200);
  assert.equal(JSON.parse(result.body).hookSpecificOutput.decision.behavior, "allow");
  assert.equal(fixture.harness.permission.pendingPermissions.length, 0);
  assert.equal(fixture.harness.permission.externalApi.snapshot().length, 0);
  assert.ok(states.every(state => state.permissions.length === 0));
});

test("external decisions recheck Codex intercept and subagent authorization on live requests", async t => {
  let intercept = true;
  let subagents = true;
  const fixture = await setup(t, { isCodexPermissionInterceptEnabled: () => intercept,
    isAgentSubagentPermissionsEnabled: () => subagents });
  const client = await fixture.client();
  const entry = { res: { destroyed: false, writableEnded: false }, sessionId: "codex-fixture",
    agentId: "codex", isCodex: true, toolName: "Bash", toolInput: { description: "Isolated Codex gate check" },
    interaction: classifyPermissionInteraction({ agentId: "codex", toolName: "Bash", eventKind: "permission" }) };
  fixture.harness.permission.addPendingPermission(entry);
  fixture.harness.permission.maybeStartRemoteApproval(entry);
  await waitUntil(() => client.data.permissions.length === 1, "Codex request missing");
  const requestId = client.data.permissions[0].requestId;
  intercept = false;
  assert.equal((await client.command("permission.decide", { requestId, decision: "allow" })).status, "unavailable");
  intercept = true;
  entry.subagentId = "child-fixture"; subagents = false;
  assert.equal((await client.command("permission.decide", { requestId, decision: "deny" })).status, "unavailable");
  assert.equal(fixture.harness.permission.pendingPermissions.includes(entry), true);
  fixture.harness.permission.removePendingPermission(entry);
});

test("a read-only client cannot decide an observed request ID or keep remote-only requests pending", async t => {
  const fixture = await setup(t, { getBubblePolicy: () => ({ enabled: false, autoCloseMs: 0 }) });
  const readerCredential = fixture.store.create({ name: "Read-only observer" });
  const reader = await fixture.client(readerCredential);
  const noReviewer = fixture.request("no-authorized-reviewer");
  const native = await noReviewer.response;
  assert.ok(native.error || native.status === 204);
  assert.ok(!native.body?.includes('"deny"'));
  assert.equal(fixture.harness.permission.pendingPermissions.length, 0);
  assert.deepEqual(reader.data.permissions, []);
  const approver = await fixture.client();
  const pending = fixture.request("scoped-approval");
  await waitUntil(() => approver.data.permissions.length === 1, "approver request missing");
  const requestId = approver.data.permissions[0].requestId;
  assert.equal((await reader.command("permission.decide", { requestId, decision: "allow" })).status, "forbidden");
  assert.equal(pending.settled, false);
  assert.equal((await approver.command("permission.decide", { requestId, decision: "deny" })).status, "applied");
  assert.equal(JSON.parse((await pending.response).body).hookSpecificOutput.decision.behavior, "deny");
});

test("targeted revocation keeps another approver active; withdrawal of the last approver falls back despite read-only sockets", async t => {
  const fixture = await setup(t, { getBubblePolicy: () => ({ enabled: false, autoCloseMs: 0 }) });
  const reader = await fixture.client(fixture.store.create({ name: "Only watches" }));
  const a = await fixture.client();
  const bCredential = fixture.store.create({ name: "Independent reviewer", scopes: ["state", "approve"] });
  const b = await fixture.client(bCredential);
  const pending = fixture.request("two-reviewers");
  await waitUntil(() => a.data.permissions.length && b.data.permissions.length, "reviewer requests missing");
  const closed = once(a.ws, "close"); fixture.api.revokeClient({ id: fixture.issued.client.id }); await closed;
  assert.equal(pending.settled, false);
  assert.equal((await b.command("permission.decide", { requestId: b.data.permissions[0].requestId, decision: "allow" })).status, "applied");
  assert.equal(JSON.parse((await pending.response).body).hookSpecificOutput.decision.behavior, "allow");
  const last = fixture.request("last-reviewer-withdrawal");
  await waitUntil(() => b.data.permissions.length === 1, "last request missing");
  const id = b.data.permissions[0].requestId;
  fixture.api.updateClient({ id: bCredential.client.id, name: "Now read-only", scopes: ["state"] });
  const fallback = await last.response;
  assert.ok(fallback.error || fallback.status === 204); assert.ok(!fallback.body?.includes('"deny"'));
  assert.equal((await b.command("permission.decide", { requestId: id, decision: "deny" })).status, "forbidden");
  assert.ok(reader.data); assert.ok(b.data); assert.equal(fixture.api.getStatus().clients, 2);
});
