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
  // The runtime lock, which main also releases on behalf of a stalled hit window.
  const isDragLocked = options.isDragLocked || (() => false);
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
  // Asks for a visual request naming the file the renderer's released-pose
  // fallback drew, so main's projection and hit box follow it.
  const requestReleasedPoseFallback = options.requestReleasedPoseFallback || (() => false);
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

  // The pet stays in its drag pose until the gesture's fall ends. When there
  // is no fall to wait for (gravity off, or nothing to drop), the pose ends
  // here and now. Only for a gesture the hit window cannot end itself: its
  // own end-drag-reaction arrives over IPC and ends the pose normally.
  function endDragPoseAfterGesture() {
    if (isGravityFalling()) {
      dragReactionEndHeld = true;
      return;
    }
    sendToRenderer("end-drag-reaction");
  }

  // The hit window's stop path closes its gesture with drag-lock(false, dragId)
  // just before drag-end. The id names the gesture it closed, so main can
  // finish a gesture the hit window cannot, without finishing it twice.
  let hitWindowClosedDragId = null;
  // The press on whose behalf main finished a gesture, or NO_PRESS. The hit
  // window's drag-end for that same press is its late answer and must not
  // finish the gesture again; that drag-end resets this to NO_PRESS, so the
  // marker cannot swallow a later drag-end that has no press of its own. No
  // drag-end comes when the hit window crashes or its document is replaced,
  // so the marker is compared against the press that last took the lock
  // rather than cleared. NO_PRESS marks that main finished nothing yet; null
  // means no press had taken the lock yet.
  const NO_PRESS = Symbol("no press");
  let finishedByMainPress = NO_PRESS;
  function hitWindowClosedDrag(dragId) {
    return hitWindowClosedDragId != null && hitWindowClosedDragId === dragId;
  }
  // Counts the presses that took the drag lock, and remembers the count of the
  // press that last took it. Not cleared on release: after the release it still
  // names the press whose gesture a late drag-end or stranded release is about.
  // Main finishes a stranded gesture on behalf of that press only; a press
  // that arrived since (a new document after a reload) owns its own gesture,
  // which main must not finish.
  let dragLockPresses = 0;
  let dragLockHolderPress = null;
  // The drag id the holding press sent with its drag-lock(true). A stranded
  // gesture is released by this id, so the hit window never stops a newer
  // drag that happens to be running when the release arrives.
  let dragLockHolderDragId = null;
  function currentDragLockHolderPress() {
    return dragLockHolderPress;
  }
  function currentDragLockDragId() {
    return dragLockHolderDragId;
  }
  // The press that took the lock and has shown its drag pose. A resume from an
  // earlier gesture can arrive after that (the user catches a falling pet and
  // drags it at once); its state-change would cancel the new drag pose.
  let dragPoseStartedPress = null;

  // The body of drag-end: final clamp, save, resync, refresh the pose and
  // start the fall (a drop unless the hit window released on pointerup).
  function finishDragGesture(intentional) {
    if (isMiniMode() || isMiniTransitioning()) return;
    if (!getDisableMiniMode()) checkMiniModeSnap();
    if (isMiniMode() || isMiniTransitioning()) return;
    if (!hasPetWindow()) return;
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

  // The cleanup every drag end runs, whether or not the pet was clamped.
  function releaseDragAfterGesture() {
    options.onDragWatchdogEnd?.();
    setDragLocked(false);
    clearDragSnapshot();
    // Normally the preceding drag-lock(false) already re-ran the dodge, but
    // drag-end also releases the lock defensively — mirror the re-run so a
    // drag-end without a paired drag-lock(false) can't strand the deferred
    // click-through write.
    syncImeEditingPetDodge();
  }

  // A gesture the hit window cannot finish itself (it is stalled, or its
  // document was replaced mid-drag): main finishes it the way drag-end(false)
  // does, then ends the drag pose itself, after the fall if there is one.
  // Returns false when the hit window has already closed this drag, when
  // another press holds the lock since main asked (onlyIfHolderPress), or when
  // main has already finished this press.
  function finishDragGestureOnBehalf(dragId, onlyIfHolderPress) {
    if (hitWindowClosedDrag(dragId)) return false;
    if (onlyIfHolderPress != null && onlyIfHolderPress !== dragLockHolderPress) return false;
    // Already finished for this press: a second call (a stale fallback timer)
    // would clamp, save and drop a second time.
    if (finishedByMainPress === dragLockHolderPress) return false;
    finishedByMainPress = dragLockHolderPress;
    try {
      finishDragGesture(false);
    } finally {
      // Runs even if the finish threw part-way, or the drag pose could stay
      // for good. While the pet falls it waits for the landing, so it never
      // cuts a fall short.
      endDragPoseAfterGesture();
      releaseDragAfterGesture();
    }
    return true;
  }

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
  on("resume-from-reaction", (_event, request) => {
    setIdlePaused(false);
    if (isMiniTransitioning()) return;
    // Only a drag's resume can be a previous gesture's late one. A click
    // reaction's resume must deliver the state, whatever the press recorded.
    const fromDrag = !!request && request.fromDrag === true;
    // Only a press that has not started dragging can hold the lock while the
    // renderer ends the previous drag; then the resume must deliver the state.
    // Once it has started, the resume is the previous gesture's late one.
    if (fromDrag && isDragLocked() && dragPoseStartedPress === dragLockHolderPress) return;
    sendToRenderer("state-change", getCurrentState(), getCurrentSvg(), { resumeFromReaction: true });
  });
  on("released-pose-fallback", (_event, request) => {
    const file = request && typeof request.file === "string" ? request.file : null;
    if (file) requestReleasedPoseFallback(file);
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
      dragLockPresses += 1;
      dragLockHolderPress = dragLockPresses;
      dragLockHolderDragId = safeDragId;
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
      hitWindowClosedDragId = safeDragId;
      options.onDragWatchdogEnd?.();
      clearDragSnapshot();
      syncHitWin();
      syncDisplayedVisualGeometry();
      syncImeEditingPetDodge();
      // A click on a falling pet sends no drag-end: let it fall again. Not for
      // a gesture main already finished: that pet has dropped, and this late
      // release would start a second fall.
      if (dragLockHolderPress !== finishedByMainPress) endGravityPress();
    }
  });

  on("start-drag-reaction", (_event, direction) => {
    const normalized = direction === "left" || direction === "right" ? direction : null;
    // Record the press only once a drag pose is really on its way, so a theme
    // without a drag asset cannot make main drop a click reaction's resume.
    const issued = requestDragReaction
      ? !!requestDragReaction(normalized)
      : sendToRenderer("start-drag-reaction", normalized);
    if (issued && isDragLocked()) dragPoseStartedPress = dragLockHolderPress;
  });
  on("end-drag-reaction", () => endDragPoseAfterGesture());
  on("play-click-reaction", (_event, svg, duration) => {
    if (requestClickReaction) requestClickReaction(svg, duration);
    else sendToRenderer("play-click-reaction", svg, duration);
  });

  // `intentional` is true only when the hit window ended the drag on its
  // pointerup; menu, lost capture or focus and the other interruptions send it
  // false, so they drop the pet instead of throwing it.
  on("drag-end", (_event, intentional) => {
    try {
      if (dragLockHolderPress !== finishedByMainPress) {
        finishDragGesture(intentional);
      } else {
        // This drag-end is the late answer to main's own finish. The marker
        // has done its job; kept, it would swallow a later unpaired drag-end.
        finishedByMainPress = NO_PRESS;
      }
    } finally {
      releaseDragAfterGesture();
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
    // Ends the gesture for the hit window when it cannot (stalled, or its
    // document was replaced mid-drag), and ends the drag pose after the fall.
    finishDragGestureOnBehalf,
    currentDragLockHolderPress,
    currentDragLockDragId,
    // Returned for tests only.
    hitWindowClosedDrag,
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
