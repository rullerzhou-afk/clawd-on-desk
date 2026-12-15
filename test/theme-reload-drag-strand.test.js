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
// forced release can arrive after the next press. The watchdog blocks rewire
// the onStrandedDragLockReleased hook by hand; the reload-recovery block runs
// main.js's own hook, finish timer and did-start-loading listener, sliced from
// the source the same way test/main-drag-release.test.js does.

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
    pointerdown: (clientX, clientY, options = {}) => area.listeners.get("pointerdown")({
      button: 0, pointerId: 1, pointerType: "mouse", clientX, clientY, ...options,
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
      // Like Electron: loading starts before the new document's scripts run.
      const loading = listeners.get("did-start-loading");
      if (loading) loading();
      onReload();
      setTimeout(() => {
        const cb = listeners.get("did-finish-load");
        if (cb) cb();
      }, 0);
    },
    once: (event, cb) => listeners.set(event, cb),
    on: (event, cb) => listeners.set(event, cb),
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

function createIpcMain() {
  const ipcMain = { listeners: new Map() };
  ipcMain.on = (channel, listener) => ipcMain.listeners.set(channel, listener);
  ipcMain.removeListener = (channel, listener) => {
    if (ipcMain.listeners.get(channel) === listener) ipcMain.listeners.delete(channel);
  };
  ipcMain.handle = (channel, listener) => ipcMain.listeners.set(channel, listener);
  ipcMain.removeHandler = (channel) => ipcMain.listeners.delete(channel);
  ipcMain.send = (channel, ...args) => ipcMain.listeners.get(channel)({ sender: "hit" }, ...args);
  return ipcMain;
}

// The real did-start-loading listener from main.js, registered on a window.
// It writes the press into the same context the load-finished handler reads.
function registerDidStartLoading(hitWin, context) {
  const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
  const from = main.indexOf('hitWin.webContents.on("did-start-loading", () => {');
  const to = main.indexOf("});", from);
  assert.ok(from >= 0 && to > from);
  context.hitWin = hitWin;
  vm.runInNewContext(main.slice(from, to + 3), context);
}

// Bridges a hit document's outbound calls into the real IPC layer, exactly
// like preload-hit.js does over ipcRenderer.send / invoke.
function forwardCall(ipcMain, entry) {
  const [name, arg] = entry;
  if (name === "dragLock") ipcMain.send("drag-lock", ...entry.slice(1));
  else if (name === "dragMove") ipcMain.send("drag-move");
  else if (name === "dragEnd") ipcMain.send("drag-end", arg === true);
  else if (name === "showContextMenu") ipcMain.send("show-context-menu");
}

function bridgeRenderer(ipcMain, target) {
  const originalPush = target.apiCalls.push.bind(target.apiCalls);
  target.apiCalls.push = (...entries) => {
    for (const entry of entries) forwardCall(ipcMain, entry);
    return originalPush(...entries);
  };
}

function createInteractionDeps(overrides) {
  const noop = () => {};
  return {
    showContextMenu: noop,
    moveWindowForDrag: noop,
    setIdlePaused: noop,
    setLowPowerIdlePaused: noop,
    setMouseOverPet: noop,
    isMiniTransitioning: () => false,
    isMiniMode: () => false,
    getCurrentState: () => "idle",
    getCurrentSvg: () => "idle.svg",
    settleVisual: () => true,
    recoverVisiblePetAfterRendererLoad: noop,
    cancelRoam: noop,
    beginDragSnapshot: noop,
    clearDragSnapshot: noop,
    syncHitWin: noop,
    syncDisplayedVisualGeometry: noop,
    setAccessoryMirror: noop,
    syncImeEditingPetDodge: noop,
    checkMiniModeSnap: noop,
    hasPetWindow: () => true,
    getPetWindowBounds: () => ({ x: 0, y: 0, width: 100, height: 100 }),
    getCurrentPixelSize: () => ({ width: 100, height: 100 }),
    computeDragEndBounds: (bounds) => bounds,
    applyPetWindowBounds: noop,
    flushRuntimeStateToPrefs: noop,
    reassertWinTopmost: noop,
    scheduleHwndRecovery: noop,
    repositionFloatingBubbles: noop,
    exitMiniMode: noop,
    getFocusableLocalHudSessionIds: () => [],
    focusLog: noop,
    showDashboard: noop,
    focusSession: noop,
    revealSessionHud: noop,
    statPath: async () => ({}),
    openTerminalAt: async () => ({ ok: true }),
    dropLog: noop,
    isMacPlatform: false,
    startGravityFall: () => false,
    isGravityFalling: () => false,
    sendToRenderer: () => {},
    ...overrides,
  };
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
      bridgeRenderer(ipcMain, renderer);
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

    const ipcMain = createIpcMain();

    registerPetInteractionIpc({
      ipcMain,
      ...createInteractionDeps({
        setDragLocked: (value) => runtime.setDragLocked(value),
        onDragWatchdogStart: (drag) => dragWatchdog.onDragStart(drag),
        onDragWatchdogMove: () => dragWatchdog.onDragMove(),
        onDragWatchdogEnd: () => dragWatchdog.disarm(),
        onDragLockAcquired: () => tickApi.scheduleSoon(50),
        sendToRenderer: () => {},
      }),
    });

    bridgeRenderer(ipcMain, renderer);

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

// A touch or pen drag never arms the watchdog, so a pointerup lost in the old
// document would strand main's lock for good. When the new document finishes
// loading while the lock is still held and the watchdog is not armed, main
// finishes the gesture itself, the way it does for a stalled hit window.
describe("theme reload mid-drag for a drag the watchdog does not cover", () => {
  // The real stranded-release hook (and the finish timer helper it uses) from
  // main.js, run against the given globals; same approach as
  // test/main-drag-release.test.js.
  function loadStrandedRelease(context) {
    const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
    const from = main.indexOf("const STRANDED_DRAG_FINISH_GRACE_MS");
    const to = main.indexOf("  screen,", from);
    assert.ok(from >= 0 && to > from);
    let captured = null;
    context.win = { isDestroyed: () => false };
    context.isQuitting = false;
    vm.runInNewContext(main.slice(from, to) + "\n});\npetInteractionIpc = __petInteractionIpc;", {
      createPetWindowRuntime: (options) => { captured = options; return {}; },
      __petInteractionIpc: context.petInteractionIpc,
      ...context,
    });
    return captured.onStrandedDragLockReleased;
  }

  // A touch drag stranded by a reload, stopped just before main handles the
  // load-finished event. The new document is up but main has not been told
  // anything it sent yet; the test bridges it when main should see it.
  async function strandedThroughReload() {
    const toHit = [];
    const toRenderer = [];
    const falls = [];
    const saves = [];
    const timers = [];
    let reloads = 0;
    let renderer = createRenderer(1000);
    const oldRenderer = renderer;
    const renderWin = makeWindow(() => {});
    const hitWin = makeWindow(() => {
      renderer = createRenderer(2000);
      reloads += 1;
    }, (channel, ...args) => toHit.push([channel, ...args]));
    const dragWatchdog = createWinDragWatchdog({
      isWin: true,
      bindings: { getSystemMetrics: () => 0, getAsyncKeyState: () => 0 },
    });
    let hook = null;
    const runtime = createPetWindowRuntime({
      screen: { getCursorScreenPoint: () => ({ x: 100, y: 100 }) },
      isWin: true,
      getRenderWindow: () => renderWin,
      getHitWindow: () => hitWin,
      getCurrentPixelSize: () => ({ width: 100, height: 100 }),
      onStrandedDragLockReleased: (...args) => hook(...args),
    });
    const ipcMain = createIpcMain();
    let falling = false;
    let land = null;
    const petInteractionIpc = registerPetInteractionIpc({
      ipcMain,
      ...createInteractionDeps({
        setDragLocked: (value) => runtime.setDragLocked(value),
        sendToRenderer: (...args) => toRenderer.push(args),
        startGravityFall: (onEnd) => { falling = true; land = onEnd; falls.push(1); return true; },
        isGravityFalling: () => falling,
        flushRuntimeStateToPrefs: () => saves.push(1),
      }),
    });
    bridgeRenderer(ipcMain, renderer);
    const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
    const hookState = {
      isWin: true, idlePaused: true, mouseOverPet: true,
      setTimeout: (cb) => { timers.push(cb); return timers.length; },
      clearTimeout() {},
      safeConsoleError() {},
      dragWatchdog,
      sendToHitWin: (channel, ...args) => toHit.push([channel, ...args]),
      petInteractionIpc,
    };
    hook = loadStrandedRelease(hookState);

    const loadFrom = main.indexOf("onDidFinishLoad: () => {");
    const loadTo = main.indexOf("onRenderProcessGone:", loadFrom);
    assert.ok(loadFrom >= 0 && loadTo > loadFrom);
    const loadContext = {
      isWin: true,
      themeRuntime: { getHitRendererConfig: () => ({}), isReloadInProgress: () => false },
      rendererConfigChannel: { setHitConfig() {} },
      sendToHitWin: (channel, ...args) => toHit.push([channel, ...args]),
      dragWatchdog,
      petWindowRuntime: runtime,
      petInteractionIpc,
      syncHitStateAfterLoad: () => {},
    };
    registerDidStartLoading(hitWin, loadContext);
    vm.runInNewContext("const config = {" + main.slice(loadFrom, loadTo) + "}; globalThis.__loaded = config.onDidFinishLoad;", loadContext);

    renderer.pointerdown(100, 100, { pointerType: "touch" });
    renderer.pointermove(180, 90, 1);
    const oldDragId = renderer.lastDragId();
    hitWin.webContents.reload();
    await until(() => reloads === 1, "the reload must replace the hit document");
    return {
      oldRenderer, oldDragId, runtime, loadContext, toHit, toRenderer, falls, saves, hookState,
      get renderer() { return renderer; },
      // Main starts receiving what the new document sends, including what it
      // already sent while the test kept it waiting.
      bridgeNewDocument: () => {
        bridgeRenderer(ipcMain, renderer);
        for (const entry of renderer.apiCalls) forwardCall(ipcMain, entry);
      },
      deliverToHitWindow: () => {
        for (const [channel, dragId] of toHit.splice(0)) {
          if (channel === "force-drag-release") renderer.apiHandlers.forceDragRelease(dragId);
        }
      },
      fireTimers: () => timers.splice(0).forEach((fire) => fire()),
      landFall: () => { falling = false; land(true, null); },
    };
  }

  it("releases by the old gesture's id, so a drag already started in the new document stays", async () => {
    const h = await strandedThroughReload();
    // The user pressed in the new document and is dragging; main has not yet
    // seen that drag's drag-lock(true).
    h.renderer.pointerdown(200, 200);
    const newDragId = h.renderer.lastDragId();
    h.renderer.pointermove(220, 200, 1);

    h.loadContext.__loaded();
    assert.deepStrictEqual(
      h.toHit.filter(([channel]) => channel === "force-drag-release"),
      [["force-drag-release", h.oldDragId]],
      "the hit window is told only the old gesture's id",
    );
    h.deliverToHitWindow();
    assert.deepStrictEqual(h.renderer.locks(), [true], "the new drag is not stopped in the hit window");
    assert.equal(
      h.renderer.apiCalls.filter(([name]) => name === "endDragReaction").length, 0,
      "the new drag keeps its pose",
    );
    h.fireTimers();
    assert.deepStrictEqual(h.saves, [1], "the old gesture is finished exactly once");
    assert.deepStrictEqual(h.falls, [1]);

    // Main now hears the new press; its release ends like any other drag.
    h.bridgeNewDocument();
    assert.equal(h.runtime.isDragLocked(), true, "the new drag holds main's lock");
    h.renderer.pointerup(220);
    assert.deepStrictEqual(h.saves, [1, 1], "the new release is not mistaken for the old gesture");
    assert.equal(h.runtime.isDragLocked(), false);
    assert.notStrictEqual(newDragId, h.oldDragId);
  });

  it("finishes the gesture once when the old document's own close arrives before the timer", async () => {
    const h = await strandedThroughReload();
    h.loadContext.__loaded();
    assert.deepStrictEqual(h.toHit.filter(([channel]) => channel === "force-drag-release"), [["force-drag-release", h.oldDragId]]);

    // The old document's stop path, for the old id, lands before the 80 ms.
    h.oldRenderer.pointerup(180);
    assert.equal(h.runtime.isDragLocked(), false);
    assert.deepStrictEqual(h.saves, [1], "finished by drag-end");
    assert.deepStrictEqual(h.falls, [1]);

    h.fireTimers();
    assert.deepStrictEqual(h.saves, [1], "main does not finish the same gesture again");
    assert.deepStrictEqual(h.falls, [1]);
  });

  it("finishes the gesture when the new document loads with the lock still held", async () => {
    const h = await strandedThroughReload();
    assert.equal(h.runtime.isDragLocked(), true, "the reload itself leaves the lock held");

    // The load-finished event releases the stranded drag through the watchdog's entry.
    h.loadContext.__loaded();
    assert.deepStrictEqual(h.toHit.filter(([channel]) => channel === "force-drag-release"), [["force-drag-release", h.oldDragId]], "the hit window is told only the old gesture's id");
    h.fireTimers();
    assert.equal(h.runtime.isDragLocked(), false, "the load-finished fallback frees the lock");
    assert.deepStrictEqual(h.saves, [1]);
    assert.deepStrictEqual(h.falls, [1], "the gesture finishes with a drop");
    assert.equal(
      h.toRenderer.filter(([channel]) => channel === "end-drag-reaction").length, 0,
      "the drag pose is held while the pet is falling",
    );

    h.landFall();
    assert.equal(
      h.toRenderer.filter(([channel]) => channel === "end-drag-reaction").length, 1,
      "the drag pose ends exactly once, after landing",
    );
    assert.equal(h.saves.length, 2, "landing saves the resting position");

    // No drag-end ever arrives for the gesture main finished; the next full
    // gesture in the new document must still end normally.
    h.bridgeNewDocument();
    h.renderer.pointerdown(200, 200);
    h.renderer.pointermove(240, 200, 1);
    h.renderer.pointerup(240);
    assert.equal(h.saves.length, 3, "the next release still clamps and saves once");
    assert.equal(h.falls.length, 2, "the next release still starts one fall");
    assert.equal(h.runtime.isDragLocked(), false);
    assert.deepEqual(h.toRenderer.map(([channel]) => channel), ["end-drag-reaction"]);
  });

  it("leaves the gesture to the watchdog when it is armed", async () => {
    const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
    const loadFrom = main.indexOf("onDidFinishLoad: () => {");
    const loadTo = main.indexOf("onRenderProcessGone:", loadFrom);
    assert.ok(loadFrom >= 0 && loadTo > loadFrom);

    let renderer = createRenderer(1000);
    let reloads = 0;
    const toRenderer = [];
    const falls = [];
    const cleanups = [];

    const renderWin = makeWindow(() => {});
    const hitWin = makeWindow(() => {
      renderer = createRenderer(2000);
      bridgeRenderer(ipcMain, renderer);
      reloads += 1;
    });

    const runtime = createPetWindowRuntime({
      screen: { getCursorScreenPoint: () => ({ x: 100, y: 100 }) },
      isWin: true,
      getRenderWindow: () => renderWin,
      getHitWindow: () => hitWin,
      getCurrentPixelSize: () => ({ width: 100, height: 100 }),
      onStrandedDragLockReleased: (dragId, options) => cleanups.push([dragId, options]),
    });

    const dragWatchdog = createWinDragWatchdog({
      isWin: true,
      bindings: { getSystemMetrics: () => 0, getAsyncKeyState: () => -32768 },
      onStrandedRelease: (dragId) => { runtime.releaseStrandedDragLock(dragId); },
    });

    const ipcMain = createIpcMain();
    const petInteractionIpc = registerPetInteractionIpc({
      ipcMain,
      ...createInteractionDeps({
        setDragLocked: (value) => runtime.setDragLocked(value),
        onDragWatchdogStart: (drag) => dragWatchdog.onDragStart(drag),
        sendToRenderer: (...args) => toRenderer.push(args),
        startGravityFall: () => { falls.push(1); return false; },
      }),
    });
    bridgeRenderer(ipcMain, renderer);

    const loadContext = {
      isWin: true,
      themeRuntime: { getHitRendererConfig: () => ({}), isReloadInProgress: () => false },
      rendererConfigChannel: { setHitConfig() {} },
      sendToHitWin: () => {},
      dragWatchdog,
      petWindowRuntime: runtime,
      petInteractionIpc,
      syncHitStateAfterLoad: () => {},
    };
    registerDidStartLoading(hitWin, loadContext);
    vm.runInNewContext("const config = {" + main.slice(loadFrom, loadTo) + "}; globalThis.__loaded = config.onDidFinishLoad;", loadContext);

    renderer.pointerdown(100, 100);
    renderer.pointermove(180, 90, 1);
    assert.equal(dragWatchdog.isArmed(), true);

    hitWin.webContents.reload();
    await until(() => reloads === 1, "the reload must replace the hit document");
    loadContext.__loaded();
    assert.deepStrictEqual(cleanups, [], "the load-finished event must not finish the gesture itself");
    assert.deepStrictEqual(falls, [], "no fall is started");
    assert.equal(runtime.isDragLocked(), true, "the watchdog still owns the stranded drag");
  });

  it("leaves a held lock alone off Windows, like the watchdog and the crash recovery", async () => {
    const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
    const loadFrom = main.indexOf("onDidFinishLoad: () => {");
    const loadTo = main.indexOf("onRenderProcessGone:", loadFrom);
    assert.ok(loadFrom >= 0 && loadTo > loadFrom);

    let renderer = createRenderer(1000);
    let reloads = 0;
    const falls = [];
    const cleanups = [];

    const renderWin = makeWindow(() => {});
    const hitWin = makeWindow(() => {
      renderer = createRenderer(2000);
      bridgeRenderer(ipcMain, renderer);
      reloads += 1;
    });

    const runtime = createPetWindowRuntime({
      screen: { getCursorScreenPoint: () => ({ x: 100, y: 100 }) },
      isWin: false,
      getRenderWindow: () => renderWin,
      getHitWindow: () => hitWin,
      getCurrentPixelSize: () => ({ width: 100, height: 100 }),
      onStrandedDragLockReleased: (dragId, options) => cleanups.push([dragId, options]),
    });
    const dragWatchdog = createWinDragWatchdog({ isWin: false });

    const ipcMain = createIpcMain();
    const petInteractionIpc = registerPetInteractionIpc({
      ipcMain,
      ...createInteractionDeps({
        setDragLocked: (value) => runtime.setDragLocked(value),
        startGravityFall: () => { falls.push(1); return false; },
      }),
    });
    bridgeRenderer(ipcMain, renderer);

    const loadContext = {
      isWin: false,
      themeRuntime: { getHitRendererConfig: () => ({}), isReloadInProgress: () => false },
      rendererConfigChannel: { setHitConfig() {} },
      sendToHitWin: () => {},
      dragWatchdog,
      petWindowRuntime: runtime,
      petInteractionIpc,
      syncHitStateAfterLoad: () => {},
    };
    registerDidStartLoading(hitWin, loadContext);
    vm.runInNewContext("const config = {" + main.slice(loadFrom, loadTo) + "}; globalThis.__loaded = config.onDidFinishLoad;", loadContext);

    renderer.pointerdown(100, 100);
    renderer.pointermove(180, 90, 1);
    assert.equal(dragWatchdog.isArmed(), false);

    hitWin.webContents.reload();
    await until(() => reloads === 1, "the reload must replace the hit document");
    loadContext.__loaded();
    assert.deepStrictEqual(cleanups, [], "main does not finish the gesture off Windows");
    assert.deepStrictEqual(falls, [], "no fall is started");
    assert.equal(runtime.isDragLocked(), true, "the lock is left as it was");
  });

  it("a fresh press in the new document keeps its own drag when the fallback fires late", async () => {
    const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
    const loadFrom = main.indexOf("onDidFinishLoad: () => {");
    const loadTo = main.indexOf("onRenderProcessGone:", loadFrom);
    assert.ok(loadFrom >= 0 && loadTo > loadFrom);

    let renderer = createRenderer(1000);
    let reloads = 0;
    const toRenderer = [];
    const falls = [];
    const cleanups = [];

    const renderWin = makeWindow(() => {});
    const hitWin = makeWindow(() => {
      renderer = createRenderer(2000);
      bridgeRenderer(ipcMain, renderer);
      reloads += 1;
    });

    const runtime = createPetWindowRuntime({
      screen: { getCursorScreenPoint: () => ({ x: 100, y: 100 }) },
      isWin: true,
      getRenderWindow: () => renderWin,
      getHitWindow: () => hitWin,
      getCurrentPixelSize: () => ({ width: 100, height: 100 }),
      onStrandedDragLockReleased: (dragId, options) => cleanups.push([dragId, options]),
    });

    const dragWatchdog = createWinDragWatchdog({
      isWin: true,
      bindings: { getSystemMetrics: () => 0, getAsyncKeyState: () => 0 },
      onStrandedRelease: (dragId) => { runtime.releaseStrandedDragLock(dragId); },
    });

    const ipcMain = createIpcMain();
    const petInteractionIpc = registerPetInteractionIpc({
      ipcMain,
      ...createInteractionDeps({
        setDragLocked: (value) => runtime.setDragLocked(value),
        onDragWatchdogStart: (drag) => dragWatchdog.onDragStart(drag),
        sendToRenderer: (...args) => toRenderer.push(args),
        startGravityFall: () => { falls.push(1); return false; },
      }),
    });
    bridgeRenderer(ipcMain, renderer);

    const loadContext = {
      isWin: true,
      themeRuntime: { getHitRendererConfig: () => ({}), isReloadInProgress: () => false },
      rendererConfigChannel: { setHitConfig() {} },
      sendToHitWin: () => {},
      dragWatchdog,
      petWindowRuntime: runtime,
      petInteractionIpc,
      syncHitStateAfterLoad: () => {},
    };
    registerDidStartLoading(hitWin, loadContext);
    vm.runInNewContext("const config = {" + main.slice(loadFrom, loadTo) + "}; globalThis.__loaded = config.onDidFinishLoad;", loadContext);

    renderer.pointerdown(100, 100, { pointerType: "touch" });
    renderer.pointermove(180, 90, 1);
    const oldDragId = renderer.lastDragId();

    hitWin.webContents.reload();
    await until(() => reloads === 1, "the reload must replace the hit document");
    // The user presses again in the new document before the load-finished
    // event reaches main: that press takes the lock for its own gesture.
    renderer.pointerdown(200, 200);
    const newDragId = renderer.lastDragId();
    renderer.pointermove(220, 200, 1);
    assert.equal(runtime.isDragLocked(), true);
    assert.notStrictEqual(newDragId, oldDragId);

    loadContext.__loaded();
    assert.deepStrictEqual(cleanups, [], "the stranded gesture is left to the hit window that owns it now");
    assert.equal(runtime.isDragLocked(), true, "the late fallback must not free a drag it does not own");
    assert.deepStrictEqual(falls, [], "no fall is started for it");
    assert.deepStrictEqual(toRenderer, [], "the pose of the new drag is not ended");
  });
});
