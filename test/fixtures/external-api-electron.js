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
const { createExternalApiClientStore } = require("../../src/network/external-api-token-store");
const { createSettingsController } = require("../../src/settings-controller");
const { registerSettingsIpc } = require("../../src/settings-ipc");
const createSettingsEffectRouter = require("../../src/settings-effect-router");
const { createSessionAutomationStore } = require("../../src/session-automation-store");
const { createSessionAutomationCoordinator } = require("../../src/session-automation-coordinator");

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
  const store = createExternalApiClientStore({ filePath: tokenPath, legacyScopes: () => ["state"] });
  let api, copiedToken, automationStore, automationCoordinator;
  let desktopPermissionsEnabled = false;
  const clientTokenPath = path.join(runDir, "private-client-token.json");
  const settings = createSettingsController({ prefsPath: path.join(profile, "clawd-prefs.json"),
    injectedDeps: { createExternalApiClient: payload => api.createClient(payload), updateExternalApiClient: payload => api.updateClient(payload),
      rotateExternalApiClientToken: payload => api.rotateClientToken(payload), revokeExternalApiClient: payload => api.revokeClient(payload) } });
  settings.applyUpdate("externalApiPort", apiPort);
  const themeLoader = require("../../src/theme-loader"); themeLoader.init(src);
  let harness, focusRuntime;
  const stateCtx = { lang: "en", theme: themeLoader.loadTheme("clawd"), doNotDisturb: false, miniTransitioning: false,
    miniMode: false, mouseOverPet: false, idlePaused: false, forceEyeResend: false, eyePauseUntil: 0,
    mouseStillSince: Date.now(), miniSleepPeeked: false, playSound() {}, sendToRenderer() {}, syncHitWin() {},
    sendToHitWin() {}, miniPeekIn() {}, miniPeekOut() {}, buildContextMenu() {}, buildTrayMenu() {},
    pendingPermissions: [], resolvePermissionEntry() {}, dismissPermissionsForDnd() {}, focusTerminalWindow() {},
    focusHostPlatform: process.platform, getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    getSessionFocusAvailability: entry => focusRuntime?.getAvailability(entry) || null,
    onSessionDeleted: id => focusRuntime?.forget(id),
    t: require("../../src/i18n").createTranslator(() => settings.get("lang")),
    broadcastSessionSnapshot: () => api?.onSnapshot(getSnapshot()),
    getSessionAutomationRecords: () => automationStore?.list() || [],
    getPermissionAutomationMode: () => "off",
    onSessionAutomationLifecycleEnd: payload => {
      focusRuntime?.forget(payload.sessionId);
      automationCoordinator?.onSessionLifecycleEnd(payload);
    },
  };
  const state = require("../../src/state")(stateCtx);
  function getSnapshot() {
    const snapshot = state.buildSessionSnapshot();
    // This named fixture row only illustrates the presentation fields; native
    // session/approval checks below still use the real runtime owners.
    for (const row of snapshot.sessions) if (row.id === "qa-codex") {
      Object.assign(row, { activeSubagentCount: 2, pendingAttention: true, effectiveState: "notification" });
    }
    return snapshot;
  }
  automationStore = createSessionAutomationStore({ onChange: changes => {
    harness?.permission.externalApi.handleSessionAutomationChanges(changes); state.emitSessionSnapshot({ force: true });
  } });
  harness = await createPermissionIngressHarness({ render: entry => automationCoordinator?.getRecordForEntry(entry)?.mode === "auto-tools", ctxOverrides: { sessions: state.sessions,
    STATE_SVGS: state.STATE_SVGS,
    setState: (...args) => state.setState(...args),
    getBubblePolicy: () => ({ enabled: desktopPermissionsEnabled, autoCloseMs: 0 }),
    updateSession: (...args) => state.updateSession(...args),
    maybeStartRemoteApproval: entry => harness.permission.maybeStartRemoteApproval(entry),
    getEffectivePermissionAutomationMode: (entry, config) => automationCoordinator?.getEffectiveMode(entry, config) || "off",
    hasSessionAutomationOverride: entry => !!automationCoordinator?.getRecordForEntry(entry),
    canOfferSessionTrust: entry => automationCoordinator?.canOfferSessionTrust(entry) || false,
    getExternalSessionTrustRecord: entry => automationCoordinator?.getRecordForEntry(entry) || null,
    grantExternalSessionTrust: (entry, proof) => automationCoordinator.applyExternallyConfirmedEntryTrust(entry, proof),
    revokeExternalSessionTrust: grantId => automationCoordinator.revokeRemoteGrant({ grantId }),
  } });
  automationCoordinator = createSessionAutomationCoordinator({ store: automationStore, getSession: id => state.sessions.get(id),
    listPending: () => harness.permission.pendingPermissions, getGlobalMode: () => "off",
    canAutoResolvePendingPermission: harness.permission.canAutoResolvePendingPermission,
    resolvePermissionEntry: harness.permission.resolvePermissionEntry,
    beginConfirmation: harness.permission.beginSessionTrustConfirmation,
    endConfirmation: harness.permission.endSessionTrustConfirmation, restoreBubble() {},
  });
  stateCtx.pendingPermissions = harness.permission.pendingPermissions;
  stateCtx.resolvePermissionEntry = harness.permission.resolvePermissionEntry;
  const focusLogs = [];
  const focusLog = message => { focusLogs.push(message); if (focusLogs.length > 100) focusLogs.shift(); };
  const focus = require("../../src/focus")({ focusLog });
  // Newer Dashboard builds verify terminal and remote IDE availability through
  // a live owner. Use its actual inspectors for both snapshots and clicks.
  const runtimePath = path.join(src, "session-focus-runtime.js");
  if (fs.existsSync(runtimePath)) {
    focusRuntime = require(runtimePath).createSessionFocusRuntime({
      getSessions: () => state.sessions,
      inspectTerminals: focus.inspectTerminalFocusAvailability,
      findRunningCodeBuddyApp: process.platform === "win32" ? focus.findRunningCodeBuddyWindowsApp : focus.findRunningCodeBuddyMacApp,
      onChange: () => state.emitSessionSnapshot(),
    });
    focusRuntime.start();
    app.once("before-quit", () => focusRuntime.dispose());
  }
  // Exercise the exact current Dashboard entrypoint without loading main.js's
  // startup writers. Dependencies are the production focus modules.
  const mainSource = fs.readFileSync(path.join(src, "main.js"), "utf8");
  const focusSource = mainSource.slice(mainSource.indexOf("function focusTerminalSession("), mainSource.indexOf("function hideDashboardSession("));
  const focusSession = vm.runInNewContext(focusSource + "\nfocusDashboardSession", {
    ...focus, ...require("../../src/session-focus"), ...require("../../src/session-focus-handoff"),
    sessions: state.sessions, _sessionFocusRuntime: focusRuntime, process, shell, focusLog, publishDshFocus() {},
  });
  api = createExternalSessionApi({ clientStore: store, copyToken: token => { copiedToken = token; }, getSettings: () => settings.getSnapshot(),
    getSessionSnapshot: getSnapshot, permissionApi: harness.permission.externalApi,
    focusSession, isAgentEnabled: () => true });
  const settingsWindow = new BrowserWindow({ show: false, width: 1060, height: 940,
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true,
      preload: path.join(src, "preload-settings.js") } });
  const board = new BrowserWindow({ show: false, width: 390, height: 844,
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true } });
  const readonlyBoard = new BrowserWindow({ show: false, width: 390, height: 844,
    webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true } });
  for (const window of [board, readonlyBoard]) window.webContents.on("console-message", event => {
    if (event.level === "error") console.error("Board renderer: " + event.message);
  });
  settingsWindow.webContents.on("console-message", (event) => {
    if (event.level === "error" || event.level === "warning") console.error("Settings renderer: " + event.message);
  });
  ipcMain.handle("settings:getShortcutFailures", () => []);
  ipcMain.handle("doctor:run-checks", () => []);
  const ipc = registerSettingsIpc({ ipcMain, settingsController: settings, app, BrowserWindow, shell, dialog, clipboard,
    companions: { snapshot: () => ({ enabled: false, pets: [], assignments: {} }) },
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
    // Offscreen windows can drop input sent before the first compositor frame.
    // Wait until the scrolled target is hit-testable before dispatching events.
    const point = await run(win, "(async () => { const e = " + expression + "; if (!e) throw new Error('Control missing'); e.scrollIntoView({block:'center',behavior:'instant'}); await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); const b = e.getBoundingClientRect(); return {x:Math.round(b.left+b.width/2),y:Math.round(b.top+b.height/2)}; })()");
    win.webContents.sendInputEvent({ type: "mouseMove", ...point });
    win.webContents.sendInputEvent({ type: "mouseDown", button: "left", clickCount: 1, ...point });
    win.webContents.sendInputEvent({ type: "mouseUp", button: "left", clickCount: 1, ...point });
    await run(win, "new Promise(resolve => requestAnimationFrame(resolve))");
  }
  async function capture(win, name, width, height) {
    if (width) win.setContentSize(width, height);
    const file = path.join(runDir, name + ".png");
    // Resizing an offscreen window can leave its previous GPU surface stale.
    // Only the screenshot may retry, never the click or its command.
    for (let attempt = 0; ; attempt++) {
      await run(win, "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
      try {
        fs.writeFileSync(file, (await win.webContents.capturePage()).toPNG());
        break;
      } catch (error) {
        if (error.message !== "UnknownVizError" || attempt >= 2) throw error;
        win.webContents.invalidate();
      }
    }
    return file;
  }
  // Hold a command before send while an unrelated, real WS update rebuilds the
  // card. Release it through the real client, or simulate a validation failure.
  let actionNumber = 0;
  async function clickDuringUpdate(expression, group = "#permissions", reject = false) {
    await run(board, `(() => {
      const proto = ClawdExternalSessionClient.ExternalSessionClient.prototype;
      const send = proto.command;
      window.actionCalls = 0;
      proto.command = function(...args) {
        if (++window.actionCalls > 1) return Promise.resolve({ status: 'busy' });
        return new Promise(resolve => {
          window.releaseAction = reject => {
            proto.command = send;
            delete window.releaseAction;
            resolve(reject ? { status: 'invalid' } : send.apply(this, args));
          };
        });
      };
    })()`);
    await click(board, expression);
    assert.equal(await run(board, "window.actionCalls"), 1, expression);
    const model = "while-submitting-" + ++actionNumber;
    state.updateSessionMetadata("qa-codex", { expectedAgentId: "codex", model });
    await waitPage(board, "document.querySelector('[data-session-id=qa-codex]')?.textContent.includes('" + model + "')", "unrelated update missing");
    const controls = await run(board, "Array.from(document.querySelectorAll('" + group + " button'), b => b.disabled)");
    assert.ok(controls.length && controls.every(Boolean), expression + " unlocked during an unrelated update");
    await run(board, "(" + expression + ").click(); void 0;");
    assert.equal(await run(board, "window.actionCalls"), 1, "duplicate command before receipt");
    await run(board, "window.releaseAction(" + reject + "); void 0;");
    if (reject) await waitPage(board, "!(" + expression + ").disabled", "explicit rejection did not restore the action");
  }
  async function switchSetting(key, value) {
    await click(settingsWindow, "ClawdSettingsCore.state.mountedControls.generalSwitches.get(" + JSON.stringify(key) + ").element");
    await waitUntil(() => settings.get(key) === value, key + " did not commit");
  }
  async function waitPage(win, code, message) {
    const deadline = Date.now() + 5000;
    while (!(await run(win, "Boolean(" + code + ")"))) {
      if (Date.now() > deadline) throw new Error(message);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  async function addClient(name, focusGranted, approvalGranted, extraScopes = []) {
    await run(settingsWindow, "document.querySelector('.external-api-client-form input[name=clientName]').value = " + JSON.stringify(name) + "; void 0;");
    if (focusGranted) await click(settingsWindow, "document.querySelector('.external-api-client-form input[name=focus]')");
    if (approvalGranted) await click(settingsWindow, "document.querySelector('.external-api-client-form input[name=approve]')");
    for (const scope of extraScopes) await click(settingsWindow, "document.querySelector('.external-api-client-form input[name=" + scope + "]')");
    await click(settingsWindow, "document.querySelector('.external-api-client-form button[type=submit]')");
    await waitUntil(() => store.list().some(client => client.name === name), "client creation missing");
    await waitPage(settingsWindow, "document.querySelector('.external-api-client-form input[name=clientName]').value === ''", "client editor did not reset");
    return { client: store.list().find(client => client.name === name), token: copiedToken };
  }
  async function connectBoard(win, token) {
    await win.loadURL("http://127.0.0.1:" + apiPort + "/api/v1/example/");
    await run(win, "(() => { const prototype = ClawdExternalSessionClient.ExternalSessionClient.prototype; const receive = prototype.receive; prototype.receive = function(message) { try { return receive.call(this, message); } catch(error) { console.error(error.stack); throw error; } }; })();");
    await run(win, "document.getElementById('token').value = " + JSON.stringify(token) + "; void 0;");
    await click(win, "document.getElementById('connect')");
    await waitPage(win, "document.getElementById('status').textContent === 'Connected'", "browser did not authenticate");
  }
  async function editClient(client, name, focusGranted, approvalGranted, cancel = false, extraScopes = []) {
    const selector = "document.querySelector('[data-client-id=" + JSON.stringify(client.id) + "]')";
    await waitPage(settingsWindow, selector, "client row missing");
    await click(settingsWindow, selector + ".querySelectorAll('button')[0]");
    await waitPage(settingsWindow, "getComputedStyle(document.querySelector('.external-api-client-form-actions button:not([type=submit])')).display !== 'none'", "cancel button hidden while editing");
    await run(settingsWindow, "document.querySelector('.external-api-client-form input[name=clientName]').value = " + JSON.stringify(name) + "; void 0;");
    for (const [scope, granted] of [["focus", focusGranted], ["approve", approvalGranted],
      ...["answer", "plan", "trust", "pet"].map(scope => [scope, extraScopes.includes(scope)])]) {
      const target = "document.querySelector('.external-api-client-form input[name=" + scope + "]')";
      if ((await run(settingsWindow, target + ".checked")) !== granted) await click(settingsWindow, target);
    }
    await click(settingsWindow, "document.querySelector('.external-api-client-form-actions button" + (cancel ? ":not([type=submit])" : "[type=submit]") + "')");
    await waitPage(settingsWindow, "document.querySelector('.external-api-client-form input[name=clientName]').value === ''", "editor did not reset");
    assert.equal(await run(settingsWindow, "document.querySelector('.external-api-client-form input[name=focus]').checked"), false);
    assert.equal(await run(settingsWindow, "document.querySelector('.external-api-client-form input[name=approve]').checked"), false);
    if (!cancel) {
      const saved = store.list().find(record => record.id === client.id);
      assert.equal(saved.name, name);
      assert.deepEqual(saved.scopes, ["state", ...(focusGranted ? ["focus"] : []), ...(approvalGranted ? ["approve"] : []), ...extraScopes]);
    }
  }
  let exerciseRunning = false;
  async function exercisePetSettings() {
    await settings.applyUpdate("lang", "zh");
    if (settings.get("externalApiEnabled") !== true) await switchSetting("externalApiEnabled", true);
    if (settings.get("externalApiPetEnabled") !== true) await switchSetting("externalApiPetEnabled", true);
    const issued = await addClient("Small screen pet", false, false, ["pet"]);
    assert.deepEqual(issued.client.scopes, ["state", "pet"]);
    await run(settingsWindow, "ClawdSettingsCore.runtime.permissionsSubtab = 'lan'; ClawdSettingsCore.ops.selectTab('permissions', {persist:false}); true;");
    await waitPage(settingsWindow, "document.querySelector('.external-api-client-form input[name=pet]')", "pet scope checkbox missing");
    await capture(settingsWindow, "settings-pet-zh");
    assert.ok(await run(settingsWindow, "document.querySelector('.external-api-channel-card').textContent.includes('显示桌宠')"));
    await editClient(issued.client, "Small screen pet", false, false, false, []);
    assert.deepEqual(store.list().find(client => client.id === issued.client.id).scopes, ["state"]);
    return { petSwitch: true, independentPetScope: true, scopeWithdrawal: true, actualSettingsRenderer: true, screenshot: "settings-pet-zh.png" };
  }
  async function exercise() {
    if (exerciseRunning) throw new Error("Exercise already started"); exerciseRunning = true;
    await capture(settingsWindow, "settings-off");
    await switchSetting("externalApiEnabled", true);
    await waitUntil(() => api.getStatus().status === "running", "API did not start");
    await switchSetting("externalApiFocusEnabled", true);
    await switchSetting("externalApiApprovalEnabled", true);
    state.updateSession("qa-claude", "working", "PreToolUse", { agentId: "claude-code", sessionTitle: "Review the API interface", cwd: runDir });
    state.updateSession("qa-codebuddy-remote", "thinking", "UserPromptSubmit", { agentId: "codebuddy", host: "qa-remote-host", profileId: "qa-profile", sessionTitle: "Remote session preview" });
    state.updateSession("qa-codex", "thinking", "UserPromptSubmit", { agentId: "codex", sessionTitle: "Plan the API update", cwd: runDir,
      turnId: "qa-plan-turn" });
    for (const event of ["PreToolUse", "PostToolUse"]) state.updateSession("qa-codex", "working", event, { agentId: "codex", turnId: "qa-plan-turn" });
    state.updateSessionMetadata("qa-codex", { expectedAgentId: "codex", planProgress: { completed: 2, total: 5 },
      planProgressTurnId: "qa-plan-turn", planProgressSource: "codex-official" });
    const controlClient = await addClient("Desktop controls", true, true);
    const readonlyClient = await addClient("Read-only display", false, false);
    assert.deepEqual(store.list().find(client => client.origin === "legacy").scopes, ["state"]);
    await connectBoard(board, controlClient.token);
    await connectBoard(readonlyBoard, readonlyClient.token);
    assert.equal(api.getStatus().clients, 2);
    await waitPage(board, "document.querySelector('.plan-progress') && document.querySelector('.session').textContent.includes('active subagents')", "Dashboard metadata did not render");
    await waitPage(settingsWindow, "getComputedStyle(document.querySelector('.external-api-client-form-actions button:not([type=submit])')).display === 'none'", "edit cancel button is visible before editing");
    const pending = postPermission(harness.port, { agent_id: "claude-code", session_id: "qa-claude",
      tool_name: "Bash", tool_input: { command: "echo fixture", description: "Run the isolated API smoke check" } });
    await waitUntil(() => harness.permission.externalApi.snapshot().length === 1, "approval not projected");
    await waitPage(board, "document.querySelector('#permissions button')", "approval button missing");
    assert.equal(await run(readonlyBoard, "document.querySelector('#permissions button') === null"), true);
    assert.equal(await run(readonlyBoard, "document.querySelector('#permissions').textContent.includes('Run the isolated API smoke check')"), false);
    await capture(board, "board-390", 390, 844);
    await capture(board, "board-320", 320, 844);
    await capture(board, "board-900", 900, 920);
    await capture(readonlyBoard, "board-readonly", 390, 844);
    await clickDuringUpdate("document.querySelector('#permissions button')", "#permissions", true);
    assert.equal(pending.settled, false);
    await clickDuringUpdate("document.querySelector('#permissions button')");
    const response = await pending.response;
    assert.equal(JSON.parse(response.body).hookSpecificOutput.decision.behavior, "allow");
    await waitPage(board, "!document.querySelector('#permissions button') && document.getElementById('feedback').textContent === 'Decision sent.'", "receipt missing after card withdrawal");
    await editClient(readonlyClient.client, "Scoped display", true, false);
    await waitPage(readonlyBoard, "document.getElementById('client-info').textContent.includes('Scoped display') && document.getElementById('client-info').textContent.includes('Open sessions')", "live grants not updated");
    assert.equal(store.authenticate(readonlyClient.token).client.name, "Scoped display");
    assert.equal(api.getStatus().clients, 2);
    await editClient(readonlyClient.client, "Discarded edit", true, true, true);
    assert.equal(store.authenticate(readonlyClient.token).client.name, "Scoped display");
    assert.deepEqual(store.authenticate(readonlyClient.token).client.scopes, ["state", "focus"]);
    await editClient(controlClient.client, "Desktop controls", false, false);
    await waitPage(board, "!document.getElementById('client-info').textContent.includes('Approve tools')", "live approval withdrawal not rendered");
    assert.equal(api.getStatus().clients, 2);
    await editClient(controlClient.client, "Desktop controls", true, true);
    await waitPage(board, "document.getElementById('client-info').textContent.includes('Approve tools')", "restored grant not rendered");
    const reopened = createExternalApiClientStore({ filePath: tokenPath });
    assert.deepEqual(reopened.authenticate(controlClient.token).client.scopes, ["state", "focus", "approve"]);
    await capture(settingsWindow, "settings-on", 1060, 1180);
    const controlSelector = "document.querySelector('[data-client-id=" + JSON.stringify(controlClient.client.id) + "]')";
    await waitPage(settingsWindow, controlSelector, "control client row missing");
    await click(settingsWindow, controlSelector + ".querySelectorAll('button')[1]");
    await waitUntil(() => api.getStatus().clients === 1, "rotation did not target only control client");
    assert.equal(await run(readonlyBoard, "document.getElementById('status').textContent"), "Connected");
    await run(board, "document.getElementById('token').value = " + JSON.stringify(copiedToken) + "; void 0;");
    await click(board, "document.getElementById('connect')");
    await waitUntil(() => api.getStatus().clients === 2, "browser did not reconnect");
    fs.writeFileSync(clientTokenPath, JSON.stringify({ token: copiedToken }), { mode: 0o600 });
    const readonlySelector = "document.querySelector('[data-client-id=" + JSON.stringify(readonlyClient.client.id) + "]')";
    await waitPage(settingsWindow, readonlySelector, "readonly client row missing");
    await click(settingsWindow, readonlySelector + ".querySelectorAll('button')[2]");
    await click(settingsWindow, "Array.from(document.querySelectorAll('.settings-confirm-actions button')).find(button => button.textContent === 'Cancel')");
    assert.equal(api.getStatus().clients, 2);
    assert.ok(store.authenticate(readonlyClient.token));
    await click(settingsWindow, readonlySelector + ".querySelectorAll('button')[2]");
    await click(settingsWindow, "document.querySelector('.settings-confirm-danger')");
    await waitUntil(() => api.getStatus().clients === 1, "revocation did not close readonly client");
    assert.equal(await run(board, "document.getElementById('status').textContent"), "Connected");
    assert.equal(store.authenticate(readonlyClient.token), null);
    assert.ok(!fs.readFileSync(tokenPath, "utf8").includes(copiedToken));
    await settings.applyUpdate("lang", "zh");
    await waitPage(settingsWindow, "document.querySelector('.external-api-clients')?.textContent.includes('已授权客户端')", "Chinese client settings missing");
    await waitPage(settingsWindow, "document.querySelector('#toastStack').children.length === 0", "transient toasts still cover settings");
    await capture(settingsWindow, "settings-clients-zh", 1060, 1180);
    const result = { settingsToggles: true, browserAuthenticated: true, uiApprovalHttpBehavior: "allow",
      independentClients: true, readonlyProjection: true, targetRotation: true, targetRevocation: true, legacyGrantsPreserved: true,
      dashboardMetadata: true, liveGrantEdits: true, editingCancel: true, revocationCancel: true, savedGrantsReopened: true,
      hashedCredentials: true, tokenRotation: true, reconnected: true,
      screenshots: ["settings-off.png", "settings-on.png", "settings-clients-zh.png", "board-320.png", "board-390.png", "board-900.png", "board-readonly.png"] };
    fs.writeFileSync(path.join(runDir, "electron-smoke.json"), JSON.stringify(result, null, 2));
    return result;
  }

  async function exerciseInteractions() {
    const controlClient = store.list().find(client => client.name === "Desktop controls");
    assert.ok(controlClient, "run /exercise first");
    const token = JSON.parse(fs.readFileSync(clientTokenPath, "utf8")).token;
    await settings.applyUpdate("lang", "en");
    await waitPage(settingsWindow, "document.querySelector('.external-api-clients')?.textContent.includes('Authorized clients')", "English Settings not ready");
    for (const key of ["externalApiAnswerEnabled", "externalApiPlanReviewEnabled", "externalApiSessionTrustEnabled"]) await switchSetting(key, true);
    // The old token is unchanged. New scopes only follow an explicit edit.
    await editClient(controlClient, "Desktop controls", true, true, false, ["answer", "plan", "trust"]);
    await waitPage(board, "document.getElementById('client-info').textContent.includes('Answer questions')", "new scopes not active");
    assert.ok(store.authenticate(token));
    const observer = await addClient("Interaction observer", false, false);
    await connectBoard(readonlyBoard, observer.token);
    const input = { questions: [
      { header: "Language", question: "Which language should the UI use?", multiSelect: false,
        options: [{ label: "中文", description: "Chinese" }, { label: "English", description: "English" }] },
      { header: "Checks", question: "Which checks should run?", multiSelect: true,
        options: [{ label: "Unit", description: "Logic checks" }, { label: "UI", description: "Browser checks" }] },
    ] };
    const pending = postPermission(harness.port, { agent_id: "claude-code", session_id: "qa-question", tool_name: "AskUserQuestion", tool_input: input });
    await waitPage(board, "document.querySelector('.answer-form')", "question form missing");
    await click(board, "document.querySelector('.answer-question input[type=radio][value=\"0\"]')");
    await click(board, "document.querySelector('.answer-question input[type=checkbox][value=\"0\"]')");
    await click(board, "document.querySelector('.answer-question input[type=checkbox][value=\"1\"]')");
    await run(board, "(() => { const field=document.querySelectorAll('.answer-question textarea')[1];field.value='Smoke';field.dispatchEvent(new Event('input',{bubbles:true}));field.focus();field.setSelectionRange(2,4); })();");
    // An unrelated live snapshot must not erase a partly written answer.
    state.updateSessionMetadata("qa-codex", { expectedAgentId: "codex", model: "qa-render-model" });
    await waitPage(board, "document.querySelector('[data-session-id=qa-codex]')?.textContent.includes('qa-render-model')", "metadata update missing");
    assert.equal(await run(board, "document.querySelector('.answer-question input[type=radio][value=\"0\"]').checked"), true);
    assert.equal(await run(board, "document.querySelectorAll('.answer-question textarea')[1].value"), "Smoke");
    assert.equal(await run(board, "document.activeElement === document.querySelectorAll('.answer-question textarea')[1]"), true);
    assert.deepEqual(await run(board, "({start:document.activeElement.selectionStart,end:document.activeElement.selectionEnd})"), { start: 2, end: 4 });
    assert.equal(await run(readonlyBoard, "document.querySelector('.answer-form') === null"), true);
    await run(board, "document.querySelector('.answer-form').scrollIntoView({block:'start'});void 0;");
    await capture(board, "question-form", 900, 1200);
    await clickDuringUpdate("document.querySelector('.answer-form button[type=submit]')");
    const answered = JSON.parse((await pending.response).body).hookSpecificOutput.decision;
    assert.equal(answered.updatedInput.answers[input.questions[0].question], "中文");
    assert.equal(answered.updatedInput.answers[input.questions[1].question], "Unit, UI, Smoke");
    const planInput = { plan: "# External API plan\n\n1. Preserve validated source identities.\n2. Add typed answers and plan feedback.\n3. Require two confirmations before session trust.", privatePath: "/private/qa-plan.md" };
    const plan = postPermission(harness.port, { agent_id: "claude-code", session_id: "qa-plan", tool_name: "ExitPlanMode", tool_input: planInput });
    await waitPage(board, "document.querySelector('.plan-feedback-form')", "plan controls missing");
    assert.equal(await run(readonlyBoard, "document.querySelector('.plan-text') === null"), true);
    await run(board, "document.querySelector('.plan-text').scrollIntoView({block:'start'});void 0;");
    await capture(board, "plan-review", 900, 1200);
    await clickDuringUpdate("Array.from(document.querySelectorAll('#permissions button')).find(button => button.textContent === 'Approve plan')");
    assert.deepEqual(JSON.parse((await plan.response).body).hookSpecificOutput.decision.updatedInput, planInput);
    const revision = postPermission(harness.port, { agent_id: "claude-code", session_id: "qa-plan-revision", tool_name: "ExitPlanMode", tool_input: planInput });
    await waitPage(board, "document.querySelector('.plan-feedback-form')", "revision form missing");
    await run(board, "(() => { const field=document.querySelector('.plan-feedback-form textarea');field.value='Add rollback verification.';field.dispatchEvent(new Event('input',{bubbles:true})); })();");
    await clickDuringUpdate("document.querySelector('.plan-feedback-form button[type=submit]')");
    assert.equal(JSON.parse((await revision.response).body).hookSpecificOutput.decision.message, "Add rollback verification.");
    desktopPermissionsEnabled = true;
    const trustedSid = "codex:019e115a-4df2-7ed0-b90e-8e6345aca777";
    const toolPayload = { agent_id: "codex", session_id: trustedSid, tool_name: "Bash", hook_source: "codex-official",
      codex_source: "cli", codex_originator: "codex-tui", agent_pid: process.pid,
      tool_input: { command: "echo typed fixture", description: "Run the isolated trust check" } };
    const trust = postPermission(harness.port, toolPayload);
    await waitPage(board, "Array.from(document.querySelectorAll('#permissions button')).some(button => button.textContent === 'Trust this session…')", "trust action missing");
    await clickDuringUpdate("Array.from(document.querySelectorAll('#permissions button')).find(button => button.textContent === 'Trust this session…')");
    await waitPage(board, "document.querySelector('#trust-confirmation')?.open", "trust confirmation missing");
    assert.equal(trust.settled, false); assert.equal(automationStore.list().length, 0);
    await capture(board, "session-trust-confirmation", 900, 1000);
    await click(board, "Array.from(document.querySelectorAll('#trust-confirmation button')).find(button => button.textContent === 'Cancel')");
    assert.equal(trust.settled, false); assert.equal(automationStore.list().length, 0);
    await click(board, "Array.from(document.querySelectorAll('#permissions button')).find(button => button.textContent === 'Trust this session…')");
    await waitPage(board, "document.querySelector('#trust-confirmation')?.open", "second trust confirmation missing");
    await clickDuringUpdate("Array.from(document.querySelectorAll('#trust-confirmation button')).find(button => button.textContent === 'Allow and trust this session')");
    assert.equal(JSON.parse((await trust.response).body).hookSpecificOutput.decision.behavior, "allow");
    await waitPage(board, "document.querySelector('#session-grants button')", "owned grant not visible");
    const automatic = postPermission(harness.port, toolPayload);
    assert.equal(JSON.parse((await automatic.response).body).hookSpecificOutput.decision.behavior, "allow");
    await run(board, "document.querySelector('#session-grants').scrollIntoView({block:'start'});void 0;");
    await capture(board, "session-trust-active", 900, 1200);
    await clickDuringUpdate("document.querySelector('#session-grants button')", "#session-grants");
    await waitPage(board, "document.querySelector('#session-grants button') === null", "grant still visible after revoke");
    assert.equal(automationStore.list()[0].mode, "off");
    await settings.applyUpdate("lang", "zh");
    await waitPage(settingsWindow, "document.querySelector('.external-api-clients')?.textContent.includes('信任会话')", "Chinese interaction controls missing");
    await capture(settingsWindow, "settings-interactions-zh", 1060, 1400);
    const result = { questionAnswers: true, answerDraftSurvivesUpdate: true, answerFocusSurvivesUpdate: true, planAcceptanceUsesOriginal: true, planFeedback: true,
      readonlyCannotReadInteractionContent: true, explicitNewScopes: true, trustRequiresConfirmation: true, trustCancelDoesNotGrant: true,
      sessionTrustGrant: true, subsequentToolAutoAllowed: true, sessionTrustRevoked: true,
      pendingActionsSurviveUpdates: true, rejectedActionCanBeCorrected: true,
      trustSource: "synthetic official Codex payload through production route/coordinator",
      screenshots: ["question-form.png", "plan-review.png", "session-trust-confirmation.png", "session-trust-active.png", "settings-interactions-zh.png"] };
    fs.writeFileSync(path.join(runDir, "electron-interactions-smoke.json"), JSON.stringify(result, null, 2));
    return result;
  }

  const control = http.createServer((req, res) => {
    (async () => {
      const route = new URL(req.url, "http://localhost");
      if (route.pathname === "/exercise") return exercise();
      if (route.pathname === "/exercise-state-distribution") {
        for (const key of ["externalApiEnabled", "externalApiFocusEnabled"]) await settings.applyUpdate(key, true);
        await waitUntil(() => api.getStatus().status === "running", "API did not start");
        const issued = api.createClient({ name: "State distribution QA", scopes: ["state", "focus"] });
        assert.equal(issued.status, "ok");
        fs.writeFileSync(clientTokenPath, JSON.stringify({ token: copiedToken }), { mode: 0o600 });
        await connectBoard(board, copiedToken);
        const cli = "qa-state-codebuddy-cli", ide = "qa-state-codebuddy-ide";
        state.updateSession(cli, "thinking", "UserPromptSubmit", { agentId: "codebuddy", codebuddyClient: "CLI", sessionTitle: "CodeBuddy CLI state", platform: "darwin" });
        state.updateSession(ide, "working", "PreToolUse", { agentId: "codebuddy", codebuddyClient: "CodeBuddyIDE", sessionTitle: "CodeBuddy IDE state", sourcePid: process.pid });
        await waitPage(board, "document.querySelector('[data-session-id=qa-state-codebuddy-cli] .meta')?.textContent.includes('CodeBuddy CLI · thinking')", "CLI carrier/state not displayed");
        await waitPage(board, "document.querySelector('[data-session-id=qa-state-codebuddy-ide] .meta')?.textContent.includes('CodeBuddy IDE · working')", "IDE carrier/state not displayed");
        await capture(board, "codebuddy-state-390", 390, 844);
        await capture(board, "codebuddy-state-900", 900, 760);
        const report = { codebuddyCliLabel: true, codebuddyIdeLabel: true, normalizedStateDisplayed: true, stateAndFocusOnly: true };
        fs.writeFileSync(path.join(runDir, "state-distribution-ui.json"), JSON.stringify(report, null, 2));
        return report;
      }
      if (route.pathname === "/exercise-interactions") return exerciseInteractions();
      if (route.pathname === "/exercise-pet-settings") return exercisePetSettings();
      if (route.pathname === "/meta") return { pid: process.pid, apiPort, hookPort: harness.port,
        settings: api.getStatus(), sessions: state.buildSessionSnapshot().sessions.map(row => ({ id: row.id, agentId: row.agentId, title: row.displayTitle, focus: row.canFocus })),
        permissionCount: harness.permission.pendingPermissions.length, focusLogs };
      if (route.pathname === "/capture") return { path: await capture(route.searchParams.get("view") === "settings" ? settingsWindow : board, "latest-" + (route.searchParams.get("view") === "settings" ? "settings" : "board")) };
      if (route.pathname === "/focus-session") {
        const id = route.searchParams.get("id");
        const row = state.buildSessionSnapshot().sessions.find(row => row.id === id);
        assert.ok(row && row.canFocus, "live focusable session required");
        await click(board, "Array.from(document.querySelectorAll('#sessions .session')).find(e => e.dataset.sessionId === " + JSON.stringify(row.id) + ").querySelector('button')");
        return { status: "browser-button-clicked", id, sourcePid: row.sourcePid };
      }
      if (route.pathname === "/quit") { setImmediate(async () => { await api.cleanup(); await harness.close(); state.cleanup(); effects.dispose(); ipc.dispose(); focus.clearMacFocusCooldownTimer(); settingsWindow.destroy(); board.destroy(); readonlyBoard.destroy(); control.close(); app.quit(); }); return { status: "stopping" }; }
      return { error: "unknown control route" };
    })().then(result => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(result)); })
      .catch(error => { res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: error.message, stack: error.stack })); });
  });
  control.listen(0, "127.0.0.1"); await once(control, "listening");
  const info = { pid: process.pid, controlPort: control.address().port, hookPort: harness.port, apiPort, tokenPath, clientTokenPath };
  fs.writeFileSync(path.join(runDir, "fixture-info.json"), JSON.stringify(info, null, 2));
  console.log("External API Electron smoke fixture ready");
}
main().catch(error => { console.error(error); app.exit(1); });
