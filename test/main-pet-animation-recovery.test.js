"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { it } = require("node:test");
const vm = require("node:vm");
const createThemeFadeSequencer = require("../src/theme-fade-sequencer");

// Exercise the main-process handlers without starting Clawd, its hooks or the
// startup scanner. Any accidental applyState or startup work throws here.
const main = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8").replace(/\r\n/g, "\n");
function section(start, end) {
  const a = main.indexOf(start);
  const b = main.indexOf(end, a);
  assert.ok(a >= 0 && b > a);
  return main.slice(a, b);
}
const flush = () => new Promise(resolve => setImmediate(resolve));

function setup() {
  const win = { isDestroyed: () => false, webContents: new EventEmitter() };
  const events = [];
  const pointerResets = [];
  const fades = [];
  let timeout;
  const themeFadeSequencer = createThemeFadeSequencer({
    getRenderWindow: () => win,
    animateWindowOpacity: (_win, opacity) => { fades.push(opacity); return true; },
    setTimeout(fn) { timeout = fn; return 1; },
    clearTimeout() { timeout = null; },
  });
  const context = {
    win, themeFadeSequencer, isMac: true, isQuitting: false, menuOpen: false,
    idlePaused: false, mouseOverPet: false,
    themeRuntime: { isReloadInProgress: () => false },
    petWindowRuntime: {
      canRecoverPetAnimation: () => true, isPetEffectivelyHidden: () => false,
      reloadWindowWebContents(w, options) {
        assert.equal(w, win);
        events.push(options && options.crashKey ? "crash-reload" : "reload");
        return true;
      },
      resendViewportOffsets() { events.push("viewport"); },
      setDragLocked() {},
    },
    _tick: { resetPointerBridge() { pointerResets.push(true); } },
    t: key => key,
    electronDialog: { async showMessageBox() { events.push("retry"); } },
    safeConsoleError() {}, setLowPowerIdlePaused() {}, setAccessoryMirrored() {},
    resetDisplayedVisualProjection(_, options) { assert.ok(options.preserveCommitted); events.push("reset"); },
    _state: { isSettingsPreviewVisual: () => false, getCurrentState: () => "idle", getCurrentSvg: () => "old.svg" },
    _mini: { getMiniMode: () => true, getMiniEdge: () => "left", syncContainedClip: () => events.push("clip") },
    _settingsController: { get: () => false },
    doNotDisturb: false, lowPowerIdleMode: true, roamHeadingLeft: false, petTint: null,
    syncSoundPreloads() {}, getActiveTheme() {}, getPetTintIdForTheme() {}, resolvePetTintPayload() {}, resolvePetOutfitPayload() {},
    deliverAccessorySlotsSnapshot: () => events.push("accessories"),
    deliverRendererThemeConfig: () => events.push("config"),
    sendToRenderer: (...args) => events.push(args),
    requestDisplayedVisual: (...args) => events.push(["visual", ...args]),
    setForceEyeResend: value => events.push(["eyes", value]),
  };
  vm.runInNewContext([
    section("let animationRecoveryPending", "function setForceEyeResend("),
    section("function syncRendererStateAfterLoad(", "// ── Sound playback"),
    section('win.webContents.on("did-finish-load",', "guardAlwaysOnTop(win);"),
  ].join("\n"), context);
  return {
    context, events, fades, pointerResets,
    finish: () => win.webContents.emit("did-finish-load"),
    failLoad: (isMainFrame = true, errorCode = -2) => win.webContents.emit(
      "did-fail-load", {}, errorCode, errorCode === -3 ? "ERR_ABORTED" : "ERR_FAILED", "file:///pet", isMainFrame,
    ),
    crash: (reason = "crashed") => win.webContents.emit("render-process-gone", {}, { reason }),
    expire: () => timeout(),
  };
}

it("coalesces recovery and restores the latest mini visual without replaying state effects", async () => {
  const { context, events, finish } = setup();
  context.recoverPetAnimation();
  context.recoverPetAnimation();
  await flush();
  assert.deepEqual(events, ["reload", "reset"]);
  context._state.getCurrentState = () => "mini-working";
  context._state.getCurrentSvg = () => "typing.svg";
  finish();
  assert.deepEqual(events.slice(2), [
    "config", "viewport", ["pet-tint-change", undefined], ["pet-outfit-change", undefined], "accessories",
    ["low-power-idle-mode-change", true], ["deep-sleep-animation-on-ac-change", false],
    ["pet-hidden-change", false], ["mini-mode-change", true, "left"], "clip",
    ["roam-heading", false], ["visual", "mini-working", "typing.svg"], ["eyes", true],
  ]);
  await flush();
  context.applyState = state => events.push(state);
  finish();
  assert.equal(events.at(-1), "mini-idle", "ordinary load path is restored");
});

it("clears idlePaused after a visual-only restore of a pre-reload reaction", async () => {
  const { context, finish } = setup();
  context.idlePaused = true;
  context.recoverPetAnimation();
  await flush();
  finish();
  assert.equal(context.idlePaused, false);
});

it("clears idlePaused set during navigation by a drag reaction", async () => {
  const { context, finish } = setup();
  context.recoverPetAnimation();
  await flush();
  context.idlePaused = true;
  finish();
  assert.equal(context.idlePaused, false);
});

it("keeps ordinary loads on applyState without resetting the Cloudling pointer", () => {
  const { context, events, pointerResets, finish } = setup();
  context.idlePaused = true;
  context.applyState = (state) => {
    context.idlePaused = false;
    events.push(["apply", state]);
  };
  finish();
  assert.ok(events.some((entry) => Array.isArray(entry)
    && entry[0] === "apply" && entry[1] === "mini-idle"));
  assert.equal(context.idlePaused, false);
  assert.deepEqual(pointerResets, []);
});

it("resets the Cloudling pointer baseline after a visual-only restore", async () => {
  const { context, pointerResets, finish } = setup();
  context.recoverPetAnimation();
  await flush();
  finish();
  assert.deepEqual(pointerResets, [true]);
});

it("restores DND without startup recovery even if loading outlasts the fade timeout", async () => {
  const { context, events, finish, expire } = setup();
  context.recoverPetAnimation();
  await flush();
  expire();
  context._mini.getMiniMode = () => false;
  context.doNotDisturb = true;
  context._state.getCurrentState = () => "sleeping";
  context._state.getCurrentSvg = () => "sleep.svg";
  finish();
  assert.ok(!events.includes("retry"));
  assert.deepEqual(events.slice(-4), [
    ["dnd-change", true], ["roam-heading", false], ["visual", "sleeping", "sleep.svg"], ["eyes", true],
  ]);
});

it("fades in without a warning when the fallback timer fires during a pending reload", async () => {
  const { context, events, expire, fades, finish } = setup();
  context.recoverPetAnimation();
  await flush();
  expire();
  await flush();
  assert.deepEqual(fades, [0, 1]);
  assert.ok(!events.includes("retry"));
  context._state.getCurrentState = () => "mini-working";
  context._state.getCurrentSvg = () => "typing.svg";
  finish();
  assert.ok(events.some((entry) => Array.isArray(entry)
    && entry[0] === "visual" && entry[1] === "mini-working"));
});

it("warns once when the reload is not issued after the fade-out", async () => {
  const { context, events } = setup();
  context.petWindowRuntime.reloadWindowWebContents = () => false;
  context.recoverPetAnimation();
  await flush();
  assert.deepEqual(events, ["retry"]);
});

it("warns once and clears pending recovery on a main-frame load failure", async () => {
  const { context, events, failLoad, finish } = setup();
  context.recoverPetAnimation();
  await flush();
  failLoad();
  await flush();
  assert.deepEqual(events, ["reload", "reset", "retry"]);
  context._mini.getMiniMode = () => false;
  context.doNotDisturb = true;
  context._state.getCurrentState = () => "sleeping";
  context._state.getCurrentSvg = () => "sleep.svg";
  context.applyState = (state) => events.push(["apply", state]);
  finish();
  assert.ok(events.some((entry) => Array.isArray(entry)
    && entry[0] === "apply" && entry[1] === "sleeping"));
  assert.ok(!events.some((entry) => Array.isArray(entry) && entry[0] === "visual"));
});

it("warns once and clears pending recovery on a late main-frame failure", async () => {
  const { context, events, expire, failLoad, finish } = setup();
  context.recoverPetAnimation();
  await flush();
  expire();
  await flush();
  failLoad();
  await flush();
  assert.deepEqual(events.filter((entry) => entry === "retry"), ["retry"]);
  context._mini.getMiniMode = () => false;
  context.doNotDisturb = true;
  context._state.getCurrentState = () => "sleeping";
  context._state.getCurrentSvg = () => "sleep.svg";
  context.applyState = (state) => events.push(["apply", state]);
  finish();
  assert.ok(events.some((entry) => Array.isArray(entry)
    && entry[0] === "apply" && entry[1] === "sleeping"));
});

it("clears pending recovery without a warning when the load is aborted", async () => {
  const { context, events, failLoad, finish } = setup();
  context.recoverPetAnimation();
  await flush();
  failLoad(true, -3);
  await flush();
  assert.ok(!events.includes("retry"));
  context._mini.getMiniMode = () => false;
  context.doNotDisturb = true;
  context._state.getCurrentState = () => "sleeping";
  context._state.getCurrentSvg = () => "sleep.svg";
  context.applyState = (state) => events.push(["apply", state]);
  finish();
  assert.ok(events.some((entry) => Array.isArray(entry)
    && entry[0] === "apply" && entry[1] === "sleeping"));
  assert.ok(!events.some((entry) => Array.isArray(entry) && entry[0] === "visual"));
});

it("clears pending recovery without a warning when the renderer crashes during the reload", async () => {
  const { context, events, crash, finish } = setup();
  context.recoverPetAnimation();
  await flush();
  crash("crashed");
  await flush();
  assert.ok(!events.includes("retry"));
  assert.ok(events.includes("crash-reload"));
  context._mini.getMiniMode = () => false;
  context.doNotDisturb = true;
  context._state.getCurrentState = () => "sleeping";
  context._state.getCurrentSvg = () => "sleep.svg";
  context.applyState = (state) => events.push(["apply", state]);
  finish();
  assert.ok(events.some((entry) => Array.isArray(entry)
    && entry[0] === "apply" && entry[1] === "sleeping"));
});

it("ignores subframe load failures during a pending recovery", async () => {
  const { context, events, expire, failLoad, finish } = setup();
  context.recoverPetAnimation();
  await flush();
  failLoad(false);
  await flush();
  assert.deepEqual(events, ["reload", "reset"]);
  expire();
  await flush();
  assert.ok(!events.includes("retry"));
  context._state.getCurrentState = () => "mini-working";
  context._state.getCurrentSvg = () => "typing.svg";
  context.applyState = (state) => events.push(["apply", state]);
  finish();
  assert.ok(events.some((entry) => Array.isArray(entry)
    && entry[0] === "visual" && entry[1] === "mini-working"));
  assert.ok(!events.some((entry) => Array.isArray(entry) && entry[0] === "apply"));
});

it("rechecks the pet before reload and yields to a theme change during navigation", async () => {
  const { context, events, finish } = setup();
  context.recoverPetAnimation();
  context.petWindowRuntime.canRecoverPetAnimation = () => false;
  await flush();
  assert.deepEqual(events, ["retry"]);
  context.petWindowRuntime.canRecoverPetAnimation = () => true;
  context.recoverPetAnimation();
  await flush();
  context.themeRuntime.isReloadInProgress = () => true;
  finish();
  assert.deepEqual(events, ["retry", "reload", "reset", "config", "viewport"]);
});
