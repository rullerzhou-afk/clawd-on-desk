"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const { createCompanionPetsStore } = require("../src/companion-pets-store");

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-companion-wardrobe-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("a new companion pet starts with no wardrobe selected", t => {
  const store = createCompanionPetsStore(directory(t));
  store.update({ op: "enable", enabled: true });
  const [pet] = store.update({ op: "create", name: "Snow" }).pets;
  assert.deepEqual(
    { outfit: pet.outfit, tint: pet.tint, accessory: pet.accessory, mouthAccessory: pet.mouthAccessory },
    { outfit: "none", tint: "none", accessory: "none", mouthAccessory: "none" },
  );
});

test("a companion pet keeps its wardrobe selections and its theme variant", t => {
  const dir = directory(t);
  const store = createCompanionPetsStore(dir);
  store.update({ op: "enable", enabled: true });
  const [pet] = store.update({ op: "create", name: "Snow" }).pets;
  const id = pet.id;
  store.update({ op: "variant", id, variant: "night" });
  store.update({ op: "outfit", id, value: "work" });
  store.update({ op: "tint", id, value: "gold" });
  store.update({ op: "accessory", id, value: "cowboy-hat" });
  store.update({ op: "mouthAccessory", id, value: "cigarette" });

  const [saved] = createCompanionPetsStore(dir).snapshot().pets;
  assert.equal(saved.variant, "night", "changing the theme used to reset the variant; a variant op must not");
  assert.deepEqual(
    { outfit: saved.outfit, tint: saved.tint, accessory: saved.accessory, mouthAccessory: saved.mouthAccessory },
    { outfit: "work", tint: "gold", accessory: "cowboy-hat", mouthAccessory: "cigarette" },
  );
});

test("changing the theme still resets the variant to the theme default", t => {
  const store = createCompanionPetsStore(directory(t));
  store.update({ op: "enable", enabled: true });
  const [pet] = store.update({ op: "create", name: "Snow" }).pets;
  store.update({ op: "variant", id: pet.id, variant: "night" });
  const [after] = store.update({ op: "theme", id: pet.id, theme: "calico" }).pets;
  assert.equal(after.variant, "default");
});

test("unknown wardrobe ids and variants are rejected", t => {
  const store = createCompanionPetsStore(directory(t));
  store.update({ op: "enable", enabled: true });
  const [pet] = store.update({ op: "create", name: "Snow" }).pets;
  const id = pet.id;
  assert.throws(() => store.update({ op: "tint", id, value: "not-a-tint" }));
  assert.throws(() => store.update({ op: "accessory", id, value: "../../etc/passwd" }));
  assert.throws(() => store.update({ op: "outfit", id, value: "not-an-outfit" }));
  assert.throws(() => store.update({ op: "mouthAccessory", id, value: "not-an-accessory" }));
  assert.throws(() => store.update({ op: "variant", id, variant: "../config" }));
});

test("a catalog without wardrobe keys, or with ids that no longer exist, still loads", t => {
  const dir = directory(t);
  const file = path.join(dir, "companion-pets.json");
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    enabled: true,
    pets: [
      { id: "aaaa1111", name: "Old", visible: true, theme: "clawd", variant: "default", size: "S",
        x: 0, y: 0, positionSaved: false, positionDisplay: null },
      { id: "bbbb2222", name: "Stale", visible: true, theme: "clawd", variant: "default", size: "S",
        outfit: "none", tint: "removed-tint", accessory: "removed-hat", mouthAccessory: "none",
        x: 0, y: 0, positionSaved: false, positionDisplay: null },
    ],
    assignments: {},
  }));
  const pets = createCompanionPetsStore(dir).snapshot().pets;
  assert.equal(pets.length, 2, "an unusable wardrobe id must not lock the whole catalog");
  for (const pet of pets) {
    assert.deepEqual(
      { outfit: pet.outfit, tint: pet.tint, accessory: pet.accessory, mouthAccessory: pet.mouthAccessory },
      { outfit: "none", tint: "none", accessory: "none", mouthAccessory: "none" },
    );
  }
});
