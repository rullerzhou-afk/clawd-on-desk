"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const path = require("node:path");
const os = require("node:os");
const Module = require("node:module");
const { spawn } = require("node:child_process");
const { once, EventEmitter } = require("node:events");
class TrustTestWindow extends EventEmitter {
  constructor() {
    super(); this.destroyed = false; this.visible = false;
    this.webContents = new EventEmitter(); this.webContents.send = () => {};
    this.webContents.isDestroyed = () => this.destroyed;
  }
  static fromWebContents(sender) { return sender.__window; }
  isDestroyed() { return this.destroyed; }
  isVisible() { return this.visible; }
  setAlwaysOnTop() {}
  setSkipTaskbar() {}
  setBounds(bounds) { this.bounds = bounds; }
  getBounds() { return this.bounds; }
  loadFile() {}
  showInactive() { this.visible = true; }
  hide() { this.visible = false; }
  destroy() { if (!this.destroyed) { this.destroyed = true; this.emit("closed"); } }
}
const originalLoad = Module._load;
Module._load = function(name) {
  if (name === "electron") return { BrowserWindow: TrustTestWindow,
    globalShortcut: { register: () => true, unregister() {}, isRegistered: () => false } };
  return originalLoad.apply(this, arguments);
};
const { createPermissionIngressHarness, postPermission, waitUntil } = require("./helpers/permission-ingress-harness");
Module._load = originalLoad;
const initState = require("../src/state");
const loader = require("../src/theme-loader");
const { createTranslator } = require("../src/i18n");
const { resolveSessionIdentity } = require("../src/session-key");
const { assessSessionAutomationIdentity } = require("../src/session-automation-identity");
const { createSessionAutomationCoordinator } = require("../src/session-automation-coordinator");
const { createSessionAutomationStore } = require("../src/session-automation-store");
const { classifyPermissionInteraction } = require("../src/permission-automation-policy");
const sid = "019f9c87-23a9-7d03-a7ac-c11e3270c3b8";
const otherSid = "029f9c87-23a9-7d03-a7ac-c11e3270c3b8";
const canonical = raw => resolveSessionIdentity(raw, "local").sessionId;
const transcript = raw => path.join(os.tmpdir(), "clawd-trust-test", raw + ".jsonl");
const identity = raw => assessSessionAutomationIdentity({ agentId: "codebuddy", channel: "state", rawSessionId: raw,
  hookSource: "codebuddy-hook", codebuddyClient: "CodeBuddyIDE", transcriptPath: transcript(raw), agentPid: process.pid });

function session(raw) {
  return { agentId: "codebuddy", rawSessionId: raw, profileId: "local", sourcePid: process.pid,
    agentPid: process.pid, codebuddyClient: "CodeBuddyIDE", transcriptPath: transcript(raw),
    sessionAutomationIdentity: identity(raw), codebuddyGenerationId: "a".repeat(32) };
}

function dashboardTrustHarness(t) {
  loader.init(path.join(__dirname, "../src"));
  const lifecycle = [], warnings = [];
  const store = createSessionAutomationStore();
  let coordinator;
  const ctx = { theme: loader.loadTheme("clawd"), t: createTranslator(() => "en"), lang: "en", pendingPermissions: [],
    playSound() {}, sendToRenderer() {}, sendToHitWin() {}, syncHitWin() {}, buildContextMenu() {}, buildTrayMenu() {},
    onSessionAutomationLifecycleEnd(event) { lifecycle.push(event); coordinator.onSessionLifecycleEnd(event); } };
  const state = initState(ctx);
  coordinator = createSessionAutomationCoordinator({ store, getSession: id => state.sessions.get(id),
    listPending: () => [], getGlobalMode: () => "off", canAutoResolvePendingPermission: () => false,
    showWarning: () => new Promise(resolve => warnings.push(resolve)) });
  t.after(() => state.cleanup());
  function metadata(patch = {}) {
    const current = { ...session(sid), hookSource: "codebuddy-hook", ...patch };
    current.sessionAutomationIdentity = assessSessionAutomationIdentity({ agentId: "codebuddy", channel: "state",
      rawSessionId: current.rawSessionId, profileId: current.profileId, hookSource: "codebuddy-hook",
      codebuddyClient: current.codebuddyClient, transcriptPath: current.transcriptPath, agentPid: current.agentPid });
    return current;
  }
  const update = (event, patch = {}) => state.updateSession(canonical(sid), event === "SessionEnd" ? "sleeping"
    : event === "SessionStart" ? "idle" : "working", event, metadata(patch));
  const request = () => coordinator.setSessionAutomationOverride({ sessionId: canonical(sid), mode: "auto-tools" });
  return { state, store, coordinator, warnings, lifecycle, update, request, metadata };
}

async function ownedCarrier(t) {
  const child = spawn(process.execPath, ["-e", "process.send('ready');process.on('message',v=>{if(v==='exit'){process.disconnect();process.exit(0)}})"],
    { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  await once(child, "message");
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, "exit"); child.send("exit"); await exit;
  });
  return child;
}

async function liveStateTrustHarness(t, { mode = "off", client = "CodeBuddyIDE", globalMode = "unattended",
  warning = async () => ({ confirmed: true }) } = {}) {
  loader.init(path.join(__dirname, "../src"));
  const lifecycle = [], store = createSessionAutomationStore();
  let coordinator;
  const ctx = { theme: loader.loadTheme("clawd"), t: createTranslator(() => "en"), lang: "en", pendingPermissions: [],
    playSound() {}, sendToRenderer() {}, sendToHitWin() {}, syncHitWin() {}, buildContextMenu() {}, buildTrayMenu() {},
    onSessionAutomationLifecycleEnd(event) { lifecycle.push(event); coordinator.onSessionLifecycleEnd(event); } };
  const state = initState(ctx);
  const h = await createPermissionIngressHarness({ render: true, ctxOverrides: { sessions: state.sessions, theme: ctx.theme, t: ctx.t,
    updateSession: state.updateSession, setState: state.setState, STATE_SVGS: state.STATE_SVGS,
    getEffectivePermissionAutomationMode: entry => coordinator.getEffectiveMode(entry),
    hasSessionAutomationOverride: entry => !!coordinator.getRecordForEntry(entry),
  } });
  ctx.pendingPermissions = h.permission.pendingPermissions;
  ctx.resolvePermissionEntry = h.permission.resolvePermissionEntry;
  coordinator = createSessionAutomationCoordinator({ store, getSession: id => state.sessions.get(id),
    listPending: () => h.permission.pendingPermissions, getGlobalMode: () => globalMode,
    canAutoResolvePendingPermission: h.permission.canAutoResolvePendingPermission,
    resolvePermissionEntry: h.permission.resolvePermissionEntry, showWarning: warning,
  });
  t.after(async () => { state.cleanup(); await h.close(); });
  const packet = { agent_id: "codebuddy", hook_source: "codebuddy-hook", session_id: sid,
    codebuddy_client: client, transcript_path: transcript(sid), source_pid: process.pid, agent_pid: process.pid,
    pid_chain: [process.pid], cwd: os.tmpdir() };
  const send = async (event, patch = {}, omitted = []) => {
    const body = { ...packet, state: event === "Stop" ? "idle" : "working", event, ...patch };
    for (const key of omitted) delete body[key];
    const response = await postPermission(h.port, body, {}, "/state").response;
    assert.equal(response.status, 200);
  };
  const request = () => postPermission(h.port, { session_id: sid, client, transcript_path: transcript(sid),
    tool_name: "Write", tool_input: { file_path: "isolated-fixture.txt", content: "fixture" } },
    { "X-Clawd-Agent-Id": "codebuddy" }, "/permission/clawd-on-desk");
  await send("UserPromptSubmit");
  assert.equal((await coordinator.setSessionAutomationOverride({ sessionId: canonical(sid), mode })).status, "applied");
  return { h, state, store, coordinator, lifecycle, packet, send, request };
}

for (const client of ["CLI", "CodeBuddyIDE"]) {
  test(`partial ${client} tool state cannot remove an explicit off before the next HTTP Write`, async t => {
    const h = await liveStateTrustHarness(t, { client });
    const before = h.state.sessions.get(canonical(sid));
    await h.send("PreToolUse", { cwd: path.join(os.tmpdir(), "new-object") }, ["codebuddy_client"]);
    assert.notEqual(h.state.sessions.get(canonical(sid)), before);
    const request = h.request();
    await waitUntil(() => request.settled || (h.h.shown.length === 1 && h.h.permission.pendingPermissions.length === 1),
      "next Write must complete or reach its manual card");
    t.diagnostic(`partial state store mode=${h.store.list()[0]?.mode}, lifecycle=${h.lifecycle.length}, Write settled=${request.settled}`);
    assert.equal(request.settled, false, "global unattended cannot allow a session explicitly set to off");
    assert.equal(h.store.list()[0]?.mode, "off", "partial activity preserves the user's stricter override");
    assert.equal(h.lifecycle.length, 0);
    assert.equal(h.coordinator.getEffectiveMode(h.h.permission.pendingPermissions[0]), "off");
    h.h.permission.resolvePermissionEntry(h.h.permission.pendingPermissions[0], "no-decision");
    await request.response;
  });
}

test("ordinary partial CodeBuddy updates preserve off and auto-tools for every omitted metadata combination", async t => {
  const keys = ["codebuddy_client", "transcript_path", "agent_pid"];
  for (const mode of ["off", "auto-tools"]) {
    const h = await liveStateTrustHarness(t, { mode });
    const grant = h.store.list()[0].grantId;
    for (let mask = 1; mask < 8; mask++) {
      const omitted = keys.filter((_key, index) => mask & (1 << index));
      const event = mask % 2 ? "PostToolUse" : "Stop";
      await h.send(event, {}, omitted);
      const current = h.state.sessions.get(canonical(sid));
      assert.equal(current.sessionAutomationIdentity.eligible, true, mode + " / " + omitted);
      assert.equal(h.store.list()[0]?.mode, mode); assert.equal(h.store.list()[0]?.grantId, grant);
      assert.equal(h.lifecycle.length, 0);
    }
  }
});

test("explicit invalid CodeBuddy state fields cannot inherit verified metadata", async t => {
  const patches = [{ codebuddy_client: null }, { codebuddy_client: "" }, { codebuddy_client: " " },
    { codebuddy_client: 17 }, { codebuddy_client: "unsupported" }, { transcript_path: null }, { transcript_path: "" },
    { transcript_path: 17 }, { transcript_path: "relative.jsonl" }, { agent_pid: null }, { agent_pid: "" },
    { agent_pid: String(process.pid) }, { agent_pid: 0 }, { agent_pid: 1.5 }, { source_pid: null }, { source_pid: "" }];
  for (const patch of patches) {
    const h = await liveStateTrustHarness(t, { mode: "auto-tools" });
    await h.send("PreToolUse", patch);
    assert.equal(h.store.list().length, 0, JSON.stringify(patch));
    assert.equal(h.state.sessions.get(canonical(sid)).sessionAutomationIdentity.eligible, false, JSON.stringify(patch));
    assert.equal(h.lifecycle.length, 1, JSON.stringify(patch));
  }
});

test("partial updates keep pending Dashboard confirmation while explicit identity changes cancel it", async t => {
  for (const boundary of [null, { codebuddy_client: "CLI" }, { transcript_path: path.join(os.tmpdir(), "other-source", sid + ".jsonl") },
    { agent_pid: process.ppid }, { source_pid: process.ppid }, { host: "remote" }, { wsl_distro: "Ubuntu" }, { headless: true }]) {
    let release;
    const h = await liveStateTrustHarness(t, { warning: () => new Promise(resolve => { release = resolve; }) });
    const granting = h.coordinator.setSessionAutomationOverride({ sessionId: canonical(sid), mode: "auto-tools" });
    await h.send("PreToolUse", boundary || {}, boundary ? [] : ["codebuddy_client", "transcript_path", "agent_pid"]);
    release({ confirmed: true });
    assert.equal((await granting).status, boundary ? "unavailable" : "applied", JSON.stringify(boundary));
    assert.equal(h.store.list()[0]?.mode, boundary ? "off" : "auto-tools");
  }
});

test("partial state cannot initialize authority for a fresh session and transient permission keeps off", async t => {
  const h = await liveStateTrustHarness(t);
  await h.send("PreToolUse", { session_id: otherSid }, ["codebuddy_client", "transcript_path", "agent_pid"]);
  assert.equal(h.state.sessions.get(canonical(otherSid)).sessionAutomationIdentity.eligible, false);
  assert.equal(h.store.list()[0]?.mode, "off", "a sibling cannot clear the original session's override");
  await h.send("PermissionRequest", {}, ["codebuddy_client", "transcript_path", "agent_pid"]);
  assert.equal(h.store.list()[0]?.mode, "off"); assert.equal(h.lifecycle.length, 0);
  await h.send("PostToolUse", {}, ["codebuddy_client", "transcript_path", "agent_pid"]);
  assert.equal(h.store.list()[0]?.mode, "off"); assert.equal(h.lifecycle.length, 0);
  const request = h.request();
  await waitUntil(() => request.settled || h.h.permission.pendingPermissions.length === 1, "transient follow-up permission should arrive");
  assert.equal(h.coordinator.getEffectiveMode(h.h.permission.pendingPermissions[0]), "off");
  h.h.permission.resolvePermissionEntry(h.h.permission.pendingPermissions[0], "no-decision"); await request.response;
});

test("an approval with missing fields cannot shield a standing approval from a later process loss", async t => {
  const h = await liveStateTrustHarness(t, { mode: "auto-tools", globalMode: "off" });
  const partial = postPermission(h.h.port, { session_id: sid, tool_name: "Write",
    tool_input: { file_path: "isolated-fixture.txt", content: "fixture" } },
    { "X-Clawd-Agent-Id": "codebuddy" }, "/permission/clawd-on-desk");
  await waitUntil(() => h.h.permission.pendingPermissions.length === 1, "an unidentified approval must ask");
  assert.equal(h.state.sessions.get(canonical(sid)).sessionAutomationIdentity.eligible, true);
  h.h.permission.resolvePermissionEntry(h.h.permission.pendingPermissions[0], "no-decision"); await partial.response;
  assert.equal(h.store.list()[0]?.mode, "auto-tools");
  await h.send("UserPromptSubmit", { source_pid: null }, ["agent_pid"]);
  assert.equal(h.lifecycle.length, 1);
  assert.equal(h.store.list().some(record => record.mode === "auto-tools"), false);
  await h.send("PreToolUse");
  const next = h.request();
  await waitUntil(() => next.settled || h.h.permission.pendingPermissions.length === 1, "the next tool must ask again");
  assert.equal(h.h.permission.pendingPermissions.length, 1);
  h.h.permission.resolvePermissionEntry(h.h.permission.pendingPermissions[0], "no-decision"); await next.response;
});

test("partial raw WSL and nonboolean headless state cannot regain local authority", async t => {
  for (const patch of [{ wsl_sourced: true }, { headless: "false" }]) {
    const h = await liveStateTrustHarness(t, { mode: "auto-tools" });
    await h.send("PreToolUse", patch, ["codebuddy_client"]);
    assert.equal(h.state.sessions.get(canonical(sid)).sessionAutomationIdentity.eligible, false, JSON.stringify(patch));
    assert.equal(h.store.list().length, 0); assert.equal(h.lifecycle.length, 1);
  }
});

test("Dashboard warning cannot authorize the same CodeBuddy SID after replacement by another live process", async t => {
  const first = await ownedCarrier(t), replacement = await ownedCarrier(t);
  const h = dashboardTrustHarness(t);
  h.update("UserPromptSubmit", { agentPid: first.pid, sourcePid: first.pid });
  const granting = h.request();
  assert.equal(h.store.list().length, 0);
  h.update("SessionStart", { agentPid: replacement.pid, sourcePid: replacement.pid });
  assert.equal(h.state.sessions.get(canonical(sid)).agentPid, replacement.pid);
  assert.equal(h.state.sessions.get(canonical(sid)).sessionAutomationIdentity.eligible, true);
  assert.ok(h.lifecycle.some(event => event.reason === "codebuddy-identity-changed"));
  h.warnings.shift()({ confirmed: true });
  assert.equal((await granting).status, "unavailable");
  assert.equal(h.store.list().length, 0, "the old choice cannot create a grant for the new live process");
});

test("Dashboard warning rejects a same-PID ended session and a process replacement ABA", async t => {
  const replacement = await ownedCarrier(t);
  for (const boundary of ["ended", "restart", "process-ABA"]) {
    const h = dashboardTrustHarness(t);
    h.update("UserPromptSubmit");
    const granting = h.request();
    if (boundary === "ended") {
      h.update("SessionEnd");
      assert.equal(h.state.sessions.has(canonical(sid)), false);
    } else if (boundary === "restart") {
      h.update("SessionStart", { codebuddyGenerationId: "b".repeat(32) });
    } else {
      h.update("SessionStart", { agentPid: replacement.pid, sourcePid: replacement.pid });
    }
    h.update("UserPromptSubmit");
    assert.equal(h.state.sessions.get(canonical(sid)).agentPid, process.pid);
    h.warnings.shift()({ confirmed: true });
    assert.equal((await granting).status, "unavailable", boundary);
    assert.equal(h.store.list().length, 0, boundary + " must not reuse the old confirmation");
  }
});

test("Dashboard warning is bound to CodeBuddy client, transcript and source while normal tool updates stay valid", async t => {
  for (const patch of [{ codebuddyClient: "CLI" }, { transcriptPath: path.join(os.tmpdir(), "other-source", sid + ".jsonl") },
    { sourcePid: process.ppid }]) {
    const h = dashboardTrustHarness(t);
    h.update("UserPromptSubmit");
    const granting = h.request();
    h.update("PreToolUse", patch);
    assert.equal(h.state.sessions.get(canonical(sid)).sessionAutomationIdentity.eligible, true);
    h.warnings.shift()({ confirmed: true });
    assert.equal((await granting).status, "unavailable", JSON.stringify(patch));
    assert.equal(h.store.list().length, 0);
  }
  const h = dashboardTrustHarness(t);
  h.update("UserPromptSubmit");
  const oldObject = h.state.sessions.get(canonical(sid));
  const granting = h.request();
  h.update("PreToolUse"); h.update("PostToolUse");
  assert.notEqual(h.state.sessions.get(canonical(sid)), oldObject, "normal activity rebuilds the state object");
  h.update("SessionStart");
  assert.equal(h.lifecycle.length, 0, "an exact duplicate IDE Start is not a lifecycle boundary");
  h.warnings.shift()({ confirmed: true });
  assert.equal((await granting).status, "applied");
  assert.equal(h.store.list().length, 1);
});

test("CodeBuddy deletion cancels Dashboard warnings and grants before same-PID session recreation", async t => {
  for (const removal of ["hidden", "capacity", "clear", "ended"]) {
    for (const withGrant of [false, true]) {
      const h = dashboardTrustHarness(t);
      h.update("UserPromptSubmit");
      if (withGrant) {
        const grant = h.request(); h.warnings.shift()({ confirmed: true });
        assert.equal((await grant).status, "applied");
        assert.equal(h.store.list().length, 1);
      }
      const granting = h.request();
      if (removal === "hidden") {
        assert.equal(h.state.dismissSession(canonical(sid)), true);
      } else if (removal === "clear") {
        assert.equal(h.state.clearSessionsByAgent("codebuddy"), 1);
      } else if (removal === "ended") {
        h.update("SessionEnd");
      } else {
        // Keep the target oldest but within the working timeout. Otherwise the
        // first filler can idle it and stamp it newer than the filler itself.
        h.state.sessions.get(canonical(sid)).updatedAt = Date.now() - 10_000;
        for (let i = 0; i < 20; i++) h.state.updateSession("capacity-control-" + i,
          "working", "PreToolUse", { agentId: "claude-code", sourcePid: process.pid, agentPid: process.pid });
      }
      assert.equal(h.state.sessions.has(canonical(sid)), false, removal);
      assert.equal(h.store.list().length, 0, removal + " must retire an existing grant");
      const endEvents = h.lifecycle.filter(event => event.sessionId === canonical(sid));
      assert.equal(endEvents.length, 1, removal + " reports one actual session deletion");
      assert.equal(endEvents[0].rawSessionId, sid);
      if (removal === "capacity") assert.equal(endEvents[0].reason, "max-sessions-evict");
      h.update("UserPromptSubmit");
      assert.equal(h.state.sessions.get(canonical(sid)).agentPid, process.pid);
      h.warnings.shift()({ confirmed: true });
      assert.equal((await granting).status, "unavailable", removal);
      assert.equal(h.store.list().length, 0, removal + " cannot reuse a deleted session's warning");
    }
  }
});

test("CodeBuddy SessionEnd retires pending work even before the first session row", t => {
  const h = dashboardTrustHarness(t);
  h.update("SessionEnd", { subagentId: "child" });
  assert.equal(h.lifecycle.length, 0, "a child cannot end the main session");
  h.update("SessionEnd");
  assert.equal(h.state.sessions.size, 0);
  assert.equal(h.lifecycle.length, 1);
  assert.equal(h.lifecycle[0].sessionId, canonical(sid));
  assert.equal(h.lifecycle[0].agentId, "codebuddy");
  assert.equal(h.lifecycle[0].reason, "session-end");

  h.update("UserPromptSubmit");
  h.update("SessionEnd", { agentPid: process.pid + 1 });
  assert.equal(h.state.sessions.size, 0);
  assert.equal(h.lifecycle.length, 2, "a changed exit PID must not cause a second retirement");
  assert.equal(h.lifecycle[1].reason, "session-end");
  assert.equal(h.lifecycle[1].rawSessionId, sid);
});

test("CodeBuddy deletion reports no phantom lifecycle and still clears a native card if its callback fails", t => {
  const h = dashboardTrustHarness(t), removed = [];
  h.update("UserPromptSubmit");
  h.state.dismissSession(canonical(sid));
  assert.equal(h.lifecycle.length, 1);
  assert.equal(h.state.dismissSession(canonical(sid)), false);
  assert.equal(h.lifecycle.length, 1, "a missing session cannot emit a second deletion");
  h.state.updateSession("other-agent", "working", "PreToolUse", { agentId: "claude-code", sourcePid: process.pid });
  h.state.dismissSession("other-agent");
  assert.equal(h.lifecycle.length, 1, "this deletion owner must not change other agents' callbacks");
  const ctx = { theme: loader.loadTheme("clawd"), t: createTranslator(() => "en"), lang: "en",
    pendingPermissions: [],
    onSessionAutomationLifecycleEnd() { throw new Error("intentional lifecycle listener failure"); },
    resolvePermissionEntry(entry, behavior) { removed.push({ entry, behavior }); },
    playSound() {}, sendToRenderer() {}, sendToHitWin() {}, syncHitWin() {}, buildContextMenu() {}, buildTrayMenu() {} };
  const state = initState(ctx); t.after(() => state.cleanup());
  state.updateSession(canonical(sid), "thinking", "UserPromptSubmit", h.metadata());
  ctx.pendingPermissions.push({ isCodebuddyNative: true, sessionId: canonical(sid), nativeTurnId: "a".repeat(32) });
  assert.equal(state.dismissSession(canonical(sid)), true);
  assert.equal(state.sessions.has(canonical(sid)), false);
  assert.deepEqual(removed.map(value => value.behavior), ["no-decision"]);
});

test("entry trust cannot grant after its card is externally removed and replaced during confirmation", async t => {
  const h = dashboardTrustHarness(t);
  h.update("UserPromptSubmit");
  const current = h.state.sessions.get(canonical(sid));
  const entry = { agentId: "codebuddy", sessionId: canonical(sid), sessionAutomationIdentity: current.sessionAutomationIdentity,
    interaction: classifyPermissionInteraction({ agentId: "codebuddy", eventKind: "codebuddy-native", toolName: "Bash" }) };
  const pending = [entry], resolved = [], store = createSessionAutomationStore();
  let release;
  const coordinator = createSessionAutomationCoordinator({ store, getSession: id => h.state.sessions.get(id),
    listPending: () => pending, canAutoResolvePendingPermission: value => pending.includes(value),
    beginConfirmation: value => pending.includes(value), endConfirmation() {}, restoreBubble() {},
    resolvePermissionEntry: value => resolved.push(value),
    showWarning: () => new Promise(resolve => { release = resolve; }) });
  const granting = coordinator.requestEntryTrust(entry);
  pending.splice(0, 1, { ...entry });
  release({ confirmed: true });
  assert.equal((await granting).status, "unavailable");
  assert.equal(store.list().length, 0);
  assert.equal(resolved.length, 0);
});

test("CodeBuddy identity requires the same observed client, transcript and process owner", () => {
  const base = { agentId: "codebuddy", channel: "permission", rawSessionId: sid, profileId: "local",
    hookSource: "codebuddy-http", codebuddyClient: "CodeBuddyIDE", transcriptPath: transcript(sid), session: session(sid) };
  assert.equal(assessSessionAutomationIdentity(base).eligible, true);
  for (const extra of [{ rawSessionId: otherSid }, { transcriptPath: transcript(otherSid) }, { codebuddyClient: "CLI" },
    { session: null }, { session: { ...session(sid), agentPid: process.pid + 1 } },
    { host: "remote" }, { wslDistro: "Ubuntu" }, { profileId: "ssh:remote" }, { headless: true }, { hookSource: "unknown" }]) {
    assert.equal(assessSessionAutomationIdentity({ ...base, ...extra }).eligible, false, JSON.stringify(extra));
  }
});

test("native questions and plans stay manual even after ordinary CodeBuddy tools are trusted", () => {
  for (const toolName of ["AskUserQuestion", "ExitPlanMode"]) {
    const interaction = classifyPermissionInteraction({ agentId: "codebuddy", eventKind: "codebuddy-native", toolName });
    assert.deepEqual(interaction.automationEligibility, { autoTools: false, unattended: false });
  }
});

test("two-step trust authorizes only one exact CodeBuddy session and rechecks process liveness", async t => {
  const sessions = new Map([[canonical(sid), session(sid)], [canonical(otherSid), session(otherSid)]]);
  let alive = true, warnings = 0, releaseWarning;
  const warning = new Promise(resolve => { releaseWarning = resolve; });
  const h = await createPermissionIngressHarness({ ctxOverrides: { sessions, isProcessAlive: () => alive } });
  t.after(() => h.close());
  const store = createSessionAutomationStore();
  const coordinator = createSessionAutomationCoordinator({ store, getSession: id => sessions.get(id),
    listPending: () => h.permission.pendingPermissions, getGlobalMode: () => "off",
    canAutoResolvePendingPermission: h.permission.canAutoResolvePendingPermission,
    resolvePermissionEntry: h.permission.resolvePermissionEntry, beginConfirmation: () => true,
    endConfirmation() {}, restoreBubble() {}, showWarning: () => { warnings++; return warning; } });
  const request = raw => postPermission(h.port, { session_id: raw, client: "CodeBuddyIDE",
    transcript_path: transcript(raw), tool_name: "Bash", tool_input: { command: "npm test" } },
  { "X-Clawd-Agent-Id": "codebuddy" }, "/permission/clawd-on-desk");
  const pending = request(sid);
  await waitUntil(() => h.shown.length === 1, "CodeBuddy ordinary approval should show");
  const entry = h.shown[0];
  assert.equal(entry.agentId, "codebuddy");
  assert.equal(coordinator.canOfferSessionTrust(entry), true);
  const granting = coordinator.requestEntryTrust(entry);
  assert.equal(warnings, 1);
  assert.equal(store.list().length, 0, "the first trust click alone cannot authorize tools");
  releaseWarning({ confirmed: true });
  assert.equal((await granting).status, "applied");
  assert.equal(JSON.parse((await pending.response).body).hookSpecificOutput.decision.behavior, "allow");
  const sibling = request(otherSid);
  await waitUntil(() => h.permission.pendingPermissions.length === 1, "sibling should remain pending");
  assert.equal(coordinator.getEffectiveMode(h.permission.pendingPermissions[0]), "off");
  h.permission.resolvePermissionEntry(h.permission.pendingPermissions[0], "no-decision"); await sibling.response;
  const next = request(sid);
  await waitUntil(() => h.permission.pendingPermissions.length === 1, "next exact approval should wait");
  const nextEntry = h.permission.pendingPermissions[0];
  alive = false;
  assert.equal(coordinator.resolveIfAllowed(nextEntry), false, "a dead process cannot consume its old grant");
  alive = true;
  assert.equal(coordinator.resolveIfAllowed(nextEntry), true);
  assert.equal(JSON.parse((await next.response).body).hookSpecificOutput.decision.behavior, "allow");
  coordinator.onSessionLifecycleEnd({ agentId: "codebuddy", sessionId: canonical(sid), reason: "test-exit" });
  assert.equal(store.list().length, 0);
});

test("warning confirmation cannot trust an approval after the IDE process changes", async t => {
  const sessions = new Map([[canonical(sid), session(sid)]]);
  const h = await createPermissionIngressHarness({ ctxOverrides: { sessions } }); t.after(() => h.close());
  let release;
  const warning = new Promise(resolve => { release = resolve; });
  const store = createSessionAutomationStore();
  const coordinator = createSessionAutomationCoordinator({ store, getSession: id => sessions.get(id),
    listPending: () => h.permission.pendingPermissions, getGlobalMode: () => "off",
    canAutoResolvePendingPermission: h.permission.canAutoResolvePendingPermission,
    resolvePermissionEntry: h.permission.resolvePermissionEntry, beginConfirmation: () => true,
    endConfirmation() {}, restoreBubble() {}, showWarning: () => warning });
  const pending = postPermission(h.port, { agent_id: "codebuddy", hook_source: "codebuddy-hook", session_id: sid,
    client: "CodeBuddyIDE", transcript_path: transcript(sid), tool_name: "Bash", tool_input: { command: "npm test" } }, {}, "/permission/clawd-on-desk");
  await waitUntil(() => h.shown.length === 1, "approval should show");
  const entry = h.shown[0]; const granting = coordinator.requestEntryTrust(entry);
  sessions.set(canonical(sid), { ...session(sid), agentPid: process.pid + 1 });
  release({ confirmed: true });
  assert.equal((await granting).status, "unavailable");
  assert.equal(store.list().length, 0);
  h.permission.resolvePermissionEntry(entry, "no-decision"); await pending.response;
});

test("state lifecycle invalidates trust on restart, process replacement and exit while keeping an IDE row", () => {
  loader.init(path.join(__dirname, "../src"));
  let processAlive = true;
  const ended = [];
  const ctx = { theme: loader.loadTheme("clawd"), t: createTranslator(() => "en"), lang: "en", pendingPermissions: [],
    playSound() {}, sendToRenderer() {}, sendToHitWin() {}, syncHitWin() {}, buildContextMenu() {}, buildTrayMenu() {},
    onSessionAutomationLifecycleEnd: event => ended.push(event),
    processKill(pid) { if (pid === process.pid || ([process.pid + 1, process.pid + 2].includes(pid) && processAlive)) return;
      const error = new Error("ESRCH"); error.code = "ESRCH"; throw error; } };
  const state = initState(ctx);
  try {
    const metadata = { ...session(sid), rawSessionId: sid, agentPid: process.pid + 1,
      sessionAutomationIdentity: { ...identity(sid), agentPid: process.pid + 1 } };
    state.updateSession(canonical(sid), "working", "PreToolUse", metadata);
    state.updateSession(canonical(sid), "idle", "SessionStart", metadata);
    assert.equal(ended.at(-1).reason, "codebuddy-identity-changed");
    state.updateSession(canonical(sid), "working", "PreToolUse", { ...metadata, agentPid: process.pid + 2,
      sessionAutomationIdentity: { ...identity(sid), agentPid: process.pid + 2 } });
    assert.equal(ended.at(-1).reason, "codebuddy-identity-changed");
    state.updateSession(canonical(sid), "working", "PreToolUse", metadata);
    processAlive = false; state.cleanStaleSessions();
    assert.equal(ended.at(-1).reason, "codebuddy-process-exit");
    assert.equal(state.sessions.get(canonical(sid)).sessionAutomationIdentity.eligible, false);
    assert.ok(state.sessions.has(canonical(sid)), "the live IDE source still owns the session row");
  } finally { state.cleanup(); }
});

// Under global unattended, losing a session's "off" means its next tool runs
// without asking. Windows prompts really do arrive without a PID after a cache
// miss, and CodeBuddy may repeat SessionStart inside one conversation.
for (const [name, client, event, patch, omitted] of [
  ["a repeated CLI SessionStart", "CLI", "SessionStart", {}, []],
  ["an IDE SessionStart for a new turn", "CodeBuddyIDE", "SessionStart", { codebuddy_generation_id: "b".repeat(32) }, []],
  ["a prompt without process fields", "CodeBuddyIDE", "UserPromptSubmit", {}, ["agent_pid", "source_pid", "pid_chain"]],
  ["a tool event with an empty source PID", "CLI", "PreToolUse", { source_pid: null }, ["agent_pid", "pid_chain"]],
]) {
  test(`${name} withdraws auto-tools but keeps an explicit off`, async t => {
    const trusted = await liveStateTrustHarness(t, { client, mode: "auto-tools" });
    await trusted.send(event, patch, omitted);
    assert.equal(trusted.store.list().length, 0, "the wider grant does not outlive the verified identity");

    const h = await liveStateTrustHarness(t, { client, mode: "off" });
    await h.send(event, patch, omitted);
    assert.equal(h.store.list()[0]?.mode, "off");
    const request = h.request();
    await waitUntil(() => request.settled || h.h.permission.pendingPermissions.length === 1,
      "the next Write should reach its card");
    assert.equal(request.settled, false, "global unattended must not answer for a session set to off");
    h.h.permission.resolvePermissionEntry(h.h.permission.pendingPermissions[0], "no-decision");
    await request.response;
  });
}

test("an explicit off outlives its process while the row stays, and ends with the session", async t => {
  const carrier = await ownedCarrier(t);
  const h = await liveStateTrustHarness(t);
  await h.send("SessionStart", { agent_pid: carrier.pid });
  assert.equal(h.store.list()[0]?.mode, "off");
  const exited = once(carrier, "exit"); carrier.kill(); await exited;
  h.state.cleanStaleSessions();
  assert.ok(h.lifecycle.some(event => event.reason === "codebuddy-process-exit"));
  assert.equal(h.state.sessions.has(canonical(sid)), true, "the IDE source is still alive");
  assert.equal(h.store.list()[0]?.mode, "off");
  await h.send("SessionEnd");
  assert.equal(h.state.sessions.has(canonical(sid)), false);
  assert.equal(h.store.list().length, 0);
});

test("the ordinary approval route judges the tool inside CodeBuddy's deferred wrapper", async t => {
  const h = await liveStateTrustHarness(t, { mode: "auto-tools" });
  const send = tool_input => postPermission(h.h.port, { session_id: sid, client: "CodeBuddyIDE",
    transcript_path: transcript(sid), tool_name: "DeferExecuteTool", tool_input },
  { "X-Clawd-Agent-Id": "codebuddy" }, "/permission/clawd-on-desk");
  for (const toolName of ["ExitPlanMode", "AskUserQuestion"]) {
    assert.ok((await send({ toolName, params: {} }).response).error, toolName + " stays in CodeBuddy");
    assert.equal(h.h.permission.pendingPermissions.length, 0);
  }
  const ordinary = await send({ toolName: "mcp__docs__search", params: { query: "x" } }).response;
  assert.equal(JSON.parse(ordinary.body).hookSpecificOutput.decision.behavior, "allow");
  for (const input of [{ toolName: "DeferExecuteTool", params: { toolName: "ExitPlanMode", params: {} } },
    { toolName: "ExitPlanMode" }, { params: {} }, {}]) {
    const request = send(input);
    await waitUntil(() => request.settled || h.h.permission.pendingPermissions.length === 1, "an unreadable wrapper waits");
    assert.equal(request.settled, false, JSON.stringify(input));
    h.h.permission.resolvePermissionEntry(h.h.permission.pendingPermissions[0], "no-decision");
    await request.response;
  }
});
