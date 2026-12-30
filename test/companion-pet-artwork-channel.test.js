"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createCompanionPetRuntime } = require("../src/companion-pet-runtime");

// A minimal theme the runtime can render: one idle SVG, plus whatever the test varies.
function theme(extra = {}) {
  return {
    _id: "probe",
    viewBox: { x: 0, y: 0, width: 192, height: 208 },
    layout: { contentBox: { x: 0, y: 0, width: 192, height: 208 } },
    hitBoxes: { default: { x: 0, y: 0, width: 192, height: 208 } },
    states: { idle: ["idle.svg"] },
    ...extra,
  };
}

function loaderFor(themeObject) {
  return {
    loadTheme: () => themeObject,
    createThemeContext: () => ({ resolveAssetPath: file => `/tmp/${file}` }),
  };
}

function runtimeWith(themeObject) {
  const sent = [];
  const display = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1512, height: 982 },
    workArea: { x: 0, y: 33, width: 1512, height: 848 },
    scaleFactor: 1,
  };
  const screen = {
    getAllDisplays: () => [display],
    getDisplayMatching: () => display,
    getPrimaryDisplay: () => display,
    getCursorScreenPoint: () => ({ x: -5000, y: -5000 }),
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
        send: (channel, payload) => sent.push({ channel, payload }),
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
    loader: loaderFor(themeObject),
    platform: "darwin",
    onShown() {},
    onGeometryChanged() {},
  });
  const pet = {
    id: "aaaa1111", name: "Probe", visible: true, theme: "probe", variant: "default", size: "M",
    x: 400, y: 200, positionSaved: true, positionDisplay: null,
  };
  runtime.sync(
    { version: 1, enabled: true, pets: [pet], assignments: {} },
    { hidden: false, dark: false, allowEdgePinning: false, alwaysOnTop: true, lowPowerIdleMode: false, states: new Map([[pet.id, "idle"]]) },
  );
  const win = wins.at(-1);
  win.handlers["did-finish-load"]();
  const visual = sent.filter(m => m.channel === "companion:visual").at(-1);
  // The runtime polls the cursor and the sleep sequence; without this the test process never exits.
  runtime.dispose();
  return { visual: visual && visual.payload, win, sent };
}

test("companion pet uses the document channel when a theme forces it", () => {
  const { visual } = runtimeWith(theme({ rendering: { svgChannel: "object" } }));
  assert.equal(visual.object, true, "an imported Codex pet only animates inside a live SVG document");
});

test("companion pet leaves a theme without the flag on the image channel", () => {
  const { visual } = runtimeWith(theme());
  assert.equal(visual.object, false);
});

test("companion pet ignores the forced channel for non-SVG artwork", () => {
  const { visual } = runtimeWith(theme({
    rendering: { svgChannel: "object" },
    states: { idle: ["idle.apng"] },
  }));
  assert.equal(visual.object, false, "only SVG can be document-backed");
});
