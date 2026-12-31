"use strict";

const path = require("node:path");
const { pathToFileURL } = require("node:url");
const themeLoader = require("./theme-loader");
const { buildStateBindings, resolveVisualBinding } = require("./state-visual-resolver");
const { buildDisplaySnapshot, findMatchingDisplay } = require("./work-area");
const { getAssetRectScreen, fitViewBoxIntoRect, resolveViewBox, usesObjectChannel } = require("./hit-geometry");
const { createHitboxRuntime, resolveHitBoxForSvg } = require("./state-hitbox-resolver");
const { getProportionalPixelSize } = require("./size-utils");
const miniGeometry = require("./companion-mini-geometry");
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
const { getRightSideMirrorFiles, resolveMirroredFile } = require("./mirrored-files");
const { createIdleActivityController } = require("./idle-activity");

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
// Spin detection: circling the cursor around a pet makes it dizzy, exactly as the main pet's
// src/tick.js does. Two full circles of signed angular displacement, measured around the
// eye-tracking origin, and only while the pet rests in plain idle.
const SPIN_THRESHOLD = Math.PI * 4;
const SPIN_IDLE_RESET_MS = 500;
const SPIN_MIN_RADIUS = 24;
const DIZZY_COOLDOWN_MS = 12000;
// An idle pet plays one random beat from its theme's idle pool once the cursor has been still
// for the theme's mouseIdleTimeout, then returns to rest. Each idle period gets one attempt.
const IDLE_LOOK_DEFAULT_DURATION_MS = 6500;
// Docking: a pet released this close to a screen edge snaps into the corner and peeks out while
// the pointer is over it.
const MINI_CLIP = "companion:mini-clip";
const MINI_MODE = "companion:mini-mode-change";
// Peek transitions are rate limited so a pet straddling two displays can never oscillate.
const MINI_TOGGLE_COOLDOWN_MS = 250;
const MINI_MIN_DISPLAY_MS = 400;
const MINI_AUTO_RETURN_MS = 4000;
// The main pet's state mapping for a docked pet.
const MINI_STATES = {
  notification: "mini-alert",
  attention: "mini-happy",
  happy: "mini-happy",
  working: "mini-working",
  executing: "mini-working",
  thinking: "mini-working",
  juggling: "mini-working",
  idle: "mini-idle",
  sleeping: "mini-sleep",
};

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
  // A docked pet plays the theme's own mini artwork; the caller already resolved the mini state.
  const mini = options.mini === true;
  const effective = typeof options.state === "string" && options.state ? options.state : state;
  // The standard full-size completion artwork is bound to "attention";
  // waiting for a decision uses the separate "notification" artwork.
  let key = effective;
  if (!mini) {
    if (effective === "happy" && !bindings.happy?.files.length) key = "attention";
    if (["thinking", "juggling", "executing"].includes(effective) && !bindings[effective]?.files.length) key = "working";
  } else if (!bindings[effective]?.files?.length) {
    key = "mini-idle";
  }
  // A reaction plays a specific artwork file instead of the state's own binding.
  const reactionFile = typeof options.file === "string" && options.file ? path.basename(options.file) : null;
  let file = reactionFile || resolveVisualBinding(key, bindings, { pickStateFile: files => files[0] });
  if (!file) return null;
  // An idle animation that opts into mirroring plays mirrored while the pet sits on the right
  // half of its display; a theme may ship a pre-mirrored variant for glyphs that read backwards.
  const rightSideMirrorFiles = mini ? [] : getRightSideMirrorFiles(theme);
  const petOnRightSide = options.petOnRightSide === true;
  const mirrored = !mini && effective === "idle" && petOnRightSide && rightSideMirrorFiles.includes(file);
  if (mirrored) file = resolveMirroredFile(theme, file, true);
  const paused = !reactionFile && (effective === "sleeping" || (lowPower && effective === "idle"));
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
  const eyeTracked = !reactionFile && !paused && eyeStates.includes(effective) && /\.svg$/i.test(file);
  // Mini artwork and explicitly requested files follow the theme's own channel rules, exactly
  // like the main pet's renderer: a file listed in rendering.objectChannelFiles only animates
  // inside a live SVG document.
  const objectChannel = (mini || !!reactionFile) && usesObjectChannel(theme, key, file);
  // Idle companion pets never run a theme's eye-tracking script.
  const object = (scripted && effective !== "idle" && !paused) || forceObject || needsObject || eyeTracked || objectChannel;
  const rect = getAssetRectScreen(theme, { ...size, x: 0, y: 0 }, key, file);
  const body = bodyFor(themeData, key, file, size);
  const viewBox = resolveViewBox(theme, key, file);
  // Mini artwork is laid out by objectScale, and <object>/<img> use two different boxes. The page
  // applies the ratios; the wardrobe layout is computed against the element box of the channel
  // the page will actually use.
  const objectScale = mini ? miniGeometry.objectScaleBox(theme, file, size, viewBox) : null;
  // The page only applies what it is handed: measuring the element box there would drift
  // whenever the drawn artwork is letterboxed inside its asset rectangle.
  const mediaBoxFor = objectChannel => (objectScale
    ? objectScale.boxFor(objectChannel)
    : { x: rect.x, y: rect.y, width: rect.w, height: rect.h });
  const stageSize = { width: size.width, height: size.height };
  const accessoriesFor = objectChannel => {
    const mediaBox = mediaBoxFor(objectChannel);
    return {
      head: slotFor(theme, "accessories", headPayload, file, viewBox, mediaBox, stageSize),
      mouth: slotFor(theme, "mouthAccessories", mouthPayload, file, viewBox, mediaBox, stageSize),
    };
  };
  let accessories = accessoriesFor(object);
  // Following an animated body part needs the artwork's own SVG document.
  let needsFollow = !!(accessories.head.follow || accessories.mouth.follow);
  if (needsFollow && !object) {
    // The page will use the document channel after all, so the wardrobe is laid out against it.
    accessories = accessoriesFor(true);
    needsFollow = !!(accessories.head.follow || accessories.mouth.follow);
  }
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
    file, state: key,
    width: rect.w / size.width, height: rect.h / size.height,
    left: rect.x / size.width, top: rect.y / size.height,
    ...(body ? { body } : {}),
    outfit: outfit.standing ? outfit : null,
    tint,
    eyeId: theme?.eyeTracking?.ids?.eyes || null,
    ...(eye ? { eye } : {}),
    ...(reactionFile ? { reaction: true } : {}),
    ...(objectScale ? { objectScale: { object: objectScale.object, img: objectScale.img } } : {}),
    // The page composes the asset-direction flip from the same rule the main pet uses.
    petOnRightSide,
    rightSideMirrorFiles,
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
  // Easter egg cooldowns are per theme and artwork, shared by every pet using that theme.
  const easterEggPlayedAt = new Map();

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
    const rect = {
      x: Math.round(bounds.x), y: Math.round(bounds.y),
      width: Math.round(bounds.width), height: Math.round(bounds.height),
    };
    entry.logical = rect;
    entry.requestedSize = { width: rect.width, height: rect.height };
    if (entry.win.isDestroyed()) return;
    entry.win.setBounds(rect);
  }

  function sameRect(a, b) {
    return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
  }

  function topologySignature(displays) {
    return (displays || []).map(d => {
      const b = d && d.bounds;
      const w = d && d.workArea;
      return [d && d.id, b && b.x, b && b.y, b && b.width, b && b.height,
        w && w.x, w && w.y, w && w.width, w && w.height].join(",");
    }).join("|");
  }

  // One logical rect per pet is the truth while it is docked. Every reader (seam clip, pointer,
  // eye offset, body rectangle) uses it and the physical window is reconciled towards it, so a
  // frame the OS happened to drop can never make a docked edge look like it moved.
  function logicalBounds(entry) {
    if (!entry.logical) {
      const b = entry.win.getBounds();
      entry.logical = { x: b.x, y: b.y, width: b.width, height: b.height };
    }
    return entry.logical;
  }

  // Ask the OS for the logical rect; a bounded retry covers a dropped intermediate frame, and
  // adopting the physical rect afterwards keeps the two from disagreeing forever.
  function reconcile(entry, attempts = 3) {
    if (entry.win.isDestroyed()) return;
    const want = logicalBounds(entry);
    let actual = entry.win.getBounds();
    for (let i = 0; i < attempts; i++) {
      if (sameRect(actual, want)) return;
      entry.win.setBounds(want);
      actual = entry.win.getBounds();
    }
    if (sameRect(actual, want)) return;
    // A docked pet keeps its snap as the truth: adopting a refused position would make every
    // later animation start from the gap and land back in it.
    if (entry.mini && entry.mini.snap) return;
    entry.logical = { x: actual.x, y: actual.y, width: actual.width, height: actual.height };
    entry.requestedSize = { width: actual.width, height: actual.height };
  }

  function reclamp() {
    const displays = screen.getAllDisplays();
    const signature = topologySignature(displays);
    for (const entry of entries.values()) {
      const b = logicalBounds(entry);
      const area = screen.getDisplayMatching(b).workArea;
      const size = resolvePixelSize(entry.pet.size, area, sizes);
      const mini = entry.mini;
      if (mini && !mini.exiting && mini.snap) {
        // Only a real topology change may move a docked pet. Otherwise the frozen snap rect
        // stands and the window is merely reconciled towards it.
        if (signature !== mini.topology) {
          const display = displays.find(item => item && item.id === mini.displayId) || null;
          if (display) {
            const snapSize = { width: mini.snap.width, height: mini.snap.height };
            mini.workArea = display.workArea;
            const x = miniGeometry.calcMiniX(display.workArea, snapSize, mini.edge, mini.ratio);
            const y = miniGeometry.clampMiniY(display.workArea, mini.snap.y, snapSize.height);
            mini.snap = { x, y, width: snapSize.width, height: snapSize.height };
            mini.currentMiniX = x;
            mini.seamBoundary = seamBoundaryFor(display, mini.edge, { y, height: snapSize.height }, displays);
          }
          mini.topology = signature;
        }
        const snap = mini.snap;
        const target = mini.peeked
          ? { width: snap.width, height: snap.height, y: snap.y,
            x: miniGeometry.peekTargetX(snap.x, mini.edge, miniGeometry.peekMotion(entry.themeData && entry.themeData.theme, snap, "peek").offset) }
          : { width: snap.width, height: snap.height, x: snap.x, y: snap.y };
        // Same rule as the main pet: never rewrite a rect the window already has.
        if (!sameRect(b, target)) applyBounds(entry, target);
        reconcile(entry);
        emitMini(entry);
      } else {
        applyBounds(entry, clamp({ ...b, ...size }, area, clampOptions(entry)));
      }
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
      if (!pointerInWindow(entry)) sendPointer(entry);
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
    const b = logicalBounds(entry);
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
    // A docked pet is not draggable; a click is what brings it back out.
    if (entry.mini && !entry.mini.exiting) return;
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    if (phase === "start") {
      const current = logicalBounds(entry);
      // Grabbing a pet that is still flying out of a corner drops the mini context entirely, so
      // the page never keeps a stale seam clip or mirror.
      abortMini(entry);
      // Only the start position is kept. Every move reads the size from entry.requestedSize, so a
      // reclamp or a size change during the drag still applies.
      entry.drag = { point, origin: { x: current.x, y: current.y }, lastX: point.x };
      return;
    }
    // A release whose press never arrived still ends whatever the page thinks is dragging.
    if (!entry.drag) {
      if (phase === "end") {
        endDragReaction(entry);
        sendPointer(entry);
      }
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
      // The drag pose follows the direction of travel, like the main pet's hit window does.
      const stepDx = point.x - start.lastX;
      if (stepDx !== 0) setDragReaction(entry, stepDx < 0 ? "left" : "right");
      start.lastX = point.x;
      applyBounds(entry, b);
      onGeometryChanged();
      return;
    }
    entry.drag = null;
    endDragReaction(entry);
    const display = screen.getDisplayMatching(b);
    const saved = clamp(b, display.workArea, clampOptions(entry));
    applyBounds(entry, saved);
    // The corner is judged against where the pet was released, not against the clamped rect: a
    // window that never rests past an edge could otherwise never reach the snap zone.
    updateMiniFromDrag(entry, b);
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
    const b = logicalBounds(entry);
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

  // ── idle activities ───────────────────────────────────────────────────────
  // The main pet's opt-in idle activity mode, reused unchanged: the controller owns the schedule,
  // the excluded states and the duration jitter, and this adapter only maps its hooks onto one
  // companion pet. The logical state stays idle throughout; only the artwork changes.

  // A beat must never take over from anything that owns the pet's artwork or its window.
  function canPlayIdleActivity(entry) {
    if (!entry.ready || entry.win.isDestroyed()) return false;
    if (entry.reaction || entry.dragReaction || entry.drag || entry.mini) return false;
    if (entry.menuOpen || entry.idleActivityFile) return false;
    if (displayState(entry) !== "idle") return false;
    // The sleep sequence is about to interrupt, so a beat started now would be cut short.
    const sleepTimeout = entry.themeData?.theme?.timings?.mouseSleepTimeout;
    if (Number.isFinite(sleepTimeout) && sleepTimeout > 0 && Date.now() - cursorStillSince >= sleepTimeout) return false;
    return true;
  }

  function createIdleActivity(entry) {
    return createIdleActivityController({
      getTheme: () => entry.themeData?.theme || null,
      getCurrentState: () => displayState(entry),
      canPlay: () => canPlayIdleActivity(entry),
      restoreIdleVisual: () => {
        entry.idleActivityFile = null;
        if (entry.win.isDestroyed()) return;
        refreshVisual(entry);
        send(entry);
      },
      // Every visual the page is sent carries a generation, so a beat that a real state change
      // already superseded never restores itself over the newer artwork.
      isVisualGenerationCurrent: generation => entry.visualGeneration === generation,
      sendToRenderer: (_channel, _state, file, options) => {
        const safe = safeArtwork(file);
        if (!safe || entry.win.isDestroyed()) return null;
        entry.idleActivityFile = safe;
        refreshVisual(entry);
        send(entry);
        const generation = entry.visualGeneration;
        // The page has no settlement channel of its own, so the send is the commit.
        if (options && typeof options.onLogicalSettlement === "function") {
          options.onLogicalSettlement({ status: "committed", visualGeneration: generation });
        }
        return { visualGeneration: generation };
      },
      setTimer: (fn, ms) => timers.setTimeout(fn, ms),
      clearTimer: id => timers.clearTimeout(id),
    });
  }

  // ── dizzy ─────────────────────────────────────────────────────────────────

  // Dizzy needs both halves the main pet requires: artwork for the state, and a positive
  // auto-return so the pet cannot stay dizzy forever.
  function supportsDizzy(entry) {
    const theme = entry.themeData?.theme;
    const files = theme?.states?.dizzy;
    const autoReturn = theme?.timings?.autoReturn?.dizzy;
    return !!(Array.isArray(files) && files.length > 0 && Number.isFinite(autoReturn) && autoReturn > 0);
  }

  // The eye-tracking origin the spin is measured around, in screen coordinates.
  function eyeOrigin(entry) {
    const visual = entry.visual;
    const tracking = entry.themeData?.theme?.eyeTracking;
    if (!visual || !tracking) return null;
    const b = logicalBounds(entry);
    const rectX = b.x + visual.left * b.width;
    const rectY = b.y + visual.top * b.height;
    const rectW = visual.width * b.width;
    const rectH = visual.height * b.height;
    if (![rectX, rectY, rectW, rectH].every(Number.isFinite) || rectW <= 0 || rectH <= 0) return null;
    return {
      x: rectX + rectW * (Number.isFinite(tracking.eyeRatioX) ? tracking.eyeRatioX : 0.5),
      y: rectY + rectH * (Number.isFinite(tracking.eyeRatioY) ? tracking.eyeRatioY : 0.5),
    };
  }

  function resetSpin(entry) {
    entry.spin.angle = null;
    entry.spin.accumulated = 0;
    entry.spin.lastAt = 0;
  }

  function startDizzy(entry) {
    const autoReturn = entry.themeData?.theme?.timings?.autoReturn?.dizzy;
    if (!Number.isFinite(autoReturn) || autoReturn <= 0) return;
    entry.dizzyUntil = Date.now() + autoReturn;
    // The eyes rest while the pet is dizzy, exactly as the main pet sends eye-move 0,0.
    entry.eye = { dx: 0, dy: 0 };
    if (!entry.win.isDestroyed()) entry.win.webContents.send(EYE, 0, 0);
    applyDisplayState(entry);
    if (entry.dizzyTimer) timers.clearTimeout(entry.dizzyTimer);
    entry.dizzyTimer = timers.setTimeout(() => endDizzy(entry), autoReturn);
  }

  function endDizzy(entry) {
    entry.dizzyTimer = null;
    entry.dizzyUntil = 0;
    if (entry.win.isDestroyed()) return;
    applyDisplayState(entry);
  }

  // Signed angular displacement around the eye origin: circling one way builds toward the
  // threshold while back-and-forth wiggling cancels out. The meter restarts after a pause or
  // when the cursor is too close to the origin, where the angle is mostly jitter.
  function updateSpin(entry) {
    if (!supportsDizzy(entry)) return;
    if (entry.mini || entry.reaction || entry.dragReaction || entry.drag) return;
    if (displayState(entry) !== "idle") {
      resetSpin(entry);
      return;
    }
    const origin = eyeOrigin(entry);
    if (!origin) return;
    const point = screen.getCursorScreenPoint();
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    const relX = point.x - origin.x;
    const relY = point.y - origin.y;
    const now = Date.now();
    const spin = entry.spin;
    if (Math.hypot(relX, relY) < SPIN_MIN_RADIUS) {
      spin.angle = null;
      spin.accumulated = 0;
    } else {
      const angle = Math.atan2(relY, relX);
      const stalled = spin.lastAt > 0 && (now - spin.lastAt) > SPIN_IDLE_RESET_MS;
      if (spin.angle === null || stalled) {
        spin.accumulated = 0;
      } else {
        let delta = angle - spin.angle;
        if (delta > Math.PI) delta -= 2 * Math.PI;
        if (delta < -Math.PI) delta += 2 * Math.PI;
        spin.accumulated += delta;
        if (Math.abs(spin.accumulated) >= SPIN_THRESHOLD && now > spin.cooldownUntil) {
          spin.accumulated = 0;
          spin.angle = null;
          spin.lastAt = 0;
          spin.cooldownUntil = now + DIZZY_COOLDOWN_MS;
          startDizzy(entry);
          return;
        }
      }
      spin.angle = angle;
    }
    spin.lastAt = now;
  }

  // ── idle beats ────────────────────────────────────────────────────────────

  function safeArtwork(file) {
    if (typeof file !== "string" || !file) return null;
    const base = path.basename(file);
    return SAFE_REACTION_FILE.test(base) ? base : null;
  }

  function idlePool(entry) {
    const pool = entry.themeData?.theme?.idleAnimations;
    if (!Array.isArray(pool)) return [];
    return pool
      .map(item => (item && typeof item === "object" ? {
        file: safeArtwork(item.file),
        duration: Number.isFinite(item.duration) && item.duration > 0 ? item.duration : IDLE_LOOK_DEFAULT_DURATION_MS,
      } : null))
      .filter(item => item && item.file);
  }

  // An easter egg only plays for the exact wardrobe combination it asks for, and only once per
  // cooldown; the chance roll is what keeps it a surprise.
  function chooseEasterEgg(entry) {
    const eggs = entry.themeData?.theme?.idleEasterEggs;
    if (!Array.isArray(eggs)) return null;
    const now = Date.now();
    const eligible = [];
    for (const egg of eggs) {
      if (!egg || typeof egg !== "object") continue;
      const file = safeArtwork(egg.file);
      if (!file) continue;
      const requires = egg.requiresAccessories;
      if (!requires || typeof requires !== "object") continue;
      if (requires.head !== entry.pet.accessory || requires.mouth !== entry.pet.mouthAccessory) continue;
      const key = `${entry.themeData.theme._id || ""}|${file}`;
      const lastPlayedAt = easterEggPlayedAt.get(key);
      const cooldownMs = Number.isFinite(egg.cooldownMs) ? egg.cooldownMs : 0;
      if (Number.isFinite(lastPlayedAt) && now < lastPlayedAt + cooldownMs) continue;
      eligible.push({
        file,
        key,
        duration: Number.isFinite(egg.duration) && egg.duration > 0 ? egg.duration : IDLE_LOOK_DEFAULT_DURATION_MS,
      });
    }
    if (!eligible.length) return null;
    const pick = eligible[Math.floor(Math.random() * eligible.length)];
    const chance = Number.isFinite(eggs.find(egg => egg && safeArtwork(egg.file) === pick.file)?.chance)
      ? eggs.find(egg => egg && safeArtwork(egg.file) === pick.file).chance
      : 1;
    if (Math.random() >= chance) return null;
    return pick;
  }

  // One beat per idle period: the cursor has been still for the theme's mouseIdleTimeout and the
  // pet is resting in plain idle with nothing else owning its artwork.
  function maybePlayIdleBeat(entry, now) {
    if (entry.idleLookPlayed) return;
    if (entry.reaction || entry.dragReaction || entry.drag || entry.mini) return;
    if (displayState(entry) !== "idle") return;
    const timeout = entry.themeData?.theme?.timings?.mouseIdleTimeout;
    if (!Number.isFinite(timeout) || timeout <= 0) return;
    if (now - cursorStillSince < timeout) return;
    entry.idleLookPlayed = true;
    const egg = chooseEasterEgg(entry);
    if (egg) {
      easterEggPlayedAt.set(egg.key, now);
      startReaction(entry, egg, IDLE_LOOK_DEFAULT_DURATION_MS);
      return;
    }
    const pool = idlePool(entry);
    if (!pool.length) return;
    startReaction(entry, pool[Math.floor(Math.random() * pool.length)], IDLE_LOOK_DEFAULT_DURATION_MS);
  }

  // ── drag reaction ─────────────────────────────────────────────────────────

  function dragReactionFile(entry, direction) {
    const drag = entry.themeData?.theme?.reactions?.drag;
    if (!drag || typeof drag !== "object") return null;
    if (direction === "left" && typeof drag.fileLeft === "string") return safeArtwork(drag.fileLeft);
    if (direction === "right" && typeof drag.fileRight === "string") return safeArtwork(drag.fileRight);
    return safeArtwork(drag.file);
  }

  function setDragReaction(entry, direction) {
    const file = dragReactionFile(entry, direction);
    if (!file) return;
    if (entry.dragReaction && entry.dragReaction.file === file) return;
    entry.dragReaction = { file };
    if (entry.win.isDestroyed()) return;
    refreshVisual(entry);
    send(entry);
  }

  function endDragReaction(entry) {
    if (!entry.dragReaction) return;
    entry.dragReaction = null;
    if (entry.win.isDestroyed()) return;
    refreshVisual(entry);
    send(entry);
  }

  function petOnRightSide(entry) {
    const b = logicalBounds(entry);
    const display = screen.getDisplayMatching(b);
    const bounds = display && display.bounds;
    if (!bounds || !(bounds.width > 0)) return false;
    return b.x + b.width / 2 > bounds.x + bounds.width / 2;
  }

  function resolveSleepPhase(entry, wanted) {
    const start = Math.max(0, SLEEP_PHASES.indexOf(wanted));
    for (let i = start; i < SLEEP_PHASES.length; i++) if (hasStateFiles(entry, SLEEP_PHASES[i])) return SLEEP_PHASES[i];
    return null;
  }

  function displayState(entry) {
    // Dizzy is a real state with its own artwork and its own auto-return, so it outranks the
    // resting idle pose for as long as it lasts.
    if (entry.dizzyUntil && Date.now() < entry.dizzyUntil) return "dizzy";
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
    const moved = !!point && (!lastCursorPoint || point.x !== lastCursorPoint.x || point.y !== lastCursorPoint.y);
    if (moved) {
      lastCursorPoint = { x: point.x, y: point.y };
      cursorStillSince = now;
    }
    for (const entry of entries.values()) {
      if (entry.win.isDestroyed() || entry.reaction) continue;
      // A cursor move starts a fresh idle period, so the next passive beat may play again. The
      // idle activity clock is deliberately not reset here: the main pet only re-arms it on a
      // real idle entry, so a user who nudges the mouse now and then still gets a beat.
      if (moved) entry.idleLookPlayed = false;
      // Entering idle re-arms the idle activity's first-delay clock, exactly as the main pet's
      // enteredIdle branch does.
      const idleNow = displayState(entry) === "idle";
      if (idleNow && !entry.wasIdle) entry.idleActivity.noteIdleEntered();
      entry.wasIdle = idleNow;
      const timings = sleepTimings(entry);
      const projected = entry.projected || "idle";
      if (projected !== "idle") {
        // A pet that went back to work must not keep an idle activity beat on screen.
        if (entry.idleActivityFile) {
          entry.idleActivity.cancel();
          entry.idleActivityFile = null;
          refreshVisual(entry);
          send(entry);
        }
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
      // The opt-in idle activity mode owns the visual while a beat plays, so the passive idle
      // beat must not start on top of it.
      entry.idleActivity.tick();
      if (entry.idleActivityFile) continue;
      // The idle beat comes before the sleep sequence: it plays on the shorter timeout.
      maybePlayIdleBeat(entry, now);
      if (entry.reaction) continue;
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

  // ── docking (mini mode) ────────────────────────────────────────────────────

  // Corner docking needs the theme's own mini artwork, which is exactly what miniMode.supported
  // declares: imported Codex pets have none and say so, while Clawd-family themes ship their own.
  function supportsMini(entry) {
    const theme = entry.themeData && entry.themeData.theme;
    return !!(theme && theme.miniMode && theme.miniMode.supported === true);
  }

  function miniSizeOf(entry) {
    const b = logicalBounds(entry);
    return { width: b.width, height: b.height };
  }

  function miniStateFor(state) {
    return MINI_STATES[state] || "mini-idle";
  }

  function seamBoundaryFor(display, edge, win, displays) {
    if (!display || !display.workArea || !win) return null;
    return miniGeometry.seamBoundary({
      displays,
      workArea: display.workArea,
      yMid: win.y + win.height / 2,
      edge,
    });
  }

  function emitMini(entry) {
    if (entry.win.isDestroyed()) return;
    const mini = entry.mini;
    const fraction = mini
      ? miniGeometry.seamClipFraction({ windowBounds: logicalBounds(entry), seamBoundary: mini.seamBoundary })
      : null;
    entry.win.webContents.send(MINI_CLIP, fraction === null ? null : { fraction, edge: mini.edge });
  }

  // Drops the mini context without animating: used when a drag grabs the pet mid-flight.
  function abortMini(entry) {
    if (entry.miniTimer) {
      timers.clearInterval(entry.miniTimer);
      entry.miniTimer = null;
    }
    if (entry.miniEnterTimer) {
      timers.clearTimeout(entry.miniEnterTimer);
      entry.miniEnterTimer = null;
    }
    if (entry.miniStateTimer) {
      timers.clearTimeout(entry.miniStateTimer);
      entry.miniStateTimer = null;
    }
    if (!entry.mini) return;
    entry.mini = null;
    entry.miniState = null;
    if (entry.win.isDestroyed()) return;
    entry.win.webContents.send(MINI_CLIP, null);
    entry.win.webContents.send(MINI_MODE, false);
  }

  function setMiniState(entry, state) {
    if (entry.miniState === state) return;
    const now = Date.now();
    // Hold a state for its minimum display time, then let it settle back to mini-idle.
    if (entry.miniStateAt && now - entry.miniStateAt < MINI_MIN_DISPLAY_MS
      && state !== "mini-idle" && state !== "mini-peek" && state !== "mini-enter") {
      if (entry.miniStateTimer) timers.clearTimeout(entry.miniStateTimer);
      entry.miniStateTimer = timers.setTimeout(() => setMiniState(entry, state), MINI_MIN_DISPLAY_MS);
      return;
    }
    entry.miniState = state;
    entry.miniStateAt = now;
    refreshVisual(entry);
    send(entry);
    if (entry.miniStateTimer) timers.clearTimeout(entry.miniStateTimer);
    if (state !== "mini-idle" && state !== "mini-enter" && state !== "mini-peek") {
      entry.miniStateTimer = timers.setTimeout(() => {
        entry.miniStateTimer = null;
        if (entry.mini && !entry.mini.transitioning && !entry.mini.exiting && !entry.mini.peeked) {
          setMiniState(entry, miniStateFor(entry.projected || "idle"));
        }
      }, MINI_AUTO_RETURN_MS);
    }
  }

  // Every frame writes an explicit size, so no path can mix a frozen mini size with a
  // SIZES-based one. The final frame is reconciled against the logical rect.
  function animateMini(entry, from, to, size, durationMs, parabola, done) {
    if (entry.miniTimer) {
      timers.clearInterval(entry.miniTimer);
      entry.miniTimer = null;
    }
    const started = Date.now();
    entry.miniTimer = timers.setInterval(() => {
      if (entry.win.isDestroyed()) {
        timers.clearInterval(entry.miniTimer);
        entry.miniTimer = null;
        return;
      }
      const t = Math.min(1, (Date.now() - started) / durationMs);
      const point = parabola
        ? miniGeometry.jumpPoint(from.x, from.y, to.x, to.y, t)
        : { x: miniGeometry.slideX(from.x, to.x, t), y: from.y };
      applyBounds(entry, { width: size.width, height: size.height, x: point.x, y: point.y });
      emitMini(entry);
      onGeometryChanged();
      if (t < 1) return;
      timers.clearInterval(entry.miniTimer);
      entry.miniTimer = null;
      // Land exactly on the target, then let the window prove it got there.
      applyBounds(entry, { width: size.width, height: size.height, x: to.x, y: to.y });
      reconcile(entry);
      emitMini(entry);
      if (done) done();
    }, miniGeometry.FRAME_MS);
  }

  function enterMini(entry, edge, workArea, display) {
    const theme = entry.themeData && entry.themeData.theme;
    const ratio = theme && theme.miniMode && Number.isFinite(theme.miniMode.offsetRatio)
      ? theme.miniMode.offsetRatio
      : 0.486;
    const size = miniSizeOf(entry);
    const b = logicalBounds(entry);
    const currentMiniX = miniGeometry.calcMiniX(workArea, size, edge, ratio);
    const targetY = miniGeometry.clampMiniY(workArea, b.y, size.height);
    // Electron returns fresh display objects on every call, so the snapped display must be
    // handed down instead of being looked up by workArea identity.
    const displays = screen.getAllDisplays();
    entry.mini = {
      edge, workArea, ratio, currentMiniX,
      // One canonical rect for the whole mini session: every animation derives its end point
      // from this snap, so entering, peeking and leaving can never disagree about "home".
      size: { width: size.width, height: size.height },
      snap: { x: currentMiniX, y: targetY, width: size.width, height: size.height },
      displayId: display && display.id != null ? display.id : null,
      topology: topologySignature(displays),
      preMini: { x: b.x, y: b.y },
      seamBoundary: seamBoundaryFor(display, edge, { y: b.y, height: size.height }, displays),
      transitioning: true,
      peeked: false,
      lastToggle: 0,
    };
    entry.win.webContents.send(MINI_MODE, true, edge);
    setMiniState(entry, "mini-enter");
    if (entry.miniEnterTimer) timers.clearTimeout(entry.miniEnterTimer);
    const miniRef = entry.mini;
    animateMini(entry, { x: b.x, y: b.y }, { x: currentMiniX, y: targetY }, size, miniGeometry.SLIDE_DURATION_MS, false, () => {
      // The timer must belong to this mini session; a stale one used to end an unrelated entry.
      if (entry.mini !== miniRef) return;
      entry.miniEnterTimer = timers.setTimeout(() => {
        entry.miniEnterTimer = null;
        if (entry.mini !== miniRef) return;
        miniRef.transitioning = false;
        // Settling only changes the artwork, never the window.
        setMiniState(entry, miniStateFor(entry.projected || "idle"));
      }, miniGeometry.ENTER_FALLBACK_MS);
    });
  }

  function exitMini(entry) {
    const mini = entry.mini;
    if (!mini || mini.exiting) return;
    const size = mini.snap
      ? { width: mini.snap.width, height: mini.snap.height }
      : miniSizeOf(entry);
    const b = logicalBounds(entry);
    const target = miniGeometry.exitRestingBounds({
      preMiniX: mini.preMini.x, preMiniY: mini.preMini.y, size, workArea: mini.workArea, edge: mini.edge,
    });
    // The main pet keeps its mini context until the jump lands, so the seam clip stays live.
    mini.exiting = true;
    if (entry.miniEnterTimer) {
      timers.clearTimeout(entry.miniEnterTimer);
      entry.miniEnterTimer = null;
    }
    if (entry.miniStateTimer) {
      timers.clearTimeout(entry.miniStateTimer);
      entry.miniStateTimer = null;
    }
    entry.miniState = null;
    animateMini(entry, { x: b.x, y: b.y }, { x: target.x, y: target.y }, size, miniGeometry.JUMP_DURATION_MS, true, () => {
      if (entry.win.isDestroyed()) return;
      entry.mini = null;
      entry.win.webContents.send(MINI_CLIP, null);
      entry.win.webContents.send(MINI_MODE, false);
      refreshVisual(entry);
      send(entry);
    });
  }

  function updateMiniFromDrag(entry, released) {
    if (!supportsMini(entry)) {
      entry.mini = null;
      entry.miniState = null;
      return;
    }
    const snap = miniGeometry.findSnapEdge(released, miniSizeOf(entry), screen.getAllDisplays());
    if (!snap) {
      entry.mini = null;
      entry.miniState = null;
      return;
    }
    enterMini(entry, snap.edge, snap.workArea, snap.display || null);
  }

  function updateMiniPeek(entry) {
    const mini = entry.mini;
    if (!mini || mini.transitioning || mini.exiting || entry.win.isDestroyed()) return;
    if (!mini.snap) return;
    // A running animation owns the window; judging it here would read a moving rect.
    if (entry.miniTimer) return;
    const now = Date.now();
    if (now - (mini.lastToggle || 0) < MINI_TOGGLE_COOLDOWN_MS) return;
    const point = screen.getCursorScreenPoint();
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return;
    // Judge against the frozen snap, never the moving window: otherwise a peeked pet keeps its
    // own cursor region under the pointer and never peeks back out.
    const snap = mini.snap;
    const range = visibleXRange(entry, snap);
    const inVisible = point.x >= range.min - 25 && point.x < range.max + 25
      && point.y >= snap.y - 8 && point.y < snap.y + snap.height + 8;
    const inDocked = point.x >= snap.x - 25 && point.x < snap.x + snap.width + 25
      && point.y >= snap.y - 8 && point.y < snap.y + snap.height + 8;
    // Hysteresis: enter over the visible sliver, leave only once clear of the whole docked rect.
    const inside = mini.peeked ? inDocked : inVisible;
    if (inside === mini.peeked) return;
    mini.peeked = inside;
    mini.lastToggle = now;
    const motion = miniGeometry.peekMotion(entry.themeData && entry.themeData.theme, snap, "peek");
    const targetX = inside ? miniGeometry.peekTargetX(snap.x, mini.edge, motion.offset) : snap.x;
    const size = { width: snap.width, height: snap.height };
    setMiniState(entry, inside ? "mini-peek" : miniStateFor(entry.projected || "idle"));
    // Start from where the window really is: retracting from the snap would make the pet jump
    // to the corner first and only then slide, which reads as a bounce.
    const current = logicalBounds(entry);
    animateMini(entry, { x: current.x, y: current.y }, { x: targetX, y: snap.y }, size, motion.durationMs, false, null);
  }

  function pollEyes() {
    for (const entry of entries.values()) {
      updateMiniPeek(entry);
      updateSpin(entry);
      if (!entry.ready || entry.win.isDestroyed() || entry.reaction) continue;
      // A dizzy pet rests its eyes; the spin detector already sent the reset.
      if (entry.dizzyUntil && Date.now() < entry.dizzyUntil) continue;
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
    if (kind === "single") {
      // A click is what pulls a docked pet all the way back out, and it stays out.
      if (entry.mini && !entry.mini.exiting) exitMini(entry);
      return;
    }
    if (kind !== "double" && kind !== "flail") return;
    // A docked pet does not react to pokes; the first click already brings it back out.
    if (entry.mini) return;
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

  // The part of a docked window that sits on the neighbouring display must not react to input.
  function visibleXRange(entry, bounds) {
    const mini = entry && entry.mini;
    if (!mini || !Number.isFinite(mini.seamBoundary)) return { min: bounds.x, max: bounds.x + bounds.width };
    if (mini.edge === "right") return { min: bounds.x, max: Math.min(bounds.x + bounds.width, mini.seamBoundary) };
    return { min: Math.max(bounds.x, mini.seamBoundary), max: bounds.x + bounds.width };
  }

  // Judged against the logical rect, which is what the page was told and what a docked pet's
  // seam clip and animations are derived from.
  function pointerInWindow(entry) {
    const b = logicalBounds(entry);
    const p = screen.getCursorScreenPoint();
    const range = visibleXRange(entry, b);
    if (p.x < range.min || p.y < b.y || p.x >= range.max || p.y >= b.y + b.height) return null;
    return { x: (p.x - b.x) / b.width, y: (p.y - b.y) / b.height };
  }

  function send(entry) {
    if (entry.ready && entry.visual) entry.win.webContents.send("companion:visual", { ...entry.visual, pointer: pointerInWindow(entry) });
  }

  // The page judges the pointer against the window as it last heard of it, so tell it again
  // whenever the window moved or resized without the pointer moving.
  function sendPointer(entry) {
    if (entry.ready && !entry.win.isDestroyed()) entry.win.webContents.send(POINTER, pointerInWindow(entry));
  }

  function refreshVisual(entry) {
    const bounds = logicalBounds(entry);
    const reaction = entry.reaction && entry.reaction.until > Date.now() ? entry.reaction : null;
    // A drag pose outranks a timed reaction: the pet is being held right now.
    const held = entry.dragReaction || reaction;
    // An idle activity beat only shows while the pet is genuinely resting in idle; any real
    // state change drops it, so the artwork on screen always matches the logical state.
    const activity = !held && !entry.mini && displayState(entry) === "idle" ? entry.idleActivityFile : null;
    const options = held
      ? { file: held.file }
      : (activity
        ? { file: activity }
        : (entry.mini ? { mini: true, state: entry.miniState || miniStateFor(entry.projected || "idle") } : {}));
    options.petOnRightSide = petOnRightSide(entry);
    entry.visualGeneration = (entry.visualGeneration || 0) + 1;
    entry.visual = visualFor(entry.themeData, entry.state, entry.lowPower, bounds, entry.pet, options);
    if (entry.visual && entry.mini) {
      const theme = entry.themeData && entry.themeData.theme;
      // The page composes the same two mirrors as the main pet: the left-edge mirror on the
      // facing stage, and the per-state asset-direction flip.
      entry.visual.inMiniMode = true;
      entry.visual.miniLeftFlip = entry.mini.edge === "left";
      entry.visual.miniFlipAssets = !!(theme && theme.miniMode && theme.miniMode.flipAssets);
      entry.visual.glyphFlips = (theme && theme.miniMode && theme.miniMode.glyphFlips) || {};
    }
    // Every visual carries a fresh seam clip; animation frames alone can leave the page stale.
    emitMini(entry);
    // Without click-through (Linux) the whole window stays draggable, so the page must not
    // treat anything as transparent.
    if (entry.visual && !forwardsMouse) delete entry.visual.body;
    entry.visualSize = { width: bounds.width, height: bounds.height };
    updateLeaveWatch(entry);
  }

  // The body rectangle is in window ratios, so a new size means a new rectangle.
  function refreshVisualIfResized(entry) {
    if (!entry.visualSize) return;
    const bounds = logicalBounds(entry);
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
      // Docked pets rest partly past a screen edge; without this the OS may pull the window back.
      enableLargerThanScreen: true,
      ...(platform === "darwin" ? { type: "panel", roundedCorners: false } : {}),
      webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true,
        preload: path.join(__dirname, "preload-companion-pet.js") },
    });
    const entry = { win, pet, ready: false, shown: false, top: !!options.alwaysOnTop, ignoringMouse: true, wantsMouse: false,
      requestedSize: { width: bounds.width, height: bounds.height },
      logical: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
      projected: "idle", sleepPhase: null, sleepUntil: 0, reaction: null, reactionTimer: null, eye: null,
      dizzyUntil: 0, dizzyTimer: null, dragReaction: null, idleLookPlayed: false,
      idleActivityFile: null, visualGeneration: 0,
      spin: { angle: null, accumulated: 0, lastAt: 0, cooldownUntil: 0 } };
    entry.idleActivity = createIdleActivity(entry);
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
      // A reloaded page forgets a drag pose too, so the runtime drops it as well.
      entry.dragReaction = null;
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
      if (entry.miniTimer) {
        timers.clearInterval(entry.miniTimer);
        entry.miniTimer = null;
      }
      if (entry.miniEnterTimer) {
        timers.clearTimeout(entry.miniEnterTimer);
        entry.miniEnterTimer = null;
      }
      if (entry.miniStateTimer) {
        timers.clearTimeout(entry.miniStateTimer);
        entry.miniStateTimer = null;
      }
      if (entry.reactionTimer) {
        timers.clearTimeout(entry.reactionTimer);
        entry.reactionTimer = null;
      }
      if (entry.dizzyTimer) {
        timers.clearTimeout(entry.dizzyTimer);
        entry.dizzyTimer = null;
      }
      entry.idleActivity.cancel();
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
      // The idle activity mode is the main pet's own opt-in setting, so a companion pet follows
      // the same switch and the same frequency rather than growing a second one.
      entry.idleActivity.setEnabled(options.idleActivities === true);
      entry.idleActivity.setFrequency(options.idleActivityFrequency);
      // A docked pet owns its rect: a size or pinning change must never clamp it back onto the
      // screen, which is what left a gap between the pet and the edge it is docked to.
      const docked = !!(entry.mini && !entry.mini.exiting);
      if (entry.pet.size !== pet.size) {
        const b = logicalBounds(entry);
        const area = screen.getDisplayMatching(b).workArea;
        if (!docked) {
          applyBounds(entry, clamp({ ...b, ...resolvePixelSize(pet.size, area, sizes) }, area, clampOptions(entry, allowEdgePinning)));
        }
        refreshVisualIfResized(entry);
        sendPointer(entry);
        geometryChanged = true;
      } else if (prevEdgePinning && !allowEdgePinning && !docked) {
        const b = logicalBounds(entry);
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
        // A beat picked from the previous theme's states must not outlive it.
        entry.idleActivity.cancel();
        entry.idleActivityFile = null;
        // A docked pet switched to a theme without mini artwork leaves the corner instead of
        // keeping a pose that theme cannot draw.
        if (entry.mini && !entry.mini.exiting && !supportsMini(entry)) exitMini(entry);
      }
      const state = options.states instanceof Map ? options.states.get(pet.id) : options.states?.[pet.id];
      entry.projected = state || "idle";
      // Leaving idle ends a beat at once: the controller's own restore only fires while the pet
      // is still idle, so the artwork would otherwise linger over real work.
      if (entry.idleActivityFile && displayState(entry) !== "idle") {
        entry.idleActivity.cancel();
        entry.idleActivityFile = null;
      }
      if (entry.mini && !entry.mini.transitioning && !entry.mini.exiting && !entry.mini.peeked) {
        const wanted = miniStateFor(entry.projected);
        if (wanted !== entry.miniState) setMiniState(entry, wanted);
      }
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
