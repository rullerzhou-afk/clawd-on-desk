"use strict";

const { ENTER_MARGIN, bodyRectInPage, pointInRect, pointerOnBody } = window.companionPetHit;

// State shared by the handlers below:
// - bodyRatio: the pet body as a rectangle in window ratios, or null when the whole window
//   counts as the body. It is turned into CSS pixels on every test, using the viewport size
//   at that moment, so a resize can never leave a stale pixel rectangle behind.
// - onBody: whether the pointer currently counts as being on the body.
// - reportedOnBody: the last value sent to the main process; only changes are sent.
// - pointerId: the pointer captured by a drag, or null when not dragging.
// - lastScreen: the screen position from the latest pointer event of the current drag,
//   i.e. taken before the window caught up with that move. It is only used to end a drag
//   whose release event was lost; the main process then re-judges the pointer itself.
// - sequence: a counter that makes every visual load as a fresh image.
let sequence = 0;
let pointerId = null;
let bodyRatio = null;
let onBody = false;
let reportedOnBody = false;
let lastScreen = { x: 0, y: 0 };

function pageSize() {
  return { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight };
}

function bodyInPage() {
  const size = pageSize();
  return bodyRatio ? bodyRectInPage(bodyRatio, size.width, size.height) : null;
}

function reportOnBody() {
  if (onBody === reportedOnBody) return;
  reportedOnBody = onBody;
  window.companionPet.setHit(onBody);
}

function updateOnBody(x, y) {
  onBody = pointerOnBody(bodyInPage(), x, y, onBody);
  reportOnBody();
}

// The pointer arrives as window ratios, or null when the cursor is outside the window.
function judgeByPointer(pointer) {
  if (!bodyRatio) onBody = true;
  else {
    const size = pageSize();
    const rect = bodyRectInPage(bodyRatio, size.width, size.height);
    onBody = !!pointer && pointerOnBody(rect, pointer.x * size.width, pointer.y * size.height, onBody);
  }
  reportOnBody();
}

window.companionPet.onVisual(visual => {
  bodyRatio = visual.body || null;
  // While dragging the window follows the pointer, so the position that came with the
  // visual says nothing about where the pointer is now.
  if (pointerId === null) judgeByPointer(visual.pointer);

  const generation = ++sequence;
  const source = visual.url + "?_t=" + generation;
  const el = document.createElement(visual.object ? "object" : "img");
  // Same rules as the main pet's applyNormalizedLayoutStyle: the artwork is anchored to the
  // bottom edge, and an <img> keeps its own aspect ratio instead of being stretched into the
  // computed box. Pinning top plus a fixed height pushes themes whose rect starts below the
  // window origin (imported Codex pets) out of view.
  el.style.width = (visual.width * 100) + "%";
  el.style.left = (visual.left * 100) + "%";
  el.style.top = "auto";
  el.style.bottom = ((1 - visual.top - visual.height) * 100) + "%";
  if (el.tagName === "IMG") el.style.height = "auto";
  else el.style.height = (visual.height * 100) + "%";
  if (visual.object) {
    el.type = "image/svg+xml";
    el.data = source;
  } else {
    el.alt = "";
    el.draggable = false;
    if (visual.paused) el.addEventListener("load", () => {
      if (generation !== sequence || !el.isConnected || !el.naturalWidth || !el.naturalHeight) return;
      // A still frame releases the animated image decoder for SVG, APNG, WebP and GIF.
      const canvas = document.createElement("canvas");
      const ratio = el.naturalHeight / el.naturalWidth;
      canvas.width = Math.max(1, Math.min(2048, Math.round(el.clientWidth * window.devicePixelRatio)));
      canvas.height = Math.max(1, Math.min(2048, Math.round(canvas.width * ratio)));
      canvas.getContext("2d").drawImage(el, 0, 0, canvas.width, canvas.height);
      canvas.style.cssText = el.style.cssText;
      el.replaceWith(canvas);
    }, { once: true });
    el.src = source;
  }
  document.body.replaceChildren(el);
});

// Sent after the window was moved or resized by the main process (drag release, display
// change, menu closed, dropping edge pinning, a size change, or a release whose press never
// arrived): the pointer has not moved, but its position relative to the window has.
window.companionPet.onPointer(pointer => {
  if (pointerId === null) judgeByPointer(pointer);
});

document.body.addEventListener("pointerdown", event => {
  if (event.button !== 0 || pointerId !== null) return;
  // A press can land before the window has handed the mouse back; only the body starts a drag.
  if (!pointInRect(bodyInPage(), event.clientX, event.clientY, ENTER_MARGIN)) return;
  lastScreen = { x: event.screenX, y: event.screenY };
  pointerId = event.pointerId;
  document.body.setPointerCapture(pointerId);
  window.companionPet.drag("start", event.screenX, event.screenY);
});

document.body.addEventListener("pointermove", event => {
  if (event.pointerId !== pointerId) return;
  lastScreen = { x: event.screenX, y: event.screenY };
  window.companionPet.drag("move", event.screenX, event.screenY);
});

// Cancel and lost-capture events do not promise real pointer coordinates, so callers
// pass the last screen position seen in a pointer event. Whether the pointer is on the
// body is left to the pointer message the main process sends once the drag has ended.
function finishDrag(screenX, screenY) {
  pointerId = null;
  window.companionPet.drag("end", screenX, screenY);
}
document.body.addEventListener("pointerup", event => {
  if (event.pointerId !== pointerId) return;
  finishDrag(event.screenX, event.screenY);
});
document.body.addEventListener("pointercancel", event => {
  if (event.pointerId !== pointerId) return;
  finishDrag(lastScreen.x, lastScreen.y);
});
document.body.addEventListener("lostpointercapture", event => {
  if (event.pointerId !== pointerId) return;
  finishDrag(lastScreen.x, lastScreen.y);
});

// While the window ignores mouse events Chromium still forwards mousemove, so this is
// the one event that arrives both over the body and over the transparent area.
document.addEventListener("mousemove", event => {
  if (pointerId !== null) {
    // A menu can swallow pointerup; a move with no button held means the drag is over.
    if (event.buttons !== 0) return;
    const captured = pointerId;
    finishDrag(lastScreen.x, lastScreen.y);
    try { document.body.releasePointerCapture(captured); } catch {}
    return;
  }
  updateOnBody(event.clientX, event.clientY);
});

// mouseleave does not bubble, so it is listened to on the root element.
document.documentElement.addEventListener("mouseleave", () => {
  if (pointerId !== null || !bodyRatio) return;
  onBody = false;
  reportOnBody();
});

document.addEventListener("contextmenu", event => {
  if (pointInRect(bodyInPage(), event.clientX, event.clientY, ENTER_MARGIN)) return;
  // Chromium only asks the main process for a menu when the page leaves contextmenu unhandled.
  event.preventDefault();
});
