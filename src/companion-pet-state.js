"use strict";

const { buildLatestLocalCodexProcessIds, isSupersededLocalCodexProcessSession } = require("./state-session-dedupe");
const { isVerifiedChildProjection } = require("./codex-subagent-presentation");
const { isBlockingPermissionEntry } = require("./approval-reminder-session");
const { getStatePriority } = require("./state-priority");
const { isDoneEvent } = require("./state-session-snapshot");
const { isWorkingLikeState } = require("./state-stale-cleanup");

const COMPLETION_DURATION_MS = 5000;

function isCompletionSignal(entry) {
  if (!entry) return false;
  // Copilot, Kiro and Gemini preserve their native turn-end event spelling.
  return isDoneEvent(entry.event) || ["agentStop", "stop", "AfterAgent"].includes(entry.event)
    || (!entry.event && entry.state === "attention");
}

const COMPLETION_TRAIL_EVENTS = new Set([
  "Notification",
  "notification",
  "SubagentStop",
  "subagentStop",
  "event_msg:token_count",
]);

// Claude sends a background SubagentStop 1.5-15s after Stop (#1060). It and
// trailing notifications/token counts are not new progress, so the earlier
// done event still owns completion until a real event arrives.
function hasCompletedWithoutNewProgress(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i] && events[i].event;
    if (COMPLETION_TRAIL_EVENTS.has(event)) continue;
    return isDoneEvent(event);
  }
  return false;
}

function displayedCompanionId(catalog, agentId) {
  if (!catalog?.enabled) return null;
  const owner = catalog.assignments[agentId];
  return owner && catalog.pets.some(pet => pet.id === owner && pet.visible) ? owner : null;
}

// Use the accepted event time, so unrelated sessions and repeated snapshots
// neither restart the celebration nor require a periodic refresh.
function projectCompanionState(petId, catalog, {
  sessions, pendingPermissions = [], quiet = false, mainSleeping = false, isNotificationEnabled,
}, now = Date.now()) {
  if (!catalog?.enabled || !catalog.pets.some(pet => pet.id === petId && pet.visible)) {
    return { state: "idle", expiresAt: null };
  }
  if (quiet) return { state: "sleeping", expiresAt: null };

  const assigned = agentId => catalog.assignments[agentId] === petId;
  if (pendingPermissions.some(entry => isBlockingPermissionEntry(entry) && assigned(entry.agentId))) {
    return { state: "notification", expiresAt: null };
  }
  const latestCodexIds = buildLatestLocalCodexProcessIds(sessions);
  let workState = "idle";
  let completedUntil = 0;
  for (const [id, session] of sessions) {
    if (!assigned(session.agentId) || session.headless) continue;
    // A projected wait belongs to the conversation even when a newer one
    // shares its process. Process deduplication applies to work and completion.
    if (session.state === "notification") return { state: "notification", expiresAt: null };
    if (isSupersededLocalCodexProcessSession(id, session, latestCodexIds) && !isVerifiedChildProjection(session)) continue;
    if (isWorkingLikeState(session.state) && getStatePriority(session.state) > getStatePriority(workState)) workState = session.state;
    if (session.state !== "idle") continue;
    const events = session.recentEvents || [];
    const completedWithoutNewProgress = hasCompletedWithoutNewProgress(events);
    const last = events.findLast(entry => entry.event !== "event_msg:token_count" && (entry.event || entry.state === "attention"));
    // Claude's post-Stop idle Notification is not a request for input; let
    // the original Stop keep owning the celebration without extending it.
    if (!session.awaitingInputSinceStop && !completedWithoutNewProgress
      && (last?.event === "Notification" || last?.event === "notification")
      && isNotificationEnabled?.(session.agentId) !== false
      && (last.state === "attention" || last.state === "notification")) {
      return { state: "notification", expiresAt: null };
    }
    if (session.awaitingInputSinceStop || completedWithoutNewProgress || isCompletionSignal(last)) {
      const stopAt = events.findLast(isCompletionSignal)?.at ?? session.lastStopAt;
      if (Number.isFinite(stopAt)) completedUntil = Math.max(completedUntil, stopAt + COMPLETION_DURATION_MS);
    }
  }
  if (workState !== "idle") return { state: workState, expiresAt: null };
  if (completedUntil > now) return { state: "happy", expiresAt: completedUntil };
  return { state: mainSleeping ? "sleeping" : "idle", expiresAt: null };
}

module.exports = { displayedCompanionId, projectCompanionState };
