"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { createAttentionTracker, isHudSession, statusForSession } = require("../src/session-status-summary");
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
    assert.equal(tracker.latestDone(), null);
    tracker.update({ sessions: [{ ...stale, badge: "running" }] }, now);
    tracker.update({ sessions: [finished("old")] }, now);
    assert.equal(tracker.current(), "done");
    assert.equal(tracker.latestDone().id, "old");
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

  it("keeps an unseen completion through a plain idle notification until the session works again", () => {
    const tracker = createAttentionTracker();
    const row = finished("session", now);
    tracker.update({ sessions: [row] }, now);
    assert.equal(tracker.current(), "done");
    const idleNotification = { id: row.id, state: "idle", badge: "idle", lastEvent: { rawEvent: "Notification", at: now + 1 } };
    tracker.update({ sessions: [idleNotification] }, now + 1);
    assert.equal(tracker.current(), "done", "a plain notification does not read as seen");
    tracker.markSeen([idleNotification]);
    assert.equal(tracker.current(), null);
    tracker.update({ sessions: [{ ...idleNotification, lastEvent: { rawEvent: "Notification", at: now + 2 } }] }, now + 2);
    assert.equal(tracker.current(), null, "a seen completion stays seen");

    const fresh = createAttentionTracker();
    fresh.update({ sessions: [row] }, now);
    fresh.update({ sessions: [{ ...idleNotification, badge: "running", state: "working" }] }, now + 1);
    fresh.update({ sessions: [idleNotification] }, now + 2);
    assert.equal(fresh.current(), null, "new work retires the unseen completion");
  });
});

describe("session attention marker completion source", () => {
  it("picks the latest unseen completion and maps the tool display name", () => {
    const tracker = createAttentionTracker();
    const codex = {
      ...finished("codex", now),
      agentId: "codex",
      agentName: "Codex CLI",
      iconUrl: "file:///icons/codex.png",
    };
    tracker.update({ sessions: [codex] }, now + 100);
    assert.deepStrictEqual(tracker.latestDone(), {
      id: "codex",
      agentId: "codex",
      agentName: "Codex",
      iconUrl: "file:///icons/codex.png",
      since: now + 100,
      at: now,
    });

    const dsh = {
      ...finished("dsh", now + 10),
      agentId: "deepseek-harness",
      agentName: "DeepSeek Harness (experimental)",
      iconUrl: null,
    };
    tracker.update({ sessions: [codex, dsh] }, now + 200);
    assert.deepStrictEqual(tracker.latestDone(), {
      id: "dsh",
      agentId: "deepseek-harness",
      agentName: "DeepSeek Harness",
      iconUrl: null,
      since: now + 200,
      at: now + 10,
    });

    const custom = { ...finished("custom", now), agentId: "custom-1", agentName: "My Agent", iconUrl: null };
    tracker.update({ sessions: [codex, dsh, custom] }, now + 300);
    assert.strictEqual(tracker.latestDone().agentName, "My Agent");
    const fallback = { ...finished("fallback", now), agentId: "custom-2", agentName: "", iconUrl: null };
    tracker.update({ sessions: [fallback] }, now + 400);
    assert.strictEqual(tracker.latestDone().agentName, "custom-2");
  });

  it("keeps the first-seen time across repeated Stop events for the same completion", () => {
    const tracker = createAttentionTracker();
    const row = { ...finished("codex", now), agentId: "codex", agentName: "Codex CLI" };
    tracker.update({ sessions: [row] }, now);
    assert.strictEqual(tracker.latestDone().since, now);
    tracker.update({
      sessions: [{ ...row, updatedAt: now + 1000, lastEvent: { rawEvent: "Stop", at: now + 1000 } }],
    }, now + 1000);
    const latest = tracker.latestDone();
    assert.strictEqual(latest.since, now, "a repeated Stop must not restart the expansion window");
    assert.strictEqual(latest.at, now + 1000);
  });

  it("falls back to the earlier completion with its own since after the latest is seen", () => {
    const tracker = createAttentionTracker();
    const earlier = { ...finished("earlier", now), agentId: "codex", agentName: "Codex" };
    const later = { ...finished("later", now + 500), agentId: "deepseek-harness", agentName: "DeepSeek Harness" };
    tracker.update({ sessions: [earlier] }, now + 100);
    tracker.update({ sessions: [earlier, later] }, now + 600);
    assert.strictEqual(tracker.latestDone().id, "later");
    assert.strictEqual(tracker.latestDone().since, now + 600);
    tracker.markSeen([later]);
    assert.deepStrictEqual(tracker.latestDone(), {
      id: "earlier",
      agentId: "codex",
      agentName: "Codex",
      iconUrl: null,
      since: now + 100,
      at: now,
    });
  });

  it("keeps attention ahead of a completion while still reporting the latest done", () => {
    const tracker = createAttentionTracker();
    const row = { ...finished("done", now), agentId: "codex", agentName: "Codex CLI" };
    tracker.update({ sessions: [waiting, row] }, now);
    assert.strictEqual(tracker.current(), "attention");
    assert.strictEqual(tracker.latestDone().id, "done");
  });

  it("prioritizes attention > unseen completion > manual unread and falls back naturally", () => {
    const tracker = createAttentionTracker();
    const manual = {
      id: "manual",
      state: "idle",
      badge: "idle",
      updatedAt: now - 120_000,
      agentId: "claude-code",
      agentName: "Claude Code",
      iconUrl: "file:///icons/claude.png",
      manuallyUnread: true,
      manuallyUnreadAt: now + 50,
    };
    const done = {
      ...finished("done", now),
      agentId: "codex",
      agentName: "Codex CLI",
      iconUrl: "file:///icons/codex.png",
    };

    tracker.update({ sessions: [waiting, done, manual] }, now + 100);
    assert.strictEqual(tracker.current(), "attention");
    assert.deepStrictEqual(tracker.latestManualUnread(), {
      id: "manual",
      agentId: "claude-code",
      agentName: "Claude Code",
      iconUrl: "file:///icons/claude.png",
      at: now + 50,
    });

    // Seeing waiting drops to unseen done.
    tracker.markSeen([waiting]);
    assert.strictEqual(tracker.current(), "done");

    // Seeing done (and manual) leaves manual unread intact and falls back to "unread".
    tracker.markSeen([waiting, done, manual]);
    assert.strictEqual(tracker.current(), "unread");
    assert.strictEqual(tracker.latestDone(), null);
    assert.strictEqual(tracker.latestManualUnread().id, "manual");

    // Re-updating without changes keeps "unread" without rearming "done".
    tracker.update({ sessions: [waiting, done, manual] }, now + 200);
    assert.strictEqual(tracker.current(), "unread");

    // Clearing manual unread removes the reminder.
    tracker.update({ sessions: [waiting, done, { ...manual, manuallyUnread: false, manuallyUnreadAt: null }] }, now + 300);
    assert.strictEqual(tracker.current(), null);
    assert.strictEqual(tracker.latestManualUnread(), null);
  });

  it("picks the most recently marked manual-unread session and falls back to earlier ones", () => {
    const tracker = createAttentionTracker();
    const first = {
      id: "first", state: "idle", badge: "done", updatedAt: now - 120_000,
      agentId: "codex", agentName: "Codex CLI", iconUrl: null,
      manuallyUnread: true, manuallyUnreadAt: now + 10,
    };
    const second = {
      id: "second", state: "idle", badge: "idle", updatedAt: now - 120_000,
      agentId: "deepseek-harness", agentName: "DeepSeek Harness (experimental)", iconUrl: null,
      manuallyUnread: true, manuallyUnreadAt: now + 20,
    };
    const hidden = {
      id: "hidden", state: "idle", badge: "done", updatedAt: now,
      hiddenFromHud: true, manuallyUnread: true, manuallyUnreadAt: now + 30,
    };

    tracker.update({ sessions: [first, second, hidden] }, now + 100);
    assert.strictEqual(tracker.current(), "unread");
    assert.strictEqual(tracker.latestManualUnread().id, "second");
    assert.strictEqual(tracker.latestManualUnread().agentName, "DeepSeek Harness");

    tracker.update({ sessions: [first, { ...second, manuallyUnread: false, manuallyUnreadAt: null }, hidden] }, now + 200);
    assert.strictEqual(tracker.current(), "unread");
    assert.strictEqual(tracker.latestManualUnread().id, "first");
    assert.strictEqual(tracker.latestManualUnread().agentName, "Codex");
  });
});

// The hand-built snapshots above pin the tracker's rules. These drive the real
// src/state.js so a permission request, an elicitation or a notification that
// the state machine stores differently from what the rules assume is caught.
describe("session attention marker on real state transitions", () => {
  const path = require("node:path");
  const themeLoader = require("../src/theme-loader");
  const { createTranslator } = require("../src/i18n");
  themeLoader.init(path.join(__dirname, "..", "src"));

  function createState(agentId = "claude-code") {
    const noop = () => {};
    const ctx = {
      lang: "en",
      theme: themeLoader.loadTheme("clawd"),
      doNotDisturb: false,
      pendingPermissions: [],
      processKill: () => { const e = new Error("ESRCH"); e.code = "ESRCH"; throw e; },
      focusHostPlatform: "darwin",
      playSound: noop, sendToRenderer: noop, syncHitWin: noop, sendToHitWin: noop,
      miniPeekIn: noop, miniPeekOut: noop, buildContextMenu: noop, buildTrayMenu: noop,
    };
    ctx.t = createTranslator(() => ctx.lang);
    const api = require("../src/state")(ctx);
    const sid = `${agentId}:s1`;
    const update = (state, event, extra = {}) => api.updateSession(sid, state, event, { agentId, ...extra });
    const tracker = createAttentionTracker();
    const track = () => {
      api.refreshPendingAttention();
      tracker.update(api.buildSessionSnapshot());
      return tracker.current();
    };
    return { api, ctx, sid, claude: update, update, tracker, track };
  }

  it("lights for a pending Claude approval and clears once it is answered", () => {
    const { api, ctx, sid, claude, track } = createState();
    claude("thinking", "UserPromptSubmit");
    claude("working", "PreToolUse");
    assert.equal(track(), null);
    const request = { sessionId: sid, agentId: "claude-code", res: {} };
    ctx.pendingPermissions.push(request);
    assert.equal(track(), "attention", "an unanswered approval waits for input");
    ctx.pendingPermissions.length = 0;
    assert.equal(track(), null, "an answered approval no longer waits");
    api.cleanup();
  });

  it("ignores requests that are not local or whose connection closed", () => {
    const { api, ctx, sid, claude, track } = createState();
    claude("working", "PreToolUse");
    ctx.pendingPermissions.push({ sessionId: sid, agentId: "claude-code", host: "ssh:box", res: {} });
    assert.equal(track(), null, "a remote request is not waiting on this machine");
    ctx.pendingPermissions.length = 0;
    ctx.pendingPermissions.push({ sessionId: sid, agentId: "claude-code", headless: true, res: {} });
    assert.equal(track(), null, "a headless request is not waiting on this machine");
    ctx.pendingPermissions.length = 0;
    const closed = { destroyed: true };
    ctx.pendingPermissions.push({ sessionId: sid, agentId: "claude-code", res: closed });
    assert.equal(track(), null, "a closed connection is no longer waiting");
    ctx.pendingPermissions.length = 0;
    api.cleanup();
  });

  it("keeps a Claude elicitation lit after the session settles idle, until its next event", () => {
    const { api, claude, track } = createState();
    claude("thinking", "UserPromptSubmit");
    claude("idle", "Elicitation");
    assert.equal(track(), "attention", "the question is still open");
    claude("thinking", "UserPromptSubmit");
    assert.equal(track(), null, "the next event means the question was answered");
    api.cleanup();
  });

  it("keeps an unseen completion through a plain idle notification", () => {
    const { api, claude, tracker, track } = createState();
    claude("thinking", "UserPromptSubmit");
    claude("idle", "Stop");
    assert.equal(track(), "done");
    claude("notification", "Notification");
    assert.equal(track(), "done", "an idle notification does not count as seen");
    tracker.markSeen(api.buildSessionSnapshot().sessions);
    assert.equal(track(), null);
    api.cleanup();
  });

  it("does not light for a plain notification, including Grok's normalized PermissionDenied", () => {
    const { api, claude, track } = createState();
    claude("notification", "Notification");
    assert.equal(track(), null);
    api.updateSession("grok-build:s1", "notification", "Notification", { agentId: "grok-build" });
    assert.equal(track(), null, "PermissionDenied arrives as a plain notification");
    api.cleanup();
  });

  it("rearms for a second request in the same session after the first was seen", () => {
    const { api, ctx, sid, claude, tracker, track } = createState();
    claude("working", "PreToolUse");
    ctx.pendingPermissions.push({ sessionId: sid, agentId: "claude-code", res: {} });
    assert.equal(track(), "attention");
    tracker.markSeen(api.buildSessionSnapshot().sessions);
    assert.equal(track(), null, "the first request was seen");
    ctx.pendingPermissions.length = 0;
    ctx.pendingPermissions.push({ sessionId: sid, agentId: "claude-code", res: {} });
    assert.equal(track(), "attention", "the second request is a new reminder");
    api.cleanup();
  });

  for (const [agentId, startEvent, doneState, doneEvent, nextEvent] of [
    ["copilot-cli", "userPromptSubmitted", "attention", "agentStop", "userPromptSubmitted"],
    ["kiro-cli", "userPromptSubmit", "attention", "stop", "userPromptSubmit"],
    ["gemini-cli", "BeforeAgent", "idle", "AfterAgent", "BeforeAgent"],
  ]) {
    it(`recognizes ${agentId}'s native turn-end event without changing its idle badge`, () => {
      const { api, update, track } = createState(agentId);
      update("thinking", startEvent);
      assert.equal(track(), null);
      update(doneState, doneEvent);
      const row = api.buildSessionSnapshot().sessions.find((session) => session.agentId === agentId);
      assert.equal(row.badge, "idle");
      assert.equal(row.lastEvent.rawEvent, doneEvent);
      assert.equal(track(), "done");
      update("thinking", nextEvent);
      assert.equal(track(), null, "the next turn clears the completion");
      api.cleanup();
    });
  }

  it("does not treat Antigravity's AfterAgent as a completed turn", () => {
    const { api, update, track } = createState("antigravity-cli");
    update("thinking", "UserPromptSubmit");
    update("idle", "AfterAgent");
    assert.equal(track(), null);
    api.cleanup();
  });

  it("does not treat Copilot's subagentStop as a completed turn", () => {
    const { api, update, track } = createState("copilot-cli");
    update("thinking", "userPromptSubmitted");
    update("working", "subagentStop");
    const row = api.buildSessionSnapshot().sessions.find((session) => session.agentId === "copilot-cli");
    assert.equal(row.badge, "running");
    assert.equal(statusForSession(row), null);
    assert.equal(statusForSession({ ...row, badge: "idle", state: "idle" }), null);
    assert.equal(track(), null);
    api.cleanup();
  });
});
