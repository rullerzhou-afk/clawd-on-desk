"use strict";

const { createCopilotTerminalWait } = require("./copilot-terminal-wait");
const { createKiroDesktopRuntime } = require("./kiro-desktop-runtime");
const DefaultCodexSubagentClassifier = require("../agents/codex-subagent-classifier");
const path = require("path");
const {
  buildCodexMonitorSessionOptions,
  normalizeCodexMonitorAccountQuotas,
  isCodexMonitorMetadataOnlyEvent,
} = require("./codex-monitor-callback");
const { resolveSessionIdentity } = require("./session-key");
const {
  DEFAULT_CODEX_PROFILE_ID,
  codexProfileIdentity,
  normalizeCodexProfileConfig,
} = require("./codex-profiles");
const { bareCodexSessionId } = require("../hooks/codex-session-index");
const {
  isCodexInternalThread,
} = require("../hooks/codex-internal-worker");
const { digestCodexTurnId, normalizeCodexTurnId } = require("./codex-turn-id");
const createCodexTurnFence = require("./codex-turn-fence");
const createCodexOfficialActivity = require("./codex-official-activity");
const { normalizeDelegatedThread } = require("../agents/codex-delegated-child");
const { CODEX_LOCAL_WORKING_STALE_FLOOR_MS: CHILD_ACTIVITY_TTL_MS } = require("./state-stale-cleanup");
const { createQoderSessionTitleTracker, normalizeQoderSessionId, QODER_TITLE_EVENTS } = require("./qoder-session-title");
const { createQoderDesktopTitleTracker, isLocalQoderSession } = require("./qoder-desktop-sessions");
const { createWorkBuddySessionTitleTracker } = require("./workbuddy-session-title");

const CODEX_OFFICIAL_LOG_SUPPRESS_TTL_MS = 10 * 60 * 1000;
// Intentionally excludes response_item:web_search_call. Codex official hooks
// do not cover WebSearch, so JSONL is its only lifecycle/tool boundary today.
// Keep this asymmetry under test: adding it here would silently drop web-search
// recap; upstream adding an official WebSearch hook requires a new dedupe path.
const CODEX_LOG_EVENTS_COVERED_BY_OFFICIAL_HOOKS = new Set([
  "session_meta",
  "event_msg:task_started",
  "event_msg:user_message",
  "event_msg:guardian_assessment",
  "response_item:function_call",
  "response_item:custom_tool_call",
  "event_msg:exec_command_end",
  "event_msg:patch_apply_end",
  "event_msg:custom_tool_call_output",
  "event_msg:task_complete",
]);

// Local Codex turns that are still in flight sit in one of these states. Kept in
// sync with isWorkingLikeState() in state-stale-cleanup.js.
const CODEX_WORKING_LIKE_STATES = new Set(["working", "thinking", "juggling"]);
const CODEX_TURN_CAPTURE_EVENTS = new Set([
  "UserPromptSubmit",
  "Stop",
  "Interrupt",
  "event_msg:task_started",
  "event_msg:task_complete",
  "event_msg:turn_aborted",
]);
// A JSONL poll can lag an official SessionEnd by seconds and still replay the
// tail of the turn it just retired. Tombstone the sessions an official
// SessionEnd actually deleted so those late rollout events cannot rebuild a
// row; the capacity mirrors the turn fence's session bound.
const MAX_CODEX_SESSION_END_TOMBSTONES = 200;
// Local Codex sids the hook recognized as hidden ambient/title-refresh threads.
// Same bound as the SessionEnd tombstones; SessionEnd marks an entry ended
// rather than removing it, and a fresh lifecycle releases it.
const MAX_CODEX_INTERNAL_THREAD_SESSIONS = 200;

function createProfileScopedClassifier(classifier, profileId) {
  const canonicalSessionId = (sessionId) =>
    resolveSessionIdentity(sessionId, profileId).sessionId;
  return {
    registerSession(sessionId, input) {
      return classifier && typeof classifier.registerSession === "function"
        ? classifier.registerSession(canonicalSessionId(sessionId), input)
        : "unknown";
    },
    classify(sessionId) {
      return classifier && typeof classifier.classify === "function"
        ? classifier.classify(canonicalSessionId(sessionId))
        : "unknown";
    },
    clear(sessionId) {
      if (classifier && typeof classifier.clear === "function") {
        classifier.clear(canonicalSessionId(sessionId));
      }
    },
  };
}

function createCodexProfileScopedClassifier(classifier, profile) {
  const canonicalSessionId = (sessionId) => codexProfileIdentity(sessionId, profile).sessionId;
  return {
    registerSession(sessionId, input) {
      return classifier && typeof classifier.registerSession === "function"
        ? classifier.registerSession(canonicalSessionId(sessionId), input)
        : "unknown";
    },
    classify(sessionId) {
      return classifier && typeof classifier.classify === "function"
        ? classifier.classify(canonicalSessionId(sessionId))
        : "unknown";
    },
    clear(sessionId) {
      if (classifier && typeof classifier.clear === "function") {
        classifier.clear(canonicalSessionId(sessionId));
      }
    },
  };
}

function createAgentRuntimeMain(options = {}) {
  const now = typeof options.now === "function" ? options.now : Date.now;
  const logWarn = typeof options.logWarn === "function" ? options.logWarn : console.warn;
  const debugLog = typeof options.debugLog === "function" ? options.debugLog : () => {};
  const codexProfiles = Array.isArray(options.codexProfiles) && options.codexProfiles.length
    ? options.codexProfiles
    : normalizeCodexProfileConfig(null);
  const codexProfilesById = new Map(codexProfiles.map((profile) => [profile.id, profile]));
  const defaultCodexProfile = codexProfilesById.get(DEFAULT_CODEX_PROFILE_ID) || codexProfiles[0];

  function getCodexProfileSessionFields(profile) {
    if (!profile || profile.id === DEFAULT_CODEX_PROFILE_ID) return {};
    return {
      codexProfileId: profile.id,
      codexProfileLabel: profile.label,
    };
  }

  function scopeLocalCodexSession(sessionId, opts = {}) {
    if (!isLocalCodexSessionRecord(opts) || typeof opts.codexProfileId !== "string") {
      return { accepted: true, sessionId, opts };
    }
    const profile = codexProfilesById.get(opts.codexProfileId);
    if (!profile) return { accepted: false, sessionId, opts };
    if (profile.id === DEFAULT_CODEX_PROFILE_ID) return { accepted: true, sessionId, opts };
    const rawSessionId = typeof opts.rawSessionId === "string" ? opts.rawSessionId.trim() : "";
    // The caller may only have a canonical key. Never encode it again.
    if (!rawSessionId && typeof sessionId === "string" && sessionId.startsWith("s1.")) {
      return { accepted: true, sessionId, opts };
    }
    const identity = codexProfileIdentity(rawSessionId || sessionId, profile);
    return {
      accepted: true,
      sessionId: identity.sessionId,
      opts: {
        ...opts,
        rawSessionId: identity.rawSessionId,
        ...getCodexProfileSessionFields(profile),
      },
    };
  }
  const loadCodexLogMonitor = options.loadCodexLogMonitor || (() => require("../agents/codex-log-monitor"));
  const loadCodexAgent = options.loadCodexAgent || (() => require("../agents/codex"));
  const codexSubagentClassifier = options.codexSubagentClassifier || new DefaultCodexSubagentClassifier();
  const localCodexSubagentClassifier = createProfileScopedClassifier(codexSubagentClassifier, "local");
  const getServer = options.getServer || (() => null);
  const getStateRuntime = options.getStateRuntime || (() => null);
  const getPermissionRuntime = options.getPermissionRuntime || (() => null);
  const isAgentEnabled = options.isAgentEnabled || (() => true);
  const updateSession = options.updateSession || (() => {});
  const kiroDesktop = createKiroDesktopRuntime({ ...options, getStateRuntime, getPermissionRuntime, updateSession });
  const copilotTerminalWait = createCopilotTerminalWait({ now });
  copilotTerminalWait.onChange(() => getStateRuntime()?.refreshPendingAttention?.());
  // A startup scan may encounter a child before its already-active parent.
  // Keep only live, fenced starts; this ledger never creates a session.
  const pendingCodexChildren = new Map();

  function dropClosedCodexChildActivity(activity, profile) {
    const childId = normalizeDelegatedThread(activity?.childId);
    const turnId = normalizeCodexTurnId(activity?.turnId);
    if (!childId || !turnId) return false;
    const childKey = codexProfileIdentity(childId, profile).sessionId;
    if (!codexTurnFence.getSnapshot(childKey)?.closedTurnIds.includes(turnId)) return false;
    // An official terminal may arrive before this rollout is discovered, or
    // while its parent is still pending. Reuse the child's closed-turn fence;
    // never compare its turn with the parent's independently owned turn.
    codexMonitors.get(profile.id)?.endSubagentTurn?.(childId, turnId);
    return true;
  }

  function prunePendingCodexChildren() {
    for (const [parentId, children] of pendingCodexChildren) {
      for (const [childId, activity] of children) {
        if (now() - activity.occurredAt > CHILD_ACTIVITY_TTL_MS) children.delete(childId);
      }
      if (!children.size) pendingCodexChildren.delete(parentId);
    }
  }

  function flushPendingCodexChildren(parentId) {
    prunePendingCodexChildren();
    const state = getStateRuntime();
    const parent = state?.sessions?.get(parentId);
    if (!isAgentEnabled("codex") || loadCodexAgent().capabilities?.subagent !== true
      || !isLocalCodexSessionRecord(parent) || parent.headless || parent.platform === "wsl"
      || hasCodexSessionEndTombstone(parentId)) return;
    const children = pendingCodexChildren.get(parentId);
    if (!children) return;
    pendingCodexChildren.delete(parentId);
    const profile = codexProfilesById.get(parent.codexProfileId || DEFAULT_CODEX_PROFILE_ID);
    if (!profile) return;
    for (const activity of children.values()) {
      if (!dropClosedCodexChildActivity(activity, profile)) state.updateCodexSubagentActivity?.(parentId, activity);
    }
  }

  // ── Local WorkBuddy archive/delete retirement (#655) ────────────────────
  // WorkBuddy changes a conversation's lifecycle only in workbuddy.db, without
  // sending any hook, so a finished card would otherwise linger until the idle
  // timeout. The title observer spots that and hands the session here; late
  // lifecycle hooks are then re-checked against the database so an unarchived
  // chat can rebuild its card. Only local WorkBuddy is ever matched.
  const MAX_RETIRED_WORKBUDDY_SESSIONS = 256;
  // raw session id -> the home whose database decided the lifecycle, so a late
  // hook without a transcript path re-reads the same database.
  const retiredWorkBuddySessions = new Map();

  // The scope that decides whether an event belongs to a local WorkBuddy
  // conversation. Like localWorkBuddySession, it honors the fields the stored
  // session already carries (host / wslDistro / headless are sticky in state),
  // so a later event that omits them still resolves to the same scope.
  function workBuddyEventScope(sessionId, opts) {
    const state = getStateRuntime();
    const session = state && state.sessions && typeof state.sessions.get === "function"
      ? state.sessions.get(sessionId)
      : null;
    return {
      agentId: (opts && opts.agentId) || (session && session.agentId) || null,
      profileId: (opts && opts.profileId) || (session && session.profileId) || "local",
      host: (opts && opts.host) || (session && session.host) || null,
      wslDistro: (opts && opts.wslDistro) || (session && session.wslDistro) || null,
      headless: (opts && opts.headless === true) || !!(session && session.headless === true),
    };
  }

  function isLocalWorkBuddyScope(scope) {
    return !!(
      scope
      && scope.agentId === "workbuddy"
      && (scope.profileId || "local") === "local"
      && !scope.host
      && !scope.wslDistro
      && !scope.headless
    );
  }

  function rememberRetiredWorkBuddy(rawSessionId, lifecycleHome) {
    if (typeof rawSessionId !== "string" || !rawSessionId) return;
    retiredWorkBuddySessions.delete(rawSessionId);
    retiredWorkBuddySessions.set(rawSessionId, typeof lifecycleHome === "string" && lifecycleHome ? lifecycleHome : null);
    while (retiredWorkBuddySessions.size > MAX_RETIRED_WORKBUDDY_SESSIONS) {
      retiredWorkBuddySessions.delete(retiredWorkBuddySessions.keys().next().value);
    }
  }

  function clearRetiredWorkBuddySessions() {
    retiredWorkBuddySessions.clear();
  }

  function handleWorkBuddyRetired({ sessionId, rawSessionId, lifecycleHome } = {}) {
    rememberRetiredWorkBuddy(rawSessionId, lifecycleHome);
    const state = getStateRuntime();
    if (state && typeof state.dismissSession === "function" && sessionId) {
      state.dismissSession(sessionId);
    }
    debugLog(`workbuddy-archive retire sid=${String(rawSessionId || sessionId || "-").replace(/[\r\n]/g, "_")}`);
  }

  function shouldSuppressRetiredWorkBuddy(sessionId, rawSessionId, opts) {
    if (!isLocalWorkBuddyScope(workBuddyEventScope(sessionId, opts))) return false;
    const raw = typeof rawSessionId === "string" && rawSessionId ? rawSessionId : null;
    if (!raw || !retiredWorkBuddySessions.has(raw)) return false;
    let archived = null;
    if (workBuddySessionTitleTracker && typeof workBuddySessionTitleTracker.readArchived === "function") {
      try {
        archived = workBuddySessionTitleTracker.readArchived({
          rawSessionId: raw,
          cwd: opts && opts.cwd,
          transcriptPath: opts && opts.transcriptPath,
          lifecycleHome: retiredWorkBuddySessions.get(raw),
        });
      } catch {
        archived = null;
      }
    }
    // Still archived/deleted: drop the hook. Unarchived or unreadable: stop
    // suppressing so a revived conversation can rebuild its card.
    if (archived === true) return true;
    retiredWorkBuddySessions.delete(raw);
    return false;
  }

  const QODER_CHILD_ACTIVE_STATES = new Set(["working", "thinking"]);

  function updateQoderParent(state, parentSessionId, childId, phase, occurredAt) {
    const raw = normalizeQoderSessionId(parentSessionId);
    if (!raw) return;
    const parentId = resolveSessionIdentity(`qoder:${raw}`, "local").sessionId;
    state?.updateQoderSubagentActivity?.(parentId, { childId, phase, occurredAt });
  }

  function dismissQoderDesktopSession(state, sessionId, rawSessionId) {
    qoderSessionTitleTracker.clear(rawSessionId);
    state.dismissSession?.(sessionId);
  }

  function handleQoderRetired({ sessionId, rawSessionId, meta }) {
    const state = getStateRuntime();
    const session = state?.sessions?.get(sessionId);
    if (!session) return;
    const { state: childState, updatedAt } = session;
    dismissQoderDesktopSession(state, sessionId, rawSessionId);
    if (meta.delegated && !meta.archived && !meta.deleted && QODER_CHILD_ACTIVE_STATES.has(childState)) {
      updateQoderParent(state, meta.parentSessionId, rawSessionId, "activity", updatedAt);
    }
  }

  function inspectQoderDesktopEvent(sessionId, hookState, event, opts) {
    if (!isLocalQoderSession(opts) || disposed || !isAgentEnabled("qoder")) return null;
    const state = getStateRuntime();
    const session = state?.sessions?.get(sessionId);
    if (session && !isLocalQoderSession(session)) return null;
    const rawSessionId = normalizeQoderSessionId(opts.rawSessionId || session?.rawSessionId || sessionId);
    if (!rawSessionId) return null;
    const active = QODER_CHILD_ACTIVE_STATES.has(hookState);
    const { reading, parentSessionId } = qoderDesktopTitleTracker.readEventMeta(rawSessionId, event, active);
    const meta = reading?.meta;
    const retired = meta?.archived || meta?.deleted;
    const suppressed = !!(parentSessionId || meta?.delegated || retired);
    if (suppressed && session) {
      qoderDesktopTitleTracker.clear(sessionId);
      dismissQoderDesktopSession(state, sessionId, rawSessionId);
    }
    if (parentSessionId) {
      if (event === "Stop" || event === "SessionEnd" || retired) {
        updateQoderParent(state, parentSessionId, rawSessionId, "stop");
      } else if (meta && active) {
        updateQoderParent(state, parentSessionId, rawSessionId, "activity", now());
      }
    }
    return { suppressed, rawSessionId, reading };
  }

  const qoderSessionTitleTracker = options.qoderSessionTitleTracker
    || createQoderSessionTitleTracker();
  const { now: qoderDesktopNow, pollMs, readerOptions } = options.qoderDesktopTrackerOptions || {};
  const qoderDesktopTitleTracker = createQoderDesktopTitleTracker({
    now: qoderDesktopNow,
    pollMs,
    readerOptions,
    getSession: localQoderSession,
    onRetired: handleQoderRetired,
    updateTitle(sessionId, title) {
      getStateRuntime()?.updateSessionMetadata?.(sessionId, { sessionTitle: title, expectedAgentId: "qoder" });
    },
    updateContextUsage(sessionId, contextUsage) {
      getStateRuntime()?.updateSessionMetadata?.(sessionId, {
        contextUsage, contextUsageOrigin: "qoder-native", expectedAgentId: "qoder",
      });
    },
  });
  const workBuddySessionTitleTracker = options.workBuddySessionTitleTracker
    || createWorkBuddySessionTitleTracker({
      ...options.workBuddySessionTitleOptions,
      getSession: localWorkBuddySession,
      onRetired: handleWorkBuddyRetired,
      updateTitle(sessionId, title) {
        const state = getStateRuntime();
        if (state && typeof state.updateSessionMetadata === "function") {
          state.updateSessionMetadata(sessionId, { sessionTitle: title, expectedAgentId: "workbuddy" });
        }
      },
      updateContextUsage(sessionId, contextUsage) {
        const session = localWorkBuddySession(sessionId);
        const state = getStateRuntime();
        if (!session || !state || typeof state.updateSessionMetadata !== "function") return;
        if (contextUsage === null) {
          // Unknown native usage must not erase another telemetry source.
          if (session.contextUsageOrigin !== "workbuddy-native"
            || session.contextUsage?.source !== "workbuddy") return;
          state.updateSessionMetadata(sessionId, { clearContextUsage: true, expectedAgentId: "workbuddy" });
        } else {
          state.updateSessionMetadata(sessionId, {
            contextUsage, contextUsageOrigin: "workbuddy-native", expectedAgentId: "workbuddy",
          });
        }
      },
    });
  const captureGhosttyTerminalId = options.captureGhosttyTerminalId || null;
  const clearCodexNotifyBubbles = options.clearCodexNotifyBubbles || (() => {});
  const showCodexUserInputBubble = options.showCodexUserInputBubble || (() => false);
  const clearCodexUserInputBubbles = options.clearCodexUserInputBubbles || (() => {});
  // Narrow archive-specific lifecycle-end hook: revokes this session's
  // automation grant/candidate exactly like a real lifecycle end, without
  // faking SessionEnd into recap/completion. Wired by main.js to the session
  // automation coordinator.
  const onCodexArchiveLifecycleEnd = typeof options.onCodexArchiveLifecycleEnd === "function"
    ? options.onCodexArchiveLifecycleEnd
    : null;

  const codexMonitors = new Map();
  let claudeDesktopMonitor = null;
  let disposed = false;
  const codexTurnFence = createCodexTurnFence({ now, debugLog });
  // Canonical session ids an official local Codex SessionEnd deleted. Bounded
  // FIFO: re-inserting refreshes recency, and the oldest entry is evicted once
  // the cap is exceeded.
  const codexSessionEndTombstones = new Set();

  function rememberCodexSessionEndTombstone(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return;
    codexSessionEndTombstones.delete(sessionId);
    codexSessionEndTombstones.add(sessionId);
    while (codexSessionEndTombstones.size > MAX_CODEX_SESSION_END_TOMBSTONES) {
      codexSessionEndTombstones.delete(codexSessionEndTombstones.values().next().value);
    }
  }

  function clearCodexSessionEndTombstone(sessionId) {
    codexSessionEndTombstones.delete(sessionId);
  }

  function hasCodexSessionEndTombstone(sessionId) {
    return codexSessionEndTombstones.has(sessionId);
  }

  // Canonical local Codex sids recognized as hidden ambient/title-refresh threads.
  // SessionEnd keeps an ended entry to drop late official events; SessionStart
  // or an unmarked prompt releases it. Active/ended entries share a bounded FIFO.
  const codexInternalThreadSessions = new Map();

  function rememberCodexInternalThreadSession(sessionId) {
    if (typeof sessionId !== "string" || !sessionId) return;
    codexInternalThreadSessions.delete(sessionId);
    codexInternalThreadSessions.set(sessionId, "active");
    while (codexInternalThreadSessions.size > MAX_CODEX_INTERNAL_THREAD_SESSIONS) {
      codexInternalThreadSessions.delete(codexInternalThreadSessions.keys().next().value);
    }
  }

  function forgetCodexInternalThreadSession(sessionId) {
    codexInternalThreadSessions.delete(sessionId);
  }

  // Both active and ended entries are considered suppressed.
  function isCodexInternalThreadSession(sessionId) {
    return codexInternalThreadSessions.has(sessionId);
  }

  const codexOfficialActivity = createCodexOfficialActivity({
    now,
    debugLog,
    ttlMs: CODEX_OFFICIAL_LOG_SUPPRESS_TTL_MS,
  });

  function recordCodexTurnIdCapture(sessionId, source, event, turnId) {
    if (!CODEX_TURN_CAPTURE_EVENTS.has(event)) return;
    const digest = digestCodexTurnId(turnId);
    debugLog(
      `codex-turn-id sid=${String(sessionId || "-").replace(/[\r\n]/g, "_")}`
      + ` source=${source} event=${event} turn=${digest || "-"}`
    );
  }

  function markCodexOfficialHookSession(sessionId, turnId = null) {
    codexOfficialActivity.mark(sessionId, turnId);
  }

  function hasRecentCodexOfficialHookSession(sessionId, turnId = null) {
    return codexOfficialActivity.hasRecent(sessionId, turnId);
  }

  // ── Local Codex archive lifecycle (#655) ────────────────────────────────
  // Positive local archive evidence retires the live card/focus entry and
  // suppresses late lifecycle callbacks for that raw id until the archived file
  // disappears (unarchive). Remote profiles, WSL and other agents are never
  // matched even when their raw id collides. The tracker is independent of the
  // JSONL monitor so official-hook-only sessions are covered too.
  const loadCodexArchiveTracker = typeof options.loadCodexArchiveTracker === "function"
    ? options.loadCodexArchiveTracker
    : null;
  const codexArchiveTrackers = new Map();
  if (options.codexArchiveTracker && defaultCodexProfile) {
    codexArchiveTrackers.set(defaultCodexProfile.id, options.codexArchiveTracker);
  }

  function clearCodexSessionTracking(sessionId) {
    pendingCodexChildren.delete(sessionId);
    if (codexTurnFence && typeof codexTurnFence.clearSession === "function") {
      codexTurnFence.clearSession(sessionId);
    }
    if (codexOfficialActivity && typeof codexOfficialActivity.clearSession === "function") {
      codexOfficialActivity.clearSession(sessionId);
    }
  }

  function isLocalCodexSessionRecord(session) {
    return !!(
      session
      && session.agentId === "codex"
      && (session.profileId || "local") === "local"
      && !session.host
      && !session.wslDistro
      && String(session.platform || "").trim().toLowerCase() !== "wsl"
    );
  }

  function collectLiveLocalCodexCandidates(codexProfileId = DEFAULT_CODEX_PROFILE_ID) {
    const state = getStateRuntime();
    const sessions = state && state.sessions;
    const out = new Set();
    if (sessions && typeof sessions.forEach === "function") {
      sessions.forEach((session, id) => {
        if (!isLocalCodexSessionRecord(session)) return;
        if ((session.codexProfileId || DEFAULT_CODEX_PROFILE_ID) !== codexProfileId) return;
        const raw = bareCodexSessionId(session.rawSessionId || id);
        if (raw) out.add(raw);
      });
    }
    // An agent-exit sweep can retire the row while its recovery evidence still
    // outlives it. That id must still be checked for archive evidence, or a
    // later unarchive would let the old turn restore the row.
    if (typeof state?.listRecoverableCodexRawSessionIds === "function") {
      for (const value of state.listRecoverableCodexRawSessionIds(codexProfileId)) {
        const raw = bareCodexSessionId(value);
        if (raw) out.add(raw);
      }
    }
    return [...out];
  }

  function retireArchivedCodexSession(sessionId) {
    const state = getStateRuntime();
    if (!state || typeof state.dismissSession !== "function") return false;
    // Narrow archive lifecycle end for this one session: revoke its automation
    // grant / cancel a pending trust candidate before any async authorization
    // can land. This is not a SessionEnd — no recap/completion is recorded.
    if (onCodexArchiveLifecycleEnd) {
      try {
        onCodexArchiveLifecycleEnd({
          agentId: "codex",
          sessionId,
          reason: "codex-session-archived",
        });
      } catch (err) {
        debugLog(`codex-archive automation-end failed sid=${sessionId} reason=${err && err.message}`);
      }
    }
    // Owned passive cards are cleared; any owned interactive prompt is handed
    // back with no-decision semantics scoped to this session only.
    clearCodexNotifyBubbles(sessionId, "codex-session-archived");
    clearCodexUserInputBubbles(sessionId, undefined, "codex-session-archived");
    const perm = getPermissionRuntime();
    if (perm && typeof perm.dismissPermissionsForSession === "function") {
      perm.dismissPermissionsForSession(sessionId, "codex-session-archived");
    }
    // Archive is not a completion: no sound, recap or completion push. Reset
    // per-session fence tombstones so a later unarchive + real turn resumes.
    clearCodexSessionTracking(sessionId);
    return state.dismissSession(sessionId) === true;
  }

  // A recognized internal thread must never keep a row — its prompts
  // are hidden background work, not the user's. If an earlier event opened one
  // before recognition landed, retire it like an archived task: dismiss without
  // a completion sound, recap entry or completion push.
  function dismissCodexInternalThreadSession(sessionId) {
    const state = getStateRuntime();
    const sessions = state && state.sessions;
    const session = sessions && typeof sessions.get === "function" ? sessions.get(sessionId) : null;
    if (!isLocalCodexSessionRecord(session)) return false;
    clearCodexNotifyBubbles(sessionId, "codex-internal-thread");
    clearCodexUserInputBubbles(sessionId, undefined, "codex-internal-thread");
    const perm = getPermissionRuntime();
    if (perm && typeof perm.dismissPermissionsForSession === "function") {
      perm.dismissPermissionsForSession(sessionId, "codex-internal-thread");
    }
    // Mirror archive retirement: reset per-session fence/activity so a reused
    // raw id is not shadowed by the retired row.
    clearCodexSessionTracking(sessionId);
    return typeof state.dismissSession === "function" && state.dismissSession(sessionId) === true;
  }

  function handleCodexArchiveConfirmed(profile, rawArchiveId) {
    const state = getStateRuntime();
    const sessions = state && state.sessions;
    if (!sessions || typeof sessions.forEach !== "function") return false;
    const targets = [];
    sessions.forEach((session, id) => {
      if (!isLocalCodexSessionRecord(session)) return;
      if ((session.codexProfileId || DEFAULT_CODEX_PROFILE_ID) !== profile.id) return;
      const raw = bareCodexSessionId(session.rawSessionId || id);
      if (raw === rawArchiveId) targets.push(id);
    });
    let retired = false;
    for (const id of targets) {
      if (retireArchivedCodexSession(id)) retired = true;
    }
    // An agent-exit sweep may already have removed the row while its recovery
    // tuple and turn fence outlive it. Archive evidence must revoke those too,
    // or unarchive plus a late same-turn record would rebuild the task.
    const bareArchiveId = bareCodexSessionId(rawArchiveId);
    if (bareArchiveId) {
      const localId = codexProfileIdentity(`codex:${bareArchiveId}`, profile).sessionId;
      if (typeof state.forgetCodexProcessExit === "function"
        && state.forgetCodexProcessExit(localId)) {
        clearCodexSessionTracking(localId);
        retired = true;
      }
    }
    return retired;
  }

  function ensureCodexArchiveTracker(profile = defaultCodexProfile) {
    if (!profile) return null;
    const existing = codexArchiveTrackers.get(profile.id);
    if (existing) return existing;
    if (typeof loadCodexArchiveTracker !== "function") return null;
    try {
      const createTracker = loadCodexArchiveTracker();
      const trackerOptions = options.codexArchiveOptions
        && typeof options.codexArchiveOptions === "object"
        ? options.codexArchiveOptions
        : {};
      const tracker = createTracker({
        debugLog,
        now,
        ...trackerOptions,
        ...(!profile.isDefault ? { codexHome: profile.home } : {}),
        getLiveCandidateIds: () => collectLiveLocalCodexCandidates(profile.id),
        onArchiveConfirmed: (rawArchiveId) => handleCodexArchiveConfirmed(profile, rawArchiveId),
      });
      codexArchiveTrackers.set(profile.id, tracker);
      return tracker;
    } catch (err) {
      logWarn("Clawd: Codex archive tracker not started:", err && err.message);
      return null;
    }
  }

  function startCodexArchiveTracker() {
    if (disposed) return null;
    for (const profile of codexProfiles) {
      const tracker = ensureCodexArchiveTracker(profile);
      if (tracker && typeof tracker.start === "function") tracker.start();
    }
    return defaultCodexProfile ? codexArchiveTrackers.get(defaultCodexProfile.id) || null : null;
  }

  function stopCodexArchiveTracker() {
    for (const tracker of codexArchiveTrackers.values()) {
      if (tracker && typeof tracker.stop === "function") tracker.stop();
    }
  }

  function shouldSuppressCodexArchive(rawSessionId, opts = {}) {
    const profileId = typeof opts.codexProfileId === "string"
      ? opts.codexProfileId
      : DEFAULT_CODEX_PROFILE_ID;
    const tracker = codexArchiveTrackers.get(profileId);
    if (!tracker || typeof tracker.isArchived !== "function") return false;
    if (!opts || opts.agentId !== "codex") return false;
    if ((opts.profileId || "local") !== "local") return false;
    if (opts.host || opts.wslDistro) return false;
    const raw = bareCodexSessionId(rawSessionId);
    if (!raw) return false;
    return tracker.isArchived(raw) === true;
  }

  // Official Codex hooks normally close the turn with Stop. If it never arrives,
  // JSONL task_complete can finish a local turn that is still working-like or
  // has a matching compaction hold. Headless sessions only accept idle here:
  // the monitor resolves tracked subagent completions to idle so their rows
  // settle silently.
  // The turn fence drops repeated terminals with the same turn ID. Once the
  // fallback idles a row, it is no longer working-like, so repeated task_complete
  // stays suppressed within the recent official-hook window unless there is a
  // matching compaction hold.
  function shouldAllowCodexJsonlCompletionFallback(sessionId, state, event, turnId, extra) {
    if (event !== "event_msg:task_complete") return false;
    // codex-log-monitor only resolves task_complete to a completion state.
    if (state !== "attention" && state !== "idle") return false;
    const stateRuntime = getStateRuntime();
    const sessions = stateRuntime && stateRuntime.sessions;
    const session = sessions && typeof sessions.get === "function" ? sessions.get(sessionId) : null;
    if (!isLocalCodexSessionRecord(session) || (session.headless && state !== "idle")) return false;
    return CODEX_WORKING_LIKE_STATES.has(session.state)
      || (typeof stateRuntime.hasCodexCompactionHold === "function"
        && stateRuntime.hasCodexCompactionHold(sessionId, {
          turnId, occurredAt: extra && extra.recapOccurredAt,
        }));
  }

  function shouldSuppressCodexLogEvent(sessionId, state, event, turnId = null, extra = null) {
    // Some Codex builds encode WebSearch as a generic function_call. Official
    // hooks do not expose that boundary, so keep this privacy-safe monitor bit
    // on the same fallback path as response_item:web_search_call.
    if (event === "response_item:function_call" && extra && extra.recapIsWebSearch === true) return false;
    if (!CODEX_LOG_EVENTS_COVERED_BY_OFFICIAL_HOOKS.has(event)) return false;
    if (!hasRecentCodexOfficialHookSession(sessionId, turnId)) return false;
    if (shouldAllowCodexJsonlCompletionFallback(sessionId, state, event, turnId, extra)) return false;
    return true;
  }

  function isCodexWebSearchLogBoundary(event, extra) {
    return event === "response_item:web_search_call"
      || (event === "response_item:function_call" && extra && extra.recapIsWebSearch === true);
  }

  // Mirrors the turn fence's start rule: only an explicit task_started, or a
  // synthetic backfill that opens a turn boundary with a turn id, is a new
  // turn. Any other rollout event belongs to the session an official
  // SessionEnd already retired.
  function isCodexJsonlTurnStart(event, extra) {
    if (event === "event_msg:task_started") return true;
    return !!(
      extra
      && extra.syntheticBackfill === true
      && extra.turnBoundaryOpen === true
      && normalizeCodexTurnId(extra.turnId)
    );
  }

  function recordCodexWebSearchRecapOnly(sessionIdentity, sessionOptions, event, extra) {
    if (
      !isCodexWebSearchLogBoundary(event, extra)
      || sessionOptions.recapSuppressed === true
      || !Number.isSafeInteger(sessionOptions.recapOccurredAt)
    ) return false;
    const stateRuntime = getStateRuntime();
    if (!stateRuntime || typeof stateRuntime.recordRecapEventOnly !== "function") return false;
    return stateRuntime.recordRecapEventOnly({
      occurredAt: sessionOptions.recapOccurredAt,
      sessionId: sessionIdentity.sessionId,
      rawSessionId: sessionIdentity.rawSessionId,
      agentId: "codex",
      profileId: sessionIdentity.profileId,
      codexProfileId: sessionOptions.codexProfileId || null,
      event,
      toolUseId: sessionOptions.toolUseId || null,
      recapDedupeId: sessionOptions.recapDedupeId || null,
      recapIsSubagent: sessionOptions.recapIsSubagent === true,
      headless: sessionOptions.headless === true,
      hookSource: "codex-jsonl",
    });
  }

  function updateSessionFromServer(sessionId, state, event, opts = {}) {
    const reportedSessionId = sessionId;
    const profileScope = scopeLocalCodexSession(sessionId, opts);
    if (!profileScope.accepted) return false;
    sessionId = profileScope.sessionId;
    opts = profileScope.opts;
    // Late official hooks for a locally archived task must not recreate an
    // entry. Scoped to the local profile only; remote/WSL are never matched.
    // Decision-bearing permission prompts never reach here for an archived
    // task: the /permission route returns no-decision before any bubble, state
    // or automation is created, so this gate is only a second line of defense.
    if (shouldSuppressCodexArchive(opts && opts.rawSessionId ? opts.rawSessionId : sessionId, {
      agentId: opts && opts.agentId,
      profileId: opts && opts.profileId,
      codexProfileId: opts && opts.codexProfileId,
      host: opts && opts.host,
      wslDistro: opts && opts.wslDistro,
    })) {
      return false;
    }
    // A locally archived/deleted WorkBuddy conversation emits no hook, but a
    // late one may still arrive; re-read workbuddy.db and only drop it while
    // the row is still archived/deleted.
    if (shouldSuppressRetiredWorkBuddy(
      sessionId,
      opts && opts.rawSessionId ? opts.rawSessionId : sessionId,
      opts,
    )) {
      return false;
    }
    const qoderDesktop = inspectQoderDesktopEvent(sessionId, state, event, opts);
    if (qoderDesktop?.suppressed) {
      return false;
    }
    const isLocalOfficialCodexEvent = !!(opts
      && opts.agentId === "codex"
      && opts.hookSource === "codex-official"
      && opts.profileId === "local"
      && !opts.host
      && !opts.wslDistro
      && String(opts.platform || "").trim().toLowerCase() !== "wsl");
    const officialRawThreadId = normalizeDelegatedThread(opts.rawSessionId);
    const codexProfile = codexProfilesById.get(opts.codexProfileId || DEFAULT_CODEX_PROFILE_ID);
    if (isLocalOfficialCodexEvent && officialRawThreadId
      && codexProfileIdentity(officialRawThreadId, codexProfile).sessionId !== reportedSessionId) return false;
    if (isLocalOfficialCodexEvent) {
      if (isCodexInternalThread(opts.codexInternalThread)) {
        // Hidden built-in work: remember the sid so later official
        // events are dropped too, and retire any row opened before recognition.
        rememberCodexInternalThreadSession(sessionId);
        dismissCodexInternalThreadSession(sessionId);
        debugLog(`codex-internal-thread recognize sid=${String(sessionId || "-").replace(/[\r\n]/g, "_")} kind=${opts.codexInternalThread}`);
        return false;
      }
      const internalThreadState = codexInternalThreadSessions.get(sessionId);
      if (internalThreadState === "ended") {
        // Only a fresh lifecycle releases an ended sid. Marked prompts above
        // reactivate suppression instead, and late terminal/work events stay out.
        if (event === "SessionStart" || event === "UserPromptSubmit") {
          forgetCodexInternalThreadSession(sessionId);
        } else {
          return false;
        }
      } else if (internalThreadState === "active") {
        if (event === "SessionEnd") {
          // Keep FIFO order, and let the first SessionEnd flow through normally
          // (a no-op without a row).
          codexInternalThreadSessions.set(sessionId, "ended");
        } else {
          return false;
        }
      }
    }
    if (opts && opts.agentId === "codex" && opts.hookSource === "codex-official") {
      markCodexOfficialHookSession(sessionId, opts.turnId);
      if (isLocalOfficialCodexEvent) {
        recordCodexTurnIdCapture(sessionId, "official", event, opts.turnId);
        const fenceDecision = codexTurnFence.observe({
          sessionId,
          source: "official",
          event,
          state,
          turnId: opts.turnId,
        });
        if (!fenceDecision.accept) {
          if (fenceDecision.reason === "duplicate-terminal") {
            const stateRuntime = getStateRuntime();
            stateRuntime?.releaseCodexCompactionOnTerminal?.(sessionId, event, {
              turnId: opts.turnId, occurredAt: now(),
            });
          }
          return false;
        }
        // A fresh official lifecycle proves the same raw id is live again, so
        // release the tombstone left by an earlier SessionEnd — the new turn's
        // rollout must be able to rebuild the row.
        if (event === "SessionStart" || event === "UserPromptSubmit") {
          clearCodexSessionEndTombstone(sessionId);
        }
      }
    }
    const stateRuntime = getStateRuntime();
    const sessions = stateRuntime && stateRuntime.sessions;
    const officialChildTerminalId = isLocalOfficialCodexEvent && (event === "Stop" || event === "Interrupt")
      ? normalizeDelegatedThread(opts.rawSessionId || sessions?.get(sessionId)?.rawSessionId)
      : null;
    const sessionBeforeUpdate = event === "SessionEnd" && sessions && typeof sessions.get === "function"
      ? sessions.get(sessionId)
      : null;
    if (isLocalOfficialCodexEvent && event === "SessionStart" && state === "idle"
      && shouldHoldRetiredCodexInitialization(sessionId, opts, stateRuntime)) {
      // agent-exit retired the row but not this open turn. Initialization is
      // not new activity: stash its process/focus metadata on the recovery
      // record until real progress restores the row and reattaches it.
      const heldTurnId = normalizeCodexTurnId(opts.turnId)
        || codexTurnFence.getSnapshot(sessionId)?.currentTurnId;
      stateRuntime.retainCodexInitializationForRecovery?.(sessionId, {
        ...opts, turnId: heldTurnId,
      });
      debugLog(`codex-initialization defer-retired sid=${String(sessionId).replace(/[\r\n]/g, "_")}`);
      return true;
    }
    // Initialization can arrive after the fallback already accepted this turn.
    // Keep its real phase/clock; valid initialization metadata still belongs to
    // the conversation. New/closed owners and compaction keep their lifecycle path.
    const preserveCodexInitialization = isLocalOfficialCodexEvent
      && event === "SessionStart" && state === "idle"
      && shouldPreserveCodexInitialization(sessionId, opts, stateRuntime);
    // An Interrupt closes a turn without providing a completion to display.
    // Keep the fence and child cleanup, but do not create a card for a turn
    // that has no current session record.
    const orphanCodexInterrupt = isLocalOfficialCodexEvent && event === "Interrupt" && state === "idle"
      && typeof sessions?.has === "function" && !sessions.has(sessionId);
    kiroDesktop.onHook(sessionId, event, opts);
    let result = false;
    if (orphanCodexInterrupt) {
      // The accepted event proves hooks are arriving, even without a row.
      stateRuntime.endStartupRecovery?.();
      stateRuntime.releaseCodexCompactionOnTerminal?.(sessionId, event, {
        turnId: opts.turnId, occurredAt: now(),
      });
    } else if (preserveCodexInitialization) {
      result = stateRuntime.updateCodexInitializationMetadata(sessionId, opts);
    } else {
      result = updateSession(sessionId, state, event, opts);
    }
    if (opts.agentId === "copilot-cli") copilotTerminalWait.onHook(sessionId, event, opts);
    if (officialChildTerminalId
      && codexProfileIdentity(officialChildTerminalId, codexProfile).sessionId === sessionId) {
      // The official turn fence above has accepted this terminal. The monitor
      // also matches the child's own open turn before releasing its parent's
      // projection; a parent's ordinary Stop never ends its running children.
      codexMonitors.get(codexProfile?.id)?.endSubagentTurn?.(officialChildTerminalId, opts.turnId);
    }
    if (isLocalCodexSessionRecord(opts)) {
      if (event === "SessionEnd") {
        pendingCodexChildren.delete(sessionId);
        const endedChildId = normalizeDelegatedThread(opts.rawSessionId || sessionBeforeUpdate?.rawSessionId);
        if (endedChildId) {
          const endedProfile = codexProfilesById.get(
            opts.codexProfileId || sessionBeforeUpdate?.codexProfileId || DEFAULT_CODEX_PROFILE_ID
          );
          if (endedProfile) {
            const monitor = codexMonitors.get(endedProfile.id);
            monitor?.endSubagent?.(endedChildId);
            monitor?.endSubagentsOfParent?.(endedChildId);
            const childKey = codexProfileIdentity(endedChildId, endedProfile).sessionId;
            for (const [parentId, children] of pendingCodexChildren) {
              children.delete(childKey);
              if (!children.size) pendingCodexChildren.delete(parentId);
            }
          }
        }
      }
      else flushPendingCodexChildren(sessionId);
    }
    // Tombstone only a local Codex row this official SessionEnd actually
    // deleted. A row kept alive for a replyable completion mapping (state.js
    // treats that end as a no-op) must not be tombstoned.
    if (
      event === "SessionEnd"
      && isLocalCodexSessionRecord(sessionBeforeUpdate)
      && sessions
      && typeof sessions.get === "function"
      && !sessions.get(sessionId)
    ) {
      rememberCodexSessionEndTombstone(sessionId);
    }
    maybeCaptureGhosttyTerminalId(sessionId, event, opts);
    if (qoderDesktop) enrichQoderSessionTitle(sessionId, event, opts, qoderDesktop);
    enrichWorkBuddySessionTitle(sessionId, event, opts);
    return result;
  }

  function shouldHoldRetiredCodexInitialization(sessionId, opts, stateRuntime) {
    if (!isAgentEnabled("codex") || !stateRuntime
      || typeof stateRuntime.hasRecoverableCodexProcessExit !== "function"
      || stateRuntime.sessions?.has(sessionId)
      || opts.headless || opts.subagentId || opts.subagentType || opts.recapIsSubagent) return false;
    const owner = codexTurnFence.getSnapshot(sessionId);
    const turnId = normalizeCodexTurnId(opts.turnId) || owner?.currentTurnId;
    return !!owner && !owner.terminalLatch && !!turnId && owner.currentTurnId === turnId
      && stateRuntime.hasRecoverableCodexProcessExit(sessionId, {
        turnId, transcriptPath: opts.transcriptPath, allowMissingInitializerPath: true,
      });
  }

  function shouldPreserveCodexInitialization(sessionId, opts, stateRuntime) {
    if (!stateRuntime || typeof stateRuntime.updateCodexInitializationMetadata !== "function") return false;
    const session = stateRuntime.sessions?.get(sessionId);
    if (!isLocalCodexSessionRecord(session) || session.headless
      || opts.headless || opts.subagentId || opts.subagentType || opts.recapIsSubagent
      || !CODEX_WORKING_LIKE_STATES.has(session.state)
      || session.requiresCompletionAck === true) return false;
    const owner = codexTurnFence.getSnapshot(sessionId);
    const turnId = normalizeCodexTurnId(opts.turnId);
    if (!owner || owner.terminalLatch
      || (turnId && turnId !== owner.currentTurnId)) return false;
    // SessionStart is an existing compaction finish signal. Do not bypass it
    // merely because the underlying turn remains open during the sweep.
    if (stateRuntime.hasCodexCompactionHold?.(sessionId)) return false;
    return true;
  }

  function localWorkBuddySession(sessionId) {
    if (disposed || !isAgentEnabled("workbuddy")) return null;
    const state = getStateRuntime();
    const session = state && state.sessions && state.sessions.get(sessionId);
    return session && session.agentId === "workbuddy" && (session.profileId || "local") === "local"
      && !session.host && !session.wslDistro && !session.headless ? session : null;
  }

  function enrichWorkBuddySessionTitle(sessionId, event, opts) {
    if (opts.agentId !== "workbuddy" || (opts.profileId || "local") !== "local"
      || opts.host || opts.wslDistro || opts.headless) return;
    if (event === "SessionEnd") {
      workBuddySessionTitleTracker.clear(sessionId);
      return;
    }
    const session = localWorkBuddySession(sessionId);
    if (!session) return;
    const input = {
      sessionId,
      rawSessionId: session.rawSessionId || opts.rawSessionId || sessionId,
      cwd: session.cwd,
      transcriptPath: session.transcriptPath || null,
    };
    if (event === "SessionStart") {
      // WorkBuddy 5.6.x emits a SessionStart on every turn (source=resume).
      workBuddySessionTitleTracker.beginTurn(input);
      return;
    }
    workBuddySessionTitleTracker.track(input);
  }

  function localQoderSession(sessionId) {
    if (disposed || !isAgentEnabled("qoder")) return null;
    const state = getStateRuntime();
    const session = state && state.sessions && state.sessions.get(sessionId);
    return isLocalQoderSession(session) ? session : null;
  }

  function isQoderDesktopSession(session) {
    return !disposed && isAgentEnabled("qoder") && isLocalQoderSession(session)
      && qoderDesktopTitleTracker.hasDesktopRow(session.rawSessionId);
  }

  function noteQoderExternalTitle(sessionId, title) {
    const session = localQoderSession(sessionId);
    if (!session || !title) return;
    qoderSessionTitleTracker.noteExternalTitle(session.rawSessionId || sessionId, title);
  }

  function updateSessionMetadataFromServer(sessionId, opts = {}) {
    const profileScope = scopeLocalCodexSession(sessionId, opts);
    if (!profileScope.accepted) return false;
    sessionId = profileScope.sessionId;
    opts = profileScope.opts;
    const state = getStateRuntime();
    const accepted = !!(state && typeof state.updateSessionMetadata === "function"
      && state.updateSessionMetadata(sessionId, opts));
    if (accepted) noteQoderExternalTitle(sessionId, opts.sessionTitle);
    return accepted;
  }

  function enrichQoderSessionTitle(sessionId, event, opts, { rawSessionId, reading }) {
    // A new lifecycle must invalidate work from an earlier --resume of this id.
    if (event === "SessionStart" || event === "SessionEnd") {
      qoderSessionTitleTracker.clear(rawSessionId, { preserveExternalTitle: event === "SessionStart" });
      qoderDesktopTitleTracker.clear(sessionId);
    }
    if (event === "SessionEnd") return;
    const session = localQoderSession(sessionId);
    if (!session) return;
    // The DB observer may run on any hook event; its poll window bounds reads.
    // Track before the external-title shortcut so DB title/usage still start
    // if a future hook begins carrying session_title.
    qoderDesktopTitleTracker.track({
      sessionId,
      rawSessionId,
      transcriptPath: session.transcriptPath,
      reading,
    });
    if (opts.sessionTitle) {
      noteQoderExternalTitle(sessionId, opts.sessionTitle);
      return;
    }
    if (!QODER_TITLE_EVENTS.has(event) || !session.transcriptPath) return;
    const transcriptPath = session.transcriptPath;
    qoderSessionTitleTracker.resolve({ event, sessionId: rawSessionId, transcriptPath }).then((title) => {
      const live = localQoderSession(sessionId);
      if (!title || !live || live.transcriptPath !== transcriptPath
        || qoderSessionTitleTracker.getTitle(rawSessionId) !== title) return;
      const state = getStateRuntime();
      if (state && typeof state.updateSessionMetadata === "function") {
        state.updateSessionMetadata(sessionId, { sessionTitle: title });
      }
    }).catch(() => {});
  }

  function sweepQoderDesktopSessions() {
    if (disposed || !isAgentEnabled("qoder")) return;
    const state = getStateRuntime();
    if (!state || !state.sessions) return;
    const rows = [];
    for (const [sessionId, session] of state.sessions) {
      if (isLocalQoderSession(session)) {
        rows.push({ sessionId, rawSessionId: session.rawSessionId, transcriptPath: session.transcriptPath });
      }
    }
    qoderDesktopTitleTracker.sweep(rows);
  }

  function maybeCaptureGhosttyTerminalId(sessionId, event, opts = {}) {
    if (typeof captureGhosttyTerminalId !== "function") return false;
    if (!sessionId || opts.host || opts.ghosttyTerminalId || !opts.sourcePid || !opts.cwd) return false;
    if (event !== "SessionStart" && event !== "UserPromptSubmit") return false;
    return captureGhosttyTerminalId({ sourcePid: opts.sourcePid, cwd: opts.cwd }, (terminalId) => {
      if (!terminalId) return;
      const state = getStateRuntime();
      if (!state || typeof state.updateSessionFocusMetadata !== "function") return;
      state.updateSessionFocusMetadata(String(sessionId), {
        sourcePid: opts.sourcePid,
        ghosttyTerminalId: terminalId,
      });
    });
  }

  function startMonitorForAgent(agentId, intent = {}) {
    if (agentId === "kiro-desktop") {
      if (!disposed && intent.integrationInstalled === true) kiroDesktop.start();
      return;
    }
    // Caller (Settings pre-commit enable/install, or startup) has already
    // decided to start; re-reading the persisted gate here races the settings
    // store write. Match the existing monitor.start() semantics.
    if (disposed) return;
    if (agentId === "claude-desktop") {
      if (!claudeDesktopMonitor) {
        const Monitor = options.ClaudeDesktopMonitor || require("../agents/claude-desktop-monitor").ClaudeDesktopMonitor;
        claudeDesktopMonitor = new Monitor((sid, state, event, meta = {}) => {
          if (disposed || !isAgentEnabled(agentId)) return;
          const identity = resolveSessionIdentity(`${agentId}:${sid}`, "local");
          const sessionOpts = {
            agentId, profileId: identity.profileId, rawSessionId: identity.rawSessionId,
            recapSuppressed: true,
          };
          // Cowork conversation title from the local metadata; absent → the
          // existing title (if any) is kept by the state machine.
          if (typeof meta.title === "string" && meta.title) sessionOpts.sessionTitle = meta.title;
          updateSession(identity.sessionId, state, event, sessionOpts);
        });
      }
      claudeDesktopMonitor.start();
      return;
    }
    if (agentId !== "codex") return;
    for (const profile of codexProfiles) createCodexLogMonitor(profile);
    startCodexMonitors();
    startCodexArchiveTracker();
  }

  function stopMonitorForAgent(agentId) {
    if (agentId === "kiro-desktop") { kiroDesktop.stop(); return; }
    if (agentId === "claude-desktop") {
      if (claudeDesktopMonitor) claudeDesktopMonitor.stop();
      return;
    }
    if (agentId !== "codex") return;
    for (const monitor of codexMonitors.values()) monitor.stop();
    pendingCodexChildren.clear();
    getStateRuntime()?.clearCodexSubagentActivities?.();
    stopCodexArchiveTracker();
  }

  function callServer(method, ...args) {
    const server = getServer();
    return server && typeof server[method] === "function" ? server[method](...args) : false;
  }

  function syncIntegrationForAgent(agentId, optionsArg) {
    return callServer("syncIntegrationForAgent", agentId, optionsArg);
  }

  function repairIntegrationForAgent(agentId, optionsArg) {
    return callServer("repairIntegrationForAgent", agentId, optionsArg);
  }

  function stopIntegrationForAgent(agentId) {
    return callServer("stopIntegrationForAgent", agentId);
  }

  function touchLocalCodexUserInputActivity(sessionId, activity) {
    if (!activity || activity.userInputReplay === true
      || !Number.isSafeInteger(activity.recapOccurredAt)
      || activity.recapOccurredAt < 0 || activity.recapOccurredAt > now() + 1500) return false;
    const snapshot = codexTurnFence.getSnapshot(sessionId);
    const turnId = normalizeCodexTurnId(activity.turnId);
    // An idless observer cannot prove it belongs to a known active turn.
    if (snapshot && snapshot.currentTurnId && !turnId) return false;
    const decision = codexTurnFence.observe({
      sessionId, source: "jsonl", event: "CodexUserInputActivity", state: "working",
      turnId,
    });
    if (!decision.accept) return false;
    const state = getStateRuntime();
    return !!(
      state
      && typeof state.touchSessionActivity === "function"
      && state.touchSessionActivity(sessionId, {
        agentId: "codex",
        profileId: "local",
        localOnly: true,
        reviveIdle: true,
      })
    );
  }

  function touchLocalCodexProgress(sessionId, activityState, activity, event) {
    if (!activity || activity.headless === true
      || !CODEX_WORKING_LIKE_STATES.has(activityState)
      || !Number.isSafeInteger(activity.recapOccurredAt)
      || activity.recapOccurredAt < 0 || activity.recapOccurredAt > now() + 1500) return false;
    const state = getStateRuntime();
    const session = state?.sessions?.get(sessionId);
    if (session && (!isLocalCodexSessionRecord(session) || session.headless
      || (session.state === "idle" && !Number.isFinite(session.codexWorkingTimeoutAt)))) return false;
    if (session) {
      const lastActivityAt = session.state === "idle"
        ? session.codexWorkingTimeoutActivityAt : session.updatedAt;
      if (!Number.isFinite(lastActivityAt) || activity.recapOccurredAt < lastActivityAt) return false;
    }
    const snapshot = codexTurnFence.getSnapshot(sessionId);
    const turnId = normalizeCodexTurnId(activity.turnId);
    // Only the already accepted current turn can refresh/revive its row.
    // Never create an owner from a stray model record or a late closed turn.
    if (!turnId || !snapshot || snapshot.terminalLatch
      || snapshot.currentTurnId !== turnId) return false;
    // Without a row this progress can only be a process-exit restore. Decide
    // that before observe(), whose LRU touch could otherwise evict another
    // session's closed-turn tombstone for a row that never comes back.
    if (!session && (event === "event_msg:guardian_assessment"
      || typeof state?.canRestoreCodexProcessExit !== "function"
      || !state.canRestoreCodexProcessExit(sessionId, {
        turnId, transcriptPath: activity.transcriptPath, activityState, now: activity.recapOccurredAt,
      }))) return false;
    const decision = codexTurnFence.observe({
      sessionId, source: "jsonl", event: "CodexLiveProgress", state: activityState, turnId,
    });
    if (!decision.accept) return false;
    if (event !== "event_msg:guardian_assessment"
      && typeof state?.acceptCodexLiveProcessProgress === "function"
      && state.acceptCodexLiveProcessProgress(sessionId, {
        turnId, transcriptPath: activity.transcriptPath, activityState, now: activity.recapOccurredAt,
      })) {
      const restored = state.sessions?.get(sessionId);
      // A process-exit restore also recreates presentation admission. Let an
      // optional delegated-child monitor re-declare only its own live children.
      if (!session && isLocalCodexSessionRecord(restored) && !restored.headless) {
        codexMonitors.get(restored.codexProfileId || DEFAULT_CODEX_PROFILE_ID)
          ?.refreshSubagentsOfParent?.(restored.rawSessionId || sessionId);
      }
      return true;
    }
    if (!session) return false;
    return typeof state.touchSessionActivity === "function" && state.touchSessionActivity(sessionId, {
      agentId: "codex", profileId: "local", localOnly: true, reviveIdle: true,
      activityState, onlyWorkingTimeout: true, now: activity.recapOccurredAt,
    });
  }

  function uninstallIntegrationForAgent(agentId) {
    return callServer("uninstallIntegrationForAgent", agentId);
  }

  function clearSessionsByAgent(agentId) {
    if (agentId === "workbuddy") {
      workBuddySessionTitleTracker.clear();
      clearRetiredWorkBuddySessions();
    }
    if (agentId === "codex") {
      resetLocalCodexLifecycleTracking();
      stopCodexArchiveTracker();
    }
    if (agentId === "qoder") {
      qoderSessionTitleTracker.clear?.();
      qoderDesktopTitleTracker.clear();
    }
    const state = getStateRuntime();
    return state && typeof state.clearSessionsByAgent === "function"
      ? state.clearSessionsByAgent(agentId)
      : 0;
  }

  function dismissPermissionsByAgent(agentId, options) {
    const perm = getPermissionRuntime();
    const state = getStateRuntime();
    const removed = perm && typeof perm.dismissPermissionsByAgent === "function"
      ? perm.dismissPermissionsByAgent(agentId, options)
      : 0;
    // Kimi keeps a state-side permission hold for passive notifications; when
    // an agent is disabled, dismissing the bubble must release that hold too.
    if (agentId === "kimi-cli" && state && typeof state.disposeAllKimiPermissionState === "function") {
      const disposed = state.disposeAllKimiPermissionState();
      if (disposed && typeof state.resolveDisplayState === "function" && typeof state.setState === "function") {
        const resolved = state.resolveDisplayState();
        state.setState(resolved, state.getSvgOverride ? state.getSvgOverride(resolved) : undefined);
      }
    }
    return removed;
  }

  function createCodexLogMonitor(profile) {
    if (!profile || codexMonitors.has(profile.id)) return codexMonitors.get(profile && profile.id) || null;
    try {
      const CodexLogMonitor = loadCodexLogMonitor();
      const originalCodexAgent = loadCodexAgent();
      const codexAgent = {
        ...originalCodexAgent,
        logConfig: {
          ...(originalCodexAgent && originalCodexAgent.logConfig || {}),
          sessionDir: path.join(profile.home, "sessions"),
        },
      };
      const monitor = new CodexLogMonitor(codexAgent, (sid, state, event, extra) => {
        const sessionIdentity = codexProfileIdentity(sid, profile);
        const sessionId = sessionIdentity.sessionId;
        // Subscription quota is account state, not session state: it goes
        // to the session-independent per-source store (null host = this
        // machine), never into updateSession opts — see state.js
        // updateAccountQuota and src/state-account-quota.js.
        const sessionOptions = {
          ...buildCodexMonitorSessionOptions(extra, { includeHeadless: true, includeRecap: true }),
          profileId: sessionIdentity.profileId,
          rawSessionId: sessionIdentity.rawSessionId,
          ...getCodexProfileSessionFields(profile),
        };
        const accountQuotas = normalizeCodexMonitorAccountQuotas(extra);
        recordCodexTurnIdCapture(sessionId, "jsonl", event, extra && extra.turnId);
        const annotateCodexAccountQuota = () => {
          if (!accountQuotas) return;
          const stateRuntime = getStateRuntime();
          if (stateRuntime && typeof stateRuntime.updateAccountQuota === "function") {
            stateRuntime.updateAccountQuota(profile.quotaSource, {
              ...accountQuotas,
              ...(!profile.isDefault ? { displayHost: profile.label } : {}),
            });
          }
        };
        const annotateCodexMetadata = ({ includePlanProgress = true } = {}) => {
          let planProgressAllowed = includePlanProgress
            && Object.prototype.hasOwnProperty.call(sessionOptions, "planProgress");
          const planTurnId = normalizeCodexTurnId(sessionOptions.planProgressTurnId);
          const fenceSnapshot = codexTurnFence.getSnapshot(sessionId);
          // Stop clears currentTurnId but retains the just-closed turn in the
          // terminal latch. Plan metadata may update that turn, never reopen it.
          const ownerTurnId = fenceSnapshot
            && (fenceSnapshot.currentTurnId || (fenceSnapshot.terminalLatch && fenceSnapshot.terminalLatch.turnId));
          if (planProgressAllowed) {
            if (!planTurnId || (fenceSnapshot && ownerTurnId !== planTurnId)) {
              planProgressAllowed = false;
            }
          }
          const stateRuntime = getStateRuntime();
          // JSONL runs on this machine. Never annotate a WSL/remote Codex row
          // that reused the same raw session ID as a local transcript.
          const existing = stateRuntime?.sessions?.get(sessionId);
          if (planProgressAllowed && existing && !isLocalCodexSessionRecord(existing)) {
            planProgressAllowed = false;
          }
          if (!sessionOptions.contextUsage && !planProgressAllowed) return false;
          if (!stateRuntime || typeof stateRuntime.updateSessionMetadata !== "function") return false;
          return stateRuntime.updateSessionMetadata(sessionId, {
            contextUsage: sessionOptions.contextUsage,
            ...(planProgressAllowed
              ? {
                planProgress: sessionOptions.planProgress,
                planProgressTurnId: planTurnId,
                expectedAgentId: "codex",
              }
              : {}),
          });
        };
        if (isCodexMonitorMetadataOnlyEvent(event, extra)) {
          if (event === "session_index:title") {
            const stateRuntime = getStateRuntime();
            if (stateRuntime && typeof stateRuntime.updateSessionMetadata === "function") {
              const existing = stateRuntime.sessions && stateRuntime.sessions.get(sessionId);
              if (existing && (existing.host || existing.wslDistro)) return;
              stateRuntime.updateSessionMetadata(sessionId, {
                expectedAgentId: "codex",
                sessionTitle: sessionOptions.sessionTitle,
              });
            }
          } else {
            annotateCodexMetadata();
            annotateCodexAccountQuota();
          }
          return;
        }
        // Positive archive evidence: drop the lifecycle without recreating the
        // card, but keep session-independent quota/context ingestion intact.
        if (shouldSuppressCodexArchive(sessionIdentity.rawSessionId, {
          agentId: "codex",
          profileId: sessionIdentity.profileId,
          codexProfileId: profile.id,
        })) {
          annotateCodexMetadata({ includePlanProgress: false });
          annotateCodexAccountQuota();
          return;
        }
        // Official SessionEnd already retired this local Codex row. A rollout
        // poll that began before the teardown can still emit the tail of the
        // old turn; drop anything but the start of a new turn so the row is not
        // rebuilt. Quota/context are session-independent and stay ingested.
        const tombstoned = hasCodexSessionEndTombstone(sessionId);
        const tombstoneTurnStart = tombstoned && isCodexJsonlTurnStart(event, extra);
        if (tombstoned && !tombstoneTurnStart) {
          annotateCodexMetadata({ includePlanProgress: false });
          annotateCodexAccountQuota();
          return;
        }
        const fenceDecision = codexTurnFence.observe({
          sessionId,
          source: "jsonl",
          event,
          state,
          turnId: extra && extra.turnId,
          syntheticBackfill: extra && extra.syntheticBackfill === true,
          turnBoundaryOpen: extra && extra.turnBoundaryOpen === true,
        });
        if (!fenceDecision.accept) {
          if (fenceDecision.reason === "duplicate-terminal") {
            const stateRuntime = getStateRuntime();
            // The local rollout monitor must not release presentation owned
            // by a remote/WSL session that happens to share its raw id.
            if (isLocalCodexSessionRecord(stateRuntime?.sessions?.get(sessionId))) {
              stateRuntime.releaseCodexCompactionOnTerminal?.(sessionId, event, {
                turnId: extra && extra.turnId, occurredAt: extra && extra.recapOccurredAt,
              });
            }
          }
          if (
            fenceDecision.reason === "closed-turn-id"
            || fenceDecision.reason === "terminal-latch"
          ) {
            recordCodexWebSearchRecapOnly(sessionIdentity, sessionOptions, event, extra);
          }
          annotateCodexMetadata({
            includePlanProgress: ["closed-turn-id", "terminal-latch", "duplicate-terminal"]
              .includes(fenceDecision.reason),
          });
          annotateCodexAccountQuota();
          return;
        }
        // Only a fence-accepted new turn releases the tombstone: a late start
        // for an already-closed turn is rejected above and must keep it.
        if (tombstoneTurnStart) clearCodexSessionEndTombstone(sessionId);
        if (shouldSuppressCodexLogEvent(sessionId, state, event, extra && extra.turnId, extra)) {
          annotateCodexMetadata();
          annotateCodexAccountQuota();
          return;
        }
        clearCodexNotifyBubbles(sessionId, `codex-state-transition:${state}`);
        updateSession(sessionId, state, event, sessionOptions);
        flushPendingCodexChildren(sessionId);
        annotateCodexAccountQuota();
      }, {
        ...(profile.id === DEFAULT_CODEX_PROFILE_ID ? {} : { codexDir: profile.home }),
        classifier: profile.id === DEFAULT_CODEX_PROFILE_ID
          ? localCodexSubagentClassifier
          : createCodexProfileScopedClassifier(codexSubagentClassifier, profile),
        // Local production monitors share this host's boot boundary.
        // Direct monitor fixtures can inject a deterministic value explicitly.
        bootTimeMs: options.localCodexBootTimeMs,
        onSubagentActivity: (rawParentId, activity) => {
          const releasing = activity?.phase === "stop";
          // Teardown must release its previously admitted evidence even after
          // disable/dispose has closed the admission gate.
          if (!releasing && (disposed || !isAgentEnabled("codex") || codexAgent.capabilities?.subagent !== true)) return;
          if (!releasing && dropClosedCodexChildActivity(activity, profile)) return;
          const parent = codexProfileIdentity(rawParentId, profile);
          const childKey = codexProfileIdentity(activity.childId, profile).sessionId;
          const state = getStateRuntime();
          const session = state?.sessions?.get(parent.sessionId);
          prunePendingCodexChildren();
          const pending = pendingCodexChildren.get(parent.sessionId);
          if (activity.phase === "stop") {
            if (pending?.get(childKey)?.turnId === activity.turnId) pending.delete(childKey);
            if (pending && !pending.size) pendingCodexChildren.delete(parent.sessionId);
          }
          if (!releasing && (hasCodexSessionEndTombstone(parent.sessionId)
            || shouldSuppressCodexArchive(parent.rawSessionId, {
              agentId: "codex", profileId: parent.profileId, codexProfileId: profile.id,
            }))) return;
          if (!session) {
            const prior = pending?.get(childKey);
            if (activity.phase === "start" || (activity.phase === "activity" && prior?.turnId === activity.turnId)) {
              if ((!pending && pendingCodexChildren.size >= 200) || (pending?.size >= 200 && !prior)) return;
              const children = pending || new Map();
              // Preserve start semantics until the actual parent is admitted.
              children.set(childKey, { ...activity, phase: "start" });
              pendingCodexChildren.set(parent.sessionId, children);
            }
            return;
          }
          if (!isLocalCodexSessionRecord(session) || session.headless) return;
          // This callback has already passed the monitor's child-own lifecycle
          // fence. It must never observe the child's turn under the parent id,
          // clear a parent bubble, or carry child plan/process/recap metadata.
          state.updateCodexSubagentActivity?.(parent.sessionId, activity);
        },
        onActivity: (sid, activityState, event, activity) => {
          if (disposed || !isAgentEnabled("codex")) return;
          const sessionIdentity = codexProfileIdentity(sid, profile);
          if (shouldSuppressCodexArchive(sessionIdentity.rawSessionId, {
            agentId: "codex", profileId: sessionIdentity.profileId, codexProfileId: profile.id,
          }) || hasCodexSessionEndTombstone(sessionIdentity.sessionId)
            || isCodexInternalThreadSession(sessionIdentity.sessionId)) return;
          touchLocalCodexProgress(sessionIdentity.sessionId, activityState, activity, event);
        },
        onUserInputRequest: (sid, request, extra) => {
          const sessionIdentity = codexProfileIdentity(sid, profile);
          const sessionId = sessionIdentity.sessionId;
          if (shouldSuppressCodexArchive(sessionIdentity.rawSessionId, {
            agentId: "codex",
            profileId: sessionIdentity.profileId,
            codexProfileId: profile.id,
          })) return;
          // A live blocking question proves the turn is still active even when
          // the Desktop app has emitted no ordinary lifecycle hook during a
          // long model/network-retry segment. Never creates a missing session.
          touchLocalCodexUserInputActivity(sessionId, extra);
          const shown = showCodexUserInputBubble({
            sessionId,
            callId: request.callId,
            questions: request.questions,
            autoResolutionMs: request.autoResolutionMs,
            ...extra,
            ...getCodexProfileSessionFields(profile),
          });
          if (!shown) return;
          const userInputOptions = buildCodexMonitorSessionOptions(extra, { includeHeadless: true });
          updateSession(sessionId, "notification", "CodexUserInputRequest", {
            ...userInputOptions,
            profileId: sessionIdentity.profileId,
            rawSessionId: sessionIdentity.rawSessionId,
            ...getCodexProfileSessionFields(profile),
            transientPermissionEvent: true,
            // Card/focus recovery is independent of accepted activity. Only
            // the fenced touch above may extend the session's lifetime, and
            // this UI event must never enter recap with receipt time.
            recapSuppressed: true,
          });
          // On startup, replay's metadata-only snapshot arrives before the
          // pending question creates a session. Apply its matching-turn plan
          // only after the question card exists and is still a local row.
          const questionTurnId = normalizeCodexTurnId(userInputOptions.turnId);
          const stateRuntime = getStateRuntime();
          if (questionTurnId && questionTurnId === normalizeCodexTurnId(userInputOptions.planProgressTurnId)
            && Object.prototype.hasOwnProperty.call(userInputOptions, "planProgress")
            && isLocalCodexSessionRecord(stateRuntime?.sessions?.get(sessionId))) {
            stateRuntime.updateSessionMetadata?.(sessionId, {
              expectedAgentId: "codex",
              planProgress: userInputOptions.planProgress,
              planProgressTurnId: questionTurnId,
            });
          }
        },
        onUserInputResolved: (sid, callId, resolution = null) => {
          const sessionId = codexProfileIdentity(sid, profile).sessionId;
          // The correlated function_call_output is also forward progress. It
          // used to close only the card, leaving the stale clock untouched.
          // Terminal cleanup (task_complete / turn_aborted) uses the same card
          // callback but is not forward progress and must never revive work.
          if (!resolution || resolution.source !== "turn-terminal") {
            touchLocalCodexUserInputActivity(sessionId, resolution);
          }
          clearCodexUserInputBubbles(sessionId, callId, "codex-user-input-resolved");
        },
      });
      codexMonitors.set(profile.id, monitor);
      return monitor;
    } catch (err) {
      logWarn(`Clawd: ${profile.label} log monitor not started:`, err && err.message);
      return null;
    }
  }

  function startCodexMonitors() {
    for (const profile of codexProfiles) {
      try {
        codexMonitors.get(profile.id)?.start();
      } catch (err) {
        logWarn(`Clawd: ${profile.label} log monitor not started:`, err && err.message);
      }
    }
  }

  function startCodexLogMonitor() {
    for (const profile of codexProfiles) createCodexLogMonitor(profile);
    if (isAgentEnabled("codex")) startCodexMonitors();
    // The archive observer is independent of the JSONL monitor, so it still
    // starts when the monitor is unavailable.
    if (isAgentEnabled("codex")) startCodexArchiveTracker();
    return codexMonitors.get(DEFAULT_CODEX_PROFILE_ID) || codexMonitors.values().next().value || null;
  }

  function cleanup() {
    disposed = true;
    kiroDesktop.stop();
    copilotTerminalWait.clearAll();
    if (claudeDesktopMonitor) claudeDesktopMonitor.stop();
    workBuddySessionTitleTracker.clear();
    clearRetiredWorkBuddySessions();
    for (const monitor of codexMonitors.values()) {
      if (monitor && typeof monitor.stop === "function") monitor.stop();
    }
    getStateRuntime()?.clearCodexSubagentActivities?.();
    stopCodexArchiveTracker();
    resetLocalCodexLifecycleTracking();
    if (qoderSessionTitleTracker && typeof qoderSessionTitleTracker.clear === "function") {
      qoderSessionTitleTracker.clear();
    }
    qoderDesktopTitleTracker.clear();
  }

  function resetLocalCodexLifecycleTracking() {
    pendingCodexChildren.clear();
    codexTurnFence.clear();
    codexOfficialActivity.clear();
    codexSessionEndTombstones.clear();
    codexInternalThreadSessions.clear();
  }

  return {
    getCopilotTerminalWaitSessionIds: copilotTerminalWait.getPendingSessionIds,
    clearCopilotTerminalWaitSession: copilotTerminalWait.clearSession,
    getKiroDesktopPendingSessionIds: kiroDesktop.getPendingSessionIds,
    isQoderDesktopSession,
    clearKiroDesktopSession: kiroDesktop.clearSession,
    clearKiroDesktopReminderCards: kiroDesktop.clearCards,
    resyncKiroDesktopReminderCards: kiroDesktop.resyncReminderCards,
    getCodexSubagentClassifier: () => codexSubagentClassifier,
    getCodexProfiles: () => codexProfiles.slice(),
    getCodexMonitors: () => new Map(codexMonitors),
    startCodexLogMonitor,
    startMonitorForAgent,
    stopMonitorForAgent,
    syncIntegrationForAgent,
    repairIntegrationForAgent,
    stopIntegrationForAgent,
    uninstallIntegrationForAgent,
    clearSessionsByAgent,
    dismissPermissionsByAgent,
    updateSessionFromServer,
    updateSessionMetadataFromServer,
    markCodexOfficialHookSession,
    shouldSuppressCodexLogEvent,
    shouldSuppressCodexArchive,
    startCodexArchiveTracker,
    stopCodexArchiveTracker,
    getCodexArchiveTracker: () => defaultCodexProfile
      ? codexArchiveTrackers.get(defaultCodexProfile.id) || null
      : null,
    getCodexArchiveTrackers: () => new Map(codexArchiveTrackers),
    getWorkBuddySessionTitleTracker: () => workBuddySessionTitleTracker,
    getQoderDesktopTitleTracker: () => qoderDesktopTitleTracker,
    sweepQoderDesktopSessions,
    resetLocalCodexLifecycleTracking,
    getCodexTurnFenceSnapshot: (sessionId) => codexTurnFence.getSnapshot(sessionId),
    getCodexOfficialActivitySnapshot: (sessionId) => codexOfficialActivity.getSnapshot(sessionId),
    cleanup,
  };
}

createAgentRuntimeMain.CODEX_LOG_EVENTS_COVERED_BY_OFFICIAL_HOOKS = CODEX_LOG_EVENTS_COVERED_BY_OFFICIAL_HOOKS;
createAgentRuntimeMain.CODEX_OFFICIAL_LOG_SUPPRESS_TTL_MS = CODEX_OFFICIAL_LOG_SUPPRESS_TTL_MS;

module.exports = createAgentRuntimeMain;
