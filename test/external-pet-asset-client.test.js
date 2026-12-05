"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { fetchPetAsset, MAX_ATTEMPTS, MAX_ASSET_BYTES } = require("../src/network/external-pet/asset-client");

const bytes = new Uint8Array([1, 2, 3]);
const asset = { id: "a".repeat(64), mime: "image/png", bytes: bytes.length };
function imageResponse() { return new Response(bytes, { headers: { "Content-Type": asset.mime, "Content-Length": String(bytes.length) } }); }
function options(fetch, extra = {}) {
  return { endpoint: "ws://127.0.0.1:23339/api/v1/ws", token: "b".repeat(64), asset, fetch,
    retryDelays: [1, 1], timeoutMs: 100, ...extra };
}

test("a transient asset network failure recovers through the same bearer-only image GET", async () => {
  const calls = [];
  const result = await fetchPetAsset(options(async (url, settings) => {
    calls.push({ url, settings });
    if (calls.length === 1) throw new TypeError("temporary connection reset");
    return imageResponse();
  }));
  assert.equal(calls.length, 2); assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes);
  for (const call of calls) {
    assert.equal(call.url, "http://127.0.0.1:23339/api/v1/pet/assets/" + asset.id);
    assert.equal(call.settings.headers.Authorization, "Bearer " + "b".repeat(64));
    assert.equal(call.settings.credentials, "omit"); assert.equal(call.settings.redirect, "error");
    assert.ok(!call.url.includes("b".repeat(64)));
  }
});

test("retryable HTTP failures are bounded and a temporary 503 can recover", async () => {
  let calls = 0;
  const recovered = await fetchPetAsset(options(async () => {
    if (++calls === 1) return new Response(null, { status: 503, headers: { "Retry-After": "0" } });
    return imageResponse();
  }));
  assert.equal(calls, 2); assert.equal(recovered.size, asset.bytes);
  calls = 0;
  await assert.rejects(fetchPetAsset(options(async () => {
    calls++; return new Response(null, { status: 429, headers: { "Retry-After": "0" } });
  })), /HTTP 429/);
  assert.equal(calls, MAX_ATTEMPTS);
});

test("permanent HTTP rejection never retries an unauthorized or expired image", async () => {
  for (const status of [401, 403, 404]) {
    let calls = 0;
    await assert.rejects(fetchPetAsset(options(async () => { calls++; return new Response(null, { status }); })), new RegExp("HTTP " + status));
    assert.equal(calls, 1);
  }
});

test("persistent network failure exhausts only three image attempts", async () => {
  let calls = 0;
  await assert.rejects(fetchPetAsset(options(async () => { calls++; throw new TypeError("network remains unavailable"); })), /network remains unavailable/);
  assert.equal(calls, MAX_ATTEMPTS);
});

test("abort during retry backoff cancels the timer and prevents the next GET", async () => {
  const controller = new AbortController(); let calls = 0;
  const pending = fetchPetAsset(options(async () => { calls++; throw new TypeError("network failure"); },
    { signal: controller.signal, retryDelays: [300, 900] }));
  await new Promise(resolve => setTimeout(resolve, 10)); controller.abort();
  await assert.rejects(pending, error => error.name === "AbortError");
  await new Promise(resolve => setTimeout(resolve, 15)); assert.equal(calls, 1);
});

test("authorization loss cancels a pending retry without sending a new credential request", async () => {
  let allowed = true, calls = 0;
  await assert.rejects(fetchPetAsset(options(async () => {
    calls++; allowed = false; throw new TypeError("connection reset during authorization withdrawal");
  }, { canFetch: () => allowed })), error => error.name === "AbortError");
  assert.equal(calls, 1);
  await assert.rejects(fetchPetAsset(options(async () => { calls++; return imageResponse(); }, { canFetch: () => false })), error => error.name === "AbortError");
  assert.equal(calls, 1);
});

test("a stalled GET has a per-attempt timeout and ends after three attempts", async () => {
  let calls = 0;
  const fetch = (_url, settings) => new Promise((_resolve, reject) => {
    calls++;
    settings.signal.addEventListener("abort", () => reject(new DOMException("request aborted", "AbortError")), { once: true });
  });
  await assert.rejects(fetchPetAsset(options(fetch, { timeoutMs: 10 })), /timed out/);
  assert.equal(calls, MAX_ATTEMPTS);
});

test("the request deadline also covers a stalled image body after HTTP headers arrive", async () => {
  let calls = 0;
  const fetch = async (_url, settings) => {
    calls++;
    const stream = new ReadableStream({ start(controller) {
      settings.signal.addEventListener("abort", () => controller.error(new DOMException("body aborted", "AbortError")), { once: true });
    } });
    return new Response(stream, { headers: { "Content-Type": "image/png", "Content-Length": String(asset.bytes) } });
  };
  await assert.rejects(fetchPetAsset(options(fetch, { timeoutMs: 10 })), /timed out/);
  assert.equal(calls, MAX_ATTEMPTS);
});

test("a connection reset while reading image bytes retries the current image instead of returning a partial blob", async () => {
  let calls = 0;
  const result = await fetchPetAsset(options(async () => {
    if (++calls > 1) return imageResponse();
    const stream = new ReadableStream({ start(controller) { controller.error(new TypeError("image body connection reset")); } });
    return new Response(stream, { headers: { "Content-Type": "image/png", "Content-Length": String(asset.bytes) } });
  }));
  assert.equal(calls, 2); assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes);
});

test("parent cancellation aborts an active image request instead of retrying its AbortError", async () => {
  const controller = new AbortController(); let calls = 0, requestSignal;
  const pending = fetchPetAsset(options((_url, settings) => new Promise((_resolve, reject) => {
    calls++; requestSignal = settings.signal;
    settings.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
  }), { signal: controller.signal }));
  controller.abort();
  await assert.rejects(pending, error => error.name === "AbortError");
  assert.equal(requestSignal.aborted, true); assert.equal(calls, 1);
});

test("invalid image bodies are bounded and never retried as temporary network failures", async () => {
  for (const response of [new Response(bytes, { headers: { "Content-Type": "text/html" } }),
    new Response(new Uint8Array(4), { headers: { "Content-Type": "image/png" } }),
    new Response(bytes, { headers: { "Content-Type": "image/png", "Content-Length": String(MAX_ASSET_BYTES + 1) } })]) {
    let calls = 0;
    await assert.rejects(fetchPetAsset(options(async () => { calls++; return response; })), /Invalid pet image response|size limit/);
    assert.equal(calls, 1);
  }
});

test("credential URLs, endpoint queries and unknown image identities fail before any fetch", async () => {
  let calls = 0;
  const fetch = async () => { calls++; return imageResponse(); };
  for (const endpoint of ["ws://user:password@127.0.0.1:23339/api/v1/ws", "ws://127.0.0.1:23339/api/v1/ws?token=x", "file:///private/image.png"]) {
    await assert.rejects(fetchPetAsset(options(fetch, { endpoint })), /Invalid pet image endpoint/);
  }
  await assert.rejects(fetchPetAsset(options(fetch, { asset: { ...asset, id: "../private" } })), /Invalid pet image request/);
  assert.equal(calls, 0);
});
