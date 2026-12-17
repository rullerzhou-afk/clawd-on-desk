"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const geometry = require("../src/session-status-badge-geometry");

describe("session attention marker geometry", () => {
  const workArea = { x: 0, y: 0, width: 800, height: 600 };
  const body = { left: 40, top: 80, right: 140, bottom: 180 };

  it("leans against the upper right corner of the body box without covering it", () => {
    const result = geometry.computeStatusBadgeBounds({ bodyRect: body, workArea });
    assert.strictEqual(result.side, "right");
    assert.deepStrictEqual(result.contentBounds, {
      x: 140 + geometry.constants.STATUS_BADGE_PET_GAP,
      y: 80 - geometry.constants.STATUS_BADGE_HEIGHT,
      width: geometry.constants.STATUS_BADGE_WIDTH,
      height: geometry.constants.STATUS_BADGE_HEIGHT,
    });
  });

  it("prefers the body box over the larger stable anchor and dynamic hitbox", () => {
    const result = geometry.computeStatusBadgeBounds({
      hitRect: { left: 10, top: 40, right: 180, bottom: 220 },
      anchorRect: { left: 70, top: 90, right: 130, bottom: 170 },
      bodyRect: body,
      workArea,
    });
    assert.deepStrictEqual(result.contentBounds, {
      x: 140 + geometry.constants.STATUS_BADGE_PET_GAP,
      y: 60,
      width: geometry.constants.STATUS_BADGE_WIDTH,
      height: geometry.constants.STATUS_BADGE_HEIGHT,
    });
  });

  it("falls back to the stable anchor when the theme has no body box", () => {
    const anchor = { left: 70, top: 90, right: 130, bottom: 170 };
    const result = geometry.computeStatusBadgeBounds({
      hitRect: { left: 10, top: 40, right: 180, bottom: 220 },
      anchorRect: anchor,
      bodyRect: null,
      workArea,
    });
    assert.strictEqual(result.side, "right");
    assert.strictEqual(result.contentBounds.x, 130 + geometry.constants.STATUS_BADGE_PET_GAP);
    assert.strictEqual(result.contentBounds.y, 90 - geometry.constants.STATUS_BADGE_HEIGHT);

    const hitOnly = geometry.computeStatusBadgeBounds({
      hitRect: { left: 10, top: 40, right: 180, bottom: 220 },
      anchorRect: { left: NaN, top: 90, right: 130, bottom: 170 },
      bodyRect: { left: 1, top: "x", right: 3, bottom: 4 },
      workArea,
    });
    assert.strictEqual(hitOnly.contentBounds.x, 180 + geometry.constants.STATUS_BADGE_PET_GAP);
    assert.strictEqual(hitOnly.contentBounds.y, 40 - geometry.constants.STATUS_BADGE_HEIGHT);
  });

  it("mirrors to the left side when the right edge cannot fit", () => {
    const result = geometry.computeStatusBadgeBounds({
      bodyRect: { left: 690, top: 80, right: 790, bottom: 180 },
      workArea,
    });
    assert.strictEqual(result.side, "left");
    assert.deepStrictEqual(result.contentBounds, {
      x: 690 - geometry.constants.STATUS_BADGE_PET_GAP - geometry.constants.STATUS_BADGE_WIDTH,
      y: 80 - geometry.constants.STATUS_BADGE_HEIGHT,
      width: geometry.constants.STATUS_BADGE_WIDTH,
      height: geometry.constants.STATUS_BADGE_HEIGHT,
    });
  });

  it("clamps to the work area when the body touches the top edge", () => {
    const result = geometry.computeStatusBadgeBounds({
      bodyRect: { left: 300, top: 10, right: 400, bottom: 110 },
      workArea,
    });
    assert.strictEqual(result.contentBounds.y, geometry.constants.STATUS_BADGE_EDGE_MARGIN);
    assert.strictEqual(result.contentBounds.x, 400 + geometry.constants.STATUS_BADGE_PET_GAP);
  });

  it("scales the content and shell together", () => {
    const scale = 1.6;
    const result = geometry.computeStatusBadgeBounds({
      bodyRect: { left: 100, top: 100, right: 180, bottom: 220 },
      workArea: { x: 0, y: 0, width: 1200, height: 900 },
      scale,
    });
    assert.strictEqual(result.contentBounds.width, Math.round(geometry.constants.STATUS_BADGE_WIDTH * scale));
    assert.strictEqual(result.contentBounds.height, Math.round(geometry.constants.STATUS_BADGE_HEIGHT * scale));
    assert.strictEqual(result.contentBounds.x, 180 + Math.round(geometry.constants.STATUS_BADGE_PET_GAP * scale));
    assert.strictEqual(result.contentBounds.y, 100 - Math.round(geometry.constants.STATUS_BADGE_HEIGHT * scale));
  });
});

describe("session attention marker on the built-in themes", () => {
  const path = require("node:path");
  const themeLoader = require("../src/theme-loader");
  const hitGeometry = require("../src/hit-geometry");
  const createPetGeometryMain = require("../src/pet-geometry-main");
  const {
    PET_ACCESSORY_IDS,
    resolvePetAccessoryPayload,
  } = require("../src/pet-customization-catalog");
  const {
    resolveAccessoryAwareHitBox,
    resolveAccessoryDescriptor,
  } = require("../src/pet-accessory-hitbox");
  themeLoader.init(path.join(__dirname, "..", "src"));

  function bodyBox(theme) {
    const box = theme.hitBoxes.default;
    return { x: box.x, y: box.y, width: box.w, height: box.h };
  }

  function createRuntime(theme, state, mirrorX) {
    return createPetGeometryMain({
      getActiveTheme: () => theme,
      getDisplayedVisual: () => null,
      getCurrentState: () => state,
      getCurrentSvg: () => theme.states[state][0],
      getCurrentHitBox: () => (theme.wideHitboxFiles.includes(theme.states[state][0])
        ? theme.hitBoxes.wide
        : theme.hitBoxes.default),
      getAccessoryMirrored: () => mirrorX,
    });
  }

  it("maps the Clawd body box from the idle frame so the marker never follows the animation", () => {
    const bounds = { x: 100, y: 50, width: 280, height: 280 };
    const clawd = themeLoader.loadTheme("clawd", { strict: true });
    const idleFile = clawd.states.idle[0];
    const expected = hitGeometry.getContentRectScreen(clawd, bounds, "idle", idleFile, {
      box: bodyBox(clawd),
    });

    for (const state of ["idle", "notification"]) {
      const runtime = createRuntime(clawd, state, false);
      const body = runtime.getPetBodyRect(bounds);
      assert.deepStrictEqual(body, expected, `${state}: the body box must not depend on the current state`);
      // The same mapping as the idle click box, so "hugging the body" means the
      // same rectangle the user can actually click in the idle pose.
      assert.deepStrictEqual(body, hitGeometry.getHitRectScreen(clawd, bounds, "idle", idleFile, clawd.hitBoxes.default));
    }
    // The notification pose uses the wide click box, which is exactly what the
    // marker must not follow.
    const notificationHit = hitGeometry.getHitRectScreen(
      clawd, bounds, "notification", clawd.states.notification[0], clawd.hitBoxes.wide
    );
    assert.notStrictEqual(Math.round(notificationHit.right), Math.round(expected.right));
    assert.strictEqual(createRuntime(clawd, "notification", true).getPetBodyRect(bounds).right, expected.right);
  });

  it("returns null without a body box or bounds so the marker falls back to the anchor", () => {
    const clawd = themeLoader.loadTheme("clawd", { strict: true });
    const bounds = { x: 0, y: 0, width: 280, height: 280 };
    assert.strictEqual(createRuntime(clawd, "idle", false).getPetBodyRect(null), null);

    const noBodyBox = structuredClone(clawd);
    delete noBodyBox.hitBoxes;
    assert.strictEqual(createRuntime(noBodyBox, "idle", false).getPetBodyRect(bounds), null);

    const brokenBodyBox = structuredClone(clawd);
    brokenBodyBox.hitBoxes.default.w = "wide";
    assert.strictEqual(createRuntime(brokenBodyBox, "idle", false).getPetBodyRect(bounds), null);
  });

  it("keeps every built-in body box symmetric about the theme's mirror axis", () => {
    // A mirrored pet flips the art about the viewBox centre. A symmetric body
    // box maps to the same screen rect either way, so no mirroring is needed;
    // an asymmetric theme must be mirrored like getHitRectScreen does.
    for (const themeId of ["clawd", "calico", "cloudling"]) {
      const theme = themeLoader.loadTheme(themeId, { strict: true });
      const axis = theme.viewBox.x + theme.viewBox.width / 2;
      const box = theme.hitBoxes.default;
      assert.ok(Math.abs((box.x + box.w / 2) - axis) < 1e-9, `${themeId}: body box must be centred`);
    }
  });

  it("clears every built-in hat in the idle pose on both sides", () => {
    const bounds = { x: 0, y: 0, width: 280, height: 280 };
    const workArea = { x: 0, y: 0, width: 1920, height: 1080 };
    const clawd = themeLoader.loadTheme("clawd", { strict: true });
    const body = createRuntime(clawd, "idle", false).getPetBodyRect(bounds);
    const right = geometry.computeStatusBadgeBounds({ bodyRect: body, workArea });
    // One pixel short of what the right side needs (20 + 2 + 8) forces the flip.
    const left = geometry.computeStatusBadgeBounds({
      bodyRect: body,
      workArea: { x: 0, y: 0, width: Math.round(body.right) + 29, height: 1080 },
    });
    assert.strictEqual(left.side, "left");

    for (const id of PET_ACCESSORY_IDS.filter((value) => value !== "none")) {
      // The renderer payload already carries the theme-specific width scale.
      const accessory = resolvePetAccessoryPayload(id, clawd);
      const file = clawd.states.idle[0];
      const descriptor = resolveAccessoryDescriptor(clawd, "idle", file, "head", id);
      const width = descriptor.staticFrame.width * accessory.widthScale;
      const height = width / accessory.aspect;
      // A vanishing base box at the hat's centre leaves the union equal to the
      // hat's own envelope, the same one the click box grows by.
      const center = { x: descriptor.staticFrame.cx - 1e-6, y: descriptor.staticFrame.baseY + accessory.offsetY - height / 2 - 1e-6, w: 2e-6, h: 2e-6 };
      for (const mirrorX of [false, true]) {
        const hatBox = resolveAccessoryAwareHitBox(
          clawd, "idle", file, center, accessory,
          { viewBox: clawd.viewBox, mirrorX }
        );
        const hat = hitGeometry.getHitRectScreen(clawd, bounds, "idle", file, hatBox);
        assert.ok(hat.right <= right.contentBounds.x, `${id} (mirror=${mirrorX}) overlaps the marker on the right`);
        assert.ok(hat.left >= left.contentBounds.x + left.contentBounds.width, `${id} (mirror=${mirrorX}) overlaps the marker on the left`);
      }
    }
  });
});

describe("session attention marker renderer contract", () => {
  const root = path.join(__dirname, "..", "src");
  const renderer = fs.readFileSync(path.join(root, "session-status-badge-renderer.js"), "utf8");
  const html = fs.readFileSync(path.join(root, "session-status-badge.html"), "utf8");
  const hud = fs.readFileSync(path.join(root, "session-hud.js"), "utf8");

  it("receives only the marker kind and opens the dashboard without exposing counts", () => {
    assert.match(renderer, /sessionStatusBadgeAPI\.openDashboard\(\)/);
    assert.doesNotMatch(renderer, /ackCompletion|metric-count|toggleCollapsed/);
    assert.match(html, /\.marker-attention/);
    assert.match(html, /\.marker-done/);
  });

  // The snapshot payload shape is verified behaviourally below (the renderer
  // only ever receives `{ kind }`); here we only guard the channel name.
  it("publishes the marker on its own channel", () => {
    assert.match(hud, /"session-status-badge:snapshot"/);
    assert.match(hud, /"session-hud:lang-change"/);
  });

  it("wires the independent preference through preferences, settings, and main", () => {
    const prefs = fs.readFileSync(path.join(root, "prefs.js"), "utf8");
    const sessions = fs.readFileSync(path.join(root, "settings-tab-sessions.js"), "utf8");
    const main = fs.readFileSync(path.join(root, "main.js"), "utf8");
    assert.match(prefs, /sessionStatusBadgeEnabled: \{ type: "boolean", default: false \}/);
    assert.match(sessions, /key: "sessionStatusBadgeEnabled"/);
    // Guards that the preference is read from the store and mirrored into the
    // HUD context; the exact declaration form is free to change.
    assert.match(main, /sessionStatusBadgeEnabled = _settingsController\.get\("sessionStatusBadgeEnabled"\)/);
    assert.match(main, /get sessionStatusBadgeEnabled\(\) \{ return sessionStatusBadgeEnabled; \}/);
    assert.match(main, /sessionStatusBadgeEnabled: \(v\) => \{ sessionStatusBadgeEnabled = v; \}/);
  });
});

// Exercise the production HUD coordinator without opening desktop windows.
function createMarkerHarness(extraCtx = {}) {
  const { EventEmitter } = require("node:events");
  const file = path.join(__dirname, "../src/session-hud.js");
  const localRequire = require("node:module").createRequire(file);
  class Window extends EventEmitter {
    constructor() {
      super();
      this.visible = false;
      this.messages = [];
      this.loadedFiles = [];
      this.webContents = Object.assign(new EventEmitter(), {
        isDestroyed: () => false,
        send: (name, payload) => this.messages.push([name, payload]),
      });
    }
    loadFile(target) { this.loadedFiles.push(String(target)); }
    setBounds(bounds) { this.bounds = bounds; }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    isVisible() { return this.visible; }
    isDestroyed() { return false; }
    destroy() { this.emit("closed"); }
  }
  const context = {
    module: { exports: {} }, __dirname: path.dirname(file), process: { platform: "linux" },
    require: (id) => id === "electron" ? { BrowserWindow: Window, screen: {} } : localRequire(id),
    setTimeout, clearTimeout, console,
  };
  require("node:vm").runInNewContext(fs.readFileSync(file, "utf8"), context);
  const repositions = [];
  const ctx = {
    win: new Window(), sessionHudEnabled: true, sessionHudPinned: true,
    sessionStatusBadgeEnabled: true,
    getPetWindowBounds: () => ({ x: 260, y: 180, width: 100, height: 100 }),
    getHitRectScreen: () => ({ left: 260, top: 180, right: 360, bottom: 280 }),
    getPetBodyRect: () => ({ left: 280, top: 220, right: 340, bottom: 270 }),
    getSessionHudAnchorRect: () => ({ left: 240, top: 150, right: 380, bottom: 290 }),
    onReservedOffsetChange: () => repositions.push("reposition"),
    ...extraCtx,
  };
  return { hud: context.module.exports(ctx), ctx, repositions };
}

describe("attention marker window", () => {
  it("loads its own page and clears only visible rows, leaving a folded event until Dashboard opens", () => {
    const { hud } = createMarkerHarness();
    const sessions = Array.from({ length: 6 }, (_, i) => ({
      id: String(i), state: "working", badge: "running",
    }));
    hud.syncSessionHud({ sessions });
    assert.strictEqual(hud.getStatusBadgeWindow(), null);
    hud.getWindow().webContents.emit("did-finish-load");
    sessions[0].pendingAttention = true;
    hud.broadcastSessionSnapshot({ sessions });
    assert.strictEqual(hud.getStatusBadgeWindow(), null);

    const done = { id: "5", state: "idle", badge: "done", updatedAt: Date.now(), requiresCompletionAck: true };
    sessions[5] = done;
    hud.broadcastSessionSnapshot({ sessions });
    const marker = hud.getStatusBadgeWindow();
    assert.match(marker.loadedFiles[0], /session-status-badge\.html$/);
    marker.webContents.emit("did-finish-load");
    assert.strictEqual(marker.isVisible(), true);
    assert.strictEqual(JSON.stringify(marker.messages.at(-1)[1]), '{"kind":"done"}');
    hud.noteDashboardShown();
    assert.strictEqual(marker.isVisible(), false);
    assert.strictEqual(done.requiresCompletionAck, true);
    assert.strictEqual(sessions[0].pendingAttention, true);
    hud.broadcastSessionSnapshot({ sessions });
    assert.strictEqual(marker.isVisible(), false);
    hud.cleanup();
  });

  it("works with the HUD disabled and survives transient hiding without acknowledging the alert", () => {
    const { hud, ctx } = createMarkerHarness();
    ctx.sessionHudEnabled = false;
    const sessions = [{ id: "a", pendingAttention: true }];
    hud.syncSessionHud({ sessions });
    const marker = hud.getStatusBadgeWindow();
    marker.webContents.emit("did-finish-load");
    assert.strictEqual(hud.getWindow(), null);
    assert.strictEqual(marker.isVisible(), true);
    ctx.petHidden = true;
    hud.syncSessionHud();
    assert.strictEqual(marker.isVisible(), false);
    ctx.petHidden = false;
    hud.syncSessionHud();
    assert.strictEqual(marker.isVisible(), true);
    hud.broadcastSessionSnapshot({ sessions: [] });
    assert.strictEqual(marker.isVisible(), false);
    hud.cleanup();
  });

  // The update and permission bubbles avoid the marker by its window bounds.
  // The first layout pass runs before the marker page has loaded, so the
  // moment the marker actually appears (and disappears) must re-run the same
  // bubble repositioning the HUD show/hide edges use.
  it("repositions the bubbles when the marker appears and disappears", () => {
    const { hud, ctx, repositions } = createMarkerHarness();
    // Only the marker is on screen: the HUD's own show/hide edges use the
    // same callback and would otherwise be counted too.
    ctx.sessionHudEnabled = false;
    const sessions = [{ id: "a", state: "idle", badge: "done", updatedAt: Date.now() }];
    hud.syncSessionHud({ sessions });
    const marker = hud.getStatusBadgeWindow();
    assert.deepStrictEqual(repositions, [], "a marker page that has not loaded is not on screen yet");
    marker.webContents.emit("did-finish-load");
    assert.strictEqual(marker.isVisible(), true);
    assert.strictEqual(repositions.length, 1, "the marker becoming visible repositions the bubbles once");

    hud.repositionQuotaRing();
    hud.syncSessionHud({ sessions });
    assert.strictEqual(repositions.length, 1, "a sync that keeps the marker visible does not reposition again");

    hud.noteDashboardShown();
    assert.strictEqual(marker.isVisible(), false);
    assert.strictEqual(repositions.length, 2, "the marker disappearing repositions the bubbles again");
    hud.syncSessionHud({ sessions });
    assert.strictEqual(repositions.length, 2, "staying hidden does not reposition again");
    hud.cleanup();
  });

  it("does not reposition the bubbles while the preference is off", () => {
    const { hud, ctx, repositions } = createMarkerHarness();
    ctx.sessionHudEnabled = false;
    ctx.sessionStatusBadgeEnabled = false;
    hud.syncSessionHud({ sessions: [{ id: "a", state: "idle", badge: "done", updatedAt: Date.now() }] });
    hud.syncSessionHud({ sessions: [] });
    assert.strictEqual(hud.getStatusBadgeWindow(), null);
    assert.deepStrictEqual(repositions, []);
    hud.cleanup();
  });

  // The marker hugs the body box, not the margin-box anchor the HUD uses.
  it("places the marker window beside the body box, falling back to the anchor without one", () => {
    const { hud, ctx } = createMarkerHarness();
    ctx.sessionHudEnabled = false;
    const sessions = [{ id: "a", pendingAttention: true }];
    hud.syncSessionHud({ sessions });
    const marker = hud.getStatusBadgeWindow();
    marker.webContents.emit("did-finish-load");
    const { STATUS_BADGE_PET_GAP, STATUS_BADGE_WIDTH, STATUS_BADGE_HEIGHT, STATUS_BADGE_SHELL } = geometry.constants;
    assert.deepStrictEqual(marker.bounds, {
      x: 340 + STATUS_BADGE_PET_GAP - STATUS_BADGE_SHELL.left,
      y: 220 - STATUS_BADGE_HEIGHT - STATUS_BADGE_SHELL.top,
      width: STATUS_BADGE_WIDTH + STATUS_BADGE_SHELL.left + STATUS_BADGE_SHELL.right,
      height: STATUS_BADGE_HEIGHT + STATUS_BADGE_SHELL.top + STATUS_BADGE_SHELL.bottom,
    });

    ctx.getPetBodyRect = () => null;
    hud.syncSessionHud({ sessions });
    assert.deepStrictEqual(marker.bounds, {
      x: 380 + STATUS_BADGE_PET_GAP - STATUS_BADGE_SHELL.left,
      y: 150 - STATUS_BADGE_HEIGHT - STATUS_BADGE_SHELL.top,
      width: STATUS_BADGE_WIDTH + STATUS_BADGE_SHELL.left + STATUS_BADGE_SHELL.right,
      height: STATUS_BADGE_HEIGHT + STATUS_BADGE_SHELL.top + STATUS_BADGE_SHELL.bottom,
    });
    hud.cleanup();
  });

  it("sends no IPC to the marker once the preference is turned off", () => {
    const i18nPayload = { lang: "en" };
    const { hud, ctx } = createMarkerHarness({ getI18n: () => i18nPayload });
    hud.syncSessionHud({ sessions: [{ id: "a", pendingAttention: true }] });
    const marker = hud.getStatusBadgeWindow();
    marker.webContents.emit("did-finish-load");
    const before = marker.messages.length;
    assert.ok(marker.messages.slice(0, before).some(([name]) => name === "session-hud:lang-change"));

    ctx.sessionStatusBadgeEnabled = false;
    hud.syncSessionHud();
    assert.strictEqual(marker.isVisible(), false);
    hud.sendI18n();
    assert.strictEqual(marker.messages.length, before, "a hidden marker of a disabled preference gets no IPC");
    hud.cleanup();
  });
});
