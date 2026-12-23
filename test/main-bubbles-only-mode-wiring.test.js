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

it("entering the mode keeps bubbles that are already open", () => {
  const block = between("function enterBubblesOnlyMode()", "function bringPetToPrimaryDisplay()");
  assert.match(block, /setPetHidden\(true\)[\s\S]*hideFloatingSurfacesForPet\(\{ keepPending: true \}\)/);
  assert.ok(source.includes("hidePermissionSurfacesForPet: (options) => _perm.hidePermissionSurfacesForPet(options)"));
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
