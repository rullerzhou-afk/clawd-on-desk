"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const themeLoader = require("../src/theme-loader");
const initState = require("../src/state");
const { isSessionInProgress, buildSessionSnapshotEntry } = require("../src/state-session-snapshot");
const createSettingsEffectRouter = require("../src/settings-effect-router");
themeLoader.init(path.join(__dirname, "..", "src"));
const sid = "codex:aaaaaaaa-1111-4111-8111-111111111111";
const temporary = (extra = {}) => ({ agentId: "codex", codexClientEphemeral: true,
  codexOriginator: "Codex Desktop", profileId: "local", state: "thinking",
  updatedAt: Date.now(), recentEvents: [{ event: "UserPromptSubmit", at: Date.now() }], ...extra });

function harness(t, extra = {}) {
  const theme = structuredClone(themeLoader.loadTheme("clawd"));
  theme.minDisplay = {};
  const ctx = { theme, lang: "en", pendingPermissions: [], sessionHudHideActiveCodexEphemeral: true,
    processKill() { const e = new Error("ESRCH"); e.code = "ESRCH"; throw e; },
    playSound() {}, sendToRenderer() {}, sendToHitWin() {}, syncHitWin() {},
    t: key => key, buildContextMenu() {}, buildTrayMenu() {}, ...extra };
  const api = initState(ctx);
  t.after(() => api.cleanup());
  return { api, ctx };
}

test("strict hidden activity stops driving both pet phase and its SVG without retiring canonical work", t => {
  const { api, ctx } = harness(t);
  const row = temporary(); api.sessions.set(sid, row);
  assert.equal(api.resolveDisplayState(), "idle");
  assert.equal(isSessionInProgress(api.sessions.get(sid)), true, "OS keep-awake still reads canonical work");
  const projected = api.getPetPresentationSessions();
  assert.equal(projected.size, 0); assert.equal(api.sessions.get(sid), row);
  ctx.sessionHudHideActiveCodexEphemeral = false;
  assert.equal(api.getPetPresentationSessions(), api.sessions);
  assert.equal(api.resolveDisplayState(), "thinking");
  const visibleThinkingSvg = api.getSvgOverride("thinking");
  ctx.sessionHudHideActiveCodexEphemeral = true;
  assert.notEqual(api.getSvgOverride("idle"), visibleThinkingSvg);
  api.sessions.set("workbuddy:real", { state: "working", agentId: "workbuddy", updatedAt: Date.now() });
  assert.equal(api.resolveDisplayState(), "working");
});

test("pending decisions, completion acknowledgement, errors and known child overlays veto strict hiding", t => {
  const { api, ctx } = harness(t);
  const protectedRows = [
    { requiresCompletionAck: true }, { transcriptPath: "C:/sessions/rollout.jsonl" },
    { subagentTracker: { confirmedIds: new Set(["real-child"]) } },
    { state: "juggling", subagentTracker: { confirmedIds: new Set(["a", "b"]) } },
    ...["PermissionRequest", "CodexUserInputRequest", "Elicitation", "Notification", "StopFailure", "PostToolUseFailure", "ApiError", "Interrupt"].map(event => ({ recentEvents: [{ event }] })),
  ];
  for (const extra of protectedRows) {
    const row = temporary(extra), source = new Map([[sid, row]]);
    assert.equal(api.getPetPresentationSessions(source), source, JSON.stringify(extra));
    assert.equal(buildSessionSnapshotEntry(sid, row, {}, { sessionHudHideActiveCodexEphemeral: true }).hudHiddenByPreference, false);
  }
  const source = new Map([[sid, temporary()]]);
  ctx.pendingPermissions.push({ sessionId: sid });
  assert.equal(api.getPetPresentationSessions(source), source);
  ctx.pendingPermissions.length = 0;
  assert.equal(api.getPetPresentationSessions(source).size, 0);
});

test("hidden temporary workers cannot inflate the real worker's animation tier", t => {
  const { api, ctx } = harness(t);
  api.sessions.set("workbuddy:real", { state: "working", agentId: "workbuddy", updatedAt: Date.now() });
  const oneWorkerSvg = api.getSvgOverride("working");
  api.sessions.set(sid, temporary({ state: "working" }));
  api.sessions.set("codex:bbbbbbbb-1111-4111-8111-111111111111", temporary({ state: "working" }));
  assert.equal(api.getSvgOverride("working"), oneWorkerSvg);
  ctx.sessionHudHideActiveCodexEphemeral = false;
  assert.notEqual(api.getSvgOverride("working"), oneWorkerSvg);
  assert.equal(api.sessions.size, 3);
});

test("strict rendering accepts prior verified child/pending projections without mutating either map", t => {
  const { api } = harness(t);
  const canonical = temporary(); api.sessions.set(sid, canonical);
  const childOverlay = { ...canonical, state: "juggling", subagentTracker: { confirmedIds: new Set(["child"]) } };
  const projected = new Map([[sid, childOverlay], ["hidden", temporary()]]);
  const filtered = api.getPetPresentationSessions(projected);
  assert.equal(filtered.get(sid), childOverlay); assert.equal(filtered.size, 1);
  assert.equal(projected.size, 2); assert.equal(api.sessions.get(sid), canonical);
});

test("hidden temporary progress cannot wake an existing sleep sequence", t => {
  const { api } = harness(t);
  for (const asleep of ["sleeping", "dozing", "yawning"]) {
    api.applyState(asleep);
    api.updateSession(sid, "thinking", "UserPromptSubmit", { ...temporary(), hookSource: "codex-official" });
    assert.equal(api.sessions.get(sid).state, "thinking");
    assert.equal(api.getCurrentState(), asleep);
  }
});

test("hidden temporary progress cannot disturb mini idle or sleep", t => {
  const { api } = harness(t, { miniMode: true });
  for (const asleep of ["mini-sleep", "mini-idle", "mini-peek-hold"]) {
    api.applyState(asleep);
    api.updateSession(sid, "thinking", "UserPromptSubmit", { ...temporary(), hookSource: "codex-official" });
    assert.equal(api.sessions.get(sid).state, "thinking");
    assert.equal(api.getCurrentState(), asleep);
  }
});

test("switching strict rendering on settles a hidden mini-working visual", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { api } = harness(t, { miniMode: true });
  api.sessions.set(sid, temporary());
  api.applyState("mini-working");
  api.refreshPetPresentation();
  t.mock.timers.tick(10000);
  assert.equal(api.getCurrentState(), "mini-idle");
  assert.equal(api.sessions.get(sid).state, "thinking");
});

test("preference refresh settles a false thinking visual and turning off restores real temporary activity", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { api, ctx } = harness(t);
  api.sessions.set(sid, temporary());
  api.applyState("thinking", api.getSvgOverride("thinking"));
  api.refreshPetPresentation();
  assert.equal(api.resolveDisplayState(), "idle");
  t.mock.timers.tick(10000);
  assert.equal(api.getCurrentState(), "idle");
  ctx.sessionHudHideActiveCodexEphemeral = false;
  api.refreshPetPresentation();
  assert.equal(api.resolveDisplayState(), "thinking");
  t.mock.timers.tick(10000);
  assert.equal(api.getCurrentState(), "thinking");
  assert.equal(api.sessions.size, 1);
});

test("completed-row preference alone never removes activity from pet rendering", t => {
  const { api } = harness(t, { sessionHudHideActiveCodexEphemeral: false, sessionHudHideCompletedCodexEphemeral: true });
  api.sessions.set(sid, temporary());
  assert.equal(api.resolveDisplayState(), "thinking");
  assert.equal(api.getPetPresentationSessions(), api.sessions);
});

test("active-only settings effect refreshes pet after mirror update, without lifecycle or power effects", () => {
  let receive; const calls = [];
  const router = createSettingsEffectRouter({ settingsController: { getSnapshot: () => ({}), subscribeKey: () => () => {}, subscribe(fn) { receive = fn; return () => {}; } },
    updateMirrors: () => calls.push("mirror"), emitSessionSnapshot: () => calls.push("snapshot"),
    refreshPetPresentation: () => calls.push("pet"), cleanStaleSessions: () => calls.push("cleanup"),
    reconcilePowerSaveBlocker: () => calls.push("power") });
  router.start();
  receive({ changes: { sessionHudHideActiveCodexEphemeral: true }, snapshot: {} });
  assert.deepEqual(calls, ["mirror", "snapshot", "pet"]);
  calls.length = 0;
  receive({ changes: { sessionHudHideCompletedCodexEphemeral: true }, snapshot: {} });
  assert.deepEqual(calls, ["mirror", "snapshot"]);
  router.dispose();
});

const submitOpts = {
  agentId: "codex", codexOriginator: "Codex Desktop", codexClientEphemeral: true,
  hookSource: "codex-official", profileId: "local",
};

function interruptedHarness(t, { extra = {}, manualTimers = false } = {}) {
  t.mock.timers.enable({ apis: manualTimers ? ["Date"] : ["Date", "setTimeout"], now: 1000000 });
  const expiryTimers = [];
  if (manualTimers) {
    t.mock.method(global, "setTimeout", (fn, ms) => {
      const timer = { fn, ms, unref() {} };
      expiryTimers.push(timer);
      return timer;
    });
  }
  const { api, ctx } = harness(t, { sessionHudHideCompletedCodexEphemeral: true, ...extra });
  function submit(id = sid) {
    api.updateSession(id, "thinking", "UserPromptSubmit", submitOpts);
  }
  function interrupt(id = sid) {
    api.updateSession(id, "idle", "Interrupt", submitOpts);
  }
  const snapshot = () => api.getLastSessionSnapshot();
  return { api, ctx, submit, interrupt, snapshot, expiryTimers };
}

test("a collapsed Codex submit stays off the HUD through Interrupt and SessionEnd", t => {
  const { api, submit, interrupt, snapshot } = interruptedHarness(t);
  submit();
  assert.equal(snapshot().hudTotalNonIdle, 0);
  t.mock.timers.tick(400);
  interrupt();
  assert.equal(snapshot().hudTotalNonIdle, 0);
  assert.equal(snapshot().sessions[0].lastEvent.rawEvent, "Interrupt");
  assert.equal(api.sessions.get(sid).state, "idle");
  assert.ok(api.getPetPresentationSessions(api.sessions).has(sid));
  t.mock.timers.tick(1500);
  api.emitSessionSnapshot();
  assert.equal(snapshot().hudTotalNonIdle, 0);
  api.updateSession(sid, "idle", "SessionEnd", submitOpts);
  assert.equal(snapshot().sessions.length, 0);
  t.mock.timers.tick(3000);
  assert.equal(snapshot().sessions.length, 0);
});

test("interrupted rows reappear at independent deadlines without another hook", t => {
  const second = "codex:bbbbbbbb-1111-4111-8111-111111111111";
  const { submit, interrupt, snapshot } = interruptedHarness(t);
  submit();
  interrupt();
  t.mock.timers.tick(500);
  submit(second);
  interrupt(second);
  t.mock.timers.tick(1699);
  assert.equal(snapshot().hudTotalNonIdle, 0);
  t.mock.timers.tick(1);
  assert.equal(snapshot().hudTotalNonIdle, 1);
  t.mock.timers.tick(500);
  assert.equal(snapshot().hudTotalNonIdle, 2);
});

test("pending approvals and preference changes immediately end the HUD grace", t => {
  const { api, ctx, submit, interrupt, snapshot } = interruptedHarness(t);
  submit();
  interrupt();
  assert.equal(snapshot().hudTotalNonIdle, 0);
  ctx.pendingPermissions.push({ sessionId: sid });
  api.emitSessionSnapshot();
  assert.equal(snapshot().hudTotalNonIdle, 1);
  ctx.pendingPermissions.length = 0;
  api.emitSessionSnapshot();
  assert.equal(snapshot().hudTotalNonIdle, 1);
  api.updateSession(sid, "idle", "SessionEnd", submitOpts);
  submit();
  interrupt();
  assert.equal(snapshot().hudTotalNonIdle, 0);
  ctx.sessionHudHideActiveCodexEphemeral = false;
  api.emitSessionSnapshot();
  assert.equal(snapshot().hudTotalNonIdle, 1);
});

test("only a previously collapsed, unnamed, local submit-only turn gets a grace period", t => {
  const { submit, snapshot } = interruptedHarness(t);
  submit();
  const previousHudSessions = snapshot().sessions;
  const options = { previousHudSessions, sessionHudHideActiveCodexEphemeral: true, sessionHudHideCompletedCodexEphemeral: true,
    claimInterruptGrace: () => true };
  const first = { event: "UserPromptSubmit", state: "thinking", at: Date.now() };
  const last = { event: "Interrupt", state: "idle", at: Date.now() };
  const row = temporary({ state: "idle", recentEvents: [first, last] });
  const hidden = (changes, prefs) => buildSessionSnapshotEntry(sid, { ...row, ...changes }, {}, { ...options, ...prefs }).hudHiddenByPreference;
  assert.equal(hidden(), true);
  for (const extra of [
    { sessionTitle: "named" }, { transcriptPath: "/foo" }, { codexClientEphemeral: false },
    { host: "remote" }, { profileId: "other" }, { codexSource: "cli" }, { agentId: "claude-code" },
    { requiresCompletionAck: true }, { recentEvents: [last] }, { subagentId: "child" },
    { recentEvents: [first, { event: "PreToolUse" }, last] },
    { recentEvents: [first, { ...last, event: "ApiError" }] },
  ]) assert.equal(hidden(extra), false, JSON.stringify(extra));
  for (const prefs of [
    { previousHudSessions: [] }, { sessionHudHideCompletedCodexEphemeral: false },
    { previousHudSessions: [{ ...previousHudSessions[0], hudHiddenByPreference: false }] },
    { getSessionPresentation: () => ({ pendingAttention: true }) },
    { getSessionPresentation: () => ({ activeSubagentCount: 1 }) },
  ]) assert.equal(hidden({}, prefs), false);
  // Direct callers have no timer owner, so they must not hold the row.
  assert.equal(hidden({}, { claimInterruptGrace: undefined }), false);
  assert.equal(hidden({}, { claimInterruptGrace: () => false }), false);
});

test("a system clock step back does not stretch the HUD grace", t => {
  // A real setTimeout counts elapsed time and ignores the wall clock, but
  // MockTimers.setTime() moves its timer clock too. Mock only Date here and
  // fire the expiry timer by hand once 2200 ms of real time have passed.
  const { api, submit, interrupt, snapshot, expiryTimers } = interruptedHarness(t, { manualTimers: true });
  submit();
  interrupt();
  const [expiry] = expiryTimers.filter(timer => timer.ms === 2200);
  assert.ok(expiry);
  t.mock.timers.tick(1000);
  t.mock.timers.setTime(Date.now() - 1000);
  t.mock.timers.tick(1199);
  api.emitSessionSnapshot();
  assert.equal(snapshot().hudTotalNonIdle, 0);
  t.mock.timers.tick(1);
  expiry.fn();
  assert.equal(snapshot().hudTotalNonIdle, 1);
});

test("an expired grace is broadcast to consumers without another hook", t => {
  const broadcasts = [];
  const { submit, interrupt } = interruptedHarness(t, {
    extra: { broadcastSessionSnapshot: snapshot => broadcasts.push(snapshot) },
  });
  submit();
  interrupt();
  broadcasts.length = 0;
  t.mock.timers.tick(2199);
  assert.equal(broadcasts.length, 0);
  t.mock.timers.tick(1);
  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].sessions.find(entry => entry.id === sid).hudHiddenByPreference, false);
});

test("an Interrupt more than 30 seconds after its submit is shown at once", t => {
  const { submit, interrupt, snapshot } = interruptedHarness(t);
  submit();
  t.mock.timers.tick(30001);
  interrupt();
  assert.equal(snapshot().hudTotalNonIdle, 1);
});

test("a SessionStart before the submit keeps the interrupted row visible", t => {
  const { api, submit, interrupt, snapshot } = interruptedHarness(t);
  api.updateSession(sid, "idle", "SessionStart", submitOpts);
  submit();
  interrupt();
  assert.deepEqual(api.sessions.get(sid).recentEvents.map(event => event.event),
    ["SessionStart", "UserPromptSubmit", "Interrupt"]);
  assert.equal(snapshot().hudTotalNonIdle, 1);
});

test("cleanup clears a pending grace timer", t => {
  const broadcasts = [];
  const { api, submit, interrupt } = interruptedHarness(t, {
    extra: { broadcastSessionSnapshot: snapshot => broadcasts.push(snapshot) },
  });
  submit();
  interrupt();
  api.cleanup();
  broadcasts.length = 0;
  assert.doesNotThrow(() => t.mock.timers.tick(3000));
  assert.equal(broadcasts.length, 0);
});
