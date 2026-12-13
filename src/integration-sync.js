"use strict";

function hasPositiveCount(value) {
  return Number.isFinite(value) && value > 0;
}

function asOk(result, fallback = {}) {
  if (result && typeof result === "object") {
    if (typeof result.status === "string") return result;
    return { status: "ok", ...result };
  }
  return { status: "ok", ...fallback };
}

function asSkipped(result, reason, message) {
  const base = result && typeof result === "object" ? result : {};
  return {
    status: "skipped",
    ...base,
    reason: (base.reason || reason),
    message: (base.message || message),
  };
}

function normalizeCountSyncResult(result, agentName, reason) {
  if (!result || typeof result !== "object") return { status: "ok" };
  if (typeof result.status === "string") return result;
  const changed =
    hasPositiveCount(result.added)
    || hasPositiveCount(result.updated)
    || hasPositiveCount(result.removed)
    || result.changed === true
    || result.created === true
    || result.configChanged === true;
  const alreadyCurrent = hasPositiveCount(result.skipped);
  if (!changed && !alreadyCurrent) {
    return asSkipped(result, reason, `${agentName} is not installed; skipped integration sync`);
  }
  return asOk(result);
}

function normalizeInstalledFlagResult(result, agentName, reason) {
  if (!result || typeof result !== "object") return { status: "ok" };
  if (typeof result.status === "string") return result;
  if (result.installed === false) {
    const skipReason = result.reason || reason;
    return asSkipped(result, skipReason, result.message || defaultInstalledFlagSkipMessage(agentName, skipReason));
  }
  return asOk(result);
}

function isNotInstalledReason(reason) {
  return reason === "not-found"
    || reason === "not-installed"
    || (typeof reason === "string" && (
      reason.endsWith("-not-found")
      || reason.endsWith("-not-installed")
    ));
}

function defaultInstalledFlagSkipMessage(agentName, reason) {
  if (isNotInstalledReason(reason)) {
    return `${agentName} is not installed; skipped integration sync`;
  }
  return reason
    ? `${agentName} integration sync skipped: ${reason}`
    : `${agentName} integration sync skipped`;
}

function createIntegrationSyncRuntime(options = {}) {
  const ctx = options.ctx || {};
  const setImmediateFn = options.setImmediate || ctx.setImmediate || setImmediate;
  const getHookServerPort = options.getHookServerPort;
  const shouldManageClaudeHooks = options.shouldManageClaudeHooks;
  const isAgentEnabled = typeof options.isAgentEnabled === "function" ? options.isAgentEnabled : (() => true);
  const shouldSyncAgentIntegration = typeof options.shouldSyncAgentIntegration === "function"
    ? options.shouldSyncAgentIntegration
    : isAgentEnabled;
  const getAgentIntegrationOptions = typeof options.getAgentIntegrationOptions === "function"
    ? options.getAgentIntegrationOptions
    : (() => ({}));
  const startClaudeSettingsWatcher = options.startClaudeSettingsWatcher;
  const stopClaudeSettingsWatcher = options.stopClaudeSettingsWatcher;
  const platform = options.platform || process.platform;
  // Desktop discovery is a static cache on Windows; warm it once at startup so
  // the installation detector and Doctor can see the desktop app. This runs
  // even when DSH is not enabled, because those surfaces exist to help users
  // who have not enabled anything yet.
  const preheatDshDesktopDiscovery = typeof options.preheatDshDesktopDiscovery === "function"
    ? options.preheatDshDesktopDiscovery
    : async () => {
      if (platform !== "win32") return;
      const { refreshDshDesktopDiscovery } = require("../hooks/dsh-install.js");
      await refreshDshDesktopDiscovery({});
    };

  function readAgentIntegrationOptions(agentId) {
    try {
      const result = getAgentIntegrationOptions(agentId);
      return result && typeof result === "object" ? result : {};
    } catch (err) {
      console.warn(`Clawd: failed to read ${agentId} integration options:`, err && err.message);
      return {};
    }
  }

  function syncClawdHooks(options = {}) {
    const source = typeof options.source === "string" ? options.source : null;
    const automatic = options.automatic !== false;
    try {
      if (typeof ctx.syncClawdHooksImpl === "function") {
        const implOptions = {
          autoStart: ctx.autoStartWithClaude,
          port: getHookServerPort(),
          source,
          automatic,
        };
        // Settings passes the folder list it is about to commit, so the
        // install covers the same extra Claude folders prefs will record.
        if (Array.isArray(options.claudeConfigDirs)) implOptions.claudeConfigDirs = options.claudeConfigDirs;
        return ctx.syncClawdHooksImpl(implOptions);
      }
      const {
        registerHooks,
        registerClaudeStatusline,
        unregisterClaudeStatusline,
      } = require("../hooks/install.js");
      // This branch is a best-effort fallback used only when no server-owned
      // syncClawdHooksImpl is wired (production always wires the operation
      // queue). It does NOT go through preflightClaudeRuntime, so it does not
      // promise the queue's preflight-before-mutation atomicity: registerHooks
      // can commit settings before a statusline failure is surfaced below.
      // Keep the queue path for anything that needs atomic Settings Install.
      const { added, updated, removed } = registerHooks({
        silent: true,
        autoStart: ctx.autoStartWithClaude,
        port: getHookServerPort(),
      });
      if (added > 0 || updated > 0 || removed > 0) {
        console.log(`Clawd: synced hooks (added ${added}, updated ${updated}, removed ${removed})`);
      }
      // Statusline registration is best-effort and reported separately: it only
      // takes the slot when empty/already ours (never overwrites a user's own
      // statusline), so a skip here is expected and must not affect the
      // hooks-sync status returned below.
      try {
        if (ctx.claudeQuotaCollectionEnabled === true) {
          const statuslineResult = registerClaudeStatusline({ silent: true });
          if (statuslineResult && statuslineResult.error) {
            // Best-effort: a statusline failure must not fail the hooks-sync
            // result, but it must be visible rather than silently reported as
            // a successful install.
            console.warn(
              "Clawd: failed to sync Claude Code statusline:",
              statuslineResult.error.message || statuslineResult.error.reason
            );
          } else if (statuslineResult.changed) {
            console.log("Clawd: registered Claude Code statusline (rate limit quota)");
          }
        } else {
          unregisterClaudeStatusline({ backup: true, silent: true });
        }
      } catch (statuslineErr) {
        console.warn("Clawd: failed to sync Claude Code statusline:", statuslineErr.message);
      }
      return { status: "ok", added, updated, removed };
    } catch (err) {
      console.warn("Clawd: failed to sync hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Claude hooks" };
    }
  }

  function syncGeminiHooks() {
    try {
      if (typeof ctx.syncGeminiHooksImpl === "function") return ctx.syncGeminiHooksImpl();
      const { registerGeminiHooks } = require("../hooks/gemini-install.js");
      const result = registerGeminiHooks({ silent: true });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced Gemini hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "Gemini CLI", "gemini-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync Gemini hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Gemini hooks" };
    }
  }

  function syncAntigravityHooks() {
    try {
      if (typeof ctx.syncAntigravityHooksImpl === "function") return ctx.syncAntigravityHooksImpl();
      const { registerAntigravityHooks, registerAntigravityStatusline } = require("../hooks/antigravity-install.js");
      const result = registerAntigravityHooks({ silent: true });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced Antigravity hooks (added ${result.added}, updated ${result.updated})`);
      }
      // Statusline registration is best-effort and reported separately: it only
      // takes the slot when empty/already ours (never overwrites a user's own
      // statusline), so a skip here is expected and must not affect the
      // hooks-sync status returned below.
      try {
        const statuslineResult = registerAntigravityStatusline({ silent: true });
        if (statuslineResult.changed) {
          console.log("Clawd: registered Antigravity statusline (context usage)");
        }
      } catch (statuslineErr) {
        console.warn("Clawd: failed to sync Antigravity statusline:", statuslineErr.message);
      }
      return normalizeInstalledFlagResult(result, "Antigravity CLI", "antigravity-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync Antigravity hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Antigravity hooks" };
    }
  }

  function syncCodeBuddyHooks(options = {}) {
    try {
      const permissionTarget = options.permissionTarget && typeof options.permissionTarget === "object"
        ? options.permissionTarget
        : { mode: "local" };
      const syncOptions = { ...options, permissionTarget, port: getHookServerPort() };
      if (typeof ctx.syncCodeBuddyHooksImpl === "function") return ctx.syncCodeBuddyHooksImpl(syncOptions);
      const { registerCodeBuddyHooks } = require("../hooks/codebuddy-install.js");
      const result = registerCodeBuddyHooks({ ...syncOptions, silent: true });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced CodeBuddy hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "CodeBuddy", "codebuddy-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync CodeBuddy hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync CodeBuddy hooks" };
    }
  }

  function syncWorkBuddyHooks() {
    try {
      if (typeof ctx.syncWorkBuddyHooksImpl === "function") return ctx.syncWorkBuddyHooksImpl();
      const { registerWorkBuddyHooks } = require("../hooks/workbuddy-install.js");
      const result = registerWorkBuddyHooks({ silent: true });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced WorkBuddy hooks (added ${result.added}, updated ${result.updated})`);
      }
      for (const warning of result.warnings || []) console.warn(`Clawd: ${warning}`);
      return normalizeCountSyncResult(result, "WorkBuddy", "workbuddy-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync WorkBuddy hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync WorkBuddy hooks" };
    }
  }

  function syncGrokBuildHooks() {
    try {
      if (typeof ctx.syncGrokBuildHooksImpl === "function") return ctx.syncGrokBuildHooksImpl();
      const { registerGrokHooks } = require("../hooks/grok-install.js");
      const result = registerGrokHooks({ silent: true });
      if (result && result.status === "skipped") {
        return { status: "skipped", reason: "grok-not-installed" };
      }
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced Grok Build hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "Grok Build", "grok-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync Grok Build hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Grok Build hooks" };
    }
  }

  function syncTraeCodeHooks() {
    try {
      if (typeof ctx.syncTraeCodeHooksImpl === "function") return ctx.syncTraeCodeHooksImpl();
      const { registerTraeCodeHooks } = require("../hooks/traecode-install.js");
      const result = registerTraeCodeHooks({ silent: true });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced TraeCode hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "TraeCode", "traecode-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync TraeCode hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync TraeCode hooks" };
    }
  }

  function syncKiroDesktopHooks() {
    try {
      if (typeof ctx.syncKiroDesktopHooksImpl === "function") return ctx.syncKiroDesktopHooksImpl();
      const { registerKiroDesktopHooks } = require("../hooks/kiro-desktop-install.js");
      const result = registerKiroDesktopHooks({ silent: true });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced Kiro IDE hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "Kiro IDE", "kiro-desktop-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync Kiro IDE hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Kiro IDE hooks" };
    }
  }

  function syncMinimaxHooks() {
    try {
      if (typeof ctx.syncMinimaxHooksImpl === "function") return ctx.syncMinimaxHooksImpl();
      const { installMinimaxPlugin } = require("../hooks/minimax-install.js");
      const result = installMinimaxPlugin({ silent: true });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced MiniMax Code plugin (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "MiniMax Code", "minimax-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync MiniMax Code plugin:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync MiniMax Code plugin" };
    }
  }

  function syncKiroHooks() {
    try {
      if (typeof ctx.syncKiroHooksImpl === "function") return ctx.syncKiroHooksImpl();
      const { registerKiroHooks } = require("../hooks/kiro-install.js");
      const result = registerKiroHooks({ silent: true });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced Kiro hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "Kiro CLI", "kiro-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync Kiro hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Kiro hooks" };
    }
  }

  function syncKiroCrewHooks(options = {}) {
    const syncOptions = options && typeof options === "object" ? options : {};
    const registrationOptions = {
      silent: true,
      preserveDisabled: syncOptions.automatic !== false,
    };
    try {
      if (typeof ctx.syncKiroCrewHooksImpl === "function") return ctx.syncKiroCrewHooksImpl(registrationOptions);
      const { registerKiroCrewHooks } = require("../hooks/kirocrew-install.js");
      const result = registerKiroCrewHooks(registrationOptions);
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced KiroCrew hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "KiroCrew", "kirocrew-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync KiroCrew hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync KiroCrew hooks" };
    }
  }

  function repairKiroCrewHooks(options = {}) {
    return syncKiroCrewHooks({ ...options, automatic: false });
  }

  function syncKimiHooks() {
    try {
      if (typeof ctx.syncKimiHooksImpl === "function") return ctx.syncKimiHooksImpl();
      const { registerKimiHooks } = require("../hooks/kimi-install.js");
      const result = registerKimiHooks({ silent: true });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced Kimi hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "Kimi Code", "kimi-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync Kimi hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Kimi hooks" };
    }
  }

  function syncQwenHooks() {
    try {
      if (typeof ctx.syncQwenHooksImpl === "function") return ctx.syncQwenHooksImpl();
      const { registerQwenCodeHooks } = require("../hooks/qwen-code-install.js");
      const result = registerQwenCodeHooks({ silent: true });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced Qwen hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "Qwen Code", "qwen-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync Qwen hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Qwen hooks" };
    }
  }

  function syncZcodeHooks() {
    try {
      if (typeof ctx.syncZcodeHooksImpl === "function") return ctx.syncZcodeHooksImpl();
      const { registerZcodeHooks } = require("../hooks/zcode-install.js");
      const result = registerZcodeHooks({ silent: true });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced ZCode hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "ZCode", "zcode-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync ZCode hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync ZCode hooks" };
    }
  }

  function syncCodexHooks() {
    try {
      if (typeof ctx.syncCodexHooksImpl === "function") return ctx.syncCodexHooksImpl();
      const { registerCodexHooks } = require("../hooks/codex-install.js");
      const result = registerCodexHooks({ silent: true });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced Codex hooks (added ${result.added}, updated ${result.updated})`);
      }
      if (Array.isArray(result.warnings)) {
        for (const warning of result.warnings) console.warn(`Clawd: Codex hook sync warning: ${warning}`);
      }
      return normalizeCountSyncResult(result, "Codex CLI", "codex-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync Codex hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Codex hooks" };
    }
  }

  function repairCodexHooks(options = {}) {
    try {
      if (typeof ctx.repairCodexHooksImpl === "function") return ctx.repairCodexHooksImpl(options);
      const { registerCodexHooks } = require("../hooks/codex-install.js");
      const { added, updated, configChanged, warnings } = registerCodexHooks({
        silent: true,
        forceCodexHooksFeature: options && options.forceCodexHooksFeature === true,
      });
      if (added > 0 || updated > 0 || configChanged) {
        console.log(`Clawd: repaired Codex hooks (added ${added}, updated ${updated}, configChanged=${!!configChanged})`);
      }
      if (Array.isArray(warnings)) {
        for (const warning of warnings) console.warn(`Clawd: Codex hook repair warning: ${warning}`);
        if (warnings.length > 0) {
          return {
            status: "error",
            message: `Codex hooks were repaired, but ${warnings.join("; ")}`,
          };
        }
      }
      return {
        status: "ok",
        added,
        updated,
        configChanged,
        message: configChanged
          ? "Codex hooks repaired and [features].hooks updated"
          : "Codex hooks repaired",
      };
    } catch (err) {
      console.warn("Clawd: failed to repair Codex hooks:", err.message);
      return { status: "error", message: err && err.message };
    }
  }

  function syncCursorHooks() {
    try {
      const result = typeof ctx.syncCursorHooksImpl === "function"
        ? ctx.syncCursorHooksImpl()
        : require("../hooks/cursor-install.js").registerCursorHooks({ silent: true });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced Cursor hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "Cursor Agent", "cursor-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync Cursor hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Cursor hooks" };
    }
  }

  function syncCopilotHooks() {
    try {
      if (typeof ctx.syncCopilotHooksImpl === "function") return ctx.syncCopilotHooksImpl();
      const { registerCopilotHooks } = require("../hooks/copilot-install.js");
      const result = registerCopilotHooks({ silent: true });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced Copilot hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "Copilot CLI", "copilot-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync Copilot hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Copilot hooks" };
    }
  }

  async function syncDeepSeekHarnessPlugin(options = {}) {
    try {
      const operation = options.operation
        || (options.source === "settings-agent-install"
          ? "install"
          : (options.automatic === false ? "explicit-repair" : "startup-sync"));
      const normalizedOptions = { ...options, silent: true, operation };
      if (typeof ctx.syncDeepSeekHarnessPluginImpl === "function") {
        return await ctx.syncDeepSeekHarnessPluginImpl(normalizedOptions);
      }
      const { syncDeepSeekHarnessIntegration } = require("../hooks/dsh-install.js");
      return await syncDeepSeekHarnessIntegration(normalizedOptions);
    } catch (err) {
      console.warn("Clawd: failed to sync DeepSeek Harness plugin:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync DeepSeek Harness plugin" };
    }
  }

  function repairDeepSeekHarnessPlugin(options = {}) {
    return syncDeepSeekHarnessPlugin({ ...options, operation: "explicit-repair", automatic: false });
  }

  function syncOpencodePlugin(options = {}) {
    try {
      // #1026: homeDir/configPath/managedRoot/pluginDir/source/automatic must
      // reach the real installer (and any injected test impl), or alternate
      // homes and startup-vs-interactive lock semantics are lost here.
      const normalizedOptions = { ...options, silent: true };
      if (typeof ctx.syncOpencodePluginImpl === "function") return ctx.syncOpencodePluginImpl(normalizedOptions);
      const { registerOpencodePlugin } = require("../hooks/opencode-install.js");
      const result = registerOpencodePlugin(normalizedOptions);
      if (result.added || result.created) {
        console.log(`Clawd: synced opencode plugin (added=${result.added}, created=${result.created})`);
      }
      if (result && result.reason === "opencode-not-found") {
        return asSkipped(result, "opencode-not-found", "opencode is not installed; skipped plugin sync");
      }
      if (result && result.status === "skipped") {
        return asSkipped(result, result.reason || "opencode-skipped", result.message || "opencode plugin sync skipped");
      }
      if (result && result.status === "error") {
        return { ...result, message: result.message || "Failed to sync opencode plugin" };
      }
      return asOk(result);
    } catch (err) {
      console.warn("Clawd: failed to sync opencode plugin:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync opencode plugin" };
    }
  }

  function syncMimocodePlugin(options = {}) {
    try {
      const normalizedOptions = { ...options, silent: true };
      if (typeof ctx.syncMimocodePluginImpl === "function") return ctx.syncMimocodePluginImpl(normalizedOptions);
      const { registerMimocodePlugin } = require("../hooks/mimocode-install.js");
      const result = registerMimocodePlugin(normalizedOptions);
      if (result.added || result.created) {
        console.log(`Clawd: synced mimocode plugin (added=${result.added}, created=${result.created})`);
      }
      if (result && result.reason === "mimocode-not-found") {
        return asSkipped(result, "mimocode-not-found", "mimocode is not installed; skipped plugin sync");
      }
      return asOk(result);
    } catch (err) {
      console.warn("Clawd: failed to sync mimocode plugin:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync mimocode plugin" };
    }
  }

  function syncPiExtension() {
    try {
      if (typeof ctx.syncPiExtensionImpl === "function") return ctx.syncPiExtensionImpl();
      const { registerPiExtension } = require("../hooks/pi-install.js");
      const result = registerPiExtension({ silent: true });
      if (result.installed && result.updated) {
        console.log("Clawd: synced Pi extension");
      }
      return normalizeInstalledFlagResult(result, "Pi", "pi-not-found");
    } catch (err) {
      console.warn("Clawd: failed to sync Pi extension:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Pi extension" };
    }
  }

  function syncOmpExtension() {
    try {
      if (typeof ctx.syncOmpExtensionImpl === "function") return ctx.syncOmpExtensionImpl();
      const { registerOmpExtension } = require("../hooks/omp-install.js");
      const result = registerOmpExtension({ silent: true });
      if (result.installed && result.updated) {
        console.log("Clawd: synced OMP extension");
      }
      // The community bridge owns the same events; leaving it in place is a
      // deliberate skip, not a failure.
      if (result && result.reason === "standalone-bridge-present") {
        return asSkipped(
          result,
          "standalone-bridge-present",
          "clawd-on-desk-omp.ts already bridges OMP; skipped extension sync"
        );
      }
      return normalizeInstalledFlagResult(result, "OMP", "omp-not-found");
    } catch (err) {
      console.warn("Clawd: failed to sync OMP extension:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync OMP extension" };
    }
  }

  function syncOpenClawPlugin() {
    try {
      if (typeof ctx.syncOpenClawPluginImpl === "function") return ctx.syncOpenClawPluginImpl();
      const { registerOpenClawPlugin } = require("../hooks/openclaw-install.js");
      const result = registerOpenClawPlugin({ silent: true });
      if (result.installed && result.updated) {
        console.log("Clawd: synced OpenClaw plugin");
      }
      return normalizeInstalledFlagResult(result, "OpenClaw", "openclaw-not-found");
    } catch (err) {
      console.warn("Clawd: failed to sync OpenClaw plugin:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync OpenClaw plugin" };
    }
  }

  function repairOpenClawPlugin() {
    try {
      if (typeof ctx.repairOpenClawPluginImpl === "function") return ctx.repairOpenClawPluginImpl();
      const { registerOpenClawPlugin } = require("../hooks/openclaw-install.js");
      const result = registerOpenClawPlugin({ silent: true, useCliFallback: true });
      if (result.status === "error" || result.installed === false) {
        return {
          status: "error",
          message: result.message || result.reason || "Failed to repair OpenClaw plugin",
        };
      }
      return { status: "ok", ...result, message: "OpenClaw plugin repaired" };
    } catch (err) {
      console.warn("Clawd: failed to repair OpenClaw plugin:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to repair OpenClaw plugin" };
    }
  }

  function syncHermesPlugin() {
    try {
      if (typeof ctx.syncHermesPluginImpl === "function") return ctx.syncHermesPluginImpl();
      const { isHermesInstalled, registerHermesPlugin } = require("../hooks/hermes-install.js");
      const installed = typeof ctx.isHermesInstalledImpl === "function"
        ? ctx.isHermesInstalledImpl()
        : isHermesInstalled();
      if (!installed) {
        return {
          status: "skipped",
          reason: "hermes-not-installed",
          message: "Hermes Agent is not installed; skipped plugin sync",
        };
      }
      const result = registerHermesPlugin({ silent: true });
      if (result && result.status === "error") {
        console.warn("Clawd: failed to sync Hermes plugin:", result.message);
        return result;
      }
      if (result && (result.installed > 0 || result.updated > 0)) {
        console.log(`Clawd: synced Hermes plugin (installed=${result.installed}, updated=${result.updated})`);
      }
      return asOk(result);
    } catch (err) {
      console.warn("Clawd: failed to sync Hermes plugin:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Hermes plugin" };
    }
  }

  function syncQoderHooks() {
    try {
      if (typeof ctx.syncQoderHooksImpl === "function") return ctx.syncQoderHooksImpl();
      const { registerQoderHooks } = require("../hooks/qoder-install.js");
      const result = registerQoderHooks({ silent: true });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced Qoder hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "Qoder", "qoder-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync Qoder hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Qoder hooks" };
    }
  }

  function syncCodewhaleHooks() {
    try {
      if (typeof ctx.syncCodewhaleHooksImpl === "function") return ctx.syncCodewhaleHooksImpl();
      const { registerCodewhaleHooks } = require("../hooks/codewhale-install.js");
      const result = registerCodewhaleHooks({ silent: true });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced CodeWhale hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "CodeWhale", "codewhale-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync CodeWhale hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync CodeWhale hooks" };
    }
  }

  function syncReasonixHooks() {
    try {
      if (typeof ctx.syncReasonixHooksImpl === "function") return ctx.syncReasonixHooksImpl();
      const { registerReasonixHooks } = require("../hooks/reasonix-install.js");
      const result = registerReasonixHooks({ silent: true });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced Reasonix hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "Reasonix", "reasonix-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync Reasonix hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Reasonix hooks" };
    }
  }

  function syncQoderWorkHooks() {
    try {
      if (typeof ctx.syncQoderWorkHooksImpl === "function") return ctx.syncQoderWorkHooksImpl();
      const { registerQoderWorkHooks } = require("../hooks/qoderwork-install.js");
      const result = registerQoderWorkHooks({ silent: true });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced QoderWork hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "QoderWork", "qoderwork-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync QoderWork hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync QoderWork hooks" };
    }
  }

  function syncQwenWorkHooks() {
    try {
      if (typeof ctx.syncQwenWorkHooksImpl === "function") return ctx.syncQwenWorkHooksImpl();
      const { registerQwenWorkHooks } = require("../hooks/qwenwork-install.js");
      const result = registerQwenWorkHooks({ silent: true });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced QwenWork hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "QwenWork", "qwenwork-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync QwenWork hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync QwenWork hooks" };
    }
  }

  const AGENT_INTEGRATION_SYNCERS = Object.freeze({
    "gemini-cli": syncGeminiHooks,
    "antigravity-cli": syncAntigravityHooks,
    "cursor-agent": syncCursorHooks,
    "copilot-cli": syncCopilotHooks,
    codebuddy: syncCodeBuddyHooks,
    workbuddy: syncWorkBuddyHooks,
    "grok-build": syncGrokBuildHooks,
    "kiro-cli": syncKiroHooks,
    kirocrew: syncKiroCrewHooks,
    "kiro-desktop": syncKiroDesktopHooks,
    "kimi-cli": syncKimiHooks,
    "qwen-code": syncQwenHooks,
    zcode: syncZcodeHooks,
    codewhale: syncCodewhaleHooks,
    codex: syncCodexHooks,
    "deepseek-harness": syncDeepSeekHarnessPlugin,
    opencode: syncOpencodePlugin,
    mimocode: syncMimocodePlugin,
    pi: syncPiExtension,
    omp: syncOmpExtension,
    openclaw: syncOpenClawPlugin,
    hermes: syncHermesPlugin,
    qoder: syncQoderHooks,
    reasonix: syncReasonixHooks,
    qoderwork: syncQoderWorkHooks,
    traecode: syncTraeCodeHooks,
    qwenwork: syncQwenWorkHooks,
    minimax: syncMinimaxHooks,
  });

  const AGENT_INTEGRATION_REPAIRERS = Object.freeze({
    ...AGENT_INTEGRATION_SYNCERS,
    codex: repairCodexHooks,
    "deepseek-harness": repairDeepSeekHarnessPlugin,
    openclaw: repairOpenClawPlugin,
    kirocrew: repairKiroCrewHooks,
  });

  function isClaudeSyncErrorResult(result) {
    return !!(result && typeof result === "object" && result.status === "error");
  }

  function syncIntegrationForAgent(agentId, options = {}) {
    if (agentId === "claude-code") {
      if (!shouldManageClaudeHooks()) return false;
      const result = syncClawdHooks(options);
      // Claude watcher baseline seeding reads settings.json, so it must not run
      // until this sync has actually settled — an in-flight (queued) async sync
      // must not be mistaken for a completed one. Synchronous/test-injected
      // seams (no .then) keep the prior immediate-start behavior.
      //
      // The watcher only starts when the sync actually succeeded: Settings
      // Agent Install/Enable call this path with the agent's installed/enabled
      // state still contingent on THIS result — starting the watcher on
      // failure would leave it running for an agent prefs still show as
      // disabled/uninstalled. (Doctor Fix's repairIntegrationForAgent()
      // below starts the watcher unconditionally instead, since by the time
      // it runs, enabled is already an established precondition independent
      // of this particular repair's outcome.)
      if (result && typeof result === "object" && typeof result.then === "function") {
        return result.then((resolved) => {
          if (!isClaudeSyncErrorResult(resolved)) startClaudeSettingsWatcher();
          return resolved;
        });
      }
      if (!isClaudeSyncErrorResult(result)) startClaudeSettingsWatcher();
      return result && typeof result === "object" ? result : true;
    }
    const sync = AGENT_INTEGRATION_SYNCERS[agentId];
    if (typeof sync !== "function") return false;
    const result = sync(options);
    return result && typeof result === "object" ? result : true;
  }

  function repairIntegrationForAgent(agentId, options = {}) {
    if (agentId === "claude-code") {
      // Doctor Fix only runs once claude-code is already confirmed installed
      // and enabled (checked by the caller before invoking repair) — that
      // state does not depend on this repair's outcome, so the watcher
      // belongs running regardless of whether this specific attempt verifies
      // healthy. start() is idempotent, so this is a no-op if it's already up.
      const result = syncIntegrationForAgent(agentId, { source: "doctor", automatic: false });
      if (result && typeof result === "object" && typeof result.then === "function") {
        return result.then((resolved) => {
          startClaudeSettingsWatcher();
          return resolved;
        });
      }
      startClaudeSettingsWatcher();
      return result;
    }
    const repair = AGENT_INTEGRATION_REPAIRERS[agentId];
    if (typeof repair !== "function") return false;
    const result = repair(options);
    // Async installers are themselves structured results in flight. Returning
    // true here used to let Settings/Doctor commit success before DSH's
    // plugin mutation and post-verification had even settled.
    return result && typeof result === "object" ? result : true;
  }

  function stopIntegrationForAgent(agentId) {
    if (agentId !== "claude-code") return false;
    return stopClaudeSettingsWatcher();
  }

  function uninstallIntegrationForAgent(agentId) {
    try {
      if (
        ctx.uninstallIntegrationImpls
        && typeof ctx.uninstallIntegrationImpls === "object"
        && typeof ctx.uninstallIntegrationImpls[agentId] === "function"
      ) {
        if (agentId === "claude-code") stopClaudeSettingsWatcher();
        return ctx.uninstallIntegrationImpls[agentId]({ silent: true });
      }
      const {
        AGENT_CLEANERS,
        buildCleanupOptionsForHome,
      } = require("../hooks/cleanup-integrations.js");
      const uninstall = AGENT_CLEANERS && AGENT_CLEANERS[agentId];
      if (typeof uninstall !== "function") return false;
      if (agentId === "claude-code") stopClaudeSettingsWatcher();
      const cleanupOptions = ctx.cleanupOptions && typeof ctx.cleanupOptions === "object"
        ? ctx.cleanupOptions
        : {};
      const plan = buildCleanupOptionsForHome(ctx.cleanupHomeDir || ctx.homeDir, cleanupOptions);
      const agentOptions = plan.byAgent && plan.byAgent[agentId];
      if (!agentOptions) return false;
      const result = uninstall({ ...agentOptions, silent: true });
      return result && typeof result === "object" ? result : true;
    } catch (err) {
      console.warn(`Clawd: failed to uninstall ${agentId} integration:`, err.message);
      return {
        status: "error",
        message: err && err.message ? err.message : `Failed to uninstall ${agentId} integration`,
      };
    }
  }

  function syncEnabledStartupIntegrations() {
    // Fire-and-forget: the sync loop must not wait on a PowerShell read. The
    // platform gate is here so non-Windows hosts never start one.
    if (platform === "win32") {
      Promise.resolve()
        .then(() => preheatDshDesktopDiscovery())
        .catch((err) => console.warn(
          "Clawd: DeepSeek Harness desktop discovery preheat failed:",
          err && err.message ? err.message : err
        ));
    }
    if (shouldManageClaudeHooks() && shouldSyncAgentIntegration("claude-code")) {
      const result = syncClawdHooks({ source: "startup", automatic: true });
      if (result && typeof result === "object" && typeof result.then === "function") {
        result.then(() => startClaudeSettingsWatcher());
      } else {
        startClaudeSettingsWatcher();
      }
    }
    // Claude is already queued/async; spread the remaining synchronous installers across turns.
    const startupSyncs = [];
    for (const [agentId, sync] of Object.entries(AGENT_INTEGRATION_SYNCERS)) {
      if (shouldSyncAgentIntegration(agentId)) startupSyncs.push([agentId, sync]);
    }

    let index = 0;
    function runNext() {
      // Settings can disable or uninstall an integration between turns.
      const [agentId, sync] = startupSyncs[index++];
      if (shouldSyncAgentIntegration(agentId)) sync(readAgentIntegrationOptions(agentId));
      if (index < startupSyncs.length) setImmediateFn(runNext);
    }
    if (startupSyncs.length) runNext();
  }

  return {
    syncClawdHooks,
    syncGeminiHooks,
    syncAntigravityHooks,
    syncCursorHooks,
    syncCopilotHooks,
    syncCodeBuddyHooks,
    syncWorkBuddyHooks,
    syncKiroHooks,
    syncKiroDesktopHooks,
    syncKimiHooks,
    syncQwenHooks,
    syncZcodeHooks,
    syncCodewhaleHooks,
    syncCodexHooks,
    syncDeepSeekHarnessPlugin,
    syncOpencodePlugin,
    syncMimocodePlugin,
    syncPiExtension,
    syncOmpExtension,
    syncOpenClawPlugin,
    syncHermesPlugin,
    syncQoderHooks,
    syncReasonixHooks,
    syncQoderWorkHooks,
    syncTraeCodeHooks,
    syncMinimaxHooks,
    repairCodexHooks,
    repairOpenClawPlugin,
    syncIntegrationForAgent,
    repairIntegrationForAgent,
    stopIntegrationForAgent,
    uninstallIntegrationForAgent,
    syncEnabledStartupIntegrations,
  };
}

module.exports = {
  createIntegrationSyncRuntime,
};
