"use strict";

// Only the main process tracks what the user has seen. Session completion
// acknowledgements, the HUD bell and approval state have their own lifetimes.
const RECENT_DONE_UNREAD_MS = 60_000;
const DONE_AGENT_NAMES = Object.freeze({
  codex: "Codex",
  "deepseek-harness": "DeepSeek Harness",
});
// Only these agents end a turn with a native event outside DONE_EVENTS. It
// stays agent-scoped because Antigravity also emits AfterAgent per model call.
const DONE_EVENT_BY_AGENT = Object.freeze({
  "copilot-cli": "agentStop",
  "kiro-cli": "stop",
  "gemini-cli": "AfterAgent",
});

function isHudSession(session) {
  return !!session
    && typeof session.id === "string"
    && session.id.length > 0
    && !session.headless
    && session.state !== "sleeping"
    && !session.hiddenFromHud
    && !session.hudHiddenByPreference;
}

function statusForSession(session) {
  if (session.pendingAttention === true) return "attention";
  if (session.badge === "interrupted") return null;
  if (session.state === "notification" || session.effectiveState === "notification") return "attention";
  // An ordinary approval or question (local, still unanswered) waits for input
  // even though the session keeps its working snapshot.
  if (session.waitingForInput === true) return "attention";
  const event = session.lastEvent?.rawEvent;
  // An elicitation settles the session idle while the answer is still open; it
  // stays a wait until the session's next event replaces it.
  if (event === "Elicitation") return "attention";
  if (session.badge === "running" && event === "PermissionRequest") return "attention";
  if (session.activeSubagentCount > 0) return null;
  if (session.badge === "done") return "done";
  const doneEvent = DONE_EVENT_BY_AGENT[session.agentId];
  if (session.badge === "idle" && doneEvent && event === doneEvent) return "done";
  return null;
}

// A plain idle notification after a Stop (Claude's idle Notification, Grok's
// normalized PermissionDenied) replaces the last event without any new work.
// The completion has not been seen yet, so it keeps reminding until the
// session starts a new round of work.
function isSettledWithoutWork(session) {
  return session.badge === "idle"
    && session.pendingAttention !== true
    && session.waitingForInput !== true
    && session.state !== "notification"
    && session.effectiveState !== "notification";
}

function resolveDoneAgentName(session) {
  const agentId = typeof session.agentId === "string" ? session.agentId : "";
  if (DONE_AGENT_NAMES[agentId]) return DONE_AGENT_NAMES[agentId];
  const agentName = typeof session.agentName === "string" ? session.agentName.trim() : "";
  return agentName || agentId;
}

function createAttentionTracker() {
  let entries = new Map();

  function update(snapshot, now = Date.now(), timerNow = now) {
    const next = new Map();
    for (const session of snapshot?.sessions || []) {
      if (!isHudSession(session)) continue;
      const previous = entries.get(session.id);
      let kind = statusForSession(session);
      let at = session.lastEvent?.at || 0;
      if (!kind && previous && previous.kind === "done" && !previous.seen
          && isSettledWithoutWork(session)) {
        kind = "done";
        at = previous.at;
      }
      // Metadata updates can change updatedAt. Only a new event, a new request
      // or a real state transition can rearm an already viewed reminder.
      const requestKey = session.waitingForInput === true ? session.waitingForInputKey : null;
      const eventKey = requestKey || at;
      const sameEvent = previous && kind === previous.kind && eventKey === previous.at;
      const stale = !previous && kind === "done"
        && now - (at || session.updatedAt || 0) > RECENT_DONE_UNREAD_MS;
      const acknowledged = previous?.requiresAck && !session.requiresCompletionAck && kind === "done";
      const seen = sameEvent ? previous.seen || acknowledged : stale;
      // A repeated Stop for the same unseen completion keeps its expansion
      // deadline; only a completion the user has already seen starts a new one.
      const keepSince = previous && previous.kind === "done" && !previous.seen
        && Number.isFinite(previous.since);
      next.set(session.id, {
        kind,
        at: eventKey,
        updatedAt: Number.isFinite(session.updatedAt) ? session.updatedAt : 0,
        requiresAck: !!session.requiresCompletionAck,
        manuallyUnread: session.manuallyUnread === true,
        manuallyUnreadAt: session.manuallyUnread === true && Number.isFinite(session.manuallyUnreadAt)
          ? session.manuallyUnreadAt
          : 0,
        seen,
        agentId: typeof session.agentId === "string" ? session.agentId : "",
        agentName: resolveDoneAgentName(session),
        iconUrl: typeof session.iconUrl === "string" && session.iconUrl ? session.iconUrl : null,
        since: kind === "done" && !seen ? (keepSince ? previous.since : timerNow) : null,
      });
    }
    entries = next;
  }

  function markSeen(rows) {
    for (const { id } of rows) {
      const entry = entries.get(id);
      if (entry) entry.seen = true;
    }
  }

  function latestDone() {
    let latest = null;
    for (const [id, entry] of entries) {
      if (entry.seen || entry.kind !== "done") continue;
      const since = Number.isFinite(entry.since) ? entry.since : 0;
      const at = Number.isFinite(entry.at) ? entry.at : 0;
      if (!latest || since > latest.since || (since === latest.since && at > latest.at)) {
        latest = {
          id,
          agentId: entry.agentId,
          agentName: entry.agentName,
          iconUrl: entry.iconUrl,
          since,
          at,
        };
      }
    }
    return latest;
  }

  function latestManualUnread() {
    let latest = null;
    for (const [id, entry] of entries) {
      if (!entry.manuallyUnread) continue;
      const unreadAt = Number.isFinite(entry.manuallyUnreadAt) ? entry.manuallyUnreadAt : 0;
      const updatedAt = Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0;
      if (
        !latest
        || unreadAt > latest.at
        || (unreadAt === latest.at && updatedAt > latest.updatedAt)
      ) {
        latest = {
          id,
          agentId: entry.agentId,
          agentName: entry.agentName,
          iconUrl: entry.iconUrl,
          at: unreadAt,
          updatedAt,
        };
      }
    }
    if (!latest) return null;
    return {
      id: latest.id,
      agentId: latest.agentId,
      agentName: latest.agentName,
      iconUrl: latest.iconUrl,
      at: latest.at,
    };
  }

  function current() {
    let done = false;
    let unread = false;
    for (const entry of entries.values()) {
      if (!entry.seen) {
        if (entry.kind === "attention") return "attention";
        if (entry.kind === "done") done = true;
      }
      if (entry.manuallyUnread) unread = true;
    }
    if (done) return "done";
    return unread ? "unread" : null;
  }

  return { update, markSeen, current, latestDone, latestManualUnread, clear: () => entries.clear() };
}

module.exports = { createAttentionTracker, isHudSession, statusForSession };
