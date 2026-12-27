"use strict";

const path = require("node:path");
const { spawn } = require("node:child_process");
const { discoverDshDesktopSync } = require("../hooks/dsh-install");
const { CODEBUDDY_URL_SCHEME_RE } = require("./process-app-focus");
const { CODEBUDDY_CONVERSATION_ID_RE, isRemoteCodeBuddyIdeSession } = require("./session-focus");

const DSH_DESKTOP_EXE_NAME = "DeepSeek Harness.exe";
// A GUI launch cannot be proven, but the promise must not hang: a child that
// neither errors nor reports a lifecycle event is settled as unconfirmed.
const DSH_LAUNCH_CONFIRM_TIMEOUT_MS = 15000;

function sanitizeFocusError(err) {
  return err && err.message ? err.message.replace(/[\r\n\t]+/g, " ") : "unknown";
}

const DSH_SESSION_NAMESPACE = "deepseek-harness:";

// The bridge reports `<agent>:<dsh session id>` (canonicalSessionId), but the
// DSH page only accepts its own id form, so the namespace comes off before the
// id is published. A missing field (older bridges, other agents) means no
// session-level jump — the window focus still works on its own.
function resolveDshSessionId(entry) {
  const raw = typeof (entry && entry.rawSessionId) === "string" ? entry.rawSessionId.trim() : "";
  if (!raw) return "";
  const id = raw.startsWith(DSH_SESSION_NAMESPACE) ? raw.slice(DSH_SESSION_NAMESPACE.length) : raw;
  // The bridge uses `default` when DSH supplied no id; it is not a real session.
  return id === "default" ? "" : id;
}

// Discovery outcomes that are not a verified unique install each get their own
// reason so an unresolved candidate is not logged as "not installed".
function discoveryStatusReason(discovery) {
  if (discovery && discovery.status === "ambiguous") return "desktop-ambiguous";
  if (discovery && discovery.status === "unknown") return "desktop-unconfirmed";
  return "desktop-not-found";
}

// Keep the failure cause visible without changing the stable reason= token.
function launchResultDetail(result) {
  if (!result || typeof result !== "object") return "";
  if (result.errorCode) return ` code=${result.errorCode}`;
  if (Number.isFinite(result.exitCode)) return ` exit=${result.exitCode}`;
  if (result.error) return ` error=${result.error}`;
  return "";
}

// Electron exports ELECTRON_RUN_AS_NODE and friends that would make the app
// boot as a Node process instead of a GUI. A GUI launch needs a clean
// environment; for the Windows executable form the keys are case-insensitive.
function stripElectronLaunchEnv(sourceEnv) {
  const env = {};
  const source = sourceEnv && typeof sourceEnv === "object" ? sourceEnv : {};
  for (const key of Object.keys(source)) {
    if (key.toUpperCase().startsWith("ELECTRON_") || key.toUpperCase() === "NODE_OPTIONS") continue;
    env[key] = source[key];
  }
  return env;
}

// Launch the verified desktop app as a GUI. This is intentionally not the
// installer's desktopCommandInfo: that describes the bundled CLI (Node mode
// with a cli.js prefix), which would never restore the app window. The macOS
// `open` and the Windows executable both fall through the app's single-instance
// callback, so an already-running instance is brought to the front.
// Resolves once with a launch outcome; never rejects. `spawn` can return a
// child that fails later (ENOENT/EACCES), and macOS `open` can exit non-zero
// even after a successful fork, so a synchronous try/catch alone would both
// miss failures and report success too early.
function launchDshDesktopApp({
  discoverDesktop = discoverDshDesktopSync,
  osPlatform = process.platform,
  spawnImpl = spawn,
  env = process.env,
  pathImpl = path,
  launchTimeoutMs = DSH_LAUNCH_CONFIRM_TIMEOUT_MS,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  if (osPlatform !== "darwin" && osPlatform !== "win32") {
    return Promise.resolve({ launched: false, reason: "desktop-not-found" });
  }
  let discovery;
  try {
    // The app-focus fallback must not pick one of several valid installs, so it
    // asks discovery for a uniqueness verdict instead of the installer default.
    discovery = discoverDesktop({ platform: osPlatform, requireUniqueApp: true });
  } catch {
    return Promise.resolve({ launched: false, reason: "desktop-not-found" });
  }
  if (!discovery || discovery.status !== "found" || !discovery.appRoot) {
    return Promise.resolve({
      launched: false,
      reason: discoveryStatusReason(discovery),
    });
  }
  let command;
  let args;
  if (osPlatform === "darwin") {
    command = "/usr/bin/open";
    args = [discovery.appRoot];
  } else {
    command = pathImpl.win32.join(discovery.appRoot, DSH_DESKTOP_EXE_NAME);
    args = [];
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeoutImpl(timer);
      resolve(result);
    };
    let child;
    try {
      child = spawnImpl(command, args, {
        detached: true,
        stdio: "ignore",
        env: stripElectronLaunchEnv(env),
      });
    } catch {
      finish({ launched: false, reason: "launch-failed" });
      return;
    }
    timer = setTimeoutImpl(
      () => finish({ launched: false, reason: "launch-unconfirmed" }),
      launchTimeoutMs
    );
    if (timer && typeof timer.unref === "function") timer.unref();
    if (!child || typeof child.on !== "function") {
      if (child && typeof child.unref === "function") child.unref();
      finish({ launched: true, reason: "launched" });
      return;
    }
    child.once("error", (err) => {
      finish({
        launched: false,
        reason: "launch-failed",
        error: sanitizeFocusError(err),
        errorCode: err && typeof err.code === "string" ? err.code : null,
      });
    });
    if (osPlatform === "win32") {
      // A created GUI process is the best proof available on Windows; its
      // single-instance callback restores the window, so do not wait for exit.
      child.once("spawn", () => {
        if (typeof child.unref === "function") child.unref();
        finish({ launched: true, reason: "launched" });
      });
    } else {
      // `/usr/bin/open` exits quickly; its exit code is the real result.
      child.once("exit", (code) => {
        if (typeof child.unref === "function") child.unref();
        if (code === 0) finish({ launched: true, reason: "launched" });
        else finish({ launched: false, reason: "launch-failed", exitCode: code });
      });
    }
  });
}

function focusDshDesktopTarget({
  shell,
  focusEntry,
  sessionId,
  requestSource = "dashboard",
  url,
  focusLog = () => {},
  publishDshFocus = () => false,
  discoverDesktop,
  osPlatform,
  spawnImpl,
  env,
  pathImpl,
  launchTimeoutMs,
  setTimeoutImpl,
  clearTimeoutImpl,
} = {}) {
  if (!url || !shell || typeof shell.openExternal !== "function") return null;
  const id = String(sessionId || (focusEntry && focusEntry.id) || "");
  focusLog(`focus request source=${requestSource} sid=${id} agent=${(focusEntry && focusEntry.agentId) || "-"} target=dsh-desktop`);
  return Promise.resolve()
    // The window focus below is only half the job: an already-open DSH window
    // keeps showing whatever conversation it was on, so the page-side plugin
    // must be told which session this click meant. Publish first (no await
    // needed — the page subscribes continuously) so it is already switching by
    // the time the window comes forward. A failure here never blocks the focus.
    .then(() => {
      const dshSessionId = resolveDshSessionId(focusEntry);
      if (!dshSessionId) return;
      try {
        publishDshFocus(dshSessionId);
      } catch {
        // A dead stream is not a failed click; `dsh://open` still raises the app.
      }
    })
    .then(() => shell.openExternal(url))
    .then(() => {
      focusLog(`focus result branch=dsh-desktop reason=opened source=${requestSource} sid=${id}`);
      return { focused: true, reason: "opened" };
    })
    .catch((err) => {
      focusLog(`focus result branch=dsh-desktop reason=open-failed source=${requestSource} sid=${id} error=${sanitizeFocusError(err)}`);
      // The final branch is recorded only once the launch has a result; a
      // rejected open plus a background process failure must never escape.
      return Promise.resolve()
        .then(() => launchDshDesktopApp({
          discoverDesktop,
          osPlatform,
          spawnImpl,
          env,
          pathImpl,
          launchTimeoutMs,
          setTimeoutImpl,
          clearTimeoutImpl,
        }))
        .then((result) => {
          focusLog(`focus result branch=dsh-desktop reason=${result.reason} source=${requestSource} sid=${id}${launchResultDetail(result)}`);
          return { focused: result.launched === true, reason: result.reason };
        })
        .catch((launchErr) => {
          focusLog(`focus result branch=dsh-desktop reason=launch-failed source=${requestSource} sid=${id} error=${sanitizeFocusError(launchErr)}`);
          return { focused: false, reason: "launch-failed" };
        });
    });
}

function focusCodexThreadTarget({
  shell,
  focusEntry,
  sessionId,
  requestSource = "dashboard",
  url,
  focusLog = () => {},
  focusTerminalSession = () => false,
}) {
  if (!url || !shell || typeof shell.openExternal !== "function") return null;
  const id = String(sessionId || (focusEntry && focusEntry.id) || "");
  focusLog(`focus request source=${requestSource} sid=${id} agent=${(focusEntry && focusEntry.agentId) || "-"} target=codex-thread`);
  return Promise.resolve()
    .then(() => shell.openExternal(url))
    .then(() => {
      focusLog(`focus result branch=codex-thread reason=opened source=${requestSource} sid=${id}`);
      return { focused: true, reason: "opened" };
    })
    .catch((err) => {
      focusLog(`focus result branch=codex-thread reason=open-failed source=${requestSource} sid=${id} error=${sanitizeFocusError(err)}`);
      return Promise.resolve()
        .then(() => focusTerminalSession(focusEntry, id, requestSource))
        .then((focused) => {
          if (!focused) {
            focusLog(`focus result branch=none reason=codex-thread-fallback-no-source-pid source=${requestSource} sid=${id}`);
            return { focused: false, reason: "codex-thread-fallback-no-source-pid" };
          }
          return { focused: false, delegatedToTerminal: true, reason: "codex-thread-fallback" };
        })
        .catch((fallbackErr) => {
          focusLog(`focus result branch=none reason=codex-thread-fallback-failed source=${requestSource} sid=${id} error=${sanitizeFocusError(fallbackErr)}`);
          return { focused: false, reason: "codex-thread-fallback-failed" };
        });
    });
}

// On Windows the entries before the agent in pidChain are per-event shells that
// have already exited. A cache hit has no fresh chain and leaves the old one on
// the session, so an agent that is missing from its chain belongs to a former
// process and the whole chain must be ignored.
function chainAboveAgent(pidChain, agentPid) {
  if (!agentPid) return pidChain;
  const agentIndex = pidChain.indexOf(agentPid);
  return agentIndex >= 0 ? pidChain.slice(agentIndex + 1) : [];
}

// On Windows the candidates are the agent's ancestors, then the resolved
// source, then the agent itself. Elsewhere every event rebuilds the process
// tree, so the full pidChain comes first, then source, then agent.
// Deduplicated positive integers only.
function collectCodeBuddyPids(focusEntry, platform) {
  const pidChain = focusEntry && Array.isArray(focusEntry.pidChain) ? focusEntry.pidChain : [];
  const agentPid = focusEntry && focusEntry.agentPid;
  const chain = platform === "win32" ? chainAboveAgent(pidChain, agentPid) : pidChain;
  const values = [
    ...chain,
    focusEntry && focusEntry.sourcePid,
    agentPid,
  ];
  const seen = new Set();
  const pids = [];
  for (const value of values) {
    const numeric = Number(value);
    if (!Number.isSafeInteger(numeric) || numeric <= 0 || seen.has(numeric)) continue;
    seen.add(numeric);
    pids.push(numeric);
  }
  return pids;
}

// The hook only says "this is an IDE session". The app, its distribution and
// its route support are verified here, at click time, from the live process.
// A verified build asks CodeBuddy to open that conversation; otherwise activate
// that same app; if neither works, fall back to the pre-existing terminal path.
// Windows passes no openApp: its existing window focus by recorded PID already
// raises the right edition, so a build without the route goes straight there.
function focusCodeBuddyIdeTarget({
  shell,
  focusEntry,
  sessionId,
  requestSource = "dashboard",
  focusLog = () => {},
  focusTerminalSession = () => false,
  findApp = () => Promise.resolve(null),
  findRunningApp = () => Promise.resolve(null),
  openApp = null,
  platform = process.platform,
} = {}) {
  const id = String(sessionId || (focusEntry && focusEntry.id) || "");
  const remote = !!(focusEntry && (focusEntry.host || (focusEntry.profileId && focusEntry.profileId !== "local")));
  const context = `source=${requestSource} sid=${id}`;
  // Focus logging writes to a file in production. A diagnostic write failure
  // must never throw out of the click path or change which branch runs.
  const log = (line) => {
    try {
      focusLog(line);
    } catch {
      // Diagnostics only.
    }
  };
  log(`focus request ${context} agent=${(focusEntry && focusEntry.agentId) || "-"} target=codebuddy-ide`);

  if (remote && (!isRemoteCodeBuddyIdeSession(focusEntry) || !["darwin", "win32"].includes(platform))) {
    log(`focus result branch=none reason=codebuddy-remote-session-unsupported ${context}`);
    return Promise.resolve({ focused: false, reason: "codebuddy-remote-session-unsupported" });
  }

  const runTerminalFallback = () => Promise.resolve()
    .then(() => focusTerminalSession(focusEntry, id, requestSource))
    .then((focused) => {
      if (!focused) {
        log(`focus result branch=none reason=codebuddy-terminal-fallback-no-source-pid ${context}`);
        return { focused: false, reason: "codebuddy-terminal-fallback-no-source-pid" };
      }
      return { focused: false, delegatedToTerminal: true, reason: "codebuddy-terminal-fallback" };
    })
    .catch((err) => {
      log(`focus result branch=none reason=codebuddy-terminal-fallback-failed ${context} error=${sanitizeFocusError(err)}`);
      return { focused: false, reason: "codebuddy-terminal-fallback-failed" };
    });

  const fallBackToTerminal = (reason, err) => {
    const detail = err ? ` error=${sanitizeFocusError(err)}` : "";
    // Remote process metadata cannot identify a desktop terminal, even if a
    // stale caller supplies it. Failed remote links remain navigation no-ops.
    if (remote) {
      log(`focus result branch=none reason=${reason} ${context}${detail}`);
      return Promise.resolve({ focused: false, reason });
    }
    log(`focus result branch=codebuddy-terminal-fallback reason=${reason} ${context}${detail}`);
    return runTerminalFallback();
  };

  const activateApp = (bundlePath) => (typeof openApp !== "function"
    ? fallBackToTerminal("codebuddy-app-activation-unavailable")
    : Promise.resolve()
    .then(() => openApp(bundlePath))
    .then((result) => {
      if (result && result.submitted === true) {
        log(`focus result branch=codebuddy-app reason=${result.reason || "unknown"} ${context}`);
        return { focused: true, reason: result.reason || "codebuddy-app-activation-submitted" };
      }
      return fallBackToTerminal("codebuddy-app-activation-failed");
    })
    .catch((err) => fallBackToTerminal("codebuddy-app-activation-failed", err)));

  return Promise.resolve()
    .then(() => remote ? findRunningApp() : findApp(collectCodeBuddyPids(focusEntry, platform)))
    .then((app) => {
      if (app && app.ambiguous === true) return fallBackToTerminal("codebuddy-app-ambiguous");
      const bundlePath = app && typeof app.bundlePath === "string" ? app.bundlePath : "";
      if (!bundlePath) return fallBackToTerminal("codebuddy-app-not-found");

      const scheme = app && typeof app.urlScheme === "string" ? app.urlScheme.trim() : "";
      const rawSessionId = focusEntry && typeof focusEntry.rawSessionId === "string"
        ? focusEntry.rawSessionId.trim()
        : "";
      const canOpenConversation = scheme
        && CODEBUDDY_URL_SCHEME_RE.test(scheme)
        && rawSessionId
        && rawSessionId !== "default"
        && CODEBUDDY_CONVERSATION_ID_RE.test(rawSessionId)
        && shell
        && typeof shell.openExternal === "function";
      if (!canOpenConversation) {
        return remote ? fallBackToTerminal("codebuddy-conversation-route-unavailable") : activateApp(bundlePath);
      }

      const url = `${scheme}://codebuddy-ide/conversation/open?id=${rawSessionId}`;
      return Promise.resolve()
        .then(() => shell.openExternal(url))
        .then(() => {
          log(`focus result branch=codebuddy-conversation reason=opened ${context}`);
          return { focused: true, reason: "opened" };
        })
        .catch((err) => {
          log(`focus result branch=codebuddy-conversation reason=open-failed ${context} error=${sanitizeFocusError(err)}`);
          return remote ? fallBackToTerminal("codebuddy-conversation-open-failed") : activateApp(bundlePath);
        });
    })
    .catch((err) => fallBackToTerminal("codebuddy-app-not-found", err));
}

module.exports = {
  focusCodeBuddyIdeTarget,
  focusCodexThreadTarget,
  focusDshDesktopTarget,
  launchDshDesktopApp,
  resolveDshSessionId,
  sanitizeFocusError,
  stripElectronLaunchEnv,
};
