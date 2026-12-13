"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { displayedCompanionId, projectCompanionState } = require("../../src/companion-pet-state");
const initState = require("../../src/state");
const themeLoader = require("../../src/theme-loader");

function catalog() {
  return {
    enabled: true, pets: [{ id: "snow", visible: true }, { id: "cloud", visible: true }],
    assignments: { codex: "snow", "kimi-cli": "snow", "claude-code": "cloud" },
  };
}

function childActivity(phase) {
  return { childId: "codex:00000000-0000-4000-8000-000000000002", turnId: "child-turn",
    occurredAt: Date.now(), phase, terminal: phase === "stop" };
}

test("visible companions take only tool presentation, hiding or disabling returns ownership to the main pet", () => {
  const config = catalog();
  assert.equal(displayedCompanionId(config, "git"), null);
  assert.equal(displayedCompanionId(config, "codex"), "snow");
  config.pets[0].visible = false;
  assert.equal(displayedCompanionId(config, "codex"), null);
  config.enabled = false;
  assert.equal(displayedCompanionId(config, "claude-code"), null);
  config.enabled = true;
  config.pets = [];
  assert.equal(displayedCompanionId(config, "codex"), null);
});

test("completion expires once; active work or a live wait overrides it immediately", () => {
  const config = catalog();
  const sessions = new Map([
    ["other", { state: "juggling", agentId: "claude-code" }],
    ["1", { state: "idle", agentId: "codex", recentEvents: [{ event: "Stop", at: 1000 }] }],
  ]);
  const pendingPermissions = [];
  const read = now => projectCompanionState("snow", config, { sessions, pendingPermissions }, now);
  assert.deepEqual(read(1000), { state: "happy", expiresAt: 6000 });
  assert.deepEqual(read(5999), { state: "happy", expiresAt: 6000 });
  assert.deepEqual(read(6000), { state: "idle", expiresAt: null });
  sessions.set("2", { state: "working", agentId: "kimi-cli" });
  sessions.set("3", { state: "executing", agentId: "codex" });
  assert.deepEqual(read(1500), { state: "executing", expiresAt: null });
  sessions.set("4", { state: "juggling", agentId: "codex" });
  assert.equal(read(1600).state, "juggling");
  pendingPermissions.push({ agentId: "kimi-cli", sessionId: "orphan", res: {} });
  assert.deepEqual(read(2100), { state: "notification", expiresAt: null });
  pendingPermissions[0].res.writableEnded = true;
  assert.equal(read(2400).state, "juggling");
  config.pets[0].visible = false;
  assert.equal(read(2400).state, "idle");
});

test("natural sleep follows idle only, while DND suppresses every companion pose", () => {
  const config = catalog();
  for (const [session, expected, expiresAt] of [
    [{ state: "idle" }, "sleeping", null],
    [{ state: "working" }, "working", null],
    [{ state: "notification" }, "notification", null],
    [{ state: "idle", recentEvents: [{ event: "Stop", at: 1000 }] }, "happy", 6000],
  ]) {
    const sessions = new Map([["s", { agentId: "codex", ...session }]]);
    const read = (quiet, mainSleeping, now = 2000) =>
      projectCompanionState("snow", config, { sessions, quiet, mainSleeping }, now);
    assert.deepEqual(read(false, true), { state: expected, expiresAt });
    assert.deepEqual(read(true, false), { state: "sleeping", expiresAt: null });
    assert.deepEqual(read(true, true), { state: "sleeping", expiresAt: null });
    if (expiresAt) assert.deepEqual(read(false, true, expiresAt), { state: "sleeping", expiresAt: null });
  }
});

test("only blocking permission entries can override work directly, including during natural sleep", () => {
  const config = catalog();
  config.assignments["kiro-desktop"] = "cloud";
  const sessions = new Map([["s", { agentId: "claude-code", state: "working" }]]);
  const read = (entry, quiet = false) => projectCompanionState("cloud", config, {
    sessions, mainSleeping: true, quiet, pendingPermissions: [{ agentId: "claude-code", ...entry }],
  }).state;
  for (const entry of [
    { isClaudeTurnAskNotify: true }, { agentId: "kiro-desktop", isKiroDesktopNotify: true },
    { headless: true }, { res: { destroyed: true } }, { res: { writableEnded: true } },
  ]) assert.equal(read(entry), "working", JSON.stringify(entry));
  assert.equal(read({ res: {} }), "notification");
  assert.equal(read({ res: {} }, true), "sleeping");
});

test("native terminal waits override work and completion, respecting the tool's notification preference", () => {
  const sessions = new Map([["a", {
    agentId: "codex", state: "idle", recentEvents: [{ event: "Notification", state: "notification", at: 2 }],
  }], ["b", { agentId: "codex", state: "working" }]]);
  const config = catalog();
  assert.equal(projectCompanionState("snow", config, { sessions }).state, "notification");
  assert.equal(projectCompanionState("snow", config, { sessions, isNotificationEnabled: () => false }).state, "working");
  sessions.get("a").recentEvents.push({ event: "UserPromptSubmit", state: "thinking", at: 3 });
  assert.equal(projectCompanionState("snow", config, { sessions }).state, "working");
});

function stateHarness(t, config, overrides = {}, minDisplay = {}) {
  themeLoader.init(path.resolve(__dirname, "../../src"));
  const theme = structuredClone(themeLoader.loadTheme("clawd"));
  theme.timings.minDisplay = minDisplay;
  const cues = [];
  const ctx = {
    theme, lang: "en", pendingPermissions: [],
    isAgentDisplayedOnMainPet: id => !displayedCompanionId(config, id),
    playSound: name => cues.push(name), flashTaskbar: () => cues.push("flash"),
    t: key => key, sendToRenderer() {}, sendToHitWin() {}, syncHitWin() {},
    buildContextMenu() {}, buildTrayMenu() {}, ...overrides,
  };
  const api = initState(ctx);
  t.after(() => api.cleanup());
  const read = (pet = "snow") => projectCompanionState(pet, config, {
    sessions: api.getCompanionPresentationSessions(), pendingPermissions: ctx.pendingPermissions,
    quiet: ctx.doNotDisturb, mainSleeping: api.isMainPetSleeping(),
  }).state;
  return { api, ctx, cues, read };
}

test("real state updates preserve the full Dashboard/HUD snapshot, approvals and accepted completion", t => {
  const config = catalog();
  const { api, ctx, cues, read } = stateHarness(t, config);
  api.updateSession("codex:s", "working", "UserPromptSubmit", { agentId: "codex" });
  assert.equal(api.resolveDisplayState(), "idle");
  assert.equal(api.getCurrentState(), "idle");
  assert.equal(api.sessions.get("codex:s").state, "working");
  assert.equal(api.buildSessionSnapshot().sessions.find(row => row.id === "codex:s").agentId, "codex");
  const request = { sessionId: "codex:s", agentId: "codex", isCodex: true, res: {} };
  ctx.pendingPermissions.push(request);
  api.updateSession("codex:s", "notification", "PermissionRequest", { agentId: "codex" });
  api.refreshPendingAttention();
  assert.equal(api.getCurrentState(), "idle");
  assert.equal(ctx.pendingPermissions[0], request);
  assert.equal(api.buildSessionSnapshot().sessions.find(row => row.id === "codex:s").pendingAttention, true);
  assert.equal(api.getCompanionPresentationSessions().get("codex:s").state, "notification");
  assert.equal(api.sessions.get("codex:s").state, "working");
  api.refreshPendingAttention();
  assert.deepEqual(cues, ["confirm"]);
  assert.equal(read(), "notification");
  ctx.pendingPermissions.pop();
  api.refreshPendingAttention();
  assert.equal(read(), "working");
  config.pets[0].visible = false;
  api.refreshPetPresentation({ ownershipChanged: true });
  assert.equal(api.getCurrentState(), "working");
  config.pets[0].visible = true;
  api.refreshPetPresentation({ ownershipChanged: true });
  assert.equal(api.getCurrentState(), "idle");
  api.updateSession("codex:s", "attention", "Stop", { agentId: "codex" });
  assert.equal(api.getCurrentState(), "idle");
  assert.equal(read(), "happy");
  assert.deepEqual(cues, ["confirm", "complete", "flash"]);
  assert.equal(api.buildSessionSnapshot().sessions.find(row => row.id === "codex:s").badge, "done");
});

test("assigned completions ring and flash once per turn without disturbing the main pet", t => {
  const { api, cues, read } = stateHarness(t, catalog());
  const opts = { agentId: "codex" };
  api.applyState("sleeping");
  api.updateSession("s", "working", "UserPromptSubmit", opts);
  assert.equal(read(), "working");
  api.updateSession("s", "attention", "Stop", opts);
  api.updateSession("s", "attention", "event_msg:task_complete", opts);
  assert.equal(read(), "happy");
  assert.equal(api.getCurrentState(), "sleeping");
  assert.deepEqual(cues, ["complete", "flash"]);
  api.updateSession("s", "thinking", "UserPromptSubmit", opts);
  api.updateSession("s", "attention", "Stop", opts);
  assert.deepEqual(cues, ["complete", "flash", "complete", "flash"]);
});

test("default Clawd natural sleep (dozing to collapsing) sleeps idle companions without sleeping active ones", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  let cursor = { x: 10, y: 10 };
  const { api, ctx, read } = stateHarness(t, catalog(), {
    mouseStillSince: Date.now(),
    getCursorScreenPoint: () => cursor,
  });
  assert.equal(api.isMainPetSleeping(), false);
  assert.equal(read(), "idle");

  api.setState("yawning");
  assert.equal(api.getCurrentState(), "yawning");
  assert.equal(api.isMainPetSleeping(), false);
  assert.equal(read(), "idle");

  t.mock.timers.tick(ctx.theme.timings.yawnDuration);
  assert.equal(api.getCurrentState(), "dozing");
  assert.equal(api.isMainPetSleeping(), true);
  assert.equal(read(), "sleeping");

  // Start wake poll (500ms delay), then cross deepSleepTimeout.
  // Default Clawd has no collapseDuration, so deep sleep rests at collapsing.
  t.mock.timers.tick(500);
  t.mock.timers.tick(ctx.theme.timings.deepSleepTimeout);
  assert.equal(api.getCurrentState(), "collapsing");
  t.mock.timers.tick(5000);
  assert.equal(api.getCurrentState(), "collapsing");
  assert.equal(api.isMainPetSleeping(), true);
  assert.equal(read(), "sleeping");

  api.updateSession("s", "working", "UserPromptSubmit", { agentId: "codex" });
  assert.equal(api.getCurrentState(), "collapsing");
  assert.equal(read(), "working");

  api.updateSession("s", "attention", "Stop", { agentId: "codex" });
  assert.equal(api.getCurrentState(), "collapsing");
  assert.equal(read(), "happy");

  t.mock.timers.tick(5000);
  assert.equal(api.getCurrentState(), "collapsing");
  assert.equal(read(), "sleeping");

  api.updateSession("s", "idle", "SessionEnd", { agentId: "codex" });
  assert.equal(api.getCurrentState(), "collapsing");
  assert.equal(read(), "sleeping");

  cursor = { x: 25, y: 25 };
  t.mock.timers.tick(200);
  assert.equal(api.getCurrentState(), "waking");
  assert.equal(api.isMainPetSleeping(), false);
  assert.equal(read(), "idle");

  t.mock.timers.tick(ctx.theme.timings.wakeDuration);
  assert.equal(api.getCurrentState(), "idle");
  assert.equal(api.isMainPetSleeping(), false);
  assert.equal(read(), "idle");
});

test("companion cues honor DND, disabled one-shots and request-specific mutes", t => {
  const { api, ctx, cues } = stateHarness(t, catalog());
  const opts = { agentId: "codex" };
  ctx.doNotDisturb = true;
  api.updateSession("a", "attention", "Stop", opts);
  api.updateSession("b", "notification", "PermissionRequest", opts);
  ctx.pendingPermissions.push({ ...opts, sessionId: "b", isCodex: true });
  api.refreshPendingAttention();
  ctx.doNotDisturb = false;
  api.refreshPendingAttention();
  api.updateSession("a", "attention", "Stop", opts);
  api.setState("attention", null, { visualAgent: "codex", muteStateSounds: true });
  api.setState("notification", null, { visualAgent: "codex", muteStateSounds: true });
  api.updateSession("c", "notification", "PermissionRequest", { ...opts, muteNotificationSound: true });
  ctx.isAgentNotificationHookEnabled = () => false;
  api.updateSession("d", "notification", "Notification", opts);
  ctx.isOneshotDisabled = () => true;
  api.updateSession("e", "attention", "Stop", opts);
  api.updateSession("f", "notification", "PermissionRequest", opts);
  assert.deepEqual(cues, []);
  ctx.isOneshotDisabled = () => false;
  api.updateSession("g", "notification", "PermissionRequest", opts);
  api.updateSession("h", "attention", "Stop", { ...opts, muteNotificationSound: true });
  assert.deepEqual(cues, ["confirm", "complete", "flash"]);
});

test("a confirmed Claude completion still signals its companion while Kimi holds the main pet", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const config = catalog();
  delete config.assignments["kimi-cli"];
  const { api, cues } = stateHarness(t, config);
  api.updateSession("k", "notification", "PermissionRequest", { agentId: "kimi-cli" });
  const opts = { agentId: "claude-code", backgroundTasksCount: 1, assistantLastOutput: "Done" };
  api.updateSession("c", "attention", "Stop", opts);
  api.updateSession("muted", "attention", "Stop", { ...opts, muteStateSounds: true });
  assert.deepEqual(cues, ["confirm"]);
  t.mock.timers.tick(2000);
  assert.equal(api.getCurrentState(), "notification");
  assert.deepEqual(cues, ["confirm", "complete", "flash"]);
});

test("a companion rings only for newly pending waits, excluding Copilot's already signalled hook", t => {
  const config = catalog();
  config.assignments["kiro-desktop"] = config.assignments["copilot-cli"] = "snow";
  const kiro = new Set(), copilot = new Set();
  const { api, ctx, cues, read } = stateHarness(t, config, {
    getKiroDesktopPendingSessionIds: () => kiro, getCopilotTerminalWaitSessionIds: () => copilot,
  });
  api.updateSession("k", "working", "PreToolUse", { agentId: "kiro-desktop" });
  api.updateSession("s", "thinking", "UserPromptSubmit", { agentId: "codex" });
  api.applyState("error");
  kiro.add("k");
  api.refreshPendingAttention();
  api.refreshPendingAttention();
  assert.equal(read(), "notification");
  assert.deepEqual(cues, ["confirm"]);
  kiro.clear();
  ctx.pendingPermissions.push({ agentId: "codex", sessionId: "s", isCodexNotify: true });
  api.refreshPendingAttention();
  api.refreshPendingAttention();
  assert.deepEqual(cues, ["confirm", "confirm"]);
  ctx.pendingPermissions.pop();
  api.refreshPendingAttention();
  api.updateSession("p", "notification", "Notification", { agentId: "copilot-cli" });
  copilot.add("p");
  api.refreshPendingAttention();
  assert.deepEqual(cues, ["confirm", "confirm", "confirm"]);
  assert.equal(api.getCurrentState(), "error");
});

test("pending Codex approvals and native questions ring once each across hook and refresh", t => {
  const { api, ctx, cues } = stateHarness(t, catalog());
  const opts = { agentId: "codex" };
  api.updateSession("s", "working", "UserPromptSubmit", opts);
  for (const [event, flag, muted] of [
    ["PermissionRequest", "isCodex", false], ["CodexUserInputRequest", "isCodexUserInputNotify", false],
    ["PermissionRequest", "isCodex", true],
  ]) {
    ctx.pendingPermissions.push({ ...opts, sessionId: "s", [flag]: true });
    api.updateSession("s", "notification", event, { ...opts, muteNotificationSound: muted });
    api.refreshPendingAttention();
    api.refreshPendingAttention();
    ctx.pendingPermissions.pop();
    api.refreshPendingAttention();
    assert.deepEqual(cues.splice(0), muted ? [] : ["confirm"], event);
  }
});

test("a live Codex approval can precede session metadata without creating a Dashboard row", t => {
  const { api, ctx, cues, read } = stateHarness(t, catalog());
  const request = { agentId: "codex", sessionId: "new", isCodex: true, res: {} };
  ctx.pendingPermissions.push(request);
  api.updateSession("new", "notification", "PermissionRequest", { agentId: "codex" });
  api.refreshPendingAttention();
  assert.equal(api.sessions.size, 0);
  assert.equal(read(), "notification");
  assert.deepEqual(cues, ["confirm"]);
  request.res.destroyed = true;
  api.refreshPendingAttention();
  assert.equal(read(), "idle");
  assert.equal(api.buildSessionSnapshot().sessions.length, 0);
});

test("a newer Codex session on the same process cannot mask a live approval", t => {
  const { api, ctx, read } = stateHarness(t, catalog());
  for (const [id, updatedAt] of [["old", 1], ["new", 2]]) {
    api.sessions.set(id, { agentId: "codex", state: "working", agentPid: 100, updatedAt });
  }
  ctx.pendingPermissions.push({ agentId: "codex", sessionId: "old", isCodex: true, res: {} });
  assert.equal(read(), "notification");
  ctx.pendingPermissions.pop();
  assert.equal(read(), "working");
});

test("hiding a companion transfers pending visuals without replaying the cue or doubling main-pet sounds", t => {
  const config = catalog();
  const { api, ctx, cues } = stateHarness(t, config);
  const opts = { agentId: "codex" };
  api.updateSession("s", "working", "UserPromptSubmit", opts);
  ctx.pendingPermissions.push({ ...opts, sessionId: "s", isCodex: true });
  api.refreshPendingAttention();
  config.pets[0].visible = false;
  api.refreshPetPresentation({ ownershipChanged: true });
  api.refreshPendingAttention();
  assert.equal(api.getCurrentState(), "notification");
  assert.deepEqual(cues, ["confirm"]);
  ctx.pendingPermissions.pop();
  api.refreshPendingAttention();
  ctx.pendingPermissions.push({ ...opts, sessionId: "s", isCodex: true });
  api.updateSession("s", "notification", "PermissionRequest", opts);
  api.refreshPendingAttention();
  ctx.pendingPermissions.pop();
  api.refreshPendingAttention();
  api.updateSession("s", "attention", "Stop", opts);
  api.updateSession("s", "attention", "event_msg:task_complete", opts);
  assert.deepEqual(cues, ["confirm", "confirm", "complete", "flash"]);
});

test("assigned Codex completion waits for the last child and never replays a duplicate Stop", t => {
  const { api, cues, read } = stateHarness(t, catalog());
  const opts = { agentId: "codex" };
  api.updateSession("s", "thinking", "UserPromptSubmit", opts);
  assert.equal(api.updateCodexSubagentActivity("s", childActivity("start")), true);
  api.updateSession("s", "attention", "Stop", opts);
  api.updateSession("s", "attention", "event_msg:task_complete", opts);
  assert.equal(read(), "juggling");
  assert.deepEqual(cues, []);
  assert.equal(api.updateCodexSubagentActivity("s", childActivity("stop")), true);
  api.updateSession("s", "attention", "Stop", opts);
  assert.equal(api.getCurrentState(), "idle");
  assert.deepEqual(cues, ["complete", "flash"]);
});

test("a delayed companion completion cannot replay a muted event or ring during DND", t => {
  const { api, ctx, cues } = stateHarness(t, catalog());
  const opts = { agentId: "codex" };
  for (const mode of ["muted", "dnd-at-stop", "dnd-at-release"]) {
    api.updateSession("s", "thinking", "UserPromptSubmit", opts);
    api.updateCodexSubagentActivity("s", childActivity("start"));
    ctx.doNotDisturb = mode === "dnd-at-stop";
    api.updateSession("s", "attention", "Stop", { ...opts, muteStateSounds: mode === "muted" });
    ctx.doNotDisturb = mode === "dnd-at-release";
    api.updateCodexSubagentActivity("s", childActivity("stop"));
    ctx.doNotDisturb = false;
    assert.deepEqual(cues, [], mode);
  }
});

test("active Codex ephemeral filtering is read-only and preserves projected children, questions and completion", t => {
  const { api, ctx, read } = stateHarness(t, catalog(), { sessionHudHideActiveCodexEphemeral: true });
  const opts = { agentId: "codex", hookSource: "codex-official", codexClientEphemeral: true, codexOriginator: "Codex Desktop" };
  for (const [state, event] of [["thinking", "UserPromptSubmit"], ["working", "PreToolUse"]]) {
    api.updateSession("s", state, event, opts);
    const canonical = api.sessions.get("s");
    const before = structuredClone(canonical);
    assert.equal(read(), "idle");
    assert.equal(api.getCompanionPresentationSessions().has("s"), false);
    assert.equal(api.sessions.get("s"), canonical);
    assert.deepEqual(canonical, before);
    assert.equal(api.buildSessionSnapshot().sessions.find(row => row.id === "s").hudHiddenByPreference, true);
    ctx.sessionHudHideActiveCodexEphemeral = false;
    assert.equal(read(), state);
    ctx.sessionHudHideActiveCodexEphemeral = true;
  }
  for (const flag of ["isCodex", "isCodexUserInputNotify"]) {
    const pending = { agentId: "codex", sessionId: "s", [flag]: true };
    ctx.pendingPermissions.push(pending);
    assert.equal(api.getCompanionPresentationSessions().get("s").state, "notification");
    assert.equal(read(), "notification");
    assert.equal(ctx.pendingPermissions.pop(), pending);
  }
  api.updateCodexSubagentActivity("s", childActivity("start"));
  assert.equal(read(), "juggling");
  api.updateCodexSubagentActivity("s", childActivity("stop"));
  assert.equal(read(), "idle");
  assert.equal(api.sessions.get("s").state, "working");
  api.updateSession("s", "attention", "Stop", opts);
  assert.equal(read(), "happy");
});

test("an assigned Kimi approval never pins the main animation and stays actionable without a session", t => {
  const config = catalog();
  const { api, cues } = stateHarness(t, config);
  api.updateSession("kimi:orphan", "notification", "PermissionRequest", { agentId: "kimi-cli" });
  assert.deepEqual(cues, ["confirm"]);
  assert.equal(api.getCurrentState(), "idle");
  assert.equal(api.resolveDisplayState(), "idle");
  assert.equal(api.sessions.has("kimi:orphan"), false);
  assert.equal(projectCompanionState("snow", config, { sessions: api.getCompanionPresentationSessions() }).state, "notification");
  config.enabled = false;
  api.refreshPetPresentation({ ownershipChanged: true });
  assert.equal(api.resolveDisplayState(), "notification");
});

test("a queued completion rechecks its owner before it can animate the main pet", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const config = catalog();
  config.enabled = false;
  const poses = [];
  const { api, cues } = stateHarness(t, config, {
    sendToRenderer(channel, state) { if (channel === "state-change") poses.push(state); },
  }, { working: 1500 });
  api.updateSession("codex:s", "working", "UserPromptSubmit", { agentId: "codex" });
  api.updateSession("codex:s", "attention", "Stop", { agentId: "codex" });
  assert.equal(api.getCurrentState(), "working");
  assert.deepEqual(cues, []);
  config.enabled = true;
  api.refreshPetPresentation({ ownershipChanged: true });
  t.mock.timers.tick(2000);
  assert.equal(api.getCurrentState(), "idle");
  assert.ok(!poses.includes("attention"));
  assert.deepEqual(cues, ["complete", "flash"]);
  assert.equal(projectCompanionState("snow", config, { sessions: api.getCompanionPresentationSessions() }).state, "happy");
});

test("settling an assigned approval preserves another tool's active main-pet one-shot", t => {
  const config = catalog();
  const { api } = stateHarness(t, config);
  api.updateSession("kimi:s", "notification", "PermissionRequest", { agentId: "kimi-cli" });
  api.applyState("attention");
  api.updateSession("kimi:s", "working", "PostToolUse", { agentId: "kimi-cli" });
  assert.equal(api.getCurrentState(), "attention");
  api.clearPermissionNotification("kimi:s", { permissionSource: { agentId: "kimi-cli" } });
  assert.equal(api.getCurrentState(), "attention");
});

test("uses native turn-end signals, while child stops and compaction stay out of completion", () => {
  const config = catalog();
  for (const [agentId, event, visual, expected] of [
    ["copilot-cli", "agentStop", "attention", "happy"],
    ["kiro-cli", "stop", "attention", "happy"],
    ["gemini-cli", "AfterAgent", "idle", "happy"],
    ["claude-code", "SubagentStop", "working", "idle"],
    ["claude-code", "PostCompact", "attention", "idle"],
    ["custom-tool", null, "attention", "happy"],
  ]) {
    config.assignments[agentId] = "snow";
    const sessions = new Map([["s", { agentId, state: "idle", recentEvents: [{ event, state: visual, at: 100 }] }]]);
    assert.equal(projectCompanionState("snow", config, { sessions }, 101).state, expected, String(event));
  }
});
