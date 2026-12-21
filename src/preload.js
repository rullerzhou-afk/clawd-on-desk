const { contextBridge, ipcRenderer } = require("electron");

// The config must be available synchronously before the first paint, but a
// sandboxed preload cannot read files, and Windows caps the launch command
// line at 32,767 characters. Ask main over sync IPC first; keep the old
// additionalArguments path as a fallback for external launches and fixtures.
function readThemeConfig() {
  if (typeof ipcRenderer.sendSync === "function") {
    try {
      const fromMain = ipcRenderer.sendSync("renderer-config:get-pet");
      if (fromMain != null) return fromMain;
    } catch {}
  }
  const themeArg = process.argv.find(a => a.startsWith("--theme-config="));
  if (!themeArg) return null;
  try {
    return JSON.parse(themeArg.slice("--theme-config=".length));
  } catch {
    return null;
  }
}

const themeConfig = readThemeConfig();

contextBridge.exposeInMainWorld("themeConfig", themeConfig);

contextBridge.exposeInMainWorld("electronAPI", {
  isMac: process.platform === "darwin",
  // Theme config push (for hot-switch; additionalArguments won't update on reload)
  onThemeConfig: (cb) => ipcRenderer.on("theme-config", (_, cfg) => cb(cfg)),
  // PR #751 Codex review #12 (rework batch B-8, non-blocking): normalize a
  // non-finite value (NaN, +/-Infinity, or anything main.js might someday
  // send that isn't a plain number) to 0 right at the IPC bridge boundary,
  // instead of trusting main.js to always send a legal number. The renderer
  // side already defends against this independently (renderer.js's own
  // offset handlers), but that's a second, redundant line of defense, not a
  // reason to let an illegal value cross the bridge in the first place.
  onViewportOffset: (cb) => ipcRenderer.on("viewport-offset", (_, offsetY) => cb(Number.isFinite(offsetY) ? offsetY : 0)),
  onViewportOffsetX: (cb) => ipcRenderer.on("viewport-offset-x", (_, offsetX) => cb(Number.isFinite(offsetX) ? offsetX : 0)),
  onPetOutfitChange: (cb) => ipcRenderer.on("pet-outfit-change", (_, payload) => cb(payload)),
  onPetTintChange: (cb) => ipcRenderer.on("pet-tint-change", (_, payload) => cb(payload)),
  onPetAccessoryChange: (cb) => ipcRenderer.on("pet-accessory-change", (_, payload) => cb(payload)),
  onPetAccessorySlotsChange: (cb) => ipcRenderer.on("pet-accessory-slots-change", (_, snapshot) => cb(snapshot)),
  // State sync from main
  onStateChange: (callback) => ipcRenderer.on("state-change", (_, requestOrState, legacySvg) => callback(requestOrState, legacySvg)),
  onKimiPermissionPulse: (callback) => ipcRenderer.on("kimi-permission-pulse", () => callback()),
  onEyeMove: (callback) => ipcRenderer.on("eye-move", (_, dx, dy) => callback(dx, dy)),
  onCloudlingPointer: (callback) => ipcRenderer.on("cloudling-pointer", (_, payload) => callback(payload)),
  onRoamHeading: (callback) => ipcRenderer.on("roam-heading", (_, headingLeft) => callback(headingLeft)),
  onPetScreenSide: (callback) => ipcRenderer.on("pet-screen-side", (_, onRight) => callback(onRight)),
  onWakeFromDoze: (callback) => ipcRenderer.on("wake-from-doze", () => callback()),
  onDndChange: (callback) => ipcRenderer.on("dnd-change", (_, enabled) => callback(enabled)),
  onMiniModeChange: (cb) => ipcRenderer.on("mini-mode-change", (_, enabled, edge, options) => cb(enabled, edge, options)),
  onMiniClip: (cb) => ipcRenderer.on("mini-clip", (_, info) => cb(info)),
  onLowPowerIdleModeChange: (cb) => ipcRenderer.on("low-power-idle-mode-change", (_, enabled) => cb(enabled)),
  onDeepSleepAnimationOnAcChange: (cb) => ipcRenderer.on("deep-sleep-animation-on-ac-change", (_, enabled) => cb(enabled)),
  onPetHiddenChange: (cb) => ipcRenderer.on("pet-hidden-change", (_, hidden) => cb(hidden)),
  onSystemWake: (cb) => ipcRenderer.on("system-wake", (_, payload) => cb(payload)),
  // Reaction control (from main, relayed from hit window)
  onStartDragReaction: (cb) => ipcRenderer.on("start-drag-reaction", (_, requestOrDirection, legacyDirection) => cb(requestOrDirection, legacyDirection)),
  onEndDragReaction: (cb) => ipcRenderer.on("end-drag-reaction", () => cb()),
  onGravityLanded: (cb) => ipcRenderer.on("gravity-landed", (_, intensity) => cb(
    Number.isFinite(intensity) ? Math.min(1, Math.max(0, intensity)) : 1
  )),
  onGravitySquashEnd: (cb) => ipcRenderer.on("gravity-squash-end", () => cb()),
  onGravityRotation: (cb) => ipcRenderer.on("gravity-rotation", (_, degrees) => cb(
    Number.isFinite(degrees) ? degrees : 0
  )),
  onPlayClickReaction: (cb) => ipcRenderer.on("play-click-reaction", (_, requestOrSvg, duration, options) => cb(requestOrSvg, duration, options)),
  onCancelClickReaction: (cb) => ipcRenderer.on("cancel-click-reaction", () => cb()),
  onPlayTestReaction: (cb) => ipcRenderer.on("play-test-reaction", (_, result) => {
    if (result === "pass" || result === "fail") cb(result);
  }),
  // Sound playback (from main)
  onPreloadSounds: (cb) => ipcRenderer.on("preload-sounds", (_, payload) => cb(payload)),
  onPlaySound: (cb) => ipcRenderer.on("play-sound", (_, payload) => cb(payload)),
  onInvalidateSoundCache: (cb) => ipcRenderer.on("invalidate-sound-cache", (_, url) => cb(url)),
  reportSoundPlaybackError: (payload) => ipcRenderer.send("sound-playback-error", payload),
  // Render window → main (cursor polling control during reactions)
  pauseCursorPolling: () => ipcRenderer.send("pause-cursor-polling"),
  resumeFromReaction: (fromDrag) => ipcRenderer.send("resume-from-reaction", { fromDrag: fromDrag === true }),
  notifyPetVisualReady: () => ipcRenderer.send("pet-visual-ready"),
  notifyPetVisualSettled: (payload) => {
    if (!payload || typeof payload !== "object") return;
    const safe = {
      themeId: typeof payload.themeId === "string" ? payload.themeId : null,
      displayState: typeof payload.displayState === "string" ? payload.displayState : null,
      requestedFile: typeof payload.requestedFile === "string" ? payload.requestedFile : null,
      actualFile: typeof payload.actualFile === "string" ? payload.actualFile : null,
      channel: typeof payload.channel === "string" ? payload.channel : null,
      verified: payload.verified === true,
      visualGeneration: Number.isSafeInteger(payload.visualGeneration) ? payload.visualGeneration : null,
      outcome: typeof payload.outcome === "string" ? payload.outcome : null,
    };
    ipcRenderer.send("pet-visual-settled", safe);
  },
  setLowPowerIdlePaused: (paused) => ipcRenderer.send("low-power-idle-paused", !!paused),
  requestLowPowerVisualRefresh: (request) => ipcRenderer.send("low-power-visual-refresh", {
    state: request && typeof request.state === "string" ? request.state : null,
    file: request && typeof request.file === "string" ? request.file : null,
  }),
  requestReleasedPoseFallback: (file) => ipcRenderer.send("released-pose-fallback", {
    file: typeof file === "string" ? file : null,
  }),
  reportSystemWakeStatus: (payload) => ipcRenderer.send("system-wake-status", payload),
  reportAccessoryMirror: (mirrored) => ipcRenderer.send("accessory-mirror", !!mirrored),
});
