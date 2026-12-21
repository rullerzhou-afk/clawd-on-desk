"use strict";

const { afterEach, describe, it } = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");

const initServer = require("../src/server");
const {
  MAX_CODEX_OFFICIAL_TURNS,
  resolveCodexOfficialHookState,
} = require("../src/server-codex-official-turns");
const { makeSessionKey } = require("../src/session-key");
const { getClaudeHookScriptPath, getClaudeAutoStartScriptPath } = require("../hooks/install");

const EXPECTED_HOOK_SCRIPT_PATH = getClaudeHookScriptPath();
const EXPECTED_AUTO_START_SCRIPT_PATH = getClaudeAutoStartScriptPath();
const missingFakeImpls = [];

// src/server.js hands the runtime `{...ctx}`, and a spread copies only OWN
// ENUMERABLE properties. A seam this Proxy answers virtually is therefore
// dropped before integration-sync reads it: `typeof ctx.syncXExtensionImpl
// === "function"` turns false, the real installer runs instead, and the
// tripwire below never fires. That is not hypothetical — it is how running
// this file once wrote a real ~/.omp/agent/extensions/clawd-on-desk tree onto
// a developer machine while every assertion in it stayed green.
//
// So the seam list is read from the runtime's own source rather than copied
// here: a new agent added to integration-sync.js becomes an own enumerable
// property of this fixture too, the spread carries the tripwire through, and
// the afterEach assertion names the seam that has no fake.
function integrationSyncSeamNames() {
  const fs = require("node:fs");
  const path = require("node:path");
  const source = fs.readFileSync(
    path.join(__dirname, "..", "src", "integration-sync.js"),
    "utf8"
  );
  const names = new Set();
  for (const match of source.matchAll(/\bctx\.((?:sync|repair)[A-Z][A-Za-z0-9]*Impl)\b/g)) {
    names.add(match[1]);
  }
  return [...names];
}

const INTEGRATION_SYNC_SEAM_NAMES = integrationSyncSeamNames();

function createGuardedIntegrationCtx(target, calls) {
  const tripwires = new Map();
  const tripwire = (prop) => {
    if (!tripwires.has(prop)) {
      tripwires.set(prop, () => {
        calls.push(`missing-fake:${prop}`);
        missingFakeImpls.push(prop);
        throw new Error(`Missing server test fake: ${prop}`);
      });
    }
    return tripwires.get(prop);
  };

  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (Object.prototype.hasOwnProperty.call(obj, prop)) {
        return Reflect.get(obj, prop, receiver);
      }
      if (typeof prop !== "string" || !/^(sync|repair)[A-Z]\w*Impl$/.test(prop)) {
        return Reflect.get(obj, prop, receiver);
      }
      return tripwire(prop);
    },
    getOwnPropertyDescriptor(obj, prop) {
      const own = Reflect.getOwnPropertyDescriptor(obj, prop);
      if (own) return own;
      if (typeof prop === "string" && INTEGRATION_SYNC_SEAM_NAMES.includes(prop)) {
        return { value: tripwire(prop), enumerable: true, configurable: true, writable: true };
      }
      return undefined;
    },
    ownKeys(obj) {
      const keys = Reflect.ownKeys(obj);
      const seen = new Set(keys);
      for (const name of INTEGRATION_SYNC_SEAM_NAMES) {
        if (!seen.has(name)) keys.push(name);
      }
      return keys;
    },
  });
}

class FakeWatcher extends EventEmitter {
  constructor(callback) {
    super();
    this._callback = callback;
    this.closed = false;
    this.closeCalls = 0;
  }

  emitChange(filename = "settings.json") {
    if (this.closed) return;
    this._callback("change", filename);
  }

  close() {
    this.closed = true;
    this.closeCalls++;
  }
}

function makeFakeHttpFactory() {
  const servers = [];
  function createHttpServer(handler) {
    const server = new EventEmitter();
    server._handler = handler;
    server.listenCalls = [];
    server.closed = false;
    server.listen = function (port, host) {
      this.listenCalls.push({ port, host });
      this.emit("listening");
    };
    server.address = function () { return { port: this.listenCalls.at(-1).port }; };
    server.close = function () {
      this.closed = true;
    };
    servers.push(server);
    return server;
  }
  return { createHttpServer, servers };
}

// Delay-aware fake clock — see test/claude-settings-watcher.test.js for the
// rationale. The Claude settings supervisor's periodic health audit (#657)
// self-reschedules on every tick, so a naive "flush everything until empty"
// fake timer would loop forever; advance(ms) only fires what's actually due
// within the window, in due-time order.
function makeFakeClock(initialNow = 0) {
  let now = initialNow;
  let nextId = 1;
  const pending = new Map();

  function setTimeoutFn(fn, delay) {
    const id = nextId++;
    pending.set(id, { fn, dueAt: now + (Number.isFinite(delay) ? delay : 0) });
    return id;
  }
  function clearTimeoutFn(id) {
    pending.delete(id);
  }
  function flushMicrotasks() {
    return new Promise((resolve) => setImmediate(resolve));
  }
  async function advance(ms) {
    const target = now + (Number.isFinite(ms) ? ms : 0);
    for (;;) {
      let dueId = null;
      let dueAt = null;
      for (const [id, entry] of pending) {
        if (entry.dueAt > target) continue;
        if (dueAt === null || entry.dueAt < dueAt) {
          dueAt = entry.dueAt;
          dueId = id;
        }
      }
      if (dueId === null) break;
      const entry = pending.get(dueId);
      pending.delete(dueId);
      now = entry.dueAt;
      entry.fn();
      await flushMicrotasks();
      await flushMicrotasks();
    }
    now = target;
  }
  return { setTimeout: setTimeoutFn, clearTimeout: clearTimeoutFn, now: () => now, advance };
}

function makeServer(overrides = {}) {
  const { existingPaths: extraExistingPaths, initialSettingsRaw, ...ctxOverrides } = overrides;
  const httpFactory = makeFakeHttpFactory();
  const timers = makeFakeClock();
  const syncCalls = [];
  let lastWatcher = null;
  const existingPaths = new Set([
    EXPECTED_HOOK_SCRIPT_PATH,
    EXPECTED_AUTO_START_SCRIPT_PATH,
    ...(Array.isArray(extraExistingPaths) ? extraExistingPaths : []),
  ]);
  let settingsRaw = initialSettingsRaw !== undefined ? initialSettingsRaw : JSON.stringify({
    hooks: {
      Stop: [
        {
          matcher: "",
          hooks: [{ type: "command", command: `node "${EXPECTED_HOOK_SCRIPT_PATH}" Stop` }],
        },
      ],
      PermissionRequest: [
        {
          matcher: "",
          hooks: [{ type: "http", url: "http://127.0.0.1:23333/permission", timeout: 600 }],
        },
      ],
    },
  });

  const ctx = createGuardedIntegrationCtx({
    manageClaudeHooksAutomatically: true,
    autoStartWithClaude: false,
    // Most legacy server fixtures predate the opt-in switch and assert the
    // old registration path. Individual opt-out tests override this to false.
    claudeQuotaCollectionEnabled: true,
    // The compact default fixture above intentionally represents one declared
    // core event. Tests that exercise broader coverage override this list.
    coreEvents: ["Stop"],
    createHttpServer: httpFactory.createHttpServer,
    setImmediate: (fn) => fn(),
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    now: timers.now,
    getPortCandidates: () => [23333],
    readRuntimePort: () => null,
    writeRuntimeConfig: () => true,
    clearRuntimeConfig: () => true,
    // Startup resolves the Node path once before the shared-Node syncers run;
    // a settled null keeps CI off the real lookup and adds no nodeBin key.
    resolveNodeBinAsyncImpl: async () => null,
    platform: "win32",
    fs: {
      watch(_dir, callback) {
        lastWatcher = new FakeWatcher(callback);
        return lastWatcher;
      },
      readFileSync() {
        return settingsRaw;
      },
      existsSync(p) {
        return existingPaths.has(p);
      },
    },
    syncClawdHooksImpl: () => syncCalls.push("claude"),
    syncGeminiHooksImpl: () => syncCalls.push("gemini"),
    syncAntigravityHooksImpl: () => syncCalls.push("antigravity"),
    syncCursorHooksImpl: () => syncCalls.push("cursor"),
    syncCopilotHooksImpl: () => syncCalls.push("copilot"),
    syncCodeBuddyHooksImpl: () => syncCalls.push("codebuddy"),
    syncWorkBuddyHooksImpl: () => syncCalls.push("workbuddy"),
    syncGrokBuildHooksImpl: () => syncCalls.push("grok-build"),
    syncKiroHooksImpl: () => syncCalls.push("kiro"),
    syncKiroCrewHooksImpl: () => syncCalls.push("kirocrew"),
    syncKiroDesktopHooksImpl: () => syncCalls.push("kiro-desktop"),
    syncKimiHooksImpl: () => syncCalls.push("kimi"),
    syncQwenHooksImpl: () => syncCalls.push("qwen"),
    syncZcodeHooksImpl: () => syncCalls.push("zcode"),
    syncCodexHooksImpl: () => syncCalls.push("codex"),
    syncDeepSeekHarnessPluginImpl: () => syncCalls.push("deepseek-harness"),
    repairCodexHooksImpl: () => syncCalls.push("codex-repair"),
    syncOpencodePluginImpl: () => syncCalls.push("opencode"),
    syncMimocodePluginImpl: () => syncCalls.push("mimocode"),
    syncPiExtensionImpl: () => syncCalls.push("pi"),
    syncOmpExtensionImpl: () => syncCalls.push("omp"),
    syncOpenClawPluginImpl: () => syncCalls.push("openclaw"),
    repairOpenClawPluginImpl: () => syncCalls.push("openclaw-repair"),
    syncHermesPluginImpl: () => syncCalls.push("hermes"),
    syncCodewhaleHooksImpl: () => syncCalls.push("codewhale"),
    syncQoderHooksImpl: () => syncCalls.push("qoder"),
    syncReasonixHooksImpl: () => syncCalls.push("reasonix"),
    syncQoderWorkHooksImpl: () => syncCalls.push("qoderwork"),
    syncTraeCodeHooksImpl: () => syncCalls.push("traecode"),
    syncQwenWorkHooksImpl: () => syncCalls.push("qwenwork"),
    syncMinimaxHooksImpl: () => syncCalls.push("minimax"),
    ...ctxOverrides,
  }, syncCalls);

  return {
    api: initServer(ctx),
    syncCalls,
    timers,
    getWatcher: () => lastWatcher,
    setSettingsRaw: (raw) => { settingsRaw = raw; },
    servers: httpFactory.servers,
  };
}

function healthyClaudeSettingsWithThirdPartyHook() {
  return {
    env: { FOO: "bar" },
    permissions: { allow: ["*"], deny: [] },
    enabledPlugins: { a: true },
    skillOverrides: { sk1: true },
    hooks: {
      Stop: [{
        matcher: "",
        hooks: [
          { type: "command", command: `node "${EXPECTED_HOOK_SCRIPT_PATH}" Stop` },
          { type: "command", command: "node /home/u/.claude/hooks/third-party.js" },
        ],
      }],
      PermissionRequest: [{
        matcher: "",
        hooks: [{ type: "http", url: "http://127.0.0.1:23333/permission", timeout: 600 }],
      }],
    },
  };
}

describe("server Claude hook management", () => {
  afterEach(() => {
    const missing = missingFakeImpls.splice(0);
    assert.deepStrictEqual(missing, []);
  });

  // Startup order: Claude, then the syncers that need no shared Node path, then
  // the shared-Node syncers once the startup Node lookup has resolved.
  const IMMEDIATE_SYNC_CALLS = ["deepseek-harness", "opencode", "mimocode", "openclaw", "hermes"];
  const SHARED_NODE_SYNC_CALLS = [
    "gemini", "antigravity", "cursor", "copilot", "codebuddy", "workbuddy", "grok-build",
    "kiro", "kirocrew", "kiro-desktop", "kimi", "qwen", "zcode", "codewhale", "codex",
    "pi", "omp", "qoder", "reasonix", "qoderwork", "traecode", "qwenwork", "minimax",
  ];

  it("startup syncs Claude hooks and starts watcher when automatic management is enabled", async () => {
    const { api, syncCalls, getWatcher } = makeServer({
      manageClaudeHooksAutomatically: true,
    });

    api.startHttpServer();
    await api.whenStartupIntegrationsSynced();

    assert.deepStrictEqual(syncCalls, ["claude", ...IMMEDIATE_SYNC_CALLS, ...SHARED_NODE_SYNC_CALLS]);
    assert.ok(getWatcher(), "watcher should start when management is enabled");
  });

  it("startup skips Hermes plugin sync quietly when Hermes is not installed", async () => {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    try {
      const { api, syncCalls, getWatcher } = makeServer({
        manageClaudeHooksAutomatically: true,
        syncHermesPluginImpl: undefined,
        isHermesInstalledImpl: () => false,
      });

      api.startHttpServer();
      await api.whenStartupIntegrationsSynced();

      assert.deepStrictEqual(syncCalls, ["claude", "deepseek-harness", "opencode", "mimocode", "openclaw", ...SHARED_NODE_SYNC_CALLS]);
      assert.ok(getWatcher(), "watcher should start when management is enabled");
      assert.strictEqual(warnings.some((line) => /Hermes/i.test(line)), false);
    } finally {
      console.warn = originalWarn;
    }
  });

  it("startup skips Claude sync/watcher but still syncs other agents when automatic management is disabled", async () => {
    const { api, syncCalls, getWatcher } = makeServer({
      manageClaudeHooksAutomatically: false,
    });

    api.startHttpServer();
    await api.whenStartupIntegrationsSynced();

    assert.deepStrictEqual(syncCalls, [...IMMEDIATE_SYNC_CALLS, ...SHARED_NODE_SYNC_CALLS]);
    assert.strictEqual(getWatcher(), null);
  });

  it("startup skips automatic hook/plugin sync for disabled agents", async () => {
    const disabled = new Set(["gemini-cli", "antigravity-cli", "cursor-agent", "kiro-cli", "opencode", "pi", "openclaw"]);
    const { api, syncCalls, getWatcher } = makeServer({
      isAgentEnabled: (agentId) => !disabled.has(agentId),
    });

    api.startHttpServer();
    await api.whenStartupIntegrationsSynced();

    assert.deepStrictEqual(syncCalls, ["claude", "deepseek-harness", "mimocode", "hermes", "copilot", "codebuddy", "workbuddy", "grok-build", "kirocrew", "kiro-desktop", "kimi", "qwen", "zcode", "codewhale", "codex", "omp", "qoder", "reasonix", "qoderwork", "traecode", "qwenwork", "minimax"]);
    assert.ok(getWatcher(), "Claude watcher should still start when Claude is enabled");
  });

  it("startup skips Claude hook sync and watcher when Claude Code is disabled", async () => {
    const { api, syncCalls, getWatcher } = makeServer({
      isAgentEnabled: (agentId) => agentId !== "claude-code",
    });

    api.startHttpServer();
    await api.whenStartupIntegrationsSynced();

    assert.deepStrictEqual(syncCalls, [...IMMEDIATE_SYNC_CALLS, ...SHARED_NODE_SYNC_CALLS]);
    assert.strictEqual(getWatcher(), null);
  });

  it("startup node lookup: resolves the Node path once for the whole startup sync", async () => {
    let lookups = 0;
    const { api, syncCalls } = makeServer({
      resolveNodeBinAsyncImpl: async () => {
        lookups += 1;
        return "/shared/node";
      },
    });

    api.startHttpServer();
    await api.whenStartupIntegrationsSynced();

    assert.strictEqual(lookups, 1);
    assert.deepStrictEqual(syncCalls, ["claude", ...IMMEDIATE_SYNC_CALLS, ...SHARED_NODE_SYNC_CALLS]);
  });

  it("startup node lookup: the synced signal resolves only after the shared-Node syncers ran", async () => {
    let releaseLookup = null;
    const { api, syncCalls } = makeServer({
      resolveNodeBinAsyncImpl: () => new Promise((resolve) => { releaseLookup = resolve; }),
    });

    let settled = false;
    const synced = api.whenStartupIntegrationsSynced().then(() => { settled = true; });
    api.startHttpServer();
    await Promise.resolve();
    assert.strictEqual(settled, false);
    assert.deepStrictEqual(syncCalls, ["claude", ...IMMEDIATE_SYNC_CALLS]);

    releaseLookup("/shared/node");
    await synced;

    assert.strictEqual(settled, true);
    assert.strictEqual(syncCalls.includes("gemini"), true);
  });

  it("startup node lookup: cleanup before the queued startup callback runs leaves every syncer untouched", async () => {
    let queuedStartup = null;
    const { api, syncCalls } = makeServer({ setImmediate: (fn) => { queuedStartup = fn; } });

    api.startHttpServer();
    assert.deepStrictEqual(syncCalls, []);
    assert.strictEqual(typeof queuedStartup, "function");

    api.cleanup();
    await api.whenStartupIntegrationsSynced();
    queuedStartup();
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepStrictEqual(syncCalls, []);
  });

  it("startup node lookup: cleanup during the Node lookup runs no shared-Node syncer and settles the signal", async () => {
    let releaseLookup = null;
    const { api, syncCalls } = makeServer({
      resolveNodeBinAsyncImpl: () => new Promise((resolve) => { releaseLookup = resolve; }),
    });

    api.startHttpServer();
    assert.deepStrictEqual(syncCalls, ["claude", ...IMMEDIATE_SYNC_CALLS]);

    api.cleanup();
    await api.whenStartupIntegrationsSynced();
    releaseLookup("/shared/node");
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepStrictEqual(syncCalls, ["claude", ...IMMEDIATE_SYNC_CALLS]);
  });

  it("startup node lookup: cancelling after the startup callback was queued runs no syncer", async () => {
    let queuedStartup = null;
    const { api, syncCalls } = makeServer({ setImmediate: (fn) => { queuedStartup = fn; } });

    api.startHttpServer();
    api.cancelStartupIntegrationSync();
    assert.strictEqual(typeof queuedStartup, "function");

    queuedStartup();
    await api.whenStartupIntegrationsSynced();
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepStrictEqual(syncCalls, []);
  });

  it("startup node lookup: a dynamic port whose runtime write fails still settles the synced signal", async () => {
    const { api, syncCalls } = makeServer({
      getPortCandidates: () => [24567],
      writeRuntimeConfig: () => false,
    });

    assert.strictEqual(await api.startHttpServer(), null);
    await api.whenStartupIntegrationsSynced();
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepStrictEqual(syncCalls, []);
  });

  it("startup node lookup: a final bind failure still settles the synced signal", async () => {
    const { api, syncCalls } = makeServer({
      getPortCandidates: () => [23333, 23334],
      // Every candidate reports EADDRINUSE asynchronously, as a real net.Server
      // would when another process holds the port.
      createHttpServer: () => {
        const server = new EventEmitter();
        server.listen = (port) => {
          process.nextTick(() => {
            const err = new Error(`listen EADDRINUSE: address already in use 127.0.0.1:${port}`);
            err.code = "EADDRINUSE";
            server.emit("error", err);
          });
        };
        server.close = () => {};
        return server;
      },
    });

    assert.strictEqual(await api.startHttpServer(), null);
    await api.whenStartupIntegrationsSynced();
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepStrictEqual(syncCalls, []);
  });

  it("startup node lookup: a rejected startup round warns once and still settles the synced signal", async () => {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => warnings.push(args.map(String).join(" "));
    try {
      const { api } = makeServer({
        shouldSyncAgentIntegration: (agentId) => {
          if (agentId === "claude-code") throw new Error("prefs unreadable");
          return true;
        },
      });

      api.startHttpServer();
      await api.whenStartupIntegrationsSynced();

      assert.deepStrictEqual(warnings, ["Clawd: startup integration sync failed: prefs unreadable"]);
    } finally {
      console.warn = originalWarn;
    }
  });

  it("stopClaudeSettingsWatcher is safe to call repeatedly", () => {
    const { api, getWatcher } = makeServer();

    const started = api.startClaudeSettingsWatcher();
    const watcher = getWatcher();
    const firstStop = api.stopClaudeSettingsWatcher();
    const secondStop = api.stopClaudeSettingsWatcher();

    assert.strictEqual(started, true);
    assert.ok(watcher);
    assert.strictEqual(firstStop, true);
    assert.strictEqual(secondStop, false);
    assert.strictEqual(watcher.closeCalls, 1);
  });

  it("watcher no longer re-syncs after it has been stopped", async () => {
    const { api, syncCalls, timers, getWatcher, setSettingsRaw } = makeServer();

    api.startClaudeSettingsWatcher();
    api.stopClaudeSettingsWatcher();
    setSettingsRaw('{"hooks":{}}');
    getWatcher().emitChange("settings.json");
    await timers.advance(10_000);

    assert.deepStrictEqual(syncCalls, []);
  });

  it("watcher re-syncs when PermissionRequest hook disappears but command hooks remain", async () => {
    const { api, syncCalls, timers, getWatcher, setSettingsRaw } = makeServer();

    api.startClaudeSettingsWatcher();
    await timers.advance(0); // consume the initial (healthy) startup check first

    setSettingsRaw(JSON.stringify({
      hooks: {
        Stop: [
          {
            matcher: "",
            hooks: [{ type: "command", command: `node "${EXPECTED_HOOK_SCRIPT_PATH}" Stop` }],
          },
        ],
      },
    }));
    getWatcher().emitChange("settings.json");
    await timers.advance(1000);

    assert.deepStrictEqual(syncCalls, ["claude"]);
  });

  it("watcher re-syncs when PermissionRequest hook points to the wrong port", async () => {
    const { api, syncCalls, timers, getWatcher, setSettingsRaw } = makeServer();

    api.startClaudeSettingsWatcher();
    await timers.advance(0);

    setSettingsRaw(JSON.stringify({
      hooks: {
        Stop: [
          {
            matcher: "",
            hooks: [{ type: "command", command: `node "${EXPECTED_HOOK_SCRIPT_PATH}" Stop` }],
          },
        ],
        PermissionRequest: [
          {
            matcher: "",
            hooks: [{ type: "http", url: "http://127.0.0.1:23335/permission", timeout: 600 }],
          },
        ],
      },
    }));
    getWatcher().emitChange("settings.json");
    await timers.advance(1000);

    assert.deepStrictEqual(syncCalls, ["claude"]);
  });

  it("records suspicious-shrink guard status when watcher skips automatic Claude repair", async () => {
    const notices = [];
    const { api, syncCalls, timers, getWatcher, setSettingsRaw } = makeServer({
      notifySuspiciousShrink: (before, after, notice) => notices.push({ before, after, notice }),
    });
    setSettingsRaw(JSON.stringify(healthyClaudeSettingsWithThirdPartyHook()));

    api.startClaudeSettingsWatcher();
    await timers.advance(0); // seeds the trusted baseline from the rich healthy fixture

    setSettingsRaw(JSON.stringify({ skipDangerousModePermissionPrompt: true }));
    getWatcher().emitChange("settings.json");
    await timers.advance(1000);

    assert.deepStrictEqual(syncCalls, []);
    assert.strictEqual(notices.length, 1);
    assert.strictEqual(notices[0].notice.type, "suspicious-shrink");
    assert.strictEqual(notices[0].before.keyCount, 5);
    assert.strictEqual(notices[0].after.keyCount, 1);
    assert.deepStrictEqual(api.getClaudeHookGuardStatus(), notices[0].notice);

    await api.repairIntegrationForAgent("claude-code");
    assert.strictEqual(api.getClaudeHookGuardStatus(), null);

    // The underlying file is still shrunk (the stub above never actually
    // fixed it) — periodic ticks must keep skipping auto-repair but must NOT
    // re-pop the same notification every cycle (#657 plan §4.6). The guard
    // notice then goes stale on its own TTL once nothing new is happening.
    await timers.advance(31 * 60 * 1000);
    assert.strictEqual(notices.length, 1, "must not re-notify every periodic cycle for the same persisting shrink");
    assert.strictEqual(api.getClaudeHookGuardStatus(), null, "the notice must go stale via its own TTL once nothing new re-triggers it");
  });

  it("keeps suspicious-shrink guard status when Claude repair fails and clears it on cleanup", async () => {
    const { api, timers, getWatcher, setSettingsRaw } = makeServer({
      syncClawdHooksImpl: () => ({ status: "error", message: "write failed" }),
    });
    setSettingsRaw(JSON.stringify(healthyClaudeSettingsWithThirdPartyHook()));

    api.startClaudeSettingsWatcher();
    await timers.advance(0);

    setSettingsRaw(JSON.stringify({ skipDangerousModePermissionPrompt: true }));
    getWatcher().emitChange("settings.json");
    await timers.advance(1000);
    const guard = api.getClaudeHookGuardStatus();
    assert.ok(guard);

    const repairResult = await api.repairIntegrationForAgent("claude-code");
    assert.deepStrictEqual(repairResult, { status: "error", message: "write failed" });
    assert.deepStrictEqual(api.getClaudeHookGuardStatus(), guard);

    api.cleanup();
    assert.strictEqual(api.getClaudeHookGuardStatus(), null);
  });

  it("watcher ignores settings changes when both command and PermissionRequest hooks are intact", async () => {
    const { api, syncCalls, timers, getWatcher } = makeServer();

    api.startClaudeSettingsWatcher();
    await timers.advance(0);
    getWatcher().emitChange("settings.json");
    await timers.advance(1000);

    assert.deepStrictEqual(syncCalls, []);
  });

  it("watcher does not re-sync missing Claude hooks while Claude Code is disabled", async () => {
    let claudeEnabled = true;
    const { api, syncCalls, timers, getWatcher, setSettingsRaw } = makeServer({
      isAgentEnabled: (agentId) => agentId !== "claude-code" || claudeEnabled,
    });

    api.startClaudeSettingsWatcher();
    claudeEnabled = false;
    setSettingsRaw('{"hooks":{}}');
    getWatcher().emitChange("settings.json");
    await timers.advance(1000);

    assert.deepStrictEqual(syncCalls, []);
  });

  it("watcher does not re-sync missing Claude hooks after Claude integration is uninstalled", async () => {
    let shouldSyncClaude = true;
    const { api, syncCalls, timers, getWatcher, setSettingsRaw } = makeServer({
      shouldSyncAgentIntegration: (agentId) => (
        agentId !== "claude-code" || shouldSyncClaude
      ),
    });

    api.startClaudeSettingsWatcher();
    shouldSyncClaude = false;
    setSettingsRaw('{"hooks":{}}');
    getWatcher().emitChange("settings.json");
    await timers.advance(1000);

    assert.deepStrictEqual(syncCalls, []);
  });

  it("getClaudeHookHealthStatus reflects the periodic supervisor's own state, distinct from the guard notice", async () => {
    const { api, timers } = makeServer();

    api.startClaudeSettingsWatcher();
    await timers.advance(0);

    const status = api.getClaudeHookHealthStatus();
    assert.strictEqual(status.status, "healthy");
    assert.ok(Array.isArray(status.issues));
  });

  it("wires the host-Node resolver so an env hook blocked on Node migrates (#874)", async () => {
    // Covers the src/server.js resolveTrustedNodeBin wiring: without it the
    // watcher gets no host resolver, the env hook stays env-hook-node-unresolved,
    // and this test fails. The injected resolveNodeBinAsyncImpl stands in for the
    // real resolveNodeBinAsync (which server-config.test.js covers directly).
    const hostNode = "C:/nodejs/node.exe";
    const envUnresolved = JSON.stringify({
      env: { CLAWD_NODE_BIN: "node", CLAWD_HOOK_PATH: EXPECTED_HOOK_SCRIPT_PATH },
      hooks: {
        Stop: [{ matcher: "", hooks: [{ type: "command", command: '"${CLAWD_NODE_BIN}" "${CLAWD_HOOK_PATH}" Stop', timeout: 5 }] }],
        PermissionRequest: [{ matcher: "", hooks: [{ type: "http", url: "http://127.0.0.1:23333/permission", timeout: 600 }] }],
      },
    });
    const healthy = JSON.stringify({
      hooks: {
        Stop: [{ matcher: "", hooks: [{ type: "command", command: `node "${EXPECTED_HOOK_SCRIPT_PATH}" Stop` }] }],
        PermissionRequest: [{ matcher: "", hooks: [{ type: "http", url: "http://127.0.0.1:23333/permission", timeout: 600 }] }],
      },
    });
    let srv;
    srv = makeServer({
      coreEvents: ["Stop"],
      initialSettingsRaw: envUnresolved,
      existingPaths: [hostNode],
      resolveNodeBinAsyncImpl: async () => hostNode,
      syncClawdHooksImpl: () => {
        srv.syncCalls.push("claude");
        srv.setSettingsRaw(healthy);
      },
    });

    srv.api.startClaudeSettingsWatcher();
    await srv.timers.advance(0);

    assert.strictEqual(srv.api.getClaudeHookHealthStatus().status, "healthy");
    assert.ok(srv.syncCalls.includes("claude"), "the watcher must migrate the env hook via the wired resolver");
  });

  it("disconnect-style restart does not reinstall Claude hooks when management stays disabled", async () => {
    const first = makeServer({ manageClaudeHooksAutomatically: false });
    first.api.startHttpServer();
    await first.api.whenStartupIntegrationsSynced();
    first.api.cleanup();

    const second = makeServer({ manageClaudeHooksAutomatically: false });
    second.api.startHttpServer();
    await second.api.whenStartupIntegrationsSynced();

    const withoutClaude = [...IMMEDIATE_SYNC_CALLS, ...SHARED_NODE_SYNC_CALLS];
    assert.deepStrictEqual(first.syncCalls, withoutClaude);
    assert.deepStrictEqual(second.syncCalls, withoutClaude);
  });

  it("repairIntegrationForAgent uses the Codex official hook repair path", () => {
    const { api, syncCalls } = makeServer();

    const repaired = api.repairIntegrationForAgent("codex");

    assert.strictEqual(repaired, true);
    assert.deepStrictEqual(syncCalls, ["codex-repair"]);
  });

  it("repairIntegrationForAgent('copilot-cli') routes through the standard sync path", () => {
    const { api, syncCalls } = makeServer();

    const repaired = api.repairIntegrationForAgent("copilot-cli");

    assert.strictEqual(repaired, true);
    assert.deepStrictEqual(syncCalls, ["copilot"]);
  });

  it("passes Codex repair options through to the repair implementation", () => {
    const seen = [];
    const { api } = makeServer({
      repairCodexHooksImpl: (options) => {
        seen.push(options);
        return { status: "ok", message: "done" };
      },
    });

    const repaired = api.repairIntegrationForAgent("codex", { forceCodexHooksFeature: true });

    assert.deepStrictEqual(repaired, { status: "ok", message: "done" });
    assert.deepStrictEqual(seen, [{ forceCodexHooksFeature: true }]);
  });

  it("surfaces repair sync failures instead of reporting success", () => {
    const { api } = makeServer({
      syncGeminiHooksImpl: () => {
        throw new Error("permission denied");
      },
    });

    const repaired = api.repairIntegrationForAgent("gemini-cli");

    assert.strictEqual(repaired.status, "error");
    assert.match(repaired.message, /permission denied/);
  });
});

function withPatchedInstallModule(patches, run) {
  const installModule = require("../hooks/install.js");
  const originals = {};
  for (const key of Object.keys(patches)) {
    originals[key] = installModule[key];
    installModule[key] = patches[key];
  }
  const restore = () => {
    for (const key of Object.keys(patches)) {
      installModule[key] = originals[key];
    }
  };
  return Promise.resolve()
    .then(run)
    .then((value) => { restore(); return value; }, (err) => { restore(); throw err; });
}

// Keep the real registration tests independent of the host's Grok install.
function withIsolatedClaudeRegister(run) {
  const { registerHooksAsync } = require("../hooks/install.js");
  const path = require("node:path");
  return withPatchedInstallModule({
    registerHooksAsync: (options) => {
      assert.strictEqual(typeof options.settingsPath, "string");
      return registerHooksAsync({
        ...options,
        homeDir: options.homeDir || path.dirname(options.settingsPath),
        env: {},
      });
    },
  }, run);
}

// These exercise server.js's OWN default queue-backed implementation — every
// other test in this file injects ctx.syncClawdHooksImpl and so never reaches
// it. Passing syncClawdHooksImpl: undefined opts back into the real
// hooks/install.js-backed path (server.js only fills in its queued default
// when the caller hasn't already provided a seam).
describe("server Claude hook operation queue (default, non-injected implementation)", () => {
  it("syncClawdHooks registers hooks and, for startup, also registers the statusline", async () => {
    const calls = [];
    await withPatchedInstallModule({
      registerHooksAsync: async (opts) => { calls.push(["register", opts]); return { added: 1, updated: 0, removed: 0 }; },
      registerClaudeStatusline: (opts) => { calls.push(["statusline", opts]); return { changed: true }; },
    }, async () => {
      const { api } = makeServer({
        syncClawdHooksImpl: undefined,
        claudeQuotaCollectionEnabled: true,
      });
      const result = await api.syncClawdHooks({ source: "startup", automatic: true });
      assert.strictEqual(result.status, "ok");
      assert.deepStrictEqual(calls.map((c) => c[0]), ["register", "statusline"]);
    });
  });

  it("startup keeps Claude usage collection opt-in and removes only a Clawd-owned statusline", async () => {
    const calls = [];
    await withPatchedInstallModule({
      registerHooksAsync: async () => ({ added: 0, updated: 0, removed: 0 }),
      registerClaudeStatusline: () => { calls.push("register"); return { changed: true }; },
      unregisterClaudeStatusline: (opts) => {
        calls.push(["unregister", opts]);
        return { removed: 1, changed: true };
      },
    }, async () => {
      const { api } = makeServer({
        syncClawdHooksImpl: undefined,
        claudeQuotaCollectionEnabled: false,
        clearClaudeStatuslineAuthority: (profileId) => calls.push(["clear-authority", profileId]),
        clearLocalClaudeQuota: () => calls.push(["clear-local-claude-quota"]),
      });
      const result = await api.syncClawdHooks({ source: "startup", automatic: true });
      assert.strictEqual(result.status, "ok");
      assert.deepStrictEqual(calls.map((call) => Array.isArray(call) ? call[0] : call), [
        "unregister",
        "clear-authority",
        "clear-local-claude-quota",
      ]);
    });
  });

  it("explicit Claude quota opt-in refuses to replace a custom statusline", async () => {
    await withPatchedInstallModule({
      registerClaudeStatusline: () => ({
        installed: true,
        changed: false,
        skippedExisting: true,
      }),
    }, async () => {
      const { api } = makeServer({ syncClawdHooksImpl: undefined });
      const result = await api.setClaudeQuotaCollectionEnabled({
        enabled: true,
        source: "settings-quota-collection",
      });
      assert.strictEqual(result.status, "error");
      assert.strictEqual(result.reason, "statusline-occupied");
    });
  });

  it("explicit Claude quota opt-out unregisters through the serialized ownership-safe path", async () => {
    const calls = [];
    await withPatchedInstallModule({
      unregisterClaudeStatusline: (opts) => {
        calls.push(opts);
        return { removed: 1, changed: true };
      },
    }, async () => {
      const { api } = makeServer({
        syncClawdHooksImpl: undefined,
        clearClaudeStatuslineAuthority: (profileId) => calls.push(["clear-authority", profileId]),
        clearLocalClaudeQuota: () => calls.push(["clear-local-claude-quota"]),
      });
      assert.strictEqual(api.isClaudeStatuslineMetadataAllowed(), true);
      const result = await api.setClaudeQuotaCollectionEnabled({
        enabled: false,
        source: "settings-quota-collection",
      });
      assert.strictEqual(result.status, "ok");
      assert.strictEqual(result.removed, 1);
      assert.strictEqual(calls.length, 3);
      assert.strictEqual(calls[0].backup, true);
      assert.deepStrictEqual(calls[1], ["clear-authority", "local"]);
      assert.deepStrictEqual(calls[2], ["clear-local-claude-quota"]);
      assert.strictEqual(api.isClaudeStatuslineMetadataAllowed(), false);
    });
  });

  it("confirmed local coexistence passes the inspected digest through the same operation queue", async () => {
    const calls = [];
    await withPatchedInstallModule({
      registerClaudeStatusline: (opts) => { calls.push(opts); return { installed: true, changed: true, localChained: true }; },
    }, async () => {
      const { api } = makeServer({ syncClawdHooksImpl: undefined });
      const digest = "a".repeat(64);
      const refused = await api.setClaudeQuotaCollectionEnabled({ enabled: true, chainExisting: true });
      assert.strictEqual(refused.status, "error");
      assert.strictEqual(calls.length, 0);
      const result = await api.setClaudeQuotaCollectionEnabled({ enabled: true, chainExisting: true, expectedStatuslineFingerprint: digest });
      assert.strictEqual(result.status, "ok");
      assert.deepStrictEqual(calls, [{
        backup: true,
        silent: true,
        // The injected server context is forwarded so preflight and mutation
        // resolve the same platform/target.
        platform: "win32",
        chainExisting: true,
        expectedStatuslineFingerprint: digest,
      }]);
    });
  });

  it("restores local statusline ingress when an explicit opt-out mutation fails", async () => {
    await withPatchedInstallModule({
      unregisterClaudeStatusline: () => { throw new Error("statusline remove failed"); },
    }, async () => {
      const { api } = makeServer({ syncClawdHooksImpl: undefined });
      assert.strictEqual(api.isClaudeStatuslineMetadataAllowed(), true);
      const result = await api.setClaudeQuotaCollectionEnabled({
        enabled: false,
        source: "settings-quota-collection",
      });
      assert.strictEqual(result.status, "error");
      assert.match(result.message, /statusline remove failed/);
      assert.strictEqual(api.isClaudeStatuslineMetadataAllowed(), true);
    });
  });

  it("lifts prior uninstall suppression after a verified agent enable even when a custom statusline is preserved", async () => {
    const calls = [];
    await withPatchedInstallModule({
      unregisterClaudeStatusline: () => ({ removed: 1, changed: true }),
      registerHooksAsync: async () => ({ added: 0, updated: 0, removed: 0 }),
      registerClaudeStatusline: () => {
        calls.push("statusline-preserved");
        return { installed: true, changed: false, skippedExisting: true };
      },
    }, async () => {
      const { api } = makeServer({ syncClawdHooksImpl: undefined });
      const disabled = await api.setClaudeQuotaCollectionEnabled({ enabled: false });
      assert.strictEqual(disabled.status, "ok");
      assert.strictEqual(api.isClaudeStatuslineMetadataAllowed(), false);

      const enabled = await api.syncClawdHooks({
        source: "settings-agent-enable",
        automatic: false,
      });
      assert.strictEqual(enabled.status, "ok");
      assert.deepStrictEqual(calls, ["statusline-preserved"]);
      assert.strictEqual(api.isClaudeStatuslineMetadataAllowed(), true);
    });
  });

  it("syncClawdHooks skips the statusline for legacy/periodic/doctor/watch sources", async () => {
    for (const source of ["settings", "doctor", "settings-watch", "periodic-health"]) {
      const calls = [];
      await withPatchedInstallModule({
        registerHooksAsync: async () => { calls.push("register"); return { added: 0, updated: 0, removed: 0 }; },
        registerClaudeStatusline: () => { calls.push("statusline"); return { changed: false }; },
      }, async () => {
        const { api } = makeServer({ syncClawdHooksImpl: undefined });
        await api.syncClawdHooks({ source, automatic: false });
        assert.deepStrictEqual(calls, ["register"], source);
      });
    }
  });

  it("syncClawdHooks (Doctor Fix / Settings Install path) does not write when the current source script is missing", async () => {
    const calls = [];
    await withPatchedInstallModule({
      registerHooksAsync: async () => { calls.push("register"); return { added: 1, updated: 0, removed: 0 }; },
    }, async () => {
      const { api } = makeServer({
        syncClawdHooksImpl: undefined,
        fs: {
          watch() { return new FakeWatcher(() => {}); },
          readFileSync() { return "{}"; },
          existsSync() { return false; }, // current packaged source script itself is gone
        },
      });

      const result = await api.syncClawdHooks({ source: "doctor", automatic: false });

      assert.strictEqual(result.status, "error");
      assert.strictEqual(result.reason, "source-script-missing");
      assert.deepStrictEqual(calls, [], "must never write toward a source path that does not exist");
    });
  });

  it("syncClawdHooks (Doctor Fix / Settings Install path) reports failure instead of a blind ok when the write does not verify healthy", async () => {
    await withPatchedInstallModule({
      // The installer "succeeds" (no throw) but structurally can't fix
      // anything — e.g. a permission error silently no-ops the write, or the
      // on-disk command still doesn't match after registerHooksAsync claims
      // success. The fixture is left exactly as broken as it started.
      registerHooksAsync: async () => ({ added: 0, updated: 0, removed: 0 }),
    }, async () => {
      const { api } = makeServer({
        syncClawdHooksImpl: undefined,
        fs: {
          watch() { return new FakeWatcher(() => {}); },
          readFileSync() { return JSON.stringify({ hooks: {} }); }, // no managed hooks at all, before or after
          existsSync(p) { return p === EXPECTED_HOOK_SCRIPT_PATH || p === EXPECTED_AUTO_START_SCRIPT_PATH; },
        },
      });

      const result = await api.syncClawdHooks({ source: "doctor", automatic: false });

      assert.strictEqual(result.status, "error");
      assert.match(result.message, /did not verify healthy/);
      assert.ok(Array.isArray(result.verifyIssues) && result.verifyIssues.length > 0);
    });
  });

  it("syncClawdHooks (Doctor Fix / Settings Install path) reports ok once the write actually verifies healthy", async () => {
    await withPatchedInstallModule({
      registerHooksAsync: async () => ({ added: 1, updated: 0, removed: 0 }),
    }, async () => {
      // Default makeServer() fixture is already healthy for core hooks.
      const { api } = makeServer({ syncClawdHooksImpl: undefined });

      const result = await api.syncClawdHooks({ source: "doctor", automatic: false });

      assert.deepStrictEqual(result, { status: "ok", added: 1, updated: 0, removed: 0 });
    });
  });

  it("uses the injected AppImage resolver context for preflight, mutation, and verify", {
    skip: process.platform === "win32" ? "requires POSIX AppImage executable semantics" : false,
  }, async () => withIsolatedClaudeRegister(async () => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-server-appimage-"));
    const home = path.join(root, "home");
    fs.mkdirSync(home, { recursive: true });
    const settingsPath = path.join(root, "settings.json");
    const materializedRoot = path.join(root, "appimage-hooks");
    try {
      const { api } = makeServer({
        syncClawdHooksImpl: undefined,
        claudeQuotaCollectionEnabled: false,
        clearClaudeStatuslineAuthority: () => {},
        clearLocalClaudeQuota: () => {},
        platform: "linux",
        processEnv: { APPIMAGE: "/opt/Clawd-on-Desk.AppImage", APPDIR: path.resolve(__dirname, "..") },
        homeDir: home,
        materializedRoot,
        claudeSettingsPath: settingsPath,
        fs: undefined, // real fs against the isolated temp paths
      });

      const result = await api.syncClawdHooks({ source: "startup", automatic: true });
      assert.strictEqual(result.status, "ok", JSON.stringify(result));

      const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      const commands = [];
      for (const entries of Object.values(settings.hooks || {})) {
        if (!Array.isArray(entries)) continue;
        for (const entry of entries) {
          for (const hook of Array.isArray(entry.hooks) ? entry.hooks : [entry]) {
            if (hook && typeof hook.command === "string" && hook.command.includes("clawd-hook.js")) {
              commands.push(hook.command);
            }
          }
        }
      }
      assert.ok(commands.length > 0);
      for (const command of commands) {
        assert.ok(command.includes(materializedRoot), command);
        assert.ok(!command.includes(".mount_"), command);
        assert.ok(!command.includes("app.asar.unpacked"), command);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }));

  it("writes and verifies only the controlled Claude settings path", async () => withIsolatedClaudeRegister(async () => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-server-home-"));
    const home = path.join(root, "home");
    const settingsPath = path.join(root, "settings.json");
    try {
      const { api } = makeServer({
        syncClawdHooksImpl: undefined,
        claudeQuotaCollectionEnabled: false,
        homeDir: home,
        claudeSettingsPath: settingsPath,
        fs: undefined, // real fs: ambient default would escape to the real config
      });

      const result = await api.syncClawdHooks({ source: "doctor", automatic: false });
      assert.strictEqual(result.status, "ok", JSON.stringify(result));
      // Reaching "ok" means the post-write verify read the same file the
      // mutation wrote (an ambient verify would have found no hooks and failed).
      assert.ok(fs.existsSync(settingsPath), "hooks must be written to the controlled settings path");
      assert.ok(!fs.existsSync(path.join(home, ".claude", "settings.json")));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }));

  it("never touches an ambient CLAUDE_CONFIG_DIR when a controlled settings path is injected", async () => withIsolatedClaudeRegister(async () => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-server-ambient-"));
    const ambientConfig = path.join(root, "ambient-claude");
    fs.mkdirSync(ambientConfig, { recursive: true });
    const ambientSettings = path.join(ambientConfig, "settings.json");
    const sentinel = '{\n  "hooks": {}\n}\n';
    fs.writeFileSync(ambientSettings, sentinel);
    const settingsPath = path.join(root, "controlled", "settings.json");
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = ambientConfig;
    try {
      const { api } = makeServer({
        syncClawdHooksImpl: undefined,
        claudeQuotaCollectionEnabled: false,
        platform: "win32",
        claudeSettingsPath: settingsPath,
        fs: undefined,
      });

      const result = await api.syncClawdHooks({ source: "doctor", automatic: false });
      assert.strictEqual(result.status, "ok", JSON.stringify(result));
      assert.strictEqual(fs.readFileSync(ambientSettings, "utf8"), sentinel, "ambient CLAUDE_CONFIG_DIR must be untouched");
      assert.ok(fs.existsSync(settingsPath));
    } finally {
      if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
      fs.rmSync(root, { recursive: true, force: true });
    }
  }));

  it("forwards the controlled context into unregisterHooks/statusline", async () => {
    const captured = [];
    await withPatchedInstallModule({
      unregisterHooksAsync: async (opts) => {
        captured.push(["hooks", opts]);
        return { removed: 0, changed: false };
      },
      unregisterClaudeStatusline: (opts) => {
        captured.push(["statusline", opts]);
        return { removed: 0, changed: false };
      },
    }, async () => {
      const { api } = makeServer({
        syncClawdHooksImpl: undefined,
        homeDir: "/tmp/clawd-controlled-home",
        claudeSettingsPath: "/tmp/clawd-controlled-home/.claude/settings.json",
        platform: "linux",
        clearClaudeStatuslineAuthority: () => {},
        clearLocalClaudeQuota: () => {},
      });

      const result = await api.uninstallClaudeHooks({ source: "settings-agent-uninstall", automatic: false });
      assert.strictEqual(result.status, "ok");
      assert.deepStrictEqual(captured.map((entry) => entry[0]), ["hooks", "statusline"]);
      for (const [, opts] of captured) {
        assert.strictEqual(opts.settingsPath, "/tmp/clawd-controlled-home/.claude/settings.json");
        assert.strictEqual(opts.homeDir, "/tmp/clawd-controlled-home");
        assert.strictEqual(opts.platform, "linux");
      }
    });
  });

  it("unregisters only the controlled settings file", async () => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-server-unregister-"));
    const home = path.join(root, "home");
    const settingsPath = path.join(root, "settings.json");
    try {
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(settingsPath, JSON.stringify({
        hooks: {
          Stop: [{ matcher: "", hooks: [{ type: "command", command: `node "${EXPECTED_HOOK_SCRIPT_PATH}" Stop` }] }],
        },
      }));

      const { api } = makeServer({
        syncClawdHooksImpl: undefined,
        homeDir: home,
        claudeSettingsPath: settingsPath,
        fs: undefined,
        clearClaudeStatuslineAuthority: () => {},
        clearLocalClaudeQuota: () => {},
      });

      const result = await api.uninstallClaudeHooks({ source: "settings", automatic: false });
      assert.strictEqual(result.status, "ok");
      const after = fs.readFileSync(settingsPath, "utf8");
      assert.ok(!after.includes("clawd-hook.js"), "managed hook must be removed from the controlled file");
      assert.ok(!fs.existsSync(path.join(home, ".claude", "settings.json")));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("forwards the controlled context into setClaudeAutoStart(false)", async () => {
    const captured = [];
    await withPatchedInstallModule({
      unregisterAutoStart: (opts) => {
        captured.push(opts);
        return true;
      },
    }, async () => {
      const { api } = makeServer({
        syncClawdHooksImpl: undefined,
        homeDir: "/tmp/clawd-autostart-home",
        claudeSettingsPath: "/tmp/clawd-autostart-home/.claude/settings.json",
        platform: "linux",
      });

      const result = await api.setClaudeAutoStart({ enabled: false, source: "auto-start" });
      assert.deepStrictEqual(result, { status: "ok", enabled: false });
      assert.strictEqual(captured.length, 1);
      assert.strictEqual(captured[0].settingsPath, "/tmp/clawd-autostart-home/.claude/settings.json");
      assert.strictEqual(captured[0].homeDir, "/tmp/clawd-autostart-home");
      assert.strictEqual(captured[0].platform, "linux");
    });
  });

  it("fails closed instead of preflighting on a read-only injected fs for AppImage materialization", async () => {
    const path = require("node:path");
    const calls = [];
    await withPatchedInstallModule({
      registerHooksAsync: async () => {
        calls.push("register");
        return { added: 0, updated: 0, removed: 0 };
      },
    }, async () => {
      const { api } = makeServer({
        syncClawdHooksImpl: undefined,
        platform: "linux",
        processEnv: { APPIMAGE: "/opt/Clawd-on-Desk.AppImage", APPDIR: path.resolve(__dirname, "..") },
        homeDir: "/tmp/clawd-injected-fs-home",
        materializedRoot: "/tmp/clawd-injected-fs-home/appimage-hooks",
        // Default makeServer fs is a read-only fake; it must never be used to
        // preflight a target while the real installer materializes another.
      });

      const result = await api.syncClawdHooks({ source: "doctor", automatic: false });
      assert.strictEqual(result.status, "error");
      assert.strictEqual(result.reason, "resolver-fs-inconsistent");
      assert.deepStrictEqual(calls, [], "must not mutate after an inconsistent-fs preflight");
    });
  });

  it("fails closed for a full-capability injected fs that could diverge from the real installer", async () => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-server-divergent-fs-"));
    const settingsPath = path.join(root, "settings.json");
    const registerCalls = [];
    const divergentFs = {
      ...fs,
      readFileSync(target, ...rest) {
        const value = String(target).replace(/\\/g, "/");
        if (value.endsWith("/clawd-hook.js")) return Buffer.from("module.exports = 'divergent';\n");
        return fs.readFileSync(target, ...rest);
      },
    };
    try {
      await withPatchedInstallModule({
        registerHooksAsync: async () => {
          registerCalls.push("register");
          return { added: 0, updated: 0, removed: 0 };
        },
      }, async () => {
        const { api } = makeServer({
          syncClawdHooksImpl: undefined,
          platform: "linux",
          processEnv: { APPIMAGE: "/opt/Clawd-on-Desk.AppImage", APPDIR: path.resolve(__dirname, "..") },
          homeDir: root,
          materializedRoot: path.join(root, "appimage-hooks"),
          claudeSettingsPath: settingsPath,
          fs: divergentFs,
        });

        const result = await api.syncClawdHooks({ source: "doctor", automatic: false });
        assert.strictEqual(result.status, "error");
        assert.strictEqual(result.reason, "resolver-fs-inconsistent");
        assert.deepStrictEqual(registerCalls, [], "must not mutate with a divergent fs");
        assert.strictEqual(fs.existsSync(settingsPath), false, "zero settings mutation");
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails closed with zero settings mutation for a malformed APPIMAGE value", async () => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-server-bad-appimage-"));
    const settingsPath = path.join(root, "settings.json");
    const registerCalls = [];
    try {
      await withPatchedInstallModule({
        registerHooksAsync: async () => {
          registerCalls.push("register");
          return { added: 0, updated: 0, removed: 0 };
        },
      }, async () => {
        const { api } = makeServer({
          syncClawdHooksImpl: undefined,
          platform: "linux",
          processEnv: { APPIMAGE: "   " },
          homeDir: root,
          claudeSettingsPath: settingsPath,
        });

        const result = await api.syncClawdHooks({ source: "doctor", automatic: false });
        assert.strictEqual(result.status, "error");
        assert.strictEqual(result.reason, "invalid-appimage-path");
        assert.deepStrictEqual(registerCalls, []);
        assert.strictEqual(fs.existsSync(settingsPath), false, "zero settings mutation");
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails before any settings mutation when the statusline runtime preflight fails", async () => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-server-statusline-preflight-"));
    const settingsPath = path.join(root, "settings.json");
    const original = JSON.stringify({
      statusLine: { type: "command", command: "~/third-party.sh" },
      hooks: {},
    }, null, 2);
    fs.writeFileSync(settingsPath, original);
    const registerCalls = [];
    try {
      await withPatchedInstallModule({
        registerHooksAsync: async () => {
          registerCalls.push("register");
          return { added: 15, updated: 0, removed: 0 };
        },
        preflightClaudeRuntime: () => ({
          ok: false,
          reason: "source-script-missing",
          message: "statusline dependency missing",
        }),
      }, async () => {
        const { api } = makeServer({
          syncClawdHooksImpl: undefined,
          claudeQuotaCollectionEnabled: true,
          claudeSettingsPath: settingsPath,
          fs: undefined,
          clearClaudeStatuslineAuthority: () => {},
          clearLocalClaudeQuota: () => {},
        });

        const result = await api.syncClawdHooks({ source: "startup", automatic: true });
        assert.strictEqual(result.status, "error");
        assert.strictEqual(result.reason, "source-script-missing");
        assert.deepStrictEqual(registerCalls, [], "must not install hooks before the statusline preflight");
        assert.strictEqual(fs.readFileSync(settingsPath, "utf8"), original, "zero settings mutation");
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("syncClawdHooks (Doctor Fix / Settings Install path) reports failure, not a blind ok, when an unparseable Clawd command remains after write", async () => {
    await withPatchedInstallModule({
      // The installer runs but — like the real installer — never rewrites a
      // Clawd-owned command it could not parse in the first place (blindly
      // rewriting it risks stomping something Clawd does not actually own).
      // Nothing automatically repairable remains, but the config is still
      // visibly broken — must not be reported as a successful Fix/Install.
      registerHooksAsync: async () => ({ added: 0, updated: 0, removed: 0 }),
    }, async () => {
      const { api } = makeServer({
        syncClawdHooksImpl: undefined,
        fs: {
          watch() { return new FakeWatcher(() => {}); },
          readFileSync() {
            return JSON.stringify({
              hooks: {
                Stop: [{ matcher: "", hooks: [{ type: "command", command: '"clawd-hook.js"' }] }],
                PermissionRequest: [{ matcher: "", hooks: [{ type: "http", url: "http://127.0.0.1:23333/permission", timeout: 600 }] }],
              },
            });
          },
          existsSync(p) { return p === EXPECTED_HOOK_SCRIPT_PATH || p === EXPECTED_AUTO_START_SCRIPT_PATH; },
        },
      });

      const result = await api.syncClawdHooks({ source: "doctor", automatic: false });

      assert.strictEqual(result.status, "error");
      assert.match(result.message, /did not verify healthy/);
      assert.ok(
        result.verifyIssues.some((issue) => issue.code === "command-unparseable"),
        JSON.stringify(result.verifyIssues)
      );
    });
  });

  it("syncClawdHooks reports failure when a non-repairable declared core event remains missing", async () => {
    await withPatchedInstallModule({
      registerHooksAsync: async () => ({ added: 0, updated: 0, removed: 0 }),
    }, async () => {
      const { api } = makeServer({
        syncClawdHooksImpl: undefined,
        coreEvents: ["Stop", "PreToolUse"],
      });

      const result = await api.syncClawdHooks({ source: "doctor", automatic: false });

      assert.strictEqual(result.status, "error");
      assert.match(result.message, /did not verify healthy/);
      assert.ok(result.verifyIssues.some((issue) => (
        issue.code === "missing-core-event" && issue.event === "PreToolUse"
      )));
    });
  });

  it("uninstallClaudeHooks removes the statusline only for settings-agent-uninstall/cleanup, not legacy settings", async () => {
    for (const [source, expectStatusline] of [["settings-agent-uninstall", true], ["cleanup", true], ["settings", false]]) {
      const calls = [];
      await withPatchedInstallModule({
        unregisterHooksAsync: async () => { calls.push("unregister"); return { removed: 1, changed: true }; },
        unregisterClaudeStatusline: () => { calls.push("statusline-remove"); return { removed: 1, changed: true }; },
      }, async () => {
        const { api } = makeServer({
          syncClawdHooksImpl: undefined,
          clearClaudeStatuslineAuthority: (profileId) => calls.push(["clear-authority", profileId]),
          clearLocalClaudeQuota: () => calls.push(["clear-local-claude-quota"]),
        });
        const result = await api.uninstallClaudeHooks({ source, automatic: false });
        assert.strictEqual(result.status, "ok");
        assert.deepStrictEqual(calls, expectStatusline
          ? ["unregister", "statusline-remove", ["clear-authority", "local"], ["clear-local-claude-quota"]]
          : ["unregister"], source);
      });
    }
  });

  it("rolls back uninstall suppression when owned statusline removal fails", async () => {
    await withPatchedInstallModule({
      unregisterHooksAsync: async () => ({ removed: 1, changed: true }),
      unregisterClaudeStatusline: () => { throw new Error("owned statusline remove failed"); },
    }, async () => {
      const { api } = makeServer({ syncClawdHooksImpl: undefined });
      assert.strictEqual(api.isClaudeStatuslineMetadataAllowed(), true);
      const result = await api.uninstallClaudeHooks({
        source: "settings-agent-uninstall",
        automatic: false,
      });
      assert.strictEqual(result.status, "error");
      assert.match(result.message, /owned statusline remove failed/);
      assert.strictEqual(api.isClaudeStatuslineMetadataAllowed(), true);
    });
  });

  it("a statusline failure does not fail the overall hooks-sync result", async () => {
    await withPatchedInstallModule({
      registerHooksAsync: async () => ({ added: 1, updated: 0, removed: 0 }),
      registerClaudeStatusline: () => { throw new Error("statusline boom"); },
    }, async () => {
      const { api } = makeServer({ syncClawdHooksImpl: undefined });
      const result = await api.syncClawdHooks({ source: "startup", automatic: true });
      assert.strictEqual(result.status, "ok");
    });
  });

  it("setClaudeAutoStart registers (async, not the sync installer) or unregisters through the same queue", async () => {
    const calls = [];
    let setSettingsRawRef = () => {};
    await withPatchedInstallModule({
      registerHooksAsync: async (opts) => {
        calls.push(["register", opts]);
        // Simulate the installer actually writing a valid auto-start entry —
        // enabling requires requireAutoStart:true in the post-write verify,
        // so it needs to find one on the re-read.
        setSettingsRawRef(JSON.stringify({
          hooks: {
            Stop: [{ matcher: "", hooks: [{ type: "command", command: `node "${EXPECTED_HOOK_SCRIPT_PATH}" Stop` }] }],
            SessionStart: [{ matcher: "", hooks: [{ type: "command", command: `node "${EXPECTED_AUTO_START_SCRIPT_PATH}"` }] }],
            PermissionRequest: [{ matcher: "", hooks: [{ type: "http", url: "http://127.0.0.1:23333/permission", timeout: 600 }] }],
          },
        }));
        return {};
      },
      registerHooks: () => {
        throw new Error("enabling auto-start must use the async installer, not the sync one (blocks the main thread)");
      },
      unregisterAutoStart: () => { calls.push(["unregister"]); return true; },
    }, async () => {
      const { api, setSettingsRaw } = makeServer({ syncClawdHooksImpl: undefined });
      setSettingsRawRef = setSettingsRaw;
      const onResult = await api.setClaudeAutoStart({ enabled: true, source: "auto-start" });
      const offResult = await api.setClaudeAutoStart({ enabled: false, source: "auto-start" });
      assert.deepStrictEqual(onResult, { status: "ok", enabled: true });
      assert.deepStrictEqual(offResult, { status: "ok", enabled: false });
      assert.deepStrictEqual(calls.map((c) => c[0]), ["register", "unregister"]);
    });
  });

  it("setClaudeAutoStart enable does not write when the current packaged source script is missing", async () => {
    const calls = [];
    await withPatchedInstallModule({
      registerHooksAsync: async (opts) => { calls.push(["register", opts]); return {}; },
    }, async () => {
      const { api } = makeServer({
        syncClawdHooksImpl: undefined,
        fs: {
          watch() { return new FakeWatcher(() => {}); },
          readFileSync() { return "{}"; },
          existsSync() { return false; }, // current source script itself is gone
        },
      });

      const result = await api.setClaudeAutoStart({ enabled: true, source: "auto-start" });

      assert.strictEqual(result.status, "error");
      assert.strictEqual(result.reason, "source-script-missing");
      assert.deepStrictEqual(calls, [], "must not attempt a write when the source script is missing");
    });
  });

  it("setClaudeAutoStart enable does not write when only the auto-start source script is missing (core script present)", async () => {
    const calls = [];
    await withPatchedInstallModule({
      registerHooksAsync: async (opts) => { calls.push(["register", opts]); return {}; },
    }, async () => {
      const { api } = makeServer({
        syncClawdHooksImpl: undefined,
        fs: {
          watch() { return new FakeWatcher(() => {}); },
          readFileSync() { return "{}"; },
          existsSync(p) { return p === EXPECTED_HOOK_SCRIPT_PATH; }, // auto-start.js itself is gone
        },
      });

      const result = await api.setClaudeAutoStart({ enabled: true, source: "auto-start" });

      assert.strictEqual(result.status, "error");
      assert.strictEqual(result.reason, "source-script-missing");
      assert.deepStrictEqual(calls, [], "must not write a SessionStart auto-start command toward a script that does not exist");
    });
  });

  it("setClaudeAutoStart enable reports failure when the write does not verify healthy", async () => {
    await withPatchedInstallModule({
      // registerHooksAsync "succeeds" but never actually adds the auto-start
      // entry — the settings fixture is left exactly as before.
      registerHooksAsync: async () => ({}),
    }, async () => {
      const { api } = makeServer({ syncClawdHooksImpl: undefined });

      const result = await api.setClaudeAutoStart({ enabled: true, source: "auto-start" });

      assert.strictEqual(result.status, "error");
      assert.match(result.message, /did not verify healthy/);
    });
  });

  it("serializes syncClawdHooks and setClaudeAutoStart onto the same queue (max concurrency 1)", async () => {
    const order = [];
    await withPatchedInstallModule({
      registerHooksAsync: async () => {
        order.push("hooks-start");
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push("hooks-end");
        return { added: 0, updated: 0, removed: 0 };
      },
    }, async () => {
      const { api } = makeServer({ syncClawdHooksImpl: undefined });
      const p1 = api.syncClawdHooks({ source: "settings", automatic: false });
      const p2 = api.setClaudeAutoStart({ enabled: true, source: "auto-start" });
      await Promise.all([p1, p2]);
      // Both enable's registerHooksAsync call and the plain sync call go
      // through the same underlying installer function now (#657 review:
      // enabling must use the async installer, not a separate sync one) —
      // the queue still only ever runs one at a time, so the second call's
      // hooks-start never interleaves with the first's hooks-end.
      assert.deepStrictEqual(order, ["hooks-start", "hooks-end", "hooks-start", "hooks-end"]);
    });
  });

  it("cleanup() disposes the operation queue so further Claude mutations are rejected", async () => {
    const { api } = makeServer({ syncClawdHooksImpl: undefined });
    api.cleanup();
    const result = await api.syncClawdHooks({ source: "settings", automatic: false });
    assert.strictEqual(result.status, "error");
  });

  it("uninstallIntegrationForAgent('claude-code') routes through the queue-backed default, not a second bare unregister", async () => {
    const calls = [];
    await withPatchedInstallModule({
      unregisterHooksAsync: async () => { calls.push("unregister"); return { removed: 2, changed: true }; },
      unregisterClaudeStatusline: () => { calls.push("statusline-remove"); return { removed: 0, changed: false }; },
    }, async () => {
      const { api } = makeServer({ syncClawdHooksImpl: undefined });
      const result = await api.uninstallIntegrationForAgent("claude-code");
      assert.strictEqual(result.status, "ok");
      assert.strictEqual(result.removed, 2);
      assert.deepStrictEqual(calls, ["unregister", "statusline-remove"]);
    });
  });
});

// main.js exposes autoStartWithClaude as a live getter on the ctx object it
// hands to initServer() (see main.js's _serverCtx) — a runtime Settings
// toggle just flips the underlying variable the getter reads. makeServer()'s
// fixture uses a plain boolean for autoStartWithClaude everywhere else in
// this file, which cannot exercise this: a static boolean is identical
// whether or not the surrounding {...ctx} spread preserved live binding.
// These tests build ctx by hand with a real getter, exactly like main.js, so
// they can actually catch a regression of "{...ctx} freezes the getter."
function makeServerWithLiveAutoStart(initialValue) {
  let liveAutoStart = initialValue;
  const httpFactory = makeFakeHttpFactory();
  const timers = makeFakeClock();
  let lastWatcher = null;
  let settingsRaw = JSON.stringify({
    hooks: {
      Stop: [{ matcher: "", hooks: [{ type: "command", command: `node "${EXPECTED_HOOK_SCRIPT_PATH}" Stop` }] }],
      PermissionRequest: [{ matcher: "", hooks: [{ type: "http", url: "http://127.0.0.1:23333/permission", timeout: 600 }] }],
    },
  });
  const existingPaths = new Set([EXPECTED_HOOK_SCRIPT_PATH, EXPECTED_AUTO_START_SCRIPT_PATH]);

  const ctx = {
    manageClaudeHooksAutomatically: true,
    get autoStartWithClaude() { return liveAutoStart; },
    createHttpServer: httpFactory.createHttpServer,
    setImmediate: (fn) => fn(),
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    now: timers.now,
    getPortCandidates: () => [23333],
    readRuntimePort: () => null,
    writeRuntimeConfig: () => true,
    clearRuntimeConfig: () => true,
    platform: "win32",
    fs: {
      watch(_dir, callback) {
        lastWatcher = new FakeWatcher(callback);
        return lastWatcher;
      },
      readFileSync() { return settingsRaw; },
      existsSync(p) { return existingPaths.has(p); },
    },
  };

  return {
    api: initServer(ctx),
    timers,
    setLiveAutoStart: (v) => { liveAutoStart = v; },
    getWatcher: () => lastWatcher,
    setSettingsRaw: (raw) => { settingsRaw = raw; },
    removeExisting: (p) => existingPaths.delete(p),
  };
}

describe("server Claude hook management — live autoStartWithClaude ctx (#657 follow-up)", () => {
  it("regular sync (Doctor Fix / Settings Install) reflects a runtime autoStartWithClaude toggle, not the value frozen at server startup", async () => {
    const calls = [];
    await withPatchedInstallModule({
      registerHooksAsync: async (opts) => {
        calls.push(opts.autoStart);
        return { added: 0, updated: 0, removed: 0 };
      },
    }, async () => {
      const { api, setLiveAutoStart } = makeServerWithLiveAutoStart(false);

      await api.syncClawdHooks({ source: "doctor", automatic: false });
      assert.deepStrictEqual(calls, [false], "reflects the startup value before any toggle");

      setLiveAutoStart(true); // simulates the user flipping the Settings toggle at runtime
      await api.syncClawdHooks({ source: "doctor", automatic: false });
      assert.deepStrictEqual(calls, [false, true], "must track the CURRENT setting, not the value frozen when the server started");

      setLiveAutoStart(false);
      await api.syncClawdHooks({ source: "doctor", automatic: false });
      assert.deepStrictEqual(calls, [false, true, false], "must track a toggle back off just as well");
    });
  });

  it("watcher's periodic health check reflects a runtime autoStartWithClaude toggle instead of the value frozen at startup", async () => {
    await withPatchedInstallModule({
      // Never actually writes the auto-start entry into settingsRaw — this
      // isolates the assertion to "did the watcher decide requireAutoStart
      // should be true," not "did some other repair side effect also work."
      registerHooksAsync: async () => ({ added: 0, updated: 0, removed: 0 }),
    }, async () => {
      const { api, timers, setLiveAutoStart } = makeServerWithLiveAutoStart(false);

      api.startClaudeSettingsWatcher();
      await timers.advance(0); // consume the startup check: auto-start not required yet, fixture is otherwise healthy
      assert.strictEqual(api.getClaudeHookHealthStatus().status, "healthy");

      // User turns auto-start ON at runtime. No SessionStart auto-start
      // command has ever been written, which the watcher must now notice —
      // proving requireAutoStart tracked the live toggle instead of staying
      // frozen at the startup value (false), which would stay "healthy"
      // forever and never flag or repair a missing/broken auto-start entry.
      setLiveAutoStart(true);
      await timers.advance(5 * 60 * 1000);

      const status = api.getClaudeHookHealthStatus();
      assert.notStrictEqual(status.status, "healthy");
      assert.ok(
        status.issues.some((issue) => issue.code === "auto-start-path-missing"),
        JSON.stringify(status.issues)
      );
    });
  });
});

describe("Codex official hook turn tracking", () => {
  it("resolves Stop to attention when the turn used a tool", () => {
    const turns = new Map();
    resolveCodexOfficialHookState({
      agent_id: "codex",
      hook_source: "codex-official",
      event: "UserPromptSubmit",
      session_id: "codex:s1",
      turn_id: "turn-1",
    }, "thinking", turns);
    resolveCodexOfficialHookState({
      agent_id: "codex",
      hook_source: "codex-official",
      event: "PreToolUse",
      session_id: "codex:s1",
      turn_id: "turn-1",
    }, "working", turns);

    const result = resolveCodexOfficialHookState({
      agent_id: "codex",
      hook_source: "codex-official",
      event: "Stop",
      session_id: "codex:s1",
      turn_id: "turn-1",
    }, "idle", turns);

    assert.deepStrictEqual(result, { state: "attention", drop: false, turnId: "turn-1" });
    assert.strictEqual(turns.size, 0);
  });

  it("resolves Stop to idle when no tool or assistant output was seen", () => {
    const turns = new Map();
    resolveCodexOfficialHookState({
      agent_id: "codex",
      hook_source: "codex-official",
      event: "UserPromptSubmit",
      session_id: "codex:s1",
      turn_id: "turn-1",
    }, "thinking", turns);

    const result = resolveCodexOfficialHookState({
      agent_id: "codex",
      hook_source: "codex-official",
      event: "Stop",
      session_id: "codex:s1",
      turn_id: "turn-1",
    }, "idle", turns);

    assert.deepStrictEqual(result, { state: "idle", drop: false, turnId: "turn-1" });
  });

  it("resolves Stop to attention when a no-tool turn has assistant output", () => {
    const turns = new Map();
    resolveCodexOfficialHookState({
      agent_id: "codex",
      hook_source: "codex-official",
      event: "UserPromptSubmit",
      session_id: "codex:s1",
      turn_id: "turn-1",
    }, "thinking", turns);

    const result = resolveCodexOfficialHookState({
      agent_id: "codex",
      hook_source: "codex-official",
      event: "Stop",
      session_id: "codex:s1",
      turn_id: "turn-1",
      assistant_last_output: "Short answer.",
    }, "idle", turns);

    assert.deepStrictEqual(result, { state: "attention", drop: false, turnId: "turn-1" });
    assert.strictEqual(turns.size, 0);
  });

  it("resolves Stop without a turn id to attention when assistant output is present", () => {
    const result = resolveCodexOfficialHookState({
      agent_id: "codex",
      hook_source: "codex-official",
      event: "Stop",
      session_id: "codex:s1",
      assistant_last_output: "Done.",
    }, "idle", new Map());

    assert.deepStrictEqual(result, { state: "attention", drop: false });
  });

  it("drops stop_hook_active continuations without updating state", () => {
    const turns = new Map([["codex:s1|turn-1", { sessionId: "codex:s1", hadToolUse: true }]]);

    const result = resolveCodexOfficialHookState({
      agent_id: "codex",
      hook_source: "codex-official",
      event: "Stop",
      session_id: "codex:s1",
      turn_id: "turn-1",
      stop_hook_active: true,
    }, "idle", turns);

    assert.deepStrictEqual(result, { state: "idle", drop: true, turnId: "turn-1" });
    assert.strictEqual(turns.size, 0);
  });

  it("resolves subagent Stop to idle and marks it headless", () => {
    const turns = new Map();
    const classifier = {
      registerSession: () => "subagent",
    };

    resolveCodexOfficialHookState({
      agent_id: "codex",
      hook_source: "codex-official",
      event: "UserPromptSubmit",
      session_id: "codex:sub",
      turn_id: "turn-1",
      codex_session_role: "subagent",
    }, "thinking", turns, classifier);
    resolveCodexOfficialHookState({
      agent_id: "codex",
      hook_source: "codex-official",
      event: "PreToolUse",
      session_id: "codex:sub",
      turn_id: "turn-1",
      codex_session_role: "subagent",
    }, "working", turns, classifier);

    const result = resolveCodexOfficialHookState({
      agent_id: "codex",
      hook_source: "codex-official",
      event: "Stop",
      session_id: "codex:sub",
      turn_id: "turn-1",
      codex_session_role: "subagent",
    }, "idle", turns, classifier);

    assert.deepStrictEqual(result, { state: "idle", drop: false, turnId: "turn-1", headless: true });
    assert.strictEqual(turns.size, 0);
  });

  it("keeps turns scoped by session id when turn_id overlaps", () => {
    const turns = new Map();

    resolveCodexOfficialHookState({
      agent_id: "codex",
      hook_source: "codex-official",
      event: "UserPromptSubmit",
      session_id: "codex:root",
      turn_id: "same-turn",
    }, "thinking", turns);
    resolveCodexOfficialHookState({
      agent_id: "codex",
      hook_source: "codex-official",
      event: "PreToolUse",
      session_id: "codex:root",
      turn_id: "same-turn",
    }, "working", turns);
    resolveCodexOfficialHookState({
      agent_id: "codex",
      hook_source: "codex-official",
      event: "UserPromptSubmit",
      session_id: "codex:sub",
      turn_id: "same-turn",
    }, "thinking", turns);

    const subStop = resolveCodexOfficialHookState({
      agent_id: "codex",
      hook_source: "codex-official",
      event: "Stop",
      session_id: "codex:sub",
      turn_id: "same-turn",
    }, "idle", turns);
    const rootStop = resolveCodexOfficialHookState({
      agent_id: "codex",
      hook_source: "codex-official",
      event: "Stop",
      session_id: "codex:root",
      turn_id: "same-turn",
    }, "idle", turns);

    assert.deepStrictEqual(subStop, { state: "idle", drop: false, turnId: "same-turn" });
    assert.deepStrictEqual(rootStop, { state: "attention", drop: false, turnId: "same-turn" });
    assert.strictEqual(turns.size, 0);
  });

  it("uses the canonical profile session for turns and classifier state when raw ids overlap", () => {
    const turns = new Map();
    const roles = new Map();
    const classifier = {
      registerSession(sessionId, { hookRole }) {
        if (hookRole === "subagent" || hookRole === "root") roles.set(sessionId, hookRole);
        return roles.get(sessionId) || "unknown";
      },
    };
    const raw = "copied-session";
    const a = makeSessionKey({ profileId: "profile-a", rawSessionId: raw });
    const b = makeSessionKey({ profileId: "profile-b", rawSessionId: raw });
    const base = {
      agent_id: "codex",
      hook_source: "codex-official",
      session_id: raw,
      turn_id: "same-turn",
    };

    resolveCodexOfficialHookState({
      ...base,
      event: "UserPromptSubmit",
      codex_session_role: "subagent",
    }, "thinking", turns, classifier, a);
    resolveCodexOfficialHookState({
      ...base,
      event: "PreToolUse",
      codex_session_role: "subagent",
    }, "working", turns, classifier, a);
    resolveCodexOfficialHookState({
      ...base,
      event: "UserPromptSubmit",
      codex_session_role: "root",
    }, "thinking", turns, classifier, b);

    const bStop = resolveCodexOfficialHookState({
      ...base,
      event: "Stop",
      codex_session_role: "root",
    }, "idle", turns, classifier, b);
    assert.strictEqual(turns.has(`${a}|same-turn`), true);
    assert.strictEqual(turns.has(`${b}|same-turn`), false);
    const aStop = resolveCodexOfficialHookState({
      ...base,
      event: "Stop",
      codex_session_role: "subagent",
    }, "idle", turns, classifier, a);

    assert.deepStrictEqual(bStop, { state: "idle", drop: false, turnId: "same-turn" });
    assert.deepStrictEqual(aStop, { state: "idle", drop: false, turnId: "same-turn", headless: true });
    assert.deepStrictEqual([...roles.keys()].sort(), [a, b].sort());
    assert.strictEqual(turns.size, 0);
  });

  it("normalizes official turn ids before ledger and runtime propagation", () => {
    const turns = new Map();
    const result = resolveCodexOfficialHookState({
      agent_id: "codex",
      hook_source: "codex-official",
      event: "UserPromptSubmit",
      session_id: "codex:s1",
      turn_id: "  turn-normalized  ",
    }, "thinking", turns);

    assert.strictEqual(result.turnId, "turn-normalized");
    assert.strictEqual(turns.has("codex:s1|turn-normalized"), true);

    const rejected = resolveCodexOfficialHookState({
      agent_id: "codex",
      hook_source: "codex-official",
      event: "UserPromptSubmit",
      session_id: "codex:s2",
      turn_id: "x".repeat(257),
    }, "thinking", turns);
    assert.strictEqual(rejected.turnId, undefined);
  });

  it("prunes the oldest tracked turns when the cap is exceeded", () => {
    const turns = new Map();
    for (let i = 0; i < MAX_CODEX_OFFICIAL_TURNS + 3; i++) {
      resolveCodexOfficialHookState({
        agent_id: "codex",
        hook_source: "codex-official",
        event: "UserPromptSubmit",
        session_id: "codex:s1",
        turn_id: `turn-${i}`,
      }, "thinking", turns);
    }

    assert.strictEqual(turns.size, MAX_CODEX_OFFICIAL_TURNS);
    assert.strictEqual(turns.has("codex:s1|turn-0"), false);
    assert.strictEqual(turns.has("codex:s1|turn-1"), false);
    assert.strictEqual(turns.has("codex:s1|turn-2"), false);
    assert.strictEqual(turns.has(`codex:s1|turn-${MAX_CODEX_OFFICIAL_TURNS + 2}`), true);
  });
});

// #1250: extra Claude config folders (CLAUDE_CONFIG_DIR profiles) get the same
// hook set as the primary folder, through the same queue, with per-folder
// verify. Real installer against temp folders; env is isolated so the host's
// own CLAUDE_CONFIG_DIR / node discovery never leaks in. The Claude version
// and Node path are pinned too so the hook form follows the platform instead
// of the host's installed Claude Code: Windows normally writes exec form (an
// ambient CLAWD_WSL_DISTRO still bypasses the injected env and forces legacy),
// POSIX writes the legacy command form.
function withIsolatedClaudeProfileRegister(run) {
  const { registerHooksAsync } = require("../hooks/install.js");
  return withPatchedInstallModule({
    registerHooksAsync: (options) => registerHooksAsync({
      ...options,
      env: {},
      claudeVersionInfo: { version: "2.1.235", source: "test", status: "known" },
      nodeBin: process.execPath,
    }),
  }, run);
}

function clawdHookCommandCount(settingsPath) {
  const fs = require("node:fs");
  const { claudeHookHasMarker } = require("../hooks/json-utils");
  if (!fs.existsSync(settingsPath)) return 0;
  const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  let count = 0;
  for (const entries of Object.values(settings.hooks || {})) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      for (const hook of Array.isArray(entry.hooks) ? entry.hooks : [entry]) {
        if (!hook) continue;
        if (claudeHookHasMarker(hook, "clawd-hook.js")) count++;
      }
    }
  }
  return count;
}

describe("server Claude hooks across extra config folders", () => {
  function setup(overrides = {}) {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-server-profiles-"));
    const home = path.join(root, "home");
    const primary = path.join(home, ".claude");
    const work = path.join(home, ".claude-work");
    fs.mkdirSync(primary, { recursive: true });
    fs.mkdirSync(work, { recursive: true });
    let configDirs = [{ dir: work, label: "" }];
    const watcherCalls = [];
    const { api } = makeServer({
      syncClawdHooksImpl: undefined,
      claudeQuotaCollectionEnabled: false,
      homeDir: home,
      claudeSettingsPath: path.join(primary, "settings.json"),
      fs: { ...fs, watch: (_dir, callback) => new FakeWatcher(callback) },
      getClaudeConfigDirs: () => configDirs,
      createClaudeSettingsWatcherImpl: ({ claudeSettingsDir: dir }) => ({
        start: () => watcherCalls.push(["start", dir]),
        stop: () => watcherCalls.push(["stop", dir]),
        getHealthStatus: () => ({ status: "healthy", issues: [] }),
      }),
      ...overrides,
    });
    return {
      api,
      root,
      home,
      primary,
      work,
      settings: (dir) => path.join(dir, "settings.json"),
      setConfigDirs: (next) => { configDirs = next; },
      watcherCalls,
      cleanup: () => {
        api.cleanup();
        fs.rmSync(root, { recursive: true, force: true });
      },
    };
  }

  it("installs and verifies hooks in every listed folder, statusline left to the primary", async () => withIsolatedClaudeProfileRegister(async () => {
    const t = setup();
    try {
      const result = await t.api.syncClawdHooks({ source: "startup", automatic: true });
      assert.strictEqual(result.status, "ok", JSON.stringify(result));
      assert.ok(clawdHookCommandCount(t.settings(t.primary)) > 0);
      assert.ok(clawdHookCommandCount(t.settings(t.work)) > 0);
      assert.deepStrictEqual(result.configDirs.map((entry) => [entry.dir, entry.status]), [[t.work, "ok"]]);
      const work = JSON.parse(require("node:fs").readFileSync(t.settings(t.work), "utf8"));
      assert.strictEqual(work.statusLine, undefined);
    } finally {
      t.cleanup();
    }
  }));

  it("reports a missing extra folder without failing the primary install", async () => withIsolatedClaudeProfileRegister(async () => {
    const t = setup();
    try {
      const gone = require("node:path").join(t.home, ".claude-gone");
      t.setConfigDirs([{ dir: gone, label: "" }]);
      const result = await t.api.syncClawdHooks({ source: "doctor", automatic: false });
      assert.strictEqual(result.status, "ok", JSON.stringify(result));
      assert.deepStrictEqual(result.configDirs.map((entry) => [entry.dir, entry.reason]), [[gone, "config-dir-missing"]]);
      assert.strictEqual(require("node:fs").existsSync(gone), false);
    } finally {
      t.cleanup();
    }
  }));

  it("adds and removes one folder without touching the primary", async () => withIsolatedClaudeProfileRegister(async () => {
    const t = setup();
    try {
      t.setConfigDirs([]);
      await t.api.syncClawdHooks({ source: "startup", automatic: true });
      const primaryBefore = require("node:fs").readFileSync(t.settings(t.primary), "utf8");

      const added = await t.api.installClaudeConfigDir(t.work);
      assert.strictEqual(added.status, "ok", JSON.stringify(added));
      assert.ok(clawdHookCommandCount(t.settings(t.work)) > 0);

      const removed = await t.api.uninstallClaudeConfigDir(t.work);
      assert.strictEqual(removed.status, "ok", JSON.stringify(removed));
      assert.strictEqual(clawdHookCommandCount(t.settings(t.work)), 0);
      assert.strictEqual(require("node:fs").readFileSync(t.settings(t.primary), "utf8"), primaryBefore);

      assert.strictEqual((await t.api.uninstallClaudeConfigDir(t.primary)).reason, "primary-config-dir");
      assert.strictEqual((await t.api.installClaudeConfigDir(t.primary)).primary, true);
    } finally {
      t.cleanup();
    }
  }));

  it("uninstalls Clawd's hooks from every listed folder", async () => withIsolatedClaudeProfileRegister(async () => {
    const t = setup();
    try {
      await t.api.syncClawdHooks({ source: "startup", automatic: true });
      const result = await t.api.uninstallClaudeHooks({ source: "settings-agent-uninstall", automatic: false });
      assert.strictEqual(result.status, "ok", JSON.stringify(result));
      assert.strictEqual(clawdHookCommandCount(t.settings(t.primary)), 0);
      assert.strictEqual(clawdHookCommandCount(t.settings(t.work)), 0);
      assert.deepStrictEqual(result.configDirs.map((entry) => [entry.dir, entry.status]), [[t.work, "ok"]]);
    } finally {
      t.cleanup();
    }
  }));

  function subscribeConfigDirWatchers(controller, server) {
    const fs = require("node:fs");
    const path = require("node:path");
    const vm = require("node:vm");
    const source = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
    // Run the actual composition-root subscription without loading Electron.
    const start = source.indexOf("function _claudeConfigDirWatcherKey(");
    const end = source.indexOf("let _remoteSshInstallationIdentity =", start);
    assert.ok(start >= 0 && end > start, "main must subscribe to committed config folder changes");
    vm.runInNewContext(source.slice(start, end), {
      ...require("../hooks/claude-config-dirs"),
      _settingsController: controller,
      _server: server,
    });
  }

  it("PR #1329 follow-up: starts an added folder watcher after prefs commit, ignoring label-only changes", async () => withIsolatedClaudeProfileRegister(async () => {
    const { createSettingsController } = require("../src/settings-controller");
    const prefs = require("../src/prefs");
    const path = require("node:path");
    let controller;
    const t = setup({ getClaudeConfigDirs: () => controller ? controller.get("agents")["claude-code"].configDirs : [] });
    try {
      const prefsPath = path.join(t.root, "prefs.json");
      controller = createSettingsController({
        prefsPath,
        injectedDeps: {
          primaryClaudeConfigDir: t.primary,
          installClaudeConfigDir: async (dir) => {
            const result = await t.api.installClaudeConfigDir(dir);
            assert.deepStrictEqual(t.watcherCalls, [], "no extra watcher before commit");
            return result;
          },
          uninstallClaudeConfigDir: (dir) => t.api.uninstallClaudeConfigDir(dir),
        },
      });
      let syncs = 0;
      subscribeConfigDirWatchers(controller, {
        syncClaudeConfigDirWatchers() {
          syncs++;
          assert.deepStrictEqual(prefs.load(prefsPath).snapshot.agents, controller.get("agents"));
          t.api.syncClaudeConfigDirWatchers();
        },
      });
      t.api.startClaudeSettingsWatcher();
      const added = await controller.applyCommand("addClaudeConfigDir", { dir: t.work });
      assert.strictEqual(added.status, "ok", JSON.stringify(added));
      assert.strictEqual(added.installed, true);
      assert.deepStrictEqual(t.watcherCalls, [["start", t.work]]);
      assert.strictEqual(syncs, 1);
      const renamed = await controller.applyCommand("setClaudeConfigDirLabel", { dir: t.work, label: "Job" });
      assert.strictEqual(renamed.status, "ok");
      const toggled = await controller.applyCommand("setAgentFlag", { agentId: "codex", flag: "permissionsEnabled", value: false });
      assert.strictEqual(toggled.status, "ok");
      assert.strictEqual(controller.get("agents").codex.permissionsEnabled, false);
      assert.strictEqual(syncs, 1, "labels and unrelated agent flags do not reconcile watchers");
      const removed = await controller.applyCommand("removeClaudeConfigDir", { dir: t.work });
      assert.strictEqual(removed.status, "ok", JSON.stringify(removed));
      assert.strictEqual(syncs, 2);
      assert.deepStrictEqual(t.watcherCalls, [["start", t.work], ["stop", t.work]]);
    } finally {
      t.cleanup();
    }
  }));

  it("PR #1329 follow-up: normalizes folder comparisons and skips locked prefs subscriptions", () => {
    const path = require("node:path");
    const work = path.resolve("profile-work");
    const personal = path.resolve("profile-personal");
    let agents = { "claude-code": { configDirs: [{ dir: work, label: "Job" }, { dir: personal }] } };
    let locked = false;
    let listener;
    let syncs = 0;
    subscribeConfigDirWatchers({
      get: () => agents,
      isLocked: () => locked,
      subscribeKey(key, callback) { assert.strictEqual(key, "agents"); listener = callback; },
    }, { syncClaudeConfigDirWatchers: () => syncs++ });
    const notify = (configDirs) => {
      agents = { "claude-code": { configDirs } };
      listener(agents, { agents });
    };
    notify([{ dir: work + path.sep, label: "Other" }, { dir: personal }]);
    assert.strictEqual(syncs, 0);
    notify([{ dir: personal }, { dir: work, label: "Other" }]);
    assert.strictEqual(syncs, 0, "reordering extra folders must not reconcile watchers");
    const differentlyCasedWork = path.resolve("PROFILE-WORK");
    notify([{ dir: personal }, { dir: differentlyCasedWork, label: "Other" }]);
    const caseChangeSyncs = process.platform === "darwin" || process.platform === "win32" ? 0 : 1;
    assert.strictEqual(syncs, caseChangeSyncs, "case-only changes follow the host's folder comparison rules");
    locked = true;
    notify([]);
    assert.strictEqual(syncs, caseChangeSyncs);
    locked = false;
    notify([]);
    assert.strictEqual(syncs, caseChangeSyncs + 1, "a locked change must not advance the committed directory baseline");
  });

  it("PR #1329 follow-up: retries the same folder change after watcher synchronization throws", () => {
    const path = require("node:path");
    let listener;
    let attempts = 0;
    subscribeConfigDirWatchers({
      get: () => ({ "claude-code": { configDirs: [] } }),
      isLocked: () => false,
      subscribeKey(key, callback) { assert.strictEqual(key, "agents"); listener = callback; },
    }, {
      syncClaudeConfigDirWatchers() {
        attempts++;
        if (attempts === 1) throw new Error("watcher synchronization failed");
      },
    });
    const agents = { "claude-code": { configDirs: [{ dir: path.resolve("profile-work") }] } };
    assert.throws(() => listener(agents), /watcher synchronization failed/);
    listener(agents);
    assert.strictEqual(attempts, 2, "the failed sync must leave the previous comparison baseline intact");
    listener(agents);
    assert.strictEqual(attempts, 2, "a successful sync advances the baseline");
  });

  it("PR #1329 follow-up: reconciles extra watchers only while the primary watcher is running", () => {
    const t = setup();
    try {
      t.api.syncClaudeConfigDirWatchers();
      assert.deepStrictEqual(t.watcherCalls, []);
      t.api.startClaudeSettingsWatcher();
      assert.deepStrictEqual(t.watcherCalls, [["start", t.work]]);
      t.api.stopClaudeSettingsWatcher();
      t.api.syncClaudeConfigDirWatchers();
      assert.deepStrictEqual(t.watcherCalls, [["start", t.work], ["stop", t.work]]);
    } finally {
      t.cleanup();
    }
  });

  for (const fails of [false, true]) {
    it(`PR #1329 follow-up: stops a folder watcher before uninstall${fails ? " and restores it on failure" : " until successful prefs removal"}`, async () => {
      const t = setup();
      try {
        t.api.startClaudeSettingsWatcher();
        await withPatchedInstallModule({
          unregisterHooksAsync: async () => {
            assert.deepStrictEqual(t.watcherCalls, [["start", t.work], ["stop", t.work]], "stop before touching settings");
            if (fails) throw new Error("settings.json is not writable");
            return { removed: 1, changed: true };
          },
        }, async () => {
          const result = await t.api.uninstallClaudeConfigDir(t.work);
          assert.strictEqual(result.status, fails ? "error" : "ok");
          assert.deepStrictEqual(t.watcherCalls, fails
            ? [["start", t.work], ["stop", t.work], ["start", t.work]]
            : [["start", t.work], ["stop", t.work]]);
          if (!fails) {
            t.setConfigDirs([]);
            t.api.syncClaudeConfigDirWatchers();
            assert.strictEqual(t.watcherCalls.length, 2, "successful removal must not recreate the watcher");
          }
        });
      } finally {
        t.cleanup();
      }
    });
  }

  it("PR #1329 follow-up: rejects an extra folder install whose post-write verification fails", async () => {
    const t = setup();
    try {
      require("node:fs").writeFileSync(t.settings(t.work), "{}");
      await withPatchedInstallModule({ registerHooksAsync: async () => ({ added: 1, updated: 0, removed: 0 }) }, async () => {
        const result = await t.api.installClaudeConfigDir(t.work);
        assert.strictEqual(result.status, "error");
        assert.match(result.message, /did not verify healthy/);
        assert.ok(result.verifyIssues.length > 0);
      });
    } finally {
      t.cleanup();
    }
  });

  it("PR #1329 follow-up: reports partial uninstall failure with backups and keeps the Settings installation intent", async () => withIsolatedClaudeProfileRegister(async () => {
    const fs = require("node:fs");
    const path = require("node:path");
    const { uninstallAgentIntegration } = require("../src/settings-actions-agents");
    const t = setup();
    try {
      const other = path.join(t.home, ".claude-other");
      fs.mkdirSync(other);
      t.setConfigDirs([{ dir: t.work }, { dir: other }]);
      await t.api.syncClawdHooks({ source: "startup", automatic: true });
      fs.writeFileSync(t.settings(t.work), "{broken JSON");
      const result = await t.api.uninstallClaudeHooks({ source: "settings", automatic: false });
      assert.strictEqual(result.status, "error", JSON.stringify(result));
      assert.ok(result.message.includes(t.work));
      assert.strictEqual(result.changed, true);
      assert.ok(result.removed > 0);
      assert.ok(result.hooks.removed > 0);
      assert.ok(Object.hasOwn(result, "statusline"));
      assert.deepStrictEqual(result.configDirs.map(({ dir, status }) => [dir, status]), [[t.work, "error"], [other, "ok"]]);
      assert.ok(result.backupPaths.includes(result.hooks.backupPath));
      assert.ok(result.backupPaths.includes(result.configDirs[1].backupPath));
      assert.ok(result.backupPaths.every((backup) => fs.existsSync(backup)));
      assert.strictEqual(clawdHookCommandCount(t.settings(t.primary)), 0);
      assert.strictEqual(clawdHookCommandCount(t.settings(other)), 0);
      assert.strictEqual(fs.readFileSync(t.settings(t.work), "utf8"), "{broken JSON");
      let stopped = false;
      const action = await uninstallAgentIntegration({ agentId: "claude-code" }, {
        snapshot: { agents: { "claude-code": { enabled: true, integrationInstalled: true } } },
        uninstallIntegrationForAgent: async () => result,
        stopMonitorForAgent: () => { stopped = true; },
      });
      assert.strictEqual(action.status, "error");
      assert.strictEqual(action.commit, undefined);
      assert.strictEqual(stopped, false);
    } finally {
      t.cleanup();
    }
  }));

  for (const source of ["settings-watch", "periodic-health", "startup", "settings", "doctor"]) {
    it(`PR #1329 follow-up: ${source} ${source === "settings-watch" || source === "periodic-health" ? "repairs only the primary folder" : "also installs extra folders"}`, async () => withIsolatedClaudeProfileRegister(async () => {
      const t = setup();
      try {
        const result = await t.api.syncClawdHooks({ source, automatic: true });
        assert.strictEqual(result.status, "ok");
        assert.ok(clawdHookCommandCount(t.settings(t.primary)) > 0);
        const watcherRepair = source === "settings-watch" || source === "periodic-health";
        assert.strictEqual(clawdHookCommandCount(t.settings(t.work)) > 0, !watcherRepair);
      } finally {
        t.cleanup();
      }
    }));
  }

  it("PR #1513 follow-up: counts Clawd hooks in legacy and exec forms while skipping malformed entries", () => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-hook-count-"));
    const count = (name, settings) => {
      const settingsPath = path.join(root, `${name}.json`);
      fs.writeFileSync(settingsPath, JSON.stringify(settings));
      return clawdHookCommandCount(settingsPath);
    };
    const wrapped = (hook) => ({ hooks: { Stop: [{ matcher: "", hooks: [hook] }] } });
    try {
      assert.strictEqual(
        count("legacy", wrapped({ type: "command", command: 'node "/x/hooks/clawd-hook.js" Stop' })),
        1
      );
      assert.strictEqual(
        count("exec", wrapped({
          type: "command",
          command: "C:\\nodejs\\node.exe",
          args: ["C:\\clawd\\hooks\\clawd-hook.js", "Stop"],
        })),
        1
      );
      assert.strictEqual(
        count("third-party", wrapped({ type: "command", command: 'node "/x/hooks/third-party.js" Stop' })),
        0
      );
      assert.strictEqual(
        count("exec-later-arg", wrapped({
          type: "command",
          command: "C:\\nodejs\\node.exe",
          args: ["C:\\clawd\\hooks\\third-party.js", "clawd-hook.js"],
        })),
        0
      );
      assert.strictEqual(count("malformed", {
        hooks: {
          Stop: [null, "not-an-entry", { matcher: "", hooks: [null, { type: "command", command: "node auto-start.js" }] }],
          // Non-array event values must be skipped rather than throw.
          SessionStart: { hooks: [{ type: "command", command: 'node "/x/hooks/clawd-hook.js"' }] },
        },
      }), 0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

});
