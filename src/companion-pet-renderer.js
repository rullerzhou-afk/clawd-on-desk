"use strict";

let sequence = 0;
let pointerId = null;

window.companionPet.onVisual(visual => {
  const generation = ++sequence;
  const source = visual.url + "?_t=" + generation;
  const el = document.createElement(visual.object ? "object" : "img");
  el.style.width = (visual.width * 100) + "%";
  el.style.height = (visual.height * 100) + "%";
  el.style.left = (visual.left * 100) + "%";
  el.style.top = (visual.top * 100) + "%";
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

document.body.addEventListener("pointerdown", event => {
  if (event.button !== 0 || pointerId !== null) return;
  pointerId = event.pointerId;
  document.body.setPointerCapture(pointerId);
  window.companionPet.drag("start", event.screenX, event.screenY);
});

document.body.addEventListener("pointermove", event => {
  if (event.pointerId === pointerId) window.companionPet.drag("move", event.screenX, event.screenY);
});

function endDrag(event) {
  if (event.pointerId !== pointerId) return;
  pointerId = null;
  window.companionPet.drag("end", event.screenX, event.screenY);
}
document.body.addEventListener("pointerup", endDrag);
document.body.addEventListener("pointercancel", endDrag);
