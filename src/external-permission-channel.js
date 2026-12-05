"use strict";

const { randomUUID } = require("node:crypto");

// A child of the permission owner. Raw entries stay in this module/owner;
// network consumers receive only describeEntry's frozen allowlist records.
function createExternalPermissionChannel({ isPending, describeEntry, applyDecision, onAvailable } = {}) {
  const tracked = new Map();
  const byId = new Map();
  const subscribers = new Set();
  const waiters = new Set();
  const delivered = new Set();
  let enabled = false;
  let connected = 0;
  let records = [];
  let signature = "[]";

  function emit() {
    for (const listener of subscribers) { try { listener(); } catch {} }
  }

  function notifyAvailable() {
    if (enabled && connected > 0 && typeof onAvailable === "function") {
      queueMicrotask(() => {
        if (enabled && connected > 0) { try { onAvailable(); } catch {} }
      });
    }
  }

  function settleWaiter(waiter) {
    if (!waiters.delete(waiter)) return;
    waiter.signal?.removeEventListener("abort", waiter.abort);
    waiter.resolve(null); // No external decision: existing remote-only fallback owns this.
  }

  function refresh() {
    const next = [];
    for (const [entry, requestId] of tracked) {
      if (!isPending(entry)) {
        tracked.delete(entry);
        byId.delete(requestId);
        delivered.delete(requestId);
        for (const waiter of [...waiters]) if (waiter.entry === entry) settleWaiter(waiter);
        continue;
      }
      if (enabled) {
        const description = describeEntry(entry);
        if (description) next.push(Object.freeze({ requestId, ...description }));
      }
    }
    records = next;
    const nextSignature = JSON.stringify(next);
    if (nextSignature !== signature) { signature = nextSignature; emit(); }
    return next;
  }

  function track(entry) {
    if (!isPending(entry) || !describeEntry(entry)) return null;
    if (!tracked.has(entry)) {
      const requestId = randomUUID();
      tracked.set(entry, requestId);
      byId.set(requestId, entry);
    }
    refresh();
    return records.find(record => record.requestId === tracked.get(entry)) || null;
  }

  const client = Object.freeze({
    isEnabled: () => enabled && connected > 0,
    hasPendingRequest: entry => Array.from(waiters).some(waiter => waiter.entry === entry),
    requestApproval(record, { signal, onDelivered } = {}) {
      const entry = record && byId.get(record.requestId);
      if (!entry || !enabled || connected < 1 || !describeEntry(entry) || signal?.aborted) return Promise.resolve(null);
      return new Promise(resolve => {
        const waiter = { entry, requestId: record.requestId, signal, resolve, onDelivered };
        waiter.abort = () => settleWaiter(waiter);
        waiters.add(waiter);
        signal?.addEventListener("abort", waiter.abort, { once: true });
        if (delivered.has(record.requestId) && typeof onDelivered === "function") queueMicrotask(() => {
          if (waiters.has(waiter)) onDelivered();
        });
      });
    },
    resolveApprovalExternally() { refresh(); return true; },
  });

  const api = Object.freeze({
    snapshot: () => Object.freeze(refresh().slice()),
    subscribe(listener) {
      if (typeof listener !== "function") throw new TypeError("listener required");
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    setEnabled(value) {
      const previouslyEnabled = enabled;
      enabled = value === true;
      if (!enabled) for (const waiter of [...waiters]) settleWaiter(waiter);
      refresh();
      if (!previouslyEnabled && enabled) notifyAvailable();
    },
    setConnectedClientCount(value) {
      const previousCount = connected;
      connected = Math.max(0, Number(value) || 0);
      if (connected === 0) for (const waiter of [...waiters]) settleWaiter(waiter);
      else if (previousCount === 0) notifyAvailable();
    },
    markDelivered(requestIds) {
      for (const requestId of requestIds) {
        if (!byId.has(requestId)) continue;
        delivered.add(requestId);
        for (const waiter of waiters) {
          if (waiter.requestId === requestId && !waiter.didDeliver && typeof waiter.onDelivered === "function") {
            waiter.didDeliver = true;
            try { waiter.onDelivered(); } catch {}
          }
        }
      }
    },
    decide(requestId, decision) {
      if (decision !== "allow" && decision !== "deny") return { status: "invalid" };
      if (!enabled || connected === 0) return { status: "forbidden" };
      const entry = byId.get(requestId);
      if (!entry || !isPending(entry)) { refresh(); return { status: "resolved" }; }
      if (!describeEntry(entry)) { refresh(); return { status: "unavailable" }; }
      try {
        const applied = applyDecision(entry, decision);
        refresh();
        return { status: applied ? "applied" : "unavailable" };
      } catch { refresh(); return { status: "unavailable" }; }
    },
  });

  return {
    api, client, track, refresh,
    cleanup() {
      enabled = false;
      connected = 0;
      for (const waiter of [...waiters]) settleWaiter(waiter);
      tracked.clear(); byId.clear(); delivered.clear(); records = [];
      emit(); subscribers.clear();
    },
  };
}

module.exports = { createExternalPermissionChannel };
