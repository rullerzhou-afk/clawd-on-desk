"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const { registerSessionIpc } = require("../src/session-ipc");
const { SUPPORTED_LANGS } = require("../src/i18n");

class FakeIpcMain {
  constructor() {
    this.handlers = new Map();
    this.listeners = new Map();
  }

  handle(channel, listener) {
    this.handlers.set(channel, listener);
  }

  on(channel, listener) {
    this.listeners.set(channel, listener);
  }

  removeHandler(channel) {
    this.handlers.delete(channel);
  }

  removeListener(channel, listener) {
    if (this.listeners.get(channel) === listener) this.listeners.delete(channel);
  }

  invoke(channel, ...args) {
    const listener = this.handlers.get(channel);
    assert.strictEqual(typeof listener, "function", `missing IPC handler ${channel}`);
    return listener({ sender: "sender-web-contents" }, ...args);
  }

  invokeFrom(event, channel, ...args) {
    const listener = this.handlers.get(channel);
    assert.strictEqual(typeof listener, "function", `missing IPC handler ${channel}`);
    return listener(event, ...args);
  }

  send(channel, ...args) {
    const listener = this.listeners.get(channel);
    assert.strictEqual(typeof listener, "function", `missing IPC listener ${channel}`);
    return listener({ sender: "sender-web-contents" }, ...args);
  }
}

function createHarness(overrides = {}) {
  const calls = [];
  const ipcMain = new FakeIpcMain();
  const dashboardMainFrame = {
    url: pathToFileURL(path.join(__dirname, "..", "src", "dashboard.html")).toString(),
  };
  // The page's WebContents belongs to a WebContentsView on darwin/win32, so
  // the trust check must resolve it directly and never through a window.
  const dashboardWebContents = {
    mainFrame: dashboardMainFrame,
    isDestroyed: () => false,
  };
  const statusBadgeMainFrame = {
    url: pathToFileURL(path.join(__dirname, "..", "src", "session-status-badge.html")).toString(),
  };
  const statusBadgeWebContents = {
    mainFrame: statusBadgeMainFrame,
    isDestroyed: () => false,
  };
  const sessionHudMainFrame = {
    url: pathToFileURL(path.join(__dirname, "..", "src", "session-hud.html")).toString(),
  };
  const sessionHudWebContents = {
    mainFrame: sessionHudMainFrame,
    isDestroyed: () => false,
  };
  // A supported-platform quick mode by default, so the shared channel set
  // reflects a darwin/win32 install.
  const quickMode = {
    isSupported: () => overrides.quickSupported !== false,
    getPendingRevision: () => 7,
    enter: (payload) => { calls.push(["quickEnter", payload]); return { status: "ok" }; },
    ready: (payload) => { calls.push(["quickReady", payload]); return { status: "ok" }; },
    activate: (payload) => { calls.push(["quickActivate", payload]); return { status: "submitted" }; },
    dismissFromRenderer: (payload) => {
      calls.push(["quickDismiss", payload]);
      return { status: "ok" };
    },
  };
  const runtime = registerSessionIpc({
    ipcMain,
    getSessionSnapshot: overrides.getSessionSnapshot || (() => ({ sessions: [{ id: "s1" }] })),
    getI18n: overrides.getI18n || (() => ({ lang: "en", translations: { title: "Sessions" } })),
    focusSession: overrides.focusSession || ((sessionId, options) => {
      calls.push(["focusSession", sessionId, options]);
    }),
    hideSession: overrides.hideSession || ((sessionId) => {
      calls.push(["hideSession", sessionId]);
      return { status: "ok", hidden: sessionId };
    }),
    setSessionAlias: overrides.setSessionAlias || (async (payload) => {
      calls.push(["setSessionAlias", payload]);
      return { status: "ok", alias: payload.alias };
    }),
    showDashboard: overrides.showDashboard || ((options) => {
      calls.push(["showDashboard", options]);
    }),
    setSessionHudPinned: overrides.setSessionHudPinned || ((value) => {
      calls.push(["setSessionHudPinned", value]);
    }),
    getSessionStatusBadgeWebContents: overrides.getSessionStatusBadgeWebContents
      || (() => statusBadgeWebContents),
    reportStatusBadgeWidth: overrides.reportStatusBadgeWidth || ((width) => {
      calls.push(["reportStatusBadgeWidth", width]);
      return true;
    }),
    ackSessionCompletion: overrides.ackSessionCompletion || ((sessionId) => {
      calls.push(["ackSessionCompletion", sessionId]);
      return true;
    }),
    setSessionManualUnread: overrides.setSessionManualUnread || ((sessionId, unread) => {
      calls.push(["setSessionManualUnread", sessionId, unread]);
      return { status: "ok", manuallyUnread: unread };
    }),
    getSessionHudWebContents: overrides.getSessionHudWebContents
      || (() => sessionHudWebContents),
    showSessionHudContextMenu: overrides.showSessionHudContextMenu || ((sessionId) => {
      calls.push(["showSessionHudContextMenu", sessionId]);
      return { status: "ok" };
    }),
    openSessionFolder: overrides.openSessionFolder || (async (sessionId) => {
      calls.push(["openSessionFolder", sessionId]);
      return { status: "ok" };
    }),
    setSessionAutomationOverride: overrides.setSessionAutomationOverride || (async (payload, context) => {
      calls.push(["setSessionAutomationOverride", payload, context]);
      return { status: "applied" };
    }),
    clearSessionAutomationGrant: overrides.clearSessionAutomationGrant || ((payload) => {
      calls.push(["clearSessionAutomationGrant", payload]);
      return { status: "applied" };
    }),
    getSessionHistory: overrides.getSessionHistory || (() => {
      calls.push(["getSessionHistory"]);
      return [{ agentId: "claude-code", sessionId: "h1", cwd: "/work" }];
    }),
    resumeSessionFromHistory: overrides.resumeSessionFromHistory || ((payload) => {
      calls.push(["resumeSessionFromHistory", payload]);
      return { status: "ok" };
    }),
    ...(overrides.openSessionInTerminal ? { openSessionInTerminal: overrides.openSessionInTerminal } : {}),
    getDashboardWebContents: overrides.getDashboardWebContents
      || (() => dashboardWebContents),
    quickMode: Object.prototype.hasOwnProperty.call(overrides, "quickMode")
      ? overrides.quickMode
      : quickMode,
    getKimiQuotaStatus: overrides.getKimiQuotaStatus || (() => ({
      status: "ok",
      configured: true,
      decryptable: true,
      collectionEnabled: true,
      agentEnabled: true,
    })),
    refreshKimiQuota: overrides.refreshKimiQuota || (() => {
      calls.push(["refreshKimiQuota"]);
      return { status: "ok" };
    }),
  });
  return {
    ipcMain,
    runtime,
    calls,
    trustedDashboardEvent: {
      sender: dashboardWebContents,
      senderFrame: dashboardMainFrame,
    },
    trustedStatusBadgeEvent: {
      sender: statusBadgeWebContents,
      senderFrame: statusBadgeMainFrame,
    },
    trustedSessionHudEvent: {
      sender: sessionHudWebContents,
      senderFrame: sessionHudMainFrame,
    },
  };
}

test("session IPC registers owned channels and disposes them", () => {
  const { ipcMain, runtime } = createHarness();

  assert.deepStrictEqual([...ipcMain.handlers.keys()].sort(), [
    "dashboard:clear-session-automation-grant",
    "dashboard:get-i18n",
    "dashboard:get-kimi-quota-status",
    "dashboard:get-session-history",
    "dashboard:get-snapshot",
    "dashboard:hide-session",
    "dashboard:open-session-folder",
    "dashboard:quick-activate",
    "dashboard:quick-dismiss",
    "dashboard:quick-enter",
    "dashboard:quick-pending",
    "dashboard:quick-ready",
    "dashboard:refresh-kimi-quota",
    "dashboard:resume-session",
    "dashboard:set-session-alias",
    "dashboard:set-session-automation",
    "dashboard:set-session-manual-unread",
    "session-hud:get-i18n",
    "session-hud:open-session-folder",
    "session-hud:show-session-context-menu",
    "session-status-badge:open-dashboard",
    "session-status-badge:report-width",
    "session:ack-completion",
  ]);
  assert.deepStrictEqual([...ipcMain.listeners.keys()].sort(), [
    "dashboard:focus-session",
    "session-hud:focus-session",
    "session-hud:open-dashboard",
    "session-hud:set-pinned",
    "settings:open-dashboard",
    "show-dashboard",
  ]);

  runtime.dispose();

  assert.strictEqual(ipcMain.handlers.size, 0);
  assert.strictEqual(ipcMain.listeners.size, 0);
});

test("an unsupported platform never registers the keyboard-mode channels", () => {
  const { ipcMain } = createHarness({ quickSupported: false });
  const quickChannels = [...ipcMain.handlers.keys()].filter((c) => c.startsWith("dashboard:quick-"));

  // Not registered at all: there is no capability to reach, rather than a
  // handler that politely answers "unsupported".
  assert.deepStrictEqual(quickChannels, []);
  // The rest of the Dashboard is untouched.
  assert.ok(ipcMain.handlers.has("dashboard:get-snapshot"));
  assert.ok(ipcMain.handlers.has("dashboard:get-kimi-quota-status"));
  assert.ok(ipcMain.listeners.has("dashboard:focus-session"));
});

test("attach IPC is restricted to the owned Dashboard main frame and a session ID", async () => {
  const called = [];
  const {ipcMain, trustedDashboardEvent, runtime} = createHarness({
    openSessionInTerminal: id => { called.push(id); return {status:"ok"}; },
  });
  const channel = "dashboard:open-session-terminal";
  assert.deepStrictEqual(await ipcMain.invokeFrom(trustedDashboardEvent, channel, "s"), {status:"ok"});
  for (const event of [{sender:{}}, {sender:trustedDashboardEvent.sender,senderFrame:{...trustedDashboardEvent.senderFrame}},
    {sender:trustedDashboardEvent.sender}]) {
    assert.strictEqual((await ipcMain.invokeFrom(event,channel,"s")).reason,"untrusted-dashboard-sender");
  }
  for (const args of [[{sessionId:"s",url:"http://localhost/"}], ["s","command"], [""], [null]]) {
    assert.strictEqual((await ipcMain.invokeFrom(trustedDashboardEvent, channel,...args)).status,"invalid");
  }
  assert.deepStrictEqual(called,["s"]);
  runtime.dispose(); assert.strictEqual(ipcMain.handlers.has(channel),false);
});

test("keyword-mode channels reach the owner only from the trusted page", async () => {
  const { ipcMain, calls, trustedDashboardEvent } = createHarness();

  assert.deepStrictEqual(
    await ipcMain.invokeFrom(trustedDashboardEvent, "dashboard:quick-pending"),
    { status: "ok", revision: 7 }
  );
  await ipcMain.invokeFrom(trustedDashboardEvent, "dashboard:quick-enter", { revision: 7 });
  await ipcMain.invokeFrom(trustedDashboardEvent, "dashboard:quick-ready", { revision: 7 });
  await ipcMain.invokeFrom(
    trustedDashboardEvent,
    "dashboard:quick-activate",
    { sessionId: "s1", revision: 7 }
  );
  await ipcMain.invokeFrom(trustedDashboardEvent, "dashboard:quick-dismiss", { revision: 7 });
  assert.deepStrictEqual(calls.map(([name]) => name), [
    "quickEnter",
    "quickReady",
    "quickActivate",
    "quickDismiss",
  ]);

  // An untrusted sender is refused before the owner is consulted.
  calls.length = 0;
  for (const channel of [
    "dashboard:quick-pending",
    "dashboard:quick-enter",
    "dashboard:quick-ready",
    "dashboard:quick-activate",
    "dashboard:quick-dismiss",
  ]) {
    const result = await ipcMain.invoke(channel, { revision: 7 });
    assert.strictEqual(result.reason, "untrusted-dashboard-sender", channel);
  }
  assert.deepStrictEqual(calls, []);
});

test("session IPC delegates dashboard and HUD behavior", async () => {
  const { ipcMain, calls } = createHarness();

  assert.deepStrictEqual(await ipcMain.invoke("dashboard:get-snapshot"), {
    sessions: [{ id: "s1" }],
  });
  assert.deepStrictEqual(await ipcMain.invoke("dashboard:get-i18n"), {
    lang: "en",
    translations: { title: "Sessions" },
  });
  assert.deepStrictEqual(await ipcMain.invoke("session-hud:get-i18n"), {
    lang: "en",
    translations: { title: "Sessions" },
  });
  ipcMain.send("dashboard:focus-session", "dash-session");
  ipcMain.send("session-hud:focus-session", "hud-session");
  ipcMain.send("session-hud:set-pinned", true);
  ipcMain.send("session-hud:set-pinned", 0);
  assert.deepStrictEqual(await ipcMain.invoke("dashboard:hide-session", "hidden-session"), {
    status: "ok",
    hidden: "hidden-session",
  });
  assert.deepStrictEqual(
    await ipcMain.invoke("dashboard:set-session-alias", { sessionId: "s1", alias: "Frontend" }),
    { status: "ok", alias: "Frontend" }
  );
  assert.deepStrictEqual(
    await ipcMain.invoke("dashboard:open-session-folder", "folder-session"),
    { status: "ok" }
  );
  assert.deepStrictEqual(
    await ipcMain.invoke("session-hud:open-session-folder", "hud-folder-session"),
    { status: "ok" }
  );

  assert.deepStrictEqual(calls, [
    ["focusSession", "dash-session", { requestSource: "dashboard" }],
    ["focusSession", "hud-session", { requestSource: "hud" }],
    ["setSessionHudPinned", true],
    ["setSessionHudPinned", false],
    ["hideSession", "hidden-session"],
    ["setSessionAlias", { sessionId: "s1", alias: "Frontend" }],
    ["openSessionFolder", "folder-session"],
    ["openSessionFolder", "hud-folder-session"],
  ]);
});

test("attention marker opens Dashboard only for its own main frame without acknowledging sessions", async () => {
  const { ipcMain, calls, trustedStatusBadgeEvent } = createHarness();
  assert.deepStrictEqual(
    await ipcMain.invokeFrom(
      trustedStatusBadgeEvent,
      "session-status-badge:open-dashboard"
    ),
    { status: "ok" }
  );
  for (const event of [
    { sender: {}, senderFrame: trustedStatusBadgeEvent.senderFrame },
    { sender: trustedStatusBadgeEvent.sender },
    {
      sender: trustedStatusBadgeEvent.sender,
      senderFrame: { ...trustedStatusBadgeEvent.senderFrame },
    },
  ]) {
    assert.deepStrictEqual(
      await ipcMain.invokeFrom(event, "session-status-badge:open-dashboard"),
      { status: "error", reason: "untrusted-status-badge-sender" }
    );
  }
  assert.deepStrictEqual(calls, [["showDashboard", { source: "status-badge" }]]);
});

test("attention marker forwards reported widths only from its own frame", async () => {
  const { ipcMain, calls, trustedStatusBadgeEvent, trustedDashboardEvent } = createHarness();
  for (const width of [26, 96, 96.5, 200]) {
    assert.deepStrictEqual(
      await ipcMain.invokeFrom(trustedStatusBadgeEvent, "session-status-badge:report-width", width),
      { status: "ok" }
    );
  }
  assert.deepStrictEqual(calls, [
    ["reportStatusBadgeWidth", 26],
    ["reportStatusBadgeWidth", 96],
    ["reportStatusBadgeWidth", 96.5],
    ["reportStatusBadgeWidth", 200],
  ]);

  for (const event of [
    trustedDashboardEvent,
    { sender: {}, senderFrame: trustedStatusBadgeEvent.senderFrame },
    { sender: trustedStatusBadgeEvent.sender },
    {
      sender: trustedStatusBadgeEvent.sender,
      senderFrame: { ...trustedStatusBadgeEvent.senderFrame },
    },
  ]) {
    assert.deepStrictEqual(
      await ipcMain.invokeFrom(event, "session-status-badge:report-width", 96),
      { status: "error", reason: "untrusted-status-badge-sender" }
    );
  }
  assert.strictEqual(calls.length, 4);
});

test("attention marker reports invalid width status when the coordinator rejects it", async () => {
  const rejected = [];
  const { ipcMain, trustedStatusBadgeEvent } = createHarness({
    reportStatusBadgeWidth: (width) => {
      rejected.push(width);
      return false;
    },
  });
  assert.deepStrictEqual(
    await ipcMain.invokeFrom(trustedStatusBadgeEvent, "session-status-badge:report-width", 201),
    { status: "error", reason: "invalid-status-badge-width" }
  );
  assert.deepStrictEqual(rejected, [201]);
});

test("dashboard and HUD open-folder IPC accept only a sessionId string", async () => {
  const { ipcMain, calls } = createHarness();
  for (const channel of ["dashboard:open-session-folder", "session-hud:open-session-folder"]) {
    for (const bad of [null, undefined, "", 42, { sessionId: "s1", cwd: "/tmp" }]) {
      const result = await ipcMain.invoke(channel, bad);
      assert.strictEqual(result.status, "error");
    }
  }
  assert.deepStrictEqual(calls, []);
});

test("Kimi quota Dashboard IPC accepts only the real Dashboard main frame", async () => {
  const { ipcMain, calls, trustedDashboardEvent } = createHarness();

  assert.deepStrictEqual(
    await ipcMain.invokeFrom(trustedDashboardEvent, "dashboard:get-kimi-quota-status"),
    {
      status: "ok",
      configured: true,
      decryptable: true,
      collectionEnabled: true,
      agentEnabled: true,
    }
  );
  assert.deepStrictEqual(
    await ipcMain.invokeFrom(trustedDashboardEvent, "dashboard:refresh-kimi-quota"),
    { status: "ok" }
  );
  assert.deepStrictEqual(calls, [["refreshKimiQuota"]]);

  for (const event of [
    { sender: trustedDashboardEvent.sender },
    { sender: {}, senderFrame: trustedDashboardEvent.senderFrame },
    { sender: trustedDashboardEvent.sender, senderFrame: { ...trustedDashboardEvent.senderFrame } },
  ]) {
    assert.deepStrictEqual(
      await ipcMain.invokeFrom(event, "dashboard:refresh-kimi-quota"),
      { status: "error", reason: "untrusted-dashboard-sender" }
    );
  }
  assert.deepStrictEqual(calls, [["refreshKimiQuota"]]);
});

test("session history IPC accepts only the real Dashboard main frame", async () => {
  const { ipcMain, calls, trustedDashboardEvent } = createHarness();
  const historyKey = "a".repeat(32);

  assert.deepStrictEqual(
    await ipcMain.invokeFrom(trustedDashboardEvent, "dashboard:get-session-history"),
    [{ agentId: "claude-code", sessionId: "h1", cwd: "/work" }]
  );
  assert.deepStrictEqual(
    await ipcMain.invokeFrom(
      trustedDashboardEvent,
      "dashboard:resume-session",
      { agentId: "claude-code", historyKey }
    ),
    { status: "ok" }
  );
  assert.deepStrictEqual(calls, [
    ["getSessionHistory"],
    ["resumeSessionFromHistory", { agentId: "claude-code", historyKey }],
  ]);

  // Rows expose working-directory paths and resuming spawns a real process,
  // so a near-miss sender must not reach either owner.
  calls.length = 0;
  for (const event of [
    { sender: trustedDashboardEvent.sender },
    { sender: {}, senderFrame: trustedDashboardEvent.senderFrame },
    { sender: trustedDashboardEvent.sender, senderFrame: { ...trustedDashboardEvent.senderFrame } },
  ]) {
    for (const channel of ["dashboard:get-session-history", "dashboard:resume-session"]) {
      assert.deepStrictEqual(
        await ipcMain.invokeFrom(event, channel, { agentId: "claude-code", historyKey }),
        { status: "error", reason: "untrusted-dashboard-sender" },
        channel
      );
    }
  }
  assert.deepStrictEqual(calls, []);
});

test("resume-session takes exactly an agentId/opaque-historyKey pair", async () => {
  const { ipcMain, calls, trustedDashboardEvent } = createHarness();

  for (const bad of [
    null,
    undefined,
    "claude-code",
    42,
    [],
    {},
    { historyKey: "a".repeat(32) },
    { agentId: "claude-code" },
    { agentId: "claude-code", historyKey: "" },
    { agentId: "claude-code", historyKey: "not-opaque" },
    { agentId: "", historyKey: "a".repeat(32) },
    { agentId: "claude-code", historyKey: "a".repeat(32), mode: "resume-dangerous" },
    { agentId: "claude-code", historyKey: "a".repeat(32), cwd: "/somewhere/else" },
  ]) {
    assert.deepStrictEqual(
      await ipcMain.invokeFrom(trustedDashboardEvent, "dashboard:resume-session", bad),
      { status: "invalid" },
      JSON.stringify(bad)
    );
  }
  // Above all: no extra field may ride along. cwd is resolved in main from the
  // store, and a dangerous-mode flag has no route in from the Dashboard.
  assert.deepStrictEqual(calls, []);
});

test("session IPC owns dashboard open bridges", () => {
  const { ipcMain, calls } = createHarness();

  ipcMain.send("session-hud:open-dashboard");
  ipcMain.send("settings:open-dashboard");
  ipcMain.send("show-dashboard");

  assert.deepStrictEqual(calls, [
    ["showDashboard", { source: "hud" }],
    ["showDashboard", { source: "settings" }],
    ["showDashboard", undefined],
  ]);
});

test("session automation IPC accepts only the two narrow renderer payloads", async () => {
  const { ipcMain, calls } = createHarness();
  assert.deepStrictEqual(
    await ipcMain.invoke("dashboard:set-session-automation", {
      sessionId: "s1",
      mode: "auto-tools",
    }),
    { status: "applied" }
  );
  assert.deepStrictEqual(
    await ipcMain.invoke("dashboard:clear-session-automation-grant", { grantId: "g1" }),
    { status: "applied" }
  );
  for (const payload of [
    { sessionId: "s1", mode: "auto-tools", agentId: "claude-code" },
    { sessionId: "s1", mode: "unattended" },
    { mode: "off" },
  ]) {
    assert.deepStrictEqual(
      await ipcMain.invoke("dashboard:set-session-automation", payload),
      { status: "invalid" }
    );
  }
  assert.deepStrictEqual(
    await ipcMain.invoke("dashboard:clear-session-automation-grant", {
      grantId: "g1",
      target: "remote-revoke",
    }),
    { status: "invalid" }
  );
  assert.deepStrictEqual(calls, [
    [
      "setSessionAutomationOverride",
      { sessionId: "s1", mode: "auto-tools" },
      { sender: "sender-web-contents" },
    ],
    ["clearSessionAutomationGrant", { grantId: "g1" }],
  ]);
});

test("session:ack-completion returns {status:ok} when ack lands", async () => {
  const { ipcMain, calls } = createHarness({
    ackSessionCompletion: (sessionId) => {
      calls.push(["ackSessionCompletion", sessionId]);
      return true;
    },
  });
  const result = await ipcMain.invoke("session:ack-completion", "s1");
  assert.deepStrictEqual(result, { status: "ok" });
  assert.deepStrictEqual(calls, [["ackSessionCompletion", "s1"]]);
});

test("session:ack-completion returns noop when session missing or unflagged", async () => {
  const { ipcMain } = createHarness({
    ackSessionCompletion: () => false,
  });
  const result = await ipcMain.invoke("session:ack-completion", "s-missing");
  assert.deepStrictEqual(result, { status: "noop", reason: "not-pending-or-missing" });
});

test("session:ack-completion returns error when ackSessionCompletion throws", async () => {
  const { ipcMain } = createHarness({
    ackSessionCompletion: () => { throw new Error("boom"); },
  });
  const result = await ipcMain.invoke("session:ack-completion", "s1");
  assert.strictEqual(result.status, "error");
  assert.strictEqual(result.message, "boom");
});

test("session:ack-completion validates sessionId payload", async () => {
  const { ipcMain } = createHarness();
  for (const bad of [null, undefined, "", 42, { id: "s1" }]) {
    const result = await ipcMain.invoke("session:ack-completion", bad);
    assert.strictEqual(result.status, "error", `expected error for payload ${JSON.stringify(bad)}`);
  }
});

test("dashboard:set-session-manual-unread accepts only the trusted Dashboard main frame and exact payload", async () => {
  const { ipcMain, calls, trustedDashboardEvent, trustedSessionHudEvent } = createHarness();

  assert.deepStrictEqual(
    await ipcMain.invokeFrom(
      trustedDashboardEvent,
      "dashboard:set-session-manual-unread",
      { sessionId: "s1", unread: true }
    ),
    { status: "ok", manuallyUnread: true }
  );
  assert.deepStrictEqual(
    await ipcMain.invokeFrom(
      trustedDashboardEvent,
      "dashboard:set-session-manual-unread",
      { sessionId: "s1", unread: false }
    ),
    { status: "ok", manuallyUnread: false }
  );

  for (const event of [
    trustedSessionHudEvent,
    { sender: {}, senderFrame: trustedDashboardEvent.senderFrame },
    { sender: trustedDashboardEvent.sender },
    { sender: trustedDashboardEvent.sender, senderFrame: { ...trustedDashboardEvent.senderFrame } },
  ]) {
    assert.deepStrictEqual(
      await ipcMain.invokeFrom(event, "dashboard:set-session-manual-unread", { sessionId: "s1", unread: true }),
      { status: "error", reason: "untrusted-dashboard-sender" }
    );
  }

  for (const args of [
    [null],
    [undefined],
    ["s1"],
    [{}],
    [{ sessionId: "s1" }],
    [{ unread: true }],
    [{ sessionId: "", unread: true }],
    [{ sessionId: "x".repeat(513), unread: true }],
    [{ sessionId: "s1", unread: "true" }],
    [{ sessionId: "s1", unread: 1 }],
    [{ sessionId: "s1", unread: true, extra: 1 }],
    [{ sessionId: "s1", unread: true }, "extra-arg"],
  ]) {
    assert.deepStrictEqual(
      await ipcMain.invokeFrom(trustedDashboardEvent, "dashboard:set-session-manual-unread", ...args),
      { status: "invalid" },
      JSON.stringify(args)
    );
  }

  assert.deepStrictEqual(calls, [
    ["setSessionManualUnread", "s1", true],
    ["setSessionManualUnread", "s1", false],
  ]);
});

test("session-hud:show-session-context-menu accepts only the trusted HUD main frame and a valid sessionId", async () => {
  const { ipcMain, calls, trustedSessionHudEvent, trustedDashboardEvent } = createHarness();

  assert.deepStrictEqual(
    await ipcMain.invokeFrom(trustedSessionHudEvent, "session-hud:show-session-context-menu", "s1"),
    { status: "ok" }
  );

  for (const event of [
    trustedDashboardEvent,
    { sender: {}, senderFrame: trustedSessionHudEvent.senderFrame },
    { sender: trustedSessionHudEvent.sender },
    { sender: trustedSessionHudEvent.sender, senderFrame: { ...trustedSessionHudEvent.senderFrame } },
  ]) {
    assert.deepStrictEqual(
      await ipcMain.invokeFrom(event, "session-hud:show-session-context-menu", "s1"),
      { status: "error", reason: "untrusted-session-hud-sender" }
    );
  }

  for (const args of [
    [null],
    [undefined],
    [""],
    [42],
    [{ sessionId: "s1" }],
    ["x".repeat(513)],
    ["s1", "extra"],
  ]) {
    assert.deepStrictEqual(
      await ipcMain.invokeFrom(trustedSessionHudEvent, "session-hud:show-session-context-menu", ...args),
      { status: "invalid" },
      JSON.stringify(args)
    );
  }

  assert.deepStrictEqual(calls, [["showSessionHudContextMenu", "s1"]]);
});

test("registerSessionIpc requires ackSessionCompletion dep", () => {
  assert.throws(
    () => registerSessionIpc({
      ipcMain: new FakeIpcMain(),
      getSessionSnapshot: () => ({}),
      getI18n: () => ({}),
      focusSession: () => {},
      hideSession: () => {},
      setSessionAlias: () => {},
      showDashboard: () => {},
      setSessionHudPinned: () => {},
      openSessionFolder: () => {},
      setSessionAutomationOverride: () => {},
      clearSessionAutomationGrant: () => {},
      // ackSessionCompletion intentionally absent
    }),
    /ackSessionCompletion/
  );
});

test("dashboard renderer wires the Mark-read button + ackCompletion fallback (source check)", () => {
  // The renderer module runs in a browser context; a full DOM harness
  // would be heavy. The contract this test enforces is structural:
  // (1) Mark-read button mounts gated on requiresCompletionAck,
  // (2) Jump-to-terminal click awaits ackCompletion,
  // (3) Mark-read click awaits invoke result and re-enables on failure.
  // Manual QA covers the actual click flow.
  const rendererSrc = fs.readFileSync(
    path.join(__dirname, "..", "src", "dashboard-renderer.js"),
    "utf8"
  );
  assert.ok(rendererSrc.includes("session.requiresCompletionAck === true"),
    "Mark-read button visibility must gate on requiresCompletionAck");
  assert.ok(rendererSrc.includes("createMarkReadButton"),
    "Mark-read button helper missing");
  assert.ok(rendererSrc.includes("dashboardAPI.ackCompletion"),
    "Renderer must call dashboardAPI.ackCompletion");
  // Failure path re-enables the button so the user can retry
  assert.ok(/result\.status !== "ok"[\s\S]+button\.disabled = false/.test(rendererSrc),
    "Mark-read click must re-enable button on ack failure");

  const i18nSrc = fs.readFileSync(path.join(__dirname, "..", "src", "i18n.js"), "utf8");
  // Both new keys must appear once in every supported language table.
  for (const key of ["dashboardMarkRead", "dashboardMarkReadTitle"]) {
    const matches = i18nSrc.match(new RegExp(`\\b${key}:`, "g"));
    const matchCount = matches ? matches.length : 0;
    assert.strictEqual(matchCount, SUPPORTED_LANGS.length,
      `${key} should appear in all ${SUPPORTED_LANGS.length} supported language tables (saw ${matchCount})`);
  }
});

test("Dashboard exposes the trusted Kimi quota refresh bridge and localized action", () => {
  const rendererSrc = fs.readFileSync(path.join(__dirname, "..", "src", "dashboard-renderer.js"), "utf8");
  const preloadSrc = fs.readFileSync(path.join(__dirname, "..", "src", "preload-dashboard.js"), "utf8");
  const htmlSrc = fs.readFileSync(path.join(__dirname, "..", "src", "dashboard.html"), "utf8");
  const i18nSrc = fs.readFileSync(path.join(__dirname, "..", "src", "i18n.js"), "utf8");

  // The refresh button is built by the renderer inside the Kimi quota
  // section header, not static markup in dashboard.html.
  assert.match(rendererSrc, /quota-refresh-button/);
  assert.match(htmlSrc, /\.quota-refresh-button\s*\{/);
  assert.match(preloadSrc, /dashboard:get-kimi-quota-status/);
  assert.match(preloadSrc, /dashboard:refresh-kimi-quota/);
  assert.match(rendererSrc, /refreshKimiQuotaFromDashboard/);
  for (const key of [
    "dashboardKimiQuotaRefresh",
    "dashboardKimiQuotaRefreshing",
    "dashboardKimiQuotaUpdated",
    "dashboardKimiQuotaRefreshFailed",
    "dashboardKimiQuotaEmpty",
    "dashboardKimiQuotaRefreshShort",
  ]) {
    const matches = i18nSrc.match(new RegExp(`\\b${key}:`, "g"));
    assert.strictEqual(matches ? matches.length : 0, SUPPORTED_LANGS.length);
  }
});

test("main forwards dashboard open source options into session IPC", () => {
  const mainSource = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
  const preservesOptions = [
    /registerSessionIpc\(\{[\s\S]*?showDashboard\s*,/,
    /registerSessionIpc\(\{[\s\S]*?showDashboard:\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*=>\s*showDashboard\(\s*\1\s*\)/,
    /registerSessionIpc\(\{[\s\S]*?showDashboard:\s*\(\s*\.\.\.\s*([A-Za-z_$][\w$]*)\s*\)\s*=>\s*showDashboard\(\s*\.\.\.\s*\1\s*\)/,
  ].some((pattern) => pattern.test(mainSource));

  assert.strictEqual(
    preservesOptions,
    true,
    "main.js should preserve dashboard open options when wiring session IPC"
  );
});
