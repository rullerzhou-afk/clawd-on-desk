"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  HIDE_DELAY_MS, RETRY_MS, collectActivePetIds, createPetActivityVisibility,
} = require("../src/pet-activity-visibility");

const session = (agentId, extra = {}) => ({ agentId, state: "idle", ...extra });
const catalogWith = (overrides = {}) => ({
  enabled: true,
  pets: [{ id: "snow", visible: true }],
  assignments: { codex: "snow" },
  ...overrides,
});

// Drives the controller with a hand-moved clock and a single fake timer slot.
function harness({ enabled = true, catalog = catalogWith() } = {}) {
  const h = {
    enabled, catalog, sessions: new Map(), pendingPermissions: [],
    time: 0, timer: null, mainHidden: false, mainBusy: false, companionSyncs: 0, reads: 0,
  };
  h.pets = createPetActivityVisibility({
    isEnabled: () => h.enabled,
    getFacts: () => { h.reads++; return h; },
    setMainHidden: value => {
      if (h.mainBusy) return false;
      h.mainHidden = value;
      return true;
    },
    syncCompanions: () => { h.companionSyncs++; },
    now: () => h.time,
    setTimer: (run, delay) => (h.timer = { run, at: h.time + delay }),
    clearTimer: timer => { if (timer && timer === h.timer) h.timer = null; },
  });
  h.advance = ms => {
    const end = h.time + ms;
    while (h.timer && h.timer.at <= end) {
      const due = h.timer;
      h.timer = null;
      h.time = due.at;
      due.run();
    }
    h.time = end;
  };
  return h;
}

test("a session keeps the pet that displays its tool active", () => {
  const sessions = new Map([["a", session("codex")]]);
  assert.deepEqual([...collectActivePetIds({ catalog: catalogWith(), sessions })], ["snow"]);
  // Nobody else displays it: switched-off pet, Multiple Pets off, no assignment.
  for (const catalog of [
    catalogWith({ pets: [{ id: "snow", visible: false }] }),
    catalogWith({ enabled: false }),
    catalogWith({ assignments: {} }),
  ]) assert.deepEqual([...collectActivePetIds({ catalog, sessions })], ["primary"]);
});

test("headless sessions do not count, a pending approval does", () => {
  const sessions = new Map([["a", session("codex", { headless: true })]]);
  assert.equal(collectActivePetIds({ catalog: catalogWith(), sessions }).size, 0);
  const catalog = catalogWith({ assignments: { "claude-code": "snow" } });
  const pendingPermissions = [{ agentId: "claude-code", res: {} }];
  assert.deepEqual([...collectActivePetIds({ catalog, sessions: new Map(), pendingPermissions })], ["snow"]);
});

test("off by choice: nothing is hidden, no facts are read and no timer runs", () => {
  const h = harness({ enabled: false });
  h.pets.sync();
  h.advance(HIDE_DELAY_MS * 10);
  assert.equal(h.mainHidden, false);
  assert.equal(h.pets.isHidden("snow"), false);
  assert.equal(h.reads, 0);
  assert.equal(h.timer, null);
});

test("each pet follows only its own tools", () => {
  const h = harness();
  h.sessions.set("claude", session("claude-code"));
  h.pets.sync();
  h.advance(HIDE_DELAY_MS);
  assert.equal(h.mainHidden, false);
  assert.equal(h.pets.isHidden("snow"), true);

  h.sessions.clear();
  h.sessions.set("codex", session("codex"));
  h.pets.sync();
  assert.equal(h.pets.isHidden("snow"), false, "returns at once");
  assert.equal(h.mainHidden, false, "the main pet still has its grace period");
  h.advance(HIDE_DELAY_MS);
  assert.equal(h.mainHidden, true);
  assert.equal(h.pets.isHidden("snow"), false);
});

test("hides only after the grace period, and a new session cancels it", () => {
  const h = harness();
  h.sessions.set("claude", session("claude-code"));
  h.pets.sync();
  h.sessions.clear();
  h.pets.sync();
  h.advance(HIDE_DELAY_MS - 1);
  assert.equal(h.mainHidden, false);
  h.sessions.set("claude", session("claude-code"));
  h.pets.sync();
  h.advance(HIDE_DELAY_MS * 2);
  assert.equal(h.mainHidden, false);
});

test("repeated updates neither extend the grace period nor leave a timer once everything is hidden", () => {
  const h = harness();
  h.pets.sync();
  for (let i = 0; i < 5; i++) { h.advance(HIDE_DELAY_MS / 10); h.pets.sync(); }
  h.advance(HIDE_DELAY_MS / 2);
  assert.equal(h.mainHidden, true);
  assert.equal(h.companionSyncs, 1);
  assert.equal(h.timer, null, "idle costs nothing");
});

test("showing the main pet by hand lasts until its tools were active again", async () => {
  const h = harness();
  h.pets.sync();
  h.advance(HIDE_DELAY_MS);
  assert.equal(h.mainHidden, true);
  h.pets.noteMainShownByUser();
  await Promise.resolve();
  h.advance(HIDE_DELAY_MS * 5);
  assert.equal(h.mainHidden, false);

  h.sessions.set("claude", session("claude-code"));
  h.pets.sync();
  h.sessions.clear();
  h.pets.sync();
  h.advance(HIDE_DELAY_MS);
  assert.equal(h.mainHidden, true);
});

test("turning the setting off brings every pet back at once", () => {
  const h = harness();
  h.pets.sync();
  h.advance(HIDE_DELAY_MS);
  h.enabled = false;
  h.pets.sync();
  assert.equal(h.mainHidden, false);
  assert.equal(h.pets.isHidden("snow"), false);
  assert.equal(h.companionSyncs, 2);
  assert.equal(h.timer, null);
});

test("retries while the main pet is busy, and stops when disposed", () => {
  const h = harness();
  h.pets.sync();
  h.mainBusy = true;
  h.advance(HIDE_DELAY_MS);
  assert.equal(h.mainHidden, false);
  h.mainBusy = false;
  h.advance(RETRY_MS);
  assert.equal(h.mainHidden, true);
  h.sessions.set("claude", session("claude-code"));
  h.pets.dispose();
  h.pets.sync();
  assert.equal(h.mainHidden, true);
  assert.equal(h.timer, null);
});

test("several changes in one turn are evaluated once", async () => {
  const h = harness();
  h.pets.scheduleSync();
  h.pets.scheduleSync();
  h.pets.scheduleSync();
  await Promise.resolve();
  assert.equal(h.reads, 1);
});
