// src/focus.js — Terminal focus system (PowerShell persistent process + macOS osascript)
// Extracted from main.js L1030-1335

const fs = require("fs");
const http = require("http");
const os = require("os");
const crypto = require("crypto");
const path = require("path");
const { execFile, spawn } = require("child_process");
const { quotePowerShellSingleArg } = require("../hooks/json-utils");
const { isKdeWaylandSession } = require("./session-focus");
const { createKwinScripting, parseGdbusInteger, parseGdbusString } = require("./kwin-scripting");

const isMac = process.platform === "darwin";
const isWin = process.platform === "win32";
const isLinux = process.platform === "linux";

// ── Mac-only: Superset workspace deep-link helpers ──────────────────────────
// Superset.app is a multi-workspace Electron host. The generic
// `set frontmost of process whose unix id is N` script only activates the app
// — it can't switch the visible workspace to the worktree the request came
// from. Use the reverse-engineered `superset://workspace/<id>` URL scheme to
// navigate (observed 2026-05-08; internal scheme, no stability guarantee).
//
// `open` is given `-b com.superset.desktop` so a stale Superset DMG that
// LaunchServices still claims for the scheme cannot intercept the deep link.
//
// These helpers are at module scope so the unit tests can exercise them
// without standing up the full Electron context.

const SUPERSET_BUNDLE_ID = "com.superset.desktop";

function findSupersetDataDirs(homeDir) {
  // Superset by default lives in ~/.superset, but custom instances use
  // `~/.superset-<name>` and the matching URL scheme `superset-<name>://`.
  const home = homeDir || os.homedir();
  try {
    return fs.readdirSync(home, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith(".superset"))
      .map((e) => path.join(home, e.name))
      .filter((dir) => {
        try { return fs.existsSync(path.join(dir, "local.db")); }
        catch { return false; }
      });
  } catch { return []; }
}

function supersetSchemeForDir(dir) {
  const base = path.basename(dir);
  if (base === ".superset") return "superset";
  if (base.startsWith(".superset-")) return `superset-${base.slice(".superset-".length)}`;
  return null;
}

function querySupersetWorkspaceId(dbPath, cwd, callback) {
  // Async callback form: invoke `callback(id|null)`. Spawning sqlite3 as a
  // child process with execFile keeps the Electron main event loop free
  // even on cold disks where the read can take a few hundred ms.
  if (!cwd) return callback(null);
  const candidates = [cwd];
  try {
    const real = fs.realpathSync(cwd);
    if (real && real !== cwd) candidates.push(real);
  } catch {}
  const tryNext = (idx) => {
    if (idx >= candidates.length) return callback(null);
    const escaped = candidates[idx].replace(/'/g, "''");
    const sql = `SELECT ws.id FROM workspaces ws JOIN worktrees w ON w.id = ws.worktree_id WHERE w.path = '${escaped}' ORDER BY COALESCE(ws.last_opened_at, 0) DESC LIMIT 1;`;
    execFile("sqlite3", ["-readonly", dbPath, sql], { encoding: "utf8", timeout: 1500 }, (err, stdout) => {
      if (err) return tryNext(idx + 1);
      const trimmed = (stdout || "").trim();
      if (trimmed) return callback(trimmed);
      tryNext(idx + 1);
    });
  };
  tryNext(0);
}

module.exports = function initFocus(ctx) {

const FOCUS_RESULT_PREFIX = "__CLAWD_FOCUS_RESULT__ ";

const PS_FOCUS_ADDTYPE = `
Add-Type @"
using System;
using System.Collections.Generic;
using System.Text;
using System.Runtime.InteropServices;
public class WinFocus {
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
    [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int maxCount);
    [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int maxCount);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(uint dwProcessId);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool FreeConsole();
    [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct HARDWAREINPUT {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }
    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
        public uint type;
        public INPUTUNION u;
    }
    public static bool WaitForForeground(IntPtr hWnd) {
        if (GetForegroundWindow() == hWnd) return true;
        for (int i = 0; i < 6; i++) {
            System.Threading.Thread.Sleep(5);
            if (GetForegroundWindow() == hWnd) return true;
        }
        return false;
    }
    public static void SendMenuMaskedAlt() {
        INPUT[] inputs = new INPUT[4];
        inputs[0].type = 1;
        inputs[0].u.ki.wVk = 0x12;
        inputs[1].type = 1;
        inputs[1].u.ki.wVk = 0xE8;
        inputs[2].type = 1;
        inputs[2].u.ki.wVk = 0xE8;
        inputs[2].u.ki.dwFlags = 2;
        inputs[3].type = 1;
        inputs[3].u.ki.wVk = 0x12;
        inputs[3].u.ki.dwFlags = 2;
        SendInput(4, inputs, Marshal.SizeOf(typeof(INPUT)));
    }
    public static void Focus(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return;
        if (IsIconic(hWnd)) ShowWindow(hWnd, 9);
        if (GetForegroundWindow() == hWnd) return;
        if (SetForegroundWindow(hWnd) && WaitForForeground(hWnd)) return;
        if ((GetAsyncKeyState(0x12) & 0x8000) == 0) {
            SendMenuMaskedAlt();
        }
        SetForegroundWindow(hWnd);
    }
    public static bool IsUsableWindow(IntPtr hWnd) {
        return hWnd != IntPtr.Zero && IsWindow(hWnd) && IsWindowVisible(hWnd);
    }
    public static string GetWindowClassNameString(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return "";
        var sb = new StringBuilder(256);
        GetClassName(hWnd, sb, sb.Capacity);
        return sb.ToString();
    }
    public static bool IsWindowClass(IntPtr hWnd, string className) {
        return String.Equals(
            GetWindowClassNameString(hWnd),
            className,
            StringComparison.OrdinalIgnoreCase
        );
    }
    public static bool IsUsableWindowsTerminalWindow(IntPtr hWnd) {
        return IsUsableWindow(hWnd) && IsWindowClass(hWnd, "CASCADIA_HOSTING_WINDOW_CLASS");
    }
    public static bool IsLegacyConsoleWindow(IntPtr hWnd) {
        return IsUsableWindow(hWnd) && IsWindowClass(hWnd, "ConsoleWindowClass");
    }
    public static IntPtr FindConsoleWindowForPid(uint targetPid) {
        // Console shells such as powershell.exe / pwsh.exe can have
        // MainWindowHandle == 0 because the visible HWND belongs to the
        // console host. Attaching briefly lets us retrieve that HWND.
        // A helper that has called FreeConsole exits after it finishes the
        // current batch of stdin, taking any queued commands with it. So the
        // generated script only probes when no other branch found a window, and
        // Node replaces the helper after it exits.
        FreeConsole();
        if (!AttachConsole(targetPid)) return IntPtr.Zero;
        IntPtr hWnd = GetConsoleWindow();
        FreeConsole();
        return hWnd;
    }
    public static IntPtr[] FindByPidTitles(uint targetPid, string[] subs) {
        var found = new List<IntPtr>();
        if (subs == null || subs.Length == 0) return found.ToArray();
        EnumWindows((hWnd, _) => {
            if (!IsWindowVisible(hWnd)) return true;
            uint pid; GetWindowThreadProcessId(hWnd, out pid);
            if (pid != targetPid) return true;
            int len = GetWindowTextLength(hWnd);
            if (len == 0) return true;
            var sb = new StringBuilder(len + 1);
            GetWindowText(hWnd, sb, sb.Capacity);
            var title = sb.ToString();
            foreach (string sub in subs) {
                if (!String.IsNullOrEmpty(sub) &&
                    title.IndexOf(sub, StringComparison.OrdinalIgnoreCase) >= 0) {
                    // Count each top-level window only once even if several
                    // cwd fragments match the same title.
                    found.Add(hWnd);
                    break;
                }
            }
            return true;
        }, IntPtr.Zero);
        return found.ToArray();
    }
    public static IntPtr[] FindVisibleWindowsForPid(uint targetPid) {
        var found = new List<IntPtr>();
        var titled = new List<IntPtr>();
        var unowned = new List<IntPtr>();
        var unownedTitled = new List<IntPtr>();
        var terminalHost = new List<IntPtr>();
        var terminalHostTitled = new List<IntPtr>();
        EnumWindows((hWnd, _) => {
            if (!IsWindowVisible(hWnd)) return true;
            uint pid; GetWindowThreadProcessId(hWnd, out pid);
            if (pid != targetPid) return true;
            bool hasOwner = GetWindow(hWnd, 4) != IntPtr.Zero; // GW_OWNER
            int len = GetWindowTextLength(hWnd);
            string className = GetWindowClassNameString(hWnd);
            bool isTerminalHost = String.Equals(
                className,
                "CASCADIA_HOSTING_WINDOW_CLASS",
                StringComparison.OrdinalIgnoreCase
            );
            if (!hasOwner) unowned.Add(hWnd);
            if (len > 0) titled.Add(hWnd);
            if (!hasOwner && len > 0) unownedTitled.Add(hWnd);
            if (isTerminalHost) terminalHost.Add(hWnd);
            if (isTerminalHost && len > 0) terminalHostTitled.Add(hWnd);
            found.Add(hWnd);
            return true;
        }, IntPtr.Zero);
        if (terminalHostTitled.Count > 0) return terminalHostTitled.ToArray();
        if (terminalHost.Count > 0) return terminalHost.ToArray();
        if (unownedTitled.Count > 0) return unownedTitled.ToArray();
        if (titled.Count > 0) return titled.ToArray();
        if (unowned.Count > 0) return unowned.ToArray();
        return found.ToArray();
    }
}
"@

function Write-ClawdFocusResult([string]$token, [string]$reason, [IntPtr]$targetHwnd, [IntPtr]$foregroundHwnd, [bool]$confirmed) {
    if (-not $token) { $token = '' }
    if (-not $reason) { $reason = 'unknown' }
    $status = if ($confirmed) { 'confirmed' } else { 'unconfirmed' }
    $payload = [ordered]@{
        token = $token
        reason = $reason
        targetHwnd = if ($targetHwnd -ne [IntPtr]::Zero) { [string]$targetHwnd.ToInt64() } else { $null }
        foregroundHwnd = if ($foregroundHwnd -ne [IntPtr]::Zero) { [string]$foregroundHwnd.ToInt64() } else { $null }
        confirmed = [bool]$confirmed
        status = $status
    } | ConvertTo-Json -Compress
    Write-Output ('${FOCUS_RESULT_PREFIX}' + $payload)
}
`;

function psUtf8Expression(value) {
  const b64 = Buffer.from(String(value || ""), "utf8").toString("base64");
  return `([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')))`;
}

function normalizeHwndString(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!/^[1-9]\d{0,18}$/.test(text)) return null;
  try {
    return BigInt(text) <= 9223372036854775807n ? text : null;
  } catch {
    return null;
  }
}

function psSingleQuotedString(value) {
  return quotePowerShellSingleArg(value || "");
}

function makeFocusCmd(sourcePid, cwdCandidates, focusCacheKey = null, wtHwnd = null, focusToken = "", cacheCwdCandidates = cwdCandidates, orcaHosted = false) {
  // Walk up the process tree (same proven logic as before).
  // Windows Terminal needs title matching because one WT process can represent
  // multiple tabs/windows. Other parent windows keep direct PID focus.
  // Base64-encode cwd candidates so CJK/Unicode chars survive the Node→PowerShell
  // stdin pipe (PowerShell 5.1 reads stdin as system codepage, not UTF-8).
  const psNames = cwdCandidates.length
    ? cwdCandidates.map(c => {
        return psUtf8Expression(c);
      }).join(",")
    : "";
  const titleNames = psNames ? `@(${psNames})` : "@()";
  const psCacheNames = Array.isArray(cacheCwdCandidates) && cacheCwdCandidates.length
    ? cacheCwdCandidates.map(c => psUtf8Expression(c)).join(",")
    : "";
  const cacheTitleNames = psCacheNames ? `@(${psCacheNames})` : "@()";
  const cacheKey = focusCacheKey ? psUtf8Expression(focusCacheKey) : "$null";
  const wtHwndLiteral = normalizeHwndString(wtHwnd) || "0";
  const tokenLiteral = psSingleQuotedString(focusToken);
  // A bool, not the pane key itself: the script only needs the gate, and the
  // pane key never has to cross into PowerShell to get it.
  const orcaHostedLiteral = orcaHosted ? "$true" : "$false";
  // Cursor Agents windows need not contain the project name. A unique window
  // from the source editor process is enough to raise the app, but cannot prove
  // which chat/input is active. Do not cache it or confirm it for Direct Send.
  // If enumeration finds no window, MainWindowHandle is not a safer substitute;
  // if it finds several, that handle cannot disambiguate them.
  const editorWindowFallback = `
            $pidWindows = @(Get-ClawdVisiblePidWindows -pids @([int]$curPid))
            if ($pidWindows.Count -eq 1) {
                [WinFocus]::Focus($pidWindows[0])
                $selectedTargetHwnd = $pidWindows[0]
                $focused = $true
                $reason = 'editor-parent-pid-window${psNames ? "" : "-no-title"}'
            } elseif ($pidWindows.Count -gt 1) {
                $reason = 'editor-parent-pid-window-ambiguous${psNames ? "" : "-no-title"}'
            } else {
                $reason = 'editor-parent-${psNames ? "no-title-match" : "no-title"}'
            }`;
  const parentWindowBlock = psNames ? `
        if ($wtProcessNames -contains $proc.ProcessName) {
            $matches = @([WinFocus]::FindByPidTitles([uint32]$curPid, [string[]]$titleNames))
            if ($matches.Count -eq 1) {
                [WinFocus]::Focus($matches[0])
                $selectedTargetHwnd = $matches[0]
                Save-ClawdFocusCache $matches[0]
                $focused = $true
                $reason = 'wt-parent-title-match'
            } elseif ($matches.Count -gt 1) {
                $reason = 'wt-parent-title-ambiguous'
            } else {
                $pidWindows = @(Get-ClawdVisiblePidWindows -pids @([int]$curPid))
                if ($pidWindows.Count -eq 1) {
                    [WinFocus]::Focus($pidWindows[0])
                    $selectedTargetHwnd = $pidWindows[0]
                    $focused = $true
                    $reason = 'wt-parent-pid-window'
                } elseif ($pidWindows.Count -gt 1) {
                    $reason = 'wt-parent-pid-window-ambiguous'
                } else {
                    $reason = 'wt-parent-no-pid-window'
                }
            }
        } elseif ($editorProcessNames -contains $proc.ProcessName) {
            $matches = @([WinFocus]::FindByPidTitles([uint32]$curPid, [string[]]$cacheTitleNames))
            if ($matches.Count -eq 1) {
                [WinFocus]::Focus($matches[0])
                $selectedTargetHwnd = $matches[0]
                Save-ClawdFocusCache $matches[0]
                $focused = $true
                $reason = 'editor-parent-title-match'
            } elseif ($matches.Count -gt 1) {
                $reason = 'editor-parent-title-ambiguous'
            } else {${editorWindowFallback}
            }
        } else {
            [WinFocus]::Focus($proc.MainWindowHandle)
            $selectedTargetHwnd = $proc.MainWindowHandle
            Save-ClawdFocusCache $proc.MainWindowHandle
            $focused = $true
            $reason = 'parent-direct'
        }
        break` : `
        if ($editorProcessNames -contains $proc.ProcessName) {${editorWindowFallback}
        } elseif ($wtProcessNames -notcontains $proc.ProcessName) {
            [WinFocus]::Focus($proc.MainWindowHandle)
            $selectedTargetHwnd = $proc.MainWindowHandle
            Save-ClawdFocusCache $proc.MainWindowHandle
            $focused = $true
            $reason = 'parent-direct-no-title'
        } else {
            $reason = 'windows-terminal-no-title'
        }
        break`;
  const wtTitleMatch = psNames ? `
    $wtProcs = @()
    foreach ($wtName in $wtProcessNames) {
        $wtProcs += @(Get-Process -Name $wtName -ErrorAction SilentlyContinue)
    }
    $wtMatches = @()
    foreach ($wt in $wtProcs) {
        if ($wt.MainWindowHandle -eq 0) { continue }
        $matches = @([WinFocus]::FindByPidTitles([uint32]$wt.Id, [string[]]$titleNames))
        foreach ($hwnd in $matches) {
            $exists = $false
            foreach ($existing in $wtMatches) {
                if ($existing -eq $hwnd) { $exists = $true; break }
            }
            if (-not $exists) { $wtMatches += $hwnd }
        }
    }
    if ($wtMatches.Count -eq 1) {
        [WinFocus]::Focus($wtMatches[0])
        $selectedTargetHwnd = $wtMatches[0]
        Save-ClawdFocusCache $wtMatches[0]
        $focused = $true
        $reason = 'wt-title-match'
    } elseif ($wtMatches.Count -gt 1) {
        $reason = 'wt-title-ambiguous'
    } else {
        $pidWindows = @(Get-ClawdVisiblePidWindows -pids $chainWindowsTerminalPids)
        if ($pidWindows.Count -eq 1) {
            [WinFocus]::Focus($pidWindows[0])
            $selectedTargetHwnd = $pidWindows[0]
            $focused = $true
            $reason = 'wt-title-mismatch-pid-window'
        } elseif ($pidWindows.Count -gt 1) {
            $reason = 'wt-title-mismatch-pid-window-ambiguous'
        } else {
            $singleWtWindows = @(Get-ClawdWindowsTerminalWindows)
            if ($singleWtWindows.Count -eq 1) {
                [WinFocus]::Focus($singleWtWindows[0])
                $selectedTargetHwnd = $singleWtWindows[0]
                $focused = $true
                $reason = 'wt-title-mismatch-single-wt-window'
            } elseif ($singleWtWindows.Count -gt 1) {
                $reason = 'wt-title-mismatch-single-wt-window-ambiguous'
            } else {
                $reason = 'wt-title-mismatch-no-pid-window'
            }
        }
    }` : `
    $reason = 'no-parent-window-no-title'`;

  // `powershell -Command -` runs a multi-line structure as one batch up to the
  // next blank line. A blank line inside this script would therefore cut the
  // batch short and drop the result line once FindConsoleWindowForPid detaches
  // the console. Tests assert the generated text stays free of blank lines.
  return `
$focusToken = ${tokenLiteral}
$titleNames = ${titleNames}
$cacheTitleNames = ${cacheTitleNames}
$wtProcessNames = @('WindowsTerminal', 'WindowsTerminalPreview')
$editorProcessNames = @('Code', 'Cursor')
$orcaProcessNames = @('Orca')
$orcaHosted = ${orcaHostedLiteral}
$chainWindowsTerminalPids = @()
$focusCacheKey = ${cacheKey}
$focusCacheSourcePid = [int64]${sourcePid}
$wtHwndFromHook = [IntPtr]([int64]${wtHwndLiteral})
if ($null -eq $global:ClawdFocusWindowCache) {
    $global:ClawdFocusWindowCache = @{}
}
function Test-ClawdWindowTitleMatch([IntPtr]$hwnd, [string[]]$names) {
    if ($hwnd -eq [IntPtr]::Zero -or -not $names -or $names.Count -eq 0) { return $false }
    $len = [WinFocus]::GetWindowTextLength($hwnd)
    if ($len -le 0) { return $false }
    $sb = New-Object System.Text.StringBuilder -ArgumentList ($len + 1)
    [void][WinFocus]::GetWindowText($hwnd, $sb, $sb.Capacity)
    $title = $sb.ToString()
    foreach ($name in @($names)) {
        if (-not [string]::IsNullOrWhiteSpace($name) -and $title.IndexOf($name, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
            return $true
        }
    }
    return $false
}
function Save-ClawdFocusCache([IntPtr]$hwnd) {
    if (-not $focusCacheKey -or $hwnd -eq [IntPtr]::Zero) { return }
    if (-not $cacheTitleNames -or $cacheTitleNames.Count -eq 0) { return }
    $global:ClawdFocusWindowCache[$focusCacheKey] = @{
        hwnd = $hwnd.ToInt64()
        sourcePid = $focusCacheSourcePid
        titleNames = @($cacheTitleNames)
    }
}
function Get-ClawdCachedWindow() {
    if (-not $focusCacheKey) { return [IntPtr]::Zero }
    if (-not $global:ClawdFocusWindowCache.ContainsKey($focusCacheKey)) { return [IntPtr]::Zero }
    $rawEntry = $global:ClawdFocusWindowCache[$focusCacheKey]
    $rawHwnd = $rawEntry
    $entrySourcePid = 0
    if ($rawEntry -is [System.Collections.IDictionary]) {
        $rawHwnd = $rawEntry['hwnd']
        try { $entrySourcePid = [int64]$rawEntry['sourcePid'] } catch { $entrySourcePid = 0 }
    }
    try {
        $hwnd = [IntPtr]([int64]$rawHwnd)
    } catch {
        $global:ClawdFocusWindowCache.Remove($focusCacheKey)
        return [IntPtr]::Zero
    }
    if (-not [WinFocus]::IsUsableWindow($hwnd)) {
        $global:ClawdFocusWindowCache.Remove($focusCacheKey)
        return [IntPtr]::Zero
    }
    if ($entrySourcePid -gt 0 -and $focusCacheSourcePid -gt 0 -and $entrySourcePid -ne $focusCacheSourcePid) {
        $global:ClawdFocusWindowCache.Remove($focusCacheKey)
        return [IntPtr]::Zero
    }
    if (-not $cacheTitleNames -or $cacheTitleNames.Count -eq 0) {
        $global:ClawdFocusWindowCache.Remove($focusCacheKey)
        return [IntPtr]::Zero
    }
    if (-not (Test-ClawdWindowTitleMatch $hwnd ([string[]]$cacheTitleNames))) {
        $global:ClawdFocusWindowCache.Remove($focusCacheKey)
        return [IntPtr]::Zero
    }
    return $hwnd
}
function Get-ClawdVisiblePidWindows([int[]]$pids) {
    $windows = @()
    foreach ($pidValue in @($pids)) {
        if (-not $pidValue -or $pidValue -le 0) { continue }
        foreach ($hwnd in @([WinFocus]::FindVisibleWindowsForPid([uint32]$pidValue))) {
            $exists = $false
            foreach ($existing in $windows) {
                if ($existing -eq $hwnd) { $exists = $true; break }
            }
            if (-not $exists) { $windows += $hwnd }
        }
    }
    return @($windows)
}
function Get-ClawdWindowsTerminalWindows() {
    $wtPids = @()
    foreach ($wtName in $wtProcessNames) {
        foreach ($wtProc in @(Get-Process -Name $wtName -ErrorAction SilentlyContinue)) {
            if ($wtProc -and $wtProc.Id -gt 0 -and -not ($wtPids -contains [int]$wtProc.Id)) {
                $wtPids += [int]$wtProc.Id
            }
        }
    }
    return @(Get-ClawdVisiblePidWindows -pids $wtPids)
}
function Get-ClawdOrcaWindows() {
    $orcaPids = @()
    foreach ($orcaName in $orcaProcessNames) {
        foreach ($orcaProc in @(Get-Process -Name $orcaName -ErrorAction SilentlyContinue)) {
            if ($orcaProc -and $orcaProc.Id -gt 0 -and -not ($orcaPids -contains [int]$orcaProc.Id)) {
                $orcaPids += [int]$orcaProc.Id
            }
        }
    }
    return @(Get-ClawdVisiblePidWindows -pids $orcaPids)
}
$curPid = ${sourcePid}
$focused = $false
$reason = 'no-parent-window'
$selectedTargetHwnd = [IntPtr]::Zero
$pendingConsoleHwnd = [IntPtr]::Zero
$consoleShimSkipped = $false
$consoleProbePids = @()
$consoleRecoveryReasons = @(
    'no-parent-window'
    'no-parent-window-no-title'
    'wt-parent-title-ambiguous'
    'wt-parent-pid-window-ambiguous'
    'wt-parent-no-pid-window'
    'wt-title-ambiguous'
    'wt-title-mismatch-pid-window-ambiguous'
    'wt-title-mismatch-single-wt-window-ambiguous'
    'wt-title-mismatch-no-pid-window'
    'orca-window-missing'
    'orca-window-ambiguous'
)
$wtHwndFromHookInvalid = $false
# Orca runs every terminal under a detached daemon whose own parent is already
# dead, and Orca.exe itself descends from explorer — so it is NEVER an ancestor
# of the agent and the walk below cannot reach it. Its window title is just
# "Orca" (no cwd), so title matching cannot find it either. Resolve it by process
# name instead, and try it FIRST: on 'orca-window-missing' the guesswork branches
# would report an unrelated window as a *successful* focus, since
# $wtHwndFromHook is only whatever happened to be foreground when the hook fired.
# So the cache and $wtHwndFromHook are gated off outright rather than merely
# ordered after; the WT title cascade further down is already unreachable through
# its own 'no-parent-window' guard. The ancestry walk and the console recovery
# stay reachable because they key off the agent's own process chain, not a guess.
# Nothing here saves to the focus cache: a cached entry is re-validated against
# the cwd candidates on read, and the live text "Orca" never satisfies it.
if ($orcaHosted) {
    $orcaWindows = @(Get-ClawdOrcaWindows)
    if ($orcaWindows.Count -eq 1) {
        [WinFocus]::Focus($orcaWindows[0])
        $selectedTargetHwnd = $orcaWindows[0]
        $focused = $true
        $reason = 'orca-window'
    } elseif ($orcaWindows.Count -gt 1) {
        # Known limitation: "Orca" is the whole window title, so with more than one
        # window open there is nothing to pick by — unlike the Windows Terminal
        # cascade, which still has a cwd to match. Refuse rather than guess. The
        # conhost recovery below can still rescue this (its whitelist accepts this
        # reason), but when it cannot, scheduleOrcaPaneFocus has already moved the
        # tab in a window that never comes forward.
        $reason = 'orca-window-ambiguous'
    } else {
        $reason = 'orca-window-missing'
    }
}
if (-not $focused -and -not $orcaHosted) {
    # Called inside the gate, not before it: on a validation miss this evicts the
    # stored entry, and an Orca focus has no business dropping another path's cache.
    $cachedHwnd = Get-ClawdCachedWindow
    if ($cachedHwnd -ne [IntPtr]::Zero) {
        [WinFocus]::Focus($cachedHwnd)
        $selectedTargetHwnd = $cachedHwnd
        $focused = $true
        $reason = 'cached-window'
    }
}
if (-not $focused -and -not $orcaHosted -and $wtHwndFromHook -ne [IntPtr]::Zero) {
    if ([WinFocus]::IsUsableWindowsTerminalWindow($wtHwndFromHook)) {
        [WinFocus]::Focus($wtHwndFromHook)
        $selectedTargetHwnd = $wtHwndFromHook
        Save-ClawdFocusCache $wtHwndFromHook
        $focused = $true
        $reason = 'wt-hwnd-from-hook'
    } else {
        $wtHwndFromHookInvalid = $true
    }
}
if (-not $focused) {
for ($i = 0; $i -lt 8; $i++) {
    $proc = Get-Process -Id $curPid -ErrorAction SilentlyContinue
    if (-not $proc -or $proc.ProcessName -eq 'explorer') { break }
    if ($wtProcessNames -contains $proc.ProcessName) {
        if (-not ($chainWindowsTerminalPids -contains [int]$curPid)) {
            $chainWindowsTerminalPids += [int]$curPid
        }
    }
    if ($proc.MainWindowHandle -ne 0) {${parentWindowBlock}
    }
    $consoleProbePids += [int]$curPid
    $cim = Get-CimInstance Win32_Process -Filter "ProcessId=$curPid" -OperationTimeoutSec 2 -ErrorAction SilentlyContinue
    if (-not $cim -or $cim.ParentProcessId -eq 0 -or $cim.ParentProcessId -eq $curPid) { break }
    $curPid = $cim.ParentProcessId
}
}
if (-not $focused -and $reason -eq 'no-parent-window') {${wtTitleMatch}
}
# Probing a console detaches the helper from its own console, and the host exits
# once this batch finishes. Run it only when every other branch came up empty.
if (-not $focused -and $consoleRecoveryReasons -contains $reason) {
    foreach ($probePid in $consoleProbePids) {
        $consoleHwnd = [WinFocus]::FindConsoleWindowForPid([uint32]$probePid)
        if ($consoleHwnd -ne [IntPtr]::Zero -and [WinFocus]::IsWindowVisible($consoleHwnd)) {
            if ([WinFocus]::IsLegacyConsoleWindow($consoleHwnd)) {
                if ($pendingConsoleHwnd -eq [IntPtr]::Zero) {
                    $pendingConsoleHwnd = $consoleHwnd
                }
            } else {
                $consoleShimSkipped = $true
            }
        }
    }
}
if (-not $focused -and $pendingConsoleHwnd -ne [IntPtr]::Zero) {
    if ($consoleRecoveryReasons -contains $reason) {
        [WinFocus]::Focus($pendingConsoleHwnd)
        $selectedTargetHwnd = $pendingConsoleHwnd
        $focused = $true
        $reason = 'legacy-conhost-window'
    }
}
if (-not $focused -and $consoleShimSkipped) {
    if ($consoleRecoveryReasons -contains $reason) {
        $reason = 'console-window-shim-skip'
    }
}
$foregroundHwnd = [IntPtr]::Zero
if ($focused -and $selectedTargetHwnd -ne [IntPtr]::Zero) {
    for ($i = 0; $i -lt 6; $i++) {
        $foregroundHwnd = [WinFocus]::GetForegroundWindow()
        if ($foregroundHwnd -eq $selectedTargetHwnd) { break }
        Start-Sleep -Milliseconds 25
    }
}
$confirmed = $focused -and $selectedTargetHwnd -ne [IntPtr]::Zero -and $foregroundHwnd -eq $selectedTargetHwnd
Write-ClawdFocusResult $focusToken $reason $selectedTargetHwnd $foregroundHwnd $confirmed
`;
}

// Persistent PowerShell process — warm at startup, reused for all focus calls
let psProc = null;
// Incremented by every explicit stop. A helper created before the newest stop
// must not refill when its late close arrives, no matter which helper is
// current by then.
let focusHelperStopGeneration = 0;
// macOS Accessibility/System Events calls can pile up fast, so serialize focus attempts.
const MAC_FOCUS_THROTTLE_MS = 1500;
const MAC_FOCUS_TIMEOUT_MS = 1500;
// The generic frontmost fallback can block on the macOS Automation consent
// dialog on first use; killing it early dismisses the dialog before the user
// can answer (#465), so that one script gets a human-scale timeout.
const MAC_FOCUS_CONSENT_TIMEOUT_MS = 15000;
const MAC_OPEN_TIMEOUT_MS = 3000;
// Ghostty's stone focus can return before WindowServer finishes committing the
// Space switch. Real-device reload tests still yanked the window at 150ms;
// Space animations are roughly 300-400ms, so keep a conservative settle gap.
const GHOSTTY_STEP_SETTLE_MS = 600;
const WINDOWS_FOCUS_DEDUP_MS = 400;
const WINDOWS_FOCUS_RESULT_TIMEOUT_MS = 3000;
// A helper that detaches its console exits once it drains the current batch.
// Resending much later would steal the foreground long after the click, so a
// request older than this is reported as failed instead of retried.
const WINDOWS_FOCUS_REDISPATCH_MAX_AGE_MS = 1500;
// Editor PID-window fallbacks only raise an app. Keep them unconfirmed even
// when the helper observes the target HWND in front: Direct Send needs more.
const WINDOWS_FOCUS_POSITIVE_REASONS = new Set([
  "legacy-conhost-window",
  "orca-window",
  "parent-direct",
  "parent-direct-no-title",
  "editor-parent-title-match",
  "wt-parent-title-match",
  "wt-title-match",
]);
let macFocusInFlight = false;
let macFocusLastRunAt = 0;
let macFocusLastRequestKey = null;
let macQueuedFocusRequest = null;
let macFocusCooldownTimer = null;
let windowsFocusLastRunAt = 0;
let windowsFocusLastRequestKey = null;
// Monotonic dispatch order. A closed helper only resends the newest request;
// older ones would fight the click that arrived later.
let windowsFocusDispatchSeq = 0;
const windowsFocusPending = new Map();

function normalizePid(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function normalizePidChain(value) {
  if (!Array.isArray(value)) return null;
  const out = value
    .map(normalizePid)
    .filter((pid, index, arr) => pid && arr.indexOf(pid) === index);
  return out.length ? out : null;
}

function normalizeGhosttyTerminalId(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/[\r\n\t]+/g, " ").trim();
  if (!text || text.length > 160) return null;
  if (/^(error|unsupported|missing|miss)([-:]|$)/i.test(text)) return null;
  return text;
}

function normalizeTmuxSocket(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 4096 || /[\0\r\n]/.test(trimmed)) return null;
  if (trimmed.startsWith("/")) return trimmed;
  return trimmed !== "default" && /^[\w.-]{1,64}$/.test(trimmed) ? trimmed : null;
}

function normalizeTmuxClient(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || trimmed.startsWith("-")) return null;
  return /^[\w./:-]+$/.test(trimmed) ? trimmed : null;
}

// "<tabId>:<leafId>" from $ORCA_PANE_KEY. Doubles as the "this session lives in
// Orca" flag, so the shape check is also the gate that decides whether focus is
// allowed to raise an Orca window at all — keep it strict.
function normalizeOrcaPaneKey(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256) return null;
  return /^[\w-]+:[\w-]+$/.test(trimmed) ? trimmed : null;
}

// "w5:p4" from $HERDR_PANE_ID (#1139). It becomes a CLI argument, so a leading
// "-" (which the \w- class would otherwise allow) is rejected as well.
function normalizeHerdrPaneId(value) {
  const paneId = normalizeOrcaPaneKey(value);
  return paneId && !paneId.startsWith("-") ? paneId : null;
}

function normalizeHerdrSocket(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 4096 || !trimmed.startsWith("/")) return null;
  return /[\0\r\n]/.test(trimmed) ? null : trimmed;
}

// "term_<32 lowercase hex>" from $CMUX_TUI_TERMINAL_ID (#1506). It becomes a
// CLI argument, so the shape is pinned to exactly what cmux emits.
function normalizeCmuxTerminalId(value) {
  if (typeof value !== "string") return null;
  const terminalId = value.trim();
  return /^term_[0-9a-f]{32}$/.test(terminalId) ? terminalId : null;
}

// Same rules as the herdr socket: an absolute, single-line path.
function normalizeCmuxSocket(value) {
  return normalizeHerdrSocket(value);
}

function normalizeFocusRequest(sourcePidOrRequest, cwd, editor, pidChain, meta = {}) {
  if (sourcePidOrRequest && typeof sourcePidOrRequest === "object" && !Array.isArray(sourcePidOrRequest)) {
    const request = sourcePidOrRequest;
    return {
      sourcePid: normalizePid(request.sourcePid ?? request.source_pid),
      cwd: typeof request.cwd === "string" ? request.cwd : "",
      editor: request.editor === "code" || request.editor === "cursor" ? request.editor : null,
      pidChain: normalizePidChain(request.pidChain ?? request.pid_chain),
      wtHwnd: normalizeHwndString(request.wtHwnd ?? request.wt_hwnd),
      sessionId: typeof request.sessionId === "string" ? request.sessionId : null,
      agentId: typeof request.agentId === "string" ? request.agentId : null,
      requestSource: typeof request.requestSource === "string" ? request.requestSource : null,
      ghosttyTerminalId: normalizeGhosttyTerminalId(request.ghosttyTerminalId ?? request.ghostty_terminal_id),
      tmuxSocket: normalizeTmuxSocket(request.tmuxSocket ?? request.tmux_socket),
      tmuxClient: normalizeTmuxClient(request.tmuxClient ?? request.tmux_client),
      orcaPaneKey: normalizeOrcaPaneKey(request.orcaPaneKey ?? request.orca_pane_key),
      herdrPaneId: normalizeHerdrPaneId(request.herdrPaneId ?? request.herdr_pane_id),
      herdrSocket: normalizeHerdrSocket(request.herdrSocket ?? request.herdr_socket),
      cmuxTerminalId: normalizeCmuxTerminalId(request.cmuxTerminalId ?? request.cmux_terminal_id),
      cmuxSocket: normalizeCmuxSocket(request.cmuxSocket ?? request.cmux_socket),
      ...(typeof request.onOutcome === "function" ? { onOutcome: request.onOutcome } : {}),
    };
  }

  return {
    sourcePid: normalizePid(sourcePidOrRequest),
    cwd: typeof cwd === "string" ? cwd : "",
    editor: editor === "code" || editor === "cursor" ? editor : null,
    pidChain: normalizePidChain(pidChain),
    wtHwnd: normalizeHwndString(meta && (meta.wtHwnd ?? meta.wt_hwnd)),
    sessionId: meta && typeof meta.sessionId === "string" ? meta.sessionId : null,
    agentId: meta && typeof meta.agentId === "string" ? meta.agentId : null,
    requestSource: meta && typeof meta.requestSource === "string" ? meta.requestSource : null,
    ghosttyTerminalId: normalizeGhosttyTerminalId(meta && (meta.ghosttyTerminalId ?? meta.ghostty_terminal_id)),
    tmuxSocket: normalizeTmuxSocket(meta && (meta.tmuxSocket ?? meta.tmux_socket)),
    tmuxClient: normalizeTmuxClient(meta && (meta.tmuxClient ?? meta.tmux_client)),
    orcaPaneKey: normalizeOrcaPaneKey(meta && (meta.orcaPaneKey ?? meta.orca_pane_key)),
    herdrPaneId: normalizeHerdrPaneId(meta && (meta.herdrPaneId ?? meta.herdr_pane_id)),
    herdrSocket: normalizeHerdrSocket(meta && (meta.herdrSocket ?? meta.herdr_socket)),
    cmuxTerminalId: normalizeCmuxTerminalId(meta && (meta.cmuxTerminalId ?? meta.cmux_terminal_id)),
    cmuxSocket: normalizeCmuxSocket(meta && (meta.cmuxSocket ?? meta.cmux_socket)),
  };
}

function safeLogValue(value) {
  if (value === null || value === undefined || value === "") return "-";
  return String(value).replace(/[\r\n\t]+/g, " ").trim() || "-";
}

function summarizeCwd(cwd) {
  if (typeof cwd !== "string" || !cwd) return { tail: "-", hash: "-" };
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  const tail = parts.length ? `...\\${parts[parts.length - 1]}` : "-";
  const hash = crypto.createHash("sha1").update(cwd).digest("hex").slice(0, 8);
  return { tail, hash };
}

function formatPidChain(pidChain) {
  return Array.isArray(pidChain) && pidChain.length ? `[${pidChain.join(">")}]` : "[]";
}

function summarizeOpaqueId(value) {
  const text = normalizeGhosttyTerminalId(value);
  if (!text) return "-";
  return crypto.createHash("sha1").update(text).digest("hex").slice(0, 8);
}

function buildFocusCacheKey(request) {
  if (!request || typeof request.sessionId !== "string" || !request.sessionId) return null;
  return `${request.agentId || "agent"}|${request.sessionId}`;
}

function addUniqueTitleCandidate(candidates, value) {
  if (typeof value !== "string" || !value.trim()) return;
  if (candidates.some((candidate) => candidate.toLowerCase() === value.toLowerCase())) return;
  candidates.push(value);
}

function buildWindowsTitleCandidates(request, cwdCandidates) {
  const candidates = Array.isArray(cwdCandidates) ? [...cwdCandidates] : [];
  switch (request && request.agentId) {
    case "claude-code":
      addUniqueTitleCandidate(candidates, "Claude Code");
      addUniqueTitleCandidate(candidates, "Claude");
      break;
    case "codex":
      addUniqueTitleCandidate(candidates, "codex");
      break;
    default:
      break;
  }
  return candidates;
}

function createWindowsFocusToken() {
  return crypto.randomBytes(12).toString("hex");
}

function isPositiveFocusReason(reason) {
  return WINDOWS_FOCUS_POSITIVE_REASONS.has(String(reason || ""));
}

function confirmForeground(focusResult, target = {}) {
  const reason = focusResult && focusResult.reason;
  if (!isPositiveFocusReason(reason)) return false;
  const targetHwnd = normalizeHwndString(
    target.hwnd
    ?? target.targetHwnd
    ?? target.selectedTargetHwnd
    ?? (focusResult && (focusResult.targetHwnd ?? focusResult.selectedTargetHwnd))
  );
  const foregroundHwnd = normalizeHwndString(focusResult && focusResult.foregroundHwnd);
  if (!targetHwnd || !foregroundHwnd) return false;
  return targetHwnd === foregroundHwnd;
}

function normalizeFocusResultPayload(payload) {
  const raw = payload && typeof payload === "object" ? payload : {};
  const token = typeof raw.token === "string" && raw.token.trim()
    ? raw.token.trim().slice(0, 96)
    : null;
  const reason = typeof raw.reason === "string" && raw.reason.trim()
    ? raw.reason.trim().replace(/[\r\n\t]+/g, " ").slice(0, 96)
    : "unknown";
  const targetHwnd = normalizeHwndString(raw.targetHwnd ?? raw.selectedTargetHwnd ?? raw.target_hwnd);
  const foregroundHwnd = normalizeHwndString(raw.foregroundHwnd ?? raw.foreground_hwnd);
  const confirmed = confirmForeground({ reason, targetHwnd, foregroundHwnd }, { hwnd: targetHwnd });
  return {
    token,
    reason,
    targetHwnd,
    foregroundHwnd,
    confirmed,
    status: confirmed ? "confirmed" : "unconfirmed",
  };
}

function parseFocusHelperResult(text) {
  const body = String(text || "").trim();
  if (!body) return normalizeFocusResultPayload({ reason: "unknown" });
  if (body.startsWith("{")) {
    try {
      return normalizeFocusResultPayload(JSON.parse(body));
    } catch {}
  }
  return normalizeFocusResultPayload({ reason: body });
}

function completeWindowsFocusRequest(token, result) {
  if (!token) return false;
  const pending = windowsFocusPending.get(token);
  if (!pending) return false;
  windowsFocusPending.delete(token);
  if (pending.timer) clearTimeout(pending.timer);
  pending.resolve(normalizeFocusResultPayload(result));
  return true;
}

function createPendingWindowsFocusRequest(token, meta = {}) {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  const timer = setTimeout(() => {
    const timeoutResult = {
      token,
      reason: "focus-result-timeout",
      targetHwnd: null,
      foregroundHwnd: null,
    };
    logFocusResult(`branch=windows-helper reason=focus-result-timeout status=unconfirmed token=${safeLogValue(token)}`);
    completeWindowsFocusRequest(token, timeoutResult);
  }, WINDOWS_FOCUS_RESULT_TIMEOUT_MS);
  if (typeof timer.unref === "function") timer.unref();
  windowsFocusPending.set(token, {
    resolve,
    timer,
    seq: Number.isFinite(meta.seq) ? meta.seq : 0,
    dispatchedAt: Number.isFinite(meta.dispatchedAt) ? meta.dispatchedAt : Date.now(),
    // The child process the command was written to, filled in by
    // focusTerminalWindowLegacy. One-shot fallbacks intentionally leave it null.
    helperProc: null,
    command: null,
    retried: false,
  });
  return promise;
}

function clearWindowsFocusPending(reason = "focus-helper-stopped") {
  for (const token of [...windowsFocusPending.keys()]) {
    completeWindowsFocusRequest(token, {
      token,
      reason,
      targetHwnd: null,
      foregroundHwnd: null,
    });
  }
}

function focusLog(msg) {
  if (!ctx || typeof ctx.focusLog !== "function") return;
  try { ctx.focusLog(msg); } catch {}
}

function logFocusRequest(request) {
  const cwd = summarizeCwd(request.cwd);
  focusLog([
    "focus request",
    `source=${safeLogValue(request.requestSource)}`,
    `sid=${safeLogValue(request.sessionId)}`,
    `agent=${safeLogValue(request.agentId)}`,
    `sourcePid=${request.sourcePid || "-"}`,
    `cwdTail=${safeLogValue(cwd.tail)}`,
    `cwdHash=${safeLogValue(cwd.hash)}`,
    `chain=${formatPidChain(request.pidChain)}`,
    `wtHwnd=${request.wtHwnd ? "1" : "-"}`,
    `ghosttyId=${summarizeOpaqueId(request.ghosttyTerminalId)}`,
    `orcaPane=${summarizeOpaqueId(request.orcaPaneKey)}`,
    `herdrPane=${summarizeOpaqueId(request.herdrPaneId)}`,
    `cmuxTerm=${summarizeOpaqueId(request.cmuxTerminalId)}`,
  ].join(" "));
}

function logFocusResult(reason) {
  focusLog(`focus result ${reason}`);
}

function handleFocusHelperLine(line, helper) {
  const text = String(line || "").trim();
  if (!text.startsWith(FOCUS_RESULT_PREFIX)) return;
  const result = parseFocusHelperResult(text.slice(FOCUS_RESULT_PREFIX.length));
  logFocusResult([
    "branch=windows-helper",
    `reason=${safeLogValue(result.reason)}`,
    `status=${result.confirmed ? "confirmed" : "unconfirmed"}`,
    `token=${safeLogValue(result.token)}`,
    `targetHwnd=${safeLogValue(result.targetHwnd)}`,
    `foregroundHwnd=${safeLogValue(result.foregroundHwnd)}`,
  ].join(" "));
  if (result.token) {
    // Even an unconfirmed result proves this helper ran a command, so it is
    // worth replacing after it exits.
    if (helper) helper.sawResult = true;
    completeWindowsFocusRequest(result.token, result);
  }
}

function handleFocusHelperOutput(helper, chunk) {
  helper.stdoutBuffer += String(chunk || "");
  const lines = helper.stdoutBuffer.split(/\r?\n/);
  helper.stdoutBuffer = lines.pop() || "";
  for (const line of lines) handleFocusHelperLine(line, helper);
  if (helper.stdoutBuffer.length > 8192) helper.stdoutBuffer = helper.stdoutBuffer.slice(-4096);
}

function handleFocusHelperCompleteOutput(output) {
  const lines = String(output || "").split(/\r?\n/);
  for (const line of lines) handleFocusHelperLine(line);
}

function focusHelperAcceptsInput(proc) {
  return !!(proc && proc.stdin && proc.stdin.writable);
}

// A closed helper may still have requests that were written to it but never
// answered. Retry only the newest one, and only while there is a warm helper
// to take it; everything else fails now instead of waiting for the timeout.
function handleFocusHelperClose(helper) {
  try {
    if (helper.stopGeneration === focusHelperStopGeneration &&
      helper.exitedOnItsOwn && helper.sawResult && !psProc) {
      try {
        initFocusHelper();
      } catch (err) {
        psProc = null;
        focusLog(`focus helper restart failed error=${safeLogValue(err && err.message)}`);
      }
    }
    const replacement = psProc;
    const canRedispatch = focusHelperAcceptsInput(replacement);
    for (const [token, pending] of [...windowsFocusPending]) {
      if (pending.helperProc !== helper.proc) continue;
      const isLatest = pending.seq === windowsFocusDispatchSeq;
      const age = Date.now() - pending.dispatchedAt;
      if (!pending.retried && isLatest && pending.command &&
        age <= WINDOWS_FOCUS_REDISPATCH_MAX_AGE_MS && canRedispatch) {
        pending.retried = true;
        pending.helperProc = replacement;
        if (ctx._allowSetForeground && replacement.pid) {
          try { ctx._allowSetForeground(replacement.pid); } catch {}
        }
        try {
          replacement.stdin.write(pending.command + "\n");
          logFocusResult(`branch=windows-redispatched token=${safeLogValue(token)}`);
          continue;
        } catch (err) {
          focusLog(`focus helper redispatch failed token=${safeLogValue(token)} error=${safeLogValue(err && err.message)}`);
        }
      }
      logFocusResult(`branch=windows-helper reason=focus-helper-exited status=unconfirmed token=${safeLogValue(token)}`);
      completeWindowsFocusRequest(token, {
        token,
        reason: "focus-helper-exited",
        targetHwnd: null,
        foregroundHwnd: null,
      });
    }
  } catch (err) {
    focusLog(`focus helper close failed error=${safeLogValue(err && err.message)}`);
  }
}

function initFocusHelper() {
  if (!isWin || psProc) return;
  const proc = spawn("powershell.exe", ["-NoProfile", "-NoLogo", "-NonInteractive", "-Command", "-"], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const helper = {
    proc,
    stdoutBuffer: "",
    sawResult: false,
    exitedOnItsOwn: false,
    stopGeneration: focusHelperStopGeneration,
  };
  psProc = proc;
  // Set UTF-8 input encoding so Chinese/CJK window titles match correctly,
  // then pre-compile the C# type (once, ~500ms, non-blocking)
  proc.on("error", () => {
    // Spawn failure (powershell.exe not found, etc.) emits error then close,
    // with no exit, so this is not treated as the helper exiting on its own.
    if (psProc === proc) psProc = null;
  });
  proc.stdin.on("error", () => {}); // Suppress EPIPE if process exits unexpectedly
  if (proc.stdout && typeof proc.stdout.on === "function") {
    if (typeof proc.stdout.setEncoding === "function") proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => handleFocusHelperOutput(helper, chunk));
    proc.stdout.on("error", () => {});
    if (typeof proc.stdout.unref === "function") proc.stdout.unref();
  }
  proc.stdin.write("[Console]::InputEncoding = [System.Text.Encoding]::UTF8\n");
  proc.stdin.write(PS_FOCUS_ADDTYPE + "\n");
  proc.on("exit", () => {
    if (psProc !== proc) return;
    psProc = null;
    helper.exitedOnItsOwn = true;
  });
  // Decide refill and retry on close, not exit: the last result line can be
  // read from stdout after exit, and only close proves stdout is drained.
  proc.on("close", () => handleFocusHelperClose(helper));
  proc.unref(); // Don't keep the app alive for this
}

function killFocusHelper() {
  clearWindowsFocusPending();
  focusHelperStopGeneration += 1;
  if (psProc) {
    const proc = psProc;
    psProc = null;
    try { proc.kill(); } catch {}
  }
}

function scheduleTerminalTabFocus(editor, pidChain) {
  if (!editor || !pidChain || !pidChain.length) return;
  setTimeout(() => {
    const body = JSON.stringify({ pids: pidChain });
    for (let port = 23456; port <= 23460; port++) {
      const tabReq = http.request({
        hostname: "127.0.0.1", port, path: "/focus-tab", method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
        timeout: 300,
      }, () => {});
      tabReq.on("error", () => {});
      tabReq.on("timeout", () => tabReq.destroy());
      tabReq.end(body);
    }
  }, 800);
}

// ── Orca pane focus ──────────────────────────────────────────────────────────
// Orca is not a VS Code fork, so the extension route above cannot serve it, and
// its terminals live in a detached daemon so the process walk cannot either.
// What it does ship is a first-class CLI: `orca terminal switch` brings a
// specific tab to the front. That only moves the tab *inside* Orca, so a focus
// only lands if a window raise runs too — on Windows the $orcaHosted branch in
// makeFocusCmd, on macOS raiseOrcaMacWindow below. Linux has no raise it can
// trust, so it does not dispatch this at all.
// Warm round-trips measure 330-420ms, but the first call after Orca has been idle
// has been observed to blow past 2.5s — and a killed call is indistinguishable
// from a missing pane unless it is reported separately, which is what
// orca-cli-timeout is for. It is the ceiling on how long Telegram Direct Send
// waits before giving up on the pane and falling back to the clipboard, so it is
// generous on purpose: a slow answer is recoverable, a wrong paste is not.
const ORCA_CLI_TIMEOUT_MS = 6000;
// Keeps the CLI round-trip off the click's synchronous path. The window raise has
// already been dispatched by then — it happens inside the generated script.
const ORCA_PANE_FOCUS_DELAY_MS = 150;
// paneKey → live handle. Purely a fast path: handles are reissued per Orca
// runtime session, and a switch against an old one fails with
// terminal_handle_stale, which triggers exactly one re-resolve.
const orcaHandleCache = new Map();

function orcaCliCandidates() {
  // A normal install puts `orca` on PATH; the explicit paths cover a GUI-launched
  // Electron process that never saw a login shell. On Windows that means one started
  // before the installer's PATH entry existed; on macOS, LaunchServices hands the app
  // launchd's default PATH (/usr/bin:/bin:/usr/sbin:/sbin), which contains neither
  // location Orca's installer registers, so PATH alone finds nothing at all.
  const candidates = ["orca"];
  if (isWin) {
    if (process.env.LOCALAPPDATA) {
      candidates.push(path.join(process.env.LOCALAPPDATA, "Programs", "orca", "resources", "bin", "orca.exe"));
    }
    return candidates;
  }
  if (isMac) {
    // Homebrew's prefix is /opt/homebrew on Apple Silicon and /usr/local on
    // Intel. LaunchServices does not add either one to a Finder-launched app's
    // PATH, so both must be explicit. The official cask also bundles the CLI
    // inside Orca.app; that path covers direct DMG installs and a cask whose
    // bin symlink is missing or stale.
    candidates.push("/opt/homebrew/bin/orca", "/usr/local/bin/orca");
    for (const appPath of orcaMacAppCandidates()) {
      candidates.push(path.posix.join(appPath, "Contents", "Resources", "bin", "orca"));
    }
    const home = typeof os.homedir === "function" ? os.homedir() : "";
    if (home) candidates.push(path.posix.join(home.replace(/\\/g, "/"), ".local", "bin", "orca"));
  }
  return candidates;
}

function runOrcaCli(args, callback) {
  const candidates = orcaCliCandidates();
  const tryNext = (idx) => {
    if (idx >= candidates.length) return callback(new Error("orca-cli-not-found"), null);
    execFile(candidates[idx], args, {
      timeout: ORCA_CLI_TIMEOUT_MS,
      encoding: "utf8",
      windowsHide: true,
    }, (err, stdout) => {
      // A missing binary means "try the next candidate"; anything else came
      // from a CLI that really ran, so surface it instead of masking it.
      if (err && (err.code === "ENOENT" || err.code === 127)) return tryNext(idx + 1);
      // `--json` reports command failures as {"ok":false,...} on stdout with a
      // non-zero exit, so parse before treating an error as fatal.
      let parsed = null;
      try { parsed = JSON.parse(stdout); } catch {}
      if (parsed) return callback(null, parsed);
      // A timeout kill has to be its own reason: focus-debug.log is the only
      // surface for this, and "the pane is gone" would send the reader looking in
      // entirely the wrong place for a CLI that simply had not warmed up yet.
      if (err && err.killed) return callback(new Error("orca-cli-timeout"), null);
      return callback(err || new Error("orca-cli-bad-json"), null);
    });
  };
  tryNext(0);
}

// Orca reports worktreePath with either separator depending on how the worktree
// was registered — "D:/repo" and "D:\repo" both occur in one `terminal list` — so
// settle on forward slashes. Case-fold only where the filesystem does: on Linux
// ~/work/Repo and ~/work/repo are different directories, and folding them makes
// the fallback below pick whichever terminal happens to be listed first.
function normalizeOrcaWorktreePath(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const text = value.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return isWin ? text.toLowerCase() : text;
}

function orcaMacAppCandidates() {
  const candidates = ["/Applications/Orca.app"];
  const home = typeof os.homedir === "function" ? os.homedir() : "";
  if (home) candidates.push(path.posix.join(home.replace(/\\/g, "/"), "Applications", "Orca.app"));
  return candidates;
}

// Activation by absolute bundle path, mirroring focusMacApp's `open <bundle>`
// preference above: it carries Dock-click reopen semantics so a minimized window
// comes back, and it needs no Automation consent. Deliberately NOT `open -a Orca` —
// LaunchServices resolves a bare name loosely enough to land on another Orca-named
// app, and activating the wrong window while logging a success is the failure this
// whole branch exists to avoid. A missing bundle just exits non-zero, so the
// candidate list doubles as the existence check.
function raiseOrcaMacWindow(callback) {
  const candidates = orcaMacAppCandidates();
  const tryNext = (idx) => {
    if (idx >= candidates.length) {
      logFocusResult("branch=orca reason=orca-app-not-found");
      return callback();
    }
    execFile("/usr/bin/open", [candidates[idx]], { timeout: MAC_OPEN_TIMEOUT_MS }, (err) => {
      if (err) return tryNext(idx + 1);
      logFocusResult("branch=orca reason=orca-app-raised");
      return callback();
    });
  };
  tryNext(0);
}

// Reports HOW the handle was found, not just that it was: an exact pane match
// identifies one specific composer, while the worktree fallback is a best-effort
// guess at the right project. Telegram Direct Send types into whatever is focused,
// so it is only allowed to paste on the former.
function orcaHandleResult(handle, match, failure) {
  return { handle: handle || null, match: handle ? match : null, failure: failure || null };
}

function resolveOrcaHandle(orcaPaneKey, cwd, callback) {
  runOrcaCli(["terminal", "list", "--json"], (err, data) => {
    // Distinguish "no CLI" and "the CLI never answered" from "no such pane":
    // focus-debug.log is the only surface for diagnosing this, and all three have
    // different fixes.
    if (err && (err.message === "orca-cli-not-found" || err.message === "orca-cli-timeout")) {
      return callback(orcaHandleResult(null, null, err.message));
    }
    if (err || !data || data.ok !== true || !data.result) return callback(orcaHandleResult(null));
    const terminals = Array.isArray(data.result.terminals) ? data.result.terminals : [];
    // normalizeOrcaPaneKey already guarantees the tabId:leafId shape upstream, but
    // this function is also an exported test seam: without the guard a colon-less
    // string would silently match on nonsense ids instead of falling through.
    const sep = typeof orcaPaneKey === "string" ? orcaPaneKey.indexOf(":") : -1;
    const tabId = sep > 0 ? orcaPaneKey.slice(0, sep) : "";
    const leafId = sep > 0 ? orcaPaneKey.slice(sep + 1) : "";
    const byPane = tabId && leafId
      ? terminals.find((t) => t && t.tabId === tabId && t.leafId === leafId)
      : null;
    if (byPane && byPane.handle) return callback(orcaHandleResult(byPane.handle, "exact"));
    // The pane itself is gone (tab reopened, split rearranged). Falling back to
    // the worktree still lands the user in the right project.
    const target = normalizeOrcaWorktreePath(cwd);
    if (!target) return callback(orcaHandleResult(null));
    // Prefix, not equality: an agent's cwd is routinely a subdirectory of the
    // worktree root, which an exact match would report as orca-pane-not-found.
    // Longest wins, because nested worktrees both match and the shorter one is
    // someone else's session — picking the first would switch their tab and still
    // log a successful focus.
    let byCwd = null;
    let bestLength = -1;
    let tied = false;
    for (const t of terminals) {
      const worktree = normalizeOrcaWorktreePath(t && t.worktreePath);
      if (!worktree || !t.handle) continue;
      if (target !== worktree && !target.startsWith(`${worktree}/`)) continue;
      if (worktree.length > bestLength) {
        bestLength = worktree.length;
        byCwd = t;
        tied = false;
      } else if (worktree.length === bestLength) {
        // Equal length means the same worktree: two distinct paths of equal
        // length cannot both be prefixes of one cwd. So this is one project open
        // in several panes, and nothing in the list says which one the agent runs
        // in — the old strict > silently kept whichever Orca happened to list
        // first and still reported a successful switch.
        tied = true;
      }
    }
    if (tied) return callback(orcaHandleResult(null, null, "orca-pane-ambiguous"));
    return callback(byCwd ? orcaHandleResult(byCwd.handle, "cwd") : orcaHandleResult(null));
  });
}

// Dispatched from executeWindowsFocusRequest and executeMacFocusRequest, never the
// Linux branch. The pane switch alone never brings Orca's window forward, so it is
// only half a focus without a raise — and the raise cannot reuse the platform
// helpers, which resolve a window from the agent's pid chain that Orca's detached
// daemon is absent from. Windows raises by name inside the generated script
// ($orcaProcessNames); macOS activates the bundle by absolute path below. Linux is
// left out because its only handle is WM_CLASS "orca", a substring match that also
// hits GNOME's screen reader and OrcaSlicer.
// Resolves — never rejects — with { ok, match, reason }. Callers that only want
// the side effect can ignore it, but Telegram Direct Send has to wait for it:
// pressing Ctrl+V before the switch lands types the reply into whichever pane was
// previously active, and a fixed delay cannot cover a cold CLI.
function scheduleOrcaPaneFocus(orcaPaneKey, cwd) {
  if (!orcaPaneKey) return Promise.resolve({ ok: false, match: null, reason: "no-pane-key" });
  return new Promise((resolve) => {
    setTimeout(() => {
      const done = (ok, match, reason) => {
        logFocusResult(`branch=orca reason=${reason}`);
        resolve({ ok, match, reason });
      };
      const switchTo = (handle, match, mayReresolve) => {
        runOrcaCli(["terminal", "switch", "--terminal", handle, "--json"], (err, data) => {
          if (!err && data && data.ok === true) {
            // Only an exact match is cached. A worktree guess replayed as a cache
            // hit would arrive indistinguishable from a real pane match, which is
            // the one thing the Direct Send gate must be able to tell apart.
            if (match === "exact") orcaHandleCache.set(orcaPaneKey, handle);
            // Raise last, and only here: Windows raises from inside the generated
            // script, but macOS has no such step, and raising before the switch
            // resolves would pull Orca forward showing the wrong tab — or pull it
            // forward for a pane that turned out not to be ours at all.
            if (isMac) return raiseOrcaMacWindow(() => done(true, match, "orca-pane-switched"));
            return done(true, match, "orca-pane-switched");
          }
          orcaHandleCache.delete(orcaPaneKey);
          const stale = !!(data && data.error && data.error.code === "terminal_handle_stale");
          if (stale && mayReresolve) return resolveThenSwitch();
          const timedOut = !!(err && err.message === "orca-cli-timeout");
          return done(false, null, stale ? "orca-handle-stale" : timedOut ? "orca-cli-timeout" : "orca-switch-failed");
        });
      };
      // Never re-resolves from here: the handle just came out of `terminal list`, so
      // a stale rejection means the pane really is gone rather than the cache lying.
      const resolveThenSwitch = () => {
        resolveOrcaHandle(orcaPaneKey, cwd, (res) => {
          if (!res.handle) return done(false, null, res.failure || "orca-pane-not-found");
          switchTo(res.handle, res.match, false);
        });
      };
      const cached = orcaHandleCache.get(orcaPaneKey);
      // A cache entry only ever holds an exact match, so a hit is one too.
      if (cached) switchTo(cached, "exact", true);
      else resolveThenSwitch();
    }, ORCA_PANE_FOCUS_DELAY_MS);
  });
}

const HERDR_CLI_TIMEOUT_MS = 3000;
const KDE_DBUS_TIMEOUT_MS = 1500;

function herdrCliCandidates() {
  // Same reason as orcaCliCandidates: a Finder-launched app only has launchd's
  // PATH, which holds none of the places herdr gets installed. The binary path
  // a hook could report (HERDR_BIN_PATH) is deliberately never used: it would let
  // a /state body choose which executable the app runs.
  const candidates = ["herdr"];
  if (isMac) candidates.push("/opt/homebrew/bin/herdr", "/usr/local/bin/herdr");
  const home = typeof os.homedir === "function" ? os.homedir() : "";
  if (home) {
    candidates.push(
      path.posix.join(home, ".cargo", "bin", "herdr"),
      path.posix.join(home, ".local", "bin", "herdr"),
    );
  }
  return candidates;
}

// herdr (#1139) keeps its panes on a detached server, so the window raise (done
// by the generic path from the client's terminal, see the herdr bridge in
// hooks/shared-process.js) cannot also pick the pane. `herdr agent focus` does
// that on the server side, which every attached client then shows, so it needs
// no ordering against the raise. Resolves — never rejects — with { ok, reason }.
function scheduleHerdrPaneFocus(herdrPaneId, herdrSocket) {
  const paneId = normalizeHerdrPaneId(herdrPaneId);
  if (!paneId || isWin) return Promise.resolve({ ok: false, reason: "no-pane-id" });
  const socket = normalizeHerdrSocket(herdrSocket);
  const env = socket ? { ...process.env, HERDR_SOCKET_PATH: socket } : process.env;
  const candidates = herdrCliCandidates();
  return new Promise((resolve) => {
    const done = (ok, reason, detail = "") => {
      logFocusResult(`branch=herdr reason=${reason}${detail}`);
      resolve({ ok, reason });
    };
    const tryNext = (idx) => {
      if (idx >= candidates.length) return done(false, "herdr-cli-not-found");
      execFile(candidates[idx], ["agent", "focus", paneId], {
        timeout: HERDR_CLI_TIMEOUT_MS,
        encoding: "utf8",
        env,
      }, (err, _stdout, stderr) => {
        if (err && (err.code === "ENOENT" || err.code === 127)) return tryNext(idx + 1);
        if (!err) return done(true, "herdr-pane-focused");
        if (err.killed) return done(false, "herdr-cli-timeout");
        const detail = String(stderr || "").split("\n")[0].slice(0, 160);
        return done(false, "herdr-focus-failed", ` code=${safeLogValue(err.code)} detail=${safeLogValue(detail)}`);
      });
    };
    tryNext(0);
  });
}

function findFirstValidTty(psOutput) {
  for (const line of psOutput.trim().split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2) {
      const tty = parts[parts.length - 1];
      if (tty !== "??" && tty !== "?") return tty;
    }
  }
  return null;
}

function escapeAppleScriptString(value) {
  return String(value || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function buildAppleScriptStringList(values) {
  return values.map((value) => `"${escapeAppleScriptString(value)}"`).join(", ");
}

function normalizeGhosttyTtyName(value) {
  const tty = typeof value === "string" ? value.trim() : "";
  if (!tty || tty === "??" || tty === "?") return null;
  return tty.replace(/^\/dev\//, "");
}

function buildGhosttyTtyCandidates(ttyName) {
  const normalized = normalizeGhosttyTtyName(ttyName);
  if (!normalized) return [];
  const withDev = `/dev/${normalized}`;
  return normalized === ttyName ? [normalized, withDev] : [normalized, ttyName];
}

function sanitizeGhosttyPidCandidates(pidCandidates, sourcePid = null) {
  if (!Array.isArray(pidCandidates)) return [];
  const source = Number(sourcePid);
  const sourceCandidate = Number.isFinite(source) && source > 0 ? Math.floor(source) : null;
  const out = [];
  for (const candidate of pidCandidates) {
    const pid = Number(candidate);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    const normalizedPid = Math.floor(pid);
    if (normalizedPid <= 0 || normalizedPid === sourceCandidate || out.includes(normalizedPid)) continue;
    out.push(normalizedPid);
    if (out.length >= 8) break;
  }
  return out;
}

function buildGhosttyPidCandidates(sourcePid, pidChain) {
  return sanitizeGhosttyPidCandidates(pidChain, sourcePid);
}

function buildGhosttyCwdCandidates(cwd) {
  const candidates = [];
  if (typeof cwd !== "string" || !cwd) return candidates;
  candidates.push(cwd);
  try {
    const real = fs.realpathSync(cwd);
    if (real && real !== cwd) candidates.push(real);
  } catch {}
  return candidates;
}

// Bringing an OFF-SCREEN NSWindow on-screen attaches it to the *current*
// Space. Both Ghostty's `focus` (makeKeyAndOrderFront) and `select tab`
// (native tab swap) do this when the target terminal lives in a non-selected
// tab of a window on another Space — the window gets yanked to the user
// instead of the user switching Spaces. The only verified-safe operation is
// focusing a terminal in the window's currently-SELECTED tab.
//
// So these read-only probes report how to reach the target: "direct" when
// its tab is already selected, "via:<terminal-id>" naming the selected tab's
// terminal as a stepping stone otherwise. The caller focuses the stepping
// stone first (safe Space switch), then the target — the tab swap then
// happens within the now-active Space and nothing is yanked.
function buildGhosttyCwdProbeScript(cwdCandidates) {
  const literalList = buildAppleScriptStringList(cwdCandidates);
  return `
      tell application "Ghostty"
        set targetCwds to {${literalList}}
        repeat with cwdLiteral in targetCwds
          repeat with w in windows
            repeat with t in tabs of w
              try
                set matches to (every terminal of t whose working directory is (contents of cwdLiteral))
                if (count of matches) > 0 then
                  set targetTerm to item 1 of matches
                  if selected of t is true then return "direct:" & ((id of targetTerm) as text)
                  return "via:" & ((id of (focused terminal of (selected tab of w))) as text) & "|" & ((id of targetTerm) as text)
                end if
              end try
            end repeat
          end repeat
        end repeat
        return "miss"
      end tell`;
}

function buildGhosttyIdProbeScript(terminalId) {
  const id = normalizeGhosttyTerminalId(terminalId);
  if (!id) return null;
  return `
      tell application "Ghostty"
        set targetId to "${escapeAppleScriptString(id)}"
        repeat with w in windows
          repeat with t in tabs of w
            try
              set matches to (every terminal of t whose id is targetId)
              if (count of matches) > 0 then
                if selected of t is true then return "direct:" & targetId
                return "via:" & ((id of (focused terminal of (selected tab of w))) as text) & "|" & targetId
              end if
            end try
          end repeat
        end repeat
        return "miss"
      end tell`;
}

// Probe + stone in one script: finds the target terminal, and if its tab is
// not selected, immediately focuses the stone terminal before returning the
// target id. Real-device tests showed that WindowServer may still be settling
// the Space switch when this callback fires, so the caller waits before target
// focus. This still saves one IPC round-trip vs. separate probe -> stone calls.
function buildGhosttyIdProbeAndStoneScript(terminalId) {
  const id = normalizeGhosttyTerminalId(terminalId);
  if (!id) return null;
  return `
      tell application "Ghostty"
        set targetId to "${escapeAppleScriptString(id)}"
        repeat with w in windows
          repeat with t in tabs of w
            try
              set matches to (every terminal of t whose id is targetId)
              if (count of matches) > 0 then
                if selected of t is true then return "direct:" & targetId
                set stoneTerminal to (focused terminal of (selected tab of w))
                focus stoneTerminal
                return "via:" & ((id of stoneTerminal) as text) & "|" & targetId
              end if
            end try
          end repeat
        end repeat
        return "miss"
      end tell`;
}

function buildGhosttyCwdProbeAndStoneScript(cwdCandidates) {
  const literalList = buildAppleScriptStringList(cwdCandidates);
  return `
      tell application "Ghostty"
        set targetCwds to {${literalList}}
        repeat with cwdLiteral in targetCwds
          repeat with w in windows
            repeat with t in tabs of w
              try
                set matches to (every terminal of t whose working directory is (contents of cwdLiteral))
                if (count of matches) > 0 then
                  set targetTerm to item 1 of matches
                  if selected of t is true then return "direct:" & ((id of targetTerm) as text)
                  set stoneTerminal to (focused terminal of (selected tab of w))
                  focus stoneTerminal
                  return "via:" & ((id of stoneTerminal) as text) & "|" & ((id of targetTerm) as text)
                end if
              end try
            end repeat
          end repeat
        end repeat
        return "miss"
      end tell`;
}

// Combines stone focus and target focus in a single AppleScript call.
// AppleScript commands execute synchronously, so by the time the stone's
// `focus` returns, the WindowServer has committed the Space switch — no
// setTimeout needed. The target focus then runs in the already-active Space.
function buildGhosttyStoneAndFocusScript(stoneId, targetId) {
  const sid = normalizeGhosttyTerminalId(stoneId);
  const tid = normalizeGhosttyTerminalId(targetId);
  if (!sid || !tid) return null;
  return `
      tell application "Ghostty"
        repeat with t in terminals
          if id of t is "${escapeAppleScriptString(sid)}" then
            focus t
            exit repeat
          end if
        end repeat
        repeat with t in terminals
          if id of t is "${escapeAppleScriptString(tid)}" then
            focus t
            return "ok-id-via"
          end if
        end repeat
        return "miss-id-via"
      end tell`;
}

function buildGhosttyCwdFocusScript(cwdCandidates) {
  const literalList = buildAppleScriptStringList(cwdCandidates);
  return `
      tell application "Ghostty"
        set targetCwds to {${literalList}}
        repeat with cwdLiteral in targetCwds
          set matches to every terminal whose working directory is (contents of cwdLiteral)
          if (count of matches) > 0 then
            focus (item 1 of matches)
            return "ok-cwd"
          end if
        end repeat
        return "miss-cwd"
      end tell`;
}

function buildGhosttyIdFocusScript(terminalId) {
  const id = normalizeGhosttyTerminalId(terminalId);
  if (!id) return null;
  return `
      tell application "Ghostty"
        set targetId to "${escapeAppleScriptString(id)}"
        repeat with terminalRef in terminals
          try
            if ((id of terminalRef) as text) is targetId then
              focus terminalRef
              return "ok-id"
            end if
          on error errMsg number errNum
            return "unsupported-id:" & errNum
          end try
        end repeat
        return "miss-id"
      end tell`;
}

function buildGhosttyFocusedTerminalIdScript(cwdCandidates = []) {
  const requireCwdMatch = Array.isArray(cwdCandidates) && cwdCandidates.length > 0;
  const cwdCheck = requireCwdMatch
    ? `
          set targetCwds to {${buildAppleScriptStringList(cwdCandidates)}}
          set terminalCwd to working directory of terminalRef
          set cwdMatched to false
          repeat with cwdLiteral in targetCwds
            if terminalCwd is (contents of cwdLiteral) then
              set cwdMatched to true
              exit repeat
            end if
          end repeat
          if cwdMatched is false then return "miss-cwd"`
    : "";
  return `
      tell application "Ghostty"
        try
          if frontmost is false then return "missing-frontmost"
          set terminalRef to focused terminal of selected tab of front window
${cwdCheck}
          return (id of terminalRef) as text
        on error errMsg number errNum
          return "error:" & errNum
        end try
      end tell`;
}

function buildGhosttyTtyFocusScript(ttyName) {
  const ttyCandidates = buildGhosttyTtyCandidates(ttyName);
  if (!ttyCandidates.length) return null;
  return `
      tell application "Ghostty"
        set targetTtys to {${buildAppleScriptStringList(ttyCandidates)}}
        repeat with ttyLiteral in targetTtys
          try
            set matches to every terminal whose tty ends with (contents of ttyLiteral)
            if (count of matches) > 0 then
              focus (item 1 of matches)
              return "ok-tty"
            end if
          on error errMsg number errNum
            return "unsupported-tty:" & errNum
          end try
        end repeat
        return "miss-tty"
      end tell`;
}

function buildGhosttyPidFocusScript(pidCandidates) {
  const pids = sanitizeGhosttyPidCandidates(pidCandidates);
  if (!pids.length) return null;
  return `
      tell application "Ghostty"
        set targetPids to {${pids.join(", ")}}
        repeat with pidLiteral in targetPids
          try
            set matches to every terminal whose pid is (contents of pidLiteral)
            if (count of matches) > 0 then
              focus (item 1 of matches)
              return "ok-pid"
            end if
          on error errMsg number errNum
            return "unsupported-pid:" & errNum
          end try
        end repeat
        return "miss-pid"
      end tell`;
}

function normalizeGhosttyScriptStatus(label, osaErr, osaOut) {
  if (osaErr) {
    const code = safeLogValue(osaErr.code || osaErr.name || "error");
    return `osascript-failed-${label}:${code}`;
  }
  const out = String(osaOut || "").trim();
  if (!out) return `miss-${label}`;
  if (out === "miss") return `miss-${label}`;
  return safeLogValue(out);
}

function logGhosttyFocusResult(reason) {
  logFocusResult(`branch=ghostty reason=${safeLogValue(reason)}`);
}

function buildCmuxBinPath(appPath) {
  // This path is macOS-only even when unit tests simulate darwin on Windows.
  return path.posix.join(String(appPath || "/Applications/cmux.app").replace(/\\/g, "/"), "Contents/Resources/bin/cmux");
}

function listCmuxSessionFiles(cmuxDir) {
  return fs.readdirSync(cmuxDir, { withFileTypes: true })
    .filter(e => e.isFile() && e.name.startsWith("session-") && e.name.endsWith(".json") && !e.name.includes("-previous"))
    .map((e) => {
      const filePath = path.join(cmuxDir, e.name);
      let mtimeMs = 0;
      try { mtimeMs = fs.statSync(filePath).mtimeMs; } catch {}
      return { filePath, mtimeMs, name: e.name };
    })
    .sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name))
    .map(e => e.filePath);
}

function findCmuxPanelMatch(sessionData, ttyName) {
  for (const win of sessionData?.windows ?? []) {
    const tm = win?.tabManager;
    if (!tm) continue;
    for (const ws of tm.workspaces ?? []) {
      const workspaceId = typeof ws?.workspaceId === "string" ? ws.workspaceId : null;
      if (!workspaceId) continue;
      for (const p of ws.panels ?? []) {
        if (p?.ttyName === ttyName && typeof p.id === "string" && p.id) {
          return { workspaceId, panelId: p.id, ttyName: p.ttyName };
        }
      }
    }
  }
  return null;
}

function findCmuxPanelMatchInSessionFiles(cmuxDir, ttyName) {
  const sessionFiles = listCmuxSessionFiles(cmuxDir);
  if (!sessionFiles.length) return { readAny: false, match: null };

  let readAny = false;
  for (const sessionFile of sessionFiles) {
    try {
      const sessionData = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
      readAny = true;
      const match = findCmuxPanelMatch(sessionData, ttyName);
      if (match) return { readAny, match };
    } catch {}
  }
  return { readAny, match: null };
}

function scheduleITermTabFocus(sourcePid, pidChain) {
  if (!isMac || !sourcePid || !Array.isArray(pidChain) || !pidChain.length) return;
  execFile("ps", ["-o", "comm=", "-p", String(sourcePid)], { encoding: "utf8", timeout: 500 }, (err, stdout) => {
    if (err) return;
    const name = path.basename(stdout.trim()).toLowerCase();
    if (name !== "iterm2") return;

    // Walk pidChain from agent (index 0) upward — the first PID with a valid TTY
    // is typically the shell or login process that owns the iTerm2 session.
    const candidates = pidChain.filter(p => Number.isFinite(p) && p > 0 && p !== sourcePid);
    if (!candidates.length) return;

    const pidsArg = candidates.slice(0, 8).join(",");
    execFile("ps", ["-o", "pid=,tty=", "-p", pidsArg], { encoding: "utf8", timeout: 500 }, (psErr, psOut) => {
      if (psErr || !psOut) return;
      const ttyName = findFirstValidTty(psOut);
      if (!ttyName) return;

      const script = `
        tell application "iTerm2"
          repeat with w in windows
            repeat with t in tabs of w
              repeat with s in sessions of t
                if tty of s ends with "${ttyName}" then
                  select t
                  select w
                  return "ok"
                end if
              end repeat
            end repeat
          end repeat
        end tell`;
      setTimeout(() => {
        execFile("osascript", ["-e", script], { timeout: MAC_FOCUS_TIMEOUT_MS }, () => {});
      }, 400);
    });
  });
}

let _resolvedTmuxBin = null;
let _tmuxBinOverride = null;
function __setTmuxBin(p) { _tmuxBinOverride = (typeof p === "string") ? p : null; _resolvedTmuxBin = null; }

function resolveTmuxBin() {
  if (_tmuxBinOverride !== null) return _tmuxBinOverride;
  if (_resolvedTmuxBin !== null) return _resolvedTmuxBin;
  const home = process.env.HOME || os.homedir() || "";
  const candidates = [
    "/opt/homebrew/bin/tmux",
    "/usr/local/bin/tmux",
    "/opt/local/bin/tmux",
    "/usr/bin/tmux",
    "/bin/tmux",
    "/run/current-system/sw/bin/tmux",
    home ? path.join(home, ".nix-profile/bin/tmux") : "",
  ];
  for (const p of candidates) {
    if (!p) continue;
    try { if (fs.statSync(p).isFile()) { _resolvedTmuxBin = p; return p; } } catch {}
  }
  _resolvedTmuxBin = "";
  return "";
}

function buildTmuxSocketArgs(tmuxSocket) {
  const socket = normalizeTmuxSocket(tmuxSocket);
  if (!socket) return [];
  if (socket.startsWith("/")) return ["-S", socket];
  return socket !== "default" ? ["-L", socket] : [];
}

function scheduleTmuxPaneFocus(pidChain, tmuxSocket, tmuxClient) {
  if (!Array.isArray(pidChain) || pidChain.length < 2) return;
  const tmuxBin = resolveTmuxBin();
  if (!tmuxBin) return;
  const candidates = pidChain.filter(p => Number.isFinite(p) && p > 0);
  if (candidates.length < 2) return;

  const socketArgs = buildTmuxSocketArgs(tmuxSocket);
  const tmuxClientTarget = normalizeTmuxClient(tmuxClient);
  const clientArgs = tmuxClientTarget ? ["-c", tmuxClientTarget] : [];

  const pidsArg = candidates.slice(0, 8).join(",");
  execFile("ps", ["-o", "pid=,comm=", "-p", pidsArg], { encoding: "utf8", timeout: 500 }, (err, stdout) => {
    if (err || !stdout) return;
    const tmuxPids = new Set();
    for (const line of stdout.trim().split("\n")) {
      const match = line.trim().match(/^(\d+)\s+(.+)$/);
      if (!match) continue;
      // Linux comm is "tmux: server", so keep the whole comm instead of its last word.
      const comm = match[2];
      if (path.basename(comm).toLowerCase() === "tmux" || comm.startsWith("tmux: ")) {
        tmuxPids.add(parseInt(match[1], 10));
      }
    }
    if (!tmuxPids.size) return;

    // The pane shell is the PID immediately before the tmux server in the chain.
    // Collect all candidate pane PIDs (entries preceding a tmux PID that aren't tmux themselves).
    const paneCandidates = [];
    for (let i = 1; i < candidates.length; i++) {
      if (tmuxPids.has(candidates[i]) && !tmuxPids.has(candidates[i - 1])) {
        paneCandidates.push(candidates[i - 1]);
      }
    }
    if (!paneCandidates.length) return;

    execFile(tmuxBin, [...socketArgs, "list-panes", "-a", "-F",
      "#{pane_pid} #{window_id} #{pane_id} #{session_name}"],
      { encoding: "utf8", timeout: 500 }, (tmuxErr, tmuxOut) => {
      if (tmuxErr || !tmuxOut) return;
      for (const panePid of paneCandidates) {
        for (const line of tmuxOut.trim().split("\n")) {
          const parts = line.split(/\s+/);
          if (parts.length < 4 || parseInt(parts[0], 10) !== panePid) continue;
          const windowId = parts[1];
          const paneId = parts[2];
          const session = parts.slice(3).join(" ");
          setTimeout(() => {
            execFile(tmuxBin, [...socketArgs, "switch-client", ...clientArgs, "-t", session], { timeout: 500 }, () => {
              execFile(tmuxBin, [...socketArgs, "select-window", "-t", windowId], { timeout: 500 }, () => {
                execFile(tmuxBin, [...socketArgs, "select-pane", "-t", paneId], { timeout: 500 }, () => {});
              });
            });
          }, 400);
          return;
        }
      }
    });
  });
}

function scheduleCmuxWorkspaceSwitch(pidChain) {
  if (!isMac || !Array.isArray(pidChain) || !pidChain.length) return;
  const pids = pidChain.filter(p => Number.isFinite(p) && p > 0);
  if (!pids.length) return;

  const pidsArg = pids.slice(0, 8).join(",");
  execFile("ps", ["-o", "comm=", "-p", pidsArg], { encoding: "utf8", timeout: 500 }, (err, stdout) => {
    if (err || !stdout) return;
    let hasCmux = false;
    for (const line of stdout.trim().split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 1 && path.basename(parts[parts.length - 1]).toLowerCase() === "cmux") { hasCmux = true; break; }
    }
    if (!hasCmux) return;

    // Locate cmux app via Spotlight (mdfind), fall back to hardcoded path
    const cmuxAppPath = "/Applications/cmux.app";
    execFile("mdfind", ["kMDItemCFBundleIdentifier=com.cmuxterm.app"], { timeout: 2000 }, (mdfindErr, appPath) => {
      const resolvedAppPath = (!mdfindErr && appPath.trim()) ? appPath.trim().split("\n")[0] : cmuxAppPath;
      const cmuxBin = buildCmuxBinPath(resolvedAppPath);

      execFile("ps", ["-o", "pid=,tty=", "-p", pidsArg], { encoding: "utf8", timeout: 500 }, (psErr, psOut) => {
        if (psErr || !psOut) { logFocusResult("branch=cmux reason=cmux-no-tty"); return; }
        const ttyName = findFirstValidTty(psOut);
        if (!ttyName) { logFocusResult("branch=cmux reason=cmux-no-tty"); return; }

        // Read cmux session file, match TTY to workspace+panel, focus by panel id
        const cmuxDir = path.join(process.env.HOME || os.homedir(), "Library/Application Support/cmux");
        try {
          const { readAny, match } = findCmuxPanelMatchInSessionFiles(cmuxDir, ttyName);
          if (!readAny) { logFocusResult("branch=cmux reason=cmux-session-read-failed"); return; }
          if (!match) { logFocusResult("branch=cmux reason=cmux-workspace-not-found"); return; }

          const focusWithPanelId = (panelId) => {
            execFile(cmuxBin, ["focus-panel", "--workspace", match.workspaceId, "--panel", panelId], { timeout: 1500 }, (panelErr) => {
              if (panelErr) {
                // Fallback 1: select-workspace
                execFile(cmuxBin, ["select-workspace", "--workspace", match.workspaceId], { timeout: 1500 }, (wsErr) => {
                  if (wsErr) {
                    // Fallback 2: AppleScript
                    const escapedPanelId = String(panelId).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
                    const script = `tell application "cmux" to focus terminal id "${escapedPanelId}"`;
                    execFile("osascript", ["-e", script], { timeout: MAC_FOCUS_TIMEOUT_MS }, (osaErr) => {
                      if (osaErr) { logFocusResult("branch=cmux reason=cmux-all-fallbacks-failed"); return; }
                      logFocusResult("branch=cmux reason=cmux-workspace-selected");
                    });
                  } else {
                    logFocusResult("branch=cmux reason=cmux-workspace-selected");
                  }
                });
              } else {
                logFocusResult("branch=cmux reason=cmux-workspace-selected");
              }
            });
          };

          setTimeout(() => focusWithPanelId(match.panelId), 400);
        } catch (readErr) {
          logFocusResult("branch=cmux reason=cmux-session-read-failed");
        }
      });
    });
  });
}

const CMUX_CLI_TIMEOUT_MS = 6000;

// cmux 2.0 (#1506) hosts its terminals under a detached `cmux-tui` daemon, so
// the pid walk ends at that daemon and the generic raise only brings cmux
// forward. On 2.0.0-rc, `tab caller focus` can change the daemon's focused
// tab without changing the visible one. Resolve the hook's terminal to its
// exact tab, then ask the app to show it even if the daemon says focused=true.
// Only trust the CLI beside sourcePid's cmux-tui: a nested terminal can have
// cmux-tui further up its ancestry, and a hook must never choose an executable.
function scheduleCmuxTabFocus(request) {
  const terminalId = normalizeCmuxTerminalId(request && request.cmuxTerminalId);
  if (!isMac || !terminalId) return Promise.resolve({ ok: false, reason: "no-terminal-id" });
  const socket = normalizeCmuxSocket(request.cmuxSocket);
  const sourcePid = Number(request && request.sourcePid);
  return new Promise((resolve) => {
    const done = (ok, reason, detail = "") => {
      logFocusResult(`branch=cmux2 reason=${reason}${detail}`);
      resolve({ ok, reason });
    };
    if (!Number.isFinite(sourcePid) || sourcePid <= 0) {
      return done(false, "cmux2-app-not-found", " source=-");
    }
    readMacProcessComms([sourcePid], (commByPid) => {
      const comm = commByPid.get(sourcePid);
      const bundlePath = extractCmuxTuiAppBundlePath(comm);
      if (!bundlePath) {
        const commText = typeof comm === "string" ? comm.trim() : "";
        const sourceName = commText ? path.posix.basename(commText) : "";
        return done(false, "cmux2-app-not-found", ` source=${safeLogValue(sourceName)}`);
      }
      const cliPath = path.posix.join(bundlePath, "Contents/Resources/bin/cmux");
      if (!fs.existsSync(cliPath)) return done(false, "cmux2-cli-not-found");
      // Clawd itself may have been launched from a cmux terminal and inherited
      // another terminal's ids; drop every CMUX_* copy before setting this one.
      const env = { ...process.env };
      for (const key of Object.keys(env)) {
        if (key.startsWith("CMUX_")) delete env[key];
      }
      env.CMUX_TUI_TERMINAL_ID = terminalId;
      if (socket) env.CMUX_TUI_SOCKET = socket;
      const prefix = socket ? ["--socket", socket, "--json"] : ["--json"];
      const options = { timeout: CMUX_CLI_TIMEOUT_MS, encoding: "utf8", env };
      function run(step, args, onResult) {
        execFile(cliPath, [...prefix, ...args], options, (err, stdout, stderr) => {
          if (err) {
            if (err.killed) return done(false, "cmux2-cli-timeout", ` step=${step}`);
            const detail = String(stderr || "").split("\n")[0].slice(0, 160);
            return done(false, `cmux2-${step}-failed`, ` code=${safeLogValue(err.code)} detail=${safeLogValue(detail)}`);
          }
          // The response can include unrelated session state. Never log stdout.
          let data = null;
          try { data = JSON.parse(stdout); } catch {}
          onResult(data);
        });
      }
      run("lookup", ["tab", "caller", "show"], (tab) => {
        if (tab?.content_kind !== "terminal" || tab.content_id !== terminalId ||
            typeof tab.id !== "string" || !/^tab_[0-9a-f]{32}$/.test(tab.id)) {
          return done(false, "cmux2-invalid-caller");
        }
        run("focus", ["agents", "terminal", "focus", tab.id], (data) => {
          // Exit 0 can still mean app_not_shown=app.not_found on cmux 2.0.
          const result = data?.result;
          if (result?.app_shown !== true || result.value?.id !== tab.id) {
            return done(false, "cmux2-focus-unconfirmed");
          }
          done(true, "cmux2-tab-focused");
        });
      });
    });
  });
}

function clearMacFocusCooldownTimer() {
  if (macFocusCooldownTimer) {
    clearTimeout(macFocusCooldownTimer);
    macFocusCooldownTimer = null;
  }
}

function scheduleQueuedMacFocus(delayMs) {
  clearMacFocusCooldownTimer();
  if (!macQueuedFocusRequest) return;
  macFocusCooldownTimer = setTimeout(() => {
    macFocusCooldownTimer = null;
    flushQueuedMacFocus();
  }, Math.max(0, delayMs));
}

function flushQueuedMacFocus() {
  if (!macQueuedFocusRequest || macFocusInFlight) return;
  const elapsed = Date.now() - macFocusLastRunAt;
  const remaining = Math.max(0, MAC_FOCUS_THROTTLE_MS - elapsed);
  if (remaining > 0) {
    scheduleQueuedMacFocus(remaining);
    return;
  }

  const nextRequest = macQueuedFocusRequest;
  macQueuedFocusRequest = null;
  executeMacFocusRequest(nextRequest);
}

function getMacFocusRequestKey(request) {
  if (!request) return "";
  if (request.sessionId) return `${request.agentId || "agent"}|${request.sessionId}`;
  if (request.orcaPaneKey) return `orca|${request.orcaPaneKey}`;
  const chain = Array.isArray(request.pidChain)
    ? request.pidChain.filter(p => Number.isFinite(p) && p > 0).join(",")
    : "";
  return `${request.sourcePid || ""}|${chain}`;
}

function getWindowsFocusRequestKey(request) {
  if (!request) return "";
  if (request.sessionId) return `${request.agentId || "agent"}|${request.sessionId}`;
  const chain = Array.isArray(request.pidChain)
    ? request.pidChain.filter(p => Number.isFinite(p) && p > 0).join(",")
    : "";
  return `${request.sourcePid || ""}|${chain}`;
}

function requestWindowsFocus(request) {
  const key = getWindowsFocusRequestKey(request);
  const now = Date.now();
  if (key && windowsFocusLastRequestKey === key && now - windowsFocusLastRunAt < WINDOWS_FOCUS_DEDUP_MS) {
    return {
      submitted: false,
      result: normalizeFocusResultPayload({ reason: "dropped-duplicate" }),
    };
  }
  windowsFocusLastRequestKey = key;
  windowsFocusLastRunAt = now;
  const token = createWindowsFocusToken();
  request.focusToken = token;
  const promise = createPendingWindowsFocusRequest(token, {
    seq: ++windowsFocusDispatchSeq,
    dispatchedAt: now,
  });

  // Grant PowerShell helper permission to call SetForegroundWindow.
  // This must happen HERE — Electron just received user input (click/hotkey),
  // so it has foreground privilege to delegate.
  if (ctx._allowSetForeground && psProc && psProc.pid) {
    try { ctx._allowSetForeground(psProc.pid); } catch {}
  }

  // Legacy focus for reliable window activation (ALT key trick + SetForegroundWindow)
  const submitted = focusTerminalWindowLegacy(request);

  // VS Code / Cursor: request precise terminal tab switch via extension's HTTP server.
  // Delayed so legacy PowerShell focus completes first (it's fire-and-forget via stdin).
  scheduleTerminalTabFocus(request.editor, request.pidChain);
  const orcaPanePromise = scheduleOrcaPaneFocus(request.orcaPaneKey, request.cwd);
  if (!submitted) {
    completeWindowsFocusRequest(token, {
      token,
      reason: "focus-submit-failed",
      targetHwnd: null,
      foregroundHwnd: null,
    });
  }
  // The raise is confirmed as soon as Orca's window is foreground, but the pane
  // switch is still in flight then, so a consumer that acts on the raise alone acts
  // on the wrong tab. Only Orca sessions pay the wait, and only consumers that
  // await this promise: the pet and dashboard callers drop it (session-ipc.js,
  // pet-interaction-ipc.js), so nothing on the click path gets slower.
  const settled = request.orcaPaneKey
    ? Promise.all([promise, orcaPanePromise]).then(([result, orcaPane]) => ({ ...result, orcaPane }))
    : promise;
  return { submitted: true, token, promise: settled };
}

function executeMacFocusRequest(request) {
  macFocusInFlight = true;
  macFocusLastRunAt = Date.now();
  macFocusLastRequestKey = request.key;

  const finalize = () => {
    macFocusInFlight = false;
    if (macQueuedFocusRequest) flushQueuedMacFocus();
  };

  // The generic raise resolves its bundle from the source process's `ps` comm, and
  // Orca packages its terminal daemon inside Orca.app — so for an Orca session it
  // activates the IDE immediately, before the switch has said which tab (or whether
  // the pane still exists). `open` also launches Orca, and the daemon outlives its
  // window, so a sticky key for a dead session would cold-start the IDE on a click.
  // Hand the raise to the Orca path, which does it only after a confirmed switch.
  const orcaOwnsRaise = !!request.orcaPaneKey;
  if (!orcaOwnsRaise) {
    focusTerminalWindowLegacy(request, (outcome) => {
      if (typeof request.onOutcome === "function") request.onOutcome(outcome);
      finalize();
    });
  }

  scheduleTerminalTabFocus(request.editor, request.pidChain);
  scheduleITermTabFocus(request.sourcePid, request.pidChain);
  scheduleTmuxPaneFocus(request.pidChain, request.tmuxSocket, request.tmuxClient);
  if (normalizeCmuxTerminalId(request.cmuxTerminalId)) {
    scheduleCmuxTabFocus(request).then((result) => {
      // Without cmux-tui as sourcePid, cmux 2.0 is not this terminal; try 0.x: its
      // chains include a process whose basename is exactly cmux, which cmux-tui
      // and cmux-holder never match.
      if (result && result.reason === "cmux2-app-not-found") scheduleCmuxWorkspaceSwitch(request.pidChain);
    });
  } else {
    scheduleCmuxWorkspaceSwitch(request.pidChain);
  }
  scheduleSupersetFocus(request.sourcePid, request.cwd);
  scheduleGhosttyFocus(request.sourcePid, request.cwd, request.pidChain, request.ghosttyTerminalId);
  // Unlike the siblings above, this one needs no `ps` comm check to know its host:
  // the pane key is only ever set by an Orca-hosted session, and the ten-marker env
  // gate has already rejected the shells that merely inherited it.
  const orcaPane = scheduleOrcaPaneFocus(request.orcaPaneKey, request.cwd);
  scheduleHerdrPaneFocus(request.herdrPaneId, request.herdrSocket);
  // The guard must span the CLI hops as well as the raise: released early, the next
  // request starts a second pane switch while this one is still in flight.
  if (orcaOwnsRaise) {
    orcaPane.then(
      (res) => {
        if (typeof request.onOutcome === "function") {
          request.onOutcome({ confirmed: false, submitted: res?.ok === true, reason: res?.reason || "orca-failed" });
        }
        finalize();
      },
      () => {
        if (typeof request.onOutcome === "function") {
          request.onOutcome({ confirmed: false, submitted: false, reason: "orca-failed" });
        }
        finalize();
      }
    );
  }
}

function scheduleSupersetFocus(sourcePid, cwd) {
  // Mirror scheduleITermTabFocus / scheduleGhosttyFocus: detect the host by
  // the source process command name *first*, then run the deep link. Without
  // the comm gate, any focus request whose cwd happens to be tracked by
  // Superset (e.g. a worktree opened in VS Code / Cursor / iTerm2) would
  // pull Superset to the front and steal focus from the real source.
  if (!isMac || !sourcePid || !cwd) return;
  execFile("ps", ["-o", "comm=", "-p", String(sourcePid)], { encoding: "utf8", timeout: 500 }, (err, stdout) => {
    if (err) return;
    // Superset bundles exec at /Applications/Superset.app/Contents/MacOS/Superset,
    // so path.basename of the comm is "Superset" for every Superset-hosted
    // shell (the boundary walk in shared-process.js ends at the bundle exec
    // because terminalNames does not list Superset).
    const name = path.basename(stdout.trim()).toLowerCase();
    if (name !== "superset") return;

    const dirs = findSupersetDataDirs();
    if (!dirs.length) return;
    const tryDir = (idx) => {
      if (idx >= dirs.length) return;
      const dir = dirs[idx];
      querySupersetWorkspaceId(path.join(dir, "local.db"), cwd, (id) => {
        if (!id) return tryDir(idx + 1);
        const scheme = supersetSchemeForDir(dir);
        if (!scheme) return tryDir(idx + 1);
        const url = `${scheme}://workspace/${id}`;
        execFile("/usr/bin/open", ["-b", SUPERSET_BUNDLE_ID, url], { timeout: 1500 }, (err2) => {
          if (err2) focusLog(`superset deep-link failed: ${err2.message}`);
        });
      });
    };
    tryDir(0);
  });
}

function scheduleGhosttyFocus(sourcePid, cwd, pidChain, ghosttyTerminalId = null) {
  // Mirror scheduleITermTabFocus: detect Ghostty by the source process
  // command name, then try a captured terminal id or per-terminal tty/pid
  // match before falling back to cwd. `focus` selects the surface and raises
  // its window, so no separate System Events activate is needed.
  if (!isMac || !sourcePid || (!cwd && !ghosttyTerminalId)) return;
  execFile("ps", ["-o", "comm=", "-p", String(sourcePid)], { encoding: "utf8", timeout: 500 }, (err, stdout) => {
    if (err) {
      logGhosttyFocusResult("source-lookup-failed");
      return;
    }
    const name = path.basename(stdout.trim()).toLowerCase();
    if (name !== "ghostty") {
      logGhosttyFocusResult("source-not-ghostty");
      return;
    }

    const cwdCandidates = buildGhosttyCwdCandidates(cwd);

    const runGhosttyScript = (script, label, onMiss) => {
      if (!script) {
        logGhosttyFocusResult(label === "tty" ? "no-tty" : `no-${label}-script`);
        if (onMiss) onMiss();
        return;
      }
      setTimeout(() => {
        execFile("osascript", ["-e", script], { timeout: MAC_FOCUS_TIMEOUT_MS }, (osaErr, osaOut) => {
          const status = normalizeGhosttyScriptStatus(label, osaErr, osaOut);
          logGhosttyFocusResult(status);
          if (String(status || "").startsWith("ok-")) return;
          if (onMiss) onMiss();
        });
      }, 400);
    };
    // Cross-Space fix: probe+stone in one script finds the target and, if its
    // tab is not selected, focuses the stepping-stone terminal. The stone focus
    // can return while WindowServer is still committing the Space switch, so
    // wait before focusing the real target to avoid yanking its window back to
    // the current Space.
    const runWithSteppingStone = (probeAndStoneScript, finalScript, finalLabel, thenFn) => {
      if (!probeAndStoneScript) {
        thenFn();
        return;
      }
      const t0 = Date.now();
      execFile("osascript", ["-e", probeAndStoneScript], { timeout: MAC_FOCUS_TIMEOUT_MS * 2 }, (err, out) => {
        const status = err ? "error" : (String(out || "").trim() || "empty");
        if (!status.startsWith("via:")) {
          logGhosttyFocusResult(`probe-${status} t=${Date.now() - t0}ms`);
          thenFn();
          return;
        }
        // via:<stone-id>|<target-id> - stone was focused; let the Space switch settle.
        const viaPayload = status.slice(4);
        const sepIdx = viaPayload.indexOf("|");
        const targetId = sepIdx >= 0 ? viaPayload.slice(sepIdx + 1) : null;
        const effectiveFinal = (targetId && buildGhosttyIdFocusScript(targetId)) || finalScript;
        if (!effectiveFinal) {
          logGhosttyFocusResult("probe-via no-final");
          thenFn();
          return;
        }
        logGhosttyFocusResult(`probe-via t=${Date.now() - t0}ms`);
        setTimeout(() => {
          const tFinal = Date.now();
          execFile("osascript", ["-e", effectiveFinal], { timeout: MAC_FOCUS_TIMEOUT_MS }, (finalErr, finalOut) => {
            const finalStatus = normalizeGhosttyScriptStatus(finalLabel, finalErr, finalOut);
            logGhosttyFocusResult(`${finalStatus} via-stone settle=${GHOSTTY_STEP_SETTLE_MS}ms t=${Date.now() - tFinal}ms`);
            if (!String(finalStatus || "").startsWith("ok-")) thenFn();
          });
        }, GHOSTTY_STEP_SETTLE_MS);
      });
    };

    const runFallback = () => {
      if (!cwdCandidates.length) {
        logGhosttyFocusResult("no-cwd-fallback");
        return;
      }
      const script = buildGhosttyCwdFocusScript(cwdCandidates);
      logGhosttyFocusResult("cwd-fallback");
      runWithSteppingStone(buildGhosttyCwdProbeAndStoneScript(cwdCandidates), script, "cwd", () => {
        runGhosttyScript(script, "cwd", null);
      });
    };

    const pidCandidates = buildGhosttyPidCandidates(sourcePid, pidChain);
    const runPidOrFallback = () => {
      const pidScript = buildGhosttyPidFocusScript(pidCandidates);
      if (!pidScript) {
        logGhosttyFocusResult("no-pid-candidates");
        runFallback();
        return;
      }
      runGhosttyScript(pidScript, "pid", runFallback);
    };
    const runPreciseOrFallback = (ttyName) => {
      const ttyScript = buildGhosttyTtyFocusScript(ttyName);
      runGhosttyScript(ttyScript, "tty", runPidOrFallback);
    };
    const runPrecisePath = () => {
      if (!pidCandidates.length) {
        logGhosttyFocusResult("no-pid-candidates");
        runFallback();
        return;
      }

      const pidsArg = pidCandidates.join(",");
      execFile("ps", ["-o", "pid=,tty=", "-p", pidsArg], { encoding: "utf8", timeout: 500 }, (psErr, psOut) => {
        if (psErr || !psOut) logGhosttyFocusResult("tty-lookup-failed");
        const ttyName = psErr || !psOut ? null : findFirstValidTty(psOut);
        runPreciseOrFallback(ttyName);
      });
    };
    const runIdOrPrecise = () => {
      const idScript = buildGhosttyIdFocusScript(ghosttyTerminalId);
      if (!idScript) {
        runPrecisePath();
        return;
      }
      runWithSteppingStone(buildGhosttyIdProbeAndStoneScript(ghosttyTerminalId), idScript, "id", () => {
        runGhosttyScript(idScript, "id", runPrecisePath);
      });
    };

    runIdOrPrecise();
  });
}

function captureGhosttyTerminalId(sourcePidOrRequest, callback) {
  const request = normalizeFocusRequest(sourcePidOrRequest);
  const done = typeof callback === "function" ? callback : () => {};
  if (!isMac || !request.sourcePid) return false;
  execFile("ps", ["-o", "comm=", "-p", String(request.sourcePid)], { encoding: "utf8", timeout: 500 }, (err, stdout) => {
    if (err) return done(null);
    const name = path.basename(stdout.trim()).toLowerCase();
    if (name !== "ghostty") return done(null);
    const cwdCandidates = buildGhosttyCwdCandidates(request.cwd);
    execFile("osascript", ["-e", buildGhosttyFocusedTerminalIdScript(cwdCandidates)], { timeout: MAC_FOCUS_TIMEOUT_MS }, (osaErr, osaOut) => {
      if (osaErr) {
        logFocusResult(`branch=ghostty-capture reason=osascript-failed:${safeLogValue(osaErr.code || osaErr.name || "error")}`);
        done(null);
        return;
      }
      const id = normalizeGhosttyTerminalId(osaOut);
      if (!id) {
        logFocusResult("branch=ghostty-capture reason=missing-id");
        done(null);
        return;
      }
      logFocusResult(`branch=ghostty-capture reason=ok-id idHash=${summarizeOpaqueId(id)}`);
      done(id);
    });
  });
  return true;
}

function requestMacFocus(request) {
  const elapsed = Date.now() - macFocusLastRunAt;
  const inCooldown = elapsed < MAC_FOCUS_THROTTLE_MS;
  const key = getMacFocusRequestKey(request);
  if (inCooldown && macFocusLastRequestKey === key) return "dropped-duplicate";

  request = { ...request, key };
  if (macFocusInFlight) {
    macQueuedFocusRequest = request;
    return "queued";
  }

  if (inCooldown) {
    macQueuedFocusRequest = request;
    scheduleQueuedMacFocus(MAC_FOCUS_THROTTLE_MS - elapsed);
    return "queued";
  }

  macQueuedFocusRequest = null;
  clearMacFocusCooldownTimer();
  executeMacFocusRequest(request);
  return "submitted";
}

function focusTerminalWindow(sourcePidOrRequest, cwd, editor, pidChain, meta) {
  const request = normalizeFocusRequest(sourcePidOrRequest, cwd, editor, pidChain, meta);
  logFocusRequest(request);
  // A local source PID is the authority for every traditional terminal path.
  // Orca is the one exception: its pane key names a local IDE pane even when
  // the agent process itself runs through Orca's SSH PTY on another host.
  const paneOnlyOrcaFocus = !!request.orcaPaneKey && (isMac || isWin);
  if (!request.sourcePid && !paneOnlyOrcaFocus) {
    logFocusResult("branch=none reason=no-source-pid");
    return normalizeFocusResultPayload({ reason: "no-source-pid" });
  }

  if (isMac) {
    const result = requestMacFocus(request);
    logFocusResult(`branch=mac reason=${result || "unknown"}`);
    return normalizeFocusResultPayload({ reason: result || "mac-focus-unknown" });
  }

  if (isLinux) {
    focusTerminalWindowLegacy(request, (outcome) => {
      if (typeof request.onOutcome === "function") request.onOutcome(outcome);
    });
    scheduleTerminalTabFocus(request.editor, request.pidChain);
    scheduleTmuxPaneFocus(request.pidChain, request.tmuxSocket, request.tmuxClient);
    scheduleHerdrPaneFocus(request.herdrPaneId, request.herdrSocket);
    logFocusResult("branch=linux-command-submitted");
    return normalizeFocusResultPayload({ reason: "linux-command-submitted" });
  }

  const outcome = requestWindowsFocus(request);
  if (outcome && outcome.submitted) {
    logFocusResult(`branch=windows-dispatched token=${safeLogValue(outcome.token)}`);
    return outcome.promise;
  }
  const result = outcome && outcome.result
    ? outcome.result
    : normalizeFocusResultPayload({ reason: "windows-focus-unknown" });
  logFocusResult(`branch=windows reason=${result.reason || "unknown"}`);
  return result;
}

// macOS generic window focus (#465). Prefer LaunchServices activation
// (`open <bundle>`) over System Events `set frontmost`: `open` carries
// Dock-click reopen semantics, so it also restores minimized windows —
// `set frontmost` activates the app but leaves them in the Dock — and it
// needs no Automation consent. System Events stays as the fallback for
// source processes that don't live inside an .app bundle.

function extractMacAppBundlePath(commPath) {
  const text = typeof commPath === "string" ? commPath.trim() : "";
  if (!text.startsWith("/")) return null;
  // Match the outermost bundle: helpers live at
  // <bundle>.app/Contents/Frameworks/<helper>.app/Contents/MacOS/<bin>.
  const idx = text.indexOf(".app/Contents/");
  return idx > 0 ? text.slice(0, idx + 4) : null;
}

const CMUX_TUI_COMM_SUFFIX = "/Contents/Resources/bin/cmux-tui";

function extractCmuxTuiAppBundlePath(commPath) {
  const text = typeof commPath === "string" ? commPath.trim() : "";
  if (!text.startsWith("/") || !text.endsWith(CMUX_TUI_COMM_SUFFIX)) return null;
  const bundlePath = text.slice(0, -CMUX_TUI_COMM_SUFFIX.length);
  return bundlePath.endsWith(".app") ? bundlePath : null;
}

function readMacProcessComms(pidCandidates, callback) {
  execFile("ps", ["-o", "pid=,comm=", "-p", pidCandidates.join(",")], { encoding: "utf8", timeout: 1000 }, (_err, stdout) => {
    // ps exits non-zero when any pid in the list is already gone but still
    // prints the live rows, so parse stdout regardless of the exit code.
    const commByPid = new Map();
    for (const line of String(stdout || "").split("\n")) {
      const match = line.match(/^\s*(\d+)\s+(.+)$/);
      if (match) commByPid.set(Number(match[1]), match[2]);
    }
    callback(commByPid);
  });
}

function resolveMacAppBundle(pidCandidates, callback) {
  readMacProcessComms(pidCandidates, (commByPid) => {
    for (const pid of pidCandidates) {
      const bundlePath = extractMacAppBundlePath(commByPid.get(pid));
      if (bundlePath) return callback(bundlePath);
    }
    callback(null);
  });
}

// A candidate list made only of background processes (a multiplexer server such
// as herdr's, re-parented to launchd, plus the shells under it) matches nothing
// in System Events. The loop then falls through without raising anything, so the
// script has to say so: logging that as `ok` made those clicks look like a
// successful focus in focus-debug.log (#1139, #1001, #662).
function focusMacAppViaSystemEvents(pidCandidates, onDone) {
  const applePidList = pidCandidates.join(", ");
  const script = `
    tell application "System Events"
      repeat with targetPid in {${applePidList}}
        set pidValue to contents of targetPid
        set pList to every process whose unix id is pidValue
        if (count of pList) > 0 then
          set frontmost of item 1 of pList to true
          return "ok"
        end if
      end repeat
    end tell
    return "no-gui-process"`;
  execFile("osascript", ["-e", script], { timeout: MAC_FOCUS_CONSENT_TIMEOUT_MS }, (err, stdout, stderr) => {
    let outcome;
    if (err) {
      const detail = String(stderr || err.message || "").split("\n")[0].slice(0, 160);
      const reason = detail.includes("-1743")
        ? "automation-denied"
        : `osascript-failed:${safeLogValue(err.signal || err.code || "error")}`;
      logFocusResult(`branch=mac-frontmost reason=${reason} detail=${safeLogValue(detail)}`);
      outcome = { confirmed: false, submitted: false, reason };
    } else if (String(stdout || "").trim() === "no-gui-process") {
      logFocusResult(`branch=mac-frontmost reason=no-gui-process pids=${safeLogValue(pidCandidates.join(","))}`);
      outcome = { confirmed: false, submitted: false, reason: "no-gui-process" };
    } else {
      logFocusResult("branch=mac-frontmost reason=ok");
      outcome = { confirmed: false, submitted: true, reason: "mac-frontmost-ok" };
    }
    if (onDone) onDone(outcome);
  });
}

// KDE Plasma on Wayland (#1001): wmctrl and xdotool only see X11 windows, so
// they cannot find a native Wayland terminal at all. KWin exposes window
// activation to scripts loaded over D-Bus, which is what kdotool wraps; doing
// the same here avoids depending on a tool distributions do not package.
const kwinScripting = createKwinScripting({ execFile, timeoutMs: KDE_DBUS_TIMEOUT_MS });
const { gdbusCall } = kwinScripting;

function readProcEnviron(pid) {
  try {
    const env = {};
    for (const entry of fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
      const eq = entry.indexOf("=");
      if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    return env;
  } catch {
    return null;
  }
}

// Konsole serves every window and tab from one process, so the source PID
// names the application, not the tab. Konsole does export the D-Bus address of
// each tab into the environment of the shell running in it.
function findKonsoleSession(pids) {
  for (const pid of pids) {
    const env = readProcEnviron(pid);
    if (!env) continue;
    const service = env.KONSOLE_DBUS_SERVICE;
    const windowPath = env.KONSOLE_DBUS_WINDOW;
    const sessionMatch = /^\/Sessions\/(\d+)$/.exec(env.KONSOLE_DBUS_SESSION || "");
    if (service && /^\/Windows\/\d+$/.test(windowPath || "") && sessionMatch) {
      return { service, windowPath, sessionPath: env.KONSOLE_DBUS_SESSION, sessionId: sessionMatch[1] };
    }
  }
  return null;
}

// Programs started from a Konsole tab (an IDE, another terminal) inherit its
// KONSOLE_DBUS_* variables. Only trust them when the Konsole process that owns
// the D-Bus name is an ancestor of the session.
function selectKonsoleTab(pids, callback) {
  const konsole = findKonsoleSession(pids);
  if (!konsole) return callback({ reason: "no-konsole-session" });
  gdbusCall("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus.GetConnectionUnixProcessID",
    [konsole.service], (ownerErr, ownerOut) => {
      const ownerPid = ownerErr ? null : parseGdbusInteger(ownerOut);
      if (!ownerPid || !pids.includes(ownerPid)) return callback({ reason: "konsole-not-in-pid-chain" });
      gdbusCall(konsole.service, konsole.windowPath, "org.kde.konsole.Window.setCurrentSession",
        [konsole.sessionId], (selectErr) => {
          if (selectErr) return callback({ reason: "konsole-tab-select-failed", konsolePid: ownerPid });
          // With the tab selected, the window caption starts with that tab's
          // title, which tells several Konsole windows apart.
          gdbusCall(konsole.service, konsole.sessionPath, "org.kde.konsole.Session.title", ["1"],
            (titleErr, titleOut) => callback({
              reason: "konsole-tab-selected",
              konsolePid: ownerPid,
              caption: titleErr ? null : parseGdbusString(titleOut),
            }));
        });
    });
}

function buildKwinActivateScript(pid, captionPrefix) {
  return [
    `const pid = ${JSON.stringify(pid)};`,
    `const captionPrefix = ${JSON.stringify(captionPrefix || "")};`,
    "const windows = workspace.windowList().filter((w) => w.pid === pid && w.normalWindow);",
    "const target = windows.find((w) => captionPrefix && w.caption.startsWith(captionPrefix)) || windows[0];",
    "if (target) {",
    "  target.minimized = false;",
    "  workspace.activeWindow = target;",
    "}",
    "",
  ].join("\n");
}

// KWin runs the script inside the compositor, so the activation is not subject
// to focus-stealing prevention. The script cannot report back over D-Bus,
// which is why success here means "KWin ran it", not "a window matched".
function activateKwinWindow(pid, captionPrefix, callback) {
  const pluginName = `clawd-focus-${crypto.randomBytes(6).toString("hex")}`;
  const scriptPath = path.join(os.tmpdir(), `${pluginName}.js`);
  const finish = (reason) => {
    fs.unlink(scriptPath, () => {});
    callback(reason);
  };
  fs.writeFile(scriptPath, buildKwinActivateScript(pid, captionPrefix), "utf8", (writeErr) => {
    if (writeErr) return finish("kwin-script-write-failed");
    kwinScripting.loadAndRunScript({ scriptPath, pluginName }, (reason) => {
      if (reason === "kwin-script-load-failed") return finish(reason);
      kwinScripting.unloadScript(pluginName, () => finish(reason || "kwin-activate-requested"));
    });
  });
}

function focusX11Window(request, onDone) {
  const { sourcePid } = request;
  // Linux: try wmctrl (lookup by PID), then xdotool.
  // Missing tools fail quietly so hooks never block the app, but the outcome
  // is logged: on a desktop neither tool can see, nothing else would tell.
  const finish = (reason, submitted = false) => {
    logFocusResult(`branch=linux-x11 reason=${reason}`);
    if (onDone) onDone({ confirmed: false, submitted, reason });
  };
  const tryXdoTool = () => {
    execFile("xdotool", ["search", "--pid", String(sourcePid), "windowactivate", "--sync"], {
      timeout: 1200,
    }, (xdoErr) => {
      if (!xdoErr) return finish("xdotool-activated", true);
      finish(xdoErr.code === "ENOENT" ? "no-window-tool" : "no-window-found", false);
    });
  };
  execFile("wmctrl", ["-lp"], { timeout: 1000 }, (err, stdout) => {
    if (err || !stdout) return tryXdoTool();
    const lines = String(stdout).split(/\r?\n/);
    const match = lines.find((line) => {
      const parts = line.trim().split(/\s+/);
      return parts.length >= 3 && Number(parts[2]) === Number(sourcePid);
    });
    if (!match) return tryXdoTool();
    const winId = match.trim().split(/\s+/)[0];
    if (!winId) return tryXdoTool();
    execFile("wmctrl", ["-i", "-a", winId], { timeout: 1000 }, (activateErr) => {
      if (activateErr) return tryXdoTool();
      finish("wmctrl-activated", true);
    });
  });
}

// Selects the Konsole tab first, so the raised window already shows it and its
// caption can pick the right window. Other terminals are raised by source PID.
function focusKdeWaylandWindow(request, onDone) {
  const pids = [...(request.pidChain || []), request.sourcePid]
    .filter((pid, index, arr) => pid && arr.indexOf(pid) === index);
  selectKonsoleTab(pids, (konsole) => {
    activateKwinWindow(konsole.konsolePid || request.sourcePid, konsole.caption, (raiseReason) => {
      logFocusResult(`branch=linux-kwin reason=${raiseReason} konsole=${konsole.reason}`);
      // KWin only confirms execution, not a window match, so submission alone does not trigger a retry.
      if (raiseReason !== "kwin-activate-requested") return focusX11Window(request, onDone);
      if (onDone) onDone({ confirmed: false, submitted: true, reason: raiseReason });
    });
  });
}

function focusTerminalWindowLegacy(request, onDone) {
  const { sourcePid } = request;
  const cwd = request.cwd;
  const pidChain = request.pidChain;

  // Windows can raise Orca by its own process name without walking from the
  // agent PID. macOS pane-only focus is raised by raiseOrcaMacWindow after a
  // successful switch; every other legacy path still requires a local PID.
  if (!sourcePid && !(isWin && request.orcaPaneKey)) {
    if (onDone) onDone({ confirmed: false, submitted: false, reason: "no-source-pid" });
    return false;
  }

  if (isMac) {
    const pidCandidates = [sourcePid];
    if (Array.isArray(pidChain)) {
      for (const pid of pidChain) {
        if (!Number.isFinite(pid) || pid <= 0 || pidCandidates.includes(pid)) continue;
        pidCandidates.push(pid);
        if (pidCandidates.length >= 3) break;
      }
    }
    resolveMacAppBundle(pidCandidates, (bundlePath) => {
      if (!bundlePath) {
        focusMacAppViaSystemEvents(pidCandidates, onDone);
        return;
      }
      execFile("/usr/bin/open", [bundlePath], { timeout: MAC_OPEN_TIMEOUT_MS }, (openErr) => {
        if (!openErr) {
          logFocusResult(`branch=mac-open reason=ok bundle=${safeLogValue(path.basename(bundlePath))}`);
          if (onDone) onDone({ confirmed: false, submitted: true, reason: "mac-open-ok" });
          return;
        }
        logFocusResult(`branch=mac-open reason=open-failed bundle=${safeLogValue(path.basename(bundlePath))} error=${safeLogValue(openErr.signal || openErr.code || "error")}`);
        focusMacAppViaSystemEvents(pidCandidates, onDone);
      });
    });
    return true;
  }

  if (isLinux) {
    if (isKdeWaylandSession()) {
      focusKdeWaylandWindow(request, onDone);
      return true;
    }
    focusX11Window(request, onDone);
    return true;
  }

  // Build candidate folder names from cwd for title matching (deepest first).
  // e.g. "C:\Users\X\GPT_Test\redbook" → ['redbook', 'GPT_Test']
  // Cursor window title typically shows workspace root, which may not be the deepest folder.
  const cwdCandidates = [];
  if (cwd) {
    let dir = cwd;
    for (let i = 0; i < 3; i++) {
      // This is the Windows dispatch branch even when exercised by a POSIX
      // test host. Interpret the target cwd with Windows path semantics so a
      // drive/backslash path yields the same title candidates everywhere.
      const name = path.win32.basename(dir);
      if (!name || name === dir || /^[A-Z]:$/i.test(name)) break;
      cwdCandidates.push(name);
      dir = path.win32.dirname(dir);
    }
  }

  // Windows: send command to persistent PowerShell process (near-instant)
  const titleCandidates = buildWindowsTitleCandidates(request, cwdCandidates);
  const cmd = makeFocusCmd(sourcePid || 0, titleCandidates, buildFocusCacheKey(request), request.wtHwnd, request.focusToken, cwdCandidates, !!request.orcaPaneKey);
  const pending = request.focusToken ? windowsFocusPending.get(request.focusToken) : null;
  if (psProc && psProc.stdin.writable) {
    if (pending) {
      pending.helperProc = psProc;
      pending.command = cmd;
    }
    psProc.stdin.write(cmd + "\n");
    return true;
  } else {
    // Drop a live-but-unwritable helper. Clearing psProc first makes its late
    // exit stop counting as a self-exit, so its close cannot refill. A helper
    // already cleared by its own exit keeps its state: its close still has to
    // settle the requests that went into it.
    if (psProc) psProc = null;
    // Fallback: one-shot PowerShell if persistent process died
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      PS_FOCUS_ADDTYPE + cmd],
      { windowsHide: true, timeout: 5000, encoding: "utf8" },
      (err, stdout) => {
        if (err) console.warn("focusTerminal failed:", err.message);
        handleFocusHelperCompleteOutput(stdout);
      }
    );
    // Re-init persistent process for next call
    initFocusHelper();
    return true;
  }
}

function cleanup() {
  killFocusHelper();
  clearMacFocusCooldownTimer();
  clearWindowsFocusPending();
  macQueuedFocusRequest = null;
  macFocusInFlight = false;
  windowsFocusLastRunAt = 0;
  windowsFocusLastRequestKey = null;
}

return {
  initFocusHelper,
  killFocusHelper,
  focusTerminalWindow,
  focusProcessAppWindow: request => require("./process-app-focus").focusProcessAppWindow(request, {
    execFile, platform: process.platform, windowsActivationCode: PS_FOCUS_ADDTYPE,
  }),
  findCodeBuddyMacApp: pids => require("./process-app-focus").findCodeBuddyMacApp(pids, {
    execFile, fs,
  }),
  findCodeBuddyWindowsApp: pids => {
    const processAppFocus = require("./process-app-focus");
    return processAppFocus.findCodeBuddyWindowsApp(pids, {
      execFile, fs, readImagePath: processAppFocus.getWindowsImagePathReader(),
    });
  },
  openCodeBuddyMacApp: bundlePath => require("./process-app-focus").openCodeBuddyMacApp(bundlePath, {
    execFile,
  }),
  findRunningCodeBuddyMacApp: options => require("./process-app-focus").findRunningCodeBuddyMacApp({ ...options, execFile, fs }),
  findRunningCodeBuddyWindowsApp: options => require("./process-app-focus").findRunningCodeBuddyWindowsApp({ ...options, fs }),
  captureGhosttyTerminalId,
  clearMacFocusCooldownTimer,
  cleanup,
  __test: {
    makeFocusCmd,
    extractMacAppBundlePath,
    buildWindowsTitleCandidates,
    confirmForeground,
    isPositiveFocusReason,
    normalizeFocusRequest,
    normalizeGhosttyTerminalId,
    normalizeFocusResultPayload,
    parseFocusHelperResult,
    summarizeCwd,
    handleFocusHelperCompleteOutput,
    PS_FOCUS_ADDTYPE,
    findFirstValidTty,
    buildGhosttyIdFocusScript,
    buildGhosttyFocusedTerminalIdScript,
    buildGhosttyPidCandidates,
    buildGhosttyTtyCandidates,
    buildGhosttyTtyFocusScript,
    buildGhosttyPidFocusScript,
    buildGhosttyCwdFocusScript,
    scheduleTmuxPaneFocus,
    scheduleOrcaPaneFocus,
    resolveOrcaHandle,
    normalizeOrcaPaneKey,
    normalizeOrcaWorktreePath,
    orcaCliCandidates,
    orcaHandleCache,
    scheduleHerdrPaneFocus,
    normalizeHerdrPaneId,
    herdrCliCandidates,
    scheduleCmuxTabFocus,
    executeMacFocusRequest,
    normalizeCmuxTerminalId,
    ORCA_PANE_FOCUS_DELAY_MS,
    __setTmuxBin,
    resolveTmuxBin,
    buildGhosttyIdProbeScript,
    buildGhosttyCwdProbeScript,
    buildGhosttyIdProbeAndStoneScript,
    buildGhosttyCwdProbeAndStoneScript,
    buildGhosttyStoneAndFocusScript,
    GHOSTTY_STEP_SETTLE_MS,
    parseGdbusInteger,
    parseGdbusString,
    buildKwinActivateScript,
  },
};

};

// Top-level (no-ctx) helpers exposed so unit tests can exercise the
// Superset workspace lookup path without running the full Electron factory.
// The factory's instance-level `__test` namespace (returned above) covers
// closure-only helpers like makeFocusCmd; this attaches the module-scoped
// helpers separately.
module.exports.__test = {
  findSupersetDataDirs,
  supersetSchemeForDir,
  querySupersetWorkspaceId,
};
