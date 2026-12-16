"use strict";

(function exportPlayer(root) {
  const MAX_ASSET_BYTES = 16 * 1024 * 1024;
  const MAX_CACHE_BYTES = 24 * 1024 * 1024;
  const MAX_CACHE_ENTRIES = 12;
  const HASH = /^[a-f0-9]{64}$/;
  const MIMES = new Set(["image/svg+xml", "image/png", "image/webp", "image/gif", "image/jpeg"]);

  class PetPlayer {
    constructor({ element, getAsset, onStatus = () => {} }) {
      this.element = element; this.getAsset = getAsset; this.onStatus = onStatus;
      this.cache = new Map(); this.cacheBytes = 0; this.generation = 0;
      this.current = null; this.abort = null; this.lastKey = null; this.url = null;
      this.geometry = null;
      this.resize = new ResizeObserver(() => this.layout());
    }

    layout() {
      const visual = this.geometry;
      if (!visual?.viewBox) return;
      const parent = this.element.parentElement;
      const width = visual.viewBox.width, height = visual.viewBox.height;
      const scale = visual.scale || 1;
      // Fit the transformed full canvas, including props, at every aspect ratio.
      // Anchor/offset compensation keeps scaling from pushing it out of view.
      const ratio = Math.min(Math.max(1, parent.clientWidth - 24) / (width * scale),
        Math.max(1, parent.clientHeight - 24) / (height * scale)) * 0.94;
      const w = width * ratio, h = height * ratio;
      const ax = ((visual.anchor?.x || 0) - visual.viewBox.x) / width;
      const ay = ((visual.anchor?.y || 0) - visual.viewBox.y) / height;
      const cx = (1 - scale) * ax + (visual.offset?.x || 0) / width + scale / 2;
      const cy = (1 - scale) * ay + (visual.offset?.y || 0) / height + scale / 2;
      this.element.style.width = w + "px"; this.element.style.height = h + "px";
      this.element.style.transform = "translate(" + (0.5 - cx) * w + "px," + (0.5 - cy) * h + "px)";
    }

    async show(pet, { still = false } = {}) {
      const visual = pet?.visual, asset = visual?.asset;
      if (!asset || !HASH.test(asset.id) || !MIMES.has(asset.mime)
        || !Number.isSafeInteger(asset.bytes) || asset.bytes <= 0 || asset.bytes > MAX_ASSET_BYTES) {
        this.clear(); this.onStatus("unavailable"); return;
      }
      const key = pet.theme.revision + ":" + visual.generation + ":" + asset.id + ":" + still;
      if (key === this.lastKey) return;
      this.lastKey = key;
      const generation = ++this.generation;
      this.abort?.abort();
      const abort = new AbortController(); this.abort = abort;
      this.element.dataset.status = "loading";
      this.onStatus("loading");
      try {
        let blob = this.cache.get(asset.id);
        if (blob) { this.cache.delete(asset.id); this.cache.set(asset.id, blob); }
        else {
          blob = await this.getAsset(asset, abort.signal);
          if (blob.size !== asset.bytes || blob.type !== asset.mime) throw new Error("Invalid image response");
          if (generation !== this.generation || abort.signal.aborted) return;
          this.cache.set(asset.id, blob); this.cacheBytes += blob.size;
          while (this.cache.size > MAX_CACHE_ENTRIES || this.cacheBytes > MAX_CACHE_BYTES) {
            const first = this.cache.keys().next().value;
            this.cacheBytes -= this.cache.get(first).size; this.cache.delete(first);
          }
        }
        if (generation !== this.generation || abort.signal.aborted) return;
        const image = new Image();
        const url = URL.createObjectURL(blob);
        image.alt = ""; image.draggable = false; image.className = "pet-image";
        const box = visual.viewBox;
        const width = box?.width || 1, height = box?.height || 1;
        image.style.transformOrigin = ((visual.anchor?.x || 0) - (box?.x || 0)) / width * 100 + "% "
          + ((visual.anchor?.y || 0) - (box?.y || 0)) / height * 100 + "%";
        image.style.transform = "translate(" + (visual.offset?.x || 0) / width * 100 + "%, "
          + (visual.offset?.y || 0) / height * 100 + "%) scale(" + (visual.scale || 1) + ")";
        this.element.style.aspectRatio = width + " / " + height;
        this.geometry = visual; this.resize.observe(this.element.parentElement); this.layout();
        this.element.dataset.theme = pet.theme.id;
        this.element.dataset.state = visual.state;
        // A fresh blob URL restarts one-shot SVG/APNG timelines without another
        // download. Cached bytes are not cached Image elements or decoders.
        await new Promise((resolve, reject) => {
          let settled = false;
          const timer = setTimeout(() => finish(new Error("Image load timed out")), 8000);
          const finish = error => {
            if (settled) return;
            settled = true; clearTimeout(timer); abort.signal.removeEventListener("abort", cancel);
            image.onload = null; image.onerror = null;
            if (error) { image.removeAttribute("src"); URL.revokeObjectURL(url); reject(error); } else resolve();
          };
          const cancel = () => finish(new Error("Image load cancelled"));
          image.onload = () => finish(); image.onerror = () => finish(new Error("Image unavailable"));
          abort.signal.addEventListener("abort", cancel, { once: true });
          image.src = url;
        });
        if (generation !== this.generation || abort.signal.aborted) { image.removeAttribute("src"); URL.revokeObjectURL(url); return; }
        this.releaseImage(); this.url = url; this.current = image;
        this.element.replaceChildren(image);
        this.element.dataset.assetId = asset.id;
        this.element.dataset.status = "ready";
        if (still && !this.freeze()) { this.onStatus("unavailable"); return; }
        this.onStatus("ready");
      } catch (error) {
        if (generation === this.generation && !abort.signal.aborted) {
          this.clear(); this.onStatus("unavailable");
        }
      }
    }

    releaseImage() {
      this.current?.removeAttribute("src"); this.current = null;
      if (this.url) URL.revokeObjectURL(this.url);
      this.url = null;
    }
    freeze() {
      const image = this.current;
      if (!image) return true;
      if (!image.naturalWidth || !image.naturalHeight) { this.clear(); return false; }
      const canvas = document.createElement("canvas");
      // One client-side frame only; no capture/render loop on either host.
      const scale = Math.min(1, 1024 / image.naturalWidth, 1024 / image.naturalHeight);
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      canvas.className = "pet-image"; canvas.style.cssText = image.style.cssText;
      try { canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height); }
      catch { this.clear(); return false; }
      this.element.replaceChildren(canvas); this.releaseImage();
      return true;
    }
    pause() {
      this.generation++; this.abort?.abort(); this.abort = null; this.lastKey = null;
      this.freeze();
    }
    clear({ cache = false } = {}) {
      this.generation++; this.abort?.abort(); this.abort = null; this.lastKey = null;
      this.releaseImage(); this.element.replaceChildren(); delete this.element.dataset.assetId;
      this.element.dataset.status = "empty";
      this.resize.unobserve(this.element.parentElement); this.geometry = null;
      if (cache) { this.cache.clear(); this.cacheBytes = 0; }
    }
    dispose() { this.clear({ cache: true }); }
  }

  root.ClawdPetPlayer = { PetPlayer, MAX_ASSET_BYTES };
})(globalThis);
