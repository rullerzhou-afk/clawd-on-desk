"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  AUTO_START_ARG,
  AUTO_START_NON_INTERACTIVE_DESKTOP_EXIT_CODE,
} = require("../hooks/auto-start");
const {
  buildRelaunchOptions,
  inspectDesktop,
  maybeSkipNonInteractiveAutoStart,
  stripAutoStartArgFromArgv,
} = require("../src/win-auto-start-desktop-guard");
const { shouldOpenSettingsWindowFromArgv } = require("../src/settings-window-icon");
const createCodexPetMain = require("../src/codex-pet-main");

function makeBindings(overrides = {}) {
  const state = {
    sessionId: 1,
    windowStation: "WinSta0",
    desktop: "Default",
    windowStationHandle: 11,
    desktopHandle: 22,
    win32Error: 5,
    ...(overrides.state || {}),
  };
  const bindings = {
    kernel32: {
      GetCurrentProcessId: () => 123,
      ProcessIdToSessionId(_pid, output) {
        output.writeUInt32LE(state.sessionId, 0);
        return true;
      },
      GetCurrentThreadId: () => 456,
      GetLastError: () => state.win32Error,
      ...(overrides.kernel32 || {}),
    },
    user32: {
      GetProcessWindowStation: () => state.windowStationHandle,
      GetThreadDesktop: () => state.desktopHandle,
      GetUserObjectInformationW(handle, _infoClass, buffer, _byteLength, needed) {
        const name = handle === state.windowStationHandle ? state.windowStation : state.desktop;
        const encoded = Buffer.from(`${name}\0`, "utf16le");
        needed.writeUInt32LE(encoded.length, 0);
        if (buffer.length < encoded.length) {
          state.win32Error = 122;
          return false;
        }
        encoded.copy(buffer);
        return true;
      },
      ...(overrides.user32 || {}),
    },
  };
  return { bindings, state };
}

function runMarkedGuard(bindings, overrides = {}) {
  const logs = [];
  const exits = [];
  const app = {
    exit(code) {
      exits.push(code);
    },
  };
  const result = maybeSkipNonInteractiveAutoStart({
    app,
    platform: "win32",
    argv: ["Clawd.exe", AUTO_START_ARG],
    bindings,
    logWriter(line) {
      logs.push(line);
    },
    ...overrides,
  });
  return { result, logs, exits, app };
}

test("desktop guard bypasses non-Windows and unmarked launches without inspection", () => {
  for (const options of [
    { platform: "linux", argv: ["clawd", AUTO_START_ARG] },
    { platform: "darwin", argv: ["Clawd", AUTO_START_ARG] },
    { platform: "win32", argv: ["Clawd.exe"] },
  ]) {
    let inspections = 0;
    const result = maybeSkipNonInteractiveAutoStart({
      ...options,
      app: { exit() { throw new Error("must not exit"); } },
      koffi: { load() { throw new Error("must not load koffi"); } },
      inspectDesktop() {
        inspections += 1;
        return { interactive: false };
      },
    });
    assert.deepEqual(result, { shouldSkip: false, launchedByAutoStart: false });
    assert.equal(inspections, 0);
  }
});

test("desktop guard accepts interactive session names case-insensitively", () => {
  for (const names of [
    { windowStation: "WinSta0", desktop: "Default" },
    { windowStation: "winsta0", desktop: "DEFAULT" },
    { windowStation: "WINSTA0", desktop: "default" },
  ]) {
    const { bindings } = makeBindings({ state: names });
    const { result, logs, exits } = runMarkedGuard(bindings);
    assert.equal(result.shouldSkip, false);
    assert.equal(result.launchedByAutoStart, true);
    assert.deepEqual(logs, []);
    assert.deepEqual(exits, []);
  }
});

test("desktop guard exits 78 and logs one non-interactive desktop diagnostic", () => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-desktop-guard-"));
  try {
    const { bindings } = makeBindings({ state: { sessionId: 7, desktop: "exebox-1234" } });
    const exits = [];
    const result = maybeSkipNonInteractiveAutoStart({
      app: {
        exit(code) { exits.push(code); },
        getPath(name) {
          assert.equal(name, "userData");
          return userData;
        },
      },
      platform: "win32",
      argv: ["Clawd.exe", AUTO_START_ARG],
      bindings,
    });

    assert.equal(result.shouldSkip, true);
    assert.equal(result.reason, "non-interactive-desktop");
    assert.deepEqual(exits, [AUTO_START_NON_INTERACTIVE_DESKTOP_EXIT_CODE]);
    const lines = fs.readFileSync(path.join(userData, "clawd-main.log"), "utf8").trim().split(/\r?\n/);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /reason=non-interactive-desktop/);
    assert.match(lines[0], /sessionId=7/);
    assert.match(lines[0], /windowStation=WinSta0/);
    assert.match(lines[0], /desktop=exebox-1234/);
  } finally {
    fs.rmSync(userData, { recursive: true, force: true });
  }
});

test("desktop guard rejects a non-WinSta0 window station", () => {
  const { bindings } = makeBindings({ state: { windowStation: "Service-0x0-1234$" } });
  const { result, logs, exits } = runMarkedGuard(bindings);
  assert.equal(result.shouldSkip, true);
  assert.equal(result.reason, "non-interactive-desktop");
  assert.deepEqual(exits, [78]);
  assert.match(logs[0], /windowStation=Service-0x0-1234\$/);
});

test("desktop guard rejects session zero before trusting a Default desktop", () => {
  let windowStationQueries = 0;
  const { bindings } = makeBindings({
    state: { sessionId: 0 },
    user32: {
      GetProcessWindowStation() {
        windowStationQueries += 1;
        return 11;
      },
    },
  });
  const { result, logs, exits } = runMarkedGuard(bindings);
  assert.equal(result.shouldSkip, true);
  assert.equal(result.sessionId, 0);
  assert.equal(windowStationQueries, 0);
  assert.deepEqual(exits, [78]);
  assert.match(logs[0], /reason=non-interactive-desktop/);
});

test("desktop guard fails closed when Koffi cannot load", () => {
  const { result, logs, exits } = runMarkedGuard(null, {
    koffi: {
      load() {
        throw new Error("koffi unavailable");
      },
    },
  });
  assert.equal(result.shouldSkip, true);
  assert.equal(result.stage, "load-koffi");
  assert.deepEqual(exits, [78]);
  assert.match(logs[0], /reason=desktop-query-failed/);
  assert.match(logs[0], /stage=load-koffi/);
  assert.match(logs[0], /win32Error=0/);
  assert.match(logs[0], /error=koffi unavailable/);
});

test("desktop guard fails closed when a native binding throws during inspection", () => {
  const throwingCases = [
    { kernel32: { ProcessIdToSessionId() { throw new Error("session lookup blew up"); } } },
    { user32: { GetProcessWindowStation() { throw new Error("window station blew up"); } } },
    { user32: { GetUserObjectInformationW() { throw new Error("name query blew up"); } } },
    { user32: { GetThreadDesktop() { throw new Error("desktop lookup blew up"); } } },
  ];

  for (const overrides of throwingCases) {
    const { bindings } = makeBindings(overrides);
    const inspection = inspectDesktop({ bindings });
    assert.equal(inspection.interactive, false);
    assert.equal(inspection.reason, "desktop-query-failed");
    assert.equal(inspection.stage, "inspect-desktop");
    assert.equal(inspection.win32Error, 0);
    assert.match(inspection.error, /blew up$/);

    const { result, logs, exits } = runMarkedGuard(bindings);
    assert.equal(result.shouldSkip, true);
    assert.equal(result.reason, "desktop-query-failed");
    assert.equal(result.stage, "inspect-desktop");
    assert.deepEqual(exits, [AUTO_START_NON_INTERACTIVE_DESKTOP_EXIT_CODE]);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /reason=desktop-query-failed/);
    assert.match(logs[0], /stage=inspect-desktop/);
    assert.match(logs[0], /win32Error=0/);
    assert.match(logs[0], /error=.*blew up$/);
  }
});

test("desktop guard fails closed when a native binding throws a non-Error value", () => {
  const { bindings } = makeBindings({
    kernel32: { ProcessIdToSessionId() { throw "raw failure"; } },
  });
  const inspection = inspectDesktop({ bindings });
  assert.equal(inspection.reason, "desktop-query-failed");
  assert.equal(inspection.stage, "inspect-desktop");
  assert.equal(inspection.error, "raw failure");
});

const queryFailureCases = [
  ["process-id-to-session-id", { kernel32: { ProcessIdToSessionId: () => false } }],
  ["get-process-window-station", { user32: { GetProcessWindowStation: () => null } }],
  ["get-window-station-name", { user32: { GetUserObjectInformationW: () => false } }],
  ["get-thread-desktop", { user32: { GetThreadDesktop: () => 0 } }],
  ["get-desktop-name", {
    user32: {
      GetUserObjectInformationW(handle, ...args) {
        if (handle === 22) return false;
        const buffer = args[1];
        Buffer.from("WinSta0\0", "utf16le").copy(buffer);
        args[3].writeUInt32LE(16, 0);
        return true;
      },
    },
  }],
];

for (const [stage, overrides] of queryFailureCases) {
  test(`desktop guard fails closed at ${stage}`, () => {
    const { bindings } = makeBindings(overrides);
    const { result, logs, exits } = runMarkedGuard(bindings);
    assert.equal(result.shouldSkip, true);
    assert.equal(result.reason, "desktop-query-failed");
    assert.equal(result.stage, stage);
    assert.equal(result.win32Error, 5);
    assert.deepEqual(exits, [78]);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /reason=desktop-query-failed/);
    assert.match(logs[0], new RegExp(`stage=${stage}`));
    assert.match(logs[0], /win32Error=5/);
  });
}

test("desktop guard retries a name query once with the required buffer size", () => {
  const { bindings, state } = makeBindings();
  const originalQuery = bindings.user32.GetUserObjectInformationW;
  const bufferSizes = [];
  let stationAttempts = 0;
  bindings.user32.GetUserObjectInformationW = (handle, infoClass, buffer, byteLength, needed) => {
    bufferSizes.push(byteLength);
    if (handle === 11 && stationAttempts++ === 0) {
      needed.writeUInt32LE(1024, 0);
      state.win32Error = 122;
      return false;
    }
    state.win32Error = 0;
    return originalQuery(handle, infoClass, buffer, byteLength, needed);
  };

  const result = inspectDesktop({ bindings });
  assert.equal(result.interactive, true);
  assert.deepEqual(bufferSizes, [512, 1024, 512]);
});

test("relaunch helpers remove only the auto-start marker", () => {
  const argv = ["Clawd.exe", "--open-settings-window", AUTO_START_ARG, "clawd://import-pet?url=x"];
  assert.deepEqual(buildRelaunchOptions(argv), {
    args: ["--open-settings-window", "clawd://import-pet?url=x"],
  });
  assert.equal(argv.includes(AUTO_START_ARG), true);

  const returned = stripAutoStartArgFromArgv(argv);
  assert.strictEqual(returned, argv);
  assert.deepEqual(argv, ["Clawd.exe", "--open-settings-window", "clawd://import-pet?url=x"]);
});

test("settings and clawd URL argument parsers ignore the auto-start marker", () => {
  assert.equal(shouldOpenSettingsWindowFromArgv(["Clawd.exe", AUTO_START_ARG]), false);
  assert.deepEqual(
    createCodexPetMain.__test.extractClawdProtocolUrls([
      "Clawd.exe",
      AUTO_START_ARG,
      "clawd://import-pet?url=https%3A%2F%2Fexample.test%2Fpet.json",
    ]),
    ["clawd://import-pet?url=https%3A%2F%2Fexample.test%2Fpet.json"]
  );
});

test("main runs the desktop guard before heavy imports and the single-instance lock", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
  const smokeIndex = source.indexOf("maybeRunPackageKoffiSmoke({ app, BrowserWindow })");
  const xwaylandIndex = source.indexOf("const _xwaylandRelaunch =");
  const guardIndex = source.indexOf("maybeSkipNonInteractiveAutoStart({");
  const heavyImportIndex = source.indexOf('require("./text-scale")');
  const lockIndex = source.indexOf("app.requestSingleInstanceLock(");

  assert.ok(smokeIndex >= 0 && xwaylandIndex > smokeIndex);
  assert.ok(guardIndex > xwaylandIndex, "guard must follow the XWayland relaunch block");
  assert.ok(heavyImportIndex > guardIndex, "guard must precede heavy imports");
  assert.ok(lockIndex > guardIndex, "guard must precede the single-instance lock");
  assert.ok(source.includes("app.requestSingleInstanceLock({ autoStart: true })"));
  assert.ok(source.includes("app.requestSingleInstanceLock()"));
  assert.ok(source.includes("if (_launchedByAutoStart) stripAutoStartArgFromArgv(process.argv);"));
  assert.ok(source.includes("app.relaunch(buildRelaunchOptions(process.argv));"));
});

test("main suppresses only visibility recovery for auto-start second instances", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
  const start = source.indexOf('app.on("second-instance"');
  const end = source.indexOf("codexPetMain.enqueueImportUrlsFromArgv(commandLine);", start);
  const handler = source.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(handler.includes("(_event, commandLine, _workingDirectory, additionalData)"));
  const autoStartGuard = handler.indexOf("if (!additionalData || additionalData.autoStart !== true) {");
  const hiddenRecovery = handler.indexOf("petWindowRuntime.isPetEffectivelyHidden()");
  const settings = handler.indexOf("shouldOpenSettingsWindowFromArgv(commandLine)");
  assert.ok(autoStartGuard >= 0 && hiddenRecovery > autoStartGuard);
  assert.ok(settings > hiddenRecovery, "settings and protocol handling must remain active");
});

test("updater relaunches with sanitized explicit arguments", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "updater.js"), "utf8");
  assert.ok(source.includes('const { buildRelaunchOptions } = require("./win-auto-start-desktop-guard");'));
  assert.ok(source.includes("app.relaunch(buildRelaunchOptions(process.argv));"));
});
