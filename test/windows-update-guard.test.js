"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { NsisUpdater } = require("electron-updater");
const initUpdater = require("../src/updater");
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
  assert.deepEqual(f.launch({ now: () => started - 1000 }), normal);
  assert.deepEqual(f.launch({ discoverClawdPort: (_, cb) => cb(23333) }), [0]);
});

test("a fresh marker skips both the launch and the port polling", (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.dirname(f.marker), { recursive: true });
  fs.writeFileSync(f.marker, "");
  const calls = f.launch({
    setTimeout() {
      calls.push("timer");
      return "poll-timer";
    },
  });
  assert.deepEqual(calls, ["probe", 0]);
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
