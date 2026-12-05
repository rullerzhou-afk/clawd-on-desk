"use strict";

// Manual smoke fixture: production Settings, state/permission owners and the
// API, with private preferences and ephemeral hook/control ports. No startup
// integration sync, runtime.json writes or production preference mutations.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const net = require("node:net");
const vm = require("node:vm");
const { once } = require("node:events");
const { app, BrowserWindow, ipcMain, shell, dialog, clipboard } = require("electron");
const src = path.resolve(__dirname, "../../src");
const { createPermissionIngressHarness, postPermission, waitUntil } = require("../helpers/permission-ingress-harness");
const { createExternalSessionApi } = require("../../src/network/external-session-api");
const { createExternalApiTokenStore } = require("../../src/network/external-api-token-store");
const { createSettingsController } = require("../../src/settings-controller");
const { registerSettingsIpc } = require("../../src/settings-ipc");
const createSettingsEffectRouter = require("../../src/settings-effect-router");

async function main() {
  const runDir = process.env.CLAWD_EXTERNAL_API_QA_DIR;
  assert.ok(runDir && path.isAbsolute(runDir));
  const profile = path.join(runDir, "profile"); fs.mkdirSync(profile, { recursive: true });
  app.setPath("userData", profile);
  await app.whenReady();
  const free = net.createServer(); free.listen(0, "127.0.0.1"); await once(free, "listening");
  const apiPort = free.address().port; await new Promise(resolve => free.close(resolve));
  const tokenPath = path.join(profile, "external-api-token.json");
  fs.writeFileSync(tokenPath, JSON.stringify({ version: 1, kind: "clawd.external-session-api", token: "e".repeat(64) }), { mode: 0o600 });
  const store = createExternalApiTokenStore({ filePath: tokenPath });
  let api;
  const settings = createSettingsController({ prefsPath: path.join(profile, "clawd-prefs.json"),
    injectedDeps: { rotateExternalApiToken: () => api.rotateToken() } });
  settings.applyUpdate("externalApiPort", apiPort);
  const themeLoader = require("../../src/theme-loader"); themeLoader.init(src);
  let harness;
  const stateCtx = { lang: "en", theme: themeLoader.loadTheme("clawd"), doNotDisturb: false, miniTransitioning: false,
    miniMode: false, mouseOverPet: false, idlePaused: false, forceEyeResend: false, eyePauseUntil: 0,
    mouseStillSince: Date.now(), miniSleepPeeked: false, playSound() {}, sendToRenderer() {}, syncHitWin() {},
    sendToHitWin() {}, miniPeekIn() {}, miniPeekOut() {}, buildContextMenu() {}, buildTrayMenu() {},
    pendingPermissions: [], resolvePermissionEntry() {}, dismissPermissionsForDnd() {}, focusTerminalWindow() {},
    focusHostPlatform: process.platform, getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    t: require("../../src/i18n").createTranslator(() => settings.get("lang")),
    broadcastSessionSnapshot: snapshot => api?.onSnapshot(snapshot),
  };
  const state = require("../../src/state")(stateCtx);
  harness = await createPermissionIngressHarness({ ctxOverrides: { sessions: state.sessions,
    getBubblePolicy: () => ({ enabled: false, autoCloseMs: 0 }),
    updateSession: (...args) => state.updateSession(...args),
    maybeStartRemoteApproval: entry => harness.permission.maybeStartRemoteApproval(entry),
  } });
  stateCtx.pendingPermissions = harness.permission.pendingPermissions;
  const focusLogs = [];
  const focusLog = message => { focusLogs.push(message); if (focusLogs.length > 100) focusLogs.shift(); };
  const focus = require("../../src/focus")({ focusLog });
  // Exercise the exact current Dashboard entrypoint without loading main.js's
  // startup writers. Dependencies are the production focus modules.
  const mainSource = fs.readFileSync(path.join(src, "main.js"), "utf8");
  const focusSource = mainSource.slice(mainSource.indexOf("function focusTerminalSession("), mainSource.indexOf("function hideDashboardSession("));
  const focusSession = vm.runInNewContext(focusSource + "\nfocusDashboardSession", {
    ...focus, ...require("../../src/session-focus"), ...require("../../src/session-focus-handoff"),
    sessions: state.sessions, process, shell, focusLog, publishDshFocus() {},
  });
  api = createExternalSessionApi({ tokenStore: store, getSettings: () => settings.getSnapshot(),
    getSessionSnapshot: () => state.buildSessionSnapshot(), permissionApi: harness.permission.externalApi,
    focusSession, isAgentEnabled: () => true });
  const settingsWindow = new BrowserWindow({ show: false, width: 1060, height: 940,
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true,
      preload: path.join(src, "preload-settings.js") } });
  const board = new BrowserWindow({ show: false, width: 390, height: 844,
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true } });
  settingsWindow.webContents.on("console-message", (event) => {
    if (event.level === "error" || event.level === "warning") console.error("Settings renderer: " + event.message);
  });
  ipcMain.handle("settings:getShortcutFailures", () => []);
  ipcMain.handle("doctor:run-checks", () => []);
  const ipc = registerSettingsIpc({ ipcMain, settingsController: settings, app, BrowserWindow, shell, dialog, clipboard,
    themeLoader, codexPetMain: { decorateThemeMetadata: value => value }, getSettingsWindow: () => settingsWindow,
    getActiveTheme: () => stateCtx.theme, getLang: () => settings.get("lang"),
    getAllAgents: require("../../agents/registry").getAllAgents,
    roamFenceSettings: {}, roamFencePicker: {}, settingsSizePreviewSession: {}, isValidSizePreviewKey: () => true,
    saveFeishuApproverByEmail: () => {}, getExternalSessionApi: () => api,
  });
  const effects = createSettingsEffectRouter({ settingsController: settings, BrowserWindow,
    enqueueExternalApiReconcile: snapshot => { void api.reconcile(snapshot); } }); effects.start();
  await settingsWindow.loadFile(path.join(src, "settings.html"));
  const run = (win, code) => win.webContents.executeJavaScript(code);
  await run(settingsWindow, "ClawdSettingsCore.runtime.permissionsSubtab = 'lan'; ClawdSettingsCore.ops.selectTab('permissions', {persist:false}); void 0;");

  async function click(win, expression) {
    const point = await run(win, "(() => { const e = " + expression + "; if (!e) throw new Error('Control missing'); const r = e.getBoundingClientRect(); e.scrollIntoView({block:'center'}); const b = e.getBoundingClientRect(); return {x:Math.round(b.left+b.width/2),y:Math.round(b.top+b.height/2)}; })()");
    win.webContents.sendInputEvent({ type: "mouseDown", button: "left", clickCount: 1, ...point });
    win.webContents.sendInputEvent({ type: "mouseUp", button: "left", clickCount: 1, ...point });
    await run(win, "new Promise(resolve => requestAnimationFrame(resolve))");
  }
  async function capture(win, name, width, height) {
    if (width) win.setContentSize(width, height);
    await run(win, "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    const file = path.join(runDir, name + ".png");
    fs.writeFileSync(file, (await win.webContents.capturePage()).toPNG());
    return file;
  }
  async function switchSetting(key, value) {
    await click(settingsWindow, "ClawdSettingsCore.state.mountedControls.generalSwitches.get(" + JSON.stringify(key) + ").element");
    await waitUntil(() => settings.get(key) === value, key + " did not commit");
  }
  let exerciseRunning = false;
  async function exercise() {
    if (exerciseRunning) throw new Error("Exercise already started"); exerciseRunning = true;
    await capture(settingsWindow, "settings-off");
    await switchSetting("externalApiEnabled", true);
    await waitUntil(() => api.getStatus().status === "running", "API did not start");
    await switchSetting("externalApiFocusEnabled", true);
    await switchSetting("externalApiApprovalEnabled", true);
    state.updateSession("qa-claude", "working", "PreToolUse", { agentId: "claude-code", sessionTitle: "Review the API interface", cwd: runDir });
    state.updateSession("qa-codebuddy-remote", "thinking", "UserPromptSubmit", { agentId: "codebuddy", host: "qa-remote-host", profileId: "qa-profile", sessionTitle: "Remote session preview" });
    await board.loadURL("http://127.0.0.1:" + apiPort + "/api/v1/example/");
    await run(board, "document.getElementById('token').value = " + JSON.stringify(store.ensure()) + "; void 0;");
    await click(board, "document.getElementById('connect')");
    await waitUntil(() => api.getStatus().clients === 1, "browser did not authenticate");
    const pending = postPermission(harness.port, { agent_id: "claude-code", session_id: "qa-claude",
      tool_name: "Bash", tool_input: { command: "echo fixture", description: "Run the isolated API smoke check" } });
    await waitUntil(() => harness.permission.externalApi.snapshot().length === 1, "approval not projected");
    await capture(board, "board-390", 390, 844);
    await capture(board, "board-320", 320, 844);
    await capture(board, "board-900", 900, 920);
    await click(board, "document.querySelector('#permissions button')");
    const response = await pending.response;
    assert.equal(JSON.parse(response.body).hookSpecificOutput.decision.behavior, "allow");
    await capture(settingsWindow, "settings-on");
    await click(settingsWindow, "Array.from(document.querySelectorAll('.external-api-channel-card button')).find(e => e.textContent.includes('Rotate token'))");
    await waitUntil(() => api.getStatus().clients === 0, "rotation did not close browser");
    await run(board, "document.getElementById('token').value = " + JSON.stringify(store.ensure()) + "; void 0;");
    await click(board, "document.getElementById('connect')");
    await waitUntil(() => api.getStatus().clients === 1, "browser did not reconnect");
    const result = { settingsToggles: true, browserAuthenticated: true, uiApprovalHttpBehavior: "allow",
      tokenRotation: true, reconnected: true, screenshots: ["settings-off.png", "settings-on.png", "board-320.png", "board-390.png", "board-900.png"] };
    fs.writeFileSync(path.join(runDir, "electron-smoke.json"), JSON.stringify(result, null, 2));
    return result;
  }

  const control = http.createServer((req, res) => {
    (async () => {
      const route = new URL(req.url, "http://localhost");
      if (route.pathname === "/exercise") return exercise();
      if (route.pathname === "/meta") return { pid: process.pid, apiPort, hookPort: harness.port,
        settings: api.getStatus(), sessions: state.buildSessionSnapshot().sessions.map(row => ({ id: row.id, agentId: row.agentId, title: row.displayTitle, focus: row.canFocus })),
        permissionCount: harness.permission.pendingPermissions.length, focusLogs };
      if (route.pathname === "/capture") return { path: await capture(route.searchParams.get("view") === "settings" ? settingsWindow : board, "latest-" + (route.searchParams.get("view") === "settings" ? "settings" : "board")) };
      if (route.pathname === "/focus-session") {
        const id = route.searchParams.get("id");
        const row = state.buildSessionSnapshot().sessions.find(row => row.id === id);
        assert.ok(row && row.canFocus, "live focusable session required");
        await click(board, "Array.from(document.querySelectorAll('#sessions .session')).find(e => e.querySelector('.session-title').textContent === " + JSON.stringify(row.displayTitle) + ").querySelector('button')");
        return { status: "browser-button-clicked", id, sourcePid: row.sourcePid };
      }
      if (route.pathname === "/quit") { setImmediate(async () => { await api.cleanup(); await harness.close(); state.cleanup(); effects.dispose(); ipc.dispose(); focus.clearMacFocusCooldownTimer(); settingsWindow.destroy(); board.destroy(); control.close(); app.quit(); }); return { status: "stopping" }; }
      return { error: "unknown control route" };
    })().then(result => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(result)); })
      .catch(error => { res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: error.message, stack: error.stack })); });
  });
  control.listen(0, "127.0.0.1"); await once(control, "listening");
  const info = { pid: process.pid, controlPort: control.address().port, hookPort: harness.port, apiPort, tokenPath };
  fs.writeFileSync(path.join(runDir, "fixture-info.json"), JSON.stringify(info, null, 2));
  console.log("External API Electron smoke fixture ready");
}
main().catch(error => { console.error(error); app.exit(1); });
