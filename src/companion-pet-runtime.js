"use strict";

const path = require("node:path");
const { pathToFileURL } = require("node:url");
const themeLoader = require("./theme-loader");
const { buildStateBindings, resolveVisualBinding } = require("./state-visual-resolver");
const { buildDisplaySnapshot, findMatchingDisplay } = require("./work-area");
const { getAssetRectScreen, fitViewBoxIntoRect, resolveViewBox } = require("./hit-geometry");
const { createHitboxRuntime, resolveHitBoxForSvg } = require("./state-hitbox-resolver");
const { getProportionalPixelSize } = require("./size-utils");
const {
  resolvePetOutfitPayload,
  resolvePetTintPayload,
  buildPetAccessoryPayload,
  buildPetMouthAccessoryPayload,
} = require("./pet-customization-catalog");
const { resolveAccessoryDescriptor } = require("./pet-accessory-descriptor");
const { computeStaticAccessoryLayout } = require("./pet-accessory-layout");
const { computeStableVisibleContentMargins, getRestClampMargins } = require("./visible-margins");
const { IME_EDIT_PET_FADE_OPACITY } = require("./topmost-runtime");

const PAGE = path.join(__dirname, "companion-pet.html");
const DRAG = "companion:drag";
const HIT = "companion:hit";
const POINTER = "companion:pointer";
const DISPLAY_EVENTS = ["display-added", "display-removed", "display-metrics-changed"];
// Windows does not reliably tell the page that the pointer left a window that catches the
// mouse, so there, while a pet holds the mouse for its body, the main process checks the
// cursor and sends its position once the cursor is outside the window.
const LEAVE_CHECK_MS = 100;
const EYE = "companion:eye";
const CLICK = "companion:click";
// Eye tracking polls the global cursor, so it runs slower than the leave check.
const EYE_POLL_MS = 80;
// The sleep sequence only needs second-level resolution.
const SLEEP_POLL_MS = 1000;
const SAFE_REACTION_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const SLEEP_PHASES = ["yawning", "dozing", "collapsing", "sleeping"];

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
  return { theme, bindings: buildStateBindings(theme), assets: loader.createThemeContext(theme),
    hitBoxes: createHitboxRuntime(theme) };
}

// The body rectangle in window ratios, grown to whole pixels and kept inside the window.
// The page draws the artwork with object-fit: contain into the asset rect, so the hit box is
// mapped into the letterboxed rectangle; for a square window this equals getHitRectScreen.
function bodyFor(themeData, key, file, size) {
  const bounds = { ...size, x: 0, y: 0 };
  const hitBox = resolveHitBoxForSvg(file, themeData.hitBoxes);
  if (!hitBox) return null;
  const artRect = getAssetRectScreen(themeData.theme, bounds, key, file);
  const viewBox = resolveViewBox(themeData.theme, key, file);
  if (!artRect || !viewBox) return null;
  const drawn = fitViewBoxIntoRect(artRect, viewBox);
  const scale = drawn.w / viewBox.width;
  const hit = {
    left: drawn.x + (hitBox.x - viewBox.x) * scale,
    top: drawn.y + (hitBox.y - viewBox.y) * scale,
    right: drawn.x + (hitBox.x - viewBox.x + hitBox.w) * scale,
    bottom: drawn.y + (hitBox.y - viewBox.y + hitBox.h) * scale,
  };
  if (![hit.left, hit.top, hit.right, hit.bottom].every(Number.isFinite)) return null;
  const left = Math.max(0, Math.floor(hit.left));
  const top = Math.max(0, Math.floor(hit.top));
  const right = Math.min(size.width, Math.ceil(hit.right));
  const bottom = Math.min(size.height, Math.ceil(hit.bottom));
  if (right <= left || bottom <= top) return null;
  return { left: left / size.width, top: top / size.height, right: right / size.width, bottom: bottom / size.height };
}

// Resolves one wardrobe slot against this pet's own theme: the payload the page draws, the
// placement the main process computed for it, and the animated part it may follow.
function slotFor(theme, field, payload, file, viewBox, mediaBox, stageSize) {
  if (!payload || payload.id === "none" || !payload.assetFile || !viewBox || !mediaBox) {
    return { payload, layout: null, follow: null };
  }
  const attachments = theme?.customization?.[field];
  if (!attachments) return { payload, layout: null, follow: null };
  let descriptor = null;
  try { descriptor = resolveAccessoryDescriptor({ attachments, itemId: payload.id, file }); } catch { return { payload, layout: null, follow: null }; }
  if (!descriptor || typeof descriptor !== "object" || descriptor.visibility === "hidden") {
    return { payload, layout: null, follow: null };
  }
  const frame = descriptor.staticFrame;
  let layout = null;
  if (frame && typeof frame === "object") {
    try {
      layout = computeStaticAccessoryLayout({
        mediaBox,
        viewBox,
        frame,
        accessory: { aspect: payload.aspect, widthScale: payload.widthScale, offsetY: payload.offsetY },
        stageSize,
      });
    } catch { layout = null; }
  }
  let follow = null;
  const target = descriptor.followTarget;
  if (target && typeof target === "object" && target.frame && typeof target.id === "string"
    && /^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/.test(target.id)) {
    const f = target.frame;
    if ([f.cx, f.baseY, f.width].every(Number.isFinite) && f.width > 0) {
      follow = {
        id: target.id,
        frame: { cx: f.cx, baseY: f.baseY, width: f.width },
        normalizeReflection: target.normalizeReflection === "x" ? "x" : null,
      };
    }
  }
  if (layout && layout.matrix) {
    const { a, b, c, d, e, f } = layout.matrix;
    layout = [a, b, c, d, e, f, layout.width, layout.height].every(Number.isFinite)
      ? { matrix: [a, b, c, d, e, f], width: layout.width, height: layout.height }
      : null;
  } else {
    layout = null;
  }
  return { payload, layout, follow };
}

function visualFor(themeData, state, lowPower, size, pet, options = {}) {
  const { theme, bindings, assets } = themeData;
  // The standard full-size completion artwork is bound to "attention";
  // waiting for a decision uses the separate "notification" artwork.
  let key = state;
  if (state === "happy" && !bindings.happy?.files.length) key = "attention";
  if (["thinking", "juggling", "executing"].includes(state) && !bindings[state]?.files.length) key = "working";
  // A reaction plays a specific artwork file instead of the state's own binding.
  const reactionFile = typeof options.file === "string" && options.file ? path.basename(options.file) : null;
  const file = reactionFile || resolveVisualBinding(key, bindings, { pickStateFile: files => files[0] });
  if (!file) return null;
  const paused = !reactionFile && (state === "sleeping" || (lowPower && state === "idle"));
  const scripted = !!(theme._builtin && theme.trustedRuntime?.scriptedSvgFiles?.includes(file));
  // Wardrobe is resolved against this pet's own theme, never the main pet's active theme.
  const outfit = resolvePetOutfitPayload(pet ? { [theme._id]: pet.outfit } : null, theme);
  const tint = resolvePetTintPayload(pet?.tint, theme);
  const headPayload = buildPetAccessoryPayload(pet?.accessory, theme);
  const mouthPayload = buildPetMouthAccessoryPayload(pet?.mouthAccessory, theme);
  // An outfit repaints the artwork's own SVG nodes, so that file must be document-backed.
  const needsObject = !!outfit.standing && /\.svg$/i.test(file);
  // A theme can force the document-backed channel for every SVG it ships. Imported Codex pets
  // declare rendering.svgChannel: "object" because their spritesheet animation only runs inside
  // a live SVG document; as an <img> the pet never appears.
  const forceObject = theme?.rendering?.svgChannel === "object" && /\.svg$/i.test(file);
  // Eye tracking needs the artwork's own SVG document, so those files are document-backed too.
  const tracking = theme?.eyeTracking;
  const eyeStates = tracking && tracking.enabled && Array.isArray(tracking.states) ? tracking.states : [];
  const eyeTracked = !reactionFile && !paused && eyeStates.includes(state) && /\.svg$/i.test(file);
  // Idle companion pets never run a theme's eye-tracking script.
  const object = (scripted && state !== "idle" && !paused) || forceObject || needsObject || eyeTracked;
  const rect = getAssetRectScreen(theme, { ...size, x: 0, y: 0 }, key, file);
  const body = bodyFor(themeData, key, file, size);
  const viewBox = resolveViewBox(theme, key, file);
  // The page only applies what it is handed: measuring the element box there would drift
  // whenever the drawn artwork is letterboxed inside its asset rectangle.
  const mediaBox = { x: rect.x, y: rect.y, width: rect.w, height: rect.h };
  const stageSize = { width: size.width, height: size.height };
  const accessories = {
    head: slotFor(theme, "accessories", headPayload, file, viewBox, mediaBox, stageSize),
    mouth: slotFor(theme, "mouthAccessories", mouthPayload, file, viewBox, mediaBox, stageSize),
  };
  // Following an animated body part needs the artwork's own SVG document.
  const needsFollow = !!(accessories.head.follow || accessories.mouth.follow);
  const eye = eyeTracked && tracking.ids ? {
    ids: { eyes: tracking.ids.eyes || null, body: tracking.ids.body || null, shadow: tracking.ids.shadow || null },
    bodyScale: Number.isFinite(tracking.bodyScale) ? tracking.bodyScale : 0,
    shadowStretch: Number.isFinite(tracking.shadowStretch) ? tracking.shadowStretch : 0,
    shadowShift: Number.isFinite(tracking.shadowShift) ? tracking.shadowShift : 0,
    maxOffset: Number.isFinite(tracking.maxOffset) ? tracking.maxOffset : 3,
    eyeRatioX: Number.isFinite(tracking.eyeRatioX) ? tracking.eyeRatioX : 0.5,
    eyeRatioY: Number.isFinite(tracking.eyeRatioY) ? tracking.eyeRatioY : 0.5,
  } : null;
  return {
    url: pathToFileURL(assets.resolveAssetPath(file)).href, object: object || needsFollow, paused,
    width: rect.w / size.width, height: rect.h / size.height,
    left: rect.x / size.width, top: rect.y / size.height,
    ...(body ? { body } : {}),
    outfit: outfit.standing ? outfit : null,
    tint,
    eyeId: theme?.eyeTracking?.ids?.eyes || null,
    ...(eye ? { eye } : {}),
    ...(reactionFile ? { reaction: true } : {}),
    accessories,
  };
}

function createCompanionPetRuntime({
  BrowserWindow, ipcMain, screen, Menu, popupMenu, sizes, getMainBounds, savePosition, hidePet, openManagement, t,
  loader = themeLoader, platform = process.platform, timers = globalThis,
  onShown = () => {}, onGeometryChanged = () => {},
}) {
  const entries = new Map();
  let last = null;
  let observing = false;
  let disposed = false;
  let eyeTimer = null;
  let sleepTimer = null;
  // Electron forwards mouse moves of an ignored window only on macOS and Windows.
  const forwardsMouse = platform === "darwin" || platform === "win32";
  // Only Windows was seen to drop the page's mouseleave once the window catches the mouse.
  const watchesLeave = platform === "win32";

  // ── sleep sequence ──────────────────────────────────────────────────────────
  let cursorStillSince = Date.now();
  let lastCursorPoint = null;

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

  // At a fractional Windows scale Electron reads a window back a little larger than what was
  // written, and setPosition writes that read-back size back, so a dragged pet would grow with
  // every move. The runtime therefore remembers the size it requested and always writes that.
  function applyBounds(entry, bounds) {
    entry.win.setBounds(bounds);
    entry.requestedSize = { width: bounds.width, height: bounds.height };
  }

  function reclamp() {
    for (const entry of entries.values()) {
      const b = entry.win.getBounds();
      const area = screen.getDisplayMatching(b).workArea;
      const size = resolvePixelSize(entry.pet.size, area, sizes);
      applyBounds(entry, clamp({ ...b, ...size }, area, clampOptions(entry)));
      refreshVisualIfResized(entry);
      sendPointer(entry);
    }
    onGeometryChanged();
  }

  function setIgnoringMouse(entry, ignore, force = false) {
    if (!force && entry.ignoringMouse === ignore) return;
    if (!entry.win.isDestroyed()) entry.win.setIgnoreMouseEvents(ignore, { forward: true });
    // Written after the native call: a failed one must not be short-circuited next time.
    entry.ignoringMouse = ignore;
    updateLeaveWatch(entry);
  }

  // The page reports whether the pointer is on the body only when that changes,
  // so a fallback switched on by the main process has to be combined with the
  // last report here rather than wait for another one.
  function updateMouse(entry) {
    if (!forwardsMouse) return;
    const ignore = !!entry.dodgeFallback || !entry.wantsMouse;
    // Dropping the mouse mid-drag would strand the pointer capture and lose the release.
    if (entry.drag && ignore) return;
    setIgnoringMouse(entry, ignore);
  }

  function updateLeaveWatch(entry) {
    const watch = watchesLeave && !entry.ignoringMouse && !!entry.visual?.body && !entry.win.isDestroyed();
    if (watch === !!entry.leaveTimer) return;
    if (!watch) {
      timers.clearInterval(entry.leaveTimer);
      entry.leaveTimer = null;
      return;
    }
    entry.leaveTimer = timers.setInterval(() => {
      // A drag or an open menu holds the mouse until it ends, and each sends the pointer itself.
      if (entry.drag || entry.menuOpen || entry.win.isDestroyed()) return;
      if (!pointerInWindow(entry.win)) sendPointer(entry);
    }, LEAVE_CHECK_MS);
  }

  function hit(event, inside) {
    const entry = [...entries.values()].find(item => item.win.webContents === event.sender);
    if (!entry || event.senderFrame !== event.sender.mainFrame || !forwardsMouse) return;
    entry.wantsMouse = !!inside;
    updateMouse(entry);
  }

  // While the native step back behind a text bubble is unavailable, the pet
  // fades out and lets clicks through until the overlap ends.
  function setDodgeFallback(entry, on) {
    entry.dodgeFallback = !!on;
    if (!entry.win.isDestroyed()) entry.win.setOpacity(on ? IME_EDIT_PET_FADE_OPACITY : 1);
    updateMouse(entry);
  }

  // The body in screen coordinates, or null before the first visual; without
  // a body rectangle the whole window takes the mouse, so it is the body.
  function bodyRectOnScreen(entry) {
    if (!entry.visual) return null;
    const b = entry.win.getBounds();
    const body = entry.visual.body;
    if (!body) return { x: b.x, y: b.y, width: b.width, height: b.height };
    return {
      x: b.x + body.left * b.width, y: b.y + body.top * b.height,
      width: (body.right - body.left) * b.width, height: (body.bottom - body.top) * b.height,
    };
  }

  function windows() {
    return [...entries.values()]
      .filter(entry => entry.shown && !entry.win.isDestroyed())
      .map(entry => ({
        win: entry.win,
        getBodyRect: () => bodyRectOnScreen(entry),
        setDodgeFallback: on => setDodgeFallback(entry, on),
      }));
  }

  function drag(event, phase, point) {
    const entry = [...entries.values()].find(item => item.win.webContents === event.sender);
    if (!entry || event.senderFrame !== event.sender.mainFrame) return;
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    if (phase === "start") {
      const current = entry.win.getBounds();
      // Only the start position is kept. Every move reads the size from entry.requestedSize, so a
      // reclamp or a size change during the drag still applies.
      entry.drag = { point, origin: { x: current.x, y: current.y } };
      return;
    }
    // A release whose press never arrived still ends whatever the page thinks is dragging.
    if (!entry.drag) {
      if (phase === "end") sendPointer(entry);
      return;
    }
    if (phase !== "move" && phase !== "end") return;
    const start = entry.drag;
    const b = {
      ...entry.requestedSize,
      x: Math.round(start.origin.x + point.x - start.point.x),
      y: Math.round(start.origin.y + point.y - start.point.y),
    };
    if (phase === "move") {
      applyBounds(entry, b);
      onGeometryChanged();
      return;
    }
    entry.drag = null;
    const display = screen.getDisplayMatching(b);
    const saved = clamp(b, display.workArea, clampOptions(entry));
    applyBounds(entry, saved);
    refreshVisualIfResized(entry);
    // A fallback switched on during the drag takes effect now that the mouse is released.
    updateMouse(entry);
    sendPointer(entry);
    onGeometryChanged();
    try {
      savePosition(entry.pet.id, { x: saved.x, y: saved.y, positionSaved: true, positionDisplay: buildDisplaySnapshot(display) });
    } catch (err) {
      console.warn("Could not save companion position:", err.message);
    }
  }

  function reactionEntry(theme, name) {
    const entry = theme?.reactions?.[name];
    if (!entry || typeof entry !== "object") return null;
    const file = typeof entry.file === "string" && entry.file
      ? entry.file
      : (Array.isArray(entry.files) && typeof entry.files[0] === "string" ? entry.files[0] : null);
    if (!file) return null;
    const base = path.basename(file);
    if (!SAFE_REACTION_FILE.test(base)) return null;
    return { file: base, duration: Number.isFinite(entry.duration) ? entry.duration : null };
  }

  function startReaction(entry, resolved, fallbackDuration) {
    if (!entry.themeData || !resolved || entry.win.isDestroyed()) return false;
    const duration = Math.max(500, Math.min(20000, resolved.duration || fallbackDuration));
    entry.reaction = { file: resolved.file, until: Date.now() + duration };
    if (entry.reactionTimer) timers.clearTimeout(entry.reactionTimer);
    entry.reactionTimer = timers.setTimeout(() => endReaction(entry), duration);
    refreshVisual(entry);
    send(entry);
    return true;
  }

  function endReaction(entry) {
    if (entry.reactionTimer) {
      timers.clearTimeout(entry.reactionTimer);
      entry.reactionTimer = null;
    }
    if (!entry.reaction) return;
    entry.reaction = null;
    if (entry.win.isDestroyed()) return;
    refreshVisual(entry);
    send(entry);
  }

  function eyeOffset(entry) {
    const cfg = entry.visual && entry.visual.eye;
    if (!cfg) return null;
    const b = entry.win.getBounds();
    const rectX = b.x + entry.visual.left * b.width;
    const rectY = b.y + entry.visual.top * b.height;
    const rectW = entry.visual.width * b.width;
    const rectH = entry.visual.height * b.height;
    if (![rectX, rectY, rectW, rectH].every(Number.isFinite) || rectW <= 0 || rectH <= 0) return null;
    const point = screen.getCursorScreenPoint();
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
    const relX = point.x - (rectX + rectW * cfg.eyeRatioX);
    const relY = point.y - (rectY + rectH * cfg.eyeRatioY);
    const dist = Math.hypot(relX, relY);
    if (dist < 1) return { dx: 0, dy: 0 };
    const scale = Math.min(1, dist / 300);
    const max = cfg.maxOffset;
    return {
      dx: Math.max(-max * 0.85, Math.min(max * 0.85, (relX / dist) * max * scale)),
      dy: Math.max(-max * 0.5, Math.min(max * 0.5, (relY / dist) * max * scale)),
    };
  }

  function sleepTimings(entry) {
    const t = entry.themeData?.theme?.timings || {};
    const pick = (value, fallback) => (Number.isFinite(value) && value > 0 ? value : fallback);
    return {
      yawn: pick(t.yawnDuration, 3000),
      wake: pick(t.wakeDuration, 1500),
      deep: pick(t.deepSleepTimeout, 600000),
      mouse: pick(t.mouseSleepTimeout, 60000),
      collapse: 1000,
    };
  }

  function hasStateFiles(entry, state) {
    const binding = entry.themeData?.bindings?.[state];
    return !!(binding && Array.isArray(binding.files) && binding.files.length);
  }

  function resolveSleepPhase(entry, wanted) {
    const start = Math.max(0, SLEEP_PHASES.indexOf(wanted));
    for (let i = start; i < SLEEP_PHASES.length; i++) if (hasStateFiles(entry, SLEEP_PHASES[i])) return SLEEP_PHASES[i];
    return null;
  }

  function displayState(entry) {
    const projected = entry.projected || "idle";
    return projected === "idle" ? (entry.sleepPhase || "idle") : projected;
  }

  function applyDisplayState(entry) {
    const next = displayState(entry);
    if (entry.state === next) return;
    entry.state = next;
    if (entry.win.isDestroyed()) return;
    refreshVisual(entry);
    send(entry);
  }

  function setSleepPhase(entry, phase, duration) {
    entry.sleepPhase = phase;
    entry.sleepUntil = phase ? Date.now() + duration : 0;
    applyDisplayState(entry);
  }

  function pollSleep() {
    const now = Date.now();
    const point = screen.getCursorScreenPoint();
    if (point && (!lastCursorPoint || point.x !== lastCursorPoint.x || point.y !== lastCursorPoint.y)) {
      lastCursorPoint = { x: point.x, y: point.y };
      cursorStillSince = now;
    }
    for (const entry of entries.values()) {
      if (entry.win.isDestroyed() || entry.reaction) continue;
      const timings = sleepTimings(entry);
      const projected = entry.projected || "idle";
      if (projected !== "idle") {
        if (!entry.sleepPhase) continue;
        if (entry.sleepPhase === "waking") {
          if (now >= entry.sleepUntil) setSleepPhase(entry, null, 0);
          continue;
        }
        // Real work wakes the pet through the theme's wake artwork when it has one.
        if (hasStateFiles(entry, "waking")) setSleepPhase(entry, "waking", timings.wake);
        else setSleepPhase(entry, null, 0);
        continue;
      }
      const phase = entry.sleepPhase;
      if (phase === "waking") {
        if (now >= entry.sleepUntil) setSleepPhase(entry, null, 0);
        continue;
      }
      if (!phase) {
        if (now - cursorStillSince < timings.mouse) continue;
        const direct = entry.themeData?.theme?.sleepSequence?.mode === "direct";
        const first = resolveSleepPhase(entry, direct ? "sleeping" : "yawning");
        if (!first) continue;
        setSleepPhase(entry, first, first === "yawning" ? timings.yawn : (first === "dozing" ? timings.deep : timings.collapse));
        continue;
      }
      if (now < entry.sleepUntil) continue;
      if (phase === "yawning") {
        const next = resolveSleepPhase(entry, "dozing");
        setSleepPhase(entry, next, next === "dozing" ? timings.deep : (next === "collapsing" ? timings.collapse : 0));
      } else if (phase === "dozing") {
        const next = resolveSleepPhase(entry, "collapsing");
        setSleepPhase(entry, next, next === "collapsing" ? timings.collapse : 0);
      } else if (phase === "collapsing") {
        setSleepPhase(entry, resolveSleepPhase(entry, "sleeping"), 0);
      }
    }
  }

  function pollEyes() {
    for (const entry of entries.values()) {
      if (!entry.ready || entry.win.isDestroyed() || entry.reaction) continue;
      const offset = eyeOffset(entry);
      if (!offset) continue;
      const dx = Math.round(offset.dx * 100) / 100;
      const dy = Math.round(offset.dy * 100) / 100;
      if (entry.eye && entry.eye.dx === dx && entry.eye.dy === dy) continue;
      entry.eye = { dx, dy };
      entry.win.webContents.send(EYE, dx, dy);
    }
  }

  // The page counts clicks and reports the resolved gesture; the file is chosen here so the
  // page can never ask for an arbitrary asset.
  function click(event, payload) {
    const entry = [...entries.values()].find(item => item.win.webContents === event.sender);
    if (!entry || event.senderFrame !== event.sender.mainFrame) return;
    const kind = payload && payload.kind;
    if (kind !== "double" && kind !== "flail") return;
    const theme = entry.themeData?.theme;
    if (kind === "flail") {
      startReaction(entry, reactionEntry(theme, "double"), 3500);
      return;
    }
    const annoyed = reactionEntry(theme, "annoyed");
    const side = reactionEntry(theme, payload && payload.side === "left" ? "clickLeft" : "clickRight");
    const resolved = Math.random() < 0.5 && annoyed ? annoyed : (side || annoyed);
    startReaction(entry, resolved, resolved === annoyed ? 3500 : 2500);
  }

  function observe(active) {
    if (observing === active) return;
    observing = active;
    const method = active ? "on" : "removeListener";
    ipcMain[method](DRAG, drag);
    ipcMain[method](HIT, hit);
    ipcMain[method](CLICK, click);
    for (const event of DISPLAY_EVENTS) screen[method](event, reclamp);
    // unref: these polls must never be the reason a process stays alive.
    if (active && !eyeTimer) {
      eyeTimer = timers.setInterval(pollEyes, EYE_POLL_MS);
      if (eyeTimer && typeof eyeTimer.unref === "function") eyeTimer.unref();
    }
    if (active && !sleepTimer) {
      sleepTimer = timers.setInterval(pollSleep, SLEEP_POLL_MS);
      if (sleepTimer && typeof sleepTimer.unref === "function") sleepTimer.unref();
    }
    if (!active && eyeTimer) {
      timers.clearInterval(eyeTimer);
      eyeTimer = null;
    }
    if (!active && sleepTimer) {
      timers.clearInterval(sleepTimer);
      sleepTimer = null;
    }
  }

  // Deliberately the size read back from the window, not the requested one: the page sees the
  // window as it really is, so the pointer and body ratios have to follow the real size.
  function pointerInWindow(win) {
    const b = win.getBounds();
    const p = screen.getCursorScreenPoint();
    if (p.x < b.x || p.y < b.y || p.x >= b.x + b.width || p.y >= b.y + b.height) return null;
    return { x: (p.x - b.x) / b.width, y: (p.y - b.y) / b.height };
  }

  function send(entry) {
    if (entry.ready && entry.visual) entry.win.webContents.send("companion:visual", { ...entry.visual, pointer: pointerInWindow(entry.win) });
  }

  // The page judges the pointer against the window as it last heard of it, so tell it again
  // whenever the window moved or resized without the pointer moving.
  function sendPointer(entry) {
    if (entry.ready && !entry.win.isDestroyed()) entry.win.webContents.send(POINTER, pointerInWindow(entry.win));
  }

  function refreshVisual(entry) {
    const bounds = entry.win.getBounds();
    const reaction = entry.reaction && entry.reaction.until > Date.now() ? entry.reaction : null;
    entry.visual = visualFor(entry.themeData, entry.state, entry.lowPower, bounds, entry.pet,
      reaction ? { file: reaction.file } : {});
    // Without click-through (Linux) the whole window stays draggable, so the page must not
    // treat anything as transparent.
    if (entry.visual && !forwardsMouse) delete entry.visual.body;
    entry.visualSize = { width: bounds.width, height: bounds.height };
    updateLeaveWatch(entry);
  }

  // The body rectangle is in window ratios, so a new size means a new rectangle.
  function refreshVisualIfResized(entry) {
    if (!entry.visualSize) return;
    const bounds = entry.win.getBounds();
    if (bounds.width === entry.visualSize.width && bounds.height === entry.visualSize.height) return;
    refreshVisual(entry);
    send(entry);
  }

  function open(pet, options) {
    const bounds = getBounds(pet, !!options.allowEdgePinning);
    const win = new BrowserWindow({
      ...bounds, title: pet.name, show: false, frame: false, transparent: true, skipTaskbar: true,
      alwaysOnTop: !!options.alwaysOnTop, focusable: false, hasShadow: false, resizable: false,
      fullscreenable: false, maximizable: false, minimizable: false, autoHideMenuBar: true,
      ...(platform === "darwin" ? { type: "panel", roundedCorners: false } : {}),
      webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true,
        preload: path.join(__dirname, "preload-companion-pet.js") },
    });
    const entry = { win, pet, ready: false, shown: false, top: !!options.alwaysOnTop, ignoringMouse: true, wantsMouse: false,
      requestedSize: { width: bounds.width, height: bounds.height },
      projected: "idle", sleepPhase: null, sleepUntil: 0, reaction: null, reactionTimer: null, eye: null };
    entries.set(pet.id, entry);
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", event => event.preventDefault());
    win.webContents.on("context-menu", () => {
      // While the menu is open, or still waiting to open, the window keeps the mouse, so the
      // leave check must not cut in, and a second menu is not opened.
      if (entry.menuOpen) return;
      entry.menuOpen = true;
      const onClose = () => {
        entry.menuOpen = false;
        sendPointer(entry);
      };
      const menu = Menu.buildFromTemplate([
        { label: entry.pet.name, enabled: false },
        { label: t("companionManageInSettings"), click: () => openManagement() },
        { label: t("companionHide"), click: () => {
          try { hidePet(pet.id); }
          catch (err) { console.warn("Could not hide companion:", err.message); }
        } },
      ]);
      if (platform === "win32") {
        // On Windows a menu opened by an app that is not in the foreground stays open when
        // the user clicks elsewhere, so it is opened from the main pet's focusable host
        // window instead. macOS is left alone: showing and focusing that host would take
        // the focus away from the program the user is working in.
        if (!popupMenu(menu, onClose)) entry.menuOpen = false;
      } else {
        menu.popup({ window: win, callback: onClose });
      }
    });
    win.webContents.on("did-finish-load", () => {
      if (win.isDestroyed()) return;
      entry.ready = true;
      // The window is mostly transparent: let clicks there reach the apps behind it until
      // the page reports that the pointer is on the body. Linux keeps catching the whole window.
      // A reloaded page starts from "outside", so the native state is forced to match the cache.
      // It also forgets a drag in progress and never sends its end, so the drag ends here.
      entry.wantsMouse = false;
      entry.drag = null;
      if (forwardsMouse) setIgnoringMouse(entry, true, true);
      send(entry);
      win.showInactive();
      entry.shown = true;
      // On macOS the window level is set by the main process as soon as the window is up.
      if (platform === "darwin") onShown(win);
    });
    win.on("closed", () => {
      timers.clearInterval(entry.leaveTimer);
      entry.leaveTimer = null;
      if (entry.reactionTimer) {
        timers.clearTimeout(entry.reactionTimer);
        entry.reactionTimer = null;
      }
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
    // A resize, a new theme or a new state can each change the body rectangle, and several
    // can happen in one round; the geometry is reported once, after the last visual is in.
    let geometryChanged = false;
    for (const [id, entry] of entries) if (!ids.has(id)) entry.win.destroy();
    for (const pet of visible) {
      const entry = entries.get(pet.id) || open(pet, options);
      if (entry.pet.name !== pet.name) entry.win.setTitle(pet.name);
      if (entry.pet.size !== pet.size) {
        const b = entry.win.getBounds();
        const area = screen.getDisplayMatching(b).workArea;
        applyBounds(entry, clamp({ ...b, ...resolvePixelSize(pet.size, area, sizes) }, area, clampOptions(entry, allowEdgePinning)));
        refreshVisualIfResized(entry);
        sendPointer(entry);
        geometryChanged = true;
      } else if (prevEdgePinning && !allowEdgePinning) {
        const b = entry.win.getBounds();
        applyBounds(entry, clamp({ ...b, ...entry.requestedSize }, screen.getDisplayMatching(b).workArea, clampOptions(entry, false)));
        refreshVisualIfResized(entry);
        sendPointer(entry);
        geometryChanged = true;
      }
      entry.pet = pet;
      // On macOS always-on-top is fixed at launch, so this only runs on Windows and Linux;
      // a runtime switch there would have to go through the level replay instead.
      if (entry.top !== !!options.alwaysOnTop) {
        entry.top = !!options.alwaysOnTop;
        entry.win.setAlwaysOnTop(entry.top);
      }
      const key = JSON.stringify([pet.theme, pet.variant, !!options.dark]);
      if (entry.key !== key) {
        entry.themeData = loadVisualTheme(pet.theme, pet.variant, options.dark, loader);
        entry.key = key;
        entry.state = null;
        entry.sleepPhase = null;
        entry.sleepUntil = 0;
        geometryChanged = true;
      }
      const state = options.states instanceof Map ? options.states.get(pet.id) : options.states?.[pet.id];
      entry.projected = state || "idle";
      const next = displayState(entry);
      // A wardrobe change repaints the same artwork, so it refreshes without reloading the theme.
      const customKey = JSON.stringify([pet.outfit, pet.tint, pet.accessory, pet.mouthAccessory]);
      if (entry.state !== next || entry.lowPower !== !!options.lowPowerIdleMode || entry.customKey !== customKey) {
        entry.state = next;
        entry.lowPower = !!options.lowPowerIdleMode;
        entry.customKey = customKey;
        refreshVisual(entry);
        send(entry);
        geometryChanged = true;
      }
    }
    if (geometryChanged) onGeometryChanged();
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

  return { sync, invalidateThemes, dispose, windows };
}

module.exports = { createCompanionPetRuntime };
