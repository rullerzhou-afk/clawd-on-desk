"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { it } = require("node:test");
const { parse } = require("jsonc-parser");
const {
  registerMimocodePlugin, unregisterMimocodePlugin, resolveMimocodeConfigTargets, resolvePluginDir,
} = require("../hooks/mimocode-install");
const { MIMOCODE_PLUGIN_PACKAGE_NAME, isManagedEntry } = require("../hooks/opencode-family-jsonc");
const { buildCleanupOptionsForHome } = require("../hooks/cleanup-integrations");
const { getAgentDescriptor } = require("../src/doctor-detectors/agent-descriptors");
const { detectAgentInstallation } = require("../src/agent-installation-detector");
const { checkAgentIntegrations } = require("../src/doctor-detectors/agent-integrations");

function addDesktopEdition(appData, edition) {
  const engine = path.join(appData, edition, "engine-config");
  const generated = path.join(engine, "mimocode.json");
  const desktop = path.join(engine, "mimocode.jsonc");
  fs.mkdirSync(engine, { recursive: true });
  fs.writeFileSync(generated, JSON.stringify({
    plugin: [["file:///app/desktop-tools-plugin~123.mjs", { tools: ["present_files"] }]],
  }));
  return { engine, generated, desktop };
}

function fixture(t, platform = "win32", edition = "Xiaomi MiMo") {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-mimo-desktop-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const appData = path.join(homeDir, {
    win32: "AppData/Roaming", darwin: "Library/Application Support", linux: ".config",
  }[platform]);
  const { generated, desktop } = addDesktopEdition(appData, edition);
  const cli = path.join(homeDir, ".config", "mimocode", "mimocode.jsonc");
  const options = { homeDir, platform, env: {}, silent: true };
  return { options, cli, generated, desktop, appData };
}

function denyEditionReads(appData, edition) {
  const profile = path.join(appData, edition);
  return {
    ...fs,
    lstatSync(file, lstatOptions) {
      const resolved = path.resolve(file);
      if (resolved === profile || resolved.startsWith(profile + path.sep)) {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }
      return fs.lstatSync(file, lstatOptions);
    },
  };
}

function doctor(options) {
  return checkAgentIntegrations({
    ...options, descriptors: [getAgentDescriptor("mimocode")],
    prefs: { agents: { mimocode: { integrationInstalled: true, enabled: true } } },
  }).details[0];
}

it("registers a Desktop-only install without creating a CLI config or editing the regenerated tools file", t => {
  const { options, cli, generated, desktop } = fixture(t);
  const before = fs.readFileSync(generated, "utf8");
  const result = registerMimocodePlugin(options);
  assert.equal(result.added, true);
  assert.equal(result.configPath, desktop);
  assert.equal(fs.existsSync(cli), false);
  assert.equal(fs.readFileSync(generated, "utf8"), before);
  assert.deepEqual(parse(fs.readFileSync(desktop, "utf8")).plugin, [resolvePluginDir()]);
  assert.equal(registerMimocodePlugin(options).skipped, true);
  assert.deepEqual(parse(fs.readFileSync(desktop, "utf8")).plugin, [resolvePluginDir()]);
});

it("adds Desktop even when CLI is already current and cleans up both profiles with backups", t => {
  const { options, cli, generated, desktop } = fixture(t);
  const before = fs.readFileSync(generated, "utf8");
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, JSON.stringify({ plugin: [resolvePluginDir()] }));
  fs.writeFileSync(desktop, '{\n  // local preferences\n  "plugin": [["vendor", {"opt": true}],],\n}');
  const result = registerMimocodePlugin(options);
  assert.equal(result.added, true);
  assert.equal(result.skipped, false);
  assert.deepEqual(parse(fs.readFileSync(desktop, "utf8")).plugin, [["vendor", { opt: true }], resolvePluginDir()]);

  const cleanup = buildCleanupOptionsForHome(options.homeDir, options).byAgent.mimocode;
  const removed = unregisterMimocodePlugin(cleanup);
  assert.equal(removed.removed, 2);
  assert.equal(removed.backupPaths.length, 2);
  assert.deepEqual(parse(fs.readFileSync(cli, "utf8")).plugin, []);
  const text = fs.readFileSync(desktop, "utf8");
  assert.match(text, /local preferences/);
  assert.deepEqual(parse(text).plugin, [["vendor", { opt: true }]]);
  assert.equal(fs.readFileSync(generated, "utf8"), before);
  assert.equal(unregisterMimocodePlugin(cleanup).changed, false);
});

it("detects an initialized Desktop without CLI and verifies its own registration", t => {
  const { options, desktop } = fixture(t, "darwin");
  const detect = () => detectAgentInstallation(getAgentDescriptor("mimocode"), options);
  assert.equal(detect().detectedInstalled, true);
  assert.equal(doctor(options).status, "not-connected");
  registerMimocodePlugin(options);
  assert.equal(detect().clawdIntegration.detected, true);
  assert.equal(doctor(options).status, "ok");
  assert.equal(doctor(options).configPath, desktop);
});

it("does not let a healthy CLI hide a missing or corrupt Desktop registration", t => {
  const { options, cli, desktop } = fixture(t);
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, JSON.stringify({ plugin: [resolvePluginDir()] }));
  const detail = doctor(options);
  assert.equal(detail.status, "not-connected");
  assert.equal(detail.configPath, desktop);
  assert.ok(detail.fixAction);
  fs.writeFileSync(desktop, "{ broken");
  assert.equal(doctor(options).status, "config-corrupt");
  assert.throws(() => registerMimocodePlugin(options), /invalid JSONC/);
  assert.equal(fs.readFileSync(desktop, "utf8"), "{ broken");
});

it("keeps explicit CLI paths isolated and ignores an uninitialized Desktop directory", t => {
  const { options, cli, generated, desktop } = fixture(t);
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  registerMimocodePlugin({ ...options, configPath: cli });
  assert.equal(fs.existsSync(desktop), false);
  fs.unlinkSync(generated);
  registerMimocodePlugin(options);
  assert.equal(fs.existsSync(desktop), false);
});

it("refuses ambiguous Desktop edits before changing either profile", t => {
  const { options, cli, desktop } = fixture(t);
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  for (const text of ['{"plugin":[], "plugin":[]}', '{"plugin":"user-value"}', '[]']) {
    fs.writeFileSync(desktop, text);
    assert.throws(() => registerMimocodePlugin(options), /mimocode\.jsonc/);
    assert.equal(doctor(options).status, "config-corrupt");
    assert.ok(!doctor(options).fixAction);
    assert.equal(fs.existsSync(cli), false);
    assert.equal(fs.readFileSync(desktop, "utf8"), text);
  }
});

it("leaves the CLI usable when Desktop discovery is unavailable", t => {
  const { options, cli } = fixture(t);
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  const unavailable = {
    ...options, fs: { ...fs, lstatSync: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); } },
  };
  assert.equal(detectAgentInstallation(getAgentDescriptor("mimocode"), unavailable).detectedInstalled, true);
  assert.equal(doctor(unavailable).configPath, cli);
});

it("does not follow a linked Desktop profile into another directory", t => {
  const { options, desktop } = fixture(t);
  const engine = path.dirname(desktop);
  const other = path.join(options.homeDir, "elsewhere");
  fs.renameSync(engine, other);
  fs.symlinkSync(other, engine, "junction");
  assert.equal(registerMimocodePlugin(options).reason, "mimocode-not-found");
  assert.equal(fs.existsSync(desktop), false);
});

it("keeps Linux cleanup on the same explicit XDG profile as installation", t => {
  const { options, desktop } = fixture(t, "linux");
  const xdg = path.join(options.homeDir, "config");
  fs.renameSync(path.join(options.homeDir, ".config"), xdg);
  options.env.XDG_CONFIG_HOME = xdg;
  assert.equal(registerMimocodePlugin(options).added, true);
  assert.equal(fs.existsSync(desktop), false);
  const plan = buildCleanupOptionsForHome(options.homeDir, options);
  assert.equal(unregisterMimocodePlugin(plan.byAgent.mimocode).removed, 1);
});

it("honors redirected AppData and removes its registration after the generated file is gone", t => {
  const { options, generated, desktop } = fixture(t);
  const appData = path.join(options.homeDir, "roaming");
  fs.renameSync(path.join(options.homeDir, "AppData", "Roaming"), appData);
  const configPath = path.join(appData, "Xiaomi MiMo", "engine-config", "mimocode.jsonc");
  const result = registerMimocodePlugin({ ...options, env: { APPDATA: appData } });
  assert.equal(result.configPath, configPath);
  assert.equal(fs.existsSync(desktop), false);
  fs.unlinkSync(path.join(path.dirname(configPath), path.basename(generated)));
  const cleanup = buildCleanupOptionsForHome(options.homeDir, { ...options, appData });
  assert.equal(unregisterMimocodePlugin(cleanup.byAgent.mimocode).removed, 1);
  assert.deepEqual(parse(fs.readFileSync(configPath, "utf8")).plugin, []);
});

it("registers and diagnoses a global-edition-only Desktop install on Windows and macOS", t => {
  for (const platform of ["win32", "darwin"]) {
    const { options, cli, generated, desktop } = fixture(t, platform, "Xiaomi MiMo AI");
    const before = fs.readFileSync(generated, "utf8");
    assert.equal(detectAgentInstallation(getAgentDescriptor("mimocode"), options).detectedInstalled, true);
    const beforeDoctor = doctor(options);
    assert.equal(beforeDoctor.status, "not-connected");
    assert.equal(beforeDoctor.configPath, desktop);
    const result = registerMimocodePlugin(options);
    assert.equal(result.added, true);
    assert.equal(result.configPath, desktop);
    assert.equal(result.reason, undefined);
    assert.equal(fs.existsSync(cli), false);
    assert.equal(fs.readFileSync(generated, "utf8"), before);
    assert.deepEqual(parse(fs.readFileSync(desktop, "utf8")).plugin, [resolvePluginDir()]);
    assert.equal(doctor(options).status, "ok");
    assert.equal(doctor(options).configPath, desktop);
    assert.equal(registerMimocodePlugin(options).skipped, true);
  }
});

it("reports a missing global-edition Desktop registration even when the CLI is registered", t => {
  const { options, cli, desktop } = fixture(t, "win32", "Xiaomi MiMo AI");
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, JSON.stringify({ plugin: [resolvePluginDir()] }));
  const detail = doctor(options);
  assert.equal(detail.status, "not-connected");
  assert.equal(detail.configPath, desktop);
  assert.ok(detail.fixAction);
});

it("registers and cleans up CLI plus both Desktop editions together", t => {
  const { options, cli, generated, desktop, appData } = fixture(t);
  const globalEdition = addDesktopEdition(appData, "Xiaomi MiMo AI");
  const chinaBefore = fs.readFileSync(generated, "utf8");
  const globalBefore = fs.readFileSync(globalEdition.generated, "utf8");
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, JSON.stringify({ plugin: [] }));
  const result = registerMimocodePlugin(options);
  assert.equal(result.added, true);
  assert.equal(result.desktops.length, 2);
  for (const file of [cli, desktop, globalEdition.desktop]) {
    assert.deepEqual(parse(fs.readFileSync(file, "utf8")).plugin, [resolvePluginDir()]);
  }
  assert.equal(fs.readFileSync(generated, "utf8"), chinaBefore);
  assert.equal(fs.readFileSync(globalEdition.generated, "utf8"), globalBefore);

  assert.equal(doctor(options).status, "ok");
  fs.writeFileSync(globalEdition.desktop, JSON.stringify({ plugin: [] }));
  const missing = doctor(options);
  assert.equal(missing.status, "not-connected");
  assert.equal(missing.configPath, globalEdition.desktop);
  assert.equal(registerMimocodePlugin(options).added, true);

  const cleanup = buildCleanupOptionsForHome(options.homeDir, options).byAgent.mimocode;
  const removed = unregisterMimocodePlugin(cleanup);
  assert.equal(removed.removed, 3);
  assert.equal(removed.backupPaths.length, 3);
  assert.equal(removed.backupPath, removed.backupPaths[0]);
  assert.equal(new Set(removed.backupPaths).size, 3);
  for (const backupPath of removed.backupPaths) assert.equal(fs.existsSync(backupPath), true);
  for (const file of [cli, desktop, globalEdition.desktop]) {
    assert.deepEqual(parse(fs.readFileSync(file, "utf8")).plugin, []);
  }
});

it("leaves the CLI and healthy Desktop edition untouched when another edition is corrupt", t => {
  const { options, cli, generated, desktop, appData } = fixture(t);
  const globalEdition = addDesktopEdition(appData, "Xiaomi MiMo AI");
  fs.writeFileSync(globalEdition.desktop, "{ broken");
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, '{\n  // user CLI preferences\n  "plugin": ["vendor-third-party-plugin"],\n}\n');
  const cliBefore = fs.readFileSync(cli);
  const chinaBefore = fs.readFileSync(generated, "utf8");
  const globalGeneratedBefore = fs.readFileSync(globalEdition.generated, "utf8");
  assert.throws(() => registerMimocodePlugin(options), /mimocode\.jsonc/);
  assert.deepEqual(fs.readFileSync(cli), cliBefore);
  assert.equal(fs.existsSync(desktop), false);
  assert.equal(fs.readFileSync(generated, "utf8"), chinaBefore);
  assert.equal(fs.readFileSync(globalEdition.desktop, "utf8"), "{ broken");
  assert.equal(fs.readFileSync(globalEdition.generated, "utf8"), globalGeneratedBefore);
});

it("still sees the global edition when the China edition directory cannot be read", t => {
  const { options, appData } = fixture(t);
  const globalEdition = addDesktopEdition(appData, "Xiaomi MiMo AI");
  assert.equal(registerMimocodePlugin(options).added, true);
  const unavailable = { ...options, fs: denyEditionReads(appData, "Xiaomi MiMo") };
  assert.equal(detectAgentInstallation(getAgentDescriptor("mimocode"), unavailable).detectedInstalled, true);
  const detail = doctor(unavailable);
  assert.equal(detail.status, "ok");
  assert.equal(detail.configPath, globalEdition.desktop);
});

it("throws when a Desktop edition is unreadable during cleanup but skips it during installation", t => {
  const { options, appData } = fixture(t);
  const globalEdition = addDesktopEdition(appData, "Xiaomi MiMo AI");
  const unreadable = { ...options, fs: denyEditionReads(appData, "Xiaomi MiMo") };
  assert.throws(
    () => resolveMimocodeConfigTargets(unreadable, true),
    (err) => err.code === "EACCES",
  );
  const targets = resolveMimocodeConfigTargets(unreadable, false);
  assert.equal(targets.length, 2);
  assert.equal(targets[0].parentDir, path.join(options.homeDir, ".config", "mimocode"));
  assert.equal(targets[1].configPath, globalEdition.desktop);
  assert.equal(targets[1].mimocodeDesktop, true);
});

it("reports added when only one Desktop edition is registered and skipped once both are", t => {
  const { options, cli, desktop, appData } = fixture(t);
  const globalEdition = addDesktopEdition(appData, "Xiaomi MiMo AI");
  fs.writeFileSync(desktop, JSON.stringify({ plugin: [resolvePluginDir()] }));
  assert.equal(fs.existsSync(cli), false);
  const first = registerMimocodePlugin(options);
  assert.equal(first.added, true);
  assert.equal(first.created, true);
  assert.equal(first.skipped, false);
  assert.equal(first.reason, undefined);
  assert.deepEqual(parse(fs.readFileSync(globalEdition.desktop, "utf8")).plugin, [resolvePluginDir()]);
  const second = registerMimocodePlugin(options);
  assert.equal(second.skipped, true);
  assert.equal(second.added, false);
  const cleanup = buildCleanupOptionsForHome(options.homeDir, options).byAgent.mimocode;
  const removed = unregisterMimocodePlugin(cleanup);
  assert.equal(removed.removed, 2);
  assert.deepEqual(parse(fs.readFileSync(desktop, "utf8")).plugin, []);
  assert.deepEqual(parse(fs.readFileSync(globalEdition.desktop, "utf8")).plugin, []);
});

it("throws on uninstall and leaves CLI and China edition untouched when the global edition config is not a regular file", t => {
  const { options, cli, desktop, appData } = fixture(t);
  const globalEdition = addDesktopEdition(appData, "Xiaomi MiMo AI");
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, JSON.stringify({ plugin: [] }));
  assert.equal(registerMimocodePlugin(options).added, true);
  fs.rmSync(globalEdition.desktop, { force: true });
  fs.mkdirSync(globalEdition.desktop);
  const cliBefore = fs.readFileSync(cli);
  const chinaBefore = fs.readFileSync(desktop);
  const cleanup = buildCleanupOptionsForHome(options.homeDir, options).byAgent.mimocode;
  assert.throws(() => unregisterMimocodePlugin(cleanup), /Not a regular file/);
  assert.deepEqual(fs.readFileSync(cli), cliBefore);
  assert.deepEqual(fs.readFileSync(desktop), chinaBefore);
});

it("throws on uninstall and leaves CLI and China edition untouched when the global edition config is corrupt", t => {
  const { options, cli, desktop, appData } = fixture(t);
  const globalEdition = addDesktopEdition(appData, "Xiaomi MiMo AI");
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, JSON.stringify({ plugin: [] }));
  assert.equal(registerMimocodePlugin(options).added, true);
  fs.writeFileSync(globalEdition.desktop, "{ broken");
  const cliBefore = fs.readFileSync(cli);
  const chinaBefore = fs.readFileSync(desktop);
  const cleanup = buildCleanupOptionsForHome(options.homeDir, options).byAgent.mimocode;
  assert.throws(() => unregisterMimocodePlugin(cleanup), /invalid JSONC/);
  assert.deepEqual(fs.readFileSync(cli), cliBefore);
  assert.deepEqual(fs.readFileSync(desktop), chinaBefore);
});

it("adds the CLI plugin when both Desktop editions are already registered and the CLI config is empty", t => {
  const { options, cli, desktop, appData } = fixture(t);
  const globalEdition = addDesktopEdition(appData, "Xiaomi MiMo AI");
  fs.writeFileSync(desktop, JSON.stringify({ plugin: [resolvePluginDir()] }));
  fs.writeFileSync(globalEdition.desktop, JSON.stringify({ plugin: [resolvePluginDir()] }));
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, JSON.stringify({ plugin: [] }));
  const result = registerMimocodePlugin(options);
  assert.equal(result.added, true);
  assert.equal(result.skipped, false);
  assert.deepEqual(parse(fs.readFileSync(cli, "utf8")).plugin, [resolvePluginDir()]);
});

it("keeps the plugin package name constant in sync with the packaged plugin", () => {
  const pkg = JSON.parse(fs.readFileSync(
    path.join(__dirname, "..", "hooks", "mimocode-plugin", "package.json"), "utf8"));
  assert.equal(MIMOCODE_PLUGIN_PACKAGE_NAME, pkg.name);
});

it("preserves a foreign same-basename plugin entry through Desktop registration and uninstall", t => {
  const { options, desktop } = fixture(t);
  const foreignDir = path.join(options.homeDir, "other-tool", "hooks", "mimocode-plugin");
  fs.mkdirSync(foreignDir, { recursive: true });
  fs.writeFileSync(path.join(foreignDir, "package.json"), JSON.stringify({ name: "other-tool-plugin" }));
  const foreignEntry = foreignDir.replace(/\\/g, "/");
  fs.writeFileSync(desktop, `{
  // keep this user comment
  "plugin": [
    ${JSON.stringify(foreignEntry)},
    "user-npm-plugin",
    ["tuple-plugin", {"enabled": true}],
  ],
}`);
  const expectedForeign = [
    foreignEntry, "user-npm-plugin", ["tuple-plugin", { enabled: true }],
  ];
  assert.equal(registerMimocodePlugin(options).added, true);
  let text = fs.readFileSync(desktop, "utf8");
  assert.match(text, /keep this user comment/);
  assert.deepEqual(parse(text).plugin, [...expectedForeign, resolvePluginDir()]);

  assert.equal(registerMimocodePlugin(options).skipped, true);
  text = fs.readFileSync(desktop, "utf8");
  assert.match(text, /keep this user comment/);
  assert.deepEqual(parse(text).plugin, [...expectedForeign, resolvePluginDir()]);

  const cleanup = buildCleanupOptionsForHome(options.homeDir, options).byAgent.mimocode;
  assert.equal(unregisterMimocodePlugin(cleanup).removed, 1);
  text = fs.readFileSync(desktop, "utf8");
  assert.match(text, /keep this user comment/);
  assert.deepEqual(parse(text).plugin, expectedForeign);
  assert.equal(fs.existsSync(path.join(foreignDir, "package.json")), true);
});

for (const scenario of [
  {
    label: "without package.json",
    relativeDir: ["third-party", "hooks", "mimocode-plugin"],
    setup(dir) {
      fs.mkdirSync(dir, { recursive: true });
    },
  },
  {
    label: "with invalid package.json",
    relativeDir: ["third-party", "mimocode-plugin"],
    setup(dir) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), "{ broken");
    },
  },
  {
    label: "whose missing directory is outside hooks",
    relativeDir: ["third-party", "mimocode-plugin"],
    setup(dir) {
      assert.equal(fs.existsSync(dir), false);
      assert.notEqual(path.posix.basename(path.posix.dirname(dir.replace(/\\/g, "/"))), "hooks");
    },
  },
]) {
  it(`preserves a foreign same-basename plugin entry ${scenario.label} through Desktop registration and uninstall`, t => {
    const { options, desktop } = fixture(t);
    const foreignDir = path.join(options.homeDir, ...scenario.relativeDir);
    scenario.setup(foreignDir);
    const beforeEntries = fs.existsSync(foreignDir)
      ? fs.readdirSync(foreignDir).sort().map(name => [name, fs.readFileSync(path.join(foreignDir, name), "utf8")])
      : null;
    const foreignEntry = foreignDir.replace(/\\/g, "/");
    fs.writeFileSync(desktop, JSON.stringify({ plugin: [foreignEntry] }));

    assert.equal(registerMimocodePlugin(options).added, true);
    assert.deepEqual(parse(fs.readFileSync(desktop, "utf8")).plugin, [foreignEntry, resolvePluginDir()]);
    const cleanup = buildCleanupOptionsForHome(options.homeDir, options).byAgent.mimocode;
    assert.equal(unregisterMimocodePlugin(cleanup).removed, 1);
    assert.deepEqual(parse(fs.readFileSync(desktop, "utf8")).plugin, [foreignEntry]);
    if (beforeEntries) {
      assert.deepEqual(
        fs.readdirSync(foreignDir).sort().map(name => [name, fs.readFileSync(path.join(foreignDir, name), "utf8")]),
        beforeEntries,
      );
    }
  });
}

it("updates and removes a moved Desktop install whose old hooks/mimocode-plugin directory is gone", t => {
  const { options, desktop } = fixture(t);
  const oldDir = path.join(options.homeDir, "old-clawd", "hooks", "mimocode-plugin");
  assert.equal(fs.existsSync(oldDir), false);
  const oldEntry = oldDir.replace(/\\/g, "/");
  fs.writeFileSync(desktop, `{
  // old registration
  "plugin": ["user-plugin", ${JSON.stringify(oldEntry)}, "after-plugin"],
}`);
  assert.equal(registerMimocodePlugin(options).added, true);
  let text = fs.readFileSync(desktop, "utf8");
  assert.match(text, /old registration/);
  assert.deepEqual(parse(text).plugin, ["user-plugin", resolvePluginDir(), "after-plugin"]);

  const cleanup = buildCleanupOptionsForHome(options.homeDir, options).byAgent.mimocode;
  assert.equal(unregisterMimocodePlugin(cleanup).removed, 1);
  text = fs.readFileSync(desktop, "utf8");
  assert.match(text, /old registration/);
  assert.deepEqual(parse(text).plugin, ["user-plugin", "after-plugin"]);
});

it("updates a stale Desktop plugin path whose old directory still has the Clawd package", t => {
  const { options, desktop } = fixture(t);
  const oldDir = path.join(options.homeDir, "previous-clawd", "hooks", "mimocode-plugin");
  fs.mkdirSync(oldDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, "package.json"), JSON.stringify({ name: MIMOCODE_PLUGIN_PACKAGE_NAME }));
  const oldEntry = oldDir.replace(/\\/g, "/");
  fs.writeFileSync(desktop, `{
  // keep this user comment
  "plugin": ["before", ${JSON.stringify(oldEntry)}, "after"],
}`);
  assert.equal(registerMimocodePlugin(options).added, true);
  const text = fs.readFileSync(desktop, "utf8");
  assert.match(text, /keep this user comment/);
  assert.deepEqual(parse(text).plugin, ["before", resolvePluginDir(), "after"]);
});

it("only counts Clawd-owned Desktop plugin entries when diagnosing", t => {
  const { options, desktop } = fixture(t);
  const foreignDir = path.join(options.homeDir, "foreign-tool", "mimocode-plugin");
  fs.mkdirSync(foreignDir, { recursive: true });
  fs.writeFileSync(path.join(foreignDir, "package.json"), JSON.stringify({ name: "foreign-plugin" }));
  const foreignEntry = foreignDir.replace(/\\/g, "/");

  fs.writeFileSync(desktop, JSON.stringify({ plugin: [foreignEntry] }));
  const onlyForeign = doctor(options);
  assert.equal(onlyForeign.status, "not-connected");
  assert.equal(onlyForeign.configPath, desktop);

  fs.writeFileSync(desktop, JSON.stringify({ plugin: [foreignEntry, resolvePluginDir()] }));
  const both = doctor(options);
  assert.equal(both.status, "ok");
  assert.equal(both.configPath, desktop);
  assert.equal(both.opencodeEntry, resolvePluginDir());
});

it("keeps the broad basename ownership rule for the MiMo Code CLI", t => {
  const { options, cli } = fixture(t);
  const foreignDir = path.join(options.homeDir, "cli-foreign", "mimocode-plugin");
  fs.mkdirSync(foreignDir, { recursive: true });
  fs.writeFileSync(path.join(foreignDir, "package.json"), JSON.stringify({ name: "foreign-plugin" }));
  const foreignEntry = foreignDir.replace(/\\/g, "/");
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, JSON.stringify({ plugin: [foreignEntry, "user-plugin"] }));

  assert.equal(registerMimocodePlugin({ ...options, configPath: cli }).added, true);
  assert.deepEqual(parse(fs.readFileSync(cli, "utf8")).plugin, [resolvePluginDir(), "user-plugin"]);
  assert.equal(unregisterMimocodePlugin({ ...options, configPath: cli }).removed, 1);
  assert.deepEqual(parse(fs.readFileSync(cli, "utf8")).plugin, ["user-plugin"]);
});

it("recognizes a Clawd-owned Windows UNC Desktop plugin path", () => {
  const entry = "\\\\host\\share\\clawd\\hooks\\mimocode-plugin";
  const expectedDir = "//host/share/clawd/hooks/mimocode-plugin";
  const fsImpl = {
    statSync(file) {
      if (file !== expectedDir) throw Object.assign(new Error("unexpected path"), { code: "ENOENT" });
      return { isDirectory: () => true };
    },
    readFileSync(file, encoding) {
      if (file !== `${expectedDir}/package.json` || encoding !== "utf8") {
        throw new Error("unexpected path");
      }
      return JSON.stringify({ name: MIMOCODE_PLUGIN_PACKAGE_NAME });
    },
  };
  assert.equal(isManagedEntry(
    entry,
    "/local/clawd/hooks/mimocode-plugin",
    { pluginDirName: "mimocode-plugin", verifyPluginOwner: true },
    fsImpl,
  ), true);
});
