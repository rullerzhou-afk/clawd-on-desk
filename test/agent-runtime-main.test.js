"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const createAgentRuntimeMain = require("../src/agent-runtime-main");
const CodexSubagentClassifier = require("../agents/codex-subagent-classifier");
const { resolveCodexOfficialHookState } = require("../src/server-codex-official-turns");
const { makeSessionKey } = require("../src/session-key");
const { codexProfileIdentity, normalizeCodexProfileConfig } = require("../src/codex-profiles");
const { digestCodexTurnId } = require("../src/codex-turn-id");
const { CODEX_LOCAL_WORKING_STALE_FLOOR_MS } = require("../src/state-stale-cleanup");
const {
  CODEX_INTERNAL_THREAD_AMBIENT_SUGGESTIONS,
  CODEX_INTERNAL_THREAD_TITLE_REFRESH,
} = require("../hooks/codex-internal-worker");
const themeLoader = require("../src/theme-loader");

const SRC_DIR = path.join(__dirname, "..", "src");
const localSessionKey = (rawSessionId) => makeSessionKey({
  profileId: "local",
  rawSessionId,
});

function makeFakeMonitorClass(instances) {
  return class FakeCodexLogMonitor {
    constructor(agent, callback, options) {
      this.agent = agent;
      this.callback = callback;
      this.options = options || {};
      this.started = 0;
      this.stopped = 0;
      instances.push(this);
    }

    start() {
      this.started += 1;
    }

    stop() {
      this.stopped += 1;
    }

    emit(sessionId, state, event, extra) {
      return this.callback(sessionId, state, event, extra);
    }
  };
}

function makeRealStateHarness({ preserveThemeTimings = false, ctxOverrides = {} } = {}) {
  themeLoader.init(SRC_DIR);
  const theme = JSON.parse(JSON.stringify(themeLoader.loadTheme("clawd")));
  // Composition tests assert lifecycle effects synchronously; animation hold
  // timers are state presentation policy and are covered in state.test.js.
  if (!preserveThemeTimings) {
    theme.timings.minDisplay = {};
    theme.timings.autoReturn = {};
  }
  const sounds = [];
  const stateChanges = [];
  const snapshots = [];
  const noop = () => {};
  const state = require("../src/state")({
    lang: "en",
    theme,
    doNotDisturb: false,
    miniTransitioning: false,
    miniMode: false,
    mouseOverPet: false,
    idlePaused: false,
    forceEyeResend: false,
    eyePauseUntil: 0,
    mouseStillSince: Date.now(),
    miniSleepPeeked: false,
    playSound: (name) => sounds.push(name),
    sendToRenderer: (channel, stateName) => {
      if (channel === "state-change") stateChanges.push(stateName);
    },
    syncHitWin: noop,
    sendToHitWin: noop,
    miniPeekIn: noop,
    miniPeekOut: noop,
    buildContextMenu: noop,
    buildTrayMenu: noop,
    pendingPermissions: [],
    broadcastSessionSnapshot: (snapshot) => snapshots.push(snapshot),
    resolvePermissionEntry: noop,
    dismissPermissionsForDnd: noop,
    focusTerminalWindow: noop,
    focusHostPlatform: "win32",
    processKill: () => true,
    getCursorScreenPoint: () => ({ x: 100, y: 100 }),
    t: (key) => key,
    ...ctxOverrides,
  });
  return { state, sounds, stateChanges, snapshots, theme };
}

describe("agent-runtime-main", () => {
  it("keeps a local official Interrupt silent when no session was displayed", () => {
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    const rawSessionId = "codex:aaaaaaaa-1111-4111-8111-111111111111";
    const sessionId = localSessionKey(rawSessionId);
    const official = { agentId: "codex", profileId: "local", hookSource: "codex-official", rawSessionId };
    try {
      runtime.updateSessionFromServer(sessionId, "idle", "Interrupt", { ...official, turnId: "canceled" });
      assert.equal(harness.state.sessions.has(sessionId), false);
      assert.deepEqual(harness.sounds, []);
      assert.deepEqual(harness.stateChanges, []);

      runtime.updateSessionFromServer(sessionId, "working", "PreToolUse", { ...official, turnId: "canceled" });
      assert.equal(harness.state.sessions.has(sessionId), false, "the terminal fence rejects late work");

      runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", { ...official, turnId: "next" });
      assert.equal(harness.state.sessions.get(sessionId).state, "thinking");
      runtime.updateSessionFromServer(sessionId, "idle", "Interrupt", { ...official, turnId: "next" });
      assert.equal(harness.state.sessions.get(sessionId).state, "idle", "an existing row still receives cancellation");

      const completedId = "codex:bbbbbbbb-1111-4111-8111-111111111111";
      runtime.updateSessionFromServer(localSessionKey(completedId), "attention", "Stop", {
        ...official, rawSessionId: completedId, turnId: "completed",
      });
      assert.equal(harness.state.sessions.has(localSessionKey(completedId)), true,
        "a completion received after Clawd starts still creates its row");
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("presents Claude Desktop lifecycle events separately from Claude Code and honors disable/quit", () => {
    const harness = makeRealStateHarness();
    let enabled = true;
    let emit;
    let stopped = false;
    class Monitor {
      constructor(onEvent) { emit = onEvent; }
      start() { stopped = false; }
      stop() { stopped = true; }
    }
    const runtime = createAgentRuntimeMain({
      ClaudeDesktopMonitor: Monitor,
      isAgentEnabled: () => enabled,
      updateSession: harness.state.updateSession,
    });
    const desktop = "claude-desktop";
    const rawId = "local_unit";
    const key = localSessionKey(`${desktop}:${rawId}`);
    try {
      runtime.startMonitorForAgent(desktop);
      emit(rawId, "working", "CoworkRunning");
      assert.equal(harness.state.sessions.get(key).agentId, desktop);
      assert.equal(harness.state.sessions.get(key).sessionTitle, null);
      assert.equal(harness.state.getCurrentState(), "working");
      emit(rawId, "attention", "Stop", { title: "整理季度报表" });
      assert.equal(harness.state.getCurrentState(), "attention");
      assert.equal(harness.state.sessions.get(key).sessionTitle, "整理季度报表");
      emit(rawId, "working", "CoworkRunning", {});
      assert.equal(harness.state.sessions.get(key).sessionTitle, "整理季度报表");
      emit(rawId, "attention", "Stop", { title: "季度报表 v2" });
      assert.equal(harness.state.sessions.get(key).sessionTitle, "季度报表 v2");
      enabled = false;
      runtime.stopMonitorForAgent(desktop);
      assert.equal(stopped, true);
      emit("disabled", "working", "CoworkRunning");
      enabled = true;
      runtime.cleanup();
      emit("after-quit", "working", "CoworkRunning");
      assert.equal(harness.state.sessions.size, 1);
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("keeps creating Interrupt rows for remote, WSL, non-official and other-agent events", () => {
    for (const source of [
      { profileId: "remote", host: "remote" },
      { wslDistro: "test", platform: "wsl" },
      { hookSource: "other-hook" },
      { agentId: "kimi-cli" },
    ]) {
      const harness = makeRealStateHarness();
      const runtime = createAgentRuntimeMain({
        getStateRuntime: () => harness.state,
        updateSession: (...args) => harness.state.updateSession(...args),
      });
      const rawSessionId = "codex:aaaaaaaa-1111-4111-8111-111111111111";
      const sessionId = localSessionKey(rawSessionId);
      try {
        runtime.updateSessionFromServer(sessionId, "idle", "Interrupt", {
          agentId: "codex", profileId: "local", hookSource: "codex-official", rawSessionId,
          turnId: "canceled", ...source,
        });
        assert.equal(harness.state.sessions.has(sessionId), true, JSON.stringify(source));
      } finally {
        runtime.cleanup();
        harness.state.cleanup();
      }
    }
  });

  it("ends startup recovery on a local official orphan Interrupt without creating a row", () => {
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    const rawSessionId = "codex:aaaaaaaa-1111-4111-8111-111111111111";
    const sessionId = localSessionKey(rawSessionId);
    try {
      harness.state.startStartupRecovery();
      assert.equal(harness.state.getStartupRecoveryActive(), true);
      runtime.updateSessionFromServer(sessionId, "idle", "Interrupt", {
        agentId: "codex", profileId: "local", hookSource: "codex-official", rawSessionId,
        turnId: "canceled",
      });
      assert.equal(harness.state.getStartupRecoveryActive(), false);
      assert.equal(harness.state.sessions.has(sessionId), false);
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("releases a matching compaction hold on a local official orphan Interrupt", () => {
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    const rawSessionId = "codex:aaaaaaaa-1111-4111-8111-111111111111";
    const sessionId = localSessionKey(rawSessionId);
    const official = { agentId: "codex", profileId: "local", hookSource: "codex-official", rawSessionId,
      turnId: "compacting" };
    try {
      runtime.updateSessionFromServer(sessionId, "sweeping", "PreCompact", official);
      assert.equal(harness.state.hasCodexCompactionHold(sessionId), true);
      // Normal removal also releases the hold; delete only the row to exercise
      // the defensive path where presentation ownership outlives its session.
      harness.state.sessions.delete(sessionId);
      assert.equal(harness.state.hasCodexCompactionHold(sessionId), true);
      runtime.updateSessionFromServer(sessionId, "idle", "Interrupt", official);
      assert.equal(harness.state.hasCodexCompactionHold(sessionId), false);
      assert.equal(harness.state.sessions.has(sessionId), false);
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("presents manual compaction after Stop while continuing to reject late work", ({ mock }) => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const harness = makeRealStateHarness();
    const instances = [];
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => makeFakeMonitorClass(instances),
      loadCodexAgent: () => ({ id: "codex" }), codexSubagentClassifier: {},
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    const rawSessionId = "codex:manual-after-stop", sessionId = localSessionKey(rawSessionId);
    const opts = { agentId: "codex", hookSource: "codex-official", turnId: "finished-turn",
      sourcePid: 42, profileId: "local", rawSessionId };
    try {
      runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", opts);
      runtime.updateSessionFromServer(sessionId, "idle", "Stop", opts);
      runtime.updateSessionFromServer(sessionId, "sweeping", "PreCompact", opts);
      assert.equal(harness.state.getCurrentState(), "sweeping");
      const before = harness.stateChanges.length;
      runtime.startCodexLogMonitor().emit(rawSessionId, "sweeping", "event_msg:context_compacted", {
        turnId: opts.turnId, sourcePid: 42,
      });
      assert.deepEqual(harness.stateChanges.slice(before), ["sweeping"]);
      runtime.updateSessionFromServer(sessionId, "idle", "SessionStart", opts);
      assert.equal(harness.state.getCurrentState(), "idle");
      runtime.updateSessionFromServer(sessionId, "working", "PostToolUse", opts);
      assert.equal(harness.state.sessions.get(sessionId).state, "idle");
    } finally { runtime.cleanup(); harness.state.cleanup(); }
  });
  it("replays a long compaction's completion cue before compact SessionStart can return idle", ({ mock }) => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const harness = makeRealStateHarness({ preserveThemeTimings: true });
    const instances = [];
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => makeFakeMonitorClass(instances),
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {}, getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    const rawSessionId = "codex:long-compaction";
    const sessionId = localSessionKey(rawSessionId);
    const opts = { agentId: "codex", hookSource: "codex-official", turnId: "compact-turn",
      sourcePid: 42, profileId: "local", rawSessionId };
    const hold = harness.theme.timings.minDisplay.sweeping;
    try {
      runtime.updateSessionFromServer(sessionId, "sweeping", "PreCompact", opts);
      assert.strictEqual(harness.state.getCurrentState(), "sweeping");
      mock.timers.tick(hold + 1000);
      const afterStart = harness.stateChanges.length;
      runtime.updateSessionFromServer(sessionId, "sweeping", "PreCompact", opts);
      assert.strictEqual(harness.stateChanges.length, afterStart,
        "ordinary repeated start hooks must still dedupe");
      const monitor = runtime.startCodexLogMonitor();
      const before = harness.stateChanges.length;
      monitor.emit(rawSessionId, "sweeping", "event_msg:context_compacted", {
        turnId: opts.turnId, sourcePid: 42,
      });
      assert.deepStrictEqual(harness.stateChanges.slice(before), ["sweeping"],
        "completion must restart the SVG timeline rather than dedupe the start cue");
      mock.timers.tick(1000);
      runtime.updateSessionFromServer(sessionId, "idle", "SessionStart", {
        ...opts, sessionStartSource: "compact",
      });
      assert.strictEqual(harness.state.getCurrentState(), "sweeping");
      assert.strictEqual(harness.state.sessions.get(sessionId).state, "idle");
      mock.timers.tick(hold - 1001);
      assert.strictEqual(harness.state.getCurrentState(), "sweeping",
        "the minimum display duration must run from completion, not PreCompact");
      mock.timers.tick(1);
      assert.strictEqual(harness.state.getCurrentState(), "idle");
      runtime.updateSessionFromServer(sessionId, "working", "PreToolUse", opts);
      assert.strictEqual(harness.state.sessions.get(sessionId).state, "working",
        "compaction must leave the turn open for subsequent tool activity");
      assert.deepStrictEqual(harness.sounds, []);
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("shows sweeping for official PreCompact and keeps the Codex turn open", ({ mock }) => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      codexSubagentClassifier: {}, getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    const sessionId = localSessionKey("codex:compact-start");
    const opts = { agentId: "codex", hookSource: "codex-official", turnId: "compact-turn",
      sourcePid: 42, profileId: "local", rawSessionId: "codex:compact-start" };
    try {
      runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", opts);
      runtime.updateSessionFromServer(sessionId, "working", "PreToolUse", opts);
      const before = harness.sounds.filter(name => name === "complete").length;
      runtime.updateSessionFromServer(sessionId, "sweeping", "PreCompact", opts);
      mock.timers.tick(1000);
      assert.strictEqual(harness.state.getCurrentState(), "sweeping");
      assert.ok(harness.stateChanges.includes("sweeping"));
      assert.strictEqual(harness.sounds.filter(name => name === "complete").length, before);
      runtime.updateSessionFromServer(sessionId, "working", "PostToolUse", opts);
      assert.strictEqual(harness.state.sessions.get(sessionId).state, "working");
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("keeps Codex monitor ownership and agent deferred wrappers out of main", () => {
    const mainSource = fs.readFileSync(path.join(SRC_DIR, "main.js"), "utf8");

    assert.match(mainSource, /createAgentRuntimeMain/);
    assert.ok(!mainSource.includes("_codexMonitor"));
    assert.ok(!mainSource.includes("CODEX_LOG_EVENTS_COVERED_BY_OFFICIAL_HOOKS"));
    assert.ok(!mainSource.includes("function _deferredStartMonitorForAgent"));
    assert.ok(!mainSource.includes("function _deferredDismissPermissionsByAgent"));
  });

  it("monitors configured local Codex profiles with isolated session keys and quota sources", () => {
    const instances = [];
    const quotas = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const harness = makeRealStateHarness();
    const classifierSessionIds = [];
    const home = path.join(os.tmpdir(), "clawd-agent-runtime-profile-test");
    const personalHome = path.join(home, "personal-codex");
    const companyHome = path.join(home, ".codex");
    const codexProfiles = normalizeCodexProfileConfig({
      profiles: [{ id: "company", label: "Company", home: companyHome }],
    }, { home, env: { CODEX_HOME: personalHome } });
    const bootTimeMs = 1_700_000_000_000;
    const runtime = createAgentRuntimeMain({
      codexProfiles,
      localCodexBootTimeMs: bootTimeMs,
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex", logConfig: { sessionDir: "~/.codex/sessions" } }),
      codexSubagentClassifier: {
        registerSession: (sessionId) => { classifierSessionIds.push(sessionId); return "unknown"; },
        classify: () => "unknown",
        clear: () => {},
      },
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
      clearCodexNotifyBubbles: () => {},
    });
    try {
      runtime.startCodexLogMonitor();
      assert.equal(instances.length, 2);
      assert.deepEqual(instances.map((monitor) => monitor.options.bootTimeMs), [bootTimeMs, bootTimeMs]);
      assert.equal(instances[0].agent.logConfig.sessionDir, path.join(personalHome, "sessions"));
      assert.equal(instances[1].agent.logConfig.sessionDir, path.join(companyHome, "sessions"));
      assert.equal(instances[1].options.codexDir, companyHome);

      const rawSessionId = "codex:shared-session-id";
      const companyKey = codexProfileIdentity(rawSessionId, codexProfiles[1]).sessionId;
      instances[1].options.classifier.registerSession(rawSessionId, {});
      assert.equal(classifierSessionIds[0], companyKey);
      instances[0].emit(rawSessionId, "thinking", "event_msg:task_started", { turnId: "turn-a" });
      instances[1].emit(rawSessionId, "thinking", "event_msg:task_started", { turnId: "turn-b" });
      const personalKey = localSessionKey(rawSessionId);
      assert.notEqual(personalKey, companyKey);
      assert.equal(harness.state.sessions.get(personalKey).codexProfileId, undefined);
      assert.equal(harness.state.sessions.get(companyKey).codexProfileId, "company");
      assert.equal(harness.state.sessions.get(companyKey).codexProfileLabel, "Company");

      instances[0].emit(rawSessionId, "thinking", "event_msg:token_count", {
        codexQuota: { codexWeekly: { usedPercent: 10, resetAt: Date.now() + 3600000 } },
      });
      instances[1].emit(rawSessionId, "thinking", "event_msg:token_count", {
        codexQuota: { codexWeekly: { usedPercent: 80, resetAt: Date.now() + 3600000 } },
      });
      quotas.push(...harness.state.getAccountQuotaSnapshot());
      assert.equal(quotas.length, 2);
      assert.equal(quotas.find((entry) => entry.sourceKey === "").codexQuota.group.codexWeekly.usedPercent, 10);
      assert.equal(quotas.find((entry) => entry.sourceKey === "codex-profile:company").codexQuota.group.codexWeekly.usedPercent, 80);
      assert.equal(quotas.find((entry) => entry.sourceKey === "codex-profile:company").host, "Company");
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("PR #1196 follow-up: validates official hook keys against the configured Codex profile", (t) => {
    const home = path.join(os.tmpdir(), "clawd-codex-official-profile-keys");
    const codexProfiles = normalizeCodexProfileConfig({
      profiles: [{ id: "company", label: "Company", home: path.join(home, "company") }],
    }, { home, env: {} });
    const { state } = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      codexProfiles, getStateRuntime: () => state, updateSession: state.updateSession,
    });
    t.after(() => { runtime.cleanup(); state.cleanup(); });
    const rawSessionId = "codex:aaaaaaaa-1111-4111-8111-111111111111";
    const personalKey = localSessionKey(rawSessionId);
    const companyKey = codexProfileIdentity(rawSessionId, codexProfiles[1]).sessionId;
    const official = { agentId: "codex", hookSource: "codex-official", profileId: "local", rawSessionId };
    const prompt = (id, opts) => runtime.updateSessionFromServer(id, "thinking", "UserPromptSubmit", opts);
    assert.equal(prompt(personalKey, { ...official, codexProfileId: "unknown", turnId: "unknown" }), false);
    assert.equal(prompt(personalKey, { ...official, codexProfileId: "company", turnId: "wrong-key" }), false);
    assert.equal(prompt(companyKey, { ...official, turnId: "wrong-profile" }), false);
    assert.equal(state.sessions.size, 0);
    prompt(personalKey, { ...official, turnId: "personal" });
    prompt(companyKey, { ...official, codexProfileId: "company", turnId: "company" });
    assert.equal(state.sessions.get(personalKey)?.codexProfileId, undefined);
    assert.equal(state.sessions.get(companyKey)?.codexProfileId, "company");
    assert.equal(runtime.getCodexTurnFenceSnapshot(companyKey)?.currentTurnId, "company");
  });

  it("PR #1196 follow-up: restoring a retired Codex turn preserves its profile and focus restriction", (t) => {
    const home = path.join(os.tmpdir(), "clawd-codex-exit-profile");
    const companyHome = path.join(home, "company");
    const codexProfiles = normalizeCodexProfileConfig({
      profiles: [{ id: "company", label: "Company", home: companyHome }],
    }, { home, env: {} });
    let alive = true;
    const { state } = makeRealStateHarness({ ctxOverrides: {
      processKill: () => {
        if (alive) return true;
        throw Object.assign(new Error("synthetic process exit"), { code: "ESRCH" });
      },
    } });
    const runtime = createAgentRuntimeMain({
      codexProfiles, loadCodexLogMonitor: () => makeFakeMonitorClass([]),
      getStateRuntime: () => state, updateSession: state.updateSession,
    });
    t.after(() => { runtime.cleanup(); state.cleanup(); });
    runtime.startCodexLogMonitor();
    const monitor = runtime.getCodexMonitors().get("company");
    const rawId = "codex:aaaaaaaa-1111-4111-8111-111111111111";
    const { sessionId } = codexProfileIdentity(rawId, codexProfiles[1]);
    const transcriptPath = path.join(companyHome, "sessions", "rollout.jsonl");
    const turn = { turnId: "A", transcriptPath };
    monitor.emit(rawId, "thinking", "event_msg:task_started", {
      ...turn, sourcePid: 42, agentPid: 42, codexOriginator: "Codex Desktop",
    });
    alive = false;
    state.cleanStaleSessions();
    assert.equal(state.sessions.has(sessionId), false);
    assert.equal(state.hasRecoverableCodexProcessExit(sessionId, turn), true);
    const refreshed = [];
    for (const [profileId, activeMonitor] of runtime.getCodexMonitors()) {
      activeMonitor.refreshSubagentsOfParent = (raw) => refreshed.push([profileId, raw]);
    }
    monitor.options.onActivity(rawId, "thinking", "event_msg:agent_reasoning", {
      ...turn, recapOccurredAt: Date.now(),
    });
    const entry = state.buildSessionSnapshot().sessions.find((session) => session.id === sessionId);
    assert.equal(entry?.codexProfileId, "company");
    assert.equal(entry.codexProfileLabel, "Company");
    assert.equal(entry.canFocus, false);
    assert.deepEqual(refreshed, [["company", rawId]]);
  });

  it("PR #1196 follow-up: delegated activity and terminals stay with the owning profile", (t) => {
    const home = path.join(os.tmpdir(), "clawd-codex-child-profiles");
    const codexProfiles = normalizeCodexProfileConfig({
      profiles: [{ id: "company", label: "Company", home: path.join(home, "company") }],
    }, { home, env: {} });
    const { state } = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      codexProfiles, loadCodexLogMonitor: () => makeFakeMonitorClass([]),
      getStateRuntime: () => state, updateSession: state.updateSession,
    });
    t.after(() => { runtime.cleanup(); state.cleanup(); });
    runtime.startCodexLogMonitor();
    const monitors = runtime.getCodexMonitors();
    const parent = "codex:aaaaaaaa-1111-4111-8111-111111111111";
    const child = "codex:bbbbbbbb-1111-4111-8111-111111111111";
    const identity = (raw, profile) => codexProfileIdentity(raw, profile).sessionId;
    const count = (profile) => state.buildSessionSnapshot().sessions
      .find((entry) => entry.id === identity(parent, profile))?.activeSubagentCount || 0;
    const childStart = (profile, turnId) => monitors.get(profile.id).options.onSubagentActivity(parent, {
      phase: "start", childId: child, turnId, occurredAt: Date.now(),
    });
    const childHook = (profile, event, turnId) => runtime.updateSessionFromServer(
      identity(child, profile), event === "UserPromptSubmit" ? "thinking" : "idle", event, {
        agentId: "codex", hookSource: "codex-official", profileId: "local", rawSessionId: child,
        codexProfileId: profile.id, headless: true, turnId,
      });
    const calls = [];
    for (const [id, monitor] of monitors) {
      monitor.endSubagentTurn = (...args) => calls.push([id, "turn", ...args]);
      monitor.endSubagent = (raw) => calls.push([id, "child", raw]);
      monitor.endSubagentsOfParent = (raw) => calls.push([id, "parent", raw]);
    }
    const [personal, company] = codexProfiles;
    childStart(personal, "child");
    childStart(company, "child");
    childHook(company, "SessionEnd", "child");
    for (const profile of codexProfiles) {
      monitors.get(profile.id).emit(parent, "thinking", "event_msg:task_started", { turnId: "parent" });
    }
    assert.equal(count(personal), 1, "ending a child cannot remove another profile's pending child");
    assert.equal(count(company), 0);
    assert.deepEqual(calls.splice(0), [["company", "child", child], ["company", "parent", child]]);

    childHook(company, "UserPromptSubmit", "next");
    childHook(company, "Stop", "next");
    childStart(company, "next");
    assert.equal(count(company), 0, "the hook and rollout use the same child turn fence");
    assert.deepEqual(calls.splice(0), [["company", "turn", child, "next"], ["company", "turn", child, "next"]]);

    childStart(company, "new");
    assert.equal(count(company), 1);
    childHook(company, "SessionEnd", "new");
    assert.equal(count(company), 0);
    assert.equal(count(personal), 1, "ending a child cannot remove another profile's visible child");
  });

  it("PR #1196 follow-up: archive evidence revokes only the owning Codex profile's retired turn", (t) => {
    const home = path.join(os.tmpdir(), "clawd-codex-retired-archive-profiles");
    const codexProfiles = normalizeCodexProfileConfig({
      profiles: [{ id: "company", label: "Company", home: path.join(home, "company") }],
    }, { home, env: {} });
    let alive = true;
    const { state } = makeRealStateHarness({ ctxOverrides: {
      processKill: () => {
        if (alive) return true;
        throw Object.assign(new Error("synthetic process exit"), { code: "ESRCH" });
      },
    } });
    const runtime = createAgentRuntimeMain({
      codexProfiles, loadCodexLogMonitor: () => makeFakeMonitorClass([]),
      getStateRuntime: () => state, updateSession: state.updateSession,
      loadCodexArchiveTracker: () => (options) => options,
    });
    t.after(() => { runtime.cleanup(); state.cleanup(); });
    runtime.startCodexLogMonitor();
    const [personal, company] = codexProfiles;
    const sharedId = "aaaaaaaa-1111-4111-8111-111111111111";
    const companyOnlyId = "bbbbbbbb-1111-4111-8111-111111111111";
    const start = (profile, id) => {
      const rawId = `codex:${id}`;
      const transcriptPath = path.join(profile.home, "sessions", `rollout-${id}.jsonl`);
      const monitor = runtime.getCodexMonitors().get(profile.id);
      monitor.emit(rawId, "thinking", "event_msg:task_started", {
        turnId: "A", transcriptPath, agentPid: 42, sourcePid: 42,
      });
      return { monitor, rawId, transcriptPath, turnId: "A", ...codexProfileIdentity(rawId, profile) };
    };
    const personalTurn = start(personal, sharedId);
    const companyTurn = start(company, sharedId);
    start(company, companyOnlyId);
    alive = false;
    state.cleanStaleSessions();
    assert.equal(state.sessions.size, 0);
    const trackers = runtime.getCodexArchiveTrackers();
    assert.deepEqual(trackers.get("default").getLiveCandidateIds(), [sharedId]);
    assert.deepEqual(new Set(trackers.get("company").getLiveCandidateIds()), new Set([sharedId, companyOnlyId]));

    assert.equal(trackers.get("company").onArchiveConfirmed(sharedId), true);
    assert.equal(state.hasRecoverableCodexProcessExit(companyTurn.sessionId, companyTurn), false);
    assert.equal(runtime.getCodexTurnFenceSnapshot(companyTurn.sessionId), null);
    assert.equal(state.hasRecoverableCodexProcessExit(personalTurn.sessionId, personalTurn), true);
    assert.equal(runtime.getCodexTurnFenceSnapshot(personalTurn.sessionId)?.currentTurnId, "A");
    for (const turn of [companyTurn, personalTurn]) {
      turn.monitor.options.onActivity(turn.rawId, "thinking", "event_msg:agent_reasoning", {
        turnId: turn.turnId, transcriptPath: turn.transcriptPath, recapOccurredAt: Date.now(),
      });
    }
    assert.equal(state.sessions.has(companyTurn.sessionId), false);
    assert.equal(state.sessions.has(personalTurn.sessionId), true);
  });

  it("PR #1196 follow-up: the default archive tracker resolves a relative CODEX_HOME itself", (t) => {
    const home = path.join(os.tmpdir(), "clawd-codex-archive-home");
    const env = { CODEX_HOME: " codex-dev " };
    const codexProfiles = normalizeCodexProfileConfig({
      profiles: [{ id: "company", label: "Company", home: path.join(home, "company") }],
    }, { home, env });
    const createTracker = require("../src/codex-archive-tracker");
    for (const override of [undefined, path.join(home, "override")]) {
      const inputs = [];
      const runtime = createAgentRuntimeMain({
        codexProfiles,
        loadCodexArchiveTracker: () => (options) => {
          inputs.push(options);
          return { codexHome: createTracker(options).codexHome };
        },
        codexArchiveOptions: {
          resolveCodexHome: () => createTracker.resolveCodexHome(env, () => home),
          ...(override ? { codexHome: override } : {}),
        },
      });
      t.after(runtime.cleanup);
      assert.equal(runtime.startCodexArchiveTracker().codexHome, override || "codex-dev");
      assert.equal(Object.hasOwn(inputs[0], "codexHome"), override !== undefined);
      assert.equal(inputs[1].codexHome, codexProfiles[1].home);
    }
  });

  it("retires archived sessions only from the owning local Codex profile", () => {
    const instances = [];
    const archiveTrackers = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const harness = makeRealStateHarness();
    const home = path.join(os.tmpdir(), "clawd-codex-archive-profiles");
    const personalHome = path.join(home, ".codex");
    const companyHome = path.join(home, "company-codex");
    const codexProfiles = normalizeCodexProfileConfig({
      profiles: [{ id: "company", label: "Company", home: companyHome }],
    }, { home, env: {} });
    const runtime = createAgentRuntimeMain({
      codexProfiles,
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      loadCodexArchiveTracker: () => (options) => {
        const tracker = {
          ...options,
          start() {},
          stop() {},
          isArchived: () => false,
          confirm: (rawSessionId) => options.onArchiveConfirmed(rawSessionId),
        };
        archiveTrackers.push(tracker);
        return tracker;
      },
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    try {
      runtime.startCodexLogMonitor();
      const rawSessionId = "codex:shared-archive-id";
      const personalKey = localSessionKey(rawSessionId);
      const companyIdentity = codexProfileIdentity(rawSessionId, codexProfiles[1]);
      const update = (sessionId, profile) => runtime.updateSessionFromServer(
        sessionId,
        "working",
        "UserPromptSubmit",
        {
          agentId: "codex",
          hookSource: "codex-official",
          profileId: "local",
          rawSessionId,
          transcriptPath: profile.id === "default"
            ? path.join(personalHome, "sessions", "personal.jsonl")
            : path.join(companyHome, "sessions", "company.jsonl"),
          ...(profile.id === "default"
            ? {}
            : { codexProfileId: profile.id, codexProfileLabel: profile.label }),
        }
      );
      update(personalKey, codexProfiles[0]);
      update(companyIdentity.sessionId, codexProfiles[1]);
      assert.ok(harness.state.sessions.has(personalKey));
      assert.ok(harness.state.sessions.has(companyIdentity.sessionId));

      const companyTracker = archiveTrackers.find((tracker) => tracker.codexHome === codexProfiles[1].home);
      companyTracker.confirm("shared-archive-id");
      assert.ok(harness.state.sessions.has(personalKey));
      assert.equal(harness.state.sessions.has(companyIdentity.sessionId), false);
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("marks official Codex sessions and suppresses covered JSONL events until the TTL expires", () => {
    let currentTime = 1000;
    const updates = [];
    const runtime = createAgentRuntimeMain({
      now: () => currentTime,
      updateSession: (...args) => updates.push(args),
      codexSubagentClassifier: {},
    });

    runtime.updateSessionFromServer("codex-1", "working", "event_msg:task_started", {
      agentId: "codex",
      hookSource: "codex-official",
    });

    assert.deepStrictEqual(updates, [[
      "codex-1",
      "working",
      "event_msg:task_started",
      { agentId: "codex", hookSource: "codex-official" },
    ]]);
    assert.equal(
      runtime.shouldSuppressCodexLogEvent("codex-1", "working", "event_msg:guardian_assessment"),
      true
    );
    assert.equal(
      runtime.shouldSuppressCodexLogEvent("codex-1", "working", "event_msg:context_compacted"),
      false
    );

    currentTime += createAgentRuntimeMain.CODEX_OFFICIAL_LOG_SUPPRESS_TTL_MS + 1;
    assert.equal(
      runtime.shouldSuppressCodexLogEvent("codex-1", "working", "event_msg:guardian_assessment"),
      false
    );
  });

  it("lets a live compaction item reach a session with recent official hooks", () => {
    const CodexLogMonitor = require("../agents/codex-log-monitor");
    const codexConfig = require("../agents/codex");
    class ManualCodexLogMonitor extends CodexLogMonitor {
      start() {} // Exercise the production parser without a background poller.
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-codex-compaction-runtime-"));
    const fileName = "rollout-2026-03-25T15-10-51-019d23d4-f1a9-7633-b9c7-758327137228.jsonl";
    const filePath = path.join(dir, fileName);
    const sessionId = localSessionKey("codex:019d23d4-f1a9-7633-b9c7-758327137228");
    const turnId = "turn-compaction";
    const updates = [];
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => ManualCodexLogMonitor,
      loadCodexAgent: () => ({
        ...codexConfig,
        logConfig: { ...codexConfig.logConfig, sessionDir: dir },
      }),
      updateSession: (...args) => updates.push(args),
    });
    try {
      runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", {
        agentId: "codex", hookSource: "codex-official", turnId,
      });
      runtime.updateSessionFromServer(sessionId, "working", "PreToolUse", {
        agentId: "codex", hookSource: "codex-official", turnId,
      });
      updates.length = 0;
      const monitor = runtime.startCodexLogMonitor();
      monitor._findCodexWriterPid = () => null;
      fs.writeFileSync(filePath, [
        { type: "event_msg", payload: { type: "task_started", turn_id: turnId } },
        { type: "response_item", payload: { type: "function_call", name: "shell_command" } },
      ].map((record) => JSON.stringify(record)).join("\n") + "\n");
      monitor._pollFile(filePath, fileName);
      assert.deepStrictEqual(updates, [], "covered hook events must still be suppressed");

      fs.appendFileSync(filePath, JSON.stringify({
        type: "event_msg",
        payload: {
          type: "item_completed", turn_id: turnId,
          item: { type: "ContextCompaction", id: "compaction-1" },
        },
      }) + "\n");
      monitor._pollFile(filePath, fileName);
      assert.strictEqual(updates.length, 1);
      assert.deepStrictEqual(updates[0].slice(0, 3), [
        sessionId, "sweeping", "event_msg:context_compacted",
      ]);
      assert.strictEqual(updates[0][3].recapDedupeId, turnId);
    } finally {
      runtime.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records privacy-safe local cross-channel turn identity diagnostics", () => {
    const instances = [];
    const debugLines = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      isAgentEnabled: () => true,
      updateSession: () => {},
      debugLog: (line) => debugLines.push(line),
      codexSubagentClassifier: {},
    });
    const monitor = runtime.startCodexLogMonitor();
    const sessionId = localSessionKey("codex:abc");
    const turnId = "019fffff-1111-7777-8888-123456789abc";

    runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", {
      agentId: "codex",
      hookSource: "codex-official",
      profileId: "local",
      turnId,
    });
    monitor.emit("codex:abc", "thinking", "event_msg:task_started", { turnId });
    runtime.updateSessionFromServer(sessionId, "idle", "Stop", {
      agentId: "codex",
      hookSource: "codex-official",
      profileId: "remote-box",
      turnId: "must-not-log",
    });

    const digest = digestCodexTurnId(turnId);
    assert.deepStrictEqual(debugLines, [
      `codex-turn-id sid=${sessionId} source=official event=UserPromptSubmit turn=${digest}`,
      `codex-turn-id sid=${sessionId} source=jsonl event=event_msg:task_started turn=${digest}`,
    ]);
    assert.strictEqual(debugLines.some((line) => line.includes(turnId)), false);
  });

  it("routes suppressed JSONL context through no-lifecycle session metadata", () => {
    let currentTime = 1000;
    const instances = [];
    const calls = [];
    const metadataCalls = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const runtime = createAgentRuntimeMain({
      now: () => currentTime,
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      isAgentEnabled: (agentId) => agentId === "codex",
      updateSession: (...args) => calls.push(["update", ...args]),
      getStateRuntime: () => ({
        updateSessionMetadata: (...args) => metadataCalls.push(args),
      }),
      clearCodexNotifyBubbles: (...args) => calls.push(["clear", ...args]),
      codexSubagentClassifier: {},
    });
    const monitor = runtime.startCodexLogMonitor();

    runtime.updateSessionFromServer(localSessionKey("codex:abc"), "working", "UserPromptSubmit", {
      agentId: "codex",
      hookSource: "codex-official",
    });

    monitor.emit("codex:abc", "idle", "event_msg:task_complete", {
      cwd: "D:\\repo",
      contextUsage: {
        used: 49961,
        limit: 258400,
        percent: 19,
        source: "codex",
      },
    });

    assert.deepStrictEqual(calls, [
      ["update", localSessionKey("codex:abc"), "working", "UserPromptSubmit", {
        agentId: "codex",
        hookSource: "codex-official",
      }],
    ]);
    assert.deepStrictEqual(metadataCalls, [[
      localSessionKey("codex:abc"),
      {
        contextUsage: {
          used: 49961,
          limit: 258400,
          percent: 19,
          source: "codex",
        },
      },
    ]]);
  });

  it("routes Codex user-input monitor callbacks to a passive card and transient state", () => {
    const instances = [];
    const calls = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      isAgentEnabled: () => true,
      codexSubagentClassifier: {},
      getStateRuntime: () => ({
        touchSessionActivity: (...args) => {
          calls.push(["touch", ...args]);
          return true;
        },
      }),
      updateSession: (...args) => calls.push(["update", ...args]),
      showCodexUserInputBubble: (input) => { calls.push(["show", input]); return true; },
      clearCodexUserInputBubbles: (...args) => calls.push(["clear", ...args]),
    });
    const monitor = runtime.startCodexLogMonitor();
    const request = {
      callId: "call_1",
      questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }],
      autoResolutionMs: null,
    };
    const extra = {
      cwd: "/repo",
      sourcePid: 42,
      agentPid: 42,
      turnId: "live-question-turn",
      recapOccurredAt: Date.now(),
      headless: false,
      contextUsage: { used: 10, limit: 100, percent: 10, source: "codex" },
    };

    monitor.options.onUserInputRequest("codex:s1", request, extra);
    monitor.options.onUserInputResolved("codex:s1", "call_1", {
      source: "function-call-output", turnId: extra.turnId, recapOccurredAt: extra.recapOccurredAt,
    });

    const expectedTouch = [
      "touch",
      localSessionKey("codex:s1"),
      {
        agentId: "codex",
        profileId: "local",
        localOnly: true,
        reviveIdle: true,
      },
    ];
    assert.deepStrictEqual(calls[0], expectedTouch);
    assert.deepStrictEqual(calls[1], ["show", {
      sessionId: localSessionKey("codex:s1"),
      callId: "call_1",
      questions: request.questions,
      autoResolutionMs: null,
      ...extra,
    }]);
    assert.strictEqual(calls[2][0], "update");
    assert.strictEqual(calls[2][2], "notification");
    assert.strictEqual(calls[2][3], "CodexUserInputRequest");
    assert.strictEqual(calls[2][4].profileId, "local");
    assert.strictEqual(calls[2][4].rawSessionId, "codex:s1");
    assert.strictEqual(calls[2][4].transientPermissionEvent, true);
    assert.strictEqual(calls[2][4].recapSuppressed, true);
    assert.deepStrictEqual(calls[3], expectedTouch);
    assert.deepStrictEqual(calls[4], [
      "clear",
      localSessionKey("codex:s1"),
      "call_1",
      "codex-user-input-resolved",
    ]);

    // turn_aborted/task_complete use the same card callback for passive
    // cleanup, but must not refresh or revive lifecycle activity.
    monitor.options.onUserInputResolved("codex:s1", "call_2", {
      source: "turn-terminal",
      reason: "turn-aborted",
    });
    assert.deepStrictEqual(calls[5], [
      "clear",
      localSessionKey("codex:s1"),
      "call_2",
      "codex-user-input-resolved",
    ]);
  });

  it("issue #1103: official hooks suppress lifecycle but allow title refresh", () => {
    const instances = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
      clearCodexNotifyBubbles: () => assert.fail("a title cannot clear a bubble"),
      codexSubagentClassifier: {},
    });
    try {
      const monitor = runtime.startCodexLogMonitor();
      const sid = localSessionKey("codex:title-refresh");
      harness.state.updateSession(sid, "working", "UserPromptSubmit", {
        agentId: "codex", rawSessionId: "codex:title-refresh", profileId: "local", cwd: "/projects/title-fixture",
      });
      const session = harness.state.sessions.get(sid);
      session.updatedAt = 1000; // Detect accidental lifecycle updates.
      session.metadataUpdatedAt = 777;
      const inspect = () => {
        const current = harness.state.sessions.get(sid);
        return { at: current.updatedAt, state: current.state, metadataAt: current.metadataUpdatedAt,
          events: JSON.stringify(current.recentEvents), soundCount: harness.sounds.length, stateCount: harness.stateChanges.length };
      };
      const before = inspect();
      const broadcastCount = harness.snapshots.length;
      runtime.markCodexOfficialHookSession(sid);
      monitor.emit("codex:title-refresh", "thinking", "event_msg:task_started", {});
      assert.deepStrictEqual(inspect(), before);
      assert.strictEqual(harness.snapshots.length, broadcastCount);
      monitor.emit("codex:title-refresh", null, "session_index:title", { sessionTitle: "Arrived title" });
      assert.strictEqual(harness.state.sessions.get(sid).sessionTitle, "Arrived title");
      assert.ok(harness.snapshots.length > broadcastCount);
      assert.strictEqual(harness.snapshots.at(-1).sessions.find(s => s.id === sid).displayTitle, "Arrived title");
      assert.deepStrictEqual(inspect(), before);
      monitor.emit("codex:absent-title", null, "session_index:title", { sessionTitle: "Absent" });
      assert.strictEqual(harness.state.sessions.size, 1);
      const foreign = localSessionKey("codex:foreign-agent");
      harness.state.updateSession(foreign, "working", "Test", { agentId: "claude-code", sessionTitle: "Keep foreign" });
      monitor.emit("codex:foreign-agent", null, "session_index:title", { sessionTitle: "Wrong owner" });
      assert.strictEqual(harness.state.sessions.get(foreign).sessionTitle, "Keep foreign");
    } finally {
      runtime.cleanup();harness.state.cleanup();
    }
  });

  for (const [label, foreignSource] of [
    ["WSL host", { host: "wsl:Ubuntu", wslDistro: "Ubuntu" }],
    ["WSL marker only", { wslDistro: "Ubuntu" }],
    ["local-profile remote host", { host: "manual-remote" }],
  ]) {
    it(`issue #1103: ignores local index titles for a ${label} session`, () => {
      const harness = makeRealStateHarness();
      const runtime = createAgentRuntimeMain({
        loadCodexLogMonitor: () => makeFakeMonitorClass([]),
        loadCodexAgent: () => ({ id: "codex" }),
        isAgentEnabled: () => true,
        getStateRuntime: () => harness.state,
        updateSession: (...args) => harness.state.updateSession(...args),
        codexSubagentClassifier: {},
      });
      try {
        const rawSessionId = "codex:foreign-title";
        const sid = localSessionKey(rawSessionId);
        harness.state.updateSession(sid, "working", "UserPromptSubmit", {
          agentId: "codex", rawSessionId, profileId: "local", sessionTitle: "Keep foreign", ...foreignSource,
        });
        const broadcastCount = harness.snapshots.length;
        runtime.startCodexLogMonitor().emit(rawSessionId, null, "session_index:title", { sessionTitle: "Local title" });
        assert.strictEqual(harness.state.sessions.get(sid).sessionTitle, "Keep foreign");
        assert.strictEqual(harness.snapshots.length, broadcastCount);
      } finally {
        runtime.cleanup();
        harness.state.cleanup();
      }
    });
  }

  it("handles JSONL token_count as metadata without clearing bubbles or changing state", () => {
    const instances = [];
    const calls = [];
    const metadataCalls = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      isAgentEnabled: (agentId) => agentId === "codex",
      updateSession: (...args) => calls.push(["update", ...args]),
      getStateRuntime: () => ({
        updateSessionMetadata: (...args) => metadataCalls.push(args),
      }),
      clearCodexNotifyBubbles: (...args) => calls.push(["clear", ...args]),
      codexSubagentClassifier: {},
    });
    const monitor = runtime.startCodexLogMonitor();

    monitor.emit("codex:abc", "working", "event_msg:token_count", {
      cwd: "D:\\repo",
      contextUsage: {
        used: 23959,
        limit: 258400,
        percent: 9,
        source: "codex",
      },
    });

    assert.deepStrictEqual(calls, []);
    assert.deepStrictEqual(metadataCalls, [[
      localSessionKey("codex:abc"),
      {
        contextUsage: {
          used: 23959,
          limit: 258400,
          percent: 9,
          source: "codex",
        },
      },
    ]]);
  });

  it("routes JSONL generic and Spark quota to the account store, never updateSession opts", () => {
    const instances = [];
    const calls = [];
    const quotaCalls = [];
    const metadataCalls = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      isAgentEnabled: (agentId) => agentId === "codex",
      updateSession: (...args) => calls.push(["update", ...args]),
      clearCodexNotifyBubbles: (...args) => calls.push(["clear", ...args]),
      getStateRuntime: () => ({
        updateAccountQuota: (...args) => quotaCalls.push(args),
        updateSessionMetadata: (...args) => metadataCalls.push(args),
      }),
      codexSubagentClassifier: {},
    });
    const monitor = runtime.startCodexLogMonitor();

    const codexQuota = {
      codexFiveHour: { usedPercent: 1, resetAt: 1783669570000 },
      codexWeekly: { usedPercent: 43, resetAt: 1784256370000 },
    };
    const codexSparkQuota = {
      codexWeekly: { usedPercent: 7, resetAt: 1784256370000 },
    };
    monitor.emit("codex:abc", "working", "event_msg:token_count", {
      cwd: "D:\\repo",
      contextUsage: { used: 23959, limit: 258400, percent: 9, source: "codex" },
      codexQuota,
      codexSparkQuota,
    });
    // Quota-only refresh (no contextUsage): must not enter the updateSession
    // lifecycle machine at all, only feed the store.
    monitor.emit("codex:abc", "working", "event_msg:token_count", { codexSparkQuota });

    // updateSession must never see account quota in its opts.
    for (const call of calls) {
      if (call[0] !== "update") continue;
      assert.strictEqual(Object.prototype.hasOwnProperty.call(call[4], "codexQuota"), false);
      assert.strictEqual(Object.prototype.hasOwnProperty.call(call[4], "codexSparkQuota"), false);
    }
    assert.strictEqual(calls.filter((c) => c[0] === "update").length, 0);
    assert.deepStrictEqual(metadataCalls, [[
      localSessionKey("codex:abc"),
      { contextUsage: { used: 23959, limit: 258400, percent: 9, source: "codex" } },
    ]]);
    // Local monitor reports as the local source (null host).
    assert.deepStrictEqual(quotaCalls, [
      [null, { codexQuota, codexSparkQuota }],
      [null, { codexSparkQuota }],
    ]);
  });

  it("captures Ghostty terminal id for foreground session-start events", () => {
    const updates = [];
    const focusUpdates = [];
    const captures = [];
    const runtime = createAgentRuntimeMain({
      updateSession: (...args) => updates.push(args),
      getStateRuntime: () => ({
        updateSessionFocusMetadata: (...args) => focusUpdates.push(args),
      }),
      captureGhosttyTerminalId: (request, callback) => {
        captures.push(request);
        callback("ghostty-term-42");
        return true;
      },
      codexSubagentClassifier: {},
    });

    runtime.updateSessionFromServer("sid", "thinking", "UserPromptSubmit", {
      agentId: "claude-code",
      sourcePid: 1234,
      cwd: "/repo",
    });
    runtime.updateSessionFromServer("remote", "thinking", "UserPromptSubmit", {
      agentId: "claude-code",
      sourcePid: 1235,
      host: "remote-box",
    });
    runtime.updateSessionFromServer("tool", "working", "PreToolUse", {
      agentId: "claude-code",
      sourcePid: 1236,
    });

    assert.deepStrictEqual(updates.map((call) => call[0]), ["sid", "remote", "tool"]);
    assert.deepStrictEqual(captures, [{ sourcePid: 1234, cwd: "/repo" }]);
    assert.deepStrictEqual(focusUpdates, [["sid", {
      sourcePid: 1234,
      ghosttyTerminalId: "ghostty-term-42",
    }]]);
  });

  it("maps Codex JSONL monitor state callbacks through the main runtime effects", () => {
    const instances = [];
    const calls = [];
    const classifier = { classify: () => null };
    const FakeMonitor = makeFakeMonitorClass(instances);
    const home = path.join(os.tmpdir(), "clawd-codex-jsonl-callbacks");
    const codexProfiles = normalizeCodexProfileConfig(null, {
      home,
      env: {},
    });
    const runtime = createAgentRuntimeMain({
      codexProfiles,
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: classifier,
      isAgentEnabled: (agentId) => agentId === "codex",
      updateSession: (...args) => calls.push(["update", ...args]),
      clearCodexNotifyBubbles: (...args) => calls.push(["clear", ...args]),
    });

    const monitor = runtime.startCodexLogMonitor();

    assert.equal(monitor, instances[0]);
    assert.equal(monitor.started, 1);
    assert.equal(monitor.agent.id, "codex");
    assert.equal(monitor.agent.logConfig.sessionDir, path.join(home, ".codex", "sessions"));
    assert.notEqual(monitor.options.classifier, classifier);

    monitor.emit("sid", "working", "response_item:web_search_call", {
      cwd: "D:\\repo",
      sessionTitle: "Run tests",
      headless: true,
    });

    assert.deepStrictEqual(calls, [
      ["clear", localSessionKey("sid"), "codex-state-transition:working"],
      ["update", localSessionKey("sid"), "working", "response_item:web_search_call", {
        cwd: "D:\\repo",
        agentId: "codex",
        sessionTitle: "Run tests",
        recapIsSubagent: true,
        recapSuppressed: true,
        headless: true,
        profileId: "local",
        rawSessionId: "sid",
      }],
    ]);
  });

  it("records late WebSearch boundaries without reviving an officially completed turn", () => {
    const instances = [];
    const updates = [];
    const recapOnly = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: (agentId) => agentId === "codex",
      getStateRuntime: () => ({
        recordRecapEventOnly: (input) => { recapOnly.push(input); return true; },
      }),
      updateSession: (...args) => updates.push(args),
    });
    const monitor = runtime.startCodexLogMonitor();
    const sessionId = localSessionKey("sid");
    const officialOptions = {
      agentId: "codex",
      hookSource: "codex-official",
      profileId: "local",
      rawSessionId: "sid",
      turnId: "turn-web",
    };
    runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", officialOptions);
    runtime.updateSessionFromServer(sessionId, "attention", "Stop", officialOptions);

    monitor.emit("sid", "working", "response_item:function_call", {
      turnId: "turn-web",
      recapOccurredAt: 1234,
      recapIsWebSearch: true,
      toolUseId: "search-1",
    });
    monitor.emit("sid", "working", "response_item:web_search_call", {
      turnId: "turn-web",
      recapOccurredAt: 1235,
      toolUseId: "search-1",
    });
    monitor.emit("sid", "working", "response_item:function_call", {
      turnId: "turn-web",
      recapOccurredAt: 1236,
      toolUseId: "shell-1",
    });

    const idlessSessionId = localSessionKey("sid-idless");
    const idlessOfficialOptions = {
      agentId: "codex",
      hookSource: "codex-official",
      profileId: "local",
      rawSessionId: "sid-idless",
      turnId: null,
    };
    runtime.updateSessionFromServer(
      idlessSessionId,
      "thinking",
      "UserPromptSubmit",
      idlessOfficialOptions
    );
    runtime.updateSessionFromServer(
      idlessSessionId,
      "attention",
      "Stop",
      idlessOfficialOptions
    );
    monitor.emit("sid-idless", "working", "response_item:function_call", {
      recapOccurredAt: 2234,
      recapIsWebSearch: true,
      toolUseId: "search-idless",
    });
    monitor.emit("sid-idless", "working", "response_item:web_search_call", {
      recapOccurredAt: 2235,
      toolUseId: "search-idless",
    });

    assert.deepStrictEqual(updates.map((call) => call[2]), [
      "UserPromptSubmit",
      "Stop",
      "UserPromptSubmit",
      "Stop",
    ]);
    assert.deepStrictEqual(recapOnly.map((input) => [input.event, input.toolUseId]), [
      ["response_item:function_call", "search-1"],
      ["response_item:web_search_call", "search-1"],
      ["response_item:function_call", "search-idless"],
      ["response_item:web_search_call", "search-idless"],
    ]);
    assert.ok(recapOnly.every((input) => !Object.hasOwn(input, "recapIsWebSearch")));
  });

  it("scopes late WebSearch-only recaps to their owning local Codex profile", () => {
    const instances = [];
    const recaps = [];
    const home = path.join(os.tmpdir(), "clawd-codex-late-search-profiles");
    const profiles = normalizeCodexProfileConfig({
      profiles: [{ id: "company", label: "Company", home: path.join(home, "company") }],
    }, { home, env: {} });
    const runtime = createAgentRuntimeMain({
      codexProfiles: profiles,
      loadCodexLogMonitor: () => makeFakeMonitorClass(instances),
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => ({
        recordRecapEventOnly: (recap) => { recaps.push(recap); return true; },
      }),
      updateSession: () => {},
    });
    try {
      runtime.startCodexLogMonitor();
      assert.equal(instances.length, 2);
      const rawSessionId = "codex:shared-websearch";
      profiles.forEach((profile, index) => {
        const identity = codexProfileIdentity(rawSessionId, profile);
        const options = {
          agentId: "codex",
          hookSource: "codex-official",
          profileId: "local",
          rawSessionId,
          codexProfileId: profile.id,
          turnId: "same-turn",
        };
        runtime.updateSessionFromServer(identity.sessionId, "thinking", "UserPromptSubmit", options);
        runtime.updateSessionFromServer(identity.sessionId, "attention", "Stop", options);
        instances[index].emit(rawSessionId, "working", "response_item:web_search_call", {
          turnId: "same-turn",
          recapOccurredAt: 1234,
          toolUseId: "same-websearch-call",
        });
      });
      assert.deepEqual(recaps.map((entry) => entry.codexProfileId), [null, "company"]);
      assert.equal(recaps[0].rawSessionId, recaps[1].rawSessionId);
      assert.equal(recaps[0].toolUseId, recaps[1].toolUseId);
      assert.notEqual(recaps[0].sessionId, recaps[1].sessionId);
    } finally {
      runtime.cleanup();
    }
  });

  it("shares canonical classifier identity from local JSONL to official hooks without leaking to remote profiles", () => {
    const instances = [];
    const classifier = new CodexSubagentClassifier();
    const FakeMonitor = makeFakeMonitorClass(instances);
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: classifier,
      isAgentEnabled: () => false,
    });
    const monitor = runtime.startCodexLogMonitor();
    const rawSessionId = "codex:shared";
    const localId = localSessionKey(rawSessionId);
    const remoteId = makeSessionKey({ profileId: "profile-a", rawSessionId });

    assert.strictEqual(monitor.options.classifier.registerSession(rawSessionId, {
      sessionMeta: { source: { subagent: { thread_spawn: { agent_role: "explorer" } } } },
    }), "subagent");
    assert.strictEqual(classifier.classify(localId), "subagent");

    const payload = {
      agent_id: "codex",
      hook_source: "codex-official",
      event: "Stop",
      session_id: rawSessionId,
    };
    assert.deepStrictEqual(
      resolveCodexOfficialHookState(payload, "idle", new Map(), classifier, localId),
      { state: "idle", drop: false, headless: true }
    );
    assert.deepStrictEqual(
      resolveCodexOfficialHookState(payload, "idle", new Map(), classifier, remoteId),
      { state: "idle", drop: false }
    );
  });

  for (const start of ["startCodexLogMonitor", "startMonitorForAgent"]) {
    it(`PR #1196 follow-up: ${start} isolates a failing Codex scan and starts the archive trackers`, (t) => {
      const home = path.join(os.tmpdir(), "clawd-codex-start-isolation");
      const codexProfiles = normalizeCodexProfileConfig({
        profiles: [{ id: "company", label: "Company", home: path.join(home, "company") }],
      }, { home, env: {} });
      const started = [];
      const warnings = [];
      let archivesStarted = 0;
      class Monitor {
        constructor(agent) { this.dir = agent.logConfig.sessionDir; }
        start() {
          started.push(this.dir);
          if (this.dir === path.join(codexProfiles[0].home, "sessions")) throw new Error("scan failed");
        }
        stop() {}
      }
      const runtime = createAgentRuntimeMain({
        codexProfiles,
        loadCodexLogMonitor: () => Monitor,
        loadCodexArchiveTracker: () => () => ({ start: () => archivesStarted++ }),
        logWarn: (...args) => warnings.push(args.join(" ")),
      });
      t.after(runtime.cleanup);
      assert.doesNotThrow(() => runtime[start]("codex"));
      assert.deepEqual(started, codexProfiles.map((profile) => path.join(profile.home, "sessions")));
      assert.equal(archivesStarted, 2);
      assert.match(warnings[0], /Codex.*scan failed/);
    });
  }

  it("PR #1196 follow-up: enabling Codex retries profiles that failed to construct", (t) => {
    const home = path.join(os.tmpdir(), "clawd-codex-construction-retry");
    const codexProfiles = normalizeCodexProfileConfig({
      profiles: [{ id: "company", label: "Company", home: path.join(home, "company") }],
    }, { home, env: {} });
    const instances = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    let attempts = 0;
    const runtime = createAgentRuntimeMain({
      codexProfiles,
      loadCodexLogMonitor: () => {
        if (++attempts === 1) throw new Error("load failed");
        return FakeMonitor;
      },
      logWarn: () => {},
    });
    t.after(runtime.cleanup);
    runtime.startCodexLogMonitor();
    const company = runtime.getCodexMonitors().get("company");
    assert.ok(company);
    assert.equal(runtime.getCodexMonitors().has("default"), false);
    runtime.stopMonitorForAgent("codex");
    runtime.startMonitorForAgent("codex");
    assert.equal(runtime.getCodexMonitors().get("default")?.started, 1);
    assert.equal(runtime.getCodexMonitors().get("company"), company);
    assert.equal(company.started, 2);
  });

  it("starts and stops the Codex monitor through agent gate hooks and cleanup", () => {
    const instances = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => false,
    });

    const monitor = runtime.startCodexLogMonitor();

    assert.equal(monitor.started, 0);
    runtime.startMonitorForAgent("claude-code");
    runtime.stopMonitorForAgent("claude-code");
    assert.equal(monitor.started, 0);
    assert.equal(monitor.stopped, 0);

    runtime.startMonitorForAgent("codex");
    runtime.stopMonitorForAgent("codex");
    runtime.cleanup();

    assert.equal(monitor.started, 1);
    assert.equal(monitor.stopped, 2);
  });

  it("delegates integration repair and sync calls to the server when available", () => {
    const calls = [];
    const runtime = createAgentRuntimeMain({
      codexSubagentClassifier: {},
      getServer: () => ({
        syncIntegrationForAgent: (agentId) => {
          calls.push(["sync", agentId]);
          return "synced";
        },
        repairIntegrationForAgent: (agentId, options) => {
          calls.push(["repair", agentId, options]);
          return "repaired";
        },
        stopIntegrationForAgent: (agentId) => {
          calls.push(["stop", agentId]);
          return "stopped";
        },
      }),
    });
    const missingServerRuntime = createAgentRuntimeMain({
      codexSubagentClassifier: {},
      getServer: () => null,
    });

    assert.equal(runtime.syncIntegrationForAgent("codex"), "synced");
    assert.equal(runtime.repairIntegrationForAgent("codex", { force: true }), "repaired");
    assert.equal(runtime.stopIntegrationForAgent("codex"), "stopped");
    assert.deepStrictEqual(calls, [
      ["sync", "codex"],
      ["repair", "codex", { force: true }],
      ["stop", "codex"],
    ]);
    assert.equal(missingServerRuntime.syncIntegrationForAgent("codex"), false);
    assert.equal(missingServerRuntime.repairIntegrationForAgent("codex"), false);
    assert.equal(missingServerRuntime.stopIntegrationForAgent("codex"), false);
  });

  it("clears sessions and releases Kimi permission state when an agent is disabled", () => {
    const calls = [];
    const runtime = createAgentRuntimeMain({
      codexSubagentClassifier: {},
      getPermissionRuntime: () => ({
        dismissPermissionsByAgent: (agentId) => {
          calls.push(["dismiss", agentId]);
          return 3;
        },
      }),
      getStateRuntime: () => ({
        clearSessionsByAgent: (agentId) => {
          calls.push(["clear", agentId]);
          return 2;
        },
        disposeAllKimiPermissionState: () => {
          calls.push(["disposeKimi"]);
          return true;
        },
        resolveDisplayState: () => {
          calls.push(["resolve"]);
          return "idle";
        },
        getSvgOverride: (state) => `svg:${state}`,
        setState: (state, svg) => calls.push(["setState", state, svg]),
      }),
    });

    assert.equal(runtime.clearSessionsByAgent("kimi-cli"), 2);
    assert.equal(runtime.dismissPermissionsByAgent("kimi-cli"), 3);
    assert.deepStrictEqual(calls, [
      ["clear", "kimi-cli"],
      ["dismiss", "kimi-cli"],
      ["disposeKimi"],
      ["resolve"],
      ["setState", "idle", "svg:idle"],
    ]);
  });

  it("rescues a stuck local Codex turn with JSONL task_complete while suppressing other covered events", () => {
    const sessions = new Map();
    const runtime = createAgentRuntimeMain({
      codexSubagentClassifier: {},
      getStateRuntime: () => ({ sessions }),
    });

    // Official hooks were active this turn, but the official Stop never arrived,
    // so the session is still shown as working-like.
    runtime.markCodexOfficialHookSession(localSessionKey("codex:s1"));
    sessions.set(localSessionKey("codex:s1"), { agentId: "codex", state: "working" });

    // task_complete from JSONL is allowed through to close the turn (attention
    // when the turn used tools, idle when it did not).
    assert.equal(
      runtime.shouldSuppressCodexLogEvent(localSessionKey("codex:s1"), "attention", "event_msg:task_complete"),
      false
    );
    assert.equal(
      runtime.shouldSuppressCodexLogEvent(localSessionKey("codex:s1"), "idle", "event_msg:task_complete"),
      false
    );

    // Every other covered JSONL event stays suppressed under recent official hooks.
    assert.equal(
      runtime.shouldSuppressCodexLogEvent(localSessionKey("codex:s1"), "working", "event_msg:task_started"),
      true
    );
    assert.equal(
      runtime.shouldSuppressCodexLogEvent(localSessionKey("codex:s1"), "attention", "event_msg:exec_command_end"),
      true
    );
  });

  it("treats every working-like state as a rescuable local Codex turn", () => {
    const sessions = new Map();
    const runtime = createAgentRuntimeMain({
      codexSubagentClassifier: {},
      getStateRuntime: () => ({ sessions }),
    });
    runtime.markCodexOfficialHookSession("codex:s1");

    for (const workingLike of ["working", "thinking", "juggling"]) {
      sessions.set("codex:s1", { agentId: "codex", state: workingLike });
      assert.equal(
        runtime.shouldSuppressCodexLogEvent("codex:s1", "idle", "event_msg:task_complete"),
        false,
        `expected ${workingLike} session to allow the JSONL completion fallback`
      );
    }
  });

  it("keeps suppressing JSONL task_complete once the official Stop has idled the session", () => {
    const sessions = new Map();
    const runtime = createAgentRuntimeMain({
      codexSubagentClassifier: {},
      getStateRuntime: () => ({ sessions }),
    });
    runtime.markCodexOfficialHookSession("codex:s1");

    // Official Stop already closed the turn → no longer working-like.
    sessions.set(localSessionKey("codex:s1"), { agentId: "codex", state: "idle" });
    assert.equal(
      runtime.shouldSuppressCodexLogEvent("codex:s1", "attention", "event_msg:task_complete"),
      true
    );

    // A session that has moved on to a fresh non-working state is not rescued either.
    sessions.set("codex:s1", { agentId: "codex", state: "attention" });
    assert.equal(
      runtime.shouldSuppressCodexLogEvent("codex:s1", "idle", "event_msg:task_complete"),
      true
    );
  });

  it("limits the JSONL completion fallback to idle for local headless Codex sessions", () => {
    const sessions = new Map();
    const runtime = createAgentRuntimeMain({
      codexSubagentClassifier: {},
      getStateRuntime: () => ({ sessions }),
    });
    runtime.markCodexOfficialHookSession("codex:remote");
    runtime.markCodexOfficialHookSession("codex:headless");

    sessions.set("codex:remote", { agentId: "codex", state: "working", host: "ssh:example" });
    sessions.set("codex:headless", { agentId: "codex", state: "working", headless: true });

    assert.equal(
      runtime.shouldSuppressCodexLogEvent("codex:remote", "idle", "event_msg:task_complete"),
      true
    );
    assert.equal(
      runtime.shouldSuppressCodexLogEvent("codex:headless", "attention", "event_msg:task_complete"),
      true
    );
    assert.equal(
      runtime.shouldSuppressCodexLogEvent("codex:headless", "idle", "event_msg:task_complete"),
      false
    );

    sessions.get("codex:headless").state = "idle";
    assert.equal(
      runtime.shouldSuppressCodexLogEvent("codex:headless", "idle", "event_msg:task_complete"),
      true
    );
  });

  it("only rescues known local Codex sessions, and never suppresses without recent official hooks", () => {
    const sessions = new Map();
    const runtime = createAgentRuntimeMain({
      codexSubagentClassifier: {},
      getStateRuntime: () => ({ sessions }),
    });
    runtime.markCodexOfficialHookSession("codex:s1");

    // Recent official hook, but the state runtime has no entry for the session.
    assert.equal(
      runtime.shouldSuppressCodexLogEvent("codex:s1", "idle", "event_msg:task_complete"),
      true
    );

    // Recent official hook, but the session belongs to a different agent.
    sessions.set("codex:s1", { agentId: "claude-code", state: "working" });
    assert.equal(
      runtime.shouldSuppressCodexLogEvent("codex:s1", "idle", "event_msg:task_complete"),
      true
    );

    // No official hook seen for this session: JSONL is the only completion source,
    // so it must not be suppressed regardless of working-like state.
    sessions.set("codex:s2", { agentId: "codex", state: "working" });
    assert.equal(
      runtime.shouldSuppressCodexLogEvent("codex:s2", "idle", "event_msg:task_complete"),
      false
    );
  });

  it("lets the JSONL monitor close a stuck local Codex turn, then suppresses the duplicate", () => {
    const instances = [];
    const calls = [];
    const sessions = new Map();
    const FakeMonitor = makeFakeMonitorClass(instances);
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: (agentId) => agentId === "codex",
      getStateRuntime: () => ({ sessions }),
      updateSession: (...args) => calls.push(["update", ...args]),
      clearCodexNotifyBubbles: (...args) => calls.push(["clear", ...args]),
    });

    const monitor = runtime.startCodexLogMonitor();

    // Recent official hook activity + a still-working local Codex session whose
    // official Stop never arrived.
    runtime.markCodexOfficialHookSession(localSessionKey("codex:s1"));
    sessions.set(localSessionKey("codex:s1"), { agentId: "codex", state: "working" });

    monitor.emit("codex:s1", "idle", "event_msg:task_complete", {
      cwd: "D:\\repo",
      sessionTitle: "Codex turn",
    });

    assert.deepStrictEqual(calls, [
      ["clear", localSessionKey("codex:s1"), "codex-state-transition:idle"],
      ["update", localSessionKey("codex:s1"), "idle", "event_msg:task_complete", {
        cwd: "D:\\repo",
        agentId: "codex",
        sessionTitle: "Codex turn",
        recapSuppressed: true,
        headless: false,
        profileId: "local",
        rawSessionId: "codex:s1",
      }],
    ]);

    // The fallback idled the turn; a duplicate JSONL task_complete is now dropped
    // so there is no double done/celebration.
    calls.length = 0;
    sessions.set(localSessionKey("codex:s1"), { agentId: "codex", state: "idle" });
    monitor.emit("codex:s1", "idle", "event_msg:task_complete", {
      cwd: "D:\\repo",
      sessionTitle: "Codex turn",
    });
    assert.deepStrictEqual(calls, []);
  });

  it("fences a late official tail after a JSONL terminal and immediately admits turn B", () => {
    const instances = [];
    const updates = [];
    const clears = [];
    const sessions = new Map();
    const FakeMonitor = makeFakeMonitorClass(instances);
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => ({ sessions }),
      updateSession: (...args) => updates.push(args),
      clearCodexNotifyBubbles: (...args) => clears.push(args),
    });
    const monitor = runtime.startCodexLogMonitor();
    const sessionId = localSessionKey("codex:s1");
    const official = (state, event, turnId) => runtime.updateSessionFromServer(sessionId, state, event, {
      agentId: "codex",
      hookSource: "codex-official",
      profileId: "local",
      rawSessionId: "codex:s1",
      turnId,
    });

    official("thinking", "UserPromptSubmit", "A");
    monitor.emit("codex:s1", "idle", "event_msg:turn_aborted", { turnId: "A" });
    assert.strictEqual(official("working", "PostToolUse", "A"), false);
    assert.deepStrictEqual(updates.map((call) => [call[1], call[2]]), [
      ["thinking", "UserPromptSubmit"],
      ["idle", "event_msg:turn_aborted"],
    ]);

    assert.notStrictEqual(official("thinking", "UserPromptSubmit", "B"), false);
    assert.notStrictEqual(official("working", "PreToolUse", "B"), false);
    assert.deepStrictEqual(updates.slice(-2).map((call) => [call[1], call[2]]), [
      ["thinking", "UserPromptSubmit"],
      ["working", "PreToolUse"],
    ]);

    // A fenced JSONL tail is rejected before notification bubbles are cleared.
    const clearCount = clears.length;
    monitor.emit("codex:s1", "working", "response_item:function_call", { turnId: "A" });
    assert.strictEqual(clears.length, clearCount);
  });

  it("applies one completion for official Stop plus duplicate JSONL terminal", () => {
    const instances = [];
    const updates = [];
    const sessions = new Map();
    const FakeMonitor = makeFakeMonitorClass(instances);
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => ({ sessions }),
      updateSession: (...args) => updates.push(args),
    });
    const monitor = runtime.startCodexLogMonitor();
    const sessionId = localSessionKey("codex:s1");
    const opts = {
      agentId: "codex",
      hookSource: "codex-official",
      profileId: "local",
      turnId: "A",
    };
    runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", opts);
    runtime.updateSessionFromServer(sessionId, "attention", "Stop", opts);
    sessions.set(sessionId, { agentId: "codex", state: "attention" });
    monitor.emit("codex:s1", "attention", "event_msg:task_complete", { turnId: "A" });

    assert.deepStrictEqual(updates.map((call) => call[2]), ["UserPromptSubmit", "Stop"]);
  });

  it("produces one real state completion for official Stop plus duplicate JSONL terminal", () => {
    const instances = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    try {
      const monitor = runtime.startCodexLogMonitor();
      const rawSessionId = "codex:real-state-completion";
      const sessionId = localSessionKey(rawSessionId);
      const opts = {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId,
        sourcePid: 42,
        turnId: "A",
      };

      runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", opts);
      runtime.updateSessionFromServer(sessionId, "attention", "Stop", opts);
      monitor.emit(rawSessionId, "attention", "event_msg:task_complete", { turnId: "A" });

      const session = harness.state.sessions.get(sessionId);
      assert.ok(session);
      assert.strictEqual(harness.sounds.filter((name) => name === "complete").length, 1);
      assert.strictEqual(harness.stateChanges.filter((name) => name === "attention").length, 1);
      assert.strictEqual(
        session.recentEvents.filter((entry) => entry.event === "Stop" || entry.event === "event_msg:task_complete").length,
        1
      );
      assert.strictEqual(session.state, "idle");
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("upgrades an ID-less idle terminal to one real completion when the ID-bearing Stop arrives", () => {
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      codexSubagentClassifier: {},
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    try {
      const rawSessionId = "codex:idless-completion-upgrade";
      const sessionId = localSessionKey(rawSessionId);
      const base = {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId,
        sourcePid: 42,
      };

      runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", {
        ...base,
        turnId: "B",
      });
      assert.notStrictEqual(
        runtime.updateSessionFromServer(sessionId, "idle", "Stop", { ...base, turnId: null }),
        false
      );
      assert.notStrictEqual(
        runtime.updateSessionFromServer(sessionId, "attention", "Stop", { ...base, turnId: "B" }),
        false
      );
      assert.strictEqual(
        runtime.updateSessionFromServer(sessionId, "attention", "Stop", { ...base, turnId: "B" }),
        false
      );

      const session = harness.state.sessions.get(sessionId);
      const completionEvents = session.recentEvents.filter((entry) => entry.event === "Stop");
      assert.strictEqual(harness.sounds.filter((name) => name === "complete").length, 1);
      assert.strictEqual(harness.stateChanges.filter((name) => name === "attention").length, 1);
      assert.strictEqual(completionEvents.length, 1);
      assert.strictEqual(completionEvents[0].state, "attention");
      assert.deepStrictEqual(runtime.getCodexTurnFenceSnapshot(sessionId).closedTurnIds, ["B"]);
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("issue #1073 follow-up: does not rebuild a local Codex session from late JSONL after official SessionEnd", () => {
    let currentTime = 1_000;
    const instances = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      now: () => currentTime,
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    try {
      const rawSessionId = "codex:late-jsonl-after-session-end";
      const sessionId = localSessionKey(rawSessionId);
      const opts = {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId,
        sourcePid: 42,
        turnId: "turn-1",
      };

      runtime.updateSessionFromServer(sessionId, "idle", "SessionStart", opts);
      assert.ok(harness.state.sessions.has(sessionId));
      runtime.updateSessionFromServer(sessionId, "sleeping", "SessionEnd", opts);
      assert.ok(!harness.state.sessions.has(sessionId), "official SessionEnd retires the row");

      // Move past the official-hook suppression TTL so only the tombstone can
      // keep a late rollout tail from rebuilding the row.
      currentTime += 11 * 60 * 1000;
      const monitor = runtime.startCodexLogMonitor();
      monitor.emit(rawSessionId, "attention", "event_msg:task_complete", { turnId: "turn-1", sourcePid: 42 });
      assert.ok(!harness.state.sessions.has(sessionId), "late task_complete must not rebuild");
      // A non-start work event (not the metadata-only token_count branch) must
      // reach and be stopped by the tombstone gate.
      monitor.emit(rawSessionId, "working", "event_msg:exec_command_end", { turnId: "turn-1", sourcePid: 42 });
      assert.ok(!harness.state.sessions.has(sessionId), "late non-start work must not rebuild");

      monitor.emit(rawSessionId, "thinking", "event_msg:task_started", { turnId: "turn-2", sourcePid: 42 });
      assert.ok(harness.state.sessions.has(sessionId), "a new turn rebuilds the row");
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("issue #1073 follow-up: keeps the turn fence after official SessionEnd so closed turns stay closed", () => {
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      codexSubagentClassifier: {},
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    try {
      const rawSessionId = "codex:fence-after-session-end";
      const sessionId = localSessionKey(rawSessionId);
      const opts = {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId,
        sourcePid: 42,
        turnId: "turn-1",
      };

      runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", opts);
      runtime.updateSessionFromServer(sessionId, "idle", "Stop", opts);
      assert.deepStrictEqual(runtime.getCodexTurnFenceSnapshot(sessionId).closedTurnIds, ["turn-1"]);

      runtime.updateSessionFromServer(sessionId, "sleeping", "SessionEnd", opts);
      assert.ok(!harness.state.sessions.has(sessionId));

      const snapshot = runtime.getCodexTurnFenceSnapshot(sessionId);
      assert.ok(snapshot, "SessionEnd must not clear the turn fence");
      assert.deepStrictEqual(snapshot.closedTurnIds, ["turn-1"]);
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("issue #1073 follow-up: releases the SessionEnd tombstone on a fresh official lifecycle", () => {
    let currentTime = 1_000;
    const instances = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      now: () => currentTime,
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    try {
      const rawSessionId = "codex:tombstone-release-official";
      const sessionId = localSessionKey(rawSessionId);
      const opts = {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId,
        sourcePid: 42,
        turnId: "turn-1",
      };

      runtime.updateSessionFromServer(sessionId, "idle", "SessionStart", opts);
      runtime.updateSessionFromServer(sessionId, "sleeping", "SessionEnd", opts);
      assert.ok(!harness.state.sessions.has(sessionId), "official SessionEnd retires the row");

      // A fresh official lifecycle proves the same raw id is live again and
      // must release the tombstone.
      runtime.updateSessionFromServer(sessionId, "idle", "SessionStart", opts);
      assert.ok(harness.state.sessions.has(sessionId));
      assert.strictEqual(harness.state.sessions.get(sessionId).state, "idle");

      // Past the official-activity TTL, so only the tombstone can drop the JSONL
      // event that follows.
      currentTime += 11 * 60 * 1000;
      const monitor = runtime.startCodexLogMonitor();
      monitor.emit(rawSessionId, "working", "event_msg:exec_command_end", { turnId: "turn-2", sourcePid: 42 });
      assert.strictEqual(harness.state.sessions.get(sessionId).state, "working");
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("issue #1073 follow-up: keeps processing the new turn after a tombstoned session restarts from JSONL", () => {
    let currentTime = 1_000;
    const instances = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      now: () => currentTime,
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    try {
      const rawSessionId = "codex:tombstone-release-jsonl";
      const sessionId = localSessionKey(rawSessionId);
      const opts = {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId,
        sourcePid: 42,
        turnId: "turn-1",
      };

      runtime.updateSessionFromServer(sessionId, "idle", "SessionStart", opts);
      runtime.updateSessionFromServer(sessionId, "sleeping", "SessionEnd", opts);
      assert.ok(!harness.state.sessions.has(sessionId));

      currentTime += 11 * 60 * 1000;
      const monitor = runtime.startCodexLogMonitor();
      monitor.emit(rawSessionId, "thinking", "event_msg:task_started", { turnId: "turn-2", sourcePid: 42 });
      assert.ok(harness.state.sessions.has(sessionId));
      assert.strictEqual(harness.state.sessions.get(sessionId).state, "thinking");

      // The same new turn's later rollout events must still flow through.
      monitor.emit(rawSessionId, "working", "event_msg:exec_command_end", { turnId: "turn-2", sourcePid: 42 });
      assert.strictEqual(harness.state.sessions.get(sessionId).state, "working");
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("issue #1073 follow-up: does not tombstone a retained session whose replyable completion mapping survived", () => {
    let currentTime = 1_000;
    const instances = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const harness = makeRealStateHarness({
      ctxOverrides: {
        hasReplyableCompletionMapping: (_sessionId, session) =>
          !!session && session.agentId === "codex",
      },
    });
    const runtime = createAgentRuntimeMain({
      now: () => currentTime,
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    try {
      const rawSessionId = "codex:retained-replyable";
      const sessionId = localSessionKey(rawSessionId);
      const opts = {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId,
        sourcePid: 42,
        turnId: "turn-1",
      };

      runtime.updateSessionFromServer(sessionId, "idle", "SessionStart", opts);
      runtime.updateSessionFromServer(sessionId, "sleeping", "SessionEnd", opts);
      assert.ok(harness.state.sessions.has(sessionId), "replyable row survives SessionEnd");
      assert.strictEqual(harness.state.sessions.get(sessionId).state, "idle");

      // The retained row must not be tombstoned: a later rollout event is still
      // processed normally. Move past the official-activity TTL to isolate it.
      currentTime += 11 * 60 * 1000;
      const monitor = runtime.startCodexLogMonitor();
      monitor.emit(rawSessionId, "working", "event_msg:exec_command_end", { turnId: "turn-2", sourcePid: 42 });
      assert.strictEqual(harness.state.sessions.get(sessionId).state, "working");
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("issue #1073 follow-up: releases the SessionEnd tombstone on a fresh official UserPromptSubmit", () => {
    let currentTime = 1_000;
    const instances = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      now: () => currentTime,
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    try {
      const rawSessionId = "codex:tombstone-release-prompt";
      const sessionId = localSessionKey(rawSessionId);
      const opts = {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId,
        sourcePid: 42,
        turnId: "turn-1",
      };

      runtime.updateSessionFromServer(sessionId, "idle", "SessionStart", opts);
      runtime.updateSessionFromServer(sessionId, "sleeping", "SessionEnd", opts);
      assert.ok(!harness.state.sessions.has(sessionId));

      currentTime += 11 * 60 * 1000;
      runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", { ...opts, turnId: "turn-2" });
      assert.strictEqual(harness.state.sessions.get(sessionId).state, "thinking");

      const monitor = runtime.startCodexLogMonitor();
      // Past the official-activity TTL so the JSONL event is not suppressed as a
      // duplicate; only the released tombstone governs it.
      currentTime += 11 * 60 * 1000;
      monitor.emit(rawSessionId, "working", "event_msg:exec_command_end", { turnId: "turn-2", sourcePid: 42 });
      assert.strictEqual(harness.state.sessions.get(sessionId).state, "working");
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("issue #1073 follow-up: releases the SessionEnd tombstone on a synthetic backfill turn start", () => {
    let currentTime = 1_000;
    const instances = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      now: () => currentTime,
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    try {
      const rawSessionId = "codex:tombstone-release-synthetic";
      const sessionId = localSessionKey(rawSessionId);
      const opts = {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId,
        sourcePid: 42,
        turnId: "turn-1",
      };

      runtime.updateSessionFromServer(sessionId, "idle", "SessionStart", opts);
      runtime.updateSessionFromServer(sessionId, "sleeping", "SessionEnd", opts);
      assert.ok(!harness.state.sessions.has(sessionId));

      currentTime += 11 * 60 * 1000;
      const monitor = runtime.startCodexLogMonitor();
      monitor.emit(rawSessionId, "thinking", "event_msg:user_message", {
        syntheticBackfill: true,
        turnBoundaryOpen: true,
        turnId: "turn-2",
        sourcePid: 42,
      });
      assert.ok(harness.state.sessions.has(sessionId), "synthetic turn start must rebuild");
      assert.strictEqual(harness.state.sessions.get(sessionId).state, "thinking");

      monitor.emit(rawSessionId, "working", "event_msg:exec_command_end", { turnId: "turn-2", sourcePid: 42 });
      assert.strictEqual(harness.state.sessions.get(sessionId).state, "working");
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("issue #1073 follow-up: keeps the tombstone when a late turn start is fence-rejected", () => {
    let currentTime = 1_000;
    const instances = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      now: () => currentTime,
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    try {
      const rawSessionId = "codex:tombstone-fence-rejected";
      const sessionId = localSessionKey(rawSessionId);
      const opts = {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId,
        sourcePid: 42,
        turnId: "turn-1",
      };

      runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", opts);
      runtime.updateSessionFromServer(sessionId, "idle", "Stop", opts);
      runtime.updateSessionFromServer(sessionId, "sleeping", "SessionEnd", opts);
      assert.ok(!harness.state.sessions.has(sessionId));

      currentTime += 11 * 60 * 1000;
      const monitor = runtime.startCodexLogMonitor();
      // A start for the already-closed turn is fence-rejected; it must not
      // release the tombstone, or the following housekeeping event rebuilds.
      monitor.emit(rawSessionId, "thinking", "event_msg:task_started", { turnId: "turn-1", sourcePid: 42 });
      assert.ok(!harness.state.sessions.has(sessionId), "late closed-turn start must not rebuild");
      monitor.emit(rawSessionId, "sweeping", "event_msg:context_compacted", { sourcePid: 42 });
      assert.ok(!harness.state.sessions.has(sessionId), "housekeeping must not rebuild after a rejected start");
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("issue #1073 follow-up: suppresses a recognized ambient-suggestion thread", () => {
    const instances = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    try {
      const rawSessionId = "codex:ambient-suppressed";
      const sessionId = localSessionKey(rawSessionId);
      const opts = {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId,
        sourcePid: 42,
        turnId: "turn-1",
      };

      runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", {
        ...opts,
        codexInternalThread: CODEX_INTERNAL_THREAD_AMBIENT_SUGGESTIONS,
      });
      assert.ok(!harness.state.sessions.has(sessionId), "a marked prompt must not open a row");

      runtime.updateSessionFromServer(sessionId, "working", "PreToolUse", opts);
      assert.ok(!harness.state.sessions.has(sessionId), "tool events must stay suppressed");
      runtime.updateSessionFromServer(sessionId, "idle", "Stop", opts);
      assert.ok(!harness.state.sessions.has(sessionId), "Stop must stay suppressed");
      assert.deepStrictEqual(harness.sounds.filter((name) => name === "complete"), []);

      // A normal prompt after SessionEnd releases the sid and builds normally.
      runtime.updateSessionFromServer(sessionId, "sleeping", "SessionEnd", opts);
      runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", { ...opts, turnId: "turn-2" });
      assert.ok(harness.state.sessions.has(sessionId), "a normal prompt after SessionEnd must release suppression");
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("issue #1073 follow-up: dismisses a row that recognition arrives after", () => {
    const instances = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    try {
      const rawSessionId = "codex:ambient-dismisses-row";
      const sessionId = localSessionKey(rawSessionId);
      const opts = {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId,
        sourcePid: 42,
        turnId: "turn-1",
      };

      runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", opts);
      assert.ok(harness.state.sessions.has(sessionId));

      runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", {
        ...opts,
        codexInternalThread: CODEX_INTERNAL_THREAD_AMBIENT_SUGGESTIONS,
      });
      assert.ok(!harness.state.sessions.has(sessionId), "the existing row must be dismissed");
      assert.deepStrictEqual(harness.sounds.filter((name) => name === "complete"), []);
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("a recognized internal thread cannot recover a row from pending agent-exit evidence", () => {
    const instances = [];
    const alive = new Set([42]);
    const harness = makeRealStateHarness({ ctxOverrides: {
      processKill: (pid) => {
        if (alive.has(pid)) return true;
        const error = new Error("synthetic dead process");
        error.code = "ESRCH";
        throw error;
      },
    } });
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => makeFakeMonitorClass(instances),
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    const monitor = runtime.startCodexLogMonitor();
    try {
      const rawSessionId = "codex:ambient-recovery";
      const sessionId = localSessionKey(rawSessionId);
      const transcriptPath = path.join(os.tmpdir(), "synthetic-internal-thread.jsonl");
      const opts = {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId,
        sourcePid: 42,
        agentPid: 42,
        transcriptPath,
        turnId: "turn-1",
      };
      runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", opts);
      assert.ok(harness.state.sessions.has(sessionId));
      alive.delete(42);
      harness.state.cleanStaleSessions();
      assert.strictEqual(harness.state.sessions.has(sessionId), false);
      assert.strictEqual(
        harness.state.hasRecoverableCodexProcessExit(sessionId, { turnId: "turn-1", transcriptPath }), true);

      runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", {
        ...opts,
        codexInternalThread: CODEX_INTERNAL_THREAD_AMBIENT_SUGGESTIONS,
      });

      monitor.options.onActivity(rawSessionId, "thinking", "event_msg:agent_reasoning", {
        turnId: "turn-1", transcriptPath, recapOccurredAt: Date.now(),
      });
      assert.strictEqual(harness.state.sessions.has(sessionId), false, "internal work cannot recover a row");
      assert.strictEqual(
        harness.state.hasRecoverableCodexProcessExit(sessionId, { turnId: "turn-1", transcriptPath }), true,
        "the recovery record is not consumed by a hidden thread");
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("issue #1073 follow-up: retires an ambient-suggestion row without completion, automation end, or recap", () => {
    const instances = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const harness = makeRealStateHarness();
    const recapCalls = [];
    const originalRecordRecap = harness.state.recordRecapEventOnly;
    harness.state.recordRecapEventOnly = (...args) => {
      recapCalls.push(args);
      return originalRecordRecap.apply(harness.state, args);
    };
    const archiveLifecycle = [];
    const notifyClears = [];
    const userInputClears = [];
    const permissionClears = [];
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
      clearCodexNotifyBubbles: (...args) => notifyClears.push(args),
      clearCodexUserInputBubbles: (...args) => userInputClears.push(args),
      getPermissionRuntime: () => ({
        dismissPermissionsForSession: (...args) => permissionClears.push(args),
      }),
      onCodexArchiveLifecycleEnd: (payload) => archiveLifecycle.push(payload),
    });
    try {
      const rawSessionId = "codex:ambient-spy";
      const sessionId = localSessionKey(rawSessionId);
      const opts = {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId,
        sourcePid: 42,
        turnId: "turn-1",
      };

      runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", opts);
      assert.ok(harness.state.sessions.has(sessionId));
      const soundsBefore = harness.sounds.filter((name) => name === "complete").length;
      recapCalls.length = 0;

      runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", {
        ...opts,
        codexInternalThread: CODEX_INTERNAL_THREAD_AMBIENT_SUGGESTIONS,
      });

      assert.ok(!harness.state.sessions.has(sessionId));
      assert.deepStrictEqual(archiveLifecycle, [], "recognition must not run the archive automation lifecycle");
      assert.deepStrictEqual(recapCalls, [], "recognition must not record a recap event");
      assert.strictEqual(harness.sounds.filter((name) => name === "complete").length, soundsBefore);
      assert.deepStrictEqual(notifyClears.map(([sid]) => sid), [sessionId]);
      assert.deepStrictEqual(userInputClears.map(([sid]) => sid), [sessionId]);
      assert.deepStrictEqual(permissionClears.map(([sid]) => sid), [sessionId]);
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("issue #1073 follow-up: leaves other local Codex sessions alone", () => {
    const instances = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    try {
      const ambientRaw = "codex:ambient-other-sid";
      const otherRaw = "codex:other-sid";
      const ambientId = localSessionKey(ambientRaw);
      const otherId = localSessionKey(otherRaw);

      runtime.updateSessionFromServer(ambientId, "thinking", "UserPromptSubmit", {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId: ambientRaw,
        sourcePid: 42,
        codexInternalThread: CODEX_INTERNAL_THREAD_AMBIENT_SUGGESTIONS,
      });
      assert.ok(!harness.state.sessions.has(ambientId));

      runtime.updateSessionFromServer(otherId, "thinking", "UserPromptSubmit", {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId: otherRaw,
        sourcePid: 42,
        turnId: "turn-1",
      });
      assert.strictEqual(harness.state.sessions.get(otherId).state, "thinking");
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("issue #1073 follow-up: ignores the ambient marker on a remote Codex profile", () => {
    const instances = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    try {
      const rawSessionId = "codex:remote-ambient";
      const sessionId = makeSessionKey({ profileId: "remote-1", rawSessionId });
      runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "remote-1",
        rawSessionId,
        host: "remote-host",
        sourcePid: 42,
        codexInternalThread: CODEX_INTERNAL_THREAD_AMBIENT_SUGGESTIONS,
      });
      assert.ok(harness.state.sessions.has(sessionId), "remote profiles are never suppressed");
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("issue #1073 follow-up: shows a side chat from prompt to completion", () => {
    const instances = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    try {
      const rawSessionId = "codex:user-side-chat";
      const sessionId = localSessionKey(rawSessionId);
      const opts = {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId,
        sourcePid: 42,
        turnId: "turn-1",
      };

      runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", opts);
      assert.strictEqual(harness.state.sessions.get(sessionId).state, "thinking");
      runtime.updateSessionFromServer(sessionId, "working", "PreToolUse", opts);
      assert.strictEqual(harness.state.sessions.get(sessionId).state, "working");
      runtime.updateSessionFromServer(sessionId, "attention", "Stop", opts);
      assert.strictEqual(harness.state.sessions.get(sessionId).state, "idle");
      assert.strictEqual(harness.sounds.filter((name) => name === "complete").length, 1);
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("title refresh recognition leaves three real same-folder Desktop threads and their shared process independent", () => {
    const harness = makeRealStateHarness();
    const lifecycleEnds = [];
    const runtime = createAgentRuntimeMain({
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
      onCodexArchiveLifecycleEnd: (event) => lifecycleEnds.push(event),
    });
    const optsFor = (rawSessionId) => ({
      agentId: "codex", hookSource: "codex-official", profileId: "local", rawSessionId,
      cwd: "C:\\project", sourcePid: 42, agentPid: 84,
      codexOriginator: "codex_work_desktop", turnId: `turn-${rawSessionId}`,
    });
    try {
      const peers = ["codex:real-a", "codex:real-b", "codex:real-c"];
      for (const raw of peers) {
        runtime.updateSessionFromServer(localSessionKey(raw), "thinking", "UserPromptSubmit", optsFor(raw));
        runtime.updateSessionFromServer(localSessionKey(raw), "working", "PreToolUse", optsFor(raw));
      }
      const before = peers.map((raw) => JSON.stringify(harness.state.sessions.get(localSessionKey(raw))));
      const raw = "codex:title-refresh", id = localSessionKey(raw), opts = optsFor(raw);
      // A delayed recognition must remove only the row that slipped in earlier.
      runtime.updateSessionFromServer(id, "thinking", "UserPromptSubmit", opts);
      assert.strictEqual(harness.state.sessions.size, 4);
      const completeBefore = harness.sounds.filter((name) => name === "complete").length;
      runtime.updateSessionFromServer(id, "thinking", "UserPromptSubmit", {
        ...opts, codexInternalThread: CODEX_INTERNAL_THREAD_TITLE_REFRESH,
      });
      for (const [state, event] of [["idle", "Stop"], ["idle", "Interrupt"], ["working", "PreToolUse"]]) {
        runtime.updateSessionFromServer(id, state, event, opts);
        assert.strictEqual(harness.state.sessions.has(id), false, `${event} cannot recreate the recognized title thread`);
      }
      peers.forEach((peer, index) => {
        assert.strictEqual(JSON.stringify(harness.state.sessions.get(localSessionKey(peer))), before[index]);
      });
      const rows = harness.state.buildSessionSnapshot().sessions;
      assert.strictEqual(rows.length, 3);
      assert.ok(rows.every((row) => !row.hiddenFromHud && row.state === "working" && row.agentId === "codex"));
      assert.strictEqual(harness.sounds.filter((name) => name === "complete").length, completeBefore);
      assert.deepStrictEqual(lifecycleEnds, [], "title recognition is not an archive automation lifecycle");

      runtime.updateSessionFromServer(id, "sleeping", "SessionEnd", opts);
      assert.strictEqual(harness.state.sessions.has(id), false);
      runtime.updateSessionFromServer(id, "thinking", "UserPromptSubmit", { ...opts, turnId: "next-real-user-turn" });
      assert.strictEqual(harness.state.sessions.get(id).state, "thinking", "a normal prompt after SessionEnd releases only that thread's suppression");
      assert.strictEqual(harness.state.sessions.size, 4);
    } finally {
      runtime.cleanup(); harness.state.cleanup();
    }
  });

  for (const kind of [CODEX_INTERNAL_THREAD_AMBIENT_SUGGESTIONS, CODEX_INTERNAL_THREAD_TITLE_REFRESH]) {
    it(`PR #1253 follow-up: drops late official events after an internal thread ends (${kind})`, () => {
      const harness = makeRealStateHarness();
      const forwardedEvents = [];
      const logs = [];
      const runtime = createAgentRuntimeMain({
        getStateRuntime: () => harness.state,
        updateSession: (...args) => {
          forwardedEvents.push(args[2]);
          return harness.state.updateSession(...args);
        },
        debugLog: (line) => logs.push(line),
      });
      const rawSessionId = `codex:ended-internal-${kind}`;
      const sessionId = localSessionKey(rawSessionId);
      const opts = {
        agentId: "codex", hookSource: "codex-official", profileId: "local",
        rawSessionId, sourcePid: 42, turnId: "internal-turn",
      };
      try {
        runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", {
          ...opts, codexInternalThread: kind,
        });
        assert.strictEqual(harness.state.sessions.has(sessionId), false);
        runtime.updateSessionFromServer(sessionId, "sleeping", "SessionEnd", opts);
        for (const [state, event] of [
          ["idle", "Stop"], ["idle", "Interrupt"], ["working", "PreToolUse"],
          ["working", "PostToolUse"], ["sleeping", "SessionEnd"],
        ]) {
          runtime.updateSessionFromServer(sessionId, state, event, opts);
          assert.strictEqual(harness.state.sessions.has(sessionId), false, `${event} must not recreate an ended internal thread`);
        }
        assert.deepStrictEqual(forwardedEvents, ["SessionEnd"], "only the active thread's SessionEnd flows through");
        assert.deepStrictEqual(harness.sounds.filter((name) => name === "complete"), []);
        assert.ok(logs.includes(`codex-internal-thread recognize sid=${sessionId} kind=${kind}`));
      } finally {
        runtime.cleanup();
        harness.state.cleanup();
      }
    });

    for (const restart of [false, true]) {
      it(`PR #1253 follow-up: releases an ended internal thread on ${restart ? "SessionStart then a normal prompt" : "a normal prompt"} (${kind})`, () => {
        const harness = makeRealStateHarness();
        const runtime = createAgentRuntimeMain({
          getStateRuntime: () => harness.state,
          updateSession: (...args) => harness.state.updateSession(...args),
        });
        const rawSessionId = `codex:reused-internal-${kind}`;
        const sessionId = localSessionKey(rawSessionId);
        const opts = {
          agentId: "codex", hookSource: "codex-official", profileId: "local",
          rawSessionId, sourcePid: 42, turnId: "internal-turn",
        };
        try {
          runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", {
            ...opts, codexInternalThread: kind,
          });
          runtime.updateSessionFromServer(sessionId, "sleeping", "SessionEnd", opts);
          if (restart) {
            runtime.updateSessionFromServer(sessionId, "idle", "SessionStart", { ...opts, turnId: "real-turn" });
            assert.ok(harness.state.sessions.has(sessionId), "SessionStart releases the ended sid before the prompt");
          }
          runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", { ...opts, turnId: "real-turn" });
          assert.strictEqual(harness.state.sessions.get(sessionId).state, "thinking");
          runtime.updateSessionFromServer(sessionId, "attention", "Stop", { ...opts, turnId: "real-turn" });
          assert.strictEqual(harness.state.sessions.get(sessionId).state, "idle");
          assert.strictEqual(harness.sounds.filter((name) => name === "complete").length, 1);
        } finally {
          runtime.cleanup();
          harness.state.cleanup();
        }
      });
    }

    it(`PR #1253 follow-up: a marked prompt reactivates an ended internal thread (${kind})`, () => {
      const harness = makeRealStateHarness();
      const runtime = createAgentRuntimeMain({
        getStateRuntime: () => harness.state,
        updateSession: (...args) => harness.state.updateSession(...args),
      });
      const rawSessionId = `codex:reactivated-internal-${kind}`;
      const sessionId = localSessionKey(rawSessionId);
      const opts = {
        agentId: "codex", hookSource: "codex-official", profileId: "local",
        rawSessionId, sourcePid: 42,
      };
      try {
        runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", { ...opts, codexInternalThread: kind });
        runtime.updateSessionFromServer(sessionId, "sleeping", "SessionEnd", opts);
        runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", { ...opts, codexInternalThread: kind });
        runtime.updateSessionFromServer(sessionId, "idle", "SessionStart", opts);
        runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", opts);
        assert.strictEqual(harness.state.sessions.has(sessionId), false, "reactivation keeps ordinary events suppressed until another SessionEnd");
        runtime.updateSessionFromServer(sessionId, "sleeping", "SessionEnd", opts);
        runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", opts);
        assert.strictEqual(harness.state.sessions.get(sessionId).state, "thinking");
      } finally {
        runtime.cleanup();
        harness.state.cleanup();
      }
    });
  }

  it("title refresh marker never hides unknown, nonofficial, remote, WSL or other-agent activity", () => {
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    const cases = [
      { name: "unknown", extra: { codexInternalThread: "future_title_job" } },
      { name: "nonofficial", extra: { hookSource: "codex-jsonl" } },
      { name: "remote-profile", extra: { profileId: "ssh-work", host: "workbox" } },
      { name: "host-only", extra: { host: "workbox" } },
      { name: "wsl-distro", extra: { wslDistro: "Ubuntu" } },
      { name: "wsl-host", extra: { host: "wsl:Ubuntu" } },
      { name: "other-agent", extra: { agentId: "claude-code" } },
    ];
    try {
      for (const entry of cases) {
        const rawSessionId = `codex:unhidden-${entry.name}`;
        const opts = { agentId: "codex", hookSource: "codex-official", profileId: "local", rawSessionId,
          codexInternalThread: CODEX_INTERNAL_THREAD_TITLE_REFRESH,
          sourcePid: 42, codexOriginator: "codex_work_desktop", ...entry.extra };
        const id = makeSessionKey({ profileId: opts.profileId, rawSessionId });
        runtime.updateSessionFromServer(id, "thinking", "UserPromptSubmit", opts);
        assert.ok(harness.state.sessions.has(id), entry.name);
        assert.strictEqual(harness.state.sessions.get(id).state, "thinking", entry.name);
      }
    } finally {
      runtime.cleanup(); harness.state.cleanup();
    }
  });

  it("a JSONL marker cannot recognize or clear title refresh suppression", () => {
    const instances = [];
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => makeFakeMonitorClass(instances),
      loadCodexAgent: () => ({ id: "codex" }), codexSubagentClassifier: {}, isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    try {
      const monitor = runtime.startCodexLogMonitor(), raw = "codex:jsonl-title-marker", id = localSessionKey(raw);
      monitor.emit(raw, "thinking", "event_msg:task_started", {
        turnId: "jsonl-real-turn", sourcePid: 42, agentPid: 84, codexOriginator: "codex_work_desktop",
        codexInternalThread: CODEX_INTERNAL_THREAD_TITLE_REFRESH,
        codex_internal_thread: CODEX_INTERNAL_THREAD_TITLE_REFRESH,
      });
      assert.strictEqual(harness.state.sessions.get(id).state, "thinking", "JSONL cannot supply the official internal-thread marker");

      const hiddenRaw = "codex:official-title-marker", hiddenId = localSessionKey(hiddenRaw);
      const official = { agentId: "codex", profileId: "local", rawSessionId: hiddenRaw, hookSource: "codex-official" };
      runtime.updateSessionFromServer(hiddenId, "thinking", "UserPromptSubmit", {
        ...official, codexInternalThread: CODEX_INTERNAL_THREAD_TITLE_REFRESH,
      });
      // A foreign/nonofficial teardown cannot lift a local official suppression.
      runtime.updateSessionFromServer(hiddenId, "sleeping", "SessionEnd", { ...official, hookSource: "codex-jsonl" });
      runtime.updateSessionFromServer(hiddenId, "idle", "Stop", official);
      assert.strictEqual(harness.state.sessions.has(hiddenId), false);
    } finally {
      runtime.cleanup(); harness.state.cleanup();
    }
  });

  it("title refresh and ambient suppression share the existing 200-thread bound and cleanup reset", () => {
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    const optsFor = (index) => ({ agentId: "codex", profileId: "local", hookSource: "codex-official",
      rawSessionId: `codex:bounded-title-${index}`, sourcePid: 42, codexOriginator: "codex_work_desktop" });
    try {
      for (let index = 0; index <= 200; index++) {
        const opts = optsFor(index);
        runtime.updateSessionFromServer(localSessionKey(opts.rawSessionId), "thinking", "UserPromptSubmit", {
          ...opts, codexInternalThread: index % 2
            ? CODEX_INTERNAL_THREAD_AMBIENT_SUGGESTIONS : CODEX_INTERNAL_THREAD_TITLE_REFRESH,
        });
      }
      assert.strictEqual(harness.state.sessions.size, 0);
      const oldest = optsFor(0), retained = optsFor(1), newest = optsFor(200);
      for (const opts of [retained, newest]) {
        runtime.updateSessionFromServer(localSessionKey(opts.rawSessionId), "thinking", "UserPromptSubmit", opts);
        assert.strictEqual(harness.state.sessions.has(localSessionKey(opts.rawSessionId)), false);
      }
      runtime.updateSessionFromServer(localSessionKey(oldest.rawSessionId), "thinking", "UserPromptSubmit", oldest);
      assert.ok(harness.state.sessions.has(localSessionKey(oldest.rawSessionId)), "only the oldest entry is evicted after 201 recognized threads");
      runtime.cleanup();
      runtime.updateSessionFromServer(localSessionKey(newest.rawSessionId), "thinking", "UserPromptSubmit", newest);
      assert.ok(harness.state.sessions.has(localSessionKey(newest.rawSessionId)), "runtime cleanup clears the shared suppression set");
    } finally {
      runtime.cleanup(); harness.state.cleanup();
    }
  });

  it("PR #1253 follow-up: ended internal threads share the 200-entry FIFO and cleanup with active threads", () => {
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    const optsFor = (index) => ({
      agentId: "codex", profileId: "local", hookSource: "codex-official",
      rawSessionId: `codex:ended-bound-${index}`, sourcePid: 42,
    });
    try {
      for (let index = 0; index < 200; index++) {
        const opts = optsFor(index);
        runtime.updateSessionFromServer(localSessionKey(opts.rawSessionId), "thinking", "UserPromptSubmit", {
          ...opts, codexInternalThread: index % 2
            ? CODEX_INTERNAL_THREAD_AMBIENT_SUGGESTIONS : CODEX_INTERNAL_THREAD_TITLE_REFRESH,
        });
      }
      for (const index of [0, 2]) {
        const opts = optsFor(index);
        runtime.updateSessionFromServer(localSessionKey(opts.rawSessionId), "sleeping", "SessionEnd", opts);
      }
      const newest = optsFor(200);
      runtime.updateSessionFromServer(localSessionKey(newest.rawSessionId), "thinking", "UserPromptSubmit", {
        ...newest, codexInternalThread: CODEX_INTERNAL_THREAD_TITLE_REFRESH,
      });
      const oldest = optsFor(0);
      runtime.updateSessionFromServer(localSessionKey(oldest.rawSessionId), "idle", "Stop", oldest);
      assert.ok(harness.state.sessions.has(localSessionKey(oldest.rawSessionId)), "SessionEnd must not refresh FIFO order: the oldest ended entry is evicted");
      for (const index of [1, 2, 200]) {
        const opts = optsFor(index);
        runtime.updateSessionFromServer(localSessionKey(opts.rawSessionId), "idle", "Stop", opts);
        assert.strictEqual(harness.state.sessions.has(localSessionKey(opts.rawSessionId)), false, `entry ${index} stays suppressed regardless of active/ended status`);
      }
      runtime.cleanup();
      for (const index of [2, 200]) {
        const opts = optsFor(index);
        runtime.updateSessionFromServer(localSessionKey(opts.rawSessionId), "idle", "Stop", opts);
        assert.ok(harness.state.sessions.has(localSessionKey(opts.rawSessionId)), "cleanup clears both ended and active entries");
      }
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("keeps token telemetry outside liveness and restores stale-idled work on the next lifecycle event", () => {
    const instances = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    try {
      const monitor = runtime.startCodexLogMonitor();
      const rawSessionId = "codex:real-state-metadata";
      const sessionId = localSessionKey(rawSessionId);
      const lifecycleOpts = {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId,
        sourcePid: 42,
        cwd: "D:\\repo",
        sessionTitle: "Lifecycle title",
        codexOriginator: "codex_work_desktop",
        turnId: "A",
      };

      runtime.updateSessionFromServer(sessionId, "working", "UserPromptSubmit", lifecycleOpts);
      const staleUpdatedAt = Date.now() - CODEX_LOCAL_WORKING_STALE_FLOOR_MS - 1_000;
      const before = harness.state.sessions.get(sessionId);
      before.updatedAt = staleUpdatedAt;
      assert.strictEqual(before.pidReachable, true);

      monitor.emit(rawSessionId, "working", "event_msg:token_count", {
        contextUsage: { used: 123, limit: 1_000, percent: 12, source: "codex" },
        // Metadata-only traffic must not gain lifecycle ownership of these.
        cwd: "D:\\wrong",
        sessionTitle: "Wrong title",
        codexOriginator: "codex_exec",
        sourcePid: 999,
        turnId: "A",
      });

      const afterMetadata = harness.state.sessions.get(sessionId);
      assert.strictEqual(afterMetadata.updatedAt, staleUpdatedAt);
      assert.ok(afterMetadata.metadataUpdatedAt > staleUpdatedAt);
      assert.deepStrictEqual(afterMetadata.contextUsage, {
        used: 123,
        limit: 1_000,
        percent: 12,
        source: "codex",
      });
      assert.strictEqual(afterMetadata.cwd, "D:\\repo");
      assert.strictEqual(afterMetadata.sessionTitle, "Lifecycle title");
      assert.strictEqual(afterMetadata.codexOriginator, "codex_work_desktop");
      assert.strictEqual(afterMetadata.sourcePid, 42);

      harness.state.cleanStaleSessions();
      const afterStaleSweep = harness.state.sessions.get(sessionId);
      assert.strictEqual(afterStaleSweep.state, "idle");
      assert.ok(afterStaleSweep.updatedAt > staleUpdatedAt);

      runtime.updateSessionFromServer(sessionId, "working", "UserPromptSubmit", {
        ...lifecycleOpts,
        turnId: "B",
      });
      const restored = harness.state.sessions.get(sessionId);
      assert.strictEqual(restored.state, "working");
      assert.ok(restored.updatedAt > staleUpdatedAt);
      assert.strictEqual(restored.codexOriginator, "codex_work_desktop");
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("keeps official suppression turn-aware while retaining ID-less compatibility", () => {
    const runtime = createAgentRuntimeMain({ codexSubagentClassifier: {} });
    runtime.markCodexOfficialHookSession("codex:s1", "A");
    assert.strictEqual(
      runtime.shouldSuppressCodexLogEvent("codex:s1", "working", "response_item:function_call", "A"),
      true
    );
    assert.strictEqual(
      runtime.shouldSuppressCodexLogEvent("codex:s1", "working", "response_item:function_call", "B"),
      false
    );
    assert.strictEqual(
      runtime.shouldSuppressCodexLogEvent("codex:s1", "working", "response_item:function_call", null),
      true
    );
    runtime.markCodexOfficialHookSession("codex:s1", null);
    assert.strictEqual(
      runtime.shouldSuppressCodexLogEvent("codex:s1", "working", "response_item:function_call", "B"),
      true
    );
  });

  it("keeps exact JSONL completion rescue and distinct-turn fallback working", () => {
    const instances = [];
    const updates = [];
    const sessions = new Map();
    const FakeMonitor = makeFakeMonitorClass(instances);
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => ({ sessions }),
      updateSession: (...args) => updates.push(args),
    });
    const monitor = runtime.startCodexLogMonitor();
    const sessionId = localSessionKey("codex:s1");
    const official = (state, event, turnId) => runtime.updateSessionFromServer(sessionId, state, event, {
      agentId: "codex",
      hookSource: "codex-official",
      profileId: "local",
      turnId,
    });

    official("thinking", "UserPromptSubmit", "A");
    sessions.set(sessionId, { agentId: "codex", state: "working", host: null, headless: false });
    monitor.emit("codex:s1", "attention", "event_msg:task_complete", { turnId: "A" });
    assert.deepStrictEqual(updates.map((call) => call[2]), ["UserPromptSubmit", "event_msg:task_complete"]);

    // A late official tail refreshes only A's exact suppression mark. B's
    // fallback start and work remain visible if its official hooks are absent.
    official("working", "PostToolUse", "A");
    monitor.emit("codex:s1", "thinking", "event_msg:task_started", { turnId: "B" });
    monitor.emit("codex:s1", "working", "response_item:function_call", { turnId: "B" });
    assert.deepStrictEqual(updates.slice(-2).map((call) => call[2]), [
      "event_msg:task_started",
      "response_item:function_call",
    ]);
  });

  it("accepts a delayed same-turn plan after official Stop without reviving a completed row", () => {
    const instances = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    const rawSessionId = "codex:late-plan";
    const sessionId = localSessionKey(rawSessionId);
    const official = (state, event, turnId) => runtime.updateSessionFromServer(sessionId, state, event, {
      agentId: "codex", hookSource: "codex-official",
      profileId: "local", rawSessionId, turnId,
    });
    try {
      const monitor = runtime.startCodexLogMonitor();
      official("thinking", "UserPromptSubmit", "A");
      monitor.emit(rawSessionId, "working", "response_item:function_call", {
        turnId: "A", planProgress: { completed: 4, total: 5 }, planProgressTurnId: "A",
      });
      assert.deepStrictEqual(harness.state.sessions.get(sessionId).planProgress,
        { completed: 4, total: 5, percent: 80 });
      official("attention", "Stop", "A");
      const session = harness.state.sessions.get(sessionId);
      assert.strictEqual(session.state, "idle");
      const updatedAt = session.updatedAt;
      const recentEvents = JSON.stringify(session.recentEvents);
      const snapshot = runtime.getCodexTurnFenceSnapshot(sessionId);
      assert.strictEqual(snapshot.currentTurnId, null);
      assert.strictEqual(snapshot.terminalLatch.turnId, "A");
      const soundCount = harness.sounds.length;

      // A JSONL callback that arrives after Stop must be metadata-only, not
      // accepted as a new PostToolUse or an artificial completion.
      monitor.emit(rawSessionId, "working", "response_item:function_call", {
        turnId: "A", planProgress: { completed: 5, total: 5 }, planProgressTurnId: "A",
      });
      assert.deepStrictEqual(session.planProgress, { completed: 5, total: 5, percent: 100 });
      assert.strictEqual(session.state, "idle");
      assert.strictEqual(session.updatedAt, updatedAt);
      assert.strictEqual(JSON.stringify(session.recentEvents), recentEvents);
      assert.strictEqual(harness.sounds.length, soundCount);
      monitor.emit(rawSessionId, "idle", "event_msg:token_count", {
        turnId: "A", planProgress: { completed: 5, total: 5 }, planProgressTurnId: "A",
      });
      assert.strictEqual(session.planProgress.percent, 100);
      monitor.emit(rawSessionId, "idle", "event_msg:token_count", {
        turnId: null, planProgress: { completed: 0, total: 5 }, planProgressTurnId: null,
      });
      assert.strictEqual(session.planProgress.percent, 100, "ID-less metadata is not trusted");

      official("thinking", "UserPromptSubmit", "B");
      assert.strictEqual(harness.state.sessions.get(sessionId).planProgress, null);
      monitor.emit(rawSessionId, "working", "response_item:function_call", {
        turnId: "A", planProgress: { completed: 5, total: 5 }, planProgressTurnId: "A",
      });
      assert.strictEqual(harness.state.sessions.get(sessionId).planProgress, null);
      monitor.emit(rawSessionId, "working", "response_item:function_call", {
        turnId: "B", planProgress: { completed: 1, total: 3 }, planProgressTurnId: "B",
      });
      assert.deepStrictEqual(harness.state.sessions.get(sessionId).planProgress,
        { completed: 1, total: 3, percent: 33 });
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("keeps official structured plans through fallback refreshes and fences old-turn hooks", () => {
    const instances = [];
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => makeFakeMonitorClass(instances),
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    const rawSessionId = "codex:structured-plan";
    const sessionId = localSessionKey(rawSessionId);
    const official = (state, event, turnId, progress) => runtime.updateSessionFromServer(sessionId, state, event, {
      agentId: "codex", hookSource: "codex-official", profileId: "local", rawSessionId, turnId,
      ...(progress === undefined ? {} : { planProgress: progress,
        planProgressTurnId: turnId, planProgressSource: "codex-official" }),
    });
    const current = () => harness.state.sessions.get(sessionId);
    try {
      const monitor = runtime.startCodexLogMonitor();
      official("thinking", "UserPromptSubmit", "A");
      official("working", "PostToolUse", "A", { completed: 1, total: 3 });
      monitor.emit(rawSessionId, "working", "response_item:custom_tool_call", {
        turnId: "A", planProgress: null, planProgressTurnId: "A",
      });
      assert.deepStrictEqual(current().planProgress, { completed: 1, total: 3, percent: 33 });
      official("working", "PostToolUse", "A", { completed: 3, total: 3 });
      official("attention", "Stop", "A");
      monitor.emit(rawSessionId, "idle", "event_msg:token_count", {
        turnId: "A", planProgress: { completed: 1, total: 3 }, planProgressTurnId: "A",
      });
      assert.strictEqual(current().state, "idle");
      assert.deepStrictEqual(current().planProgress, { completed: 3, total: 3, percent: 100 });
      official("thinking", "UserPromptSubmit", "B");
      assert.strictEqual(current().planProgress, null);
      official("working", "PostToolUse", "A", { completed: 3, total: 3 });
      assert.strictEqual(current().planProgress, null);
      monitor.emit(rawSessionId, "working", "response_item:function_call", {
        turnId: "B", planProgress: { completed: 1, total: 2 }, planProgressTurnId: "B",
      });
      assert.deepStrictEqual(current().planProgress, { completed: 1, total: 2, percent: 50 });
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("does not restore a rejected old-turn plan into the current turn", () => {
    const instances = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    try {
      const rawSessionId = "codex:stale-plan";
      const sessionId = localSessionKey(rawSessionId);
      const official = (state, event, turnId) => runtime.updateSessionFromServer(sessionId, state, event, {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId,
        turnId,
      });
      const monitor = runtime.startCodexLogMonitor();

      official("thinking", "UserPromptSubmit", "A");
      monitor.emit(rawSessionId, "working", "response_item:function_call", {
        turnId: "A",
        planProgress: { completed: 1, total: 2, percent: 50 },
        planProgressTurnId: "A",
      });
      assert.deepStrictEqual(harness.state.sessions.get(sessionId).planProgress,
        { completed: 1, total: 2, percent: 50 });

      official("attention", "Stop", "A");
      official("thinking", "UserPromptSubmit", "B");
      assert.strictEqual(harness.state.sessions.get(sessionId).planProgress, null);

      monitor.emit(rawSessionId, "working", "response_item:function_call", {
        turnId: "A",
        planProgress: { completed: 1, total: 2, percent: 50 },
        planProgressTurnId: "A",
      });

      assert.strictEqual(harness.state.sessions.get(sessionId).state, "thinking");
      assert.strictEqual(harness.state.sessions.get(sessionId).planProgress, null);

      monitor.emit(rawSessionId, "idle", "event_msg:token_count", {
        turnId: "A",
        planProgress: { completed: 1, total: 2, percent: 50 },
        planProgressTurnId: "A",
      });
      assert.strictEqual(harness.state.sessions.get(sessionId).planProgress, null);
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("never writes local JSONL plan metadata into a WSL Codex row with the same key", () => {
    const instances = [];
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => makeFakeMonitorClass(instances),
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {}, isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
    });
    const rawSessionId = "codex:wsl-collision";
    const sessionId = localSessionKey(rawSessionId);
    try {
      runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", {
        agentId: "codex", hookSource: "codex-official",
        profileId: "local", rawSessionId, wslDistro: "Ubuntu", turnId: "A",
      });
      assert.strictEqual(harness.state.sessions.get(sessionId).wslDistro, "Ubuntu");
      const before = harness.state.sessions.get(sessionId).updatedAt;
      runtime.startCodexLogMonitor().emit(rawSessionId, "idle", "event_msg:token_count", {
        turnId: "A", planProgressTurnId: "A", planProgress: { completed: 2, total: 2 },
      });
      assert.strictEqual(harness.state.sessions.get(sessionId).planProgress, null);
      assert.strictEqual(harness.state.sessions.get(sessionId).updatedAt, before);
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  for (const [label, provenance] of [
    ["WSL host", { host: "wsl:Ubuntu", wslDistro: "Ubuntu" }],
    ["WSL marker", { wslDistro: "Ubuntu" }],
    ["remote host", { host: "ssh:workstation" }],
    ["remote profile", { profileId: "remote-workstation" }],
  ]) {
    it(`does not recover a local question's plan into an existing ${label} row`, () => {
      const instances = [];
      const harness = makeRealStateHarness();
      const runtime = createAgentRuntimeMain({
        loadCodexLogMonitor: () => makeFakeMonitorClass(instances),
        loadCodexAgent: () => ({ id: "codex" }),
        codexSubagentClassifier: {}, isAgentEnabled: () => true,
        getStateRuntime: () => harness.state,
        updateSession: (...args) => harness.state.updateSession(...args),
        showCodexUserInputBubble: () => true,
      });
      const rawSessionId = "codex:question-collision";
      const sessionId = localSessionKey(rawSessionId);
      try {
        runtime.updateSessionFromServer(sessionId, "thinking", "UserPromptSubmit", {
          agentId: "codex", hookSource: "codex-official", profileId: "local",
          rawSessionId, turnId: "A", ...provenance,
        });
        const before = harness.state.sessions.get(sessionId).updatedAt;
        runtime.startCodexLogMonitor().options.onUserInputRequest(rawSessionId, {
          callId: "question-1",
          questions: [{ id: "choice", header: "Choice", question: "Continue?", options: [] }],
          autoResolutionMs: null,
        }, {
          turnId: "A", userInputReplay: true, sourcePid: 42, agentPid: 42, cwd: "/repo",
          planProgress: { completed: 2, total: 4 }, planProgressTurnId: "A",
        });
        const session = harness.state.sessions.get(sessionId);
        assert.equal(session.planProgress, null);
        assert.equal(session.updatedAt, before);
        for (const [key, value] of Object.entries(provenance)) assert.equal(session[key], value);
      } finally {
        runtime.cleanup();
        harness.state.cleanup();
      }
    });
  }

  it("recovers a pending Codex question's matching plan after the session card is created", () => {
    const instances = [];
    const harness = makeRealStateHarness();
    const shown = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
      showCodexUserInputBubble: (input) => { shown.push(input); return true; },
    });
    const rawSessionId = "codex:recovered-question";
    const sessionId = localSessionKey(rawSessionId);
    const extra = {
      turnId: "question-turn", userInputReplay: true, sourcePid: 42, agentPid: 42, cwd: "/repo",
      planProgress: { completed: 2, total: 4, percent: 50 },
      planProgressTurnId: "question-turn",
    };
    const questions = [{ id: "choice", header: "Choice", question: "Continue?", options: [] }];
    try {
      const monitor = runtime.startCodexLogMonitor();
      // Backfill's metadata-only event arrives before the card exists.
      monitor.emit(rawSessionId, "idle", "event_msg:token_count", extra);
      assert.strictEqual(harness.state.sessions.has(sessionId), false);
      monitor.options.onUserInputRequest(rawSessionId, {
        callId: "call1", questions, autoResolutionMs: null,
      }, extra);
      assert.strictEqual(shown.length, 1);
      assert.deepStrictEqual(harness.state.sessions.get(sessionId).planProgress,
        { completed: 2, total: 4, percent: 50 });
      assert.equal(Object.hasOwn(harness.state.sessions.get(sessionId), "codexTurnId"), false);
      monitor.options.onUserInputRequest(rawSessionId, {
        callId: "call-next", questions, autoResolutionMs: null,
      }, { ...extra, planProgress: { completed: 3, total: 4 } });
      assert.deepStrictEqual(harness.state.sessions.get(sessionId).planProgress,
        { completed: 3, total: 4, percent: 75 });
      // A pending question referencing an older turn cannot take a newer
      // checklist even though both events share the same session key.
      monitor.options.onUserInputRequest(rawSessionId, {
        callId: "call2", questions, autoResolutionMs: null,
      }, { ...extra, turnId: "old-turn" });
      assert.deepStrictEqual(harness.state.sessions.get(sessionId).planProgress,
        { completed: 3, total: 4, percent: 75 });
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
    }
  });

  it("bypasses the local fence for remote official hooks and resets tracking on Codex clear", () => {
    const updates = [];
    const clearCalls = [];
    const runtime = createAgentRuntimeMain({
      codexSubagentClassifier: {},
      updateSession: (...args) => updates.push(args),
      getStateRuntime: () => ({
        clearSessionsByAgent: (...args) => { clearCalls.push(args); return 1; },
      }),
    });

    const remoteOpts = {
      agentId: "codex",
      hookSource: "codex-official",
      profileId: "remote-box",
      turnId: "A",
    };
    runtime.updateSessionFromServer("remote-session", "idle", "Stop", remoteOpts);
    runtime.updateSessionFromServer("remote-session", "working", "PostToolUse", remoteOpts);
    assert.deepStrictEqual(updates.map((call) => call[2]), ["Stop", "PostToolUse"]);

    const localOpts = { ...remoteOpts, profileId: "local" };
    runtime.updateSessionFromServer("local-session", "idle", "Stop", localOpts);
    assert.ok(runtime.getCodexTurnFenceSnapshot("local-session"));
    assert.ok(runtime.getCodexOfficialActivitySnapshot("local-session"));
    assert.strictEqual(runtime.clearSessionsByAgent("codex"), 1);
    assert.strictEqual(runtime.getCodexTurnFenceSnapshot("local-session"), null);
    assert.strictEqual(runtime.getCodexOfficialActivitySnapshot("local-session"), null);
    assert.deepStrictEqual(clearCalls, [["codex"]]);
  });

  it("clears the Qoder title tracker on disable and shutdown", () => {
    let clears = 0;
    const runtime = createAgentRuntimeMain({
      codexSubagentClassifier: {},
      qoderSessionTitleTracker: { clear: () => { clears++; return 1; } },
      getStateRuntime: () => ({ clearSessionsByAgent: () => 2 }),
    });
    assert.strictEqual(runtime.clearSessionsByAgent("qoder"), 2);
    assert.strictEqual(clears, 1);
    runtime.cleanup();
    assert.strictEqual(clears, 2);
  });

  // ── Local Codex archive lifecycle (#655) ────────────────────────────────
  const ARCHIVE_UUID = {
    a: "019d23d4-f1a9-7633-b9c7-758327137228",
    b: "019d23d4-f1a9-7633-b9c7-758327137229",
    c: "019d23d4-f1a9-7633-b9c7-75832713722a",
    d: "019d23d4-f1a9-7633-b9c7-75832713722b",
    e: "019d23d4-f1a9-7633-b9c7-75832713722c",
    f: "019d23d4-f1a9-7633-b9c7-75832713722d",
  };

  function makeTempArchiveHome() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-archive-runtime-"));
    const archiveDir = path.join(root, "archived_sessions");
    fs.mkdirSync(archiveDir);
    return { root, archiveDir };
  }

  function archiveSessionMetaLine(id) {
    return JSON.stringify({
      timestamp: "2026-03-25T15:10:51.000Z",
      type: "session_meta",
      payload: { id, session_id: id, cwd: "/repo" },
    });
  }

  function writeArchivedRollout(archiveDir, bare) {
    const filePath = path.join(archiveDir, `rollout-2026-03-25T15-10-51-${bare}.jsonl`);
    fs.writeFileSync(filePath, `${archiveSessionMetaLine(bare)}\n`);
    return filePath;
  }

  function makeArchiveRuntimeHarness({ root, extraOptions = {} } = {}) {
    const instances = [];
    const FakeMonitor = makeFakeMonitorClass(instances);
    const harness = makeRealStateHarness();
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
      loadCodexArchiveTracker: () => require("../src/codex-archive-tracker"),
      codexArchiveOptions: {
        codexHome: root,
        setInterval: () => 0,
        clearInterval: () => {},
      },
      ...extraOptions,
    });
    const monitor = runtime.startCodexLogMonitor();
    return { runtime, monitor, harness, instances };
  }

  it("does not build an archive tracker unless a loader is composed", () => {
    const instances = [];
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => makeFakeMonitorClass(instances),
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
    });
    runtime.startCodexLogMonitor();
    assert.strictEqual(runtime.getCodexArchiveTracker(), null);
    assert.strictEqual(
      runtime.shouldSuppressCodexArchive(`codex:${ARCHIVE_UUID.a}`, { agentId: "codex", profileId: "local" }),
      false
    );
    runtime.cleanup();
  });

  it("retires a local Codex task on archive evidence, suppresses late callbacks, and resumes after unarchive", async () => {
    const { root, archiveDir } = makeTempArchiveHome();
    const { runtime, monitor, harness } = makeArchiveRuntimeHarness({ root });
    const bare = ARCHIVE_UUID.a;
    const raw = `codex:${bare}`;
    const id = localSessionKey(raw);
    const official = (state, event) => runtime.updateSessionFromServer(id, state, event, {
      agentId: "codex",
      hookSource: "codex-official",
      profileId: "local",
      rawSessionId: raw,
      sourcePid: 42,
      turnId: "A",
    });
    try {
      assert.notStrictEqual(official("working", "UserPromptSubmit"), false);
      assert.notStrictEqual(official("attention", "Stop"), false);
      assert.ok(harness.state.sessions.get(id));
      const completionSoundsBefore = harness.sounds.filter((name) => name === "complete").length;

      const archivedPath = writeArchivedRollout(archiveDir, bare);
      await runtime.getCodexArchiveTracker().scanNow();

      assert.strictEqual(harness.state.sessions.get(id), undefined);
      assert.strictEqual(
        harness.sounds.filter((name) => name === "complete").length,
        completionSoundsBefore,
        "archive retirement is not a completion"
      );

      assert.strictEqual(official("working", "PostToolUse"), false);
      assert.strictEqual(harness.state.sessions.get(id), undefined);
      monitor.emit(raw, "working", "response_item:function_call", { turnId: "A" });
      assert.strictEqual(harness.state.sessions.get(id), undefined);

      fs.unlinkSync(archivedPath);
      await runtime.getCodexArchiveTracker().scanNow();
      assert.notStrictEqual(official("thinking", "UserPromptSubmit"), false);
      assert.ok(harness.state.sessions.get(id), "fresh activity after unarchive recreates the task");
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("archive evidence revokes a rowless agent-exit recovery so unarchive cannot revive its old turn", async () => {
    const { root, archiveDir } = makeTempArchiveHome();
    const bare = ARCHIVE_UUID.d;
    const raw = `codex:${bare}`;
    const id = localSessionKey(raw);
    const transcriptPath = path.join(root, "rollout-live.jsonl");
    const alive = new Set([42]);
    const harness = makeRealStateHarness({ ctxOverrides: {
      processKill: (pid) => {
        if (alive.has(pid)) return true;
        const error = new Error("synthetic dead process");
        error.code = "ESRCH";
        throw error;
      },
    } });
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => makeFakeMonitorClass([]),
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
      loadCodexArchiveTracker: () => require("../src/codex-archive-tracker"),
      codexArchiveOptions: {
        codexHome: root,
        setInterval: () => 0,
        clearInterval: () => {},
      },
    });
    const monitor = runtime.startCodexLogMonitor();
    try {
      runtime.updateSessionFromServer(id, "thinking", "UserPromptSubmit", {
        agentId: "codex", hookSource: "codex-official", profileId: "local", rawSessionId: raw,
        sourcePid: 42, agentPid: 42, transcriptPath, turnId: "A",
      });
      assert.ok(harness.state.sessions.has(id));
      alive.delete(42);
      harness.state.cleanStaleSessions();
      assert.strictEqual(harness.state.sessions.has(id), false);
      assert.strictEqual(
        harness.state.hasRecoverableCodexProcessExit(id, { turnId: "A", transcriptPath }), true);

      writeArchivedRollout(archiveDir, bare);
      await runtime.getCodexArchiveTracker().scanNow();
      assert.strictEqual(
        harness.state.hasRecoverableCodexProcessExit(id, { turnId: "A", transcriptPath }), false,
        "archive evidence revokes the outliving recovery record");
      assert.strictEqual(runtime.getCodexTurnFenceSnapshot(id), null,
        "archive evidence also clears the retired turn's fence");
      fs.unlinkSync(path.join(archiveDir, `rollout-2026-03-25T15-10-51-${bare}.jsonl`));
      await runtime.getCodexArchiveTracker().scanNow();

      monitor.options.onActivity(raw, "thinking", "event_msg:agent_reasoning", {
        turnId: "A", transcriptPath, recapOccurredAt: Date.now(),
      });
      assert.strictEqual(harness.state.sessions.has(id), false, "a retired turn cannot come back after unarchive");
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("archives one local Codex task without touching a sibling sharing the same PID", async () => {
    const { root, archiveDir } = makeTempArchiveHome();
    const { runtime, harness } = makeArchiveRuntimeHarness({ root });
    const rawA = `codex:${ARCHIVE_UUID.b}`;
    const rawB = `codex:${ARCHIVE_UUID.c}`;
    const idA = localSessionKey(rawA);
    const idB = localSessionKey(rawB);
    const opts = (raw) => ({
      agentId: "codex",
      hookSource: "codex-official",
      profileId: "local",
      rawSessionId: raw,
      sourcePid: 42,
    });
    try {
      runtime.updateSessionFromServer(idA, "attention", "Stop", opts(rawA));
      runtime.updateSessionFromServer(idB, "attention", "Stop", opts(rawB));
      writeArchivedRollout(archiveDir, ARCHIVE_UUID.b);
      await runtime.getCodexArchiveTracker().scanNow();

      assert.strictEqual(harness.state.sessions.get(idA), undefined);
      assert.ok(harness.state.sessions.get(idB));
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not retire a remote Codex session that collides on the raw id", async () => {
    const { root, archiveDir } = makeTempArchiveHome();
    const { runtime, harness } = makeArchiveRuntimeHarness({ root });
    const bare = ARCHIVE_UUID.d;
    const raw = `codex:${bare}`;
    const localId = localSessionKey(raw);
    const remoteId = makeSessionKey({ profileId: "profile-a", rawSessionId: raw });
    try {
      runtime.updateSessionFromServer(localId, "attention", "Stop", {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId: raw,
        sourcePid: 42,
      });
      runtime.updateSessionFromServer(remoteId, "attention", "Stop", {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "profile-a",
        rawSessionId: raw,
        host: "box",
        turnId: "R",
      });
      writeArchivedRollout(archiveDir, bare);
      await runtime.getCodexArchiveTracker().scanNow();

      assert.strictEqual(harness.state.sessions.get(localId), undefined);
      assert.ok(harness.state.sessions.get(remoteId));
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("scopes archive suppression to local Codex and rejects non-canonical ids", () => {
    const bare = ARCHIVE_UUID.e;
    const runtime = createAgentRuntimeMain({
      codexSubagentClassifier: {},
      codexArchiveTracker: { isArchived: (raw) => raw === bare, start() {}, stop() {} },
    });
    const raw = `codex:${bare}`;
    assert.strictEqual(runtime.shouldSuppressCodexArchive(raw, { agentId: "codex", profileId: "local" }), true);
    assert.strictEqual(runtime.shouldSuppressCodexArchive(bare, { agentId: "codex" }), true);
    assert.strictEqual(runtime.shouldSuppressCodexArchive(raw, { agentId: "codex", profileId: "profile-a" }), false);
    assert.strictEqual(
      runtime.shouldSuppressCodexArchive(raw, { agentId: "codex", profileId: "local", wslDistro: "Ubuntu" }),
      false
    );
    assert.strictEqual(
      runtime.shouldSuppressCodexArchive(raw, { agentId: "codex", profileId: "local", host: "box" }),
      false
    );
    assert.strictEqual(runtime.shouldSuppressCodexArchive(raw, { agentId: "claude-code", profileId: "local" }), false);
    assert.strictEqual(runtime.shouldSuppressCodexArchive("not-a-uuid", { agentId: "codex", profileId: "local" }), false);
  });

  it("gates archived local Codex lifecycle including a late PermissionRequest card", () => {
    const bare = ARCHIVE_UUID.e;
    const raw = `codex:${bare}`;
    const updates = [];
    const runtime = createAgentRuntimeMain({
      codexSubagentClassifier: {},
      codexArchiveTracker: { isArchived: () => true, start() {}, stop() {} },
      updateSession: (...args) => updates.push(args),
    });
    const opts = {
      agentId: "codex",
      profileId: "local",
      rawSessionId: raw,
      hookSource: "codex-official",
    };
    runtime.updateSessionFromServer(localSessionKey(raw), "working", "PreToolUse", opts);
    runtime.updateSessionFromServer(localSessionKey(raw), "notification", "PermissionRequest", opts);
    assert.strictEqual(updates.length, 0);
  });

  it("revokes the archived session's automation grant before dismissal and leaves siblings untouched", async () => {
    const { root, archiveDir } = makeTempArchiveHome();
    const raw = `codex:${ARCHIVE_UUID.a}`;
    const id = localSessionKey(raw);
    const otherRaw = `codex:${ARCHIVE_UUID.b}`;
    const otherId = localSessionKey(otherRaw);
    const harness = makeRealStateHarness();
    const lifecycleEnds = [];
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => makeFakeMonitorClass([]),
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      getStateRuntime: () => harness.state,
      updateSession: (...args) => harness.state.updateSession(...args),
      loadCodexArchiveTracker: () => require("../src/codex-archive-tracker"),
      codexArchiveOptions: {
        codexHome: root,
        setInterval: () => 0,
        clearInterval: () => {},
      },
      onCodexArchiveLifecycleEnd: (payload) => {
        // The grant/candidate must be revoked while the session still exists,
        // i.e. before dismissal and before any async authorization could land.
        lifecycleEnds.push({
          ...payload,
          sessionPresent: harness.state.sessions.has(payload.sessionId),
        });
      },
    });
    try {
      runtime.startCodexLogMonitor();
      runtime.updateSessionFromServer(id, "attention", "Stop", {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId: raw,
        sourcePid: 42,
      });
      runtime.updateSessionFromServer(otherId, "attention", "Stop", {
        agentId: "codex",
        hookSource: "codex-official",
        profileId: "local",
        rawSessionId: otherRaw,
        sourcePid: 42,
      });
      const completionSoundsBefore = harness.sounds.filter((name) => name === "complete").length;

      writeArchivedRollout(archiveDir, ARCHIVE_UUID.a);
      await runtime.getCodexArchiveTracker().scanNow();

      assert.deepStrictEqual(lifecycleEnds, [{
        agentId: "codex",
        sessionId: id,
        reason: "codex-session-archived",
        sessionPresent: true,
      }]);
      assert.strictEqual(harness.state.sessions.get(id), undefined);
      assert.ok(harness.state.sessions.get(otherId), "a sibling task keeps its card");
      assert.strictEqual(
        harness.sounds.filter((name) => name === "complete").length,
        completionSoundsBefore,
        "archive retirement is not a completion"
      );

      // Unarchive must not resurrect a stale grant: a fresh archive cycle has
      // no lifecycle-end to replay.
      fs.unlinkSync(path.join(archiveDir, `rollout-2026-03-25T15-10-51-${ARCHIVE_UUID.a}.jsonl`));
      await runtime.getCodexArchiveTracker().scanNow();
      assert.strictEqual(lifecycleEnds.length, 1);
    } finally {
      runtime.cleanup();
      harness.state.cleanup();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("suppresses archived JSONL lifecycle and passive user-input cards but keeps quota/context", () => {
    const instances = [];
    const calls = [];
    const quotaCalls = [];
    const metadataCalls = [];
    const shown = [];
    const bare = ARCHIVE_UUID.f;
    const raw = `codex:${bare}`;
    const FakeMonitor = makeFakeMonitorClass(instances);
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => FakeMonitor,
      loadCodexAgent: () => ({ id: "codex" }),
      codexSubagentClassifier: {},
      isAgentEnabled: () => true,
      codexArchiveTracker: { isArchived: (value) => value === bare, start() {}, stop() {} },
      updateSession: (...args) => calls.push(["update", ...args]),
      getStateRuntime: () => ({
        updateAccountQuota: (...args) => quotaCalls.push(args),
        updateSessionMetadata: (...args) => metadataCalls.push(args),
      }),
      showCodexUserInputBubble: (input) => { shown.push(input); return true; },
      clearCodexUserInputBubbles: (...args) => calls.push(["clear", ...args]),
    });
    const monitor = runtime.startCodexLogMonitor();

    monitor.emit(raw, "working", "response_item:function_call", {
      turnId: "A",
      contextUsage: { used: 10, limit: 100, percent: 10, source: "codex" },
      codexQuota: { codexFiveHour: { usedPercent: 1, resetAt: 1 } },
    });
    assert.strictEqual(calls.filter((call) => call[0] === "update").length, 0);
    assert.strictEqual(metadataCalls.length, 1);
    assert.strictEqual(quotaCalls.length, 1);

    monitor.options.onUserInputRequest(raw, {
      callId: "call-1",
      questions: [],
      autoResolutionMs: null,
    }, { recapOccurredAt: Date.now(), turnId: "A" });
    assert.strictEqual(shown.length, 0);
  });

  it("starts the archive tracker on an enable/install command even when the pre-commit gate is still false", () => {
    let starts = 0;
    let stops = 0;
    const runtime = createAgentRuntimeMain({
      codexSubagentClassifier: {},
      // Settings calls startMonitorForAgent inside the pre-commit window, where
      // the persisted gate it just wrote is not observable yet.
      isAgentEnabled: () => false,
      codexArchiveTracker: {
        isArchived: () => false,
        start: () => { starts += 1; },
        stop: () => { stops += 1; },
      },
    });
    runtime.startMonitorForAgent("codex");
    assert.strictEqual(starts, 1);
    runtime.startMonitorForAgent("claude-code");
    assert.strictEqual(starts, 1);
    runtime.stopMonitorForAgent("codex");
    assert.strictEqual(stops, 1);
    runtime.clearSessionsByAgent("codex");
    assert.strictEqual(stops, 2);
    runtime.cleanup();
    assert.strictEqual(stops, 3);
    runtime.startMonitorForAgent("codex");
    assert.strictEqual(starts, 1, "a disposed runtime must not revive the tracker");
  });

  it("still respects the persisted gate when constructing the monitor at startup", () => {
    let starts = 0;
    const runtime = createAgentRuntimeMain({
      codexSubagentClassifier: {},
      loadCodexLogMonitor: () => makeFakeMonitorClass([]),
      loadCodexAgent: () => ({ id: "codex" }),
      isAgentEnabled: () => false,
      codexArchiveTracker: { isArchived: () => false, start: () => { starts += 1; }, stop() {} },
    });
    runtime.startCodexLogMonitor();
    assert.strictEqual(starts, 0);
    runtime.cleanup();
  });
});
