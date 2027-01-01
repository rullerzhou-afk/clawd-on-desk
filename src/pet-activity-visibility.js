"use strict";

// src/pet-activity-visibility.js — opt-in "hide pets with nothing to show" (#1573)
//
// Rule: a pet stays on the desktop while at least one tool it displays has a
// live session. This applies to the main pet and to every extra pet alike.
//
// There is no process polling here. The state runtime already knows which
// sessions exist (hooks announce them, its stale cleanup retires them), so this
// module only re-reads that list when told it changed. The single timer is the
// grace period before hiding.

const { displayedCompanionId } = require("./companion-pet-state");
const { isBlockingPermissionEntry } = require("./approval-reminder-session");

const PRIMARY_PET_ID = "primary";
// Long enough to see the "done" animation and to restart a tool without the pet
// blinking out in between.
const HIDE_DELAY_MS = 30_000;
// The main pet cannot be hidden mid-drag or mid-transition; try again shortly.
const RETRY_MS = 1_000;

// The ids of the pets that have something to show right now.
function collectActivePetIds({ catalog, sessions, pendingPermissions = [] }) {
  const active = new Set();
  const markOwnerActive = agentId => active.add(displayedCompanionId(catalog, agentId) || PRIMARY_PET_ID);
  // Headless sessions are never displayed, so they do not keep a pet around.
  for (const session of sessions.values()) if (!session.headless) markOwnerActive(session.agentId);
  // An approval can arrive without a session, and it must have a visible owner.
  for (const entry of pendingPermissions) if (isBlockingPermissionEntry(entry)) markOwnerActive(entry.agentId);
  return active;
}

// getFacts()           -> { catalog, sessions, pendingPermissions }
// setMainHidden(bool)  -> false when the change could not be applied yet
// syncCompanions()     -> called when the set of hidden extra pets changed
function createPetActivityVisibility({
  isEnabled, getFacts, setMainHidden, syncCompanions,
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  const hideAt = new Map(); // pet id -> when its grace period ends
  let hidden = new Set();
  let mainKeptByUser = false; // "Show Pet" wins until the main pet is next active
  let timer = null;
  let pending = false;
  let disposed = false;

  function evaluate() {
    if (!isEnabled()) {
      hideAt.clear();
      mainKeptByUser = false;
      return new Set();
    }
    const facts = getFacts();
    const active = collectActivePetIds(facts);
    if (active.has(PRIMARY_PET_ID)) mainKeptByUser = false;

    const extraPets = facts.catalog.enabled ? facts.catalog.pets.filter(pet => pet.visible) : [];
    const petIds = new Set([PRIMARY_PET_ID, ...extraPets.map(pet => pet.id)]);
    for (const id of hideAt.keys()) if (!petIds.has(id)) hideAt.delete(id);

    const next = new Set();
    for (const id of petIds) {
      if (active.has(id) || (id === PRIMARY_PET_ID && mainKeptByUser)) {
        hideAt.delete(id);
        continue;
      }
      if (!hideAt.has(id)) hideAt.set(id, now() + HIDE_DELAY_MS);
      if (hideAt.get(id) <= now()) next.add(id);
    }
    return next;
  }

  function armTimer(mainApplied) {
    clearTimer(timer);
    timer = null;
    const waits = [...hideAt].filter(([id]) => !hidden.has(id)).map(([, at]) => at - now());
    if (!mainApplied) waits.push(RETRY_MS);
    if (!waits.length) return;
    timer = setTimer(sync, Math.max(1, Math.min(...waits)));
    timer.unref?.();
  }

  function sync() {
    if (disposed) return;
    const previous = hidden;
    hidden = evaluate();
    const mainApplied = setMainHidden(hidden.has(PRIMARY_PET_ID)) !== false;
    const changed = [...previous, ...hidden].some(id => id !== PRIMARY_PET_ID && previous.has(id) !== hidden.has(id));
    if (changed) syncCompanions();
    armTimer(mainApplied);
  }

  // One state event can report several changes; look at the result once.
  function scheduleSync() {
    if (pending || disposed) return;
    pending = true;
    queueMicrotask(() => { pending = false; sync(); });
  }

  function noteMainShownByUser() {
    if (!isEnabled()) return;
    mainKeptByUser = true;
    scheduleSync();
  }

  return {
    sync,
    scheduleSync,
    noteMainShownByUser,
    isHidden: id => hidden.has(id),
    dispose() {
      disposed = true;
      clearTimer(timer);
      timer = null;
    },
  };
}

module.exports = { PRIMARY_PET_ID, HIDE_DELAY_MS, RETRY_MS, collectActivePetIds, createPetActivityVisibility };
