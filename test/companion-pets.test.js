"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const { createCompanionPetsStore } = require("../src/companion-pets-store");
const { createCompanionPets } = require("../src/companion-pets");

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-companion-store-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("companion catalog saves appearance, placement, visibility and assignments together", t => {
  const dir = directory(t);
  const store = createCompanionPetsStore(dir);
  assert.deepEqual(store.snapshot(), { version: 1, enabled: false, pets: [], assignments: {} });
  assert.deepEqual(fs.readdirSync(dir), []);
  store.update({ op: "enable", enabled: true });
  const [pet] = store.update({ op: "create", name: "Snow" }).pets;
  assert.match(pet.id, /^[0-9a-f]{8}$/);
  const id = pet.id;
  for (const change of [{ op: "rename", name: "雪" }, { op: "size", size: "S" }, { op: "theme", theme: "cloudling" },
    { op: "position", position: { x: -300, y: 87, positionDisplay: null } }, { op: "visibility", visible: false },
    { op: "assign", agentId: "codex" }]) store.update({ id, ...change });
  assert.throws(() => store.update({ op: "theme", id, theme: "../config" }));
  assert.throws(() => store.update({ op: "assign", id, agentId: "__proto__" }));
  assert.throws(() => store.update({ op: "size", id, size: "XL" }));
  assert.throws(() => store.update({ op: "size", id, size: "P:99" }));
  store.update({ op: "size", id, size: "P:19.5" });
  store.update({ op: "size", id, size: "S" });
  const restored = createCompanionPetsStore(dir);
  assert.deepEqual(restored.snapshot(), store.snapshot());
  assert.deepEqual(restored.snapshot().pets[0], { ...pet, name: "雪", size: "S", theme: "cloudling", visible: false,
    x: -300, y: 87, positionSaved: true });
  restored.update({ op: "enable", enabled: false });
  assert.equal(restored.snapshot().assignments.codex, id);
  restored.update({ op: "enable", enabled: true });
  restored.update({ op: "delete", id });
  assert.deepEqual(restored.snapshot().assignments, {});
  assert.deepEqual(restored.snapshot().pets, []);
});

test("damaged catalog restores its last valid revision; future versions are read-only", t => {
  const dir = directory(t);
  const file = path.join(dir, "companion-pets.json");
  const store = createCompanionPetsStore(dir);
  store.update({ op: "enable", enabled: true });
  const [pet] = store.update({ op: "create", name: "Snow" }).pets;
  store.update({ op: "rename", id: pet.id, name: "Cloud" });
  fs.writeFileSync(file, "{");
  const restored = createCompanionPetsStore(dir);
  assert.deepEqual(restored.snapshot().pets, [pet]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).pets, [pet]);
  restored.update({ op: "rename", id: pet.id, name: "Sky" });
  assert.equal(createCompanionPetsStore(dir).snapshot().pets[0].name, "Sky");
  assert.deepEqual(JSON.parse(fs.readFileSync(file + ".bak")).pets, [pet]);
  assert.ok(!fs.readdirSync(dir).some(f => f.includes(".tmp-")));
  fs.writeFileSync(file, '{"version":27}');
  assert.throws(() => createCompanionPetsStore(dir).update({ op: "enable", enabled: true }), /read-only/);
  assert.equal(fs.readFileSync(file, "utf8"), '{"version":27}');
});

test("an unreadable catalog with no valid revision stays read-only and preserves both files", t => {
  const invalid = '{"version":1,"enabled":true,"pets":[{}],"assignments":{}}';
  for (const [main, backup] of [["{", "["], [invalid, "{}"], ["{", invalid], [invalid, null], [null, "{"]]) {
    const dir = directory(t);
    const file = path.join(dir, "companion-pets.json");
    if (main !== null) fs.writeFileSync(file, main);
    if (backup !== null) fs.writeFileSync(file + ".bak", backup);
    fs.writeFileSync(path.join(dir, "profiles.json"), "[]");
    const store = createCompanionPetsStore(dir);
    assert.throws(() => store.update({ op: "enable", enabled: true }), /read-only/);
    for (const [target, original] of [[file, main], [file + ".bak", backup]]) {
      assert.equal(fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null, original);
    }
  }
});

test("imports prior pet ids, tool ownership and individual preferences exactly once", t => {
  const dir = directory(t);
  const file = path.join(dir, "profiles.json");
  const legacy = {version: 2, enabled: true, profiles: [{ id: "primary", name: "Snow", autoLaunchWithMain: false }],
    assignments: { codex: "pet:primary", gemini: "primary", missing: "gone" } };
  fs.writeFileSync(file, JSON.stringify(legacy));
  const old = path.join(dir, "profiles", "primary");
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, "clawd-prefs.json"), JSON.stringify({theme: "calico", themeVariant: {calico: "night"},
    size: "P:18", savedPixelWidth: 350, positionSaved: true, x: 40, y: 32}));
  const catalog = createCompanionPetsStore(dir, { S: { width: 200 }, M: { width: 280 }, L: { width: 360 } }).snapshot();
  const [pet] = catalog.pets;
  assert.equal(catalog.enabled, true);
  assert.deepEqual(catalog.assignments, { codex: pet.id });
  assert.deepEqual(pet, {id: pet.id, name: "Snow", theme:"calico",variant:"night",size:"P:18",x:40,y:32,
    positionSaved:true,positionDisplay:null,visible:false});
  assert.deepEqual(createCompanionPetsStore(dir).snapshot(), catalog);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), legacy);
});

test("the legacy array keeps its visible pets without opting into Multiple Pets", t => {
  const dir = directory(t);
  const old = path.join(dir, "profiles", "snow");
  fs.mkdirSync(old, { recursive: true });
  const rows = [{ id: "snow", name: "Snow", autoLaunchWithMain: true }];
  const file = path.join(dir, "profiles.json");
  fs.writeFileSync(file, JSON.stringify(rows));
  fs.writeFileSync(path.join(old, "clawd-prefs.json"), JSON.stringify({
    size: "P:10", positionDisplay: { bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
  }));
  const catalog = createCompanionPetsStore(dir, { S: { width: 200 }, M: { width: 280 }, L: { width: 360 } }).snapshot();
  assert.equal(catalog.enabled, false);
  assert.equal(catalog.pets.length, 1);
  assert.equal(catalog.pets[0].visible, true);
  assert.equal(catalog.pets[0].size, "P:10");
  assert.deepEqual(catalog.assignments, {});
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), rows);
});

test("turning off companion visuals returns every assigned tool to the main pet", t => {
  const store = createCompanionPetsStore(directory(t));
  let opened = 0, disposed = 0, refreshes = 0;
  const service = createCompanionPets({ store, getFacts: () => ({sessions: new Map()}), getWindowOptions: () => ({}),
    knownAgent: () => true, knownTheme: () => true, changed() {}, refreshMain: () => refreshes++,
    createWindows: () => { opened++; return { sync() {}, dispose() { disposed++; } }; } });
  service.sync();
  assert.equal(opened, 0);
  service.action({ op:"enable", enabled:true });
  assert.equal(opened, 0);
  service.action({ op:"create", name:"Snow" });
  const id = service.snapshot().pets[0].id;
  service.action({ op:"assign", id, agentId:"codex" });
  assert.equal(service.isDisplayedOnMain("codex"), false);
  assert.equal(service.isDisplayedOnMain("claude-code"), true);
  service.action({ op:"visibility", id, visible:false });
  assert.equal(service.isDisplayedOnMain("codex"), true);
  service.action({ op:"visibility", id, visible:true });
  service.action({ op:"enable", enabled:false });
  assert.equal(service.isDisplayedOnMain("codex"), true);
  assert.equal(service.snapshot().assignments.codex, id);
  assert.equal(refreshes, 4);
  assert.equal(disposed, 2);
  service.dispose();
});

test("enabling pets during a global hide defers the window until the main pet is shown", t => {
  let hidden = true, creations = 0;
  const service = createCompanionPets({
    store: createCompanionPetsStore(directory(t)), getWindowOptions: () => ({ hidden }),
    getFacts: () => ({ sessions: new Map() }), changed() {}, refreshMain() {},
    createWindows() { creations++; return { sync() {}, dispose() {} }; },
  });
  service.action({ op: "enable", enabled: true });
  service.action({ op: "create", name: "Snow" });
  assert.equal(creations, 0);
  hidden = false;
  service.sync();
  assert.equal(creations, 1);
  service.dispose();
});

test("a pet whose tools are inactive loses its window but keeps its catalog entry", t => {
  const inactive = new Set();
  const shown = [];
  let disposed = 0;
  const store = createCompanionPetsStore(directory(t));
  const service = createCompanionPets({
    store, getWindowOptions: () => ({}), isPetInactive: id => inactive.has(id),
    getFacts: () => ({ sessions: new Map() }), knownAgent: () => true, changed() {}, refreshMain() {},
    createWindows: () => ({ sync: catalog => shown.push(catalog.pets.map(pet => pet.name)), dispose() { disposed++; } }),
  });
  service.action({ op: "enable", enabled: true });
  service.action({ op: "create", name: "Snow" });
  service.action({ op: "create", name: "Cloud" });
  const [snow, cloud] = service.snapshot().pets;
  service.action({ op: "assign", id: snow.id, agentId: "codex" });
  inactive.add(snow.id);
  service.sync();
  assert.deepEqual(shown.at(-1), ["Cloud"]);
  assert.equal(service.isDisplayedOnMain("codex"), false, "its tool does not move to the main pet");
  assert.equal(service.snapshot().pets[0].visible, true, "the user's own switch is untouched");
  inactive.add(cloud.id);
  service.sync();
  assert.equal(disposed, 1);
  inactive.clear();
  service.sync();
  assert.deepEqual(shown.at(-1), ["Snow", "Cloud"]);
  service.dispose();
});

test("a failed atomic replacement keeps the previous catalog in memory and on disk", t => {
  const dir = directory(t);
  const store = createCompanionPetsStore(dir);
  store.update({ op: "enable", enabled: true });
  const before = store.snapshot();
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (to === path.join(dir, "companion-pets.json")) throw new Error("write unavailable");
    return rename(from, to);
  });
  assert.throws(() => store.update({ op: "create", name: "Snow" }), /write unavailable/);
  assert.deepEqual(store.snapshot(), before);
  assert.deepEqual(createCompanionPetsStore(dir).snapshot(), before);
  assert.ok(!fs.readdirSync(dir).some(name => name.includes(".tmp-")));
});

test("PR #1434 follow-up: main.js tells companions when the main pet sleeps and syncs them on every state change", () => {
  const mainSource = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");

  assert.match(mainSource, /mainSleeping: _state\.isMainPetSleeping\(\)/);
  const sendToRenderer = mainSource.slice(mainSource.indexOf("function sendToRenderer("));
  const body = sendToRenderer.slice(0, sendToRenderer.indexOf("\n}\n"));
  assert.match(body, /channel === "state-change"[\s\S]*companionPets\?\.scheduleSync\(\)/);
});

require("./helpers/companion-pets-state");
require("./helpers/companion-pets-runtime");
require("./helpers/companion-pets-ui");
