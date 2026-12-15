"use strict";

const SM_SWAPBUTTON = 23;
const VK_LBUTTON = 0x01;
const VK_RBUTTON = 0x02;

let nativeBindings;
let nativeBindingsAttempted = false;

function getNativeBindings() {
  if (nativeBindingsAttempted) return nativeBindings;
  nativeBindingsAttempted = true;
  try {
    const koffi = require("koffi");
    const user32 = koffi.load("user32.dll");
    nativeBindings = {
      getAsyncKeyState: user32.func("int16_t __stdcall GetAsyncKeyState(int vKey)"),
      getSystemMetrics: user32.func("int __stdcall GetSystemMetrics(int nIndex)"),
    };
  } catch {
    nativeBindings = null;
  }
  return nativeBindings;
}

function createWinDragWatchdog(options = {}) {
  const isWin = options.isWin != null ? !!options.isWin : process.platform === "win32";
  const defaultNow = typeof performance !== "undefined" && typeof performance.now === "function"
    ? () => performance.now()
    : Date.now;
  const now = typeof options.now === "function" ? options.now : defaultNow;
  const onStrandedRelease = typeof options.onStrandedRelease === "function"
    ? options.onStrandedRelease
    : () => {};
  // The default logger must not throw either: this runs on the main tick, and
  // a broken console would otherwise stop the tick for good.
  const logError = typeof options.logError === "function"
    ? options.logError
    : (...args) => { try { console.error(...args); } catch {} };
  const graceMs = options.graceMs ?? 150;
  const recentMoveMs = options.recentMoveMs ?? 150;
  let bindings = options.bindings || null;
  let injectedReader = typeof options.readPrimaryButtonDown === "function"
    ? options.readPrimaryButtonDown
    : null;

  let armed = false;
  let firstUpAt = null;
  let lastMoveAt = null;
  let activeDragId = null;
  let activeVk = null;

  function disarm() {
    armed = false;
    firstUpAt = null;
    lastMoveAt = null;
    activeDragId = null;
    activeVk = null;
  }

  function resolveBindings() {
    if (!bindings) bindings = getNativeBindings();
    if (!bindings) return null;
    try {
      if (typeof bindings.getAsyncKeyState !== "function" || typeof bindings.getSystemMetrics !== "function") {
        return null;
      }
      return bindings;
    } catch {
      return null;
    }
  }

  function readNativeButton(vk) {
    const native = resolveBindings();
    if (!native) return null;
    return (native.getAsyncKeyState(vk) & 0x8000) !== 0;
  }

  function readButton() {
    try {
      return injectedReader ? injectedReader(activeVk) : readNativeButton(activeVk);
    } catch {
      return null;
    }
  }

  function onDragStart({ dragId, pointerType } = {}) {
    disarm();
    if (!isWin || pointerType !== "mouse") return;

    if (!injectedReader) {
      const native = resolveBindings();
      if (!native) return;
      try {
        activeVk = native.getSystemMetrics(SM_SWAPBUTTON) !== 0 ? VK_RBUTTON : VK_LBUTTON;
      } catch {
        activeVk = null;
        return;
      }
    }

    if (readButton() !== true) {
      activeVk = null;
      return;
    }
    armed = true;
    activeDragId = dragId ?? null;
  }

  function onDragMove() {
    if (!armed) return;
    lastMoveAt = now();
    firstUpAt = null;
  }

  function tick() {
    if (!armed) return false;
    if (lastMoveAt !== null && now() - lastMoveAt < recentMoveMs) {
      firstUpAt = null;
      return false;
    }

    const down = readButton();
    if (down === null) {
      disarm();
      return false;
    }
    if (down) {
      firstUpAt = null;
      return false;
    }
    if (firstUpAt === null) {
      firstUpAt = now();
      return false;
    }
    if (now() - firstUpAt < graceMs) return false;

    const finalDown = readButton();
    if (finalDown === null) {
      disarm();
      return false;
    }
    if (finalDown) {
      firstUpAt = null;
      return false;
    }

    const releasedDragId = activeDragId;
    disarm();
    try {
      onStrandedRelease(releasedDragId);
    } catch (err) {
      // The main tick calls this; a throw here would stop it for good.
      logError("Clawd: stranded drag release failed:", err && err.message);
    }
    return true;
  }

  return {
    onDragStart,
    onDragMove,
    onDragEnd: disarm,
    disarm,
    tick,
    isArmed: () => armed,
  };
}

module.exports = {
  createWinDragWatchdog,
  SM_SWAPBUTTON,
  VK_LBUTTON,
  VK_RBUTTON,
};
