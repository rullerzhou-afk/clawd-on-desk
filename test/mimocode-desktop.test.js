"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { it } = require("node:test");
const { parse } = require("jsonc-parser");
const {
  registerMimocodePlugin, unregisterMimocodePlugin, resolvePluginDir,
} = require("../hooks/mimocode-install");
const { buildCleanupOptionsForHome } = require("../hooks/cleanup-integrations");
const { getAgentDescriptor } = require("../src/doctor-detectors/agent-descriptors");
const { detectAgentInstallation } = require("../src/agent-installation-detector");
const { checkAgentIntegrations } = require("../src/doctor-detectors/agent-integrations");

function fixture(t, platform = "win32") {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-mimo-desktop-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const appData = path.join(homeDir, {
    win32: "AppData/Roaming", darwin: "Library/Application Support", linux: ".config",
  }[platform]);
  const engine = path.join(appData, "Xiaomi MiMo", "engine-config");
  const generated = path.join(engine, "mimocode.json");
  const desktop = path.join(engine, "mimocode.jsonc");
  const cli = path.join(homeDir, ".config", "mimocode", "mimocode.jsonc");
  fs.mkdirSync(engine, { recursive: true });
  fs.writeFileSync(generated, JSON.stringify({
    plugin: [["file:///app/desktop-tools-plugin~123.mjs", { tools: ["present_files"] }]],
  }));
  const options = { homeDir, platform, env: {}, silent: true };
  return { options, cli, generated, desktop };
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
