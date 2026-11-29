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
  const read = (now, options = {}) => projectCompanionState("snow", config, { sessions, pendingPermissions, ...options }, now);
  assert.deepEqual(read(1000), { state: "happy", expiresAt: 6000 });
  assert.deepEqual(read(5999), { state: "happy", expiresAt: 6000 });
  assert.deepEqual(read(6000), { state: "idle", expiresAt: null });
  sessions.set("2", { state: "working", agentId: "kimi-cli" });
  sessions.set("3", { state: "executing", agentId: "codex" });
  assert.deepEqual(read(1500), { state: "executing", expiresAt: null });
  sessions.set("4", { state: "juggling", agentId: "codex" });
  assert.equal(read(1600).state, "juggling");
  pendingPermissions.push({ agentId: "codex", sessionId: "orphan", res: {} });
  assert.deepEqual(read(2100), { state: "notification", expiresAt: null });
  assert.deepEqual(read(2200, { quiet: true }), { state: "sleeping", expiresAt: null });
  pendingPermissions[0].res.writableEnded = true;
  assert.equal(read(2400).state, "juggling");
  config.pets[0].visible = false;
  assert.equal(read(2400).state, "idle");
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
  theme.minDisplay = minDisplay;
  const ctx = {
    theme, lang: "en", pendingPermissions: [],
    isAgentDisplayedOnMainPet: id => !displayedCompanionId(config, id),
    t: key => key, playSound() {}, sendToRenderer() {}, sendToHitWin() {}, syncHitWin() {},
    buildContextMenu() {}, buildTrayMenu() {}, ...overrides,
  };
  const api = initState(ctx);
  t.after(() => api.cleanup());
  return { api, ctx };
}

test("real state updates preserve the full Dashboard/HUD snapshot, approvals and accepted completion", t => {
  const config = catalog();
  const { api, ctx } = stateHarness(t, config);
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
  const read = () => projectCompanionState("snow", config, {
    sessions: api.getCompanionPresentationSessions(), pendingPermissions: ctx.pendingPermissions,
  }).state;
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
  assert.equal(api.buildSessionSnapshot().sessions.find(row => row.id === "codex:s").badge, "done");
});

test("an assigned Kimi approval never pins the main animation and stays actionable without a session", t => {
  const config = catalog();
  const { api } = stateHarness(t, config);
  api.updateSession("kimi:orphan", "notification", "PermissionRequest", { agentId: "kimi-cli" });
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
  const { api } = stateHarness(t, config, {
    sendToRenderer(channel, state) { if (channel === "state-change") poses.push(state); },
  }, { working: 1500 });
  api.updateSession("codex:s", "working", "UserPromptSubmit", { agentId: "codex" });
  api.updateSession("codex:s", "attention", "Stop", { agentId: "codex" });
  assert.equal(api.getCurrentState(), "working");
  config.enabled = true;
  api.refreshPetPresentation({ ownershipChanged: true });
  t.mock.timers.tick(2000);
  assert.equal(api.getCurrentState(), "idle");
  assert.ok(!poses.includes("attention"));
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
