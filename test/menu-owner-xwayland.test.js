"use strict";

// Under XWayland a menu opened before its owner window has focus closes within
// milliseconds, and hiding the owner right when a focused menu closes can block
// the main process until the GPU process exits. Both paths are Linux only.
// popupMenuFromOwner opens other menus from the same owner without the main
// pet's close work, on every platform.

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");

const MENU_MODULE_PATH = require.resolve("../src/menu");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function loadMenu(fakeElectron, platform = null) {
  delete require.cache[MENU_MODULE_PATH];
  const originalLoad = Module._load;
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  if (platform) {
    Object.defineProperty(process, "platform", { ...originalPlatform, value: platform });
  }
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "electron") return fakeElectron;
    if (request === "./taskbar") return { keepOutOfTaskbar() {} };
    return originalLoad.apply(this, arguments);
  };
  try {
    return require("../src/menu");
  } finally {
    Module._load = originalLoad;
    if (platform) Object.defineProperty(process, "platform", originalPlatform);
  }
}

function createHarness({ focused = true, platform = null } = {}) {
  const state = { hides: 0, destroyed: false };
  const owner = Object.assign(new EventEmitter(), {
    isDestroyed: () => state.destroyed,
    isFocused: () => focused,
    setBounds() {},
    show() {},
    focus() {},
    hide() { state.hides += 1; },
  });
  // Everything the main pet's own close work touches.
  const petCalls = [];
  const ctx = {
    win: {
      isDestroyed: () => false,
      showInactive: () => petCalls.push("showInactive"),
      setAlwaysOnTop: () => petCalls.push("setAlwaysOnTop"),
    },
    menuOpen: false,
    contextMenuOwner: owner,
    petHidden: false,
    reapplyMacVisibility: () => petCalls.push("reapplyMacVisibility"),
    raisePetWindows: () => petCalls.push("raisePetWindows"),
    releaseStrandedDragLock: () => petCalls.push("releaseStrandedDragLock"),
  };
  const initMenu = loadMenu({
    app: { quit() {} },
    BrowserWindow: function BrowserWindow() {},
    Menu: { buildFromTemplate: () => ({}) },
    Tray: function Tray() {},
    nativeImage: { createFromPath: () => ({ resize() { return this; }, setTemplateImage() {} }) },
    screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
  }, platform);
  const menu = initMenu(ctx);
  const popups = [];
  const fakeMenu = { popup: (options) => popups.push(options) };
  return {
    ctx,
    state,
    owner,
    petCalls,
    popups,
    open: () => menu.popupMenuAt(fakeMenu),
    openFromOwner: (onClose) => menu.popupMenuFromOwner(fakeMenu, onClose),
    close: () => popups.at(-1).callback(),
    fireFocus: () => owner.emit("focus"),
  };
}

describe("pet menu owner on Linux", { skip: process.platform !== "linux" }, () => {
  it("a focused owner opens the menu right away", () => {
    const h = createHarness();
    h.open();
    assert.equal(h.popups.length, 1);
    assert.equal(h.ctx.menuOpen, true);
  });

  it("an unfocused owner waits for focus, and a second click meanwhile does nothing", () => {
    const h = createHarness({ focused: false });
    h.open();
    assert.equal(h.popups.length, 0);
    assert.equal(h.ctx.menuOpen, true);
    h.open();
    h.fireFocus();
    assert.equal(h.popups.length, 1);
    assert.equal(h.owner.listenerCount("focus"), 0);
  });

  it("no focus in time still opens the menu", async () => {
    const h = createHarness({ focused: false });
    h.open();
    await wait(260);
    assert.equal(h.popups.length, 1);
    assert.equal(h.owner.listenerCount("focus"), 0);
  });

  it("an owner destroyed while waiting opens nothing and frees the menu state", async () => {
    const h = createHarness({ focused: false });
    h.open();
    h.state.destroyed = true;
    await wait(260);
    assert.equal(h.popups.length, 0);
    assert.equal(h.ctx.menuOpen, false);
  });

  it("quitting while waiting opens nothing and frees the menu state", async () => {
    const h = createHarness({ focused: false });
    h.open();
    h.ctx.isQuitting = true;
    await wait(260);
    assert.equal(h.popups.length, 0);
    assert.equal(h.ctx.menuOpen, false);
  });

  it("quitting before the focus event opens nothing and frees the menu state", () => {
    const h = createHarness({ focused: false });
    h.open();
    h.ctx.isQuitting = true;
    h.fireFocus();
    assert.equal(h.popups.length, 0);
    assert.equal(h.ctx.menuOpen, false);
  });

  it("leaves unrelated focus listeners attached", () => {
    const h = createHarness({ focused: false });
    let unrelated = 0;
    h.owner.on("focus", () => { unrelated += 1; });
    h.open();
    h.fireFocus();
    assert.equal(h.popups.length, 1);
    assert.equal(unrelated, 1);
    assert.equal(h.owner.listenerCount("focus"), 1);
  });

  it("hides the owner a moment after the menu closes, never at once", async () => {
    const h = createHarness();
    h.open();
    h.close();
    assert.equal(h.state.hides, 0);
    assert.equal(h.ctx.menuOpen, false);
    await wait(560);
    assert.equal(h.state.hides, 1);
  });

  it("a new menu keeps the owner up", async () => {
    const h = createHarness();
    h.open();
    h.close();
    h.open();
    await wait(560);
    assert.equal(h.state.hides, 0);
    h.close();
    await wait(560);
    assert.equal(h.state.hides, 1);
  });

  it("an owner destroyed before the delayed hide is left alone", async () => {
    const h = createHarness();
    h.open();
    h.close();
    h.state.destroyed = true;
    await wait(560);
    assert.equal(h.state.hides, 0);
  });
});

describe("popupMenuAt keeps the main pet's close work", () => {
  const platform = "win32";

  it("releases a stranded drag lock and raises the pet window when the menu closes", () => {
    const h = createHarness({ platform });
    h.ctx.petAlwaysOnTop = false;
    h.ctx.dragLocked = true;
    h.open();
    h.close();
    assert.deepEqual(h.petCalls, ["releaseStrandedDragLock", "showInactive", "raisePetWindows"]);
  });

  it("on Linux, an owner destroyed while waiting for focus restores nothing, since no menu showed", async () => {
    const h = createHarness({ platform: "linux", focused: false });
    h.ctx.dragLocked = true;
    h.open();
    h.state.destroyed = true;
    await wait(260);
    assert.equal(h.popups.length, 0);
    assert.equal(h.ctx.menuOpen, false);
    assert.deepEqual(h.petCalls, []);
  });
});

describe("popupMenuFromOwner opens a menu from the owner window and nothing else", () => {
  // Windows hides the owner as soon as the menu closes, so no waiting is needed.
  const platform = "win32";

  it("releases the menu state and hides the owner before onClose, without the main pet's close work", () => {
    const h = createHarness({ platform });
    h.ctx.petAlwaysOnTop = false;
    h.ctx.dragLocked = true;
    let closes = 0;
    assert.equal(h.openFromOwner(() => {
      closes += 1;
      assert.equal(h.ctx.menuOpen, false, "the menu state is released first");
      assert.equal(h.state.hides, 1, "the owner is hidden first");
    }), true);
    assert.equal(h.ctx.menuOpen, true);
    assert.equal(closes, 0, "nothing is reported while the menu is open");
    h.close();
    assert.equal(closes, 1);
    assert.deepEqual(h.petCalls, [], "no drag lock is released and the main pet window is left alone");
  });

  it("returns false while another menu is open and when there is no window to open the menu from", () => {
    const h = createHarness({ platform });
    let closes = 0;
    h.open();
    assert.equal(h.openFromOwner(() => { closes += 1; }), false, "another menu is open");
    assert.equal(h.popups.length, 1, "no second popup");
    h.close();
    h.ctx.contextMenuOwner = null;
    h.ctx.win.isDestroyed = () => true;
    assert.equal(h.openFromOwner(() => { closes += 1; }), false, "no owner window can be created");
    assert.equal(h.popups.length, 1);
    assert.equal(h.ctx.menuOpen, false);
    assert.equal(closes, 0, "a menu that was not handed over is never closed");
  });

  it("on Linux, an owner destroyed while waiting for focus opens nothing and still calls onClose", async () => {
    const h = createHarness({ platform: "linux", focused: false });
    h.ctx.dragLocked = true;
    let closes = 0;
    assert.equal(h.openFromOwner(() => { closes += 1; }), true);
    h.state.destroyed = true;
    await wait(260);
    assert.equal(h.popups.length, 0);
    assert.equal(h.ctx.menuOpen, false);
    assert.equal(closes, 1, "the caller is not left waiting for a close that never comes");
    assert.deepEqual(h.petCalls, []);
  });
});
