// --- Input window: pointer capture, drag, click detection ---
// This is the "controller" — all input decisions happen here.
// Render window is pure "view" — receives reaction commands via IPC relay.

const area = document.getElementById("hit-area");

// ── Theme config (injected via preload-hit.js additionalArguments) ──
let tc = window.hitThemeConfig || {};
let _reactions = (tc && tc.reactions) || {};

// ── Platform (injected via preload-hit.js additionalArguments) ──
const isMac = !!(window.hitPlatform && window.hitPlatform.isMac);

// Theme switch: IPC push overrides additionalArguments
if (window.hitAPI && window.hitAPI.onThemeConfig) {
  window.hitAPI.onThemeConfig((cfg) => {
    tc = cfg || {};
    _reactions = (tc && tc.reactions) || {};
  });
}

// --- State synced from main ---
let currentState = null;
let miniMode = false;
let dndEnabled = false;

window.hitAPI.onStateSync((data) => {
  if (data.currentState !== undefined) currentState = data.currentState;
  if (data.miniMode !== undefined) {
    miniMode = data.miniMode;
    area.style.cursor = miniMode ? "default" : "";
  }
  if (data.dndEnabled !== undefined) dndEnabled = data.dndEnabled;
});

// --- Drag state ---
let isDragging = false;
let didDrag = false;
// Seeded with this document's start time so drag ids stay unique across
// reloads: the previous document started earlier, so every id it can still
// issue lies below this seed and its late release cannot match a drag in this
// document. Only a clock that jumps backwards between two documents can break
// that ordering, which is why the forced release still compares the full id.
const timeOrigin = typeof performance !== "undefined" ? performance.timeOrigin : NaN;
let nextDragId = Math.floor(Number.isFinite(timeOrigin) ? timeOrigin : Date.now());
let activeDragId = null;
let activeDragPointerId = null;
const suppressedClickPointerIds = new Set();
let suppressLegacyLateClick = false;
let mouseDownX, mouseDownY;
let mouseDragPointerId = null;
let lastDragClientX;
let dragReactionDirection = null;
let dragMoveRAF = null;
// Backpressure: at most one drag-move awaits main's reply. Main reads the live
// cursor per move, so a backlog only replays after release (sticky pet).
let dragMoveInFlight = false;
let dragMovePending = false;
const DRAG_THRESHOLD = 3;

// --- Reaction state (tracked here to gate input) ---
let isReacting = false;
let isDragReacting = false;

// Cancel signal from main (e.g. state change)
window.hitAPI.onCancelReaction(() => {
  if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; clickCount = 0; firstClickDir = null; }
  isReacting = false;
  isDragReacting = false;
  dragReactionDirection = null;
});

function queueDragMove() {
  if (dragMoveInFlight) {
    dragMovePending = true;
    return;
  }
  if (dragMoveRAF !== null) return;
  dragMoveRAF = requestAnimationFrame(() => {
    dragMoveRAF = null;
    if (!isDragging) return;
    dragMoveInFlight = true;
    Promise.resolve(window.hitAPI.dragMove()).catch(() => {}).finally(() => {
      dragMoveInFlight = false;
      if (dragMovePending && isDragging) {
        dragMovePending = false;
        queueDragMove();
      }
    });
  });
}

function clearQueuedDragMove() {
  dragMovePending = false;
  if (dragMoveRAF === null) return;
  cancelAnimationFrame(dragMoveRAF);
  dragMoveRAF = null;
}

function isForeignDragPointer(event) {
  return isDragging
    && event != null
    && event.pointerId != null
    && activeDragPointerId != null
    && event.pointerId !== activeDragPointerId;
}

// --- Pointer handlers ---
area.addEventListener("pointerdown", (e) => {
  if (e.button === 0) {
    if (e.isPrimary === false) return;
    if (isDragging) stopDrag(false);
    if (e.pointerId != null) suppressedClickPointerIds.delete(e.pointerId);
    suppressLegacyLateClick = false;
    if (miniMode) { didDrag = false; return; }
    area.setPointerCapture(e.pointerId);
    mouseDragPointerId = window.hitPlatform?.platform === "win32" && e.pointerType === "mouse"
      ? e.pointerId : null;
    isDragging = true;
    didDrag = false;
    const dragId = ++nextDragId;
    activeDragId = dragId;
    activeDragPointerId = e.pointerId;
    mouseDownX = e.clientX;
    mouseDownY = e.clientY;
    lastDragClientX = e.clientX;
    dragReactionDirection = null;
    window.hitAPI.dragLock(true, e.pointerType, dragId);
    area.classList.add("dragging");
  }
});

document.addEventListener("pointermove", (e) => {
  if (isDragging) {
    if (isForeignDragPointer(e)) return;
    // A swallowed pointerup (UAC secure desktop, RDP reconnect, fullscreen
    // transition) leaves isDragging and the main-process drag lock stranded
    // while hover moves keep flowing. The first move with no pressed button
    // proves the physical gesture is over — finish through the normal stop
    // path (drag-lock false, drag-end if moved). A real drag always carries
    // buttons != 0, and a held-still mouse emits no moves at all, so a
    // genuine long press is never cut short by this.
    if (e.buttons === 0) {
      stopDrag();
      return;
    }
    if (!didDrag) {
      const totalDx = e.clientX - mouseDownX;
      const totalDy = e.clientY - mouseDownY;
      if (Math.abs(totalDx) > DRAG_THRESHOLD || Math.abs(totalDy) > DRAG_THRESHOLD) {
        didDrag = true;
        // A click reaction armed before this drag must not fire into it.
        resetClickAccumulator();
        startDragReaction(totalDx < 0 ? "left" : (totalDx > 0 ? "right" : null));
      }
    } else {
      const stepDx = e.clientX - lastDragClientX;
      if (stepDx !== 0) startDragReaction(stepDx < 0 ? "left" : "right");
    }
    lastDragClientX = e.clientX;
    queueDragMove();
  }
});

// Only the pointerup is an intentional release, which may throw the pet when
// gravity is on; the context menu, lost capture or focus and the other paths
// here interrupt the drag, and the pet just drops.
function stopDrag(intentional = false, release) {
  if (!isDragging) return;
  const cancelledPointerId = activeDragPointerId;
  const releasedId = activeDragId;
  clearQueuedDragMove();
  isDragging = false;
  activeDragId = null;
  activeDragPointerId = null;
  if (!intentional) {
    if (cancelledPointerId != null) {
      if (suppressedClickPointerIds.size >= 16) {
        suppressedClickPointerIds.delete(suppressedClickPointerIds.values().next().value);
      }
      suppressedClickPointerIds.add(cancelledPointerId);
    } else {
      suppressLegacyLateClick = true;
    }
  }
  // The hit window stays fixed during capture. If the drag ends before main
  // observes any motion, the release still has the displacement in local DIP.
  const releaseDelta = intentional && didDrag && mouseDragPointerId != null
    && release?.pointerType === "mouse" && release.pointerId === mouseDragPointerId
    ? {
      x: Math.round(release.clientX - mouseDownX),
      y: Math.round(release.clientY - mouseDownY),
    }
    : undefined;
  window.hitAPI.dragLock(false, undefined, releasedId, releaseDelta);
  mouseDragPointerId = null;
  area.classList.remove("dragging");
  if (didDrag) {
    window.hitAPI.dragEnd(intentional === true);
  }
  // A state-change cancel can arrive after pointer movement and clear the
  // input window's local reaction flag. The render window may already have
  // received startDragReaction, so an actual drag must still complete the
  // end handshake on pointerup/cancel/lost capture/blur.
  endDragReaction(didDrag);
}

document.addEventListener("pointerup", (e) => {
  if (e.button !== 0 || e.isPrimary === false) return;
  if (isForeignDragPointer(e)) {
    if (e.pointerId != null) suppressedClickPointerIds.delete(e.pointerId);
    return;
  }
  if (!isDragging) {
    if (e.pointerId != null && suppressedClickPointerIds.has(e.pointerId)) {
      suppressedClickPointerIds.delete(e.pointerId);
      return;
    }
    if (suppressLegacyLateClick) {
      suppressLegacyLateClick = false;
      return;
    }
    if (e.pointerId == null && suppressedClickPointerIds.size > 0) {
      suppressedClickPointerIds.delete(suppressedClickPointerIds.values().next().value);
      return;
    }
  }
  // A quick drop can arrive without any intervening pointermove. Use the
  // same per-axis threshold before stopDrag decides whether to send a delta.
  if (isDragging && !didDrag && mouseDragPointerId != null
    && e.pointerType === "mouse" && e.pointerId === mouseDragPointerId
    && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)
    && (Math.abs(e.clientX - mouseDownX) > DRAG_THRESHOLD
      || Math.abs(e.clientY - mouseDownY) > DRAG_THRESHOLD)) {
    didDrag = true;
    // Same as the pointermove path: a click reaction armed before this
    // gesture must not fire into what turned out to be a drag.
    resetClickAccumulator();
  }
  const wasDrag = didDrag;
  stopDrag(true, e);
  if (wasDrag) return;

  // macOS Ctrl-click is the system right-click gesture. Let the OS / our
  // contextmenu handler deal with it; do NOT treat it as the Dashboard
  // shortcut, and do NOT fall through to handleClick (would otherwise
  // leak into the click accumulator).
  if (isMac && e.ctrlKey && !e.metaKey) {
    resetClickAccumulator();
    return;
  }

  // Dashboard shortcut: Cmd-click on mac, Ctrl-click elsewhere.
  const isDashboardShortcut = isMac ? e.metaKey : (e.ctrlKey && !e.metaKey);
  if (isDashboardShortcut) {
    resetClickAccumulator();
    window.hitAPI.showDashboard();
    return;
  }

  handleClick(e.clientX);
});

area.addEventListener("pointercancel", (e) => {
  if (isForeignDragPointer(e)) return;
  stopDrag();
});
area.addEventListener("lostpointercapture", (e) => {
  if (isForeignDragPointer(e)) return;
  if (isDragging) stopDrag();
});
window.addEventListener("blur", () => stopDrag());

// Main released the lock because a user-invoked recovery ran (bring to
// primary display / send to display / hide show). If this renderer is alive
// and still holding a phantom capture, drop it through the normal stop path
// so gesture state, drag reaction and the input gate all unwind together.
window.hitAPI.onForceDragRelease((releaseDragId) => {
  if (!isDragging) return;
  if (releaseDragId != null && releaseDragId !== activeDragId) return;
  stopDrag(false);
});

// --- Click reaction logic (2-click = poke, 4-click = flail) ---
const CLICK_WINDOW_MS = 400;

let clickCount = 0;
let clickTimer = null;
let firstClickDir = null;

function _getReaction(name) {
  return _reactions[name] || null;
}

function resetClickAccumulator() {
  if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }
  clickCount = 0;
  firstClickDir = null;
}

// Fresh-read at reaction timer fire time, NOT closured at click time —
// state / DND may change inside the 400 ms accumulator window.
function canPlayReactionNow() {
  // Of the callers, the click timers are cleared when a drag starts and the
  // fourth-click flail runs from handleClick after stopDrag, so the drag check
  // here is for onDropAccepted: a file dropped on the pet mid-drag must not
  // play the click reaction. A press that has not moved is still a click.
  const dragging = isDragging && didDrag;
  return currentState === "idle" && !dndEnabled && !isReacting && !dragging;
}

function handleClick(clientX) {
  if (miniMode) {
    window.hitAPI.exitMiniMode();
    return;
  }
  if (isDragReacting) return;

  clickCount++;
  if (clickCount === 1) {
    firstClickDir = clientX < area.offsetWidth / 2 ? "left" : "right";
    // First click reveals the session HUD. Lightweight side effect — NOT
    // gated by isReacting (HUD reveal is independent of pet animation).
    window.hitAPI.revealSessionHud();
  }

  if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }

  const doubleReact = _getReaction("double");
  const annoyedReact = _getReaction("annoyed");
  const leftReact = _getReaction("clickLeft");
  const rightReact = _getReaction("clickRight");

  if (clickCount >= 4 && doubleReact) {
    clickCount = 0;
    firstClickDir = null;
    if (!canPlayReactionNow()) return;
    const files = doubleReact.files || [doubleReact.file];
    const file = files[Math.floor(Math.random() * files.length)];
    playReaction(file, doubleReact.duration || 3500);
  } else if (clickCount >= 2) {
    clickTimer = setTimeout(() => {
      clickTimer = null;
      clickCount = 0;
      const dir = firstClickDir;
      firstClickDir = null;
      if (!canPlayReactionNow()) return;
      if (annoyedReact && Math.random() < 0.5) {
        playReaction(annoyedReact.file, annoyedReact.duration || 3500);
      } else if (leftReact && rightReact) {
        const react = dir === "left" ? leftReact : rightReact;
        playReaction(react.file, react.duration || 2500);
      }
    }, CLICK_WINDOW_MS);
  } else {
    clickTimer = setTimeout(() => {
      clickTimer = null;
      clickCount = 0;
      firstClickDir = null;
    }, CLICK_WINDOW_MS);
  }
}

function playReaction(svg, duration) {
  if (!svg) return;
  isReacting = true;
  window.hitAPI.playClickReaction(svg, duration);
  // Local timer to ungate input after duration
  setTimeout(() => { isReacting = false; }, duration);
}

// --- Drag reaction ---
function startDragReaction(direction) {
  if (dndEnabled) return;
  if (isDragReacting && dragReactionDirection === direction) return;

  if (isReacting) {
    isReacting = false;
  }

  isDragReacting = true;
  dragReactionDirection = direction;
  window.hitAPI.startDragReaction(direction);
}

function endDragReaction(force = false) {
  if (!isDragReacting && !force) return;
  isDragReacting = false;
  dragReactionDirection = null;
  window.hitAPI.endDragReaction();
}

// --- OS file drop → open terminal at that directory (#459, Windows/Linux only) ---
// macOS is OUT: the pet windows live at screen-saver level so they stay above
// fullscreen apps, and macOS drag-destination search never delivers drag
// events to windows at that level (real-machine bisect, 2026-06-11 — lowering
// only the hit window doesn't help either, the overlapping screen-saver render
// window still blocks the search; ignoresMouseEvents passes mouse events
// through but NOT drag destinations). Don't re-attempt without changing the
// window-level model; listeners are simply not registered on mac.
//
// Affordance gating lives HERE (not only in main): in mini mode dragover must
// not preventDefault, so the OS shows "no drop" instead of a copy cursor that
// would then do nothing. Main re-checks mini (and platform) as the second layer.
function dragHasFiles(e) {
  const types = e.dataTransfer && e.dataTransfer.types;
  if (!types) return false;
  for (const t of types) { if (t === "Files") return true; }
  return false;
}

if (!isMac) {
  area.addEventListener("dragover", (e) => {
    if (miniMode || !dragHasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  });

  area.addEventListener("drop", (e) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    if (miniMode) return;
    const paths = [];
    for (const file of e.dataTransfer.files || []) {
      const p = window.hitAPI.getPathForFile(file);
      if (typeof p === "string" && p) paths.push(p);
    }
    if (paths.length) window.hitAPI.dropPaths(paths);
  });

  // Main confirmed the drop opened a terminal → react. Routed back through the
  // local playReaction so isReacting gating stays consistent. Best-effort with a
  // fallback chain: double (Clawd) → clickLeft/clickRight poke (Calico) →
  // nothing (Cloudling only ships a drag reaction; no new theme capability is
  // invented for drops).
  window.hitAPI.onDropAccepted(() => {
    if (!canPlayReactionNow()) return;
    const doubleReact = _getReaction("double");
    if (doubleReact) {
      const files = doubleReact.files || [doubleReact.file];
      playReaction(files[Math.floor(Math.random() * files.length)], doubleReact.duration || 3500);
      return;
    }
    const left = _getReaction("clickLeft");
    const right = _getReaction("clickRight");
    const poke = left && right ? (Math.random() < 0.5 ? left : right) : (left || right);
    if (poke) playReaction(poke.file, poke.duration || 2500);
  });
}

// --- Right-click context menu ---
// #1260: a menu popped mid-drag runs a modal loop that takes the OS mouse
// capture and swallows the closing pointerup, and while dragLocked is held
// syncHitWin() keeps the input window at its pre-drag rect. After the menu
// closes no pointer event reaches this renderer again (capture is gone and
// the cursor sits over the pet's new position, off the stale input rect), so
// the buttons=0 move self-heal can never fire and the drag strand is
// permanent — pet frozen in the drag pose, input window stranded at the old
// rect, right-click falling through to whatever is underneath. Ending the
// drag through the normal stop path BEFORE the menu opens leaves nothing to
// strand regardless of what the menu loop swallows.
document.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  // A menu breaks the click streak too: on macOS Ctrl+click opens it and the
  // drag it interrupted swallows the release that would otherwise reset this.
  resetClickAccumulator();
  if (isDragging) stopDrag();
  window.hitAPI.showContextMenu();
});
