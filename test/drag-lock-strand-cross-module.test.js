"use strict";

// Cross-module regression for #997 / PR #998: the dropped-mouse-up strand.
//
// This wires the REAL pieces together — the actual hit-renderer.js in a VM,
// the real registerPetInteractionIpc, and a real dragLocked cell with the
// same release semantics as pet-window-runtime — so the assertions cover both
// sides of the handshake instead of each module in isolation. The failure the
// review highlighted is exactly the gap between the two: the renderer believes
// it is still dragging while main believes the drag lock is live, and neither
// side alone can tell.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const HIT_RENDERER = path.join(__dirname, "..", "src", "hit-renderer.js");
const SOURCE = fs.readFileSync(HIT_RENDERER, "utf8").replace(/\r\n/g, "\n");

const { registerPetInteractionIpc } = require("../src/pet-interaction-ipc");
const { createWinDragWatchdog } = require("../src/win-drag-watchdog");

class FakeArea {
  constructor() {
    this.style = {};
    this.classList = { add: () => {}, remove: () => {} };
    this.offsetWidth = 200;
    this.listeners = new Map();
  }
  addEventListener(event, cb) { this.listeners.set(event, cb); }
  setPointerCapture() {}
}

function createRenderer() {
  const apiCalls = [];
  const apiHandlers = {};
  const area = new FakeArea();
  const docListeners = new Map();
  const timers = [];
  let timerId = 0;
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
        showContextMenu: () => apiCalls.push(["showContextMenu"]),
        focusTerminal: () => {},
        exitMiniMode: () => {},
        showDashboard: () => apiCalls.push(["showDashboard"]),
        revealSessionHud: () => apiCalls.push(["revealSessionHud"]),
        startDragReaction: () => {},
        endDragReaction: () => apiCalls.push(["endDragReaction"]),
        playClickReaction: () => {},
        getPathForFile: () => "",
        dropPaths: () => {},
        onDropAccepted: () => {},
        onStateSync: (cb) => { apiHandlers.stateSync = cb; },
        onCancelReaction: (cb) => { apiHandlers.cancelReaction = cb; },
        onForceDragRelease: (cb) => { apiHandlers.forceDragRelease = cb; },
      },
      addEventListener: () => {},
    },
    setTimeout: (cb, ms) => {
      const t = { id: ++timerId, cb, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimeout: (t) => { if (t) t.cleared = true; },
    setInterval: (cb, ms) => {
      const t = { id: ++timerId, cb, ms, interval: true, cleared: false };
      timers.push(t);
      return t;
    },
    clearInterval: (t) => { if (t) t.cleared = true; },
    requestAnimationFrame: (cb) => context.setTimeout(cb, 16),
    cancelAnimationFrame: (t) => context.clearTimeout(t),
    console: { warn() {} },
  };
  context.globalThis = context;
  vm.runInNewContext(SOURCE, context);
  apiHandlers.stateSync({ currentState: "idle", miniMode: false, dndEnabled: false });

  return {
    apiCalls,
    apiHandlers,
    pointerdown: (clientX = 100, clientY = 100, options = {}) => {
      area.listeners.get("pointerdown")({
        button: 0,
        pointerId: 1,
        pointerType: "mouse",
        clientX,
        clientY,
        ...options,
      });
    },
    pointermove: (clientX, clientY, buttons) => {
      docListeners.get("pointermove")({ clientX, clientY, buttons });
    },
    pointerup: (clientX = 100, options = {}) => {
      docListeners.get("pointerup")({
        button: 0,
        pointerId: 1,
        ctrlKey: false,
        metaKey: false,
        clientX,
        ...options,
      });
    },
    contextmenu: () => {
      docListeners.get("contextmenu")({ preventDefault() {} });
    },
    locks: () => apiCalls.filter((c) => c[0] === "dragLock").map((c) => c[1]),
    // The drag id of the most recent press.
    lastDragId: () => apiCalls.filter((c) => c[0] === "dragLock" && c[1]).at(-1)[3],
  };
}

class FakeIpcMain {
  constructor() { this.listeners = new Map(); }
  on(channel, listener) { this.listeners.set(channel, listener); }
  removeListener(channel, listener) {
    if (this.listeners.get(channel) === listener) this.listeners.delete(channel);
  }
  handle(channel, handler) { this.listeners.set(channel, handler); }
  removeHandler(channel) { this.listeners.delete(channel); }
  send(channel, ...args) {
    const listener = this.listeners.get(channel);
    assert.strictEqual(typeof listener, "function", `missing IPC listener ${channel}`);
    return listener({ sender: "hit-web-contents" }, ...args);
  }
}

// Mirrors pet-window-runtime's releaseStrandedDragLock + main.js's
// onStrandedDragLockReleased hook: release the main-side lock, then push
// force-drag-release so the renderer unwinds its own gesture state.
function createMainSide(overrides = {}) {
  let renderer = createRenderer();
  const ipcMain = new FakeIpcMain();
  const state = {
    dragLocked: false,
    idlePaused: false,
    mouseOverPet: false,
    pushed: 0,
    pushedDragIds: [],
    menuRequests: 0,
    dragLockedAtMenu: null,
    syncHitWin: 0,
    watchdogSyncHitWin: 0,
  };
  let time = 0;
  let readIndex = 0;
  const delayedForceDragReleases = [];
  const buttonReads = overrides.buttonReads || [-32768, 0, 0, 0];
  const syncHitWin = overrides.syncHitWin || (() => { state.syncHitWin += 1; });
  const watchdog = createWinDragWatchdog({
    isWin: true,
    now: () => time,
    bindings: {
      getSystemMetrics: () => 0,
      getAsyncKeyState: () => buttonReads[Math.min(readIndex++, buttonReads.length - 1)],
    },
    onStrandedRelease: (dragId) => {
      if (releaseStrandedDragLock(dragId)) {
        state.watchdogSyncHitWin += 1;
        syncHitWin();
      }
    },
  });

  registerPetInteractionIpc({
    ipcMain,
    showContextMenu: () => {
      state.menuRequests += 1;
      state.dragLockedAtMenu = state.dragLocked;
    },
    moveWindowForDrag: () => {},
    setIdlePaused: (v) => { state.idlePaused = !!v; },
    setLowPowerIdlePaused: () => {},
    isMiniTransitioning: () => false,
    getCurrentState: () => "idle",
    getCurrentSvg: () => "idle.svg",
    sendToRenderer: () => {},
    settleVisual: () => true,
    recoverVisiblePetAfterRendererLoad: () => {},
    setDragLocked: (v) => { state.dragLocked = !!v; },
    setMouseOverPet: (v) => { state.mouseOverPet = !!v; },
    cancelRoam: () => {},
    beginDragSnapshot: () => {},
    clearDragSnapshot: () => {},
    syncHitWin,
    syncDisplayedVisualGeometry: () => {},
    setAccessoryMirror: () => {},
    syncImeEditingPetDodge: () => {},
    isMiniMode: () => false,
    checkMiniModeSnap: () => {},
    hasPetWindow: () => true,
    getPetWindowBounds: () => ({ x: 0, y: 0, width: 100, height: 100 }),
    getCurrentPixelSize: () => ({ width: 100, height: 100 }),
    computeDragEndBounds: (b) => b,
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
    onDragWatchdogStart: (drag) => watchdog.onDragStart(drag),
    onDragWatchdogMove: () => watchdog.onDragMove(),
    onDragWatchdogEnd: () => watchdog.disarm(),
    ...overrides,
  });

  // Bridge a hit document's outbound calls into the real IPC layer, exactly
  // like preload-hit.js does over ipcRenderer.send / invoke.
  function bridgeRenderer(target) {
    const originalPush = target.apiCalls.push.bind(target.apiCalls);
    target.apiCalls.push = (...entries) => {
      for (const entry of entries) {
        const [name, arg] = entry;
        if (name === "dragLock") ipcMain.send("drag-lock", ...entry.slice(1));
        else if (name === "dragMove") ipcMain.send("drag-move");
        else if (name === "dragEnd") ipcMain.send("drag-end", arg === true);
        else if (name === "showContextMenu") ipcMain.send("show-context-menu");
      }
      return originalPush(...entries);
    };
  }
  bridgeRenderer(renderer);

  function releaseStrandedDragLock(dragId) {
    if (!state.dragLocked) return false;
    state.dragLocked = false;
    watchdog.disarm();
    state.idlePaused = false;
    state.mouseOverPet = false;
    state.pushed += 1;
    state.pushedDragIds.push(dragId);
    if (overrides.deferForceDragRelease) delayedForceDragReleases.push(dragId);
    else renderer.apiHandlers.forceDragRelease(dragId);
    return true;
  }

  return {
    get renderer() { return renderer; },
    state,
    watchdog,
    releaseStrandedDragLock,
    // A theme reload replaces the hit window's document; main keeps its state.
    reloadHitDocument: () => {
      renderer = createRenderer();
      bridgeRenderer(renderer);
      return renderer;
    },
    flushForceDragReleases: () => {
      for (const dragId of delayedForceDragReleases.splice(0)) {
        renderer.apiHandlers.forceDragRelease(dragId);
      }
    },
    advance: (ms) => {
      time += ms;
      return watchdog.tick();
    },
  };
}

describe("stranded drag release across renderer + main (#997 / #998)", () => {
  it("a normal drag ends cleanly on both sides", () => {
    const h = createMainSide();
    h.renderer.pointerdown(100, 100);
    assert.equal(h.state.dragLocked, true, "main locks on pointerdown");
    h.renderer.pointermove(120, 120, 1);
    h.renderer.pointerup(120);
    assert.equal(h.state.dragLocked, false, "main unlocks on pointerup");
    assert.deepStrictEqual(h.renderer.locks(), [true, false]);
  });

  it("lost pointerup + continued hover releases both sides on the first buttons=0 move", () => {
    const h = createMainSide();
    h.renderer.pointerdown(100, 100);
    h.renderer.pointermove(120, 120, 1);

    // The physical gesture ends here but every DOM end signal is swallowed.
    // Hover moves keep arriving with no button pressed.
    h.renderer.pointermove(140, 140, 0);

    assert.equal(h.state.dragLocked, false, "main must release the stranded lock");
    assert.deepStrictEqual(h.renderer.locks(), [true, false], "renderer must release too");
  });

  it("a genuine long press stays locked on both sides", () => {
    const h = createMainSide();
    h.renderer.pointerdown(100, 100);
    // Held still for a long time: no moves at all, so nothing looks like an end.
    h.renderer.pointermove(101, 100, 1);
    assert.equal(h.state.dragLocked, true, "a held drag must stay locked");
    assert.deepStrictEqual(h.renderer.locks(), [true]);
    h.renderer.pointerup(101);
    assert.equal(h.state.dragLocked, false);
  });

  it("a user-invoked recovery unwinds both sides, and the next drag starts clean", () => {
    const h = createMainSide();
    h.renderer.pointerdown(100, 100);
    h.renderer.pointermove(120, 120, 1);

    assert.equal(h.releaseStrandedDragLock(), true, "recovery releases the lock");
    assert.equal(h.state.dragLocked, false);
    assert.equal(h.state.pushed, 1, "the renderer is told to drop its capture");
    assert.deepStrictEqual(h.renderer.locks(), [true, false]);

    // A later real pointerup must not double-release, and the next gesture
    // locks normally again.
    h.renderer.pointerup(120);
    assert.deepStrictEqual(h.renderer.locks(), [true, false]);
    h.renderer.pointerdown(200, 200);
    assert.equal(h.state.dragLocked, true, "a fresh drag locks again");
    h.renderer.pointerup(200);
    assert.equal(h.state.dragLocked, false);
  });

  it("a recovery with no stranded lock is a no-op for the renderer", () => {
    const h = createMainSide();
    assert.equal(h.releaseStrandedDragLock(), false);
    assert.equal(h.state.pushed, 0, "no phantom force-drag-release push");
  });

  // #1260: the context menu's modal loop swallows the closing pointerup while
  // syncHitWin() defers on the held lock, and with the input window frozen at
  // its pre-drag rect no later pointer event may reach the renderer — the
  // buttons=0 self-heal never fires and the strand is permanent. The renderer
  // must unwind the drag BEFORE the menu request leaves, so main sees the
  // release first and the menu opens with no lock held.
  it("right-click during a drag ends the drag on both sides before the menu opens", () => {
    const h = createMainSide();
    h.renderer.pointerdown(100, 100);
    h.renderer.pointermove(120, 120, 1);
    assert.equal(h.state.dragLocked, true, "the drag holds the lock");

    h.renderer.contextmenu();

    assert.equal(h.state.menuRequests, 1, "the menu still opens");
    assert.equal(
      h.state.dragLockedAtMenu, false,
      "the menu request must arrive with the lock already released",
    );
    assert.equal(h.state.dragLocked, false);
    assert.deepStrictEqual(h.renderer.locks(), [true, false]);
    assert.equal(
      h.renderer.apiCalls.filter((c) => c[0] === "dragEnd").length, 1,
      "the moved drag closes exactly once",
    );

    // Whatever the menu loop swallows afterwards cannot re-strand the pair.
    h.renderer.pointermove(140, 140, 0);
    h.renderer.pointerup(140);
    assert.deepStrictEqual(h.renderer.locks(), [true, false]);
    assert.equal(h.state.menuRequests, 1);
  });
});

describe("Windows drag watchdog across renderer + main (#1448)", () => {
  it("normal pointerup disarms the watchdog and preserves the intentional throw", () => {
    const fallIntents = [];
    const h = createMainSide({
      buttonReads: [-32768, 0],
      startGravityFall: (_onEnd, intentional) => fallIntents.push(intentional),
    });
    h.renderer.pointerdown(100, 100);
    h.renderer.pointermove(180, 90, 1);
    h.renderer.pointerup(180);

    assert.equal(h.watchdog.isArmed(), false);
    assert.equal(h.advance(500), false);
    assert.equal(h.state.pushed, 0);
    assert.deepStrictEqual(fallIntents, [true]);
  });

  it("releases a stranded mouse drag after 150ms UP grace with one plain drop and a main-side hit sync", () => {
    const fallIntents = [];
    const h = createMainSide({
      buttonReads: [-32768, 0, 0, 0],
      startGravityFall: (_onEnd, intentional) => fallIntents.push(intentional),
    });
    h.renderer.pointerdown(100, 100);
    h.renderer.pointermove(180, 90, 1);

    assert.equal(h.advance(150), false, "first UP sample starts the 150ms grace window");
    assert.equal(h.advance(149), false);
    assert.equal(h.state.pushed, 0);
    assert.equal(h.advance(1), true);

    assert.equal(h.state.dragLocked, false);
    assert.equal(h.state.pushed, 1);
    assert.equal(h.state.watchdogSyncHitWin, 1);
    assert.deepStrictEqual(fallIntents, [false]);
    assert.deepStrictEqual(h.renderer.locks(), [true, false]);

    h.renderer.pointerup(180);
    assert.strictEqual(h.renderer.apiCalls.filter((c) => c[0] === "dragEnd").length, 1);
    assert.deepStrictEqual(fallIntents, [false]);
  });

  it("carries the hit window's drag id through the watchdog to the renderer's forced release", () => {
    const h = createMainSide({ buttonReads: [-32768, 0, 0, 0] });
    h.renderer.pointerdown(100, 100);
    const dragId = h.renderer.lastDragId();
    h.renderer.pointermove(120, 120, 1);
    assert.equal(h.watchdog.isArmed(), true);

    h.advance(150);
    assert.equal(h.advance(150), true);

    assert.deepStrictEqual(h.state.pushedDragIds, [dragId]);
    assert.deepStrictEqual(h.renderer.locks(), [true, false],
      "the forced release ends the drag in the renderer");
  });

  it("a theme reload mid-drag keeps the watchdog able to release the stranded lock (#1486)", () => {
    // The reload swallows the closing pointerup while main keeps the lock, so
    // only the watchdog can still recover; the new document is not dragging
    // and ignores the release meant for the old document's drag id.
    const h = createMainSide({ buttonReads: [-32768, 0, 0, 0] });
    h.renderer.pointerdown(100, 100);
    const dragId = h.renderer.lastDragId();
    h.renderer.pointermove(180, 90, 1);
    assert.equal(h.watchdog.isArmed(), true);

    const reloaded = h.reloadHitDocument();
    assert.equal(h.state.dragLocked, true, "a theme reload does not release the lock itself");
    assert.equal(h.watchdog.isArmed(), true);

    h.advance(150);
    assert.equal(h.advance(150), true);

    assert.equal(h.state.dragLocked, false);
    assert.equal(h.state.pushed, 1);
    assert.deepStrictEqual(h.state.pushedDragIds, [dragId]);
    assert.deepStrictEqual(reloaded.locks(), []);
  });

  for (const pointerType of ["touch", "pen", undefined]) {
    it(`does not arm for pointerType=${String(pointerType)}`, () => {
      const h = createMainSide({ buttonReads: [-32768] });
      h.renderer.pointerdown(100, 100, { pointerType });

      assert.equal(h.watchdog.isArmed(), false);
      assert.equal(h.advance(500), false);
      assert.equal(h.state.dragLocked, true);
      assert.equal(h.state.pushed, 0);
    });
  }

  it("does not arm when the initial primary-button read is UP", () => {
    const h = createMainSide({ buttonReads: [0] });
    h.renderer.pointerdown();

    assert.equal(h.watchdog.isArmed(), false);
    assert.equal(h.advance(500), false);
    assert.equal(h.state.dragLocked, true);
    assert.equal(h.state.pushed, 0);
  });

  it("does not cut a new drag started immediately after a watchdog release", () => {
    const h = createMainSide({ buttonReads: [-32768, 0, 0, 0, -32768, 0] });
    h.renderer.pointerdown(100, 100);
    h.advance(0);
    assert.equal(h.advance(150), true);
    assert.equal(h.state.pushed, 1);

    h.renderer.pointerdown(200, 200);
    assert.equal(h.watchdog.isArmed(), true);
    assert.equal(h.advance(500), false, "the new drag needs its own fresh UP grace window");
    assert.equal(h.state.dragLocked, true);
    assert.equal(h.state.pushed, 1);
  });

  it("finishes drag A before press B while watchdog force-drag-release(A) is delayed", () => {
    const fallIntents = [];
    const h = createMainSide({
      deferForceDragRelease: true,
      buttonReads: [-32768, 0, 0, 0],
      startGravityFall: (_onEnd, intentional) => fallIntents.push(intentional),
    });
    h.renderer.pointerdown(100, 100);
    const dragIdA = h.renderer.lastDragId();
    h.renderer.pointermove(180, 90, 1);
    assert.equal(h.advance(150), false);
    assert.equal(h.advance(150), true);
    assert.equal(h.state.dragLocked, false, "main releases before the async renderer message arrives");
    assert.deepEqual(h.renderer.locks(), [true]);

    const pressBAt = h.renderer.apiCalls.length;
    h.renderer.pointerdown(200, 200);
    assert.deepEqual(h.renderer.apiCalls.slice(pressBAt), [
      ["dragLock", false, undefined, dragIdA, undefined],
      ["dragEnd", false],
      ["endDragReaction"],
      ["dragLock", true, "mouse", dragIdA + 1],
    ]);
    assert.equal(h.state.dragLocked, true);

    h.flushForceDragReleases();
    assert.equal(h.state.dragLocked, true, "stale release(A) must not interrupt drag B");
    h.renderer.pointerup(200);
    assert.equal(h.state.dragLocked, false);
    assert.deepEqual(fallIntents, [false]);
    assert.equal(h.renderer.apiCalls.filter((c) => c[0] === "revealSessionHud").length, 1);
    assert.equal(h.renderer.apiCalls.filter((c) => c[0] === "showDashboard").length, 0);
  });

  it("swallows late Ctrl+pointerup when buttons=0 precedes delayed watchdog release", () => {
    const h = createMainSide({ deferForceDragRelease: true });
    h.renderer.pointerdown(100, 100);
    h.advance(0);
    assert.equal(h.advance(150), true);
    assert.equal(h.state.dragLocked, false);
    assert.deepEqual(h.renderer.locks(), [true]);

    h.renderer.pointermove(100, 100, 0);
    h.flushForceDragReleases();
    h.renderer.apiCalls.length = 0;

    h.renderer.pointerup(100, { ctrlKey: true });
    assert.deepEqual([...h.renderer.apiCalls], []);

    h.renderer.pointerdown(200, 200);
    h.renderer.pointerup(200);
    assert.equal(h.renderer.apiCalls.filter((c) => c[0] === "revealSessionHud").length, 1);
    assert.equal(h.renderer.apiCalls.filter((c) => c[0] === "showDashboard").length, 0);
  });

  it("ignores stale force-drag-release(dragIdA) after drag B starts", () => {
    const h = createMainSide();
    h.renderer.pointerdown(100, 100);
    const dragIdA = h.renderer.lastDragId();
    h.releaseStrandedDragLock(dragIdA);
    h.renderer.pointerdown(200, 200);

    h.renderer.apiHandlers.forceDragRelease(dragIdA);

    assert.equal(h.state.dragLocked, true);
    assert.deepStrictEqual(h.renderer.locks(), [true, false, true]);
    h.renderer.pointerup(200);
    assert.equal(h.state.dragLocked, false);
  });

  it("swallows a forced sub-threshold press's late Ctrl+pointerup, then allows the next real click", () => {
    const h = createMainSide({ buttonReads: [-32768, 0, 0, 0] });
    h.renderer.pointerdown(100, 100);
    h.advance(0);
    assert.equal(h.advance(150), true);
    h.renderer.apiCalls.length = 0;

    h.renderer.pointerup(100, { pointerId: undefined, ctrlKey: true });
    assert.deepStrictEqual([...h.renderer.apiCalls], []);

    h.renderer.pointerdown(200, 200);
    h.renderer.pointerup(200);
    assert.strictEqual(h.renderer.apiCalls.filter((c) => c[0] === "revealSessionHud").length, 1);
    assert.strictEqual(h.renderer.apiCalls.filter((c) => c[0] === "showDashboard").length, 0);
  });
});

// Gravity measures the throw only when the drag end reaches main as an
// intentional release; an interrupted drag must arrive as a plain drop.
describe("gravity throw only on an intentional release, across renderer + main", () => {
  function createGravitySide() {
    const fallIntents = [];
    const h = createMainSide({
      startGravityFall: (_onEnd, intentional) => fallIntents.push(intentional),
    });
    return { h, fallIntents };
  }

  it("letting go of the button reaches the fall as an intentional release", () => {
    const { h, fallIntents } = createGravitySide();
    h.renderer.pointerdown(100, 100);
    h.renderer.pointermove(180, 90, 1);
    h.renderer.pointerup(180);
    assert.deepStrictEqual(fallIntents, [true]);
  });

  it("the context menu opened mid-drag reaches the fall as a plain drop", () => {
    const { h, fallIntents } = createGravitySide();
    h.renderer.pointerdown(100, 100);
    h.renderer.pointermove(180, 90, 1);
    h.renderer.contextmenu();
    h.renderer.pointerup(180);
    assert.equal(h.state.menuRequests, 1);
    assert.deepStrictEqual(fallIntents, [false]);
  });

  it("a recovery or a swallowed pointerup mid-drag reaches the fall as a plain drop", () => {
    const recovered = createGravitySide();
    recovered.h.renderer.pointerdown(100, 100);
    recovered.h.renderer.pointermove(180, 90, 1);
    recovered.h.releaseStrandedDragLock();
    assert.deepStrictEqual(recovered.fallIntents, [false]);

    const swallowed = createGravitySide();
    swallowed.h.renderer.pointerdown(100, 100);
    swallowed.h.renderer.pointermove(180, 90, 1);
    swallowed.h.renderer.pointermove(200, 90, 0);
    assert.deepStrictEqual(swallowed.fallIntents, [false]);
  });
});
