"use strict";

const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const { test } = require("node:test");
class NativeTestWindow extends EventEmitter {
  constructor() {
    super(); this.destroyed = false; this.visible = false;
    this.webContents = new EventEmitter();
    this.webContents.send = () => {};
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
Module._load = function (name) {
  if (name === "electron") return { BrowserWindow: NativeTestWindow,
    globalShortcut: { register: () => true, unregister() {}, isRegistered: () => false } };
  return originalLoad.apply(this, arguments);
};
const { createPermissionIngressHarness, postPermission, waitUntil } = require("./helpers/permission-ingress-harness");
const { resolveSessionIdentity } = require("../src/session-key");
const { ROUTE, PROTOCOL } = require("../hooks/codebuddy-native-wire");
const { assessSessionAutomationIdentity } = require("../src/session-automation-identity");
const createPermissionPresentationRefresh = require("../src/permission-presentation-refresh");
const { createAttentionTracker } = require("../src/session-status-summary");
const initState = require("../src/state");
const themeLoader = require("../src/theme-loader");
const { createTranslator } = require("../src/i18n");
Module._load = originalLoad;
const sid = "019f9c87-23a9-7d03-a7ac-c11e3270c3b8";
const turn = "a".repeat(32);
const sessionId = resolveSessionIdentity(sid, "local").sessionId;
function payload(extra = {}) {
  return { agent_id: "codebuddy", hook_source: "codebuddy-native", interaction_protocol: PROTOCOL,
    version: "2.189.0", codebuddy_client: "CLI", session_id: sid, generation_id: turn,
    transcript_path: "/test/" + sid + ".jsonl", tool_use_id: "call1", tool_name: "AskUserQuestion",
    tool_input: { questions: [{ header: "Pick", question: "Which?", options: [{ label: "中文", description: "Exact label" }] }] }, ...extra };
}
async function harness(t, extra = {}, realState = false) {
  const sessions = new Map([[sessionId, { agentId: "codebuddy", rawSessionId: sid, profileId: "local",
    codebuddyClient: "CLI", codebuddyGenerationId: turn, transcriptPath: "/test/" + sid + ".jsonl" }]]);
  let state, stateCtx;
  if (realState) {
    themeLoader.init(require("node:path").join(__dirname, "../src"));
    stateCtx = { theme: themeLoader.loadTheme("clawd"), t: createTranslator(() => "en"),
      lang: "en", pendingPermissions: [], playSound() {}, sendToRenderer() {}, sendToHitWin() {},
      syncHitWin() {}, buildContextMenu() {}, buildTrayMenu() {},
      broadcastSessionSnapshot: extra.broadcastSessionSnapshot,
      ...(extra.onSessionAutomationLifecycleEnd ? {onSessionAutomationLifecycleEnd:extra.onSessionAutomationLifecycleEnd} : {}) };
    state = initState(stateCtx);
    state.updateSession(sessionId, "thinking", "UserPromptSubmit", sessions.get(sessionId));
  }
  const h = await createPermissionIngressHarness({ ctxOverrides: {
    sessions: state ? state.sessions : sessions,
    ...(state ? { updateSession: state.updateSession, theme: stateCtx.theme, STATE_SVGS: state.STATE_SVGS,
      onPermissionsChanged: createPermissionPresentationRefresh({ getStateRuntime: () => state }) } : {}),
    focusTerminalForSession() {}, ...extra } });
  if (stateCtx) {
    stateCtx.pendingPermissions = h.permission.pendingPermissions;
    stateCtx.resolvePermissionEntry = h.permission.resolvePermissionEntry;
  }
  t.after(async () => { await h.close(); state?.cleanup(); }); return h;
}
function decide(h, entry, action) {
  entry.bubble = { isDestroyed: () => false };
  h.permission.handleDecide({ sender: { __window: entry.bubble } }, action);
}

test("native question keeps its card until CodeBuddy acknowledges exact answers", async t => {
  const h = await harness(t);
  const pending = postPermission(h.port, payload(), {}, ROUTE);
  await waitUntil(() => h.shown.length === 1, "native question should show");
  const entry = h.shown[0];
  assert.equal(entry.interaction.capabilities.answerQuestions, true);
  assert.equal(entry.interaction.automationEligibility.unattended, false);
  decide(h, entry, { type: "elicitation-submit", answers: { 0: "中文" } });
  const response = await pending.response;
  assert.equal(response.status, 200);
  const value = JSON.parse(response.body);
  assert.deepEqual(value.decision, { behavior: "allow", answers: { "Which?": ["中文"] } });
  assert.equal(h.permission.pendingPermissions.length, 1);
  assert.equal(entry.questionAwaitingDelivery, true);
  const authorization = await postPermission(h.port, { ...payload(), interaction_check: true,
    confirmation_token: value.confirmation_token }, {}, ROUTE).response;
  assert.deepEqual(JSON.parse(authorization.body), { authorized: true });
  const session = h.ctx.sessions.get(sessionId);
  session.codebuddyGenerationId = "b".repeat(32);
  assert.equal((await postPermission(h.port, { ...payload(), interaction_check: true,
    confirmation_token: value.confirmation_token }, {}, ROUTE).response).status, 204);
  session.codebuddyGenerationId = turn;
  await postPermission(h.port, { ...payload(), interaction_result: "accepted", confirmation_token: "b".repeat(64) }, {}, ROUTE).response;
  assert.equal(h.permission.pendingPermissions.length, 1, "a different token cannot resolve this card");
  await postPermission(h.port, { ...payload(), transcript_path: "/another/" + sid + ".jsonl",
    interaction_result: "accepted", confirmation_token: value.confirmation_token }, {}, ROUTE).response;
  assert.equal(h.permission.pendingPermissions.length, 1, "a different transcript cannot acknowledge this card");
  await postPermission(h.port, { ...payload(), interaction_result: "accepted", confirmation_token: value.confirmation_token }, {}, ROUTE).response;
  assert.equal(h.permission.pendingPermissions.length, 0);
});

test("native question close and malformed answers preserve the original native question", async t => {
  const h = await harness(t);
  for (const action of ["deny", "deny-and-focus", { type: "elicitation-submit", answers: {} }]) {
    const pending = postPermission(h.port, payload(), {}, ROUTE);
    await waitUntil(() => h.permission.pendingPermissions.length === 1, "native question should show");
    decide(h, h.permission.pendingPermissions[0], action);
    assert.equal((await pending.response).status, 204);
    assert.equal(h.permission.pendingPermissions.length, 0);
  }
});

test("plan feedback ends the input reminder on submission and unknown delivery disables repeat submission", async t => {
  const tracker = createAttentionTracker();
  const h = await harness(t, { broadcastSessionSnapshot: snapshot => tracker.update(snapshot) }, true);
  const data = payload({ tool_name: "ExitPlanMode", tool_input: { allowedPrompts: [] }, plan_preview: "## Plan\nVerify the change." });
  const pending = postPermission(h.port, data, {}, ROUTE);
  await waitUntil(() => h.shown.length === 1, "native plan should show");
  const entry = h.shown[0];
  assert.match(entry.detailText, /Verify the change/);
  assert.equal(tracker.current(), "attention");
  decide(h, entry, { type: "plan-feedback", feedback: "Add a rollback step" });
  const value = JSON.parse((await pending.response).body);
  assert.deepEqual(value.decision, { behavior: "deny", message: "Add a rollback step" });
  assert.equal(entry.questionAwaitingDelivery, true);
  assert.equal(tracker.current(), null, "waiting on a receipt no longer needs user input");
  await postPermission(h.port, { ...data, interaction_result: "unknown", confirmation_token: value.confirmation_token }, {}, ROUTE).response;
  assert.equal(entry.questionDeliveryUnconfirmed, true);
  assert.equal(tracker.current(), null, "a read-only card must not rearm the input reminder");
  assert.equal(entry.interaction.capabilities.planFeedback, false);
  assert.equal(entry.interaction.capabilities.allowDeny, false);
  assert.equal(h.permission.pendingPermissions.length, 1);
});

for (const toolName of ["AskUserQuestion", "ExitPlanMode", "Bash"]) {
  test("native " + toolName + " receipt deadline survives permission auto-close changes", async t => {
    let policy = { enabled: true, autoCloseMs: 1000 };
    const h = await harness(t, { getBubblePolicy: () => policy });
    const client = toolName === "Bash" ? "CodeBuddyIDE" : "CLI";
    h.ctx.sessions.get(sessionId).codebuddyClient = client;
    const data = payload({ codebuddy_client: client, tool_name: toolName,
      ...(toolName === "AskUserQuestion" ? {} : { tool_input: toolName === "Bash" ? { command: "npm test" } : { allowedPrompts: [] } }) });
    const pending = postPermission(h.port, data, {}, ROUTE);
    await waitUntil(() => h.shown.length === 1, "native request should show before submission");
    const entry = h.shown[0];
    t.mock.timers.enable({ apis: ["setTimeout"] });
    h.permission.refreshPermissionAutoCloseForPolicy();
    decide(h, entry, toolName === "AskUserQuestion" ? { type: "elicitation-submit", answers: { 0: ["中文"] } } : "allow");
    const selected = JSON.parse((await pending.response).body);
    const deadline = entry.nativeReceiptTimer;
    assert.ok(deadline);
    assert.equal(entry.autoCloseTimer, null, "submission retires any earlier generic tool timer");
    for (const autoCloseMs of [20, 0, 600000]) {
      policy = { enabled: true, autoCloseMs };
      h.permission.refreshPermissionAutoCloseForPolicy();
      assert.equal(entry.nativeReceiptTimer, deadline, "the settings effect cannot cancel or extend native delivery");
      assert.equal(entry.autoCloseTimer, null, "a submitted native tool is not a generic auto-close request");
    }
    t.mock.timers.tick(11999);
    assert.equal(h.permission.pendingPermissions.length, 1);
    assert.equal(entry.questionAwaitingDelivery, true);
    t.mock.timers.tick(1);
    assert.equal(entry.nativeReceiptTimer, null);
    assert.equal(entry.questionAwaitingDelivery, false);
    assert.equal(entry.questionDeliveryUnconfirmed, true);
    assert.deepEqual(entry.interaction.capabilities, { answerQuestions: false, allowDeny: false, planFeedback: false, nativeFallback: true });
    const check = await postPermission(h.port, { ...data, interaction_check: true,
      confirmation_token: selected.confirmation_token }, {}, ROUTE).response;
    assert.equal(check.status, 204, "expired delivery is not native commit authority");
    h.permission.refreshPermissionAutoCloseForPolicy();
    t.mock.timers.tick(12000);
    assert.equal(h.permission.pendingPermissions.length, 1, "unconfirmed native tools remain read-only until handoff/lifecycle cleanup");
    assert.equal(entry.autoCloseTimer, null);
  });
}

for (const finish of ["accepted", "resolved-elsewhere", "unknown", "session-end", "handoff", "remove", "cleanup", "dnd", "disabled"]) {
  test("native receipt deadline is cleared on " + finish, async t => {
    const h = await harness(t, {}, true), data = payload();
    const pending = postPermission(h.port, data, {}, ROUTE);
    await waitUntil(() => h.shown.length === 1, "native card should show");
    const entry = h.shown[0];
    t.mock.timers.enable({ apis: ["setTimeout"] });
    decide(h, entry, { type: "elicitation-submit", answers: { 0: ["中文"] } });
    const selected = JSON.parse((await pending.response).body);
    assert.ok(entry.nativeReceiptTimer);
    if (["accepted", "resolved-elsewhere", "unknown"].includes(finish)) {
      await postPermission(h.port, { ...data, interaction_result: finish,
        confirmation_token: selected.confirmation_token }, {}, ROUTE).response;
    } else if (finish === "session-end") {
      await postPermission(h.port, { agent_id: "codebuddy", session_id: sid, state: "sleeping", event: "SessionEnd",
        hook_source: "codebuddy-hook", codebuddy_client: "CLI", codebuddy_generation_id: turn }, {}, "/state").response;
    } else if (finish === "handoff") h.permission.dismissPermissionForTerminal(entry);
    else if (finish === "remove") h.permission.removePendingPermission(entry);
    else if (finish === "dnd") h.permission.dismissPermissionsForDnd();
    else if (finish === "disabled") h.permission.dismissPermissionsByAgent("codebuddy");
    else h.permission.cleanup();
    assert.equal(entry.nativeReceiptTimer, null);
    const beforeTick = entry.questionDeliveryUnconfirmed === true;
    t.mock.timers.tick(12000);
    assert.equal(entry.questionDeliveryUnconfirmed === true, beforeTick, "a retired deadline cannot publish a late unconfirmed result");
    assert.equal(h.permission.pendingPermissions.length, finish === "unknown" ? 1 : 0);
    const check = await postPermission(h.port, { ...data, interaction_check: true,
      confirmation_token: selected.confirmation_token }, {}, ROUTE).response;
    assert.equal(check.status, 204);
  });
}

test("only explicit native plan feedback carries user text for CLI and IDE", async t => {
  for (const client of ["CLI", "CodeBuddyIDE"]) {
    for (const action of ["allow", "deny", "diagnostic-deny", "feedback", "handoff"]) {
      const h = await harness(t);
      h.ctx.sessions.get(sessionId).codebuddyClient = client;
      const data = payload({ codebuddy_client: client, tool_name: "ExitPlanMode", tool_input: { allowedPrompts: [] },
        ...(client === "CodeBuddyIDE" ? { approval_label: "Yes, and bypass permissions" } : {}) });
      const pending = postPermission(h.port, data, {}, ROUTE);
      await waitUntil(() => h.shown.length === 1, "native plan should show");
      const entry = h.shown[0];
      if (action === "diagnostic-deny") h.permission.resolvePermissionEntry(entry, "deny", "Bubble window closed by user");
      else if (action === "handoff") h.permission.dismissPermissionForTerminal(entry);
      else decide(h, entry, action === "feedback" ? { type: "plan-feedback", feedback: "Add a rollback step" } : action);
      const response = await pending.response;
      if (action === "handoff") assert.equal(response.status, 204);
      else assert.deepEqual(JSON.parse(response.body).decision, action === "feedback"
        ? { behavior: "deny", message: "Add a rollback step" } : { behavior: action === "allow" ? "allow" : "deny" });
    }
  }
});

test("the native plan window closed handler cancels without native denial or fabricated feedback", async t => {
  for (const client of ["CLI", "CodeBuddyIDE"]) {
    const h = await harness(t, { win: { isDestroyed: () => false } }, true);
    h.ctx.sessions.get(sessionId).codebuddyClient = client;
    const pending = postPermission(h.port, payload({ codebuddy_client: client, tool_name: "ExitPlanMode", tool_input: { allowedPrompts: [] },
      ...(client === "CodeBuddyIDE" ? { approval_label: "Yes, and bypass permissions" } : {}) }), {}, ROUTE);
    await waitUntil(() => h.shown.length === 1, "native plan should show");
    const entry = h.shown[0];
    h.permission.showPermissionBubble(entry);
    assert.ok(entry.bubble instanceof NativeTestWindow);
    entry.bubble.destroy();
    const response = await pending.response;
    assert.equal(response.status, 204);
    assert.equal(response.body, "");
    assert.equal(entry.nativeDecision, undefined);
    assert.equal(entry.questionAwaitingDelivery, undefined);
    assert.equal(h.permission.pendingPermissions.length, 0);
  }
});

test("DND, opt-out, unknown protocol, remote identity and stale turn remain native", async t => {
  const h = await harness(t);
  for (const extra of [{ version: "2.190.0" }, { host: "remote" }, { generation_id: "b".repeat(32) },
    { codebuddy_client: "unknown" }, { transcript_path: "/other.jsonl" }, { tool_name: "UnreviewedTool" }]) {
    assert.equal((await postPermission(h.port, payload(extra), {}, ROUTE).response).status, 204);
  }
  const dnd = await harness(t, { doNotDisturb: true });
  assert.equal((await postPermission(dnd.port, payload(), {}, ROUTE).response).status, 204);
  assert.equal(h.shown.length, 0);
});

test("ordinary HTTP CodeBuddy question still uses the existing native fallback", async t => {
  const h = await harness(t);
  const response = await postPermission(h.port, { ...payload(), hook_source: "codebuddy-hook" }, {}, "/permission/clawd-on-desk").response;
  assert.ok(response.error);
  assert.equal(h.shown.length, 0);
});

test("a native answer completed in CodeBuddy is cleaned without sending a second decision", async t => {
  const h = await harness(t);
  const data = payload({ tool_name: "ExitPlanMode", tool_input: { allowedPrompts: [] } });
  const pending = postPermission(h.port, data, {}, ROUTE);
  await waitUntil(() => h.shown.length === 1, "native plan should show");
  const response = await postPermission(h.port, { agent_id: "codebuddy", session_id: sid,
    state: "working", event: "PostToolUse", tool_name: "ExitPlanMode", tool_use_id: "call1",
    hook_source: "codebuddy-hook", codebuddy_client: "CLI", codebuddy_generation_id: turn }, {}, "/state").response;
  assert.equal(response.status, 200);
  assert.equal((await pending.response).status, 204, "lifecycle cleanup must never encode allow or deny");
  assert.equal(h.permission.pendingPermissions.length, 0);
});

test("submitted native decisions survive exact tool results and Stop until their receipt", async t => {
  for (const event of ["PostToolUse", "PostToolUseFailure", "Stop"]) {
    const h = await harness(t, {}, true);
    const data = payload({ tool_name: "ExitPlanMode", tool_input: { allowedPrompts: [] } });
    const pending = postPermission(h.port, data, {}, ROUTE);
    await waitUntil(() => h.shown.length === 1, "native plan should show");
    decide(h, h.shown[0], { type: "plan-feedback", feedback: "Add a rollback step" });
    const token = JSON.parse((await pending.response).body).confirmation_token;
    await postPermission(h.port, { agent_id: "codebuddy", session_id: sid,
      state: event === "Stop" ? "attention" : "working", event,
      tool_name: "ExitPlanMode", tool_use_id: "call1", hook_source: "codebuddy-hook",
      codebuddy_client: "CLI", codebuddy_generation_id: turn }, {}, "/state").response;
    assert.equal(h.permission.pendingPermissions.length, 1, event + " must preserve the delivery receipt");
    const authorization = await postPermission(h.port, { ...data, interaction_check: true,
      confirmation_token: token }, {}, ROUTE).response;
    assert.equal(authorization.status, 200, "plan feedback must still be authorized after " + event);
    await postPermission(h.port, { ...data, interaction_result: "accepted",
      confirmation_token: token }, {}, ROUTE).response;
    assert.equal(h.permission.pendingPermissions.length, 0);
  }
});

test("late terminal events from another turn cannot dismiss or invalidate a new native card", async t => {
  const h = await harness(t, {}, true);
  const currentTurn = "c".repeat(32);
  for (const generation of ["b".repeat(32), currentTurn]) {
    await postPermission(h.port, { agent_id: "codebuddy", session_id: sid, state: "thinking",
      event: "UserPromptSubmit", hook_source: "codebuddy-hook", codebuddy_client: "CLI",
      codebuddy_generation_id: generation }, {}, "/state").response;
  }
  const data = payload({ generation_id: currentTurn });
  const pending = postPermission(h.port, data, {}, ROUTE);
  await waitUntil(() => h.shown.length === 1, "native question should show");
  for (const event of ["Stop", "PostToolUse", "PostToolUseFailure"]) {
    const response = await postPermission(h.port, { agent_id: "codebuddy", session_id: sid, state: "attention", event,
      tool_name: "AskUserQuestion", tool_use_id: "call1", hook_source: "codebuddy-hook",
      codebuddy_client: "CLI", codebuddy_generation_id: "b".repeat(32) }, {}, "/state").response;
    assert.ok([200, 204].includes(response.status), "the lifecycle event must reach the state owner");
    assert.equal(h.permission.pendingPermissions.length, 1, "a different turn must not clear the current card");
    assert.equal(h.ctx.sessions.get(sessionId).codebuddyGenerationId, currentTurn);
  }
  decide(h, h.shown[0], { type: "elicitation-submit", answers: { 0: ["中文"] } });
  const value = JSON.parse((await pending.response).body);
  assert.equal((await postPermission(h.port, { ...data, interaction_check: true,
    confirmation_token: value.confirmation_token }, {}, ROUTE).response).status, 200);
});

test("a repeated same-turn IDE SessionStart preserves the pending card and its selected receipt", async t => {
  const h = await harness(t, {}, true);
  const metadata = { agent_id: "codebuddy", session_id: sid, hook_source: "codebuddy-hook",
    codebuddy_client: "CodeBuddyIDE", codebuddy_generation_id: turn,
    transcript_path: "/test/" + sid + ".jsonl", agent_pid: process.pid };
  await postPermission(h.port, { ...metadata, state: "thinking", event: "UserPromptSubmit" }, {}, "/state").response;
  const data = payload({ codebuddy_client: "CodeBuddyIDE", version: "2.185.0", agent_pid: process.pid });
  const pending = postPermission(h.port, data, {}, ROUTE);
  await waitUntil(() => h.shown.length === 1, "the exact native question should show");
  await postPermission(h.port, { ...metadata, state: "idle", event: "SessionStart" }, {}, "/state").response;
  assert.equal(h.permission.pendingPermissions.length, 1, "a duplicate Start is not a new session boundary");
  decide(h, h.shown[0], { type: "elicitation-submit", answers: { 0: ["中文"] } });
  const token = JSON.parse((await pending.response).body).confirmation_token;
  await postPermission(h.port, { ...metadata, state: "idle", event: "SessionStart" }, {}, "/state").response;
  assert.equal(h.permission.pendingPermissions.length, 1, "a late duplicate Start cannot cancel a selected choice");
  assert.equal((await postPermission(h.port, { ...data, interaction_check: true,
    confirmation_token: token }, {}, ROUTE).response).status, 200);
});

test("an IDE Start missing identity or changing its PID, transcript or generation still revokes the card", async t => {
  for(const patch of [{agent_pid:undefined},{transcript_path:undefined},{agent_pid:process.pid+100000},
    {transcript_path:"/another/"+sid+".jsonl"},{codebuddy_client:"CLI"},{codebuddy_generation_id:"b".repeat(32)},
    {event:"SessionEnd",state:"sleeping"}]){
    const h=await harness(t,{},true);
    const metadata={agent_id:"codebuddy",session_id:sid,hook_source:"codebuddy-hook",codebuddy_client:"CodeBuddyIDE",
      codebuddy_generation_id:turn,transcript_path:"/test/"+sid+".jsonl",agent_pid:process.pid};
    await postPermission(h.port,{...metadata,state:"thinking",event:"UserPromptSubmit"},{},"/state").response;
    const pending=postPermission(h.port,payload({codebuddy_client:"CodeBuddyIDE",version:"2.185.0",agent_pid:process.pid}),{},ROUTE);
    await waitUntil(()=>h.shown.length===1,"the exact question should show before a changed Start");
    await postPermission(h.port,{...metadata,state:"idle",event:"SessionStart",...patch},{},"/state").response;
    assert.equal(h.permission.pendingPermissions.length,0,JSON.stringify(patch)+" cannot be a verified duplicate");
    assert.equal((await pending.response).status,204);
  }
});

test("a retired IDE Start cannot revive its generation or dismiss the new turn's card",async t=>{
  const h=await harness(t,{},true),newTurn="b".repeat(32);
  const metadata={agent_id:"codebuddy",session_id:sid,hook_source:"codebuddy-hook",codebuddy_client:"CodeBuddyIDE",
    transcript_path:"/test/"+sid+".jsonl",agent_pid:process.pid};
  for(const generation of [turn,newTurn])await postPermission(h.port,{...metadata,state:"thinking",event:"UserPromptSubmit",codebuddy_generation_id:generation},{},"/state").response;
  const pending=postPermission(h.port,payload({generation_id:newTurn,codebuddy_client:"CodeBuddyIDE",version:"2.185.0",agent_pid:process.pid}),{},ROUTE);
  await waitUntil(()=>h.shown.length===1,"the new turn question should show");
  const before=h.ctx.sessions.get(sessionId);
  const response=await postPermission(h.port,{...metadata,state:"idle",event:"SessionStart",codebuddy_generation_id:turn},{},"/state").response;
  assert.equal(response.status,204);
  assert.equal(h.ctx.sessions.get(sessionId).codebuddyGenerationId,newTurn);
  assert.deepEqual(h.ctx.sessions.get(sessionId).codebuddyRetiredGenerationIds,before.codebuddyRetiredGenerationIds);
  assert.equal(h.permission.pendingPermissions.length,1);
  h.permission.resolvePermissionEntry(h.shown[0],"no-decision");await pending.response;
});

test("same-turn duplicate IDE Start retains existing trust but another Start boundary revokes it",async t=>{
  const ended=[];
  const h=await harness(t,{onSessionAutomationLifecycleEnd:event=>ended.push(event)},true);
  const data={agent_id:"codebuddy",session_id:sid,hook_source:"codebuddy-hook",codebuddy_client:"CodeBuddyIDE",
    codebuddy_generation_id:turn,transcript_path:"/test/"+sid+".jsonl",agent_pid:process.pid};
  await postPermission(h.port,{...data,state:"thinking",event:"UserPromptSubmit"},{},"/state").response;
  ended.length=0;
  await postPermission(h.port,{...data,state:"idle",event:"SessionStart"},{},"/state").response;
  assert.equal(ended.length,0,"duplicate Start cannot revoke the existing authorization");
  await postPermission(h.port,{...data,state:"idle",event:"SessionStart",codebuddy_generation_id:"b".repeat(32)},{},"/state").response;
  assert.ok(ended.some(event=>event.reason==="codebuddy-identity-changed"));
});

test("a completion from an unseen generation survives a missed prompt event", async t => {
  const h = await harness(t, {}, true);
  const newTurn = "b".repeat(32);
  const completed = await postPermission(h.port, { agent_id: "codebuddy", session_id: sid,
    state: "attention", event: "Stop", hook_source: "codebuddy-hook", codebuddy_client: "CLI",
    codebuddy_generation_id: newTurn }, {}, "/state").response;
  assert.equal(completed.status, 200, "a previously unseen turn is not proven stale");
  assert.equal(h.ctx.sessions.get(sessionId).codebuddyGenerationId, newTurn);
  const stale = await postPermission(h.port, { agent_id: "codebuddy", session_id: sid,
    state: "attention", event: "Stop", hook_source: "codebuddy-hook", codebuddy_client: "CLI",
    codebuddy_generation_id: turn }, {}, "/state").response;
  assert.equal(stale.status, 204, "the superseded generation is now proven stale");
  assert.equal(h.ctx.sessions.get(sessionId).codebuddyGenerationId, newTurn);
});

test("session lifecycle boundaries revoke a submitted native choice before another commit", async t => {
  for (const event of ["UserPromptSubmit", "SessionStart", "SessionEnd"]) {
    const h = await harness(t, {}, true);
    const pending = postPermission(h.port, payload(), {}, ROUTE);
    await waitUntil(() => h.shown.length === 1, "native question should show");
    decide(h, h.shown[0], { type: "elicitation-submit", answers: { 0: ["中文"] } });
    const token = JSON.parse((await pending.response).body).confirmation_token;
    await postPermission(h.port, { agent_id: "codebuddy", session_id: sid,
      state: event === "SessionEnd" ? "sleeping" : "thinking", event,
      hook_source: "codebuddy-hook", codebuddy_client: "CLI",
      codebuddy_generation_id: "b".repeat(32) }, {}, "/state").response;
    assert.equal(h.permission.pendingPermissions.length, 0, event + " must revoke the submitted choice");
    assert.equal((await postPermission(h.port, { ...payload(), interaction_check: true,
      confirmation_token: token }, {}, ROUTE).response).status, 204);
  }
});

test("ordered multiple answers preserve commas and custom choices", async t => {
  const h = await harness(t);
  const data = payload({ tool_input: { questions: [{ question: "Which checks?", header: "Checks", multiSelect: true,
    options: [{ label: "A, B", description: "One exact label" }, { label: "UI", description: "Second option" }] }] } });
  const pending = postPermission(h.port, data, {}, ROUTE);
  await waitUntil(() => h.shown.length === 1, "native question should show");
  decide(h, h.shown[0], { type: "elicitation-submit", answers: { 0: ["A, B", "UI", "native custom"] } });
  const value = JSON.parse((await pending.response).body);
  assert.deepEqual(value.decision.answers, { "Which checks?": ["A, B", "UI", "native custom"] });
  await postPermission(h.port, { ...data, interaction_result: "accepted", confirmation_token: value.confirmation_token }, {}, ROUTE).response;
});

test("native tool automation obeys the destructive reminder and the external review", async t => {
  const sessions = new Map([[sessionId, { agentId: "codebuddy", rawSessionId: sid, profileId: "local",
    agentPid: process.pid, codebuddyClient: "CodeBuddyIDE", codebuddyGenerationId: turn,
    transcriptPath: "/test/" + sid + ".jsonl", sessionAutomationIdentity: assessSessionAutomationIdentity({
      agentId: "codebuddy", channel: "state", rawSessionId: sid, hookSource: "codebuddy-hook",
      codebuddyClient: "CodeBuddyIDE", transcriptPath: "/test/" + sid + ".jsonl", agentPid: process.pid }) }]]);
  const h = await harness(t, { sessions, getEffectivePermissionAutomationMode: () => "auto-tools",
    isDestructiveReminderEnabled: () => true,
    getPermissionReviewConfig: () => ({ command: [process.execPath, "-e", "process.exit(1)"], timeoutMs: 3000 }) });
  const dangerous = payload({ codebuddy_client: "CodeBuddyIDE", tool_name: "Bash", tool_input: { command: "rm -rf /test/data" } });
  const pending = postPermission(h.port, dangerous, {}, ROUTE);
  await waitUntil(() => h.shown.length === 1, "reminder-held native approval should show");
  assert.equal(h.shown[0].permissionReminder.hold, true);
  assert.equal(h.permission.canAutoResolvePendingPermission(h.shown[0], { mode: "auto-tools" }), false);
  h.permission.resolvePermissionEntry(h.shown[0], "no-decision"); await pending.response;
  const ordinary = postPermission(h.port, { ...dangerous, tool_use_id: "call2", tool_input: { command: "npm test" } }, {}, ROUTE);
  await waitUntil(() => h.shown.length === 2, "external review should return to the human");
  assert.equal(h.shown[1].permissionReview.hold, true);
  assert.equal(h.permission.canAutoResolvePendingPermission(h.shown[1], { mode: "auto-tools" }), false);
  h.permission.resolvePermissionEntry(h.shown[1], "no-decision"); await ordinary.response;
});

test("an opt-out after selection revokes the native commit check", async t => {
  let enabled = true;
  const h = await harness(t, { isAgentEnabled: () => enabled });
  const pending = postPermission(h.port, payload(), {}, ROUTE);
  await waitUntil(() => h.shown.length === 1, "native question should show");
  decide(h, h.shown[0], { type: "elicitation-submit", answers: { 0: ["中文"] } });
  const token = JSON.parse((await pending.response).body).confirmation_token;
  enabled = false;
  assert.equal((await postPermission(h.port, { ...payload(), interaction_check: true,
    confirmation_token: token }, {}, ROUTE).response).status, 204);
  h.permission.dismissPermissionsForDnd();
  assert.equal(h.permission.pendingPermissions.length, 0);
});

test("a dead native process cannot commit a selected answer before the next cleanup tick", async t => {
  let alive = true;
  const h = await harness(t, { isProcessAlive: () => alive });
  h.ctx.sessions.get(sessionId).agentPid = process.pid;
  const pending = postPermission(h.port, payload(), {}, ROUTE);
  await waitUntil(() => h.shown.length === 1, "native question should show");
  decide(h, h.shown[0], { type: "elicitation-submit", answers: { 0: ["中文"] } });
  const token = JSON.parse((await pending.response).body).confirmation_token;
  alive = false;
  assert.equal((await postPermission(h.port, { ...payload(), interaction_check: true,
    confirmation_token: token }, {}, ROUTE).response).status, 204);
});

test("a selected answer cannot be committed for another live process that took over the session", async t => {
  const h = await harness(t, { isProcessAlive: () => true });
  const session = h.ctx.sessions.get(sessionId);
  session.agentPid = process.pid;
  const pending = postPermission(h.port, payload(), {}, ROUTE);
  await waitUntil(() => h.shown.length === 1, "native question should show");
  decide(h, h.shown[0], { type: "elicitation-submit", answers: { 0: ["中文"] } });
  const token = JSON.parse((await pending.response).body).confirmation_token;
  const check = async () => (await postPermission(h.port, { ...payload(), interaction_check: true,
    confirmation_token: token }, {}, ROUTE).response).status;
  session.agentPid = process.ppid;
  assert.equal(await check(), 204);
  session.agentPid = process.pid;
  assert.equal(await check(), 200);
});

test("the worker gate follows every switch that keeps interactions in CodeBuddy", async t => {
  const h = await harness(t);
  const gate = async () => (await postPermission(h.port, { interaction_gate: true, session_id: sid, generation_id: turn,
    codebuddy_client: "CLI", transcript_path: "/test/" + sid + ".jsonl" }, {}, ROUTE).response).status;
  assert.equal(await gate(), 200);
  assert.equal(h.permission.pendingPermissions.length, 0, "asking never creates a card");
  const session = h.ctx.sessions.get(sessionId);
  session.codebuddyGenerationId = "b".repeat(32);
  assert.equal(await gate(), 204, "the session moved to another turn");
  session.codebuddyGenerationId = turn;
  h.ctx.sessions.delete(sessionId);
  assert.equal(await gate(), 204, "the session row is gone");
  for (const closed of [{ doNotDisturb: true }, { isAgentEnabled: () => false }, { isAgentPermissionsEnabled: () => false },
    { hideBubbles: true, getBubblePolicy: () => ({ enabled: false, autoCloseMs: 0 }) }]) {
    const off = await harness(t, closed);
    assert.equal((await postPermission(off.port, { interaction_gate: true, session_id: sid, generation_id: turn,
      codebuddy_client: "CLI", transcript_path: "/test/" + sid + ".jsonl" }, {}, ROUTE).response).status, 204, Object.keys(closed)[0]);
  }
});

function trustedIdeSessions() {
  const transcriptPath = "/test/" + sid + ".jsonl";
  return new Map([[sessionId, { agentId: "codebuddy", rawSessionId: sid, profileId: "local", agentPid: process.pid,
    codebuddyClient: "CodeBuddyIDE", codebuddyGenerationId: turn, transcriptPath,
    sessionAutomationIdentity: assessSessionAutomationIdentity({ agentId: "codebuddy", channel: "state", rawSessionId: sid,
      hookSource: "codebuddy-hook", codebuddyClient: "CodeBuddyIDE", transcriptPath, agentPid: process.pid }) }]]);
}
const nativeWrite = () => payload({ codebuddy_client: "CodeBuddyIDE", tool_name: "Write",
  tool_input: { file_path: "a.txt", content: "a" } });

test("an automatic approval stays silent when delivered and shows a read-only card when not", async t => {
  for (const result of ["accepted", "unknown"]) {
    const h = await createPermissionIngressHarness({ render: true, ctxOverrides: { sessions: trustedIdeSessions(),
      focusTerminalForSession() {}, getEffectivePermissionAutomationMode: () => "auto-tools" } });
    t.after(() => h.close());
    const reply = await postPermission(h.port, nativeWrite(), {}, ROUTE).response;
    assert.equal(JSON.parse(reply.body).decision.behavior, "allow");
    const entry = h.permission.pendingPermissions[0];
    assert.equal(entry.bubble, null, "nothing to ask the user yet");
    await postPermission(h.port, { ...nativeWrite(), interaction_result: result,
      confirmation_token: JSON.parse(reply.body).confirmation_token }, {}, ROUTE).response;
    if (result === "accepted") { assert.equal(h.permission.pendingPermissions.length, 0); continue; }
    assert.ok(entry.bubble, "the user has to know CodeBuddy may still be waiting");
    assert.equal(entry.questionDeliveryUnconfirmed, true);
    assert.deepEqual({ ...entry.interaction.automationEligibility }, { autoTools: false, unattended: false });
    h.permission.resolvePermissionEntry(entry, "no-decision");
  }
});
