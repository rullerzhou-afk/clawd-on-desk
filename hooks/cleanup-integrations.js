#!/usr/bin/env node
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const { unregisterHooks: unregisterClaudeHooks, unregisterClaudeStatusline } = require("./install");
const { unregisterGeminiHooks } = require("./gemini-install");
const { unregisterAntigravityHooks, unregisterAntigravityStatusline } = require("./antigravity-install");
const { unregisterCursorHooks } = require("./cursor-install");
const { unregisterCopilotHooks } = require("./copilot-install");
const { unregisterCodeBuddyHooks } = require("./codebuddy-install");
const { unregisterKiroHooks } = require("./kiro-install");
const { unregisterKiroDesktopHooks } = require("./kiro-desktop-install");
const { unregisterKiroCrewHooks } = require("./kirocrew-install");
const { unregisterKimiHooks } = require("./kimi-install");
const { unregisterQwenCodeHooks } = require("./qwen-code-install");
const { unregisterZcodeHooks } = require("./zcode-install");
const { unregisterCodewhaleHooks } = require("./codewhale-install");
const {
  removeStableCodexHookLauncher,
  unregisterCodexCommandHooks,
} = require("./codex-install-utils");
const { unregisterOpencodePlugin } = require("./opencode-install");
const { unregisterMimocodePlugin } = require("./mimocode-install");
const { unregisterPiExtension } = require("./pi-install");
const { resolveOmpAgentDir, unregisterOmpExtension } = require("./omp-install");
const { unregisterOpenClawPlugin } = require("./openclaw-install");
const { resolveHermesHome, unregisterHermesPlugin } = require("./hermes-install");
const { unregisterQoderHooks } = require("./qoder-install");
const { resolveReasonixConfigTargets, unregisterReasonixHooks } = require("./reasonix-install");
const { unregisterQoderWorkHooks } = require("./qoderwork-install");
const { unregisterQwenWorkHooks } = require("./qwenwork-install");
const { unregisterWorkBuddyHooks } = require("./workbuddy-install");
const { unregisterGrokHooks, resolveGrokConfigPath, resolveGrokHome } = require("./grok-install");
const { unregisterTraeCodeHooks } = require("./traecode-install");
const {
  PLUGIN_DIR_NAME,
  resolveMinimaxDataDir,
  unregisterMinimaxPlugin,
} = require("./minimax-install");
const { unregisterDeepSeekHarness } = require("./dsh-install");

const CODEX_MARKERS = ["codex-hook.js", "codex-debug-hook.js"];

const MANAGED_AGENT_IDS = Object.freeze([
  "claude-code",
  "deepseek-harness",
  "gemini-cli",
  "antigravity-cli",
  "cursor-agent",
  "copilot-cli",
  "codebuddy",
  "kiro-cli",
  "kirocrew",
  "kiro-desktop",
  "kimi-cli",
  "qwen-code",
  "zcode",
  "codewhale",
  "codex",
  "opencode",
  "mimocode",
  "pi",
  "omp",
  "openclaw",
  "hermes",
  "qoder",
  "reasonix",
  "qoderwork",
  "qwenwork",
  "workbuddy",
  "grok-build",
  "traecode",
  "minimax",
]);

const AGENT_DISPLAY_NAMES = Object.freeze({
  "claude-code": "Claude Code",
  "deepseek-harness": "DeepSeek Harness",
  "gemini-cli": "Gemini CLI",
  "antigravity-cli": "Antigravity CLI",
  "cursor-agent": "Cursor Agent",
  "copilot-cli": "GitHub Copilot CLI",
  codebuddy: "CodeBuddy",
  workbuddy: "WorkBuddy",
  "grok-build": "Grok Build",
  "kiro-cli": "Kiro CLI",
  kirocrew: "KiroCrew",
  "kiro-desktop": "Kiro IDE",
  "kimi-cli": "Kimi Code",
  "qwen-code": "Qwen Code",
  zcode: "ZCode",
  codewhale: "CodeWhale",
  codex: "Codex CLI",
  opencode: "opencode",
  mimocode: "MiMo Code",
  pi: "Pi",
  omp: "OMP",
  openclaw: "OpenClaw",
  hermes: "Hermes Agent",
  qoder: "Qoder",
  reasonix: "Reasonix",
  qoderwork: "QoderWork",
  traecode: "TraeCode",
  qwenwork: "QwenWork",
  minimax: "MiniMax Code",
});

function normalizeHomeDir(value) {
  const raw = typeof value === "string" && value.trim() ? value.trim() : os.homedir();
  return path.resolve(raw);
}

function buildTargetEnv(homeDir, options = {}) {
  const env = { ...((options.env && typeof options.env === "object") ? options.env : process.env) };
  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  if (typeof options.hermesHome === "string" && options.hermesHome.trim()) {
    env.HERMES_HOME = path.resolve(options.hermesHome);
  } else if (options.ignoreInheritedHermesHome) {
    delete env.HERMES_HOME;
  }
  if (typeof options.reasonixHome === "string" && options.reasonixHome.trim()) {
    env.REASONIX_HOME = path.resolve(options.reasonixHome);
  } else if (options.ignoreInheritedReasonixHome) {
    delete env.REASONIX_HOME;
  }
  if (typeof options.dshHome === "string" && options.dshHome.trim()) {
    env.DSH_HOME = path.resolve(options.dshHome);
  } else if (options.ignoreInheritedDshHome) {
    delete env.DSH_HOME;
  }
  if (typeof options.kirocrewHome === "string" && options.kirocrewHome.trim()) {
    env.KIROCREW_HOME = path.resolve(options.kirocrewHome);
  } else if (options.ignoreInheritedKiroCrewHome) {
    delete env.KIROCREW_HOME;
  }
  if ((options.platform || process.platform) === "win32") {
    env.LOCALAPPDATA = options.localAppData || path.join(homeDir, "AppData", "Local");
    env.APPDATA = options.appData || path.join(homeDir, "AppData", "Roaming");
  }
  return env;
}

// Clawd's own prefs folder for a user home, matching Electron's userData.
function resolveClawdUserDataDir(homeDir, env, options = {}) {
  if (typeof options.clawdUserDataDir === "string" && options.clawdUserDataDir.trim()) {
    return options.clawdUserDataDir.trim();
  }
  const platform = options.platform || process.platform;
  if (platform === "win32") {
    return path.join(env.APPDATA || path.join(homeDir, "AppData", "Roaming"), "clawd-on-desk");
  }
  if (platform === "darwin") return path.join(homeDir, "Library", "Application Support", "clawd-on-desk");
  const xdg = typeof env.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME.trim()
    ? env.XDG_CONFIG_HOME.trim()
    : path.join(homeDir, ".config");
  return path.join(xdg, "clawd-on-desk");
}

// Extra Claude config folders the user added in Settings. The in-app cleanup
// passes them through the hook queue; the standalone uninstaller reads them
// from clawd-prefs.json and simply skips them when that file is unreadable.
function resolveExtraClaudeSettingsPaths(homeDir, env, primaryClaudeHome, options = {}) {
  let entries = options.claudeConfigDirs;
  if (!Array.isArray(entries)) {
    try {
      const prefsPath = path.join(resolveClawdUserDataDir(homeDir, env, options), "clawd-prefs.json");
      const prefs = JSON.parse(fs.readFileSync(prefsPath, "utf8"));
      const claude = prefs && prefs.agents && prefs.agents["claude-code"];
      entries = claude && Array.isArray(claude.configDirs) ? claude.configDirs : [];
    } catch {
      entries = [];
    }
  }
  const { normalizeClaudeConfigDirEntries, sameClaudeConfigDir } = require("./claude-config-dirs");
  const platformOptions = { platform: options.platform || process.platform };
  return normalizeClaudeConfigDirEntries(entries, platformOptions)
    .filter((entry) => !sameClaudeConfigDir(entry.dir, primaryClaudeHome, platformOptions))
    .map((entry) => path.join(entry.dir, "settings.json"));
}

function resolveCopilotHomeForCleanup(homeDir, env, options = {}) {
  if (typeof options.copilotHome === "string" && options.copilotHome.trim()) {
    return options.copilotHome.trim();
  }
  if (env && typeof env.COPILOT_HOME === "string" && env.COPILOT_HOME.trim()) {
    return env.COPILOT_HOME.trim();
  }
  return path.join(homeDir, ".copilot");
}

function buildCleanupOptionsForHome(homeDirInput, options = {}) {
  const explicitHomeDir = Boolean(homeDirInput || options.homeDir || options.userHome);
  const homeDir = normalizeHomeDir(homeDirInput || options.homeDir || options.userHome);
  const explicitDshHome = typeof options.dshHome === "string" && options.dshHome.trim()
    ? options.dshHome.trim()
    : (options.env && typeof options.env.DSH_HOME === "string" && options.env.DSH_HOME.trim()
      ? options.env.DSH_HOME.trim()
      : null);
  const explicitKiroCrewHome = typeof options.kirocrewHome === "string" && options.kirocrewHome.trim()
    ? options.kirocrewHome.trim()
    : (options.env && typeof options.env.KIROCREW_HOME === "string" && options.env.KIROCREW_HOME.trim()
      ? options.env.KIROCREW_HOME.trim()
      : null);
  const env = buildTargetEnv(homeDir, {
    ...options,
    dshHome: explicitDshHome,
    kirocrewHome: explicitKiroCrewHome,
    ignoreInheritedHermesHome: explicitHomeDir && !options.hermesHome,
    ignoreInheritedReasonixHome: explicitHomeDir && !options.reasonixHome,
    ignoreInheritedDshHome: explicitHomeDir && !explicitDshHome,
    ignoreInheritedKiroCrewHome: explicitHomeDir && !explicitKiroCrewHome,
  });
  const backup = options.backup !== false;
  const silent = options.silent !== false;
  const common = { backup, silent };
  const explicitCodexHome = typeof options.codexDir === "string" && options.codexDir.trim()
    ? options.codexDir.trim()
    : (typeof options.codexHome === "string" && options.codexHome.trim()
      ? options.codexHome.trim()
      : (options.env && typeof options.env.CODEX_HOME === "string" && options.env.CODEX_HOME.trim()
        ? options.env.CODEX_HOME.trim()
        : null));
  const inheritedCodexHome = !explicitHomeDir
    && typeof env.CODEX_HOME === "string"
    && env.CODEX_HOME.trim()
    ? env.CODEX_HOME.trim()
    : null;
  const codexDir = explicitCodexHome || inheritedCodexHome || path.join(homeDir, ".codex");
  // Same explicit/inherited split as Codex: an explicit target home must not
  // pick up this process's CLAUDE_CONFIG_DIR, but an ambient cleanup removes
  // hooks from the profile the installer actually wrote.
  const explicitClaudeHome = typeof options.claudeHome === "string" && options.claudeHome.trim()
    ? options.claudeHome.trim()
    : (options.env && typeof options.env.CLAUDE_CONFIG_DIR === "string" && options.env.CLAUDE_CONFIG_DIR.trim()
      ? options.env.CLAUDE_CONFIG_DIR.trim()
      : null);
  const inheritedClaudeHome = !explicitHomeDir
    && typeof env.CLAUDE_CONFIG_DIR === "string"
    && env.CLAUDE_CONFIG_DIR.trim()
    ? env.CLAUDE_CONFIG_DIR.trim()
    : null;
  const claudeHome = explicitClaudeHome || inheritedClaudeHome || path.join(homeDir, ".claude");
  const copilotHome = resolveCopilotHomeForCleanup(homeDir, env, options);
  const openClawStateDir = options.openClawStateDir
    || env.OPENCLAW_STATE_DIR
    || path.join(homeDir, ".openclaw");
  const openClawConfigPath = options.openClawConfigPath
    || env.OPENCLAW_CONFIG_PATH
    || path.join(openClawStateDir, "openclaw.json");
  const hermesHome = options.hermesHome
    || resolveHermesHome({ homeDir, env, platform: options.platform || process.platform });
  const minimaxDataDir = resolveMinimaxDataDir(homeDir, env);
  const kirocrewHome = env.KIROCREW_HOME && env.KIROCREW_HOME.trim()
    ? env.KIROCREW_HOME.trim()
    : path.join(homeDir, ".kiro", "crew");

  return {
    homeDir,
    env,
    common,
    byAgent: {
      "claude-code": {
        ...common,
        settingsPath: path.join(claudeHome, "settings.json"),
        extraSettingsPaths: resolveExtraClaudeSettingsPaths(homeDir, env, claudeHome, options),
      },
      "deepseek-harness": {
        ...common,
        homeDir,
        env,
        dshHome: env.DSH_HOME || path.join(homeDir, ".dsh"),
        // Test-only: keeps cleanup from discovering the real desktop app.
        desktopDiscovery: options.dshDesktopDiscovery,
      },
      "gemini-cli": {
        ...common,
        settingsPath: path.join(homeDir, ".gemini", "settings.json"),
      },
      "antigravity-cli": {
        ...common,
        configPath: path.join(homeDir, ".gemini", "config", "hooks.json"),
        settingsPath: path.join(homeDir, ".gemini", "antigravity-cli", "settings.json"),
      },
      "cursor-agent": {
        ...common,
        homeDir,
        hooksPath: path.join(homeDir, ".cursor", "hooks.json"),
      },
      "copilot-cli": {
        ...common,
        copilotHome,
        env,
        hooksPath: path.join(copilotHome, "hooks", "hooks.json"),
      },
      codebuddy: {
        ...common,
        settingsPath: path.join(homeDir, ".codebuddy", "settings.json"),
      },
      "kiro-cli": {
        ...common,
        agentsDir: path.join(homeDir, ".kiro", "agents"),
      },
      "kiro-desktop": { ...common, homeDir },
      kirocrew: {
        ...common,
        hooksPath: path.join(kirocrewHome, "hooks.json"),
      },
      "kimi-cli": {
        ...common,
        // #563: clean both generations — legacy Kimi CLI and Kimi Code.
        settingsPaths: [
          path.join(homeDir, ".kimi", "config.toml"),
          path.join(homeDir, ".kimi-code", "config.toml"),
        ],
      },
      "qwen-code": {
        ...common,
        settingsPath: path.join(homeDir, ".qwen", "settings.json"),
      },
      zcode: {
        ...common,
        settingsPath: path.join(homeDir, ".zcode", "cli", "config.json"),
      },
      codewhale: {
        ...common,
        configPath: path.join(homeDir, ".codewhale", "config.toml"),
      },
      codex: {
        ...common,
        homeDir,
        codexDir,
        hooksPath: path.join(codexDir, "hooks.json"),
        markers: CODEX_MARKERS,
      },
      opencode: {
        ...common,
        // #1026: managed generations live under the target home. Without
        // homeDir the uninstaller would fall back to the real profile or be
        // unable to locate the generation for cleanup.
        homeDir,
        managedRoot: options.managedRoot,
        configPath: path.join(homeDir, ".config", "opencode", "opencode.json"),
      },
      mimocode: {
        ...common,
        homeDir,
        platform: options.platform || process.platform,
        // Pass the target profile rather than pinning cleanup to the CLI file.
        env: options.appData ? { APPDATA: options.appData } : options.env,
      },
      pi: {
        ...common,
        parentDir: path.join(homeDir, ".pi", "agent"),
      },
      omp: {
        ...common,
        // Resolved through the installer's own resolver, like Grok below:
        // a hardcoded default would remove a different directory than the one
        // the install wrote whenever OMP's environment moves it.
        parentDir: resolveOmpAgentDir({ homeDir, env }),
      },
      openclaw: {
        ...common,
        env,
        stateDir: openClawStateDir,
        configPath: openClawConfigPath,
        useCliFallback: false,
      },
      hermes: {
        ...common,
        env,
        homeDir,
        hermesHome,
        hermesCommand: options.hermesCommand,
      },
      qoder: {
        ...common,
        homeDir,
        // Explicit cleanup homes must not inherit a different user's overrides.
        env: explicitHomeDir ? (options.env || {}) : env,
      },
      reasonix: {
        ...common,
        settingsPaths: resolveReasonixConfigTargets({
          env,
          platform: options.platform || process.platform,
          userHomeDir: homeDir,
        }).map((target) => target.configPath),
      },
      qoderwork: {
        ...common,
        settingsPath: path.join(homeDir, ".qoderwork", "settings.json"),
      },
      // QwenWork's user-data home is ~/.QwenWorkCN (case-preserving on disk),
      // NOT the ~/.qwenwork path its hooks docs mention.
      qwenwork: {
        ...common,
        settingsPath: path.join(homeDir, ".QwenWorkCN", "settings.json"),
      },
      workbuddy: {
        ...common,
        settingsPaths: [
          path.join(homeDir, ".workbuddy-ai", "settings.json"),
          path.join(homeDir, ".workbuddy", "settings.json"),
        ],
      },
      "grok-build": {
        ...common,
        env,
        homeDir,
        grokHome: resolveGrokHome({ homeDir, env }),
        configPath: resolveGrokConfigPath({ homeDir, env }),
      },
      traecode: {
        ...common,
        hooksPath: path.join(homeDir, ".trae-cn", "hooks.json"),
      },
      minimax: {
        ...common,
        // Same resolution the installer used — MINIMAX_DATA_DIR →
        // MAVIS_DATA_DIR → ~/.minimax — so uninstalling from Settings or
        // About cleanup always finds the directory install wrote, even when
        // a custom data dir is configured. dataDir is where staging and removal
        // directories go (beside `plugins/`, which MiniMax scans in full).
        dataDir: minimaxDataDir,
        pluginRoot: path.join(minimaxDataDir, "plugins", PLUGIN_DIR_NAME),
      },
    },
  };
}

function unregisterAntigravityIntegration(options = {}) {
  const hooks = unregisterAntigravityHooks(options);
  const statusline = unregisterAntigravityStatusline(options);
  return {
    removed: removedCountFromResult(hooks) + removedCountFromResult(statusline),
    changed: changedFromResult(hooks) || changedFromResult(statusline),
    backupPaths: [...backupPathsFromResult(hooks), ...backupPathsFromResult(statusline)],
    hooks,
    statusline,
  };
}

function unregisterClaudeIntegration(options = {}) {
  const { extraSettingsPaths, ...primaryOptions } = options;
  const hooks = unregisterClaudeHooks(primaryOptions);
  const statusline = unregisterClaudeStatusline(primaryOptions);
  // Extra Claude config folders only ever receive the hook set.
  const configDirs = (Array.isArray(extraSettingsPaths) ? extraSettingsPaths : []).map((settingsPath) => ({
    settingsPath,
    hooks: unregisterClaudeHooks({ ...primaryOptions, settingsPath }),
  }));
  const extraHooks = configDirs.map((entry) => entry.hooks);
  const out = {
    removed: removedCountFromResult(hooks) + removedCountFromResult(statusline)
      + extraHooks.reduce((sum, result) => sum + removedCountFromResult(result), 0),
    changed: changedFromResult(hooks) || changedFromResult(statusline) || extraHooks.some(changedFromResult),
    backupPaths: [
      ...backupPathsFromResult(hooks),
      ...backupPathsFromResult(statusline),
      ...extraHooks.flatMap(backupPathsFromResult),
    ],
    hooks,
    statusline,
  };
  if (configDirs.length > 0) out.configDirs = configDirs;
  return out;
}

function unregisterCodexIntegration(options = {}) {
  const hooks = unregisterCodexCommandHooks(options);
  const stableLauncher = removeStableCodexHookLauncher(options);
  return {
    ...hooks,
    changed: changedFromResult(hooks) || stableLauncher.changed,
    stableLauncher,
  };
}

const AGENT_CLEANERS = Object.freeze({
  "claude-code": unregisterClaudeIntegration,
  "deepseek-harness": unregisterDeepSeekHarness,
  "gemini-cli": unregisterGeminiHooks,
  "antigravity-cli": unregisterAntigravityIntegration,
  "cursor-agent": unregisterCursorHooks,
  "copilot-cli": unregisterCopilotHooks,
  codebuddy: unregisterCodeBuddyHooks,
  "kiro-cli": unregisterKiroHooks,
  kirocrew: unregisterKiroCrewHooks,
  "kiro-desktop": unregisterKiroDesktopHooks,
  "kimi-cli": unregisterKimiHooks,
  "qwen-code": unregisterQwenCodeHooks,
  zcode: unregisterZcodeHooks,
  codewhale: unregisterCodewhaleHooks,
  codex: unregisterCodexIntegration,
  opencode: unregisterOpencodePlugin,
  mimocode: unregisterMimocodePlugin,
  pi: unregisterPiExtension,
  omp: unregisterOmpExtension,
  openclaw: unregisterOpenClawPlugin,
  hermes: unregisterHermesPlugin,
  qoder: unregisterQoderHooks,
  reasonix: unregisterReasonixHooks,
  qoderwork: unregisterQoderWorkHooks,
  qwenwork: unregisterQwenWorkHooks,
  workbuddy: unregisterWorkBuddyHooks,
  "grok-build": unregisterGrokHooks,
  traecode: unregisterTraeCodeHooks,
  minimax: unregisterMinimaxPlugin,
});

function removedCountFromResult(result) {
  if (!result || typeof result !== "object") return 0;
  if (typeof result.removed === "number") return result.removed;
  if (result.removed === true) return 1;
  return 0;
}

function changedFromResult(result) {
  if (!result || typeof result !== "object") return false;
  if (result.changed === true || result.updated === true || result.removed === true) return true;
  return removedCountFromResult(result) > 0;
}

function backupPathsFromResult(result) {
  if (!result || typeof result !== "object") return [];
  const paths = [];
  if (typeof result.backupPath === "string" && result.backupPath) paths.push(result.backupPath);
  if (Array.isArray(result.backupPaths)) {
    for (const backupPath of result.backupPaths) {
      if (typeof backupPath === "string" && backupPath) paths.push(backupPath);
    }
  }
  return paths;
}

function warningsFromResult(agentId, result) {
  const warnings = [];
  if (result && Array.isArray(result.warnings)) warnings.push(...result.warnings);
  return warnings;
}

function notesFromResult(agentId, result) {
  const notes = [];
  if (agentId === "kiro-cli" && result && result.retainedClawdAgent) {
    notes.push("Kiro clawd.json was retained; only Clawd hook entries were removed.");
  }
  return notes;
}

async function cleanupIntegrations(options = {}) {
  const plan = buildCleanupOptionsForHome(options.homeDir || options.userHome, options);
  const agents = [];
  let entriesRemoved = 0;
  let agentsAffected = 0;
  let skipped = 0;
  let failed = 0;

  for (const agentId of MANAGED_AGENT_IDS) {
    const clean = AGENT_CLEANERS[agentId];
    const cleanOptions = plan.byAgent && plan.byAgent[agentId];
    const agent = {
      agentId,
      displayName: AGENT_DISPLAY_NAMES[agentId] || agentId,
      status: "pending",
      removed: 0,
      changed: false,
      backupPaths: [],
      warnings: [],
      notes: [],
      error: null,
      result: null,
      // #1026 additive structured fields; other cleaners omit them entirely
      // (undefined lets the About-cleanup commit fall back to status).
      registrationRemoved: undefined,
      activeEntryRemaining: undefined,
      managedFilesRemoved: undefined,
      residualPaths: [],
    };

    try {
      // Claude hooks + statusline may already have been unregistered through
      // the server-owned operation queue (see main.js's cleanupIntegrations
      // wrapper for #657) before this function runs. When that precomputed
      // result is provided, record it instead of unregistering Claude a
      // second time here, outside the queue.
      if (agentId === "claude-code" && Object.prototype.hasOwnProperty.call(options, "claudeCleanupResult")) {
        const result = options.claudeCleanupResult;
        if (result && result.status === "error") {
          agent.status = "failed";
          agent.error = result.message || "Claude hook queue cleanup failed";
          failed++;
        } else {
          const removed = removedCountFromResult(result);
          const changed = changedFromResult(result);
          agent.removed = removed;
          agent.changed = changed;
          agent.backupPaths = backupPathsFromResult(result);
          agent.result = result;
          if (changed || removed > 0) {
            agent.status = "applied";
            agentsAffected++;
          } else {
            agent.status = "skipped";
            skipped++;
          }
          entriesRemoved += removed;
        }
      } else if (!cleanOptions) {
        agent.status = "failed";
        agent.error = "Missing cleanup path overrides";
        failed++;
      } else if (typeof clean !== "function") {
        agent.status = "skipped";
        agent.error = "No cleaner registered";
        skipped++;
      } else {
        const result = await clean(cleanOptions);
        const removed = removedCountFromResult(result);
        const changed = changedFromResult(result);
        agent.removed = removed;
        agent.changed = changed;
        agent.backupPaths = backupPathsFromResult(result);
        agent.warnings = warningsFromResult(agentId, result);
        agent.notes = notesFromResult(agentId, result);
        agent.result = result;
        if (result && (result.registrationRemoved === true || result.registrationRemoved === false || result.registrationRemoved === null)) {
          agent.registrationRemoved = result.registrationRemoved;
        }
        if (result && (result.activeEntryRemaining === true || result.activeEntryRemaining === false || result.activeEntryRemaining === null)) {
          agent.activeEntryRemaining = result.activeEntryRemaining;
        }
        if (result && typeof result.managedFilesRemoved === "boolean") {
          agent.managedFilesRemoved = result.managedFilesRemoved;
        }
        if (result && Array.isArray(result.residualPaths)) {
          for (const residualPath of result.residualPaths) {
            if (typeof residualPath === "string" && residualPath) agent.residualPaths.push(residualPath);
          }
        }
        // A buggy/legacy cleaner can return status "ok" while an active
        // registration remains (#1026 r1 P0). Those structured signals are
        // authoritative: the cleanup failed even if status says otherwise.
        const registrationStillActive = result && (
          result.registrationRemoved === false
          || result.registrationRemoved === null
          || result.activeEntryRemaining === true
          || result.activeEntryRemaining === null
        );
        if (result && result.status === "error") {
          agent.status = "failed";
          agent.error = result.message || `Failed to clean ${agent.displayName} integration`;
          failed++;
          if (changed || removed > 0) agentsAffected++;
        } else if (registrationStillActive) {
          agent.status = "failed";
          agent.error = result.message
            || `Failed to clean ${agent.displayName} integration: an active registration remains`;
          failed++;
          if (changed || removed > 0) agentsAffected++;
        } else if (changed || removed > 0) {
          agent.status = "applied";
          agentsAffected++;
        } else {
          agent.status = "skipped";
          skipped++;
        }
        entriesRemoved += removed;
      }
    } catch (err) {
      agent.status = "failed";
      agent.error = err && err.message ? err.message : String(err);
      failed++;
    }
    agents.push(agent);
  }

  return {
    mode: "apply",
    homeDir: plan.homeDir,
    agents,
    summary: {
      agentsChecked: agents.length,
      agentsAffected,
      entriesRemoved,
      skipped,
      failed,
    },
  };
}

function parseArgs(argv) {
  const options = { backup: true, silent: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--apply") continue;
    if (arg === "--no-backup") {
      options.backup = false;
      continue;
    }
    if (arg === "--silent") {
      options.silent = true;
      continue;
    }
    if (arg === "--fail-open") {
      options.failOpen = true;
      continue;
    }
    if (arg === "--source") {
      options.source = argv[++i];
      continue;
    }
    if (arg === "--user-home" || arg === "--home" || arg === "--home-dir") {
      options.homeDir = argv[++i];
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function printResult(result) {
  console.log(`Clawd integration cleanup -> ${result.homeDir}`);
  for (const agent of result.agents) {
    const suffix = agent.error ? ` (${agent.error})` : "";
    console.log(`  ${agent.displayName}: ${agent.status}, removed=${agent.removed}${suffix}`);
    for (const warning of agent.warnings || []) {
      console.log(`    warning: ${warning}`);
    }
  }
  const summary = result.summary;
  console.log(
    `Summary: affected=${summary.agentsAffected}, removed=${summary.entriesRemoved}, skipped=${summary.skipped}, failed=${summary.failed}`
  );
}

if (require.main === module) {
  let options;
  Promise.resolve()
    .then(async () => {
      options = parseArgs(process.argv.slice(2));
      const result = await cleanupIntegrations(options);
      if (!options.silent) printResult(result);
      if (result.summary.failed > 0 && !options.failOpen) process.exitCode = 1;
    })
    .catch((err) => {
      console.error(err && err.message ? err.message : err);
      if (!options || !options.failOpen) process.exitCode = 1;
    });
}

module.exports = {
  AGENT_CLEANERS,
  AGENT_DISPLAY_NAMES,
  CODEX_MARKERS,
  MANAGED_AGENT_IDS,
  buildCleanupOptionsForHome,
  cleanupIntegrations,
  parseArgs,
};
