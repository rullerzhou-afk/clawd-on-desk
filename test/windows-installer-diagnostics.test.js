"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { instrument } = require("../build/nsis/instrument.cjs");

const root = path.join(__dirname, "..");
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), "utf8").replace(/\r\n/g, "\n");
const template = name => read("node_modules", "app-builder-lib", "templates", "nsis", "include", name);
const installer = read("build", "installer.nsh");
const diagnostics = read("build", "installer-diagnostics.nsh");

test("installer diagnostics use the standard builder entry and stay out of the uninstaller", () => {
  const { nsis } = require("../package.json").build;
  assert.equal(nsis.include, "build/installer.nsh");
  assert.equal(nsis.script, undefined);
  assert.notEqual(nsis.useZip, true);
  assert.match(installer, /!ifndef BUILD_UNINSTALLER\n!macro customHeader\n  !include ".*installer-diagnostics\.nsh"\n!macroend\n!endif/);
  assert.match(installer, /!macro CLAWD_INSTALL_LOG LINE\n  !ifndef BUILD_UNINSTALLER\n    Push "\$\{LINE\}"\n    Call ClawdInstallLog\n  !endif/);
  for (const [file, marker] of [
    ["installUtil.nsh", "CLAWD_INSTALL_UTIL_WIRED"],
    ["extractAppPackage.nsh", "CLAWD_EXTRACT_PACKAGE_WIRED"],
  ]) {
    const shim = read("build", "nsis", file).trim().split("\n");
    assert.deepEqual(shim.slice(0, 2), [
      "!insertmacro CLAWD_INCLUDE_WITH_DIAGNOSTICS " + file, "!define " + marker,
    ]);
    if (file === "extractAppPackage.nsh") {
      assert.equal(shim[2], '!cd "${PROJECT_DIR}\\node_modules\\app-builder-lib\\templates\\nsis"');
    }
    assert.ok(installer.includes("!ifndef " + marker + "\n    !error"));
  }
});

test("the two retry templates differ from upstream only by diagnostic calls", () => {
  for (const file of ["installUtil.nsh", "extractAppPackage.nsh"]) {
    const original = template(file);
    const result = instrument(file, original);
    const calls = /^ +!insertmacro CLAWD_(?:UNINSTALL_ATTEMPT|INSTALL_LOG) .*\n/gm;
    assert.equal(result.match(calls).length, 2);
    assert.equal(result.replace(calls, ""), original);
    assert.throws(() => instrument(file, original + original), /Resync/);
    assert.throws(() => instrument(file, ""), /Resync/);
  }
});

test("both old-uninstaller attempts report their exit code or a failed launch before the original branch", () => {
  const result = instrument("installUtil.nsh", template("installUtil.nsh"));
  assert.match(result, /ExecWait '[^\n]*\$uninstallerFileNameTemp"[^\n]*' \$R0\n    !insertmacro CLAWD_UNINSTALL_ATTEMPT temporary\n    ifErrors TryInPlace CheckResult/);
  assert.match(result, /ExecWait '[^\n]*\$uninstallerFileName"[^\n]*' \$R0\n      !insertmacro CLAWD_UNINSTALL_ATTEMPT in-place\n      ifErrors DoesNotExist/);
  assert.match(diagnostics, /stage=remove-old scope=\$rootKey attempt=\$R5 via=\$\{LAUNCHER\} result=launch-failed"\n    SetErrors/);
  assert.match(diagnostics, /stage=remove-old scope=\$rootKey attempt=\$R5 via=\$\{LAUNCHER\} exit=\$R0"/);
  assert.doesNotMatch(diagnostics, /SetErrorLevel|\bQuit\b\s*$|^\s*Abort\b/im);
});

test("close, access, and copy failures are distinct and the direct extract fallback is never labelled success", () => {
  assert.match(installer, /stage=close-app result=declined"\n      Quit/);
  assert.match(installer, /stage=close-app attempt=\$R1 result=still-running"\n +MessageBox .*appCannotBeClosed/);
  assert.match(installer, /clawd_old_install_removable_denied:\n +!insertmacro CLAWD_INSTALL_LOG "stage=old-install-access result=access-denied"/);
  const result = instrument("extractAppPackage.nsh", template("extractAppPackage.nsh"));
  assert.match(result, /IfErrors 0 DoneExtract7za\n\n +!insertmacro CLAWD_INSTALL_LOG "stage=copy-package attempt=\$R1 result=copy-failed"/);
  assert.match(result, /stage=copy-package result=direct-extract-fallback"\n +Nsis7z::Extract /);
  assert.doesNotMatch(result, /stage=copy-package.*success/);
});

test("diagnostics stay local, preserve errors and never log an uninstall command line", () => {
  assert.match(diagnostics, /\$LOCALAPPDATA/);
  assert.match(diagnostics, /APP_INSTALLER_STORE_FILE/);
  assert.match(diagnostics, /mode=\$installMode ui=\$1 action=\$2 path=\$INSTDIR/);
  assert.match(diagnostics, /CreateFileW\(.*i 1, p 0, i 1, i 0x80, p 0\)/);
  assert.match(diagnostics, /ClearErrors\n  \$\{if\} \$clawdLogError == 1\n    SetErrors/);
  assert.doesNotMatch(diagnostics, /\$CMDLINE|\$uninstallString|\$uninstallerFileName|\$PROFILE/i);
});
