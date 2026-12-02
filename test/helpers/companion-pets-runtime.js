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

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-companion-theme-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  themeLoader.init(path.join(__dirname, "../../src"), directory);
  const wins = [], menus = [], saved = [], hidden = [];
  let management = 0;
  class Window extends EventEmitter {
    constructor(options) {
      super();
      wins.push(this);
      this.options = options;
      const { x, y, width, height } = options;
      this.bounds = { x, y, width, height };
      this.webContents = new EventEmitter();
      this.webContents.mainFrame = {};
      this.webContents.setWindowOpenHandler = handler => { this.openHandler = handler; };
      this.messages = [];
      this.webContents.send = (_channel, value) => this.messages.push(value);
    }
    async loadFile(file) { this.file = file; }
    destroy() { this.destroyed = true; this.emit("closed"); }
    isDestroyed() { return !!this.destroyed; }
    getBounds() { return { ...this.bounds }; }
    setBounds(value) { this.bounds = value; }
    setPosition(x, y) { Object.assign(this.bounds, { x, y }); }
    setTitle(value) { this.title = value; }
    setAlwaysOnTop(value) { this.top = value; }
    showInactive() { this.visible = true; }
  }
  const screen = new EventEmitter(), ipcMain = new EventEmitter();
  const displays = [0, 1200].map((x, i) => ({ id: i, bounds: { x, y: 0, width: 1200, height: 900 },
    workArea: { x, y: 0, width: 1200, height: 850 }, scaleFactor: 1 }));
  screen.getAllDisplays = () => displays;
  screen.getDisplayMatching = b => displays[b.x + b.width / 2 < 1200 ? 0 : 1];
  const main = { x: 920, y: 250, width: 280, height: 280 };
  const runtime = createCompanionPetRuntime({ BrowserWindow: Window, screen, ipcMain, platform: "darwin",
    sizes: { S: { width: 200, height: 200 }, M: { width: 280, height: 280 }, L: { width: 360, height: 360 } },
    Menu: { buildFromTemplate: items => ({ popup: () => menus.push(items) }) },
    getMainBounds: () => main, savePosition: (...args) => saved.push(args), t: key => key,
    hidePet: id => hidden.push(id), openManagement: () => { management++; } });
  t.after(() => runtime.dispose());
  const pet = { id: "00112233", visible: true, name: "Snow", size: "M", theme: "clawd", variant: "default" };
  const catalog = { enabled: true, pets: [pet], assignments: {} };
  return { runtime, wins, screen, ipcMain, directory, catalog, pet, main, menus, saved, hidden, managed: () => management };
}

test("companion windows exist only for visible pets and use a single sandboxed, non-focusing surface per pet", t => {
  const f = fixture(t);
  f.runtime.sync({ ...f.catalog, enabled: false });
  assert.equal(f.wins.length, 0);
  assert.equal(f.ipcMain.listenerCount("companion:drag"), 0);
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

test("the sandboxed companion page freezes idle images and loads trusted animated SVG documents", { timeout: 30000 }, t => {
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
