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

  it("keeps the done badge bottom aligned with the body top at height 26", () => {
    const result = geometry.computeStatusBadgeBounds({ bodyRect: body, workArea, kind: "done" });
    assert.strictEqual(result.side, "right");
    assert.deepStrictEqual(result.contentBounds, {
      x: 140 + geometry.constants.STATUS_BADGE_PET_GAP,
      y: 80 - geometry.constants.STATUS_BADGE_DONE_HEIGHT,
      width: geometry.constants.STATUS_BADGE_DONE_WIDTH,
      height: geometry.constants.STATUS_BADGE_DONE_HEIGHT,
    });
    assert.strictEqual(
      result.contentBounds.y + result.contentBounds.height,
      body.top
    );
  });

  it("clamps the expanded done width and keeps the side fixed near the right edge", () => {
    assert.strictEqual(geometry.computeStatusBadgeContentSize("done", 96).width, 96);
    assert.strictEqual(geometry.computeStatusBadgeContentSize("done", 10).width, 26);
    assert.strictEqual(geometry.computeStatusBadgeContentSize("done", 999).width, 200);
    assert.strictEqual(geometry.computeStatusBadgeContentSize("done", null).width, 26);
    assert.strictEqual(geometry.computeStatusBadgeContentSize("done", 96).height, 26);

    const nearRight = { left: 600, top: 80, right: 700, bottom: 180 };
    const collapsed = geometry.computeStatusBadgeBounds({
      bodyRect: nearRight,
      workArea,
      kind: "done",
    });
    const expanded = geometry.computeStatusBadgeBounds({
      bodyRect: nearRight,
      workArea,
      kind: "done",
      width: 180,
    });
    assert.strictEqual(collapsed.side, "left");
    assert.strictEqual(expanded.side, "left");
    const touchingEdge = nearRight.left - geometry.constants.STATUS_BADGE_PET_GAP;
    assert.strictEqual(collapsed.contentBounds.x + collapsed.contentBounds.width, touchingEdge);
    assert.strictEqual(expanded.contentBounds.x + expanded.contentBounds.width, touchingEdge);
    assert.strictEqual(collapsed.contentBounds.width, 26);
    assert.strictEqual(expanded.contentBounds.width, 180);

    const onRight = geometry.computeStatusBadgeBounds({ bodyRect: body, workArea, kind: "done", width: 120 });
    assert.strictEqual(onRight.side, "right");
    assert.strictEqual(onRight.contentBounds.x, body.right + geometry.constants.STATUS_BADGE_PET_GAP);
    assert.strictEqual(onRight.contentBounds.width, 120);
  });

  it("keeps the unread badge fixed at 26x26 regardless of expandedWidth", () => {
    assert.deepStrictEqual(geometry.computeStatusBadgeContentSize("unread"), { width: 26, height: 26 });
    assert.deepStrictEqual(geometry.computeStatusBadgeContentSize("unread", 180), { width: 26, height: 26 });
    const result = geometry.computeStatusBadgeBounds({ bodyRect: body, workArea, kind: "unread", width: 180 });
    assert.strictEqual(result.side, "right");
    assert.deepStrictEqual(result.contentBounds, {
      x: 140 + geometry.constants.STATUS_BADGE_PET_GAP,
      y: 80 - geometry.constants.STATUS_BADGE_DONE_HEIGHT,
      width: geometry.constants.STATUS_BADGE_DONE_WIDTH,
      height: geometry.constants.STATUS_BADGE_DONE_HEIGHT,
    });
    // Flips to the left side when the 26px unread marker does not fit on the right.
    const nearRight = { left: 690, top: 80, right: 775, bottom: 180 };
    const flipped = geometry.computeStatusBadgeBounds({ bodyRect: nearRight, workArea, kind: "unread" });
    assert.strictEqual(flipped.side, "left");
    assert.strictEqual(flipped.contentBounds.width, 26);
    assert.strictEqual(flipped.contentBounds.x + 26, nearRight.left - geometry.constants.STATUS_BADGE_PET_GAP);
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
    const doneRight = geometry.computeStatusBadgeBounds({ bodyRect: body, workArea, kind: "done" });
    const doneLeft = geometry.computeStatusBadgeBounds({
      bodyRect: body,
      workArea: { x: 0, y: 0, width: Math.round(body.right) + 29, height: 1080 },
      kind: "done",
    });
    assert.strictEqual(left.side, "left");
    assert.strictEqual(doneLeft.side, "left");
    assert.strictEqual(doneRight.contentBounds.height, geometry.constants.STATUS_BADGE_DONE_HEIGHT);
    assert.strictEqual(doneLeft.contentBounds.width, geometry.constants.STATUS_BADGE_DONE_WIDTH);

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
        assert.ok(hat.right <= doneRight.contentBounds.x, `${id} (mirror=${mirrorX}) overlaps the 26px done marker on the right`);
        assert.ok(hat.left >= doneLeft.contentBounds.x + doneLeft.contentBounds.width, `${id} (mirror=${mirrorX}) overlaps the 26px done marker on the left`);
      }
    }
  });
});

describe("session attention marker renderer contract", () => {
  const root = path.join(__dirname, "..", "src");
  const renderer = fs.readFileSync(path.join(root, "session-status-badge-renderer.js"), "utf8");
  const html = fs.readFileSync(path.join(root, "session-status-badge.html"), "utf8");
  const hud = fs.readFileSync(path.join(root, "session-hud.js"), "utf8");

  it("receives the marker kind and completion source without exposing counts", () => {
    assert.match(renderer, /sessionStatusBadgeAPI\.openDashboard\(\)/);
    assert.doesNotMatch(renderer, /ackCompletion|metric-count|toggleCollapsed/);
    assert.match(html, /\.marker-attention/);
    assert.match(html, /\.marker-done/);
    assert.match(html, /\.marker-unread/);
    assert.match(renderer, /textContent = next\.agentName/);
    assert.match(renderer, /sessionStatusBadgeDoneAgentTooltip/);
    assert.match(renderer, /sessionStatusBadgeUnreadAgentTooltip/);
    assert.match(renderer, /\.replace\("\{agent\}", \(\) => next\.agentName\)/);
    assert.match(renderer, /sessionStatusBadgeDoneTooltip/);
    assert.match(renderer, /sessionStatusBadgeUnreadTooltip/);
    assert.match(renderer, /reportWidth/);
    assert.match(html, /img-src 'self' data: file:/);
    assert.match(html, /prefers-reduced-motion: reduce/);
  });

  // The snapshot payload shape is verified behaviourally below; here we only
  // guard the channel names.
  it("publishes the marker on its own channel", () => {
    assert.match(hud, /"session-status-badge:snapshot"/);
    assert.match(hud, /"session-hud:lang-change"/);
    const preload = fs.readFileSync(path.join(root, "preload-session-status-badge.js"), "utf8");
    assert.match(preload, /"session-status-badge:report-width"/);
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

function createFakeClock(start = Date.now()) {
  // The two clocks must read differently, or mixing them up would go unnoticed.
  let mono = 1000;
  let systemOffset = start - mono;
  let nextId = 1;
  const timers = new Map();
  class FakeDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [mono + systemOffset]));
    }
    static now() { return mono + systemOffset; }
  }
  function setTimeoutFake(fn, delay = 0, ...args) {
    const id = nextId++;
    timers.set(id, { id, due: mono + Math.max(0, Number(delay) || 0), fn, args });
    return id;
  }
  function clearTimeoutFake(id) { timers.delete(id); }
  function nextTimer() {
    let next = null;
    for (const timer of timers.values()) {
      if (!next || timer.due < next.due || (timer.due === next.due && timer.id < next.id)) next = timer;
    }
    return next;
  }
  function advance(ms) {
    const target = mono + ms;
    for (;;) {
      let next = null;
      for (const timer of timers.values()) {
        if (timer.due > target) continue;
        if (!next || timer.due < next.due || (timer.due === next.due && timer.id < next.id)) next = timer;
      }
      if (!next) break;
      mono = next.due;
      timers.delete(next.id);
      next.fn(...next.args);
    }
    mono = target;
  }
  function fireNext() {
    const next = nextTimer();
    if (!next) return false;
    timers.delete(next.id);
    next.fn(...next.args);
    return true;
  }
  function rollbackSystem(ms) { systemOffset -= ms; }
  return {
    Date: FakeDate,
    setTimeout: setTimeoutFake,
    clearTimeout: clearTimeoutFake,
    advance,
    fireNext,
    rollbackSystem,
    now: () => mono + systemOffset,
    performanceNow: () => mono,
    pending: () => timers.size,
  };
}

// Exercise the production HUD coordinator without opening desktop windows.
function createMarkerHarness(extraCtx = {}, extraGlobals = {}) {
  const { EventEmitter } = require("node:events");
  const file = path.join(__dirname, "../src/session-hud.js");
  const localRequire = require("node:module").createRequire(file);
  class Window extends EventEmitter {
    constructor() {
      super();
      this.visible = false;
      this.messages = [];
      this.loadedFiles = [];
      this.boundsHistory = [];
      this.webContents = Object.assign(new EventEmitter(), {
        isDestroyed: () => false,
        send: (name, payload) => this.messages.push([name, payload]),
      });
    }
    loadFile(target) { this.loadedFiles.push(String(target)); }
    setBounds(bounds) { this.bounds = bounds; this.boundsHistory.push(bounds); }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    isVisible() { return this.visible; }
    isDestroyed() { return false; }
    destroy() { this.emit("closed"); }
  }
  const clock = createFakeClock();
  const context = {
    module: { exports: {} }, __dirname: path.dirname(file), process: { platform: "linux" },
    require: (id) => id === "electron" ? { BrowserWindow: Window, screen: {} } : localRequire(id),
    Date: clock.Date, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    performance: { now: clock.performanceNow }, console,
    ...extraGlobals,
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
  return { hud: context.module.exports(ctx), ctx, repositions, clock };
}

describe("attention marker window", () => {
  it("loads its own page and clears only visible rows, leaving a folded event until Dashboard opens", () => {
    const { hud } = createMarkerHarness();
    const sessions = Array.from({ length: 6 }, (_, i) => ({
      id: String(i), state: "working", badge: "running", updatedAt: 100,
    }));
    hud.syncSessionHud({ sessions });
    assert.strictEqual(hud.getStatusBadgeWindow(), null);
    hud.getWindow().webContents.emit("did-finish-load");
    sessions[0].pendingAttention = true;
    hud.broadcastSessionSnapshot({ sessions });
    assert.strictEqual(hud.getStatusBadgeWindow(), null);

    const done = { id: "5", state: "idle", badge: "done", updatedAt: 50, requiresCompletionAck: true };
    sessions[5] = done;
    hud.broadcastSessionSnapshot({ sessions });
    const marker = hud.getStatusBadgeWindow();
    assert.match(marker.loadedFiles[0], /session-status-badge\.html$/);
    marker.webContents.emit("did-finish-load");
    assert.strictEqual(marker.isVisible(), true);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(marker.messages.at(-1))), ["session-status-badge:snapshot", {
      kind: "done", agentName: "", iconUrl: null, expanded: true, side: "right",
    }]);
    hud.noteDashboardShown();
    assert.strictEqual(marker.isVisible(), false);
    assert.strictEqual(done.requiresCompletionAck, true);
    assert.strictEqual(sessions[0].pendingAttention, true);
    hud.broadcastSessionSnapshot({ sessions });
    assert.strictEqual(marker.isVisible(), false);
    hud.cleanup();
  });

  it("PR #1454 follow-up: keeps the marker hidden when the completed row expands as the most recent", () => {
    const { hud } = createMarkerHarness();
    const sessions = Array.from({ length: 6 }, (_, i) => ({
      id: String(i), state: "working", badge: "running", updatedAt: 100,
    }));
    hud.syncSessionHud({ sessions });
    hud.getWindow().webContents.emit("did-finish-load");
    const done = { id: "5", state: "idle", badge: "done", updatedAt: 300, requiresCompletionAck: true };
    sessions[5] = done;
    hud.syncSessionHud({ sessions });
    assert.strictEqual(hud.getStatusBadgeWindow(), null);
    assert.strictEqual(done.requiresCompletionAck, true);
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

describe("completion marker window lifecycle", () => {
  const doneSnapshot = (clock, overrides = {}) => ({
    sessions: [{
      id: "done", state: "idle", badge: "done", updatedAt: clock.now(),
      agentId: "codex", agentName: "Codex CLI", iconUrl: "file:///icons/codex.png",
      ...overrides,
    }],
  });
  const snapshotsOf = (marker) => marker.messages.filter(([name]) => name === "session-status-badge:snapshot");
  const lastPayload = (marker) => JSON.parse(JSON.stringify(snapshotsOf(marker).at(-1)[1]));

  it("expands, collapses at 4000 ms and narrows 300 ms later", () => {
    const { hud, ctx, clock, repositions } = createMarkerHarness();
    ctx.sessionHudEnabled = false;
    hud.syncSessionHud(doneSnapshot(clock));
    const marker = hud.getStatusBadgeWindow();
    marker.webContents.emit("did-finish-load");
    assert.deepStrictEqual(lastPayload(marker), {
      kind: "done", agentName: "Codex", iconUrl: "file:///icons/codex.png", expanded: true, side: "right",
    });
    assert.strictEqual(marker.bounds.width, 202, "starts at the maximum width until the page reports");

    hud.reportStatusBadgeWidth(96);
    assert.deepStrictEqual(marker.bounds, { x: 341, y: 193, width: 98, height: 28 });
    assert.strictEqual(repositions.length, 1, "resizing the expanded marker does not reposition bubbles");

    clock.advance(3999);
    assert.strictEqual(lastPayload(marker).expanded, true);
    assert.strictEqual(marker.bounds.width, 98);

    clock.advance(1);
    assert.strictEqual(lastPayload(marker).expanded, false, "the deadline sends the collapse");
    assert.strictEqual(marker.bounds.width, 98, "the window stays wide for the collapse animation");
    assert.strictEqual(snapshotsOf(marker).length, 2);

    clock.advance(299);
    assert.strictEqual(marker.bounds.width, 98);
    clock.advance(1);
    assert.strictEqual(marker.bounds.width, 28, "the window narrows only after the collapse animation");
    assert.strictEqual(marker.bounds.x, 341);
    assert.strictEqual(snapshotsOf(marker).length, 2, "narrowing does not resend identical content");
    assert.strictEqual(repositions.length, 1);
    assert.strictEqual(clock.pending(), 0);
    hud.cleanup();
  });

  it("switches to a new completion mid-window and restarts its deadline", () => {
    const { hud, ctx, clock, repositions } = createMarkerHarness();
    ctx.sessionHudEnabled = false;
    const first = doneSnapshot(clock).sessions[0];
    hud.syncSessionHud({ sessions: [first] });
    const marker = hud.getStatusBadgeWindow();
    marker.webContents.emit("did-finish-load");
    hud.reportStatusBadgeWidth(96);

    clock.advance(2000);
    const second = {
      id: "second", state: "idle", badge: "done", updatedAt: clock.now(),
      agentId: "deepseek-harness", agentName: "DeepSeek Harness (experimental)", iconUrl: null,
    };
    hud.syncSessionHud({ sessions: [first, second] });
    assert.deepStrictEqual(lastPayload(marker), {
      kind: "done", agentName: "DeepSeek Harness", iconUrl: null, expanded: true, side: "right",
    });
    assert.strictEqual(marker.bounds.width, 202, "a different tool starts at the maximum width until it reports");
    hud.reportStatusBadgeWidth(120);
    assert.strictEqual(marker.bounds.width, 122);

    clock.advance(2000);
    assert.strictEqual(lastPayload(marker).expanded, true, "the old deadline must not collapse the new completion");
    assert.strictEqual(marker.bounds.width, 122);
    clock.advance(1999);
    assert.strictEqual(lastPayload(marker).expanded, true);
    clock.advance(1);
    assert.strictEqual(lastPayload(marker).expanded, false);
    assert.strictEqual(marker.bounds.width, 122);
    clock.advance(300);
    assert.strictEqual(marker.bounds.width, 28);
    assert.strictEqual(repositions.length, 1);
    hud.cleanup();
  });

  it("shows the collapsed marker directly when it reappears after the deadline", () => {
    const { hud, ctx, clock, repositions } = createMarkerHarness();
    ctx.sessionHudEnabled = false;
    const snapshot = doneSnapshot(clock);
    hud.syncSessionHud(snapshot);
    const marker = hud.getStatusBadgeWindow();
    marker.webContents.emit("did-finish-load");
    hud.reportStatusBadgeWidth(96);

    clock.advance(500);
    ctx.petHidden = true;
    hud.syncSessionHud(snapshot);
    assert.strictEqual(marker.isVisible(), false);
    clock.advance(5000);
    ctx.petHidden = false;
    hud.syncSessionHud(snapshot);
    assert.strictEqual(marker.isVisible(), true);
    assert.deepStrictEqual(lastPayload(marker), {
      kind: "done", agentName: "Codex", iconUrl: "file:///icons/codex.png", expanded: false, side: "right",
    });
    assert.strictEqual(marker.bounds.width, 28, "a past-deadline completion collapses immediately");
    assert.strictEqual(clock.pending(), 0);
    assert.strictEqual(repositions.length, 3, "show, hide and re-show each reposition once");
    hud.cleanup();
  });

  it("keeps the marker collapsed while do not disturb is on", () => {
    const { hud, ctx, clock, repositions } = createMarkerHarness({ doNotDisturb: true });
    ctx.sessionHudEnabled = false;
    const snapshot = doneSnapshot(clock);
    hud.syncSessionHud(snapshot);
    const marker = hud.getStatusBadgeWindow();
    marker.webContents.emit("did-finish-load");
    assert.strictEqual(lastPayload(marker).expanded, false);
    assert.strictEqual(marker.bounds.width, 28);
    assert.strictEqual(clock.pending(), 1, "the stage-boundary timer is still scheduled");
    hud.reportStatusBadgeWidth(96);
    assert.strictEqual(marker.bounds.width, 28);

    clock.advance(1000);
    ctx.doNotDisturb = false;
    hud.syncSessionHud(snapshot);
    assert.strictEqual(lastPayload(marker).expanded, true);
    assert.strictEqual(marker.bounds.width, 98);
    assert.strictEqual(repositions.length, 1);
    hud.cleanup();
  });

  it("does not expand into a permission bubble or an update bubble", () => {
    for (const kind of ["permission", "update"]) {
      let updateVisible = true;
      const permission = [null, { x: 400 }, { x: 400, y: 180, width: 80, height: 45 }];
      const updateWindow = {
        isDestroyed: () => false,
        isVisible: () => updateVisible,
        getBounds: () => ({ x: 400, y: 180, width: 80, height: 45 }),
      };
      const extraCtx = kind === "permission"
        ? { getPermissionBubbleBounds: () => permission }
        : { getUpdateBubbleWindow: () => updateWindow };
      const { hud, ctx, clock, repositions } = createMarkerHarness(extraCtx);
      ctx.sessionHudEnabled = false;
      const snapshot = doneSnapshot(clock);
      hud.syncSessionHud(snapshot);
      const marker = hud.getStatusBadgeWindow();
      marker.webContents.emit("did-finish-load");
      assert.strictEqual(lastPayload(marker).expanded, false, `${kind} bubble blocks expansion`);
      assert.strictEqual(marker.bounds.width, 28);
      hud.reportStatusBadgeWidth(96);
      assert.strictEqual(marker.bounds.width, 28, `${kind} bubble blocks the measured width too`);

      clock.advance(500);
      if (kind === "permission") ctx.getPermissionBubbleBounds = () => [];
      else updateVisible = false;
      hud.syncSessionHud(snapshot);
      assert.strictEqual(lastPayload(marker).expanded, true, `${kind} bubble cleared expands again`);
      assert.strictEqual(marker.bounds.width, 98);
      assert.strictEqual(repositions.length, 1);
      hud.cleanup();
    }
  });

  it("expands once the measured width clears a bubble that only touched the maximum width", () => {
    const bubbles = [];
    const { hud, ctx, clock } = createMarkerHarness({ getPermissionBubbleBounds: () => bubbles });
    ctx.sessionHudEnabled = false;
    hud.syncSessionHud(doneSnapshot(clock));
    const marker = hud.getStatusBadgeWindow();
    bubbles.push({ x: marker.bounds.x + 120, y: marker.bounds.y, width: 80, height: 28 });
    marker.webContents.emit("did-finish-load");
    assert.strictEqual(lastPayload(marker).expanded, false);
    assert.strictEqual(marker.bounds.width, 28);

    assert.strictEqual(hud.reportStatusBadgeWidth(96), true);
    assert.strictEqual(lastPayload(marker).expanded, true);
    assert.strictEqual(marker.bounds.width, 98);
    hud.cleanup();
  });

  it("does not show a marker for a completion older than a minute", () => {
    const { hud, ctx, clock } = createMarkerHarness();
    ctx.sessionHudEnabled = false;
    const snapshot = doneSnapshot(clock);
    clock.advance(61_000);
    hud.syncSessionHud(snapshot);
    const marker = hud.getStatusBadgeWindow();
    assert.ok(!marker || !marker.isVisible());
    assert.strictEqual(clock.pending(), 0);
    hud.cleanup();
  });

  it("does not reset the window for an unchanged width and resends after reload or rebuild", () => {
    const { hud, ctx, clock, repositions } = createMarkerHarness();
    ctx.sessionHudEnabled = false;
    const snapshot = doneSnapshot(clock);
    hud.syncSessionHud(snapshot);
    const marker = hud.getStatusBadgeWindow();
    marker.webContents.emit("did-finish-load");
    assert.strictEqual(snapshotsOf(marker).length, 1);

    hud.reportStatusBadgeWidth(96);
    const boundsAfterWidth = marker.boundsHistory.length;
    hud.reportStatusBadgeWidth(96);
    assert.strictEqual(marker.boundsHistory.length, boundsAfterWidth, "an unchanged width does not reset bounds");

    hud.syncSessionHud(snapshot);
    hud.syncSessionHud(snapshot);
    assert.strictEqual(snapshotsOf(marker).length, 1, "identical content is not resent");

    hud.reportStatusBadgeWidth(120);
    assert.strictEqual(marker.bounds.width, 122);
    assert.strictEqual(repositions.length, 1, "width changes never reposition bubbles");

    marker.webContents.emit("did-finish-load");
    assert.strictEqual(snapshotsOf(marker).length, 2, "a page reload resends once");

    marker.destroy();
    assert.strictEqual(hud.getStatusBadgeWindow(), null);
    hud.syncSessionHud(snapshot);
    const rebuilt = hud.getStatusBadgeWindow();
    assert.notStrictEqual(rebuilt, marker);
    rebuilt.webContents.emit("did-finish-load");
    assert.strictEqual(snapshotsOf(rebuilt).length, 1, "a rebuilt window gets one snapshot");
    hud.cleanup();
  });

  it("keeps the wide window following the pet while folding and narrows at 4300 ms", () => {
    const { hud, ctx, clock, repositions } = createMarkerHarness();
    ctx.sessionHudEnabled = false;
    hud.syncSessionHud(doneSnapshot(clock));
    const marker = hud.getStatusBadgeWindow();
    marker.webContents.emit("did-finish-load");
    hud.reportStatusBadgeWidth(96);
    clock.advance(4000);
    assert.deepStrictEqual(marker.bounds, { x: 341, y: 193, width: 98, height: 28 });
    assert.strictEqual(lastPayload(marker).expanded, false);

    clock.advance(100);
    ctx.getPetWindowBounds = () => ({ x: 310, y: 210, width: 100, height: 100 });
    ctx.getHitRectScreen = () => ({ left: 310, top: 210, right: 410, bottom: 310 });
    ctx.getPetBodyRect = () => ({ left: 330, top: 250, right: 390, bottom: 300 });
    ctx.getSessionHudAnchorRect = () => ({ left: 290, top: 180, right: 430, bottom: 320 });
    hud.repositionSessionHud();
    assert.deepStrictEqual(marker.bounds, { x: 391, y: 223, width: 98, height: 28 });
    assert.strictEqual(snapshotsOf(marker).length, 2, "moving in folding sends no new payload");

    clock.advance(199);
    assert.deepStrictEqual(marker.bounds, { x: 391, y: 223, width: 98, height: 28 });
    clock.advance(1);
    assert.deepStrictEqual(marker.bounds, { x: 391, y: 223, width: 28, height: 28 });
    assert.strictEqual(snapshotsOf(marker).length, 2, "narrowing resends nothing");
    assert.strictEqual(clock.pending(), 0);
    assert.strictEqual(repositions.length, 1);
    hud.cleanup();
  });

  it("validates reported width in the window coordinator", () => {
    const { hud, ctx, clock } = createMarkerHarness();
    ctx.sessionHudEnabled = false;
    hud.syncSessionHud(doneSnapshot(clock));
    const marker = hud.getStatusBadgeWindow();
    marker.webContents.emit("did-finish-load");
    for (const bad of [null, undefined, "96", NaN, Infinity, -Infinity, 25, 200.5, 201, {}, [], true]) {
      assert.strictEqual(hud.reportStatusBadgeWidth(bad), false, `bad width ${String(bad)}`);
    }
    assert.strictEqual(marker.bounds.width, 202, "invalid widths leave the maximum width untouched");
    assert.strictEqual(hud.reportStatusBadgeWidth(26), true);
    assert.strictEqual(marker.bounds.width, 28);
    assert.strictEqual(hud.reportStatusBadgeWidth(96), true);
    assert.strictEqual(marker.bounds.width, 98);
    assert.strictEqual(hud.reportStatusBadgeWidth(96.5), true);
    assert.strictEqual(marker.bounds.width, 99);
    assert.strictEqual(hud.reportStatusBadgeWidth(200), true);
    assert.strictEqual(marker.bounds.width, 202);
    hud.cleanup();
  });

  it("keeps a collapsed completion collapsed and shows a newer one after a system clock rollback", () => {
    const { hud, ctx, clock } = createMarkerHarness();
    ctx.sessionHudEnabled = false;
    const first = doneSnapshot(clock).sessions[0];
    const snapshot = { sessions: [first] };
    hud.syncSessionHud(snapshot);
    const marker = hud.getStatusBadgeWindow();
    marker.webContents.emit("did-finish-load");
    hud.reportStatusBadgeWidth(96);

    clock.advance(4300);
    assert.strictEqual(lastPayload(marker).expanded, false);
    assert.strictEqual(marker.bounds.width, 28);
    assert.strictEqual(clock.pending(), 0);

    clock.rollbackSystem(3000);
    hud.syncSessionHud(snapshot);
    assert.strictEqual(lastPayload(marker).expanded, false, "a system clock rollback must not reopen the collapsed marker");
    assert.strictEqual(marker.bounds.width, 28);
    assert.strictEqual(clock.pending(), 0);

    const second = {
      id: "second", state: "idle", badge: "done", updatedAt: clock.now(),
      agentId: "deepseek-harness", agentName: "DeepSeek Harness (experimental)", iconUrl: null,
    };
    hud.syncSessionHud({ sessions: [first, second] });
    assert.deepStrictEqual(lastPayload(marker), {
      kind: "done", agentName: "DeepSeek Harness", iconUrl: null, expanded: true, side: "right",
    });
    assert.strictEqual(marker.bounds.width, 202, "the newer completion opens at max width until it reports");
    hud.reportStatusBadgeWidth(120);
    assert.strictEqual(marker.bounds.width, 122);
    assert.ok(clock.pending() > 0);
    hud.cleanup();
    assert.strictEqual(clock.pending(), 0);
  });

  it("narrows after a sync just before the folding deadline crosses it during setBounds", () => {
    const { hud, ctx, clock } = createMarkerHarness();
    ctx.sessionHudEnabled = false;
    const snapshot = doneSnapshot(clock);
    hud.syncSessionHud(snapshot);
    const marker = hud.getStatusBadgeWindow();
    marker.webContents.emit("did-finish-load");
    hud.reportStatusBadgeWidth(96);

    clock.advance(4000);
    assert.strictEqual(lastPayload(marker).expanded, false);
    assert.strictEqual(marker.bounds.width, 98);
    clock.advance(299);

    const originalSetBounds = marker.setBounds.bind(marker);
    let advanceDuringSetBounds = true;
    marker.setBounds = (bounds) => {
      originalSetBounds(bounds);
      if (advanceDuringSetBounds) {
        advanceDuringSetBounds = false;
        clock.advance(2);
      }
    };

    hud.syncSessionHud(snapshot);
    assert.strictEqual(marker.bounds.width, 98, "the wide window remains until the zero-delay timer runs");
    assert.strictEqual(clock.pending(), 1);
    clock.advance(0);
    assert.strictEqual(marker.bounds.width, 28);
    assert.strictEqual(lastPayload(marker).expanded, false);
    assert.strictEqual(clock.pending(), 0);
    hud.cleanup();
  });

  it("reschedules a timer that fires one millisecond early and still collapses on time", () => {
    const { hud, ctx, clock } = createMarkerHarness();
    ctx.sessionHudEnabled = false;
    const snapshot = doneSnapshot(clock);
    hud.syncSessionHud(snapshot);
    const marker = hud.getStatusBadgeWindow();
    marker.webContents.emit("did-finish-load");
    hud.reportStatusBadgeWidth(96);

    clock.advance(3999);
    assert.strictEqual(lastPayload(marker).expanded, true);
    assert.strictEqual(clock.pending(), 1);
    assert.strictEqual(clock.fireNext(), true);
    assert.strictEqual(lastPayload(marker).expanded, true, "an early firing must not collapse before 4000 ms");
    assert.strictEqual(clock.pending(), 1, "the early firing reschedules the remaining millisecond");
    clock.advance(1);
    assert.strictEqual(lastPayload(marker).expanded, false, "the collapse still starts at 4000 ms");
    assert.strictEqual(marker.bounds.width, 98);

    clock.advance(299);
    assert.strictEqual(marker.bounds.width, 98);
    clock.advance(1);
    assert.strictEqual(marker.bounds.width, 28, "the window still narrows at 4300 ms");
    assert.strictEqual(clock.pending(), 0);
    hud.cleanup();
  });

  it("rejects width while hidden and recovers after re-showing resends content", () => {
    const { hud, ctx, clock } = createMarkerHarness();
    ctx.sessionHudEnabled = false;
    const snapshot = doneSnapshot(clock);
    hud.syncSessionHud(snapshot);
    const marker = hud.getStatusBadgeWindow();
    marker.webContents.emit("did-finish-load");
    assert.strictEqual(snapshotsOf(marker).length, 1);

    ctx.petHidden = true;
    hud.syncSessionHud(snapshot);
    assert.strictEqual(marker.isVisible(), false);
    assert.strictEqual(hud.reportStatusBadgeWidth(96), false, "an invisible marker rejects width reports");

    ctx.petHidden = false;
    hud.syncSessionHud(snapshot);
    assert.strictEqual(marker.isVisible(), true);
    assert.strictEqual(snapshotsOf(marker).length, 2, "re-showing resends identical content");
    assert.strictEqual(marker.bounds.width, 202, "the marker falls back to max width until the page reports again");
    assert.strictEqual(hud.reportStatusBadgeWidth(96), true);
    assert.strictEqual(marker.bounds.width, 98);
    hud.cleanup();
  });

  it("clears every marker timer on cleanup", () => {
    const { hud, ctx, clock } = createMarkerHarness();
    ctx.sessionHudEnabled = false;
    hud.syncSessionHud(doneSnapshot(clock));
    const marker = hud.getStatusBadgeWindow();
    marker.webContents.emit("did-finish-load");
    assert.ok(clock.pending() > 0, "the expansion deadline is scheduled");
    clock.advance(4000);
    assert.ok(clock.pending() > 0, "the collapse window is scheduled");
    hud.cleanup();
    assert.strictEqual(clock.pending(), 0);
  });

  it("renders manual unread at fixed 26x26 without expanding, survives Dashboard views, and yields to higher priority", () => {
    const { hud, ctx, clock } = createMarkerHarness();
    ctx.sessionHudEnabled = false;
    const manualSession = {
      id: "manual",
      state: "idle",
      badge: "idle",
      updatedAt: clock.now() - 120_000,
      agentId: "claude-code",
      agentName: "Claude Code",
      iconUrl: "file:///icons/claude.png",
      manuallyUnread: true,
      manuallyUnreadAt: clock.now(),
    };
    hud.syncSessionHud({ sessions: [manualSession] });
    const marker = hud.getStatusBadgeWindow();
    marker.webContents.emit("did-finish-load");
    assert.strictEqual(marker.isVisible(), true);
    assert.deepStrictEqual(lastPayload(marker), {
      kind: "unread",
      agentName: "Claude Code",
      iconUrl: "file:///icons/claude.png",
      side: "right",
    });
    assert.strictEqual(marker.bounds.width, 28, "manual unread stays collapsed at 26+2px");
    assert.strictEqual(marker.bounds.height, 28);
    assert.strictEqual(clock.pending(), 0, "manual unread must not schedule a 4s expand/collapse timer");
    assert.strictEqual(hud.reportStatusBadgeWidth(120), false, "manual unread never accepts wide measurements");

    // Viewing Dashboard must NOT clear manual unread.
    hud.noteDashboardShown();
    assert.strictEqual(marker.isVisible(), true);
    assert.strictEqual(lastPayload(marker).kind, "unread");

    // A new unseen completion outranks manual unread, then viewing Dashboard falls back to manual unread.
    const doneSession = doneSnapshot(clock).sessions[0];
    hud.syncSessionHud({ sessions: [manualSession, doneSession] });
    assert.strictEqual(lastPayload(marker).kind, "done");
    assert.strictEqual(lastPayload(marker).expanded, true);

    hud.noteDashboardShown();
    assert.strictEqual(marker.isVisible(), true);
    assert.deepStrictEqual(lastPayload(marker), {
      kind: "unread",
      agentName: "Claude Code",
      iconUrl: "file:///icons/claude.png",
      side: "right",
    });
    assert.strictEqual(marker.bounds.width, 28);
    assert.strictEqual(clock.pending(), 0);

    // Toggling preference off suppresses all IPC; toggling back on restores manual unread from snapshot.
    ctx.sessionStatusBadgeEnabled = false;
    hud.syncSessionHud({ sessions: [manualSession] });
    assert.strictEqual(marker.isVisible(), false);
    const msgCountWhileOff = marker.messages.length;
    hud.sendI18n();
    assert.strictEqual(marker.messages.length, msgCountWhileOff);

    ctx.sessionStatusBadgeEnabled = true;
    hud.syncSessionHud({ sessions: [manualSession] });
    assert.strictEqual(marker.isVisible(), true);
    assert.strictEqual(lastPayload(marker).kind, "unread");
    hud.cleanup();
  });
});
