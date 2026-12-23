"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createSessionFocusRuntime } = require("../src/session-focus-runtime");
const { getSessionFocusTarget, needsSessionFocusAvailability, mergeSessionFocusEntry } = require("../src/session-focus");
const { buildSessionSnapshot, sessionSnapshotSignature } = require("../src/state-session-snapshot");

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
    findRunningCodeBuddyApp: async () => app, ...overrides });
  t.after(() => runtime.dispose());
  const options = { focusHostPlatform: overrides.osPlatform || "darwin", getSessionFocusAvailability: runtime.getAvailability };
  return { sessions, runtime, options, snapshot: () => buildSessionSnapshot(sessions, options) };
}

describe("remote CodeBuddy IDE availability", () => {
  it("runs no application lookup for ordinary sessions or unsupported hosts", async t => {
    for (const osPlatform of ["win32", "darwin", "linux"]) {
      const entries = [cli, { ...cli, codebuddyClient: "CodeBuddyIDE" }, { ...remote, codebuddyClient: "CLI" },
        { ...remote, headless: true }, { ...remote, platform: "wsl" }, { ...remote, state: "sleeping" },
        { ...remote, startupRecovered: true }, { ...cli, agentId: "opencode" }];
      if (osPlatform === "linux") entries.push(remote);
      let calls = 0;
      const { runtime } = fixture(t, entries.map((e, i) => ({ ...e, id: String(i) })),
        { osPlatform, findRunningCodeBuddyApp: () => { calls++; return app; } });
      for (const entry of entries) {
        assert.equal(needsSessionFocusAvailability(entry, { osPlatform }), false);
        assert.equal(runtime.getAvailability(entry), null);
      }
      await runtime.refresh();
      assert.equal(calls, 0);
    }
  });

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

  it("broadcasts an unchanged positive result again after its cached proof expired", async t => {
    let clock = 0, changes = 0;
    const { runtime, snapshot } = fixture(t, [remote], { now: () => clock, maxAgeMs: 5000, onChange: () => changes++ });
    await runtime.refresh();
    assert.equal(changes, 1);
    clock = 5001;
    assert.equal(snapshot().sessions[0].canFocus, false);
    await runtime.refresh();
    assert.equal(changes, 2, "the restored proof must reach an already-disabled HUD/Dashboard");
    assert.equal(snapshot().sessions[0].canFocus, true);
  });

  it("checks again on click and drops an app that has closed", async t => {
    let current = app;
    const { runtime, snapshot } = fixture(t, [remote], { findRunningCodeBuddyApp: async () => current });
    await runtime.refresh();
    assert.equal(snapshot().sessions[0].canFocus, true);
    current = null;
    assert.equal(await runtime.verify(remote), null);
    assert.equal(snapshot().sessions[0].canFocus, false);
    current = app;
    await runtime.refresh();
    assert.deepEqual(await runtime.verify(remote), app);
  });

  it("PR #1454 follow-up: a click starts a fresh query instead of reusing a pending background result", async t => {
    const appA = app;
    const appB = { bundlePath: "/Applications/CodeBuddy CN.app", urlScheme: "codebuddycn" };
    const poll = deferred();
    const clickLookup = deferred();
    const signals = [];
    let calls = 0;
    const { runtime, snapshot } = fixture(t, [remote], {
      findRunningCodeBuddyApp: (options) => {
        const call = calls++;
        signals.push(options.signal);
        return call === 0 ? poll.promise : clickLookup.promise;
      },
    });
    const background = runtime.refresh();
    const clicked = runtime.verify(remote);
    assert.equal(calls, 2);
    assert.equal(signals[0].aborted, true);
    clickLookup.resolve(appB);
    assert.deepEqual(await clicked, appB);
    poll.resolve(appA);
    await background;
    assert.equal(calls, 2);
    assert.equal(snapshot().sessions[0].canFocus, true);
  });

  it("PR #1454 follow-up: times out an unanswered lookup after 6 seconds and aborts its signal", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let signal;
    const { runtime, snapshot } = fixture(t, [remote], {
      findRunningCodeBuddyApp: (options) => {
        signal = options.signal;
        return new Promise(() => {});
      },
    });
    const pending = runtime.refresh();
    t.mock.timers.tick(6000);
    const result = await pending;
    assert.deepEqual(result, { canFocus: false, reason: "local-frontend-query-failed" });
    assert.equal(signal.aborted, true);
    assert.equal(snapshot().sessions[0].focusUnavailableReason, "local-frontend-query-failed");
  });

  it("PR #1454 follow-up: stops polling without eligible sessions and restarts after a read", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let calls = 0;
    const { sessions, runtime } = fixture(t, [remote], {
      findRunningCodeBuddyApp: async () => { calls++; return app; },
      pollMs: 2000,
    });
    await runtime.refresh();
    assert.equal(calls, 1);
    sessions.delete(remote.id);
    t.mock.timers.tick(2000);
    await Promise.resolve();
    assert.equal(calls, 1);
    t.mock.timers.tick(20000);
    await Promise.resolve();
    assert.equal(calls, 1);
    sessions.set(remote.id, { ...remote });
    assert.equal(runtime.getAvailability(remote), null);
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 2);
  });

  it("PR #1454 follow-up: reports local-frontend-query-failed when the lookup throws", async t => {
    const { runtime, snapshot } = fixture(t, [remote], {
      findRunningCodeBuddyApp: async () => { throw new Error("lookup failed"); },
    });
    await runtime.refresh();
    const entry = snapshot().sessions[0];
    assert.equal(entry.canFocus, false);
    assert.equal(entry.focusUnavailableReason, "local-frontend-query-failed");
  });

  it("does not let a late poll overwrite a newer click", async t => {
    const poll = deferred();
    let calls = 0;
    const { runtime, snapshot } = fixture(t, [remote], {
      findRunningCodeBuddyApp: () => ++calls === 1 ? poll.promise : null,
    });
    const first = runtime.refresh();
    assert.equal(await runtime.verify(remote), null);
    poll.resolve(app);
    await first;
    assert.equal(snapshot().sessions[0].canFocus, false);
  });

  it("uses the live remote conversation instead of a stale approval target", () => {
    const entry = mergeSessionFocusEntry(remote, cli, remote.id);
    assert.equal(entry.host, remote.host);
    assert.equal(entry.rawSessionId, remote.rawSessionId);
    assert.equal(entry.sourcePid, undefined);
  });

  it("cancels an in-flight click when its conversation changes or is removed and recreated", async t => {
    for (const change of [{ rawSessionId: "other" }, { state: "sleeping" }, { headless: true }, null]) {
      const lookup = deferred();
      const { sessions, runtime } = fixture(t, [remote], { findRunningCodeBuddyApp: () => lookup.promise });
      const click = runtime.verify(remote);
      if (!change) runtime.forget(remote.id);
      sessions.set(remote.id, { ...remote, ...change });
      lookup.resolve(app);
      assert.equal(await click, null);
    }
  });

  it("does not give an ended session the click for a new row with the same ID", async t => {
    const lookup = deferred();
    const { runtime, sessions } = fixture(t, [remote], { findRunningCodeBuddyApp: () => lookup.promise });
    const stale = runtime.verify(remote);
    sessions.delete(remote.id);
    runtime.forget(remote.id);
    sessions.set(remote.id, { ...remote });
    const current = runtime.verify({ ...remote });
    lookup.resolve(app);
    assert.equal(await stale, null);
    assert.deepEqual(await current, app);
  });

  it("aborts outstanding discovery and stops broadcasting after disposal", async t => {
    let signal, changes = 0;
    const lookup = deferred();
    const { runtime } = fixture(t, [remote], {
      findRunningCodeBuddyApp: options => { signal = options.signal; return lookup.promise; },
      onChange: () => changes++,
    });
    const pending = runtime.refresh();
    runtime.dispose();
    assert.equal(signal.aborted, true);
    lookup.resolve(app);
    await pending;
    assert.equal(changes, 0);
    assert.equal(runtime.getAvailability(remote), null);
  });
});
