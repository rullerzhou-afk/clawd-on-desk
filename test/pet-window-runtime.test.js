"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const createPetWindowRuntime = require("../src/pet-window-runtime");
const { registerPetInteractionIpc } = require("../src/pet-interaction-ipc");

const SRC_DIR = path.join(__dirname, "..", "src");

function makeWindow(bounds = { x: 10, y: 20, width: 100, height: 100 }) {
  const calls = [];
  const listeners = new Map();
  const win = {
    calls,
    bounds: { ...bounds },
    destroyed: false,
    visible: true,
    webContents: {
      destroyed: false,
      on: (event, cb) => listeners.set(event, cb),
      reload: () => calls.push(["reload"]),
      isDestroyed() { return this.destroyed; },
    },
    isDestroyed: () => win.destroyed,
    isVisible: () => win.visible,
    getBounds: () => ({ ...win.bounds }),
    setBounds: (next) => {
      calls.push(["setBounds", next]);
      win.bounds = { ...next };
    },
    setShape: (shape) => calls.push(["setShape", shape]),
    setIgnoreMouseEvents: (value) => calls.push(["setIgnoreMouseEvents", value]),
    setAlwaysOnTop: (...args) => calls.push(["setAlwaysOnTop", ...args]),
    setVisibleOnAllWorkspaces: (...args) => calls.push(["setVisibleOnAllWorkspaces", ...args]),
    setFocusable: (value) => calls.push(["setFocusable", value]),
    setOpacity: (value) => calls.push(["setOpacity", value]),
    showInactive: () => calls.push(["showInactive"]),
    hide: () => calls.push(["hide"]),
    loadFile: (file) => calls.push(["loadFile", file]),
    on: (event, cb) => listeners.set(event, cb),
    emit: (event, ...args) => listeners.get(event)?.(...args),
  };
  return win;
}

function makeBrowserWindow(instances) {
  return function FakeBrowserWindow(options) {
    const win = makeWindow({
      x: options.x,
      y: options.y,
      width: options.width,
      height: options.height,
    });
    win.options = options;
    instances.push(win);
    return win;
  };
}

// Issue #690's reconcile machinery (§4.3.9-13) schedules real setTimeout-based
// debounce/sweep timers using PRODUCTION constants (RECONCILE_QUIET_MS=100 /
// SETTLE_MS=400 / HIT_QUIET_MS=250) — shrinking the thresholds to make tests
// fast would only prove the shrunk thresholds work, not production timing.
// This fake clock instead supplies now()/setTimeout()/clearTimeout() together
// so `advance(ms)` deterministically fires whatever timers become due, in due
// -time order, without any real sleep. Firing a timer can itself schedule new
// timers within the same advance window (e.g. a settle sweep re-arming
// itself) — the loop keeps consuming newly-due timers until none remain
// before the target time, then lands the clock exactly on target.
function createFakeClock(startAt = 0) {
  let current = startAt;
  let seq = 0;
  const timers = [];
  return {
    now: () => current,
    setTimeout: (fn, delay) => {
      const id = ++seq;
      const due = current + (Number.isFinite(delay) ? delay : 0);
      timers.push({ id, due, fn, cancelled: false, fired: false });
      return id;
    },
    clearTimeout: (id) => {
      const t = timers.find((entry) => entry.id === id);
      if (t) t.cancelled = true;
    },
    advance(ms) {
      const target = current + (Number.isFinite(ms) ? ms : 0);
      for (;;) {
        const due = timers
          .filter((t) => !t.cancelled && !t.fired && t.due <= target)
          .sort((a, b) => a.due - b.due || a.id - b.id);
        if (due.length === 0) break;
        const next = due[0];
        next.fired = true;
        current = next.due;
        next.fn();
      }
      current = target;
    },
    pendingCount() {
      return timers.filter((t) => !t.cancelled && !t.fired).length;
    },
  };
}

function createRuntime(overrides = {}) {
  const calls = [];
  let renderWin = overrides.renderWin || makeWindow();
  let hitWin = overrides.hitWin || makeWindow();
  const displays = overrides.displays || [{
    id: 1,
    bounds: { x: 0, y: 0, width: 1000, height: 800 },
    workArea: { x: 0, y: 0, width: 1000, height: 760 },
  }];
  const runtime = createPetWindowRuntime({
    screen: {
      getAllDisplays: () => (
        typeof overrides.getAllDisplays === "function"
          ? overrides.getAllDisplays()
          : displays
      ),
      getCursorScreenPoint: () => (
        typeof overrides.cursor === "function"
          ? overrides.cursor()
          : (overrides.cursor || { x: 100, y: 100 })
      ),
      getDisplayNearestPoint: (point) => (
        typeof overrides.getDisplayNearestPoint === "function"
          ? overrides.getDisplayNearestPoint(point)
          : displays[0]
      ),
      getPrimaryDisplay: () => (
        typeof overrides.getPrimaryDisplay === "function"
          ? overrides.getPrimaryDisplay()
          : displays[0]
      ),
    },
    isWin: overrides.isWin ?? true,
    isMac: overrides.isMac ?? false,
    isLinux: overrides.isLinux ?? false,
    windowsHitWindowFocusable: overrides.windowsHitWindowFocusable ?? false,
    linuxWindowType: "toolbar",
    topmostLevel: "pop-up-menu",
    getRenderWindow: () => renderWin,
    getHitWindow: () => hitWin,
    getSettingsWindow: () => overrides.settingsWindow || null,
    getActiveTheme: () => overrides.theme || null,
    getCurrentState: () => "idle",
    getCurrentSvg: () => "idle.svg",
    getCurrentHitBox: () => overrides.hitBox || null,
    getMiniMode: () => overrides.miniMode || false,
    getMiniTransitioning: () => typeof overrides.miniTransitioning === "function"
      ? overrides.miniTransitioning() : (overrides.miniTransitioning || false),
    getMiniContainedSeam: () => overrides.miniContainedSeam || null,
    getMiniPeekOffset: () => 0,
    getCurrentPixelSize: () => overrides.currentPixelSize || { width: 100, height: 100 },
    getEffectiveCurrentPixelSize: overrides.getEffectiveCurrentPixelSize || (() => overrides.effectivePixelSize || { width: 100, height: 100 }),
    getAllowEdgePinning: () => overrides.allowEdgePinning || false,
    getPrimaryWorkAreaSafe: () => (
      typeof overrides.getPrimaryWorkAreaSafe === "function"
        ? overrides.getPrimaryWorkAreaSafe()
        : displays[0].workArea
    ),
    getNearestWorkArea: (x, y) => (
      typeof overrides.getNearestWorkArea === "function"
        ? overrides.getNearestWorkArea(x, y)
        : displays[0].workArea
    ),
    sendToRenderer: (...args) => calls.push(["sendToRenderer", ...args]),
    keepOutOfTaskbar: (win) => calls.push(["keepOutOfTaskbar", win]),
    repositionSessionHud: () => calls.push(["repositionSessionHud"]),
    repositionAnchoredSurfaces: () => calls.push(["repositionAnchoredSurfaces"]),
    repositionFloatingBubbles: () => calls.push(["repositionFloatingBubbles"]),
    showFloatingSurfacesForPet: () => calls.push(["showFloatingSurfacesForPet"]),
    hideFloatingSurfacesForPet: () => calls.push(["hideFloatingSurfacesForPet"]),
    setFloatingSurfacesFullscreenSuppressed: (suppressed) => (
      calls.push(["setFloatingSurfacesFullscreenSuppressed", suppressed])
    ),
    syncSessionHudVisibilityAndBubbles: () => calls.push(["syncSessionHudVisibilityAndBubbles"]),
    syncPermissionShortcuts: () => calls.push(["syncPermissionShortcuts"]),
    buildTrayMenu: () => calls.push(["buildTrayMenu"]),
    buildContextMenu: () => calls.push(["buildContextMenu"]),
    reapplyMacVisibility: () => calls.push(["reapplyMacVisibility"]),
    ...(overrides.syncImeEditingPetDodge
      ? { syncImeEditingPetDodge: overrides.syncImeEditingPetDodge }
      : {}),
    reassertWinTopmost: (...args) => calls.push(["reassertWinTopmost", ...args]),
    scheduleHwndRecovery: () => calls.push(["scheduleHwndRecovery"]),
    ...(overrides.getAlwaysOnTop ? { getAlwaysOnTop: overrides.getAlwaysOnTop } : {}),
    ...(overrides.cloakInspector ? { cloakInspector: overrides.cloakInspector } : {}),
    ...(overrides.noteManualPetShow ? { noteManualPetShow: overrides.noteManualPetShow } : {}),
    ...(overrides.isMiniAnimating ? { isMiniAnimating: overrides.isMiniAnimating } : {}),
    ...(overrides.isRoamAnimating ? { isRoamAnimating: overrides.isRoamAnimating } : {}),
    ...(overrides.isEdgeVirtualizationDisabled
      ? { isEdgeVirtualizationDisabled: overrides.isEdgeVirtualizationDisabled }
      : {}),
    ...(overrides.now ? { now: overrides.now } : {}),
    ...(overrides.edgeLog ? { edgeLog: overrides.edgeLog } : {}),
    ...(overrides.onStrandedDragLockReleased
      ? { onStrandedDragLockReleased: overrides.onStrandedDragLockReleased }
      : {}),
    isNearWorkAreaEdge: () => overrides.nearEdge || false,
    flushRuntimeStateToPrefs: () => calls.push(["flushRuntimeStateToPrefs"]),
    handleMiniDisplayChange: () => calls.push(["handleMiniDisplayChange"]),
    notifyMiniTopologyChangedDuringTransition: overrides.notifyMiniTopologyChangedDuringTransition,
    crashReloadLimit: overrides.crashReloadLimit,
    crashReloadWindowMs: overrides.crashReloadWindowMs,
    crashReloadLog: overrides.crashReloadLog,
    // A fake clock (createFakeClock() below) supplies now/setTimeout/
    // clearTimeout TOGETHER so reconcile's timers advance deterministically
    // with simulated time instead of a real sleep — placed last so it wins
    // over the plain overrides.now spread above for tests that need it.
    ...(overrides.clock
      ? { now: overrides.clock.now, setTimeout: overrides.clock.setTimeout, clearTimeout: overrides.clock.clearTimeout }
      : { now: overrides.now }),
  });
  return {
    runtime,
    calls,
    get renderWin() { return renderWin; },
    get hitWin() { return hitWin; },
    setRenderWin: (win) => { renderWin = win; },
    setHitWin: (win) => { hitWin = win; },
  };
}

describe("display reconnect placement (#118)", () => {
  const { findNearestWorkArea } = require("../src/work-area");
  function display(id, x, width = 1000) {
    const workArea = { x, y: 0, width, height: 800 };
    return { id, workArea, bounds: { ...workArea } };
  }
  const a = display(1, 0);
  const b = display(2, 1000);
  const c = display(3, 2000);
  const start = { x: 2230, y: 100, width: 100, height: 100 };

  function setup(overrides = {}) {
    let online = [a, b, c];
    const cursor = { x: 100, y: 100 };
    const h = createRuntime({
      renderWin: makeWindow(start),
      clock: createFakeClock(),
      getAllDisplays: () => online,
      getPrimaryDisplay: () => a,
      getPrimaryWorkAreaSafe: () => a.workArea,
      getDisplayNearestPoint: ({ x, y }) => {
        const wa = findNearestWorkArea(online, a.workArea, x, y);
        return online.find((d) => d.workArea === wa);
      },
      getNearestWorkArea: (x, y) => findNearestWorkArea(online, a.workArea, x, y),
      cursor: () => ({ ...cursor }),
      ...overrides,
    });
    // createRenderWindow() adopts the window's initial bounds; the fake
    // render window here needs the same write for the placement snapshot.
    h.runtime.applyPetWindowBounds(h.runtime.getPetWindowBounds());
    h.calls.length = 0;
    return {
      ...h, cursor,
      unplug(d) {
        online = online.filter((item) => item.id !== d.id);
        h.runtime.handleDisplayRemoved(d);
      },
      plug(d) {
        online = [...online, d];
        return h.runtime.handleDisplayAdded(d);
      },
    };
  }

  it("restores the first displaced position after cascading removals and ignores other displays", () => {
    const h = setup();
    h.unplug(c);
    assert.equal(h.runtime.getPetWindowBounds().x, 1925);
    h.unplug(b);
    assert.equal(h.runtime.getPetWindowBounds().x, 925);
    h.plug(b);
    assert.equal(h.runtime.getPetWindowBounds().x, 925);
    h.plug(c);
    assert.deepEqual(h.runtime.getPetWindowBounds(), start);
    assert.equal(h.calls.filter(([name]) => name === "flushRuntimeStateToPrefs").length, 1);
  });

  it("restores when macOS drops two displays at once and reports the pet-less one first", () => {
    let online = [a, b, c];
    const nearest = (x, y) => findNearestWorkArea(online, a.workArea, x, y);
    const h = setup({
      getAllDisplays: () => online,
      getNearestWorkArea: nearest,
      getDisplayNearestPoint: ({ x, y }) => online.find((d) => d.workArea === nearest(x, y)),
    });
    online = [a]; // both are already gone when the first event is delivered
    h.runtime.handleDisplayRemoved(b);
    h.runtime.handleDisplayRemoved(c);
    online = [a, c];
    h.runtime.handleDisplayAdded(c);
    online = [a, b, c];
    h.runtime.handleDisplayAdded(b);
    assert.deepEqual(h.runtime.getPetWindowBounds(), start);
  });

  it("does not remember a removal that left the pet in place", () => {
    const h = setup();
    h.unplug(b);
    assert.deepEqual(h.runtime.getPetWindowBounds(), start);
    h.plug(b);
    assert.deepEqual(h.runtime.getPetWindowBounds(), start);
    assert.ok(!h.calls.some(([name]) => name === "flushRuntimeStateToPrefs"));
  });

  it("restores relative to the reconnected work area using its current size and visual clamp", () => {
    const h = setup({
      renderWin: makeWindow({ ...start, x: 2925 }),
      getEffectiveCurrentPixelSize: (area) => {
        const side = area?.width === 600 ? 160 : 100;
        return { width: side, height: side };
      },
    });
    h.unplug(c);
    const moved = display(c.id, -600, 600);
    h.plug(moved);
    assert.deepEqual(h.runtime.getPetWindowBounds(), { x: -120, y: start.y, width: 160, height: 160 });
  });

  it("preserves a partially offscreen position at the visual clamp limit", () => {
    const h = setup({ renderWin: makeWindow({ ...start, x: 2925 }) });
    h.unplug(c);
    h.plug(c);
    assert.equal(h.runtime.getPetWindowBounds().x, 2925);
  });

  for (const action of ["drag", "primary", "send"]) {
    it("cancels pending restoration after a manual " + action, () => {
      const h = setup();
      h.unplug(c);
      if (action === "drag") {
        h.runtime.setDragLocked(true);
        h.runtime.beginDragSnapshot();
        h.cursor.x -= 80;
        h.runtime.moveWindowForDrag();
        h.runtime.setDragLocked(false);
        h.runtime.clearDragSnapshot();
      } else if (action === "primary") {
        h.runtime.bringPetToPrimaryDisplay();
      } else {
        h.runtime.applyPetWindowBounds({ ...start, x: 230 }, { manualPlacement: true });
      }
      const chosen = h.runtime.getPetWindowBounds();
      h.plug(c);
      assert.deepEqual(h.runtime.getPetWindowBounds(), chosen);
    });
  }

  it("does not treat a click without movement as a manual position change", () => {
    const h = setup();
    h.unplug(c);
    h.runtime.setDragLocked(true);
    h.runtime.beginDragSnapshot();
    h.runtime.setDragLocked(false);
    h.runtime.clearDragSnapshot();
    h.plug(c);
    assert.deepEqual(h.runtime.getPetWindowBounds(), start);
  });

  it("never restores to a different display that takes the original screen's place", () => {
    const h = setup();
    h.unplug(c);
    const current = h.runtime.getPetWindowBounds();
    const replacement = display(4, c.workArea.x);
    h.plug(replacement);
    assert.deepEqual(h.runtime.getPetWindowBounds(), current);
    h.unplug(replacement);
    h.plug(c);
    assert.deepEqual(h.runtime.getPetWindowBounds(), start);
  });

  it("keeps mini animation in control when the original display reconnects", () => {
    let transitioning = false;
    let deferred = 0;
    const h = setup({
      miniTransitioning: () => transitioning,
      notifyMiniTopologyChangedDuringTransition: () => { deferred++; },
    });
    h.unplug(c);
    const current = h.runtime.getPetWindowBounds();
    transitioning = true;
    h.plug(c);
    assert.equal(deferred, 1);
    assert.deepEqual(h.runtime.getPetWindowBounds(), current);
  });

  // The Mac setup from the PR #1478 review: the external primary on the left,
  // the laptop screen to its right. Unplugging the external screen makes the
  // laptop the primary and shifts its coordinates to the origin.
  const external = {
    id: 2,
    bounds: { x: 0, y: 0, width: 3440, height: 1440 },
    workArea: { x: 0, y: 30, width: 3440, height: 1268 },
  };
  const laptop = {
    id: 1,
    bounds: { x: 3440, y: 333, width: 1710, height: 1107 },
    workArea: { x: 3440, y: 367, width: 1710, height: 1073 },
  };
  const laptopAlone = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1710, height: 1107 },
    workArea: { x: 0, y: 34, width: 1710, height: 931 },
  };
  const externalReconnectedRight = {
    id: 2,
    bounds: { x: 1710, y: 0, width: 1920, height: 1080 },
    workArea: { x: 1710, y: 30, width: 1920, height: 908 },
  };

  function setupMac(start, overrides = {}) {
    let online = [external, laptop];
    const primary = () => online.find((d) => d.id === external.id) || online[0];
    const clock = createFakeClock();
    const cursor = { x: start.x + 50, y: start.y + 50 };
    const h = createRuntime({
      isWin: false,
      isMac: true,
      renderWin: makeWindow(start),
      clock,
      getAllDisplays: () => online,
      getPrimaryDisplay: () => primary(),
      getPrimaryWorkAreaSafe: () => primary().workArea,
      getDisplayNearestPoint: ({ x, y }) => {
        const wa = findNearestWorkArea(online, primary().workArea, x, y);
        return online.find((d) => d.workArea === wa);
      },
      getNearestWorkArea: (x, y) => findNearestWorkArea(online, primary().workArea, x, y),
      cursor: () => ({ ...cursor }),
      ...overrides,
    });
    h.runtime.applyPetWindowBounds(h.runtime.getPetWindowBounds());
    h.calls.length = 0;
    return {
      ...h, clock, cursor,
      setOnline(...displays) { online = displays; },
    };
  }

  const onExternal = { x: 344, y: 474, width: 100, height: 100 };
  const flushes = (h) => h.calls.filter(([name]) => name === "flushRuntimeStateToPrefs").length;

  it("restores after the primary display left and the surviving screen shifted to the origin", () => {
    const h = setupMac(onExternal);
    h.setOnline(laptopAlone);
    h.runtime.handleDisplayRemoved(external);
    // (344,474) also fits the shifted laptop screen, so the pet never moved.
    assert.deepEqual(h.runtime.getPetWindowBounds(), onExternal);
    h.setOnline(externalReconnectedRight, laptop);
    assert.equal(h.runtime.handleDisplayAdded(externalReconnectedRight), true);
    assert.deepEqual(h.runtime.getPetWindowBounds(), { x: 2054, y: 474, width: 100, height: 100 });
    assert.equal(flushes(h), 1);
  });

  it("restores to the original position when the primary display returns as it was", () => {
    const h = setupMac(onExternal);
    h.setOnline(laptopAlone);
    h.runtime.handleDisplayRemoved(external);
    h.setOnline(external, laptop);
    assert.equal(h.runtime.handleDisplayAdded(external), true);
    assert.deepEqual(h.runtime.getPetWindowBounds(), onExternal);
    assert.equal(flushes(h), 1);
  });

  // A pet on the laptop screen keeps its offset into that screen when the
  // unplug re-roots it at the origin, and again when the replug shifts it back.
  const onLaptop = { x: 3953, y: 689, width: 100, height: 100 };
  const onLaptopAlone = { x: 513, y: 356, width: 100, height: 100 };

  it("follows the surviving display's shifted origin on unplug and back on replug", () => {
    const h = setupMac(onLaptop);
    h.setOnline(laptopAlone);
    assert.equal(h.runtime.handleDisplayRemoved(external), true);
    assert.deepEqual(h.runtime.getPetWindowBounds(), onLaptopAlone);
    h.setOnline(external, laptop);
    assert.equal(h.runtime.handleDisplayAdded(external), true);
    assert.deepEqual(h.runtime.getPetWindowBounds(), onLaptop);
    assert.equal(flushes(h), 0);
  });

  it("follows the shifted origin after a rebase onto a system-moved window", () => {
    const h = setupMac(onLaptop);
    h.setOnline(laptopAlone);
    h.runtime.handleDisplayRemoved(external);
    rebaseToNative(h, { x: 513, y: 1022, width: 100, height: 100 });
    h.setOnline(external, laptop);
    assert.equal(h.runtime.handleDisplayAdded(external), true);
    assert.deepEqual(h.runtime.getPetWindowBounds(), onLaptop);
    assert.equal(flushes(h), 0);
  });

  it("does not follow when the display's origin did not change", () => {
    const h = setupMac(onLaptop);
    assert.equal(h.runtime.handleDisplayMetricsChanged(), false);
    assert.deepEqual(h.runtime.getPetWindowBounds(), onLaptop);
  });

  // A Dock or menu bar auto-hide reshapes the workArea while the display
  // itself stays put; that must stay a plain reflow.
  for (const workArea of [
    { x: 0, y: 0, width: 3440, height: 1298 },
    { x: 80, y: 30, width: 3360, height: 1268 },
  ]) {
    it(`does not follow a workArea-only change to ${JSON.stringify(workArea)}`, () => {
      const h = setupMac(onExternal);
      const reshaped = { ...external, workArea };
      h.setOnline(reshaped, laptop);
      assert.equal(h.runtime.handleDisplayMetricsChanged(), false);
      assert.deepEqual(h.runtime.getPetWindowBounds(), onExternal);
    });
  }

  it("clamps to the screen edge on other platforms instead of following", () => {
    const h = setupMac(onLaptop, { isMac: false });
    h.setOnline(laptopAlone);
    assert.equal(h.runtime.handleDisplayRemoved(external), false);
    assert.deepEqual(h.runtime.getPetWindowBounds(), { x: 1635, y: onLaptop.y, width: 100, height: 100 });
  });

  for (const kind of ["drag", "roam", "preview"]) {
    it(`does not follow during ${kind}`, () => {
      let active = false;
      const h = setupMac(onLaptop, { isRoamAnimating: () => active && kind === "roam" });
      h.setOnline(laptopAlone);
      active = true;
      if (kind === "drag") h.runtime.setDragLocked(true);
      if (kind === "preview") h.runtime.beginSettingsSizePreviewProtection();
      assert.equal(h.runtime.handleDisplayRemoved(external), false);
      assert.equal(h.runtime.getPetWindowBounds().x, 1635);
      active = false;
      h.runtime.setDragLocked(false);
      h.runtime.endSettingsSizePreviewProtection();
    });
  }

  it("does not follow again once the topology has settled after a follow", () => {
    const h = setupMac(onLaptop);
    h.setOnline(laptopAlone);
    assert.equal(h.runtime.handleDisplayRemoved(external), true);
    assert.equal(h.runtime.handleDisplayMetricsChanged(), false);
    assert.deepEqual(h.runtime.getPetWindowBounds(), onLaptopAlone);
  });

  // A native move that has rested past NATIVE_PLACEMENT_SETTLE_MS (e.g. made
  // through the OS long ago) is the user's placement by the next topology
  // event; the stale lastPlacement it replaced must not pull the pet back.
  const settleNativeMove = (h, bounds) => {
    rebaseToNative(h, bounds);
    h.clock.advance(2001);
  };

  it("keeps a settled native move when the display it left is rearranged", () => {
    const h = setupMac(onLaptop);
    settleNativeMove(h, onExternal);
    h.setOnline(
      external,
      { ...laptop, bounds: { ...laptop.bounds, y: 100 }, workArea: { ...laptop.workArea, y: 134 } }
    );
    assert.equal(h.runtime.handleDisplayMetricsChanged(), false);
    assert.deepEqual(h.runtime.getPetWindowBounds(), onExternal);
  });

  it("does not record the display a settled native move left", () => {
    const h = setupMac(onLaptop);
    settleNativeMove(h, onExternal);
    h.setOnline(external);
    h.runtime.handleDisplayRemoved(laptop);
    h.setOnline(external, laptop);
    assert.equal(h.runtime.handleDisplayAdded(laptop), false);
    assert.deepEqual(h.runtime.getPetWindowBounds(), onExternal);
    assert.equal(flushes(h), 0);
  });

  it("drops a native move the user replaced with their own placement", () => {
    const h = setupMac(onLaptop);
    rebaseToNative(h, onExternal);
    h.runtime.applyPetWindowBounds(onLaptop, { manualPlacement: true });
    h.clock.advance(2001);
    h.setOnline(laptopAlone);
    assert.equal(h.runtime.handleDisplayRemoved(external), true);
    assert.deepEqual(h.runtime.getPetWindowBounds(), onLaptopAlone);
  });

  it("does not remember a removal of a display the pet was not on", () => {
    const start = { x: 3840, y: 467, width: 100, height: 100 };
    const h = setupMac(start);
    h.setOnline(laptopAlone);
    h.runtime.handleDisplayRemoved(external);
    assert.deepEqual(h.runtime.getPetWindowBounds(), { x: 400, y: 134, width: 100, height: 100 });
    h.setOnline(external, laptop);
    assert.equal(h.runtime.handleDisplayAdded(external), true);
    assert.deepEqual(h.runtime.getPetWindowBounds(), start);
    assert.ok(!h.calls.some(([name]) => name === "flushRuntimeStateToPrefs"));
  });

  // macOS moves the native window before Electron reports the display change,
  // so reconcile may rebase the logical bounds onto that position first.
  function rebaseToNative(h, bounds) {
    wireNativeGeometryListeners(h);
    h.clock.advance(500);
    h.renderWin.bounds = { ...bounds };
    h.renderWin.emit("move");
    h.clock.advance(200);
    assert.deepEqual(h.runtime.getPetWindowBounds(), bounds);
  }

  it("restores the user's position after a rebase onto a system-moved window", () => {
    const h = setupMac(onExternal);
    rebaseToNative(h, { x: 344, y: 141, width: 100, height: 100 });
    h.setOnline(laptopAlone);
    h.runtime.handleDisplayRemoved(external);
    h.setOnline(externalReconnectedRight, laptop);
    assert.equal(h.runtime.handleDisplayAdded(externalReconnectedRight), true);
    assert.deepEqual(h.runtime.getPetWindowBounds(), { x: 2054, y: 474, width: 100, height: 100 });
    assert.equal(flushes(h), 1);
  });

  it("follows the surviving display back to the user's placement after a rebase, without keeping a restore record", () => {
    const start = { x: 3840, y: 467, width: 100, height: 100 };
    const h = setupMac(start);
    rebaseToNative(h, { x: 3840, y: 500, width: 100, height: 100 });
    h.setOnline(laptopAlone);
    h.runtime.handleDisplayRemoved(external);
    assert.deepEqual(h.runtime.getPetWindowBounds(), { x: 400, y: 134, width: 100, height: 100 });
    h.setOnline(external, laptop);
    // The rebase never became lastPlacement, so the pet returns to where the
    // user put it, not to the system-moved position.
    assert.equal(h.runtime.handleDisplayAdded(external), true);
    assert.deepEqual(h.runtime.getPetWindowBounds(), start);
    assert.ok(!h.calls.some(([name]) => name === "flushRuntimeStateToPrefs"));
  });

  it("keeps a pending restore when a manual placement writes the unchanged position", () => {
    const h = setupMac(onExternal);
    h.setOnline(laptopAlone);
    h.runtime.handleDisplayRemoved(external);
    const current = h.runtime.getPetWindowBounds();
    h.runtime.applyPetWindowBounds(current, { manualPlacement: true });
    h.setOnline(externalReconnectedRight, laptop);
    assert.equal(h.runtime.handleDisplayAdded(externalReconnectedRight), true);
    assert.deepEqual(h.runtime.getPetWindowBounds(), { x: 2054, y: 474, width: 100, height: 100 });
    assert.equal(flushes(h), 1);
  });

  it("cancels a pending restore when a manual placement moves the pet", () => {
    const h = setupMac(onExternal);
    h.setOnline(laptopAlone);
    h.runtime.handleDisplayRemoved(external);
    const chosen = { ...h.runtime.getPetWindowBounds(), x: 244 };
    h.runtime.applyPetWindowBounds(chosen, { manualPlacement: true });
    h.setOnline(externalReconnectedRight, laptop);
    // Not the restore branch: the pet follows the laptop screen back to the
    // manual position's offset, and no restore was flushed to prefs.
    assert.equal(h.runtime.handleDisplayAdded(externalReconnectedRight), true);
    assert.deepEqual(h.runtime.getPetWindowBounds(), { x: 3684, y: 807, width: 100, height: 100 });
    assert.notEqual(h.runtime.getPetWindowBounds().x, 2054);
    assert.ok(!h.calls.some(([name]) => name === "flushRuntimeStateToPrefs"));
  });

  it("cancels a pending restore when a quick Windows drop fills in an unsampled move", () => {
    const h = setup();
    h.unplug(c);
    h.runtime.setDragLocked(true);
    h.runtime.beginDragSnapshot();
    h.runtime.setDragLocked(false, { x: 44, y: 16 });
    h.runtime.clearDragSnapshot();
    assert.equal(h.plug(c), false);
    assert.ok(!h.calls.some(([name]) => name === "flushRuntimeStateToPrefs"));
  });
});

describe("macOS hit-window native drift recovery", () => {
  function setup(extra = {}) {
    const clock = createFakeClock();
    const logs = [];
    const h = createRuntime({ isWin: false, isMac: true, clock, edgeLog: (s) => logs.push(s), ...extra });
    h.runtime.syncHitWin();
    const target = { ...h.hitWin.bounds };
    clock.advance(2000);
    h.hitWin.calls.length = 0;
    return { h, clock, target, logs };
  }

  it("repairs a same-target native drift on an ordinary sync", () => {
    const { h, target } = setup();
    h.hitWin.bounds.y += 363;
    assert.deepEqual(h.runtime.syncHitWin(), { applied: true, deferred: false });
    assert.deepEqual(h.hitWin.bounds, target);
  });

  it("repairs a late move event after all topology checks have completed", () => {
    const { h, clock, target } = setup();
    h.runtime.handleDisplayMetricsChanged();
    clock.advance(5000);
    h.hitWin.bounds.y += 363;
    h.runtime.onHitNativeGeometryEvent();
    clock.advance(250);
    assert.deepEqual(h.hitWin.bounds, target);
    clock.advance(5000);
    assert.equal(clock.pendingCount(), 0);
  });

  it("catches a delayed native move without a move event and stops polling", () => {
    const { h, clock, target } = setup();
    h.runtime.handleDisplayMetricsChanged();
    clock.advance(400);
    h.hitWin.bounds.y += 363;
    clock.advance(400);
    assert.deepEqual(h.hitWin.bounds, target);
    clock.advance(5000);
    assert.equal(clock.pendingCount(), 0);
    const count = h.hitWin.calls.length;
    clock.advance(60000);
    assert.equal(h.hitWin.calls.length, count);
  });

  it("bounds rejected native writes even with repeated sync and native echoes", () => {
    const { h, clock, target, logs } = setup();
    h.hitWin.bounds.y += 363;
    h.hitWin.setBounds = (rect) => {
      h.hitWin.calls.push(["setBounds", rect]);
      h.runtime.onHitNativeGeometryEvent();
    };
    h.runtime.onHitNativeGeometryEvent();
    clock.advance(10000);
    for (let i = 0; i < 20; i++) h.runtime.syncHitWin();
    assert.equal(h.hitWin.calls.filter(([name]) => name === "setBounds").length, 2);
    assert.deepEqual(h.runtime.syncHitWin(), { applied: false, deferred: false });
    assert.equal(logs.filter((s) => s.includes("action=mac-repair-limit")).length, 1);
    assert.equal(clock.pendingCount(), 0);
    // A new topology may make a previously rejected location writable.
    h.hitWin.setBounds = (rect) => { h.hitWin.bounds = { ...rect }; };
    h.runtime.handleDisplayMetricsChanged();
    clock.advance(5000);
    assert.deepEqual(h.hitWin.bounds, target);
  });

  for (const kind of ["drag", "mini", "peek", "preview", "roam"]) {
    it(`defers native repair during ${kind}, then derives the latest target on release`, () => {
      let active = false;
      const { h, clock } = setup({
        miniTransitioning: () => active && kind === "mini",
        isMiniAnimating: () => active && kind === "peek",
        isRoamAnimating: () => active && kind === "roam",
      });
      active = true;
      if (kind === "drag") h.runtime.setDragLocked(true);
      if (kind === "preview") h.runtime.beginSettingsSizePreviewProtection();
      h.hitWin.bounds.y += 363;
      h.runtime.onHitNativeGeometryEvent();
      clock.advance(5000);
      assert.equal(h.hitWin.calls.filter(([name]) => name === "setBounds").length, 0);
      // The render may change during the protected period. Recovery must
      // not replay the old hit rect.
      h.renderWin.bounds.x += 50;
      active = false;
      if (kind === "drag") h.runtime.setDragLocked(false);
      else if (kind === "preview") h.runtime.endSettingsSizePreviewProtection();
      else h.runtime.releaseReconcileProtection();
      clock.advance(500);
      assert.deepEqual(h.hitWin.bounds, h.renderWin.bounds);
      assert.equal(clock.pendingCount(), 0);
    });
  }

  it("does not keep topology timers alive after the windows are destroyed", () => {
    const { h, clock } = setup();
    h.runtime.handleDisplayMetricsChanged();
    h.hitWin.destroyed = true;
    h.renderWin.destroyed = true;
    clock.advance(5000);
    assert.equal(clock.pendingCount(), 0);
  });
});

describe("macOS physical edge pinning (#241)", () => {
  const dockDisplay = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1710, height: 1107 },
    workArea: { x: 0, y: 34, width: 1710, height: 983 },
  };

  it("uses physical bounds for both drag and rest clamps when edge pinning is enabled", () => {
    const { runtime } = createRuntime({
      isWin: false,
      isMac: true,
      allowEdgePinning: true,
      displays: [dockDisplay],
    });

    const rest = runtime.clampToScreenVisual(200, 10_000, 205, 205);
    const drag = runtime.looseClampPetToDisplays(200, 10_000, 205, 205);

    // Cross the 90px Dock inset, but keep the window on the physical display.
    assert.equal(rest.y, 902);
    assert.equal(drag.y, 902);
    assert.equal(rest.y + 205, 1107);
  });

  it("keeps the work-area-safe rest clamp when macOS edge pinning is disabled", () => {
    const { runtime } = createRuntime({
      isWin: false,
      isMac: true,
      allowEdgePinning: false,
      displays: [dockDisplay],
    });

    const rest = runtime.clampToScreenVisual(200, 10_000, 205, 205);
    assert.equal(rest.y, 812, "workArea bottom 1017 minus the 205px window");
  });

  it("aligns with the physical bottom when the Dock is hidden", () => {
    const display = {
      id: 1,
      bounds: { x: 0, y: 0, width: 1000, height: 800 },
      workArea: { x: 0, y: 0, width: 1000, height: 800 },
    };
    const { runtime } = createRuntime({
      isWin: false,
      isMac: true,
      allowEdgePinning: true,
      displays: [display],
    });

    assert.equal(runtime.clampToScreenVisual(0, 10_000, 200, 200).y, 600);
    assert.equal(runtime.looseClampPetToDisplays(0, 10_000, 200, 200).y, 600);
  });

  it("honors a call-site edge-pinning override instead of the global macOS setting", () => {
    const { runtime } = createRuntime({
      isWin: false,
      isMac: true,
      allowEdgePinning: true,
      displays: [dockDisplay],
    });

    const rest = runtime.clampToScreenVisual(200, 10_000, 205, 205, {
      allowEdgePinning: false,
    });
    assert.equal(rest.y, 812);
  });

  it("uses the physical rectangle consistently for top, bottom, left, and right edges", () => {
    const display = {
      id: 1,
      bounds: { x: 100, y: 50, width: 1000, height: 800 },
      workArea: { x: 160, y: 90, width: 900, height: 700 },
    };
    const { runtime } = createRuntime({
      isWin: false,
      isMac: true,
      allowEdgePinning: true,
      displays: [display],
    });

    assert.deepStrictEqual(
      runtime.clampToScreenVisual(-10_000, -10_000, 200, 200),
      { x: 50, y: -70 },
    );
    assert.deepStrictEqual(
      runtime.clampToScreenVisual(10_000, 10_000, 200, 200),
      { x: 950, y: 650 },
    );
  });

  it("materializes a normal-mode top pin at the physical display top", () => {
    const display = {
      id: 1,
      bounds: { x: 100, y: 50, width: 1000, height: 800 },
      workArea: { x: 160, y: 90, width: 900, height: 700 },
    };
    const fixture = createRuntime({
      isWin: false,
      isMac: true,
      allowEdgePinning: true,
      displays: [display],
    });
    const logical = fixture.runtime.clampToScreenVisual(200, -10_000, 200, 200);

    const physical = fixture.runtime.applyPetWindowBounds({
      ...logical,
      width: 200,
      height: 200,
    });

    assert.deepStrictEqual(logical, { x: 200, y: -70 });
    assert.deepStrictEqual(physical, { x: 200, y: 50, width: 200, height: 200 });
    assert.equal(fixture.renderWin.getBounds().y, 50);
    assert.equal(fixture.runtime.getViewportOffsetY(), 120);
  });

  it("materializes a saved normal-mode top pin against physical bounds at startup", () => {
    const display = {
      id: 1,
      bounds: { x: 100, y: 50, width: 1000, height: 800 },
      workArea: { x: 160, y: 90, width: 900, height: 700 },
    };
    const { runtime } = createRuntime({
      isWin: false,
      isMac: true,
      allowEdgePinning: true,
      displays: [display],
    });

    const placement = runtime.resolveStartupPlacement({
      positionSaved: true,
      miniMode: false,
      x: 200,
      y: -70,
      positionDisplay: display,
    }, { width: 200, height: 200 });

    assert.equal(placement.initialVirtualBounds.y, -70);
    assert.equal(placement.initialWindowBounds.y, 50);
  });

  it("keeps mini-mode Y materialization inside the work area", () => {
    const display = {
      id: 1,
      bounds: { x: 100, y: 50, width: 1000, height: 800 },
      workArea: { x: 160, y: 90, width: 900, height: 700 },
    };
    const fixture = createRuntime({
      isWin: false,
      isMac: true,
      miniMode: true,
      allowEdgePinning: true,
      displays: [display],
    });

    const physical = fixture.runtime.applyPetWindowBounds(
      { x: 200, y: -70, width: 200, height: 200 },
      { workArea: display.workArea },
    );

    assert.deepStrictEqual(physical, { x: 200, y: 90, width: 200, height: 200 });
    assert.equal(fixture.runtime.getViewportOffsetY(), 160);
  });

  it("maps a forced mini work area back to the same display's physical bounds", () => {
    const displays = [
      {
        id: 1,
        bounds: { x: 0, y: 0, width: 1000, height: 900 },
        workArea: { x: 0, y: 30, width: 1000, height: 820 },
      },
      {
        id: 2,
        bounds: { x: 1000, y: 0, width: 1200, height: 900 },
        workArea: { x: 1060, y: 30, width: 1140, height: 800 },
      },
    ];
    const { runtime } = createRuntime({
      isWin: false,
      isMac: true,
      allowEdgePinning: true,
      displays,
      getDisplayNearestPoint: ({ x }) => (x >= 1000 ? displays[1] : displays[0]),
    });

    assert.deepStrictEqual(
      runtime.clampToScreenVisual(10_000, 10_000, 200, 200, {
        workArea: displays[1].workArea,
      }),
      { x: 2050, y: 700 },
    );
  });

  it("does not jump a forced secondary work area to primary when nearest lookup fails", () => {
    const displays = [
      {
        id: 1,
        bounds: { x: 0, y: 0, width: 1000, height: 800 },
        workArea: { x: 0, y: 30, width: 1000, height: 700 },
      },
      {
        id: 2,
        bounds: { x: 1000, y: 0, width: 1000, height: 800 },
        workArea: { x: 1100, y: 30, width: 800, height: 700 },
      },
    ];
    const { runtime } = createRuntime({
      isWin: false,
      isMac: true,
      allowEdgePinning: true,
      displays,
      getDisplayNearestPoint: () => { throw new Error("nearest unavailable"); },
      getPrimaryDisplay: () => displays[0],
    });

    const rest = runtime.clampToScreenVisual(10_000, 300, 200, 200, {
      workArea: displays[1].workArea,
    });
    assert.equal(rest.x, 1750, "fallback stays within the forced secondary work area");
  });

  it("uses a forced work area as the display hint during vertical multi-display materialization", () => {
    const displays = [
      {
        id: 1,
        bounds: { x: 0, y: 0, width: 1000, height: 800 },
        workArea: { x: 0, y: 30, width: 1000, height: 740 },
      },
      {
        id: 2,
        bounds: { x: 0, y: 800, width: 1000, height: 800 },
        workArea: { x: 0, y: 830, width: 1000, height: 700 },
      },
    ];
    const fixture = createRuntime({
      isWin: false,
      isMac: true,
      allowEdgePinning: true,
      displays,
      getDisplayNearestPoint: ({ y }) => (y >= 800 ? displays[1] : displays[0]),
      getNearestWorkArea: (_x, y) => (y >= 800 ? displays[1] : displays[0]).workArea,
    });

    const logical = fixture.runtime.clampToScreenVisual(200, -10_000, 200, 200, {
      workArea: displays[1].workArea,
    });
    const physical = fixture.runtime.applyPetWindowBounds(
      { ...logical, width: 200, height: 200 },
      { workArea: displays[1].workArea },
    );

    assert.deepStrictEqual(logical, { x: 200, y: 680 });
    assert.deepStrictEqual(physical, { x: 200, y: 800, width: 200, height: 200 });
    assert.equal(fixture.runtime.getViewportOffsetY(), 120);
  });

  it("does not change Windows work-area edge behavior", () => {
    const { runtime } = createRuntime({
      isWin: true,
      isMac: false,
      allowEdgePinning: true,
      displays: [dockDisplay],
    });

    const rest = runtime.clampToScreenVisual(200, 10_000, 205, 205);
    const drag = runtime.looseClampPetToDisplays(200, 10_000, 205, 205);
    assert.equal(rest.y, 863, "workArea bottom plus the capped 51px inset allowance");
    assert.equal(drag.y, 863, "drag must not leak macOS physical bounds onto Windows");
  });

  it("does not change Linux work-area edge behavior", () => {
    const { runtime } = createRuntime({
      isWin: false,
      isMac: false,
      isLinux: true,
      allowEdgePinning: true,
      displays: [dockDisplay],
    });

    const rest = runtime.clampToScreenVisual(200, 10_000, 205, 205);
    const drag = runtime.looseClampPetToDisplays(200, 10_000, 205, 205);
    assert.equal(rest.y, 863, "workArea bottom plus the capped 51px inset allowance");
    assert.equal(drag.y, 863, "drag must not leak macOS physical bounds onto Linux");
  });

  it("falls back to the existing work-area clamp when physical bounds are unavailable", () => {
    const display = {
      id: 1,
      bounds: null,
      workArea: { x: 0, y: 0, width: 800, height: 600 },
    };
    const { runtime } = createRuntime({
      isWin: false,
      isMac: true,
      allowEdgePinning: true,
      displays: [display],
    });

    assert.equal(runtime.clampToScreenVisual(0, 10_000, 200, 200).y, 400);
    assert.equal(runtime.looseClampPetToDisplays(0, 10_000, 200, 200).y, 400);
  });

  it("falls back safely when Electron display lookup throws", () => {
    const { runtime } = createRuntime({
      isWin: false,
      isMac: true,
      allowEdgePinning: true,
      displays: [dockDisplay],
      getDisplayNearestPoint: () => { throw new Error("screen unavailable"); },
      getPrimaryDisplay: () => { throw new Error("primary unavailable"); },
    });

    const rest = runtime.clampToScreenVisual(200, 10_000, 205, 205);
    assert.deepStrictEqual(rest, { x: 200, y: 812 });
  });

  it("keeps drag clamping finite when display enumeration throws", () => {
    const { runtime } = createRuntime({
      isWin: false,
      isMac: true,
      allowEdgePinning: true,
      getAllDisplays: () => { throw new Error("topology unavailable"); },
    });

    assert.deepStrictEqual(
      runtime.looseClampPetToDisplays(10_000, 10_000, 200, 200),
      { x: 850, y: 600 },
    );
  });

  it("filters malformed display entries before the drag fallback", () => {
    const workArea = { x: 0, y: 0, width: 800, height: 600 };
    const { runtime } = createRuntime({
      isWin: false,
      isMac: true,
      allowEdgePinning: true,
      displays: [null],
      getPrimaryDisplay: () => null,
      getPrimaryWorkAreaSafe: () => workArea,
      getNearestWorkArea: () => workArea,
    });

    assert.deepStrictEqual(
      runtime.looseClampPetToDisplays(10_000, 10_000, 200, 200),
      { x: 650, y: 400 },
    );
  });

  it("uses primary physical bounds when the display list is temporarily empty", () => {
    const primary = {
      id: 1,
      bounds: { x: 0, y: 0, width: 1000, height: 800 },
      workArea: { x: 0, y: 30, width: 1000, height: 700 },
    };
    const { runtime } = createRuntime({
      isWin: false,
      isMac: true,
      allowEdgePinning: true,
      displays: [],
      getPrimaryDisplay: () => primary,
      getPrimaryWorkAreaSafe: () => primary.workArea,
      getNearestWorkArea: () => primary.workArea,
    });

    assert.equal(runtime.looseClampPetToDisplays(0, 10_000, 200, 200).y, 600);
  });
});

// ── #690 Phase 0 fixture — Fedora 44 / GNOME Shell 50.3 / Mutter reproduction ──
// docs/plans/plan-issue-690-gnome-mini-edge-snap.md §1.2 and §5 Phase 0.
// 1920x1080 single display, 203x209 pet window — the reporter's exact
// geometry (xdotool getwindowgeometry: X=1717, WIDTH=203; render 8388612
// also reports HEIGHT=209). Mutter's require_fully_onscreen constraint means
// any application-driven setBounds() asking for X > 1717
// (workArea.width - window.width = 1920 - 203) gets clamped straight back to
// 1717. Modeled synchronously here (setBounds "lands" already clamped)
// because this fixture only proves the pre-fix logical/physical pollution —
// the deferred-reconcile timing (settle sweep, adopt-clamp) is out of scope
// for this batch and modeled by a later one.
const ISSUE_690_WORK_AREA = { x: 0, y: 0, width: 1920, height: 1080 };
const ISSUE_690_WINDOW_SIZE = { width: 203, height: 209 };
const ISSUE_690_MUTTER_MAX_X = 1717; // workArea.width - window.width

function makeMutterClampedWindow(bounds) {
  const win = makeWindow(bounds);
  win.setBounds = (next) => {
    // Record exactly what the application asked for...
    win.calls.push(["setBounds", next]);
    // ...but Mutter only ever lets the physical window land fully on-screen.
    const clampedX = next.x > ISSUE_690_MUTTER_MAX_X ? ISSUE_690_MUTTER_MAX_X : next.x;
    win.bounds = { ...next, x: clampedX };
  };
  return win;
}

function create690Fixture(overrides = {}) {
  const renderWin = overrides.renderWin || makeMutterClampedWindow({
    x: 0,
    y: 721,
    width: ISSUE_690_WINDOW_SIZE.width,
    height: ISSUE_690_WINDOW_SIZE.height,
  });
  return createRuntime({
    isWin: false,
    isLinux: true,
    displays: [{
      id: 1,
      bounds: ISSUE_690_WORK_AREA,
      workArea: ISSUE_690_WORK_AREA,
    }],
    ...overrides,
    renderWin,
  });
}

// Mirrors main.js's actual wiring (src/main.js's win.on("move"/"resize", ...)
// / hitWin.on("move"/"resize", ...)) so unit tests can drive the reconcile
// machinery the same way a real native window event would, without
// constructing all of main.js.
function wireNativeGeometryListeners(harness) {
  harness.renderWin.on("move", () => harness.runtime.onNativeGeometryEvent());
  harness.renderWin.on("resize", () => harness.runtime.onNativeGeometryEvent());
  harness.hitWin.on("move", () => harness.runtime.onHitNativeGeometryEvent());
  harness.hitWin.on("resize", () => harness.runtime.onHitNativeGeometryEvent());
}

describe("pet-window-runtime edge virtualization (#690 Phase 2 batch 2 red fixtures)", () => {
  it("rebases logical bounds after a WM externally moves the render window while offset is non-zero", () => {
    const clock = createFakeClock();
    const harness = create690Fixture({ clock });
    wireNativeGeometryListeners(harness);

    // Establish a non-zero X offset: logical 1768 clamps to physical 1717
    // (the Phase 0 fixture's exact numbers), offsetX=+51.
    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    assert.equal(harness.runtime.getViewportOffsetX(), 51);

    // Let this write's own settle window (400ms) fully expire — and its
    // harmless no-op sweep fire (actual already matches expected) — before
    // simulating an UNRELATED, later external move. A mismatch discovered
    // WITHIN the original write's settle period is deliberately adopt-
    // clamped instead of rebased (§4.3.10's generous acceptance window), so
    // this ordering is what makes the difference observable.
    clock.advance(500);

    // Simulate an external WM move (e.g. GNOME Super+drag of the render
    // window) — mutating .bounds directly, NOT via applyPetWindowBounds(),
    // represents a physical write our own code never issued.
    harness.renderWin.bounds = {
      x: 800, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    };
    harness.renderWin.emit("move");
    clock.advance(200); // past RECONCILE_QUIET_MS

    // I2's rebase formula: logical = actualPhysicalX + oldViewportOffsetX =
    // 800 + 51 = 851. This is the ONLY assertion needed to prove the bug/fix:
    // pre-fix, getPetWindowBounds() has no path back to a WM-moved physical
    // window at all (no listener, no reconcile exist), so it stays frozen at
    // the stale 1768 forever — a permanent visual/hit misalignment, not a
    // temporary lag.
    assert.equal(
      harness.runtime.getPetWindowBounds().x,
      851,
      "logical X must rebase onto the externally-moved physical position, preserving the visual offset"
    );
  });

  it("distinguishes a mid-drag pause from a confirmed grab end on the hit window (two-level judgment)", () => {
    // §4.3.11 public premise 2: Mutter grab-ignores position writes rather
    // than clamping them — the hit window's actual stays wherever the user
    // is dragging it, completely independent of what we last requested.
    // Public premise 4's deadlock: a single-level "no hit move event for
    // HIT_QUIET_MS => grab ended" judgment can't tell a genuine release
    // apart from the user merely pausing mid-drag (a trackpad re-grip alone
    // can exceed 250ms) — misjudging the pause as "grab ended" and acting on
    // it (rebase/bounce-back in a later batch) would fight the still-active
    // drag. This fixture proves the two-level judgment (confirm across TWO
    // consecutive HIT_QUIET_MS periods) correctly waits through the pause
    // instead of firing on the first one.
    const clock = createFakeClock();
    const edgeLogs = [];
    const hitWin = makeWindow({ x: 100, y: 100, width: 100, height: 100 });
    // Grab-ignore mock: setBounds() is silently swallowed (Mutter mid-grab
    // never applies our writes), exactly public premise 2's "static/free"
    // retries -- getBounds() keeps returning whatever the user's drag last
    // put there, set directly by the test below.
    hitWin.setBounds = () => {};
    const harness = createRuntime({ hitWin, clock, edgeLog: (message) => edgeLogs.push(message) });
    wireNativeGeometryListeners(harness);
    // Seed a "requested" target so runHitReconcile() has something to
    // compare actual against (normally established by syncHitWin()).
    harness.runtime.applyPetWindowBounds({ x: 100, y: 100, width: 100, height: 100 });
    harness.runtime.syncHitWin();

    // User grabs the hit window (Super+drag) and moves it to P1, then pauses
    // for exactly one HIT_QUIET_MS period.
    hitWin.bounds = { x: 500, y: 500, width: 100, height: 100 };
    hitWin.emit("move");
    clock.advance(250);

    assert.ok(
      !edgeLogs.some((line) => line.includes("edge-hit-external-move-candidate")),
      "a single stable observation must NOT be treated as a confirmed grab end"
    );

    // User resumes dragging to a different point, P2 -- proving the pause
    // didn't get latched into anything: this is still "the user is
    // dragging", not a rejected retry or a stuck state.
    hitWin.bounds = { x: 650, y: 500, width: 100, height: 100 };
    hitWin.emit("move");
    clock.advance(250);

    assert.ok(
      !edgeLogs.some((line) => line.includes("edge-hit-external-move-candidate")),
      "resuming the drag must reset the stability streak, not carry over toward confirmation"
    );

    // Now the user genuinely releases at P2 and nothing moves again — two
    // consecutive HIT_QUIET_MS periods stable at the SAME value confirms the
    // grab ended.
    clock.advance(250);

    assert.ok(
      edgeLogs.some((line) => line.includes("edge-hit-external-move-candidate") && line.includes("650,500")),
      "two consecutive stable periods at the post-release position must confirm the grab ended"
    );
  });
});

describe("pet-window-runtime edge virtualization (#690 Phase 0 fixture)", () => {
  it("keeps the logical X at the requested value when the physical window is clamped back into the work area", () => {
    const harness = create690Fixture();

    // This is the existing 25%-margin rest-clamp target clampToScreenVisual()
    // already computes for a 203px-wide window: Math.round(203 * 0.25) = 51;
    // 1920 - 203 + 51 = 1768. The application legitimately wants to place the
    // pet here — this is its logical intent, fed straight into
    // applyPetWindowBounds() exactly like every other caller in this file.
    const requested = {
      x: 1768,
      y: 721,
      width: ISSUE_690_WINDOW_SIZE.width,
      height: ISSUE_690_WINDOW_SIZE.height,
    };
    harness.runtime.applyPetWindowBounds(requested);

    // Whether the runtime blindly asks the OS for 1768 and gets clamped back
    // (pre-fix — the mock's require_fully_onscreen model fires), or the
    // runtime's own Linux edge-awareness predicts the identical safe boundary
    // and asks for it directly (post-fix — see docs/plans/
    // plan-issue-690-gnome-mini-edge-snap.md §4.2's worked example,
    // logicalX=1768/physicalX=1717), the physical window must never be left
    // requesting past the work area: 1920 - 203 = 1717, the issue's exact
    // reported geometry. This assertion holds on both sides of the fix; it is
    // not the one that proves the bug (see below).
    assert.equal(
      harness.renderWin.getBounds().x,
      1717,
      "the physical window must stay fully inside the 1920-wide work area"
    );

    // The bug: getPetWindowBounds() must keep reporting the logical intent
    // (1768), not whatever the physical window ended up at. Pre-fix, this
    // re-derives position from the live (clamped) physical bounds, so it
    // reports 1717 instead — this assertion is red before the Phase 2 runtime
    // fix and green after it.
    assert.equal(
      harness.runtime.getPetWindowBounds().x,
      1768,
      "logical X must survive an OS-side clamp, not be polluted by the physical readback"
    );
  });
});

describe("pet-window-runtime edge virtualization (#690 Phase 2 runtime)", () => {
  it("computes zero X offset and preserves full physical overflow on non-Linux platforms (I3)", () => {
    const renderWin = makeWindow({
      x: 0,
      y: 721,
      width: ISSUE_690_WINDOW_SIZE.width,
      height: ISSUE_690_WINDOW_SIZE.height,
    });
    const harness = createRuntime({
      isWin: true,
      isLinux: false,
      renderWin,
      displays: [{ id: 1, bounds: ISSUE_690_WORK_AREA, workArea: ISSUE_690_WORK_AREA }],
    });
    const requested = {
      x: 1768,
      y: 721,
      width: ISSUE_690_WINDOW_SIZE.width,
      height: ISSUE_690_WINDOW_SIZE.height,
    };

    const result = harness.runtime.applyPetWindowBounds(requested);

    assert.equal(result.x, 1768, "Windows/macOS keep the existing physical-overflow path unchanged");
    assert.deepStrictEqual(renderWin.calls.find((call) => call[0] === "setBounds"), ["setBounds", requested]);
    assert.equal(harness.runtime.getViewportOffsetX(), 0);
  });

  it("does not materialize X across an internal multi-monitor seam (I3)", () => {
    // Two 1920x1080 displays side by side — the left display's right edge at
    // x=1920 is an internal seam (a neighbour continues from there), not an
    // outer workArea edge, so X must be left completely alone: this is the
    // existing "physical cross-monitor overflow" behavior, unchanged.
    const renderWin = makeWindow({ x: 1800, y: 100, width: 203, height: 209 });
    const harness = createRuntime({
      isWin: false,
      isLinux: true,
      renderWin,
      displays: [
        { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
        { id: 2, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, workArea: { x: 1920, y: 0, width: 1920, height: 1080 } },
      ],
    });
    const requested = { x: 1900, y: 100, width: 203, height: 209 }; // crosses the seam at x=1920

    const result = harness.runtime.applyPetWindowBounds(requested);

    assert.equal(result.x, 1900, "an internal seam must never be materialized into an X offset");
    assert.equal(harness.runtime.getViewportOffsetX(), 0);
  });

  it("sends viewport-offset-x once per change and dedupes repeated values", () => {
    const harness = createRuntime();

    harness.runtime.setViewportOffsetX(50);
    harness.runtime.setViewportOffsetX(50);
    harness.runtime.setViewportOffsetX(-10);

    assert.deepStrictEqual(
      harness.calls.filter((call) => call[0] === "sendToRenderer" && call[1] === "viewport-offset-x"),
      [
        ["sendToRenderer", "viewport-offset-x", 50],
        ["sendToRenderer", "viewport-offset-x", -10],
      ]
    );
    assert.equal(harness.runtime.getViewportOffsetX(), -10);
  });

  it("skips the native setBounds call when the materialized physical rect already matches live bounds, unless force:true", () => {
    const renderWin = makeWindow({ x: 500, y: 300, width: 100, height: 100 });
    const harness = createRuntime({ renderWin });

    const result = harness.runtime.applyPetWindowBounds({ x: 500, y: 300, width: 100, height: 100 });

    assert.deepStrictEqual(renderWin.calls.filter((call) => call[0] === "setBounds"), []);
    assert.deepStrictEqual(result, { x: 500, y: 300, width: 100, height: 100 });

    harness.runtime.applyPetWindowBounds({ x: 500, y: 300, width: 100, height: 100 }, { force: true });

    assert.deepStrictEqual(renderWin.calls.filter((call) => call[0] === "setBounds"), [
      ["setBounds", { x: 500, y: 300, width: 100, height: 100 }],
    ]);
  });

  it("updates lastLogicalBounds before the native write, so a read triggered synchronously from inside setBounds sees the new logical position", () => {
    const renderWin = makeWindow({ x: 10, y: 20, width: 100, height: 100 });
    const harness = createRuntime({ renderWin });
    let observedDuringWrite = null;
    const realSetBounds = renderWin.setBounds;
    renderWin.setBounds = (next) => {
      // Simulate a WM/event callback re-entering our code mid-write (e.g. a
      // synchronous "move" notification) before the native call itself
      // returns.
      observedDuringWrite = harness.runtime.getPetWindowBounds();
      realSetBounds(next);
    };

    harness.runtime.applyPetWindowBounds({ x: 250, y: 60, width: 100, height: 100 });

    assert.deepStrictEqual(observedDuringWrite, { x: 250, y: 60, width: 100, height: 100 });
  });

  it("assertNoYOffset refuses to forward a non-zero Y offset and logs once without spamming repeated frames", () => {
    const edgeLogs = [];
    // A Y offset only becomes non-zero when the logical Y sits above the work
    // area top (existing top-edge-pinning semantics) — construct that
    // directly to exercise the assertNoYOffset branch without needing
    // mini.js's animation loop.
    const renderWin = makeWindow({ x: 100, y: 0, width: 100, height: 100 });
    const harness = createRuntime({ renderWin, edgeLog: (message) => edgeLogs.push(message) });

    harness.runtime.applyPetWindowBounds(
      { x: 100, y: -10, width: 100, height: 100 },
      { assertNoYOffset: true }
    );
    harness.runtime.applyPetWindowBounds(
      { x: 100, y: -10, width: 100, height: 100 },
      { assertNoYOffset: true }
    );

    assert.equal(
      harness.runtime.getViewportOffsetY(),
      0,
      "assertNoYOffset must never let a non-zero Y offset reach the renderer"
    );
    assert.equal(
      edgeLogs.filter((line) => line.includes("edge-assert-no-y-offset")).length,
      1,
      "a sustained non-zero-Y streak logs once, not once per frame"
    );

    // A clean (Y already 0) frame resets the dedup, so a later streak logs again.
    harness.runtime.applyPetWindowBounds({ x: 100, y: 0, width: 100, height: 100 }, { assertNoYOffset: true });
    harness.runtime.applyPetWindowBounds(
      { x: 100, y: -10, width: 100, height: 100 },
      { assertNoYOffset: true }
    );

    assert.equal(
      edgeLogs.filter((line) => line.includes("edge-assert-no-y-offset")).length,
      2,
      "a later non-zero-Y streak after a clean frame must log again"
    );
  });

  it("I2 backstop: an out-of-range materialized X offset hard-resyncs logical bounds to actual and zeroes both offsets", () => {
    const edgeLogs = [];
    const renderWin = makeWindow({ x: 500, y: 0, width: 203, height: 209 });
    const harness = createRuntime({
      renderWin,
      isLinux: true,
      // A pathologically narrow work area makes the outer-edge rightBound
      // land far to the left of the requested logical X, producing an
      // |offsetX| that reaches the window width — exactly the "materialize
      // predicted something absurd" case I2 exists to catch, independent of
      // the (not-yet-implemented) observedClampInset learning.
      displays: [{
        id: 1,
        bounds: { x: 0, y: 0, width: 10, height: 1000 },
        workArea: { x: 0, y: 0, width: 10, height: 1000 },
      }],
      edgeLog: (message) => edgeLogs.push(message),
    });

    const result = harness.runtime.applyPetWindowBounds({ x: 500, y: 0, width: 203, height: 209 });

    assert.ok(
      edgeLogs.some((line) => line.includes("edge-offset-out-of-range")),
      "the backstop must log the rejected offset"
    );
    assert.equal(harness.runtime.getViewportOffsetX(), 0, "a rejected offset must not reach the renderer");
    assert.equal(harness.runtime.getViewportOffsetY(), 0);
    assert.deepStrictEqual(
      harness.runtime.getPetWindowBounds(),
      { x: result.x, y: result.y, width: 203, height: 209 },
      "lastLogicalBounds must hard-resync to the actual physical rect, not the rejected logical target"
    );
  });

  it("resolveStartupPlacement() computes a Linux outer-edge-aware initialWindowBounds using the same materializer applyPetWindowBounds uses", () => {
    const harness = create690Fixture();
    const prefs = { positionSaved: true, x: 1768, y: 721 };
    const size = { width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height };

    const placement = harness.runtime.resolveStartupPlacement(prefs, size);

    assert.equal(
      placement.initialVirtualBounds.x,
      1768,
      "the logical/virtual bounds preserve the saved edge position"
    );
    assert.equal(
      placement.initialWindowBounds.x,
      1717,
      "the physical bounds used to construct the BrowserWindow must already be Mutter-safe, not off-screen"
    );
  });

  it("preserves the v0.13 Windows upgrade baseline through construction and the first definitive bounds write", () => {
    const display = {
      id: 772280490,
      bounds: { x: 0, y: 0, width: 2294, height: 960 },
      workArea: { x: 0, y: 0, width: 2294, height: 920 },
      scaleFactor: 1.5,
    };
    const harness = createRuntime({
      displays: [display],
      theme: { _id: "calico", _variantId: "default" },
      currentPixelSize: { width: 214, height: 214 },
      effectivePixelSize: { width: 214, height: 214 },
    });
    const prefs = {
      positionSaved: true,
      miniMode: false,
      x: 1693,
      y: 465,
      positionThemeId: "calico",
      positionVariantId: "default",
      positionDisplay: display,
    };
    const size = { width: 214, height: 214 };

    const placement = harness.runtime.resolveStartupPlacement(prefs, size);
    assert.strictEqual(placement.startupNeedsRegularize, false);
    assert.deepStrictEqual(placement.initialVirtualBounds, {
      x: 1693,
      y: 465,
      width: 214,
      height: 214,
    });
    assert.deepStrictEqual(placement.initialWindowBounds, placement.initialVirtualBounds);

    const instances = [];
    harness.runtime.createRenderWindow({
      BrowserWindow: makeBrowserWindow(instances),
      size,
      initialWindowBounds: placement.initialWindowBounds,
      initialVirtualBounds: placement.initialVirtualBounds,
      preloadPath: "preload.js",
      loadFilePath: "index.html",
      themeConfig: {},
      setRenderWindow: harness.setRenderWin,
    });

    assert.strictEqual(instances.length, 1);
    assert.deepStrictEqual(instances[0].getBounds(), placement.initialVirtualBounds);
    assert.deepStrictEqual(
      instances[0].calls.filter(([name]) => name === "setBounds").at(-1),
      ["setBounds", placement.initialVirtualBounds],
    );
  });
});

// A second Mutter-clamp mock, distinct from makeMutterClampedWindow above:
// this one's real usable boundary is `rightInset` px further in than the
// raw 1920-wide workArea, letting tests exercise a Mutter/Electron
// workArea-vs-usable-region discrepancy (§4.3.14) instead of the fixed
// 1717px boundary the Phase 0 fixture hard-codes.
function makeInsetMutterClampedWindow(bounds, { rightInset = 0 } = {}) {
  const win = makeWindow(bounds);
  win.setBounds = (next) => {
    win.calls.push(["setBounds", next]);
    const maxX = ISSUE_690_WORK_AREA.width - rightInset - next.width;
    const clampedX = next.x > maxX ? maxX : next.x;
    win.bounds = { ...next, x: clampedX };
  };
  return win;
}

describe("pet-window-runtime edge virtualization (#690 Phase 2 batch 2 reconcile matrix)", () => {
  it("inset self-bootstrap: needs a SECOND consistent observation to actually learn (PR #751 rework batch A-3), not the first alone", () => {
    // Coordinator ruling (R5-7): this test's title/assertion used to be "the
    // very first clamp teaches the inset" — PR #751 Codex review #3 found
    // that a single clamp-explainable observation is not enough evidence on
    // its own (it could be a one-off external move that merely happens to
    // land on a workArea edge), so updateObservedClampInset() is now gated
    // behind a pending-candidate confirmation: only a SECOND consecutive
    // observation with the identical (displayId, edge, inset) actually
    // commits the learn. deriveClampObservation() itself is unchanged — it
    // still derives the candidate from actual by subtraction on the very
    // first clamp (never comparing against an already-known inset, which
    // would self-deadlock at inset=0) — only maybeLearnInset()'s gate in
    // front of it is new.
    const clock = createFakeClock();
    const renderWin = makeInsetMutterClampedWindow(
      { x: 0, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height },
      { rightInset: 40 }
    );
    const harness = create690Fixture({ renderWin, clock });
    wireNativeGeometryListeners(harness);

    assert.equal(harness.runtime.getObservedClampInset(1, "right"), 0, "starts unlearned");

    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    // Our own prediction (inset=0 so far) asks for physical X=1717; Mutter's
    // real usable edge is 40px further in, clamping the actual result to 1677.
    assert.equal(renderWin.bounds.x, 1677);
    harness.renderWin.emit("move");
    clock.advance(150); // past RECONCILE_QUIET_MS

    assert.equal(
      harness.runtime.getObservedClampInset(1, "right"),
      0,
      "A-3: the first observation is only a pending candidate, not yet committed"
    );

    // A second write reproduces the IDENTICAL candidate (the mock's
    // rightInset:40 behavior hasn't changed) -- this is the confirming
    // observation that actually commits the learn.
    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    }, { force: true });
    harness.renderWin.emit("move");
    clock.advance(150);

    assert.equal(
      harness.runtime.getObservedClampInset(1, "right"),
      40,
      "deriveClampObservation must derive the inset from actual by subtraction, not require a pre-existing non-zero inset to compare against — confirmed here by the SECOND consistent observation actually committing it"
    );
  });

  it("uses the learned inset to predict correctly next time, without a second predicted-then-measured jump", () => {
    const clock = createFakeClock();
    const renderWin = makeInsetMutterClampedWindow(
      { x: 0, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height },
      { rightInset: 40 }
    );
    const harness = create690Fixture({ renderWin, clock });
    wireNativeGeometryListeners(harness);

    // A-3: two consistent observations to actually commit the learned inset
    // (see the self-bootstrap test above).
    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    harness.renderWin.emit("move");
    clock.advance(150);
    assert.equal(harness.runtime.getObservedClampInset(1, "right"), 0, "still pending after one observation");

    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    }, { force: true });
    harness.renderWin.emit("move");
    clock.advance(150);
    assert.equal(harness.runtime.getObservedClampInset(1, "right"), 40);

    const offsetXSendsBefore = harness.calls.filter(
      (c) => c[0] === "sendToRenderer" && c[1] === "viewport-offset-x"
    ).length;

    // Re-apply the SAME logical target (force:true just to make the native
    // request observable even though the physical rect won't change this
    // time): the prediction must already use the learned inset.
    harness.runtime.applyPetWindowBounds(
      { x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height },
      { force: true }
    );
    const lastSetBounds = renderWin.calls.filter((c) => c[0] === "setBounds").pop();
    assert.equal(
      lastSetBounds[1].x, 1677,
      "the request itself must already be the clamp-aware prediction, not the naive pre-learning 1717"
    );
    assert.equal(harness.runtime.getViewportOffsetX(), 91, "offset must already be correct (1768-1677), no predict-then-jump");

    harness.renderWin.emit("move");
    clock.advance(150);

    const offsetXSendsAfter = harness.calls.filter(
      (c) => c[0] === "sendToRenderer" && c[1] === "viewport-offset-x"
    ).length;
    assert.equal(
      offsetXSendsAfter, offsetXSendsBefore,
      "no additional viewport-offset-x IPC once the prediction already matches actual"
    );
  });

  it("does not pollute the learned inset from size changes, two-axis moves, or non-edge single-axis moves", () => {
    // PR #751 rework batch A-5: each sub-case below used to advance the fake
    // clock by only 10ms — well under RECONCILE_QUIET_MS(100) — so
    // runReconcile() was NEVER actually invoked and the "must not be
    // learned" assertions passed vacuously (nothing ran that could have
    // learned anything). Advancing past RECONCILE_QUIET_MS makes each
    // sub-case genuinely exercise deriveClampObservation()'s rejection of
    // that shape. Post rework batch A-1, a non-clamp-explainable mismatch
    // discovered here is DEFERRED (not adopted) since it's still inside the
    // write's own settle window — either way (deferred or, if settle had
    // expired, rebased) maybeLearnInset() is never reached for a null
    // clampObs, so the assertion stays meaningful regardless of which of the
    // two non-adopt paths handles it.
    const clock = createFakeClock();
    const harness = create690Fixture({ clock });
    wireNativeGeometryListeners(harness);

    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });

    // (a) size change
    harness.renderWin.bounds = { x: 1717, y: 721, width: 150, height: 209 };
    harness.renderWin.emit("move");
    clock.advance(150); // past RECONCILE_QUIET_MS -- runReconcile() actually runs
    assert.equal(harness.runtime.getObservedClampInset(1, "right"), 0, "size change must not be learned as an inset");

    // Re-establish a clean write for the next sub-case.
    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    }, { force: true });

    // (b) two-axis move (both x and y differ)
    harness.renderWin.bounds = { x: 1700, y: 700, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height };
    harness.renderWin.emit("move");
    clock.advance(150);
    assert.equal(harness.runtime.getObservedClampInset(1, "right"), 0, "a two-axis move must not be learned as an inset");

    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    }, { force: true });

    // (c) single-axis but nowhere near an edge. Note this write's own
    // `expected` (1717) already sits exactly ON the workArea's raw right
    // boundary (1920) — deriveClampObservation()'s "expected genuinely
    // reached the boundary" check is therefore satisfied for ANY x-only
    // mismatch here, however large; a merely-small nudge (e.g. 1710, 7px in)
    // would actually still classify as clamp-explainable with an inferred
    // inset of 7 (a real, if surprising, consequence of the single-axis-at-
    // edge heuristic, not a bug this test is about). What genuinely gets
    // rejected is an inset that would exceed the window's own width
    // (deriveClampObservation's inset > expected.width check) — 1400 is far
    // enough in that the implied inset (317) blows past that ceiling.
    harness.renderWin.bounds = { x: 1400, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height };
    harness.renderWin.emit("move");
    clock.advance(150);
    assert.equal(
      harness.runtime.getObservedClampInset(1, "right"), 0,
      "single-axis but not touching the clamp boundary must not be learned as an inset"
    );
  });

  it("relearns the inset when the WM's real clamp boundary drifts, and logs inset-drift", () => {
    const clock = createFakeClock();
    const insetState = { value: 40 };
    const renderWin = makeWindow({
      x: 0, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    renderWin.setBounds = (next) => {
      renderWin.calls.push(["setBounds", next]);
      const maxX = ISSUE_690_WORK_AREA.width - insetState.value - next.width;
      renderWin.bounds = { ...next, x: next.x > maxX ? maxX : next.x };
    };
    const edgeLogs = [];
    const harness = create690Fixture({ renderWin, clock, edgeLog: (m) => edgeLogs.push(m) });
    wireNativeGeometryListeners(harness);

    // A-3: two consistent observations to commit the initial learn.
    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    harness.renderWin.emit("move");
    clock.advance(150);
    assert.equal(harness.runtime.getObservedClampInset(1, "right"), 0, "still pending after one observation");

    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    }, { force: true });
    harness.renderWin.emit("move");
    clock.advance(150);
    assert.equal(harness.runtime.getObservedClampInset(1, "right"), 40);

    insetState.value = 60; // the WM's real usable edge moves further in
    // A-3: the drift is a NEW candidate (60 != the just-committed 40), so it
    // ALSO needs two consistent observations before it overwrites the
    // learned table — the first only overwrites the (now-cleared) pending
    // slot with 60, still reading back the stale 40.
    harness.runtime.applyPetWindowBounds(
      { x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height },
      { force: true }
    );
    harness.renderWin.emit("move");
    clock.advance(150);
    assert.equal(harness.runtime.getObservedClampInset(1, "right"), 40, "still the old learned value after only one drift observation");

    harness.runtime.applyPetWindowBounds(
      { x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height },
      { force: true }
    );
    harness.renderWin.emit("move");
    clock.advance(150);

    assert.equal(harness.runtime.getObservedClampInset(1, "right"), 60);
    assert.ok(
      edgeLogs.some((line) => line.includes("inset-drift") && line.includes("old=40") && line.includes("new=60")),
      "a changed inset must log inset-drift with both the old and new values"
    );
  });

  it("classifies a clamp that lands after SETTLE_MS as adopt-clamp, not rebase (no ratcheting)", () => {
    const clock = createFakeClock();
    const renderWin = makeInsetMutterClampedWindow(
      { x: 0, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height },
      { rightInset: 40 }
    );
    const harness = create690Fixture({ renderWin, clock });
    wireNativeGeometryListeners(harness);

    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    // No native event at all during the settle window -- advance PAST
    // SETTLE_MS + a margin before the WM's clamp geometry is observed. The
    // settle-sweep fires first (at t=400) and finds actual != expected with
    // no event either -- itself an adopt-clamp ("reason=no-event"). Then a
    // LATE move event arrives even later; it must still classify as
    // adopt-clamp (deriveClampObservation is time-independent), not rebase.
    clock.advance(300); // t=300, still < SETTLE_MS -- nothing fires yet
    harness.renderWin.emit("move"); // the mock already clamped bounds synchronously at write time
    clock.advance(300); // t=600, past both RECONCILE_QUIET_MS and SETTLE_MS

    assert.equal(
      harness.runtime.getPetWindowBounds().x,
      1768,
      "a late but clamp-explainable mismatch must stay adopt-clamp: lastLogicalBounds must NOT ratchet inward"
    );
  });

  // UPDATED by PR #751 second-review C-1 (a second, coordinator-unanticipated
  // but mechanistically identical side effect discovered while implementing
  // C-1 — not something the coordinator's own C-1 assignment named, found by
  // running the full collateral suite after the core fix and tracing the
  // failure by hand before touching this assertion; see this batch's report
  // for how this was verified, same rigor as the R5-4 side effect above).
  // This test's own PURPOSE — the generation guard (gen1's stale sweep must
  // not corrupt gen2's bookkeeping) — is untouched by C-1 and still holds:
  // gen1's sweep never fires as a separate timer at all (scheduleSettleSweep
  // clears it on every write), which is unrelated to nativeEventSeenThisGen.
  // What DID change is the FINAL classification gen2's own (correctly
  // scoped) sweep reaches once it fires: the move event below is a genuine
  // external move (same modeling as every other "renderWin.emit('move')" in
  // this file), and C-1 correctly detects it as a real event instead of
  // letting the sweep's timing win a race against ever seeing one.
  it("does not let a late sweep from an earlier write consume a newer write's settle window", () => {
    const clock = createFakeClock();
    const harness = create690Fixture({ clock });
    wireNativeGeometryListeners(harness);

    // gen1 write at t=0 (settle until t=400, sweep due t=400).
    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    clock.advance(50);
    // gen2 write at t=50 (settle until t=450, sweep due t=450) -- this
    // reschedules the sweep timer, so gen1's sweep callback never actually
    // fires as a SEPARATE timer; the generation guard is what's under test
    // (gen1's stamped generation must not match writeGen by the time
    // anything checks it). x=1700 is not near the 1717 Mutter clamp either,
    // so this write's own offsetX starts at 0.
    harness.runtime.applyPetWindowBounds({
      x: 1700, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    }, { force: true });

    // Advance to just past gen1's ORIGINAL sweep due-time (t=400) but before
    // gen2's settle expires (t=450) -- if gen1's generation were wrongly
    // still "live", a stray consumption here would prematurely end gen2's
    // settle. Since scheduleSettleSweep() clears the previous timer on every
    // write, there is no separate gen1 timer left to fire at all.
    clock.advance(360); // now at t=410
    const renderWin = harness.renderWin;
    renderWin.bounds = { x: 1600, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height };
    renderWin.emit("move"); // C-1: sets nativeEventSeenThisGen=true for gen2, unconditionally; also schedules a quiet-point check due at t=510
    // gen2's OWN settle-sweep (armed at t=50, due at t=450) fires BEFORE the
    // t=510 quiet-point check the move event just scheduled (450 < 510), so
    // it is what classifies this mismatch. deriveClampObservation() returns
    // null (expected.x+width=1903 never reaches the 1920 workArea edge —
    // not clamp-explainable), landing in (b3). Pre-C-1 (git history: this
    // assertion used to read 1700, via the "reason=no-event" adopt
    // fallback, since no quiet point had ever independently flagged this
    // mismatch before the sweep grabbed it): the move event's own evidence
    // was invisible to sawUnexplainedMismatch, so lastLogicalBounds stayed
    // stuck at gen2's original 1700 despite a real move having happened.
    // Post-C-1: nativeEventSeenThisGen is true (set by the move event
    // above), so (b3) correctly rebases to actual(1600) + gen2's own
    // offset(0) = 1600. The later t=510 quiet check then finds actual
    // already matching the just-rebased expected and no-ops.
    clock.advance(150); // t=560

    assert.equal(
      harness.runtime.getPetWindowBounds().x,
      1600,
      "gen2's settle window must not have been prematurely closed by gen1's stale sweep generation (the generation-guard property this test names), AND the real move event C-1 now sees must correctly rebase gen2's own sweep, not blind-adopt it"
    );
  });

  // PR #751 second-review C-7 (Codex non-blocking NB2): the ORIGINAL
  // version of this test (git history) tried to prove the generation guard
  // by capturing gen1's sweep closure via a spied setTimeout and invoking
  // it after gen2 had already written — but scheduleSettleSweep()'s
  // callback reads `sweepGen`, a variable SHARED across every scheduling
  // call, not a value frozen into each individual closure, so the
  // "stale" closure actually read gen2's OWN CURRENT sweepGen by the time
  // it ran (trivially equal to writeGen) — what actually kept that test
  // green was runReconcile()'s (a) sameRect() no-op, not the generation
  // guard at all (documented as a finding in that test's own comment,
  // rather than silently passing off a name that didn't match what was
  // actually tested). This version instead calls the now-exposed
  // runReconcile() DIRECTLY with an explicit, frozen `gen` argument that is
  // genuinely stale relative to the CURRENT writeGen, with a genuine
  // (non-sameRect) mismatch in play, so the ONLY thing that can be
  // preventing an immediate rebase/adopt is the `gen === writeGen` check
  // itself.
  it("the settle-sweep generation guard rejects a stale generation, verified via a direct runReconcile() call with an explicit frozen gen", () => {
    const clock = createFakeClock();
    const harness = create690Fixture({ clock });
    wireNativeGeometryListeners(harness);

    // gen1 write at t=0.
    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    clock.advance(50);
    // gen2 write at t=50 (settle until t=450) -- writeGen is now 2; gen1's
    // own stamped gen (1) is what "a stale generation" means below. x=1700
    // is not near the 1717 Mutter clamp, so this write's own offsetX is 0.
    harness.runtime.applyPetWindowBounds({
      x: 1700, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    }, { force: true });

    clock.advance(50); // t=100, well within gen2's own settle window (until t=450)
    // A genuine external move -- NOT clamp-explainable (expected.x+width=1903
    // never reaches the raw 1920 workArea edge), so this is not a same-rect
    // no-op and not adopt-clamp either; the only question is which of (b2)
    // defer or (b3)/(c) rebase handles it.
    harness.renderWin.bounds = { x: 1500, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height };
    harness.renderWin.emit("move"); // also sets nativeEventSeenThisGen=true (C-1) -- deliberately, see below

    // Direct call with gen=1 (gen1's own value) while writeGen is
    // CURRENTLY 2 -- reason="settle-sweep" but gen !== writeGen, so
    // fromSettleSweep must evaluate false. If the generation guard did
    // NOT reject this (fromSettleSweep wrongly true), settleUntil would
    // be reset to 0 BEFORE the (b2) check below even runs, skipping
    // straight to (b3) -- and nativeEventSeenThisGen is true (the move
    // above set it), so (b3) would IMMEDIATELY rebase to 1500 + gen2's own
    // offset (0) = 1500, bypassing gen2's still-active settle window
    // entirely. With the guard correctly rejecting it, fromSettleSweep
    // stays false, settleUntil is untouched (still active until t=450),
    // and xEligible && now()<settleUntil routes this to (b2) DEFER
    // instead -- no state change at all.
    harness.runtime.runReconcile("settle-sweep", 1);

    assert.equal(
      harness.runtime.getPetWindowBounds().x, 1700,
      "a stale-gen direct call must be deferred (b2), not treated as gen2's own authoritative sweep (b3) -- logical must stay at gen2's own 1700, not jump to 1500"
    );
    assert.equal(harness.runtime.getViewportOffsetX(), 0, "sanity: gen2's own offset (0) must also be untouched by the rejected stale-gen call");
  });

  it("does not orphan the quiet timer when a settle sweep fires first", () => {
    const clock = createFakeClock();
    const harness = create690Fixture({ clock });
    wireNativeGeometryListeners(harness);

    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    // A native move event schedules the RECONCILE_QUIET_MS quiet timer
    // (due t=100) strictly before the SETTLE_MS sweep (due t=400).
    harness.renderWin.emit("move");
    // Advance straight to the sweep's due time; if runReconcile()'s
    // settle-sweep branch unconditionally nulled reconcileTimer (rather than
    // only doing so for reason !== "settle-sweep"), the still-pending quiet
    // timer would become an unreachable orphan with no way to verify it was
    // ever cancellable. Instead, verify no crash/double-fire occurs and the
    // pending-timer bookkeeping in the fake clock itself stays consistent
    // (nothing left pending once both have had their chance to run).
    clock.advance(400);
    assert.equal(clock.pendingCount(), 0, "both the quiet and sweep timers must have resolved without leaving an orphan");
  });

  it("marks reconcile dirty during a drag and compensates with one terminal reconcile on release", () => {
    const clock = createFakeClock();
    const harness = create690Fixture({ clock });
    wireNativeGeometryListeners(harness);

    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    clock.advance(500); // let the write's own settle fully expire

    harness.runtime.setDragLocked(true);
    harness.renderWin.bounds = {
      x: 800, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    };
    harness.renderWin.emit("move");
    clock.advance(200); // past RECONCILE_QUIET_MS -- but the drag protection must defer it
    assert.equal(
      harness.runtime.getPetWindowBounds().x, 1768,
      "reconcile must only mark dirty while dragLocked, never run"
    );

    harness.runtime.setDragLocked(false); // -> releaseReconcileProtection() -> scheduleReconcile()
    clock.advance(200);

    assert.equal(
      harness.runtime.getPetWindowBounds().x,
      851, // rebase: actualPhysicalX(800) + oldViewportOffsetX(51)
      "release must trigger exactly one terminal reconcile that correctly classifies the deferred external move as a rebase"
    );
  });

  it("marks reconcile dirty during roam animation and compensates once released", () => {
    // §6.3's exact sequencing: "保护期内 sweep 到期 -> 解除保护但不发起新写入
    // -> 断言 releaseReconcileProtection() 触发了一次静默点 reconcile；随后的
    // 真实外部移动被判为 rebase 而不是 adopt-clamp". roam=false while the
    // write's own settle-sweep resolves cleanly first (mirroring the drag
    // test above) -- roam only turns on AFTER that, so the deferred-sweep
    // generation is never left "live" across an unrelated later trigger.
    let roaming = false;
    const clock = createFakeClock();
    const harness = create690Fixture({ clock, isRoamAnimating: () => roaming });
    wireNativeGeometryListeners(harness);

    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    clock.advance(500); // the write's own settle-sweep resolves cleanly (roam not active yet)

    roaming = true;
    harness.renderWin.bounds = {
      x: 800, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    };
    harness.renderWin.emit("move");
    clock.advance(200);
    assert.equal(harness.runtime.getPetWindowBounds().x, 1768, "reconcile must not run while roam is animating");

    roaming = false;
    harness.runtime.releaseReconcileProtection(); // mirrors roam.js's own release-point call
    clock.advance(200);

    assert.equal(
      harness.runtime.getPetWindowBounds().x, 851,
      "release must trigger the deferred reconcile once roam's protection period ends"
    );
  });

  // Issue #690 batch 2 archival (plan §4.3.11), UPDATED by PR #751
  // second-review C-1 (coordinator-flagged expected side effect, verified
  // empirically as instructed rather than assumed): this used to pin a
  // KNOWN-WRONG edge case ("semantics to be revisited with P1-4"). C-1's
  // nativeEventSeenThisGen fixes it as a side effect — same mechanism as
  // C-1's own primary red test above, different specific timeline that
  // happens to trip the identical flaw.
  //
  // The test directly above deliberately keeps roam OFF until the write's
  // own settle sweep has already resolved cleanly, so no debt survives into
  // roam's protection period. This test instead has roam ALREADY active
  // when the write's SETTLE_MS sweep comes due: runReconcile("settle-sweep",
  // gen) hits the protection-period branch and records
  // `deferredSweepGen = writeGen` instead of just returning. If ZERO further
  // writes occur before release (no new applyPetWindowBounds() call ever
  // advances writeGen), that debt survives untouched all the way to
  // releaseReconcileProtection().
  //
  // A genuinely external move then lands during that same still-protected
  // window. onNativeGeometryEvent()'s renderWin.emit("move") sets
  // nativeEventSeenThisGen = true UNCONDITIONALLY (not gated on protection
  // state — see that function's own comment), and nothing resets it before
  // release's debounced quiet-point reconcile finally runs (zero new writes
  // means the generation never turns over). `fromSettleSweep` is true purely
  // because of the surviving debt — NOT because this particular mismatch is
  // clamp-explainable (deriveClampObservation() correctly returns null: an
  // 817px implied inset flunks its own `inset <= expected.width` sanity
  // check) — so (b3) is reached, and nativeEventSeenThisGen (now true)
  // correctly routes it to rebase instead of the old blind "no-event" adopt.
  //
  // Pre-C-1 (git history: this exact assertion used to read 900, not 951):
  // adopt-clamp's recomputeOffsetsFrom() computed an 868px "offset" (logical
  // 1768 vs actual 900), which the separate I2 legal-domain backstop
  // rejected (|868| >= width 203) and reset to actual with offset zeroed —
  // landing at logical X=900, silently discarding the pre-move +51 visual
  // offset. Post-C-1: rebase's formula is `actual.x + the OLD offset (+51)`
  // = 951, preserving the pre-move visual position exactly as every other
  // "real external move" case in this file already does. Confirmed red
  // (900) against the pre-C-1 code via git-show revert, green (951) after
  // restore — see this batch's commit for the revert log.
  it("a deferred settle-sweep debt surviving untouched into roam's release now correctly rebases a later external move (fixed as a side effect of C-1's event-evidence bit)", () => {
    let roaming = true; // roam protection is ALREADY active when the write lands
    const clock = createFakeClock();
    const harness = create690Fixture({ clock, isRoamAnimating: () => roaming });
    wireNativeGeometryListeners(harness);

    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    assert.equal(harness.runtime.getViewportOffsetX(), 51, "sanity: the usual 1768/1717 offset before anything moves");

    // The write's own settle sweep (SETTLE_MS=400) becomes due WHILE roam is
    // still protected -- the protection-period branch records
    // deferredSweepGen = writeGen instead of returning outright.
    clock.advance(400);
    assert.equal(harness.runtime.getPetWindowBounds().x, 1768, "still protected: the sweep must not resolve yet");

    // Zero new writes happen here -- writeGen must not advance, or the
    // debt above would no longer match and this scenario would not occur.

    // A genuinely external move (something else moved the render window)
    // arrives while STILL protected -- the protection check runs first, so
    // this also just re-marks reconcileDirty and returns unclassified. C-1:
    // onNativeGeometryEvent() still records nativeEventSeenThisGen=true here
    // regardless, since that recording is unconditional.
    harness.renderWin.bounds = {
      x: 900, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    };
    harness.renderWin.emit("move");
    clock.advance(50);
    assert.equal(harness.runtime.getPetWindowBounds().x, 1768, "still protected: the external move must not be classified yet");

    roaming = false;
    harness.runtime.releaseReconcileProtection();
    clock.advance(200); // past RECONCILE_QUIET_MS

    assert.equal(
      harness.runtime.getPetWindowBounds().x, 951,
      "fixed: the debt's fromSettleSweep reaches (b3), and nativeEventSeenThisGen (set by the external move above, unconditionally) now correctly rebases to actual(900) + the pre-move offset(51), not bare actual(900)"
    );
    // Not a discriminating assertion (both branches land here, for different
    // reasons): pre-fix, the I2 backstop explicitly zeroed it; post-fix, the
    // rebase's fresh write at x=951 simply isn't near any clamp boundary
    // either, so its own materialize naturally computes offsetX=0 — the
    // whole point of "951" is that the OLD offset was folded into the new
    // LOGICAL position instead of surviving as a separate offset value.
    assert.equal(harness.runtime.getViewportOffsetX(), 0, "the pre-move +51 offset is folded into the new logical X (951), not carried forward as a separate offset value");
  });

  it("bounds hitWin.setBounds calls to at most 2 when the hit window is constantly clamped at a genuine edge, then adopts and records hitGeometryDrift", () => {
    const clock = createFakeClock();
    const edgeLogs = [];
    const hitWin = makeWindow({ x: 1717, y: 721, width: 203, height: 209 });
    // Mutter also fully-onscreen-constrains the hit toolbar independently:
    // whatever right edge we request beyond x=1900 gets clamped back to it,
    // simulating a hit-side inset the render side hasn't learned.
    hitWin.setBounds = (next) => {
      hitWin.calls.push(["setBounds", next]);
      const maxRight = 1900;
      const clampedX = (next.x + next.width > maxRight) ? (maxRight - next.width) : next.x;
      hitWin.bounds = { ...next, x: clampedX };
    };
    const harness = create690Fixture({ hitWin, clock, edgeLog: (m) => edgeLogs.push(m) });
    wireNativeGeometryListeners(harness);

    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    harness.runtime.syncHitWin();
    // Requested hit rect's right edge sits at 1920 (outward-clipped to the
    // physical render window's right edge, 1717+203); the mock's hit-only
    // 20px inset immediately clamps it to 1900 on this first write.
    assert.equal(hitWin.calls.filter((c) => c[0] === "setBounds").length, 1);

    hitWin.emit("move");
    clock.advance(300); // first hit reconcile: bounded retry (write #2, same target)

    hitWin.emit("move");
    clock.advance(300); // second hit reconcile: retried target still mismatched -> adopt, no further write

    const setBoundsCalls = hitWin.calls.filter((c) => c[0] === "setBounds").length;
    assert.ok(setBoundsCalls <= 2, `expected <=2 total hitWin.setBounds calls, got ${setBoundsCalls}`);
    assert.ok(
      edgeLogs.some((line) => line.includes("window=hit") && line.includes("action=adopt-clamp") && line.includes("hitDrift=-20,0")),
      "must record hitGeometryDrift once adopted"
    );
  });

  // PR #751 Codex review #6 (rework batch B-3): after adopting a WM-clamped
  // outcome B for a derived target A, re-syncing with the SAME derivation
  // (the pet hasn't moved) used to compare the just-adopted B against the
  // freshly re-derived A, see them differ, and re-initiate a write to A --
  // undoing the adoption and restarting the whole retry/adopt cycle every
  // single syncHitWin() call.
  it("re-syncing with the same derived target after an adopted clamp does not re-initiate a write (no flip-flop)", () => {
    const clock = createFakeClock();
    const hitWin = makeWindow({ x: 1717, y: 721, width: 203, height: 209 });
    hitWin.setBounds = (next) => {
      hitWin.calls.push(["setBounds", next]);
      const maxRight = 1900;
      const clampedX = (next.x + next.width > maxRight) ? (maxRight - next.width) : next.x;
      hitWin.bounds = { ...next, x: clampedX };
    };
    const harness = create690Fixture({ hitWin, clock });
    wireNativeGeometryListeners(harness);

    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    harness.runtime.syncHitWin(); // write #1: derived target, clamped by the mock

    hitWin.emit("move");
    clock.advance(300); // bounded retry: write #2, same target
    hitWin.emit("move");
    clock.advance(300); // adopts the clamped outcome -- no further write

    const setBoundsCallsAfterAdopt = hitWin.calls.filter((c) => c[0] === "setBounds").length;
    assert.equal(setBoundsCallsAfterAdopt, 2, "sanity: adoption happened after exactly the bounded retry");

    // The pet hasn't moved -- syncHitWin() re-derives the exact same target
    // every time (the render window's own bounds are unchanged).
    harness.runtime.syncHitWin();
    harness.runtime.syncHitWin();
    harness.runtime.syncHitWin();

    const setBoundsCallsAfterResync = hitWin.calls.filter((c) => c[0] === "setBounds").length;
    assert.equal(
      setBoundsCallsAfterResync, setBoundsCallsAfterAdopt,
      "re-syncing with the same derived target must not re-initiate any new write"
    );
  });

  it("escape hatch keeps X offset at 0 and skips X IPC, but keeps expected-write/reconcile accounting active", () => {
    const clock = createFakeClock();
    const renderWin = makeWindow({
      x: 0, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    const harness = createRuntime({
      isLinux: true,
      renderWin,
      clock,
      displays: [{ id: 1, bounds: ISSUE_690_WORK_AREA, workArea: ISSUE_690_WORK_AREA }],
      isEdgeVirtualizationDisabled: () => true,
    });
    wireNativeGeometryListeners(harness);

    const result = harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });

    assert.equal(result.x, 1768, "materialize must not clamp X while the escape hatch is engaged -- back to physical overflow");
    assert.equal(harness.runtime.getViewportOffsetX(), 0);
    assert.ok(
      !harness.calls.some((c) => c[0] === "sendToRenderer" && c[1] === "viewport-offset-x"),
      "no viewport-offset-x IPC while the escape hatch is engaged"
    );

    // Reconcile itself must still be active: an external move well past the
    // write's settle window still gets rebased -- X offset simply stays 0
    // throughout, since the hatch keeps recomputeOffsetsFrom() from ever
    // producing a non-zero X. This is expected-write/reconcile accounting
    // continuing to work, not the whole mechanism being switched off.
    clock.advance(500);
    harness.renderWin.bounds = {
      x: 900, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    };
    harness.renderWin.emit("move");
    clock.advance(200);

    assert.equal(
      harness.runtime.getPetWindowBounds().x, 900,
      "reconcile must still rebase; only X virtualization itself is disabled"
    );
    assert.equal(harness.runtime.getViewportOffsetX(), 0, "X offset must stay 0 throughout, even while reconcile is actively rebasing");
  });

  it("I2's offset legal-domain backstop also fires from runReconcile()'s adopt-clamp branch (§12.18)", () => {
    // §12.18 asks whether the backstop fires at EVERY offset write point,
    // not just applyPetWindowBounds()'s own materialize result. This is a
    // second, independent write point: runReconcile()'s adopt-clamp branch
    // calls recomputeOffsetsFrom() directly from a genuinely reconciled
    // (lastLogicalBounds, actual) pair, which is not guaranteed to be legal
    // just because materialize's own guard already passed once earlier.
    //
    // PR #751 rework batch A-1 note: this scenario must be genuinely
    // clamp-explainable now, not just "any mismatch within settle" — a
    // non-explainable mismatch within settle is now DEFERRED (Codex #1), not
    // adopted, so it would never reach the adopt-clamp branch this test
    // exists to exercise. The 1000-wide default workArea's right edge is the
    // boundary: write x=950 (width=100, legal offset 50 — right edge sits
    // exactly at the workArea boundary, satisfying deriveClampObservation's
    // "genuinely reached the boundary it was clamped against" check), then a
    // late-discovered clamp lands actual at x=800 — single-axis, inset=100
    // relative to THIS write's own snapshot (1000-(800+100)=100), right at
    // deriveClampObservation's own inset<=width legality ceiling, so it's
    // still classified as clamp-explainable. Recomputing the offset from the
    // ORIGINAL logical intent (950) against this actual (800) gives 150 —
    // clearly illegal (>= width) — which is exactly the case the backstop
    // must catch from INSIDE the adopt-clamp branch, not materialize's own.
    const clock = createFakeClock();
    const edgeLogs = [];
    const harness = createRuntime({ isLinux: true, clock, edgeLog: (m) => edgeLogs.push(m) });
    wireNativeGeometryListeners(harness);

    harness.runtime.applyPetWindowBounds({ x: 950, y: 20, width: 100, height: 100 });
    assert.equal(harness.runtime.getViewportOffsetX(), 50, "sanity: the original write itself must still be legal");

    harness.renderWin.bounds = { x: 800, y: 20, width: 100, height: 100 };
    harness.renderWin.emit("move");
    clock.advance(150);

    assert.ok(
      edgeLogs.some((line) => line.includes("edge-offset-out-of-range")),
      "the backstop must fire from the adopt-clamp branch too, not just materialize's own result"
    );
    assert.equal(harness.runtime.getViewportOffsetX(), 0);
    const bounds = harness.runtime.getPetWindowBounds();
    assert.equal(bounds.x, 800, "lastLogicalBounds must hard-resync to actual, not stay at the polluted original logical value");
    assert.equal(bounds.y, 20);
  });

  // PR #751 Codex review #7 (rework batch B-4): recomputeOffsetsFrom()'s
  // out-of-range branch used to only zero X offset and hard-reset
  // lastLogicalBounds, then unconditionally fall through to the Y offset
  // computation at the end of the function — which used the STALE `logical.y`
  // parameter (pre-reset) against the NEW actualPhysical.y, reintroducing a
  // non-zero Y offset even though the whole point of the reset was "logical
  // follows physical, BOTH offsets zero".
  it("recomputeOffsetsFrom's out-of-range branch also zeros Y offset (hard resync means BOTH offsets, not just X)", () => {
    const clock = createFakeClock();
    const harness = createRuntime({ isLinux: true, clock });

    harness.runtime.applyPetWindowBounds({ x: 10, y: -20, width: 100, height: 100 });
    assert.equal(harness.runtime.getViewportOffsetY(), 20, "sanity: the write's own top-lift clamp (Y=-20 above workArea) produces a legitimate offset");

    // No native move event at all -- the settle-sweep (armed at write time,
    // due SETTLE_MS later) is what discovers this mismatch, with ZERO prior
    // quiet-point observations, so it takes the "no-event" adopt fallback
    // (runReconcile()'s (b3) else branch) regardless of clamp-explainability
    // — exactly the path that can hand recomputeOffsetsFrom() an arbitrarily
    // large, illegal offset (Codex's own numbers: logical(10,-20),
    // actual(300,0), width=100).
    harness.renderWin.bounds = { x: 300, y: 0, width: 100, height: 100 };
    clock.advance(500); // past SETTLE_MS(400)

    assert.equal(harness.runtime.getViewportOffsetX(), 0, "X offset must be zeroed by the out-of-range backstop");
    assert.equal(harness.runtime.getViewportOffsetY(), 0, "Y offset must ALSO be zeroed by the same backstop, not left at a stale non-zero value");
    const bounds = harness.runtime.getPetWindowBounds();
    assert.equal(bounds.x, 300, "logical must follow physical exactly");
    assert.equal(bounds.y, 0);
  });

  // PR #751 Codex review #11 (rework batch B-6): resendViewportOffsets()
  // consolidates did-finish-load's two separate sendToRenderer calls into
  // one, but also narrows X's behavior — main.js used to unconditionally
  // resend viewport-offset-x on every single reload, even when it was (as on
  // Windows/macOS, always) 0. Y keeps the old unconditional-resend behavior
  // since the renderer has no other way to learn the current value after a
  // reload wipes its in-memory state.
  it("resendViewportOffsets() always resends Y but never sends viewport-offset-x when X is 0 (Windows/macOS reload)", () => {
    const harness = createRuntime({ isWin: true }); // offsetX is always 0 off Linux
    harness.calls.length = 0; // construction itself sends nothing, but keep this test independent of that fact

    harness.runtime.resendViewportOffsets();

    const sends = harness.calls.filter((c) => c[0] === "sendToRenderer");
    assert.deepEqual(
      sends, [["sendToRenderer", "viewport-offset", 0]],
      "Y must always be resent (even at 0); viewport-offset-x must not be sent at all when X is 0"
    );
  });

  it("resendViewportOffsets() resends both Y and a genuine non-zero X (Linux edge-virtualization context)", () => {
    const harness = create690Fixture();

    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    assert.equal(harness.runtime.getViewportOffsetX(), 51, "sanity: the write's own Mutter clamp (1768 -> 1717) produces a genuine non-zero X offset");
    harness.calls.length = 0; // isolate the resend call from the write's own initial sends

    harness.runtime.resendViewportOffsets();

    const sends = harness.calls.filter((c) => c[0] === "sendToRenderer");
    assert.deepEqual(
      sends,
      [
        ["sendToRenderer", "viewport-offset", 0],
        ["sendToRenderer", "viewport-offset-x", 51],
      ],
      "both Y and the genuine non-zero X offset must be resent"
    );
  });

  // PR #751 Codex deep review — rework batch A. Each test below reproduces
  // the reviewer's own exact counter-example timeline; coordinator-verified
  // independently before assigning the fix.
  describe("PR #751 rework batch A: reconcile classification, write-time snapshots, inset confirmation, eligibility gating", () => {
    it("Codex #1: an unexplainable mismatch inside settle DEFERS instead of adopting, then rebases once settle expires", () => {
      // t0 write (500,20). t20 external move to (550,30) — two-axis, never
      // clamp-explainable. t120 quiet point: still well within SETTLE_MS(400)
      // of the t0 write. Pre-fix this adopted immediately (any mismatch
      // within settle was accepted) and, because adopting resets `expected`
      // to match `actual`, nothing ever rebased afterward even past t400 —
      // there was nothing left to reconcile against. Post-fix: t120 defers
      // (A-1's (b2)); the repeated 100ms re-check chain this arms eventually
      // runs past t400, at which point the independent settle-sweep (armed
      // at t0, due at t400) fires first and rebases, since an earlier quiet
      // point already flagged this exact mismatch as unexplained
      // (sawUnexplainedMismatch) — logical follows actual (550,30) plus the
      // old (zero) offset.
      const clock = createFakeClock();
      const harness = createRuntime({ isLinux: true, clock });
      wireNativeGeometryListeners(harness);

      harness.runtime.applyPetWindowBounds({ x: 500, y: 20, width: 100, height: 100 });
      assert.equal(harness.runtime.getViewportOffsetX(), 0, "sanity: 500 isn't near any clamp boundary");

      clock.advance(20);
      harness.renderWin.bounds = { x: 550, y: 30, width: 100, height: 100 };
      harness.renderWin.emit("move");
      clock.advance(100); // t=120: past RECONCILE_QUIET_MS, well within SETTLE_MS(400)

      assert.equal(
        harness.runtime.getPetWindowBounds().x, 500,
        "must defer, not adopt: logical bounds untouched while still inside settle"
      );
      assert.equal(harness.runtime.getViewportOffsetX(), 0, "offset untouched while deferred");

      clock.advance(300); // t=420: past SETTLE_MS(400) -- the deferred chain must have rebased by now

      const bounds = harness.runtime.getPetWindowBounds();
      assert.equal(bounds.x, 550, "once settle expires, the deferred mismatch rebases: logical follows actual(550) + old offset(0)");
      assert.equal(bounds.y, 30, "Y follows the same rebase");
    });

    it("Codex #2: a write-time clamp-eligibility snapshot survives clearObservedClampInsets() landing before the late actual arrives", () => {
      // Write x=1768 while inset=40 is already learned -- the prediction
      // basis (THIS write's OWN snapshot) clamps to physical X=1677
      // (1920-40-203), recorded as expectedWrite.clampBounds.rightBound=1880.
      // clearObservedClampInsets() then wipes the CURRENT table (simulating a
      // display-metrics-changed event landing in between) down to inset=0.
      // Advance PAST this write's own SETTLE_MS so the classification hinges
      // purely on clamp-explainability, not the settle-window grace period
      // (which would otherwise mask the bug either way). THEN a late actual
      // arrives reflecting the WM's TRUE inset having ALSO independently
      // drifted to 60 (1920-60-203=1657) — unrelated to our table being
      // cleared, just a coincidentally-timed second change. Pre-fix,
      // runReconcile() recomputed the comparison boundary FRESH via
      // resolveClampAwareBounds(wa) at reconcile time, which now (post-clear)
      // reads inset=0 -> effectiveRight=1920 -- and 1677+203=1880 < 1920, so
      // deriveClampObservation() wrongly returns null (not explainable),
      // misclassifying this genuinely-clamped write as an external move and
      // ratcheting logical inward via rebase: actual(1657) + the original
      // write's own offset(91) = 1748. Post-fix: the snapshot's OWN
      // clampBounds (1880, frozen at write time) is used instead, so
      // 1677+203=1880 < 1880 is false -- still classified as adopt-clamp,
      // keeping logical at 1768 (only the offset absorbs the new 111px gap).
      const clock = createFakeClock();
      const renderWin = makeInsetMutterClampedWindow(
        { x: 0, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height },
        { rightInset: 40 }
      );
      const harness = create690Fixture({ renderWin, clock });
      wireNativeGeometryListeners(harness);

      // Learn inset=40 first (two consistent observations, A-3).
      harness.runtime.applyPetWindowBounds({
        x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
      });
      harness.renderWin.emit("move");
      clock.advance(150);
      harness.runtime.applyPetWindowBounds({
        x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
      }, { force: true });
      harness.renderWin.emit("move");
      clock.advance(150);
      assert.equal(harness.runtime.getObservedClampInset(1, "right"), 40, "sanity: inset learned before the scenario starts");

      // The write whose OWN snapshot must survive the clear below.
      harness.runtime.applyPetWindowBounds(
        { x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height },
        { force: true }
      );
      assert.equal(renderWin.bounds.x, 1677, "prediction basis: clamped using the learned inset=40");
      assert.equal(harness.runtime.getViewportOffsetX(), 91, "sanity: 1768-1677");

      harness.runtime.clearObservedClampInsets();
      assert.equal(harness.runtime.getObservedClampInset(1, "right"), 0, "table cleared -- but the write above already froze its own snapshot");

      clock.advance(450); // past this write's own SETTLE_MS(400) -- no generous accept left to mask the bug

      // Late actual: the WM's TRUE usable edge independently drifted to
      // inset=60 (not the mock's original 40) -- 1920-60-203=1657.
      harness.renderWin.bounds = { x: 1657, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height };
      harness.renderWin.emit("move");
      clock.advance(150);

      assert.equal(
        harness.runtime.getPetWindowBounds().x, 1768,
        "must stay adopt-clamp via the write's OWN snapshot boundary (1880): logical stays at 1768, not ratcheted to the rebase value 1748 (actual 1657 + old offset 91)"
      );
    });

    it("Codex #3: a single external one-off mismatch never overwrites the learned inset — needs a second CONSISTENT observation, exactly like initial learning", () => {
      // Inset=40 already learned. An external move (not a self-write) shifts
      // actual from 1677 to 1657 -- single-axis, sitting exactly at the
      // boundary the write's own snapshot used, so it's still classified as
      // clamp-explainable with a candidate inset of 60. Pre-fix (no pending-
      // candidate gate), this ONE observation alone would have been written
      // straight to the learned table and never correctable back. Post-fix:
      // it only becomes a pending candidate (still != the just-committed 40,
      // so it does not confirm anything) -- the learned table stays at 40.
      const clock = createFakeClock();
      const renderWin = makeInsetMutterClampedWindow(
        { x: 0, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height },
        { rightInset: 40 }
      );
      const harness = create690Fixture({ renderWin, clock });
      wireNativeGeometryListeners(harness);

      harness.runtime.applyPetWindowBounds({
        x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
      });
      harness.renderWin.emit("move");
      clock.advance(150);
      harness.runtime.applyPetWindowBounds({
        x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
      }, { force: true });
      harness.renderWin.emit("move");
      clock.advance(150);
      assert.equal(harness.runtime.getObservedClampInset(1, "right"), 40, "sanity: inset learned before the scenario starts");

      // A one-off external move -- NOT a new write, no new expectedWrite
      // snapshot; the LAST write's snapshot (boundary 1880) is still current.
      harness.renderWin.bounds = { x: 1657, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height };
      harness.renderWin.emit("move");
      clock.advance(150);

      assert.equal(
        harness.runtime.getObservedClampInset(1, "right"), 40,
        "a single external one-off observation must not overwrite the already-learned inset"
      );
    });

    it("A-4 Windows context: a genuine position mismatch rebases — adopt-clamp never applies off Linux", () => {
      const clock = createFakeClock();
      const harness = createRuntime({ isWin: true, isLinux: false, clock });
      wireNativeGeometryListeners(harness);

      harness.runtime.applyPetWindowBounds({ x: 200, y: 100, width: 100, height: 100 });
      assert.equal(harness.runtime.getViewportOffsetX(), 0, "X offset is always 0 off Linux");

      // A single-axis move that WOULD have been clamp-explainable on Linux
      // (sitting exactly at this fixture's default 1000-wide workArea's
      // right edge) must still just rebase on Windows -- adopt-clamp is not
      // a concept here at all (A-4: xEligible is always false off Linux).
      harness.renderWin.bounds = { x: 900, y: 100, width: 100, height: 100 };
      harness.renderWin.emit("move");
      clock.advance(150);

      const bounds = harness.runtime.getPetWindowBounds();
      assert.equal(bounds.x, 900, "logical must follow actual directly -- physical is truth off Linux");
      assert.equal(bounds.y, 100);
      assert.equal(harness.runtime.getViewportOffsetX(), 0, "X offset stays 0 throughout");
      assert.ok(
        harness.calls.some((c) => c[0] === "repositionAnchoredSurfaces" || c[0] === "syncHitWin"),
        "syncDerivedSurfaces must still run on the Windows rebase path"
      );
    });

    it("treats a Windows-only 1px size readback as native rounding without feeding it back through setBounds", () => {
      const clock = createFakeClock();
      const edgeLogs = [];
      const renderWin = makeWindow({ x: 0, y: 0, width: 206, height: 206 });
      const harness = createRuntime({
        isWin: true,
        isLinux: false,
        clock,
        renderWin,
        edgeLog: (message) => edgeLogs.push(message),
      });
      wireNativeGeometryListeners(harness);

      harness.runtime.applyPetWindowBounds({ x: 300, y: 200, width: 206, height: 206 });
      const writesBeforeReadback = renderWin.calls.filter((call) => call[0] === "setBounds").length;

      // Windows at fractional display scale can report the just-written
      // native window one DIP wider while leaving its position unchanged.
      renderWin.bounds = { x: 300, y: 200, width: 207, height: 206 };
      renderWin.emit("resize");
      clock.advance(500);

      assert.deepEqual(
        harness.runtime.getPetWindowBounds(),
        { x: 300, y: 200, width: 207, height: 206 },
        "public bounds keep their existing live-size contract while logical position stays unchanged"
      );
      assert.equal(
        renderWin.calls.filter((call) => call[0] === "setBounds").length,
        writesBeforeReadback,
        "reconcile must not feed the rounded native width back through setBounds"
      );
      assert.ok(
        !edgeLogs.some((line) => line.includes("edge-reconcile")),
        "expected Windows size rounding must not be logged as a rebase"
      );
    });

    it("does not classify a Windows hit-window 1px size readback as an external grab", () => {
      const clock = createFakeClock();
      const edgeLogs = [];
      const hitWin = makeWindow({ x: 0, y: 0, width: 1, height: 1 });
      hitWin.setBounds = (next) => {
        hitWin.calls.push(["setBounds", next]);
        hitWin.bounds = { ...next, width: next.width + 1 };
      };
      const harness = createRuntime({
        isWin: true,
        isLinux: false,
        clock,
        hitWin,
        edgeLog: (message) => edgeLogs.push(message),
      });
      wireNativeGeometryListeners(harness);

      harness.runtime.applyPetWindowBounds({ x: 300, y: 200, width: 206, height: 206 });
      harness.runtime.syncHitWin();
      hitWin.emit("resize");
      clock.advance(750);

      const writesAfterRoundingAdoption = hitWin.calls.filter((call) => call[0] === "setBounds").length;
      harness.runtime.syncHitWin();
      assert.equal(
        hitWin.calls.filter((call) => call[0] === "setBounds").length,
        writesAfterRoundingAdoption,
        "the settled rounding outcome must be reused instead of rewritten on the next hit sync"
      );
      assert.ok(
        !edgeLogs.some((line) => line.includes("edge-hit-external-move-candidate")),
        "a size-only native rounding readback must never enter the two-sample external-grab path"
      );
    });

    it("keeps edge reconciliation diagnostics silent unless CLAWD_WINDOW_DEBUG=1", () => {
      const originalDebug = process.env.CLAWD_WINDOW_DEBUG;
      const originalWarn = console.warn;
      const warnings = [];
      console.warn = (message) => warnings.push(String(message));

      try {
        delete process.env.CLAWD_WINDOW_DEBUG;
        const quietClock = createFakeClock();
        const quietHarness = createRuntime({ isWin: true, isLinux: false, clock: quietClock });
        wireNativeGeometryListeners(quietHarness);
        quietHarness.runtime.applyPetWindowBounds({ x: 200, y: 100, width: 100, height: 100 });
        quietHarness.renderWin.bounds = { x: 400, y: 100, width: 100, height: 100 };
        quietHarness.renderWin.emit("move");
        quietClock.advance(150);
        assert.deepEqual(warnings, [], "normal startup/runtime must not emit edge diagnostics");

        process.env.CLAWD_WINDOW_DEBUG = "1";
        const debugClock = createFakeClock();
        const debugHarness = createRuntime({ isWin: true, isLinux: false, clock: debugClock });
        wireNativeGeometryListeners(debugHarness);
        debugHarness.runtime.applyPetWindowBounds({ x: 200, y: 100, width: 100, height: 100 });
        debugHarness.renderWin.bounds = { x: 400, y: 100, width: 100, height: 100 };
        debugHarness.renderWin.emit("move");
        debugClock.advance(150);
        assert.ok(
          warnings.some((line) => line.includes("edge-reconcile") && line.includes("action=rebase")),
          "the explicit debug switch must retain the diagnostic output"
        );
      } finally {
        console.warn = originalWarn;
        if (originalDebug === undefined) delete process.env.CLAWD_WINDOW_DEBUG;
        else process.env.CLAWD_WINDOW_DEBUG = originalDebug;
      }
    });
  });
});

// PR #751 Codex second-review (batch C). Codex re-reviewed rework batch B's
// own new code and found 5 further blocking issues plus 2 non-blocking ones,
// concentrated in the reconcile machinery batch A/B had just reworked.
describe("PR #751 second-review batch C: event-evidence bit, per-side clamp eligibility, hit snapshot atomicity, inset candidate lifecycle", () => {
  // C-1 (Codex B1, P0): reproduces Codex's own counter-example almost
  // exactly — a burst of external-move events, each landing well inside the
  // PREVIOUS event's RECONCILE_QUIET_MS window, so scheduleReconcile()'s
  // clearTimeout/reschedule means the quiet-point check never once actually
  // runs during the whole burst. Meanwhile the write's own settle sweep is
  // on a completely independent, unaffected timer (armed once at write
  // time), so it fires first and is the ONLY thing that ever classifies this
  // mismatch. Under A-1's retired sawUnexplainedMismatch (only ever set
  // FROM WITHIN a quiet-point (b2) call), the flag stays false the entire
  // time — even though 5 real events genuinely happened — misclassifying a
  // real external move as "nothing happened, blind-adopt".
  //
  // Numbers chosen so the two branches cleanly diverge WITHOUT also
  // incidentally tripping the separate I2 offset-out-of-range backstop in
  // BOTH branches (which would still prove the fix but muddy the contrast
  // with a second mechanism): original write x=1000 (single 690-fixture
  // display, no Mutter clamp at x=1000, so offsetX starts at 0, not 51) —
  // final actual x=850 is far enough from 1000 that deriveClampObservation
  // can't explain it (expected.x+width=1203 never even reaches the 1920
  // workArea edge), but the |logical - actual| delta (150) still stays
  // under the I2 legal-domain width (203), so the adopt branch's own
  // recomputeOffsetsFrom() takes its NORMAL (not out-of-range) path too —
  // isolating the contrast to exactly the (b3) branch decision this fixes.
  it("C-1: a burst of external-move events landing faster than the quiet debounce still gets rebased by the settle sweep, not blind-adopted as if nothing happened", () => {
    const clock = createFakeClock();
    const harness = create690Fixture({ clock });
    wireNativeGeometryListeners(harness);

    harness.runtime.applyPetWindowBounds({
      x: 1000, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    assert.equal(harness.runtime.getViewportOffsetX(), 0, "sanity: x=1000 is nowhere near the 1717 Mutter clamp, no initial offset");

    // Codex's own timeline: t=20/100/180/260/340, each gap (80ms) shorter
    // than RECONCILE_QUIET_MS(100), so every move cancels the previous
    // event's not-yet-fired quiet timer before it can ever run.
    const positions = [950, 920, 890, 870, 850];
    const eventTimes = [20, 100, 180, 260, 340];
    let clockAt = 0;
    for (let i = 0; i < positions.length; i++) {
      clock.advance(eventTimes[i] - clockAt);
      clockAt = eventTimes[i];
      harness.renderWin.bounds = {
        x: positions[i], y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
      };
      harness.renderWin.emit("move");
    }
    // Sanity: none of the 5 quiet timers ever got the chance to fire (each
    // would have called runReconcile("native-quiet") and, pre-fix, this
    // assertion would already be moot since sawUnexplainedMismatch would
    // have been set by whichever one fired first — the burst's whole point
    // is that none of them do).
    assert.equal(harness.runtime.getPetWindowBounds().x, 1000, "sanity: no quiet point has fired yet, logical must still read the original write");

    clock.advance(400 - clockAt); // t=400: the write's OWN settle sweep (armed at t=0) fires first
    assert.equal(
      harness.runtime.getPetWindowBounds().x, 850,
      "the settle sweep must rebase to the actual position a real event chain reported, not adopt-clamp it as if nothing had happened"
    );
    assert.equal(harness.runtime.getViewportOffsetX(), 0, "rebase's fresh write at x=850 (no clamp there either) resets offset to 0");
  });

  // D-1 (Codex third-review #1, blocking): reproduces Codex's own
  // counter-example. gen1's OWN native move echo — real BrowserWindow
  // geometry events are asynchronous, so it can arrive well after gen2 has
  // already started — lands LATE and sets nativeEventSeenThisGen=true for
  // gen2, even though it is pure stale evidence about gen1's write settling,
  // not gen2's. A quiet point then observes actual === expected (gen2's own
  // write landed exactly as requested) and takes (a) — pre-fix, (a) left
  // the bit untouched, so it stayed "true" on that stale echo. A LATER,
  // genuinely event-less silent WM reposition (no move event fires for it
  // at all) then reaches the settle sweep with the bit still wrongly true,
  // misreading "no evidence for THIS specific mismatch" as "a real event
  // happened", and REBASES a silent WM clamp straight into logical — a
  // ratchet variant of the exact class C-1 fixed, just entering through (a)
  // instead of the sweep path directly.
  it("D-1: a stale native-move echo consumed at a quiet-point (a) must not authorize a LATER, genuinely event-less silent reposition to rebase", () => {
    const clock = createFakeClock();
    const harness = create690Fixture({ clock });
    wireNativeGeometryListeners(harness);

    harness.runtime.applyPetWindowBounds({
      x: 1000, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    clock.advance(10);
    // gen2 write -- resets nativeEventSeenThisGen=false (a fresh generation
    // has seen no events yet). x=900 is nowhere near the 1717 Mutter clamp,
    // so this write's own offsetX starts at 0. settleUntil = 10+400 = 410.
    harness.runtime.applyPetWindowBounds({
      x: 900, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    }, { force: true });

    clock.advance(20); // t=30: gen1's own async move echo arrives late
    // Bounds are UNCHANGED (still exactly gen2's own 900) -- this is a pure
    // echo of gen1's write settling, carrying no information about gen2 at
    // all, but onNativeGeometryEvent() sets the bit unconditionally anyway.
    harness.renderWin.emit("move");

    clock.advance(100); // t=130: the quiet timer the echo armed fires
    assert.equal(
      harness.runtime.getPetWindowBounds().x, 900,
      "sanity: the echo caused no actual change, so this quiet point must land on (a) sameRect, not rebase anything yet"
    );

    clock.advance(80); // t=210 (200ms after gen2's own write): a genuinely
    // event-less silent WM reposition -- deliberately NOT emitting "move",
    // modeling a change no native event ever reports at all.
    harness.renderWin.bounds = {
      x: 850, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    };

    clock.advance(200); // t=410: gen2's own settle sweep (armed at t=10, due at t=410) fires
    assert.equal(
      harness.runtime.getPetWindowBounds().x, 900,
      "the settle sweep must adopt-clamp the silent reposition (logical stays at gen2's own 900, absorbed as an offset) -- NOT rebase it into logical as if a real event had reported it"
    );
    assert.equal(
      harness.runtime.getViewportOffsetX(), 50,
      "the 850 physical / 900 logical gap must be absorbed as a +50 offset (adopt), not zeroed by a fresh rebase write"
    );
  });

  it("D-1 companion: a native event consumed by adopt-clamp must not authorize a later silent mismatch to rebase", () => {
    const clock = createFakeClock();
    const renderWin = makeInsetMutterClampedWindow(
      { x: 0, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height },
      { rightInset: 40 }
    );
    const harness = create690Fixture({ renderWin, clock });
    wireNativeGeometryListeners(harness);

    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    renderWin.emit("move");
    clock.advance(150); // t=150: (b1) has fully explained and adopted inset=40

    assert.equal(harness.runtime.getPetWindowBounds().x, 1768, "sanity: the explained clamp must preserve logical X");
    assert.equal(harness.runtime.getViewportOffsetX(), 91, "sanity: 1768 logical - 1677 physical = 91");

    clock.advance(50); // t=200
    renderWin.bounds = {
      x: 1600, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    }; // a later silent, unexplainable mismatch -- deliberately no move event

    clock.advance(200); // t=400: the original write's settle sweep classifies it
    assert.equal(
      harness.runtime.getPetWindowBounds().x,
      1768,
      "the already-consumed clamp event must not turn this later no-event mismatch into a rebase"
    );
    assert.equal(
      harness.runtime.getViewportOffsetX(),
      168,
      "the silent 1600 physical / 1768 logical gap must be adopted as offset, not ratcheted into logical"
    );
  });

  // D-1 verification matrix item 4: after (a) consumes a stale echo, a
  // GENUINE later external event must still correctly re-arm the bit and
  // rebase -- the D-1 fix narrows evidence to "not stale", it must not make
  // the bit permanently inert.
  it("D-1 (verification item 4): a genuine external move arriving AFTER a quiet-point (a) consumption still correctly re-arms the bit and rebases", () => {
    const clock = createFakeClock();
    const harness = create690Fixture({ clock });
    wireNativeGeometryListeners(harness);

    harness.runtime.applyPetWindowBounds({
      x: 1000, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    clock.advance(10);
    harness.runtime.applyPetWindowBounds({
      x: 900, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    }, { force: true });

    clock.advance(20); // t=30: stale echo, no actual change
    harness.renderWin.emit("move");
    clock.advance(100); // t=130: quiet point consumes it via (a)
    assert.equal(harness.runtime.getPetWindowBounds().x, 900, "sanity: (a) consumed the stale echo, no rebase yet");

    clock.advance(70); // t=200 (190ms after gen2's write): a GENUINE external move this time
    harness.renderWin.bounds = {
      x: 700, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    };
    harness.renderWin.emit("move"); // a real event -- must re-arm nativeEventSeenThisGen

    clock.advance(250); // t=450: past gen2's own settle (410) and whatever quiet/defer cycles land in between
    assert.equal(
      harness.runtime.getPetWindowBounds().x, 700,
      "the genuine external move after the consumption point must still correctly rebase (the bit must have been re-armed, not left permanently inert by D-1's fix)"
    );
    assert.equal(harness.runtime.getViewportOffsetX(), 0, "rebase's fresh write at x=700 (no clamp there either) resets offset to 0");
  });

  // Structural note (not a code change): runHitReconcile() has NO
  // equivalent "blind sweep fallback" for C-1 to fix. Unlike the render
  // side's scheduleSettleSweep() (an unconditional timer armed once at
  // WRITE time, independent of whether any native event ever arrives),
  // the hit side has no settle-sweep timer at all — runHitReconcile() is
  // reached exclusively via scheduleHitReconcile(), which is exclusively
  // called from onHitNativeGeometryEvent(), which only ever fires in
  // direct response to a real native hit-window move/resize event. There is
  // no code path where runHitReconcile() executes without a native event
  // having triggered it in the first place, so there is no "was there an
  // event, or did a blind timer fire instead" ambiguity for a bit like
  // nativeEventSeenThisGen to resolve — the mere fact it is running already
  // IS the event. (Verified by grep: no hitSweepGen/hitSettleSweep-style
  // state exists anywhere in this file.)

  // C-2 (Codex B2): reproduces Codex's own dual-display counter-example.
  // Two displays [0,1000) and [1000,2000) side by side. A write at x=900
  // width=100 has its right edge (1000) sitting EXACTLY on the internal
  // seam — clampBounds.rightBound must be null there (an adjacent display
  // continues past it, not an outer edge), while clampBounds.leftBound is
  // non-null (x=0 IS the outer-left edge for this topology). An external
  // move to actual x=880 is an 8-ish-percent leftward drift — genuinely
  // unexplainable noise, not a real clamp, since the side it would have to
  // be explained through (right) was never eligible.
  //
  // Pre-C-2: deriveClampObservation() fell back to the RAW workArea
  // boundary (wa.x+wa.width=1000) whenever clampBounds.rightBound was null
  // — the exact same numeric value an outer-edge clamp there WOULD have
  // used, so the seam-side mismatch was indistinguishable from a genuine
  // clamp and got adopted (inset=20, viewportOffsetX=20), silently
  // swallowing a real external move into a fabricated "clamp".
  // Post-C-2: a null bound on the side dx implicates returns null
  // immediately — the mismatch falls through to (c)'s unconditional
  // rebase, correctly following the external move instead.
  it("C-2: a seam-side mismatch is no longer explained away via the OTHER side's boundary — per-side eligibility, not the old raw-workArea fallback", () => {
    const clock = createFakeClock();
    const renderWin = makeWindow({ x: 900, y: 100, width: 100, height: 100 });
    const harness = createRuntime({
      isWin: false,
      isLinux: true,
      renderWin,
      clock,
      displays: [
        { id: 1, bounds: { x: 0, y: 0, width: 1000, height: 800 }, workArea: { x: 0, y: 0, width: 1000, height: 800 } },
        { id: 2, bounds: { x: 1000, y: 0, width: 1000, height: 800 }, workArea: { x: 1000, y: 0, width: 1000, height: 800 } },
      ],
    });
    wireNativeGeometryListeners(harness);

    harness.runtime.applyPetWindowBounds({ x: 900, y: 100, width: 100, height: 100 });
    assert.equal(harness.runtime.getViewportOffsetX(), 0, "sanity: x=900 isn't clamped by anything at write time (right edge sits exactly on the seam, not past any outer boundary)");

    // Let the write's own settle sweep resolve first (actual still matches
    // expected at this point — a clean no-op (a) classification), so the
    // LATER external move below is classified by a plain quiet-point check,
    // not entangled with settle-sweep timing (that's C-1's own concern, not
    // C-2's).
    clock.advance(500); // past SETTLE_MS(400)
    assert.equal(harness.runtime.getPetWindowBounds().x, 900, "sanity: nothing moved yet");

    renderWin.bounds = { x: 880, y: 100, width: 100, height: 100 };
    renderWin.emit("move");
    clock.advance(150); // past RECONCILE_QUIET_MS, settle already long expired -- lands in (c)

    assert.equal(
      harness.runtime.getPetWindowBounds().x, 880,
      "the seam-side mismatch must be rebased (logical follows the real external move), not adopted as a fabricated clamp"
    );
    assert.equal(harness.runtime.getViewportOffsetX(), 0, "a fresh rebase write at x=880 (not clamped by anything either) must not carry forward the old adopt-clamp's fabricated inset offset");
  });

  // D-3 matrix gap 1 (Codex third-review non-blocking #2): C-2 tightened
  // deriveClampObservation() to check only the relevant side's OWN bound —
  // this is the mirror-image regression guard, proving that per-side check
  // does NOT over-correct into rejecting a genuine clamp on the eligible
  // side itself. Same two-display topology as C-2 (left=eligible outer
  // edge, right=ineligible internal seam for a write on display 1), but
  // this time the mismatch is a REAL, yet-unlearned LEFT-edge inset (e.g. a
  // screen-edge dock) that the software's own materialize did not predict.
  it("D-3 (matrix gap 1): a genuine LEFT-edge clamp on the ELIGIBLE side is still correctly adopted — per-side eligibility does not over-reject the eligible side itself", () => {
    const clock = createFakeClock();
    // Constructed away from x=0 deliberately: if the mock's initial bounds
    // already happened to match the write's own materialized physical
    // target, applyPetWindowBounds()'s own same-rect skip
    // (`if (opts.force || !sameRect(cur, m.bounds)) win.setBounds(...)`)
    // would never call setBounds() at all, and this mock's own inset
    // simulation (and therefore the whole adopt-clamp reconcile path this
    // test exists to exercise) would never run — found empirically while
    // verifying this test actually exercises deriveClampObservation() at
    // all, not just the write-time materialize.
    const renderWin = makeWindow({ x: 500, y: 100, width: 100, height: 100 });
    renderWin.setBounds = (next) => {
      renderWin.calls.push(["setBounds", next]);
      // The software's own materialize predicts physical=max(logical, 0)
      // (raw leftBound=0, no inset learned yet) -- this mock simulates a
      // REAL WM enforcing a further 20px inset past that, same pattern as
      // makeInsetMutterClampedWindow() but on the left edge instead.
      const clampedX = next.x < 20 ? 20 : next.x;
      renderWin.bounds = { ...next, x: clampedX };
      renderWin.emit("move");
    };
    const harness = createRuntime({
      isWin: false,
      isLinux: true,
      renderWin,
      clock,
      displays: [
        { id: 1, bounds: { x: 0, y: 0, width: 1000, height: 800 }, workArea: { x: 0, y: 0, width: 1000, height: 800 } },
        { id: 2, bounds: { x: 1000, y: 0, width: 1000, height: 800 }, workArea: { x: 1000, y: 0, width: 1000, height: 800 } },
      ],
    });
    wireNativeGeometryListeners(harness);

    // x=-20 requests past the outer-left edge -- software predicts
    // physical=0 (max(-20, leftBound 0)), but the mock's own emit("move")
    // (fired synchronously inside its setBounds() override) reports the
    // REAL, further-clamped actual=20 before this call even returns.
    harness.runtime.applyPetWindowBounds({ x: -20, y: 100, width: 100, height: 100 });
    clock.advance(150); // past RECONCILE_QUIET_MS -- classifies the predicted(0) vs actual(20) mismatch

    assert.equal(
      harness.runtime.getPetWindowBounds().x, -20,
      "the genuine left-edge clamp must still be adopted (logical stays at the original -20 request) -- eligible-side classification must not have been over-corrected into rejecting a real clamp too"
    );
    assert.equal(
      harness.runtime.getViewportOffsetX(), -40,
      "offset must absorb the full logical(-20)-to-actual(20) gap via recomputeOffsetsFrom(), confirming this landed in (b1) adopt-clamp (not a rebase, which would have used a fresh materialize instead)"
    );
  });

  // C-3 (Codex B3): reproduces Codex's own timeline. lastHitWorkArea/
  // lastHitClampBounds used to refresh unconditionally on every syncHitWin()
  // call, including the two branches that do NOT write anything (same-target
  // no-op, and reusing an already-adopted outcome) — so a table change
  // landing between two such no-op calls silently moved the judging basis
  // out from under a rect that was never actually re-written.
  //
  // Test design note (found empirically, not assumed, after an earlier
  // Mutter-inset-based attempt at this same scenario turned out to be
  // structurally unable to discriminate — kept out of the final diff, see
  // this batch's report): applyOutwardClip() inside syncHitWin() expands the
  // hit rect to cover the RENDER's own live PHYSICAL bounds, which a
  // render-side Mutter-clamp mock enforces synchronously and independently
  // of whatever the software's OWN inset-learning state is — so once the
  // render settles at its mock-clamped physical spot, every subsequent
  // syncHitWin() call (learned or not) reproduces byte-identical hit
  // targets, and the FIRST-ever call (which durably captures
  // lastHitClampBounds) always lands before learning can commit. This
  // version instead mutates the shared displays fixture's workArea WIDTH
  // directly between the write and the no-op resync — resolveClampAwareBounds()
  // reads that value live on every call it's actually invoked from, with no
  // inset-learning timing dependency at all, so the fixture is fully
  // deterministic and the "would a refresh change anything" question is
  // directly controllable.
  it("C-3: a same-target no-op syncHitWin() call must not refresh the hit write basis (lastHitWorkArea/lastHitClampBounds)", () => {
    const clock = createFakeClock();
    // A mutable reference the harness's screen.getAllDisplays() closes over
    // — mutating displays[0].workArea.width after construction is visible to
    // the runtime immediately, the same technique
    // test/edge-virtualization.test.js's setTopology() uses.
    const displays = [{
      id: 1,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 0, width: 1920, height: 1080 },
    }];
    // Logical right edge (1800+150=1950) exceeds the workArea (1920), so
    // materializeVirtualBoundsRaw() software-clamps the PHYSICAL write to
    // 1920-150=1770 even with no Mutter mock at all — lastLogicalBounds
    // itself stays at the caller's own uncapped 1800 (#690's whole
    // logical-vs-physical split).
    const renderWin = makeWindow({ x: 1800, y: 100, width: 150, height: 100 });
    const harness = createRuntime({ isWin: false, isLinux: true, renderWin, displays, clock });
    wireNativeGeometryListeners(harness);

    harness.runtime.applyPetWindowBounds({ x: 1800, y: 100, width: 150, height: 100 });
    assert.equal(harness.renderWin.getBounds().x, 1770, "sanity: software-clamped physical, no Mutter mock needed");

    // Hit write #1: a genuine write (lastRequestedHitRect was null before
    // this). Captures lastHitClampBounds = resolveClampAwareBounds(hitWa)
    // using the CURRENT (unmutated) workArea width, 1920.
    harness.runtime.syncHitWin();
    const target1 = harness.hitWin.getBounds();
    const setBoundsCallsAfterFirstSync = harness.hitWin.calls.filter((c) => c[0] === "setBounds").length;
    assert.equal(setBoundsCallsAfterFirstSync, 1, "sanity: the first sync is a genuine write");

    // Mutate the SAME display object's workArea width in place -- simulates
    // a topology change (e.g. taskbar/dock resize) landing between two
    // syncHitWin() calls, with nothing about the render window itself
    // moving.
    displays[0].workArea = { ...displays[0].workArea, width: 1700 };

    // Same render bounds, same target -- syncHitWin() re-derives the
    // IDENTICAL rect (expectedWrite.clampBounds -- the actual X-clip basis
    // -- is frozen from the render's last write, unaffected by the
    // mutation above), landing in the "target unchanged, no write" branch.
    harness.runtime.syncHitWin();
    const setBoundsCallsAfterSecondSync = harness.hitWin.calls.filter((c) => c[0] === "setBounds").length;
    assert.deepStrictEqual(harness.hitWin.getBounds(), target1, "sanity: the second sync must re-derive the identical target");
    assert.equal(setBoundsCallsAfterSecondSync, 1, "sanity: the second sync must be a genuine no-op (target unchanged), not a second write");

    // A late actual arrives with a small (20px) inward drift from the
    // ORIGINAL (1920-based) boundary -- clamp-explainable against the
    // PRESERVED snapshot (inset = 1920 - actual.right = 20, well under the
    // window's own width, so it passes deriveClampObservation()'s sanity
    // checks) but NOT against a wrongly-refreshed 1700-based one (inset =
    // 1700 - actual.right would be deeply NEGATIVE there, since actual.right
    // sits well past 1700 already -- deriveClampObservation() rejects any
    // negative inset immediately). One quiet cycle is enough to distinguish
    // the two outcomes: clampObs non-null takes runHitReconcile()'s
    // bounded-RETRY branch (a real hitWin.setBounds() call, writing the
    // target again); clampObs null takes the two-level grab-judgment branch
    // instead, which never calls setBounds on its own within a single cycle.
    const actualRight = target1.x + target1.width - 20;
    harness.hitWin.bounds = { x: actualRight - target1.width, y: target1.y, width: target1.width, height: target1.height };
    harness.hitWin.emit("move");
    clock.advance(300); // one hit reconcile cycle (past HIT_QUIET_MS)

    const setBoundsCallsAfterDrift = harness.hitWin.calls.filter((c) => c[0] === "setBounds").length;
    assert.equal(
      setBoundsCallsAfterDrift, 2,
      "the drifted actual must still be classified as clamp-explainable against the PRESERVED (1920-based) snapshot (one bounded-retry setBounds write), not silently unclassifiable against a wrongly-refreshed (1700-based) boundary (which would leave setBounds calls at 1, never retrying)"
    );
  });

  // C-4 (Codex B4): reproduces the coordinator's own timeline. A candidate
  // observed BEFORE a topology event must not be confirmed by a
  // same-value observation appearing AFTER one — the topology having
  // changed in between makes the repeat coincidental, not confirming.
  // handleDisplayAdded() now clears pendingInsetCandidate directly (its own
  // "cleanup point expansion" half of C-4) — this test exercises the
  // end-to-end outcome through the real handler, which is what actually
  // matters for the coordinator's own scenario, without needing to isolate
  // exactly which of the two C-4 mechanisms (the direct clear, or
  // maybeLearnInset()'s own displaysGen staleness check) is "responsible"
  // in this particular call sequence — both exist and cooperate; see
  // maybeLearnInset()'s own comment for a case where ONLY the gen check
  // would matter (invalidateDisplaysCache() called without a full handler).
  it("C-4: a pending inset candidate observed before a display-added event is not confirmed by the same value reappearing after it", () => {
    const clock = createFakeClock();
    const renderWin = makeInsetMutterClampedWindow(
      { x: 0, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height },
      { rightInset: 40 }
    );
    const harness = create690Fixture({ renderWin, clock });
    wireNativeGeometryListeners(harness);

    // First observation: plants the pending candidate (not yet confirmed).
    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    harness.renderWin.emit("move");
    clock.advance(150);
    assert.equal(harness.runtime.getObservedClampInset(1, "right"), 0, "sanity: a single observation alone must not learn (A-3)");

    // A display is added -- a real topology event lands between the two
    // observations.
    harness.runtime.handleDisplayAdded();

    // Second observation: numerically IDENTICAL to the first
    // (displayId=1, edge=right, inset=40) -- the mock's own clamp behavior
    // hasn't changed, only the topology-event history has.
    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    }, { force: true });
    harness.renderWin.emit("move");
    clock.advance(150);

    assert.equal(
      harness.runtime.getObservedClampInset(1, "right"), 0,
      "the same-value candidate reappearing after a display-added event must NOT be confirmed -- the streak was broken by the topology change, not genuinely consecutive"
    );
  });

  // D-3 matrix gap 2 (Codex third-review non-blocking #2): C-4's own test
  // above only exercises display-added -- before this batch, ONLY
  // display-metrics-changed cleared the inset table/candidate at all
  // (display-added/removed left it completely untouched). This is the
  // display-removed sibling, same exact pattern.
  it("D-3 (matrix gap 2a): a pending inset candidate observed before a display-removed event is not confirmed by the same value reappearing after it", () => {
    const clock = createFakeClock();
    const renderWin = makeInsetMutterClampedWindow(
      { x: 0, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height },
      { rightInset: 40 }
    );
    const harness = create690Fixture({ renderWin, clock });
    wireNativeGeometryListeners(harness);

    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    harness.renderWin.emit("move");
    clock.advance(150);
    assert.equal(harness.runtime.getObservedClampInset(1, "right"), 0, "sanity: a single observation alone must not learn (A-3)");

    harness.runtime.handleDisplayRemoved();

    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    }, { force: true });
    harness.renderWin.emit("move");
    clock.advance(150);

    assert.equal(
      harness.runtime.getObservedClampInset(1, "right"), 0,
      "the same-value candidate reappearing after a display-removed event must NOT be confirmed either"
    );
  });

  // D-3 matrix gap 2 (Codex third-review non-blocking #2): the
  // display-metrics-changed sibling. This one WAS already correct even
  // before C-4 (it's the one event that already cleared the table) -- this
  // test locks that continuing to hold true, alongside its two new siblings
  // above/below, as one complete three-event matrix instead of leaving
  // metrics-changed's own coverage implicit.
  it("D-3 (matrix gap 2b): a pending inset candidate observed before a display-metrics-changed event is not confirmed by the same value reappearing after it", () => {
    const clock = createFakeClock();
    const renderWin = makeInsetMutterClampedWindow(
      { x: 0, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height },
      { rightInset: 40 }
    );
    const harness = create690Fixture({ renderWin, clock });
    wireNativeGeometryListeners(harness);

    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    harness.renderWin.emit("move");
    clock.advance(150);
    assert.equal(harness.runtime.getObservedClampInset(1, "right"), 0, "sanity: a single observation alone must not learn (A-3)");

    harness.runtime.handleDisplayMetricsChanged();

    harness.runtime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    }, { force: true });
    harness.renderWin.emit("move");
    clock.advance(150);

    assert.equal(
      harness.runtime.getObservedClampInset(1, "right"), 0,
      "the same-value candidate reappearing after a display-metrics-changed event must NOT be confirmed either"
    );
  });

  // D-3 matrix gap 3 (Codex third-review non-blocking #2): C-6 (main.js's
  // display-metrics-changed listener calling clearObservedClampInsets() +
  // invalidateDisplaysCache() immediately, decoupled from the still-debounced
  // geometry reflow) had no assembly-level test at all — only the runtime
  // function-level tests above. This mirrors src/main.js's EXACT current
  // wiring shape (verified against the real file below) against a REAL
  // pet-window-runtime instance, using this harness's own fake clock for the
  // 400ms debounce, so the "immediate vs debounced" TIMING split itself is
  // what's under test, not just the two functions' own existence.
  it("D-3 (matrix gap 3): main.js's display-metrics-changed wiring shape clears the inset table immediately, decoupled from the still-debounced geometry reflow", () => {
    const clock = createFakeClock();
    const renderWin = makeInsetMutterClampedWindow(
      { x: 0, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height },
      { rightInset: 40 }
    );
    const harness = create690Fixture({ renderWin, clock });
    wireNativeGeometryListeners(harness);
    const petWindowRuntime = harness.runtime;

    // Learn a real inset first (A-3's two-write confirm), so this test has
    // something observable to prove gets cleared.
    petWindowRuntime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    });
    renderWin.emit("move");
    clock.advance(150);
    petWindowRuntime.applyPetWindowBounds({
      x: 1768, y: 721, width: ISSUE_690_WINDOW_SIZE.width, height: ISSUE_690_WINDOW_SIZE.height,
    }, { force: true });
    renderWin.emit("move");
    clock.advance(150);
    assert.equal(petWindowRuntime.getObservedClampInset(1, "right"), 40, "sanity: render side has learned the 40px inset");

    // Spy on the geometry-reflow half specifically, to prove it does NOT
    // run synchronously with the clear below.
    let geometryReflowCalls = 0;
    const originalHandleDisplayMetricsChanged = petWindowRuntime.handleDisplayMetricsChanged;
    petWindowRuntime.handleDisplayMetricsChanged = (...args) => {
      geometryReflowCalls++;
      return originalHandleDisplayMetricsChanged(...args);
    };

    // Mirrors src/main.js's EXACT current wiring shape (see the structural
    // cross-check below) -- a mock `screen` capturing the registered
    // listener, using this harness's own fake clock for the debounce.
    let displayMetricsListener = null;
    const screen = { on: (event, cb) => { if (event === "display-metrics-changed") displayMetricsListener = cb; } };
    let displayMetricsGeometryTimer = null;
    const reapplyDisplayGeometryAfterMetricsChange = () => {
      if (displayMetricsGeometryTimer) clock.clearTimeout(displayMetricsGeometryTimer);
      displayMetricsGeometryTimer = clock.setTimeout(() => {
        displayMetricsGeometryTimer = null;
        petWindowRuntime.handleDisplayMetricsChanged();
      }, 400);
    };
    screen.on("display-metrics-changed", () => {
      petWindowRuntime.clearObservedClampInsets();
      petWindowRuntime.invalidateDisplaysCache();
      reapplyDisplayGeometryAfterMetricsChange();
    });

    displayMetricsListener(); // simulates screen.on("display-metrics-changed", ...) firing

    assert.equal(
      petWindowRuntime.getObservedClampInset(1, "right"), 0,
      "the inset table must be cleared IMMEDIATELY, synchronously inside the raw event callback -- not waiting for the 400ms debounce"
    );
    assert.equal(geometryReflowCalls, 0, "sanity: the geometry reflow itself must NOT have run yet -- it is still debounced");

    clock.advance(400); // let the debounce elapse
    assert.equal(geometryReflowCalls, 1, "the geometry reflow must still eventually run, once the debounce elapses");
  });

  it("D-3 (matrix gap 3, structural cross-check): main.js's actual display-metrics-changed wiring still matches the shape the assembly test above mirrors", () => {
    const mainSource = fs.readFileSync(path.join(SRC_DIR, "main.js"), "utf8").replace(/\r\n/g, "\n");
    assert.ok(
      mainSource.includes('screen.on("display-metrics-changed", () => {\n    petWindowRuntime.clearObservedClampInsets();\n    petWindowRuntime.invalidateDisplaysCache();\n    reapplyDisplayGeometryAfterMetricsChange();\n  });'),
      "src/main.js's display-metrics-changed listener must keep calling clearObservedClampInsets() + invalidateDisplaysCache() immediately, before the debounced geometry reflow -- a regression back to doing this only inside the debounced callback would be invisible to the runtime-level D-3/C-4 tests, which call the runtime's own methods directly and never exercise main.js's wiring shape at all"
    );
  });
});

// Fake BrowserWindow constructor for the pet-window creation contracts;
// `patchWindow` can replace a method before the runtime first touches it.
function makePatchedBrowserWindow(patchWindow = () => {}) {
  const createWindow = makeBrowserWindow([]);
  return function PatchedBrowserWindow(options) {
    const win = createWindow(options);
    patchWindow(win);
    return win;
  };
}

function createPetRenderWindowForTest(harness, BrowserWindow, extraOptions = {}) {
  return harness.runtime.createRenderWindow({
    BrowserWindow,
    size: { width: 120, height: 120 },
    initialWindowBounds: { x: 40, y: 0, width: 120, height: 120 },
    initialVirtualBounds: { x: 40, y: 0, width: 120, height: 120 },
    preloadPath: "preload.js",
    loadFilePath: "index.html",
    themeConfig: { ok: true },
    setRenderWindow: harness.setRenderWin,
    isQuitting: () => false,
    ...extraOptions,
  });
}

function createPetHitWindowForTest(harness, BrowserWindow, extraOptions = {}) {
  return harness.runtime.createHitWindow({
    BrowserWindow,
    preloadPath: "preload-hit.js",
    loadFilePath: "hit.html",
    hitThemeConfig: { ok: true },
    ...extraOptions,
  });
}

describe("Windows input renderer loss during a drag (#997)", () => {
  function setup({ mini = false, transitioning = false, quitting = false, isWin = true,
    onStrandedDragLockReleased = null, flushRuntimeStateToPrefs = null } = {}) {
    const displays = [
      { id: 1, bounds: { x: 0, y: 0, width: 2294, height: 960 }, workArea: { x: 0, y: 0, width: 2294, height: 912 } },
      { id: 2, bounds: { x: 484, y: 960, width: 1537, height: 864 }, workArea: { x: 484, y: 960, width: 1537, height: 816 } },
    ];
    const { findNearestWorkArea } = require("../src/work-area");
    const size = { width: 206, height: 206 };
    let cursor = { x: 1000, y: 310 };
    const { runtime, hitWin, calls: runtimeCalls } = createRuntime({
      isWin, displays, allowEdgePinning: true, effectivePixelSize: size,
      renderWin: makeWindow({ x: 900, y: 250, ...size }),
      getNearestWorkArea: (x, y) => findNearestWorkArea(displays, displays[0].workArea, x, y),
      cursor: () => cursor,
      onStrandedDragLockReleased: onStrandedDragLockReleased || undefined,
    });
    const calls = [];
    const errors = [];
    const noop = () => {};
    const context = {
      isWin, isQuitting: quitting, hitWin, petWindowRuntime: runtime,
      dragWatchdog: { disarms: 0, disarm() { this.disarms += 1; } },
      idlePaused: true, mouseOverPet: true,
      safeConsoleError: (...args) => errors.push(args),
      _mini: { getMiniMode: () => mini, getMiniTransitioning: () => transitioning },
      getPetWindowBounds: runtime.getPetWindowBounds,
      getEffectiveCurrentPixelSize: () => size,
      computeFinalDragBounds: runtime.computeFinalDragBounds,
      applyPetWindowBounds: runtime.applyPetWindowBounds,
      syncHitWin() { calls.push("hit"); runtime.syncHitWin(); },
      syncDisplayedVisualGeometry() { calls.push("geometry"); },
      repositionAnchoredFloatingSurfaces() { calls.push("surfaces"); },
      sendToRenderer(channel) { calls.push(channel); },
      flushRuntimeStateToPrefs: flushRuntimeStateToPrefs || (() => { calls.push("save"); }),
    };
    // The real shared gesture end, wired to the same functions main passes.
    let falling = false;
    const listeners = new Map();
    context.petInteractionIpc = registerPetInteractionIpc({
      ipcMain: {
        on: (channel, listener) => listeners.set(channel, listener),
        handle: noop, removeListener: noop, removeHandler: noop,
      },
      showContextMenu: noop, moveWindowForDrag: noop, setIdlePaused: noop, setLowPowerIdlePaused: noop,
      isMiniTransitioning: () => transitioning,
      getCurrentState: () => "idle", getCurrentSvg: () => "idle.svg",
      sendToRenderer: context.sendToRenderer,
      syncDisplayedVisualGeometry: context.syncDisplayedVisualGeometry,
      recoverVisiblePetAfterRendererLoad: noop, settleVisual: noop,
      setDragLocked: (value) => { calls.push("setDragLocked", value); runtime.setDragLocked(value); },
      setMouseOverPet: noop, cancelRoam: noop,
      beginDragSnapshot: noop, clearDragSnapshot: noop,
      syncHitWin: context.syncHitWin,
      isMiniMode: () => mini, checkMiniModeSnap: noop, hasPetWindow: () => true,
      getPetWindowBounds: context.getPetWindowBounds,
      getCurrentPixelSize: () => size, getEffectiveCurrentPixelSize: () => size,
      computeDragEndBounds: (bounds, pixelSize) => runtime.computeFinalDragBounds(bounds, pixelSize),
      applyPetWindowBounds: context.applyPetWindowBounds,
      flushRuntimeStateToPrefs: context.flushRuntimeStateToPrefs,
      reassertWinTopmost: noop, scheduleHwndRecovery: noop,
      repositionFloatingBubbles: context.repositionAnchoredFloatingSurfaces,
      exitMiniMode: noop, getFocusableLocalHudSessionIds: () => [],
      focusLog: noop, showDashboard: noop, focusSession: noop, revealSessionHud: noop,
      statPath: async () => ({}), openTerminalAt: async () => ({ ok: true }),
      refreshIdleVisualAfterDrag: noop, syncImeEditingPetDodge: noop,
      startGravityFall: () => { calls.push("fall"); falling = true; return true; },
      isGravityFalling: () => falling,
    });
    const source = fs.readFileSync(path.join(SRC_DIR, "main.js"), "utf8");
    const match = source.match(/onRenderProcessGone: (\(details, ownedHitWin\) => \{[^]*?\n    \}),/);
    assert.ok(match);
    const crash = require("node:vm").runInNewContext(match[1], context);
    return {
      runtime, calls, errors, hitWin, context, runtimeCalls,
      crash: (owner = hitWin) => crash({ reason: "crashed" }, owner),
      drag() {
        runtime.setDragLocked(true);
        runtime.beginDragSnapshot();
        cursor = { x: 345, y: 906 };
        runtime.moveWindowForDrag();
      },
      // The hit window's own press, through the real IPC.
      press() { listeners.get("drag-lock")(null, true, "mouse", 8); },
      // A whole gesture through the real IPC, the way the hit window sends it.
      release() {
        listeners.get("drag-lock")(null, false, "mouse", 7, undefined);
        listeners.get("drag-end")(null, false);
      },
    };
  }

  it("the next normal drag still ends normally after main finished one on the hit window's behalf (#1481)", () => {
    // No drag-end ever arrives for the gesture main finished, so nothing
    // resets that marker on its own: the next release must not be skipped.
    const h = setup();
    h.drag();
    h.crash();
    assert.equal(h.calls.filter((c) => c === "save").length, 1, "the crash finished the stranded gesture once");
    assert.equal(h.calls.filter((c) => c === "fall").length, 1);

    // Both drags end at the same spot, so the second clamp writes nothing: the
    // fall is what shows the release went through the shared end, not a skip.
    h.press();
    h.drag();
    h.release();
    assert.equal(h.calls.filter((c) => c === "fall").length, 2, "the next release starts its own fall");
    assert.equal(h.runtime.isDragLocked(), false);
  });

  it("applies the normal final clamp when the input renderer cannot send drag-end", () => {
    const h = setup();
    h.drag();
    const loose = h.runtime.getPetWindowBounds();
    assert.equal(loose.y, 846);
    const expected = h.runtime.computeFinalDragBounds(loose, { width: 206, height: 206 });
    assert.ok(expected.y < loose.y);
    h.crash();
    assert.deepStrictEqual(h.runtime.getPetWindowBounds(), expected);
    assert.equal(h.runtime.isDragLocked(), false);
    assert.equal(h.context.dragWatchdog.disarms, 1);
    assert.equal(h.context.idlePaused, false);
    assert.equal(h.context.mouseOverPet, false);
    assert.deepStrictEqual(h.calls, ["save", "hit", "geometry", "surfaces", "fall", "setDragLocked", false]);
    // The Session HUD follows the clamp: applying the bounds repositions it.
    const hudMoves = h.runtimeCalls.filter(([name]) => name === "repositionSessionHud").length;
    assert.ok(hudMoves >= 1, "the Session HUD is repositioned after the clamp");
    assert.ok(h.hitWin.calls.some(([name]) => name === "reload"));
  });

  it("finishes the interrupted drag like a drop so the pet falls, and the drag pose ends after it lands (#1481)", () => {
    const h = setup();
    h.drag();
    h.crash();
    assert.ok(h.calls.includes("fall"), "the crash recovery starts the fall through the shared path");
    assert.ok(!h.calls.includes("end-drag-reaction"), "the drag pose is held until the fall ends");
    assert.equal(h.runtime.isDragLocked(), false);
    assert.equal(h.hitWin.calls.filter(([name]) => name === "reload").length, 1, "the hit window reloads exactly once");
  });

  it("does not re-place the pet while a mini transition is under way (#1481)", () => {
    const h = setup({ transitioning: true });
    h.drag();
    const before = h.runtime.getPetWindowBounds();
    h.crash();
    assert.deepStrictEqual(h.runtime.getPetWindowBounds(), before, "no final clamp during the transition");
    assert.ok(!h.calls.includes("fall"), "no fall during the transition");
    assert.deepEqual(h.calls.filter((c) => c !== "setDragLocked" && c !== false), ["end-drag-reaction"]);
    assert.equal(h.runtime.isDragLocked(), false);
    assert.ok(h.hitWin.calls.some(([name]) => name === "reload"));
  });

  it("a failing step in the crash recovery does not skip the cleanup after it (#1481)", () => {
    // The save fails inside the real finish; the IPC registered it, so the
    // throw really runs.
    const h = setup({ flushRuntimeStateToPrefs: () => { throw new Error("disk full"); } });
    h.drag();
    h.crash();
    assert.ok(!h.calls.includes("save"), "the save threw instead of recording");
    assert.ok(h.errors.some(([, message]) => /disk full/.test(String(message))), "the failure is logged");
    assert.ok(h.calls.includes("end-drag-reaction"), "the drag pose still ends (no fall started)");
    assert.equal(h.runtime.isDragLocked(), false, "the lock is still freed");
    assert.equal(h.hitWin.calls.filter(([name]) => name === "reload").length, 1, "the reload still runs");
  });

  it("the hit window reloads even when releasing the lock throws in the crash recovery", () => {
    const h = setup();
    h.drag();
    h.context.petWindowRuntime.setDragLocked = () => { throw new Error("lock stuck"); };
    assert.throws(() => h.crash(), /lock stuck/);
    assert.equal(h.hitWin.calls.filter(([name]) => name === "reload").length, 1, "the reload does not depend on the lock release");
  });

  it("leaves stale owners and shutdown alone", () => {
    const h = setup();
    h.drag();
    h.crash(makeWindow());
    assert.equal(h.runtime.isDragLocked(), true);
    assert.equal(h.context.dragWatchdog.disarms, 0);
    const closing = setup({ quitting: true });
    closing.crash();
    assert.deepStrictEqual(closing.hitWin.calls, []);
  });

  it("treats a stationary press like a normal release that never moved", () => {
    const h = setup();
    const before = h.runtime.getPetWindowBounds();
    h.runtime.setDragLocked(true);
    h.runtime.beginDragSnapshot();
    h.crash();
    assert.deepStrictEqual(h.runtime.getPetWindowBounds(), before, "no movement");
  });

  it("does not re-place the pet on an ordinary crash, in Mini mode or off Windows", () => {
    for (const options of [{}, { mini: true }, { isWin: false }]) {
      const h = setup(options);
      if (options.mini || options.isWin === false) h.drag();
      const before = h.runtime.getPetWindowBounds();
      h.crash();
      assert.deepStrictEqual(h.runtime.getPetWindowBounds(), before);
      assert.ok(!h.calls.includes("save") && !h.calls.includes("fall"), "no clamp or fall");
      assert.deepEqual(h.calls.filter((c) => c === "end-drag-reaction"), options.mini ? ["end-drag-reaction"] : []);
      assert.ok(h.hitWin.calls.some(([name]) => name === "reload"));
    }
  });

  it("the watchdog release and the crash recovery never finish the gesture twice (#1481)", () => {
    const { createWinDragWatchdog } = require("../src/win-drag-watchdog");
    for (const order of ["watchdog first", "crash first"]) {
      const timers = [];
      let buttonDown = true;
      let clock = 0;
      let watchdog;
      const h = setup({ onStrandedDragLockReleased: (dragId, { finishGesture }) => {
        // The real hook from main.js: disarm, tell the hit window, and for the
        // watchdog's release arm main's own finish (fired by the test), bound
        // to the press that held the lock.
        watchdog.disarm();
        if (finishGesture) {
          const holderPress = ipc.currentDragLockHolderPress();
          timers.push(() => ipc.finishDragGestureOnBehalf(dragId, holderPress));
        }
      } });
      const ipc = h.context.petInteractionIpc;
      watchdog = createWinDragWatchdog({
        isWin: true,
        now: () => clock,
        bindings: { getSystemMetrics: () => 0, getAsyncKeyState: () => (buttonDown ? -32768 : 0) },
        onStrandedRelease: (dragId) => { h.runtime.releaseStrandedDragLock(dragId, { finishGesture: true }); },
      });
      h.context.dragWatchdog = watchdog;
      h.drag();
      watchdog.onDragStart({ dragId: 7, pointerType: "mouse" });
      assert.equal(watchdog.isArmed(), true, `${order}: the watchdog armed`);
      buttonDown = false;
      // Two up reads graceMs apart: the watchdog's stranded-release condition.
      assert.equal(watchdog.tick(), false, `${order}: the first up read starts the grace window`);
      clock += 150;

      if (order === "watchdog first") {
        assert.equal(watchdog.tick(), true, `${order}: the watchdog released the lock`);
        assert.equal(h.runtime.isDragLocked(), false, `${order}: the watchdog freed the lock`);
        h.crash();
      } else {
        h.crash();
        assert.equal(h.runtime.isDragLocked(), false, `${order}: the crash freed the lock`);
        assert.equal(watchdog.tick(), false, `${order}: the crash disarmed the watchdog`);
      }
      timers.forEach((fire) => fire());

      assert.equal(h.calls.filter((c) => c === "save").length, 1, `${order}: one final clamp`);
      assert.equal(h.calls.filter((c) => c === "fall").length, 1, `${order}: one fall`);
      assert.equal(h.runtime.isDragLocked(), false, `${order}: the lock is free`);
      assert.equal(h.hitWin.calls.filter(([name]) => name === "reload").length, 1, `${order}: one reload`);
    }
  });
});

describe("pet window close requests", () => {
  for (const [windowName, createWindow] of [
    ["render", createPetRenderWindowForTest],
    ["hit", createPetHitWindowForTest],
  ]) {
    it(`issue #1335: Windows ${windowName} window ignores close without changing visibility`, () => {
      const harness = createRuntime({ isWin: true, isMac: false, isLinux: false });
      const win = createWindow(harness, makePatchedBrowserWindow(), {
        isQuitting: () => false,
      });

      for (const visible of [true, false]) {
        win.visible = visible;
        win.calls.length = 0;
        harness.calls.length = 0;
        harness.renderWin.calls.length = 0;
        harness.hitWin.calls.length = 0;
        let prevented = 0;

        win.emit("close", { preventDefault: () => { prevented += 1; } });

        assert.equal(prevented, 1);
        assert.equal(win.visible, visible);
        assert.equal(harness.runtime.isPetEffectivelyHidden(), false);
        assert.deepStrictEqual(win.calls, []);
        assert.deepStrictEqual(harness.calls, []);
        assert.deepStrictEqual(harness.renderWin.calls, []);
        assert.deepStrictEqual(harness.hitWin.calls, []);
      }
    });

    it(`issue #1335: Windows ${windowName} window allows close while quitting`, () => {
      const harness = createRuntime({ isWin: true, isMac: false, isLinux: false });
      let quitting = false;
      const win = createWindow(harness, makePatchedBrowserWindow(), {
        isQuitting: () => quitting,
      });
      quitting = true;
      let prevented = 0;

      win.emit("close", { preventDefault: () => { prevented += 1; } });

      assert.equal(prevented, 0);
    });

    it(`issue #1335: macOS ${windowName} window allows close before quit`, () => {
      const harness = createRuntime({ isWin: false, isMac: true, isLinux: false });
      const win = createWindow(harness, makePatchedBrowserWindow(), {
        isQuitting: () => false,
      });
      let prevented = 0;

      win.emit("close", { preventDefault: () => { prevented += 1; } });

      assert.equal(prevented, 0);
    });
  }
});

describe("pet-window-runtime", () => {
  it("keeps context menu owner creation outside the pet runtime and preserves parent ownership", () => {
    const runtimeSource = fs.readFileSync(path.join(SRC_DIR, "pet-window-runtime.js"), "utf8");
    const menuSource = fs.readFileSync(path.join(SRC_DIR, "menu.js"), "utf8");

    assert.ok(!runtimeSource.includes("contextMenuOwner"));
    assert.match(menuSource, /parent:\s*ctx\.win/);
  });

  it("lazy-binds topmost edge helpers so main can initialize the pet runtime first", () => {
    const mainSource = fs.readFileSync(path.join(SRC_DIR, "main.js"), "utf8");
    const start = mainSource.indexOf("const petWindowRuntime = createPetWindowRuntime({");
    const end = mainSource.indexOf("\n});", start);
    const petRuntimeOptions = mainSource.slice(start, end);

    assert.ok(start >= 0 && end > start);
    assert.match(petRuntimeOptions, /isNearWorkAreaEdge:\s*\(bounds\)\s*=>\s*isNearWorkAreaEdge\(bounds\)/);
    assert.doesNotMatch(petRuntimeOptions, /[,{]\s*isNearWorkAreaEdge\s*,/);
  });

  it("prepares the Windows non-focusable hit window before its first show", () => {
    const instances = [];
    const harness = createRuntime();
    let preparedWindow = null;
    harness.runtime.createHitWindow({
      BrowserWindow: makeBrowserWindow(instances),
      preloadPath: "preload-hit.js",
      loadFilePath: "hit.html",
      hitThemeConfig: { ok: true },
      guardAlwaysOnTop: (win) => harness.calls.push(["guard", win]),
      prepareActivation: (win) => {
        preparedWindow = win;
        win.calls.push(["prepareActivation"]);
      },
    });

    assert.equal(instances[0].options.show, false);
    assert.equal(instances[0].options.focusable, false);
    assert.strictEqual(preparedWindow, instances[0]);
    assert.ok(
      instances[0].calls.findIndex((call) => call[0] === "prepareActivation")
        < instances[0].calls.findIndex((call) => call[0] === "showInactive"),
    );
    assert.deepStrictEqual(instances[0].calls.filter((call) => call[0] === "setIgnoreMouseEvents"), [
      ["setIgnoreMouseEvents", false],
    ]);
    assert.deepStrictEqual(instances[0].calls.find((call) => call[0] === "setAlwaysOnTop"), [
      "setAlwaysOnTop",
      true,
      "pop-up-menu",
    ]);
  });

  it("uses legacy Windows focusability when the native activation controller is unavailable", () => {
    const instances = [];
    const harness = createRuntime({ windowsHitWindowFocusable: true });
    harness.runtime.createHitWindow({
      BrowserWindow: makeBrowserWindow(instances),
      preloadPath: "preload-hit.js",
      loadFilePath: "hit.html",
      hitThemeConfig: { ok: true },
    });

    assert.equal(instances[0].options.focusable, true);
  });

  it("falls back before show when per-window activation preparation fails", () => {
    const instances = [];
    const harness = createRuntime();
    harness.runtime.createHitWindow({
      BrowserWindow: makeBrowserWindow(instances),
      preloadPath: "preload-hit.js",
      loadFilePath: "hit.html",
      hitThemeConfig: { ok: true },
      prepareActivation: () => false,
    });

    const focusableIndex = instances[0].calls.findIndex(
      (call) => call[0] === "setFocusable" && call[1] === true,
    );
    const showIndex = instances[0].calls.findIndex((call) => call[0] === "showInactive");
    assert.ok(focusableIndex >= 0 && focusableIndex < showIndex);
  });

  describe("cross-workspace visibility (#979)", () => {
    const LINUX = { isLinux: true, isWin: false, isMac: false };
    const WINDOWS = { isWin: true, isMac: false, isLinux: false };
    const MAC = { isMac: true, isWin: false, isLinux: false };

    const callNames = (win) => win.calls.map((call) => call[0]);
    const allWorkspacesCalls = (win) => (
      win.calls.filter((call) => call[0] === "setVisibleOnAllWorkspaces")
    );

    it("pins both Linux pet windows to all workspaces before showInactive()", () => {
      const harness = createRuntime(LINUX);
      const BrowserWindow = makePatchedBrowserWindow();
      const renderWin = createPetRenderWindowForTest(harness, BrowserWindow);
      const hitWin = createPetHitWindowForTest(harness, BrowserWindow);

      for (const win of [renderWin, hitWin]) {
        assert.deepStrictEqual(allWorkspacesCalls(win), [["setVisibleOnAllWorkspaces", true]]);
        const names = callNames(win);
        assert.ok(names.indexOf("setVisibleOnAllWorkspaces") < names.indexOf("showInactive"));
      }
    });

    it("leaves both pet windows' workspace visibility alone on Windows", () => {
      const harness = createRuntime(WINDOWS);
      const BrowserWindow = makePatchedBrowserWindow();
      const renderWin = createPetRenderWindowForTest(harness, BrowserWindow);
      const hitWin = createPetHitWindowForTest(harness, BrowserWindow);

      assert.deepStrictEqual(allWorkspacesCalls(renderWin), []);
      assert.deepStrictEqual(allWorkspacesCalls(hitWin), []);
    });

    it("keeps delegating macOS cross-Space visibility to reapplyMacVisibility()", () => {
      const harness = createRuntime(MAC);
      const BrowserWindow = makePatchedBrowserWindow();
      const delegations = () => harness.calls.filter((call) => call[0] === "reapplyMacVisibility").length;

      const beforeRender = delegations();
      const renderWin = createPetRenderWindowForTest(harness, BrowserWindow);
      const afterRender = delegations();
      const hitWin = createPetHitWindowForTest(harness, BrowserWindow);

      assert.ok(afterRender > beforeRender, "render window creation must delegate to reapplyMacVisibility()");
      assert.ok(delegations() > afterRender, "hit window creation must delegate to reapplyMacVisibility()");
      assert.deepStrictEqual(allWorkspacesCalls(renderWin), []);
      assert.deepStrictEqual(allWorkspacesCalls(hitWin), []);
    });

    it("still shows both Linux pet windows when setVisibleOnAllWorkspaces is missing", () => {
      const harness = createRuntime(LINUX);
      const BrowserWindow = makePatchedBrowserWindow((win) => {
        delete win.setVisibleOnAllWorkspaces;
      });

      let renderWin;
      let hitWin;
      assert.doesNotThrow(() => {
        renderWin = createPetRenderWindowForTest(harness, BrowserWindow);
        hitWin = createPetHitWindowForTest(harness, BrowserWindow);
      });
      for (const win of [renderWin, hitWin]) {
        assert.equal(typeof win.setVisibleOnAllWorkspaces, "undefined");
        assert.ok(callNames(win).includes("showInactive"));
        assert.ok(callNames(win).includes("loadFile"));
      }
    });

    it("still shows both Linux pet windows when setVisibleOnAllWorkspaces throws", () => {
      const harness = createRuntime(LINUX);
      let throws = 0;
      const BrowserWindow = makePatchedBrowserWindow((win) => {
        win.setVisibleOnAllWorkspaces = (...args) => {
          win.calls.push(["setVisibleOnAllWorkspaces", ...args]);
          throws += 1;
          throw new Error("window manager rejected the hint");
        };
      });

      let renderWin;
      let hitWin;
      assert.doesNotThrow(() => {
        renderWin = createPetRenderWindowForTest(harness, BrowserWindow);
        hitWin = createPetHitWindowForTest(harness, BrowserWindow);
      });
      assert.equal(throws, 2);
      for (const win of [renderWin, hitWin]) {
        const names = callNames(win);
        assert.ok(names.includes("setVisibleOnAllWorkspaces"));
        assert.ok(names.indexOf("setVisibleOnAllWorkspaces") < names.indexOf("showInactive"));
        assert.ok(names.includes("loadFile"));
      }
    });

    // The sticky render window must never take WM keyboard focus, or mutter's
    // MRU focus hands it the keyboard on every workspace switch. Today the
    // constructor has already mapped the window (show defaults to true) and
    // mutter re-reads the hint; keeping the hint ahead of showInactive() also
    // puts it before the first map if the window is ever created hidden.
    it("marks the Linux render window no-input during creation, ahead of showInactive()", () => {
      const harness = createRuntime(LINUX);
      const BrowserWindow = makePatchedBrowserWindow();
      const hinted = [];
      const renderWin = createPetRenderWindowForTest(harness, BrowserWindow, {
        applyNoInputHint: (win) => {
          hinted.push(win);
          win.calls.push(["applyNoInputHint"]);
        },
      });

      assert.deepStrictEqual(hinted, [renderWin]);
      const names = callNames(renderWin);
      assert.ok(names.indexOf("applyNoInputHint") < names.indexOf("showInactive"));
    });

    it("leaves the no-input hint alone on Windows and macOS", () => {
      for (const platform of [WINDOWS, MAC]) {
        const harness = createRuntime(platform);
        let hinted = 0;
        createPetRenderWindowForTest(harness, makePatchedBrowserWindow(), {
          applyNoInputHint: () => { hinted += 1; },
        });
        assert.equal(hinted, 0);
      }
    });

    it("still shows the Linux render window when the no-input hint throws", () => {
      const harness = createRuntime(LINUX);
      let throws = 0;
      let renderWin;
      assert.doesNotThrow(() => {
        renderWin = createPetRenderWindowForTest(harness, makePatchedBrowserWindow(), {
          applyNoInputHint: () => {
            throws += 1;
            throw new Error("X server refused the hint");
          },
        });
      });
      assert.equal(throws, 1);
      assert.ok(callNames(renderWin).includes("showInactive"));
      assert.ok(callNames(renderWin).includes("loadFile"));
    });
  });

  it("reloadWindowWebContents ignores destroyed windows and webContents", () => {
    const harness = createRuntime();
    const live = makeWindow();
    const destroyedWindow = makeWindow();
    const destroyedContents = makeWindow();

    destroyedWindow.destroyed = true;
    destroyedContents.webContents.destroyed = true;

    assert.equal(harness.runtime.reloadWindowWebContents(live), true);
    assert.equal(harness.runtime.reloadWindowWebContents(destroyedWindow), false);
    assert.equal(harness.runtime.reloadWindowWebContents(destroyedContents), false);
    assert.deepStrictEqual(live.calls, [["reload"]]);
    assert.deepStrictEqual(destroyedWindow.calls, []);
    assert.deepStrictEqual(destroyedContents.calls, []);
  });

  it("does not reload renderer windows for terminal render-process-gone reasons", () => {
    const logs = [];
    const harness = createRuntime({ crashReloadLog: (message) => logs.push(message) });
    const live = makeWindow();

    assert.equal(harness.runtime.reloadWindowWebContents(live, {
      crashKey: "renderWin",
      details: { reason: "integrity-failure" },
    }), false);
    assert.deepStrictEqual(live.calls, []);
    assert.match(logs[0], /not reloading renderWin/);
  });

  it("stops reloading renderer windows after repeated crashes in the guard window", () => {
    let now = 1000;
    const logs = [];
    const harness = createRuntime({
      crashReloadLimit: 2,
      crashReloadWindowMs: 1000,
      crashReloadLog: (message) => logs.push(message),
      now: () => now,
    });
    const live = makeWindow();
    const options = { crashKey: "hitWin", details: { reason: "crashed" } };

    assert.equal(harness.runtime.reloadWindowWebContents(live, options), true);
    now += 100;
    assert.equal(harness.runtime.reloadWindowWebContents(live, options), true);
    now += 100;
    assert.equal(harness.runtime.reloadWindowWebContents(live, options), false);
    assert.deepStrictEqual(live.calls, [["reload"], ["reload"]]);
    assert.match(logs[0], /stopped reloading hitWin/);

    now += 1001;
    assert.equal(harness.runtime.reloadWindowWebContents(live, options), true);
    assert.deepStrictEqual(live.calls, [["reload"], ["reload"], ["reload"]]);
  });

  it("uses safe reload helpers for pet render-process-gone handlers", () => {
    const runtimeSource = fs.readFileSync(path.join(SRC_DIR, "pet-window-runtime.js"), "utf8");
    const mainSource = fs.readFileSync(path.join(SRC_DIR, "main.js"), "utf8");

    assert.ok(runtimeSource.includes('reloadRuntimeWindowWebContents(hitWin, { crashKey: "hitWin", details });'));
    assert.ok(mainSource.includes('petWindowRuntime.reloadWindowWebContents(ownedHitWin, { crashKey: "hitWin", details });'));
    assert.ok(mainSource.includes('petWindowRuntime.reloadWindowWebContents(win, { crashKey: "renderWin", details });'));
    assert.doesNotMatch(mainSource, /ownedHitWin\.webContents\.reload\(\)/);
  });

  it("wires the first-rendered-visual signal to the non-relocating visibility recovery", () => {
    const mainSource = fs.readFileSync(path.join(SRC_DIR, "main.js"), "utf8");
    const preloadSource = fs.readFileSync(path.join(SRC_DIR, "preload.js"), "utf8");
    const rendererSource = fs.readFileSync(path.join(SRC_DIR, "renderer.js"), "utf8");

    assert.match(preloadSource, /notifyPetVisualReady:\s*\(\)\s*=>\s*ipcRenderer\.send\("pet-visual-ready"\)/);
    assert.match(rendererSource, /notifyPetVisualReadyOnce\(\);/);
    assert.match(mainSource, /recoverVisiblePetAfterRendererLoad:\s*\(event\)\s*=>\s*\{/);
    assert.match(mainSource, /petWindowRuntime\.recoverVisiblePetAfterRendererLoad\(\);/);
  });

  it("creates the render window as non-focusable and materializes the initial virtual bounds", () => {
    const instances = [];
    const harness = createRuntime();

    harness.runtime.createRenderWindow({
      BrowserWindow: makeBrowserWindow(instances),
      size: { width: 120, height: 120 },
      initialWindowBounds: { x: 40, y: 0, width: 120, height: 120 },
      initialVirtualBounds: { x: 40, y: -25, width: 120, height: 120 },
      preloadPath: "preload.js",
      loadFilePath: "index.html",
      themeConfig: { ok: true },
      setRenderWindow: harness.setRenderWin,
      isQuitting: () => false,
    });

    assert.deepStrictEqual(instances[0].calls.filter((call) => call[0] === "setFocusable"), [
      ["setFocusable", false],
    ]);
    assert.deepStrictEqual(instances[0].calls.find((call) => call[0] === "setAlwaysOnTop"), [
      "setAlwaysOnTop",
      true,
      "pop-up-menu",
    ]);
    assert.deepStrictEqual(instances[0].calls.find((call) => call[0] === "setBounds"), [
      "setBounds",
      { x: 40, y: 0, width: 120, height: 120 },
    ]);
    assert.equal(harness.runtime.getViewportOffsetY(), 25);
  });

  it("creates the pet body in the normal band when the master always-on-top pref is off (#1275)", () => {
    const instances = [];
    const harness = createRuntime({ getAlwaysOnTop: () => false });

    harness.runtime.createRenderWindow({
      BrowserWindow: makeBrowserWindow(instances),
      size: { width: 120, height: 120 },
      initialWindowBounds: { x: 40, y: 0, width: 120, height: 120 },
      initialVirtualBounds: { x: 40, y: 0, width: 120, height: 120 },
      preloadPath: "preload.js",
      loadFilePath: "index.html",
      themeConfig: { ok: true },
      setRenderWindow: harness.setRenderWin,
      isQuitting: () => false,
    });
    harness.runtime.createHitWindow({
      BrowserWindow: makeBrowserWindow(instances),
      preloadPath: "preload-hit.js",
      loadFilePath: "hit.html",
      hitThemeConfig: { ok: true },
    });

    assert.equal(instances[0].options.alwaysOnTop, false, "render window constructor");
    assert.equal(instances[1].options.alwaysOnTop, false, "hit window constructor");
    assert.equal(
      instances[0].calls.find((call) => call[0] === "setAlwaysOnTop"),
      undefined,
      "no Windows topmost-level write for the render window"
    );
    assert.equal(
      instances[1].calls.find((call) => call[0] === "setAlwaysOnTop"),
      undefined,
      "no Windows topmost-level write for the hit window"
    );
  });

  it("flushes runtime prefs once during Windows session end", () => {
    const instances = [];
    const harness = createRuntime();

    harness.runtime.createRenderWindow({
      BrowserWindow: makeBrowserWindow(instances),
      size: { width: 120, height: 120 },
      initialWindowBounds: { x: 40, y: 0, width: 120, height: 120 },
      initialVirtualBounds: { x: 40, y: 0, width: 120, height: 120 },
      preloadPath: "preload.js",
      loadFilePath: "index.html",
      themeConfig: { ok: true },
      setRenderWindow: harness.setRenderWin,
      isQuitting: () => false,
    });

    instances[0].emit("query-session-end");
    instances[0].emit("session-end");

    assert.deepStrictEqual(harness.calls.filter((call) => call[0] === "flushRuntimeStateToPrefs"), [
      ["flushRuntimeStateToPrefs"],
    ]);
  });

  it("does not flush runtime prefs for session-end events on non-Windows platforms", () => {
    const instances = [];
    const harness = createRuntime({ isWin: false });

    harness.runtime.createRenderWindow({
      BrowserWindow: makeBrowserWindow(instances),
      size: { width: 120, height: 120 },
      initialWindowBounds: { x: 40, y: 0, width: 120, height: 120 },
      initialVirtualBounds: { x: 40, y: 0, width: 120, height: 120 },
      preloadPath: "preload.js",
      loadFilePath: "index.html",
      themeConfig: { ok: true },
      setRenderWindow: harness.setRenderWin,
      isQuitting: () => false,
    });

    instances[0].emit("query-session-end");
    instances[0].emit("session-end");

    assert.deepStrictEqual(harness.calls.filter((call) => call[0] === "flushRuntimeStateToPrefs"), []);
  });

  it("keeps Linux hit windows non-focusable", () => {
    const instances = [];
    const harness = createRuntime({ isWin: false, isLinux: true });

    harness.runtime.createHitWindow({
      BrowserWindow: makeBrowserWindow(instances),
      preloadPath: "preload-hit.js",
      loadFilePath: "hit.html",
      hitThemeConfig: {},
    });

    assert.equal(instances[0].options.focusable, false);
    assert.equal(instances[0].options.type, "toolbar");
  });

  it("materializes virtual bounds into viewport offset and syncs the hit shape once per size", () => {
    const harness = createRuntime();

    assert.deepStrictEqual(
      harness.runtime.applyPetWindowBounds({ x: 40, y: -25, width: 120, height: 120 }),
      { x: 40, y: 0, width: 120, height: 120 }
    );
    assert.equal(harness.runtime.getViewportOffsetY(), 25);
    harness.runtime.syncHitWin();
    harness.runtime.syncHitWin();

    assert.deepStrictEqual(harness.calls, [
      ["sendToRenderer", "viewport-offset", 25],
      ["repositionSessionHud"],
      ["repositionSessionHud"],
      ["repositionSessionHud"],
    ]);
    // I5's outward clip trims the hit rect's top to the physical window's top
    // (0) since viewportOffsetY=25 lifted the logical rect 25px above it —
    // the top 25px (logical y=-25..0) isn't actually visible. Height is
    // therefore 120-25=95, not the untrimmed 120: this fixture has no theme
    // configured, so getHitRectScreen() falls back to the full logical rect
    // (bounds.y=-25, height=120, i.e. bottom=95), and outward-clipping that
    // against physical.y=0/height=120 yields top=0, bottom=95 unchanged.
    assert.deepStrictEqual(harness.hitWin.calls.filter((call) => call[0] === "setShape"), [
      ["setShape", [{ x: 0, y: 0, width: 120, height: 95 }]],
    ]);
  });

  it("does not move the hit window while drag owns pointer capture", () => {
    const harness = createRuntime();

    harness.runtime.setDragLocked(true);
    const outcome = harness.runtime.syncHitWin();

    assert.deepStrictEqual(outcome, { applied: false, deferred: true });
    assert.deepStrictEqual(harness.hitWin.calls, []);
  });

  it("reports deferred when Linux edge clipping leaves only a transient hit sliver", () => {
    const renderWin = makeWindow({ x: 0, y: 0, width: 5, height: 100 });
    const harness = createRuntime({ isWin: false, isLinux: true, renderWin });

    const outcome = harness.runtime.syncHitWin();

    assert.deepStrictEqual(outcome, { applied: false, deferred: true });
    assert.equal(
      harness.hitWin.calls.some((call) => call[0] === "setBounds"),
      false,
      "a transient sliver must be retried rather than committed"
    );
    assert.ok(
      harness.hitWin.calls.some((call) => call[0] === "setIgnoreMouseEvents" && call[1] === true),
      "the deferred sliver must remain non-interactive"
    );
  });

  it("I5: recovering from suppressed hit geometry must not re-enable input while petHidden is separately true", () => {
    // §6.3: "petHidden 时恢复几何不能擅自重新启用 hit input" -- degenerate
    // geometry (a menu mini-entry preload stage, say) can recover to a valid
    // rect while the pet is ALSO intentionally hidden for an unrelated
    // reason; applyHitInputState()'s OR-composition must keep the window
    // non-interactive either way.
    // No theme is configured, so getHitRectScreen() falls back to the full
    // window rect (getFullHitRect) -- a 5px-wide window is therefore
    // directly degenerate (< HIT_MIN_PX), no hitBox override needed.
    const renderWin = makeWindow({ x: 0, y: 0, width: 5, height: 100 });
    const harness = createRuntime({ renderWin });

    harness.runtime.setPetHidden(true);
    assert.ok(
      harness.hitWin.calls.some((c) => c[0] === "setIgnoreMouseEvents" && c[1] === true),
      "hiding the pet must ignore hit input"
    );

    // Sync while ALSO degenerate -- petHidden already forces ignore=true, so
    // this doesn't change the applied cache (no assertion needed here; it's
    // the RECOVERY step below that exercises the invariant).
    harness.runtime.syncHitWin();

    // Recover to a valid-sized window while STILL petHidden.
    renderWin.bounds = { x: 0, y: 0, width: 100, height: 100 };
    harness.hitWin.calls.length = 0;
    harness.runtime.syncHitWin();

    assert.ok(
      !harness.hitWin.calls.some((c) => c[0] === "setIgnoreMouseEvents" && c[1] === false),
      "recovering valid geometry must not flip input back on while petHidden is still true"
    );
  });

  it("re-answers the editing overlap after each hit geometry sync (#640)", () => {
    const dodgeSyncs = [];
    const harness = createRuntime({ syncImeEditingPetDodge: () => dodgeSyncs.push(true) });

    harness.runtime.syncHitWin();
    assert.strictEqual(dodgeSyncs.length, 1,
      "hitbox changes without a window move (state switch, theme reload) must re-run the dodge");

    harness.runtime.setDragLocked(true);
    harness.runtime.syncHitWin();
    assert.strictEqual(dodgeSyncs.length, 1,
      "the drag-locked early-return precedes the hook; drag unlock re-runs it via pet-interaction-ipc");
  });

  it("clips the hit window to a right-side internal monitor seam", () => {
    const renderWin = makeWindow({ x: 40, y: 0, width: 120, height: 120 });
    const harness = createRuntime({
      renderWin,
      miniMode: true,
      miniContainedSeam: { boundary: 100, edge: "right" },
    });

    harness.runtime.syncHitWin();

    // Full hit rect [40,160) clipped at the seam → keep the local half [40,100).
    assert.deepStrictEqual(
      harness.hitWin.calls.find((call) => call[0] === "setBounds"),
      ["setBounds", { x: 40, y: 0, width: 60, height: 120 }]
    );
  });

  it("clips the hit window from the left at a left-side internal seam", () => {
    const renderWin = makeWindow({ x: 40, y: 0, width: 120, height: 120 });
    const harness = createRuntime({
      renderWin,
      miniMode: true,
      miniContainedSeam: { boundary: 100, edge: "left" },
    });

    harness.runtime.syncHitWin();

    // Full hit rect [40,160) clipped at the seam → keep the local half [100,160).
    assert.deepStrictEqual(
      harness.hitWin.calls.find((call) => call[0] === "setBounds"),
      ["setBounds", { x: 100, y: 0, width: 60, height: 120 }]
    );
  });

  it("leaves the hit window unclipped when no internal seam is active", () => {
    const renderWin = makeWindow({ x: 40, y: 0, width: 120, height: 120 });
    const harness = createRuntime({ renderWin, miniMode: true });

    harness.runtime.syncHitWin();

    assert.deepStrictEqual(
      harness.hitWin.calls.find((call) => call[0] === "setBounds"),
      ["setBounds", { x: 40, y: 0, width: 120, height: 120 }]
    );
  });

  it("returns the seam-clipped hit rect to hover and bubble callers", () => {
    const harness = createRuntime({
      miniMode: true,
      miniContainedSeam: { boundary: 100, edge: "right" },
    });

    assert.deepStrictEqual(
      harness.runtime.getHitRectScreen({ x: 40, y: 0, width: 120, height: 120 }),
      { left: 40, top: 0, right: 100, bottom: 120 }
    );
  });

  // PR #751 Codex review #5 (rework batch B-2): intersectHitWithWorkArea()
  // used to clip BOTH sides unconditionally against the raw workArea width,
  // regardless of whether that side was a genuine Linux outer edge or an
  // internal seam. Codex's own dual-display counter-example: two adjacent
  // displays [0,1920) / [1920,3840), a non-mini pet at x=1850 (width 203)
  // straddling the seam at x=1920.
  it("does not clip a hit rect that legitimately spans an internal monitor seam (only the genuine outer edge, if any, gets clipped)", () => {
    const displays = [
      { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
      { id: 2, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, workArea: { x: 1920, y: 0, width: 1920, height: 1080 } },
    ];
    const renderWin = makeWindow({ x: 1850, y: 0, width: 203, height: 120 });
    const harness = createRuntime({ isLinux: true, renderWin, displays });

    // Establish expectedWrite's snapshot (createRuntime()'s getNearestWorkArea
    // default always resolves to displays[0]'s workArea regardless of the
    // pet's actual position — display 1's right edge, at x=1920, is where the
    // adjacent display 2 begins, an internal seam, so rightBound must be null).
    harness.runtime.applyPetWindowBounds({ x: 1850, y: 0, width: 203, height: 120 });

    harness.runtime.syncHitWin();

    // Full hit rect [1850,2053) must stay unclipped on the right (seam side)
    // — it legitimately covers part of display 2. getHitRectScreen() with no
    // hitBox override returns the bounds themselves (see the sibling test
    // above), so [1850,2053) is exactly what a correct, unclipped hit rect
    // must be.
    assert.deepStrictEqual(
      harness.hitWin.calls.find((call) => call[0] === "setBounds"),
      ["setBounds", { x: 1850, y: 0, width: 203, height: 120 }]
    );
  });

  // PR #751 Codex review #4c (rework batch B-2): HIT_MIN suppression is
  // itself a consequence of the workArea intersection possibly narrowing a
  // rect down to a sliver — off Linux (or with the escape hatch engaged),
  // that intersection never runs at all, so a narrow rect should be written
  // as-is instead of suppressed, matching pre-#690 behavior exactly.
  it("does not suppress a narrow hit rect off Linux (no workArea intersection to have narrowed it in the first place)", () => {
    const renderWin = makeWindow({ x: 0, y: 0, width: 5, height: 100 });
    const harness = createRuntime({ isWin: true, isLinux: false, renderWin });

    harness.runtime.syncHitWin();

    assert.deepStrictEqual(
      harness.hitWin.calls.find((call) => call[0] === "setBounds"),
      ["setBounds", { x: 0, y: 0, width: 5, height: 100 }],
      "a narrow rect must be written as-is off Linux, not suppressed"
    );
    assert.ok(
      !harness.hitWin.calls.some((c) => c[0] === "setIgnoreMouseEvents" && c[1] === true),
      "no HIT_MIN-driven suppression should have applied"
    );
  });

  it("does not suppress a narrow hit rect when the escape hatch is engaged, even on Linux", () => {
    const renderWin = makeWindow({ x: 0, y: 0, width: 5, height: 100 });
    const harness = createRuntime({ isLinux: true, isEdgeVirtualizationDisabled: () => true, renderWin });

    harness.runtime.syncHitWin();

    assert.deepStrictEqual(
      harness.hitWin.calls.find((call) => call[0] === "setBounds"),
      ["setBounds", { x: 0, y: 0, width: 5, height: 100 }],
      "a narrow rect must be written as-is with the escape hatch engaged, not suppressed"
    );
    assert.ok(
      !harness.hitWin.calls.some((c) => c[0] === "setIgnoreMouseEvents" && c[1] === true),
      "no HIT_MIN-driven suppression should have applied"
    );
  });

  it("reasserts Windows topmost when drag movement lands near a work-area edge", () => {
    let cursor = { x: 100, y: 100 };
    const harness = createRuntime({
      cursor: () => cursor,
      nearEdge: true,
    });

    harness.runtime.setDragLocked(true);
    harness.runtime.beginDragSnapshot();
    cursor = { x: 120, y: 100 };
    harness.runtime.moveWindowForDrag();

    assert.deepStrictEqual(harness.renderWin.calls.filter((call) => call[0] === "setBounds"), [
      ["setBounds", { x: 30, y: 20, width: 100, height: 100 }],
    ]);
    assert.ok(harness.calls.some((call) => call[0] === "reassertWinTopmost"));
    assert.ok(harness.calls.some((call) => call[0] === "repositionAnchoredSurfaces"));
  });

  it("preserves mini transition guards for drag and display changes", () => {
    const harness = createRuntime({ miniTransitioning: true });

    harness.runtime.setDragLocked(true);
    harness.runtime.beginDragSnapshot();
    harness.runtime.moveWindowForDrag();
    harness.runtime.handleDisplayMetricsChanged();
    harness.runtime.handleDisplayRemoved();

    assert.deepStrictEqual(harness.renderWin.calls, []);
    assert.deepStrictEqual(harness.hitWin.calls, []);
    assert.deepStrictEqual(harness.calls, [
      ["reapplyMacVisibility"],
      ["reapplyMacVisibility"],
    ]);
  });

  it("routes mini-mode display changes to mini handlers without writing pet bounds", () => {
    const harness = createRuntime({ miniMode: true });

    assert.equal(harness.runtime.handleDisplayMetricsChanged(), false);
    assert.equal(harness.runtime.handleDisplayRemoved(), false);

    assert.deepStrictEqual(harness.renderWin.calls, []);
    assert.deepStrictEqual(harness.calls, [
      ["reapplyMacVisibility"],
      ["handleMiniDisplayChange"],
      ["reapplyMacVisibility"],
      ["handleMiniDisplayChange"],
    ]);
  });

  it("refreshes mini seam state when a display is added", () => {
    const harness = createRuntime({ miniMode: true });

    harness.runtime.handleDisplayAdded();

    assert.deepStrictEqual(harness.renderWin.calls, []);
    assert.deepStrictEqual(harness.calls, [
      ["reapplyMacVisibility"],
      ["handleMiniDisplayChange"],
      ["repositionAnchoredSurfaces"],
    ]);
  });

  for (const handlerName of ["handleDisplayAdded", "handleDisplayMetricsChanged"]) {
    it(`${handlerName} re-materializes a Linux outer-edge position when that edge becomes an internal seam`, () => {
      const displays = [{
        id: 1,
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workArea: { x: 0, y: 0, width: 1920, height: 1080 },
      }];
      const renderWin = makeWindow({ x: 0, y: 700, width: 203, height: 209 });
      const harness = createRuntime({
        isWin: false,
        isLinux: true,
        displays,
        renderWin,
        currentPixelSize: { width: 203, height: 209 },
        effectivePixelSize: { width: 203, height: 209 },
      });

      // On one display, x=1768 is a legal logical edge-pinned position but
      // Mutter must receive x=1717 so the 203px native window remains fully
      // on-screen. The renderer supplies the remaining 51px viewport offset.
      harness.runtime.applyPetWindowBounds({
        x: 1768,
        y: 700,
        width: 203,
        height: 209,
      });
      assert.equal(harness.runtime.getViewportOffsetX(), 51);
      assert.deepEqual(renderWin.bounds, {
        x: 1717,
        y: 700,
        width: 203,
        height: 209,
      });

      renderWin.calls.length = 0;
      harness.hitWin.calls.length = 0;
      displays.push({
        id: 2,
        bounds: { x: 1920, y: 0, width: 1920, height: 1080 },
        workArea: { x: 1920, y: 0, width: 1920, height: 1080 },
      });

      harness.runtime[handlerName]();

      assert.equal(harness.runtime.getViewportOffsetX(), 0);
      assert.deepEqual(harness.runtime.getPetWindowBounds(), {
        x: 1768,
        y: 700,
        width: 203,
        height: 209,
      });
      assert.deepEqual(
        renderWin.calls.filter((call) => call[0] === "setBounds"),
        [["setBounds", { x: 1768, y: 700, width: 203, height: 209 }]]
      );
      assert.deepEqual(
        harness.hitWin.calls.find((call) => call[0] === "setBounds"),
        ["setBounds", { x: 1768, y: 700, width: 203, height: 209 }]
      );
    });
  }

  it("handleDisplayRemoved re-materializes a Linux internal-seam position when that seam becomes an outer edge", () => {
    const displays = [{
      id: 1,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 0, width: 1920, height: 1080 },
    }, {
      id: 2,
      bounds: { x: 1920, y: 0, width: 1920, height: 1080 },
      workArea: { x: 1920, y: 0, width: 1920, height: 1080 },
    }];
    const renderWin = makeWindow({ x: 0, y: 700, width: 203, height: 209 });
    const harness = createRuntime({
      isWin: false,
      isLinux: true,
      displays,
      renderWin,
      currentPixelSize: { width: 203, height: 209 },
      effectivePixelSize: { width: 203, height: 209 },
    });

    harness.runtime.applyPetWindowBounds({
      x: 1768,
      y: 700,
      width: 203,
      height: 209,
    });
    assert.equal(harness.runtime.getViewportOffsetX(), 0);
    assert.deepEqual(renderWin.bounds, {
      x: 1768,
      y: 700,
      width: 203,
      height: 209,
    });

    renderWin.calls.length = 0;
    harness.hitWin.calls.length = 0;
    displays.pop();

    harness.runtime.handleDisplayRemoved();

    assert.equal(harness.runtime.getViewportOffsetX(), 51);
    assert.deepEqual(harness.runtime.getPetWindowBounds(), {
      x: 1768,
      y: 700,
      width: 203,
      height: 209,
    });
    assert.deepEqual(
      renderWin.calls.filter((call) => call[0] === "setBounds"),
      [["setBounds", { x: 1717, y: 700, width: 203, height: 209 }]]
    );
    assert.deepEqual(
      harness.hitWin.calls.find((call) => call[0] === "setBounds"),
      ["setBounds", { x: 1768, y: 700, width: 152, height: 209 }]
    );
  });

  it("snaps the pet back to the frozen size when live bounds drift on display-metrics-changed (#408)", () => {
    // Windows sleep/wake can resize the pet without moving it (DPI flux).
    // Even when the clamped position is unchanged, the runtime must re-apply
    // the frozen size — otherwise keepSize silently absorbs the drift.
    const renderWin = makeWindow({ x: 200, y: 100, width: 140, height: 140 });
    const harness = createRuntime({
      renderWin,
      effectivePixelSize: { width: 100, height: 100 },
      currentPixelSize: { width: 100, height: 100 },
    });

    harness.runtime.handleDisplayMetricsChanged();

    const setBoundsCalls = renderWin.calls.filter((call) => call[0] === "setBounds");
    assert.equal(setBoundsCalls.length, 1);
    assert.deepEqual(setBoundsCalls[0][1], { x: 200, y: 100, width: 100, height: 100 });
  });

  it("leaves the pet alone when live bounds already match the frozen size and no clamp is needed (#408)", () => {
    // Regression guard for the sizeDrifted behavior: in steady state the
    // topology refresh must not issue an unnecessary native bounds write.
    const renderWin = makeWindow({ x: 200, y: 100, width: 100, height: 100 });
    const harness = createRuntime({
      renderWin,
      effectivePixelSize: { width: 100, height: 100 },
      currentPixelSize: { width: 100, height: 100 },
    });

    harness.runtime.handleDisplayMetricsChanged();

    const setBoundsCalls = renderWin.calls.filter((call) => call[0] === "setBounds");
    assert.equal(setBoundsCalls.length, 0);
  });

  for (const handlerName of [
    "handleDisplayMetricsChanged",
    "handleDisplayRemoved",
    "handleDisplayAdded",
  ]) {
    it(`${handlerName} reasserts a macOS hit window that the OS moved away from an unchanged render window`, () => {
      const renderWin = makeWindow({ x: 200, y: 100, width: 100, height: 100 });
      const hitWin = makeWindow({ x: 200, y: 100, width: 100, height: 100 });
      const harness = createRuntime({
        isWin: false,
        isMac: true,
        renderWin,
        hitWin,
        effectivePixelSize: { width: 100, height: 100 },
        currentPixelSize: { width: 100, height: 100 },
      });

      // Seed the same-target optimization, then reproduce AppKit moving only
      // the transparent input window during an unplug/scale transition. No
      // native move event is required for the regression: the topology
      // handler itself must invalidate the stale requested-rect cache.
      harness.runtime.syncHitWin();
      renderWin.calls.length = 0;
      hitWin.calls.length = 0;
      hitWin.bounds = { x: 200, y: 160, width: 100, height: 100 };

      harness.runtime[handlerName]();

      assert.deepEqual(
        renderWin.calls.filter((call) => call[0] === "setBounds"),
        [],
        "an already-correct visual window should not be needlessly rewritten"
      );
      assert.deepEqual(
        hitWin.calls.filter((call) => call[0] === "setBounds"),
        [["setBounds", { x: 200, y: 100, width: 100, height: 100 }]],
        "the native hit window must be realigned even though its derived target did not change"
      );
    });
  }

  for (const handlerName of ["handleDisplayMetricsChanged", "handleDisplayRemoved", "handleDisplayAdded"]) {
    it(`${handlerName} preserves pointer capture and repairs stale hit geometry on the release sync`, () => {
      const harness = createRuntime({ isWin: false, isMac: true });
      harness.runtime.syncHitWin();
      const target = { ...harness.hitWin.bounds };
      harness.hitWin.bounds.y += 363;
      harness.hitWin.calls.length = 0;
      harness.runtime.setDragLocked(true);
      harness.runtime[handlerName]();
      assert.equal(harness.hitWin.calls.filter(([name]) => name === "setBounds").length, 0);
      harness.runtime.setDragLocked(false);
      harness.runtime.syncHitWin();
      assert.deepEqual(harness.hitWin.bounds, target);
      harness.hitWin.calls.length = 0;
      harness.runtime.syncHitWin();
      assert.equal(harness.hitWin.calls.filter(([name]) => name === "setBounds").length, 0,
        "normal steady-state sync must retain the same-target optimization");
    });

    for (const protection of ["miniTransitioning", "isMiniAnimating"]) {
      it(`${handlerName} defers stale-hit repair during ${protection}`, () => {
        const harness = createRuntime({
          isWin: false, isMac: true,
          ...(protection === "isMiniAnimating" ? { isMiniAnimating: () => true } : { miniTransitioning: true }),
        });
        harness.runtime.syncHitWin();
        harness.hitWin.bounds.y += 363;
        harness.hitWin.calls.length = 0;
        harness.renderWin.calls.length = 0;
        harness.runtime[handlerName]();
        assert.equal(harness.hitWin.calls.filter(([name]) => name === "setBounds").length, 0);
        assert.equal(harness.renderWin.calls.filter(([name]) => name === "setBounds").length, 0);
      });
    }
  }

  it("brings the pet to primary display and flushes runtime prefs", () => {
    const harness = createRuntime({
      effectivePixelSize: { width: 200, height: 160 },
    });

    harness.runtime.bringPetToPrimaryDisplay();

    assert.deepStrictEqual(harness.renderWin.calls[0], [
      "setBounds",
      { x: 400, y: 300, width: 200, height: 160 },
    ]);
    assert.ok(harness.calls.some((call) => call[0] === "repositionFloatingBubbles"));
    assert.ok(harness.calls.some((call) => call[0] === "reassertWinTopmost"));
    assert.ok(harness.calls.some((call) => call[0] === "scheduleHwndRecovery"));
    assert.ok(harness.calls.some((call) => call[0] === "flushRuntimeStateToPrefs"));
  });

  it("recovers a nominally visible pet after renderer load without relocating it", () => {
    const renderWin = makeWindow({ x: 189, y: 403, width: 207, height: 207 });
    const harness = createRuntime({ renderWin });
    renderWin.calls.length = 0;
    harness.hitWin.calls.length = 0;
    harness.calls.length = 0;

    assert.equal(harness.runtime.recoverVisiblePetAfterRendererLoad(), "recovered");

    assert.deepStrictEqual(renderWin.calls.find((call) => call[0] === "setBounds"), [
      "setBounds",
      { x: 189, y: 403, width: 207, height: 207 },
    ]);
    assert.ok(renderWin.calls.some((call) => call[0] === "showInactive"));
    assert.ok(harness.hitWin.calls.some((call) => call[0] === "showInactive"));
    assert.ok(harness.calls.some((call) => call[0] === "reassertWinTopmost"));
    assert.ok(harness.calls.some((call) => call[0] === "scheduleHwndRecovery"));
    assert.ok(!harness.calls.some((call) => call[0] === "flushRuntimeStateToPrefs"));
  });

  it("does not resurrect a pet intentionally hidden when the renderer reloads", () => {
    const harness = createRuntime();
    harness.runtime.setPetHidden(true);
    harness.renderWin.calls.length = 0;
    harness.hitWin.calls.length = 0;
    harness.calls.length = 0;

    assert.equal(harness.runtime.recoverVisiblePetAfterRendererLoad(), "hidden");
    assert.ok(!harness.renderWin.calls.some((call) => call[0] === "showInactive"));
    assert.ok(!harness.hitWin.calls.some((call) => call[0] === "showInactive"));
    assert.ok(!harness.calls.some((call) => call[0] === "reassertWinTopmost"));
  });

  it("keeps the renderer-load recovery Windows-only", () => {
    const harness = createRuntime({ isWin: false });
    harness.renderWin.calls.length = 0;
    harness.hitWin.calls.length = 0;
    harness.calls.length = 0;

    assert.equal(harness.runtime.recoverVisiblePetAfterRendererLoad(), "unsupported");
    assert.deepStrictEqual(harness.renderWin.calls, []);
    assert.deepStrictEqual(harness.hitWin.calls, []);
    assert.deepStrictEqual(harness.calls, []);
  });
});

describe("pet-window-runtime setPetHidden contract (#416)", () => {
  it("hides the pet and reports a real change", () => {
    const h = createRuntime();
    const r = h.runtime.setPetHidden(true);
    assert.deepEqual(r, { applied: true, deferred: false, changed: true });
    assert.equal(h.runtime.isPetHidden(), true);
    assert.ok(h.renderWin.calls.some((c) => c[0] === "hide"));
  });

  it("is idempotent when already in the target state", () => {
    const h = createRuntime();
    h.runtime.setPetHidden(true);
    const before = h.renderWin.calls.length;
    const r = h.runtime.setPetHidden(true);
    assert.deepEqual(r, { applied: true, deferred: false, changed: false });
    assert.equal(h.renderWin.calls.length, before);
  });

  it("shows the pet again", () => {
    const h = createRuntime();
    h.runtime.setPetHidden(true);
    const r = h.runtime.setPetHidden(false);
    assert.deepEqual(r, { applied: true, deferred: false, changed: true });
    assert.equal(h.runtime.isPetHidden(), false);
    assert.ok(h.renderWin.calls.some((c) => c[0] === "showInactive"));
  });

  it("defers without changing state during a mini transition", () => {
    const h = createRuntime({ miniTransitioning: true });
    const r = h.runtime.setPetHidden(true);
    assert.deepEqual(r, { applied: false, deferred: true, changed: false });
    assert.equal(h.runtime.isPetHidden(), false);
  });

  it("reports not-applied when the render window is gone", () => {
    const h = createRuntime();
    h.renderWin.destroyed = true;
    const r = h.runtime.setPetHidden(true);
    assert.deepEqual(r, { applied: false, deferred: false, changed: false });
  });

  it("togglePetVisibility flips state through setPetHidden", () => {
    const h = createRuntime();
    assert.equal(h.runtime.isPetHidden(), false);
    h.runtime.togglePetVisibility();
    assert.equal(h.runtime.isPetHidden(), true);
    h.runtime.togglePetVisibility();
    assert.equal(h.runtime.isPetHidden(), false);
  });
});

// ── #525: DWM cloak self-heal ──
//
// The review of the external cef717d patch (2026-07-16, three independent
// reviewers) blocked a cloak-aware toggle polarity: on a machine whose cloak
// flag reads permanently non-zero (the #496 reporter's machine did, SHELL=2
// while visibly fine), "toggle by actual visibility" degenerates into
// setPetHidden(false) forever — tray/context-menu/shortcut all lose the
// ability to hide. These tests pin the survivors: hide always means hide;
// recovery lives on its own path with guards and backoff.
function makeCloakInspector(overrides = {}) {
  const inspector = {
    calls: [],
    available: overrides.available ?? true,
    // number, or (win) => number for per-window flags (mixed-verdict tests).
    flag: overrides.flag ?? 0,
    // "onCurrent: null" must survive as null (= COM probe down), so ?? is wrong here.
    onCurrent: "onCurrent" in overrides ? overrides.onCurrent : true,
    uncloakClears: overrides.uncloakClears ?? true,
    uncloakResult: overrides.uncloakResult ?? true,
    flagFor(win) {
      return typeof inspector.flag === "function" ? inspector.flag(win) : inspector.flag;
    },
    readCloakState(win) { inspector.calls.push("read"); return inspector.flagFor(win); },
    isOnCurrentVirtualDesktop() { inspector.calls.push("vdesk"); return inspector.onCurrent; },
    uncloak(win) {
      inspector.calls.push("uncloak");
      if (overrides.onUncloak) return overrides.onUncloak(win);
      if (inspector.uncloakClears && typeof inspector.flag !== "function") inspector.flag = 0;
      return inspector.uncloakResult;
    },
    dispose() {},
  };
  return inspector;
}

describe("pet-window-runtime cloak self-heal (#525)", () => {
  it("toggle hides on the FIRST press even when the cloak flag reads permanently non-zero", () => {
    const inspector = makeCloakInspector({ flag: 2, uncloakClears: false });
    const h = createRuntime({ cloakInspector: inspector });
    assert.equal(h.runtime.isPetHidden(), false);
    h.runtime.togglePetVisibility();
    // The blocked external patch returned false here (show-forever). Hide must win.
    assert.equal(h.runtime.isPetHidden(), true);
    h.runtime.togglePetVisibility();
    assert.equal(h.runtime.isPetHidden(), false);
  });

  it("recoverIfCloaked un-cloaks a cloaked window on the current desktop and reports recovered", () => {
    const inspector = makeCloakInspector({ flag: 1, onCurrent: true });
    const h = createRuntime({ cloakInspector: inspector });
    const res = h.runtime.recoverIfCloaked();
    assert.equal(res, "recovered");
    assert.ok(inspector.calls.includes("uncloak"));
    assert.ok(h.calls.some(([name]) => name === "reassertWinTopmost"));
    assert.ok(h.calls.some(([name]) => name === "scheduleHwndRecovery"));
  });

  it("recoverIfCloaked leaves a window parked on another virtual desktop alone", () => {
    const inspector = makeCloakInspector({ flag: 2, onCurrent: false });
    const h = createRuntime({ cloakInspector: inspector });
    const res = h.runtime.recoverIfCloaked();
    assert.equal(res, "clean");
    assert.ok(!inspector.calls.includes("uncloak"));
  });

  it("recoverIfCloaked degrades to APP-only when the virtual-desktop probe is down", () => {
    const shell = makeCloakInspector({ flag: 2, onCurrent: null });
    const hShell = createRuntime({ cloakInspector: shell });
    assert.equal(hShell.runtime.recoverIfCloaked(), "clean");
    assert.ok(!shell.calls.includes("uncloak"));

    const app = makeCloakInspector({ flag: 1, onCurrent: null });
    const hApp = createRuntime({ cloakInspector: app });
    assert.equal(hApp.runtime.recoverIfCloaked(), "recovered");
    assert.ok(app.calls.includes("uncloak"));
  });

  it("recoverIfCloaked guard matrix: hidden/mini/drag/preview each stand down before probing", () => {
    const mkH = (overrides) => {
      const inspector = makeCloakInspector({ flag: 1 });
      return { inspector, h: createRuntime({ cloakInspector: inspector, ...overrides }) };
    };

    const hidden = mkH({});
    hidden.h.runtime.setPetHidden(true);
    hidden.inspector.calls.length = 0;
    assert.equal(hidden.h.runtime.recoverIfCloaked(), "hidden");
    assert.equal(hidden.inspector.calls.length, 0);

    const mini = mkH({ miniTransitioning: true });
    assert.equal(mini.h.runtime.recoverIfCloaked(), "busy");
    assert.equal(mini.inspector.calls.length, 0);

    const anim = mkH({ isMiniAnimating: () => true });
    assert.equal(anim.h.runtime.recoverIfCloaked(), "busy");
    assert.equal(anim.inspector.calls.length, 0);

    const drag = mkH({});
    drag.h.runtime.setDragLocked(true);
    assert.equal(drag.h.runtime.recoverIfCloaked(), "busy");
    assert.equal(drag.inspector.calls.length, 0);

    const preview = mkH({});
    preview.h.runtime.beginSettingsSizePreviewProtection();
    assert.equal(preview.h.runtime.recoverIfCloaked(), "frozen");
    assert.equal(preview.inspector.calls.length, 0);
  });

  for (const platform of ["win32", "darwin"]) {
    it(`reports the settings size preview protection period on ${platform}`, () => {
      const h = createRuntime({
        isWin: platform === "win32",
        isMac: platform === "darwin",
        isLinux: false,
      });
      assert.equal(h.runtime.isSettingsSizePreviewActive(), false);
      h.runtime.beginSettingsSizePreviewProtection();
      assert.equal(h.runtime.isSettingsSizePreviewActive(), true);
      h.runtime.endSettingsSizePreviewProtection();
      assert.equal(h.runtime.isSettingsSizePreviewActive(), false);
    });
  }

  it("recoverIfCloaked backs off exponentially after a failed recovery and resets on success", () => {
    let clock = 1_000_000;
    const inspector = makeCloakInspector({ flag: 1, uncloakClears: false });
    const h = createRuntime({ cloakInspector: inspector, now: () => clock });

    assert.equal(h.runtime.recoverIfCloaked(), "failed");
    // Cooldown = 5000 * 2^1 = 10s: immediate retry must be suppressed.
    assert.equal(h.runtime.recoverIfCloaked(), "backoff");
    clock += 9_999;
    assert.equal(h.runtime.recoverIfCloaked(), "backoff");
    clock += 2;
    assert.equal(h.runtime.recoverIfCloaked(), "failed");
    // Second failure doubles the cooldown window (20s).
    clock += 10_001;
    assert.equal(h.runtime.recoverIfCloaked(), "backoff");
    clock += 10_000;
    // Un-cloak starts working: recovery succeeds and the streak resets.
    inspector.uncloakClears = true;
    assert.equal(h.runtime.recoverIfCloaked(), "recovered");
    inspector.flag = 1;
    inspector.uncloakClears = false;
    assert.equal(h.runtime.recoverIfCloaked(), "failed");
    assert.equal(h.runtime.recoverIfCloaked(), "backoff");
  });

  it("recoverIfCloaked reports unavailable without an inspector (non-Windows / FFI down)", () => {
    const none = createRuntime();
    assert.equal(none.runtime.recoverIfCloaked(), "unavailable");
    const down = createRuntime({ cloakInspector: makeCloakInspector({ available: false }) });
    assert.equal(down.runtime.recoverIfCloaked(), "unavailable");
  });

  it("showPetWindows un-cloaks an abnormally cloaked window BEFORE showInactive (order-sensitive)", () => {
    // Shared timeline so the uncloak/showInactive relative order is provable —
    // a swapped implementation must fail this test.
    const timeline = [];
    const renderWin = makeWindow();
    const origShowInactive = renderWin.showInactive;
    renderWin.showInactive = () => { timeline.push("showInactive"); origShowInactive(); };
    const inspector = makeCloakInspector({ flag: 1, onCurrent: true, onUncloak: () => { timeline.push("uncloak"); return true; } });
    const h = createRuntime({ cloakInspector: inspector, renderWin });
    h.runtime.setPetHidden(true);
    timeline.length = 0;
    h.runtime.setPetHidden(false);
    const uncloakIdx = timeline.indexOf("uncloak");
    const showIdx = timeline.indexOf("showInactive");
    assert.ok(uncloakIdx >= 0 && showIdx >= 0);
    assert.ok(uncloakIdx < showIdx, `expected uncloak before showInactive, got ${JSON.stringify(timeline)}`);
  });

  it("recoverIfCloaked fails the round when one window recovers and the other stays cloaked", () => {
    const flags = new Map();
    const renderWin = makeWindow();
    const hitWin = makeWindow();
    flags.set(renderWin, 1); // recovers on uncloak
    flags.set(hitWin, 1);    // stays cloaked forever
    const inspector = makeCloakInspector({
      flag: (win) => flags.get(win) ?? 0,
      onUncloak: (win) => { if (win === renderWin) flags.set(renderWin, 0); return true; },
    });
    const h = createRuntime({ cloakInspector: inspector, renderWin, hitWin });
    assert.equal(h.runtime.recoverIfCloaked(), "failed");
    // Shared cooldown: the healthy window's success must not clear the streak.
    assert.equal(h.runtime.recoverIfCloaked(), "backoff");
  });

  it("recoverIfCloaked does not touch the window when the un-cloak call itself fails (fail-open)", () => {
    const inspector = makeCloakInspector({ flag: 1, uncloakResult: false, uncloakClears: false });
    const renderWin = makeWindow();
    const h = createRuntime({ cloakInspector: inspector, renderWin });
    const before = renderWin.calls.length;
    assert.equal(h.runtime.recoverIfCloaked(), "failed");
    assert.ok(inspector.calls.includes("uncloak"));
    // No showInactive/keepOutOfTaskbar on the window after a failed native call...
    assert.deepStrictEqual(renderWin.calls.slice(before), []);
    assert.ok(!h.calls.some(([name]) => name === "keepOutOfTaskbar"));
    // ...and no global topmost re-assert either — an all-failed round must be
    // a complete no-op on the windows (codex round-3 finding).
    assert.ok(!h.calls.some(([name]) => name === "reassertWinTopmost"));
  });

  it("recoverIfCloaked still re-asserts topmost in a mixed round where one window did recover", () => {
    const flags = new Map();
    const renderWin = makeWindow();
    const hitWin = makeWindow();
    flags.set(renderWin, 1);
    flags.set(hitWin, 1);
    const inspector = makeCloakInspector({
      flag: (win) => flags.get(win) ?? 0,
      onUncloak: (win) => {
        if (win === renderWin) { flags.set(renderWin, 0); return true; }
        return false; // hit window's native un-cloak fails
      },
    });
    const h = createRuntime({ cloakInspector: inspector, renderWin, hitWin });
    assert.equal(h.runtime.recoverIfCloaked(), "failed");
    // The recovered window was shown, so the topmost re-assert must run.
    assert.ok(renderWin.calls.some(([n]) => n === "showInactive"));
    assert.ok(h.calls.some(([name]) => name === "reassertWinTopmost"));
  });

  it("a clean round resets the backoff so the next independent fault starts fresh", () => {
    let clock = 1_000_000;
    const inspector = makeCloakInspector({ flag: 1, uncloakClears: false });
    const h = createRuntime({ cloakInspector: inspector, now: () => clock });

    assert.equal(h.runtime.recoverIfCloaked(), "failed");   // streak=1, cooldown 10s
    clock += 10_001;
    inspector.flag = 0;                                      // fault resolves on its own
    assert.equal(h.runtime.recoverIfCloaked(), "clean");     // must reset the streak
    inspector.flag = 1;                                      // NEW independent fault
    assert.equal(h.runtime.recoverIfCloaked(), "failed");    // streak must restart at 1
    clock += 10_001;                                         // fresh 10s window, not 20s
    assert.equal(h.runtime.recoverIfCloaked(), "failed");
  });
});

// ── #1573: inactivity visibility layer ──
describe("inactivity visibility layer (#1573)", () => {
  it("hides only this pet: extra pets and approval bubbles are left alone", () => {
    const h = createRuntime();
    h.calls.length = 0;
    assert.deepEqual(h.runtime.setInactivityHidden(true), { applied: true, deferred: false, changed: true });
    assert.equal(h.runtime.isPetEffectivelyHidden(), true);
    assert.equal(h.runtime.isPetHiddenWithCompanions(), false);
    assert.equal(h.runtime.isPetHidden(), false);
    assert.ok(h.renderWin.calls.some(([name]) => name === "hide"));
    assert.ok(!h.calls.some(([name]) => /^(hideFloatingSurfacesForPet|setFloatingSurfacesFullscreenSuppressed)$/.test(name)));

    h.renderWin.calls.length = 0;
    assert.equal(h.runtime.setInactivityHidden(false).changed, true);
    assert.equal(h.runtime.isPetEffectivelyHidden(), false);
    assert.ok(h.renderWin.calls.some(([name]) => name === "showInactive"));
  });

  it("never overrides a manual or fullscreen hide", () => {
    const h = createRuntime();
    h.runtime.setPetHidden(true);
    h.runtime.setInactivityHidden(true);
    h.runtime.setInactivityHidden(false);
    assert.equal(h.runtime.isPetEffectivelyHidden(), true);
    h.runtime.setPetHidden(false);
    h.runtime.setFullscreenAutoHidden(true);
    h.runtime.setInactivityHidden(true);
    h.runtime.setInactivityHidden(false);
    assert.equal(h.runtime.isPetEffectivelyHidden(), true);
    assert.equal(h.runtime.isPetHiddenWithCompanions(), true);
  });

  it("a manual show brings the pet back, a meeting restore does not", () => {
    const notes = [];
    const h = createRuntime({ noteManualPetShow: () => notes.push("show") });
    h.runtime.setInactivityHidden(true);
    h.runtime.setPetHidden(true);
    h.runtime.setPetHidden(false, { keepFullscreenAutoHide: true });
    assert.equal(h.runtime.isPetEffectivelyHidden(), true);
    h.runtime.togglePetVisibility();
    assert.equal(h.runtime.isPetEffectivelyHidden(), false);
    assert.deepEqual(notes, ["show"]);
  });

  it("waits for a drag to end before hiding", () => {
    const h = createRuntime();
    h.runtime.setDragLocked(true);
    assert.deepEqual(h.runtime.setInactivityHidden(true), { applied: false, deferred: true, changed: false });
    assert.equal(h.runtime.isPetEffectivelyHidden(), false);
    h.runtime.setDragLocked(false);
    assert.equal(h.runtime.setInactivityHidden(true).changed, true);
  });
});

// ── #935: fullscreen auto-hide visibility layer ──
//
// A second, runtime-only hide reason stacked on the manual petHidden flag:
// effective hidden = petHidden || fullscreenAutoHidden. The manual flag is the
// user's; the auto flag belongs to topmost-runtime's fullscreen sync. Neither
// layer may clobber the other's intent — a manual hide survives the auto
// restore, and a manual show (setPetHidden(false)) clears the auto flag so
// "show" always means show NOW.
describe("fullscreen auto-hide visibility layer (#935)", () => {
  it("T9: meeting restore clears only manual hide and preserves fullscreen suppression without show intent", () => {
    const notes = [];
    const h = createRuntime({ noteManualPetShow: () => notes.push("show") });
    h.runtime.setFullscreenAutoHidden(true);
    h.runtime.setPetHidden(true, { keepFullscreenAutoHide: true });
    assert.equal(h.runtime.isPetHidden(), true, "the option does not inhibit hiding");
    h.renderWin.calls.length = 0;
    h.calls.length = 0;
    const result = h.runtime.setPetHidden(false, { keepFullscreenAutoHide: true });
    assert.deepStrictEqual(result, { applied: true, deferred: false, changed: false });
    assert.equal(h.runtime.isPetHidden(), false);
    assert.equal(h.runtime.isFullscreenAutoHidden(), true);
    assert.equal(h.runtime.isPetEffectivelyHidden(), true);
    assert.deepStrictEqual(notes, []);
    assert.ok(!h.renderWin.calls.some(([name]) => name === "showInactive"));
    assert.ok(!h.calls.some(([name, value]) => name === "setFloatingSurfacesFullscreenSuppressed" && value === false));
  });

  it("R3: meeting restore shows the pet when fullscreen auto-hide is off", () => {
    const h = createRuntime();
    assert.equal(h.runtime.isFullscreenAutoHidden(), false);
    h.runtime.setPetHidden(true);
    assert.equal(h.runtime.isPetHidden(), true);
    assert.equal(h.runtime.isPetEffectivelyHidden(), true);
    h.renderWin.calls.length = 0;
    const result = h.runtime.setPetHidden(false, { keepFullscreenAutoHide: true });
    assert.deepStrictEqual(result, { applied: true, deferred: false, changed: true });
    assert.equal(h.runtime.isPetHidden(), false);
    assert.equal(h.runtime.isFullscreenAutoHidden(), false);
    assert.equal(h.runtime.isPetEffectivelyHidden(), false);
    assert.ok(h.renderWin.calls.some(([name]) => name === "showInactive"));
  });

  it("setFullscreenAutoHidden hides the pet without touching the manual state", () => {
    const h = createRuntime();
    const r = h.runtime.setFullscreenAutoHidden(true);
    assert.deepEqual(r, { applied: true, deferred: false, changed: true });
    assert.equal(h.runtime.isPetHidden(), false);
    assert.equal(h.runtime.isFullscreenAutoHidden(), true);
    assert.equal(h.runtime.isPetEffectivelyHidden(), true);
    assert.ok(h.renderWin.calls.some((c) => c[0] === "hide"));
    assert.ok(h.hitWin.calls.some((c) => c[0] === "hide"));
    assert.ok(h.calls.some((c) => (
      c[0] === "setFloatingSurfacesFullscreenSuppressed" && c[1] === true
    )));
  });

  it("clearing the auto-hide restores the pet and its floating surfaces", () => {
    const h = createRuntime();
    h.runtime.setFullscreenAutoHidden(true);
    const r = h.runtime.setFullscreenAutoHidden(false);
    assert.deepEqual(r, { applied: true, deferred: false, changed: true });
    assert.equal(h.runtime.isPetEffectivelyHidden(), false);
    assert.ok(h.renderWin.calls.some((c) => c[0] === "showInactive"));
    assert.ok(h.calls.some((c) => (
      c[0] === "setFloatingSurfacesFullscreenSuppressed" && c[1] === false
    )));
    assert.ok(h.calls.some((c) => c[0] === "reassertWinTopmost"));
  });

  it("auto restore reasserts topmost with the focus poll's cached observation", () => {
    const h = createRuntime();
    h.runtime.setFullscreenAutoHidden(true, "game-1");
    h.calls.length = 0;

    h.runtime.setFullscreenAutoHidden(false, false);

    assert.deepStrictEqual(
      h.calls.filter((c) => c[0] === "reassertWinTopmost"),
      [["reassertWinTopmost", false]],
    );
  });

  it("treats an explicitly undefined observation as absent across wrapper seams", () => {
    const h = createRuntime();
    h.runtime.setFullscreenAutoHidden(true);
    h.calls.length = 0;

    h.runtime.setFullscreenAutoHidden(false, undefined);

    assert.deepStrictEqual(
      h.calls.filter((c) => c[0] === "reassertWinTopmost"),
      [["reassertWinTopmost"]],
    );
  });

  it("is idempotent when already in the target state", () => {
    const h = createRuntime();
    h.runtime.setFullscreenAutoHidden(true);
    const before = h.renderWin.calls.length;
    const r = h.runtime.setFullscreenAutoHidden(true);
    assert.deepEqual(r, { applied: true, deferred: false, changed: false });
    assert.equal(h.renderWin.calls.length, before);
  });

  it("is a visible no-op over a manually hidden pet", () => {
    const h = createRuntime();
    h.runtime.setPetHidden(true);
    h.renderWin.calls.length = 0;
    h.hitWin.calls.length = 0;

    const hide = h.runtime.setFullscreenAutoHidden(true);
    assert.deepEqual(hide, { applied: true, deferred: false, changed: false });
    const show = h.runtime.setFullscreenAutoHidden(false);
    assert.deepEqual(show, { applied: true, deferred: false, changed: false });

    assert.deepStrictEqual(h.renderWin.calls, []);
    assert.deepStrictEqual(h.hitWin.calls, []);
    assert.equal(h.runtime.isPetHidden(), true);
    assert.equal(h.runtime.isPetEffectivelyHidden(), true);
  });

  it("a manual hide placed during the auto-hide survives the auto restore", () => {
    const h = createRuntime();
    h.runtime.setFullscreenAutoHidden(true);
    h.runtime.setPetHidden(true);
    h.renderWin.calls.length = 0;

    h.runtime.setFullscreenAutoHidden(false);

    assert.ok(!h.renderWin.calls.some((c) => c[0] === "showInactive"));
    assert.equal(h.runtime.isPetHidden(), true);
    assert.equal(h.runtime.isPetEffectivelyHidden(), true);
  });

  it("setPetHidden(false) clears the auto flag and shows the pet immediately", () => {
    const h = createRuntime();
    h.runtime.setFullscreenAutoHidden(true);
    const r = h.runtime.setPetHidden(false);
    assert.deepEqual(r, { applied: true, deferred: false, changed: true });
    assert.equal(h.runtime.isFullscreenAutoHidden(), false);
    assert.equal(h.runtime.isPetEffectivelyHidden(), false);
    assert.ok(h.renderWin.calls.some((c) => c[0] === "showInactive"));
  });

  it("togglePetVisibility acts on the effective state: one toggle shows an auto-hidden pet", () => {
    const h = createRuntime();
    h.runtime.setFullscreenAutoHidden(true);
    h.runtime.togglePetVisibility();
    assert.equal(h.runtime.isPetHidden(), false);
    assert.equal(h.runtime.isFullscreenAutoHidden(), false);
    assert.equal(h.runtime.isPetEffectivelyHidden(), false);
    assert.ok(h.renderWin.calls.some((c) => c[0] === "showInactive"));
  });

  it("defers during a mini transition without changing the flag", () => {
    const h = createRuntime({ miniTransitioning: true });
    const r = h.runtime.setFullscreenAutoHidden(true);
    assert.deepEqual(r, { applied: false, deferred: true, changed: false });
    assert.equal(h.runtime.isFullscreenAutoHidden(), false);
  });

  it("keeps the hit window click-through while auto-hidden (I5 suppression reason)", () => {
    const h = createRuntime();
    h.runtime.setFullscreenAutoHidden(true);
    assert.ok(h.hitWin.calls.some((c) => c[0] === "setIgnoreMouseEvents" && c[1] === true));
    h.hitWin.calls.length = 0;
    h.runtime.setFullscreenAutoHidden(false);
    assert.ok(h.hitWin.calls.some((c) => c[0] === "setIgnoreMouseEvents" && c[1] === false));
  });

  it("recoverIfCloaked treats an auto-hidden pet as hidden (#525 strobe guard)", () => {
    const h = createRuntime({ cloakInspector: makeCloakInspector({ flag: 2 }) });
    h.runtime.setFullscreenAutoHidden(true);
    assert.equal(h.runtime.recoverIfCloaked(), "hidden");
  });

  it("recoverVisiblePetAfterRendererLoad does not resurrect an auto-hidden pet", () => {
    const h = createRuntime();
    h.runtime.setFullscreenAutoHidden(true);
    h.renderWin.calls.length = 0;
    assert.equal(h.runtime.recoverVisiblePetAfterRendererLoad(), "hidden");
    assert.ok(!h.renderWin.calls.some((c) => c[0] === "showInactive"));
  });

  it("bringPetToPrimaryDisplay clears the auto-hide (explicit show intent)", () => {
    const h = createRuntime();
    h.runtime.setFullscreenAutoHidden(true);
    h.runtime.bringPetToPrimaryDisplay();
    assert.equal(h.runtime.isFullscreenAutoHidden(), false);
    assert.equal(h.runtime.isPetEffectivelyHidden(), false);
    assert.ok(h.renderWin.calls.some((c) => c[0] === "showInactive"));
  });
});

describe("hidden pet page: renderer notification", () => {
  it("notifies once per manual hide/show edge", () => {
    const h = createRuntime();
    h.runtime.setPetHidden(true);
    h.runtime.setPetHidden(true);
    assert.deepStrictEqual(
      h.calls.filter((c) => c[0] === "sendToRenderer" && c[1] === "pet-hidden-change"),
      [["sendToRenderer", "pet-hidden-change", true]],
    );

    h.runtime.setPetHidden(false);
    h.runtime.setPetHidden(false);
    assert.deepStrictEqual(
      h.calls.filter((c) => c[0] === "sendToRenderer" && c[1] === "pet-hidden-change"),
      [["sendToRenderer", "pet-hidden-change", true], ["sendToRenderer", "pet-hidden-change", false]],
    );
  });

  it("notifies once per fullscreen auto-hide edge", () => {
    const h = createRuntime();
    h.runtime.setFullscreenAutoHidden(true);
    h.runtime.setFullscreenAutoHidden(true);
    assert.deepStrictEqual(
      h.calls.filter((c) => c[0] === "sendToRenderer" && c[1] === "pet-hidden-change"),
      [["sendToRenderer", "pet-hidden-change", true]],
    );

    h.runtime.setFullscreenAutoHidden(false);
    h.runtime.setFullscreenAutoHidden(false);
    assert.deepStrictEqual(
      h.calls.filter((c) => c[0] === "sendToRenderer" && c[1] === "pet-hidden-change"),
      [["sendToRenderer", "pet-hidden-change", true], ["sendToRenderer", "pet-hidden-change", false]],
    );
  });

  it("notifies only on effective edges when hide layers stack in either order", () => {
    for (const [first, second] of [
      ["setPetHidden", "setFullscreenAutoHidden"],
      ["setFullscreenAutoHidden", "setPetHidden"],
    ]) {
      const h = createRuntime();
      h.runtime[first](true);
      h.runtime[second](true);
      assert.deepStrictEqual(
        h.calls.filter((c) => c[0] === "sendToRenderer" && c[1] === "pet-hidden-change"),
        [["sendToRenderer", "pet-hidden-change", true]],
        `${first} then ${second} should notify only the first hide`,
      );

      h.runtime.setFullscreenAutoHidden(false);
      assert.deepStrictEqual(
        h.calls.filter((c) => c[0] === "sendToRenderer" && c[1] === "pet-hidden-change"),
        [["sendToRenderer", "pet-hidden-change", true]],
        "removing the fullscreen layer leaves the manual hide in effect",
      );

      h.runtime.setPetHidden(false);
      assert.deepStrictEqual(
        h.calls.filter((c) => c[0] === "sendToRenderer" && c[1] === "pet-hidden-change"),
        [["sendToRenderer", "pet-hidden-change", true], ["sendToRenderer", "pet-hidden-change", false]],
      );
    }
  });

  it("notifies once when manual show clears the fullscreen layer", () => {
    const h = createRuntime();
    h.runtime.setFullscreenAutoHidden(true);
    h.runtime.setPetHidden(false);
    assert.deepStrictEqual(
      h.calls.filter((c) => c[0] === "sendToRenderer" && c[1] === "pet-hidden-change"),
      [["sendToRenderer", "pet-hidden-change", true], ["sendToRenderer", "pet-hidden-change", false]],
    );
  });

  it("does not notify when a mini transition defers the visibility change", () => {
    const h = createRuntime({ miniTransitioning: true });
    assert.deepStrictEqual(h.runtime.setPetHidden(true), { applied: false, deferred: true, changed: false });
    assert.deepStrictEqual(h.runtime.setFullscreenAutoHidden(true), { applied: false, deferred: true, changed: false });
    assert.deepStrictEqual(
      h.calls.filter((c) => c[0] === "sendToRenderer" && c[1] === "pet-hidden-change"),
      [],
    );
  });

  it("notifies on macOS while non-topmost windows use opacity", () => {
    const h = createRuntime({ isWin: false, isMac: true, isLinux: false, getAlwaysOnTop: () => false });
    h.runtime.setPetHidden(true);
    h.runtime.setPetHidden(false);
    assert.deepStrictEqual(
      h.calls.filter((c) => c[0] === "sendToRenderer" && c[1] === "pet-hidden-change"),
      [["sendToRenderer", "pet-hidden-change", true], ["sendToRenderer", "pet-hidden-change", false]],
    );
    assert.deepStrictEqual(
      h.renderWin.calls.filter((c) => c[0] === "setOpacity"),
      [["setOpacity", 0], ["setOpacity", 1]],
    );
    assert.ok(![...h.renderWin.calls, ...h.hitWin.calls].some((c) => c[0] === "hide" || c[0] === "showInactive"));
  });

  it("notifies before showing the render window", () => {
    const h = createRuntime();
    h.runtime.setPetHidden(true);
    const showInactive = h.renderWin.showInactive;
    let notifiedBeforeShow = false;
    h.renderWin.showInactive = () => {
      notifiedBeforeShow = h.calls.some((c) => (
        c[0] === "sendToRenderer" && c[1] === "pet-hidden-change" && c[2] === false
      ));
      showInactive();
    };

    h.runtime.setPetHidden(false);
    assert.equal(notifiedBeforeShow, true);
  });
});

describe("manual show intent hook (#935 override latch)", () => {
  it("setPetHidden(false) reports intent even when it is a visible no-op", () => {
    const notes = [];
    const h = createRuntime({ noteManualPetShow: () => notes.push("show") });
    h.runtime.setPetHidden(false);
    assert.deepStrictEqual(notes, ["show"], "a no-op show is still an intent (the stale-menu click)");
    assert.ok(h.calls.some(([name]) => name === "reassertWinTopmost"),
      "the real manual Show path must surface immediately instead of waiting for the watchdog");
  });

  it("setPetHidden(false) reports intent when it lifts an auto-hide", () => {
    const notes = [];
    const h = createRuntime({ noteManualPetShow: () => notes.push("show") });
    h.runtime.setFullscreenAutoHidden(true);
    h.runtime.setPetHidden(false);
    assert.deepStrictEqual(notes, ["show"]);
    assert.equal(h.runtime.isPetEffectivelyHidden(), false);
    assert.ok(h.calls.some(([name]) => name === "reassertWinTopmost"));
  });

  it("setPetHidden(false) preserves intent when a mini transition defers the write", () => {
    const notes = [];
    const h = createRuntime({
      miniTransitioning: true,
      noteManualPetShow: () => notes.push("show"),
    });
    const result = h.runtime.setPetHidden(false);
    assert.deepStrictEqual(result, { applied: false, deferred: true, changed: false });
    assert.deepStrictEqual(notes, ["show"],
      "the later fullscreen retry needs to know that the user explicitly requested Show");
  });

  it("hides and the auto-hide writer never report show intent", () => {
    const notes = [];
    const h = createRuntime({ noteManualPetShow: () => notes.push("show") });
    h.runtime.setPetHidden(true);
    h.runtime.setFullscreenAutoHidden(true);
    h.runtime.setFullscreenAutoHidden(false);
    assert.deepStrictEqual(notes, [], "only a manual SHOW is user intent");
  });
});

describe("stranded drag-lock release (#997 / #998)", () => {
  it("applies a quick Windows drop once, including when all cursor samples were identical", () => {
    for (const withFrame of [false, true]) {
      const { runtime } = createRuntime();
      const start = runtime.getPetWindowBounds();
      runtime.setDragLocked(true);
      runtime.beginDragSnapshot();
      if (withFrame) runtime.moveWindowForDrag();
      runtime.setDragLocked(false, { x: 44, y: 16 });
      runtime.setDragLocked(false, { x: 90, y: 50 });
      assert.deepEqual(runtime.getPetWindowBounds(), { ...start, x: start.x + 44, y: start.y + 16 });
    }
  });

  it("keeps quick Windows drops when fractional scaling rounds the initial bounds", () => {
    const effectivePixelSize = { width: 206, height: 206 };
    for (const liveSize of [{ width: 206, height: 207 }, { width: 207, height: 206 }]) {
      for (const withFrame of [false, true]) {
        const start = { x: 200, y: 101, ...liveSize };
        const { runtime } = createRuntime({ renderWin: makeWindow(start), effectivePixelSize });
        runtime.setDragLocked(true);
        runtime.beginDragSnapshot();
        if (withFrame) runtime.moveWindowForDrag();
        assert.deepEqual(runtime.getPetWindowBounds(), start);
        runtime.setDragLocked(false, { x: -60, y: 0 });
        assert.deepEqual(runtime.getPetWindowBounds(), { x: 140, y: 101, ...effectivePixelSize });
      }
    }
  });

  it("preserves a real one-DIP resize even when it restores the configured size", () => {
    const effectivePixelSize = { width: 206, height: 206 };
    for (const [from, to] of [[207, 206], [206, 207]]) {
      for (const withFrame of [false, true]) {
        const resized = { x: 200, y: 101, width: 206, height: to };
        const renderWin = makeWindow({ ...resized, height: from });
        const { runtime } = createRuntime({ renderWin, effectivePixelSize });
        runtime.setDragLocked(true);
        runtime.beginDragSnapshot();
        renderWin.setBounds(resized);
        if (withFrame) runtime.moveWindowForDrag();
        runtime.setDragLocked(false, { x: -60, y: 0 });
        assert.deepEqual(runtime.getPetWindowBounds(), resized);
      }
    }
  });

  it("keeps sampled motion, external placement and invalid drops out of the fallback", () => {
    for (const kind of ["moved", "returned", "relocated", "resized", "invalid", "non-Windows", "cancel"]) {
      const cursor = { x: 130, y: 100 };
      const { runtime } = createRuntime({ cursor: () => ({ ...cursor }), isWin: kind !== "non-Windows" });
      runtime.setDragLocked(true);
      runtime.beginDragSnapshot();
      if (kind === "moved" || kind === "returned") {
        cursor.x += 10;
        runtime.moveWindowForDrag();
        if (kind === "returned") {
          cursor.x -= 10;
          runtime.moveWindowForDrag();
        }
      }
      if (kind === "relocated") runtime.applyPetWindowBounds({ ...runtime.getPetWindowBounds(), x: 230 });
      if (kind === "resized") runtime.applyPetWindowBounds({ ...runtime.getPetWindowBounds(), width: 140 });
      const expected = runtime.getPetWindowBounds();
      const delta = kind === "invalid" ? { x: NaN, y: 8 } : { x: 42, y: 32 };
      runtime.setDragLocked(false, kind === "cancel" ? undefined : delta);
      assert.deepEqual(runtime.getPetWindowBounds(), expected, kind);
    }
  });

  it("fires the onStrandedDragLockReleased hook on every real release", () => {
    const released = [];
    const harness = createRuntime({
      onStrandedDragLockReleased: () => released.push("hook"),
    });

    // Every recovery entry funnels through releaseStrandedDragLock, so the
    // cross-process cleanup hook must fire for each of them.
    harness.runtime.setDragLocked(true);
    harness.runtime.bringPetToPrimaryDisplay();
    assert.deepStrictEqual(released, ["hook"], "bring-to-primary must fire the hook");

    harness.runtime.setDragLocked(true);
    harness.runtime.setPetHidden(true);
    assert.deepStrictEqual(released, ["hook", "hook"], "manual hide must fire the hook");

    // A release with no lock, and a normal drag end, must both stay quiet.
    harness.runtime.releaseStrandedDragLock();
    assert.deepStrictEqual(released, ["hook", "hook"], "no-lock release stays quiet");

    harness.runtime.setDragLocked(true);
    harness.runtime.setDragLocked(false);
    assert.deepStrictEqual(released, ["hook", "hook"], "normal drag end must not fire it");
  });

  it("releaseStrandedDragLock passes the drag id through to the release hook", () => {
    const received = [];
    const harness = createRuntime({
      onStrandedDragLockReleased: (dragId) => received.push(dragId),
    });
    harness.runtime.setDragLocked(true);
    harness.runtime.releaseStrandedDragLock(41);
    harness.runtime.setDragLocked(true);
    harness.runtime.releaseStrandedDragLock();
    assert.deepStrictEqual(received, [41, undefined]);
  });

  it("only a release that opts in finishes the gesture: user-invoked releases never do", () => {
    const received = [];
    const harness = createRuntime({
      onStrandedDragLockReleased: (dragId, options) => received.push([dragId, { ...options }]),
    });
    for (const userInvoked of [
      () => harness.runtime.bringPetToPrimaryDisplay(),
      () => harness.runtime.setPetHidden(true),
      () => harness.runtime.releaseStrandedDragLock(41),
    ]) {
      harness.runtime.setDragLocked(true);
      userInvoked();
    }
    harness.runtime.setDragLocked(true);
    harness.runtime.releaseStrandedDragLock(42, { finishGesture: true, documentReplaced: true });
    assert.deepStrictEqual(received.slice(0, 3).map(([, options]) => options), [
      { finishGesture: false, documentReplaced: false },
      { finishGesture: false, documentReplaced: false },
      { finishGesture: false, documentReplaced: false },
    ]);
    assert.deepStrictEqual(received[3], [42, { finishGesture: true, documentReplaced: true }]);
  });

  it("a drag that returns to its start point still followed the cursor and counts as motion (#1469)", () => {
    const cursor = { x: 130, y: 100 };
    const { runtime } = createRuntime({ cursor: () => ({ ...cursor }) });
    runtime.setDragLocked(true);
    runtime.beginDragSnapshot();
    const start = runtime.getPetWindowBounds();

    cursor.x += 10;
    runtime.moveWindowForDrag();
    assert.deepEqual(runtime.getPetWindowBounds(), { ...start, x: start.x + 10 });

    cursor.x -= 10;
    runtime.moveWindowForDrag();
    assert.deepEqual(runtime.getPetWindowBounds(), start, "the pet must follow the cursor back");

    // The live samples already placed the pet, so the release delta is not
    // applied on top even though the cursor is back where it started.
    runtime.setDragLocked(false, { x: 42, y: 32 });
    assert.deepEqual(runtime.getPetWindowBounds(), start);
  });

  it("a release delta that arrives without the lock does not move the pet (#1469)", () => {
    const { runtime } = createRuntime();
    runtime.setDragLocked(true);
    runtime.beginDragSnapshot();
    // The lock is gone while its snapshot is still around.
    runtime.setDragLocked(false);
    const start = runtime.getPetWindowBounds();
    runtime.setDragLocked(false, { x: 44, y: 16 });
    assert.deepEqual(runtime.getPetWindowBounds(), start);
  });

  it("bringPetToPrimaryDisplay releases a stranded lock so the input window follows", () => {
    const harness = createRuntime({
      effectivePixelSize: { width: 200, height: 160 },
    });
    harness.runtime.setDragLocked(true);
    harness.hitWin.calls.length = 0;

    harness.runtime.bringPetToPrimaryDisplay();

    assert.equal(harness.runtime.isDragLocked(), false);
    // syncHitWin() defers while the lock is held, so the release must land
    // BEFORE the move for the input window to follow.
    assert.ok(
      harness.hitWin.calls.some((call) => call[0] === "setBounds"),
      "hitWin bounds must be re-synced after the release",
    );
  });

  it("manual hide releases a stranded lock; manual show does not", () => {
    const harness = createRuntime();

    harness.runtime.setDragLocked(true);
    harness.runtime.setPetHidden(true);
    assert.equal(harness.runtime.isDragLocked(), false);

    harness.runtime.setDragLocked(true);
    harness.runtime.setPetHidden(false);
    assert.equal(
      harness.runtime.isDragLocked(),
      true,
      "showing the pet must not release a lock a live drag may legitimately hold",
    );
  });

  it("releaseStrandedDragLock is a no-op without a lock", () => {
    const harness = createRuntime();
    assert.equal(harness.runtime.releaseStrandedDragLock(), false);
    assert.equal(harness.runtime.isDragLocked(), false);
  });
});

describe("pet-window theme config transport", () => {
  function makeConfigChannel() {
    return {
      pet: undefined,
      hit: undefined,
      setPetConfig(config) { this.pet = config; },
      setHitConfig(config) { this.hit = config; },
    };
  }

  it("hands the pet config to the channel and keeps it out of additionalArguments", () => {
    const instances = [];
    const harness = createRuntime();
    const channel = makeConfigChannel();

    createPetRenderWindowForTest(harness, makeBrowserWindow(instances), {
      rendererConfigChannel: channel,
    });

    assert.deepStrictEqual(channel.pet, { ok: true });
    assert.strictEqual(
      instances[0].options.webPreferences.additionalArguments,
      undefined,
      "Windows caps the launch command line at 32,767 characters",
    );
  });

  it("hands the hit config to the channel and only leaves the platform argument", () => {
    const instances = [];
    const harness = createRuntime();
    const channel = makeConfigChannel();

    harness.runtime.createHitWindow({
      BrowserWindow: makeBrowserWindow(instances),
      preloadPath: "preload-hit.js",
      loadFilePath: "hit.html",
      hitThemeConfig: { ok: true },
      rendererConfigChannel: channel,
    });

    assert.deepStrictEqual(channel.hit, { ok: true });
    assert.deepStrictEqual(instances[0].options.webPreferences.additionalArguments, [
      `--hit-platform=${process.platform}`,
    ]);
  });

  it("never puts theme JSON back on the command line", () => {
    const source = fs.readFileSync(path.join(SRC_DIR, "pet-window-runtime.js"), "utf8");

    assert.ok(!source.includes('"--theme-config=" +'));
    assert.ok(!source.includes('"--hit-theme-config=" +'));
    assert.ok(source.includes("32,767"));
  });
});

describe("#1275: non-topmost Mac pet visibility preserves Space membership", () => {
  for (const setter of ["setPetHidden", "setFullscreenAutoHidden"]) {
    it(`#1275: Mac with topmost off uses only opacity for ${setter} and restores input`, () => {
      const h = createRuntime({
        isWin: false,
        isMac: true,
        isLinux: false,
        getAlwaysOnTop: () => false,
      });

      h.runtime[setter](true);
      assert.equal(h.runtime.isPetEffectivelyHidden(), true);
      assert.deepEqual(h.renderWin.calls, [["setOpacity", 0]]);
      assert.deepEqual(h.hitWin.calls, [["setIgnoreMouseEvents", true]]);

      h.renderWin.calls.length = 0;
      h.hitWin.calls.length = 0;
      h.runtime[setter](false);
      assert.equal(h.runtime.isPetEffectivelyHidden(), false);
      assert.deepEqual(h.renderWin.calls, [["setOpacity", 1]]);
      assert.deepEqual(h.hitWin.calls, [["setIgnoreMouseEvents", false]]);
    });

    for (const platform of ["darwin", "win32"]) {
      it(`#1275: ${platform} with topmost ${platform === "darwin" ? "on" : "off"} keeps hide/show for ${setter}`, () => {
        const h = createRuntime({
          isWin: platform === "win32",
          isMac: platform === "darwin",
          isLinux: false,
          getAlwaysOnTop: () => platform === "darwin",
        });

        h.runtime[setter](true);
        assert.deepEqual(h.renderWin.calls, [["hide"]]);
        assert.deepEqual(h.hitWin.calls, [["hide"], ["setIgnoreMouseEvents", true]]);

        h.renderWin.calls.length = 0;
        h.hitWin.calls.length = 0;
        h.runtime[setter](false);
        assert.deepEqual(h.renderWin.calls, [["showInactive"]]);
        assert.deepEqual(h.hitWin.calls, [["showInactive"], ["setIgnoreMouseEvents", false]]);
      });
    }

    it(`#1275: bring-to-primary clears ${setter} before restoring the non-topmost Mac pet`, () => {
      const h = createRuntime({
        isWin: false,
        isMac: true,
        isLinux: false,
        getAlwaysOnTop: () => false,
      });
      h.runtime[setter](true);
      h.renderWin.calls.length = 0;
      const hiddenAtOpacityWrites = [];
      const setOpacity = h.renderWin.setOpacity;
      h.renderWin.setOpacity = (value) => {
        hiddenAtOpacityWrites.push(h.runtime.isPetEffectivelyHidden());
        setOpacity(value);
      };

      h.runtime.bringPetToPrimaryDisplay();

      assert.equal(h.runtime.isPetEffectivelyHidden(), false);
      assert.deepEqual(hiddenAtOpacityWrites, [false]);
      assert.deepEqual(
        h.renderWin.calls.filter(([name]) => ["hide", "showInactive", "setOpacity"].includes(name)),
        [["setOpacity", 1]],
      );
      assert.ok(!h.hitWin.calls.some(([name]) => name === "hide" || name === "showInactive"));
    });
  }

  it("#1275: stacked manual and fullscreen hides restore opacity and input only after both clear", () => {
    const h = createRuntime({
      isWin: false,
      isMac: true,
      isLinux: false,
      getAlwaysOnTop: () => false,
    });
    h.runtime.setFullscreenAutoHidden(true);
    h.runtime.setPetHidden(true);
    h.runtime.setFullscreenAutoHidden(false);
    assert.equal(h.runtime.isPetEffectivelyHidden(), true);
    assert.deepEqual(h.renderWin.calls, [["setOpacity", 0]]);
    assert.deepEqual(h.hitWin.calls, [["setIgnoreMouseEvents", true]]);

    h.runtime.setPetHidden(false);
    assert.deepEqual(h.renderWin.calls, [["setOpacity", 0], ["setOpacity", 1]]);
    assert.deepEqual(h.hitWin.calls, [["setIgnoreMouseEvents", true], ["setIgnoreMouseEvents", false]]);
  });

  it("#1275: recovery leaves a hidden non-topmost Mac pet transparent", () => {
    for (const setter of ["setPetHidden", "setFullscreenAutoHidden"]) {
      const inspector = makeCloakInspector({ flag: 1 });
      const h = createRuntime({
        isWin: false,
        isMac: true,
        isLinux: false,
        getAlwaysOnTop: () => false,
        cloakInspector: inspector,
      });
      h.runtime[setter](true);
      h.renderWin.calls.length = 0;
      h.hitWin.calls.length = 0;

      assert.equal(h.runtime.recoverIfCloaked(), "hidden");
      assert.equal(h.runtime.recoverVisiblePetAfterRendererLoad(), "unsupported");
      assert.deepEqual(inspector.calls, []);
      assert.deepEqual(h.renderWin.calls, []);
      assert.deepEqual(h.hitWin.calls, []);
      assert.equal(h.runtime.isPetEffectivelyHidden(), true);
    }
  });
});

it("only allows manual animation recovery on a stable, visible Mac pet", () => {
  const mac = { isMac: true, isWin: false };
  const h = createRuntime({ ...mac, miniMode: true });
  const canRecover = h.runtime.canRecoverPetAnimation;
  const wc = h.renderWin.webContents;
  wc.isLoadingMainFrame = () => false;
  assert.equal(canRecover(), true, "a settled mini is eligible");
  h.runtime.setDragLocked(true);
  assert.equal(canRecover(), false);
  h.runtime.setDragLocked(false);
  h.runtime.setImeEditingPetDodge(true);
  assert.equal(canRecover(), false);
  h.runtime.setImeEditingPetDodge(false);
  h.runtime.beginSettingsSizePreviewProtection();
  assert.equal(canRecover(), false);
  h.runtime.endSettingsSizePreviewProtection();
  assert.equal(canRecover(), true);
  h.runtime.setPetHidden(true);
  assert.equal(canRecover(), false);
  h.runtime.setPetHidden(false);
  assert.equal(canRecover(), true);
  wc.isLoadingMainFrame = () => true;
  assert.equal(canRecover(), false);
  wc.isLoadingMainFrame = () => false;
  wc.destroyed = true;
  assert.equal(canRecover(), false);
  h.setRenderWin(null);
  assert.equal(canRecover(), false);
  for (const options of [{ miniTransitioning: true }, { isMiniAnimating: () => true }, { isRoamAnimating: () => true }]) {
    assert.equal(createRuntime({ ...mac, ...options }).runtime.canRecoverPetAnimation(), false);
  }
  assert.equal(createRuntime().runtime.canRecoverPetAnimation(), false);
});
