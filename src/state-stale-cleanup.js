"use strict";

const {
  isCodexCliOriginator,
  isCodexDesktopOriginator,
} = require("../hooks/codex-originator");
const { deriveCodexHomeFromTranscriptPath } = require("./codex-thread-id");
const { isWslSourced } = require("./remote-process-metadata");

const SESSION_STALE_MS = 600000;
const WORKING_STALE_MS = 300000;
const DETACHED_IDLE_STALE_MS = 30000;
const CODEX_LOCAL_WORKING_STALE_FLOOR_MS = 20 * 60 * 1000;
const OPENCODE_LOCAL_WORKING_STALE_FLOOR_MS = 20 * 60 * 1000;

function isWorkingLikeState(state) {
  return state === "working" || state === "executing" || state === "juggling" || state === "thinking";
}

function isLocalCodexWorkingLikeSession(session) {
  return !!session
    && session.agentId === "codex"
    && !session.host
    && isWorkingLikeState(session.state);
}

function isLocalOpencodeWorkingLikeSession(session) {
  return !!session
    && session.agentId === "opencode"
    && !session.host
    && !session.headless
    && isWorkingLikeState(session.state);
}

function isLocalCodexDesktopIdleSession(session) {
  return !!session
    && session.agentId === "codex"
    && !session.host
    && !session.headless
    && session.state === "idle"
    && isCodexDesktopOriginator(session.codexOriginator);
}

function isLocalQueueableCodexCliIdleSession(session) {
  return !!session
    && session.agentId === "codex"
    && !session.host
    && !session.headless
    && session.state === "idle"
    && isCodexCliOriginator(session.codexOriginator)
    && !!deriveCodexHomeFromTranscriptPath(session.transcriptPath, process.platform);
}

function hasReplyableCompletionMapping(session, options) {
  if (typeof options.hasReplyableCompletionMapping !== "function") return false;
  try {
    return options.hasReplyableCompletionMapping(session) === true;
  } catch {
    return false;
  }
}

function isLocalZcodeDesktopIdleSession(session) {
  return !!session
    && session.agentId === "zcode"
    && !session.host
    && !session.headless
    && session.state === "idle";
}

function isLocalTraeDesktopIdleSession(session) {
  return !!session
    && session.agentId === "traecode"
    && !session.host
    && !session.headless
    && session.state === "idle";
}

function isLocalKiroDesktopIdleSession(session) {
  return !!session
    && session.agentId === "kiro-desktop"
    && !session.host
    && !session.headless
    && session.state === "idle";
}

function isLocalWorkBuddyDesktopIdleSession(session) {
  return !!session
    && session.agentId === "workbuddy"
    && !session.host
    && !session.headless
    && session.state === "idle";
}

function isLocalQoderDesktopIdleSession(session) {
  return !!session
    && session.agentId === "qoder"
    && (!session.profileId || session.profileId === "local")
    && !session.host
    && !session.wslDistro
    && String(session.platform || "").trim().toLowerCase() !== "wsl"
    && !session.headless
    && session.state === "idle";
}

function isQoderDesktopSession(session, options) {
  if (typeof options.isQoderDesktopSession !== "function") return false;
  try {
    return options.isQoderDesktopSession(session) === true;
  } catch {
    return false;
  }
}

function isLocalClaudeDesktopIdleSession(session) {
  return !!session
    && session.agentId === "claude-code"
    && !session.host
    && !session.headless
    // A WSL session can carry only wslDistro (no host prefix), so exclude both
    // markers explicitly; its Linux PIDs must never be probed as local ones.
    && !isWslSourced({ wslDistro: session.wslDistro, host: session.host })
    && session.state === "idle"
    && session.claudeEntrypoint === "claude-desktop";
}

function isLocalCodeBuddyIdeSession(session) {
  return !!session
    && session.agentId === "codebuddy"
    && session.codebuddyClient === "CodeBuddyIDE"
    && !session.host
    && !session.headless
    // A WSL session can carry only wslDistro (no host prefix), so exclude both
    // markers explicitly; its Linux PIDs must never be probed as local ones.
    && !isWslSourced({ wslDistro: session.wslDistro, host: session.host })
    && session.platform !== "wsl";
}

function isLocalAntigravityIdleWithoutAgentPid(session) {
  return !!session
    && session.agentId === "antigravity-cli"
    && (!session.profileId || session.profileId === "local")
    && !session.host
    && !isWslSourced({ wslDistro: session.wslDistro, host: session.host })
    && String(session.platform || "").trim().toLowerCase() !== "wsl"
    && !session.headless
    && session.state === "idle"
    && !session.agentPid;
}

function getStaleSessionDecision(session, options = {}) {
  const now = options.now;
  const config = options.staleConfig || {};
  let sessionStaleMs = Number.isFinite(config.sessionStaleMs)
    ? config.sessionStaleMs
    : SESSION_STALE_MS;
  let workingStaleMs = Number.isFinite(config.workingStaleMs)
    ? config.workingStaleMs
    : WORKING_STALE_MS;
  const detachedIdleStaleMs = Number.isFinite(config.detachedIdleStaleMs)
    ? config.detachedIdleStaleMs
    : DETACHED_IDLE_STALE_MS;

  if (isLocalCodexWorkingLikeSession(session)) {
    // Local Codex can spend many minutes in one silent model/command segment,
    // especially while the Desktop app is retrying a weak network. Unlike the
    // generic working timeout, this is an explicit user choice. Zero means a
    // silent-but-live local Codex turn is never idled by age alone.
    const configuredCodexTimeout = Number.isFinite(config.codexWorkingStaleMs)
      && config.codexWorkingStaleMs >= 0
      ? config.codexWorkingStaleMs
      : CODEX_LOCAL_WORKING_STALE_FLOOR_MS;
    workingStaleMs = configuredCodexTimeout;
  }

  if (isLocalOpencodeWorkingLikeSession(session)) {
    // OpenCode tools can run silently for many minutes (for example, a long
    // shell command). Keep the same bounded stale guard used for local Codex
    // instead of letting the generic five-minute working timeout release the
    // sleep blocker during a legitimate tool call.
    const floor = (
      Number.isFinite(config.opencodeLocalWorkingStaleFloorMs)
      && config.opencodeLocalWorkingStaleFloorMs > 0
    )
      ? config.opencodeLocalWorkingStaleFloorMs
      : OPENCODE_LOCAL_WORKING_STALE_FLOOR_MS;
    workingStaleMs = Math.max(workingStaleMs, floor);
  }

  const isProcessAlive = options.isProcessAlive;
  // A WSL session's PIDs are Linux PIDs that can alias unrelated live processes
  // on this Windows host. Never probe them: treat the session as PID-unreachable
  // so it retires by idle age (`unreachable`) instead of by a bogus agent/source
  // exit. `wslDistro`/`host` are sticky on the session once set.
  const wslSourced = isWslSourced({ wslDistro: session.wslDistro, host: session.host });
  const pidReachable = wslSourced ? false : !!session.pidReachable;
  const livenessByPid = new Map();
  const isProcessAliveOnce = (pid) => {
    if (livenessByPid.has(pid)) return livenessByPid.get(pid);
    const alive = isProcessAlive(pid);
    livenessByPid.set(pid, alive);
    return alive;
  };
  const hasReachableAgentPid = !!(pidReachable && session.agentPid);
  const agentAlive = hasReachableAgentPid ? isProcessAliveOnce(session.agentPid) : null;

  // The IDE extension host owns agent-harness.exe and restarts it on a crash or
  // window reload while the IDE stays open. sourcePid can be the IDE's own
  // launcher, so it cannot keep the row alive forever: this only defers the
  // exit to the session timeout below.
  const codeBuddyIdeAgentExitWithLiveSource = hasReachableAgentPid
    && !agentAlive
    && isLocalCodeBuddyIdeSession(session)
    && !!session.sourcePid
    && isProcessAliveOnce(session.sourcePid);

  if (hasReachableAgentPid && !agentAlive && !codeBuddyIdeAgentExitWithLiveSource) {
    return { action: "delete", reason: "agent-exit" };
  }

  // A confirmed pending interaction can wait indefinitely. Keep process-exit
  // cleanup above and source-exit cleanup here, without aging the session out.
  if (options.hasPendingApprovalReminder === true) {
    if (pidReachable && session.sourcePid && !agentAlive && !isProcessAliveOnce(session.sourcePid)) {
      return { action: "delete", reason: "source-exit" };
    }
    return { action: null };
  }

  // GLOBAL reference time: the stale branches consume Math.max(updatedAt,
  // ackedAt) so a freshly-acked session restarts its idle countdown from the
  // ack instant instead of its (possibly ancient) last updatedAt.
  const referenceTs = Math.max(
    Number(session.updatedAt) || 0,
    Number(session.ackedAt) || 0
  );
  const age = now - referenceTs;

  // Codex Desktop threads share one long-lived app-server PID and do not emit
  // SessionEnd. A live process therefore cannot keep an individual idle thread
  // alive forever; use the existing user-configured idle-age cutoff instead.
  if (
    sessionStaleMs > 0
    && age > sessionStaleMs
    && isLocalCodexDesktopIdleSession(session)
  ) {
    if (hasReplyableCompletionMapping(session, options)) return { action: null };
    return { action: "delete", reason: "codex-desktop-idle-timeout" };
  }

  // A JSONL-only CLI session can be queueable even when this host cannot map
  // its writer PID. Keep the session identity while the Telegram mapping is
  // live; otherwise the generic unreachable/no-source rules still retire it.
  if (
    sessionStaleMs > 0
    && age > sessionStaleMs
    && isLocalQueueableCodexCliIdleSession(session)
    && hasReplyableCompletionMapping(session, options)
  ) {
    return { action: null };
  }

  // ZCode desktop conversations have no SessionEnd event and can share the
  // app's long-lived app-server PID. Once source_pid is correctly anchored to
  // ZCode.exe, process liveness alone cannot retire an individual closed
  // conversation, so apply the same configured idle cutoff as Codex Desktop.
  if (
    sessionStaleMs > 0
    && age > sessionStaleMs
    && isLocalZcodeDesktopIdleSession(session)
  ) {
    return { action: "delete", reason: "zcode-desktop-idle-timeout" };
  }

  // TraeCode conversations have no SessionEnd event and share the IDE's
  // long-lived process. A live IDE process therefore cannot keep an individual
  // closed conversation alive forever — apply the same configured idle cutoff
  // used for Codex Desktop and ZCode.
  if (
    sessionStaleMs > 0
    && age > sessionStaleMs
    && isLocalTraeDesktopIdleSession(session)
  ) {
    return { action: "delete", reason: "traecode-desktop-idle-timeout" };
  }

  // Kiro IDE conversations share the long-lived IDE process and have no SessionEnd.
  if (
    sessionStaleMs > 0
    && age > sessionStaleMs
    && isLocalKiroDesktopIdleSession(session)
  ) {
    return { action: "delete", reason: "kiro-desktop-idle-timeout" };
  }

  // WorkBuddy emits Stop when a turn finishes (stored as idle) but never emits
  // SessionEnd, and archiving or deleting a conversation sends no event either.
  // On Windows agent_pid is the long-lived main process, so a live process
  // cannot vouch for an individual finished conversation forever — apply the
  // same configured idle cutoff used for Codex Desktop, ZCode, and TraeCode.
  // agent-exit above still wins when WorkBuddy itself quits.
  if (
    sessionStaleMs > 0
    && age > sessionStaleMs
    && isLocalWorkBuddyDesktopIdleSession(session)
  ) {
    return { action: "delete", reason: "workbuddy-desktop-idle-timeout" };
  }

  // The Claude desktop app keeps one long-lived `claude` process per opened
  // conversation, and per the issue report it only ends that process when the
  // conversation is archived or the app quits (no SessionEnd on window close).
  // A live process therefore cannot vouch for a finished conversation. Keep the
  // row while an interaction is still pending (permission/elicitation/wrap_up
  // card) or while its completion can still be replied to; otherwise apply the
  // user's configured idle cutoff. agent-exit above still wins when the process
  // really ends.
  if (
    sessionStaleMs > 0
    && age > sessionStaleMs
    && isLocalClaudeDesktopIdleSession(session)
  ) {
    if (options.hasPendingClaudeInteraction === true) return { action: null };
    if (hasReplyableCompletionMapping(session, options)) return { action: null };
    return { action: "delete", reason: "claude-desktop-idle-timeout" };
  }

  // Qoder Desktop keeps its main process alive after an individual task ends.
  // A known desktop database row lets the idle cutoff retire that task while
  // the app is open. qodercli never writes that database, so terminal sessions
  // follow the usual process-liveness rules.
  if (
    sessionStaleMs > 0
    && age > sessionStaleMs
    && isLocalQoderDesktopIdleSession(session)
    && isQoderDesktopSession(session, options)
  ) {
    return { action: "delete", reason: "qoder-desktop-idle-timeout" };
  }

  // NOTE: requiresCompletionAck does NOT hold a session out of stale cleanup.
  // The completion notification (e.g. Telegram push) already fires once at the
  // completion instant, so an unacknowledged remote session has already been
  // surfaced — it does not need to linger past the user's configured session
  // timeout to be "seen". The `done` badge (deriveSessionBadge) keeps the
  // session visually distinct while it waits out the normal timeout, then it
  // deletes like any other idle remote session. With sessionStaleMs=0 the
  // session is kept forever, matching a normal idle session. agent-exit above
  // still wins (a dead process is dead).

  const deriveSessionBadge = options.deriveSessionBadge;
  const shouldAutoClearDetachedSession = options.shouldAutoClearDetachedSession;
  const badge = deriveSessionBadge(session);
  const autoClearDetached = shouldAutoClearDetachedSession(session, badge);
  if (autoClearDetached) {
    if (age > detachedIdleStaleMs) {
      return { action: "delete", reason: "detached-ended", badge };
    }
    return { action: null, snapshotRefreshNeeded: true };
  }

  // Active-turn silence and idle-card retention are separate clocks. Always
  // settle a working-like session through its effective working timeout first
  // and stamp that transition. Otherwise a 20-minute-old Codex turn can be
  // changed to idle with its old timestamp, then deleted immediately by the
  // ordinary 10-minute idle cutoff on the next sweep.
  //
  // With an age window enabled, only check source liveness after it elapses. A
  // source_pid frequently belongs to a per-event launcher rather than to the
  // session host — Windows Claude Code's PowerShell hook form uses a throwaway
  // pwsh wrapper, so the pid shipped with that event can be gone when the
  // next sweep reads it. Probing it while the turn is still reporting deletes
  // the live session between events, and the following event recreates it.
  if (isWorkingLikeState(session.state)) {
    const workingWindowElapsed = workingStaleMs > 0 && age > workingStaleMs;
    // Zero disables age-based expiry, not process-death cleanup. In particular,
    // a local Codex session may have only a source PID when agent PID discovery
    // failed, so the earlier agent-exit check cannot retire it on its own.
    if (
      (workingStaleMs === 0 || workingWindowElapsed)
      && pidReachable && session.sourcePid
      && !agentAlive
      && !isProcessAliveOnce(session.sourcePid)
    ) {
      return { action: "delete", reason: "working-source-exit" };
    }
    if (workingWindowElapsed) {
      return { action: "idle", reason: "working-timeout", updateTimestamp: true };
    }
    return { action: null };
  }

  // Past the idle cutoff a CodeBuddy IDE row whose source is still alive is
  // retired by age; working-like states already took the branch above.
  if (sessionStaleMs > 0 && age > sessionStaleMs && codeBuddyIdeAgentExitWithLiveSource) {
    return { action: "delete", reason: "codebuddy-ide-agent-exit-timeout" };
  }

  // sessionStaleMs === 0 disables the idle/non-working age cutoff entirely.
  if (sessionStaleMs > 0 && age > sessionStaleMs) {
    if (pidReachable && session.sourcePid) {
      // A per-event wrapper is weaker evidence than a reachable live agent.
      // The special per-conversation desktop cutoffs above still win; for
      // ordinary sessions, only fall back to source death when no live agent
      // process can vouch for the session.
      if (!agentAlive && !isProcessAliveOnce(session.sourcePid)) {
        return { action: "delete", reason: "source-exit" };
      }
      if (session.state !== "idle") {
        return { action: "idle", reason: "session-timeout", updateTimestamp: false };
      }
      // Antigravity hooks do not emit SessionEnd. In the Antigravity desktop
      // app / IDE, hooks run under the shared long-lived host/language_server
      // process rather than a per-session `agy` CLI process, so sourcePid
      // stays alive with agentPid === null and finished or interrupted
      // conversations would otherwise linger forever. Apply the configured
      // idle cutoff here while preserving terminal `agy` CLI sessions (which
      // carry agentPid) on the standard process-liveness rules above.
      if (isLocalAntigravityIdleWithoutAgentPid(session)) {
        if (hasReplyableCompletionMapping(session, options)) return { action: null };
        return { action: "delete", reason: "antigravity-idle-timeout" };
      }
    } else if (!pidReachable) {
      return { action: "delete", reason: "unreachable" };
    } else {
      return { action: "delete", reason: "no-source" };
    }
  }

  return { action: null };
}

module.exports = {
  SESSION_STALE_MS,
  WORKING_STALE_MS,
  DETACHED_IDLE_STALE_MS,
  CODEX_LOCAL_WORKING_STALE_FLOOR_MS,
  OPENCODE_LOCAL_WORKING_STALE_FLOOR_MS,
  isWorkingLikeState,
  isLocalCodexWorkingLikeSession,
  isLocalQueueableCodexCliIdleSession,
  isLocalOpencodeWorkingLikeSession,
  isLocalZcodeDesktopIdleSession,
  isLocalTraeDesktopIdleSession,
  isLocalWorkBuddyDesktopIdleSession,
  isLocalClaudeDesktopIdleSession,
  isLocalCodeBuddyIdeSession,
  isLocalQoderDesktopIdleSession,
  isLocalAntigravityIdleWithoutAgentPid,
  getStaleSessionDecision,
};
