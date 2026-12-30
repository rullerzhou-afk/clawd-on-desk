"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// The body rectangle in window ratios; the fake page is 280x280 CSS pixels.
const BODY = { left: 0.5, top: 0.5, right: 0.75, bottom: 0.75 };
const INSIDE = { clientX: 175, clientY: 175 };
const OUTSIDE = { clientX: 10, clientY: 10 };

function fakeTarget(extra = {}) {
  const listeners = new Map();
  return {
    ...extra,
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
    },
    fire(type, props = {}) {
      const event = {
        type, pointerId: 1, button: 0, buttons: 1, clientX: 0, clientY: 0, screenX: 0, screenY: 0,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        ...props,
      };
      for (const listener of listeners.get(type) || []) listener(event);
      return event;
    },
  };
}

function page() {
  const context = vm.createContext({});
  vm.runInContext("window = globalThis;", context);
  const captures = { set: [], released: [] };
  const body = fakeTarget({
    replaceChildren() {},
    setPointerCapture: id => captures.set.push(id),
    releasePointerCapture: id => captures.released.push(id),
  });
  const documentElement = fakeTarget({ clientWidth: 280, clientHeight: 280 });
  const nodes = new Map();
  const document = fakeTarget({
    body,
    documentElement,
    createElement: tag => {
      const el = { tagName: String(tag).toUpperCase(), style: {}, isConnected: true, addEventListener() {} };
      nodes.set("created-" + nodes.size, el);
      return el;
    },
    // The page resolves its media and wardrobe layers by id when it loads.
    getElementById: id => nodes.get(id) || null,
  });
  for (const id of ["companion-media", "companion-accessory-head", "companion-accessory-mouth"]) {
    nodes.set(id, {
      tagName: id.includes("accessory") ? "IMG" : "DIV",
      style: {}, dataset: {}, isConnected: true,
      addEventListener() {}, replaceChildren() {},
    });
  }
  const pet = {
    hits: [], drags: [], eyes: [], clicks: [],
    onVisual(callback) { this.callback = callback; },
    onPointer(callback) { this.pointerCallback = callback; },
    onEye(callback) { this.eyeCallback = callback; },
    setHit(value) { this.hits.push(value); },
    drag(...args) { this.drags.push(args); },
    click(payload) { this.clicks.push(payload); },
  };
  Object.assign(context, { document, companionPet: pet });
  const src = path.join(__dirname, "../src");
  for (const file of ["companion-pet-hit.js", "companion-pet-renderer.js"]) {
    vm.runInContext(fs.readFileSync(path.join(src, file), "utf8"), context, { filename: file });
  }
  const show = (visual = {}) => pet.callback({ url: "file:///pet.svg", width: 0.5, height: 0.5, left: 0.25, top: 0.25, ...visual });
  return { body, document, documentElement, pet, show, pointer: value => pet.pointerCallback(value), captures };
}

const moves = p => (clientX, clientY, buttons = 0) => p.document.fire("mousemove", { clientX, clientY, buttons });
const press = (p, at) => p.body.fire("pointerdown", at);

test("companion page reports the pointer on the body from the visual it receives, and stays quiet while the pointer is unknown", () => {
  const p = page();
  p.show({ body: BODY, pointer: null });
  assert.deepEqual(p.pet.hits, [], "null pointer means outside, which is already the default");
  p.show({ body: BODY, pointer: { x: 0.1, y: 0.1 } });
  assert.deepEqual(p.pet.hits, []);
  p.show({ body: BODY, pointer: { x: 0.6, y: 0.6 } });
  assert.deepEqual(p.pet.hits, [true]);
  p.show({ body: BODY, pointer: { x: 0.6, y: 0.6 } });
  assert.deepEqual(p.pet.hits, [true], "the same state is not reported twice");
});

test("companion page switches on mousemove 10px before the body and off 14px after it, only when the state changes", () => {
  const p = page();
  p.show({ body: BODY, pointer: null });
  const move = moves(p);
  move(129, 175);
  assert.deepEqual(p.pet.hits, [], "11px out does not enter");
  move(130, 175);
  assert.deepEqual(p.pet.hits, [true], "10px out enters");
  move(126, 175);
  assert.deepEqual(p.pet.hits, [true], "14px out still counts as inside");
  move(125, 175);
  assert.deepEqual(p.pet.hits, [true, false], "15px out leaves");
  move(129, 175);
  assert.deepEqual(p.pet.hits, [true, false], "11px out does not re-enter");
  move(215, 175);
  assert.deepEqual(p.pet.hits, [true, false, true], "5px out re-enters");
  p.documentElement.fire("mouseleave");
  assert.deepEqual(p.pet.hits, [true, false, true, false], "leaving the window counts as leaving the body");
});

test("companion page starts a drag only on the body", () => {
  const p = page();
  p.show({ body: BODY, pointer: null });
  press(p, { ...OUTSIDE, screenX: 900, screenY: 900 });
  assert.deepEqual(p.pet.drags, []);
  assert.deepEqual(p.captures.set, []);
  press(p, { ...INSIDE, screenX: 900, screenY: 900 });
  assert.deepEqual(p.pet.drags, [["start", 900, 900]]);
  assert.deepEqual(p.captures.set, [1]);
});

test("companion page keeps the mouse during a drag, ends a lost release by the last pointermove and waits for the main process to re-judge", () => {
  const p = page();
  p.show({ body: BODY, pointer: { x: 0.6, y: 0.6 } });
  press(p, { ...INSIDE, screenX: 900, screenY: 900 });
  p.body.fire("pointermove", { ...OUTSIDE, screenX: 940, screenY: 930 });
  const move = moves(p);
  move(OUTSIDE.clientX, OUTSIDE.clientY, 1);
  assert.deepEqual(p.pet.hits, [true], "a held move outside the body does not report leaving");
  assert.equal(p.pet.drags.length, 2);
  move(OUTSIDE.clientX, OUTSIDE.clientY);
  assert.deepEqual(p.pet.drags.at(-1), ["end", 940, 930], "the release uses the last pointer screen position");
  assert.deepEqual(p.captures.released, [1]);
  assert.deepEqual(p.pet.hits, [true], "the page does not guess from coordinates recorded mid-drag");
  p.pointer({ x: 0.1, y: 0.1 });
  assert.deepEqual(p.pet.hits, [true, false], "the main process reports where the pointer is once the window settled");
});

test("companion page re-judges from the pointer message the main process sends after moving the window", () => {
  const p = page();
  p.show({ body: BODY, pointer: { x: 0.6, y: 0.6 } });
  assert.deepEqual(p.pet.hits, [true]);
  p.pointer({ x: 0.1, y: 0.1 });
  assert.deepEqual(p.pet.hits, [true, false]);
  p.pointer(null);
  assert.deepEqual(p.pet.hits, [true, false], "null means outside, which is already reported");
  p.pointer({ x: 0.6, y: 0.6 });
  assert.deepEqual(p.pet.hits, [true, false, true]);
  p.pointer(null);
  assert.deepEqual(p.pet.hits, [true, false, true, false], "a pointer that left the window is outside the body");
  p.show({ body: null, pointer: null });
  assert.deepEqual(p.pet.hits, [true, false, true, false, true], "without a body rectangle the page reports the body again");
  p.pointer(null);
  assert.deepEqual(p.pet.hits, [true, false, true, false, true], "and no pointer position counts as outside");
});

test("companion page scales the body rectangle with the viewport it has when judging, not when the visual arrived", () => {
  const p = page();
  p.show({ body: BODY, pointer: null });
  assert.deepEqual(p.pet.hits, []);
  // The body is 0.5..0.75 of the window: 140..210 at 280, 180..270 once the viewport grows.
  const move = moves(p);
  move(INSIDE.clientX, INSIDE.clientY);
  move(OUTSIDE.clientX, OUTSIDE.clientY);
  assert.deepEqual(p.pet.hits, [true, false]);
  p.documentElement.clientWidth = 360;
  p.documentElement.clientHeight = 360;
  move(240, 240);
  assert.deepEqual(p.pet.hits, [true, false, true], "240px is on the body at 360 but 30px outside at 280");

  const q = page();
  q.show({ body: BODY, pointer: { x: 0.9, y: 0.9 } });
  q.documentElement.clientWidth = 360;
  q.documentElement.clientHeight = 360;
  q.pointer({ x: 240 / 360, y: 240 / 360 });
  assert.deepEqual(q.pet.hits, [true], "the pointer message is judged with the viewport of that moment too");
});

test("companion page does not re-judge from a visual or a pointer message that arrives during a drag", () => {
  const p = page();
  p.show({ body: BODY, pointer: { x: 0.6, y: 0.6 } });
  press(p, { ...INSIDE, screenX: 900, screenY: 900 });
  p.show({ body: BODY, pointer: null });
  assert.deepEqual(p.pet.hits, [true], "the pointer position that comes with a visual lags behind the drag");
  p.pointer(null);
  assert.deepEqual(p.pet.hits, [true]);
  p.body.fire("pointerup", { ...INSIDE, screenX: 950, screenY: 940 });
  p.pointer({ x: 0.1, y: 0.1 });
  assert.deepEqual(p.pet.hits, [true, false], "once the drag is over the message is applied");
});

test("companion page ends a drag on lostpointercapture alone, and ignores the capture loss that follows pointerup", () => {
  const lost = page();
  lost.show({ body: BODY, pointer: { x: 0.6, y: 0.6 } });
  press(lost, { ...INSIDE, screenX: 900, screenY: 900 });
  lost.body.fire("pointermove", { ...INSIDE, screenX: 940, screenY: 930 });
  lost.body.fire("lostpointercapture", { screenX: 0, screenY: 0 });
  assert.deepEqual(lost.pet.drags.at(-1), ["end", 940, 930]);

  const released = page();
  released.show({ body: BODY, pointer: { x: 0.6, y: 0.6 } });
  press(released, { ...INSIDE, screenX: 900, screenY: 900 });
  released.body.fire("pointerup", { ...INSIDE, screenX: 950, screenY: 940 });
  assert.deepEqual(released.pet.drags.at(-1), ["end", 950, 940], "pointerup uses its own coordinates");
  released.body.fire("lostpointercapture", { screenX: 0, screenY: 0 });
  assert.equal(released.pet.drags.filter(d => d[0] === "end").length, 1, "no second end");
  released.body.fire("pointercancel", { screenX: 0, screenY: 0 });
  assert.equal(released.pet.drags.filter(d => d[0] === "end").length, 1, "no end after the drag is over");

  const cancelled = page();
  cancelled.show({ body: BODY, pointer: { x: 0.6, y: 0.6 } });
  press(cancelled, { ...INSIDE, screenX: 900, screenY: 900 });
  cancelled.body.fire("pointermove", { ...INSIDE, screenX: 910, screenY: 920 });
  cancelled.body.fire("pointercancel", { screenX: 0, screenY: 0 });
  assert.deepEqual(cancelled.pet.drags.at(-1), ["end", 910, 920], "pointercancel uses the last known position");
});

test("companion page blocks the context menu on the transparent area and allows it on the body", () => {
  const p = page();
  p.show({ body: BODY, pointer: null });
  assert.equal(p.document.fire("contextmenu", OUTSIDE).defaultPrevented, true);
  assert.equal(p.document.fire("contextmenu", INSIDE).defaultPrevented, false);
});

test("companion page treats the whole window as the body when the visual has no body rectangle", () => {
  const p = page();
  p.show({ pointer: null });
  assert.deepEqual(p.pet.hits, [true], "the window is handed the mouse");
  assert.equal(p.document.fire("contextmenu", OUTSIDE).defaultPrevented, false);
  press(p, { ...OUTSIDE, screenX: 900, screenY: 900 });
  assert.deepEqual(p.pet.drags, [["start", 900, 900]]);
  moves(p)(OUTSIDE.clientX, OUTSIDE.clientY);
  assert.deepEqual(p.pet.hits, [true], "nothing ever counts as leaving");
  p.documentElement.fire("mouseleave");
  assert.deepEqual(p.pet.hits, [true]);
});
