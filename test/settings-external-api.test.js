"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const { registerSettingsIpc } = require("../src/settings-ipc");
const { createSettingsController } = require("../src/settings-controller");
const createSettingsEffectRouter = require("../src/settings-effect-router");
const prefs = require("../src/prefs");

test("External API settings validate and persist separately from Mobile credentials and consent", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-api-settings-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const prefsPath = path.join(directory, "prefs.json");
  const controller = createSettingsController({ prefsPath });
  for (const key of ["externalApiEnabled", "externalApiLanEnabled", "externalApiFocusEnabled", "externalApiApprovalEnabled"]) {
    assert.equal(controller.get(key), false);
    assert.equal((await controller.applyUpdate(key, true)).status, "ok");
    assert.equal((await controller.applyUpdate(key, "true")).status, "error");
  }
  assert.equal((await controller.applyUpdate("externalApiPort", 24444)).status, "ok");
  for (const invalid of [0, 65536, 123.5, "24444"]) assert.equal((await controller.applyUpdate("externalApiPort", invalid)).status, "error");
  const loaded = prefs.load(prefsPath).snapshot;
  assert.equal(loaded.externalApiPort, 24444);
  assert.equal(loaded.externalApiApprovalEnabled, true);
  assert.equal(loaded.mobilePreviewEnabled, false);
  assert.equal(loaded.mobilePermissionPreviewEnabled, false);
  assert.ok(!JSON.stringify(loaded).includes("token"));
});

test("only the real Settings main frame may copy credentials, rotate them or grant external capabilities", async t => {
  const handlers = new Map();
  const calls = [];
  const frame = { url: pathToFileURL(path.join(__dirname, "../src/settings.html")).href };
  const contents = { mainFrame: frame };
  const window = { webContents: contents, isDestroyed: () => false };
  const trusted = { sender: contents, senderFrame: frame };
  const token = "d".repeat(64);
  const runtime = registerSettingsIpc({
    ipcMain: { handle: (name, fn) => handlers.set(name, fn), removeHandler: name => handlers.delete(name) },
    settingsController: { getSnapshot: () => ({}), applyUpdate: (...args) => { calls.push(["update", ...args]); return { status: "ok" }; },
      applyCommand: (...args) => { calls.push(["command", ...args]); return { status: "ok" }; } },
    app: {}, BrowserWindow: {}, dialog: {}, shell: {}, themeLoader: {}, codexPetMain: {},
    getSettingsWindow: () => window, roamFenceSettings: {}, roamFencePicker: {}, settingsSizePreviewSession: {},
    isValidSizePreviewKey: () => true, saveFeishuApproverByEmail: () => {}, getAllAgents: () => [],
    getExternalSessionApi: () => ({ getStatus: () => ({ status: "running", clients: 1 }), getToken: () => token }),
    clipboard: { writeText: value => calls.push(["clipboard", value]) },
  });
  t.after(() => runtime.dispose());
  for (const event of [{ sender: {}, senderFrame: frame }, { sender: contents, senderFrame: { url: frame.url } }]) {
    assert.equal(handlers.get("settings:copy-external-api-token")(event).status, "error");
    assert.equal(handlers.get("settings:external-api-status")(event).status, "error");
    assert.equal(handlers.get("settings:update")(event, { key: "externalApiApprovalEnabled", value: true }).status, "error");
    assert.equal((await handlers.get("settings:command")(event, { action: "externalApi.rotateToken", payload: {} })).status, "error");
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(handlers.get("settings:copy-external-api-token")(trusted), { status: "ok" });
  assert.deepEqual(calls, [["clipboard", token]]);
  assert.ok(!JSON.stringify(handlers.get("settings:external-api-status")(trusted)).includes(token));
  assert.equal(handlers.get("settings:update")(trusted, { key: "externalApiApprovalEnabled", value: true }).status, "ok");
  assert.equal((await handlers.get("settings:command")(trusted, { action: "externalApi.rotateToken", payload: {} })).status, "ok");
});

test("settings reconciliation sees the committed capability withdrawal synchronously", t => {
  let snapshot = { externalApiEnabled: true, externalApiApprovalEnabled: true };
  let listener;
  const seen = [];
  const router = createSettingsEffectRouter({
    settingsController: { getSnapshot: () => snapshot, subscribe: fn => { listener = fn; return () => {}; }, subscribeKey: () => () => {} },
    enqueueExternalApiReconcile: value => seen.push(value),
  });
  t.after(() => router.dispose()); router.start();
  snapshot = { ...snapshot, externalApiApprovalEnabled: false };
  listener({ changes: { externalApiApprovalEnabled: false }, snapshot });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].externalApiApprovalEnabled, false);
});

test("all seven Settings languages provide the External API controls and disclosures", () => {
  const context = {}; context.globalThis = context;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/settings-i18n.js"), "utf8"), context);
  const packs = context.ClawdSettingsI18n.STRINGS;
  const keys = Object.keys(packs.en).filter(key => key.startsWith("externalApi"));
  assert.ok(keys.length >= 20);
  assert.equal(Object.keys(packs).length, 7);
  for (const [locale, strings] of Object.entries(packs)) for (const key of keys) {
    assert.equal(typeof strings[key], "string", `${locale}/${key}`); assert.ok(strings[key].length);
  }
});
