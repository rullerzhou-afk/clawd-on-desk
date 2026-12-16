"use strict";

const { randomUUID } = require("node:crypto");
const { ACTION_SCOPES, CONTROL_SCOPES, filterExternalInteraction } = require("./external-interaction-wire");
const CONFIRM_TTL_MS = 60000;
const MAX_CONFIRMATIONS = 32;

function freeze(value) {
  if (value && typeof value === "object") { for (const item of Object.values(value)) freeze(item); Object.freeze(value); }
  return value;
}

// A child of the permission owner. Raw entries, original question keys and
// internal grant identities stay here; transports receive allowlist records.
function createExternalPermissionChannel({ isPending, describeEntry, applyDecision, onAvailable,
  getTrustRecord = () => null, grantTrust = () => ({ status: "unavailable" }),
  revokeTrust = () => ({ status: "unavailable" }), now = Date.now } = {}) {
  const tracked = new Map(), byId = new Map(), subscribers = new Set();
  const waiters = new Set(), delivered = new Set(), connections = new Map();
  const confirmations = new Map(), grants = new Map();
  let capabilities = Object.fromEntries(CONTROL_SCOPES.map(scope => [scope, false]));
  let records = [], signature = "[]", connectionSignature = "[]";

  function emit() { for (const listener of subscribers) { try { listener(); } catch {} } }
  function availableScopes() {
    const scopes = new Set();
    for (const connection of connections.values()) for (const scope of connection.scopes) if (capabilities[scope]) scopes.add(scope);
    return scopes;
  }
  function available(record) { const scopes = availableScopes(); return !!record && record.actions.some(action => scopes.has(ACTION_SCOPES[action])); }
  function describe(entry) {
    try {
      const record = describeEntry(entry);
      return record ? filterExternalInteraction(record, capabilities) : null;
    } catch { return null; }
  }
  function notifyAvailable() {
    if (availableScopes().size && typeof onAvailable === "function") queueMicrotask(() => { if (availableScopes().size) { try { onAvailable(); } catch {} } });
  }
  function settleWaiter(waiter) {
    if (!waiters.delete(waiter)) return;
    waiter.signal?.removeEventListener("abort", waiter.abort); waiter.resolve(null);
  }
  function contextAllows(context, action) {
    const connection = context && connections.get(context.connectionId);
    const scope = ACTION_SCOPES[action];
    return !!connection && connection.clientId === context.clientId && capabilities[scope] === true && connection.scopes.includes(scope);
  }
  function cleanupConfirmations() {
    for (const [id, confirmation] of confirmations) {
      if (confirmation.expiresAt <= now() || !isPending(confirmation.entry)
        || !contextAllows(confirmation.context, "session-trust")) confirmations.delete(id);
    }
  }
  function refresh() {
    const next = [];
    for (const [entry, requestId] of tracked) {
      if (!isPending(entry)) {
        tracked.delete(entry); byId.delete(requestId); delivered.delete(requestId);
        for (const waiter of [...waiters]) if (waiter.entry === entry) settleWaiter(waiter);
      } else {
        const description = describe(entry);
        if (description) next.push(freeze({ requestId, ...description }));
      }
    }
    records = next; cleanupConfirmations();
    for (const waiter of [...waiters]) if (!available(describe(waiter.entry))) settleWaiter(waiter);
    const nextSignature = JSON.stringify(next);
    if (nextSignature !== signature) { signature = nextSignature; emit(); }
    return next;
  }
  function track(entry) {
    if (!isPending(entry)) return null;
    try { if (!describeEntry(entry)) return null; } catch { return null; }
    if (!tracked.has(entry)) { const id = randomUUID(); tracked.set(entry, id); byId.set(id, entry); }
    refresh(); return records.find(record => record.requestId === tracked.get(entry)) || null;
  }
  function lookup(requestId, action, context) {
    if (!contextAllows(context, action)) return { error: { status: "forbidden" } };
    const entry = byId.get(requestId);
    if (!entry || !isPending(entry)) { refresh(); return { error: { status: "resolved" } }; }
    const record = describe(entry);
    if (!record || !record.actions.includes(action)) { refresh(); return { error: { status: "unavailable" } }; }
    return { entry, record };
  }
  function publicGrant(record) {
    return { id: record.id, sessionId: record.sessionId, agentId: record.agentId,
      title: record.title, mode: "auto-tools", createdAt: record.createdAt };
  }
  function revokeOwnedGrant(id) {
    const grant = grants.get(id);
    if (!grant) return { status: "resolved" };
    let result;
    try { result = revokeTrust(grant.internalGrantId); } catch { return { status: "unavailable" }; }
    if (!["applied", "not-found", "stale"].includes(result?.status)) return { status: "unavailable" };
    grants.delete(id); emit();
    return { status: result.status === "applied" ? "applied" : "resolved" };
  }

  const client = Object.freeze({
    isEnabled: () => availableScopes().size > 0,
    canReviewRecord: available,
    hasPendingRequest: entry => Array.from(waiters).some(waiter => waiter.entry === entry),
    requestApproval(record, { signal, onDelivered } = {}) {
      const entry = record && byId.get(record.requestId);
      if (!entry || !available(describe(entry)) || signal?.aborted) return Promise.resolve(null);
      return new Promise(resolve => {
        const waiter = { entry, requestId: record.requestId, signal, resolve, onDelivered };
        waiter.abort = () => settleWaiter(waiter); waiters.add(waiter);
        signal?.addEventListener("abort", waiter.abort, { once: true });
        if (delivered.has(record.requestId) && typeof onDelivered === "function") queueMicrotask(() => { if (waiters.has(waiter)) onDelivered(); });
      });
    },
    resolveApprovalExternally() { refresh(); return true; },
  });

  const api = Object.freeze({
    snapshot: () => Object.freeze(refresh().slice()),
    snapshotGrants(clientId) { return Object.freeze([...grants.values()].filter(grant => grant.clientId === clientId).map(publicGrant)); },
    subscribe(listener) { if (typeof listener !== "function") throw new TypeError("listener required"); subscribers.add(listener); return () => subscribers.delete(listener); },
    setCapabilities(value) {
      const next = Object.fromEntries(CONTROL_SCOPES.map(scope => [scope, value?.[scope] === true]));
      const changed = JSON.stringify(next) !== JSON.stringify(capabilities);
      capabilities = next; refresh(); if (changed) notifyAvailable();
    },
    setConnections(value) {
      const nextSignature = JSON.stringify(value.map(connection => [connection.connectionId, connection.clientId, connection.scopes]));
      const changed = nextSignature !== connectionSignature;
      connectionSignature = nextSignature; connections.clear();
      for (const connection of value) connections.set(connection.connectionId, { clientId: connection.clientId, scopes: [...connection.scopes] });
      cleanupConfirmations();
      for (const waiter of [...waiters]) if (!available(describe(waiter.entry))) settleWaiter(waiter);
      if (changed) notifyAvailable();
    },
    syncTrustClients(ids) {
      const allowed = new Set(capabilities.trust ? ids : []);
      for (const [id, grant] of [...grants]) if (!allowed.has(grant.clientId)) revokeOwnedGrant(id);
    },
    handleSessionAutomationChanges(changes) {
      let changed = false;
      for (const change of changes || []) for (const [id, grant] of grants) {
        if (change.previous?.grantId === grant.internalGrantId && change.next?.grantId !== grant.internalGrantId) { grants.delete(id); changed = true; }
      }
      if (changed) emit();
    },
    markDelivered(requestIds) {
      for (const requestId of requestIds) {
        if (!byId.has(requestId)) continue;
        delivered.add(requestId);
        for (const waiter of waiters) if (waiter.requestId === requestId && !waiter.didDeliver && typeof waiter.onDelivered === "function") {
          waiter.didDeliver = true; try { waiter.onDelivered(); } catch {}
        }
      }
    },
    submit(requestId, action, payload, context) {
      const found = lookup(requestId, action, context);
      if (found.error) return found.error;
      try {
        const result = applyDecision(found.entry, action, payload, context);
        refresh(); return result && typeof result === "object" ? result : { status: result ? "applied" : "invalid" };
      } catch { refresh(); return { status: "unavailable" }; }
    },
    beginSessionTrust(requestId, context, disclosure) {
      const found = lookup(requestId, "session-trust", context);
      if (found.error) return found.error;
      cleanupConfirmations();
      for (const [id, confirmation] of confirmations) if (confirmation.requestId === requestId
        && confirmation.context.connectionId === context.connectionId && confirmation.context.clientId === context.clientId) confirmations.delete(id);
      if (confirmations.size >= MAX_CONFIRMATIONS) return { status: "busy" };
      const id = randomUUID(), expiresAt = now() + CONFIRM_TTL_MS;
      confirmations.set(id, { requestId, entry: found.entry, context: { ...context }, expiresAt,
        expectedGrantId: getTrustRecord(found.entry)?.grantId || null });
      return { status: "confirmation_required", confirmation: { id, requestId, expiresAt, ...disclosure } };
    },
    confirmSessionTrust(requestId, confirmationId, context) {
      const confirmation = confirmations.get(confirmationId);
      if (!confirmation || confirmation.requestId !== requestId || confirmation.context.clientId !== context.clientId
        || confirmation.context.connectionId !== context.connectionId || confirmation.expiresAt <= now()) return { status: "invalid_confirmation" };
      confirmations.delete(confirmationId);
      const found = lookup(requestId, "session-trust", context);
      if (found.error) return found.error;
      const result = grantTrust(found.entry, { expectedGrantId: confirmation.expectedGrantId,
        isAuthorized: () => contextAllows(context, "session-trust") && !!describe(found.entry)?.actions.includes("session-trust") });
      if (result?.status === "applied" && result.record) {
        const grant = { id: randomUUID(), internalGrantId: result.record.grantId, clientId: context.clientId,
          sessionId: result.record.sessionId, agentId: result.record.agentId, title: result.record.displayLabel, createdAt: now() };
        grants.set(grant.id, grant); emit(); refresh();
        return { status: "applied", sessionGrant: publicGrant(grant) };
      }
      refresh(); return { status: result?.status === "equivalent" ? "already_active" : result?.status === "stale" ? "stale" : "unavailable" };
    },
    revokeSessionTrust(id, context) {
      if (!contextAllows(context, "session-trust")) return { status: "forbidden" };
      const record = grants.get(id);
      if (!record) return { status: "resolved" };
      if (record.clientId !== context.clientId) return { status: "forbidden" };
      return revokeOwnedGrant(id);
    },
  });

  return { api, client, track, refresh,
    cleanup() {
      capabilities = Object.fromEntries(CONTROL_SCOPES.map(scope => [scope, false])); connections.clear();
      for (const waiter of [...waiters]) settleWaiter(waiter);
      for (const id of [...grants.keys()]) revokeOwnedGrant(id);
      tracked.clear(); byId.clear(); delivered.clear(); confirmations.clear(); grants.clear(); records = [];
      emit(); subscribers.clear();
    },
  };
}

module.exports = { createExternalPermissionChannel, CONFIRM_TTL_MS };
