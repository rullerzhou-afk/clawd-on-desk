"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { registerPetInteractionIpc } = require("../src/pet-interaction-ipc");
const { createDisplayedVisualProjection } = require("../src/displayed-visual-projection");

// Runs the real onStrandedDragLockReleased hook body from main.js (plus the
// finishStrandedDragGesture helper it uses) with the given globals; returns
// the captured callback. The context object itself becomes the VM global, so
// the test can read back what the hook assigns (idlePaused, mouseOverPet).
function loadStrandedRelease(context) {
  const main = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
  const from = main.indexOf("const STRANDED_DRAG_FINISH_GRACE_MS");
  const to = main.indexOf("  screen,", from);
  assert.ok(from >= 0 && to > from);
  let captured = null;
  context.createPetWindowRuntime = (options) => { captured = options; return {}; };
  context.__petInteractionIpc = context.petInteractionIpc;
  // Main's render window is alive and the app is not quitting unless a test
  // says otherwise.
  if (!("win" in context)) context.win = { isDestroyed: () => false };
  if (!("isQuitting" in context)) context.isQuitting = false;
  vm.runInNewContext(main.slice(from, to) + "\n});\npetInteractionIpc = __petInteractionIpc;", context);
  assert.equal(typeof captured.onStrandedDragLockReleased, "function");
  return captured.onStrandedDragLockReleased;
}

// A minimal real pet-interaction IPC layer: the hook's fallback runs through
// its finishDragGestureOnBehalf, so the drag-id guard and the pose ending are
// the real ones.
function createInteraction(events) {
  const noop = () => {};
  const listeners = new Map();
  let falling = false;
  let locked = false;
  const fallIntentionals = [];
  const ipc = registerPetInteractionIpc({
    ipcMain: { on: (c, l) => listeners.set(c, l), handle: noop, removeListener: noop, removeHandler: noop },
    showContextMenu: noop, moveWindowForDrag: noop, setIdlePaused: noop, setLowPowerIdlePaused: noop,
    isMiniTransitioning: () => false, getCurrentState: () => "idle", getCurrentSvg: () => "idle.svg",
    sendToRenderer: (channel) => events.push([channel]),
    recoverVisiblePetAfterRendererLoad: noop, settleVisual: noop,
    setDragLocked: (value) => { locked = value; }, setMouseOverPet: noop, cancelRoam: noop,
    beginDragSnapshot: noop, clearDragSnapshot: noop,
    syncHitWin: noop, isMiniMode: () => false, checkMiniModeSnap: noop, hasPetWindow: () => true,
    getPetWindowBounds: () => ({ x: 10, y: 20, width: 100, height: 100 }),
    getCurrentPixelSize: () => ({ width: 100, height: 100 }),
    computeDragEndBounds: (bounds) => bounds,
    applyPetWindowBounds: noop,
    flushRuntimeStateToPrefs: () => events.push(["save"]),
    reassertWinTopmost: noop, scheduleHwndRecovery: noop, repositionFloatingBubbles: noop,
    exitMiniMode: noop, getFocusableLocalHudSessionIds: () => [],
    focusLog: noop, showDashboard: noop, focusSession: noop, revealSessionHud: noop,
    statPath: async () => ({}), openTerminalAt: async () => ({ ok: true }),
    startGravityFall: (_onEnd, intentional) => { falling = true; fallIntentionals.push(intentional); events.push(["fall"]); return true; },
    isGravityFalling: () => falling,
  });
  return {
    ipc,
    land: () => { falling = false; },
    isLocked: () => locked,
    fallIntentionals,
    // A press in the hit window takes main's drag lock with its drag id.
    press: (dragId) => { listeners.get("drag-lock")(null, true, "mouse", dragId); },
    // The hit window's own stop path: drag-lock(false, dragId) then drag-end.
    hitWindowStops: (dragId) => {
      listeners.get("drag-lock")(null, false, undefined, dragId);
      listeners.get("drag-end")(null, false);
    },
  };
}

test("Windows forced release lets the input window end the drag first, then main does", () => {
  const events = [];
  const timers = [];
  const interaction = createInteraction(events);
  const release = loadStrandedRelease({
    isWin: true,
    setTimeout: (cb, ms) => { timers.push({ cb, ms }); },
    clearTimeout() {},
    safeConsoleError: (...args) => events.push(["error", ...args]),
    petInteractionIpc: interaction.ipc,
    dragWatchdog: { disarm() {} },
    sendToHitWin: (channel, dragId) => events.push([channel, dragId]),
    sendRawToRenderer: (channel) => events.push([channel]),
  });
  release(41, { finishGesture: true });
  // The input window is told to end the drag itself; the pose is not ended here.
  assert.deepStrictEqual(events, [["force-drag-release", 41]], "no immediate end-drag-reaction");
  assert.equal(timers.length, 1, "one fallback is armed");
  assert.ok(timers[0].ms >= 50 && timers[0].ms <= 250, "a short window for a live window to answer");

  // The hit window does not answer: main finishes the gesture itself.
  timers[0].cb();
  assert.deepStrictEqual(events.slice(1), [["save"], ["fall"]], "clamp, save and drop, once");
});

test("a live input window's reply wins the race and main does not finish the gesture again", () => {
  const events = [];
  const timers = [];
  const interaction = createInteraction(events);
  const release = loadStrandedRelease({
    isWin: true,
    setTimeout: (cb, ms) => { timers.push({ cb, ms }); },
    clearTimeout() {},
    safeConsoleError: (...args) => events.push(["error", ...args]),
    petInteractionIpc: interaction.ipc,
    dragWatchdog: { disarm() {} },
    sendToHitWin: (channel, dragId) => events.push([channel, dragId]),
  });
  release(41, { finishGesture: true });
  // The live window answers the forced release through its normal stop path.
  interaction.hitWindowStops(41);
  const afterReply = events.length;
  timers[0].cb();
  assert.deepStrictEqual(events.slice(afterReply), [], "no second clamp, fall or pose end");
});

// The real hook with the flags it resets, a fake timer queue and a recording
// watchdog, bound to a real pet-interaction IPC layer.
function hookFor(events) {
  const timers = [];
  const cleared = [];
  const errors = [];
  const disarms = [];
  const interaction = createInteraction(events);
  const context = {
    isWin: true,
    idlePaused: true,
    mouseOverPet: true,
    setTimeout: (cb) => { timers.push(cb); return timers.length; },
    clearTimeout: (handle) => { cleared.push(handle); },
    safeConsoleError: (...args) => errors.push(args),
    petInteractionIpc: interaction.ipc,
    dragWatchdog: { disarm: () => { disarms.push(1); } },
    sendToHitWin: (channel, dragId) => events.push([channel, dragId]),
    sendRawToRenderer() {},
  };
  const release = loadStrandedRelease(context);
  return { release, timers, cleared, errors, disarms, interaction, context };
}

test("a press that takes the lock before the fallback fires keeps its own gesture", () => {
  const events = [];
  const h = hookFor(events);
  h.interaction.press(41);
  h.release(41, { finishGesture: true });
  // The watchdog's release freed main's lock; a new press takes it before
  // the 80 ms are up.
  h.interaction.press(42);
  h.timers[0]();
  assert.deepStrictEqual(events, [["force-drag-release", 41]], "the fallback finishes nothing for the newer press");
  assert.equal(h.interaction.isLocked(), true, "the newer press still holds the lock");
  h.interaction.hitWindowStops(42);
  assert.deepStrictEqual(events.slice(1), [["save"], ["fall"]], "the newer gesture ends on its own");
});

test("a new stranded release cancels the fallback still pending for the gesture before it", () => {
  const events = [];
  const h = hookFor(events);
  h.interaction.press(41);
  h.release(41, { finishGesture: true });
  h.interaction.hitWindowStops(41);
  // The next press is stranded as well: its fallback replaces the old one.
  h.interaction.press(42);
  h.release(42, { finishGesture: true });
  assert.deepStrictEqual(h.cleared, [1], "the pending fallback of the first gesture is cancelled");
  h.timers[1]();
  assert.deepStrictEqual(events.slice(4), [["save"], ["fall"]], "only the second gesture is finished by main");
});

test("a throw inside the fallback timer is logged and never escapes", () => {
  const events = [];
  const h = hookFor(events);
  h.interaction.press(41);
  h.release(41, { finishGesture: true });
  h.interaction.ipc.finishDragGestureOnBehalf = () => { throw new Error("boom"); };
  assert.doesNotThrow(() => h.timers[0]());
  assert.equal(h.errors.length, 1, "the error is logged once");
  assert.match(String(h.errors[0][1]), /boom/);
});

test("every stranded release disarms the watchdog", () => {
  for (const options of [undefined, { finishGesture: true }, { finishGesture: false }]) {
    const h = hookFor([]);
    h.release(41, options);
    assert.equal(h.disarms.length, 1, String(options && options.finishGesture));
  }
});

test("a finish on behalf drops the pet, it never throws it", () => {
  const h = hookFor([]);
  h.interaction.press(41);
  h.release(41, { finishGesture: true });
  h.timers[0]();
  assert.deepStrictEqual(h.interaction.fallIntentionals, [false]);
});

test("the fallback does nothing once the app is quitting or the pet window is gone", () => {
  for (const gone of [
    (c) => { c.isQuitting = true; },
    (c) => { c.win = null; },
    (c) => { c.win = { isDestroyed: () => true }; },
  ]) {
    const events = [];
    const h = hookFor(events);
    h.context.win = { isDestroyed: () => false };
    h.context.isQuitting = false;
    h.interaction.press(41);
    h.release(41, { finishGesture: true });
    gone(h.context);
    h.timers[0]();
    assert.deepStrictEqual(events, [["force-drag-release", 41]], "nothing is finished for a closing app");
  }
});

test("quitting cancels a pending fallback timer", () => {
  // The anchor spans two lines; a Windows checkout has CRLF line endings.
  const main = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8").replace(/\r\n/g, "\n");
  const from = main.indexOf('app.on("before-quit", (event) => {\n    quotaNotificationIpc.dispose();');
  const to = main.indexOf("    if (quitCleanupStarted) return;", from);
  assert.ok(from >= 0 && to > from);
  const cleared = [];
  const context = {
    app: { on: (_event, handler) => { context.__quit = handler; } },
    quotaNotificationIpc: { dispose() {} },
    petActivity: null,
    companionPets: null,
    isQuitting: false,
    appQuitDrainReady: true,
    strandedDragFinishTimer: 7,
    clearTimeout: (handle) => { cleared.push(handle); },
  };
  vm.runInNewContext(main.slice(from, to) + "\n  });", context);
  context.__quit({ preventDefault() {} });
  assert.deepStrictEqual(cleared, [7], "the timer is cancelled on quit");
  assert.equal(context.strandedDragFinishTimer, null);
  assert.equal(context.isQuitting, true);
});

test("a stranded release clears the idle-pause and mouse-over flags", () => {
  for (const finishGesture of [true, false]) {
    const h = hookFor([]);
    h.release(41, { finishGesture });
    assert.equal(h.context.idlePaused, false, "idlePaused");
    assert.equal(h.context.mouseOverPet, false, "mouseOverPet");
  }
});

test("the stranded release hook passes the drag id to the hit window", () => {
  // The renderer compares this id with its active drag: a release without it
  // could stop a drag that a reloaded document started after the old one.
  const events = [];
  const interaction = createInteraction(events);
  const release = loadStrandedRelease({
    isWin: true,
    setTimeout() {}, clearTimeout() {},
    safeConsoleError() {},
    petInteractionIpc: interaction.ipc,
    dragWatchdog: { disarm() {} },
    sendToHitWin: (channel, dragId) => events.push([channel, dragId]),
    sendRawToRenderer: (channel) => events.push([channel]),
  });
  release(41);
  // A user-invoked release ends the pose itself on Windows: no live input
  // window holds it, and nothing else will end it.
  assert.deepStrictEqual(events, [["force-drag-release", 41], ["end-drag-reaction"]]);
});

test("off Windows a user-invoked release leaves the pose to the renderer's own resume", () => {
  const events = [];
  const interaction = createInteraction(events);
  const release = loadStrandedRelease({
    isWin: false,
    setTimeout() {}, clearTimeout() {},
    safeConsoleError() {},
    petInteractionIpc: interaction.ipc,
    dragWatchdog: { disarm() {} },
    sendToHitWin: (channel, dragId) => events.push([channel, dragId]),
    sendRawToRenderer: (channel) => events.push([channel]),
  });
  release(41);
  assert.deepStrictEqual(events, [["force-drag-release", 41]]);
});

test("after the document was replaced the hit window gets only a release by the old drag's id", () => {
  // An id-less release stops whatever drag the new document is running, so
  // without a usable id main keeps the hit window out of it and finishes the
  // gesture itself.
  for (const [dragId, sent] of [[41, [["force-drag-release", 41]]], [null, []], [undefined, []], ["41", []]]) {
    const events = [];
    const timers = [];
    const interaction = createInteraction(events);
    const release = loadStrandedRelease({
      isWin: true,
      setTimeout: (cb) => { timers.push({ cb }); },
      clearTimeout() {},
      safeConsoleError() {},
      petInteractionIpc: interaction.ipc,
      dragWatchdog: { disarm() {} },
      sendToHitWin: (channel, id) => events.push([channel, id]),
      sendRawToRenderer() {},
    });
    release(dragId, { finishGesture: true, documentReplaced: true });
    assert.deepStrictEqual(events, sent, String(dragId));
    assert.equal(timers.length, 1, "main still finishes the gesture itself");
    timers[0].cb();
    assert.deepStrictEqual(events.slice(sent.length), [["save"], ["fall"]], "finished once, by main");
  }
});

test("a user-invoked stranded release only frees the lock and never finishes the gesture", () => {
  // Bring to primary display, send to display and hide place the pet on
  // purpose; a clamp and drop from there would undo the user's choice.
  const events = [];
  const timers = [];
  const interaction = createInteraction(events);
  const release = loadStrandedRelease({
    isWin: true,
    setTimeout: (cb, ms) => { timers.push({ cb, ms }); },
    clearTimeout() {},
    safeConsoleError: (...args) => events.push(["error", ...args]),
    petInteractionIpc: interaction.ipc,
    dragWatchdog: { disarm() {} },
    sendToHitWin: (channel, dragId) => events.push([channel, dragId]),
    sendRawToRenderer: (channel) => events.push([channel]),
  });
  release(41);
  assert.deepStrictEqual(timers, [], "no fallback finish is armed");
  assert.deepStrictEqual(events, [["force-drag-release", 41], ["end-drag-reaction"]], "a live window may still unwind its own gesture");
});

test("the watchdog's stranded release hands the drag id to the lock owner", () => {
  const main = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
  const from = main.indexOf("const dragWatchdog = createWinDragWatchdog({");
  const to = main.indexOf("});", from);
  assert.ok(from >= 0 && to > from);
  const applied = [];
  let synced = 0;
  const context = {
    isWin: true,
    safeConsoleError: () => {},
    createWinDragWatchdog: (options) => options,
    petWindowRuntime: {
      releaseStrandedDragLock: (dragId, options) => { applied.push([dragId, options]); return true; },
      syncHitWin: () => { synced += 1; },
    },
  };
  vm.runInNewContext(main.slice(from, to + 3) + "\ndragWatchdog.onStrandedRelease(41);", context);
  assert.equal(applied.length, 1);
  assert.equal(applied[0][0], 41);
  // The options object comes from another realm; compare its own properties.
  assert.deepStrictEqual({ ...applied[0][1] }, { finishGesture: true }, "a stranded drag is finished, not just released");
  assert.equal(synced, 1);
});

test("lock acquisition asks the main tick for a tick within 50ms", () => {
  // The main tick idles for seconds in the background; without this the
  // watchdog would not see the stranded release for that long.
  const main = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
  const from = main.indexOf("onDragLockAcquired: () => {");
  const to = main.indexOf("setMouseOverPet:", from);
  assert.ok(from >= 0 && to > from);
  for (const hasTick of [true, false]) {
    const scheduled = [];
    const context = { _tick: hasTick ? { scheduleSoon: (ms) => scheduled.push(ms) } : null };
    vm.runInNewContext("const hooks = {\n" + main.slice(from, to) + "\n};\nhooks.onDragLockAcquired();", context);
    assert.deepStrictEqual(scheduled, hasTick ? [50] : [], "a missing tick runtime must not throw");
  }
});

test("the main drag-lock wrapper hands the release delta to the lock owner", () => {
  const main = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
  const from = main.indexOf("setDragLocked: (value, releaseDelta) => {");
  const to = main.indexOf("onDragWatchdogStart:", from);
  assert.ok(from >= 0 && to > from);
  const applied = [];
  let disarmed = 0;
  const context = {
    dragWatchdog: { disarm: () => { disarmed += 1; } },
    _mini: { cancelPendingMiniPeek() {} },
    topmostRuntime: { raisePetWindows() {} },
    petWindowRuntime: { setDragLocked: (value, delta) => applied.push([value, delta]) },
  };
  vm.runInNewContext("const hooks = {\n" + main.slice(from, to) + "\n};"
    + "\nhooks.setDragLocked(false, { x: 70, y: -15 });\nhooks.setDragLocked(true);", context);
  assert.deepStrictEqual(applied.map(([value, delta]) => [value, delta && { ...delta }]), [
    [false, { x: 70, y: -15 }],
    [true, undefined],
  ]);
  assert.equal(disarmed, 1, "only the release disarms the watchdog");
});

function heldPoseHarness() {
  const main = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
  const from = main.indexOf("function resolveDragReactionFile(");
  const to = main.indexOf("function sendToHitWin(", from);
  assert.ok(from >= 0 && to > from);
  const theme = { _id: "test", states: { idle: ["rest.svg"] }, reactions: { drag: { file: "held.svg", fileLeft: "left.svg" } } };
  const current = { name: "working", file: "work.svg" };
  const projection = { requested: { themeId: theme._id, source: "reaction", file: "left.svg" } };
  const requests = [];
  const ctx = {
    isWin: true, doNotDisturb: false, pendingPermissions: [],
    companionPets: { syncs: 0, scheduleSync() { this.syncs++; } },
    getActiveTheme: () => theme,
    getIdleVisualChoice: () => null,
    _state: {
      getCurrentState: () => current.name, getCurrentSvg: () => current.file,
      isSettingsPreviewVisual: () => false,
    },
    petWindowRuntime: { isDragLocked: () => true, isPetEffectivelyHidden: () => false },
    _mini: { getMiniMode: () => false, getMiniTransitioning: () => false },
    themeRuntime: { isReloadInProgress: () => false },
    displayedVisualProjection: { getSnapshot: () => projection },
    requestDisplayedVisual: (state, file, options) => requests.push({ state, file, options }),
  };
  vm.runInNewContext(main.slice(from, to), ctx);
  return { ctx, requests, projection, current, send: (...args) => ctx.sendToRenderer("state-change", ...args) };
}

// The fallback guard runs against a real projection, so a superseded request
// and a committed visual behave as they do in the app.
function fallbackHarness() {
  const main = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
  const from = main.indexOf("function inferVisualSource(");
  const to = main.indexOf("function sendToHitWin(", from);
  assert.ok(from >= 0 && to > from);
  const theme = {
    _id: "test",
    states: { idle: ["rest.svg"], notification: ["notify.svg"], working: ["work.svg"] },
    reactions: { drag: { file: "held.svg", fileLeft: "left.svg" } },
  };
  const current = { name: "working", file: "work.svg" };
  const delivered = [];
  const ctx = {
    isWin: true, doNotDisturb: false, pendingPermissions: [], roamHeadingLeft: false, petOnRightSide: false,
    companionPets: { syncs: 0, scheduleSync() { this.syncs++; } },
    getActiveTheme: () => theme,
    getIdleVisualChoice: () => null,
    collectRequiredAssetFiles: () => ["rest.svg", "notify.svg", "work.svg", "held.svg", "left.svg", "click.svg"],
    _state: {
      getCurrentState: () => current.name, getCurrentSvg: () => current.file,
      isSettingsPreviewVisual: () => false, resolveHitBoxForSvg: () => ({ width: 100, height: 100 }),
    },
    petWindowRuntime: { isDragLocked: () => true, isPetEffectivelyHidden: () => false },
    _mini: { getMiniMode: () => false, getMiniEdge: () => "right", getMiniTransitioning: () => false },
    themeRuntime: { isReloadInProgress: () => false },
    getNearestWorkArea: () => ({ x: 0, y: 0, width: 1000, height: 800 }),
    getPetWindowBounds: () => ({ x: 100, y: 100, width: 100, height: 100 }),
    syncPetScreenSide: () => {},
    resolveMirroredFile: (_theme, file) => file,
    isVisualMirrored: () => false,
    sendRawToRenderer: (channel, ...args) => { delivered.push({ channel, args }); return true; },
  };
  vm.runInNewContext(main.slice(from, to), ctx);
  // Start from the drag pose the release left behind.
  ctx.displayedVisualProjection = createDisplayedVisualProjection({ deadlineMs: 1000 });
  ctx.requestDragReaction("left");
  settleLast(delivered, ctx.displayedVisualProjection);
  // The user has let go by the time the renderer's fallback arrives.
  ctx.petWindowRuntime.isDragLocked = () => false;
  return {
    ctx, theme, current, delivered,
    projection: ctx.displayedVisualProjection,
    request: (file) => ctx.requestReleasedPoseFallbackVisual(file),
    settle: () => settleLast(delivered, ctx.displayedVisualProjection),
  };
}

function settleLast(delivered, projection) {
  const last = delivered[delivered.length - 1];
  assert.ok(last && last.args[0] && typeof last.args[0].visualGeneration === "number", "the last delivered payload is a visual request");
  const payload = last.args[0];
  return projection.settle({
    visualGeneration: payload.visualGeneration,
    themeId: payload.themeId,
    displayState: payload.displayState,
    requestedFile: payload.file,
    outcome: "swapped",
    channel: "object",
    verified: true,
    actualFile: payload.file,
  });
}

// The real onRenderProcessGone handler from main.js, run on a fake context.
function loadCrashRecovery(overrides = {}) {
  const main = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
  const match = main.match(/onRenderProcessGone: (\(details, ownedHitWin\) => \{[^]*?\n    \}),/);
  assert.ok(match, "the crash handler must be found in main.js");
  const calls = [];
  const hitWin = {};
  const context = {
    isQuitting: false,
    hitWin,
    isWin: true,
    idlePaused: true,
    mouseOverPet: true,
    safeConsoleError: (...args) => calls.push(["error", ...args]),
    dragWatchdog: { disarm: () => calls.push(["disarm"]) },
    _mini: { getMiniMode: () => false, getMiniTransitioning: () => false },
    sendToRenderer: (channel) => calls.push(["sendToRenderer", channel]),
    petWindowRuntime: {
      isDragLocked: () => true,
      setDragLocked: (value) => calls.push(["setDragLocked", value]),
      clearDragSnapshot: () => calls.push(["clearDragSnapshot"]),
      reloadWindowWebContents: (win, options) => { calls.push(["reload", win, options]); return true; },
    },
    petInteractionIpc: { finishDragGestureOnBehalf: (...args) => { calls.push(["finish", ...args]); return true; } },
    ...overrides,
  };
  vm.runInNewContext("globalThis.__gone = " + match[1] + ";", context);
  return { gone: context.__gone, calls, context, hitWin };
}

test("the crash recovery reloads the hit window even when an earlier cleanup step throws", () => {
  const h = loadCrashRecovery({
    petWindowRuntime: {
      isDragLocked: () => true,
      setDragLocked: () => { throw new Error("lock stuck"); },
      clearDragSnapshot: () => { throw new Error("snapshot stuck"); },
      reloadWindowWebContents: (win) => { h.calls.push(["reload", win]); return true; },
    },
  });
  const { gone } = h;
  // The error itself still reaches main's uncaught-exception handler; the
  // reload must not depend on the cleanup before it.
  assert.throws(() => gone({ reason: "crashed" }, h.hitWin), /lock stuck/);
  assert.equal(h.calls.filter(([name]) => name === "reload").length, 1, "the reload is still attempted");
  assert.equal(h.calls.find(([name]) => name === "reload")[1], h.hitWin);
});

test("crash recovery in mini mode, lock held, only ends the pose", () => {
  for (const mini of [{ getMiniMode: () => true }, { getMiniTransitioning: () => true }]) {
    const h = loadCrashRecovery({ _mini: { getMiniMode: () => false, getMiniTransitioning: () => false, ...mini } });
    h.gone({ reason: "crashed" }, h.hitWin);
    assert.equal(h.calls.filter(([name]) => name === "finish").length, 0, "no finish runs in mini");
    assert.deepStrictEqual(
      h.calls.filter(([name]) => name === "sendToRenderer"),
      [["sendToRenderer", "end-drag-reaction"]],
      "only the pose ends",
    );
    assert.equal(h.calls.filter(([name]) => name === "reload").length, 1);
  }
});

test("crash recovery outside mini mode finishes the gesture on behalf and reloads", () => {
  const h = loadCrashRecovery();
  h.gone({ reason: "crashed" }, h.hitWin);
  assert.deepStrictEqual(h.calls.filter(([name]) => name === "finish"), [["finish"]], "called without a drag id");
  assert.equal(h.calls.filter(([name]) => name === "sendToRenderer").length, 0, "the pose is held while the pet falls");
  assert.equal(h.calls.filter(([name]) => name === "reload").length, 1);
});

test("a steady state cannot supersede a pending or visible Windows drag before release", () => {
  const { ctx, requests, projection, current, send } = heldPoseHarness();
  send(current.name, current.file);
  assert.equal(requests.length, 0);
  projection.committed = projection.requested;
  projection.requested = null;
  for (let tick = 0; tick < 32; tick++) {
    current.name = tick % 2 ? "thinking" : "working";
    current.file = tick % 2 ? "think.svg" : "work.svg";
    send(current.name, current.file);
  }
  assert.equal(requests.length, 0);
  assert.equal(ctx.companionPets.syncs, 33, "companion pets still receive every state change");
  ctx.petWindowRuntime.isDragLocked = () => false;
  send(current.name, current.file);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].file, "think.svg");
});

test("resume-from-reaction delivers the latest state under the next press's drag lock", () => {
  // #1488: the logical state moved on during the drag, and the held
  // end-drag-reaction reached the renderer only after the catching press took
  // a new drag lock. The resume request must pass that lock; nothing else will
  // re-request the state for a press that never moved.
  const { ctx, requests, current, send } = heldPoseHarness();
  current.name = "thinking";
  current.file = "think.svg";
  send(current.name, current.file);
  assert.equal(requests.length, 0, "routine refresh under the drag lock is still dropped");
  send(current.name, current.file, { resumeFromReaction: true });
  assert.equal(requests.length, 1, "the resume request reaches the projection");
  assert.equal(requests[0].state, "thinking");
  assert.equal(requests[0].file, "think.svg");
  send(current.name, current.file);
  assert.equal(requests.length, 1, "the next routine refresh is dropped again");
  assert.equal(ctx.companionPets.syncs, 3, "companion pets still receive every state change");
});

test("resume-from-reaction after a caught fall reaches the projection under the catching press's drag lock", () => {
  // #1488 on a Windows machine: working drag held while the state becomes
  // thinking, released in mid-air (end-drag-reaction held), then caught in
  // place. The press takes the drag lock, the caught fall releases
  // end-drag-reaction, and the renderer's resume-from-reaction must show
  // thinking: nothing else will request it for a press that never moved.
  const h = heldPoseHarness();
  let falling = true;
  let finishGravityFall;
  const listeners = new Map();
  const noop = () => {};
  const deps = {};
  for (const name of [
    "showContextMenu", "moveWindowForDrag", "recoverVisiblePetAfterRendererLoad", "setMouseOverPet",
    "cancelRoam", "beginDragSnapshot", "clearDragSnapshot", "syncHitWin", "isMiniMode",
    "checkMiniModeSnap", "hasPetWindow", "getPetWindowBounds", "getCurrentPixelSize",
    "computeDragEndBounds", "applyPetWindowBounds", "flushRuntimeStateToPrefs", "reassertWinTopmost",
    "scheduleHwndRecovery", "repositionFloatingBubbles", "exitMiniMode", "getFocusableLocalHudSessionIds",
    "focusLog", "showDashboard",
    "focusSession", "revealSessionHud", "setLowPowerIdlePaused", "statPath", "openTerminalAt",
  ]) deps[name] = noop;
  registerPetInteractionIpc({
    ...deps,
    ipcMain: { on: (c, l) => listeners.set(c, l), handle: (c, l) => listeners.set(c, l) },
    setIdlePaused: noop,
    isMiniTransitioning: () => false,
    getCurrentState: () => h.current.name,
    getCurrentSvg: () => h.current.file,
    sendToRenderer: h.ctx.sendToRenderer,
    setDragLocked: noop,
    hasPetWindow: () => true,
    startGravityFall: (handler) => { finishGravityFall = handler; },
    isGravityFalling: () => falling,
  });
  const toRenderer = [];

  h.ctx.sendRawToRenderer = (channel) => toRenderer.push(channel);
  h.send("working", "work.svg");
  assert.equal(h.requests.length, 0, "the routine working refresh under the drag is dropped");
  h.current.name = "thinking";
  h.current.file = "think.svg";
  h.send("thinking", "think.svg");
  assert.equal(h.requests.length, 0, "the routine thinking refresh under the drag is dropped");

  listeners.get("drag-end")(null, true);
  listeners.get("end-drag-reaction")();
  listeners.get("drag-lock")(null, true);
  falling = false;
  finishGravityFall(false, null);
  assert.deepEqual(toRenderer, ["end-drag-reaction"]);
  listeners.get("resume-from-reaction")();

  assert.deepEqual(h.requests, [
    { state: "thinking", file: "think.svg", options: { resumeFromReaction: true } },
  ]);
});

test("main gives the interaction IPC the real drag lock for the late-resume guard", () => {
  const main = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
  const start = main.indexOf("registerPetInteractionIpc({");
  assert.ok(start >= 0, "missing pet interaction IPC registration");
  const options = main.slice(start, main.indexOf("\n  });", start));
  assert.ok(
    options.includes("isDragLocked: () => petWindowRuntime.isDragLocked(),"),
    "the resume handler must see the runtime lock, not a module-local copy",
  );
});

test("main marks the interaction IPC's bounds writes as manual placements", () => {
  // A gesture finished on the user's behalf (watchdog, hit-window crash) ends
  // with this write; without the flag it could not cancel a pending display restore.
  const main = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
  const start = main.indexOf("registerPetInteractionIpc({");
  assert.ok(start >= 0, "missing pet interaction IPC registration");
  const options = main.slice(start, main.indexOf("\n  });", start));
  assert.ok(
    options.includes("applyPetWindowBounds: (bounds) => applyPetWindowBounds(bounds, { manualPlacement: true }),"),
    "the drag-end write must be a manual placement",
  );
});

test("a released-pose fallback is requested only while the released drag pose is still main's latest intent", () => {
  // The renderer sends the fallback when it swaps on its own. A newer intent
  // that reached main first would be superseded by it, so refuse then.
  const h = fallbackHarness();
  const snapshot = () => h.projection.getSnapshot();
  assert.equal(snapshot().requested, null);
  assert.equal(snapshot().committed.file, "left.svg", "the drag pose is what the release left committed");

  assert.equal(h.request("work.svg"), true, "stage one redraws the current state's file");
  let last = h.delivered[h.delivered.length - 1];
  assert.equal(last.channel, "state-change");
  assert.equal(last.args[0].file, "work.svg");
  assert.equal(last.args[0].displayState, "working", "stage one is requested as the current state");
  assert.equal(last.args[0].logicalState, "working");
  assert.deepEqual({ ...snapshot().requested }, { ...snapshot().requested, file: "work.svg", source: "state" });
  h.settle();
  assert.equal(snapshot().committed.file, "work.svg", "the fallback request commits");

  // A newer intent leaves a request in flight or a non-drag visual committed.
  const refused = fallbackHarness();
  refused.ctx.petWindowRuntime.isDragLocked = () => true;
  assert.equal(refused.request("work.svg"), false, "refused while a new press holds the lock");
  assert.equal(refused.delivered.length, 1, "a refused fallback issues nothing");

  const notified = fallbackHarness();
  notified.ctx.sendToRenderer("state-change", "notification", "notify.svg");
  assert.equal(notified.request("work.svg"), false, "refused while a newer request is in flight");
  assert.equal(notified.delivered.length, 2, "only the notification was delivered");

  const clicked = fallbackHarness();
  clicked.ctx.requestClickReaction("click.svg", 500);
  clicked.settle();
  assert.equal(clicked.request("work.svg"), false, "refused once a click reaction is committed");
  assert.equal(clicked.delivered.length, 2);

  const stated = fallbackHarness();
  stated.ctx.sendToRenderer("state-change", "working", "work.svg");
  stated.settle();
  assert.equal(stated.request("work.svg"), false, "refused once a state visual is committed");

  const reset = fallbackHarness();
  reset.projection.reset({ themeId: "test", logicalState: "working" });
  assert.equal(reset.request("work.svg"), false, "refused after the projection was reset");
});

test("a released-pose fallback is refused for other files and while mini mode or a mini transition owns the visual", () => {
  // Everything else would be accepted here: the drag reaction is committed,
  // nothing is in flight and the lock is free.
  const h = fallbackHarness();
  const visualRequests = () => h.delivered.filter((entry) => entry.channel !== "pet-screen-side").length;
  assert.equal(h.request("click.svg"), false, "another theme file is refused");
  assert.equal(h.request("held.svg"), false, "the drag file itself is refused");
  assert.equal(h.request(null), false);
  assert.equal(h.request("rest.svg"), true, "the theme's initial idle is accepted, so the refusals above come from the target check");
  assert.equal(visualRequests(), 2, "only the accepted fallback issued a request");

  for (const mini of [{ getMiniMode: () => true }, { getMiniTransitioning: () => true }]) {
    const m = fallbackHarness();
    Object.assign(m.ctx._mini, mini);
    assert.equal(m.request("rest.svg"), false, "mini mode keeps its own visual");
    assert.equal(m.request("work.svg"), false, "a mini transition is not interrupted");
    assert.equal(m.delivered.length, 1, "a refused fallback issues nothing");
  }
});

test("a released-pose fallback can also redraw the theme's initial idle file", () => {
  // Stage two names the idle file main would choose too: the user's pick, or
  // the theme's default when there is none.
  for (const [choice, accepted, other] of [
    [null, "rest.svg", "picked.svg"],
    ["picked.svg", "picked.svg", "rest.svg"],
  ]) {
    const h = fallbackHarness();
    h.ctx.getIdleVisualChoice = () => choice;
    assert.equal(h.request(accepted), true, "stage two redraws the idle file main would choose");
    const last = h.delivered[h.delivered.length - 1];
    assert.equal(last.channel, "state-change");
    assert.equal(last.args[0].file, accepted);
    assert.equal(last.args[0].displayState, "idle");
    assert.equal(last.args[0].source, "idle-animation");
    const delivered = h.delivered.length;
    assert.equal(h.request(other), false, "the other idle file is refused");
    assert.equal(h.delivered.length, delivered, "a refused fallback issues nothing");
  }
});

test("a held drag still allows decisions, transitions, previews and explicit requests", () => {
  for (const setup of [
    h => { h.ctx.isWin = false; },
    h => { h.ctx.doNotDisturb = true; },
    h => { h.ctx.pendingPermissions.push({}); },
    h => { h.ctx.petWindowRuntime.isPetEffectivelyHidden = () => true; },
    h => { h.ctx._mini.getMiniMode = () => true; },
    h => { h.ctx._mini.getMiniTransitioning = () => true; },
    h => { h.ctx._state.isSettingsPreviewVisual = () => true; },
    h => { h.ctx.themeRuntime.isReloadInProgress = () => true; },
    h => { h.projection.requested.source = "state"; },
    h => { h.projection.requested.file = "click.svg"; },
    h => { h.projection.requested.themeId = "old"; },
    h => { h.projection.requested = null; },
  ]) {
    const h = heldPoseHarness();
    setup(h);
    h.send(h.current.name, h.current.file);
    assert.equal(h.requests.length, 1, String(setup));
  }
  const h = heldPoseHarness();
  for (const state of ["attention", "notification", "error", "sweeping", "mini-idle"]) {
    h.current.name = state;
    h.send(state, h.current.file);
  }
  h.current.name = "working";
  h.send("working", "preview.svg");
  h.send("working", "work.svg", { restartAnimation: true });
  h.send("working", "work.svg", { onLogicalSettlement() {} });
  assert.equal(h.requests.length, 8);
});
