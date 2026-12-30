"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createCompanionPetRuntime } = require("../src/companion-pet-runtime");

const DISPLAY = {
  id: 1,
  bounds: { x: 0, y: 0, width: 1512, height: 982 },
  workArea: { x: 0, y: 33, width: 1512, height: 848 },
  scaleFactor: 1,
};

function harness(themeObject) {
  const sent = [];
  let cursor = { x: -5000, y: -5000 };
  const screen = {
    getAllDisplays: () => [DISPLAY],
    getDisplayMatching: () => DISPLAY,
    getPrimaryDisplay: () => DISPLAY,
    getCursorScreenPoint: () => cursor,
    on() {},
    removeListener() {},
  };
  const wins = [];
  class FakeWindow {
    constructor(options) {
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
    on(event, callback) { this.handlers[event] = callback; }
    getBounds() { return { ...this.bounds }; }
    setBounds(bounds) { this.bounds = { ...bounds }; }
    setTitle() {}
    setIgnoreMouseEvents() {}
    setOpacity() {}
    setAlwaysOnTop() {}
    isDestroyed() { return this.destroyed; }
    showInactive() {}
    loadFile() { return Promise.resolve(); }
    destroy() { this.destroyed = true; }
  }
  const intervals = [];
  const timers = {
    setInterval: (fn, ms) => { const id = setInterval(fn, ms); intervals.push(ms); if (id.unref) id.unref(); return id; },
    clearInterval: id => clearInterval(id),
    setTimeout: (fn, ms) => { const id = setTimeout(fn, ms); if (id.unref) id.unref(); return id; },
    clearTimeout: id => clearTimeout(id),
  };
  const runtime = createCompanionPetRuntime({
    BrowserWindow: FakeWindow,
    ipcMain: { on() {}, removeListener() {} },
    screen,
    Menu: { buildFromTemplate: () => ({ popup() {} }) },
    popupMenu: () => true,
    sizes: { S: { width: 200, height: 200 }, M: { width: 280, height: 280 }, L: { width: 380, height: 380 } },
    getMainBounds: () => ({ x: 400, y: 200, width: 280, height: 280 }),
    savePosition() {},
    hidePet() {},
    openManagement() {},
    t: key => key,
    loader: { loadTheme: () => themeObject, createThemeContext: () => ({ resolveAssetPath: file => `/tmp/${file}` }) },
    platform: "darwin",
    timers,
    onShown() {},
    onGeometryChanged() {},
  });
  const pet = {
    id: "aaaa1111", name: "Probe", visible: true, theme: "probe", variant: "default", size: "M",
    outfit: "none", tint: "none", accessory: "none", mouthAccessory: "none",
    x: 400, y: 200, positionSaved: true, positionDisplay: null,
  };
  runtime.sync(
    { version: 1, enabled: true, pets: [pet], assignments: {} },
    { hidden: false, dark: false, allowEdgePinning: false, alwaysOnTop: true, lowPowerIdleMode: false, states: new Map([[pet.id, "idle"]]) },
  );
  const win = wins.at(-1);
  win.handlers["did-finish-load"]();
  return {
    runtime, win, sent, intervals,
    setCursor: point => { cursor = point; },
    visuals: () => sent.filter(m => m.channel === "companion:visual").map(m => m.args[0]),
    eyes: () => sent.filter(m => m.channel === "companion:eye"),
  };
}

function theme(extra = {}) {
  return {
    _id: "probe",
    viewBox: { x: 0, y: 0, width: 45, height: 45 },
    layout: { contentBox: { x: 0, y: 0, width: 45, height: 45 } },
    hitBoxes: { default: { x: 0, y: 0, width: 45, height: 45 } },
    states: { idle: ["idle.svg"] },
    ...extra,
  };
}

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

test("a companion pet asks for the document channel when its theme tracks eyes", () => {
  const h = harness(theme({ eyeTracking: EYE_TRACKING }));
  const visual = h.visuals().at(-1);
  assert.equal(visual.object, true, "the eyes live inside the artwork document");
  assert.deepEqual(visual.eye.ids, { eyes: "eyes-js", body: "body-js", shadow: "shadow-js" });
  assert.equal(visual.eye.maxOffset, 3);
  h.runtime.dispose();
});

test("a theme without eye tracking keeps the image channel and sends no eye config", () => {
  const h = harness(theme());
  const visual = h.visuals().at(-1);
  assert.equal(visual.object, false);
  assert.equal(visual.eye, undefined);
  h.runtime.dispose();
});

test("the runtime polls the cursor for eyes and the sleep sequence", () => {
  const h = harness(theme({ eyeTracking: EYE_TRACKING }));
  assert.ok(h.intervals.includes(80), "eye tracking polls every 80ms");
  assert.ok(h.intervals.includes(1000), "the sleep sequence polls every second");
  h.runtime.dispose();
});

test("a companion pet without eye tracking still reports its visual", () => {
  const h = harness(theme());
  assert.ok(h.visuals().length > 0);
  assert.equal(h.eyes().length, 0);
  h.runtime.dispose();
});
