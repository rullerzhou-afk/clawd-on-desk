"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { registerPetInteractionIpc } = require("../src/pet-interaction-ipc");

test("Windows forced release ends the visible drag without an input renderer reply", () => {
  const main = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
  const release = main.slice(main.indexOf("onStrandedDragLockReleased:"), main.indexOf("  screen,", main.indexOf("onStrandedDragLockReleased:")));
  const start = main.slice(main.indexOf("function requestDragReaction("), main.indexOf("function requestClickReaction("));
  const events = [];
  let locked = false;
  const context = {
    isWin: true,
    dragWatchdog: { disarm() {} },
    petWindowRuntime: { isDragLocked: () => locked },
    sendRawToRenderer: channel => events.push(channel),
    sendToHitWin: channel => events.push(channel),
    resolveDragReactionFile: () => "drag.svg",
    displayedVisualProjection: { getSnapshot: () => ({ requested: { source: "reaction", file: "drag.svg" } }) },
  };
  vm.runInNewContext("const config = {" + release + "};" + start
    + "; config.onStrandedDragLockReleased(); requestDragReaction('left');", context);
  assert.deepEqual(events, ["end-drag-reaction", "force-drag-release"]);
  locked = true;
  context.requestDragReaction("right");
  assert.equal(events.at(-1), "start-drag-reaction");
});

test("the stranded release hook passes the drag id to the hit window", () => {
  // The renderer compares this id with its active drag: a release without it
  // could stop a drag that a reloaded document started after the old one.
  const main = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
  const release = main.slice(main.indexOf("onStrandedDragLockReleased:"), main.indexOf("  screen,", main.indexOf("onStrandedDragLockReleased:")));
  const events = [];
  const context = {
    isWin: true,
    dragWatchdog: { disarm() {} },
    sendRawToRenderer: (channel) => events.push([channel]),
    sendToHitWin: (channel, dragId) => events.push([channel, dragId]),
  };
  vm.runInNewContext("const config = {" + release + "}; config.onStrandedDragLockReleased(41);", context);
  assert.deepStrictEqual(events, [["end-drag-reaction"], ["force-drag-release", 41]]);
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
      releaseStrandedDragLock: (dragId) => { applied.push(dragId); return true; },
      syncHitWin: () => { synced += 1; },
    },
  };
  vm.runInNewContext(main.slice(from, to + 3) + "\ndragWatchdog.onStrandedRelease(41);", context);
  assert.deepStrictEqual(applied, [41]);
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
  const theme = { _id: "test", reactions: { drag: { file: "held.svg", fileLeft: "left.svg" } } };
  const current = { name: "working", file: "work.svg" };
  const projection = { requested: { themeId: theme._id, source: "reaction", file: "left.svg" } };
  const requests = [];
  const ctx = {
    isWin: true, doNotDisturb: false, pendingPermissions: [],
    companionPets: { syncs: 0, scheduleSync() { this.syncs++; } },
    getActiveTheme: () => theme,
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
