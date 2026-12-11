// Clawd on Desk — opencode-family plugin core
//
// Shared runtime for opencode-derived hosts (opencode, mimocode, …). Runs
// inside the host process (Bun CLI/TUI or Node-based Desktop sidecar) and forwards session/tool events to
// the Clawd loopback server (runtime.json, then legacy 23333-23337).
//
// This module is IMPORTED by the thin per-agent entries
// (hooks/opencode-plugin/index.mjs, hooks/mimocode-plugin/index.mjs) and is
// never registered as a plugin directory itself, so — unlike the entries — it
// may freely use named exports (#413 only constrains the entry module, whose
// namespace the host's legacy loader iterates with Object.values()).
//
// Each entry calls createOpencodeFamilyPlugin() exactly ONCE at module
// evaluation ("one state instance per entry-module evaluation"). Re-creating
// per plugin invocation would wipe the dedup/parent maps, leak the previous
// reverse bridge (it has no production shutdown path — the server dies with
// the host process), and strand in-flight permission requests that hold the
// old bridge URL/token.
//
// Design invariants (unchanged from the original opencode plugin):
//   - Zero dependencies (runtime fetch + Node built-ins + Bun.serve when present)
//   - fire-and-forget: event hook never awaits the fetch, so slow/broken Clawd
//     cannot stall the host
//   - same-state dedup — consecutive identical states skip POST
//   - self-healing state port discovery: cache hit skips I/O; on miss we read
//     runtime.json, then fall back to a full SERVER_PORTS scan
//
// Phase 2 bridge (permission replies):
//   Default TUI: the host does NOT bind an external HTTP listener (verified via
//   Phase 2 Spike — ctx.serverUrl is a phantom URL, ctx.client.fetch is bound
//   to Server.Default().fetch() in-process), so calls back to the host never
//   leave the Bun process. Under `opencode serve` / `opencode web` (including
//   `--hostname 0.0.0.0`) Server.url is the real listening address instead, so
//   ctx.client becomes an ordinary HTTP client and every call back to the host
//   is a real request routed by the host process's Bun fetch — which honors
//   HTTP_PROXY / NO_PROXY and does NOT auto-bypass the proxy for 127.0.0.1,
//   localhost or 0.0.0.0. A user NO_PROXY that lists only localhost/127.0.0.1
//   therefore hands requests to a wildcard listen address to a proxy that may
//   not be able to route them back to this machine; resolveLoopbackBaseUrl()
//   rewrites the wildcard host to loopback per call (0.0.0.0 → 127.0.0.1,
//   [::] → [::1]) so replies take the same 127.0.0.1 path the plugin's own
//   Clawd POSTs use.
//   Clawd cannot call the host's REST API directly from outside the process in
//   either mode: the default TUI binds no listener Clawd could reach, and under
//   `serve` / `web` Clawd neither knows the listen address nor holds the server
//   password. So both modes go through a tiny loopback bridge started here:
//   Clawd POSTs decisions to the bridge, and the bridge calls
//   ctx.client._client.post() — the same router that `opencode serve` exposes
//   externally. CLI/TUI uses Bun.serve(); Desktop's Electron utilityProcess runs
//   the sidecar under Node, so it uses node:http with the same Web Request
//   handler. A random 32-byte hex token gates the bridge endpoint since
//   localhost TCP is visible to any process on the machine. Permission POSTs
//   never send that token to a scanned/cached responder: they require the live,
//   owner-only runtime.json target. This is a same-OS-user trust boundary, not
//   isolation from another malicious process already running as the same user.

import { readFileSync, writeFileSync, mkdirSync, lstatSync, statSync, realpathSync, promises as fsp } from "fs";
import { homedir, platform } from "os";
import { join, dirname, basename, posix, win32 } from "path";
import { fileURLToPath } from "url";
import { randomBytes, timingSafeEqual, createHash } from "crypto";
import { execFileSync, execSync } from "child_process";
import { createServer as createHttpServer } from "http";
import {
  getEventSessionInfo,
  getEventSessionId,
  getEventParentSessionId,
  shouldDropMappedEventWithoutSessionId,
  createSessionIdHelpers,
} from "./session-ids.mjs";

const CLAWD_DIR = join(homedir(), ".clawd");
const RUNTIME_CONFIG_PATH = join(CLAWD_DIR, "runtime.json");
const SERVER_PORTS = [23333, 23334, 23335, 23336, 23337];
const STATE_PATH = "/state";
const CLAWD_SERVER_HEADER = "x-clawd-server";
const CLAWD_SERVER_ID = "clawd-on-desk";
const CLAWD_METADATA_ACCEPTED_HEADER = "x-clawd-metadata-accepted";
// Provider limit lookups are in-process HTTP roundtrips to the host's own
// server; cache positive model limits so the per-message.updated resolution
// never spams the host router (60s TTL matches antigravity-context-usage.js).
const CONTEXT_LIMIT_CACHE_MS = 60 * 1000;
// Purge context-usage dedup entries for dead sessions once this many are
// tracked, so long-lived hosts (days of sessions) stay bounded even though
// _lastStatePerSession itself is intentionally unbounded.
const MAX_CONTEXT_USAGE_ENTRIES = 1024;
// Resume hydration reads one recent page. Bootstrap examines at most 20
// directory-owned root sessions; it never creates Clawd lifecycle activity.
const CONTEXT_HISTORY_LIMIT = 20;
const CONTEXT_BOOTSTRAP_LIMIT = 20;
const CONTEXT_HISTORY_TIMEOUT_MS = 2000;
const CONTEXT_HISTORY_RETRY_MS = 30 * 1000;
const CONTEXT_HISTORY_MAX_CONCURRENT = 4;
// Fire-and-forget: the IIFE never blocks the event hook's return value, so a
// generous timeout is safe. 200ms was too tight when Clawd's IPC roundtrip
// (main → renderer → main) ran under load and silently timed out.
const POST_TIMEOUT_MS = 1000;
// A native host reply is a completion signal for an already-forwarded
// permission. Retry only long enough to cover a transient Clawd restart; the
// request-scoped queue keeps every attempt behind the original asked POST.
const PERMISSION_LIFECYCLE_MAX_ATTEMPTS = 3;
const PERMISSION_LIFECYCLE_RETRY_DELAYS_MS = [100, 400];
// Keep one in-flight request plus a bounded pending suffix for each session.
// A localhost process can accept fetches without answering, and OpenCode keeps
// emitting events while that request waits. Without a hard cap, even an
// explicitly serialized queue retains an unbounded chain of payloads/promises.
const STATE_POST_MAX_PENDING = 32;
const BRIDGE_MAX_BODY_BYTES = 64 * 1024;

// Orca hosts its terminals in a detached daemon that the process walk below can
// never reach, so the pane key from the environment is the only handle on the tab
// that has to come forward. Derived per POST rather than during the walk so it
// survives the events where the walk has not finished or failed. Duplicated
// rather than imported because this plugin ships standalone; NESTED_TERMINAL_ENV
// in hooks/shared-process.js carries the reasoning for each entry.
const NESTED_TERMINAL_ENV = ["WT_SESSION", "ALACRITTY_WINDOW_ID", "WEZTERM_PANE", "KITTY_WINDOW_ID",
  "KONSOLE_VERSION", "GNOME_TERMINAL_SCREEN", "ConEmuPID", "TMUX", "STY", "ZELLIJ"];

export function orcaPaneKeyFromEnv(env = process.env) {
  if (!env || env.TERM_PROGRAM !== "Orca") return null;
  if (NESTED_TERMINAL_ENV.some((key) => env[key])) return null;
  const paneKey = String(env.ORCA_PANE_KEY || "").trim();
  if (!paneKey || paneKey.length > 256 || !/^[\w-]+:[\w-]+$/.test(paneKey)) return null;
  return paneKey;
}

// Runtime-port readers are shared verbatim by the v1 event-hook runtime and the
// v2 service runtime (createOpencodeFamilyPluginV2 below). They live at module
// scope so the strict permission-target checks cannot drift between the two
// runtimes. Any change here must keep satisfying the
// opencode-family-core.test.js owner-only / live-owner fail-closed matrix.
function normalizeLocalPort(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !/^[1-9][0-9]{0,4}$/.test(value))) return null;
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

// Yield the cache before reading disk. A failed cached request resumes here,
// rereads runtime in the SAME delivery, then scans only the legacy ports.
function* localPortCandidates(cached) {
  const seen = new Set();
  const first = normalizeLocalPort(cached);
  if (first) { seen.add(first); yield first; }
  for (const port of [readRuntimePort(), ...SERVER_PORTS]) {
    if (port && !seen.has(port)) { seen.add(port); yield port; }
  }
}

export function readRuntimePort() {
  try {
    const raw = JSON.parse(readFileSync(RUNTIME_CONFIG_PATH, "utf8"));
    const port = normalizeLocalPort(raw && raw.port);
    if (raw?.app === CLAWD_SERVER_ID && port) return port;
  } catch {}
  return null;
}

// Permission payloads contain the one-time reverse-bridge bearer token (v1)
// and an awaited blocking decision (v2). A full port scan is acceptable for
// state telemetry, but must never disclose either to an arbitrary listener
// which merely copies Clawd's static response header. Pin permission delivery
// to the runtime identity written by a live Clawd process, and require
// owner-only bytes on POSIX.
export function readPermissionRuntimePort() {
  try {
    const stats = lstatSync(RUNTIME_CONFIG_PATH);
    if (!stats.isFile() || stats.isSymbolicLink()) return null;
    if (platform() !== "win32") {
      if (typeof process.getuid === "function" && stats.uid !== process.getuid()) return null;
      if ((stats.mode & 0o077) !== 0) return null;
    }

    const raw = JSON.parse(readFileSync(RUNTIME_CONFIG_PATH, "utf8"));
    const port = normalizeLocalPort(raw && raw.port);
    const ownerPid = raw && raw.ownerPid;
    if (raw?.app !== CLAWD_SERVER_ID) return null;
    if (!port) return null;
    if (!Number.isInteger(ownerPid) || ownerPid <= 0) return null;
    try {
      process.kill(ownerPid, 0);
    } catch (err) {
      // EPERM still proves that a process owns the PID; ESRCH/unknown does
      // not prove the runtime writer is alive, so fail closed.
      if (!err || err.code !== "EPERM") return null;
    }
    return port;
  } catch {}
  return null;
}


// Process tree walk config — mirrors hooks/clawd-hook.js exactly, minus the
// Claude-specific detection. See docs/plans/plan-opencode-integration.md Phase 4.
// Spike confirmed (2026-04-05): plugin runs in-process with the host, so walk
// starts at process.pid. Observed chains on Windows:
//   WT:         <host>.exe → node.exe → powershell.exe → windowsterminal.exe
//   Antigravity: <host>.exe → node.exe → pwsh.exe → antigravity.exe(×2) → explorer.exe
const TERMINAL_NAMES_WIN = new Set([
  "windowsterminal.exe", "cmd.exe", "powershell.exe", "pwsh.exe",
  "code.exe", "alacritty.exe", "wezterm-gui.exe", "mintty.exe",
  "conemu64.exe", "conemu.exe", "hyper.exe", "tabby.exe",
  "antigravity.exe", "warp.exe", "iterm.exe", "ghostty.exe",
]);
// Desktop hosts embed/launch the opencode process but may themselves have been
// started from an editor terminal. Once the walk enters one of these Electron
// process groups, keep the outermost same-name host and stop before escaping to
// the PowerShell/Code process that launched the app.
const GUI_HOST_NAMES_WIN = new Set(["openchamber.exe"]);
const TERMINAL_NAMES_MAC = new Set([
  "terminal", "iterm2", "alacritty", "wezterm-gui", "kitty",
  "hyper", "tabby", "warp", "ghostty",
]);
const TERMINAL_NAMES_LINUX = new Set([
  "gnome-terminal", "kgx", "konsole", "xfce4-terminal", "tilix",
  "alacritty", "wezterm", "wezterm-gui", "kitty", "ghostty",
  "xterm", "lxterminal", "terminator", "tabby", "hyper", "warp",
  "t3code",
]);
const SYSTEM_BOUNDARY_WIN = new Set(["explorer.exe", "services.exe", "winlogon.exe", "svchost.exe"]);
const SYSTEM_BOUNDARY_MAC = new Set(["launchd", "init", "systemd"]);
const SYSTEM_BOUNDARY_LINUX = new Set(["systemd", "init"]);
// Editor detection drives URI-scheme tab focus (code://, cursor://) in Clawd.
// Antigravity is NOT listed here — it's treated as a plain terminal window.
const EDITOR_MAP_WIN = { "code.exe": "code", "cursor.exe": "cursor" };
const EDITOR_MAP_MAC = { "code": "code", "cursor": "cursor" };
const EDITOR_MAP_LINUX = { "code": "code", "cursor": "cursor", "code-insiders": "code" };

export function resolveWindowsStableProcess(startPid, snapshot) {
  let pid = Number(startPid) || 0;
  let lastGoodPid = pid;
  let terminalPid = null;
  let guiHostPid = null;
  let detectedEditor = null;
  const pidChain = [];

  for (let i = 0; i < 10 && pid && pid > 1; i++) {
    const info = snapshot && snapshot.get(pid);
    if (!info) break;
    const name = String(info.name || "").toLowerCase();
    const parentPid = Number(info.ppid) || 0;

    // We have already reached the embedded app's outermost same-name process.
    // Do not let an editor/terminal used only to launch the GUI steal focus.
    if (guiHostPid && !GUI_HOST_NAMES_WIN.has(name)) break;

    pidChain.push(pid);
    if (!detectedEditor && EDITOR_MAP_WIN[name]) detectedEditor = EDITOR_MAP_WIN[name];
    if (SYSTEM_BOUNDARY_WIN.has(name)) break;
    if (GUI_HOST_NAMES_WIN.has(name)) guiHostPid = pid;
    else if (TERMINAL_NAMES_WIN.has(name)) terminalPid = pid;
    lastGoodPid = pid;
    if (!parentPid || parentPid === pid || parentPid <= 1) break;
    pid = parentPid;
  }

  return {
    stablePid: guiHostPid || terminalPid || lastGoodPid,
    pidChain,
    detectedEditor,
  };
}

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

function normalizeWindowsWalkPid(value) {
  return Number.isInteger(value) && value > 0 && value <= MAX_WINDOWS_INT32_PID ? value : 0;
}

function normalizeWindowsWalkDepth(value) {
  return Number.isInteger(value) && value > 0 ? Math.min(value, 64) : 8;
}

function buildWindowsProcessSnapshotScript(startPid, maxDepth = 8) {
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

export function parseWindowsProcessSnapshot(raw, startPid) {
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.selfNotFound === true) return new Map();
    const rows = Array.isArray(parsed?.processes) ? parsed.processes : [parsed?.processes];
    const map = new Map();
    for (const proc of rows) {
      const pid = normalizeWindowsWalkPid(proc?.ProcessId);
      if (!pid) continue;
      map.set(pid, {
        name: typeof proc.Name === "string" ? proc.Name.toLowerCase() : "",
        ppid: normalizeWindowsWalkPid(proc.ParentProcessId),
      });
    }
    return map.has(startPid) ? map : new Map();
  } catch {
    return new Map();
  }
}

function getWindowsProcessSnapshot(startPid) {
  try {
    const out = execFileSync(
      "powershell.exe",
      [
        "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command",
        buildWindowsProcessSnapshotScript(startPid, 10),
      ],
      { encoding: "utf8", timeout: 3000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }
    );
    return parseWindowsProcessSnapshot(out, startPid);
  } catch {
    return new Map();
  }
}

// Normalize ctx.serverUrl into a string with a trailing slash. The host passes
// a URL object in practice but we coerce defensively in case future versions
// hand us a plain string. Trailing slash lets Clawd concat cleanly:
//   `${server_url}permission/${request_id}/reply`
function normalizeServerUrl(raw) {
  if (!raw) return "";
  const s = String(raw);
  return s.endsWith("/") ? s : s + "/";
}

// Read ctx.client's configured baseUrl, or null when the client/config is
// unavailable or malformed. Never throws at the host — a missing configuration
// is treated exactly like "leave the client alone".
function readClientBaseUrl(client) {
  try {
    const config = client && client._client && typeof client._client.getConfig === "function"
      ? client._client.getConfig()
      : null;
    return config && typeof config.baseUrl === "string" && config.baseUrl ? config.baseUrl : null;
  } catch {
    return null;
  }
}

// #1065: under `opencode serve` / `opencode web` the host hands the plugin a
// real HTTP client whose baseUrl is the *listening* address. Connecting to a
// wildcard (0.0.0.0 / [::]) can reach the local machine directly, but it is a
// listen address, not a destination: when the host process sets HTTP_PROXY, Bun
// routes such requests through the proxy, and neither wildcard is auto-bypassed
// by a NO_PROXY that only lists localhost/127.0.0.1 — and the proxy may not be
// able to route the request back here. The plugin already POSTs to Clawd over
// 127.0.0.1, so a wildcard baseUrl is rewritten to loopback per call to take
// the same path. Every other host (including the TUI's in-process placeholder
// `localhost`) is left untouched.
// A concrete LAN bind (e.g. `--hostname 192.168.1.5`) is deliberately NOT
// rewritten: the server may not be listening on loopback, so a proxied host
// must add that address to NO_PROXY itself.
// Returns the per-call baseUrl override, or null when no rewrite is needed.
export function resolveLoopbackBaseUrl(client) {
  const configured = readClientBaseUrl(client);
  if (!configured) return null;
  let url;
  try { url = new URL(configured); } catch { return null; }
  let host;
  if (url.hostname === "0.0.0.0") host = "127.0.0.1";
  else if (url.hostname === "[::]") host = "[::1]";
  else return null;
  url.hostname = host;
  const rewritten = url.toString();
  // HeyApi joins the baseUrl and the route path directly, so drop any trailing
  // slash (the same normalization mergeConfigs applies) to avoid `//permission`.
  return rewritten.endsWith("/") ? rewritten.slice(0, -1) : rewritten;
}

// #830 context usage: opencode's message.updated events carry the session
// message on event.properties.info (a Message object). Only assistant
// messages carry tokens, and only once the step finishes: { input, output,
// reasoning, cache: { read, write } }. The host's own "Context view" shows
// the component sum INCLUDING reasoning (cache read + write, no `total` —
// `total` is an internal SessionV1 aggregate, never a message-token field),
// and Clawd mirrors that exact figure. Values are coerced like
// hooks/antigravity-context-usage.js (hosts may deliver JSON numbers as
// strings). Returns null when the payload has no usable numbers.
export function extractContextUsageUsed(tokens) {
  if (!tokens || typeof tokens !== "object") return null;
  const parts = [tokens.input, tokens.output, tokens.reasoning]
    .filter((v) => v != null && Number.isFinite(Number(v)))
    .map(Number);
  const cache = tokens.cache;
  let cacheNum = 0;
  if (cache != null) {
    if (Number.isFinite(Number(cache))) {
      cacheNum = Number(cache);
    } else if (typeof cache === "object") {
      if (cache.read != null && Number.isFinite(Number(cache.read))) cacheNum += Number(cache.read);
      if (cache.write != null && Number.isFinite(Number(cache.write))) cacheNum += Number(cache.write);
    }
  }
  if (parts.length === 0 && cache == null) return null;
  return parts.reduce((a, b) => a + b, 0) + cacheNum;
}

// #1026 managed-layout inert gate.
//
// A managed generation under <home>/.clawd/integrations/opencode-family/<agent>/
// homes/<configHash>/generations/<bundleHash>/opencode-family-plugin/core.mjs
// is only "live" while its target owner record exists and points back at a
// still-present app source marker. If Clawd is deleted/moved without cleanup,
// the copied core must go inert — BEFORE the debug log is truncated, the PID
// tree is walked, the reverse bridge is started or any event handler is
// registered. This runs inside the host-invoked initializer, so the entry
// module still default-exports exactly one callable function (#413).
const MANAGED_TARGET_OWNER_LITERAL = "clawd-on-desk.opencode-family.target";
const MANAGED_CORE_LAYOUT_RE = /\/generations\/([0-9a-f]{64})\/opencode-family-plugin\/core\.mjs$/i;
const MANAGED_KNOWN_PATH_LIMIT = 16;

function managedIsAbsolute(value) {
  const normalized = String(value || "").replace(/\\/g, "/");
  return normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//");
}

// Full standalone owner validation for the copied runtime gate. Mirrors the
// installer/Doctor schema: a missing or corrupt record must go inert BEFORE any
// side effect. Returns null when live, or { reason, released } otherwise.
function managedOwnerProblem(owner, agentHome, config) {
  if (!owner || typeof owner !== "object" || Array.isArray(owner)) return { reason: "owner-record-shape" };
  if (owner.owner !== MANAGED_TARGET_OWNER_LITERAL || owner.schema !== 1) return { reason: "owner-record-foreign" };
  if (config.agentId && owner.agentId !== config.agentId) return { reason: "owner-agent-mismatch" };

  const expectedHash = basename(agentHome).toLowerCase();
  if (typeof owner.configDirHash !== "string" || !/^[0-9a-f]{64}$/.test(owner.configDirHash)) {
    return { reason: "owner-config-hash-malformed" };
  }
  if (owner.configDirHash.toLowerCase() !== expectedHash) {
    return { reason: "owner-config-hash-mismatch" };
  }
  if (typeof owner.canonicalConfigDir !== "string" || !owner.canonicalConfigDir
      || !managedIsAbsolute(owner.canonicalConfigDir)) {
    return { reason: "owner-canonical-config-dir" };
  }
  if (createHash("sha256").update(owner.canonicalConfigDir).digest("hex") !== owner.configDirHash) {
    return { reason: "owner-config-hash-inconsistent" };
  }

  if (!Array.isArray(owner.knownRegisteredPaths)
      || owner.knownRegisteredPaths.length > MANAGED_KNOWN_PATH_LIMIT) {
    return { reason: "owner-known-paths" };
  }
  const seen = new Set();
  for (const value of owner.knownRegisteredPaths) {
    if (typeof value !== "string" || !value || !managedIsAbsolute(value)) {
      return { reason: "owner-known-path-invalid" };
    }
    const canonical = managedCanonicalPath(value);
    if (canonical === null || seen.has(canonical)) return { reason: "owner-known-path-duplicate" };
    seen.add(canonical);
  }

  const root = owner.activeSourceRoot;
  const marker = owner.activeSourceMarker;
  if (root === null || root === undefined) {
    if (marker !== null && marker !== undefined) return { reason: "owner-released-pairing" };
    return { reason: "owner-record-released", released: true };
  }
  if (typeof root !== "string" || !root || !managedIsAbsolute(root)) return { reason: "owner-source-root" };
  if (typeof marker !== "string" || !marker || !managedIsAbsolute(marker)) return { reason: "owner-source-marker" };

  const pluginDirName = typeof config.pluginDirName === "string" && config.pluginDirName
    ? config.pluginDirName
    : (typeof config.hookSource === "string" ? config.hookSource : "");
  if (!pluginDirName) return { reason: "owner-plugin-dir-unknown" };
  const fold = platform() === "win32" ? (value) => value.toLowerCase() : (value) => value;
  const markerSlashed = marker.replace(/\\/g, "/");
  if (fold(markerSlashed.slice(markerSlashed.lastIndexOf("/") + 1)) !== "index.mjs") {
    return { reason: "source-marker-shape" };
  }
  const markerDir = markerSlashed.slice(0, markerSlashed.lastIndexOf("/"));
  if (fold(markerDir.slice(markerDir.lastIndexOf("/") + 1)) !== fold(pluginDirName)) {
    return { reason: "source-marker-plugin-dir" };
  }
  const markerRoot = markerDir.slice(0, markerDir.lastIndexOf("/"));
  if (managedCanonicalPath(markerRoot) !== managedCanonicalPath(root)) {
    return { reason: "source-marker-root-mismatch" };
  }
  return null;
}

// Standalone canonical identity (the copied core cannot import Clawd modules).
// realpath resolves aliases; failure falls back to the lexical form, which is
// fine here because liveness already requires the marker to be a real file.
function managedCanonicalPath(value) {
  if (typeof value !== "string" || !value) return null;
  let resolved = value;
  try {
    resolved = typeof realpathSync.native === "function" ? realpathSync.native(value) : realpathSync(value);
  } catch {
    resolved = value;
  }
  let normalized = String(resolved).replace(/\\/g, "/");
  while (normalized.length > 1 && normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  return platform() === "win32" ? normalized.toLowerCase() : normalized;
}

export function evaluateManagedLayoutGate(metaUrl, config = {}) {
  let corePath;
  try {
    corePath = fileURLToPath(metaUrl);
  } catch {
    return { mode: "source-direct", reason: "unresolvable-url" };
  }
  const normalized = String(corePath).replace(/\\/g, "/");
  if (!MANAGED_CORE_LAYOUT_RE.test(normalized)) return { mode: "source-direct" };

  // core.mjs → <gen>/opencode-family-plugin/core.mjs; owner.json lives three
  // parent directories up at homes/<configHash>/owner.json.
  const pluginDir = dirname(corePath);
  const genDir = dirname(pluginDir);
  const generationsDir = dirname(genDir);
  const agentHome = dirname(generationsDir);
  const ownerPath = join(agentHome, "owner.json");

  let owner;
  try {
    const text = readFileSync(ownerPath, "utf8");
    owner = JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text);
  } catch {
    return { mode: "inert", reason: "owner-record-missing", ownerPath };
  }
  // Full owner-schema validation (literal/schema/agent, 64-hex target hash,
  // absolute self-consistent canonicalConfigDir, bounded absolute history,
  // source pairing, exact marker structure) BEFORE any side effect.
  const problem = managedOwnerProblem(owner, agentHome, config);
  if (problem) return { mode: "inert", reason: problem.reason, ownerPath };
  // The marker must resolve to the expected regular file. A directory, a
  // dangling symlink, or any non-file must go inert (statSync follows links,
  // so a dangling symlink throws and a directory reports isFile()===false).
  try {
    const markerStat = statSync(owner.activeSourceMarker);
    if (!markerStat || typeof markerStat.isFile !== "function" || !markerStat.isFile()) {
      return { mode: "inert", reason: "source-marker-not-a-file", ownerPath };
    }
  } catch {
    return { mode: "inert", reason: "source-marker-missing", ownerPath };
  }
  return { mode: "managed-live", ownerPath };
}

/**
 * Create one family-plugin instance for a specific agent.
 *
 * The four identity params MUST match the agent's entry in
 * agents/opencode-family.js (a cross-check test asserts they cannot drift).
 * Everything else in this factory is agent-neutral within the opencode-family
 * wire contract.
 *
 * @param {object} config
 * @param {string} config.agentId          e.g. "opencode"
 * @param {string} config.hookSource       e.g. "opencode-plugin"
 * @param {string} config.logFileName      e.g. "opencode-plugin.log"
 * @param {string} config.sessionIdPrefix  e.g. "opencode:"
 * @returns {function} the plugin entrypoint (default-exported by the entry)
 */
export function resolveOpencodeServeAttachUrl(agentId, argv, value) {
  if (agentId !== "opencode" || !Array.isArray(argv)) return null;
  // The native release runs ["opencode", "serve", ...]; the Bun-compiled
  // build observed on Windows runs ["bun", "<embedded>.js", "serve", ...].
  // Only the first real command token counts, so a TUI directory argument can
  // never be mistaken for serve mode.
  const bundledScript = typeof argv[1] === "string" && /\.(?:c|m)?js$/i.test(argv[1]);
  let commandIndex = bundledScript ? 2 : 1;
  // OpenCode v1 accepts its global logging/boolean options before the command.
  // Consume only known options and their values; scanning for any later "serve"
  // would mistake an option value, TUI project, or another command's argument.
  while (commandIndex < argv.length) {
    const option = argv[commandIndex];
    if (option === "--log-level" || option === "--logLevel") {
      if (!/^(?:DEBUG|INFO|WARN|ERROR)$/.test(argv[commandIndex + 1])) return null;
      commandIndex += 2;
    } else if (/^--(?:log-level|logLevel)=(?:DEBUG|INFO|WARN|ERROR)$/.test(option)) {
      commandIndex++;
    } else if (/^--no-(?:print-logs|printLogs|pure)$/.test(option)) {
      // Negated booleans never consume the following token in yargs.
      commandIndex++;
    } else if (/^--(?:print-logs|printLogs|pure)(?:=(?:true|false))?$/.test(option)) {
      commandIndex++;
      if (!option.includes("=") && ["true", "false"].includes(argv[commandIndex])) commandIndex++;
    } else {
      break;
    }
  }
  if (argv[commandIndex] !== "serve") return null;
  try {
    const raw = String(value || "");
    if (!raw || raw.length > 2048 || /[\s\u0000-\u001f\u007f]/u.test(raw)) return null;
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password
      || url.search || url.hash || url.pathname !== "/") return null;
    if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";
    if (url.hostname === "[::]") url.hostname = "[::1]";
    if (url.hostname !== "localhost" && url.hostname !== "[::1]"
      && !/^127(?:\.\d{1,3}){3}$/.test(url.hostname)) return null;
    return url.href;
  } catch { return null; }
}

export function createOpencodeFamilyPlugin(config) {
  const { agentId, hookSource, logFileName, sessionIdPrefix } = config || {};
  for (const [key, value] of Object.entries({ agentId, hookSource, logFileName, sessionIdPrefix })) {
    if (typeof value !== "string" || !value) {
      throw new Error(`createOpencodeFamilyPlugin: ${key} is required`);
    }
  }

  const AGENT_ID = agentId;
  const HOOK_SOURCE = hookSource;
  const DEBUG_LOG_PATH = join(CLAWD_DIR, logFileName);
  const {
    DEFAULT_SESSION_ID,
    normalizeSessionId,
    resolveSessionId,
    isChildSessionId,
  } = createSessionIdHelpers(sessionIdPrefix);

  // Per entry-module factory state (scoped to one host process). OpenCode may
  // invoke this same plugin function once per directory Instance, so every
  // handler returned by those invocations shares this closure.
  let _cachedPort = null;
  // Per-session last-state tracking. Keyed by sessionId so that subagent
  // sessions (spawned by the `task` tool) don't clobber the root session's
  // dedup state. Each value is the last Clawd state sent for that session.
  const _lastStatePerSession = new Map();
  // Per-session /state delivery tails. State bodies are serialized when they
  // are enqueued, then delivered in causal order for that canonical session.
  // Different sessions remain concurrent and /permission never enters this
  // queue.
  const _statePostTailBySession = new Map();
  // Explicit queue state keeps retained work inspectable and bounded. Promise
  // chaining alone looks bounded in the Map while every old closure/payload is
  // still retained by the tail.
  const _statePostQueueBySession = new Map();
  // Fallback session ID for legacy permission.asked events that omit sessionID.
  // Updated on every session.* / message.part.updated event so it stays fresh.
  // Not used for state dedup.
  let _lastSeenSessionId = null;
  let _reqCounter = 0;
  // Phase 3: host subtasks are full child sessions (not subtask parts). When
  // session.created carries event.properties.info.parentID, Clawd treats the
  // child as background/headless work owned by its parent: no HUD/focus/fanout,
  // and child session.idle maps to SessionEnd instead of the root happy path.
  // Root session fallback used for legacy idle/permission association.
  // Child/headless detection is explicit: _sessionParentById is populated
  // from event.properties.info.parentID on session.created.
  let _rootSessionId = null;
  // Phase 3 headless: maps child sessionID → parentID. Populated on
  // session.created (from event.properties.info.parentID), cleaned on
  // session.deleted / server.instance.disposed. Used by buildStateBody()
  // to set headless: true for child sessions and by translateEvent() to
  // map child session.idle → SessionEnd instead of Stop.
  const _sessionParentById = new Map();
  // Authoritative session directory learned from session lifecycle info.
  // Shared by every directory handler returned from this factory product.
  const _sessionDirectoryById = new Map();
  // Fallback ownership for events that omit info.directory. Disposal always
  // consumes this handler binding, including mixed modern/legacy payloads;
  // outbound cwd consumes it only until the host's info-directory latch proves
  // map misses must fail closed.
  const _sessionInstanceDirectoryById = new Map();
  const _attachTargetBySession = new Map();
  // Authoritative session title learned from session lifecycle info.
  // Shared by every handler returned from this factory product.
  const _sessionTitleById = new Map();
  // Compatibility latch: old hosts that never emit info.directory keep the
  // latest-init fallback. Once this host proves it emits bindable session info,
  // a map miss omits cwd rather than forwarding a potentially stale directory.
  let _hostEmitsSessionInfo = false;
  // Process tree walk results — populated once by getStablePid() at init, then
  // read by every POST to /state and /permission. null until first resolution.
  let _stablePid = null;
  let _pidChain = [];
  let _detectedEditor = null;
  let _tmuxSocket = null;
  let _tmuxClient = null;
  // Most recently initialized directory across this shared factory closure.
  // This is only a legacy-host fallback, never authoritative session truth.
  let _lastInitDirectory = "";
  let _instanceTokenCounter = 0;
  const _activeInstanceDirectoryByToken = new Map();
  // #830 context state is scoped to the initialized SDK client/directory
  // instance. A factory product can serve multiple OpenCode Instances whose
  // provider/model IDs overlap but whose configured limits differ.
  const _contextStateByInstance = new Map();
  const _contextLimitCacheByClient = new WeakMap();
  let _contextGenerationCounter = 0;
  // Permission requests outlive the event callback: Clawd replies later over
  // the reverse bridge. OpenCode invokes this factory once per directory, so
  // bind each request to the exact SDK client + directory that emitted it.
  // Using the most recently initialized client here routes interleaved replies
  // into the wrong Instance and produces PermissionNotFound/502.
  const _permissionTargetByRequestId = new Map();
  // asked/replied share one causal delivery tail per request. A Map.delete()
  // cannot cancel a live promise, so tails remove themselves only after
  // settlement and only when their identity is still current.
  const _permissionPostTailByRequestId = new Map();
  // OpenCode V2 loads one plugin instance per location and fans every event
  // out to all of them, so the same permission.asked arrives once per
  // instance. A request must produce exactly ONE Clawd bubble: the first
  // delivery owns it and later duplicates are dropped. Completion delivery
  // stays untouched — a duplicate permission.replied is an idempotent cleanup
  // delivery by contract (see opencode-family-bridge.test.js).
  const _permissionAskedSeen = new Set();
  const PERMISSION_SEEN_LIMIT = 256;
  const _questionsById = new Map();
  const _questionSettledIds = new Set();
  // Reverse bridge state. Set by startBridge() at plugin init. Clawd receives
  // _bridgeUrl + _bridgeToken with every /permission forward and POSTs back.
  let _bridgeUrl = "";
  let _bridgeTokenHex = "";
  let _bridgeTokenBuf = null;
  let _bridgeServer = null;
  let _bridgeRuntime = "";
  let _bridgeStartPromise = null;

  // Debug log is reset on plugin init so each host startup gets a clean
  // file. message.part.updated ignores are filtered out at the event-handler
  // level to keep volume low, but we still write via a batched async flush
  // (libuv threadpool) so even a burst of MAP/SEND/POST lines from a single
  // event tick never blocks the host TUI main thread.
  const _debugBuffer = [];
  let _debugFlushing = false;
  function debugLog(msg) {
    _debugBuffer.push(`[${new Date().toISOString()}] ${msg}\n`);
    scheduleDebugFlush();
  }
  function scheduleDebugFlush() {
    if (_debugFlushing || _debugBuffer.length === 0) return;
    _debugFlushing = true;
    setImmediate(async () => {
      const chunk = _debugBuffer.join("");
      _debugBuffer.length = 0;
      try {
        await fsp.appendFile(DEBUG_LOG_PATH, chunk, "utf8");
      } catch {}
      _debugFlushing = false;
      if (_debugBuffer.length > 0) scheduleDebugFlush();
    });
  }

  function resetDebugLog() {
    try {
      mkdirSync(CLAWD_DIR, { recursive: true });
      writeFileSync(DEBUG_LOG_PATH, "", "utf8");
    } catch {}
  }

  // Test-only observability for the already-asynchronous debug writer. The
  // flag is cleared after appendFile settles, so these two closure conditions
  // are sufficient; no second active-promise state is needed.
  function flushDebugLog() {
    return new Promise((resolve) => {
      const check = () => {
        if (!_debugFlushing && _debugBuffer.length === 0) {
          resolve();
          return;
        }
        setImmediate(check);
      };
      check();
    });
  }

  // Lazy discovery preserves the successful-cache fast path.
  function getPortCandidates() {
    return localPortCandidates(_cachedPort);
  }

  function getPermissionPortCandidates() {
    const port = readPermissionRuntimePort();
    return port ? [port] : [];
  }

  // Walks past the first terminal match to pick the OUTERMOST terminal —
  // matters for Electron terminals like Antigravity where the chain shows
  // renderer→main and we want the main process so Clawd activates the right
  // window. Cached after first call.
  function getStablePid() {
    if (_stablePid) return _stablePid;
    const isWin = platform() === "win32";
    const isMac = platform() === "darwin";
    const terminalNames = isWin ? TERMINAL_NAMES_WIN : (isMac ? TERMINAL_NAMES_MAC : TERMINAL_NAMES_LINUX);
    const systemBoundary = isWin ? SYSTEM_BOUNDARY_WIN : (isMac ? SYSTEM_BOUNDARY_MAC : SYSTEM_BOUNDARY_LINUX);
    const editorMap = isWin ? EDITOR_MAP_WIN : (isMac ? EDITOR_MAP_MAC : EDITOR_MAP_LINUX);

    _pidChain = [];
    _detectedEditor = null;

    if (isWin) {
      const winSnapshot = getWindowsProcessSnapshot(process.pid);
      const identity = resolveWindowsStableProcess(process.pid, winSnapshot);
      _stablePid = identity.stablePid;
      _pidChain = identity.pidChain;
      _detectedEditor = identity.detectedEditor;
    } else {
      let pid = process.pid;
      let lastGoodPid = pid;
      let terminalPid = null;
      for (let i = 0; i < 10 && pid && pid > 1; i++) {
        let name = "";
        let parentPid = 0;
        try {
          const commOut = execSync(`ps -o comm= -p ${pid}`, { encoding: "utf8", timeout: 1000 }).trim();
          name = commOut.split("/").pop().toLowerCase();
          // macOS: VS Code binary is "Electron" — check full comm path for editor detection
          if (!_detectedEditor) {
            const fullLower = commOut.toLowerCase();
            if (fullLower.includes("visual studio code")) _detectedEditor = "code";
            else if (fullLower.includes("cursor.app")) _detectedEditor = "cursor";
          }
          const ppidOut = execSync(`ps -o ppid= -p ${pid}`, { encoding: "utf8", timeout: 1000 }).trim();
          parentPid = parseInt(ppidOut, 10) || 0;
        } catch {
          break;
        }
        _pidChain.push(pid);
        if (!_detectedEditor && editorMap[name]) _detectedEditor = editorMap[name];
        // Hit system process — stop before escaping the user's session boundary.
        if (systemBoundary.has(name)) break;
        // Record but don't break: outermost terminal wins (handles Electron
        // terminals like Antigravity where renderer→main share the same name).
        if (terminalNames.has(name)) terminalPid = pid;
        lastGoodPid = pid;
        if (!parentPid || parentPid === pid || parentPid <= 1) break;
        pid = parentPid;
      }
      _stablePid = terminalPid || lastGoodPid;
    }

    _tmuxSocket = null;
    _tmuxClient = null;
    if (process.env.TMUX) {
      const socketPath = process.env.TMUX.split(",")[0];
      if (typeof socketPath === "string" && socketPath.startsWith("/") && socketPath.length <= 4096 && !/[\0\r\n]/.test(socketPath)) {
        _tmuxSocket = socketPath;
      }
      if (process.env.TMUX_PANE) {
        try {
          const raw = execFileSync("tmux", ["list-clients", "-t", process.env.TMUX_PANE, "-F", "#{client_tty}"],
            { encoding: "utf8", timeout: 500 });
          const target = raw.split("\n").map(s => s.trim()).find(Boolean) || "";
          if (target && target.length <= 256 && !target.startsWith("-") && /^[\w./:-]+$/.test(target)) {
            _tmuxClient = target;
          }
        } catch {}
      }
    }

    debugLog(`PID resolved stable=${_stablePid} editor=${_detectedEditor || "none"} chain=[${_pidChain.join(",")}]`);
    return _stablePid;
  }

  function captureSessionDirectory(event) {
    if (!event) return null;
    switch (event.type) {
      case "session.created":
      case "session.updated":
      case "session.deleted":
        break;
      default:
        return null;
    }

    const metadata = getEventSessionInfo(event);
    const eventSessionId = normalizeSessionId(metadata.eventSessionId);
    const infoSessionId = normalizeSessionId(metadata.infoSessionId);
    if (eventSessionId && infoSessionId && eventSessionId !== infoSessionId) {
      debugLog(`SESSION_DIR skip session=${eventSessionId} reason=id-mismatch`);
      return null;
    }

    const sessionId = infoSessionId || eventSessionId;
    if (!sessionId) {
      debugLog("SESSION_DIR skip session=none reason=no-session-id");
      return null;
    }
    if (!metadata.directory) {
      debugLog(`SESSION_DIR skip session=${sessionId} reason=invalid-directory`);
      return null;
    }

    _sessionDirectoryById.set(sessionId, metadata.directory);
    _sessionInstanceDirectoryById.delete(sessionId);
    _hostEmitsSessionInfo = true;
    debugLog(`SESSION_DIR capture session=${sessionId} source=info`);
    return sessionId;
  }

  function resolveSessionDirectory(sessionId) {
    const normalized = normalizeSessionId(sessionId);
    if (normalized && _sessionDirectoryById.has(normalized)) {
      return {
        directory: _sessionDirectoryById.get(normalized),
        source: "session-info",
      };
    }
    if (!_hostEmitsSessionInfo && normalized && _sessionInstanceDirectoryById.has(normalized)) {
      return {
        directory: _sessionInstanceDirectoryById.get(normalized),
        source: "instance-handler",
      };
    }
    if (!_hostEmitsSessionInfo && _lastInitDirectory) {
      return {
        directory: _lastInitDirectory,
        source: "legacy-init-fallback",
      };
    }
    return { directory: null, source: "none" };
  }

  function captureSessionInstanceDirectory(event, instanceDirectory) {
    const sessionId = normalizeSessionId(getEventSessionId(event));
    if (!sessionId || typeof instanceDirectory !== "string" || !instanceDirectory.trim()) {
      return null;
    }
    if (_sessionDirectoryById.has(sessionId)) return sessionId;
    _sessionInstanceDirectoryById.set(sessionId, instanceDirectory);
    return sessionId;
  }

  function registerInstanceDirectory(instanceDirectory) {
    const token = ++_instanceTokenCounter;
    const directory = typeof instanceDirectory === "string" && instanceDirectory.trim()
      ? instanceDirectory
      : "";
    _activeInstanceDirectoryByToken.set(token, directory);
    if (directory) _lastInitDirectory = directory;
    return token;
  }

  function unregisterInstanceDirectory(token) {
    _activeInstanceDirectoryByToken.delete(token);
    _lastInitDirectory = "";
    for (const directory of _activeInstanceDirectoryByToken.values()) {
      if (directory) _lastInitDirectory = directory;
    }
  }

  // Directory text stays byte-identical in _sessionDirectoryById and outbound
  // cwd bodies. This derived key exists only for ownership comparisons during
  // server.instance.disposed cleanup.
  function normalizeDirectoryOwnershipKey(value, hostPlatform = platform()) {
    if (typeof value !== "string" || !value.trim()) return null;
    // Do not trim the actual path: spaces are valid path characters on POSIX.
    // trim() above is only the empty-value guard.
    const raw = value;
    const pathFlavor = hostPlatform === "win32" ? win32 : posix;
    if (!pathFlavor.isAbsolute(raw)) return null;

    let normalized = pathFlavor.normalize(raw);
    const root = pathFlavor.parse(normalized).root;
    const endsWithSeparator = hostPlatform === "win32"
      ? (text) => text.endsWith("\\") || text.endsWith("/")
      : (text) => text.endsWith("/");
    while (normalized.length > root.length && endsWithSeparator(normalized)) {
      normalized = normalized.slice(0, -1);
    }
    return hostPlatform === "win32" ? normalized.toLowerCase() : normalized;
  }

  function captureSessionTitle(event) {
    if (!event) return null;
    switch (event.type) {
      case "session.created":
      case "session.updated":
        break;
      default:
        return null;
    }

    const metadata = getEventSessionInfo(event);
    const eventSessionId = normalizeSessionId(metadata.eventSessionId);
    const infoSessionId = normalizeSessionId(metadata.infoSessionId);
    if (eventSessionId && infoSessionId && eventSessionId !== infoSessionId) {
      return null;
    }

    const sessionId = infoSessionId || eventSessionId;
    if (!sessionId) return null;
    if (!metadata.title) return null;

    const prevTitle = _sessionTitleById.get(sessionId);
    // OpenCode assigns a placeholder title ("New session") at creation and
    // later replaces it with the real summary-based title via session.updated.
    // That event maps to no Clawd state, so without an explicit push the HUD
    // keeps showing the placeholder forever. Forward a title change as a
    // metadata-only POST — the server updates sessionTitle without disturbing
    // the lifecycle state (mirrors how clawd-hook statusline refreshes work).
    // If no session exists yet the server drops the metadata POST safely
    // (metadata-only never creates a session), so the first redundant push is
    // harmless — and it covers the "created with no title, titled later" case.
    if (prevTitle !== metadata.title) {
      _sessionTitleById.set(sessionId, metadata.title);
      // Log only non-content metadata: the title is user/LLM-derived and
      // embedded control chars/newlines could forge diagnostic log lines.
      debugLog(`SESSION_TITLE session=${sessionId} changed=true len=${metadata.title.length}`);
      const body = {
        state: "idle",
        session_id: sessionId,
        event: "SessionUpdate",
        agent_id: AGENT_ID,
        hook_source: HOOK_SOURCE,
        metadata_only: true,
        session_title: metadata.title,
      };
      postStateToClawd(body);
    }
    return sessionId;
  }

  function contextInstanceToken(instanceToken) {
    return Number.isInteger(instanceToken) && instanceToken > 0 ? instanceToken : 0;
  }

  function getContextSessionMap(instanceToken, create = false) {
    const token = contextInstanceToken(instanceToken);
    let sessions = _contextStateByInstance.get(token);
    if (!sessions && create) {
      sessions = new Map();
      _contextStateByInstance.set(token, sessions);
    }
    return sessions || null;
  }

  function getContextState(instanceToken, sessionId, create = false, activityObserved = true) {
    const normalized = normalizeSessionId(sessionId);
    if (!normalized) return null;
    const sessions = getContextSessionMap(instanceToken, create);
    if (!sessions) return null;
    let state = sessions.get(normalized);
    if (!state && create) {
      state = {
        generation: ++_contextGenerationCounter,
        sequence: 0,
        latestSequence: 0,
        inFlight: new Map(),
        delivered: null,
        liveRevision: 0,
        hydration: null,
        nextHydrationAt: 0,
        pendingHydration: null,
        undeliveredContext: null,
        historyController: null,
        wakeHydration: null,
        activityObserved,
      };
      sessions.set(normalized, state);
      if (sessions.size > MAX_CONTEXT_USAGE_ENTRIES) {
        // Prefer an unserved bootstrap candidate over an explicit selection.
        const oldest = [...sessions].find(([id, entry]) => (
          id !== normalized && !entry.activityObserved && entry.pendingHydration
        ))?.[0] || sessions.keys().next().value;
        if (oldest !== normalized) {
          invalidateContextHydration(sessions.get(oldest));
          sessions.delete(oldest);
        }
      }
    }
    if (state && create && activityObserved) state.activityObserved = true;
    return state || null;
  }

  function invalidateContextHydration(state) {
    if (!state) return;
    state.pendingHydration = null;
    state.undeliveredContext = null;
    state.historyController?.abort();
    state.wakeHydration?.();
  }

  function resetContextSession(sessionId, instanceToken) {
    const normalized = normalizeSessionId(sessionId);
    if (!normalized) return;
    const sessions = getContextSessionMap(instanceToken);
    if (!sessions) return;
    invalidateContextHydration(sessions.get(normalized));
    sessions.delete(normalized);
    if (sessions.size === 0) _contextStateByInstance.delete(contextInstanceToken(instanceToken));
  }

  function collectContextSessionIds(instanceToken = null) {
    const ids = new Set();
    const maps = instanceToken == null
      ? _contextStateByInstance.values()
      : [getContextSessionMap(instanceToken)].filter(Boolean);
    for (const sessions of maps) {
      for (const [sessionId, state] of sessions) {
        if (state.activityObserved) ids.add(sessionId);
      }
    }
    return ids;
  }

  function cleanupContextState(sessionIds, options = {}) {
    if (options.clearAll === true) {
      for (const sessions of _contextStateByInstance.values()) {
        for (const state of sessions.values()) invalidateContextHydration(state);
      }
      _contextStateByInstance.clear();
      return;
    }
    if (options.clearInstance === true && options.instanceToken != null) {
      for (const state of getContextSessionMap(options.instanceToken)?.values() || []) {
        invalidateContextHydration(state);
      }
      _contextStateByInstance.delete(contextInstanceToken(options.instanceToken));
      return;
    }

    const ids = sessionIds instanceof Set ? sessionIds : new Set(sessionIds || []);
    const maps = options.instanceToken == null
      ? _contextStateByInstance.values()
      : [getContextSessionMap(options.instanceToken)].filter(Boolean);
    for (const sessions of maps) {
      for (const sessionId of ids) {
        invalidateContextHydration(sessions.get(sessionId));
        sessions.delete(sessionId);
      }
    }
    for (const [token, sessions] of _contextStateByInstance) {
      if (sessions.size === 0) _contextStateByInstance.delete(token);
    }
  }

  function collectKnownSessionIds() {
    const ids = new Set([
      ..._sessionDirectoryById.keys(),
      ..._sessionInstanceDirectoryById.keys(),
      ..._sessionTitleById.keys(),
      ..._lastStatePerSession.keys(),
      ..._sessionParentById.keys(),
      ..._sessionParentById.values(),
      // A bootstrap-only metadata queue cannot create a session and must not
      // manufacture SessionEnd ownership during a global disposal.
      ...[..._statePostQueueBySession].filter(([, queue]) => (
        (queue.active && queue.active.body.metadata_only !== true)
        || queue.pending.some((entry) => entry.body.metadata_only !== true)
      )).map(([sessionId]) => sessionId),
    ]);
    for (const sessionId of collectContextSessionIds()) ids.add(sessionId);
    const root = normalizeSessionId(_rootSessionId);
    const latest = normalizeSessionId(_lastSeenSessionId);
    if (root) ids.add(root);
    if (latest) ids.add(latest);
    for (const target of _permissionTargetByRequestId.values()) {
      const targetSessionId = normalizeSessionId(target && target.sessionId);
      if (targetSessionId) ids.add(targetSessionId);
    }
    return ids;
  }

  function cleanupSessionState(sessionIds, options = {}) {
    const ids = sessionIds instanceof Set ? sessionIds : new Set(sessionIds || []);
    const clearAll = options.clearAll === true;
    const directoryKey = options.directoryKey || null;

    for (const sessionId of ids) {
      _sessionDirectoryById.delete(sessionId);
      _sessionInstanceDirectoryById.delete(sessionId);
      _sessionTitleById.delete(sessionId);
      _attachTargetBySession.delete(sessionId);
      _lastStatePerSession.delete(sessionId);
    }

    for (const [childId, parentId] of _sessionParentById) {
      if (clearAll || ids.has(childId) || ids.has(parentId)) {
        _sessionParentById.delete(childId);
      }
    }

    if (clearAll || ids.has(normalizeSessionId(_rootSessionId))) {
      _rootSessionId = null;
    }
    if (clearAll || ids.has(normalizeSessionId(_lastSeenSessionId))) {
      _lastSeenSessionId = null;
    }

    for (const [requestId, target] of _permissionTargetByRequestId) {
      const targetSessionId = normalizeSessionId(target && target.sessionId);
      const targetDirectoryKey = normalizeDirectoryOwnershipKey(target && target.directory);
      if (clearAll || ids.has(targetSessionId) || (directoryKey && targetDirectoryKey === directoryKey)) {
        _permissionTargetByRequestId.delete(requestId);
      }
    }

    cleanupContextState(ids, {
      clearAll,
      clearInstance: options.clearInstanceContext === true,
      instanceToken: options.instanceToken,
    });

    // Never delete an active delivery tail here: Map.delete cannot cancel its
    // promise and would let a later body with the same id overtake it. Every
    // tail removes itself with an identity guard after it settles.
  }

  function enqueueDisposedSessionEnds(sessionIds) {
    for (const sessionId of sessionIds) {
      const body = buildStateBody("sleeping", "SessionEnd", sessionId);
      if (body) postStateToClawd(body);
    }
  }

  function disposedDirectoryScope(event, instanceDirectory) {
    const props = event && event.properties && typeof event.properties === "object"
      ? event.properties
      : {};
    const eventKey = normalizeDirectoryOwnershipKey(props.directory);
    if (eventKey) return { key: eventKey, source: "event" };
    const instanceKey = normalizeDirectoryOwnershipKey(instanceDirectory);
    if (instanceKey) return { key: instanceKey, source: "instance-fallback" };
    return null;
  }

  function cleanupSessionDirectory(event, phase, instanceDirectory = "", instanceToken = null) {
    if (!event || typeof event.type !== "string") return;

    if (event.type === "server.instance.disposed" && phase === "before-send") {
      const scope = disposedDirectoryScope(event, instanceDirectory);
      if (!scope) {
        const allIds = collectKnownSessionIds();
        enqueueDisposedSessionEnds(allIds);
        cleanupSessionState(allIds, { clearAll: true });
        debugLog(`SESSION_DISPOSE scope=global reason=no-usable-directory sessions=${allIds.size}`);
        return;
      }

      const disposedIds = new Set();
      for (const [sessionId, directory] of _sessionDirectoryById) {
        if (normalizeDirectoryOwnershipKey(directory) === scope.key) {
          disposedIds.add(sessionId);
        }
      }
      for (const [sessionId, directory] of _sessionInstanceDirectoryById) {
        if (normalizeDirectoryOwnershipKey(directory) === scope.key) {
          disposedIds.add(sessionId);
        }
      }
      // A message.updated event can arrive before lifecycle directory metadata
      // is observed. The handler token is still authoritative for that
      // instance, so include its context sessions in the final cleanup set.
      if (instanceToken != null) {
        for (const sessionId of collectContextSessionIds(instanceToken)) disposedIds.add(sessionId);
      }

      // A state request may already be in flight when the Instance disappears.
      // Queue a targeted final body behind that session's exact FIFO tail so a
      // late state cannot recreate a ghost session after local ownership is
      // cleared. This is never an anonymous or cross-directory SessionEnd.
      enqueueDisposedSessionEnds(disposedIds);
      cleanupSessionState(disposedIds, {
        directoryKey: scope.key,
        instanceToken,
        clearInstanceContext: instanceToken != null,
      });
      debugLog(`SESSION_DISPOSE scope=${scope.source} sessions=${disposedIds.size}`);
      return;
    }

    if (event.type === "session.deleted" && phase === "after-send") {
      const normalized = normalizeSessionId(getEventSessionId(event));
      if (normalized) cleanupSessionState(new Set([normalized]), { instanceToken });
    }
  }

  // Snapshot mutable request data synchronously. session.deleted cleanup runs
  // immediately after enqueue, so cwd/title/process fields must already be
  // frozen before a queued delivery waits behind an older request.
  function snapshotPost(body, logTag, contextDirectory) {
    const outbound = { ...(body || {}) };
    // Enrich every outbound body with process-tree fields. Cached after first
    // call so this is just a few object assignments per POST.
    if (_stablePid) {
      outbound.source_pid = _stablePid;
      if (_pidChain.length) outbound.pid_chain = _pidChain.slice();
      if (_detectedEditor) outbound.editor = _detectedEditor;
      if (_tmuxSocket) outbound.tmux_socket = _tmuxSocket;
      if (_tmuxClient) outbound.tmux_client = _tmuxClient;
    }
    // Outside the _stablePid gate on purpose: the pane key owes nothing to the
    // process walk, and Orca's detached daemon is precisely the case where the
    // walk finds no terminal to report.
    const orcaPaneKey = orcaPaneKeyFromEnv();
    if (orcaPaneKey) outbound.orca_pane_key = orcaPaneKey;
    const cwd = contextDirectory === undefined
      ? resolveSessionDirectory(outbound.session_id)
      : { directory: contextDirectory, source: "context-instance" };
    if (cwd.directory) outbound.cwd = cwd.directory;
    else delete outbound.cwd;
    outbound.agent_pid = process.pid;
    if (AGENT_ID === "opencode" && logTag.startsWith("STATE")) {
      const attach = _attachTargetBySession.get(normalizeSessionId(outbound.session_id));
      outbound.opencode_attach_url = !outbound.headless && attach && !attach.instance.disposed
        ? attach.url : null;
    }
    const payload = JSON.stringify(outbound);
    return {
      body: outbound,
      payload,
      logTag,
      cwdSource: cwd.source,
      reqId: ++_reqCounter,
    };
  }

  // Deliver one already-snapshotted body. Candidate discovery intentionally
  // happens when delivery begins so a previous queued request can repair the
  // shared cached port before the next request scans.
  async function deliverPost(urlPath, snapshot) {
    const candidates = urlPath === "/permission"
      ? getPermissionPortCandidates()
      : getPortCandidates();
    debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} cwdSource=${snapshot.cwdSource} start`);

    for (const port of candidates) {
      if (urlPath === STATE_PATH && !pruneStaleContextSnapshot(snapshot)) {
        return { recognized: false, metadataAccepted: false };
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
      const t0 = Date.now();
      try {
        const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: snapshot.payload,
          signal: controller.signal,
        });
        const elapsed = Date.now() - t0;
        const header = res.headers.get(CLAWD_SERVER_HEADER);
        const metadataAccepted = header === CLAWD_SERVER_ID
          && res.headers.get(CLAWD_METADATA_ACCEPTED_HEADER) === "1";
        debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} port=${port} status=${res.status} header=${header} metadataAccepted=${metadataAccepted} elapsed=${elapsed}ms`);
        // Port range is unprivileged so another app could answer — require the
        // Clawd identity header before trusting the response.
        if (header === CLAWD_SERVER_ID) {
          _cachedPort = port;
          try { await res.text(); } catch {}
          debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} OK port=${port} metadataAccepted=${metadataAccepted}`);
          return { recognized: true, metadataAccepted };
        }
      } catch (err) {
        const elapsed = Date.now() - t0;
        debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} port=${port} ERR ${err && err.name}/${err && err.message} elapsed=${elapsed}ms`);
      } finally {
        clearTimeout(timer);
      }
    }
    // All candidates failed — drop the cache so next call re-reads runtime.json.
    debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} EXHAUSTED all candidates failed`);
    _cachedPort = null;
    return { recognized: false, metadataAccepted: false };
  }

  function isReplaceableStateSnapshot(snapshot) {
    const body = snapshot && snapshot.body;
    // Replaceable = visual-only repeats a newer snapshot can supersede. Tool
    // lifecycle events are deliberately absent: coalescing them would silently
    // drop tool calls that recap counts (see TOOL_LIFECYCLE_EVENTS).
    return !!body
      && body.metadata_only !== true
      && ["UserPromptSubmit", "PreCompact"].includes(body.event);
  }

  function isMetadataStateSnapshot(snapshot) {
    return !!(snapshot && snapshot.body && snapshot.body.metadata_only === true);
  }

  function metadataFieldKinds(snapshot) {
    const body = snapshot && snapshot.body;
    if (!body || body.metadata_only !== true) return new Set();
    const kinds = new Set();
    if (Object.hasOwn(body, "session_title")) kinds.add("title");
    if (Object.hasOwn(body, "context_usage")) kinds.add("context");
    return kinds;
  }

  function refreshSnapshotPayload(snapshot) {
    snapshot.payload = JSON.stringify(snapshot.body);
    return snapshot;
  }

  function pruneStaleContextSnapshot(snapshot) {
    if (!snapshot.contextIsCurrent || snapshot.contextIsCurrent()) return true;
    delete snapshot.body.context_usage;
    snapshot.contextIsCurrent = null;
    snapshot.waiters = (snapshot.waiters || []).filter((waiter) => {
      if (!waiter.kinds.has("context")) return true;
      waiter.resolve(false);
      return false;
    });
    refreshSnapshotPayload(snapshot);
    // A title may share this queued POST. Drop only the stale context field
    // and its acknowledgement waiter, not the independent title update.
    return metadataFieldKinds(snapshot).size > 0;
  }

  function createStatePostSnapshot(body, contextDirectory) {
    const snapshot = snapshotPost(body, `STATE state=${body && body.state}`, contextDirectory);
    let resolve;
    snapshot.completion = new Promise((done) => { resolve = done; });
    snapshot.waiters = [{ resolve, kinds: metadataFieldKinds(snapshot) }];
    return snapshot;
  }

  function settleStatePostSnapshot(snapshot, delivered) {
    if (!snapshot || snapshot.settled) return;
    snapshot.settled = true;
    for (const waiter of snapshot.waiters || []) waiter.resolve(delivered);
    snapshot.waiters = [];
  }

  function mergeQueuedMetadataSnapshot(existing, incoming) {
    const incomingKinds = metadataFieldKinds(incoming);
    if (!incomingKinds.has("context")) incoming.contextIsCurrent = existing.contextIsCurrent;
    const mergedBody = { ...existing.body, ...incoming.body };
    incoming.body = mergedBody;
    refreshSnapshotPayload(incoming);

    // Title and context are independently replaceable fields. Preserve
    // waiters for an unchanged kind, supersede only waiters for an incoming
    // same-kind update, and let both compatible fields share one delivery.
    const retained = [];
    for (const waiter of existing.waiters || []) {
      const superseded = [...incomingKinds].some((kind) => waiter.kinds.has(kind));
      if (superseded) waiter.resolve(false);
      else retained.push(waiter);
    }
    incoming.waiters = [...retained, ...(incoming.waiters || [])];
    existing.waiters = [];
    return incoming;
  }

  async function drainStatePostQueue(sessionId, queue) {
    let allRecognized = true;
    while (queue.pending.length > 0) {
      const snapshot = queue.pending.shift();
      queue.active = snapshot;
      let snapshotSucceeded = false;
      try {
        const result = await deliverPost(STATE_PATH, snapshot);
        const transportSucceeded = result.recognized;
        snapshotSucceeded = isMetadataStateSnapshot(snapshot)
          ? result.recognized && result.metadataAccepted
          : result.recognized;
        if (!transportSucceeded) allRecognized = false;
      } catch (err) {
        allRecognized = false;
        debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} UNCAUGHT ${err && err.message}`);
      } finally {
        queue.active = null;
        settleStatePostSnapshot(snapshot, snapshotSucceeded);
      }
    }

    if (_statePostQueueBySession.get(sessionId) === queue) {
      _statePostQueueBySession.delete(sessionId);
    }
    if (_statePostTailBySession.get(sessionId) === queue.settled) {
      _statePostTailBySession.delete(sessionId);
    }
    queue.resolve(allRecognized);
  }

  function createStatePostQueue(sessionId) {
    let resolve;
    const settled = new Promise((done) => { resolve = done; });
    const queue = {
      active: null,
      pending: [],
      settled,
      resolve,
      draining: false,
    };
    _statePostQueueBySession.set(sessionId, queue);
    _statePostTailBySession.set(sessionId, settled);
    return queue;
  }

  function makeStatePostRoom(queue, incoming) {
    if (queue.pending.length < STATE_POST_MAX_PENDING) return;
    // A title-only update must never evict the latest lifecycle snapshot and
    // leave the server stuck in an older error/idle state. Coalesce old metadata
    // first; otherwise evict the oldest queued item. New lifecycle snapshots can
    // preferentially replace old state/metadata because the incoming lifecycle
    // itself preserves a fresh state at the tail.
    const incomingMetadata = isMetadataStateSnapshot(incoming);
    let index = incomingMetadata
      ? queue.pending.findIndex((snapshot) => isMetadataStateSnapshot(snapshot))
      : queue.pending.findIndex((snapshot) => (
        isReplaceableStateSnapshot(snapshot) || isMetadataStateSnapshot(snapshot)
      ));
    if (index < 0) index = 0;
    const [dropped] = queue.pending.splice(index, 1);
    settleStatePostSnapshot(dropped, false);
    debugLog(`POST[${incoming.reqId}] ${incoming.logTag} overflow=dropped-old req=${dropped.reqId}`);
  }

  function postStateToClawd(body, contextDirectory, contextIsCurrent = null) {
    const sessionId = normalizeSessionId(body && body.session_id) || DEFAULT_SESSION_ID;
    const snapshot = createStatePostSnapshot(body, contextDirectory);
    snapshot.contextIsCurrent = contextIsCurrent;
    const replaceable = isReplaceableStateSnapshot(snapshot);
    const metadata = isMetadataStateSnapshot(snapshot);
    const terminal = !!body && body.event === "SessionEnd";
    let queue = _statePostQueueBySession.get(sessionId);

    if (!queue) queue = createStatePostQueue(sessionId);

    const activeTerminal = !!(queue.active && queue.active.body && queue.active.body.event === "SessionEnd");
    const queuedTerminal = queue.pending.some((entry) => entry.body && entry.body.event === "SessionEnd");
    if (!terminal && (activeTerminal || queuedTerminal)) {
      settleStatePostSnapshot(snapshot, false);
      debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} dropped=after-terminal`);
      return snapshot.completion;
    }

    if (terminal) {
      for (const pending of queue.pending.splice(0)) settleStatePostSnapshot(pending, false);
      queue.pending.push(snapshot);
      debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} coalesced=terminal`);
    } else {
      const last = queue.pending.at(-1);
      if (replaceable && isReplaceableStateSnapshot(last)) {
        settleStatePostSnapshot(last, false);
        queue.pending[queue.pending.length - 1] = snapshot;
        debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} coalesced=latest-state`);
      } else if (metadata && isMetadataStateSnapshot(last)) {
        queue.pending[queue.pending.length - 1] = mergeQueuedMetadataSnapshot(last, snapshot);
        debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} coalesced=metadata-fields`);
      } else {
        makeStatePostRoom(queue, snapshot);
        queue.pending.push(snapshot);
      }
    }

    if (!queue.draining) {
      queue.draining = true;
      void drainStatePostQueue(sessionId, queue);
    }
    return snapshot.completion;
  }

  function waitForPermissionRetry(delayMs) {
    return new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  async function deliverPermissionSnapshot(snapshot, lifecycle) {
    const maxAttempts = lifecycle ? PERMISSION_LIFECYCLE_MAX_ATTEMPTS : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const result = await deliverPost("/permission", snapshot);
      if (result.recognized) return true;
      if (attempt >= maxAttempts) break;
      const delayMs = PERMISSION_LIFECYCLE_RETRY_DELAYS_MS[attempt - 1] || 0;
      debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} retry=${attempt + 1}/${maxAttempts} delay=${delayMs}ms`);
      if (delayMs > 0) await waitForPermissionRetry(delayMs);
    }
    return false;
  }

  function enqueuePermissionPost(requestId, body, options = {}) {
    const lifecycle = options.lifecycle === true;
    const logTag = lifecycle
      ? `PERM lifecycle=replied req=${requestId}`
      : `PERM tool=${body && body.tool_name} req=${requestId}`;
    const snapshot = snapshotPost(body, logTag);
    const previous = _permissionPostTailByRequestId.get(requestId) || Promise.resolve(true);
    const current = previous
      .catch(() => false)
      .then(() => deliverPermissionSnapshot(snapshot, lifecycle))
      .catch((err) => {
        debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} UNCAUGHT ${err && err.message}`);
        return false;
      });
    _permissionPostTailByRequestId.set(requestId, current);
    void current.finally(() => {
      if (_permissionPostTailByRequestId.get(requestId) === current) {
        _permissionPostTailByRequestId.delete(requestId);
      }
    });
    return current;
  }

  // Fire-and-forget permission forward. Clawd decides allow/deny/always in its
  // bubble UI and replies through the reverse bridge (POST /reply with the
  // request_id + decision). The event hook never awaits this settled promise;
  // it is returned for ordering and deterministic tests only.
  function postPermissionToClawd(body, options = {}) {
    const requestId = body && typeof body.request_id === "string" ? body.request_id : "";
    if (!requestId) return Promise.resolve(false);
    return enqueuePermissionPost(requestId, body, options);
  }

  // Native question APIs are independent from permission replies. Event hooks
  // return immediately; this request-scoped long poll never blocks the host bus.
  function supportedQuestionVersion(version) {
    const match = typeof version === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
    if (!match) return false;
    const [major, minor, patch] = match.slice(1).map(Number);
    if (![major, minor, patch].every(Number.isSafeInteger)) return false;
    return AGENT_ID === "opencode" ? major === 1 && (minor > 18 || (minor === 18 && patch >= 31))
      : AGENT_ID === "mimocode" && major === 0 && minor === 1 && patch >= 15;
  }

  function settleQuestion(requestId, sessionId, nativeResolved = true) {
    const target = _questionsById.get(requestId);
    if (target && target.request.sessionID !== sessionId) return;
    rememberPermissionEvent(_questionSettledIds, requestId);
    if (target) {
      target.nativeResolved = nativeResolved;
      // question.reply publishes question.replied before completing its tool
      // waiter. Do not abort our own in-flight native RPC on that notification.
      // The host arbitrates any concurrent native reply by request ID.
      if (!target.submitting) target.controller.abort();
      _questionsById.delete(requestId);
    }
  }

  function cancelInstanceQuestions(instance, sessionId = null) {
    for (const [id, target] of _questionsById) {
      if (target.instance === instance && (!sessionId || target.request.sessionID === sessionId)) {
        settleQuestion(id, target.request.sessionID, false);
      }
    }
  }

  function questionAnswersValid(request, answers) {
    return Array.isArray(answers) && answers.length === request.questions.length
      && answers.every((answer, i) => Array.isArray(answer) && answer.length > 0 && answer.length <= 6
        && (request.questions[i].multiple === true || answer.length === 1)
        && new Set(answer).size === answer.length
        && answer.filter(value => !request.questions[i].options.some(option => option.label === value)).length <= 1
        && answer.every(value => typeof value === "string" && !!value.trim() && value.length <= 4000
          && (request.questions[i].custom !== false
            || request.questions[i].options.some(option => option.label === value))));
  }

  function sameQuestionSchema(left, right) {
    const canonical = value => Array.isArray(value) ? value.map(canonical)
      : value && typeof value === "object" ? Object.fromEntries(
        Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
    return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
  }

  function startQuestion(event, instance) {
    const p = event?.properties;
    if (!p || typeof p.id !== "string" || !/^que[A-Za-z0-9_-]{1,124}$/.test(p.id)
      || typeof p.sessionID !== "string" || !/^ses[A-Za-z0-9_-]{1,124}$/.test(p.sessionID)
      || !p.tool || typeof p.tool.messageID !== "string" || typeof p.tool.callID !== "string"
      || !Array.isArray(p.questions) || !p.questions.length || p.questions.length > 5
      || _questionsById.has(p.id) || _questionSettledIds.has(p.id) || _questionsById.size >= 32
      || !instance.directory || instance.disposed || !instance.client?._client?.get
      || !instance.client?._client?.post || isChildSessionId(normalizeSessionId(p.sessionID), _sessionParentById)) return;
    let request;
    try {
      const serialized = JSON.stringify(p);
      if (Buffer.byteLength(serialized) > BRIDGE_MAX_BODY_BYTES) return;
      request = JSON.parse(serialized);
    } catch { return; }
    const controller = new AbortController();
    const target = { request, instance, controller, submitting: false, nativeResolved: false, observedNativeReply: null,
      instanceId: randomBytes(16).toString("hex"), completion: null };
    _questionsById.set(request.id, target);
    const current = () => !instance.disposed && !controller.signal.aborted && _questionsById.get(request.id) === target;
    const nativeOptions = () => {
      const baseUrl = resolveLoopbackBaseUrl(instance.client);
      return { ...(baseUrl ? { baseUrl } : {}), query: { directory: instance.directory }, signal: controller.signal };
    };
    const stillPending = async () => {
      const result = await instance.client._client.get({ url: "/question", ...nativeOptions() });
      return current() && !result?.error && Array.isArray(result?.data) && result.data.some(item =>
        item.id === request.id && item.sessionID === request.sessionID
        && item.tool?.messageID === request.tool.messageID && item.tool?.callID === request.tool.callID
        && sameQuestionSchema(item.questions, request.questions));
    };
    const timer = setTimeout(() => controller.abort(), 590 * 1000);
    timer.unref?.();
    let confirmationToken = null;
    let ownerPort = null;
    let packet = null;
    let outcome = "native-fallback";
    target.completion = (async () => {
      const health = await instance.client._client.get({ url: "/global/health", ...nativeOptions() });
      if (!current() || health?.error || health?.data?.healthy !== true
        || !supportedQuestionVersion(health.data.version) || !await stillPending()) return;
      // Sensitive payloads only go to the live owner-only runtime target, never
      // the cached/scanned state responder or an arbitrary host URL.
      const port = readPermissionRuntimePort();
      if (!port || !current()) return;
      ownerPort = port;
      packet = { agent_id: AGENT_ID, hook_source: HOOK_SOURCE,
        question_protocol: "clawd.question.v1", host_version: health.data.version,
        question_instance_id: target.instanceId, request };
      const body = JSON.stringify(packet);
      if (Buffer.byteLength(body) > BRIDGE_MAX_BODY_BYTES - 256) return;
      const response = await fetch(`http://127.0.0.1:${port}/question`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body, signal: controller.signal,
        redirect: "error",
      });
      if (response.status !== 200 || response.headers?.get(CLAWD_SERVER_HEADER) !== CLAWD_SERVER_ID) return;
      const headerToken = response.headers?.get("x-clawd-question-confirmation");
      if (typeof headerToken === "string" && /^[a-f0-9]{64}$/.test(headerToken)) confirmationToken = headerToken;
      if (!current()) return;
      const reply = await response.json();
      if (!confirmationToken || reply?.confirmation_token !== confirmationToken
        || !current() || !questionAnswersValid(request, reply?.answers) || !await stillPending()) return;
      // One native POST only. Unknown delivery is never retried; 404 means the
      // native UI won the race. Native pending removal is the final arbiter.
      if (!current()) return;
      target.submitting = true;
      const nativeResult = await instance.client._client.post({ url: "/question/{requestID}/reply",
        path: { requestID: request.id }, body: { answers: reply.answers }, ...nativeOptions(),
        headers: { "Content-Type": "application/json" } });
      if (AGENT_ID === "opencode") {
        // OpenCode v1's reply handler returns true only after delivery and 404
        // for an absent request. Event delivery can lag behind this RPC.
        if (!nativeResult?.error && nativeResult?.data === true) outcome = "accepted";
        else if (nativeResult?.response?.status === 404) outcome = "resolved-elsewhere";
        else outcome = nativeResult?.error ? "native-fallback" : "unknown";
      } else {
        // MiMo also returns true for an absent request, so its exact replied
        // event remains necessary to confirm the selected answers.
        if (!nativeResult?.error && nativeResult?.data === true
          && JSON.stringify(target.observedNativeReply) === JSON.stringify(reply.answers)) outcome = "accepted";
        else if (target.nativeResolved || nativeResult?.response?.status === 404) outcome = "resolved-elsewhere";
        else outcome = nativeResult?.error ? "native-fallback" : "unknown";
      }
    })().catch(() => {
      // No answer on transport errors, schema errors or cancellation. The
      // original native question remains available; never call reject().
      debugLog("QUESTION native fallback");
      outcome = target.submitting ? "unknown" : "native-fallback";
    }).finally(async () => {
      clearTimeout(timer);
      if (confirmationToken && packet && ownerPort) {
        if (outcome !== "accepted" && target.nativeResolved
          && (!target.submitting || AGENT_ID !== "opencode")) outcome = "resolved-elsewhere";
        const receiptController = new AbortController();
        const receiptTimer = setTimeout(() => receiptController.abort(), 2000);
        receiptTimer.unref?.();
        try {
          await fetch(`http://127.0.0.1:${ownerPort}/question`, {
            method: "POST", headers: { "Content-Type": "application/json" }, redirect: "error",
            body: JSON.stringify({ ...packet, question_result: outcome, confirmation_token: confirmationToken }),
            signal: receiptController.signal,
          });
        } catch { /* Main's bounded confirmation timeout shows native fallback. */ }
        finally { clearTimeout(receiptTimer); }
      }
      if (_questionsById.get(request.id) === target) _questionsById.delete(request.id);
      rememberPermissionEvent(_questionSettledIds, request.id);
    });
  }

  function buildStateBody(state, eventName, sessionId) {
    if (!state || !eventName) return null;
    const clawdSessionId = normalizeSessionId(sessionId) || DEFAULT_SESSION_ID;
    const body = {
      state,
      session_id: clawdSessionId,
      event: eventName,
      agent_id: AGENT_ID,
      hook_source: HOOK_SOURCE,
    };
    // Phase 3 headless: child sessions (identified by parentID in
    // _sessionParentById) get headless: true so downstream session
    // handling can distinguish child sessions.
    if (isChildSessionId(clawdSessionId, _sessionParentById)) {
      body.headless = true;
    }
    // Session title from OpenCode's own session-info title field. Mirrors the
    // pattern used by other agents (clawd-hook, workbuddy-hook) that
    // include session_title in their state POST body. The server reads
    // this and stores it as sessionTitle, which sessionDisplayTitle()
    // then uses before falling back to path.basename(cwd).
    const sessionTitle = _sessionTitleById.get(clawdSessionId);
    if (sessionTitle) body.session_title = sessionTitle;
    return body;
  }

  // Clawd uses PascalCase event names matching Claude Code's hook vocabulary so
  // state.js transition rules (e.g. SubagentStop → working whitelist) are
  // reusable across agents.
  const TOOL_LIFECYCLE_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);

  // Bounded memory of delivered tool lifecycle identities. Plugin instances
  // (and plugin reloads) share this closure state, so exactly one POST per
  // (call, phase) reaches /state no matter how many of them observe the
  // event — recap counts tool calls from these POSTs.
  const _toolEventSeen = new Set();
  const TOOL_EVENT_SEEN_LIMIT = 512;

  function toolEventIdentity(part, phase) {
    return part && typeof part.id === "string" && part.id ? `${part.id}\0${phase}` : null;
  }

  function rememberToolEventKey(key) {
    _toolEventSeen.add(key);
    if (_toolEventSeen.size > TOOL_EVENT_SEEN_LIMIT) {
      const oldest = _toolEventSeen.values().next().value;
      if (oldest) _toolEventSeen.delete(oldest);
    }
  }

  function sendState(state, eventName, sessionId, identity = null) {
    const body = buildStateBody(state, eventName, sessionId);
    if (!body) return;

    const lastState = _lastStatePerSession.get(body.session_id) || null;

    // Per-session dedup: skip only if the SAME session repeats the SAME state.
    // Tool lifecycle events are data, not visuals — recap counts tool calls
    // from them (src/recap-metrics.js) and parallel tools repeat the same
    // working state — so they bypass the state dedup but are delivered once
    // per (call, phase) identity instead.
    if (TOOL_LIFECYCLE_EVENTS.has(body.event)) {
      if (identity) {
        const key = `${body.session_id}\0${identity}`;
        if (_toolEventSeen.has(key)) return;
        rememberToolEventKey(key);
      }
    } else if (body.state === lastState) {
      return;
    }

    debugLog(`SEND ${lastState || "null"} → ${body.state} event=${body.event} session=${body.session_id}`);
    _lastStatePerSession.set(body.session_id, body.state);

    postStateToClawd(body);
  }

  // Translate a host event into a Clawd (state, eventName) pair, or null
  // if Clawd should ignore it. Event shape (from runtime dumps):
  //   { type: "session.status", properties: { sessionID, status: { type } } }
  //   { type: "message.part.updated", properties: { part: { type, tool, state: { status } } } }
  function translateEvent(event) {
    if (!event || typeof event.type !== "string") return null;
    const props = event.properties || {};
    const sessionId = getEventSessionId(event);

    switch (event.type) {
      case "session.created":
        return { state: "idle", event: "SessionStart" };

      case "session.status": {
        // Only busy drives thinking. Runtime observations show session.status
        // carries type=busy during activity; session-idle is delivered as a
        // separate "session.idle" event, not as status.type=idle (the latter
        // does appear occasionally but is redundant and safely ignored).
        const type = props.status && props.status.type;
        if (type === "busy") return { state: "thinking", event: "UserPromptSubmit" };
        return null;
      }

      case "message.part.updated": {
        const part = props.part;
        if (!part || typeof part !== "object") return null;

        if (part.type === "tool") {
          // pending → running → completed fires back-to-back; dedup absorbs the
          // repeat so only the first transition actually POSTs.
          const status = part.state && part.state.status;
          if (status === "running") return { state: "working", event: "PreToolUse", identity: toolEventIdentity(part, "running") };
          if (status === "completed") return { state: "working", event: "PostToolUse", identity: toolEventIdentity(part, "completed") };
          if (status === "error") return { state: "error", event: "PostToolUseFailure", identity: toolEventIdentity(part, "error") };
          return null;
        }

        if (part.type === "compaction") {
          return { state: "sweeping", event: "PreCompact" };
        }

        return null;
      }

      case "session.compacted":
        return { state: "sweeping", event: "PreCompact" };

      case "session.idle": {
        // Phase 3 headless: child sessions (identified by parentID in
        // _sessionParentById) end with SessionEnd so Clawd removes them
        // from its tracking map — no happy flash, no menu pollution.
        if (isChildSessionId(sessionId, _sessionParentById)) {
          return { state: "sleeping", event: "SessionEnd" };
        }
        return { state: "attention", event: "Stop" };
      }

      case "session.error":
        return { state: "error", event: "StopFailure" };

      case "session.deleted":
      case "server.instance.disposed":
        return { state: "sleeping", event: "SessionEnd" };

      default:
        return null;
    }
  }

  // Test-only internals. Attached to the default export at the bottom of this
  // factory — NOT a named export of the ENTRY module. The host's plugin loader
  // runs getLegacyPlugins() over Object.values(mod) and throws "Plugin export
  // is not a function" on ANY non-function module export, which silently kills
  // the whole plugin. The entry module must therefore expose exactly one
  // export: the default function. See #413.
  const __testInternals = {
    evaluateManagedLayoutGate,
    buildStateBody,
    translateEvent,
    captureSessionDirectory,
    captureSessionInstanceDirectory,
    captureSessionTitle,
    resolveSessionDirectory,
    cleanupSessionDirectory,
    normalizeDirectoryOwnershipKey,
    postStateToClawd,
    postPermissionToClawd,
    readPermissionRuntimePort,
    handleContextUsageEvent,
    buildContextUsageBody,
    resolveContextLimit,
    resetContextSession,
    cleanupContextState,
    get _sessionParentById() { return _sessionParentById; },
    get _sessionDirectoryById() { return _sessionDirectoryById; },
    get _sessionInstanceDirectoryById() { return _sessionInstanceDirectoryById; },
    get _sessionTitleById() { return _sessionTitleById; },
    get _hostEmitsSessionInfo() { return _hostEmitsSessionInfo; },
    get _rootSessionId() { return _rootSessionId; },
    set _rootSessionId(v) { _rootSessionId = v; },
    get _lastSeenSessionId() { return _lastSeenSessionId; },
    get _lastInitDirectory() { return _lastInitDirectory; },
    get _lastContextUsageBySession() { return getContextUsageDebugView(); },
    get _contextStateByInstance() { return _contextStateByInstance; },
    get _contextLimitCacheByClient() { return _contextLimitCacheByClient; },
    flushDebugLog,
    // Instance-isolation probes (family-core tests). Live views into the
    // closure — a hardcoded log path or accidentally-shared state bag must
    // fail the isolation suite, not pass silently.
    get _debugLogPath() { return DEBUG_LOG_PATH; },
    get _lastStatePerSession() { return _lastStatePerSession; },
    get _statePostTailBySession() { return _statePostTailBySession; },
    get _statePostQueueBySession() { return _statePostQueueBySession; },
    get _statePostMaxPending() { return STATE_POST_MAX_PENDING; },
    get _permissionTargetByRequestId() { return _permissionTargetByRequestId; },
    get _permissionPostTailByRequestId() { return _permissionPostTailByRequestId; },
    get _questionsById() { return _questionsById; },
    handlePermissionReplied,
    enqueuePermissionPost,
    get _cachedPort() { return _cachedPort; },
    set _cachedPort(v) { _cachedPort = v; },
    get _bridgeUrl() { return _bridgeUrl; },
    get _bridgeTokenHex() { return _bridgeTokenHex; },
    get _bridgeRuntime() { return _bridgeRuntime; },
    get _bridgeAddress() {
      return _bridgeRuntime === "node" && _bridgeServer && typeof _bridgeServer.address === "function"
        ? _bridgeServer.address()
        : null;
    },
    get _bridgeErrorListenerCount() {
      return _bridgeRuntime === "node" && _bridgeServer && typeof _bridgeServer.listenerCount === "function"
        ? _bridgeServer.listenerCount("error")
        : 0;
    },
    closeBridgeForTest,
    get _pidChain() { return _pidChain; },
  };

  // #830 context usage — session-level token totals from message.updated
  // summary events. The state is scoped by initialized Instance and fenced by
  // session generation/event sequence so stale SDK lookups cannot publish.

  // Fire-and-forget metadata POST of { used, limit } — mirrors
  // antigravity-context-usage.js / claude-statusline.js quota reporting
  // (source stamped here so the route can attribute the telemetry stream).
  function buildContextUsageBody(sessionId, used, limit) {
    return {
      agent_id: AGENT_ID,
      hook_source: HOOK_SOURCE,
      session_id: sessionId,
      metadata_only: true,
      context_usage: {
        used,
        limit: Number.isFinite(limit) ? limit : null,
        source: "opencode",
      },
    };
  }

  function unwrapProviderListResult(result) {
    // The default SDK client returns { data, request, response }. A caller
    // using responseStyle:"data" receives the payload directly, so unwrap
    // only an object-valued data field before inspecting provider fields.
    if (result
      && typeof result === "object"
      && !Array.isArray(result)
      && result.data
      && typeof result.data === "object"
      && !Array.isArray(result.data)) {
      return result.data;
    }
    return result;
  }

  function normalizeProviderListResult(result) {
    const payload = unwrapProviderListResult(result);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    if (Array.isArray(payload.all)) return payload.all;
    if (Array.isArray(payload.providers)) return payload.providers;
    return null;
  }

  function getContextLimitCache(client) {
    if (!client || (typeof client !== "object" && typeof client !== "function")) return null;
    let cache = _contextLimitCacheByClient.get(client);
    if (!cache) {
      cache = new Map();
      _contextLimitCacheByClient.set(client, cache);
    }
    return cache;
  }

  // Resolve the host model's context limit via the in-process SDK client —
  // mirrors exactly what the host's "Context view" shows: provider.list()
  // returns Provider[] where each Provider has { id, models: { [modelID]:
  // { limit: { context } } } }. `models` is a MAP keyed by model id (not an
  // array), so the provider is matched by providerID and the model by modelID.
  // The upstream contract does not define provider.options.limit as a context
  // window, so unknown model limits fail closed to null.
  // Returns null (never throws) when the provider/model/limit is unknown.
  async function resolveContextLimit(providerID, modelID, client) {
    if (!modelID || !client || typeof client.provider !== "object" || typeof client.provider.list !== "function") {
      return null;
    }
    const cache = getContextLimitCache(client);
    if (!cache) return null;
    const cacheKey = `${providerID || ""}::${modelID}`;
    const cached = cache.get(cacheKey);
    if (
      cached
      && Number.isFinite(cached.limit)
      && cached.limit > 0
      && Date.now() - cached.at < CONTEXT_LIMIT_CACHE_MS
    ) {
      return cached.limit;
    }
    const lookupGeneration = Number.isSafeInteger(cached && cached.lookupGeneration)
      ? cached.lookupGeneration + 1
      : 1;
    // Record latest-started ownership before awaiting provider.list(). Keep an
    // expired positive value only as inert history; the `at` check above
    // prevents this pending entry from becoming a fresh cache hit.
    cache.set(cacheKey, {
      limit: Number.isFinite(cached && cached.limit) && cached.limit > 0 ? cached.limit : null,
      at: Number.isFinite(cached && cached.at) ? cached.at : 0,
      lookupGeneration,
    });
    let limit = null;
    try {
      const loopbackBaseUrl = resolveLoopbackBaseUrl(client);
      const providers = normalizeProviderListResult(
        loopbackBaseUrl
          ? await client.provider.list({ baseUrl: loopbackBaseUrl })
          : await client.provider.list()
      );
      if (Array.isArray(providers)) {
        const provider = (providerID && providers.find((p) => p && p.id === providerID)) || null;
        const models = provider && provider.models;
        let model = null;
        if (Array.isArray(models)) {
          model = models.find((m) => m && m.id === modelID) || null;
        } else if (models && typeof models.get === "function") {
          model = models.get(modelID) || null;
        } else if (models) {
          model = models[modelID] || null;
        }
        if (model && model.limit && Number.isFinite(model.limit.context) && model.limit.context > 0) {
          limit = model.limit.context;
        }
      }
    } catch (err) {
      debugLog(`CTX limit THROW provider=${providerID} model=${modelID} msg=${err && err.message}`);
    }
    // Only successful positive limits are normal TTL cache entries. A null or
    // thrown lookup must be allowed to recover on the next sample.
    if (Number.isFinite(limit) && limit > 0) {
      const current = cache.get(cacheKey);
      if (current && current.lookupGeneration === lookupGeneration) {
        cache.set(cacheKey, { limit, at: Date.now(), lookupGeneration });
      }
    }
    return limit;
  }

  function isCurrentContextSample(instanceToken, sessionId, state, generation, sequence) {
    const current = getContextState(instanceToken, sessionId);
    return current === state
      && current && current.generation === generation
      && current.latestSequence === sequence;
  }

  function isSameDeliveredContextSample(previous, next) {
    // A null/unavailable limit is not a stable baseline. Repeated null samples
    // must retry lookup so a later provider refresh can recover the percentage.
    return !!previous
      && Number.isFinite(previous.limit)
      && previous.limit > 0
      && previous.used === next.used
      && previous.providerID === next.providerID
      && previous.modelID === next.modelID
      && previous.limit === next.limit;
  }

  function getContextUsageDebugView() {
    const view = new Map();
    for (const sessions of _contextStateByInstance.values()) {
      for (const [sessionId, state] of sessions) {
        if (state.delivered) view.set(sessionId, state.delivered.used);
      }
    }
    return view;
  }

  // message.updated handler: the session message rides on properties.info
  // (assistant role, tokens populated after the step finishes). The event hook
  // never awaits this path; its returned promise is intentionally detached.
  function handleContextUsageEvent(event, instance, hydration = null) {
    try {
      // MiMo uses this shared core but its SDK/event contract is not proven to
      // match OpenCode's message.updated/provider.list contract. Keep #830
      // explicitly scoped until a real MiMo compatibility fixture exists.
      if (AGENT_ID !== "opencode") return;

      const props = event && event.properties && typeof event.properties === "object"
        ? event.properties
        : {};
      const info = props.info;
      if (!info || typeof info !== "object" || Array.isArray(info)) {
        debugLog("CTX skip reason=invalid-info");
        return;
      }
      if (info.role !== "assistant") {
        debugLog("CTX skip reason=non-assistant-message");
        return;
      }

      const instanceToken = contextInstanceToken(instance && instance.instanceToken);
      const clawdSessionId = normalizeSessionId(getEventSessionId(event));
      if (!clawdSessionId) {
        debugLog("CTX skip reason=no-session-id");
        return;
      }
      const previousState = getContextState(instanceToken, clawdSessionId);
      // Even an unfinished assistant update supersedes a historical read.
      // Keep the existing valid-sample sequence independent: zero-token live
      // updates must not change the real-time pipeline's calculation/dedup.
      if (!hydration && previousState) {
        previousState.liveRevision += 1;
        invalidateContextHydration(previousState);
      }
      const used = extractContextUsageUsed(info.tokens);
      if (!Number.isFinite(used) || used <= 0) {
        debugLog(`CTX skip reason=${Number.isFinite(used) ? "zero-tokens" : "no-tokens"}`);
        return;
      }
      const state = getContextState(instanceToken, clawdSessionId, true, hydration?.activityObserved !== false);
      if (!hydration && !previousState) state.liveRevision += 1;

      const sequence = ++state.sequence;
      state.latestSequence = sequence;
      const generation = state.generation;
      state.inFlight.set(sequence, { used });
      const providerID = info.providerID || null;
      const modelID = info.modelID || null;
      return resolveContextLimit(providerID, modelID, instance && instance.client)
        .then((limit) => {
          if (!isCurrentContextSample(instanceToken, clawdSessionId, state, generation, sequence)
            || (hydration && state.liveRevision !== hydration.liveRevision)) {
            debugLog(`CTX discard session=${clawdSessionId} seq=${sequence} reason=stale`);
            return null;
          }

          const sample = {
            used,
            providerID,
            modelID,
            limit: Number.isFinite(limit) && limit > 0 ? limit : null,
          };
          debugLog(`CTX resolved used=${used} limit=${sample.limit ?? "unknown"} session=${clawdSessionId} provider=${providerID || "?"} model=${modelID || "unknown"} seq=${sequence} gen=${generation}`);
          if (isSameDeliveredContextSample(state.delivered, sample)) {
            debugLog(`CTX skip session=${clawdSessionId} seq=${sequence} reason=delivered`);
            return null;
          }

          // Same serialized metadata delivery as the session-title push
          // (#841): state/event scaffolding is inert on the route side because
          // metadata_only short-circuits lifecycle handling.
          const packet = { sample, generation, sequence, liveRevision: hydration?.liveRevision };
          if (hydration) state.undeliveredContext = packet;
          return deliverContextSample(instanceToken, clawdSessionId, state, packet,
            hydration ? instance.directory : undefined);
        })
        .catch((err) => {
          debugLog(`CTX handler ASYNC THROW msg=${err && err.message}`);
        })
        .finally(() => {
          state.inFlight.delete(sequence);
          state.wakeHydration?.();
        });
    } catch (err) {
      debugLog(`CTX handler THROW msg=${err && err.message}`);
    }
  }

  function deliverContextSample(instanceToken, sessionId, state, packet, directory) {
    const current = () => isCurrentContextSample(instanceToken, sessionId, state,
      packet.generation, packet.sequence)
      && (packet.liveRevision === undefined || state.liveRevision === packet.liveRevision);
    if (!current()) return Promise.resolve();
    const body = buildContextUsageBody(sessionId, packet.sample.used, packet.sample.limit);
    body.state = "idle";
    body.event = "SessionUpdate";
    return postStateToClawd(body, directory, packet.liveRevision === undefined ? null : current).then((delivered) => {
      if (delivered && current()) {
        state.delivered = packet.sample;
        if (state.undeliveredContext === packet) state.undeliveredContext = null;
      }
    });
  }

  function hydrateContextUsage(event, instance) {
    if (AGENT_ID !== "opencode" || !instance.directory
      || !["session.created", "session.updated", "session.status", "session.idle", "tui.session.select"].includes(event.type)
      || typeof instance.client?.session?.messages !== "function") return;

    const rawId = getEventSessionId(event);
    const sessionId = normalizeSessionId(rawId);
    if (!sessionId) return;
    if (event.type === "session.created" || event.type === "session.updated") {
      const info = getEventSessionInfo(event);
      if ((info.infoSessionId && normalizeSessionId(info.infoSessionId) !== sessionId)
        || (info.directory && normalizeDirectoryOwnershipKey(info.directory)
          !== normalizeDirectoryOwnershipKey(instance.directory))) return;
    }
    return hydrateContextSession(rawId, instance);
  }

  // Both list and message reads are cancellable and bounded even if an SDK
  // ignores AbortSignal. Register before yielding so a burst of events cannot
  // exceed the per-Instance request limit.
  async function readContextHistory(instance, read, state = null) {
    const controller = new AbortController();
    if (state) state.historyController = controller;
    instance.historyRequests.add(controller);
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(new Error("context history cancelled"));
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    const timer = setTimeout(() => controller.abort(), CONTEXT_HISTORY_TIMEOUT_MS);
    try {
      return await Promise.race([Promise.resolve().then(() => read(controller.signal)), aborted]);
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener("abort", onAbort);
      instance.historyRequests.delete(controller);
      if (state?.historyController === controller) state.historyController = null;
      scheduleContextHydration(instance);
    }
  }

  function hydrateContextSession(rawId, instance, activityObserved = true) {
    if (instance.disposed) return;
    const sessionId = normalizeSessionId(rawId);
    const state = getContextState(instance.instanceToken, sessionId, true, activityObserved);
    if (!state) return;
    state.wakeHydration = () => scheduleContextHydration(instance);
    // A signal is an intent, not a best-effort attempt to acquire a slot. Keep
    // one per state so deletion/eviction also bounds all retained work.
    state.pendingHydration = {
      rawId, liveRevision: state.liveRevision,
      activityObserved: activityObserved || state.pendingHydration?.activityObserved === true,
    };
    scheduleContextHydration(instance);
  }

  function scheduleContextHydration(instance) {
    if (instance.disposed || instance.hydrationDrainQueued) return;
    instance.hydrationDrainQueued = true;
    // The originating event must enqueue its lifecycle POST first.
    queueMicrotask(() => {
      instance.hydrationDrainQueued = false;
      if (!instance.disposed) drainContextHydration(instance);
    });
  }

  function drainContextHydration(instance) {
    clearTimeout(instance.hydrationTimer);
    instance.hydrationTimer = null;
    const sessions = getContextSessionMap(instance.instanceToken);
    if (!sessions) return;
    let nextWake = Infinity;
    const now = Date.now();
    const pending = [...sessions].filter(([, state]) => state.pendingHydration)
      .sort(([, a], [, b]) => Number(b.pendingHydration.activityObserved) - Number(a.pendingHydration.activityObserved));
    for (const [sessionId, state] of pending) {
      const intent = state.pendingHydration;
      if (state.liveRevision !== intent.liveRevision
        || (state.delivered && Number.isFinite(state.delivered.limit) && state.delivered.limit > 0)) {
        state.pendingHydration = null;
        continue;
      }
      if (state.hydration || state.inFlight.size > 0) continue;
      if (state.undeliveredContext) {
        state.pendingHydration = null;
        state.hydration = deliverContextSample(instance.instanceToken, sessionId, state,
          state.undeliveredContext, instance.directory).finally(() => {
          state.hydration = null;
          scheduleContextHydration(instance);
        });
        continue;
      }
      if (now < state.nextHydrationAt) {
        nextWake = Math.min(nextWake, state.nextHydrationAt);
        continue;
      }
      if (instance.historyRequests.size >= CONTEXT_HISTORY_MAX_CONCURRENT) continue;
      state.pendingHydration = null;
      startContextHydration(intent.rawId, instance, state, intent.activityObserved);
    }
    if (Number.isFinite(nextWake)) {
      instance.hydrationTimer = setTimeout(() => scheduleContextHydration(instance), Math.max(1, nextWake - Date.now()));
      instance.hydrationTimer.unref?.();
    }
  }

  function startContextHydration(rawId, instance, state, activityObserved) {
    const sessionId = normalizeSessionId(rawId);
    const liveRevision = state.liveRevision;
    const current = () => !instance.disposed && getContextState(instance.instanceToken, sessionId) === state
      && state.liveRevision === liveRevision;
    const id = rawId.startsWith(sessionIdPrefix) ? rawId.slice(sessionIdPrefix.length) : rawId;
    state.nextHydrationAt = Date.now() + CONTEXT_HISTORY_RETRY_MS;
    // #1065: when the host listens on a wildcard address, per-call baseUrl keeps
    // the history read on loopback (see resolveLoopbackBaseUrl).
    const loopbackBaseUrl = resolveLoopbackBaseUrl(instance.client);
    // Defer SDK entry until after the current event enqueues its lifecycle
    // POST. Hydrated metadata must never race ahead of that session creation.
    state.hydration = readContextHistory(instance, (signal) => current()
      ? instance.client.session.messages({
        ...(loopbackBaseUrl ? { baseUrl: loopbackBaseUrl } : {}),
        path: { id },
        query: { directory: instance.directory, limit: CONTEXT_HISTORY_LIMIT },
        signal,
      })
      : null, state).then(async (result) => {
      if (!current()) return;
      const messages = Array.isArray(result) ? result : result?.data;
      if (!Array.isArray(messages)) return;
      // The SDK returns a chronological page. Use the message timestamp/id
      // to select the newest usable assistant, never the largest token sum
      // (compaction can reduce usage). Reject foreign/malformed identities.
      let latest = null;
      for (const message of messages.slice(-CONTEXT_HISTORY_LIMIT)) {
        const info = message?.info;
        if (info?.role !== "assistant" || info.sessionID !== id
          || typeof info.id !== "string" || !info.id
          || !Number.isFinite(info.time?.created)
          || !(extractContextUsageUsed(info.tokens) > 0)) continue;
        if (!latest || info.time.created > latest.time.created
          || (info.time.created === latest.time.created && info.id > latest.id)) latest = info;
      }
      if (latest) {
        await handleContextUsageEvent({ type: "message.updated", properties: { info: latest } }, instance,
          { liveRevision, activityObserved });
      }
    }).catch(() => {
      // A missing/unsupported SDK route or a timeout leaves usage unknown.
      // A later resume signal may retry; errors never become lifecycle events.
      debugLog(`CTX history unavailable session=${sessionId}`);
    }).finally(() => {
      state.hydration = null;
      scheduleContextHydration(instance);
    });
    return state.hydration;
  }

  async function bootstrapContextUsage(instance) {
    if (AGENT_ID !== "opencode" || !instance.directory
      || typeof instance.client?.session?.list !== "function"
      || typeof instance.client?.session?.messages !== "function") return;
    const revision = instance.lifecycleRevision;
    const current = () => !instance.disposed && instance.lifecycleRevision === revision;
    // #1065: keep the bootstrap read on loopback for wildcard listen addresses.
    const loopbackBaseUrl = resolveLoopbackBaseUrl(instance.client);
    try {
      const result = await readContextHistory(instance, (signal) => instance.client.session.list({
        ...(loopbackBaseUrl ? { baseUrl: loopbackBaseUrl } : {}),
        query: { directory: instance.directory, limit: CONTEXT_BOOTSTRAP_LIMIT, roots: true }, signal,
      }));
      if (!current()) return;
      const sessions = Array.isArray(result) ? result : result?.data;
      if (!Array.isArray(sessions)) return;
      const candidates = sessions.filter((info) => (
        typeof info?.id === "string" && info.id.trim() && info.id.trim() === info.id
        && !info.parentID && !info.time?.archived
        && normalizeDirectoryOwnershipKey(info.directory) === normalizeDirectoryOwnershipKey(instance.directory)
      )).sort((a, b) => (b.time?.updated || 0) - (a.time?.updated || 0)).slice(0, CONTEXT_BOOTSTRAP_LIMIT);
      for (const info of candidates) {
        if (!current()) break;
        // Existing state may own a pending selection, an active query or a
        // live sample. All pending work now belongs to the same scheduler.
        const id = normalizeSessionId(info.id);
        if (getContextState(instance.instanceToken, id)
          || _sessionDirectoryById.has(id) || _sessionInstanceDirectoryById.has(id)) continue;
        hydrateContextSession(info.id, instance, false);
      }
    } catch {
      // Hosts without this query contract retain event-driven hydration.
      debugLog("CTX bootstrap unavailable");
    }
  }

  // Handle v2 permission.asked event — see Phase 2 Spike in
  // docs/plans/plan-opencode-integration.md. Current wire payloads carry a
  // sessionID; legacy hosts may omit it, in which case we retain the existing
  // _lastSeenSessionId → _rootSessionId fallback.
  // Phase 1 dedup/state machine logic does not run for permission events — they
  // ride a parallel channel and never translate to a Clawd state transition.
  // Bound the duplicate-ask memory without deleting history: entries only
  // matter while a request is pending or shortly after it was resolved, so
  // dropping the oldest past the cap cannot resurrect a bubble.
  function rememberPermissionEvent(seen, requestId) {
    seen.add(requestId);
    if (seen.size > PERMISSION_SEEN_LIMIT) {
      const oldest = seen.values().next().value;
      if (oldest) seen.delete(oldest);
    }
  }

  function handlePermissionAsked(event, instance) {
    const p = (event && event.properties) || {};
    const requestId = p.id;
    if (!requestId) {
      debugLog(`PERM skip: no request id in permission.asked`);
      return;
    }
    if (_permissionAskedSeen.has(requestId)) {
      debugLog(`PERM skip duplicate ask req=${boundedPermissionRequestId(requestId)}`);
      return;
    }
    rememberPermissionEvent(_permissionAskedSeen, requestId);
    const sessionId = resolveSessionId(
      getEventSessionId(event),
      _lastSeenSessionId || _rootSessionId
    );
    const sessionDirectory = resolveSessionDirectory(sessionId).directory;
    _permissionTargetByRequestId.delete(requestId);
    _permissionTargetByRequestId.set(requestId, {
      client: instance.client,
      directory: sessionDirectory || instance.directory,
      sessionId,
    });
    // A permission can remain pending forever if the user closes its native
    // prompt. Keep the process-lifetime map bounded without deleting history.
    if (_permissionTargetByRequestId.size > 256) {
      const oldest = _permissionTargetByRequestId.keys().next().value;
      if (oldest) _permissionTargetByRequestId.delete(oldest);
    }
    postPermissionToClawd({
      agent_id: AGENT_ID,
      hook_source: HOOK_SOURCE,
      tool_name: p.permission || "unknown",
      tool_input: p.metadata || {},
      patterns: Array.isArray(p.patterns) ? p.patterns : [],
      always: Array.isArray(p.always) ? p.always : [],
      session_id: sessionId,
      request_id: requestId,
      server_url: instance.serverUrl, // debug only, not used for replies
      bridge_url: _bridgeUrl,         // ← Clawd POSTs decisions here
      bridge_token: _bridgeTokenHex,  // ← and authenticates with this
    });
  }

  function permissionShapeKeys(properties) {
    if (!properties || typeof properties !== "object" || Array.isArray(properties)) return [];
    return Object.keys(properties)
      .filter((key) => /^[A-Za-z0-9_.-]{1,64}$/.test(key))
      .slice(0, 12);
  }

  function boundedPermissionRequestId(value) {
    if (typeof value !== "string") return "(invalid)";
    const clean = value.replace(/[\u0000-\u001F\u007F-\u009F]/g, " ").trim();
    if (!clean) return "(empty)";
    return clean.length > 120 ? `${clean.slice(0, 119)}…` : clean;
  }

  // Current OpenCode/MiMo completion contract:
  // { sessionID, requestID, reply }. Older permissionID/response shapes belong
  // to a different upstream generation and intentionally fail closed.
  function handlePermissionReplied(event) {
    const properties = event && event.properties && typeof event.properties === "object"
      ? event.properties
      : {};
    const requestId = typeof properties.requestID === "string" && properties.requestID.trim()
      ? properties.requestID
      : null;
    if (!requestId) {
      debugLog(`PERM lifecycle skip reason=unsupported-shape keys=[${permissionShapeKeys(properties).join(",")}]`);
      return Promise.resolve(false);
    }

    const target = _permissionTargetByRequestId.get(requestId) || null;
    const targetSessionId = normalizeSessionId(target && target.sessionId);
    const eventSessionId = normalizeSessionId(properties.sessionID);
    const sessionId = targetSessionId || eventSessionId;
    const logRequestId = boundedPermissionRequestId(requestId);

    if (targetSessionId && eventSessionId && targetSessionId !== eventSessionId) {
      debugLog(`PERM lifecycle session mismatch req=${logRequestId} target=${boundedPermissionRequestId(targetSessionId)} event=${boundedPermissionRequestId(eventSessionId)}`);
    }

    // Native resolution makes the reverse bridge target stale immediately.
    // Delete before any network wait so a late Clawd click receives 404 and
    // never calls the host SDK a second time.
    _permissionTargetByRequestId.delete(requestId);

    if (!sessionId) {
      debugLog(`PERM lifecycle skip reason=missing-session req=${logRequestId}`);
      return Promise.resolve(false);
    }
    if (!_bridgeUrl || !_bridgeTokenHex) {
      debugLog(`PERM lifecycle skip reason=bridge-unavailable req=${logRequestId}`);
      return Promise.resolve(false);
    }

    return postPermissionToClawd({
      agent_id: AGENT_ID,
      hook_source: HOOK_SOURCE,
      permission_event: "replied",
      session_id: sessionId,
      request_id: requestId,
      lifecycle_bridge_url: _bridgeUrl,
      lifecycle_bridge_token: _bridgeTokenHex,
    }, { lifecycle: true });
  }

  // Constant-time token comparison to thwart timing oracle attacks on the
  // bridge auth. Any local process can see 127.0.0.1 binds so the token is
  // the only thing keeping untrusted code from rubber-stamping tool calls.
  function verifyBridgeToken(headerValue) {
    if (!headerValue || !_bridgeTokenBuf) return false;
    const m = /^Bearer\s+([a-f0-9]+)$/i.exec(headerValue);
    if (!m) return false;
    let candidate;
    try { candidate = Buffer.from(m[1], "hex"); } catch { return false; }
    if (candidate.length !== _bridgeTokenBuf.length) return false;
    try { return timingSafeEqual(candidate, _bridgeTokenBuf); } catch { return false; }
  }

  // #1065: turn the SDK's non-2xx `error` payload into a single-line, bounded
  // diagnostic. HeyApi sets `error` to the parsed body ({} for an empty body, an
  // object for JSON, a string for text), so the old `String(error)` degraded to
  // `[object Object]` and hid the real failure. Known string fields are redacted
  // on a best-effort basis, unrecognized objects expose only their key names,
  // and the bridge token is redacted verbatim. Percent-encoded credentials are
  // not decoded, so encoded secrets are not recognized.
  function boundedBridgeError(value) {
    const clean = String(value)
      .replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return clean.length > 300 ? `${clean.slice(0, 299)}…` : clean;
  }

  // Read a property that may be a throwing getter without ever surfacing the
  // throw. undefined means "not readable".
  function safeRead(target, key) {
    try {
      return target == null ? undefined : target[key];
    } catch {
      return undefined;
    }
  }

  function safeErrorString(target, key) {
    const value = safeRead(target, key);
    if (value == null) return "";
    try {
      return typeof value === "string" ? value : String(value);
    } catch {
      return "";
    }
  }

  // #1065: upstream hosts and proxies can echo credentials, query strings or
  // userinfo, and Doctor uploads these logs without redaction, so strip them
  // before the text is logged or returned. The bridge token is never sent
  // upstream, but it is redacted too as defense in depth. Header keys may be
  // written with JSON/escaped quotes, so the separator tolerates quotes and
  // backslashes before `:` / `=`.
  function redactBridgeErrorText(value) {
    let text = String(value);
    if (_bridgeTokenHex) text = text.split(_bridgeTokenHex).join("[redacted]");
    text = text.replace(
      /\b(authorization|proxy-authorization|cookie|set-cookie)\b(["'\\]*\s*[:=]\s*)[^\r\n]*/gi,
      "$1$2[redacted]"
    );
    text = text.replace(/\b(Basic|Bearer|Digest)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]");
    text = text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, "$1[redacted]@");
    text = text.replace(/\?[^\s"'<>#]*=[^\s"'<>#]*/g, "?[redacted]");
    return text;
  }

  // #1065: bound before redacting so pathological inputs (many "?" without "=",
  // many "a." without "://") cannot drive the redaction regexes quadratic on the
  // host's event loop. Only the first 1024 chars are considered; when the input
  // is longer, the truncated tail segment (the trailing run with no whitespace)
  // is dropped so a secret split by the cut cannot be partially recognized, and
  // a trailing " [truncated]" marker records that the source was cut. The
  // remaining text is redacted and then capped at 300 chars for output.
  function normalizeBridgeText(value) {
    const raw = String(value);
    if (raw.length > 1024) {
      const bounded = raw.slice(0, 1024).replace(/\S*$/, "");
      return boundedBridgeError(`${redactBridgeErrorText(bounded)} [truncated]`);
    }
    return boundedBridgeError(redactBridgeErrorText(raw));
  }

  // #1065: a field name, stripped of control characters and capped at 40 chars.
  function boundedErrorKey(key) {
    const clean = String(key)
      .replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return clean.length > 40 ? `${clean.slice(0, 39)}…` : clean;
  }

  function bridgeErrorDetail(error) {
    if (typeof error === "string") return error;
    if (error && typeof error === "object") {
      const data = safeRead(error, "data");
      const dataMessage = data && typeof data === "object" ? safeRead(data, "message") : undefined;
      if (typeof dataMessage === "string" && dataMessage) return dataMessage;
      const message = safeRead(error, "message");
      if (typeof message === "string" && message) return message;
      const tag = safeRead(error, "_tag");
      if (typeof tag === "string" && tag) return tag;
      const name = safeRead(error, "name");
      if (typeof name === "string" && name) return name;
      // An unrecognized object can hold arbitrary values under arbitrary keys,
      // and redaction regexes cannot recognize every spelling, so expose only
      // the key names (bounded) and never the values.
      let keys;
      try {
        keys = Object.keys(error);
      } catch {
        return "unserializable error body";
      }
      if (keys.length === 0) return "";
      return `unrecognized error body (keys: ${keys.slice(0, 5).map(boundedErrorKey).join(", ")})`;
    }
    return error == null ? "" : String(error);
  }

  function describeBridgeError(error, status, statusText) {
    const numericStatus = Number.isFinite(status) ? status : 0;
    try {
      const prefix = `HTTP ${numericStatus}${statusText ? ` ${statusText}` : ""}`;
      const detail = bridgeErrorDetail(error);
      const message = detail && detail.trim() ? detail : "empty response body";
      return normalizeBridgeText(`${prefix}: ${message}`);
    } catch {
      return `HTTP ${numericStatus}: unreadable error body`;
    }
  }

  // #1065: the transport itself failed (DNS, connection refused, socket reset).
  // Keep the thrown name/code so permission-debug.log shows a connection-layer
  // failure rather than an upstream error response.
  function describeBridgeThrow(err) {
    try {
      const parts = ["request failed:"];
      const name = safeRead(err, "name");
      const code = safeRead(err, "code");
      const message = safeRead(err, "message");
      if (name) parts.push(String(name));
      if (code) parts.push(String(code));
      if (message) parts.push(String(message));
      return normalizeBridgeText(parts.join(" "));
    } catch {
      return "request failed: unreadable error";
    }
  }

  // Handle POST /reply from Clawd. Reads { request_id, reply } and forwards to
  // the host via ctx.client._client.post(). The default TUI forwards in-process;
  // `serve` / `web` make this a real HTTP request to the host's listening
  // address, subject to the host process's HTTP_PROXY / NO_PROXY, so a wildcard
  // baseUrl is rewritten to loopback per call (resolveLoopbackBaseUrl). Return
  // 200 on success (the host's own route returned 2xx), 4xx on auth/shape
  // errors, 502 when the upstream call returns an error or throws — the error
  // body carries { ok:false, status, error } with the upstream status and a
  // readable message.
  async function handleBridgeRequest(req) {
    const url = new URL(req.url);
    if (req.method !== "POST" || url.pathname !== "/reply") {
      return new Response("not found", { status: 404 });
    }
    if (!verifyBridgeToken(req.headers.get("authorization"))) {
      debugLog(`BRIDGE auth fail from=${req.headers.get("x-forwarded-for") || "local"}`);
      return new Response("unauthorized", { status: 401 });
    }
    let body;
    try { body = await req.json(); } catch {
      return new Response("bad json", { status: 400 });
    }
    const requestId = body && typeof body.request_id === "string" ? body.request_id : "";
    const reply = body && typeof body.reply === "string" ? body.reply : "";
    if (!requestId || !["once", "always", "reject"].includes(reply)) {
      debugLog(`BRIDGE bad payload requestId=${requestId} reply=${reply}`);
      return new Response("bad payload", { status: 400 });
    }
    const target = _permissionTargetByRequestId.get(requestId);
    if (!target || !target.client || !target.client._client) {
      debugLog(`BRIDGE no request target requestId=${requestId}`);
      return new Response("permission request not found", { status: 404 });
    }

    debugLog(`BRIDGE → ${AGENT_ID} permission reply requestId=${requestId} reply=${reply}`);
    // #1065: log only the target origin (no path/query) so a wildcard→loopback
    // rewrite is visible without leaking the full URL. On rewrite, include the
    // original origin so the log cannot be mistaken for a real localhost target.
    const configuredBaseUrl = readClientBaseUrl(target.client);
    const loopbackBaseUrl = resolveLoopbackBaseUrl(target.client);
    const targetOrigin = loopbackBaseUrl || configuredBaseUrl;
    if (targetOrigin) {
      try {
        const origin = new URL(targetOrigin).origin;
        const configuredOrigin = loopbackBaseUrl && configuredBaseUrl
          ? new URL(configuredBaseUrl).origin
          : null;
        debugLog(`BRIDGE reply target=${origin}${configuredOrigin ? ` (rewritten from ${configuredOrigin})` : ""}`);
      } catch { /* malformed config keeps the reply path */ }
    }
    try {
      // HeyApi v1's raw client accepts the v2 route plus an explicit query.
      // The directory is intentionally explicit even though the originating
      // client also carries x-opencode-directory: this pins workspace routing
      // to the permission's owning Instance across multi-directory warmup.
      const result = await target.client._client.post({
        url: `/permission/${encodeURIComponent(requestId)}/reply`,
        ...(loopbackBaseUrl ? { baseUrl: loopbackBaseUrl } : {}),
        query: target.directory ? { directory: target.directory } : undefined,
        body: { reply },
        headers: { "Content-Type": "application/json" },
      });
      // HeyApi returns { data, error, request, response } by default. `error`
      // is only set on non-2xx responses; successful reply just has `data`.
      const status = result && result.response && Number.isFinite(result.response.status)
        ? result.response.status
        : 0;
      const statusText = result && result.response && typeof result.response.statusText === "string"
        ? result.response.statusText
        : "";
      const hasError = result && result.error != null;
      const errorText = hasError ? describeBridgeError(result.error, status, statusText) : "";
      debugLog(`BRIDGE reply done requestId=${requestId} status=${status} hasError=${hasError}${hasError ? ` error=${errorText}` : ""}`);
      if (hasError) {
        return new Response(JSON.stringify({ ok: false, status, error: errorText }), {
          status: 502,
          headers: { "Content-Type": "application/json" },
        });
      }
      _permissionTargetByRequestId.delete(requestId);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (err) {
      const throwText = describeBridgeThrow(err);
      debugLog(`BRIDGE reply THROW requestId=${requestId} status=0 error=${throwText}`);
      return new Response(JSON.stringify({ ok: false, status: 0, error: throwText }), {
        status: 502,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  function resetBridgeState() {
    _bridgeServer = null;
    _bridgeRuntime = "";
    _bridgeUrl = "";
    _bridgeTokenHex = "";
    _bridgeTokenBuf = null;
  }

  async function writeNodeBridgeResponse(res, response) {
    if (res.headersSent || res.destroyed) return;
    res.statusCode = response.status;
    for (const [name, value] of response.headers.entries()) {
      res.setHeader(name, value);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    res.end(bytes);
  }

  async function handleNodeBridgeRequest(req, res) {
    try {
      const requestUrl = new URL(req.url || "/", "http://127.0.0.1");
      const authorization = Array.isArray(req.headers.authorization)
        ? req.headers.authorization[0]
        : req.headers.authorization;

      // Reject unauthenticated POSTs before consuming a body. The shared Web
      // handler repeats this check so the Bun and Node paths have one security
      // boundary even if this fast path changes later.
      if (req.method === "POST" && requestUrl.pathname === "/reply"
          && !verifyBridgeToken(authorization)) {
        await writeNodeBridgeResponse(res, new Response("unauthorized", { status: 401 }));
        req.resume();
        return;
      }

      const contentLength = Number(req.headers["content-length"] || 0);
      if (Number.isFinite(contentLength) && contentLength > BRIDGE_MAX_BODY_BYTES) {
        await writeNodeBridgeResponse(res, new Response("payload too large", { status: 413 }));
        req.resume();
        return;
      }

      const chunks = [];
      let size = 0;
      let tooLarge = false;
      for await (const chunk of req) {
        if (tooLarge) continue;
        size += chunk.length;
        if (size > BRIDGE_MAX_BODY_BYTES) {
          tooLarge = true;
          chunks.length = 0;
          continue;
        }
        chunks.push(chunk);
      }
      if (tooLarge) {
        await writeNodeBridgeResponse(res, new Response("payload too large", { status: 413 }));
        return;
      }

      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) {
          for (const item of value) headers.append(name, item);
        } else if (value !== undefined) {
          headers.set(name, value);
        }
      }
      const method = req.method || "GET";
      const init = { method, headers };
      if (method !== "GET" && method !== "HEAD" && size > 0) {
        init.body = Buffer.concat(chunks, size);
      }
      const response = await handleBridgeRequest(new Request(requestUrl, init));
      await writeNodeBridgeResponse(res, response);
    } catch (err) {
      debugLog(`BRIDGE node request THROW: ${normalizeBridgeText(safeErrorString(err, "message"))}`);
      if (!res.headersSent && !res.destroyed) {
        res.statusCode = 500;
        res.end("internal error");
      }
    }
  }

  function listenNodeBridge() {
    return new Promise((resolve, reject) => {
      const server = createHttpServer((req, res) => {
        void handleNodeBridgeRequest(req, res);
      });
      const onError = (err) => {
        server.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        server.on("error", (err) => {
          debugLog(`BRIDGE node server ERROR: ${err && err.message}`);
        });
        resolve(server);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen({ host: "127.0.0.1", port: 0 });
    });
  }

  // Start one reverse bridge on a random loopback port. OpenCode may initialize
  // the same factory concurrently for several directories, so every caller
  // awaits the same in-flight start before it publishes bridge coordinates.
  async function startBridge() {
    if (_bridgeServer && _bridgeUrl && _bridgeTokenBuf) return;
    if (_bridgeStartPromise) return _bridgeStartPromise;

    _bridgeStartPromise = (async () => {
      try {
        _bridgeTokenBuf = randomBytes(32);
        _bridgeTokenHex = _bridgeTokenBuf.toString("hex");
        if (typeof Bun !== "undefined" && Bun.serve) {
          _bridgeRuntime = "bun";
          _bridgeServer = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            fetch: handleBridgeRequest,
          });
        } else {
          _bridgeRuntime = "node";
          _bridgeServer = await listenNodeBridge();
        }
        const address = _bridgeRuntime === "bun" ? { port: _bridgeServer.port } : _bridgeServer.address();
        const port = address && typeof address === "object" ? address.port : null;
        if (!Number.isInteger(port) || port <= 0) throw new Error("bridge did not receive a port");
        _bridgeUrl = `http://127.0.0.1:${port}`;
        debugLog(`BRIDGE listening runtime=${_bridgeRuntime} on ${_bridgeUrl} (token ${_bridgeTokenHex.slice(0, 8)}…)`);
      } catch (err) {
        debugLog(`BRIDGE start THROW: ${err && err.message}`);
        if (_bridgeRuntime === "node" && _bridgeServer && typeof _bridgeServer.close === "function") {
          try { _bridgeServer.close(); } catch {}
        }
        resetBridgeState();
      }
    })();

    try {
      await _bridgeStartPromise;
    } finally {
      _bridgeStartPromise = null;
    }
  }

  async function closeBridgeForTest() {
    if (_bridgeStartPromise) await _bridgeStartPromise;
    const server = _bridgeServer;
    const runtime = _bridgeRuntime;
    resetBridgeState();
    if (!server) return;
    if (runtime === "bun") {
      if (typeof server.stop === "function") server.stop(true);
      return;
    }
    if (typeof server.close !== "function") return;
    await new Promise((resolve) => server.close(() => resolve()));
  }

  // Plugin entrypoint (the host loads this via the entry's default export).
  const plugin = async (ctx) => {
    // #1026 orphan inert gate: must run before every side effect (log reset,
    // PID walk, bridge startup, handler registration). Returns an empty
    // handler object so a stale managed copy can never emit state/permission.
    const managedGate = evaluateManagedLayoutGate(import.meta.url, {
      agentId: AGENT_ID,
      pluginDirName: HOOK_SOURCE,
    });
    if (managedGate.mode === "inert") {
      return { dispose: async () => {}, event: async () => {} };
    }
    resetDebugLog();
    const instanceServerUrl = normalizeServerUrl(ctx && ctx.serverUrl);
    const instanceClient = ctx && ctx.client ? ctx.client : null;
    const instanceDirectory = ctx && typeof ctx.directory === "string" && ctx.directory.trim()
      ? ctx.directory
      : "";
    const instanceToken = registerInstanceDirectory(instanceDirectory);
    const contextInstance = {
      attachUrl: resolveOpencodeServeAttachUrl(AGENT_ID, process.argv, ctx && ctx.serverUrl),
      client: instanceClient, instanceToken, directory: instanceDirectory,
      historyRequests: new Set(), lifecycleRevision: 0, disposed: false,
      hydrationTimer: null, hydrationDrainQueued: false,
    };
    let instanceDisposed = false;
    debugLog(`INIT directory=${instanceDirectory} serverUrl=${instanceServerUrl} pid=${process.pid} hasClient=${!!instanceClient}`);
    // Sync init blocks the TUI boot path; later POSTs hit the cached result.
    getStablePid();
    await startBridge();
    // Never await SDK requests during plugin initialization: the host router
    // may itself be waiting for this initializer to return.
    queueMicrotask(() => { void bootstrapContextUsage(contextInstance); });

    function disposeInstance(event) {
      if (instanceDisposed) return;
      instanceDisposed = true;
      contextInstance.disposed = true;
      cancelInstanceQuestions(contextInstance);
      clearTimeout(contextInstance.hydrationTimer);
      contextInstance.hydrationTimer = null;
      for (const controller of contextInstance.historyRequests) controller.abort();
      cleanupSessionDirectory(event, "before-send", instanceDirectory, instanceToken);
      unregisterInstanceDirectory(instanceToken);
    }

    return {
      // Newer hosts invoke dispose() instead of delivering the legacy event.
      dispose: async () => disposeInstance({
        type: "server.instance.disposed", properties: { directory: instanceDirectory },
      }),
      event: async ({ event }) => {
        try {
          if (!event || typeof event.type !== "string") return;
          if (instanceDisposed) return;

          if (event.type === "question.replied" || event.type === "question.rejected") {
            const p = event.properties;
            if (p && typeof p.requestID === "string" && typeof p.sessionID === "string") {
              const target = _questionsById.get(p.requestID);
              if (event.type === "question.replied" && target?.request.sessionID === p.sessionID
                && Array.isArray(p.answers)) target.observedNativeReply = p.answers;
              settleQuestion(p.requestID, p.sessionID);
            }
            return;
          }
          if (event.type === "question.asked") {
            startQuestion(event, contextInstance);
            return;
          }
          if (event.type === "session.deleted" || event.type === "session.error" || event.type === "session.idle") {
            const rawId = getEventSessionId(event);
            if (rawId) cancelInstanceQuestions(contextInstance, rawId.replace(new RegExp(`^${AGENT_ID}:`), ""));
          }

          // Completion is cleanup-only. Handle it before session-directory and
          // root/last-seen capture so a standalone permission.replied cannot
          // pollute the fallback used by a later legacy permission.asked.
          if (event.type === "permission.replied") {
            void handlePermissionReplied(event);
            return;
          }

          // Phase 3: capture the root session on first sighting. Any later
          // sessionID is a subtask spawned by the parent's `task` tool, and
          // its session.idle will be downgraded to SessionEnd in translateEvent.
          // The session ID may be in event.properties.sessionID (most events)
          // or event.sessionID (session.created in some runtimes).
          const sid = getEventSessionId(event);

          // #796: lifecycle info is the only authoritative session-directory
          // source. Capture before translate/drop because session.updated does
          // not map to a Clawd state and info-only deleted events need its id.
          if (event.type === "server.instance.disposed") {
            disposeInstance(event);
            // Instance disposal is cleanup-only. Some host versions may attach
            // a session id, but it must never revive fallback pointers or
            // synthesize a SessionEnd for that (possibly unrelated) session.
            return;
          }
          if (event.type === "session.created" || event.type === "session.deleted") {
            contextInstance.lifecycleRevision += 1;
          }
          captureSessionDirectory(event);
          captureSessionInstanceDirectory(event, instanceDirectory);
          if (AGENT_ID === "opencode" && sid) {
            const key = normalizeSessionId(sid);
            const directory = resolveSessionDirectory(key).directory;
            if (normalizeDirectoryOwnershipKey(directory) === normalizeDirectoryOwnershipKey(instanceDirectory)
              && normalizeDirectoryOwnershipKey(instanceDirectory)) {
              _attachTargetBySession.set(key, { url: contextInstance.attachUrl, instance: contextInstance });
            }
          }
          captureSessionTitle(event);

          if (sid && !_rootSessionId) {
            _rootSessionId = sid;
            debugLog(`ROOT session captured id=${sid}`);
          }
          if (sid) _lastSeenSessionId = sid;

          // Phase 3 headless: on session.created, read parentID from
          // event.properties.info.parentID (opencode SDK ≥1.15.13) and store
          // in _sessionParentById. Child sessions get headless: true in
          // buildStateBody().
          if (event.type === "session.created" && sid) {
            // A reused session ID is a new context generation. Invalidate any
            // old provider lookup still completing for the prior incarnation.
            resetContextSession(sid, instanceToken);
            const parentID = getEventParentSessionId(event);
            if (parentID) {
              // Store with normalized keys so lookups from buildStateBody()
              // (which uses clawdSessionId = normalizeSessionId(sessionId))
              // match consistently regardless of raw vs prefixed form.
              const normChild = normalizeSessionId(sid);
              const normParent = normalizeSessionId(parentID);
              if (normChild && normParent) {
                _sessionParentById.set(normChild, normParent);
                debugLog(`CHILD session id=${normChild} parentId=${normParent}`);
              }
            }
          }

          // permission.asked rides a parallel channel and shares a request FIFO
          // with permission.replied. Clawd replies through the reverse bridge
          // only when its own bubble wins the race.
          if (event.type === "permission.asked") {
            handlePermissionAsked(event, {
              client: instanceClient,
              directory: instanceDirectory,
              serverUrl: instanceServerUrl,
            });
            return;
          }

          // #830: message.updated (turn-finished summary update) carries the
          // session message on event.properties.info, whose assistant tokens
          // hold the session-level totals. Forward as a metadata-only
          // contextUsage POST (same dedup/no-decision semantics as the
          // agents/antigravity plugin path). The event itself never maps to a
          // Clawd state transition.
          if (event.type === "message.updated") {
            handleContextUsageEvent(event, { client: instanceClient, instanceToken });
            return;
          }

          const mapped = translateEvent(event);
          if (mapped?.event !== "SessionEnd") hydrateContextUsage(event, contextInstance);
          if (!mapped) {
            // Log ignored session.* events only — they are low-frequency and
            // occasionally useful for diagnosis. message.part.updated ignores
            // are skipped because they would trigger a sync fsync on every
            // text/reasoning/step streaming update (tens per session).
            if (event.type.startsWith("session.")) {
              const statusType = event.properties && event.properties.status && event.properties.status.type;
              debugLog(`IGNORE ${event.type}${statusType ? ` status=${statusType}` : ""}`);
            }
            return;
          }
          if (shouldDropMappedEventWithoutSessionId(event, mapped)) {
            debugLog(`DROP ${event.type} event=${mapped.event} reason=no-session-id`);
            return;
          }

          const sessionId = resolveSessionId(
            getEventSessionId(event),
            _lastSeenSessionId || _rootSessionId
          );

          debugLog(`MAP ${event.type} → state=${mapped.state} event=${mapped.event}`);
          sendState(mapped.state, mapped.event, sessionId, mapped.identity);
          // Unified cleanup happens only after postStateToClawd synchronously
          // snapshots the final SessionEnd body. This preserves cwd, title and
          // child/headless ownership while the queued network delivery waits.
          cleanupSessionDirectory(event, "after-send", instanceDirectory, instanceToken);
        } catch (err) {
          debugLog(`ERROR in event hook: ${err && err.message}`);
        }
      },
    };
  };

  // Expose test internals on the returned function rather than anywhere the
  // ENTRY module's namespace could see — see the note on __testInternals and
  // issue #413. Non-enumerable as hygiene: it's a private test backdoor,
  // never part of the plugin surface.
  Object.defineProperty(plugin, "__test", { value: __testInternals });

  return plugin;
}

// ============================================================================
// opencode v2 runtime (OpenCode 2.x, npm @opencode/cli)
// ============================================================================
// OpenCode v2 (2026-09 GA) is a different plugin generation: the loader only
// accepts a default-exported definition `{ id, setup(ctx) }` (a bare function
// export fails the schema with "Expected object at [\"default\"]" — verified on
// 2.0.15, see docs/investigations/opencode-v2-e1-evidence.md), events arrive
// over `ctx.event.subscribe()` instead of the v1 `event` hook, and the plugin
// runs inside a long-lived shared background service rather than the TUI
// process. Evidence-verified deltas that shape this runtime:
//
//   - Permission has a native evaluate hook: `ctx.permission.hook("evaluate")`
//     runs for allow/ask rules, its callback may await external work, and it
//     decides by mutating `event.effect`. That replaces the v1 reverse bridge
//     entirely: on an `ask` we block on a long POST to Clawd's /permission and
//     the decision comes back as the HTTP response body
//     ({ decision: "allow" | "always" | "deny" }). 204 / timeout / any error
//     leave `effect` untouched, so the host falls back to its native prompt.
//   - Configured `allow` rules also invoke the hook — we must return WITHOUT
//     touching the effect so Clawd never downgrades a host-approved action.
//   - The service process tree is not the user's terminal (ppid=1 daemon), so
//     every process-derived field (source_pid, pid_chain, editor, tmux, orca)
//     is intentionally omitted — fail-closed omission instead of wrong values.
//     Terminal focus degrades for v2 sessions (known limitation).
//   - Per-event cwd comes from the event envelope `location.directory`; titles
//     arrive via `session.renamed`; context usage comes from each
//     `session.step.ended` (the step's own tokens = context occupancy), with
//     the model limit resolved from the ctx.model registry in the background.
//     `session.usage.updated` is the session's cumulative billing total and
//     must never feed context usage.
//   - "Always allow" has no host persistence API (permission domain exposes
//     only get/hook/list/reply), so an `always` decision records an in-memory
//     per-session action rule inside the service. It covers the session's
//     lifetime and dies with the service — documented degradation.
//   - Unknown event types are ignored (fail-closed): the v1-era event vocabulary
//     must never be assumed to fire on v2.
//
// Registration: v2 hosts read the `plugins` config key. OpenCode 2.0.15
// tolerated a legacy `plugin` entry (verified historically), but the current
// installer registers the v2 entry only under `plugins` and sweeps its owned
// legacy `plugin` entry on v2 hosts; v1/unknown hosts retain the v1 path.
// The two host generations never interfere (verified both directions on
// 1.18.32 and 2.0.15).
const V2_PERMISSION_BLOCKING_TIMEOUT_MS = 590 * 1000;
// /permission bodies carry raw tool resources (shell commands, file paths).
// Same fail-closed budget as the zcode hook: over budget → skip the POST and
// leave the effect untouched so the native prompt takes over.
const V2_PERMISSION_MAX_BODY_BYTES = 512 * 1024;
const V2_STATE_POST_MAX_PENDING = 32;
const V2_ALWAYS_ALLOW_MAX_ENTRIES = 128;
// Upper bound on awaiting a host hook registration's dispose(). Upstream
// opencode v2.0.15 register/dispose are Effect.runPromise calls expected to
// settle immediately; 2s is generous for a slow service while still bounding
// plugin unload. A timeout only logs — the local teardown already happened.
const V2_REGISTRATION_DISPOSE_TIMEOUT_MS = 2000;

/**
 * Create the opencode v2 plugin definition for a specific agent.
 *
 * Identity params MUST stay aligned with agents/opencode-family.js and the v1
 * entry (drift-lock tests). `markerPluginDirName` is the directory name of the
 * owner record's activeSourceMarker — the v2 entry shares the v1 generation and
 * its owner.json, whose marker still points at the v1 entry directory.
 *
 * @param {object} config
 * @param {string} config.agentId             e.g. "opencode"
 * @param {string} config.hookSource          e.g. "opencode-plugin-v2"
 * @param {string} config.logFileName         e.g. "opencode-plugin-v2.log"
 * @param {string} config.sessionIdPrefix     e.g. "opencode:"
 * @param {string} config.pluginId            stable v2 loader id, e.g. "clawd-on-desk-opencode"
 * @param {string} config.markerPluginDirName e.g. "opencode-plugin"
 * @returns {object} `{ id, setup }` — the definition form v2's loader requires
 */
export function createOpencodeFamilyPluginV2(config) {
  const {
    agentId, hookSource, logFileName, sessionIdPrefix, pluginId, markerPluginDirName,
  } = config || {};
  for (const [key, value] of Object.entries({
    agentId, hookSource, logFileName, sessionIdPrefix, pluginId, markerPluginDirName,
  })) {
    if (typeof value !== "string" || !value) {
      throw new Error(`createOpencodeFamilyPluginV2: ${key} is required`);
    }
  }

  const AGENT_ID = agentId;
  const HOOK_SOURCE = hookSource;
  const DEBUG_LOG_PATH = join(CLAWD_DIR, logFileName);
  const { DEFAULT_SESSION_ID, normalizeSessionId } = createSessionIdHelpers(sessionIdPrefix);

  // Per-definition runtime state. The v2 service loads this module once; a host
  // reload() re-runs setup, so every map here must stay consistent with the
  // single-subscription invariant enforced below.
  let _cachedPort = null;
  const _lastStatePerSession = new Map();
  const _statePostQueueBySession = new Map();
  const _sessionTitleById = new Map();
  const _sessionCwdById = new Map();
  // "Always allow" decisions: key `${sessionId}\u0000${action}`. Insertion-
  // ordered; the oldest entry is evicted at the cap.
  const _alwaysAllowedBySessionAction = new Map();
  const _blockingPermissionsBySession = new Map();

  function abortV2BlockingPermissions(sessionId) {
    const pending = _blockingPermissionsBySession.get(sessionId);
    if (!pending) return;
    _blockingPermissionsBySession.delete(sessionId);
    for (const item of pending) {
      item.snapshot.cancelled = true;
      item.controller.abort();
    }
  }
  let _reqCounter = 0;
  let _permissionReqCounter = 0;

  // Child-session classification (parent map) and per-session model, both
  // seeded from session.created / session.step.started and — for sessions
  // that predate this plugin load — from a bounded identity hydration.
  const _sessionParentById = new Map();
  const _sessionModelById = new Map();
  // Tool lifecycle identity dedup: recap counts tool calls from these POSTs,
  // parallel tools repeat the same working state, and every module copy
  // observes the same events — each (call, phase) is delivered exactly once.
  const _toolEventSeen = new Set();
  const TOOL_EVENT_SEEN_LIMIT = 512;
  // Model -> context limit lookups (ctx.model registry), cached per model.
  const _modelLimitCache = new Map();
  // Identity hydration is best-effort, bounded, and never retried after a
  // failure so one unreachable session cannot stall or hammer the service.
  const _hydrationState = new Map();
  const HYDRATION_TIMEOUT_MS = 3000;
  // Token per in-flight hydration attempt. A live session.created (or a
  // reload/dispose) deletes the token, so a late ctx.session.get result can
  // never overwrite identity that already arrived on the event stream.
  const _hydrationAttemptBySession = new Map();
  // Per-session identity gate queue: mapped lifecycle/tool events staged while
  // a recovered session's parent classification is unknown or still draining.
  // The queue exists for the whole gate lifetime (even while empty), so any
  // event arrives through the same ordered door until the gate closes.
  const _pendingIdentityBySession = new Map();
  // sessionId -> the queue array currently being drained (single-drain guard).
  const _identityDrainingBySession = new Map();
  const V2_IDENTITY_PENDING_MAX = 64;
  // Bumped on reload/dispose so an in-flight gate drain stops immediately.
  let _identityRecoveryGeneration = 0;
  let _ctx = null;

  const _debugBuffer = [];
  let _debugFlushing = false;
  function debugLog(msg) {
    _debugBuffer.push(`[${new Date().toISOString()}] ${msg}\n`);
    scheduleDebugFlush();
  }
  function scheduleDebugFlush() {
    if (_debugFlushing || _debugBuffer.length === 0) return;
    _debugFlushing = true;
    setImmediate(async () => {
      const chunk = _debugBuffer.join("");
      _debugBuffer.length = 0;
      try {
        await fsp.appendFile(DEBUG_LOG_PATH, chunk, "utf8");
      } catch {}
      _debugFlushing = false;
      if (_debugBuffer.length > 0) scheduleDebugFlush();
    });
  }
  function resetDebugLog() {
    try {
      mkdirSync(CLAWD_DIR, { recursive: true });
      writeFileSync(DEBUG_LOG_PATH, "", "utf8");
    } catch {}
  }
  function flushDebugLog() {
    return new Promise((resolve) => {
      const check = () => {
        if (!_debugFlushing && _debugBuffer.length === 0) {
          resolve();
          return;
        }
        setImmediate(check);
      };
      check();
    });
  }

  // Same lazy runtime rediscovery as v1.
  function getPortCandidates() {
    return localPortCandidates(_cachedPort);
  }

  function getPermissionPortCandidates() {
    const port = readPermissionRuntimePort();
    return port ? [port] : [];
  }

  // Stable per-(call, phase) identity for tool lifecycle dedup. Null when the
  // host event carries no call id — such events fall back to permissive
  // sending rather than risking a dropped tool report.
  function toolEventIdentity(data, phase) {
    return data && typeof data.id === "string" && data.id ? `${data.id}\0${phase}` : null;
  }

  // Translate a v2 event (type + data) into a Clawd (state, eventName) pair,
  // or null when Clawd should ignore it. Pure so tests can lock the mapping
  // against the evidence table in docs/investigations/opencode-v2-e1-evidence.md.
  function translateV2Event(type, data) {
    if (typeof type !== "string") return null;
    switch (type) {
      case "session.created":
        return { state: "idle", event: "SessionStart" };

      case "session.status": {
        // Defensive: documented v2 vocabulary (session.idle is deprecated in
        // favor of status.type). Shape not yet observed on a real stream; any
        // mismatch falls through to null and is ignored.
        const statusType = data && data.status && data.status.type;
        if (statusType === "idle") return { state: "attention", event: "Stop" };
        if (statusType === "busy") return { state: "thinking", event: "UserPromptSubmit" };
        return null;
      }

      case "session.step.started":
      case "session.reasoning.started":
      case "session.text.started":
        return { state: "thinking", event: "UserPromptSubmit" };

      case "session.tool.called":
        return { state: "working", event: "PreToolUse", identity: toolEventIdentity(data, "running") };

      case "session.tool.success":
        return { state: "working", event: "PostToolUse", identity: toolEventIdentity(data, "completed") };

      // v2.0.15's contract names this `session.tool.failed`; accept the older
      // `session.tool.error` spelling too so either host shape maps.
      case "session.tool.failed":
      case "session.tool.error":
        return { state: "error", event: "PostToolUseFailure", identity: toolEventIdentity(data, "error") };

      case "session.step.ended":
        // Per-step teardown only ends the turn when the model stopped on its
        // own; "tool-calls" steps continue into the next step.
        return data && data.finish === "stop"
          ? { state: "attention", event: "Stop" }
          : null;

      case "session.execution.succeeded":
        return { state: "attention", event: "Stop" };

      // Interruption ends the turn WITHOUT completing it: StopFailure is the
      // vocabulary's cancellation terminal (deriveSessionBadge maps it to the
      // "interrupted" badge and it is not a done event), so a cancelled turn
      // never increments completed turns while active state still clears.
      case "session.execution.interrupted":
        return { state: "error", event: "StopFailure" };

      case "session.execution.failed":
      case "session.error":
        return { state: "error", event: "StopFailure" };

      case "session.deleted":
        return { state: "sleeping", event: "SessionEnd" };

      default:
        return null;
    }
  }

  function snapshotV2Post(body, logTag) {
    const outbound = { ...(body || {}) };
    // The plugin runs inside the shared background service (ppid=1 on macOS):
    // the process tree belongs to the service, not to the user's terminal, so
    // source_pid / pid_chain / editor / tmux / orca are omitted rather than
    // reporting values that would focus the wrong window. agent_pid stays —
    // it truthfully identifies the opencode service process.
    outbound.agent_pid = process.pid;
    return {
      body: outbound,
      payload: JSON.stringify(outbound),
      logTag,
      reqId: ++_reqCounter,
    };
  }

  async function deliverV2StatePost(snapshot) {
    const candidates = getPortCandidates();
    for (const port of candidates) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
      try {
        const res = await fetch(`http://127.0.0.1:${port}${STATE_PATH}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: snapshot.payload,
          signal: controller.signal,
        });
        const header = res.headers.get(CLAWD_SERVER_HEADER);
        if (header === CLAWD_SERVER_ID) {
          _cachedPort = port;
          try { await res.text(); } catch {}
          debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} OK port=${port}`);
          return true;
        }
      } catch (err) {
        debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} port=${port} ERR ${err && err.name}/${err && err.message}`);
      } finally {
        clearTimeout(timer);
      }
    }
    _cachedPort = null;
    debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} EXHAUSTED all candidates failed`);
    return false;
  }

  // Compacted v1-parity per-session FIFO: serialized delivery, latest-lifecycle
  // coalescing, terminal beats queued work, hard pending cap.
  function isV2MetadataSnapshot(snapshot) {
    return !!(snapshot && snapshot.body && snapshot.body.metadata_only === true);
  }

  function settleV2Snapshot(snapshot) {
    if (snapshot && snapshot.settle) snapshot.settle();
  }

  function makeV2Snapshot(body, logTag) {
    const snapshot = snapshotV2Post(body, logTag);
    snapshot.completion = new Promise((resolve) => { snapshot.settle = resolve; });
    return snapshot;
  }

  async function drainV2StateQueue(sessionId, queue) {
    while (queue.pending.length > 0 || queue.active) {
      if (queue.active) {
        await queue.active.done;
        continue;
      }
      const snapshot = queue.pending.shift();
      queue.active = snapshot;
      try {
        const ok = await deliverV2StatePost(snapshot);
        snapshot.ok = ok;
      } catch (err) {
        snapshot.ok = false;
        debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} UNCAUGHT ${err && err.message}`);
      } finally {
        queue.active = null;
        settleV2Snapshot(snapshot);
      }
    }
    if (_statePostQueueBySession.get(sessionId) === queue) {
      _statePostQueueBySession.delete(sessionId);
    }
  }

  function postStateToClawdV2(body) {
    const sessionId = normalizeSessionId(body && body.session_id) || DEFAULT_SESSION_ID;
    const terminal = !!body && body.event === "SessionEnd";
    const metadata = isV2MetadataSnapshot({ body });
    const replaceable = !terminal && !metadata && !!body
      // Tool lifecycle events are recap's tool-call signal (and parallel
      // tools repeat the same working state), so they never coalesce.
      && ["UserPromptSubmit", "PreCompact"].includes(body.event);
    const snapshot = makeV2Snapshot(body, `STATE ${body.event}→${body.state}${metadata ? " meta" : ""}`);
    let queue = _statePostQueueBySession.get(sessionId);
    if (!queue) {
      queue = { pending: [], active: null, draining: false };
      _statePostQueueBySession.set(sessionId, queue);
    }

    const activeTerminal = !!(queue.active && queue.active.body && queue.active.body.event === "SessionEnd");
    const queuedTerminal = queue.pending.some((entry) => entry.body && entry.body.event === "SessionEnd");
    if (!terminal && (activeTerminal || queuedTerminal)) {
      settleV2Snapshot(snapshot);
      debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} dropped=after-terminal`);
      return snapshot.completion;
    }

    if (terminal) {
      for (const pending of queue.pending.splice(0)) settleV2Snapshot(pending);
      queue.pending.push(snapshot);
      debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} coalesced=terminal`);
    } else {
      const last = queue.pending.at(-1);
      if (metadata && last && isV2MetadataSnapshot(last)) {
        // Merge so a title push and a context-usage push never lose fields.
        Object.assign(last.body, snapshot.body);
        last.payload = JSON.stringify(last.body);
        settleV2Snapshot(snapshot);
        debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} coalesced=metadata-fields`);
        return snapshot.completion;
      }
      if (replaceable && last && ["UserPromptSubmit", "PreCompact"]
        .includes(last.body && last.body.event) && !(last.body && last.body.metadata_only === true)) {
        settleV2Snapshot(last);
        queue.pending[queue.pending.length - 1] = snapshot;
        debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} coalesced=latest-state`);
      } else {
        if (queue.pending.length >= V2_STATE_POST_MAX_PENDING) {
          const [dropped] = queue.pending.splice(0, 1);
          settleV2Snapshot(dropped);
          debugLog(`POST[${snapshot.reqId}] ${snapshot.logTag} overflow=dropped-old req=${dropped.reqId}`);
        }
        queue.pending.push(snapshot);
      }
    }

    if (!queue.draining) {
      queue.draining = true;
      void drainV2StateQueue(sessionId, queue).finally(() => { queue.draining = false; });
    }
    return snapshot.completion;
  }

  const V2_TOOL_LIFECYCLE_EVENTS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);

  function sendStateV2(state, eventName, sessionId, cwd, identity = null) {
    if (!state || !eventName) return undefined;
    const clawdSessionId = normalizeSessionId(sessionId) || DEFAULT_SESSION_ID;
    const body = {
      state,
      session_id: clawdSessionId,
      event: eventName,
      agent_id: AGENT_ID,
      hook_source: HOOK_SOURCE,
    };
    const title = _sessionTitleById.get(clawdSessionId);
    if (title) body.session_title = title;
    if (cwd) body.cwd = cwd;
    // v1 parity: child sessions stay out of the HUD and their completion is a
    // SessionEnd, not a root Stop.
    if (_sessionParentById.has(clawdSessionId)) body.headless = true;

    const lastState = _lastStatePerSession.get(clawdSessionId) || null;
    if (V2_TOOL_LIFECYCLE_EVENTS.has(eventName)) {
      // Tool lifecycle events bypass the same-state dedup (parallel tools
      // repeat "working") but deliver once per (call, phase) identity — the
      // recap tool-call counter reads these POSTs.
      if (identity) {
        const key = `${clawdSessionId}\0${identity}`;
        if (_toolEventSeen.has(key)) return undefined;
        _toolEventSeen.add(key);
        if (_toolEventSeen.size > TOOL_EVENT_SEEN_LIMIT) {
          const oldest = _toolEventSeen.values().next().value;
          if (oldest) _toolEventSeen.delete(oldest);
        }
      }
    } else if (body.state === lastState) {
      return undefined;
    }
    debugLog(`SEND ${lastState || "null"} → ${body.state} event=${body.event} session=${clawdSessionId}`);
    _lastStatePerSession.set(clawdSessionId, body.state);
    return postStateToClawdV2(body);
  }

  function sendMetadataV2(sessionId, fields) {
    const clawdSessionId = normalizeSessionId(sessionId);
    if (!clawdSessionId) return;
    const body = {
      state: "idle",
      session_id: clawdSessionId,
      event: "SessionUpdate",
      agent_id: AGENT_ID,
      hook_source: HOOK_SOURCE,
      metadata_only: true,
      ...fields,
    };
    postStateToClawdV2(body);
  }

  function captureV2Title(sessionId, title) {
    const normalized = normalizeSessionId(sessionId);
    if (!normalized || typeof title !== "string" || !title.trim()) return null;
    const prev = _sessionTitleById.get(normalized);
    if (prev === title) return null;
    _sessionTitleById.set(normalized, title);
    debugLog(`SESSION_TITLE session=${normalized} changed=true len=${title.length}`);
    return normalized;
  }

  // Recovered-session identity gate. The first event a session emits after a
  // service restart can be a tool call or a turn end, and the answer to "is
  // this a child session?" only arrives asynchronously from ctx.session.get.
  // Reporting it immediately as a root lifecycle is the bug: a child's Stop
  // would notify completion and its tool calls would enter recap. The gate
  // therefore owns the session's mapped lifecycle/tool events from the moment
  // hydration starts until its queue (including events appended while draining)
  // is fully delivered:
  //   - while hydration is pending, events accumulate in the gate queue;
  //   - once identity settles (success, failure, timeout, live session.created)
  //     the queue drains one event at a time, awaiting each delivery, so a late
  //     terminal cannot coalesce an event that has not been dispatched yet;
  //   - events arriving mid-drain append to the same queue and keep arrival
  //     order; only an empty queue (and a settled lookup) closes the gate.
  // Metadata (title, context usage) never depends on the parent map and keeps
  // flowing immediately. The gate is per session (one hung lookup cannot hold
  // another session back), hard-capped, and fail-open: a failed, timed-out or
  // unavailable lookup drains the staged events as root instead of wedging.
  function dispatchV2MappedEvent(sessionId, mapped, cwd) {
    const child = _sessionParentById.has(sessionId);
    // v1 parity: a child session's turn end is a SessionEnd, never a root Stop,
    // and its reports stay headless (sendStateV2 reads the parent map).
    if (child && mapped.event === "Stop") {
      return sendStateV2("sleeping", "SessionEnd", sessionId, cwd);
    }
    return sendStateV2(mapped.state, mapped.event, sessionId, cwd, mapped.identity);
  }

  function invalidateV2Hydration(sessionId) {
    // Deleting the token makes any in-flight continuation observe a mismatch
    // and bail before touching identity maps or draining its queue.
    _hydrationAttemptBySession.delete(sessionId);
  }

  function dropV2IdentityRecovery() {
    // Reload/dispose must be atomic: invalidate in-flight lookups, stop any
    // drain (the generation guard does that), discard the queues, and reset
    // every pending hydration state — including sessions whose lookup started
    // from an ignored/metadata-only event and never staged anything. done /
    // known / failed are kept, so identity already learned survives.
    _identityRecoveryGeneration += 1;
    for (const [sessionId, state] of _hydrationState) {
      if (state === "pending") _hydrationState.delete(sessionId);
    }
    _hydrationAttemptBySession.clear();
    _pendingIdentityBySession.clear();
    _identityDrainingBySession.clear();
  }

  // Serial per-session drain: dispatch one staged event, await its delivery,
  // then take the next (including events appended while waiting). A terminal
  // is therefore never dispatched ahead of an earlier staged event, so
  // postStateToClawdV2's terminal coalescing cannot swallow it.
  async function drainIdentityGate(sessionId) {
    const queue = _pendingIdentityBySession.get(sessionId);
    if (!queue || _identityDrainingBySession.has(sessionId)) return;
    _identityDrainingBySession.set(sessionId, queue);
    const generation = _identityRecoveryGeneration;
    try {
      while (true) {
        if (generation !== _identityRecoveryGeneration) return;
        const record = queue.shift();
        if (!record) break;
        try {
          const cwd = record.envelopeCwd || _sessionCwdById.get(sessionId) || null;
          const completion = dispatchV2MappedEvent(sessionId, record.mapped, cwd);
          if (completion && typeof completion.then === "function") await completion;
        } catch (err) {
          debugLog(`IDENTITY-GATE replay failed session=${sessionId}: ${err && err.message}`);
        }
      }
    } finally {
      if (_identityDrainingBySession.get(sessionId) === queue) {
        _identityDrainingBySession.delete(sessionId);
      }
      // Close the gate only when this drain is still current, its queue is
      // empty and the lookup is no longer pending; otherwise leave it open so
      // appended events keep arriving through the same ordered door.
      if (generation === _identityRecoveryGeneration
        && _pendingIdentityBySession.get(sessionId) === queue
        && queue.length === 0
        && _hydrationState.get(sessionId) !== "pending") {
        _pendingIdentityBySession.delete(sessionId);
      }
    }
  }

  // Append a mapped lifecycle/tool event to an open gate. The caller only
  // reaches here while the gate exists; the cap is a hard backstop with an
  // explicit drop-oldest overflow so the queue can never grow without bound.
  function enqueueIdentityGateEvent(queue, sessionId, mapped, envelopeCwd) {
    if (queue.length >= V2_IDENTITY_PENDING_MAX) {
      const dropped = queue.shift();
      debugLog(`IDENTITY-GATE overflow=dropped-old session=${sessionId} drop=${dropped.mapped.event}`);
    }
    queue.push({ mapped, envelopeCwd });
  }

  function handleV2Event(envelope) {
    if (!envelope || typeof envelope.type !== "string") return;
    const type = envelope.type;
    const data = envelope.data && typeof envelope.data === "object" ? envelope.data : {};
    const rawSessionId = typeof data.sessionID === "string" && data.sessionID
      ? data.sessionID
      : (envelope.durable && typeof envelope.durable.aggregateID === "string"
        ? envelope.durable.aggregateID
        : "");
    const sessionId = normalizeSessionId(rawSessionId) || null;
    if (sessionId && ["session.execution.interrupted", "session.execution.failed",
      "session.execution.succeeded", "session.deleted"].includes(type)) {
      abortV2BlockingPermissions(sessionId);
    }

    // Per-event cwd from the envelope location (authoritative for v2 —
    // ctx.location is the service-level directory, never a session cwd).
    const envelopeCwd = envelope.location && typeof envelope.location.directory === "string"
      && envelope.location.directory.trim()
      ? envelope.location.directory
      : null;
    if (sessionId && envelopeCwd) _sessionCwdById.set(sessionId, envelopeCwd);

    // Session identity side captures — no lifecycle is invented for them.
    if (type === "session.created" && sessionId) {
      const parentID = typeof data.parentID === "string" && data.parentID.trim()
        ? normalizeSessionId(data.parentID)
        : null;
      if (parentID) _sessionParentById.set(sessionId, parentID);
      if (data.model && typeof data.model === "object") {
        _sessionModelById.set(sessionId, {
          providerID: typeof data.model.providerID === "string" ? data.model.providerID : null,
          modelID: typeof data.model.id === "string" ? data.model.id : null,
        });
      }
      // A live creation carries the session identity; only sessions that
      // predate this load need the ctx.session.get hydration below. It also
      // supersedes any in-flight recovery lookup: invalidate the token so the
      // late result cannot overwrite this live identity. The event itself is
      // mapped (SessionStart) and enters the same gate in arrival order below;
      // the gate settles and drains once this handler reaches its tail.
      if (_hydrationState.get(sessionId) === "pending") invalidateV2Hydration(sessionId);
      _hydrationState.set(sessionId, "known");
    }

    if (type === "session.step.started" && sessionId && data.model && typeof data.model === "object") {
      _sessionModelById.set(sessionId, {
        providerID: typeof data.model.providerID === "string" ? data.model.providerID : null,
        modelID: typeof data.model.id === "string" ? data.model.id : null,
      });
    }

    if (type === "session.step.ended" && sessionId) {
      // Context usage is the step's own token accounting (context occupancy).
      // session.usage.updated carries the session's cumulative billing totals
      // and must never feed it (it pins any percentage at 100%).
      reportV2ContextUsage(sessionId, data);
    }

    if (sessionId) ensureV2SessionHydration(rawSessionId);

    if (type === "session.renamed") {
      const titled = captureV2Title(sessionId, data.title);
      if (titled) sendMetadataV2(titled, { session_title: data.title });
      return;
    }

    // Defensive capture: if a future minor reintroduces session-info payloads
    // (info.directory / info.title on created/updated), honor them like v1 did.
    const info = data.info && typeof data.info === "object" ? data.info : null;
    if (info && sessionId) {
      if (typeof info.title === "string" && info.title.trim()) {
        const titled = captureV2Title(sessionId, info.title);
        if (titled) sendMetadataV2(titled, { session_title: info.title });
      }
      if (typeof info.directory === "string" && info.directory.trim() && !envelopeCwd) {
        _sessionCwdById.set(sessionId, info.directory);
      }
    }

    const mapped = translateV2Event(type, data);
    if (!mapped) {
      // Log ignored session.* events only — low-frequency and diagnostic; the
      // streaming text/reasoning delta events never reach translateV2Event's
      // mapped path but still hit this branch, so gate the log on frequency.
      if (type.startsWith("session.") && !type.endsWith(".delta")) {
        debugLog(`IGNORE ${type}`);
      }
      return;
    }
    if (!sessionId) {
      debugLog(`DROP ${type} event=${mapped.event} reason=no-session-id`);
      return;
    }
    // While the identity gate is open (lookup pending or drain in progress),
    // every mapped lifecycle/tool event enters the same ordered queue so it is
    // classified with the resolved parent and cannot overtake an earlier event.
    const gateQueue = _pendingIdentityBySession.get(sessionId);
    if (gateQueue) {
      enqueueIdentityGateEvent(gateQueue, sessionId, mapped, envelopeCwd);
      // A settled gate may need a kick (hydration continuation also kicks it);
      // while pending we wait for that continuation.
      if (_hydrationState.get(sessionId) !== "pending") void drainIdentityGate(sessionId);
      return;
    }
    dispatchV2MappedEvent(sessionId, mapped, envelopeCwd || _sessionCwdById.get(sessionId) || null);
  }

  // Context usage is the step's own token accounting (context occupancy).
  // The model limit resolves from the ctx.model registry in the background:
  // the sample ships immediately with what is known and is re-pushed once the
  // limit lands, so nothing blocks the shared event consumption path and a
  // first-observed sample does not keep a missing limit forever.
  const _lastUsedBySession = new Map();

  async function resolveV2ModelLimit(model) {
    if (!model || !model.modelID) return null;
    const key = `${model.providerID || ""}\u0000${model.modelID}`;
    if (_modelLimitCache.has(key)) return _modelLimitCache.get(key);
    let limit = null;
    try {
      const registry = _ctx && _ctx.model && typeof _ctx.model.list === "function" ? await _ctx.model.list() : null;
      const models = Array.isArray(registry) ? registry : (registry && registry.data) || [];
      const match = models.find((entry) => entry
        && (entry.id === model.modelID || entry.modelID === model.modelID)
        && (!model.providerID || entry.providerID === model.providerID));
      if (match && match.limit && Number.isFinite(match.limit.context) && match.limit.context > 0) {
        limit = match.limit.context;
      }
    } catch (err) {
      debugLog(`CTX limit lookup failed: ${err && err.message}`);
    }
    // Misses are not cached: a later registry reload may resolve the model.
    if (limit == null) return null;
    _modelLimitCache.set(key, limit);
    return limit;
  }

  function pushV2ContextUsage(sessionId) {
    const used = _lastUsedBySession.get(sessionId);
    if (used == null) return;
    const model = _sessionModelById.get(sessionId) || null;
    const cachedLimit = model ? _modelLimitCache.get(`${model.providerID || ""}\u0000${model.modelID}`) : null;
    sendMetadataV2(sessionId, {
      context_usage: { used, limit: cachedLimit == null ? null : cachedLimit, source: "opencode" },
    });
    if (model && cachedLimit == null) {
      void resolveV2ModelLimit(model).then((limit) => {
        if (limit != null) pushV2ContextUsage(sessionId);
      });
    }
  }

  function reportV2ContextUsage(sessionId, data) {
    const used = extractContextUsageUsed(data && data.tokens);
    if (used == null) return;
    _lastUsedBySession.set(sessionId, used);
    pushV2ContextUsage(sessionId);
  }

  // First-seen sessions (for example after a service restart) carry their
  // identity in ctx.session.get, not in any event. Hydrate once per session
  // in the background: bounded, off the shared consumption path, never
  // retried after a failure, and it only fills maps — no lifecycle event is
  // invented for the recovered session. The gate queue is opened here, before
  // the lookup settles, so every event that arrives meanwhile (including
  // ignored/metadata-only events that never stage) is owned by the gate; every
  // terminal outcome (success, failure, timeout, invalidation) settles it.
  function ensureV2SessionHydration(rawSessionId) {
    const sessionId = normalizeSessionId(rawSessionId);
    if (!sessionId || _hydrationState.has(sessionId)) return;
    const sessionApi = _ctx && _ctx.session && typeof _ctx.session.get === "function" ? _ctx.session : null;
    if (!sessionApi) {
      _hydrationState.set(sessionId, "failed");
      return;
    }
    _hydrationState.set(sessionId, "pending");
    if (!_pendingIdentityBySession.has(sessionId)) _pendingIdentityBySession.set(sessionId, []);
    const attempt = {};
    _hydrationAttemptBySession.set(sessionId, attempt);
    void (async () => {
      let info;
      try {
        const timeout = new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error("hydration timeout")), HYDRATION_TIMEOUT_MS);
          if (timer && typeof timer.unref === "function") timer.unref();
        });
        // The host API speaks raw session ids; only internal maps use the
        // namespaced form.
        info = await Promise.race([sessionApi.get({ sessionID: rawSessionId }), timeout]);
      } catch (err) {
        if (_hydrationAttemptBySession.get(sessionId) !== attempt) return;
        _hydrationAttemptBySession.delete(sessionId);
        _hydrationState.set(sessionId, "failed");
        debugLog(`HYDRATE session=${sessionId} failed: ${err && err.message}`);
        // Fail-open, bounded: drain the staged events as root rather than
        // leaving them (or the session) wedged forever.
        void drainIdentityGate(sessionId);
        return;
      }
      // A live session.created, reload or dispose may have invalidated this
      // lookup while it was in flight; never let it overwrite live identity.
      if (_hydrationAttemptBySession.get(sessionId) !== attempt) return;
      _hydrationAttemptBySession.delete(sessionId);
      _hydrationState.set(sessionId, "done");
      if (info && typeof info === "object") {
        const parentID = typeof info.parentID === "string" && info.parentID.trim()
          ? normalizeSessionId(info.parentID)
          : null;
        if (parentID) _sessionParentById.set(sessionId, parentID);
        if (info.model && typeof info.model === "object" && !_sessionModelById.has(sessionId)) {
          _sessionModelById.set(sessionId, {
            providerID: typeof info.model.providerID === "string" ? info.model.providerID : null,
            modelID: typeof info.model.id === "string" ? info.model.id : null,
          });
        }
        const directory = info.location && typeof info.location.directory === "string"
          && info.location.directory.trim()
          ? info.location.directory
          : null;
        // The per-event envelope cwd is authoritative; only fill a gap.
        if (directory && !_sessionCwdById.has(sessionId)) _sessionCwdById.set(sessionId, directory);
        const titled = captureV2Title(sessionId, info.title);
        if (titled) sendMetadataV2(titled, { session_title: info.title });
        if (_lastUsedBySession.has(sessionId)) pushV2ContextUsage(sessionId);
      }
      void drainIdentityGate(sessionId);
    })();
  }

  function rememberAlwaysAllow(sessionId, action) {
    const normalized = normalizeSessionId(sessionId);
    if (!normalized || typeof action !== "string" || !action) return;
    const key = `${normalized}\u0000${action}`;
    _alwaysAllowedBySessionAction.delete(key);
    _alwaysAllowedBySessionAction.set(key, true);
    while (_alwaysAllowedBySessionAction.size > V2_ALWAYS_ALLOW_MAX_ENTRIES) {
      const oldest = _alwaysAllowedBySessionAction.keys().next().value;
      if (oldest == null) break;
      _alwaysAllowedBySessionAction.delete(oldest);
    }
  }

  // Forward every resource verbatim (objects as JSON strings). The whole-body
  // byte budget checked by the caller is the ONLY truncation boundary: an
  // "allow" decides the whole ask, so a silently dropped or clipped resource
  // would approve something the user never saw.
  function normalizeV2Resources(value) {
    const resources = Array.isArray(value) ? value : [];
    return resources.map((item) => (typeof item === "string" ? item
      : (item && typeof item === "object" ? JSON.stringify(item) : String(item))));
  }

  function buildV2PermissionBody(event, requestId) {
    const sessionId = normalizeSessionId(typeof event.sessionID === "string" ? event.sessionID : "")
      || DEFAULT_SESSION_ID;
    const action = typeof event.action === "string" && event.action ? event.action : "unknown";
    const forwardedResources = normalizeV2Resources(event.resources);
    const body = {
      agent_id: AGENT_ID,
      hook_source: HOOK_SOURCE,
      tool_name: action,
      tool_input: forwardedResources.length === 1
        ? { resource: forwardedResources[0] }
        : { resources: forwardedResources },
      // v2 has no host-side pattern persistence; the single always-candidate is
      // the action itself and resolves to a session-scoped in-plugin rule.
      patterns: [],
      always: [action],
      session_id: sessionId,
      request_id: requestId,
    };
    // Best-effort cwd learned from the event envelope (location.directory) —
    // improves the bubble's session folder; omitted when unknown.
    const cwd = _sessionCwdById.get(sessionId);
    if (cwd) body.cwd = cwd;
    const metadata = event.metadata;
    if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
      body.permission_metadata = metadata;
    }
    return body;
  }

  // Decision contract with Clawd's v2 blocking adapter (server-route-permission
  // opencode-v2 branch): 200 + identity header + JSON { decision, message? }
  // resolves the await; every other status (including 204), identity mismatch,
  // unparseable body, timeout and transport error all mean "no decision" and
  // leave the effect untouched.
  async function deliverV2BlockingPermission(snapshot) {
    const candidates = getPermissionPortCandidates();
    for (const port of candidates) {
      if (snapshot.cancelled) return { decision: null };
      const controller = new AbortController();
      const sessionId = snapshot.body.session_id;
      let pending = _blockingPermissionsBySession.get(sessionId);
      if (!pending) {
        pending = new Set();
        _blockingPermissionsBySession.set(sessionId, pending);
      }
      const item = { controller, snapshot };
      pending.add(item);
      const timer = setTimeout(() => controller.abort(), V2_PERMISSION_BLOCKING_TIMEOUT_MS);
      try {
        const res = await fetch(`http://127.0.0.1:${port}/permission`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: snapshot.payload,
          signal: controller.signal,
        });
        const header = res.headers.get(CLAWD_SERVER_HEADER);
        if (header !== CLAWD_SERVER_ID) {
          debugLog(`PERM[${snapshot.reqId}] port=${port} identity-mismatch header=${header}`);
          continue;
        }
        if (res.status === 204) {
          try { await res.text(); } catch {}
          return { decision: null };
        }
        const text = await res.text();
        // Only a 200 carries Clawd's decision. A 403/500 body that happens to
        // contain a valid JSON decision must never be honoured — drain it and
        // treat it as no-decision so the native prompt takes over.
        if (res.status !== 200) {
          debugLog(`PERM[${snapshot.reqId}] port=${port} status=${res.status} no-decision`);
          return { decision: null };
        }
        let parsed = null;
        try { parsed = JSON.parse(text); } catch {}
        const decision = parsed && typeof parsed.decision === "string" ? parsed.decision : null;
        if (decision !== "allow" && decision !== "always" && decision !== "deny") {
          debugLog(`PERM[${snapshot.reqId}] port=${port} unsupported-decision`);
          return { decision: null };
        }
        return {
          decision,
          message: parsed && typeof parsed.message === "string" ? parsed.message : "",
        };
      } catch (err) {
        debugLog(`PERM[${snapshot.reqId}] port=${port} ERR ${err && err.name}/${err && err.message}`);
      } finally {
        clearTimeout(timer);
        pending.delete(item);
        if (pending.size === 0 && _blockingPermissionsBySession.get(sessionId) === pending) {
          _blockingPermissionsBySession.delete(sessionId);
        }
      }
    }
    return { decision: null };
  }

  // evaluate-hook callback. Runs for host-configured allow AND ask effects;
  // configured deny is final and never reaches the hook (upstream docs). Any
  // failure path leaves `event.effect` untouched so the native prompt wins —
  // this hook must never throw into the host.
  async function handleV2PermissionEvaluate(event) {
    if (!event || typeof event !== "object") return;
    if (event.effect !== "ask") return;

    const sessionId = normalizeSessionId(typeof event.sessionID === "string" ? event.sessionID : "");
    const action = typeof event.action === "string" && event.action ? event.action : "unknown";
    const alwaysKey = `${sessionId}\u0000${action}`;
    if (_alwaysAllowedBySessionAction.has(alwaysKey)) {
      event.effect = "allow";
      debugLog(`PERM always-hit session=${sessionId || "(default)"} action=${action}`);
      return;
    }

    const toolCallId = event.source && typeof event.source.id === "string" && event.source.id
      ? event.source.id
      : `req${++_permissionReqCounter}`;
    // `request_id` stays tool-call-scoped: E1/E2 evidence shows one tool call
    // can raise SEVERAL distinct asks (external_directory + edit) that all share
    // source.id and this request_id, so it is NOT an ask identity. Every ask is
    // forwarded independently — residual hooks are removed by disposing their
    // registration (see setup), never by collapsing content here.
    const requestId = `v2:${toolCallId}`;
    const body = buildV2PermissionBody(event, requestId);
    const payload = JSON.stringify(body);
    if (Buffer.byteLength(payload, "utf8") > V2_PERMISSION_MAX_BODY_BYTES) {
      debugLog(`PERM skip action=${action} reason=body-over-budget bytes=${Buffer.byteLength(payload, "utf8")}`);
      return;
    }

    const snapshot = {
      body,
      payload,
      reqId: ++_reqCounter,
      logTag: `PERM action=${action} req=${requestId}`,
    };
    debugLog(`PERM forward action=${action} session=${sessionId || "(default)"} req=${requestId}`);
    const outcome = await deliverV2BlockingPermission(snapshot);
    if (snapshot.cancelled) return;
    if (outcome.decision === "allow") {
      event.effect = "allow";
      debugLog(`PERM resolved allow req=${requestId}`);
    } else if (outcome.decision === "always") {
      rememberAlwaysAllow(sessionId, action);
      event.effect = "allow";
      debugLog(`PERM resolved always req=${requestId}`);
    } else if (outcome.decision === "deny") {
      event.effect = "deny";
      if (outcome.message) event.message = outcome.message;
      debugLog(`PERM resolved deny req=${requestId}`);
    } else {
      debugLog(`PERM no-decision → native prompt req=${requestId}`);
    }
  }

  // Plugin definition (the object form v2's loader requires). setup runs when
  // the service loads the plugin and returns its cleanup function.
  const definition = {
    id: pluginId,
    async setup(ctx) {
      // #1026 orphan inert gate — before every side effect, exactly like v1.
      const managedGate = evaluateManagedLayoutGate(import.meta.url, {
        agentId: AGENT_ID,
        pluginDirName: markerPluginDirName,
      });
      if (managedGate.mode === "inert") {
        return () => {};
      }
      resetDebugLog();
      _ctx = ctx;
      const app = ctx && ctx.app && typeof ctx.app === "object" ? ctx.app : {};
      debugLog(`INIT v2 pid=${process.pid} app=${app.name || "?"}@${app.version || "?"} gate=${managedGate.mode}`);

      // Reload idempotency: a host reload() re-runs setup. Tear down the
      // previous generation so exactly one event loop and one evaluate hook stay
      // live. The teardown is captured locally (not read off the shared field at
      // call time) so a later, superseded cleanup cannot touch this generation.
      const controller = new AbortController();
      const instance = { disposed: false, registration: null };
      const disposeRegistration = (registration) => {
        if (!registration) return undefined;
        if (typeof registration === "function") return registration();
        if (typeof registration.dispose === "function") return registration.dispose();
        return undefined;
      };
      // Bounded wrapper: a host whose registration.dispose() hangs must not
      // wedge reload or plugin unload. The bound only logs; local teardown has
      // already run by the time this is called.
      const disposeRegistrationBounded = (registration) => {
        let pending;
        try {
          pending = disposeRegistration(registration);
        } catch (err) {
          debugLog(`EVALUATE dispose-failed: ${err && err.message}`);
          return Promise.resolve();
        }
        if (!pending || typeof pending.then !== "function") return Promise.resolve(pending);
        return new Promise((resolve) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            debugLog(`EVALUATE dispose-timeout ms=${V2_REGISTRATION_DISPOSE_TIMEOUT_MS}`);
            resolve();
          }, V2_REGISTRATION_DISPOSE_TIMEOUT_MS);
          if (timer && typeof timer.unref === "function") timer.unref();
          pending.then(
            () => { if (settled) return; settled = true; clearTimeout(timer); resolve(); },
            (err) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              debugLog(`EVALUATE dispose-failed: ${err && err.message}`);
              resolve();
            },
          );
        });
      };
      // Local teardown is SYNCHRONOUS and runs BEFORE the (possibly slow)
      // registration dispose: a superseded generation must not clear the next
      // instance's identity-recovery state when its dispose finally resolves.
      const disposeThisInstance = () => {
        instance.disposed = true;
        for (const sessionId of _blockingPermissionsBySession.keys()) abortV2BlockingPermissions(sessionId);
        controller.abort();
        dropV2IdentityRecovery();
        const registration = instance.registration;
        instance.registration = null;
        return disposeRegistrationBounded(registration);
      };

      // Publish THIS instance's dispose BEFORE any await. A reload that starts
      // while we are still setting up can then retire us, and the registration
      // is disposed the moment it resolves instead of leaving a live hook.
      const previousDispose = definition._dispose;
      definition._dispose = disposeThisInstance;
      if (previousDispose) {
        try {
          const pending = previousDispose();
          // NEVER await the previous generation's registration dispose: a slow
          // or hung host dispose must not delay this generation's subscription.
          // Its own promise is already bounded and never rejects.
          if (pending && typeof pending.catch === "function") pending.catch(() => {});
        } catch {}
      }
      if (instance.disposed) {
        return async () => {};
      }

      // Event subscription FIRST — state reporting must never wait on the
      // permission-hook registration (a host that never resolves hook() would
      // otherwise leave Clawd blind to all v2 events).
      if (ctx && ctx.event && typeof ctx.event.subscribe === "function") {
        void (async () => {
          for await (const envelope of ctx.event.subscribe({ signal: controller.signal })) {
            try {
              handleV2Event(envelope);
            } catch (err) {
              debugLog(`ERROR in v2 event handler: ${err && err.message}`);
            }
          }
          debugLog("EVENT stream ended");
        })().catch((err) => {
          // Intentional disposal aborts the iterator; anything else is an
          // unexpected subscription failure and must stay visible.
          const aborted = controller.signal.aborted
            || (err && (err.name === "AbortError" || err.code === "ABORT_ERR"));
          if (aborted) {
            debugLog("EVENT stream aborted by dispose");
          } else {
            debugLog(`EVENT stream error: ${err && err.message}`);
          }
        });
        debugLog("EVENT subscription started");
      } else {
        debugLog("EVENT subscribe unavailable");
      }

      // Hook registration is DETACHED: setup never blocks on it. opencode
      // upstream v2.0.15 (packages/plugin/src/promise/registration.ts) returns
      // Promise<Registration>; a synchronous function / { dispose() } object is
      // tolerated too.
      if (ctx && ctx.permission && typeof ctx.permission.hook === "function") {
        let registrationPromise;
        try {
          registrationPromise = ctx.permission.hook("evaluate", (event) => {
            // opencode upstream v2.0.15 (packages/core/src/plugin/hooks.ts)
            // trigger() calls every still-registered callback in sequence with
            // the SAME mutable event, and our own registration.dispose() is
            // async — so during a reload window the retired generation's
            // callback can still fire. It must do nothing: otherwise it would
            // forward an ask the current generation then forwards again.
            if (instance.disposed) return;
            // Never throw into the host: a rejected evaluate callback must not
            // wedge the permission pipeline.
            return handleV2PermissionEvaluate(event).catch((err) => {
              debugLog(`PERM hook error: ${err && err.message}`);
            });
          });
        } catch (err) {
          debugLog(`EVALUATE register-failed: ${err && err.message}`);
          registrationPromise = null;
        }
        if (registrationPromise) {
          Promise.resolve(registrationPromise).then((registration) => {
            if (instance.disposed) {
              // Retired while the registration was in flight: dispose it now.
              return disposeRegistrationBounded(registration);
            }
            instance.registration = registration || null;
            debugLog("EVALUATE hook registered");
            return undefined;
          }, (err) => {
            // A rejected registration must not fail setup or leak an unhandled
            // rejection; event handling continues without a live hook.
            debugLog(`EVALUATE register-failed: ${err && err.message}`);
          });
        }
      } else {
        debugLog("EVALUATE unavailable: no ctx.permission.hook");
      }

      return async () => {
        // Only dispose if this cleanup's generation is still the active one. A
        // cleanup that fires after a newer setup replaced it must leave the new
        // subscription and identity-recovery state completely untouched.
        if (definition._dispose !== disposeThisInstance) return;
        definition._dispose = null;
        try { await disposeThisInstance(); } catch {}
      };
    },
  };

  const __testInternalsV2 = {
    buildStateBody: (state, eventName, sessionId) => {
      const clawdSessionId = normalizeSessionId(sessionId) || DEFAULT_SESSION_ID;
      const body = {
        state, session_id: clawdSessionId, event: eventName,
        agent_id: AGENT_ID, hook_source: HOOK_SOURCE,
      };
      const title = _sessionTitleById.get(clawdSessionId);
      if (title) body.session_title = title;
      return body;
    },
    translateV2Event,
    handleV2Event,
    handleV2PermissionEvaluate,
    buildV2PermissionBody,
    deliverV2BlockingPermission,
    deliverV2StatePost: (snapshot) => deliverV2StatePost(snapshot),
    postStateToClawdV2,
    sendStateV2,
    sendMetadataV2,
    reportV2ContextUsage,
    pushV2ContextUsage,
    ensureV2SessionHydration,
    resolveV2ModelLimit,
    rememberAlwaysAllow,
    captureV2Title,
    getPortCandidates,
    getPermissionPortCandidates,
    readRuntimePort,
    readPermissionRuntimePort,
    flushDebugLog,
    get _debugLogPath() { return DEBUG_LOG_PATH; },
    get _cachedPort() { return _cachedPort; },
    set _cachedPort(v) { _cachedPort = v; },
    get _lastStatePerSession() { return _lastStatePerSession; },
    get _sessionTitleById() { return _sessionTitleById; },
    get _sessionCwdById() { return _sessionCwdById; },
    get _sessionParentById() { return _sessionParentById; },
    get _sessionModelById() { return _sessionModelById; },
    get _lastUsedBySession() { return _lastUsedBySession; },
    get _toolEventSeen() { return _toolEventSeen; },
    get _hydrationState() { return _hydrationState; },
    get _pendingIdentityBySession() { return _pendingIdentityBySession; },
    get _hydrationAttemptBySession() { return _hydrationAttemptBySession; },
    get _identityDrainingBySession() { return _identityDrainingBySession; },
    get _identityPendingMax() { return V2_IDENTITY_PENDING_MAX; },
    get _alwaysAllowedBySessionAction() { return _alwaysAllowedBySessionAction; },
    get _statePostQueueBySession() { return _statePostQueueBySession; },
  };
  Object.defineProperty(definition, "__test", { value: __testInternalsV2 });

  return definition;
}
