"use strict";

const { CODEX_THREAD_ID_RE, getCodexThreadId } = require("./codex-thread-id");
const { isCodexDesktopOriginator } = require("../hooks/codex-originator");
const CODEBUDDY_CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function isRemoteCodeBuddyIdeSession(entry) {
  return entry?.agentId === "codebuddy" && entry.codebuddyClient === "CodeBuddyIDE"
    && !!(entry.host || (entry.profileId && entry.profileId !== "local"))
    && !entry.headless && !entry.wslDistro && entry.platform !== "wsl" && entry.platform !== "webui"
    && !(typeof entry.host === "string" && entry.host.startsWith("wsl:"))
    && typeof entry.rawSessionId === "string" && entry.rawSessionId.toLowerCase() !== "default"
    && CODEBUDDY_CONVERSATION_ID_RE.test(entry.rawSessionId);
}

function needsSessionFocusAvailability(entry, options = {}) {
  if (!isRemoteCodeBuddyIdeSession(entry) || entry.startupRecovered || entry.state === "sleeping") return false;
  const platform = normalizeOsPlatform(options) || process.platform;
  return platform === "darwin" || platform === "win32";
}

function normalizeString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeOsPlatform(options) {
  if (!options || typeof options !== "object") return "";
  return normalizeString(options.osPlatform || options.focusHostPlatform).toLowerCase();
}

function getCodexThreadUrl(entry) {
  if (entry && entry.codexClientEphemeral === true) return null;
  const originator = entry && (entry.codexOriginator || entry.originator);
  if (!isCodexDesktopOriginator(originator)) return null;
  const threadId = getCodexThreadId(entry);
  // `codex queue --thread` accepts exact saved names, but the Desktop deep-link
  // contract is only established for UUIDs. Keep focus narrower than delivery
  // instead of assuming queue selectors are also valid URL route parameters.
  return threadId && CODEX_THREAD_ID_RE.test(threadId)
    ? `codex://threads/${threadId}`
    : null;
}

// A DSH session is the desktop carrier only when the bridge said so (state or
// approval). This checks identity alone; whether the host can open the app is
// decided by getDshDesktopFocusUrl below.
function isDshDesktopSession(entry) {
  return !!entry
    && entry.agentId === "deepseek-harness"
    && entry.dshCarrier === "desktop";
}

function getDshDesktopFocusUrl(entry, options) {
  if (!isDshDesktopSession(entry)) return null;
  const osPlatform = normalizeOsPlatform(options);
  return osPlatform === "darwin" || osPlatform === "win32" ? "dsh://open" : null;
}

function hasSupportedOrcaPaneTarget(entry, options = {}) {
  const paneKey = normalizeString(entry && entry.orcaPaneKey);
  if (!paneKey || paneKey.length > 256) return false;
  if (!/^[\w-]+:[\w-]+$/.test(paneKey)) return false;
  const osPlatform = normalizeOsPlatform(options);
  return osPlatform === "darwin" || osPlatform === "win32";
}

// herdr (#1139) only ever ships a pane id from a hook running inside a local
// herdr pane (HERDR_ENV, no nested terminal, never remote; the server strips it
// for Remote SSH and WSL as well), and only macOS / Linux can run the CLI. The
// focus path still needs the local source PID to raise the terminal, so a pane
// id alone does not make a session focusable.
function hasSupportedHerdrPaneTarget(entry, options = {}) {
  if (!entry || entry.host || !entry.sourcePid) return false;
  const paneId = normalizeString(entry.herdrPaneId);
  if (!paneId || paneId.length > 256 || paneId.startsWith("-")) return false;
  if (!/^[\w-]+:[\w-]+$/.test(paneId)) return false;
  const osPlatform = normalizeOsPlatform(options);
  return osPlatform === "darwin" || osPlatform === "linux";
}

// wmctrl and xdotool only see X11 windows. KWin scripting requires Plasma 6's
// /Scripting/Script<id> path and windowList()/activeWindow API; other Wayland
// desktops and older Plasma versions cannot raise native terminal windows (#1001).
function isKdeWaylandSession(env = process.env) {
  return env.XDG_SESSION_TYPE === "wayland"
    && String(env.XDG_CURRENT_DESKTOP || "").split(":").some((name) => name.toUpperCase() === "KDE")
    && /^\d+$/.test(env.KDE_SESSION_VERSION || "")
    && Number(env.KDE_SESSION_VERSION) >= 6;
}

function canRaiseLinuxTerminalWindow(env = process.env) {
  return env.XDG_SESSION_TYPE !== "wayland" || isKdeWaylandSession(env);
}

// A terminal pane or an editor terminal tab can still be selected when the window
// itself cannot be raised.
function hasLinuxTabTarget(entry, options = {}) {
  return !!(entry && (entry.hasPaneFocusTarget === true
    || entry.tmuxSocket || entry.tmuxClient || entry.editor
    || hasSupportedHerdrPaneTarget(entry, options)));
}

// Claude Desktop sessions on Windows are reached through their bundled CLI's
// parent chain. Any WT handle kept on such a session is just whatever terminal
// happened to be foreground when an event arrived (for example a turn sent from
// a phone), and the focus script tries that handle before the ancestry walk.
// Ignore it at the navigation entry point so the walk raises the Claude window.
// The hook and server still store the value; only this consumer refuses it.
function getSessionFocusWtHwnd(session) {
  if (session && session.claudeEntrypoint === "claude-desktop") return null;
  return session ? session.wtHwnd : undefined;
}

function getSessionFocusTarget(entry, options = {}) {
  if (!entry || !entry.id) return { canFocus: false, type: null, url: null };
  if (entry.agentId === "codex" && entry.codexProfileId
    && entry.codexProfileId !== "default") {
    return { canFocus: false, type: null, url: null, reason: "codex-profile-not-active" };
  }
  if (entry.platform === "webui") return { canFocus: false, type: null, url: null };

  if (needsSessionFocusAvailability(entry, options)) {
    const availability = options.getSessionFocusAvailability?.(entry);
    return availability?.canFocus === true ? { canFocus: true, type: "codebuddy-ide", url: null }
      : { canFocus: false, type: null, url: null, reason: availability?.reason || "local-frontend-unconfirmed" };
  }

  // Orca forwards its local pane identity into managed SSH PTYs. That key can
  // target the local Orca UI without treating the remote process PID as local.
  // Keep the exception narrow: supported host OS, strict pane-key shape, and
  // terminal focus only. Never use a remote CodeBuddy PID as a local one.
  const hasOrcaPaneTarget = hasSupportedOrcaPaneTarget(entry, options);
  if (entry.host && !hasOrcaPaneTarget) return { canFocus: false, type: null, url: null };
  if (hasOrcaPaneTarget) return { canFocus: true, type: "terminal", url: null };
  if (entry.agentId === "codebuddy" && entry.profileId && entry.profileId !== "local") {
    return { canFocus: false, type: null, url: null };
  }

  // Ahead of the Codex Desktop deep link for the same reason as Orca: the pane id
  // comes from the agent process's own environment, while the Desktop originator
  // is a label Codex inherits from CODEX_INTERNAL_ORIGINATOR_OVERRIDE. A codex
  // started inside a herdr pane whose server was launched from a Codex Desktop
  // shell carries both, and lives in the pane, not in the Desktop window.
  if (hasSupportedHerdrPaneTarget(entry, options)) return { canFocus: true, type: "terminal", url: null };

  if (entry.agentId === "codex" && entry.codexClientEphemeral === true) {
    const platform = normalizeOsPlatform(options) || process.platform;
    return (platform === "win32" || platform === "darwin")
      && Number.isSafeInteger(Number(entry.sourcePid)) && Number(entry.sourcePid) > 1
      && !entry.host && !entry.wslDistro && entry.platform !== "wsl"
      ? { canFocus: true, type: "codex-app", url: null }
      : { canFocus: false, type: null, url: null };
  }

  const codexThreadUrl = getCodexThreadUrl(entry);
  if (codexThreadUrl) {
    return { canFocus: true, type: "codex-thread", url: codexThreadUrl };
  }

  const dshDesktopUrl = getDshDesktopFocusUrl(entry, options);
  if (dshDesktopUrl) {
    return { canFocus: true, type: "dsh-desktop", url: dshDesktopUrl };
  }

  // CodeBuddy 5.x IDE sessions are hosted by the CodeBuddy app, not a terminal
  // tab. A local macOS or Windows session with a recorded process can identify
  // the running app at click time (that PID also backs the terminal/window
  // fallback); Linux, WSL and headless rows keep the pre-existing path.
  // Whether the build supports a conversation deep link is decided then too.
  if (entry.agentId === "codebuddy" && entry.codebuddyClient === "CodeBuddyIDE") {
    const platform = normalizeOsPlatform(options) || process.platform;
    if ((platform === "darwin" || platform === "win32")
      && Number.isSafeInteger(Number(entry.sourcePid)) && Number(entry.sourcePid) > 1
      && !entry.wslDistro && entry.platform !== "wsl"
      && !entry.headless) {
      return { canFocus: true, type: "codebuddy-ide", url: null };
    }
  }

  if (entry.sourcePid) {
    if (normalizeOsPlatform(options) === "linux"
      && !canRaiseLinuxTerminalWindow(options.env || process.env)
      && !hasLinuxTabTarget(entry, options)) {
      return { canFocus: false, type: null, url: null, reason: "linux-wayland-window-raise" };
    }
    return { canFocus: true, type: "terminal", url: null };
  }

  return { canFocus: false, type: null, url: null };
}

// A Codex Desktop deep link can select the application window, but the OS
// foreground check cannot prove which of its conversations owns the composer.
// Direct Send must therefore keep Desktop out of the paste path even when the
// session still carries a sourcePid. Navigation callers continue to use the
// regular target above and can open the thread URL normally.
function getDirectSendFocusTarget(entry, options = {}) {
  if (entry && entry.agentId === "codex" && entry.codexClientEphemeral === true) {
    return { canFocus: false, type: "codex-app", url: null, reason: "codex_desktop_requires_manual_paste" };
  }
  const isCodexDesktop = !!entry
    && entry.agentId === "codex"
    && isCodexDesktopOriginator(entry.codexOriginator || entry.originator);
  if (isCodexDesktop) {
    return {
      canFocus: false,
      type: "codex-thread",
      url: getCodexThreadUrl(entry),
      reason: "codex_desktop_requires_manual_paste",
    };
  }

  // The desktop app window can be opened, but the OS foreground check cannot
  // prove which conversation owns the composer, and the app is not a terminal
  // that accepts injected text. Direct Send must therefore stay off this target.
  if (isDshDesktopSession(entry)) {
    return {
      canFocus: false,
      type: "dsh-desktop",
      url: "dsh://open",
      reason: "dsh_desktop_requires_manual_paste",
    };
  }

  // The CodeBuddy IDE is an app window, not a terminal: focus can land in the
  // code editor instead of a composer that accepts injected text. Direct Send
  // must therefore fall back to the clipboard for IDE sessions on every
  // platform. A CLI session keeps the ordinary terminal/direct-send path.
  if (entry && entry.agentId === "codebuddy" && entry.codebuddyClient === "CodeBuddyIDE") {
    return {
      canFocus: false,
      type: "codebuddy-ide",
      url: null,
      reason: "codebuddy_ide_requires_manual_paste",
    };
  }

  const target = getSessionFocusTarget(entry, options);
  return target;
}

function isFocusableLocalHudSession(entry, options = {}) {
  return !!entry
    && getSessionFocusTarget(entry, options).canFocus
    && !entry.headless
    && entry.state !== "sleeping"
    && !entry.hiddenFromHud
    && !entry.host;
}

function getFocusableLocalHudSessionIds(snapshot, options = {}) {
  const sessions = Array.isArray(snapshot && snapshot.sessions) ? snapshot.sessions : [];
  return sessions
    .filter((entry) => isFocusableLocalHudSession(entry, options) && !entry.hudHiddenByPreference)
    .map((entry) => entry.id);
}

function mergeSessionFocusEntry(session, fallback, id) {
  // An approval can supply a missing terminal PID, but it cannot change which
  // remote conversation a live IDE row opens.
  if (isRemoteCodeBuddyIdeSession(session)) return { ...session, id };
  const entry = { ...(session || {}), ...(fallback || {}), id };
  // A stale permission/notification snapshot cannot undo live persistence facts.
  if (session && typeof session.codexClientEphemeral === "boolean") {
    entry.codexClientEphemeral = session.codexClientEphemeral;
  }
  if (session && entry.codexClientEphemeral === true) {
    for (const field of ["sourcePid", "agentPid", "pidChain", "agentId", "codexOriginator", "host", "wslDistro", "platform", "orcaPaneKey", "herdrPaneId", "herdrSocket", "cmuxTerminalId", "cmuxSocket"]) {
      entry[field] = session[field];
    }
  }
  return entry;
}

module.exports = {
  CODEBUDDY_CONVERSATION_ID_RE,
  isRemoteCodeBuddyIdeSession,
  needsSessionFocusAvailability,
  mergeSessionFocusEntry,
  getCodexThreadId,
  getCodexThreadUrl,
  getDirectSendFocusTarget,
  getFocusableLocalHudSessionIds,
  getSessionFocusTarget,
  getSessionFocusWtHwnd,
  hasLinuxTabTarget,
  isDshDesktopSession,
  isFocusableLocalHudSession,
  isKdeWaylandSession,
};
