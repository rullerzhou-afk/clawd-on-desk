"use strict";

const { displayedCompanionId, projectCompanionState } = require("./companion-pet-state");

// The catalog owns assignment intent. The state runtime remains the only owner
// of sessions and decisions. Windows receive just their projected visual state.
function createCompanionPets({ store, createWindows, getFacts, getWindowOptions, refreshMain, changed, knownAgent, knownTheme,
  isPetInactive = () => false }) {
  let windows = null;
  let timer = null;
  let scheduledExpiry = null;
  let pending = false;
  let disposed = false;

  function expireAt(at) {
    if (at === scheduledExpiry) return;
    clearTimeout(timer);
    scheduledExpiry = at;
    if (at === null) return;
    timer = setTimeout(() => {
      scheduledExpiry = null;
      sync();
    }, Math.max(1, at - Date.now()));
    timer.unref();
  }

  function sync() {
    if (disposed) return;
    const catalog = store.snapshot();
    const pets = catalog.enabled ? catalog.pets.filter(p => p.visible && !isPetInactive(p.id)) : [];
    if (!pets.length) {
      expireAt(null);
      windows?.dispose();
      windows = null;
      return;
    }
    const options = getWindowOptions();
    const states = new Map();
    let nextExpiry = null;
    if (!options.hidden) {
      const facts = getFacts();
      const now = Date.now();
      for (const pet of pets) {
        const { state, expiresAt } = projectCompanionState(pet.id, catalog, facts, now);
        states.set(pet.id, state);
        if (expiresAt !== null && (nextExpiry === null || expiresAt < nextExpiry)) nextExpiry = expiresAt;
      }
      if (!windows) windows = createWindows((id, position) => store.update({ op: "position", id, position }));
    }
    windows?.sync({ ...catalog, pets }, { ...options, states });
    expireAt(nextExpiry);
  }

  function scheduleSync() {
    if (!windows || pending || disposed) return;
    pending = true;
    queueMicrotask(() => { pending = false; sync(); });
  }
  function action(payload) {
    if (payload.op === "list") return;
    if (disposed || payload.op === "position") throw new Error("Pet action unavailable");
    if (payload.op === "assign" && !knownAgent(payload.agentId)) throw new Error("Unknown tool");
    if (payload.op === "theme" && !knownTheme(payload.theme)) throw new Error("Unknown theme");
    const previous = store.snapshot();
    const next = store.update(payload);
    const agents = new Set([...Object.keys(previous.assignments), ...Object.keys(next.assignments)]);
    if ([...agents].some(id => displayedCompanionId(previous, id) !== displayedCompanionId(next, id))) refreshMain();
    sync();
    changed();
  }
  return {
    snapshot: store.snapshot, action, sync, scheduleSync,
    windows: () => windows?.windows() || [],
    isDisplayedOnMain: id => !displayedCompanionId(store.snapshot(), id),
    invalidateThemes: () => windows?.invalidateThemes(),
    dispose() {
      disposed = true;
      expireAt(null);
      windows?.dispose();
      windows = null;
    },
  };
}

module.exports = { createCompanionPets };
