"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const hit = require("../src/companion-pet-hit");

test("companion body hit test treats a missing body rectangle as the whole window", () => {
  for (const [x, y] of [[0, 0], [5, -500], [1e9, 1e9]]) {
    assert.equal(hit.pointInRect(null, x, y, 0), true);
    assert.equal(hit.pointerOnBody(null, x, y, false), true);
    assert.equal(hit.pointerOnBody(null, x, y, true), true);
  }
});

test("companion body hit test enters 10px early and leaves 14px late", () => {
  const rect = { left: 100, top: 100, right: 200, bottom: 200 };
  assert.equal(hit.pointInRect(rect, 150, 150, hit.ENTER_MARGIN), true);
  assert.equal(hit.pointInRect(rect, 100, 100, hit.ENTER_MARGIN), true);
  assert.equal(hit.pointInRect(rect, 90, 150, hit.ENTER_MARGIN), true, "enter margin");
  assert.equal(hit.pointInRect(rect, 89, 150, hit.ENTER_MARGIN), false);
  assert.equal(hit.pointInRect(rect, 150, 211, hit.ENTER_MARGIN), false);
  assert.equal(hit.pointInRect(rect, 91, 91, hit.ENTER_MARGIN), true, "corners use the margin too");
  assert.equal(hit.pointerOnBody(rect, 88, 150, false), false, "12px out is still outside when outside");
  assert.equal(hit.pointerOnBody(rect, 88, 150, true), true, "12px out is still inside when inside");
  assert.equal(hit.pointerOnBody(rect, 85, 150, true), false, "15px out leaves");
  assert.equal(hit.pointerOnBody(rect, 150, 214, true), true);
  assert.equal(hit.pointerOnBody(rect, 150, 215, true), false);
});

test("companion body hit test scales window ratios into CSS pixels", () => {
  const rect = hit.bodyRectInPage({ left: 0.25, top: 0.5, right: 0.5, bottom: 0.75 }, 400, 200);
  assert.deepEqual(rect, { left: 100, top: 100, right: 200, bottom: 150 });
  assert.equal(hit.pointerOnBody(rect, 105, 105, false), true);
  assert.equal(hit.pointerOnBody(rect, 260, 105, false), false);
});

test("companion body hit test loads as a plain page script", () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../src/companion-pet-hit.js"), "utf8"), context);
  assert.equal(typeof context.companionPetHit.pointerOnBody, "function");
  assert.equal(context.companionPetHit.pointerOnBody(null, 0, 0, false), true);
  assert.equal(context.companionPetHit.pointerOnBody({ left: 0, top: 0, right: 10, bottom: 10 }, 30, 5, false), false);
});
