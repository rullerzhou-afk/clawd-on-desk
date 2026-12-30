"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Runs the companion page with an element factory that keeps the created media element, so the
// box the page gives the artwork can be asserted.
function page() {
  const context = vm.createContext({});
  vm.runInContext("window = globalThis;", context);
  const created = [];
  const listeners = new Map();
  const target = extra => ({
    ...extra,
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
    },
    fire(type, props = {}) {
      const event = { type, pointerId: 1, button: 0, buttons: 0, clientX: 0, clientY: 0, screenX: 0, screenY: 0, ...props };
      for (const listener of listeners.get(type) || []) listener(event);
      return event;
    },
  });
  const body = target({ replaceChildren() {}, setPointerCapture() {}, releasePointerCapture() {} });
  const documentElement = target({ clientWidth: 280, clientHeight: 280 });
  const nodes = new Map();
  const document = target({
    body,
    documentElement,
    createElement(tag) {
      const el = { tagName: tag.toUpperCase(), style: {}, isConnected: true, addEventListener() {} };
      created.push(el);
      return el;
    },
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
    onVisual(callback) { this.callback = callback; },
    onPointer() {},
    onEye() {},
    setHit() {},
    drag() {},
    click() {},
  };
  Object.assign(context, { document, companionPet: pet });
  const src = path.join(__dirname, "../src");
  for (const file of ["companion-pet-hit.js", "companion-pet-renderer.js"]) {
    vm.runInContext(fs.readFileSync(path.join(src, file), "utf8"), context, { filename: file });
  }
  return { pet, created, show: visual => pet.callback({ url: "file:///pet.svg", ...visual }) };
}

// Percentages come out of floating point arithmetic, so compare the value, not the string.
function percent(value) {
  assert.match(value, /^-?[\d.e-]+%$/, `expected a percentage, got ${value}`);
  return Number.parseFloat(value);
}

test("companion page anchors the artwork to the bottom edge instead of pinning its top", () => {
  const p = page();
  p.show({ object: true, width: 1.305, height: 1.305, left: -0.1525, top: -0.268 });
  const el = p.created.at(-1);
  assert.equal(el.style.top, "auto", "a pinned top would push a rect that starts above the window out of view");
  // top -0.268 with height 1.305 ends the bottom edge at 1 - (-0.268) - 1.305 = -0.037.
  assert.ok(Math.abs(percent(el.style.bottom) - -3.7) < 0.001, `bottom was ${el.style.bottom}`);
  assert.ok(Math.abs(percent(el.style.left) - -15.25) < 0.001, `left was ${el.style.left}`);
  assert.ok(Math.abs(percent(el.style.width) - 130.5) < 0.001, `width was ${el.style.width}`);
});

test("companion page keeps an <img> at its own aspect ratio and gives an <object> the computed height", () => {
  const img = page();
  img.show({ object: false, width: 0.5354, height: 0.58, left: 0.2323, top: 0.37 });
  assert.equal(img.created.at(-1).style.height, "auto", "stretching an <img> distorts spritesheet artwork");

  const object = page();
  object.show({ object: true, width: 0.5354, height: 0.58, left: 0.2323, top: 0.37 });
  const el = object.created.at(-1);
  assert.ok(Math.abs(percent(el.style.height) - 58) < 0.001, `height was ${el.style.height}`);
  // top 0.37 with height 0.58 ends the bottom edge at 1 - 0.37 - 0.58 = 0.05.
  assert.ok(Math.abs(percent(el.style.bottom) - 5) < 0.001, `bottom was ${el.style.bottom}`);
});

test("companion page places a rect that starts inside the window without pushing it below the fold", () => {
  const p = page();
  p.show({ object: true, width: 0.5, height: 0.5, left: 0.25, top: 0.25 });
  const el = p.created.at(-1);
  assert.equal(el.style.top, "auto");
  assert.ok(Math.abs(percent(el.style.bottom) - 25) < 0.001, "a rect from 25% to 75% ends a quarter above the bottom edge");
});
