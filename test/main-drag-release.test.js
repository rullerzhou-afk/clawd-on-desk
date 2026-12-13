"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

test("Windows forced release ends the visible drag without an input renderer reply", () => {
  const main = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
  const release = main.slice(main.indexOf("onStrandedDragLockReleased:"), main.indexOf("  screen,", main.indexOf("onStrandedDragLockReleased:")));
  const start = main.slice(main.indexOf("function requestDragReaction("), main.indexOf("function requestClickReaction("));
  const events = [];
  let locked = false;
  const context = {
    isWin: true,
    dragWatchdog: { disarm() {} },
    petWindowRuntime: { isDragLocked: () => locked },
    sendRawToRenderer: channel => events.push(channel),
    sendToHitWin: channel => events.push(channel),
    resolveDragReactionFile: () => "drag.svg",
    displayedVisualProjection: { getSnapshot: () => ({ requested: { source: "reaction", file: "drag.svg" } }) },
  };
  vm.runInNewContext("const config = {" + release + "};" + start
    + "; config.onStrandedDragLockReleased(); requestDragReaction('left');", context);
  assert.deepEqual(events, ["end-drag-reaction", "force-drag-release"]);
  locked = true;
  context.requestDragReaction("right");
  assert.equal(events.at(-1), "start-drag-reaction");
});
