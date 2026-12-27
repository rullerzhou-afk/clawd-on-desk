"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { it } = require("node:test");

const source = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");

function between(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, `missing bounded wiring block: ${startMarker}`);
  return source.slice(start, end);
}

it("startup hides the pet only after both pet windows exist", () => {
  const block = between("hitWin = petWindowRuntime.createHitWindow({", "syncSessionHudVisibility();");
  assert.match(block, /if \(bubblesOnlyModeCached\) enterBubblesOnlyMode\(\);/);
});

it("turning the setting on enters bubbles-only mode after updating the cache", () => {
  const block = between("bubblesOnlyMode: (v) => {", "\n  },");
  assert.match(block, /bubblesOnlyModeCached = v;\s*if \(v\) enterBubblesOnlyMode\(\);/);
});

it("entering the mode keeps open bubbles and restores bubbles from an earlier hide", () => {
  const hide = between("hideFloatingSurfacesForPet: () => floatingWindowRuntime.hideFloatingSurfacesForPet({", "  }),");
  assert.ok(hide.includes("keepPending: bubblesOnlyModeCached"));
  const block = between("function enterBubblesOnlyMode()", "function bringPetToPrimaryDisplay()");
  assert.match(block, /const wasHidden = petWindowRuntime\.isPetHidden\(\);\s*petWindowRuntime\.setPetHidden\(true\);/);
  assert.ok(block.includes("if (wasHidden) floatingWindowRuntime.hideFloatingSurfacesForPet({ keepPending: true });"));
  assert.ok(source.includes("hidePermissionSurfacesForPet: (options) => _perm.hidePermissionSurfacesForPet(options)"));
});

it("update bubbles ignore the hidden pet only outside meetings in bubbles-only mode", () => {
  const block = between("const _updateBubbleCtx = {", "getBubblePolicy:");
  assert.match(block, /get petHidden\(\) \{\s*if \(bubblesOnlyModeCached && !meetingMode\.isActive\(\)\) return false;/);
  assert.ok(block.includes("return petWindowRuntime.isPetEffectivelyHidden();"));
});

it("meeting changes suspend and restore updates when bubbles-only mode already hid the pet", () => {
  const block = between("const meetingMode = createMeetingModeController({", "\n});");
  assert.match(block, /onChange: \(\{ active \}\) => \{\s*if \(bubblesOnlyModeCached\) \{/);
  assert.match(block, /if \(active\) _updateBubble\.suspendForPetHidden\(\);\s*else syncUpdateBubbleVisibility\(\);/);
});

it("an explicit pet show turns the mode off, a meeting ending does not", () => {
  assert.match(
    between("noteManualPetShow: () => {", "\n  },"),
    /if \(bubblesOnlyModeCached\) _settingsController\.applyUpdate\("bubblesOnlyMode", false\);/
  );
  assert.match(
    between("const meetingMode = createMeetingModeController({", "isBusy:"),
    /showPet: \(\) => \{\s*if \(bubblesOnlyModeCached\) return;/
  );
});
