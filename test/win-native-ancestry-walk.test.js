// test/win-native-ancestry-walk.test.js — Bounded native Win32/NT ancestry walk (#1432 PR 2)
"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawn } = require("node:child_process");

const { loadSharedProcessWithMock } = require("./helpers/load-shared-process-with-mock");
const sharedProcess = require("../hooks/shared-process");
const pidCache = require("../hooks/pid-cache");
const lease = require("../hooks/session-recovery-lease");

const LIVE_GATE = {
  readRuntimeIdentity: () => ({ ok: true, reason: null, port: 23333, ownerPid: process.pid }),
  env: {},
};

// ═════════════════════════════════════════════════════════════════════════════
// 1. Cross-platform contract tests (mocked win32, runs on macOS/Linux/Windows)
// ═════════════════════════════════════════════════════════════════════════════

describe("Windows bounded native ancestry walk — cross-platform contracts (#1432)", () => {
  it("builds a bounded native Win32/NT script with UTF-8 stdout and zero WMI Win32_Process calls", () => {
    const script = sharedProcess.buildWindowsProcessSnapshotScript(4321, 6);
    assert.strictEqual(script.includes("Get-CimInstance"), false);
    assert.strictEqual(script.includes("Win32_Process"), false);
    assert.match(script, /\[Console\]::OutputEncoding = New-Object System\.Text\.UTF8Encoding \$false/);
    assert.match(script, /NtQueryInformationProcess/);
    assert.match(script, /QueryFullProcessImageName/);
    assert.match(script, /GetProcessTimes/);
    assert.match(script, /PROCESS_COMMAND_LINE_INFORMATION_CLASS = 60/);
    assert.match(script, /\[ClawdWin32\]::Walk\(4321, 6\)/);

    const clamped = sharedProcess.buildWindowsProcessSnapshotScript(999, 500);
    assert.match(clamped, /\[ClawdWin32\]::Walk\(999, 64\)/);

    const overflow = sharedProcess.buildWindowsProcessSnapshotScript(0x80000000, 8);
    assert.match(overflow, /\[ClawdWin32\]::Walk\(0, 8\)/, "PID > Int32.MaxValue must not overflow C# int");
  });

  it("refuses to spawn PowerShell when explicit startPid exceeds Int32.MaxValue", () => {
    let spawns = 0;
    const { mod, cleanup } = loadSharedProcessWithMock({
      platform: "win32",
      execFileSyncMock: () => { spawns++; return "{}"; },
    });
    try {
      const r = mod.createPidResolver({
        ...LIVE_GATE,
        platformConfig: mod.getPlatformConfig(),
        startPid: 0x80000000,
      })();
      assert.strictEqual(spawns, 0, "must not spawn or silently fall back to process.ppid");
      assert.strictEqual(r.snapshotOk, false);
      assert.strictEqual(r.skipReason, "snapshot-failed");
    } finally {
      cleanup();
    }
  });

  it("captures foregroundWtHwnd from separate fgPid metadata without reattaching a rejected parent edge", () => {
    const { mod, cleanup } = loadSharedProcessWithMock({
      platform: "win32",
      execFileSyncMock: () => JSON.stringify({
        // Ancestor 700 was rejected by full-precision edge validation (PID reuse),
        // so it is NOT in processes and 500.ParentProcessId is cleared to 0.
        // fgPid happens to be that same reused PID 700 (WindowsTerminal.exe).
        processes: [
          {
            ProcessId: 500,
            ParentProcessId: 0,
            Name: "node.exe",
            CommandLine: "node C:/tools/claude-code/cli.js",
            StartIdentity: "639315407827092140",
          },
        ],
        selfNotFound: false,
        foreground: {
          hwnd: "987654",
          pid: 700,
          className: "CASCADIA_HOSTING_WINDOW_CLASS",
          processName: "WindowsTerminal.exe",
        },
      }),
    });
    try {
      const result = mod.createPidResolver({
        ...LIVE_GATE,
        platformConfig: mod.getPlatformConfig(),
        startPid: 500,
        agentCmdlineCheck: (cmd) => cmd.includes("claude-code"),
      })();
      assert.strictEqual(result.foregroundWtHwnd, "987654", "separate fgPid lookup still identifies WT foreground window");
      assert.deepStrictEqual(result.pidChain, [500], "rejected parent edge must not be reattached via fgPid");
      assert.strictEqual(result.terminalPid, null);
      assert.strictEqual(result.stablePid, 500);
      assert.strictEqual(result.agentPid, 500);
    } finally {
      cleanup();
    }
  });

  it("accepts WindowsTerminalPreview.exe as a foreground Windows Terminal host", () => {
    const { mod, cleanup } = loadSharedProcessWithMock({
      platform: "win32",
      execFileSyncMock: () => JSON.stringify({
        processes: [{ ProcessId: 500, ParentProcessId: 0, Name: "cmd.exe", CommandLine: "cmd.exe", StartIdentity: "100" }],
        selfNotFound: false,
        foreground: {
          hwnd: "135790",
          pid: 700,
          className: "CASCADIA_HOSTING_WINDOW_CLASS",
          processName: "WindowsTerminalPreview.exe",
        },
      }),
    });
    try {
      const result = mod.createPidResolver({
        ...LIVE_GATE,
        platformConfig: mod.getPlatformConfig(),
        startPid: 500,
      })();
      assert.strictEqual(result.foregroundWtHwnd, "135790");
      assert.deepStrictEqual(result.pidChain, [500]);
    } finally {
      cleanup();
    }
  });

  it("rejects foreground HWND when foreground processName is not Windows Terminal", () => {
    const { mod, cleanup } = loadSharedProcessWithMock({
      platform: "win32",
      execFileSyncMock: () => JSON.stringify({
        processes: [{ ProcessId: 500, ParentProcessId: 0, Name: "cmd.exe", CommandLine: "cmd.exe", StartIdentity: "100" }],
        selfNotFound: false,
        foreground: {
          hwnd: "987654",
          pid: 700,
          className: "CASCADIA_HOSTING_WINDOW_CLASS",
          processName: "notepad.exe",
        },
      }),
    });
    try {
      const result = mod.createPidResolver({
        ...LIVE_GATE,
        platformConfig: mod.getPlatformConfig(),
        startPid: 500,
      })();
      assert.strictEqual(result.foregroundWtHwnd, null);
    } finally {
      cleanup();
    }
  });

  it("distinguishes selfNotFound from snapshot-failed and discards foregroundWtHwnd", () => {
    const { mod: modNotFound, cleanup: cleanupNotFound } = loadSharedProcessWithMock({
      platform: "win32",
      execFileSyncMock: () => JSON.stringify({
        processes: [],
        selfNotFound: true,
        foreground: {
          hwnd: "987654",
          pid: 700,
          className: "CASCADIA_HOSTING_WINDOW_CLASS",
          processName: "WindowsTerminal.exe",
        },
      }),
    });
    try {
      const r = modNotFound.createPidResolver({
        ...LIVE_GATE,
        platformConfig: modNotFound.getPlatformConfig(),
        startPid: 999999,
      })();
      assert.strictEqual(r.snapshotOk, false);
      assert.strictEqual(r.attempted, true);
      assert.strictEqual(r.skipReason, "snapshot-self-not-found");
      assert.strictEqual(r.stablePid, null);
      assert.strictEqual(r.foregroundWtHwnd, null, "must discard fg handle when self is absent");
    } finally {
      cleanupNotFound();
    }

    const { mod: modFailed, cleanup: cleanupFailed } = loadSharedProcessWithMock({
      platform: "win32",
      execFileSyncMock: () => JSON.stringify({
        processes: [],
        selfNotFound: false,
        foreground: { hwnd: null, pid: 0, className: "", processName: "" },
      }),
    });
    try {
      const r = modFailed.createPidResolver({
        ...LIVE_GATE,
        platformConfig: modFailed.getPlatformConfig(),
        startPid: 999999,
      })();
      assert.strictEqual(r.snapshotOk, false);
      assert.strictEqual(r.attempted, true);
      assert.strictEqual(r.skipReason, "snapshot-failed");
      assert.strictEqual(r.stablePid, null);
    } finally {
      cleanupFailed();
    }
  });

  it("rejects cycles in the JS process-tree walk without duplicate PIDs", () => {
    const cases = [
      ["self-loop", [{ ProcessId: 100, ParentProcessId: 100, Name: "cmd.exe", CommandLine: "" }], [100]],
      ["2-cycle", [
        { ProcessId: 100, ParentProcessId: 200, Name: "cmd.exe", CommandLine: "" },
        { ProcessId: 200, ParentProcessId: 100, Name: "powershell.exe", CommandLine: "" },
      ], [100, 200]],
      ["3-cycle back to middle", [
        { ProcessId: 100, ParentProcessId: 200, Name: "node.exe", CommandLine: "" },
        { ProcessId: 200, ParentProcessId: 300, Name: "pwsh.exe", CommandLine: "" },
        { ProcessId: 300, ParentProcessId: 200, Name: "conhost.exe", CommandLine: "" },
      ], [100, 200, 300]],
    ];
    for (const [label, processes, expectedChain] of cases) {
      const { mod, cleanup } = loadSharedProcessWithMock({
        platform: "win32",
        execFileSyncMock: () => JSON.stringify({
          processes,
          selfNotFound: false,
          foreground: { hwnd: null, pid: 0, className: "", processName: "" },
        }),
      });
      try {
        const result = mod.createPidResolver({
          ...LIVE_GATE,
          platformConfig: mod.getPlatformConfig(),
          startPid: 100,
          maxDepth: 8,
        })();
        assert.deepStrictEqual(result.pidChain, expectedChain, label);
      } finally {
        cleanup();
      }
    }
  });

  // Explicit tests for class 60 (ProcessCommandLineInformation) read failure
  // consequences (#1432 review point #3): degraded empty CommandLine is NOT
  // harmless — node.exe agent matching misses (and refuses to poison v2 cache),
  // and named-agent `claude -p` cannot be detected as headless.
  it("class 60 CommandLine failure on node.exe misses agentCmdlineCheck and skips v2 cache while keeping terminal/ancestry", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-cmd60-node-"));
    pidCache.__setCacheDirForTests(tmpDir);
    const { mod, cleanup } = loadSharedProcessWithMock({
      platform: "win32",
      execFileSyncMock: () => JSON.stringify({
        processes: [
          // Class 60 failed => CommandLine is null; Name/ParentProcessId/StartIdentity survive
          { ProcessId: 500, ParentProcessId: 600, Name: "node.exe", CommandLine: null, StartIdentity: "639315407827092140" },
          { ProcessId: 600, ParentProcessId: 700, Name: "WindowsTerminal.exe", CommandLine: null, StartIdentity: "639315407807301330" },
          { ProcessId: 700, ParentProcessId: 0, Name: "explorer.exe", CommandLine: null, StartIdentity: "639315102986879910" },
        ],
        selfNotFound: false,
        foreground: { hwnd: "4444", pid: 600, className: "CASCADIA_HOSTING_WINDOW_CLASS", processName: "WindowsTerminal.exe" },
      }),
    });
    try {
      const resolve = mod.createPidResolver({
        ...LIVE_GATE,
        platformConfig: mod.getPlatformConfig(),
        startPid: 500,
        agentNames: { win: new Set(["claude.exe"]) },
        agentCmdlineCheck: (cmd) => cmd.includes("claude-code"),
        headlessCheck: (cmd) => /\s(-p|--print)(\s|$)/.test(cmd),
      });
      const meta = resolve({
        namespace: "claude-code",
        sessionId: "cmd60-node-session",
        cacheCwd: "C:/work/project",
        lifecycle: "start",
        cacheable: true,
      });
      // Explicit consequence: node.exe cannot match agentCmdlineCheck without CommandLine
      assert.strictEqual(meta.agentPid, null, "node.exe agent cannot be identified when class 60 returns null");
      assert.strictEqual(meta.agentCommandLine, "");
      assert.strictEqual(meta.headless, false);
      // Ancestry/terminal/foreground metadata still survive
      assert.strictEqual(meta.snapshotOk, true);
      assert.strictEqual(meta.terminalPid, 600);
      assert.strictEqual(meta.stablePid, 600);
      assert.strictEqual(meta.foregroundWtHwnd, "4444");
      assert.deepStrictEqual(meta.pidChain, [500, 600, 700]);
      assert.strictEqual(meta.sourceProcessStartIdentity, "win32:639315407807301330");
      // Guardrail: because agentPid is null, startLifecycle MUST NOT write a v2 cache file
      assert.strictEqual(pidCache.readPidCacheV2("claude-code", "cmd60-node-session", "C:/work/project"), null);
    } finally {
      cleanup();
      pidCache.__setCacheDirForTests(null);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("class 60 CommandLine failure on claude.exe matches by name, degrades headless (-p) to false, and persists that degraded flag to v2 cache", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-cmd60-claude-"));
    pidCache.__setCacheDirForTests(tmpDir);
    const { mod, cleanup } = loadSharedProcessWithMock({
      platform: "win32",
      execFileSyncMock: () => JSON.stringify({
        processes: [
          // Native claude.exe launched as `claude -p`, but class 60 failed => CommandLine is null
          { ProcessId: process.pid, ParentProcessId: 600, Name: "claude.exe", CommandLine: null, StartIdentity: "639315407827092140" },
          { ProcessId: 600, ParentProcessId: 0, Name: "conhost.exe", CommandLine: null, StartIdentity: "639315407807301330" },
        ],
        selfNotFound: false,
        foreground: { hwnd: null, pid: 0, className: "", processName: "" },
      }),
    });
    try {
      const resolve = mod.createPidResolver({
        ...LIVE_GATE,
        platformConfig: mod.getPlatformConfig(),
        startPid: process.pid,
        agentNames: { win: new Set(["claude.exe"]) },
        headlessCheck: (cmd) => /\s(-p|--print)(\s|$)/.test(cmd),
      });
      const meta = resolve({
        namespace: "claude-code",
        sessionId: "cmd60-headless-session",
        cacheCwd: "C:/work/project",
        lifecycle: "start",
        cacheable: true,
      });
      assert.strictEqual(meta.agentPid, process.pid, "named agent still resolves by Name");
      assert.strictEqual(meta.agentCommandLine, "");
      assert.strictEqual(meta.headless, false, "explicit degraded consequence: headless (-p) cannot be inferred when class 60 fails");
      assert.strictEqual(meta.agentProcessStartIdentity, "win32:639315407827092140");
      assert.strictEqual(meta.stablePid, 600);
      // Contrasting cache consequence: unlike node.exe (agentPid:null), a named-agent
      // match DOES write v2 cache with degraded headless:false for this session.
      const cached = pidCache.readPidCacheV2("claude-code", "cmd60-headless-session", "C:/work/project");
      assert.ok(cached, "named-agent match writes v2 cache");
      assert.strictEqual(cached.agentPid, process.pid);
      assert.strictEqual(cached.stablePid, 600);
      assert.strictEqual(cached.headless, false);
    } finally {
      cleanup();
      pidCache.__setCacheDirForTests(null);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. Real Windows PowerShell 5.1 native C# & Win32/NT tests (win32 only)
// ═════════════════════════════════════════════════════════════════════════════

describe("Windows bounded native ancestry walk — live PowerShell 5.1 verification", {
  skip: process.platform !== "win32",
}, () => {
  function runPsWithClawdWin32(bodyScript) {
    const fullScript = `
$typeDef = @'
${sharedProcess.WINDOWS_PROCESS_SNAPSHOT_TYPE_DEF}
'@
if (-not ("ClawdWin32" -as [type])) {
  Add-Type -TypeDefinition $typeDef
}
${bodyScript}
`;
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", fullScript],
      { encoding: "utf8", timeout: 15000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }
    );
    return JSON.parse(out.trim());
  }

  it("validates parent edges at full 100ns precision, truncates only lease StartIdentity to microseconds, rejects cycles, and keeps fgPid isolated", () => {
    const res = runPsWithClawdWin32(`
$makeProbe = {
  param([hashtable]$table)
  return [System.Func[int, ClawdWin32ProbeResult]]{
    param([int]$targetPid)
    $r = New-Object ClawdWin32ProbeResult
    if ($table.ContainsKey($targetPid)) {
      $row = $table[$targetPid]
      $r.Found = [bool]$row.Found
      $r.NotFound = [bool]$row.NotFound
      $r.ParentProcessId = [int]$row.ParentProcessId
      $r.Name = [string]$row.Name
      $r.CommandLine = if ($null -eq $row.CommandLine) { [NullString]::Value } else { [string]$row.CommandLine }
      $r.FullCreateTicks = [long]$row.FullCreateTicks
    } else {
      $r.NotFound = $true
    }
    return $r
  }.GetNewClosure()
}

# Case 1: Sub-microsecond PID reuse (parent 200 is +200ns newer than child 100,
# even though both truncate to the SAME microsecond 639315407827092140).
# Also pass fgPid=200 as WindowsTerminal.exe to prove fgPid never reattaches the rejected edge.
$reuseTable = @{
  100 = @{ Found = $true; NotFound = $false; ParentProcessId = 200; Name = 'node.exe'; CommandLine = 'node claude'; FullCreateTicks = [long]639315407827092143 }
  200 = @{ Found = $true; NotFound = $false; ParentProcessId = 300; Name = 'WindowsTerminal.exe'; CommandLine = 'wt.exe'; FullCreateTicks = [long]639315407827092145 }
  300 = @{ Found = $true; NotFound = $false; ParentProcessId = 0; Name = 'explorer.exe'; CommandLine = 'explorer.exe'; FullCreateTicks = [long]639315400000000000 }
}
$reuseWalk = [ClawdWin32]::WalkWithProbe(100, 8, (& $makeProbe $reuseTable), '424242', 200, 'CASCADIA_HOSTING_WINDOW_CLASS', 'WindowsTerminal.exe')

# Case 2: Same-microsecond valid edge (parent 200 is -200ns older than child 100);
# both should be accepted and emit microsecond-truncated StartIdentity.
$validTable = @{
  100 = @{ Found = $true; NotFound = $false; ParentProcessId = 200; Name = 'node.exe'; CommandLine = 'node claude'; FullCreateTicks = [long]639315407827092145 }
  200 = @{ Found = $true; NotFound = $false; ParentProcessId = 0; Name = 'WindowsTerminal.exe'; CommandLine = $null; FullCreateTicks = [long]639315407827092143 }
}
$validWalk = [ClawdWin32]::WalkWithProbe(100, 8, (& $makeProbe $validTable), $null, 0, '', '')

# Case 3: 3-node cycle (100 -> 200 -> 300 -> 200) must stop cleanly without revisiting 200
$cycleTable = @{
  100 = @{ Found = $true; NotFound = $false; ParentProcessId = 200; Name = 'a.exe'; CommandLine = ''; FullCreateTicks = [long]639315407827092300 }
  200 = @{ Found = $true; NotFound = $false; ParentProcessId = 300; Name = 'b.exe'; CommandLine = ''; FullCreateTicks = [long]639315407827092200 }
  300 = @{ Found = $true; NotFound = $false; ParentProcessId = 200; Name = 'c.exe'; CommandLine = ''; FullCreateTicks = [long]639315407827092100 }
}
$cycleWalk = [ClawdWin32]::WalkWithProbe(100, 8, (& $makeProbe $cycleTable), $null, 0, '', '')

# Case 4: Self-loop (100 -> 100)
$selfLoopTable = @{
  100 = @{ Found = $true; NotFound = $false; ParentProcessId = 100; Name = 'a.exe'; CommandLine = ''; FullCreateTicks = [long]639315407827092300 }
}
$selfLoopWalk = [ClawdWin32]::WalkWithProbe(100, 8, (& $makeProbe $selfLoopTable), $null, 0, '', '')

# Case 5: Access denied on startPid (Found=$false, NotFound=$false) must keep SelfNotFound=$false
$accessDeniedTable = @{
  100 = @{ Found = $false; NotFound = $false; ParentProcessId = 0; Name = ''; CommandLine = $null; FullCreateTicks = [long]0 }
}
$accessDeniedWalk = [ClawdWin32]::WalkWithProbe(100, 8, (& $makeProbe $accessDeniedTable), $null, 0, '', '')

[pscustomobject]@{
  subMicroReject = [ClawdWin32]::IsValidParentEdge([long]639315407827092143, [long]639315407827092145)
  subMicroAccept = [ClawdWin32]::IsValidParentEdge([long]639315407827092145, [long]639315407827092143)
  leaseTrunc     = [ClawdWin32]::ToLeaseStartIdentity([long]639315407827092149)
  reuse = @{
    processes = @($reuseWalk.Processes)
    fgHwnd = $reuseWalk.ForegroundHwnd
    fgPid = $reuseWalk.ForegroundPid
    fgClass = $reuseWalk.ForegroundClassName
    fgName = $reuseWalk.ForegroundProcessName
  }
  valid = @{ processes = @($validWalk.Processes) }
  cycle = @{ processes = @($cycleWalk.Processes) }
  selfLoop = @{ processes = @($selfLoopWalk.Processes) }
  accessDenied = @{
    processes = @($accessDeniedWalk.Processes)
    selfNotFound = [bool]$accessDeniedWalk.SelfNotFound
  }
} | ConvertTo-Json -Compress -Depth 6
`);

    assert.strictEqual(res.subMicroReject, false, "parent 200ns newer in same microsecond must be rejected");
    assert.strictEqual(res.subMicroAccept, true, "parent 200ns older in same microsecond must be accepted");
    assert.strictEqual(res.leaseTrunc, "639315407827092140", "lease StartIdentity truncates 100ns digit to microseconds");

    // Case 1: PID reuse rejected + fgPid NOT inserted into Processes
    assert.strictEqual(res.reuse.processes.length, 1);
    assert.strictEqual(res.reuse.processes[0].ProcessId, 100);
    assert.strictEqual(res.reuse.processes[0].ParentProcessId, 0, "rejected parent edge cleared on child");
    assert.strictEqual(res.reuse.processes[0].StartIdentity, "639315407827092140");
    assert.strictEqual(res.reuse.fgHwnd, "424242");
    assert.strictEqual(res.reuse.fgPid, 200);
    assert.strictEqual(res.reuse.fgName, "WindowsTerminal.exe");

    // Case 2: Valid same-microsecond edge accepted + microsecond-truncated lease identity
    assert.strictEqual(res.valid.processes.length, 2);
    assert.strictEqual(res.valid.processes[0].ProcessId, 100);
    assert.strictEqual(res.valid.processes[0].ParentProcessId, 200);
    assert.strictEqual(res.valid.processes[0].StartIdentity, "639315407827092140");
    assert.strictEqual(res.valid.processes[1].ProcessId, 200);
    assert.strictEqual(res.valid.processes[1].CommandLine, null);
    assert.strictEqual(res.valid.processes[1].StartIdentity, "639315407827092140");

    // Case 3: 3-cycle terminates with outgoing cycle edge cleared
    assert.deepStrictEqual(res.cycle.processes.map((p) => p.ProcessId), [100, 200, 300]);
    assert.strictEqual(res.cycle.processes[2].ParentProcessId, 0);

    // Case 4: Self-loop clears ppid
    assert.deepStrictEqual(res.selfLoop.processes.map((p) => p.ProcessId), [100]);
    assert.strictEqual(res.selfLoop.processes[0].ParentProcessId, 0);

    // Case 5: Access denied on startPid keeps SelfNotFound=false (-> snapshot-failed)
    assert.strictEqual(res.accessDenied.processes.length, 0);
    assert.strictEqual(res.accessDenied.selfNotFound, false);
  });

  it("walks this live Node process via native Win32/NT APIs with lease-identical StartIdentity and bounded maxDepth", () => {
    const resolve = sharedProcess.createPidResolver({
      ...LIVE_GATE,
      platformConfig: sharedProcess.getPlatformConfig(),
      startPid: process.pid,
      maxDepth: 2,
      windowsSnapshotTimeoutMs: 5000,
      agentNames: { win: new Set(["node.exe"]) },
    });
    const result = resolve();
    assert.strictEqual(result.snapshotOk, true);
    assert.ok(result.pidChain.length >= 1 && result.pidChain.length <= 2, `expected 1..2 hops, got ${result.pidChain.length}`);
    assert.strictEqual(result.pidChain[0], process.pid);
    assert.strictEqual(result.agentPid, process.pid);
    assert.ok(result.agentCommandLine.length > 0, "live command line should be readable for own node.exe");
    const expectedLeaseIdentity = lease.getProcessStartIdentity(process.pid);
    assert.strictEqual(result.agentProcessStartIdentity, expectedLeaseIdentity,
      "native GetProcessTimes microsecond StartIdentity must match session-recovery-lease.js");
  });

  it("retries NtQueryInformationProcess(60) buffer growth to recover a >2KB live command line", async () => {
    const marker = `CLAWD_LONG_CMDLINE_MARKER_${"X".repeat(2400)}_END`;
    const child = spawn(
      process.execPath,
      ["-e", "process.stdout.write('ready\\n'); setTimeout(() => {}, 15000);", marker],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true }
    );
    try {
      assert.ok(Number.isInteger(child.pid) && child.pid > 0);
      await new Promise((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error("timed out waiting for probe child ready")), 5000);
        child.stdout.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          if (buf.includes("ready")) { clearTimeout(timer); resolve(); }
        });
        child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`probe child exited early: ${code}`)); });
      });
      const resolve = sharedProcess.createPidResolver({
        ...LIVE_GATE,
        platformConfig: sharedProcess.getPlatformConfig(),
        startPid: child.pid,
        maxDepth: 2,
        windowsSnapshotTimeoutMs: 5000,
        agentCmdlineCheck: (cmd) => cmd.includes(marker),
      });
      const result = resolve();
      assert.strictEqual(result.snapshotOk, true);
      assert.strictEqual(result.agentPid, child.pid, "buffer growth retry must recover the full >2KB command line");
      assert.ok(result.agentCommandLine.includes(marker));
    } finally {
      try { child.kill(); } catch {}
    }
  });

  it("reports snapshot-self-not-found (not snapshot-failed) when live startPid does not exist", () => {
    const resolve = sharedProcess.createPidResolver({
      ...LIVE_GATE,
      platformConfig: sharedProcess.getPlatformConfig(),
      startPid: 2147483640,
      windowsSnapshotTimeoutMs: 5000,
    });
    const result = resolve();
    assert.strictEqual(result.snapshotOk, false);
    assert.strictEqual(result.attempted, true);
    assert.strictEqual(result.skipReason, "snapshot-self-not-found");
    assert.strictEqual(result.stablePid, null);
    assert.strictEqual(result.foregroundWtHwnd, null);
    assert.deepStrictEqual(result.pidChain, []);
  });
});
