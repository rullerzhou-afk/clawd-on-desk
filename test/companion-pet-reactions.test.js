"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createCompanionPetRuntime } = require("../src/companion-pet-runtime");

const SIZE = { width: 280, height: 280 };
const WORK_AREA = { x: 0, y: 33, width: 1512, height: 848 };
const DISPLAY = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: WORK_AREA, scaleFactor: 1 };

const EYE_TRACKING = {
  enabled: true,
  states: ["idle"],
  ids: { eyes: "eyes-js", body: "body-js", shadow: "shadow-js" },
  bodyScale: 0.33,
  shadowStretch: 0.1,
  shadowShift: 0.5,
  maxOffset: 3,
  eyeRatioX: 0.5,
  eyeRatioY: 0.5,
};

function theme(extra = {}) {
  return {
    _id: "probe",
    viewBox: { x: 0, y: 0, width: 45, height: 45 },
    layout: {
      contentBox: { x: 0, y: 0, width: 45, height: 45 },
      centerX: 22.5, baselineY: 45, centerXRatio: 0.5, visibleHeightRatio: 0.58, baselineBottomRatio: 0.05,
    },
    hitBoxes: { default: { x: 0, y: 0, width: 45, height: 45 } },
    states: { idle: ["idle.svg"], dizzy: ["dizzy.svg"] },
    eyeTracking: EYE_TRACKING,
    timings: { autoReturn: { dizzy: 6000 }, mouseIdleTimeout: 20000, mouseSleepTimeout: 60000 },
    idleAnimations: [{ file: "idle-look.svg", duration: 6500 }],
    reactions: { drag: { file: "react-drag.svg" } },
    ...extra,
  };
}

// One runtime over a fake window with a controllable clock, so a test ticks time instead of
// waiting for it.
function harness(t, themeObject, { petOverrides = {} } = {}) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
  const sent = [];
  let cursor = { x: -5000, y: -5000 };
  const screen = new EventEmitter();
  screen.getAllDisplays = () => [DISPLAY];
  screen.getDisplayMatching = () => DISPLAY;
  screen.getPrimaryDisplay = () => DISPLAY;
  screen.getCursorScreenPoint = () => ({ ...cursor });

  const wins = [];
  class FakeWindow extends EventEmitter {
    constructor(options) {
      super();
      this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
      this.handlers = {};
      this.destroyed = false;
      this.webContents = {
        mainFrame: {},
        setWindowOpenHandler() {},
        on: (event, callback) => { this.handlers[event] = callback; },
        send: (channel, ...args) => sent.push({ channel, args }),
      };
      wins.push(this);
    }
    getBounds() { return { ...this.bounds }; }
    setBounds(bounds) { this.bounds = { ...bounds }; }
    setTitle() {}
    setIgnoreMouseEvents() {}
    setOpacity() {}
    setAlwaysOnTop() {}
    isDestroyed() { return this.destroyed; }
    showInactive() {}
    loadFile() { return Promise.resolve(); }
    destroy() { this.destroyed = true; this.emit("closed"); }
  }

  const ipcMain = new EventEmitter();
  const runtime = createCompanionPetRuntime({
    BrowserWindow: FakeWindow,
    ipcMain,
    screen,
    Menu: { buildFromTemplate: () => ({ popup() {} }) },
    popupMenu: () => true,
    sizes: { S: { width: 200, height: 200 }, M: SIZE, L: { width: 380, height: 380 } },
    getMainBounds: () => ({ x: 400, y: 200, width: 280, height: 280 }),
    savePosition() {},
    hidePet() {},
    openManagement() {},
    t: key => key,
    loader: { loadTheme: () => themeObject, createThemeContext: () => ({ resolveAssetPath: file => `/tmp/${file}` }) },
    platform: "darwin",
    onShown() {},
    onGeometryChanged() {},
  });
  t.after(() => runtime.dispose());

  const pet = {
    id: "aaaa1111", name: "Probe", visible: true, theme: "probe", variant: "default", size: "M",
    outfit: "none", tint: "none", accessory: "none", mouthAccessory: "none",
    x: 400, y: 200, positionSaved: true, positionDisplay: null,
    ...petOverrides,
  };
  const sync = (options = {}, nextPet = pet) => runtime.sync(
    { version: 1, enabled: true, pets: [nextPet], assignments: {} },
    { hidden: false, dark: false, allowEdgePinning: false, alwaysOnTop: true, lowPowerIdleMode: false,
      states: new Map([[nextPet.id, "idle"]]), ...options },
  );
  sync();
  const win = wins.at(-1);
  win.handlers["did-finish-load"]();
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  return {
    runtime, win, sent, pet, sync,
    drag: (phase, x, y) => ipcMain.emit("companion:drag", event, phase, { x, y }),
    setCursor: point => { cursor = point; },
    visuals: () => sent.filter(m => m.channel === "companion:visual").map(m => m.args[0]),
    eyes: () => sent.filter(m => m.channel === "companion:eye").map(m => m.args),
  };
}

// The eye-tracking origin the spin is measured around, read back from the visual the runtime sent.
function eyeOrigin(h) {
  const visual = h.visuals().at(-1);
  const b = h.win.getBounds();
  return {
    x: b.x + visual.left * b.width + visual.width * b.width * EYE_TRACKING.eyeRatioX,
    y: b.y + visual.top * b.height + visual.height * b.height * EYE_TRACKING.eyeRatioY,
  };
}

// Moves the cursor around the origin in `steps` steps of `degrees`, one step per eye poll.
function circle(t, h, origin, degrees, steps, radius = 120) {
  for (let i = 0; i < steps; i++) {
    const angle = (i * degrees * Math.PI) / 180;
    h.setCursor({ x: origin.x + Math.cos(angle) * radius, y: origin.y + Math.sin(angle) * radius });
    t.mock.timers.tick(80);
  }
}

// Advances the mocked clock in poll-sized steps: one large tick would let the mocked timers fire
// without the clock moving between them.
function advance(t, ms, step = 1000) {
  for (let elapsed = 0; elapsed < ms; elapsed += step) t.mock.timers.tick(step);
}

test("circling the cursor twice around a pet makes it dizzy, and it recovers on its own", t => {
  const h = harness(t, theme());
  const origin = eyeOrigin(h);
  // The first sample only anchors the meter, so a full two circles needs one step more.
  circle(t, h, origin, 30, 26);
  assert.equal(h.visuals().at(-1).file, "dizzy.svg");
  assert.deepEqual(h.eyes().at(-1), [0, 0], "the eyes rest while the pet is dizzy");
  advance(t, 6000);
  assert.equal(h.visuals().at(-1).file, "idle.svg");
});

test("wiggling the cursor back and forth never makes a pet dizzy", t => {
  const h = harness(t, theme());
  const origin = eyeOrigin(h);
  // Alternating direction cancels the signed accumulation.
  for (let i = 0; i < 40; i++) {
    const angle = (i % 2 === 0 ? 0 : 180) * (Math.PI / 180);
    h.setCursor({ x: origin.x + Math.cos(angle) * 120, y: origin.y + Math.sin(angle) * 120 });
    t.mock.timers.tick(80);
  }
  assert.equal(h.visuals().at(-1).file, "idle.svg");
});

test("a theme without dizzy artwork never gets dizzy", t => {
  const h = harness(t, theme({ states: { idle: ["idle.svg"] } }));
  circle(t, h, eyeOrigin(h), 30, 26);
  assert.equal(h.visuals().at(-1).file, "idle.svg");
});

test("a theme whose dizzy state has no auto-return never gets dizzy", t => {
  const h = harness(t, theme({ timings: { autoReturn: {}, mouseIdleTimeout: 20000, mouseSleepTimeout: 60000 } }));
  circle(t, h, eyeOrigin(h), 30, 26);
  assert.equal(h.visuals().at(-1).file, "idle.svg");
});

test("a cursor too close to the pet, or one that pauses, restarts the spin meter", t => {
  const h = harness(t, theme());
  const origin = eyeOrigin(h);
  // A full circle at a radius the detector ignores must not accumulate anything.
  for (let i = 0; i < 26; i++) {
    const angle = (i * 30 * Math.PI) / 180;
    h.setCursor({ x: origin.x + Math.cos(angle) * 5, y: origin.y + Math.sin(angle) * 5 });
    t.mock.timers.tick(80);
  }
  assert.equal(h.visuals().at(-1).file, "idle.svg");

  // One circle, a pause longer than the reset window, then one more: still not dizzy.
  circle(t, h, origin, 30, 14);
  advance(t, 1000);
  circle(t, h, origin, 30, 14);
  assert.equal(h.visuals().at(-1).file, "idle.svg");
});

test("a pet that just got dizzy cannot be made dizzy again until its cooldown passes", t => {
  const h = harness(t, theme());
  const origin = eyeOrigin(h);
  circle(t, h, origin, 30, 26);
  assert.equal(h.visuals().at(-1).file, "dizzy.svg");
  advance(t, 6000);
  assert.equal(h.visuals().at(-1).file, "idle.svg");
  // The cooldown is 12s from the trigger, so two more circles inside it change nothing.
  circle(t, h, origin, 30, 26);
  assert.equal(h.visuals().at(-1).file, "idle.svg");
});

test("an idle pet plays one beat from its theme's idle pool, and a cursor move earns the next", t => {
  const h = harness(t, theme());
  advance(t, 21000);
  assert.equal(h.visuals().at(-1).file, "idle-look.svg");
  advance(t, 6500);
  assert.equal(h.visuals().at(-1).file, "idle.svg", "the beat returns the pet to rest");
  advance(t, 21000);
  assert.equal(h.visuals().at(-1).file, "idle.svg", "one beat per idle period");

  h.setCursor({ x: 10, y: 10 });
  advance(t, 21000);
  assert.equal(h.visuals().at(-1).file, "idle-look.svg", "moving the cursor starts a new idle period");
});

test("an easter egg only plays for the wardrobe combination it asks for", t => {
  const egg = { file: "outlaw.svg", duration: 15000, chance: 1, cooldownMs: 1800000,
    requiresAccessories: { head: "western-cowboy-hat", mouth: "cigarette" } };
  const without = harness(t, theme({ idleEasterEggs: [egg] }));
  advance(t, 21000);
  assert.equal(without.visuals().at(-1).file, "idle-look.svg", "the wrong wardrobe falls back to the pool");
});

test("an easter egg plays for the wardrobe combination it asks for", t => {
  const egg = { file: "outlaw.svg", duration: 15000, chance: 1, cooldownMs: 1800000,
    requiresAccessories: { head: "western-cowboy-hat", mouth: "cigarette" } };
  const h = harness(t, theme({ idleEasterEggs: [egg] }),
    { petOverrides: { accessory: "western-cowboy-hat", mouthAccessory: "cigarette" } });
  advance(t, 21000);
  assert.equal(h.visuals().at(-1).file, "outlaw.svg");
});

test("an idle animation that opts into mirroring flips while the pet sits on the right half of its display", t => {
  const mirrored = { file: "idle-bubble.svg", duration: 6500, mirrorOnRightSide: true };
  const left = harness(t, theme({ idleAnimations: [mirrored] }));
  advance(t, 21000);
  const leftVisual = left.visuals().at(-1);
  assert.equal(leftVisual.file, "idle-bubble.svg");
  assert.equal(leftVisual.petOnRightSide, false);
});

test("a pet on the right half of its display reports it, so its mirrored idle animation flips", t => {
  const mirrored = { file: "idle-bubble.svg", duration: 6500, mirrorOnRightSide: true };
  // The right half of a 1512-wide display starts at x 756.
  const h = harness(t, theme({ idleAnimations: [mirrored] }), { petOverrides: { x: 1200, y: 200 } });
  advance(t, 21000);
  const visual = h.visuals().at(-1);
  assert.equal(visual.file, "idle-bubble.svg");
  assert.equal(visual.petOnRightSide, true);
  assert.ok(visual.rightSideMirrorFiles.includes("idle-bubble.svg"));
});

test("a dragged pet shows its theme's drag pose in the direction it is moving, and drops it on release", t => {
  const h = harness(t, theme());
  h.drag("start", 100, 100);
  h.drag("move", 140, 100);
  assert.equal(h.visuals().at(-1).file, "react-drag.svg");
  h.drag("end", 140, 100);
  assert.equal(h.visuals().at(-1).file, "idle.svg");
});

test("a theme's directional drag poses follow the direction of travel", t => {
  const h = harness(t, theme({ reactions: { drag: { file: "react-drag.svg", fileLeft: "react-drag-left.svg", fileRight: "react-drag-right.svg" } } }));
  h.drag("start", 500, 100);
  h.drag("move", 460, 100);
  assert.equal(h.visuals().at(-1).file, "react-drag-left.svg");
  h.drag("move", 520, 100);
  assert.equal(h.visuals().at(-1).file, "react-drag-right.svg");
  h.drag("end", 520, 100);
  assert.equal(h.visuals().at(-1).file, "idle.svg");
});

test("a theme without a drag pose keeps its normal artwork while being dragged", t => {
  const h = harness(t, theme({ reactions: null }));
  h.drag("start", 100, 100);
  h.drag("move", 140, 100);
  assert.equal(h.visuals().at(-1).file, "idle.svg");
  h.drag("end", 140, 100);
  assert.equal(h.visuals().at(-1).file, "idle.svg");
});
