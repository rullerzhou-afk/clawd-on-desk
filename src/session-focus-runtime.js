"use strict";

const { needsSessionFocusAvailability } = require("./session-focus");
const { CODEBUDDY_URL_SCHEME_RE } = require("./process-app-focus");

function availability(app) {
  if (app?.ambiguous) return { canFocus: false, reason: "local-frontend-codebuddy-ambiguous" };
  if (typeof app?.bundlePath !== "string" || !app.bundlePath
    || typeof app.urlScheme !== "string" || !CODEBUDDY_URL_SCHEME_RE.test(app.urlScheme)) {
    return { canFocus: false, reason: "local-frontend-codebuddy-not-found" };
  }
  return { canFocus: true, app };
}

// All remote CodeBuddy IDE rows share one local app lookup. Ordinary terminal
// sessions never start a timer or take part in discovery.
function createSessionFocusRuntime({ getSessions, findRunningCodeBuddyApp, onChange = () => {},
  osPlatform = process.platform, pollMs = osPlatform === "win32" ? 5000 : 2000,
  maxAgeMs = pollMs * 2 + 1000, now = Date.now } = {}) {
  const eligible = entry => needsSessionFocusAvailability(entry, { osPlatform });
  const clicks = new Map();
  let disposed = false, timer = null, scan = null, cached = null, expires = 0;

  function schedule(delay) {
    if (disposed || timer || scan) return;
    timer = setTimeout(refresh, delay);
    timer.unref?.();
  }

  async function inspect(controller) {
    let timeout;
    try {
      const deadline = new Promise(resolve => {
        timeout = setTimeout(() => { controller.abort(); resolve(null); }, 6000);
        timeout.unref?.();
      });
      const app = await Promise.race([findRunningCodeBuddyApp({ signal: controller.signal }), deadline]);
      if (!controller.signal.aborted) return availability(app);
    } catch { /* Retry on the next poll. */ }
    finally { clearTimeout(timeout); }
    return { canFocus: false, reason: "local-frontend-query-failed" };
  }

  function refresh(click = false) {
    clearTimeout(timer);
    timer = null;
    if (disposed) return;
    if (scan && (!click || scan.click)) return scan.promise;
    if (![...getSessions().values()].some(eligible)) {
      cached = null;
      return;
    }
    // A click must not select an edition from an earlier background scan.
    scan?.controller.abort();
    const current = { controller: new AbortController(), click };
    scan = current;
    current.promise = inspect(current.controller).then(result => {
      if (disposed || scan !== current) return null;
      scan = null;
      const changed = now() >= expires || cached?.canFocus !== result.canFocus || cached?.reason !== result.reason;
      cached = result;
      expires = now() + maxAgeMs;
      schedule(pollMs);
      if (changed) {
        try { onChange(); } catch { /* Snapshot consumers cannot break discovery. */ }
      }
      return result;
    });
    return current.promise;
  }

  function getAvailability(entry) {
    if (disposed || !eligible(entry)) return null;
    if (cached && now() < expires) return cached;
    schedule(0);
    return null;
  }

  async function verify(entry) {
    const matches = () => {
      const live = getSessions().get(entry.id);
      return eligible(live) && live.rawSessionId === entry.rawSessionId
        && live.host === entry.host && live.profileId === entry.profileId;
    };
    if (disposed || !eligible(entry) || !matches()) return null;
    // App discovery is shared, but an old click must not survive a row being
    // deleted and recreated with the same ID during the same query.
    const click = Symbol();
    clicks.set(entry.id, click);
    const result = await refresh(true);
    if (clicks.get(entry.id) !== click) return null;
    clicks.delete(entry.id);
    if (!matches()) return null;
    return result?.app || (result?.reason === "local-frontend-codebuddy-ambiguous" ? { ambiguous: true } : null);
  }

  function dispose() {
    disposed = true;
    clearTimeout(timer);
    scan?.controller.abort();
    clicks.clear();
  }

  return { getAvailability, refresh, verify, forget: id => clicks.delete(id), dispose };
}

module.exports = { createSessionFocusRuntime };
