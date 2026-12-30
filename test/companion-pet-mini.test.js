"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createCompanionPetRuntime } = require("../src/companion-pet-runtime");
const miniGeometry = require("../src/companion-mini-geometry");

const SIZE = { width: 280, height: 280 };
const WORK_AREA = { x: 0, y: 33, width: 1512, height: 848 };
const DISPLAY = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: WORK_AREA, scaleFactor: 1 };
const SECOND_DISPLAY = {
  id: 2,
  bounds: { x: 1512, y: 0, width: 1512, height: 982 },
  workArea: { x: 1512, y: 33, width: 1512, height: 848 },
  scaleFactor: 1,
};

const MINI_STATES = {
  "mini-idle": ["mini-idle.svg"],
  "mini-enter": ["mini-enter.svg"],
  "mini-peek": ["mini-peek.svg"],
  "mini-alert": ["mini-alert.svg"],
  "mini-happy": ["mini-happy.svg"],
  "mini-working": ["mini-working.svg"],
  "mini-sleep": ["mini-sleep.svg"],
};

function theme(extra = {}) {
  return {
    _id: "probe",
    viewBox: { x: 0, y: 0, width: 45, height: 45 },
    layout: { contentBox: { x: 0, y: 0, width: 45, height: 45 } },
    hitBoxes: { default: { x: 0, y: 0, width: 45, height: 45 } },
    states: { idle: ["idle.svg"] },
    objectScale: { widthRatio: 1.9, heightRatio: 1.3, offsetX: -0.45, offsetY: -0.25 },
    miniMode: {
      supported: true,
      offsetRatio: 0.486,
      viewBox: { x: -15, y: -25, width: 45, height: 45 },
      states: MINI_STATES,
      glyphFlips: { "pixel-z": 4 },
    },
    ...extra,
  };
}

// One runtime over fake windows, with a controllable clock: every interval and timeout the
// runtime starts is a real mocked timer, so a test ticks time instead of waiting for it.
function harness(t, themeObject, { displays = [DISPLAY] } = {}) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
  const sent = [];
  let cursor = { x: -5000, y: -5000 };
  let currentTheme = themeObject;
  const screen = new EventEmitter();
  screen.getAllDisplays = () => displays;
  screen.getDisplayMatching = b => (b.x + b.width / 2 < 1512 ? displays[0] : displays[1] || displays[0]);
  screen.getPrimaryDisplay = () => displays[0];
  screen.getCursorScreenPoint = () => ({ ...cursor });

  const wins = [];
  class FakeWindow extends EventEmitter {
    constructor(options) {
      super();
      this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
      this.writes = [];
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
    setBounds(bounds) { this.bounds = { ...bounds }; this.writes.push({ ...bounds }); }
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
    loader: { loadTheme: () => currentTheme, createThemeContext: () => ({ resolveAssetPath: file => `/tmp/${file}` }) },
    platform: "darwin",
    onShown() {},
    onGeometryChanged() {},
  });
  t.after(() => runtime.dispose());

  const pet = {
    id: "aaaa1111", name: "Probe", visible: true, theme: "probe", variant: "default", size: "M",
    outfit: "none", tint: "none", accessory: "none", mouthAccessory: "none",
    x: 400, y: 200, positionSaved: true, positionDisplay: null,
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
    click: payload => ipcMain.emit("companion:click", event, payload),
    setCursor: point => { cursor = point; },
    // Swapping the theme is what a pet does when its theme setting changes.
    setTheme: next => { currentTheme = next; sync({}, { ...pet, theme: "other" }); },
    visuals: () => sent.filter(m => m.channel === "companion:visual").map(m => m.args[0]),
    clips: () => sent.filter(m => m.channel === "companion:mini-clip").map(m => m.args[0]),
    modes: () => sent.filter(m => m.channel === "companion:mini-mode-change").map(m => m.args),
  };
}

// A release that carries the window `dx` to the right of where the press started.
function release(h, dx, dy = 0) {
  h.drag("start", 100, 100);
  h.drag("end", 100 + dx, 100 + dy);
}

// Lets the entry slide land and the entry artwork settle.
function settle(t) {
  t.mock.timers.tick(miniGeometry.SLIDE_DURATION_MS + miniGeometry.FRAME_MS);
  t.mock.timers.tick(miniGeometry.ENTER_FALLBACK_MS + 1);
}

test("a pet only snaps when its centre is on a display and it sticks out past that edge", () => {
  const right = miniGeometry.findSnapEdge({ x: 1300, y: 200 }, SIZE, [DISPLAY]);
  assert.equal(right.edge, "right");
  assert.equal(right.workArea, WORK_AREA);
  assert.equal(miniGeometry.findSnapEdge({ x: 1200, y: 200 }, SIZE, [DISPLAY]), null, "fully on screen");
  assert.equal(miniGeometry.findSnapEdge({ x: -60, y: 200 }, SIZE, [DISPLAY]).edge, "left");
  assert.equal(miniGeometry.findSnapEdge({ x: 3000, y: 200 }, SIZE, [DISPLAY]), null, "the centre is off every display");
});

test("the docked position hides the same share of the pet on both edges", () => {
  assert.equal(miniGeometry.calcMiniX(WORK_AREA, SIZE, "right", 0.486), 1512 - 144);
  assert.equal(miniGeometry.calcMiniX(WORK_AREA, SIZE, "left", 0.486), -136);
  assert.equal(miniGeometry.clampMiniY(WORK_AREA, 2000, SIZE.height), WORK_AREA.y + WORK_AREA.height - SIZE.height);
});

test("leaving the corner never lands back inside the snap zone of the edge it left", () => {
  const right = miniGeometry.exitRestingBounds({ preMiniX: 1400, preMiniY: 200, size: SIZE, workArea: WORK_AREA, edge: "right" });
  assert.ok(right.x < WORK_AREA.x + WORK_AREA.width - SIZE.width + miniGeometry.miniEdge(SIZE) - miniGeometry.SNAP_TOLERANCE);
  const left = miniGeometry.exitRestingBounds({ preMiniX: -100, preMiniY: 200, size: SIZE, workArea: WORK_AREA, edge: "left" });
  assert.ok(left.x > WORK_AREA.x - miniGeometry.miniEdge(SIZE) + miniGeometry.SNAP_TOLERANCE);
});

test("only an inner seam between two displays is clipped, measured against the window on it", () => {
  const seam = miniGeometry.seamBoundary({ displays: [DISPLAY, SECOND_DISPLAY], workArea: WORK_AREA, yMid: 300, edge: "right" });
  assert.equal(seam, 1512);
  assert.equal(miniGeometry.seamBoundary({ displays: [DISPLAY], workArea: WORK_AREA, yMid: 300, edge: "right" }), null);
  assert.equal(
    miniGeometry.seamClipFraction({ windowBounds: { x: 1368, y: 0, width: 280, height: 280 }, seamBoundary: 1512 }),
    (1512 - 1368) / 280,
  );
});

test("mini artwork gets the theme's objectScale box for both channels", () => {
  const box = miniGeometry.objectScaleBox(theme(), "mini-idle.svg", SIZE, { x: -15, y: -25, width: 45, height: 45 });
  assert.deepEqual(box.object, { width: 1.9, height: 1.3, left: -0.45, bottom: 1 - -0.25 - 1.3, offsetPxX: 0, offsetPxY: 0 });
  assert.equal(box.img.width, 1.9, "an <img> falls back to the object ratios");
  const object = box.boxFor(true);
  assert.deepEqual([object.x, object.width, object.height], [-126, 532, 364]);
  assert.equal(object.y + object.height, SIZE.height - SIZE.height * (1 - -0.25 - 1.3), "anchored to the bottom edge");
});

test("a pet released past the right edge docks, plays the theme's mini artwork and clips nothing on one display", t => {
  const h = harness(t, theme());
  release(h, 900);
  assert.deepEqual(h.modes().at(-1), [true, "right"]);
  assert.equal(h.visuals().at(-1).file, "mini-enter.svg");
  settle(t);
  assert.deepEqual([h.win.bounds.x, h.win.bounds.y, h.win.bounds.width], [1512 - 144, 200, 280]);
  assert.equal(h.visuals().at(-1).file, "mini-idle.svg", "the entry artwork settles into the resting mini state");
  assert.equal(h.visuals().at(-1).miniLeftFlip, false);
  assert.equal(h.clips().at(-1), null, "an outer screen edge is cut off by the screen itself");
});

test("a pet released past the left edge docks on that side and is told to mirror", t => {
  const h = harness(t, theme());
  release(h, -460);
  assert.deepEqual(h.modes().at(-1), [true, "left"]);
  settle(t);
  assert.equal(h.win.bounds.x, -136);
  const visual = h.visuals().at(-1);
  assert.equal(visual.miniLeftFlip, true);
  const box = visual.objectScale.object;
  assert.deepEqual([box.width, box.height, box.left, box.offsetPxX, box.offsetPxY], [1.9, 1.3, -0.45, 0, 0]);
  // 1 - offsetY - heightRatio, derived from the theme's objectScale.
  assert.ok(Math.abs(box.bottom - -0.05) < 1e-9, `bottom was ${box.bottom}`);
});

test("a theme without mini artwork never docks", t => {
  const h = harness(t, theme({ miniMode: { supported: false, states: {}, glyphFlips: {} } }));
  release(h, 900);
  assert.deepEqual(h.modes(), []);
  assert.equal(h.win.bounds.x, WORK_AREA.x + WORK_AREA.width - SIZE.width, "the release is only clamped");
  assert.equal(h.visuals().at(-1).file, "idle.svg");
});

test("a docked pet cannot be dragged, and a single click brings it back out for good", t => {
  const h = harness(t, theme());
  release(h, 900);
  settle(t);
  const docked = { ...h.win.bounds };
  h.drag("start", 100, 100);
  h.drag("move", 400, 400);
  h.drag("end", 400, 400);
  assert.deepEqual(h.win.bounds, docked, "a docked pet ignores a drag");

  h.click({ kind: "single", side: "left" });
  t.mock.timers.tick(miniGeometry.JUMP_DURATION_MS + miniGeometry.FRAME_MS);
  assert.deepEqual(h.modes().at(-1), [false]);
  assert.equal(h.clips().at(-1), null);
  assert.equal(h.visuals().at(-1).file, "idle.svg");
  const resting = miniGeometry.exitRestingBounds({
    preMiniX: WORK_AREA.x + WORK_AREA.width - SIZE.width, preMiniY: 200, size: SIZE, workArea: WORK_AREA, edge: "right",
  });
  assert.deepEqual([h.win.bounds.x, h.win.bounds.y], [resting.x, resting.y]);
});

test("a docked pet does not react to pokes", t => {
  const h = harness(t, theme({ reactions: { annoyed: { file: "annoyed.svg" } } }));
  release(h, 900);
  settle(t);
  const before = h.visuals().length;
  h.click({ kind: "double", side: "left" });
  assert.equal(h.visuals().length, before, "no reaction artwork while docked");
});

test("hovering the docked pet peeks it out, and moving away retracts it to where it was docked", t => {
  const h = harness(t, theme());
  release(h, 900);
  settle(t);
  const snap = { ...h.win.bounds };

  h.setCursor({ x: snap.x + 20, y: snap.y + 100 });
  t.mock.timers.tick(80);
  t.mock.timers.tick(miniGeometry.FRAME_MS * 2);
  t.mock.timers.tick(200);
  assert.equal(h.win.bounds.x, snap.x - miniGeometry.PEEK_OFFSET);
  assert.equal(h.visuals().at(-1).file, "mini-peek.svg");

  h.setCursor({ x: 100, y: 100 });
  t.mock.timers.tick(300);
  t.mock.timers.tick(80);
  t.mock.timers.tick(200);
  assert.equal(h.win.bounds.x, snap.x, "retracted exactly onto the docked rect");
  assert.equal(h.visuals().at(-1).file, "mini-idle.svg");
});

test("a docked pet follows the state it is projected into", t => {
  const h = harness(t, theme());
  release(h, 900);
  settle(t);
  // A mini state is held for its minimum display time before the next one replaces it.
  t.mock.timers.tick(500);
  h.sync({ states: new Map([[h.pet.id, "notification"]]) });
  assert.equal(h.visuals().at(-1).file, "mini-alert.svg");
  t.mock.timers.tick(500);
  h.sync({ states: new Map([[h.pet.id, "working"]]) });
  assert.equal(h.visuals().at(-1).file, "mini-working.svg");
});

test("switching to a theme without mini artwork leaves the corner", t => {
  const h = harness(t, theme());
  release(h, 900);
  settle(t);
  assert.equal(h.modes().at(-1)[0], true);

  h.setTheme(theme({ miniMode: { supported: false, states: {}, glyphFlips: {} } }));
  t.mock.timers.tick(miniGeometry.JUMP_DURATION_MS + miniGeometry.FRAME_MS);
  assert.deepEqual(h.modes().at(-1), [false], "the pet leaves instead of keeping a pose that theme cannot draw");
  assert.equal(h.visuals().at(-1).file, "idle.svg");
});

test("the half of a docked pet that crosses onto the neighbouring display is clipped away", t => {
  const h = harness(t, theme(), { displays: [DISPLAY, SECOND_DISPLAY] });
  release(h, 900);
  settle(t);
  const clip = h.clips().at(-1);
  assert.equal(clip.edge, "right");
  assert.equal(clip.fraction, (1512 - h.win.bounds.x) / h.win.bounds.width);
});

test("a pet that is only resized or re-pinned while docked keeps its docked rect", t => {
  const h = harness(t, theme());
  release(h, 900);
  settle(t);
  const docked = { ...h.win.bounds };
  h.sync({ alwaysOnTop: false });
  assert.deepEqual(h.win.bounds, docked);
  h.runtime.dispose();
});
