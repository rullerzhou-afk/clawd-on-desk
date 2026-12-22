#!/usr/bin/env node
// MiMo Code CLI and Xiaomi MiMo Desktop share a plugin, but Desktop's Node
// loader only accepts registrations originating in its MIMOCODE_CONFIG_DIR.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { getFamilyConfig } = require("../agents/opencode-family");
const { makeFamilyInstaller } = require("./opencode-family-install");

const installer = makeFamilyInstaller("mimocode");
const cfg = getFamilyConfig("mimocode");
// Desktop editions can be installed side by side in separate app-data
// folders: "Xiaomi MiMo" is the China edition, "Xiaomi MiMo AI" the global
// edition.
const DESKTOP_EDITION_DIRS = ["Xiaomi MiMo", "Xiaomi MiMo AI"];
// Desktop rewrites mimocode.json (including its built-in tools) at launch.
// It merges plugin origins from the sibling .jsonc afterwards. Never let
// the CLI's candidate selection or uninstall sweep touch the generated file.
const desktopCfg = {
  ...cfg,
  configCandidates: [cfg.configFileName],
  verifyPluginOwner: true,
};

function appDataDir(home, options) {
  const platform = options.platform || process.platform;
  if (platform === "darwin") return path.join(home, "Library", "Application Support");
  const windows = platform === "win32";
  const key = windows ? "APPDATA" : "XDG_CONFIG_HOME";
  const configured = (options.env || process.env)[key];
  // Explicit homes used for cleanup must not inherit another user's profile.
  const inherited = configured === process.env[key] && path.resolve(home) !== path.resolve(os.homedir());
  if (!inherited && configured && path.isAbsolute(configured)) return configured;
  return windows ? path.join(home, "AppData", "Roaming") : path.join(home, ".config");
}

function resolveMimocodeConfigTargets(options = {}, cleanup = false) {
  const home = options.homeDir || os.homedir();
  const parentDir = path.join(home, ...cfg.configDirSegments);
  const cli = {
    parentDir,
    configPath: path.join(parentDir, cfg.configFileName),
    configCandidates: cfg.configCandidates.map(name => path.join(parentDir, name)),
  };
  if (options.configPath) return [cli];

  const appData = appDataDir(home, options);
  const fsImpl = options.fs || fs;
  const stat = file => fsImpl.lstatSync(file, { throwIfNoEntry: false });
  const targets = [cli];
  for (const edition of DESKTOP_EDITION_DIRS) {
    const profile = path.join(appData, edition);
    const engine = path.join(profile, "engine-config");
    const configPath = path.join(engine, cfg.configFileName);
    try {
      if (!stat(profile)?.isDirectory() || !stat(engine)?.isDirectory()) continue;
      // Uninstall cannot rely on Desktop's generated mimocode.json (it may
      // already be gone), so check Clawd's own mimocode.jsonc. Any existing
      // type counts here; config preflight rejects a non-regular file.
      if (cleanup) {
        if (!stat(configPath)) continue;
      } else if (!stat(path.join(engine, "mimocode.json"))?.isFile()) {
        continue;
      }
    } catch (err) {
      if (cleanup) throw err;
      continue;
    }
    targets.push({ parentDir: engine, configPath, configCandidates: [configPath], mimocodeDesktop: true });
  }
  return targets;
}

function readMimocodeDesktopConfig(configPath, fsImpl = fs) {
  const stat = fsImpl.lstatSync(configPath, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error(`Not a regular file: ${configPath}`);
  const { readCandidates } = require("./opencode-family-jsonc");
  const [{ exists, tree }] = readCandidates(desktopCfg, configPath, fsImpl);
  if (exists && (!tree || typeof tree !== "object" || Array.isArray(tree)
    || (Object.hasOwn(tree, "plugin") && !Array.isArray(tree.plugin)))) {
    throw new Error(`Invalid MiMo Desktop plugin config: ${configPath}`);
  }
  return tree;
}

function prepareDesktopEdits(options, cleanup) {
  const targets = resolveMimocodeConfigTargets(options, cleanup).slice(1);
  if (!targets.length) return [];
  // Check every Desktop config before the CLI or any Desktop write. An editor
  // would otherwise replace a non-object root or a malformed plugin field in
  // one edition while leaving the others half-updated.
  for (const target of targets) readMimocodeDesktopConfig(target.configPath, options.fs || fs);
  const jsonc = require("./opencode-family-jsonc");
  const edit = cleanup ? jsonc.unregisterJsonc : jsonc.registerJsonc;
  const pluginDir = options.pluginDir || installer.resolvePluginDir();
  return targets.map((target) => () => edit({
    cfg: desktopCfg, agentId: "mimocode", configPath: target.configPath,
    pluginDir, options,
  }));
}

function registerMimocodePlugin(options = {}) {
  const desktopEdits = prepareDesktopEdits(options, false);
  if (!desktopEdits.length) return installer.register(options);
  const cli = installer.register(options);
  const desktops = desktopEdits.map((edit) => edit());
  // A missing CLI result carries "mimocode-not-found", which would make
  // integration-sync treat a Desktop-only install as uninstalled.
  const results = cli.reason === "mimocode-not-found" ? desktops : [cli, ...desktops];
  return {
    ...results[0],
    added: results.some((result) => result.added),
    created: results.some((result) => result.created),
    skipped: results.every((result) => result.skipped),
    desktops,
  };
}

function unregisterMimocodePlugin(options = {}) {
  const desktopEdits = prepareDesktopEdits(options, true);
  const cli = installer.unregister(options);
  if (!desktopEdits.length) return cli;
  const desktops = desktopEdits.map((edit) => edit());
  const removed = desktops.reduce((total, result) => total + result.removed, cli.removed);
  const result = { ...cli, removed, changed: removed > 0, skipped: !removed, desktops };
  if (options.backup === true) {
    result.backupPaths = [...cli.backupPaths, ...desktops.flatMap((item) => item.backupPaths)];
    result.backupPath = result.backupPaths[0] || null;
  }
  return result;
}

module.exports = {
  DEFAULT_PARENT_DIR: installer.DEFAULT_PARENT_DIR,
  DEFAULT_CONFIG_PATH: installer.DEFAULT_CONFIG_PATH,
  registerMimocodePlugin,
  unregisterMimocodePlugin,
  resolveMimocodeConfigTargets,
  readMimocodeDesktopConfig,
  resolvePluginDir: installer.resolvePluginDir,
  resolveSourcePluginDir: installer.resolveSourcePluginDir,
  resolveManagedTarget: installer.resolveManagedTarget,
  resolveManagedPluginDir: installer.resolveManagedPluginDir,
  __test: installer.__test,
};

if (require.main === module) {
  try {
    if (process.argv.includes("--uninstall")) unregisterMimocodePlugin();
    else registerMimocodePlugin();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
