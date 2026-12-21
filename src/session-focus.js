"use strict";

const { CODEX_THREAD_ID_RE, getCodexThreadId } = require("./codex-thread-id");
const { isCodexDesktopOriginator } = require("../hooks/codex-originator");
const CODEBUDDY_CONVERSATION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function isRemoteCodeBuddyIdeSession(entry) {
  return !!entry && entry.agentId === "codebuddy" && entry.codebuddyClient === "CodeBuddyIDE"
    && !!(entry.host || (entry.profileId && entry.profileId !== "local"))
    && !entry.headless && !entry.wslDistro && entry.platform !== "wsl" && entry.platform !== "webui"
    && !(typeof entry.host === "string" && entry.host.startsWith("wsl:"))
    && typeof entry.rawSessionId === "string" && entry.rawSessionId.toLowerCase() !== "default"
    && CODEBUDDY_CONVERSATION_ID_RE.test(entry.rawSessionId);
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

// The availability scan and the click path must agree on the exact cmux 2.0
// terminal id and daemon executable (#1506).
function normalizeCmuxTerminalId(value) {
  if (typeof value !== "string") return null;
  const terminalId = value.trim();
  return /^term_[0-9a-f]{32}$/.test(terminalId) ? terminalId : null;
}

const CMUX_TUI_COMM_SUFFIX = "/Contents/Resources/bin/cmux-tui";

function extractCmuxTuiAppBundlePath(commPath) {
  const text = typeof commPath === "string" ? commPath.trim() : "";
  if (!text.startsWith("/") || !text.endsWith(CMUX_TUI_COMM_SUFFIX)) return null;
  const bundlePath = text.slice(0, -CMUX_TUI_COMM_SUFFIX.length);
  return bundlePath.endsWith(".app") ? bundlePath : null;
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

// Shared metadata projection; callers retain their carrier-specific fields
// and identity checks. This does not verify a frontend or authorize a jump.
function buildSessionFocusEntry(source, id) {
  if (!source || typeof source !== "object" || !id) return null;
  const entry = { id, agentId: source.agentId || null };
  if (source.headless === true) entry.headless = true;
  for (const field of ["sourcePid", "cwd", "agentPid", "pidChain", "tmuxSocket", "tmuxClient", "orcaPaneKey",
    "host", "platform", "model", "codexOriginator", "codexSource", "codexProfileId"]) {
    if (source[field]) entry[field] = source[field];
  }
  return entry;
}

// Classify the navigation mechanism without doing process or application I/O.
// The main-process availability owner verifies targets that need a live frontend.
function getSessionFocusCandidate(entry, options = {}) {
  if (!entry || !entry.id || entry.headless || entry.startupRecovered || entry.state === "sleeping") {
    return { canFocus: false, type: null, url: null };
  }
  if (entry.agentId === "codex" && entry.codexProfileId
    && entry.codexProfileId !== "default") {
    return { canFocus: false, type: null, url: null, reason: "codex-profile-not-active" };
  }
  if (entry.platform === "webui") return { canFocus: false, type: null, url: null };

  // The agent runs remotely, but CodeBuddy's conversation route locates the
  // local IDE/Agents window by its raw conversation ID. No remote PID is used.
  if (isRemoteCodeBuddyIdeSession(entry)) {
    const platform = normalizeOsPlatform(options) || process.platform;
    if (platform === "darwin" || platform === "win32") {
      return { canFocus: true, type: "codebuddy-ide", url: null };
    }
  }

  // Orca forwards its local pane identity into managed SSH PTYs. That key can
  // target the local Orca UI without treating the remote process PID as local.
  // Keep the exception narrow: supported host OS, strict pane-key shape, and
  // terminal focus only. Other remote sessions remain unfocusable.
  const hasOrcaPaneTarget = hasSupportedOrcaPaneTarget(entry, options);
  if ((entry.host || (entry.profileId && entry.profileId !== "local")) && !hasOrcaPaneTarget) {
    return { canFocus: false, type: null, url: null };
  }
  if (hasOrcaPaneTarget) return { canFocus: true, type: "terminal", url: null };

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

function needsSessionFocusAvailability(entry, options = {}, candidate = getSessionFocusCandidate(entry, options)) {
  if (!candidate.canFocus) return false;
  if (candidate.type === "codebuddy-ide" && isRemoteCodeBuddyIdeSession(entry)) return true;
  const platform = normalizeOsPlatform(options) || process.platform;
  return candidate.type === "terminal" && (platform === "darwin" || platform === "linux")
    && !hasSupportedOrcaPaneTarget(entry, options) && !hasSupportedHerdrPaneTarget(entry, options);
}

function getSessionFocusTarget(entry, options = {}) {
  const candidate = getSessionFocusCandidate(entry, options);
  if (!needsSessionFocusAvailability(entry, options, candidate)) return candidate;
  const lookup = options.getSessionFocusAvailability;
  // Raw local entries remain usable by the pure classifier's existing callers.
  // Runtime snapshots and clicks supply the availability lookup. Remote IDE
  // navigation always requires positive local evidence, including at startup.
  if (typeof lookup !== "function" && !isRemoteCodeBuddyIdeSession(entry)) return candidate;
  const availability = typeof lookup === "function" ? lookup(entry) : null;
  return availability && availability.canFocus === true ? candidate : {
    canFocus: false, type: null, url: null,
    reason: availability && availability.reason || "local-frontend-unconfirmed",
  };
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
    && entry.canFocus !== false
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

const CODEX_EPHEMERAL_FOCUS_FIELDS = new Set(["sourcePid", "agentPid", "pidChain", "agentId", "codexOriginator",
  "host", "wslDistro", "platform", "orcaPaneKey", "herdrPaneId", "herdrSocket", "cmuxTerminalId", "cmuxSocket"]);
const LIVE_SESSION_FOCUS_FIELDS = [...CODEX_EPHEMERAL_FOCUS_FIELDS,
  "tmuxSocket", "tmuxClient", "wtHwnd", "editor", "ghosttyTerminalId", "rawSessionId", "profileId",
  "headless", "codebuddyClient", "codexSource", "codexProfileId", "dshCarrier", "claudeEntrypoint"];

function mergeSessionFocusEntry(session, fallback, id) {
  const entry = { ...(session || {}), ...(fallback || {}), id };
  // Live navigation identity outranks an older notification/approval snapshot.
  if (session) {
    if (Object.hasOwn(session, "codexClientEphemeral") || typeof session.codexClientEphemeral === "boolean") {
      entry.codexClientEphemeral = session.codexClientEphemeral;
    }
    for (const field of LIVE_SESSION_FOCUS_FIELDS) {
      // Temporary Codex threads must also clear missing live targets instead
      // of reviving process/pane data from an older fallback entry.
      if (Object.hasOwn(session, field)
        || (entry.codexClientEphemeral === true && CODEX_EPHEMERAL_FOCUS_FIELDS.has(field))) {
        entry[field] = session[field];
      }
    }
  }
  return entry;
}

module.exports = {
  CODEBUDDY_CONVERSATION_ID_RE,
  isRemoteCodeBuddyIdeSession,
  buildSessionFocusEntry,
  mergeSessionFocusEntry,
  normalizeCmuxTerminalId,
  extractCmuxTuiAppBundlePath,
  getCodexThreadId,
  getCodexThreadUrl,
  getDirectSendFocusTarget,
  getFocusableLocalHudSessionIds,
  getSessionFocusCandidate,
  getSessionFocusTarget,
  getSessionFocusWtHwnd,
  hasLinuxTabTarget,
  isDshDesktopSession,
  isFocusableLocalHudSession,
  isKdeWaylandSession,
  needsSessionFocusAvailability,
};
