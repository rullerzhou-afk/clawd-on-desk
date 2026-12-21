"use strict";

const { afterEach, beforeEach, describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createIntegrationSyncRuntime } = require("../src/integration-sync");

const missingFakeImpls = [];
let integrationFailureWarnings = [];
let allowedIntegrationFailureWarningPatterns = [];
let restoreConsoleWarn = null;

function createGuardedIntegrationCtx(target, calls) {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (Object.prototype.hasOwnProperty.call(obj, prop)) {
        return Reflect.get(obj, prop, receiver);
      }
      if (typeof prop !== "string" || !/^(sync|repair)[A-Z]\w*Impl$/.test(prop)) {
        return Reflect.get(obj, prop, receiver);
      }
      return () => {
        calls.push({ name: `missing-fake:${prop}` });
        missingFakeImpls.push(prop);
        throw new Error(`Missing integration test fake: ${prop}`);
      };
    },
  });
}

// Restores the export once `run` settles; `run` may be async when the code
// under test awaits before reaching the patched export.
function withPatchedExport(modulePath, exportName, replacement, run) {
  const moduleExports = require(modulePath);
  const original = moduleExports[exportName];
  moduleExports[exportName] = replacement;
  const restore = () => { moduleExports[exportName] = original; };
  let result;
  try {
    result = run();
  } catch (err) {
    restore();
    throw err;
  }
  if (result && typeof result.then === "function") return result.finally(restore);
  restore();
  return result;
}

function deferred() {
  let resolve;
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, resolve };
}

// Every syncer whose installer launches hooks with the shared Node path, with
// the test fake's call name.
const SHARED_NODE_BIN_SYNCERS = [
  ["gemini-cli", "syncGeminiHooksImpl", "gemini"],
  ["antigravity-cli", "syncAntigravityHooksImpl", "antigravity"],
  ["cursor-agent", "syncCursorHooksImpl", "cursor"],
  ["copilot-cli", "syncCopilotHooksImpl", "copilot"],
  ["codebuddy", "syncCodeBuddyHooksImpl", "codebuddy"],
  ["workbuddy", "syncWorkBuddyHooksImpl", "workbuddy"],
  ["grok-build", "syncGrokBuildHooksImpl", "grok-build"],
  ["kiro-cli", "syncKiroHooksImpl", "kiro"],
  ["kirocrew", "syncKiroCrewHooksImpl", "kirocrew"],
  ["kiro-desktop", "syncKiroDesktopHooksImpl", "kiro-desktop"],
  ["kimi-cli", "syncKimiHooksImpl", "kimi"],
  ["qwen-code", "syncQwenHooksImpl", "qwen"],
  ["zcode", "syncZcodeHooksImpl", "zcode"],
  ["codewhale", "syncCodewhaleHooksImpl", "codewhale"],
  ["codex", "syncCodexHooksImpl", "codex"],
  ["pi", "syncPiExtensionImpl", "pi"],
  ["omp", "syncOmpExtensionImpl", "omp"],
  ["qoder", "syncQoderHooksImpl", "qoder"],
  ["reasonix", "syncReasonixHooksImpl", "reasonix"],
  ["qoderwork", "syncQoderWorkHooksImpl", "qoderwork"],
  ["traecode", "syncTraeCodeHooksImpl", "traecode"],
  ["qwenwork", "syncQwenWorkHooksImpl", "qwenwork"],
  ["minimax", "syncMinimaxHooksImpl", "minimax"],
];

const SYNCERS_WITHOUT_SHARED_NODE = ["deepseek-harness", "opencode", "mimocode", "openclaw", "hermes"];

// The real installer export each shared-Node syncer calls, so forwarding is
// checked against the module the syncer actually requires.
const SHARED_NODE_INSTALLERS = [
  ["gemini-cli", "../hooks/gemini-install.js", "registerGeminiHooks"],
  ["antigravity-cli", "../hooks/antigravity-install.js", "registerAntigravityHooks"],
  ["antigravity-cli", "../hooks/antigravity-install.js", "registerAntigravityStatusline"],
  ["cursor-agent", "../hooks/cursor-install.js", "registerCursorHooks"],
  ["copilot-cli", "../hooks/copilot-install.js", "registerCopilotHooks"],
  ["codebuddy", "../hooks/codebuddy-install.js", "registerCodeBuddyHooks"],
  ["workbuddy", "../hooks/workbuddy-install.js", "registerWorkBuddyHooks"],
  ["grok-build", "../hooks/grok-install.js", "registerGrokHooks"],
  ["kiro-cli", "../hooks/kiro-install.js", "registerKiroHooks"],
  ["kirocrew", "../hooks/kirocrew-install.js", "registerKiroCrewHooks"],
  ["kiro-desktop", "../hooks/kiro-desktop-install.js", "registerKiroDesktopHooks"],
  ["kimi-cli", "../hooks/kimi-install.js", "registerKimiHooks"],
  ["qwen-code", "../hooks/qwen-code-install.js", "registerQwenCodeHooks"],
  ["zcode", "../hooks/zcode-install.js", "registerZcodeHooks"],
  ["codewhale", "../hooks/codewhale-install.js", "registerCodewhaleHooks"],
  ["codex", "../hooks/codex-install.js", "registerCodexHooks"],
  ["pi", "../hooks/pi-install.js", "registerPiExtension"],
  ["omp", "../hooks/omp-install.js", "registerOmpExtension"],
  ["qoder", "../hooks/qoder-install.js", "registerQoderHooks"],
  ["reasonix", "../hooks/reasonix-install.js", "registerReasonixHooks"],
  ["qoderwork", "../hooks/qoderwork-install.js", "registerQoderWorkHooks"],
  ["traecode", "../hooks/traecode-install.js", "registerTraeCodeHooks"],
  ["qwenwork", "../hooks/qwenwork-install.js", "registerQwenWorkHooks"],
  ["minimax", "../hooks/minimax-install.js", "installMinimaxPlugin"],
];

function makeRuntime(overrides = {}) {
  const calls = [];
  const repairOptions = [];
  const { ctx: ctxOverrides = {}, ...runtimeOverrides } = overrides;
  const ctx = createGuardedIntegrationCtx({
    autoStartWithClaude: true,
    syncClawdHooksImpl: (options) => {
      calls.push({ name: "claude", options });
      return { status: "ok", source: "claude" };
    },
    syncGeminiHooksImpl: () => calls.push({ name: "gemini" }),
    syncAntigravityHooksImpl: () => calls.push({ name: "antigravity" }),
    syncCursorHooksImpl: () => calls.push({ name: "cursor" }),
    syncCopilotHooksImpl: () => calls.push({ name: "copilot" }),
    syncCodeBuddyHooksImpl: (options) => calls.push({ name: "codebuddy", options }),
    syncWorkBuddyHooksImpl: () => calls.push({ name: "workbuddy" }),
    syncGrokBuildHooksImpl: () => calls.push({ name: "grok-build" }),
    syncKiroHooksImpl: () => calls.push({ name: "kiro" }),
    syncKiroCrewHooksImpl: () => calls.push({ name: "kirocrew" }),
    syncKiroDesktopHooksImpl: () => calls.push({ name: "kiro-desktop" }),
    syncKimiHooksImpl: () => calls.push({ name: "kimi" }),
    syncQwenHooksImpl: () => calls.push({ name: "qwen" }),
    syncZcodeHooksImpl: () => calls.push({ name: "zcode" }),
    syncCodewhaleHooksImpl: () => calls.push({ name: "codewhale" }),
    syncCodexHooksImpl: () => calls.push({ name: "codex" }),
    syncDeepSeekHarnessPluginImpl: (options) => {
      calls.push({ name: "deepseek-harness", options });
      return { status: "ok" };
    },
    repairCodexHooksImpl: (options) => {
      calls.push({ name: "codex-repair" });
      repairOptions.push(options);
      return { status: "ok", message: "done" };
    },
    syncOpencodePluginImpl: () => calls.push({ name: "opencode" }),
    syncMimocodePluginImpl: () => calls.push({ name: "mimocode" }),
    syncPiExtensionImpl: () => calls.push({ name: "pi" }),
    syncOmpExtensionImpl: () => calls.push({ name: "omp" }),
    syncOpenClawPluginImpl: () => calls.push({ name: "openclaw" }),
    repairOpenClawPluginImpl: () => {
      calls.push({ name: "openclaw-repair" });
      return { status: "ok", message: "done" };
    },
    syncHermesPluginImpl: () => calls.push({ name: "hermes" }),
    syncQoderHooksImpl: () => calls.push({ name: "qoder" }),
    syncReasonixHooksImpl: () => calls.push({ name: "reasonix" }),
    syncQoderWorkHooksImpl: () => calls.push({ name: "qoderwork" }),
    syncTraeCodeHooksImpl: () => calls.push({ name: "traecode" }),
    syncQwenWorkHooksImpl: () => calls.push({ name: "qwenwork" }),
    syncMinimaxHooksImpl: () => calls.push({ name: "minimax" }),
    ...ctxOverrides,
  }, calls);
  const runtime = createIntegrationSyncRuntime({
    getHookServerPort: () => 24444,
    shouldManageClaudeHooks: () => true,
    isAgentEnabled: () => true,
    // Startup resolves the Node path once before the shared-Node syncers run;
    // null keeps the legacy startup fixtures free of a nodeBin key.
    resolveNodeBinAsync: async () => null,
    // Without this a win32 host would really start PowerShell to preheat DSH.
    preheatDshDesktopDiscovery: async () => {},
    startClaudeSettingsWatcher: () => calls.push({ name: "watcher:start" }),
    stopClaudeSettingsWatcher: () => {
      calls.push({ name: "watcher:stop" });
      return "stopped";
    },
    ...runtimeOverrides,
    ctx,
  });
  return { runtime, calls, repairOptions };
}

describe("integration sync runtime", () => {
  beforeEach(() => {
    const originalWarn = console.warn;
    integrationFailureWarnings = [];
    allowedIntegrationFailureWarningPatterns = [];
    restoreConsoleWarn = () => {
      console.warn = originalWarn;
    };
    console.warn = (...args) => {
      const message = args.map((arg) => String(arg)).join(" ");
      if (/^Clawd:\s+failed to (?:sync|repair)\b/i.test(message)) {
        integrationFailureWarnings.push(message);
        return;
      }
      originalWarn(...args);
    };
  });

  afterEach(() => {
    if (restoreConsoleWarn) restoreConsoleWarn();
    restoreConsoleWarn = null;
    const missing = missingFakeImpls.splice(0);
    const warnings = integrationFailureWarnings;
    integrationFailureWarnings = [];
    const unexpectedWarnings = warnings.filter((message) => (
      !allowedIntegrationFailureWarningPatterns.some((pattern) => pattern.test(message))
    ));
    allowedIntegrationFailureWarningPatterns = [];
    assert.deepStrictEqual(
      { missingFakeImpls: missing, unexpectedIntegrationFailureWarnings: unexpectedWarnings },
      { missingFakeImpls: [], unexpectedIntegrationFailureWarnings: [] }
    );
  });

  it("test ctx guard records missing sync/repair fakes and blocks real fallbacks", () => {
    const calls = [];
    const ctx = createGuardedIntegrationCtx({}, calls);
    const runtime = createIntegrationSyncRuntime({ ctx });
    allowedIntegrationFailureWarningPatterns.push(
      /^Clawd:\s+failed to sync Reasonix hooks:\s+Missing integration test fake: syncReasonixHooksImpl$/
    );

    const result = runtime.syncReasonixHooks();
    assert.throws(
      () => ctx.repairFuturePluginImpl(),
      /Missing integration test fake: repairFuturePluginImpl/
    );

    assert.deepStrictEqual(result, {
      status: "error",
      message: "Missing integration test fake: syncReasonixHooksImpl",
    });
    assert.deepStrictEqual(calls, [
      { name: "missing-fake:syncReasonixHooksImpl" },
      { name: "missing-fake:repairFuturePluginImpl" },
    ]);
    assert.deepStrictEqual(missingFakeImpls.splice(0), [
      "syncReasonixHooksImpl",
      "repairFuturePluginImpl",
    ]);
  });

  it("syncClawdHooks passes auto-start, the current server port, and sync provenance", () => {
    const { runtime, calls } = makeRuntime();

    const result = runtime.syncClawdHooks();

    assert.deepStrictEqual(result, { status: "ok", source: "claude" });
    assert.deepStrictEqual(calls, [
      { name: "claude", options: { autoStart: true, port: 24444, source: null, automatic: true } },
    ]);
  });

  it("syncClawdHooks forwards an explicit source/automatic pair unchanged", () => {
    const { runtime, calls } = makeRuntime();

    runtime.syncClawdHooks({ source: "doctor", automatic: false });

    assert.deepStrictEqual(calls, [
      { name: "claude", options: { autoStart: true, port: 24444, source: "doctor", automatic: false } },
    ]);
  });

  it("fallback sync surfaces a statusline {error} without failing the hooks-sync status", () => {
    allowedIntegrationFailureWarningPatterns.push(
      /^Clawd:\s+failed to sync Claude Code statusline:\s+boom$/
    );
    const { runtime } = makeRuntime({
      ctx: { syncClawdHooksImpl: undefined, claudeQuotaCollectionEnabled: true },
    });
    withPatchedExport("../hooks/install.js", "registerHooks", () => ({ added: 1, updated: 0, removed: 0 }), () => {
      withPatchedExport(
        "../hooks/install.js",
        "registerClaudeStatusline",
        () => ({ installed: false, error: { reason: "invalid-appimage-path", message: "boom" } }),
        () => {
          const result = runtime.syncClawdHooks({ source: "startup", automatic: false });
          assert.strictEqual(result.status, "ok");
        }
      );
    });
  });

  it("repairIntegrationForAgent('claude-code') syncs as an explicit, non-automatic doctor repair", () => {
    const { runtime, calls } = makeRuntime();

    const result = runtime.repairIntegrationForAgent("claude-code");

    assert.deepStrictEqual(result, { status: "ok", source: "claude" });
    // watcher:start appears twice: once from syncIntegrationForAgent's own
    // success path, once from repairIntegrationForAgent's unconditional
    // ensure-started call (Doctor Fix's enabled precondition holds regardless
    // of this repair's outcome). start() is idempotent in production; the
    // fake watcher stub here just isn't, so both calls show up.
    assert.deepStrictEqual(calls.map((entry) => entry.name), ["claude", "watcher:start", "watcher:start"]);
    assert.deepStrictEqual(calls[0].options, { autoStart: true, port: 24444, source: "doctor", automatic: false });
  });

  it("syncIntegrationForAgent waits for an async Claude sync to settle before starting the watcher", async () => {
    let resolveSync;
    const { runtime, calls } = makeRuntime({
      ctx: {
        syncClawdHooksImpl: (options) => {
          calls.push({ name: "claude", options });
          return new Promise((resolve) => { resolveSync = resolve; });
        },
      },
    });

    const pending = runtime.syncIntegrationForAgent("claude-code");
    assert.deepStrictEqual(calls.map((entry) => entry.name), ["claude"], "watcher must not start before the async sync settles");

    resolveSync({ status: "ok" });
    const result = await pending;

    assert.deepStrictEqual(result, { status: "ok" });
    assert.deepStrictEqual(calls.map((entry) => entry.name), ["claude", "watcher:start"]);
  });

  it("does not start the Claude watcher when a synchronous sync result is an error (Settings Enable failure)", () => {
    const { runtime, calls } = makeRuntime({
      ctx: {
        syncClawdHooksImpl: (options) => {
          calls.push({ name: "claude", options });
          return { status: "error", message: "write failed" };
        },
      },
    });

    const result = runtime.syncIntegrationForAgent("claude-code", { source: "settings-agent-enable", automatic: false });

    assert.deepStrictEqual(result, { status: "error", message: "write failed" });
    assert.deepStrictEqual(
      calls.map((entry) => entry.name),
      ["claude"],
      "a failed Settings Enable sync must not leave the directory watcher running for a still-disabled agent"
    );
  });

  it("does not start the Claude watcher when an async sync resolves an error (Settings Install failure)", async () => {
    const { runtime, calls } = makeRuntime({
      ctx: {
        syncClawdHooksImpl: async (options) => {
          calls.push({ name: "claude", options });
          return { status: "error", message: "source script missing" };
        },
      },
    });

    const result = await runtime.syncIntegrationForAgent("claude-code", { source: "settings-agent-install", automatic: false });

    assert.deepStrictEqual(result, { status: "error", message: "source script missing" });
    assert.deepStrictEqual(
      calls.map((entry) => entry.name),
      ["claude"],
      "a failed Settings Install sync must not leave the directory watcher running for a not-yet-installed agent"
    );
  });

  it("startup syncs enabled integrations in the server order and starts the Claude watcher after Claude sync", async () => {
    const disabled = new Set(["cursor-agent", "opencode"]);
    const { runtime, calls } = makeRuntime({
      isAgentEnabled: (agentId) => !disabled.has(agentId),
    });

    await runtime.syncEnabledStartupIntegrations();

    // Syncers that need no shared Node path run first, in server order; the
    // shared-Node syncers follow once the Node lookup has resolved.
    assert.deepStrictEqual(calls.map((entry) => entry.name), [
      "claude",
      "watcher:start",
      "deepseek-harness",
      "mimocode",
      "openclaw",
      "hermes",
      "gemini",
      "antigravity",
      "copilot",
      "codebuddy",
      "workbuddy",
      "grok-build",
      "kiro",
      "kirocrew",
      "kiro-desktop",
      "kimi",
      "qwen",
      "zcode",
      "codewhale",
      "codex",
      "pi",
      "omp",
      "qoder",
      "reasonix",
      "qoderwork",
      "traecode",
      "qwenwork",
      "minimax",
    ]);
  });

  it("preheats DSH desktop discovery at startup on Windows without waiting or checking DSH enablement", async () => {
    const preheatCalls = [];
    let release;
    const { runtime } = makeRuntime({
      platform: "win32",
      isAgentEnabled: () => false,
      shouldSyncAgentIntegration: () => false,
      preheatDshDesktopDiscovery: () => {
        preheatCalls.push("preheat");
        return new Promise((resolve) => { release = resolve; });
      },
    });

    runtime.syncEnabledStartupIntegrations();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(preheatCalls, ["preheat"]);
    release();
  });

  it("does not preheat DSH desktop discovery on non-Windows startup", async () => {
    const preheatCalls = [];
    const { runtime } = makeRuntime({
      platform: "darwin",
      isAgentEnabled: () => false,
      shouldSyncAgentIntegration: () => false,
      preheatDshDesktopDiscovery: () => { preheatCalls.push("preheat"); },
    });

    runtime.syncEnabledStartupIntegrations();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(preheatCalls, []);
  });

  it("startup sync uses installed-and-enabled intent instead of enabled alone", async () => {
    const uninstalled = new Set(["claude-code", "copilot-cli", "pi"]);
    const { runtime, calls } = makeRuntime({
      isAgentEnabled: () => true,
      shouldSyncAgentIntegration: (agentId) => !uninstalled.has(agentId),
    });

    await runtime.syncEnabledStartupIntegrations();

    assert.deepStrictEqual(calls.map((entry) => entry.name), [
      "deepseek-harness",
      "opencode",
      "mimocode",
      "openclaw",
      "hermes",
      "gemini",
      "antigravity",
      "cursor",
      "codebuddy",
      "workbuddy",
      "grok-build",
      "kiro",
      "kirocrew",
      "kiro-desktop",
      "kimi",
      "qwen",
      "zcode",
      "codewhale",
      "codex",
      "omp",
      "qoder",
      "reasonix",
      "qoderwork",
      "traecode",
      "qwenwork",
      "minimax",
    ]);
  });

  it("syncIntegrationForAgent respects Claude management gate", () => {
    const { runtime, calls } = makeRuntime({
      shouldManageClaudeHooks: () => false,
    });

    assert.strictEqual(runtime.syncIntegrationForAgent("claude-code"), false);
    assert.deepStrictEqual(calls, []);
  });

  it("syncIntegrationForAgent starts the Claude watcher after a managed Claude sync", () => {
    const { runtime, calls } = makeRuntime();

    const result = runtime.syncIntegrationForAgent("claude-code");

    assert.deepStrictEqual(result, { status: "ok", source: "claude" });
    assert.deepStrictEqual(calls.map((entry) => entry.name), ["claude", "watcher:start"]);
  });

  it("syncIntegrationForAgent('copilot-cli') invokes the Copilot syncer", () => {
    const { runtime, calls } = makeRuntime();

    const result = runtime.syncIntegrationForAgent("copilot-cli");

    assert.ok(result === true || (result && typeof result === "object"));
    assert.deepStrictEqual(calls.map((entry) => entry.name), ["copilot"]);
  });

  it("keeps KiroCrew hooks disabled during startup but reopens them for explicit sync and repair", async () => {
    const kiroCrewOptions = [];
    const { runtime } = makeRuntime({
      ctx: {
        syncKiroCrewHooksImpl: (options) => {
          kiroCrewOptions.push(options);
          return { status: "ok" };
        },
      },
      shouldSyncAgentIntegration: (agentId) => agentId === "kirocrew",
      getAgentIntegrationOptions: () => ({}),
      resolveNodeBinAsync: async () => "/shared/node",
    });

    await runtime.syncEnabledStartupIntegrations();
    runtime.syncIntegrationForAgent("kirocrew", {
      source: "settings-agent-install",
      automatic: false,
    });
    runtime.repairIntegrationForAgent("kirocrew", {});

    assert.strictEqual(kiroCrewOptions.length, 3);
    assert.deepStrictEqual(kiroCrewOptions, [
      { silent: true, preserveDisabled: true, nodeBin: "/shared/node" },
      { silent: true, preserveDisabled: false },
      { silent: true, preserveDisabled: false },
    ]);
  });

  it("gives DSH startup, Settings Install, and Doctor Repair distinct mutation intent", async () => {
    const { runtime, calls } = makeRuntime();
    await runtime.syncIntegrationForAgent("deepseek-harness", { source: "startup", automatic: true });
    await runtime.syncIntegrationForAgent("deepseek-harness", { source: "settings-agent-install", automatic: false });
    await runtime.repairIntegrationForAgent("deepseek-harness", { source: "doctor-fix" });
    assert.deepStrictEqual(calls.map((entry) => ({
      name: entry.name,
      operation: entry.options.operation,
      automatic: entry.options.automatic,
      silent: entry.options.silent,
    })), [
      { name: "deepseek-harness", operation: "startup-sync", automatic: true, silent: true },
      { name: "deepseek-harness", operation: "install", automatic: false, silent: true },
      { name: "deepseek-harness", operation: "explicit-repair", automatic: false, silent: true },
    ]);
  });

  it("awaits DSH repair and preserves its structured failure", async () => {
    let settle;
    const { runtime } = makeRuntime({
      ctx: {
        syncDeepSeekHarnessPluginImpl: () => new Promise((resolve) => { settle = resolve; }),
      },
    });
    const pending = runtime.repairIntegrationForAgent("deepseek-harness");
    assert.strictEqual(typeof pending.then, "function");
    settle({ status: "error", reason: "inspection-required", manualInspectionRequired: true });
    assert.deepStrictEqual(await pending, {
      status: "error",
      reason: "inspection-required",
      manualInspectionRequired: true,
    });
  });

  it("passes custom integration options to CodeBuddy sync", () => {
    const { runtime, calls } = makeRuntime();

    runtime.syncIntegrationForAgent("codebuddy", {
      permissionTarget: { mode: "custom", url: "https://approval.example.test/permission" },
    });

    assert.deepStrictEqual(calls, [{
      name: "codebuddy",
      options: { permissionTarget: { mode: "custom", url: "https://approval.example.test/permission" }, port:24444 },
    }]);
  });

  it("forwards options to the opencode/mimocode sync impls and forces silent (#1026)", () => {
    const seen = [];
    const { runtime } = makeRuntime({
      ctx: {
        syncOpencodePluginImpl: (options) => { seen.push({ name: "opencode", options }); return { status: "ok" }; },
        syncMimocodePluginImpl: (options) => { seen.push({ name: "mimocode", options }); return { status: "ok" }; },
      },
    });

    runtime.syncIntegrationForAgent("opencode", {
      homeDir: "/tmp/home",
      configPath: "/tmp/home/.config/opencode/opencode.json",
      managedRoot: "/tmp/managed",
      source: "startup",
      automatic: true,
    });
    runtime.syncIntegrationForAgent("mimocode", { homeDir: "/tmp/home2" });

    assert.deepStrictEqual(seen, [
      {
        name: "opencode",
        options: {
          homeDir: "/tmp/home",
          configPath: "/tmp/home/.config/opencode/opencode.json",
          managedRoot: "/tmp/managed",
          source: "startup",
          automatic: true,
          silent: true,
        },
      },
      { name: "mimocode", options: { homeDir: "/tmp/home2", silent: true } },
    ]);
  });

  it("reads saved custom integration options during startup sync", async () => {
    const { runtime, calls } = makeRuntime({
      shouldSyncAgentIntegration: (agentId) => agentId === "codebuddy",
      getAgentIntegrationOptions: (agentId) => (
        agentId === "codebuddy"
          ? { permissionTarget: { mode: "custom", url: "https://approval.example.test/permission" } }
          : {}
      ),
    });

    await runtime.syncEnabledStartupIntegrations();

    assert.deepStrictEqual(calls, [{
      name: "codebuddy",
      options: { permissionTarget: { mode: "custom", url: "https://approval.example.test/permission" }, port:24444 },
    }]);
  });

  it("startup node lookup: resolves the Node path once and hands it to every shared-Node syncer", async () => {
    let lookups = 0;
    const received = {};
    const syncedOrder = [];
    const ctx = {};
    for (const [agentId, implKey] of SHARED_NODE_BIN_SYNCERS) {
      ctx[implKey] = (options) => {
        received[agentId] = options;
        syncedOrder.push(agentId);
        return { status: "ok" };
      };
    }
    const { runtime } = makeRuntime({
      ctx,
      resolveNodeBinAsync: async () => {
        lookups += 1;
        return "/shared/node";
      },
    });

    await runtime.syncEnabledStartupIntegrations();

    assert.strictEqual(lookups, 1);
    assert.deepStrictEqual(syncedOrder, SHARED_NODE_BIN_SYNCERS.map(([agentId]) => agentId));
    for (const [agentId] of SHARED_NODE_BIN_SYNCERS) {
      assert.strictEqual(received[agentId].nodeBin, "/shared/node", agentId);
    }
    // CodeBuddy and KiroCrew keep their own options; everyone else receives only nodeBin.
    assert.deepStrictEqual(received.codebuddy, {
      nodeBin: "/shared/node",
      permissionTarget: { mode: "local" },
      port: 24444,
    });
    assert.deepStrictEqual(received.kirocrew, { silent: true, preserveDisabled: true, nodeBin: "/shared/node" });
    for (const [agentId] of SHARED_NODE_BIN_SYNCERS.filter(([id]) => id !== "codebuddy" && id !== "kirocrew")) {
      assert.deepStrictEqual(received[agentId], { nodeBin: "/shared/node" }, agentId);
    }
  });

  it("startup node lookup: every real installer receives the shared Node path", async () => {
    const received = [];
    const record = (agentId, exportName) => (options) => {
      received.push({ agentId, exportName, nodeBin: options && options.nodeBin });
      return { added: 0, updated: 0, skipped: 0, changed: false };
    };
    // Without ctx fakes every syncer falls through to its real installer, which
    // is replaced below; the non-shared syncers stay faked so nothing real runs.
    const ctx = {};
    for (const [agentId, implKey] of SHARED_NODE_BIN_SYNCERS) ctx[implKey] = undefined;
    const { runtime } = makeRuntime({
      ctx,
      shouldManageClaudeHooks: () => false,
      shouldSyncAgentIntegration: (agentId) => SHARED_NODE_BIN_SYNCERS.some(([id]) => id === agentId),
      resolveNodeBinAsync: async () => "/shared/node",
    });

    const patchAll = (index) => {
      if (index === SHARED_NODE_INSTALLERS.length) return runtime.syncEnabledStartupIntegrations();
      const [agentId, modulePath, exportName] = SHARED_NODE_INSTALLERS[index];
      return withPatchedExport(modulePath, exportName, record(agentId, exportName), () => patchAll(index + 1));
    };
    await patchAll(0);

    assert.deepStrictEqual(received, SHARED_NODE_INSTALLERS.map(([agentId, , exportName]) => (
      { agentId, exportName, nodeBin: "/shared/node" }
    )));
  });

  it("startup node lookup: Claude and the syncers that need no shared Node path start before the lookup settles", async () => {
    const lookup = deferred();
    const received = {};
    const { runtime, calls } = makeRuntime({
      ctx: {
        syncDeepSeekHarnessPluginImpl: (options) => { received["deepseek-harness"] = options; return { status: "ok" }; },
        syncOpencodePluginImpl: (options) => { received.opencode = options; return { status: "ok" }; },
        syncMimocodePluginImpl: (options) => { received.mimocode = options; return { status: "ok" }; },
        syncOpenClawPluginImpl: (options) => { received.openclaw = options; return { installed: true, updated: true }; },
        syncHermesPluginImpl: (options) => { received.hermes = options; },
        isHermesInstalledImpl: () => true,
      },
      resolveNodeBinAsync: () => lookup.promise,
    });

    const pending = runtime.syncEnabledStartupIntegrations();

    assert.deepStrictEqual(calls.map((entry) => entry.name), ["claude", "watcher:start"]);
    assert.deepStrictEqual(Object.keys(received), SYNCERS_WITHOUT_SHARED_NODE);
    for (const agentId of SYNCERS_WITHOUT_SHARED_NODE) {
      // The OpenClaw and Hermes installers take no options at all.
      assert.strictEqual(Object.hasOwn(received[agentId] || {}, "nodeBin"), false, agentId);
    }

    lookup.resolve("/shared/node");
    await pending;
    assert.strictEqual(calls.length, 2 + SHARED_NODE_BIN_SYNCERS.length);
  });

  it("startup node lookup: an unresolvable or non-string Node path leaves the nodeBin key out", async () => {
    for (const resolved of [null, "", {}, 7]) {
      const received = {};
      const { runtime } = makeRuntime({
        ctx: {
          syncGeminiHooksImpl: (options) => { received.gemini = options; },
          // pi's installer checks for the key itself, not for a usable value;
          // codebuddy spreads its options, so a stray key would be visible.
          syncPiExtensionImpl: (options) => { received.pi = options; },
          syncCodeBuddyHooksImpl: (options) => { received.codebuddy = options; },
        },
        shouldSyncAgentIntegration: (agentId) => (
          agentId === "gemini-cli" || agentId === "pi" || agentId === "codebuddy"
        ),
        shouldManageClaudeHooks: () => false,
        resolveNodeBinAsync: async () => resolved,
      });

      await runtime.syncEnabledStartupIntegrations();

      assert.deepStrictEqual(received, {
        gemini: {},
        pi: {},
        codebuddy: { permissionTarget: { mode: "local" }, port: 24444 },
      }, `lookup returned ${JSON.stringify(resolved)}`);
    }
  });

  it("startup node lookup: a failing lookup warns once and the syncers still run without nodeBin", async () => {
    const warnings = [];
    console.warn = (...args) => warnings.push(args.map((arg) => String(arg)).join(" "));
    const received = {};
    const { runtime } = makeRuntime({
      ctx: {
        syncGeminiHooksImpl: (options) => { received.gemini = options; },
      },
      shouldSyncAgentIntegration: (agentId) => agentId === "gemini-cli",
      shouldManageClaudeHooks: () => false,
      resolveNodeBinAsync: async () => { throw new Error("where.exe unavailable"); },
    });

    await runtime.syncEnabledStartupIntegrations();

    assert.deepStrictEqual(received, { gemini: {} });
    assert.deepStrictEqual(warnings, [
      "Clawd: failed to resolve the Node path for startup sync: where.exe unavailable",
    ]);
  });

  it("startup node lookup: skips the lookup when no shared-Node agent is enabled", async () => {
    let lookups = 0;
    const { runtime, calls } = makeRuntime({
      shouldManageClaudeHooks: () => false,
      shouldSyncAgentIntegration: (agentId) => agentId === "opencode" || agentId === "deepseek-harness",
      resolveNodeBinAsync: async () => {
        lookups += 1;
        return "/shared/node";
      },
    });

    await runtime.syncEnabledStartupIntegrations();

    assert.strictEqual(lookups, 0);
    assert.deepStrictEqual(calls.map((entry) => entry.name), ["deepseek-harness", "opencode"]);
  });

  it("startup node lookup: re-reads enablement and saved options once the lookup has settled", async () => {
    const lookup = deferred();
    const enabled = new Set(["gemini-cli", "cursor-agent", "codex"]);
    const savedOptions = { codex: { nodeBin: "/codex/old/node" } };
    const received = {};
    const { runtime } = makeRuntime({
      ctx: {
        syncGeminiHooksImpl: (options) => { received.gemini = options; },
        syncCursorHooksImpl: (options) => { received.cursor = options; },
        syncCodexHooksImpl: (options) => { received.codex = options; },
      },
      shouldManageClaudeHooks: () => false,
      shouldSyncAgentIntegration: (agentId) => enabled.has(agentId),
      getAgentIntegrationOptions: (agentId) => savedOptions[agentId] || {},
      resolveNodeBinAsync: () => lookup.promise,
    });

    const pending = runtime.syncEnabledStartupIntegrations();
    enabled.delete("cursor-agent");
    savedOptions.codex = { nodeBin: "/codex/new/node" };
    lookup.resolve("/shared/node");
    await pending;

    assert.deepStrictEqual(received, {
      gemini: { nodeBin: "/shared/node" },
      codex: { nodeBin: "/codex/new/node" },
    });
  });

  it("startup node lookup: cancelling during the lookup runs no shared-Node syncer and still resolves", async () => {
    const lookup = deferred();
    const { runtime, calls } = makeRuntime({
      shouldManageClaudeHooks: () => false,
      resolveNodeBinAsync: () => lookup.promise,
    });

    const pending = runtime.syncEnabledStartupIntegrations();
    runtime.cancelStartupIntegrationSync();
    lookup.resolve("/shared/node");
    await pending;

    assert.deepStrictEqual(calls.map((entry) => entry.name), SYNCERS_WITHOUT_SHARED_NODE);
  });

  it("startup node lookup: only the newest round's Node path is used when rounds overlap", async () => {
    const lookups = [];
    const received = [];
    const { runtime } = makeRuntime({
      ctx: {
        syncGeminiHooksImpl: (options) => { received.push(options.nodeBin); },
      },
      shouldManageClaudeHooks: () => false,
      shouldSyncAgentIntegration: (agentId) => agentId === "gemini-cli",
      resolveNodeBinAsync: () => {
        const lookup = deferred();
        lookups.push(lookup);
        return lookup.promise;
      },
    });

    const firstRound = runtime.syncEnabledStartupIntegrations();
    const secondRound = runtime.syncEnabledStartupIntegrations();
    // The newer lookup settles first, as it would when an older shell probe is slow.
    lookups[1].resolve("/second/node");
    await secondRound;
    lookups[0].resolve("/first/node");
    await firstRound;

    assert.deepStrictEqual(received, ["/second/node"]);
  });

  it("startup node lookup: a cancelled round does not start the Claude watcher once its sync settles", async () => {
    const claudeSync = deferred();
    const lookup = deferred();
    const { runtime, calls } = makeRuntime({
      ctx: {
        syncClawdHooksImpl: (options) => {
          calls.push({ name: "claude", options });
          return claudeSync.promise;
        },
      },
      resolveNodeBinAsync: () => lookup.promise,
    });

    const pending = runtime.syncEnabledStartupIntegrations();
    runtime.cancelStartupIntegrationSync();
    claudeSync.resolve({ status: "ok" });
    lookup.resolve("/shared/node");
    await pending;
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepStrictEqual(calls.map((entry) => entry.name), ["claude", ...SYNCERS_WITHOUT_SHARED_NODE]);
  });

  it("startup node lookup: a gate that throws once the lookup has settled skips that agent and still runs the rest", async () => {
    const warnings = [];
    console.warn = (...args) => warnings.push(args.map((arg) => String(arg)).join(" "));
    let lookupSettled = false;
    const { runtime, calls } = makeRuntime({
      shouldManageClaudeHooks: () => false,
      shouldSyncAgentIntegration: (agentId) => {
        if (agentId === "gemini-cli" && lookupSettled) throw new Error("prefs unreadable");
        return true;
      },
      resolveNodeBinAsync: async () => {
        lookupSettled = true;
        return "/shared/node";
      },
    });

    await runtime.syncEnabledStartupIntegrations();

    const names = calls.map((entry) => entry.name);
    assert.strictEqual(names.includes("gemini"), false);
    for (const [, , callName] of SHARED_NODE_BIN_SYNCERS.slice(1)) {
      assert.strictEqual(names.includes(callName), true, callName);
    }
    assert.strictEqual(names.includes("deepseek-harness"), true);
    assert.deepStrictEqual(warnings, [
      "Clawd: failed to check whether gemini-cli should sync at startup: prefs unreadable",
    ]);
  });

  it("startup node lookup: a syncer that throws a non-Error warns once and the rest still run", async () => {
    const warnings = [];
    console.warn = (...args) => warnings.push(args.map((arg) => String(arg)).join(" "));
    const received = [];
    const ctx = {};
    for (const [agentId, implKey] of SHARED_NODE_BIN_SYNCERS) {
      ctx[implKey] = () => {
        received.push(agentId);
        if (agentId === "gemini-cli") throw null;
        return { status: "ok" };
      };
    }
    const { runtime } = makeRuntime({
      ctx,
      shouldManageClaudeHooks: () => false,
      resolveNodeBinAsync: async () => "/shared/node",
    });

    await runtime.syncEnabledStartupIntegrations();

    // The syncer's own catch reads `err.message`, so what escapes it and gets
    // reported is the resulting TypeError, whose wording is engine-specific.
    assert.deepStrictEqual(received, SHARED_NODE_BIN_SYNCERS.map(([agentId]) => agentId));
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0], /^Clawd: failed to sync gemini-cli integration at startup:/);
  });

  it("startup node lookup: a rejected Claude sync warns instead of leaving an unhandled rejection", async () => {
    const warnings = [];
    console.warn = (...args) => warnings.push(args.map((arg) => String(arg)).join(" "));
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.once("unhandledRejection", onUnhandled);
    try {
      const { runtime } = makeRuntime({
        ctx: { syncClawdHooksImpl: () => Promise.reject(new Error("claude sync failed")) },
        shouldSyncAgentIntegration: (agentId) => agentId === "claude-code",
      });

      await runtime.syncEnabledStartupIntegrations();
      await new Promise((resolve) => setImmediate(resolve));

      assert.deepStrictEqual(unhandled, []);
      assert.deepStrictEqual(warnings, ["Clawd: failed to finish the startup Claude hook sync: claude sync failed"]);
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }
  });

  it("startup node lookup: a throwing watcher start after Claude's sync warns instead of leaving an unhandled rejection", async () => {
    const warnings = [];
    console.warn = (...args) => warnings.push(args.map((arg) => String(arg)).join(" "));
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.once("unhandledRejection", onUnhandled);
    try {
      const { runtime } = makeRuntime({
        ctx: { syncClawdHooksImpl: () => Promise.resolve({ status: "ok" }) },
        shouldSyncAgentIntegration: (agentId) => agentId === "claude-code",
        startClaudeSettingsWatcher: () => { throw new Error("watcher failed"); },
      });

      await runtime.syncEnabledStartupIntegrations();
      await new Promise((resolve) => setImmediate(resolve));

      assert.deepStrictEqual(unhandled, []);
      assert.deepStrictEqual(warnings, ["Clawd: failed to finish the startup Claude hook sync: watcher failed"]);
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }
  });

  it("startup node lookup: the Settings sync path still passes only silent to the installer", () => {
    const received = [];
    withPatchedExport("../hooks/gemini-install.js", "registerGeminiHooks", (options) => {
      received.push(options);
      return { added: 0, updated: 0, skipped: 1 };
    }, () => {
      withPatchedExport("../hooks/pi-install.js", "registerPiExtension", (options) => {
        received.push(options);
        return { installed: true, skipped: true, updated: false };
      }, () => {
        const { runtime } = makeRuntime({ ctx: { syncGeminiHooksImpl: undefined, syncPiExtensionImpl: undefined } });
        runtime.syncIntegrationForAgent("gemini-cli", { source: "settings-agent-install", automatic: false });
        runtime.syncIntegrationForAgent("pi", {});
      });
    });

    assert.deepStrictEqual(received, [{ silent: true }, { silent: true }]);
  });

  it("uses an explicit local target when CodeBuddy sync is called without saved options", () => {
    let received = null;
    const { runtime } = makeRuntime({
      ctx: { syncCodeBuddyHooksImpl: null },
    });
    const modulePath = require.resolve("../hooks/codebuddy-install.js");

    withPatchedExport(modulePath, "registerCodeBuddyHooks", (options) => {
      received = options;
      return { added: 0, updated: 0, skipped: 9 };
    }, () => runtime.syncCodeBuddyHooks());

    assert.deepStrictEqual(received.permissionTarget, { mode: "local" });
    assert.strictEqual(received.port,24444,"must use the live server port, not stale disk runtime");
  });

  it("syncIntegrationForAgent treats count-style zero writes as a missing local integration", () => {
    const cases = [
      {
        agentId: "gemini-cli",
        ctxKey: "syncGeminiHooksImpl",
        modulePath: "../hooks/gemini-install.js",
        exportName: "registerGeminiHooks",
        reason: "gemini-not-installed",
      },
      {
        agentId: "cursor-agent",
        ctxKey: "syncCursorHooksImpl",
        modulePath: "../hooks/cursor-install.js",
        exportName: "registerCursorHooks",
        reason: "cursor-not-installed",
      },
      {
        agentId: "copilot-cli",
        ctxKey: "syncCopilotHooksImpl",
        modulePath: "../hooks/copilot-install.js",
        exportName: "registerCopilotHooks",
        reason: "copilot-not-installed",
      },
      {
        agentId: "codebuddy",
        ctxKey: "syncCodeBuddyHooksImpl",
        modulePath: "../hooks/codebuddy-install.js",
        exportName: "registerCodeBuddyHooks",
        reason: "codebuddy-not-installed",
      },
      {
        agentId: "workbuddy",
        ctxKey: "syncWorkBuddyHooksImpl",
        modulePath: "../hooks/workbuddy-install.js",
        exportName: "registerWorkBuddyHooks",
        reason: "workbuddy-not-installed",
      },
      {
        agentId: "grok-build",
        ctxKey: "syncGrokBuildHooksImpl",
        modulePath: "../hooks/grok-install.js",
        exportName: "registerGrokHooks",
        reason: "grok-not-installed",
      },
      {
        agentId: "kiro-cli",
        ctxKey: "syncKiroHooksImpl",
        modulePath: "../hooks/kiro-install.js",
        exportName: "registerKiroHooks",
        reason: "kiro-not-installed",
      },
      {
        agentId: "kirocrew",
        ctxKey: "syncKiroCrewHooksImpl",
        modulePath: "../hooks/kirocrew-install.js",
        exportName: "registerKiroCrewHooks",
        reason: "kirocrew-not-installed",
      },
      {
        agentId: "kimi-cli",
        ctxKey: "syncKimiHooksImpl",
        modulePath: "../hooks/kimi-install.js",
        exportName: "registerKimiHooks",
        reason: "kimi-not-installed",
      },
      {
        agentId: "qwen-code",
        ctxKey: "syncQwenHooksImpl",
        modulePath: "../hooks/qwen-code-install.js",
        exportName: "registerQwenCodeHooks",
        reason: "qwen-not-installed",
      },
      {
        agentId: "codewhale",
        ctxKey: "syncCodewhaleHooksImpl",
        modulePath: "../hooks/codewhale-install.js",
        exportName: "registerCodewhaleHooks",
        reason: "codewhale-not-installed",
      },
      {
        agentId: "codex",
        ctxKey: "syncCodexHooksImpl",
        modulePath: "../hooks/codex-install.js",
        exportName: "registerCodexHooks",
        reason: "codex-not-installed",
      },
      {
        agentId: "qoder",
        ctxKey: "syncQoderHooksImpl",
        modulePath: "../hooks/qoder-install.js",
        exportName: "registerQoderHooks",
        reason: "qoder-not-installed",
      },
      {
        agentId: "reasonix",
        ctxKey: "syncReasonixHooksImpl",
        modulePath: "../hooks/reasonix-install.js",
        exportName: "registerReasonixHooks",
        reason: "reasonix-not-installed",
      },
    ];

    for (const entry of cases) {
      const missing = withPatchedExport(
        entry.modulePath,
        entry.exportName,
        () => ({ added: 0, updated: 0, skipped: 0 }),
        () => {
          const { runtime } = makeRuntime({ ctx: { [entry.ctxKey]: undefined } });
          return runtime.syncIntegrationForAgent(entry.agentId);
        }
      );
      assert.strictEqual(missing.status, "skipped", entry.agentId);
      assert.strictEqual(missing.reason, entry.reason, entry.agentId);

      const alreadyCurrent = withPatchedExport(
        entry.modulePath,
        entry.exportName,
        () => ({ added: 0, updated: 0, skipped: 1 }),
        () => {
          const { runtime } = makeRuntime({ ctx: { [entry.ctxKey]: undefined } });
          return runtime.syncIntegrationForAgent(entry.agentId);
        }
      );
      assert.strictEqual(alreadyCurrent.status, "ok", entry.agentId);
      assert.strictEqual(alreadyCurrent.skipped, 1, entry.agentId);
    }
  });

  it("preserves a Cursor ownership conflict instead of reporting startup sync success", () => {
    const conflict = {
      status: "error",
      reason: "cursor-hook-conflict",
      conflicts: [{ event: "stop", index: 0 }],
      added: 0,
      updated: 0,
      skipped: 0,
    };
    const { runtime } = makeRuntime({
      ctx: { syncCursorHooksImpl: () => conflict },
    });
    assert.strictEqual(runtime.syncIntegrationForAgent("cursor-agent"), conflict);
  });

  it("normalizes an injected empty Cursor count result as not installed", () => {
    const { runtime } = makeRuntime({
      ctx: { syncCursorHooksImpl: () => ({ added: 0, updated: 0, skipped: 0 }) },
    });
    const result = runtime.syncIntegrationForAgent("cursor-agent");
    assert.strictEqual(result.status, "skipped");
    assert.strictEqual(result.reason, "cursor-not-installed");
  });

  it("syncIntegrationForAgent treats installed:false results as skipped", () => {
    const cases = [
      {
        agentId: "antigravity-cli",
        ctxKey: "syncAntigravityHooksImpl",
        modulePath: "../hooks/antigravity-install.js",
        exportName: "registerAntigravityHooks",
        reason: "antigravity-not-installed",
      },
      {
        agentId: "pi",
        ctxKey: "syncPiExtensionImpl",
        modulePath: "../hooks/pi-install.js",
        exportName: "registerPiExtension",
        reason: "pi-not-found",
      },
      {
        agentId: "omp",
        ctxKey: "syncOmpExtensionImpl",
        modulePath: "../hooks/omp-install.js",
        exportName: "registerOmpExtension",
        reason: "omp-not-found",
      },
      {
        agentId: "openclaw",
        ctxKey: "syncOpenClawPluginImpl",
        modulePath: "../hooks/openclaw-install.js",
        exportName: "registerOpenClawPlugin",
        reason: "openclaw-not-found",
      },
    ];

    // antigravity-cli's real syncAntigravityHooks() also calls
    // registerAntigravityStatusline as a side effect. Patch it to a no-op
    // stub too, or this test would hit the real ~/.gemini/antigravity-cli
    // on any machine that has Antigravity CLI installed.
    const runEntry = (entry, run) => (entry.agentId === "antigravity-cli"
      ? withPatchedExport("../hooks/antigravity-install.js", "registerAntigravityStatusline", () => ({ installed: false, changed: false, skippedExisting: false }), run)
      : run());

    for (const entry of cases) {
      const missing = withPatchedExport(
        entry.modulePath,
        entry.exportName,
        () => ({ installed: false, skipped: true, updated: false, reason: entry.reason }),
        () => runEntry(entry, () => {
          const { runtime } = makeRuntime({ ctx: { [entry.ctxKey]: undefined } });
          return runtime.syncIntegrationForAgent(entry.agentId);
        })
      );
      assert.strictEqual(missing.status, "skipped", entry.agentId);
      assert.strictEqual(missing.reason, entry.reason, entry.agentId);

      const alreadyCurrent = withPatchedExport(
        entry.modulePath,
        entry.exportName,
        () => ({ installed: true, skipped: true, updated: false }),
        () => runEntry(entry, () => {
          const { runtime } = makeRuntime({ ctx: { [entry.ctxKey]: undefined } });
          return runtime.syncIntegrationForAgent(entry.agentId);
        })
      );
      assert.strictEqual(alreadyCurrent.status, "ok", entry.agentId);
      assert.strictEqual(alreadyCurrent.installed, true, entry.agentId);
    }

    const unmanagedPi = withPatchedExport(
      "../hooks/pi-install.js",
      "registerPiExtension",
      () => ({
        installed: false,
        skipped: true,
        updated: false,
        reason: "unmanaged-existing-extension",
      }),
      () => {
        const { runtime } = makeRuntime({ ctx: { syncPiExtensionImpl: undefined } });
        return runtime.syncIntegrationForAgent("pi");
      }
    );
    assert.strictEqual(unmanagedPi.status, "skipped");
    assert.strictEqual(unmanagedPi.reason, "unmanaged-existing-extension");
    assert.strictEqual(unmanagedPi.message, "Pi integration sync skipped: unmanaged-existing-extension");
  });

  it("syncIntegrationForAgent distinguishes opencode missing from already registered", () => {
    const missing = withPatchedExport(
      "../hooks/opencode-install.js",
      "registerOpencodePlugin",
      () => ({ added: false, skipped: true, created: false, reason: "opencode-not-found" }),
      () => {
        const { runtime } = makeRuntime({ ctx: { syncOpencodePluginImpl: undefined } });
        return runtime.syncIntegrationForAgent("opencode");
      }
    );

    assert.strictEqual(missing.status, "skipped");
    assert.strictEqual(missing.reason, "opencode-not-found");

    const alreadyCurrent = withPatchedExport(
      "../hooks/opencode-install.js",
      "registerOpencodePlugin",
      () => ({ added: false, skipped: true, created: false }),
      () => {
        const { runtime } = makeRuntime({ ctx: { syncOpencodePluginImpl: undefined } });
        return runtime.syncIntegrationForAgent("opencode");
      }
    );

    assert.strictEqual(alreadyCurrent.status, "ok");
    assert.strictEqual(alreadyCurrent.skipped, true);
  });

  it("syncIntegrationForAgent distinguishes mimocode missing from already registered (R8 P1)", () => {
    // Without these, the production mimocode mapping could be swapped for a
    // no-op and the whole Settings-Install / startup / Doctor-Repair sync
    // chain would fail green.
    const missing = withPatchedExport(
      "../hooks/mimocode-install.js",
      "registerMimocodePlugin",
      () => ({ added: false, skipped: true, created: false, reason: "mimocode-not-found" }),
      () => {
        const { runtime } = makeRuntime({ ctx: { syncMimocodePluginImpl: undefined } });
        return runtime.syncIntegrationForAgent("mimocode");
      }
    );

    assert.strictEqual(missing.status, "skipped");
    assert.strictEqual(missing.reason, "mimocode-not-found");

    const alreadyCurrent = withPatchedExport(
      "../hooks/mimocode-install.js",
      "registerMimocodePlugin",
      () => ({ added: false, skipped: true, created: false }),
      () => {
        const { runtime } = makeRuntime({ ctx: { syncMimocodePluginImpl: undefined } });
        return runtime.syncIntegrationForAgent("mimocode");
      }
    );

    assert.strictEqual(alreadyCurrent.status, "ok");
    assert.strictEqual(alreadyCurrent.skipped, true);
  });

  it("syncIntegrationForAgent preserves Hermes not-installed skips", () => {
    const { runtime } = makeRuntime({
      ctx: {
        syncHermesPluginImpl: undefined,
        isHermesInstalledImpl: () => false,
      },
    });

    const result = runtime.syncIntegrationForAgent("hermes");

    assert.strictEqual(result.status, "skipped");
    assert.strictEqual(result.reason, "hermes-not-installed");
  });

  it("repairIntegrationForAgent preserves skipped sync results", () => {
    const { runtime } = makeRuntime({
      ctx: {
        syncGeminiHooksImpl: () => ({
          status: "skipped",
          reason: "gemini-not-installed",
          message: "Gemini CLI missing",
        }),
      },
    });

    const result = runtime.repairIntegrationForAgent("gemini-cli");

    assert.deepStrictEqual(result, {
      status: "skipped",
      reason: "gemini-not-installed",
      message: "Gemini CLI missing",
    });
  });

  it("uninstallIntegrationForAgent routes through the matching marker-scoped cleaner", () => {
    const uninstallCalls = [];
    const { runtime } = makeRuntime({
      ctx: {
        uninstallIntegrationImpls: {
          "copilot-cli": (options) => {
            uninstallCalls.push({ name: "copilot-uninstall", options });
            return { removed: 0, changed: false };
          },
        },
      },
    });

    const result = runtime.uninstallIntegrationForAgent("copilot-cli");

    assert.deepStrictEqual(result, { removed: 0, changed: false });
    assert.deepStrictEqual(uninstallCalls, [{ name: "copilot-uninstall", options: { silent: true } }]);
  });

  it("uninstallIntegrationForAgent passes Codex cleanup markers on the real fallback path", () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-codex-cleanup-"));
    try {
      const hooksPath = path.join(homeDir, ".codex", "hooks.json");
      fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
      fs.writeFileSync(hooksPath, JSON.stringify({
        hooks: {
          SessionStart: [
            { hooks: [{ type: "command", command: '"/node" "/app/hooks/codex-hook.js" SessionStart' }] },
            { hooks: [{ type: "command", command: '"/node" "/other/user-hook.js" SessionStart' }] },
          ],
        },
      }, null, 2), "utf8");
      const { runtime } = makeRuntime({
        ctx: { cleanupHomeDir: homeDir },
      });

      const result = runtime.uninstallIntegrationForAgent("codex");
      const next = JSON.parse(fs.readFileSync(hooksPath, "utf8"));

      assert.deepStrictEqual(
        { removed: result.removed, changed: result.changed },
        { removed: 1, changed: true }
      );
      assert.strictEqual(next.hooks.SessionStart.length, 1);
      assert.ok(next.hooks.SessionStart[0].hooks[0].command.includes("user-hook.js"));
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("repairIntegrationForAgent('copilot-cli') routes through syncCopilotHooks (no separate repair)", () => {
    const { runtime, calls } = makeRuntime();

    const result = runtime.repairIntegrationForAgent("copilot-cli");

    assert.ok(result === true || (result && typeof result === "object"));
    assert.deepStrictEqual(calls.map((entry) => entry.name), ["copilot"]);
  });

  it("repairIntegrationForAgent uses Codex repair and passes options through", () => {
    const { runtime, calls, repairOptions } = makeRuntime();

    const result = runtime.repairIntegrationForAgent("codex", { forceCodexHooksFeature: true });

    assert.deepStrictEqual(result, { status: "ok", message: "done" });
    assert.deepStrictEqual(calls.map((entry) => entry.name), ["codex-repair"]);
    assert.deepStrictEqual(repairOptions, [{ forceCodexHooksFeature: true }]);
  });

  it("repairIntegrationForAgent uses OpenClaw repair", () => {
    const { runtime, calls } = makeRuntime();

    const result = runtime.repairIntegrationForAgent("openclaw");

    assert.deepStrictEqual(result, { status: "ok", message: "done" });
    assert.deepStrictEqual(calls.map((entry) => entry.name), ["openclaw-repair"]);
  });

  it("stopIntegrationForAgent only stops the Claude watcher", () => {
    const { runtime, calls } = makeRuntime();

    assert.strictEqual(runtime.stopIntegrationForAgent("codex"), false);
    assert.strictEqual(runtime.stopIntegrationForAgent("claude-code"), "stopped");
    assert.deepStrictEqual(calls.map((entry) => entry.name), ["watcher:stop"]);
  });

  it("does not log Pi extension sync when the managed files are already current", () => {
    const piInstall = require("../hooks/pi-install");
    const originalRegister = piInstall.registerPiExtension;
    const originalLog = console.log;
    const logs = [];
    piInstall.registerPiExtension = () => ({
      installed: true,
      skipped: false,
      updated: false,
      extensionDir: "C:/Users/Tester/.pi/agent/extensions/clawd-on-desk",
    });
    console.log = (message) => logs.push(message);

    try {
      const { runtime } = makeRuntime({ ctx: { syncPiExtensionImpl: undefined } });
      const result = runtime.syncPiExtension();

      assert.strictEqual(result.status, "ok");
      assert.strictEqual(result.installed, true);
      assert.deepStrictEqual(logs, []);
    } finally {
      piInstall.registerPiExtension = originalRegister;
      console.log = originalLog;
    }
  });

  it("does not log CodeWhale hook sync when the config is already current", () => {
    const codewhaleInstall = require("../hooks/codewhale-install");
    const originalRegister = codewhaleInstall.registerCodewhaleHooks;
    const originalLog = console.log;
    const logs = [];
    codewhaleInstall.registerCodewhaleHooks = () => ({
      added: 0,
      removed: 7,
      updated: false,
      skipped: true,
    });
    console.log = (message) => logs.push(message);

    try {
      const { runtime } = makeRuntime({ ctx: { syncCodewhaleHooksImpl: undefined } });
      const result = runtime.syncCodewhaleHooks();

      assert.strictEqual(result.status, "ok");
      assert.strictEqual(result.added, 0);
      assert.strictEqual(result.updated, false);
      assert.deepStrictEqual(logs, []);
    } finally {
      codewhaleInstall.registerCodewhaleHooks = originalRegister;
      console.log = originalLog;
    }
  });
});
