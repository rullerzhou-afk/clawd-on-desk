"use strict";

const { normalizeTitle } = require("../state-session-snapshot");
const { resolveDisplayStateFromSessions } = require("../state-priority");
const { normalizePlanProgress } = require("../../hooks/codex-plan-progress");
const { RECENT_EVENT_LIMIT } = require("../state-session-events");
const { filterExternalInteraction } = require("../external-interaction-wire");

function text(value, maximum = 120) {
  if (typeof value !== "string") return null;
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e-\u200f\u202a-\u202e\u2066-\u2069]/g, " ").trim();
  return clean ? Array.from(clean).slice(0, maximum).join("") : null;
}

function contextUsage(value) {
  if (!value || typeof value !== "object") return null;
  const result = {};
  for (const key of ["used", "limit", "percent"]) {
    if (Number.isFinite(value[key]) && value[key] >= 0) result[key] = value[key];
  }
  if (typeof value.source === "string") result.source = text(value.source, 40);
  return Object.keys(result).length ? result : null;
}

// This is an allowlist projection, never a spread/serialization of the shared
// Dashboard snapshot (which also carries paths, output and automation grants).
function projectExternalSessions(snapshot = {}, permissions = [], policy = {}, scopes = ["state", "focus", "approve"], sessionGrants = []) {
  const capabilities = {
    state: true,
    focus: policy.externalApiFocusEnabled === true && scopes.includes("focus"),
    approve: policy.externalApiApprovalEnabled === true && scopes.includes("approve"),
    answer: policy.externalApiAnswerEnabled === true && scopes.includes("answer"),
    plan: policy.externalApiPlanReviewEnabled === true && scopes.includes("plan"),
    trust: policy.externalApiSessionTrustEnabled === true && scopes.includes("trust"),
    pet: policy.externalApiPetEnabled === true && scopes.includes("pet"),
  };
  const permissionList = permissions.map(record => filterExternalInteraction(record, capabilities)).filter(Boolean);
  const pendingBySession = new Map();
  for (const record of permissionList) {
    const ids = pendingBySession.get(record.sessionId) || [];
    ids.push(record.requestId);
    pendingBySession.set(record.sessionId, ids);
  }
  const rows = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
  const sessions = rows.filter(row => row && typeof row.id === "string").map(row => {
    const available = capabilities.focus && row.canFocus === true;
    return {
      id: row.id,
      agentId: text(row.agentId, 80),
      agentName: text(row.agentName),
      title: normalizeTitle(row.displayTitle) || normalizeTitle(row.sessionTitle),
      folder: text(row.displayFolder, 80),
      state: text(row.state, 40),
      effectiveState: text(row.effectiveState, 40) || text(row.state, 40),
      badge: text(row.badge, 40),
      activeSubagentCount: Number.isSafeInteger(row.activeSubagentCount) && row.activeSubagentCount >= 0 ? row.activeSubagentCount : null,
      pendingAttention: typeof row.pendingAttention === "boolean" ? row.pendingAttention : null,
      requiresCompletionAck: row.requiresCompletionAck === true,
      planProgress: row.agentId === "codex" ? normalizePlanProgress(row.planProgress) : null,
      headless: row.headless === true,
      platform: text(row.platform, 40),
      codebuddyClient: row.agentId === "codebuddy" ? text(row.codebuddyClient, 64) : null,
      source: {
        type: text(row.sourceType, 40) || "local",
        label: text(row.sourceLabel),
        displayLabel: text(row.sourceDisplayLabel),
        profileId: text(row.profileId, 120) || "local",
      },
      model: text(row.model),
      provider: text(row.provider),
      contextUsage: contextUsage(row.contextUsage),
      updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : null,
      metadataUpdatedAt: Number.isFinite(row.metadataUpdatedAt) ? row.metadataUpdatedAt : null,
      lastEvent: row.lastEvent ? {
        name: text(row.lastEvent.rawEvent, 80),
        at: Number.isFinite(row.lastEvent.at) ? row.lastEvent.at : null,
      } : null,
      recentEvents: Array.isArray(row.recentEvents) ? row.recentEvents.slice(-RECENT_EVENT_LIMIT).map(entry => ({
        name: text(entry && entry.rawEvent, 80), state: text(entry && entry.state, 40),
        at: Number.isFinite(entry && entry.at) ? entry.at : null,
      })) : [],
      pendingPermissionIds: pendingBySession.get(row.id) || [],
      focus: {
        available,
        type: row.canFocus === true ? text(row.focusTarget?.type, 40) : null,
        url: available ? text(row.focusTarget?.url, 1024) : null,
        reason: available ? null : (capabilities.focus ? text(row.focusUnavailableReason, 120) || "unavailable" : "disabled"),
      },
    };
  });
  const byAgent = new Map();
  for (const row of sessions) {
    if (!row.agentId) continue;
    if (!byAgent.has(row.agentId)) byAgent.set(row.agentId, []);
    byAgent.get(row.agentId).push(row);
  }
  const harnesses = Array.from(byAgent, ([agentId, entries]) => {
    const pendingCount = permissionList.filter(record => record.agentId === agentId).length;
    return {
      id: agentId,
      name: entries[0].agentName,
      state: resolveDisplayStateFromSessions(entries.map(row => [row.id, {
        headless: row.headless, state: row.effectiveState,
      }]), { permissionLocked: pendingCount > 0 }),
      sessionIds: entries.map(row => row.id),
      pendingCount,
    };
  });
  const ids = new Set(sessions.map(row => row.id));
  const orderedIds = Array.isArray(snapshot.orderedIds)
    ? snapshot.orderedIds.filter(id => ids.has(id)) : Array.from(ids);
  return { capabilities, sessions, harnesses, permissions: permissionList,
    sessionGrants: capabilities.trust ? sessionGrants : [], orderedIds };
}

function diffExternalSnapshots(previous, next) {
  const upsert = {};
  const removed = {};
  let changed = JSON.stringify(previous.capabilities) !== JSON.stringify(next.capabilities)
    || JSON.stringify(previous.client) !== JSON.stringify(next.client)
    || JSON.stringify(previous.orderedIds) !== JSON.stringify(next.orderedIds);
  for (const kind of ["sessions", "harnesses", "permissions", "sessionGrants"]) {
    const key = kind === "permissions" ? "requestId" : "id";
    const before = new Map((previous[kind] || []).map(record => [record[key], JSON.stringify(record)]));
    const afterIds = new Set((next[kind] || []).map(record => record[key]));
    upsert[kind] = (next[kind] || []).filter(record => before.get(record[key]) !== JSON.stringify(record));
    removed[kind] = Array.from(before.keys()).filter(id => !afterIds.has(id));
    if (upsert[kind].length || removed[kind].length) changed = true;
  }
  return changed ? { client: next.client, capabilities: next.capabilities, orderedIds: next.orderedIds, upsert, removed } : null;
}

module.exports = { projectExternalSessions, diffExternalSnapshots };
