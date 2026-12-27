"use strict";
const { isLocalApprovalReminderSession, isTerminalWaitSession } = require("./approval-reminder-session");
const { hasSubagentHoldEvidence } = require("./subagent-lifecycle");

const crypto = require("crypto");
const { claudeProfileLabelFor } = require("../hooks/claude-config-dirs");
const path = require("path");
const { i18n } = require("./i18n");
const { isCodexDesktopOriginator } = require("../hooks/codex-originator");
const { sessionAliasKey } = require("./session-alias");
const { getOpencodeAttachTarget } = require("./opencode-attach-target");
const { getSessionFocusTarget, hasLinuxTabTarget } = require("./session-focus");
const {
  buildLatestLocalCodexProcessIds,
  isSupersededLocalCodexProcessSession,
} = require("./state-session-dedupe");
const { bareCodexSessionId, readCodexThreadName, readCodexThreadNames } = require("../hooks/codex-session-index");
const { isWslSourced } = require("./remote-process-metadata");
const { normalizePlanProgress } = require("../hooks/codex-plan-progress");
const { isCustomApplicationId } = require("./custom-applications");

// ── Session source derivation ────────────────────────────────────────

const WSL_HOST_PREFIX = "wsl:";

function deriveSourceInfo(host) {
  if (typeof host === "string" && host.startsWith(WSL_HOST_PREFIX)) {
    const distro = host.slice(WSL_HOST_PREFIX.length) || "unknown";
    return {
      sourceType: "wsl",
      sourceLabel: distro,
      displayLabel: `WSL: ${distro}`,
    };
  }
  if (typeof host === "string" && host && host !== "local") {
    return {
      sourceType: "ssh",
      sourceLabel: host,
      displayLabel: host,
    };
  }
  return {
    sourceType: "local",
    sourceLabel: "",
    displayLabel: "",
  };
}

const EVENT_LABEL_KEYS = {
  PostToolBatch: "eventLabelPostToolBatch",
  SessionStart: "eventLabelSessionStart",
  SessionEnd: "eventLabelSessionEnd",
  UserPromptSubmit: "eventLabelUserPromptSubmit",
  UserPromptExpansion: "eventLabelUserPromptSubmit",
  PreToolUse: "eventLabelPreToolUse",
  PostToolUse: "eventLabelPostToolUse",
  PostToolUseFailure: "eventLabelPostToolUseFailure",
  AfterAgent: "eventLabelAfterAgent",
  Stop: "eventLabelStop",
  StopFailure: "eventLabelStopFailure",
  ApiError: "eventLabelApiError",
  SubagentStart: "eventLabelSubagentStart",
  SubagentStop: "eventLabelSubagentStop",
  PreCompress: "eventLabelPreCompress",
  PreCompact: "eventLabelPreCompact",
  PostCompact: "eventLabelPostCompact",
  Notification: "eventLabelNotification",
  Elicitation: "eventLabelElicitation",
  WorktreeCreate: "eventLabelWorktreeCreate",
  "event_msg:task_complete": "eventLabelStop",
  "stale-cleanup": "eventLabelStaleCleanup",
};

// PostCompact intentionally excluded (#406): compaction finishing is not turn
// completion, so it must not raise the "done" badge.
const DONE_EVENTS = new Set(["Stop", "event_msg:task_complete"]);

function isDoneEvent(event) {
  return DONE_EVENTS.has(event);
}

// Defense in depth for every agent title that reaches shared UI snapshots.
// Bidi formatting marks are not HTML injection, but can visually reorder and
// disguise filenames or commands even when renderers use textContent.
const SESSION_TITLE_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u061C\u200E-\u200F\u202A-\u202E\u2066-\u2069]+/g;
const SESSION_TITLE_MAX = 80;

function replaceUnpairedSurrogates(value) {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) {
        result += value[index] + value[index + 1];
        index += 1;
      } else {
        result += "\uFFFD";
      }
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      result += "\uFFFD";
    } else {
      result += value[index];
    }
  }
  return result;
}

function normalizeTitle(value) {
  if (typeof value !== "string") return null;
  const collapsed = replaceUnpairedSurrogates(value)
    .replace(SESSION_TITLE_CONTROL_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!collapsed) return null;
  const characters = Array.from(collapsed);
  return characters.length > SESSION_TITLE_MAX
    ? `${characters.slice(0, SESSION_TITLE_MAX - 1).join("")}\u2026`
    : collapsed;
}

function sessionUpdatedAt(session) {
  const updatedAt = Number(session && session.updatedAt);
  return Number.isFinite(updatedAt) ? updatedAt : 0;
}

// A persisted session counts as "in progress" when it is non-headless and its
// stored state is anything other than idle/sleeping (mirrors deriveSessionBadge's
// "running" semantics). One-shot visuals like attention/notification are
// normally stored as idle by updateSession(); permission prompts stay awake by
// preserving the prior working/thinking state.
function isSessionInProgress(session) {
  if (!session || session.headless) return false;
  if (session.state === "idle" || session.state === "sleeping") return false;
  return true;
}

function deriveSessionBadge(session) {
  if (!session) return "idle";
  if (session.state !== "idle" && session.state !== "sleeping") return "running";
  if (session.state === "sleeping") return "idle";
  if (session.requiresCompletionAck === true) return "done";
  const events = Array.isArray(session.recentEvents) ? session.recentEvents : [];
  const latest = events.length ? events[events.length - 1] : null;
  const latestEvent = latest && latest.event;
  if (latestEvent === "StopFailure" || latestEvent === "PostToolUseFailure" || latestEvent === "ApiError") return "interrupted";
  if (isDoneEvent(latestEvent)) return "done";
  return "idle";
}

const MANUAL_UNREAD_BLOCKED_EVENTS = new Set([
  "Elicitation",
  "PermissionRequest",
  "CodexUserInputRequest",
]);

function canMarkSessionUnread(session, options = {}) {
  if (!session || session.headless === true || session.state === "sleeping") return false;
  const badge = options.badge || deriveSessionBadge(session);
  if (badge !== "done" && badge !== "idle") return false;
  if (Number.isSafeInteger(options.activeSubagentCount) && options.activeSubagentCount > 0) return false;
  if (hasSubagentHoldEvidence(session)) return false;
  if (Number.isFinite(session.claudeBackgroundSubagentHoldAt) && session.claudeBackgroundSubagentHoldAt > 0) {
    return false;
  }
  if (options.pendingAttention === true || options.waitingForInput === true || options.kimiPermissionHeld === true) {
    return false;
  }
  const state = session.state || "idle";
  const effectiveState = options.effectiveState || state;
  if (state === "notification" || effectiveState === "notification") return false;
  const events = Array.isArray(session.recentEvents) ? session.recentEvents : [];
  const latestRawEvent = options.latestRawEvent !== undefined
    ? options.latestRawEvent
    : (events.length ? events[events.length - 1]?.event : null);
  if (MANUAL_UNREAD_BLOCKED_EVENTS.has(latestRawEvent)) return false;
  return true;
}

function getDisplayLastEvent(session, recentEvents) {
  const latestEvent = recentEvents.length ? recentEvents[recentEvents.length - 1] : null;
  if (!(session && session.requiresCompletionAck === true)) return latestEvent;
  for (let i = recentEvents.length - 1; i >= 0; i--) {
    const event = recentEvents[i];
    if (event && isDoneEvent(event.event)) return event;
  }
  return latestEvent;
}

function isEndedSessionBadge(badge) {
  return badge === "done" || badge === "interrupted";
}

function shouldAutoClearDetachedSession(session, badge, options = {}) {
  if (options.sessionHudCleanupDetached !== true) return false;
  if (!session || session.headless || session.state !== "idle" || session.agentPid) return false;
  // A WSL session's sourcePid is a Linux PID that can alias a live process on
  // the Windows host. Never probe it (or hide the session) on that basis.
  if (isWslSourced({ wslDistro: session.wslDistro, host: session.host })) return false;
  if (!session.pidReachable || !session.sourcePid) return false;
  if (!isEndedSessionBadge(badge)) return false;
  const isProcessAlive = typeof options.isProcessAlive === "function"
    ? options.isProcessAlive
    : () => true;
  return !isProcessAlive(session.sourcePid);
}

function getSessionAliasEntry(id, sessionLike, sessionAliases = {}) {
  const rawSessionId = (sessionLike && sessionLike.rawSessionId) || id;
  const scopedAliasKey = sessionAliasKey(
    sessionLike && sessionLike.host,
    sessionLike && sessionLike.agentId,
    rawSessionId,
    {
      cwd: sessionLike && sessionLike.cwd,
      profileId: sessionLike && sessionLike.profileId,
      codexProfileId: sessionLike && sessionLike.codexProfileId,
    }
  );
  if (scopedAliasKey && sessionAliases[scopedAliasKey]) return sessionAliases[scopedAliasKey];

  // Read-only fallback for aliases written before profile-scoped keys.
  const legacyAliasKey = sessionAliasKey(
    sessionLike && sessionLike.host,
    sessionLike && sessionLike.agentId,
    rawSessionId
  );
  if (sessionLike && sessionLike.codexProfileId && sessionLike.codexProfileId !== "default") return null;
  if (legacyAliasKey && legacyAliasKey !== scopedAliasKey) return sessionAliases[legacyAliasKey] || null;
  return legacyAliasKey ? sessionAliases[legacyAliasKey] : null;
}

function getEffectiveSessionTitle(id, sessionLike, options = {}) {
  const readThreadName = typeof options.readCodexThreadName === "function"
    ? options.readCodexThreadName
    : readCodexThreadName;
  if (sessionLike && sessionLike.agentId === "codex" && !sessionLike.host
    && (!sessionLike.codexProfileId || sessionLike.codexProfileId === "default")) {
    const threadName = normalizeTitle(readThreadName((sessionLike && sessionLike.rawSessionId) || id));
    if (threadName) return threadName;
  }
  return normalizeTitle(sessionLike && sessionLike.sessionTitle);
}

// Agents whose sessions can run inside an app-managed workspace directory whose
// leaf is an opaque internal ID (e.g. "mqgw60jiigjsjcid"). For those, the
// cwd basename fallback below would put that ID in the HUD, Dashboard
// and session menu, so it is skipped and the shortened session id wins instead.
//
// Deliberately an agent↔path PAIRING, not two independent checks: the pattern
// only suppresses the basename when the session actually belongs to that agent.
// Another agent working inside the same directory keeps its basename, because
// for it that directory is just an ordinary cwd the user chose.
//
// `agentId` is the reliable signal; `sessionPrefix` covers snapshot shapes that
// carry only the namespaced session id (older persisted sessions, and menu
// callers that pass an id without the full session object).
const INTERNAL_WORKSPACE_AGENTS = Object.freeze([
  Object.freeze({
    agentId: "qoderwork",
    sessionPrefix: "qoderwork:",
    // ~/.qoderwork/workspace/<id>
    cwdPattern: /\/\.qoderwork\/workspace\/[^/]+$/,
  }),
  Object.freeze({
    agentId: "qwenwork",
    sessionPrefix: "qwenwork:",
    // ~/.QwenWorkCN/workspace/<id> — the directory is created case-preserving
    // as ".QwenWorkCN". Windows and default macOS volumes are commonly
    // case-insensitive, while macOS can also use case-sensitive APFS; accept
    // spelling variants without making filesystem sensitivity an assumption.
    cwdPattern: /\/\.qwenworkcn\/workspace\/[^/]+$/i,
  }),
]);

function isInternalWorkspaceCwd(id, sessionLike, cwd) {
  const agentId = sessionLike && sessionLike.agentId;
  // Hook payloads are not required to normalize cwd. Strip one or more
  // trailing separators before matching so an opaque workspace leaf is not
  // exposed merely because QwenWork/QoderWork reported a directory form.
  const posixCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  for (const entry of INTERNAL_WORKSPACE_AGENTS) {
    const belongsToAgent = agentId === entry.agentId
      || (!agentId && typeof id === "string" && id.startsWith(entry.sessionPrefix));
    if (!belongsToAgent) continue;
    if (entry.cwdPattern.test(posixCwd)) return true;
  }
  return false;
}

// Display-only folder label shared by every snapshot consumer. Keep the raw
// cwd on the snapshot for focus/open-folder actions, but do not make each UI or
// outbound integration rediscover which agent-owned workspace leaves are
// opaque implementation ids.
function sessionDisplayFolder(id, sessionLike) {
  const cwd = sessionLike && sessionLike.cwd;
  if (!cwd || typeof cwd !== "string" || isInternalWorkspaceCwd(id, sessionLike, cwd)) {
    return "";
  }
  // Session metadata can cross operating-system boundaries (for example a
  // Windows agent reported to a macOS/Linux Clawd). Select the path dialect
  // from the value instead of the host, while preserving backslashes that
  // are legal characters in a POSIX path component.
  const windowsPath = /^[A-Za-z]:[\\/]/.test(cwd) || /^([\\/])\1/.test(cwd);
  const cwdBasename = windowsPath
    ? path.win32.basename(cwd)
    : path.posix.basename(cwd);
  return cwdBasename || "";
}

// The server prefixes custom agent session ids with `<customId>:` so separate
// applications cannot overwrite each other's sessions. That namespace is an
// isolation detail, not a name the user chose, so drop it before shortening.
function stripCustomApplicationNamespace(displayId, agentId) {
  const sep = displayId.indexOf(":");
  if (sep < 0) return displayId;
  const namespace = displayId.slice(0, sep);
  if (!isCustomApplicationId(namespace)) return displayId;
  if (agentId && agentId !== namespace) return displayId;
  const stripped = displayId.slice(sep + 1);
  return stripped.trim() ? stripped : displayId;
}

function shortenSessionIdForDisplay(value, sessionLike) {
  if (value === null || value === undefined) return value;
  let displayId = String(value);
  const agentId = sessionLike && sessionLike.agentId;
  for (const entry of INTERNAL_WORKSPACE_AGENTS) {
    if (!displayId.startsWith(entry.sessionPrefix)) continue;
    if (agentId && agentId !== entry.agentId) continue;
    const stripped = displayId.slice(entry.sessionPrefix.length);
    // Placeholder ids can arrive as the bare namespace (for example when an
    // adapter reports only whitespace and the server trims it). Keep the
    // namespace fallback instead of turning the display title into an empty
    // string that leaks the long canonical session key into UI consumers.
    if (stripped.trim()) displayId = stripped;
    break;
  }
  displayId = stripCustomApplicationNamespace(displayId, agentId);
  return displayId.length > 6 ? `${displayId.slice(0, 6)}..` : displayId;
}

function buildDisplaySessionTag(canonicalSessionId) {
  if (typeof canonicalSessionId !== "string") return "";
  const trimmed = canonicalSessionId.trim();
  if (!trimmed) return "";
  return crypto.createHash("sha256").update(trimmed).digest("hex").slice(0, 10);
}

function getEntryDisplaySessionTag(entry) {
  if (entry && typeof entry.displaySessionTag === "string" && entry.displaySessionTag) {
    return entry.displaySessionTag;
  }
  return buildDisplaySessionTag(entry && entry.id);
}

function sessionDisplayTitle(id, sessionLike, sessionAliases = {}, options = {}) {
  const alias = getSessionAliasEntry(id, sessionLike, sessionAliases);
  if (alias && typeof alias.title === "string" && alias.title) return alias.title;
  const title = getEffectiveSessionTitle(id, sessionLike, options);
  if (title) return title;
  // An unnamed Desktop thread is still a separate session. Keep its project
  // context plus a stable tag without borrowing prompt content as a chat name.
  // Official child state is normalized to headless before reaching snapshots.
  const source = sessionLike && sessionLike.codexSource;
  const sourceName = typeof source === "string" ? source.trim().toLowerCase() : "";
  if (sessionLike && sessionLike.agentId === "codex"
    && isCodexDesktopOriginator(sessionLike.codexOriginator)
    && !sessionLike.host && !isWslSourced(sessionLike)
    && (!sessionLike.profileId || sessionLike.profileId === "local")
    && !sessionLike.headless
    && (source == null || typeof source === "string")
    && !["cli", "codex-cli", "codex-tui", "exec", "internal", "subagent", "agent-subagent"].includes(sourceName)) {
    const tag = buildDisplaySessionTag(id);
    if (tag) {
      const folder = normalizeTitle(sessionDisplayFolder(id, sessionLike));
      if (folder) return `${folder} · ${tag}`;
      const translated = typeof options.t === "function" ? options.t("sessionCodexUntitled") : null;
      const template = typeof translated === "string" && translated.includes("{tag}")
        ? translated : i18n.en.sessionCodexUntitled;
      return template.replace("{tag}", tag);
    }
  }
  const folder = sessionDisplayFolder(id, sessionLike);
  if (folder) return folder;
  const rawSessionId = (sessionLike && sessionLike.rawSessionId) || id;
  return shortenSessionIdForDisplay(rawSessionId, sessionLike);
}

function sessionMenuComparator(a, b, statePriority = {}) {
  const pa = statePriority[a.state] || 0;
  const pb = statePriority[b.state] || 0;
  if (pb !== pa) return pb - pa;
  return sessionUpdatedAt(b) - sessionUpdatedAt(a);
}

function sessionUpdatedAtComparator(a, b) {
  const byTime = sessionUpdatedAt(b) - sessionUpdatedAt(a);
  if (byTime !== 0) return byTime;
  return String(a.id).localeCompare(String(b.id));
}

// CodeBuddy sessions sort as one group by its latest activity so active work
// does not sink below other sessions. Within the group, first-seen order is
// fixed so parallel tasks alternating reports do not swap rows.
function codebuddyFirstSeenAt(entry) {
  return Number.isFinite(entry.firstSeenAt) && entry.firstSeenAt > 0
    ? entry.firstSeenAt
    : sessionUpdatedAt(entry);
}

function codebuddyDashboardUpdatedAt(entries) {
  let latest = -Infinity;
  for (const entry of entries) {
    if (entry.agentId === "codebuddy") latest = Math.max(latest, sessionUpdatedAt(entry));
  }
  return latest;
}

function createSessionDashboardComparator(codebuddyUpdatedAt) {
  return (a, b) => {
    const aCodeBuddy = a.agentId === "codebuddy";
    const bCodeBuddy = b.agentId === "codebuddy";
    if (aCodeBuddy && bCodeBuddy) {
      const byFirstSeen = codebuddyFirstSeenAt(b) - codebuddyFirstSeenAt(a);
      return byFirstSeen || String(a.id).localeCompare(String(b.id));
    }
    if (aCodeBuddy !== bCodeBuddy) {
      // Group members are ordered by firstSeenAt, not id, so falling through to
      // id order against an outsider could make the comparator cyclic.
      const otherUpdatedAt = sessionUpdatedAt(aCodeBuddy ? b : a);
      const groupFirst = codebuddyUpdatedAt >= otherUpdatedAt;
      return aCodeBuddy === groupFirst ? -1 : 1;
    }
    return sessionUpdatedAtComparator(a, b);
  };
}

function sortForDashboard(entries) {
  return entries.slice().sort(createSessionDashboardComparator(codebuddyDashboardUpdatedAt(entries)));
}

// Desktop apps can reopen a previous conversation on launch and report only a
// SessionStart before the user touches it. That row is real — the Dashboard
// still lists and opens it — but it must not reach the HUD until the first
// action clears the marker.
//   - DSH desktop reopens the last conversation on launch.
//   - Kimi Code desktop restores the last viewed conversation on launch, and
//     opening an old conversation from the sidebar does the same; both only
//     send a SessionStart.
//   - Copilot (the CLI, or the runtime inside VS Code) sends a sessionStart
//     when a conversation is opened or restored; the row stays out of the HUD
//     until the user acts.
const AWAITING_ACTIVITY_AGENTS = new Set(["deepseek-harness", "kimi-cli", "copilot-cli"]);

function isSessionAwaitingActivity(session) {
  return !!session
    && AWAITING_ACTIVITY_AGENTS.has(session.agentId)
    && session.awaitingActivity === true;
}

// A submit-only Desktop thread can send Interrupt shortly before SessionEnd.
// Both opt-ins must be set. Only continue a collapse that the HUD has already
// applied to this exact turn; never hide a previously visible interruption.
const HUD_INTERRUPT_GRACE_MS = 2200;
const SHORT_SUBMIT_MAX_MS = 30000;

function retainCollapsedSubmit(id, session, badge, options) {
  if (options.sessionHudHideActiveCodexEphemeral !== true
      || options.sessionHudHideCompletedCodexEphemeral !== true
      || badge !== "idle" || session?.state !== "idle" || session.agentId !== "codex"
      || session.codexClientEphemeral !== true || !Array.isArray(session.recentEvents)
      || session.recentEvents.length !== 2 || session.requiresCompletionAck
      || hasSubagentHoldEvidence(session)) return false;
  const [submit, interrupt] = session.recentEvents;
  if (submit?.event !== "UserPromptSubmit" || submit.state !== "thinking"
      || interrupt?.event !== "Interrupt" || interrupt.state !== "idle"
      || !Number.isFinite(interrupt.at) || !Number.isFinite(submit.at)
      || interrupt.at < submit.at || interrupt.at - submit.at > SHORT_SUBMIT_MAX_MS) return false;

  const previous = options.previousHudSessions?.find(entry => entry.id === id);
  if (previous?.hudHiddenByPreference !== true || previous.codexClientEphemeral !== true
      || previous.hasAlias || previous.sessionTitle || previous.pendingAttention
      || previous.activeSubagentCount > 0) return false;
  const prior = previous.lastEvent;
  const sameTurn = (previous.state === "thinking" && prior?.rawEvent === "UserPromptSubmit" && prior.at === submit.at)
    || (previous.state === "idle" && prior?.rawEvent === "Interrupt" && prior.at === interrupt.at);
  // The state layer owns the grace timer, so the hold ends after real elapsed
  // time even when the system clock changes. Without it nothing is held.
  // Asking starts that timer, so ask only after every other check has passed.
  return sameTurn && options.claimInterruptGrace?.(id, interrupt.at) === true;
}

// An opt-in HUD presentation preference, not internal-source classification or
// session retirement. Keep every canonical entry available to other consumers.
function shouldHideCodexEphemeralFromHud(id, session, badge, options = {}, holdInterrupt = false) {
  const hideCompleted = options.sessionHudHideCompletedCodexEphemeral === true
    && session?.state === "idle" && badge === "done";
  const hideActive = options.sessionHudHideActiveCodexEphemeral === true
    && (session?.state === "thinking" || session?.state === "working");
  if (!hideCompleted && !hideActive && !holdInterrupt) return false;
  const originator = session && (session.codexOriginator || session.originator);
  const source = typeof session?.codexSource === "string" ? session.codexSource.trim().toLowerCase() : "";
  if (!session
      || session.agentId !== "codex" || session.codexClientEphemeral !== true
      // Native macOS hooks can report typed ephemeral without an originator.
      // This display fact must not manufacture Desktop dedupe/automation identity.
      || (originator && !isCodexDesktopOriginator(originator))
      || ["cli", "exec", "mcp", "internal", "subagent", "agent-subagent"].includes(source)
      || (session.profileId || "local") !== "local" || session.host
      || session.wslDistro || String(session.platform || "").trim().toLowerCase() === "wsl" || session.headless
      || session.subagentId || session.subagentType || session.recapIsSubagent) return false;
  if (session.transcriptPath != null
      && (typeof session.transcriptPath !== "string" || session.transcriptPath.trim())) return false;
  const events = Array.isArray(session.recentEvents) ? session.recentEvents : [];
  const lastEvent = events.at(-1)?.event;
  if (hideCompleted && !isDoneEvent(lastEvent)) return false;
  // A request can arrive before the pending-permission snapshot catches up.
  // Never collapse the active row while it is asking the user for a decision.
  if (hideActive && (session.requiresCompletionAck === true
      || hasSubagentHoldEvidence(session)
      || ["PermissionRequest", "CodexUserInputRequest", "Elicitation", "Notification", "StopFailure", "PostToolUseFailure", "ApiError", "Interrupt"].includes(lastEvent))) return false;
  return !(options.pendingPermissionSessionIds instanceof Set
    && options.pendingPermissionSessionIds.has(id));
}

// Share the strict active-only policy with the pet without applying the
// independent completed-row HUD option to completion animations.
function shouldHideActiveCodexEphemeral(id, session, options = {}) {
  return shouldHideCodexEphemeralFromHud(id, session, deriveSessionBadge(session), {
    ...options, sessionHudHideCompletedCodexEphemeral: false,
  });
}

// "work" / "personal" chip for local Claude sessions when Clawd manages more
// than one Claude config folder. Remote and WSL sessions report folders on
// another machine, which the local list cannot name.
function deriveSessionClaudeProfileLabel(session, claudeConfigDirs) {
  if (!session || session.agentId !== "claude-code" || session.host || session.wslDistro) return "";
  return claudeProfileLabelFor(session.claudeConfigDir || null, claudeConfigDirs);
}

function buildSessionSnapshotEntry(id, session, sessionAliases = {}, options = {}) {
  const alias = getSessionAliasEntry(id, session, sessionAliases);
  const recentEvents = Array.isArray(session && session.recentEvents)
    ? session.recentEvents
    : [];
  const latestEvent = getDisplayLastEvent(session, recentEvents);
  const rawEvent = latestEvent && latestEvent.event ? latestEvent.event : null;
  const eventAt = Number(latestEvent && latestEvent.at);
  const badge = deriveSessionBadge(session);
  const getAgentIconUrl = typeof options.getAgentIconUrl === "function"
    ? options.getAgentIconUrl
    : () => null;
  const resolveAgentDisplayName = typeof options.resolveAgentDisplayName === "function"
    ? options.resolveAgentDisplayName
    : () => "";
  const agentId = (session && session.agentId) || null;
  const planProgress = agentId === "codex" ? normalizePlanProgress(session && session.planProgress) : null;
  const state = (session && session.state) || "idle";
  const isLocalSession = !session.headless && !session.host && !session.wslDistro
    && session.platform !== "wsl"
    && (session.profileId || "local") === "local";
  const localPresentation = isLocalSession
    && (agentId === "codex" || agentId === "qoder" || isLocalApprovalReminderSession(session));
  const canPresent = isLocalSession && typeof options.getSessionPresentation === "function";
  let presentation = (localPresentation || isTerminalWaitSession(session))
    && typeof options.getSessionPresentation === "function"
    ? options.getSessionPresentation(id) : null;
  if ((agentId === "claude-code" || agentId === "deepseek-harness") && canPresent) {
    // #1326: a local Claude/DSH session only takes the pending-attention part
    // (its read-only question card), so its row shows the same "needs input"
    // state as a Codex question. Without a card the snapshot shape is unchanged.
    // pendingAttention overrides hiddenByExistingReason below, so a detached
    // row with a card becomes visible again while cleanup detached is on.
    const candidate = options.getSessionPresentation(id);
    if (candidate && candidate.pendingAttention === true) presentation = { pendingAttention: true };
  }
  const activeSubagentCount = (agentId === "codex" || agentId === "qoder")
    && Number.isSafeInteger(presentation?.activeSubagentCount)
    && presentation.activeSubagentCount > 0 && presentation.activeSubagentCount <= 200
    ? presentation.activeSubagentCount : 0;
  const pendingAttention = presentation?.pendingAttention === true;
  // A local request that still waits for the user (approval, question). It is
  // deliberately not part of `presentation`: the HUD does not read it, so the
  // row it renders is unchanged; only the attention marker consumes it.
  const waitingForInputKey = isLocalSession
    && typeof options.getSessionWaitingForInput === "function"
    ? options.getSessionWaitingForInput(id)
    : null;
  const effectiveState = pendingAttention ? "notification"
    : activeSubagentCount > 0 && presentation.effectiveState === "juggling" ? "juggling" : state;
  // Existing hidden reasons also disable focus (there is nothing to jump to).
  // The awaiting-activity marker is different: it only hides the HUD row, so the
  // Dashboard can still list the conversation and open it on demand.
  const hiddenByExistingReason = shouldAutoClearDetachedSession(session, badge, options)
    || isSupersededLocalCodexProcessSession(id, session, options.latestLocalCodexProcessIds);
  // Positive delegated-work / pending-attention facts keep the parent visible,
  // but do not prove a focus target or change the shared process dedupe policy.
  // An untouched conversation is idle by definition; once it shows activity or a
  // pending question (whose effective state is "notification"), keep it in the HUD.
  const hideAwaitingActivity = isSessionAwaitingActivity(session) && effectiveState === "idle";
  const hiddenFromHud = (hiddenByExistingReason && activeSubagentCount === 0 && !pendingAttention)
    || hideAwaitingActivity;
  const sessionTitle = getEffectiveSessionTitle(id, session, options);
  const holdInterrupt = !alias?.title && !sessionTitle && !pendingAttention && !activeSubagentCount
    && retainCollapsedSubmit(id, session, badge, options);
  const hudHiddenByPreference = shouldHideCodexEphemeralFromHud(id, session, badge, options, holdInterrupt);
  const startupRecovered = !!(session && session.startupRecovered === true);
  const focusTarget = session && !session.headless && !startupRecovered && state !== "sleeping" && !hiddenByExistingReason
    ? getSessionFocusTarget({ ...(session || {}), id }, {
      osPlatform: options.focusHostPlatform || options.osPlatform,
      getSessionFocusAvailability: options.getSessionFocusAvailability,
    })
    : { canFocus: false, type: null, url: null };
  const source = deriveSourceInfo(session && session.host);
  const automationRecord = options.sessionAutomationRecord || null;
  const automationIdentity = session && session.sessionAutomationIdentity;
  const canConfigureSessionAutomation = !!(
    automationIdentity
    && automationIdentity.eligible === true
    && agentId
  );
  const globalAutomationMode = options.permissionAutomationMode === "auto-tools"
    || options.permissionAutomationMode === "unattended"
    ? options.permissionAutomationMode
    : "off";
  const kimiPermissionHeld = options.kimiPermissionHoldSessionIds instanceof Set
    && options.kimiPermissionHoldSessionIds.has(id);
  const manuallyUnread = !!(session && session.manuallyUnread === true);
  const manuallyUnreadAt = manuallyUnread && Number.isFinite(session && session.manuallyUnreadAt)
    ? session.manuallyUnreadAt
    : null;
  const canMarkUnread = canMarkSessionUnread(session, {
    badge,
    effectiveState,
    activeSubagentCount,
    pendingAttention,
    waitingForInput: !!waitingForInputKey,
    kimiPermissionHeld,
  });
  return {
    id,
    profileId: (session && session.profileId) || "local",
    rawSessionId: (session && session.rawSessionId) || id,
    displaySessionTag: buildDisplaySessionTag(id),
    agentId,
    agentName: resolveAgentDisplayName(agentId),
    iconUrl: getAgentIconUrl(agentId),
    state,
    ...(presentation ? { effectiveState, activeSubagentCount, pendingAttention } : {}),
    ...(waitingForInputKey ? { waitingForInput: true, waitingForInputKey } : {}),
    startupRecovered,
    badge,
    hiddenFromHud,
    hudHiddenByPreference,
    hasAlias: !!(alias && typeof alias.title === "string" && alias.title),
    sessionTitle,
    displayTitle: sessionDisplayTitle(id, session, sessionAliases, options),
    displayFolder: sessionDisplayFolder(id, session),
    cwd: (session && session.cwd) || "",
    updatedAt: sessionUpdatedAt(session),
    ...(agentId === "codebuddy" && Number.isFinite(session.firstSeenAt) && session.firstSeenAt > 0
      ? { firstSeenAt: session.firstSeenAt } : {}),
    // Quota/context freshness (statusline metadata POSTs, which do not bump
    // updatedAt). Excluded from sessionSnapshotSignature, like updatedAt.
    metadataUpdatedAt: (session && Number.isFinite(session.metadataUpdatedAt)) ? session.metadataUpdatedAt : null,
    sourcePid: (session && session.sourcePid) || null,
    wtHwnd: (session && session.wtHwnd) || null,
    editor: (session && session.editor) || null,
    // Beside editor because it feeds the same decision: both mark a host whose
    // terminal-tab switch lands after the window focus is confirmed, which
    // src/telegram-direct-send.js has to wait out before pasting.
    orcaPaneKey: (session && session.orcaPaneKey) || null,
    // Recalculation only needs to know a pane/tab can be selected; raw targets
    // stay out of the snapshot.
    hasPaneFocusTarget: hasLinuxTabTarget(session, {
      osPlatform: options.focusHostPlatform || options.osPlatform,
    }),
    canFocus: focusTarget.canFocus === true,
    focusUnavailableReason: focusTarget.reason || null,
    canOpenInTerminal: !!getOpencodeAttachTarget(session, options.platform || process.platform),
    focusTarget: focusTarget.type ? { type: focusTarget.type, url: focusTarget.url || null } : null,
    host: (session && session.host) || null,
    wslDistro: (session && session.wslDistro) || null,
    claudeConfigDir: (session && session.claudeConfigDir) || null,
    claudeProfileLabel: deriveSessionClaudeProfileLabel(session, options.claudeConfigDirs),
    sourceType: source.sourceType,
    sourceLabel: source.sourceLabel,
    sourceDisplayLabel: source.displayLabel,
    headless: !!(session && session.headless),
    platform: (session && session.platform) || null,
    model: (session && session.model) || null,
    provider: (session && session.provider) || null,
    codexOriginator: (session && session.codexOriginator) || null,
    codexSource: (session && session.codexSource) || null,
    ...(session && session.codexProfileId && session.codexProfileId !== "default"
      ? {
        codexProfileId: session.codexProfileId,
        codexProfileLabel: session.codexProfileLabel || session.codexProfileId,
      }
      : {}),
    ...(planProgress ? { planProgress } : {}),
    ...(session && typeof session.codexClientEphemeral === "boolean"
      ? { codexClientEphemeral: session.codexClientEphemeral } : {}),
    dshCarrier: (session && session.dshCarrier) || null,
    codebuddyClient: (session && session.codebuddyClient) || null,
    contextUsage: snapshotContextUsage(session),
    assistantLastOutput: (session && typeof session.assistantLastOutput === "string")
      ? session.assistantLastOutput
      : null,
    assistantLastOutputTruncated: !!(session && session.assistantLastOutputTruncated === true),
    lastEvent: latestEvent ? {
      labelKey: rawEvent ? (EVENT_LABEL_KEYS[rawEvent] || null) : null,
      rawEvent,
      at: Number.isFinite(eventAt) ? eventAt : 0,
    } : null,
    // Lifecycle flag for the Dashboard "Mark read" button visibility (PR2).
    // ackedAt stays internal — only the boolean reaches renderers.
    requiresCompletionAck: !!(session && session.requiresCompletionAck === true),
    // In-memory manual unread reminder, strictly independent of requiresCompletionAck.
    manuallyUnread,
    manuallyUnreadAt,
    canMarkUnread,
    sessionAutomationMode: automationRecord ? automationRecord.mode : null,
    sessionAutomationGrantId: automationRecord ? automationRecord.grantId : null,
    sessionAutomationEffectiveMode: automationRecord
      ? automationRecord.mode
      : globalAutomationMode,
    canConfigureSessionAutomation,
    sessionAutomationDisabledReason: canConfigureSessionAutomation
      ? null
      : (
          automationIdentity && typeof automationIdentity.reason === "string"
            ? automationIdentity.reason
            : "identity-not-verified"
        ),
    // Keep this final so a HUD-only preference field added by another feature
    // cannot overwrite the verified activity/attention visibility veto.
    ...(activeSubagentCount > 0 || pendingAttention ? { hudHiddenByPreference: false } : {}),
  };
}

function snapshotContextUsage(session) {
  const usage = session && session.contextUsage;
  if (!usage || typeof usage !== "object") return null;
  const used = Number(usage.used);
  const usedKnown = Number.isFinite(used) && used >= 0;
  const percent = Number(usage.percent);
  const percentKnown = Number.isFinite(percent);
  if (!usedKnown && !percentKnown) return null;
  const out = {};
  if (usedKnown) out.used = used;
  const limit = Number(usage.limit);
  if (Number.isFinite(limit) && limit > 0) out.limit = limit;
  if (percentKnown) out.percent = Math.max(0, Math.min(100, Math.round(percent)));
  if (usage.source === "claude" || usage.source === "codex" || usage.source === "antigravity" || usage.source === "opencode" || usage.source === "workbuddy" || usage.source === "qoder") out.source = usage.source;
  return out;
}

function normalizeSessionsIterable(sessions) {
  if (!sessions) return [];
  if (sessions instanceof Map) return sessions.entries();
  if (typeof sessions[Symbol.iterator] === "function") return sessions;
  return [];
}

function buildSessionSnapshot(sessions, options = {}) {
  let readThreadName = options.readCodexThreadName;
  if (typeof readThreadName !== "function") {
    const localCodexSessionIds = [];
    for (const [id, session] of normalizeSessionsIterable(sessions)) {
      if (session && session.agentId === "codex" && !session.host
        && (!session.codexProfileId || session.codexProfileId === "default")) {
        localCodexSessionIds.push(session.rawSessionId || id);
      }
    }
    const threadNames = readCodexThreadNames(localCodexSessionIds);
    readThreadName = (id) => threadNames.get(bareCodexSessionId(id)) || null;
  }
  const entries = [];
  const sessionAliases = options.sessionAliases && typeof options.sessionAliases === "object"
    ? options.sessionAliases
    : {};
  const latestLocalCodexProcessIds = buildLatestLocalCodexProcessIds(sessions);
  const automationRecords = Array.isArray(options.sessionAutomationRecords)
    ? options.sessionAutomationRecords
    : [];
  const automationByIdentity = new Map(automationRecords.map((record) => [
    `${record.agentId}\u0000${record.sessionId}`,
    record,
  ]));
  const matchedAutomationGrantIds = new Set();
  for (const [id, session] of normalizeSessionsIterable(sessions)) {
    const automationRecord = automationByIdentity.get(
      `${session && session.agentId ? session.agentId : ""}\u0000${id}`
    ) || null;
    if (automationRecord) matchedAutomationGrantIds.add(automationRecord.grantId);
    entries.push(buildSessionSnapshotEntry(id, session, sessionAliases, {
      ...options,
      readCodexThreadName: readThreadName,
      latestLocalCodexProcessIds,
      sessionAutomationRecord: automationRecord,
    }));
  }

  const activityEntries = entries.slice().sort(sessionUpdatedAtComparator);
  const dashboardEntries = sortForDashboard(entries);
  const menuEntries = entries.slice().sort((a, b) => sessionMenuComparator(a, b, options.statePriority));
  const orderedIds = dashboardEntries.map((entry) => entry.id);
  const menuOrderedIds = menuEntries.map((entry) => entry.id);
  const hudEntries = dashboardEntries.filter((entry) =>
    !entry.headless && entry.state !== "sleeping" && !entry.hiddenFromHud && !entry.hudHiddenByPreference
  );
  // The summary's "last session" still follows live activity even though
  // CodeBuddy rows move only as one group and keep their first-seen order
  // within it while those tasks alternate tools.
  const lastHudSession = activityEntries.find(entry =>
    !entry.headless && entry.state !== "sleeping" && !entry.hiddenFromHud && !entry.hudHiddenByPreference
  ) || null;

  const groupMap = new Map();
  // Activity order puts remote hosts by their own latest activity; local is pulled first below.
  for (const entry of activityEntries) {
    const host = entry.host || "";
    if (!groupMap.has(host)) {
      const displayHost = entry.sourceDisplayLabel || host;
      groupMap.set(host, { entries: [], displayHost });
    }
    groupMap.get(host).entries.push(entry);
  }
  const groups = [];
  if (groupMap.has("")) {
    const g = groupMap.get("");
    groups.push({
      host: "",
      ids: sortForDashboard(g.entries).map((entry) => entry.id),
      displayHost: "",
    });
  }
  for (const [host, g] of groupMap) {
    if (!host) continue;
    groups.push({
      host,
      ids: sortForDashboard(g.entries).map((entry) => entry.id),
      displayHost: g.displayHost,
    });
  }

  const lastSession = activityEntries[0] || null;
  return {
    sessions: entries,
    groups,
    orderedIds,
    menuOrderedIds,
    hudTotalNonIdle: hudEntries.length,
    hudLastSessionId: lastHudSession ? lastHudSession.id : null,
    hudLastTitle: lastHudSession ? lastHudSession.displayTitle : null,
    lastSessionId: lastSession ? lastSession.id : null,
    lastTitle: lastSession ? lastSession.displayTitle : null,
    // Session-independent per-source account quota (src/state-account-quota.js).
    // Injected by the caller so this module stays a pure sessions mapper.
    // Deep-cloned at this boundary: the snapshot must stay immutable even if
    // a caller retains and mutates the array it passed in (the store's own
    // snapshot() already clones, but this API must not depend on that).
    accountQuota: Array.isArray(options.accountQuota)
      ? JSON.parse(JSON.stringify(options.accountQuota))
      : [],
    // Provider icons for the quota strip (same agent icons the session rows
    // use, resolved via the injected accessor). Static per run — excluded
    // from the snapshot signature.
    quotaAgentIcons: (() => {
      const iconFor = typeof options.getAgentIconUrl === "function"
        ? options.getAgentIconUrl
        : () => null;
      return {
        antigravityQuota: iconFor("antigravity-cli"),
        claudeQuota: iconFor("claude-code"),
        codexQuota: iconFor("codex"),
        kimiQuota: iconFor("kimi-cli"),
        deepseekQuota: iconFor("deepseek-harness"),
      };
    })(),
    sessionAutomationOrphans: automationRecords
      .filter((record) => !matchedAutomationGrantIds.has(record.grantId))
      .map((record) => ({
        agentId: record.agentId,
        sessionId: record.sessionId,
        mode: record.mode,
        sessionAutomationGrantId: record.grantId,
        displayLabel: record.displayLabel || record.sessionId.slice(-24),
        createdAt: record.createdAt,
      })),
  };
}

function getActiveSessionAliasKeys(sessions) {
  const keys = new Set();
  for (const [id, session] of normalizeSessionsIterable(sessions)) {
    const key = sessionAliasKey(
      session && session.host,
      session && session.agentId,
      (session && session.rawSessionId) || id,
      {
        cwd: session && session.cwd,
        profileId: session && session.profileId,
        codexProfileId: session && session.codexProfileId,
      }
    );
    if (key) keys.add(key);
  }
  return keys;
}

function sessionSnapshotSignature(snapshot) {
  // HUD picks expanded rows by recent activity, while CodeBuddy's orderedIds
  // keeps a fixed first-seen order inside its group.
  const activityOrderedIds = (snapshot.sessions || [])
    .slice()
    .sort(sessionUpdatedAtComparator)
    .map((entry) => entry.id);
  return JSON.stringify({
    orderedIds: snapshot.orderedIds,
    activityOrderedIds,
    menuOrderedIds: snapshot.menuOrderedIds,
    hudTotalNonIdle: snapshot.hudTotalNonIdle,
    hudLastSessionId: snapshot.hudLastSessionId,
    hudLastTitle: snapshot.hudLastTitle,
    lastSessionId: snapshot.lastSessionId,
    lastTitle: snapshot.lastTitle,
    // Account quota participates as groups + lastSeenAt: updatedAt moves
    // exactly when its group changes (change-detected in the store) so it
    // would be redundant, but lastSeenAt is minute-quantized in the store
    // snapshot and is what keeps freshness labels honest for a reporter
    // that confirms unchanged numbers — its once-a-minute move must reach
    // the renderers, so it must move the signature too.
    accountQuota: (snapshot.accountQuota || []).map((entry) => ({
      sourceKey: entry.sourceKey === undefined ? null : entry.sourceKey,
      host: entry.host,
      antigravityQuota: entry.antigravityQuota
        ? { group: entry.antigravityQuota.group, lastSeenAt: entry.antigravityQuota.lastSeenAt }
        : null,
      claudeQuota: entry.claudeQuota
        ? { group: entry.claudeQuota.group, lastSeenAt: entry.claudeQuota.lastSeenAt }
        : null,
      codexQuota: entry.codexQuota
        ? { group: entry.codexQuota.group, lastSeenAt: entry.codexQuota.lastSeenAt }
        : null,
      codexSparkQuota: entry.codexSparkQuota
        ? { group: entry.codexSparkQuota.group, lastSeenAt: entry.codexSparkQuota.lastSeenAt }
        : null,
      deepseekQuota: entry.deepseekQuota
        ? { group: entry.deepseekQuota.group, lastSeenAt: entry.deepseekQuota.lastSeenAt }
        : null,
      kimiQuota: entry.kimiQuota
        ? { group: entry.kimiQuota.group, lastSeenAt: entry.kimiQuota.lastSeenAt }
        : null,
    })),
    sessions: snapshot.sessions.map((entry) => ({
      id: entry.id,
      profileId: entry.profileId,
      rawSessionId: entry.rawSessionId,
      displaySessionTag: entry.displaySessionTag,
      state: entry.state,
      effectiveState: entry.effectiveState,
      activeSubagentCount: entry.activeSubagentCount,
      pendingAttention: entry.pendingAttention,
      waitingForInput: entry.waitingForInput === true,
      waitingForInputKey: entry.waitingForInputKey || null,
      startupRecovered: !!entry.startupRecovered,
      badge: entry.badge,
      hasAlias: entry.hasAlias,
      sessionTitle: entry.sessionTitle,
      displayTitle: entry.displayTitle,
      displayFolder: entry.displayFolder,
      cwd: entry.cwd,
      agentId: entry.agentId,
      agentName: entry.agentName,
      sourcePid: entry.sourcePid,
      wtHwnd: entry.wtHwnd,
      canFocus: entry.canFocus,
      focusUnavailableReason: entry.focusUnavailableReason,
      canOpenInTerminal: entry.canOpenInTerminal,
      focusTarget: entry.focusTarget,
      headless: entry.headless,
      hiddenFromHud: !!entry.hiddenFromHud,
      hudHiddenByPreference: !!entry.hudHiddenByPreference,
      host: entry.host,
      wslDistro: entry.wslDistro,
      claudeConfigDir: entry.claudeConfigDir,
      claudeProfileLabel: entry.claudeProfileLabel,
      platform: entry.platform,
      model: entry.model,
      provider: entry.provider,
      codexOriginator: entry.codexOriginator,
      codexSource: entry.codexSource,
      ...(entry.codexProfileId ? {
        codexProfileId: entry.codexProfileId,
        codexProfileLabel: entry.codexProfileLabel,
      } : {}),
      planProgress: entry.planProgress || null,
      codexClientEphemeral: entry.codexClientEphemeral,
      dshCarrier: entry.dshCarrier,
      codebuddyClient: entry.codebuddyClient,
      contextUsage: entry.contextUsage,
      assistantLastOutput: entry.assistantLastOutput,
      assistantLastOutputTruncated: !!entry.assistantLastOutputTruncated,
      lastEventLabelKey: entry.lastEvent ? entry.lastEvent.labelKey : null,
      lastEventRawEvent: entry.lastEvent ? entry.lastEvent.rawEvent : null,
      lastEventAt: entry.lastEvent ? entry.lastEvent.at : null,
      requiresCompletionAck: !!entry.requiresCompletionAck,
      manuallyUnread: entry.manuallyUnread === true,
      manuallyUnreadAt: Number.isFinite(entry.manuallyUnreadAt) ? entry.manuallyUnreadAt : null,
      canMarkUnread: entry.canMarkUnread === true,
      sessionAutomationMode: entry.sessionAutomationMode,
      sessionAutomationGrantId: entry.sessionAutomationGrantId,
      sessionAutomationEffectiveMode: entry.sessionAutomationEffectiveMode,
      canConfigureSessionAutomation: entry.canConfigureSessionAutomation,
      sessionAutomationDisabledReason: entry.sessionAutomationDisabledReason,
    })),
    sessionAutomationOrphans: snapshot.sessionAutomationOrphans || [],
  });
}

module.exports = {
  HUD_INTERRUPT_GRACE_MS,
  EVENT_LABEL_KEYS,
  INTERNAL_WORKSPACE_AGENTS,
  SESSION_TITLE_MAX,
  isDoneEvent,
  deriveSourceInfo,
  normalizeTitle,
  sessionUpdatedAt,
  isSessionInProgress,
  deriveSessionBadge,
  canMarkSessionUnread,
  shouldAutoClearDetachedSession,
  AWAITING_ACTIVITY_AGENTS,
  isSessionAwaitingActivity,
  shouldHideActiveCodexEphemeral,
  getSessionAliasEntry,
  getEffectiveSessionTitle,
  sessionDisplayFolder,
  sessionDisplayTitle,
  shortenSessionIdForDisplay,
  buildDisplaySessionTag,
  getEntryDisplaySessionTag,
  sessionMenuComparator,
  sessionUpdatedAtComparator,
  buildSessionSnapshotEntry,
  buildSessionSnapshot,
  getActiveSessionAliasKeys,
  sessionSnapshotSignature,
};
