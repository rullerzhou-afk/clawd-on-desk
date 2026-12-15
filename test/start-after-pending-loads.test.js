"use strict";

const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const { startAfterPendingLoads } = require("../src/start-after-pending-loads");

const MAIN_SOURCE = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");

function fakeWebContents({ loading = true } = {}) {
  const webContents = new EventEmitter();
  webContents.destroyed = false;
  webContents.loading = loading;
  webContents.isDestroyed = () => webContents.destroyed;
  webContents.isLoading = () => webContents.loading;
  webContents.destroy = () => {
    webContents.destroyed = true;
    webContents.emit("destroyed");
  };
  return webContents;
}

function fakeTimers() {
  const timers = [];
  return {
    setTimeout(fn, ms) {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      if (timer) timer.cleared = true;
    },
    timers,
  };
}

function startCounter() {
  let count = 0;
  return {
    start: () => { count += 1; },
    count: () => count,
  };
}

function pendingListenerCount(webContents) {
  return webContents.listenerCount("did-stop-loading") + webContents.listenerCount("destroyed");
}

test("waits for every pending webContents before starting once", () => {
  const first = fakeWebContents();
  const second = fakeWebContents();
  const timers = fakeTimers();
  const started = startCounter();

  startAfterPendingLoads([first, second], started.start, {
    fallbackMs: 5000,
    isQuitting: () => false,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  first.emit("did-stop-loading");

  assert.equal(started.count(), 0, "one of two pending is still loading");

  second.emit("did-stop-loading");
  second.emit("did-stop-loading");

  assert.equal(started.count(), 1);
  assert.equal(timers.timers[0].cleared, true, "the load path clears the fallback timer");
  assert.equal(pendingListenerCount(first), 0);
  assert.equal(pendingListenerCount(second), 0);
});

test("entries that are not loading or already destroyed are ignored", () => {
  const destroyed = fakeWebContents();
  destroyed.destroyed = true;
  const timers = fakeTimers();
  const started = startCounter();

  startAfterPendingLoads([null, fakeWebContents({ loading: false }), destroyed], started.start, {
    fallbackMs: 5000,
    isQuitting: () => false,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });

  assert.equal(started.count(), 1, "nothing is pending, so it starts right away");
  assert.equal(timers.timers.length, 0, "no fallback timer is needed");
  assert.equal(pendingListenerCount(destroyed), 0);
});

test("a destroyed webContents counts as done", () => {
  const first = fakeWebContents();
  const second = fakeWebContents();
  const started = startCounter();

  startAfterPendingLoads([first, second], started.start, {
    fallbackMs: 5000,
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  first.destroy();

  assert.equal(started.count(), 0, "the other window is still loading");

  second.emit("did-stop-loading");

  assert.equal(started.count(), 1);
});

test("a window that stops loading and is then destroyed counts as done only once", () => {
  const first = fakeWebContents();
  const second = fakeWebContents();
  const started = startCounter();

  startAfterPendingLoads([first, second], started.start, {
    fallbackMs: 5000,
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  first.emit("did-stop-loading");
  first.destroy();

  assert.equal(started.count(), 0, "the second window is still loading");

  second.emit("did-stop-loading");

  assert.equal(started.count(), 1);
});

test("the fallback timer starts it once and removes every listener at once", () => {
  const first = fakeWebContents();
  const second = fakeWebContents();
  const timers = fakeTimers();
  const started = startCounter();

  startAfterPendingLoads([first, second], started.start, {
    fallbackMs: 5000,
    isQuitting: () => false,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  assert.equal(timers.timers.length, 1);
  assert.equal(timers.timers[0].ms, 5000);
  timers.timers[0].fn();

  assert.equal(started.count(), 1);
  assert.equal(pendingListenerCount(first), 0, "no listener outlives the run");
  assert.equal(pendingListenerCount(second), 0, "no listener outlives the run");

  first.emit("did-stop-loading");
  second.emit("did-stop-loading");

  assert.equal(started.count(), 1, "a late did-stop-loading does not start again");
});

test("a webContents destroyed before the fallback fires still starts from the timer", () => {
  const only = fakeWebContents();
  const timers = fakeTimers();
  const started = startCounter();

  startAfterPendingLoads([only], started.start, {
    fallbackMs: 5000,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  });
  only.destroy();
  timers.timers[0].fn();

  assert.equal(started.count(), 1);
});

test("skips the start while the app is quitting", () => {
  for (const trigger of ["load", "timer"]) {
    const only = fakeWebContents();
    const timers = fakeTimers();
    const started = startCounter();

    startAfterPendingLoads([only], started.start, {
      fallbackMs: 5000,
      isQuitting: () => true,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });
    if (trigger === "load") only.emit("did-stop-loading");
    else timers.timers[0].fn();

    assert.equal(started.count(), 0, `${trigger} path must not start`);
    assert.equal(pendingListenerCount(only), 0, `${trigger} path still cleans up`);
  }
});

test("a throwing start is reported to onError once instead of escaping the event or timer", () => {
  const failure = new Error("spawn EACCES");

  for (const trigger of ["load", "timer"]) {
    const only = fakeWebContents();
    const timers = fakeTimers();
    const started = startCounter();
    const errors = [];

    startAfterPendingLoads([only], () => { started.start(); throw failure; }, {
      fallbackMs: 5000,
      onError: (err) => errors.push(err),
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });
    assert.doesNotThrow(() => {
      if (trigger === "load") only.emit("did-stop-loading");
      else timers.timers[0].fn();
    }, `${trigger} path must not rethrow`);
    only.emit("did-stop-loading");
    timers.timers[0].fn();

    assert.equal(started.count(), 1, `${trigger} path settles after one attempt`);
    assert.deepEqual(errors, [failure], `${trigger} path reports the error exactly once`);
  }
});

test("a throwing onError does not escape the event or the timer", () => {
  for (const trigger of ["load", "timer"]) {
    const only = fakeWebContents();
    const timers = fakeTimers();

    startAfterPendingLoads([only], () => { throw new Error("spawn EACCES"); }, {
      fallbackMs: 5000,
      onError: () => { throw new Error("log write failed"); },
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });
    assert.doesNotThrow(() => {
      if (trigger === "load") only.emit("did-stop-loading");
      else timers.timers[0].fn();
    }, `${trigger} path must not rethrow the logging error`);
    assert.equal(pendingListenerCount(only), 0);
  }
});

test("main.js starts the focus helper after the startup windows stop loading", () => {
  assert.doesNotMatch(
    MAIN_SOURCE,
    /^[ \t]*initFocusHelper\(\);[ \t]*$/m,
    "no bare initFocusHelper() statement may remain"
  );

  const callPattern = /startAfterPendingLoads\(electronWebContents\.getAllWebContents\(\),\s*initFocusHelper,\s*\{([^}]*)\}/;
  const call = MAIN_SOURCE.match(callPattern);
  assert.ok(call, "the helper is started from every live webContents");
  const options = call[1];
  assert.match(options, /fallbackMs:\s*FOCUS_HELPER_START_FALLBACK_MS/);
  assert.match(options, /isQuitting:\s*\(\)\s*=>\s*isQuitting/);
  assert.match(options, /onError:\s*\(err\)\s*=>\s*focusLog\(/);

  const callIndex = call.index;
  assert.ok(
    MAIN_SOURCE.lastIndexOf("_tutorial.open()") < callIndex,
    "every startup window, including the tutorial, exists before the wait starts"
  );
  assert.ok(
    callIndex < MAIN_SOURCE.indexOf("codexPetMain.enqueueImportUrlsFromArgv(process.argv)"),
    "the wait is registered before the rest of the startup block"
  );

  assert.match(MAIN_SOURCE, /const \{ webContents: electronWebContents \} = require\("electron"\);/);
  assert.match(MAIN_SOURCE, /require\("\.\/start-after-pending-loads"\)/);
  assert.match(MAIN_SOURCE, /FOCUS_HELPER_START_FALLBACK_MS = 5000;/);
});
