"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  createWinDragWatchdog,
  SM_SWAPBUTTON,
  VK_LBUTTON,
  VK_RBUTTON,
} = require("../src/win-drag-watchdog");

function createHarness(opts = {}) {
  const { reads = [true], swapped = 0 } = opts;
  const pointerType = "pointerType" in opts ? opts.pointerType : "mouse";
  let time = 0;
  const released = [];
  const keyReads = [];
  let readIndex = 0;
  const watchdog = createWinDragWatchdog({
    isWin: true,
    now: () => time,
    graceMs: opts.graceMs,
    recentMoveMs: opts.recentMoveMs,
    bindings: {
      getSystemMetrics: (index) => {
        assert.equal(index, SM_SWAPBUTTON);
        return swapped;
      },
      getAsyncKeyState: (vk) => {
        keyReads.push(vk);
        return reads[Math.min(readIndex++, reads.length - 1)];
      },
    },
    onStrandedRelease: opts.onStrandedRelease || ((dragId) => released.push(dragId)),
    logError: opts.logError,
  });
  return {
    watchdog,
    released,
    keyReads,
    start: (dragId = 7) => watchdog.onDragStart({ dragId, pointerType }),
    advance: (ms) => { time += ms; return watchdog.tick(); },
  };
}

describe("Windows stranded drag watchdog", () => {
  it("a normal drag end disarms before the grace window", () => {
    const h = createHarness({ reads: [-32768, 0] });
    h.start();
    assert.equal(h.watchdog.isArmed(), true);
    h.watchdog.onDragEnd();
    assert.equal(h.advance(500), false);
    assert.deepEqual(h.released, []);
    assert.equal(h.watchdog.isArmed(), false);
  });

  it("uses the monotonic performance clock by default without options.now", () => {
    const performanceDescriptor = Object.getOwnPropertyDescriptor(globalThis, "performance");
    let time = 0;
    let readIndex = 0;
    const reads = [true, false, false, false];
    const released = [];
    Object.defineProperty(globalThis, "performance", {
      configurable: true,
      writable: true,
      value: { now: () => time },
    });

    try {
      const watchdog = createWinDragWatchdog({
        isWin: true,
        readPrimaryButtonDown: () => reads[Math.min(readIndex++, reads.length - 1)],
        onStrandedRelease: (dragId) => released.push(dragId),
      });
      watchdog.onDragStart({ dragId: 7, pointerType: "mouse" });
      assert.equal(watchdog.tick(), false);
      time = 149;
      assert.equal(watchdog.tick(), false);
      assert.deepEqual(released, []);
      time = 150;
      assert.equal(watchdog.tick(), true);
      assert.deepEqual(released, [7]);
    } finally {
      Object.defineProperty(globalThis, "performance", performanceDescriptor);
    }
  });

  it("releases only after 150ms elapsed across fast ticks", () => {
    const h = createHarness({ reads: [-32768, 0] });
    h.start();
    assert.equal(h.advance(0), false);
    for (const elapsed of [50, 100, 149]) {
      assert.equal(h.advance(elapsed === 50 ? 50 : elapsed === 100 ? 50 : 49), false);
    }
    assert.deepEqual(h.released, []);
    assert.equal(h.advance(1), true);
    assert.deepEqual(h.released, [7]);
    assert.equal(h.watchdog.isArmed(), false);
    assert.equal(h.watchdog.tick(), false);
  });

  it("uses elapsed time rather than tick count with slow 200ms ticks", () => {
    const h = createHarness({ reads: [-32768, 0] });
    h.start();
    assert.equal(h.advance(0), false, "first UP sample starts the grace window");
    assert.equal(h.advance(200), true, "one later busy tick may complete the grace window");
    assert.deepEqual(h.released, [7]);
  });

  it("aborts release when the final re-read finds the button down", () => {
    const h = createHarness({ reads: [-32768, 0, 0, -32768, 0] });
    h.start();
    h.advance(0);
    assert.equal(h.advance(200), false);
    assert.deepEqual(h.released, []);
    assert.equal(h.watchdog.isArmed(), true);
    assert.equal(h.advance(200), false, "the aborted attempt starts a fresh grace window");
    assert.equal(h.advance(150), true);
    assert.deepEqual(h.released, [7]);
  });

  for (const pointerType of ["touch", "pen", undefined, null, "trackpad"]) {
    it(`does not arm for pointerType=${String(pointerType)}`, () => {
      const h = createHarness({ pointerType, reads: [-32768] });
      h.start();
      assert.equal(h.watchdog.isArmed(), false);
      assert.deepEqual(h.keyReads, []);
      assert.equal(h.advance(500), false);
      assert.deepEqual(h.released, []);
    });
  }

  it("does not arm when the initial button read is UP or unreadable", () => {
    const h = createHarness({ reads: [0] });
    h.start();
    assert.equal(h.watchdog.isArmed(), false);
    assert.equal(h.advance(500), false);
    assert.deepEqual(h.released, []);
  });

  it("selects the swapped primary button for each drag", () => {
    const h = createHarness({ reads: [-32768], swapped: 1 });
    h.start();
    assert.deepEqual(h.keyReads, [VK_RBUTTON]);

    const normal = createHarness({ reads: [-32768], swapped: 0 });
    normal.start();
    assert.deepEqual(normal.keyReads, [VK_LBUTTON]);
  });

  it("checks only the signed 16-bit return's 0x8000 bit", () => {
    const lsbOnly = createHarness({ reads: [0x0001] });
    lsbOnly.start();
    assert.equal(lsbOnly.watchdog.isArmed(), false);

    for (const state of [-32768, 0x8000]) {
      const down = createHarness({ reads: [state] });
      down.start();
      assert.equal(down.watchdog.isArmed(), true);
    }
  });

  it("degrades to not armed when native bindings are unavailable", () => {
    const watchdog = createWinDragWatchdog({ isWin: true, bindings: {} });
    assert.doesNotThrow(() => watchdog.onDragStart({ dragId: 1, pointerType: "mouse" }));
    assert.equal(watchdog.isArmed(), false);
    assert.equal(watchdog.tick(), false);
  });

  it("does not arm off Windows", () => {
    const watchdog = createWinDragWatchdog({
      isWin: false,
      readPrimaryButtonDown: () => true,
    });
    watchdog.onDragStart({ pointerType: "mouse" });
    assert.equal(watchdog.isArmed(), false);
  });

  it("recent drag moves suppress release and reset the UP grace window", () => {
    const h = createHarness({ reads: [-32768, 0] });
    h.start();
    h.advance(0);
    h.advance(100);
    h.watchdog.onDragMove();
    assert.equal(h.advance(100), false, "a move 100ms ago suppresses the read");
    assert.equal(h.advance(50), false, "a fresh UP sample is required after the move");
    assert.deepEqual(h.released, []);
    assert.equal(h.advance(150), true);
    assert.deepEqual(h.released, [7]);
  });

  it("a new drag after release starts with clean state", () => {
    const h = createHarness({ reads: [-32768, 0, 0, 0, -32768, 0] });
    h.start(1);
    h.advance(0);
    assert.equal(h.advance(150), true);
    assert.deepEqual(h.released, [1]);

    h.watchdog.onDragStart({ dragId: 2, pointerType: "mouse" });
    assert.equal(h.watchdog.isArmed(), true);
    assert.equal(h.advance(500), false, "the new drag's fresh UP sample cannot inherit old grace time");
    assert.deepEqual(h.released, [1]);
    h.watchdog.onDragEnd();
  });

  it("a throwing release callback is logged and leaves the watchdog disarmed", (t) => {
    // The main tick calls tick(); a throw here would stop it for good.
    const logged = t.mock.method(console, "error", () => {});
    const h = createHarness({
      reads: [-32768, 0],
      onStrandedRelease: () => { throw new Error("release failed"); },
    });
    h.start();
    assert.doesNotThrow(() => {
      h.advance(0);
      h.advance(150);
    });
    assert.equal(h.watchdog.isArmed(), false);
    assert.match(logged.mock.calls.map((c) => c.arguments.join(" ")).join("\n"), /release failed/);
  });

  it("a release failure is reported through the injected error logger", (t) => {
    const consoleError = t.mock.method(console, "error", () => {});
    const logged = [];
    const h = createHarness({
      reads: [-32768, 0],
      onStrandedRelease: () => { throw new Error("release failed"); },
      logError: (...args) => logged.push(args.join(" ")),
    });
    h.start();
    h.advance(0);
    h.advance(150);
    assert.match(logged.join("\n"), /release failed/);
    assert.equal(consoleError.mock.callCount(), 0, "the injected logger replaces console.error");
  });

  it("the default error logger does not throw when console.error is broken", (t) => {
    // The main tick calls tick(); a throw here would stop it for good.
    t.mock.method(console, "error", () => { throw new Error("console is gone"); });
    const h = createHarness({
      reads: [-32768, 0],
      onStrandedRelease: () => { throw new Error("release failed"); },
    });
    h.start();
    assert.doesNotThrow(() => {
      h.advance(0);
      h.advance(150);
    });
    assert.equal(h.watchdog.isArmed(), false);
  });

  it("holds the release while moves keep arriving, even past the UP grace window", () => {
    // A grace shorter than the move window tells the two guards apart: without
    // the recent-move check the UP samples below would complete the grace.
    const h = createHarness({ reads: [-32768, 0], graceMs: 50, recentMoveMs: 150 });
    h.start();
    h.advance(100);
    h.watchdog.onDragMove();
    assert.equal(h.advance(100), false, "100ms after the move is still inside the 150ms move window");
    assert.deepEqual(h.released, []);
    assert.equal(h.advance(50), false, "the first UP sample after the window starts a fresh grace");
    assert.equal(h.advance(50), true);
    assert.deepEqual(h.released, [7]);
  });
});
