"use strict";

const {
  getPetTintIdForTheme,
  resolvePetTintPayload,
  resolvePetOutfitPayload,
  getPetMouthAccessoryIdForTheme,
  buildPetAccessorySlotsCandidate,
} = require("./pet-customization-catalog");
const {
  getEffectivePetAccessoryIdForTheme,
} = require("./holiday-accessory");
const {
  commitPetAccessorySlotsCandidate,
  describeGeometrySync,
  setPetAccessoryFloatingSurfaceRepositioner,
  repositionPetAccessoryFloatingSurfaces,
} = require("./pet-accessory-state");

const MENU_AFFECTING_KEYS = new Set([
  "lang",
  "soundMuted",
  "bubbleFollowPet",
  "hideBubbles",
  "bubblesOnlyMode",
  "permissionBubblesEnabled",
  "permissionAutomationMode",
  "notificationBubbleAutoCloseSeconds",
  "permissionBubbleAutoCloseSeconds",
  "updateBubbleAutoCloseSeconds",
  "manageClaudeHooksAutomatically",
  "autoStartWithClaude",
  "openAtLogin",
  "showTray",
  "showDock",
  "theme",
  "size",
  "sessionAliases",
  "disableMiniMode",
]);

const BUBBLE_PLACEMENT_KEYS = new Set([
  "bubbleFollowPet",
  "bubbleFollowPreference",
  "bubbleFixedCorner",
]);

function requiredDependency(value, name) {
  if (!value) throw new Error(`createSettingsEffectRouter requires ${name}`);
  return value;
}

function noop() {}

function warn(logWarn, message, err) {
  try {
    logWarn(message, err && err.message);
  } catch {}
}

function safeCall(logWarn, message, fn, ...args) {
  if (typeof fn !== "function") return undefined;
  try {
    return fn(...args);
  } catch (err) {
    warn(logWarn, message, err);
    return undefined;
  }
}

function createSettingsEffectRouter(options = {}) {
  const settingsController = requiredDependency(options.settingsController, "settingsController");
  const BrowserWindow = options.BrowserWindow || { getAllWindows: () => [] };
  const logWarn = options.logWarn || console.warn;
  const updateMirrors = options.updateMirrors || noop;
  const createTray = options.createTray || noop;
  const destroyTray = options.destroyTray || noop;
  const applyDockVisibility = options.applyDockVisibility || noop;
  const sendToRenderer = options.sendToRenderer || noop;
  const sendDashboardI18n = options.sendDashboardI18n || noop;
  const sendSessionHudI18n = options.sendSessionHudI18n || noop;
  const syncWindowTitles = options.syncWindowTitles || noop;
  const emitSessionSnapshot = options.emitSessionSnapshot || noop;
  const cleanStaleSessions = options.cleanStaleSessions || noop;
  const refreshPendingAttention = options.refreshPendingAttention || noop;
  const syncPermissionShortcuts = options.syncPermissionShortcuts || noop;
  const dismissInteractivePermissionBubbles = options.dismissInteractivePermissionBubbles || noop;
  const clearCodexNotifyBubbles = options.clearCodexNotifyBubbles || noop;
  const clearCodexRemoteFallbackNotices = options.clearCodexRemoteFallbackNotices || noop;
  const clearCodexUserInputBubbles = options.clearCodexUserInputBubbles || noop;
  const clearClaudeTurnAskBubbles = options.clearClaudeTurnAskBubbles || noop;
  const clearDshUserInputBubbles = options.clearDshUserInputBubbles || noop;
  const clearKiroDesktopReminderCards = options.clearKiroDesktopReminderCards || noop;
  const resyncKiroDesktopReminderCards = options.resyncKiroDesktopReminderCards || noop;
  const clearKimiNotifyBubbles = options.clearKimiNotifyBubbles || noop;
  const refreshPassiveNotifyAutoClose = options.refreshPassiveNotifyAutoClose || noop;
  const refreshPermissionAutoCloseForPolicy = options.refreshPermissionAutoCloseForPolicy || noop;
  const hideUpdateBubbleForPolicy = options.hideUpdateBubbleForPolicy || noop;
  const refreshUpdateBubbleAutoClose = options.refreshUpdateBubbleAutoClose || noop;
  const repositionFloatingBubbles = options.repositionFloatingBubbles || noop;
  const applyTextScale = options.applyTextScale || noop;
  const syncSessionHudVisibility = options.syncSessionHudVisibility || noop;
  const handleSessionHudPinnedChanged = options.handleSessionHudPinnedChanged || noop;
  const reclampPetAfterEdgePinningChange = options.reclampPetAfterEdgePinningChange || noop;
  const applyEyeTrackingEnabledChange = options.applyEyeTrackingEnabledChange || noop;
  const exitMiniMode = options.exitMiniMode || noop;
  const getMiniMode = options.getMiniMode || (() => false);
  const getActiveTheme = options.getActiveTheme || (() => null);
  const syncActiveThemeAppearance = options.syncActiveThemeAppearance || noop;
  const syncHitWin = options.syncHitWin || noop;
  const refreshIdleVisual = options.refreshIdleVisual || noop;
  const refreshDisplayedVisual = options.refreshDisplayedVisual || noop;
  const refreshPetPresentation = options.refreshPetPresentation || noop;
  const rebuildAllMenus = options.rebuildAllMenus || noop;
  const reconcilePowerSaveBlocker = options.reconcilePowerSaveBlocker || noop;
  const disableMobilePermissionObservation = options.disableMobilePermissionObservation || noop;
  const enqueueMobilePreviewReconcile = options.enqueueMobilePreviewReconcile || noop;
  const setRecapEnabled = options.setRecapEnabled || noop;
  const now = options.now || (() => new Date());

  setPetAccessoryFloatingSurfaceRepositioner(repositionFloatingBubbles);

  let started = false;
  let unsubscribeSettings = null;
  let unsubscribeShortcuts = null;
  let lastTogglePetShortcut = ((settingsController.getSnapshot().shortcuts) || {}).togglePet || null;

  function applyAccessoryCandidate(activeTheme, snapshot) {
    const themeId = activeTheme && activeTheme._id;
    const headId = getEffectivePetAccessoryIdForTheme({
      petAccessory: snapshot.petAccessory,
      holidayAccessoryEnabled: snapshot.holidayAccessoryEnabled,
      themeId,
      date: now(),
    });
    const mouthId = getPetMouthAccessoryIdForTheme(snapshot.petMouthAccessory, themeId);
    const candidate = buildPetAccessorySlotsCandidate({ headId, mouthId }, activeTheme);
    try {
      if (sendToRenderer("pet-accessory-slots-change", candidate) === false) {
        throw new Error("renderer unavailable");
      }
    } catch (err) {
      warn(logWarn, "Clawd: accessory renderer delivery failed:", err);
      return false;
    }

    commitPetAccessorySlotsCandidate(candidate);
    try {
      const geometry = describeGeometrySync(syncHitWin());
      if (!geometry.applied) {
        // Deferred is not a failure: the payload is already canonical, so the
        // next sync (drag release, window show, next move) picks up the new
        // envelope on its own. Warning here would fire every time the user
        // changes a hat while holding the pet.
        if (geometry.deferred) return true;
        throw new Error("native hit geometry was not applied");
      }
      repositionPetAccessoryFloatingSurfaces();
      return true;
    } catch (err) {
      warn(logWarn, "Clawd: accessory geometry apply failed:", err);
      return false;
    }
  }

  function handleSettingsChange({ changes } = {}) {
    if (!changes || typeof changes !== "object") return;

    // 1. Update mirror caches first so any side-effect handler reads fresh values.
    updateMirrors(changes);

    if ("showTray" in changes) {
      safeCall(
        logWarn,
        "Clawd: tray toggle failed:",
        changes.showTray ? createTray : destroyTray
      );
    }
    if ("showDock" in changes) {
      safeCall(logWarn, "Clawd: applyDockVisibility failed:", applyDockVisibility);
    }
    if ("lowPowerIdleMode" in changes) {
      sendToRenderer("low-power-idle-mode-change", changes.lowPowerIdleMode);
      // The renderer owns the media-channel substitution, but main must own
      // the request generation and settlement. Re-request only after the mode
      // IPC so the next state-change resolves against the new low-power flag.
      safeCall(logWarn, "Clawd: low-power visual refresh failed:", refreshDisplayedVisual);
      // If the HUD/ring were already hidden when low-power mode was enabled,
      // no visibility transition would otherwise schedule their delayed
      // destruction. Re-sync after mirrors update so hidden windows are
      // reclaimed under the new policy.
      safeCall(
        logWarn,
        "Clawd: low-power Session HUD sync failed:",
        syncSessionHudVisibility
      );
    }
    if ("deepSleepAnimationOnAc" in changes) {
      // The renderer owns the power reading and the pause policy. When its
      // decision changes the asset (Cloudling's static sleep image), it asks
      // main to re-send the current state through low-power-visual-refresh.
      sendToRenderer("deep-sleep-animation-on-ac-change", changes.deepSleepAnimationOnAc === true);
    }
    if ("petOutfit" in changes) {
      sendToRenderer("pet-outfit-change", resolvePetOutfitPayload(changes.petOutfit, getActiveTheme()));
    }
    if ("petTint" in changes) {
      const activeTheme = getActiveTheme();
      const tintId = getPetTintIdForTheme(changes.petTint, activeTheme && activeTheme._id);
      sendToRenderer("pet-tint-change", resolvePetTintPayload(tintId, activeTheme));
    }
    if ("themeAppearance" in changes) {
      // Prefs are already committed here, so the runtime reads the new value
      // itself; no appearance argument needs to be threaded through commands.
      safeCall(logWarn, "Clawd: theme appearance sync failed:", syncActiveThemeAppearance);
    }
    if (
      "petAccessory" in changes
      || "petMouthAccessory" in changes
      || "holidayAccessoryEnabled" in changes
    ) {
      const activeTheme = getActiveTheme();
      const snapshot = settingsController.getSnapshot();
      applyAccessoryCandidate(activeTheme, snapshot);
    }
    if ("keepAwakeWhileWorking" in changes) {
      safeCall(logWarn, "Clawd: reconcilePowerSaveBlocker failed:", reconcilePowerSaveBlocker);
    }
    if ("recapEnabled" in changes) {
      safeCall(logWarn, "Clawd: recap recording toggle failed:", setRecapEnabled, changes.recapEnabled);
    }
    if ("lang" in changes) {
      safeCall(logWarn, "Clawd: dashboard lang broadcast failed:", sendDashboardI18n);
      safeCall(logWarn, "Clawd: session HUD lang broadcast failed:", sendSessionHudI18n);
      safeCall(logWarn, "Clawd: window title sync failed:", syncWindowTitles);
    }
    // Localized display labels live in snapshots. Refresh after mirrors and
    // dictionaries, also coalescing a simultaneous alias change into one send.
    // Claude profile labels come from agents["claude-code"].configDirs.
    if ("lang" in changes || "sessionAliases" in changes || "agents" in changes) {
      safeCall(
        logWarn,
        "Clawd: session title snapshot broadcast failed:",
        emitSessionSnapshot,
        { force: true }
      );
    }
    if ("permissionAutomationMode" in changes) {
      safeCall(
        logWarn,
        "Clawd: session automation effective-mode snapshot refresh failed:",
        emitSessionSnapshot,
        { force: true }
      );
    }
    if ("mobilePreviewEnabled" in changes || "mobilePermissionPreviewEnabled" in changes) {
      const snapshot = settingsController.getSnapshot();
      const effectivePermissionPreview = snapshot.mobilePreviewEnabled === true
        && snapshot.mobilePermissionPreviewEnabled === true;
      // Consent withdrawal is synchronous; network teardown may be queued but
      // the canonical disclosure projection must disappear immediately.
      if (!effectivePermissionPreview) {
        safeCall(
          logWarn,
          "Clawd: disable mobile permission observation failed:",
          disableMobilePermissionObservation
        );
      }
      safeCall(
        logWarn,
        "Clawd: enqueue mobile preview reconciliation failed:",
        enqueueMobilePreviewReconcile,
        snapshot
      );
    }

    // 2. Reactive side effects.
    if ("agents" in changes) {
      safeCall(logWarn, "Clawd: pending attention refresh failed:", refreshPendingAttention);
    }
    const suppressKiroReminders = changes.notificationBubbleAutoCloseSeconds === 0
      || changes.hideBubbles === true
      || changes.permissionBubblesEnabled === false;
    if (suppressKiroReminders) {
      safeCall(logWarn, "Clawd: clear Kiro reminders failed:", clearKiroDesktopReminderCards, "settings-policy-disabled");
    }
    const resumeKiroReminders = changes.notificationBubbleAutoCloseSeconds > 0
      || changes.hideBubbles === false
      || changes.permissionBubblesEnabled === true
      || changes.agents?.["kiro-desktop"]?.permissionsEnabled === true;
    if (!suppressKiroReminders && resumeKiroReminders) {
      safeCall(logWarn, "Clawd: resync Kiro reminders failed:", resyncKiroDesktopReminderCards);
    }
    if ("hideBubbles" in changes || "permissionBubblesEnabled" in changes) {
      safeCall(logWarn, "Clawd: syncPermissionShortcuts failed:", syncPermissionShortcuts);
    }
    if (
      ("permissionBubblesEnabled" in changes && changes.permissionBubblesEnabled === false) ||
      ("hideBubbles" in changes && changes.hideBubbles === true)
    ) {
      safeCall(
        logWarn,
        "Clawd: dismiss interactive bubbles failed:",
        dismissInteractivePermissionBubbles
      );
    }
    if (
      ("notificationBubbleAutoCloseSeconds" in changes && changes.notificationBubbleAutoCloseSeconds === 0) ||
      ("hideBubbles" in changes && changes.hideBubbles === true)
    ) {
      try {
        clearCodexNotifyBubbles(undefined, "settings-policy-disabled");
        clearCodexUserInputBubbles(undefined, undefined, "settings-policy-disabled");
        clearClaudeTurnAskBubbles(undefined, "settings-policy-disabled");
        clearDshUserInputBubbles(undefined, "settings-policy-disabled");
        clearKimiNotifyBubbles(undefined, "settings-policy-disabled");
      } catch (err) {
        warn(logWarn, "Clawd: clear notification bubbles failed:", err);
      }
    } else if (
      "notificationBubbleAutoCloseSeconds" in changes &&
      changes.notificationBubbleAutoCloseSeconds > 0
    ) {
      safeCall(
        logWarn,
        "Clawd: refresh notification bubble timers failed:",
        refreshPassiveNotifyAutoClose
      );
    }
    // A remote Codex fallback notice is owned by the notification channel but
    // also disappears with the Codex bubble gate. Clear both queued and shown
    // notices so a later re-enable cannot resurrect a stale one.
    if (
      (("permissionBubblesEnabled" in changes) && changes.permissionBubblesEnabled === false) ||
      (("hideBubbles" in changes) && changes.hideBubbles === true) ||
      (("notificationBubbleAutoCloseSeconds" in changes) && changes.notificationBubbleAutoCloseSeconds === 0)
    ) {
      safeCall(
        logWarn,
        "Clawd: clear Codex remote fallback notices failed:",
        clearCodexRemoteFallbackNotices,
        "settings-policy-disabled"
      );
    }
    if (
      ("updateBubbleAutoCloseSeconds" in changes && changes.updateBubbleAutoCloseSeconds === 0) ||
      ("hideBubbles" in changes && changes.hideBubbles === true)
    ) {
      safeCall(logWarn, "Clawd: hide update bubble failed:", hideUpdateBubbleForPolicy);
    } else if (
      "updateBubbleAutoCloseSeconds" in changes &&
      changes.updateBubbleAutoCloseSeconds > 0
    ) {
      safeCall(
        logWarn,
        "Clawd: refresh update bubble timer failed:",
        refreshUpdateBubbleAutoClose
      );
    }
    // Permission autoclose: any change (including 0 = disable) needs to be
    // pushed into pending entries so they re-arm or clear timers.
    if ("permissionBubbleAutoCloseSeconds" in changes) {
      safeCall(
        logWarn,
        "Clawd: refresh permission bubble timer failed:",
        refreshPermissionAutoCloseForPolicy
      );
    }
    if (Object.keys(changes).some((key) => BUBBLE_PLACEMENT_KEYS.has(key))) {
      safeCall(logWarn, "Clawd: repositionFloatingBubbles failed:", repositionFloatingBubbles);
    }
    if ("textScale" in changes || "textScaleByDisplay" in changes) {
      // applyTextScale owns the whole cascade: per-display zoom on live text
      // windows, fixed-width window resize, and bubble/HUD repositioning.
      safeCall(logWarn, "Clawd: applyTextScale failed:", applyTextScale);
    }
    if ("sessionHudPinned" in changes) {
      // Pinned transitions are handled inside session-hud.js so the visible
      // state can be inspected BEFORE the new mirror takes effect during a
      // generic sync. handlePinnedChanged internally calls syncSessionHud,
      // which triggers reposition via the reserved-offset callback — no
      // need to call repositionFloatingBubbles here as well.
      try {
        handleSessionHudPinnedChanged(changes.sessionHudPinned);
      } catch (err) {
        warn(logWarn, "Clawd: session HUD pinned change failed:", err);
      }
    }
    if (
      "sessionHudEnabled" in changes
      || "sessionStatusBadgeEnabled" in changes
      || "sessionHudShowStateLabels" in changes
      || "sessionHudStateLabelStyle" in changes
      || "sessionHudShowElapsed" in changes
      || "sessionHudShowContextUsage" in changes
      || "sessionHudShowQuota" in changes
      || "quotaRingDisplayMode" in changes
      // Hiding a provider changes the COIN COUNT, so this has to re-measure and
      // re-place the cluster window, not just repaint it — a repaint alone
      // would leave the transparent window (and its auto-hide hot zone) sized
      // for coins that no longer draw.
      || "quotaRingHiddenProviders" in changes
      || "quotaRingShownProviders" in changes
    ) {
      try {
        syncSessionHudVisibility();
        repositionFloatingBubbles();
      } catch (err) {
        warn(logWarn, "Clawd: session HUD setting sync failed:", err);
      }
    }
    if ("quotaMergeSources" in changes) {
      try {
        // Snapshot CONTENT changes (merged vs per-source accountQuota), so a
        // forced re-emit is needed for the Dashboard/HUD to pick it up.
        emitSessionSnapshot({ force: true });
      } catch (err) {
        warn(logWarn, "Clawd: quota merge mode re-emit failed:", err);
      }
    }
    if ("sessionHudHideCompletedCodexEphemeral" in changes || "sessionHudHideActiveCodexEphemeral" in changes) {
      // Rebuild the snapshot immediately;
      // never run lifecycle cleanup, acknowledge completion or touch approvals.
      safeCall(logWarn, "Clawd: Codex ephemeral HUD preference refresh failed:",
        emitSessionSnapshot, { force: true });
      if ("sessionHudHideActiveCodexEphemeral" in changes) {
        safeCall(logWarn, "Clawd: Codex ephemeral pet preference refresh failed:", refreshPetPresentation);
      }
    }
    if ("sessionHudCleanupDetached" in changes && changes.sessionHudCleanupDetached === true) {
      try {
        cleanStaleSessions();
        emitSessionSnapshot({ force: true });
      } catch (err) {
        warn(logWarn, "Clawd: detached session cleanup sweep failed:", err);
      }
    } else if ("sessionHudCleanupDetached" in changes) {
      safeCall(
        logWarn,
        "Clawd: detached session cleanup snapshot refresh failed:",
        emitSessionSnapshot,
        { force: true }
      );
    }
    if (
      "sessionStaleMs" in changes
      || "workingStaleMs" in changes
      || "codexWorkingStaleMs" in changes
      || "detachedIdleStaleMs" in changes
    ) {
      try {
        cleanStaleSessions();
        emitSessionSnapshot({ force: true });
      } catch (err) {
        warn(logWarn, "Clawd: stale cleanup config refresh failed:", err);
      }
    }
    if ("allowEdgePinning" in changes) {
      safeCall(
        logWarn,
        "Clawd: allowEdgePinning re-clamp failed:",
        reclampPetAfterEdgePinningChange
      );
    }
    if ("disableMiniMode" in changes && changes.disableMiniMode && getMiniMode()) {
      safeCall(logWarn, "Clawd: disableMiniMode exit failed:", exitMiniMode);
    }
    if ("eyeTrackingEnabled" in changes) {
      // #1276: park the gaze forward (or force a resend when re-enabled) so
      // the toggle applies without waiting for the next cursor move.
      safeCall(
        logWarn,
        "Clawd: eyeTrackingEnabled change failed:",
        applyEyeTrackingEnabledChange,
        changes.eyeTrackingEnabled
      );
    }
    if ("idleVisual" in changes) {
      safeCall(logWarn, "Clawd: idle visual refresh failed:", refreshIdleVisual);
    }

    // 3. Menu rebuild: only for menu-affecting keys to avoid thrashing on
    // window position / mini state changes.
    for (const key of Object.keys(changes)) {
      if (MENU_AFFECTING_KEYS.has(key)) {
        safeCall(logWarn, "Clawd: rebuildAllMenus failed:", rebuildAllMenus);
        break;
      }
    }

    // 4. Broadcast to all renderer windows for the future settings panel.
    try {
      for (const bw of BrowserWindow.getAllWindows()) {
        if (!bw.isDestroyed() && bw.webContents && !bw.webContents.isDestroyed()) {
          // A crashed render process cannot receive the message, and Electron
          // logs "Render frame was disposed" for the attempt.
          if (typeof bw.webContents.isCrashed === "function" && bw.webContents.isCrashed()) continue;
          bw.webContents.send("settings-changed", {
            changes,
            snapshot: settingsController.getSnapshot(),
          });
        }
      }
    } catch (err) {
      warn(logWarn, "Clawd: settings-changed broadcast failed:", err);
    }
  }

  function handleShortcutsChange(_value, snapshot) {
    const nextTogglePetShortcut = (snapshot && snapshot.shortcuts && snapshot.shortcuts.togglePet) || null;
    if (nextTogglePetShortcut === lastTogglePetShortcut) return;
    lastTogglePetShortcut = nextTogglePetShortcut;
    safeCall(logWarn, "Clawd: rebuildAllMenus failed:", rebuildAllMenus);
  }

  function start() {
    if (started) return;
    started = true;
    unsubscribeSettings = settingsController.subscribe(handleSettingsChange);
    unsubscribeShortcuts = settingsController.subscribeKey("shortcuts", handleShortcutsChange);
  }

  function dispose() {
    if (typeof unsubscribeShortcuts === "function") unsubscribeShortcuts();
    if (typeof unsubscribeSettings === "function") unsubscribeSettings();
    unsubscribeShortcuts = null;
    unsubscribeSettings = null;
    started = false;
  }

  return {
    start,
    dispose,
  };
}

module.exports = createSettingsEffectRouter;
module.exports.MENU_AFFECTING_KEYS = MENU_AFFECTING_KEYS;
