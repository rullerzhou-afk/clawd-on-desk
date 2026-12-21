"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const {
  isTrustedMainFrameEvent,
  registerPetInteractionIpc,
} = require("../src/pet-interaction-ipc");

class FakeIpcMain {
  constructor() {
    this.listeners = new Map();
  }

  on(channel, listener) {
    this.listeners.set(channel, listener);
  }

  removeListener(channel, listener) {
    if (this.listeners.get(channel) === listener) this.listeners.delete(channel);
  }
  handle(channel, handler) { this.listeners.set(channel, handler); }
  removeHandler(channel) { this.listeners.delete(channel); }

  send(channel, ...args) {
    const listener = this.listeners.get(channel);
    assert.strictEqual(typeof listener, "function", `missing IPC listener ${channel}`);
    return listener({ sender: "sender-web-contents" }, ...args);
  }
}

function createHarness(overrides = {}) {
  const calls = [];
  const state = {
    miniMode: false,
    miniTransitioning: false,
    disableMiniMode: false,
    hasPetWindow: true,
    keepSizeAcrossDisplays: false,
    currentState: "idle",
    currentSvg: "idle.svg",
    petWindowBounds: { x: 10, y: 20, width: 120, height: 80 },
    currentPixelSize: { width: 90, height: 60 },
    effectivePixelSize: { width: 200, height: 200 },
    clampedBounds: { x: 12, y: 24, width: 90, height: 60 },
    focusableIds: [],
    statDirs: new Set(),
    statFiles: new Set(),
    openTerminalResult: { ok: true, terminal: "fake-term" },
    ...overrides.state,
  };
  const ipcMain = new FakeIpcMain();
  const runtime = registerPetInteractionIpc({
    ipcMain,
    showContextMenu: (event) => calls.push(["showContextMenu", event.sender]),
    moveWindowForDrag: () => calls.push(["moveWindowForDrag"]),
    setIdlePaused: (value) => calls.push(["setIdlePaused", value]),
    isMiniTransitioning: () => state.miniTransitioning,
    getCurrentState: () => state.currentState,
    getCurrentSvg: () => state.currentSvg,
    sendToRenderer: (...args) => calls.push(["sendToRenderer", ...args]),
    refreshIdleVisualAfterDrag: overrides.refreshIdleVisualAfterDrag,
    settleVisual: (event, payload) => calls.push(["settleVisual", event.sender, payload]),
    recoverVisiblePetAfterRendererLoad: (event) => calls.push(["recoverVisiblePetAfterRendererLoad", event.sender]),
    // Mirrors main: the runtime lock follows every setDragLocked the module asks for.
    setDragLocked: (value, delta) => { state.dragLocked = value; calls.push(["setDragLocked", value, ...(delta ? [delta] : [])]); },
    isDragLocked: overrides.isDragLocked || (() => state.dragLocked === true),
    onDragWatchdogStart: overrides.onDragWatchdogStart,
    onDragLockAcquired: overrides.onDragLockAcquired,
    setMouseOverPet: (value) => calls.push(["setMouseOverPet", value]),
    cancelRoam: Object.prototype.hasOwnProperty.call(overrides, "cancelRoam")
      ? overrides.cancelRoam
      : (() => calls.push(["cancelRoam"])),
    beginDragSnapshot: () => calls.push(["beginDragSnapshot"]),
    clearDragSnapshot: () => calls.push(["clearDragSnapshot"]),
    syncHitWin: () => calls.push(["syncHitWin"]),
    syncDisplayedVisualGeometry: () => calls.push(["syncDisplayedVisualGeometry"]),
    setAccessoryMirror: overrides.setAccessoryMirror
      || ((value) => calls.push(["setAccessoryMirror", value])),
    syncImeEditingPetDodge: () => calls.push(["syncImeEditingPetDodge"]),
    startGravityFall: overrides.startGravityFall,
    beginGravityDrag: overrides.beginGravityDrag,
    recordGravityDragSample: overrides.recordGravityDragSample,
    endGravityPress: overrides.endGravityPress,
    isGravityFalling: overrides.isGravityFalling,
    setGravityFallEndHandler: overrides.setGravityFallEndHandler,
    isMiniMode: () => state.miniMode,
    checkMiniModeSnap: overrides.checkMiniModeSnap
      ? () => overrides.checkMiniModeSnap({ calls, state })
      : (() => calls.push(["checkMiniModeSnap"])),
    hasPetWindow: () => state.hasPetWindow,
    getPetWindowBounds: () => state.petWindowBounds,
    getKeepSizeAcrossDisplays: () => state.keepSizeAcrossDisplays,
    getCurrentPixelSize: () => state.currentPixelSize,
    getEffectiveCurrentPixelSize: () =>
      state.keepSizeAcrossDisplays ? state.effectivePixelSize : state.currentPixelSize,
    computeDragEndBounds: (bounds, size) => {
      calls.push(["computeDragEndBounds", bounds, size]);
      return state.clampedBounds;
    },
    applyPetWindowBounds: overrides.applyPetWindowBounds
      || ((bounds) => calls.push(["applyPetWindowBounds", bounds])),
    flushRuntimeStateToPrefs: () => calls.push(["flushRuntimeStateToPrefs"]),
    reassertWinTopmost: () => calls.push(["reassertWinTopmost"]),
    scheduleHwndRecovery: () => calls.push(["scheduleHwndRecovery"]),
    repositionFloatingBubbles: () => calls.push(["repositionFloatingBubbles"]),
    exitMiniMode: () => calls.push(["exitMiniMode"]),
    getDisableMiniMode: () => state.disableMiniMode,
    getFocusableLocalHudSessionIds: () => state.focusableIds,
    focusLog: (message) => calls.push(["focusLog", message]),
    showDashboard: () => calls.push(["showDashboard"]),
    focusSession: (sessionId, options) => calls.push(["focusSession", sessionId, options]),
    setLowPowerIdlePaused: (value) => calls.push(["setLowPowerIdlePaused", value]),
    refreshLowPowerVisual: () => calls.push(["refreshLowPowerVisual"]),
    requestReleasedPoseFallback: overrides.requestReleasedPoseFallback,
    requestDragReaction: overrides.requestDragReaction,
    isReactionVisualActive: () => state.reactionVisualActive === true,
    revealSessionHud: () => calls.push(["revealSessionHud"]),
    statPath: async (p) => {
      calls.push(["statPath", p]);
      if (state.statDirs.has(p)) return { isDirectory: () => true };
      if (state.statFiles.has(p)) return { isDirectory: () => false };
      throw new Error(`ENOENT: ${p}`);
    },
    openTerminalAt: async (dir) => {
      calls.push(["openTerminalAt", dir]);
      return state.openTerminalResult;
    },
    dropLog: (message) => calls.push(["dropLog", message]),
    // Default to the enabled platforms so the suite behaves the same on a
    // macOS dev machine; the macOS-disabled path has its own explicit test.
    isMacPlatform: overrides.isMacPlatform != null ? overrides.isMacPlatform : false,
  });
  return { ipcMain, runtime, calls, state };
}

function makeDropSender() {
  return { sent: [], send(channel) { this.sent.push(channel); } };
}

function sendDrop(ipcMain, paths, sender) {
  const listener = ipcMain.listeners.get("pet-drop-paths");
  assert.strictEqual(typeof listener, "function", "missing IPC listener pet-drop-paths");
  return listener({ sender }, paths);
}

test("accessory-mirror hands main the facing the renderer reported", () => {
  const seen = [];
  const { ipcMain } = createHarness({ setAccessoryMirror: (value) => seen.push(value) });
  const listener = ipcMain.listeners.get("accessory-mirror");
  assert.strictEqual(typeof listener, "function", "missing IPC listener accessory-mirror");

  // Registering the channel is not the contract — forwarding the payload is.
  listener({}, true);
  listener({}, false);
  listener({}, 1);
  assert.deepStrictEqual(seen, [true, false, true]);
});

test("pet interaction IPC registers owned channels and disposes them", () => {
  const { ipcMain, runtime } = createHarness();

  assert.deepStrictEqual([...ipcMain.listeners.keys()].sort(), [
    "accessory-mirror",
    "drag-end",
    "drag-lock",
    "drag-move",
    "end-drag-reaction",
    "exit-mini-mode",
    "focus-terminal",
    "low-power-idle-paused",
    "low-power-visual-refresh",
    "pause-cursor-polling",
    "pet-drop-paths",
    "pet-interaction:reveal-session-hud",
    "pet-visual-ready",
    "pet-visual-settled",
    "play-click-reaction",
    "released-pose-fallback",
    "resume-from-reaction",
    "show-context-menu",
    "start-drag-reaction",
  ]);

  runtime.dispose();

  assert.strictEqual(ipcMain.listeners.size, 0);
});

test("pet interaction IPC delegates the first rendered visual recovery signal", () => {
  const { ipcMain, calls } = createHarness();

  ipcMain.send("pet-visual-ready");

  assert.deepStrictEqual(calls.filter((c) => c[0] === "recoverVisiblePetAfterRendererLoad"), [
    ["recoverVisiblePetAfterRendererLoad", "sender-web-contents"],
  ]);
});

test("pet interaction IPC delegates renderer settlement with the sender intact", () => {
  const { ipcMain, calls } = createHarness();
  const payload = { visualGeneration: 7, outcome: "swapped" };

  ipcMain.send("pet-visual-settled", payload);

  assert.deepStrictEqual(calls.filter((c) => c[0] === "settleVisual"), [
    ["settleVisual", "sender-web-contents", payload],
  ]);
});

test("visual settlements trust only the render webContents main frame", () => {
  const mainFrame = { url: "file:///index.html" };
  const webContents = { mainFrame };
  assert.strictEqual(
    isTrustedMainFrameEvent({ sender: webContents, senderFrame: mainFrame }, webContents),
    true
  );
  assert.strictEqual(
    isTrustedMainFrameEvent({ sender: webContents, senderFrame: { ...mainFrame } }, webContents),
    false
  );
  assert.strictEqual(
    isTrustedMainFrameEvent({ sender: {}, senderFrame: mainFrame }, webContents),
    false
  );
  assert.strictEqual(isTrustedMainFrameEvent({ sender: webContents }, webContents), false);
  const destroyedFrameEvent = { sender: webContents };
  Object.defineProperty(destroyedFrameEvent, "senderFrame", {
    get() { throw new Error("frame destroyed"); },
  });
  assert.strictEqual(isTrustedMainFrameEvent(destroyedFrameEvent, webContents), false);
});

test("pet interaction IPC delegates pet-interaction:reveal-session-hud to revealSessionHud", () => {
  const { ipcMain, calls } = createHarness();
  ipcMain.send("pet-interaction:reveal-session-hud");
  assert.deepStrictEqual(calls.filter((c) => c[0] === "revealSessionHud"), [
    ["revealSessionHud"],
  ]);
});

test("low-power-visual-refresh re-sends the current deep-sleep state (#1449)", () => {
  const { ipcMain, calls } = createHarness({
    state: { currentState: "sleeping", currentSvg: "cloudling-sleeping.svg" },
  });
  ipcMain.send("low-power-visual-refresh", { state: "sleeping", file: "cloudling-sleeping.svg" });
  assert.deepStrictEqual(calls, [["refreshLowPowerVisual"]]);
});

test("low-power-visual-refresh drops late or malformed requests and spares reactions (#1449)", () => {
  const { ipcMain, calls, state } = createHarness({
    state: { currentState: "sleeping", currentSvg: "cloudling-sleeping.svg" },
  });
  // The pet woke up (or the theme changed) before main saw the request.
  ipcMain.send("low-power-visual-refresh", { state: "collapsing", file: "cloudling-sleeping.svg" });
  ipcMain.send("low-power-visual-refresh", { state: "sleeping", file: "other-sleeping.svg" });
  ipcMain.send("low-power-visual-refresh", null);
  ipcMain.send("low-power-visual-refresh", { state: 1, file: "cloudling-sleeping.svg" });
  // Re-rendering would cancel a click/drag reaction in progress.
  state.reactionVisualActive = true;
  ipcMain.send("low-power-visual-refresh", { state: "sleeping", file: "cloudling-sleeping.svg" });
  state.reactionVisualActive = false;
  state.miniTransitioning = true;
  ipcMain.send("low-power-visual-refresh", { state: "sleeping", file: "cloudling-sleeping.svg" });
  assert.deepStrictEqual(calls, []);
});

test("pet interaction IPC delegates menu, drag move, reaction pause, and renderer relays", () => {
  const { ipcMain, calls, state } = createHarness();

  ipcMain.send("show-context-menu");
  ipcMain.send("drag-move");
  ipcMain.send("pause-cursor-polling");
  ipcMain.send("resume-from-reaction");
  ipcMain.send("low-power-idle-paused", true);
  ipcMain.send("low-power-idle-paused", false);
  state.miniTransitioning = true;
  ipcMain.send("resume-from-reaction");
  ipcMain.send("start-drag-reaction");
  ipcMain.send("end-drag-reaction");
  ipcMain.send("play-click-reaction", "click.svg", 900);

  assert.deepStrictEqual(calls, [
    ["showContextMenu", "sender-web-contents"],
    ["moveWindowForDrag"],
    ["setIdlePaused", true],
    ["setIdlePaused", false],
    ["sendToRenderer", "state-change", "idle", "idle.svg", { resumeFromReaction: true }],
    ["setLowPowerIdlePaused", true],
    ["setLowPowerIdlePaused", false],
    ["setIdlePaused", false],
    ["sendToRenderer", "start-drag-reaction", null],
    ["sendToRenderer", "end-drag-reaction"],
    ["sendToRenderer", "play-click-reaction", "click.svg", 900],
  ]);
});

test("resume-from-reaction flags its state-change so main cannot drop it as a held-drag refresh", () => {
  let falling = true;
  let finishGravityFall;
  const harness = createHarness({
    isGravityFalling: () => falling,
    setGravityFallEndHandler: (handler) => { finishGravityFall = handler; },
  });
  const { ipcMain, calls, state } = harness;
  const stateChanges = () => calls.filter(([, channel]) => channel === "state-change");
  const dragLocked = () => calls.filter(([name]) => name === "setDragLocked").at(-1)[1];

  // Drag released in mid-air: end-drag-reaction is held for the fall.
  ipcMain.send("drag-end", true);
  ipcMain.send("end-drag-reaction");
  assert.deepStrictEqual(stateChanges(), []);

  // The falling pet is caught in place: the press takes the lock, the caught
  // fall releases the held end-drag-reaction, the renderer asks to resume.
  ipcMain.send("drag-lock", true);
  assert.strictEqual(dragLocked(), true);
  falling = false;
  finishGravityFall(false, null);
  state.currentState = "thinking";
  state.currentSvg = "think.svg";
  ipcMain.send("resume-from-reaction");

  assert.deepStrictEqual(stateChanges(), [
    ["sendToRenderer", "state-change", "thinking", "think.svg", { resumeFromReaction: true }],
  ]);
  assert.strictEqual(dragLocked(), true, "the resume arrives while the catching press still holds the lock");
});

test("resume-from-reaction from an earlier gesture is dropped once the holding press has started dragging", () => {
  // Catch, then drag at once: the new drag's start-drag-reaction reaches main
  // before the renderer's late resume. Its state-change would cancel the new
  // drag pose; this drag's own end sends a fresh resume.
  let falling = true;
  let finishGravityFall;
  const { ipcMain, calls } = createHarness({
    isGravityFalling: () => falling,
    setGravityFallEndHandler: (handler) => { finishGravityFall = handler; },
  });
  const stateChanges = () => calls.filter(([, channel]) => channel === "state-change");

  ipcMain.send("drag-end", true);
  ipcMain.send("end-drag-reaction");
  ipcMain.send("drag-lock", true);
  falling = false;
  finishGravityFall(false, null);
  ipcMain.send("start-drag-reaction", "left");
  ipcMain.send("resume-from-reaction", { fromDrag: true });

  assert.deepStrictEqual(stateChanges(), []);
  assert.ok(calls.some(([name, value]) => name === "setIdlePaused" && value === false), "cursor polling still resumes");

  ipcMain.send("drag-lock", false, undefined, 7);
  ipcMain.send("resume-from-reaction", { fromDrag: true });
  assert.deepStrictEqual(stateChanges(), [
    ["sendToRenderer", "state-change", "idle", "idle.svg", { resumeFromReaction: true }],
  ]);
});

test("a click reaction's resume is delivered even when a drag press holds the lock", () => {
  // Only a drag's late resume can replace a new drag pose, so only that one is
  // dropped. endReaction() sends its resume without the drag mark.
  const { ipcMain, calls } = createHarness();
  const stateChanges = () => calls.filter(([, channel]) => channel === "state-change");

  ipcMain.send("drag-lock", true, "mouse", 1);
  ipcMain.send("start-drag-reaction", "left");
  ipcMain.send("resume-from-reaction");
  ipcMain.send("resume-from-reaction", { fromDrag: "yes" });

  assert.deepStrictEqual(stateChanges(), [
    ["sendToRenderer", "state-change", "idle", "idle.svg", { resumeFromReaction: true }],
    ["sendToRenderer", "state-change", "idle", "idle.svg", { resumeFromReaction: true }],
  ]);
});

test("a start that issued no drag pose does not make the press a drag for the resume guard", () => {
  // A theme without a drag asset for the direction: main answers nothing, the
  // renderer never enters a drag pose, and the resume that follows (from the
  // click reaction still playing) must still deliver the state.
  const issued = [];
  const { ipcMain, calls } = createHarness({ requestDragReaction: (direction) => issued.push(direction) && null });
  const stateChanges = () => calls.filter(([, channel]) => channel === "state-change");

  ipcMain.send("drag-lock", true, "mouse", 1);
  ipcMain.send("start-drag-reaction", "left");
  ipcMain.send("resume-from-reaction", { fromDrag: true });

  assert.deepStrictEqual(issued, ["left"]);
  assert.deepStrictEqual(stateChanges(), [
    ["sendToRenderer", "state-change", "idle", "idle.svg", { resumeFromReaction: true }],
  ]);
});

test("resume-from-reaction still reaches a normal release and a later press that has not started dragging", () => {
  const { ipcMain, calls } = createHarness();
  const stateChanges = () => calls.filter(([, channel]) => channel === "state-change");
  const expected = ["sendToRenderer", "state-change", "idle", "idle.svg", { resumeFromReaction: true }];

  ipcMain.send("drag-lock", true, "mouse", 1);
  ipcMain.send("start-drag-reaction", "left");
  ipcMain.send("drag-lock", false, "mouse", 1);
  ipcMain.send("resume-from-reaction");
  ipcMain.send("drag-lock", true, "mouse", 2);
  ipcMain.send("resume-from-reaction");

  assert.deepStrictEqual(stateChanges(), [expected, expected]);
});

test("released-pose-fallback hands main only a file name", () => {
  const seen = [];
  const { ipcMain } = createHarness({ requestReleasedPoseFallback: (file) => seen.push(file) });

  ipcMain.send("released-pose-fallback", { file: "rest.svg", extra: 1 });
  ipcMain.send("released-pose-fallback", { file: 7 });
  ipcMain.send("released-pose-fallback", null);

  assert.deepStrictEqual(seen, ["rest.svg"]);
});

test("pet interaction IPC relays only supported drag directions", () => {
  const { ipcMain, calls } = createHarness();

  ipcMain.send("start-drag-reaction", "left");
  ipcMain.send("start-drag-reaction", "right");
  ipcMain.send("start-drag-reaction", "up");

  assert.deepStrictEqual(calls, [
    ["sendToRenderer", "start-drag-reaction", "left"],
    ["sendToRenderer", "start-drag-reaction", "right"],
    ["sendToRenderer", "start-drag-reaction", null],
  ]);
});

test("a quick drop reaches the lock owner before the snapshot is cleared, without another throw sample", () => {
  const h = createHarness({ recordGravityDragSample: () => assert.fail("unexpected sample") });
  h.ipcMain.send("drag-lock", true);
  h.calls.length = 0;
  h.ipcMain.send("drag-lock", false, undefined, undefined, { x: -60, y: 14 });
  assert.deepStrictEqual(h.calls.slice(0, 3), [
    ["setDragLocked", false, { x: -60, y: 14 }],
    ["clearDragSnapshot"],
    ["syncHitWin"],
  ]);
});

test("PR #1469 drag-lock forwards its fourth argument untouched as setDragLocked's release delta", () => {
  const { ipcMain, calls } = createHarness();
  const delta = { x: 70, y: -15 };
  ipcMain.send("drag-lock", false, "mouse", 7, delta);
  const unlock = calls.find((c) => c[0] === "setDragLocked" && c[1] === false);
  assert.strictEqual(unlock[2], delta);
});

test("the preload bridge carries the release delta into the drag-lock IPC (#1469)", () => {
  const sent = [];
  const exposed = {};
  const preload = fs.readFileSync(path.join(__dirname, "../src/preload-hit.js"), "utf8");
  vm.runInNewContext(preload, {
    // preload-hit.js only talks to Electron's preload API.
    require: (id) => (id === "electron" ? {
      contextBridge: { exposeInMainWorld: (name, value) => { exposed[name] = value; } },
      ipcRenderer: { send: (channel, ...args) => sent.push([channel, ...args]), sendSync: () => null },
      webUtils: {},
    } : require(id)),
    process: { argv: [], platform: "win32" },
  });
  const { ipcMain, calls } = createHarness();
  exposed.hitAPI.dragLock(false, "mouse", 7, { x: 70, y: -15 });
  assert.deepStrictEqual(sent.map(([channel]) => channel), ["drag-lock"]);
  ipcMain.send(...sent[0]);
  const unlock = calls.find((c) => c[0] === "setDragLocked" && c[1] === false);
  assert.deepStrictEqual({ ...unlock[2] }, { x: 70, y: -15 });
});

test("the preload bridge forwards the drag id on both sides of the forced release", () => {
  const sent = [];
  const listeners = new Map();
  const exposed = {};
  const preload = fs.readFileSync(path.join(__dirname, "../src/preload-hit.js"), "utf8");
  vm.runInNewContext(preload, {
    require: (id) => (id === "electron" ? {
      contextBridge: { exposeInMainWorld: (name, value) => { exposed[name] = value; } },
      ipcRenderer: {
        send: (channel, ...args) => sent.push([channel, ...args]),
        on: (channel, listener) => listeners.set(channel, listener),
        sendSync: () => null,
      },
      webUtils: {},
    } : require(id)),
    process: { argv: [], platform: "win32" },
  });
  exposed.hitAPI.dragLock(true, "mouse", 41);
  assert.deepStrictEqual(sent, [["drag-lock", true, "mouse", 41, undefined]]);
  const received = [];
  exposed.hitAPI.onForceDragRelease((dragId) => received.push(dragId));
  listeners.get("force-drag-release")({}, 41);
  assert.deepStrictEqual(received, [41]);
});

test("a drag id that is not a number reaches the watchdog as no id", () => {
  const started = [];
  const { ipcMain } = createHarness({ onDragWatchdogStart: (drag) => started.push(drag) });
  for (const dragId of [7, undefined, "7", NaN, Infinity]) {
    ipcMain.send("drag-lock", true, "mouse", dragId);
  }
  assert.deepStrictEqual(started, [
    { dragId: 7, pointerType: "mouse" },
    { dragId: null, pointerType: "mouse" },
    { dragId: null, pointerType: "mouse" },
    { dragId: null, pointerType: "mouse" },
    { dragId: null, pointerType: "mouse" },
  ]);
});

test("only a drag-lock acquisition asks main for a prompt tick", () => {
  const acquired = [];
  const { ipcMain } = createHarness({ onDragLockAcquired: () => acquired.push("acquired") });
  ipcMain.send("drag-lock", true);
  ipcMain.send("drag-lock", false);
  ipcMain.send("drag-end", true);
  assert.deepStrictEqual(acquired, ["acquired"]);
});

test("pet interaction IPC preserves drag lock lifecycle", () => {
  const { ipcMain, calls } = createHarness();

  ipcMain.send("drag-lock", true);
  ipcMain.send("drag-lock", false);

  assert.deepStrictEqual(calls, [
    ["setDragLocked", true],
    ["setMouseOverPet", true],
    ["cancelRoam"],
    ["beginDragSnapshot"],
    ["setDragLocked", false],
    ["clearDragSnapshot"],
    ["syncHitWin"],
    ["syncDisplayedVisualGeometry"],
    // #640: the dodge defers its hit-window click-through write while a drag
    // is in flight — releasing the lock must re-run the sync.
    ["syncImeEditingPetDodge"],
  ]);
});

test("gravity: the press catches a falling pet and its release lets a clicked pet fall again", () => {
  const harness = createHarness({
    beginGravityDrag: () => harness.calls.push(["beginGravityDrag"]),
    endGravityPress: () => harness.calls.push(["endGravityPress"]),
  });
  const { ipcMain, calls } = harness;

  // A click: drag-lock(true) then drag-lock(false), with no drag-end.
  ipcMain.send("drag-lock", true);
  ipcMain.send("drag-lock", false);

  const names = calls.map((c) => c[0]);
  assert.deepStrictEqual(names.filter((n) => n.includes("Gravity")), ["beginGravityDrag", "endGravityPress"]);
  // The release runs after the lock is down, so the new fall is not caught at once.
  const unlock = calls.findIndex((c) => c[0] === "setDragLocked" && c[1] === false);
  assert.ok(unlock >= 0 && names.indexOf("endGravityPress") > unlock);
});

test("gravity: every drag move records a throw sample after moving the window", () => {
  const harness = createHarness({
    recordGravityDragSample: () => harness.calls.push(["recordGravityDragSample"]),
  });
  const { ipcMain, calls } = harness;

  ipcMain.send("drag-move");
  ipcMain.send("drag-move");

  assert.deepStrictEqual(calls.map((c) => c[0]), [
    "moveWindowForDrag",
    "recordGravityDragSample",
    "moveWindowForDrag",
    "recordGravityDragSample",
  ]);
});

for (const landed of [true, false]) {
  test(`gravity: forwards the held end-drag-reaction once when the fall ${landed ? "lands" : "is interrupted"}`, () => {
    let falling = true;
    let finishGravityFall;
    const { ipcMain, calls } = createHarness({
      isGravityFalling: () => falling,
      setGravityFallEndHandler: (handler) => { finishGravityFall = handler; },
    });
    const forwarded = () => calls.filter(([name]) => name === "sendToRenderer");
    const endReaction = ["sendToRenderer", "end-drag-reaction"];

    ipcMain.send("end-drag-reaction");
    ipcMain.send("end-drag-reaction");
    assert.deepStrictEqual(forwarded(), []);

    falling = false;
    finishGravityFall(landed, landed ? { intensity: 0 } : null);
    assert.deepStrictEqual(forwarded(), [endReaction]);
    finishGravityFall(false, null);
    assert.deepStrictEqual(forwarded(), [endReaction]);

    ipcMain.send("end-drag-reaction");
    assert.deepStrictEqual(forwarded(), [endReaction, endReaction]);
  });
}

test("gravity: the first press after a squashed landing ends the squash in the renderer", () => {
  let finishGravityFall;
  const { ipcMain, calls } = createHarness({
    setGravityFallEndHandler: (handler) => { finishGravityFall = handler; },
  });
  const sent = () => calls.filter(([name]) => name === "sendToRenderer").map(([, channel]) => channel);
  const press = () => {
    ipcMain.send("drag-lock", true);
    ipcMain.send("drag-lock", false);
  };

  press();
  assert.deepStrictEqual(sent(), [], "no landing: nothing to end");

  finishGravityFall(true, { intensity: 0 });
  finishGravityFall(false, null);
  press();
  assert.deepStrictEqual(sent(), [], "too soft to squash, or caught mid-air: nothing to end");

  finishGravityFall(true, { intensity: 0.6 });
  press();
  press();
  assert.deepStrictEqual(sent(), ["gravity-landed", "gravity-squash-end"], "once, on the next press");
});

test("gravity: drag-end starts one fall with the registered end handler after refreshing the idle visual", () => {
  let finishGravityFall;
  const harness = createHarness({
    refreshIdleVisualAfterDrag: () => harness.calls.push(["refreshIdleVisualAfterDrag"]),
    startGravityFall: (handler) => harness.calls.push(["startGravityFall", handler]),
    setGravityFallEndHandler: (handler) => { finishGravityFall = handler; },
  });
  const { ipcMain, calls, state } = harness;
  const startedFalls = () => calls.filter(([name]) => name === "startGravityFall");

  ipcMain.send("drag-end");

  assert.strictEqual(typeof finishGravityFall, "function");
  assert.deepStrictEqual(startedFalls(), [["startGravityFall", finishGravityFall]]);
  const refresh = calls.findIndex(([name]) => name === "refreshIdleVisualAfterDrag");
  const start = calls.findIndex(([name]) => name === "startGravityFall");
  assert.ok(refresh >= 0 && refresh < start);

  state.miniMode = true;
  ipcMain.send("drag-end");
  assert.deepStrictEqual(startedFalls(), [["startGravityFall", finishGravityFall]]);
});

test("gravity: only a drag-end marked intentional lets the fall measure a throw", () => {
  const intents = [];
  const { ipcMain } = createHarness({
    startGravityFall: (_handler, intentional) => intents.push(intentional),
  });

  ipcMain.send("drag-end", true);
  ipcMain.send("drag-end", false);
  ipcMain.send("drag-end");
  ipcMain.send("drag-end", "true");

  assert.deepStrictEqual(intents, [true, false, false, false]);
});

test("pet interaction IPC requires the roam cancel dependency", () => {
  assert.throws(
    () => createHarness({ cancelRoam: null }),
    /registerPetInteractionIpc requires cancelRoam/,
  );
});

test("pet interaction IPC finalizes drag end and always clears drag state", () => {
  const { ipcMain, calls, state } = createHarness();

  ipcMain.send("drag-end");
  state.keepSizeAcrossDisplays = true;
  ipcMain.send("drag-end");

  assert.deepStrictEqual(calls, [
    ["checkMiniModeSnap"],
    ["computeDragEndBounds", state.petWindowBounds, state.currentPixelSize],
    ["applyPetWindowBounds", state.clampedBounds],
    ["flushRuntimeStateToPrefs"],
    ["reassertWinTopmost"],
    ["scheduleHwndRecovery"],
    ["syncHitWin"],
    ["syncDisplayedVisualGeometry"],
    ["repositionFloatingBubbles"],
    ["setDragLocked", false],
    ["clearDragSnapshot"],
    ["syncImeEditingPetDodge"],
    ["checkMiniModeSnap"],
    ["computeDragEndBounds", state.petWindowBounds, state.effectivePixelSize],
    ["applyPetWindowBounds", state.clampedBounds],
    ["flushRuntimeStateToPrefs"],
    ["reassertWinTopmost"],
    ["scheduleHwndRecovery"],
    ["syncHitWin"],
    ["syncDisplayedVisualGeometry"],
    ["repositionFloatingBubbles"],
    ["setDragLocked", false],
    ["clearDragSnapshot"],
    ["syncImeEditingPetDodge"],
  ]);
});

test("pet interaction IPC skips drag-end clamp when mini snap starts", () => {
  const { ipcMain, calls } = createHarness({
    checkMiniModeSnap: ({ calls, state }) => {
      calls.push(["checkMiniModeSnap"]);
      state.miniMode = true;
    },
  });

  ipcMain.send("drag-end");

  assert.deepStrictEqual(calls, [
    ["checkMiniModeSnap"],
    ["setDragLocked", false],
    ["clearDragSnapshot"],
    ["syncImeEditingPetDodge"],
  ]);
});

test("drag end refreshes the idle visual only after the final bounds are applied", () => {
  let calls;
  const harness = createHarness({
    refreshIdleVisualAfterDrag: () => calls.push(["refreshIdleVisualAfterDrag"]),
  });
  calls = harness.calls;
  harness.ipcMain.send("drag-lock", false);
  assert.ok(!calls.some(([name]) => name === "refreshIdleVisualAfterDrag"));
  harness.ipcMain.send("drag-end");
  const refreshIndex = calls.findIndex(([name]) => name === "refreshIdleVisualAfterDrag");
  assert.ok(refreshIndex > calls.findIndex(([name]) => name === "applyPetWindowBounds"));
  assert.strictEqual(calls.filter(([name]) => name === "refreshIdleVisualAfterDrag").length, 1);
});

test("drag end does not refresh an idle visual during mini entry or without a window", () => {
  for (const state of [{ miniMode: true }, { miniTransitioning: true }, { hasPetWindow: false }]) {
    let refreshed = false;
    const harness = createHarness({ state, refreshIdleVisualAfterDrag: () => { refreshed = true; } });
    harness.ipcMain.send("drag-end");
    assert.strictEqual(refreshed, false);
  }
  let refreshed = false;
  const harness = createHarness({
    checkMiniModeSnap: ({ state }) => { state.miniMode = true; },
    refreshIdleVisualAfterDrag: () => { refreshed = true; },
  });
  harness.ipcMain.send("drag-end");
  assert.strictEqual(refreshed, false);
});

test("pet interaction IPC does not persist when drag-end has no clamped bounds", () => {
  const { ipcMain, calls } = createHarness({
    state: { clampedBounds: null },
  });

  ipcMain.send("drag-end");

  assert.deepStrictEqual(calls, [
    ["checkMiniModeSnap"],
    ["computeDragEndBounds", { x: 10, y: 20, width: 120, height: 80 }, { width: 90, height: 60 }],
    ["reassertWinTopmost"],
    ["scheduleHwndRecovery"],
    ["syncHitWin"],
    ["syncDisplayedVisualGeometry"],
    ["repositionFloatingBubbles"],
    ["setDragLocked", false],
    ["clearDragSnapshot"],
    ["syncImeEditingPetDodge"],
  ]);
});

test("pet interaction IPC disables mini snap without skipping drag-end cleanup", () => {
  const { ipcMain, calls, state } = createHarness({
    state: { disableMiniMode: true },
  });

  ipcMain.send("drag-end");

  assert.deepStrictEqual(calls, [
    ["computeDragEndBounds", state.petWindowBounds, state.currentPixelSize],
    ["applyPetWindowBounds", state.clampedBounds],
    ["flushRuntimeStateToPrefs"],
    ["reassertWinTopmost"],
    ["scheduleHwndRecovery"],
    ["syncHitWin"],
    ["syncDisplayedVisualGeometry"],
    ["repositionFloatingBubbles"],
    ["setDragLocked", false],
    ["clearDragSnapshot"],
    ["syncImeEditingPetDodge"],
  ]);
});

test("pet interaction IPC still clears drag state when drag end has no live pet window", () => {
  const { ipcMain, calls } = createHarness({
    state: { hasPetWindow: false },
  });

  ipcMain.send("drag-end");

  assert.deepStrictEqual(calls, [
    ["checkMiniModeSnap"],
    ["setDragLocked", false],
    ["clearDragSnapshot"],
    ["syncImeEditingPetDodge"],
  ]);
});

test("pet interaction IPC gates exit-mini-mode on current mini state", () => {
  const { ipcMain, calls, state } = createHarness();

  ipcMain.send("exit-mini-mode");
  state.miniMode = true;
  ipcMain.send("exit-mini-mode");

  assert.deepStrictEqual(calls, [
    ["exitMiniMode"],
  ]);
});

test("pet interaction IPC preserves pet-body focus behavior", () => {
  const { ipcMain, calls, state } = createHarness();

  ipcMain.send("focus-terminal");
  state.focusableIds = ["single"];
  ipcMain.send("focus-terminal");
  state.focusableIds = ["one", "two"];
  ipcMain.send("focus-terminal");

  assert.deepStrictEqual(calls, [
    ["focusLog", "focus request source=pet-body sid=- focusableCount=0"],
    ["focusLog", "focus result branch=none reason=no-focusable-session source=pet-body"],
    ["focusLog", "focus request source=pet-body sid=- focusableCount=1"],
    ["focusSession", "single", { requestSource: "pet-body" }],
    ["focusLog", "focus request source=pet-body sid=- focusableCount=2"],
    ["focusLog", "focus result branch=none reason=multi-session-open-dashboard count=2"],
    ["showDashboard"],
  ]);
});

test("pet drop opens a terminal at a dropped directory and pings the hit window (#459)", async () => {
  const { ipcMain, calls, state } = createHarness();
  state.statDirs.add("/proj/dir");
  const sender = makeDropSender();

  await sendDrop(ipcMain, ["/proj/dir"], sender);

  assert.deepStrictEqual(
    calls.filter((c) => c[0] === "openTerminalAt"),
    [["openTerminalAt", "/proj/dir"]],
  );
  assert.deepStrictEqual(sender.sent, ["pet-drop-accepted"]);
});

test("pet drop resolves a dropped file to its parent directory", async () => {
  const { ipcMain, calls, state } = createHarness();
  state.statFiles.add("/proj/dir/file.txt");
  const sender = makeDropSender();

  await sendDrop(ipcMain, ["/proj/dir/file.txt"], sender);

  assert.deepStrictEqual(
    calls.filter((c) => c[0] === "openTerminalAt"),
    [["openTerminalAt", "/proj/dir"]],
  );
  assert.deepStrictEqual(sender.sent, ["pet-drop-accepted"]);
});

test("pet drop takes the first usable path only", async () => {
  const { ipcMain, calls, state } = createHarness();
  state.statDirs.add("/first");
  state.statDirs.add("/second");
  const sender = makeDropSender();

  await sendDrop(ipcMain, [null, "", "/first", "/second"], sender);

  assert.deepStrictEqual(
    calls.filter((c) => c[0] === "openTerminalAt"),
    [["openTerminalAt", "/first"]],
  );
});

test("pet drop is disabled on macOS: no stat, no terminal, no accept ping", async () => {
  const { ipcMain, calls, state } = createHarness({ isMacPlatform: true });
  state.statDirs.add("/proj/dir");
  const sender = makeDropSender();

  await sendDrop(ipcMain, ["/proj/dir"], sender);

  assert.deepStrictEqual(calls.filter((c) => c[0] === "statPath"), []);
  assert.deepStrictEqual(calls.filter((c) => c[0] === "openTerminalAt"), []);
  assert.deepStrictEqual(sender.sent, []);
  const logs = calls.filter((c) => c[0] === "dropLog").map((c) => c[1]);
  assert.ok(logs.some((m) => m.includes("disabled on macOS")), logs.join("; "));
});

test("pet drop is ignored in mini mode and during mini transitions", async () => {
  for (const stateOverride of [{ miniMode: true }, { miniTransitioning: true }]) {
    const { ipcMain, calls, state } = createHarness({ state: stateOverride });
    state.statDirs.add("/proj");
    const sender = makeDropSender();

    await sendDrop(ipcMain, ["/proj"], sender);

    assert.deepStrictEqual(calls.filter((c) => c[0] === "statPath"), []);
    assert.deepStrictEqual(calls.filter((c) => c[0] === "openTerminalAt"), []);
    assert.deepStrictEqual(sender.sent, []);
  }
});

test("pet drop ignores invalid payloads and failed stats without launching", async () => {
  const { ipcMain, calls } = createHarness();
  const sender = makeDropSender();

  await sendDrop(ipcMain, "not-an-array", sender);
  await sendDrop(ipcMain, [], sender);
  await sendDrop(ipcMain, [123, "", null], sender);
  await sendDrop(ipcMain, ["/missing"], sender);

  assert.deepStrictEqual(calls.filter((c) => c[0] === "openTerminalAt"), []);
  assert.deepStrictEqual(sender.sent, []);
  const logs = calls.filter((c) => c[0] === "dropLog").map((c) => c[1]);
  assert.ok(logs.some((m) => m.includes("stat failed") && m.includes("/missing")), logs.join("; "));
});

test("pet drop does not ping the hit window when the terminal launch fails", async () => {
  const { ipcMain, calls, state } = createHarness({
    state: { openTerminalResult: { ok: false, message: "no terminal" } },
  });
  state.statDirs.add("/proj");
  const sender = makeDropSender();

  await sendDrop(ipcMain, ["/proj"], sender);

  assert.deepStrictEqual(
    calls.filter((c) => c[0] === "openTerminalAt"),
    [["openTerminalAt", "/proj"]],
  );
  assert.deepStrictEqual(sender.sent, []);
  const logs = calls.filter((c) => c[0] === "dropLog").map((c) => c[1]);
  assert.ok(logs.some((m) => m.includes("launch failed") && m.includes("no terminal")), logs.join("; "));
});

// A forced release (Windows drag watchdog, theme reload mid-drag) lets a live
// hit window finish the gesture through drag-end; when it cannot, main
// finishes the gesture the same way on its behalf, once.
function createFallbackHarness(overrides = {}) {
  let falling = false;
  let finishGravityFall;
  const harness = createHarness({
    isGravityFalling: () => falling,
    startGravityFall: () => {
      falling = true;
      return true;
    },
    setGravityFallEndHandler: (handler) => { finishGravityFall = handler; },
    ...overrides,
  });
  const channels = () => harness.calls
    .filter(([name]) => name === "sendToRenderer")
    .map(([, channel]) => channel);
  return {
    ...harness,
    channels,
    land: () => { falling = false; finishGravityFall(true, null); },
  };
}

test("a gesture main finishes on the hit window's behalf: a live window ends the pose only after landing", () => {
  const h = createFallbackHarness();
  h.ipcMain.send("drag-lock", true, "mouse", 7);
  h.ipcMain.send("drag-end", true);
  assert.deepStrictEqual(h.channels(), [], "the pose is held while the pet falls");
  h.ipcMain.send("end-drag-reaction");
  h.land();
  assert.deepStrictEqual(h.channels(), ["end-drag-reaction"]);
});

test("a gesture main finishes on the hit window's behalf: main clamps, saves, falls, ends the pose after landing", () => {
  const h = createFallbackHarness();
  h.ipcMain.send("drag-lock", true, "mouse", 7);
  const before = h.calls.length;
  h.runtime.finishDragGestureOnBehalf();

  assert.deepStrictEqual(h.calls.slice(before), [
    ["checkMiniModeSnap"],
    ["computeDragEndBounds", h.state.petWindowBounds, h.state.currentPixelSize],
    ["applyPetWindowBounds", h.state.clampedBounds],
    ["flushRuntimeStateToPrefs"],
    ["reassertWinTopmost"],
    ["scheduleHwndRecovery"],
    ["syncHitWin"],
    ["syncDisplayedVisualGeometry"],
    ["repositionFloatingBubbles"],
    ["setDragLocked", false],
    ["clearDragSnapshot"],
    ["syncImeEditingPetDodge"],
  ]);
  assert.deepStrictEqual(h.channels(), [], "the pose is held while the pet falls");
  h.land();
  assert.deepStrictEqual(h.channels(), ["end-drag-reaction"]);
});

test("a gesture main finishes on the hit window's behalf: with no fall, the pose ends right away", () => {
  const h = createFallbackHarness({ startGravityFall: () => false });
  h.ipcMain.send("drag-lock", true, "mouse", 7);
  h.runtime.finishDragGestureOnBehalf();
  assert.deepStrictEqual(h.channels(), ["end-drag-reaction"]);
  h.land();
  assert.deepStrictEqual(h.channels(), ["end-drag-reaction"], "nothing is left to end later");
});

test("a gesture main finishes on the hit window's behalf: the hit window's own drag-end cannot finish it twice", () => {
  const h = createFallbackHarness();
  h.ipcMain.send("drag-lock", true, "mouse", 7);
  h.runtime.finishDragGestureOnBehalf();
  h.land();
  const before = h.calls.length;
  // The hit window's own stop path: drag-lock(false, dragId) then drag-end.
  h.ipcMain.send("drag-lock", false, undefined, 7);
  h.ipcMain.send("drag-end", false);
  const names = h.calls.slice(before).map(([name]) => name);
  for (const onceOnly of ["checkMiniModeSnap", "computeDragEndBounds", "flushRuntimeStateToPrefs", "startGravityFall"]) {
    assert.ok(!names.includes(onceOnly), `${onceOnly} must not run a second time`);
  }
  assert.deepStrictEqual(h.channels().slice(-1), ["end-drag-reaction"], "the pose ends once");
  assert.ok(!names.includes("sendToRenderer"), "no second pose end");
});

test("a gesture main finishes on the hit window's behalf: drag-lock(false, dragId) records the gesture the hit window closed", () => {
  const h = createFallbackHarness();
  h.ipcMain.send("drag-lock", true, "mouse", 7);
  // The live window answers the forced release for drag 7.
  h.ipcMain.send("drag-lock", false, undefined, 7);
  h.ipcMain.send("drag-end", false);
  h.land();
  assert.equal(h.runtime.hitWindowClosedDrag(7), true);
  assert.equal(h.runtime.hitWindowClosedDrag(8), false);
});

test("a late drag-lock(false) for a gesture main already finished does not let the pet fall again", () => {
  // Gravity's end of press lets a pet caught in mid-air fall again. The lock
  // the hit window releases after main's own finish belongs to a gesture that
  // already dropped, so that release must not start a second fall.
  const h = createFallbackHarness({ endGravityPress: () => h.calls.push(["endGravityPress"]) });
  h.ipcMain.send("drag-lock", true, "mouse", 7);
  h.runtime.finishDragGestureOnBehalf();
  const before = h.calls.length;
  h.ipcMain.send("drag-lock", false, undefined, 7);
  h.ipcMain.send("drag-end", false);
  const names = h.calls.slice(before).map(([name]) => name);
  assert.ok(!names.includes("endGravityPress"), "no second fall");
  for (const kept of ["setDragLocked", "clearDragSnapshot", "syncHitWin", "syncImeEditingPetDodge"]) {
    assert.ok(names.includes(kept), `${kept} still runs`);
  }

  // A press that took the lock since owns a live gesture: its release still
  // ends the press, and lets a pet caught in mid-air fall again.
  h.ipcMain.send("drag-lock", true, "mouse", 8);
  const pressBefore = h.calls.length;
  h.ipcMain.send("drag-lock", false, undefined, 8);
  assert.equal(h.calls.slice(pressBefore).filter(([name]) => name === "endGravityPress").length, 1);

  // Without main's finish, the hit window's own release ends the press as before.
  const live = createFallbackHarness({ endGravityPress: () => live.calls.push(["endGravityPress"]) });
  live.ipcMain.send("drag-lock", true, "mouse", 7);
  const liveBefore = live.calls.length;
  live.ipcMain.send("drag-lock", false, undefined, 7);
  assert.equal(live.calls.slice(liveBefore).filter(([name]) => name === "endGravityPress").length, 1);
});

test("a gesture main finishes on the hit window's behalf: a second finish for the same press finishes nothing", () => {
  const h = createFallbackHarness();
  h.ipcMain.send("drag-lock", true, "mouse", 7);
  assert.equal(h.runtime.finishDragGestureOnBehalf(), true);
  const before = h.calls.length;
  // The crash recovery calls without arguments; a repeated call is harmless.
  assert.equal(h.runtime.finishDragGestureOnBehalf(), false);
  assert.equal(h.runtime.finishDragGestureOnBehalf(7, h.runtime.currentDragLockHolderPress()), false);
  const names = h.calls.slice(before).map(([name]) => name);
  for (const onceOnly of ["checkMiniModeSnap", "flushRuntimeStateToPrefs", "sendToRenderer"]) {
    assert.ok(!names.includes(onceOnly), `${onceOnly} must not run a second time`);
  }
  // After a new press the finish on behalf is live again.
  h.ipcMain.send("drag-lock", true, "mouse", 8);
  assert.equal(h.runtime.finishDragGestureOnBehalf(8, h.runtime.currentDragLockHolderPress()), true);
});

test("a drag-end while already in mini mode runs no snap, whatever the mini setting", () => {
  // The guard before the snap is what keeps a mini pet in place; without it
  // the snap would run on a pet that is already mini.
  for (const disableMiniMode of [false, true]) {
    const h = createHarness({ state: { miniMode: true, disableMiniMode } });
    h.ipcMain.send("drag-end", true);
    const names = h.calls.map(([name]) => name);
    assert.ok(!names.includes("checkMiniModeSnap"), `checkMiniModeSnap with disableMiniMode=${disableMiniMode}`);
    assert.ok(!names.includes("flushRuntimeStateToPrefs"), "no clamp or save in mini");
  }
});

test("a gesture main finishes on the hit window's behalf: a finish that throws still ends the pose and frees the lock", () => {
  const h = createFallbackHarness({
    startGravityFall: () => false,
    applyPetWindowBounds: () => { throw new Error("window gone"); },
  });
  h.ipcMain.send("drag-lock", true, "mouse", 7);
  const before = h.calls.length;
  // The caller (main's fallback timer, the crash recovery) logs the error.
  assert.throws(() => h.runtime.finishDragGestureOnBehalf(), /window gone/);
  const names = h.calls.slice(before).map(([name]) => name);
  assert.ok(names.includes("sendToRenderer"), "the drag pose does not stay behind");
  for (const freed of ["setDragLocked", "clearDragSnapshot"]) {
    assert.ok(names.includes(freed), `${freed} still runs`);
  }
});

test("a drag-end main skips for a finished press does not swallow a later unpaired drag-end", () => {
  const h = createFallbackHarness();
  h.ipcMain.send("drag-lock", true, "mouse", 7);
  h.runtime.finishDragGestureOnBehalf();
  h.land();
  const before = h.calls.length;
  h.ipcMain.send("drag-lock", false, undefined, 7);
  h.ipcMain.send("drag-end", false);
  assert.ok(
    !h.calls.slice(before).some(([name]) => name === "flushRuntimeStateToPrefs"),
    "the late drag-end of the finished gesture finishes nothing",
  );
  // A drag-end with no press of its own is a gesture of its own.
  h.ipcMain.send("drag-end", true);
  assert.equal(
    h.calls.slice(before).filter(([name]) => name === "flushRuntimeStateToPrefs").length,
    1,
    "the unpaired drag-end finishes normally",
  );
});

test("a hit window reply that arrives after main finished the gesture is harmless", () => {
  // While the pet falls, a late end-drag-reaction keeps the pose held; the
  // landing still ends it exactly once.
  const falling = createFallbackHarness();
  falling.ipcMain.send("drag-lock", true, "mouse", 7);
  falling.runtime.finishDragGestureOnBehalf();
  const before = falling.calls.length;
  falling.ipcMain.send("end-drag-reaction");
  falling.land();
  assert.deepStrictEqual(falling.channels().slice(-1), ["end-drag-reaction"], "the pose ends once, after landing");
  assert.equal(falling.calls.slice(before).filter(([name]) => name === "sendToRenderer").length, 1);

  // With no fall the pose has already ended: a late end-drag-reaction repeats
  // the message, which the renderer ignores (nothing is being dragged), and
  // a late drag-end runs no clamp, save or fall.
  const landed = createFallbackHarness({ startGravityFall: () => false });
  landed.ipcMain.send("drag-lock", true, "mouse", 7);
  landed.runtime.finishDragGestureOnBehalf();
  const landedBefore = landed.calls.length;
  landed.ipcMain.send("drag-lock", false, undefined, 7);
  landed.ipcMain.send("end-drag-reaction");
  landed.ipcMain.send("drag-end", false);
  const names = landed.calls.slice(landedBefore).map(([name]) => name);
  assert.deepStrictEqual(names.filter((n) => n === "sendToRenderer"), ["sendToRenderer"], "the repeated pose end is the only renderer message");
  for (const skipped of ["checkMiniModeSnap", "computeDragEndBounds", "flushRuntimeStateToPrefs", "startGravityFall"]) {
    assert.ok(!names.includes(skipped), `${skipped} must not run for the late reply`);
  }
  const lockWrites = landed.calls.slice(landedBefore).filter(([name]) => name === "setDragLocked");
  assert.ok(lockWrites.length >= 1 && lockWrites.every(([, value]) => value === false), "the late reply only re-frees the lock");
});
