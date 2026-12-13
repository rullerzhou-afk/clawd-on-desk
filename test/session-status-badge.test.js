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
    assert.match(hud, /"session-status-badge:snapshot", \{ kind: attention.current\(\) \}/);
    assert.match(renderer, /sessionStatusBadgeAPI\.openDashboard\(\)/);
    assert.doesNotMatch(renderer, /ackCompletion|metric-count|toggleCollapsed/);
    assert.match(html, /\.marker-attention/);
    assert.match(html, /\.marker-done/);
  });

  it("keeps the badge independent from the click-revealed legacy list", () => {
    assert.match(hud, /function syncStatusBadge\(/);
    assert.match(hud, /function statusBadgeEligible\(/);
    assert.match(hud, /enabled: ctx\.sessionStatusBadgeEnabled/);
    assert.doesNotMatch(
      hud.match(/function statusBadgeEligible\([\s\S]*?\n  \}/)[0],
      /ctx\.sessionHudEnabled/
    );
    assert.match(hud, /syncStatusBadge\(snapshot, scale, statusBadgeComputed, options\)/);
    assert.match(hud, /session-status-badge\.html/);
  });

  it("wires the independent preference through preferences, settings, and main", () => {
    const prefs = fs.readFileSync(path.join(root, "prefs.js"), "utf8");
    const sessions = fs.readFileSync(path.join(root, "settings-tab-sessions.js"), "utf8");
    const main = fs.readFileSync(path.join(root, "main.js"), "utf8");
    assert.match(prefs, /sessionStatusBadgeEnabled: \{ type: "boolean", default: false \}/);
    assert.match(sessions, /key: "sessionStatusBadgeEnabled"/);
    assert.match(main, /let sessionStatusBadgeEnabled = _settingsController\.get\("sessionStatusBadgeEnabled"\)/);
    assert.match(main, /get sessionStatusBadgeEnabled\(\) \{ return sessionStatusBadgeEnabled; \}/);
    assert.match(main, /sessionStatusBadgeEnabled: \(v\) => \{ sessionStatusBadgeEnabled = v; \}/);
  });
});

// Exercise the production HUD coordinator without opening desktop windows.
function createMarkerHarness() {
  const { EventEmitter } = require("node:events");
  const file = path.join(__dirname, "../src/session-hud.js");
  const localRequire = require("node:module").createRequire(file);
  class Window extends EventEmitter {
    constructor() {
      super();
      this.visible = false;
      this.messages = [];
      this.webContents = Object.assign(new EventEmitter(), {
        isDestroyed: () => false,
        send: (name, payload) => this.messages.push([name, payload]),
      });
    }
    loadFile() {}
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
  const ctx = {
    win: new Window(), sessionHudEnabled: true, sessionHudPinned: true,
    sessionStatusBadgeEnabled: true,
    getPetWindowBounds: () => ({ x: 260, y: 180, width: 100, height: 100 }),
    getHitRectScreen: () => ({ left: 260, top: 180, right: 360, bottom: 280 }),
  };
  return { hud: context.module.exports(ctx), ctx };
}

describe("attention marker window", () => {
  it("clears only visible rows and leaves a folded event until Dashboard opens", () => {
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
});
