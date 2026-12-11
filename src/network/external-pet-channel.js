"use strict";

const crypto = require("node:crypto");
const path = require("node:path");
const { Worker } = require("node:worker_threads");

const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 24;
const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

function label(value, maximum = 80) {
  return typeof value === "string" ? Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e-\u200f\u202a-\u202e\u2066-\u2069]/g, " ")).slice(0, maximum).join("") : null;
}
function box(value) {
  return value && ["x", "y", "width", "height"].every(key => Number.isFinite(value[key]))
    && value.width > 0 && value.height > 0 && value.width <= 32768 && value.height <= 32768
    ? Object.fromEntries(["x", "y", "width", "height"].map(key => [key, value[key]])) : null;
}

// One shared, event-driven source for all subscribed screens. No source reads,
// workers, cache preparation or timers while inactive. The desktop remains the
// sole owner of state/tiers/one-shot timing and confirmed visual selection.
function createExternalPetChannel({ getSource, subscribeSource, onPublish = () => {}, now = Date.now } = {}) {
  const cache = new Map();
  let active = false, unsubscribe = null, worker = null, theme = null, themeEpoch = null;
  let cacheBytes = 0, lifetime = 0, busy = false, dirty = false, latest = null, lastKey = null;
  let workerStarts = 0, bundlesBuilt = 0;

  function source() { try { return typeof getSource === "function" ? getSource() : null; } catch { return null; } }
  function publish(value) { latest = value; try { onPublish(value); } catch {} }
  function clearCache() { cache.clear(); cacheBytes = 0; }
  function currentTheme(value) {
    if (theme === value) return;
    theme = value; themeEpoch = crypto.randomUUID(); lastKey = null; clearCache();
  }
  function remember(key, value) {
    cache.set(key, value); cacheBytes += value.bytes.length;
    while (cache.size > MAX_CACHE_ENTRIES || cacheBytes > MAX_CACHE_BYTES) {
      const first = cache.keys().next().value;
      cacheBytes -= cache.get(first).bytes.length; cache.delete(first);
    }
  }
  function build(input) {
    workerStarts++;
    const child = new Worker(path.join(__dirname, "external-pet-asset-worker.js"), { workerData: input });
    worker = child;
    return new Promise((resolve, reject) => {
      let outcome = null;
      const timer = setTimeout(() => { outcome = { error: "ASSET_PREPARATION_TIMEOUT" }; void child.terminate(); }, 10000);
      timer.unref?.();
      child.once("message", result => {
        outcome = result;
      });
      child.once("error", () => { outcome = { error: "ASSET_UNAVAILABLE" }; });
      child.once("exit", code => {
        clearTimeout(timer);
        if (worker === child) worker = null;
        if (code || !outcome || outcome.error) reject(new Error(outcome?.error || "ASSET_UNAVAILABLE"));
        else resolve({ ...outcome, bytes: Buffer.from(outcome.bytes.buffer, outcome.bytes.byteOffset, outcome.bytes.byteLength) });
      });
    });
  }

  async function refresh() {
    if (!active) return;
    if (busy) { dirty = true; return; }
    const captured = lifetime;
    let candidateKey = null;
    busy = true;
    try {
      const current = source(), visual = current?.visual, nextTheme = current?.theme;
      if (!nextTheme || !visual || visual.themeId !== nextTheme._id || !SAFE_FILE.test(visual.file || "")) {
        currentTheme(nextTheme || null);
        if (lastKey !== "unavailable") { lastKey = "unavailable"; publish({ status: "unavailable", pet: null }); }
        return;
      }
      currentTheme(nextTheme);
      const viewBox = box(nextTheme.fileViewBoxes?.[visual.file])
        || (visual.displayState?.startsWith("mini-") ? box(nextTheme.miniMode?.viewBox) : null) || box(nextTheme.viewBox);
      const bundleKey = visual.file + JSON.stringify(viewBox);
      // Repeated working hooks must not restart the same animation or rebuild
      // its image. Explicit animation restarts still carry their generation.
      const visualKey = [themeEpoch, bundleKey, visual.displayState, visual.logicalState, visual.source,
        visual.restartAnimation === true ? visual.visualGeneration : ""].join("|");
      candidateKey = visualKey;
      if (visualKey === lastKey) return;
      let asset = cache.get(bundleKey);
      if (asset) { cache.delete(bundleKey); cache.set(bundleKey, asset); }
      else {
        const file = current.resolveAssetPath(visual.file);
        if (typeof file !== "string" || path.basename(file) !== visual.file) throw new Error("ASSET_UNAVAILABLE");
        const built = await build({ file, rootDir: path.dirname(file), viewBox });
        const fresh = source();
        if (!active || lifetime !== captured || fresh?.theme !== nextTheme) return;
        asset = { ...built, theme: nextTheme };
        remember(bundleKey, asset); bundlesBuilt++;
      }
      const fresh = source();
      if (!active || lifetime !== captured || fresh?.theme !== nextTheme) return;
      if (fresh?.visual?.visualGeneration !== visual.visualGeneration) { dirty = true; return; }
      const geometry = nextTheme.objectScale || {};
      const scale = geometry.fileScales?.[visual.file];
      const offset = geometry.fileOffsets?.[visual.file];
      const anchor = nextTheme.layout || {};
      lastKey = visualKey;
      publish({ status: "ready", pet: {
        theme: { id: label(nextTheme._id), name: label(nextTheme.name), version: label(nextTheme.version),
          variant: label(nextTheme._variantId || "default"), appearance: label(nextTheme._appearance || "light"), revision: themeEpoch },
        visual: { state: label(visual.displayState, 40), logicalState: label(visual.logicalState, 40),
          source: label(visual.source, 40), generation: visual.visualGeneration, changedAt: now(), viewBox,
          asset: { id: asset.id, mime: asset.mime, bytes: asset.bytes.length },
          scale: Number.isFinite(scale) && scale >= 0.1 && scale <= 4 ? scale : 1,
          offset: { x: Number.isFinite(offset?.x) ? offset.x : 0, y: Number.isFinite(offset?.y) ? offset.y : 0 },
          anchor: { x: Number.isFinite(anchor.centerX) ? anchor.centerX : viewBox?.width / 2 || 0,
            y: Number.isFinite(anchor.baselineY) ? anchor.baselineY : viewBox?.height || 0 },
          scriptedEffectsOmitted: nextTheme._builtin === true && nextTheme.trustedRuntime?.scriptedSvgFiles?.includes(visual.file) === true,
        },
      } });
    } catch (error) {
      if (active && captured === lifetime) {
        // A bad/missing asset must not spawn another worker on every identical
        // tool event. A theme reload, different clip or new subscription retries.
        lastKey = candidateKey || "unavailable";
        publish({ status: "unavailable", reason: /^ASSET_[A-Z_]+$/.test(error.message || "") ? error.message : "ASSET_UNAVAILABLE", pet: null });
      }
    } finally {
      busy = false;
      if (active && dirty) { dirty = false; queueMicrotask(refresh); }
    }
  }

  return Object.freeze({
    activate() {
      if (active) return;
      active = true; lifetime++;
      unsubscribe = typeof subscribeSource === "function" ? subscribeSource(refresh) : null;
      void refresh();
    },
    deactivate() {
      active = false; lifetime++; unsubscribe?.(); unsubscribe = null;
      void worker?.terminate(); worker = null; clearCache(); theme = null; latest = null; lastKey = null; dirty = false;
    },
    snapshot: () => latest || { status: "loading", pet: null },
    getAsset(id) {
      if (!active || source()?.theme !== theme) return null;
      for (const value of cache.values()) if (value.id === id && value.theme === theme) return value;
      return null;
    },
    getStatus: () => ({ active, cacheBytes, cacheEntries: cache.size, preparing: worker !== null, workerStarts, bundlesBuilt }),
  });
}

module.exports = { createExternalPetChannel, MAX_CACHE_BYTES, MAX_CACHE_ENTRIES };
