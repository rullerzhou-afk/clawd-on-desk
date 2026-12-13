"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createAttentionTracker, isHudSession } = require("../src/session-status-summary");
const now = 1_000_000;
const finished = (id, at = now) => ({
  id, state: "idle", badge: "done", updatedAt: at, lastEvent: { rawEvent: "Stop", at },
});
const waiting = { id: "ask", badge: "running", pendingAttention: true };

describe("session attention marker", () => {
  it("ignores hidden, sleeping, malformed, working and interrupted sessions", () => {
    const tracker = createAttentionTracker();
    const hidden = [null, {}, { id: "" }, { headless: true }, { state: "sleeping" },
      { hiddenFromHud: true }, { hudHiddenByPreference: true }];
    for (const row of hidden) {
      const session = row?.id === "" || !row || !Object.keys(row).length ? row : { ...waiting, ...row };
      assert.equal(isHudSession(session), false);
    }
    tracker.update({ sessions: [
      { id: "work", badge: "running", state: "working" },
      { id: "idle", badge: "idle" },
      { id: "interrupt", badge: "interrupted" },
      { ...finished("child"), activeSubagentCount: 1 },
      { ...waiting, hiddenFromHud: true },
    ] }, now);
    assert.equal(tracker.current(), null);
  });

  it("clears only exposed rows in a pinned HUD and preserves folded reminders", () => {
    const tracker = createAttentionTracker();
    const sessions = [waiting, finished("folded")];
    tracker.update({ sessions }, now);
    assert.equal(tracker.current(), "attention");
    tracker.markSeen([waiting]);
    assert.equal(tracker.current(), "done");
    tracker.markSeen(sessions);
    tracker.update({ sessions }, now + 1000);
    assert.equal(tracker.current(), null);
    assert.equal(waiting.pendingAttention, true);
  });

  it("keeps viewing distinct from acknowledgement and rearms on a new completion", () => {
    const tracker = createAttentionTracker();
    const row = { ...finished("session"), requiresCompletionAck: true };
    tracker.update({ sessions: [row] }, now);
    tracker.markSeen([row]);
    assert.equal(row.requiresCompletionAck, true);
    tracker.update({ sessions: [{ ...row, updatedAt: now + 50 }] }, now + 50);
    assert.equal(tracker.current(), null);
    tracker.update({ sessions: [finished(row.id, now + 100)] }, now + 100);
    assert.equal(tracker.current(), "done");
    tracker.update({ sessions: [] }, now + 100);
    assert.equal(tracker.current(), null);
  });

  it("does not resurrect old completions on first sight or on a metadata update", () => {
    const tracker = createAttentionTracker();
    const stale = finished("old", now - 90_000);
    tracker.update({ sessions: [stale] }, now);
    tracker.update({ sessions: [{ ...stale, updatedAt: now }] }, now);
    assert.equal(tracker.current(), null);
    tracker.update({ sessions: [{ ...stale, badge: "running" }] }, now);
    tracker.update({ sessions: [finished("old")] }, now);
    assert.equal(tracker.current(), "done");
  });

  it("recognizes an input request and does not treat generic notifications as pending", () => {
    for (const rawEvent of ["PermissionRequest", "Elicitation"]) {
      const tracker = createAttentionTracker();
      const row = { id: "question", badge: "running", lastEvent: { rawEvent, at: now } };
      tracker.update({ sessions: [row] }, now);
      assert.equal(tracker.current(), "attention");
      tracker.markSeen([row]);
      tracker.update({ sessions: [row] }, now);
      assert.equal(tracker.current(), null);
      tracker.update({ sessions: [{ ...row, lastEvent: { rawEvent, at: now + 1 } }] }, now + 1);
      assert.equal(tracker.current(), "attention");
      tracker.update({ sessions: [{ ...row, lastEvent: { rawEvent: "Notification" } }] }, now + 2);
      assert.equal(tracker.current(), null);
    }
  });
});
