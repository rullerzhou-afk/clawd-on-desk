"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const { resolveAccessoryDescriptor } = require("../src/pet-accessory-descriptor");
const { PET_ACCESSORY_SLOTS } = require("../src/pet-customization-catalog");
const themeLoader = require("../src/theme-loader");
const { buildThemeMetadata } = require("../src/theme-metadata");
const {
  collectRequiredAssetFiles,
  projectThemeVisualUsages,
} = require("../src/theme-schema");

const ROOT = path.join(__dirname, "..");
const THEMES_DIR = path.join(ROOT, "themes");

themeLoader.init(path.join(ROOT, "src"));

function readRawTheme(themeId) {
  return JSON.parse(
    fs.readFileSync(path.join(THEMES_DIR, themeId, "theme.json"), "utf8")
  );
}

function capabilityPair(themeId) {
  const raw = readRawTheme(themeId);
  const themeDir = path.join(THEMES_DIR, themeId);
  const metadata = buildThemeMetadata(themeId, raw, true, themeDir);
  const normalized = themeLoader.loadTheme(themeId, { strict: true });
  return { raw, metadata, normalized };
}

function assertDeclaredTargetsExist(themeId, raw) {
  const accessories = raw.customization.accessories;
  const declared = [
    ...Object.entries(accessories.files || {}).map(([file, descriptor]) => ({ file, descriptor })),
    ...Object.entries(accessories.itemOverrides || {}).flatMap(([itemId, item]) => (
      Object.entries((item && item.files) || {}).map(([file, descriptor]) => (
        { file, descriptor, itemId }
      ))
    )),
  ];
  for (const { file, descriptor, itemId } of declared) {
    const targetId = descriptor.followTarget && descriptor.followTarget.id;
    if (!targetId) continue;
    const label = itemId ? `${themeId}/${file} (${itemId})` : `${themeId}/${file}`;
    const localPath = path.join(THEMES_DIR, themeId, "assets", file);
    const assetPath = fs.existsSync(localPath)
      ? localPath
      : path.join(ROOT, "assets", "svg", file);
    const source = fs.readFileSync(assetPath, "utf8");
    assert.ok(
      source.includes(`id="${targetId}"`) || source.includes(`id='${targetId}'`),
      `${label} should contain the exact follow target ${targetId}`
    );
  }
}

describe("outfit declarations", () => {
  it("offers only theme-declared catalog outfits and dresses every Clawd asset", () => {
    for (const id of ["clawd", "cloudling", "calico"]) {
      const { raw, normalized, metadata } = capabilityPair(id);
      const expected = id === "clawd" ? [{ id: "work", labelKey: "outfitWork" }] : [];
      assert.deepStrictEqual(metadata.capabilities.outfits, expected);
      assert.deepStrictEqual(normalized._capabilities.outfits, expected);
      if (!expected.length) continue;
      const { bodyFill, flatFiles } = normalized.customization.outfits;
      assert.deepStrictEqual(flatFiles, ["clawd-error.svg", "clawd-sleeping.svg"]);
      for (const file of collectRequiredAssetFiles(raw)) {
        const source = fs.readFileSync(path.join(ROOT, "assets/svg", file), "utf8");
        assert.ok(source.includes(`fill="${bodyFill}"`), file);
      }
    }
  });

  it("accepts data-only patterns and rejects unsafe or incomplete declarations", () => {
    const { validateTheme, buildCapabilities } = require("../src/theme-schema");
    const theme = readRawTheme("calico");
    const rect = [1, 2, 3, 4, "#123456"];
    const valid = { bodyFill: "#112233", patterns: { work: { standing: [rect] } } };
    const check = (outfits) => ({ ...theme, customization: { outfits } });
    assert.deepStrictEqual(validateTheme(check(valid)), []);
    assert.strictEqual(buildCapabilities(check(valid)).outfits[0].id, "work");
    for (const bad of [
      { bodyFill: "url(#unsafe)" }, { flatFiles: ["../x.svg"] }, { flatFiles: ["x.svg"] },
      { patterns: { custom: { standing: [rect] } } },
      ...["<script/>", [], [[1, 2, 3, 4, "url(x)"]], [[...rect, 2]], [[0, 0, -1, 1, "#ffffff"]]]
        .map((standing) => ({ patterns: { work: { standing } } })),
    ]) {
      const cfg = check({ ...valid, ...bad });
      assert.ok(validateTheme(cfg).some(error => error.includes("customization.outfits")));
      assert.deepStrictEqual(buildCapabilities(cfg).outfits, []);
    }
  });
});

describe("built-in accessory capability contracts", () => {
  it("keeps raw metadata and normalized runtime capability aligned", () => {
    for (const [themeId, expected] of [
      ["clawd", true],
      ["cloudling", true],
      ["calico", false],
    ]) {
      const { metadata, normalized } = capabilityPair(themeId);
      assert.strictEqual(metadata.capabilities.accessories, expected, `${themeId} metadata`);
      assert.strictEqual(normalized._capabilities.accessories, expected, `${themeId} runtime`);
      assert.strictEqual(
        metadata.capabilities.accessories,
        normalized._capabilities.accessories,
        `${themeId} raw/normalized parity`
      );
    }
  });

  it("projects every Clawd visual usage and verifies its exact dynamic targets", () => {
    const { raw, normalized } = capabilityPair("clawd");
    const usages = projectThemeVisualUsages(raw);
    const files = collectRequiredAssetFiles(raw);

    assert.strictEqual(usages.length, 52);
    assert.strictEqual(files.length, 50);
    assert.deepStrictEqual(
      new Set(files),
      new Set(fs.readdirSync(path.join(ROOT, "assets", "svg")).filter((file) => file.endsWith(".svg"))),
      "every SVG exposed by the animation picker must have an audited attachment policy"
    );
    assert.ok(files.includes("clawd-outlaw-bender.svg"));
    assert.ok(files.includes("clawd-working-typing-boss.svg"));
    assert.ok(!usages.some((usage) => usage.file === "clawd-working-typing-boss.svg"));
    assert.ok(!usages.some((usage) => usage.source === "rendering.objectChannelFiles"));
    assert.ok(!usages.some((usage) => usage.source === "rendering.discreteSampling"));
    assert.ok(
      files.includes("clawd-working-thinking.svg"),
      "a sampled file is also a required asset, like any object-channel file"
    );
    assert.strictEqual(normalized._capabilities.accessories, true);
    assertDeclaredTargetsExist("clawd", raw);

    for (const hidden of [
      "clawd-error.svg",
      "clawd-collapse-sleep.svg",
      "clawd-wake.svg",
      "clawd-mini-enter-sleep.svg",
      "clawd-mini-sleep.svg",
    ]) {
      assert.strictEqual(raw.customization.accessories.files[hidden].visibility, "hidden");
      assert.ok(usages.some((usage) => usage.file === hidden), `${hidden} should be reachable`);
    }

    const buildingTier = raw.workingTiers.find(({ minSessions }) => minSessions === 3);
    assert.deepStrictEqual(buildingTier, {
      minSessions: 3,
      file: "clawd-working-building.svg",
    });
    // The building and carrying sprites draw their own helmet and cap, so
    // every head accessory yields to them.
    for (const file of ["clawd-working-building.svg", "clawd-working-carrying.svg"]) {
      assert.deepStrictEqual(
        raw.customization.accessories.files[file],
        { visibility: "hidden" },
        `${file}: head accessories yield to the sprite's built-in helmet / cap`
      );
    }
    // The halo is not a hat: it keeps its place above the built-in helmet.
    const buildingHalo =
      raw.customization.accessories.itemOverrides.halo.files[buildingTier.file];
    assert.deepStrictEqual(
      buildingHalo.staticFrame,
      { cx: 7.5, baseY: 1, width: 16 },
      "the halo should keep hovering above the built-in safety helmet"
    );
    assert.strictEqual(buildingHalo.followTarget.id, "accessory-anchor");
    assert.deepStrictEqual(
      buildingHalo.followTarget.frame,
      buildingHalo.staticFrame
    );
    const headphonesTier = raw.workingTiers.find(({ minSessions }) => minSessions === 2);
    assert.deepStrictEqual(headphonesTier, {
      minSessions: 2,
      file: "clawd-headphones-groove.svg",
    });
    assert.deepStrictEqual(
      raw.customization.accessories.files[headphonesTier.file],
      { visibility: "hidden" },
      "the headphones sprite should never add a head accessory"
    );
    for (const tier of raw.workingTiers.filter(
      ({ minSessions }) => minSessions !== 2 && minSessions !== 3
    )) {
      assert.notStrictEqual(
        raw.customization.accessories.files[tier.file].visibility,
        "hidden",
        `${tier.minSessions}-session working accessories should remain visible`
      );
    }
    assert.deepStrictEqual(raw.fileHitBoxes["clawd-working-typing.svg"], {
      x: -2, y: -7, w: 20, h: 24,
    });
    assert.strictEqual(
      raw.fileHitBoxes["clawd-headphones-groove.svg"],
      undefined,
      "the 2-session base hitbox must not reserve empty accessory space"
    );
    assert.deepStrictEqual(raw.fileHitBoxes["clawd-working-building.svg"], {
      x: -1, y: -2, w: 17, h: 19,
    });

    const sleeping = raw.customization.accessories.files["clawd-sleeping.svg"];
    assert.deepStrictEqual(sleeping.staticFrame, { cx: 7.5, baseY: 10, width: 16 });
    assert.strictEqual(sleeping.followTarget.id, "torso-sploot");
    assert.deepStrictEqual(sleeping.followTarget.frame, sleeping.staticFrame);
  });

  it("anchors Clawd idle accessories inside the breathing transform", () => {
    const raw = readRawTheme("clawd");
    const idleDescriptor =
      raw.customization.accessories.files["clawd-idle-follow.svg"];
    assert.strictEqual(idleDescriptor.followTarget.id, "torso");

    const source = fs.readFileSync(
      path.join(ROOT, "assets", "svg", "clawd-idle-follow.svg"),
      "utf8"
    );
    assert.match(
      source,
      /<g class="breathe-anim">[\s\S]*?<rect id="torso"/,
      "the exact target must inherit the visible body's breathing transform"
    );
  });

  it("keeps the reading idle's thought particles above only the headwear that clears the head", () => {
    const theme = themeLoader.loadTheme("clawd", { strict: true });
    const rendererConfig = themeLoader.createThemeContext(theme).getRendererConfig();
    const file = "clawd-idle-reading.svg";
    const attachments = rendererConfig.accessoryAttachments;
    const base = attachments.files[file];

    assert.strictEqual(base.behindPet, undefined);
    assert.deepStrictEqual(base.staticFrame, { cx: 7.5, baseY: 6.5, width: 16 });

    const behindPetItems = new Set();
    for (const itemId of PET_ACCESSORY_SLOTS.head.ids) {
      if (itemId === "none") continue;
      const { behindPet, ...placement } = resolveAccessoryDescriptor({
        attachments,
        slot: "head",
        itemId,
        file,
        state: "idle",
      });
      if (behindPet === true) {
        behindPetItems.add(itemId);
        assert.deepStrictEqual(placement, base, `${itemId} reading placement`);
      } else {
        assert.strictEqual(behindPet, undefined, itemId);
      }
    }
    assert.deepStrictEqual(behindPetItems, new Set(["western-cowboy-hat", "halo"]));

    // Clawd opts in through its head descriptors only.
    const mouth = rendererConfig.mouthAccessoryAttachments.files[file];
    assert.strictEqual(mouth && mouth.behindPet, undefined);
  });

  it("projects all Cloudling usages including DND and verifies exact dynamic targets", () => {
    const { raw, normalized } = capabilityPair("cloudling");
    const usages = projectThemeVisualUsages(raw);
    const files = collectRequiredAssetFiles(raw);

    assert.strictEqual(usages.length, 41);
    assert.strictEqual(files.length, 29);
    assert.strictEqual(normalized._capabilities.accessories, true);
    assert.ok(files.includes("cloudling-idle-to-sleeping.svg"));
    assert.ok(
      usages.some((usage) => (
        usage.file === "cloudling-idle-to-sleeping.svg"
        && usage.source === "timings.dndSleepTransitionSvg"
      ))
    );
    assertDeclaredTargetsExist("cloudling", raw);

    for (const hidden of [
      "cloudling-idle-to-sleeping.svg",
      "cloudling-dozing-to-sleeping.svg",
      "cloudling-sleeping.svg",
      "cloudling-sleeping-static.png",
      "cloudling-sleeping-to-idle.svg",
      "cloudling-mini-enter-sleep.svg",
      "cloudling-mini-sleep.svg",
    ]) {
      assert.strictEqual(raw.customization.accessories.files[hidden].visibility, "hidden");
      assert.ok(usages.some((usage) => usage.file === hidden), `${hidden} should be reachable`);
    }
  });
});
