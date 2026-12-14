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

function heldPoseHarness() {
  const main = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
  const from = main.indexOf("function resolveDragReactionFile(");
  const to = main.indexOf("function sendToHitWin(", from);
  assert.ok(from >= 0 && to > from);
  const theme = { _id: "test", reactions: { drag: { file: "held.svg", fileLeft: "left.svg" } } };
  const current = { name: "working", file: "work.svg" };
  const projection = { requested: { themeId: theme._id, source: "reaction", file: "left.svg" } };
  const requests = [];
  const ctx = {
    isWin: true, doNotDisturb: false, pendingPermissions: [],
    companionPets: { syncs: 0, scheduleSync() { this.syncs++; } },
    getActiveTheme: () => theme,
    _state: {
      getCurrentState: () => current.name, getCurrentSvg: () => current.file,
      isSettingsPreviewVisual: () => false,
    },
    petWindowRuntime: { isDragLocked: () => true, isPetEffectivelyHidden: () => false },
    _mini: { getMiniMode: () => false, getMiniTransitioning: () => false },
    themeRuntime: { isReloadInProgress: () => false },
    displayedVisualProjection: { getSnapshot: () => projection },
    requestDisplayedVisual: (state, file, options) => requests.push({ state, file, options }),
  };
  vm.runInNewContext(main.slice(from, to), ctx);
  return { ctx, requests, projection, current, send: (...args) => ctx.sendToRenderer("state-change", ...args) };
}

test("a steady state cannot supersede a pending or visible Windows drag before release", () => {
  const { ctx, requests, projection, current, send } = heldPoseHarness();
  send(current.name, current.file);
  assert.equal(requests.length, 0);
  projection.committed = projection.requested;
  projection.requested = null;
  for (let tick = 0; tick < 32; tick++) {
    current.name = tick % 2 ? "thinking" : "working";
    current.file = tick % 2 ? "think.svg" : "work.svg";
    send(current.name, current.file);
  }
  assert.equal(requests.length, 0);
  assert.equal(ctx.companionPets.syncs, 33, "companion pets still receive every state change");
  ctx.petWindowRuntime.isDragLocked = () => false;
  send(current.name, current.file);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].file, "think.svg");
});

test("a held drag still allows decisions, transitions, previews and explicit requests", () => {
  for (const setup of [
    h => { h.ctx.isWin = false; },
    h => { h.ctx.doNotDisturb = true; },
    h => { h.ctx.pendingPermissions.push({}); },
    h => { h.ctx.petWindowRuntime.isPetEffectivelyHidden = () => true; },
    h => { h.ctx._mini.getMiniMode = () => true; },
    h => { h.ctx._mini.getMiniTransitioning = () => true; },
    h => { h.ctx._state.isSettingsPreviewVisual = () => true; },
    h => { h.ctx.themeRuntime.isReloadInProgress = () => true; },
    h => { h.projection.requested.source = "state"; },
    h => { h.projection.requested.file = "click.svg"; },
    h => { h.projection.requested.themeId = "old"; },
    h => { h.projection.requested = null; },
  ]) {
    const h = heldPoseHarness();
    setup(h);
    h.send(h.current.name, h.current.file);
    assert.equal(h.requests.length, 1, String(setup));
  }
  const h = heldPoseHarness();
  for (const state of ["attention", "notification", "error", "sweeping", "mini-idle"]) {
    h.current.name = state;
    h.send(state, h.current.file);
  }
  h.current.name = "working";
  h.send("working", "preview.svg");
  h.send("working", "work.svg", { restartAnimation: true });
  h.send("working", "work.svg", { onLogicalSettlement() {} });
  assert.equal(h.requests.length, 8);
});
