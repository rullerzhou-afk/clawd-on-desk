"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const themeLoader = require("../src/theme-loader");
const { createTranslator } = require("../src/i18n");
const { normalizeFocusResultPayload } = require("../src/focus")({}).__test;
const { getSessionFocusTarget, getSessionFocusWtHwnd, mergeSessionFocusEntry } = require("../src/session-focus");
const {
  focusCodeBuddyIdeTarget,
  focusCodexThreadTarget,
  focusDshDesktopTarget,
} = require("../src/session-focus-handoff");

themeLoader.init(path.join(__dirname, "..", "src"));

function createStateHarness(extraCtx = {}) {
  const sounds = [];
  let taskbarFlashes = 0;
  const recapRecords = [];
  const broadcasts = [];
  const alivePids = new Set(extraCtx.alivePids || []);
  const noop = () => {};
  const ctx = {
    lang: "en",
    theme: themeLoader.loadTheme("clawd"),
    doNotDisturb: false,
    pendingPermissions: [],
    processKill: (pid) => {
      if (alivePids.has(pid)) return true;
      const err = new Error("ESRCH");
      err.code = "ESRCH";
      throw err;
    },
    focusHostPlatform: "win32",
    playSound: (name) => sounds.push(name),
    flashTaskbar: () => { taskbarFlashes += 1; },
    recapSink: { record: (entry) => { recapRecords.push(entry); return true; } },
    broadcastSessionSnapshot: (snapshot) => broadcasts.push(snapshot),
    sendToRenderer: noop,
    syncHitWin: noop,
    sendToHitWin: noop,
    miniPeekIn: noop,
    miniPeekOut: noop,
    buildContextMenu: noop,
    buildTrayMenu: noop,
    ...extraCtx,
  };
  ctx.t = createTranslator(() => ctx.lang);
  const state = require("../src/state")(ctx);
  return { state, ctx, sounds, getTaskbarFlashes: () => taskbarFlashes, recapRecords, broadcasts, alivePids };
}

describe("manual unread state lifecycle", () => {
  it("marks settled done/idle sessions unread in memory without side effects and rejects non-settled sessions", () => {
    const { state, ctx, sounds, getTaskbarFlashes, recapRecords } = createStateHarness();
    state.updateSession("s-done", "thinking", "UserPromptSubmit", { agentId: "claude-code" });
    state.updateSession("s-done", "attention", "Stop", { agentId: "claude-code" });
    state.updateSession("s-idle", "idle", "SessionStart", { agentId: "claude-code" });
    state.updateSession("s-work", "working", "PreToolUse", { agentId: "claude-code" });
    state.updateSession("s-interrupted", "idle", "StopFailure", { agentId: "claude-code" });
    state.updateSession("s-elicitation", "idle", "Elicitation", { agentId: "claude-code" });
    state.updateSession("s-headless", "idle", "Stop", { agentId: "claude-code", headless: true });

    const doneUpdatedAtBefore = state.sessions.get("s-done").updatedAt;
    const soundsBefore = sounds.length;
    const flashesBefore = getTaskbarFlashes();
    const recapBefore = recapRecords.length;

    const r1 = state.setSessionManualUnread("s-done", true);
    assert.deepStrictEqual(r1, { status: "ok", manuallyUnread: true });
    assert.strictEqual(state.sessions.get("s-done").updatedAt, doneUpdatedAtBefore, "must not bump updatedAt");
    assert.strictEqual(sounds.length, soundsBefore, "must not play sounds");
    assert.strictEqual(getTaskbarFlashes(), flashesBefore, "must not flash taskbar");
    assert.strictEqual(recapRecords.length, recapBefore, "must not record recap");

    // Idempotent second mark.
    assert.deepStrictEqual(state.setSessionManualUnread("s-done", true), { status: "noop", manuallyUnread: true });

    // Idle settled session is eligible and gets strictly later manuallyUnreadAt.
    const r2 = state.setSessionManualUnread("s-idle", true);
    assert.deepStrictEqual(r2, { status: "ok", manuallyUnread: true });
    assert.ok(state.sessions.get("s-idle").manuallyUnreadAt > state.sessions.get("s-done").manuallyUnreadAt);

    // Non-settled / interrupted / waiting / headless / missing sessions are rejected.
    for (const id of ["s-work", "s-interrupted", "s-elicitation", "s-headless"]) {
      assert.deepStrictEqual(state.setSessionManualUnread(id, true), { status: "ineligible", manuallyUnread: false }, id);
    }
    assert.deepStrictEqual(state.setSessionManualUnread("missing", true), { status: "not-found", manuallyUnread: false });

    // Blocking pending permission on a settled session makes it ineligible.
    state.updateSession("s-wait", "idle", "Stop", { agentId: "claude-code" });
    ctx.pendingPermissions.push({ sessionId: "s-wait", agentId: "claude-code", res: {} });
    assert.deepStrictEqual(state.setSessionManualUnread("s-wait", true), { status: "ineligible", manuallyUnread: false });
    ctx.pendingPermissions.length = 0;

    // Active delegated Codex subagent makes parent ineligible.
    state.updateSession("s-codex", "idle", "Stop", { agentId: "codex" });
    assert.strictEqual(
      state.updateCodexSubagentActivity("s-codex", {
        childId: "019e115a-4df2-7ed0-b90e-8e6345aca777",
        turnId: "turn-1",
        phase: "start",
        occurredAt: Date.now(),
      }),
      true
    );
    assert.deepStrictEqual(state.setSessionManualUnread("s-codex", true), { status: "ineligible", manuallyUnread: false });

    // Explicit clear works and is idempotent.
    assert.deepStrictEqual(state.setSessionManualUnread("s-done", false), { status: "ok", manuallyUnread: false });
    assert.deepStrictEqual(state.setSessionManualUnread("s-done", false), { status: "noop", manuallyUnread: false });
    state.cleanup();
  });

  it("keeps manual unread strictly independent from requiresCompletionAck / ackCompletion", () => {
    const { state } = createStateHarness();
    state.updateSession("remote-codex", "attention", "Stop", { agentId: "codex", host: "devbox" });
    assert.strictEqual(state.sessions.get("remote-codex").requiresCompletionAck, true);

    assert.deepStrictEqual(state.setSessionManualUnread("remote-codex", true), { status: "ok", manuallyUnread: true });
    assert.strictEqual(state.sessions.get("remote-codex").requiresCompletionAck, true, "marking unread must not alter ack");
    assert.strictEqual(state.sessions.get("remote-codex").ackedAt, undefined, "marking unread must not stamp ackedAt");

    // Acknowledging completion must NOT clear manual unread.
    assert.strictEqual(state.ackSessionCompletion("remote-codex"), true);
    assert.strictEqual(state.sessions.get("remote-codex").requiresCompletionAck, false);
    assert.strictEqual(state.sessions.get("remote-codex").manuallyUnread, true);

    // Clearing manual unread leaves ack state untouched.
    assert.deepStrictEqual(state.setSessionManualUnread("remote-codex", false), { status: "ok", manuallyUnread: false });
    assert.strictEqual(state.sessions.get("remote-codex").requiresCompletionAck, false);
    state.cleanup();
  });

  it("preserves remote Codex manual unread through sleeping stale-cleanup until new work starts", () => {
    const { state } = createStateHarness();
    const id = "remote-codex";
    const opts = { agentId: "codex", host: "devbox" };
    state.updateSession(id, "attention", "Stop", opts);
    assert.strictEqual(state.setSessionManualUnread(id, true).status, "ok");
    const stamp = state.sessions.get(id).manuallyUnreadAt;

    state.updateSession(id, "sleeping", "stale-cleanup", opts);
    assert.strictEqual(state.sessions.get(id).state, "idle");
    assert.strictEqual(state.sessions.get(id).manuallyUnread, true);
    assert.strictEqual(state.sessions.get(id).manuallyUnreadAt, stamp);

    state.updateSession(id, "thinking", "UserPromptSubmit", opts);
    assert.strictEqual(state.sessions.get(id).manuallyUnread, false);
    assert.strictEqual(state.sessions.get(id).manuallyUnreadAt, null);
    state.cleanup();
  });

  it("preserves manual unread on SessionEnd for a local Codex session still replyable through Telegram", () => {
    const { state, broadcasts } = createStateHarness({ hasReplyableCompletionMapping: () => true });
    const id = "s-replyable";
    state.updateSession(id, "attention", "Stop", { agentId: "codex" });
    assert.strictEqual(state.setSessionManualUnread(id, true).status, "ok");
    const stamp = state.sessions.get(id).manuallyUnreadAt;
    const broadcastsBeforeEnd = broadcasts.length;

    state.updateSession(id, "idle", "SessionEnd", { agentId: "codex" });
    assert.strictEqual(state.sessions.get(id).manuallyUnread, true);
    assert.strictEqual(state.sessions.get(id).manuallyUnreadAt, stamp);
    assert.strictEqual(broadcasts.length, broadcastsBeforeEnd);
    state.cleanup();
  });

  it("preserves manual unread across trailing Notification, SubagentStop, token_count, duplicate Stop, and metadata updates", () => {
    const { state } = createStateHarness();
    state.updateSession("s1", "thinking", "UserPromptSubmit", { agentId: "claude-code" });
    state.updateSession("s1", "attention", "Stop", { agentId: "claude-code" });
    assert.deepStrictEqual(state.setSessionManualUnread("s1", true), { status: "ok", manuallyUnread: true });
    const stamp = state.sessions.get("s1").manuallyUnreadAt;

    state.updateSessionMetadata("s1", { sessionTitle: "Renamed", model: "claude-opus", contextUsage: { used: 1000, limit: 10000, percent: 10 } });
    assert.strictEqual(state.sessions.get("s1").manuallyUnread, true);
    assert.strictEqual(state.sessions.get("s1").manuallyUnreadAt, stamp);

    state.updateSession("s1", "notification", "Notification", { agentId: "claude-code" });
    assert.strictEqual(state.sessions.get("s1").manuallyUnread, true, "trailing Notification preserves manual unread");

    state.updateSession("s1", "working", "SubagentStop", { agentId: "claude-code" });
    assert.strictEqual(state.sessions.get("s1").manuallyUnread, true, "trailing SubagentStop preserves manual unread");

    state.updateSession("s1", "idle", "subagentStop", { agentId: "copilot-cli" });
    assert.strictEqual(state.sessions.get("s1").manuallyUnread, true, "trailing subagentStop preserves manual unread");

    state.updateSession("s1", "idle", "SessionEnd", { agentId: "claude-code", subagentId: "child-1" });
    assert.strictEqual(state.sessions.get("s1").manuallyUnread, true, "trailing subagent-scoped SessionEnd preserves manual unread");

    state.updateSession("s1", "idle", "event_msg:token_count", { agentId: "codex" });
    assert.strictEqual(state.sessions.get("s1").manuallyUnread, true, "trailing token_count preserves manual unread");

    // Duplicate Stop on an already-stopped session preserves manual unread.
    state.updateSession("s2", "thinking", "UserPromptSubmit", { agentId: "codex" });
    state.updateSession("s2", "attention", "Stop", { agentId: "codex" });
    state.setSessionManualUnread("s2", true);
    state.updateSession("s2", "attention", "Stop", { agentId: "codex" });
    assert.strictEqual(state.sessions.get("s2").manuallyUnread, true, "duplicate Stop preserves manual unread");

    // Antigravity trailing PostToolUse drop preserves manual unread.
    state.updateSession("s-agy", "thinking", "UserPromptSubmit", { agentId: "antigravity-cli" });
    state.updateSession("s-agy", "attention", "Stop", { agentId: "antigravity-cli" });
    state.setSessionManualUnread("s-agy", true);
    state.updateSession("s-agy", "working", "PostToolUse", { agentId: "antigravity-cli" });
    assert.strictEqual(state.sessions.get("s-agy").manuallyUnread, true);
    state.cleanup();
  });

  it("clears manual unread when a session resumes active work, asks for input, or is removed/cleaned/evicted", () => {
    const { state, ctx } = createStateHarness({
      getStaleConfig: () => ({ sessionStaleMs: 1000, workingStaleMs: 5000, detachedIdleStaleMs: 1000 }),
    });

    // New prompt clears.
    state.updateSession("s-prompt", "attention", "Stop", { agentId: "claude-code" });
    state.setSessionManualUnread("s-prompt", true);
    state.updateSession("s-prompt", "thinking", "UserPromptSubmit", { agentId: "claude-code" });
    assert.strictEqual(state.sessions.get("s-prompt").manuallyUnread, false);

    // PreToolUse clears.
    state.updateSession("s-tool", "attention", "Stop", { agentId: "claude-code" });
    state.setSessionManualUnread("s-tool", true);
    state.updateSession("s-tool", "working", "PreToolUse", { agentId: "claude-code" });
    assert.strictEqual(state.sessions.get("s-tool").manuallyUnread, false);

    // PermissionRequest clears for the owning agent, not on a cross-agent raw-id collision.
    state.updateSession("s-perm", "attention", "Stop", { agentId: "claude-code" });
    state.setSessionManualUnread("s-perm", true);
    state.updateSession("s-perm", "notification", "PermissionRequest", { agentId: "codex" });
    assert.strictEqual(state.sessions.get("s-perm").manuallyUnread, true);
    state.updateSession("s-perm", "notification", "PermissionRequest", { agentId: "claude-code" });
    assert.strictEqual(state.sessions.get("s-perm").manuallyUnread, false);

    // refreshPendingAttention adding a waiting card clears.
    state.updateSession("s-wait", "attention", "Stop", { agentId: "claude-code" });
    state.setSessionManualUnread("s-wait", true);
    ctx.pendingPermissions.push({ sessionId: "s-wait", agentId: "claude-code", res: {} });
    state.refreshPendingAttention();
    assert.strictEqual(state.sessions.get("s-wait").manuallyUnread, false);
    ctx.pendingPermissions.length = 0;

    // Normal SessionEnd and dismissSession remove the row.
    state.updateSession("s-end", "attention", "Stop", { agentId: "claude-code" });
    state.setSessionManualUnread("s-end", true);
    state.updateSession("s-end", "idle", "SessionEnd", { agentId: "claude-code" });
    assert.strictEqual(state.sessions.has("s-end"), false);

    state.updateSession("s-dismiss", "attention", "Stop", { agentId: "claude-code" });
    state.setSessionManualUnread("s-dismiss", true);
    assert.strictEqual(state.dismissSession("s-dismiss"), true);
    assert.strictEqual(state.sessions.has("s-dismiss"), false);

    // Manual unread does NOT block stale cleanup.
    state.updateSession("s-stale", "attention", "Stop", { agentId: "claude-code" });
    state.setSessionManualUnread("s-stale", true);
    state.sessions.get("s-stale").updatedAt = Date.now() - 5000;
    state.cleanStaleSessions();
    assert.strictEqual(state.sessions.has("s-stale"), false, "manual unread must not block stale cleanup");

    // Manual unread does NOT block MAX_SESSIONS eviction.
    const evictHarness = createStateHarness();
    evictHarness.state.updateSession("s-oldest", "attention", "Stop", { agentId: "claude-code" });
    evictHarness.state.setSessionManualUnread("s-oldest", true);
    evictHarness.state.sessions.get("s-oldest").updatedAt = 1;
    for (let i = 0; i < 20; i++) {
      evictHarness.state.updateSession(`s-fill-${i}`, "idle", "SessionStart", { agentId: "claude-code" });
    }
    assert.strictEqual(evictHarness.state.sessions.has("s-oldest"), false, "manual unread must not block eviction");
    evictHarness.state.cleanup();

    state.cleanup();
  });

  it("retains companion-assigned manual-unread sessions in the main snapshot for the main pet marker", () => {
    const { state } = createStateHarness({
      isAgentDisplayedOnMainPet: (agentId) => agentId !== "codex",
    });
    state.updateSession("codex:companion", "attention", "Stop", { agentId: "codex" });
    assert.deepStrictEqual(state.setSessionManualUnread("codex:companion", true), { status: "ok", manuallyUnread: true });
    const entry = state.buildSessionSnapshot().sessions.find((s) => s.id === "codex:companion");
    assert.strictEqual(entry.manuallyUnread, true);
    assert.strictEqual(entry.hiddenFromHud, false);
    state.cleanup();
  });
});

describe("confirmed focus clearing of manual unread", () => {
  function runMainFocusSlice({ platform = "win32", sessionOverrides = {}, stubs = {} } = {}) {
    const mainSource = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
    const begin = mainSource.indexOf("function focusTerminalSession(");
    const end = mainSource.indexOf("function hideDashboardSession(", begin);
    assert.ok(begin >= 0 && end > begin);

    const { state } = createStateHarness({ focusHostPlatform: platform });
    const id = sessionOverrides.id || "s-target";
    state.updateSession(id, "attention", "Stop", {
      agentId: sessionOverrides.agentId || "claude-code",
      ...sessionOverrides,
    });
    assert.deepStrictEqual(state.setSessionManualUnread(id, true), { status: "ok", manuallyUnread: true });

    const context = {
      _state: state,
      sessions: state.sessions,
      process: { platform },
      _sessionFocusRuntime: { getAvailability: () => ({ canFocus: true }), verify: async () => null },
      mergeSessionFocusEntry,
      getSessionFocusTarget,
      getSessionFocusWtHwnd,
      focusLog: () => {},
      focusTerminalWindow: () => ({ confirmed: false, reason: "unconfirmed" }),
      focusProcessAppWindow: () => Promise.resolve({ confirmed: false, reason: "no-process-window" }),
      focusCodexThreadTarget,
      focusCodeBuddyIdeTarget,
      focusDshDesktopTarget,
      findCodeBuddyWindowsApp: () => Promise.resolve(null),
      findCodeBuddyMacApp: () => Promise.resolve(null),
      openCodeBuddyMacApp: () => Promise.resolve({ submitted: false }),
      publishDshFocus: () => false,
      shell: { openExternal: () => Promise.reject(new Error("disabled")) },
      ...stubs,
    };
    vm.createContext(context);
    vm.runInContext(mainSource.slice(begin, end), context);
    return { state, id, focus: (opts) => context.focusDashboardSession(id, opts) };
  }

  it("clears manual unread on Windows terminal focus only when foreground is confirmed (and Orca pane succeeds)", async () => {
    // Confirmed foreground -> clears.
    const confirmed = runMainFocusSlice({
      platform: "win32",
      sessionOverrides: { sourcePid: 1234 },
      stubs: {
        focusTerminalWindow: () => Promise.resolve({ confirmed: true, reason: "parent-direct" }),
      },
    });
    await confirmed.focus();
    assert.strictEqual(confirmed.state.sessions.get(confirmed.id).manuallyUnread, false);
    confirmed.state.cleanup();

    // Unconfirmed foreground -> preserves.
    const unconfirmed = runMainFocusSlice({
      platform: "win32",
      sessionOverrides: { sourcePid: 1234 },
      stubs: {
        focusTerminalWindow: () => Promise.resolve({ confirmed: false, reason: "focus-result-timeout" }),
      },
    });
    await unconfirmed.focus();
    assert.strictEqual(unconfirmed.state.sessions.get(unconfirmed.id).manuallyUnread, true);
    unconfirmed.state.cleanup();

    // Orca pane failure with window foreground -> preserves; pane ok -> clears.
    const orcaFail = runMainFocusSlice({
      platform: "win32",
      sessionOverrides: { sourcePid: 1234, orcaPaneKey: "tab:leaf" },
      stubs: {
        focusTerminalWindow: () => Promise.resolve({
          ...normalizeFocusResultPayload({ reason: "orca-window", targetHwnd: "101", foregroundHwnd: "101" }),
          orcaPane: { ok: false, reason: "orca-pane-not-found" },
        }),
      },
    });
    await orcaFail.focus();
    assert.strictEqual(orcaFail.state.sessions.get(orcaFail.id).manuallyUnread, true);
    orcaFail.state.cleanup();

    const orcaOk = runMainFocusSlice({
      platform: "win32",
      sessionOverrides: { sourcePid: 1234, orcaPaneKey: "tab:leaf" },
      stubs: {
        focusTerminalWindow: () => Promise.resolve({
          confirmed: true,
          reason: "orca-window",
          orcaPane: { ok: true, reason: "orca-pane-switched" },
        }),
      },
    });
    await orcaOk.focus();
    assert.strictEqual(orcaOk.state.sessions.get(orcaOk.id).manuallyUnread, false);
    orcaOk.state.cleanup();
  });

  it("accepts matching Windows foreground handles for reminders without relaxing Direct Send confirmation", async () => {
    for (const [reason, targetHwnd, foregroundHwnd, keepUnread] of [
      ["wt-hwnd-from-hook", "101", "101", false],
      ["cached-window", "101", "101", false],
      ["wt-hwnd-from-hook", "101", "202", true],
      ["cached-window", "101", "202", true],
      ["wt-title-ambiguous", null, null, true],
    ]) {
      const outcome = normalizeFocusResultPayload({ reason, targetHwnd, foregroundHwnd });
      assert.strictEqual(outcome.confirmed, false, reason);
      const { state, id, focus } = runMainFocusSlice({
        platform: "win32",
        sessionOverrides: { sourcePid: 1234 },
        stubs: { focusTerminalWindow: async () => outcome },
      });
      await focus();
      assert.strictEqual(state.sessions.get(id).manuallyUnread, keepUnread, `${reason}: foreground ${foregroundHwnd}`);
      state.cleanup();
    }
  });

  it("preserves manual unread when canFocus is false (remote / WebUI / missing terminal info)", () => {
    for (const sessionOverrides of [
      { host: "remote-box" },
      { platform: "webui" },
      {},
    ]) {
      const h = runMainFocusSlice({ platform: "win32", sessionOverrides });
      assert.strictEqual(h.focus(), false);
      assert.strictEqual(h.state.sessions.get(h.id).manuallyUnread, true);
      h.state.cleanup();
    }
  });

  it("clears on macOS/Linux terminal focus only when async OS outcome succeeds", async () => {
    const macOk = runMainFocusSlice({
      platform: "darwin",
      sessionOverrides: { sourcePid: 2222 },
      stubs: {
        focusTerminalWindow: (req) => {
          setImmediate(() => req.onOutcome({ confirmed: false, submitted: true, reason: "mac-open-ok" }));
          return { confirmed: false, reason: "submitted" };
        },
      },
    });
    macOk.focus();
    assert.strictEqual(macOk.state.sessions.get(macOk.id).manuallyUnread, true, "not cleared before outcome");
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(macOk.state.sessions.get(macOk.id).manuallyUnread, false);
    macOk.state.cleanup();

    const macFail = runMainFocusSlice({
      platform: "darwin",
      sessionOverrides: { sourcePid: 2222 },
      stubs: {
        focusTerminalWindow: (req) => {
          setImmediate(() => req.onOutcome({ confirmed: false, submitted: false, reason: "no-gui-process" }));
          return { confirmed: false, reason: "submitted" };
        },
      },
    });
    macFail.focus();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(macFail.state.sessions.get(macFail.id).manuallyUnread, true);
    macFail.state.cleanup();
  });

  async function startCodexThreadFocus(terminalReason) {
    const id = "codex:019e115a-4df2-7ed0-b90e-8e6345aca777";
    let rejectOpen;
    let terminalCalls = 0;
    const { state, focus } = runMainFocusSlice({
      platform: "win32",
      sessionOverrides: { id, rawSessionId: id, agentId: "codex", sourcePid: 4321, codexOriginator: "codex desktop" },
      stubs: {
        shell: { openExternal: () => new Promise((_, reject) => { rejectOpen = reject; }) },
        focusTerminalWindow: async () => {
          terminalCalls += 1;
          return normalizeFocusResultPayload({ reason: terminalReason, targetHwnd: "101", foregroundHwnd: "101" });
        },
      },
    });
    assert.strictEqual(focus(), true);
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(typeof rejectOpen, "function");
    assert.strictEqual(terminalCalls, 0);
    assert.strictEqual(state.sessions.get(id).manuallyUnread, true);
    return {
      state, id,
      async failDeepLink() {
        rejectOpen(new Error("protocol failed"));
        await new Promise((r) => setImmediate(r));
        assert.strictEqual(terminalCalls, 1);
      },
    };
  }

  it("keeps a newer mark when a pending Codex deep link fails and terminal focus succeeds", async () => {
    const { state, id, failDeepLink } = await startCodexThreadFocus("parent-direct");
    assert.strictEqual(state.setSessionManualUnread(id, false).status, "ok");
    assert.strictEqual(state.setSessionManualUnread(id, true).status, "ok");
    const newStamp = state.sessions.get(id).manuallyUnreadAt;

    await failDeepLink();
    assert.strictEqual(state.sessions.get(id).manuallyUnread, true);
    assert.strictEqual(state.sessions.get(id).manuallyUnreadAt, newStamp);
    state.cleanup();
  });

  it("clears the original mark when a failed Codex deep link falls back to a foreground cached window", async () => {
    const { state, id, failDeepLink } = await startCodexThreadFocus("cached-window");
    await failDeepLink();
    assert.strictEqual(state.sessions.get(id).manuallyUnread, false);
    assert.strictEqual(state.sessions.get(id).manuallyUnreadAt, null);
    state.cleanup();
  });

  it("handles codex-app, codex-thread, codebuddy-ide, dsh-desktop, and race-guard against re-marking", async () => {
    // codex-app confirmed -> clears; unconfirmed -> preserves.
    const appOk = runMainFocusSlice({
      platform: "win32",
      sessionOverrides: {
        agentId: "codex",
        hookSource: "codex-official",
        sourcePid: 900,
        codexClientEphemeral: true,
        codexOriginator: "codex desktop",
      },
      stubs: {
        focusProcessAppWindow: () => Promise.resolve({ confirmed: true, reason: "codex-process-window" }),
      },
    });
    assert.strictEqual(appOk.focus(), true);
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(appOk.state.sessions.get(appOk.id).manuallyUnread, false);
    appOk.state.cleanup();

    const appFail = runMainFocusSlice({
      platform: "win32",
      sessionOverrides: {
        agentId: "codex",
        hookSource: "codex-official",
        sourcePid: 900,
        codexClientEphemeral: true,
        codexOriginator: "codex desktop",
      },
      stubs: {
        focusProcessAppWindow: () => Promise.resolve({ confirmed: false, reason: "no-process-window" }),
      },
    });
    assert.strictEqual(appFail.focus(), true);
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(appFail.state.sessions.get(appFail.id).manuallyUnread, true);
    appFail.state.cleanup();

    // codex-thread openExternal success -> clears; openExternal fail + unconfirmed terminal fallback -> preserves.
    const threadUuid = "019e115a-4df2-7ed0-b90e-8e6345aca777";
    const threadOk = runMainFocusSlice({
      platform: "win32",
      sessionOverrides: {
        id: `codex:${threadUuid}`,
        rawSessionId: `codex:${threadUuid}`,
        agentId: "codex",
        codexOriginator: "codex desktop",
      },
      stubs: { shell: { openExternal: async () => {} } },
    });
    assert.strictEqual(threadOk.focus(), true);
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(threadOk.state.sessions.get(threadOk.id).manuallyUnread, false);
    threadOk.state.cleanup();

    const threadFail = runMainFocusSlice({
      platform: "win32",
      sessionOverrides: {
        id: `codex:${threadUuid}`,
        rawSessionId: `codex:${threadUuid}`,
        agentId: "codex",
        sourcePid: 4321,
        codexOriginator: "codex desktop",
      },
      stubs: {
        shell: { openExternal: async () => { throw new Error("protocol failed"); } },
        focusTerminalWindow: () => Promise.resolve({ confirmed: false, reason: "focus-result-timeout" }),
      },
    });
    assert.strictEqual(threadFail.focus(), true);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(threadFail.state.sessions.get(threadFail.id).manuallyUnread, true);
    threadFail.state.cleanup();

    // codebuddy-ide openExternal success -> clears; remote ambiguous -> preserves.
    const cbOk = runMainFocusSlice({
      platform: "darwin",
      sessionOverrides: {
        id: "codebuddy:conv-1",
        rawSessionId: "conv-1",
        agentId: "codebuddy",
        codebuddyClient: "CodeBuddyIDE",
        sourcePid: 7777,
      },
      stubs: {
        findCodeBuddyMacApp: async () => ({ bundlePath: "/Applications/CodeBuddy.app", urlScheme: "codebuddy" }),
        shell: { openExternal: async () => {} },
      },
    });
    assert.strictEqual(cbOk.focus(), true);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(cbOk.state.sessions.get(cbOk.id).manuallyUnread, false);
    cbOk.state.cleanup();

    const cbRemoteAmbiguous = runMainFocusSlice({
      platform: "darwin",
      sessionOverrides: {
        id: "codebuddy:remote-conv",
        rawSessionId: "remote-conv",
        agentId: "codebuddy",
        codebuddyClient: "CodeBuddyIDE",
        host: "devbox",
        profileId: "remote-1",
      },
      stubs: {
        _sessionFocusRuntime: {
          getAvailability: () => ({ canFocus: true }),
          verify: async () => ({ ambiguous: true }),
        },
      },
    });
    assert.strictEqual(cbRemoteAmbiguous.focus(), true);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(cbRemoteAmbiguous.state.sessions.get(cbRemoteAmbiguous.id).manuallyUnread, true);
    cbRemoteAmbiguous.state.cleanup();

    // dsh-desktop openExternal success -> clears; failure without install -> preserves.
    const dshOk = runMainFocusSlice({
      platform: "darwin",
      sessionOverrides: { agentId: "deepseek-harness", dshCarrier: "desktop" },
      stubs: { shell: { openExternal: async () => {} } },
    });
    assert.strictEqual(dshOk.focus(), true);
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(dshOk.state.sessions.get(dshOk.id).manuallyUnread, false);
    dshOk.state.cleanup();

    const dshMacFail = runMainFocusSlice({
      platform: "darwin",
      sessionOverrides: { agentId: "deepseek-harness", dshCarrier: "desktop" },
      stubs: {
        shell: { openExternal: async () => { throw new Error("no handler"); } },
        focusDshDesktopTarget: (args) => focusDshDesktopTarget({
          ...args,
          osPlatform: "darwin",
          discoverDesktop: () => ({ status: "not-found" }),
        }),
      },
    });
    assert.strictEqual(dshMacFail.focus(), true);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(dshMacFail.state.sessions.get(dshMacFail.id).manuallyUnread, true);
    dshMacFail.state.cleanup();

    // Race guard: an in-flight focus started before a newer manual mark must not clear the newer mark.
    let resolveFocus;
    const race = runMainFocusSlice({
      platform: "win32",
      sessionOverrides: { sourcePid: 3333 },
      stubs: {
        focusTerminalWindow: () => new Promise((resolve) => { resolveFocus = resolve; }),
      },
    });
    race.focus();
    race.state.setSessionManualUnread(race.id, false);
    race.state.setSessionManualUnread(race.id, true);
    resolveFocus({ confirmed: true, reason: "parent-direct" });
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(race.state.sessions.get(race.id).manuallyUnread, true, "stale focus must not clear a newer mark");
    race.state.cleanup();
  });
});

describe("HUD context menu and auto-hide hold", () => {
  function createHudMenuHarness({ platform = "win32", pinned = false, popupMenuFromOwner = null } = {}) {
    const file = path.join(__dirname, "../src/session-hud.js");
    const localRequire = require("node:module").createRequire(file);
    let cursor = { x: 20, y: 20 };
    const builtTemplates = [];
    const directPopups = [];
    const ownerPopups = [];
    const manualUnreadCalls = [];
    let now = 10_000;
    const timers = new Map();
    let nextTimerId = 1;

    class Window extends EventEmitter {
      constructor() {
        super();
        this.visible = false;
        this.webContents = Object.assign(new EventEmitter(), {
          isDestroyed: () => false,
          send: () => {},
        });
      }
      loadFile() {}
      setBounds(b) { this.bounds = b; }
      setAlwaysOnTop() {}
      showInactive() { this.visible = true; }
      hide() { this.visible = false; }
      isVisible() { return this.visible; }
      isDestroyed() { return false; }
      destroy() { this.emit("closed"); }
    }

    const Menu = {
      buildFromTemplate(template) {
        builtTemplates.push(template);
        return {
          template,
          popup(opts) { directPopups.push(opts); },
        };
      },
    };

    class FakeDate extends Date {
      static now() { return now; }
    }

    const context = {
      module: { exports: {} },
      __dirname: path.dirname(file),
      process: { platform },
      require: (id) => (id === "electron"
        ? { BrowserWindow: Window, Menu, screen: { getCursorScreenPoint: () => cursor } }
        : localRequire(id)),
      Date: FakeDate,
      setTimeout: (fn, delay) => {
        const id = nextTimerId++;
        timers.set(id, { id, due: now + Math.max(0, Number(delay) || 0), fn });
        return id;
      },
      clearTimeout: (id) => timers.delete(id),
      performance: { now: () => now },
      console,
    };
    vm.runInNewContext(fs.readFileSync(file, "utf8"), context);

    let snapshot = {
      sessions: [
        { id: "settled", state: "idle", badge: "done", updatedAt: now, canMarkUnread: true, manuallyUnread: false },
        { id: "running", state: "working", badge: "running", updatedAt: now, canMarkUnread: false, manuallyUnread: false },
      ],
      orderedIds: ["settled", "running"],
    };

    const ctx = {
      win: new Window(),
      sessionHudEnabled: true,
      sessionHudPinned: pinned,
      sessionStatusBadgeEnabled: false,
      getSessionSnapshot: () => snapshot,
      getI18n: () => ({ lang: "en", translations: { sessionMarkUnread: "Mark unread", sessionClearUnread: "Clear unread" } }),
      t: (k) => ({ sessionMarkUnread: "Mark unread", sessionClearUnread: "Clear unread" }[k] || k),
      getPetWindowBounds: () => ({ x: 0, y: 0, width: 100, height: 100 }),
      getHitRectScreen: () => ({ left: 0, top: 0, right: 100, bottom: 100 }),
      getSessionHudAnchorRect: () => ({ left: 0, top: 0, right: 100, bottom: 100 }),
      setSessionManualUnread: (id, unread) => {
        manualUnreadCalls.push([id, unread]);
        return { status: "ok", manuallyUnread: unread };
      },
      popupMenuFromOwner: popupMenuFromOwner || ((menu, onClose) => {
        ownerPopups.push({ menu, onClose });
        return true;
      }),
    };
    const hud = context.module.exports(ctx);
    const advance = (ms) => {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const t of timers.values()) {
          if (t.due <= target && (!next || t.due < next.due)) next = t;
        }
        if (!next) break;
        now = next.due;
        timers.delete(next.id);
        next.fn();
      }
      now = target;
    };
    return {
      hud,
      builtTemplates,
      directPopups,
      ownerPopups,
      manualUnreadCalls,
      setCursor: (pt) => { cursor = pt; },
      setSnapshot: (next) => { snapshot = next; },
      advance,
    };
  }

  it("routes Windows/Linux HUD menu through popupMenuFromOwner and holds unpinned HUD open until menu closes", () => {
    for (const platform of ["win32", "linux"]) {
      const h = createHudMenuHarness({ platform, pinned: false });
      h.hud.revealFromPet();
      h.hud.getWindow().webContents.emit("did-finish-load");
      assert.strictEqual(h.hud.getWindow().isVisible(), true);

      // Ineligible running row is rejected without opening a menu.
      assert.strictEqual(h.hud.showSessionContextMenu("running").status, "ineligible");
      assert.strictEqual(h.ownerPopups.length, 0);

      // Settled row opens menu via focusable owner window.
      assert.strictEqual(h.hud.showSessionContextMenu("settled").status, "ok");
      assert.strictEqual(h.ownerPopups.length, 1);
      assert.strictEqual(h.directPopups.length, 0);
      assert.strictEqual(h.builtTemplates[0][0].label, "Mark unread");

      // Moving the pointer far outside the HUD while the menu is open must NOT auto-hide the HUD.
      h.setCursor({ x: 999, y: 999 });
      h.advance(2000);
      assert.strictEqual(h.hud.getWindow().isVisible(), true, `${platform}: unpinned HUD stays visible while menu is open`);

      // Clicking the item invokes setSessionManualUnread(id, true).
      h.builtTemplates[0][0].click();
      assert.deepStrictEqual(h.manualUnreadCalls, [["settled", true]]);

      // Closing the menu restores normal grace period and allows auto-hide after grace expires.
      h.ownerPopups[0].onClose();
      h.advance(200);
      assert.strictEqual(h.hud.getWindow().isVisible(), true, "grace period holds briefly after close");
      h.advance(600);
      assert.strictEqual(h.hud.getWindow().isVisible(), false, "HUD hides once grace expires outside hot zone");
      h.hud.cleanup();
    }
  });

  it("opens macOS HUD menu on the HUD window directly without stealing focus through contextMenuOwner", () => {
    const h = createHudMenuHarness({ platform: "darwin", pinned: true });
    h.hud.syncSessionHud();
    h.hud.getWindow().webContents.emit("did-finish-load");
    assert.strictEqual(h.hud.showSessionContextMenu("settled").status, "ok");
    assert.strictEqual(h.ownerPopups.length, 0);
    assert.strictEqual(h.directPopups.length, 1);
    assert.strictEqual(h.directPopups[0].window, h.hud.getWindow());
    h.directPopups[0].callback();
    h.hud.cleanup();
  });

  it("releases contextMenuOpen cleanly if popupMenuFromOwner throws", () => {
    let shouldThrow = true;
    const h = createHudMenuHarness({
      platform: "win32",
      pinned: true,
      popupMenuFromOwner: (_menu, onClose) => {
        if (shouldThrow) {
          shouldThrow = false;
          throw new Error("popup failed");
        }
        onClose();
        return true;
      },
    });
    h.hud.syncSessionHud();
    h.hud.getWindow().webContents.emit("did-finish-load");
    assert.strictEqual(h.hud.showSessionContextMenu("settled").status, "unavailable");
    assert.strictEqual(h.hud.showSessionContextMenu("settled").status, "ok", "contextMenuOpen was released after throw");
    h.hud.cleanup();
  });
});
