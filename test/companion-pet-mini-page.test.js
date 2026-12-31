"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Runs the companion page with the three docking stages the main pet also has, so the seam clip,
// the left-edge mirror and the per-state asset flip can be asserted.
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
  const stage = id => nodes.set(id, {
    tagName: "DIV",
    style: {},
    dataset: {},
    isConnected: true,
    classList: {
      names: new Set(),
      toggle(name, on) { if (on) this.names.add(name); else this.names.delete(name); },
      contains(name) { return this.names.has(name); },
    },
    addEventListener() {},
    replaceChildren() {},
  });
  for (const id of ["companion-clip", "companion-facing", "companion-asset-direction", "companion-media"]) stage(id);
  for (const id of ["companion-accessory-head", "companion-accessory-mouth"]) {
    nodes.set(id, { tagName: "IMG", style: {}, dataset: {}, isConnected: true, addEventListener() {}, replaceChildren() {} });
  }
  const pet = {
    onVisual(callback) { this.visualCallback = callback; },
    onPointer() {},
    onEye() {},
    onMiniClip(callback) { this.clipCallback = callback; },
    onMiniMode(callback) { this.modeCallback = callback; },
    setHit() {},
    drag() {},
    click() {},
  };
  Object.assign(context, { document, companionPet: pet });
  const src = path.join(__dirname, "../src");
  for (const file of ["companion-pet-hit.js", "pet-accessory-mirror.js", "companion-pet-renderer.js"]) {
    vm.runInContext(fs.readFileSync(path.join(src, file), "utf8"), context, { filename: file });
  }
  return {
    nodes, created, pet,
    show: (visual = {}) => pet.visualCallback({ url: "file:///pet.svg", width: 0.5, height: 0.5, left: 0.25, top: 0.25, ...visual }),
    clip: value => pet.clipCallback(value),
    mode: (enabled, edge) => pet.modeCallback(enabled, edge),
  };
}

const OBJECT_SCALE = {
  object: { width: 1.9, height: 1.3, left: -0.45, bottom: -0.05, offsetPxX: 0, offsetPxY: 0 },
  img: { width: 1.9, left: -0.45, bottom: 0.05, offsetPxX: 0, offsetPxY: 0 },
};

test("the seam clip is written as a percentage on the unmirrored stage, for both edges", () => {
  const p = page();
  p.clip({ fraction: 0.25, edge: "right" });
  assert.equal(p.nodes.get("companion-clip").style.clipPath, "inset(0 75.0000% 0 0)");
  p.clip({ fraction: 0.25, edge: "left" });
  assert.equal(p.nodes.get("companion-clip").style.clipPath, "inset(0 0 0 25.0000%)");
  p.clip(null);
  assert.equal(p.nodes.get("companion-clip").style.clipPath, "");
});

test("a pet docked on the left edge mirrors the facing stage, and leaving the corner clears it", () => {
  const p = page();
  p.mode(true, "left");
  assert.equal(p.nodes.get("companion-clip").classList.contains("mini-left"), true);
  p.mode(true, "right");
  assert.equal(p.nodes.get("companion-clip").classList.contains("mini-left"), false);
  p.mode(false);
  assert.equal(p.nodes.get("companion-clip").classList.contains("mini-left"), false);
});

test("only a theme that opts into flipping its mini assets flips the asset-direction stage", () => {
  const plain = page();
  plain.show({ state: "mini-idle", inMiniMode: true, miniLeftFlip: false, miniFlipAssets: false, file: "mini-idle.svg" });
  assert.equal(plain.nodes.get("companion-asset-direction").style.scale, "none");

  const flipping = page();
  flipping.show({ state: "mini-idle", inMiniMode: true, miniLeftFlip: false, miniFlipAssets: true, file: "mini-idle.svg" });
  assert.equal(flipping.nodes.get("companion-asset-direction").style.scale, "-1 1");

  const notMini = page();
  notMini.show({ state: "idle", inMiniMode: false, miniFlipAssets: true, file: "idle.svg" });
  assert.equal(notMini.nodes.get("companion-asset-direction").style.scale, "none", "a normal state is never flipped");
});

test("mini artwork is placed with the theme's objectScale box instead of the normalized rect", () => {
  const p = page();
  p.show({ object: true, objectScale: OBJECT_SCALE, state: "mini-idle", inMiniMode: true });
  const el = p.created.at(-1);
  assert.equal(el.tagName, "OBJECT");
  assert.equal(el.style.width, "190%");
  assert.equal(el.style.height, "130%");
  assert.equal(el.style.left, "calc(-45% + 0px)");
  assert.equal(el.style.bottom, "calc(-5% + 0px)");
  assert.equal(el.style.top, "auto");

  const image = page();
  image.show({ object: false, objectScale: OBJECT_SCALE, state: "mini-idle", inMiniMode: true });
  const img = image.created.at(-1);
  assert.equal(img.style.height, "auto", "an <img> keeps its own aspect ratio");
  assert.equal(img.style.bottom, "calc(5% + 0px)", "the image channel has its own bottom anchor");
});

test("a normal visual keeps the normalized, bottom-anchored box", () => {
  const p = page();
  p.show({ object: true, width: 0.5, height: 0.5, left: 0.25, top: 0.25 });
  const el = p.created.at(-1);
  assert.deepEqual([el.style.width, el.style.height, el.style.left, el.style.bottom, el.style.top],
    ["50%", "50%", "25%", "25%", "auto"]);
});
