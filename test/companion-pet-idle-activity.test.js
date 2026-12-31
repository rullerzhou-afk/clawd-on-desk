"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createCompanionPetRuntime } = require("../src/companion-pet-runtime");

const SIZE = { width: 280, height: 280 };
const WORK_AREA = { x: 0, y: 33, width: 1512, height: 848 };
const DISPLAY = { id: 1, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: WORK_AREA, scaleFactor: 1 };

// A theme with the state set the main pet's idle activity mode picks from: the resting machinery
// and the alert states are excluded by the controller itself, so only these stay eligible.
function theme(extra = {}) {
  return {
    _id: "probe",
    viewBox: { x: 0, y: 0, width: 45, height: 45 },
    layout: {
      contentBox: { x: 0, y: 0, width: 45, height: 45 },
      centerX: 22.5, baselineY: 45, centerXRatio: 0.5, visibleHeightRatio: 0.58, baselineBottomRatio: 0.05,
    },
    hitBoxes: { default: { x: 0, y: 0, width: 45, height: 45 } },
    states: {
      idle: ["idle.svg"],
      thinking: ["thinking.svg"],
      working: ["working.svg"],
      attention: ["attention.svg"],
      error: ["error.svg"],
      notification: ["notification.svg"],
      dizzy: ["dizzy.svg"],
    },
    timings: { autoReturn: { attention: 4000, working: 1000 }, mouseIdleTimeout: 20000, mouseSleepTimeout: 60000 },
    ...extra,
  };
}

function harness(t, themeObject) {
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
    click: payload => ipcMain.emit("companion:click", event, payload),
    setCursor: point => { cursor = point; },
    visuals: () => sent.filter(m => m.channel === "companion:visual").map(m => m.args[0]),
  };
}

// Advances the mocked clock in poll-sized steps: one large tick would let the mocked timers fire
// without the clock moving between them.
function advance(t, ms, step = 1000) {
  for (let elapsed = 0; elapsed < ms; elapsed += step) t.mock.timers.tick(step);
}

// The switch is off by default, so a pet must never play a beat unless it was turned on.
test("a companion pet plays no idle activity while the main pet's switch is off", t => {
  const h = harness(t, theme());
  advance(t, 60000);
  assert.deepEqual([...new Set(h.visuals().map(v => v.file))], ["idle.svg"]);
});

test("with the switch on, an idle pet plays a beat from its theme's state set and returns to rest", t => {
  const h = harness(t, theme());
  h.sync({ idleActivities: true, idleActivityFrequency: "high" });
  // The high frequency's first delay is 12-18s, so a beat lands inside this window.
  let beat = null;
  for (let i = 0; i < 25 && !beat; i++) {
    advance(t, 1000);
    const visual = h.visuals().at(-1);
    if (visual.file !== "idle.svg") beat = visual;
  }
  assert.ok(beat, "a beat played");
  assert.ok(["thinking.svg", "working.svg", "attention.svg"].includes(beat.file), `played ${beat.file}`);
  assert.equal(beat.state, "idle", "the logical state stays idle while the artwork changes");
  advance(t, 9000);
  assert.equal(h.visuals().at(-1).file, "idle.svg", "the beat returns the pet to rest");
});

test("the excluded states are never played as an idle activity", t => {
  const h = harness(t, theme());
  h.sync({ idleActivities: true, idleActivityFrequency: "high" });
  const played = new Set();
  for (let i = 0; i < 40; i++) {
    advance(t, 4000);
    for (const visual of h.visuals()) played.add(visual.file);
  }
  for (const file of ["error.svg", "notification.svg", "dizzy.svg", "idle.svg"]) {
    assert.ok(!played.has(file) || file === "idle.svg", `${file} must never be an idle activity`);
  }
  assert.ok(played.has("thinking.svg") || played.has("working.svg") || played.has("attention.svg"));
});

test("real work ends a beat at once instead of letting it linger", t => {
  const h = harness(t, theme());
  h.sync({ idleActivities: true, idleActivityFrequency: "high" });
  let playing = false;
  for (let i = 0; i < 25 && !playing; i++) {
    advance(t, 1000);
    playing = h.visuals().at(-1).file !== "idle.svg";
  }
  assert.ok(playing, "a beat was playing");
  h.sync({ states: new Map([[h.pet.id, "working"]]) });
  assert.equal(h.visuals().at(-1).file, "working.svg");
  advance(t, 30000);
  assert.equal(h.visuals().at(-1).file, "working.svg", "the real state keeps the artwork");
});

test("a beat never starts on top of a reaction", t => {
  const h = harness(t, theme({ reactions: { annoyed: { file: "annoyed.svg" } } }));
  h.sync({ idleActivities: true, idleActivityFrequency: "high" });
  h.click({ kind: "double", side: "left" });
  assert.equal(h.visuals().at(-1).file, "annoyed.svg");
  // The reaction owns the artwork for its own duration; no beat may replace it.
  advance(t, 3000);
  assert.equal(h.visuals().at(-1).file, "annoyed.svg");
});

test("turning the switch off stops a beat that is already playing", t => {
  const h = harness(t, theme());
  h.sync({ idleActivities: true, idleActivityFrequency: "high" });
  let playing = false;
  for (let i = 0; i < 25 && !playing; i++) {
    advance(t, 1000);
    playing = h.visuals().at(-1).file !== "idle.svg";
  }
  assert.ok(playing, "a beat was playing");
  h.sync({ idleActivities: false });
  assert.equal(h.visuals().at(-1).file, "idle.svg");
});

test("a theme whose only eligible state is idle never starts a beat", t => {
  const h = harness(t, theme({ states: { idle: ["idle.svg"], error: ["error.svg"] } }));
  h.sync({ idleActivities: true, idleActivityFrequency: "high" });
  advance(t, 60000);
  assert.deepEqual([...new Set(h.visuals().map(v => v.file))], ["idle.svg"]);
});

test("nudging the mouse now and then still earns a beat", t => {
  const h = harness(t, theme());
  h.sync({ idleActivities: true, idleActivityFrequency: "high" });
  // The main pet only re-arms the idle activity clock on a real idle entry, so a cursor move
  // must not restart the first delay; otherwise a user who keeps the mouse alive never sees one.
  let beat = null;
  for (let i = 0; i < 25 && !beat; i++) {
    h.setCursor({ x: 100 + i, y: 100 });
    advance(t, 1000);
    const visual = h.visuals().at(-1);
    if (visual.file !== "idle.svg") beat = visual;
  }
  assert.ok(beat, "a beat played despite the cursor moving");
  assert.ok(["thinking.svg", "working.svg", "attention.svg"].includes(beat.file), `played ${beat.file}`);
});
