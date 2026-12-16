"use strict";

// Regression proof for the reviewed WS exception/CSP/image-recovery bugs.
// Two real, isolated listeners and the shipped browser page; visual input and
// one-shot network failures are controlled fixtures, not production sessions.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { once } = require("node:events");
const { app, BrowserWindow } = require("electron");
const { WebSocket } = require("ws");
const { createExternalSessionApi } = require("../../src/network/external-session-api");
const { createExternalApiClientStore } = require("../../src/network/external-api-token-store");
const { ExternalSessionClient } = require("../../src/network/external-session-client");

const repo = path.resolve(__dirname, "../..");
const qa = process.env.CLAWD_EXTERNAL_API_QA_DIR;
assert.ok(qa && path.isAbsolute(qa));
const profile = path.join(qa, "profile"); fs.mkdirSync(profile, { recursive: true }); app.setPath("userData", profile);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, message, timeout = 6000) {
  const deadline = Date.now() + timeout;
  while (!await predicate()) { if (Date.now() >= deadline) throw new Error(message); await wait(20); }
}
function browser(win, callback, ...args) {
  return win.webContents.executeJavaScript("(" + callback.toString() + ")(..." + JSON.stringify(args) + ")");
}

async function main() {
  await app.whenReady();
  const store = createExternalApiClientStore({ filePath: path.join(profile, "clients.json") });
  const issued = store.create({ name: "Pet regression screen", scopes: ["state", "pet"] });
  const readonly = store.create({ name: "Readonly depth probe", scopes: ["state"] });
  const theme = { ...require("../../themes/calico/theme.json"), _id: "calico", _builtin: true };
  const visual = { themeId: "calico", file: "calico-working-typing.apng", displayState: "working",
    logicalState: "working", source: "state", visualGeneration: 1 };
  const settings = { externalApiEnabled: true, externalApiPetEnabled: true };
  const listeners = new Set();
  let snapshot = { sessions: [], orderedIds: [] };
  const options = { clientStore: store, getSettings: () => settings, getSessionSnapshot: () => snapshot,
    focusSession: () => false, listenPort: 0,
    getPetSource: () => ({ theme, visual, resolveAssetPath: file => path.join(repo, "themes/calico/assets", file) }),
    subscribePetSource: listener => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  const pageHost = createExternalSessionApi(options), targetHost = createExternalSessionApi(options);
  const window = new BrowserWindow({ show: false, width: 390, height: 700,
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true } });
  const errors = [], requests = [], checks = {};
  window.webContents.on("console-message", event => { if (event.level === "error") errors.push(event.message); });
  let watcher, probe;
  try {
    await pageHost.reconcile(settings); await targetHost.reconcile(settings);
    const pageOrigin = "http://127.0.0.1:" + pageHost.getStatus().port;
    const targetOrigin = "http://127.0.0.1:" + targetHost.getStatus().port;
    const endpoint = targetOrigin.replace("http:", "ws:") + "/api/v1/ws";
    window.webContents.session.webRequest.onBeforeRequest({ urls: [pageOrigin + "/api/v1/pet/assets/*", targetOrigin + "/api/v1/pet/assets/*"] }, (request, callback) => {
      requests.push({ url: request.url, method: request.method }); callback({});
    });

    watcher = new ExternalSessionClient({ url: endpoint, token: readonly.token, WebSocket, reconnect: false });
    watcher.connect(); await until(() => watcher.data, "readonly watcher did not connect");
    probe = new WebSocket(endpoint); await once(probe, "open");
    const probeReady = new Promise(resolve => probe.on("message", bytes => {
      const message = JSON.parse(bytes.toString()); if (message.type === "snapshot") resolve(message.instanceId);
    }));
    probe.send(JSON.stringify({ version: 1, type: "authenticate", token: readonly.token }));
    const instanceId = await probeReady;
    const depth = 10000;
    const nested = '{"version":1,"type":"command","instanceId":' + JSON.stringify(instanceId)
      + ',"id":"depth_probe","name":"unknown","args":' + "[".repeat(depth) + "0" + "]".repeat(depth) + "}";
    const closed = once(probe, "close"); probe.send(nested);
    const [code, reason] = await closed;
    assert.equal(code, 1008); assert.match(reason.toString(), /nesting limit/);
    snapshot = { sessions: [{ id: "fixture-session", agentId: "claude-code", displayTitle: "Still running",
      state: "working", recentEvents: [] }], orderedIds: ["fixture-session"] };
    targetHost.onSnapshot();
    await until(() => watcher.data?.sessions[0]?.title === "Still running", "another client lost state updates");
    checks.deepReadonlyJsonContainedInNativeMain = true;

    async function connectPage(origin, mode = "none") {
      await window.loadURL(origin + "/api/v1/pet/");
      await until(() => targetHost.getStatus().petSubscribers === 0, "old page kept its pet subscription");
      await browser(window, (url, token, failureMode) => {
        globalThis.__assetAttempts = 0; globalThis.__assetMode = failureMode;
        const nativeFetch = globalThis.fetch;
        globalThis.fetch = function(...args) {
          if (String(args[0]).includes("/api/v1/pet/assets/")) {
            globalThis.__assetAttempts++;
            if (globalThis.__assetMode === "always" || (globalThis.__assetMode === "once" && globalThis.__assetAttempts === 1)) {
              return Promise.reject(new TypeError("synthetic temporary image network failure"));
            }
            if (globalThis.__assetMode === "503" && globalThis.__assetAttempts === 1) {
              return Promise.resolve(new Response(null, { status: 503, headers: { "Retry-After": "0" } }));
            }
          }
          return nativeFetch(...args);
        };
        document.getElementById("endpoint").value = url;
        document.getElementById("token").value = token;
        document.getElementById("connect-form").requestSubmit(); return true;
      }, endpoint, issued.token, mode);
    }
    const ready = () => until(() => browser(window, () => document.getElementById("pet-stage").dataset.status === "ready"
      && document.querySelector("#pet-stage img")?.naturalWidth > 0), "browser image did not settle", 10000);
    const attempts = () => browser(window, () => globalThis.__assetAttempts);
    const metrics = () => browser(window, () => ({ attempts: globalThis.__assetAttempts, ...ClawdPetScreen.getStatus() }));

    await connectPage(pageOrigin); await ready();
    assert.equal(await attempts(), 1);
    assert.ok(requests.some(request => request.url.startsWith(targetOrigin) && request.method === "GET"));
    assert.ok(requests.some(request => request.url.startsWith(targetOrigin) && request.method === "OPTIONS"));
    fs.writeFileSync(path.join(qa, "cross-origin-pet.png"), (await window.webContents.capturePage()).toPNG());
    checks.crossOriginWebSocketAndImage = true;

    await connectPage(targetOrigin, "once"); await ready();
    const transient = await metrics(); assert.equal(transient.attempts, 2); assert.equal(transient.hasImage, true);
    checks.oneFailedGetAutomaticallyRecovers = true;
    fs.writeFileSync(path.join(qa, "recovered-pet.png"), (await window.webContents.capturePage()).toPNG());
    await connectPage(targetOrigin, "503"); await ready();
    assert.equal(await attempts(), 2); checks.temporaryHttpFailureAutomaticallyRecovers = true;

    await connectPage(targetOrigin, "once"); await until(async () => await attempts() === 1, "superseded image probe missing");
    visual.file = "calico-working-building.apng"; visual.visualGeneration++;
    for (const listener of listeners) listener();
    await ready(); await wait(400);
    assert.equal(await attempts(), 2, "superseded image retried after its visual changed");
    const displayedAsset = await browser(window, () => document.getElementById("pet-stage").dataset.assetId);
    const lastGet = requests.filter(request => request.method === "GET").at(-1);
    assert.ok(lastGet.url.endsWith(displayedAsset));
    checks.newVisualCancelsOldImageRetry = true;

    await connectPage(targetOrigin, "always");
    await until(() => browser(window, () => globalThis.__assetAttempts === 3
      && document.getElementById("status").textContent.match(/不可用|unavailable/)), "persistent failure did not stop");
    await wait(350); assert.equal(await attempts(), 3); checks.persistentFailureStopsAtThreeGets = true;

    await connectPage(targetOrigin, "always"); await until(async () => await attempts() === 1, "pause probe missing");
    await browser(window, () => { document.getElementById("pause").click(); return true; });
    await until(() => targetHost.getStatus().petSubscribers === 0, "paused retry retained subscription");
    await wait(450); assert.equal(await attempts(), 1); checks.pauseCancelsRetry = true;

    await connectPage(targetOrigin, "always"); await until(async () => await attempts() === 1, "visibility probe missing");
    await browser(window, () => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
      document.dispatchEvent(new Event("visibilitychange")); return true;
    });
    await until(() => targetHost.getStatus().petSubscribers === 0, "hidden retry retained subscription");
    await wait(450); assert.equal(await attempts(), 1); checks.hiddenPageCancelsRetry = true;
    await browser(window, () => { globalThis.__assetMode = "none"; delete document.hidden; document.dispatchEvent(new Event("visibilitychange")); return true; });
    await ready(); assert.equal(await attempts(), 2); checks.visiblePageGetsCurrentImage = true;

    await connectPage(targetOrigin, "always"); await until(async () => await attempts() === 1, "revocation probe missing");
    store.update({ id: issued.client.id, name: "Viewer only", scopes: ["state"] });
    await until(() => targetHost.getStatus().petSubscribers === 0, "withdrawn permission retained subscription");
    await wait(450); assert.equal(await attempts(), 1);
    const revoked = await metrics(); assert.equal(revoked.cachedBytes, 0); assert.equal(revoked.hasImage, false);
    checks.permissionWithdrawalCancelsRetry = true;
    assert.deepEqual(errors, []);
    const report = { status: "passed", checks, transient, revoked, requests,
      networkProof: "synthetic per-request failure through the production browser downloader, real subsequent HTTP/image playback",
      visualProof: "synthetic confirmed visual descriptor with unchanged production Calico asset",
      visibilityProof: "synthetic visibility event through the production browser lifecycle handler",
      screenshot: ["cross-origin-pet.png", "recovered-pet.png"], mainProcessUncaughtErrors: 0 };
    fs.writeFileSync(path.join(qa, "review-fixes-smoke.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
  } finally {
    watcher?.close(); probe?.terminate();
    window.destroy(); await pageHost.cleanup(); await targetHost.cleanup();
  }
}

main().then(() => app.quit()).catch(error => {
  console.error(error.stack || error); fs.writeFileSync(path.join(qa, "review-fixes-failure.txt"), String(error.stack || error)); app.exit(1);
});
