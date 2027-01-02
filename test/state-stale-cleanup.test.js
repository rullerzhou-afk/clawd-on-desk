"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const {
  SESSION_STALE_MS,
  WORKING_STALE_MS,
  DETACHED_IDLE_STALE_MS,
  CODEX_LOCAL_WORKING_STALE_FLOOR_MS,
  isWorkingLikeState,
  isLocalCodexWorkingLikeSession,
  isLocalQueueableCodexCliIdleSession,
  isLocalZcodeDesktopIdleSession,
  isLocalTraeDesktopIdleSession,
  isLocalWorkBuddyDesktopIdleSession,
  isLocalClaudeDesktopIdleSession,
  isLocalQoderDesktopIdleSession,
  isLocalCodeBuddyIdeSession,
  isLocalAntigravityIdleWithoutAgentPid,
  getStaleSessionDecision,
} = require("../src/state-stale-cleanup");

function session(overrides = {}) {
  return {
    state: "idle",
    updatedAt: 1000000,
    pidReachable: true,
    sourcePid: null,
    agentPid: null,
    ...overrides,
  };
}

function desktopSession(overrides = {}) {
  return session({
    agentId: "codex",
    codexOriginator: "codex_work_desktop",
    agentPid: 10,
    sourcePid: 10,
    ...overrides,
  });
}

function queueableCliSession(overrides = {}) {
  return session({
    agentId: "codex",
    codexOriginator: "codex-tui",
    pidReachable: false,
    transcriptPath: process.platform === "win32"
      ? "C:\\Users\\tester\\.codex\\sessions\\2026\\09\\15\\rollout-test.jsonl"
      : "/home/tester/.codex/sessions/2026/09/15/rollout-test.jsonl",
    ...overrides,
  });
}

function zcodeDesktopSession(overrides = {}) {
  return session({
    agentId: "zcode",
    agentPid: 30,
    sourcePid: 31,
    ...overrides,
  });
}

function traeDesktopSession(overrides = {}) {
  return session({
    agentId: "traecode",
    agentPid: 40,
    sourcePid: 41,
    ...overrides,
  });
}

function workbuddyDesktopSession(overrides = {}) {
  return session({
    agentId: "workbuddy",
    agentPid: 50,
    sourcePid: 51,
    ...overrides,
  });
}

function qoderDesktopSession(overrides = {}) {
  return session({
    agentId: "qoder",
    agentPid: 60,
    sourcePid: 61,
    ...overrides,
  });
}

function codebuddyIdeSession(overrides = {}) {
  return session({
    agentId: "codebuddy",
    codebuddyClient: "CodeBuddyIDE",
    agentPid: 70,
    sourcePid: 71,
    ...overrides,
  });
}

function claudeDesktopSession(overrides = {}) {
  return session({
    agentId: "claude-code",
    claudeEntrypoint: "claude-desktop",
    agentPid: 60,
    sourcePid: 61,
    ...overrides,
  });
}

function antigravityDesktopSession(overrides = {}) {
  return session({
    agentId: "antigravity-cli",
    agentPid: null,
    sourcePid: 81,
    ...overrides,
  });
}

function decision(target, overrides = {}) {
  const calls = [];
  const alivePids = overrides.alivePids || new Set();
  const result = getStaleSessionDecision(target, {
    now: overrides.now || 1000000,
    isProcessAlive(pid) {
      calls.push(pid);
      return alivePids.has(pid);
    },
    deriveSessionBadge: overrides.deriveSessionBadge || (() => "idle"),
    shouldAutoClearDetachedSession: overrides.shouldAutoClearDetachedSession || (() => false),
    staleConfig: overrides.staleConfig,
    hasPendingClaudeInteraction: overrides.hasPendingClaudeInteraction,
    hasReplyableCompletionMapping: overrides.hasReplyableCompletionMapping,
    isQoderDesktopSession: overrides.isQoderDesktopSession,
  });
  return { result, calls };
}

describe("state stale cleanup decisions", () => {
  it("deletes immediately when a reachable agent pid is dead before badge checks", () => {
    let badgeCalls = 0;
    const { result, calls } = decision(session({ agentPid: 10, sourcePid: 20 }), {
      alivePids: new Set([20]),
      deriveSessionBadge: () => { badgeCalls += 1; return "done"; },
      shouldAutoClearDetachedSession: () => true,
    });

    assert.deepStrictEqual(result, { action: "delete", reason: "agent-exit" });
    assert.deepStrictEqual(calls, [10]);
    assert.strictEqual(badgeCalls, 0);
  });

  it("marks a detached ended session for HUD refresh before fast deletion threshold", () => {
    const { result, calls } = decision(session({
      updatedAt: 1000000 - DETACHED_IDLE_STALE_MS + 1,
      sourcePid: 20,
    }), {
      shouldAutoClearDetachedSession: (target, badge) => {
        assert.strictEqual(badge, "done");
        return true;
      },
      deriveSessionBadge: () => "done",
    });

    assert.deepStrictEqual(result, { action: null, snapshotRefreshNeeded: true });
    assert.deepStrictEqual(calls, []);
  });

  it("deletes a detached ended session after the fast deletion threshold", () => {
    const { result } = decision(session({
      updatedAt: 1000000 - DETACHED_IDLE_STALE_MS - 1,
      sourcePid: 20,
    }), {
      deriveSessionBadge: () => "interrupted",
      shouldAutoClearDetachedSession: () => true,
    });

    assert.deepStrictEqual(result, { action: "delete", reason: "detached-ended", badge: "interrupted" });
  });

  it("handles full stale timeout source and reachability branches", () => {
    assert.deepStrictEqual(decision(session({
      updatedAt: 1000000 - SESSION_STALE_MS - 1,
      sourcePid: 20,
    })).result, { action: "delete", reason: "source-exit" });

    assert.deepStrictEqual(decision(session({
      state: "working",
      updatedAt: 1000000 - SESSION_STALE_MS - 1,
      sourcePid: 20,
    }), {
      alivePids: new Set([20]),
    }).result, { action: "idle", reason: "working-timeout", updateTimestamp: true });

    assert.deepStrictEqual(decision(session({
      updatedAt: 1000000 - SESSION_STALE_MS - 1,
      pidReachable: false,
    })).result, { action: "delete", reason: "unreachable" });

    assert.deepStrictEqual(decision(session({
      updatedAt: 1000000 - SESSION_STALE_MS - 1,
      pidReachable: true,
      sourcePid: null,
    })).result, { action: "delete", reason: "no-source" });
  });

  it("does not change DSH idle cleanup when the desktop carrier is present", () => {
    const base = {
      agentId: "deepseek-harness",
      agentPid: 50,
      sourcePid: null,
      updatedAt: 1000000 - SESSION_STALE_MS - 1,
    };
    const alivePids = new Set([50]);
    const carrier = decision(session({ ...base, dshCarrier: "desktop" }), { alivePids });
    const plain = decision(session(base), { alivePids });

    // The carrier is a focus hint only: it adds no source pid and must not
    // change liveness or idle retention for the session.
    assert.deepStrictEqual(carrier.result, plain.result);
    assert.deepStrictEqual(carrier.result, { action: "delete", reason: "no-source" });
  });

  it("handles working stale timeout source exit and idle downgrade", () => {
    assert.deepStrictEqual(decision(session({ agentId: "claude-code",
      state: "executing", updatedAt: 1000000 - WORKING_STALE_MS - 1,
    })).result, { action: "idle", reason: "working-timeout", updateTimestamp: true });
    assert.deepStrictEqual(decision(session({
      state: "working",
      updatedAt: 1000000 - WORKING_STALE_MS - 1,
      sourcePid: 20,
    })).result, { action: "delete", reason: "working-source-exit" });

    assert.deepStrictEqual(decision(session({
      state: "thinking",
      updatedAt: 1000000 - WORKING_STALE_MS - 1,
      sourcePid: null,
    })).result, { action: "idle", reason: "working-timeout", updateTimestamp: true });

    assert.deepStrictEqual(decision(session({
      state: "idle",
      updatedAt: 1000000 - WORKING_STALE_MS - 1,
      sourcePid: null,
    })).result, { action: null });
  });

  it("idles an expired working session when its agent is alive even if the wrapper source is dead", () => {
    const now = 2_000_000;
    const { result, calls } = decision(session({
      state: "working",
      agentId: "claude-code",
      agentPid: 10,
      sourcePid: 20,
      updatedAt: now - WORKING_STALE_MS - 1,
    }), {
      now,
      alivePids: new Set([10]),
    });

    assert.deepStrictEqual(result, { action: "idle", reason: "working-timeout", updateTimestamp: true });
    assert.deepStrictEqual(calls, [10], "dead per-event wrapper must not be probed once the agent is live");
  });

  it("keeps an expired idle session when its agent is alive even if the wrapper source is dead", () => {
    const now = 2_000_000;
    const { result, calls } = decision(session({
      state: "idle",
      agentId: "claude-code",
      agentPid: 10,
      sourcePid: 20,
      updatedAt: now - SESSION_STALE_MS - 1,
    }), {
      now,
      alivePids: new Set([10]),
    });

    assert.deepStrictEqual(result, { action: null });
    assert.deepStrictEqual(calls, [10], "dead per-event wrapper must not be probed once the agent is live");
  });

  it("preserves source-death fallback when no reliable agent pid exists", () => {
    const now = 2_000_000;
    const { result, calls } = decision(session({
      state: "working",
      agentPid: null,
      sourcePid: 20,
      updatedAt: now - WORKING_STALE_MS - 1,
    }), { now });

    assert.deepStrictEqual(result, { action: "delete", reason: "working-source-exit" });
    assert.deepStrictEqual(calls, [20]);
  });

  it("caches process liveness within one stale decision", () => {
    const now = 2_000_000;
    const { result, calls } = decision(session({
      state: "idle",
      agentPid: 10,
      sourcePid: 10,
      updatedAt: now - SESSION_STALE_MS - 1,
    }), {
      now,
      alivePids: new Set([10]),
    });

    assert.deepStrictEqual(result, { action: null });
    assert.deepStrictEqual(calls, [10]);
  });

  it("keeps an actively reporting working session whose source process already exited", () => {
    // Several agents launch each hook through a throwaway shell (on Windows
    // Claude Code uses a per-event pwsh wrapper), so the source_pid that ships
    // with an event is dead again within the second. Source liveness only means
    // something once the turn has actually gone quiet for the working window.
    const now = 2_000_000;
    assert.deepStrictEqual(decision(session({
      state: "working",
      agentId: "claude-code",
      agentPid: 10,
      sourcePid: 20,
      updatedAt: now - 1_000,
    }), {
      now,
      alivePids: new Set([10]),
    }).result, { action: null });
  });

  it("does not probe the source before or at a positive working-window boundary", () => {
    const now = 2_000_000;
    for (const state of ["working", "thinking", "juggling"]) {
      for (const age of [1_000, WORKING_STALE_MS]) {
        for (const agentPid of [null, 10]) {
          const { result, calls } = decision(session({
            state, agentId: "claude-code", agentPid, sourcePid: 20,
            updatedAt: now - age,
          }), { now, alivePids: new Set([10]) });
          assert.deepStrictEqual(result, { action: null });
          assert.deepStrictEqual(calls, agentPid ? [10] : []);
        }
      }
    }
  });

  it("keeps working-like state set explicit", () => {
    assert.strictEqual(isWorkingLikeState("working"), true);
    assert.strictEqual(isWorkingLikeState("thinking"), true);
    assert.strictEqual(isWorkingLikeState("juggling"), true);
    assert.strictEqual(isWorkingLikeState("idle"), false);
    assert.strictEqual(isLocalCodexWorkingLikeSession(session({
      state: "working",
      agentId: "codex",
    })), true);
    assert.strictEqual(isLocalCodexWorkingLikeSession(session({
      state: "working",
      agentId: "codex",
      host: "ssh:example.com",
    })), false);
  });

  it("falls back to module defaults when no staleConfig provided", () => {
    // Regression: passing no staleConfig must behave identically to before.
    const { result } = decision(session({
      updatedAt: 1000000 - SESSION_STALE_MS - 1,
      pidReachable: false,
    }));
    assert.deepStrictEqual(result, { action: "delete", reason: "unreachable" });
  });

  it("honors a configured sessionStaleMs cutoff", () => {
    const { result } = decision(session({
      updatedAt: 1000000 - 65_000,
      pidReachable: false,
    }), {
      staleConfig: { sessionStaleMs: 60_000 },
    });
    assert.deepStrictEqual(result, { action: "delete", reason: "unreachable" });
  });

  it("keeps an idle Codex Desktop thread before its configured timeout", () => {
    const { result } = decision(desktopSession({
      updatedAt: 1000000 - 59_999,
    }), {
      alivePids: new Set([10]),
      staleConfig: { sessionStaleMs: 60_000 },
    });

    assert.deepStrictEqual(result, { action: null });
  });

  it("deletes an idle Codex Desktop thread after timeout even while its shared pid is alive", () => {
    const { result, calls } = decision(desktopSession({
      updatedAt: 1000000 - 60_001,
    }), {
      alivePids: new Set([10]),
      staleConfig: { sessionStaleMs: 60_000 },
    });

    assert.deepStrictEqual(result, { action: "delete", reason: "codex-desktop-idle-timeout" });
    assert.deepStrictEqual(calls, [10]);
  });

  it("keeps an expired-age Codex Desktop thread while a completion reply mapping is valid", () => {
    const target = desktopSession({
      updatedAt: 1000000 - 60_001,
    });
    const checked = [];
    const { result } = decision(target, {
      alivePids: new Set([10]),
      staleConfig: { sessionStaleMs: 60_000 },
      hasReplyableCompletionMapping: (value) => {
        checked.push(value);
        return true;
      },
    });

    assert.deepStrictEqual(result, { action: null });
    assert.deepStrictEqual(checked, [target]);
  });

  it("deletes an expired-age Codex Desktop thread after its completion mapping expires", () => {
    const { result } = decision(desktopSession({
      updatedAt: 1000000 - 60_001,
    }), {
      alivePids: new Set([10]),
      staleConfig: { sessionStaleMs: 60_000 },
      hasReplyableCompletionMapping: () => false,
    });

    assert.deepStrictEqual(result, { action: "delete", reason: "codex-desktop-idle-timeout" });
  });

  it("retains a PID-less queueable Codex CLI session while its completion mapping is valid", () => {
    const target = queueableCliSession({ updatedAt: 1000000 - 60_001 });
    assert.strictEqual(isLocalQueueableCodexCliIdleSession(target), true);
    const checked = [];
    const { result } = decision(target, {
      staleConfig: { sessionStaleMs: 60_000 },
      hasReplyableCompletionMapping: (value) => {
        checked.push(value);
        return true;
      },
    });

    assert.deepStrictEqual(result, { action: null });
    assert.deepStrictEqual(checked, [target]);
  });

  it("retires a PID-less Codex CLI session when its mapping or store provenance is absent", () => {
    const options = {
      staleConfig: { sessionStaleMs: 60_000 },
      hasReplyableCompletionMapping: () => false,
    };
    assert.deepStrictEqual(
      decision(queueableCliSession({ updatedAt: 1000000 - 60_001 }), options).result,
      { action: "delete", reason: "unreachable" },
    );
    assert.deepStrictEqual(
      decision(queueableCliSession({
        updatedAt: 1000000 - 60_001,
        transcriptPath: null,
      }), {
        ...options,
        hasReplyableCompletionMapping: () => true,
      }).result,
      { action: "delete", reason: "unreachable" },
    );
  });

  it("keeps idle Codex Desktop threads forever when sessionStaleMs=0", () => {
    const { result } = decision(desktopSession({
      updatedAt: 1000000 - 24 * 60 * 60 * 1000,
    }), {
      alivePids: new Set([10]),
      staleConfig: { sessionStaleMs: 0 },
    });

    assert.deepStrictEqual(result, { action: null });
  });

  it("restarts the Codex Desktop idle timeout from ackedAt", () => {
    const { result } = decision(desktopSession({
      updatedAt: 1000000 - 120_000,
      ackedAt: 1000000 - 30_000,
    }), {
      alivePids: new Set([10]),
      staleConfig: { sessionStaleMs: 60_000 },
    });

    assert.deepStrictEqual(result, { action: null });
  });

  it("does not apply the Desktop idle timeout to guardian, remote, or unknown Codex sessions", () => {
    const staleConfig = { sessionStaleMs: 60_000 };
    const alivePids = new Set([10]);
    const updatedAt = 1000000 - 60_001;
    const cases = [
      desktopSession({ headless: true, updatedAt }),
      desktopSession({ host: "remote-box", updatedAt }),
      desktopSession({ codexOriginator: "codex_exec", updatedAt }),
      desktopSession({ codexOriginator: null, updatedAt }),
    ];

    for (const target of cases) {
      assert.deepStrictEqual(decision(target, { alivePids, staleConfig }).result, { action: null });
    }
  });

  it("deletes an idle local ZCode conversation after timeout even while shared pids are alive", () => {
    const { result, calls } = decision(zcodeDesktopSession({
      updatedAt: 1000000 - 60_001,
    }), {
      alivePids: new Set([30, 31]),
      staleConfig: { sessionStaleMs: 60_000 },
    });

    assert.strictEqual(isLocalZcodeDesktopIdleSession(zcodeDesktopSession()), true);
    assert.deepStrictEqual(result, { action: "delete", reason: "zcode-desktop-idle-timeout" });
    assert.deepStrictEqual(calls, [30]);
  });

  it("keeps ZCode conversations before the cutoff or when the cutoff is disabled", () => {
    const alivePids = new Set([30, 31]);
    assert.deepStrictEqual(decision(zcodeDesktopSession({
      updatedAt: 1000000 - 59_999,
    }), {
      alivePids,
      staleConfig: { sessionStaleMs: 60_000 },
    }).result, { action: null });
    assert.deepStrictEqual(decision(zcodeDesktopSession({
      updatedAt: 1000000 - 24 * 60 * 60 * 1000,
    }), {
      alivePids,
      staleConfig: { sessionStaleMs: 0 },
    }).result, { action: null });
  });

  it("does not apply the ZCode idle timeout to remote, headless, or working sessions", () => {
    const updatedAt = 1000000 - 60_001;
    const alivePids = new Set([30, 31]);
    const staleConfig = { sessionStaleMs: 60_000 };
    const cases = [
      zcodeDesktopSession({ host: "remote-box", updatedAt }),
      zcodeDesktopSession({ headless: true, updatedAt }),
      zcodeDesktopSession({ state: "working", updatedAt }),
    ];
    for (const target of cases) {
      const result = decision(target, { alivePids, staleConfig }).result;
      assert.notStrictEqual(result.reason, "zcode-desktop-idle-timeout");
    }
  });

  it("deletes an idle local TraeCode conversation after timeout even while the IDE pid is alive", () => {
    const { result, calls } = decision(traeDesktopSession({
      updatedAt: 1000000 - 60_001,
    }), {
      alivePids: new Set([40, 41]),
      staleConfig: { sessionStaleMs: 60_000 },
    });

    assert.strictEqual(isLocalTraeDesktopIdleSession(traeDesktopSession()), true);
    assert.deepStrictEqual(result, { action: "delete", reason: "traecode-desktop-idle-timeout" });
    assert.deepStrictEqual(calls, [40]);
  });

  it("keeps TraeCode conversations before the cutoff or when the cutoff is disabled", () => {
    const alivePids = new Set([40, 41]);
    assert.deepStrictEqual(decision(traeDesktopSession({
      updatedAt: 1000000 - 59_999,
    }), {
      alivePids,
      staleConfig: { sessionStaleMs: 60_000 },
    }).result, { action: null });
    assert.deepStrictEqual(decision(traeDesktopSession({
      updatedAt: 1000000 - 24 * 60 * 60 * 1000,
    }), {
      alivePids,
      staleConfig: { sessionStaleMs: 0 },
    }).result, { action: null });
  });

  it("does not apply the TraeCode idle timeout to remote, headless, or working sessions", () => {
    const updatedAt = 1000000 - 60_001;
    const alivePids = new Set([40, 41]);
    const staleConfig = { sessionStaleMs: 60_000 };
    const cases = [
      traeDesktopSession({ host: "remote-box", updatedAt }),
      traeDesktopSession({ headless: true, updatedAt }),
      traeDesktopSession({ state: "working", updatedAt }),
      // Not traecode — e.g. claude-code idling in the same directory.
      session({ agentId: "claude-code", agentPid: 40, sourcePid: 41, updatedAt }),
    ];
    for (const target of cases) {
      const result = decision(target, { alivePids, staleConfig }).result;
      assert.notStrictEqual(result.reason, "traecode-desktop-idle-timeout");
    }
  });

  it("issue #655: deletes an idle local WorkBuddy conversation after timeout even while the main process is alive", () => {
    const { result, calls } = decision(workbuddyDesktopSession({
      updatedAt: 1000000 - 60_001,
    }), {
      alivePids: new Set([50, 51]),
      staleConfig: { sessionStaleMs: 60_000 },
    });

    assert.strictEqual(isLocalWorkBuddyDesktopIdleSession(workbuddyDesktopSession()), true);
    assert.deepStrictEqual(result, { action: "delete", reason: "workbuddy-desktop-idle-timeout" });
    assert.deepStrictEqual(calls, [50]);
  });

  it("issue #655: keeps WorkBuddy conversations before the cutoff or when the cutoff is disabled", () => {
    const alivePids = new Set([50, 51]);
    assert.deepStrictEqual(decision(workbuddyDesktopSession({
      updatedAt: 1000000 - 59_999,
    }), {
      alivePids,
      staleConfig: { sessionStaleMs: 60_000 },
    }).result, { action: null });
    assert.deepStrictEqual(decision(workbuddyDesktopSession({
      updatedAt: 1000000 - 24 * 60 * 60 * 1000,
    }), {
      alivePids,
      staleConfig: { sessionStaleMs: 0 },
    }).result, { action: null });
  });

  it("issue #655: does not apply the WorkBuddy idle timeout to remote, headless, or working sessions", () => {
    const updatedAt = 1000000 - 60_001;
    const alivePids = new Set([50, 51]);
    const staleConfig = { sessionStaleMs: 60_000 };
    const cases = [
      workbuddyDesktopSession({ host: "remote-box", updatedAt }),
      workbuddyDesktopSession({ headless: true, updatedAt }),
      workbuddyDesktopSession({ state: "working", updatedAt }),
    ];
    for (const target of cases) {
      const result = decision(target, { alivePids, staleConfig }).result;
      assert.notStrictEqual(result.reason, "workbuddy-desktop-idle-timeout");
    }

    // A different agent idling in the same directory keeps its generic live-
    // agent idle retention.
    assert.deepStrictEqual(
      decision(session({ agentId: "claude-code", agentPid: 50, sourcePid: 51, updatedAt }), {
        alivePids,
        staleConfig,
      }).result,
      { action: null },
    );
  });

  it("issue #655: applies the WorkBuddy idle timeout when agent_pid and source_pid are the same main process", () => {
    const updatedAt = 1000000 - 60_001;
    const target = workbuddyDesktopSession({ agentPid: 50, sourcePid: 50, updatedAt });
    const staleConfig = { sessionStaleMs: 60_000 };

    assert.deepStrictEqual(
      decision(target, { alivePids: new Set([50]), staleConfig }).result,
      { action: "delete", reason: "workbuddy-desktop-idle-timeout" },
      "a live main-process pid cannot keep a finished conversation forever",
    );
    assert.deepStrictEqual(
      decision(target, { alivePids: new Set(), staleConfig }).result,
      { action: "delete", reason: "agent-exit" },
      "the same pid dying is agent-exit, checked first",
    );
  });

  it("issue #655: still deletes a WorkBuddy session by agent-exit before any idle timeout", () => {
    const { result } = decision(workbuddyDesktopSession({
      updatedAt: 1000000 - 60_001,
    }), {
      alivePids: new Set([51]),
      staleConfig: { sessionStaleMs: 60_000 },
    });

    assert.deepStrictEqual(result, { action: "delete", reason: "agent-exit" });
  });

  it("issue #1365: deletes an idle Claude desktop session after timeout even while its process is alive", () => {
    const { result, calls } = decision(claudeDesktopSession({
      updatedAt: 1000000 - 60_001,
    }), {
      alivePids: new Set([60, 61]),
      staleConfig: { sessionStaleMs: 60_000 },
    });

    assert.strictEqual(isLocalClaudeDesktopIdleSession(claudeDesktopSession()), true);
    assert.deepStrictEqual(result, { action: "delete", reason: "claude-desktop-idle-timeout" });
    assert.deepStrictEqual(calls, [60]);
  });

  it("issue #1365: keeps Claude desktop sessions before the cutoff or when the cutoff is disabled", () => {
    const alivePids = new Set([60, 61]);
    assert.deepStrictEqual(decision(claudeDesktopSession({
      updatedAt: 1000000 - 59_999,
    }), {
      alivePids,
      staleConfig: { sessionStaleMs: 60_000 },
    }).result, { action: null });
    assert.deepStrictEqual(decision(claudeDesktopSession({
      updatedAt: 1000000 - 24 * 60 * 60 * 1000,
    }), {
      alivePids,
      staleConfig: { sessionStaleMs: 0 },
    }).result, { action: null });
  });

  it("issue #1365: keeps a Claude desktop session right at the idle cutoff", () => {
    const { result } = decision(claudeDesktopSession({
      updatedAt: 1000000 - 60_000,
    }), {
      alivePids: new Set([60, 61]),
      staleConfig: { sessionStaleMs: 60_000 },
    });

    assert.deepStrictEqual(result, { action: null });
  });

  it("issue #1365: only an exact claude-desktop entrypoint opts into the idle timeout", () => {
    const updatedAt = 1000000 - 60_001;
    const alivePids = new Set([60, 61]);
    const staleConfig = { sessionStaleMs: 60_000 };
    for (const extra of [
      { claudeEntrypoint: "cli" },
      { claudeEntrypoint: null },
      { claudeEntrypoint: undefined },
    ]) {
      const result = decision(claudeDesktopSession({ updatedAt, ...extra }), { alivePids, staleConfig }).result;
      assert.notStrictEqual(result.reason, "claude-desktop-idle-timeout", JSON.stringify(extra));
      assert.deepStrictEqual(result, { action: null });
    }
  });

  it("issue #1365: does not apply the Claude desktop idle timeout to remote, headless, or WSL sessions", () => {
    const updatedAt = 1000000 - 60_001;
    const alivePids = new Set([60, 61]);
    const staleConfig = { sessionStaleMs: 60_000 };
    const cases = [
      claudeDesktopSession({ host: "remote-box", updatedAt }),
      claudeDesktopSession({ headless: true, updatedAt }),
      claudeDesktopSession({ wslDistro: "Ubuntu", updatedAt }),
    ];
    for (const target of cases) {
      const result = decision(target, { alivePids, staleConfig }).result;
      assert.notStrictEqual(result.reason, "claude-desktop-idle-timeout");
    }
  });

  it("issue #1365: holds an expired Claude desktop session while an interaction is pending", () => {
    const { result } = decision(claudeDesktopSession({
      updatedAt: 1000000 - 60_001,
    }), {
      alivePids: new Set([60, 61]),
      staleConfig: { sessionStaleMs: 60_000 },
      hasPendingClaudeInteraction: true,
    });

    assert.deepStrictEqual(result, { action: null });
  });

  it("issue #1365: holds an expired Claude desktop session while its completion can still be replied to", () => {
    const target = claudeDesktopSession({
      updatedAt: 1000000 - 60_001,
    });
    const checked = [];
    const { result } = decision(target, {
      alivePids: new Set([60, 61]),
      staleConfig: { sessionStaleMs: 60_000 },
      hasReplyableCompletionMapping: (value) => {
        checked.push(value);
        return true;
      },
    });

    assert.deepStrictEqual(result, { action: null });
    assert.deepStrictEqual(checked, [target]);
  });

  it("issue #1365: agent-exit and working-timeout still win over the Claude desktop idle timeout", () => {
    const staleConfig = { sessionStaleMs: 60_000 };
    assert.deepStrictEqual(decision(claudeDesktopSession({
      updatedAt: 1000000 - 60_001,
    }), {
      alivePids: new Set([61]),
      staleConfig,
    }).result, { action: "delete", reason: "agent-exit" });

    assert.deepStrictEqual(decision(claudeDesktopSession({
      state: "working",
      updatedAt: 1000000 - 310_000,
    }), {
      alivePids: new Set([60, 61]),
      staleConfig,
    }).result, { action: "idle", reason: "working-timeout", updateTimestamp: true });
  });

  for (const [label, isQoderDesktopSession] of [
    ["the desktop check is absent", undefined],
    ["the desktop check returns false", () => false],
    ["the desktop check throws", () => { throw new Error("desktop evidence unavailable"); }],
  ]) {
    it(`PR #1419: keeps an idle Qoder session with live PIDs when ${label}`, () => {
      const target = qoderDesktopSession({ updatedAt: 1000000 - 60_001 });
      const { result } = decision(target, {
        alivePids: new Set([60, 61]),
        staleConfig: { sessionStaleMs: 60_000 },
        isQoderDesktopSession,
      });
      assert.deepStrictEqual(result, { action: null });
    });
  }

  it("PR #1419: deletes a confirmed idle Qoder Desktop session after timeout with live PIDs", () => {
    const target = qoderDesktopSession({ updatedAt: 1000000 - 60_001 });
    const result = decision(target, {
      alivePids: new Set([60, 61]),
      staleConfig: { sessionStaleMs: 60_000 },
      isQoderDesktopSession: () => true,
    }).result;

    assert.strictEqual(isLocalQoderDesktopIdleSession(qoderDesktopSession()), true);
    assert.deepStrictEqual(result, { action: "delete", reason: "qoder-desktop-idle-timeout" });
  });

  it("PR #1419: keeps confirmed Qoder Desktop sessions before the cutoff or with it disabled", () => {
    const alivePids = new Set([60, 61]);
    const isQoderDesktopSession = () => true;
    assert.deepStrictEqual(decision(qoderDesktopSession({
      updatedAt: 1000000 - 59_999,
    }), {
      alivePids,
      staleConfig: { sessionStaleMs: 60_000 },
      isQoderDesktopSession,
    }).result, { action: null });
    assert.deepStrictEqual(decision(qoderDesktopSession({
      updatedAt: 1000000 - 24 * 60 * 60 * 1000,
    }), {
      alivePids,
      staleConfig: { sessionStaleMs: 0 },
      isQoderDesktopSession,
    }).result, { action: null });
  });

  it("PR #1419: excludes remote, WSL, headless, and working sessions from the Qoder Desktop idle timeout", () => {
    const updatedAt = 1000000 - 60_001;
    const alivePids = new Set([60, 61]);
    const staleConfig = { sessionStaleMs: 60_000 };
    for (const overrides of [
      { host: "remote-box" },
      { headless: true },
      { state: "working" },
      { wslDistro: "Ubuntu" },
      { platform: "wsl" },
      { platform: " WSL " },
      { profileId: "remote-profile" },
    ]) {
      const target = qoderDesktopSession({ ...overrides, updatedAt });
      const { result } = decision(target, { alivePids, staleConfig, isQoderDesktopSession: () => true });
      assert.notStrictEqual(result.reason, "qoder-desktop-idle-timeout", JSON.stringify(overrides));
    }
  });

  it("deletes an idle local Antigravity session without agentPid after timeout while its host sourcePid is alive", () => {
    const target = antigravityDesktopSession({ updatedAt: 1000000 - 60_001 });
    const { result, calls } = decision(target, {
      alivePids: new Set([81]),
      staleConfig: { sessionStaleMs: 60_000 },
    });

    assert.strictEqual(isLocalAntigravityIdleWithoutAgentPid(target), true);
    assert.deepStrictEqual(result, { action: "delete", reason: "antigravity-idle-timeout" });
    assert.deepStrictEqual(calls, [81]);
  });

  it("keeps Antigravity sessions without agentPid before, at, or without the idle cutoff", () => {
    const alivePids = new Set([81]);
    assert.deepStrictEqual(decision(antigravityDesktopSession({
      updatedAt: 1000000 - 59_999,
    }), {
      alivePids,
      staleConfig: { sessionStaleMs: 60_000 },
    }).result, { action: null });
    assert.deepStrictEqual(decision(antigravityDesktopSession({
      updatedAt: 1000000 - 60_000,
    }), {
      alivePids,
      staleConfig: { sessionStaleMs: 60_000 },
    }).result, { action: null });
    assert.deepStrictEqual(decision(antigravityDesktopSession({
      updatedAt: 1000000 - 24 * 60 * 60 * 1000,
    }), {
      alivePids,
      staleConfig: { sessionStaleMs: 0 },
    }).result, { action: null });
  });

  it("restarts the Antigravity idle timeout from ackedAt", () => {
    const { result } = decision(antigravityDesktopSession({
      updatedAt: 1000000 - 120_000,
      ackedAt: 1000000 - 30_000,
    }), {
      alivePids: new Set([81]),
      staleConfig: { sessionStaleMs: 60_000 },
    });

    assert.deepStrictEqual(result, { action: null });
  });

  it("holds an expired Antigravity session while its completion can still be replied to", () => {
    const target = antigravityDesktopSession({ updatedAt: 1000000 - 60_001 });
    const checked = [];
    assert.deepStrictEqual(decision(target, {
      alivePids: new Set([81]),
      staleConfig: { sessionStaleMs: 60_000 },
      hasReplyableCompletionMapping: (value) => {
        checked.push(value);
        return true;
      },
    }).result, { action: null });
    assert.deepStrictEqual(checked, [target]);

    assert.deepStrictEqual(decision(target, {
      alivePids: new Set([81]),
      staleConfig: { sessionStaleMs: 60_000 },
      hasReplyableCompletionMapping: () => false,
    }).result, { action: "delete", reason: "antigravity-idle-timeout" });
  });

  it("keeps terminal Antigravity CLI sessions with a live agentPid and retires them on agent-exit", () => {
    const target = antigravityDesktopSession({
      agentPid: 80,
      sourcePid: 81,
      updatedAt: 1000000 - 60_001,
    });
    assert.strictEqual(isLocalAntigravityIdleWithoutAgentPid(target), false);

    const live = decision(target, {
      alivePids: new Set([80, 81]),
      staleConfig: { sessionStaleMs: 60_000 },
    });
    assert.deepStrictEqual(live.result, { action: null });
    assert.deepStrictEqual(live.calls, [80]);

    const exited = decision(target, {
      alivePids: new Set([81]),
      staleConfig: { sessionStaleMs: 60_000 },
    });
    assert.deepStrictEqual(exited.result, { action: "delete", reason: "agent-exit" });
    assert.deepStrictEqual(exited.calls, [80]);
  });

  it("preserves source-exit, detached-ended, unreachable, and no-source reasons for Antigravity sessions", () => {
    const staleConfig = { sessionStaleMs: 60_000 };
    const updatedAt = 1000000 - 60_001;

    assert.deepStrictEqual(decision(antigravityDesktopSession({ updatedAt }), {
      alivePids: new Set(),
      staleConfig,
    }).result, { action: "delete", reason: "source-exit" });

    assert.deepStrictEqual(decision(antigravityDesktopSession({ updatedAt }), {
      alivePids: new Set(),
      staleConfig,
      deriveSessionBadge: () => "interrupted",
      shouldAutoClearDetachedSession: () => true,
    }).result, { action: "delete", reason: "detached-ended", badge: "interrupted" });

    assert.deepStrictEqual(decision(antigravityDesktopSession({ updatedAt, pidReachable: false }), {
      alivePids: new Set([81]),
      staleConfig,
    }).result, { action: "delete", reason: "unreachable" });

    assert.deepStrictEqual(decision(antigravityDesktopSession({ updatedAt, sourcePid: null }), {
      alivePids: new Set([81]),
      staleConfig,
    }).result, { action: "delete", reason: "no-source" });
  });

  it("excludes remote, WSL, headless, working, and other-agent sessions from the Antigravity idle timeout", () => {
    const updatedAt = 1000000 - 60_001;
    const alivePids = new Set([81]);
    const staleConfig = { sessionStaleMs: 60_000 };
    for (const overrides of [
      { host: "remote-box" },
      { profileId: "remote-profile" },
      { wslDistro: "Ubuntu" },
      { host: "wsl:Ubuntu" },
      { platform: "wsl" },
      { platform: " WSL " },
      { headless: true },
      { state: "working" },
      { state: "thinking" },
      { agentId: "claude-code" },
    ]) {
      const target = antigravityDesktopSession({ ...overrides, updatedAt });
      const { result } = decision(target, { alivePids, staleConfig });
      assert.notStrictEqual(result.reason, "antigravity-idle-timeout", JSON.stringify(overrides));
    }

    // Working Antigravity Desktop sessions still downgrade via working-timeout first.
    assert.deepStrictEqual(decision(antigravityDesktopSession({
      state: "working",
      updatedAt: 1000000 - WORKING_STALE_MS - 1,
    }), {
      alivePids,
      staleConfig,
    }).result, { action: "idle", reason: "working-timeout", updateTimestamp: true });
  });

  it("treats sessionStaleMs=0 as disabled — does not delete by age", () => {
    // 10h-old idle remote session, sessionStaleMs disabled -> stays alive.
    const { result } = decision(session({
      state: "idle",
      updatedAt: 1000000 - 10 * 60 * 60 * 1000,
      pidReachable: false,
    }), {
      staleConfig: { sessionStaleMs: 0 },
    });
    assert.deepStrictEqual(result, { action: null });
  });

  it("honors a configured workingStaleMs floor", () => {
    // Bump the working timeout up so a 5-min-old working session stays
    // working instead of getting downgraded to idle.
    const { result } = decision(session({
      state: "working",
      updatedAt: 1000000 - 5 * 60 * 1000,
      sourcePid: null,
    }), {
      staleConfig: { workingStaleMs: 600_000 },
    });
    assert.deepStrictEqual(result, { action: null });
  });

  it("keeps local Codex working through the default short stale windows", () => {
    const { result } = decision(desktopSession({
      state: "working",
      updatedAt: 1000000 - 11 * 60 * 1000,
    }), {
      alivePids: new Set([10]),
      staleConfig: { sessionStaleMs: 60_000, workingStaleMs: 60_000 },
    });
    assert.deepStrictEqual(result, { action: null });
  });

  it("uses the explicit local Codex timeout independently of idle retention", () => {
    const now = 2_000_000;
    const alivePids = new Set([10]);
    const target = desktopSession({
      state: "working",
      updatedAt: now - 30 * 60 * 1000,
    });

    const kept = decision(target, {
      now,
      alivePids,
      staleConfig: {
        sessionStaleMs: 10 * 60 * 1000,
        workingStaleMs: 5 * 60 * 1000,
        codexWorkingStaleMs: 60 * 60 * 1000,
      },
    }).result;
    assert.deepStrictEqual(kept, { action: null });

    const expired = decision(target, {
      now,
      alivePids,
      staleConfig: {
        sessionStaleMs: 10 * 60 * 1000,
        workingStaleMs: 5 * 60 * 1000,
        codexWorkingStaleMs: 20 * 60 * 1000,
      },
    }).result;
    assert.deepStrictEqual(expired, {
      action: "idle",
      reason: "working-timeout",
      updateTimestamp: true,
    });
  });

  it("allows local Codex silence expiry to be disabled without masking process death", () => {
    const now = 100 * 60 * 60 * 1000;
    const target = desktopSession({
      state: "thinking",
      updatedAt: 1,
    });
    const staleConfig = { codexWorkingStaleMs: 0 };

    assert.deepStrictEqual(decision(target, {
      now,
      alivePids: new Set([10]),
      staleConfig,
    }).result, { action: null });
    assert.deepStrictEqual(decision(target, {
      now,
      alivePids: new Set(),
      staleConfig,
    }).result, { action: "delete", reason: "agent-exit" });
  });

  it("keeps source-exit cleanup with Codex age expiry disabled and no agent pid", () => {
    const now = 100 * 60 * 60 * 1000;
    for (const state of ["working", "thinking", "juggling"]) {
      for (const updatedAt of [now - 1_000, 1]) {
        for (const codexOriginator of [null, "codex_work_desktop"]) {
          const { result, calls } = decision(session({
            state, agentId: "codex", codexOriginator,
            agentPid: null, sourcePid: 20, updatedAt,
          }), { now, staleConfig: { codexWorkingStaleMs: 0 } });
          assert.deepStrictEqual(result, { action: "delete", reason: "working-source-exit" });
          assert.deepStrictEqual(calls, [20]);
        }
      }
    }
  });

  it("does not age out live or unprobeable sources when Codex age expiry is disabled", () => {
    const now = 100 * 60 * 60 * 1000;
    const target = session({
      state: "working", agentId: "codex", agentPid: null, sourcePid: 20, updatedAt: 1,
    });
    const options = { now, staleConfig: { codexWorkingStaleMs: 0 } };
    const live = decision(target, { ...options, alivePids: new Set([20]) });
    assert.deepStrictEqual(live.result, { action: null });
    assert.deepStrictEqual(live.calls, [20]);
    for (const overrides of [{ sourcePid: null }, { pidReachable: false }]) {
      const unprobeable = decision({ ...target, ...overrides }, options);
      assert.deepStrictEqual(unprobeable.result, { action: null });
      assert.deepStrictEqual(unprobeable.calls, []);
    }
  });

  it("lets a live Codex agent override a dead wrapper while preserving agent death", () => {
    const target = session({
      state: "working", agentId: "codex", agentPid: 10, sourcePid: 20,
    });
    const staleConfig = { codexWorkingStaleMs: 0 };
    const sourceDead = decision(target, { staleConfig, alivePids: new Set([10]) });
    assert.deepStrictEqual(sourceDead.result, { action: null });
    assert.deepStrictEqual(sourceDead.calls, [10]);
    const agentDead = decision(target, { staleConfig, alivePids: new Set([20]) });
    assert.deepStrictEqual(agentDead.result, { action: "delete", reason: "agent-exit" });
    assert.deepStrictEqual(agentDead.calls, [10]);
  });

  it("starts Codex Desktop idle retention from the stamped timeout transition", () => {
    const now = 2_000_000;
    const staleConfig = { sessionStaleMs: 10 * 60 * 1000 };
    const justIdled = desktopSession({ state: "idle", updatedAt: now });

    assert.deepStrictEqual(decision(justIdled, {
      now: now + 9 * 60 * 1000,
      alivePids: new Set([10]),
      staleConfig,
    }).result, { action: null });
    assert.deepStrictEqual(decision(justIdled, {
      now: now + 10 * 60 * 1000 + 1,
      alivePids: new Set([10]),
      staleConfig,
    }).result, { action: "delete", reason: "codex-desktop-idle-timeout" });
  });

  it("keeps a local OpenCode tool active at the captured 305-second failure point", () => {
    const now = 2_000_000;
    const { result } = decision(session({
      state: "working",
      agentId: "opencode",
      agentPid: 10,
      sourcePid: 20,
      pidReachable: true,
      updatedAt: now - 305_656,
    }), {
      now,
      alivePids: new Set([10, 20]),
      staleConfig: { sessionStaleMs: 600_000, workingStaleMs: 300_000 },
    });

    assert.deepStrictEqual(result, { action: null });
  });

  it("keeps local OpenCode thinking active at the captured 305-second failure point", () => {
    const now = 2_000_000;
    const { result } = decision(session({
      state: "thinking",
      agentId: "opencode",
      agentPid: 10,
      sourcePid: 20,
      pidReachable: true,
      updatedAt: now - 305_656,
    }), {
      now,
      alivePids: new Set([10, 20]),
      staleConfig: { sessionStaleMs: 600_000, workingStaleMs: 300_000 },
    });

    assert.deepStrictEqual(result, { action: null });
  });

  it("preserves a longer configured stale timeout for local OpenCode work", () => {
    const now = 2_000_000;
    const configuredStaleMs = 30 * 60 * 1000;
    const { result } = decision(session({
      state: "working",
      agentId: "opencode",
      agentPid: 10,
      sourcePid: 20,
      pidReachable: true,
      updatedAt: now - 20 * 60 * 1000 - 1,
    }), {
      now,
      alivePids: new Set([10, 20]),
      staleConfig: {
        sessionStaleMs: configuredStaleMs,
        workingStaleMs: configuredStaleMs,
      },
    });

    assert.deepStrictEqual(result, { action: null });
  });

  it("keeps local OpenCode work active immediately before the fixed 20-minute stale floor", () => {
    const now = 2_000_000;
    const { result } = decision(session({
      state: "working",
      agentId: "opencode",
      agentPid: 10,
      sourcePid: 20,
      pidReachable: true,
      updatedAt: now - (20 * 60 * 1000 - 1),
    }), {
      now,
      alivePids: new Set([10, 20]),
    });

    assert.deepStrictEqual(result, { action: null });
  });

  it("retires local OpenCode work after the default 20-minute stale floor", () => {
    const now = 2_000_000;
    const { result } = decision(session({
      state: "working",
      agentId: "opencode",
      agentPid: 10,
      sourcePid: 20,
      pidReachable: true,
      updatedAt: now - 20 * 60 * 1000 - 1,
    }), {
      now,
      alivePids: new Set([10, 20]),
    });

    assert.deepStrictEqual(result, { action: "idle", reason: "working-timeout", updateTimestamp: true });
  });

  it("deletes local OpenCode work immediately when the agent process dies", () => {
    const now = 2_000_000;
    assert.deepStrictEqual(
      decision(session({
        state: "working",
        agentId: "opencode",
        agentPid: 10,
        sourcePid: 20,
        pidReachable: true,
        updatedAt: now - 305_656,
      }), {
        now,
        alivePids: new Set([20]),
      }).result,
      { action: "delete", reason: "agent-exit" },
    );
  });

  it("idles local OpenCode work after the stale floor when its agent remains alive", () => {
    const now = 2_000_000;
    assert.deepStrictEqual(
      decision(session({
        state: "working",
        agentId: "opencode",
        agentPid: 10,
        sourcePid: 20,
        pidReachable: true,
        updatedAt: now - 20 * 60 * 1000 - 1,
      }), {
        now,
        alivePids: new Set([10]),
      }).result,
      { action: "idle", reason: "working-timeout", updateTimestamp: true },
    );
  });

  it("does not extend remote OpenCode or Claude working sessions", () => {
    const now = 2_000_000;
    for (const agentId of ["opencode", "claude-code"]) {
      const { result } = decision(session({
        state: "working",
        agentId,
        host: agentId === "opencode" ? "ssh:example.com" : null,
        updatedAt: now - WORKING_STALE_MS - 1,
      }), { now });
      assert.deepStrictEqual(result, { action: "idle", reason: "working-timeout", updateTimestamp: true });
    }

    const { result: headlessResult } = decision(session({
      state: "working",
      agentId: "opencode",
      headless: true,
      updatedAt: now - WORKING_STALE_MS - 1,
    }), { now });
    assert.deepStrictEqual(headlessResult, { action: "idle", reason: "working-timeout", updateTimestamp: true });
  });

  it("does not extend local MiMo Code working sessions", () => {
    const now = 2_000_000;
    const { result } = decision(session({
      state: "working",
      agentId: "mimocode",
      updatedAt: now - WORKING_STALE_MS - 1,
    }), { now });

    assert.deepStrictEqual(result, { action: "idle", reason: "working-timeout", updateTimestamp: true });
  });

  it("still downgrades local Codex working after the Codex floor expires", () => {
    const { result } = decision(session({
      state: "thinking",
      agentId: "codex",
      updatedAt: 2000000 - CODEX_LOCAL_WORKING_STALE_FLOOR_MS - 1,
      agentPid: 10,
      sourcePid: 20,
    }), {
      now: 2000000,
      alivePids: new Set([10, 20]),
    });
    assert.deepStrictEqual(result, { action: "idle", reason: "working-timeout", updateTimestamp: true });
  });

  it("ignores fresh metadataUpdatedAt when lifecycle updatedAt crossed the Codex floor", () => {
    const now = 2000000;
    const lifecycleAt = now - CODEX_LOCAL_WORKING_STALE_FLOOR_MS - 1;
    const { result } = decision(session({
      state: "working",
      agentId: "codex",
      updatedAt: lifecycleAt,
      metadataUpdatedAt: now,
      agentPid: 10,
      sourcePid: 20,
    }), {
      now,
      alivePids: new Set([10, 20]),
    });

    assert.deepStrictEqual(result, { action: "idle", reason: "working-timeout", updateTimestamp: true });
  });

  it("does not extend remote Codex working sessions", () => {
    const { result } = decision(session({
      state: "working",
      agentId: "codex",
      host: "ssh:example.com",
      updatedAt: 1000000 - WORKING_STALE_MS - 1,
      sourcePid: null,
    }));
    assert.deepStrictEqual(result, { action: "idle", reason: "working-timeout", updateTimestamp: true });
  });

  it("honors a configured detachedIdleStaleMs cutoff", () => {
    const { result } = decision(session({
      updatedAt: 1000000 - 6_000,
      sourcePid: 20,
    }), {
      staleConfig: { detachedIdleStaleMs: 5_000 },
      deriveSessionBadge: () => "done",
      shouldAutoClearDetachedSession: () => true,
    });
    assert.deepStrictEqual(result, { action: "delete", reason: "detached-ended", badge: "done" });
  });

  it("ignores non-finite staleConfig fields and falls back to defaults", () => {
    // Garbage values in any field must not break the decision.
    const { result } = decision(session({
      updatedAt: 1000000 - SESSION_STALE_MS - 1,
      pidReachable: false,
    }), {
      staleConfig: {
        sessionStaleMs: "not a number",
        workingStaleMs: null,
        detachedIdleStaleMs: NaN,
      },
    });
    assert.deepStrictEqual(result, { action: "delete", reason: "unreachable" });
  });

  // ── PR2 — requiresCompletionAck + ackedAt + global referenceTs ──

  it("un-acked remote session with old updatedAt still deletes (regression: referenceTs falls back to updatedAt)", () => {
    const { result } = decision(session({
      updatedAt: 1000000 - 11 * 60 * 1000,
      pidReachable: false,
    }), {
      staleConfig: { sessionStaleMs: 10 * 60 * 1000 },
    });
    assert.deepStrictEqual(result, { action: "delete", reason: "unreachable" });
  });

  it("acked session age uses Math.max(updatedAt, ackedAt) globally (not just inside ack-pending branch)", () => {
    // Flag already cleared post-ack; updatedAt is ancient, but ackedAt is
    // recent — referenceTs hoist must rescue the session in branch 3 too.
    const { result } = decision(session({
      updatedAt: 1000000 - 11 * 60 * 1000,
      ackedAt: 1000000 - 30 * 1000,
      pidReachable: false,
    }), {
      staleConfig: { sessionStaleMs: 10 * 60 * 1000 },
    });
    assert.deepStrictEqual(result, { action: null });
  });

  it("requiresCompletionAck within the session timeout is kept (done badge stays visible)", () => {
    // Completion already pushed a notification; the session lingers only long
    // enough for the user to spot the `done` badge — bounded by sessionStaleMs.
    const { result } = decision(session({
      updatedAt: 1000000 - 3 * 60 * 1000,
      pidReachable: false,
      requiresCompletionAck: true,
    }), {
      staleConfig: { sessionStaleMs: 10 * 60 * 1000 },
    });
    assert.deepStrictEqual(result, { action: null });
  });

  it("requiresCompletionAck no longer holds a remote session past the session timeout", () => {
    // The completion notification already fired once, so an unacknowledged
    // remote session deletes at the user-configured timeout like any other
    // idle one — it does not get the old 24h hold.
    const { result } = decision(session({
      updatedAt: 1000000 - 11 * 60 * 1000,
      pidReachable: false,
      requiresCompletionAck: true,
    }), {
      staleConfig: { sessionStaleMs: 10 * 60 * 1000 },
    });
    assert.deepStrictEqual(result, { action: "delete", reason: "unreachable" });
  });

  it("requiresCompletionAck with sessionStaleMs=0 is kept forever, like a normal idle session", () => {
    const now = 2_000_000_000_000;
    const { result } = decision(session({
      state: "idle",
      updatedAt: now - 86_400_000 - 1,
      pidReachable: false,
      requiresCompletionAck: true,
    }), {
      now,
      staleConfig: { sessionStaleMs: 0 },
    });
    assert.deepStrictEqual(result, { action: null });
  });

  it("agent-exit wins over requiresCompletionAck", () => {
    const { result } = decision(session({
      agentPid: 99,
      pidReachable: true,
      requiresCompletionAck: true,
    }), {
      alivePids: new Set(),
    });
    assert.deepStrictEqual(result, { action: "delete", reason: "agent-exit" });
  });

  // ── WSL sessions never probe the Windows host with Linux PIDs ──

  it("never probes WSL session PIDs and retires them only by idle age", () => {
    const now = 2_000_000;
    const wsl = {
      agentId: "claude-code",
      wslDistro: "Ubuntu",
      host: "wsl:Ubuntu",
      agentPid: 10,
      sourcePid: 20,
    };

    const fresh = decision(session({ ...wsl, state: "idle", updatedAt: now }), {
      now,
      alivePids: new Set([10, 20]),
    });
    assert.deepStrictEqual(fresh.result, { action: null });
    assert.deepStrictEqual(fresh.calls, []);

    const working = decision(session({
      ...wsl,
      state: "working",
      updatedAt: now - WORKING_STALE_MS - 1,
    }), {
      now,
      alivePids: new Set([10, 20]),
    });
    assert.deepStrictEqual(working.result, {
      action: "idle",
      reason: "working-timeout",
      updateTimestamp: true,
    });
    assert.deepStrictEqual(working.calls, []);

    const stale = decision(session({
      ...wsl,
      state: "idle",
      updatedAt: now - SESSION_STALE_MS - 1,
    }), {
      now,
      alivePids: new Set([10, 20]),
    });
    assert.deepStrictEqual(stale.result, { action: "delete", reason: "unreachable" });
    assert.deepStrictEqual(stale.calls, []);
  });

  it("recognizes a WSL session from either the wslDistro or the wsl: host marker", () => {
    const now = 2_000_000;
    for (const marker of [{ wslDistro: "Ubuntu" }, { host: "wsl:Ubuntu" }]) {
      const { result, calls } = decision(session({
        state: "idle",
        agentId: "kimi-cli",
        agentPid: 10,
        sourcePid: 20,
        updatedAt: now - SESSION_STALE_MS - 1,
        ...marker,
      }), { now, alivePids: new Set([10]) });
      assert.deepStrictEqual(result, { action: "delete", reason: "unreachable" });
      assert.deepStrictEqual(calls, []);
    }
  });

  it("keeps a WSL session of any age when sessionStaleMs is disabled", () => {
    const now = 2_000_000;
    const { result, calls } = decision(session({
      state: "idle",
      agentId: "claude-code",
      wslDistro: "Ubuntu",
      host: "wsl:Ubuntu",
      agentPid: 10,
      sourcePid: 20,
      updatedAt: now - 86_400_000,
    }), {
      now,
      staleConfig: { sessionStaleMs: 0 },
      alivePids: new Set([10, 20]),
    });
    assert.deepStrictEqual(result, { action: null });
    assert.deepStrictEqual(calls, []);
  });

  // ── CodeBuddy IDE: the harness restarts under a live IDE ──

  it("PR #1407 follow-up: keeps a CodeBuddy IDE row when only the harness exited", () => {
    const staleConfig = { sessionStaleMs: 60_000 };
    const alivePids = new Set([71]);

    for (const updatedAt of [1000000, 1000000 - 59_999, 1000000 - 60_000]) {
      const { result } = decision(codebuddyIdeSession({ updatedAt }), { alivePids, staleConfig });
      assert.deepStrictEqual(result, { action: null }, `age ${1000000 - updatedAt}`);
    }

    const { result, calls } = decision(codebuddyIdeSession({ updatedAt: 1000000 - 60_001 }), {
      alivePids,
      staleConfig,
    });
    assert.deepStrictEqual(result, { action: "delete", reason: "codebuddy-ide-agent-exit-timeout" });
    assert.deepStrictEqual(calls, [70, 71], "the dead agent and the live source are each probed once");
  });

  it("PR #1407 follow-up: deletes an expired attention or notification row without idling first", () => {
    const staleConfig = { sessionStaleMs: 60_000 };
    const alivePids = new Set([71]);
    for (const state of ["attention", "notification"]) {
      const { result } = decision(codebuddyIdeSession({ state, updatedAt: 1000000 - 60_001 }), {
        alivePids,
        staleConfig,
      });
      assert.deepStrictEqual(result, {
        action: "delete",
        reason: "codebuddy-ide-agent-exit-timeout",
      }, state);
    }
  });

  it("PR #1407 follow-up: applies the ordinary working timeout to CodeBuddy IDE work", () => {
    const alivePids = new Set([71]);
    for (const state of ["working", "executing", "juggling", "thinking"]) {
      assert.deepStrictEqual(decision(codebuddyIdeSession({
        state,
        updatedAt: 1000000 - WORKING_STALE_MS + 1,
      }), { alivePids }).result, { action: null }, `${state} before timeout`);
      assert.deepStrictEqual(decision(codebuddyIdeSession({
        state,
        updatedAt: 1000000 - WORKING_STALE_MS - 1,
      }), { alivePids }).result, {
        action: "idle",
        reason: "working-timeout",
        updateTimestamp: true,
      }, `${state} after timeout`);
    }
  });

  it("PR #1407 follow-up: keeps the immediate agent-exit when the source is gone", () => {
    const staleConfig = { sessionStaleMs: 60_000 };
    const expired = 1000000 - 60_001;
    assert.deepStrictEqual(decision(codebuddyIdeSession({
      updatedAt: expired,
    }), { alivePids: new Set(), staleConfig }).result, { action: "delete", reason: "agent-exit" });
    assert.deepStrictEqual(decision(codebuddyIdeSession({
      sourcePid: null,
      updatedAt: expired,
    }), { alivePids: new Set([71]), staleConfig }).result, { action: "delete", reason: "agent-exit" });
    assert.deepStrictEqual(decision(codebuddyIdeSession({
      sourcePid: 70,
      updatedAt: expired,
    }), { alivePids: new Set([71]), staleConfig }).result, { action: "delete", reason: "agent-exit" });
  });

  it("PR #1407 follow-up: only local CodeBuddy IDE sessions get the harness hold", () => {
    const staleConfig = { sessionStaleMs: 60_000 };
    const alivePids = new Set([71]);
    const cases = [
      codebuddyIdeSession({ codebuddyClient: "CLI" }),
      codebuddyIdeSession({ codebuddyClient: null }),
      codebuddyIdeSession({ host: "remote-box" }),
      codebuddyIdeSession({ headless: true }),
      codebuddyIdeSession({ platform: "wsl" }),
      session({ agentId: "claude-code", agentPid: 70, sourcePid: 71 }),
      session({ agentId: "claude-code", codebuddyClient: "CodeBuddyIDE", agentPid: 70, sourcePid: 71 }),
    ];
    for (const target of cases) {
      assert.deepStrictEqual(
        decision(target, { alivePids, staleConfig }).result,
        { action: "delete", reason: "agent-exit" },
        JSON.stringify({ agentId: target.agentId, codebuddyClient: target.codebuddyClient })
      );
    }

    const wsl = codebuddyIdeSession({ wslDistro: "Ubuntu" });
    assert.strictEqual(isLocalCodeBuddyIdeSession(wsl), false);
    assert.deepStrictEqual(
      decision({ ...wsl, updatedAt: 1000000 - SESSION_STALE_MS - 1 }, { alivePids, staleConfig }).result,
      { action: "delete", reason: "unreachable" }
    );
  });

  it("PR #1407 follow-up: keeps CodeBuddy IDE rows when sessionStaleMs is disabled", () => {
    const { result } = decision(codebuddyIdeSession({ updatedAt: 1 }), {
      alivePids: new Set([71]),
      staleConfig: { sessionStaleMs: 0 },
    });
    assert.deepStrictEqual(result, { action: null });
  });

  it("PR #1407 follow-up: keeps the old behavior while the harness is alive", () => {
    const { result } = decision(codebuddyIdeSession({ updatedAt: 1 }), {
      alivePids: new Set([70, 71]),
    });
    assert.deepStrictEqual(result, { action: null });
  });

  it("PR #1407 follow-up: does not probe the source for a non-CodeBuddy session", () => {
    const { calls } = decision(session({
      agentId: "claude-code",
      agentPid: 70,
      sourcePid: 71,
    }), { alivePids: new Set([71]) });
    assert.deepStrictEqual(calls, [70]);
  });
});
