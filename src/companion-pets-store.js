"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { atomicWriteJson } = require("./quota-credential-store");
const { isValidDisplaySnapshot } = require("./work-area");
const {
  isPetOutfitId,
  isPetTintId,
  isPetAccessoryId,
  isPetMouthAccessoryId,
} = require("./pet-customization-catalog");

// Per-pet wardrobe selections. Stored as stable ids only; the companion runtime resolves them
// against the pet's own theme, so an id the theme cannot render simply shows as "none".
const CUSTOM_KEYS = Object.freeze(["outfit", "tint", "accessory", "mouthAccessory"]);

function isCustomId(key, value) {
  if (typeof value !== "string") return false;
  if (key === "outfit") return value === "none" || isPetOutfitId(value);
  if (key === "tint") return isPetTintId(value);
  if (key === "accessory") return isPetAccessoryId(value);
  if (key === "mouthAccessory") return isPetMouthAccessoryId(value);
  return false;
}

const empty = () => ({ version: 1, enabled: false, pets: [], assignments: {} });
const newId = () => crypto.randomBytes(4).toString("hex");
const isAgent = id => typeof id === "string" && /^[a-z0-9][a-z0-9_-]{0,127}$/.test(id) && !Object.hasOwn(Object.prototype, id);
const isThemeKey = key => typeof key === "string" && !!key.trim() && key.length <= 255 && !/[\\/:\x00-\x1f]/.test(key) && key !== "." && key !== "..";
const isSize = size => ["S", "M", "L"].includes(size)
  || (typeof size === "string" && /^P:\d+(?:\.\d+)?$/.test(size) && (() => {
    const ratio = Number(size.slice(2));
    return Number.isFinite(ratio) && ratio >= 0.3 && ratio <= 30;
  })());

function nameOf(name) {
  if (typeof name !== "string" || !name.trim() || name.trim().length > 64 || /[\x00-\x1f\x7f]/.test(name)) throw new Error("Invalid pet name");
  return name.trim();
}

function petDefaults(id, name) {
  return { id, name: nameOf(name), visible: true, theme: "clawd", variant: "default", size: "P:9",
    outfit: "none", tint: "none", accessory: "none", mouthAccessory: "none",
    x: 0, y: 0, positionSaved: false, positionDisplay: null };
}

function validate(data) {
  if (data?.version !== 1 || typeof data.enabled !== "boolean" || !Array.isArray(data.pets)
    || !data.assignments || typeof data.assignments !== "object" || Array.isArray(data.assignments)) throw new Error("Invalid pet catalog");
  const ids = new Set();
  for (const p of data.pets) {
    if (!p || typeof p.id !== "string" || !/^[a-f0-9]{8}$/.test(p.id) || ids.has(p.id)
      || typeof p.visible !== "boolean" || !isThemeKey(p.theme) || !isThemeKey(p.variant) || !isSize(p.size)
      || !Number.isFinite(p.x) || !Number.isFinite(p.y) || typeof p.positionSaved !== "boolean"
      || (p.positionDisplay !== null && !isValidDisplaySnapshot(p.positionDisplay))) throw new Error("Invalid pet");
    // Catalogs written before per-pet wardrobe support simply lack these keys, and an id that no
    // longer exists must never lock the whole catalog: normalize instead of throwing.
    for (const key of CUSTOM_KEYS) {
      if (!isCustomId(key, p[key])) p[key] = "none";
    }
    p.name = nameOf(p.name);
    ids.add(p.id);
  }
  for (const [agent, id] of Object.entries(data.assignments)) {
    if (!isAgent(agent)) throw new Error("Invalid tool");
    if (!ids.has(id)) delete data.assignments[agent];
  }
  return data;
}

// Only read ordinary files underneath the old catalog. Never follow profile links.
function legacyAppearance(directory, id) {
  let location = directory;
  for (const part of ["profiles", id, "clawd-prefs.json"]) {
    location = path.join(location, part);
    const stat = fs.lstatSync(location, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || (part === "clawd-prefs.json" ? !stat.isFile() : !stat.isDirectory())) return {};
  }
  try { return JSON.parse(fs.readFileSync(location, "utf8")) || {}; } catch { return {}; }
}

function importSize(prefs, sizes) {
  if (isSize(prefs.size)) return prefs.size;
  const display = prefs.positionDisplay?.bounds;
  let width = prefs.savedPixelWidth;
  if (!(Number.isFinite(width) && width > 0) && display && /^P:\d+(?:\.\d+)?$/.test(prefs.size)) {
    width = require("./size-utils").getProportionalPixelSize(Number(prefs.size.slice(2)), display).width;
  }
  if (!sizes || !(Number.isFinite(width) && width > 0)) return "M";
  return ["S", "M", "L"].reduce((best, key) =>
    Math.abs(sizes[key].width - width) < Math.abs(sizes[best].width - width) ? key : best, "M");
}

function importProfiles(directory, raw, sizes) {
  const rows = Array.isArray(raw) ? raw : raw.version === 2 && raw.profiles;
  if (!Array.isArray(rows)) throw new Error("Invalid prior catalog");
  const result = empty();
  result.enabled = raw.enabled === true;
  const ids = new Map();
  for (const row of rows) {
    if (typeof row?.id !== "string" || !/^[a-zA-Z0-9_-]{1,32}$/.test(row.id)) continue;
    let id;
    do { id = newId(); } while (result.pets.some(p => p.id === id));
    const p = petDefaults(id, row.name);
    const prefs = legacyAppearance(directory, row.id);
    p.visible = row.autoLaunchWithMain === true;
    if (isThemeKey(prefs.theme)) p.theme = prefs.theme;
    if (isThemeKey(prefs.themeVariant?.[p.theme])) p.variant = prefs.themeVariant[p.theme];
    p.size = importSize(prefs, sizes);
    if (prefs.positionSaved && Number.isFinite(prefs.x) && Number.isFinite(prefs.y)) {
      Object.assign(p, { positionSaved: true, x: prefs.x, y: prefs.y,
        positionDisplay: isValidDisplaySnapshot(prefs.positionDisplay) ? prefs.positionDisplay : null });
    }
    result.pets.push(p);
    ids.set(row.id === "primary" ? "pet:primary" : row.id, id);
  }
  for (const [agent, oldId] of Object.entries(raw.assignments || {})) {
    if (isAgent(agent) && ids.has(oldId)) result.assignments[agent] = ids.get(oldId);
  }
  return result;
}

function createCompanionPetsStore(directory, sizes) {
  const file = path.join(directory, "companion-pets.json");
  let catalog = empty();
  let locked = false;
  function read(target) { return JSON.parse(fs.readFileSync(target, "utf8")); }
  let found = false;
  for (const target of [file, file + ".bak"]) {
    try {
      const raw = read(target);
      if (raw?.version > 1) { locked = true; break; }
      catalog = validate(raw);
      if (target !== file) atomicWriteJson(file, catalog);
      locked = false;
      found = true;
      break;
    } catch (err) {
      if (err.code === "ENOENT") continue;
      // A parse/validation error can be recovered only by a valid backup.
      // Until then neither existing revision is safe to overwrite.
      locked = true;
      if (err.code) break;
    }
  }
  if (!found && !locked) {
    for (const legacy of ["profiles.json", "profiles.json.bak"]) {
      try {
        catalog = importProfiles(directory, read(path.join(directory, legacy)), sizes);
        atomicWriteJson(file, catalog);
        break;
      } catch (err) {
        if (err.code && err.code !== "ENOENT") { locked = true; break; }
      }
    }
  }

  function update({ op, id, name, enabled, visible, theme, variant, value, size, agentId, position }) {
    if (locked) throw new Error("Pet catalog is read-only");
    const next = structuredClone(catalog);
    const pet = next.pets.find(p => p.id === id);
    if (op === "enable") next.enabled = enabled;
    else if (!next.enabled) throw new Error("Multiple Pets is turned off");
    else if (op === "create") {
      let fresh;
      do { fresh = newId(); } while (next.pets.some(p => p.id === fresh));
      next.pets.push(petDefaults(fresh, name));
    } else if (op === "assign") {
      if (!isAgent(agentId) || (id !== "primary" && !pet)) throw new Error("Invalid assignment");
      if (id === "primary") delete next.assignments[agentId];
      else next.assignments[agentId] = id;
    } else if (!pet) throw new Error("Unknown pet");
    else if (op === "delete") next.pets = next.pets.filter(p => p !== pet);
    else if (op === "visibility") pet.visible = visible;
    else if (op === "rename") pet.name = nameOf(name);
    else if (op === "theme") { pet.theme = theme; pet.variant = "default"; }
    else if (op === "variant") {
      if (!isThemeKey(variant)) throw new Error("Unknown variant");
      pet.variant = variant;
    }
    else if (CUSTOM_KEYS.includes(op)) {
      if (!isCustomId(op, value)) throw new Error(`Unknown ${op}`);
      pet[op] = value;
    }
    else if (op === "size") pet.size = size;
    else if (op === "position") Object.assign(pet, {
      x: position.x, y: position.y, positionDisplay: position.positionDisplay, positionSaved: true,
    });
    else throw new Error("Unknown pet action");
    validate(next);
    atomicWriteJson(file + ".bak", catalog);
    atomicWriteJson(file, next);
    catalog = next;
    return catalog;
  }
  return { snapshot: () => catalog, update };
}

module.exports = { createCompanionPetsStore };
