// Clawd on Desk <-> OMP (oh-my-pi) bridge.
//
// OMP is a fork of the same coding agent Pi is built on, so this file is kept
// deliberately close to hooks/pi-extension.ts: the process-tree walk, terminal
// detection and loopback POST are identical problems and should not drift
// apart. Everything OMP-specific lives in hooks/omp-extension-core.js.
//
// Installed by hooks/omp-install.js into ~/.omp/agent/extensions/clawd-on-desk/.

import type { ExtensionAPI, ExtensionContext, ExtensionEvent } from "@oh-my-pi/pi-coding-agent";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import coreModule from "./omp-extension-core.js";

const core = ((coreModule as any).default || coreModule) as any;

const CLAWD_SERVER_ID = "clawd-on-desk";
const CLAWD_SERVER_HEADER = "x-clawd-server";
const STATE_PATH = "/state";
const DEFAULT_SERVER_PORT = 23333;
const SERVER_PORTS = [23333, 23334, 23335, 23336, 23337];
const RUNTIME_CONFIG_PATH = path.join(os.homedir(), ".clawd", "runtime.json");
const HTTP_TIMEOUT_MS = 150;
const PROCESS_METADATA_TTL_MS = 2000;
const PROCESS_TREE_MAX_DEPTH = 12;
const WINDOWS_PROCESS_RETRY_MS = 30 * 1000;
const WINDOWS_PROCESS_REFRESH_MS = 10 * 60 * 1000;

type ProcessMetadata = {
  cwd?: string;
  sourcePid?: number;
  pidChain?: number[];
  editor?: "code" | "cursor";
  tmuxSocket?: string;
  tmuxClient?: string;
};

type ProcessChain = Pick<ProcessMetadata, "sourcePid" | "pidChain" | "editor">;

type ProcessInfo = {
  pid: number;
  ppid: number;
  name: string;
  rawName?: string;
};

const TERMINAL_NAMES_WIN = [
  "windowsterminal.exe", "cmd.exe", "powershell.exe", "pwsh.exe",
  "code.exe", "alacritty.exe", "wezterm-gui.exe", "mintty.exe",
  "conemu64.exe", "conemu.exe", "hyper.exe", "tabby.exe",
  "antigravity.exe", "warp.exe", "iterm.exe", "ghostty.exe",
];
const TERMINAL_NAMES_MAC = [
  "terminal", "iterm2", "alacritty", "wezterm-gui", "kitty",
  "hyper", "tabby", "warp", "ghostty",
];
const TERMINAL_NAMES_LINUX = [
  "gnome-terminal", "kgx", "konsole", "xfce4-terminal", "tilix",
  "alacritty", "wezterm", "wezterm-gui", "kitty", "ghostty",
  "xterm", "lxterminal", "terminator", "tabby", "hyper", "warp",
  "t3code",
];

const SYSTEM_BOUNDARY_WIN = new Set(["explorer.exe", "services.exe", "winlogon.exe", "svchost.exe"]);
const SYSTEM_BOUNDARY_MAC = new Set(["launchd", "init", "systemd"]);
const SYSTEM_BOUNDARY_LINUX = new Set(["systemd", "init"]);

const EDITOR_BY_PROCESS_WIN = new Map<string, "code" | "cursor">([
  ["code.exe", "code"],
  ["cursor.exe", "cursor"],
]);
const EDITOR_BY_PROCESS_MAC = new Map<string, "code" | "cursor">([
  ["code", "code"],
  ["cursor", "cursor"],
]);
const EDITOR_BY_PROCESS_LINUX = new Map<string, "code" | "cursor">([
  ["code", "code"],
  ["code-insiders", "code"],
  ["cursor", "cursor"],
]);

const EDITOR_PATH_CHECKS: Array<[string, "code" | "cursor"]> = [
  ["visual studio code", "code"],
  ["cursor.app", "cursor"],
];

function getPlatformProcessConfig() {
  if (process.platform === "win32") {
    return {
      terminalNames: new Set(TERMINAL_NAMES_WIN),
      systemBoundary: SYSTEM_BOUNDARY_WIN,
      editorByProcess: EDITOR_BY_PROCESS_WIN,
    };
  }
  if (process.platform === "linux") {
    return {
      terminalNames: new Set(TERMINAL_NAMES_LINUX),
      systemBoundary: SYSTEM_BOUNDARY_LINUX,
      editorByProcess: EDITOR_BY_PROCESS_LINUX,
    };
  }
  return {
    terminalNames: new Set(TERMINAL_NAMES_MAC),
    systemBoundary: SYSTEM_BOUNDARY_MAC,
    editorByProcess: EDITOR_BY_PROCESS_MAC,
  };
}

let processMetadataCache: { at: number; value: ProcessMetadata } | null = null;
let windowsProcessChainCache: {
  value: ProcessChain;
  nextCheckAt: number;
  // Backoff for consecutive incomplete or failed queries, reset to zero on a complete result.
  retryDelay: number;
} | null = null;

function normalizePort(value: unknown): number | null {
  if (typeof value !== "number" && (typeof value !== "string" || !/^[1-9][0-9]{0,4}$/.test(value))) return null;
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function readRuntimePort(): number | null {
  try {
    const raw = JSON.parse(fs.readFileSync(RUNTIME_CONFIG_PATH, "utf8"));
    return raw?.app === CLAWD_SERVER_ID ? normalizePort(raw.port) : null;
  } catch {
    return null;
  }
}

function getPortCandidates(): number[] {
  const ports: number[] = [];
  const seen = new Set<number>();
  const add = (port: number | null) => {
    if (!port || seen.has(port)) return;
    seen.add(port);
    ports.push(port);
  };
  add(readRuntimePort());
  add(DEFAULT_SERVER_PORT);
  for (const port of SERVER_PORTS) add(port);
  return ports;
}

function readHeader(res: http.IncomingMessage, headerName: string): string | undefined {
  const value = res.headers[headerName];
  return Array.isArray(value) ? value[0] : value;
}

function isClawdResponse(res: http.IncomingMessage, body: string): boolean {
  if (readHeader(res, CLAWD_SERVER_HEADER) === CLAWD_SERVER_ID) return true;
  if (!body) return false;
  try {
    const parsed = JSON.parse(body);
    return parsed && parsed.app === CLAWD_SERVER_ID;
  } catch {
    return false;
  }
}

function postStateToPort(port: number, payload: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: STATE_PATH,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
        timeout: HTTP_TIMEOUT_MS,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (body.length < 256) body += chunk;
        });
        res.on("end", () => resolve(isClawdResponse(res, body)));
      }
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.end(payload);
  });
}

async function postState(payload: Record<string, unknown>): Promise<boolean> {
  const body = JSON.stringify(payload);
  for (const port of getPortCandidates()) {
    if (await postStateToPort(port, body)) return true;
  }
  return false;
}

function normalizeProcessName(name: string): string {
  return path.basename(String(name || "").trim()).toLowerCase();
}

function detectEditor(name: string, editorByProcess: Map<string, "code" | "cursor">): "code" | "cursor" | undefined {
  const normalized = normalizeProcessName(name);
  const mapped = editorByProcess.get(normalized);
  if (mapped) return mapped;
  const lower = String(name || "").toLowerCase();
  for (const [pattern, editor] of EDITOR_PATH_CHECKS) {
    if (lower.includes(pattern)) return editor;
  }
  return undefined;
}

type WinProcessRecord = { name: string; rawName: string; ppid: number };

// Copy of the #1440 native walk in hooks/shared-process.js. Standalone plugin
// deployments do not include that module. Keep the scripts in sync.
// test/plugin-win-ancestry-walk.test.js compares the generated bytes.
const WINDOWS_TERMINAL_WINDOW_CLASS = "CASCADIA_HOSTING_WINDOW_CLASS";
const WINDOWS_PROCESS_SNAPSHOT_TYPE_DEF = `
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public class ClawdWin32Proc {
  public int ProcessId;
  public int ParentProcessId;
  public string Name;
  public string CommandLine;
  public string StartIdentity;
}

public class ClawdWin32ProbeResult {
  public bool Found;
  public bool NotFound;
  public int ParentProcessId;
  public string Name;
  public string CommandLine;
  public long FullCreateTicks;
}

public class ClawdWin32WalkResult {
  public ClawdWin32Proc[] Processes;
  public bool SelfNotFound;
  public string ForegroundHwnd;
  public int ForegroundPid;
  public string ForegroundClassName;
  public string ForegroundProcessName;
}

public class ClawdWin32 {
  private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  private const int ERROR_INVALID_PARAMETER = 87;
  private const int ERROR_INSUFFICIENT_BUFFER = 122;
  private const int PROCESS_BASIC_INFORMATION_CLASS = 0;
  private const int PROCESS_COMMAND_LINE_INFORMATION_CLASS = 60;
  private const int STATUS_INFO_LENGTH_MISMATCH = unchecked((int)0xC0000004);
  private const int STATUS_BUFFER_TOO_SMALL = unchecked((int)0xC0000023);
  private const int STATUS_BUFFER_OVERFLOW = unchecked((int)0x80000005);
  private const int MAX_CMDLINE_BUFFER_BYTES = 131072;

  [StructLayout(LayoutKind.Sequential)]
  private struct FILETIME {
    public uint dwLowDateTime;
    public uint dwHighDateTime;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct PROCESS_BASIC_INFORMATION {
    public int ExitStatus;
    public IntPtr PebBaseAddress;
    public UIntPtr AffinityMask;
    public int BasePriority;
    public UIntPtr UniqueProcessId;
    public UIntPtr InheritedFromUniqueProcessId;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct UNICODE_STRING {
    public ushort Length;
    public ushort MaximumLength;
    public IntPtr Buffer;
  }

  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int maxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr hObject);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool QueryFullProcessImageName(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetProcessTimes(IntPtr hProcess, out FILETIME lpCreationTime, out FILETIME lpExitTime, out FILETIME lpKernelTime, out FILETIME lpUserTime);
  [DllImport("ntdll.dll")]
  private static extern int NtQueryInformationProcess(IntPtr processHandle, int processInformationClass, IntPtr processInformation, int processInformationLength, out int returnLength);

  public static bool IsValidParentEdge(long childFullTicks, long parentFullTicks) {
    if (childFullTicks <= 0 || parentFullTicks <= 0) return false;
    return parentFullTicks <= childFullTicks;
  }

  public static string ToLeaseStartIdentity(long fullTicks) {
    if (fullTicks <= 0) return null;
    long microTicks = fullTicks - (fullTicks % 10L);
    return microTicks > 0 ? microTicks.ToString(CultureInfo.InvariantCulture) : null;
  }

  private static string ExtractProcessBasename(string fullPath) {
    if (string.IsNullOrEmpty(fullPath)) return "";
    try {
      string fileName = Path.GetFileName(fullPath);
      return fileName ?? "";
    } catch {
      int slash = fullPath.LastIndexOfAny(new char[] { '\\\\', '/' });
      return slash >= 0 ? fullPath.Substring(slash + 1) : fullPath;
    }
  }

  private static string TryGetProcessNameFromHandle(IntPtr hProc) {
    int cap = 1024;
    for (int attempt = 0; attempt < 4; attempt++) {
      StringBuilder sb = new StringBuilder(cap);
      uint size = (uint)sb.Capacity;
      if (QueryFullProcessImageName(hProc, 0, sb, ref size)) {
        if (size == 0) return "";
        int len = Math.Min((int)size, sb.Length);
        return ExtractProcessBasename(sb.ToString(0, len));
      }
      int err = Marshal.GetLastWin32Error();
      if (err != ERROR_INSUFFICIENT_BUFFER || cap >= 32768) return "";
      cap = Math.Min(cap * 4, 32768);
    }
    return "";
  }

  private static string TryGetProcessName(int pid) {
    if (pid <= 0) return "";
    IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (hProc == IntPtr.Zero) return "";
    try {
      return TryGetProcessNameFromHandle(hProc);
    } finally {
      CloseHandle(hProc);
    }
  }

  private static bool TryGetParentPid(IntPtr hProc, int expectedPid, out int ppid) {
    ppid = 0;
    int size = Marshal.SizeOf(typeof(PROCESS_BASIC_INFORMATION));
    IntPtr buf = Marshal.AllocHGlobal(size);
    try {
      int retLen;
      int status = NtQueryInformationProcess(hProc, PROCESS_BASIC_INFORMATION_CLASS, buf, size, out retLen);
      if (status != 0) return false;
      PROCESS_BASIC_INFORMATION pbi = (PROCESS_BASIC_INFORMATION)Marshal.PtrToStructure(buf, typeof(PROCESS_BASIC_INFORMATION));
      ulong uid = pbi.UniqueProcessId.ToUInt64();
      if (uid != (ulong)(uint)expectedPid) return false;
      ulong rawPpid = pbi.InheritedFromUniqueProcessId.ToUInt64();
      ppid = (rawPpid > 0UL && rawPpid <= (ulong)int.MaxValue) ? (int)rawPpid : 0;
      return true;
    } finally {
      Marshal.FreeHGlobal(buf);
    }
  }

  private static bool TryGetCreationTicks(IntPtr hProc, out long fullTicks) {
    fullTicks = 0;
    FILETIME creation;
    FILETIME exit;
    FILETIME kernel;
    FILETIME user;
    if (!GetProcessTimes(hProc, out creation, out exit, out kernel, out user)) {
      return false;
    }
    long fileTime = (((long)creation.dwHighDateTime) << 32) | (uint)creation.dwLowDateTime;
    if (fileTime <= 0) return false;
    try {
      fullTicks = DateTime.FromFileTimeUtc(fileTime).Ticks;
      return fullTicks > 0;
    } catch {
      return false;
    }
  }

  private static string TryGetCommandLine(IntPtr hProc) {
    int bufLen = 512;
    for (int attempt = 0; attempt < 3; attempt++) {
      IntPtr buf = Marshal.AllocHGlobal(bufLen);
      try {
        int retLen;
        int status = NtQueryInformationProcess(hProc, PROCESS_COMMAND_LINE_INFORMATION_CLASS, buf, bufLen, out retLen);
        if (status == 0) {
          int headerSize = Marshal.SizeOf(typeof(UNICODE_STRING));
          if (bufLen < headerSize) return null;
          UNICODE_STRING us = (UNICODE_STRING)Marshal.PtrToStructure(buf, typeof(UNICODE_STRING));
          if (us.Length == 0 || us.Buffer == IntPtr.Zero) return "";
          ulong baseAddr = IntPtr.Size == 4 ? (ulong)(uint)buf.ToInt32() : (ulong)buf.ToInt64();
          ulong strAddr = IntPtr.Size == 4 ? (ulong)(uint)us.Buffer.ToInt32() : (ulong)us.Buffer.ToInt64();
          ulong endAddr = baseAddr + (ulong)(uint)bufLen;
          if (strAddr < baseAddr || strAddr > endAddr || (ulong)us.Length > (endAddr - strAddr)) {
            return null;
          }
          int charCount = us.Length / 2;
          return charCount > 0 ? Marshal.PtrToStringUni(us.Buffer, charCount) : "";
        }
        if (status != STATUS_INFO_LENGTH_MISMATCH && status != STATUS_BUFFER_TOO_SMALL && status != STATUS_BUFFER_OVERFLOW) {
          return null;
        }
        int nextLen = retLen > bufLen ? retLen : (bufLen * 2);
        if (nextLen <= bufLen || nextLen > MAX_CMDLINE_BUFFER_BYTES) {
          if (bufLen >= MAX_CMDLINE_BUFFER_BYTES) return null;
          nextLen = MAX_CMDLINE_BUFFER_BYTES;
        }
        bufLen = nextLen;
      } finally {
        Marshal.FreeHGlobal(buf);
      }
    }
    return null;
  }

  private static ClawdWin32ProbeResult ProbeProcess(int pid) {
    ClawdWin32ProbeResult res = new ClawdWin32ProbeResult();
    if (pid <= 0) {
      res.NotFound = true;
      return res;
    }
    IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (hProc == IntPtr.Zero) {
      int err = Marshal.GetLastWin32Error();
      res.NotFound = (err == ERROR_INVALID_PARAMETER);
      return res;
    }
    try {
      int ppid;
      if (!TryGetParentPid(hProc, pid, out ppid)) return res;
      long fullTicks;
      TryGetCreationTicks(hProc, out fullTicks);
      res.Found = true;
      res.ParentProcessId = ppid;
      res.Name = TryGetProcessNameFromHandle(hProc);
      res.CommandLine = TryGetCommandLine(hProc);
      res.FullCreateTicks = fullTicks;
      return res;
    } finally {
      CloseHandle(hProc);
    }
  }

  public static ClawdWin32WalkResult WalkWithProbe(
    int startPid,
    int maxDepth,
    Func<int, ClawdWin32ProbeResult> probe,
    string fgHwnd,
    int fgPid,
    string fgClass,
    string fgProcessName
  ) {
    List<ClawdWin32Proc> list = new List<ClawdWin32Proc>();
    Dictionary<int, bool> visited = new Dictionary<int, bool>();
    bool selfNotFound = false;

    if (startPid > 0 && maxDepth > 0 && probe != null) {
      int curPid = startPid;
      long prevChildCreateTicks = 0;
      ClawdWin32Proc prevChild = null;

      for (int depth = 0; depth < maxDepth; depth++) {
        if (curPid <= 0 || visited.ContainsKey(curPid)) {
          if (prevChild != null) prevChild.ParentProcessId = 0;
          break;
        }

        ClawdWin32ProbeResult info = probe(curPid);
        if (info == null || !info.Found) {
          if (depth == 0 && info != null && info.NotFound) selfNotFound = true;
          if (prevChild != null) prevChild.ParentProcessId = 0;
          break;
        }

        if (prevChild != null && !IsValidParentEdge(prevChildCreateTicks, info.FullCreateTicks)) {
          prevChild.ParentProcessId = 0;
          break;
        }

        visited[curPid] = true;
        int rawPpid = info.ParentProcessId;
        int nextPid = (rawPpid > 1 && rawPpid != curPid && !visited.ContainsKey(rawPpid)) ? rawPpid : 0;

        ClawdWin32Proc node = new ClawdWin32Proc();
        node.ProcessId = curPid;
        node.ParentProcessId = nextPid;
        node.Name = info.Name ?? "";
        node.CommandLine = info.CommandLine;
        node.StartIdentity = ToLeaseStartIdentity(info.FullCreateTicks);
        list.Add(node);

        if (nextPid <= 0) break;

        prevChild = node;
        prevChildCreateTicks = info.FullCreateTicks;
        curPid = nextPid;
      }
    }

    ClawdWin32WalkResult result = new ClawdWin32WalkResult();
    result.Processes = list.ToArray();
    result.SelfNotFound = selfNotFound;
    result.ForegroundHwnd = fgHwnd;
    result.ForegroundPid = fgPid;
    result.ForegroundClassName = fgClass ?? "";
    result.ForegroundProcessName = fgProcessName ?? "";
    return result;
  }

  public static ClawdWin32WalkResult Walk(int startPid, int maxDepth) {
    IntPtr fg = GetForegroundWindow();
    if (fg != IntPtr.Zero) {
      IntPtr root = GetAncestor(fg, 2);
      if (root != IntPtr.Zero) fg = root;
    }
    string fgHwnd = fg == IntPtr.Zero ? null : fg.ToInt64().ToString(CultureInfo.InvariantCulture);
    int fgPid = 0;
    string fgClass = "";
    string fgProcessName = "";
    if (fg != IntPtr.Zero) {
      StringBuilder sb = new StringBuilder(256);
      int len = GetClassName(fg, sb, sb.Capacity);
      if (len > 0) fgClass = sb.ToString(0, len);
      // Match src/win-foreground-terminal.js: check window class first so
      // non-WT foreground windows never trigger an extra OpenProcess syscall.
      if (string.Equals(fgClass, "${WINDOWS_TERMINAL_WINDOW_CLASS}", StringComparison.OrdinalIgnoreCase)) {
        uint rawFgPid = 0;
        GetWindowThreadProcessId(fg, out rawFgPid);
        if (rawFgPid > 0 && rawFgPid <= (uint)int.MaxValue) {
          fgPid = (int)rawFgPid;
          fgProcessName = TryGetProcessName(fgPid);
        }
      }
    }
    return WalkWithProbe(startPid, maxDepth, ProbeProcess, fgHwnd, fgPid, fgClass, fgProcessName);
  }
}
`;

const MAX_WINDOWS_INT32_PID = 0x7fffffff;

function normalizeWindowsWalkPid(value: number) {
  return Number.isInteger(value) && value > 0 && value <= MAX_WINDOWS_INT32_PID ? value : 0;
}

function normalizeWindowsWalkDepth(value: number) {
  return Number.isInteger(value) && value > 0 ? Math.min(value, 64) : 8;
}

function buildWindowsProcessSnapshotScript(startPid: number, maxDepth = 8) {
  const safeStartPid = normalizeWindowsWalkPid(startPid);
  const safeMaxDepth = normalizeWindowsWalkDepth(maxDepth);
  return `
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}
$typeDef = @'
${WINDOWS_PROCESS_SNAPSHOT_TYPE_DEF}
'@
if (-not ("ClawdWin32" -as [type])) {
  Add-Type -TypeDefinition $typeDef
}
$walk = [ClawdWin32]::Walk(${safeStartPid}, ${safeMaxDepth})
[pscustomobject]@{
  processes = @($walk.Processes)
  selfNotFound = [bool]$walk.SelfNotFound
  foreground = [pscustomobject]@{
    hwnd = $walk.ForegroundHwnd
    pid = $walk.ForegroundPid
    className = $walk.ForegroundClassName
    processName = $walk.ForegroundProcessName
  }
} | ConvertTo-Json -Compress -Depth 4
`;
}

function getWindowsProcessSnapshot(startPid: number): Map<number, WinProcessRecord> {
  try {
    const raw = childProcess.execFileSync(
      "powershell.exe",
      [
        "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command",
        buildWindowsProcessSnapshotScript(startPid, PROCESS_TREE_MAX_DEPTH),
      ],
      { encoding: "utf8", timeout: 3000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }
    );
    const parsed = JSON.parse(raw);
    if (parsed?.selfNotFound === true) return new Map();
    const rows = Array.isArray(parsed?.processes) ? parsed.processes : [parsed?.processes];
    const map = new Map<number, WinProcessRecord>();
    for (const proc of rows) {
      const pid = normalizeWindowsWalkPid(proc?.ProcessId);
      if (!pid) continue;
      const rawName = typeof proc.Name === "string" ? proc.Name : "";
      const ppid = normalizeWindowsWalkPid(proc.ParentProcessId);
      map.set(pid, { rawName, name: normalizeProcessName(rawName), ppid });
    }
    return map.has(startPid) ? map : new Map();
  } catch {
    return new Map();
  }
}

function getUnixProcessInfo(pid: number): ProcessInfo | null {
  try {
    const raw = childProcess.execFileSync(
      "ps",
      ["-o", "ppid=", "-o", "comm=", "-p", String(pid)],
      { encoding: "utf8", timeout: 1000, windowsHide: true }
    ).trim();
    if (!raw) return null;
    const match = raw.match(/^(\d+)\s+(.+)$/);
    if (!match) return null;
    const ppid = Number(match[1]);
    if (!Number.isFinite(ppid) || ppid <= 0) return null;
    const rawName = match[2].trim();
    return { pid, ppid: Math.floor(ppid), name: normalizeProcessName(rawName), rawName };
  } catch {
    return null;
  }
}

// Only the Windows cache uses complete to schedule its next query.
function resolveProcessChain(winSnapshot: Map<number, WinProcessRecord> | null) {
  const pidChain: number[] = [];
  const entries: Array<{ pid: number; name: string; isTerminal: boolean; isEditor: boolean }> = [];
  let editor: "code" | "cursor" | undefined;
  let pid = process.pid;
  let stopReason: "depth" | "boundary" | "root" | "missing" = "depth";
  const { terminalNames, systemBoundary, editorByProcess } = getPlatformProcessConfig();

  for (let depth = 0; depth < PROCESS_TREE_MAX_DEPTH; depth++) {
    let info: ProcessInfo | null;
    if (winSnapshot) {
      const snap = winSnapshot.get(pid);
      info = snap ? { pid, ppid: snap.ppid, name: snap.name, rawName: snap.rawName } : null;
    } else {
      info = getUnixProcessInfo(pid);
    }
    if (!info) {
      stopReason = "missing";
      break;
    }
    pidChain.push(info.pid);

    const editorName = detectEditor(info.rawName || info.name, editorByProcess);
    if (!editor && editorName) editor = editorName;
    entries.push({
      pid: info.pid,
      name: info.name,
      isTerminal: terminalNames.has(info.name),
      isEditor: Boolean(editorName),
    });

    if (systemBoundary.has(info.name)) {
      stopReason = "boundary";
      break;
    }
    // Reaching the depth limit counts as complete, even if the last node is a root.
    if (depth + 1 === PROCESS_TREE_MAX_DEPTH) break;
    if (!info.ppid || info.ppid === pid) {
      stopReason = "root";
      break;
    }
    pid = info.ppid;
  }
  // The installer replaces this file before the core, so an older core may still be loaded.
  const sourcePid = typeof core.pickSourcePid === "function"
    ? core.pickSourcePid(entries, process.platform)
    : entries.find((entry) => entry.isTerminal || entry.isEditor)?.pid ?? 0;

  return {
    value: {
      sourcePid: sourcePid || undefined,
      pidChain: pidChain.length > 0 ? pidChain : [process.pid],
      editor,
    },
    complete: Boolean(sourcePid) || stopReason === "boundary" || stopReason === "depth",
  };
}

function getWindowsProcessChain(at: number, now: () => number): ProcessChain {
  if (windowsProcessChainCache && at < windowsProcessChainCache.nextCheckAt) {
    return windowsProcessChainCache.value;
  }

  const snapshot = getWindowsProcessSnapshot(process.pid);
  const completedAt = now();
  const resolved = snapshot.has(process.pid) ? resolveProcessChain(snapshot) : null;
  // A failed read gives us no reason to replace the last observed chain.
  const value = resolved?.value ?? windowsProcessChainCache?.value ?? { pidChain: [process.pid] };
  const retryDelay = resolved?.complete ? 0 : Math.min(
    Math.max(WINDOWS_PROCESS_RETRY_MS, (windowsProcessChainCache?.retryDelay ?? 0) * 2),
    WINDOWS_PROCESS_REFRESH_MS
  );
  windowsProcessChainCache = {
    value,
    nextCheckAt: completedAt + (resolved?.complete ? WINDOWS_PROCESS_REFRESH_MS : retryDelay),
    retryDelay,
  };
  return value;
}

function getProcessMetadata(now = () => performance.now()): ProcessMetadata {
  const at = now();
  if (processMetadataCache && at - processMetadataCache.at < PROCESS_METADATA_TTL_MS) {
    return processMetadataCache.value;
  }

  const chain = process.platform === "win32"
    ? getWindowsProcessChain(at, now)
    : resolveProcessChain(null).value;

  let tmuxSocket: string | undefined;
  let tmuxClient: string | undefined;
  if (process.env.TMUX) {
    const socketPath = process.env.TMUX.split(",")[0];
    if (socketPath && socketPath.startsWith("/") && socketPath.length <= 4096 && !/[\0\r\n]/.test(socketPath)) {
      tmuxSocket = socketPath;
    }
    if (process.env.TMUX_PANE) {
      try {
        const { execFileSync } = require("child_process");
        const raw = execFileSync("tmux", ["list-clients", "-t", process.env.TMUX_PANE, "-F", "#{client_tty}"],
          { encoding: "utf8", timeout: 500 });
        const target = String(raw || "").split("\n").map((s) => s.trim()).find(Boolean);
        if (target && target.length <= 256 && !target.startsWith("-") && /^[\w./:-]+$/.test(target)) {
          tmuxClient = target;
        }
      } catch {}
    }
  }

  const value: ProcessMetadata = {
    cwd: process.cwd(),
    ...chain,
    tmuxSocket,
    tmuxClient,
  };
  processMetadataCache = { at, value };
  return value;
}

export default function clawdOmpExtension(omp: ExtensionAPI): void {
  core.attach(omp, {
    shouldReport: (ctx: ExtensionContext) => core.shouldReport(ctx),
    buildPayload: ({ state, event, nativeEvent, ctx }: {
      state: string;
      event: string;
      nativeEvent: ExtensionEvent;
      ctx: ExtensionContext;
    }) => core.buildPayload({
      state,
      event,
      nativeEvent,
      ctx,
      metadata: getProcessMetadata(),
      agentPid: process.pid,
    }),
    postState,
  });
}
