"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const path = require("node:path");
const os = require("node:os");
const Module = require("node:module");
const originalLoad = Module._load;
Module._load = function(name) {
  if (name === "electron") return { BrowserWindow: { fromWebContents: sender => sender.__window },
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
