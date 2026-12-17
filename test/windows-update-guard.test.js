"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { BaseUpdater, NsisUpdater } = require("electron-updater");
const initUpdater = require("../src/updater");
const { guardWindowsInstaller } = require("../src/windows-update-guard");
const { windowsUpdateMarkerPath } = require("../hooks/server-config");
const {
  AUTO_START_ARG,
  AUTO_START_NON_INTERACTIVE_DESKTOP_EXIT_CODE,
  main,
} = require("../hooks/auto-start");

function fixture(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-install-guard-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const installDir = path.join(homeDir, "Clawd on Desk");
  const hooksDir = path.join(installDir, "resources", "app.asar.unpacked", "hooks");
  const marker = windowsUpdateMarkerPath(installDir, { homeDir });
  function launch(overrides = {}) {
    const calls = [];
    main({
      homeDir, hooksDir, platform: "win32", env: {},
      discoverClawdPort(options, cb) {
        calls.push("probe");
        cb(calls.length > 1 ? 23333 : null);
      },
      spawn() { calls.push("spawn"); return new EventEmitter(); },
      exit(code) { calls.push(code); },
      ...overrides,
    });
    return calls;
  }
  return { homeDir, installDir, marker, launch };
}

// Exercise the pinned updater's actual install/quit checks without starting
// an installer, scheduling a real app quit or using a user's update cache.
function setup(f, doInstall, overrides = {}) {
  const updater = new EventEmitter();
  let onQuit;
  Object.assign(updater, {
    app: { onQuit(cb) { onQuit = cb; } },
    installerPath: "fixture.exe",
    downloadedUpdateHelper: { downloadedFileInfo: {} },
    _logger: { info() {}, warn() {} },
    install: NsisUpdater.prototype.install,
    addQuitHandler: NsisUpdater.prototype.addQuitHandler,
    quitAndInstall: NsisUpdater.prototype.quitAndInstall,
    doInstall,
  });
  initUpdater({ updateLog() {}, t: key => key }, {
    platform: "win32", arch: "x64", app: { isPackaged: true, getVersion: () => "1.0.0" },
    autoUpdaterFactory: () => updater, installDir: f.installDir, homeDir: f.homeDir,
    ...overrides,
  }).setupAutoUpdater();
  updater.addQuitHandler();
  return { updater, quit: code => onQuit(code) };
}

test("explicit NSIS install guards cold start before launch and clears on next startup", (t) => {
  const f = fixture(t);
  let during;
  const { updater } = setup(f, function (opts) {
    assert.equal(this, updater);
    assert.equal(opts.isSilent, false);
    during = f.launch();
    return true;
  });
  t.mock.method(global, "setImmediate", () => {});
  updater.quitAndInstall(false, true);
  assert.deepEqual(during, ["probe", 0]);
  assert.ok(fs.existsSync(f.marker));
  setup(f, () => true);
  assert.equal(fs.existsSync(f.marker), false);
  assert.deepEqual(f.launch(), ["probe", "spawn", "probe", 0]);
});

test("install-on-quit only arms on a clean exit with a downloaded installer", (t) => {
  const f = fixture(t);
  let count = 0;
  const { updater, quit } = setup(f, opts => {
    count++;
    assert.equal(opts.isSilent, true);
    assert.ok(fs.existsSync(f.marker));
    return true;
  });
  assert.equal(fs.existsSync(f.marker), false);
  quit(1);
  updater.autoInstallOnAppQuit = false;
  quit(0);
  assert.equal(count, 0);
  assert.equal(fs.existsSync(f.marker), false);
  updater.autoInstallOnAppQuit = true;
  quit(0);
  assert.equal(count, 1);
  assert.deepEqual(f.launch(), ["probe", 0]);
});

test("Codex SessionStart still retries delivery but the shared launcher skips the installer window", async (t) => {
  const f = fixture(t);
  setup(f, () => true).quit(0);
  const { runCodexHook, startClawdAndWait } = require("../hooks/codex-hook");
  const calls = [];
  const result = await runCodexHook({ hook_event_name: "SessionStart", session_id: "fixture" }, {
    platform: "win32", env: {}, argv: [], resolveWslDistro: () => null,
    readWindowsProcessChainHookContext: () => null,
    resolvePid: () => ({}),
    readCodexAutoStartGate: () => true,
    postState(_data, _opts, cb) { calls.push("post"); cb(false); },
    runAutoStart: () => startClawdAndWait({
      spawn(_exe, args) {
        const child = new EventEmitter();
        assert.equal(path.basename(args[0]), "auto-start.js");
        calls.push(...f.launch());
        process.nextTick(() => child.emit("exit", 0));
        return child;
      },
    }),
  });
  assert.equal(result.posted, false);
  assert.deepEqual(calls, ["post", "probe", 0, "post"]);
});

test("unrelated installs and homes still launch, and an expired marker cannot suppress a cold start", (t) => {
  const f = fixture(t);
  setup(f, () => true).quit(0);
  assert.equal(windowsUpdateMarkerPath(f.installDir.toUpperCase(), f), f.marker);
  const normal = ["probe", "spawn", "probe", 0];
  assert.deepEqual(f.launch({ homeDir: path.join(f.homeDir, "other") }), normal);
  assert.deepEqual(f.launch({ hooksDir: path.join(f.homeDir, "other", "resources", "app.asar.unpacked", "hooks") }), normal);
  assert.deepEqual(f.launch({ platform: "linux" }), normal);
  const started = Math.floor(fs.statSync(f.marker).mtimeMs);
  assert.deepEqual(f.launch({ now: () => started + 300000 }), normal);
  // Clearly from the future (clock moved back): beyond the small tolerance.
  assert.deepEqual(f.launch({ now: () => started - 60 * 1000 }), normal);
  assert.deepEqual(f.launch({ discoverClawdPort: (_, cb) => cb(23333) }), [0]);
});

test("a fresh marker skips both the launch and the port polling", (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.marker), { recursive: true });
  fs.writeFileSync(f.marker, "");
  const timers = [];
  const calls = f.launch({
    setTimeout() {
      timers.push("poll-timer");
      return "poll-timer";
    },
  });
  assert.deepEqual(calls, ["probe", 0]);
  assert.deepEqual(timers, []);
});

test("a marker whose mtime is 1 ms ahead of the clock still skips the launch", (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.marker), { recursive: true });
  fs.writeFileSync(f.marker, "");
  const mtime = Math.floor(fs.statSync(f.marker).mtimeMs);
  assert.deepEqual(f.launch({ now: () => mtime - 1 }), ["probe", 0]);
});

test("an expired marker launches with the auto-start flag and hands the child to the port wait", (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.marker), { recursive: true });
  fs.writeFileSync(f.marker, "");
  const expired = new Date(Date.now() - 6 * 60 * 1000);
  fs.utimesSync(f.marker, expired, expired);
  const child = new EventEmitter();
  child.unref = () => {};
  let launch = null;
  const calls = [];
  f.launch({
    discoverClawdPort(_, cb) {
      calls.push("probe");
      cb(null);
    },
    spawn(command, args, options) {
      calls.push("spawn");
      launch = { command, args, options };
      return child;
    },
    setTimeout() {
      calls.push("timer");
      return "poll-timer";
    },
    clearTimeout(timer) {
      calls.push(["clear", timer]);
    },
    exit(code) {
      calls.push(code);
    },
  });
  assert.equal(path.win32.basename(launch.command), "Clawd on Desk.exe");
  assert.deepEqual(launch.args, [AUTO_START_ARG]);
  assert.deepEqual(launch.options, { detached: true, stdio: "ignore" });
  assert.deepEqual(calls, ["probe", "spawn", "probe", "timer"]);
  assert.equal(child.listenerCount("exit"), 1);
  child.emit("exit", AUTO_START_NON_INTERACTIVE_DESKTOP_EXIT_CODE);
  assert.deepEqual(calls, ["probe", "spawn", "probe", "timer", ["clear", "poll-timer"], 0]);
  assert.equal(child.listenerCount("exit"), 0);
});

test("a failed launch keeps polling the port instead of exiting early", (t) => {
  const f = fixture(t);
  const calls = [];
  const ports = [];
  let pendingPoll = null;
  let exits = 0;
  f.launch({
    launchApp: () => null,
    discoverClawdPort(_, cb) {
      calls.push("probe");
      cb(ports.shift() ?? null);
    },
    setTimeout(callback) {
      calls.push("timer");
      pendingPoll = callback;
      return "poll-timer";
    },
    clearTimeout() {
      calls.push("clear");
    },
    exit(code) {
      exits += 1;
      calls.push(code);
    },
  });
  assert.deepEqual(calls, ["probe", "probe", "timer"]);
  assert.equal(exits, 0);
  ports.push(null);
  pendingPoll();
  assert.deepEqual(calls, ["probe", "probe", "timer", "probe", "timer"]);
  assert.equal(exits, 0);
  ports.push(23333);
  pendingPoll();
  assert.deepEqual(calls, ["probe", "probe", "timer", "probe", "timer", "probe", 0]);
  assert.equal(exits, 1);
});

test("failed NSIS starts release the marker and keep the original result", (t) => {
  const f = fixture(t);
  const error = new Error("no installer");
  const failed = setup(f, () => false);
  assert.equal(failed.updater.doInstall(), false);
  assert.equal(fs.existsSync(f.marker), false);
  const thrown = setup(f, () => { throw error; });
  assert.throws(() => thrown.updater.doInstall(), error);
  assert.equal(fs.existsSync(f.marker), false);
  const late = setup(f, () => true);
  late.quit(0);
  late.updater.emit("error", error);
  assert.equal(fs.existsSync(f.marker), false);
});

test("an inaccessible marker path cannot block an update", (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.homeDir, ".clawd"), "preserve");
  const { updater } = setup(f, () => true);
  assert.equal(updater.doInstall(), true);
  assert.equal(fs.readFileSync(path.join(f.homeDir, ".clawd"), "utf8"), "preserve");
});

test("source builds and non-Windows updaters never arm the guard", (t) => {
  const f = fixture(t);
  for (const options of [{ platform: "darwin" }, { app: { isPackaged: false } }]) {
    setup(f, () => true, options).quit(0);
    assert.equal(fs.existsSync(f.marker), false);
  }
});

function writeStaleMarker(f, content = "") {
  fs.mkdirSync(path.dirname(f.marker), { recursive: true });
  fs.writeFileSync(f.marker, content);
  const stale = new Date(Date.now() - 6 * 60 * 1000);
  fs.utimesSync(f.marker, stale, stale);
}

function markerIsFresh(f) {
  return Math.abs(fs.statSync(f.marker).mtimeMs - Date.now()) < 60 * 1000;
}

// A stand-in autoUpdater for the quit-time marking path: fake doInstall /
// quitAndInstall, captured event handlers, and downloaded() to fire
// update-downloaded.
function quitFixture(t, overrides = {}) {
  const f = fixture(t);
  const handlers = {};
  const updater = new EventEmitter();
  Object.assign(updater, {
    doInstall: () => true,
    autoDownload: false,
    autoInstallOnAppQuit: true,
    on(event, handler) { handlers[event] = handler; },
    checkForUpdates: async () => null,
    quitAndInstall: () => true,
    downloadUpdate() {},
  });
  const api = initUpdater({ updateLog() {}, t: key => key }, {
    platform: "win32", arch: "x64", app: { isPackaged: true, getVersion: () => "1.0.0" },
    autoUpdaterFactory: () => updater, installDir: f.installDir, homeDir: f.homeDir,
    ...overrides,
  });
  api.setupAutoUpdater();
  return { f, updater, api, downloaded: (version) => handlers["update-downloaded"]({ version }) };
}

test("markInstallPending recreates a stale marker as a fresh empty file", (t) => {
  const f = fixture(t);
  const guard = guardWindowsInstaller(Object.assign(new EventEmitter(), { doInstall: () => true }), {
    installDir: f.installDir, homeDir: f.homeDir,
  });
  writeStaleMarker(f, "leftover");
  assert.equal(markerIsFresh(f), false);
  guard.markInstallPending();
  assert.equal(fs.statSync(f.marker).size, 0);
  assert.ok(fs.statSync(f.marker).isFile());
  assert.ok(markerIsFresh(f));
  assert.deepEqual(f.launch(), ["probe", 0]);
});

test("markInstallPending reports an unwritable marker instead of throwing", (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.homeDir, ".clawd"), "preserve");
  const logs = [];
  const guard = guardWindowsInstaller(Object.assign(new EventEmitter(), { doInstall: () => true }), {
    installDir: f.installDir, homeDir: f.homeDir, log: (message) => logs.push(message),
  });
  assert.doesNotThrow(() => guard.markInstallPending());
  assert.ok(logs.some((message) => /^Could not create the Windows update marker: /.test(message)));
  assert.equal(fs.readFileSync(path.join(f.homeDir, ".clawd"), "utf8"), "preserve");
});

test("a marker path that is a directory is logged and leaves no temp file behind", (t) => {
  const f = fixture(t);
  fs.mkdirSync(f.marker, { recursive: true });
  const logs = [];
  const guard = guardWindowsInstaller(Object.assign(new EventEmitter(), { doInstall: () => true }), {
    installDir: f.installDir, homeDir: f.homeDir, log: (message) => logs.push(message),
  });
  assert.doesNotThrow(() => guard.markInstallPending());
  assert.ok(logs.some((message) => /^Could not create the Windows update marker: /.test(message)));
  assert.equal(fs.existsSync(f.marker + ".tmp"), false);
  assert.ok(fs.statSync(f.marker).isDirectory());
});

test("an updater without doInstall logs that cold start protection is off", (t) => {
  const f = fixture(t);
  const logs = [];
  const updater = new EventEmitter();
  Object.assign(updater, { autoInstallOnAppQuit: true, on() {}, checkForUpdates: async () => null });
  const api = initUpdater({ updateLog: (message) => logs.push(message), t: key => key }, {
    platform: "win32", arch: "x64", app: { isPackaged: true, getVersion: () => "1.0.0" },
    autoUpdaterFactory: () => updater, installDir: f.installDir, homeDir: f.homeDir,
  });
  api.setupAutoUpdater();
  assert.equal(logs.length, 1);
  assert.match(logs[0], /no doInstall function; cold start is not blocked/);
  assert.doesNotThrow(() => api.markWindowsInstallOnQuit());
  assert.equal(fs.existsSync(f.marker), false);
});

test("quitting with a downloaded update marks the install before the hook server stops", async (t) => {
  const h = quitFixture(t);
  h.api.markWindowsInstallOnQuit();
  assert.equal(fs.existsSync(h.f.marker), false, "no downloaded update: nothing to mark");
  await h.downloaded("1.1.0");
  h.api.markWindowsInstallOnQuit();
  assert.equal(fs.existsSync(h.f.marker), true);
  assert.ok(markerIsFresh(h.f));
  assert.deepEqual(h.f.launch(), ["probe", 0]);
});

test("the quit marker is skipped after quitAndInstall or when install-on-quit is off", async (t) => {
  const requested = quitFixture(t);
  await requested.downloaded("1.1.0");
  await requested.api.getUpdateMenuItem().click();
  requested.api.markWindowsInstallOnQuit();
  assert.equal(fs.existsSync(requested.f.marker), false, "quitAndInstall writes the marker itself in doInstall");

  const disabled = quitFixture(t);
  await disabled.downloaded("1.1.0");
  disabled.updater.autoInstallOnAppQuit = false;
  disabled.api.markWindowsInstallOnQuit();
  assert.equal(fs.existsSync(disabled.f.marker), false);
  disabled.updater.autoInstallOnAppQuit = true;
  disabled.api.markWindowsInstallOnQuit();
  assert.equal(fs.existsSync(disabled.f.marker), true);
});

test("the quit marker is never written by non-Windows or unpackaged updaters", async (t) => {
  for (const options of [{ platform: "darwin" }, { app: { isPackaged: false } }]) {
    const h = quitFixture(t, options);
    await h.downloaded("1.1.0");
    h.api.markWindowsInstallOnQuit();
    assert.equal(fs.existsSync(h.f.marker), false);
  }
});

test("an update that finishes downloading during the quit drain is still marked", async (t) => {
  const h = quitFixture(t);
  h.api.markWindowsInstallOnQuit();
  assert.equal(fs.existsSync(h.f.marker), false, "nothing downloaded yet: no marker");
  await h.downloaded("1.1.0");
  assert.equal(fs.existsSync(h.f.marker), true);
  assert.ok(markerIsFresh(h.f));
  assert.deepEqual(h.f.launch(), ["probe", 0]);
});

test("a download that finishes while the app is still running writes no marker", async (t) => {
  const h = quitFixture(t);
  await h.downloaded("1.1.0");
  assert.equal(fs.existsSync(h.f.marker), false);
});

test("doInstall refreshes a pre-written marker and still clears it when the installer fails", (t) => {
  const f = fixture(t);
  const failed = setup(f, () => false);
  writeStaleMarker(f);
  assert.equal(failed.updater.doInstall(), false);
  assert.equal(fs.existsSync(f.marker), false);
  const started = setup(f, function () {
    assert.equal(fs.readFileSync(f.marker, "utf8"), "");
    assert.ok(markerIsFresh(f));
    return true;
  });
  writeStaleMarker(f);
  assert.equal(started.updater.doInstall(), true);
  assert.ok(markerIsFresh(f));
  started.updater.emit("error", new Error("spawn failed"));
  assert.equal(fs.existsSync(f.marker), false);
});

test("electron-updater still exposes the NSIS doInstall hook the guard wraps", () => {
  assert.equal(typeof NsisUpdater.prototype.doInstall, "function");
  assert.equal(NsisUpdater.prototype.install, BaseUpdater.prototype.install);
  // Behaviour check: a clean exit through the real quit handler must reach
  // doInstall once, silently, which is what the guard wraps.
  let onQuit;
  let installs = 0;
  let installOptions;
  const standIn = {
    app: { onQuit(cb) { onQuit = cb; } },
    quitAndInstallCalled: false,
    quitHandlerAdded: false,
    autoInstallOnAppQuit: true,
    _logger: { info() {}, warn() {} },
    installerPath: "fixture.exe",
    downloadedUpdateHelper: { downloadedFileInfo: {} },
    install: BaseUpdater.prototype.install,
    addQuitHandler: BaseUpdater.prototype.addQuitHandler,
    doInstall(opts) { installs += 1; installOptions = opts; return true; },
  };
  standIn.addQuitHandler();
  onQuit(0);
  assert.equal(installs, 1);
  assert.equal(installOptions.isSilent, true);
});

// Source-text guard against reordering: a marker written after _server.cleanup()
// leaves a window in which a hook cold starts Clawd into the installer.
test("main.js marks the Windows install on quit before the hook server stops", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8").replace(/\r\n/g, "\n");
  const handlerStart = source.indexOf('app.on("before-quit", (event) => {');
  const handlerEnd = source.indexOf("\n  });", handlerStart);
  assert.ok(handlerStart !== -1 && handlerEnd > handlerStart, "before-quit handler not found");
  const block = source.slice(handlerStart, handlerEnd);
  const cleanupStart = block.indexOf("quitCleanupStarted = true;");
  const markIndex = block.indexOf("markWindowsInstallOnQuit(");
  const serverCleanupIndex = block.indexOf("_server.cleanup();");
  assert.ok(cleanupStart !== -1 && markIndex !== -1 && serverCleanupIndex !== -1);
  assert.ok(cleanupStart < markIndex && markIndex < serverCleanupIndex, "the marker must exist before _server.cleanup() closes the hook port");
});
