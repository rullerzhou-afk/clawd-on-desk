"use strict";

(function exportAssetClient(root) {
  const MAX_ASSET_BYTES = 16 * 1024 * 1024;
  const MAX_ATTEMPTS = 3;
  const REQUEST_TIMEOUT_MS = 5000;
  const RETRY_DELAYS_MS = Object.freeze([300, 900]);
  const MIMES = new Set(["image/svg+xml", "image/png", "image/webp", "image/gif", "image/jpeg"]);

  function cancelled() { return new DOMException("Pet image access ended", "AbortError"); }
  function assertActive(signal, canFetch) {
    if (signal?.aborted || !canFetch()) throw cancelled();
  }
  function wait(ms, signal) {
    if (signal?.aborted) return Promise.reject(cancelled());
    return new Promise((resolve, reject) => {
      const abort = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(cancelled()); };
      const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  async function readImage(response, asset) {
    const declaredLength = response.headers.get("content-length");
    const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (mime !== asset.mime || (declaredLength !== null && Number(declaredLength) !== asset.bytes)) {
      throw new Error("Invalid pet image response");
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Missing pet image body");
    const chunks = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > asset.bytes || size > MAX_ASSET_BYTES) throw new Error("Pet image exceeds its size limit");
        chunks.push(value);
      }
      if (size !== asset.bytes) throw new Error("Invalid pet image size");
      return new Blob(chunks, { type: asset.mime });
    } catch (error) {
      void reader.cancel().catch(() => {});
      throw error;
    } finally { reader.releaseLock(); }
  }

  async function fetchPetAsset({ endpoint, token, asset, signal, canFetch = () => true,
    fetch: fetchImage = root.fetch, timeoutMs = REQUEST_TIMEOUT_MS, retryDelays = RETRY_DELAYS_MS }) {
    if (!asset || !/^[a-f0-9]{64}$/.test(asset.id) || !MIMES.has(asset.mime)
      || !Number.isSafeInteger(asset.bytes) || asset.bytes <= 0 || asset.bytes > MAX_ASSET_BYTES
      || typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) throw new Error("Invalid pet image request");
    const url = new URL(endpoint);
    if (!["ws:", "wss:"].includes(url.protocol) || url.username || url.password || url.search || url.hash
      || url.pathname !== "/api/v1/ws") throw new Error("Invalid pet image endpoint");
    url.protocol = url.protocol === "wss:" ? "https:" : "http:";
    url.pathname = "/api/v1/pet/assets/" + asset.id;

    // Only this idempotent image GET is retried. The WS subscription and all
    // permission commands keep their existing no-replay semantics.
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      assertActive(signal, canFetch);
      const request = new AbortController();
      const abort = () => request.abort();
      signal?.addEventListener("abort", abort, { once: true });
      let timedOut = false, response, retryAfterMs = null;
      const timer = setTimeout(() => { timedOut = true; request.abort(); }, timeoutMs);
      try {
        response = await fetchImage(url.href, { headers: { Authorization: "Bearer " + token }, signal: request.signal,
          credentials: "omit", cache: "no-cache", redirect: "error" });
        if (!response.ok) {
          const error = new Error("Pet image unavailable (HTTP " + response.status + ")");
          error.retryable = response.status === 408 || response.status === 429 || response.status >= 500;
          const hint = response.headers.get("retry-after");
          if (hint !== null && Number.isFinite(Number(hint)) && Number(hint) >= 0) retryAfterMs = Math.min(Number(hint) * 1000, 2000);
          throw error;
        }
        const image = await readImage(response, asset);
        assertActive(signal, canFetch);
        return image;
      } catch (error) {
        assertActive(signal, canFetch);
        if ((!timedOut && error.name !== "TypeError" && error.retryable !== true) || attempt === MAX_ATTEMPTS - 1) {
          if (timedOut) throw new Error("Pet image request timed out");
          throw error;
        }
      } finally {
        clearTimeout(timer); signal?.removeEventListener("abort", abort);
        if (response?.body && !response.bodyUsed) { try { void response.body.cancel().catch(() => {}); } catch {} }
      }
      await wait(retryAfterMs ?? retryDelays[attempt], signal);
    }
  }

  const exported = { fetchPetAsset, MAX_ASSET_BYTES, MAX_ATTEMPTS };
  if (typeof module !== "undefined" && module.exports) module.exports = exported;
  else root.ClawdPetAssetClient = exported;
})(globalThis);
