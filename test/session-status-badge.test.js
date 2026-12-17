"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const geometry = require("../src/session-status-badge-geometry");

describe("session attention marker geometry", () => {
  it("anchors the marker at the pet's upper right", () => {
    const result = geometry.computeStatusBadgeBounds({
      hitRect: { left: 40, top: 80, right: 140, bottom: 180 },
      workArea: { x: 0, y: 0, width: 800, height: 600 },
    });
    assert.strictEqual(result.side, "right");
    assert.deepStrictEqual(result.contentBounds, {
      x: 140 + geometry.constants.STATUS_BADGE_PET_GAP,
      y: 80,
      width: geometry.constants.STATUS_BADGE_WIDTH,
      height: geometry.constants.STATUS_BADGE_HEIGHT,
    });
  });

  it("uses the stable theme anchor instead of a larger dynamic hitbox", () => {
    const result = geometry.computeStatusBadgeBounds({
      hitRect: { left: 10, top: 40, right: 180, bottom: 220 },
      anchorRect: { left: 70, top: 90, right: 130, bottom: 170 },
      workArea: { x: 0, y: 0, width: 800, height: 600 },
    });
    assert.strictEqual(result.contentBounds.x, 130 + geometry.constants.STATUS_BADGE_PET_GAP);
    assert.strictEqual(result.contentBounds.y, 90);
  });

  it("flips left only when the right edge cannot fit", () => {
    const result = geometry.computeStatusBadgeBounds({
      hitRect: { left: 690, top: 80, right: 790, bottom: 180 },
      workArea: { x: 0, y: 0, width: 800, height: 600 },
    });
    assert.strictEqual(result.side, "left");
    assert.strictEqual(
      result.contentBounds.x,
      690 - geometry.constants.STATUS_BADGE_PET_GAP - geometry.constants.STATUS_BADGE_WIDTH
    );
  });

  it("scales the content and shell together", () => {
    const scale = 1.6;
    const result = geometry.computeStatusBadgeBounds({
      hitRect: { left: 100, top: 100, right: 180, bottom: 220 },
      workArea: { x: 0, y: 0, width: 1200, height: 900 },
      scale,
    });
    assert.strictEqual(result.contentBounds.width, Math.round(geometry.constants.STATUS_BADGE_WIDTH * scale));
    assert.strictEqual(result.contentBounds.height, Math.round(geometry.constants.STATUS_BADGE_HEIGHT * scale));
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
    setBounds() {}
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
