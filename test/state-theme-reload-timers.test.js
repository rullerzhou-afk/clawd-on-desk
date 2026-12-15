// test/state-theme-reload-timers.test.js — a theme reload must cancel only the
// timers tied to the old theme's artwork, never the session tracking that has
// to keep running across theme switches.
const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const themeLoader = require("../src/theme-loader");
const { createTranslator } = require("../src/i18n");

themeLoader.init(path.join(__dirname, "..", "src"));
const defaultTheme = themeLoader.loadTheme("clawd");

function makeCtx(overrides = {}) {
  const ctx = {
    lang: "en",
    theme: defaultTheme,
    doNotDisturb: false,
    miniTransitioning: false,
    miniMode: false,
    mouseOverPet: false,
    idlePaused: false,
    forceEyeResend: false,
    eyePauseUntil: 0,
    mouseStillSince: Date.now(),
    miniSleepPeeked: false,
    playSound: () => {},
    sendToRenderer: () => {},
    syncHitWin: () => {},
    sendToHitWin: () => {},
    miniPeekIn: () => {},
    miniPeekOut: () => {},
    buildContextMenu: () => {},
    buildTrayMenu: () => {},
    pendingPermissions: [],
    resolvePermissionEntry: () => {},
    dismissPermissionsForDnd: () => {},
    focusTerminalWindow: () => {},
    focusHostPlatform: "darwin",
    processKill: () => { const e = new Error("ESRCH"); e.code = "ESRCH"; throw e; },
    getCursorScreenPoint: () => ({ x: 100, y: 100 }),
    ...overrides,
  };
  ctx.t = createTranslator(() => ctx.lang);
  return ctx;
}

function makePidKill(alivePids) {
  return (pid) => {
    if (alivePids.has(pid)) return true;
    const e = new Error("ESRCH"); e.code = "ESRCH"; throw e;
  };
}

describe("theme reload cancels only visual timers", () => {
  let api;
  let ctx;
  let savedKimiMax;
  let savedDebounce;

  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
    savedKimiMax = process.env.CLAWD_KIMI_PERMISSION_MAX_MS;
    savedDebounce = process.env.CLAWD_COMPLETION_DEBOUNCE_MS;
  });

  afterEach(() => {
    if (api) api.cleanup();
    api = null;
    mock.timers.reset();
    if (savedKimiMax === undefined) delete process.env.CLAWD_KIMI_PERMISSION_MAX_MS;
    else process.env.CLAWD_KIMI_PERMISSION_MAX_MS = savedKimiMax;
    if (savedDebounce === undefined) delete process.env.CLAWD_COMPLETION_DEBOUNCE_MS;
    else process.env.CLAWD_COMPLETION_DEBOUNCE_MS = savedDebounce;
  });

  function create(overrides) {
    ctx = makeCtx(overrides);
    api = require("../src/state")(ctx);
  }

  it("keeps the stale-session sweep running after the visual timers are cancelled", () => {
    const alive = new Set([7001, 7002]);
    create({ processKill: makePidKill(alive) });
    api.updateSession("s1", "working", "PreToolUse", {
      agentId: "claude-code", agentPid: 7001, sourcePid: 7001, cwd: "/tmp",
    });
    api.updateSession("s2", "working", "PreToolUse", {
      agentId: "claude-code", agentPid: 7002, sourcePid: 7002, cwd: "/tmp",
    });
    assert.strictEqual(api.sessions.size, 2);

    api.startStaleCleanup();
    mock.timers.tick(4000);
    api.cancelThemeVisualTimers();
    alive.delete(7001);

    mock.timers.tick(5999);
    assert.ok(api.sessions.has("s1"), "the first session survives until the sweep interval");
    mock.timers.tick(1);
    assert.ok(!api.sessions.has("s1"), "the sweep still deletes an exited agent after the reload");

    alive.delete(7002);
    mock.timers.tick(9999);
    assert.ok(api.sessions.has("s2"), "the second session survives until the next sweep interval");
    mock.timers.tick(1);
    assert.ok(!api.sessions.has("s2"), "the sweep keeps running on its original cadence");
  });

  it("keeps the startup-recovery five-minute cap on its original deadline", () => {
    create();
    api.startStartupRecovery();
    assert.strictEqual(api.getStartupRecoveryActive(), true);

    mock.timers.tick(1000);
    api.cancelThemeVisualTimers();

    mock.timers.tick(298999);
    assert.strictEqual(api.getStartupRecoveryActive(), true, "still recovering one tick before the cap");
    mock.timers.tick(1);
    assert.strictEqual(api.getStartupRecoveryActive(), false, "the 300s cap still ends recovery");
  });

  it("keeps a Kimi permission hold until its original deadline", () => {
    process.env.CLAWD_KIMI_PERMISSION_MAX_MS = "5000";
    create();

    api.updateSession("kimi-a", "notification", "PermissionRequest", { agentId: "kimi-cli" });
    assert.strictEqual(api.resolveDisplayState(), "notification");

    mock.timers.tick(1000);
    api.cancelThemeVisualTimers();

    mock.timers.tick(3999);
    assert.strictEqual(api.resolveDisplayState(), "notification", "hold survives until its deadline");
    mock.timers.tick(1);
    assert.strictEqual(api.resolveDisplayState(), "idle", "hold releases on the original deadline");
  });

  it("keeps a Codex compaction hold until its original deadline", () => {
    create({ processKill: () => true });

    api.updateSession("owner", "sweeping", "PreCompact", {
      agentId: "codex", agentPid: 42, sourcePid: 42, cwd: "/tmp",
    });
    assert.strictEqual(api.hasCodexCompactionHold("owner"), true);

    mock.timers.tick(1000);
    api.cancelThemeVisualTimers();

    mock.timers.tick(599999 - 1000);
    assert.strictEqual(api.hasCodexCompactionHold("owner"), true, "hold survives until its cap");
    mock.timers.tick(1);
    assert.strictEqual(api.hasCodexCompactionHold("owner"), false, "hold releases at the original cap");
  });

  it("keeps completion debounce scheduling on its original deadline", () => {
    process.env.CLAWD_COMPLETION_DEBOUNCE_MS = "1000";
    const sounds = [];
    create({ playSound: (name) => sounds.push(name) });

    api.updateSession("s1", "attention", "Stop", { agentId: "claude-code" });
    assert.strictEqual(api.sessions.get("s1").state, "working", "held during the quiet window");

    mock.timers.tick(400);
    api.cancelThemeVisualTimers();

    mock.timers.tick(599);
    assert.strictEqual(api.sessions.get("s1").state, "working", "debounce has not fired yet");
    mock.timers.tick(1);
    assert.strictEqual(api.sessions.get("s1").state, "idle", "completion settles on the original deadline");
    assert.strictEqual(sounds.filter((name) => name === "complete").length, 1);

    mock.timers.tick(5000);
    assert.strictEqual(sounds.filter((name) => name === "complete").length, 1, "completion settles only once");
  });

  it("releases a Kimi hold when its session is evicted by the session cap", () => {
    process.env.CLAWD_KIMI_PERMISSION_MAX_MS = "0";
    process.env.CLAWD_COMPLETION_DEBOUNCE_MS = "0";
    const sounds = [];
    const cleared = [];
    create({
      playSound: (name) => sounds.push(name),
      clearKimiNotifyBubbles: (id) => cleared.push(id),
    });

    api.updateSession("kimi-a", "thinking", "UserPromptSubmit", {
      agentId: "kimi-cli", cwd: "/tmp",
    });
    api.updateSession("kimi-a", "notification", "PermissionRequest", {
      agentId: "kimi-cli", cwd: "/tmp",
    });
    assert.strictEqual(api.resolveDisplayState(), "notification");

    for (let i = 0; i < 20; i++) {
      mock.timers.tick(1);
      api.updateSession(`s${i}`, "working", "PreToolUse", {
        agentId: "claude-code", cwd: "/tmp",
      });
    }

    assert.ok(!api.sessions.has("kimi-a"), "capacity evicts the oldest Kimi session");
    assert.ok(cleared.includes("kimi-a"), "its Kimi notify bubble is cleared with the session");
    assert.notStrictEqual(api.resolveDisplayState(), "notification", "its hold must not pin the display");

    // Flush the queued notification visual and then its auto return in two
    // steps: each new timer only runs on the next tick.
    mock.timers.tick(1000);
    mock.timers.tick(6000);
    sounds.length = 0;
    api.updateSession("s19", "attention", "Stop", { agentId: "claude-code", cwd: "/tmp" });
    mock.timers.tick(1000);
    assert.ok(sounds.includes("complete"), "another session's completion still celebrates");
  });

  it("cancels the eye resend scheduled by the previous theme's artwork", () => {
    create();
    api.applyState("idle");
    assert.strictEqual(ctx.forceEyeResend, false);

    mock.timers.tick(100);
    api.cancelThemeVisualTimers();
    mock.timers.tick(300);

    assert.strictEqual(ctx.forceEyeResend, false, "the old eye resend must not fire after the reload");
  });

  it("cancels the wake poll before it samples the cursor", () => {
    let cursorCalls = 0;
    create({
      getCursorScreenPoint: () => {
        cursorCalls += 1;
        return { x: 100, y: 100 };
      },
    });

    api.applyState("dozing");
    api.cancelThemeVisualTimers();
    mock.timers.tick(2000);

    assert.strictEqual(cursorCalls, 0, "the next theme re-arms the poll through applyState");
  });

  it("drops a queued visual", () => {
    create();

    api.setState("working");
    api.setState("thinking");
    assert.strictEqual(api.getCurrentState(), "working", "thinking is queued behind the min-display hold");

    api.cancelThemeVisualTimers();
    mock.timers.tick(2000);
    assert.strictEqual(api.getCurrentState(), "working", "the queued visual must not apply after the reload");
  });

  it("cancels an armed auto-return callback", () => {
    create();

    api.setState("attention");
    assert.strictEqual(api.getCurrentState(), "attention");
    api.cancelThemeVisualTimers();

    mock.timers.tick(4000);
    assert.strictEqual(api.getCurrentState(), "attention", "the old callback must be cancelled, not just forgotten");

    // A stale handle would block this reschedule even though the old callback
    // is already dead; a cleared handle lets the same state arm a fresh timer.
    api.setState("attention");
    mock.timers.tick(4000);
    assert.strictEqual(api.getCurrentState(), "idle", "the re-armed auto return still fires");
  });

  it("does not let a stale pending state block a later same-state restart", () => {
    const changes = [];
    create({
      sendToRenderer: (channel, ...args) => {
        if (channel === "state-change") changes.push(args);
      },
    });

    api.setState("working");
    api.setState("attention");
    assert.strictEqual(api.getCurrentState(), "working", "attention is queued behind the min-display hold");

    api.cancelThemeVisualTimers();
    changes.length = 0;

    // restartAnimation is only swallowed when a queued higher-priority state
    // still exists; a cleared pendingState must not keep blocking it.
    api.setState("working", undefined, { restartAnimation: true });

    assert.ok(
      changes.some(([state, , options]) => state === "working" && options && options.restartAnimation === true),
      "the restart is applied instead of being rejected by a stale pending state"
    );
  });
});
