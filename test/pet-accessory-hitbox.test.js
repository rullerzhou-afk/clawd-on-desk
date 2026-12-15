"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

const themeLoader = require("../src/theme-loader");
const hitGeometry = require("../src/hit-geometry");
const {
  PET_ACCESSORY_IDS,
  PET_MOUTH_ACCESSORY_IDS,
  buildPetMouthAccessoryPayload,
  resolvePetAccessoryPayload,
} = require("../src/pet-customization-catalog");
const {
  BUILTIN_ACCESSORY_MOTION_PADDING,
  BUILTIN_MOUTH_ACCESSORY_MOTION_PADDING,
  resolveAccessoryAwareHitBox,
  resolveAccessoryDescriptor,
} = require("../src/pet-accessory-hitbox");

const ROOT = path.join(__dirname, "..");
const EPSILON = 1e-9;
themeLoader.init(path.join(ROOT, "src"));

function baseHitBox(theme, file) {
  return theme.fileHitBoxes[file] || theme.hitBoxes.default;
}

describe("accessory-aware hit boxes", () => {
  it("does not add a transparent hat region when no accessory is worn", () => {
    const theme = themeLoader.loadTheme("clawd", { strict: true });
    for (const file of [
      "clawd-working-typing.svg",
      "clawd-headphones-groove.svg",
      "clawd-working-building.svg",
    ]) {
      const base = baseHitBox(theme, file);
      assert.strictEqual(
        resolveAccessoryAwareHitBox(
          theme,
          "working",
          file,
          base,
          resolvePetAccessoryPayload("none", theme)
        ),
        base,
        file
      );
    }
  });

  it("keeps selected-accessory geometry size-aware without a one-size-fits-all envelope", () => {
    const theme = themeLoader.loadTheme("clawd", { strict: true });
    // The building sprite hides every hat but the halo, so it is covered by
    // its own test below.
    const file = "clawd-working-typing.svg";
    const base = baseHitBox(theme, file);
    const tops = new Set();
    const heights = new Set();
    for (const id of PET_ACCESSORY_IDS.filter((value) => value !== "none")) {
      const resolved = resolveAccessoryAwareHitBox(
        theme,
        "working",
        file,
        base,
        resolvePetAccessoryPayload(id, theme)
      );
      assert.ok(resolved.x <= base.x + EPSILON, `${file}/${id} must preserve the base left edge`);
      assert.ok(resolved.y <= base.y + EPSILON, `${file}/${id} must preserve the base top edge`);
      assert.ok(resolved.x + resolved.w + EPSILON >= base.x + base.w, `${file}/${id} must preserve the base right edge`);
      assert.ok(resolved.y + resolved.h + EPSILON >= base.y + base.h, `${file}/${id} must preserve the base bottom edge`);
      tops.add(resolved.y);
      heights.add(resolved.h);
    }
    assert.ok(tops.size >= 3, `${file} should react to the selected accessory's dimensions`);
    assert.ok(heights.size >= 3, `${file} should not use a single tall transparent envelope`);
  });

  it("reaches the built-in safety helmet in the 3+ session building pose", () => {
    const theme = themeLoader.loadTheme("clawd", { strict: true });
    const box = theme.fileHitBoxes["clawd-working-building.svg"];
    const shared = theme.hitBoxes.default;

    // assets/svg/clawd-working-building.svg puts the helmet at
    // translate(0.5 1) scale(0.7) over local y 0..10, so it rests at y 1..8;
    // body-bounce's translateY(-2px) at 30% plus body-squash's scale(0.95,1.05)
    // lift its top to about -1.8. This override exists for that, and it applies
    // whether or not an accessory is worn — the helmet is the pet's own art.
    const helmetTop = -1.8;
    assert.ok(
      shared.y > helmetTop,
      "guard: the shared default box is expected to miss the helmet, which is why this entry exists"
    );
    assert.ok(box.y <= helmetTop, `building hit box top ${box.y} must reach the helmet at ${helmetTop}`);

    // And it buys only that: same sides, same floor, taller by the helmet alone.
    assert.strictEqual(box.x, shared.x, "building hit box must not widen the shared default");
    assert.strictEqual(box.w, shared.w, "building hit box must not widen the shared default");
    assert.strictEqual(box.y + box.h, shared.y + shared.h, "building hit box must not lower the floor");
  });

  it("keeps a motion envelope for every animated built-in descriptor, and none spare", () => {
    // The envelope table's individual numbers are the Electron CTM audit's job.
    // This is the structural half: a followTarget accessory rides the animation
    // and needs an envelope, a static one does not, and an envelope for a file
    // that no longer animates is dead weight nobody would notice.
    for (const themeId of ["clawd", "cloudling"]) {
      const theme = themeLoader.loadTheme(themeId, { strict: true });
      const files = (theme.customization.accessories || {}).files || {};
      const itemOverrides = (theme.customization.accessories || {}).itemOverrides || {};
      const animated = Object.keys(files).filter((file) => files[file] && files[file].followTarget);
      const overridden = Object.values(itemOverrides).flatMap((item) => (
        Object.keys((item && item.files) || {}).filter(
          (file) => item.files[file] && item.files[file].followTarget
        )
      ));
      const measured = BUILTIN_ACCESSORY_MOTION_PADDING[themeId] || {};

      // Only base descriptors must each have an envelope: an item override
      // may ship its own authored hitBoxPadding instead of a measured one.
      assert.deepStrictEqual(
        animated.filter((file) => !measured[file]),
        [],
        `${themeId}: animated accessory descriptors with no motion envelope`
      );
      // The spare check counts item overrides too. A file whose only remaining
      // followTarget lives in an override (the halo on a sprite that hides
      // every hat) still animates its accessory and still needs the envelope.
      assert.deepStrictEqual(
        Object.keys(measured).filter(
          (file) => !animated.includes(file) && !overridden.includes(file)
        ),
        [],
        `${themeId}: motion envelopes with no animated descriptor`
      );

      for (const [file, padding] of Object.entries(measured)) {
        const viewBox = hitGeometry.resolveViewBox(theme, "idle", file);
        assert.ok(viewBox, `${themeId}/${file}: no effective viewBox`);
        for (const [side, value] of Object.entries(padding)) {
          assert.ok(
            Number.isFinite(value) && value >= 0,
            `${themeId}/${file}.${side} must be a non-negative number`
          );
          // Runtime clamps the accessory contribution to the viewBox, so a
          // value past it does not widen anything — it just hides a typo.
          const limit = side === "left" || side === "right" ? viewBox.width : viewBox.height;
          assert.ok(
            value <= limit,
            `${themeId}/${file}.${side}=${value} exceeds its ${limit}-unit viewBox`
          );
        }
      }
    }
  });

  it("keeps headphones hatless without hiding its animated mouth accessory", () => {
    const theme = themeLoader.loadTheme("clawd", { strict: true });
    const file = "clawd-headphones-groove.svg";
    const head = theme.customization.accessories.files[file];
    const mouth = theme.customization.mouthAccessories.files[file];

    assert.deepStrictEqual(head, { visibility: "hidden" });
    assert.strictEqual(BUILTIN_ACCESSORY_MOTION_PADDING.clawd[file], undefined);
    assert.strictEqual(mouth.followTarget.id, "accessory-anchor");
    assert.ok(BUILTIN_MOUTH_ACCESSORY_MOTION_PADDING.clawd[file]);
  });

  it("keeps a separate measured envelope for every visible animated mouth descriptor", () => {
    const theme = themeLoader.loadTheme("clawd", { strict: true });
    const files = theme.customization.mouthAccessories.files;
    const animated = Object.keys(files).filter((file) => files[file] && files[file].followTarget);
    const measured = BUILTIN_MOUTH_ACCESSORY_MOTION_PADDING.clawd;

    assert.deepStrictEqual(animated.filter((file) => !measured[file]), []);
    assert.deepStrictEqual(Object.keys(measured).filter((file) => !animated.includes(file)), []);
    assert.deepStrictEqual(PET_MOUTH_ACCESSORY_IDS, ["none", "cigarette"]);
  });

  it("unions head and mouth hit geometry without reviving hidden slots", () => {
    const theme = themeLoader.loadTheme("clawd", { strict: true });
    const file = "clawd-working-typing.svg";
    const base = baseHitBox(theme, file);
    const head = resolvePetAccessoryPayload("wizard-hat", theme);
    const mouth = buildPetMouthAccessoryPayload("cigarette", theme);
    const headOnly = resolveAccessoryAwareHitBox(theme, "working", file, base, { head, mouth: null });
    const mouthOnly = resolveAccessoryAwareHitBox(theme, "working", file, base, { head: null, mouth });
    const both = resolveAccessoryAwareHitBox(theme, "working", file, base, { head, mouth });

    for (const box of [headOnly, mouthOnly]) {
      assert.ok(both.x <= box.x + EPSILON);
      assert.ok(both.y <= box.y + EPSILON);
      assert.ok(both.x + both.w + EPSILON >= box.x + box.w);
      assert.ok(both.y + both.h + EPSILON >= box.y + box.h);
    }

    const hiddenFile = "clawd-working-building.svg";
    const hiddenBase = baseHitBox(theme, hiddenFile);
    assert.deepStrictEqual(
      resolveAccessoryAwareHitBox(
        theme,
        "working",
        hiddenFile,
        hiddenBase,
        { head: null, mouth }
      ),
      hiddenBase
    );
  });

  it("lets every hat but the halo yield to the built-in helmet and cap", () => {
    const theme = themeLoader.loadTheme("clawd", { strict: true });
    // The halo is 16 x 0.9 wide with a 14:5 aspect and offsetY -1.4. Each box
    // below adds the building override's hitBoxPadding and the measured motion
    // padding, and is exactly what the halo got before the hats yielded here.
    for (const [state, file, haloBox] of [
      [
        "working",
        "clawd-working-building.svg",
        { x: -1.7, y: -9.542857142857143, w: 18.4, h: 26.542857142857144 },
      ],
      [
        "carrying",
        "clawd-working-carrying.svg",
        { x: -1, y: -0.3428571428571436, w: 17, h: 17.342857142857145 },
      ],
    ]) {
      const base = baseHitBox(theme, file);
      for (const id of PET_ACCESSORY_IDS) {
        if (id === "none" || id === "halo") continue;
        assert.strictEqual(
          resolveAccessoryAwareHitBox(
            theme,
            state,
            file,
            base,
            resolvePetAccessoryPayload(id, theme)
          ),
          base,
          `${file}/${id}: a hat must not add hit area over the sprite's own headwear`
        );
      }
      const halo = resolveAccessoryAwareHitBox(
        theme,
        state,
        file,
        base,
        resolvePetAccessoryPayload("halo", theme)
      );
      for (const side of ["x", "y", "w", "h"]) {
        assert.ok(
          Math.abs(halo[side] - haloBox[side]) <= EPSILON,
          `${file}/halo: ${side} is ${halo[side]}, expected ${haloBox[side]}`
        );
      }
    }
  });

  it("keeps a sprite's item overrides after its state is rebound to another file", () => {
    const defaultTheme = themeLoader.loadTheme("clawd", { strict: true });
    const file = "clawd-working-carrying.svg";
    const base = baseHitBox(defaultTheme, file);
    const anchorId = (theme, state, sprite, itemId) => {
      const descriptor = resolveAccessoryDescriptor(theme, state, sprite, "head", itemId);
      return descriptor && descriptor.followTarget && descriptor.followTarget.id;
    };
    const haloBox = (theme) => resolveAccessoryAwareHitBox(
      theme,
      "carrying",
      file,
      base,
      resolvePetAccessoryPayload("halo", theme)
    );

    const rebound = themeLoader.loadTheme("clawd", {
      strict: true,
      overrides: { states: { carrying: { file: "clawd-working-typing.svg" } } },
    });
    assert.strictEqual(
      anchorId(rebound, "carrying", file, "halo"),
      "accessory-anchor",
      "the halo should still follow its anchor when the carrying sprite is previewed"
    );
    assert.deepStrictEqual(
      haloBox(rebound),
      haloBox(defaultTheme),
      "rebinding the carrying state should not change the halo's hit box on this sprite"
    );
    assert.deepStrictEqual(
      resolveAccessoryDescriptor(rebound, "carrying", file, "head", "cowboy-hat"),
      { visibility: "hidden" },
      "the base rule should still hide hats on the carrying sprite"
    );

    const reboundError = themeLoader.loadTheme("clawd", {
      strict: true,
      overrides: { states: { error: { file: "clawd-happy.svg" } } },
    });
    assert.strictEqual(
      anchorId(reboundError, "error", "clawd-error.svg", "western-cowboy-hat"),
      "accessory-anchor",
      "the western hat should still follow its anchor when the error sprite is previewed"
    );
  });

  it("keeps hidden accessories from changing the animation hitbox", () => {
    const theme = themeLoader.loadTheme("clawd", { strict: true });
    const file = "clawd-collapse-sleep.svg";
    const base = baseHitBox(theme, file);
    assert.strictEqual(
      resolveAccessoryAwareHitBox(
        theme,
        "collapsing",
        file,
        base,
        resolvePetAccessoryPayload("wizard-hat", theme)
      ),
      base
    );
  });
});
