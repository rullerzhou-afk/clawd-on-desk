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

// ── PR #1434 follow-up: companion activity keeps the sleeping main pet asleep ──

const STALE_CONFIG = { sessionStaleMs: 600000, workingStaleMs: 600000, codexWorkingStaleMs: 600000 };
const DELEGATION_TTL_MS = 20 * 60 * 1000;
const HANDOFF_TRANSCRIPT = path.join(__dirname, "..", "fixtures", "synthetic-handoff.jsonl");
const nativeSubagent = subagentId => ({
  agentId: "claude-code", subagentId, subagentLifecycleSource: "native",
});

function deadUnlessAlive(alive) {
  return pid => {
    if (alive.has(pid)) return true;
    const error = new Error("ESRCH");
    error.code = "ESRCH";
    throw error;
  };
}

function timedHarness(t, config, overrides = {}, minDisplay = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const cursor = { x: 10, y: 10 };
  const harness = stateHarness(t, config, {
    mouseStillSince: Date.now(), getCursorScreenPoint: () => cursor, ...overrides,
  }, minDisplay);
  return { ...harness, cursor };
}

function sleepingHarness(t, config, overrides = {}) {
  const harness = timedHarness(t, config, overrides);
  const sleepTo = level => {
    harness.api.setState("yawning");
    t.mock.timers.tick(harness.ctx.theme.timings.yawnDuration);
    if (level === "dozing") return;
    if (level === "sleeping") { harness.api.applyState("sleeping"); return; }
    t.mock.timers.tick(500);
    t.mock.timers.tick(harness.ctx.theme.timings.deepSleepTimeout);
  };
  return { ...harness, sleepTo };
}

// `deeper` marks the entries that also run from dozing and sleeping.
const companionEntries = [
  {
    name: "a terminal event releases Codex compaction",
    run: ({ api }) => {
      api.updateSession("cx", "working", "UserPromptSubmit", { agentId: "codex" });
      api.updateSession("cx", "sweeping", "PreCompact", { agentId: "codex", turnId: "T1" });
      assert.equal(api.releaseCodexCompactionOnTerminal("cx", "Stop", { turnId: "T1", occurredAt: Date.now() }), true);
    },
  },
  {
    name: "the Codex compaction hold timer fires",
    run: ({ api, t }) => {
      api.updateSession("cx", "working", "UserPromptSubmit", { agentId: "codex" });
      api.updateSession("cx", "sweeping", "PreCompact", { agentId: "codex", turnId: "T1" });
      assert.equal(api.hasCodexCompactionHold("cx"), true);
      t.mock.timers.tick(10 * 60 * 1000);
      assert.equal(api.hasCodexCompactionHold("cx"), false);
    },
  },
  {
    name: "fresh progress restores a Codex row retired by process exit",
    overrides: ({ alive }) => ({ processKill: deadUnlessAlive(alive), getStaleConfig: () => STALE_CONFIG }),
    run: ({ api, t, alive }) => {
      const opts = { agentId: "codex", profileId: "local", hookSource: "codex-official",
        turnId: "T1", transcriptPath: HANDOFF_TRANSCRIPT, agentPid: 42, sourcePid: 42 };
      api.updateSession("cx", "thinking", "UserPromptSubmit", opts);
      alive.delete(42);
      api.cleanStaleSessions();
      assert.equal(api.sessions.has("cx"), false);
      assert.equal(api.acceptCodexLiveProcessProgress("cx", {
        turnId: "T1", transcriptPath: HANDOFF_TRANSCRIPT, activityState: "working", now: Date.now(),
      }), true);
    },
  },
  {
    name: "live progress revives an idle companion session",
    run: ({ api }) => {
      api.updateSession("cx", "working", "UserPromptSubmit", { agentId: "codex" });
      api.sessions.get("cx").state = "idle";
      assert.equal(api.touchSessionActivity("cx", { agentId: "codex", reviveIdle: true, now: Date.now() }), true);
      assert.equal(api.sessions.get("cx").state, "working");
    },
  },
  {
    name: "SubagentStop arrives without a parent row",
    deeper: true,
    run: ({ api }) => api.updateSession("ghost", "working", "SubagentStop", nativeSubagent("a")),
  },
  {
    name: "SubagentStop keeps a juggling hold",
    run: ({ api }) => {
      api.updateSession("c", "juggling", "SubagentStart", nativeSubagent("a"));
      api.updateSession("c", "juggling", "SubagentStart", nativeSubagent("b"));
      api.updateSession("c", "working", "SubagentStop", nativeSubagent("a"));
      assert.equal(api.sessions.get("c").state, "juggling");
    },
  },
  {
    name: "SubagentStop restores the parent's working state",
    run: ({ api }) => {
      api.updateSession("c", "working", "PreToolUse", { agentId: "claude-code" });
      api.updateSession("c", "juggling", "SubagentStart", nativeSubagent("a"));
      api.updateSession("c", "working", "SubagentStop", nativeSubagent("a"));
      assert.equal(api.sessions.get("c").state, "working");
    },
  },
  {
    name: "SessionEnd keeps a replyable Codex row with delegated children",
    run: ({ api, ctx }) => {
      api.updateSession("cx", "thinking", "UserPromptSubmit", { agentId: "codex" });
      assert.equal(api.updateCodexSubagentActivity("cx", childActivity("start")), true);
      ctx.hasReplyableCompletionMapping = () => true;
      api.updateSession("cx", "sleeping", "SessionEnd", { agentId: "codex", profileId: "local" });
      assert.equal(api.sessions.has("cx"), true);
      assert.equal(api.hasActiveCodexSubagents(), false);
    },
  },
  {
    name: "SessionEnd deletes the row",
    run: ({ api }) => {
      api.updateSession("cx", "working", "UserPromptSubmit", { agentId: "codex" });
      api.updateSession("cx", "idle", "SessionEnd", { agentId: "codex" });
    },
  },
  {
    name: "dismissSession hides the row",
    deeper: true,
    run: ({ api }) => {
      api.updateSession("cx", "working", "UserPromptSubmit", { agentId: "codex" });
      assert.equal(api.dismissSession("cx"), true);
    },
  },
  {
    name: "clearSessionsByAgent removes the tool",
    run: ({ api }) => {
      api.updateSession("cx", "working", "UserPromptSubmit", { agentId: "codex" });
      assert.equal(api.clearSessionsByAgent("codex"), 1);
    },
  },
  {
    name: "a Codex delegation starts",
    run: ({ api }) => {
      api.updateSession("cx", "thinking", "UserPromptSubmit", { agentId: "codex" });
      assert.equal(api.updateCodexSubagentActivity("cx", childActivity("start")), true);
    },
  },
  {
    name: "a Codex delegation stops",
    run: ({ api }) => {
      api.updateSession("cx", "thinking", "UserPromptSubmit", { agentId: "codex" });
      api.updateCodexSubagentActivity("cx", childActivity("start"));
      assert.equal(api.updateCodexSubagentActivity("cx", childActivity("stop")), true);
    },
  },
  {
    name: "clearCodexSubagentActivities resets the tool",
    run: ({ api }) => {
      api.updateSession("cx", "thinking", "UserPromptSubmit", { agentId: "codex" });
      api.updateCodexSubagentActivity("cx", childActivity("start"));
      assert.equal(api.clearCodexSubagentActivities(), true);
    },
  },
  {
    name: "a Qoder delegation starts",
    assignments: { qoder: "snow" },
    run: ({ api }) => {
      api.updateSession("q", "working", "UserPromptSubmit", { agentId: "qoder" });
      assert.equal(api.updateQoderSubagentActivity("q", { childId: "qoder:child", phase: "start", occurredAt: Date.now() }), true);
    },
  },
  {
    name: "a stale sweep deletes the only session, which belongs to a companion",
    overrides: () => ({ getStaleConfig: () => STALE_CONFIG }),
    run: ({ api }) => {
      api.sessions.set("cx", { agentId: "codex", state: "idle", updatedAt: 1, profileId: "local" });
      api.cleanStaleSessions();
      assert.equal(api.sessions.size, 0);
    },
  },
  {
    name: "a stale sweep deletes a companion session beside a live main-pet row",
    overrides: () => ({ getStaleConfig: () => STALE_CONFIG }),
    run: ({ api }) => {
      api.sessions.set("cx", { agentId: "codex", state: "idle", updatedAt: 1, profileId: "local" });
      api.sessions.set("live", { agentId: "qoder", state: "idle", updatedAt: Date.now() });
      api.cleanStaleSessions();
      assert.deepEqual([...api.sessions.keys()], ["live"]);
    },
  },
  {
    name: "a stale sweep expires only a companion's Codex delegation",
    // The parent row outlives the delegation, so only the delegation can expire.
    overrides: () => ({ getStaleConfig: () => ({ ...STALE_CONFIG, codexWorkingStaleMs: 2 * DELEGATION_TTL_MS }) }),
    run: ({ api, t }) => {
      api.updateSession("cx", "thinking", "UserPromptSubmit", { agentId: "codex" });
      api.updateCodexSubagentActivity("cx", childActivity("start"));
      t.mock.timers.tick(DELEGATION_TTL_MS + 1);
      api.cleanStaleSessions();
      assert.equal(api.hasActiveCodexSubagents(), false);
      assert.equal(api.sessions.get("cx").state, "thinking");
    },
  },
];

for (const level of ["collapsing", "dozing", "sleeping"]) {
  const entries = level === "collapsing" ? companionEntries
    : companionEntries.filter(entry => entry.deeper === true);
  for (const entry of entries) {
    test(`PR #1434 follow-up: ${entry.name} without waking the ${level} main pet`, t => {
      const config = catalog();
      Object.assign(config.assignments, entry.assignments || {});
      const alive = new Set([42]);
      const { api, ctx, sleepTo } = sleepingHarness(t, config,
        entry.overrides ? entry.overrides({ alive }) : {});
      sleepTo(level);
      assert.equal(api.isMainPetSleeping(), true);
      entry.run({ api, ctx, t, alive });
      assert.equal(api.getCurrentState(), level);
    });
  }
}

test("PR #1434 follow-up: a companion SubagentStop that evicts the main pet's only working row clears the stale picture", t => {
  const { api } = stateHarness(t, catalog());
  api.updateSession("m", "working", "UserPromptSubmit", { agentId: "gemini-cli" });
  assert.equal(api.getCurrentState(), "working");
  for (let i = 0; i < 19; i++) api.updateSession(`cx${i}`, "working", "UserPromptSubmit", { agentId: "codex" });
  assert.equal(api.sessions.size, 20);
  api.updateSession("ghost", "working", "SubagentStop", nativeSubagent("a"));
  assert.equal(api.sessions.has("m"), false);
  assert.equal(api.getCurrentState(), "idle");
});

test("PR #1434 follow-up: a sweeping picture is cleared once Codex belongs to a companion and its compaction is released", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const config = catalog();
  delete config.assignments.codex;
  const { api } = stateHarness(t, config);
  api.updateSession("cx", "working", "UserPromptSubmit", { agentId: "codex" });
  api.updateSession("cx", "sweeping", "PreCompact", { agentId: "codex", turnId: "T1" });
  assert.equal(api.getCurrentState(), "sweeping");
  // Deliberately skip the ownership refresh (main.js refreshMain): the main pet
  // has already lost the source of its picture, so only the compaction release
  // can clear it.
  config.assignments.codex = "snow";
  assert.equal(api.releaseCodexCompactionOnTerminal("cx", "Stop", { turnId: "T1", occurredAt: Date.now() }), true);
  assert.equal(api.getCurrentState(), "idle");
});

test("PR #1434 follow-up: one stale sweep expires a main-pet Qoder delegation and deletes a companion session without leaving juggling", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { api } = stateHarness(t, catalog(), {
    getStaleConfig: () => ({ sessionStaleMs: 600000, workingStaleMs: 0 }),
  });
  api.updateSession("q", "working", "UserPromptSubmit", { agentId: "qoder" });
  api.updateQoderSubagentActivity("q", { childId: "qoder:child", phase: "start", occurredAt: Date.now() });
  assert.equal(api.getCurrentState(), "juggling");
  api.sessions.set("cx", { agentId: "codex", state: "idle", updatedAt: 1, profileId: "local" });
  t.mock.timers.tick(DELEGATION_TTL_MS + 1);
  api.cleanStaleSessions();
  assert.equal(api.sessions.has("cx"), false);
  assert.equal(api.sessions.get("q").state, "working");
  assert.equal(api.getCurrentState(), "working");
});

// Rows are planted directly: a main-pet working event would wake the pet by itself.
const plantCompanionRow = api => api.sessions.set("cx", {
  agentId: "codex", state: "working", updatedAt: Date.now(), profileId: "local",
});
const reselectingEvents = [
  ["SubagentStop arrives without a parent row", () => {},
    api => api.updateSession("ghost", "working", "SubagentStop", nativeSubagent("a"))],
  ["dismissSession hides the row", plantCompanionRow, api => api.dismissSession("cx")],
  ["clearSessionsByAgent removes the tool", plantCompanionRow, api => api.clearSessionsByAgent("codex")],
  ["SessionEnd deletes the row", plantCompanionRow,
    api => api.updateSession("cx", "idle", "SessionEnd", { agentId: "codex" })],
];
for (const [name, prepare, trigger] of reselectingEvents) {
  test(`PR #1434 follow-up: with companion pets disabled, ${name} still reselects the sleeping main pet`, t => {
    const config = catalog();
    config.enabled = false;
    const { api, sleepTo } = sleepingHarness(t, config);
    sleepTo("collapsing");
    prepare(api);
    assert.equal(api.getCurrentState(), "collapsing");
    trigger(api);
    assert.equal(api.getCurrentState(), "idle");
  });
}

test("PR #1434 follow-up: with companion pets disabled, a Codex delegation expiring on the main pet returns it from juggling to idle", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const config = catalog();
  config.enabled = false;
  // First only the delegation expires; the working parent row itself stays untouched.
  let stale = { sessionStaleMs: 600000, workingStaleMs: 0, codexWorkingStaleMs: 0 };
  const { api } = stateHarness(t, config, { getStaleConfig: () => stale });
  api.updateSession("cx", "thinking", "UserPromptSubmit", { agentId: "codex" });
  api.updateCodexSubagentActivity("cx", childActivity("start"));
  assert.equal(api.getCurrentState(), "juggling");
  t.mock.timers.tick(DELEGATION_TTL_MS + 1);
  api.cleanStaleSessions();
  assert.equal(api.sessions.get("cx").state, "thinking");
  assert.equal(api.hasActiveCodexSubagents(), false);
  assert.equal(api.getCurrentState(), "thinking");

  stale = { ...stale, codexWorkingStaleMs: DELEGATION_TTL_MS };
  api.updateCodexSubagentActivity("cx", childActivity("start"));
  assert.equal(api.getCurrentState(), "juggling");
  t.mock.timers.tick(DELEGATION_TTL_MS + 1);
  api.cleanStaleSessions();
  assert.equal(api.sessions.get("cx").state, "idle");
  assert.equal(api.getCurrentState(), "idle");
});

test("PR #1434 follow-up: the main pet still wakes from the mouse after a companion event", t => {
  const { api, ctx, cursor, sleepTo } = sleepingHarness(t, catalog());
  sleepTo("collapsing");
  api.updateSession("c", "juggling", "SubagentStart", nativeSubagent("a"));
  api.updateSession("c", "juggling", "SubagentStart", nativeSubagent("b"));
  api.updateSession("c", "working", "SubagentStop", nativeSubagent("a"));
  assert.equal(api.getCurrentState(), "collapsing");
  cursor.x = 40;
  t.mock.timers.tick(200);
  assert.equal(api.getCurrentState(), "waking");
  t.mock.timers.tick(ctx.theme.timings.wakeDuration);
  assert.equal(api.getCurrentState(), "idle");
});

test("PR #1434 follow-up: companion events still refresh the companion projection and emit a session snapshot", t => {
  const snapshots = [];
  const { api, ctx, read, sleepTo } = sleepingHarness(t, catalog(), {
    broadcastSessionSnapshot: snapshot => snapshots.push(snapshot),
  });
  sleepTo("collapsing");
  api.updateSession("c", "juggling", "SubagentStart", nativeSubagent("a"));
  api.updateSession("c", "juggling", "SubagentStart", nativeSubagent("b"));
  const beforeHold = snapshots.length;
  api.updateSession("c", "working", "SubagentStop", nativeSubagent("a"));
  assert.equal(api.sessions.get("c").state, "juggling");
  assert.equal(read("cloud"), "juggling");
  assert.ok(snapshots.length > beforeHold);
  assert.equal(api.getCurrentState(), "collapsing");

  api.updateSession("cx", "thinking", "UserPromptSubmit", { agentId: "codex" });
  const beforeDelegation = snapshots.length;
  api.updateCodexSubagentActivity("cx", childActivity("start"));
  assert.equal(read("snow"), "juggling");
  assert.ok(snapshots.length > beforeDelegation);
  assert.equal(api.getCurrentState(), "collapsing");
});

test("PR #1434 follow-up: a companion wait that ends after its row was deleted does not wake the main pet", t => {
  const config = catalog();
  delete config.assignments.codex;
  config.assignments["copilot-cli"] = "snow";
  const copilotWaits = new Set();
  const { api, read, sleepTo } = sleepingHarness(t, config, {
    getCopilotTerminalWaitSessionIds: () => copilotWaits,
  });
  sleepTo("collapsing");
  api.updateSession("cop", "working", "PreToolUse", { agentId: "copilot-cli" });
  copilotWaits.add("cop");
  api.refreshPendingAttention();
  api.refreshPendingAttention();
  assert.equal(read("snow"), "notification");
  assert.equal(api.getCurrentState(), "collapsing");
  api.updateSession("cop", "idle", "sessionEnd", { agentId: "copilot-cli" });
  copilotWaits.clear();
  api.refreshPendingAttention();
  assert.equal(api.sessions.has("cop"), false);
  assert.equal(api.getCurrentState(), "collapsing");
});

// ── PR #1434 follow-up, third revision: a companion event only lowers the main pet ──

const kimiPermission = { agentId: "kimi-cli", permissionGateOpen: true, permissionGateId: "t1" };
const companionSessionEnd = api => api.updateSession("cx", "idle", "SessionEnd", { agentId: "codex" });

// Counts the main pet's Kimi approval animation replays over 16 seconds. With
// `companionEvent`, a companion event lands every 4 seconds.
function kimiReplays(t, companionEvent) {
  const config = catalog();
  delete config.assignments["kimi-cli"];
  const pulses = [];
  const { api, ctx } = timedHarness(t, config, {
    sendToRenderer: channel => { if (channel === "kimi-permission-pulse") pulses.push(channel); },
  });
  api.updateSession("kimi", "notification", "PermissionRequest", kimiPermission);
  assert.equal(api.getCurrentState(), "notification");
  api.updateSession("cx", "thinking", "UserPromptSubmit", { agentId: "codex" });
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(4000);
    if (companionEvent) companionEvent({ api, ctx });
  }
  return pulses.length;
}

const kimiCompanionEvents = [
  ["a companion SessionEnd", ({ api }) => companionSessionEnd(api)],
  ["a companion SessionEnd that keeps a replyable row", ({ api, ctx }) => {
    ctx.hasReplyableCompletionMapping = () => true;
    api.updateCodexSubagentActivity("cx", childActivity("start"));
    api.updateSession("cx", "sleeping", "SessionEnd", { agentId: "codex", profileId: "local" });
  }],
  ["the last companion SubagentStop", ({ api }) => {
    api.updateSession("c", "juggling", "SubagentStart", nativeSubagent("a"));
    api.updateSession("c", "working", "SubagentStop", nativeSubagent("a"));
  }],
];

for (const [name, companionEvent] of kimiCompanionEvents) {
  test(`PR #1434 follow-up: ${name} every four seconds keeps the main pet's Kimi approval animation on its own rhythm`, async t => {
    let withoutEvents = -1;
    let withEvents = -1;
    await t.test("without companion events", t => { withoutEvents = kimiReplays(t, null); });
    await t.test(`with ${name}`, t => { withEvents = kimiReplays(t, companionEvent); });
    assert.ok(withoutEvents >= 2, `the animation replays on its own (${withoutEvents})`);
    assert.equal(withEvents, withoutEvents);
  });
}

test("PR #1434 follow-up: a companion SessionEnd does not reopen a mini reminder that has already collapsed", t => {
  const config = catalog();
  delete config.assignments["kimi-cli"];
  const { api, ctx, cues } = timedHarness(t, config, { miniMode: true });
  api.updateSession("kimi", "notification", "PermissionRequest", kimiPermission);
  assert.equal(api.getCurrentState(), "mini-alert");
  t.mock.timers.tick(ctx.theme.timings.autoReturn["mini-alert"]);
  assert.equal(api.getCurrentState(), "mini-idle");
  cues.length = 0;
  for (let i = 0; i < 2; i++) {
    companionSessionEnd(api);
    assert.equal(api.getCurrentState(), "mini-idle");
    t.mock.timers.tick(11000);
  }
  assert.deepEqual(cues, []);
});

test("PR #1434 follow-up: a companion SessionEnd during the wake-up from Do Not Disturb lets the wake animation finish", t => {
  const { api, ctx } = timedHarness(t, catalog());
  api.updateSession("m", "working", "UserPromptSubmit", { agentId: "gemini-cli" });
  assert.equal(api.getCurrentState(), "working");
  api.enableDoNotDisturb();
  api.disableDoNotDisturb();
  assert.equal(api.getCurrentState(), "waking");
  companionSessionEnd(api);
  assert.equal(api.getCurrentState(), "waking");
  t.mock.timers.tick(ctx.theme.timings.wakeDuration);
  assert.equal(api.getCurrentState(), "working");
});

for (const previewed of ["working", "attention"]) {
  test(`PR #1434 follow-up: a companion SessionEnd leaves the ${previewed} settings preview in place`, t => {
    const { api } = timedHarness(t, catalog());
    api.updateSession("m", "working", "UserPromptSubmit", { agentId: "gemini-cli" });
    api.applyState(previewed, `${previewed}-preview.svg`, { settingsPreview: true });
    const revision = api.getDisplayRevision();
    companionSessionEnd(api);
    assert.equal(api.isSettingsPreviewVisual(), true);
    assert.equal(api.getCurrentSvg(), `${previewed}-preview.svg`);
    assert.equal(api.getDisplayRevision(), revision);
  });
}

test("PR #1434 follow-up: a companion SessionEnd leaves a roaming main pet roaming", t => {
  const { api } = timedHarness(t, catalog());
  api.applyState("roam");
  companionSessionEnd(api);
  assert.equal(api.getCurrentState(), "roam");
});

test("PR #1434 follow-up: a companion event lowers the main pet's own error to a live reminder wait without ringing again", t => {
  const kiroWaits = new Set();
  const { api, cues } = timedHarness(t, catalog(), { getKiroDesktopPendingSessionIds: () => kiroWaits });
  api.updateSession("k", "working", "PreToolUse", { agentId: "kiro-desktop" });
  kiroWaits.add("k");
  api.refreshPendingAttention();
  assert.equal(api.getCurrentState(), "notification");
  assert.deepEqual(cues, ["confirm"]);
  api.updateSession("m", "error", "PostToolUseFailure", { agentId: "gemini-cli" });
  assert.equal(api.getCurrentState(), "error");
  api.updateSession("ghost", "working", "SubagentStop", nativeSubagent("a"));
  assert.equal(api.getCurrentState(), "notification");
  assert.deepEqual(cues, ["confirm"]);
});

test("PR #1434 follow-up: a companion's Qoder delegation expiring on its own leaves the sleeping main pet asleep", t => {
  const config = catalog();
  config.assignments.qoder = "snow";
  // The parent row outlives the delegation, so only the delegation can expire.
  const { api, sleepTo } = sleepingHarness(t, config, {
    getStaleConfig: () => ({ sessionStaleMs: 0, workingStaleMs: 0 }),
  });
  sleepTo("collapsing");
  api.updateSession("q", "working", "UserPromptSubmit", { agentId: "qoder" });
  api.updateQoderSubagentActivity("q", { childId: "qoder:child", phase: "start", occurredAt: Date.now() });
  assert.equal(api.hasActiveQoderSubagents(), true);
  t.mock.timers.tick(DELEGATION_TTL_MS + 1);
  assert.equal(api.isMainPetSleeping(), true);
  api.cleanStaleSessions();
  assert.equal(api.hasActiveQoderSubagents(), false);
  assert.equal(api.sessions.get("q").state, "working");
  assert.equal(api.isMainPetSleeping(), true);
});

test("PR #1434 follow-up: a companion Codex permission request that ends after a refresh does not wake the main pet", t => {
  const { api, ctx, sleepTo } = sleepingHarness(t, catalog());
  sleepTo("collapsing");
  ctx.pendingPermissions.push({ sessionId: "cx", agentId: "codex", isCodex: true, res: {} });
  api.updateSession("cx", "notification", "PermissionRequest", { agentId: "codex" });
  api.refreshPendingAttention();
  assert.equal(api.getCurrentState(), "collapsing");
  ctx.pendingPermissions.pop();
  api.refreshPendingAttention();
  assert.equal(api.getCurrentState(), "collapsing");
});

// With the switch off every tool counts as the main pet's, so a sweep that
// deletes the only row must re-select the main pet exactly as on main.
for (const [shown, show] of [
  ["collapsing", (api, sleepTo) => sleepTo("collapsing")],
  ["roam", api => api.applyState("roam")],
]) {
  test(`PR #1434 follow-up: with companion pets disabled, a stale sweep that deletes the only row returns a ${shown} main pet to idle`, t => {
    const config = catalog();
    config.enabled = false;
    const { api, sleepTo } = sleepingHarness(t, config, { getStaleConfig: () => STALE_CONFIG });
    t.mock.timers.tick(STALE_CONFIG.sessionStaleMs + 2);
    show(api, sleepTo);
    assert.equal(api.getCurrentState(), shown);
    api.sessions.set("cx", { agentId: "codex", state: "idle", updatedAt: 1, profileId: "local" });
    api.cleanStaleSessions();
    assert.equal(api.sessions.size, 0);
    assert.equal(api.getCurrentState(), "idle");
  });
}

// Moves a main-pet tool to a companion without main.js's ownership refresh. This
// models the window before that refresh, so "the picture has lost its source"
// stands on its own and only the event under test can lower the picture.
function moveToCompanion(config, agentId, companion) {
  config.assignments[agentId] = companion;
}

// Each entry moves a main-pet tool to a companion after the main pet shows its
// picture; only the companion event below can then lower it.
const stalePictureSites = [
  {
    name: "the last SubagentStop",
    shown: "juggling",
    owner: "claude-code",
    prepare: api => api.updateSession("c", "juggling", "SubagentStart", nativeSubagent("a")),
    trigger: api => api.updateSession("c", "working", "SubagentStop", nativeSubagent("a")),
  },
  {
    name: "a SessionEnd that keeps a replyable row",
    shown: "juggling",
    owner: "codex",
    prepare: api => {
      api.updateSession("cx", "thinking", "UserPromptSubmit", { agentId: "codex" });
      api.updateCodexSubagentActivity("cx", childActivity("start"));
    },
    trigger: (api, ctx) => {
      ctx.hasReplyableCompletionMapping = () => true;
      api.updateSession("cx", "sleeping", "SessionEnd", { agentId: "codex", profileId: "local" });
    },
  },
  {
    name: "a SessionEnd that deletes the row",
    shown: "working",
    owner: "codex",
    prepare: api => api.updateSession("cx", "working", "UserPromptSubmit", { agentId: "codex" }),
    trigger: companionSessionEnd,
  },
];
for (const site of stalePictureSites) {
  test(`PR #1434 follow-up: ${site.name} lowers a main-pet picture whose source moved to a companion`, t => {
    const config = catalog();
    const companion = config.assignments[site.owner];
    delete config.assignments[site.owner];
    const { api, ctx } = stateHarness(t, config);
    site.prepare(api);
    assert.equal(api.getCurrentState(), site.shown);
    moveToCompanion(config, site.owner, companion);
    site.trigger(api, ctx);
    assert.equal(api.getCurrentState(), "idle");
  });
}

test("PR #1434 follow-up: a stale sweep that deletes only a companion session leaves a roaming main pet roaming", t => {
  const { api } = timedHarness(t, catalog(), { getStaleConfig: () => STALE_CONFIG });
  api.applyState("roam");
  api.sessions.set("cx", { agentId: "codex", state: "idle", updatedAt: 1, profileId: "local" });
  t.mock.timers.tick(STALE_CONFIG.sessionStaleMs + 2);
  api.cleanStaleSessions();
  assert.equal(api.sessions.size, 0);
  assert.equal(api.getCurrentState(), "roam");
});

test("PR #1434 follow-up: a companion event lowers a mini-working picture whose source moved to a companion", t => {
  const config = catalog();
  const { api } = timedHarness(t, config, { miniMode: true });
  api.updateSession("m", "working", "UserPromptSubmit", { agentId: "gemini-cli" });
  assert.equal(api.getCurrentState(), "mini-working");
  moveToCompanion(config, "gemini-cli", "snow");
  companionSessionEnd(api);
  assert.equal(api.getCurrentState(), "mini-idle");
});

test("PR #1434 follow-up: a companion event does not redraw a mini-working picture that a thinking session still owns", t => {
  const { api } = timedHarness(t, catalog(), { miniMode: true });
  api.updateSession("m", "thinking", "UserPromptSubmit", { agentId: "gemini-cli" });
  assert.equal(api.getCurrentState(), "mini-working");
  const revision = api.getDisplayRevision();
  companionSessionEnd(api);
  assert.equal(api.getCurrentState(), "mini-working");
  assert.equal(api.getDisplayRevision(), revision);
});

// A mini one-shot always carries a 4 s auto-return, and mini mode refuses a
// new picture while that timer is live. A shorter minimum display lets the
// queued lowering land before the auto-return would, which is what tells
// "lowered by the companion event" apart from "returned on its own".
for (const [shown, shownBy, owner, companion] of [
  ["mini-alert", (api, kiroWaits) => {
    api.updateSession("k", "working", "PreToolUse", { agentId: "kiro-desktop" });
    kiroWaits.add("k");
    api.refreshPendingAttention();
  }, "kiro-desktop", "cloud"],
  ["mini-happy", api => api.updateSession("m", "attention", "Stop", { agentId: "gemini-cli" }),
    "gemini-cli", "snow"],
]) {
  test(`PR #1434 follow-up: a companion event lowers a ${shown} picture whose source moved to a companion`, t => {
    const config = catalog();
    const kiroWaits = new Set();
    const { api } = timedHarness(t, config, { miniMode: true, getKiroDesktopPendingSessionIds: () => kiroWaits },
      { [shown]: 1000 });
    shownBy(api, kiroWaits);
    assert.equal(api.getCurrentState(), shown);
    moveToCompanion(config, owner, companion);
    t.mock.timers.tick(200);
    companionSessionEnd(api);
    assert.equal(api.getCurrentState(), shown, "the picture keeps its minimum display");
    t.mock.timers.tick(800);
    assert.equal(api.getCurrentState(), "mini-idle");
  });
}

test("a Claude idle Notification after Stop lets the companion celebration expire", t => {
  const { api, read } = timedHarness(t, catalog());
  api.updateSession("claude:s", "thinking", "UserPromptSubmit", { agentId: "claude-code" });
  t.mock.timers.tick(1000);
  api.updateSession("claude:s", "attention", "Stop", { agentId: "claude-code" });
  assert.equal(read("cloud"), "happy");
  t.mock.timers.tick(4000);
  api.updateSession("claude:s", "notification", "Notification", { agentId: "claude-code" });
  assert.equal(api.sessions.get("claude:s").awaitingInputSinceStop, true);
  assert.equal(read("cloud"), "happy", "the notification neither replaces nor restarts the celebration");
  t.mock.timers.tick(999);
  assert.equal(read("cloud"), "happy");
  t.mock.timers.tick(1);
  assert.equal(read("cloud"), "idle", "the celebration still ends five seconds after Stop");
});

test("a Claude idle Notification after Stop does not hide another session working on the same companion", t => {
  const config = catalog();
  config.assignments.codex = "cloud";
  const { api, read } = timedHarness(t, config);
  api.updateSession("claude:s", "thinking", "UserPromptSubmit", { agentId: "claude-code" });
  api.updateSession("claude:s", "attention", "Stop", { agentId: "claude-code" });
  api.updateSession("claude:s", "notification", "Notification", { agentId: "claude-code" });
  assert.equal(read("cloud"), "happy");
  api.updateSession("codex:s", "working", "UserPromptSubmit", { agentId: "codex" });
  assert.equal(read("cloud"), "working");
});

test("a Notification without a preceding Stop still reads as waiting on the companion", t => {
  const { api, read } = timedHarness(t, catalog());
  api.updateSession("claude:s", "thinking", "UserPromptSubmit", { agentId: "claude-code" });
  api.updateSession("claude:s", "notification", "Notification", { agentId: "claude-code" });
  assert.equal(api.sessions.get("claude:s").awaitingInputSinceStop, false);
  assert.equal(read("cloud"), "notification");
});

test("a late Claude SubagentStop after Stop keeps the celebration and ignores the idle Notification", t => {
  const { api, read } = timedHarness(t, catalog());
  api.updateSession("claude:s", "thinking", "UserPromptSubmit", { agentId: "claude-code" });
  t.mock.timers.tick(1000);
  api.updateSession("claude:s", "attention", "Stop", { agentId: "claude-code" });
  assert.equal(read("cloud"), "happy");
  t.mock.timers.tick(2000);
  api.updateSession("claude:s", "working", "SubagentStop", nativeSubagent("a"));
  assert.equal(api.sessions.get("claude:s").state, "idle");
  assert.equal(api.sessions.get("claude:s").awaitingInputSinceStop, false);
  assert.equal(read("cloud"), "happy");
  t.mock.timers.tick(2999);
  assert.equal(read("cloud"), "happy");
  t.mock.timers.tick(1);
  assert.equal(read("cloud"), "idle");
  t.mock.timers.tick(60000);
  api.updateSession("claude:s", "notification", "Notification", { agentId: "claude-code" });
  assert.equal(read("cloud"), "idle");
  t.mock.timers.tick(10 * 60 * 1000);
  assert.equal(read("cloud"), "idle");
});

test("a Claude Notification after a new prompt following Stop and SubagentStop still waits", t => {
  const { api, read } = timedHarness(t, catalog());
  api.updateSession("claude:s", "thinking", "UserPromptSubmit", { agentId: "claude-code" });
  api.updateSession("claude:s", "attention", "Stop", { agentId: "claude-code" });
  api.updateSession("claude:s", "working", "SubagentStop", nativeSubagent("a"));
  api.updateSession("claude:s", "thinking", "UserPromptSubmit", { agentId: "claude-code" });
  api.updateSession("claude:s", "notification", "Notification", { agentId: "claude-code" });
  assert.equal(api.sessions.get("claude:s").awaitingInputSinceStop, false);
  assert.equal(read("cloud"), "notification");
});
