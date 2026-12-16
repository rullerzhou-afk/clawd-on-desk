"use strict";

// Isolated native acceptance: real desktop renderer -> confirmed visual owner
// -> production WS/asset listener -> real browser image player. Private theme,
// preferences and credentials; no production hooks, paths or runtime writes.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { app, BrowserWindow, ipcMain, nativeImage } = require("electron");
const { createExternalSessionApi } = require("../../src/network/external-session-api");
const { createExternalApiClientStore } = require("../../src/network/external-api-token-store");
const { createSettingsController } = require("../../src/settings-controller");
const { createRendererConfigChannel } = require("../../src/renderer-config-channel");
const { createDisplayedVisualProjection } = require("../../src/displayed-visual-projection");

const root = path.resolve(__dirname, "../..");
const qa = process.env.CLAWD_EXTERNAL_API_QA_DIR;
assert.ok(qa && path.isAbsolute(qa));
const profile = path.join(qa, "profile");
fs.mkdirSync(profile, { recursive: true }); app.setPath("userData", profile);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, message, timeout = 6000) {
  const end = Date.now() + timeout;
  while (!await predicate()) { if (Date.now() >= end) throw new Error(message); await wait(25); }
}
async function browser(win, fn, ...args) {
  return win.webContents.executeJavaScript("(" + fn.toString() + ")(..." + JSON.stringify(args) + ")");
}

async function main() {
  await app.whenReady();
  const themeLoader = require("../../src/theme-loader"); themeLoader.init(path.join(root, "src"), profile);
  let theme = themeLoader.loadTheme("calico", { strict: true });
  const configChannel = createRendererConfigChannel({ ipcMain });
  const projection = createDisplayedVisualProjection();
  const settings = createSettingsController({ prefsPath: path.join(profile, "clawd-prefs.json") });
  const store = createExternalApiClientStore({ filePath: path.join(profile, "clients.json") });
  const issued = store.create({ name: "Native pet screen", scopes: ["state", "pet"] });
  fs.writeFileSync(path.join(qa, "private-client-token.json"), JSON.stringify({ token: issued.token }), { mode: 0o600 });
  const windows = [];
  const errors = [];
  function makeWindow(width, height, preload) {
    const win = new BrowserWindow({ show: false, width, height, useContentSize: true,
      webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true, ...(preload ? { preload } : {}) } });
    win.webContents.on("console-message", event => { if (event.level === "error") errors.push(event.message); });
    windows.push(win); return win;
  }
  const desktop = makeWindow(360, 360, path.join(root, "src/preload.js"));
  const screen = makeWindow(390, 700);
  const board = makeWindow(390, 700);
  ipcMain.on("pet-visual-settled", (event, payload) => {
    if (event.sender === desktop.webContents) projection.settle(payload);
  });
  const ctx = { lang: "en", get theme() { return theme; }, doNotDisturb: false, miniTransitioning: false,
    miniMode: false, mouseOverPet: false, idlePaused: false, forceEyeResend: false, eyePauseUntil: 0,
    mouseStillSince: Date.now(), miniSleepPeeked: false, playSound() {}, syncHitWin() {}, sendToHitWin() {},
    miniPeekIn() {}, miniPeekOut() {}, buildContextMenu() {}, buildTrayMenu() {}, pendingPermissions: [],
    resolvePermissionEntry() {}, dismissPermissionsForDnd() {}, focusTerminalWindow() {},
    focusHostPlatform: process.platform, getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    sendToRenderer(channel, state, file, options) {
      if (channel !== "state-change") return;
      projection.request({ themeId: theme._id, logicalState: state, displayState: state, file,
        source: "state", restartAnimation: options?.restartAnimation === true,
        deliver: payload => { desktop.webContents.send(channel, payload); return true; } });
    },
  };
  const state = require("../../src/state")(ctx);
  async function loadDesktop(nextTheme, targetState = "working") {
    state.cleanup(); theme = nextTheme; state.refreshTheme();
    projection.reset({ themeId: theme._id, logicalState: targetState });
    const config = themeLoader.createThemeContext(theme).getRendererConfig();
    // Effects/eye tracking remain desktop-only; the acceptance desktop uses
    // the production settings shape with them disabled for stable sampling.
    config.eyeTrackingStates = []; config.eyeTracking = { enabled: false, states: [] };
    config.idleDefaultVisual = theme.states.idle[0];
    configChannel.setPetConfig(config);
    await desktop.loadFile(path.join(root, "src/index.html"));
    state.applyState(targetState, theme.states[targetState]?.[0] || theme.states.idle[0]);
    await until(() => projection.getSnapshot().committed?.themeId === theme._id, "desktop visual did not commit");
  }
  let sourceReads = 0;
  const api = createExternalSessionApi({ clientStore: store, getSettings: () => settings.getSnapshot(),
    getSessionSnapshot: () => state.buildSessionSnapshot(), focusSession: () => false, listenPort: 0,
    getPetSource: () => { sourceReads++; return { theme, visual: projection.getSnapshot().committed,
      resolveAssetPath: file => themeLoader.createThemeContext(theme).resolveAssetPath(file) }; },
    subscribePetSource: listener => projection.subscribe(listener),
  });
  const report = { desktopRenderer: true, clientRenderer: true, providerTraffic: false, checks: {}, measurements: {}, screenshots: [] };
  try {
    await loadDesktop(theme);
    await settings.applyUpdate("externalApiEnabled", true);
    await api.reconcile(settings.getSnapshot());
    const port = api.getStatus().port;
    const base = "http://127.0.0.1:" + port;
    const assetRequests = [];
    screen.webContents.session.webRequest.onBeforeRequest({ urls: [base + "/api/v1/pet/assets/*"] }, (details, callback) => {
      assetRequests.push(details.url); callback({});
    });
    await screen.loadURL(base + "/api/v1/pet/");
    await board.loadURL(base + "/api/v1/example/");
    async function measure(name) {
      const before = process.cpuUsage(), start = process.hrtime.bigint();
      await wait(1200);
      const cpu = process.cpuUsage(before), seconds = Number(process.hrtime.bigint() - start) / 1e9;
      report.measurements[name] = { mainCpuPercent: (cpu.user + cpu.system) / (seconds * 10000),
        mainRssBytes: process.memoryUsage().rss, renderers: app.getAppMetrics().filter(item => item.type === "Tab").length,
        sourceReads, assetRequests: assetRequests.length, channel: api.getStatus().pet,
        appMetrics: app.getAppMetrics().map(item => ({ type: item.type, cpuPercent: item.cpu.percentCPUUsage, workingSetSize: item.memory.workingSetSize })),
      };
    }
    await measure("off"); assert.equal(sourceReads, 0); assert.equal(api.getStatus().pet.workerStarts, 0);
    await browser(board, token => {
      document.getElementById("token").value = token;
      document.getElementById("connection").requestSubmit(); return true;
    }, issued.token);
    await until(() => api.getStatus().clients === 1, "board did not connect");
    await settings.applyUpdate("externalApiPetEnabled", true); await api.reconcile(settings.getSnapshot());
    await measure("boardOnly"); assert.equal(sourceReads, 0); assert.equal(api.getStatus().pet.workerStarts, 0);
    report.checks.unusedDoesNotPrepareOrRender = true;
    const pageHidden = await browser(screen, () => document.hidden);
    assert.equal(pageHidden, false, "offscreen acceptance page must be visible to its player");
    await browser(screen, token => { document.getElementById("token").value = token; document.getElementById("connect-form").requestSubmit(); return true; }, issued.token);
    await until(() => browser(screen, () => document.getElementById("pet-stage").dataset.status === "ready"
      && document.querySelector("#pet-stage img")?.naturalWidth > 0), "pet image did not load", 10000);
    await measure("playing"); assert.equal(api.getStatus().pet.workerStarts, 1);
    assert.equal(report.measurements.off.renderers, report.measurements.playing.renderers, "feature created another renderer");
    report.checks.noExtraHostRenderer = true;
    async function screenshot(name) {
      const image = await screen.webContents.capturePage(); fs.writeFileSync(path.join(qa, name), image.toPNG()); report.screenshots.push(name); return image;
    }
    await screenshot("pet-calico-390.png");
    const a = await browser(screen, () => {
      const rect = document.getElementById("pet-stage").getBoundingClientRect();
      return { x: Math.ceil(rect.x), y: Math.ceil(rect.y), width: Math.floor(rect.width), height: Math.floor(rect.height) };
    });
    const frame1 = await screen.webContents.capturePage(a); await wait(400);
    const frame2 = await screen.webContents.capturePage(a);
    assert.notEqual(crypto.createHash("sha256").update(frame1.toBitmap()).digest("hex"), crypto.createHash("sha256").update(frame2.toBitmap()).digest("hex"), "APNG did not animate");
    report.checks.nativeApngAnimates = true;
    await browser(screen, () => { document.getElementById("pause").click(); return true; });
    await until(() => !api.getStatus().pet.active, "pause did not unsubscribe");
    assert.equal(api.getStatus().pet.cacheBytes, 0);
    const frozen1 = await screen.webContents.capturePage(a); await wait(400); const frozen2 = await screen.webContents.capturePage(a);
    assert.equal(crypto.createHash("sha256").update(frozen1.toBitmap()).digest("hex"), crypto.createHash("sha256").update(frozen2.toBitmap()).digest("hex"), "paused image kept animating");
    report.checks.pauseStopsAnimationAndHostWork = true;
    await browser(screen, () => { document.getElementById("pause").click(); return true; });
    await until(async () => api.getStatus().petSubscribers === 1 && await browser(screen, () => document.getElementById("pet-stage").dataset.status === "ready"
      && document.querySelector("#pet-stage img")?.naturalWidth > 0), "resume failed");
    const beforeAssetRequests = assetRequests.length;
    state.applyState("working", theme.states.working[0]); await wait(150);
    assert.equal(assetRequests.length, beforeAssetRequests);
    report.checks.repeatedStateDoesNotDownload = true;
    // Exercise the production visibility handler independently of macOS sleep:
    // offscreen Chromium always stays visible, so this signal is synthetic.
    await browser(screen, () => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
      document.dispatchEvent(new Event("visibilitychange")); return true;
    });
    await until(() => api.getStatus().petSubscribers === 0, "hidden screen kept subscription");
    assert.equal(await browser(screen, () => document.querySelectorAll("#pet-stage img, #pet-stage canvas").length), 0);
    assert.equal(api.getStatus().pet.cacheBytes, 0);
    await browser(screen, () => { delete document.hidden; document.dispatchEvent(new Event("visibilitychange")); return true; });
    await until(() => browser(screen, () => document.getElementById("pet-stage").dataset.status === "ready"
      && document.querySelector("#pet-stage img")?.naturalWidth > 0), "visible screen did not resume");
    report.checks.visibilityHandlerReleasesAndResumes = true;
    report.visibilityProof = "synthetic visibility signal through the production browser handler";
    await browser(screen, () => {
      window.dispatchEvent(new PageTransitionEvent("pagehide"));
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })); return true;
    });
    await until(() => browser(screen, () => globalThis.ClawdPetScreen.getStatus().connected
      && globalThis.ClawdPetScreen.getStatus().subscribed && document.getElementById("pet-stage").dataset.status === "ready"
      && document.querySelector("#pet-stage img")?.naturalWidth > 0), "page restore did not reconnect", 10000);
    report.checks.pageRestoreReauthenticates = true;
    report.pageRestoreProof = "synthetic page transition signal through the production browser handler";
    for (const size of [[240, 240], [900, 500]]) {
      screen.setContentSize(...size); await wait(150);
      const fits = await browser(screen, () => {
        const image = document.querySelector("#pet-stage img").getBoundingClientRect();
        const viewport = document.querySelector(".screen").getBoundingClientRect();
        return image.left >= viewport.left && image.right <= viewport.right && image.top >= viewport.top && image.bottom <= viewport.bottom;
      });
      assert.equal(fits, true, "full image clips at " + size.join("x"));
      await screenshot("pet-calico-" + size[0] + ".png");
    }
    report.checks.smallAndWideScreensKeepFullCanvas = true;
    screen.setContentSize(390, 700);
    // A real native theme reload changes the public epoch and selects the
    // existing state binding; the client fetches and displays sanitized SVG.
    await loadDesktop(themeLoader.loadTheme("clawd", { strict: true }));
    await until(() => browser(screen, () => document.getElementById("pet-stage").dataset.theme === "clawd"
      && document.getElementById("pet-stage").dataset.status === "ready"
      && document.querySelector("#pet-stage img")?.naturalWidth > 0), "SVG theme did not load", 10000);
    await screenshot("pet-clawd-svg.png"); report.checks.nativeSvgThemeSwitch = true;
    const firstCommit = projection.getSnapshot().committed;
    state.applyState("attention", theme.states.attention[0], { restartAnimation: true });
    await until(() => projection.getSnapshot().committed?.visualGeneration !== firstCommit.visualGeneration, "desktop one-shot did not commit");
    await until(() => browser(screen, () => document.getElementById("pet-stage").dataset.state === "attention"
      && document.getElementById("pet-stage").dataset.status === "ready"), "first one-shot did not load");
    const firstUrl = await browser(screen, () => document.querySelector("#pet-stage img").src);
    const beforeRestartRequests = assetRequests.length;
    const beforeRestartWorkers = api.getStatus().pet.workerStarts;
    state.applyState("attention", theme.states.attention[0], { restartAnimation: true });
    await until(() => browser(screen, old => document.getElementById("pet-stage").dataset.status === "ready"
      && document.querySelector("#pet-stage img").src !== old, firstUrl), "same-file one-shot did not restart");
    assert.equal(assetRequests.length, beforeRestartRequests); assert.equal(api.getStatus().pet.workerStarts, beforeRestartWorkers);
    report.checks.oneShotRestartsWithoutDownload = true;
    await browser(screen, () => {
      globalThis.__petOriginalCanvasContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = () => null;
      document.getElementById("pause").click(); return true;
    });
    await until(() => api.getStatus().petSubscribers === 0, "failed still capture kept host subscription");
    assert.equal(await browser(screen, () => document.querySelectorAll("#pet-stage img").length), 0,
      "failed still capture must not leave an animated image running");
    await browser(screen, () => {
      HTMLCanvasElement.prototype.getContext = globalThis.__petOriginalCanvasContext;
      delete globalThis.__petOriginalCanvasContext;
      document.getElementById("pause").click(); return true;
    });
    await until(() => browser(screen, () => document.getElementById("pet-stage").dataset.status === "ready"
      && document.querySelector("#pet-stage img")?.naturalWidth > 0), "capture-failure resume failed");
    report.checks.pauseCaptureFailureStillStopsAnimation = true;

    // Verified raster-wrapper case in a complete private external theme. The
    // two-color strip is synthetic test material, not a distributed theme.
    const stripDir = path.join(profile, "themes/qa-strip"); fs.mkdirSync(path.join(stripDir, "assets/strips"), { recursive: true });
    const pixels = Buffer.alloc(32 * 16 * 4);
    for (let y = 0; y < 16; y++) for (let x = 0; x < 32; x++) { const i = (y * 32 + x) * 4; pixels[i] = x < 16 ? 255 : 0; pixels[i + 1] = x < 16 ? 0 : 180; pixels[i + 3] = 255; }
    fs.writeFileSync(path.join(stripDir, "assets/strips/strip.png"), nativeImage.createFromBitmap(pixels, { width: 32, height: 16 }).toPNG());
    fs.writeFileSync(path.join(stripDir, "assets/strip.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><style>@keyframes frames{to{transform:translateX(-32px)}}.strip{animation:frames 1s steps(2,end) infinite}</style><image class="strip" href="strips/strip.png" width="32" height="16"/></svg>');
    const raw = JSON.parse(fs.readFileSync(path.join(root, "themes/calico/theme.json")));
    raw.name = "Strip acceptance"; raw.viewBox = { x: 0, y: 0, width: 16, height: 16 };
    for (const key of Object.keys(raw.states)) raw.states[key] = ["strip.svg"];
    raw.workingTiers = [{ minSessions: 1, file: "strip.svg" }]; raw.jugglingTiers = [{ minSessions: 1, file: "strip.svg" }];
    raw.eyeTracking = { enabled: false, states: [] }; raw.miniMode = { supported: false }; raw.reactions = {};
    raw.displayHintMap = {}; raw.idleAnimations = []; raw.sounds = {};
    delete raw.objectScale; delete raw.layout; delete raw.wideHitboxFiles; delete raw.sleepingHitboxFiles;
    fs.writeFileSync(path.join(stripDir, "theme.json"), JSON.stringify(raw));
    await loadDesktop(themeLoader.loadTheme("qa-strip", { strict: true }));
    await until(() => browser(screen, () => document.getElementById("pet-stage").dataset.theme === "qa-strip"
      && document.getElementById("pet-stage").dataset.status === "ready"
      && document.querySelector("#pet-stage img")?.naturalWidth > 0), "strip image did not load", 10000);
    const one = await screen.webContents.capturePage(); await wait(550); const two = await screen.webContents.capturePage();
    assert.notEqual(crypto.createHash("sha256").update(one.toBitmap()).digest("hex"), crypto.createHash("sha256").update(two.toBitmap()).digest("hex"), "inlined strip did not animate");
    await screenshot("pet-external-strip.png"); report.checks.selfContainedStripAnimates = true;
    report.checks.assetsNeverUseTokenUrls = assetRequests.every(url => !url.includes(issued.token) && !url.includes("?"));
    assert.ok(report.checks.assetsNeverUseTokenUrls);
    assert.equal(await browser(screen, () => document.getElementById("token").value), "");
    report.checks.credentialInputCleared = true;
    store.update({ id: issued.client.id, name: "Viewer", scopes: ["state"] });
    await until(() => browser(screen, () => !document.querySelector("#pet-stage img")
      && globalThis.ClawdPetScreen.getStatus().cachedBytes === 0), "revocation did not clear image cache");
    assert.equal(api.getStatus().pet.active, false); report.checks.revocationClearsClientAndHost = true;
    report.channel = api.getStatus().pet; report.assetRequests = assetRequests.length; report.errors = errors;
    assert.deepEqual(errors, []);
    report.status = "passed";
    fs.writeFileSync(path.join(qa, "electron-pet-smoke.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
  } finally {
    await api.cleanup(); projection.dispose(); state.cleanup(); settings.dispose();
    for (const win of windows) if (!win.isDestroyed()) win.destroy();
  }
}

main().then(() => app.quit()).catch(error => {
  console.error(error.stack || error); fs.writeFileSync(path.join(qa, "electron-pet-failure.txt"), String(error.stack || error)); app.exit(1);
});
