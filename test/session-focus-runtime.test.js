"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createSessionFocusRuntime } = require("../src/session-focus-runtime");
const { getSessionFocusCandidate, getSessionFocusTarget, getSessionFocusWtHwnd,
  getFocusableLocalHudSessionIds, mergeSessionFocusEntry } = require("../src/session-focus");
const { buildSessionSnapshot, sessionSnapshotSignature } = require("../src/state-session-snapshot");
const { inspectTerminalFocusAvailability } = require("../src/terminal-focus-availability");

const remote = { id: "remote:cb", rawSessionId: "remote-conversation", agentId: "codebuddy",
  codebuddyClient: "CodeBuddyIDE", host: "CVM", profileId: "remote-profile", state: "working", updatedAt: 100, firstSeenAt: 90 };
const cli = { id: "local:cli", rawSessionId: "cli", agentId: "codebuddy", codebuddyClient: "CLI", sourcePid: 200,
  agentPid: 101, tmuxSocket: "/tmp/tmux-test/first", state: "working", updatedAt: 100, firstSeenAt: 90 };
const app = { bundlePath: "/Applications/CodeBuddy CN Insiders.app", urlScheme: "codebuddycn-insiders" };

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(t, entries = [remote], overrides = {}) {
  const sessions = new Map(entries.map(entry => [entry.id, { ...entry }]));
  const runtime = createSessionFocusRuntime({ getSessions: () => sessions, osPlatform: "darwin",
    findRunningCodeBuddyApp: async () => app,
    inspectTerminals: async entries => new Map(entries.map(entry => [entry.id, { canFocus: true }])), ...overrides });
  t.after(() => runtime.dispose());
  const options = { focusHostPlatform: overrides.osPlatform || "darwin", getSessionFocusAvailability: runtime.getAvailability };
  return { sessions, runtime, options, snapshot: () => buildSessionSnapshot(sessions, options) };
}

function mainDispatch(runtime, sessions, effects, osPlatform = "darwin") {
  const source = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
  const start = source.indexOf("function focusTerminalSession(");
  const end = source.indexOf("function hideDashboardSession(", start);
  assert.ok(start >= 0 && end > start);
  const context = vm.createContext({ sessions, _sessionFocusRuntime: runtime,
    process: { platform: osPlatform }, getSessionFocusCandidate, getSessionFocusWtHwnd, mergeSessionFocusEntry,
    focusLog: () => {}, focusTerminalWindow: request => { effects.push(request); return true; } });
  vm.runInContext(source.slice(start, end), context);
  return context.focusDashboardSession;
}

function stateLifecycleFixture(t, overrides = {}) {
  const source = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
  const deleted = source.match(/^  onSessionDeleted: \(sessionId\) => \{[\s\S]*?^  \},/m);
  const ended = source.match(/^  onSessionAutomationLifecycleEnd: \(payload\) => \{[\s\S]*?^  \},/m);
  assert.ok(deleted && ended, "main's state lifecycle callbacks must be exercised");
  const lifecycle = [];
  const context = vm.createContext({ _sessionFocusRuntime: null, agentRuntime: null,
    claudeTurnAskReminder: { resolve() {} },
    sessionAutomationCoordinator: { onSessionLifecycleEnd: payload => lifecycle.push(payload) } });
  vm.runInContext("this.stateHooks = {" + deleted[0] + ended[0] + "};", context);
  const themeLoader = require("../src/theme-loader");
  themeLoader.init(path.join(__dirname, "../src"));
  const state = require("../src/state")({ theme: themeLoader.loadTheme("clawd"),
    lang: "en", focusHostPlatform: "darwin", pendingPermissions: [], doNotDisturb: false,
    miniMode: false, miniTransitioning: false, mouseOverPet: false, idlePaused: false,
    processKill: () => true, playSound() {}, sendToRenderer() {}, sendToHitWin() {}, syncHitWin() {},
    miniPeekIn() {}, miniPeekOut() {}, buildContextMenu() {}, buildTrayMenu() {},
    getCursorScreenPoint: () => ({ x: 100, y: 100 }), ...overrides.state, ...context.stateHooks });
  const runtime = createSessionFocusRuntime({ getSessions: () => state.sessions, osPlatform: "darwin",
    findRunningCodeBuddyApp: async () => null,
    inspectTerminals: async entries => new Map(entries.map(entry => [entry.id, { canFocus: true }])),
    ...overrides.focus });
  context._sessionFocusRuntime = runtime;
  t.after(() => { runtime.dispose(); state.cleanup(); });
  return { state, runtime, lifecycle };
}

describe("shared session focus availability owner", () => {
  it("keeps remote IDEs unavailable until local discovery finishes", async t => {
    const { runtime, snapshot } = fixture(t);
    assert.equal(snapshot().sessions[0].canFocus, false);
    await runtime.refresh();
    assert.equal(snapshot().sessions[0].canFocus, true);
    assert.equal(snapshot().sessions[0].focusTarget.type, "codebuddy-ide");
  });

  it("shares one app query across remote conversations and caches snapshot reads", async t => {
    let calls = 0;
    const { runtime, snapshot } = fixture(t, [remote, { ...remote, id: "remote:second", rawSessionId: "second" }], {
      findRunningCodeBuddyApp: async () => { calls++; return app; },
    });
    await Promise.all([runtime.refresh(), runtime.refresh(), runtime.refresh()]);
    assert.equal(calls, 1);
    for (let i = 0; i < 10; i++) assert.ok(snapshot().sessions.every(entry => entry.canFocus));
    assert.equal(calls, 1);
  });

  it("does not blink or spawn a new query for changing per-event hook PIDs", async t => {
    let calls = 0;
    const { sessions, runtime, snapshot } = fixture(t, [{ ...cli, pidChain: [102, 101, 100, 200] }], {
      inspectTerminals: async entries => { calls++; return new Map(entries.map(entry => [entry.id, { canFocus: true }])); },
    });
    await runtime.refresh();
    for (let hookPid = 103; hookPid < 113; hookPid++) {
      sessions.set(cli.id, { ...cli, pidChain: [hookPid, 101, 100, 200] });
      assert.equal(snapshot().sessions[0].canFocus, true);
    }
    assert.equal(calls, 1);
  });

  it("broadcasts open, close and ambiguity changes without touching session data", async t => {
    let currentApp = null, changes = 0;
    const { sessions, runtime, snapshot } = fixture(t, [remote, cli], {
      findRunningCodeBuddyApp: async () => currentApp, onChange: () => changes++,
    });
    const before = JSON.stringify([...sessions]);
    await runtime.refresh();
    const first = snapshot();
    assert.equal(first.sessions.find(entry => entry.id === remote.id).canFocus, false);
    currentApp = app;
    await runtime.refresh();
    const open = snapshot();
    assert.equal(open.sessions.find(entry => entry.id === remote.id).canFocus, true);
    assert.notEqual(sessionSnapshotSignature(first), sessionSnapshotSignature(open));
    assert.deepEqual(open.orderedIds, first.orderedIds);
    currentApp = { ambiguous: true };
    await runtime.refresh();
    assert.equal(snapshot().sessions.find(entry => entry.id === remote.id).canFocus, false);
    assert.equal(snapshot().sessions.find(entry => entry.id === remote.id).focusUnavailableReason, "local-frontend-codebuddy-ambiguous");
    currentApp = null;
    await runtime.refresh();
    assert.equal(changes, 4);
    assert.equal(JSON.stringify([...sessions]), before);
  });

  it("rejects missing and unsupported CodeBuddy targets on both host platforms", async t => {
    for (const osPlatform of ["darwin", "win32"]) for (const target of [null, { ambiguous: true },
      { bundlePath: app.bundlePath, urlScheme: null }, { bundlePath: app.bundlePath, urlScheme: "bad://scheme" }]) {
      const { runtime } = fixture(t, [remote], { osPlatform, findRunningCodeBuddyApp: async () => target });
      await runtime.refresh();
      assert.equal(getSessionFocusTarget(remote, { osPlatform, getSessionFocusAvailability: runtime.getAvailability }).canFocus, false);
    }
  });

  it("expires positive results and refuses stale snapshot reclassification in HUD shortcuts", async t => {
    let clock = 0;
    const { runtime, snapshot } = fixture(t, [cli], { now: () => clock, maxAgeMs: 5000 });
    await runtime.refresh();
    assert.deepEqual(getFocusableLocalHudSessionIds(snapshot()), [cli.id]);
    clock = 5001;
    const expired = snapshot();
    assert.equal(expired.sessions[0].canFocus, false);
    assert.deepEqual(getFocusableLocalHudSessionIds(expired), []);
  });

  it("broadcasts an unchanged positive result again after its cached proof expired", async t => {
    let clock = 0, changes = 0;
    const { runtime, snapshot } = fixture(t, [cli], { now: () => clock, maxAgeMs: 5000, onChange: () => changes++ });
    await runtime.refresh();
    assert.equal(changes, 1);
    clock = 5001;
    assert.equal(snapshot().sessions[0].canFocus, false);
    await runtime.refresh();
    assert.equal(changes, 2, "the restored proof must reach an already-disabled HUD/Dashboard");
    assert.equal(snapshot().sessions[0].canFocus, true);
  });

  it("does a fresh click query and publishes a target disappearing after the snapshot", async t => {
    let present = true, calls = 0;
    const { runtime, snapshot } = fixture(t, [cli], { inspectTerminals: async entries => {
      calls++;
      return new Map(entries.map(entry => [entry.id, { canFocus: present, reason: present ? undefined : "local-frontend-tmux-client-not-found" }]));
    } });
    await runtime.refresh();
    assert.equal(snapshot().sessions[0].canFocus, true);
    present = false;
    assert.equal((await runtime.verify(cli)).canFocus, false);
    assert.equal(calls, 2);
    assert.equal(snapshot().sessions[0].canFocus, false);
  });

  it("the actual main dispatcher uses the verified current terminal instead of stale card PIDs", async t => {
    const effects = [];
    const { runtime, sessions } = fixture(t, [cli], { inspectTerminals: async entries => {
      assert.equal(entries[0].sourcePid, cli.sourcePid);
      return new Map([[cli.id, { canFocus: true, focusMetadata: { sourcePid: 901,
        tmuxClient: "/dev/ttys009", tmuxSocket: cli.tmuxSocket, pidChain: [101, 100, 200, 301, 901] } }]]);
    } });
    const dispatch = mainDispatch(runtime, sessions, effects);
    assert.equal(await dispatch(cli.id, { fallbackEntry: { ...cli, sourcePid: 999, agentPid: 888 } }), true);
    assert.equal(effects[0].sourcePid, 901);
    assert.equal(effects[0].tmuxClient, "/dev/ttys009");
    assert.equal(sessions.get(cli.id).sourcePid, 200);
  });

  it("the actual main dispatcher cannot focus a detached target from a previously enabled button", async t => {
    let attached = true;
    const effects = [];
    const { runtime, sessions, snapshot } = fixture(t, [cli], { inspectTerminals: async () =>
      new Map([[cli.id, { canFocus: attached, reason: "local-frontend-tmux-client-not-found" }]]) });
    await runtime.refresh();
    const oldCard = snapshot().sessions[0];
    assert.equal(oldCard.canFocus, true);
    attached = false;
    assert.equal(await mainDispatch(runtime, sessions, effects)(cli.id, { fallbackEntry: oldCard }), false);
    assert.deepEqual(effects, []);
  });

  it("the actual main dispatcher keeps a live permission-only terminal fallback", async t => {
    let current = { ...cli, agentId: "codex" };
    const effects = [];
    const { runtime, sessions } = fixture(t, [], { getSession: () => current,
      inspectTerminals: async () => new Map([[cli.id, { canFocus: true, focusMetadata: { sourcePid: 901 } }]]) });
    const dispatch = mainDispatch(runtime, sessions, effects);
    const card = { ...current };
    assert.equal(await dispatch(cli.id, { fallbackEntry: card }), true);
    assert.equal(effects.length, 1);
    current = null;
    assert.equal(await dispatch(cli.id, { fallbackEntry: card }), false);
    assert.equal(effects.length, 1);
    assert.equal(sessions.size, 0);
  });

  it("lets a newer scan supersede an older click result even in the same millisecond", async t => {
    const click = deferred(), poll = deferred();
    let calls = 0;
    const { runtime, snapshot } = fixture(t, [cli], { now: () => 100,
      inspectTerminals: () => ++calls === 1 ? click.promise : poll.promise });
    const clicked = runtime.verify(cli);
    const scanned = runtime.refresh();
    poll.resolve(new Map([[cli.id, { canFocus: false, reason: "local-frontend-tmux-client-not-found" }]]));
    await scanned;
    click.resolve(new Map([[cli.id, { canFocus: true }]]));
    assert.equal((await clicked).canFocus, false);
    assert.equal(snapshot().sessions[0].canFocus, false);
  });

  it("keeps known frontend carriers focusable through the real inspector, snapshot and main dispatcher", async t => {
    const previousSessionType = process.env.XDG_SESSION_TYPE;
    process.env.XDG_SESSION_TYPE = "x11";
    try {
      for (const [osPlatform, image, agentId, codebuddyClient] of [
        ["darwin", "/Applications/cmux.app/Contents/MacOS/cmux", "claude-code", null],
        ["darwin", "/Applications/Superset.app/Contents/MacOS/Superset", "claude-code", null],
        ["linux", "/opt/codebuddy/codebuddy", "codebuddy", "CodeBuddyIDE"],
        ["linux", "/opt/Kiro/kiro", "kiro-desktop", null],
      ]) {
        const entry = { ...cli, agentId, codebuddyClient, sourcePid: 901, tmuxSocket: null,
          pidChain: [102, 101, 100, 901] };
        let queries = 0;
        const { runtime, sessions, snapshot } = fixture(t, [entry], { osPlatform,
          inspectTerminals: entries => inspectTerminalFocusAvailability(entries, { platform: osPlatform,
            execFile(_command, _args, _options, callback) {
              queries++; callback(null, "101 100 node\n100 901 bash\n901 1 " + image);
            }, resolveTmuxBin: () => "", buildTmuxSocketArgs: () => [],
          }) });
        await runtime.refresh();
        assert.equal(snapshot().sessions[0].canFocus, true, image + " stays focusable in Dashboard/HUD");
        const effects = [];
        assert.equal(await mainDispatch(runtime, sessions, effects, osPlatform)(entry.id), true);
        assert.equal(effects.length, 1);
        assert.equal(effects[0].sourcePid, 901);
        assert.deepEqual(Array.from(effects[0].pidChain), [101, 100, 901]);
        assert.equal(queries, 2, "the click still makes a fresh process query");
        assert.deepEqual(sessions.get(entry.id).pidChain, entry.pidChain, "navigation preserves the lifecycle chain");
      }
    } finally {
      if (previousSessionType === undefined) delete process.env.XDG_SESSION_TYPE;
      else process.env.XDG_SESSION_TYPE = previousSessionType;
    }
  });

  it("keeps a cmux 2.0 tab reachable only while its own app is running", async t => {
    const entry = { ...cli, tmuxSocket: null, cmuxTerminalId: "term_" + "a".repeat(32), cmuxSocket: "/tmp/cmux.sock" };
    const daemon = "101 100 node\n100 200 zsh\n200 1 /Applications/cmux RC.app/Contents/Resources/bin/cmux-tui";
    let gui = "\n901 1 /Applications/cmux RC.app/Contents/MacOS/cmux";
    const { runtime, sessions, snapshot } = fixture(t, [entry], {
      inspectTerminals: entries => inspectTerminalFocusAvailability(entries, { platform: "darwin",
        execFile(_command, _args, _options, callback) { callback(null, daemon + gui); },
      }),
    });
    const effects = [];
    const dispatch = mainDispatch(runtime, sessions, effects);
    await runtime.refresh();
    assert.equal(snapshot().sessions[0].canFocus, true);
    assert.equal(await dispatch(entry.id, { fallbackEntry: { cmuxTerminalId: "term_" + "b".repeat(32), cmuxSocket: "/tmp/old.sock" } }), true);
    assert.equal(effects[0].sourcePid, 200, "the tab lookup needs the daemon PID, not the GUI PID");
    assert.equal(effects[0].cmuxTerminalId, entry.cmuxTerminalId);
    assert.equal(effects[0].cmuxSocket, entry.cmuxSocket);
    gui = "\n902 1 /Applications/cmux.app/Contents/MacOS/cmux";
    assert.equal(await dispatch(entry.id), false, "another edition cannot host the tab");
    assert.equal(snapshot().sessions[0].canFocus, false);
    assert.equal(effects.length, 1);
  });

  it("drops an in-flight click after a cmux tab or socket changes under the same daemon", async t => {
    const entry = { ...cli, tmuxSocket: null, cmuxTerminalId: "term_" + "a".repeat(32), cmuxSocket: "/tmp/cmux.sock" };
    for (const change of [{ cmuxTerminalId: "term_" + "b".repeat(32) }, { cmuxSocket: "/tmp/other.sock" }]) {
      const pending = deferred();
      const { runtime, sessions } = fixture(t, [entry], { inspectTerminals: () => pending.promise });
      const effects = [];
      const clicked = mainDispatch(runtime, sessions, effects)(entry.id);
      sessions.set(entry.id, { ...entry, ...change });
      pending.resolve(new Map([[entry.id, { canFocus: true }]]));
      assert.equal(await clicked, false);
      assert.deepEqual(effects, []);
    }
  });

  it("uses a permission handoff once after removing its pending card without creating a session", async t => {
    let current = cli, queries = 0, changes = 0;
    const { runtime, sessions, snapshot } = fixture(t, [], { getSession: () => current,
      onChange: () => changes++, inspectTerminals: async entries => {
        queries++; return new Map(entries.map(entry => [entry.id, { canFocus: true, focusMetadata: { sourcePid: 901 } }]));
      } });
    const focusHandoff = runtime.prepareFocusHandoff(cli);
    assert.ok(focusHandoff);
    current = null;
    assert.equal((await runtime.verify(cli, { focusHandoff })).canFocus, true);
    assert.equal((await runtime.verify(cli, { focusHandoff })).canFocus, false);
    assert.equal(queries, 1);
    assert.equal(changes, 0);
    assert.equal(sessions.size, 0);
    assert.equal(snapshot().sessions.length, 0);
  });

  it("rejects expired, forged or mismatched permission handoffs", async t => {
    let clock = 0, queries = 0;
    const { runtime } = fixture(t, [], { now: () => clock, inspectTerminals: async () => { queries++; return new Map(); } });
    const expired = runtime.prepareFocusHandoff(cli);
    clock = 10001;
    assert.equal((await runtime.verify(cli, { focusHandoff: expired })).canFocus, false);
    assert.equal((await runtime.verify(cli, { focusHandoff: Object.freeze({}) })).canFocus, false);
    const mismatched = runtime.prepareFocusHandoff(cli);
    assert.equal((await runtime.verify({ ...cli, sourcePid: 999 }, { focusHandoff: mismatched })).canFocus, false);
    assert.equal((await runtime.verify(cli, { focusHandoff: mismatched })).canFocus, false);
    assert.equal(queries, 0);
  });

  it("invalidates an in-flight permission handoff on session creation or shutdown", async t => {
    for (const boundary of ["new-session", "dispose"]) {
      const pending = deferred();
      const { runtime, sessions } = fixture(t, [], { inspectTerminals: () => pending.promise });
      const focusHandoff = runtime.prepareFocusHandoff(cli);
      const request = runtime.verify(cli, { focusHandoff });
      if (boundary === "new-session") sessions.set(cli.id, { ...cli });
      else runtime.dispose();
      pending.resolve(new Map([[cli.id, { canFocus: true }]]));
      assert.equal((await request).canFocus, false, boundary + " cannot reuse the old permission target");
    }
  });

  it("cancels permission-only handoffs through real SessionEnd and main lifecycle callbacks", async t => {
    for (const agentId of ["codebuddy", "qwen-code", "claude-code", "codex"]) {
      for (const withRow of [false, true]) {
        const pending = deferred();
        const { state, runtime, lifecycle } = stateLifecycleFixture(t, {
          focus: { inspectTerminals: () => pending.promise },
        });
        const entry = { ...cli, id: "ending-" + agentId, rawSessionId: "ending-" + agentId, agentId };
        const token = runtime.prepareFocusHandoff(entry);
        const effects = [];
        const request = mainDispatch(runtime, state.sessions, effects)(entry.id,
          { fallbackEntry: entry, focusHandoff: token });
        await Promise.resolve();
        if (withRow) state.sessions.set(entry.id,
          { ...entry, updatedAt: Date.now(), recentEvents: [], profileId: "local" });
        state.updateSession(entry.id, "sleeping", "SessionEnd", { agentId, rawSessionId: entry.rawSessionId });
        pending.resolve(new Map([[entry.id, { canFocus: true, focusMetadata: { sourcePid: 901 } }]]));
        assert.equal(await request, false, agentId + " must not focus an ended session, withRow=" + withRow);
        assert.equal(effects.length, 0);
        assert.equal(state.sessions.size, 0);
        assert.equal(lifecycle.length, 1, "the existing automation lifecycle callback must still run");
        assert.equal(lifecycle[0].sessionId, entry.id);
      }
    }
  });

  it("keeps a main-session handoff when another session or a subagent ends", async t => {
    for (const subagentEnd of [false, true]) {
      const pending = deferred();
      const { state, runtime, lifecycle } = stateLifecycleFixture(t, {
        focus: { inspectTerminals: () => pending.promise },
      });
      const entry = { ...cli, id: "main-handoff", rawSessionId: "main-handoff" };
      const token = runtime.prepareFocusHandoff(entry);
      const request = runtime.verify(entry, { focusHandoff: token });
      await Promise.resolve();
      state.updateSession(subagentEnd ? entry.id : "other-session", "sleeping", "SessionEnd", {
        agentId: entry.agentId, ...(subagentEnd ? { subagentId: "child-1" } : {}),
      });
      pending.resolve(new Map([[entry.id, { canFocus: true }]]));
      assert.equal((await request).canFocus, true, "an unrelated boundary cannot cancel the user's main-session target");
      assert.equal(lifecycle.length, subagentEnd ? 0 : 1);
    }
  });

  it("preserves the navigation cache when Codex SessionEnd keeps a replyable session", async t => {
    const { state, runtime, lifecycle } = stateLifecycleFixture(t, {
      state: { hasReplyableCompletionMapping: () => true },
    });
    const entry = { ...cli, id: "replyable-codex", rawSessionId: "replyable-codex", agentId: "codex",
      profileId: "local", updatedAt: Date.now(), recentEvents: [] };
    state.sessions.set(entry.id, entry);
    await runtime.refresh();
    assert.equal(runtime.getAvailability(entry).canFocus, true);
    state.updateSession(entry.id, "sleeping", "SessionEnd", { agentId: "codex" });
    assert.equal(state.sessions.get(entry.id), entry, "the existing replyable-session no-op stays intact");
    assert.equal(lifecycle.length, 0);
    assert.equal(runtime.getAvailability(entry).canFocus, true);
  });

  it("does not issue permission handoffs for nonlocal, headless or already live sessions", t => {
    const { runtime, sessions } = fixture(t, []);
    for (const override of [{ host: "CVM", profileId: "cvm" }, { wslDistro: "Ubuntu" },
      { platform: "wsl" }, { headless: true }, { state: "sleeping" }]) {
      assert.equal(runtime.prepareFocusHandoff({ ...cli, ...override }), null);
    }
    sessions.set(cli.id, { ...cli });
    assert.equal(runtime.prepareFocusHandoff(cli), null);
  });

  it("still rejects a detached terminal reached through a valid permission handoff", async t => {
    const { runtime, sessions } = fixture(t, [], { inspectTerminals: async () =>
      new Map([[cli.id, { canFocus: false, reason: "local-frontend-tmux-client-not-found" }]]) });
    const focusHandoff = runtime.prepareFocusHandoff(cli);
    const effects = [];
    assert.equal(await mainDispatch(runtime, sessions, effects)(cli.id, { fallbackEntry: cli, focusHandoff }), false);
    assert.equal(effects.length, 0);
  });

  it("bounds unused handoffs and reclaims them after expiration", t => {
    let clock = 0;
    const { runtime } = fixture(t, [], { now: () => clock });
    for (let i = 0; i < 32; i++) assert.ok(runtime.prepareFocusHandoff({ ...cli, id: "handoff-" + i }));
    assert.equal(runtime.prepareFocusHandoff(cli), null);
    clock = 10001;
    assert.ok(runtime.prepareFocusHandoff(cli));
  });

  it("verifies a current permission-only fallback and rejects it after the card disappears", async t => {
    const pending = deferred();
    let current = { ...cli, agentId: "codex" };
    const { runtime, sessions } = fixture(t, [], { getSession: () => current,
      inspectTerminals: () => pending.promise });
    const clicked = runtime.verify(current);
    pending.resolve(new Map([[cli.id, { canFocus: true }]]));
    assert.equal((await clicked).canFocus, true);
    assert.equal(sessions.size, 0, "a navigation fallback must not manufacture a state row");
    current = null;
    assert.equal((await runtime.verify({ ...cli, agentId: "codex" })).canFocus, false);
  });

  it("rejects a stale click after the row becomes headless, sleeping or startup recovery", async t => {
    for (const override of [{ headless: true }, { state: "sleeping" }, { startupRecovered: true }]) {
      const { runtime, sessions } = fixture(t, [cli]);
      await runtime.refresh();
      sessions.set(cli.id, { ...cli, ...override });
      assert.equal((await runtime.verify(cli)).canFocus, false);
      assert.equal(getSessionFocusTarget({ ...cli, ...override }, { osPlatform: "darwin" }).canFocus, false);
    }
  });

  it("drops an in-flight result when the session process identity changes", async t => {
    const pending = deferred();
    const { runtime, sessions, snapshot } = fixture(t, [cli], { inspectTerminals: () => pending.promise });
    const query = runtime.refresh();
    sessions.set(cli.id, { ...cli, agentPid: 777 });
    pending.resolve(new Map([[cli.id, { canFocus: true }]]));
    await query;
    assert.equal(snapshot().sessions[0].canFocus, false);
  });

  it("does not reuse an old result after SessionEnd and same-id recreation", async t => {
    const pending = deferred();
    const { runtime, sessions, snapshot } = fixture(t, [cli], { inspectTerminals: () => pending.promise });
    const query = runtime.verify(cli);
    sessions.delete(cli.id);
    runtime.forget(cli.id);
    sessions.set(cli.id, { ...cli });
    pending.resolve(new Map([[cli.id, { canFocus: true }]]));
    assert.equal((await query).canFocus, false);
    assert.equal(snapshot().sessions[0].canFocus, false);
  });

  it("stops timers, aborts queries and cannot publish after disposal", async t => {
    const pending = deferred();
    let signal, changes = 0, timer, cleared = false;
    const { runtime } = fixture(t, [cli], { inspectTerminals: (_entries, options) => { signal = options.signal; return pending.promise; },
      onChange: () => changes++, setIntervalImpl: callback => { timer = callback; return 1; }, clearIntervalImpl: () => { cleared = true; } });
    runtime.start();
    const query = runtime.refresh();
    await Promise.resolve();
    runtime.dispose();
    assert.equal(signal.aborted, true);
    assert.equal(cleared, true);
    pending.resolve(new Map([[cli.id, { canFocus: true }]]));
    await query;
    await timer();
    assert.equal(changes, 0);
    assert.equal(runtime.getAvailability(cli), null);
  });

  it("polls attach and detach without receiving new session events", async t => {
    let attached = false, timer;
    const { runtime, snapshot } = fixture(t, [cli], { inspectTerminals: async entries =>
      new Map(entries.map(entry => [entry.id, { canFocus: attached, reason: attached ? undefined : "local-frontend-tmux-client-not-found" }])),
    setIntervalImpl: callback => { timer = callback; return 1; }, clearIntervalImpl: () => {} });
    runtime.start();
    await runtime.refresh();
    assert.equal(snapshot().sessions[0].canFocus, false);
    attached = true;
    await timer();
    assert.equal(snapshot().sessions[0].canFocus, true);
    attached = false;
    await timer();
    assert.equal(snapshot().sessions[0].canFocus, false);
  });

  it("preserves protocol launchers and the explicit Orca/herdr carriers", async t => {
    const entries = [
      { id: "codex:019e115a-4df2-7ed0-b90e-8e6345aca777", agentId: "codex", codexOriginator: "codex_work_desktop" },
      { id: "dsh", agentId: "deepseek-harness", dshCarrier: "desktop" },
      { id: "orca", host: "remote", orcaPaneKey: "tab:leaf" },
      { id: "herdr", sourcePid: 88, herdrPaneId: "w5:p4" },
    ];
    const { runtime } = fixture(t, entries, { inspectTerminals: () => { throw new Error("no process query needed"); } });
    await runtime.refresh();
    for (const entry of entries) {
      assert.equal(runtime.managed(entry), false);
      assert.equal(getSessionFocusTarget(entry, { osPlatform: "darwin", getSessionFocusAvailability: runtime.getAvailability }).canFocus, true);
    }
  });

  it("keeps live frontend identity ahead of an older notification fallback", () => {
    const entry = mergeSessionFocusEntry({ ...cli, sourcePid: null, tmuxClient: null },
      { ...remote, sourcePid: 901, tmuxClient: "/dev/ttys007" }, cli.id);
    assert.equal(entry.sourcePid, null);
    assert.equal(entry.tmuxClient, null);
    assert.equal(entry.codebuddyClient, "CLI");
    assert.equal(entry.host, "CVM", "absent legacy fields can still come from a permission-only fallback");
    const explicitLocal = mergeSessionFocusEntry({ ...cli, host: null, profileId: "local" }, remote, cli.id);
    assert.equal(explicitLocal.host, null);
    assert.equal(explicitLocal.profileId, "local");
  });
});
