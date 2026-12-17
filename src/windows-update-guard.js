"use strict";

const fs = require("fs");
const path = require("path");
const { windowsUpdateMarkerPath } = require("../hooks/server-config");

// electron-updater 6.x calls the synchronous NSIS doInstall method for both
// quitAndInstall and a successful auto-install on quit. At this point it has
// already checked the downloaded file and whether installation is enabled.
function guardWindowsInstaller(updater, options = {}) {
  const install = updater.doInstall;
  if (typeof install !== "function") {
    options.log?.("Could not guard the Windows update installer: updater has no doInstall function; cold start is not blocked while an update installs.");
    return null;
  }

  const marker = windowsUpdateMarkerPath(options.installDir || path.dirname(process.execPath), options);
  function clear() {
    try { fs.unlinkSync(marker); } catch (err) {
      if (err.code !== "ENOENT") options.log?.("Could not clear the Windows update marker: " + err.code);
    }
  }

  // The marker is written to a temp file and renamed over the old one, so a
  // hook never observes a moment without a marker and a leftover gets a fresh
  // mtime. rename replaces the path itself and so cannot follow a link there,
  // and `wx` keeps the temp file from following one either.
  function writeMarker() {
    const tmp = marker + ".tmp";
    try { fs.unlinkSync(tmp); } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(tmp, "", { flag: "wx", mode: 0o600 });
    try {
      fs.renameSync(tmp, marker);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      throw err;
    }
  }

  function markInstallPending() {
    try {
      writeMarker();
    } catch (err) {
      // The guard is best-effort; quitting must never depend on it.
      options.log?.("Could not create the Windows update marker: " + err.code);
    }
  }

  // Only the primary app reaches updater setup. A competing launch must
  // never clear the marker while the original instance is shutting down.
  clear();
  updater.doInstall = function guardedInstall(...args) {
    try {
      writeMarker();
    } catch (err) {
      // The guard is best-effort. Preserve the installer's original result.
      options.log?.("Could not create the Windows update marker: " + err.code);
      return install.apply(this, args);
    }

    // NSIS can report a spawn error asynchronously after returning true.
    this.once("error", clear);
    let started = false;
    try {
      started = install.apply(this, args);
      return started;
    } finally {
      if (!started) {
        this.removeListener("error", clear);
        clear();
      }
    }
  };

  return { markInstallPending };
}

module.exports = { guardWindowsInstaller };
