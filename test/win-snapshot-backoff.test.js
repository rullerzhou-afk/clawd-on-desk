"use strict";

const { describe, it, before, after, afterEach } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const pc = require("../hooks/pid-cache");
const { loadSharedProcessWithMock } = require("./helpers/load-shared-process-with-mock");

let ISO_DIR;
before(() => {
  ISO_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "win-snapshot-backoff-"));
  pc.__setCacheDirForTests(ISO_DIR);
});
after(() => {
  pc.__setCacheDirForTests(null);
  try { fs.rmSync(ISO_DIR, { recursive: true, force: true }); } catch {}
});

const LIVE_IDENTITY = { ok: true, reason: null, port: 23333, ownerPid: process.pid };
const OFFLINE_IDENTITY = { ok: false, reason: "missing", port: null, ownerPid: null };
const CWD = "D:/repo/backoff-under-test";

function snapshotJson(procs) {
  return JSON.stringify(procs.map((p) => ({
    ProcessId: p.pid,
    Name: p.name,
    ParentProcessId: p.ppid,
    CommandLine: typeof p.cmd === "string" ? p.cmd : null,
  })));
}

function liveProcs() {
  return [
    { pid: process.pid, name: "node.exe", ppid: process.ppid, cmd: "node C:/x/claude-code/cli.js" },
    { pid: process.ppid, name: "windowsterminal.exe", ppid: 0 },
  ];
}

function mkResolver({
  platform = "win32",
  windowsSnapshotTimeoutMs,
  snapshotFn,
  identity = LIVE_IDENTITY,
  env = {},
  nowMs,
  snapshotBackoffTtlMs,
  startPid = process.pid,
} = {}) {
  let spawns = 0;
  const { mod, cleanup } = loadSharedProcessWithMock({
    execFileSyncMock: (...args) => {
      spawns++;
      if (typeof snapshotFn === "function") return snapshotFn(...args);
      return snapshotJson(liveProcs());
    },
    platform,
  });
  const resolve = mod.createPidResolver({
    platformConfig: mod.getPlatformConfig(),
    startPid,
    agentNames: { win: new Set(["claude.exe"]), mac: new Set(["claude"]) },
    agentCmdlineCheck: (c) => c.includes("claude-code"),
    headlessCheck: (c) => /\s(-p|--print)(\s|$)/.test(c || ""),
    readRuntimeIdentity: () => identity,
    env,
    ...(windowsSnapshotTimeoutMs !== undefined ? { windowsSnapshotTimeoutMs } : {}),
    ...(nowMs ? { nowMs } : {}),
    ...(snapshotBackoffTtlMs !== undefined ? { snapshotBackoffTtlMs } : {}),
  });
  return { mod, resolve, cleanup, spawns: () => spawns };
}

function cleanupIsoFiles() {
  for (const name of fs.readdirSync(ISO_DIR)) {
    try { fs.unlinkSync(path.join(ISO_DIR, name)); } catch {}
  }
}

afterEach(() => {
  cleanupIsoFiles();
});

describe("#1432 Windows snapshot failure backoff in shared-process", () => {
  it("suppresses cross-session and uncacheable event fresh misses for 5s without renewing TTL", () => {
    let clock = 1_700_000_000_000;
    // Simulate a 3000ms timeout: snapshot starts at t=0, fails at t=3000.
    const first = mkResolver({
      windowsSnapshotTimeoutMs: 3000,
      nowMs: () => clock,
      snapshotFn: () => {
        clock += 3000;
        throw Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" });
      },
    });
    try {
      const r1 = first.resolve({
        namespace: "claude-code", sessionId: "sess-a", cacheCwd: CWD, lifecycle: "event", cacheable: true,
      });
      assert.strictEqual(first.spawns(), 1);
      assert.strictEqual(r1.snapshotOk, false);
      assert.strictEqual(r1.attempted, true);
      assert.strictEqual(r1.skipReason, "snapshot-failed");
      assert.strictEqual(r1.stablePid, null);
      assert.strictEqual(r1.foregroundWtHwnd, null);

      const rec = pc.readSnapshotBackoff(3000, { nowMs: clock });
      assert.ok(rec, "backoff record should be written at failure completion");
      assert.strictEqual(rec.failedAtMs, 1_700_000_003_000, "TTL starts at failure completion, not start");
      assert.strictEqual(rec.expiresAtMs, 1_700_000_008_000);
    } finally {
      first.cleanup();
    }

    // Second hook process, DIFFERENT session & namespace, at t=3000 + 2000ms: suppressed, zero spawn.
    clock = 1_700_000_005_000;
    const second = mkResolver({ windowsSnapshotTimeoutMs: 3000, nowMs: () => clock });
    try {
      const r2 = second.resolve({
        namespace: "cursor-agent", sessionId: "sess-b", cacheCwd: "D:/other", lifecycle: "event", cacheable: true,
      });
      assert.strictEqual(second.spawns(), 0, "must not spawn during active backoff");
      assert.strictEqual(r2.snapshotOk, false);
      assert.strictEqual(r2.attempted, false);
      assert.strictEqual(r2.skipReason, "snapshot-backoff");
      assert.strictEqual(r2.stablePid, null);
      assert.strictEqual(r2.terminalPid, null);
      assert.strictEqual(r2.agentPid, null);
      assert.strictEqual(r2.foregroundWtHwnd, null);
      assert.deepStrictEqual(r2.pidChain, []);
      assert.strictEqual(r2.headless, false);
      assert.strictEqual(r2.cacheSource, "none");
      // TTL must NOT be renewed by reading during backoff.
      assert.strictEqual(pc.readSnapshotBackoff(3000, { nowMs: clock }).expiresAtMs, 1_700_000_008_000);
    } finally {
      second.cleanup();
    }

    // Uncacheable session (cacheable: false, sessionId: "default", empty cwd) ALSO benefits.
    clock = 1_700_000_007_999;
    const uncacheable = mkResolver({ windowsSnapshotTimeoutMs: 3000, nowMs: () => clock });
    try {
      const r3 = uncacheable.resolve({
        namespace: "kiro-cli", sessionId: "default", cacheCwd: "", lifecycle: "event", cacheable: false,
      });
      assert.strictEqual(uncacheable.spawns(), 0, "uncacheable event must also be suppressed by backoff");
      assert.strictEqual(r3.attempted, false);
      assert.strictEqual(r3.skipReason, "snapshot-backoff");
      assert.strictEqual(r3.stablePid, null);
      assert.strictEqual(r3.foregroundWtHwnd, null);
    } finally {
      uncacheable.cleanup();
    }

    // At t = expiresAtMs (8000ms), backoff has expired: event retries and clears backoff on success.
    clock = 1_700_000_008_000;
    const recovered = mkResolver({ windowsSnapshotTimeoutMs: 3000, nowMs: () => clock });
    try {
      const r4 = recovered.resolve({
        namespace: "claude-code", sessionId: "sess-c", cacheCwd: CWD, lifecycle: "event", cacheable: true,
      });
      assert.strictEqual(recovered.spawns(), 1, "expired backoff must allow retry");
      assert.strictEqual(r4.snapshotOk, true);
      assert.strictEqual(r4.agentPid, process.pid);
      assert.strictEqual(fs.existsSync(pc.snapshotBackoffFilePath(3000)), false, "successful retry clears backoff");
    } finally {
      recovered.cleanup();
    }
  });

  it("isolates 3000ms and 5000ms timeout budget tiers from each other", () => {
    const clock = 1_700_000_010_000;
    pc.writeSnapshotBackoff(3000, { nowMs: clock });

    const tier5000 = mkResolver({ windowsSnapshotTimeoutMs: 5000, nowMs: () => clock + 1000 });
    try {
      const r = tier5000.resolve({
        namespace: "codex", sessionId: "codex-1", cacheCwd: CWD, lifecycle: "event", cacheable: true,
      });
      assert.strictEqual(tier5000.spawns(), 1, "3000ms backoff must not suppress 5000ms budget tier");
      assert.strictEqual(r.snapshotOk, true);
      assert.ok(pc.readSnapshotBackoff(3000, { nowMs: clock + 1000 }), "5000ms success must leave 3000ms backoff intact");
    } finally {
      tier5000.cleanup();
    }
  });

  it("allows start lifecycle to retry during active backoff and clears backoff on success", () => {
    const clock = 1_700_000_020_000;
    pc.writeSnapshotBackoff(3000, { nowMs: clock });

    const startRetry = mkResolver({ windowsSnapshotTimeoutMs: 3000, nowMs: () => clock + 500 });
    try {
      const r = startRetry.resolve({
        namespace: "claude-code", sessionId: "sess-start", cacheCwd: CWD, lifecycle: "start", cacheable: true,
      });
      assert.strictEqual(startRetry.spawns(), 1, "start must still retry during active backoff");
      assert.strictEqual(r.snapshotOk, true);
      assert.strictEqual(fs.existsSync(pc.snapshotBackoffFilePath(3000)), false, "successful start clears backoff");
    } finally {
      startRetry.cleanup();
    }

    // Subsequent event miss now proceeds without suppression.
    const nextEvent = mkResolver({ windowsSnapshotTimeoutMs: 3000, nowMs: () => clock + 600 });
    try {
      const r2 = nextEvent.resolve({
        namespace: "claude-code", sessionId: "sess-other", cacheCwd: CWD, lifecycle: "event", cacheable: true,
      });
      assert.strictEqual(nextEvent.spawns(), 1);
      assert.strictEqual(r2.snapshotOk, true);
    } finally {
      nextEvent.cleanup();
    }
  });

  it("keeps positive v2 cache hits working during active backoff", () => {
    const clock = 1_700_000_030_000;
    pc.writePidCacheV2("claude-code", "sess-cached", CWD, {
      stablePid: process.ppid, agentPid: process.pid, headless: false, detectedEditor: null,
    });
    pc.writeSnapshotBackoff(3000, { nowMs: clock });

    const hitResolver = mkResolver({ windowsSnapshotTimeoutMs: 3000, nowMs: () => clock + 1000 });
    try {
      const r = hitResolver.resolve({
        namespace: "claude-code", sessionId: "sess-cached", cacheCwd: CWD, lifecycle: "event", cacheable: true,
      });
      assert.strictEqual(hitResolver.spawns(), 0);
      assert.strictEqual(r.cacheSource, "v2");
      assert.strictEqual(r.agentPid, process.pid);
      assert.strictEqual(r.stablePid, process.ppid);
      assert.strictEqual(r.skipReason, undefined);
    } finally {
      hitResolver.cleanup();
    }
  });

  it("never writes backoff for offline, remote, self-not-found, or v2 cache write failure", (t) => {
    const clock = 1_700_000_040_000;

    // 1. Offline
    const offline = mkResolver({ identity: OFFLINE_IDENTITY, nowMs: () => clock });
    try {
      const r = offline.resolve({
        namespace: "claude-code", sessionId: "off-1", cacheCwd: CWD, lifecycle: "event", cacheable: true,
      });
      assert.strictEqual(r.skipReason, "clawd-offline");
      assert.strictEqual(r.attempted, false);
      assert.strictEqual(fs.existsSync(pc.snapshotBackoffFilePath(3000)), false);
    } finally {
      offline.cleanup();
    }

    // 2. Remote
    const remote = mkResolver({ env: { CLAWD_REMOTE: "1" }, nowMs: () => clock });
    try {
      const r = remote.resolve({
        namespace: "claude-code", sessionId: "rem-1", cacheCwd: CWD, lifecycle: "event", cacheable: true,
      });
      assert.strictEqual(r.skipReason, "clawd-remote");
      assert.strictEqual(r.attempted, false);
      assert.strictEqual(fs.existsSync(pc.snapshotBackoffFilePath(3000)), false);
    } finally {
      remote.cleanup();
    }

    // 3. snapshot-self-not-found
    const selfNotFound = mkResolver({
      startPid: 999991,
      snapshotFn: () => snapshotJson([{ pid: 1000, name: "explorer.exe", ppid: 0 }]),
      nowMs: () => clock,
    });
    try {
      const r = selfNotFound.resolve({
        namespace: "claude-code", sessionId: "snf-1", cacheCwd: CWD, lifecycle: "event", cacheable: true,
      });
      assert.strictEqual(r.skipReason, "snapshot-self-not-found");
      assert.strictEqual(r.attempted, true);
      assert.strictEqual(fs.existsSync(pc.snapshotBackoffFilePath(3000)), false);
    } finally {
      selfNotFound.cleanup();
    }

    // 4. v2 cache write failure when snapshot succeeded
    t.mock.method(pc, "writePidCacheV2", () => false);
    const writeFail = mkResolver({ nowMs: () => clock });
    try {
      const r = writeFail.resolve({
        namespace: "claude-code", sessionId: "wf-1", cacheCwd: CWD, lifecycle: "event", cacheable: true,
      });
      assert.strictEqual(r.snapshotOk, true);
      assert.strictEqual(fs.existsSync(pc.snapshotBackoffFilePath(3000)), false);
    } finally {
      writeFail.cleanup();
    }
  });

  it("keeps offline/remote gates ahead of backoff and leaves prompt, end, no-arg, and POSIX untouched", (t) => {
    const clock = 1_700_000_050_000;
    pc.writeSnapshotBackoff(3000, { nowMs: clock });

    const readSpy = t.mock.method(pc, "readSnapshotBackoff");
    const writeSpy = t.mock.method(pc, "writeSnapshotBackoff");

    // Offline event returns clawd-offline without reading backoff.
    const offline = mkResolver({ identity: OFFLINE_IDENTITY, nowMs: () => clock + 100 });
    try {
      const r = offline.resolve({
        namespace: "claude-code", sessionId: "off-2", cacheCwd: CWD, lifecycle: "event", cacheable: true,
      });
      assert.strictEqual(r.skipReason, "clawd-offline");
      assert.strictEqual(offline.spawns(), 0);
      assert.strictEqual(readSpy.mock.callCount(), 0);
    } finally {
      offline.cleanup();
    }

    // prompt & end remain cache-only and never consult backoff.
    const pe = mkResolver({ nowMs: () => clock + 100 });
    try {
      const rp = pe.resolve({
        namespace: "claude-code", sessionId: "pe-1", cacheCwd: CWD, lifecycle: "prompt", cacheable: true,
      });
      const re = pe.resolve({
        namespace: "claude-code", sessionId: "pe-1", cacheCwd: CWD, lifecycle: "end", cacheable: true,
      });
      assert.strictEqual(pe.spawns(), 0);
      assert.strictEqual(rp.cacheSource, "none");
      assert.strictEqual(re.cacheSource, "none");
      assert.strictEqual(readSpy.mock.callCount(), 0);
      assert.strictEqual(writeSpy.mock.callCount(), 0);
    } finally {
      pe.cleanup();
    }

    // No-arg compatibility path never consults or writes backoff.
    const noArg = mkResolver({ snapshotFn: () => "", nowMs: () => clock + 100 });
    try {
      const r = noArg.resolve();
      assert.strictEqual(noArg.spawns(), 1);
      assert.strictEqual(r.skipReason, "snapshot-failed");
      assert.strictEqual(readSpy.mock.callCount(), 0);
      assert.strictEqual(writeSpy.mock.callCount(), 0);
    } finally {
      noArg.cleanup();
    }

    // POSIX never consults or writes backoff.
    const posix = mkResolver({ platform: "darwin", snapshotFn: () => "1", nowMs: () => clock + 100 });
    try {
      posix.resolve({
        namespace: "claude-code", sessionId: "mac-1", cacheCwd: "/tmp/repo", lifecycle: "event", cacheable: true,
      });
      assert.strictEqual(readSpy.mock.callCount(), 0);
      assert.strictEqual(writeSpy.mock.callCount(), 0);
    } finally {
      posix.cleanup();
    }
  });

  it("isolates 5000ms backoff from 3000ms event misses (reverse budget isolation)", () => {
    const clock = 1_700_000_060_000;
    pc.writeSnapshotBackoff(5000, { nowMs: clock });
    const r3000 = mkResolver({ windowsSnapshotTimeoutMs: 3000, nowMs: () => clock + 500 });
    try {
      const r = r3000.resolve({
        namespace: "claude-code", sessionId: "rev-tier-1", cacheCwd: CWD, lifecycle: "event", cacheable: true,
      });
      assert.strictEqual(r3000.spawns(), 1, "5000ms backoff must not suppress 3000ms tier");
      assert.strictEqual(r.snapshotOk, true);
    } finally {
      r3000.cleanup();
    }
  });

  it("lets a failing start retry during active backoff refresh TTL from the new failure completion", () => {
    const clock = 1_700_000_070_000;
    pc.writeSnapshotBackoff(3000, { nowMs: clock, ttlMs: 5000 });
    const startFail = mkResolver({
      windowsSnapshotTimeoutMs: 3000,
      snapshotFn: () => "",
      nowMs: () => clock + 2000,
    });
    try {
      const r = startFail.resolve({
        namespace: "claude-code", sessionId: "start-fail-1", cacheCwd: CWD, lifecycle: "start", cacheable: true,
      });
      assert.strictEqual(startFail.spawns(), 1, "start still attempts during active backoff");
      assert.strictEqual(r.attempted, true);
      assert.strictEqual(r.skipReason, "snapshot-failed");
      const active = pc.readSnapshotBackoff(3000, { nowMs: clock + 2100 });
      assert.ok(active);
      assert.strictEqual(active.failedAtMs, clock + 2000);
      assert.strictEqual(active.expiresAtMs, clock + 7000);
    } finally {
      startFail.cleanup();
    }
  });

  it("keeps legacy Claude v1 -> v2 promotion zero-spawn during active backoff", () => {
    const clock = 1_700_000_080_000;
    pc.writePidCache("v1-promo-sess", CWD, {
      stablePid: process.ppid,
      agentPid: process.pid,
      agentCommandLine: "node C:/x/claude-code/cli.js",
      detectedEditor: null,
    });
    pc.writeSnapshotBackoff(3000, { nowMs: clock });

    const promo = mkResolver({ windowsSnapshotTimeoutMs: 3000, nowMs: () => clock + 500 });
    try {
      const r = promo.resolve({
        namespace: "claude-code", sessionId: "v1-promo-sess", cacheCwd: CWD, lifecycle: "event", cacheable: true,
      });
      assert.strictEqual(promo.spawns(), 0, "live v1 promotion must bypass backoff with zero spawn");
      assert.strictEqual(r.cacheSource, "v1");
      assert.strictEqual(r.agentPid, process.pid);
      assert.strictEqual(r.stablePid, process.ppid);
      assert.ok(pc.readPidCacheV2("claude-code", "v1-promo-sess", CWD), "v1 promoted into v2");
    } finally {
      promo.cleanup();
    }
  });

  it("stamps prewarmed failure at snapshot completion time and never renews backoff on same-resolver re-entry", () => {
    let clock = 1_700_000_090_000;
    const prewarmed = mkResolver({
      windowsSnapshotTimeoutMs: 3000,
      snapshotFn: () => {
        clock += 250; // snapshot completed at t + 250
        return "";
      },
      nowMs: () => clock,
    });
    try {
      // Simulate SessionStart prewarm via no-arg resolve(), followed by a 3s stdin wait
      const pre = prewarmed.resolve();
      assert.strictEqual(pre.skipReason, "snapshot-failed");
      clock += 3000;

      const s1 = prewarmed.resolve({
        namespace: "claude-code", sessionId: "prewarm-1", cacheCwd: CWD, lifecycle: "start", cacheable: true,
      });
      assert.strictEqual(s1.skipReason, "snapshot-failed");
      assert.strictEqual(prewarmed.spawns(), 1);
      const rec = pc.readSnapshotBackoff(3000, { nowMs: clock + 10 });
      assert.ok(rec);
      assert.strictEqual(rec.failedAtMs, 1_700_000_090_250, "failedAtMs must reflect snapshot completion, not post-stdin start time");
      assert.strictEqual(rec.expiresAtMs, 1_700_000_095_250);

      // Re-entering the same resolver later must NOT renew the TTL without a new attempt.
      clock += 1500;
      prewarmed.resolve({
        namespace: "claude-code", sessionId: "prewarm-1", cacheCwd: CWD, lifecycle: "event", cacheable: true,
      });
      const rec2 = pc.readSnapshotBackoff(3000, { nowMs: clock + 10 });
      assert.ok(rec2);
      assert.strictEqual(rec2.failedAtMs, 1_700_000_090_250, "re-entry on cached failure must not renew backoff TTL");
      assert.strictEqual(rec2.expiresAtMs, 1_700_000_095_250);
    } finally {
      prewarmed.cleanup();
    }
  });

  it("checks readRuntimeIdentity only once on a cold Windows event miss", () => {
    const clock = 1_700_000_100_000;
    let identityReads = 0;
    const { mod, cleanup } = loadSharedProcessWithMock({
      platform: "win32",
      execFileSyncMock: () => snapshotJson([
        { pid: process.pid, name: "node.exe", ppid: process.ppid, cmd: "node C:/x/claude-code/cli.js" },
        { pid: process.ppid, name: "windowsterminal.exe", ppid: 0 },
      ]),
    });
    try {
      const resolve = mod.createPidResolver({
        readRuntimeIdentity: () => {
          identityReads++;
          return LIVE_IDENTITY;
        },
        env: {},
        platformConfig: mod.getPlatformConfig(),
        startPid: process.pid,
        agentCmdlineCheck: (cmd) => cmd.includes("claude-code"),
        windowsSnapshotTimeoutMs: 3000,
        nowMs: () => clock,
      });
      const r = resolve({
        namespace: "claude-code", sessionId: "single-gate-1", cacheCwd: CWD, lifecycle: "event", cacheable: true,
      });
      assert.strictEqual(r.snapshotOk, true);
      assert.strictEqual(identityReads, 1, "eventLifecycle must not duplicate the runtime.json gate check");
    } finally {
      cleanup();
    }
  });

  function makeInterleavedHooks(nowMs) {
    const { mod, cleanup } = loadSharedProcessWithMock({
      platform: "win32",
      execFileSyncMock: () => { throw new Error("unexpected direct execFileSync"); },
    });
    const makeHook = (succeeds, onWalk) => {
      let spawns = 0;
      const resolve = mod.createPidResolver({
        readRuntimeIdentity: () => LIVE_IDENTITY,
        env: {},
        platformConfig: mod.getPlatformConfig(),
        startPid: process.pid,
        agentCmdlineCheck: (cmd) => {
          onWalk?.();
          return cmd.includes("claude-code");
        },
        windowsSnapshotTimeoutMs: 3000,
        nowMs,
        getWindowsProcessSnapshot: () => {
          spawns++;
          if (!succeeds) return { processes: new Map(), foregroundWtHwnd: null };
          return {
            processes: new Map([
              [process.pid, { name: "node.exe", ppid: process.ppid, commandLine: "node C:/x/claude-code/cli.js", startIdentity: null }],
              [process.ppid, { name: "windowsterminal.exe", ppid: 0, commandLine: "", startIdentity: null }],
            ]),
            foregroundWtHwnd: null,
          };
        },
      });
      return { resolve, spawns: () => spawns };
    };
    return { makeHook, cleanup };
  }

  // A late SessionStart failure must preserve the expiry of a fresher failure.
  it("preserves a fresher backoff when a prewarmed SessionStart fails earlier and writes later (A/B/C interleaving)", () => {
    const base = 1_700_000_200_000;
    let clock = base + 3000;
    const { makeHook, cleanup } = makeInterleavedHooks(() => clock);

    try {
      const hookA = makeHook(false);
      const hookB = makeHook(false);
      const hookC = makeHook(true);
      const hookD = makeHook(true);

      // 3.0s: Hook A's SessionStart prewarm times out and caches completion time (3.0s),
      // then waits for stdin without writing the backoff file yet.
      const preA = hookA.resolve();
      assert.strictEqual(preA.skipReason, "snapshot-failed");
      assert.strictEqual(hookA.spawns(), 1);
      assert.strictEqual(pc.readSnapshotBackoff(3000, { nowMs: clock }), null, "no-arg prewarm has not written backoff yet");

      // 6.5s: Hook B (another process) times out and writes backoff until 11.5s.
      clock = base + 6500;
      const resB = hookB.resolve({
        namespace: "claude-code", sessionId: "interleave-b", cacheCwd: CWD, lifecycle: "event", cacheable: true,
      });
      assert.strictEqual(resB.skipReason, "snapshot-failed");
      assert.strictEqual(hookB.spawns(), 1);
      const afterB = pc.readSnapshotBackoff(3000, { nowMs: clock + 10 });
      assert.ok(afterB);
      assert.strictEqual(afterB.failedAtMs, base + 6500);
      assert.strictEqual(afterB.expiresAtMs, base + 11500);

      // 7.4s: Hook A finally receives stdin and runs startLifecycle with its 3.0s cached failure.
      clock = base + 7400;
      const resA = hookA.resolve({
        namespace: "claude-code", sessionId: "interleave-a", cacheCwd: CWD, lifecycle: "start", cacheable: true,
      });
      assert.strictEqual(resA.skipReason, "snapshot-failed");
      assert.strictEqual(hookA.spawns(), 1, "start reuses prewarmed snapshot");
      const afterA = pc.readSnapshotBackoff(3000, { nowMs: clock + 10 });
      assert.ok(afterA);
      assert.strictEqual(afterA.failedAtMs, base + 6500, "late A must not rewind B's failedAtMs");
      assert.strictEqual(afterA.expiresAtMs, base + 11500, "deadline must remain 11.5s, not rewind to 8.0s");

      // 8.05s: Hook C arrives past A's 8.0s window but within B's 11.5s window -> suppressed.
      clock = base + 8050;
      const resC = hookC.resolve({
        namespace: "claude-code", sessionId: "interleave-c", cacheCwd: CWD, lifecycle: "event", cacheable: true,
      });
      assert.strictEqual(hookC.spawns(), 0, "C must not spawn PowerShell at 8.05s");
      assert.strictEqual(resC.attempted, false);
      assert.strictEqual(resC.skipReason, "snapshot-backoff");
      assert.strictEqual(resC.stablePid, null);

      // 11.5s: Expiry boundary -> Hook D resumes normal snapshot.
      clock = base + 11500;
      const resD = hookD.resolve({
        namespace: "claude-code", sessionId: "interleave-d", cacheCwd: CWD, lifecycle: "event", cacheable: true,
      });
      assert.strictEqual(hookD.spawns(), 1);
      assert.strictEqual(resD.snapshotOk, true);
    } finally {
      cleanup();
    }
  });

  it("PR #1442 follow-up: a late prewarmed success preserves a newer failure and suppresses the next hook", () => {
    const base = 1_700_000_210_000;
    let clock = base + 3000;
    const { makeHook, cleanup } = makeInterleavedHooks(() => clock);
    try {
      const hookA = makeHook(true);
      const hookB = makeHook(false);
      const hookC = makeHook(true);

      assert.strictEqual(hookA.resolve().snapshotOk, true);
      assert.strictEqual(hookA.spawns(), 1);

      clock = base + 6500;
      const resB = hookB.resolve({
        namespace: "claude-code", sessionId: "late-success-b", cacheCwd: CWD, lifecycle: "event", cacheable: true,
      });
      assert.strictEqual(resB.skipReason, "snapshot-failed");
      const afterB = pc.readSnapshotBackoff(3000, { nowMs: clock });
      assert.strictEqual(afterB.failedAtMs, base + 6500);
      assert.strictEqual(afterB.expiresAtMs, base + 11500);

      clock = base + 7400;
      const resA = hookA.resolve({
        namespace: "claude-code", sessionId: "late-success-a", cacheCwd: CWD, lifecycle: "start", cacheable: true,
      });
      assert.strictEqual(resA.snapshotOk, true);
      assert.strictEqual(hookA.spawns(), 1, "start reuses the successful prewarm");
      assert.deepStrictEqual(pc.readSnapshotBackoff(3000, { nowMs: clock }), afterB);

      clock = base + 8050;
      const resC = hookC.resolve({
        namespace: "claude-code", sessionId: "late-success-c", cacheCwd: CWD, lifecycle: "event", cacheable: true,
      });
      assert.strictEqual(resC.skipReason, "snapshot-backoff");
      assert.strictEqual(resC.attempted, false);
      assert.strictEqual(hookC.spawns(), 0);
    } finally {
      cleanup();
    }
  });

  it("PR #1442 follow-up: timestamps a successful snapshot before walking its process chain", () => {
    const base = 1_700_000_220_000;
    let clock = base + 3000;
    const { makeHook, cleanup } = makeInterleavedHooks(() => clock);
    try {
      const hookB = makeHook(false);
      let resB;
      let afterB;
      const hookA = makeHook(true, () => {
        // A has already collected its snapshot. B fails while A is walking it.
        clock = base + 5000;
        resB = hookB.resolve({
          namespace: "claude-code", sessionId: "snapshot-time-b", cacheCwd: CWD, lifecycle: "event", cacheable: true,
        });
        afterB = pc.readSnapshotBackoff(3000, { nowMs: clock });
        clock = base + 7000;
      });

      const resA = hookA.resolve({
        namespace: "claude-code", sessionId: "snapshot-time-a", cacheCwd: CWD, lifecycle: "start", cacheable: true,
      });
      assert.strictEqual(resA.snapshotOk, true);
      assert.strictEqual(resB.skipReason, "snapshot-failed");
      assert.strictEqual(afterB.failedAtMs, base + 5000);
      assert.strictEqual(afterB.expiresAtMs, base + 10000);
      assert.deepStrictEqual(pc.readSnapshotBackoff(3000, { nowMs: clock }), afterB);
    } finally {
      cleanup();
    }
  });
});
