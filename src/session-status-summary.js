"use strict";

// Only the main process tracks what the user has seen. Session completion
// acknowledgements, the HUD bell and approval state have their own lifetimes.
const RECENT_DONE_UNREAD_MS = 60_000;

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
  if (session.badge === "running") {
    const event = session.lastEvent?.rawEvent;
    if (event === "PermissionRequest" || event === "Elicitation") return "attention";
  }
  if (session.activeSubagentCount > 0) return null;
  return session.badge === "done" ? "done" : null;
}

function createAttentionTracker() {
  let entries = new Map();

  function update(snapshot, now = Date.now()) {
    const next = new Map();
    for (const session of snapshot?.sessions || []) {
      if (!isHudSession(session)) continue;
      const kind = statusForSession(session);
      const previous = entries.get(session.id);
      // Metadata updates can change updatedAt. Only a new event or a real
      // state transition can rearm an already viewed reminder.
      const at = session.lastEvent?.at || 0;
      const sameEvent = previous && kind === previous.kind && at === previous.at;
      const stale = !previous && kind === "done"
        && now - (at || session.updatedAt || 0) > RECENT_DONE_UNREAD_MS;
      const acknowledged = previous?.requiresAck && !session.requiresCompletionAck && kind === "done";
      next.set(session.id, {
        kind, at, requiresAck: !!session.requiresCompletionAck,
        seen: sameEvent ? previous.seen || acknowledged : stale,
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

  function current() {
    let done = false;
    for (const entry of entries.values()) {
      if (entry.seen) continue;
      if (entry.kind === "attention") return "attention";
      if (entry.kind === "done") done = true;
    }
    return done ? "done" : null;
  }

  return { update, markSeen, current, clear: () => entries.clear() };
}

module.exports = { createAttentionTracker, isHudSession, statusForSession };
