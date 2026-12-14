"use strict";

const path = require("node:path");
const { pathToFileURL } = require("node:url");
const themeLoader = require("./theme-loader");
const { buildStateBindings, resolveVisualBinding } = require("./state-visual-resolver");
const { buildDisplaySnapshot, findMatchingDisplay } = require("./work-area");
const { getAssetRectScreen } = require("./hit-geometry");
const { getProportionalPixelSize } = require("./size-utils");
const { computeStableVisibleContentMargins, getRestClampMargins } = require("./visible-margins");

const PAGE = path.join(__dirname, "companion-pet.html");
const DRAG = "companion:drag";
const DISPLAY_EVENTS = ["display-added", "display-removed", "display-metrics-changed"];

function resolvePixelSize(sizeKey, area, sizes) {
  if (typeof sizeKey === "string" && /^P:\d+(?:\.\d+)?$/.test(sizeKey)) {
    const px = getProportionalPixelSize(Number(sizeKey.slice(2)), area);
    if (px.width > 0 && px.height > 0) return px;
  }
  return sizes[sizeKey] || sizes.M;
}

function clamp(bounds, area, options = {}) {
  const width = Math.min(bounds.width, area.width);
  const height = Math.min(bounds.height, area.height);
  let marginX = 0;
  let marginTop = 0;
  let marginBottom = 0;
  if (options.allowEdgePinning) {
    const visibleMargins = options.theme ? computeStableVisibleContentMargins(options.theme, { x: 0, y: 0, width, height }) : null;
    const rest = getRestClampMargins({ height, visibleMargins, allowEdgePinning: true });
    marginX = Math.round(width * 0.25);
    marginTop = rest.top;
    marginBottom = rest.bottom;
  }
  return {
    x: Math.round(Math.max(area.x - marginX, Math.min(bounds.x, area.x + area.width - width + marginX))),
    y: Math.round(Math.max(area.y - marginTop, Math.min(bounds.y, area.y + area.height - height + marginBottom))),
    width, height,
  };
}

function overlap(a, b) {
  return Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
    * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
}

// Prefer a nearby open slot on the main pet's monitor, including when it sits
// against the right edge or previously added pets have been resized/moved.
function initialBounds(size, area, main, others) {
  const occupied = [main, ...others];
  const horizontal = occupied.flatMap(b => [
    { x: b.x + b.width + 8, y: b.y }, { x: b.x - size.width - 8, y: b.y },
  ]);
  const vertical = occupied.flatMap(b => [
    { x: b.x, y: b.y - size.height - 8 }, { x: b.x, y: b.y + b.height + 8 },
  ]);
  const candidates = [...horizontal, ...vertical].map(p => clamp({ ...p, ...size }, area));
  const score = p => occupied.reduce((sum, b) => sum + overlap(p, b), 0);
  return candidates.reduce((best, p) => score(p) < score(best) ? p : best);
}

function loadVisualTheme(id, variant, dark, loader) {
  const opts = { variant, appearance: dark ? "dark" : "light" };
  let theme;
  try {
    theme = loader.loadTheme(id, opts);
  } catch (err) {
    if (id === "clawd") throw err;
    theme = loader.loadTheme("clawd", { appearance: opts.appearance });
  }
  return { theme, bindings: buildStateBindings(theme), assets: loader.createThemeContext(theme) };
}

function visualFor(themeData, state, lowPower, size) {
  const { theme, bindings, assets } = themeData;
  // The standard full-size completion artwork is bound to "attention";
  // waiting for a decision uses the separate "notification" artwork.
  let key = state;
  if (state === "happy" && !bindings.happy?.files.length) key = "attention";
  if (["thinking", "juggling", "executing"].includes(state) && !bindings[state]?.files.length) key = "working";
  const file = resolveVisualBinding(key, bindings, { pickStateFile: files => files[0] });
  if (!file) return null;
  const paused = state === "sleeping" || (lowPower && state === "idle");
  const scripted = !!(theme._builtin && theme.trustedRuntime?.scriptedSvgFiles?.includes(file));
  // Idle companion pets never run a theme's eye-tracking script.
  const object = scripted && state !== "idle" && !paused;
  const rect = getAssetRectScreen(theme, { ...size, x: 0, y: 0 }, key, file);
  return {
    url: pathToFileURL(assets.resolveAssetPath(file)).href, object, paused,
    width: rect.w / size.width, height: rect.h / size.height,
    left: rect.x / size.width, top: rect.y / size.height,
  };
}

function createCompanionPetRuntime({
  BrowserWindow, ipcMain, screen, Menu, sizes, getMainBounds, savePosition, hidePet, openManagement, t,
  loader = themeLoader, platform = process.platform,
}) {
  const entries = new Map();
  let last = null;
  let observing = false;
  let disposed = false;

  function clampOptions(entry, allowEdgePinning = !!last?.options?.allowEdgePinning) {
    return { allowEdgePinning, theme: entry?.themeData?.theme || null };
  }

  function getBounds(pet, allowEdgePinning = false) {
    if (pet.positionSaved && Number.isFinite(pet.x) && Number.isFinite(pet.y)) {
      const display = findMatchingDisplay(pet.positionDisplay, screen.getAllDisplays());
      const probe = { x: pet.x, y: pet.y, width: sizes.M.width, height: sizes.M.height };
      const targetDisplay = display || screen.getDisplayMatching(probe);
      const size = resolvePixelSize(pet.size, targetDisplay.workArea, sizes);
      const saved = { x: pet.x, y: pet.y, ...size };
      if (display) {
        saved.x += display.bounds.x - pet.positionDisplay.bounds.x;
        saved.y += display.bounds.y - pet.positionDisplay.bounds.y;
      }
      return clamp(saved, targetDisplay.workArea, { allowEdgePinning });
    }
    const main = getMainBounds() || screen.getPrimaryDisplay().workArea;
    const area = screen.getDisplayMatching(main).workArea;
    const size = resolvePixelSize(pet.size, area, sizes);
    return initialBounds(size, area, main,
      [...entries.values()].map(entry => entry.win.getBounds()));
  }

  function reclamp() {
    for (const entry of entries.values()) {
      const b = entry.win.getBounds();
      const area = screen.getDisplayMatching(b).workArea;
      const size = resolvePixelSize(entry.pet.size, area, sizes);
      entry.win.setBounds(clamp({ ...b, ...size }, area, clampOptions(entry)));
    }
  }

  function drag(event, phase, point) {
    const entry = [...entries.values()].find(item => item.win.webContents === event.sender);
    if (!entry || event.senderFrame !== event.sender.mainFrame) return;
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    if (phase === "start") {
      entry.drag = { point, bounds: entry.win.getBounds() };
      return;
    }
    if (!entry.drag || (phase !== "move" && phase !== "end")) return;
    const start = entry.drag;
    const b = {
      ...start.bounds,
      x: Math.round(start.bounds.x + point.x - start.point.x),
      y: Math.round(start.bounds.y + point.y - start.point.y),
    };
    if (phase === "move") {
      entry.win.setPosition(b.x, b.y);
      return;
    }
    entry.drag = null;
    const display = screen.getDisplayMatching(b);
    const saved = clamp(b, display.workArea, clampOptions(entry));
    entry.win.setBounds(saved);
    try {
      savePosition(entry.pet.id, { x: saved.x, y: saved.y, positionSaved: true, positionDisplay: buildDisplaySnapshot(display) });
    } catch (err) {
      console.warn("Could not save companion position:", err.message);
    }
  }

  function observe(active) {
    if (observing === active) return;
    observing = active;
    const method = active ? "on" : "removeListener";
    ipcMain[method](DRAG, drag);
    for (const event of DISPLAY_EVENTS) screen[method](event, reclamp);
  }

  function send(entry) {
    if (entry.ready && entry.visual) entry.win.webContents.send("companion:visual", entry.visual);
  }

  function open(pet, options) {
    const win = new BrowserWindow({
      ...getBounds(pet, !!options.allowEdgePinning), title: pet.name, show: false, frame: false, transparent: true, skipTaskbar: true,
      alwaysOnTop: !!options.alwaysOnTop, focusable: false, hasShadow: false, resizable: false,
      fullscreenable: false, maximizable: false, minimizable: false, autoHideMenuBar: true,
      ...(platform === "darwin" ? { type: "panel", roundedCorners: false } : {}),
      webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true,
        preload: path.join(__dirname, "preload-companion-pet.js") },
    });
    const entry = { win, pet, ready: false, top: !!options.alwaysOnTop };
    entries.set(pet.id, entry);
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", event => event.preventDefault());
    win.webContents.on("context-menu", () => {
      Menu.buildFromTemplate([
        { label: entry.pet.name, enabled: false },
        { label: t("companionManageInSettings"), click: () => openManagement() },
        { label: t("companionHide"), click: () => {
          try { hidePet(pet.id); }
          catch (err) { console.warn("Could not hide companion:", err.message); }
        } },
      ]).popup({ window: win });
    });
    win.webContents.on("did-finish-load", () => {
      if (win.isDestroyed()) return;
      entry.ready = true;
      send(entry);
      win.showInactive();
    });
    win.on("closed", () => {
      if (entries.get(pet.id) === entry) entries.delete(pet.id);
      if (!entries.size) observe(false);
    });
    win.loadFile(PAGE).catch(err => {
      if (win.isDestroyed()) return;
      console.warn("Companion window could not load:", err.message);
      win.destroy();
    });
    return entry;
  }

  function sync(catalog, options = {}) {
    if (disposed) return;
    const prevEdgePinning = !!last?.options?.allowEdgePinning;
    last = { catalog, options };
    const allowEdgePinning = !!options.allowEdgePinning;
    const visible = catalog.enabled && !options.hidden ? catalog.pets.filter(pet => pet.visible) : [];
    const ids = new Set(visible.map(pet => pet.id));
    for (const [id, entry] of entries) if (!ids.has(id)) entry.win.destroy();
    for (const pet of visible) {
      const entry = entries.get(pet.id) || open(pet, options);
      if (entry.pet.name !== pet.name) entry.win.setTitle(pet.name);
      if (entry.pet.size !== pet.size) {
        const b = entry.win.getBounds();
        const area = screen.getDisplayMatching(b).workArea;
        entry.win.setBounds(clamp({ ...b, ...resolvePixelSize(pet.size, area, sizes) }, area, clampOptions(entry, allowEdgePinning)));
        entry.state = null;
      } else if (prevEdgePinning && !allowEdgePinning) {
        const b = entry.win.getBounds();
        entry.win.setBounds(clamp(b, screen.getDisplayMatching(b).workArea, clampOptions(entry, false)));
      }
      entry.pet = pet;
      if (entry.top !== !!options.alwaysOnTop) {
        entry.top = !!options.alwaysOnTop;
        entry.win.setAlwaysOnTop(entry.top);
      }
      const key = JSON.stringify([pet.theme, pet.variant, !!options.dark]);
      if (entry.key !== key) {
        entry.themeData = loadVisualTheme(pet.theme, pet.variant, options.dark, loader);
        entry.key = key;
        entry.state = null;
      }
      const state = options.states instanceof Map ? options.states.get(pet.id) : options.states?.[pet.id];
      const next = state || "idle";
      if (entry.state !== next || entry.lowPower !== !!options.lowPowerIdleMode) {
        entry.state = next;
        entry.lowPower = !!options.lowPowerIdleMode;
        entry.visual = visualFor(entry.themeData, next, entry.lowPower, entry.win.getBounds());
        send(entry);
      }
    }
    observe(entries.size > 0);
  }

  function invalidateThemes() {
    for (const entry of entries.values()) entry.key = null;
    if (last) sync(last.catalog, last.options);
  }

  function dispose() {
    disposed = true;
    last = null;
    observe(false);
    for (const entry of entries.values()) entry.win.destroy();
    entries.clear();
  }

  return { sync, invalidateThemes, dispose };
}

module.exports = { createCompanionPetRuntime };
