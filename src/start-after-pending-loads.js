"use strict";

// On Windows, `child_process.spawn` creates the child with handle inheritance
// on. While Chromium launches a renderer, that renderer's end of its IPC pipe is
// briefly inheritable, so a long-lived child spawned in that window inherits
// it. The pipe then stays open for as long as the child lives, normally until
// the app quits, and Chromium never notices that the renderer died: no
// `render-process-gone` is emitted.
//
// Waiting until every window that is loading when the call is made has stopped
// loading guarantees that each of them has launched its renderer, so the spawn
// no longer races a renderer launch. Windows that were not loading at that
// moment, or are opened later, are not covered.
function startAfterPendingLoads(
  webContentsList,
  start,
  {
    fallbackMs,
    isQuitting = () => false,
    onError = () => {},
    setTimeout: scheduleTimeout = setTimeout,
    clearTimeout: cancelTimeout = clearTimeout,
  } = {}
) {
  let settled = false;
  let timer = null;
  let remaining = 0;
  const addedListeners = [];

  function run() {
    if (settled) return;
    settled = true;
    if (timer !== null) {
      cancelTimeout(timer);
      timer = null;
    }
    for (const { webContents, event, listener } of addedListeners) {
      try {
        webContents.removeListener(event, listener);
      } catch {
        // A destroyed webContents may refuse; nothing is left to remove.
      }
    }
    addedListeners.length = 0;
    if (isQuitting()) return;
    // This runs from an Electron event or a timer, so a throw here would be an
    // uncaught exception in the main process.
    try {
      start();
    } catch (err) {
      try {
        onError(err);
      } catch {
        // Logging must not turn a failed start into an uncaught exception.
      }
    }
  }

  const pending = (Array.isArray(webContentsList) ? webContentsList : []).filter(
    (webContents) => Boolean(webContents) && !webContents.isDestroyed() && webContents.isLoading()
  );

  for (const webContents of pending) {
    remaining += 1;
    let done = false;
    const onDone = () => {
      if (done) return;
      done = true;
      remaining -= 1;
      if (remaining === 0) run();
    };
    for (const event of ["did-stop-loading", "destroyed"]) {
      webContents.once(event, onDone);
      addedListeners.push({ webContents, event, listener: onDone });
    }
  }

  if (remaining === 0) {
    run();
    return;
  }
  timer = scheduleTimeout(run, fallbackMs);
}

module.exports = { startAfterPendingLoads };
