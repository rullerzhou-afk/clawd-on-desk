"use strict";

const { getSessionFocusCandidate, isRemoteCodeBuddyIdeSession, needsSessionFocusAvailability } = require("./session-focus");
const { CODEBUDDY_URL_SCHEME_RE } = require("./process-app-focus");

const MAX_SESSIONS = 256;
const MAX_FOCUS_HANDOFFS = 32;
const FOCUS_HANDOFF_TTL_MS = 10000;
const IDENTITY_FIELDS = ["id", "agentId", "rawSessionId", "profileId", "host", "platform", "wslDistro",
  "headless", "sourcePid", "agentPid", "pidChain", "tmuxSocket", "tmuxClient", "orcaPaneKey", "herdrPaneId",
  "cmuxTerminalId", "cmuxSocket", "codexOriginator", "codexProfileId", "codexClientEphemeral", "codebuddyClient", "dshCarrier"];

function focusIdentity(entry) {
  const normalized = { ...entry, rawSessionId: entry.rawSessionId || entry.id,
    profileId: entry.profileId || "local", headless: entry.headless === true,
    // Per-event hook wrappers change the prefix of this chain. A persistent
    // agent PID is walked afresh, so those ephemeral PIDs cannot invalidate it.
    pidChain: Number.isSafeInteger(Number(entry.agentPid)) && Number(entry.agentPid) > 1 ? null : entry.pidChain };
  return JSON.stringify(IDENTITY_FIELDS.map(field => normalized[field] ?? null));
}

function unavailable(reason = "unconfirmed") {
  return { canFocus: false, reason: "local-frontend-" + reason };
}

// A navigation-only projection. It never changes session identity, activity,
// sorting, lifetime or approvals. Both snapshots and clicks use this owner.
function createSessionFocusRuntime({ getSessions, getSession = id => getSessions().get(id), inspectTerminals, findRunningCodeBuddyApp,
  onChange = () => {}, osPlatform = process.platform, pollMs = osPlatform === "win32" ? 5000 : 2000,
  maxAgeMs = pollMs * 2 + 1000, now = Date.now,
  setIntervalImpl = setInterval, clearIntervalImpl = clearInterval,
  setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout } = {}) {
  const cache = new Map();
  const controllers = new Set();
  const verifications = new Map();
  const focusHandoffs = new Map();
  let disposed = false, interval = null, scheduled = null, inflight = null;
  let inspectionVersion = 0;

  function notify() {
    try { onChange(); } catch { /* A consumer cannot break availability polling. */ }
  }

  function managed(entry) {
    return !!entry && !entry.headless && !entry.startupRecovered && entry.state !== "sleeping"
      && needsSessionFocusAvailability(entry, { osPlatform });
  }

  function track(entry) {
    const key = focusIdentity(entry);
    let record = cache.get(entry.id);
    if (!record || record.key !== key) {
      if (!cache.has(entry.id) && cache.size >= MAX_SESSIONS) cache.delete(cache.keys().next().value);
      record = { key, result: null, inspectedAt: -Infinity, version: -1 };
      cache.set(entry.id, record);
    }
    record.entry = { ...entry, pidChain: Array.isArray(entry.pidChain) ? [...entry.pidChain] : entry.pidChain };
    return record;
  }

  function liveEntry(id) {
    const session = getSession(id);
    return session ? { ...session, id } : null;
  }

  function commit(record, result, inspection) {
    const id = record.entry.id;
    const live = liveEntry(id);
    if (disposed || cache.get(id) !== record || !managed(live) || focusIdentity(live) !== record.key) return false;
    if (inspection.version < record.version) return false;
    // A snapshot may already have published "unconfirmed" after this result
    // expired (for example after sleep). Renewing the same result must publish
    // it again too, so consumers recover without needing a new hook event.
    const changed = now() - record.inspectedAt > maxAgeMs
      || JSON.stringify(record.result) !== JSON.stringify(result);
    record.result = result;
    record.inspectedAt = inspection.startedAt;
    record.version = inspection.version;
    return changed;
  }

  async function inspect(entries) {
    const controller = new AbortController();
    controllers.add(controller);
    const signal = controller.signal;
    let timeout = null;
    try {
      const work = Promise.all([
        Promise.resolve().then(() => inspectTerminals(entries.filter(entry => !isRemoteCodeBuddyIdeSession(entry)), { signal })),
        entries.some(isRemoteCodeBuddyIdeSession)
          ? Promise.resolve().then(() => findRunningCodeBuddyApp({ signal })) : Promise.resolve(null),
      ]).then(([terminalResults, app]) => {
        const results = terminalResults instanceof Map ? terminalResults : new Map();
        for (const entry of entries.filter(isRemoteCodeBuddyIdeSession)) {
          const valid = app && typeof app.bundlePath === "string" && app.bundlePath
            && typeof app.urlScheme === "string" && CODEBUDDY_URL_SCHEME_RE.test(app.urlScheme);
          results.set(entry.id, app?.ambiguous === true ? unavailable("codebuddy-ambiguous")
            : valid ? { canFocus: true, app } : unavailable("codebuddy-not-found"));
        }
        return results;
      });
      const deadline = new Promise(resolve => {
        timeout = setTimeoutImpl(() => { controller.abort(); resolve(new Map()); }, 6000);
        timeout?.unref?.();
      });
      return await Promise.race([work, deadline]);
    } catch { return new Map(); }
    finally {
      if (timeout !== null) clearTimeoutImpl(timeout);
      controllers.delete(controller);
    }
  }

  function requestRefresh() {
    if (disposed || scheduled !== null || inflight) return;
    scheduled = setTimeoutImpl(() => { scheduled = null; refresh(); }, 0);
    scheduled?.unref?.();
  }

  function getAvailability(entry) {
    if (disposed || !managed(entry)) return null;
    const record = track(entry);
    if (record.result && now() - record.inspectedAt <= maxAgeMs) return record.result;
    requestRefresh();
    return null;
  }

  function refresh() {
    if (disposed) return Promise.resolve();
    if (inflight) return inflight;
    if (scheduled !== null) { clearTimeoutImpl(scheduled); scheduled = null; }
    const entries = [...getSessions()].map(([id, session]) => ({ ...session, id }));
    const liveIds = new Set(entries.filter(managed).map(entry => entry.id));
    for (const id of cache.keys()) if (!liveIds.has(id)) cache.delete(id);
    const records = entries.filter(managed).slice(0, MAX_SESSIONS).map(track);
    if (!records.length) return Promise.resolve();
    const inspection = { startedAt: now(), version: ++inspectionVersion };
    inflight = inspect(records.map(record => record.entry)).then(results => {
      let changed = false;
      for (const record of records) changed = commit(record, results.get(record.entry.id) || unavailable("query-failed"), inspection) || changed;
      if (changed) notify();
    }).finally(() => { inflight = null; });
    return inflight;
  }

  // The permission owner calls this while the card is still pending. A
  // permission-only card can then be removed before its user-requested focus
  // runs, without admitting arbitrary old notification/renderer snapshots.
  function prepareFocusHandoff(entry) {
    if (disposed || !managed(entry) || entry.host || entry.wslDistro
      || entry.platform === "wsl" || getSessions().has(entry.id)
      || getSessionFocusCandidate(entry, { osPlatform }).type !== "terminal") return null;
    for (const [token, handoff] of focusHandoffs) {
      if (now() > handoff.expiresAt) { handoff.cancelled = true; focusHandoffs.delete(token); }
    }
    if (focusHandoffs.size >= MAX_FOCUS_HANDOFFS) return null;
    const token = Object.freeze({});
    focusHandoffs.set(token, { id: entry.id, key: focusIdentity(entry),
      entry: { ...entry, pidChain: Array.isArray(entry.pidChain) ? [...entry.pidChain] : entry.pidChain },
      expiresAt: now() + FOCUS_HANDOFF_TTL_MS, consumed: false, cancelled: false });
    return token;
  }

  function verifyFocusHandoff(entry, token) {
    const handoff = focusHandoffs.get(token);
    if (!handoff || handoff.consumed) return Promise.resolve(unavailable("handoff-invalid"));
    handoff.consumed = true;
    const current = () => !disposed && !handoff.cancelled && now() <= handoff.expiresAt
      && focusIdentity(entry) === handoff.key && !getSessions().has(handoff.id);
    if (!current() || verifications.size >= 4) {
      focusHandoffs.delete(token);
      return Promise.resolve(unavailable("handoff-invalid"));
    }
    // One fresh process query for this gesture. It never populates the live
    // session cache or manufactures a row, and a token cannot be used twice.
    const work = inspect([handoff.entry]).then(results => current()
      ? results.get(handoff.id) || unavailable("query-failed")
      : unavailable("session-changed"))
      .finally(() => { focusHandoffs.delete(token); verifications.delete(token); });
    verifications.set(token, work);
    return work;
  }

  function verify(entry, { focusHandoff } = {}) {
    if (disposed) return Promise.resolve(unavailable());
    if (!getSessionFocusCandidate(entry, { osPlatform }).canFocus) return Promise.resolve(unavailable());
    if (focusHandoff) return verifyFocusHandoff(entry, focusHandoff);
    if (!managed(entry)) return Promise.resolve({ canFocus: true });
    const record = track(entry);
    if (verifications.has(record)) return verifications.get(record);
    if (verifications.size >= 4) return Promise.resolve(unavailable("query-busy"));
    const inspection = { startedAt: now(), version: ++inspectionVersion };
    const work = inspect([record.entry]).then(results => {
      const result = results.get(entry.id) || unavailable("query-failed");
      const live = liveEntry(entry.id);
      if (disposed || cache.get(entry.id) !== record || !managed(live) || focusIdentity(live) !== record.key) return unavailable("session-changed");
      if (inspection.version < record.version) return record.result || unavailable();
      if (commit(record, result, inspection)) notify();
      return result;
    }).finally(() => verifications.delete(record));
    verifications.set(record, work);
    return work;
  }

  function start() {
    if (disposed || interval !== null) return;
    interval = setIntervalImpl(refresh, pollMs);
    interval?.unref?.();
    requestRefresh();
  }

  function dispose() {
    disposed = true;
    if (interval !== null) clearIntervalImpl(interval);
    if (scheduled !== null) clearTimeoutImpl(scheduled);
    interval = scheduled = null;
    for (const controller of controllers) controller.abort();
    cache.clear();
    for (const handoff of focusHandoffs.values()) handoff.cancelled = true;
    focusHandoffs.clear();
  }

  function forget(id) {
    cache.delete(id);
    for (const [token, handoff] of focusHandoffs) {
      if (handoff.id === id) { handoff.cancelled = true; focusHandoffs.delete(token); }
    }
  }

  return { start, dispose, refresh, getAvailability, verify, managed, prepareFocusHandoff, forget };
}

module.exports = { createSessionFocusRuntime, focusIdentity };
