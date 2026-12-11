"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { SUPPORTED_LANGS, i18n } = require("../../src/i18n");

function script(name) {
  return fs.readFileSync(path.join(__dirname, "../../src", name), "utf8");
}

test("Multiple Pets and its switch description are localized in every settings language", () => {
  const sandbox = {};
  vm.runInNewContext(script("settings-i18n.js"), sandbox);
  const strings = sandbox.ClawdSettingsI18n.STRINGS;
  for (const lang of SUPPORTED_LANGS) {
    assert.equal(strings[lang].companionsTitle, i18n[lang].companionsTitle);
    assert.ok(strings[lang].companionsDesc);
    assert.ok(i18n[lang].companionsManage);
    assert.ok(i18n[lang].companionManageInSettings);
    assert.ok(i18n[lang].companionHide);
  }
  assert.equal(new Set(SUPPORTED_LANGS.map(lang => strings[lang].companionsDesc)).size, 7);
  assert.equal(strings.en.companionsTitle, "Multiple Pets");
  assert.equal(strings.en.companionsDesc, "Place extra pets on your desk to show working, done, and waiting states per tool.");
  assert.equal(strings.zh.companionsTitle, "多只桌宠");
  assert.equal(strings.zh.companionsDesc, "在桌面上多放几只桌宠，按工具分开显示工作、完成和等待状态。");
});

test("the switch keeps its row description when off and the connected tool picker follows live assignments", async () => {
  const catalog = { enabled: false, pets: [], assignments: {} };
  const commands = [];
  let picker, renders = 0;
  const element = () => ({ children: [], append(...nodes) { this.children.push(...nodes); } });
  const core = {
    state: { activeTab: "agents" },
    ops: { requestRender() { renders++; }, showToast(message) { assert.fail(message); } },
    helpers: {
      t: key => key, buildSettingsSelect(options) { picker = options; return { element: element() }; },
      buildSwitch: config => ({ element: config }), buildSection: (title, rows) => rows,
    },
  };
  const context = { document: { createElement: element }, window: { settingsAPI: {
    async companions(payload) {
      if (payload.op === "assign") {
        commands.push({ ...payload });
        catalog.assignments = { [payload.agentId]: payload.id };
      }
      return { status: "ok", ...catalog };
    },
  } } };
  vm.runInNewContext(script("settings-companions.js"), context);
  const ui = context.ClawdSettingsCompanions;
  const agent = { id: "codex" };
  const parent = { appendChild(rows) { this.rows = rows; } };
  await ui.refresh(core);
  ui.render(parent, core);
  assert.equal(parent.rows.length, 1);
  const [text, toggle] = parent.rows[0].children;
  assert.equal(text.children[1].className, "row-desc");
  assert.equal(text.children[1].textContent, "companionsDesc");
  assert.equal(toggle.ariaDescribedBy, text.children[1].id);
  assert.equal(ui.assignmentControl(agent, core), null);
  catalog.enabled = true;
  await ui.refresh(core);
  assert.equal(ui.assignmentControl(agent, core), null);
  catalog.pets = [{ id: "a", name: "雪", visible: false }];
  await ui.refresh(core);
  assert.ok(ui.assignmentControl(agent, core));
  assert.deepEqual(Array.from(picker.options, item => [item.value, item.label]), [["primary", "companionPrimary"], ["a", "雪"]]);
  assert.equal(picker.value, "primary");
  assert.equal(picker.viewportPlacement, "down");
  assert.equal(await picker.onChange("a"), true);
  assert.deepEqual(commands, [{ op: "assign", agentId: "codex", id: "a" }]);
  catalog.pets[0].name = "Cloud";
  await ui.refresh(core);
  ui.assignmentControl(agent, core);
  assert.equal(picker.value, "a");
  assert.equal(picker.options[1].label, "Cloud");
  catalog.enabled = false;
  await ui.refresh(core);
  assert.equal(ui.assignmentControl(agent, core), null);
  catalog.enabled = true;
  catalog.pets = [];
  await ui.refresh(core);
  assert.equal(ui.assignmentControl(agent, core), null);
  assert.ok(renders >= 4);
  assert.match(script("settings-tab-agents.js"), /headerAction: isAgentConnected\(agent\) \? root.ClawdSettingsCompanions/);
});

test("the single tray shows only management when disabled and toggles the selected companion when enabled", () => {
  const modulePath = require.resolve("../../src/menu");
  const load = require("node:module").createRequire(modulePath);
  const electron = { app: { dock: {}, isPackaged: false }, Menu: { buildFromTemplate: items => items } };
  const platforms = process.platform === "darwin" ? ["darwin"] : [process.platform, "darwin"];
  for (const platform of platforms) {
    const sandbox = { module: { exports: {} }, process: { ...process, platform }, __dirname: path.dirname(modulePath),
      require: id => id === "electron" ? electron : load(id) };
    vm.runInNewContext(script("menu.js"), sandbox);
    const pet = { id: "12345678", name: "Cloud", visible: true };
    const catalog = { enabled: false, pets: [pet] };
    let template, action, tab;
    const menu = sandbox.module.exports({
      lang: "en",
      tray: { setContextMenu: value => { template = value; } },
      getMiniMode: () => false, getMiniTransitioning: () => false,
      companions: { snapshot: () => catalog, action: payload => { action = { ...payload }; } },
      openSettingsWindow: options => { tab = options.tab; },
    });
    function submenu() {
      menu.buildTrayMenu();
      return template.find(item => item.label === i18n.en.companionsTitle).submenu;
    }
    const off = submenu();
    assert.equal(off.length, 1);
    assert.equal(off[0].label, i18n.en.companionsManage);
    off[0].click();
    assert.equal(tab, "companions");
    catalog.enabled = true;
    const [entry, separator, manage] = submenu();
    assert.equal(entry.label, pet.name);
    assert.equal(entry.type, "checkbox");
    assert.equal(entry.checked, true);
    assert.equal(separator.type, "separator");
    assert.equal(manage.label, i18n.en.companionsManage);
    entry.click({ checked: false });
    assert.deepEqual(action, { op: "visibility", id: pet.id, visible: false });
  }
});

test("ending an inline rename handles the synchronous blur once and preserves Escape cancellation", async () => {
  let currentInput;
  function element() {
    const handlers = {};
    return {
      children: [], classList: { add() {} }, isConnected: true,
      append(...children) { this.children.push(...children); },
      appendChild(node) { this.children.push(node); },
      addEventListener(event, handler) { handlers[event] = handler; },
      emit(event, details) { handlers[event]?.(details); },
      setAttribute() {}, select() {}, focus() { this.focused = true; },
      replaceWith(next) {
        if (this.focused) {
          this.focused = false;
          this.emit("blur");
          assert.ok(this.isConnected, "blur replaced the element during replacement");
        }
        this.isConnected = false;
        next.isConnected = true;
      },
    };
  }
  const requests = [];
  const pet = { id: "12345678", name: "Snow", theme: "clawd", size: "M", visible: true };
  const sandbox = { document: { createElement: element }, window: { settingsAPI: {
    companions: async payload => {
      if (payload.op === "rename") requests.push(payload.name);
      return { status: "ok", enabled: true, pets: [pet], assignments: {} };
    },
    listThemes: async () => [],
  } } };
  vm.runInNewContext(script("settings-companions.js"), sandbox);
  const ui = sandbox.ClawdSettingsCompanions;
  const control = () => ({ element: element() });
  const core = { state: { activeTab: "pet" }, readers: { getLang: () => "en" }, ops: {
    requestRender() {}, showToast(message) { assert.fail(message); },
  }, helpers: {
    t: key => key, buildSwitch: control, buildSettingsSelect: control, buildSegmentedRadio: control,
    buildTextInput: () => (currentInput = element()), buildButton: element, buildSection: (_, rows) => rows,
  } };
  await ui.refresh(core);
  const parent = element();
  ui.render(parent, core);
  const name = parent.children[0][2].children[1];
  for (const key of ["Enter", "Escape", "blur"]) {
    name.emit("click");
    currentInput.value = key;
    if (key === "blur") {
      currentInput.focused = false;
      currentInput.emit("blur");
    } else {
      currentInput.emit("keydown", { key, preventDefault() {} });
    }
    assert.equal(currentInput.isConnected, false);
  }
  assert.deepEqual(requests, ["Enter", "blur"]);
});
