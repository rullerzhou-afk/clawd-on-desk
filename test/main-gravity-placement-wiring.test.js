"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { it } = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");

it("gravity: the menu can drop the pet after sending it to another display", () => {
  const start = source.indexOf("const _menuCtx = {");
  assert.ok(start >= 0, "missing menu context");
  const menuCtx = source.slice(start, source.indexOf("\n};", start));
  assert.ok(menuCtx.includes("startGravityFall: () => _gravity.startFall(),"));
});

it("gravity: the menu can cancel a fall before resizing the pet", () => {
  const start = source.indexOf("const _menuCtx = {");
  assert.ok(start >= 0, "missing menu context");
  const menuCtx = source.slice(start, source.indexOf("\n};", start));
  assert.ok(menuCtx.includes("cancelGravityFall: () => _gravity.cancel(),"));
});

it("gravity: bringing the pet to the primary display drops it after centering it", () => {
  const start = source.indexOf("function bringPetToPrimaryDisplay() {");
  assert.ok(start >= 0, "missing bringPetToPrimaryDisplay");
  const body = source.slice(start, source.indexOf("\n}", start));
  assert.match(body, /petWindowRuntime\.bringPetToPrimaryDisplay\(\);[\s\S]*_gravity\.startFall\(\);/);
});

it("gravity: display-removed suspends before reflow, then drops a placed pet or resumes", () => {
  const start = source.indexOf('screen.on("display-removed", (_event, display) => {');
  assert.ok(start >= 0, "missing display-removed listener");
  const body = source.slice(start, source.indexOf("\n  });", start));
  assert.match(body, /_gravity\.suspend\(\);\s*const placed = petWindowRuntime\.handleDisplayRemoved\(display\);\s*settingsWindowRuntime\.notifySizeContextChanged\(\);\s*if \(placed\) _gravity\.startFall\(\);\s*else _gravity\.resumeSuspended\(\);/);
});

it("gravity: display-added drops a placed pet and otherwise resumes the fall", () => {
  const start = source.indexOf('screen.on("display-added", (_event, display) => {');
  assert.ok(start >= 0, "missing display-added listener");
  const body = source.slice(start, source.indexOf("\n  });", start))
    .replace(/^\s*\/\/.*$/gm, "");
  assert.match(body, /_gravity\.suspend\(\);\s*const placed = petWindowRuntime\.handleDisplayAdded\(display\);\s*settingsWindowRuntime\.notifySizeContextChanged\(\);\s*if \(placed\) _gravity\.startFall\(\);\s*else _gravity\.resumeSuspended\(\);/);
});

it("gravity: a separate display metrics listener suspends the fall immediately", () => {
  assert.ok(source.includes('screen.on("display-metrics-changed", () => _gravity.suspend());'));
});

it("gravity: debounced display metrics drop a placed pet, otherwise resume after size notification", () => {
  const debounce = source.match(/displayMetricsGeometryTimer = setTimeout\(\(\) => \{([\s\S]*?)\n    \}, 400\);/);
  assert.ok(debounce, "missing debounced display metrics handler");
  assert.doesNotMatch(debounce[1], /_gravity\.suspend\s*\(/);
  assert.match(debounce[1], /const placed = petWindowRuntime\.handleDisplayMetricsChanged\(\);/);
  assert.match(debounce[1], /settingsWindowRuntime\.notifySizeContextChanged\(\);\s*if \(placed\) _gravity\.startFall\(\);\s*else _gravity\.resumeSuspended\(\);/);
});

it("gravity: mini exit drops the pet unless it is being dragged", () => {
  const start = source.indexOf("const _miniCtx = {");
  assert.ok(start >= 0, "missing mini context");
  const miniCtx = source.slice(start, source.indexOf("\n};", start));
  assert.match(
    miniCtx,
    /onMiniExited: \(\) => \{\s*if \(!petWindowRuntime\.isDragLocked\(\)\) _gravity\.startFall\(\);\s*\},/,
  );
});
