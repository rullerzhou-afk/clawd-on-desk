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

// The main process resolves wardrobe ids against the pet's own theme, so the page only ever
// receives a filter string and an asset file name it can validate.
const SAFE_FILTER = /^(?:(?:hue-rotate|saturate|brightness|contrast|sepia|grayscale|invert|opacity)\(\s*-?\d+(?:\.\d+)?(?:deg|%)?\s*\)\s*)+$/;
const SAFE_ASSET_FILE = /^[a-z][a-z0-9-]{0,63}\.svg$/;

const media = document.getElementById("companion-media");
const accessoryElements = {
  head: document.getElementById("companion-accessory-head"),
  mouth: document.getElementById("companion-accessory-mouth"),
};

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

function applyTint(el, tint, hasOutfit) {
  if (!el) return;
  // An outfit repaints the body itself, so a tint on top of it would double-colour the pet.
  const filter = !hasOutfit && tint && typeof tint.filter === "string" && SAFE_FILTER.test(tint.filter)
    ? tint.filter
    : "";
  el.style.filter = filter;
}

function applyOutfit(el, visual) {
  const outfit = visual.outfit;
  if (!el || !outfit || !outfit.standing || el.tagName !== "OBJECT" || typeof visual.file !== "string") return;
  const paint = () => {
    try {
      const doc = el.contentDocument;
      if (doc && globalThis.petOutfit) globalThis.petOutfit.apply(doc, visual.file, outfit, visual.eyeId || null);
    } catch { /* a cross-document failure must never break the visual */ }
  };
  if (el.contentDocument && el.contentDocument.documentElement) paint();
  else el.addEventListener("load", paint, { once: true });
}

function hideAccessory(el) {
  if (!el) return;
  el.style.visibility = "hidden";
  el.style.display = "none";
}

function applyLayout(el, layout) {
  const m = layout.matrix;
  el.style.width = `${layout.width}px`;
  el.style.height = `${layout.height}px`;
  el.style.transform = `matrix(${m[0]}, ${m[1]}, ${m[2]}, ${m[3]}, ${m[4]}, ${m[5]})`;
  el.style.visibility = "visible";
  el.style.display = "block";
}

function mediaBox(el) {
  if (!el) return null;
  const box = {
    x: el.offsetLeft,
    y: el.offsetTop,
    width: el.clientWidth || el.offsetWidth,
    height: el.clientHeight || el.offsetHeight,
  };
  if (![box.x, box.y, box.width, box.height].every(Number.isFinite) || box.width <= 0 || box.height <= 0) return null;
  return box;
}

function stopFollow(el) {
  if (el && el.followFrame) {
    cancelAnimationFrame(el.followFrame);
    el.followFrame = 0;
  }
}

// An accessory that follows an animated body part is re-projected every frame from the target's
// own transform, so it stays glued to a head that breathes or bobs.
function startFollow(el, slot, mediaEl) {
  const follow = slot.follow;
  const payload = slot.payload;
  if (!follow || !follow.id || !follow.frame || !mediaEl || mediaEl.tagName !== "OBJECT") return;
  const accessory = { aspect: payload.aspect, widthScale: payload.widthScale, offsetY: payload.offsetY };
  const tick = () => {
    el.followFrame = 0;
    if (!el.isConnected || !mediaEl.isConnected) return;
    let layout = null;
    try {
      const doc = mediaEl.contentDocument;
      const target = doc && doc.getElementById(follow.id);
      const ctm = target && typeof target.getCTM === "function" ? target.getCTM() : null;
      const box = mediaBox(mediaEl);
      if (ctm && box && window.petAccessoryLayout) {
        layout = window.petAccessoryLayout.computeDynamicAccessoryLayout({
          mediaOffset: { x: box.x, y: box.y },
          matrix: { a: ctm.a, b: ctm.b, c: ctm.c, d: ctm.d, e: ctm.e, f: ctm.f },
          frame: follow.frame,
          accessory,
          normalizeReflection: follow.normalizeReflection || undefined,
          stageSize: pageSize(),
        });
      }
    } catch { layout = null; }
    if (layout && layout.matrix
      && [layout.matrix.a, layout.matrix.b, layout.matrix.c, layout.matrix.d, layout.matrix.e, layout.matrix.f,
        layout.width, layout.height].every(Number.isFinite)) {
      applyLayout(el, { matrix: [layout.matrix.a, layout.matrix.b, layout.matrix.c, layout.matrix.d, layout.matrix.e, layout.matrix.f], width: layout.width, height: layout.height });
    }
    el.followFrame = requestAnimationFrame(tick);
  };
  el.followFrame = requestAnimationFrame(tick);
}

function applyAccessory(el, slot, mediaEl) {
  if (!el) return;
  stopFollow(el);
  const payload = slot && slot.payload;
  const layout = slot && slot.layout;
  const matrix = layout && layout.matrix;
  if (!payload || payload.id === "none" || !payload.assetFile || !SAFE_ASSET_FILE.test(payload.assetFile)) {
    hideAccessory(el);
    return;
  }
  if (el.dataset.assetFile !== payload.assetFile) {
    el.dataset.assetFile = payload.assetFile;
    el.src = `../assets/accessories/${payload.assetFile}`;
  }
  if (!matrix || !Array.isArray(matrix) || matrix.length !== 6 || !matrix.every(Number.isFinite)
    || !Number.isFinite(layout.width) || !Number.isFinite(layout.height)) {
    hideAccessory(el);
    return;
  }
  applyLayout(el, layout);
  if (slot.follow) startFollow(el, slot, mediaEl);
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
  media.replaceChildren(el);
  applyTint(el, visual.tint, !!(visual.outfit && visual.outfit.standing));
  applyOutfit(el, visual);
  const accessories = visual.accessories || {};
  applyAccessory(accessoryElements.head, accessories.head, el);
  applyAccessory(accessoryElements.mouth, accessories.mouth, el);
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
