"use strict";

const fs = require("fs");
const path = require("path");
const {
  AUTO_START_ARG,
  AUTO_START_NON_INTERACTIVE_DESKTOP_EXIT_CODE,
} = require("../hooks/auto-start");

const UOI_NAME = 2;
const ERROR_INSUFFICIENT_BUFFER = 122;
const INITIAL_OBJECT_NAME_BUFFER_BYTES = 512;
const MAX_OBJECT_NAME_BUFFER_BYTES = 65536;

let cachedBindings = null;

function bindDesktopFunctions(koffi) {
  const user32 = koffi.load("user32.dll");
  const kernel32 = koffi.load("kernel32.dll");
  return {
    user32: {
      GetProcessWindowStation: user32.func("void* __stdcall GetProcessWindowStation()"),
      GetUserObjectInformationW: user32.func(
        "bool __stdcall GetUserObjectInformationW(void* hObj, int nIndex, void* pvInfo, uint32 nLength, void* lpnLengthNeeded)"
      ),
      GetThreadDesktop: user32.func("void* __stdcall GetThreadDesktop(uint32 dwThreadId)"),
    },
    kernel32: {
      GetCurrentProcessId: kernel32.func("uint32 __stdcall GetCurrentProcessId()"),
      ProcessIdToSessionId: kernel32.func(
        "bool __stdcall ProcessIdToSessionId(uint32 dwProcessId, void* pSessionId)"
      ),
      GetCurrentThreadId: kernel32.func("uint32 __stdcall GetCurrentThreadId()"),
      GetLastError: kernel32.func("uint32 __stdcall GetLastError()"),
    },
  };
}

function loadDesktopBindings(koffi, useCache = true) {
  if (useCache && cachedBindings) return cachedBindings;
  const bindings = bindDesktopFunctions(koffi);
  if (useCache) cachedBindings = bindings;
  return bindings;
}

function getLastError(bindings) {
  try {
    return bindings.kernel32.GetLastError();
  } catch {
    return 0;
  }
}

function queryFailed(bindings, stage) {
  return {
    interactive: false,
    reason: "desktop-query-failed",
    stage,
    win32Error: getLastError(bindings),
  };
}

function decodeUtf16Name(buffer) {
  let length = 0;
  while (length + 1 < buffer.length && buffer.readUInt16LE(length) !== 0) length += 2;
  return buffer.toString("utf16le", 0, length);
}

function getUserObjectName(bindings, handle, stage) {
  let byteLength = INITIAL_OBJECT_NAME_BUFFER_BYTES;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const buffer = Buffer.alloc(byteLength);
    const needed = Buffer.alloc(4);
    const succeeded = bindings.user32.GetUserObjectInformationW(
      handle,
      UOI_NAME,
      buffer,
      buffer.length,
      needed
    );
    if (succeeded) return { name: decodeUtf16Name(buffer) };

    const win32Error = getLastError(bindings);
    const neededBytes = needed.readUInt32LE(0);
    if (
      attempt === 0
      && win32Error === ERROR_INSUFFICIENT_BUFFER
      && neededBytes > byteLength
      && neededBytes <= MAX_OBJECT_NAME_BUFFER_BYTES
    ) {
      byteLength = neededBytes;
      continue;
    }
    return {
      interactive: false,
      reason: "desktop-query-failed",
      stage,
      win32Error,
    };
  }

  return queryFailed(bindings, stage);
}

function inspectLoadedDesktop(bindings) {
  const processId = bindings.kernel32.GetCurrentProcessId();
  const sessionIdBuffer = Buffer.alloc(4);
  if (!bindings.kernel32.ProcessIdToSessionId(processId, sessionIdBuffer)) {
    return queryFailed(bindings, "process-id-to-session-id");
  }

  const sessionId = sessionIdBuffer.readUInt32LE(0);
  if (sessionId === 0) {
    return {
      interactive: false,
      reason: "non-interactive-desktop",
      sessionId,
      windowStation: "",
      desktop: "",
    };
  }

  const windowStationHandle = bindings.user32.GetProcessWindowStation();
  if (!windowStationHandle) return queryFailed(bindings, "get-process-window-station");

  const windowStationResult = getUserObjectName(
    bindings,
    windowStationHandle,
    "get-window-station-name"
  );
  if (windowStationResult.interactive === false) {
    return { ...windowStationResult, sessionId };
  }
  const windowStation = windowStationResult.name;
  if (windowStation.toLowerCase() !== "winsta0") {
    return {
      interactive: false,
      reason: "non-interactive-desktop",
      sessionId,
      windowStation,
      desktop: "",
    };
  }

  const threadId = bindings.kernel32.GetCurrentThreadId();
  const desktopHandle = bindings.user32.GetThreadDesktop(threadId);
  if (!desktopHandle) {
    return {
      ...queryFailed(bindings, "get-thread-desktop"),
      sessionId,
      windowStation,
    };
  }

  const desktopResult = getUserObjectName(bindings, desktopHandle, "get-desktop-name");
  if (desktopResult.interactive === false) {
    return { ...desktopResult, sessionId, windowStation };
  }
  const desktop = desktopResult.name;
  if (desktop.toLowerCase() !== "default") {
    return {
      interactive: false,
      reason: "non-interactive-desktop",
      sessionId,
      windowStation,
      desktop,
    };
  }

  return { interactive: true, sessionId, windowStation, desktop };
}

function inspectDesktop(options = {}) {
  let bindings;
  try {
    bindings = options.bindings
      || loadDesktopBindings(options.koffi || require("koffi"), !options.koffi);
  } catch (error) {
    return {
      interactive: false,
      reason: "desktop-query-failed",
      stage: "load-koffi",
      win32Error: 0,
      error: error && error.message ? error.message : String(error),
    };
  }
  try {
    return inspectLoadedDesktop(bindings);
  } catch (error) {
    return {
      interactive: false,
      reason: "desktop-query-failed",
      stage: "inspect-desktop",
      win32Error: 0,
      error: error && error.message ? error.message : String(error),
    };
  }
}

function sanitizeLogField(value) {
  return String(value == null ? "" : value).replace(/[\r\n]+/g, " ");
}

function formatDesktopGuardLog(inspection) {
  const fields = [
    `${new Date().toISOString()} Clawd auto-start desktop guard`,
    `reason=${inspection.reason}`,
    `sessionId=${sanitizeLogField(inspection.sessionId)}`,
    `windowStation=${sanitizeLogField(inspection.windowStation)}`,
    `desktop=${sanitizeLogField(inspection.desktop)}`,
  ];
  if (inspection.reason === "desktop-query-failed") {
    fields.push(`stage=${sanitizeLogField(inspection.stage)}`);
    fields.push(`win32Error=${sanitizeLogField(inspection.win32Error)}`);
    if (inspection.error) fields.push(`error=${sanitizeLogField(inspection.error)}`);
  }
  return fields.join(" ");
}

function writeDesktopGuardLog(line, getUserDataPath) {
  try {
    const userDataPath = getUserDataPath();
    fs.mkdirSync(userDataPath, { recursive: true });
    fs.appendFileSync(path.join(userDataPath, "clawd-main.log"), `${line}\n`, "utf8");
  } catch {}
}

function maybeSkipNonInteractiveAutoStart(options = {}) {
  const platform = options.platform || process.platform;
  const argv = options.argv || process.argv;
  const launchedByAutoStart = platform === "win32" && argv.includes(AUTO_START_ARG);
  if (!launchedByAutoStart) return { shouldSkip: false, launchedByAutoStart: false };

  const inspection = options.inspectDesktop
    ? options.inspectDesktop({ bindings: options.bindings, koffi: options.koffi })
    : inspectDesktop({ bindings: options.bindings, koffi: options.koffi });
  if (inspection.interactive) return { shouldSkip: false, launchedByAutoStart: true };

  const app = options.app;
  const getUserDataPath = options.getUserDataPath || (() => app.getPath("userData"));
  const logWriter = options.logWriter || ((line) => writeDesktopGuardLog(line, getUserDataPath));
  try {
    logWriter(formatDesktopGuardLog(inspection));
  } catch {}

  const exit = options.exit || ((code) => app.exit(code));
  exit(AUTO_START_NON_INTERACTIVE_DESKTOP_EXIT_CODE);
  return { shouldSkip: true, launchedByAutoStart: true, ...inspection };
}

function stripAutoStartArgFromArgv(argv) {
  if (!Array.isArray(argv)) return [];
  const filtered = argv.filter((arg) => arg !== AUTO_START_ARG);
  argv.splice(0, argv.length, ...filtered);
  return argv;
}

function buildRelaunchOptions(argv = process.argv) {
  const args = Array.isArray(argv) ? argv.filter((arg) => arg !== AUTO_START_ARG) : [];
  return { args: args.slice(1) };
}

module.exports = {
  buildRelaunchOptions,
  inspectDesktop,
  maybeSkipNonInteractiveAutoStart,
  stripAutoStartArgFromArgv,
};
