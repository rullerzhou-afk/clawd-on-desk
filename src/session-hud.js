"use strict";

const { BrowserWindow, Menu, screen } = require("electron");
const path = require("path");
const { keepOutOfTaskbar } = require("./taskbar");
const { hasTaggedFallbackRow } = require("./session-hud-tagged-fallback");
const { splitHudExpandedRows } = require("./session-hud-expanded");
const { clampTextScale, scaleHeight, applyZoomToWindow } = require("./text-scale");
const ringGeom = require("./quota-ring-geometry");
const statusSummary = require("./session-status-summary");
const statusBadgeGeom = require("./session-status-badge-geometry");

const isLinux = process.platform === "linux";
const isMac = process.platform === "darwin";
const isWin = process.platform === "win32";

const HUD_BORDER_Y = 2;
const HUD_WIDTH = 240;
const HUD_WIDTH_COMPACT = 190;
const HUD_WIDTH_LABELS = 320;
const HUD_WIDTH_LABELS_COMPACT = 260;
const HUD_CONTEXT_USAGE_WIDTH_BUMP = 36;
const HUD_LABELS_ONLY_WIDTH_TRIM = 36;
// Room for a visible folder ellipsis, the preserved separator and a ten-digit
// tag alongside status/context chips, folder actions and the pin.
const HUD_TAGGED_FALLBACK_WIDTH_BUMP = 72;
const HUD_ROW_HEIGHT = 28;
const HUD_MAX_EXPANDED_ROWS = 3;
const HUD_MAX_EXPANDED_ROWS_LABELS = 5;
const HUD_HEIGHT = HUD_ROW_HEIGHT + HUD_BORDER_Y;
const HUD_WINDOW_SHELL = Object.freeze({
  top: 2,
  right: 3,
  bottom: 8,
  left: 3,
});
const HUD_PET_GAP = 4;
const BUBBLE_GAP = 6;
const EDGE_MARGIN = 8;
const WIN_TOPMOST_LEVEL = "pop-up-menu";
const LINUX_WINDOW_TYPE = "toolbar";
const MAC_FLOATING_TOPMOST_DELAY_MS = 120;
const HOT_ZONE_PAD = 24;
const AUTO_HIDE_POLL_MS = 200;
const HIDE_GRACE_MS = 500;
const HIDDEN_WINDOW_DESTROY_MS = 30000;
const HUD_WIDTH_GROWTH_RATIO = 0.4;
const STATUS_BADGE_OPEN_MS = 4000;
const STATUS_BADGE_FOLD_MS = 300;

function badgeClock() {
  return performance.now();
}

function clampToWorkArea(value, min, max) {
  if (max < min) return min;
  return Math.max(min, Math.min(value, max));
}

function isScreenRect(rect) {
  return !!rect
    && Number.isFinite(rect.left)
    && Number.isFinite(rect.top)
    && Number.isFinite(rect.right)
    && Number.isFinite(rect.bottom);
}

function isHudSession(session) {
  return !!session && !session.headless && session.state !== "sleeping"
    && !session.hiddenFromHud && !session.hudHiddenByPreference;
}

function snapshotHasVisibleSessions(snapshot) {
  const sessions = Array.isArray(snapshot && snapshot.sessions) ? snapshot.sessions : [];
  return sessions.some(isHudSession);
}

function evaluateBaseEligible({
  snapshot,
  sessionHudEnabled,
  petHidden,
  miniMode,
  miniTransitioning,
  showQuota,
  hiddenQuotaProviders,
  shownQuotaProviders,
}) {
  if (!snapshot) return false;
  if (petHidden) return false;
  if (miniMode || miniTransitioning) return false;
  // The Session HUD (session cards) and the quota ring are INDEPENDENT: the
  // HUD is gated by its own master switch, the ring by the quota switch. Either
  // one being eligible reveals the floating UI on a pet click — so the ring can
  // still be checked ("a remote's quota before starting work") even with the
  // Session HUD turned off.
  const hudEligible = sessionHudEnabled !== false && snapshotHasVisibleSessions(snapshot);
  const ringEligible = countQuotaCoins(snapshot, showQuota, hiddenQuotaProviders, shownQuotaProviders) > 0;
  return hudEligible || ringEligible;
}

function pointInExpandedRect(point, rect, pad) {
  if (!point || !isScreenRect(rect)) return false;
  const p = Number.isFinite(pad) ? pad : 0;
  return point.x >= rect.left - p
    && point.x <= rect.right + p
    && point.y >= rect.top - p
    && point.y <= rect.bottom + p;
}

function computeAutoHideHotZone({
  petHitRect,
  expectedHudContentBounds,
  expectedRingContentBounds,
  expectedStatusBadgeContentBounds,
  pad,
}) {
  const rects = [];
  if (isScreenRect(petHitRect)) rects.push(petHitRect);
  // The expanded HUD, attention marker, and quota ring all belong to
  // the pet's interactive surface. Moving onto any of them keeps a revealed
  // list alive.
  for (const r of [
    expectedHudContentBounds,
    expectedRingContentBounds,
    expectedStatusBadgeContentBounds,
  ]) {
    if (!r) continue;
    if (Number.isFinite(r.x) && Number.isFinite(r.y)
        && Number.isFinite(r.width) && Number.isFinite(r.height)
        && r.width > 0 && r.height > 0) {
      rects.push({ left: r.x, top: r.y, right: r.x + r.width, bottom: r.y + r.height });
    } else if (isScreenRect(r)) {
      rects.push(r);
    }
  }
  return { rects, pad: Number.isFinite(pad) ? pad : 0 };
}

function pointInHotZone(point, hotZone) {
  if (!hotZone || !Array.isArray(hotZone.rects)) return false;
  for (const rect of hotZone.rects) {
    if (pointInExpandedRect(point, rect, hotZone.pad)) return true;
  }
  return false;
}

function evaluateStatusBadgeEligible({
  kind,
  enabled,
  petHidden,
  miniMode,
  miniTransitioning,
}) {
  if (enabled !== true) return false;
  if (petHidden || miniMode || miniTransitioning) return false;
  return kind === "attention" || kind === "done" || kind === "unread";
}

function evaluateShouldShow({
  snapshot,
  sessionHudEnabled,
  sessionHudPinned,
  clickRevealed,
  inHotZone,
  now,
  visibleHoldUntil,
  hideGraceMs,
  petHidden,
  miniMode,
  miniTransitioning,
  showQuota,
  hiddenQuotaProviders,
  shownQuotaProviders,
}) {
  const baseEligible = evaluateBaseEligible({
    snapshot,
    sessionHudEnabled,
    petHidden,
    miniMode,
    miniTransitioning,
    showQuota,
    hiddenQuotaProviders,
    shownQuotaProviders,
  });
  if (!baseEligible) return { show: false, nextHoldUntil: 0 };
  if (sessionHudPinned === true) return { show: true, nextHoldUntil: 0 };
  if (clickRevealed !== true) return { show: false, nextHoldUntil: 0 };

  // revealed 态：hot zone 续命 + grace period
  let nextHoldUntil = Number.isFinite(visibleHoldUntil) ? visibleHoldUntil : 0;
  const tNow = Number.isFinite(now) ? now : 0;
  const grace = Number.isFinite(hideGraceMs) ? hideGraceMs : 0;
  if (inHotZone) {
    nextHoldUntil = tNow + grace;
  }
  const show = inHotZone || tNow < nextHoldUntil;
  return { show, nextHoldUntil };
}

function getHudMaxExpandedRows(showStateLabels = true) {
  return showStateLabels === false ? HUD_MAX_EXPANDED_ROWS : HUD_MAX_EXPANDED_ROWS_LABELS;
}

function computeHudLayout(snapshot, options = {}) {
  const sessions = (snapshot && Array.isArray(snapshot.sessions)) ? snapshot.sessions : [];
  if (sessions.length === 0) return { expanded: [], folded: [], rowCount: 0 };
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const orderedIds = (snapshot && Array.isArray(snapshot.orderedIds))
    ? snapshot.orderedIds
    : sessions.map((s) => s.id);
  const ordered = orderedIds.map((id) => byId.get(id)).filter(Boolean);
  const orderedSet = new Set(ordered.map((s) => s.id));
  const missing = sessions.filter((s) => !orderedSet.has(s.id));
  const visible = ordered.concat(missing).filter(isHudSession);
  const maxExpandedRows = getHudMaxExpandedRows(options.showStateLabels);
  const { expanded, folded } = splitHudExpandedRows(visible, maxExpandedRows);
  const rowCount = expanded.length + (folded.length > 0 ? 1 : 0);
  return { expanded, folded, rowCount };
}

// A tagged fallback row renders "<label> · <tag>"; the HUD window needs extra
// width for those rows or the tag/status label collides with the pin. The
// predicate is the SHARED one the renderer renders the row with — every
// session carries a displaySessionTag, so checking that field alone would
// widen every HUD for every user.
function layoutHasTaggedFallback(layout) {
  if (!layout) return false;
  return hasTaggedFallbackRow([...(layout.expanded || []), ...(layout.folded || [])]);
}

// One coin per (source, provider) with drawable quota. The pet-attached quota
// ring lives in its OWN window (quota-ring.html), sized and placed by
// quota-ring-geometry; the HUD no longer carries a quota strip. Here we only
// need the count — quota alone can keep the pet's floating UI up (the "check a
// remote's quota before starting work" moment), and the ring window is sized
// from it.
function countQuotaCoins(snapshot, showQuota, hiddenQuotaProviders, shownQuotaProviders) {
  return ringGeom.countQuotaCoins(snapshot, showQuota, hiddenQuotaProviders, shownQuotaProviders);
}

function computeHudHeight(rowCount) {
  if (!Number.isFinite(rowCount) || rowCount <= 0) return HUD_ROW_HEIGHT;
  return rowCount * HUD_ROW_HEIGHT + HUD_BORDER_Y;
}

function computeHudReservedOffset(cardHeight) {
  const h = Number.isFinite(cardHeight) && cardHeight > 0 ? cardHeight : HUD_ROW_HEIGHT;
  return HUD_PET_GAP + h + HUD_WINDOW_SHELL.bottom + BUBBLE_GAP;
}

function getHudWidthScale(scale, hasTaggedFallback = false) {
  const s = clampTextScale(scale);
  // Tags, chips and actions all retain their intrinsic widths. Preserve their
  // CSS viewport as text grows; the ordinary compact-width curve can only
  // reclaim room from a title that is allowed to shrink without a fixed tag.
  if (s <= 1 || hasTaggedFallback) return s;
  return 1 + (s - 1) * HUD_WIDTH_GROWTH_RATIO;
}

function computeHudOuterWidth(width, scale, widthScale = scale) {
  const s = clampTextScale(scale);
  const ws = clampTextScale(widthScale);
  return Math.round(width * ws)
    + Math.round(HUD_WINDOW_SHELL.left * s)
    + Math.round(HUD_WINDOW_SHELL.right * s);
}

function computeSessionHudBounds({ hitRect, anchorRect, workArea, width = HUD_WIDTH, height = HUD_HEIGHT, scale = 1, widthScale = scale }) {
  const followRect = isScreenRect(anchorRect) ? anchorRect : hitRect;
  if (!isScreenRect(followRect) || !workArea) return null;
  const followTop = Math.round(followRect.top);
  const followBottom = Math.round(followRect.bottom);
  const followCx = Math.round((followRect.left + followRect.right) / 2);

  // width/height arrive in CSS px (HUD constants); rects are DIP. Convert
  // everything page-rendered before mixing coordinate spaces. Height, shell and
  // gaps keep full textScale, while width can grow more gently so a large-text
  // HUD stays compact instead of turning into a banner.
  const s = clampTextScale(scale);
  const ws = clampTextScale(widthScale);
  const dipWidth = Math.round(width * ws);
  const dipHeight = Math.ceil(height * s);
  const shell = {
    top: Math.round(HUD_WINDOW_SHELL.top * s),
    right: Math.round(HUD_WINDOW_SHELL.right * s),
    bottom: Math.round(HUD_WINDOW_SHELL.bottom * s),
    left: Math.round(HUD_WINDOW_SHELL.left * s),
  };
  const petGap = Math.round(HUD_PET_GAP * s);
  const edgeMargin = Math.round(EDGE_MARGIN * s);

  const outerWidth = dipWidth + shell.left + shell.right;
  const outerHeight = dipHeight + shell.top + shell.bottom;
  const minX = Math.round(workArea.x);
  const maxX = Math.round(workArea.x + workArea.width - dipWidth);
  const x = clampToWorkArea(followCx - Math.round(dipWidth / 2), minX, maxX);

  const belowY = followBottom + petGap;
  const belowMax = workArea.y + workArea.height - edgeMargin;
  if (belowY + dipHeight <= belowMax) {
    const contentBounds = { x, y: belowY, width: dipWidth, height: dipHeight };
    return {
      bounds: {
        x: contentBounds.x - shell.left,
        y: contentBounds.y - shell.top,
        width: outerWidth,
        height: outerHeight,
      },
      contentBounds,
      flippedAbove: false,
    };
  }

  const minY = Math.round(workArea.y + edgeMargin);
  const maxY = Math.round(workArea.y + workArea.height - edgeMargin - dipHeight);
  const aboveY = followTop - dipHeight - petGap;
  const contentBounds = {
    x,
    y: clampToWorkArea(aboveY, minY, maxY),
    width: dipWidth,
    height: dipHeight,
  };
  return {
    bounds: {
      x: contentBounds.x - shell.left,
      y: contentBounds.y - shell.top,
      width: outerWidth,
      height: outerHeight,
    },
    contentBounds,
    flippedAbove: true,
  };
}

function getHudWidth(showElapsed = true, showStateLabels = true, showContextUsage = false, hasTaggedFallback = false) {
  const base = showStateLabels === false
    ? (showElapsed === false ? HUD_WIDTH_COMPACT : HUD_WIDTH)
    : (showElapsed === false ? HUD_WIDTH_LABELS_COMPACT : HUD_WIDTH_LABELS);
  let width;
  if (showStateLabels !== false && showContextUsage !== true) {
    width = Math.max(HUD_WIDTH_COMPACT, base - HUD_LABELS_ONLY_WIDTH_TRIM);
  } else {
    width = showContextUsage === true ? base + HUD_CONTEXT_USAGE_WIDTH_BUMP : base;
  }
  // A tagged fallback row appends " · <tag>" to the title. The tag stays at
  // its intrinsic width while the folder label ellipsizes, so the narrow
  // label-only widths (notably showElapsed=false) no longer fit tag + status
  // label + pin side by side. Widen the window for those rows instead of
  // letting the row overflow under the pin.
  return hasTaggedFallback ? width + HUD_TAGGED_FALLBACK_WIDTH_BUMP : width;
}

function deferMacFloatingVisibility(ctx, win) {
  if (!isMac || !win || win.isDestroyed()) return;
  const deferUntil = Date.now() + MAC_FLOATING_TOPMOST_DELAY_MS;
  win.__clawdMacDeferredVisibilityUntil = deferUntil;
  setTimeout(() => {
    if (!win || win.isDestroyed()) return;
    if (win.__clawdMacDeferredVisibilityUntil === deferUntil) {
      delete win.__clawdMacDeferredVisibilityUntil;
    }
    if (typeof ctx.reapplyMacVisibility === "function") ctx.reapplyMacVisibility();
  }, MAC_FLOATING_TOPMOST_DELAY_MS);
}

module.exports = function initSessionHud(ctx) {
  let hudWindow = null;
  let didFinishLoad = false;
  let latestSnapshot = null;
  let hudFlippedAbove = false;
  let lastReservedOffset = 0;
  let statusBadgeWasVisible = false;
  const hiddenDestroyTimers = { hud: null, ring: null, badge: null };
  // Pet-attached quota ring — a sibling floating window (quota-ring.html) that
  // shares this module's reveal / pin / grace / hot-zone lifecycle. The HUD now
  // shows sessions only; the ring shows account quota beside the pet.
  let ringWindow = null;
  let ringDidFinishLoad = false;
  let ringSide = "left";
  // View state survives low-power renderer reclamation, only in this process.
  let statusBadgeWindow = null;
  let statusBadgeDidFinishLoad = false;
  let statusBadgeLastSnapshot = null;
  let statusBadgeWidth = null;
  let statusBadgeTimer = null;
  const attention = statusSummary.createAttentionTracker();

  function getTextScale() {
    return clampTextScale(typeof ctx.getTextScale === "function" ? ctx.getTextScale() : 1);
  }
  let lastHudHeight = HUD_ROW_HEIGHT;
  let lastHudLayout = null;
  let pollTimer = null;
  let clickRevealed = false;
  let visibleHoldUntil = 0;
  let contextMenuOpen = false;

  function getCurrentSnapshot() {
    return typeof ctx.getSessionSnapshot === "function"
      ? ctx.getSessionSnapshot()
      : { sessions: [], groups: [], orderedIds: [], menuOrderedIds: [] };
  }

  function getMiniMode() {
    return typeof ctx.getMiniMode === "function" && ctx.getMiniMode();
  }

  function getMiniTransitioning() {
    return typeof ctx.getMiniTransitioning === "function" && ctx.getMiniTransitioning();
  }

  function baseEligible(snapshot = latestSnapshot) {
    return evaluateBaseEligible({
      snapshot,
      sessionHudEnabled: ctx.sessionHudEnabled,
      petHidden: ctx.petHidden,
      miniMode: getMiniMode(),
      miniTransitioning: getMiniTransitioning(),
      showQuota: ctx.sessionHudShowQuota !== false,
      hiddenQuotaProviders: ctx.quotaRingHiddenProviders,
      shownQuotaProviders: ctx.quotaRingShownProviders,
    });
  }

  function statusBadgeEligible() {
    return evaluateStatusBadgeEligible({
      kind: attention.current(),
      enabled: ctx.sessionStatusBadgeEnabled,
      petHidden: ctx.petHidden,
      miniMode: getMiniMode(),
      miniTransitioning: getMiniTransitioning(),
    });
  }

  function shouldShow(snapshot = latestSnapshot) {
    if (!baseEligible(snapshot)) return false;
    if (ctx.sessionHudPinned === true) return true;
    return clickRevealed;
  }

  function isAutoHidePollingNeeded() {
    if (!baseEligible(latestSnapshot)) return false;
    if (ctx.sessionHudPinned === true) return false;
    return clickRevealed === true;
  }

  function collectBubbleAvoidRects() {
    const rects = [];
    if (typeof ctx.getPermissionBubbleBounds === "function") {
      try {
        const permissionBounds = ctx.getPermissionBubbleBounds();
        if (Array.isArray(permissionBounds)) rects.push(...permissionBounds);
      } catch {}
    }

    if (typeof ctx.getUpdateBubbleWindow === "function") {
      try {
        const updateWindow = ctx.getUpdateBubbleWindow();
        if (updateWindow
            && !updateWindow.isDestroyed()
            && updateWindow.isVisible()
            && typeof updateWindow.getBounds === "function") {
          rects.push(updateWindow.getBounds());
        }
      } catch {}
    }
    return rects;
  }

  function collectRingAvoidRects(hudContentBounds, statusBadgeContentBounds) {
    const rects = [];
    if (hudContentBounds) rects.push(hudContentBounds);
    if (statusBadgeContentBounds) rects.push(statusBadgeContentBounds);
    rects.push(...collectBubbleAvoidRects());
    return rects;
  }

  function statusBadgeOverlapsBubble(bounds) {
    if (!bounds) return false;
    for (const rect of collectBubbleAvoidRects()) {
      if (!rect
          || !Number.isFinite(rect.x)
          || !Number.isFinite(rect.y)
          || !Number.isFinite(rect.width)
          || !Number.isFinite(rect.height)) continue;
      if (bounds.x < rect.x + rect.width
          && bounds.x + bounds.width > rect.x
          && bounds.y < rect.y + rect.height
          && bounds.y + bounds.height > rect.y) {
        return true;
      }
    }
    return false;
  }

  // Only the marker follows the body box; the HUD and the quota ring keep the
  // stable margin-box anchor. Themes without a body box fall back inside the
  // marker geometry module.
  function getPetBodyRect(petBounds) {
    return typeof ctx.getPetBodyRect === "function" ? ctx.getPetBodyRect(petBounds) : null;
  }

  function computeExpectedHudContentBounds(snapshot, scale = getTextScale()) {
    if (!ctx.win || ctx.win.isDestroyed()) return null;
    const petBounds = typeof ctx.getPetWindowBounds === "function" ? ctx.getPetWindowBounds() : null;
    if (!petBounds) return null;
    const hitRect = typeof ctx.getHitRectScreen === "function"
      ? ctx.getHitRectScreen(petBounds)
      : null;
    const anchorRect = typeof ctx.getSessionHudAnchorRect === "function"
      ? ctx.getSessionHudAnchorRect(petBounds)
      : null;
    const cx = petBounds.x + petBounds.width / 2;
    const cy = petBounds.y + petBounds.height / 2;
    const workArea = typeof ctx.getNearestWorkArea === "function"
      ? ctx.getNearestWorkArea(cx, cy)
      : { x: 0, y: 0, width: 1280, height: 800 };
    const hasTaggedFallback = layoutHasTaggedFallback(
      computeHudLayout(snapshot, { showStateLabels: ctx.sessionHudShowStateLabels !== false })
    );
    const width = getHudWidth(
      ctx.sessionHudShowElapsed !== false,
      ctx.sessionHudShowStateLabels !== false,
      ctx.sessionHudShowContextUsage !== false,
      hasTaggedFallback
    );
    const widthScale = getHudWidthScale(scale, hasTaggedFallback);
    // Must carry the SAME scale the visible HUD was laid out with — an
    // unscaled expectation makes the auto-hide hot zone smaller than the
    // real window, so the cursor "leaves" while still visually over it.
    const hudEnabled = ctx.sessionHudEnabled !== false;
    const hasSessions = snapshotHasVisibleSessions(snapshot);
    let contentBounds = null;
    if (hudEnabled && hasSessions) {
      const layout = computeHudLayout(snapshot, { showStateLabels: ctx.sessionHudShowStateLabels !== false });
      const height = computeHudHeight(layout.rowCount);
      const computed = computeSessionHudBounds({ hitRect, anchorRect, workArea, width, height, scale, widthScale });
      contentBounds = computed && computed.contentBounds;
    }
    const badge = statusBadgeEligible()
      ? computeStatusBadgeBounds(scale)
      : null;
    const statusBadgeContentBounds = badge && badge.contentBounds;
    const coinCount = countQuotaCoins(
      snapshot,
      ctx.sessionHudShowQuota !== false,
      ctx.quotaRingHiddenProviders,
      ctx.quotaRingShownProviders
    );
    const ring = coinCount > 0
      ? ringGeom.computeQuotaRingBounds({
        hitRect,
        anchorRect,
        workArea,
        coinCount,
        scale,
        avoidRects: collectRingAvoidRects(contentBounds, statusBadgeContentBounds),
      })
      : null;
    return {
      hitRect,
      contentBounds,
      statusBadgeContentBounds,
      ringContentBounds: ring && ring.contentBounds,
    };
  }

  function evaluateAutoHideCursorNow({ syncOnChange = true } = {}) {
    if (!isAutoHidePollingNeeded()) {
      stopAutoHidePoll();
      return false;
    }
    if (contextMenuOpen) {
      visibleHoldUntil = Date.now() + HIDE_GRACE_MS;
      return false;
    }
    let cursor = null;
    try {
      cursor = screen.getCursorScreenPoint();
    } catch (_err) {
      cursor = null;
    }
    let inHotZone = false;
    if (cursor) {
      // Single scale resolve for the whole evaluation: expected bounds and
      // pad must describe the same (scaled) HUD the user actually sees.
      const scale = getTextScale();
      const expected = computeExpectedHudContentBounds(latestSnapshot, scale);
      const hotZone = computeAutoHideHotZone({
        petHitRect: expected && expected.hitRect,
        expectedHudContentBounds: expected && expected.contentBounds,
        expectedRingContentBounds: expected && expected.ringContentBounds,
        expectedStatusBadgeContentBounds: expected && expected.statusBadgeContentBounds,
        pad: Math.round(HOT_ZONE_PAD * scale),
      });
      inHotZone = pointInHotZone(cursor, hotZone);
    }
    const now = Date.now();
    const result = evaluateShouldShow({
      snapshot: latestSnapshot,
      sessionHudEnabled: ctx.sessionHudEnabled,
      sessionHudPinned: ctx.sessionHudPinned,
      clickRevealed,
      inHotZone,
      now,
      visibleHoldUntil,
      hideGraceMs: HIDE_GRACE_MS,
      petHidden: ctx.petHidden,
      miniMode: getMiniMode(),
      miniTransitioning: getMiniTransitioning(),
      showQuota: ctx.sessionHudShowQuota !== false,
      hiddenQuotaProviders: ctx.quotaRingHiddenProviders,
      shownQuotaProviders: ctx.quotaRingShownProviders,
    });
    visibleHoldUntil = result.nextHoldUntil;
    // In revealed state, poll detecting !show means user moved away past grace.
    // Clear clickRevealed so subsequent ticks stop polling.
    const wasRevealed = clickRevealed;
    if (wasRevealed && !result.show && ctx.sessionHudPinned !== true) {
      clickRevealed = false;
      visibleHoldUntil = 0;
      if (syncOnChange) {
        syncSessionHud(latestSnapshot, { sendSnapshot: false });
      }
      return true;
    }
    return false;
  }

  function pollAutoHideCursor() {
    pollTimer = null;
    if (!isAutoHidePollingNeeded()) {
      stopAutoHidePoll();
      return;
    }
    evaluateAutoHideCursorNow();
    schedulePollTick();
  }

  function schedulePollTick() {
    if (pollTimer) return;
    pollTimer = setTimeout(pollAutoHideCursor, AUTO_HIDE_POLL_MS);
  }

  function startAutoHidePoll() {
    evaluateAutoHideCursorNow({ syncOnChange: false });
    if (!isAutoHidePollingNeeded()) return;
    if (!pollTimer) schedulePollTick();
  }

  function stopAutoHidePoll() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    clickRevealed = false;
    visibleHoldUntil = 0;
  }

  function managedWindow(kind) {
    if (kind === "ring") return ringWindow;
    if (kind === "badge") return statusBadgeWindow;
    return hudWindow;
  }

  function cancelHiddenDestroy(kind) {
    const kinds = kind ? [kind] : ["hud", "ring", "badge"];
    for (const key of kinds) {
      const timer = hiddenDestroyTimers[key];
      if (!timer) continue;
      clearTimeout(timer);
      hiddenDestroyTimers[key] = null;
    }
  }

  function scheduleHiddenDestroy(kind) {
    // Reclaiming a hidden HUD/ring renderer is a low-power-idle-mode behavior;
    // default mode keeps both windows warm so reveals stay instant.
    if (!ctx.lowPowerIdleMode) return;
    const win = managedWindow(kind);
    if (!win || win.isDestroyed() || win.isVisible()) return;
    if (hiddenDestroyTimers[kind]) return;
    hiddenDestroyTimers[kind] = setTimeout(() => {
      hiddenDestroyTimers[kind] = null;
      // Re-check the flag: the user may have left low-power mode while hidden.
      if (!ctx.lowPowerIdleMode) return;
      const current = managedWindow(kind);
      if (!current || current.isDestroyed() || current.isVisible()) return;
      current.destroy();
    }, HIDDEN_WINDOW_DESTROY_MS);
  }

  // Internal: clear revealed state without syncing. Caller decides next sync.
  function clearReveal() {
    clickRevealed = false;
    visibleHoldUntil = 0;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  // Public API: user clicked the pet to reveal HUD.
  function revealFromPet() {
    // Quota can expire while both overlay windows are hidden and no session
    // event arrives. Re-read before deciding eligibility so a stale cached
    // snapshot cannot resurrect a dead Orbit coin.
    latestSnapshot = getCurrentSnapshot();
    if (!baseEligible(latestSnapshot)) return;
    if (ctx.sessionHudPinned === true) return;     // pinned already always-show
    if (clickRevealed) {
      // Already revealed — refresh grace as a click tolerance.
      visibleHoldUntil = Date.now() + HIDE_GRACE_MS;
      return;
    }
    clickRevealed = true;
    visibleHoldUntil = Date.now() + HIDE_GRACE_MS;  // seed
    syncSessionHud(latestSnapshot, { sendSnapshot: true });
    startAutoHidePoll();
  }

  // Public API: settings effect router calls this when sessionHudPinned flips.
  // Router has already updated ctx.sessionHudPinned before calling.
  function handlePinnedChanged(next) {
    if (next === true) {
      stopAutoHidePoll();
      // Pinned now — HUD always shows via shouldShow. Clear any stale reveal.
      clickRevealed = false;
      visibleHoldUntil = 0;
      syncSessionHud(latestSnapshot);
      return;
    }
    // unpin transition — read real window state, NOT shouldShow() (router
    // already mirrored sessionHudPinned=false so shouldShow would return
    // false and cause the HUD to flash hidden).
    const wasVisible =
      (hudWindow && !hudWindow.isDestroyed() && hudWindow.isVisible())
      || (ringWindow && !ringWindow.isDestroyed() && ringWindow.isVisible());
    if (wasVisible && baseEligible(latestSnapshot)) {
      // Seed revealed state so the HUD stays visible until the user moves
      // away (grace period), preserving the on-screen experience.
      clickRevealed = true;
      visibleHoldUntil = Date.now() + HIDE_GRACE_MS;
      startAutoHidePoll();
      syncSessionHud(latestSnapshot);
    } else {
      syncSessionHud(latestSnapshot);
    }
  }

  function syncAutoHidePollLifecycle() {
    if (isAutoHidePollingNeeded()) startAutoHidePoll();
    else stopAutoHidePoll();
  }

  function sendSnapshot(snapshot = latestSnapshot) {
    if (!snapshot || !hudWindow || hudWindow.isDestroyed() || !didFinishLoad) return;
    if (!hudWindow.webContents || hudWindow.webContents.isDestroyed()) return;
    hudWindow.webContents.send("session-hud:session-snapshot", {
      ...snapshot,
      hudShowStateLabels: ctx.sessionHudShowStateLabels !== false,
      hudStateLabelStyle: ctx.sessionHudStateLabelStyle,
      hudShowElapsed: ctx.sessionHudShowElapsed !== false,
      hudShowContextUsage: ctx.sessionHudShowContextUsage !== false,
      hudShowQuota: ctx.sessionHudShowQuota !== false,
      hudPinned: ctx.sessionHudPinned === true,
    });
  }

  function sendI18n() {
    if (typeof ctx.getI18n !== "function") return;
    const payload = ctx.getI18n();
    if (hudWindow && !hudWindow.isDestroyed() && didFinishLoad
        && hudWindow.webContents && !hudWindow.webContents.isDestroyed()) {
      hudWindow.webContents.send("session-hud:lang-change", payload);
    }
    if (ringWindow && !ringWindow.isDestroyed() && ringDidFinishLoad
        && ringWindow.webContents && !ringWindow.webContents.isDestroyed()) {
      ringWindow.webContents.send("quota-ring:lang-change", payload);
    }
    // A marker window can outlive its preference (default mode keeps hidden
    // renderers warm). Once the preference is off it must receive no IPC.
    if (ctx.sessionStatusBadgeEnabled
        && statusBadgeWindow && !statusBadgeWindow.isDestroyed() && statusBadgeDidFinishLoad
        && statusBadgeWindow.webContents && !statusBadgeWindow.webContents.isDestroyed()) {
      statusBadgeWindow.webContents.send("session-hud:lang-change", payload);
    }
  }

  // While folding, the page plays its collapse animation in the still-wide window.
  function statusBadgeStage(since, now) {
    const openUntil = since + STATUS_BADGE_OPEN_MS;
    const foldedAt = openUntil + STATUS_BADGE_FOLD_MS;
    if (now < openUntil) return { stage: "open", nextStageAt: openUntil };
    if (now < foldedAt) return { stage: "folding", nextStageAt: foldedAt };
    return { stage: "small", nextStageAt: null };
  }

  function resolveStatusBadge() {
    if (attention.current() === "attention") return { kind: "attention" };
    const done = attention.latestDone();
    if (done) return { kind: "done", done, ...statusBadgeStage(done.since, badgeClock()) };
    const unread = attention.latestManualUnread();
    if (unread) return { kind: "unread", unread };
    return null;
  }

  function statusBadgeDonePayload(done, expanded, side) {
    return {
      kind: "done",
      agentName: done.agentName || "",
      iconUrl: done.iconUrl || null,
      expanded,
      side,
    };
  }

  function statusBadgeUnreadPayload(unread, side) {
    return {
      kind: "unread",
      agentName: unread.agentName || "",
      iconUrl: unread.iconUrl || null,
      side,
    };
  }

  function sendStatusBadgeSnapshot(payload) {
    if (!ctx.sessionStatusBadgeEnabled) return;
    if (!statusBadgeWindow || statusBadgeWindow.isDestroyed() || !statusBadgeDidFinishLoad) return;
    const contents = statusBadgeWindow.webContents;
    if (!contents || contents.isDestroyed()) return;
    const serialized = JSON.stringify(payload);
    if (serialized === statusBadgeLastSnapshot) return;
    contents.send("session-status-badge:snapshot", payload);
    statusBadgeLastSnapshot = serialized;
  }

  function clearStatusBadgeTimer() {
    if (!statusBadgeTimer) return;
    clearTimeout(statusBadgeTimer);
    statusBadgeTimer = null;
  }

  function scheduleStatusBadgeTimer(nextStageAt) {
    clearStatusBadgeTimer();
    if (!Number.isFinite(nextStageAt)) return;
    statusBadgeTimer = setTimeout(() => {
      statusBadgeTimer = null;
      repositionSessionHud();
    }, Math.max(0, nextStageAt - badgeClock()));
  }

  function ensureStatusBadge() {
    cancelHiddenDestroy("badge");
    if (statusBadgeWindow && !statusBadgeWindow.isDestroyed()) return statusBadgeWindow;
    if (!ctx.win || ctx.win.isDestroyed()) return null;

    statusBadgeDidFinishLoad = false;
    const scale = getTextScale();
    const content = statusBadgeGeom.computeStatusBadgeContentSize();
    const shell = statusBadgeGeom.constants.STATUS_BADGE_SHELL;
    statusBadgeWindow = new BrowserWindow({
      parent: ctx.win,
      width: Math.round(content.width * scale)
        + Math.round(shell.left * scale)
        + Math.round(shell.right * scale),
      height: Math.round(content.height * scale)
        + Math.round(shell.top * scale)
        + Math.round(shell.bottom * scale),
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: !isMac,
      focusable: false,
      hasShadow: false,
      backgroundColor: "#00000000",
      ...(isLinux ? { type: LINUX_WINDOW_TYPE } : {}),
      ...(isMac ? { type: "panel" } : {}),
      webPreferences: {
        preload: path.join(__dirname, "preload-session-status-badge.js"),
        nodeIntegration: false,
        contextIsolation: true,
      },
    });
    if (isWin) statusBadgeWindow.setAlwaysOnTop(true, WIN_TOPMOST_LEVEL);
    if (typeof ctx.guardAlwaysOnTop === "function") ctx.guardAlwaysOnTop(statusBadgeWindow);
    const created = statusBadgeWindow;
    created.loadFile(path.join(__dirname, "session-status-badge.html"));
    created.webContents.on("did-finish-load", () => {
      if (created !== statusBadgeWindow || created.isDestroyed()) return;
      statusBadgeDidFinishLoad = true;
      // A reloaded page starts with an empty DOM, so resend the current state.
      statusBadgeLastSnapshot = null;
      applyZoomToWindow(statusBadgeWindow, getTextScale());
      sendI18n();
      syncSessionHud();
    });
    created.on("closed", () => {
      if (created !== statusBadgeWindow) return;
      cancelHiddenDestroy("badge");
      clearStatusBadgeTimer();
      statusBadgeWindow = null;
      statusBadgeDidFinishLoad = false;
      statusBadgeLastSnapshot = null;
      notifyStatusBadgeVisibilityChanged();
    });
    return statusBadgeWindow;
  }

  function hideStatusBadge() {
    clearStatusBadgeTimer();
    statusBadgeLastSnapshot = null;
    if (statusBadgeWindow && !statusBadgeWindow.isDestroyed()) statusBadgeWindow.hide();
    notifyStatusBadgeVisibilityChanged();
    scheduleHiddenDestroy("badge");
  }

  function showStatusBadge(win) {
    if (!win || win.isDestroyed() || !statusBadgeDidFinishLoad) return;
    cancelHiddenDestroy("badge");
    if (!win.isVisible()) {
      win.showInactive();
      keepOutOfTaskbar(win);
      if (isMac) deferMacFloatingVisibility(ctx, win);
      else if (typeof ctx.reapplyMacVisibility === "function") ctx.reapplyMacVisibility();
      notifyStatusBadgeVisibilityChanged();
    }
  }

  function computeStatusBadgeBounds(scale = getTextScale()) {
    if (!ctx.win || ctx.win.isDestroyed()) return null;
    const petBounds = typeof ctx.getPetWindowBounds === "function" ? ctx.getPetWindowBounds() : null;
    if (!petBounds) return null;
    const hitRect = typeof ctx.getHitRectScreen === "function"
      ? ctx.getHitRectScreen(petBounds)
      : null;
    const anchorRect = typeof ctx.getSessionHudAnchorRect === "function"
      ? ctx.getSessionHudAnchorRect(petBounds)
      : null;
    const cx = petBounds.x + petBounds.width / 2;
    const cy = petBounds.y + petBounds.height / 2;
    const workArea = typeof ctx.getNearestWorkArea === "function"
      ? ctx.getNearestWorkArea(cx, cy)
      : { x: 0, y: 0, width: 1280, height: 800 };
    const state = resolveStatusBadge();
    if (!state) return null;
    const input = {
      hitRect,
      anchorRect,
      bodyRect: getPetBodyRect(petBounds),
      workArea,
      scale,
    };
    if (state.kind === "attention") {
      const result = statusBadgeGeom.computeStatusBadgeBounds({ ...input, kind: "attention" });
      return result ? { ...result, nextStageAt: null, payload: { kind: "attention" } } : null;
    }
    if (state.kind === "unread") {
      const result = statusBadgeGeom.computeStatusBadgeBounds({ ...input, kind: "unread" });
      return result ? {
        ...result,
        nextStageAt: null,
        payload: statusBadgeUnreadPayload(state.unread, result.side),
      } : null;
    }
    const { done, stage, nextStageAt } = state;
    const measuredWidth = statusBadgeWidth
      && statusBadgeWidth.agentName === (done.agentName || "")
      ? statusBadgeWidth.width
      : null;
    const wideWidth = measuredWidth
      ?? statusBadgeGeom.constants.STATUS_BADGE_DONE_MAX_WIDTH;
    if (stage !== "small" && ctx.doNotDisturb !== true) {
      const wide = statusBadgeGeom.computeStatusBadgeBounds({
        ...input,
        kind: "done",
        width: wideWidth,
      });
      if (wide && !statusBadgeOverlapsBubble(wide.bounds)) {
        return {
          ...wide,
          nextStageAt,
          payload: statusBadgeDonePayload(done, stage === "open", wide.side),
        };
      }
    }
    const narrow = statusBadgeGeom.computeStatusBadgeBounds({ ...input, kind: "done" });
    if (!narrow) return null;
    return {
      ...narrow,
      nextStageAt,
      payload: statusBadgeDonePayload(done, false, narrow.side),
    };
  }

  function syncStatusBadge(scale = getTextScale(), computed = null) {
    clearStatusBadgeTimer();
    if (!statusBadgeEligible()) {
      hideStatusBadge();
      return null;
    }
    const result = computed || computeStatusBadgeBounds(scale);
    if (!result) {
      hideStatusBadge();
      return null;
    }
    const win = ensureStatusBadge();
    if (!win || win.isDestroyed()) return result;
    applyZoomToWindow(win, scale);
    win.setBounds(result.bounds);
    sendStatusBadgeSnapshot(result.payload);
    showStatusBadge(win);
    scheduleStatusBadgeTimer(result.nextStageAt);
    return result;
  }

  function reportStatusBadgeWidth(width) {
    if (typeof width !== "number" || !Number.isFinite(width)) return false;
    const { STATUS_BADGE_DONE_WIDTH, STATUS_BADGE_DONE_MAX_WIDTH } = statusBadgeGeom.constants;
    if (width < STATUS_BADGE_DONE_WIDTH || width > STATUS_BADGE_DONE_MAX_WIDTH) return false;
    const state = resolveStatusBadge();
    if (!statusBadgeEligible() || !state || state.kind !== "done") return false;
    const agentName = state.done.agentName || "";
    const nextWidth = Math.round(width);
    if (statusBadgeWidth
        && statusBadgeWidth.agentName === agentName
        && statusBadgeWidth.width === nextWidth) {
      return true;
    }
    statusBadgeWidth = { agentName, width: nextWidth };
    if (state.stage !== "small") repositionSessionHud();
    return true;
  }

  function noteDashboardShown() {
    if (!ctx.sessionStatusBadgeEnabled || !attention.current()) return;
    // Seeing the list never acknowledges a completion or resolves a request.
    attention.markSeen(latestSnapshot?.sessions || []);
    syncSessionHud();
  }

  function sendRingSnapshot(snapshot = latestSnapshot, side = ringSide) {
    if (!snapshot || !ringWindow || ringWindow.isDestroyed() || !ringDidFinishLoad) return;
    if (!ringWindow.webContents || ringWindow.webContents.isDestroyed()) return;
    ringWindow.webContents.send("quota-ring:snapshot", {
      accountQuota: Array.isArray(snapshot.accountQuota) ? snapshot.accountQuota : [],
      quotaAgentIcons: snapshot.quotaAgentIcons || {},
      displayMode: ctx.quotaRingDisplayMode === "remaining" ? "remaining" : "used",
      // Sizing and drawing receive the same automatic/manual selection.
      hiddenQuotaProviders: Array.isArray(ctx.quotaRingHiddenProviders)
        ? ctx.quotaRingHiddenProviders
        : [],
      shownQuotaProviders: Array.isArray(ctx.quotaRingShownProviders) ? ctx.quotaRingShownProviders : null,
      side,
    });
  }

  // The quota ring window mirrors the HUD window's chrome (transparent,
  // non-focusable, always-on-top panel) — only the preload/page and the
  // snapshot channel differ.
  function ensureQuotaRing() {
    cancelHiddenDestroy("ring");
    if (ringWindow && !ringWindow.isDestroyed()) return ringWindow;
    if (!ctx.win || ctx.win.isDestroyed()) return null;

    ringDidFinishLoad = false;
    const scale = getTextScale();
    const provisional = ringGeom.constants;
    ringWindow = new BrowserWindow({
      parent: ctx.win,
      width: scaleHeight(provisional.COIN_SIZE + provisional.READOUT_W + 40, scale),
      height: scaleHeight(provisional.COIN_SIZE * 2 + 40, scale),
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: !isMac,
      focusable: false,
      hasShadow: false,
      backgroundColor: "#00000000",
      ...(isLinux ? { type: LINUX_WINDOW_TYPE } : {}),
      ...(isMac ? { type: "panel" } : {}),
      webPreferences: {
        preload: path.join(__dirname, "preload-quota-ring.js"),
        nodeIntegration: false,
        contextIsolation: true,
      },
    });

    if (isWin) ringWindow.setAlwaysOnTop(true, WIN_TOPMOST_LEVEL);
    if (typeof ctx.guardAlwaysOnTop === "function") ctx.guardAlwaysOnTop(ringWindow);

    ringWindow.loadFile(path.join(__dirname, "quota-ring.html"));
    ringWindow.webContents.once("did-finish-load", () => {
      ringDidFinishLoad = true;
      applyZoomToWindow(ringWindow, getTextScale());
      sendI18n();
      // Correct the renderer's optimistic default before any snapshot lands:
      // the window is created hidden, and a flashback armed while nobody can
      // see it would be spent on an empty screen.
      sendRingVisibility(ringWindow.isVisible());
      syncSessionHud();
    });
    ringWindow.on("closed", () => {
      cancelHiddenDestroy("ring");
      ringWindow = null;
      ringDidFinishLoad = false;
    });

    return ringWindow;
  }

  // The renderer replays the rolling-window number when the cluster appears
  // after that number moved, so it needs the appear/disappear edges — which it
  // cannot observe itself (a hidden Electron window does not reliably flip
  // document.visibilityState, and a pinned cluster never hides).
  function sendRingVisibility(visible) {
    if (!ringWindow || ringWindow.isDestroyed() || !ringDidFinishLoad) return;
    if (!ringWindow.webContents || ringWindow.webContents.isDestroyed()) return;
    ringWindow.webContents.send("quota-ring:visibility", visible);
  }

  function hideQuotaRing() {
    if (ringWindow && !ringWindow.isDestroyed()) {
      // Only the notification is conditional. hide() stays unconditional and
      // idempotent: isVisible() can report false while the window is merely
      // occluded (app hidden on macOS, another Space, parent state), and
      // skipping the real hide there would let the system surface it again.
      if (ringWindow.isVisible()) sendRingVisibility(false);
      ringWindow.hide();
    }
    scheduleHiddenDestroy("ring");
  }

  function showQuotaRing(win) {
    if (!win || win.isDestroyed() || !ringDidFinishLoad) return;
    cancelHiddenDestroy("ring");
    if (!win.isVisible()) {
      win.showInactive();
      keepOutOfTaskbar(win);
      if (isMac) deferMacFloatingVisibility(ctx, win);
      else if (typeof ctx.reapplyMacVisibility === "function") ctx.reapplyMacVisibility();
      sendRingVisibility(true);
    }
  }

  function computeRingBounds(snapshot, scale = getTextScale(), avoidRects = []) {
    if (!ctx.win || ctx.win.isDestroyed()) return null;
    const coinCount = countQuotaCoins(snapshot, ctx.sessionHudShowQuota !== false, ctx.quotaRingHiddenProviders, ctx.quotaRingShownProviders);
    if (coinCount <= 0) return null;
    const petBounds = typeof ctx.getPetWindowBounds === "function" ? ctx.getPetWindowBounds() : null;
    if (!petBounds) return null;
    const hitRect = typeof ctx.getHitRectScreen === "function" ? ctx.getHitRectScreen(petBounds) : null;
    const anchorRect = typeof ctx.getSessionHudAnchorRect === "function" ? ctx.getSessionHudAnchorRect(petBounds) : null;
    const cx = petBounds.x + petBounds.width / 2;
    const cy = petBounds.y + petBounds.height / 2;
    const workArea = typeof ctx.getNearestWorkArea === "function"
      ? ctx.getNearestWorkArea(cx, cy)
      : { x: 0, y: 0, width: 1280, height: 800 };
    return ringGeom.computeQuotaRingBounds({
      hitRect,
      anchorRect,
      workArea,
      coinCount,
      scale,
      avoidRects,
    });
  }

  function ensureSessionHud() {
    cancelHiddenDestroy("hud");
    if (hudWindow && !hudWindow.isDestroyed()) return hudWindow;
    if (!ctx.win || ctx.win.isDestroyed()) return null;

    didFinishLoad = false;
    hudFlippedAbove = false;
    const hasTaggedFallback = layoutHasTaggedFallback(lastHudLayout);
    const hudWidth = getHudWidth(
      ctx.sessionHudShowElapsed !== false,
      ctx.sessionHudShowStateLabels !== false,
      ctx.sessionHudShowContextUsage !== false,
      hasTaggedFallback
    );
    // Provisional CSS px → DIP size; syncSessionHud() replaces it with the
    // precise computeSessionHudBounds() result before the window is shown.
    const scale = getTextScale();
    const widthScale = getHudWidthScale(scale, hasTaggedFallback);
    hudWindow = new BrowserWindow({
      parent: ctx.win,
      width: computeHudOuterWidth(hudWidth, scale, widthScale),
      height: scaleHeight(HUD_HEIGHT + HUD_WINDOW_SHELL.top + HUD_WINDOW_SHELL.bottom, scale),
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: !isMac,
      focusable: false,
      hasShadow: false,
      backgroundColor: "#00000000",
      ...(isLinux ? { type: LINUX_WINDOW_TYPE } : {}),
      ...(isMac ? { type: "panel" } : {}),
      webPreferences: {
        preload: path.join(__dirname, "preload-session-hud.js"),
        nodeIntegration: false,
        contextIsolation: true,
      },
    });

    if (isWin) hudWindow.setAlwaysOnTop(true, WIN_TOPMOST_LEVEL);
    if (typeof ctx.guardAlwaysOnTop === "function") ctx.guardAlwaysOnTop(hudWindow);

    hudWindow.loadFile(path.join(__dirname, "session-hud.html"));
    hudWindow.webContents.once("did-finish-load", () => {
      didFinishLoad = true;
      // Explicit even though same-origin propagation usually covers it — a
      // stale partition-persisted factor must never win over prefs.
      applyZoomToWindow(hudWindow, getTextScale());
      sendI18n();
      syncSessionHud();
    });
    hudWindow.on("closed", () => {
      cancelHiddenDestroy("hud");
      hudWindow = null;
      didFinishLoad = false;
      hudFlippedAbove = false;
      notifyReservedOffsetIfChanged();
    });

    return hudWindow;
  }

  function hideSessionHud() {
    hudFlippedAbove = false;
    if (hudWindow && !hudWindow.isDestroyed()) hudWindow.hide();
    notifyReservedOffsetIfChanged();
    scheduleHiddenDestroy("hud");
  }

  function computeBounds(snapshot, scale = getTextScale()) {
    if (!ctx.win || ctx.win.isDestroyed()) return null;
    const petBounds = typeof ctx.getPetWindowBounds === "function" ? ctx.getPetWindowBounds() : null;
    if (!petBounds) return null;
    const hitRect = typeof ctx.getHitRectScreen === "function"
      ? ctx.getHitRectScreen(petBounds)
      : null;
    const anchorRect = typeof ctx.getSessionHudAnchorRect === "function"
      ? ctx.getSessionHudAnchorRect(petBounds)
      : null;
    const cx = petBounds.x + petBounds.width / 2;
    const cy = petBounds.y + petBounds.height / 2;
    const workArea = typeof ctx.getNearestWorkArea === "function"
      ? ctx.getNearestWorkArea(cx, cy)
      : { x: 0, y: 0, width: 1280, height: 800 };
    const layout = computeHudLayout(snapshot, { showStateLabels: ctx.sessionHudShowStateLabels !== false });
    const height = computeHudHeight(layout.rowCount);
    const hasTaggedFallback = layoutHasTaggedFallback(layout);
    const width = getHudWidth(
      ctx.sessionHudShowElapsed !== false,
      ctx.sessionHudShowStateLabels !== false,
      ctx.sessionHudShowContextUsage !== false,
      hasTaggedFallback
    );
    const widthScale = getHudWidthScale(scale, hasTaggedFallback);
    lastHudHeight = height;
    lastHudLayout = layout;
    return computeSessionHudBounds({ hitRect, anchorRect, workArea, width, height, scale, widthScale });
  }

  function showSessionHud(win) {
    if (!win || win.isDestroyed() || !didFinishLoad) return;
    cancelHiddenDestroy("hud");
    if (!win.isVisible()) {
      win.showInactive();
      keepOutOfTaskbar(win);
      if (isMac) deferMacFloatingVisibility(ctx, win);
      else if (typeof ctx.reapplyMacVisibility === "function") ctx.reapplyMacVisibility();
    }
    notifyReservedOffsetIfChanged();
  }

  function syncQuotaRing(snapshot, scale, hudContentBounds, statusBadgeContentBounds, options = {}) {
    const ring = shouldShow(snapshot)
      ? computeRingBounds(
        snapshot,
        scale,
        collectRingAvoidRects(hudContentBounds, statusBadgeContentBounds)
      )
      : null;
    if (!ring) {
      hideQuotaRing();
      return;
    }
    const rwin = ensureQuotaRing();
    if (!rwin || rwin.isDestroyed()) return;
    applyZoomToWindow(rwin, scale);
    rwin.setBounds(ring.bounds);
    // Send the side whenever it flips (edge crossing) even on a
    // reposition-only sync, or the renderer keeps the stale layout.
    const sideChanged = ring.side !== ringSide;
    ringSide = ring.side;
    if (options.sendSnapshot !== false || sideChanged) sendRingSnapshot(snapshot, ring.side);
    showQuotaRing(rwin);
  }

  function syncSessionHud(snapshot = latestSnapshot || getCurrentSnapshot(), options = {}) {
    latestSnapshot = snapshot;
    // Defend against stale reveal: if base eligibility dropped (last session
    // ended AND quota went away), clear any leftover clickRevealed so a future
    // new session does not pop the UI without a fresh user click.
    if (!baseEligible(snapshot)) {
      clearReveal();
    }
    syncAutoHidePollLifecycle();

    const show = shouldShow(snapshot);
    // Resolve the scale ONCE per sync and feed the same value to both windows
    // and the bounds math — separate reads could disagree mid-display-crossing.
    const scale = getTextScale();

    // ── Session HUD (sessions only; gated by its own master, independent of
    // the quota ring) ──
    const hudEnabled = ctx.sessionHudEnabled !== false;
    const hasSessions = snapshotHasVisibleSessions(snapshot);
    const hudComputed = show && hudEnabled && hasSessions ? computeBounds(snapshot, scale) : null;
    if (ctx.sessionStatusBadgeEnabled && options.sendSnapshot !== false) {
      attention.update(snapshot, Date.now(), badgeClock());
    } else if (!ctx.sessionStatusBadgeEnabled) {
      attention.clear();
    }
    if (!hudComputed) {
      hideSessionHud();
    } else {
      const win = ensureSessionHud();
      if (win && !win.isDestroyed()) {
        applyZoomToWindow(win, scale);
        hudFlippedAbove = !!hudComputed.flippedAbove;
        win.setBounds(hudComputed.bounds);
        if (options.sendSnapshot !== false) sendSnapshot(snapshot);
        showSessionHud(win);
        // Pinned HUD updates count only the rows actually presented. A folded
        // row does not expose its sessions until expanded or opened in Dashboard.
        if (ctx.sessionStatusBadgeEnabled && options.sendSnapshot !== false
            && didFinishLoad && win.isVisible() && lastHudLayout) {
          attention.markSeen(lastHudLayout.expanded);
        }
      }
    }

    const statusBadgeComputed = statusBadgeEligible()
      ? computeStatusBadgeBounds(scale)
      : null;
    syncStatusBadge(scale, statusBadgeComputed);

    // ── Quota ring (quota only; attached beside the pet) ──
    syncQuotaRing(
      snapshot,
      scale,
      hudComputed ? hudComputed.contentBounds : null,
      statusBadgeComputed ? statusBadgeComputed.contentBounds : null,
      options
    );
  }

  function broadcastSessionSnapshot(snapshot) {
    syncSessionHud(snapshot);
  }

  function repositionSessionHud() {
    syncSessionHud(latestSnapshot || getCurrentSnapshot(), { sendSnapshot: false });
  }

  function repositionQuotaRing() {
    const snapshot = latestSnapshot || getCurrentSnapshot();
    const scale = getTextScale();
    const hudComputed = shouldShow(snapshot)
      && ctx.sessionHudEnabled !== false
      && snapshotHasVisibleSessions(snapshot)
      ? computeBounds(snapshot, scale)
      : null;
    const statusBadgeComputed = statusBadgeEligible()
      ? computeStatusBadgeBounds(scale)
      : null;
    syncStatusBadge(scale, statusBadgeComputed);
    syncQuotaRing(
      snapshot,
      scale,
      hudComputed ? hudComputed.contentBounds : null,
      statusBadgeComputed ? statusBadgeComputed.contentBounds : null,
      { sendSnapshot: false }
    );
  }

  function getHudReservedOffset() {
    return readHudReservedOffset();
  }

  function readHudReservedOffset() {
    if (!hudWindow || hudWindow.isDestroyed() || !hudWindow.isVisible()) return 0;
    if (hudFlippedAbove) return 0;
    // computeHudReservedOffset works in CSS px; consumers (bubble avoidance)
    // position windows in DIP.
    return scaleHeight(computeHudReservedOffset(lastHudHeight), getTextScale());
  }

  function notifyReservedOffsetIfChanged() {
    const next = readHudReservedOffset();
    if (next === lastReservedOffset) return;
    lastReservedOffset = next;
    if (typeof ctx.onReservedOffsetChange === "function") ctx.onReservedOffsetChange(next);
  }

  // The marker is avoided by its own bounds (not the reserved offset), so its
  // appear/disappear edges ride the same bubble repositioning callback. The
  // window only ever exists while the preference is on, which keeps the
  // preference-off path identical to main.
  function notifyStatusBadgeVisibilityChanged() {
    const visible = !!(statusBadgeWindow && !statusBadgeWindow.isDestroyed() && statusBadgeWindow.isVisible());
    if (visible === statusBadgeWasVisible) return;
    statusBadgeWasVisible = visible;
    if (typeof ctx.onReservedOffsetChange === "function") ctx.onReservedOffsetChange(lastReservedOffset);
  }

  function translateMenuLabel(key) {
    if (typeof ctx.t === "function") return ctx.t(key);
    const dict = typeof ctx.getI18n === "function" ? ctx.getI18n()?.translations : null;
    return (dict && dict[key]) || key;
  }

  function showSessionContextMenu(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return { status: "invalid" };
    if (!hudWindow || hudWindow.isDestroyed() || !hudWindow.isVisible()) {
      return { status: "unavailable" };
    }
    if (!Menu || typeof Menu.buildFromTemplate !== "function") return { status: "unavailable" };
    if (contextMenuOpen) return { status: "busy" };
    const snapshot = getCurrentSnapshot();
    const sessions = Array.isArray(snapshot && snapshot.sessions) ? snapshot.sessions : [];
    const entry = sessions.find((s) => s && s.id === sessionId);
    if (!entry || !isHudSession(entry) || (entry.manuallyUnread !== true && entry.canMarkUnread !== true)) {
      return { status: "ineligible" };
    }
    const targetUnread = entry.manuallyUnread !== true;
    const menu = Menu.buildFromTemplate([
      {
        label: translateMenuLabel(targetUnread ? "sessionMarkUnread" : "sessionClearUnread"),
        click: () => {
          if (typeof ctx.setSessionManualUnread === "function") {
            ctx.setSessionManualUnread(sessionId, targetUnread);
          }
        },
      },
    ]);
    contextMenuOpen = true;
    let closed = false;
    const onClose = () => {
      if (closed) return;
      closed = true;
      contextMenuOpen = false;
      if (clickRevealed) visibleHoldUntil = Date.now() + HIDE_GRACE_MS;
    };
    // The HUD window is non-focusable. On Windows and Linux (XWayland), open
    // native menus through the shared focusable owner window so outside clicks
    // dismiss reliably and Wayland does not auto-close the popup; keep macOS on
    // the HUD panel so opening a row menu does not steal foreground app focus.
    try {
      if (!isMac && typeof ctx.popupMenuFromOwner === "function") {
        if (!ctx.popupMenuFromOwner(menu, onClose)) {
          onClose();
          return { status: "busy" };
        }
        return { status: "ok" };
      }
      menu.popup({ window: hudWindow, callback: onClose });
      return { status: "ok" };
    } catch (_err) {
      onClose();
      return { status: "unavailable" };
    }
  }

  function cleanup() {
    contextMenuOpen = false;
    stopAutoHidePoll();
    cancelHiddenDestroy();
    clearStatusBadgeTimer();
    statusBadgeLastSnapshot = null;
    statusBadgeWidth = null;
    attention.clear();
    if (hudWindow && !hudWindow.isDestroyed()) hudWindow.destroy();
    hudWindow = null;
    didFinishLoad = false;
    hudFlippedAbove = false;
    if (ringWindow && !ringWindow.isDestroyed()) ringWindow.destroy();
    ringWindow = null;
    ringDidFinishLoad = false;
    if (statusBadgeWindow && !statusBadgeWindow.isDestroyed()) statusBadgeWindow.destroy();
    statusBadgeWindow = null;
    statusBadgeDidFinishLoad = false;
    lastHudHeight = HUD_ROW_HEIGHT;
    lastHudLayout = null;
    notifyReservedOffsetIfChanged();
  }

  return {
    ensureSessionHud,
    broadcastSessionSnapshot,
    repositionSessionHud,
    repositionQuotaRing,
    syncSessionHud,
    sendI18n,
    getHudReservedOffset,
    cleanup,
    getWindow: () => hudWindow,
    getQuotaRingWindow: () => ringWindow,
    getStatusBadgeWindow: () => statusBadgeWindow,
    noteDashboardShown,
    reportStatusBadgeWidth,
    showSessionContextMenu,
    // v5 three-state API
    revealFromPet,
    handlePinnedChanged,
    clearReveal,
  };
};

module.exports.__test = {
  computeSessionHudBounds,
  computeHudLayout,
  getHudMaxExpandedRows,
  computeHudHeight,
  countQuotaCoins,
  computeHudReservedOffset,
  isHudSession,
  layoutHasTaggedFallback,
  getHudWidth,
  getHudWidthScale,
  computeHudOuterWidth,
  evaluateBaseEligible,
  evaluateShouldShow,
  pointInExpandedRect,
  computeAutoHideHotZone,
  pointInHotZone,
  evaluateStatusBadgeEligible,
  constants: {
    HUD_WIDTH,
    HUD_WIDTH_COMPACT,
    HUD_WIDTH_LABELS,
    HUD_WIDTH_LABELS_COMPACT,
    HUD_CONTEXT_USAGE_WIDTH_BUMP,
    HUD_LABELS_ONLY_WIDTH_TRIM,
    HUD_TAGGED_FALLBACK_WIDTH_BUMP,
    HUD_HEIGHT,
    HUD_ROW_HEIGHT,
    HUD_MAX_EXPANDED_ROWS,
    HUD_MAX_EXPANDED_ROWS_LABELS,
    HUD_WINDOW_SHELL,
    HUD_PET_GAP,
    BUBBLE_GAP,
    EDGE_MARGIN,
    HUD_BORDER_Y,
    HOT_ZONE_PAD,
    AUTO_HIDE_POLL_MS,
    HIDE_GRACE_MS,
    HIDDEN_WINDOW_DESTROY_MS,
    HUD_WIDTH_GROWTH_RATIO,
  },
};
