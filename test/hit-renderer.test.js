"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const HIT_RENDERER = path.join(__dirname, "..", "src", "hit-renderer.js");
const SOURCE = fs.readFileSync(HIT_RENDERER, "utf8").replace(/\r\n/g, "\n");

class FakeArea {
  constructor() {
    this.style = {};
    this.classList = {
      _set: new Set(),
      add: (c) => this.classList._set.add(c),
      remove: (c) => this.classList._set.delete(c),
    };
    this.offsetWidth = 200;
    this.listeners = new Map();
  }
  addEventListener(event, cb) { this.listeners.set(event, cb); }
  setPointerCapture() {}
}

function createHarness({ isMac = false, sendState = {}, timeOrigin } = {}) {
  const apiCalls = [];
  const apiHandlers = {};
  const windowListeners = new Map();
  const area = new FakeArea();

  const fakeDocument = {
    getElementById(id) { return id === "hit-area" ? area : null; },
    addEventListener(event, cb) {
      if (!fakeDocument._listeners) fakeDocument._listeners = new Map();
      fakeDocument._listeners.set(event, cb);
    },
    _dispatch(event, payload) {
      const cb = fakeDocument._listeners && fakeDocument._listeners.get(event);
      if (cb) cb(payload);
    },
  };

  const timers = [];
  let timerId = 0;
  const context = {
    document: fakeDocument,
    window: {
      hitPlatform: { isMac, platform: isMac ? "darwin" : "win32" },
      hitThemeConfig: { reactions: {
        double: { file: "flail.svg", duration: 3500 },
        annoyed: { file: "annoyed.svg", duration: 3500 },
        clickLeft: { file: "left.svg", duration: 2500 },
        clickRight: { file: "right.svg", duration: 2500 },
      } },
      hitAPI: {
        onThemeConfig: (cb) => { apiHandlers.themeConfig = cb; },
        dragLock: (...args) => apiCalls.push(["dragLock", ...args]),
        dragMove: () => apiCalls.push(["dragMove"]),
        dragEnd: (intentional) => apiCalls.push(["dragEnd", intentional]),
        showContextMenu: () => apiCalls.push(["showContextMenu"]),
        focusTerminal: () => apiCalls.push(["focusTerminal"]),
        exitMiniMode: () => apiCalls.push(["exitMiniMode"]),
        showDashboard: () => apiCalls.push(["showDashboard"]),
        revealSessionHud: () => apiCalls.push(["revealSessionHud"]),
        startDragReaction: (direction) => apiCalls.push(["startDragReaction", direction]),
        endDragReaction: () => apiCalls.push(["endDragReaction"]),
        playClickReaction: (svg, d) => apiCalls.push(["playClickReaction", svg, d]),
        onStateSync: (cb) => { apiHandlers.stateSync = cb; },
        onCancelReaction: (cb) => { apiHandlers.cancelReaction = cb; },
        onForceDragRelease: (cb) => { apiHandlers.forceDragRelease = cb; },
        // Drop bridge (#459): fake files carry .path; "" mimics webUtils
        // returning nothing for non-filesystem Files.
        getPathForFile: (file) => (file && file.path) || "",
        dropPaths: (paths) => apiCalls.push(["dropPaths", paths]),
        onDropAccepted: (cb) => { apiHandlers.dropAccepted = cb; },
      },
      addEventListener: (event, cb) => { windowListeners.set(event, cb); },
    },
    setTimeout: (cb, ms) => {
      const t = { id: ++timerId, cb, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimeout: (t) => { if (t) t.cleared = true; },
    requestAnimationFrame: (cb) => context.setTimeout(cb, 16),
    cancelAnimationFrame: (t) => context.clearTimeout(t),
    console: { warn() {} },
    // Only a harness that cares about document start times gets a clock;
    // the rest exercise the Date.now() fallback.
    ...(timeOrigin != null ? { performance: { timeOrigin } } : {}),
  };
  context.globalThis = context;

  vm.runInNewContext(SOURCE, context);

  // Apply initial state if provided
  if (apiHandlers.stateSync && Object.keys(sendState).length) {
    apiHandlers.stateSync(sendState);
  } else if (apiHandlers.stateSync) {
    // Default: idle, non-mini, non-DND
    apiHandlers.stateSync({ currentState: "idle", miniMode: false, dndEnabled: false });
  }

  let lastDownX = 100;
  let lastDownY = 100;

  // A release with no coordinates lands where the press started, so a test
  // only gets a displacement when it asks for one.
  function pointerup(options = {}) {
    fakeDocument._dispatch("pointerup", {
      button: 0,
      pointerId: 1,
      pointerType: "mouse",
      ctrlKey: false,
      metaKey: false,
      clientX: lastDownX,
      clientY: lastDownY,
      ...options,
    });
  }

  function pointerdown(options = {}) {
    const event = {
      button: 0,
      pointerId: 1,
      pointerType: "mouse",
      clientX: 100,
      clientY: 100,
      ...options,
    };
    lastDownX = event.clientX;
    lastDownY = event.clientY;
    const cb = area.listeners.get("pointerdown");
    if (cb) cb(event);
  }

  function pointermove({ clientX = 100, clientY = 100, buttons = 1, pointerId } = {}) {
    fakeDocument._dispatch("pointermove", { clientX, clientY, buttons, pointerId });
  }

  function fireTimer(predicate) {
    const t = timers.find((x) => !x.cleared && predicate(x));
    if (!t) return false;
    t.cleared = true;
    t.cb();
    return true;
  }

  return {
    apiCalls,
    apiHandlers,
    pointerdown,
    pointermove,
    pointerup,
    fireTimer,
    timers,
    area,
    context,
    windowListeners,
    // The drag id of the most recent press.
    lastDragId: () => apiCalls.filter(([name, locked]) => name === "dragLock" && locked).at(-1)[3],
  };
}

describe("hit-renderer drag-move backpressure", () => {
  it("PR #1486 seeds drag ids with the document's start time so they stay unique across reloads", () => {
    // A theme reload or crash recovery replaces the document while main may
    // still hold a release armed for the previous document's drag id.
    const h = createHarness({ timeOrigin: 2000.75 });
    h.pointerdown({});
    assert.strictEqual(h.lastDragId(), 2001);
  });

  it("falls back to the wall clock when the document has no performance time origin", () => {
    const before = Date.now();
    const h = createHarness();
    h.pointerdown({});
    const after = Date.now();
    assert.ok(h.lastDragId() >= before + 1 && h.lastDragId() <= after + 1, h.lastDragId());
  });

  it("falls back to the wall clock when the time origin is not a finite number", () => {
    const before = Date.now();
    const h = createHarness({ timeOrigin: NaN });
    h.pointerdown({});
    const after = Date.now();
    assert.ok(h.lastDragId() >= before + 1 && h.lastDragId() <= after + 1, h.lastDragId());
  });

  it("uses a matching Windows mouse release when every move was coalesced", () => {
    for (const [x, y, ctrlKey] of [[70, 0, true], [0, -4, false]]) {
      const h = createHarness();
      h.pointerdown({ pointerId: 9 });
      h.pointerup({ pointerId: 9, clientX: 100 + x, clientY: 100 + y, ctrlKey });
      const unlock = h.apiCalls.find(([name, locked]) => name === "dragLock" && !locked);
      assert.deepStrictEqual({ ...unlock[4] }, { x, y });
      assert.deepStrictEqual(h.apiCalls.filter(([name]) => name === "dragEnd"), [["dragEnd", true]]);
      assert.ok(!h.apiCalls.some(([name]) => ["showDashboard", "revealSessionHud", "startDragReaction"].includes(name)));
    }
  });

  it("PR #1469 reports a quick Windows drop with no pointermove as this drag's dragId plus the displacement", () => {
    const h = createHarness();
    // Two earlier gestures make the active drag ID distinguishable from the
    // pointer ID, so a swapped argument order can't pass by coincidence.
    h.pointerdown({ pointerId: 1 });
    h.pointerup({ pointerId: 1 });
    h.pointerdown({ pointerId: 2, pointerType: "touch" });
    h.pointerup({ pointerId: 2, pointerType: "touch" });
    h.pointerdown({ pointerId: 9, clientX: 80, clientY: 45 });
    const dragId = h.lastDragId();
    h.apiCalls.length = 0;
    h.pointerup({ pointerId: 9, clientX: 150, clientY: 30 });
    const unlocks = h.apiCalls.filter(([name]) => name === "dragLock");
    assert.deepStrictEqual(unlocks.map(([name, locked, pointerType, id, delta]) => [name, locked, pointerType, id, delta && { ...delta }]), [
      ["dragLock", false, undefined, dragId, { x: 70, y: -15 }],
    ]);
    assert.deepStrictEqual(h.apiCalls.filter(([name]) => name === "dragEnd"), [["dragEnd", true]]);
  });

  it("preserves clicks at the drag threshold and ignores untrusted release deltas", () => {
    for (const [kind, up] of [
      ["threshold", { clientX: 103, clientY: 97 }],
      ["other pointer", { pointerId: 2, clientX: 170 }],
      ["pen", { pointerType: "pen", clientX: 170 }],
      ["invalid", { clientX: NaN, clientY: 170 }],
      ["non-Windows", { clientX: 170 }],
    ]) {
      const h = createHarness();
      if (kind === "non-Windows") h.context.window.hitPlatform.platform = "linux";
      h.pointerdown();
      h.pointerup({ ...up, ctrlKey: true });
      assert.ok(!h.apiCalls.some(([name]) => name === "dragEnd"), kind);
      if (kind === "threshold") assert.ok(h.apiCalls.some(([name]) => name === "showDashboard"));
    }
  });

  it("preserves the Windows mouse displacement when released before the first frame", () => {
    const h = createHarness();
    h.pointerdown({ clientX: 80, clientY: 45 });
    h.pointermove({ clientX: 50, clientY: 52 });
    h.pointerup({ clientX: 36, clientY: 61 });
    const unlock = h.apiCalls.find(([name, locked]) => name === "dragLock" && !locked);
    assert.deepStrictEqual({ ...unlock[4] }, { x: -44, y: 16 });
    assert.equal(h.fireTimer(t => t.ms === 16), false);
    assert.equal(h.apiCalls.some(([name]) => name === "revealSessionHud"), false);
  });

  it("omits release displacement for clicks, interruptions, other pointers and other platforms", () => {
    for (const kind of ["click", "cancel", "pen", "touch", "mismatch", "mac", "linux"]) {
      const h = createHarness({ isMac: kind === "mac" });
      if (kind === "linux") h.context.window.hitPlatform.platform = "linux";
      h.pointerdown({ pointerType: ["touch", "pen"].includes(kind) ? kind : "mouse" });
      if (kind !== "click") h.pointermove({ clientX: 150 });
      if (kind === "cancel") h.apiHandlers.forceDragRelease();
      h.pointerup({ clientX: kind === "click" ? 103 : 150, pointerId: kind === "mismatch" ? 2 : 1 });
      const unlock = h.apiCalls.find(([name, locked]) => name === "dragLock" && !locked);
      assert.equal(unlock?.[4], undefined, kind);
    }
  });

  it("holds the next drag-move until main replies, then sends one catch-up; release drops it", async () => {
    const h = createHarness();
    const replies = [];
    h.context.window.hitAPI.dragMove = () => {
      h.apiCalls.push(["dragMove"]);
      return new Promise((resolve, reject) => replies.push({ resolve, reject }));
    };
    const moves = () => h.apiCalls.filter((c) => c[0] === "dragMove").length;
    const frame = () => h.fireTimer((t) => t.ms === 16);
    const flush = () => new Promise(setImmediate);

    h.pointerdown({ clientX: 100 });
    h.pointermove({ clientX: 120 });
    assert.ok(frame());
    assert.strictEqual(moves(), 1);

    h.pointermove({ clientX: 130 });
    h.pointermove({ clientX: 140 });
    assert.strictEqual(frame(), false, "no frame queued while a move is in flight");

    replies.shift().resolve();
    await flush();
    assert.ok(frame(), "the pointer moved meanwhile, so one catch-up frame is queued");
    assert.strictEqual(moves(), 2);

    h.pointermove({ clientX: 150 });
    h.pointerup({ clientX: 150 });
    replies.shift().resolve();
    await flush();
    assert.strictEqual(frame(), false, "a reply after release sends nothing");
    assert.strictEqual(moves(), 2);

    // A failed reply (main's handler threw) must still free the slot, or no
    // later drag would move the pet.
    h.pointerdown({ clientX: 150 });
    h.pointermove({ clientX: 170 });
    assert.ok(frame());
    replies.shift().reject(new Error("main threw"));
    await flush();
    h.pointermove({ clientX: 180 });
    assert.ok(frame(), "a rejected reply still frees the in-flight slot");
    assert.strictEqual(moves(), 4);
  });
});

describe("hit-renderer input layer", () => {
  it("plain single click reveals HUD, does NOT call focusTerminal", () => {
    const h = createHarness();
    h.pointerup({});
    const names = h.apiCalls.map((c) => c[0]);
    assert.ok(names.includes("revealSessionHud"), "should call revealSessionHud");
    assert.ok(!names.includes("focusTerminal"), "must not call focusTerminal");
  });

  it("Ctrl+click on non-mac opens Dashboard, does NOT call reveal", () => {
    const h = createHarness({ isMac: false });
    h.pointerup({ ctrlKey: true });
    const names = h.apiCalls.map((c) => c[0]);
    assert.ok(names.includes("showDashboard"), "should open Dashboard");
    assert.ok(!names.includes("revealSessionHud"), "must not reveal HUD on Ctrl+click");
  });

  it("Cmd+click on mac opens Dashboard", () => {
    const h = createHarness({ isMac: true });
    h.pointerup({ metaKey: true });
    const names = h.apiCalls.map((c) => c[0]);
    assert.ok(names.includes("showDashboard"));
    assert.ok(!names.includes("revealSessionHud"));
  });

  it("Ctrl+click on mac does NOT open Dashboard and does NOT reveal (system right-click)", () => {
    const h = createHarness({ isMac: true });
    h.pointerup({ ctrlKey: true });
    const names = h.apiCalls.map((c) => c[0]);
    assert.ok(!names.includes("showDashboard"), "mac Ctrl+click must not trigger Dashboard");
    assert.ok(!names.includes("revealSessionHud"), "mac Ctrl+click must not reveal HUD");
  });

  it("miniMode + plain click calls exitMiniMode (not reveal)", () => {
    const h = createHarness();
    h.apiHandlers.stateSync({ miniMode: true });
    h.pointerup({});
    const names = h.apiCalls.map((c) => c[0]);
    assert.ok(names.includes("exitMiniMode"), "miniMode plain click should exit mini");
    assert.ok(!names.includes("revealSessionHud"), "miniMode plain click should not reveal HUD");
  });

  it("miniMode + Ctrl+click goes to Dashboard, does NOT exit mini (preserves pre-v5 behavior)", () => {
    const h = createHarness({ isMac: false });
    h.apiHandlers.stateSync({ miniMode: true });
    h.pointerup({ ctrlKey: true });
    const names = h.apiCalls.map((c) => c[0]);
    assert.ok(names.includes("showDashboard"), "Ctrl+click in mini should still open Dashboard");
    assert.ok(!names.includes("exitMiniMode"), "Ctrl+click in mini must NOT exit mini");
  });

  it("does not trigger reveal in working state but still reveals HUD on click (gating is for reactions only)", () => {
    const h = createHarness();
    h.apiHandlers.stateSync({ currentState: "working" });
    h.pointerup({});
    const names = h.apiCalls.map((c) => c[0]);
    // v5 change: reveal HUD even in non-idle states (so user can peek progress)
    assert.ok(names.includes("revealSessionHud"));
    assert.ok(!names.includes("focusTerminal"));
  });

  it("DND + double click does NOT play reaction (canPlayReactionNow fresh-read)", () => {
    const h = createHarness();
    h.apiHandlers.stateSync({ dndEnabled: true });
    h.pointerup({});
    h.pointerup({});
    // Fire the reaction timer
    h.fireTimer((t) => t.ms === 400);
    const names = h.apiCalls.map((c) => c[0]);
    assert.ok(!names.includes("playClickReaction"), "DND must gate reaction playback");
  });

  it("Ctrl+click resets click accumulator (no stale double-click)", () => {
    const h = createHarness({ isMac: false });
    h.pointerup({});            // plain click 1 — accumulates
    h.pointerup({ ctrlKey: true }); // Ctrl+click should reset
    h.pointerup({});            // plain click 2 — must be a fresh first click
    // Fire the reset timer (single-click path schedules 400ms reset)
    h.fireTimer((t) => t.ms === 400);
    const names = h.apiCalls.map((c) => c[0]);
    // No double-click reaction should fire from "1 + reset + 1"
    assert.ok(!names.includes("playClickReaction"),
      "Ctrl+click between plain clicks should not produce a double-click reaction");
  });

  it("cancel-reaction clears reactionTimer + accumulator", () => {
    const h = createHarness();
    h.pointerup({});
    h.pointerup({});  // clickCount=2, sets reactionTimer
    h.apiHandlers.cancelReaction();
    // Subsequent timer fire should be no-op (cleared)
    const before = h.apiCalls.length;
    h.fireTimer((t) => t.ms === 400);
    assert.strictEqual(h.apiCalls.length, before,
      "after cancelReaction, no new reaction should fire");
  });

  it("a drag that starts inside the click window cancels the pending click reaction", () => {
    const h = createHarness();
    h.pointerup({});
    h.pointerup({});                              // double click arms a 400ms reaction
    h.pointerdown({});
    h.pointermove({ clientX: 130, buttons: 1 });  // the press turns into a real drag
    assert.strictEqual(h.fireTimer((t) => t.ms === 400), false, "the drag must clear the click timer");
    assert.ok(!h.apiCalls.some(([name]) => name === "playClickReaction"));
  });

  it("a quick drop with no pointermove cancels the pending click reaction", () => {
    const h = createHarness();
    h.pointerup({});
    h.pointerup({});                              // double click arms a 400ms reaction
    h.pointerdown({});
    h.pointerup({ clientX: 130 });                // released past the threshold without a move
    assert.strictEqual(h.fireTimer((t) => t.ms === 400), false, "the drop must clear the click timer");
    assert.ok(!h.apiCalls.some(([name]) => name === "playClickReaction"));
  });

  it("a press that stays below the drag threshold keeps the pending click reaction", () => {
    const h = createHarness();
    h.pointerup({});
    h.pointerup({});
    h.pointerdown({});
    h.fireTimer((t) => t.ms === 400);
    assert.ok(h.apiCalls.some(([name]) => name === "playClickReaction"));
  });

  it("nothing plays a click reaction while a drag is in progress", () => {
    const h = createHarness();
    h.pointerdown({});
    h.pointermove({ clientX: 130, buttons: 1 });
    h.apiHandlers.dropAccepted();
    assert.ok(!h.apiCalls.some(([name]) => name === "playClickReaction"));
  });

  it("updates the drag reaction when horizontal direction changes", () => {
    const h = createHarness();
    h.pointerdown({ clientX: 100, clientY: 100 });
    h.pointermove({ clientX: 90, clientY: 100 });
    h.pointermove({ clientX: 80, clientY: 100 });
    h.pointermove({ clientX: 95, clientY: 100 });

    assert.deepStrictEqual(
      h.apiCalls.filter((call) => call[0] === "startDragReaction"),
      [
        ["startDragReaction", "left"],
        ["startDragReaction", "right"],
      ]
    );
  });

  for (const [terminalEvent, finishDrag] of [
    ["pointerup", (h) => h.pointerup({ clientX: 90 })],
    ["pointercancel", (h) => h.area.listeners.get("pointercancel")()],
    ["lostpointercapture", (h) => h.area.listeners.get("lostpointercapture")()],
  ]) {
    it(`ends an actual drag on ${terminalEvent} after a late cancel cleared the local reaction flag`, () => {
      const h = createHarness();
      h.pointerdown({ clientX: 100, clientY: 100 });
      h.pointermove({ clientX: 90, clientY: 100 });

      h.apiHandlers.cancelReaction();
      finishDrag(h);

      assert.deepStrictEqual(
        h.apiCalls.filter((call) => call[0] === "endDragReaction"),
        [["endDragReaction"]]
      );
    });
  }

  it("does not send a drag-reaction end for a click below the drag threshold", () => {
    const h = createHarness();
    h.pointerdown({ clientX: 100, clientY: 100 });
    h.pointerup({ clientX: 100 });

    assert.deepStrictEqual(
      h.apiCalls.filter((call) => call[0] === "endDragReaction"),
      []
    );
  });
});

describe("hit-renderer OS file drop (#459)", () => {
  function makeDragEvent({ types = ["Files"], files = [] } = {}) {
    return {
      prevented: false,
      preventDefault() { this.prevented = true; },
      dataTransfer: { types, files, dropEffect: "" },
    };
  }

  it("macOS registers no drop machinery at all: no listeners, no affordance, no accept handler", () => {
    const h = createHarness({ isMac: true });
    assert.strictEqual(h.area.listeners.get("dragover"), undefined);
    assert.strictEqual(h.area.listeners.get("drop"), undefined);
    assert.strictEqual(h.apiHandlers.dropAccepted, undefined);
  });

  it("dragover with files shows the copy affordance outside mini mode", () => {
    const h = createHarness();
    const evt = makeDragEvent();
    h.area.listeners.get("dragover")(evt);
    assert.strictEqual(evt.prevented, true);
    assert.strictEqual(evt.dataTransfer.dropEffect, "copy");
  });

  it("dragover gives no affordance in mini mode or for non-file drags", () => {
    const mini = createHarness({ sendState: { currentState: "idle", miniMode: true, dndEnabled: false } });
    const miniEvt = makeDragEvent();
    mini.area.listeners.get("dragover")(miniEvt);
    assert.strictEqual(miniEvt.prevented, false);
    assert.strictEqual(miniEvt.dataTransfer.dropEffect, "");

    const h = createHarness();
    const textEvt = makeDragEvent({ types: ["text/plain"] });
    h.area.listeners.get("dragover")(textEvt);
    assert.strictEqual(textEvt.prevented, false);
  });

  it("drop resolves paths through the preload bridge, filtering non-filesystem Files", () => {
    const h = createHarness();
    const evt = makeDragEvent({ files: [{ path: "" }, { path: "/proj/dir" }, { path: "/other" }] });
    h.area.listeners.get("drop")(evt);
    assert.strictEqual(evt.prevented, true);
    // Array.from: the paths array is born in the vm realm — copy it into the
    // host realm so deepStrictEqual's prototype check passes.
    const dropCalls = h.apiCalls
      .filter((c) => c[0] === "dropPaths")
      .map((c) => [c[0], Array.from(c[1])]);
    assert.deepStrictEqual(dropCalls, [["dropPaths", ["/proj/dir", "/other"]]]);
  });

  it("drop sends nothing when every File lacks a filesystem path", () => {
    const h = createHarness();
    const evt = makeDragEvent({ files: [{ path: "" }] });
    h.area.listeners.get("drop")(evt);
    assert.deepStrictEqual(h.apiCalls.filter((c) => c[0] === "dropPaths"), []);
  });

  it("drop is inert in mini mode even if the event slips through", () => {
    const h = createHarness({ sendState: { currentState: "idle", miniMode: true, dndEnabled: false } });
    const evt = makeDragEvent({ files: [{ path: "/proj" }] });
    h.area.listeners.get("drop")(evt);
    assert.deepStrictEqual(h.apiCalls.filter((c) => c[0] === "dropPaths"), []);
  });

  it("accepted drop plays the double reaction through the local isReacting gate", () => {
    const h = createHarness();
    h.apiHandlers.dropAccepted();
    assert.deepStrictEqual(
      h.apiCalls.filter((c) => c[0] === "playClickReaction"),
      [["playClickReaction", "flail.svg", 3500]]
    );
    // While reacting, a second accept must not stack another animation.
    h.apiHandlers.dropAccepted();
    assert.strictEqual(h.apiCalls.filter((c) => c[0] === "playClickReaction").length, 1);
  });

  it("accepted drop falls back to the click poke for double-less themes (Calico)", () => {
    const h = createHarness();
    h.apiHandlers.themeConfig({ reactions: {
      clickLeft: { file: "left.svg", duration: 2500 },
      clickRight: { file: "right.svg", duration: 2500 },
      drag: { file: "drag.svg" },
    } });
    h.apiHandlers.dropAccepted();
    const plays = h.apiCalls.filter((c) => c[0] === "playClickReaction");
    assert.strictEqual(plays.length, 1);
    assert.ok(["left.svg", "right.svg"].includes(plays[0][1]), plays[0][1]);
    assert.strictEqual(plays[0][2], 2500);
  });

  it("accepted drop stays silent for drag-only themes (Cloudling) or a busy pet", () => {
    const noReact = createHarness();
    noReact.apiHandlers.themeConfig({ reactions: { drag: { file: "drag.svg" } } });
    noReact.apiHandlers.dropAccepted();
    assert.deepStrictEqual(noReact.apiCalls.filter((c) => c[0] === "playClickReaction"), []);

    const busy = createHarness({ sendState: { currentState: "working", miniMode: false, dndEnabled: false } });
    busy.apiHandlers.dropAccepted();
    assert.deepStrictEqual(busy.apiCalls.filter((c) => c[0] === "playClickReaction"), []);
  });
});

describe("hit-renderer stranded drag release", () => {
  it("releases a stranded drag on the first buttons=0 move (swallowed pointerup)", () => {
    const h = createHarness();
    h.pointerdown({});
    h.pointermove({ clientX: 120, clientY: 120, buttons: 1 });
    assert.deepStrictEqual(
      h.apiCalls.filter((c) => c[0] === "dragLock").map((c) => c[1]),
      [true],
      "a held move must keep the lock",
    );

    // The physical button is up but pointerup was swallowed; the hover move
    // is the only surviving signal that the gesture ended.
    h.pointermove({ clientX: 140, clientY: 140, buttons: 0 });

    assert.deepStrictEqual(
      h.apiCalls.filter((c) => c[0] === "dragLock").map((c) => c[1]),
      [true, false],
      "buttons=0 during a drag must release the lock",
    );
  });

  it("a held-still drag emits no moves and is never cut short by the buttons check", () => {
    const h = createHarness();
    h.pointerdown({});
    // No pointermove at all while the button is held: nothing can look like a
    // release. Only an explicit end signal or a forced release unwinds it.
    assert.deepStrictEqual(
      h.apiCalls.filter((c) => c[0] === "dragLock").map((c) => c[1]),
      [true],
      "a still long press must stay locked",
    );
    h.pointerup({});
    assert.deepStrictEqual(
      h.apiCalls.filter((c) => c[0] === "dragLock").map((c) => c[1]),
      [true, false],
    );
  });

  it("a released lock after a buttons=0 move still reports the drag end once", () => {
    const h = createHarness();
    h.pointerdown({});
    h.pointermove({ clientX: 130, clientY: 130, buttons: 1 });
    h.pointermove({ clientX: 150, clientY: 150, buttons: 0 });

    assert.strictEqual(
      h.apiCalls.filter((c) => c[0] === "dragEnd").length,
      1,
      "a real move followed by a lost pointerup must still close the drag",
    );
    // The later real pointerup must not double-report.
    h.pointerup({ clientX: 150 });
    assert.strictEqual(
      h.apiCalls.filter((c) => c[0] === "dragEnd").length,
      1,
      "drag end must not be reported twice",
    );
  });

  it("drops a phantom drag on force-drag-release and stays idempotent", () => {
    const h = createHarness();
    h.pointerdown({});
    h.apiHandlers.forceDragRelease();

    assert.deepStrictEqual(
      h.apiCalls.filter((c) => c[0] === "dragLock").map((c) => c[1]),
      [true, false],
      "force release should run the normal stop path",
    );
    // A later pointerup must not re-send drag-lock(false): isDragging was
    // already dropped, so the next real gesture starts clean.
    h.pointerup({});
    assert.deepStrictEqual(
      h.apiCalls.filter((c) => c[0] === "dragLock").map((c) => c[1]),
      [true, false],
    );
  });

  it("force-drag-release only releases the matching per-drag ID", () => {
    const h = createHarness();
    h.pointerdown({});
    h.apiHandlers.forceDragRelease(h.lastDragId());

    assert.deepStrictEqual(
      h.apiCalls.filter((c) => c[0] === "dragLock").map((c) => c[1]),
      [true, false],
    );
  });

  it("force-drag-release ignores a stale mismatched drag ID", () => {
    const h = createHarness();
    h.pointerdown({});
    h.apiHandlers.forceDragRelease(h.lastDragId() + 1);

    assert.deepStrictEqual(
      h.apiCalls.filter((c) => c[0] === "dragLock").map((c) => c[1]),
      [true],
    );
  });

  it("force-drag-release without an ID preserves legacy user-invoked recovery", () => {
    const h = createHarness();
    h.pointerdown({});
    h.apiHandlers.forceDragRelease(undefined);

    assert.deepStrictEqual(
      h.apiCalls.filter((c) => c[0] === "dragLock").map((c) => c[1]),
      [true, false],
    );
  });

  for (const { label, downPointerId, latePointerId, ctrlKey } of [
    { label: "plain click", downPointerId: 7, latePointerId: 7, ctrlKey: false },
    { label: "Ctrl+click with a missing late pointer ID", downPointerId: 7, latePointerId: undefined, ctrlKey: true },
    { label: "Ctrl+click with missing pointer IDs", downPointerId: undefined, latePointerId: undefined, ctrlKey: true },
  ]) {
    it(`swallows a forced sub-threshold press's late ${label}, then allows the next real click`, () => {
      const h = createHarness();
      h.pointerdown({ pointerId: downPointerId });
      h.apiHandlers.forceDragRelease(h.lastDragId());
      h.apiCalls.length = 0;

      h.pointerup({ pointerId: latePointerId, ctrlKey });
      assert.deepStrictEqual(h.apiCalls, [], "the late pointerup must not click or open Dashboard");

      h.pointerdown({ pointerId: 99 });
      h.pointerup({ pointerId: 99 });
      assert.strictEqual(h.apiCalls.filter((c) => c[0] === "revealSessionHud").length, 1);
      assert.strictEqual(h.apiCalls.filter((c) => c[0] === "showDashboard").length, 0);
    });
  }

  for (const [interruption, interrupt] of [
    ["force-drag-release", (h) => h.apiHandlers.forceDragRelease(h.lastDragId())],
    ["buttons=0", (h) => h.pointermove({ pointerId: 1, buttons: 0 })],
  ]) {
    it(`swallows cancelled mouse A's late Ctrl+pointerup after touch B finishes first (${interruption})`, () => {
      const h = createHarness();
      h.pointerdown({ pointerId: 1, pointerType: "mouse", isPrimary: true });
      interrupt(h);
      h.pointerdown({ pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 200, clientY: 200 });
      h.pointerup({ pointerId: 2, isPrimary: true, clientX: 200 });
      assert.strictEqual(h.apiCalls.filter((c) => c[0] === "revealSessionHud").length, 1);
      assert.strictEqual(h.apiCalls.filter((c) => c[0] === "showDashboard").length, 0);
      h.fireTimer((t) => t.ms === 400);
      h.apiCalls.length = 0;

      h.pointerup({ pointerId: 1, isPrimary: true, ctrlKey: true });
      assert.deepStrictEqual(h.apiCalls, []);

      h.pointerdown({ pointerId: 1, pointerType: "mouse", isPrimary: true });
      h.pointerup({ pointerId: 1, isPrimary: true });
      assert.strictEqual(h.apiCalls.filter((c) => c[0] === "revealSessionHud").length, 1);
      assert.strictEqual(h.apiCalls.filter((c) => c[0] === "showDashboard").length, 0);
    });
  }

  it("swallows cancelled moved mouse A's late Ctrl+pointerup after force-drag-release and touch B finishes first", () => {
    const h = createHarness();
    h.pointerdown({ pointerId: 1, pointerType: "mouse", isPrimary: true });
    h.pointermove({ pointerId: 1, clientX: 130, clientY: 100, buttons: 1 });
    h.apiHandlers.forceDragRelease(h.lastDragId());
    h.pointerdown({ pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 200, clientY: 200 });
    h.pointerup({ pointerId: 2, isPrimary: true, clientX: 200 });
    assert.strictEqual(h.apiCalls.filter((c) => c[0] === "revealSessionHud").length, 1);
    assert.strictEqual(h.apiCalls.filter((c) => c[0] === "showDashboard").length, 0);
    h.fireTimer((t) => t.ms === 400);
    h.apiCalls.length = 0;

    h.pointerup({ pointerId: 1, isPrimary: true, ctrlKey: true });
    assert.deepStrictEqual(h.apiCalls, []);

    h.pointerdown({ pointerId: 1, pointerType: "mouse", isPrimary: true });
    h.pointerup({ pointerId: 1, isPrimary: true });
    assert.strictEqual(h.apiCalls.filter((c) => c[0] === "revealSessionHud").length, 1);
    assert.strictEqual(h.apiCalls.filter((c) => c[0] === "showDashboard").length, 0);
  });

  it("swallows cancelled moved mouse A's late Ctrl+pointerup after buttons=0 and touch B finishes first", () => {
    const h = createHarness();
    h.pointerdown({ pointerId: 1, pointerType: "mouse", isPrimary: true });
    h.pointermove({ pointerId: 1, clientX: 130, clientY: 100, buttons: 1 });
    h.pointermove({ pointerId: 1, clientX: 130, clientY: 100, buttons: 0 });
    h.pointerdown({ pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 200, clientY: 200 });
    h.pointerup({ pointerId: 2, isPrimary: true, clientX: 200 });
    assert.strictEqual(h.apiCalls.filter((c) => c[0] === "revealSessionHud").length, 1);
    assert.strictEqual(h.apiCalls.filter((c) => c[0] === "showDashboard").length, 0);
    h.fireTimer((t) => t.ms === 400);
    h.apiCalls.length = 0;

    h.pointerup({ pointerId: 1, isPrimary: true, ctrlKey: true });
    assert.deepStrictEqual(h.apiCalls, []);

    h.pointerdown({ pointerId: 1, pointerType: "mouse", isPrimary: true });
    h.pointerup({ pointerId: 1, isPrimary: true });
    assert.strictEqual(h.apiCalls.filter((c) => c[0] === "revealSessionHud").length, 1);
    assert.strictEqual(h.apiCalls.filter((c) => c[0] === "showDashboard").length, 0);
  });

  it("swallows moved mouse A's late Ctrl+pointerup after touch B takes over and finishes first", () => {
    const h = createHarness();
    h.pointerdown({ pointerId: 1, pointerType: "mouse", isPrimary: true });
    h.pointermove({ pointerId: 1, clientX: 130, clientY: 100, buttons: 1 });
    h.pointerdown({ pointerId: 2, pointerType: "touch", isPrimary: true, clientX: 200, clientY: 200 });
    h.pointerup({ pointerId: 2, isPrimary: true, clientX: 200 });
    assert.strictEqual(h.apiCalls.filter((c) => c[0] === "revealSessionHud").length, 1);
    assert.strictEqual(h.apiCalls.filter((c) => c[0] === "showDashboard").length, 0);
    h.fireTimer((t) => t.ms === 400);
    h.apiCalls.length = 0;

    h.pointerup({ pointerId: 1, isPrimary: true, ctrlKey: true });
    assert.deepStrictEqual(h.apiCalls, []);

    h.pointerdown({ pointerId: 1, pointerType: "mouse", isPrimary: true });
    h.pointerup({ pointerId: 1, isPrimary: true });
    assert.strictEqual(h.apiCalls.filter((c) => c[0] === "revealSessionHud").length, 1);
    assert.strictEqual(h.apiCalls.filter((c) => c[0] === "showDashboard").length, 0);
  });

  it("ignores secondary touch pointers without interrupting the primary drag", () => {
    const h = createHarness();
    h.pointerdown({ pointerId: 2, pointerType: "touch", isPrimary: true });
    const dragId = h.lastDragId();
    h.pointermove({ pointerId: 2, clientX: 120, clientY: 100, buttons: 1 });
    h.apiCalls.length = 0;

    for (const ctrlKey of [false, true]) {
      h.pointerdown({ pointerId: 3, pointerType: "touch", isPrimary: false, clientX: 140 });
      h.pointerup({ pointerId: 3, isPrimary: false, ctrlKey, clientX: 140 });
    }

    assert.deepStrictEqual(h.apiCalls, []);

    h.pointerup({ pointerId: 2, isPrimary: true, clientX: 120 });
    assert.deepStrictEqual(h.apiCalls, [
      ["dragLock", false, undefined, dragId, undefined],
      ["dragEnd", true],
      ["endDragReaction"],
    ]);
  });

  it("finishes drag A before press B when force-drag-release(A) is delayed", () => {
    const h = createHarness();
    h.pointerdown({ pointerId: 1 });
    const dragIdA = h.lastDragId();
    h.pointermove({ pointerId: 1, clientX: 130, clientY: 120, buttons: 1 });
    h.apiCalls.length = 0;

    h.pointerdown({ pointerId: 2, clientX: 200, clientY: 200 });

    assert.deepStrictEqual(h.apiCalls, [
      ["dragLock", false, undefined, dragIdA, undefined],
      ["dragEnd", false],
      ["endDragReaction"],
      ["dragLock", true, "mouse", dragIdA + 1],
    ]);

    h.apiHandlers.forceDragRelease(dragIdA);
    h.pointerup({ pointerId: 2, clientX: 200, clientY: 200 });

    assert.deepStrictEqual(
      h.apiCalls.filter((c) => c[0] === "dragLock"),
      [
        ["dragLock", false, undefined, dragIdA, undefined],
        ["dragLock", true, "mouse", dragIdA + 1],
        ["dragLock", false, undefined, dragIdA + 1, undefined],
      ],
    );
    assert.strictEqual(h.apiCalls.filter((c) => c[0] === "revealSessionHud").length, 1);
    assert.strictEqual(h.apiCalls.filter((c) => c[0] === "showDashboard").length, 0);
  });

  it("swallows a late Ctrl+pointerup after buttons=0 precedes delayed force-drag-release", () => {
    const h = createHarness();
    h.pointerdown({ pointerId: 7 });
    h.pointermove({ pointerId: 7, buttons: 0 });
    h.apiHandlers.forceDragRelease(h.lastDragId());
    h.apiCalls.length = 0;

    h.pointerup({ pointerId: 7, ctrlKey: true });
    assert.deepStrictEqual(h.apiCalls, []);

    h.pointerdown({ pointerId: 99 });
    h.pointerup({ pointerId: 99 });
    assert.strictEqual(h.apiCalls.filter((c) => c[0] === "revealSessionHud").length, 1);
    assert.strictEqual(h.apiCalls.filter((c) => c[0] === "showDashboard").length, 0);
  });

  it("ignores stale mouse events while a touch pointer owns the active drag", () => {
    const h = createHarness();
    h.pointerdown({ pointerId: 1, pointerType: "mouse" });
    const dragIdA = h.lastDragId();
    h.apiHandlers.forceDragRelease(dragIdA);
    h.pointerdown({ pointerId: 2, pointerType: "touch", clientX: 200, clientY: 200 });
    h.pointermove({ pointerId: 2, clientX: 220, clientY: 200, buttons: 1 });

    h.pointerup({ pointerId: 1, clientX: 100, ctrlKey: true });
    h.pointermove({ pointerId: 1, clientX: 100, clientY: 100, buttons: 0 });
    h.area.listeners.get("pointercancel")({ pointerId: 1 });
    h.area.listeners.get("lostpointercapture")({ pointerId: 1 });

    assert.deepStrictEqual(
      h.apiCalls.filter((c) => c[0] === "dragLock"),
      [
        ["dragLock", true, "mouse", dragIdA],
        ["dragLock", false, undefined, dragIdA, undefined],
        ["dragLock", true, "touch", dragIdA + 1],
      ],
    );
    assert.strictEqual(h.apiCalls.filter((c) => c[0] === "dragEnd").length, 0);
    assert.strictEqual(h.apiCalls.filter((c) => c[0] === "showDashboard").length, 0);
    assert.strictEqual(h.apiCalls.filter((c) => c[0] === "revealSessionHud").length, 0);

    h.pointerup({ pointerId: 2, clientX: 220 });
    assert.deepStrictEqual(
      h.apiCalls.filter((c) => c[0] === "dragLock").at(-1),
      ["dragLock", false, undefined, dragIdA + 1, undefined],
    );
    assert.deepStrictEqual(h.apiCalls.filter((c) => c[0] === "dragEnd"), [["dragEnd", true]]);
  });

  it("does not start a drag in mini mode, so buttons=0 has nothing to release", () => {
    const h = createHarness({ sendState: { currentState: "idle", miniMode: true, dndEnabled: false } });
    h.pointerdown({});
    h.pointermove({ clientX: 140, clientY: 140, buttons: 0 });
    assert.deepStrictEqual(h.apiCalls.filter((c) => c[0] === "dragLock"), []);
  });
});

describe("hit-renderer context menu during drag (#1260)", () => {
  function contextmenu(h) {
    h.context.document._dispatch("contextmenu", { preventDefault() {} });
  }

  it("ends an active drag through the normal stop path BEFORE showing the menu", () => {
    const h = createHarness();
    h.pointerdown({});
    h.pointermove({ clientX: 120, clientY: 120, buttons: 1 });
    contextmenu(h);

    const names = h.apiCalls.map((c) => c[0]);
    const menuAt = names.indexOf("showContextMenu");
    assert.ok(menuAt >= 0, "the context menu request must still go out");
    assert.ok(
      menuAt > names.lastIndexOf("dragLock") && menuAt > names.lastIndexOf("dragEnd"),
      "release + drag end must precede the menu request",
    );
    assert.deepStrictEqual(
      h.apiCalls.filter((c) => c[0] === "dragLock").map((c) => c[1]),
      [true, false],
    );
    assert.strictEqual(names.filter((n) => n === "dragEnd").length, 1);

    // The menu's modal loop may additionally swallow everything; the gesture
    // state is already clean, so no later stray event may double-report.
    h.pointermove({ clientX: 140, clientY: 140, buttons: 0 });
    h.pointerup({ clientX: 140 });
    assert.deepStrictEqual(
      h.apiCalls.filter((c) => c[0] === "dragLock").map((c) => c[1]),
      [true, false],
      "the strand must not reappear after the menu",
    );
    assert.strictEqual(
      h.apiCalls.filter((c) => c[0] === "dragEnd").length,
      1,
      "drag end must not be reported twice",
    );
  });

  it("releases a held-still grab on right-click without inventing a drag end", () => {
    const h = createHarness();
    h.pointerdown({});
    contextmenu(h);

    assert.deepStrictEqual(
      h.apiCalls.filter((c) => c[0] === "dragLock").map((c) => c[1]),
      [true, false],
    );
    const names = h.apiCalls.map((c) => c[0]);
    assert.ok(!names.includes("dragEnd"), "no movement means no drag end");
    assert.ok(names.includes("showContextMenu"));
  });

  it("plain right-click without a drag shows the menu with no lock traffic", () => {
    const h = createHarness();
    contextmenu(h);
    assert.deepStrictEqual(h.apiCalls, [["showContextMenu"]]);
  });

  it("macOS Ctrl+click that interrupted a drag still resets the click accumulator", () => {
    // The press starts a drag and the system right-click gesture ends it, so
    // the swallowed release never reaches the pointerup Ctrl-click branch.
    const h = createHarness({ isMac: true });
    h.pointerup({});
    h.pointerdown({ ctrlKey: true });
    contextmenu(h);
    h.pointerup({ ctrlKey: true });
    h.pointerup({});
    h.fireTimer((t) => t.ms === 400);
    assert.ok(!h.apiCalls.some(([name]) => name === "playClickReaction"),
      "the plain clicks around the Ctrl+click must not pair up into a double click");
  });
});

// With gravity on, an intentional release throws the pet with the drag speed,
// so only the pointerup may mark the drag end intentional.
describe("hit-renderer drag end: intentional release vs interruption", () => {
  const dragEnds = (h) => h.apiCalls.filter((c) => c[0] === "dragEnd").map((c) => c[1]);
  function movedDrag() {
    const h = createHarness();
    h.pointerdown({});
    h.pointermove({ clientX: 160, clientY: 120, buttons: 1 });
    return h;
  }

  it("a pointerup marks the drag end intentional", () => {
    const h = movedDrag();
    h.pointerup({ clientX: 160 });
    assert.deepStrictEqual(dragEnds(h), [true]);
  });

  const interruptions = {
    "the context menu": (h) => h.context.document._dispatch("contextmenu", { preventDefault() {} }),
    "a window blur": (h) => h.windowListeners.get("blur")({ type: "blur" }),
    "lost pointer capture": (h) => h.area.listeners.get("lostpointercapture")({}),
    "a pointer cancel": (h) => h.area.listeners.get("pointercancel")({}),
    "a move with no button (swallowed pointerup)": (h) => h.pointermove({ clientX: 170, clientY: 120, buttons: 0 }),
    "a force-drag-release from main": (h) => h.apiHandlers.forceDragRelease(),
  };
  for (const [name, interrupt] of Object.entries(interruptions)) {
    it(`${name} ends the drag unmarked, and a later pointerup does not mark it`, () => {
      const h = movedDrag();
      interrupt(h);
      h.pointerup({ clientX: 170 });
      assert.deepStrictEqual(dragEnds(h), [false]);
    });
  }
});
