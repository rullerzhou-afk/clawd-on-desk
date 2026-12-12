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
// Desktop rewrites mimocode.json (including its built-in tools) at launch.
// It merges plugin origins from the sibling .jsonc afterwards. Never let
// the CLI's candidate selection or uninstall sweep touch the generated file.
const desktopCfg = { ...cfg, configCandidates: [cfg.configFileName] };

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

  const profile = path.join(appDataDir(home, options), "Xiaomi MiMo");
  const engine = path.join(profile, "engine-config");
  const configPath = path.join(engine, cfg.configFileName);
  const fsImpl = options.fs || fs;
  const stat = file => fsImpl.lstatSync(file, { throwIfNoEntry: false });
  try {
    if (!stat(profile)?.isDirectory() || !stat(engine)?.isDirectory()) return [cli];
    const marker = cleanup ? configPath : path.join(engine, "mimocode.json");
    if (!stat(marker)?.isFile()) return [cli];
  } catch (err) {
    if (cleanup) throw err;
    return [cli];
  }
  return [cli, { parentDir: engine, configPath, configCandidates: [configPath], mimocodeDesktop: true }];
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

function prepareDesktopEdit(options, cleanup) {
  const [, target] = resolveMimocodeConfigTargets(options, cleanup);
  if (!target) return null;
  const { configPath } = target;
  // Check both configs before the first write. The CLI editor would otherwise
  // replace a non-object root or a malformed plugin field.
  readMimocodeDesktopConfig(configPath);
  const jsonc = require("./opencode-family-jsonc");
  const edit = cleanup ? jsonc.unregisterJsonc : jsonc.registerJsonc;
  return () => edit({
    cfg: desktopCfg, agentId: "mimocode", configPath,
    pluginDir: options.pluginDir || installer.resolvePluginDir(), options,
  });
}

function registerMimocodePlugin(options = {}) {
  const registerDesktop = prepareDesktopEdit(options, false);
  if (!registerDesktop) return installer.register(options);
  const cli = installer.register(options);
  const desktop = registerDesktop();
  if (cli.reason === "mimocode-not-found") return desktop;
  return {
    ...cli, added: cli.added || desktop.added, created: cli.created || desktop.created,
    skipped: cli.skipped && desktop.skipped, desktop,
  };
}

function unregisterMimocodePlugin(options = {}) {
  const unregisterDesktop = prepareDesktopEdit(options, true);
  const cli = installer.unregister(options);
  if (!unregisterDesktop) return cli;
  const desktop = unregisterDesktop();
  const removed = cli.removed + desktop.removed;
  const result = { ...cli, removed, changed: removed > 0, skipped: !removed, desktop };
  if (options.backup === true) {
    result.backupPaths = [...cli.backupPaths, ...desktop.backupPaths];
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
