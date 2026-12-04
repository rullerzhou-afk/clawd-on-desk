"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const fs = require("node:fs");
const vm = require("node:vm");

const {
  focusCodexThreadTarget,
  focusDshDesktopTarget,
  launchDshDesktopApp,
  sanitizeFocusError,
  stripElectronLaunchEnv,
} = require("../src/session-focus-handoff");
const { discoverDshDesktopSync } = require("../hooks/dsh-install");
const { makeSessionKey } = require("../src/session-key");
const { buildSessionFocusEntry, getSessionFocusTarget, getSessionFocusWtHwnd, mergeSessionFocusEntry } = require("../src/session-focus");
const { buildPermissionFocusEntry } = require("../src/permission").__test;

const DSH_PLIST = [
  "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
  "<plist version=\"1.0\"><dict>",
  "<key>CFBundleIdentifier</key><string>com.deepseek.dsh</string>",
  "<key>CFBundleShortVersionString</key><string>0.2.0-rc.2</string>",
  "</dict></plist>",
].join("");

// A macOS-only fake fs: each appRoot is a directory with a valid Info.plist and
// the bundled launcher, matching what discoverDshDesktopSync verifies.
function macFs(appRoots) {
  const dirs = new Set(appRoots.map((root) => path.resolve(root)));
  const files = new Map();
  for (const root of appRoots) {
    files.set(path.resolve(path.join(root, "Contents", "Info.plist")), DSH_PLIST);
    files.set(
      path.resolve(path.join(root, "Contents", "Resources", "runtime", "cli", "bin", "dsh")),
      "launcher"
    );
  }
  const missing = () => {
    const err = new Error("ENOENT");
    err.code = "ENOENT";
    return err;
  };
  return {
    statSync(filePath) {
      const key = path.resolve(String(filePath));
      if (dirs.has(key)) return { isDirectory: () => true, isFile: () => false };
      if (files.has(key)) return { isDirectory: () => false, isFile: () => true };
      throw missing();
    },
    readFileSync(filePath) {
      const key = path.resolve(String(filePath));
      if (files.has(key)) return files.get(key);
      throw missing();
    },
  };
}

function eventedChild() {
  const child = new EventEmitter();
  child.unref = () => {};
  return child;
}

describe("session focus handoff", () => {
  it("opens Codex Desktop thread URLs and logs success", async () => {
    const opened = [];
    const logs = [];

    await focusCodexThreadTarget({
      shell: {
        openExternal: async (url) => opened.push(url),
      },
      focusEntry: { id: "codex:thread", agentId: "codex" },
      sessionId: "codex:thread",
      requestSource: "dashboard",
      url: "codex://threads/thread",
      focusLog: (line) => logs.push(line),
    });

    assert.deepStrictEqual(opened, ["codex://threads/thread"]);
    assert.ok(logs.some((line) => line.includes("target=codex-thread")));
    assert.ok(logs.some((line) => line.includes("reason=opened")));
  });

  it("falls back to terminal focus when Codex Desktop deep link fails", async () => {
    const logs = [];
    const terminalCalls = [];
    const focusEntry = { id: "codex:thread", agentId: "codex", sourcePid: 123 };

    await focusCodexThreadTarget({
      shell: {
        openExternal: async () => {
          throw new Error("protocol failed\nwith tab");
        },
      },
      focusEntry,
      sessionId: "codex:thread",
      requestSource: "hud",
      url: "codex://threads/thread",
      focusLog: (line) => logs.push(line),
      focusTerminalSession: (...args) => {
        terminalCalls.push(args);
        return true;
      },
    });

    assert.deepStrictEqual(terminalCalls, [[focusEntry, "codex:thread", "hud"]]);
    assert.ok(logs.some((line) =>
      line.includes("reason=open-failed") && line.includes("protocol failed with tab")
    ));
    assert.ok(!logs.some((line) => line.includes("codex-thread-fallback-no-source-pid")));
  });

  it("falls back to terminal focus when opening the deep link throws synchronously", async () => {
    const terminalCalls = [];
    const focusEntry = { id: "codex:thread", agentId: "codex", sourcePid: 123 };

    await focusCodexThreadTarget({
      shell: {
        openExternal: () => {
          throw new Error("protocol unavailable");
        },
      },
      focusEntry,
      sessionId: "codex:thread",
      url: "codex://threads/thread",
      focusTerminalSession: (...args) => {
        terminalCalls.push(args);
        return true;
      },
    });

    assert.deepStrictEqual(terminalCalls, [[focusEntry, "codex:thread", "dashboard"]]);
  });

  it("does not reject when terminal fallback fails", async () => {
    for (const fail of [
      () => { throw new Error("sync fallback failure"); },
      () => Promise.reject(new Error("async fallback failure")),
    ]) {
      const logs = [];
      await assert.doesNotReject(() => focusCodexThreadTarget({
        shell: {
          openExternal: () => Promise.reject(new Error("protocol unavailable")),
        },
        focusEntry: { id: "codex:thread", agentId: "codex", sourcePid: 123 },
        sessionId: "codex:thread",
        url: "codex://threads/thread",
        focusLog: (line) => logs.push(line),
        focusTerminalSession: fail,
      }));
      assert.ok(logs.some((line) => line.includes("reason=codex-thread-fallback-failed")));
    }
  });

  it("logs when Codex Desktop deep link fallback has no terminal source pid", async () => {
    const logs = [];

    await focusCodexThreadTarget({
      shell: {
        openExternal: async () => {
          throw new Error("no app");
        },
      },
      focusEntry: { id: "codex:thread", agentId: "codex" },
      sessionId: "codex:thread",
      url: "codex://threads/thread",
      focusLog: (line) => logs.push(line),
      focusTerminalSession: () => false,
    });

    assert.ok(logs.some((line) => line.includes("reason=open-failed")));
    assert.ok(logs.some((line) => line.includes("reason=codex-thread-fallback-no-source-pid")));
  });

  it("sanitizes focus errors for single-line logs", () => {
    assert.strictEqual(sanitizeFocusError(new Error("a\r\nb\tc")), "a b c");
    assert.strictEqual(sanitizeFocusError(null), "unknown");
  });

  it("opens the DSH desktop URL and logs success", async () => {
    const opened = [];
    const logs = [];

    await focusDshDesktopTarget({
      shell: { openExternal: async (url) => opened.push(url) },
      focusEntry: { id: "deepseek-harness:s1", agentId: "deepseek-harness" },
      sessionId: "deepseek-harness:s1",
      requestSource: "dashboard",
      url: "dsh://open",
      focusLog: (line) => logs.push(line),
    });

    assert.deepStrictEqual(opened, ["dsh://open"]);
    assert.ok(logs.some((line) => line.includes("target=dsh-desktop")));
    assert.ok(logs.some((line) => line.includes("reason=opened")));
  });

  it("publishes the raw DSH session before raising its desktop window", async () => {
    const rawSessionId = "deepseek-harness:session-clicked";
    const id = makeSessionKey({ profileId: "local", rawSessionId });
    assert.match(id, /^s1\./);
    const calls = [];
    await focusDshDesktopTarget({
      shell: { openExternal: async (url) => calls.push(["open", url]) },
      focusEntry: { id, rawSessionId, agentId: "deepseek-harness", dshCarrier: "desktop" },
      url: "dsh://open",
      publishDshFocus: (target) => calls.push(["publish", target]),
    });
    assert.deepStrictEqual(calls, [["publish", "session-clicked"], ["open", "dsh://open"]]);
  });

  it("still opens the desktop URL when publishing throws synchronously", async () => {
    const calls = [];
    const logs = [];
    await focusDshDesktopTarget({
      shell: { openExternal: async (url) => calls.push(["open", url]) },
      focusEntry: { rawSessionId: "deepseek-harness:session-clicked", agentId: "deepseek-harness" },
      url: "dsh://open",
      publishDshFocus: (target) => {
        calls.push(["publish", target]);
        throw new Error("stream unavailable");
      },
      focusLog: (line) => logs.push(line),
    });
    assert.deepStrictEqual(calls, [["publish", "session-clicked"], ["open", "dsh://open"]]);
    assert.ok(logs.some((line) => line.includes("reason=opened")));
    assert.ok(!logs.some((line) => line.includes("reason=open-failed")));
  });

  for (const rawSessionId of [undefined, "deepseek-harness:default"]) {
    it(`raises the desktop window without publishing ${rawSessionId === undefined ? "a missing id" : "the placeholder id"}`, async () => {
      const calls = [];
      await focusDshDesktopTarget({
        shell: { openExternal: async (url) => calls.push(["open", url]) },
        focusEntry: {
          id: makeSessionKey({ profileId: "local", rawSessionId: rawSessionId || "deepseek-harness:session-old" }),
          agentId: "deepseek-harness", rawSessionId,
        },
        url: "dsh://open",
        publishDshFocus: (target) => calls.push(["publish", target]),
      });
      assert.deepStrictEqual(calls, [["open", "dsh://open"]]);
    });
  }

  it("wires the main dispatcher publisher through a permission-only fallback", async () => {
    // Execute main.js from function focusDashboardSession( up to, but excluding,
    // function hideDashboardSession(. The VM only receives sessions, process,
    // shell, mergeSessionFocusEntry, getSessionFocusTarget, focusLog,
    // publishDshFocus and focusDshDesktopTarget. The publisher is injected here;
    // main.js's real require wiring is outside this test's scope.
    const rawSessionId = "deepseek-harness:session-approval";
    const sessionId = makeSessionKey({ profileId: "local", rawSessionId });
    const fallbackEntry = buildPermissionFocusEntry({
      sessionId, rawSessionId, agentId: "deepseek-harness", dshCarrier: "desktop",
    });
    const main = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
    const begin = main.indexOf("function focusDashboardSession(");
    const end = main.indexOf("function hideDashboardSession(", begin);
    assert.ok(begin >= 0 && end > begin,
      "focusDashboardSession or hideDashboardSession moved or was renamed; update this test's source boundaries");
    const calls = [];
    const pending = [];
    const publishDshFocus = (id) => calls.push(["publish", id]);
    const context = {
      sessions: new Map(),
      process: { platform: "darwin" },
      _sessionFocusRuntime: { getAvailability: () => null },
      shell: { openExternal: async (url) => calls.push(["open", url]) },
      mergeSessionFocusEntry,
      getSessionFocusTarget,
      getSessionFocusCandidate: require("../src/session-focus").getSessionFocusCandidate,
      focusLog: () => {},
      publishDshFocus,
      focusDshDesktopTarget(request) {
        assert.strictEqual(request.publishDshFocus, publishDshFocus);
        pending.push(focusDshDesktopTarget(request));
      },
    };
    vm.createContext(context);
    vm.runInContext(main.slice(begin, end), context);
    assert.strictEqual(context.focusDashboardSession(sessionId, { fallbackEntry }), true);
    assert.strictEqual(context.sessions.size, 0);
    assert.strictEqual(pending.length, 1);
    await Promise.all(pending);
    assert.deepStrictEqual(calls, [["publish", "session-approval"], ["open", "dsh://open"]]);
  });

  it("PR #1196 follow-up: main blocks Codex focus from an extra profile's pending card alone", () => {
    const main = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
    const pendingFocus = main.match(/^function getPendingPermissionFocusEntry\([\s\S]*?^}/m);
    const dashboardFocus = main.match(/^function focusDashboardSession\([\s\S]*?^}/m);
    assert.ok(pendingFocus && dashboardFocus);
    const pendingPermissions = ["company", undefined].map((codexProfileId) => ({
      sessionId: makeSessionKey({ rawSessionId: codexProfileId
        ? "codex-profile:company:codex:fixture" : "codex:fixture" }),
      agentId: "codex", sourcePid: 731, codexProfileId,
    }));
    const focused = [];
    const context = vm.createContext({
      sessions: new Map(), pendingPermissions, process: { platform: "darwin" },
      _sessionFocusRuntime: { getAvailability: () => ({ canFocus: true }) },
      mergeSessionFocusEntry, getSessionFocusTarget,
      buildSessionFocusEntry,
      getSessionFocusCandidate: require("../src/session-focus").getSessionFocusCandidate,
      focusLog: () => {},
      focusTerminalSession: (_entry, id) => { focused.push(id); return true; },
    });
    vm.runInContext(pendingFocus[0] + "\n" + dashboardFocus[0], context);
    const focusFromCard = (sessionId) => context.focusDashboardSession(sessionId, {
      fallbackEntry: context.getPendingPermissionFocusEntry(sessionId),
    });
    assert.strictEqual(focusFromCard(pendingPermissions[0].sessionId), false);
    assert.strictEqual(focusFromCard(pendingPermissions[1].sessionId), true);
    assert.deepStrictEqual(focused, [pendingPermissions[1].sessionId]);
  });

  it("issue #1392: terminal focus drops a Claude Desktop WT handle but keeps a terminal one", () => {
    // Same VM technique as the dispatcher test above: execute the real
    // focusTerminalSession and inject the window layer plus the helper it calls.
    const main = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
    const begin = main.indexOf("function focusTerminalSession(");
    const end = main.indexOf("function focusDashboardSession(", begin);
    assert.ok(begin >= 0 && end > begin,
      "focusTerminalSession or focusDashboardSession moved or was renamed; update this test's source boundaries");
    const calls = [];
    const context = {
      focusTerminalWindow: (request) => { calls.push(request); return true; },
      _sessionFocusRuntime: { managed: () => false },
      getSessionFocusWtHwnd,
    };
    vm.createContext(context);
    vm.runInContext(main.slice(begin, end), context);

    assert.strictEqual(context.focusTerminalSession({
      sourcePid: 101, claudeEntrypoint: "claude-desktop", wtHwnd: "81", cwd: "C:/work",
    }, "desktop-session", "hud"), true);
    assert.strictEqual(context.focusTerminalSession({
      sourcePid: 102, wtHwnd: "81", cwd: "C:/work",
    }, "terminal-session", "dashboard"), true);

    assert.strictEqual(calls[0].wtHwnd, null,
      "a Claude Desktop row must not raise whatever WT window it stored");
    assert.strictEqual(calls[0].sourcePid, 101);
    assert.strictEqual(calls[1].wtHwnd, "81", "ordinary terminal sessions keep their handle");
  });

  it("does not launch the desktop app when the URL handler succeeds", async () => {
    const logs = [];
    let discoveries = 0;
    const spawns = [];

    await focusDshDesktopTarget({
      shell: { openExternal: async () => {} },
      focusEntry: { id: "deepseek-harness:s1", agentId: "deepseek-harness" },
      sessionId: "deepseek-harness:s1",
      url: "dsh://open",
      focusLog: (line) => logs.push(line),
      discoverDesktop: () => {
        discoveries += 1;
        return { status: "found", appRoot: "/Applications/DeepSeek Harness.app" };
      },
      osPlatform: "darwin",
      spawnImpl: (...args) => {
        spawns.push(args);
        return { unref() {} };
      },
    });

    assert.strictEqual(discoveries, 0);
    assert.deepStrictEqual(spawns, []);
    assert.ok(logs.some((line) => line.includes("reason=opened")));
    assert.ok(!logs.some((line) => line.includes("reason=launched")));
  });

  it("launches the macOS app bundle with open after the URL handler rejects", async () => {
    const spawned = [];
    const logs = [];
    const spawnImpl = (command, args, options) => {
      const child = eventedChild();
      const unref = child.unref;
      child.unref = () => { child.unrefed = true; unref(); };
      spawned.push({ command, args, options, child });
      setImmediate(() => child.emit("exit", 0));
      return child;
    };

    await focusDshDesktopTarget({
      shell: { openExternal: async () => { throw new Error("no protocol handler"); } },
      focusEntry: { id: "deepseek-harness:s1", agentId: "deepseek-harness" },
      sessionId: "deepseek-harness:s1",
      requestSource: "hud",
      url: "dsh://open",
      focusLog: (line) => logs.push(line),
      discoverDesktop: () => ({ status: "found", appRoot: "/Applications/DeepSeek Harness.app" }),
      osPlatform: "darwin",
      spawnImpl,
      env: { PATH: "/usr/bin" },
    });

    assert.strictEqual(spawned.length, 1);
    assert.strictEqual(spawned[0].command, "/usr/bin/open");
    assert.deepStrictEqual(spawned[0].args, ["/Applications/DeepSeek Harness.app"]);
    assert.strictEqual(spawned[0].options.detached, true);
    assert.strictEqual(spawned[0].child.unrefed, true);
    assert.ok(logs.some((line) => line.includes("reason=open-failed")));
    assert.ok(logs.some((line) => line.includes("reason=launched")));
  });

  it("launches the Windows executable as a GUI without Electron/Node environment", async () => {
    const spawned = [];
    const child = eventedChild();
    setImmediate(() => child.emit("spawn"));
    const result = await launchDshDesktopApp({
      osPlatform: "win32",
      discoverDesktop: () => ({ status: "found", appRoot: "C:\\Users\\me\\AppData\\Local\\Programs\\DeepSeek Harness" }),
      spawnImpl: (command, args, options) => {
        spawned.push({ command, args, options });
        return child;
      },
      env: {
        ELECTRON_RUN_AS_NODE: "1",
        electron_renderer: "x",
        NODE_OPTIONS: "--require ./trace.js",
        PATH: "C:\\Windows",
      },
    });

    assert.strictEqual(result.reason, "launched");
    assert.strictEqual(
      spawned[0].command,
      "C:\\Users\\me\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe"
    );
    assert.deepStrictEqual(spawned[0].args, []);
    assert.strictEqual(spawned[0].options.detached, true);
    assert.strictEqual(Object.hasOwn(spawned[0].options.env, "ELECTRON_RUN_AS_NODE"), false);
    assert.strictEqual(Object.hasOwn(spawned[0].options.env, "electron_renderer"), false);
    assert.strictEqual(Object.hasOwn(spawned[0].options.env, "NODE_OPTIONS"), false);
    assert.strictEqual(spawned[0].options.env.PATH, "C:\\Windows");
  });

  it("reports an asynchronous child error without leaking it", async () => {
    const child = eventedChild();
    setImmediate(() => child.emit("error", Object.assign(new Error("spawn EACCES"), { code: "EACCES" })));

    const result = await launchDshDesktopApp({
      osPlatform: "darwin",
      discoverDesktop: () => ({ status: "found", appRoot: "/Applications/DeepSeek Harness.app" }),
      spawnImpl: () => child,
      env: {},
    });

    assert.deepStrictEqual(result, {
      launched: false,
      reason: "launch-failed",
      error: "spawn EACCES",
      errorCode: "EACCES",
    });
  });

  for (const [code, reason] of [[0, "launched"], [1, "launch-failed"]]) {
    it(`settles macOS open exit code ${code} as ${reason}`, async () => {
      const child = eventedChild();
      setImmediate(() => child.emit("exit", code));

      const result = await launchDshDesktopApp({
        osPlatform: "darwin",
        discoverDesktop: () => ({ status: "found", appRoot: "/Applications/DeepSeek Harness.app" }),
        spawnImpl: () => child,
        env: {},
      });

      assert.strictEqual(result.reason, reason);
      if (code === 0) assert.strictEqual(result.launched, true);
      else assert.strictEqual(result.exitCode, code);
    });
  }

  it("settles a child that errors then exits only once", async () => {
    const child = eventedChild();
    setImmediate(() => {
      child.emit("error", Object.assign(new Error("boom"), { code: "ENOENT" }));
      child.emit("exit", 0);
    });

    const result = await launchDshDesktopApp({
      osPlatform: "darwin",
      discoverDesktop: () => ({ status: "found", appRoot: "/Applications/DeepSeek Harness.app" }),
      spawnImpl: () => child,
      env: {},
    });

    assert.strictEqual(result.reason, "launch-failed");
    assert.strictEqual(result.errorCode, "ENOENT");
  });

  it("settles a silent child as launch-unconfirmed after the safety timeout", async () => {
    const child = eventedChild();

    const result = await launchDshDesktopApp({
      osPlatform: "darwin",
      discoverDesktop: () => ({ status: "found", appRoot: "/Applications/DeepSeek Harness.app" }),
      spawnImpl: () => child,
      env: {},
      launchTimeoutMs: 5,
    });

    assert.strictEqual(result.reason, "launch-unconfirmed");
  });

  it("does not launch anything when no single desktop install is verified", async () => {
    const spawned = [];
    const spawnImpl = () => { spawned.push(1); return eventedChild(); };

    assert.strictEqual(
      (await launchDshDesktopApp({ osPlatform: "darwin", discoverDesktop: () => ({ status: "not-found" }), spawnImpl })).reason,
      "desktop-not-found"
    );
    assert.strictEqual(
      (await launchDshDesktopApp({ osPlatform: "darwin", discoverDesktop: () => ({ status: "ambiguous" }), spawnImpl })).reason,
      "desktop-ambiguous"
    );
    assert.strictEqual(
      (await launchDshDesktopApp({
        osPlatform: "darwin",
        discoverDesktop: () => { throw new Error("registry read failed"); },
        spawnImpl,
      })).reason,
      "desktop-not-found"
    );
    assert.strictEqual(
      (await launchDshDesktopApp({ osPlatform: "linux", discoverDesktop: () => ({ status: "found", appRoot: "/opt/dsh" }), spawnImpl })).reason,
      "desktop-not-found"
    );
    assert.strictEqual(
      (await launchDshDesktopApp({
        osPlatform: "darwin",
        discoverDesktop: () => ({ status: "found", appRoot: "/Applications/DeepSeek Harness.app" }),
        spawnImpl: () => { throw new Error("spawn refused"); },
      })).reason,
      "launch-failed"
    );
    assert.deepStrictEqual(spawned, []);
  });

  it("does not start anything when real discovery reports two valid macOS installs", async () => {
    const first = "/Applications/DeepSeek Harness.app";
    const second = "/Users/me/Applications/DeepSeek Harness.app";
    const spawned = [];
    const logs = [];

    await focusDshDesktopTarget({
      shell: { openExternal: async () => { throw new Error("no protocol handler"); } },
      focusEntry: { id: "deepseek-harness:s1", agentId: "deepseek-harness" },
      sessionId: "deepseek-harness:s1",
      url: "dsh://open",
      focusLog: (line) => logs.push(line),
      // The real discovery function, not a pre-built ambiguous result.
      discoverDesktop: (options) => discoverDshDesktopSync({
        ...options,
        fs: macFs([first, second]),
        desktopAppPaths: [first, second],
      }),
      osPlatform: "darwin",
      spawnImpl: () => { spawned.push(1); return eventedChild(); },
      env: {},
    });

    assert.deepStrictEqual(spawned, []);
    assert.ok(logs.some((line) => line.includes("reason=desktop-ambiguous")));
    assert.ok(!logs.some((line) => line.includes("reason=launched")));
  });

  it("does not start when real discovery leaves a second candidate unconfirmed", async () => {
    const first = "/Applications/DeepSeek Harness.app";
    const second = "/Users/me/Applications/DeepSeek Harness.app";
    const plistFirst = path.join(first, "Contents", "Info.plist");
    const launcherFirst = path.join(first, "Contents", "Resources", "runtime", "cli", "bin", "dsh");
    const plistSecond = path.resolve(path.join(second, "Contents", "Info.plist"));
    const dirs = new Set([first, second].map((root) => path.resolve(root)));
    const files = new Map([
      [path.resolve(plistFirst), DSH_PLIST],
      [path.resolve(launcherFirst), "launcher"],
    ]);
    const missing = (code) => {
      const err = new Error(code);
      err.code = code;
      return err;
    };
    const fs = {
      statSync(filePath) {
        const key = path.resolve(String(filePath));
        if (dirs.has(key)) return { isDirectory: () => true, isFile: () => false };
        if (files.has(key)) return { isDirectory: () => false, isFile: () => true };
        throw missing("ENOENT");
      },
      readFileSync(filePath) {
        const key = path.resolve(String(filePath));
        if (key === plistSecond) throw missing("EACCES");
        if (files.has(key)) return files.get(key);
        throw missing("ENOENT");
      },
    };

    const spawned = [];
    const logs = [];
    await focusDshDesktopTarget({
      shell: { openExternal: async () => { throw new Error("no protocol handler"); } },
      focusEntry: { id: "deepseek-harness:s1", agentId: "deepseek-harness" },
      sessionId: "deepseek-harness:s1",
      url: "dsh://open",
      focusLog: (line) => logs.push(line),
      discoverDesktop: (options) => discoverDshDesktopSync({
        ...options,
        fs,
        desktopAppPaths: [first, second],
      }),
      osPlatform: "darwin",
      spawnImpl: () => { spawned.push(1); return eventedChild(); },
      env: {},
    });

    assert.deepStrictEqual(spawned, []);
    assert.ok(logs.some((line) => line.includes("reason=desktop-unconfirmed")));
    assert.ok(!logs.some((line) => line.includes("reason=launched")));
  });

  it("logs a launch failure with the child error code", async () => {
    const child = eventedChild();
    setImmediate(() => child.emit("error", Object.assign(new Error("spawn EACCES"), { code: "EACCES" })));
    const logs = [];

    await focusDshDesktopTarget({
      shell: { openExternal: async () => { throw new Error("no protocol handler"); } },
      focusEntry: { id: "deepseek-harness:s1", agentId: "deepseek-harness" },
      sessionId: "deepseek-harness:s1",
      url: "dsh://open",
      focusLog: (line) => logs.push(line),
      discoverDesktop: () => ({ status: "found", appRoot: "/Applications/DeepSeek Harness.app" }),
      osPlatform: "darwin",
      spawnImpl: () => child,
      env: {},
    });

    assert.ok(logs.some((line) => line.includes("reason=launch-failed") && line.includes("code=EACCES")));
    assert.ok(!logs.some((line) => line.includes("reason=opened")));
  });

  it("logs the fallback reason when the URL handler and the app launch both fail", async () => {
    const logs = [];
    await focusDshDesktopTarget({
      shell: { openExternal: async () => { throw new Error("no handler"); } },
      focusEntry: { id: "deepseek-harness:s1", agentId: "deepseek-harness" },
      sessionId: "deepseek-harness:s1",
      url: "dsh://open",
      focusLog: (line) => logs.push(line),
      discoverDesktop: () => ({ status: "ambiguous" }),
      osPlatform: "darwin",
      spawnImpl: () => { throw new Error("must not spawn"); },
    });
    assert.ok(logs.some((line) => line.includes("reason=desktop-ambiguous")));
  });

  it("strips Electron and Node environment keys case-insensitively", () => {
    assert.deepStrictEqual(stripElectronLaunchEnv({
      Electron_Run_As_Node: "1",
      NODE_OPTIONS: "x",
      node_options: "y",
      HOME: "/home/me",
    }), { HOME: "/home/me" });
  });
});
