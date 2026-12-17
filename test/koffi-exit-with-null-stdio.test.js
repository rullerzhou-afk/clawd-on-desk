"use strict";

// The auto-start hook (#1485) launches Clawd with stdio: "ignore", which is NUL on Windows.
// Koffi 2.16.3 flushed stdout/stderr from an exit hook; FlushFileBuffers fails on NUL and the
// process aborts with 0xC0000409 (3221226505) instead of honoring the requested exit code,
// so when the desktop guard exited with 78, the hook never saw it and waited for its full timeout.

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const EXPECTED_EXIT_CODE = 78;
const CRASH_STACK_BUFFER_OVERRUN = 0xc0000409;

function describeStatus(status) {
  if (status === null) return "null";
  return `${status} (0x${status.toString(16).toUpperCase().padStart(8, "0")})`;
}

test("a Node process that loaded Koffi keeps its exit code when stdio is NUL", { skip: process.platform !== "win32" }, () => {
  const koffiEntry = JSON.stringify(require.resolve("koffi"));
  const koffiVersion = require("koffi/package.json").version;
  const script = `
    const koffi = require(${koffiEntry});
    const kernel32 = koffi.load("kernel32.dll");
    const getCurrentProcessId = kernel32.func("uint32 __stdcall GetCurrentProcessId()");
    if (getCurrentProcessId() !== process.pid) throw new Error("GetCurrentProcessId did not return the current pid");
    process.exit(${EXPECTED_EXIT_CODE});
  `;
  const result = spawnSync(process.execPath, ["-e", script], {
    stdio: "ignore",
    windowsHide: true,
    timeout: 30000,
  });
  assert.equal(result.error, undefined);
  const crashNote = result.status === CRASH_STACK_BUFFER_OVERRUN
    ? "; this status matches the known Koffi 2.16.3 exit crash, but other native fast-fails raise it too"
    : "";
  assert.equal(
    result.status,
    EXPECTED_EXIT_CODE,
    `expected exit code ${EXPECTED_EXIT_CODE}, got status ${describeStatus(result.status)}, ` +
      `signal ${result.signal}, Koffi ${koffiVersion}${crashNote}`,
  );
});
