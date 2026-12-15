"use strict";

// Combined regression for #1486: a theme reload in the middle of a Windows
// drag whose closing pointerup is swallowed.
//
// Real pieces wired together: theme-runtime, the fade sequencer, the main tick
// (src/tick.js), the Windows drag watchdog, pet-window-runtime's drag lock and
// releaseStrandedDragLock, registerPetInteractionIpc, and hit-renderer.js in a
// VM per document. Stubs: Electron (screen, and windows whose reload() swaps
// the hit document), the theme loader (returns a fixed theme), the desktop
// visuals (opacity setters, bounds, state/mini runtimes), and the IPC hop to
// the hit window, which queues messages until the test delivers them so the
// forced release can arrive after the next press. The onStrandedDragLockReleased
// hook is rewired here rather than taken from main.js, so a change to main's
// hook is covered by test/main-drag-release.test.js, not by this file.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { registerPetInteractionIpc } = require("../src/pet-interaction-ipc");
const { createWinDragWatchdog } = require("../src/win-drag-watchdog");
const createPetWindowRuntime = require("../src/pet-window-runtime");
const createThemeRuntime = require("../src/theme-runtime");
const createThemeFadeSequencer = require("../src/theme-fade-sequencer");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "src", "hit-renderer.js"), "utf8");

function loadTick() {
  const electronPath = require.resolve("electron");
  const tickPath = require.resolve("../src/tick");
  const previousElectron = require.cache[electronPath];
  require.cache[electronPath] = { exports: { screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }) } } };
  delete require.cache[tickPath];
  const api = require("../src/tick");
  if (previousElectron) require.cache[electronPath] = previousElectron;
  else delete require.cache[electronPath];
  delete require.cache[tickPath];
  return api;
}

class FakeArea {
  constructor() {
    this.style = {};
    this.classList = { add() {}, remove() {} };
    this.offsetWidth = 200;
    this.listeners = new Map();
  }
  addEventListener(event, cb) { this.listeners.set(event, cb); }
  setPointerCapture() {}
}

function createRenderer(timeOrigin) {
  const apiCalls = [];
  const apiHandlers = {};
  const area = new FakeArea();
  const docListeners = new Map();
  const context = {
    document: {
      getElementById: (id) => (id === "hit-area" ? area : null),
      addEventListener: (event, cb) => { docListeners.set(event, cb); },
    },
    window: {
      hitPlatform: { isMac: false, platform: "win32" },
      hitThemeConfig: { reactions: {} },
      hitAPI: {
        onThemeConfig: () => {},
        dragLock: (...args) => apiCalls.push(["dragLock", ...args]),
        dragMove: () => apiCalls.push(["dragMove"]),
        dragEnd: (intentional) => apiCalls.push(["dragEnd", intentional]),
        showContextMenu: () => {},
        focusTerminal: () => {},
        exitMiniMode: () => {},
        showDashboard: () => {},
        revealSessionHud: () => {},
        startDragReaction: () => {},
        endDragReaction: () => apiCalls.push(["endDragReaction"]),
        playClickReaction: () => {},
        getPathForFile: () => "",
        dropPaths: () => {},
        onDropAccepted: () => {},
        onStateSync: (cb) => { apiHandlers.stateSync = cb; },
        onCancelReaction: () => {},
        onForceDragRelease: (cb) => { apiHandlers.forceDragRelease = cb; },
      },
      addEventListener: () => {},
    },
    setTimeout: () => ({}),
    clearTimeout: () => {},
    requestAnimationFrame: () => ({}),
    cancelAnimationFrame: () => {},
    console: { warn() {} },
    performance: { timeOrigin },
  };
  context.globalThis = context;
  vm.runInNewContext(SOURCE, context);
  apiHandlers.stateSync({ currentState: "idle", miniMode: false, dndEnabled: false });
  return {
    apiCalls,
    apiHandlers,
    pointerdown: (clientX, clientY) => area.listeners.get("pointerdown")({
      button: 0, pointerId: 1, pointerType: "mouse", clientX, clientY,
    }),
    pointermove: (clientX, clientY, buttons) => docListeners.get("pointermove")({ clientX, clientY, buttons }),
    pointerup: (clientX) => docListeners.get("pointerup")({
      button: 0, pointerId: 1, pointerType: "mouse", ctrlKey: false, metaKey: false, clientX,
    }),
    locks: () => apiCalls.filter((c) => c[0] === "dragLock").map((c) => c[1]),
    lastDragId: () => apiCalls.filter((c) => c[0] === "dragLock" && c[1]).at(-1)[3],
  };
}

function makeWindow(onReload, onSend = () => {}) {
  const listeners = new Map();
  const webContents = {
    reload() {
      onReload();
      setTimeout(() => {
        const cb = listeners.get("did-finish-load");
        if (cb) cb();
      }, 0);
    },
    once: (event, cb) => listeners.set(event, cb),
    removeListener: (event, cb) => { if (listeners.get(event) === cb) listeners.delete(event); },
    send: onSend,
  };
  return {
    isDestroyed: () => false,
    setOpacity() {},
    getOpacity: () => 1,
    webContents,
  };
}

async function until(predicate, message) {
  for (let i = 0; i < 400 && !predicate(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(predicate(), message);
}

describe("theme reload mid-drag, through the real reload, tick and lock (#1486)", () => {
  it("a late forced release for the old document cannot stop a drag in the reloaded one", async () => {
    let renderer = createRenderer(1000);
    let buttonDown = true;
    let clock = 0;
    let watchdogTicks = 0;
    let restarts = 0;
    let tickApi;
    // Messages on their way to the hit window, delivered when the test says so.
    const toHit = [];

    const renderWin = makeWindow(() => {});
    const hitWin = makeWindow(() => {
      renderer = createRenderer(2000);
      bridge(renderer);
    }, (channel, ...args) => toHit.push([channel, ...args]));

    const runtime = createPetWindowRuntime({
      screen: { getCursorScreenPoint: () => ({ x: 100, y: 100 }) },
      isWin: true,
      getRenderWindow: () => renderWin,
      getHitWindow: () => hitWin,
      getCurrentPixelSize: () => ({ width: 100, height: 100 }),
      // Same hook as main.js: unwind the watchdog and tell the hit window.
      onStrandedDragLockReleased: (dragId) => {
        dragWatchdog.disarm();
        hitWin.webContents.send("force-drag-release", dragId);
      },
    });

    const dragWatchdog = createWinDragWatchdog({
      isWin: true,
      now: () => clock,
      bindings: {
        getSystemMetrics: () => 0,
        getAsyncKeyState: () => (buttonDown ? -32768 : 0),
      },
      onStrandedRelease: (dragId) => { runtime.releaseStrandedDragLock(dragId); },
    });

    const ipcMain = { listeners: new Map() };
    ipcMain.on = (channel, listener) => ipcMain.listeners.set(channel, listener);
    ipcMain.removeListener = (channel, listener) => {
      if (ipcMain.listeners.get(channel) === listener) ipcMain.listeners.delete(channel);
    };
    ipcMain.handle = (channel, listener) => ipcMain.listeners.set(channel, listener);
    ipcMain.removeHandler = (channel) => ipcMain.listeners.delete(channel);
    ipcMain.send = (channel, ...args) => ipcMain.listeners.get(channel)({ sender: "hit" }, ...args);

    registerPetInteractionIpc({
      ipcMain,
      showContextMenu: () => {},
      moveWindowForDrag: () => {},
      setDragLocked: (value) => runtime.setDragLocked(value),
      onDragWatchdogStart: (drag) => dragWatchdog.onDragStart(drag),
      onDragWatchdogMove: () => dragWatchdog.onDragMove(),
      onDragWatchdogEnd: () => dragWatchdog.disarm(),
      onDragLockAcquired: () => tickApi.scheduleSoon(50),
      setIdlePaused: () => {},
      setLowPowerIdlePaused: () => {},
      setMouseOverPet: () => {},
      isMiniTransitioning: () => false,
      isMiniMode: () => false,
      getCurrentState: () => "idle",
      getCurrentSvg: () => "idle.svg",
      sendToRenderer: () => {},
      settleVisual: () => true,
      recoverVisiblePetAfterRendererLoad: () => {},
      cancelRoam: () => {},
      beginDragSnapshot: () => {},
      clearDragSnapshot: () => {},
      syncHitWin: () => {},
      syncDisplayedVisualGeometry: () => {},
      setAccessoryMirror: () => {},
      syncImeEditingPetDodge: () => {},
      checkMiniModeSnap: () => {},
      hasPetWindow: () => true,
      getPetWindowBounds: () => ({ x: 0, y: 0, width: 100, height: 100 }),
      getCurrentPixelSize: () => ({ width: 100, height: 100 }),
      computeDragEndBounds: (bounds) => bounds,
      applyPetWindowBounds: () => {},
      flushRuntimeStateToPrefs: () => {},
      reassertWinTopmost: () => {},
      scheduleHwndRecovery: () => {},
      repositionFloatingBubbles: () => {},
      exitMiniMode: () => {},
      getFocusableLocalHudSessionIds: () => [],
      focusLog: () => {},
      showDashboard: () => {},
      focusSession: () => {},
      revealSessionHud: () => {},
      statPath: async () => ({}),
      openTerminalAt: async () => ({ ok: true }),
      dropLog: () => {},
      isMacPlatform: false,
    });

    function bridge(target) {
      const push = target.apiCalls.push.bind(target.apiCalls);
      target.apiCalls.push = (...entries) => {
        for (const entry of entries) {
          const [name, arg] = entry;
          if (name === "dragLock") ipcMain.send("drag-lock", ...entry.slice(1));
          else if (name === "dragMove") ipcMain.send("drag-move");
          else if (name === "dragEnd") ipcMain.send("drag-end", arg === true);
        }
        return push(...entries);
      };
    }
    bridge(renderer);

    const ctx = {
      theme: { timings: {}, states: { idle: ["idle.svg"] } },
      win: { isDestroyed: () => false, setIgnoreMouseEvents() {}, isVisible: () => true, getBounds: () => ({}) },
      currentState: "idle",
      idlePaused: true,
      miniMode: false,
      miniTransitioning: false,
      menuOpen: false,
      sendToRenderer: () => {},
      sendToHitWin: () => {},
      get dragLocked() { return runtime.isDragLocked(); },
      tickDragWatchdog: () => { watchdogTicks += 1; dragWatchdog.tick(); },
    };
    tickApi = loadTick()(ctx);

    const noop = () => {};
    const themeRuntime = createThemeRuntime({
      themeLoader: { loadTheme: (id) => ({ _id: id, _variantId: "default", _appearance: "light" }) },
      settingsController: { get: () => ({}) },
      getRenderWindow: () => renderWin,
      getHitWindow: () => hitWin,
      getStateRuntime: () => ({ cancelThemeVisualTimers: noop, refreshTheme: noop }),
      getTickRuntime: () => tickApi,
      getMiniRuntime: () => ({ cleanup: noop, refreshTheme: noop, getMiniMode: () => false, getMiniTransitioning: () => false }),
      getFadeSequencer: () => createThemeFadeSequencer({
        fadeOutMs: 0,
        fadeInMs: 0,
        getRenderWindow: () => renderWin,
        getHitWindow: () => hitWin,
      }),
      getPetWindowBounds: () => null,
      syncHitStateAfterLoad: noop,
      syncRendererStateAfterLoad: noop,
      syncHitWin: noop,
      syncSessionHudVisibility: noop,
      startMainTick: () => { restarts += 1; tickApi.startMainTick(); },
    });

    try {
      tickApi.startMainTick();
      renderer.pointerdown(100, 100);
      const oldDragId = renderer.lastDragId();
      renderer.pointermove(180, 90, 1);
      assert.equal(runtime.isDragLocked(), true, "the drag holds main's lock");
      assert.equal(dragWatchdog.isArmed(), true);

      // The button comes up, but the reload swallows the closing pointerup.
      buttonDown = false;
      const tickBeforeReload = watchdogTicks;
      themeRuntime.activateTheme("test");

      await until(() => restarts === 1, "the reload must finish and restart the tick");
      assert.equal(runtime.isDragLocked(), true, "the reload itself leaves the lock held");
      assert.equal(dragWatchdog.isArmed(), true, "the watchdog keeps the stranded drag");
      assert.equal(renderer.locks().length, 0, "the reloaded document is not dragging");
      // The restarted tick runs on its own timer; a slow machine may not have
      // run it yet when the restart is seen.
      await until(() => watchdogTicks > tickBeforeReload, "the restarted tick must reach the watchdog");

      clock += 150;
      await until(() => !runtime.isDragLocked(), "the watchdog must release the lock through the restarted tick");
      assert.equal(dragWatchdog.isArmed(), false);
      assert.deepStrictEqual(toHit.splice(0), [["force-drag-release", oldDragId]]);

      // The next press starts in the new document before the release arrives.
      buttonDown = true;
      renderer.pointerdown(200, 200);
      const newDragId = renderer.lastDragId();
      renderer.pointermove(220, 200, 1);
      assert.notStrictEqual(newDragId, oldDragId, "the reloaded document must not reuse the old drag id");
      assert.equal(runtime.isDragLocked(), true);

      renderer.apiHandlers.forceDragRelease(oldDragId);

      assert.deepStrictEqual(renderer.locks(), [true], "the stale release must not stop the new drag");
      assert.equal(runtime.isDragLocked(), true);
      assert.equal(dragWatchdog.isArmed(), true);

      buttonDown = false;
      renderer.pointerup(220);
      assert.deepStrictEqual(renderer.locks(), [true, false]);
      assert.equal(runtime.isDragLocked(), false);
    } finally {
      tickApi.cleanup();
    }
  });
});
