"use strict";

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");
const { i18n, SUPPORTED_LANGS } = require("../src/i18n");
const { computeHudLayout } = require("../src/session-hud").__test;

class FakeClassList {
  constructor(element) { this.element = element; }
  _set() { return new Set(this.element.className.split(/\s+/).filter(Boolean)); }
  _commit(set) { this.element.className = [...set].join(" "); }
  add(...names) {
    const set = this._set();
    for (const name of names) set.add(name);
    this._commit(set);
  }
  remove(...names) {
    const set = this._set();
    for (const name of names) set.delete(name);
    this._commit(set);
  }
  toggle(name, force) {
    const set = this._set();
    const shouldAdd = force === undefined ? !set.has(name) : Boolean(force);
    if (shouldAdd) set.add(name);
    else set.delete(name);
    this._commit(set);
    return shouldAdd;
  }
  contains(name) { return this._set().has(name); }
}

class FakeElement {
  constructor(tagName) {
    this.tagName = String(tagName).toUpperCase();
    this.className = "";
    this.classList = new FakeClassList(this);
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.listeners = new Map();
    this.textContent = "";
    this.title = "";
    this.hidden = false;
    this.disabled = false;
    this.style = {};
  }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  replaceChildren(...children) {
    const document = this.ownerDocument;
    if (document && document.activeElement !== this && this.contains(document.activeElement)) {
      document.activeElement = document.body;
    }
    for (const child of this.children) child.parentNode = null;
    this.children = children;
    for (const child of children) child.parentNode = this;
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(name, listener) {
    if (!this.listeners.has(name)) this.listeners.set(name, []);
    this.listeners.get(name).push(listener);
  }
  async dispatch(name) {
    const event = { stopPropagation() {}, preventDefault() {}, key: "" };
    for (const listener of this.listeners.get(name) || []) await listener(event);
  }
  querySelector(selector) {
    if (!selector.startsWith(".")) return null;
    return byClass(this, selector.slice(1))[0] || null;
  }
  contains(target) { return target === this || descendants(this).includes(target); }
  closest(selector) {
    if (!selector.startsWith(".")) return null;
    const className = selector.slice(1);
    let current = this;
    while (current) {
      if (current.classList && current.classList.contains(className)) return current;
      current = current.parentNode;
    }
    return null;
  }
  replaceWith() {}
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  select() {}
}

function createDocument(ids) {
  const elements = new Map(ids.map((id) => [id, new FakeElement("div")]));
  const document = {
    title: "",
    activeElement: null,
    body: new FakeElement("body"),
    documentElement: { clientHeight: 0 },
    createElement: (tag) => {
      const element = new FakeElement(tag);
      element.ownerDocument = document;
      return element;
    },
    createTextNode: (text) => ({ textContent: String(text), children: [] }),
    createDocumentFragment: () => new FakeElement("fragment"),
    getElementById: (id) => elements.get(id) || null,
    querySelectorAll: () => [],
    contains: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
    elements,
  };
  document.body.ownerDocument = document;
  for (const element of elements.values()) element.ownerDocument = document;
  return document;
}

function descendants(root) {
  const result = [];
  for (const child of root.children || []) {
    result.push(child, ...descendants(child));
  }
  return result;
}

function byClass(root, className) {
  return descendants(root).filter((element) =>
    element.classList && element.classList.contains(className));
}

async function flush() {
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

function translations() {
  return {
    dashboardWindowTitle: "Sessions",
    dashboardCount: "{n} active",
    dashboardJumpTerminal: "Jump",
    dashboardOpenCodexSession: "Open Codex Session",
    dashboardOpenDshDesktop: "Open DeepSeek Harness",
    dashboardOpenFolder: "Open Folder",
    sessionFocusUnavailableRemote: "Remote sessions cannot focus a terminal on this computer.",
    sessionFocusUnavailableWebui: "WebUI sessions do not have a local terminal window.",
    sessionFocusUnavailableMissingTerminalInfo: "This session did not provide terminal window information.",
    sessionFocusUnavailableCodexProfile: "Switch to this profile in Codex before opening the session.",
    sessionFocusCodeBuddyAmbiguous: i18n.en.sessionFocusCodeBuddyAmbiguous,
    sessionFocusCheckingWindow: i18n.en.sessionFocusCheckingWindow,
    sessionOpenFolderFailed: "Could not open folder: {reason}",
    sessionOpenFolderUnavailable: "This folder is no longer available.",
    sessionJustNow: "now",
    sessionHudElapsedSec: "{n}s",
    sessionMinAgo: "{n}m",
    sessionHrAgo: "{n}h",
    sessionBadgeIdle: "Idle",
    sessionBadgeDone: "Done",
    sessionBadgeInterrupted: "Interrupted",
    sessionNotification: "Waiting",
    sessionJuggling: "Multitasking",
    sessionThinking: "Thinking",
    sessionWorking: "Working",
    sessionExecuting: "Executing",
    sessionLocal: "Local",
    sessionAutomationLabel: "Session automation",
    sessionAutomationFollowGlobal: "Follow global",
    sessionAutomationAsk: "Always ask",
    sessionAutomationAutoTools: "Auto-allow tools",
    sessionAutomationUnavailableValue: "Unavailable",
    sessionAutomationUnavailable: "Per-session settings unavailable.",
    sessionAutomationUnavailableCodexDesktop: "Codex Desktop does not support per-session permission settings yet.",
    sessionAutomationChangeFailed: "Could not update session automation.",
    sessionAutomationOrphansTitle: "Ended or hidden sessions",
    sessionAutomationOrphansHint: "These overrides remain active until revoked.",
    sessionAutomationRevoke: "Revoke",
    dashboardKimiQuotaRefresh: "Refresh Kimi quota",
    dashboardKimiQuotaRefreshing: "Refreshing Kimi…",
    dashboardKimiQuotaUpdated: "Kimi quota updated.",
    dashboardKimiQuotaRefreshFailed: "Refresh failed: {reason}",
    dashboardKimiQuotaEmpty: "No quota data yet. Click refresh to fetch it.",
    dashboardKimiQuotaRefreshShort: "Refresh",
    dashboardModel: "Model",
    dashboardContextUsage: "Context usage",
    dashboardMarkRead: "Mark read",
    dashboardMarkReadTitle: "Acknowledge this remote session.",
    sessionMarkUnread: "Mark unread",
    sessionMarkUnreadTitle: "Keep unread reminder.",
    sessionClearUnread: "Clear unread",
    sessionClearUnreadTitle: "Remove unread reminder.",
    sessionUnreadBadge: "Unread",
  };
}

function session(id, overrides = {}) {
  return {
    id,
    displayTitle: id,
    state: "idle",
    badge: "idle",
    updatedAt: Date.now(),
    canFocus: false,
    sourceType: "local",
    host: null,
    platform: null,
    cwd: "/safe/project",
    ...overrides,
  };
}

async function loadDashboard(
  sessions,
  openResult = { status: "ok" },
  snapshotOverrides = {},
  automationResult = { status: "applied" },
  kimiOptions = {}
) {
  const document = createDocument([
    "title",
    "count",
    "content",
    "quotaSummary",
  ]);
  const openCalls = [];
  const automationCalls = [];
  const kimiRefreshCalls = [];
  const manualUnreadCalls = [];
  const ackCalls = [];
  let renderInterval = null;
  let snapshotListener = null;
  const api = {
    onLangChange: () => {},
    onSessionSnapshot: (listener) => { snapshotListener = listener; },
    getI18n: async () => ({ lang: "en", translations: translations() }),
    getSnapshot: async () => ({
      sessions,
      groups: [{ host: "", ids: sessions.map((s) => s.id) }],
      ...snapshotOverrides,
    }),
    openSessionFolder: async (...args) => {
      openCalls.push(args);
      return typeof openResult === "function" ? openResult(...args) : openResult;
    },
    focusSession: () => {},
    ackCompletion: async (sessionId) => {
      ackCalls.push(sessionId);
      return { status: "noop" };
    },
    setSessionManualUnread: async (payload) => {
      manualUnreadCalls.push(payload);
      return { status: "ok", manuallyUnread: payload.unread };
    },
    hideSession: async () => ({ status: "ok" }),
    setSessionAutomationOverride: async (payload) => {
      automationCalls.push(["set", payload]);
      return typeof automationResult === "function"
        ? automationResult("set", payload)
        : automationResult;
    },
    clearSessionAutomationGrant: async (payload) => {
      automationCalls.push(["clear", payload]);
      return typeof automationResult === "function"
        ? automationResult("clear", payload)
        : automationResult;
    },
    getKimiQuotaStatus: async () => kimiOptions.status || {
      status: "ok",
      configured: false,
      decryptable: false,
      collectionEnabled: false,
      agentEnabled: true,
    },
    refreshKimiQuota: async () => {
      kimiRefreshCalls.push(true);
      return kimiOptions.refreshResult || { status: "ok" };
    },
  };
  const context = vm.createContext({
    window: { dashboardAPI: api }, document, console, Intl, Date,
    setInterval: (callback) => { renderInterval = callback; return 1; },
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb) => cb(),
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "session-focus-unavailable.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "language-picker.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "dashboard-renderer.js"), "utf8"), context);
  await flush();
  return {
    root: document.elements.get("content"),
    quotaSummary: document.elements.get("quotaSummary"),
    openCalls,
    automationCalls,
    kimiRefreshCalls,
    manualUnreadCalls,
    ackCalls,
    tickRender: () => { if (renderInterval) renderInterval(); },
    pushSnapshot: (nextSnapshot) => {
      if (snapshotListener) snapshotListener(nextSnapshot);
    },
    document,
  };
}

async function loadHud(sessions, openResult = { status: "ok" }) {
  const document = createDocument(["hud"]);
  const openCalls = [];
  const contextMenuCalls = [];
  const focusCalls = [];
  let snapshotListener = null;
  let feedbackTimeout = null;
  const api = {
    onLangChange: () => {},
    onSessionSnapshot: (listener) => { snapshotListener = listener; },
    getI18n: async () => ({ lang: "en", translations: translations() }),
    openSessionFolder: async (...args) => {
      openCalls.push(args);
      return typeof openResult === "function" ? openResult(...args) : openResult;
    },
    focusSession: (sessionId) => { focusCalls.push(sessionId); },
    ackCompletion: async () => ({ status: "noop" }),
    showSessionContextMenu: async (sessionId) => {
      contextMenuCalls.push(sessionId);
      return { status: "ok" };
    },
    openDashboard: () => {},
    setPinned: () => {},
  };
  const context = vm.createContext({
    window: { sessionHudAPI: api }, document, console, Date,
    setInterval: () => 0,
    setTimeout: (callback) => { feedbackTimeout = callback; return 1; },
    clearTimeout: () => { feedbackTimeout = null; },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "session-focus-unavailable.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "session-hud-tagged-fallback.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "session-hud-expanded.js"), "utf8"), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", "session-hud-renderer.js"), "utf8"), context);
  await flush();
  snapshotListener({ sessions, orderedIds: sessions.map((entry) => entry.id) });
  return {
    root: document.elements.get("hud"),
    openCalls,
    contextMenuCalls,
    focusCalls,
    pushSnapshot: (nextSessions = sessions, flags = {}) => snapshotListener({
      ...flags,
      sessions: nextSessions,
      orderedIds: nextSessions.map((entry) => entry.id),
    }),
    expireFeedback: async () => {
      const callback = feedbackTimeout;
      feedbackTimeout = null;
      if (callback) callback();
      await flush();
    },
  };
}

test("Dashboard renders local/remote/webui reasons and only local folder action", async () => {
  const { root } = await loadDashboard([
    session("local"),
    session("remote", { sourceType: "ssh", host: "host" }),
    session("webui", { platform: "webui" }),
  ]);
  assert.strictEqual(byClass(root, "card-unfocusable").length, 3);
  assert.deepStrictEqual(byClass(root, "focus-unavailable-reason").map((el) => el.textContent), [
    "This session did not provide terminal window information.",
    "Remote sessions cannot focus a terminal on this computer.",
    "WebUI sessions do not have a local terminal window.",
  ]);

  const cards = byClass(root, "card");
  const jumpButtons = (card) => descendants(card)
    .filter((el) => el.tagName === "BUTTON" && el.textContent === "Jump");
  assert.deepStrictEqual(jumpButtons(cards[0]).map((button) => button.disabled), [true]);
  assert.deepStrictEqual(jumpButtons(cards[1]), []);
  assert.deepStrictEqual(jumpButtons(cards[2]).map((button) => button.disabled), [true]);
  assert.strictEqual(byClass(root, "open-folder-button").length, 1);
});

test("Dashboard and HUD reflect local IDE discovery while a remote session stays open", async () => {
  const checking = session("remote-ide", { sourceType: "ssh", host: "host", agentId: "codebuddy",
    codebuddyClient: "CodeBuddyIDE", focusUnavailableReason: "local-frontend-unconfirmed" });
  const dashboard = await loadDashboard([checking]);
  const hud = await loadHud([checking]);
  await byClass(hud.root, "row-unfocusable")[0].dispatch("click");
  assert.strictEqual(byClass(hud.root, "session-inline-feedback")[0].textContent, i18n.en.sessionFocusCheckingWindow);

  const ambiguous = { ...checking, focusUnavailableReason: "local-frontend-codebuddy-ambiguous" };
  dashboard.pushSnapshot({ sessions: [ambiguous], groups: [{ host: "host", ids: [checking.id] }] });
  hud.pushSnapshot([ambiguous]);
  const reason = i18n.en.sessionFocusCodeBuddyAmbiguous;
  assert.strictEqual(byClass(dashboard.root, "focus-unavailable-reason")[0].textContent, reason);
  assert.strictEqual(byClass(hud.root, "row-unfocusable")[0].title, reason);
  assert.strictEqual(byClass(hud.root, "session-inline-feedback")[0].textContent, reason);

  hud.pushSnapshot([{ ...checking, canFocus: true, focusUnavailableReason: null }]);
  assert.strictEqual(byClass(hud.root, "session-inline-feedback").length, 0);
});

test("HUD and Dashboard render context usage with a percentage alone", async () => {
  const rows = [session("qoder", { agentId: "qoder", contextUsage: { percent: 37 } })];
  const hud = await loadHud(rows);
  const [chip] = byClass(hud.root, "usage-chip");
  assert.equal(chip?.textContent, "37%");
  assert.equal(chip?.title, "37%");

  const dashboard = await loadDashboard(rows);
  assert.deepEqual(byClass(dashboard.root, "context-usage-row").map((row) => row.textContent), ["Context usage: 37%"]);
});

test("Dashboard labels a DSH desktop target as opening the app, not the terminal", async () => {
  const { root } = await loadDashboard([
    session("dsh", {
      canFocus: true,
      focusTarget: { type: "dsh-desktop", url: "dsh://open" },
    }),
  ]);
  const openButtons = descendants(root)
    .filter((el) => el.tagName === "BUTTON" && el.textContent === "Open DeepSeek Harness");
  assert.strictEqual(openButtons.length, 1);
  assert.strictEqual(openButtons[0].disabled, false);
  assert.strictEqual(
    descendants(root).filter((el) => el.tagName === "BUTTON" && el.textContent === "Jump").length,
    0
  );
});

test("Dashboard hosts the manual Kimi quota refresh inside the Kimi quota section", async () => {
  const dashboard = await loadDashboard(
    [],
    { status: "ok" },
    {},
    { status: "applied" },
    {
      status: {
        status: "ok",
        configured: true,
        decryptable: true,
        collectionEnabled: true,
        agentEnabled: true,
      },
    }
  );

  // Connected but nothing reported yet: the section stays visible with an
  // empty hint so the refresh that fetches the first numbers has a home.
  const button = byClass(dashboard.quotaSummary, "quota-refresh-button")[0];
  assert.ok(button, "Kimi quota section header should host the refresh button");
  assert.strictEqual(button.disabled, false);
  assert.strictEqual(button.title, "Refresh Kimi quota");
  assert.strictEqual(byClass(dashboard.quotaSummary, "quota-empty-hint").length, 1);

  await button.dispatch("click");
  await flush();

  assert.strictEqual(dashboard.kimiRefreshCalls.length, 1);
  assert.strictEqual(button.disabled, false);
  const feedback = byClass(dashboard.quotaSummary, "quota-refresh-feedback")[0];
  assert.ok(feedback, "Kimi quota section header should host the refresh feedback");
  assert.strictEqual(feedback.hidden, false);
  assert.strictEqual(feedback.textContent, "Kimi quota updated.");
});

test("Dashboard renders no Kimi quota section or refresh for a disconnected key", async () => {
  const dashboard = await loadDashboard([]);

  assert.strictEqual(byClass(dashboard.quotaSummary, "quota-refresh-button").length, 0);
  assert.strictEqual(byClass(dashboard.quotaSummary, "quota-section").length, 0);
});

test("Dashboard quota bars apply the same warn and hot boundaries as Orbit", async () => {
  const dashboard = await loadDashboard([], { status: "ok" }, {
    accountQuota: [{
      host: null,
      claudeQuota: {
        lastSeenAt: Date.now(),
        group: {
          claudeFiveHour: { usedPercent: 59 },
          claudeWeekly: { usedPercent: 60 },
        },
      },
      codexQuota: {
        lastSeenAt: Date.now(),
        group: {
          codexFiveHour: { usedPercent: 85 },
          codexWeekly: { usedPercent: 86 },
        },
      },
    }],
  });

  const classesByWidth = new Map(
    byClass(dashboard.quotaSummary, "quota-bar-fill")
      .map((fill) => [fill.style.width, fill.className])
  );
  assert.match(classesByWidth.get("59%"), /\bsev-ok\b/);
  assert.match(classesByWidth.get("60%"), /\bsev-warn\b/);
  assert.match(classesByWidth.get("85%"), /\bsev-warn\b/);
  assert.match(classesByWidth.get("86%"), /\bsev-hot\b/);
});

test("Dashboard renders the resolved custom agent name instead of its raw id", async () => {
  const { root } = await loadDashboard([
    session("custom", {
      agentId: "custom-nova-0123456789ab",
      agentName: "Nova AI",
    }),
  ]);

  const meta = byClass(root, "meta")[0];
  const renderedText = meta.children.map((child) => child.textContent || "").join("");
  assert.match(renderedText, /Nova AI/);
  assert.doesNotMatch(renderedText, /custom-nova/);
});

test("Dashboard keeps curated labels for built-in agents", async () => {
  const { root } = await loadDashboard([
    session("codex", { agentId: "codex", agentName: "Codex CLI" }),
  ]);

  const meta = byClass(root, "meta")[0];
  const renderedText = meta.children.map((child) => child.textContent || "").join("");
  assert.match(renderedText, /Codex/);
  assert.doesNotMatch(renderedText, /Codex CLI/);
});

test("Dashboard folder click sends only id and exposes open failure", async () => {
  const { root, openCalls } = await loadDashboard([session("local")], { status: "error", message: "denied" });
  await byClass(root, "open-folder-button")[0].dispatch("click");
  assert.deepStrictEqual(openCalls, [["local"]]);
  const feedback = byClass(root, "session-action-feedback")[0];
  assert.ok(feedback);
  assert.strictEqual(feedback.attributes["aria-live"], "polite");
  assert.strictEqual(feedback.textContent, "Could not open folder: denied");
});

test("Dashboard preserves folder pending and failure state across interval renders", async () => {
  let resolveOpen;
  const pendingResult = new Promise((resolve) => { resolveOpen = resolve; });
  const { root, openCalls, tickRender } = await loadDashboard(
    [session("local")],
    () => pendingResult
  );

  const clickPromise = byClass(root, "open-folder-button")[0].dispatch("click");
  await flush();
  tickRender();

  const replacementButton = byClass(root, "open-folder-button")[0];
  assert.strictEqual(replacementButton.disabled, true);
  await replacementButton.dispatch("click");
  assert.deepStrictEqual(openCalls, [["local"]]);

  resolveOpen({ status: "error", message: "slow denial" });
  await clickPromise;
  tickRender();
  assert.strictEqual(
    byClass(root, "session-action-feedback")[0].textContent,
    "Could not open folder: slow denial"
  );
  assert.strictEqual(byClass(root, "open-folder-button")[0].disabled, false);
});

test("Dashboard session automation sends only sessionId/mode and exact grantId", async () => {
  const configurable = session("configurable", {
    canConfigureSessionAutomation: true,
    sessionAutomationMode: "inherit",
  });
  const activeButIneligible = session("active", {
    canConfigureSessionAutomation: false,
    sessionAutomationMode: "auto-tools",
    sessionAutomationGrantId: "grant-current",
  });
  const inactiveIneligible = session("inactive", {
    agentId: "codex",
    canConfigureSessionAutomation: false,
    sessionAutomationMode: "inherit",
  });
  const { root, automationCalls } = await loadDashboard([
    configurable,
    activeButIneligible,
    inactiveIneligible,
  ]);
  const pickers = byClass(root, "session-automation-picker");
  assert.strictEqual(pickers.length, 2);
  assert.strictEqual(byClass(pickers[0], "language-picker-option").length, 3);
  assert.strictEqual(byClass(pickers[1], "language-picker-option").length, 2);
  assert.strictEqual(byClass(root, "session-automation-readonly").length, 1);

  const askOption = byClass(pickers[0], "language-picker-option")
    .find((option) => option.textContent === "Always ask");
  const inheritOption = byClass(pickers[1], "language-picker-option")
    .find((option) => option.textContent === "Follow global");
  await askOption.dispatch("click");
  await flush();
  await inheritOption.dispatch("click");
  await flush();

  assert.deepStrictEqual(JSON.parse(JSON.stringify(automationCalls)), [
    ["set", { sessionId: "configurable", mode: "off" }],
    ["clear", { grantId: "grant-current" }],
  ]);
});

test("Dashboard refreshes a closed focused automation picker before an immediate revoke", async () => {
  const initial = session("configurable", {
    canConfigureSessionAutomation: true,
    sessionAutomationMode: "inherit",
    sessionAutomationGrantId: null,
  });
  const harness = await loadDashboard([initial]);
  const firstPicker = byClass(harness.root, "session-automation-picker")[0];
  const firstTrigger = byClass(firstPicker, "language-picker-trigger")[0];
  const autoToolsOption = byClass(firstPicker, "language-picker-option")
    .find((option) => option.textContent === "Auto-allow tools");

  await firstTrigger.dispatch("click");
  await autoToolsOption.dispatch("click");
  await flush();
  harness.document.activeElement = firstTrigger;

  const updated = session("configurable", {
    canConfigureSessionAutomation: true,
    sessionAutomationMode: "auto-tools",
    sessionAutomationGrantId: "grant-new",
  });
  harness.pushSnapshot({
    sessions: [updated],
    groups: [{ host: "", ids: [updated.id] }],
  });

  const refreshedPicker = byClass(harness.root, "session-automation-picker")[0];
  const refreshedTrigger = byClass(refreshedPicker, "language-picker-trigger")[0];
  assert.strictEqual(harness.document.activeElement, refreshedTrigger, "snapshot refresh retains focus on the current control");
  const inheritOption = byClass(refreshedPicker, "language-picker-option")
    .find((option) => option.textContent === "Follow global");
  await refreshedTrigger.dispatch("click");
  await inheritOption.dispatch("click");
  await flush();

  assert.deepStrictEqual(JSON.parse(JSON.stringify(harness.automationCalls)), [
    ["set", { sessionId: "configurable", mode: "auto-tools" }],
    ["clear", { grantId: "grant-new" }],
  ]);
});

test("Dashboard renders unsupported Codex Desktop automation as an explained read-only value", async () => {
  const { root } = await loadDashboard([
    session("desktop", {
      agentId: "codex",
      canConfigureSessionAutomation: false,
      sessionAutomationMode: null,
      sessionAutomationGrantId: null,
      sessionAutomationDisabledReason: "unsupported-codex-originator",
      codexOriginator: "codex_work_desktop",
    }),
  ]);

  assert.strictEqual(byClass(root, "session-automation-picker").length, 0);
  assert.strictEqual(
    byClass(root, "session-automation-readonly")[0].textContent,
    "Unavailable"
  );
  assert.strictEqual(
    byClass(root, "session-automation-unavailable")[0].textContent,
    "Codex Desktop does not support per-session permission settings yet."
  );
});

test("Dashboard preserves a closed picker focus across ticks without reviving removed sessions", async () => {
  const configured = session("focused", { canConfigureSessionAutomation: true });
  const harness = await loadDashboard([configured]);
  let trigger = byClass(harness.root, "language-picker-trigger")[0];
  trigger.focus();
  for (let i = 0; i < 2; i++) {
    harness.tickRender();
    const next = byClass(harness.root, "language-picker-trigger")[0];
    assert.notStrictEqual(next, trigger);
    assert.strictEqual(harness.document.activeElement, next);
    trigger = next;
  }
  harness.pushSnapshot({ sessions: [], groups: [] });
  assert.strictEqual(byClass(harness.root, "session-automation-picker").length, 0);
  assert.strictEqual(harness.document.activeElement, harness.document.body, "a removed session cannot regain focus");
});

test("Dashboard releases the menu refresh guard after keyboard focus moves outside", async () => {
  const configured = session("menu", { canConfigureSessionAutomation: true, canFocus: true });
  const harness = await loadDashboard([configured]);
  const picker = byClass(harness.root, "session-automation-picker")[0];
  await byClass(picker, "language-picker-trigger")[0].dispatch("click");
  assert.strictEqual(picker.classList.contains("open"), true);
  harness.tickRender();
  assert.strictEqual(byClass(harness.root, "session-automation-picker")[0], picker);
  const outside = byClass(harness.root, "actions")[0].children[0];
  outside.focus();
  const newer = session("new", { agentId: "codex" });
  harness.pushSnapshot({ sessions: [configured, newer], groups: [{ host: "", ids: [configured.id, newer.id] }] });
  assert.strictEqual(byClass(harness.root, "card").length, 2);
  assert.strictEqual(picker.classList.contains("open"), false);
});

test("Dashboard hides unsupported non-Codex rows while retaining exact grant revocation", async () => {
  const sessions = ["pi", "qoder", "zcode", "deepseek-harness", "claude-code"].map((agentId) =>
    session(agentId, { agentId, canConfigureSessionAutomation: false }));
  const harness = await loadDashboard(sessions);
  assert.strictEqual(byClass(harness.root, "session-automation-row").length, 0);
  const retained = session("retained", { agentId: "pi", canConfigureSessionAutomation: false,
    sessionAutomationMode: "auto-tools", sessionAutomationGrantId: "retained-grant" });
  harness.pushSnapshot({ sessions: [retained], groups: [{ host: "", ids: [retained.id] }] });
  const picker = byClass(harness.root, "session-automation-picker")[0];
  await byClass(picker, "language-picker-option").find(option => option.textContent === "Follow global").dispatch("click");
  await flush();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(harness.automationCalls)), [["clear", { grantId: "retained-grant" }]]);
});

test("Dashboard labels only known Desktop originators as Codex Desktop", async () => {
  const { isCodexDesktopOriginator } = require("../hooks/codex-originator");
  for (const originator of ["codex desktop", " CODEX_WORK_DESKTOP ", "codex_vscode", "codex-exec", "unknown", null]) {
    const harness = await loadDashboard([session("unsupported", { agentId: "codex",
      canConfigureSessionAutomation: false, codexOriginator: originator,
      sessionAutomationDisabledReason: "unsupported-codex-session-source" })]);
    assert.strictEqual(byClass(harness.root, "session-automation-unavailable")[0].textContent,
      isCodexDesktopOriginator(originator)
        ? translations().sessionAutomationUnavailableCodexDesktop
        : translations().sessionAutomationUnavailable);
  }
});

test("Dashboard renders and revokes an orphan grant by exact grantId", async () => {
  const { root, automationCalls } = await loadDashboard([], { status: "ok" }, {
    sessionAutomationOrphans: [{
      agentId: "claude-code",
      sessionId: "ended",
      mode: "auto-tools",
      displayLabel: "Ended project",
      sessionAutomationGrantId: "grant-orphan",
    }],
  });

  assert.strictEqual(byClass(root, "automation-orphan-card").length, 1);
  assert.strictEqual(byClass(root, "automation-orphan-title")[0].textContent, "Ended project");
  const revoke = byClass(root, "automation-orphan-card")[0].children[1];
  await revoke.dispatch("click");
  assert.deepStrictEqual(JSON.parse(JSON.stringify(automationCalls)), [
    ["clear", { grantId: "grant-orphan" }],
  ]);
});

test("Dashboard keeps session automation failure feedback visible after rerender", async () => {
  const { root, tickRender } = await loadDashboard([
    session("configurable", {
      canConfigureSessionAutomation: true,
      sessionAutomationMode: "inherit",
    }),
  ], { status: "ok" }, {}, { status: "full" });
  const picker = byClass(root, "session-automation-picker")[0];
  const autoToolsOption = byClass(picker, "language-picker-option")
    .find((option) => option.textContent === "Auto-allow tools");
  await autoToolsOption.dispatch("click");
  await flush();

  tickRender();
  const refreshedPicker = byClass(root, "session-automation-picker")[0];
  assert.notStrictEqual(refreshedPicker, picker);
  assert.strictEqual(byClass(refreshedPicker, "language-picker-value")[0].textContent, "Follow global");
  assert.strictEqual(
    byClass(root, "session-automation-feedback")[0].textContent,
    "Could not update session automation."
  );
});

test("HUD status styles update live without rearming the completion bell", async () => {
  const rows = [session("completed", { badge: "done", canFocus: true }), session("quiet")];
  const { root, pushSnapshot } = await loadHud(rows);
  const labels = () => byClass(root, "state-chip").map(el => el.textContent);
  for (const hudStateLabelStyle of [undefined, "classic", "unknown"]) {
    pushSnapshot(rows, { hudStateLabelStyle });
    assert.deepStrictEqual(labels(), []);
    assert.strictEqual(byClass(root, "dot").length, 2);
    assert.strictEqual(byClass(root, "unread-bell").length, 1);
  }
  pushSnapshot(rows, { hudStateLabelStyle: "text" });
  assert.deepStrictEqual(labels(), ["Done", "Idle"]);
  assert.strictEqual(byClass(root, "dot").length, 0);
  assert.strictEqual(byClass(root, "unread-bell").length, 1);
  await byClass(root, "row")[0].dispatch("click");
  assert.strictEqual(byClass(root, "unread-bell").length, 0);
  assert.deepStrictEqual(labels(), ["Done", "Idle"]);

  pushSnapshot(rows, { hudStateLabelStyle: "dot-text" });
  assert.strictEqual(byClass(root, "dot-done").length, 1);
  assert.strictEqual(byClass(root, "dot-idle").length, 1);
  assert.strictEqual(byClass(root, "unread-bell").length, 0);
  assert.deepStrictEqual(labels(), ["Done", "Idle"]);
  pushSnapshot(rows, { hudShowStateLabels: false, hudStateLabelStyle: "text" });
  assert.strictEqual(byClass(root, "dot").length, 2);
  assert.deepStrictEqual(labels(), []);
});

test("HUD full labels preserve attention, subagent and interruption priority and row folding", async () => {
  const rows = [
    session("hidden", { hudHiddenByPreference: true, updatedAt: 100 }),
    session("waiting", { badge: "done", pendingAttention: true, updatedAt: 100 }),
    session("child", { badge: "done", activeSubagentCount: 1, updatedAt: 100 }),
    session("cancelled", { badge: "interrupted", pendingAttention: true, updatedAt: 100 }),
    session("thinking", { badge: "running", state: "thinking", updatedAt: 100 }),
    session("executing", { badge: "running", state: "executing", updatedAt: 100 }),
    session("working", { badge: "running", state: "working", updatedAt: 100 }),
  ];
  const { root, pushSnapshot } = await loadHud(rows);
  for (const hudStateLabelStyle of ["text", "dot-text"]) {
    pushSnapshot(rows, { hudStateLabelStyle });
    assert.deepStrictEqual(byClass(root, "state-chip").map(el => el.textContent),
      ["Waiting", "Multitasking", "Interrupted", "Thinking", "Executing"]);
    assert.strictEqual(byClass(root, "unread-bell").length, 0);
    assert.strictEqual(byClass(root, "row-folded").length, 1);
    assert.strictEqual(byClass(root, "dot").length, hudStateLabelStyle === "text" ? 0 : 6);
  }
});

function renderedHudRowTitles(root) {
  return byClass(root, "row")
    .filter((row) => !row.classList.contains("row-folded"))
    .map((row) => byClass(row, "title")[0].textContent);
}

test("PR #1454 follow-up: HUD expands the most recently active CodeBuddy rows and matches computeHudLayout", async () => {
  const orderedIds = ["cb5", "cb4", "cb3", "cb2", "cb1", "cb0"];
  const updatedAt = { cb5: 500, cb4: 400, cb3: 300, cb2: 200, cb1: 100, cb0: 600 };
  const rows = orderedIds.map((id) => session(id, { agentId: "codebuddy", updatedAt: updatedAt[id] }));
  const snapshot = { sessions: rows, orderedIds };
  const expected = computeHudLayout(snapshot);
  assert.deepStrictEqual(expected.expanded.map((row) => row.id), ["cb5", "cb4", "cb3", "cb2", "cb0"]);
  assert.deepStrictEqual(expected.folded.map((row) => row.id), ["cb1"]);
  const hud = await loadHud(rows);
  assert.deepStrictEqual(renderedHudRowTitles(hud.root), expected.expanded.map((row) => row.id));
  assert.strictEqual(byClass(hud.root, "row-folded").length, 1);

  const compact = computeHudLayout(snapshot, { showStateLabels: false });
  assert.deepStrictEqual(compact.expanded.map((row) => row.id), ["cb5", "cb4", "cb0"]);
  hud.pushSnapshot(rows, { hudShowStateLabels: false });
  assert.deepStrictEqual(renderedHudRowTitles(hud.root), compact.expanded.map((row) => row.id));
  assert.strictEqual(byClass(hud.root, "row-folded").length, 1);
});

test("PR #1454 follow-up: HUD expands the first rows when no CodeBuddy session exists", async () => {
  const rows = Array.from({ length: 6 }, (_, index) => session(`s${index}`, { updatedAt: 600 - index }));
  const snapshot = { sessions: rows, orderedIds: rows.map((row) => row.id) };
  const hud = await loadHud(rows);
  assert.deepStrictEqual(
    renderedHudRowTitles(hud.root),
    computeHudLayout(snapshot).expanded.map((row) => row.id)
  );
  assert.deepStrictEqual(renderedHudRowTitles(hud.root), ["s0", "s1", "s2", "s3", "s4"]);
  assert.strictEqual(byClass(hud.root, "row-folded").length, 1);

  hud.pushSnapshot(rows, { hudShowStateLabels: false });
  assert.deepStrictEqual(
    renderedHudRowTitles(hud.root),
    computeHudLayout(snapshot, { showStateLabels: false }).expanded.map((row) => row.id)
  );
  assert.deepStrictEqual(renderedHudRowTitles(hud.root), ["s0", "s1", "s2"]);
});

test("completed temporary chat preference changes HUD rows while Dashboard keeps the same sessions", async () => {
  const rows = [session("active", { state: "working" }),
    session("completed-temporary", { badge: "done", hudHiddenByPreference: true })];
  const hud = await loadHud(rows);
  assert.strictEqual(byClass(hud.root, "row").length, 1);
  const dashboard = await loadDashboard(rows);
  assert.strictEqual(byClass(dashboard.root, "card").length, 2);
  hud.pushSnapshot(rows.map(row => ({ ...row, hudHiddenByPreference: false })));
  assert.strictEqual(byClass(hud.root, "row").length, 2);
});

test("HUD unfocusable click explains why and offers folder only for local non-webui", async () => {
  const { root } = await loadHud([
    session("local"),
    session("remote", { sourceType: "ssh", host: "host" }),
    session("webui", { platform: "webui" }),
  ]);
  const rows = byClass(root, "row-unfocusable");
  assert.deepStrictEqual(rows.map((row) => row.title), [
    "This session did not provide terminal window information.",
    "Remote sessions cannot focus a terminal on this computer.",
    "WebUI sessions do not have a local terminal window.",
  ]);
  await rows[0].dispatch("click");
  assert.strictEqual(
    byClass(root, "session-inline-feedback")[0].textContent,
    "This session did not provide terminal window information."
  );
  assert.strictEqual(byClass(root, "open-folder-button").length, 1);
});

test("HUD labels additional Codex profiles and keeps their cards display-only", async () => {
  const { root } = await loadHud([
    session("company-session", {
      agentId: "codex",
      displayTitle: "Build",
      codexProfileId: "company",
      codexProfileLabel: "Company",
      canFocus: false,
    }),
  ]);
  assert.strictEqual(byClass(root, "title")[0].textContent, "Company · Build");
  assert.strictEqual(byClass(root, "row-unfocusable")[0].title,
    "Switch to this profile in Codex before opening the session.");
});

test("HUD folder click sends only id and exposes open failure", async () => {
  const { root, openCalls } = await loadHud([session("local")], { status: "not-available" });
  await byClass(root, "open-folder-button")[0].dispatch("click");
  assert.deepStrictEqual(openCalls, [["local"]]);
  assert.strictEqual(byClass(root, "session-inline-feedback")[0].textContent, "This folder is no longer available.");
});

test("HUD preserves folder pending state across snapshot renders", async () => {
  let resolveOpen;
  const pendingResult = new Promise((resolve) => { resolveOpen = resolve; });
  const harness = await loadHud([session("local")], () => pendingResult);

  const clickPromise = byClass(harness.root, "open-folder-button")[0].dispatch("click");
  await flush();
  harness.pushSnapshot();

  const replacementButton = byClass(harness.root, "open-folder-button")[0];
  assert.strictEqual(replacementButton.disabled, true);
  await replacementButton.dispatch("click");
  assert.deepStrictEqual(harness.openCalls, [["local"]]);

  resolveOpen({ status: "ok" });
  await clickPromise;
  assert.strictEqual(byClass(harness.root, "open-folder-button")[0].disabled, false);
});

test("HUD feedback survives snapshot renders and clears on its timeout", async () => {
  const harness = await loadHud([session("local")]);
  await byClass(harness.root, "row-unfocusable")[0].dispatch("click");
  harness.pushSnapshot();
  assert.strictEqual(
    byClass(harness.root, "session-inline-feedback")[0].textContent,
    "This session did not provide terminal window information."
  );

  await harness.expireFeedback();
  assert.strictEqual(byClass(harness.root, "session-inline-feedback").length, 0);
  assert.strictEqual(byClass(harness.root, "title")[0].textContent, "local");
});

test("unfocusable and folder feedback copy exists in all supported languages", () => {
  const keys = [
    "dashboardOpenFolder",
    "sessionOpenFolderFailed",
    "sessionOpenFolderUnavailable",
    "sessionFocusUnavailableRemote",
    "sessionFocusUnavailableWebui",
    "sessionFocusUnavailableMissingTerminalInfo",
    "sessionFocusUnavailableCodexProfile",
  ];
  for (const lang of SUPPORTED_LANGS) {
    for (const key of keys) assert.ok(i18n[lang][key], `${lang}.${key} is required`);
  }
});

test("Dashboard shows a model row only for sessions that report one", async () => {
  const { root } = await loadDashboard([
    session("with-model", { model: "claude-opus-5" }),
    session("without-model"),
  ]);

  const rows = byClass(root, "model-row");
  assert.strictEqual(rows.length, 1, "only the session reporting a model gets a row");
  assert.strictEqual(rows[0].textContent, "Model: claude-opus-5");
  // Long ids are ellipsized by CSS, so the full value must stay reachable.
  assert.strictEqual(rows[0].title, "claude-opus-5");
});

test("model row is its own line, not a chip inside the clipped meta row", async () => {
  // Regression guard: `.meta` is a single nowrap+overflow-hidden line, so a
  // model appended there is invisible at the dashboard's default 480px width.
  const { root } = await loadDashboard([session("with-model", { model: "claude-opus-5" })]);

  const meta = byClass(root, "meta")[0];
  assert.ok(meta, "meta row must still render");
  assert.ok(
    !descendants(meta).some((el) => String(el.textContent || "").includes("claude-opus-5")),
    "the model must not live inside the clipped meta row"
  );
  assert.strictEqual(byClass(root, "model-row").length, 1);
});

test("model copy exists in all supported languages", () => {
  for (const lang of SUPPORTED_LANGS) {
    assert.ok(i18n[lang].dashboardModel, `${lang}.dashboardModel is required`);
  }
});

test("HUD displays amber bell for manual unread, keeps it until main clears, and gates context menu by eligibility", async () => {
  const rows = [
    session("unread-focusable", { badge: "idle", canFocus: true, manuallyUnread: true, canMarkUnread: true }),
    session("unread-remote", { badge: "idle", canFocus: false, sourceType: "ssh", host: "box", manuallyUnread: true, canMarkUnread: true }),
    session("settled", { badge: "done", canFocus: true, manuallyUnread: false, canMarkUnread: true }),
    session("working", { badge: "running", state: "working", canFocus: true, manuallyUnread: false, canMarkUnread: false }),
  ];
  const hud = await loadHud(rows);

  // Two manual unread rows + one freshly-done row show bells initially.
  assert.strictEqual(byClass(hud.root, "unread-bell").length, 3);
  const renderedRows = byClass(hud.root, "row");

  // Left-clicking a manual-unread focusable row calls focusSession without optimistically clearing the bell.
  await renderedRows[0].dispatch("click");
  assert.deepStrictEqual(hud.focusCalls, ["unread-focusable"]);
  assert.strictEqual(byClass(byClass(hud.root, "row")[0], "unread-bell").length, 1);

  // Left-clicking a non-focusable manual-unread row shows feedback, then retains the bell after feedback expires.
  await byClass(hud.root, "row")[1].dispatch("click");
  await hud.expireFeedback();
  assert.strictEqual(byClass(byClass(hud.root, "row")[1], "unread-bell").length, 1);

  // Right-click opens context menu only for eligible/unread rows, never for working rows.
  for (const row of byClass(hud.root, "row")) {
    await row.dispatch("contextmenu");
  }
  assert.deepStrictEqual(hud.contextMenuCalls, ["unread-focusable", "unread-remote", "settled"]);

  // Main snapshot clearing manuallyUnread removes the bell.
  hud.pushSnapshot(rows.map((r) => (r.id === "unread-focusable" ? { ...r, manuallyUnread: false } : r)));
  assert.strictEqual(byClass(byClass(hud.root, "row")[0], "unread-bell").length, 0);
});

test("HUD clearing manual unread also dismisses the automatic bell for the same completion", async () => {
  const done = session("done", { badge: "done", canFocus: true, canMarkUnread: true, manuallyUnread: false });
  const hud = await loadHud([done]);
  assert.strictEqual(byClass(hud.root, "unread-bell").length, 1);

  hud.pushSnapshot([{ ...done, manuallyUnread: true }]);
  assert.strictEqual(byClass(hud.root, "unread-bell")[0].title, "Unread");
  hud.pushSnapshot([done]);
  assert.strictEqual(byClass(hud.root, "unread-bell").length, 0);
});

test("Dashboard stacks focusable card actions only when the manual unread button is present", async () => {
  const { root } = await loadDashboard([
    session("settled", { canFocus: true, canMarkUnread: true }),
    session("unread", { canFocus: true, manuallyUnread: true }),
    session("running", { canFocus: true, state: "working", badge: "running", canMarkUnread: false }),
  ]);
  const actions = byClass(root, "actions");
  assert.deepStrictEqual(actions.map((el) => byClass(el, "manual-unread-button").length), [1, 1, 0]);
  assert.deepStrictEqual(actions.map((el) => el.classList.contains("actions-stacked")), [true, true, false]);
});

test("Dashboard renders independent manual-unread indicator/toggle separate from remote completion ack", async () => {
  const remoteAck = session("remote-ack", {
    badge: "done",
    sourceType: "ssh",
    host: "box",
    requiresCompletionAck: true,
    canMarkUnread: true,
    manuallyUnread: false,
  });
  const unreadIdle = session("unread-idle", {
    badge: "idle",
    canFocus: true,
    canMarkUnread: true,
    manuallyUnread: true,
  });
  const running = session("running", {
    badge: "running",
    state: "working",
    canFocus: true,
    canMarkUnread: false,
    manuallyUnread: false,
  });

  const dashboard = await loadDashboard([remoteAck, unreadIdle, running]);
  const cards = byClass(dashboard.root, "card");

  // Only the manually unread card gets the highlight and unread badge.
  assert.strictEqual(cards[0].classList.contains("card-manually-unread"), false);
  assert.strictEqual(cards[1].classList.contains("card-manually-unread"), true);
  assert.strictEqual(cards[2].classList.contains("card-manually-unread"), false);
  assert.strictEqual(byClass(dashboard.root, "unread-badge").length, 1);
  assert.strictEqual(byClass(cards[1], "unread-badge").length, 1);

  // Remote ack card has BOTH Mark read and Mark unread independently; running card has neither.
  assert.strictEqual(byClass(cards[0], "mark-read-button").length, 1);
  assert.strictEqual(byClass(cards[0], "manual-unread-button").length, 1);
  assert.strictEqual(byClass(cards[0], "manual-unread-button")[0].textContent, "Mark unread");
  assert.strictEqual(byClass(cards[1], "manual-unread-button").length, 1);
  assert.strictEqual(byClass(cards[1], "manual-unread-button")[0].textContent, "Clear unread");
  assert.strictEqual(byClass(cards[2], "manual-unread-button").length, 0);

  // Toggling manual unread invokes setSessionManualUnread without touching ackCompletion.
  await byClass(cards[0], "manual-unread-button")[0].dispatch("click");
  await byClass(cards[1], "manual-unread-button")[0].dispatch("click");
  await flush();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(dashboard.manualUnreadCalls)), [
    { sessionId: "remote-ack", unread: true },
    { sessionId: "unread-idle", unread: false },
  ]);
  assert.deepStrictEqual(dashboard.ackCalls, []);
});
