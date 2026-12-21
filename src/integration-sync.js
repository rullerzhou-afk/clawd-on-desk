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

// Installers that look the Node binary up themselves (synchronously, on the
// main thread) when handed no nodeBin; pi and omp use that directory to find
// their own command. Startup resolves the path once, off the main thread, and
// hands it to each of these.
const SHARED_NODE_BIN_AGENTS = Object.freeze(new Set([
  "gemini-cli",
  "antigravity-cli",
  "cursor-agent",
  "copilot-cli",
  "codebuddy",
  "workbuddy",
  "grok-build",
  "kiro-cli",
  "kirocrew",
  "kiro-desktop",
  "kimi-cli",
  "qwen-code",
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
]));

// Installers treat `nodeBin: null` differently from an absent key (some skip
// their own lookup and write nothing), so the key is only added for a real path.
function sharedNodeBinOption(options = {}) {
  return typeof options.nodeBin === "string" && options.nodeBin
    ? { nodeBin: options.nodeBin }
    : {};
}

function createIntegrationSyncRuntime(options = {}) {
  const ctx = options.ctx || {};
  const getHookServerPort = options.getHookServerPort;
  const shouldManageClaudeHooks = options.shouldManageClaudeHooks;
  const isAgentEnabled = typeof options.isAgentEnabled === "function" ? options.isAgentEnabled : (() => true);
  const shouldSyncAgentIntegration = typeof options.shouldSyncAgentIntegration === "function"
    ? options.shouldSyncAgentIntegration
    : isAgentEnabled;
  const getAgentIntegrationOptions = typeof options.getAgentIntegrationOptions === "function"
    ? options.getAgentIntegrationOptions
    : (() => ({}));
  const resolveNodeBinAsync = typeof options.resolveNodeBinAsync === "function"
    ? options.resolveNodeBinAsync
    : () => require("../hooks/server-config.js").resolveNodeBinAsync();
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

  function syncGeminiHooks(options = {}) {
    try {
      if (typeof ctx.syncGeminiHooksImpl === "function") return ctx.syncGeminiHooksImpl(sharedNodeBinOption(options));
      const { registerGeminiHooks } = require("../hooks/gemini-install.js");
      const result = registerGeminiHooks({ silent: true, ...sharedNodeBinOption(options) });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced Gemini hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "Gemini CLI", "gemini-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync Gemini hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Gemini hooks" };
    }
  }

  function syncAntigravityHooks(options = {}) {
    try {
      if (typeof ctx.syncAntigravityHooksImpl === "function") return ctx.syncAntigravityHooksImpl(sharedNodeBinOption(options));
      const { registerAntigravityHooks, registerAntigravityStatusline } = require("../hooks/antigravity-install.js");
      const result = registerAntigravityHooks({ silent: true, ...sharedNodeBinOption(options) });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced Antigravity hooks (added ${result.added}, updated ${result.updated})`);
      }
      // Statusline registration is best-effort and reported separately: it only
      // takes the slot when empty/already ours (never overwrites a user's own
      // statusline), so a skip here is expected and must not affect the
      // hooks-sync status returned below.
      try {
        const statuslineResult = registerAntigravityStatusline({ silent: true, ...sharedNodeBinOption(options) });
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

  function syncWorkBuddyHooks(options = {}) {
    try {
      if (typeof ctx.syncWorkBuddyHooksImpl === "function") return ctx.syncWorkBuddyHooksImpl(sharedNodeBinOption(options));
      const { registerWorkBuddyHooks } = require("../hooks/workbuddy-install.js");
      const result = registerWorkBuddyHooks({ silent: true, ...sharedNodeBinOption(options) });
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

  function syncGrokBuildHooks(options = {}) {
    try {
      if (typeof ctx.syncGrokBuildHooksImpl === "function") return ctx.syncGrokBuildHooksImpl(sharedNodeBinOption(options));
      const { registerGrokHooks } = require("../hooks/grok-install.js");
      const result = registerGrokHooks({ silent: true, ...sharedNodeBinOption(options) });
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

  function syncTraeCodeHooks(options = {}) {
    try {
      if (typeof ctx.syncTraeCodeHooksImpl === "function") return ctx.syncTraeCodeHooksImpl(sharedNodeBinOption(options));
      const { registerTraeCodeHooks } = require("../hooks/traecode-install.js");
      const result = registerTraeCodeHooks({ silent: true, ...sharedNodeBinOption(options) });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced TraeCode hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "TraeCode", "traecode-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync TraeCode hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync TraeCode hooks" };
    }
  }

  function syncKiroDesktopHooks(options = {}) {
    try {
      if (typeof ctx.syncKiroDesktopHooksImpl === "function") return ctx.syncKiroDesktopHooksImpl(sharedNodeBinOption(options));
      const { registerKiroDesktopHooks } = require("../hooks/kiro-desktop-install.js");
      const result = registerKiroDesktopHooks({ silent: true, ...sharedNodeBinOption(options) });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced Kiro IDE hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "Kiro IDE", "kiro-desktop-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync Kiro IDE hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Kiro IDE hooks" };
    }
  }

  function syncMinimaxHooks(options = {}) {
    try {
      if (typeof ctx.syncMinimaxHooksImpl === "function") return ctx.syncMinimaxHooksImpl(sharedNodeBinOption(options));
      const { installMinimaxPlugin } = require("../hooks/minimax-install.js");
      const result = installMinimaxPlugin({ silent: true, ...sharedNodeBinOption(options) });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced MiniMax Code plugin (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "MiniMax Code", "minimax-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync MiniMax Code plugin:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync MiniMax Code plugin" };
    }
  }

  function syncKiroHooks(options = {}) {
    try {
      if (typeof ctx.syncKiroHooksImpl === "function") return ctx.syncKiroHooksImpl(sharedNodeBinOption(options));
      const { registerKiroHooks } = require("../hooks/kiro-install.js");
      const result = registerKiroHooks({ silent: true, ...sharedNodeBinOption(options) });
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
      ...sharedNodeBinOption(syncOptions),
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

  function syncKimiHooks(options = {}) {
    try {
      if (typeof ctx.syncKimiHooksImpl === "function") return ctx.syncKimiHooksImpl(sharedNodeBinOption(options));
      const { registerKimiHooks } = require("../hooks/kimi-install.js");
      const result = registerKimiHooks({ silent: true, ...sharedNodeBinOption(options) });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced Kimi hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "Kimi Code", "kimi-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync Kimi hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Kimi hooks" };
    }
  }

  function syncQwenHooks(options = {}) {
    try {
      if (typeof ctx.syncQwenHooksImpl === "function") return ctx.syncQwenHooksImpl(sharedNodeBinOption(options));
      const { registerQwenCodeHooks } = require("../hooks/qwen-code-install.js");
      const result = registerQwenCodeHooks({ silent: true, ...sharedNodeBinOption(options) });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced Qwen hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "Qwen Code", "qwen-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync Qwen hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Qwen hooks" };
    }
  }

  function syncZcodeHooks(options = {}) {
    try {
      if (typeof ctx.syncZcodeHooksImpl === "function") return ctx.syncZcodeHooksImpl(sharedNodeBinOption(options));
      const { registerZcodeHooks } = require("../hooks/zcode-install.js");
      const result = registerZcodeHooks({ silent: true, ...sharedNodeBinOption(options) });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced ZCode hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "ZCode", "zcode-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync ZCode hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync ZCode hooks" };
    }
  }

  function syncCodexHooks(options = {}) {
    try {
      if (typeof ctx.syncCodexHooksImpl === "function") return ctx.syncCodexHooksImpl(sharedNodeBinOption(options));
      const { registerCodexHooks } = require("../hooks/codex-install.js");
      const result = registerCodexHooks({ silent: true, ...sharedNodeBinOption(options) });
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

  function syncCursorHooks(options = {}) {
    try {
      const result = typeof ctx.syncCursorHooksImpl === "function"
        ? ctx.syncCursorHooksImpl(sharedNodeBinOption(options))
        : require("../hooks/cursor-install.js").registerCursorHooks({ silent: true, ...sharedNodeBinOption(options) });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced Cursor hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "Cursor Agent", "cursor-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync Cursor hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Cursor hooks" };
    }
  }

  function syncCopilotHooks(options = {}) {
    try {
      if (typeof ctx.syncCopilotHooksImpl === "function") return ctx.syncCopilotHooksImpl(sharedNodeBinOption(options));
      const { registerCopilotHooks } = require("../hooks/copilot-install.js");
      const result = registerCopilotHooks({ silent: true, ...sharedNodeBinOption(options) });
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

  function syncPiExtension(options = {}) {
    try {
      if (typeof ctx.syncPiExtensionImpl === "function") return ctx.syncPiExtensionImpl(sharedNodeBinOption(options));
      const { registerPiExtension } = require("../hooks/pi-install.js");
      const result = registerPiExtension({ silent: true, ...sharedNodeBinOption(options) });
      if (result.installed && result.updated) {
        console.log("Clawd: synced Pi extension");
      }
      return normalizeInstalledFlagResult(result, "Pi", "pi-not-found");
    } catch (err) {
      console.warn("Clawd: failed to sync Pi extension:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Pi extension" };
    }
  }

  function syncOmpExtension(options = {}) {
    try {
      if (typeof ctx.syncOmpExtensionImpl === "function") return ctx.syncOmpExtensionImpl(sharedNodeBinOption(options));
      const { registerOmpExtension } = require("../hooks/omp-install.js");
      const result = registerOmpExtension({ silent: true, ...sharedNodeBinOption(options) });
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

  function syncQoderHooks(options = {}) {
    try {
      if (typeof ctx.syncQoderHooksImpl === "function") return ctx.syncQoderHooksImpl(sharedNodeBinOption(options));
      const { registerQoderHooks } = require("../hooks/qoder-install.js");
      const result = registerQoderHooks({ silent: true, ...sharedNodeBinOption(options) });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced Qoder hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "Qoder", "qoder-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync Qoder hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Qoder hooks" };
    }
  }

  function syncCodewhaleHooks(options = {}) {
    try {
      if (typeof ctx.syncCodewhaleHooksImpl === "function") return ctx.syncCodewhaleHooksImpl(sharedNodeBinOption(options));
      const { registerCodewhaleHooks } = require("../hooks/codewhale-install.js");
      const result = registerCodewhaleHooks({ silent: true, ...sharedNodeBinOption(options) });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced CodeWhale hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "CodeWhale", "codewhale-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync CodeWhale hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync CodeWhale hooks" };
    }
  }

  function syncReasonixHooks(options = {}) {
    try {
      if (typeof ctx.syncReasonixHooksImpl === "function") return ctx.syncReasonixHooksImpl(sharedNodeBinOption(options));
      const { registerReasonixHooks } = require("../hooks/reasonix-install.js");
      const result = registerReasonixHooks({ silent: true, ...sharedNodeBinOption(options) });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced Reasonix hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "Reasonix", "reasonix-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync Reasonix hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync Reasonix hooks" };
    }
  }

  function syncQoderWorkHooks(options = {}) {
    try {
      if (typeof ctx.syncQoderWorkHooksImpl === "function") return ctx.syncQoderWorkHooksImpl(sharedNodeBinOption(options));
      const { registerQoderWorkHooks } = require("../hooks/qoderwork-install.js");
      const result = registerQoderWorkHooks({ silent: true, ...sharedNodeBinOption(options) });
      if (hasPositiveCount(result.added) || hasPositiveCount(result.updated)) {
        console.log(`Clawd: synced QoderWork hooks (added ${result.added}, updated ${result.updated})`);
      }
      return normalizeCountSyncResult(result, "QoderWork", "qoderwork-not-installed");
    } catch (err) {
      console.warn("Clawd: failed to sync QoderWork hooks:", err.message);
      return { status: "error", message: err && err.message ? err.message : "Failed to sync QoderWork hooks" };
    }
  }

  function syncQwenWorkHooks(options = {}) {
    try {
      if (typeof ctx.syncQwenWorkHooksImpl === "function") return ctx.syncQwenWorkHooksImpl(sharedNodeBinOption(options));
      const { registerQwenWorkHooks } = require("../hooks/qwenwork-install.js");
      const result = registerQwenWorkHooks({ silent: true, ...sharedNodeBinOption(options) });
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

  // A startup round only runs its shared-Node syncers if it is still the
  // newest round when the lookup comes back; cancel bumps the counter so the
  // in-flight round gives up.
  let startupSyncRound = 0;

  function cancelStartupIntegrationSync() {
    startupSyncRound += 1;
  }

  // A throwing gate must not abandon the other agents or reject the round.
  function passesStartupSyncGate(agentId) {
    try {
      return Boolean(shouldSyncAgentIntegration(agentId));
    } catch (err) {
      console.warn(`Clawd: failed to check whether ${agentId} should sync at startup:`, err && err.message ? err.message : err);
      return false;
    }
  }

  // Each syncer catches its own errors, but that catch reads `err.message`, so
  // an installer (or a test double) that throws a non-Error such as null
  // escapes it. One such agent must not abandon the rest of the round.
  function runStartupSyncer(agentId, sync, options) {
    try {
      sync(options);
    } catch (err) {
      console.warn(`Clawd: failed to sync ${agentId} integration at startup:`, err && err.message ? err.message : err);
    }
  }

  async function syncEnabledStartupIntegrations() {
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
    const round = ++startupSyncRound;
    if (shouldManageClaudeHooks() && shouldSyncAgentIntegration("claude-code")) {
      const result = syncClawdHooks({ source: "startup", automatic: true });
      if (result && typeof result === "object" && typeof result.then === "function") {
        // Without the catch, a rejected sync or a throwing watcher start would
        // surface as an unhandled rejection.
        result
          .then(() => {
            if (round === startupSyncRound) startClaudeSettingsWatcher();
          })
          .catch((err) => {
            console.warn("Clawd: failed to finish the startup Claude hook sync:", err && err.message ? err.message : err);
          });
      } else {
        startClaudeSettingsWatcher();
      }
    }
    // Syncers that need no shared Node path run first: DSH in particular must
    // not be delayed past a concurrent Settings uninstall. The shared-Node
    // syncers follow in table order once the Node lookup has resolved. Each
    // syncer starts in that order; only the asynchronous work it kicks off
    // (such as Claude's queued sync) overlaps with the syncers after it.
    const sharedNodeSyncers = [];
    for (const [agentId, sync] of Object.entries(AGENT_INTEGRATION_SYNCERS)) {
      if (!passesStartupSyncGate(agentId)) continue;
      if (SHARED_NODE_BIN_AGENTS.has(agentId)) sharedNodeSyncers.push([agentId, sync]);
      else runStartupSyncer(agentId, sync, readAgentIntegrationOptions(agentId));
    }
    if (!sharedNodeSyncers.length) return;

    // One async lookup serves every shared-Node installer; without it each one
    // probes the login shell synchronously on the main thread.
    let nodeBin = null;
    try {
      const resolved = await resolveNodeBinAsync();
      nodeBin = typeof resolved === "string" ? resolved : null;
    } catch (err) {
      console.warn("Clawd: failed to resolve the Node path for startup sync:", err && err.message ? err.message : err);
    }
    if (round !== startupSyncRound) return;

    for (const [agentId, sync] of sharedNodeSyncers) {
      if (!passesStartupSyncGate(agentId)) continue;
      // The lookup took time, so the agent's saved options may have changed
      // since this round started; its own nodeBin wins over the shared path.
      const options = readAgentIntegrationOptions(agentId);
      runStartupSyncer(agentId, sync, nodeBin ? { nodeBin, ...options } : options);
    }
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
    cancelStartupIntegrationSync,
  };
}

module.exports = {
  createIntegrationSyncRuntime,
};
