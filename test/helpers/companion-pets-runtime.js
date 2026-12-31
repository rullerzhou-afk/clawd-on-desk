"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { fileURLToPath } = require("node:url");
const { createCompanionPetRuntime } = require("../../src/companion-pet-runtime");
const themeLoader = require("../../src/theme-loader");

function fixture(t, { platform = "darwin", loader, scale = 1, handsOverMenu = true, closesMenuOnHandOver = false,
  sizes = { S: { width: 200, height: 200 }, M: { width: 280, height: 280 }, L: { width: 360, height: 360 } },
  onShown, onGeometryChanged } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-companion-theme-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  themeLoader.init(path.join(__dirname, "../../src"), directory);
  // Records every interval the runtime starts and clears, and hands each call to the clock of
  // that moment, so a mocked clock is used when the test enabled one.
  const intervals = { started: [], cleared: [], periods: [], leaveIds: [] };
  const timers = {
    setInterval: (fn, ms, ...rest) => {
      const id = globalThis.setInterval(fn, ms, ...rest);
      intervals.started.push(id);
      intervals.periods.push(ms);
      if (ms === 100) intervals.leaveIds.push(id);
      return id;
    },
    clearInterval: id => { intervals.cleared.push(id); globalThis.clearInterval(id); },
  };

  const wins = [], menus = [], saved = [], hidden = [];
  // Every menu the runtime opens, with the callback that closes it. A menu opened from the
  // companion window itself also records that window.
  const popups = [];
  let management = 0;
  class Window extends EventEmitter {
    constructor(options) {
      super();
      wins.push(this);
      this.options = options;
      const { x, y, width, height } = options;
      this.bounds = { x, y, width, height };
      // Like Electron at a fractional scale, the window keeps physical pixels and reads back
      // rounded-up logical ones.
      this.physical = scale === 1 ? null : {
        x: Math.round(x * scale), y: Math.round(y * scale),
        width: Math.ceil(width * scale), height: Math.ceil(height * scale),
      };
      this.writes = [];
      this.calls = [];
      this.webContents = new EventEmitter();
      this.webContents.mainFrame = {};
      this.webContents.setWindowOpenHandler = handler => { this.openHandler = handler; };
      this.messages = [];
      this.sent = [];
      this.webContents.send = (channel, value) => {
        this.sent.push([channel, value]);
        if (channel === "companion:visual") this.messages.push(value);
      };
    }
    async loadFile(file) { this.file = file; }
    destroy() { this.destroyed = true; this.emit("closed"); }
    isDestroyed() { return !!this.destroyed; }
    getBounds() {
      if (this.physical === null) return { ...this.bounds };
      const p = this.physical;
      return { x: Math.round(p.x / scale), y: Math.round(p.y / scale),
        width: Math.ceil(p.width / scale), height: Math.ceil(p.height / scale) };
    }
    setBounds(value) {
      this.writes.push({ x: value.x, y: value.y, width: value.width, height: value.height });
      if (this.physical === null) {
        this.bounds = value;
        return;
      }
      this.physical = { x: Math.round(value.x * scale), y: Math.round(value.y * scale),
        width: Math.ceil(value.width * scale), height: Math.ceil(value.height * scale) };
    }
    setPosition(x, y) {
      if (this.physical === null) {
        Object.assign(this.bounds, { x, y });
        return;
      }
      const current = this.getBounds();
      this.setBounds({ x, y, width: current.width, height: current.height });
    }
    setTitle(value) { this.title = value; }
    setAlwaysOnTop(value) { this.top = value; }
    setOpacity(value) { this.opacity = value; this.calls.push(["setOpacity", value]); }
    setIgnoreMouseEvents(ignore, options) { this.calls.push(["setIgnoreMouseEvents", ignore, options]); }
    showInactive() { this.visible = true; this.calls.push(["showInactive"]); }
  }
  // Every window the runtime reported as shown, and how many times it reported a geometry change,
  // each with the messages the page had received by then.
  const shown = [], geometry = [];
  const screen = new EventEmitter(), ipcMain = new EventEmitter();
  const displays = [0, 1200].map((x, i) => ({ id: i, bounds: { x, y: 0, width: 1200, height: 900 },
    workArea: { x, y: 0, width: 1200, height: 850 }, scaleFactor: 1 }));
  screen.getAllDisplays = () => displays;
  screen.getDisplayMatching = b => displays[b.x + b.width / 2 < 1200 ? 0 : 1];
  const cursor = { x: -1, y: -1 };
  screen.getCursorScreenPoint = () => ({ ...cursor });
  const main = { x: 920, y: 250, width: 280, height: 280 };
  const runtime = createCompanionPetRuntime({ BrowserWindow: Window, screen, ipcMain, platform, loader, timers, sizes,
    Menu: { buildFromTemplate: items => Object.assign(items, {
      popup: ({ window, callback }) => {
        menus.push(items);
        popups.push({ menu: items, onClose: callback, window });
      },
    }) },
    popupMenu: (menu, onClose) => {
      menus.push(menu);
      popups.push({ menu, onClose });
      if (closesMenuOnHandOver) onClose();
      return handsOverMenu;
    },
    getMainBounds: () => main, savePosition: (...args) => saved.push(args), t: key => key,
    hidePet: id => hidden.push(id), openManagement: () => { management++; },
    onShown: win => { shown.push(win); onShown?.(win); },
    onGeometryChanged: () => { geometry.push(wins.map(w => [...w.messages])); onGeometryChanged?.(); } });
  t.after(() => runtime.dispose());
  const pet = { id: "00112233", visible: true, name: "Snow", size: "M", theme: "clawd", variant: "default" };
  const catalog = { enabled: true, pets: [pet], assignments: {} };
  const mouseSwitches = win => win.calls.filter(call => call[0] === "setIgnoreMouseEvents");
  const pointerMessages = win => win.sent.filter(call => call[0] === "companion:pointer").map(call => call[1]);
  return { runtime, wins, screen, ipcMain, directory, catalog, pet, main, menus, popups, saved, hidden, managed: () => management,
    displays, cursor, mouseSwitches, pointerMessages, intervals, shown, geometry,
    opacityWrites: win => win.calls.filter(call => call[0] === "setOpacity").map(call => call[1]) };
}


// The runtime also polls the cursor for eye tracking and the sleep sequence, so a test that
// means "the leave check is running" counts only the leave-check interval (100ms). The polls
// stay alive for the whole runtime, so "every interval was cleared" means every leave check.
const leaveChecks = f => f.intervals.periods.filter(ms => ms === 100).length;
const leaveStarted = f => f.intervals.started.filter(id => f.intervals.leaveIds.includes(id));
const leaveCleared = f => f.intervals.cleared.filter(id => f.intervals.leaveIds.includes(id));

test("companion windows exist only for visible pets and use a single sandboxed, non-focusing surface per pet", t => {
  const f = fixture(t);
  f.runtime.sync({ ...f.catalog, enabled: false });
  assert.equal(f.wins.length, 0);
  assert.equal(f.ipcMain.listenerCount("companion:drag"), 0);
  assert.equal(f.ipcMain.listenerCount("companion:hit"), 0);
  assert.deepEqual(f.screen.eventNames(), []);
  const pets = [f.pet, { ...f.pet, id: "11223344" }];
  const catalog = { ...f.catalog, pets };
  f.runtime.sync(catalog, { alwaysOnTop: true });
  assert.equal(f.wins.length, 2);
  const [first, second] = f.wins;
  for (const w of f.wins) {
    assert.equal(w.options.type, "panel");
    assert.equal(w.options.roundedCorners, false);
    assert.equal(w.options.frame, false);
    assert.equal(w.options.transparent, true);
    assert.equal(w.options.focusable, false);
    assert.equal(w.options.skipTaskbar, true);
    assert.equal(w.options.alwaysOnTop, true);
    assert.equal(w.options.webPreferences.sandbox, true);
    assert.equal(w.options.webPreferences.nodeIntegration, false);
    w.webContents.emit("did-finish-load");
    assert.ok(w.visible);
  }
  assert.ok(first.bounds.x + first.bounds.width <= f.main.x);
  assert.ok(second.bounds.x + second.bounds.width <= first.bounds.x);
  f.runtime.sync({ ...catalog, pets: [{ ...f.pet, name: "Cloud", size: "S" }, { ...pets[1], visible: false }] });
  assert.equal(first.title, "Cloud");
  assert.equal(first.bounds.width, 200);
  assert.equal(first.top, false);
  assert.ok(second.destroyed);
  first.webContents.emit("context-menu");
  assert.deepEqual(f.menus[0].map(x => x.label), ["Cloud", "companionManageInSettings", "companionHide"]);
  f.menus[0][1].click();
  f.menus[0][2].click();
  assert.deepEqual(f.hidden, [f.pet.id]);
  assert.equal(f.managed(), 1);
  f.runtime.sync(catalog, { hidden: true });
  assert.ok(first.destroyed);
  assert.equal(f.ipcMain.listenerCount("companion:drag"), 0);
  assert.equal(f.ipcMain.listenerCount("companion:hit"), 0);
  f.runtime.sync(catalog);
  f.runtime.dispose();
  assert.ok(f.wins.every(w => w.destroyed));
  assert.deepEqual(f.screen.eventNames(), []);
});

test("drag release clamps the companion onto the chosen monitor and saves its display snapshot exactly once", t => {
  const f = fixture(t);
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  const event = { sender: w.webContents, senderFrame: w.webContents.mainFrame };
  const drag = (phase, x, y, e = event) => f.ipcMain.emit("companion:drag", e, phase, { x, y });
  drag("start", 10, 10, { ...event, senderFrame: {} });
  drag("end", 3000, 900);
  assert.deepEqual(f.saved, []);
  drag("start", 10, 10);
  drag("move", 3000, 900);
  assert.deepEqual(f.saved, []);
  drag("end", 3000, 900);
  assert.equal(f.saved.length, 1);
  const [id, position] = f.saved[0];
  assert.equal(id, f.pet.id);
  assert.equal(position.positionSaved, true);
  assert.equal(position.positionDisplay.id, 1);
  assert.deepEqual([position.x, position.y], [2120, 570]);
  f.runtime.sync({ ...f.catalog, enabled: false });
  f.runtime.sync({ ...f.catalog, pets: [{ ...f.pet, ...position }] });
  assert.deepEqual(f.wins[1].bounds, w.bounds);
});

test("companion renders theme-specific assets, freezes quiet states and avoids repeated identical IPC", t => {
  const f = fixture(t);
  const show = (state, pet = f.pet) => f.runtime.sync({ ...f.catalog, pets: [pet] },
    { states: { [pet.id]: state }, lowPowerIdleMode: true });
  show("idle");
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  const visual = () => w.messages.at(-1);
  assert.equal(visual().paused, true);
  assert.match(visual().url, /clawd-idle/);
  show("idle");
  assert.equal(w.messages.length, 1);
  show("happy");
  assert.match(visual().url, /clawd-happy/);
  assert.equal(visual().paused, false);
  show("notification");
  assert.match(visual().url, /clawd-notification/);
  show("executing");
  assert.match(visual().url, /clawd-working/);
  show("working", { ...f.pet, theme: "cloudling" });
  assert.equal(visual().object, true, "trusted built-in working script");
  assert.ok(fs.statSync(fileURLToPath(visual().url)).isFile());
  show("idle", { ...f.pet, theme: "cloudling" });
  assert.equal(visual().object, false, "idle has no eye-tracking runtime");
  show("sleeping", { ...f.pet, theme: "calico" });
  assert.ok(fs.statSync(fileURLToPath(visual().url)).isFile());
  assert.equal(visual().paused, true);
});

test("removing the selected external theme immediately falls back to the built-in Clawd assets", t => {
  const f = fixture(t);
  const themeDir = path.join(f.directory, "themes", "sample");
  fs.cpSync(path.join(__dirname, "../../themes/cloudling"), themeDir, { recursive: true });
  f.runtime.sync({ ...f.catalog, pets: [{ ...f.pet, theme: "sample" }] });
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  assert.match(w.messages.at(-1).url, /cloudling-idle/);
  assert.equal(w.messages.at(-1).object, false);
  fs.rmSync(themeDir, { recursive: true });
  f.runtime.invalidateThemes();
  assert.match(w.messages.at(-1).url, /clawd-idle/);
});

test("PR #1434 follow-up: a new window lets clicks through its transparent area before it is shown on macOS and Windows, but not on Linux", t => {
  for (const platform of ["darwin", "win32", "linux"]) {
    const f = fixture(t, { platform });
    f.runtime.sync(f.catalog);
    const w = f.wins[0];
    w.webContents.emit("did-finish-load");
    if (platform === "linux") {
      assert.deepEqual(f.mouseSwitches(w), [], platform);
    } else {
      assert.deepEqual(f.mouseSwitches(w), [["setIgnoreMouseEvents", true, { forward: true }]], platform);
      assert.deepEqual(w.calls.map(call => call[0]), ["setIgnoreMouseEvents", "showInactive"], platform);
    }
  }
});

test("PR #1434 follow-up: companion:hit trusts only the main frame, switches once per change, keeps the mouse during a drag and survives a destroyed window", t => {
  const f = fixture(t);
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  const event = { sender: w.webContents, senderFrame: w.webContents.mainFrame };
  const hit = (inside, e = event) => f.ipcMain.emit("companion:hit", e, inside);
  assert.equal(f.mouseSwitches(w).length, 1, "ignored by default");
  hit(true, { ...event, senderFrame: {} });
  hit(true, { ...event, sender: {} });
  assert.equal(f.mouseSwitches(w).length, 1, "other frames and windows are ignored");
  hit(false);
  assert.equal(f.mouseSwitches(w).length, 1, "the default already ignores the mouse");
  hit(true);
  assert.deepEqual(f.mouseSwitches(w).at(-1), ["setIgnoreMouseEvents", false, { forward: true }]);
  hit(true);
  assert.equal(f.mouseSwitches(w).length, 2, "the same value is not sent again");
  f.ipcMain.emit("companion:drag", event, "start", { x: 10, y: 10 });
  hit(false);
  assert.equal(f.mouseSwitches(w).length, 2, "no click-through while dragging");
  f.ipcMain.emit("companion:drag", event, "end", { x: 10, y: 10 });
  hit(false);
  assert.deepEqual(f.mouseSwitches(w).at(-1), ["setIgnoreMouseEvents", true, { forward: true }]);
  assert.equal(f.mouseSwitches(w).length, 3);
  w.destroyed = true;
  hit(true);
  assert.equal(f.mouseSwitches(w).length, 3, "a destroyed window is left alone");
});

test("PR #1434 follow-up: companion:hit does nothing on Linux", t => {
  const f = fixture(t, { platform: "linux" });
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  f.ipcMain.emit("companion:hit", { sender: w.webContents, senderFrame: w.webContents.mainFrame }, true);
  f.ipcMain.emit("companion:hit", { sender: w.webContents, senderFrame: w.webContents.mainFrame }, false);
  assert.deepEqual(f.mouseSwitches(w), []);
});

test("PR #1434 follow-up: Linux visuals carry no body rectangle so the whole window stays draggable, macOS visuals do", t => {
  for (const [platform, hasBody] of [["linux", false], ["darwin", true]]) {
    const f = fixture(t, { platform });
    f.runtime.sync(f.catalog);
    const w = f.wins[0];
    w.webContents.emit("did-finish-load");
    assert.equal(w.messages.at(-1).body !== undefined, hasBody, platform);
    f.runtime.sync(f.catalog, { states: { [f.pet.id]: "happy" } });
    assert.equal(w.messages.at(-1).body !== undefined, hasBody, platform + " after a state change");
  }
});

function assertBodyInsideWindow(body, label) {
  assert.ok(body, label + ": body rectangle");
  for (const edge of ["left", "top", "right", "bottom"]) {
    assert.ok(Number.isFinite(body[edge]) && body[edge] >= 0 && body[edge] <= 1, `${label}: ${edge}=${body[edge]} inside the window`);
  }
  assert.ok(body.right > body.left && body.bottom > body.top, label + ": not empty");
  assert.ok((body.right - body.left) * (body.bottom - body.top) < 1, label + ": smaller than the window");
}

test("PR #1434 follow-up: every built-in theme reports a body rectangle inside the window for fallback, sleeping and wide-hitbox visuals", t => {
  const f = fixture(t);
  const states = ["idle", "happy", "thinking", "juggling", "executing", "working", "sleeping", "notification"];
  for (const theme of ["clawd", "calico", "cloudling"]) {
    const pet = { ...f.pet, theme };
    for (const state of states) {
      f.runtime.sync({ ...f.catalog, pets: [pet] }, { states: { [pet.id]: state } });
      const w = f.wins[0];
      w.webContents.emit("did-finish-load");
      const visual = w.messages.at(-1);
      assertBodyInsideWindow(visual.body, `${theme} ${state}`);
      if (state === "happy") assert.match(visual.url, /happy|attention/, `${theme}: happy falls back to attention`);
      if (state === "executing") assert.match(visual.url, /typing/, `${theme}: executing falls back to working`);
      if (state === "sleeping") assert.match(visual.url, /sleeping/, `${theme}: sleeping artwork`);
    }
  }
  const pet = f.pet;
  const bodyFor = state => {
    f.runtime.sync({ ...f.catalog, pets: [pet] }, { states: { [pet.id]: state } });
    return f.wins[0].messages.at(-1).body;
  };
  const idle = bodyFor("idle");
  const wide = bodyFor("notification");
  const typing = bodyFor("working");
  assert.ok(wide.right - wide.left > idle.right - idle.left, "clawd: the wide notification hitbox is wider than the default one");
  assert.ok(typing.top < idle.top && typing.bottom >= idle.bottom, "clawd: the typing file has its own taller hitbox");
});

test("PR #1434 follow-up: themes without their own thinking and juggling artwork use the working body rectangle", t => {
  const noSideStates = { ...themeLoader, loadTheme: (id, opts) => {
    const theme = themeLoader.loadTheme(id, opts);
    const missing = { files: [], fallbackTo: null };
    return { ...theme, states: { ...theme.states, thinking: [], juggling: [] },
      _stateBindings: { ...theme._stateBindings, thinking: missing, juggling: missing } };
  } };
  const f = fixture(t, { loader: noSideStates });
  for (const state of ["thinking", "juggling"]) {
    f.runtime.sync({ ...f.catalog }, { states: { [f.pet.id]: state } });
    const w = f.wins[0];
    w.webContents.emit("did-finish-load");
    const visual = w.messages.at(-1);
    assert.match(visual.url, /clawd-working-typing/, state);
    assertBodyInsideWindow(visual.body, state);
    assert.ok(visual.body.top < 0.4, state + ": the typing file has its own taller hitbox");
  }
});

test("PR #1434 follow-up: visuals leave out the body rectangle when the theme has no hit box", t => {
  const noHitBoxes = { ...themeLoader, loadTheme: (id, opts) => ({ ...themeLoader.loadTheme(id, opts), hitBoxes: {} }) };
  const f = fixture(t, { loader: noHitBoxes });
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  assert.match(w.messages.at(-1).url, /clawd-idle/);
  assert.equal(w.messages.at(-1).body, undefined);
});

// A theme loader whose themes cannot dock and have no drag pose, for the cases that only
// exercise clamping, the pointer and window sizes: a release past a screen edge would otherwise
// snap the pet into the corner, and a drag would swap in the theme's drag artwork.
const noDocking = { ...themeLoader, loadTheme: (id, opts) => {
  const theme = themeLoader.loadTheme(id, opts);
  return { ...theme, miniMode: { ...theme.miniMode, supported: false }, reactions: null };
} };

test("PR #1434 follow-up: a resized window gets a new visual after reclamp, drag release and edge-pin removal, while a plain move does not", t => {
  const f = fixture(t, { loader: noDocking });
  const secondScreen = { id: 1, bounds: { x: 1200, y: 0, width: 1200, height: 900 } };
  f.runtime.sync({ ...f.catalog, pets: [{ ...f.pet, x: 2120, y: 570, positionSaved: true, positionDisplay: secondScreen }] });
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  assert.deepEqual(w.bounds, { x: 2120, y: 570, width: 280, height: 280 });
  const event = { sender: w.webContents, senderFrame: w.webContents.mainFrame };
  const drag = (phase, x, y) => f.ipcMain.emit("companion:drag", event, phase, { x, y });
  let sent = w.messages.length;

  drag("start", 10, 10);
  drag("move", 110, 120);
  assert.equal(w.bounds.x, 2220);
  assert.equal(w.messages.length, sent, "moving does not resend the visual");
  drag("end", 110, 120);
  assert.equal(w.messages.length, sent, "a drag release that keeps the size does not resend the visual");

  const workArea = f.displays[1].workArea;
  workArea.width = 200;
  drag("start", 10, 10);
  drag("end", 20, 20);
  assert.equal(w.bounds.width, 200, "the drag release shrinks the window to the work area");
  assert.equal(w.messages.length, ++sent, "the drag release resends the visual");

  workArea.width = 1200;
  f.screen.emit("display-metrics-changed");
  assert.equal(w.bounds.width, 280, "reclamp restores the pet size");
  assert.equal(w.messages.length, ++sent, "reclamp resends the visual");
  f.screen.emit("display-metrics-changed");
  assert.equal(w.messages.length, sent, "reclamp without a size change does not resend the visual");

  workArea.width = 200;
  f.runtime.sync({ ...f.catalog, pets: [{ ...f.pet, x: 2120, y: 570, positionSaved: true, positionDisplay: secondScreen }] }, { allowEdgePinning: true });
  assert.equal(w.bounds.width, 280);
  assert.equal(w.messages.length, sent);
  f.runtime.sync({ ...f.catalog, pets: [{ ...f.pet, x: 2120, y: 570, positionSaved: true, positionDisplay: secondScreen }] });
  assert.equal(w.bounds.width, 200, "dropping edge pinning shrinks the window");
  assert.equal(w.messages.length, ++sent, "dropping edge pinning resends the visual");
});

test("PR #1434 follow-up: visuals carry the pointer position in window ratios, or null while the pointer is outside the window", t => {
  const f = fixture(t);
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  f.cursor.x = w.bounds.x - 1;
  f.cursor.y = w.bounds.y + 50;
  f.runtime.sync(f.catalog, { states: { [f.pet.id]: "happy" } });
  assert.equal(w.messages.at(-1).pointer, null);
  f.cursor.x = w.bounds.x + 100;
  f.runtime.sync(f.catalog, { states: { [f.pet.id]: "idle" } });
  assert.deepEqual(w.messages.at(-1).pointer, { x: 100 / 280, y: 50 / 280 });
  f.cursor.x = w.bounds.x + w.bounds.width;
  f.runtime.sync(f.catalog, { states: { [f.pet.id]: "sleeping" } });
  assert.equal(w.messages.at(-1).pointer, null, "the right edge already belongs to the next window");
});

test("PR #1434 follow-up: the body rectangle rounds outward to exact pixels for a state that falls back to working", t => {
  const f = fixture(t);
  f.runtime.sync(f.catalog, { states: { [f.pet.id]: "executing" } });
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  assert.match(w.messages.at(-1).url, /clawd-working-typing/);
  // The raw hit rect is 62.86, 71.12, 225.26, 266.
  assert.deepEqual(w.messages.at(-1).body, { left: 62 / 280, top: 71 / 280, right: 226 / 280, bottom: 266 / 280 });
});

test("PR #1434 follow-up: the body rectangle is computed with the fallback key, not the state the pet is in", t => {
  // Only "working" is drawn through the object channel here, so the key decides the rectangle.
  const theme = { states: { idle: ["a.svg"], working: ["b.svg"] }, hitBoxes: { default: { x: 0, y: 0, w: 10, h: 10 } },
    fileHitBoxes: {}, wideHitboxFiles: [], sleepingHitboxFiles: [], viewBox: { x: 0, y: 0, width: 10, height: 10 },
    eyeTracking: { enabled: true, states: ["working"] } };
  const f = fixture(t, { loader: { loadTheme: () => theme, createThemeContext: () => ({ resolveAssetPath: file => file }) } });
  f.runtime.sync(f.catalog, { states: { [f.pet.id]: "thinking" } });
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  assert.match(w.messages.at(-1).url, /b\.svg$/);
  assert.deepEqual(w.messages.at(-1).body, { left: 84 / 280, top: 0, right: 1, bottom: 1 });
});

test("PR #1434 follow-up: a window that only moved tells the page where the pointer is, after a drag release, reclamp and dropping edge pinning", t => {
  const f = fixture(t, { loader: noDocking });
  const secondScreen = { id: 1, bounds: { x: 1200, y: 0, width: 1200, height: 900 } };
  const onSecondScreen = { ...f.pet, x: 2120, y: 570, positionSaved: true, positionDisplay: secondScreen };
  f.runtime.sync({ ...f.catalog, pets: [onSecondScreen] });
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  assert.deepEqual(f.pointerMessages(w), [], "loading sends the visual, which already carries the pointer");
  const visuals = w.messages.length;
  const event = { sender: w.webContents, senderFrame: w.webContents.mainFrame };
  const drag = (phase, x, y) => f.ipcMain.emit("companion:drag", event, phase, { x, y });
  Object.assign(f.cursor, { x: 2300, y: 300 });

  f.displays[1].workArea.height = 500;
  drag("start", 2300, 300);
  drag("end", 2300, 300);
  assert.deepEqual([w.bounds.x, w.bounds.y], [2120, 220], "the release clamps the window back onto the work area");
  assert.deepEqual(f.pointerMessages(w), [{ x: 180 / 280, y: 80 / 280 }], "judged against the final bounds");

  f.displays[1].workArea.height = 400;
  f.screen.emit("display-metrics-changed");
  assert.deepEqual([w.bounds.x, w.bounds.y], [2120, 120]);
  assert.deepEqual(f.pointerMessages(w).at(-1), { x: 180 / 280, y: 180 / 280 }, "reclamp moves only");

  drag("end", 2300, 300);
  assert.equal(f.pointerMessages(w).length, 3, "a release without a press still tells the page");

  f.runtime.sync({ ...f.catalog, pets: [onSecondScreen] }, { allowEdgePinning: true });
  drag("start", 2300, 300);
  drag("end", 2370, 300);
  assert.deepEqual([w.bounds.x, w.bounds.y], [2190, 120], "edge pinning lets the release stay against the edge");
  assert.equal(f.pointerMessages(w).length, 4);
  f.runtime.sync({ ...f.catalog, pets: [onSecondScreen] });
  assert.deepEqual([w.bounds.x, w.bounds.y], [2120, 120], "dropping edge pinning pulls the window back");
  assert.equal(f.pointerMessages(w).length, 5, "dropping edge pinning moves only");
  assert.equal(w.messages.length, visuals, "none of these resized the window, so no visual was resent");
});

test("PR #1434 follow-up: a size change that clamps to the same pixels still tells the page where the pointer is", t => {
  const f = fixture(t);
  const secondScreen = { id: 1, bounds: { x: 1200, y: 0, width: 1200, height: 900 } };
  Object.assign(f.displays[1].workArea, { width: 200, height: 200 });
  const onSecondScreen = { ...f.pet, x: 2120, y: 570, positionSaved: true, positionDisplay: secondScreen };
  f.runtime.sync({ ...f.catalog, pets: [onSecondScreen] });
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  assert.deepEqual([w.bounds.x, w.bounds.y, w.bounds.width, w.bounds.height], [1200, 0, 200, 200]);
  Object.assign(f.cursor, { x: 1300, y: 100 });
  const visuals = w.messages.length;

  f.runtime.sync({ ...f.catalog, pets: [{ ...onSecondScreen, size: "L" }] });
  assert.deepEqual([w.bounds.width, w.bounds.height], [200, 200], "L clamps to the same pixels as M on this work area");
  assert.equal(w.messages.length, visuals, "no new visual");
  assert.deepEqual(f.pointerMessages(w), [{ x: 0.5, y: 0.5 }], "judged against the bounds after the size change");
});

test("PR #1434 follow-up: a non-square window carries the body rectangle where object-fit: contain actually draws the artwork", t => {
  const f = fixture(t);
  const secondScreen = { id: 1, bounds: { x: 1200, y: 0, width: 1200, height: 900 } };
  f.runtime.sync({ ...f.catalog, pets: [{ ...f.pet, x: 2120, y: 570, positionSaved: true, positionDisplay: secondScreen }] });
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  const bodyInPixels = () => {
    const { width, height } = w.bounds;
    const body = w.messages.at(-1).body;
    return body && [body.left * width, body.top * height, body.right * width, body.bottom * height];
  };
  assert.deepEqual(bodyInPixels(), [70, 168, 210, 266], "280x280: the same as getHitRectScreen");
  for (const [width, height, expected] of [
    [200, 280, [50, 151, 150, 221]],
    [206, 208, [52, 124, 154, 197]],
  ]) {
    Object.assign(f.displays[1].workArea, { width, height });
    f.screen.emit("display-metrics-changed");
    assert.deepEqual([w.bounds.width, w.bounds.height], [width, height]);
    assert.deepEqual(bodyInPixels(), expected, `${width}x${height}: the hit box follows the letterboxed artwork`);
  }
});

const SCALED_PET = { S: { width: 206, height: 208 }, M: { width: 206, height: 208 }, L: { width: 206, height: 208 } };

// Every one of these window writes carries this size.
function assertWrittenSize(writes, width, height, label) {
  assert.ok(writes.length > 0, label + ": the window was written");
  for (const b of writes) {
    assert.deepEqual([b.width, b.height], [width, height], `${label}: a write of ${b.width}x${b.height}`);
  }
}

test("PR #1434 follow-up: a companion keeps its size while being dragged, and across drags, at a fractional Windows scale", t => {
  const f = fixture(t, { platform: "win32", scale: 1.25, sizes: SCALED_PET, loader: noDocking });
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  const before = w.getBounds();
  assert.deepEqual([before.width, before.height], [207, 208], "Electron reads the 206x208 window back a little larger");
  w.webContents.emit("did-finish-load");
  const visuals = w.messages.length;
  assert.equal(visuals, 1, "the page got its first visual");
  const event = { sender: w.webContents, senderFrame: w.webContents.mainFrame };
  const drag = (phase, x, y) => f.ipcMain.emit("companion:drag", event, phase, { x, y });
  // Each drag starts 50 further along and releases another 50 to the right and down.
  const shift = 50;
  for (let round = 0; round < 3; round++) {
    drag("start", 100 + round * shift, 100);
    for (let i = 1; i <= 50; i++) drag("move", 100 + round * shift + i, 100 + i);
    drag("end", 100 + (round + 1) * shift, 100 + shift);
  }
  assert.equal(w.writes.length, 3 * 51, "every move and release writes the window");
  assertWrittenSize(w.writes, 206, 208, "drag");
  assert.equal(w.messages.length, visuals, "a drag that keeps the size does not resend the visual");
  const after = w.getBounds();
  assert.deepEqual([after.width, after.height], [before.width, before.height], "the window reads back the same size as before the first drag");
  assert.deepEqual([after.x, after.y], [before.x + 3 * shift, before.y + 3 * shift], "and it moved by what the three drags displaced");
});

test("PR #1434 follow-up: a companion keeps its size when edge pinning is switched off repeatedly, at a fractional Windows scale", t => {
  const f = fixture(t, { platform: "win32", scale: 1.25, sizes: SCALED_PET });
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  const before = w.getBounds();
  for (let round = 0; round < 3; round++) {
    f.runtime.sync(f.catalog, { allowEdgePinning: true });
    f.runtime.sync(f.catalog);
  }
  assert.equal(w.writes.length, 3, "dropping edge pinning writes the window once per round");
  assertWrittenSize(w.writes, 206, 208, "dropping edge pinning");
  assert.deepEqual(w.getBounds(), before);
});

test("PR #1434 follow-up: after a drag shrank a companion and a reclamp restored it, the next drag keeps the restored size", t => {
  const f = fixture(t);
  const secondScreen = { id: 1, bounds: { x: 1200, y: 0, width: 1200, height: 900 } };
  f.runtime.sync({ ...f.catalog, pets: [{ ...f.pet, x: 2120, y: 570, positionSaved: true, positionDisplay: secondScreen }] });
  const w = f.wins[0];
  const event = { sender: w.webContents, senderFrame: w.webContents.mainFrame };
  const drag = (phase, x, y) => f.ipcMain.emit("companion:drag", event, phase, { x, y });
  f.displays[1].workArea.width = 200;
  drag("start", 10, 10);
  drag("end", 20, 20);
  assert.equal(w.getBounds().width, 200, "the drag release shrinks the window to the work area");
  f.displays[1].workArea.width = 1200;
  f.screen.emit("display-metrics-changed");
  assert.equal(w.getBounds().width, 280, "reclamp restores the pet size");
  drag("start", 30, 30);
  drag("move", 40, 40);
  assert.deepEqual([w.getBounds().width, w.getBounds().height], [280, 280], "a later drag writes the restored size");
  assert.deepEqual([w.writes.at(-1).width, w.writes.at(-1).height], [280, 280]);
});

test("PR #1434 follow-up: a drag after the size setting changed writes the new size", t => {
  const f = fixture(t);
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  assert.deepEqual([w.getBounds().width, w.getBounds().height], [280, 280], "size M");
  f.runtime.sync({ ...f.catalog, pets: [{ ...f.pet, size: "L" }] });
  assert.deepEqual([w.getBounds().width, w.getBounds().height], [360, 360], "size L");
  const event = { sender: w.webContents, senderFrame: w.webContents.mainFrame };
  const drag = (phase, x, y) => f.ipcMain.emit("companion:drag", event, phase, { x, y });
  const written = w.writes.length;
  drag("start", 10, 10);
  for (let i = 1; i <= 3; i++) drag("move", 10 + i, 10 + i);
  drag("end", 13, 13);
  const duringDrag = w.writes.slice(written);
  assert.equal(duringDrag.length, 4, "three moves and the release");
  assertWrittenSize(w.writes, 360, 360, "drag after a size change");
  assert.deepEqual([w.getBounds().width, w.getBounds().height], [360, 360]);
});

test("PR #1434 follow-up: a drag after a release shrank the window keeps the shrunken size while moving", t => {
  const f = fixture(t);
  const secondScreen = { id: 1, bounds: { x: 1200, y: 0, width: 1200, height: 900 } };
  f.runtime.sync({ ...f.catalog, pets: [{ ...f.pet, x: 2120, y: 570, positionSaved: true, positionDisplay: secondScreen }] });
  const w = f.wins[0];
  const event = { sender: w.webContents, senderFrame: w.webContents.mainFrame };
  const drag = (phase, x, y) => f.ipcMain.emit("companion:drag", event, phase, { x, y });
  f.displays[1].workArea.width = 200;
  drag("start", 10, 10);
  drag("end", 20, 20);
  assert.deepEqual([w.getBounds().width, w.getBounds().height], [200, 280], "the release shrinks the window to the work area");

  const written = w.writes.length;
  drag("start", 30, 30);
  for (let i = 1; i <= 3; i++) drag("move", 30 + i, 30 + i);
  drag("end", 33, 33);
  const secondDrag = w.writes.slice(written);
  assert.equal(secondDrag.length, 4, "three moves and the release");
  for (const b of secondDrag) {
    assert.deepEqual([b.width, b.height], [200, 280], `a write of ${b.width}x${b.height} during the second drag`);
  }
  assert.deepEqual([w.getBounds().width, w.getBounds().height], [200, 280]);
});

function petOnSecondScreen(f) {
  const secondScreen = { id: 1, bounds: { x: 1200, y: 0, width: 1200, height: 900 } };
  f.runtime.sync({ ...f.catalog, pets: [{ ...f.pet, x: 2120, y: 570, positionSaved: true, positionDisplay: secondScreen }] });
  const w = f.wins[0];
  const event = { sender: w.webContents, senderFrame: w.webContents.mainFrame };
  return { w, drag: (phase, x, y) => f.ipcMain.emit("companion:drag", event, phase, { x, y }) };
}

test("PR #1434 follow-up: a reclamp that shrinks the work area during a drag makes the later moves and the release use the shrunken size", t => {
  const f = fixture(t);
  const { w, drag } = petOnSecondScreen(f);
  drag("start", 10, 10);
  f.displays[1].workArea.width = 200;
  f.screen.emit("display-metrics-changed");
  assert.deepEqual([w.getBounds().width, w.getBounds().height], [200, 280], "the reclamp shrinks the window");
  const reclamped = w.writes.length;
  for (let i = 1; i <= 3; i++) drag("move", 10 + i, 10 + i);
  drag("end", 13, 13);
  assertWrittenSize(w.writes.slice(reclamped), 200, 280, "after the reclamp");
  assert.deepEqual([w.getBounds().width, w.getBounds().height], [200, 280]);
});

test("PR #1434 follow-up: a reclamp that grows the work area during a drag makes the later moves and the release keep the restored size", t => {
  const f = fixture(t);
  f.displays[1].workArea.width = 200;
  const { w, drag } = petOnSecondScreen(f);
  assert.deepEqual([w.getBounds().width, w.getBounds().height], [200, 280], "the window opens shrunk to the work area");
  drag("start", 10, 10);
  f.displays[1].workArea.width = 1200;
  f.screen.emit("display-metrics-changed");
  assert.deepEqual([w.getBounds().width, w.getBounds().height], [280, 280], "the reclamp restores the pet size");
  const reclamped = w.writes.length;
  for (let i = 1; i <= 3; i++) drag("move", 10 + i, 10 + i);
  drag("end", 13, 13);
  assertWrittenSize(w.writes.slice(reclamped), 280, 280, "after the reclamp");
  assert.deepEqual([w.getBounds().width, w.getBounds().height], [280, 280], "still the pet size after the release");
});

test("PR #1434 follow-up: a size change during a drag makes the later moves and the release use the new size", t => {
  const f = fixture(t);
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  const event = { sender: w.webContents, senderFrame: w.webContents.mainFrame };
  const drag = (phase, x, y) => f.ipcMain.emit("companion:drag", event, phase, { x, y });
  drag("start", 10, 10);
  f.runtime.sync({ ...f.catalog, pets: [{ ...f.pet, size: "L" }] });
  assert.deepEqual([w.getBounds().width, w.getBounds().height], [360, 360], "the size change enlarges the window");
  const resized = w.writes.length;
  for (let i = 1; i <= 3; i++) drag("move", 10 + i, 10 + i);
  drag("end", 13, 13);
  assertWrittenSize(w.writes.slice(resized), 360, 360, "after the size change");
  assert.deepEqual([w.getBounds().width, w.getBounds().height], [360, 360], "still the new size after the release");
});

test("PR #1434 follow-up: a reloaded page starts with the window ignoring the mouse again, in the native window and in the cache", t => {
  const f = fixture(t);
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  const hit = inside => f.ipcMain.emit("companion:hit", { sender: w.webContents, senderFrame: w.webContents.mainFrame }, inside);
  const switches = () => f.mouseSwitches(w).map(call => call[1]);
  w.webContents.emit("did-finish-load");
  assert.deepEqual(switches(), [true]);
  w.webContents.emit("did-finish-load");
  assert.deepEqual(switches(), [true, true], "the native state is set again even though the cache already says ignored");
  hit(true);
  assert.deepEqual(switches(), [true, true, false]);
  w.webContents.emit("did-finish-load");
  assert.deepEqual(switches(), [true, true, false, true], "a reload while catching the mouse restores click-through");
  hit(true);
  assert.deepEqual(switches(), [true, true, false, true, false], "the new page's first report is not deduplicated away");
  hit(false);
  assert.deepEqual(switches().at(-1), true, "released at the end so no leave check outlives the test");
});

test("PR #1434 follow-up: closing the companion menu tells the page where the pointer is, unless the window is gone", t => {
  const f = fixture(t);
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  Object.assign(f.cursor, { x: w.bounds.x + 100, y: w.bounds.y + 50 });
  w.webContents.emit("context-menu");
  assert.deepEqual(f.pointerMessages(w), []);
  f.popups[0].onClose();
  assert.deepEqual(f.pointerMessages(w), [{ x: 100 / 280, y: 50 / 280 }]);
  w.destroyed = true;
  f.popups[0].onClose();
  assert.equal(f.pointerMessages(w).length, 1);
});

// A theme loader whose hit boxes can be switched off while the runtime is running.
function switchableBodyLoader() {
  const state = { withBody: true };
  const loader = { ...themeLoader, loadTheme: (id, opts) => {
    const theme = themeLoader.loadTheme(id, opts);
    return state.withBody ? theme : { ...theme, hitBoxes: {} };
  } };
  return { loader, state };
}

function heldPet(t, options) {
  const f = fixture(t, options);
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  const hit = inside => f.ipcMain.emit("companion:hit", { sender: w.webContents, senderFrame: w.webContents.mainFrame }, inside);
  const cursorInside = () => Object.assign(f.cursor, { x: w.bounds.x + 10, y: w.bounds.y + 10 });
  const cursorOutside = () => Object.assign(f.cursor, { x: w.bounds.x + w.bounds.width + 50, y: w.bounds.y + 10 });
  return { ...f, w, hit, cursorInside, cursorOutside };
}

test("PR #1434 follow-up: while a pet holds the mouse for its body, the main process reports the pointer leaving the window", t => {
  const f = heldPet(t, { platform: "win32" });
  t.mock.timers.enable({ apis: ["setInterval"] });
  assert.ok(f.w.messages.at(-1).body, "this visual has a body rectangle");
  f.cursorInside();
  f.hit(true);
  assert.deepEqual(f.mouseSwitches(f.w).at(-1), ["setIgnoreMouseEvents", false, { forward: true }], "the window catches the mouse");
  t.mock.timers.tick(100);
  t.mock.timers.tick(100);
  assert.deepEqual(f.pointerMessages(f.w), [], "the cursor is still inside the window");

  f.cursorOutside();
  t.mock.timers.tick(100);
  assert.deepEqual(f.pointerMessages(f.w), [null], "exactly one message once the cursor is outside");

  f.hit(false);
  assert.deepEqual(f.mouseSwitches(f.w).at(-1), ["setIgnoreMouseEvents", true, { forward: true }], "the window lets clicks through again");
  t.mock.timers.tick(500);
  assert.deepEqual(f.pointerMessages(f.w), [null], "the check stops with it");
});

test("PR #1434 follow-up: the leave check stays quiet during a drag and the drag end reports the pointer itself", t => {
  const f = heldPet(t, { platform: "win32" });
  t.mock.timers.enable({ apis: ["setInterval"] });
  f.cursorInside();
  f.hit(true);
  const event = { sender: f.w.webContents, senderFrame: f.w.webContents.mainFrame };
  f.ipcMain.emit("companion:drag", event, "start", { x: 400, y: 400 });
  f.cursorOutside();
  t.mock.timers.tick(100);
  t.mock.timers.tick(100);
  assert.deepEqual(f.pointerMessages(f.w), [], "a drag holds the mouse until it ends");

  f.ipcMain.emit("companion:drag", event, "end", { x: 400, y: 400 });
  assert.deepEqual(f.pointerMessages(f.w), [null], "the drag end reports the pointer");
  t.mock.timers.tick(100);
  assert.deepEqual(f.pointerMessages(f.w), [null, null], "the check resumes once the drag is over");
});

test("PR #1434 follow-up: the leave check stays quiet while the companion menu is open, and resumes once it is closed", t => {
  const f = heldPet(t, { platform: "win32" });
  t.mock.timers.enable({ apis: ["setInterval"] });
  f.cursorInside();
  f.hit(true);
  assert.equal(leaveChecks(f), 1, "the check is running");
  f.w.webContents.emit("context-menu");
  f.cursorOutside();
  t.mock.timers.tick(100);
  t.mock.timers.tick(100);
  t.mock.timers.tick(100);
  assert.deepEqual(f.pointerMessages(f.w), [], "the open menu holds the mouse, so nothing is sent");
  assert.equal(f.mouseSwitches(f.w).length, 2, "the window still catches the mouse: the load and the hit report only");

  f.popups.at(-1).onClose();
  assert.deepEqual(f.pointerMessages(f.w), [null], "the menu closing reports the pointer");
  t.mock.timers.tick(100);
  assert.deepEqual(f.pointerMessages(f.w), [null, null], "the check resumes once the menu is closed");

  f.hit(false);
  assert.deepEqual(f.mouseSwitches(f.w).at(-1), ["setIgnoreMouseEvents", true, { forward: true }], "the page's report lets clicks through again");
  t.mock.timers.tick(300);
  assert.deepEqual(f.pointerMessages(f.w), [null, null], "and the check stops with it");
});

test("PR #1434 follow-up: a companion's context menu is handed to the injected popup function together with its close callback", t => {
  const f = fixture(t, { platform: "win32" });
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  w.webContents.emit("context-menu");
  assert.equal(f.popups.length, 1, "the menu is handed over once, not opened from the companion window");
  assert.deepEqual(f.popups[0].menu.map(item => item.label), ["Snow", "companionManageInSettings", "companionHide"]);
  assert.equal(typeof f.popups[0].onClose, "function");
  f.popups[0].menu[1].click();
  f.popups[0].menu[2].click();
  assert.equal(f.managed(), 1);
  assert.deepEqual(f.hidden, [f.pet.id]);
});

test("PR #1434 follow-up: a menu the popup function does not take leaves the leave check working on Windows", t => {
  const f = heldPet(t, { platform: "win32", handsOverMenu: false });
  t.mock.timers.enable({ apis: ["setInterval"] });
  f.cursorInside();
  f.hit(true);
  assert.equal(leaveChecks(f), 1, "the check is running");
  f.w.webContents.emit("context-menu");
  assert.equal(f.popups.length, 1, "the menu was offered");
  f.cursorOutside();
  t.mock.timers.tick(100);
  assert.deepEqual(f.pointerMessages(f.w), [null], "no menu holds the mouse, so the pointer leaving is reported");
  f.hit(false);
});

test("PR #1434 follow-up: only Windows opens a companion's menu through the injected popup function; macOS and Linux open it from the companion window", t => {
  for (const platform of ["win32", "darwin", "linux"]) {
    const f = fixture(t, { platform });
    f.runtime.sync(f.catalog);
    const w = f.wins[0];
    w.webContents.emit("did-finish-load");
    w.webContents.emit("context-menu");
    assert.equal(f.popups.length, 1, platform);
    assert.equal(f.popups[0].window, platform === "win32" ? undefined : w, `${platform}: the window the menu is opened from`);
    assert.deepEqual(f.popups[0].menu.map(item => item.label), ["Snow", "companionManageInSettings", "companionHide"], platform);
    if (platform !== "win32") {
      Object.assign(f.cursor, { x: w.bounds.x + 100, y: w.bounds.y + 50 });
      f.popups[0].onClose();
      assert.deepEqual(f.pointerMessages(w), [{ x: 100 / 280, y: 50 / 280 }], `${platform}: closing the window's menu reports the pointer`);
    }
  }
});

test("PR #1434 follow-up: on Windows a menu closed before the popup function returns is not left marked open, so the leave check keeps working", t => {
  const f = heldPet(t, { platform: "win32", closesMenuOnHandOver: true });
  t.mock.timers.enable({ apis: ["setInterval"] });
  f.cursorInside();
  f.hit(true);
  f.w.webContents.emit("context-menu");
  assert.equal(f.popups.length, 1, "the menu was handed over");
  f.cursorOutside();
  t.mock.timers.tick(100);
  assert.deepEqual(f.pointerMessages(f.w), [{ x: 10 / 280, y: 10 / 280 }, null],
    "the close reports the pointer inside, then the leave check, still running, reports it leaving");
  f.hit(false);
});

test("PR #1434 follow-up: on Windows a second context menu while one is open is not handed over, and the leave check waits for the first to close", t => {
  const f = heldPet(t, { platform: "win32" });
  t.mock.timers.enable({ apis: ["setInterval"] });
  f.cursorInside();
  f.hit(true);
  f.w.webContents.emit("context-menu");
  f.w.webContents.emit("context-menu");
  assert.equal(f.popups.length, 1, "only the first menu is handed over");
  f.cursorOutside();
  t.mock.timers.tick(100);
  t.mock.timers.tick(100);
  assert.deepEqual(f.pointerMessages(f.w), [], "the open menu keeps the mouse, so nothing is sent");

  f.popups[0].onClose();
  assert.deepEqual(f.pointerMessages(f.w), [null], "closing the menu reports the pointer");
  t.mock.timers.tick(100);
  assert.deepEqual(f.pointerMessages(f.w), [null, null], "the leave check resumes once the menu is closed");
  f.hit(false);
});

test("PR #1434 follow-up: a hit report during the open menu is honoured, and the page and the window agree again once it is closed", t => {
  const f = heldPet(t, { platform: "win32" });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const catching = ["setIgnoreMouseEvents", false, { forward: true }];
  const ignoring = ["setIgnoreMouseEvents", true, { forward: true }];
  f.cursorInside();
  f.hit(true);
  assert.deepEqual(f.mouseSwitches(f.w).at(-1), catching);
  assert.equal(leaveChecks(f), 1, "the check is running");
  f.w.webContents.emit("context-menu");
  const closeMenu = f.popups.at(-1).onClose;

  f.cursorOutside();
  f.hit(false);
  assert.deepEqual(f.mouseSwitches(f.w).at(-1), ignoring, "the page's report releases the mouse while the menu is open");
  assert.deepEqual(leaveCleared(f), leaveStarted(f), "so the check stops");
  t.mock.timers.tick(300);
  assert.deepEqual(f.pointerMessages(f.w), [], "nothing is sent while nothing holds the mouse");

  closeMenu();
  assert.deepEqual(f.pointerMessages(f.w), [null], "the menu closing reports the pointer");
  t.mock.timers.tick(300);
  assert.deepEqual(f.pointerMessages(f.w), [null], "the window still lets clicks through, so no check is running");

  f.cursorInside();
  f.hit(true);
  assert.deepEqual(f.mouseSwitches(f.w).at(-1), catching, "the window catches the mouse again");
  assert.equal(leaveChecks(f), 2, "and the check starts again");
  f.cursorOutside();
  t.mock.timers.tick(100);
  assert.deepEqual(f.pointerMessages(f.w), [null, null], "and reports the pointer leaving");
  f.hit(false);
});

test("PR #1434 follow-up: the leave check never starts without a body rectangle, or on Linux or macOS", t => {
  const withoutBody = { ...themeLoader, loadTheme: (id, opts) => ({ ...themeLoader.loadTheme(id, opts), hitBoxes: {} }) };
  const cases = [
    ["Windows without a body rectangle", { platform: "win32", loader: withoutBody }, false],
    ["Linux", { platform: "linux" }, false],
    ["macOS", { platform: "darwin" }, true],
  ];
  for (const [why, options, hasBody] of cases) {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const f = heldPet(t, options);
    assert.equal(!!f.w.messages.at(-1).body, hasBody, `${why}: whether the visual has a body rectangle`);
    f.cursorOutside();
    f.hit(true);
    if (hasBody) {
      assert.deepEqual(f.mouseSwitches(f.w).at(-1), ["setIgnoreMouseEvents", false, { forward: true }], `${why}: the window catches the mouse for its body`);
    }
    t.mock.timers.tick(100);
    t.mock.timers.tick(100);
    assert.deepEqual(leaveStarted(f), [], `${why}: no interval is started`);
    assert.deepEqual(f.pointerMessages(f.w), [], `${why}: nothing is sent`);
    f.runtime.dispose();
    t.mock.timers.reset();
  }
});

test("PR #1434 follow-up: closing or disposing a pet window clears its leave check", t => {
  for (const close of [f => f.w.destroy(), f => f.runtime.dispose()]) {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const f = heldPet(t, { platform: "win32" });
    f.cursorInside();
    f.hit(true);
    assert.equal(leaveChecks(f), 1, "the check is running");
    close(f);
    assert.deepEqual(leaveCleared(f), leaveStarted(f), "the interval is cleared");
    assert.doesNotThrow(() => t.mock.timers.tick(300));
    assert.deepEqual(f.pointerMessages(f.w), [], "nothing is sent afterwards");
    t.mock.timers.reset();
  }
});

test("PR #1434 follow-up: the leave check follows the body rectangle while a pet holds the mouse", t => {
  const bodies = switchableBodyLoader();
  bodies.state.withBody = false;
  t.mock.timers.enable({ apis: ["setInterval"] });
  const appears = heldPet(t, { platform: "win32", loader: bodies.loader });
  appears.cursorOutside();
  appears.hit(true);
  assert.deepEqual(appears.mouseSwitches(appears.w).at(-1), ["setIgnoreMouseEvents", false, { forward: true }]);
  assert.deepEqual(leaveStarted(appears), [], "without a body rectangle the whole window counts as the body");

  bodies.state.withBody = true;
  appears.runtime.invalidateThemes();
  assert.ok(appears.w.messages.at(-1).body, "the reloaded theme has a body rectangle");
  t.mock.timers.tick(100);
  assert.deepEqual(appears.pointerMessages(appears.w), [null], "the check starts once there is a body rectangle");
  appears.runtime.dispose();
  t.mock.timers.reset();

  t.mock.timers.enable({ apis: ["setInterval"] });
  const vanishes = heldPet(t, { platform: "win32", loader: bodies.loader });
  vanishes.cursorInside();
  vanishes.hit(true);
  assert.equal(leaveChecks(vanishes), 1, "the check is running");

  bodies.state.withBody = false;
  vanishes.runtime.invalidateThemes();
  assert.equal(vanishes.w.messages.at(-1).body, undefined, "the reloaded theme has no body rectangle");
  assert.deepEqual(leaveCleared(vanishes), leaveStarted(vanishes), "the check is cleared once the body rectangle is gone");
  vanishes.cursorOutside();
  t.mock.timers.tick(300);
  assert.deepEqual(vanishes.pointerMessages(vanishes.w), [], "nothing is sent for a window that is all body");
});

const FADE_OPACITY = require("../../src/topmost-runtime").IME_EDIT_PET_FADE_OPACITY;

test("PR #1434 follow-up: the companion catalog hands out the shown windows of its window runtime, and none without one", t => {
  const { createCompanionPets } = require("../../src/companion-pets");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-companion-store-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let catalog = { enabled: false, pets: [], assignments: {} };
  const listed = [{ win: "window" }];
  let runtime = null;
  const pets = createCompanionPets({
    store: { snapshot: () => catalog, update: () => catalog },
    createWindows: () => (runtime = { windows: () => listed, sync() {}, dispose() {} }),
    getFacts: () => ({ sessions: [] }), getWindowOptions: () => ({}), refreshMain() {}, changed() {},
    knownAgent: () => true, knownTheme: () => true,
  });
  t.after(() => pets.dispose());
  assert.deepEqual(pets.windows(), []);
  catalog = { ...catalog, enabled: true, pets: [{ id: "00112233", visible: true, theme: "clawd", variant: "default" }] };
  pets.sync();
  assert.ok(runtime, "the window runtime exists once a pet is shown");
  assert.deepEqual(pets.windows(), listed);
});

test("PR #1434 follow-up: on macOS a companion is reported as shown right after it is shown, on Windows and Linux never", t => {
  for (const platform of ["darwin", "win32", "linux"]) {
    const seen = [];
    const f = fixture(t, { platform, onShown: win => seen.push(win.visible) });
    f.runtime.sync(f.catalog);
    const w = f.wins[0];
    assert.deepEqual(f.shown, [], `${platform}: not before the page has loaded`);
    w.webContents.emit("did-finish-load");
    assert.deepEqual(f.shown, platform === "darwin" ? [w] : [], platform);
    assert.deepEqual(seen, platform === "darwin" ? [true] : [], `${platform}: reported once the window is visible`);
  }
});

test("PR #1434 follow-up: when a companion is reported as shown, windows() already lists it", t => {
  for (const platform of ["darwin", "win32", "linux"]) {
    const listed = [];
    const f = fixture(t, { platform, onShown: () => listed.push(f.runtime.windows().map(companion => companion.win)) });
    f.runtime.sync(f.catalog);
    const w = f.wins[0];
    w.webContents.emit("did-finish-load");
    assert.deepEqual(listed, platform === "darwin" ? [[w]] : [], platform);
  }
});

test("PR #1434 follow-up: windows() lists only companions that are shown and not destroyed, with their live window", t => {
  const f = fixture(t);
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  assert.deepEqual(f.runtime.windows(), [], "still loading");
  w.webContents.emit("did-finish-load");
  assert.equal(f.runtime.windows().length, 1);
  assert.equal(f.runtime.windows()[0].win, w);
  f.runtime.sync({ ...f.catalog, enabled: false });
  assert.deepEqual(f.runtime.windows(), [], "destroyed with the last pet");
});

test("PR #1434 follow-up: getBodyRect scales the body ratios to the window on screen, is null without a visual and the whole window without a body", t => {
  const f = fixture(t);
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  const body = w.messages.at(-1).body;
  const expected = b => ({ x: b.x + body.left * b.width, y: b.y + body.top * b.height,
    width: (body.right - body.left) * b.width, height: (body.bottom - body.top) * b.height });
  assert.deepEqual(f.runtime.windows()[0].getBodyRect(), expected(w.bounds));
  f.ipcMain.emit("companion:drag", { sender: w.webContents, senderFrame: w.webContents.mainFrame }, "start", { x: 10, y: 10 });
  f.ipcMain.emit("companion:drag", { sender: w.webContents, senderFrame: w.webContents.mainFrame }, "end", { x: 110, y: 60 });
  assert.deepEqual(f.runtime.windows()[0].getBodyRect(), expected(w.bounds), "follows the window");

  const withoutBody = fixture(t, { loader: { ...themeLoader, loadTheme: (id, opts) => ({ ...themeLoader.loadTheme(id, opts), hitBoxes: {} }) } });
  withoutBody.runtime.sync(withoutBody.catalog);
  withoutBody.wins[0].webContents.emit("did-finish-load");
  assert.deepEqual(withoutBody.runtime.windows()[0].getBodyRect(), withoutBody.wins[0].bounds, "the whole window takes the mouse");

  const withoutVisual = fixture(t, { loader: { ...themeLoader, loadTheme: (id, opts) => ({ ...themeLoader.loadTheme(id, opts), states: {}, _stateBindings: {} }) } });
  withoutVisual.runtime.sync(withoutVisual.catalog);
  withoutVisual.wins[0].webContents.emit("did-finish-load");
  assert.equal(withoutVisual.wins[0].messages.at(-1), undefined, "no visual was sent");
  assert.equal(withoutVisual.runtime.windows()[0].getBodyRect(), null);
});

test("PR #1434 follow-up: a geometry change is reported once per drag move, once after the release and once after a reclamp", t => {
  const f = fixture(t);
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  f.geometry.length = 0;
  const event = { sender: w.webContents, senderFrame: w.webContents.mainFrame };
  const drag = (phase, x, y) => f.ipcMain.emit("companion:drag", event, phase, { x, y });

  drag("start", 10, 10);
  drag("move", 20, 20);
  drag("move", 30, 30);
  drag("move", 40, 40);
  assert.equal(f.geometry.length, 3, "every move, but not the press");
  drag("end", 40, 40);
  assert.equal(f.geometry.length, 4, "the release");
  f.displays[0].workArea.height = 500;
  f.screen.emit("display-metrics-changed");
  assert.equal(f.geometry.length, 5, "the reclamp");
  f.runtime.sync(f.catalog);
  assert.equal(f.geometry.length, 5, "a round that changes nothing");
});

test("PR #1434 follow-up: a round that changes the size and the theme reports one geometry change, after the new visual", t => {
  const f = fixture(t);
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  const before = w.messages.length;
  f.geometry.length = 0;

  f.runtime.sync({ ...f.catalog, pets: [{ ...f.pet, size: "L", theme: "cloudling" }] });

  assert.deepEqual([w.bounds.width, w.bounds.height], [360, 360]);
  assert.equal(f.geometry.length, 1);
  // The size change sends the old theme at the new size first; the theme change sends the final visual.
  assert.equal(w.messages.length, before + 2);
  assert.match(w.messages.at(-1).url, /cloudling-idle/);
  assert.deepEqual(f.geometry[0][0].at(-1), w.messages.at(-1), "reported after the last visual of the round");
});

test("PR #1434 follow-up: the dodge fallback fades a companion and lets clicks through; a later hit report does not take the mouse back, and switching it off restores the last report", t => {
  const f = fixture(t);
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  const hit = inside => f.ipcMain.emit("companion:hit", { sender: w.webContents, senderFrame: w.webContents.mainFrame }, inside);
  const catching = ["setIgnoreMouseEvents", false, { forward: true }];
  const ignoring = ["setIgnoreMouseEvents", true, { forward: true }];
  hit(true);
  assert.deepEqual(f.mouseSwitches(w).at(-1), catching);
  const companion = f.runtime.windows()[0];

  companion.setDodgeFallback(true);
  assert.deepEqual(f.opacityWrites(w), [FADE_OPACITY]);
  assert.deepEqual(f.mouseSwitches(w).at(-1), ignoring, "clicks go through to the bubble");
  hit(true);
  assert.equal(f.mouseSwitches(w).length, 3, "the page still says the pointer is on the body, to no effect");
  assert.equal(f.opacityWrites(w).length, 1);

  companion.setDodgeFallback(false);
  assert.deepEqual(f.opacityWrites(w), [FADE_OPACITY, 1]);
  assert.deepEqual(f.mouseSwitches(w).at(-1), catching, "back to catching the mouse without waiting for the page");
});

test("PR #1434 follow-up: a fallback switched on during a drag keeps the mouse until the release, and a hit report during the drag changes nothing", t => {
  const f = fixture(t);
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  const event = { sender: w.webContents, senderFrame: w.webContents.mainFrame };
  const hit = inside => f.ipcMain.emit("companion:hit", event, inside);
  const drag = (phase, x, y) => f.ipcMain.emit("companion:drag", event, phase, { x, y });
  hit(true);
  const switches = f.mouseSwitches(w).length;
  const pointerMessages = f.pointerMessages(w).length;

  drag("start", 10, 10);
  f.runtime.windows()[0].setDodgeFallback(true);
  assert.deepEqual(f.opacityWrites(w), [FADE_OPACITY], "the pet fades at once");
  assert.equal(f.mouseSwitches(w).length, switches, "the window keeps the mouse");
  drag("move", 60, 60);
  assert.deepEqual([w.bounds.x, w.bounds.y], [f.main.x - 280 - 8 + 50, f.main.y + 50], "the drag goes on");
  hit(true);
  assert.equal(f.mouseSwitches(w).length, switches, "a report during the drag does not switch either");

  drag("end", 60, 60);
  assert.deepEqual(f.mouseSwitches(w).at(-1), ["setIgnoreMouseEvents", true, { forward: true }], "released, the clicks go through");
  assert.equal(f.pointerMessages(w).length, pointerMessages + 1, "the page still hears where the pointer is");
});

test("PR #1434 follow-up: a fallback switched off while the page says the pointer is off the body keeps the window ignoring the mouse", t => {
  const f = fixture(t);
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  const companion = f.runtime.windows()[0];

  companion.setDodgeFallback(true);
  companion.setDodgeFallback(false);

  assert.deepEqual(f.opacityWrites(w), [FADE_OPACITY, 1]);
  assert.deepEqual(f.mouseSwitches(w), [["setIgnoreMouseEvents", true, { forward: true }]], "only the write from loading");
});

test("PR #1434 follow-up: a native mouse switch that throws is not taken as done, so the next report of the same value writes it again", t => {
  const f = fixture(t);
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  const hit = inside => f.ipcMain.emit("companion:hit", { sender: w.webContents, senderFrame: w.webContents.mainFrame }, inside);
  const catching = ["setIgnoreMouseEvents", false, { forward: true }];
  const ignoring = ["setIgnoreMouseEvents", true, { forward: true }];
  const setIgnoreMouseEvents = w.setIgnoreMouseEvents.bind(w);
  let failures = 1;
  w.setIgnoreMouseEvents = (ignore, options) => {
    if (failures-- > 0) throw new Error("the native call failed");
    setIgnoreMouseEvents(ignore, options);
  };

  assert.throws(() => hit(true), /the native call failed/);
  hit(true);
  assert.deepEqual(f.mouseSwitches(w), [ignoring, catching], "the same report is written again instead of being skipped as unchanged");

  w.setIgnoreMouseEvents = setIgnoreMouseEvents;
  hit(true);
  assert.equal(f.mouseSwitches(w).length, 2, "a write that worked is not repeated");
});

test("PR #1434 follow-up: on Linux a drag release and switching the dodge fallback on or off never write the mouse mode", t => {
  const f = fixture(t, { platform: "linux" });
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  const event = { sender: w.webContents, senderFrame: w.webContents.mainFrame };
  const drag = (phase, x, y) => f.ipcMain.emit("companion:drag", event, phase, { x, y });
  const companion = f.runtime.windows()[0];

  drag("start", 10, 10);
  drag("move", 60, 60);
  drag("end", 60, 60);
  companion.setDodgeFallback(true);
  companion.setDodgeFallback(false);

  assert.deepEqual(f.mouseSwitches(w), [], "Linux keeps catching the whole window");
  assert.deepEqual(f.opacityWrites(w), [FADE_OPACITY, 1], "the fallback itself still fades");
});

test("PR #1434 follow-up: a page reloaded in the middle of a drag ends that drag, so a fallback switched on afterwards lets clicks through at once", t => {
  const f = fixture(t);
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  w.webContents.emit("did-finish-load");
  const event = { sender: w.webContents, senderFrame: w.webContents.mainFrame };
  const hit = inside => f.ipcMain.emit("companion:hit", event, inside);
  const drag = (phase, x, y) => f.ipcMain.emit("companion:drag", event, phase, { x, y });
  hit(true);
  drag("start", 10, 10);
  drag("move", 60, 60);

  // The new page never sends the end of the old drag, but reports the body once the pointer moves.
  w.webContents.emit("did-finish-load");
  hit(true);
  assert.deepEqual(f.mouseSwitches(w).at(-1), ["setIgnoreMouseEvents", false, { forward: true }], "the window catches the mouse again");

  f.runtime.windows()[0].setDodgeFallback(true);
  assert.deepEqual(f.mouseSwitches(w).at(-1), ["setIgnoreMouseEvents", true, { forward: true }],
    "no drag is held any more, so the clicks go through");
});

test("PR #1434 follow-up: a reloaded page is reported as shown again and starts with the pointer off the body, whatever came before", t => {
  const f = fixture(t);
  f.runtime.sync(f.catalog);
  const w = f.wins[0];
  const hit = inside => f.ipcMain.emit("companion:hit", { sender: w.webContents, senderFrame: w.webContents.mainFrame }, inside);
  w.webContents.emit("did-finish-load");
  hit(true);
  const companion = f.runtime.windows()[0];
  companion.setDodgeFallback(true);
  w.webContents.emit("did-finish-load");

  assert.deepEqual(f.shown, [w, w]);
  companion.setDodgeFallback(false);
  assert.deepEqual(f.mouseSwitches(w).at(-1), ["setIgnoreMouseEvents", true, { forward: true }],
    "the new page has not reported the body, so the window keeps letting clicks through");
});

test("the sandboxed companion page freezes idle images and shows trusted animated SVG documents without a backdrop", { timeout: 30000 }, t => {
  let executable;
  try { executable = require("electron"); } catch {}
  if (typeof executable !== "string" || !fs.existsSync(executable)) return t.skip("Electron is not installed");
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return t.skip("A display is required");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-companion-render-"));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  const env = { ...process.env, CLAWD_COMPANION_RENDER_PROFILE: profile };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = ["--disable-gpu"];
  if (process.platform === "linux") args.push("--no-sandbox");
  args.push(path.join(__dirname, "../fixtures/companion-pet-electron.js"));
  const result = spawnSync(executable, args, { env, encoding: "utf8", windowsHide: true, timeout: 25000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr + result.stdout);
});
