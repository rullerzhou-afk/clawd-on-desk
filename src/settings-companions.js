"use strict";

(function (root) {
  let enabled = false;
  let pets = [];
  let assignments = {};
  let lastRequest = 0;
  let themes = [{ id: "clawd", name: "Clawd" }];
  let themeRequest = null;
  let customOptions = null;
  let customOptionsRequest = null;
  let expandedSizePetId = null;
  let draggingSizePetId = null;

  const DEFAULT_SIZE_UI = 30;
  const LEGACY_SIZE_UI = { S: 20, M: 30, L: 45 };

  function sizeKeyToUi(sizeKey, helpers) {
    if (typeof sizeKey === "string" && /^P:\d+(?:\.\d+)?$/.test(sizeKey)) {
      const ratio = Number(sizeKey.slice(2));
      const ui = typeof helpers?.prefsSizeToUi === "function"
        ? helpers.prefsSizeToUi(ratio)
        : Math.round(ratio * 100 / 30);
      return typeof helpers?.clampSizeUi === "function"
        ? helpers.clampSizeUi(ui)
        : Math.max(1, Math.min(100, ui));
    }
    return LEGACY_SIZE_UI[sizeKey] || DEFAULT_SIZE_UI;
  }

  function uiToSizeKey(ui, helpers) {
    const clamped = typeof helpers?.clampSizeUi === "function"
      ? helpers.clampSizeUi(ui)
      : Math.max(1, Math.min(100, Math.round(ui)));
    const ratio = typeof helpers?.uiSizeToPrefs === "function"
      ? helpers.uiSizeToPrefs(clamped)
      : Math.round((clamped * 30 / 100) * 10) / 10;
    return `P:${ratio}`;
  }

  function uiToSliderPct(ui, helpers) {
    if (typeof helpers?.sizeUiToPct === "function") return helpers.sizeUiToPct(ui);
    return ((ui - 1) / 99) * 100;
  }

  async function refresh(core) {
    const request = ++lastRequest;
    try {
      const result = await window.settingsAPI.companions({ op: "list" });
      if (request !== lastRequest) return;
      if (result.status !== "ok") throw new Error(result.message);
      // Moving a window only changes its saved position. Keep any open picker or name editor intact.
      const nextPets = result.pets.map(({ id, name, visible, theme, variant, size, outfit, tint, accessory, mouthAccessory }) => (
        { id, name, visible, theme, variant, size, outfit, tint, accessory, mouthAccessory }
      ));
      const petsChanged = enabled !== result.enabled || JSON.stringify(nextPets) !== JSON.stringify(pets);
      const assignmentsChanged = JSON.stringify(assignments) !== JSON.stringify(result.assignments);
      enabled = result.enabled;
      pets = nextPets;
      assignments = result.assignments;
      if (expandedSizePetId && !pets.some(pet => pet.id === expandedSizePetId)) expandedSizePetId = null;
      if (draggingSizePetId && core.state.activeTab === "pet") return;
      if ((core.state.activeTab === "pet" && petsChanged)
        || (core.state.activeTab === "agents" && (petsChanged || assignmentsChanged))) {
        core.ops.requestRender({ content: true, preserveScroll: true });
      }
    } catch (err) { core.ops.showToast(err.message, { error: true }); }
  }

  async function perform(payload, { helpers, ops }) {
    try {
      const result = await window.settingsAPI.companions(payload);
      if (result.status !== "ok") throw new Error(result.message);
      return true;
    } catch (err) {
      ops.showToast(helpers.t("toastSaveFailed") + err.message, { error: true });
      return false;
    }
  }

  function assignmentControl(agent, context) {
    if (!enabled || !pets.length) return null;
    const { helpers } = context;
    const label = helpers.t("companionDisplayOn");
    const wrapper = document.createElement("div");
    wrapper.className = "pet-assignment";
    const text = document.createElement("span");
    text.textContent = label;
    const select = helpers.buildSettingsSelect({
      ariaLabel: label + " · " + (agent.name || agent.id),
      focusKey: "companion-assignment-" + agent.id,
      value: assignments[agent.id] || "primary",
      viewportPlacement: "down",
      options: [{ value: "primary", label: helpers.t("companionPrimary") }, ...pets.map(pet => ({ value: pet.id, label: pet.name }))],
      onChange: id => perform({ op: "assign", agentId: agent.id, id }, context),
    });
    wrapper.append(text, select.element);
    return wrapper;
  }

  function refreshThemes(context) {
    if (themeRequest) return;
    // Only locally available themes can be rendered. This scan never fetches an online catalog.
    const api = window.settingsAPI;
    const request = typeof api.companionThemes === "function" ? api.companionThemes() : api.listThemes();
    themeRequest = request.then(list => {
      const next = list.map(({ id, name, variants, capabilities }) => ({ id, name, variants, capabilities }));
      if (!next.length || JSON.stringify(next) === JSON.stringify(themes)) return;
      themes = next;
      if (root.ClawdSettingsCore.state.activeTab === "pet") context.ops.requestRender({ content: true, preserveScroll: true });
    }).catch(err => context.ops.showToast(err.message, { error: true })).finally(() => { themeRequest = null; });
  }

  // Wardrobe catalogs are global; the per-theme capabilities decide what actually renders.
  function refreshCustomOptions(context) {
    if (customOptions || customOptionsRequest) return;
    const api = window.settingsAPI;
    if (!api.getPetTintOptions || !api.getPetAccessoryOptions || !api.getPetMouthAccessoryOptions) return;
    customOptionsRequest = Promise.all([
      api.getPetTintOptions(), api.getPetAccessoryOptions(), api.getPetMouthAccessoryOptions(),
    ]).then(([tint, accessory, mouth]) => {
      customOptions = { tint: tint || [], accessory: accessory || [], mouth: mouth || [] };
      if (root.ClawdSettingsCore.state.activeTab === "pet") context.ops.requestRender({ content: true, preserveScroll: true });
    }).catch(() => {
      customOptions = { tint: [], accessory: [], mouth: [] };
    }).finally(() => { customOptionsRequest = null; });
  }

  function optionLabel(helpers, entry) {
    const key = entry.labelKey;
    const text = key ? helpers.t(key) : null;
    return text && text !== key ? text : entry.id;
  }

  // One row of per-pet wardrobe selects, showing only what this pet's theme can render.
  function buildCustomRow(pet, context) {
    const { helpers, readers } = context;
    const act = (op, data) => perform({ op, id: pet.id, ...data }, context);
    const theme = themes.find(entry => entry.id === pet.theme) || null;
    const capabilities = theme?.capabilities || {};
    const lang = typeof readers?.getLang === "function" ? readers.getLang() : null;
    const variantOptions = (theme?.variants?.length ? theme.variants : [{ id: "default", name: "default" }])
      .map(entry => ({
        value: entry.id,
        label: typeof entry.name === "string" ? entry.name : (entry.name?.[lang] || entry.name?.en || entry.id),
      }));
    const outfitOptions = [{ id: "none", labelKey: "accessoryNone" }, ...(capabilities.outfits || [])]
      .map(entry => ({ value: entry.id, label: optionLabel(helpers, entry) }));
    const catalogs = customOptions || { tint: [], accessory: [], mouth: [] };
    const toOptions = list => list.map(entry => ({ value: entry.id, label: optionLabel(helpers, entry) }));

    const row = document.createElement("div");
    row.className = "row companion-custom-row";
    const field = (labelKey, key, options, value, onChange) => {
      const labelText = helpers.t(labelKey);
      const wrapper = document.createElement("div");
      wrapper.className = "pet-assignment";
      const text = document.createElement("span");
      text.textContent = labelText;
      const select = helpers.buildSettingsSelect({
        ariaLabel: labelText + " · " + pet.name,
        focusKey: "companion-" + key + "-" + pet.id,
        viewportPlacement: "down",
        options,
        value: options.some(option => option.value === value) ? value : options[0]?.value,
        onChange,
      });
      wrapper.append(text, select.element);
      return wrapper;
    };

    // A select that cannot change anything is worse than no select at all.
    const fields = [];
    if (variantOptions.length > 1) {
      fields.push(field("themeVariantStripLabel", "variant", variantOptions, pet.variant || "default",
        value => act("variant", { variant: value })));
    }
    if (Array.isArray(capabilities.outfits) && capabilities.outfits.length) {
      fields.push(field("rowPetOutfit", "outfit", outfitOptions, pet.outfit || "none", value => act("outfit", { value })));
    }
    if (capabilities.petTint === true) {
      fields.push(field("rowPetColor", "tint", toOptions(catalogs.tint), pet.tint || "none", value => act("tint", { value })));
    }
    if (capabilities.accessories === true) {
      fields.push(field("rowPetAccessory", "accessory", toOptions(catalogs.accessory), pet.accessory || "none",
        value => act("accessory", { value })));
    }
    if (capabilities.mouthAccessories === true) {
      fields.push(field("rowPetMouthAccessory", "mouthAccessory", toOptions(catalogs.mouth), pet.mouthAccessory || "none",
        value => act("mouthAccessory", { value })));
    }
    if (!fields.length) return null;
    row.append(...fields);
    return row;
  }

  function buildName(pet, context) {
    const name = document.createElement("button");
    name.type = "button";
    name.className = "companion-name";
    name.textContent = name.title = pet.name;
    name.addEventListener("click", () => {
      const input = context.helpers.buildTextInput({ value: pet.name, ariaLabel: context.helpers.t("companionName") });
      input.maxLength = 64;
      input.classList.add("companion-edit");
      name.replaceWith(input);
      input.focus();
      input.select();
      let finished = false;
      function finish(save) {
        if (finished || !input.isConnected) return;
        // Removing a focused input can synchronously fire blur before replacement finishes.
        finished = true;
        const value = input.value.trim();
        input.replaceWith(name);
        if (save && value && value !== pet.name) void perform({ op: "rename", id: pet.id, name: value }, context);
      }
      input.addEventListener("blur", () => finish(true));
      input.addEventListener("keydown", event => {
        if (event.isComposing || !["Enter", "Escape"].includes(event.key)) return;
        event.preventDefault();
        finish(event.key === "Enter");
        name.focus();
      });
    });
    return name;
  }

  function buildSizeSliderSubrow(pet, sizeBtn, context) {
    const { helpers } = context;
    const min = Number.isInteger(helpers.SIZE_UI_MIN) ? helpers.SIZE_UI_MIN : 1;
    const max = Number.isInteger(helpers.SIZE_UI_MAX) ? helpers.SIZE_UI_MAX : 100;
    const row = document.createElement("div");
    row.className = "row companion-size-row";
    const label = document.createElement("span");
    label.className = "row-desc companion-size-label";
    label.textContent = helpers.t("rowSize");
    const control = document.createElement("div");
    control.className = "row-control volume-control size-control";
    const slider = document.createElement("input");
    slider.type = "range";
    slider.className = "volume-slider size-slider";
    slider.min = String(min);
    slider.max = String(max);
    slider.step = "1";
    slider.setAttribute("aria-label", helpers.t("rowSize") + " · " + pet.name);
    const readout = document.createElement("button");
    readout.type = "button";
    readout.className = "volume-readout text-scale-readout size-readout";
    readout.title = helpers.t("rowSizeResetTitle");

    function paint(ui) {
      slider.value = String(ui);
      slider.style?.setProperty("--volume-fill", `${uiToSliderPct(ui, helpers)}%`);
      const text = `${ui}%`;
      readout.textContent = text;
      sizeBtn.textContent = text;
    }

    let pendingCommit = null;
    function commitSize(ui) {
      const sizeKey = uiToSizeKey(ui, helpers);
      if (pendingCommit === sizeKey) return;
      pendingCommit = sizeKey;
      void perform({ op: "size", id: pet.id, size: sizeKey }, context);
    }

    paint(sizeKeyToUi(pet.size, helpers));
    let timer = null;
    slider.addEventListener("pointerdown", () => { draggingSizePetId = pet.id; });
    slider.addEventListener("input", () => {
      const ui = Number(slider.value);
      paint(ui);
      clearTimeout(timer);
      timer = setTimeout(() => commitSize(ui), 60);
    });
    const finishDrag = () => {
      clearTimeout(timer);
      const wasDragging = draggingSizePetId === pet.id;
      draggingSizePetId = null;
      commitSize(Number(slider.value));
      if (wasDragging) void refresh(root.ClawdSettingsCore);
    };
    slider.addEventListener("change", finishDrag);
    slider.addEventListener("pointerup", () => { if (draggingSizePetId === pet.id) finishDrag(); });
    slider.addEventListener("pointercancel", () => { draggingSizePetId = null; });
    readout.addEventListener("click", () => {
      paint(DEFAULT_SIZE_UI);
      commitSize(DEFAULT_SIZE_UI);
    });

    control.append(slider, readout);
    row.append(label, control);
    return row;
  }

  function buildPetRows(pet, context) {
    const { helpers, readers, ops } = context;
    const row = document.createElement("div");
    row.className = "row companion-row";
    const act = (op, data) => perform({ op, id: pet.id, ...data }, context);
    const dot = document.createElement("span");
    dot.className = "companion-dot" + (pet.visible ? " visible" : "");
    dot.setAttribute("aria-hidden", "true");
    const options = themes.map(({ id, name }) => ({
      value: id, label: typeof name === "string" ? name : name?.[readers.getLang()] || name?.en || id,
    }));
    const theme = helpers.buildSettingsSelect({
      ariaLabel: helpers.t("themeTitle") + " · " + pet.name, focusKey: "companion-theme-" + pet.id,
      className: "companion-theme", viewportPlacement: "down",
      options, value: options.some(option => option.value === pet.theme) ? pet.theme : "clawd",
      onChange: theme => act("theme", { theme }),
    });
    const uiSize = sizeKeyToUi(pet.size, helpers);
    const expanded = expandedSizePetId === pet.id;
    const sizeBtn = helpers.buildButton({
      size: "compact",
      className: "companion-size-btn" + (expanded ? " active" : ""),
    });
    sizeBtn.textContent = `${uiSize}%`;
    sizeBtn.title = helpers.t("rowSize");
    sizeBtn.setAttribute("aria-label", helpers.t("rowSize") + " · " + pet.name);
    sizeBtn.setAttribute("aria-expanded", expanded ? "true" : "false");
    sizeBtn.addEventListener("click", () => {
      expandedSizePetId = expandedSizePetId === pet.id ? null : pet.id;
      ops.requestRender({ content: true, preserveScroll: true });
    });
    const toggle = helpers.buildSwitch({
      checked: pet.visible, ariaLabel: helpers.t("companionVisible") + " · " + pet.name,
      onToggle: ({ nextChecked }) => act("visibility", { visible: nextChecked }),
    });
    const remove = helpers.buildButton({ labelKey: "companionDelete", size: "compact" });
    remove.setAttribute("aria-label", helpers.t("companionDelete") + " · " + pet.name);
    remove.addEventListener("click", () => void act("delete"));
    row.append(dot, buildName(pet, context), theme.element, sizeBtn, toggle.element, remove);
    const custom = buildCustomRow(pet, context);
    const rows = custom ? [row, custom] : [row];
    if (expanded) rows.push(buildSizeSliderSubrow(pet, sizeBtn, context));
    return rows;
  }

  function render(parent, context) {
    const { helpers } = context;
    const master = document.createElement("div");
    master.className = "row companion-master";
    const text = document.createElement("div");
    text.className = "row-text";
    const label = document.createElement("span");
    label.className = "row-label";
    label.id = "companions-label";
    label.textContent = helpers.t("companionsTitle");
    const desc = document.createElement("span");
    desc.className = "row-desc";
    desc.id = "companions-description";
    desc.textContent = helpers.t("companionsDesc");
    text.append(label, desc);
    const toggle = helpers.buildSwitch({
      checked: enabled, ariaLabelledBy: label.id, ariaDescribedBy: desc.id,
      onToggle: ({ nextChecked }) => perform({ op: "enable", enabled: nextChecked }, context),
    });
    master.append(text, toggle.element);
    const rows = [master];
    if (enabled) {
      const createRow = document.createElement("div");
      createRow.className = "row companion-create";
      const field = helpers.buildTextInput({ placeholder: helpers.t("companionName"), ariaLabel: helpers.t("companionName") });
      field.id = "companion-name-input";
      field.maxLength = 64;
      const add = helpers.buildButton({ labelKey: "companionCreate", size: "compact" });
      async function create() {
        const name = field.value.trim();
        if (!name || add.disabled) return;
        add.disabled = true;
        try { if (await perform({ op: "create", name }, context) && field.value.trim() === name) field.value = ""; }
        finally { add.disabled = false; }
      }
      add.addEventListener("click", () => void create());
      field.addEventListener("keydown", event => { if (event.key === "Enter" && !event.isComposing) void create(); });
      createRow.append(field, add);
      rows.push(createRow, ...pets.flatMap(pet => buildPetRows(pet, context)));
      if (pets.length) {
        refreshThemes(context);
        refreshCustomOptions(context);
      }
    }
    parent.appendChild(helpers.buildSection("", rows));
  }

  root.ClawdSettingsCompanions = { render, refresh, assignmentControl };
})(globalThis);
