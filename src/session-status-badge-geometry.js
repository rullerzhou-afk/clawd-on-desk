"use strict";

// Compact, fixed-size marker tucked against the pet's upper right corner.
const STATUS_BADGE_WIDTH = 20;
const STATUS_BADGE_HEIGHT = 20;
const STATUS_BADGE_DONE_WIDTH = 26;
const STATUS_BADGE_DONE_HEIGHT = 26;
const STATUS_BADGE_DONE_MAX_WIDTH = 200;
const STATUS_BADGE_SHELL = Object.freeze({ top: 1, right: 1, bottom: 1, left: 1 });
const STATUS_BADGE_PET_GAP = 2;
const STATUS_BADGE_EDGE_MARGIN = 8;

function isScreenRect(rect) {
  return !!rect
    && Number.isFinite(rect.left)
    && Number.isFinite(rect.top)
    && Number.isFinite(rect.right)
    && Number.isFinite(rect.bottom);
}

function clamp(value, min, max) {
  if (max < min) return min;
  return Math.max(min, Math.min(value, max));
}

function computeStatusBadgeContentSize(kind = "attention", expandedWidth = null) {
  if (kind === "done") {
    const width = Number.isFinite(expandedWidth)
      ? clamp(Math.round(expandedWidth), STATUS_BADGE_DONE_WIDTH, STATUS_BADGE_DONE_MAX_WIDTH)
      : STATUS_BADGE_DONE_WIDTH;
    return {
      width,
      height: STATUS_BADGE_DONE_HEIGHT,
    };
  }
  if (kind === "unread") {
    return {
      width: STATUS_BADGE_DONE_WIDTH,
      height: STATUS_BADGE_DONE_HEIGHT,
    };
  }
  return {
    width: STATUS_BADGE_WIDTH,
    height: STATUS_BADGE_HEIGHT,
  };
}

function resolveStatusBadgeSide({
  petLeft,
  petRight,
  workArea,
  badgeWidth,
  gap = STATUS_BADGE_PET_GAP,
  margin = STATUS_BADGE_EDGE_MARGIN,
}) {
  if (!workArea) return "right";
  const need = badgeWidth + gap + margin;
  const leftRoom = petLeft - workArea.x;
  const rightRoom = (workArea.x + workArea.width) - petRight;
  if (rightRoom >= need) return "right";
  if (leftRoom >= need) return "left";
  return rightRoom >= leftRoom ? "right" : "left";
}

// The marker hugs the body box (hitBoxes.default): its left edge sits `gap`
// past the body's right edge and its bottom edge lines up with the body's top
// edge, so it leans against the upper right corner without covering the pet.
// Themes without a body box fall back to the stable anchor, then the hit rect.
function computeStatusBadgeBounds({
  hitRect,
  anchorRect,
  bodyRect,
  workArea,
  scale = 1,
  kind = "attention",
  width = null,
}) {
  const followRect = isScreenRect(bodyRect) ? bodyRect
    : isScreenRect(anchorRect) ? anchorRect
      : hitRect;
  if (!isScreenRect(followRect) || !workArea) return null;
  const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
  const content = computeStatusBadgeContentSize(kind, width);
  const contentW = Math.round(content.width * s);
  const contentH = Math.round(content.height * s);
  const gap = Math.round(STATUS_BADGE_PET_GAP * s);
  const margin = Math.round(STATUS_BADGE_EDGE_MARGIN * s);
  const shell = {
    top: Math.round(STATUS_BADGE_SHELL.top * s),
    right: Math.round(STATUS_BADGE_SHELL.right * s),
    bottom: Math.round(STATUS_BADGE_SHELL.bottom * s),
    left: Math.round(STATUS_BADGE_SHELL.left * s),
  };
  const petLeft = Math.round(followRect.left);
  const petRight = Math.round(followRect.right);
  // Done badges reserve the expanded width when choosing a side so collapsing
  // does not jump the marker across the pet.
  const sideWidth = kind === "done" ? STATUS_BADGE_DONE_MAX_WIDTH : content.width;
  const side = resolveStatusBadgeSide({
    petLeft,
    petRight,
    workArea,
    badgeWidth: Math.round(sideWidth * s),
    gap,
    margin,
  });
  const minX = Math.round(workArea.x + margin);
  const maxX = Math.round(workArea.x + workArea.width - margin - contentW);
  const preferredX = side === "right" ? petRight + gap : petLeft - gap - contentW;
  const x = clamp(preferredX, minX, maxX);
  const minY = Math.round(workArea.y + margin);
  const maxY = Math.round(workArea.y + workArea.height - margin - contentH);
  const preferredY = Math.round(followRect.top) - contentH;
  const y = clamp(preferredY, minY, maxY);
  const contentBounds = { x, y, width: contentW, height: contentH };
  return {
    side,
    contentBounds,
    bounds: {
      x: contentBounds.x - shell.left,
      y: contentBounds.y - shell.top,
      width: contentW + shell.left + shell.right,
      height: contentH + shell.top + shell.bottom,
    },
  };
}

module.exports = {
  computeStatusBadgeContentSize,
  resolveStatusBadgeSide,
  computeStatusBadgeBounds,
  constants: {
    STATUS_BADGE_WIDTH,
    STATUS_BADGE_HEIGHT,
    STATUS_BADGE_DONE_WIDTH,
    STATUS_BADGE_DONE_HEIGHT,
    STATUS_BADGE_DONE_MAX_WIDTH,
    STATUS_BADGE_SHELL,
    STATUS_BADGE_PET_GAP,
    STATUS_BADGE_EDGE_MARGIN,
  },
};
