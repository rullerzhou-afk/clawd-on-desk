// Wire-level tests for the "Go to Terminal" (deny-and-focus) action on
// regular permission cards (issue #689). The renderer DOM half of the chain
// is covered by bubble-go-to-terminal.test.js; these tests pin the backend
// half: handleDecide → per-protocol wire outcome. They guard the two P0s
// found in the first cut of the fix:
//   1. CC/CodeBuddy block on the PermissionRequest HTTP hook (600s) and show
//      nothing in the terminal while it is pending. The socket must be
//      DESTROYED (dropped connection = non-blocking hook error → native
//      prompt takes over immediately), never parked until the hook timeout,
//      and never answered with a deny on the user's behalf.
//   2. Hermes has no native approval prompt for opt-in permission tools, so
//      the payload must forward isHermes for the renderer to suppress the
//      misleading action. Its defensive backend branch must never fabricate
//      a deny; the plugin converts no-decision into a retryable block.

"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createSessionFocusRuntime } = require("../src/session-focus-runtime");
const { inspectTerminalFocusAvailability } = require("../src/terminal-focus-availability");
const { getSessionFocusCandidate, getSessionFocusWtHwnd, mergeSessionFocusEntry } = require("../src/session-focus");

// ── Mock electron before requiring permission.js (same seam as
// permission-plan-feedback.test.js) ──
const __electronMock = {
  BrowserWindow: { fromWebContents: (sender) => (sender && sender.__win) || null },
  globalShortcut: {
    register: () => {}, unregister: () => {}, unregisterAll: () => {}, isRegistered: () => false,
  },
};
const __origModuleLoad = Module._load;
Module._load = function (request) {
  if (request === "electron") return __electronMock;
  return __origModuleLoad.apply(this, arguments);
};
const initPermission = require("../src/permission");
Module._load = __origModuleLoad;

function createMockResponse() {
  const captured = {
    statusCode: null,
    headers: {},
    body: null,
    ended: false,
    listeners: {},
  };
  return {
    captured,
    writableEnded: false,
    destroyed: false,
    headersSent: false,
    setHeader(key, value) { captured.headers[key] = value; },
    writeHead(status, headers) {
      captured.statusCode = status;
      this.headersSent = true;
      if (headers) Object.assign(captured.headers, headers);
    },
    write(chunk) { captured.body = (captured.body || "") + String(chunk); },
    end(chunk) {
      if (chunk !== undefined) captured.body = (captured.body || "") + String(chunk);
      captured.ended = true;
      this.writableEnded = true;
    },
    on(evt, fn) {
      (captured.listeners[evt] = captured.listeners[evt] || []).push(fn);
    },
    removeListener(evt, fn) {
      const arr = captured.listeners[evt] || [];
      const idx = arr.indexOf(fn);
      if (idx !== -1) arr.splice(idx, 1);
    },
    destroy() { this.destroyed = true; },
  };
}

function makeCtx(overrides = {}) {
  return {
    focusTerminalCalls: [],
    focusTerminalForSession(sessionId, opts) {
      this.focusTerminalCalls.push({ sessionId, opts });
    },
    getSettingsSnapshot: () => ({}),
    isAgentPermissionsEnabled: () => true,
    getBubblePolicy: () => ({ enabled: true, autoCloseMs: null }),
    getPetWindowBounds: () => ({ x: 0, y: 0, width: 100, height: 100 }),
    getNearestWorkArea: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
    getHitRectScreen: () => null,
    getHudReservedOffset: () => 0,
    guardAlwaysOnTop: () => {},
    reapplyMacVisibility: () => {},
    permDebugLog: null,
    updateDebugLog: null,
    sessionDebugLog: null,
    repositionUpdateBubble: () => {},
    win: null,
    bubbleFollowPet: false,
    petHidden: false,
    doNotDisturb: false,
    hideBubbles: false,
    sessions: new Map(),
    pendingPermissions: [],
    subscribeShortcuts: () => () => {},
    reportShortcutFailure: () => {},
    clearShortcutFailure: () => {},
    onPermissionsChanged: () => {},
    onPermissionResolved: () => {},
    STATE_SVGS: {},
    setState: () => {},
    updateSession: () => {},
    ...overrides,
  };
}

function makeFakeBubble() {
  return { isDestroyed: () => false, webContents: { send: () => {} }, destroy: () => {} };
}
function makeEventFor(bubble) {
  return { sender: { __win: bubble } };
}

function makePermEntry(res, overrides = {}) {
  const entry = {
    res,
    abortHandler: () => {},
    suggestions: [],
    sessionId: "wire-session-1",
    bubble: null,
    hideTimer: null,
    toolName: "Bash",
    toolInput: { command: "rm -rf build" },
    resolvedSuggestion: null,
    createdAt: Date.now() - 5000,
    ...overrides,
  };
  // Mirror the server route: the abort handler is registered on the socket.
  res.on("close", entry.abortHandler);
  return entry;
}

function mainPermissionFocusBridge(runtime, sessions, pendingPermissions, effects) {
  const source = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
  const begin = source.indexOf("  capturePermissionFocus:");
  const end = source.indexOf("  getSettingsSnapshot:", begin);
  const focusBegin = source.indexOf("function focusTerminalSession(");
  const focusEnd = source.indexOf("function hideDashboardSession(", focusBegin);
  assert.ok(begin >= 0 && end > begin && focusBegin >= 0 && focusEnd > focusBegin);
  const context = vm.createContext({ _sessionFocusRuntime: runtime, sessions, pendingPermissions,
    process: { platform: "darwin" }, getSessionFocusCandidate, getSessionFocusWtHwnd, mergeSessionFocusEntry,
    getPendingPermissionFocusEntry: () => null, focusLog: () => {},
    focusTerminalWindow: request => { effects.push(request); return true; } });
  vm.runInContext("this.permissionFocus = {" + source.slice(begin, end) + "};\n"
    + source.slice(focusBegin, focusEnd), context);
  return context.permissionFocus;
}

describe("go-to-terminal wire semantics (issue #689)", () => {
  for (const [agentId, flags] of [["claude-code", {}], ["codebuddy", {}],
    ["qwen-code", { isQwenCode: true }], ["codex", { isCodex: true }]]) {
    it(agentId + ": preserves permission-only navigation through actual disposal and main focus", async t => {
      const sessions = new Map(), effects = [], requests = [];
      let queries = 0, capturedOptions, pendingPermissions, bridge;
      const runtime = createSessionFocusRuntime({ getSessions: () => sessions, osPlatform: "darwin",
        inspectTerminals: entries => inspectTerminalFocusAvailability(entries, { platform: "darwin",
          execFile(_command, _args, _options, callback) {
            queries++; callback(null, "101 100 node\n100 901 zsh\n901 1 /System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal");
          }, resolveTmuxBin: () => "", buildTmuxSocketArgs: () => [],
        }), findRunningCodeBuddyApp: async () => null });
      const res = createMockResponse(), bubble = makeFakeBubble();
      const entry = makePermEntry(res, { ...flags, agentId, bubble,
        sourcePid: 901, agentPid: 101, cwd: "/tmp/project", pidChain: [101, 100, 901] });
      const ctx = makeCtx({ sessions,
        capturePermissionFocus(perm, focusEntry) {
          assert.equal(pendingPermissions.includes(perm), true, "capture must precede pending removal");
          return bridge.capturePermissionFocus(perm, focusEntry);
        },
        focusTerminalForSession(sessionId, options) {
          assert.equal(pendingPermissions.includes(entry), false, "focus must follow pending removal");
          assert.ok(res.destroyed || res.writableEnded, "native hook must already be unblocked");
          capturedOptions = options;
          const request = bridge.focusTerminalForSession(sessionId, options);
          requests.push(request);
          return request;
        } });
      const permission = initPermission(ctx);
      pendingPermissions = permission.pendingPermissions;
      bridge = mainPermissionFocusBridge(runtime, sessions, pendingPermissions, effects);
      t.after(() => { runtime.dispose(); permission.cleanup(); });
      pendingPermissions.push(entry);
      assert.equal(bridge.capturePermissionFocus({ ...entry }, {
        id: entry.sessionId, agentId, sourcePid: 901, agentPid: 101,
      }), null, "an unowned copy of a pending entry cannot issue a focus handoff");
      permission.handleDecide(makeEventFor(bubble), "deny-and-focus");
      assert.equal(requests.length, 1);
      assert.ok(capturedOptions.focusHandoff, "the pending owner passed an opaque single-use handoff");
      assert.equal(await requests[0], true);
      assert.equal(effects.length, 1);
      assert.equal(effects[0].sourcePid, 901);
      assert.equal(queries, 1, "the handoff still verifies the live terminal");
      assert.equal(sessions.size, 0, "an approval must not manufacture a session row");
      if (res.captured.body) {
        const body = JSON.parse(res.captured.body);
        assert.equal(body.hookSpecificOutput?.decision?.behavior, undefined, "Go to Terminal supplies no permission decision");
      }
      permission.handleDecide(makeEventFor(bubble), "deny-and-focus");
      assert.equal(requests.length, 1, "a stale bubble cannot issue another navigation request");
      assert.equal(await bridge.focusTerminalForSession(entry.sessionId, capturedOptions), false);
      assert.equal(effects.length, 1, "the original handoff cannot be replayed");
    });
  }

  it("destroys the CC hook socket without a decision and focuses the terminal", () => {
    const ctx = makeCtx();
    const perm = initPermission(ctx);
    const { pendingPermissions, handleDecide } = perm;

    const res = createMockResponse();
    const bubble = makeFakeBubble();
    const permEntry = makePermEntry(res, { bubble });
    pendingPermissions.push(permEntry);

    handleDecide(makeEventFor(bubble), "deny-and-focus");

    // Dropped, not parked; empty, not denied.
    assert.strictEqual(res.destroyed, true, "hook socket must be destroyed immediately");
    assert.strictEqual(res.captured.ended, false, "no response may be written");
    assert.strictEqual(res.captured.body, null, "no decision body may be written");
    // Abort handler detached before destroy — the close event can't
    // double-resolve the removed entry.
    assert.deepStrictEqual(res.captured.listeners.close, [], "close listener must be detached");
    assert.strictEqual(pendingPermissions.indexOf(permEntry), -1, "entry must be removed");
    assert.strictEqual(ctx.focusTerminalCalls.length, 1);
    assert.strictEqual(ctx.focusTerminalCalls[0].sessionId, "wire-session-1");
  });

  it("treats a repeated deny-and-focus for the same bubble as a no-op", () => {
    const ctx = makeCtx();
    const perm = initPermission(ctx);
    const { pendingPermissions, handleDecide } = perm;

    const res = createMockResponse();
    const bubble = makeFakeBubble();
    const permEntry = makePermEntry(res, { bubble });
    pendingPermissions.push(permEntry);

    handleDecide(makeEventFor(bubble), "deny-and-focus");
    handleDecide(makeEventFor(bubble), "deny-and-focus");

    assert.strictEqual(ctx.focusTerminalCalls.length, 1, "second IPC must not focus again");
    assert.strictEqual(pendingPermissions.length, 0);
  });

  for (const agentId of ["opencode", "mimocode"]) {
    it(`${agentId}: deny-and-focus leaves the family bridge unanswered`, () => {
      const ctx = makeCtx();
      const perm = initPermission(ctx);
      const { pendingPermissions, handleDecide } = perm;
      const bubble = makeFakeBubble();
      const permEntry = makePermEntry(createMockResponse(), {
        bubble,
        agentId,
        familyRequestId: `per_${agentId}`,
        familyBridgeUrl: "http://127.0.0.1:1/reply",
        familyBridgeToken: "token",
        toolName: "bash",
      });
      permEntry.res = null;
      pendingPermissions.push(permEntry);

      handleDecide(makeEventFor(bubble), "deny-and-focus");

      assert.strictEqual(pendingPermissions.indexOf(permEntry), -1, "entry must be removed");
      assert.strictEqual(ctx.focusTerminalCalls.length, 1);
    });
  }

  it("forwards isHermes in the bubble payload so the renderer suppresses the action", () => {
    const ctx = makeCtx();
    const perm = initPermission(ctx);

    const hermesPayload = perm.buildPermissionBubblePayload(
      makePermEntry(createMockResponse(), { isHermes: true })
    );
    assert.strictEqual(hermesPayload.isHermes, true);

    const defaultPayload = perm.buildPermissionBubblePayload(
      makePermEntry(createMockResponse())
    );
    assert.strictEqual(defaultPayload.isHermes, false);
  });

  it("Hermes defensive branch: deny-and-focus still answers no-decision, never deny", () => {
    const ctx = makeCtx();
    const perm = initPermission(ctx);
    const { pendingPermissions, handleDecide } = perm;

    const res = createMockResponse();
    const bubble = makeFakeBubble();
    const permEntry = makePermEntry(res, { bubble, isHermes: true });
    pendingPermissions.push(permEntry);

    // No UI offers this on Hermes cards anymore; if it ever arrives anyway
    // (legacy renderer, future regression), the answer must stay a bodyless
    // no-decision — a deny here would decide on the user's behalf.
    handleDecide(makeEventFor(bubble), "deny-and-focus");

    assert.strictEqual(res.captured.statusCode, 204, "must answer 204 no-decision");
    const body = res.captured.body || "";
    assert.ok(!body.includes("deny"), "must not carry a deny decision");
    assert.strictEqual(pendingPermissions.indexOf(permEntry), -1, "entry must be removed");
    assert.strictEqual(ctx.focusTerminalCalls.length, 1, "terminal still gets focus");
  });
});
