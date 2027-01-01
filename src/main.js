const { app, BrowserWindow, Notification, screen, ipcMain, globalShortcut, nativeTheme, dialog, shell, nativeImage, powerSaveBlocker, powerMonitor, clipboard, safeStorage, net } = require("electron");
const { maybeRunPackageKoffiSmoke } = require("./package-koffi-smoke");
if (maybeRunPackageKoffiSmoke({ app, BrowserWindow })) {
  return;
}
// ── Linux/Wayland: relaunch under XWayland so the pet is draggable (issue #441) ──
// Native Wayland ignores client-side window positioning and blocks global cursor
// queries, so the pet spawns centered, can't be dragged, and has no tracking;
// --ozone-platform=x11 (XWayland) restores positioning + drag.
//
// This canNOT be done with app.commandLine.appendSwitch from here: Electron
// selects AND instantiates the Ozone backend in C++ PreEarlyInitialization
// (ui::SetOzonePlatformForLinuxIfNeeded + ui::OzonePlatform::PreEarlyInitialization),
// which runs BEFORE this main script (PostEarlyInitialization → JoinAppCode) —
// so any in-process switch change lands after the backend is already chosen.
// SetOzonePlatformForLinuxIfNeeded DOES honor a --ozone-platform already on argv,
// so the fix is to relaunch ourselves with that flag: this first process selects
// Wayland but exits before creating any window; the second boots into XWayland.
const { planXWaylandRelaunch } = require("./linux-ozone");
const _xwaylandRelaunch = planXWaylandRelaunch({
  platform: process.platform,
  env: process.env,
  argv: process.argv,
});
if (_xwaylandRelaunch) {
  console.log(
    "Clawd: Linux — relaunching under XWayland (--ozone-platform=x11) " +
    "(issue #441; override with CLAWD_OZONE_PLATFORM=wayland|x11|auto)"
  );
  process.env.CLAWD_OZONE_RELAUNCHED = "1";
  // Spawn the replacement ourselves instead of app.relaunch(). Electron's
  // relauncher helper is a process run from the binary INSIDE the AppImage's
  // FUSE mount, and it deliberately waits for this process to die before it
  // execs the replacement — but our exit also kills the AppImage runtime,
  // which IS the FUSE daemon, so the mount vanishes and the helper loses its
  // own code pages and dies without ever launching anything (reproduced on a
  // real Wayland compositor in CI: the helper outlives us by <1s, no child).
  // spawn() avoids both traps: the exec happens NOW, while this process and
  // its mount are still alive, and the exec target is the on-disk .AppImage
  // (process.env.APPIMAGE) or real binary — never the doomed mount path.
  // detached gives the child its own process group so it survives us;
  // stdio "inherit" keeps its logs on the user's terminal (the relauncher
  // piped them to /dev/null, which made field reports needlessly blind).
  let _xwaylandChild = null;
  try {
    _xwaylandChild = require("child_process").spawn(
      process.env.APPIMAGE || process.execPath,
      _xwaylandRelaunch.args,
      { detached: true, stdio: "inherit" },
    );
  } catch {
    _xwaylandChild = null;
  }
  if (_xwaylandChild && typeof _xwaylandChild.on === "function") {
    _xwaylandChild.on("error", (err) => {
      console.error("Clawd: XWayland relaunch spawn error:", err && err.message ? err.message : err);
    });
  }
  if (_xwaylandChild && typeof _xwaylandChild.pid === "number") {
    _xwaylandChild.unref();
    app.exit(0);
    return; // throwaway first process — stop before loading the rest of main.js
  }
  // No pid ⇒ the spawn failed before creating a child. Do NOT exit into
  // nothing — clear the sentinel and fall through to a normal (native Wayland)
  // startup so the app still runs, just without drag (issue #441). The error
  // listener above also prevents async exec failures (ENOENT/EACCES) from
  // crashing this fallback path.
  delete process.env.CLAWD_OZONE_RELAUNCHED;
  console.error("Clawd: XWayland relaunch failed; continuing under native Wayland (issue #441).");
}

const {
  buildRelaunchOptions,
  maybeSkipNonInteractiveAutoStart,
  stripAutoStartArgFromArgv,
} = require("./win-auto-start-desktop-guard");
const _startupGuard = maybeSkipNonInteractiveAutoStart({
  app,
  argv: process.argv,
  platform: process.platform,
});
if (_startupGuard.shouldSkip) {
  return;
}
const _launchedByAutoStart = _startupGuard.launchedByAutoStart;
if (_launchedByAutoStart) stripAutoStartArgFromArgv(process.argv);

const { clampTextScale, scaleWidth, scaleHeight, resolveTextScaleForKey } = require("./text-scale");
const { estimateHostBootTimeMs } = require("./host-boot-time");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { pathToFileURL } = require("url");
const { EventEmitter } = require("events");
const {
  applyWindowsAppUserModelId,
  shouldOpenSettingsWindowFromArgv,
} = require("./settings-window-icon");
const createSettingsWindowRuntime = require("./settings-window");
const createRoamFenceLoader = require("./roam-fence");
const createRoamFenceSettings = require("./roam-fence-settings");
const createRoamFencePicker = require("./roam-fence-picker");
const createPermissionAutomationConfirmationRuntime = require("./permission-automation-confirmation");
const {
  stopActivePermissionReviews,
} = require("./permission-review-command");
const {
  createSettingsSizePreviewSession,
} = require("./settings-size-preview-session");
const { registerSettingsIpc } = require("./settings-ipc");
const { registerQuotaNotificationIpc } = require("./quota-notification-ipc");
const { createQuotaAlertsRuntime } = require("./quota-alerts-runtime");
const { createQuotaNotificationPresenter } = require("./quota-notifications");
const createSettingsEffectRouter = require("./settings-effect-router");
const { createRecapRuntime } = require("./recap-runtime");
const { createKimiQuotaClient } = require("./kimi-quota-client");
const { createKimiQuotaCredentialStore } = require("./kimi-quota-credential-store");
const { createKimiQuotaRuntime } = require("./kimi-quota-runtime");
const { createDeepseekBalanceClient } = require("./deepseek-balance-client");
const { createDeepseekBalanceCredentialStore } = require("./deepseek-balance-credential-store");
const { createDeepseekBalanceRuntime } = require("./deepseek-balance-runtime");
const {
  getPetTintIdForTheme,
  resolvePetTintPayload,
  resolvePetOutfitPayload,
  buildPetAccessoryPayload,
  getPetMouthAccessoryIdForTheme,
  buildPetMouthAccessoryPayload,
} = require("./pet-customization-catalog");
const {
  finalizePetAccessorySlotsDelivery,
  getPetAccessorySlotsSnapshot,
  preparePetAccessorySlotsDelivery,
} = require("./pet-accessory-state");
const {
  getEffectivePetAccessoryIdForTheme,
  createHolidayAccessoryRuntime,
} = require("./holiday-accessory");
const { registerSessionIpc } = require("./session-ipc");
const { createSessionAutomationStore } = require("./session-automation-store");
const { createSessionAutomationCoordinator } = require("./session-automation-coordinator");
const {
  selectSessionAutomationDialogParent,
} = require("./session-automation-dialog-parent");
const { createSessionFolderOpener } = require("./session-open-folder");
const { createOpencodeSessionAttacher } = require("./opencode-session-attach");
const { isTrustedMainFrameEvent, registerPetInteractionIpc } = require("./pet-interaction-ipc");
const { createSystemWakeRecovery } = require("./system-wake-recovery");
const { formatLocalTimestamp } = require("./log-timestamp");
const { launchClaudeSession, openTerminalAt } = require("./launch-claude");
const { dialog: electronDialog } = require("electron");
const initPermission = require("./permission");
const { createClaudeTurnAskReminder, reminderDelayMsFromMinutes } = require("./claude-turn-ask-reminder");
const { isPassiveNotifyEntry } = require("./passive-notify-entry");
const { registerPermissionIpc } = initPermission;
const telegramApprovalSettings = require("./telegram-approval-settings");
const { sanitizeTelegramApprovalLogMeta } = require("./telegram-approval-log-meta");
const discordPresenceSettings = require("./discord-presence-settings");
const { createDiscordPresenceBridge } = require("./discord-presence-rpc");
const { resolveAgentDisplayName } = require("./agent-display-name");
const {
  FeishuApprovalClient,
  classifyFeishuSdkError,
  lookupOpenIdByEmail,
} = require("./feishu-approval-client");
const feishuApprovalSettings = require("./feishu-approval-settings");
const { createSlackNotifyClient } = require("./slack-notify-client");
const slackNotifySettings = require("./slack-notify-settings");
const { saveFeishuApproverByEmail } = require("./settings-actions");
const {
  buildTelegramApprovalStatus,
  isNativeTelegramApprovalSelected,
  buildTelegramStatusDiagnostic,
  formatTelegramStatusDiagnostic,
} = require("./telegram-approval-runtime-status");
const { createTelegramMigrationController } = require("./telegram-migration-controller");
const { createTelegramMigrationNudge } = require("./telegram-migration-nudge");
const { createFeishuApprovalMigrationNudge } = require("./feishu-approval-migration-nudge");
const { createTrayBalloonOwner } = require("./tray-balloon-owner");
const initUpdateBubble = require("./update-bubble");
const { registerUpdateBubbleIpc } = initUpdateBubble;
const createSettingsAnimationOverridesMain = require("./settings-animation-overrides-main");
const { registerSettingsAnimationOverridesIpc } = createSettingsAnimationOverridesMain;
const createShortcutRuntime = require("./shortcut-runtime");
const {
  findNearestWorkArea,
  buildDisplaySnapshot,
  SYNTHETIC_WORK_AREA,
} = require("./work-area");
const {
  isUsableWorkArea: isUsableBubbleWorkArea,
  resolveBubbleWorkArea,
} = require("./bubble-work-area");
const {
  getLaunchPixelSize,
  getLaunchSizingWorkArea,
  getProportionalPixelSize,
  resolveSizeSliderContext,
} = require("./size-utils");
const { formatSizeKey } = require("./settings-size-slider");
const { keepOutOfTaskbar } = require("./taskbar");
const { loadTrayNormalIcon, loadTrayFlashIcon } = require("./tray-flash-icon");
const {
  installStartupDockIcon,
  resolveRuntimeDockIconPolicy,
} = require("./mac-dock-icon-runtime");
const createTopmostRuntime = require("./topmost-runtime");
const { WIN_TOPMOST_LEVEL } = createTopmostRuntime;
const {
  createHitWindowActivationRuntime,
} = require("./win-hit-window-activation");
const { startMobilePreviewServerSafely } = require("./network/mobile-preview-lifecycle");
const createThemeFadeSequencer = require("./theme-fade-sequencer");
const createThemeRuntime = require("./theme-runtime");
const createAgentRuntimeMain = require("./agent-runtime-main");
const { loadCodexProfiles } = require("./codex-profiles");
const createFloatingWindowRuntime = require("./floating-window-runtime");
const createPetWindowRuntime = require("./pet-window-runtime");
const { createWinDragWatchdog } = require("./win-drag-watchdog");
const { createRendererConfigChannel } = require("./renderer-config-channel");
const { collectRequiredAssetFiles } = require("./theme-schema");
const { describeGeometrySync } = require("./pet-accessory-state");
const { createDisplayedVisualProjection } = require("./displayed-visual-projection");
const { getRightSideMirrorFiles, isVisualMirrored, resolveMirroredFile } = require("./mirrored-files");
const { createTestReactionHandler } = require("./test-reaction");
const createMacHideController = require("./mac-hide");
const { createMeetingModeController } = require("./meeting-mode");
const {
  getFocusableLocalHudSessionIds: selectFocusableLocalHudSessionIds,
  getSessionFocusTarget,
  getSessionFocusWtHwnd,
  mergeSessionFocusEntry,
  isKdeWaylandSession,
} = require("./session-focus");
const { focusCodexThreadTarget, focusDshDesktopTarget, focusCodeBuddyIdeTarget } = require("./session-focus-handoff");
const { createSessionFocusRuntime } = require("./session-focus-runtime");
const { publishDshFocus } = require("./dsh-focus-stream");
const { isSessionInProgress } = require("./state-session-snapshot");
const { restoreSessionsFromRecoveryLeases } = require("./session-recovery-loader");
const { createSessionHistoryRuntime } = require("./session-history-runtime");
const { getAllAgents, getAgent } = require("../agents/registry");
const { getAgentIconUrl } = require("./state-agent-icons");
// ── Autoplay policy: allow sound playback without user gesture ──
// MUST be set before any BrowserWindow is created (before app.whenReady)
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

const isMac = process.platform === "darwin";
const isLinux = process.platform === "linux";
const isWin = process.platform === "win32";
const LINUX_WINDOW_TYPE = "toolbar";
const THEME_SWITCH_FADE_OUT_MS = 140;
const THEME_SWITCH_FADE_IN_MS = 180;
const THEME_SWITCH_FADE_FALLBACK_MS = 4000;
const FOCUS_HELPER_START_FALLBACK_MS = 5000;

applyWindowsAppUserModelId(app, process.platform);


// ── Windows: AllowSetForegroundWindow via FFI ──
let _allowSetForeground = null;
if (isWin) {
  try {
    const koffi = require("koffi");
    const user32 = koffi.load("user32.dll");
    _allowSetForeground = user32.func("bool __stdcall AllowSetForegroundWindow(int dwProcessId)");
  } catch (err) {
    console.warn("Clawd: koffi/AllowSetForegroundWindow not available:", err.message);
  }
}

// ── Foreground fullscreen: Windows windows / macOS active native Space ──
// #1275: both probes degrade to "never fullscreen" if native loading fails,
// so a broken probe cannot hide the pet.
const { createForegroundFullscreenProbe } = require("./win-fullscreen-detect");
const { createMacFullscreenProbe } = require("./mac-fullscreen-detect");
const _isForegroundFullscreen = isMac
  ? createMacFullscreenProbe({
    isMac,
    onError: (err) => console.warn("Clawd: mac-fullscreen-detect not available:", err && err.message),
  })
  : createForegroundFullscreenProbe({
    isWin,
    onError: (err) => console.warn("Clawd: win-fullscreen-detect not available:", err && err.message),
  });
const _hitWindowActivationRuntime = createHitWindowActivationRuntime({
  isWin,
  getHitWindow: () => hitWin,
  onError: (err) => console.warn("Clawd: win-hit-window-activation failed:", err && err.message),
});
// Registered before any window exists so the sandboxed preloads can read the
// config synchronously on their first load. Keeping it out of argv avoids the
// Windows 32,767-character command-line limit.
const rendererConfigChannel = createRendererConfigChannel({ ipcMain });

// ── Linux/X11: keep the output-only pet render window out of WM focus ──
// Best-effort; a no-op off the X11 backend or without koffi/libxcb. Chromium
// writes its resolved Ozone backend back onto the command line, so the switch
// reads "x11" under the XWayland relaunch and on an Xorg session alike, and
// "wayland" on native Wayland, where there is no X11 window to hint.
const { createLinuxX11InputHint } = require("./linux-x11-input-hint");
const _linuxX11InputHint = createLinuxX11InputHint({
  isLinuxX11: isLinux && app.commandLine.getSwitchValue("ozone-platform") === "x11",
  displayName: app.commandLine.getSwitchValue("display"),
  onError: (err) => console.warn("Clawd: linux-x11-input-hint failed:", err && err.message),
});

// ── Windows: DWM cloak inspection + un-cloak (#525 self-heal) ──
// Best-effort; degrades to "never cloaked / recovery no-op" when koffi/dwmapi
// or the virtual-desktop COM manager is unavailable.
const { createCloakInspector } = require("./win-cloak-recovery");
const _cloakInspector = createCloakInspector({
  isWin,
  log: (line) => console.warn(`Clawd: ${line}`),
});

// ── Windows: foreground Windows Terminal probe (server-side wt_hwnd sample,
// #627 residual) ──
// Best-effort; degrades to "never sampled" (always null) if koffi/user32 is
// unavailable, so a broken probe never blocks a /state POST — wt_hwnd just
// falls back to the session's last-known value (state.js merge). Never spawns
// a subprocess, so it cannot reproduce the console flash it exists to avoid.
const { createForegroundWindowsTerminalProbe } = require("./win-foreground-terminal");
const _captureForegroundWindowsTerminal = createForegroundWindowsTerminalProbe({
  isWin,
  onError: (err) => console.warn("Clawd: win-foreground-terminal not available:", err && err.message),
});

// ── Windows: switch the dev console to UTF-8 ──
//
// `npm start` attaches Clawd to a parent PowerShell/cmd console. That
// console defaults to the system codepage (CP936 on zh-CN), so any
// Chinese string we console.log lands as mojibake — the strings are
// already UTF-8 in memory (after the GBK stderr decode fix), but the
// console interprets the bytes as GBK on the way out.
//
// SetConsoleOutputCP(65001) tells the attached console to interpret
// stdout/stderr as UTF-8 while Clawd is running. Packaged builds run under
// the Windows GUI subsystem with no console attached, so this call is a
// no-op there.
let _restoreConsoleOutputCP = null;
if (isWin) {
  try {
    const koffi = require("koffi");
    const kernel32 = koffi.load("kernel32.dll");
    const getConsoleOutputCP = kernel32.func("uint __stdcall GetConsoleOutputCP()");
    const setConsoleOutputCP = kernel32.func("bool __stdcall SetConsoleOutputCP(uint wCodePageID)");
    const previousOutputCP = getConsoleOutputCP();
    if (setConsoleOutputCP(65001) && previousOutputCP && previousOutputCP !== 65001) {
      let restored = false;
      _restoreConsoleOutputCP = () => {
        if (restored) return;
        restored = true;
        try { setConsoleOutputCP(previousOutputCP); } catch {}
      };
      app.once("will-quit", _restoreConsoleOutputCP);
      process.once("exit", _restoreConsoleOutputCP);
    }
  } catch (err) {
    // Best-effort — mojibake in dev console is annoying but not fatal.
    console.warn("Clawd: SetConsoleOutputCP(65001) failed:", err && err.message);
  }
}


// ── Window size presets ──
const SIZES = {
  S: { width: 200, height: 200 },
  M: { width: 280, height: 280 },
  L: { width: 360, height: 360 },
};

// ── Settings (prefs.js + settings-controller.js) ──
//
// `prefs.js` handles disk I/O + schema validation + migrations.
// `settings-controller.js` is the single writer of the in-memory snapshot.
// Module-level `lang`/`showTray`/etc. below are mirror caches kept in sync via
// a subscriber wired after menu.js loads. The ctx setters route writes through
// `_settingsController.applyUpdate()`, which auto-persists.
const prefsModule = require("./prefs");
const { createSettingsController } = require("./settings-controller");
const {
  hasPersistedRemoteAuthority,
  loadOrCreateInstallationIdentity,
} = require("./remote-ssh-identity");
const { createTranslator, i18n, SUPPORTED_LANGS } = require("./i18n");
const { setClaudeCollectionWithConsent } = require("./claude-statusline-consent");
const {
  getBubblePolicy,
  isAllBubblesHidden,
} = require("./bubble-policy");
const loginItemHelpers = require("./login-item");
const { writeCodexAutoStartGate } = require("../hooks/server-config");
const { effectiveClaudeConfigDirs, claudeConfigDirKey } = require("../hooks/claude-config-dirs");
const { createCodexAutoStartGateEvaluator } = require("./agent-gate");
const PREFS_PATH = path.join(app.getPath("userData"), "clawd-prefs.json");
const _initialPrefsLoad = prefsModule.load(PREFS_PATH);
// Recovery from readable invalid contents is writable only after the original
// bytes are safely kept in .bak. That fallback is not user intent for this
// process, and a backup failure locks persistence as well. Runtime gates stay
// closed until restart in either case.
const _initialPrefsRecovered = _initialPrefsLoad.recovered === true;
// #1183: must run before app ready, so it reads the startup snapshot directly
// instead of waiting for the settings controller. Kept as a constant so
// Settings can tell when the saved switch no longer matches this process.
const _hardwareAccelerationDisabledAtStartup = isWin
  && !!_initialPrefsLoad.snapshot
  && _initialPrefsLoad.snapshot.disableHardwareAcceleration === true;
if (_hardwareAccelerationDisabledAtStartup) {
  app.disableHardwareAcceleration();
}
const _initialPrefsRecoveryBackupFailed = _initialPrefsLoad.recoveryBackupFailed === true;
const _recapStartupAuthorityLost = (
  _initialPrefsLoad.locked === true
  || _initialPrefsRecovered
  || _initialPrefsRecoveryBackupFailed
);
const _codexAutoStartAuthorityLost = (
  _initialPrefsLoad.locked === true
  || _initialPrefsRecovered
  || _initialPrefsRecoveryBackupFailed
  || _initialPrefsLoad.codexAutoStartAuthoritative === false
);
const _evaluateCodexAutoStartGate = createCodexAutoStartGateEvaluator({
  authorityLost: _codexAutoStartAuthorityLost,
});

function _persistCodexAutoStartGate(enabled) {
  return writeCodexAutoStartGate(enabled === true);
}

function _syncCodexAutoStartGate(snapshot, source) {
  if (_persistCodexAutoStartGate(_evaluateCodexAutoStartGate(snapshot))) return true;
  console.warn(`Clawd: failed to sync Codex auto-start gate (${source})`);
  return false;
}

// Lazy helpers — these run inside the action `effect` callbacks at click time,
// long after server.js / hooks/install.js are loaded. Wrapping them in closures
// avoids a chicken-and-egg require order at module load.
//
// All of these route through _server's Claude hook operation queue rather than
// requiring hooks/install.js directly: every process-internal settings.json
// mutation must be serialized against the fs watcher, periodic health audit,
// and other Settings actions (#657).
function _installAutoStartHook() {
  return _server.setClaudeAutoStart({ enabled: true, source: "auto-start" });
}
function _uninstallAutoStartHook() {
  return _server.setClaudeAutoStart({ enabled: false, source: "auto-start" });
}
async function _uninstallClaudeHooksNow() {
  return _server.uninstallClaudeHooks({ source: "settings", automatic: false });
}

// Cross-platform "open at login" writer used by both the openAtLogin effect
// and the startup hydration helper. Throws on failure so the action layer can
// surface the error to the UI.
function _writeSystemOpenAtLogin(enabled) {
  if (isLinux) {
    const launchScript = path.join(__dirname, "..", "launch.js");
    const execCmd = app.isPackaged
      ? `"${process.env.APPIMAGE || app.getPath("exe")}"`
      : `node "${launchScript}"`;
    loginItemHelpers.linuxSetOpenAtLogin(enabled, { execCmd });
    return;
  }
  app.setLoginItemSettings(
    loginItemHelpers.getLoginItemSettings({
      isPackaged: app.isPackaged,
      openAtLogin: enabled,
      execPath: process.execPath,
      appPath: app.getAppPath(),
    })
  );
}
function _readSystemOpenAtLogin() {
  if (isLinux) return loginItemHelpers.linuxGetOpenAtLogin();
  return app.getLoginItemSettings(
    app.isPackaged ? {} : { path: process.execPath, args: [app.getAppPath()] }
  ).openAtLogin;
}

function _getAgentIntegrationOptions(agentId) {
  const agents = _settingsController && _settingsController.get("agents");
  const entry = agents && agents[agentId];
  if (!entry || typeof entry !== "object") return {};
  const options = {};
  const agent = getAgent(agentId);
  const capabilities = (agent && agent.capabilities) || {};
  if (capabilities.httpHook && capabilities.customPermissionUrl) {
    const customPermissionUrl = prefsModule.normalizeOptionalHttpUrl(entry.customPermissionUrl);
    options.permissionTarget = customPermissionUrl
      ? { mode: "custom", url: customPermissionUrl }
      : { mode: "local" };
  }
  return options;
}

function _getClaudeConfigDirEntries() {
  const agents = _settingsController && _settingsController.get("agents");
  const entry = agents && agents["claude-code"];
  return entry && Array.isArray(entry.configDirs) ? entry.configDirs : [];
}

function _resolveAgentDisplayName(agentId) {
  return resolveAgentDisplayName(agentId, _settingsController.get("customApplications"));
}

function _deferredResizePet(sizeKey) {
  // Bound to _menu.resizeWindow after menu module is created below. Settings
  // panel's size slider commands route through here so they get the same
  // window resize + hitWin sync + bubble reposition as the context menu.
  if (_menu && typeof _menu.resizeWindow === "function") {
    _menu.resizeWindow(sizeKey);
  }
}

let _restartScheduled = false;
function _restartClawdNow() {
  if (_restartScheduled) return;
  _restartScheduled = true;
  // Triggered by Doctor's restart-clawd repair and by the restartClawd command
  // behind the #1183 GPU switch. relaunch() queues a fresh process; quit()
  // then follows the normal shutdown path so before-quit
  // still flushes prefs and cleans up server/monitor resources.
  // setImmediate so the IPC reply for repairDoctorIssue lands in the
  // renderer before the main process starts closing windows.
  setImmediate(() => {
    isQuitting = true;
    app.relaunch(buildRelaunchOptions(process.argv));
    app.quit();
  });
}

let shortcutRuntime = null;
let themeRuntime = null;
let systemThemeAppearanceHandler = null;
// Official downloadable theme owner (created after the settings controller).
let officialThemeMain = null;
let agentRuntime = null;
let sessionAutomationCoordinator = null;
let sessionAutomationStore = null;
let systemWakeRecovery = null;
let floatingWindowRuntime = null;
let codexPetMain = null;
let telegramApprovalIdentitySignature = "";
let telegramDirectSendGateEnabled = null;
let _telegramMigrationController = null;
let telegramMigrationNudge = null;
let feishuApprovalMigrationNudge = null;
const trayBalloonOwner = createTrayBalloonOwner();
let telegramNativeRunner = null;
let telegramCompanion = null;
let telegramDirectSend = null;
let discordPresenceBridge = null;
// Renderer-visible state animations can diverge from state.currentSvg (idle
// rotation and reactions). Presence is fed only after the renderer confirms
// what is actually on screen.
let lastDiscordPresenceVisual = null;
let displayedVisualProjection = null;
let lastAppliedVisualGeneration = 0;
let suppressTelegramMigrationReconcile = 0;
let _remoteSshTransportCoordinator = null;
let feishuApprovalClient = null;
const feishuApprovalCloseDrains = new Set();
let feishuApprovalSyncPromise = Promise.resolve();
let feishuApprovalConfigSignature = "";
let feishuSessionAutomationRouteSignature = "";
let feishuApprovalSecretsRevision = 0;
// One-way Slack notifier. Unlike Feishu there is no connection to restart.
// Queued automatic sends re-read the destination and the per-event gates before
// each attempt, so a preference or secret change is picked up without a
// revision counter that would also discard real backlogs on every settings
// click.
let slackNotifyClient = null;
const shortcutHandlers = {
  togglePet: () => togglePetVisibility(),
  quickSelectSession: () => showQuickSelect(),
};
const _settingsController = createSettingsController({
  prefsPath: PREFS_PATH,
  loadResult: _initialPrefsLoad,
  injectedDeps: {
    installAutoStart: _installAutoStartHook,
    uninstallAutoStart: _uninstallAutoStartHook,
    resolveTextScaleDisplayKey: () => getSettingsDisplayKey(),
    syncClaudeHooksNow: () => _server.syncClawdHooks({ source: "settings", automatic: false }),
    setClaudeQuotaCollectionEnabled: (enabled) => setClaudeCollectionWithConsent(enabled, {
      setEnabled: (options) => _server.setClaudeQuotaCollectionEnabled({
        ...options, source: "settings-quota-collection",
      }),
      confirm: async () => {
        const parent = settingsWindowRuntime.getWindow();
        const options = {
          type: "question", noLink: true, defaultId: 1, cancelId: 1,
          buttons: [translate("confirm"), translate("cancel")],
          message: translate("claudeStatuslineCoexistTitle"),
          detail: translate("claudeStatuslineCoexistDetail"),
        };
        const { response } = parent && !parent.isDestroyed()
          ? await electronDialog.showMessageBox(parent, options)
          : await electronDialog.showMessageBox(options);
        return response === 0;
      },
    }),
    uninstallClaudeHooksNow: _uninstallClaudeHooksNow,
    installClaudeConfigDir: (dir) => _server.installClaudeConfigDir(dir),
    uninstallClaudeConfigDir: (dir) => _server.uninstallClaudeConfigDir(dir),
    startClaudeSettingsWatcher: () => _server.startClaudeSettingsWatcher(),
    stopClaudeSettingsWatcher: () => _server.stopClaudeSettingsWatcher(),
    setOpenAtLogin: _writeSystemOpenAtLogin,
    startMonitorForAgent: (id, intent) => agentRuntime && agentRuntime.startMonitorForAgent(id, intent),
    stopMonitorForAgent: (id) => agentRuntime && agentRuntime.stopMonitorForAgent(id),
    syncIntegrationForAgent: (id, options) =>
      agentRuntime ? agentRuntime.syncIntegrationForAgent(id, options) : false,
    repairIntegrationForAgent: (id, options) =>
      agentRuntime ? agentRuntime.repairIntegrationForAgent(id, options) : false,
    stopIntegrationForAgent: (id) => agentRuntime ? agentRuntime.stopIntegrationForAgent(id) : false,
    uninstallIntegrationForAgent: (id) => agentRuntime ? agentRuntime.uninstallIntegrationForAgent(id) : false,
    writeCodexAutoStartGate: _persistCodexAutoStartGate,
    deployHooksToWsl: async (distro, agentId) => {
      const { deployToWsl } = require("./wsl-deploy");
      return deployToWsl(distro, { agentId, isPackaged: app.isPackaged, resourcesPath: process.resourcesPath,
        localServerPort: _server.getRuntimeStatus().port });
    },
    removeHooksFromWsl: async (distro, agentId) => {
      const { removeFromWsl } = require("./wsl-deploy");
      return removeFromWsl(distro, { agentId, isPackaged: app.isPackaged, resourcesPath: process.resourcesPath });
    },
    cleanupIntegrations: async (options = {}) => {
      // About cleanup removes every tool, so a startup sync still waiting on its
      // Node lookup would only re-register what this is about to remove.
      _server.cancelStartupIntegrationSync();
      // Claude hooks + statusline unregister as one queue task, awaited here so
      // it settles (and any in-flight repair drains) before the generic cleaner
      // runs. hooks/cleanup-integrations.js records this precomputed result
      // instead of unregistering Claude a second time outside the queue.
      const claudeCleanupResult = await _server.uninstallClaudeHooks({ source: "cleanup", automatic: false });
      const { cleanupIntegrations } = require("../hooks/cleanup-integrations.js");
      return cleanupIntegrations({ ...options, backup: true, silent: true, claudeCleanupResult });
    },
    repairLocalServer: () => _server && typeof _server.repairRuntimeStatus === "function"
      ? _server.repairRuntimeStatus()
      : false,
    restartClawd: _restartClawdNow,
    clearSessionsByAgent: (id) => agentRuntime ? agentRuntime.clearSessionsByAgent(id) : 0,
    clearSessionAutomationByAgent: (id) =>
      sessionAutomationCoordinator ? sessionAutomationCoordinator.clearAgent(id) : [],
    dismissPermissionsByAgent: (id, options) => {
      if (id === "codex" && !(options && options.subagentOnly) && _codexRemoteFallbackNotice) {
        _codexRemoteFallbackNotice.clearAll("codex-permissions-disabled");
      }
      return agentRuntime ? agentRuntime.dismissPermissionsByAgent(id, options) : 0;
    },
    clearRecentHookEvents: (id) => _server.clearRecentHookEvents(id),
    identifyCustomApplication: (sourcePath) => require("./custom-applications").identifyCustomApplication(sourcePath),
    resizePet: _deferredResizePet,
    rebaseSizeToRealizedPixels: () => rebaseSizeToRealizedPixels(),
    getActiveSessionAliasKeys: () =>
      _state && typeof _state.getActiveSessionAliasKeys === "function"
        ? _state.getActiveSessionAliasKeys()
        : new Set(),
    writeTelegramApprovalToken: (token) => writeTelegramApprovalToken(token),
    getTelegramApprovalStatus: () => getTelegramApprovalStatus(),
    getTelegramApprovalTokenInfo: () => getTelegramApprovalTokenInfo(),
    sendTelegramApprovalTest: () => sendTelegramApprovalTest(),
    writeFeishuApprovalSecrets: (secrets) => writeFeishuApprovalSecrets(secrets),
    getFeishuApprovalPrefs: () => getFeishuApprovalPrefs(),
    getFeishuApprovalSecrets: () => getFeishuApprovalSecrets(),
    getFeishuApprovalSecretsRevision: () => feishuApprovalSecretsRevision,
    getFeishuApprovalStatus: () => getFeishuApprovalStatus(),
    getFeishuApprovalSecretInfo: () => getFeishuApprovalSecretInfo(),
    sendFeishuApprovalTest: (persisted) => sendFeishuApprovalTest(persisted),
    resetMobileAccess: () => ensureMobilePreviewServer().resetMobileAccess(),
    refreshMobilePairCode: () => ensureMobilePreviewServer().refreshPairCode(),
    revokeMobileDevice: (id) => ensureMobilePreviewServer().revokeDevice(id),
    revokeMobileLegacy: () => ensureMobilePreviewServer().revokeLegacy(),
    disconnectMobilePreviewClients: () => ensureMobilePreviewServer().disconnectClients({
      code: 4001,
      reason: "Permission preview consent changed",
    }),
    writeSlackNotifySecrets: (secrets) => writeSlackNotifySecrets(secrets),
    getSlackNotifyStatus: () => getSlackNotifyStatus(),
    getSlackNotifySecretInfo: () => getSlackNotifySecretInfo(),
    sendSlackNotifyTest: () => sendSlackNotifyTest(),
    // Lazy getter so settings-actions can use the controller even though it's
    // instantiated below (forward-reference).
    get telegramMigration() {
      return _telegramMigrationController;
    },
    // Theme runtime is wired after theme-loader.init(); keep these closures
    // lazy so settings actions never capture a pre-init runtime reference.
    activateTheme: (id, variantId, overrideMap) => themeRuntime.activateTheme(id, variantId, overrideMap),
    refreshActiveThemeHitboxOverrides: (id, overrideMap) =>
      themeRuntime.refreshActiveThemeHitboxOverrides(id, overrideMap),
    getThemeInfo: (id) => themeRuntime.getThemeInfo(id),
    removeThemeDir: (id) => { themeRuntime.removeThemeDir(id); companionPets?.invalidateThemes(); },
    getActiveTheme: () => themeRuntime.getActiveTheme(),
    waitForThemeReloadSettled: (opts) => themeRuntime.waitForThemeReloadSettled(opts),
    // Lazy getter: the official-theme owner is constructed after the controller
    // (it depends on it), and only the command effect reads it.
    get officialThemeManager() {
      return officialThemeMain;
    },
    globalShortcut,
    shortcutHandlers,
    // The controller is created before shortcutRuntime because each side needs
    // the other. These callbacks may run before the runtime is assigned.
    getShortcutFailure: (actionId) => shortcutRuntime ? shortcutRuntime.getFailure(actionId) : null,
    clearShortcutFailure: (actionId) => {
      if (shortcutRuntime) shortcutRuntime.clearFailure(actionId);
    },
    isRemoteSshTransportBusy: (profileId) => {
      if (_remoteSshTransportCoordinator) {
        const snapshot = _remoteSshTransportCoordinator.snapshotForProfile(profileId);
        if (snapshot.transportPhase !== "idle") return true;
      }
      if (_remoteSshRuntime) {
        const status = _remoteSshRuntime.getProfileStatus(profileId);
        return status.status === "connecting"
          || status.status === "connected"
          || status.status === "reconnecting";
      }
      return false;
    },
  },
});
_settingsController.subscribeKey("agents", (_agents, snapshot) => {
  // A readable future-version prefs file may still change in memory for the
  // current process. An unreadable prefs file rejects mutations earlier in the
  // controller. In both locked cases, publishing ephemeral values would let a
  // retained hook cold-launch Clawd against a different durable prefs truth.
  if (_settingsController.isLocked()) return;
  _syncCodexAutoStartGate(snapshot, "settings");
});
_settingsController.subscribeKey("autoStartWithCodex", (_enabled, snapshot) => {
  if (_settingsController.isLocked()) return;
  _syncCodexAutoStartGate(snapshot, "settings");
});

function _claudeConfigDirWatcherKey(agents) {
  const entries = agents && agents["claude-code"] && agents["claude-code"].configDirs;
  const dirs = effectiveClaudeConfigDirs(entries).map(({ dir }) => claudeConfigDirKey(dir));
  return JSON.stringify(dirs.sort());
}
let _lastClaudeConfigDirWatcherKey = _claudeConfigDirWatcherKey(_settingsController.get("agents"));
_settingsController.subscribeKey("agents", (agents) => {
  if (_settingsController.isLocked()) return;
  const key = _claudeConfigDirWatcherKey(agents);
  if (key === _lastClaudeConfigDirWatcherKey) return;
  // Advance the baseline only after sync succeeds so a failure can be retried.
  _server.syncClaudeConfigDirWatchers();
  _lastClaudeConfigDirWatcherKey = key;
});
let _remoteSshInstallationIdentity = null;
let _remoteSshInstallationIdentityPromise = null;

async function initializeRemoteSshInstallationIdentity() {
  const remoteSsh = _settingsController.get("remoteSsh") || {};
  const persistedAuthorityPresent = hasPersistedRemoteAuthority(remoteSsh.profiles);
  const identity = loadOrCreateInstallationIdentity({
    userDataDir: app.getPath("userData"),
    expectedInstallId: remoteSsh.installId,
    persistedAuthorityPresent,
    safeStorage,
  });
  const result = await _settingsController.applyCommand("remoteSsh.applyInstallationIdentity", {
    installId: identity.installId,
    cloneRecoveryRequired: identity.cloneRecoveryRequired === true,
  });
  if (!result || result.status !== "ok") {
    throw new Error((result && result.message) || "failed to bind Remote SSH installation identity");
  }
  _remoteSshInstallationIdentity = Object.freeze(identity);
  if (identity.cloneRecoveryRequired) {
    console.warn("Clawd remote-ssh: local installation identity changed; remote profiles require redeploy");
  }
  if (!identity.strongStorage) {
    console.warn(`Clawd remote-ssh: installation binding uses weak storage backend (${identity.storageBackend})`);
  }
  return identity;
}

function ensureRemoteSshInstallationIdentity() {
  if (_remoteSshInstallationIdentity) {
    return Promise.resolve(_remoteSshInstallationIdentity);
  }
  if (_remoteSshInstallationIdentityPromise) {
    return _remoteSshInstallationIdentityPromise;
  }
  _remoteSshInstallationIdentityPromise = initializeRemoteSshInstallationIdentity()
    .finally(() => {
      _remoteSshInstallationIdentityPromise = null;
    });
  return _remoteSshInstallationIdentityPromise;
}

// Mirror of `_settingsController.get("lang")` so existing sync read sites in
// menu.js / state.js / etc. don't have to round-trip through the controller.
// Updated by the settings-effect-router subscriber below; never
// assign directly.
let lang = _settingsController.get("lang");
const translate = createTranslator(() => lang);

function getDashboardI18nPayload() {
  const dict = i18n[lang] || i18n.en;
  return { lang, translations: { ...dict } };
}

// First-run import of system-backed settings into prefs. The actual truth for
// `openAtLogin` lives in OS login items / autostart files; if we just trusted
// the schema default (false), an upgrading user with login-startup already
// enabled would silently lose it the first time prefs is saved. So on first
// boot after this field exists in the schema, copy the system value INTO prefs
// and mark it hydrated. After that, prefs is the source of truth and the
// openAtLogin pre-commit gate handles future writes back to the system.
//
// MUST run inside app.whenReady() — Electron's app.getLoginItemSettings() is
// only stable after the app is ready. MUST run before createWindow() so the
// first menu render reads the hydrated value.
function hydrateSystemBackedSettings() {
  if (_settingsController.get("openAtLoginHydrated")) return;
  let systemValue = false;
  try {
    systemValue = !!_readSystemOpenAtLogin();
  } catch (err) {
    console.warn("Clawd: failed to read system openAtLogin during hydration:", err && err.message);
  }
  const result = _settingsController.hydrate({
    openAtLogin: systemValue,
    openAtLoginHydrated: true,
  });
  if (result && result.status === "error") {
    console.warn("Clawd: openAtLogin hydration failed:", result.message);
  }
}

// First-run only: seed the UI language from the device locale. A brand-new
// install has no prefs file, so `lang` would otherwise sit at the schema default
// ("en") regardless of the user's OS language. Gated on _initialPrefsLoad.fresh
// (missing-file load) so a RETURNING user's chosen language is never touched.
// MUST run inside app.whenReady() — app.getLocale() is only stable after ready —
// and before createWindow() so the first menu/tray render is already localized.
function hydrateFreshInstallLanguage() {
  if (!_initialPrefsLoad || !_initialPrefsLoad.fresh) return;
  let detected = "en";
  try {
    detected = prefsModule.mapLocaleToLang(app.getLocale());
  } catch (err) {
    console.warn("Clawd: failed to detect device locale for language:", err && err.message);
    return;
  }
  if (detected && detected !== _settingsController.get("lang")) {
    _settingsController.applyUpdate("lang", detected);
  }
}

// Capture window/mini runtime state into the controller and write to disk.
// Replaces the legacy `savePrefs()` callsites — they used to read fresh
// `win.getBounds()` and `_mini.*` at save time, so we mirror that here.
function flushRuntimeStateToPrefs() {
  if (!win || win.isDestroyed()) return;
  const bounds = getPetWindowBounds();
  const theme = getActiveTheme();
  // #408: persist the frozen keep-size, not the live window bounds — otherwise a
  // bounds value inflated by a DPI flux gets saved and restored on relaunch.
  const isFrozenActive = keepSizeAcrossDisplaysCached && isProportionalMode();
  const persistPx = isFrozenActive
    ? getEffectiveCurrentPixelSize()
    : { width: bounds.width, height: bounds.height };
  // #408 round-2: also persist the frozen-origin work area (kept independent
  // of positionDisplay; see the schema comment on savedPixelWorkArea). Calling
  // getEffectiveCurrentPixelSize above already lazy-seeded the origin if it
  // wasn't seeded yet.
  const persistOriginWa = isFrozenActive
    ? (keepSizeFrozenOriginWa
        ? { width: keepSizeFrozenOriginWa.width, height: keepSizeFrozenOriginWa.height }
        : null)
    : null;
  _settingsController.applyBulk({
    x: bounds.x,
    y: bounds.y,
    positionSaved: true,
    positionThemeId: theme ? theme._id : "",
    positionVariantId: theme ? theme._variantId : "",
    positionDisplay: captureCurrentDisplaySnapshot(bounds),
    savedPixelWidth: persistPx.width,
    savedPixelHeight: persistPx.height,
    savedPixelWorkArea: persistOriginWa,
    size: currentSize,
    miniMode: _mini.getMiniMode(),
    miniEdge: _mini.getMiniEdge(),
    preMiniX: _mini.getPreMiniX(),
    preMiniY: _mini.getPreMiniY(),
  });
}

// Snapshot the display the pet is currently on so the next launch can tell
// whether the same physical monitor is still attached (see startup regularize
// logic below). Returns null if screen.* is unavailable — any truthy snapshot
// here unlocks the "trust saved position" path, so we fail closed.
function captureCurrentDisplaySnapshot(bounds) {
  try {
    const display = screen.getDisplayNearestPoint({
      x: Math.round(bounds.x + bounds.width / 2),
      y: Math.round(bounds.y + bounds.height / 2),
    });
    return buildDisplaySnapshot(display);
  } catch {
    return null;
  }
}

function safeConsoleError(...args) {
  try {
    console.error(...args);
  } catch (err) {
    try {
      const line = `${new Date().toISOString()} ${args.map((x) => String(x)).join(" ")}\n`;
      fs.appendFileSync(path.join(app.getPath("userData"), "clawd-main.log"), line);
    } catch {}
  }
}

// ── Theme loader ──
let companionPets = null;
let petActivity = null;
const themeLoader = require("./theme-loader");
const createCodexPetMain = require("./codex-pet-main");
const createOfficialThemeMain = require("./official-theme-main");
themeLoader.init(__dirname, app.getPath("userData"));
themeRuntime = createThemeRuntime({
  themeLoader,
  settingsController: _settingsController,
  fs,
  path,
  getRenderWindow: () => win,
  getHitWindow: () => hitWin,
  getStateRuntime: () => _state,
  getTickRuntime: () => _tick,
  getMiniRuntime: () => _mini,
  getAnimationOverridesRuntime: () => animationOverridesMain,
  getFadeSequencer: () => themeFadeSequencer,
  getSystemPrefersDark: () => nativeTheme.shouldUseDarkColors === true,
  getPetWindowBounds,
  applyPetWindowBounds,
  computeFinalDragBounds,
  clampToScreenVisual,
  flushRuntimeStateToPrefs,
  syncHitStateAfterLoad,
  syncRendererStateAfterLoad,
  syncHitWin,
  syncSessionHudVisibility: () => syncSessionHudVisibility(),
  startMainTick: () => startMainTick(),
  invalidateDisplayedVisual: (detail) => resetDisplayedVisualProjection(detail),
  refreshDisplayedVisualHitBoxes: () => refreshDisplayedVisualHitBoxes(),
  bumpAnimationOverridePreviewPosterGeneration,
  rebuildAllMenus: () => rebuildAllMenus(),
  isManagedTheme: (themeId) => codexPetMain && codexPetMain.isManagedTheme(themeId),
  isOfficialManagedTheme: (themeId) => !!(officialThemeMain && officialThemeMain.isManagedTheme(themeId)),
});
themeLoader.bindActiveThemeRuntime(themeRuntime);

function getActiveTheme() {
  return themeRuntime ? themeRuntime.getActiveTheme() : null;
}

let animationOverridesMain = null;
function bumpAnimationOverridePreviewPosterGeneration() {
  return animationOverridesMain && animationOverridesMain.bumpPreviewPosterGeneration();
}
function maybeDestroyIdleAnimationPreviewPosterWindow() {
  if (animationOverridesMain) animationOverridesMain.maybeDestroyIdlePreviewPosterWindow();
}

let roamFencePickerRuntime = null;
const settingsWindowRuntime = createSettingsWindowRuntime({
  app,
  BrowserWindow,
  fs,
  isWin,
  nativeTheme,
  path,
  discordDefaultAppIdPresent: !!discordPresenceSettings.DEFAULT_CLAWD_DISCORD_APP_ID,
  getPetWindowBounds: () => getPetWindowBounds(),
  getNearestWorkArea: (cx, cy) => getNearestWorkArea(cx, cy),
  getTextScale: (bounds) => effectiveTextScaleForKey(
    getDisplayKeyForBounds(bounds) || getSettingsDisplayKey()
  ),
  getSavedBounds: () => _settingsController.get("settingsWindowBounds"),
  onSaveBounds: (bounds) => _settingsController.applyUpdate("settingsWindowBounds", bounds),
  getTitle: () => translate("settingsWindowTitle"),
  onBeforeCreate: () => bumpAnimationOverridePreviewPosterGeneration(),
  // A replaced or crashed Settings page cannot send its preview-ending IPC.
  onRendererReset: () => { void settingsSizePreviewSession.cleanup(); },
  onBeforeClosed: () => {
    if (roamFencePickerRuntime) roamFencePickerRuntime.cancel();
    bumpAnimationOverridePreviewPosterGeneration();
    if (shortcutRuntime) shortcutRuntime.stopRecording();
    void settingsSizePreviewSession.cleanup();
    // The renderer-side rollback (slider blur / control dispose) rides IPC
    // and can't be trusted while the window is being torn down — without
    // this, closing mid-drag leaves the transient preview scale applied to
    // the display until the next commit or restart.
    endTextScalePreview();
  },
  onAfterClosed: () => {
    // An animation preview started from Settings outlives the window otherwise:
    // a state preview holds for the whole clip, up to a minute.
    if (animationOverridesMain) animationOverridesMain.cancelAnimationPreview();
    maybeDestroyIdleAnimationPreviewPosterWindow();
  },
});

const permissionAutomationConfirmationRuntime = createPermissionAutomationConfirmationRuntime({
  BrowserWindow,
  ipcMain,
  nativeTheme,
  screen,
  path,
  iconPath: settingsWindowRuntime.getIconPath(),
});

function getSettingsWindow() {
  return settingsWindowRuntime.getWindow();
}

// The file loader is shared by roam and Settings. A selection saved from the
// visual picker therefore updates the exact same last-known-good cache that a
// later walk reads; external tools keep using the same JSON contract.
const roamFenceLoader = createRoamFenceLoader();
const roamFenceSettings = createRoamFenceSettings({ loader: roamFenceLoader });
roamFencePickerRuntime = createRoamFencePicker({
  BrowserWindow,
  ipcMain,
  nativeTheme,
  screen,
  path,
  iconPath: settingsWindowRuntime.getIconPath(),
  getSettingsWindow,
  getPetWindowBounds: () => getPetWindowBounds(),
  getEffectivePetSize: (workArea) => getEffectiveCurrentPixelSize(workArea),
});

shortcutRuntime = createShortcutRuntime({
  ipcMain,
  globalShortcut,
  platform: process.platform,
  settingsController: _settingsController,
  getSettingsWindow,
  shortcutHandlers,
});

// The injected window/menu closures below are intentionally lazy. During
// startup before themeRuntime / win / Settings window / rebuildAllMenus exist,
// only the sync/summary/merge methods are safe to call.
codexPetMain = createCodexPetMain({
  app,
  BrowserWindow,
  dialog,
  fs,
  getActiveTheme: () => getActiveTheme(),
  getLang: () => lang,
  getMainWindow: () => win,
  getSettingsWindow,
  path,
  reloadActiveTheme: () => themeRuntime.reloadActiveTheme(),
  rebuildAllMenus: () => { companionPets?.invalidateThemes(); rebuildAllMenus(); },
  settingsController: _settingsController,
  shell,
  themeLoader,
});
const REGISTER_PROTOCOL_DEV_ARG = codexPetMain.REGISTER_PROTOCOL_DEV_ARG;

// Official downloadable themes: the catalog is fetched lazily, downloads go
// through manager-owned staging, and the final commit/uninstall run under the
// settings controller's shared `theme` lock. All window/menu closures are lazy.
officialThemeMain = createOfficialThemeMain({
  app,
  fs,
  net,
  path,
  themeLoader,
  settingsController: _settingsController,
  getActiveTheme: () => getActiveTheme(),
  waitForThemeReloadSettled: (opts) => themeRuntime.waitForThemeReloadSettled(opts),
  rebuildAllMenus: () => { companionPets?.invalidateThemes(); rebuildAllMenus(); },
  sendToSettingsWindow: (channel, payload) => broadcastSettingsWindow(channel, payload),
  getLang: () => lang,
});
// Startup crash recovery is intentionally narrow: only the manager's own
// download/staging roots, only strictly valid id/version/nonce names, only
// orphans older than the retention window.
try {
  const removedOrphans = officialThemeMain.cleanupOrphans();
  if (removedOrphans.length > 0) {
    console.log(`Clawd: cleared ${removedOrphans.length} stale official-theme artifact(s)`);
  }
  officialThemeMain.refreshInstalledScan();
} catch (err) {
  console.warn("Clawd: official theme startup cleanup failed:", err && err.message);
}

// Lenient load so a missing/corrupt user-selected theme can't brick boot.
// If lenient fell back to "clawd" OR the variant fell back to "default",
// hydrate prefs to match so the store stays truth.
//
// Startup runs BEFORE the window is ready, so we call the runtime's initial
// load path, not activateTheme (which requires ready windows) and not the
// setThemeSelection command (which goes through activateTheme). The runtime
// switch path via UI goes through setThemeSelection post-window-ready.
let _requestedThemeId = _settingsController.get("theme") || "clawd";
const _initialVariantMap = _settingsController.get("themeVariant") || {};
let _requestedVariantId = _initialVariantMap[_requestedThemeId] || "default";
const _initialThemeOverrides = _settingsController.get("themeOverrides") || {};
let _requestedThemeOverrides = _initialThemeOverrides[_requestedThemeId] || null;
let _startupCodexPetSyncSummary = codexPetMain.syncThemes(_requestedThemeId);
if (codexPetMain.summaryHasActiveOrphan(_startupCodexPetSyncSummary, _requestedThemeId)) {
  const orphanThemeId = _requestedThemeId;
  const nextVariantMap = { ...(_settingsController.get("themeVariant") || {}) };
  const nextOverrides = { ...(_settingsController.get("themeOverrides") || {}) };
  delete nextVariantMap[orphanThemeId];
  delete nextOverrides[orphanThemeId];

  _requestedThemeId = "clawd";
  _requestedVariantId = nextVariantMap[_requestedThemeId] || "default";
  _requestedThemeOverrides = nextOverrides[_requestedThemeId] || null;
  const result = _settingsController.hydrate({
    theme: _requestedThemeId,
    themeVariant: nextVariantMap,
    themeOverrides: nextOverrides,
  });
  if (result && result.status === "error") {
    console.warn("Clawd: Codex Pet active theme fallback hydrate failed:", result.message);
  }
  _startupCodexPetSyncSummary = codexPetMain.mergeSyncSummaries(
    _startupCodexPetSyncSummary,
    codexPetMain.syncThemes(_requestedThemeId)
  );
  codexPetMain.setLastSyncSummary(_startupCodexPetSyncSummary);
}
// Theme files can be briefly unreadable on the first launch after an update
// (#1295, exact trigger unconfirmed): give the startup read a small bounded
// retry before the fatal "Default theme 'clawd' not found".
const THEME_STARTUP_READ_ATTEMPTS = 5;
const THEME_STARTUP_RETRY_DELAYS_MS = [100, 250, 500, 1000];
const _loadedStartupTheme = themeRuntime.loadInitialTheme(_requestedThemeId, {
  variant: _requestedVariantId,
  overrides: _requestedThemeOverrides,
  readAttempts: THEME_STARTUP_READ_ATTEMPTS,
  retryDelaysMs: THEME_STARTUP_RETRY_DELAYS_MS,
});
if (_loadedStartupTheme._id !== _requestedThemeId || _loadedStartupTheme._variantId !== _requestedVariantId) {
  const nextVariantMap = { ...(_settingsController.get("themeVariant") || {}) };
  // Self-heal: store the resolved ids so next boot doesn't fall back again.
  nextVariantMap[_loadedStartupTheme._id] = _loadedStartupTheme._variantId;
  if (_loadedStartupTheme._id !== _requestedThemeId) {
    delete nextVariantMap[_requestedThemeId];
  }
  const result = _settingsController.hydrate({
    theme: _loadedStartupTheme._id,
    themeVariant: nextVariantMap,
  });
  if (result && result.status === "error") {
    console.warn("Clawd: theme hydrate after fallback failed:", result.message);
  }
}

// ── Pet window geometry / bounds runtime ──
// Geometry's startup/theme-swap fallback only. It must stay a pure read:
// Slot candidates commit to canonical state, so using one here would let a
// hit-window sync install a payload resolved from its own
// wall clock — the midnight/holiday race the canonical payload exists to end.
function getEffectivePetAccessoryPayloads(activeTheme = getActiveTheme()) {
  const snapshot = _settingsController.getSnapshot();
  const headId = getEffectivePetAccessoryIdForTheme({
    petAccessory: snapshot.petAccessory,
    holidayAccessoryEnabled: snapshot.holidayAccessoryEnabled,
    themeId: activeTheme && activeTheme._id,
  });
  const mouthId = getPetMouthAccessoryIdForTheme(
    snapshot.petMouthAccessory,
    activeTheme && activeTheme._id
  );
  return {
    head: buildPetAccessoryPayload(headId, activeTheme),
    mouth: buildPetMouthAccessoryPayload(mouthId, activeTheme),
  };
}

function getEffectivePetAccessoryIds() {
  const activeTheme = getActiveTheme();
  const canonical = getPetAccessorySlotsSnapshot(activeTheme);
  const payloads = canonical ? canonical.payloads : getEffectivePetAccessoryPayloads();
  return Object.freeze({
    head: payloads.head.id,
    mouth: payloads.mouth.id,
  });
}

function prepareCurrentAccessorySlotsDelivery(activeTheme = getActiveTheme()) {
  return preparePetAccessorySlotsDelivery(
    getEffectivePetAccessoryPayloads(activeTheme),
    activeTheme
  );
}

function deliverAccessorySlotsSnapshot(activeTheme = getActiveTheme()) {
  const delivery = prepareCurrentAccessorySlotsDelivery(activeTheme);
  const candidate = delivery.snapshot;
  const delivered = sendToRenderer("pet-accessory-slots-change", candidate);
  if (!finalizePetAccessorySlotsDelivery(delivery, delivered)) return false;
  const geometry = describeGeometrySync(syncHitWin());
  if (geometry.applied) {
    try { repositionAnchoredFloatingSurfaces(); } catch {}
  }
  return true;
}

// Composed accessory facing as the renderer actually applied it (mini-left
// stage XOR asset-direction stage). Defaults to unmirrored until the first
// report; that matches the pre-accessory-hitbox behaviour.
let _accessoryMirrored = false;
function setAccessoryMirrored(mirrored) {
  const next = !!mirrored;
  if (_accessoryMirrored === next) return;
  _accessoryMirrored = next;
  syncHitWin();
}

// A forced release asks the hit window to end the gesture first; this is how
// long main waits for its reply before finishing the gesture itself. A live
// window answers within a frame or two (the reply is its own IPC handler's
// synchronous stop), a stalled one never does. A reply that arrives later is
// harmless: main skips a late drag-end as already finished, a late
// end-drag-reaction is held while the pet is still falling, and otherwise
// ends a pose that has already ended. Such a late message cannot land on a
// newer gesture: IPC from one renderer arrives in order, so the reply
// precedes anything a later press in that document sends.
const STRANDED_DRAG_FINISH_GRACE_MS = 80;
let petInteractionIpc = null;
let strandedDragFinishTimer = null;
// The press that held the drag lock when the hit window last began loading a
// document. did-start-loading fires before any script of the new document can
// press, so a lock still held by this press at did-finish-load is a gesture
// stranded by the previous document.
let hitLoadStartedHolderPress = null;

// The hit window is told to end the gesture first; when it does not answer in
// time (stalled, or its document was replaced), main finishes the gesture the
// way its drag-end would have. The drag id names the gesture, so a window that
// did answer cannot have the same gesture finished twice; and the finish is
// bound to the press that held the lock when main asked, so a press that
// arrived since (a new document after a reload) keeps its own gesture.
function finishStrandedDragGesture(dragId) {
  if (strandedDragFinishTimer) clearTimeout(strandedDragFinishTimer);
  const holderPress = petInteractionIpc.currentDragLockHolderPress();
  strandedDragFinishTimer = setTimeout(() => {
    strandedDragFinishTimer = null;
    // Nothing is left to finish for a closing app or a destroyed pet window.
    if (isQuitting || !win || win.isDestroyed()) return;
    try {
      petInteractionIpc.finishDragGestureOnBehalf(dragId, holderPress);
    } catch (err) {
      safeConsoleError("Clawd: stranded drag finish failed:", err && err.message);
    }
  }, STRANDED_DRAG_FINISH_GRACE_MS);
}

const petWindowRuntime = createPetWindowRuntime({
  // Every stranded-lock release entry (bring to primary display, send to
  // display, manual hide) funnels through releaseStrandedDragLock and hence
  // through this hook: one full cross-process cleanup instead of each caller
  // reimplementing it.
  onStrandedDragLockReleased: (dragId, { finishGesture, documentReplaced } = {}) => {
    dragWatchdog.disarm();
    idlePaused = false;
    mouseOverPet = false;
    // An alive renderer with a phantom capture (its isDragging still true
    // because the closing event was swallowed) drops it through the normal
    // stop path, so gesture state, drag reaction and the input gate unwind.
    // After the document was replaced, a drag may already be running in the
    // new one and an id-less release would stop it: only a release by the old
    // drag's own id goes out then. Without a usable id the hit window is left
    // alone and main's own finish below ends the gesture.
    if (!documentReplaced || Number.isFinite(dragId)) sendToHitWin("force-drag-release", dragId);
    // The watchdog's stranded release and the reload recovery: a stalled input
    // window, or one whose document was replaced mid-drag, never answers, so
    // main finishes the gesture itself (final clamp, drop, drag pose ends
    // after landing). The user-invoked releases (bring to primary display,
    // send to display, hide) place the pet on purpose and only free the lock;
    // on Windows the drag pose ends at once, since a stalled hit window may
    // never answer the release.
    if (finishGesture) finishStrandedDragGesture(dragId);
    else if (isWin) sendRawToRenderer("end-drag-reaction");
  },
  screen,
  isWin,
  isMac,
  isLinux,
  windowsHitWindowFocusable: _hitWindowActivationRuntime.windowsHitWindowFocusable,
  linuxWindowType: LINUX_WINDOW_TYPE,
  topmostLevel: WIN_TOPMOST_LEVEL,
  getRenderWindow: () => win,
  getHitWindow: () => hitWin,
  getSettingsWindow: () => getSettingsWindow(),
  getActiveTheme: () => getActiveTheme(),
  getDisplayedVisual: () => getDisplayedVisualTuple(),
  getCurrentState: () => getDisplayedVisualTuple().displayState,
  getCurrentSvg: () => getDisplayedVisualTuple().file,
  getCurrentHitBox: () => getDisplayedVisualTuple().hitBox,
  getCurrentAccessoryPayloads: getEffectivePetAccessoryPayloads,
  getAccessoryMirrored: () => _accessoryMirrored,
  getMiniMode: () => _mini.getMiniMode(),
  getMiniTransitioning: () => _mini.getMiniTransitioning(),
  getMiniContainedSeam: () => _mini.getContainedSeam(),
  getMiniPeekOffset: () => _mini.getMiniPeekOffset(),
  getCurrentPixelSize: () => getCurrentPixelSize(),
  getEffectiveCurrentPixelSize: (workArea) => getEffectiveCurrentPixelSize(workArea),
  getAllowEdgePinning: () => allowEdgePinningCached,
  // #1275: gates creation-time and size-preview topmost writes; runtime-level
  // reassert paths gate themselves inside topmost-runtime.
  getAlwaysOnTop: () => getPetAlwaysOnTopEffective(),
  getPrimaryWorkAreaSafe: () => getPrimaryWorkAreaSafe(),
  getNearestWorkArea,
  sendToRenderer,
  keepOutOfTaskbar,
  repositionSessionHud: () => repositionSessionHud(),
  repositionAnchoredSurfaces: () => repositionAnchoredFloatingSurfaces(),
  // #640: hitbox changes without a window move (state switch, theme reload)
  // must re-answer the editing-overlap question. (Lazy — defined below.)
  syncImeEditingPetDodge: () => topmostRuntime.syncImeEditingPetDodge(),
  repositionFloatingBubbles: () => repositionFloatingBubbles(),
  showFloatingSurfacesForPet: () => floatingWindowRuntime.showFloatingSurfacesForPet(),
  hideFloatingSurfacesForPet: () => floatingWindowRuntime.hideFloatingSurfacesForPet({
    keepPending: bubblesOnlyModeCached,
  }),
  setFloatingSurfacesFullscreenSuppressed: (suppressed) => (
    floatingWindowRuntime.setFullscreenSuppressedForPet(suppressed, {
      includePermissionSurfaces: fullscreenAutoHideCached,
    })
  ),
  // Lazy-bound like isMiniAnimating below — topmostRuntime is constructed
  // after petWindowRuntime, but this closure only fires on a user gesture,
  // well after module load finishes. (#935 override latch)
  noteManualPetShow: () => {
    topmostRuntime.noteFullscreenAutoHideOverride();
    petActivity?.noteMainShownByUser();
    if (bubblesOnlyModeCached) _settingsController.applyUpdate("bubblesOnlyMode", false);
  },
  syncSessionHudVisibilityAndBubbles: () => syncSessionHudVisibilityAndBubbles(),
  syncPermissionShortcuts: () => syncPermissionShortcuts(),
  buildTrayMenu: () => buildTrayMenu(),
  buildContextMenu: () => buildContextMenu(),
  reapplyMacVisibility: () => reapplyMacVisibility(),
  reassertWinTopmost: (...args) => reassertWinTopmost(...args),
  scheduleHwndRecovery: () => scheduleHwndRecovery(),
  cloakInspector: _cloakInspector,
  isMiniAnimating: () => _mini.getIsAnimating(),
  // Issue #690 plan §4.3.10's fourth reconcile protection period (lazy-bound
  // like isMiniAnimating above — _roam is constructed after petWindowRuntime,
  // but this closure isn't invoked until well after module load finishes).
  isRoamAnimating: () => _roam.isRoamAnimating() || _gravity.isFalling(),
  isNearWorkAreaEdge: (bounds) => isNearWorkAreaEdge(bounds),
  flushRuntimeStateToPrefs: () => flushRuntimeStateToPrefs(),
  handleMiniDisplayChange: () => _mini.handleDisplayChange(),
  // Issue #690 plan §4.5 point 4.5-4: handleDisplayMetricsChanged() used to
  // silently swallow topology changes that land mid-mini-transition (the
  // `if (getMiniTransitioning()) return;` guard). Instead it now hands off to
  // mini.js so the change isn't lost — mini marks pendingTopologyMaterialize
  // and does exactly one final re-materialize against fresh topology at
  // whichever of its own three transition-end points comes next.
  notifyMiniTopologyChangedDuringTransition: () => _mini.notifyTopologyChangedDuringTransition(),
});

const dragWatchdog = createWinDragWatchdog({
  isWin,
  logError: safeConsoleError,
  onStrandedRelease: (dragId) => {
    if (petWindowRuntime.releaseStrandedDragLock(dragId, { finishGesture: true })) petWindowRuntime.syncHitWin();
  },
});

function getObjRect(bounds) {
  return petWindowRuntime.getObjRect(bounds);
}

function getAssetPointerPayload(bounds, point) {
  return petWindowRuntime.getAssetPointerPayload(bounds, point);
}

let win;
let hitWin;  // input window — small opaque rect over hitbox, receives all pointer events

// Tray icon flash state
let trayFlashTimer = null;
let trayFlashStopTimer = null;
let trayFlashNormalIcon = null;
let trayFlashHighlightIcon = null;
let tray = null;
let contextMenuOwner = null;
// Mirror of _settingsController.get("size") — initialized from disk, kept in
// sync by the settings subscriber. The legacy S/M/L → P:N migration runs
// inside createWindow() because it needs the screen API.
let currentSize = _settingsController.get("size");

// ── Proportional size mode ──
// currentSize = "P:<ratio>" means the pet occupies <ratio>% of the display long edge,
// so rotating the same monitor to portrait does not suddenly shrink the pet.
const PROPORTIONAL_RATIOS = [8, 10, 12, 15];

function isProportionalMode(size) {
  return typeof (size || currentSize) === "string" && (size || currentSize).startsWith("P:");
}

function getProportionalRatio(size) {
  return parseFloat((size || currentSize).slice(2)) || 10;
}

function getPixelSizeFor(sizeKey, overrideWa) {
  if (!isProportionalMode(sizeKey)) return SIZES[sizeKey] || SIZES.S;
  const ratio = getProportionalRatio(sizeKey);
  let wa = overrideWa;
  if (!wa && win && !win.isDestroyed()) {
    const { x, y, width, height } = getPetWindowBounds();
    wa = getNearestWorkArea(x + width / 2, y + height / 2);
  }
  if (!wa) wa = getPrimaryWorkAreaSafe() || SYNTHETIC_WORK_AREA;
  return getProportionalPixelSize(ratio, wa);
}

function getSizeSliderContext() {
  let wa = null;
  if (win && !win.isDestroyed()) {
    const { x, y, width, height } = getPetWindowBounds();
    wa = getNearestWorkArea(x + width / 2, y + height / 2);
  }
  if (!wa) wa = getPrimaryWorkAreaSafe() || SYNTHETIC_WORK_AREA;
  return resolveSizeSliderContext(
    currentSize, getEffectiveCurrentPixelSize(), wa,
    keepSizeAcrossDisplaysCached && isProportionalMode()
  );
}

function rebaseSizeToRealizedPixels() {
  const context = getSizeSliderContext();
  if (!context || context.synced) return;
  _deferredResizePet(formatSizeKey(context.ui));
}

function getCurrentPixelSize(overrideWa) {
  if (!isProportionalMode()) return SIZES[currentSize] || SIZES.S;
  return getPixelSizeFor(currentSize, overrideWa);
}

// #408: while keepSizeAcrossDisplays is ON, the frozen pixel size is held in
// memory (keepSizeFrozenPx) rather than re-read from win.getBounds() on every
// access. Re-reading the live bounds let a transiently-wrong value during a
// Windows sleep/wake DPI flux get laundered back through setBounds(), ratcheting
// the pet larger each cycle ("the longer it sleeps, the bigger it gets"). Seeded
// at launch and lazily on first use; cleared (→ re-seeded from the proportional
// size) whenever the size or the keepSize toggle changes.
let keepSizeFrozenPx = null;
// #408 round-2: track the *origin* display's work area alongside the frozen
// pixel size so a legitimate cross-display keep-size (set on a large display,
// later moved to a smaller one via "Send to display") is not mis-clamped on
// the next launch — positionDisplay tracks the LAST-FLUSH display, which after
// a send diverges from the actual frozen origin. Lifecycle mirrors
// keepSizeFrozenPx (lazy-seeded together, reset together, persisted together).
let keepSizeFrozenOriginWa = null;

function resetKeepSizeFrozen() {
  keepSizeFrozenPx = null;
  keepSizeFrozenOriginWa = null;
}

function snapshotKeepSizeOriginWa(wa) {
  if (!wa || typeof wa !== "object") return null;
  const w = Number(wa.width);
  const h = Number(wa.height);
  if (!Number.isFinite(w) || w <= 0) return null;
  if (!Number.isFinite(h) || h <= 0) return null;
  return { width: w, height: h };
}

function getEffectiveCurrentPixelSize(overrideWa) {
  if (keepSizeAcrossDisplaysCached && isProportionalMode()) {
    // #408: seed from the CURRENT display's proportional size, never from an
    // overrideWa — callers like sendToDisplay/bringPetToPrimaryDisplay pass a
    // *target* display's work area, and seeding from that would freeze the
    // pet at the target's proportional size instead of its realized size.
    if (!keepSizeFrozenPx) {
      // Mirror getPixelSizeFor's wa resolution so the captured origin matches
      // the display we actually sized from.
      let seedWa = null;
      if (win && !win.isDestroyed()) {
        const { x, y, width, height } = getPetWindowBounds();
        seedWa = getNearestWorkArea(x + width / 2, y + height / 2);
      }
      if (!seedWa) seedWa = getPrimaryWorkAreaSafe() || SYNTHETIC_WORK_AREA;
      keepSizeFrozenPx = getProportionalPixelSize(getProportionalRatio(), seedWa);
      keepSizeFrozenOriginWa = snapshotKeepSizeOriginWa(seedWa);
    }
    return { width: keepSizeFrozenPx.width, height: keepSizeFrozenPx.height };
  }
  return getCurrentPixelSize(overrideWa);
}
let contextMenu;
let doNotDisturb = false;
let quotaAlertsRuntime = null;
let isQuitting = false;
let quitCleanupStarted = false;
let appQuitDrainStarted = false;
let appQuitDrainReady = false;
// Mirror caches: kept in sync with the settings store via settings-effect-router
// further down. Read freely; never assign
// directly (writes go through ctx setters → controller.applyUpdate).
let showTray = _settingsController.get("showTray");
let showDock = _settingsController.get("showDock");
let manageClaudeHooksAutomatically = _settingsController.get("manageClaudeHooksAutomatically");
let autoStartWithClaude = _settingsController.get("autoStartWithClaude");
let openAtLogin = _settingsController.get("openAtLogin");
let bubbleFollowPet = _settingsController.get("bubbleFollowPet");
let bubbleFollowPreference = _settingsController.get("bubbleFollowPreference");
let bubbleFixedCorner = _settingsController.get("bubbleFixedCorner");
let sessionHudEnabled = _settingsController.get("sessionHudEnabled");
let sessionStatusBadgeEnabled = _settingsController.get("sessionStatusBadgeEnabled");
let sessionHudShowStateLabels = _settingsController.get("sessionHudShowStateLabels");
let sessionHudStateLabelStyle = _settingsController.get("sessionHudStateLabelStyle");
let sessionHudShowElapsed = _settingsController.get("sessionHudShowElapsed");
let sessionHudShowContextUsage = _settingsController.get("sessionHudShowContextUsage");
let sessionHudShowQuota = _settingsController.get("sessionHudShowQuota");
let quotaRingDisplayMode = _settingsController.get("quotaRingDisplayMode");
let quotaRingShownProviders = _settingsController.get("quotaRingShownProviders");
let quotaRingHiddenProviders = _settingsController.get("quotaRingHiddenProviders");
let claudeQuotaCollectionEnabled = _settingsController.get("claudeQuotaCollectionEnabled");
let deepseekBalanceCollectionEnabled = _settingsController.get("deepseekBalanceCollectionEnabled");
let kimiQuotaCollectionEnabled = _settingsController.get("kimiQuotaCollectionEnabled");
let quotaMergeSources = _settingsController.get("quotaMergeSources");
let sessionHudCleanupDetached = _settingsController.get("sessionHudCleanupDetached");
let sessionHudHideCompletedCodexEphemeral = _settingsController.get("sessionHudHideCompletedCodexEphemeral");
let sessionHudHideActiveCodexEphemeral = _settingsController.get("sessionHudHideActiveCodexEphemeral");
let sessionHudPinned = _settingsController.get("sessionHudPinned");
let sessionStaleMs = _settingsController.get("sessionStaleMs");
let workingStaleMs = _settingsController.get("workingStaleMs");
let codexWorkingStaleMs = _settingsController.get("codexWorkingStaleMs");
let detachedIdleStaleMs = _settingsController.get("detachedIdleStaleMs");
let soundMuted = _settingsController.get("soundMuted");
let soundVolume = _settingsController.get("soundVolume");
let lowPowerIdleMode = _settingsController.get("lowPowerIdleMode");
let keepAwakeWhileWorking = _settingsController.get("keepAwakeWhileWorking");
let petTint = _settingsController.get("petTint");
let allowEdgePinningCached = _settingsController.get("allowEdgePinning");
let disableMiniModeCached = _settingsController.get("disableMiniMode");
let eyeTrackingEnabledCached = _settingsController.get("eyeTrackingEnabled");
let keepSizeAcrossDisplaysCached = _settingsController.get("keepSizeAcrossDisplays");
let fullscreenOverlayCached = _settingsController.get("fullscreenOverlay");
let fullscreenAutoHideCached = _settingsController.get("fullscreenAutoHide");
let bubblesOnlyModeCached = _settingsController.get("bubblesOnlyMode");
// #1275: master always-on-top preference for the pet body.
let petAlwaysOnTopCached = _settingsController.get("petAlwaysOnTop");
const petAlwaysOnTopAtStartup = petAlwaysOnTopCached;
function getPetAlwaysOnTopEffective() {
  return isMac ? petAlwaysOnTopAtStartup : petAlwaysOnTopCached;
}
let textScale = _settingsController.get("textScale");
let textScaleByDisplay = _settingsController.get("textScaleByDisplay");
// Transient slider-drag override for ONE display — the one the settings
// window sits on (what you see is what you tune). Applied to live windows but
// never written to the store; cleared on commit (mirror setters) or rollback
// (endTextScalePreview).
let textScalePreview = null; // { key: string, value: number }

function getDisplayKeyForBounds(bounds) {
  if (!bounds) return null;
  try {
    const display = screen.getDisplayMatching(bounds);
    return display && display.id != null ? String(display.id) : null;
  } catch {
    return null;
  }
}

function getPetDisplayKey() {
  // Resolve from the pet's CENTER POINT, not the window rect: the pet windows
  // use enableLargerThanScreen and can overhang display edges, which makes
  // getDisplayMatching unstable. Nearest-point matches the same anchor the
  // bubble/HUD geometry uses (getNearestWorkArea of the pet center), so the
  // zoom value and the layout always agree on which display they are on.
  try {
    const bounds = getPetWindowBounds();
    if (!bounds) return null;
    const point = {
      x: Math.round(bounds.x + bounds.width / 2),
      y: Math.round(bounds.y + bounds.height / 2),
    };
    const display = screen.getDisplayNearestPoint(point);
    return display && display.id != null ? String(display.id) : null;
  } catch {
    return null;
  }
}

function getWindowDisplayKey(win) {
  if (!win || typeof win.isDestroyed !== "function" || win.isDestroyed()) return null;
  try { return getDisplayKeyForBounds(win.getBounds()); } catch { return null; }
}

function getSettingsDisplayKey() {
  return getWindowDisplayKey(settingsWindowRuntime.getWindow()) || getPetDisplayKey();
}

function effectiveTextScaleForKey(key) {
  if (textScalePreview && key && textScalePreview.key === key) {
    return clampTextScale(textScalePreview.value);
  }
  return resolveTextScaleForKey(textScaleByDisplay, textScale, key);
}

// Pet-anchored floating windows (permission bubbles, update bubble, session
// HUD) all read the scale of whichever display the pet is on right now.
function getTextScaleForPetWindows() {
  return effectiveTextScaleForKey(getPetDisplayKey());
}

// textScale changed (commit, preview tick, or display change): the resizable
// windows re-zoom themselves against their own display, and the pet-anchored
// floating windows re-resolve scale + re-inject zoom inside their reposition
// paths (applyZoomToWindow memoizes, so this is cheap to call broadly).
function applyTextScaleNow() {
  try {
    if (settingsWindowRuntime && typeof settingsWindowRuntime.applyTextScaleToWindow === "function") {
      settingsWindowRuntime.applyTextScaleToWindow();
    }
  } catch (err) {
    console.warn("Clawd: settings window text scale failed:", err && err.message);
  }
  try {
    if (_dashboard && typeof _dashboard.applyTextScaleToWindow === "function") {
      _dashboard.applyTextScaleToWindow();
    }
  } catch (err) {
    console.warn("Clawd: dashboard text scale failed:", err && err.message);
  }
  repositionAnchoredFloatingSurfaces();
}

function previewTextScale(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    textScalePreview = null;
  } else {
    const key = getSettingsDisplayKey();
    textScalePreview = key ? { key, value: clampTextScale(n) } : null;
  }
  applyTextScaleNow();
  return { status: "ok" };
}

function endTextScalePreview() {
  if (!textScalePreview) return { status: "ok", noop: true };
  textScalePreview = null;
  applyTextScaleNow();
  return { status: "ok" };
}

function getRuntimeBubblePolicy(kind) {
  return getBubblePolicy(_settingsController.getSnapshot(), kind);
}

function getAllBubblesHidden() {
  return isAllBubblesHidden(_settingsController.getSnapshot());
}

let macHideController = null; // macOS app-hidden ↔ pet visibility bridge (#416); created in whenReady
// Shared mac prep for any manual "show / move the pet" entry point (tray,
// shortcut, bring-to-primary): release OS-hide ownership so a later
// activate/unhide won't falsely restore, and if the app is OS-hidden, unhide it
// first to avoid a "window shown but app still hidden" limbo.
function prepManualPetVisibility() {
  if (macHideController) macHideController.noteManualChange();
  if (isMac && petWindowRuntime.isPetHidden() && typeof app.isHidden === "function" && app.isHidden()) {
    try { app.show(); } catch (_) {}
  }
}
function togglePetVisibility() {
  prepManualPetVisibility();
  // #1382: during meeting mode the pet is hidden on purpose, so the toggle
  // means "show it": end the meeting, then apply the user's show intent to
  // clear fullscreen auto-hide too (the meeting's own restore preserves it).
  if (meetingMode.noteUserOverride("pet-shown")) {
    return petWindowRuntime.setPetHidden(false);
  }
  return petWindowRuntime.togglePetVisibility();
}
// Explicit-direction variant for the menus: the Show/Hide Pet items apply the
// intent their label carried when the menu was built, so a state change that
// lands while the menu is open degrades to a no-op instead of inverting the
// action (see menu.js).
function setPetVisibility(visible) {
  prepManualPetVisibility();
  if (visible) meetingMode.noteUserOverride("pet-shown");
  return petWindowRuntime.setPetHidden(!visible);
}
function enterBubblesOnlyMode() {
  prepManualPetVisibility();
  const wasHidden = petWindowRuntime.isPetHidden();
  petWindowRuntime.setPetHidden(true);
  // An earlier Hide Pet makes setPetHidden a no-op, so restore its bubbles explicitly.
  if (wasHidden) floatingWindowRuntime.hideFloatingSurfacesForPet({ keepPending: true });
}
function bringPetToPrimaryDisplay() {
  if (petWindowRuntime.isPetEffectivelyHidden() && !_mini.getMiniMode() && !_mini.getMiniTransitioning()) {
    meetingMode.noteUserOverride("pet-shown");
  }
  prepManualPetVisibility();
  const result = petWindowRuntime.bringPetToPrimaryDisplay();
  // Gravity on: the centered pet drops to the floor of the primary display.
  _gravity.startFall();
  return result;
}

function sendRawToRenderer(channel, ...args) {
  if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return false;
  win.webContents.send(channel, ...args);
  return true;
}

function inferVisualSource(displayState, file) {
  return displayState === "idle" && file !== _state.getCurrentSvg()
    ? "idle-animation"
    : "state";
}

// Last free-roam walk heading sent to the renderer (roam visuals face right).
let roamHeadingLeft = false;
// Last pet screen side sent to the renderer; decides the mirror of idle
// animations that opt in with mirrorOnRightSide.
let petOnRightSide = false;

function syncPetScreenSide() {
  const bounds = getPetWindowBounds();
  if (!bounds) return;
  const cx = bounds.x + bounds.width / 2;
  const wa = getNearestWorkArea(cx, bounds.y + bounds.height / 2);
  if (!wa) return;
  petOnRightSide = cx > wa.x + wa.width / 2;
  // Sent unconditionally: a reloaded renderer starts back at "left".
  sendRawToRenderer("pet-screen-side", petOnRightSide);
}

function requestDisplayedVisual(displayState, file, options = {}) {
  if (!displayedVisualProjection) return null;
  const activeTheme = getActiveTheme();
  // Re-sampled on every idle request, so a drag or roam since the last idle
  // animation is picked up before the next one starts.
  if (displayState === "idle") syncPetScreenSide();
  // A mirrored visual (left mini edge, leftward roam) may show a variant with
  // pre-mirrored glyphs (theme mirroredFiles). It shares the original's
  // silhouette, so the hit box still comes from the original file.
  const visualFile = resolveMirroredFile(activeTheme, file, isVisualMirrored(activeTheme, displayState, {
    miniMode: _mini.getMiniMode(),
    miniEdge: _mini.getMiniEdge(),
    roamHeadingLeft,
    file,
    petOnRightSide,
  }));
  return displayedVisualProjection.request({
    themeId: activeTheme && activeTheme._id,
    logicalState: options.logicalState || _state.getCurrentState(),
    displayState,
    file: visualFile,
    hitBox: _state.resolveHitBoxForSvg(file),
    source: options.source || inferVisualSource(displayState, file),
    restartAnimation: options.restartAnimation === true,
    deliver: options.deliver || ((payload) => sendRawToRenderer("state-change", payload)),
    onLogicalSettlement: options.onLogicalSettlement,
  });
}

function refreshIdleVisualAfterDrag() {
  if (!displayedVisualProjection || _state.getCurrentState() !== "idle") return null;
  const snapshot = displayedVisualProjection.getSnapshot();
  const visual = snapshot.requested || snapshot.committed;
  // Reactions restore their visual themselves. Do not interrupt a click
  // reaction that started during the drag or replace a transitional visual.
  if (!visual || visual.displayState !== "idle" || visual.source === "reaction") return null;
  const file = _state.getCurrentSvg();
  if (!getRightSideMirrorFiles(getActiveTheme()).includes(file)) return null;
  // A theme without a drag reaction keeps its resting sprite throughout the
  // drag. Re-request after the final clamp so side, glyph variant and hitbox
  // go through the same path as the initial idle request.
  return requestDisplayedVisual("idle", file);
}

function resetDisplayedVisualProjection(detail = "projection-reset", options = {}) {
  if (!displayedVisualProjection) return false;
  const activeTheme = getActiveTheme();
  displayedVisualProjection.reset({
    themeId: activeTheme && activeTheme._id,
    logicalState: _state.getCurrentState(),
    detail,
    preserveCommitted: options.preserveCommitted === true,
  });
  if (options.preserveCommitted !== true) {
    lastAppliedVisualGeneration = 0;
    lastDiscordPresenceVisual = null;
  }
  return true;
}

function refreshDisplayedVisualHitBoxes() {
  if (!displayedVisualProjection) return false;
  const refreshed = displayedVisualProjection.refreshHitBoxes(
    (file) => _state.resolveHitBoxForSvg(file)
  );
  if (!refreshed) return false;
  lastAppliedVisualGeneration = 0;
  return syncDisplayedVisualGeometry();
}

function refreshDisplayedVisualForLowPowerMode() {
  const activeTheme = getActiveTheme();
  const state = _state.getCurrentState();
  const file = _state.getCurrentSvg();
  const override = activeTheme
    && activeTheme.rendering
    && activeTheme.rendering.lowPowerStaticImageOverrides
    && activeTheme.rendering.lowPowerStaticImageOverrides[state];
  if (!override || override.from !== file || !override.to) return false;
  return !!requestDisplayedVisual(state, file, {
    logicalState: state,
    source: "state",
  });
}

function isVisualGenerationCurrent(visualGeneration) {
  if (!displayedVisualProjection || !Number.isSafeInteger(visualGeneration)) return false;
  const snapshot = displayedVisualProjection.getSnapshot();
  const current = snapshot.requested || snapshot.committed;
  return !!(current && current.visualGeneration === visualGeneration);
}

function resolveDragReactionFile(direction) {
  const theme = getActiveTheme();
  const drag = theme && theme.reactions && theme.reactions.drag;
  if (!drag || typeof drag !== "object") return null;
  if (direction === "left" && typeof drag.fileLeft === "string") return drag.fileLeft;
  if (direction === "right" && typeof drag.fileRight === "string") return drag.fileRight;
  return typeof drag.file === "string" ? drag.file : null;
}

function requestDragReaction(direction) {
  // Ignore queued moves from a gesture that main already released.
  if (isWin && !petWindowRuntime.isDragLocked()) return null;
  const normalizedDirection = direction === "left" || direction === "right" ? direction : null;
  const file = resolveDragReactionFile(normalizedDirection);
  if (!file) return null;
  const snapshot = displayedVisualProjection.getSnapshot();
  const activeReaction = snapshot.requested || snapshot.committed;
  if (activeReaction && activeReaction.source === "reaction" && activeReaction.file === file) {
    sendRawToRenderer("start-drag-reaction", null, normalizedDirection);
    return activeReaction;
  }
  return requestDisplayedVisual(_state.getCurrentState(), file, {
    source: "reaction",
    deliver: (payload) => sendRawToRenderer("start-drag-reaction", payload, normalizedDirection),
  });
}

function requestClickReaction(file, duration) {
  const activeTheme = getActiveTheme();
  if (!activeTheme || !collectRequiredAssetFiles(activeTheme).includes(file)) return null;
  const safeDuration = Number.isFinite(duration) ? Math.max(0, duration) : 0;
  return requestDisplayedVisual(_state.getCurrentState(), file, {
    source: "reaction",
    deliver: (payload) => sendRawToRenderer("play-click-reaction", payload, safeDuration),
  });
}

// The renderer's released-pose fallback (a lost state reply, or media that
// failed) swaps its file itself, without a visual request, so the projection
// would keep naming the drag pose and its hit box. The renderer names the file
// it is loading; only its two fallback targets are accepted.
//
// Accept it only while the released drag pose is still main's latest intent.
// A renderer load failure leaves it so: the pending request is cleared and the
// drag pose stays committed. A lost state reply stays pending instead, and the
// projection's own settlement timeout re-requests it. Any newer intent has
// either a request in flight or another visual committed.
function requestReleasedPoseFallbackVisual(file) {
  if (typeof file !== "string" || !file || _mini.getMiniMode() || _mini.getMiniTransitioning()) return false;
  if (petWindowRuntime.isDragLocked()) return false;
  const snapshot = displayedVisualProjection?.getSnapshot();
  if (!snapshot || snapshot.requested) return false;
  const theme = getActiveTheme();
  if (!isThemeDragReactionVisual(snapshot.committed, theme)) return false;
  const state = _state.getCurrentState();
  // Known limit: a mirrored variant, a low-power static substitute or an
  // idle-animation file is refused here; the projection then keeps the drag
  // file until the next state change, as before.
  if (file === _state.getCurrentSvg()) {
    return !!requestDisplayedVisual(state, file, { logicalState: state });
  }
  const initialIdleFile = getIdleVisualChoice() || (theme && theme.states && theme.states.idle?.[0]);
  if (file !== initialIdleFile) return false;
  return !!requestDisplayedVisual("idle", file, { logicalState: state });
}

function isThemeDragReactionVisual(visual, theme) {
  const drag = theme?.reactions?.drag;
  return !!(drag && visual?.source === "reaction" && visual.themeId === theme._id
    && visual.file && [drag.file, drag.fileLeft, drag.fileRight].includes(visual.file));
}

// state.js has already recorded the new logical state. Do not supersede a
// physical drag with a routine state refresh: a two-argument state-change
// without options. A state-change with options is an explicit request (restart
// the animation, a settlement callback) and skips this filter. That includes
// resume-from-reaction carrying { resumeFromReaction: true }: the drag lock it
// sees may already belong to the next press, which never ends a drag, so
// nothing else would deliver the state. A drag's resume from an earlier
// gesture is dropped by the resume-from-reaction handler in
// pet-interaction-ipc.js while the lock is still held by a press that has
// started its drag pose; one that arrives after that press has released is
// not dropped, and reaches this filter as an explicit request.
function keepHeldDragForRefresh(state, file) {
  if (!isWin || !["idle", "working", "thinking"].includes(state)
      || !petWindowRuntime.isDragLocked() || doNotDisturb || pendingPermissions.length
      || petWindowRuntime.isPetEffectivelyHidden() || _mini.getMiniMode() || _mini.getMiniTransitioning()
      || themeRuntime.isReloadInProgress() || _state.isSettingsPreviewVisual()
      || state !== _state.getCurrentState() || file !== _state.getCurrentSvg()) return false;

  const snapshot = displayedVisualProjection?.getSnapshot();
  const active = snapshot?.requested || snapshot?.committed;
  return isThemeDragReactionVisual(active, getActiveTheme());
}

function sendToRenderer(channel, ...args) {
  if (channel === "pet-hidden-change") companionPets?.sync();
  if (channel === "state-change") {
    companionPets?.scheduleSync();
    const isRoutineRefresh = args.length === 2;
    if (isRoutineRefresh && keepHeldDragForRefresh(args[0], args[1])) return;
    return requestDisplayedVisual(args[0], args[1], args[2] || {});
  }
  if (channel === "pet-outfit-change" || channel === "pet-tint-change") {
    // The next preload must see live wardrobe changes even after a crash.
    const config = rendererConfigChannel.getPetConfig();
    const key = channel === "pet-outfit-change" ? "petOutfitPayload" : "petTintPayload";
    if (config) rendererConfigChannel.setPetConfig({ ...config, [key]: args[0] });
  }
  return sendRawToRenderer(channel, ...args);
}
function sendToHitWin(channel, ...args) {
  if (hitWin && !hitWin.isDestroyed()) hitWin.webContents.send(channel, ...args);
}
function broadcastSettingsWindow(channel, payload) {
  try {
    const settingsWin = getSettingsWindow();
    if (!settingsWin || settingsWin.isDestroyed()) return;
    if (!settingsWin.webContents || settingsWin.webContents.isDestroyed()) return;
    settingsWin.webContents.send(channel, payload);
  } catch {}
}

let lastQuotaRingProvidersWindow = null;
let lastQuotaRingProvidersSignature = null;
function broadcastQuotaRingProviders(snapshot) {
  const settingsWin = getSettingsWindow();
  if (!settingsWin || settingsWin.isDestroyed()
    || !settingsWin.webContents || settingsWin.webContents.isDestroyed()) {
    lastQuotaRingProvidersWindow = null;
    lastQuotaRingProvidersSignature = null;
    return;
  }
  const providers = _ringGeom.listQuotaRingProviders(
    snapshot, quotaRingHiddenProviders, quotaRingShownProviders
  );
  const signature = JSON.stringify(providers);
  if (settingsWin === lastQuotaRingProvidersWindow
    && signature === lastQuotaRingProvidersSignature) return;
  broadcastSettingsWindow("settings:quota-ring-providers-changed", providers);
  lastQuotaRingProvidersWindow = settingsWin;
  lastQuotaRingProvidersSignature = signature;
}

let lastDeepseekBalanceStatusWindow = null;
let lastDeepseekBalanceStatusSignature = null;
function broadcastDeepseekBalanceStatus() {
  const settingsWin = getSettingsWindow();
  if (!settingsWin || settingsWin.isDestroyed()
      || !settingsWin.webContents || settingsWin.webContents.isDestroyed()) {
    lastDeepseekBalanceStatusWindow = null;
    lastDeepseekBalanceStatusSignature = null;
    return;
  }
  const status = _deepseekBalanceRuntime.getStatus();
  const signature = JSON.stringify(status);
  if (settingsWin === lastDeepseekBalanceStatusWindow
      && signature === lastDeepseekBalanceStatusSignature) return;
  broadcastSettingsWindow("settings:deepseek-balance-status-changed", status);
  lastDeepseekBalanceStatusWindow = settingsWin;
  lastDeepseekBalanceStatusSignature = signature;
}

function getThemeSoundPreloadUrls() {
  const urls = [];
  for (const name of ["complete", "confirm"]) {
    const url = themeRuntime.getSoundUrl(name);
    if (url && !urls.includes(url)) urls.push(url);
  }
  return urls;
}

function syncSoundPreloads() {
  const urls = getThemeSoundPreloadUrls();
  if (urls.length) sendToRenderer("preload-sounds", { urls });
}

function setViewportOffsetY(offsetY) { return petWindowRuntime.setViewportOffsetY(offsetY); }
function getPetWindowBounds() { return petWindowRuntime.getPetWindowBounds(); }
// Issue #690 Phase 3: mini's per-frame applyMiniFrameBounds() needs opts
// (workArea/edgeContext/assertNoYOffset) to actually reach
// petWindowRuntime.applyPetWindowBounds() — this wrapper used to silently
// drop a second argument, which would have made assertNoYOffset a no-op.
function applyPetWindowBounds(bounds, opts) { return petWindowRuntime.applyPetWindowBounds(bounds, opts); }
// PR #751 Codex deep review, rework batch A (coordinator-attributed fix):
// this sibling wrapper had the exact same 2-param bug applyPetWindowBounds
// above was fixed for — topmost-runtime.js's applyFreshNudge() (#525) calls
// applyPetWindowPosition(x, y, { force: true }) specifically so the
// compositor-refresh nudge writes natively even when the materialized
// physical rect already matches current live bounds, but this wrapper
// silently dropped that third argument, making force:true a no-op.
function applyPetWindowPosition(x, y, opts) { return petWindowRuntime.applyPetWindowPosition(x, y, opts); }

function syncHitStateAfterLoad() {
  sendToHitWin("hit-state-sync", {
    currentState: _state.getCurrentState(),
    miniMode: _mini.getMiniMode(),
    dndEnabled: doNotDisturb,
  });
}

function syncRendererStateAfterLoad({ includeStartupRecovery = true, restoreVisualOnly = false } = {}) {
  syncSoundPreloads();
  const activeTheme = getActiveTheme();
  const tintId = getPetTintIdForTheme(petTint, activeTheme && activeTheme._id);
  sendToRenderer("pet-tint-change", resolvePetTintPayload(tintId, activeTheme));
  sendToRenderer("pet-outfit-change", resolvePetOutfitPayload(_settingsController.get("petOutfit"), activeTheme));
  deliverAccessorySlotsSnapshot(activeTheme);
  sendToRenderer("low-power-idle-mode-change", lowPowerIdleMode);
  // A reloaded renderer starts with the switch off and no power reading; this
  // makes it subscribe to the battery again when the switch is on.
  sendToRenderer("deep-sleep-animation-on-ac-change", _settingsController.get("deepSleepAnimationOnAc") === true);
  sendToRenderer("pet-hidden-change", petWindowRuntime.isPetEffectivelyHidden());
  if (_mini.getMiniMode()) {
    sendToRenderer("mini-mode-change", true, _mini.getMiniEdge());
    // mini-clip is a renderer inline style — a renderer/theme reload (and
    // startup recovery) drops it. Re-send the current seam clip so a
    // contained mini stays clipped instead of bleeding onto the neighbour.
    _mini.syncContainedClip();
  }
  if (restoreVisualOnly) {
    // #1461: state may have advanced during navigation. Repaint the current
    // selection without re-entering applyState (sounds, timers, hit reactions).
    // Reloading drops old reaction timers and the new page cancels any reaction
    // it has, so no resume-from-reaction will arrive.
    idlePaused = false;
    if (doNotDisturb) sendToRenderer("dnd-change", true);
    sendToRenderer("roam-heading", roamHeadingLeft);
    requestDisplayedVisual(_state.getCurrentState(), _state.getCurrentSvg());
    setForceEyeResend(true);
    _tick.resetPointerBridge();
    return;
  }
  if (doNotDisturb) {
    sendToRenderer("dnd-change", true);
    if (_mini.getMiniMode()) {
      applyState("mini-sleep");
    } else {
      applyState("sleeping");
    }
    return;
  }
  if (_mini.getMiniMode()) {
    applyState("mini-idle");
    return;
  }

  // Theme hot-reload path (override tweak / variant swap): re-render whatever
  // we were already showing. Going through resolveDisplayState() here flashes
  // "working/typing" when sessions Map still holds a stale session whose
  // state hasn't been stale-downgraded yet — currentState already reflects
  // the user-visible state before reload and stays authoritative.
  if (!includeStartupRecovery) {
    const prev = _state.getCurrentState();
    applyState(prev, getSvgOverride(prev));
    return;
  }

  if (sessions.size > 0) {
    const resolved = resolveDisplayState();
    applyState(resolved, getSvgOverride(resolved));
    return;
  }

  applyState("idle", getSvgOverride("idle"));

  setTimeout(() => {
    if (sessions.size > 0 || doNotDisturb) return;
    detectRunningAgentProcesses((found) => {
      if (found && sessions.size === 0 && !doNotDisturb) {
        _startStartupRecovery();
        resetIdleTimer();
      }
    });
  }, 5000);
}

// ── Sound playback ──
let lastSoundTime = 0;
const SOUND_COOLDOWN_MS = 10000;

function playSound(name) {
  if (soundMuted || doNotDisturb) return;
  const now = Date.now();
  if (now - lastSoundTime < SOUND_COOLDOWN_MS) return;
  const url = themeRuntime.getSoundUrl(name);
  if (!url) return;
  lastSoundTime = now;
  sendToRenderer("play-sound", { url, volume: soundVolume });
}

function resetSoundCooldown() {
  lastSoundTime = 0;
}

function stopTrayFlash() {
  if (trayFlashTimer) {
    clearInterval(trayFlashTimer);
    trayFlashTimer = null;
  }
  if (trayFlashStopTimer) {
    clearTimeout(trayFlashStopTimer);
    trayFlashStopTimer = null;
  }
  const t = _menu.getTray ? _menu.getTray() : null;
  if (t && trayFlashNormalIcon) {
    t.setImage(trayFlashNormalIcon);
  }
}

function flashTaskbar() {
  if (doNotDisturb) return;
  if (!_settingsController.get("flashTaskbarOnComplete")) return;

  const tray = _menu.getTray ? _menu.getTray() : null;
  if (!tray) return;

  // Cache the normal icon on first call
  if (!trayFlashNormalIcon) {
    trayFlashNormalIcon = loadTrayNormalIcon({
      nativeImage,
      platform: process.platform,
      templatePath: path.join(__dirname, "../assets/tray-iconTemplate.png"),
      iconPath: path.join(__dirname, "../assets/icon.png"),
    });
  }

  // Cache the completion icon on first call. macOS uses a dedicated Template
  // pair in the same 18pt slot; Windows/Linux retain the 32px orange dot.
  if (!trayFlashHighlightIcon) {
    trayFlashHighlightIcon = loadTrayFlashIcon({
      nativeImage,
      platform: process.platform,
      flashPath: path.join(__dirname, "../assets/tray-icon-flash.png"),
      flashTemplatePath: path.join(__dirname, "../assets/tray-icon-flashTemplate.png"),
      fileExists: (p) => fs.existsSync(p),
    });
  }

  if (!trayFlashHighlightIcon) return;

  // Clear any existing flash timers
  if (trayFlashTimer) clearInterval(trayFlashTimer);
  if (trayFlashStopTimer) {
    clearTimeout(trayFlashStopTimer);
    trayFlashStopTimer = null;
  }

  const intervalMs = _settingsController.get("flashIntervalMs") || 500;
  const durationMs = _settingsController.get("flashDurationMs");
  // durationMs defaults to 5000; 0 means flash until manually stopped

  let useHighlight = true;
  trayFlashTimer = setInterval(() => {
    if (!_menu.getTray || !_menu.getTray()) {
      stopTrayFlash();
      return;
    }
    const t = _menu.getTray();
    t.setImage(useHighlight ? trayFlashHighlightIcon : trayFlashNormalIcon);
    useHighlight = !useHighlight;
  }, intervalMs);

  // Auto-stop after duration (unless duration is 0 = always)
  if (durationMs !== 0) {
    trayFlashStopTimer = setTimeout(() => {
      stopTrayFlash();
    }, durationMs || 5000);
  }

  // Stop on tray click
  tray.removeAllListeners("click");
  tray.on("click", () => {
    stopTrayFlash();
    tray.removeAllListeners("click");
  });
}

function syncHitWin() { return petWindowRuntime.syncHitWin(); }

function getDisplayedVisualTuple() {
  const committed = displayedVisualProjection
    && displayedVisualProjection.getSnapshot().committed;
  if (committed) return committed;
  return {
    displayState: _state.getCurrentState(),
    file: _state.getCurrentSvg(),
    hitBox: _state.getCurrentHitBox(),
    source: "startup",
    visualGeneration: 0,
  };
}

function syncDisplayedVisualGeometry() {
  const committed = displayedVisualProjection
    && displayedVisualProjection.getSnapshot().committed;
  if (!committed || committed.visualGeneration === lastAppliedVisualGeneration) return true;
  const outcome = describeGeometrySync(syncHitWin());
  if (outcome.applied) lastAppliedVisualGeneration = committed.visualGeneration;
  return outcome.applied;
}

let mouseOverPet = false;
let menuOpen = false;
let idlePaused = false;
let lowPowerIdlePaused = false;
let forceEyeResend = false;
let forceEyeResendBoostUntil = 0;
let requestFastTick = () => {};
let repositionSessionHud = () => {};
let repositionQuotaRing = () => {};
let syncSessionHudVisibility = () => {};
let broadcastSessionHudSnapshot = () => {};
let sendSessionHudI18n = () => {};
let getSessionHudReservedOffset = () => 0;
let getSessionHudWindow = () => null;
let getQuotaRingWindow = () => null;
let getSessionStatusBadgeWindow = () => null;
let noteDashboardShown = () => {};

function getVisibleSessionHudBounds() {
  try {
    return [getSessionHudWindow(), getSessionStatusBadgeWindow()]
      .filter((window) => window
        && (typeof window.isDestroyed !== "function" || !window.isDestroyed())
        && (typeof window.isVisible !== "function" || window.isVisible())
        && typeof window.getBounds === "function")
      .map((window) => window.getBounds())
      .filter((bounds) => bounds
        && Number.isFinite(bounds.x)
        && Number.isFinite(bounds.y)
        && Number.isFinite(bounds.width)
        && bounds.width > 0
        && Number.isFinite(bounds.height)
        && bounds.height > 0)
      .map((bounds) => ({
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
      }));
  } catch {
    return [];
  }
}
const themeFadeSequencer = createThemeFadeSequencer({
  getRenderWindow: () => win,
  getHitWindow: () => hitWin,
  // #640: while the pet dodges an editing bubble its baseline opacity is the
  // faded value, not 1 — restoring to 1 mid-edit would plant an opaque pet on
  // top of the box being typed into. (Lazy: topmostRuntime is defined below.)
  // #1275: a hidden non-topmost Mac pet stays shown at opacity 0 to retain
  // its Space membership; finishing a theme fade must preserve that hiding.
  getRestoreOpacity: () => (
    isMac && !getPetAlwaysOnTopEffective() && petWindowRuntime.isPetEffectivelyHidden()
      ? 0
      : topmostRuntime.getPetTargetOpacity()
  ),
  fadeOutMs: THEME_SWITCH_FADE_OUT_MS,
  fadeInMs: THEME_SWITCH_FADE_IN_MS,
  fallbackMs: THEME_SWITCH_FADE_FALLBACK_MS,
});

// Keep the load intent until the document finishes, even if the opacity
// fallback fires first. A late manual reload must not run startup recovery.
// It also tells the main-frame did-fail-load listener that the failure belongs
// to a recovery reload, which is the only kind that warns.
let animationRecoveryPending = false;

function showAnimationRecoveryRetryDialog() {
  if (isQuitting || !win || win.isDestroyed() || petWindowRuntime.isPetEffectivelyHidden()) return;
  void electronDialog.showMessageBox(win, {
    type: "warning", message: t("recoverPetAnimationRetry"), buttons: [t("dismiss")],
  }).catch(() => {});
}

function recoverPetAnimation() {
  if (!isMac || themeFadeSequencer.isActive()) return;
  const canReload = () => !isQuitting && !menuOpen && !themeRuntime.isReloadInProgress()
    && !_state.isSettingsPreviewVisual() && petWindowRuntime.canRecoverPetAnimation();
  let reloadIssued = false;
  // Once a reload is issued, the main-frame did-fail-load listener owns its
  // warning, including failures reported after the fallback timer fires.
  const onFallback = () => {
    if (!reloadIssued) showAnimationRecoveryRetryDialog();
  };
  if (!canReload()) return showAnimationRecoveryRetryDialog();
  themeFadeSequencer.run({
    reloadRenderOnly(renderWin) {
      // A drag or transition can start during the fade-out.
      if (!canReload() || !petWindowRuntime.reloadWindowWebContents(renderWin)) return false;
      animationRecoveryPending = true;
      reloadIssued = true;
      resetDisplayedVisualProjection("manual-animation-recovery", { preserveCommitted: true });
      return true;
    },
    onFallback,
  });
}

function setForceEyeResend(value) {
  forceEyeResend = !!value;
  if (forceEyeResend) {
    forceEyeResendBoostUntil = Math.max(forceEyeResendBoostUntil, Date.now() + 2000);
    requestFastTick(100);
  }
}

function setLowPowerIdlePaused(value) {
  const next = !!value;
  if (lowPowerIdlePaused === next) return;
  lowPowerIdlePaused = next;
  if (!next) setForceEyeResend(true);
}

function beginDragSnapshot() { return petWindowRuntime.beginDragSnapshot(); }
function clearDragSnapshot() { return petWindowRuntime.clearDragSnapshot(); }
function moveWindowForDrag() { return petWindowRuntime.moveWindowForDrag(); }

// Windows-only (#538/#562 drag focus-steal): the topmost runtime calls this
// with the inverse of the fullscreen state. The native controller toggles
// WS_EX_NOACTIVATE without calling BrowserWindow.setFocusable(false), whose
// Focus(false) side effect deactivates the user's fullscreen foreground app.
// A WM_MOUSEACTIVATE hook keeps clicks deliverable while Electron remains
// non-focusable. If setup fails, the window falls back before first show.
const setHitWinFocusable = _hitWindowActivationRuntime.setHitWinFocusable;

// ── Mini Mode — delegated to src/mini.js ──
// Initialized after state module (needs applyState, resolveDisplayState, etc.)
// See _mini initialization below

// ── alwaysOnTop recovery — delegated to src/topmost-runtime.js ──
let permissionPresentationRuntime = null;
const topmostRuntime = createTopmostRuntime({
  isWin,
  isMac,
  getWin: () => win,
  getHitWin: () => hitWin,
  recoverCloakedPet: () => petWindowRuntime.recoverIfCloaked(),
  getPendingPermissions: () => pendingPermissions,
  getPermissionPresentationWindows: () => (
    permissionPresentationRuntime
    && typeof permissionPresentationRuntime.getPermissionPresentationWindows === "function"
      ? permissionPresentationRuntime.getPermissionPresentationWindows()
      : pendingPermissions.map((entry) => entry && entry.bubble).filter(Boolean)
  ),
  getUpdateBubbleWindow: () => _updateBubble.getBubbleWindow(),
  getSessionHudWindow: () => getSessionHudWindow(),
  getQuotaRingWindow: () => getQuotaRingWindow(),
  getSessionStatusBadgeWindow: () => getSessionStatusBadgeWindow(),
  getContextMenuOwner: () => contextMenuOwner,
  getNearestWorkArea,
  getPetWindowBounds,
  // #640: tight sprite rect for the editing-overlap dodge test
  getHitRectScreen: (bounds) => getHitRectScreen(bounds),
  getShowDock: () => showDock,
  isDragLocked: () => petWindowRuntime.isDragLocked(),
  isMiniAnimating: () => _mini.getIsAnimating(),
  isMiniTransitioning: () => _mini.getMiniTransitioning(),
  isForegroundFullscreen: () => _isForegroundFullscreen(),
  getForegroundFullscreenObservation: () => _isForegroundFullscreen.getLastObservation(),
  isFullscreenWindowAlive: (windowId) => _isForegroundFullscreen.isWindowIdAlive(windowId),
  getFullscreenOverlay: () => fullscreenOverlayCached,
  // #1275: Mac uses the launch value to preserve all-Space membership;
  // Windows and Linux demote the render + hit windows immediately.
  getAlwaysOnTop: () => getPetAlwaysOnTopEffective(),
  // #935 fullscreen auto-hide: the pref gate plus pet-window-runtime's
  // dedicated visibility layer (stacked on the user's manual hide).
  getFullscreenAutoHide: () => fullscreenAutoHideCached || (isMac && !getPetAlwaysOnTopEffective()),
  setFullscreenAutoHidden: (...args) => petWindowRuntime.setFullscreenAutoHidden(...args),
  isFullscreenAutoHidden: () => petWindowRuntime.isFullscreenAutoHidden(),
  setHitWinFocusable,
  keepOutOfTaskbar,
  setForceEyeResend,
  applyPetWindowPosition,
  syncHitWin,
  // I5 (plan §3): report the macOS editing-overlap dodge intent through
  // pet-window-runtime's single ignore-mouse writer instead of this module
  // calling hitWin.setIgnoreMouseEvents() directly.
  setImeEditingPetDodge: (value) => petWindowRuntime.setImeEditingPetDodge(value),
  // companionPets is only set once the companion pets start, so it is read when a replay runs.
  getCompanionPetWindows: () => companionPets?.windows() || [],
});
const {
  reassertWinTopmost,
  reapplyMacVisibility,
  isNearWorkAreaEdge,
  scheduleHwndRecovery,
  guardAlwaysOnTop,
  startTopmostWatchdog,
  startFocusablePoll,
} = topmostRuntime;

// ── Permission bubble — delegated to src/permission.js ──
const {
  createRuntimeAgentGate,
} = require("./agent-gate");
const _runtimeAgentGate = createRuntimeAgentGate({
  getSnapshot: () => _settingsController.getSnapshot(),
  // Both unreadable prefs and a writable recovered-defaults snapshot are
  // non-authoritative for this process. The latter may repair the primary file,
  // but only a clean load after restart can re-open agent paths.
  isAuthoritative: () => !_initialPrefsRecovered && !_settingsController.hasReadFailure(),
});
const _refreshMainPermissionPresentation = require("./permission-presentation-refresh")({
  getStateRuntime: () => _state,
  isDisposed: () => isQuitting,
});
function refreshPermissionPresentation() {
  _refreshMainPermissionPresentation();
  companionPets?.scheduleSync();
  petActivity?.scheduleSync();
}
const createCodexRemoteFallbackNotice = require("./codex-remote-fallback-notice");
const {
  isCodexRemoteFallbackSuppressed: isRemoteFallbackSuppressed,
} = createCodexRemoteFallbackNotice;
let _codexRemoteFallbackNotice = null;
const _permCtx = {
  getClaudeConfigDirs: () => effectiveClaudeConfigDirs(_getClaudeConfigDirEntries()),
  onPermissionsChanged: refreshPermissionPresentation,
  get win() { return win; },
  get lang() { return lang; },
  get sessions() { return sessions; },
  get bubbleFollowPet() { return bubbleFollowPet; },
  get bubbleFollowPreference() { return bubbleFollowPreference; },
  get bubbleFixedCorner() { return bubbleFixedCorner; },
  get permDebugLog() { return permDebugLog; },
  get doNotDisturb() { return doNotDisturb; },
  get hideBubbles() { return getAllBubblesHidden(); },
  get petHidden() { return petWindowRuntime.isPetEffectivelyHidden(); },
  getBubblePolicy: getRuntimeBubblePolicy,
  getPetWindowBounds,
  getNearestWorkArea,
  getBubbleWorkArea,
  getHitRectScreen,
  getHudReservedOffset: () => getSessionHudReservedOffset(),
  getSessionHudBounds: () => getVisibleSessionHudBounds(),
  getTextScale: (workArea) => getTextScaleForBubbleWorkArea(workArea),
  guardAlwaysOnTop,
  reapplyMacVisibility,
  // #640: permission.js re-runs the editing-overlap dodge scan whenever the
  // pendingPermissions list changes (notifyPermissionsChanged), so a bubble
  // that leaves the list mid-edit can't strand the pet faded + click-through.
  syncImeEditingPetDodge: () => topmostRuntime.syncImeEditingPetDodge(),
  isAgentEnabled: (agentId) => _runtimeAgentGate.isAgentEnabled(agentId),
  isAgentPermissionsEnabled: (agentId) =>
    _runtimeAgentGate.isAgentPermissionsEnabled(agentId),
  isAgentSubagentPermissionsEnabled: (agentId) =>
    _runtimeAgentGate.isAgentSubagentPermissionsEnabled(agentId),
  getCodexPermissionMode: () => _runtimeAgentGate.getCodexPermissionMode(),
  isCodexPermissionInterceptEnabled: () =>
    _runtimeAgentGate.isCodexPermissionInterceptEnabled(),
  // The permission layer consumes one normalized runtime mode. DND,
  // headless, per-agent and bubble gates run before this chokepoint.
  getPermissionAutomationMode: () =>
    _settingsController.get("permissionAutomationMode") || "off",
  isDestructiveReminderEnabled: () =>
    _settingsController.get("destructiveActionReminder") === true,
  // Optional external review command (#995). The permission runtime consumes
  // both values together; an empty command means the feature is off.
  getPermissionReviewConfig: () => ({
    command: _settingsController.get("permissionReviewCommand"),
    timeoutMs: _settingsController.get("permissionReviewTimeoutMs"),
  }),
  getEffectivePermissionAutomationMode: (entry, options) =>
    sessionAutomationCoordinator
      ? sessionAutomationCoordinator.getEffectiveMode(entry, options)
      : (_settingsController.get("permissionAutomationMode") || "off"),
  hasSessionAutomationOverride: (entry) =>
    !!(
      sessionAutomationCoordinator
      && sessionAutomationCoordinator.getRecordForEntry(entry)
    ),
  canOfferSessionTrust: (entry) =>
    !!(sessionAutomationCoordinator && sessionAutomationCoordinator.canOfferSessionTrust(entry)),
  translate: (key) => translate(key),
  canOfferRemoteSessionTrust: (entry, remote) => {
    const client = remote && remote.client;
    return !!(
      sessionAutomationCoordinator
      && sessionAutomationCoordinator.canOfferSessionTrust(entry)
      && client
      && typeof client.supportsSessionAutomation === "function"
      && client.supportsSessionAutomation()
    );
  },
  requestSessionTrust: (entry) =>
    sessionAutomationCoordinator
      ? sessionAutomationCoordinator.requestEntryTrust(entry)
      : Promise.resolve({ status: "unavailable" }),
  requestRemoteSessionTrust: (entry, remote) =>
    sessionAutomationCoordinator
      ? sessionAutomationCoordinator.requestRemoteSessionTrust(entry, remote)
      : Promise.resolve({ status: "unavailable" }),
  cancelSessionTrustCandidate: (entry, options) =>
    !!(sessionAutomationCoordinator
      && sessionAutomationCoordinator.cancelSessionTrustCandidate(entry, options)),
  focusTerminalForSession: (sessionId, options = {}) => {
    focusDashboardSession(sessionId, {
      requestSource: options.requestSource || "permission-bubble",
      fallbackEntry: options.fallbackEntry || getPendingPermissionFocusEntry(sessionId),
    });
  },
  getSettingsSnapshot: () => _settingsController.getSnapshot(),
  subscribeShortcuts: (cb) => _settingsController.subscribeKey("shortcuts", (_value, snapshot) => {
    if (typeof cb === "function") cb(snapshot);
  }),
  reportShortcutFailure: (actionId, reason) => shortcutRuntime.reportFailure(actionId, reason),
  clearShortcutFailure: (actionId) => shortcutRuntime.clearFailure(actionId),
  repositionFloatingBubbles: () => repositionFloatingBubbles(),
  repositionUpdateBubble: () => repositionUpdateBubble(),
  // permission.js still calls this legacy-shaped callback after the update
  // bubble has moved; only Orbit needs the second geometry pass here.
  repositionSessionHud: () => repositionQuotaRing(),
  getTelegramApprovalClient: () => getTelegramApprovalClient(),
  getRemoteApprovalClients: () => {
    const client = getFeishuApprovalClient();
    return client && typeof client.isConnected === "function" && client.isConnected()
      ? [{ name: "feishu", client }]
      : [];
  },
  onPermissionResolved: (permEntry, options = {}) => {
    if (!_state || typeof _state.clearPermissionNotification !== "function") return;
    _state.clearPermissionNotification(permEntry && permEntry.sessionId, {
      ...options,
      permissionSource: permEntry && {
        agentId: permEntry.agentId, profileId: permEntry.profileId,
        host: permEntry.host, wslDistro: permEntry.wslDistro,
        headless: permEntry.headless, subagentId: permEntry.subagentId,
      },
    });
  },
  // Best-effort, read-only "permission needed" heads-up to Slack. Slack cannot
  // resolve the approval in this build (webhook is one-way), so this only
  // announces — the desktop bubble / other channels still own the decision.
  notifySlackPermission: (payload, options = {}) => {
    const client = getSlackNotifyClient();
    if (client && typeof client.notifyPermissionRequest === "function") {
      try { client.notifyPermissionRequest(payload, options); } catch {}
    }
  },
  notifyCodexRemoteFallback: (payload) => (
    _codexRemoteFallbackNotice ? _codexRemoteFallbackNotice.notify(payload) : false
  ),
  onCodexRemoteFallbackCardDismissed: (sessionId, entry) => (
    _codexRemoteFallbackNotice
      ? _codexRemoteFallbackNotice.noteCardDismissed(sessionId, entry)
      : false
  ),
};
const _perm = initPermission(_permCtx);
permissionPresentationRuntime = _perm;
const { showPermissionBubble, resolvePermissionEntry, sendPermissionResponse, repositionBubbles, permLog, PASSTHROUGH_TOOLS, addPendingPermission, removePendingPermission, isPermissionEntryLive, canAutoResolvePendingPermission, wouldAutoAllowPermission, beginSessionTrustConfirmation, endSessionTrustConfirmation, syncPermissionBubbleContent, maybeStartRemoteApproval, clearCodexNotifyBubbles, showCodexUserInputBubble, clearCodexUserInputBubbles, showClaudeTurnAskBubble, clearClaudeTurnAskBubbles, showDshUserInputBubble, clearDshUserInputBubbles, showKimiNotifyBubble, clearKimiNotifyBubbles, syncPermissionShortcuts, replyOpencodeFamilyPermission, dismissOpencodeFamilyPermissionResolvedExternally } = _perm;

_codexRemoteFallbackNotice = createCodexRemoteFallbackNotice({
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle),
  isSuppressed: () => isQuitting || isRemoteFallbackSuppressed(_permCtx),
  show: (payload) => callRuntimeMethod(_perm, "showCodexRemoteFallbackNotice", payload),
  refresh: (entry, payload) => callRuntimeMethod(_perm, "refreshCodexRemoteFallbackNotice", entry, payload),
  dismiss: (entry, reason) => callRuntimeMethod(_perm, "dismissCodexRemoteFallbackNotice", entry, reason),
  log: (message) => permLog(message),
});
const pendingPermissions = _perm.pendingPermissions;
let permDebugLog = null; // set after app.whenReady()
let updateDebugLog = null; // set after app.whenReady()
let sessionDebugLog = null; // set after app.whenReady()
let focusDebugLog = null; // set after app.whenReady()
let recordWindowsProcessChainShadow = () => false;

// #1326 follow-up: re-show an unanswered Claude Desktop wrap_up question (with
// a sound) once it has waited the configured minutes, if the user opted in.
// Created before _stateCtx so onSessionDeleted can resolve it. The minutes are
// read when a question starts waiting; the switch, the agent gate and the
// live-session check are read again when the timer fires.
const claudeTurnAskReminder = createClaudeTurnAskReminder({
  isEnabled: () => _settingsController.get("claudeTurnAskReminder") === true,
  canRemind: (payload) => _runtimeAgentGate.isAgentEnabled("claude-code")
    && sessions.has(payload.sessionId),
  getDelayMs: () => reminderDelayMsFromMinutes(_settingsController.get("claudeTurnAskReminderMinutes")),
  onRemind: (payload) => {
    if (showClaudeTurnAskBubble(payload)) playSound("confirm");
  },
});
app.on("will-quit", () => claudeTurnAskReminder.dispose());
app.on("will-quit", () => { if (_kwinCursor) _kwinCursor.disposeSync(); });

function getPendingPermissionFocusEntry(sessionId) {
  const id = String(sessionId || "");
  if (!id) return null;
  const entry = pendingPermissions.find((perm) => perm && perm.sessionId === id && perm.agentId === "codex");
  if (!entry) return null;
  const focusEntry = { id, agentId: entry.agentId };
  if (entry.sourcePid) focusEntry.sourcePid = entry.sourcePid;
  if (entry.wtHwnd) focusEntry.wtHwnd = entry.wtHwnd;
  if (entry.cwd) focusEntry.cwd = entry.cwd;
  if (entry.agentPid) focusEntry.agentPid = entry.agentPid;
  if (entry.pidChain) focusEntry.pidChain = entry.pidChain;
  if (entry.tmuxSocket) focusEntry.tmuxSocket = entry.tmuxSocket;
  if (entry.tmuxClient) focusEntry.tmuxClient = entry.tmuxClient;
  if (entry.orcaPaneKey) focusEntry.orcaPaneKey = entry.orcaPaneKey;
  if (entry.host) focusEntry.host = entry.host;
  if (entry.platform) focusEntry.platform = entry.platform;
  if (entry.model) focusEntry.model = entry.model;
  if (entry.codexOriginator) focusEntry.codexOriginator = entry.codexOriginator;
  if (entry.codexSource) focusEntry.codexSource = entry.codexSource;
  if (entry.codexProfileId) focusEntry.codexProfileId = entry.codexProfileId;
  return focusEntry;
}

const _updateBubbleCtx = {
  get win() { return win; },
  get bubbleFollowPet() { return bubbleFollowPet; },
  get bubbleFollowPreference() { return bubbleFollowPreference; },
  get bubbleFixedCorner() { return bubbleFixedCorner; },
  // Bubbles-only mode hides the pet but keeps update bubbles visible outside meetings.
  get petHidden() {
    if (bubblesOnlyModeCached && !meetingMode.isActive()) return false;
    return petWindowRuntime.isPetEffectivelyHidden();
  },
  getBubblePolicy: getRuntimeBubblePolicy,
  getPetWindowBounds,
  getNearestWorkArea,
  getBubbleWorkArea,
  getUpdateBubbleAnchorRect,
  getHitRectScreen,
  getPermissionBubbleBounds: () => _perm.getVisibleBubbleBounds(),
  getSessionHudBounds: () => getVisibleSessionHudBounds(),
  getTextScale: (workArea) => getTextScaleForBubbleWorkArea(workArea),
  guardAlwaysOnTop,
  reapplyMacVisibility,
  repositionQuotaRing: () => repositionQuotaRing(),
  clipboard,
};
const _updateBubble = initUpdateBubble(_updateBubbleCtx);
const {
  showUpdateBubble,
  hideUpdateBubble,
  repositionUpdateBubble,
  syncVisibility: syncUpdateBubbleVisibility,
} = _updateBubble;

floatingWindowRuntime = createFloatingWindowRuntime({
  getPendingPermissions: () => pendingPermissions,
  repositionPermissionBubbles: () => repositionBubbles(),
  repositionUpdateBubble: () => repositionUpdateBubble(),
  repositionSessionHud: () => repositionSessionHud(),
  repositionQuotaRing: () => repositionQuotaRing(),
  syncSessionHudVisibility: () => syncSessionHudVisibility(),
  syncUpdateBubbleVisibility: (hiddenOverride) => syncUpdateBubbleVisibility(hiddenOverride),
  suspendUpdateBubbleForPet: () => _updateBubble.suspendForPetHidden(),
  suspendUpdateBubbleForFullscreen: () => _updateBubble.suspendForFullscreen(),
  resumeUpdateBubbleFromFullscreen: () => _updateBubble.resumeFromFullscreen(),
  keepOutOfTaskbar,
  showPermissionSurfacesForPet: () => _perm.showPermissionSurfacesForPet(),
  hidePermissionSurfacesForPet: (options) => _perm.hidePermissionSurfacesForPet(options),
  setPermissionSurfacesFullscreenSuppressed: (suppressed) => (
    _perm.setPermissionSurfacesFullscreenSuppressed(suppressed)
  ),
});

function repositionFloatingBubbles() {
  return floatingWindowRuntime.repositionFloatingBubbles();
}

function repositionAnchoredFloatingSurfaces() {
  const result = floatingWindowRuntime.repositionAnchoredSurfaces();
  // #640: pet bounds changed — re-evaluate the editing-overlap dodge (a drag
  // can slide the pet over the bubble being typed into; the bubble itself is
  // frozen while editing, and roam is paused, so the pet is the mover here).
  topmostRuntime.syncImeEditingPetDodge();
  return result;
}

function syncSessionHudVisibilityAndBubbles() {
  return floatingWindowRuntime.syncSessionHudVisibilityAndBubbles();
}

// ── State machine — delegated to src/state.js ──
let showDashboard = () => {};
let showQuickSelect = () => {};
let broadcastDashboardSessionSnapshot = () => {};
let sendDashboardI18n = () => {};

// Forward hook for the #329 updater scheduler. State/mini ctxs reference
// this via notifyUpdaterSilentExit; the actual implementation is wired
// after the updater module is constructed below.
let notifyUpdaterSilentExit = () => {};

// #509: user-selected default idle visual, resolved against the live active
// theme so reads never go stale across theme switches. Returns null when
// unset/invalid — callers keep their existing fallback. The visible repaint
// on a pref change is the refreshIdleVisual router hook's job, further down.
const { resolveIdleVisualChoice } = require("./idle-visual");
function getIdleVisualChoice() {
  return resolveIdleVisualChoice(getActiveTheme(), _settingsController.get("idleVisual"));
}

// Renderer theme config with pre-IPC choices stamped on — the first media load
// should already use the selected idle visual and tint instead of briefly
// showing theme defaults. getRendererConfig() returns a fresh object, safe to
// extend.
function buildRendererThemeConfig(accessorySnapshot = null) {
  const cfg = themeRuntime.getRendererConfig();
  if (cfg) {
    const activeTheme = getActiveTheme();
    const tintSelections = _settingsController.get("petTint");
    const tintId = getPetTintIdForTheme(tintSelections, activeTheme && activeTheme._id);
    const canonical = accessorySnapshot || getPetAccessorySlotsSnapshot(activeTheme);
    cfg.idleDefaultVisual = getIdleVisualChoice();
    cfg.petOutfitPayload = resolvePetOutfitPayload(_settingsController.get("petOutfit"), activeTheme);
    cfg.petTintPayload = resolvePetTintPayload(tintId, activeTheme);
    if (canonical) {
      cfg.accessorySlots = {
        themeId: canonical.themeId,
        accessoryGeneration: canonical.accessoryGeneration,
        head: {
          supported: cfg.accessorySupported === true,
          attachments: cfg.accessoryAttachments || null,
          payload: canonical.payloads.head,
        },
        mouth: {
          supported: cfg.mouthAccessorySupported === true,
          attachments: cfg.mouthAccessoryAttachments || null,
          payload: canonical.payloads.mouth,
        },
      };
    }
  }
  return cfg;
}

function deliverRendererThemeConfig() {
  const delivery = prepareCurrentAccessorySlotsDelivery();
  const cfg = buildRendererThemeConfig(delivery.snapshot);
  // Keep the sync-IPC source current so a window reload picks up the same
  // config as this push.
  rendererConfigChannel.setPetConfig(cfg);
  const delivered = sendToRenderer("theme-config", cfg);
  return !!finalizePetAccessorySlotsDelivery(delivery, delivered);
}

const recapRuntime = createRecapRuntime({
  // A default-filled snapshot is not user authority when prefs were unreadable,
  // recovered, or written by a future app version. Start paused in that case;
  // a later explicit, controller-accepted toggle may still call setEnabled().
  getEnabled: () => !_recapStartupAuthorityLost
    && _settingsController.get("recapEnabled") !== false,
  powerMonitor,
  logWarn: console.warn,
  onRecorded: () => settingsWindowRuntime.notifyRecapChanged(),
});

const codexProfiles = loadCodexProfiles({ logWarn: console.warn });
let _sessionFocusRuntime = null;
const _stateCtx = {
  onCompanionActivityChanged: () => companionPets?.scheduleSync(),
  get isAgentDisplayedOnMainPet() { return companionPets?.snapshot().enabled ? companionPets.isDisplayedOnMain : undefined; },
  get theme() { return getActiveTheme(); },
  get win() { return win; },
  get hitWin() { return hitWin; },
  // Last-known account quota survives app restarts (state-account-quota.js).
  accountQuotaPersistPath: require("./state-account-quota").DEFAULT_PERSIST_PATH,
  codexProfiles,
  recapSink: recapRuntime,
  get claudeQuotaCollectionEnabled() { return claudeQuotaCollectionEnabled; },
  get deepseekBalanceCollectionEnabled() { return deepseekBalanceCollectionEnabled; },
  get kimiQuotaCollectionEnabled() { return kimiQuotaCollectionEnabled; },
  get quotaMergeSources() { return quotaMergeSources; },
  get doNotDisturb() { return doNotDisturb; },
  set doNotDisturb(v) { doNotDisturb = v; companionPets?.scheduleSync(); },
  get miniMode() { return _mini.getMiniMode(); },
  get miniTransitioning() { return _mini.getMiniTransitioning(); },
  get mouseOverPet() { return mouseOverPet; },
  get miniSleepPeeked() { return _mini.getMiniSleepPeeked(); },
  set miniSleepPeeked(v) { _mini.setMiniSleepPeeked(v); },
  get miniPeeked() { return _mini.getMiniPeeked(); },
  set miniPeeked(v) { _mini.setMiniPeeked(v); },
  cancelPendingMiniPeek: (resetState) => _mini.cancelPendingMiniPeek(resetState),
  get idlePaused() { return idlePaused; },
  set idlePaused(v) { idlePaused = v; },
  get forceEyeResend() { return forceEyeResend; },
  set forceEyeResend(v) { setForceEyeResend(v); },
  get mouseStillSince() { return _tick ? _tick._mouseStillSince : Date.now(); },
  // Wake poll (#1410): called from timers only, after _kwinCursor is set up.
  getVisualCursorPoint: () => (_kwinCursor ? _kwinCursor.getPoint() : null),
  get pendingPermissions() { return pendingPermissions; },
  getSessionFocusAvailability: entry => _sessionFocusRuntime?.getAvailability(entry),
  notifyUpdaterSilentExit: () => notifyUpdaterSilentExit(),
  sendToRenderer,
  sendToHitWin,
  syncHitWin,
  playSound,
  flashTaskbar,
  t: (key) => t(key),
  focusTerminalWindow: (...args) => focusTerminalWindow(...args),
  resolvePermissionEntry: (...args) => resolvePermissionEntry(...args),
  dismissPermissionsForDnd: (...args) => {
    if (_codexRemoteFallbackNotice) _codexRemoteFallbackNotice.invalidateAll("dnd-enabled");
    return _perm.dismissPermissionsForDnd(...args);
  },
  showKimiNotifyBubble: (...args) => showKimiNotifyBubble(...args),
  clearKimiNotifyBubbles: (...args) => clearKimiNotifyBubbles(...args),
  // state.js needs this to gate startKimiPermissionPoll symmetrically with
  // shouldSuppressKimiNotifyBubble in permission.js — without it the
  // permissionsEnabled=false toggle would silently rebuild holds on every
  // incoming Kimi PermissionRequest.
  isAgentPermissionsEnabled: (agentId) =>
    _runtimeAgentGate.isAgentPermissionsEnabled(agentId),
  // state.js gates self-issued Notification events (idle / wait-for-input
  // pings) via this reader. Living in updateSession (not at the HTTP
  // boundary) keeps the gate consistent for hook / log-poll / plugin paths.
  isAgentNotificationHookEnabled: (agentId) =>
    _runtimeAgentGate.isAgentNotificationHookEnabled(agentId),
  resolveAgentDisplayName: _resolveAgentDisplayName,
  miniPeekIn: (mode) => miniPeekIn(mode),
  miniPeekOut: () => miniPeekOut(),
  buildContextMenu: () => buildContextMenu(),
  buildTrayMenu: () => buildTrayMenu(),
  debugLog: (msg) => sessionLog(msg),
  broadcastSessionSnapshot: (snapshot) => {
    companionPets?.scheduleSync();
    petActivity?.scheduleSync();
    quotaAlertsRuntime?.observeQuota();
    reconcilePowerSaveBlocker();
    broadcastDashboardSessionSnapshot(snapshot);
    broadcastSessionHudSnapshot(snapshot);
    broadcastQuotaRingProviders(snapshot);
    repositionFloatingBubbles();
    // R1a: best-effort completion notifications. Must never throw or block the
    // broadcast — the companion computes synchronously and fires sends async.
    if (telegramCompanion) {
      try {
        const telegramSnapshot = {
          ...snapshot,
          sessions: Array.isArray(snapshot && snapshot.sessions)
            ? snapshot.sessions.map((entry) => {
              const runtimeEntry = entry && entry.id ? sessions.get(String(entry.id)) : null;
              return {
                ...entry,
                agentPid: runtimeEntry && runtimeEntry.agentPid || null,
              };
            })
            : [],
        };
        telegramCompanion.onSnapshot(telegramSnapshot);
      } catch {}
    }
    // Slack completion pings ride the same fanout; the client dedupes internally
    // and fires sends async, so this never throws or blocks the broadcast.
    try { getSlackNotifyClient().onSnapshot(snapshot); } catch {}
    if (discordPresenceBridge) {
      try { discordPresenceBridge.onSnapshot(snapshot); } catch {}
    }
    if (_lanWss) { try { _lanWss.onSnapshot(); } catch {} }
  },
  // Phase 3b: 读 prefs.themeOverrides 判断某个 oneshot state 是否被用户禁用。
  // state.js gate 调这个做 early-return。不做白名单校验——settings-actions
  // 负责写入合法性，这里只读。
  isOneshotDisabled: (stateKey) => {
    const theme = getActiveTheme();
    const themeId = theme && theme._id;
    if (!themeId || !stateKey) return false;
    const overrides = _settingsController.get("themeOverrides");
    const themeMap = overrides && overrides[themeId];
    const stateMap = themeMap && themeMap.states;
    const entry = (stateMap && stateMap[stateKey]) || (themeMap && themeMap[stateKey]);
    return !!(entry && entry.disabled === true);
  },
  get sessionHudCleanupDetached() { return sessionHudCleanupDetached; },
  get sessionHudHideCompletedCodexEphemeral() { return sessionHudHideCompletedCodexEphemeral; },
  get sessionHudHideActiveCodexEphemeral() { return sessionHudHideActiveCodexEphemeral; },
  getStaleConfig: () => ({
    sessionStaleMs,
    workingStaleMs,
    codexWorkingStaleMs,
    detachedIdleStaleMs,
  }),
  hasReplyableCompletionMapping: (sessionId, session) => !!(
    telegramDirectSend
    && typeof telegramDirectSend.hasReplyableCompletionMapping === "function"
    && telegramDirectSend.hasReplyableCompletionMapping(sessionId, session)
  ),
  getSessionAliases: () => _settingsController.get("sessionAliases"),
  getClaudeConfigDirs: () => effectiveClaudeConfigDirs(_getClaudeConfigDirEntries()),
  getSessionAutomationRecords: () =>
    sessionAutomationStore ? sessionAutomationStore.list() : [],
  getPermissionAutomationMode: () =>
    _settingsController.get("permissionAutomationMode") || "off",
  getKiroDesktopPendingSessionIds: () => agentRuntime?.getKiroDesktopPendingSessionIds() || new Set(),
  isQoderDesktopSession: (session) => agentRuntime?.isQoderDesktopSession?.(session) === true,
  getCopilotTerminalWaitSessionIds: () => agentRuntime?.getCopilotTerminalWaitSessionIds() || new Set(),
  hasPendingClaudeTurnAskReminder: (sessionId) => claudeTurnAskReminder.isPending(sessionId),
  onSessionDeleted: (sessionId, reason) => {
    _sessionFocusRuntime?.forget(sessionId);
    agentRuntime?.clearKiroDesktopSession(sessionId);
    agentRuntime?.clearCopilotTerminalWaitSession(sessionId);
    claudeTurnAskReminder.resolve(sessionId);
    // Eviction only frees a slot; DSH may still be waiting for the answer.
    if (reason !== "max-sessions-evict") clearDshUserInputBubbles(sessionId, "dsh-session-ended");
  },
  resyncKiroDesktopReminderCards: () => agentRuntime?.resyncKiroDesktopReminderCards(),
  onSessionAutomationLifecycleEnd: (payload) => {
    if (sessionAutomationCoordinator) sessionAutomationCoordinator.onSessionLifecycleEnd(payload);
  },
  getIdleVisualChoice,
  isAgentEnabled: (agentId) => _runtimeAgentGate.isAgentEnabled(agentId),
  hasAnyEnabledAgent: () => _runtimeAgentGate.hasAnyEnabledAgent(),
};
const _state = require("./state")(_stateCtx);
displayedVisualProjection = createDisplayedVisualProjection({
  projectActualFile: ({ actualFile, requested }) => {
    const activeTheme = getActiveTheme();
    if (!activeTheme || !collectRequiredAssetFiles(activeTheme).includes(actualFile)) return null;
    return {
      displayState: requested.displayState,
      hitBox: _state.resolveHitBoxForSvg(actualFile),
    };
  },
  onCommit: (visual) => {
    syncDisplayedVisualGeometry();
    try { repositionAnchoredFloatingSurfaces(); } catch {}
    if (visual.source === "reaction") return;
    lastDiscordPresenceVisual = {
      state: visual.displayState,
      svg: visual.file,
      themeId: visual.themeId,
    };
    if (discordPresenceBridge) {
      try {
        discordPresenceBridge.onVisual(
          lastDiscordPresenceVisual.state,
          lastDiscordPresenceVisual.svg,
          lastDiscordPresenceVisual.themeId
        );
      } catch {}
    }
  },
  onRendererUnresponsive: () => {
    if (!win || win.isDestroyed()) return;
    resetDisplayedVisualProjection("renderer-unresponsive", { preserveCommitted: true });
    petWindowRuntime.reloadWindowWebContents(win);
  },
});
const _deepseekBalanceRuntime = createDeepseekBalanceRuntime({
  credentialStore: createDeepseekBalanceCredentialStore({ safeStorage }),
  client: createDeepseekBalanceClient(),
  getSettingsSnapshot: () => _settingsController.getSnapshot(),
  setCollectionEnabled: (enabled) => _settingsController.applyCommand(
    "setDeepseekBalanceCollectionEnabled", { enabled }
  ),
  commitLocalDeepseekQuota: (quota) => _state.commitLocalDeepseekQuota(quota),
  clearLocalDeepseekQuota: () => _state.clearLocalDeepseekQuota(),
  onStatusChanged: () => broadcastDeepseekBalanceStatus(),
});
_settingsController.subscribeKey("deepseekBalanceCollectionEnabled", () => {
  _deepseekBalanceRuntime.onSettingsChanged();
});
_settingsController.subscribeKey("agents", () => _deepseekBalanceRuntime.onSettingsChanged());
app.on("before-quit", () => _deepseekBalanceRuntime.dispose());
const _kimiQuotaCredentialStore = createKimiQuotaCredentialStore({ safeStorage });
const _kimiQuotaRuntime = createKimiQuotaRuntime({
  credentialStore: _kimiQuotaCredentialStore,
  client: createKimiQuotaClient({ appVersion: app.getVersion() }),
  getSettingsSnapshot: () => _settingsController.getSnapshot(),
  setCollectionEnabled: (enabled) => _settingsController.applyCommand(
    "setKimiQuotaCollectionEnabled",
    { enabled }
  ),
  commitLocalKimiQuota: (quota) => _state.commitLocalKimiQuota(quota),
  clearLocalKimiQuota: () => _state.clearLocalKimiQuota(),
});
_settingsController.subscribeKey("kimiQuotaCollectionEnabled", (enabled) => {
  void _kimiQuotaRuntime.onCollectionPreferenceChanged(enabled).catch((error) => {
    console.warn("Clawd: Kimi quota preference reconciliation failed:", error && error.message);
  });
});
_settingsController.subscribeKey("agents", (_agents, snapshot) => {
  if (!_runtimeAgentGate.isAgentEnabled("kimi-cli")) {
    _kimiQuotaRuntime.invalidateRequests();
  }
});
const { setState, applyState, updateSession, resolveDisplayState, getSvgOverride,
        enableDoNotDisturb, disableDoNotDisturb: disableDoNotDisturbState,
        startStaleCleanup, stopStaleCleanup,
        startWakePoll, stopWakePoll, detectRunningAgentProcesses,
        startStartupRecovery: _startStartupRecovery } = _state;
const sessions = _state.sessions;

function disableDoNotDisturbAndObserveQuota() {
  const result = disableDoNotDisturbState();
  quotaAlertsRuntime?.observeQuota();
  return result;
}

// #1382: meeting mode drives the manual pet hide and DND. Its own restore
// calls the raw setters below; the user-facing setters above end the meeting
// first when the user shows the pet or wakes Clawd.
const meetingMode = createMeetingModeController({
  hidePet: () => {
    prepManualPetVisibility();
    petWindowRuntime.setPetHidden(true);
  },
  showPet: () => {
    if (bubblesOnlyModeCached) return;
    prepManualPetVisibility();
    petWindowRuntime.setPetHidden(false, { keepFullscreenAutoHide: true });
  },
  isBusy: () => _mini.getMiniTransitioning(),
  isPetHidden: () => petWindowRuntime.isPetHidden(),
  enableDnd: () => enableDoNotDisturb(),
  disableDnd: () => disableDoNotDisturbAndObserveQuota(),
  isDnd: () => doNotDisturb,
  onChange: ({ active }) => {
    if (bubblesOnlyModeCached) {
      // Meeting mode skips hidePet and showPet when the pet was already hidden.
      if (active) _updateBubble.suspendForPetHidden();
      else syncUpdateBubbleVisibility();
    }
    buildTrayMenu();
    buildContextMenu();
  },
  log: (message) => console.log(`Clawd: ${message}`),
});

function disableDoNotDisturb() {
  if (meetingMode.noteUserOverride("wake") && !doNotDisturb) return undefined;
  return disableDoNotDisturbAndObserveQuota();
}

function showQuotaAlert(event) {
  return quotaNotifications.show(event);
}

async function showSessionAutomationWarning(entry) {
  const parent = selectSessionAutomationDialogParent({
    entry,
    petWindow: win,
  });
  return permissionAutomationConfirmationRuntime.confirmPermissionAutomation({
    parent,
    lang: _settingsController.get("lang") || lang || "en",
    title: translate("sessionAutomationConfirmTitle"),
    message: translate("sessionAutomationConfirmMessage"),
    detail: translate("sessionAutomationConfirmDetail"),
    checkboxLabel: translate("permissionAutomationAutoToolsDontShowAgain"),
    confirmLabel: translate("sessionAutomationConfirmEnable"),
    cancelLabel: translate("permissionAutomationCancel"),
  });
}

sessionAutomationStore = createSessionAutomationStore({
  onChange: (changes) => {
    try { _state.emitSessionSnapshot({ force: true }); } catch {}
    for (const client of [telegramNativeRunner, feishuApprovalClient]) {
      if (client && typeof client.handleSessionAutomationChanges === "function") {
        try { client.handleSessionAutomationChanges(changes); } catch {}
      }
    }
  },
});
sessionAutomationCoordinator = createSessionAutomationCoordinator({
  store: sessionAutomationStore,
  getSession: (sessionId) => sessions.get(sessionId) || null,
  listPending: () => pendingPermissions,
  getGlobalMode: () => _settingsController.get("permissionAutomationMode") || "off",
  canAutoResolvePendingPermission,
  resolvePermissionEntry,
  beginConfirmation: beginSessionTrustConfirmation,
  endConfirmation: endSessionTrustConfirmation,
  restoreBubble: syncPermissionBubbleContent,
  isWarningDismissed: () =>
    _settingsController.get("permissionAutomationAutoToolsWarningDismissed") === true,
  showWarning: showSessionAutomationWarning,
  rememberWarning: () =>
    _settingsController.applyUpdate("permissionAutomationAutoToolsWarningDismissed", true),
  translate: (key, fallback) => translate(key) || fallback,
});

// ── Keep-awake: block OS sleep while any agent task is in progress ──
// State→in-progress mapping lives in state-session-snapshot.isSessionInProgress
// (kept as a pure helper so the semantics are unit-tested).
let powerSaveBlockerId = null;
function anySessionInProgress() {
  if (_state.hasActiveCodexSubagents() || _state.hasActiveQoderSubagents()) return true;
  for (const [, s] of sessions) {
    if (isSessionInProgress(s)) return true;
  }
  return false;
}
function reconcilePowerSaveBlocker() {
  try {
    const shouldBlock = keepAwakeWhileWorking && anySessionInProgress();
    const active = powerSaveBlockerId !== null && powerSaveBlocker.isStarted(powerSaveBlockerId);
    if (shouldBlock && !active) {
      powerSaveBlockerId = powerSaveBlocker.start("prevent-app-suspension");
    } else if (!shouldBlock && active) {
      powerSaveBlocker.stop(powerSaveBlockerId);
      powerSaveBlockerId = null;
    }
  } catch (err) {
    console.warn("Clawd: reconcilePowerSaveBlocker failed:", err);
  }
}
function releasePowerSaveBlocker() {
  try {
    if (powerSaveBlockerId !== null && powerSaveBlocker.isStarted(powerSaveBlockerId)) {
      powerSaveBlocker.stop(powerSaveBlockerId);
    }
  } catch {}
  powerSaveBlockerId = null;
}

// ── Hit-test: SVG bounding box → screen coordinates ──
function getHitRectScreen(bounds) { return petWindowRuntime.getHitRectScreen(bounds); }
function getUpdateBubbleAnchorRect(bounds) { return petWindowRuntime.getUpdateBubbleAnchorRect(bounds); }
function getSessionHudAnchorRect(bounds) { return petWindowRuntime.getSessionHudAnchorRect(bounds); }
function getPetBodyRect(bounds) { return petWindowRuntime.getPetBodyRect(bounds); }

// ── KDE Plasma Wayland eye follow (#1410) — src/linux-kwin-cursor.js ──
// Under the XWayland relaunch the X11 cursor query freezes over native Wayland
// windows; a KWin script pushes the global cursor to the local server instead.
// Eye follow, theme pointer payloads, idle/sleep timing, roam cancel (tick.js)
// and the wake poll (state.js) read it; drag, menus and hover do not.
const _kwinCursorModule = require("./linux-kwin-cursor");
const kwinCursorEligible = _kwinCursorModule.isLinuxKwinCursorEligible({
  ozonePlatform: app.commandLine.getSwitchValue("ozone-platform"),
  isKdeWaylandSession: isKdeWaylandSession(),
});
const _kwinCursor = kwinCursorEligible
  ? _kwinCursorModule.createKwinCursorBridge({
    kwinScripting: require("./kwin-scripting").createKwinScripting({ execFile: require("child_process").execFile }),
    logWarn: (message) => console.warn(message),
  })
  : null;
let kwinCursorStarted = false;
// port: the local server's actual bound port, passed once it is listening.
function syncKwinCursor(port) {
  if (!_kwinCursor) return;
  if (port !== undefined) kwinCursorStarted = true;
  if (!kwinCursorStarted) return;
  const enabled = eyeTrackingEnabledCached !== false;
  if (!enabled && port !== undefined) _kwinCursor.unloadStale();
  _kwinCursor.setEnabled(enabled, port);
}

// ── Main tick — delegated to src/tick.js ──
const _tickCtx = {
  get theme() { return getActiveTheme(); },
  get win() { return win; },
  getPetWindowBounds,
  get currentState() { return _state.getCurrentState(); },
  get currentSvg() { return _state.getCurrentSvg(); },
  get miniMode() { return _mini.getMiniMode(); },
  get miniTransitioning() { return _mini.getMiniTransitioning(); },
  get dragLocked() { return petWindowRuntime.isDragLocked(); },
  get menuOpen() { return menuOpen; },
  get idlePaused() { return idlePaused; },
  get lowPowerIdleMode() { return lowPowerIdleMode; },
  get lowPowerIdlePaused() { return lowPowerIdlePaused; },
  get eyeTrackingEnabled() { return eyeTrackingEnabledCached; },
  get isAnimating() { return _mini.getIsAnimating(); },
  get miniSleepPeeked() { return _mini.getMiniSleepPeeked(); },
  set miniSleepPeeked(v) { _mini.setMiniSleepPeeked(v); },
  get miniPeeked() { return _mini.getMiniPeeked(); },
  set miniPeeked(v) { _mini.setMiniPeeked(v); },
  cancelPendingMiniPeek: (resetState) => _mini.cancelPendingMiniPeek(resetState),
  get mouseOverPet() { return mouseOverPet; },
  set mouseOverPet(v) { mouseOverPet = v; },
  get forceEyeResend() { return forceEyeResend; },
  set forceEyeResend(v) { setForceEyeResend(v); },
  get forceEyeResendBoostUntil() { return forceEyeResendBoostUntil; },
  get startupRecoveryActive() { return _state.getStartupRecoveryActive(); },
  sendToRenderer,
  sendToHitWin,
  isVisualGenerationCurrent,
  setState,
  applyState,
  getIdleVisualChoice,
  getEffectiveAccessoryIds: getEffectivePetAccessoryIds,
  miniPeekIn: (mode) => miniPeekIn(mode),
  miniPeekOut: () => miniPeekOut(),
  getObjRect,
  getHitRectScreen,
  getAssetPointerPayload,
  tickDragWatchdog: () => dragWatchdog.tick(),
  // Never drag, menus or hover; null → use the regular cursor query.
  getVisualCursorPoint: _kwinCursor ? () => _kwinCursor.getPoint() : null,
  get roam() { return _roam; },
  get idleActivity() { return _idleActivity; },
};
const _tick = require("./tick")(_tickCtx);
requestFastTick = (maxDelay) => _tick.scheduleSoon(maxDelay);
const { startMainTick, resetIdleTimer } = _tick;

// ── Terminal focus — delegated to src/focus.js ──
const _focus = require("./focus")({ _allowSetForeground, focusLog });
const {
  initFocusHelper,
  killFocusHelper,
  focusTerminalWindow,
  focusProcessAppWindow,
  findCodeBuddyMacApp,
  findCodeBuddyWindowsApp,
  openCodeBuddyMacApp,
  findRunningCodeBuddyMacApp,
  findRunningCodeBuddyWindowsApp,
  captureGhosttyTerminalId,
  clearMacFocusCooldownTimer,
} = _focus;
const { startAfterPendingLoads } = require("./start-after-pending-loads");
const { webContents: electronWebContents } = require("electron");

_sessionFocusRuntime = createSessionFocusRuntime({
  getSessions: () => sessions,
  findRunningCodeBuddyApp: process.platform === "win32" ? findRunningCodeBuddyWindowsApp : findRunningCodeBuddyMacApp,
  onChange: () => _state.emitSessionSnapshot(),
});
app.on("before-quit", () => _sessionFocusRuntime.dispose());

function getFocusableLocalHudSessionIds() {
  if (!_state || typeof _state.buildSessionSnapshot !== "function") return [];
  return selectFocusableLocalHudSessionIds(_state.buildSessionSnapshot(), { osPlatform: process.platform });
}

function focusTerminalSession(session, sessionId, requestSource, onOutcome) {
  if (!session || (!session.sourcePid && !session.orcaPaneKey)) return false;
  const result = focusTerminalWindow({
    sourcePid: session.sourcePid,
    wtHwnd: getSessionFocusWtHwnd(session),
    cwd: session.cwd,
    editor: session.editor,
    pidChain: session.pidChain,
    tmuxSocket: session.tmuxSocket,
    tmuxClient: session.tmuxClient,
    orcaPaneKey: session.orcaPaneKey,
    herdrPaneId: session.herdrPaneId,
    herdrSocket: session.herdrSocket,
    cmuxTerminalId: session.cmuxTerminalId,
    cmuxSocket: session.cmuxSocket,
    ghosttyTerminalId: session.ghosttyTerminalId,
    sessionId: String(sessionId),
    agentId: session.agentId,
    requestSource,
    ...(onOutcome ? { onOutcome } : {}),
  });
  if (onOutcome && result && typeof result.then === "function") {
    result.then(onOutcome, () => {});
  }
  return result;
}

function focusDashboardSession(sessionId, options = {}) {
  if (!sessionId) return false;
  const requestSource = options.requestSource || "dashboard";
  const id = String(sessionId);
  const session = sessions.get(id);
  const fallbackEntry = options.fallbackEntry && typeof options.fallbackEntry === "object"
    ? options.fallbackEntry
    : null;
  if (!session && !fallbackEntry) {
    focusLog(`focus result branch=none reason=session-not-found source=${requestSource} sid=${id}`);
    return false;
  }

  const settleManualUnread = createManualUnreadSettler(id);
  const focusEntry = mergeSessionFocusEntry(session, fallbackEntry, id);
  const focusTerminal = () => focusTerminalSession(focusEntry, id, requestSource, settleManualUnread);
  const focusTarget = getSessionFocusTarget(focusEntry, {
    osPlatform: process.platform,
    getSessionFocusAvailability: entry => _sessionFocusRuntime.getAvailability(entry),
  });
  if (focusTarget.type === "codex-app") {
    // Existing local process activation only: no protocol, resume or launcher.
    Promise.resolve(focusProcessAppWindow({ sourcePid: focusEntry.sourcePid, agentPid: focusEntry.agentPid }))
      .then((result) => {
        focusLog(`focus result branch=codex-app reason=${result.reason || "unknown"} source=${requestSource} sid=${id}`);
        if (settleManualUnread) settleManualUnread(result);
      })
      .catch(() => focusLog(`focus result branch=codex-app reason=process-focus-failed source=${requestSource} sid=${id}`));
    return true;
  }
  if (focusTarget.type === "codex-thread" && focusTarget.url) {
    const pending = focusCodexThreadTarget({
      shell,
      focusEntry,
      sessionId: id,
      requestSource,
      url: focusTarget.url,
      focusLog,
      focusTerminalSession: settleManualUnread ? focusTerminal : focusTerminalSession,
    });
    if (settleManualUnread) Promise.resolve(pending).then(settleManualUnread, () => {});
    return true;
  }

  if (focusTarget.type === "codebuddy-ide") {
    const isWindowsHost = process.platform === "win32";
    const pending = focusCodeBuddyIdeTarget({
      shell,
      focusEntry,
      sessionId: id,
      requestSource,
      focusLog,
      focusTerminalSession: settleManualUnread ? focusTerminal : focusTerminalSession,
      platform: process.platform,
      findApp: isWindowsHost ? findCodeBuddyWindowsApp : findCodeBuddyMacApp,
      findRunningApp: () => _sessionFocusRuntime.verify(focusEntry),
      // Windows has no bundle activation; leaving openApp unset makes a build
      // without the route (or a failed deep link) use the window focus below.
      ...(isWindowsHost ? {} : { openApp: openCodeBuddyMacApp }),
    });
    if (settleManualUnread) Promise.resolve(pending).then(settleManualUnread, () => {});
    return true;
  }

  if (focusTarget.type === "dsh-desktop" && focusTarget.url) {
    const pending = focusDshDesktopTarget({
      shell,
      focusEntry,
      sessionId: id,
      requestSource,
      url: focusTarget.url,
      focusLog,
      publishDshFocus,
    });
    if (settleManualUnread) Promise.resolve(pending).then(settleManualUnread, () => {});
    return true;
  }

  if (focusTarget.type === "terminal") {
    return focusTerminal();
  }

  if (focusEntry.platform === "webui") {
    focusLog(`focus result branch=none reason=webui-unfocusable source=${requestSource} sid=${id}`);
  } else {
    focusLog(`focus result branch=none reason=${focusTarget.reason || "no-source-pid"} source=${requestSource} sid=${id}`);
  }
  return false;
}

function isConfirmedFocusOutcome(outcome) {
  if (!outcome || typeof outcome !== "object") return false;
  if (outcome.orcaPane && outcome.orcaPane.ok !== true) return false;
  // Telegram Direct Send needs a strict allowlist for typing; a reminder only needs the target window in front.
  return outcome.focused === true || outcome.confirmed === true || outcome.submitted === true
    || (!!outcome.targetHwnd && outcome.targetHwnd === outcome.foregroundHwnd);
}

function createManualUnreadSettler(sessionId) {
  const id = String(sessionId || "");
  const session = sessions.get(id);
  if (session?.manuallyUnread !== true || !Number.isFinite(session.manuallyUnreadAt)) return null;
  const expectedManuallyUnreadAt = session.manuallyUnreadAt;
  return (outcome) => {
    if (!isConfirmedFocusOutcome(outcome)) return false;
    return _state.clearSessionManualUnread(id, { expectedManuallyUnreadAt });
  };
}

function hideDashboardSession(sessionId) {
  if (!_state || typeof _state.dismissSession !== "function") {
    return { status: "error", message: "session state is not ready" };
  }
  const removed = _state.dismissSession(String(sessionId || ""));
  return removed
    ? { status: "ok" }
    : { status: "not-found" };
}

const openDashboardSessionFolder = createSessionFolderOpener({
  getSession: (sessionId) => sessions.get(sessionId),
  openPath: (cwd) => shell.openPath(cwd),
});

const _dashboard = require("./dashboard")({
  onSessionListShown: () => noteDashboardShown(),
  get lang() { return lang; },
  t: (key) => translate(key),
  getSessionSnapshot: () => _state.buildSessionSnapshot(),
  getI18n: () => getDashboardI18nPayload(),
  focusSession: (sessionId, options) => focusDashboardSession(sessionId, options),
  isAppQuitting: () => isQuitting,
  getPetWindowBounds,
  getNearestWorkArea,
  getSettingsWindow: () => settingsWindowRuntime.getWindow(),
  getTextScale: (bounds) => effectiveTextScaleForKey(
    getDisplayKeyForBounds(bounds)
    || getWindowDisplayKey(_dashboard ? _dashboard.getWindow() : null)
    || getPetDisplayKey()
  ),
  getSavedBounds: () => _settingsController.get("dashboardWindowBounds"),
  onSaveBounds: (bounds) => _settingsController.applyUpdate("dashboardWindowBounds", bounds),
  iconPath: settingsWindowRuntime.getIconPath(),
});
showDashboard = _dashboard.showDashboard;
// The keyboard mode is a temporary state of the real Dashboard page, so it is
// owned by the Dashboard rather than by a second window/renderer.
showQuickSelect = () => _dashboard.quick.show();
broadcastDashboardSessionSnapshot = (snapshot) => {
  _dashboard.broadcastSessionSnapshot(snapshot);
};
sendDashboardI18n = () => {
  _dashboard.sendI18n();
};
// The quick host is a real window whose own `close` handler refuses to close
// (it is a borrow surface for the shared page, not something the user destroys).
// Electron closes every window BEFORE `will-quit`, so disposing it only there
// deadlocks a normal Quit: the close is refused, the window survives and
// `will-quit` never arrives. Tear it down while the app is still deciding to
// quit; the `will-quit` call stays as an idempotent backstop for a host created
// after that point.
// A review process still running after Clawd exits has no reader left, and its
// verdict can no longer reach a permission decision. Stop it before the rest of
// the quit path runs. Kept as its own listener so the quick-host teardown below
// stays a single, directly testable line.
app.on("before-quit", () => stopActivePermissionReviews());
app.on("before-quit", () => _dashboard.quick.dispose());
app.on("will-quit", () => _dashboard.quick.dispose());

// ── First-run onboarding tutorial ──
// Buckets the installable agents for the tutorial's step 2. We call the
// detector with skipDefaultIntegrations:false so the default integrations are
// present in the report; the bucketer still exempts them from cleanup (#895 —
// a missing ~/.codex is not evidence that a Codex hook is stale), so this flag
// only affects the active/install buckets.
function buildTutorialAgentOnboardingState() {
  const { detectAgentInstallations } = require("./agent-installation-detector");
  const { INSTALLABLE_AGENT_IDS } = require("./settings-actions-agents");
  const { bucketAgentsForTutorial } = require("./tutorial-agent-buckets");
  let detection = { agents: [] };
  try {
    detection = detectAgentInstallations({ skipDefaultIntegrations: false }) || detection;
  } catch (err) {
    console.warn("Clawd: tutorial agent detection failed:", err && err.message);
  }
  return bucketAgentsForTutorial({
    detectionAgents: detection.agents,
    agentsPref: _settingsController.get("agents") || {},
    installableIds: INSTALLABLE_AGENT_IDS,
    getAgentIconUrl,
  });
}

// The editable shortcuts the tutorial teaches. Reflects the user's current
// binding (null when they've unassigned it) and falls back to the shipped
// default only when the key has never been touched.
function buildTutorialShortcutsSummary() {
  const { SHORTCUT_ACTIONS, SHORTCUT_ACTION_IDS } = require("./shortcut-actions");
  const userShortcuts = _settingsController.get("shortcuts") || {};
  return SHORTCUT_ACTION_IDS.filter((id) => {
    const action = SHORTCUT_ACTIONS[id] || {};
    return action.showInTutorial !== false;
  }).map((id) => {
    const action = SHORTCUT_ACTIONS[id] || {};
    const accelerator = Object.prototype.hasOwnProperty.call(userShortcuts, id)
      ? userShortcuts[id]
      : action.defaultAccelerator;
    return {
      id,
      label: translate(action.labelKey),
      accelerator,
      defaultAccelerator: action.defaultAccelerator,
      persistent: !!action.persistent,
    };
  });
}

// The welcome screen uses the app icon so first run feels like product setup.
// Keep this as a file URL so repeated tutorial state pushes don't clone the
// 1.46 MB PNG as a base64 string on every agent/shortcut update.
let _tutorialHeroSrcCache = null;
function getTutorialHeroSrc() {
  if (_tutorialHeroSrcCache != null) return _tutorialHeroSrcCache;
  try {
    _tutorialHeroSrcCache = pathToFileURL(path.join(__dirname, "..", "assets", "icon.png")).href;
  } catch (err) {
    console.warn("Clawd: failed to resolve tutorial icon:", err && err.message);
    _tutorialHeroSrcCache = "";
  }
  return _tutorialHeroSrcCache;
}

let _tutorialDoneHeroSvgCache = null;
function getTutorialDoneHeroSvg() {
  if (_tutorialDoneHeroSvgCache != null) return _tutorialDoneHeroSvgCache;
  try {
    _tutorialDoneHeroSvgCache = fs.readFileSync(
      path.join(__dirname, "..", "assets", "svg", "clawd-about-hero.svg"),
      "utf8"
    );
  } catch (err) {
    console.warn("Clawd: failed to read tutorial done hero:", err && err.message);
    _tutorialDoneHeroSvgCache = "";
  }
  return _tutorialDoneHeroSvgCache;
}

const _tutorial = require("./tutorial")({
  t: (key) => translate(key),
  getI18n: () => getDashboardI18nPayload().translations,
  getLang: () => lang,
  getLangs: () => SUPPORTED_LANGS.slice(),
  // Let the user override the (system-seeded) language right from the wizard.
  // Persists as their chosen language; the set-lang IPC re-pushes state so the
  // whole wizard re-localizes immediately.
  setLang: (value) => {
    if (typeof value === "string" && SUPPORTED_LANGS.includes(value)) {
      _settingsController.applyUpdate("lang", value);
    }
  },
  getHeroSrc: () => getTutorialHeroSrc(),
  getDoneHeroSvg: () => getTutorialDoneHeroSvg(),
  iconPath: settingsWindowRuntime.getIconPath(),
  getAgentOnboardingState: () => buildTutorialAgentOnboardingState(),
  // install/uninstall route through the controller's command API so the commit
  // (integrationInstalled flag, hint cleanup, monitor start/stop) persists and
  // validates exactly as the Settings → Agents path does.
  installAgent: (agentId) => _settingsController.applyCommand("installAgentIntegration", { agentId }),
  uninstallAgent: (agentId) => _settingsController.applyCommand("uninstallAgentIntegration", { agentId }),
  registerShortcut: (payload) => _settingsController.applyCommand("registerShortcut", payload),
  resetShortcut: (payload) => _settingsController.applyCommand("resetShortcut", payload),
  openSettingsTab: (tab) => settingsWindowRuntime.open({ tab }),
  markTutorialSeen: () => {
    _settingsController.applyUpdate("tutorialSeen", true);
  },
  getShortcutsSummary: () => buildTutorialShortcutsSummary(),
  getTextScale: () => effectiveTextScaleForKey(
    getWindowDisplayKey(_tutorial ? _tutorial.getWindow() : null) || getPetDisplayKey()
  ),
});

// Shared with session-hud.js on purpose: the Settings "show beside the pet"
// list has to be built from the SAME provider table and draw rule that sizes
// the cluster window, or the list can offer a provider that never draws.
const _ringGeom = require("./quota-ring-geometry");

const _sessionHud = require("./session-hud")({
  get win() { return win; },
  get petHidden() { return petWindowRuntime.isPetEffectivelyHidden(); },
  get sessionHudEnabled() { return sessionHudEnabled; },
  get sessionStatusBadgeEnabled() { return sessionStatusBadgeEnabled; },
  get doNotDisturb() { return doNotDisturb; },
  get sessionHudShowStateLabels() { return sessionHudShowStateLabels; },
  get sessionHudStateLabelStyle() { return sessionHudStateLabelStyle; },
  get sessionHudShowElapsed() { return sessionHudShowElapsed; },
  get sessionHudShowContextUsage() { return sessionHudShowContextUsage; },
  get sessionHudShowQuota() { return sessionHudShowQuota; },
  get quotaRingDisplayMode() { return quotaRingDisplayMode; },
  get quotaRingShownProviders() { return quotaRingShownProviders; },
  get quotaRingHiddenProviders() { return quotaRingHiddenProviders; },
  get sessionHudPinned() { return sessionHudPinned; },
  get lowPowerIdleMode() { return lowPowerIdleMode; },
  getMiniMode: () => _mini.getMiniMode(),
  getMiniTransitioning: () => _mini.getMiniTransitioning(),
  getSessionSnapshot: () => _state.buildSessionSnapshot(),
  getI18n: () => getDashboardI18nPayload(),
  t: (key) => translate(key),
  setSessionManualUnread: (sessionId, unread) => _state.setSessionManualUnread(sessionId, unread),
  popupMenuFromOwner: (menu, onClose) => _menu.popupMenuFromOwner(menu, onClose),
  getPetWindowBounds,
  getHitRectScreen,
  getSessionHudAnchorRect,
  getPetBodyRect,
  getNearestWorkArea,
  getTextScale: () => getTextScaleForPetWindows(),
  getPermissionBubbleBounds: () => _perm.getVisibleBubbleBounds(),
  getUpdateBubbleWindow: () => _updateBubble.getBubbleWindow(),
  guardAlwaysOnTop,
  reapplyMacVisibility,
  onReservedOffsetChange: () => repositionFloatingBubbles(),
});
repositionSessionHud = _sessionHud.repositionSessionHud;
repositionQuotaRing = _sessionHud.repositionQuotaRing;
syncSessionHudVisibility = _sessionHud.syncSessionHud;
broadcastSessionHudSnapshot = _sessionHud.broadcastSessionSnapshot;
sendSessionHudI18n = _sessionHud.sendI18n;
getSessionHudReservedOffset = _sessionHud.getHudReservedOffset;
getSessionHudWindow = _sessionHud.getWindow;
getQuotaRingWindow = _sessionHud.getQuotaRingWindow;
getSessionStatusBadgeWindow = _sessionHud.getStatusBadgeWindow;
noteDashboardShown = _sessionHud.noteDashboardShown;

agentRuntime = createAgentRuntimeMain({
  // Local rollout files survive a host reboot; their old unfinished turns do
  // not prove a Codex client has started again in this boot. Null means no
  // boundary (uptime unavailable) and must not block startup.
  localCodexBootTimeMs: estimateHostBootTimeMs(),
  codexProfiles,
  getServer: () => _server,
  getStateRuntime: () => _state,
  getPermissionRuntime: () => _perm,
  getKiroDesktopReminderContext: () => _permCtx,
  isAgentEnabled: (agentId) => _runtimeAgentGate.isAgentEnabled(agentId),
  updateSession: (sessionId, state, event, opts) => updateSession(sessionId, state, event, opts),
  debugLog: (msg) => sessionLog(msg),
  captureGhosttyTerminalId,
  clearCodexNotifyBubbles: (...args) => clearCodexNotifyBubbles(...args),
  showCodexUserInputBubble: (...args) => showCodexUserInputBubble(...args),
  clearCodexUserInputBubbles: (...args) => clearCodexUserInputBubbles(...args),
  loadCodexArchiveTracker: () => require("./codex-archive-tracker"),
  onCodexArchiveLifecycleEnd: (payload) => {
    if (sessionAutomationCoordinator) sessionAutomationCoordinator.onSessionLifecycleEnd(payload);
  },
});

// ── HTTP server — delegated to src/server.js ──
const _serverCtx = {
  handleKwinCursorRequest: _kwinCursor ? (req, res) => _kwinCursor.handleRequest(req, res) : null,
  get manageClaudeHooksAutomatically() { return manageClaudeHooksAutomatically; },
  get autoStartWithClaude() { return autoStartWithClaude; },
  get claudeQuotaCollectionEnabled() { return claudeQuotaCollectionEnabled; },
  get doNotDisturb() { return doNotDisturb; },
  shouldDropForDnd: () => _state.shouldDropForDnd ? _state.shouldDropForDnd() : doNotDisturb,
  get hideBubbles() { return getAllBubblesHidden(); },
  getBubblePolicy: getRuntimeBubblePolicy,
  get pendingPermissions() { return pendingPermissions; },
  get PASSTHROUGH_TOOLS() { return PASSTHROUGH_TOOLS; },
  get STATE_SVGS() { return _state.STATE_SVGS; },
  get sessions() { return sessions; },
  getCodexProfiles: () => agentRuntime && typeof agentRuntime.getCodexProfiles === "function"
    ? agentRuntime.getCodexProfiles()
    : [],
  getCustomAgentIds: () => (_settingsController.get("customApplications") || [])
    .map((application) => application && application.id)
    .filter(Boolean),
  onHookEventRecorded: (event) => {
    if (!event || event.route !== "state" || event.outcome !== "accepted") return;
    const registered = (_settingsController.get("customApplications") || [])
      .some((application) => application && application.id === event.agentId);
    if (!registered) return;
    broadcastSettingsWindow("settings:agent-activity", {
      agentId: event.agentId,
      timestamp: event.timestamp,
      eventType: event.eventType,
    });
  },
  // #627 residual: synchronous server-side wt_hwnd sample for UserPromptSubmit
  // (src/server-route-state.js). Initialized once above; never re-created per
  // request.
  captureForegroundWindowsTerminal: _captureForegroundWindowsTerminal,
  debugLog: (msg) => sessionLog(msg),
  recordWindowsProcessChainShadow: (record) => recordWindowsProcessChainShadow(record),
  isAgentEnabled: (agentId) => _runtimeAgentGate.isAgentEnabled(agentId),
  shouldSyncAgentIntegration: (agentId) =>
    _runtimeAgentGate.shouldSyncAgentIntegration(agentId),
  getAgentIntegrationOptions: _getAgentIntegrationOptions,
  // Extra Claude config folders (prefs.agents["claude-code"].configDirs),
  // read live so every queued hook task sees the current list.
  getClaudeConfigDirs: _getClaudeConfigDirEntries,
  isAgentPermissionsEnabled: (agentId) => _runtimeAgentGate.isAgentPermissionsEnabled(agentId),
  notifyCodexRemoteFallback: (payload) => (
    _codexRemoteFallbackNotice ? _codexRemoteFallbackNotice.notify(payload) : false
  ),
  queueCodexRemoteFallbackForEntry: (entry) => (
    callRuntimeMethod(_perm, "queueCodexRemoteFallbackForEntry", entry)
  ),
  onCodexRemoteStateEvent: (payload) => (
    _codexRemoteFallbackNotice ? _codexRemoteFallbackNotice.handleStateEvent(payload) : false
  ),
  // External review (#995): the route derives the review verdict at accept
  // time, so it needs the same effective-mode and reminder gates the
  // permission runtime uses. Values are read from the shared controller and
  // coordinator; nothing is cached per request.
  getEffectivePermissionAutomationMode: (entry, options) =>
    sessionAutomationCoordinator
      ? sessionAutomationCoordinator.getEffectiveMode(entry, options)
      : (_settingsController.get("permissionAutomationMode") || "off"),
  hasSessionAutomationOverride: (entry) =>
    !!(
      sessionAutomationCoordinator
      && sessionAutomationCoordinator.getRecordForEntry(entry)
    ),
  isDestructiveReminderEnabled: () =>
    _settingsController.get("destructiveActionReminder") === true,
  getPermissionReviewConfig: () => ({
    command: _settingsController.get("permissionReviewCommand"),
    timeoutMs: _settingsController.get("permissionReviewTimeoutMs"),
  }),
  isAgentSubagentPermissionsEnabled: (agentId) => _runtimeAgentGate.isAgentSubagentPermissionsEnabled(agentId),
  isCodexNativeNotificationSoundEnabled: () => _runtimeAgentGate.isCodexNativeNotificationSoundEnabled(),
  getCodexPermissionMode: () => _runtimeAgentGate.getCodexPermissionMode(),
  isCodexPermissionInterceptEnabled: () => _runtimeAgentGate.isCodexPermissionInterceptEnabled(),
  codexSubagentClassifier: agentRuntime.getCodexSubagentClassifier(),
  setState,
  updateSession: agentRuntime.updateSessionFromServer,
  observeClaudeToolPhase: _state.observeClaudeToolPhase,
  updateSessionMetadata: agentRuntime.updateSessionMetadataFromServer,
  shouldSuppressCodexArchive: (rawSessionId, opts) =>
    agentRuntime.shouldSuppressCodexArchive(rawSessionId, opts),
  clearClaudeStatuslineAuthority: (profileId) => _state.clearClaudeStatuslineAuthority(profileId),
  clearLocalClaudeQuota: () => _state.clearLocalClaudeQuota(),
  updateAccountQuota: (host, quotas) => _state.updateAccountQuota(host, quotas),
  resolvePermissionEntry,
  sendPermissionResponse,
  addPendingPermission,
  removePendingPermission,
  isPermissionEntryLive,
  canAutoResolvePendingPermission,
  wouldAutoAllowPermission,
  maybeAutoResolveSessionPermission: (entry, options) =>
    !!(sessionAutomationCoordinator
      && sessionAutomationCoordinator.resolveIfAllowed(entry, options)),
  showPermissionBubble,
  showCodexUserInputBubble,
  showDshUserInputBubble,
  syncPermissionBubbleContent,
  clearCodexUserInputBubbles,
  showClaudeTurnAskBubble,
  clearClaudeTurnAskBubbles,
  clearDshUserInputBubbles,
  trackClaudeTurnAskReminder: (payload) => claudeTurnAskReminder.track(payload),
  resolveClaudeTurnAskReminder: (sessionId) => claudeTurnAskReminder.resolve(sessionId),
  handleTestResult: (result, context) => handleTestResult(result, context),
  maybeStartRemoteApproval,
  replyOpencodeFamilyPermission,
  dismissOpencodeFamilyPermissionResolvedExternally,
  syncPermissionShortcuts,
  permLog,
  // #898: the settings watcher pauses Claude hook auto-repair when settings.json
  // shrinks suspiciously (a third-party overwrite). The server already dedups to
  // once per persisting shrink via its shrinkNotified flag; surface that pause
  // as an active Windows tray balloon so the user knows repair is on hold without
  // opening Doctor — mirroring fireCodexHookNudge's balloon.
  notifySuspiciousShrink: () => {
    try {
      if (process.platform !== "win32") return;
      const tray = _menu && typeof _menu.getTray === "function" ? _menu.getTray() : null;
      trayBalloonOwner.show(tray, {
        iconType: "warning",
        title: translate("claudeHookGuardNudgeTitle"),
        content: translate("claudeHookGuardNudgeBody"),
      });
    } catch (err) {
      console.warn("Clawd: Claude hook guard balloon failed:", err && err.message);
    }
  },
};
Object.assign(_serverCtx, require("./local-server-port-hint"));
const _server = require("./server")(_serverCtx);
const { startHttpServer, getHookServerPort } = _server;

// ── LAN WebSocket bridge for PWA mobile clients (lazy-loaded) ──
let _lanWss = null;
let _mobilePreviewReconcileRevision = 0;
let _mobilePreviewReconcileTail = Promise.resolve();

function setMobilePermissionObservationEnabled(enabled) {
  const observation = _perm && _perm.permissionObservation;
  if (observation && typeof observation.setEnabled === "function") {
    observation.setEnabled(enabled === true);
  }
}

function ensureMobilePreviewServer() {
  if (_lanWss) return _lanWss;
  const { initMobilePreviewServer } = require("./network/mobile-preview-server");
  _lanWss = initMobilePreviewServer({
    sessions,
    rotationMs: !app.isPackaged ? Number(process.env.CLAWD_MOBILE_ROTATION_MS) : undefined,
    permissionObservation: _perm && _perm.permissionObservation,
    getLang: () => lang,
    log: (message) => sessionLog(message),
  });
  return _lanWss;
}

function enqueueMobilePreviewReconcile(snapshot = _settingsController.getSnapshot()) {
  const desired = {
    revision: ++_mobilePreviewReconcileRevision,
    sessionEnabled: snapshot && snapshot.mobilePreviewEnabled === true,
    permissionEnabled: !!(
      snapshot
      && snapshot.mobilePreviewEnabled === true
      && snapshot.mobilePermissionPreviewEnabled === true
    ),
  };

  _mobilePreviewReconcileTail = _mobilePreviewReconcileTail
    .catch((err) => {
      console.warn("Clawd: prior mobile preview reconcile failed:", err && err.message);
    })
    .then(async () => {
      if (desired.revision !== _mobilePreviewReconcileRevision) return;
      if (!desired.sessionEnabled) {
        setMobilePermissionObservationEnabled(false);
        if (_lanWss) await _lanWss.cleanup();
        return;
      }

      const server = ensureMobilePreviewServer();
      if (desired.revision !== _mobilePreviewReconcileRevision) return;
      setMobilePermissionObservationEnabled(desired.permissionEnabled);
      await startMobilePreviewServerSafely(server, {
        source: "settings-reconcile",
        onError: (err) => console.warn(
          "Clawd mobile preview: start failed:",
          err && err.message ? err.message : err,
        ),
      });

      // A newer disable may have committed while listen() was in flight.
      // Never leave that stale listener alive while the queued successor waits.
      if (desired.revision !== _mobilePreviewReconcileRevision) {
        const latest = _settingsController.getSnapshot();
        if (!latest || latest.mobilePreviewEnabled !== true) await server.cleanup();
      }
    })
    .catch((err) => {
      console.warn("Clawd: mobile preview reconcile failed:", err && err.message);
    });

  // Synchronous facade: settings-effect-router must never receive a rejecting
  // Promise because safeCall only contains synchronous throws.
  return undefined;
}

function updateLog(msg) {
  if (!updateDebugLog) return;
  const { rotatedAppend } = require("./log-rotate");
  rotatedAppend(updateDebugLog, `[${new Date().toISOString()}] ${msg}\n`);
}

function sessionLog(msg) {
  if (!sessionDebugLog) return;
  const { rotatedAppend } = require("./log-rotate");
  rotatedAppend(sessionDebugLog, `[${formatLocalTimestamp()}] ${msg}\n`);
}

ipcMain.on("sound-playback-error", (_event, payload) => {
  const phase = payload && typeof payload.phase === "string"
    ? payload.phase.replace(/[^a-z0-9_-]/gi, "").slice(0, 32)
    : "unknown";
  const message = payload && typeof payload.message === "string"
    ? payload.message.replace(/\s+/g, " ").slice(0, 240)
    : "unknown";
  sessionLog(`sound playback error phase=${phase || "unknown"} message=${message || "unknown"}`);
});

function focusLog(msg) {
  if (!focusDebugLog) return;
  const { rotatedAppend } = require("./log-rotate");
  rotatedAppend(focusDebugLog, `[${new Date().toISOString()}] ${msg}\n`);
}

function getTelegramApprovalClient() {
  const controller = _telegramMigrationController;
  if (controller && typeof controller.getSnapshot === "function") {
    const snap = controller.getSnapshot() || {};
    if (isNativeTelegramApprovalSelected(snap)) {
      if (snap.state === "NATIVE_ACTIVE"
        && telegramNativeRunner
        && typeof telegramNativeRunner.isPolling === "function"
        && telegramNativeRunner.isPolling()
        && typeof telegramNativeRunner.requestApproval === "function") {
        return telegramNativeRunner;
      }
      return null;
    }
  }
  return null;
}

// Completion notifications are native-only.
function getTelegramCompanionClient() {
  const controller = _telegramMigrationController;
  if (controller && typeof controller.getSnapshot === "function") {
    const snap = controller.getSnapshot() || {};
    if (snap.state === "NATIVE_ACTIVE"
      && telegramNativeRunner
      && typeof telegramNativeRunner.sendNotification === "function") {
      return telegramNativeRunner;
    }
  }
  return null;
}

function getFeishuApprovalClient() {
  return feishuApprovalClient && typeof feishuApprovalClient.isConnected === "function" && feishuApprovalClient.isConnected()
    ? feishuApprovalClient
    : null;
}

function getConfiguredFeishuApprovalClient() {
  return feishuApprovalClient && typeof feishuApprovalClient.isEnabled === "function" && feishuApprovalClient.isEnabled()
    ? feishuApprovalClient
    : null;
}

function telegramApprovalLog(level, message, meta = {}) {
  const diagnosticMeta = sanitizeTelegramApprovalLogMeta(meta);
  const parts = [`telegram approval ${level}: ${message}`];
  if (meta && meta.text) parts.push(String(meta.text).trim());
  if (meta && meta.error) parts.push(String(meta.error).trim());
  for (const key of ["errorClass", "errorCode", "delayMs", "id", "sessionId", "messageId", "status", "reason", "fallbackReason"]) {
    const value = meta && meta[key];
    if (value !== undefined && value !== null && value !== "") {
      parts.push(`${key}=${String(value).trim()}`);
    }
  }
  for (const key of ["outcome", "mode", "proxy"]) {
    const value = diagnosticMeta[key];
    if (value) parts.push(`${key}=${value}`);
  }
  permLog(parts.filter(Boolean).join(" | "));
}

function feishuApprovalLog(level, message, meta = {}) {
  const parts = [`feishu approval ${level}: ${message}`];
  if (meta && meta.text) parts.push(String(meta.text).trim());
  if (meta && meta.error) parts.push(String(meta.error).trim());
  for (const key of ["requestId", "messageId", "decision", "matched", "code", "stage", "httpStatus", "businessCode", "networkCode"]) {
    const value = meta && meta[key];
    if (value !== undefined && value !== null && value !== "") {
      parts.push(`${key}=${String(value).trim()}`);
    }
  }
  const config = getFeishuApprovalPrefs();
  const secrets = getFeishuApprovalSecrets();
  const redactionSecrets = feishuApprovalSettings.redactionSecretsForFeishuApproval(config, secrets);
  for (const secret of redactionSecrets) {
    if (!secret) continue;
    for (let i = 0; i < parts.length; i += 1) {
      parts[i] = String(parts[i]).split(String(secret)).join("<redacted>");
    }
  }
  permLog(parts.filter(Boolean).join(" | "));
}

function getTelegramApprovalPrefs() {
  return telegramApprovalSettings.normalizeTelegramApproval(_settingsController.get("tgApproval"));
}

function getTelegramSessionAutomationRoute() {
  const config = getTelegramApprovalPrefs();
  const token = getTelegramApprovalTokenStatus();
  const migration = getTelegramMigrationPrefs();
  const key = config && config.targetSessionKey;
  const match = typeof key === "string" ? key.match(/^telegram:(-?\d+)/) : null;
  return {
    transport: typeof migration.transport === "string" ? migration.transport : "off",
    allowedUserId: (config && config.allowedTgUserId) || "",
    chatId: match ? match[1] : "",
    tokenStored: !!(token && token.tokenStored),
    tokenFileMtimeMs: (token && token.tokenFileMtimeMs) || 0,
    tokenFileDigest: telegramTokenFileDigest(getTelegramApprovalPaths().tokenEnvFilePath),
  };
}

function syncTelegramSessionAutomationRoute(route = getTelegramSessionAutomationRoute()) {
  if (
    telegramNativeRunner
    && typeof telegramNativeRunner.syncSessionAutomationRoute === "function"
  ) {
    telegramNativeRunner.syncSessionAutomationRoute(route);
  }
}

function getFeishuApprovalPrefs() {
  return feishuApprovalSettings.normalizeFeishuApproval(_settingsController.get("feishuApproval"));
}

function getTelegramMigrationPrefs() {
  const raw = _settingsController.get("tgMigration");
  return raw && typeof raw === "object" ? raw : {};
}

function readTelegramMigrationPrefsForController() {
  const raw = { ...getTelegramMigrationPrefs() };
  if (typeof raw.legacyEnabled !== "boolean") {
    raw.legacyEnabled = getTelegramApprovalPrefs().enabled === true;
  }
  return raw;
}

function hasCompleteTelegramApprovalConfig(config, tokenInfo) {
  return !!(
    tokenInfo && tokenInfo.tokenStored === true
    && config && config.allowedTgUserId
    && config.targetSessionKey
  );
}

function buildTelegramApprovalIdentitySignature(config) {
  const normalized = telegramApprovalSettings.normalizeTelegramApproval(config);
  return JSON.stringify({
    allowedTgUserId: normalized.allowedTgUserId,
    targetSessionKey: normalized.targetSessionKey,
  });
}

async function applySettingsUpdateOrThrow(key, value, label) {
  const result = await Promise.resolve(_settingsController.applyUpdate(key, value));
  if (!result || result.status !== "ok") {
    throw new Error((result && result.message) || `${label || key} update failed`);
  }
  return result;
}

async function setTelegramApprovalEnabledForMigration(enabled) {
  const current = getTelegramApprovalPrefs();
  if (current.enabled === enabled) return;
  suppressTelegramMigrationReconcile += 1;
  try {
    await applySettingsUpdateOrThrow("tgApproval", { ...current, enabled }, "tgApproval");
  } finally {
    suppressTelegramMigrationReconcile = Math.max(0, suppressTelegramMigrationReconcile - 1);
  }
}

async function persistTelegramMigrationPatch(patch) {
  const cur = getTelegramMigrationPrefs();
  // Disable the retired v0.8 flag before publishing the native/off transport
  // decision. If either write fails, the controller never exposes the target
  // state in memory; this ordering also prevents a partial write from reviving
  // legacy behavior in an older build.
  if (patch && (patch.transport === "native" || patch.transport === "off")) {
    await setTelegramApprovalEnabledForMigration(false);
  }
  await applySettingsUpdateOrThrow("tgMigration", { ...cur, ...patch }, "tgMigration");
}

// Canonical paths only — no env-var override. The Settings "Save token" button,
// native token store, and tokenStatus all share this single location so a
// malicious or accidental env override cannot redirect the writer.
function getTelegramApprovalPaths() {
  const userDataDir = app.getPath("userData");
  return {
    userDataDir,
    tokenEnvFilePath: telegramApprovalSettings.defaultTokenEnvFilePath(userDataDir),
  };
}

function getFeishuApprovalPaths() {
  const userDataDir = app.getPath("userData");
  return {
    userDataDir,
    secretsEnvFilePath: feishuApprovalSettings.defaultSecretsEnvFilePath(userDataDir),
  };
}

function getFeishuApprovalSecrets() {
  const paths = getFeishuApprovalPaths();
  return feishuApprovalSettings.readSecretsEnvFile({
    fs,
    filePath: paths.secretsEnvFilePath,
  });
}

function getFeishuApprovalSecretInfo() {
  const paths = getFeishuApprovalPaths();
  return feishuApprovalSettings.readMaskedSecrets({
    fs,
    filePath: paths.secretsEnvFilePath,
  });
}

// Anything that changes the live connection must be in here. `platform` in
// particular: switching Feishu <-> Lark has to tear the client down so the WS
// reconnects to the new host and the cached REST client (and its token cache,
// which is per-domain) is dropped with it. `lang` is deliberately absent — the
// translator reads it dynamically, so a language switch must not bounce the
// long connection.
function buildFeishuApprovalBindingSignatureFields(
  config,
  secrets,
  revision = feishuApprovalSecretsRevision,
) {
  return {
    enabled: config.enabled === true,
    platform: config.platform,
    credentialPlatform: secrets.credentialPlatform,
    idType: config.idType,
    approverId: config.approverId,
    approverSource: config.approverSource,
    approverBoundPlatform: config.approverBoundPlatform,
    approverBoundAppId: config.approverBoundAppId,
    appId: secrets.appId,
    secretsRevision: revision,
  };
}

function buildFeishuApprovalSignature(config, paths, secrets) {
  return JSON.stringify({
    ...buildFeishuApprovalBindingSignatureFields(config, secrets),
    secretsEnvFilePath: paths.secretsEnvFilePath,
    connectionTimeoutSeconds: config.connectionTimeoutSeconds,
  });
}

function buildFeishuSessionAutomationRouteSignature(config, secrets, revision = feishuApprovalSecretsRevision) {
  return JSON.stringify(buildFeishuApprovalBindingSignatureFields(config, secrets, revision));
}

function prepareFeishuSessionAutomationRouteChange(nextRouteSignature) {
  const client = feishuApprovalClient;
  if (
    !client
    || !feishuSessionAutomationRouteSignature
    || nextRouteSignature === feishuSessionAutomationRouteSignature
  ) {
    return false;
  }
  if (typeof client.markSessionAutomationRouteStale === "function") {
    client.markSessionAutomationRouteStale();
  }
  if (sessionAutomationCoordinator) {
    sessionAutomationCoordinator.onRemoteClientRouteChange(client);
  }
  return true;
}

function getFeishuApprovalStatus() {
  const config = getFeishuApprovalPrefs();
  const secrets = getFeishuApprovalSecrets();
  const ready = feishuApprovalSettings.readiness(config, secrets);
  const credentialEvaluation = feishuApprovalSettings.evaluateFeishuApprovalConfiguration(
    config,
    secrets,
    {
      requireEnabled: false,
      requireApprover: false,
    },
  );
  const setupEvaluation = feishuApprovalSettings.evaluateFeishuApprovalConfiguration(
    config,
    secrets,
    {
      requireEnabled: false,
      requireApprover: true,
    },
  );
  const clientStatus = feishuApprovalClient && typeof feishuApprovalClient.getStatus === "function"
    ? feishuApprovalClient.getStatus()
    : { status: "stopped" };
  return {
    ...clientStatus,
    enabled: config.enabled === true,
    // The platform the runtime actually resolved, so the settings page renders
    // the right brand/guide and a mismatch is visible while troubleshooting.
    platform: config.platform,
    configured: ready.ready === true,
    reason: ready.reason || "",
    message: clientStatus.message || ready.message || "",
    credentialReady: credentialEvaluation.ok === true,
    credentialReason: credentialEvaluation.ok ? "" : credentialEvaluation.code || "invalid-config",
    configurationReady: setupEvaluation.ok === true,
    setupReason: setupEvaluation.ok ? "" : setupEvaluation.code || "invalid-config",
    connectionTimeoutSeconds: config.connectionTimeoutSeconds,
    // Two different questions, deliberately two fields:
    //   secretsStored     — is ANY secret on disk? (drives render gating only)
    //   secretsConfigured — are the two REQUIRED ones both present?
    // Conflating them lets a half-written env file (App ID but no App Secret,
    // or just a Verification Token) render as a complete setup.
    secretsStored: !!(secrets.appId || secrets.appSecret || secrets.verificationToken || secrets.encryptKey),
    secretsConfigured: !!(secrets.appId && secrets.appSecret),
  };
}

function broadcastFeishuApprovalStatus() {
  broadcastSettingsWindow("remoteApproval:status-changed", {
    channel: "feishu",
    status: getFeishuApprovalStatus(),
  });
}

function writeFeishuApprovalSecrets(secrets) {
  const paths = getFeishuApprovalPaths();
  const nextRouteSignature = buildFeishuSessionAutomationRouteSignature(
    getFeishuApprovalPrefs(),
    secrets && typeof secrets === "object" ? secrets : {},
    feishuApprovalSecretsRevision + 1
  );
  const result = feishuApprovalSettings.writeSecretsEnvFile({
    fs,
    path,
    filePath: paths.secretsEnvFilePath,
    secrets,
    platform: process.platform,
  });
  if (result && result.status === "ok") {
    prepareFeishuSessionAutomationRouteChange(nextRouteSignature);
    feishuApprovalSecretsRevision += 1;
    queueFeishuApprovalSync("secrets");
    if (feishuApprovalMigrationNudge) {
      void feishuApprovalMigrationNudge.sync({ allowNotify: false });
    }
  }
  return result;
}

async function startFeishuApprovalClient(persisted = null) {
  const config = persisted && persisted.config
    ? persisted.config
    : getFeishuApprovalPrefs();
  const paths = getFeishuApprovalPaths();
  const secrets = persisted && persisted.secrets
    ? persisted.secrets
    : getFeishuApprovalSecrets();
  const ready = feishuApprovalSettings.readiness(config, secrets);
  if (!ready.ready) {
    if (feishuApprovalClient) stopFeishuApprovalClient();
    if (ready.reason !== "disabled") {
      feishuApprovalLog("info", ready.reason || "not configured", {
        error: ready.message || "",
      });
    }
    return false;
  }
  const signature = buildFeishuApprovalSignature(config, paths, secrets);
  const routeSignature = buildFeishuSessionAutomationRouteSignature(config, secrets);
  if (feishuApprovalClient && feishuApprovalConfigSignature === signature) {
    try {
      await feishuApprovalClient.start();
      return true;
    } catch (err) {
      feishuApprovalLog("warn", "start failed", classifyFeishuSdkError(err, "runtime-start"));
      return false;
    }
  }
  const handoffCardWork = feishuApprovalClient
    && feishuSessionAutomationRouteSignature === routeSignature
    ? feishuApprovalClient.sessionAutomationCardWork
    : null;
  prepareFeishuSessionAutomationRouteChange(routeSignature);
  stopFeishuApprovalClient({ routeChanging: false, preserveRouteSignature: !!handoffCardWork });
  feishuApprovalClient = new FeishuApprovalClient({
    appId: secrets.appId,
    appSecret: secrets.appSecret,
    verificationToken: secrets.verificationToken,
    encryptKey: secrets.encryptKey,
    approverId: config.approverId,
    idType: config.idType,
    platform: config.platform,
    connectionTimeoutSeconds: config.connectionTimeoutSeconds,
    getLang: () => _settingsController.get("lang") || lang || "en",
    log: feishuApprovalLog,
    onStatusChange: () => broadcastFeishuApprovalStatus(),
    sessionAutomationCardWork: handoffCardWork,
    onSessionGrantRevoke: (grantId) =>
      sessionAutomationCoordinator
        ? sessionAutomationCoordinator.revokeRemoteGrant({ grantId })
        : { status: "stale" },
  });
  feishuApprovalConfigSignature = signature;
  feishuSessionAutomationRouteSignature = routeSignature;
  try {
    await feishuApprovalClient.start();
    feishuApprovalLog("info", "starting");
    return true;
  } catch (err) {
    feishuApprovalLog("warn", "start failed", classifyFeishuSdkError(err, "runtime-start"));
    return false;
  }
}

function stopFeishuApprovalClient(options = {}) {
  const client = feishuApprovalClient;
  if (options.routeChanging !== false) {
    prepareFeishuSessionAutomationRouteChange("");
  }
  feishuApprovalClient = null;
  feishuApprovalConfigSignature = "";
  if (options.preserveRouteSignature !== true) {
    feishuSessionAutomationRouteSignature = "";
  }
  if (client && typeof client.close === "function") {
    try {
      const closeResult = client.close();
      if (closeResult && typeof closeResult.then === "function") {
        const drain = Promise.resolve(closeResult);
        feishuApprovalCloseDrains.add(drain);
        void drain.then(
          () => feishuApprovalCloseDrains.delete(drain),
          () => feishuApprovalCloseDrains.delete(drain)
        );
      }
      return closeResult;
    } catch (err) {
      feishuApprovalLog("warn", "stop failed", classifyFeishuSdkError(err, "runtime-stop"));
    }
  }
}

function settleDrainWithin(drain, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(finish, timeoutMs);
    Promise.resolve(drain).then(finish, finish);
  });
}

function drainRemoteSshAndFeishuBeforeQuit() {
  const drains = [];
  try {
    settingsIpcRuntime.dispose();
  } catch (err) {
    console.error("settings IPC shutdown failed:", err && err.message);
  }
  if (_remoteSshRuntime && typeof _remoteSshRuntime.shutdown === "function") {
    drains.push(
      Promise.resolve(_remoteSshRuntime.shutdown({ timeoutMs: 5000 }))
        .catch((err) => console.error("remote-ssh shutdown drain failed:", err && err.message))
    );
  }
  stopFeishuApprovalClient();
  drains.push(...Array.from(
    feishuApprovalCloseDrains,
    (drain) => settleDrainWithin(drain, 5000),
  ));
  return Promise.allSettled(drains);
}

async function syncFeishuApproval(reason = "settings", persisted = null) {
  if (isQuitting) {
    stopFeishuApprovalClient();
    return false;
  }
  const config = persisted && persisted.config
    ? persisted.config
    : getFeishuApprovalPrefs();
  const secrets = persisted && persisted.secrets
    ? persisted.secrets
    : getFeishuApprovalSecrets();
  const ready = feishuApprovalSettings.readiness(config, secrets);
  if (!ready.ready) {
    stopFeishuApprovalClient();
    return false;
  }
  const started = await startFeishuApprovalClient(persisted);
  if (started) feishuApprovalLog("debug", `sync ${reason}`);
  return started;
}

function queueFeishuApprovalSync(reason, persisted = null) {
  feishuApprovalSyncPromise = feishuApprovalSyncPromise
    .catch(() => {})
    .then(() => syncFeishuApproval(reason, persisted));
  return feishuApprovalSyncPromise;
}

// Brand-neutral: this channel now serves Feishu and Lark, and `message` is the
// untranslated fallback shown when the renderer has no mapping for `code`.
// Naming one brand here would tell half the users their working setup is wrong.
function feishuApprovalUnavailableMessage(status) {
  if (status && status.message) return status.message;
  if (status && status.reason === "disabled") return "Remote approval is disabled";
  if (status && status.reason === "missing-secret") return "App ID and App Secret are not configured";
  if (status && status.reason === "invalid-config") return "Remote approval config is incomplete";
  return "Remote approval client is not running";
}

// The `code` field lets the renderer map failures to localized, actionable
// toasts; `message` stays as the untranslated fallback.
function feishuApprovalUnavailableResult(status) {
  return {
    status: "error",
    code: (status && status.reason) || "not-running",
    message: feishuApprovalUnavailableMessage(status),
  };
}

async function sendFeishuApprovalTest(persisted = null) {
  const persistedReady = persisted && persisted.config && persisted.secrets
    ? feishuApprovalSettings.readiness(persisted.config, persisted.secrets)
    : null;
  const beforeStatus = persistedReady
    ? {
      configured: persistedReady.ready === true,
      reason: persistedReady.reason || "",
      message: persistedReady.message || "",
    }
    : getFeishuApprovalStatus();
  if (beforeStatus.configured !== true) {
    return feishuApprovalUnavailableResult(beforeStatus);
  }
  await queueFeishuApprovalSync("test", persisted);
  const client = getConfiguredFeishuApprovalClient();
  if (!client || typeof client.requestApproval !== "function") {
    return feishuApprovalUnavailableResult(persistedReady ? beforeStatus : getFeishuApprovalStatus());
  }
  if (typeof client.waitUntilConnected === "function") {
    const config = persisted && persisted.config
      ? persisted.config
      : getFeishuApprovalPrefs();
    const timeoutMs = Math.max(1, Number(config.connectionTimeoutSeconds) || 15) * 1000;
    const connected = await client.waitUntilConnected(timeoutMs);
    if (!connected) {
      return {
        ...feishuApprovalUnavailableResult(persistedReady ? beforeStatus : getFeishuApprovalStatus()),
        code: "not-connected",
      };
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60 * 1000);
  try {
    // Title/detail go through the same dictionary the client uses for the
    // buttons, so the test card can no longer mix an English heading with
    // Chinese buttons.
    const decision = await client.requestApproval({
      title: translate("feishuCardTestTitle"),
      detail: translate("feishuCardTestDetail"),
    }, {
      signal: controller.signal,
      rejectOnSendError: true,
      abortOutcome: { decision: "no-decision" },
    });
    if (decision === "allow" || decision === "deny") {
      return { status: "ok", decision };
    }
    return { status: "error", code: "no-button-response", message: "Test card did not receive a button response" };
  } catch (err) {
    feishuApprovalLog("warn", "test card send failed", classifyFeishuSdkError(err, "send-card"));
    return { status: "error", code: "card-send-failed" };
  } finally {
    clearTimeout(timer);
  }
}

// --- Slack notifications (one-way) -----------------------------------------
// Webhook / chat.postMessage are stateless HTTP, so there is no client to
// restart on config change: the singleton reads current prefs+secrets lazily on
// each send, and writing secrets just changes what the next read sees.
function slackNotifyLog(level, message, meta = {}) {
  const parts = [`slack notify ${level}: ${message}`];
  if (meta && meta.errorClass) parts.push(`errorClass=${String(meta.errorClass).trim()}`);
  if (meta && meta.error) parts.push(String(meta.error).trim());
  if (meta && meta.id) parts.push(`id=${String(meta.id).trim()}`);
  const config = getSlackNotifyPrefs();
  const secrets = getSlackNotifySecrets();
  const redactionSecrets = slackNotifySettings.redactionSecretsForSlackNotify(config, secrets);
  for (const secret of redactionSecrets) {
    if (!secret) continue;
    for (let i = 0; i < parts.length; i += 1) {
      parts[i] = String(parts[i]).split(String(secret)).join("<redacted>");
    }
  }
  permLog(parts.filter(Boolean).join(" | "));
}

function getSlackNotifyPrefs() {
  return slackNotifySettings.normalizeSlackNotify(_settingsController.get("slackNotify"));
}

// Canonical path only — no env-var override, mirroring the Feishu/Telegram
// secret writers so a stray env var cannot redirect where the webhook lands.
function getSlackNotifyPaths() {
  const userDataDir = app.getPath("userData");
  return {
    userDataDir,
    secretsEnvFilePath: slackNotifySettings.defaultSecretsEnvFilePath(userDataDir),
  };
}

function getSlackNotifySecrets() {
  const paths = getSlackNotifyPaths();
  return slackNotifySettings.readSecretsEnvFile({ fs, filePath: paths.secretsEnvFilePath });
}

function getSlackNotifySecretInfo() {
  const paths = getSlackNotifyPaths();
  return slackNotifySettings.readMaskedSecrets({ fs, filePath: paths.secretsEnvFilePath });
}

function getSlackNotifyStatus() {
  const config = getSlackNotifyPrefs();
  const secrets = getSlackNotifySecrets();
  const ready = slackNotifySettings.readiness(config, secrets);
  // The UI needs these four apart, not collapsed: a stored-but-unusable
  // credential, a usable one with sending switched off, and a fully live
  // channel are three different things to say to the user.
  const state = slackNotifySettings.describeTransport(config, secrets);
  return {
    credentialsPresent: state.credentialsPresent,
    transportConfigured: !!state.transport,
    transportReason: state.reason || "",
    stored: state.stored,
    enabled: config.enabled === true,
    // `configured` remains as a compatibility alias, but means transport
    // readiness rather than the master switch. `ready` is the live state.
    configured: !!state.transport,
    ready: ready.ready === true,
    reason: ready.ready ? "ready" : (ready.reason || ""),
    message: ready.message || "",
    // From describeTransport, not readiness: readiness reports no transport
    // whenever sending is switched off, which would contradict
    // transportConfigured above and leave the card unable to name the
    // credential it is about to use.
    transport: state.transport,
    notifyOnDone: config.notifyOnDone === true,
    notifyOnError: config.notifyOnError === true,
    notifyOnPermission: config.notifyOnPermission === true,
    outputMode: config.outputMode,
    secretsStored: !!(secrets.webhookUrl || secrets.botToken),
    webhookConfigured: !!secrets.webhookUrl,
    botTokenConfigured: !!secrets.botToken,
  };
}

function broadcastSlackNotifyStatus() {
  broadcastSettingsWindow("remoteApproval:status-changed", {
    channel: "slack",
    status: getSlackNotifyStatus(),
  });
}

function writeSlackNotifySecrets(secrets) {
  const paths = getSlackNotifyPaths();
  const result = slackNotifySettings.writeSecretsEnvFile({
    fs,
    path,
    filePath: paths.secretsEnvFilePath,
    secrets,
    platform: process.platform,
  });
  if (result && result.status === "ok") {
    broadcastSlackNotifyStatus();
  }
  return result;
}

function getSlackNotifyClient() {
  if (!slackNotifyClient) {
    slackNotifyClient = createSlackNotifyClient({
      getConfig: () => getSlackNotifyPrefs(),
      getSecrets: () => getSlackNotifySecrets(),
      getLang: () => _settingsController.get("lang") || lang || "en",
      log: slackNotifyLog,
    });
  }
  return slackNotifyClient;
}

async function sendSlackNotifyTest() {
  const client = getSlackNotifyClient();
  if (!client || typeof client.sendTest !== "function") {
    return { status: "error", code: "not-running", message: "Slack notifier is not available" };
  }
  try {
    return await client.sendTest();
  } catch (err) {
    return { status: "error", code: "threw", message: err && err.message ? err.message : String(err) };
  }
}

function getTelegramApprovalTokenStatus() {
  const paths = getTelegramApprovalPaths();
  return telegramApprovalSettings.tokenStatus({
    fs,
    filePath: paths.tokenEnvFilePath,
  });
}

function getTelegramApprovalTokenInfo() {
  const paths = getTelegramApprovalPaths();
  const status = telegramApprovalSettings.tokenStatus({
    fs,
    filePath: paths.tokenEnvFilePath,
  });
  if (!status.tokenStored) return { configured: false, masked: "" };
  return {
    configured: true,
    masked: telegramApprovalSettings.readMaskedBotToken({
      fs,
      filePath: paths.tokenEnvFilePath,
    }),
  };
}

function getTelegramApprovalStatus() {
  const config = getTelegramApprovalPrefs();
  const token = getTelegramApprovalTokenStatus();
  const migrationSnapshot = _telegramMigrationController && typeof _telegramMigrationController.getSnapshot === "function"
    ? _telegramMigrationController.getSnapshot()
    : null;
  const nativePolling = telegramNativeRunner
    && typeof telegramNativeRunner.isPolling === "function"
    && telegramNativeRunner.isPolling();
  return buildTelegramApprovalStatus({
    config,
    token,
    migrationSnapshot,
    nativePolling,
  });
}

function getPendingTelegramApprovalCount() {
  return pendingPermissions.filter((entry) => entry && !isPassiveNotifyEntry(entry)).length;
}

function getTelegramNativeRunnerStatus() {
  if (telegramNativeRunner && typeof telegramNativeRunner.getStatus === "function") {
    try { return telegramNativeRunner.getStatus(); } catch {}
  }
  return {
    polling: !!(telegramNativeRunner
      && typeof telegramNativeRunner.isPolling === "function"
      && telegramNativeRunner.isPolling()),
    pendingApprovalCount: telegramNativeRunner && telegramNativeRunner._pendingApprovals
      ? telegramNativeRunner._pendingApprovals.size
      : 0,
    lastError: null,
  };
}

function buildTelegramStatusCommandText(options = {}) {
  const config = getTelegramApprovalPrefs();
  const token = getTelegramApprovalTokenStatus();
  const migrationSnapshot = _telegramMigrationController && typeof _telegramMigrationController.getSnapshot === "function"
    ? _telegramMigrationController.getSnapshot()
    : null;
  const nativeRunnerStatus = getTelegramNativeRunnerStatus();
  const nativePolling = nativeRunnerStatus && nativeRunnerStatus.polling === true;
  const approvalStatus = buildTelegramApprovalStatus({
    config,
    token,
    migrationSnapshot,
    nativePolling,
  });
  const sessionSnapshot = _state && typeof _state.buildSessionSnapshot === "function"
    ? _state.buildSessionSnapshot()
    : null;
  const diagnostic = buildTelegramStatusDiagnostic({
    config,
    token,
    approvalStatus,
    migrationSnapshot,
    nativeRunnerStatus,
    nativePolling,
    pendingApprovalCount: getPendingTelegramApprovalCount(),
    sessionSnapshot,
    now: Date.now(),
    all: options && options.all === true,
  });
  return formatTelegramStatusDiagnostic(diagnostic, {
    all: options && options.all === true,
    lang: _settingsController.get("lang") || lang || "en",
  });
}

function handleTelegramNativeCommand({ command, args } = {}) {
  if (command !== "status") return null;
  return buildTelegramStatusCommandText({ all: true });
}

function telegramTokenFileDigest(filePath) {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch {
    return "";
  }
}

function invalidateTelegramDirectSendMappings(reason, options = {}) {
  if (!telegramDirectSend || typeof telegramDirectSend.invalidateMappings !== "function") return;
  telegramDirectSend.invalidateMappings(options);
  try { telegramApprovalLog("debug", "direct-send mappings invalidated", { reason }); } catch {}
}

function writeTelegramApprovalToken(token) {
  const paths = getTelegramApprovalPaths();
  const beforeDigest = telegramTokenFileDigest(paths.tokenEnvFilePath);
  // Tighten active grants before mutating the credential. The temporary route
  // also invalidates trust cards issued against the old token even if the
  // replacement ultimately fails and leaves identical file metadata behind.
  syncTelegramSessionAutomationRoute({
    ...getTelegramSessionAutomationRoute(),
    credentialWritePending: true,
  });
  let result;
  try {
    result = telegramApprovalSettings.writeTokenEnvFile({
      fs,
      path,
      filePath: paths.tokenEnvFilePath,
      token,
      platform: process.platform,
    });
  } finally {
    syncTelegramSessionAutomationRoute();
  }
  if (result && result.status === "ok") {
    const identityChanged = beforeDigest !== telegramTokenFileDigest(paths.tokenEnvFilePath);
    if (identityChanged) {
      invalidateTelegramDirectSendMappings("token_changed");
      if (telegramNativeRunner && typeof telegramNativeRunner.resetOffset === "function") {
        telegramNativeRunner.resetOffset();
      }
    }
    if (_telegramMigrationController
      && typeof _telegramMigrationController.reconcileConfiguration === "function") {
      void _telegramMigrationController.reconcileConfiguration({ identityChanged });
    }
  }
  return result;
}

async function initTelegramMigrationController() {
  if (_telegramMigrationController) return _telegramMigrationController;
  const paths = getTelegramApprovalPaths();

  // Native handle. The token remains in the canonical userData env file;
  // neither migration state nor Settings snapshots receive its value.
  const { envFileTokenStore } = require("./telegram-token-store");
  const {
    createClipboardFallbackDeliveryAdapter,
    createTelegramDirectSend,
  } = require("./telegram-direct-send");
  const { createWindowsConsoleInputDeliveryAdapter } = require("./windows-console-input");
  const { createCodexQueueDeliveryAdapter } = require("./codex-queue-delivery");
  const { deriveCodexHomeFromTranscriptPath } = require("./codex-thread-id");
  const {
    isCodexCliOriginator,
    isCodexDesktopOriginator,
  } = require("../hooks/codex-originator");
  const { createTelegramNativeRunner } = require("./telegram-native-runner");
  const { createTelegramFetchTransport } = require("./telegram-fetch-transport");
  const tokenStore = envFileTokenStore({ filePath: paths.tokenEnvFilePath });
  const getTelegramDirectSendSnapshot = () => {
    const snapshot = _state && typeof _state.buildSessionSnapshot === "function"
      ? _state.buildSessionSnapshot()
      : { sessions: [] };
    const snapshotSessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
    return {
      ...snapshot,
      sessions: snapshotSessions.map((entry) => {
        const runtimeEntry = entry && entry.id ? sessions.get(String(entry.id)) : null;
        return {
          ...entry,
          agentPid: runtimeEntry && runtimeEntry.agentPid || null,
          // Direct Send keeps this main-process-only. It is derived from the
          // authoritative rollout path and never enters the shared UI snapshot.
          codexHome: deriveCodexHomeFromTranscriptPath(
            runtimeEntry && runtimeEntry.transcriptPath,
            process.platform,
          ),
        };
      }),
    };
  };
  const windowsConsoleDeliveryAdapter = createWindowsConsoleInputDeliveryAdapter();
  const codexQueueDeliveryAdapter = createCodexQueueDeliveryAdapter({
    osPlatform: process.platform,
    log: telegramApprovalLog,
  });
  telegramDirectSend = createTelegramDirectSend({
    getSessionSnapshot: getTelegramDirectSendSnapshot,
    getPendingPermissions: () => pendingPermissions,
    focusSession: (sessionId, options) => focusDashboardSession(sessionId, options),
    deliveryAdapter: windowsConsoleDeliveryAdapter,
    getDeliveryAdapter: ({ entry } = {}) => {
      if (!entry || entry.agentId !== "codex") return windowsConsoleDeliveryAdapter;
      const originator = entry.codexOriginator || entry.originator;
      if (isCodexDesktopOriginator(originator)) return codexQueueDeliveryAdapter;
      if (isCodexCliOriginator(originator) && entry.codexHome) return codexQueueDeliveryAdapter;
      // A CLI session without store provenance keeps the established Windows
      // Console path. On other hosts that adapter fails into clipboard fallback.
      if (isCodexCliOriginator(originator)) return windowsConsoleDeliveryAdapter;
      // An unknown originator must not inherit a known Codex delivery path.
      // The queue adapter rejects it through canDeliver(), which sends this
      // reply to the clipboard fallback without injecting OS input.
      return codexQueueDeliveryAdapter;
    },
    fallbackAdapter: createClipboardFallbackDeliveryAdapter({ clipboard }),
    isEnabled: () => {
      const snap = _telegramMigrationController && typeof _telegramMigrationController.getSnapshot === "function"
        ? _telegramMigrationController.getSnapshot()
        : null;
      return !!(snap && snap.state === "NATIVE_ACTIVE"
        && telegramNativeRunner && typeof telegramNativeRunner.isPolling === "function"
        && telegramNativeRunner.isPolling()
        && getTelegramApprovalPrefs().r3DirectSendEnabled === true);
    },
    getRouteGeneration: () => (
      telegramNativeRunner
      && typeof telegramNativeRunner.getRouteGeneration === "function"
        ? telegramNativeRunner.getRouteGeneration()
        : null
    ),
    osPlatform: process.platform,
    getLang: () => lang,
    log: telegramApprovalLog,
  });
  const nativeRunner = createTelegramNativeRunner({
    tokenStore,
    // issue #359: route the bot's HTTP through Electron's Chromium net stack so
    // it follows the OS system proxy (and PAC/SOCKS), instead of Node's global
    // fetch which ignores system/env proxy. Dedicated in-memory session.
    transport: createTelegramFetchTransport({
      tokenStore,
      sessionFactory: () => require("electron").session.fromPartition("clawd-telegram", { cache: false }),
      log: telegramApprovalLog,
    }),
    getDispatch: () => _telegramMigrationController && _telegramMigrationController.dispatch,
    getLang: () => lang,
    getChatId: () => {
      const cfg = getTelegramApprovalPrefs();
      const key = cfg && cfg.targetSessionKey;
      // targetSessionKey is "telegram:<chat>:..." — extract chat id.
      const m = typeof key === "string" ? key.match(/^telegram:(-?\d+)/) : null;
      return m ? m[1] : "";
    },
    getAllowedUserId: () => {
      const cfg = getTelegramApprovalPrefs();
      return (cfg && cfg.allowedTgUserId) || "";
    },
    isCommandEnabled: () => {
      const snap = _telegramMigrationController && typeof _telegramMigrationController.getSnapshot === "function"
        ? _telegramMigrationController.getSnapshot()
        : null;
      return !!(snap && snap.state === "NATIVE_ACTIVE");
    },
    onCommand: (payload) => handleTelegramNativeCommand(payload),
    isTextMessageEnabled: () => {
      const snap = _telegramMigrationController && typeof _telegramMigrationController.getSnapshot === "function"
        ? _telegramMigrationController.getSnapshot()
        : null;
      return !!(snap && snap.state === "NATIVE_ACTIVE"
        && telegramNativeRunner && typeof telegramNativeRunner.isPolling === "function"
        && telegramNativeRunner.isPolling()
        && getTelegramApprovalPrefs().r3DirectSendEnabled === true);
    },
    onTextMessage: (payload) => telegramDirectSend && telegramDirectSend.handleTextMessage(payload),
    getLang: () => _settingsController.get("lang") || lang || "en",
    log: telegramApprovalLog,
    onSessionGrantRevoke: (grantId) =>
      sessionAutomationCoordinator
        ? sessionAutomationCoordinator.revokeRemoteGrant({ grantId })
        : { status: "stale" },
    onSessionAutomationRouteChange: (client) => {
      if (sessionAutomationCoordinator) {
        sessionAutomationCoordinator.onRemoteClientRouteChange(client);
      }
    },
  });
  nativeRunner.syncSessionAutomationRoute(getTelegramSessionAutomationRoute());
  telegramNativeRunner = nativeRunner;

  // R1a: completion notifications ride the existing snapshot fanout. The
  // companion holds its own dedupe state (the snapshot carries no prev) and
  // only sends while native is the active owner + the user left the toggle on.
  const { createTelegramCompanion } = require("./telegram-companion");
  telegramCompanion = createTelegramCompanion({
    getClient: () => getTelegramCompanionClient(),
    getLang: () => _settingsController.get("lang") || lang || "en",
    getCompletionOutputMode: () => getTelegramApprovalPrefs().completionOutputMode || "off",
    getNotifyOnComplete: () => {
      const prefs = getTelegramApprovalPrefs();
      // Direct replies need a Telegram message to bind to even when the user
      // keeps assistant output disabled. Treat the explicit reply opt-in as a
      // bare completion-ping opt-in without changing the stored legacy flag.
      return prefs.notifyOnComplete === true || prefs.r3DirectSendEnabled === true;
    },
    // Native-active client present. The companion still advances its dedupe map
    // while native is inactive, and internally decides whether to send a bare
    // ping or require assistant output based on tgApproval prefs.
    isEnabled: () => !!getTelegramCompanionClient(),
    getNotificationContext: (entry) => (
      telegramDirectSend
      && typeof telegramDirectSend.createCompletionNotificationContext === "function"
        ? telegramDirectSend.createCompletionNotificationContext(entry)
        : null
    ),
    isNotificationRouteCurrent: (context) => (
      telegramDirectSend
      && typeof telegramDirectSend.isCompletionNotificationRouteCurrent === "function"
        ? telegramDirectSend.isCompletionNotificationRouteCurrent(context)
        : false
    ),
    onNotificationSent: ({ entry, messageId, chatId, notificationContext }) => {
      if (telegramDirectSend && typeof telegramDirectSend.registerCompletionNotification === "function") {
        // The notification context freezes the live agent PID when completion
        // is observed. Keep this lookup only as a compatibility fallback for
        // callers that do not provide that context; registration always
        // prefers the earlier frozen identity so a reused session id cannot be
        // rebound while Telegram delivery is in flight.
        const runtimeEntry = entry && entry.id
          ? sessions.get(String(entry.id))
          : null;
        telegramDirectSend.registerCompletionNotification({
          messageId,
          chatId,
          sessionId: entry && entry.id,
          agentId: entry && entry.agentId,
          sourcePid: entry && entry.sourcePid,
          agentPid: runtimeEntry && runtimeEntry.agentPid || (entry && entry.agentPid),
          editor: entry && entry.editor,
          wtHwnd: entry && entry.wtHwnd,
          orcaPaneKey: entry && entry.orcaPaneKey,
          notificationContext,
        });
      }
    },
    log: telegramApprovalLog,
  });

  // Seed before publishing the controller. If Settings changes the recipient
  // while init awaits native startup, the subscription below must recognize
  // that first edit as an identity change and queue reconciliation behind init.
  telegramApprovalIdentitySignature = buildTelegramApprovalIdentitySignature(
    getTelegramApprovalPrefs()
  );
  telegramDirectSendGateEnabled = getTelegramApprovalPrefs().r3DirectSendEnabled === true;
  _telegramMigrationController = createTelegramMigrationController({
    native: nativeRunner,
    readPrefs: () => readTelegramMigrationPrefsForController(),
    writePrefs: (patch) => persistTelegramMigrationPatch(patch),
    readFiles: () => {
      const cfg = getTelegramApprovalPrefs();
      const tokenInfo = getTelegramApprovalTokenStatus();
      const configComplete = hasCompleteTelegramApprovalConfig(cfg, tokenInfo);
      return {
        nativeConfigComplete: configComplete,
      };
    },
    onSnapshotChanged: ({ revision }) => {
      syncTelegramSessionAutomationRoute();
      broadcastSettingsWindow("remoteApproval:status-changed", {
        channel: "telegram",
        revision,
      });
      // State changes may clear a previously persisted warning after the user
      // activates native transport or explicitly turns Telegram approval off.
      // Only the post-window startup check below is allowed to display a nudge.
      if (telegramMigrationNudge) {
        void telegramMigrationNudge.sync({ allowNotify: false });
      }
    },
    log: telegramApprovalLog,
  });

  telegramMigrationNudge = createTelegramMigrationNudge({
    getSnapshot: () => _telegramMigrationController.getSnapshot(),
    getLastSignature: () => _settingsController.get("telegramMigrationLastNotified") || "",
    setLastSignature: (value) =>
      _settingsController.applyUpdate("telegramMigrationLastNotified", value),
    showNotification: ({ kind, onClick }) => {
      const title = t("telegramMigrationNudgeTitle");
      const body = t(kind === "legacy"
        ? "telegramMigrationNudgeLegacyBody"
        : "telegramMigrationNudgeNativeBody");
      try {
        const tray = _menu && typeof _menu.getTray === "function" ? _menu.getTray() : null;
        if (process.platform === "win32" && trayBalloonOwner.show(tray, {
          iconType: "warning",
          title,
          content: body,
          onClick,
        })) {
          return true;
        }
        if (Notification && typeof Notification.isSupported === "function" && Notification.isSupported()) {
          const notification = new Notification({ title, body });
          notification.once("click", onClick);
          notification.show();
          return true;
        }
      } catch (err) {
        console.warn("Clawd: Telegram migration nudge failed:", err && err.message);
      }
      console.warn(`Clawd: ${body}`);
      return false;
    },
    openSettings: () => settingsWindowRuntime.open(),
  });

  await _telegramMigrationController.init();
  // Re-read after init so the baseline always matches the committed Settings
  // snapshot, including an edit that raced with native startup.
  telegramApprovalIdentitySignature = buildTelegramApprovalIdentitySignature(
    getTelegramApprovalPrefs()
  );
  telegramDirectSendGateEnabled = getTelegramApprovalPrefs().r3DirectSendEnabled === true;
  return _telegramMigrationController;
}

// In-process IPC bridge fed by the session-snapshot subscription.
function startDiscordPresence() {
  const config = _settingsController.getSnapshot().discordPresence;
  const ready = discordPresenceSettings.readiness(config);
  if (!ready.ready) return false;
  if (!discordPresenceBridge) {
    discordPresenceBridge = createDiscordPresenceBridge({
      getConfig: () => _settingsController.getSnapshot().discordPresence,
      // Development-only seam: committed GIF URLs intentionally point at main,
      // so pre-merge real-device QA may opt into a public test ref/host. A
      // packaged build always ignores the environment and uses the stable URL.
      gifBaseUrl: app.isPackaged ? "" : process.env.CLAWD_DISCORD_GIF_BASE_URL,
      log: (level, msg) => {
        try { sessionLog(`[discord-presence] ${level}: ${msg}`); } catch {}
        // Surface warnings (e.g. wrong App ID) on the house channel; the debug
        // log alone is invisible to an ordinary user.
        if (level === "warn") { try { console.warn(`Clawd: discord presence: ${msg}`); } catch {} }
      },
    });
  }
  discordPresenceBridge.start();
  // Prime from the last renderer-visible animation (including tick.js idle
  // rotation), falling back only before the first state-change was observed.
  const activeTheme = getActiveTheme();
  const visual = lastDiscordPresenceVisual
    ? {
        ...lastDiscordPresenceVisual,
        themeId: lastDiscordPresenceVisual.themeId || (activeTheme && activeTheme._id),
      }
    : {
        state: _state.getCurrentState(),
        svg: _state.getCurrentSvg(),
        themeId: activeTheme && activeTheme._id,
      };
  try { discordPresenceBridge.onVisual(visual.state, visual.svg, visual.themeId); } catch {}
  // Force a replay; the broadcast is otherwise change-gated.
  try { _state.emitSessionSnapshot({ force: true }); } catch {}
  return true;
}

function syncDiscordPresence(reason = "settings") {
  const config = _settingsController.getSnapshot().discordPresence;
  const ready = discordPresenceSettings.readiness(config);
  if (!ready.ready) {
    if (discordPresenceBridge) discordPresenceBridge.stop();
    try { sessionLog(`[discord-presence] sync ${reason}: off (${ready.reason})`); } catch {}
    return false;
  }
  try { sessionLog(`[discord-presence] sync ${reason}: on`); } catch {}
  return startDiscordPresence();
}

function telegramApprovalUnavailableMessage(status) {
  if (status && status.message) return status.message;
  if (status && status.reason === "disabled") return translate("telegramApprovalDisabledMessage");
  if (status && status.reason === "missing-token") return translate("telegramApprovalMissingTokenMessage");
  if (status && status.reason === "invalid-config") return translate("telegramApprovalIncompleteConfigMessage");
  if (status && status.reason === "native-inactive") return translate("telegramApprovalNativeInactiveMessage");
  if (status && status.reason === "native-testing") return translate("telegramApprovalNativeTestingMessage");
  if (status && status.transport === "native") return translate("telegramApprovalNativeInactiveMessage");
  return translate("telegramApprovalNativeInactiveMessage");
}

async function sendTelegramApprovalTest() {
  const beforeStatus = getTelegramApprovalStatus();
  if (beforeStatus.configured !== true) {
    return { status: "error", message: telegramApprovalUnavailableMessage(beforeStatus) };
  }
  const client = getTelegramApprovalClient();
  if (!client || typeof client.requestApproval !== "function") {
    return { status: "error", message: telegramApprovalUnavailableMessage(getTelegramApprovalStatus()) };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60 * 1000);
  try {
    const decision = await client.requestApproval({
      title: translate("telegramSettingsTestTitle"),
      detail: translate("telegramSettingsTestDetail"),
    }, { signal: controller.signal });
    if (decision === "allow" || decision === "deny") {
      return { status: "ok", decision };
    }
    if (decision && (decision.action === "allow" || decision.action === "deny")) {
      return { status: "ok", decision: decision.action };
    }
    return { status: "error", message: translate("telegramApprovalNoButtonResponseMessage") };
  } finally {
    clearTimeout(timer);
  }
}

// ── Menu — delegated to src/menu.js ──
//
// Setters that previously assigned to module-level vars now route through
// `_settingsController.applyUpdate(key, value)`. The mirror cache is updated
// by the settings-effect-router subscriber after this ctx is built. Side
// effects that used to live inside setters (e.g.
// `syncPermissionShortcuts()` for hideBubbles) are now reactive and live in
// the subscriber too.

async function confirmDangerousMode(t) {
  const parent = win && !win.isDestroyed() ? win : null;
  const result = await electronDialog.showMessageBox(parent, {
    type: "warning",
    buttons: [t("confirm") || "Confirm", t("cancel") || "Cancel"],
    defaultId: 1,
    cancelId: 1,
    title: t("dangerousConfirmTitle") || "Confirm Dangerous Mode",
    message: t("dangerousConfirmMessage") || "Dangerous mode skips ALL permission checks.",
  });
  return result.response === 0;
}

// Await launchClaudeSession and surface failures instead of swallowing them:
// show a localized error dialog so the user knows nothing happened, and log
// for diagnosis. Never throws.
async function runLaunchClaudeSession(t, mode, cwd, sessionId) {
  let res;
  try {
    res = await launchClaudeSession(mode, cwd, sessionId);
  } catch (err) {
    console.error("[launch-claude] launch threw:", err);
    res = { ok: false, message: (err && err.message) || String(err) };
  }
  if (res && res.ok) return res;
  console.error("[launch-claude] launch failed:", res && res.message);
  try {
    const parent = win && !win.isDestroyed() ? win : null;
    await electronDialog.showMessageBox(parent, {
      type: "error",
      buttons: [t("dismiss") || "OK"],
      title: t("newSession") || "New Session",
      message: t("launchFailed") || "Failed to launch Claude Code.",
      detail: (res && res.message) || "",
    });
  } catch (err) {
    console.error("[launch-claude] failed to show error dialog:", err);
  }
  return res;
}

function showResumeInput(t) {
  return new Promise((resolve) => {
    // data: URL — outside the file:// zoom map, so the scale is baked into the
    // window size and an inline body zoom instead.
    const resumeScale = getTextScaleForPetWindows();
    const inputWin = new BrowserWindow({
      width: scaleWidth(420, resumeScale),
      height: scaleHeight(180, resumeScale),
      resizable: false,
      alwaysOnTop: true,
      frame: false,
      transparent: true,
      skipTaskbar: true,
      parent: win && !win.isDestroyed() ? win : undefined,
      modal: true,
      webPreferences: { nodeIntegration: false, contextIsolation: true },
    });
    const title = t("resumeSessionTitle") || "Resume Session";
    const hint = t("resumeSessionHint") || "Enter Session ID";
    const confirmLabel = t("confirm") || "OK";
    const cancelLabel = t("dismiss") || "Cancel";
    const html = `<!DOCTYPE html><html><head><style>
      *{margin:0;padding:0;box-sizing:border-box}
      body{zoom:${resumeScale};font-family:system-ui,-apple-system,sans-serif;background:#1e1e2e;color:#cdd6f4;display:flex;flex-direction:column;height:calc(100vh / ${resumeScale});padding:16px;border-radius:12px;overflow:hidden}
      .title{font-size:14px;font-weight:600;margin-bottom:12px}
      input{width:100%;padding:8px 12px;border:1px solid #45475a;border-radius:6px;background:#313244;color:#cdd6f4;font-size:13px;outline:none}
      input:focus{border-color:#89b4fa}
      input::placeholder{color:#6c7086}
      .btns{display:flex;gap:8px;margin-top:14px;justify-content:flex-end}
      button{padding:6px 16px;border:none;border-radius:6px;font-size:12px;cursor:pointer}
      .ok{background:#89b4fa;color:#1e1e2e;font-weight:600}
      .cancel{background:#45475a;color:#cdd6f4}
    </style></head><body>
      <div class="title">${title}</div>
      <input id="sid" type="text" placeholder="${hint}" autofocus />
      <div class="btns">
        <button class="cancel" onclick="result(null)">${cancelLabel}</button>
        <button class="ok" onclick="result(document.getElementById('sid').value)">${confirmLabel}</button>
      </div>
      <script>
        function result(v){window._resolve(v)}
        document.getElementById('sid').addEventListener('keydown',e=>{
          if(e.key==='Enter')result(document.getElementById('sid').value);
          if(e.key==='Escape')result(null);
        });
      </script>
    </body></html>`;
    inputWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    inputWin.webContents.on("did-finish-load", () => {
      inputWin.webContents.executeJavaScript(
        "new Promise(r=>{window._resolve=r})"
      ).then((val) => {
        const sessionId = typeof val === "string" ? val.trim() : "";
        resolve(sessionId || null);
        try { inputWin.close(); } catch {}
      });
    });
    inputWin.on("closed", () => resolve(null));
  });
}

const companionSettings = {
  snapshot: () => companionPets?.snapshot() || { enabled: false, pets: [], assignments: {} },
  action: payload => companionPets.action(payload),
};

function startCompanionPets() {
  const { createCompanionPetsStore } = require("./companion-pets-store");
  const { createCompanionPets } = require("./companion-pets");
  companionPets = createCompanionPets({
    store: createCompanionPetsStore(app.getPath("userData"), SIZES),
    createWindows: savePosition => require("./companion-pet-runtime").createCompanionPetRuntime({
      BrowserWindow, ipcMain, screen, Menu: require("electron").Menu, sizes: SIZES, getMainBounds: getPetWindowBounds,
      savePosition, hidePet: id => companionPets.action({ op: "visibility", id, visible: false }),
      openManagement: () => settingsWindowRuntime.open({ tab: "companions" }), t,
      // _menu is created further down at module level, so it is read when a menu is opened.
      popupMenu: (menu, onClose) => _menu.popupMenuFromOwner(menu, onClose),
      // macOS only: a shown companion gets its window level, and a moved or resized one is
      // checked against the text-input bubbles. Read when called, like the menu above.
      onShown: win => topmostRuntime.refreshCompanionPet(win),
      onGeometryChanged: () => topmostRuntime.syncCompanionDodges(),
    }),
    getFacts: () => ({ sessions: _state.getCompanionPresentationSessions(), pendingPermissions,
      isNotificationEnabled: id => _runtimeAgentGate.isAgentNotificationHookEnabled(id),
      quiet: doNotDisturb, mainSleeping: _state.isMainPetSleeping() }),
    getWindowOptions: () => ({ hidden: petWindowRuntime.isPetHiddenWithCompanions(), alwaysOnTop: getPetAlwaysOnTopEffective(),
      dark: nativeTheme.shouldUseDarkColors, lowPowerIdleMode, allowEdgePinning: allowEdgePinningCached }),
    refreshMain: () => _state.refreshPetPresentation({ ownershipChanged: true }),
    changed: () => { petActivity?.sync(); rebuildAllMenus(); broadcastSettingsWindow("settings:companions-changed"); },
    isPetInactive: id => !!petActivity?.isHidden(id),
    knownAgent: id => !!getAgent(id) || (_settingsController.get("customApplications") || []).some(a => a.id === id),
    knownTheme: id => themeLoader.discoverThemes().some(theme => theme.id === id),
  });
  petActivity = require("./pet-activity-visibility").createPetActivityVisibility({
    isEnabled: () => _settingsController.get("hideInactivePets") === true,
    getFacts: () => ({ catalog: companionPets.snapshot(), sessions: _state.getCompanionPresentationSessions(), pendingPermissions }),
    setMainHidden: hidden => !petWindowRuntime.setInactivityHidden(hidden).deferred,
    syncCompanions: () => companionPets.sync(),
  });
}

const _menuCtx = {
  companions: companionSettings,
  get win() { return win; },
  get petAlwaysOnTop() { return getPetAlwaysOnTopEffective(); },
  get sessions() { return sessions; },
  cancelRoam: () => _roam.cancelRoam(),
  cancelGravityFall: () => _gravity.cancel(),
  resetKeepSizeFrozen: () => resetKeepSizeFrozen(),
  // Recovery actions must defeat a stranded drag lock (syncHitWin defers while
  // it is held); see pet-window-runtime releaseStrandedDragLock.
  releaseStrandedDragLock: () => petWindowRuntime.releaseStrandedDragLock(),
  // #1260: the context menu close callback releases a lock the menu's modal
  // loop stranded (renderer normally ends the drag before the menu opens).
  get dragLocked() { return petWindowRuntime.isDragLocked(); },
  get currentSize() { return currentSize; },
  set currentSize(v) { _settingsController.applyUpdate("size", v); },
  get doNotDisturb() { return doNotDisturb; },
  get lang() { return lang; },
  set lang(v) { _settingsController.applyUpdate("lang", v); },
  get showTray() { return showTray; },
  set showTray(v) { _settingsController.applyUpdate("showTray", v); },
  get showDock() { return showDock; },
  set showDock(v) { _settingsController.applyUpdate("showDock", v); },
  get manageClaudeHooksAutomatically() { return manageClaudeHooksAutomatically; },
  get autoStartWithClaude() { return autoStartWithClaude; },
  set autoStartWithClaude(v) { _settingsController.applyUpdate("autoStartWithClaude", v); },
  get openAtLogin() { return openAtLogin; },
  set openAtLogin(v) { _settingsController.applyUpdate("openAtLogin", v); },
  get bubbleFollowPet() { return bubbleFollowPet; },
  set bubbleFollowPet(v) { _settingsController.applyUpdate("bubbleFollowPet", v); },
  get hideBubbles() { return getAllBubblesHidden(); },
  set hideBubbles(v) { _settingsController.applyCommand("setAllBubblesHidden", { hidden: !!v }).catch((err) => {
    console.warn("Clawd: setAllBubblesHidden failed:", err && err.message);
  }); },
  get permissionAutomationMode() {
    return _settingsController.get("permissionAutomationMode") || "off";
  },
  isPermissionAutomationWarningDismissed(mode) {
    const key = mode === "auto-tools"
      ? "permissionAutomationAutoToolsWarningDismissed"
      : (mode === "unattended"
        ? "permissionAutomationUnattendedWarningDismissed"
        : null);
    return key ? _settingsController.get(key) === true : false;
  },
  setPermissionAutomationMode(mode, options = {}) {
    return _settingsController.applyCommand("setPermissionAutomationMode", {
      mode,
      confirmed: options.confirmed === true,
      suppressFutureConfirmation: options.suppressFutureConfirmation === true,
    }).catch((err) => {
      console.warn("Clawd: setPermissionAutomationMode failed:", err && err.message);
      return { status: "error", message: err && err.message };
    });
  },
  confirmPermissionAutomation: (payload) => (
    permissionAutomationConfirmationRuntime.confirmPermissionAutomation(payload)
  ),
  showPermissionAutomationError: (payload) => (
    permissionAutomationConfirmationRuntime.showPermissionAutomationError(payload)
  ),
  get soundMuted() { return soundMuted; },
  set soundMuted(v) { _settingsController.applyUpdate("soundMuted", v); },
  get soundVolume() { return soundVolume; },
  get pendingPermissions() { return pendingPermissions; },
  repositionBubbles: () => repositionFloatingBubbles(),
  get petHidden() { return petWindowRuntime.isPetEffectivelyHidden(); },
  setPetVisibility: (visible) => setPetVisibility(visible),
  get bubblesOnlyMode() { return bubblesOnlyModeCached; },
  set bubblesOnlyMode(v) { _settingsController.applyUpdate("bubblesOnlyMode", v); },
  bringPetToPrimaryDisplay: () => bringPetToPrimaryDisplay(),
  get isQuitting() { return isQuitting; },
  set isQuitting(v) { isQuitting = v; },
  get menuOpen() { return menuOpen; },
  set menuOpen(v) {
    if (v) _mini.cancelPendingMiniPeek(true);
    menuOpen = v;
  },
  get tray() { return tray; },
  set tray(v) { tray = v; },
  recoverPetAnimation,
  get contextMenuOwner() { return contextMenuOwner; },
  set contextMenuOwner(v) { contextMenuOwner = v; },
  get contextMenu() { return contextMenu; },
  set contextMenu(v) { contextMenu = v; },
  enableDoNotDisturb: () => enableDoNotDisturb(),
  disableDoNotDisturb: () => disableDoNotDisturb(),
  getMeetingMode: () => meetingMode.getState(),
  startMeetingMode: (minutes) => {
    // Keep a pre-existing OS hide after the meeting, without unhiding the app.
    if (macHideController) macHideController.noteManualChange();
    return meetingMode.start(minutes);
  },
  endMeetingMode: () => meetingMode.end("menu"),
  enterMiniViaMenu: () => {
    if (!disableMiniModeCached) enterMiniViaMenu();
  },
  exitMiniMode: () => exitMiniMode(),
  getDisableMiniMode: () => disableMiniModeCached,
  getMiniMode: () => _mini.getMiniMode(),
  getMiniTransitioning: () => _mini.getMiniTransitioning(),
  miniHandleResize: (sizeKey) => _mini.handleResize(sizeKey),
  checkForUpdates: (...args) => checkForUpdates(...args),
  getUpdateMenuItem: () => getUpdateMenuItem(),
  startGravityFall: () => _gravity.startFall(),
  openDashboard: () => showDashboard(),
  launchClaudeSession: (mode, cwd, sessionId) => launchClaudeSession(mode, cwd, sessionId),
  newSessionWithFolder: async (t) => {
    const parent = win && !win.isDestroyed() ? win : null;
    const result = await electronDialog.showOpenDialog(parent, {
      title: t("selectFolder"),
      properties: ["openDirectory"],
    });
    if (result.canceled || !result.filePaths.length) return;
    const folder = result.filePaths[0];
    const mode = await electronDialog.showMessageBox(parent, {
      type: "question",
      buttons: [t("newSessionNormal"), t("newSessionDangerous"), t("newSessionContinue"), t("newSessionResume"), t("dismiss")],
      defaultId: 0,
      cancelId: 4,
      title: t("newSession"),
      message: t("newSession"),
      detail: folder,
    });
    if (mode.response === 4) return;
    if (mode.response === 3) {
      const sessionId = await showResumeInput(t);
      if (!sessionId) return;
      const resumeMode = await electronDialog.showMessageBox(parent, {
        type: "question",
        buttons: [t("modeNormal"), t("modeDangerous"), t("dismiss")],
        defaultId: 0,
        cancelId: 2,
        title: t("newSessionResume"),
        message: sessionId,
      });
      if (resumeMode.response === 2) return;
      if (resumeMode.response === 1 && !(await confirmDangerousMode(t))) return;
      await runLaunchClaudeSession(t, resumeMode.response === 1 ? "resume-dangerous" : "resume", folder, sessionId);
      return;
    }
    if (mode.response === 1 && !(await confirmDangerousMode(t))) return;
    const modes = ["normal", "dangerous", "continue"];
    await runLaunchClaudeSession(t, modes[mode.response], folder);
  },
  newSessionInCurrentDir: async (t) => {
    const parent = win && !win.isDestroyed() ? win : null;
    const mode = await electronDialog.showMessageBox(parent, {
      type: "question",
      buttons: [t("newSessionNormal"), t("newSessionDangerous"), t("newSessionContinue"), t("newSessionResume"), t("dismiss")],
      defaultId: 0,
      cancelId: 4,
      title: t("newSession"),
      message: t("newSession"),
    });
    if (mode.response === 4) return;
    if (mode.response === 3) {
      const sessionId = await showResumeInput(t);
      if (!sessionId) return;
      const resumeMode = await electronDialog.showMessageBox(parent, {
        type: "question",
        buttons: [t("modeNormal"), t("modeDangerous"), t("dismiss")],
        defaultId: 0,
        cancelId: 2,
        title: t("newSessionResume"),
        message: sessionId,
      });
      if (resumeMode.response === 2) return;
      if (resumeMode.response === 1 && !(await confirmDangerousMode(t))) return;
      await runLaunchClaudeSession(t, resumeMode.response === 1 ? "resume-dangerous" : "resume", undefined, sessionId);
      return;
    }
    if (mode.response === 1 && !(await confirmDangerousMode(t))) return;
    const modes = ["normal", "dangerous", "continue"];
    await runLaunchClaudeSession(t, modes[mode.response]);
  },
  // The settings controller is the only writer of persisted prefs. Toggle
  // setters above route through it; resize/sendToDisplay use
  // flushRuntimeStateToPrefs to capture window bounds after movement.
  flushRuntimeStateToPrefs,
  settings: _settingsController,
  syncHitWin,
  getPetWindowBounds,
  applyPetWindowBounds,
  getCurrentPixelSize,
  getEffectiveCurrentPixelSize,
  getPixelSizeFor,
  isProportionalMode,
  PROPORTIONAL_RATIOS,
  getHookServerPort: () => getHookServerPort(),
  clampToScreenVisual,
  getNearestWorkArea,
  reapplyMacVisibility,
  raisePetWindows: () => topmostRuntime.raisePetWindows(),
  getSettingsWindow,
  getSystemVersion: () => process.getSystemVersion(),
  discoverThemes: () => themeLoader.discoverThemes(),
  getActiveThemeId: () => themeRuntime.getActiveThemeId("clawd"),
  getActiveThemeCapabilities: () => themeRuntime.getActiveThemeCapabilities(),
  ensureUserThemesDir: () => themeLoader.ensureUserThemesDir(),
  openSettingsWindow: (options) => settingsWindowRuntime.open(options),
  showTutorial: () => _tutorial.open(),
};
const _menu = require("./menu")(_menuCtx);
const { t, buildContextMenu, buildTrayMenu, rebuildAllMenus, createTray,
        destroyTray, showPetContextMenu, ensureContextMenuOwner,
        requestAppQuit, applyDockVisibility } = _menu;

// ── Settings effect router ──
const SETTINGS_MIRROR_SETTERS = {
  lang: (v) => { lang = v; }, size: (v) => { currentSize = v; resetKeepSizeFrozen(); }, showTray: (v) => { showTray = v; },
  showDock: (v) => { showDock = v; if (macHideController) macHideController.noteManualChange(); }, manageClaudeHooksAutomatically: (v) => { manageClaudeHooksAutomatically = v; },
  autoStartWithClaude: (v) => { autoStartWithClaude = v; }, openAtLogin: (v) => { openAtLogin = v; },
  bubbleFollowPet: (v) => { bubbleFollowPet = v; },
  bubbleFollowPreference: (v) => { bubbleFollowPreference = v; },
  bubbleFixedCorner: (v) => { bubbleFixedCorner = v; },
  sessionHudEnabled: (v) => { sessionHudEnabled = v; },
  sessionStatusBadgeEnabled: (v) => { sessionStatusBadgeEnabled = v; },
  sessionHudShowStateLabels: (v) => { sessionHudShowStateLabels = v; },
  sessionHudStateLabelStyle: (v) => { sessionHudStateLabelStyle = v; },
  sessionHudShowElapsed: (v) => { sessionHudShowElapsed = v; },
  sessionHudShowContextUsage: (v) => { sessionHudShowContextUsage = v; },
  sessionHudShowQuota: (v) => { sessionHudShowQuota = v; },
  quotaRingDisplayMode: (v) => { quotaRingDisplayMode = v; },
  // Preserve null as automatic mode when mirroring settings broadcasts.
  quotaRingShownProviders: (v) => { quotaRingShownProviders = Array.isArray(v) ? v : null; },
  quotaRingHiddenProviders: (v) => { quotaRingHiddenProviders = Array.isArray(v) ? v : []; },
  claudeQuotaCollectionEnabled: (v) => { claudeQuotaCollectionEnabled = v; },
  deepseekBalanceCollectionEnabled: (v) => { deepseekBalanceCollectionEnabled = v; },
  kimiQuotaCollectionEnabled: (v) => { kimiQuotaCollectionEnabled = v; },
  quotaMergeSources: (v) => { quotaMergeSources = v; },
  sessionHudCleanupDetached: (v) => { sessionHudCleanupDetached = v; },
  sessionHudHideCompletedCodexEphemeral: (v) => { sessionHudHideCompletedCodexEphemeral = v; },
  sessionHudHideActiveCodexEphemeral: (v) => { sessionHudHideActiveCodexEphemeral = v; },
  sessionHudPinned: (v) => { sessionHudPinned = v; },
  sessionStaleMs: (v) => { sessionStaleMs = v; }, workingStaleMs: (v) => { workingStaleMs = v; },
  codexWorkingStaleMs: (v) => { codexWorkingStaleMs = v; },
  detachedIdleStaleMs: (v) => { detachedIdleStaleMs = v; },
  soundMuted: (v) => { soundMuted = v; }, soundVolume: (v) => { soundVolume = v; }, lowPowerIdleMode: (v) => { lowPowerIdleMode = v; companionPets?.scheduleSync(); },
  keepAwakeWhileWorking: (v) => { keepAwakeWhileWorking = v; },
  petTint: (v) => { petTint = v; },
  allowEdgePinning: (v) => { allowEdgePinningCached = v; companionPets?.sync(); }, disableMiniMode: (v) => { disableMiniModeCached = v; }, eyeTrackingEnabled: (v) => { eyeTrackingEnabledCached = v; }, keepSizeAcrossDisplays: (v) => { keepSizeAcrossDisplaysCached = v; resetKeepSizeFrozen(); },
  fullscreenOverlay: (v) => { fullscreenOverlayCached = v; },
  bubblesOnlyMode: (v) => {
    bubblesOnlyModeCached = v;
    if (v) enterBubblesOnlyMode();
    else setPetVisibility(true);
  },
  hideInactivePets: () => petActivity?.sync(),
  fullscreenAutoHide: (v) => {
    fullscreenAutoHideCached = v;
    if (!v) {
      topmostRuntime.clearFullscreenAutoHideOverride();
      petWindowRuntime.setFullscreenAutoHidden(false);
    }
  },
  // #1275: Mac needs a restart: once delegated into the private Space, the
  // pet cannot return to all ordinary Spaces. Other platforms apply now.
  petAlwaysOnTop: (v) => {
    petAlwaysOnTopCached = v;
    companionPets?.scheduleSync();
    if (!isMac) topmostRuntime.applyPetAlwaysOnTopPreference();
  },
  freeRoam: (v) => { _roam.setEnabled(v); },
  textScale: (v) => { textScale = v; textScalePreview = null; },
  textScaleByDisplay: (v) => { textScaleByDisplay = v; textScalePreview = null; },
};

function updateSettingsMirrors(changes) { for (const [key, value] of Object.entries(changes)) if (SETTINGS_MIRROR_SETTERS[key]) SETTINGS_MIRROR_SETTERS[key](value); }

function callRuntimeMethod(owner, method, ...args) { return owner && typeof owner[method] === "function" ? owner[method](...args) : undefined; }

function reclampPetAfterEdgePinningChange() {
  if (!win || win.isDestroyed() || petWindowRuntime.isDragLocked() || _mini.getMiniMode() || _mini.getMiniTransitioning()) return;
  const clamped = computeFinalDragBounds(getPetWindowBounds(), getEffectiveCurrentPixelSize(), clampToScreenVisual);
  if (clamped) applyPetWindowBounds(clamped);
  syncHitWin(); repositionFloatingBubbles();
}

const holidayAccessoryRuntime = createHolidayAccessoryRuntime({
  powerMonitor,
  getSettingsSnapshot: () => _settingsController.getSnapshot(),
  getActiveTheme: () => getActiveTheme(),
  sendToRenderer,
  onAccessoryChange: syncHitWin,
  logWarn: console.warn,
});

const settingsEffectRouter = createSettingsEffectRouter({
  settingsController: _settingsController,
  recapRuntime,
  BrowserWindow,
  updateMirrors: updateSettingsMirrors,
  createTray,
  destroyTray,
  applyDockVisibility,
  sendToRenderer,
  sendDashboardI18n: () => sendDashboardI18n(),
  sendSessionHudI18n: () => sendSessionHudI18n(),
  syncWindowTitles: () => {
    settingsWindowRuntime.applyTitleToWindow();
    // syncLocalization pushes BOTH the native title AND fresh renderer state
    // (dictionary/lang), so an external language change from Settings keeps
    // the tutorial body, buttons, and document.title in sync with the new
    // language — not just the native title bar.
    _tutorial.syncLocalization();
  },
  emitSessionSnapshot: (options) => _state.emitSessionSnapshot(options),
  cleanStaleSessions: () => _state.cleanStaleSessions(),
  refreshPendingAttention: () => _state.refreshPendingAttention(),
  syncPermissionShortcuts,
  dismissInteractivePermissionBubbles: () => callRuntimeMethod(_perm, "dismissInteractivePermissionBubbles"),
  clearCodexNotifyBubbles,
  clearCodexRemoteFallbackNotices: (reason) => (
    _codexRemoteFallbackNotice ? _codexRemoteFallbackNotice.clearAll(reason) : 0
  ),
  clearCodexUserInputBubbles,
  clearClaudeTurnAskBubbles,
  clearDshUserInputBubbles,
  clearKimiNotifyBubbles,
  clearKiroDesktopReminderCards: (reason) => agentRuntime?.clearKiroDesktopReminderCards(reason),
  resyncKiroDesktopReminderCards: () => agentRuntime?.resyncKiroDesktopReminderCards(),
  refreshPassiveNotifyAutoClose: () => callRuntimeMethod(_perm, "refreshPassiveNotifyAutoClose"),
  refreshPermissionAutoCloseForPolicy: () => callRuntimeMethod(_perm, "refreshPermissionAutoCloseForPolicy"),
  hideUpdateBubbleForPolicy: () => callRuntimeMethod(_updateBubble, "hideForPolicy"),
  refreshUpdateBubbleAutoClose: () => callRuntimeMethod(_updateBubble, "refreshAutoCloseForPolicy"),
  repositionFloatingBubbles,
  applyTextScale: () => applyTextScaleNow(),
  syncSessionHudVisibility: () => syncSessionHudVisibility(),
  handleSessionHudPinnedChanged: (next) => {
    if (_sessionHud && typeof _sessionHud.handlePinnedChanged === "function") {
      _sessionHud.handlePinnedChanged(next);
    }
  },
  reclampPetAfterEdgePinningChange,
  // #1276: the tick owns gaze dedup state, so it also owns the enable/disable
  // transition (resend on enable, park-at-center + pointer-bridge reset on
  // disable). Runs after the mirror above already updated eyeTrackingEnabledCached.
  applyEyeTrackingEnabledChange: (enabled) => {
    _tick.handleEyeTrackingPreferenceChange(enabled === true);
    syncKwinCursor();
  },
  exitMiniMode: () => exitMiniMode(),
  getMiniMode: () => _mini.getMiniMode(),
  getActiveTheme: () => getActiveTheme(),
  syncActiveThemeAppearance: () => themeRuntime.syncActiveThemeAppearance(),
  syncHitWin,
  // #509: re-rest the pet on the newly selected idle visual right away, but
  // only while actually idle — task/sleep/mini states pick it up on their
  // next natural revert instead.
  refreshIdleVisual: () => {
    if (_state.getCurrentState() !== "idle") return;
    _state.applyState("idle", _state.getSvgOverride("idle"));
  },
  refreshDisplayedVisual: refreshDisplayedVisualForLowPowerMode,
  refreshPetPresentation: () => _state.refreshPetPresentation(),
  rebuildAllMenus,
  reconcilePowerSaveBlocker,
  disableMobilePermissionObservation: () => setMobilePermissionObservationEnabled(false),
  enqueueMobilePreviewReconcile,
  setRecapEnabled: (enabled) => recapRuntime.setEnabled(enabled),
  logWarn: console.warn,
});
settingsEffectRouter.start();
feishuApprovalMigrationNudge = createFeishuApprovalMigrationNudge({
  getConfig: () => getFeishuApprovalPrefs(),
  getSecrets: () => getFeishuApprovalSecrets(),
  getLastSignature: () => _settingsController.get("feishuApprovalMigrationLastNotified") || "",
  setLastSignature: (value) =>
    _settingsController.applyUpdate("feishuApprovalMigrationLastNotified", value),
  showNotification: ({ onClick }) => {
    const title = translate("feishuApprovalMigrationNudgeTitle");
    const body = translate("feishuApprovalMigrationNudgeBody");
    try {
      const tray = _menu && typeof _menu.getTray === "function" ? _menu.getTray() : null;
      if (process.platform === "win32" && trayBalloonOwner.show(tray, {
        iconType: "warning",
        title,
        content: body,
        onClick,
      })) {
        return true;
      }
      if (Notification && typeof Notification.isSupported === "function" && Notification.isSupported()) {
        const notification = new Notification({ title, body });
        notification.once("click", onClick);
        notification.show();
        return true;
      }
    } catch (err) {
      console.warn("Clawd: Feishu/Lark upgrade nudge failed:", err && err.message);
    }
    console.warn(`Clawd: ${body}`);
    return false;
  },
  openSettings: () => settingsWindowRuntime.open(),
});
_settingsController.subscribeKey("tgApproval", (value) => {
  syncTelegramSessionAutomationRoute();
  if (suppressTelegramMigrationReconcile > 0) return;
  const normalized = telegramApprovalSettings.normalizeTelegramApproval(value);
  const nextDirectSendEnabled = normalized.r3DirectSendEnabled === true;
  const directSendGateChanged = telegramDirectSendGateEnabled !== null
    && nextDirectSendEnabled !== telegramDirectSendGateEnabled;
  telegramDirectSendGateEnabled = nextDirectSendEnabled;
  if (directSendGateChanged) {
    invalidateTelegramDirectSendMappings("direct_send_toggle_changed", {
      notificationRouteChanged: false,
    });
  }
  const nextSignature = buildTelegramApprovalIdentitySignature(value);
  const identityChanged = telegramApprovalIdentitySignature !== ""
    && nextSignature !== telegramApprovalIdentitySignature;
  telegramApprovalIdentitySignature = nextSignature;
  if (!identityChanged) return;
  invalidateTelegramDirectSendMappings("recipient_changed");
  if (_telegramMigrationController
    && typeof _telegramMigrationController.reconcileConfiguration === "function") {
    void _telegramMigrationController.reconcileConfiguration({ identityChanged: true });
  }
});
_settingsController.subscribeKey("discordPresence", () => {
  syncDiscordPresence("settings");
});
_settingsController.subscribeKey("feishuApproval", () => {
  prepareFeishuSessionAutomationRouteChange(buildFeishuSessionAutomationRouteSignature(
    getFeishuApprovalPrefs(),
    getFeishuApprovalSecrets()
  ));
  queueFeishuApprovalSync("settings");
  if (feishuApprovalMigrationNudge) {
    void feishuApprovalMigrationNudge.sync({ allowNotify: false });
  }
});
_settingsController.subscribeKey("slackNotify", () => {
  broadcastSlackNotifyStatus();
});
animationOverridesMain = createSettingsAnimationOverridesMain({
  app,
  BrowserWindow,
  dialog,
  shell,
  fs,
  path,
  themeLoader,
  settingsController: _settingsController,
  getActiveTheme: () => getActiveTheme(),
  getSettingsWindow,
  getLang: () => lang,
  getThemeReloadInProgress: () => themeRuntime.isReloadInProgress(),
  getStateRuntime: () => _state,
  sendToRenderer,
});
registerSettingsAnimationOverridesIpc({
  ipcMain,
  animationOverridesMain,
});
// ── Auto-updater — delegated to src/updater.js ──
const _updaterCtx = {
  get doNotDisturb() { return doNotDisturb; },
  get miniMode() { return _mini.getMiniMode(); },
  get lang() { return lang; },
  t, rebuildAllMenus, updateLog,
  showUpdateBubble: (payload) => showUpdateBubble(payload),
  setUpdateBubbleProgress: (progress) => _updateBubble.setUpdateBubbleProgress(progress),
  hideUpdateBubble: () => hideUpdateBubble(),
  setUpdateVisualState: (kind) => _state.setUpdateVisualState(kind),
  applyState: (state, svgOverride) => applyState(state, svgOverride),
  resolveDisplayState: () => resolveDisplayState(),
  getSvgOverride: (state) => getSvgOverride(state),
  resetSoundCooldown: () => resetSoundCooldown(),
  onUpdateCheckStatusChanged: (snapshot) => {
    broadcastSettingsWindow("settings:update-check-status", snapshot);
  },
  // #329 scheduler / pending-state prefs IO. Reads go straight to the
  // settingsController snapshot; writes go through applyUpdate so the
  // single-writer architecture (settings-controller.js) is honored.
  getUpdatePref: (key) => {
    try { return _settingsController.get(key); } catch { return undefined; }
  },
  setUpdatePref: (key, value) => {
    try { _settingsController.applyUpdate(key, value); } catch {}
  },
};
const _updater = require("./updater")(_updaterCtx);
const {
  setupAutoUpdater,
  checkForUpdates,
  getUpdateCheckSnapshot,
  clearUpdateError,
  getUpdateMenuItem,
  getUpdateMenuLabel,
  markWindowsInstallOnQuit,
  reconcilePendingOnStartup,
  onSilentModeExit: updaterOnSilentModeExit,
  startUpdateScheduler,
  stopUpdateScheduler,
} = _updater;
// Now that updater is constructed, point the forward hook at it.
notifyUpdaterSilentExit = () => { try { updaterOnSilentModeExit(); } catch {} };

// #329: react to the autoUpdateCheck toggle in real time so users see
// the scheduler start/stop without restarting Clawd.
try {
  _settingsController.subscribeKey("autoUpdateCheck", (value) => {
    try {
      if (value === false) stopUpdateScheduler();
      else startUpdateScheduler();
    } catch (err) {
      updateLog(`scheduler toggle failed: ${err && err.message}`);
    }
  });
} catch (err) {
  updateLog(`scheduler subscribeKey failed: ${err && err.message}`);
}

// ── Doctor tab IPC ──
const { registerDoctorIpc } = require("./doctor-ipc");
let _remoteSshRuntime = null;
registerDoctorIpc({
  ipcMain,
  app,
  shell,
  server: _server,
  getPrefsSnapshot: () => _settingsController.getSnapshot(),
  getPrefsReadFailure: () => _settingsController.hasReadFailure(),
  getPrefsRecovered: () => _initialPrefsRecovered && !_settingsController.hasReadFailure(),
  getPrefsRecoveryBackupFailed: () => _initialPrefsRecoveryBackupFailed,
  getFeishuApprovalSecrets: () => getFeishuApprovalSecrets(),
  getDoNotDisturb: () => doNotDisturb,
  getLocale: () => _settingsController.get("lang") || "en",
  resolveAgentDisplayName: _resolveAgentDisplayName,
  getRemoteSshStatuses: () => _remoteSshRuntime
    ? _remoteSshRuntime.listStatuses()
    : [],
});

// ── Remote SSH (Phase 2) ──
//
// Runtime owner of background SSH tunnels. Profile CRUD goes through
// settings-controller (commands "remoteSsh.add" / .update / .delete);
// runtime state (Connect / Disconnect / Deploy / Authenticate / Open
// Terminal) goes through `remote-ssh-ipc.js`. Cleanup on app quit kills
// any spawned ssh / scp children.
const { createRemoteSshRuntime } = require("./remote-ssh-runtime");
const { registerRemoteSshIpc } = require("./remote-ssh-ipc");
const { inspectEffectiveTransport, formatRemoteSshLog } = require("./remote-ssh-transport");
const { createRemoteSshTransportCoordinator } = require("./remote-ssh-transport-coordinator");
_remoteSshTransportCoordinator = createRemoteSshTransportCoordinator({
  inspectEffectiveTransport: (profile) => inspectEffectiveTransport(profile),
});
const remoteSshLog = (...args) => console.warn("Clawd remote-ssh:", formatRemoteSshLog(args));
_remoteSshRuntime = createRemoteSshRuntime({
  getHookServerPort: () => getHookServerPort(),
  createProfileIngress: (options) => _server.openRemoteSshIngress(options),
  transportCoordinator: _remoteSshTransportCoordinator,
  log: remoteSshLog,
});
const _remoteSshIpc = registerRemoteSshIpc({
  ipcMain,
  settingsController: _settingsController,
  remoteSshRuntime: _remoteSshRuntime,
  transportCoordinator: _remoteSshTransportCoordinator,
  BrowserWindow,
  isPackaged: app.isPackaged,
  getInstallationIdentity: ensureRemoteSshInstallationIdentity,
  enableProfileIsolation: process.env.CLAWD_ENABLE_EXPERIMENTAL_REMOTE_ISOLATION === "1",
  log: remoteSshLog,
});

// ── Settings panel window ──
//
// Single-instance, non-modal, system-titlebar BrowserWindow that hosts the
// settings UI. Reuses the settings IPC registration already wired up for the
// controller. The renderer subscribes to
// settings-changed broadcasts so menu changes and panel changes stay in sync.
const SIZE_PREVIEW_KEY_RE = /^P:\d+(?:\.\d+)?$/;

function isValidSizePreviewKey(value) {
  return typeof value === "string" && SIZE_PREVIEW_KEY_RE.test(value);
}

function beginSettingsSizePreviewProtection() {
  return petWindowRuntime.beginSettingsSizePreviewProtection();
}

function endSettingsSizePreviewProtection() {
  return petWindowRuntime.endSettingsSizePreviewProtection();
}

const settingsSizePreviewSession = createSettingsSizePreviewSession({
  beginProtection: async () => {
    beginSettingsSizePreviewProtection();
  },
  endProtection: async () => {
    endSettingsSizePreviewProtection();
  },
  applyPreview: async (sizeKey) => {
    if (!isValidSizePreviewKey(sizeKey)) {
      throw new Error(`invalid preview size "${sizeKey}"`);
    }
    if (_menu && typeof _menu.resizeWindow === "function") {
      _menu.resizeWindow(sizeKey, { mode: "preview" });
    }
  },
  commitFinal: async (sizeKey) => {
    if (!isValidSizePreviewKey(sizeKey)) {
      return { status: "error", message: `invalid preview size "${sizeKey}"` };
    }
    return _settingsController.applyCommand("resizePet", sizeKey);
  },
});

const quotaNotifications = createQuotaNotificationPresenter({
  Notification, platform: process.platform, trayBalloonOwner, getTray: () => _menu.getTray(),
  isSuppressed: () => doNotDisturb || isQuitting || !app.isReady(),
  isMuted: () => soundMuted, getLang: () => lang, openSettings: () => settingsWindowRuntime.open({ tab: "sessions" }),
});
const quotaNotificationIpc = registerQuotaNotificationIpc({
  ipcMain, settingsController: _settingsController, getSettingsWindow,
  testNotification: () => quotaNotifications.test(),
});
quotaAlertsRuntime = createQuotaAlertsRuntime({
  settingsController: _settingsController, state: _state,
  getDoNotDisturb: () => doNotDisturb, notifyQuota: showQuotaAlert,
  historyPath: path.join(app.getPath("userData"), "quota-alert-history.json"),
  powerMonitor, logWarn: (message) => console.warn(message),
});

const settingsIpcRuntime = registerSettingsIpc({
  companions: companionSettings,
  confirmCompanionDelete: async name => {
    const { response } = await dialog.showMessageBox(getSettingsWindow(), {
      type: "question", message: t("companionDeleteConfirm").replace("{name}", () => name),
      buttons: [t("cancel"), t("companionDelete")], defaultId: 0, cancelId: 0,
    });
    return response === 1;
  },
  ipcMain,
  app,
  BrowserWindow,
  dialog,
  shell,
  fs,
  path,
  settingsController: _settingsController,
  recapRuntime,
  getQuotaSourceCount: () => _state.getQuotaSourceCount(),
  getQuotaRingProviders: () => _ringGeom.listQuotaRingProviders(
    _state.buildSessionSnapshot(),
    quotaRingHiddenProviders,
    quotaRingShownProviders
  ),
  themeLoader,
  codexPetMain,
  officialThemeMain,
  getSettingsWindow,
  getActiveTheme: () => getActiveTheme(),
  getLang: () => lang,
  roamFenceSettings,
  roamFencePicker: roamFencePickerRuntime,
  settingsSizePreviewSession,
  isValidSizePreviewKey,
  previewTextScale,
  endTextScalePreview,
  getTextScaleContext: () => ({
    percent: Math.round(
      resolveTextScaleForKey(textScaleByDisplay, textScale, getSettingsDisplayKey()) * 100
    ),
  }),
  getSizeContext: getSizeSliderContext,
  getHardwareAccelerationDisabledAtStartup: () => _hardwareAccelerationDisabledAtStartup,
  getPetAlwaysOnTopAtStartup: () => petAlwaysOnTopAtStartup,
  sendToRenderer,
  getDoNotDisturb: () => doNotDisturb,
  getSoundMuted: () => soundMuted,
  getSoundVolume: () => soundVolume,
  saveFeishuApproverByEmail: ({ email, signal }) => saveFeishuApproverByEmail({ email, signal }, {
    getFeishuApprovalPrefs,
    getFeishuApprovalSecrets,
    getFeishuApprovalSecretsRevision: () => feishuApprovalSecretsRevision,
    lookupFeishuApproverByEmail: (params) => lookupOpenIdByEmail({
      ...params,
      log: feishuApprovalLog,
    }),
    commitResolvedApprover: (payload) => _settingsController.applyCommand(
      "feishuApproval.commitResolvedApprover",
      payload,
    ),
  }),
  getAllAgents,
  getHookServerPort: () => getHookServerPort(),
  getRecentHookEvents: (options) => _server.getRecentHookEvents(options),
  kimiQuotaRuntime: _kimiQuotaRuntime,
  deepseekBalanceRuntime: _deepseekBalanceRuntime,
  checkForUpdates,
  getUpdateCheckSnapshot,
  clearUpdateError,
  copyUpdateError: (copyText) => {
    clipboard.writeText(copyText);
    return { status: "ok" };
  },
  showTutorial: () => {
    _tutorial.open();
    return { status: "ok" };
  },
  aboutHeroSvgPath: path.join(__dirname, "..", "assets", "svg", "clawd-about-hero.svg"),
  getLanWsServer: () => _lanWss,
});

const sessionHistoryRuntime = createSessionHistoryRuntime({
  getSessions: () => _state.sessions,
  isAgentEnabled: (agentId) => (
    _runtimeAgentGate.isAgentEnabled(agentId)
    && _runtimeAgentGate.isAgentIntegrationInstalled(agentId)
  ),
  launchClaudeSession: (mode, cwd, sessionId, profile) => (
    launchClaudeSession(mode, cwd, sessionId, {}, profile)
  ),
});

const openOpencodeSessionInTerminal = createOpencodeSessionAttacher({
  getSession: (sessionId) => _state.sessions.get(sessionId),
  isAgentEnabled: (agentId) => _runtimeAgentGate.isAgentEnabled(agentId),
});

registerSessionIpc({
  ipcMain,
  getSessionSnapshot: () => _state.buildSessionSnapshot(),
  getI18n: () => getDashboardI18nPayload(),
  getDashboardWebContents: () => _dashboard.getWebContents(),
  quickMode: _dashboard.quick,
  getKimiQuotaStatus: () => _kimiQuotaRuntime.getStatus(),
  refreshKimiQuota: () => _kimiQuotaRuntime.refresh(),
  focusSession: (sessionId, options) => focusDashboardSession(sessionId, options),
  hideSession: (sessionId) => hideDashboardSession(sessionId),
  openSessionFolder: (sessionId) => openDashboardSessionFolder(sessionId),
  ...(process.platform === "win32"
    ? {
      openSessionInTerminal: async (sessionId) => {
        const settleManualUnread = createManualUnreadSettler(sessionId);
        const result = await openOpencodeSessionInTerminal(sessionId);
        if (result && result.status === "ok" && settleManualUnread) {
          settleManualUnread({ focused: true });
        }
        return result;
      },
    }
    : {}),
  ackSessionCompletion: (sessionId) => _state.ackSessionCompletion(sessionId),
  setSessionManualUnread: (sessionId, unread) => _state.setSessionManualUnread(sessionId, unread),
  getSessionHudWebContents: () => {
    const hudWin = getSessionHudWindow();
    return hudWin && !hudWin.isDestroyed() && hudWin.isVisible() ? hudWin.webContents : null;
  },
  showSessionHudContextMenu: (sessionId) => _sessionHud.showSessionContextMenu(sessionId),
  setSessionAlias: (payload) => _settingsController.applyCommand("setSessionAlias", payload),
  setSessionAutomationOverride: (payload, context) => {
    // The Dashboard page can live in a WebContentsView, where
    // BrowserWindow.fromWebContents() returns null and the warning would fall
    // back to the always-on-top pet — visible but not interactive on Windows.
    // Resolve the owner instead, and make sure a quick round is ended so the
    // modal parents onto a real ordinary window.
    let warningParent = null;
    try {
      const sender = context && context.sender;
      if (_dashboard.getHostForWebContents(sender)) {
        warningParent = _dashboard.promoteToOrdinaryWindow();
      } else {
        warningParent = BrowserWindow.fromWebContents(sender);
      }
    } catch {}
    return sessionAutomationCoordinator.setSessionAutomationOverride(payload, { warningParent });
  },
  clearSessionAutomationGrant: (payload) =>
    sessionAutomationCoordinator.clearSessionAutomationGrant(payload),
  getSessionHistory: () => sessionHistoryRuntime.getHistory(),
  resumeSessionFromHistory: (payload) => sessionHistoryRuntime.resume(payload),
  showDashboard: (options) => showDashboard(options),
  setSessionHudPinned: (value) => {
    const result = _settingsController.applyUpdate("sessionHudPinned", !!value);
    if (result && typeof result.then === "function") {
      result
        .then((r) => {
          if (r && r.status === "error") console.warn("Clawd: failed to pin Session HUD:", r.message);
        })
        .catch((err) => console.warn("Clawd: failed to pin Session HUD:", err && err.message));
    } else if (result && result.status === "error") {
      console.warn("Clawd: failed to pin Session HUD:", result.message);
    }
  },
  getSessionStatusBadgeWebContents: () => {
    const badgeWindow = getSessionStatusBadgeWindow();
    return badgeWindow && !badgeWindow.isDestroyed() && badgeWindow.isVisible() ? badgeWindow.webContents : null;
  },
  reportStatusBadgeWidth: (width) => _sessionHud.reportStatusBadgeWidth(width),
  getLanWsServer: () => _lanWss,
});

function createWindow() {
  // Read everything from the settings controller. The mirror caches above
  // (lang/showTray/etc.) were already initialized at module-load time, so
  // here we just need the position/mini fields plus the legacy size migration.
  let prefs = _settingsController.getSnapshot();
  // Legacy S/M/L → P:N migration. Only kicks in for prefs files that haven't
  // been touched since v0; new files always store the proportional form.
  if (SIZES[prefs.size]) {
    const wa = getPrimaryWorkAreaSafe() || SYNTHETIC_WORK_AREA;
    const px = SIZES[prefs.size].width;
    const ratio = Math.round(px / wa.width * 100);
    const migrated = `P:${Math.max(1, Math.min(75, ratio))}`;
    _settingsController.applyUpdate("size", migrated); // subscriber updates currentSize mirror
    prefs = _settingsController.getSnapshot();
  }
  // macOS: apply dock visibility (default visible — but persisted state wins).
  if (isMac) {
    applyDockVisibility();
  }
  const launchSizingWorkArea = getLaunchSizingWorkArea(
    prefs,
    getPrimaryWorkAreaSafe() || SYNTHETIC_WORK_AREA,
    getNearestWorkArea,
  );
  // keepSizeAcrossDisplays preserves the last realized pixel size across restarts.
  const proportionalSize = getCurrentPixelSize(launchSizingWorkArea);
  const size = getLaunchPixelSize(prefs, proportionalSize);
  // #408: seed the in-memory frozen keep-size from the realized launch size, so
  // display events reuse it instead of re-reading transiently-wrong live bounds.
  if (keepSizeAcrossDisplaysCached && isProportionalMode()) {
    keepSizeFrozenPx = { width: size.width, height: size.height };
    // #408 round-2: restore the frozen origin Wa too. Prefer the dedicated
    // savedPixelWorkArea (post-fix prefs); fall back to positionDisplay.workArea
    // for legacy prefs — the next flush will rewrite with the new field.
    const persistedOrigin = snapshotKeepSizeOriginWa(prefs.savedPixelWorkArea);
    if (persistedOrigin) {
      keepSizeFrozenOriginWa = persistedOrigin;
    } else if (prefs.positionDisplay && prefs.positionDisplay.workArea) {
      keepSizeFrozenOriginWa = snapshotKeepSizeOriginWa(prefs.positionDisplay.workArea);
    }
  }

  const {
    initialVirtualBounds,
    initialWindowBounds,
  } = petWindowRuntime.resolveStartupPlacement(prefs, size, {
    restoreMiniFromPrefs: (prefsSnapshot, pixelSize) => _mini.restoreFromPrefs(prefsSnapshot, pixelSize),
  });

  const initialAccessoryDelivery = prepareCurrentAccessorySlotsDelivery();
  petWindowRuntime.createRenderWindow({
    BrowserWindow,
    size,
    initialWindowBounds,
    initialVirtualBounds,
    preloadPath: path.join(__dirname, "preload.js"),
    loadFilePath: path.join(__dirname, "index.html"),
    themeConfig: buildRendererThemeConfig(initialAccessoryDelivery.snapshot),
    rendererConfigChannel,
    setRenderWindow: (createdWindow) => { win = createdWindow; },
    isQuitting: () => isQuitting,
    applyDockVisibility,
    applyNoInputHint: (createdWindow) => _linuxX11InputHint.applyNoInputHint(createdWindow),
  });
  finalizePetAccessorySlotsDelivery(initialAccessoryDelivery, true);

  buildContextMenu();
  if (!isMac || showTray) createTray();
  ensureContextMenuOwner();

  // ── Create input window (hitWin) — small rect over hitbox, receives all pointer events ──
  hitWin = petWindowRuntime.createHitWindow({
    BrowserWindow,
    preloadPath: path.join(__dirname, "preload-hit.js"),
    loadFilePath: path.join(__dirname, "hit.html"),
    hitThemeConfig: themeRuntime.getHitRendererConfig(),
    rendererConfigChannel,
    isQuitting: () => isQuitting,
    guardAlwaysOnTop,
    prepareActivation: (createdHitWin) => (
      _hitWindowActivationRuntime.controller.prepare(createdHitWin)
    ),
    onDidFinishLoad: () => {
      const hitConfig = themeRuntime.getHitRendererConfig();
      rendererConfigChannel.setHitConfig(hitConfig);
      sendToHitWin("theme-config", hitConfig);
      // A drag whose pointerup was lost in the previous document still holds
      // main's lock, and nothing in the new one knows about it. Like the
      // watchdog and the crash recovery, this is Windows only. The watchdog
      // covers the case it armed for (mouse, first read already down); every
      // other drag is released through the watchdog's own entry, so it gets
      // the same cleanup (watchdog disarmed, hover and idle flags reset, hit
      // window told to drop) and the same finish on main's behalf. The press
      // captured when this load began is the stranded gesture's; a press that
      // took the lock since (a fresh press in the new document) owns its own
      // gesture, which main leaves alone. The release goes out by the old
      // drag's own id, since the new document may already be dragging.
      if (isWin && !dragWatchdog.isArmed() && petWindowRuntime.isDragLocked()
        && petInteractionIpc.currentDragLockHolderPress() === hitLoadStartedHolderPress) {
        petWindowRuntime.releaseStrandedDragLock(petInteractionIpc.currentDragLockDragId(), {
          finishGesture: true,
          documentReplaced: true,
        });
      }
      if (themeRuntime.isReloadInProgress()) return;
      syncHitStateAfterLoad();
    },
    onRenderProcessGone: (details, ownedHitWin) => {
      if (isQuitting || ownedHitWin !== hitWin) return;
      safeConsoleError("hitWin renderer crashed:", details.reason);
      // The reload must not depend on any cleanup step before it: a hit window
      // without a document takes no input at all.
      try {
        const interrupted = isWin && petWindowRuntime.isDragLocked();
        dragWatchdog.disarm();
        petWindowRuntime.setDragLocked(false);
        petWindowRuntime.clearDragSnapshot();
        idlePaused = false;
        mouseOverPet = false;
        // The input renderer cannot send drag-end after a crash. Loose drag
        // bounds can put the whole hit area in a gap between offset displays, and
        // a pet released in mid-air has to fall. Main finishes the gesture the
        // way the hit window's drag-end would have, as a step of its own so a
        // throw there is logged and the reload below still runs.
        const recoverStep = (label, step) => {
          try {
            step();
          } catch (err) {
            safeConsoleError(`Could not ${label} after input renderer loss:`, err.message);
          }
        };
        if (interrupted) {
          if (_mini.getMiniMode() || _mini.getMiniTransitioning()) {
            // Mini owns the window now; only the pose has to go.
            recoverStep("end the drag pose", () => sendToRenderer("end-drag-reaction"));
          } else {
            recoverStep("restore pet position", () => petInteractionIpc.finishDragGestureOnBehalf());
          }
        }
      } finally {
        try {
          petWindowRuntime.reloadWindowWebContents(ownedHitWin, { crashKey: "hitWin", details });
        } catch (err) {
          safeConsoleError("Could not reload hitWin after render-process-gone:", err.message);
        }
      }
    },
  });
  // Registered after the first load has begun, which is fine: nothing can
  // hold the drag lock before the first document has loaded.
  hitWin.webContents.on("did-start-loading", () => {
    hitLoadStartedHolderPress = petInteractionIpc.currentDragLockHolderPress();
  });
  if (bubblesOnlyModeCached) enterBubblesOnlyMode();

  // Issue #690 plan §4.3.9: these replace (not supplement) the previous
  // synchronous "move"/"resize" -> syncFloatingWindowsAfterPetBoundsChange()
  // wiring. Native move/resize callbacks carry no geometry and must not
  // read/write anything themselves — onNativeGeometryEvent() only
  // (re)schedules a debounced quiet-point reconcile, which is what now calls
  // syncFloatingWindowsAfterPetBoundsChange() (as syncDerivedSurfaces()) once
  // it has classified the settled geometry.
  win.on("move", () => petWindowRuntime.onNativeGeometryEvent());
  win.on("resize", () => petWindowRuntime.onNativeGeometryEvent());
  // §4.3.11: the hit window gets the same geometry-blind debounced treatment,
  // on its own (longer) HIT_QUIET_MS quiet period.
  hitWin.on("move", () => petWindowRuntime.onHitNativeGeometryEvent());
  hitWin.on("resize", () => petWindowRuntime.onHitNativeGeometryEvent());

  syncSessionHudVisibility();

  const petInteractionIpcHandle = registerPetInteractionIpc({
    ipcMain,
    showContextMenu: (event) => showPetContextMenu(event),
    moveWindowForDrag: () => moveWindowForDrag(),
    setIdlePaused: (value) => { idlePaused = !!value; },
    setLowPowerIdlePaused,
    setAccessoryMirror: setAccessoryMirrored,
    isMiniTransitioning: () => _mini.getMiniTransitioning(),
    getCurrentState: () => _state.getCurrentState(),
    getCurrentSvg: () => _state.getCurrentSvg(),
    sendToRenderer,
    refreshLowPowerVisual: refreshDisplayedVisualForLowPowerMode,
    isReactionVisualActive: () => {
      if (!displayedVisualProjection) return false;
      const snapshot = displayedVisualProjection.getSnapshot();
      const visual = snapshot.requested || snapshot.committed;
      return !!(visual && visual.source === "reaction");
    },
    requestDragReaction,
    requestClickReaction,
    requestReleasedPoseFallback: requestReleasedPoseFallbackVisual,
    refreshIdleVisualAfterDrag,
    settleVisual: (event, payload) => {
      if (
        !win
        || win.isDestroyed()
        || !isTrustedMainFrameEvent(event, win.webContents)
      ) return false;
      return displayedVisualProjection.settle(payload);
    },
    recoverVisiblePetAfterRendererLoad: (event) => {
      if (!win || win.isDestroyed()) return;
      if (!event || event.sender !== win.webContents) return;
      if (themeRuntime.isReloadInProgress()) return;
      petWindowRuntime.recoverVisiblePetAfterRendererLoad();
    },
    setDragLocked: (value, releaseDelta) => {
      if (value) {
        _mini.cancelPendingMiniPeek(true);
        topmostRuntime.raisePetWindows();
      } else {
        dragWatchdog.disarm();
      }
      petWindowRuntime.setDragLocked(value, releaseDelta);
    },
    isDragLocked: () => petWindowRuntime.isDragLocked(),
    onDragWatchdogStart: (drag) => dragWatchdog.onDragStart(drag),
    onDragWatchdogMove: () => dragWatchdog.onDragMove(),
    onDragWatchdogEnd: () => dragWatchdog.disarm(),
    onDragLockAcquired: () => {
      if (_tick && typeof _tick.scheduleSoon === "function") _tick.scheduleSoon(50);
    },
    setMouseOverPet: (value) => { mouseOverPet = !!value; },
    cancelRoam: () => _roam.cancelRoam(),
    startGravityFall: (onEnd, intentional) => _gravity.release(onEnd, intentional),
    beginGravityDrag: () => _gravity.beginDrag(),
    recordGravityDragSample: () => _gravity.recordDragSample(),
    endGravityPress: () => _gravity.endPress(),
    isGravityFalling: () => _gravity.isFalling(),
    setGravityFallEndHandler: (handler) => _gravity.setFallEndHandler(handler),
    beginDragSnapshot: () => beginDragSnapshot(),
    clearDragSnapshot: () => clearDragSnapshot(),
    syncHitWin: () => syncHitWin(),
    syncDisplayedVisualGeometry,
    syncImeEditingPetDodge: () => topmostRuntime.syncImeEditingPetDodge(),
    isMiniMode: () => _mini.getMiniMode(),
    checkMiniModeSnap: () => checkMiniModeSnap(),
    getDisableMiniMode: () => disableMiniModeCached,
    hasPetWindow: () => !!(win && !win.isDestroyed()),
    getPetWindowBounds: () => getPetWindowBounds(),
    getKeepSizeAcrossDisplays: () => keepSizeAcrossDisplaysCached,
    getCurrentPixelSize: () => getCurrentPixelSize(),
    getEffectiveCurrentPixelSize: () => getEffectiveCurrentPixelSize(),
    computeDragEndBounds: (virtualBounds, size) =>
      computeFinalDragBounds(virtualBounds, size, clampToScreenVisual),
    applyPetWindowBounds: (bounds) => applyPetWindowBounds(bounds, { manualPlacement: true }),
    flushRuntimeStateToPrefs: () => flushRuntimeStateToPrefs(),
    reassertWinTopmost: () => reassertWinTopmost(),
    scheduleHwndRecovery: () => scheduleHwndRecovery(),
    repositionFloatingBubbles: () => repositionFloatingBubbles(),
    exitMiniMode: () => exitMiniMode(),
    getFocusableLocalHudSessionIds: () => getFocusableLocalHudSessionIds(),
    focusLog: (message) => focusLog(message),
    showDashboard: () => showDashboard(),
    focusSession: (sessionId, options) => focusDashboardSession(sessionId, options),
    revealSessionHud: () => {
      if (_sessionHud && typeof _sessionHud.revealFromPet === "function") {
        _sessionHud.revealFromPet();
      }
    },
    statPath: (p) => fs.promises.stat(p),
    openTerminalAt: (dir) => openTerminalAt(dir),
    dropLog: (message) => console.log(`Clawd: ${message}`),
  });
  petInteractionIpc = petInteractionIpcHandle;

  registerPermissionIpc({
    ipcMain,
    permission: _perm,
  });

  registerUpdateBubbleIpc({
    ipcMain,
    updateBubble: _updateBubble,
  });

  startMainTick();
  // Silently connect any remote SSH profile flagged "connect on launch" once
  // the hook server is ACTUALLY listening and its real port is known.
  // runtime.connect() reads getHookServerPort() synchronously to build the SSH
  // reverse tunnel, and listen() is async — sweeping before the 'listening'
  // event would read a stale fallback port and tunnel to the wrong local port
  // if the bind drifted (port in use, multi-instance). startHttpServer()
  // resolves null when no port could be bound, in which case we skip the sweep.
  // Best-effort: failures fall back to the runtime's own reconnect/backoff and
  // never block startup.
  startHttpServer().then((port) => {
    if (port == null) return;
    syncKwinCursor(port);
    const restoredSessionIds = restoreSessionsFromRecoveryLeases(_state, {
      isAgentEnabled: (agentId) => (
        _runtimeAgentGate.isAgentEnabled(agentId)
        && _runtimeAgentGate.isAgentIntegrationInstalled(agentId)
      ),
    });
    if (restoredSessionIds.length > 0) {
      const recoveredSnapshot = _state.buildSessionSnapshot();
      reconcilePowerSaveBlocker();
      broadcastDashboardSessionSnapshot(recoveredSnapshot);
      broadcastSessionHudSnapshot(recoveredSnapshot);
      // The Slack notifier is not on the broadcast above, so without this its
      // first snapshot would be some later event — which its priming branch
      // swallows, losing the first completion after a restart. Prime it with
      // what is already history instead.
      try { getSlackNotifyClient().prime(recoveredSnapshot); } catch {}
      if (!doNotDisturb && !_mini.getMiniMode()) {
        const recoveredState = resolveDisplayState();
        applyState(recoveredState, getSvgOverride(recoveredState));
      }
      sessionLog(`startup recovery restored sessions=${restoredSessionIds.join(",")}`);
    }
    // Restored Qoder rows may predate delegation/archive recognition in
    // main.sqlite; reconcile them against the native database once on launch.
    try { agentRuntime?.sweepQoderDesktopSessions?.(); } catch {}
    void _remoteSshIpc.connectOnLaunchProfiles().catch((err) => {
      console.warn("Clawd remote-ssh: connect-on-launch failed:", err && err.message);
    });
  }).catch(() => {});
  enqueueMobilePreviewReconcile(_settingsController.getSnapshot());
  startStaleCleanup();
  // Wait for renderer to be ready before sending initial state
  // If hooks arrived during startup, respect them instead of forcing idle
  // Also handles crash recovery (render-process-gone → reload)
  win.webContents.on("did-start-loading", () => {
    setLowPowerIdlePaused(false);
    // A fresh document draws upright: no .mini-left class, no inline scale on
    // the direction stage. Keeping the old facing here would leave the hit
    // window mirrored against an unmirrored pet until something happens to
    // make the renderer report again.
    setAccessoryMirrored(false);
  });
  win.webContents.on("did-finish-load", () => {
    deliverRendererThemeConfig();
    petWindowRuntime.resendViewportOffsets();
    const restoreVisualOnly = animationRecoveryPending;
    animationRecoveryPending = false;
    if (themeRuntime.isReloadInProgress()) return;
    syncRendererStateAfterLoad({ restoreVisualOnly });
  });
  // Main-frame load failures are reported here even after the fade sequencer has
  // finished and removed its listeners. Only a recovery reload owns this flag.
  win.webContents.on("did-fail-load", (_event, errorCode, _description, _url, isMainFrame) => {
    if (!isMainFrame || !animationRecoveryPending) return;
    animationRecoveryPending = false;
    // ERR_ABORTED (-3) means another navigation, such as a theme switch, took over.
    if (errorCode !== -3) showAnimationRecoveryRetryDialog();
  });

  // ── Crash recovery: renderer process can die from <object> churn ──
  win.webContents.on("render-process-gone", (_event, details) => {
    animationRecoveryPending = false;
    safeConsoleError("Renderer crashed:", details.reason);
    setLowPowerIdlePaused(false);
    petWindowRuntime.setDragLocked(false);
    idlePaused = false;
    mouseOverPet = false;
    resetDisplayedVisualProjection("renderer-process-gone", { preserveCommitted: true });
    petWindowRuntime.reloadWindowWebContents(win, { crashKey: "renderWin", details });
  });

  guardAlwaysOnTop(win);
  startTopmostWatchdog();
  startFocusablePoll();

  // display-metrics-changed fires in bursts during DPI changes and RDP
  // reconnects, and each one re-clamps/repositions the pet — running them all
  // makes the pet visibly jitter mid-transition. Debounce the geometry handler
  // to the settled state, mirroring the textScale debounce below. (Keep
  // display-removed/added immediate: those rescue the pet off a vanished
  // display and must not be delayed.)
  let displayMetricsGeometryTimer = null;
  const reapplyDisplayGeometryAfterMetricsChange = () => {
    if (displayMetricsGeometryTimer) clearTimeout(displayMetricsGeometryTimer);
    displayMetricsGeometryTimer = setTimeout(() => {
      displayMetricsGeometryTimer = null;
      const placed = petWindowRuntime.handleDisplayMetricsChanged();
      settingsWindowRuntime.notifySizeContextChanged();
      if (placed) _gravity.startFall();
      else _gravity.resumeSuspended();
    }, 400);
  };
  // PR #751 second-review C-6 (Codex non-blocking): §4.3.14's
  // observedClampInset is only valid until the topology it was learned
  // against changes — clearing it (and invalidating the displays cache,
  // B-5) used to wait for the SAME 400ms debounce as the geometry reflow
  // above, so a burst of metrics events could keep re-arming the debounce
  // and delay the clear indefinitely while stale insets kept getting used
  // for clamp classification in the meantime. Both now run immediately, in
  // the raw event callback, decoupled from the (still debounced, to avoid
  // visible jitter) geometry reflow itself. Clearing the whole table here
  // is a safe superset of "clear the affected display's entries" —
  // Electron doesn't cheaply say WHICH display changed from this event
  // alone.
  screen.on("display-metrics-changed", () => {
    petWindowRuntime.clearObservedClampInsets();
    petWindowRuntime.invalidateDisplaysCache();
    reapplyDisplayGeometryAfterMetricsChange();
  });
  // Pause gravity while the display geometry settles.
  screen.on("display-metrics-changed", () => _gravity.suspend());
  // PR #751 second-review C-4 (Codex B4): display-removed/added now also
  // clear the inset table (handleDisplayRemoved()/handleDisplayAdded()
  // themselves do this now, as their own first lines alongside their
  // existing invalidateDisplaysCache() call) — previously only
  // metrics-changed did, leaving a stale inset alive across a monitor
  // unplug/replug or a genuine topology addition.
  screen.on("display-removed", (_event, display) => {
    _gravity.suspend();
    const placed = petWindowRuntime.handleDisplayRemoved(display);
    settingsWindowRuntime.notifySizeContextChanged();
    if (placed) _gravity.startFall();
    else _gravity.resumeSuspended();
  });
  screen.on("display-added", (_event, display) => {
    _gravity.suspend();
    const placed = petWindowRuntime.handleDisplayAdded(display);
    settingsWindowRuntime.notifySizeContextChanged();
    // A pet that was just placed (restored, or following its display's shifted
    // origin) may hang above the new workArea: drop it like any other
    // placement instead of resuming the interrupted fall.
    if (placed) _gravity.startFall();
    else _gravity.resumeSuspended();
  });

  // textScale is per-display: when the topology changes, window→display
  // mappings (and therefore effective scales) can change wholesale. Debounced
  // because these events arrive in bursts during reconnects.
  let textScaleTopologyTimer = null;
  const reapplyTextScaleAfterTopologyChange = () => {
    if (textScaleTopologyTimer) clearTimeout(textScaleTopologyTimer);
    textScaleTopologyTimer = setTimeout(() => {
      textScaleTopologyTimer = null;
      applyTextScaleNow();
    }, 400);
  };
  screen.on("display-metrics-changed", reapplyTextScaleAfterTopologyChange);
  screen.on("display-removed", reapplyTextScaleAfterTopologyChange);
  screen.on("display-added", reapplyTextScaleAfterTopologyChange);
}

// Read primary display safely — getPrimaryDisplay() can also throw during
// display topology changes, so wrap it. Returns null on failure; the pure
// helpers in work-area.js will fall through to a synthetic last-resort.
function getPrimaryWorkAreaSafe() {
  try {
    const primary = screen.getPrimaryDisplay();
    return (primary && primary.workArea) || null;
  } catch {
    return null;
  }
}

function getBubbleWorkArea(followPet, petBounds) {
  return resolveBubbleWorkArea({
    followPet,
    petBounds: petBounds || getPetWindowBounds(),
    getPrimaryWorkArea: getPrimaryWorkAreaSafe,
    getNearestWorkArea,
    syntheticWorkArea: SYNTHETIC_WORK_AREA,
  });
}

function getTextScaleForBubbleWorkArea(workArea) {
  const displayKey = isUsableBubbleWorkArea(workArea)
    ? getDisplayKeyForBounds(workArea)
    : null;
  return effectiveTextScaleForKey(displayKey || getPetDisplayKey());
}

function getNearestWorkArea(cx, cy) {
  return findNearestWorkArea(screen.getAllDisplays(), getPrimaryWorkAreaSafe(), cx, cy);
}

function clampToScreenVisual(x, y, w, h, options = {}) { return petWindowRuntime.clampToScreenVisual(x, y, w, h, options); }
function clampToScreen(x, y, w, h) { return petWindowRuntime.clampToScreen(x, y, w, h); }

function computeFinalDragBounds(bounds, size, clampPosition = clampToScreenVisual) {
  return petWindowRuntime.computeFinalDragBounds(bounds, size, clampPosition);
}

// ── Mini Mode — initialized here after state module ──
const _miniCtx = {
  isMeetingModeActive: () => meetingMode.isActive(),
  applyDndSleepState: () => _state.applyDndSleepState(),
  hasPendingReminderAttention: () => _state.hasPendingReminderAttention(),
  getReminderReselectionOptions: (state) => _state.getReminderReselectionOptions(state),
  get theme() { return getActiveTheme(); },
  get win() { return win; },
  get currentSize() { return currentSize; },
  get doNotDisturb() { return doNotDisturb; },
  set doNotDisturb(v) { doNotDisturb = v; companionPets?.scheduleSync(); },
  get currentState() { return _state.getCurrentState(); },
  get mouseOverPet() { return mouseOverPet; },
  get dragLocked() { return petWindowRuntime.isDragLocked(); },
  get menuOpen() { return menuOpen; },
  notifyUpdaterSilentExit: () => notifyUpdaterSilentExit(),
  onMiniExited: () => {
    if (!petWindowRuntime.isDragLocked()) _gravity.startFall();
  },
  SIZES,
  getCurrentPixelSize,
  getEffectiveCurrentPixelSize,
  getPixelSizeFor,
  isProportionalMode,
  sendToRenderer,
  sendToHitWin,
  syncHitWin,
  applyState,
  resolveDisplayState,
  getSvgOverride,
  stopWakePoll,
  clampToScreenVisual,
  getNearestWorkArea,
  getPetWindowBounds,
  getHitRectScreen,
  applyPetWindowBounds,
  applyPetWindowPosition,
  setViewportOffsetY,
  // Issue #690 plan §4.3.10's mini transition+animation reconcile protection
  // period release point (mirrors _roamCtx's identical wiring below).
  releaseReconcileProtection: () => petWindowRuntime.releaseReconcileProtection(),
  get bubbleFollowPet() { return bubbleFollowPet; },
  get pendingPermissions() { return pendingPermissions; },
  repositionBubbles: () => repositionFloatingBubbles(),
  syncSessionHudVisibility: () => syncSessionHudVisibilityAndBubbles(),
  repositionSessionHud: () => repositionSessionHud(),
  buildContextMenu: () => buildContextMenu(),
  buildTrayMenu: () => buildTrayMenu(),
  getAnimationAssetCycleMs: (file) => {
    if (!file) return null;
    const probe = animationOverridesMain && typeof animationOverridesMain.buildAnimationAssetProbe === "function"
      ? animationOverridesMain.buildAnimationAssetProbe(file)
      : null;
    return Number.isFinite(probe && probe.assetCycleMs) && probe.assetCycleMs > 0
      ? probe.assetCycleMs
      : null;
  },
};
const _mini = require("./mini")(_miniCtx);

const handleTestResult = createTestReactionHandler({
  getEnabled: () => _settingsController.get("testReactionsEnabled") === true,
  getDoNotDisturb: () => doNotDisturb,
  isPetHidden: () => petWindowRuntime.isPetEffectivelyHidden(),
  getMiniMode: () => _mini.getMiniMode(),
  getMiniTransitioning: () => _mini.getMiniTransitioning(),
  isDragging: () => petWindowRuntime.isDragLocked(),
  hasPetWindow: () => !!(win && !win.isDestroyed()),
  sendToRenderer,
});
const { enterMiniMode, exitMiniMode, enterMiniViaMenu, miniPeekIn, miniPeekOut,
        checkMiniModeSnap, cancelMiniTransition, animateWindowX, animateWindowParabola } = _mini;

// ── Free Roam — initialized here after state and mini modules ──
const _roamCtx = {
  hasActiveSessions: anySessionInProgress,
  resolveDisplayState,
  get win() { return win; },
  get dragLocked() { return petWindowRuntime.isDragLocked(); },
  // Gravity (_gravity is built below): roam holds still while the pet falls
  // and, with gravity on, walks only along the floor.
  isGravityFalling: () => _gravity.isFalling(),
  isGravityEnabled: () => _gravity.isEnabled(),
  getPetWindowBounds,
  applyPetWindowBounds,
  // #569: lets roam anchor to the keep-size frozen size when that toggle is on
  getEffectiveCurrentPixelSize,
  syncHitWin: () => syncHitWin(),
  // Issue #690 plan §4.3.10's roam protection-period release point.
  releaseReconcileProtection: () => petWindowRuntime.releaseReconcileProtection(),
  repositionSessionHud: () => repositionSessionHud(),
  repositionAnchoredSurfaces: () => repositionAnchoredFloatingSurfaces(),
  repositionBubbles: () => repositionFloatingBubbles(),
  get bubbleFollowPet() { return bubbleFollowPet; },
  get pendingPermissions() { return pendingPermissions; },
  getNearestWorkArea,
  clampToScreenVisual,
  getMiniMode: () => _mini.getMiniMode(),
  getCurrentState: () => _state.getCurrentState(),
  getUnattendedMs: () => {
    const mouseStillSince = _tick ? _tick._mouseStillSince : Date.now();
    return Date.now() - mouseStillSince;
  },
  getSleepTimeoutMs: () => getActiveTheme().timings.mouseSleepTimeout,
  isSizePreviewActive: () => petWindowRuntime.isSettingsSizePreviewActive(),
  isScreenCaptureOverlayForeground: () => _isForegroundFullscreen.getLastObservation().captureOverlay === true,
  isPetHidden: () => petWindowRuntime.isPetEffectivelyHidden(),
  isIdleActivityPlaying: () => _idleActivity.isAnimating(),
  get miniTransitioning() { return _mini.getMiniTransitioning(); },
  applyState: (state, svgOverride, opts) => _state.applyState(state, svgOverride, opts),
  setState: (state, svgOverride, opts) => _state.setState(state, svgOverride, opts),
  setRoamHeading: (headingLeft) => {
    const turned = roamHeadingLeft !== !!headingLeft;
    roamHeadingLeft = !!headingLeft;
    sendToRenderer("roam-heading", roamHeadingLeft);
    // A turn between walks keeps the "roam" state, so setState() sends no new
    // visual; re-request it when the theme has a mirrored variant to swap.
    const roamSvg = _state.getCurrentSvg();
    if (turned && _state.getCurrentState() === "roam"
      && resolveMirroredFile(getActiveTheme(), roamSvg, true) !== roamSvg) {
      sendToRenderer("state-change", "roam", roamSvg);
    }
  },
  // #640: hold still while the user types into a bubble text field (macOS)
  isImeEditingActive: () => pendingPermissions.some(
    (p) => p
      && p.bubble
      && !p.bubble.isDestroyed()
      && p.bubble.isVisible()
      && p.bubble.__clawdMacImeEditing
  ),
  hasVisiblePermissionBubbles: () => _perm.hasVisiblePermissionBubbles(),
  // #810: optional roam fence — validated async loader for
  // ~/.clawd/roam-area.json; roam reads its in-memory cache at target pick
  // time and kicks refresh() when scheduling walks (see src/roam-fence.js).
  roamFence: roamFenceLoader,
};
const _roam = require("./roam")(_roamCtx);
// Gravity: the fall reuses roam's window context. It starts from the
// `gravity` pref and follows its changes below, next to Free roam's.
const _gravity = require("./gravity")(_roamCtx, {
  enabled: _settingsController.get("gravity") === true,
  // A throw spins the drawing in the pet window.
  setRotation: (degrees) => sendToRenderer("gravity-rotation", degrees),
});
// #810: resolve the fence's initial status right away so the first roam
// round doesn't have to hold on an UNKNOWN state (get() === null) when a
// fence file exists — or confirm quickly that none does.
_roamCtx.roamFence.refresh();

// Free roam: initialize from prefs and react to toggle changes
_roam.setEnabled(_settingsController.get("freeRoam") === true);
_roam.setConstrainAxis(_settingsController.get("roamConstrainAxis") === true);
try {
  _settingsController.subscribeKey("freeRoam", (value) => {
    _roam.setEnabled(value === true);
  });
  _settingsController.subscribeKey("roamConstrainAxis", (value) => {
    _roam.setConstrainAxis(value === true);
  });
} catch (err) {
  console.warn("Clawd: freeRoam subscribeKey failed:", err && err.message);
}
try {
  _settingsController.subscribeKey("gravity", (value) => {
    _gravity.setEnabled(value === true);
  });
} catch (err) {
  console.warn("Clawd: gravity subscribeKey failed:", err && err.message);
}

// ── Idle activities — decorative state beats while no agent is active (#1252) ──
// The controller keeps the logical state at "idle" and only swaps the visual,
// so every normal event path still wins. These gates mirror Free roam's plus
// the ones that make a passive animation inappropriate (sleep, low power,
// settings previews, hidden windows).
function canPlayIdleActivity() {
  if (!win || win.isDestroyed()) return false;
  if (doNotDisturb || lowPowerIdlePaused || idlePaused || menuOpen) return false;
  if (petWindowRuntime.isDragLocked()) return false;
  if (_mini.getMiniMode() || _mini.getMiniTransitioning()) return false;
  if (anySessionInProgress()) return false;
  if (_perm.hasVisiblePermissionBubbles()) return false;
  if (petWindowRuntime.isSettingsSizePreviewActive()) return false;
  if (petWindowRuntime.isPetEffectivelyHidden()) return false;
  if (typeof win.isVisible === "function" && !win.isVisible()) return false;
  if (_state.isSettingsPreviewVisual()) return false;
  // #640: hold still while the user types into a bubble text field (macOS IME).
  if (pendingPermissions.some((entry) => entry
    && entry.bubble
    && !entry.bubble.isDestroyed()
    && entry.bubble.isVisible()
    && entry.bubble.__clawdMacImeEditing)) return false;
  // Same sleep guard as Free roam: do not start a beat that the sleep
  // sequence is about to interrupt.
  const theme = getActiveTheme();
  const sleepTimeoutMs = theme && theme.timings ? theme.timings.mouseSleepTimeout : null;
  if (Number.isFinite(sleepTimeoutMs) && _tick
    && Date.now() - _tick._mouseStillSince >= sleepTimeoutMs) return false;
  return true;
}

const _idleActivity = require("./idle-activity").createIdleActivityController({
  getTheme: () => getActiveTheme(),
  getCurrentState: () => _state.getCurrentState(),
  canPlay: canPlayIdleActivity,
  restoreIdleVisual: () => _tick.restoreIdleVisual(),
  isVisualGenerationCurrent,
  sendToRenderer,
});
_idleActivity.setEnabled(_settingsController.get("idleActivities") === true);
_idleActivity.setFrequency(_settingsController.get("idleActivityFrequency"));
try {
  _settingsController.subscribeKey("idleActivities", (value) => {
    _idleActivity.setEnabled(value === true);
  });
  _settingsController.subscribeKey("idleActivityFrequency", (value) => {
    _idleActivity.setFrequency(value);
  });
} catch (err) {
  console.warn("Clawd: idleActivity subscribeKey failed:", err && err.message);
}

// Convenience getters for mini state (used throughout main.js)
Object.defineProperties(this || {}, {}); // no-op placeholder
// Mini state is accessed via _mini getters in ctx objects below

// ── Theme switching ──
//
// The settings controller calls themeRuntime.activateTheme through lazy
// injected deps. main.js remains the composition root; theme-runtime owns the
// active theme source and the cleanup/refresh/reload protocol.

// ── Auto-install VS Code / Cursor terminal-focus extension ──
const EXT_ID = "clawd.clawd-terminal-focus";
const EXT_VERSION = "0.1.1";
const EXT_DIR_NAME = `${EXT_ID}-${EXT_VERSION}`;

function installTerminalFocusExtension() {
  const os = require("os");
  const home = os.homedir();

  // Extension source — in dev: ../extensions/vscode/, in packaged: app.asar.unpacked/
  let extSrc = path.join(__dirname, "..", "extensions", "vscode");
  extSrc = extSrc.replace("app.asar" + path.sep, "app.asar.unpacked" + path.sep);

  if (!fs.existsSync(extSrc)) {
    console.log("Clawd: terminal-focus extension source not found, skipping auto-install");
    return;
  }

  const targets = [
    path.join(home, ".vscode", "extensions"),
    path.join(home, ".cursor", "extensions"),
  ];

  const filesToCopy = ["package.json", "extension.js"];
  let installed = 0;

  for (const extRoot of targets) {
    if (!fs.existsSync(extRoot)) continue; // editor not installed
    const dest = path.join(extRoot, EXT_DIR_NAME);
    // Skip if already installed (check package.json exists)
    if (fs.existsSync(path.join(dest, "package.json"))) continue;
    try {
      fs.mkdirSync(dest, { recursive: true });
      for (const file of filesToCopy) {
        fs.copyFileSync(path.join(extSrc, file), path.join(dest, file));
      }
      installed++;
      console.log(`Clawd: installed terminal-focus extension to ${dest}`);
    } catch (err) {
      console.warn(`Clawd: failed to install extension to ${dest}:`, err.message);
    }
  }
  if (installed > 0) {
    console.log(`Clawd: terminal-focus extension installed to ${installed} editor(s). Restart VS Code/Cursor to activate.`);
  }
}

// ── Single instance lock ──
app.on("open-url", (event, url) => {
  event.preventDefault();
  codexPetMain.enqueueImportUrl(url);
});

const gotTheLock = _launchedByAutoStart
  ? app.requestSingleInstanceLock({ autoStart: true })
  : app.requestSingleInstanceLock();
if (!gotTheLock) {
  if (process.argv.includes(REGISTER_PROTOCOL_DEV_ARG)) {
    const protocolRegistered = codexPetMain.registerProtocolClient();
    console.log(`Clawd: clawd:// dev protocol registration ${protocolRegistered ? "succeeded" : "failed"}`);
  }
  // Another instance is already running — quit silently
  app.quit();
} else {
  // Only the winning instance may publish the startup gate. A losing instance
  // can have a stale/default prefs snapshot and must never become the final
  // writer after the active instance has disabled Codex.
  // A future-version, recovered, or partially malformed snapshot is not
  // authoritative enough to publish an enabled external gate. The evaluator
  // latches that decision for this process; only a clean restart can reopen it.
  const startupGateSnapshot = (
    _initialPrefsLoad.locked === true
    || _initialPrefsLoad.recovered === true
    || _initialPrefsLoad.codexAutoStartAuthoritative === false
  ) ? null : _initialPrefsLoad.snapshot;
  _syncCodexAutoStartGate(startupGateSnapshot, "startup");
  app.on("second-instance", (_event, commandLine, _workingDirectory, additionalData) => {
    if (!additionalData || additionalData.autoStart !== true) {
      if (petWindowRuntime.isPetEffectivelyHidden()) {
        meetingMode.noteUserOverride("pet-shown");
        prepManualPetVisibility();
        petWindowRuntime.setPetHidden(false);
      } else {
        if (win && !win.isDestroyed()) {
          win.showInactive();
          keepOutOfTaskbar(win);
        }
        if (hitWin && !hitWin.isDestroyed()) {
          hitWin.showInactive();
          keepOutOfTaskbar(hitWin);
        }
        // #525: relaunching while the pet is nominally visible is a "where is my
        // pet?" signal — showInactive() alone cannot clear a DWM cloak, so run
        // the cloak recovery path too.
        petWindowRuntime.recoverIfCloaked();
      }
    }
    if (shouldOpenSettingsWindowFromArgv(commandLine)) {
      settingsWindowRuntime.openWhenReady();
    }
    codexPetMain.enqueueImportUrlsFromArgv(commandLine);
    reapplyMacVisibility();
  });

  // macOS: hide dock icon early if user previously disabled it
  if (isMac && app.dock) {
    if (_settingsController.get("showDock") === false) {
      app.dock.hide();
    }
  }

  // ── Codex official-hook health nudge ──
  //
  // Codex approval awareness now depends entirely on the official
  // PermissionRequest hook (the JSONL approval heuristic was removed). If that
  // hook silently failed to register — or [features].hooks=false, or it needs
  // Codex /hooks review — the user gets NO approval prompts and no fallback.
  // Nudge once, edge-triggered: notify only when the breakage KIND changes
  // (deduped via the persisted signature) and reset when healthy, so a broken
  // hook warns at most once per distinct breakage, never every launch. The
  // Windows tray balloon is the active nudge; the Agents-tab badge is the
  // always-on, cross-platform surface.
  function fireCodexHookNudge(verdict) {
    try {
      const tray = _menu && typeof _menu.getTray === "function" ? _menu.getTray() : null;
      if (process.platform === "win32") {
        const { getCodexHookNudgeKeys } = require("./codex-hook-health");
        const keys = getCodexHookNudgeKeys(verdict);
        trayBalloonOwner.show(tray, {
          iconType: "warning",
          title: t(keys.title),
          content: t(keys.body),
        });
      }
    } catch (err) {
      console.warn("Clawd: Codex hook balloon failed:", err && err.message);
    }
    console.warn(`Clawd: Codex official hook needs attention (${verdict.signature}): ${verdict.detailText || ""}`);
  }

  function maybeNudgeCodexHookHealth() {
    try {
      const { getCodexHookHealth, decideCodexHookNotification } = require("./codex-hook-health");
      const snapshot = _settingsController.getSnapshot();
      const verdict = getCodexHookHealth({ prefs: snapshot });
      const prevSignature = _settingsController.get("codexHookHealthLastNotified") || "";
      const decision = decideCodexHookNotification(verdict, prevSignature, {
        codexEnabled: _runtimeAgentGate.isAgentEnabled("codex"),
        notifyEnabled: _settingsController.get("codexHookHealthNotifyEnabled") !== false,
      });
      if (decision.nextSignature !== prevSignature) {
        _settingsController.applyUpdate("codexHookHealthLastNotified", decision.nextSignature);
      }
      if (decision.shouldNotify) fireCodexHookNudge(verdict);
    } catch (err) {
      console.warn("Clawd: Codex hook health nudge failed:", err && err.message);
    }
  }

  function notifyPrefsAuthorityFailure() {
    const readFailure = _settingsController.hasReadFailure();
    if (!readFailure && !_initialPrefsRecovered) return false;
    const title = translate(_initialPrefsRecoveryBackupFailed
      ? "prefsRecoveryBackupFailedNudgeTitle"
      : (readFailure ? "prefsReadFailureNudgeTitle" : "prefsRecoveredNudgeTitle"));
    const body = translate(_initialPrefsRecoveryBackupFailed
      ? "prefsRecoveryBackupFailedNudgeBody"
      : (readFailure ? "prefsReadFailureNudgeBody" : "prefsRecoveredNudgeBody"));
    const onClick = () => settingsWindowRuntime.open();
    try {
      const tray = _menu && typeof _menu.getTray === "function" ? _menu.getTray() : null;
      if (process.platform === "win32" && trayBalloonOwner.show(tray, {
        iconType: "warning",
        title,
        content: body,
        onClick,
      })) {
        return true;
      }
      if (Notification && typeof Notification.isSupported === "function" && Notification.isSupported()) {
        const notification = new Notification({ title, body });
        notification.once("click", onClick);
        notification.show();
        return true;
      }
    } catch (err) {
      console.warn("Clawd: preferences authority nudge failed:", err && err.message);
    }
    console.warn(`Clawd: ${body}`);
    return false;
  }

  app.whenReady().then(async () => {
    // Linux X11: Electron's getCursorScreenPoint() freezes once the cursor
    // leaves our windows; replace it with a live xcb_query_pointer for every
    // caller. Same backend check as linux-x11-input-hint. The screen module is
    // only usable after ready.
    require("./linux-x11-cursor").installLinuxX11CursorFallback(screen, {
      isLinuxX11: isLinux && app.commandLine.getSwitchValue("ozone-platform") === "x11",
      displayName: app.commandLine.getSwitchValue("display"),
      onError: (err) => console.warn("Clawd: linux-x11-cursor failed:", err && err.message),
    });

    // Older macOS and development builds retain the padded runtime icon from
    // #416. Packaged Tahoe+ leaves the Dock untouched so macOS can apply the
    // user's Default/Dark/Clear/Tinted treatment to the bundle icon (#941).
    const installRuntimeDockIcon = resolveRuntimeDockIconPolicy({
      platform: process.platform,
      isPackaged: app.isPackaged === true,
      getSystemVersion: () => process.getSystemVersion(),
    });
    installStartupDockIcon({
      dock: app.dock,
      showDock: _settingsController.get("showDock") !== false,
      dockIconPath: path.join(__dirname, "..", "assets", "dock-icon.png"),
      installRuntimeIcon: installRuntimeDockIcon,
    });

    const protocolRegistered = codexPetMain.registerProtocolClient();
    if (process.argv.includes(REGISTER_PROTOCOL_DEV_ARG)) {
      console.log(`Clawd: clawd:// dev protocol registration ${protocolRegistered ? "succeeded" : "failed"}`);
      app.quit();
      return;
    }

    // Import system-backed settings (openAtLogin) into prefs on first run.
    // Must run before createWindow() so the first menu draw sees the
    // hydrated value rather than the schema default.
    hydrateSystemBackedSettings();
    // First-run only: seed UI language from the device locale, before createWindow
    // so the very first menu/tray render is already in the user's language.
    hydrateFreshInstallLanguage();
    // Remote SSH installation identity is intentionally lazy. Loading it uses
    // macOS Keychain through safeStorage, so ordinary Clawd startup must not
    // request credential access when no Remote SSH action is being performed.
    // Explicit Remote SSH status/actions and connect-on-launch profiles load it
    // through the single-flight provider injected into remote-ssh-ipc above.
    permDebugLog = path.join(app.getPath("userData"), "permission-debug.log");
    updateDebugLog = path.join(app.getPath("userData"), "update-debug.log");
    sessionDebugLog = path.join(app.getPath("userData"), "session-debug.log");
    focusDebugLog = path.join(app.getPath("userData"), "focus-debug.log");
    const { createWindowsProcessChainShadowLogger } = require("./windows-process-chain-shadow-log");
    recordWindowsProcessChainShadow = createWindowsProcessChainShadowLogger({
      filePath: path.join(app.getPath("userData"), "windows-process-chain-shadow.log"),
    });
    const telegramMigrationInit = initTelegramMigrationController().catch((err) => {
      console.warn("Clawd: migration controller init failed:", err && err.message);
      return null;
    });
    try { syncDiscordPresence("startup"); }
    catch (err) { console.warn("Clawd: discord presence startup failed:", err && err.message); }
    queueFeishuApprovalSync("startup");
    startCompanionPets();
    createWindow();
    try { recapRuntime.start(); }
    catch (err) { console.warn("Clawd: local recap startup failed:", err && err.code ? err.code : "storage-error"); }
    companionPets.sync();
    petActivity.sync();
    // nativeTheme reads are only used to pick an appearance, so subscribing
    // after the pet window exists keeps startup free of extra reloads. The
    // first did-finish-load repeats the resolution once because the value
    // read before app.whenReady is not guaranteed on every platform.
    systemThemeAppearanceHandler = () => { themeRuntime.syncActiveThemeAppearance(); companionPets?.scheduleSync(); };
    nativeTheme.on("updated", systemThemeAppearanceHandler);
    if (win && !win.isDestroyed()) {
      win.webContents.once("did-finish-load", () => themeRuntime.syncActiveThemeAppearance());
    }
    // Reconcile local quota bindings from opaque credential metadata only.
    // Kimi remains manual-only, and DeepSeek waits for its first scheduled
    // poll before decrypting the key or making a balance request.
    void _kimiQuotaRuntime.initialize().catch((err) => {
      console.warn("Clawd: Kimi quota startup reconciliation failed:", err && err.message);
    });
    void _deepseekBalanceRuntime.initialize().catch(() => {
      console.warn("Clawd: DeepSeek balance startup reconciliation failed");
    });
    powerMonitor.on("suspend", () => _deepseekBalanceRuntime.suspend());
    powerMonitor.on("resume", () => _deepseekBalanceRuntime.resume());
    notifyPrefsAuthorityFailure();
    if (feishuApprovalMigrationNudge) {
      void feishuApprovalMigrationNudge.sync({ allowNotify: true });
    }
    void telegramMigrationInit.then((controller) => {
      if (!controller || !telegramMigrationNudge) return;
      return telegramMigrationNudge.sync({ allowNotify: true });
    }).catch((err) => {
      console.warn("Clawd: Telegram migration startup nudge failed:", err && err.message);
    });
    holidayAccessoryRuntime.start();
    // WSL agent detection is NOT started here: scanning runs a command inside
    // every installed distro, which boots each stopped VM — too aggressive for
    // app launch. The first Settings→Agents visit triggers the scan instead
    // (see fetchAgentInstallationHints in settings-ui-core.js).
    systemWakeRecovery = createSystemWakeRecovery({
      powerMonitor,
      ipcMain,
      sendToRenderer,
      onRecovered: () => {
        setLowPowerIdlePaused(false);
        // The main mirror can already be false while the renderer still owns a
        // paused SVG. Always resend the latest cursor position after receipt.
        setForceEyeResend(true);
      },
      log: sessionLog,
      onError: (err) => safeConsoleError(
        "Clawd: system wake recovery failed:",
        err && err.message ? err.message : err
      ),
    });
    systemWakeRecovery.start();
    // #525: sleep/wake and lock/unlock are prime DWM-cloak moments. Hang the
    // cloak recovery directly on powerMonitor rather than onRecovered above:
    // onRecovered only fires after a renderer round-trip and is skipped on
    // timeout (system-wake-recovery.js finishWithTimeout), while un-cloaking is
    // a main-process concern that must not depend on renderer health. The two
    // paths coexist; recoverIfCloaked() is a no-op when nothing is cloaked.
    // #1382: timers may not advance while the machine sleeps.
    powerMonitor.on("resume", () => meetingMode.checkExpiry());
    powerMonitor.on("unlock-screen", () => meetingMode.checkExpiry());
    if (isWin) {
      powerMonitor.on("resume", () => petWindowRuntime.recoverIfCloaked());
      powerMonitor.on("unlock-screen", () => petWindowRuntime.recoverIfCloaked());
    }
    // macOS: bridge the OS app-hidden state (⌘H / Dock right-click → 隐藏) to the
    // pet. Pet windows are setCanHide:NO, so the OS marks the app hidden but the
    // windows refuse to vanish, and an inactive-app Dock Hide fires no
    // did-resign-active — so we poll app.isHidden() and drive setPetHidden(). (#416)
    if (isMac) {
      macHideController = createMacHideController({
        isMac,
        app,
        getShowDock: () => showDock,
        beforeManualShow: () => meetingMode.noteUserOverride("pet-shown"),
        isPetHidden: () => petWindowRuntime.isPetHidden(),
        setPetHidden: (hidden) => petWindowRuntime.setPetHidden(hidden),
      });
      macHideController.start();
      app.on("activate", () => { if (macHideController) macHideController.onActivate(); });
    }
    if (shouldOpenSettingsWindowFromArgv(process.argv)) {
      settingsWindowRuntime.open();
    }
    // First-run onboarding: anyone who has never seen the tutorial gets it once.
    // `tutorialSeen` is persisted but deliberately NOT migration-backfilled, so
    // existing users who update also see it once on their next launch, then the
    // flag flips to true forever (any dismissal counts). See prefs.js SCHEMA.
    try {
      if (!_settingsController.get("tutorialSeen")) _tutorial.open();
    } catch (err) {
      console.warn("Clawd: failed to open first-run tutorial:", err && err.message);
    }
    // Start the focus helper once the startup windows have launched their
    // renderers; see start-after-pending-loads.js.
    startAfterPendingLoads(electronWebContents.getAllWebContents(), initFocusHelper, {
      fallbackMs: FOCUS_HELPER_START_FALLBACK_MS,
      isQuitting: () => isQuitting,
      onError: (err) => focusLog(`focus helper start failed error=${err && err.message}`),
    });
    codexPetMain.enqueueImportUrlsFromArgv(process.argv);
    codexPetMain.flushPendingImportUrls().catch((err) => {
      console.warn("Clawd: Codex Pet import queue failed:", err && err.message);
    });

    // Register persistent global shortcuts from the validated prefs snapshot.
    shortcutRuntime.registerPersistentShortcutsFromSettings();
    quotaAlertsRuntime.start();

    // Construct log monitors. We always instantiate them so toggling the
    // agent on/off later can call start()/stop() without paying the require
    // cost at click time. Whether we call .start() right now depends on the
    // agent-gate snapshot — a user who disabled Codex at last shutdown
    // shouldn't see its file watcher spin up on the next launch.
    agentRuntime.startCodexLogMonitor();
    if (_runtimeAgentGate.isAgentEnabled("kiro-desktop") && _runtimeAgentGate.isAgentIntegrationInstalled("kiro-desktop")) {
      agentRuntime.startMonitorForAgent("kiro-desktop", { integrationInstalled: true });
    }

    // Auto-install VS Code/Cursor terminal-focus extension
    try { installTerminalFocusExtension(); } catch (err) {
      console.warn("Clawd: failed to auto-install terminal-focus extension:", err.message);
    }

    // Auto-updater: setup event handlers (user triggers check via tray menu)
    setupAutoUpdater();
    // #329: reconcile any stale pending-update entry (e.g. user installed
    // out-of-band on macOS) and start the background scheduler. Both are
    // safe in dev mode — reconcile is a no-op when nothing is pending,
    // and startUpdateScheduler() short-circuits on !app.isPackaged.
    try { reconcilePendingOnStartup(); } catch (err) { updateLog(`reconcile failed: ${err && err.message}`); }
    try { startUpdateScheduler(); } catch (err) { updateLog(`scheduler start failed: ${err && err.message}`); }

    // Deferred so any startup Codex hook sync has settled before we read the
    // on-disk hook state; unref'd so it never blocks a fast quit. The startup
    // sync now waits on an async Node lookup, so give it a bounded wait.
    const codexHookNudgeTimer = setTimeout(() => {
      const startupSyncCap = new Promise((resolve) => {
        const cap = setTimeout(resolve, 15_000);
        if (cap && typeof cap.unref === "function") cap.unref();
      });
      void Promise.race([_server.whenStartupIntegrationsSynced(), startupSyncCap]).then(() => {
        if (!isQuitting) maybeNudgeCodexHookHealth();
      });
    }, 4000);
    if (codexHookNudgeTimer && typeof codexHookNudgeTimer.unref === "function") codexHookNudgeTimer.unref();
  });

  app.on("before-quit", (event) => {
    quotaNotificationIpc.dispose();
    petActivity?.dispose();
    companionPets?.dispose();
    isQuitting = true;
    // A stranded-drag fallback must not finish a gesture on a closing app.
    if (strandedDragFinishTimer) {
      clearTimeout(strandedDragFinishTimer);
      strandedDragFinishTimer = null;
    }
    if (!appQuitDrainReady) {
      event.preventDefault();
      if (!appQuitDrainStarted) {
        appQuitDrainStarted = true;
        void drainRemoteSshAndFeishuBeforeQuit()
          .finally(() => {
            appQuitDrainReady = true;
            app.quit();
          });
      }
    }
    if (quitCleanupStarted) return;
    quitCleanupStarted = true;
    quotaAlertsRuntime?.dispose();
    quotaNotifications.dispose();
    // Cancel any live official-theme download and drop this round's `.part`.
    if (officialThemeMain) {
      try { officialThemeMain.cancelInstall(); } catch {}
    }
    trayBalloonOwner.dispose();
    holidayAccessoryRuntime.dispose();
    if (systemWakeRecovery) systemWakeRecovery.dispose();
    // #525: release the IVirtualDesktopManager COM ref and pay back our own
    // CoInitializeEx count (see win-cloak-recovery.js dispose()).
    _cloakInspector.dispose();
    try { stopUpdateScheduler(); } catch {}
    releasePowerSaveBlocker();
    flushRuntimeStateToPrefs();
    globalShortcut.unregisterAll();
    void settingsSizePreviewSession.cleanup();
    permissionAutomationConfirmationRuntime.dispose();
    roamFencePickerRuntime.dispose();
    if (_telegramMigrationController
      && typeof _telegramMigrationController.dispose === "function") {
      void _telegramMigrationController.dispose();
    }
    if (discordPresenceBridge) discordPresenceBridge.stop();
    stopFeishuApprovalClient();
    if (_codexRemoteFallbackNotice) _codexRemoteFallbackNotice.dispose();
    claudeTurnAskReminder.dispose();
    _perm.cleanup();
    // Must precede _server.cleanup(): once the hook port is gone, a SessionStart
    // hook that finds no marker would cold start Clawd into the installer that
    // electron-updater is about to run on quit.
    try { markWindowsInstallOnQuit(); } catch (err) {
      updateLog(`Could not mark the Windows install on quit: ${err && err.message}`);
    }
    _server.cleanup();
    if (_lanWss) _lanWss.cleanup();
    _updateBubble.cleanup();
    if (displayedVisualProjection) displayedVisualProjection.dispose();
    try { recapRuntime.dispose(); } catch {}
    _state.cleanup();
    _tick.cleanup();
    _mini.cleanup();
    if (macHideController) macHideController.stop();
    _sessionHud.cleanup();
    agentRuntime.cleanup();
    topmostRuntime.cleanup();
    themeRuntime.cleanup();
    if (systemThemeAppearanceHandler) {
      nativeTheme.removeListener("updated", systemThemeAppearanceHandler);
      systemThemeAppearanceHandler = null;
    }
    _focus.cleanup();
    if (animationOverridesMain) animationOverridesMain.cleanup();
    try { _remoteSshIpc.dispose(); } catch {}
    if (!_remoteSshRuntime || typeof _remoteSshRuntime.shutdown !== "function") {
      try { _remoteSshRuntime.cleanup(); } catch {}
    }
    _hitWindowActivationRuntime.controller.dispose();
    if (hitWin && !hitWin.isDestroyed()) hitWin.destroy();
  });

  app.on("window-all-closed", () => {
    if (!isQuitting) return;
    app.quit();
  });
}
