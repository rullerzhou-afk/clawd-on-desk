"use strict";

const path = require("path");

function requiredDependency(value, name) {
  if (!value) throw new Error(`registerPetInteractionIpc requires ${name}`);
  return value;
}

function isTrustedMainFrameEvent(event, webContents) {
  if (!event || !webContents || event.sender !== webContents) return false;
  try {
    return !!event.senderFrame && event.senderFrame === webContents.mainFrame;
  } catch {
    return false;
  }
}

function registerPetInteractionIpc(options = {}) {
  const ipcMain = requiredDependency(options.ipcMain, "ipcMain");
  const showContextMenu = requiredDependency(options.showContextMenu, "showContextMenu");
  const moveWindowForDrag = requiredDependency(options.moveWindowForDrag, "moveWindowForDrag");
  const setIdlePaused = requiredDependency(options.setIdlePaused, "setIdlePaused");
  const isMiniTransitioning = requiredDependency(options.isMiniTransitioning, "isMiniTransitioning");
  const getCurrentState = requiredDependency(options.getCurrentState, "getCurrentState");
  const getCurrentSvg = requiredDependency(options.getCurrentSvg, "getCurrentSvg");
  const sendToRenderer = requiredDependency(options.sendToRenderer, "sendToRenderer");
  const requestDragReaction = options.requestDragReaction || null;
  const requestClickReaction = options.requestClickReaction || null;
  const refreshIdleVisualAfterDrag = options.refreshIdleVisualAfterDrag || (() => {});
  const recoverVisiblePetAfterRendererLoad = requiredDependency(
    options.recoverVisiblePetAfterRendererLoad,
    "recoverVisiblePetAfterRendererLoad"
  );
  const setDragLocked = requiredDependency(options.setDragLocked, "setDragLocked");
  const setMouseOverPet = requiredDependency(options.setMouseOverPet, "setMouseOverPet");
  const cancelRoam = requiredDependency(options.cancelRoam, "cancelRoam");
  const beginDragSnapshot = requiredDependency(options.beginDragSnapshot, "beginDragSnapshot");
  const clearDragSnapshot = requiredDependency(options.clearDragSnapshot, "clearDragSnapshot");
  const syncHitWin = requiredDependency(options.syncHitWin, "syncHitWin");
  const isMiniMode = requiredDependency(options.isMiniMode, "isMiniMode");
  const checkMiniModeSnap = requiredDependency(options.checkMiniModeSnap, "checkMiniModeSnap");
  const hasPetWindow = requiredDependency(options.hasPetWindow, "hasPetWindow");
  const getPetWindowBounds = requiredDependency(options.getPetWindowBounds, "getPetWindowBounds");
  const getCurrentPixelSize = requiredDependency(options.getCurrentPixelSize, "getCurrentPixelSize");
  // #408: prefer the effective (frozen, when keepSizeAcrossDisplays) size over
  // re-reading live bounds; falls back to proportional when not provided.
  const getEffectiveCurrentPixelSize = options.getEffectiveCurrentPixelSize || getCurrentPixelSize;
  const computeDragEndBounds = requiredDependency(options.computeDragEndBounds, "computeDragEndBounds");
  const applyPetWindowBounds = requiredDependency(options.applyPetWindowBounds, "applyPetWindowBounds");
  const flushRuntimeStateToPrefs = requiredDependency(
    options.flushRuntimeStateToPrefs,
    "flushRuntimeStateToPrefs"
  );
  const reassertWinTopmost = requiredDependency(options.reassertWinTopmost, "reassertWinTopmost");
  const scheduleHwndRecovery = requiredDependency(options.scheduleHwndRecovery, "scheduleHwndRecovery");
  const repositionFloatingBubbles = requiredDependency(
    options.repositionFloatingBubbles,
    "repositionFloatingBubbles"
  );
  const exitMiniMode = requiredDependency(options.exitMiniMode, "exitMiniMode");
  const getDisableMiniMode = options.getDisableMiniMode || (() => false);
  const getFocusableLocalHudSessionIds = requiredDependency(
    options.getFocusableLocalHudSessionIds,
    "getFocusableLocalHudSessionIds"
  );
  const focusLog = requiredDependency(options.focusLog, "focusLog");
  const showDashboard = requiredDependency(options.showDashboard, "showDashboard");
  const focusSession = requiredDependency(options.focusSession, "focusSession");
  const revealSessionHud = requiredDependency(options.revealSessionHud, "revealSessionHud");
  const setLowPowerIdlePaused = requiredDependency(
    options.setLowPowerIdlePaused,
    "setLowPowerIdlePaused"
  );
  const setAccessoryMirror = options.setAccessoryMirror || (() => {});
  // Re-sends the current state so the renderer can swap a theme's static
  // deep-sleep substitute in or out after its power policy changed.
  const refreshLowPowerVisual = options.refreshLowPowerVisual || (() => false);
  const isReactionVisualActive = options.isReactionVisualActive || (() => false);
  const settleVisual = options.settleVisual || (() => false);
  const syncDisplayedVisualGeometry = options.syncDisplayedVisualGeometry || (() => {});
  // #640: the editing-overlap dodge defers its hit-window click-through write
  // while a drag is in flight; drag-lock release must re-run the sync so the
  // state the drag ended in (overlapping or not) gets applied.
  const syncImeEditingPetDodge = options.syncImeEditingPetDodge || (() => {});
  // Gravity: a drag released in mid-air falls to the floor, or is thrown when
  // released fast.
  const startGravityFall = options.startGravityFall || (() => false);
  const beginGravityDrag = options.beginGravityDrag || (() => {});
  const recordGravityDragSample = options.recordGravityDragSample || (() => {});
  const endGravityPress = options.endGravityPress || (() => false);
  const isGravityFalling = options.isGravityFalling || (() => false);
  const setGravityFallEndHandler = options.setGravityFallEndHandler || (() => {});
  const statPath = requiredDependency(options.statPath, "statPath");
  const openTerminalAt = requiredDependency(options.openTerminalAt, "openTerminalAt");
  const dropLog = options.dropLog || (() => {});
  const isMacPlatform = options.isMacPlatform != null
    ? !!options.isMacPlatform
    : process.platform === "darwin";
  const disposers = [];

  // The pet keeps its drag pose while falling: the hit window's
  // end-drag-reaction is held until the fall ends (landed or caught mid-air).
  let dragReactionEndHeld = false;
  // The renderer's landing squash may still be running (up to 360 ms) when a
  // new drag takes over; that drag ends it, so it can't carry into the drag
  // pose or around the next throw's spin pivot.
  let landingSquashShown = false;
  function finishGravityFall(landed, landing) {
    if (landed) {
      if (landing && landing.intensity > 0) {
        sendToRenderer("gravity-landed", landing.intensity);
        landingSquashShown = true;
      }
      flushRuntimeStateToPrefs();
      reassertWinTopmost();
      scheduleHwndRecovery();
      syncHitWin();
      syncDisplayedVisualGeometry();
      repositionFloatingBubbles();
    }
    if (!dragReactionEndHeld) return;
    dragReactionEndHeld = false;
    sendToRenderer("end-drag-reaction");
  }
  // All fall entry points share this end handler.
  setGravityFallEndHandler(finishGravityFall);

  function on(channel, listener) {
    ipcMain.on(channel, listener);
    disposers.push(() => ipcMain.removeListener(channel, listener));
  }

  function handle(channel, handler) {
    ipcMain.handle(channel, handler);
    disposers.push(() => ipcMain.removeHandler(channel));
  }

  on("show-context-menu", showContextMenu);
  // invoke, not send: the reply is the hit renderer's backpressure signal.
  handle("drag-move", () => {
    options.onDragWatchdogMove?.();
    moveWindowForDrag();
    // Positions during the drag measure the throw on release.
    recordGravityDragSample();
  });
  on("pet-visual-ready", (event) => recoverVisiblePetAfterRendererLoad(event));
  on("pet-visual-settled", (event, payload) => settleVisual(event, payload));

  on("pause-cursor-polling", () => {
    setIdlePaused(true);
  });
  on("resume-from-reaction", () => {
    setIdlePaused(false);
    if (isMiniTransitioning()) return;
    sendToRenderer("state-change", getCurrentState(), getCurrentSvg(), { resumeFromReaction: true });
  });
  on("low-power-idle-paused", (_event, paused) => {
    setLowPowerIdlePaused(!!paused);
  });
  on("low-power-visual-refresh", (_event, request) => {
    const state = request && typeof request.state === "string" ? request.state : null;
    const file = request && typeof request.file === "string" ? request.file : null;
    if (!state || !file || isMiniTransitioning()) return;
    // A late request (the pet moved on, the theme changed) yields to the
    // current state; that state's own request already resolved the asset.
    if (state !== getCurrentState() || file !== getCurrentSvg()) return;
    // Re-rendering would cancel the reaction; the state re-sent when it ends
    // picks the right asset.
    if (isReactionVisualActive()) return;
    refreshLowPowerVisual();
  });
  // The renderer is the only side that knows whether the accessory ended up
  // mirrored (mini edge flip composed with the asset-direction flip). Hit
  // geometry consumes this instead of predicting it.
  on("accessory-mirror", (_event, mirrored) => {
    setAccessoryMirror(!!mirrored);
  });

  on("drag-lock", (_event, locked, pointerType, dragId, releaseDelta) => {
    // Only a number can match the hit window's own drag id; anything else
    // takes the legacy no-id recovery path instead of matching no drag at all.
    const safeDragId = Number.isFinite(dragId) ? dragId : null;
    setDragLocked(!!locked, releaseDelta);
    if (locked) {
      options.onDragWatchdogStart?.({ dragId: safeDragId, pointerType });
      options.onDragLockAcquired?.();
      setMouseOverPet(true);
      cancelRoam();
      beginGravityDrag();
      if (landingSquashShown) {
        landingSquashShown = false;
        sendToRenderer("gravity-squash-end");
      }
      beginDragSnapshot();
    } else {
      options.onDragWatchdogEnd?.();
      clearDragSnapshot();
      syncHitWin();
      syncDisplayedVisualGeometry();
      syncImeEditingPetDodge();
      // A click on a falling pet sends no drag-end: let it fall again.
      endGravityPress();
    }
  });

  on("start-drag-reaction", (_event, direction) => {
    const normalized = direction === "left" || direction === "right" ? direction : null;
    if (requestDragReaction) requestDragReaction(normalized);
    else sendToRenderer("start-drag-reaction", normalized);
  });
  on("end-drag-reaction", () => {
    if (isGravityFalling()) {
      dragReactionEndHeld = true;
      return;
    }
    sendToRenderer("end-drag-reaction");
  });
  on("play-click-reaction", (_event, svg, duration) => {
    if (requestClickReaction) requestClickReaction(svg, duration);
    else sendToRenderer("play-click-reaction", svg, duration);
  });

  // `intentional` is true only when the hit window ended the drag on its
  // pointerup; menu, lost capture or focus and the other interruptions send it
  // false, so they drop the pet instead of throwing it.
  on("drag-end", (_event, intentional) => {
    try {
      if (!isMiniMode() && !isMiniTransitioning()) {
        if (!getDisableMiniMode()) checkMiniModeSnap();
        if (isMiniMode() || isMiniTransitioning()) return;
        if (hasPetWindow()) {
          const virtualBounds = getPetWindowBounds();
          const size = getEffectiveCurrentPixelSize();
          const clamped = computeDragEndBounds(virtualBounds, size);
          if (clamped) {
            applyPetWindowBounds(clamped);
            flushRuntimeStateToPrefs();
          }
          reassertWinTopmost();
          scheduleHwndRecovery();
          syncHitWin();
          syncDisplayedVisualGeometry();
          repositionFloatingBubbles();
          refreshIdleVisualAfterDrag();
          // Gravity on: a pet released in mid-air drops to the floor.
          startGravityFall(finishGravityFall, intentional === true);
        }
      }
    } finally {
      options.onDragWatchdogEnd?.();
      setDragLocked(false);
      clearDragSnapshot();
      // Normally the preceding drag-lock(false) already re-ran the dodge, but
      // this handler also releases the lock defensively — mirror the re-run so
      // a drag-end without a paired drag-lock(false) can't strand the deferred
      // click-through write.
      syncImeEditingPetDodge();
    }
  });

  on("exit-mini-mode", () => {
    if (isMiniMode()) exitMiniMode();
  });

  on("pet-interaction:reveal-session-hud", () => {
    revealSessionHud();
  });

  // OS file drop from the hit window (#459, Windows/Linux only): first path
  // wins, files resolve to their parent directory, then open a plain terminal
  // there (no agent). The accept ping goes back to the SENDING window (hit
  // renderer plays its own reaction so its isReacting gate stays consistent).
  // macOS never registers the renderer-side listeners (screen-saver-level
  // windows are invisible to macOS drag-destination search); this guard is the
  // second layer so a stray IPC can't open terminals there either.
  on("pet-drop-paths", async (event, paths) => {
    try {
      if (isMacPlatform) {
        dropLog("drop ignored: OS file drop is disabled on macOS");
        return;
      }
      if (isMiniMode() || isMiniTransitioning()) return;
      if (!Array.isArray(paths)) return;
      const first = paths.find((p) => typeof p === "string" && p.length > 0);
      if (!first) return;
      let stats;
      try {
        stats = await statPath(first);
      } catch (_) {
        dropLog(`drop ignored: stat failed for ${first}`);
        return;
      }
      const dir = stats.isDirectory() ? first : path.dirname(first);
      const result = await openTerminalAt(dir);
      if (result && result.ok) {
        dropLog(`drop opened terminal=${result.terminal} dir=${dir}`);
        const sender = event && event.sender;
        if (sender && typeof sender.send === "function" && !(typeof sender.isDestroyed === "function" && sender.isDestroyed())) {
          sender.send("pet-drop-accepted");
        }
      } else {
        dropLog(`drop terminal launch failed: ${(result && result.message) || "unknown"}`);
      }
    } catch (err) {
      dropLog(`drop error: ${(err && err.message) || err}`);
    }
  });

  on("focus-terminal", () => {
    const focusableIds = getFocusableLocalHudSessionIds();
    focusLog(`focus request source=pet-body sid=- focusableCount=${focusableIds.length}`);
    if (focusableIds.length > 1) {
      focusLog(`focus result branch=none reason=multi-session-open-dashboard count=${focusableIds.length}`);
      showDashboard();
      return;
    }
    if (focusableIds.length === 1) {
      focusSession(focusableIds[0], { requestSource: "pet-body" });
      return;
    }
    focusLog("focus result branch=none reason=no-focusable-session source=pet-body");
  });

  return {
    dispose() {
      while (disposers.length) {
        const dispose = disposers.pop();
        dispose();
      }
    },
  };
}

module.exports = {
  isTrustedMainFrameEvent,
  registerPetInteractionIpc,
};
