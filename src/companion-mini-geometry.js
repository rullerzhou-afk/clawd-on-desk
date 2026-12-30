"use strict";

// Corner-mode geometry for companion pets, ported from the main pet's src/mini.js so both pets
// dock, peek and leave the corner the same way. Pure module: no electron, no global state, every
// input is passed in so it can be unit tested without a screen.

const { resolveHorizontalEdgeContext } = require("./display-edge");

const SNAP_TOLERANCE = 30;
const PEEK_OFFSET = 25;
const JUMP_PEAK_HEIGHT = 40;
const JUMP_DURATION_MS = 350;
const FRAME_MS = 16;
// The drag path slides the window into place before the entry artwork plays.
const SLIDE_DURATION_MS = 100;
const ENTER_FALLBACK_MS = 3200;
// Leaving the corner never returns to the exact previous spot: that would snap straight back in.
const ANTI_RESNAP_PUSH = 100;

function miniEdge(size) {
  return Math.round(size.width * 0.25);
}

// mini.js checkMiniModeSnap: the window centre must sit inside a display's workArea, and the
// window must stick out past that edge by at least a quarter width minus the tolerance.
function findSnapEdge(bounds, size, displays) {
  const mEdge = miniEdge(size);
  const centerX = bounds.x + size.width / 2;
  const centerY = bounds.y + size.height / 2;
  for (const display of displays || []) {
    const wa = display && display.workArea;
    if (!wa) continue;
    if (centerX < wa.x || centerX > wa.x + wa.width) continue;
    if (centerY < wa.y || centerY > wa.y + wa.height) continue;
    if (bounds.x >= wa.x + wa.width - size.width + mEdge - SNAP_TOLERANCE) return { edge: "right", workArea: wa, display };
    if (bounds.x <= wa.x - mEdge + SNAP_TOLERANCE) return { edge: "left", workArea: wa, display };
  }
  return null;
}

// mini.js calcMiniX is deliberately asymmetric: the left edge hides ratio, the right hides 1-ratio.
function calcMiniX(workArea, size, edge, offsetRatio) {
  if (edge === "left") return workArea.x - Math.round(size.width * offsetRatio);
  return workArea.x + workArea.width - Math.round(size.width * (1 - offsetRatio));
}

function clampMiniY(workArea, y, height) {
  return Math.max(workArea.y, Math.min(y, workArea.y + workArea.height - height));
}

// mini.js getPeekMotion: a theme may override the offset/delay/duration per peek kind.
function peekMotion(theme, bounds, kind) {
  const mini = theme && theme.miniMode;
  const cfg = mini && (kind === "sleepPeek" ? mini.sleepPeek : mini.peek);
  const ratio = cfg && Number.isFinite(cfg.offsetRatio) ? cfg.offsetRatio : null;
  return {
    offset: ratio === null ? PEEK_OFFSET : Math.round(bounds.width * ratio),
    delayMs: cfg && Number.isFinite(cfg.delayMs) ? cfg.delayMs : 0,
    durationMs: cfg && Number.isFinite(cfg.durationMs) ? cfg.durationMs : 200,
  };
}

function peekTargetX(currentMiniX, edge, offset) {
  return edge === "left" ? currentMiniX + offset : currentMiniX - offset;
}

function easeOutQuad(t) {
  return t * (2 - t);
}

function slideX(startX, targetX, t) {
  return Math.round(startX + (targetX - startX) * easeOutQuad(t));
}

function jumpPoint(startX, startY, targetX, targetY, t) {
  const eased = easeOutQuad(t);
  const arc = -4 * JUMP_PEAK_HEIGHT * t * (t - 1);
  return {
    x: Math.round(startX + (targetX - startX) * eased),
    y: Math.round(startY + (targetY - startY) * eased - arc),
  };
}

// mini.js resolveExitRestingBounds: the resting rect after leaving the corner, pushed clear of
// the snap zone on the edge the pet just left.
function exitRestingBounds({ preMiniX, preMiniY, size, workArea, edge }) {
  const mEdge = miniEdge(size);
  const loose = Math.round(size.width * 0.25);
  let x = Math.max(workArea.x - loose, Math.min(preMiniX, workArea.x + workArea.width - size.width + loose));
  const y = clampMiniY(workArea, preMiniY, size.height);
  if (edge === "right" && x >= workArea.x + workArea.width - size.width + mEdge - SNAP_TOLERANCE) {
    x = workArea.x + workArea.width - size.width + mEdge - ANTI_RESNAP_PUSH;
  } else if (edge === "left" && x <= workArea.x - mEdge + SNAP_TOLERANCE) {
    x = workArea.x - mEdge + SNAP_TOLERANCE + ANTI_RESNAP_PUSH;
  }
  return { x, y, width: size.width, height: size.height };
}

// mini.js seamBoundary: only an inner seam between two displays is clipped, and the boundary is
// the local display's physical bounds edge, not its workArea edge. The shared display-edge
// resolver answers it, so the main pet's clip and this one cannot disagree.
function seamBoundary({ displays, workArea, yMid, edge }) {
  const context = resolveHorizontalEdgeContext({ displays, workArea, yMid });
  const side = edge === "right" ? context.right : context.left;
  return side.hasAdjacentDisplay ? side.physicalBoundary : null;
}

// mini.js syncContainedClip: the fraction of the window width that falls on the local display.
function seamClipFraction({ windowBounds, seamBoundary: boundary }) {
  if (!Number.isFinite(boundary) || !windowBounds || !(windowBounds.width > 0)) return null;
  const fraction = (boundary - windowBounds.x) / windowBounds.width;
  if (!Number.isFinite(fraction)) return null;
  return Math.max(0, Math.min(1, fraction));
}

// The element box of mini artwork, following the main pet's applyObjectScaleStyle: two channels,
// both anchored to the bottom edge, with the theme's per-file pixel offset and scale applied.
// Ratios are relative to the window so a resize needs no new message; the page writes them as
// calc(<ratio>% + <offset>px).
function objectScaleBox(theme, file, size, viewBox) {
  const os = (theme && theme.objectScale) || {};
  const offset = (os.fileOffsets && os.fileOffsets[file]) || {};
  const fileScale = (os.fileScales && os.fileScales[file]) || 1;
  const widthRatio = os.widthRatio || 1.9;
  const heightRatio = os.heightRatio || 1.3;
  const offsetX = os.offsetX || 0;
  const imgWidthRatio = (os.imgWidthRatio != null ? os.imgWidthRatio : widthRatio) * fileScale;
  const imgOffsetX = os.imgOffsetX != null ? os.imgOffsetX : offsetX;
  const objBottom = os.objBottom != null ? os.objBottom : (1 - (os.offsetY || 0) - heightRatio);
  const imgBottom = os.imgBottom != null ? os.imgBottom : 0.05;
  return {
    object: {
      width: widthRatio,
      height: heightRatio,
      left: offsetX,
      bottom: objBottom,
      offsetPxX: offset.x || 0,
      offsetPxY: offset.y || 0,
    },
    img: {
      width: imgWidthRatio,
      left: imgOffsetX,
      bottom: imgBottom,
      offsetPxX: offset.x || 0,
      offsetPxY: offset.y || 0,
    },
    // The box in window pixels, for the wardrobe layout the main process computes.
    boxFor(objectChannel) {
      if (objectChannel) {
        const width = size.width * widthRatio;
        const height = size.height * heightRatio;
        return {
          x: size.width * offsetX + (offset.x || 0),
          y: size.height - size.height * objBottom - (offset.y || 0) - height,
          width,
          height,
        };
      }
      const width = size.width * imgWidthRatio;
      const ratio = viewBox && viewBox.width > 0 ? viewBox.height / viewBox.width : 1;
      const height = width * ratio;
      return {
        x: size.width * imgOffsetX + (offset.x || 0),
        y: size.height - size.height * imgBottom - (offset.y || 0) - height,
        width,
        height,
      };
    },
  };
}

module.exports = {
  SNAP_TOLERANCE,
  PEEK_OFFSET,
  JUMP_PEAK_HEIGHT,
  JUMP_DURATION_MS,
  FRAME_MS,
  SLIDE_DURATION_MS,
  ENTER_FALLBACK_MS,
  ANTI_RESNAP_PUSH,
  miniEdge,
  findSnapEdge,
  calcMiniX,
  clampMiniY,
  peekMotion,
  peekTargetX,
  easeOutQuad,
  slideX,
  jumpPoint,
  exitRestingBounds,
  seamBoundary,
  seamClipFraction,
  objectScaleBox,
};
