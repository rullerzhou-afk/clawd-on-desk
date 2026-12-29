"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { registerRemoteSshIpc: registerRemoteSshIpcReal } = require("../src/remote-ssh-ipc");
const { createRemoteSshTransportCoordinator } = require("../src/remote-ssh-transport-coordinator");
const { commandRegistry } = require("../src/settings-actions");
const { REMOTE_IDENTITY_STEP_NAMES } = require("../src/remote-ssh-profile");

const TEST_INSTALL_ID = "a".repeat(64);
function registerRemoteSshIpc(options) {
  return registerRemoteSshIpcReal({
    getInstallationIdentity: () => ({ installId: TEST_INSTALL_ID }),
    enableProfileIsolation: true,
    finalizeRetiredRemoteLayoutFn: async () => ({ ok: true }),
    probeRemotePlatformFn: async () => ({ ok: true, remotePlatform: "posix", shell: { shell: "posix", os: "Linux" } }),
    ...options,
  });
}

// Build a fake child that emulates the new tryLaunch contract: it emits
// 'spawn' on the next tick by default; pass { error: <Error> } to make it
// emit 'error' instead. unref is a no-op.
function makeFakeSpawnChild({ error = null } = {}) {
  const child = new EventEmitter();
  child.unref = () => {};
  child.kill = () => {};
  queueMicrotask(() => {
    if (error) child.emit("error", error);
    else child.emit("spawn");
  });
  return child;
}

// Convenience: spawn function that always succeeds and records calls.
function makeSucceedingSpawn() {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return makeFakeSpawnChild();
  };
  return { spawn, calls };
}

function mockIpcMain() {
  const handlers = new Map();
  return {
    handle: (channel, listener) => handlers.set(channel, listener),
    removeHandler: (channel) => handlers.delete(channel),
    invoke: async (channel, payload) => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`no handler for ${channel}`);
      return await fn({}, payload);
    },
    handlers,
  };
}

function mockBrowserWindow() {
  const sentMessages = [];
  const fakeBw = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send: (channel, payload) => sentMessages.push({ channel, payload }),
    },
  };
  return {
    BrowserWindow: { getAllWindows: () => [fakeBw] },
    sentMessages,
  };
}

function mockSettingsController(profiles = [], applyCommandImpl = null) {
  const commandCalls = [];
  let currentProfiles = profiles.map((profile) => ({ ...profile }));
  return {
    getSnapshot: () => ({ remoteSsh: { installId: TEST_INSTALL_ID, profiles: currentProfiles } }),
    applyCommand: async (action, args) => {
      commandCalls.push({ action, args });
      if (action === "remoteSsh.beginIdentityRotation") {
        currentProfiles = currentProfiles.map((profile) => profile.id === args.id
          ? {
              ...profile,
              runtimeMode: profile.runtimeMode || "account-default",
              runtimeKey: profile.runtimeKey || "account-default",
              layoutVersion: profile.layoutVersion || 1,
              identityTxn: {
                runtimeKey: profile.runtimeKey || "account-default",
                layoutVersion: profile.layoutVersion || 1,
                phase: "rotating",
                fromNonce: null,
                toNonce: "b".repeat(32),
                startedAt: 1,
                previousExpiresAt: 900001,
                steps: {},
              },
            }
          : profile);
        return { status: "ok" };
      }
      if (action === "remoteSsh.updateIdentityStep"
        || action === "remoteSsh.commitIdentityRotation") {
        return { status: "ok" };
      }
      if (action === "remoteSsh.beginRuntimeModeSwitch") {
        currentProfiles = currentProfiles.map((profile) => {
          if (profile.id !== args.id || profile.runtimeModeTxn) return profile;
          return {
            ...profile,
            runtimeModeTxn: {
              fromMode: profile.runtimeMode || "account-default",
              fromKey: profile.runtimeKey || "account-default",
              toMode: args.runtimeMode,
              toKey: args.runtimeKey,
              layoutVersion: 1,
              phase: "prepared",
              startedAt: 1,
            },
          };
        });
        return { status: "ok" };
      }
      if (action === "remoteSsh.advanceRuntimeModeSwitch") {
        currentProfiles = currentProfiles.map((profile) => profile.id === args.id
          ? {
              ...profile,
              runtimeModeTxn: {
                ...profile.runtimeModeTxn,
                phase: args.phase,
              },
            }
          : profile);
        return { status: "ok" };
      }
      if (action === "remoteSsh.switchRuntimeMode") {
        currentProfiles = currentProfiles.map((profile) => {
          if (profile.id !== args.id || !profile.runtimeModeTxn) return profile;
          const next = {
            ...profile,
            runtimeMode: profile.runtimeModeTxn.toMode,
            runtimeKey: profile.runtimeModeTxn.toKey,
            managedDeployTargets: [],
            isolatedActive: false,
          };
          delete next.runtimeModeTxn;
          return next;
        });
        return { status: "ok" };
      }
      if (applyCommandImpl) return applyCommandImpl(action, args);
      return { status: "ok" };
    },
    _commandCalls: commandCalls,
  };
}

function actionBackedSettingsController(profiles = [], { failOnce = null } = {}) {
  let snapshot = {
    remoteSsh: {
      installId: TEST_INSTALL_ID,
      profiles: profiles.map((profile) => ({ ...profile })),
    },
  };
  const commandCalls = [];
  let failed = false;
  return {
    getSnapshot: () => snapshot,
    applyCommand: async (action, args) => {
      commandCalls.push({ action, args });
      if (!failed && typeof failOnce === "function" && failOnce(action, args)) {
        failed = true;
        return { status: "error", message: "injected durable-write failure" };
      }
      const command = commandRegistry[action];
      if (typeof command !== "function") return { status: "ok" };
      const result = command(args, { snapshot });
      if (result && result.commit) {
        snapshot = { ...snapshot, ...result.commit };
      }
      return result;
    },
    _commandCalls: commandCalls,
  };
}

function mockRuntime() {
  const rt = new EventEmitter();
  rt.connect = () => null;
  rt.disconnect = (id) => ({ profileId: id, status: "idle" });
  rt.cleanup = () => {};
  rt.getProfileStatus = (id) => ({ profileId: id, status: "idle" });
  rt.listStatuses = () => [];
  return rt;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function serializedCoordinator() {
  return createRemoteSshTransportCoordinator({
    inspectEffectiveTransport: async () => ({
      mode: "serialized",
      kind: "codespaces-stdio",
      key: "codespace:test-space",
      fingerprint: "test-fingerprint",
    }),
  });
}

function managedMockRuntime(events = []) {
  const rt = mockRuntime();
  rt.connect = (profile, options) => {
    events.push({ type: "connect", profile, options });
    return { profileId: profile.id, status: "connecting" };
  };
  rt.suspendForOperation = async (profileId, context, options) => {
    events.push({ type: "suspend", profileId, options });
    context.assertActive();
    return { ok: true, drainVerified: true };
  };
  rt.finalizeSerializedDisconnect = (profileId, context) => {
    events.push({ type: "finalize", profileId });
    const coordinator = rt._coordinator;
    if (coordinator) coordinator.release(context);
    return { profileId, status: "idle" };
  };
  return rt;
}

const baseProfile = {
  id: "p1",
  label: "My Pi",
  host: "user@pi",
  remoteForwardPort: 23333,
  autoStartCodexMonitor: false,
  connectOnLaunch: false,
};

const readyProfile = {
  ...baseProfile,
  runtimeMode: "account-default",
  runtimeKey: "account-default",
  layoutVersion: 1,
  routingNonce: "b".repeat(32),
  remoteHome: "/home/user",
  lastDeployedAt: 1_700_000_000_000,
};

function ownedTarget(overrides = {}) {
  return {
    host: "user@pi",
    remoteForwardPort: 23333,
    deployedAt: 12345,
    profileId: "p1",
    installId: TEST_INSTALL_ID,
    runtimeMode: "account-default",
    runtimeKey: "account-default",
    layoutVersion: 1,
    remoteHome: "/home/user",
    ...overrides,
  };
}

// ── Required deps ──

test("registerRemoteSshIpc requires ipcMain", () => {
  assert.throws(() => registerRemoteSshIpc({}), /ipcMain/);
});

test("issue #1316: missing local hooks fail verify before transport, platform discovery or identity rotation", async (t) => {
  const hooksDir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-missing-hooks-"));
  t.after(() => fs.rmSync(hooksDir, { recursive: true, force: true }));
  const { HOOK_FILES, __test: { secureDeploy } } = require("../src/remote-ssh-deploy");
  const missingNames = [HOOK_FILES[0], HOOK_FILES.at(-1)];
  for (const name of HOOK_FILES) {
    if (!missingNames.includes(name)) fs.writeFileSync(path.join(hooksDir, name), "");
  }
  const ipcMain = mockIpcMain();
  const controller = actionBackedSettingsController([readyProfile]);
  const rt = mockRuntime();
  const progress = [];
  rt.on("progress", (event) => progress.push(event));
  let spawnCalls = 0;
  let transportCalls = 0;
  let probeCalls = 0;
  const ipc = registerRemoteSshIpc({ ipcMain, settingsController: controller, remoteSshRuntime: rt,
    BrowserWindow: mockBrowserWindow().BrowserWindow, hooksDir,
    transportCoordinator: { acquireOperation() { transportCalls++; throw new Error("unexpected transport preparation"); } },
    spawn() { spawnCalls++; throw new Error("unexpected SSH"); },
    probeRemotePlatformFn: async () => { probeCalls++; return { ok: false }; },
    deployFn: () => assert.fail("missing hooks must stop before deployment"),
  });
  t.after(() => ipc.dispose());
  const message = `Missing files: ${missingNames.map((name) => path.join(hooksDir, name)).join(", ")}`;
  assert.deepEqual(await ipcMain.invoke("remoteSsh:deploy", "p1"), {
    status: "error", step: "verify", message, reason: null, hint: null,
  });
  assert.equal(spawnCalls, 0);
  assert.equal(transportCalls, 0);
  assert.equal(probeCalls, 0);
  assert.equal(controller._commandCalls.some((call) => call.action === "remoteSsh.beginIdentityRotation"), false);
  assert.deepEqual(progress, [{ profileId: "p1", step: "verify", status: "fail", message, hint: null }]);

  const directProgress = [];
  const directRuntime = { emit: (_name, event) => directProgress.push(event) };
  assert.deepEqual(await secureDeploy({ profile: readyProfile, installId: TEST_INSTALL_ID,
    identityTxn: { toNonce: "b".repeat(32) }, runtime: directRuntime, deps: { hooksDir },
  }), { ok: false, step: "verify", message, reason: null });
  assert.deepEqual(directProgress, progress);
});

test("issue #1316: complete local hooks allow platform discovery without duplicate verify progress", async (t) => {
  const ipcMain = mockIpcMain();
  const controller = actionBackedSettingsController([readyProfile]);
  const rt = mockRuntime();
  const progress = [];
  rt.on("progress", (event) => progress.push(event));
  let probeCalls = 0;
  const ipc = registerRemoteSshIpc({ ipcMain, settingsController: controller, remoteSshRuntime: rt,
    BrowserWindow: mockBrowserWindow().BrowserWindow, hooksDir: path.join(__dirname, "..", "hooks"),
    probeRemotePlatformFn: async () => { probeCalls++; return require("../src/remote-ssh-platform").windowsPlatformFailure(); },
    deployFn: () => assert.fail("missing Node must stop deployment"),
  });
  t.after(() => ipc.dispose());
  assert.equal((await ipcMain.invoke("remoteSsh:deploy", "p1")).reason, "windows_node_missing");
  assert.equal(probeCalls, 1);
  assert.equal(progress.filter((event) => event.step === "verify").length, 0);
});

test("issue #1316: Windows discovery reaches identity rotation, secure deploy and the persisted Windows stamp", async () => {
  const ipcMain = mockIpcMain();
  const controller = actionBackedSettingsController([readyProfile]);
  const commands = [];
  const responses = [{ code: 1 }, { stdout: "Microsoft Windows [Version 10.0]\n" }, {
    stdout: JSON.stringify({ platform: "win32", execPath: "C:\\Node\\node.exe", homedir: "C:\\Users\\remote", version: "v20.0.0" }),
  }];
  const ipc = registerRemoteSshIpc({ ipcMain, settingsController: controller, remoteSshRuntime: mockRuntime(),
    BrowserWindow: mockBrowserWindow().BrowserWindow,
    probeRemotePlatformFn: require("../src/remote-ssh-platform").probeRemotePlatform,
    deployFn: async (options) => {
      assert.equal(options.platformSnapshot.remotePlatform, "win32");
      assert.equal(options.identityTxn.remotePlatform, "win32");
      assert.equal(options.platformSnapshot.node.execPath, "C:\\Node\\node.exe");
      for (const step of REMOTE_IDENTITY_STEP_NAMES) await options.deps.onIdentityStep(step, { status: "done", evidence: "verified" });
      return { ok: true, transactionReady: true,
        layout: require("../src/remote-ssh-layout").resolveRemoteRuntimeLayout({ remoteHome: "C:\\Users\\remote" }),
        remoteNode: options.platformSnapshot.remoteNode };
    },
    spawn(_tool, args) {
      const response = responses[commands.length];
      assert.ok(response);
      commands.push(args.at(-1));
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      child.stdin = { end() {} };
      queueMicrotask(() => { if (response.stdout) child.stdout.emit("data", Buffer.from(response.stdout)); child.emit("close", response.code || 0, null); });
      return child;
    },
  });
  const result = await ipcMain.invoke("remoteSsh:deploy", "p1");
  assert.equal(result.status, "ok");
  assert.equal(commands.length, 3);
  assert.equal(commands[0], "uname -s");
  assert.equal(commands[1], "ver");
  assert.equal(commands[2], require("../src/remote-ssh-node-launch").REMOTE_NODE_LAUNCH_COMMAND);
  assert.equal(controller._commandCalls.find((call) => call.action === "remoteSsh.beginIdentityRotation").args.remotePlatform, "win32");
  assert.equal(controller._commandCalls.find((call) => call.action === "remoteSsh.markDeployed").args.remotePlatform, "win32");
  assert.equal(controller.getSnapshot().remoteSsh.profiles[0].remotePlatform, "win32");
  assert.equal(controller.getSnapshot().remoteSsh.profiles[0].identityTxn.phase, "committed");
  ipc.dispose();
});

test("issue #1316: Windows Node failures preserve the localized hint without rotating identity", async () => {
  const ipcMain = mockIpcMain();
  const controller = actionBackedSettingsController([readyProfile]);
  const ipc = registerRemoteSshIpc({ ipcMain, settingsController: controller, remoteSshRuntime: mockRuntime(),
    BrowserWindow: mockBrowserWindow().BrowserWindow,
    probeRemotePlatformFn: async () => require("../src/remote-ssh-platform").windowsPlatformFailure(),
    deployFn: () => assert.fail("probe failure must stop deployment"),
    spawn: () => assert.fail("no remote mutation"),
  });
  const result = await ipcMain.invoke("remoteSsh:deploy", "p1");
  assert.equal(result.hint, "remoteSshErrWindowsNodeMissing");
  assert.equal(controller.getSnapshot().remoteSsh.profiles[0].identityTxn, undefined);
  ipc.dispose();
});

for (const edit of [{ host: "new-host" }, { port: 2222 }, { identityFile: "/tmp/new-key" }, { sshTransportMode: "serialized" }]) {
  test(`issue #1316: a ${Object.keys(edit)[0]} edit during discovery rejects the platform snapshot`, async () => {
    const ipcMain = mockIpcMain();
    const pending = deferred();
    let current = { ...readyProfile };
    const controller = {
      getSnapshot: () => ({ remoteSsh: { installId: TEST_INSTALL_ID, profiles: [current] } }),
      applyCommand: () => assert.fail("target drift must precede identity persistence"),
    };
    let probed;
    const started = new Promise((resolve) => { probed = resolve; });
    const ipc = registerRemoteSshIpc({ ipcMain, settingsController: controller, remoteSshRuntime: mockRuntime(),
      BrowserWindow: mockBrowserWindow().BrowserWindow,
      probeRemotePlatformFn: () => { probed(); return pending.promise; },
      deployFn: () => assert.fail("target drift must precede deploy"),
      spawn: () => assert.fail("no remote mutation"),
    });
    const resultPromise = ipcMain.invoke("remoteSsh:deploy", "p1");
    await started;
    current = { ...current, ...edit };
    pending.resolve({ ok: true, remotePlatform: "posix", shell: { shell: "posix", os: "Linux" } });
    assert.equal((await resultPromise).reason, "profile_changed");
    ipc.dispose();
  });
}

test("issue #1316: platform discovery finishes before begin and its snapshot reaches deploy", async () => {
  const ipcMain = mockIpcMain();
  const controller = actionBackedSettingsController([readyProfile]);
  const pending = deferred();
  const started = deferred();
  const snapshot = { ok: true, remotePlatform: "posix", shell: { shell: "posix", os: "Linux" } };
  let deployCalls = 0;
  const ipc = registerRemoteSshIpc({ ipcMain, settingsController: controller, remoteSshRuntime: mockRuntime(),
    BrowserWindow: mockBrowserWindow().BrowserWindow,
    probeRemotePlatformFn: () => { started.resolve(); return pending.promise; },
    deployFn: async (options) => {
      deployCalls++;
      assert.equal(options.platformSnapshot, snapshot);
      assert.equal(options.identityTxn.remotePlatform, "posix");
      return { ok: false, message: "end after checking the boundary" };
    },
  });
  const resultPromise = ipcMain.invoke("remoteSsh:deploy", "p1");
  await started.promise;
  assert.equal(controller._commandCalls.some((call) => call.action === "remoteSsh.beginIdentityRotation"), false);
  pending.resolve(snapshot);
  await resultPromise;
  assert.equal(deployCalls, 1);
  ipc.dispose();
});

for (const editTiming of ["before reducer", "after reducer"]) {
  test(`issue #1316: a queued target edit ${editTiming} cannot deploy a stale platform snapshot`, async () => {
    const ipcMain = mockIpcMain();
    let snapshot = { remoteSsh: { installId: TEST_INSTALL_ID, profiles: [{ ...readyProfile }] } };
    const edit = () => { snapshot = { ...snapshot, remoteSsh: { ...snapshot.remoteSsh, profiles: [{ ...snapshot.remoteSsh.profiles[0], host: "new-host" }] } }; };
    const controller = {
      getSnapshot: () => snapshot,
      applyCommand: async (action, payload) => {
        if (action === "remoteSsh.beginIdentityRotation" && editTiming === "before reducer") edit();
        const result = commandRegistry[action](payload, { snapshot });
        if (result.commit) snapshot = { ...snapshot, ...result.commit };
        if (action === "remoteSsh.beginIdentityRotation" && editTiming === "after reducer") edit();
        return result;
      },
    };
    const ipc = registerRemoteSshIpc({ ipcMain, settingsController: controller, remoteSshRuntime: mockRuntime(),
      BrowserWindow: mockBrowserWindow().BrowserWindow,
      deployFn: () => assert.fail("stale snapshot must never reach deploy"),
    });
    const result = await ipcMain.invoke("remoteSsh:deploy", "p1");
    assert.equal(result.reason, "profile_changed");
    if (editTiming === "before reducer") assert.equal(snapshot.remoteSsh.profiles[0].identityTxn, undefined);
    ipc.dispose();
  });
}

for (const disconnectDuringProbe of [false, true]) {
  test(`issue #1316: a serialized Windows Node refusal leaves monitor and reconnect paths untouched (${disconnectDuringProbe ? "disconnect" : "connected"})`, async () => {
    const ipcMain = mockIpcMain();
    const coordinator = serializedCoordinator();
    const events = [];
    const rt = managedMockRuntime(events);
    rt._coordinator = coordinator;
    const controller = mockSettingsController([{ ...readyProfile, autoStartCodexMonitor: true }]);
    const ipc = registerRemoteSshIpc({ ipcMain, settingsController: controller, remoteSshRuntime: rt,
      BrowserWindow: mockBrowserWindow().BrowserWindow, transportCoordinator: coordinator,
      probeRemotePlatformFn: async () => {
        if (disconnectDuringProbe) coordinator.recordDisconnectIntent("p1");
        return require("../src/remote-ssh-platform").windowsPlatformFailure();
      },
      deployFn: () => assert.fail("missing Node must stop deployment"),
      stopCodexMonitorFn: () => assert.fail("Windows refusal must not clean a monitor"),
      startCodexMonitorFn: async () => ({ ok: true }),
    });
    assert.equal((await ipcMain.invoke("remoteSsh:connect", { profileId: "p1" })).status, "ok");
    const result = await ipcMain.invoke("remoteSsh:deploy", "p1");
    assert.equal(result.reason, "windows_node_missing");
    assert.equal(events.filter((event) => event.type === "connect").length, 1);
    assert.equal(controller._commandCalls.some((call) => call.action === "remoteSsh.beginIdentityRotation"), false);
    ipc.dispose();
  });
}

// ── status-changed → broadcast ──

test("runtime status-changed event broadcasts to all renderer windows", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow, sentMessages } = mockBrowserWindow();
  const rt = mockRuntime();
  const settingsController = mockSettingsController();

  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: rt,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });
  rt.emit("status-changed", { profileId: "p1", status: "connected" });
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].channel, "remoteSsh:status-changed");
  assert.equal(sentMessages[0].payload.status, "connected");

  ipc.dispose();
});

test("runtime progress event broadcasts on remoteSsh:progress channel", () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow, sentMessages } = mockBrowserWindow();
  const rt = mockRuntime();
  const settingsController = mockSettingsController();
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: rt,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });
  rt.emit("progress", { profileId: "p1", step: "scp", status: "ok" });
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].channel, "remoteSsh:progress");
  assert.equal(sentMessages[0].payload.step, "scp");
  ipc.dispose();
});

// ── status / list-statuses ──

test("remoteSsh:list-statuses returns runtime list", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const rt = mockRuntime();
  rt.listStatuses = () => [{ profileId: "p1", status: "connected" }];
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([readyProfile]),
    remoteSshRuntime: rt,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });
  const r = await ipcMain.invoke("remoteSsh:list-statuses", null);
  assert.equal(r.status, "ok");
  assert.equal(r.statuses[0].status, "connected");
  assert.deepEqual(r.bindingSecurity, {
    strongStorage: false,
    storageBackend: "unknown",
  });
  ipc.dispose();
});

test("remoteSsh:list-statuses waits for the lazy installation identity", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  let resolveIdentity;
  const identityPending = new Promise((resolve) => { resolveIdentity = resolve; });
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([readyProfile]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    getInstallationIdentity: () => identityPending,
  });

  let settled = false;
  const statuses = ipcMain.invoke("remoteSsh:list-statuses").then((result) => {
    settled = true;
    return result;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);

  resolveIdentity({
    installId: TEST_INSTALL_ID,
    strongStorage: true,
    storageBackend: "safe-storage",
  });
  const result = await statuses;
  assert.deepEqual(result.bindingSecurity, {
    strongStorage: true,
    storageBackend: "safe-storage",
  });
  ipc.dispose();
});

test("remoteSsh:list-statuses degrades to unavailable when lazy identity access is denied", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const logs = [];
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([readyProfile]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    getInstallationIdentity: async () => { throw new Error("keychain denied"); },
    log: (...args) => logs.push(args.join(" ")),
  });

  const result = await ipcMain.invoke("remoteSsh:list-statuses");
  assert.deepEqual(result.bindingSecurity, {
    strongStorage: false,
    storageBackend: "unavailable",
  });
  assert.equal(logs.some((line) => line.includes("keychain denied")), true);
  ipc.dispose();
});

test("remoteSsh:list-statuses does not create the installation identity without profiles", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const rt = mockRuntime();
  rt.listStatuses = () => [];
  let identityCalls = 0;
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController(),
    remoteSshRuntime: rt,
    BrowserWindow,
    getInstallationIdentity: async () => {
      identityCalls += 1;
      return { installId: TEST_INSTALL_ID, strongStorage: false, storageBackend: "plaintext" };
    },
  });
  const r = await ipcMain.invoke("remoteSsh:list-statuses");
  assert.equal(r.status, "ok");
  assert.deepEqual(r.statuses, []);
  assert.equal(r.profileIsolationAvailable, true);
  assert.equal(r.bindingSecurity, null);
  assert.equal(identityCalls, 0);
  ipc.dispose();
});

test("remoteSsh:list-statuses does not create the installation identity for never-deployed profiles", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  let identityCalls = 0;
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([baseProfile]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    getInstallationIdentity: async () => {
      identityCalls += 1;
      return { installId: TEST_INSTALL_ID, strongStorage: false, storageBackend: "plaintext" };
    },
  });
  const r = await ipcMain.invoke("remoteSsh:list-statuses");
  assert.equal(r.status, "ok");
  assert.equal(r.bindingSecurity, null);
  assert.equal(identityCalls, 0);
  ipc.dispose();
});

test("remoteSsh:list-statuses sees authority persisted during transport inspection", async (t) => {
  const ipcMain = mockIpcMain();
  const inspection = deferred();
  let profiles = [baseProfile];
  let inspectedProfiles;
  let identityCalls = 0;
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: { getSnapshot: () => ({ remoteSsh: { profiles } }) },
    remoteSshRuntime: mockRuntime(),
    BrowserWindow: mockBrowserWindow().BrowserWindow,
    transportCoordinator: {
      refreshProfileInspections: (profiles) => {
        inspectedProfiles = profiles;
        return inspection.promise;
      },
    },
    getInstallationIdentity: async () => {
      identityCalls += 1;
      return { installId: TEST_INSTALL_ID, strongStorage: false, storageBackend: "plaintext" };
    },
  });
  t.after(() => ipc.dispose());

  const statuses = ipcMain.invoke("remoteSsh:list-statuses");
  assert.deepEqual(inspectedProfiles, [baseProfile]);
  assert.equal(identityCalls, 0);
  profiles = [{ ...baseProfile, managedDeployTargets: [ownedTarget()] }];
  inspection.resolve();

  assert.deepEqual((await statuses).bindingSecurity, {
    strongStorage: false,
    storageBackend: "plaintext",
  });
  assert.equal(identityCalls, 1);
});

test("remoteSsh fresh install: the first deploy creates and binds the identity lazily", async () => {
  // No installId in prefs and no identity yet: list-statuses must not create
  // it, and the first deploy must still bind the identity it creates.
  const { resolveRemoteRuntimeLayout } = require("../src/remote-ssh-layout");
  const NEW_INSTALL_ID = "d".repeat(64);
  let snapshot = { remoteSsh: { profiles: [] } };
  const commandCalls = [];
  const settingsController = {
    getSnapshot: () => snapshot,
    applyCommand: async (action, args) => {
      commandCalls.push({ action, args });
      const command = commandRegistry[action];
      if (typeof command !== "function") return { status: "ok" };
      const result = command(args, { snapshot });
      if (result && result.commit) snapshot = { ...snapshot, ...result.commit };
      return result;
    },
  };
  // Mirrors main.js ensureRemoteSshInstallationIdentity: apply, then cache.
  let identity = null;
  let identityCalls = 0;
  const getInstallationIdentity = async () => {
    identityCalls += 1;
    if (identity) return identity;
    const applied = await settingsController.applyCommand("remoteSsh.applyInstallationIdentity", {
      installId: NEW_INSTALL_ID,
      cloneRecoveryRequired: false,
    });
    assert.equal(applied.status, "ok");
    identity = { installId: NEW_INSTALL_ID, strongStorage: false, storageBackend: "plaintext" };
    return identity;
  };
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    getInstallationIdentity,
    deployFn: async (options) => {
      assert.equal(options.installId, NEW_INSTALL_ID);
      for (const step of REMOTE_IDENTITY_STEP_NAMES) {
        await options.deps.onIdentityStep(step, { status: "done", evidence: "verified" });
      }
      return {
        ok: true,
        transactionReady: true,
        layout: resolveRemoteRuntimeLayout({ remoteHome: "/home/user" }),
        remoteNode: null,
      };
    },
  });

  assert.equal((await ipcMain.invoke("remoteSsh:list-statuses")).bindingSecurity, null);
  const added = await settingsController.applyCommand("remoteSsh.add", {
    id: "p1",
    label: "My Pi",
    host: "user@pi",
    remoteForwardPort: 23333,
  });
  assert.equal(added.status, "ok", added.message);
  assert.equal((await ipcMain.invoke("remoteSsh:list-statuses")).bindingSecurity, null);
  assert.equal(identityCalls, 0);
  assert.equal(snapshot.remoteSsh.installId, undefined);

  const deployed = await ipcMain.invoke("remoteSsh:deploy", "p1");
  assert.equal(deployed.status, "ok", deployed.message);
  assert.equal(snapshot.remoteSsh.installId, NEW_INSTALL_ID);
  const marked = commandCalls.find((call) => call.action === "remoteSsh.markDeployed");
  assert.equal(marked && marked.args.installId, NEW_INSTALL_ID);
  assert.deepEqual((await ipcMain.invoke("remoteSsh:list-statuses")).bindingSecurity, {
    strongStorage: false,
    storageBackend: "plaintext",
  });
  ipc.dispose();
});

// A profile exactly as remoteSsh.add stores it: layout-bound, no deploy state.
function freshlyAddedProfile() {
  const added = commandRegistry["remoteSsh.add"](
    { id: "p1", label: "My Pi", host: "user@pi", remoteForwardPort: 23333 },
    { snapshot: { remoteSsh: { profiles: [] } } },
  );
  assert.equal(added.status, "ok", added.message);
  return added.commit.remoteSsh.profiles[0];
}

test("remoteSsh:list-statuses reads the identity once a failed first deploy left an identity transaction", async () => {
  // beginIdentityRotation persists identityTxn before the remote side is
  // touched, so a failed first deploy may already have bound something remote.
  const ipcMain = mockIpcMain();
  const controller = actionBackedSettingsController([freshlyAddedProfile()]);
  let identityCalls = 0;
  let identityError = null;
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: controller,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow: mockBrowserWindow().BrowserWindow,
    getInstallationIdentity: async () => {
      identityCalls += 1;
      if (identityError) throw identityError;
      return { installId: TEST_INSTALL_ID, strongStorage: true, storageBackend: "kwallet6" };
    },
    deployFn: async () => ({ ok: false, message: "remote unreachable" }),
  });

  assert.equal((await ipcMain.invoke("remoteSsh:list-statuses")).bindingSecurity, null);
  assert.equal(identityCalls, 0);

  const deployed = await ipcMain.invoke("remoteSsh:deploy", "p1");
  assert.notEqual(deployed.status, "ok");
  const profile = controller.getSnapshot().remoteSsh.profiles[0];
  assert.ok(profile.identityTxn, "the failed deploy keeps its identity transaction");
  assert.equal(profile.lastDeployedAt, undefined);
  assert.equal(profile.routingNonce, undefined);

  const callsAfterDeploy = identityCalls;
  assert.deepEqual((await ipcMain.invoke("remoteSsh:list-statuses")).bindingSecurity, {
    strongStorage: true,
    storageBackend: "kwallet6",
  });
  assert.equal(identityCalls, callsAfterDeploy + 1);

  // A real binding failure is still reported as unavailable, not as null.
  identityError = new Error("keychain denied");
  assert.deepEqual((await ipcMain.invoke("remoteSsh:list-statuses")).bindingSecurity, {
    strongStorage: false,
    storageBackend: "unavailable",
  });
  ipc.dispose();
});

test("remoteSsh clone recovery: list-statuses stops reading the identity, cleanup still verifies it", async () => {
  // Clone recovery clears every local authority field even though the remote
  // side may still hold an owner record from the source installation. The
  // passive page read follows the local evidence; cleanup must not.
  const ipcMain = mockIpcMain();
  const controller = actionBackedSettingsController([{
    ...readyProfile,
    managedDeployTargets: [ownedTarget()],
  }]);
  const RECOVERED_INSTALL_ID = "e".repeat(64);
  let identity = null;
  let identityCalls = 0;
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: controller,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow: mockBrowserWindow().BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    uninstallRemoteIntegrationsFn: async () => ({ ok: true }),
    getInstallationIdentity: async () => {
      identityCalls += 1;
      if (identity) return identity;
      const applied = await controller.applyCommand("remoteSsh.applyInstallationIdentity", {
        installId: RECOVERED_INSTALL_ID,
        cloneRecoveryRequired: true,
      });
      assert.equal(applied.status, "ok");
      identity = { installId: RECOVERED_INSTALL_ID, strongStorage: true, storageBackend: "kwallet6" };
      return identity;
    },
  });

  assert.deepEqual((await ipcMain.invoke("remoteSsh:list-statuses")).bindingSecurity, {
    strongStorage: true,
    storageBackend: "kwallet6",
  });
  assert.equal(identityCalls, 1);
  const recovered = controller.getSnapshot().remoteSsh;
  assert.equal(recovered.installId, RECOVERED_INSTALL_ID);
  assert.equal(recovered.profiles[0].routingNonce, undefined);
  assert.equal(recovered.profiles[0].lastDeployedAt, undefined);
  assert.equal(recovered.profiles[0].managedDeployTargets, undefined);

  assert.equal((await ipcMain.invoke("remoteSsh:list-statuses")).bindingSecurity, null);
  assert.equal(identityCalls, 1);

  await ipcMain.invoke("remoteSsh:cleanup", "p1");
  assert.ok(identityCalls > 1, "cleanup verifies the binding regardless of local evidence");
  ipc.dispose();
});

test("remoteSsh:list-statuses still reports binding security after a deploy whose stamp hit target drift", async () => {
  // On drift markDeployed records ownership of the target the deploy actually
  // ran against but does not stamp the edited profile (no lastDeployedAt), and
  // the identity transaction still commits. The post-deploy re-read in
  // Settings must get a real answer instead of null.
  const ipcMain = mockIpcMain();
  const controller = actionBackedSettingsController([freshlyAddedProfile()]);
  const { resolveRemoteRuntimeLayout } = require("../src/remote-ssh-layout");
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: controller,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow: mockBrowserWindow().BrowserWindow,
    getInstallationIdentity: async () => ({
      installId: TEST_INSTALL_ID,
      strongStorage: false,
      storageBackend: "plaintext",
    }),
    deployFn: async (options) => {
      for (const step of REMOTE_IDENTITY_STEP_NAMES) {
        await options.deps.onIdentityStep(step, { status: "done", evidence: "verified" });
      }
      // The user edits the target while the deploy is still running.
      const current = controller.getSnapshot().remoteSsh.profiles[0];
      const edited = await controller.applyCommand("remoteSsh.update", { ...current, host: "user@pi2" });
      assert.equal(edited.status, "ok", edited.message);
      return {
        ok: true,
        transactionReady: true,
        layout: resolveRemoteRuntimeLayout({ remoteHome: "/home/user" }),
        remoteNode: null,
      };
    },
  });

  assert.equal((await ipcMain.invoke("remoteSsh:list-statuses")).bindingSecurity, null);
  const deployed = await ipcMain.invoke("remoteSsh:deploy", "p1");
  assert.equal(deployed.status, "ok", deployed.message);
  assert.equal(deployed.warning, "target_drift");
  const profile = controller.getSnapshot().remoteSsh.profiles[0];
  assert.equal(profile.lastDeployedAt, undefined);
  assert.equal(profile.host, "user@pi2");
  assert.deepEqual((profile.managedDeployTargets || []).map((target) => target.host), ["user@pi"]);
  assert.equal(typeof profile.routingNonce, "string");
  assert.equal(profile.identityTxn && profile.identityTxn.phase, "committed");
  assert.deepEqual((await ipcMain.invoke("remoteSsh:list-statuses")).bindingSecurity, {
    strongStorage: false,
    storageBackend: "plaintext",
  });
  ipc.dispose();
});

test("remoteSsh:list-statuses primes safe cross-profile serialized conflicts", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const first = { ...readyProfile, id: "p1", host: "alias-one" };
  const second = { ...readyProfile, id: "p2", host: "alias-two", remoteForwardPort: 23334 };
  const coordinator = createRemoteSshTransportCoordinator({
    inspectEffectiveTransport: async (profile) => ({
      mode: "serialized",
      kind: "codespaces-stdio",
      key: "codespace:shared-list",
      fingerprint: `fp:${profile.host}`,
    }),
  });
  const owner = await coordinator.acquireConnection(first);
  const rt = mockRuntime();
  rt.listStatuses = () => coordinator.listSnapshots();
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([first, second]),
    remoteSshRuntime: rt,
    transportCoordinator: coordinator,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });

  const result = await ipcMain.invoke("remoteSsh:list-statuses");
  const conflict = result.statuses.find((status) => status.profileId === second.id);
  assert.ok(conflict);
  assert.equal(conflict.transportOwnerProfileId, first.id);
  assert.deepEqual(conflict.conflictingProfileIds, [first.id]);
  assert.equal(Object.hasOwn(conflict, "transportKey"), false);
  assert.equal(Object.hasOwn(conflict, "inspection"), false);
  coordinator.release(owner.context);
  ipc.dispose();
});

test("remoteSsh:status returns single profile state", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const rt = mockRuntime();
  rt.getProfileStatus = (id) => ({ profileId: id, status: "connecting" });
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController(),
    remoteSshRuntime: rt,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });
  const r = await ipcMain.invoke("remoteSsh:status", "p1");
  assert.equal(r.status, "ok");
  assert.equal(r.state.profileId, "p1");
  assert.equal(r.state.status, "connecting");
  ipc.dispose();
});

test("remoteSsh:status rejects missing profileId", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController(),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });
  const r = await ipcMain.invoke("remoteSsh:status", null);
  assert.equal(r.status, "error");
  ipc.dispose();
});

// ── connect / disconnect ──

test("remoteSsh:connect calls runtime.connect with the resolved profile", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const rt = mockRuntime();
  let connectArg = null;
  rt.connect = (p) => { connectArg = p; };
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([readyProfile]),
    remoteSshRuntime: rt,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });
  const r = await ipcMain.invoke("remoteSsh:connect", "p1");
  assert.equal(r.status, "ok");
  assert.equal(connectArg.id, "p1");
  ipc.dispose();
});

test("remoteSsh:connect waits for lazy identity verification before starting SSH", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const rt = mockRuntime();
  let resolveIdentity;
  let connects = 0;
  rt.connect = () => { connects += 1; };
  const identityPending = new Promise((resolve) => { resolveIdentity = resolve; });
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([readyProfile]),
    remoteSshRuntime: rt,
    BrowserWindow,
    getInstallationIdentity: () => identityPending,
  });

  const pending = ipcMain.invoke("remoteSsh:connect", readyProfile.id);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(connects, 0);
  resolveIdentity({ installId: TEST_INSTALL_ID });

  const result = await pending;
  assert.equal(result.status, "ok");
  assert.equal(connects, 1);
  ipc.dispose();
});

test("remoteSsh:connect fails closed when lazy identity verification mismatches prefs", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const rt = mockRuntime();
  let connects = 0;
  rt.connect = () => { connects += 1; };
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([readyProfile]),
    remoteSshRuntime: rt,
    BrowserWindow,
    getInstallationIdentity: async () => ({ installId: "b".repeat(64) }),
  });

  const result = await ipcMain.invoke("remoteSsh:connect", readyProfile.id);
  assert.equal(result.status, "error");
  assert.match(result.message, /unavailable or mismatched/);
  assert.equal(connects, 0);
  ipc.dispose();
});

test("remoteSsh:connect re-reads clone-recovered profile authority after lazy identity load", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const recoveredInstallId = "c".repeat(64);
  const settingsController = actionBackedSettingsController([readyProfile]);
  const rt = mockRuntime();
  let connects = 0;
  rt.connect = () => { connects += 1; };
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: rt,
    BrowserWindow,
    getInstallationIdentity: async () => {
      const recovered = await settingsController.applyCommand("remoteSsh.applyInstallationIdentity", {
        installId: recoveredInstallId,
        cloneRecoveryRequired: true,
      });
      assert.equal(recovered.status, "ok");
      return { installId: recoveredInstallId };
    },
  });

  const result = await ipcMain.invoke("remoteSsh:connect", readyProfile.id);
  assert.equal(result.status, "error");
  assert.equal(result.reason, "deployment_required");
  assert.equal(connects, 0);
  const recoveredProfile = settingsController.getSnapshot().remoteSsh.profiles[0];
  assert.equal(recoveredProfile.routingNonce, undefined);
  assert.equal(recoveredProfile.lastDeployedAt, undefined);
  ipc.dispose();
});

test("remoteSsh:connect 404 when profile not in snapshot", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });
  const r = await ipcMain.invoke("remoteSsh:connect", "ghost");
  assert.equal(r.status, "error");
  assert.match(r.message, /profile not found/);
  ipc.dispose();
});

test("serialized Deploy suspends the owned tunnel before mutation and resumes only the latest desired connection", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const settingsController = mockSettingsController([{ ...readyProfile, sshTransportMode: "auto" }]);
  const coordinator = serializedCoordinator();
  const events = [];
  const rt = managedMockRuntime(events);
  rt._coordinator = coordinator;
  registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: rt,
    transportCoordinator: coordinator,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    deployFn: async () => {
      events.push({ type: "deploy" });
      return {
        ok: true,
        remoteNode: { nodeBin: "/usr/bin/node", version: "20.1.0", source: "path" },
        layout: { remoteHome: "/home/user" },
      };
    },
  });

  assert.equal((await ipcMain.invoke("remoteSsh:connect", { profileId: "p1" })).status, "ok");
  const result = await ipcMain.invoke("remoteSsh:deploy", { profileId: "p1" });
  assert.equal(result.status, "ok");
  assert.deepEqual(events.map((event) => event.type), ["connect", "suspend", "deploy", "connect"]);
  assert.equal(events.find((event) => event.type === "suspend").options.closeIngress, false);
  assert.equal(coordinator.getIntent("p1").desiredConnected, true);

  const repairedAgain = await ipcMain.invoke("remoteSsh:deploy", { profileId: "p1" });
  assert.equal(repairedAgain.status, "ok", JSON.stringify(repairedAgain));
  assert.deepEqual(events.map((event) => event.type), [
    "connect", "suspend", "deploy", "connect",
    "suspend", "deploy", "connect",
  ]);
});

test("ordinary Deploy is per-profile single-flight before remote lock acquisition", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const coordinator = createRemoteSshTransportCoordinator({
    inspectEffectiveTransport: async () => ({
      mode: "parallel",
      kind: "standard",
      key: "parallel:ordinary",
      fingerprint: "fp:ordinary",
      effectiveHost: "ordinary",
      effectiveUser: "user",
      effectivePort: 22,
    }),
  });
  let finishDeploy;
  const pendingDeploy = new Promise((resolve) => { finishDeploy = resolve; });
  let deployCalls = 0;
  registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([readyProfile]),
    remoteSshRuntime: mockRuntime(),
    transportCoordinator: coordinator,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    deployFn: async () => {
      deployCalls += 1;
      return pendingDeploy;
    },
  });

  const first = ipcMain.invoke("remoteSsh:deploy", { profileId: readyProfile.id });
  for (let i = 0; i < 8 && deployCalls === 0; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  const second = await ipcMain.invoke("remoteSsh:deploy", { profileId: readyProfile.id });
  assert.equal(second.status, "error");
  assert.equal(second.reason, "transport_operation_busy");
  assert.equal(second.operation, "deploy");
  assert.equal(deployCalls, 1);

  finishDeploy({
    ok: true,
    remoteNode: { nodeBin: "/usr/bin/node", version: "20.1.0", source: "path" },
    layout: { remoteHome: "/home/user" },
  });
  assert.equal((await first).status, "ok");
});

test("Disconnect during serialized Deploy records intent without invalidating the active mutation", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow, sentMessages } = mockBrowserWindow();
  const settingsController = mockSettingsController([readyProfile]);
  const coordinator = serializedCoordinator();
  const events = [];
  const rt = managedMockRuntime(events);
  rt._coordinator = coordinator;
  let finishDeploy;
  const deployResult = new Promise((resolve) => { finishDeploy = resolve; });
  registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: rt,
    transportCoordinator: coordinator,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    deployFn: async () => {
      events.push({ type: "deploy" });
      return deployResult;
    },
  });

  await ipcMain.invoke("remoteSsh:connect", { profileId: "p1" });
  const deploying = ipcMain.invoke("remoteSsh:deploy", { profileId: "p1" });
  for (let i = 0; i < 8 && !events.some((event) => event.type === "deploy"); i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  const disconnect = await ipcMain.invoke("remoteSsh:disconnect", { profileId: "p1" });
  assert.equal(disconnect.status, "ok");
  assert.equal(disconnect.disconnectPending, true);
  assert.equal(disconnect.state.transportDesiredConnected, false);
  assert.equal(coordinator.getIntent("p1").desiredConnected, false);
  assert.ok(sentMessages.some(({ channel, payload }) => (
    channel === "remoteSsh:status-changed"
      && payload.profileId === "p1"
      && payload.transportDesiredConnected === false
  )));
  finishDeploy({
    ok: true,
    remoteNode: { nodeBin: "/usr/bin/node", version: "20.1.0", source: "path" },
    layout: { remoteHome: "/home/user" },
  });
  assert.equal((await deploying).status, "ok");
  assert.deepEqual(events.map((event) => event.type), ["connect", "suspend", "deploy", "finalize"]);
});

test("Disconnect during Deploy stops the configured remote Codex monitor before finalizing", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const profile = { ...readyProfile, autoStartCodexMonitor: true };
  const coordinator = serializedCoordinator();
  const events = [];
  const rt = managedMockRuntime(events);
  rt._coordinator = coordinator;
  let finishDeploy;
  const deployResult = new Promise((resolve) => { finishDeploy = resolve; });
  registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([profile]),
    remoteSshRuntime: rt,
    transportCoordinator: coordinator,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    deployFn: async () => {
      events.push({ type: "deploy" });
      return deployResult;
    },
    stopCodexMonitorFn: async () => {
      events.push({ type: "monitor-stop" });
      return { ok: true };
    },
  });

  await ipcMain.invoke("remoteSsh:connect", { profileId: profile.id });
  const deploying = ipcMain.invoke("remoteSsh:deploy", { profileId: profile.id });
  for (let i = 0; i < 8 && !events.some((event) => event.type === "deploy"); i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  const disconnect = await ipcMain.invoke("remoteSsh:disconnect", { profileId: profile.id });
  assert.equal(disconnect.disconnectPending, true);
  finishDeploy({
    ok: true,
    remoteNode: { nodeBin: "/usr/bin/node", version: "20.1.0", source: "path" },
    layout: { remoteHome: "/home/user" },
  });
  assert.equal((await deploying).status, "ok");
  assert.deepEqual(events.map((event) => event.type), [
    "connect", "suspend", "deploy", "monitor-stop", "finalize",
  ]);
});

test("Disconnect during Deploy never stops a monitor after the effective transport drifts", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const profile = { ...readyProfile, autoStartCodexMonitor: true };
  let inspections = 0;
  const coordinator = createRemoteSshTransportCoordinator({
    inspectEffectiveTransport: async () => {
      inspections += 1;
      return {
        mode: "serialized",
        kind: "codespaces-stdio",
        key: inspections >= 4 ? "codespace:changed" : "codespace:original",
        fingerprint: `fp:${inspections}`,
      };
    },
  });
  const events = [];
  const rt = managedMockRuntime(events);
  rt._coordinator = coordinator;
  let finishDeploy;
  const deployResult = new Promise((resolve) => { finishDeploy = resolve; });
  let monitorStops = 0;
  registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([profile]),
    remoteSshRuntime: rt,
    transportCoordinator: coordinator,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    deployFn: async () => {
      events.push({ type: "deploy" });
      return deployResult;
    },
    stopCodexMonitorFn: async () => {
      monitorStops += 1;
      return { ok: true };
    },
  });

  await ipcMain.invoke("remoteSsh:connect", { profileId: profile.id });
  const deploying = ipcMain.invoke("remoteSsh:deploy", { profileId: profile.id });
  for (let i = 0; i < 8 && !events.some((event) => event.type === "deploy"); i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  await ipcMain.invoke("remoteSsh:disconnect", { profileId: profile.id });
  finishDeploy({
    ok: true,
    remoteNode: { nodeBin: "/usr/bin/node", version: "20.1.0", source: "path" },
    layout: { remoteHome: "/home/user" },
  });
  const result = await deploying;

  assert.equal(result.status, "ok");
  assert.equal(monitorStops, 0, "the original reservation must not mutate the newly resolved target");
  assert.equal(result.disconnectWarning.reason, "profile_changed");
  assert.deepEqual(events.map((event) => event.type), ["connect", "suspend", "deploy", "finalize"]);
});

test("post-drain effective transport drift aborts before identity rotation or remote mutation", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  let inspections = 0;
  const coordinator = createRemoteSshTransportCoordinator({
    inspectEffectiveTransport: async () => {
      inspections += 1;
      return {
        mode: "serialized",
        kind: "codespaces-stdio",
        key: inspections < 3 ? "codespace:a" : "codespace:b",
        fingerprint: `fp:${inspections}`,
      };
    },
  });
  const settingsController = mockSettingsController([readyProfile]);
  const events = [];
  const rt = managedMockRuntime(events);
  rt._coordinator = coordinator;
  await coordinator.acquireConnection(readyProfile);
  let deployCalls = 0;
  registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: rt,
    transportCoordinator: coordinator,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    deployFn: async () => {
      deployCalls += 1;
      return { ok: true };
    },
  });

  const result = await ipcMain.invoke("remoteSsh:deploy", { profileId: readyProfile.id });
  assert.equal(result.status, "error");
  assert.equal(result.reason, "profile_changed");
  assert.equal(deployCalls, 0);
  assert.equal(
    settingsController._commandCalls.some(({ action }) => action === "remoteSsh.beginIdentityRotation"),
    false,
  );
  assert.equal(events.some((event) => event.type === "connect"), false);
});

test("a live ordinary runtime blocks serialized Deploy and Connect admission after config drift", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const coordinator = serializedCoordinator();
  const rt = managedMockRuntime();
  rt._coordinator = coordinator;
  rt.getProfileTransportMode = () => "parallel";
  rt.getProfileStatus = (id) => ({ profileId: id, status: "connected" });
  let deployCalls = 0;
  let connectCalls = 0;
  rt.connect = () => { connectCalls += 1; };
  registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([readyProfile]),
    remoteSshRuntime: rt,
    transportCoordinator: coordinator,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    deployFn: async () => {
      deployCalls += 1;
      return { ok: true };
    },
  });

  const deploy = await ipcMain.invoke("remoteSsh:deploy", { profileId: readyProfile.id });
  assert.equal(deploy.status, "error");
  assert.equal(deploy.reason, "profile_changed");
  assert.equal(deployCalls, 0);
  assert.equal(coordinator.snapshotForProfile(readyProfile.id).transportPhase, "idle");

  const connect = await ipcMain.invoke("remoteSsh:connect", { profileId: readyProfile.id });
  assert.equal(connect.status, "error");
  assert.equal(connect.reason, "profile_changed");
  assert.equal(connectCalls, 0);
  assert.equal(coordinator.snapshotForProfile(readyProfile.id).transportPhase, "idle");
});

test("same Codespaces transport rejects a second profile Connect without storing connection intent", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const second = { ...readyProfile, id: "p2", label: "Other", host: "alias-two" };
  const settingsController = mockSettingsController([readyProfile, second]);
  const coordinator = serializedCoordinator();
  const rt = managedMockRuntime();
  rt._coordinator = coordinator;
  registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: rt,
    transportCoordinator: coordinator,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });

  assert.equal((await ipcMain.invoke("remoteSsh:connect", { profileId: "p1" })).status, "ok");
  const busy = await ipcMain.invoke("remoteSsh:connect", { profileId: "p2" });
  assert.equal(busy.status, "error");
  assert.equal(busy.reason, "serialized_transport_busy");
  assert.equal(busy.ownerProfileId, "p1");
  assert.equal(busy.operation, "connect");
  assert.deepEqual(coordinator.getIntent("p2"), { desiredConnected: false, intentGeneration: 0 });
});

test("interactive terminal is blocked while a serialized Codespaces transport is owned", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const settingsController = mockSettingsController([readyProfile]);
  const coordinator = serializedCoordinator();
  const rt = managedMockRuntime();
  rt._coordinator = coordinator;
  const terminal = makeSucceedingSpawn();
  registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: rt,
    transportCoordinator: coordinator,
    BrowserWindow,
    platform: "win32",
    execFile: (cmd, args, opts, callback) => {
      terminal.calls.push({ cmd, args, opts });
      callback(null);
    },
    spawn: terminal.spawn,
  });

  await ipcMain.invoke("remoteSsh:connect", { profileId: "p1" });
  for (const channel of ["remoteSsh:authenticate", "remoteSsh:open-terminal"]) {
    const result = await ipcMain.invoke(channel, { profileId: "p1" });
    assert.equal(result.status, "error");
    assert.equal(result.reason, "serialized_transport_busy");
  }
  assert.equal(terminal.calls.length, 0);
});

test("interactive terminal stays blocked after a live serialized target drifts to parallel", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  let inspections = 0;
  const coordinator = createRemoteSshTransportCoordinator({
    inspectEffectiveTransport: async () => {
      inspections += 1;
      return inspections === 1
        ? {
            mode: "serialized",
            kind: "codespaces-stdio",
            key: "codespace:interactive-drift-ipc",
            fingerprint: "same-interactive-ipc-target",
          }
        : {
            mode: "parallel",
            kind: "standard",
            key: "parallel:interactive-drift-ipc",
            fingerprint: "same-interactive-ipc-target",
          };
    },
  });
  const rt = managedMockRuntime();
  rt._coordinator = coordinator;
  const terminal = makeSucceedingSpawn();
  registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([readyProfile]),
    remoteSshRuntime: rt,
    transportCoordinator: coordinator,
    BrowserWindow,
    platform: "win32",
    execFile: (cmd, args, opts, callback) => {
      terminal.calls.push({ cmd, args, opts });
      callback(null);
    },
    spawn: terminal.spawn,
  });

  assert.equal((await ipcMain.invoke("remoteSsh:connect", { profileId: readyProfile.id })).status, "ok");
  const result = await ipcMain.invoke("remoteSsh:open-terminal", { profileId: readyProfile.id });
  assert.equal(result.status, "error");
  assert.equal(result.reason, "profile_changed");
  assert.equal(terminal.calls.length, 0);
});

test("remoteSsh:connect returns a structured deployment_required error before runtime.connect", async () => {
  const cases = [
    ["deployment_stamp_missing", { ...baseProfile }],
    ["secure_layout_missing", { ...readyProfile, remoteHome: undefined }],
    ["secure_identity_missing", { ...readyProfile, routingNonce: undefined }],
  ];
  for (const [expectedDetail, profile] of cases) {
    const ipcMain = mockIpcMain();
    const { BrowserWindow } = mockBrowserWindow();
    const rt = mockRuntime();
    let connects = 0;
    let monitors = 0;
    rt.connect = () => { connects += 1; };
    const ipc = registerRemoteSshIpc({
      ipcMain,
      settingsController: mockSettingsController([{ ...profile, autoStartCodexMonitor: true }]),
      remoteSshRuntime: rt,
      BrowserWindow,
      spawn: makeSucceedingSpawn().spawn,
      startCodexMonitorFn: async () => { monitors += 1; },
    });

    const r = await ipcMain.invoke("remoteSsh:connect", "p1");
    assert.equal(r.status, "error");
    assert.equal(r.reason, "deployment_required");
    assert.equal(r.hint, "remoteSshErrDeploymentRequired");
    assert.equal(r.detail, expectedDetail);
    assert.equal(connects, 0);
    assert.equal(monitors, 0);
    ipc.dispose();
  }
});

test("settings remoteSsh updates refresh cached runtime profiles and stop removed states", async () => {
  const { createSettingsController } = require("../src/settings-controller");
  const prefs = require("../src/prefs");
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const refreshed = [];
  const disconnected = [];
  const rt = mockRuntime();
  rt.listStatuses = () => [{ profileId: "p1", status: "reconnecting" }];
  rt.refreshProfile = (profile) => {
    refreshed.push(profile);
    return true;
  };
  rt.disconnect = (profileId) => {
    disconnected.push(profileId);
    return { profileId, status: "idle" };
  };
  const controller = createSettingsController({
    loadResult: {
      snapshot: {
        ...prefs.getDefaults(),
        remoteSsh: {
          installId: TEST_INSTALL_ID,
          profiles: [{ ...readyProfile }],
        },
      },
      locked: false,
    },
  });
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: controller,
    remoteSshRuntime: rt,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });

  const updated = await controller.applyCommand("remoteSsh.update", {
    ...baseProfile,
    remoteForwardPort: 23334,
  });
  assert.equal(updated.status, "ok");
  assert.equal(refreshed.length, 1);
  assert.equal(refreshed[0].remoteForwardPort, 23334);
  assert.equal(refreshed[0].lastDeployedAt, undefined,
    "the queued runtime must see that the edited target requires deployment");
  assert.deepEqual(disconnected, []);

  const deleted = await controller.applyCommand("remoteSsh.delete", "p1");
  assert.equal(deleted.status, "ok");
  assert.deepEqual(disconnected, ["p1"]);

  ipc.dispose();
  controller.dispose();
});

// ── connect-on-launch sweep ──

test("connectOnLaunchProfiles does not load identity when no profile opted in", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  let identityLoads = 0;
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([
      { ...readyProfile, id: "p1", connectOnLaunch: false },
    ]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    getInstallationIdentity: async () => {
      identityLoads += 1;
      return { installId: TEST_INSTALL_ID };
    },
  });

  assert.deepEqual(await ipc.connectOnLaunchProfiles(), []);
  assert.equal(identityLoads, 0);
  ipc.dispose();
});

test("connectOnLaunchProfiles attempts denied identity only once for several profiles", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const rt = mockRuntime();
  let identityLoads = 0;
  let connects = 0;
  rt.connect = () => { connects += 1; };
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([
      { ...readyProfile, id: "p1", connectOnLaunch: true },
      { ...readyProfile, id: "p2", connectOnLaunch: true },
    ]),
    remoteSshRuntime: rt,
    BrowserWindow,
    getInstallationIdentity: async () => {
      identityLoads += 1;
      throw new Error("keychain denied");
    },
  });

  assert.deepEqual(await ipc.connectOnLaunchProfiles(), []);
  assert.equal(identityLoads, 1);
  assert.equal(connects, 0);
  ipc.dispose();
});

test("connectOnLaunchProfiles re-reads launch intent after lazy identity load", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  let profile = { ...readyProfile, connectOnLaunch: true };
  const settingsController = {
    getSnapshot: () => ({
      remoteSsh: { installId: TEST_INSTALL_ID, profiles: [profile] },
    }),
  };
  const rt = mockRuntime();
  let connects = 0;
  rt.connect = () => { connects += 1; };
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: rt,
    BrowserWindow,
    getInstallationIdentity: async () => {
      profile = { ...profile, connectOnLaunch: false };
      return { installId: TEST_INSTALL_ID };
    },
  });

  assert.deepEqual(await ipc.connectOnLaunchProfiles(), []);
  assert.equal(connects, 0);
  ipc.dispose();
});

test("connectOnLaunchProfiles connects only flagged profiles", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const rt = mockRuntime();
  const connected = [];
  rt.connect = (p) => { connected.push(p.id); };
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([
      { ...readyProfile, id: "p1", connectOnLaunch: true },
      { ...readyProfile, id: "p2", connectOnLaunch: false },
      { ...readyProfile, id: "p3", connectOnLaunch: true },
    ]),
    remoteSshRuntime: rt,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });
  const started = await ipc.connectOnLaunchProfiles();
  assert.deepEqual(started, ["p1", "p3"]);
  assert.deepEqual(connected, ["p1", "p3"]);
  ipc.dispose();
});

test("connectOnLaunchProfiles keeps going when one connect throws", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const rt = mockRuntime();
  const connected = [];
  rt.connect = (p) => {
    if (p.id === "p1") throw new Error("boom");
    connected.push(p.id);
  };
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([
      { ...readyProfile, id: "p1", connectOnLaunch: true },
      { ...readyProfile, id: "p2", connectOnLaunch: true },
    ]),
    remoteSshRuntime: rt,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });
  const started = await ipc.connectOnLaunchProfiles();
  assert.deepEqual(started, ["p2"]);
  assert.deepEqual(connected, ["p2"]);
  ipc.dispose();
});

test("connectOnLaunchProfiles skips profiles that require deployment", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const rt = mockRuntime();
  let connects = 0;
  let monitors = 0;
  rt.connect = () => { connects += 1; };
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([{
      ...baseProfile,
      connectOnLaunch: true,
      autoStartCodexMonitor: true,
    }]),
    remoteSshRuntime: rt,
    BrowserWindow,
    startCodexMonitorFn: async () => { monitors += 1; },
  });

  assert.deepEqual(await ipc.connectOnLaunchProfiles(), []);
  assert.equal(connects, 0);
  assert.equal(monitors, 0);
  ipc.dispose();
});

test("connectOnLaunchProfiles does not load identity when no flagged profile can connect", async () => {
  const cases = {
    "never deployed": [{ ...baseProfile, connectOnLaunch: true }],
    "deployed without a routing nonce": [{ ...readyProfile, routingNonce: undefined, connectOnLaunch: true }],
    "isolated runtime not active": [{
      ...readyProfile,
      runtimeMode: "profile-isolated",
      runtimeKey: "runtime_a",
      isolatedActive: false,
      connectOnLaunch: true,
    }],
    "ready profile is not flagged": [
      { ...baseProfile, id: "p1", connectOnLaunch: true },
      { ...readyProfile, id: "p2", connectOnLaunch: false },
    ],
    "two flagged profiles, neither deployed": [
      { ...baseProfile, id: "p1", connectOnLaunch: true },
      { ...baseProfile, id: "p2", connectOnLaunch: true },
    ],
  };
  for (const [name, profiles] of Object.entries(cases)) {
    const ipcMain = mockIpcMain();
    const { BrowserWindow } = mockBrowserWindow();
    const rt = mockRuntime();
    const logs = [];
    let identityLoads = 0;
    let connects = 0;
    rt.connect = () => { connects += 1; };
    const settingsController = mockSettingsController(profiles);
    const ipc = registerRemoteSshIpc({
      ipcMain,
      settingsController,
      remoteSshRuntime: rt,
      BrowserWindow,
      enableProfileIsolation: true,
      log: (...args) => logs.push(args.join(" ")),
      getInstallationIdentity: async () => {
        identityLoads += 1;
        return { installId: TEST_INSTALL_ID };
      },
    });

    assert.deepEqual(await ipc.connectOnLaunchProfiles(), [], name);
    assert.equal(identityLoads, 0, name);
    assert.equal(connects, 0, name);
    for (const { id } of profiles.filter((profile) => profile.connectOnLaunch)) {
      assert.equal(logs.filter((line) => line.startsWith(`connect-on-launch failed for ${id} `)).length, 1, `${name}: ${id}`);
    }
    // Read back from the controller: it holds its own copy of the profiles.
    assert.deepEqual(settingsController.getSnapshot().remoteSsh.profiles, profiles, name);
    assert.deepEqual(settingsController._commandCalls, [], name);
    ipc.dispose();
  }
});

test("connectOnLaunchProfiles connects a ready profile listed after a blocked one", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const rt = mockRuntime();
  const connected = [];
  rt.connect = (p) => { connected.push(p.id); };
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([
      { ...baseProfile, id: "p1", connectOnLaunch: true },
      { ...readyProfile, id: "p2", connectOnLaunch: true },
    ]),
    remoteSshRuntime: rt,
    BrowserWindow,
  });

  assert.deepEqual(await ipc.connectOnLaunchProfiles(), ["p2"]);
  assert.deepEqual(connected, ["p2"]);
  ipc.dispose();
});

// Without a logger these handlers fail silently, so launch-time problems leave no trace.
test("main gives Remote SSH IPC a logger", () => {
  const mainSource = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
  assert.match(mainSource, /const remoteSshLog = [^;]*formatRemoteSshLog\(args\)/);
  assert.match(mainSource, /registerRemoteSshIpc\(\{[^}]*\n\s*log:\s*remoteSshLog\b/);
});

test("connectOnLaunchProfiles still says to deploy first when it skips the identity", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const logs = [];
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([{ ...baseProfile, connectOnLaunch: true }]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    log: (...args) => logs.push(args.join(" ")),
  });

  await ipc.connectOnLaunchProfiles();
  assert.ok(logs.some((line) => /Deploy or repair hooks before connecting/.test(line)), logs.join("\n"));

  const manual = await ipcMain.invoke("remoteSsh:connect", "p1");
  assert.equal(manual.status, "error");
  assert.equal(manual.reason, "deployment_required");
  ipc.dispose();
});

test("connectOnLaunchProfiles rechecks every flagged profile after the identity load", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  // p1 is ready and p2 is not until the identity load; clone recovery then
  // revokes p1 while p2 finishes deploying.
  let profiles = [
    { ...readyProfile, id: "p1", connectOnLaunch: true },
    { ...baseProfile, id: "p2", connectOnLaunch: true },
  ];
  const rt = mockRuntime();
  const connected = [];
  rt.connect = (p) => { connected.push(p.id); };
  let identityLoads = 0;
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: {
      getSnapshot: () => ({ remoteSsh: { installId: TEST_INSTALL_ID, profiles } }),
    },
    remoteSshRuntime: rt,
    BrowserWindow,
    getInstallationIdentity: async () => {
      identityLoads += 1;
      if (identityLoads === 1) {
        profiles = [
          { ...baseProfile, id: "p1", connectOnLaunch: true },
          { ...readyProfile, id: "p2", connectOnLaunch: true },
        ];
      }
      return { installId: TEST_INSTALL_ID };
    },
  });

  assert.deepEqual(await ipc.connectOnLaunchProfiles(), ["p2"]);
  assert.deepEqual(connected, ["p2"]);
  assert.ok(identityLoads >= 1);
  ipc.dispose();
});

test("remoteSsh:disconnect requires profileId", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController(),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });
  const r = await ipcMain.invoke("remoteSsh:disconnect", null);
  assert.equal(r.status, "error");
  ipc.dispose();
});

test("remoteSsh:disconnect calls runtime.disconnect with id", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const rt = mockRuntime();
  let disconnectId = null;
  rt.disconnect = (id) => { disconnectId = id; return { profileId: id, status: "idle" }; };
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([baseProfile]),
    remoteSshRuntime: rt,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });
  await ipcMain.invoke("remoteSsh:disconnect", "p1");
  assert.equal(disconnectId, "p1");
  ipc.dispose();
});

test("ordinary connected Disconnect bypasses fresh transport inspection", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const rt = mockRuntime();
  let disconnectId = null;
  rt.getProfileTransportMode = () => "parallel";
  rt.disconnect = (id) => { disconnectId = id; return { profileId: id, status: "idle" }; };
  let inspections = 0;
  const coordinator = createRemoteSshTransportCoordinator({
    inspectEffectiveTransport: async () => {
      inspections += 1;
      return { mode: "unknown", kind: "inspection-failed", key: null, message: "bad config" };
    },
  });
  registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([baseProfile]),
    remoteSshRuntime: rt,
    transportCoordinator: coordinator,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });

  const result = await ipcMain.invoke("remoteSsh:disconnect", { profileId: "p1" });
  assert.equal(result.status, "ok");
  assert.equal(disconnectId, "p1");
  assert.equal(inspections, 0);
  assert.equal(coordinator._slots.size, 0);
});

test("ordinary Disconnect remains a local safety valve when installation binding is unavailable", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const rt = mockRuntime();
  let disconnectId = null;
  let monitorStops = 0;
  rt.getProfileTransportMode = () => "parallel";
  rt.disconnect = (id) => { disconnectId = id; return { profileId: id, status: "idle" }; };
  registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([{
      ...readyProfile,
      autoStartCodexMonitor: true,
    }]),
    remoteSshRuntime: rt,
    transportCoordinator: serializedCoordinator(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    getInstallationIdentity: () => null,
    stopCodexMonitorFn: async () => {
      monitorStops += 1;
      return { ok: true };
    },
  });

  const result = await ipcMain.invoke("remoteSsh:disconnect", { profileId: "p1" });
  assert.equal(result.status, "ok");
  assert.equal(disconnectId, "p1");
  assert.equal(monitorStops, 0, "best-effort monitor cleanup must not gate local disconnect");
});

test("ordinary Disconnect never bypasses a serialized target owner for monitor cleanup", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const effective = {
    effectiveHost: "ssh.codespaces.example",
    effectiveUser: "codespace",
    effectivePort: 22,
  };
  const coordinator = createRemoteSshTransportCoordinator({
    inspectEffectiveTransport: async () => ({
      mode: "serialized",
      kind: "codespaces-stdio",
      key: "codespace:occupied",
      fingerprint: "fp:occupied",
      ...effective,
    }),
  });
  const owner = { ...readyProfile, id: "p2", host: "occupied-alias" };
  const ownerConnection = await coordinator.acquireConnection(owner);
  assert.equal(ownerConnection.ok, true);

  const rt = mockRuntime();
  let disconnectId = null;
  let monitorStops = 0;
  rt.getProfileTransportMode = () => "parallel";
  rt.getProfileTransportInspection = () => ({
    mode: "parallel",
    kind: "standard",
    key: "parallel:previous",
    ...effective,
  });
  rt.disconnect = (id) => { disconnectId = id; return { profileId: id, status: "idle" }; };
  registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([{
      ...readyProfile,
      autoStartCodexMonitor: true,
    }]),
    remoteSshRuntime: rt,
    transportCoordinator: coordinator,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    stopCodexMonitorFn: async () => {
      monitorStops += 1;
      return { ok: true };
    },
  });

  const result = await ipcMain.invoke("remoteSsh:disconnect", { profileId: "p1" });
  assert.equal(result.status, "ok");
  assert.equal(result.warning.reason, "profile_changed");
  assert.equal(disconnectId, "p1");
  assert.equal(monitorStops, 0);
  assert.equal(coordinator.snapshotForProfile("p2").transportOwnerProfileId, "p2");
});

test("a new Connect supersedes deferred ordinary Disconnect monitor cleanup", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const oldInspection = deferred();
  let inspectionCalls = 0;
  const effective = {
    mode: "parallel",
    kind: "standard",
    key: "parallel:same",
    fingerprint: "effective:same",
    effectiveHost: "pi",
    effectiveUser: "user",
    effectivePort: 22,
  };
  const coordinator = createRemoteSshTransportCoordinator({
    inspectEffectiveTransport: async () => {
      inspectionCalls += 1;
      return inspectionCalls === 1 ? oldInspection.promise : effective;
    },
  });
  const rt = mockRuntime();
  let disconnects = 0;
  let connects = 0;
  let monitorStarts = 0;
  let monitorStops = 0;
  rt.getProfileTransportMode = () => "parallel";
  rt.getProfileTransportInspection = () => effective;
  rt.disconnect = (id) => {
    disconnects += 1;
    return { profileId: id, status: "idle" };
  };
  rt.connect = () => { connects += 1; };
  registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([{ ...readyProfile, autoStartCodexMonitor: true }]),
    remoteSshRuntime: rt,
    transportCoordinator: coordinator,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    startCodexMonitorFn: async () => { monitorStarts += 1; return { ok: true }; },
    stopCodexMonitorFn: async () => { monitorStops += 1; return { ok: true }; },
  });

  const disconnecting = ipcMain.invoke("remoteSsh:disconnect", { profileId: readyProfile.id });
  await Promise.resolve();
  assert.equal(disconnects, 1, "the local tunnel closes before optional monitor cleanup");
  const connecting = ipcMain.invoke("remoteSsh:connect", { profileId: readyProfile.id });
  oldInspection.resolve(effective);
  const [disconnectResult, connectResult] = await Promise.all([disconnecting, connecting]);

  assert.equal(disconnectResult.status, "ok");
  assert.equal(connectResult.status, "ok");
  assert.equal(connects, 1);
  assert.equal(monitorStarts, 1);
  assert.equal(monitorStops, 0, "the superseded Disconnect must not stop the new monitor");
});

test("a quick new Connect waits for an already-started ordinary monitor stop", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const stopDeferred = deferred();
  const effective = {
    mode: "parallel",
    kind: "standard",
    key: "parallel:ordered-monitor",
    fingerprint: "effective:ordered-monitor",
    effectiveHost: "pi",
    effectiveUser: "user",
    effectivePort: 22,
  };
  const coordinator = createRemoteSshTransportCoordinator({
    inspectEffectiveTransport: async () => effective,
  });
  const rt = mockRuntime();
  let connects = 0;
  let monitorStarts = 0;
  let monitorStops = 0;
  rt.getProfileTransportMode = () => "parallel";
  rt.getProfileTransportInspection = () => effective;
  rt.connect = () => { connects += 1; };
  registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([{ ...readyProfile, autoStartCodexMonitor: true }]),
    remoteSshRuntime: rt,
    transportCoordinator: coordinator,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    startCodexMonitorFn: async () => { monitorStarts += 1; return { ok: true }; },
    stopCodexMonitorFn: async () => {
      monitorStops += 1;
      return stopDeferred.promise;
    },
  });

  const disconnecting = ipcMain.invoke("remoteSsh:disconnect", { profileId: readyProfile.id });
  for (let i = 0; i < 4 && monitorStops === 0; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(monitorStops, 1);

  const connecting = ipcMain.invoke("remoteSsh:connect", { profileId: readyProfile.id });
  await Promise.resolve();
  assert.equal(connects, 0);
  assert.equal(monitorStarts, 0, "monitor start must not overlap the older stop");

  stopDeferred.resolve({ ok: true });
  const [disconnectResult, connectResult] = await Promise.all([disconnecting, connecting]);
  assert.equal(disconnectResult.status, "ok");
  assert.equal(connectResult.status, "ok");
  assert.equal(connects, 1);
  assert.equal(monitorStarts, 1);
});

test("ordinary Disconnect waits for an in-flight monitor start before stopping it", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const startDeferred = deferred();
  const order = [];
  const effective = {
    mode: "parallel",
    kind: "standard",
    key: "parallel:start-stop",
    fingerprint: "effective:start-stop",
    effectiveHost: "pi",
    effectiveUser: "user",
    effectivePort: 22,
  };
  const coordinator = createRemoteSshTransportCoordinator({
    inspectEffectiveTransport: async () => effective,
  });
  const rt = mockRuntime();
  rt.getProfileTransportMode = () => "parallel";
  rt.getProfileTransportInspection = () => effective;
  registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([{ ...readyProfile, autoStartCodexMonitor: true }]),
    remoteSshRuntime: rt,
    transportCoordinator: coordinator,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    startCodexMonitorFn: async () => {
      order.push("start-begin");
      await startDeferred.promise;
      order.push("start-end");
      return { ok: true };
    },
    stopCodexMonitorFn: async () => {
      order.push("stop");
      return { ok: true };
    },
  });

  const connected = await ipcMain.invoke("remoteSsh:connect", { profileId: readyProfile.id });
  assert.equal(connected.status, "ok");
  for (let i = 0; i < 4 && order.length === 0; i += 1) await Promise.resolve();
  assert.deepEqual(order, ["start-begin"]);

  const disconnecting = ipcMain.invoke("remoteSsh:disconnect", { profileId: readyProfile.id });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["start-begin"], "stop cannot overlap an unfinished start");
  startDeferred.resolve();
  const disconnected = await disconnecting;
  assert.equal(disconnected.status, "ok");
  assert.deepEqual(order, ["start-begin", "start-end", "stop"]);
});

test("a deferred ordinary Connect cannot restore intent after a newer Disconnect", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const inspectionDeferred = deferred();
  const effective = {
    mode: "parallel",
    kind: "standard",
    key: "parallel:slow-connect",
    fingerprint: "effective:slow-connect",
    effectiveHost: "pi",
    effectiveUser: "user",
    effectivePort: 22,
  };
  const coordinator = createRemoteSshTransportCoordinator({
    inspectEffectiveTransport: () => inspectionDeferred.promise,
  });
  const rt = mockRuntime();
  let connects = 0;
  let disconnects = 0;
  rt.getProfileTransportMode = () => "parallel";
  rt.connect = () => { connects += 1; };
  rt.disconnect = () => { disconnects += 1; return { profileId: readyProfile.id, status: "idle" }; };
  registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([readyProfile]),
    remoteSshRuntime: rt,
    transportCoordinator: coordinator,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });

  const connecting = ipcMain.invoke("remoteSsh:connect", { profileId: readyProfile.id });
  await Promise.resolve();
  const disconnected = await ipcMain.invoke("remoteSsh:disconnect", { profileId: readyProfile.id });
  assert.equal(disconnected.status, "ok");
  inspectionDeferred.resolve(effective);
  const connectResult = await connecting;

  assert.equal(connectResult.status, "error");
  assert.equal(connectResult.reason, "transport_operation_busy");
  assert.equal(connects, 0);
  assert.equal(disconnects, 1);
  assert.equal(coordinator.getIntent(readyProfile.id).desiredConnected, false);
});

test("rejected ordinary monitor queue tasks are handled and do not leave the queue stuck", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const effective = {
    mode: "parallel",
    kind: "standard",
    key: "parallel:rejected-monitor-task",
    fingerprint: "effective:rejected-monitor-task",
    effectiveHost: "pi",
    effectiveUser: "user",
    effectivePort: 22,
  };
  const coordinator = createRemoteSshTransportCoordinator({
    inspectEffectiveTransport: async () => effective,
  });
  const rt = mockRuntime();
  rt.getProfileTransportMode = () => "parallel";
  rt.getProfileTransportInspection = () => effective;
  let startCalls = 0;
  let stopCalls = 0;
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    registerRemoteSshIpc({
      ipcMain,
      settingsController: mockSettingsController([{ ...readyProfile, autoStartCodexMonitor: true }]),
      remoteSshRuntime: rt,
      transportCoordinator: coordinator,
      BrowserWindow,
      spawn: makeSucceedingSpawn().spawn,
      startCodexMonitorFn: async () => {
        startCalls += 1;
        throw new Error("start rejected");
      },
      stopCodexMonitorFn: async () => {
        stopCalls += 1;
        throw new Error("stop rejected");
      },
    });
    assert.equal((await ipcMain.invoke("remoteSsh:connect", { profileId: readyProfile.id })).status, "ok");
    await new Promise((resolve) => setImmediate(resolve));
    const disconnected = await ipcMain.invoke("remoteSsh:disconnect", { profileId: readyProfile.id });
    assert.equal(disconnected.status, "ok");
    assert.equal(disconnected.warning.reason, "monitor_stop_skipped");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await ipcMain.invoke("remoteSsh:connect", { profileId: readyProfile.id })).status, "ok");
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.equal(startCalls, 2, "a rejected start must not leave the queue occupied");
  assert.equal(stopCalls, 1);
  assert.deepEqual(unhandled, []);
});

test("serialized Disconnect drains the owned target but skips monitor mutation after config drift", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const profile = { ...readyProfile, autoStartCodexMonitor: true };
  let inspections = 0;
  const coordinator = createRemoteSshTransportCoordinator({
    inspectEffectiveTransport: async () => ({
      mode: "serialized",
      kind: "codespaces-stdio",
      key: inspections++ === 0 ? "codespace:a" : "codespace:b",
      fingerprint: `fp:${inspections}`,
    }),
  });
  await coordinator.acquireConnection(profile);
  const events = [];
  const rt = managedMockRuntime(events);
  rt._coordinator = coordinator;
  let stopCalls = 0;
  registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([profile]),
    remoteSshRuntime: rt,
    transportCoordinator: coordinator,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    stopCodexMonitorFn: async () => {
      stopCalls += 1;
      return { ok: true };
    },
  });

  const result = await ipcMain.invoke("remoteSsh:disconnect", { profileId: profile.id });
  assert.equal(result.status, "ok");
  assert.equal(result.warning.reason, "profile_changed");
  assert.equal(stopCalls, 0);
  assert.deepEqual(events.map((event) => event.type), ["suspend", "finalize"]);
  assert.equal(coordinator.snapshotForProfile(profile.id).transportPhase, "idle");
});

test("Disconnect reports pre-lock quarantine as drain timeout, not manual lock recovery", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const timers = [];
  let child;
  const coordinator = createRemoteSshTransportCoordinator({
    inspectEffectiveTransport: async () => ({
      mode: "serialized",
      kind: "codespaces-stdio",
      key: "codespace:prelock-quarantine",
      fingerprint: "fp-prelock-quarantine",
    }),
    spawn: () => {
      child = new EventEmitter();
      child.stdin = { end() {} };
      child.kill = () => {};
      return child;
    },
    setTimeout: (fn) => { timers.push(fn); return fn; },
    clearTimeout: () => {},
  });
  const operation = await coordinator.acquireOperation(readyProfile, "deploy");
  operation.context.spawn({
    attemptToken: operation.context.attemptToken,
    role: "node-resolve",
    tool: "ssh",
    args: [],
  });
  const draining = coordinator.waitForDrain(operation.context, () => {});
  timers.shift()();
  await assert.rejects(draining, (err) => err && err.code === "transport_drain_timeout");
  registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([readyProfile]),
    remoteSshRuntime: mockRuntime(),
    transportCoordinator: coordinator,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });

  const result = await ipcMain.invoke("remoteSsh:disconnect", { profileId: readyProfile.id });
  assert.equal(result.status, "error");
  assert.equal(result.reason, "transport_drain_timeout");
  assert.equal(result.recoveryCode, undefined);
  child.emit("close", 0, null);
});

// ── Cleanup (profile deletion) ──

test("remoteSsh:cleanup disconnects and runs one ownership-gated uninstall transaction", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const rt = mockRuntime();
  let disconnectId = null;
  rt.disconnect = (id) => { disconnectId = id; return { profileId: id, status: "idle" }; };
  const uninstalled = [];
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([{
      ...baseProfile,
      managedDeployTargets: [ownedTarget()],
    }]),
    remoteSshRuntime: rt,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    uninstallRemoteIntegrationsFn: async ({ profile }) => { uninstalled.push(profile.id); return { ok: true }; },
  });

  const r = await ipcMain.invoke("remoteSsh:cleanup", "p1");

  assert.equal(r.status, "ok");
  assert.equal(r.uninstalled, true);
  assert.equal(disconnectId, "p1");
  assert.deepEqual(uninstalled, ["p1"]);
  ipc.dispose();
});

test("remoteSsh:cleanup stays ok when the remote uninstall fails (best-effort)", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([{
      ...baseProfile,
      managedDeployTargets: [ownedTarget()],
    }]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    stopCodexMonitorFn: async () => ({ ok: true }),
    uninstallRemoteIntegrationsFn: async () => { throw new Error("host unreachable"); },
  });

  const r = await ipcMain.invoke("remoteSsh:cleanup", "p1");

  assert.equal(r.status, "ok");
  assert.equal(r.uninstalled, false);
  ipc.dispose();
});

test("remoteSsh:cleanup reports the precise Hermes residual path to the delete dialog", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const detail = "/home/pi/.hermes/plugins/clawd-on-desk/foreign.txt: ownership conflict";
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([{ ...baseProfile, managedDeployTargets: [ownedTarget()] }]),
    remoteSshRuntime: mockRuntime(), BrowserWindow, spawn: makeSucceedingSpawn().spawn,
    uninstallRemoteIntegrationsFn: async () => ({ ok: false, reason: "hermes_cleanup_incomplete", stderr: detail }),
  });
  try {
    const result = await ipcMain.invoke("remoteSsh:cleanup", "p1");
    assert.equal(result.status, "ok");
    assert.equal(result.uninstalled, false);
    assert.equal(result.message, detail);
    assert.deepEqual(result.warnings, [detail]);
  } finally { ipc.dispose(); }
});

test("issue #1316: remoteSsh:cleanup shows the precise Codex residual reason", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const detail = "2 conflicting Codex hook entries remain in hooks.json";
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([{ ...baseProfile, managedDeployTargets: [ownedTarget()] }]),
    remoteSshRuntime: mockRuntime(), BrowserWindow, spawn: makeSucceedingSpawn().spawn,
    uninstallRemoteIntegrationsFn: async () => ({ ok: false, reason: "windows_codex_cleanup_incomplete", stderr: detail }),
  });
  try {
    const result = await ipcMain.invoke("remoteSsh:cleanup", "p1");
    assert.equal(result.status, "ok");
    assert.equal(result.uninstalled, false);
    assert.equal(result.message, detail);
    assert.deepEqual(result.warnings, [detail]);
  } finally { ipc.dispose(); }
});

test("remoteSsh:cleanup never mutates a never-deployed remote", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  let stopped = 0;
  let uninstalled = 0;
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([baseProfile]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    stopCodexMonitorFn: async () => { stopped += 1; return { ok: true }; },
    uninstallRemoteIntegrationsFn: async () => { uninstalled += 1; return { ok: true }; },
  });

  const r = await ipcMain.invoke("remoteSsh:cleanup", "p1");
  assert.equal(r.status, "ok");
  assert.equal(r.skipped, "not-owned");
  assert.equal(stopped, 0);
  assert.equal(uninstalled, 0);
  ipc.dispose();
});

test("remoteSsh:cleanup preserves a shared remote still owned by another profile", async () => {
  const target = ownedTarget();
  const sibling = {
    ...baseProfile,
    id: "p2",
    label: "Same Pi",
    managedDeployTargets: [{ ...target, deployedAt: 23456 }],
  };
  let uninstalled = 0;
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([
      { ...baseProfile, managedDeployTargets: [target] },
      sibling,
    ]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    uninstallRemoteIntegrationsFn: async () => { uninstalled += 1; return { ok: true }; },
  });

  const r = await ipcMain.invoke("remoteSsh:cleanup", "p1");
  assert.equal(r.status, "ok");
  assert.equal(r.skipped, "shared-owner");
  assert.equal(r.shared, 1);
  assert.equal(uninstalled, 0);
  ipc.dispose();
});

test("remoteSsh:cleanup treats different isolated runtime keys on one account as separate ownership domains", async () => {
  const targetA = ownedTarget({
    runtimeMode: "profile-isolated",
    runtimeKey: "runtime_a",
    remoteHome: "/home/shared",
  });
  const targetB = ownedTarget({
    profileId: "p2",
    runtimeMode: "profile-isolated",
    runtimeKey: "runtime_b",
    remoteHome: "/home/shared",
    deployedAt: 23456,
  });
  const cleaned = [];
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([
      {
        ...baseProfile,
        runtimeMode: "profile-isolated",
        runtimeKey: "runtime_a",
        layoutVersion: 1,
        managedDeployTargets: [targetA],
      },
      {
        ...baseProfile,
        id: "p2",
        label: "Same account, another isolated root",
        runtimeMode: "profile-isolated",
        runtimeKey: "runtime_b",
        layoutVersion: 1,
        managedDeployTargets: [targetB],
      },
    ]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    uninstallRemoteIntegrationsFn: async ({ profile }) => {
      cleaned.push(profile.runtimeKey);
      return { ok: true };
    },
  });

  const result = await ipcMain.invoke("remoteSsh:cleanup", "p1");
  assert.equal(result.status, "ok");
  assert.equal(result.attempted, 1);
  assert.equal(result.shared, 0);
  assert.deepEqual(cleaned, ["runtime_a"]);
  ipc.dispose();
});

test("remoteSsh:cleanup uses the deployed target after the profile was edited", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const cleanedHosts = [];
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([{
      ...baseProfile,
      host: "user@new-host",
      managedDeployTargets: [ownedTarget({ host: "user@old-host" })],
    }]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    stopCodexMonitorFn: async () => ({ ok: true }),
    uninstallRemoteIntegrationsFn: async ({ profile }) => {
      cleanedHosts.push(profile.host);
      return { ok: true };
    },
  });

  const r = await ipcMain.invoke("remoteSsh:cleanup", "p1");
  assert.equal(r.uninstalled, true);
  assert.deepEqual(cleanedHosts, ["user@old-host"]);
  ipc.dispose();
});

test("remoteSsh:cleanup errors on unknown profile", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController(),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });
  const r = await ipcMain.invoke("remoteSsh:cleanup", "nope");
  assert.equal(r.status, "error");
  ipc.dispose();
});

test("remoteSsh:cleanup rejects an active identity transaction before remote mutation", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  let disconnected = false;
  const runtime = mockRuntime();
  runtime.disconnect = () => { disconnected = true; };
  const profile = {
    ...baseProfile,
    runtimeMode: "account-default",
    runtimeKey: "account-default",
    layoutVersion: 1,
    managedDeployTargets: [ownedTarget()],
    identityTxn: {
      runtimeKey: "account-default",
      layoutVersion: 1,
      phase: "rotating",
      fromNonce: null,
      toNonce: "b".repeat(32),
      startedAt: 1,
      previousExpiresAt: 100,
      steps: {},
    },
  };
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([profile]),
    remoteSshRuntime: runtime,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });
  const result = await ipcMain.invoke("remoteSsh:cleanup", "p1");
  assert.equal(result.reason, "identity_transaction_in_progress");
  assert.equal(disconnected, false);
  ipc.dispose();
});

test("remoteSsh:cleanup never treats a copied deployment ledger as current-install authority", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  let uninstalled = 0;
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([{
      ...baseProfile,
      managedDeployTargets: [ownedTarget({ installId: "d".repeat(64) })],
    }]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    uninstallRemoteIntegrationsFn: async () => {
      uninstalled += 1;
      return { ok: true };
    },
  });

  const result = await ipcMain.invoke("remoteSsh:cleanup", "p1");
  assert.equal(result.status, "ok");
  assert.equal(result.uninstalled, false);
  assert.equal(result.attempted, 1);
  assert.equal(uninstalled, 0);
  ipc.dispose();
});

test("remoteSsh:force-revoke disconnects first, persists revocation, and refreshes runtime state", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const runtime = mockRuntime();
  const disconnected = [];
  const refreshed = [];
  runtime.disconnect = (id) => { disconnected.push(id); };
  runtime.refreshProfile = (profile) => { refreshed.push(profile); return true; };
  const controller = actionBackedSettingsController([{
    ...baseProfile,
    runtimeMode: "account-default",
    runtimeKey: "account-default",
    layoutVersion: 1,
    routingNonce: "b".repeat(32),
    previousNonce: "a".repeat(32),
    previousExpiresAt: Date.now() + 60_000,
    identityTxn: {
      runtimeKey: "account-default",
      layoutVersion: 1,
      phase: "rotating",
      fromNonce: "a".repeat(32),
      toNonce: "b".repeat(32),
      startedAt: 1,
      previousExpiresAt: Date.now() + 60_000,
      steps: {},
    },
  }]);
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: controller,
    remoteSshRuntime: runtime,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });
  const denied = await ipcMain.invoke("remoteSsh:force-revoke", {
    profileId: "p1",
    mode: "old",
    confirmed: false,
  });
  assert.equal(denied.status, "error");
  const result = await ipcMain.invoke("remoteSsh:force-revoke", {
    profileId: "p1",
    mode: "old",
    confirmed: true,
  });
  assert.equal(result.status, "ok");
  assert.deepEqual(disconnected, ["p1"]);
  assert.equal(refreshed.length, 1);
  assert.equal(refreshed[0].previousNonce, undefined);
  assert.equal(refreshed[0].identityTxn.fromNonce, null);
  ipc.dispose();
});

test("remoteSsh:force-revoke all commits through the real controller and drops both old generations", async () => {
  const { createSettingsController } = require("../src/settings-controller");
  const prefs = require("../src/prefs");
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const disconnected = [];
  const refreshed = [];
  const runtime = mockRuntime();
  runtime.disconnect = (id) => { disconnected.push(id); };
  runtime.refreshProfile = (profile) => { refreshed.push(profile); return true; };
  const controller = createSettingsController({
    loadResult: {
      snapshot: {
        ...prefs.getDefaults(),
        remoteSsh: {
          installId: TEST_INSTALL_ID,
          profiles: [{
            ...baseProfile,
            runtimeMode: "account-default",
            runtimeKey: "account-default",
            layoutVersion: 1,
            routingNonce: "b".repeat(32),
            previousNonce: "a".repeat(32),
            previousExpiresAt: Date.now() + 60_000,
          }],
        },
      },
      locked: false,
    },
  });
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: controller,
    remoteSshRuntime: runtime,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });

  const result = await ipcMain.invoke("remoteSsh:force-revoke", {
    profileId: "p1",
    mode: "all",
    confirmed: true,
  });
  const updated = controller.getSnapshot().remoteSsh.profiles[0];

  assert.equal(result.status, "ok");
  assert.deepEqual(disconnected, ["p1"]);
  assert.equal(refreshed.length, 1);
  assert.equal(updated.routingNonce, undefined);
  assert.equal(updated.previousNonce, undefined);
  assert.ok(updated.identityTxn.previousExpiresAt > updated.identityTxn.startedAt);
  assert.equal(refreshed[0].identityTxn.toNonce, updated.identityTxn.toNonce);
  ipc.dispose();
});

test("runtime mode switch cleans the owned old layout, bootstraps a fresh isolated root, then persists", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const settingsController = mockSettingsController([{
    ...baseProfile,
    runtimeMode: "account-default",
    runtimeKey: "account-default",
    layoutVersion: 1,
    managedDeployTargets: [ownedTarget()],
  }]);
  const runtime = mockRuntime();
  const disconnected = [];
  runtime.disconnect = (id) => {
    disconnected.push(id);
    return { profileId: id, status: "idle" };
  };
  const cleanups = [];
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: runtime,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    uninstallRemoteIntegrationsFn: async (options) => {
      cleanups.push(options.profile);
      return { ok: true };
    },
    bootstrapIsolatedRuntimeFn: async ({ runtimeKey }) => ({
      ok: true,
      layout: {
        runtimeRoot: `/home/user/.clawd/profiles/${runtimeKey}`,
      },
    }),
  });

  const result = await ipcMain.invoke("remoteSsh:set-runtime-mode", {
    profileId: "p1",
    runtimeMode: "profile-isolated",
    confirmed: true,
  });
  assert.equal(result.status, "ok");
  assert.match(result.runtimeKey, /^rt_[a-f0-9]{24}$/);
  assert.equal(result.runtimeRoot, `/home/user/.clawd/profiles/${result.runtimeKey}`);
  assert.deepEqual(disconnected, ["p1"]);
  assert.equal(cleanups.length, 1);
  assert.equal(cleanups[0].runtimeKey, "account-default");
  const switchCall = settingsController._commandCalls.find(
    (call) => call.action === "remoteSsh.switchRuntimeMode",
  );
  assert.deepEqual(switchCall.args, {
    id: "p1",
  });
  ipc.dispose();
});

test("runtime mode switch is confirmation-gated, transaction-gated, and single-flight", async () => {
  const profile = {
    ...baseProfile,
    runtimeMode: "account-default",
    runtimeKey: "account-default",
    layoutVersion: 1,
    managedDeployTargets: [ownedTarget()],
  };
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const settingsController = mockSettingsController([profile]);
  let finishBootstrap;
  const bootstrapStarted = new Promise((resolve) => {
    finishBootstrap = resolve;
  });
  let notifyStarted;
  const started = new Promise((resolve) => { notifyStarted = resolve; });
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    uninstallRemoteIntegrationsFn: async () => ({ ok: true }),
    bootstrapIsolatedRuntimeFn: async ({ runtimeKey }) => {
      notifyStarted();
      await bootstrapStarted;
      return {
        ok: true,
        layout: { runtimeRoot: `/home/user/.clawd/profiles/${runtimeKey}` },
      };
    },
  });

  const unconfirmed = await ipcMain.invoke("remoteSsh:set-runtime-mode", {
    profileId: "p1",
    runtimeMode: "profile-isolated",
    confirmed: false,
  });
  assert.equal(unconfirmed.status, "error");

  const firstPromise = ipcMain.invoke("remoteSsh:set-runtime-mode", {
    profileId: "p1",
    runtimeMode: "profile-isolated",
    confirmed: true,
  });
  await started;
  const concurrent = await ipcMain.invoke("remoteSsh:set-runtime-mode", {
    profileId: "p1",
    runtimeMode: "profile-isolated",
    confirmed: true,
  });
  assert.equal(concurrent.reason, "runtime_mode_switch_in_progress");
  finishBootstrap();
  assert.equal((await firstPromise).status, "ok");
  ipc.dispose();

  const txnIpcMain = mockIpcMain();
  const txnController = mockSettingsController([{
    ...profile,
    identityTxn: { phase: "rotating" },
  }]);
  const txnIpc = registerRemoteSshIpc({
    ipcMain: txnIpcMain,
    settingsController: txnController,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });
  const blocked = await txnIpcMain.invoke("remoteSsh:set-runtime-mode", {
    profileId: "p1",
    runtimeMode: "profile-isolated",
    confirmed: true,
  });
  assert.equal(blocked.status, "error");
  assert.match(blocked.message, /transaction/i);
  txnIpc.dispose();
});

test("runtime mode switch refuses to orphan an old layout without an ownership ledger", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  let bootstrapCalls = 0;
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([{
      ...baseProfile,
      runtimeMode: "account-default",
      runtimeKey: "account-default",
      layoutVersion: 1,
    }]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    bootstrapIsolatedRuntimeFn: async () => {
      bootstrapCalls += 1;
      return { ok: true };
    },
  });

  const result = await ipcMain.invoke("remoteSsh:set-runtime-mode", {
    profileId: "p1",
    runtimeMode: "profile-isolated",
    confirmed: true,
  });
  assert.equal(result.status, "error");
  assert.equal(result.reason, "old_layout_ownership_missing");
  assert.equal(bootstrapCalls, 0);
  ipc.dispose();
});

test("remoteSsh:cleanup stops after an unknown result and preserves recovery guidance", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  let attempts = 0;
  const first = ownedTarget({ host: "user@a-host" });
  const second = ownedTarget({ host: "user@z-host", runtimeKey: "second-runtime" });
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([{
      ...baseProfile,
      managedDeployTargets: [second, first],
    }]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    uninstallRemoteIntegrationsFn: async () => {
      attempts += 1;
      const err = new Error("remote mutation result is unknown");
      err.code = "transport_unknown_result";
      err.recoveryCode = "manual_lock_inspection_required";
      throw err;
    },
  });

  const result = await ipcMain.invoke("remoteSsh:cleanup", "p1");
  assert.equal(result.status, "error");
  assert.equal(result.reason, "transport_unknown_result");
  assert.equal(result.recoveryCode, "manual_lock_inspection_required");
  assert.equal(attempts, 1, "unknown cleanup must not continue to another target");
  ipc.dispose();
});

test("runtime-mode cleanup, finalize, and bootstrap errors redact transport diagnostics", async () => {
  const secretPath = "C:\\keys\\private-key";
  const diagnostic = `${secretPath} ghp_abcdefghijklmnopqrstuvwxyz Bearer supersecrettoken ProxyCommand gh cs ssh --stdio`;
  const target = ownedTarget({ identityFile: secretPath });
  const base = {
    ...baseProfile,
    identityFile: secretPath,
    runtimeMode: "account-default",
    runtimeKey: "account-default",
    layoutVersion: 1,
    managedDeployTargets: [target],
  };
  const cases = [
    {
      name: "cleanup",
      profile: base,
      overrides: {
        uninstallRemoteIntegrationsFn: async () => ({ ok: false, stderr: diagnostic }),
      },
    },
    {
      name: "finalize",
      profile: {
        ...base,
        runtimeModeTxn: {
          fromMode: "account-default",
          fromKey: "account-default",
          toMode: "profile-isolated",
          toKey: "rt_redaction",
          layoutVersion: 1,
          phase: "cleanup-done",
          startedAt: 1,
        },
      },
      overrides: {
        finalizeRetiredRemoteLayoutFn: async () => ({ ok: false, stderr: diagnostic }),
      },
    },
    {
      name: "bootstrap",
      profile: {
        ...base,
        runtimeModeTxn: {
          fromMode: "account-default",
          fromKey: "account-default",
          toMode: "profile-isolated",
          toKey: "rt_redaction",
          layoutVersion: 1,
          phase: "cleanup-done",
          startedAt: 1,
        },
      },
      overrides: {
        finalizeRetiredRemoteLayoutFn: async () => ({ ok: true }),
        bootstrapIsolatedRuntimeFn: async () => ({ ok: false, stderr: diagnostic }),
      },
    },
  ];

  for (const entry of cases) {
    const ipcMain = mockIpcMain();
    registerRemoteSshIpc({
      ipcMain,
      settingsController: mockSettingsController([entry.profile]),
      remoteSshRuntime: mockRuntime(),
      BrowserWindow: mockBrowserWindow().BrowserWindow,
      spawn: makeSucceedingSpawn().spawn,
      uninstallRemoteIntegrationsFn: async () => ({ ok: true }),
      finalizeRetiredRemoteLayoutFn: async () => ({ ok: true }),
      bootstrapIsolatedRuntimeFn: async () => ({ ok: true }),
      ...entry.overrides,
    });
    const result = await ipcMain.invoke("remoteSsh:set-runtime-mode", {
      profileId: "p1",
      runtimeMode: "profile-isolated",
      confirmed: true,
    });
    assert.equal(result.status, "error", entry.name);
    assert.doesNotMatch(result.message, /private-key|ghp_|supersecrettoken|gh cs ssh/i, entry.name);
  }
});

test("runtime mode switch resumes the same runtimeKey after bootstrap-to-prefs interruption", async () => {
  const target = ownedTarget();
  const profile = {
    ...baseProfile,
    runtimeMode: "account-default",
    runtimeKey: "account-default",
    layoutVersion: 1,
    managedDeployTargets: [target],
  };
  const settingsController = actionBackedSettingsController([profile], {
    failOnce: (action, args) =>
      action === "remoteSsh.advanceRuntimeModeSwitch"
      && args.phase === "bootstrap-done",
  });
  let cleanupCalls = 0;
  const bootstrapKeys = [];
  const common = {
    settingsController,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow: mockBrowserWindow().BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    uninstallRemoteIntegrationsFn: async ({ preserveIdentity }) => {
      cleanupCalls += 1;
      assert.equal(preserveIdentity, true);
      return { ok: true };
    },
    finalizeRetiredRemoteLayoutFn: async () => ({ ok: true }),
    bootstrapIsolatedRuntimeFn: async ({ runtimeKey }) => {
      bootstrapKeys.push(runtimeKey);
      return {
        ok: true,
        layout: { runtimeRoot: `/home/user/.clawd/profiles/${runtimeKey}` },
      };
    },
  };

  const firstIpcMain = mockIpcMain();
  const firstIpc = registerRemoteSshIpc({ ipcMain: firstIpcMain, ...common });
  const first = await firstIpcMain.invoke("remoteSsh:set-runtime-mode", {
    profileId: "p1",
    runtimeMode: "profile-isolated",
    confirmed: true,
  });
  assert.equal(first.status, "error");
  assert.match(first.message, /durable-write failure/i);
  const pending = settingsController.getSnapshot().remoteSsh.profiles[0].runtimeModeTxn;
  assert.equal(pending.phase, "cleanup-done");
  assert.match(pending.toKey, /^rt_[a-f0-9]{24}$/);
  firstIpc.dispose();

  const secondIpcMain = mockIpcMain();
  const secondIpc = registerRemoteSshIpc({ ipcMain: secondIpcMain, ...common });
  const second = await secondIpcMain.invoke("remoteSsh:set-runtime-mode", {
    profileId: "p1",
    runtimeMode: "profile-isolated",
    confirmed: true,
  });
  assert.equal(second.status, "ok");
  assert.deepEqual(bootstrapKeys, [pending.toKey, pending.toKey]);
  assert.equal(cleanupCalls, 1, "durably completed cleanup must not rerun");
  const switched = settingsController.getSnapshot().remoteSsh.profiles[0];
  assert.equal(switched.runtimeMode, "profile-isolated");
  assert.equal(switched.runtimeKey, pending.toKey);
  assert.equal(switched.runtimeModeTxn, undefined);
  assert.equal(
    settingsController._commandCalls.filter((call) =>
      call.action === "remoteSsh.beginRuntimeModeSwitch").length,
    1,
    "retry must resume instead of minting a second transaction",
  );
  secondIpc.dispose();
});

test("isolated to account-default cleanup never deletes the retained runtime root", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const target = ownedTarget({
    runtimeMode: "profile-isolated",
    runtimeKey: "rt_existing",
    remoteHome: "/home/user",
  });
  const settingsController = mockSettingsController([{
    ...baseProfile,
    runtimeMode: "profile-isolated",
    runtimeKey: "rt_existing",
    layoutVersion: 1,
    isolatedActive: true,
    managedDeployTargets: [target],
  }]);
  const seen = [];
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    uninstallRemoteIntegrationsFn: async ({ profile }) => {
      seen.push(profile);
      return { ok: true };
    },
    bootstrapIsolatedRuntimeFn: async () => {
      throw new Error("account-default switch must not bootstrap or delete an isolated root");
    },
  });
  const result = await ipcMain.invoke("remoteSsh:set-runtime-mode", {
    profileId: "p1",
    runtimeMode: "account-default",
    confirmed: true,
  });
  assert.equal(result.status, "ok");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].runtimeKey, "rt_existing");
  assert.equal(result.runtimeRoot, null);
  ipc.dispose();
});

test("profile isolation stays release-gated until the real SSH and CLI matrix is enabled", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const profile = {
    ...baseProfile,
    runtimeMode: "account-default",
    runtimeKey: "account-default",
    layoutVersion: 1,
  };
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([profile]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    enableProfileIsolation: false,
  });
  const statuses = await ipcMain.invoke("remoteSsh:list-statuses");
  assert.equal(statuses.profileIsolationAvailable, false);
  const result = await ipcMain.invoke("remoteSsh:set-runtime-mode", {
    profileId: profile.id,
    runtimeMode: "profile-isolated",
    confirmed: true,
  });
  assert.equal(result.status, "error");
  assert.equal(result.reason, "profile_isolation_validation_pending");
  ipc.dispose();

  const isolatedIpcMain = mockIpcMain();
  const isolatedRuntime = mockRuntime();
  let connects = 0;
  let deploys = 0;
  isolatedRuntime.connect = () => { connects += 1; };
  const isolated = {
    ...profile,
    runtimeMode: "profile-isolated",
    runtimeKey: "runtime_a",
    isolatedActive: true,
    connectOnLaunch: true,
  };
  const isolatedIpc = registerRemoteSshIpc({
    ipcMain: isolatedIpcMain,
    settingsController: mockSettingsController([isolated]),
    remoteSshRuntime: isolatedRuntime,
    BrowserWindow,
    enableProfileIsolation: false,
    deployFn: async () => {
      deploys += 1;
      return { ok: true };
    },
  });
  const connect = await isolatedIpcMain.invoke("remoteSsh:connect", isolated.id);
  assert.equal(connect.status, "error");
  assert.match(connect.message, /validation matrix/i);
  isolatedIpc.connectOnLaunchProfiles();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(connects, 0);
  const deploy = await isolatedIpcMain.invoke("remoteSsh:deploy", isolated.id);
  assert.equal(deploy.status, "error");
  assert.equal(deploy.reason, "profile_isolation_validation_pending");
  assert.equal(deploys, 0);
  isolatedIpc.dispose();
});

// ── Deploy stamp ──

test("remoteSsh:deploy fails before admission when lazy identity access is denied", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const settingsController = mockSettingsController([baseProfile]);
  let deploys = 0;
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    getInstallationIdentity: async () => { throw new Error("keychain denied"); },
    deployFn: async () => {
      deploys += 1;
      return { ok: true };
    },
  });

  const result = await ipcMain.invoke("remoteSsh:deploy", baseProfile.id);
  assert.equal(result.status, "error");
  assert.match(result.message, /keychain denied/);
  assert.equal(deploys, 0);
  assert.equal(
    settingsController._commandCalls.some((call) => call.action === "remoteSsh.beginIdentityRotation"),
    false,
  );
  ipc.dispose();
});

test("remoteSsh:deploy stamps via markDeployed (not full update) on success", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const settingsController = mockSettingsController([baseProfile]);
  const before = Date.now();
  let deployInstallId = null;
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    // Inject a fake deploy that just resolves ok — we're testing the
    // post-success commit, not the deploy steps themselves.
    deployFn: async ({ installId }) => {
      deployInstallId = installId;
      return {
        ok: true,
        remoteNode: {
          nodeBin: "/usr/local/bin/node",
          version: "v20.10.0",
          source: "path",
        },
      };
    },
  });
  const r = await ipcMain.invoke("remoteSsh:deploy", "p1");
  assert.equal(r.status, "ok");
  assert.equal(deployInstallId, TEST_INSTALL_ID);
  const markCall = settingsController._commandCalls.find((call) => call.action === "remoteSsh.markDeployed");
  assert.ok(markCall, "secure deploy must stamp with markDeployed before transaction commit");
  const markIndex = settingsController._commandCalls.findIndex(
    (call) => call.action === "remoteSsh.markDeployed"
  );
  const commitIndex = settingsController._commandCalls.findIndex(
    (call) => call.action === "remoteSsh.commitIdentityRotation"
  );
  assert.ok(markIndex >= 0 && commitIndex > markIndex,
    "deployment ownership must be durable before the identity transaction commits");
  assert.equal(settingsController._commandCalls.some((call) => call.action === "remoteSsh.update"), false);
  assert.equal(markCall.action, "remoteSsh.markDeployed",
    "deploy stamp must use markDeployed, not full-profile update");
  const args = markCall.args;
  assert.equal(args.id, "p1");
  assert.ok(Number.isFinite(args.deployedAt));
  assert.ok(args.deployedAt >= before);
  assert.ok(args.deployedAt <= Date.now());
  // expectedTarget fingerprint captured at deploy start.
  assert.ok(args.expectedTarget, "must pass expectedTarget for drift detection");
  assert.equal(args.expectedTarget.host, "user@pi");
  assert.equal(args.expectedTarget.remoteForwardPort, 23333);
  assert.equal(args.remoteNode.nodeBin, "/usr/local/bin/node");
  assert.equal(args.remoteNode.version, "v20.10.0");
  // The full profile snapshot must NOT be in the args — that would defeat
  // the lost-update fix.
  assert.equal(args.label, undefined,
    "markDeployed args must not carry full profile fields like label");
  ipc.dispose();
});

test("PR #1366 follow-up: deploy receives the selected profile without automatic transport dependencies", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const ipc = registerRemoteSshIpc({
    platform: "linux", ipcMain, BrowserWindow,
    settingsController: mockSettingsController([{ ...baseProfile, tunnelMode: "stdio" }]),
    remoteSshRuntime: mockRuntime(),
    deployFn: async ({ profile, deps }) => {
      assert.equal(profile.tunnelMode, "stdio");
      for (const key of ["activeTunnelMode", "enableTunnelProbe", "transportInspection"]) assert.equal(key in deps, false, key);
      return { ok: false, message: "captured" };
    },
  });
  await ipcMain.invoke("remoteSsh:deploy", "p1");
  ipc.dispose();
});

test("a real deploy reducer preserves installation binding so connect works without restart", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const settingsController = actionBackedSettingsController([{
    ...baseProfile,
    runtimeMode: "account-default",
    runtimeKey: "account-default",
    layoutVersion: 1,
  }]);
  const runtime = mockRuntime();
  let connects = 0;
  runtime.connect = () => { connects += 1; };
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: runtime,
    BrowserWindow,
    deployFn: async ({ deps }) => {
      for (const step of REMOTE_IDENTITY_STEP_NAMES) {
        await deps.onIdentityStep(step, { status: "done" });
      }
      return {
        ok: true,
        layout: { remoteHome: "/home/remote-user" },
      };
    },
  });

  const deployed = await ipcMain.invoke("remoteSsh:deploy", "p1");
  assert.equal(deployed.status, "ok");
  assert.equal(settingsController.getSnapshot().remoteSsh.installId, TEST_INSTALL_ID);
  const connected = await ipcMain.invoke("remoteSsh:connect", "p1");
  assert.equal(connected.status, "ok");
  assert.equal(connects, 1);
  ipc.dispose();
});

test("remoteSsh:deploy expectedTarget carries every deploy-target field (chainStatusline false-drift regression)", async () => {
  // Regression: expectedTarget is a hand-built field list. When
  // chainStatusline joined DEPLOY_TARGET_FIELDS but not this list, every
  // deploy of a chain-enabled profile false-positived as target drift
  // ("deployed with previous settings — redeploy" on each run).
  const { DEPLOY_TARGET_FIELDS, deployTargetFingerprint, deployTargetDrift } =
    require("../src/remote-ssh-profile");
  const profile = { ...baseProfile, chainStatusline: true };
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const settingsController = mockSettingsController([profile]);
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    deployFn: async () => ({ ok: true }),
  });

  const r = await ipcMain.invoke("remoteSsh:deploy", "p1");

  assert.equal(r.status, "ok");
  assert.equal(r.warning, undefined, "unchanged profile must not report drift");
  const args = settingsController._commandCalls.find(
    (call) => call.action === "remoteSsh.markDeployed"
  ).args;
  for (const f of DEPLOY_TARGET_FIELDS) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(args.expectedTarget, f),
      `expectedTarget missing deploy-target field: ${f}`
    );
  }
  assert.equal(
    deployTargetDrift(deployTargetFingerprint(args.expectedTarget), deployTargetFingerprint(profile)),
    null,
    "expectedTarget must fingerprint identically to the unchanged profile"
  );
  ipc.dispose();
});

test("runtime remote-node-detected event stamps profile node metadata", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const rt = mockRuntime();
  const settingsController = mockSettingsController([baseProfile]);
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: rt,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });

  rt.emit("remote-node-detected", {
    id: "p1",
    nodeBin: "/home/me/.nvm/versions/node/v22/bin/node",
    version: "v22.1.0",
    source: "shell:/bin/bash",
    detectedAt: 12345,
    expectedTarget: {
      host: "user@pi",
      remoteForwardPort: 23333,
    },
  });
  await new Promise((r) => setImmediate(r));

  assert.equal(settingsController._commandCalls.length, 1);
  assert.equal(settingsController._commandCalls[0].action, "remoteSsh.markRemoteNode");
  assert.equal(settingsController._commandCalls[0].args.nodeBin, "/home/me/.nvm/versions/node/v22/bin/node");
  ipc.dispose();
});

test("remoteSsh:deploy returns target_drift warning when markDeployed sees drift", async () => {
  // If the user edits host/port/identityFile/remoteForwardPort/hostPrefix
  // mid-deploy, markDeployed no-ops with reason=target_drift. The IPC layer
  // must surface this to the renderer as a warning so the UI can prompt the
  // user to redeploy — otherwise deploy silently "succeeds" against the old
  // config but the new config is left without hooks.
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const settingsController = mockSettingsController([baseProfile], async (action) => {
    if (action === "remoteSsh.markDeployed") {
      return {
        status: "ok",
        noop: true,
        reason: "target_drift",
        targetDrift: "host",
      };
    }
    return { status: "ok" };
  });
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    deployFn: async () => ({ ok: true }),
  });
  const r = await ipcMain.invoke("remoteSsh:deploy", "p1");
  assert.equal(r.status, "ok");
  assert.equal(r.warning, "target_drift",
    "drift must be surfaced as warning so UI can prompt redeploy");
  assert.equal(r.driftedField, "host");
  ipc.dispose();
});

test("remoteSsh:deploy keeps the identity transaction resumable when markDeployed returns error", async () => {
  // applyCommand returns { status:"error" } for validator/persist failures
  // WITHOUT throwing — easy to miss. If we don't surface this, the UI shows
  // "Deploy succeeded" but lastDeployedAt is silently never written, so the
  // profile card keeps saying "never deployed".
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const settingsController = mockSettingsController([baseProfile], async (action) => {
    if (action === "remoteSsh.markDeployed") {
      return { status: "error", message: "persist failed: ENOSPC" };
    }
    return { status: "ok" };
  });
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    deployFn: async () => ({ ok: true }),
  });
  const r = await ipcMain.invoke("remoteSsh:deploy", "p1");
  assert.equal(r.status, "error");
  assert.equal(r.step, "deployment-stamp");
  assert.match(r.message, /persist failed/);
  assert.equal(
    settingsController._commandCalls.some((call) => call.action === "remoteSsh.commitIdentityRotation"),
    false,
    "A→B must not commit until deployment ownership is durable"
  );
  ipc.dispose();
});

test("remoteSsh:deploy keeps the identity transaction resumable when markDeployed throws", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const settingsController = mockSettingsController([baseProfile], async () => {
    throw new Error("controller exploded");
  });
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    deployFn: async () => ({ ok: true }),
  });
  const r = await ipcMain.invoke("remoteSsh:deploy", "p1");
  assert.equal(r.status, "error");
  assert.equal(r.step, "deployment-stamp");
  assert.match(r.message, /controller exploded/);
  assert.equal(
    settingsController._commandCalls.some((call) => call.action === "remoteSsh.commitIdentityRotation"),
    false
  );
  ipc.dispose();
});

test("remoteSsh:deploy retries the same nonce after deployment ownership persistence fails", async () => {
  const { REMOTE_IDENTITY_STEP_NAMES } = require("../src/remote-ssh-profile");
  const profile = {
    ...baseProfile,
    runtimeMode: "account-default",
    runtimeKey: "account-default",
    layoutVersion: 1,
    routingNonce: "a".repeat(32),
  };
  const settingsController = actionBackedSettingsController([profile], {
    failOnce: (action) => action === "remoteSsh.markDeployed",
  });
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const attemptedNonces = [];
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    deployFn: async (options) => {
      attemptedNonces.push(options.identityTxn.toNonce);
      for (const step of REMOTE_IDENTITY_STEP_NAMES) {
        await options.deps.onIdentityStep(step, {
          status: "done",
          evidence: `${step} verified`,
        });
      }
      return {
        ok: true,
        layout: { remoteHome: "/home/user" },
      };
    },
  });

  const first = await ipcMain.invoke("remoteSsh:deploy", "p1");
  assert.equal(first.status, "error");
  assert.equal(first.step, "deployment-stamp");
  let persisted = settingsController.getSnapshot().remoteSsh.profiles[0];
  assert.equal(persisted.identityTxn.phase, "verifying");
  assert.equal(persisted.routingNonce, "a".repeat(32));

  const second = await ipcMain.invoke("remoteSsh:deploy", "p1");
  assert.equal(second.status, "ok");
  assert.equal(attemptedNonces.length, 2);
  assert.equal(attemptedNonces[1], attemptedNonces[0], "retry must resume A→B instead of minting C");
  persisted = settingsController.getSnapshot().remoteSsh.profiles[0];
  assert.equal(persisted.routingNonce, attemptedNonces[0]);
  assert.equal(persisted.identityTxn.phase, "committed");
  assert.equal(persisted.remoteHome, "/home/user");
  assert.equal(persisted.managedDeployTargets.length, 1);
  ipc.dispose();
});

test("remoteSsh:deploy on failure does NOT stamp lastDeployedAt", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const settingsController = mockSettingsController([baseProfile]);
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    deployFn: async () => ({ ok: false, step: "scp", message: "scp failed" }),
  });
  const r = await ipcMain.invoke("remoteSsh:deploy", "p1");
  assert.equal(r.status, "error");
  assert.equal(r.step, "scp");
  // The persisted identity transaction remains resumable, but no deploy stamp
  // may be written until every component verifies.
  assert.equal(
    settingsController._commandCalls.some((call) => call.action === "remoteSsh.markDeployed"),
    false,
  );
  ipc.dispose();
});

test("remoteSsh:deploy forwards legacy migration confirmation only from the structured payload", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const settingsController = mockSettingsController([baseProfile]);
  const seen = [];
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    deployFn: async (options) => {
      seen.push(options.legacyMigrationConfirmed);
      return {
        ok: false,
        step: "preflight",
        reason: "legacy_deployment_confirmation_required",
        message: "confirmation required",
      };
    },
  });

  const first = await ipcMain.invoke("remoteSsh:deploy", "p1");
  const second = await ipcMain.invoke("remoteSsh:deploy", {
    profileId: "p1",
    legacyMigrationConfirmed: true,
  });
  assert.equal(first.reason, "legacy_deployment_confirmation_required");
  assert.equal(second.reason, "legacy_deployment_confirmation_required");
  assert.deepEqual(seen, [false, true]);
  ipc.dispose();
});

test("remoteSsh:deploy on unknown profile id → error, no stamp", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const settingsController = mockSettingsController([]);
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });
  const r = await ipcMain.invoke("remoteSsh:deploy", "ghost");
  assert.equal(r.status, "error");
  assert.equal(settingsController._commandCalls.length, 0);
  ipc.dispose();
});

// ── Authenticate / Open Terminal ──

test("remoteSsh:authenticate spawns interactive ssh args (no -T, only BatchMode=no, no ConnectTimeout)", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const calls = [];
  const execFile = (cmd, args, opts, callback) => {
    calls.push({ cmd, args, opts });
    queueMicrotask(() => callback(null));
  };
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([baseProfile]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    platform: "win32",
    execFile,
  });
  const r = await ipcMain.invoke("remoteSsh:authenticate", "p1");
  assert.equal(r.status, "ok");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "cmd.exe");
  assert.deepEqual(calls[0].args.slice(0, 4), ["/d", "/v:off", "/s", "/c"]);
  const command = calls[0].opts.env.CLAWD_REMOTE_SSH_COMMAND;
  // Interactive ssh args MUST NOT include -T (would break remote pty).
  assert.equal(command.includes("-T"), false, "Authenticate must drop -T");
  // ssh -o is first-wins (see remote-ssh-runtime.js for the long comment).
  // Interactive base is empty, so BatchMode=no from extraOpts is the ONLY
  // BatchMode token AND the first one ssh sees → effective config allows
  // password / passphrase / host-key prompts. This is the #348 fix.
  assert.equal((command.match(/BatchMode=/g) || []).length, 1,
    "interactive must carry only the explicit BatchMode=no");
  assert.match(command, /BatchMode=no/);
  // ConnectTimeout must NOT be in the interactive base — user controls the
  // pace, and we don't want a 15s ssh-level timeout fighting their typing.
  assert.equal(
    command.includes("ConnectTimeout="),
    false,
    "interactive must not carry ConnectTimeout"
  );
  ipc.dispose();
});

test("remoteSsh:open-terminal uses the same interactive ssh args contract as Authenticate", async () => {
  // open-terminal and authenticate share spawnSystemTerminalWithSsh, but pin
  // the contract on the open-terminal IPC entry so a future split can't
  // silently regress one without the other.
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const calls = [];
  const execFile = (cmd, args, opts, callback) => {
    calls.push({ cmd, args, opts });
    queueMicrotask(() => callback(null));
  };
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([baseProfile]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    platform: "win32",
    execFile,
  });
  const r = await ipcMain.invoke("remoteSsh:open-terminal", "p1");
  assert.equal(r.status, "ok");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "cmd.exe");
  const command = calls[0].opts.env.CLAWD_REMOTE_SSH_COMMAND;
  assert.equal(command.includes("-T"), false);
  assert.equal((command.match(/BatchMode=/g) || []).length, 1);
  assert.match(command, /BatchMode=no/);
  assert.equal(command.includes("ConnectTimeout="), false);
  ipc.dispose();
});

test("Windows: waits for the START command before reporting a conhost launch", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const calls = [];
  let finish;
  const execFile = (cmd, args, opts, callback) => {
    calls.push({ cmd, args, opts });
    finish = callback;
  };
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([baseProfile]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    platform: "win32",
    execFile,
  });
  let settled = false;
  const pending = ipcMain.invoke("remoteSsh:authenticate", "p1").then((r) => {
    settled = true;
    return r;
  });
  await new Promise(setImmediate);
  assert.equal(settled, false);
  finish(null);
  const r = await pending;
  assert.equal(r.status, "ok");
  assert.equal(r.terminal, "conhost");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "cmd.exe");
  assert.equal(calls[0].args[4],
    'start "" conhost.exe cmd.exe /d /v:off /s /k ^%CLAWD_REMOTE_SSH_COMMAND^%');
  assert.equal(calls[0].opts.windowsHide, true, "only the short-lived starter is hidden");
  assert.equal(calls[0].opts.shell, false);
  ipc.dispose();
});

test("Windows: passes escaped SSH args through a child-only environment", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const calls = [];
  const originalCommand = process.env.CLAWD_REMOTE_SSH_COMMAND;
  const execFile = (cmd, args, opts, callback) => {
    calls.push({ cmd, args, opts });
    queueMicrotask(() => callback(null));
  };
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([{
      ...baseProfile,
      identityFile: "C:\\Keys\\%CLAWD_QUOTE_TEST%\\id",
    }]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    platform: "win32",
    execFile,
  });
  const r = await ipcMain.invoke("remoteSsh:authenticate", "p1");
  assert.equal(r.status, "ok");
  assert.equal(calls[0].cmd, "cmd.exe");
  assert.deepEqual(calls[0].args.slice(0, 4), ["/d", "/v:off", "/s", "/c"]);
  assert.equal(calls[0].opts.windowsVerbatimArguments, true);
  assert.match(calls[0].opts.env.CLAWD_REMOTE_SSH_COMMAND, /\^%CLAWD_QUOTE_TEST\^%/);
  assert.equal(process.env.CLAWD_REMOTE_SSH_COMMAND, originalCommand);
  ipc.dispose();
});

for (const failure of ["missing", "start-failed", "sync-throw"]) {
test(`Windows: ${failure} returns a launch error`, async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const execFile = (_cmd, _args, _opts, callback) => {
    const error = new Error(failure === "missing" ? "ENOENT" : "START failed");
    if (failure === "sync-throw") throw error;
    queueMicrotask(() => callback(error));
  };
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([baseProfile]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    platform: "win32",
    execFile,
  });
  const r = await ipcMain.invoke("remoteSsh:authenticate", "p1");
  assert.equal(r.status, "error");
  assert.match(r.message, /ENOENT|START failed/);
  ipc.dispose();
});
}

test("Linux: first candidate ENOENT → tries next candidate (no silent success)", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    // gnome-terminal missing, konsole present.
    if (cmd === "gnome-terminal") {
      return makeFakeSpawnChild({
        error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
      });
    }
    return makeFakeSpawnChild();
  };
  const origTerminal = process.env.TERMINAL;
  delete process.env.TERMINAL;
  try {
    const ipc = registerRemoteSshIpc({
      ipcMain,
      settingsController: mockSettingsController([baseProfile]),
      remoteSshRuntime: mockRuntime(),
      BrowserWindow,
      platform: "linux",
      spawn,
    });
    const r = await ipcMain.invoke("remoteSsh:open-terminal", "p1");
    assert.equal(r.status, "ok");
    assert.equal(r.terminal, "konsole");
    assert.equal(calls[0].cmd, "gnome-terminal");
    assert.equal(calls[1].cmd, "konsole");
    ipc.dispose();
  } finally {
    if (origTerminal != null) process.env.TERMINAL = origTerminal;
  }
});

test("post-spawn 'error' event does not become uncaughtException (defensive listener stays attached)", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  let spawnedChild = null;
  const spawn = () => {
    spawnedChild = makeFakeSpawnChild();
    return spawnedChild;
  };
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([baseProfile]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    platform: "darwin",
    spawn,
  });
  await ipcMain.invoke("remoteSsh:authenticate", "p1");
  // A late 'error' must be swallowed by the post-spawn listener;
  // emit() would throw if there were no listener attached.
  assert.doesNotThrow(() => spawnedChild.emit("error", new Error("late ssh exit")));
  ipc.dispose();
});

test("remoteSsh:open-terminal on darwin uses osascript with two-layer quoting", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return makeFakeSpawnChild();
  };
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([{ ...baseProfile, identityFile: "/keys/my key" }]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    platform: "darwin",
    spawn,
  });
  const r = await ipcMain.invoke("remoteSsh:open-terminal", "p1");
  assert.equal(r.status, "ok");
  assert.equal(calls[0].cmd, "osascript");
  assert.equal(calls[0].args[0], "-e");
  // Inner script must contain do script and POSIX-quoted ssh / identityFile path.
  const script = calls[0].args[1];
  assert.match(script, /tell application "Terminal" to do script "/);
  // identityFile path with space is quoted in single-quotes (POSIX layer).
  assert.ok(script.includes("'/keys/my key'"));
  ipc.dispose();
});

test("remoteSsh:authenticate 404 on unknown profile id", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController([]),
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });
  const r = await ipcMain.invoke("remoteSsh:authenticate", "ghost");
  assert.equal(r.status, "error");
  ipc.dispose();
});

// ── dispose ──

test("dispose unregisters all handlers and detaches event listeners", () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow, sentMessages } = mockBrowserWindow();
  const rt = mockRuntime();
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController: mockSettingsController(),
    remoteSshRuntime: rt,
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
  });
  // Pre-dispose: runtime-mode switching has its own guarded channel.
  assert.equal(ipcMain.handlers.size, 10);
  ipc.dispose();
  assert.equal(ipcMain.handlers.size, 0);
  // After dispose, status-changed events should NOT broadcast.
  rt.emit("status-changed", { profileId: "p1", status: "idle" });
  assert.equal(sentMessages.length, 0);
});

for (const enableProfileIsolation of [true, false]) {
  test(`issue #1316: Windows mode switch rejects before any drain or cleanup with isolation gate ${enableProfileIsolation}`, async (t) => {
    const ipcMain = mockIpcMain();
    const controller = mockSettingsController([{ ...readyProfile, remotePlatform: "win32", remoteHome: "C:\\Users\\remote" }]);
    const runtime = mockRuntime();
    let disconnects = 0;
    runtime.disconnect = () => { disconnects++; return { status: "idle" }; };
    runtime.suspendForOperation = () => assert.fail("must not drain");
    const ipc = registerRemoteSshIpc({ ipcMain, settingsController: controller, remoteSshRuntime: runtime,
      BrowserWindow: mockBrowserWindow().BrowserWindow, enableProfileIsolation,
      spawn: () => assert.fail("must not spawn"),
      uninstallRemoteIntegrationsFn: () => assert.fail("must not uninstall"),
      bootstrapIsolatedRuntimeFn: () => assert.fail("must not bootstrap"),
      finalizeRetiredRemoteLayoutFn: () => assert.fail("must not retire"),
    });
    t.after(() => ipc.dispose());
    assert.deepEqual(await ipcMain.invoke("remoteSsh:set-runtime-mode", { profileId: "p1", runtimeMode: "profile-isolated", confirmed: true }),
      { status: "error", reason: "windows_profile_isolated_unsupported", hint: "remoteSshErrWindowsProfileIsolatedUnsupported" });
    assert.equal(disconnects, 0); assert.equal(controller._commandCalls.length, 0);
  });
}
for (const edited of [false, true]) {
  test(`issue #1316: Windows disconnect skips real monitor transport after profile edit=${edited}`, async (t) => {
    const ipcMain = mockIpcMain();
    const profile = { ...readyProfile, remotePlatform: "win32", remoteHome: "C:\\Users\\remote", autoStartCodexMonitor: true };
    if (edited) profile.host = "user@edited-host";
    let monitorCalls = 0; let sshCalls = 0;
    const ipc = registerRemoteSshIpc({ ipcMain, settingsController: mockSettingsController([profile]), remoteSshRuntime: mockRuntime(),
      BrowserWindow: mockBrowserWindow().BrowserWindow,
      spawn: () => { sshCalls++; throw new Error("no SSH expected"); },
      stopCodexMonitorFn: async (options) => {
        monitorCalls++;
        return require("../src/remote-ssh-deploy").stopCodexMonitor(options);
      },
    });
    t.after(() => ipc.dispose());
    assert.equal((await ipcMain.invoke("remoteSsh:disconnect", { profileId: profile.id })).status, "ok");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(monitorCalls, 1); assert.equal(sshCalls, 0);
  });
}

test("issue #1316: Windows local Clawd conflict returns the same hint through IPC and progress", async (t) => {
  const ipcMain = mockIpcMain(), rt = mockRuntime();
  const progress = []; rt.on("progress", (event) => progress.push(event));
  const controller = actionBackedSettingsController([readyProfile]);
  const node = { platform: "win32", execPath: "C:\\Node\\node.exe", homedir: "C:\\Users\\remote", version: "v22.0.0" };
  const ipc = registerRemoteSshIpc({ ipcMain, settingsController: controller, remoteSshRuntime: rt,
    BrowserWindow: mockBrowserWindow().BrowserWindow,
    probeRemotePlatformFn: async () => ({ ok: true, remotePlatform: "win32", node, remoteNode: { ok: true, nodeBin: node.execPath, version: node.version } }),
    spawn: () => assert.fail("in-memory transport only"),
    deployFn: (options) => require("../src/remote-ssh-deploy").deploy({ ...options, deps: { ...options.deps,
      transportWait: async (_spawn, _tool, _args, opts) => {
        const operation = JSON.parse(opts.stdin).args.operation;
        return operation === "preflight" ? { code: 1, stderr: "local_clawd_conflict: runtime.json" }
          : { code: 0, stdout: JSON.stringify({ ok: true }) };
      } } }),
  });
  t.after(() => ipc.dispose());
  const result = await ipcMain.invoke("remoteSsh:deploy", "p1");
  assert.equal(result.reason, "local_clawd_conflict");
  assert.equal(result.hint, "remoteSshErrWindowsLocalClawdRunning");
  assert.equal(progress.find((event) => event.status === "fail").hint, result.hint);
});

test("issue #1316: platform transaction mismatch exposes the force-revoke hint in IPC and progress", async (t) => {
  const ipcMain = mockIpcMain(), rt = mockRuntime();
  const controller = mockSettingsController([readyProfile]);
  const apply = controller.applyCommand;
  controller.applyCommand = (action, args) => action === "remoteSsh.beginIdentityRotation"
    ? { status: "error", reason: "identity_txn_platform_mismatch", message: "different platform" } : apply(action, args);
  const progress = []; rt.on("progress", (event) => progress.push(event));
  const ipc = registerRemoteSshIpc({ ipcMain, settingsController: controller, remoteSshRuntime: rt,
    BrowserWindow: mockBrowserWindow().BrowserWindow, deployFn: () => assert.fail("no deploy") });
  t.after(() => ipc.dispose());
  const result = await ipcMain.invoke("remoteSsh:deploy", "p1");
  assert.equal(result.hint, "remoteSshErrIdentityTxnPlatformMismatch");
  assert.equal(progress.find((event) => event.status === "fail").hint, result.hint);
});

test("issue #1316: IPC retires the pending Windows gate", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "remote-ssh-ipc.js"), "utf8");
  assert.doesNotMatch(source, /windows_remote_pending/);
});

for (const reason of ["windows_node_missing", "windows_node_changed", "windows_profile_isolated_unsupported",
  "windows_platform_snapshot_required", "local_clawd_conflict", "runtime_invalid", "runtime_owner_unknown"]) {
  for (const disconnectDuringProbe of [false, true]) {
    test(`issue #1316: serialized ${reason} blocks resume and monitor cleanup (${disconnectDuringProbe ? "disconnect" : "connected"})`, async (t) => {
      const ipcMain = mockIpcMain(), coordinator = serializedCoordinator(), events = [];
      const rt = managedMockRuntime(events); rt._coordinator = coordinator;
      const controller = mockSettingsController([{ ...readyProfile, autoStartCodexMonitor: true }]);
      const ipc = registerRemoteSshIpc({ ipcMain, settingsController: controller, remoteSshRuntime: rt,
        BrowserWindow: mockBrowserWindow().BrowserWindow, transportCoordinator: coordinator,
        probeRemotePlatformFn: async () => {
          if (disconnectDuringProbe) coordinator.recordDisconnectIntent("p1");
          return { ok: true, remotePlatform: "win32" };
        },
        deployFn: async () => ({ ok: false, reason, hint: require("../src/remote-ssh-platform").windowsFailureHint(reason) }),
        stopCodexMonitorFn: () => assert.fail("blocked Windows deployment must not clean a monitor"),
        startCodexMonitorFn: async () => ({ ok: true }),
      });
      t.after(() => ipc.dispose());
      await ipcMain.invoke("remoteSsh:connect", { profileId: "p1" });
      assert.equal((await ipcMain.invoke("remoteSsh:deploy", "p1")).reason, reason);
      assert.equal(events.filter((event) => event.type === "connect").length, 1);
    });
  }
}

for (const installed of [false, true]) {
  test(`issue #1316: deployment IPC forwards actual Codex installation ${installed}`, async (t) => {
    const ipcMain = mockIpcMain();
    const controller = mockSettingsController([readyProfile]);
    const ipc = registerRemoteSshIpc({ ipcMain, settingsController: controller, remoteSshRuntime: mockRuntime(),
      BrowserWindow: mockBrowserWindow().BrowserWindow,
      deployFn: async () => ({ ok: true, codexHooksInstalled: installed }),
    });
    t.after(() => ipc.dispose());
    const result = await ipcMain.invoke("remoteSsh:deploy", "p1");
    assert.equal(result.status, "ok");
    assert.equal(result.codexHooksInstalled, installed);
  });
}

test("DSH remote: deploy opens DSH locally, sets the expectation marker and returns DSH fields", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const settingsController = mockSettingsController([baseProfile]);
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    deployFn: async () => ({
      ok: true,
      remoteNode: { nodeBin: "/usr/local/bin/node", version: "v20.10.0", source: "path" },
      dshBridgeInstalled: true,
      dshRestartRequired: true,
    }),
  });
  const result = await ipcMain.invoke("remoteSsh:deploy", "p1");
  assert.equal(result.status, "ok");
  assert.equal(result.dshBridgeInstalled, true);
  assert.equal(result.dshRestartRequired, true);
  const stamp = settingsController._commandCalls.find((call) => call.action === "remoteSsh.markDeployed");
  assert.equal(stamp.args.expectedTarget.dshInstalled, true);
  const enabled = settingsController._commandCalls.find((call) => call.action === "setAgentFlag");
  assert.deepEqual(enabled.args, { agentId: "deepseek-harness", flag: "enabled", value: true });
  ipc.dispose();
});

test("DSH remote: an incomplete discovery warning is passed through without blocking deploy", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const settingsController = mockSettingsController([baseProfile]);
  const warning = { reason: "dsh_discovery_incomplete", hint: "remoteSshWarnDshDiscoveryIncomplete" };
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    deployFn: async () => ({ ok: true, dshDiscoveryWarning: warning }),
  });
  const result = await ipcMain.invoke("remoteSsh:deploy", "p1");
  assert.equal(result.status, "ok");
  assert.deepEqual(result.dshDiscoveryWarning, warning);
  ipc.dispose();
});

test("DSH remote: deploy without DSH neither marks nor enables it", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const settingsController = mockSettingsController([baseProfile]);
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    deployFn: async () => ({ ok: true, remoteNode: { nodeBin: "/usr/local/bin/node", version: "v20.10.0", source: "path" } }),
  });
  const result = await ipcMain.invoke("remoteSsh:deploy", "p1");
  assert.equal(result.status, "ok");
  assert.equal(result.dshBridgeInstalled, false);
  assert.equal(result.dshRestartRequired, false);
  const stamp = settingsController._commandCalls.find((call) => call.action === "remoteSsh.markDeployed");
  assert.equal(stamp.args.expectedTarget.dshInstalled, false);
  assert.equal(settingsController._commandCalls.some((call) => call.action === "setAgentFlag"), false);
  ipc.dispose();
});

for (const dshInstalled of [true, false, undefined]) {
  test(`DSH remote: IPC cleanup reaches owned uninstall with stored DSH flag ${dshInstalled}`, async () => {
    const ipcMain = mockIpcMain();
    const { BrowserWindow } = mockBrowserWindow();
    const settingsController = mockSettingsController([{
      ...readyProfile,
      remotePlatform: "win32",
      remoteHome: "C:\\Users\\pc",
      detectedRemoteNodeBin: "C:\\Node\\node.exe",
      managedDeployTargets: [ownedTarget({ remotePlatform: "win32", remoteHome: "C:\\Users\\pc", dshInstalled })],
    }]);
    const seen = [];
    const { uninstallRemoteIntegrations: realUninstall } = require("../src/remote-ssh-deploy");
    const ipc = registerRemoteSshIpc({
      ipcMain,
      settingsController,
      remoteSshRuntime: mockRuntime(),
      BrowserWindow,
      spawn: makeDshCleanupSpawn(seen),
      getInstallationIdentity: () => ({ installId: TEST_INSTALL_ID }),
      uninstallRemoteIntegrationsFn: async ({ profile, runtime }) => {
        // Run the real cleanup implementation with the same profile the IPC
        // built from managedDeployTargets; only the transport is stubbed.
        return realUninstall({ profile, runtime, deps: { spawn: makeDshCleanupSpawn(seen) } });
      },
    });
    const result = await ipcMain.invoke("remoteSsh:cleanup", { profileId: "p1" });
    assert.equal(result.status, "ok");
    assert.equal(result.uninstalled, true, JSON.stringify({ result, operations: seen.map((call) => call.operation) }));
    assert.equal(seen.some((call) => call.operation === "dshCleanupPreflight"), true);
    assert.equal(seen.some((call) => call.operation === "runInstallerAsUser"), true);
    ipc.dispose();
  });
}



function makeDshCleanupSpawn(seen) {
  return function spawn(tool, args) {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    child.stdin = { end(input) {
      const frame = input ? JSON.parse(input) : null;
      const operation = tool === "scp" ? "upload" : (frame && frame.args && frame.args.operation) || "discovery";
      seen.push({ tool, operation, frame });
      let detail = { ok: true };
      if (operation === "discovery") detail = { platform: "win32", homedir: "C:\\Users\\pc", execPath: "C:\\Node\\node.exe", version: "v22.0.0" };
      if (operation === "readIdentity") detail = { identity: { version: 2, installId: TEST_INSTALL_ID, profileId: "p1", runtimeKey: "account-default", layoutVersion: 1, routingNonce: "d".repeat(32), remotePort: 23333, deployedAt: 100 } };
      if (operation === "dshCleanupPreflight") detail = {
        ok: true, assetPresent: true, assetUnreadable: false,
        recordExists: true, recordReadable: true, recordInvalid: false, recordPhase: "installed",
        installerCapable: true, installerLoadFailed: false, dshHome: "C:\\Users\\pc\\.dsh",
        desktop: { state: "present", referenced: true, unreadable: false },
        web: { state: "missing", referenced: false, unreadable: false },
      };
      if (operation === "runInstallerAsUser") detail = {
        ok: true, status: 0,
        installerResult: { schemaVersion: 1, operation: "remote-uninstall-owned", status: "ok", registrationRemoved: true, conflicts: [] },
      };
      const response = { code: 0, stdout: `banner\n${JSON.stringify(detail)}\n` };
      queueMicrotask(() => {
        if (response.stdout) child.stdout.emit("data", Buffer.from(response.stdout));
        child.emit("exit", response.code, null);
        child.emit("close", response.code, null);
      });
    } };
    return child;
  };
}

test("PR #1366 follow-up: unsupported jump host targets are rejected before identity rotation", async () => {
  for (const target of ["codespaces", "serialized", "windows"]) {
    const ipcMain = mockIpcMain();
    const controller = actionBackedSettingsController([{ ...baseProfile, tunnelMode: "stdio" }]);
    const coordinator = createRemoteSshTransportCoordinator({
      inspectEffectiveTransport: async () => ({
        mode: target === "windows" ? "parallel" : "serialized",
        kind: target === "codespaces" ? "codespaces-stdio" : (target === "serialized" ? "explicit-serialized" : "standard"),
        key: "gateway-unsupported", fingerprint: "gateway-fp",
      }),
    });
    const runtime = managedMockRuntime();
    const progress = [];
    runtime.on("progress", (event) => progress.push(event));
    const ipc = registerRemoteSshIpc({
      platform: "linux", ipcMain, settingsController: controller, transportCoordinator: coordinator,
      BrowserWindow: mockBrowserWindow().BrowserWindow, remoteSshRuntime: runtime,
      probeRemotePlatformFn: async () => ({ ok: true, remotePlatform: target === "windows" ? "win32" : "posix" }),
      deployFn: () => assert.fail("unsupported target must not deploy"),
    });
    const result = await ipcMain.invoke("remoteSsh:deploy", "p1");
    assert.equal(result.reason, "stdio_unsupported", `${target}: ${JSON.stringify(result)}`);
    assert.equal(result.hint, "remoteSshErrGatewayUnsupported");
    assert.equal(progress.at(-1).profileId, "p1");
    assert.equal(progress.at(-1).status, "fail");
    assert.equal(progress.at(-1).message, result.message);
    assert.equal(progress.at(-1).hint, result.hint);
    assert.equal(controller._commandCalls.some((call) => call.action === "remoteSsh.beginIdentityRotation"), false);
    ipc.dispose();
  }
});

test("PR #1366 follow-up: jump host deployment and runtime Node stamps use the complete target", async () => {
  const profile = { ...baseProfile, tunnelMode: "stdio", chainStatusline: true,
    runtimeMode: "account-default", runtimeKey: "account-default", layoutVersion: 1 };
  const controller = actionBackedSettingsController([profile]);
  const ipcMain = mockIpcMain();
  const runtime = mockRuntime();
  const ipc = registerRemoteSshIpc({
    platform: "linux", ipcMain, settingsController: controller, remoteSshRuntime: runtime,
    BrowserWindow: mockBrowserWindow().BrowserWindow,
    deployFn: async ({ deps }) => {
      for (const name of REMOTE_IDENTITY_STEP_NAMES) await deps.onIdentityStep(name, { status: "done" });
      return { ok: true, layout: { remoteHome: "/home/user" } };
    },
  });
  const result = await ipcMain.invoke("remoteSsh:deploy", "p1");
  assert.equal(result.status, "ok", JSON.stringify(result));
  const stamp = controller._commandCalls.find((call) => call.action === "remoteSsh.markDeployed");
  assert.equal(stamp.args.expectedTarget.tunnelMode, "stdio");
  assert.ok(controller.getSnapshot().remoteSsh.profiles[0].lastDeployedAt > 0);
  assert.equal(controller.getSnapshot().remoteSsh.profiles[0].tunnelMode, "stdio");
  ipc.dispose();
});

test("PR #1366 follow-up: deletion cleans A using its recorded mode after editing the profile to B", async () => {
  const { normalizeRemoteSsh } = require("../src/remote-ssh-profile");
  const profile = normalizeRemoteSsh({ profiles: [{
    ...baseProfile, host: "user@new-host", tunnelMode: "reverse",
    managedDeployTargets: [ownedTarget({ host: "user@old-host", tunnelMode: "stdio" })],
  }] }).profiles[0];
  const ipcMain = mockIpcMain();
  let cleanupProfile;
  const ipc = registerRemoteSshIpc({
    platform: "linux", ipcMain, settingsController: mockSettingsController([profile]),
    BrowserWindow: mockBrowserWindow().BrowserWindow, remoteSshRuntime: mockRuntime(),
    uninstallRemoteIntegrationsFn: async ({ profile }) => { cleanupProfile = profile; return { ok: true }; },
  });
  const result = await ipcMain.invoke("remoteSsh:cleanup", "p1");
  assert.equal(result.status, "ok");
  assert.equal(cleanupProfile.host, "user@old-host");
  assert.equal(cleanupProfile.tunnelMode, "stdio");
  ipc.dispose();
});

test("PR #1366 follow-up: runtime layout cleanup and retirement use historical mode", async () => {
  const profile = { ...baseProfile, tunnelMode: "reverse", runtimeMode: "account-default", runtimeKey: "account-default", layoutVersion: 1,
    managedDeployTargets: [ownedTarget({ tunnelMode: "stdio" })] };
  const ipcMain = mockIpcMain();
  const modes = [];
  const ipc = registerRemoteSshIpc({
    platform: "linux", ipcMain, settingsController: mockSettingsController([profile]),
    remoteSshRuntime: mockRuntime(), BrowserWindow: mockBrowserWindow().BrowserWindow,
    uninstallRemoteIntegrationsFn: async ({ profile }) => { modes.push(["cleanup", profile.tunnelMode]); return { ok: true }; },
    finalizeRetiredRemoteLayoutFn: async ({ profile }) => { modes.push(["finalize", profile.tunnelMode]); return { ok: true }; },
    bootstrapIsolatedRuntimeFn: async ({ profile, runtimeKey }) => {
      modes.push(["bootstrap", profile.tunnelMode]);
      return { ok: true, layout: { runtimeRoot: `/home/user/.clawd/profiles/${runtimeKey}` } };
    },
  });
  const result = await ipcMain.invoke("remoteSsh:set-runtime-mode", { profileId: "p1", runtimeMode: "profile-isolated", confirmed: true });
  assert.equal(result.status, "ok", JSON.stringify(result));
  assert.deepEqual(modes, [["cleanup", "stdio"], ["finalize", "stdio"], ["bootstrap", "reverse"]]);
  ipc.dispose();
});

for (const step of ["check-node", "remote-shell"]) {
  test(`PR #1366 follow-up: platform ${step} failures preserve conditional gateway guidance`, async () => {
    const cases = [
      { label: "gateway rejection", code: 19, stderr: "gateway rejects multiline commands", expected: undefined, helpHint: "remoteSshGatewayHelp" },
      ...(step === "check-node" ? [{ label: "Node missing", code: 127, stderr: "", expected: undefined }] : []),
      { label: "authentication", stderr: "Permission denied (publickey)", expected: undefined },
      { label: "network", stderr: "Connection timed out", expected: undefined },
      { label: "jump host selected", stderr: "gateway rejects multiline commands", tunnelMode: "stdio", expected: undefined },
      { label: "existing hint", stderr: "gateway rejects multiline commands", hint: "remoteSshProbeNodeMissing", expected: "remoteSshProbeNodeMissing" },
    ];
    for (const item of cases) {
      const ipcMain = mockIpcMain();
      const controller = mockSettingsController([{ ...baseProfile, tunnelMode: item.tunnelMode || "reverse" }]);
      const runtime = mockRuntime();
      const progress = [];
      runtime.on("progress", (event) => progress.push(event));
      const ipc = registerRemoteSshIpc({
        platform: "linux", ipcMain, settingsController: controller, remoteSshRuntime: runtime,
        BrowserWindow: mockBrowserWindow().BrowserWindow,
        probeRemotePlatformFn: async () => ({
          ok: false, step, code: item.code, message: "Remote discovery failed", stderr: item.stderr,
          ...(item.hint ? { hint: item.hint } : {}),
        }),
        spawn: () => assert.fail("discovery failure must not start another SSH connection"),
        deployFn: () => assert.fail("discovery failure must not deploy"),
      });
      try {
        const result = await ipcMain.invoke("remoteSsh:deploy", "p1");
        assert.equal(result.status, "error", item.label);
        assert.equal(result.step, step, item.label);
        assert.equal(result.hint, item.expected, item.label);
        assert.equal(result.helpHint, item.helpHint, item.label);
        assert.equal(progress.at(-1).helpHint, item.helpHint, item.label);
        assert.equal(result.stderr, item.stderr, item.label);
        assert.equal(progress.at(-1).hint, item.expected, item.label);
        assert.equal(controller._commandCalls.some((call) => call.action === "remoteSsh.beginIdentityRotation"), false, item.label);
      } finally {
        ipc.dispose();
      }
    }
  });
}


test("PR #1366 follow-up: deploy IPC preserves the original error and additive help for the toast", async () => {
  const ipcMain = mockIpcMain();
  const controller = actionBackedSettingsController([{
    ...baseProfile, runtimeMode: "account-default", runtimeKey: "account-default", layoutVersion: 1,
  }]);
  const failure = { ok: false, step: "check-node", message: "Gateway rejected the remote command", helpHint: "remoteSshGatewayHelp" };
  const ipc = registerRemoteSshIpc({
    platform: "linux", ipcMain, settingsController: controller, remoteSshRuntime: mockRuntime(),
    BrowserWindow: mockBrowserWindow().BrowserWindow,
    probeRemotePlatformFn: async () => ({ ok: true, remotePlatform: "posix", shell: { shell: "posix", os: "Linux" } }),
    deployFn: async () => failure,
    spawn: () => assert.fail("fake discovery and deploy must not spawn"),
  });
  try {
    const result = await ipcMain.invoke("remoteSsh:deploy", "p1");
    assert.equal(result.status, "error");
    assert.equal(result.message, failure.message);
    assert.equal(result.helpHint, failure.helpHint);
  } finally {
    ipc.dispose();
  }
});

test("CodeBuddy remote: a verified deploy enables CodeBuddy locally without marking it installed", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const settingsController = mockSettingsController([baseProfile]);
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    deployFn: async () => ({ ok: true, codebuddy: { status: "ok", permission: "managed" } }),
  });
  const result = await ipcMain.invoke("remoteSsh:deploy", "p1");
  assert.equal(result.status, "ok");
  assert.deepEqual(result.codebuddy, { status: "ok", permission: "managed" });
  const flags = settingsController._commandCalls.filter((call) => call.action === "setAgentFlag");
  assert.deepEqual(flags.map((call) => call.args), [{ agentId: "codebuddy", flag: "enabled", value: true }]);
  ipc.dispose();
});

test("CodeBuddy remote: a deploy without CodeBuddy does not touch the local CodeBuddy gate", async () => {
  const ipcMain = mockIpcMain();
  const { BrowserWindow } = mockBrowserWindow();
  const settingsController = mockSettingsController([baseProfile]);
  const ipc = registerRemoteSshIpc({
    ipcMain,
    settingsController,
    remoteSshRuntime: mockRuntime(),
    BrowserWindow,
    spawn: makeSucceedingSpawn().spawn,
    deployFn: async () => ({ ok: true, codebuddy: null }),
  });
  const result = await ipcMain.invoke("remoteSsh:deploy", "p1");
  assert.equal(result.status, "ok");
  assert.equal(result.codebuddy, null);
  assert.equal(settingsController._commandCalls.some((call) => call.action === "setAgentFlag"), false);
  ipc.dispose();
});
