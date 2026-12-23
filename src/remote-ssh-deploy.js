"use strict";

// ── Remote SSH deploy ──
//
// Secure deployment controller used by the Settings Remote SSH tab
// "Deploy / Repair Hooks" button. The former shell entrypoint is intentionally
// a fail-fast tombstone because it cannot participate in identity transactions
// or runtime-scoped leases.
//
// Conceptually mirrors src/wsl-deploy.js: both deploy hook scripts to a
// remote environment and run agent-specific install scripts. Step lists
// differ (scp vs wsl.exe stdin pipe) but new deploy requirements should
// be addressed in both paths.
//
// All ssh / scp invocations route through buildSshArgs / buildScpArgs from
// remote-ssh-runtime so non-default `-i identityFile` / `-p port` profiles
// also Deploy correctly (v7 fix). Progress reports flow through the
// runtime's emitter as `progress` events with shape:
//
//   { profileId, step, status: "start"|"ok"|"fail", message? }
//
// Steps in order: verify → remote-shell → mkdir → check-node → scp →
// host-prefix → install-claude → install-codex → install-copilot
// (last three are best-effort — failures don't abort). That list describes
// the retired legacy path only.
//
// secureDeploy additionally runs the Hermes Agent phase — hermes-files →
// install-hermes — as its LAST remote mutation, after the identity-tracked
// components (installers, Claude permission readback, Codex monitor) and
// before it returns success. Hermes assets live in their own exact staging
// directory, a sibling of the flat hook stage, cleaned with rm -f of the two
// known files plus a single rmdir; an unknown transport result leaves that
// stage, the deploy lock and the recovery evidence untouched. Hermes has no
// identity transaction step of its own (REMOTE_IDENTITY_STEP_NAMES is
// unchanged) and never sets the local integrationInstalled flag.
//
// The CodeBuddy phase (install-codebuddy) runs just before Hermes on POSIX
// account-default layouts. CodeBuddy Code and the agent a CodeBuddy IDE Remote
// SSH window starts on the host both read ~/.codebuddy/settings.json there, so
// one registration covers both. Like Hermes it has no identity transaction
// step; a failure leaves the transaction uncommitted.
//
// Windows deployments require a platform snapshot and use framed native Node
// operations, including native Windows health and readiness checks.

const childProcess = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const { buildSshArgs, buildScpArgs, shouldSuggestGatewayMode } = require("./remote-ssh-runtime");
const {
  resolveRemoteNodeBin,
  buildRemoteHookNodeCommand,
  buildRemoteNodeEvalCommand,
  discoverWindowsRemoteNode,
} = require("./remote-ssh-node");
const { prepareSshCommandArguments, REMOTE_COMMAND_DECODE_EXIT } = require("./remote-ssh-command");
const { REMOTE_NODE_LAUNCH_COMMAND, writeNodeFrameSafely } = require("./remote-ssh-node-launch");
const { buildWindowsOperationFrame, windowsUserInstallerBudgets } = require("./remote-ssh-win-ops");
const { windowsFailureHint } = require("./remote-ssh-platform");
const { decodeShellBytes } = require("./remote-ssh-decode");
const { redactTransportDiagnostic } = require("./remote-ssh-transport");
const { detectRemoteShell } = require("./remote-ssh-shell-detect");
const {
  normalizeRemoteRuntimeIdentity,
  resolveRemoteRuntimeLayout,
  assertPosixRemoteLayout,
  remoteLayoutDirectories,
  toRemoteSftpPath,
} = require("./remote-ssh-layout");
const { buildRemoteIdentityDocument } = require("./remote-ssh-identity");
const { isValidRemoteHome, isValidHostPrefix } = require("./remote-ssh-profile");
const { quoteForPosixShellArg } = require("./remote-ssh-quote");
const {
  HERMES_RESULT_SENTINEL,
  HERMES_PLUGIN_ASSET_FILES,
  parseHermesInstallerResult,
} = require("./hermes-installer-result");
const { BRIDGE_SOURCE_FILES } = require("../hooks/dsh-install");

// ── Hook files manifest ──
//
// Single source of truth. The former shell deploy path is now a fail-fast
// tombstone because it cannot participate in profile identity transactions.
const HOOK_FILES = [
  "codebuddy-native-wire.js",
  "codebuddy-native-file.js",
  "codebuddy-native-interactions.js",
  "codebuddy-native-worker.js",
  "codebuddy-native-worker-claims.js",
  "codebuddy-native-handoff.js",
  "codebuddy-ide-native.js",
  "server-config.js",
  "appimage-hook-materializer.js",
  "hook-dependency-preflight.js",
  "json-utils.js",
  "shared-process.js",
  "pid-cache.js",
  "context-usage.js",
  "antigravity-context-usage.js",
  "claude-rate-limits.js",
  "claude-statusline.js",
  "claude-statusline-local-chain.js",
  "codex-rate-limits.js",
  "quota-bucket.js",
  "state-payload-size.js",
  "claude-stop-disposition.js",
  "claude-tool-batch.js",
  "claude-config-dirs.js",
  "session-recovery-lease.js",
  "session-history.js",
  "claude-session-id.js",
  "cursor-session-title.js",
  "clawd-hook.js",
  "install.js",
  "uninstall.js",
  "codex-hook.js",
  "codex-originator.js",
  "codex-plan-progress.js",
  "codex-assistant-output.js",
  "codex-user-input.js",
  "codex-log-event.js",
  "codex-install.js",
  "codex-install-utils.js",
  "codex-remote-monitor.js",
  "codex-session-index.js",
  "codex-subagent-fields.js",
  "codex-internal-worker.js",
  "copilot-hook.js",
  "copilot-install.js",
  "hermes-install.js",
  "codebuddy-hook.js",
  "codebuddy-session-title.js",
  "codebuddy-install.js",
  "remote-ssh-stdio-bridge.js",
];
// Hermes plugin assets never join HOOK_FILES: they are not hook scripts and
// go to their own exact staging directory, not ~/.claude/hooks.
const HERMES_PLUGIN_DIR = "hermes-plugin";
// Windows-only DSH assets. Never add these to the POSIX-shared HOOK_FILES.
const DSH_BRIDGE_DIR = "dsh-clawd-bridge";
const DSH_ASSET_FILES = Object.freeze([
  "dsh-install.js",
  "dsh-notices.js",
  "dsh-remote-task.js",
  ...BRIDGE_SOURCE_FILES.map((name) => `${DSH_BRIDGE_DIR}/${name}`),
]);
const DSH_INSTALLER_TIMEOUT_MS = 300000;
function dshRemoteRoot(layout) {
  return path.win32.join(layout.clawdStateDir, "remote-integrations", "deepseek-harness");
}
function dshDefaultHome(layout) {
  return path.win32.join(layout.remoteHome, ".dsh");
}
function localClawdVersion(deps = {}) {
  if (typeof deps.clawdVersion === "string" && deps.clawdVersion.trim()) return deps.clawdVersion.trim();
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
    return typeof manifest.version === "string" ? manifest.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}
const HERMES_CLI_TIMEOUT_MS = 15000;
const HERMES_OUTER_TIMEOUT_BASE_MS = 30000;
const HERMES_OUTER_TIMEOUT_PER_TARGET_MS = 5000;
const HERMES_OUTER_TIMEOUT_MAX_MS = 300000;
const ISOLATED_CLI_MINIMUMS = Object.freeze({
  // Claude has a reviewed baseline in plan v8. Codex/Copilot stay fail-closed
  // until the real CLI matrix establishes supported minimums.
  claude: Object.freeze({ major: 2, minor: 1, patch: 211 }),
  codex: null,
  copilot: null,
});
const WRAPPER_EVIDENCE_VERSION = "clawd-wrapper-evidence-v1";

// Resolve hooks dir for both dev (source tree) and packaged (asar.unpacked).
// Caller can override via deps.hooksDir for tests.
function resolveHooksDir({ app, isPackaged } = {}) {
  if (isPackaged) {
    return path.join(process.resourcesPath, "app.asar.unpacked", "hooks");
  }
  // dev path: src/remote-ssh-deploy.js → ../hooks
  return path.join(__dirname, "..", "hooks");
}

function verifyLocalHookFiles({ hooksDir, isPackaged } = {}) {
  const sourceDir = hooksDir || resolveHooksDir({ isPackaged });
  const missing = HOOK_FILES
    .map((name) => path.join(sourceDir, name))
    .filter((file) => !fs.existsSync(file));
  return missing.length
    ? { ok: false, step: "verify", message: `Missing files: ${missing.join(", ")}`, reason: null }
    : { ok: true };
}

function spawnAndWait(spawn, command, args, opts = {}) {
  const {
    stdin,
    env,
    timeoutMs = 60000,
    runtime,
    role = command,
    mutation = false,
    profile,
    platform = process.platform,
  } = opts;
  return new Promise((resolve, reject) => {
    let child;
    let transportArgs;
    const managed = runtime && typeof runtime.spawnManagedTransportChild === "function";
    const childOptions = {
      env: { ...process.env, LANG: "C", LC_ALL: "C", ...(env || {}) },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    };
    try {
      transportArgs = prepareSshCommandArguments(command, args, { profile, platform });
      child = managed
        ? runtime.spawnManagedTransportChild({ role, tool: command, args: transportArgs, options: childOptions })
        : spawn(command, transportArgs, childOptions);
    } catch (err) {
      if (managed) {
        reject(err);
        return;
      }
      resolve({ code: -1, signal: null, stdout: "", stderr: (err && err.message) || "spawn failed", spawnError: true });
      return;
    }
    // Register with runtime so before-quit cleanup can kill the child if
    // the user closes the app mid-Deploy. Unregister on resolve so we
    // don't pile up references for completed children.
    if (!managed && runtime && typeof runtime.registerChild === "function") {
      runtime.registerChild(child);
    }
    // Accumulate raw bytes — decode once at finish via decodeShellBytes so
    // GBK/CP936 from a Windows or zh-locale remote doesn't become mojibake
    // (per-chunk toString() also risks splitting multi-byte chars across
    // boundaries).
    const stdoutChunks = [];
    const stderrChunks = [];
    let done = false;
    let exitCode = null;
    let exitSignal = null;
    let processError = null;
    let stdinError = null;
    let timedOut = false;
    let drainTimer = null;
    const timer = setTimeout(() => {
      if (done) return;
      timedOut = true;
      // A managed serialized child is not force-killed here. Closing only the
      // outer ssh process cannot prove that its nested ProxyCommand transport
      // has drained. Keep tracking it and quarantine if it will not close on
      // its own. Ordinary transports retain the legacy termination request.
      if (!managed) {
        try { child.kill(); } catch {}
      }
      // A timeout request is not a verified drain. Serialized operation
      // contexts invalidate here and retain their independent close registry;
      // the public operation can still return within a bound.
      drainTimer = setTimeout(() => {
        if (done) return;
        const err = Object.assign(new Error("Remote SSH child did not close after timeout"), {
          name: "TransportUndrainedError",
          code: "transport_drain_timeout",
          timedOut: true,
          drainVerified: false,
          role,
          tool: command,
        });
        if (managed || mutation) {
          if (mutation) err.recoveryCode = "manual_lock_inspection_required";
          if (runtime && typeof runtime.invalidateManagedOperation === "function") {
            try { runtime.invalidateManagedOperation(err); } catch {}
          }
          done = true;
          clearTimeout(timer);
          reject(err);
          return;
        }
        // Ordinary transports retain the exact child in runtime's auxiliary
        // registry for app cleanup; do not unregister it here.
        done = true;
        clearTimeout(timer);
        resolve({
          code: exitCode,
          signal: exitSignal,
          stdout: decodeShellBytes(stdoutChunks),
          stderr: decodeShellBytes(stderrChunks),
          timedOut: true,
          drainVerified: false,
        });
      }, 5000);
    }, timeoutMs);

    function finish(payload, { unregister = true } = {}) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (drainTimer) clearTimeout(drainTimer);
      if (unregister && !managed && runtime && typeof runtime.unregisterChild === "function") {
        runtime.unregisterChild(child);
      }
      if (managed && runtime && typeof runtime.assertTransportActive === "function") {
        try {
          runtime.assertTransportActive();
        } catch (err) {
          reject(err);
          return;
        }
      }
      resolve(payload);
    }

    if (child.stdout) child.stdout.on("data", (d) => { stdoutChunks.push(d); });
    if (child.stderr) child.stderr.on("data", (d) => { stderrChunks.push(d); });

    child.on("error", (err) => { processError = err; });
    child.on("exit", (code, signal) => {
      exitCode = code;
      exitSignal = signal;
    });
    child.on("close", (code, signal) => {
      if (done) {
        // An ordinary child retained after an undrained timeout may close
        // later. Only its own close proves it can leave the auxiliary registry.
        if (!managed && runtime && typeof runtime.unregisterChild === "function") {
          runtime.unregisterChild(child);
        }
        return;
      }
      const stdout = decodeShellBytes(stdoutChunks);
      const stderr = decodeShellBytes(stderrChunks);
      if (managed && timedOut) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (drainTimer) clearTimeout(drainTimer);
        const err = Object.assign(new Error("Remote SSH child exceeded its operation deadline"), {
          name: "TransportOperationTimeoutError",
          code: "transport_operation_timeout",
          timedOut: true,
          drainVerified: true,
          role,
          tool: command,
          ...(mutation ? { recoveryCode: "manual_lock_inspection_required" } : {}),
        });
        if (runtime && typeof runtime.settleManagedTimeoutAfterClose === "function") {
          try { runtime.settleManagedTimeoutAfterClose(err); } catch {}
        }
        reject(err);
        return;
      }
      const payload = {
        code: stdinError ? -1 : (exitCode === null ? code : exitCode),
        signal: exitSignal === null ? signal : exitSignal,
        stdout,
        stderr: stderr || (stdinError && `${stdinError.code || "stdin_write_failed"}: ${stdinError.message}`) || (processError && processError.message) || "",
        ...(stdinError ? { stdinError: true } : {}),
        ...(processError ? { spawnError: true } : {}),
        ...(timedOut ? { timedOut: true, drainVerified: true } : {}),
      };
      if (transportArgs !== args && payload.code === REMOTE_COMMAND_DECODE_EXIT) {
        payload.commandDecodeFailed = true;
        payload.stderr = "Remote base64 is unavailable or could not decode the command (-d/-D/--decode). Install base64 on the remote and retry.\n" + payload.stderr;
      }
      // A remote command can keep running after either kind of SSH transport
      // loses its result. The ordinary path has no coordinator context, but
      // must preserve the same lease/staging evidence as serialized transport.
      const ambiguousMutation = mutation && (stdinError !== null || payload.timedOut === true || payload.signal != null || (
        payload.code !== 0 && (
          payload.code === 255
          || (payload.code == null && !payload.spawnError)
          || /(?:^|\s)EOF(?:\s|$)|connection (?:closed|reset)|broken pipe/i.test(payload.stderr)
        )
      ));
      if (ambiguousMutation) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (drainTimer) clearTimeout(drainTimer);
        const err = Object.assign(new Error("Remote SSH mutation completed with an unknown transport result"), {
          name: "TransportUnknownResultError",
          code: "transport_unknown_result",
          role,
          tool: command,
          exitCode: payload.code,
          signal: payload.signal,
          drainVerified: true,
          recoveryCode: "manual_lock_inspection_required",
          ...(payload.timedOut ? { timedOut: true } : {}),
        });
        if (!managed && runtime && typeof runtime.unregisterChild === "function") {
          runtime.unregisterChild(child);
        }
        if (runtime && typeof runtime.invalidateManagedOperation === "function") {
          try { runtime.invalidateManagedOperation(err); } catch {}
        }
        reject(err);
        return;
      }
      finish(payload);
    });
    if (child.stdin) writeNodeFrameSafely(child, stdin, {
      onError: (err) => {
        if (done) return;
        stdinError = err;
        // Partial input cannot prove whether a remote mutation ran. Preserve
        // managed close accounting and let the existing uncertainty fence act.
        if (!managed) {
          try { child.kill(); } catch {}
        }
      },
    });
  });
}

function managedTransportIsActive(runtime) {
  if (!runtime || typeof runtime.assertTransportActive !== "function") return true;
  try {
    runtime.assertTransportActive();
    return true;
  } catch {
    return false;
  }
}

function requiresManualLockInspection(error) {
  return !!error && error.recoveryCode === "manual_lock_inspection_required";
}

// ── Deploy ──

async function legacyDeploy({ profile, runtime, deps = {} }) {
  if (!profile || !profile.id) throw new Error("deploy: profile.id required");
  if (!runtime || typeof runtime.emit !== "function") {
    throw new Error("deploy: runtime emitter required");
  }
  const spawn = deps.spawn || childProcess.spawn;
  const hooksDir = deps.hooksDir || resolveHooksDir({ isPackaged: deps.isPackaged });
  const detectShellFn = deps.detectRemoteShell || detectRemoteShell;
  const log = deps.log || (() => {});

  function progress(step, status, message, hint) {
    runtime.emit("progress", {
      profileId: profile.id,
      step,
      status,
      message: message ? redactTransportDiagnostic(message, profile) : null,
      hint: hint || null,
    });
  }

  // 0. Verify local hook files exist before touching the network.
  const missing = [];
  for (const name of HOOK_FILES) {
    const full = path.join(hooksDir, name);
    if (!fs.existsSync(full)) missing.push(full);
  }
  if (missing.length > 0) {
    progress("verify", "fail", `Missing local hook files: ${missing.join(", ")}`);
    return { ok: false, step: "verify", message: `Missing files: ${missing.join(", ")}` };
  }
  progress("verify", "ok");

  // 0.5. Remote shell probe — bail out early on Windows cmd.exe so the
  // user gets a single actionable error instead of CP936 mojibake from
  // every subsequent POSIX command. Unknown shells fall through; if the
  // host is some custom POSIX-ish setup, the existing steps still run.
  progress("remote-shell", "start");
  const shell = await detectShellFn({ profile, spawn, buildSshArgs, runtime });
  if (shell && shell.shell === "windows-cmd") {
    const msg = "Remote default shell is Windows cmd.exe. Remote SSH needs a POSIX shell — set OpenSSH DefaultShell to Git Bash or WSL bash on the remote, then redeploy.";
    progress("remote-shell", "fail", msg, "remoteSshErrWindowsCmdShell");
    return {
      ok: false,
      step: "remote-shell",
      reason: "windows_cmd_shell",
      hint: "remoteSshErrWindowsCmdShell",
      message: msg,
    };
  }
  progress("remote-shell", "ok", shell && shell.os ? shell.os : null);

  // 1. mkdir -p ~/.claude/hooks
  progress("mkdir", "start");
  {
    const args = buildSshArgs(profile).concat(["mkdir -p ~/.claude/hooks"]);
    const r = await spawnAndWait(spawn, "ssh", args, { profile, runtime });
    if (r.code !== 0) {
      progress("mkdir", "fail", summarizeStderr(r.stderr) || `ssh exited ${formatExit(r)}`);
      return { ok: false, step: "mkdir", message: r.stderr || `ssh exited ${formatExit(r)}` };
    }
    progress("mkdir", "ok");
  }

  // 2. Resolve remote Node — abort if the remote has no executable Node.
  progress("check-node", "start");
  let remoteNode;
  let remoteNodeInfo;
  {
    const resolved = await resolveRemoteNodeBin({
      profile,
      spawn,
      buildSshArgs,
      runtime,
      verifyCache: true,
    });
    if (!resolved.ok) {
      progress("check-node", "fail", resolved.message || "remote node not found");
      return {
        ok: false,
        step: "check-node",
        message: resolved.message || "Remote Node.js not found. Install Node on the remote first.",
      };
    }
    remoteNode = resolved.nodeBin;
    remoteNodeInfo = {
      nodeBin: resolved.nodeBin,
      version: resolved.version || null,
      source: resolved.source || null,
    };
    const label = [resolved.version, resolved.source ? `via ${resolved.source}` : null]
      .filter(Boolean)
      .join(" ");
    progress("check-node", "ok", label);
  }

  // 3. scp hook files. Single scp invocation with all files for efficiency.
  progress("scp", "start");
  {
    const localFiles = HOOK_FILES.map((name) => path.join(hooksDir, name));
    const remoteTarget = `${profile.host}:~/.claude/hooks/`;
    const args = buildScpArgs(profile).concat([...localFiles, remoteTarget]);
    const r = await spawnAndWait(spawn, "scp", args, { profile, timeoutMs: 120000, runtime });
    if (r.code !== 0) {
      progress("scp", "fail", summarizeStderr(r.stderr) || `scp exited ${formatExit(r)}`);
      return { ok: false, step: "scp", message: r.stderr || `scp exited ${formatExit(r)}` };
    }
    progress("scp", "ok", `${HOOK_FILES.length} files copied`);
  }

  // 4. host prefix — write via ssh stdin (`cat > path`) to avoid any remote
  // shell interpolation of the hostPrefix string. v7 hardening: schema
  // already blacklists `'"$\``\\!`, but stdin write is the second layer.
  if (typeof profile.hostPrefix === "string" && profile.hostPrefix.length > 0) {
    progress("host-prefix", "start");
    const args = buildSshArgs(profile).concat([
      "cat > ~/.claude/hooks/clawd-host-prefix",
    ]);
    // Write without a trailing newline — remote hooks/server-config.js reads
    // with .trim(), so it's robust to either, but no-newline avoids
    // CRLF / LF surprises across platforms.
    const r = await spawnAndWait(spawn, "ssh", args, { profile, stdin: profile.hostPrefix, runtime });
    if (r.code !== 0) {
      progress("host-prefix", "fail", summarizeStderr(r.stderr) || `ssh exited ${formatExit(r)}`);
      return { ok: false, step: "host-prefix", message: r.stderr || `ssh exited ${formatExit(r)}` };
    }
    progress("host-prefix", "ok");
  }

  // 5. ~/.claude/hooks/install.js --remote — Claude hook registration.
  // --chain-existing (profile opt-in) additionally lets the statusline
  // installer wrap a pre-existing third-party statusline on the remote
  // instead of skipping it (see install.js registerClaudeStatusline).
  progress("install-claude", "start");
  {
    const installClaudeArgs = profile.chainStatusline === true
      ? ["--remote", "--chain-existing"]
      : ["--remote"];
    const args = buildSshArgs(profile).concat([
      buildRemoteHookNodeCommand(remoteNode, "install.js", installClaudeArgs),
    ]);
    const r = await spawnAndWait(spawn, "ssh", args, { profile, timeoutMs: 60000, runtime });
    if (r.code !== 0) {
      // Best-effort — log but don't abort. Claude may not be installed remotely.
      progress("install-claude", "fail", summarizeStderr(r.stderr) || `non-zero exit ${formatExit(r)}`);
    } else {
      progress("install-claude", "ok");
    }
  }

  // 6. ~/.claude/hooks/codex-install.js --remote — Codex hook registration.
  progress("install-codex", "start");
  {
    const args = buildSshArgs(profile).concat([
      buildRemoteHookNodeCommand(remoteNode, "codex-install.js", ["--remote"]),
    ]);
    const r = await spawnAndWait(spawn, "ssh", args, { profile, timeoutMs: 60000, runtime });
    if (r.code !== 0) {
      progress("install-codex", "fail", summarizeStderr(r.stderr) || `non-zero exit ${formatExit(r)}`);
    } else {
      progress("install-codex", "ok");
    }
  }

  // 7. ~/.claude/hooks/copilot-install.js --remote — Copilot CLI hook registration.
  // Best-effort: silently degrades when Copilot CLI is not installed remotely
  // (the installer skips and exits 0 when ~/.copilot/ is missing).
  progress("install-copilot", "start");
  {
    const args = buildSshArgs(profile).concat([
      buildRemoteHookNodeCommand(remoteNode, "copilot-install.js", ["--remote"]),
    ]);
    const r = await spawnAndWait(spawn, "ssh", args, { profile, timeoutMs: 60000, runtime });
    if (r.code !== 0) {
      progress("install-copilot", "fail", summarizeStderr(r.stderr) || `non-zero exit ${formatExit(r)}`);
    } else {
      progress("install-copilot", "ok");
    }
  }

  return { ok: true, remoteNode: remoteNodeInfo };
}

const INSTALL_ID_RE = /^[a-f0-9]{64}$/;
const LEASE_ID_RE = /^[a-f0-9]{32}$/;

function compactJson(value) {
  return `${JSON.stringify(value)}\n`;
}

function assertLeaseCommand(layout, leaseId, remoteNode) {
  assertPosixRemoteLayout(layout);
  const js = [
    "const fs=require('fs');",
    `const p=${JSON.stringify(path.posix.join(layout.deployLockDir, "owner"))};`,
    "let o;try{o=JSON.parse(fs.readFileSync(p,'utf8'))}catch{process.exit(91)}",
    `if(o.leaseId!==${JSON.stringify(leaseId)}||o.runtimeKey!==${JSON.stringify(layout.runtimeKey)}||o.layoutVersion!==${layout.layoutVersion})process.exit(92);`,
  ].join("");
  return buildRemoteNodeEvalCommand(remoteNode, js);
}

function fencedCommand(layout, leaseId, remoteNode, command) {
  assertPosixRemoteLayout(layout);
  return `${assertLeaseCommand(layout, leaseId, remoteNode)} && (\n${command}\n)`;
}

async function resolveRemoteHome({ profile, spawn, runtime }) {
  if (profile.remotePlatform === "win32") throw new TypeError("POSIX remote layout required");
  const command = "printf 'CLAWD_REMOTE_HOME=%s\\n' \"$HOME\"";
  const result = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([command]),
    { profile, runtime },
  );
  if (result.code !== 0) {
    return { ok: false, message: result.stderr || `ssh exited ${formatExit(result)}` };
  }
  const match = String(result.stdout || "").match(/(?:^|\n)CLAWD_REMOTE_HOME=([^\r\n]+)(?:\r?\n|$)/);
  if (!match) return { ok: false, message: "Remote HOME could not be resolved" };
  try {
    const layout = resolveRemoteRuntimeLayout({
      runtimeMode: profile.runtimeMode,
      runtimeKey: profile.runtimeKey,
      remoteHome: match[1],
    });
    assertPosixRemoteLayout(layout);
    return { ok: true, layout };
  } catch (err) {
    return { ok: false, message: err && err.message };
  }
}

async function acquireDeployLock({
  profile,
  layout,
  installId,
  leaseId,
  spawn,
  runtime,
  now = Date.now,
}) {
  assertPosixRemoteLayout(layout);
  if (runtime && typeof runtime.setManagedLockStage === "function") {
    runtime.setManagedLockStage("acquire-attempted");
  }
  const owner = {
    leaseId,
    installId,
    profileId: profile.id,
    runtimeKey: layout.runtimeKey,
    layoutVersion: layout.layoutVersion,
    acquiredAt: now(),
  };
  const lock = quoteForPosixShellArg(layout.deployLockDir);
  const ownerPath = quoteForPosixShellArg(path.posix.join(layout.deployLockDir, "owner"));
  const tmpPath = quoteForPosixShellArg(path.posix.join(layout.deployLockDir, `.owner-${leaseId}.tmp`));
  const command = [
    "umask 077",
    `if mkdir ${lock} 2>/dev/null; then`,
    `  if cat > ${tmpPath} && mv -f ${tmpPath} ${ownerPath}; then exit 0; fi`,
    `  rm -f ${tmpPath}`,
    `  rmdir ${lock} 2>/dev/null || true`,
    "  exit 75",
    "fi",
    `if [ -f ${ownerPath} ]; then cat ${ownerPath}; exit 73; fi`,
    "exit 74",
  ].join("\n");
  const result = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([command]),
    { profile, stdin: compactJson(owner), runtime, role: "deploy-lock-acquire", mutation: true },
  );
  if (result.commandDecodeFailed) {
    return { ok: false, reason: "remote_base64_unavailable", message: result.stderr };
  }
  if (result.code === 0) {
    if (runtime && typeof runtime.setManagedLockStage === "function") {
      runtime.setManagedLockStage("lock-owned");
    }
    return { ok: true, owner };
  }
  if (result.code === 73 || result.code === 74) {
    // The remote command proved that this lease never acquired the lock.
    // Keep the transport usable even though the remote lock itself may need
    // another owner (73) or manual inspection (74).
    if (runtime && typeof runtime.setManagedLockStage === "function") {
      runtime.setManagedLockStage("before-acquire");
    }
  } else {
    // Code 75 means mkdir may have succeeded but owner persistence/cleanup did
    // not. Any other unexpected result is likewise unsafe to treat as a
    // cleanly unowned lock.
    const err = Object.assign(new Error("Remote deployment lock acquisition requires manual inspection"), {
      name: "TransportRecoveryError",
      code: "lock_acquire_unknown",
      recoveryCode: "manual_lock_inspection_required",
      drainVerified: true,
    });
    if (runtime && typeof runtime.invalidateManagedOperation === "function") {
      try { runtime.invalidateManagedOperation(err); } catch {}
    }
    throw err;
  }
  const reason = result.code === 73
    ? "lock_busy"
    : (result.code === 74 ? "lock_owner_invalid" : "lock_acquire_failed");
  return {
    ok: false,
    reason,
    ownerSummary: String(result.stdout || "").trim().slice(0, 500),
    message: reason === "lock_busy"
      ? "Another Clawd deployment owns this remote runtime; try again later."
      : `Remote deployment lock is unavailable at ${layout.deployLockDir}; do not remove it until all deployers are stopped.`,
  };
}

async function releaseDeployLock({ profile, layout, leaseId, remoteNode, spawn, runtime }) {
  assertPosixRemoteLayout(layout);
  const lock = quoteForPosixShellArg(layout.deployLockDir);
  const command = `${assertLeaseCommand(layout, leaseId, remoteNode)} && rm -rf ${lock}`;
  const result = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([command]),
    { profile, runtime, role: "deploy-lock-release", mutation: true },
  );
  if (result.code !== 0) {
    const err = Object.assign(new Error("Remote deployment lock release requires manual inspection"), {
      name: "TransportRecoveryError",
      code: "manual_lock_inspection_required",
      recoveryCode: "manual_lock_inspection_required",
      drainVerified: true,
    });
    if (runtime && typeof runtime.invalidateManagedOperation === "function") {
      try { runtime.invalidateManagedOperation(err); } catch {}
    }
    throw err;
  }
  if (result.code === 0 && runtime && typeof runtime.setManagedLockStage === "function") {
    runtime.setManagedLockStage("before-acquire");
  }
  return result;
}

// ── Hermes preflight (C5 / C6) ──
//
// Runs inside the same read-only ownership preflight `node -e` script, so the
// Hermes target set is frozen before any mutation and the deploy never
// re-discovers homes mid-flight. The classification below is the same
// algorithm hooks/hermes-install.js re-runs immediately before it touches a
// directory — duplicated on purpose: the remote script has no module to
// require, and preflight must be able to fail closed on a foreign directory
// before the installer is ever shipped.
//
// hermesPresent is deliberately narrow (config.yaml or the venv CLI): an empty
// ~/.hermes left over from an uninstall is not a Hermes installation.
function buildHermesPreflightLines(layout) {
  assertPosixRemoteLayout(layout);
  const hermesHome = resolveRemoteHermesHome(layout);
  if (!hermesHome) {
    // Phase 1 scope: profile-isolated runtimes report the phase as not
    // applicable rather than guessing at a non-standard HERMES_HOME.
    return [
      "const hermesHome=null;",
      "const hermesPresent=false;",
      "const hermesTargets=[];",
    ];
  }
  return [
    "const hpath=require('path');",
    `const hermesHome=${JSON.stringify(hermesHome)};`,
    "const hstat=p=>{try{return {st:fs.lstatSync(p)}}catch(e){return {err:(e&&e.code)||'EUNKNOWN'}}};",
    "const hread=p=>{try{return fs.readFileSync(p,'utf8')}catch{return null}};",
    "function hclassify(dir){",
    "const allowed=['plugin.yaml','__init__.py','clawd-ssh-secure-v1','__pycache__'];",
    "const top=hstat(dir);",
    "if(top.err)return top.err==='ENOENT'?'absent':'foreign';",
    "if(top.st.isSymbolicLink())return 'symlink';",
    "if(!top.st.isDirectory())return 'foreign';",
    "let entries;try{entries=fs.readdirSync(dir)}catch{return 'foreign'}",
    "for(const n of entries){const s=hstat(hpath.join(dir,n));if(s.err)return 'foreign';if(allowed.includes(n)&&s.st.isSymbolicLink())return 'symlink'}",
    "if(entries.some(n=>!allowed.includes(n)))return 'foreign';",
    "const isFile=n=>{const s=hstat(hpath.join(dir,n));return !!(s.st&&s.st.isFile())};",
    "if(!isFile('plugin.yaml')||!isFile('__init__.py'))return 'foreign';",
    "if(entries.includes('__pycache__')){",
    "const cacheDir=hpath.join(dir,'__pycache__');const c=hstat(cacheDir);",
    "if(!c.st||!c.st.isDirectory())return 'foreign';",
    "let cached;try{cached=fs.readdirSync(cacheDir)}catch{return 'foreign'}",
    "for(const n of cached){const s=hstat(hpath.join(cacheDir,n));if(!s.st||!s.st.isFile()||!n.endsWith('.pyc'))return 'foreign'}}",
    "if(entries.includes('clawd-ssh-secure-v1')){",
    "const marker=hread(hpath.join(dir,'clawd-ssh-secure-v1'));",
    "return marker!==null&&marker.trim()==='clawd-ssh-secure-v1'?'managed':'foreign'}",
    "const yaml=hread(hpath.join(dir,'plugin.yaml'));const init=hread(hpath.join(dir,'__init__.py'));",
    "if(yaml===null||init===null)return 'foreign';",
    "if(!/^name:\\s*[\"']?clawd-on-desk[\"']?\\s*$/m.test(yaml))return 'foreign';",
    "if(!init.includes('CLAWD_SERVER_ID = \"clawd-on-desk\"'))return 'foreign';",
    "return 'legacy';",
    "}",
    "const hermesPresent=fs.existsSync(hpath.join(hermesHome,'config.yaml'))||fs.existsSync(hpath.join(hermesHome,'hermes-agent','venv','bin','hermes'));",
    "let hermesProfileHomes=[];",
    "try{const pdir=hpath.join(hermesHome,'profiles');hermesProfileHomes=fs.readdirSync(pdir,{withFileTypes:true}).filter(e=>e.isDirectory()&&fs.existsSync(hpath.join(pdir,e.name,'config.yaml'))).map(e=>hpath.join(pdir,e.name)).sort()}catch{}",
    "const hermesTargets=hermesPresent?[{home:hermesHome,kind:'root',plugin:hclassify(hpath.join(hermesHome,'plugins','clawd-on-desk'))}].concat(hermesProfileHomes.map(h=>({home:h,kind:'profile',plugin:hclassify(hpath.join(h,'plugins','clawd-on-desk'))}))):[];",
  ];
}

function buildClaudePermissionVerifyScript(layout) {
  assertPosixRemoteLayout(layout);
  const serverConfigPath = path.posix.join(layout.claudeHooksDir, "server-config.js");
  return [
    // Match the installer's ownership test instead of "the first URL containing
    // 127.0.0.1:". A third-party approval hook can also live on loopback and
    // be listed before Clawd's entry; a substring check would pick it up and
    // fail the nonce comparison. The uploaded server-config.js is the source
    // of truth, so loading it must fail closed.
    `const c=require(${JSON.stringify(serverConfigPath)});`,
    "if(typeof c.isManagedPermissionUrl!=='function')process.exit(1);",
    "const fs=require('fs');",
    `const s=JSON.parse(fs.readFileSync(${JSON.stringify(layout.claudeSettingsFile)},'utf8'));`,
    `const i=JSON.parse(fs.readFileSync(${JSON.stringify(layout.identityFile)},'utf8'));`,
    "const a=Array.isArray(s&&s.hooks&&s.hooks.PermissionRequest)?s.hooks.PermissionRequest:[];",
    "const flat=[];for(const e of a){if(e&&Array.isArray(e.hooks))flat.push(...e.hooks);else flat.push(e)}",
    "const ours=flat.find(h=>h&&h.type==='http'&&typeof h.url==='string'&&c.isManagedPermissionUrl(h.url));",
    "if(ours){const u=new URL(ours.url);const n=u.pathname==='/permission'?u.searchParams.get('nonce'):u.pathname.split('/').pop();if(n!==i.routingNonce)process.exit(1);console.log('managed')}else console.log('native')",
  ].join("");
}

function buildOwnershipPreflightScript({ profile, layout, installId }) {
  assertPosixRemoteLayout(layout);
  const expected = {
    installId,
    profileId: profile.id,
    runtimeKey: layout.runtimeKey,
    layoutVersion: layout.layoutVersion,
  };
  const codebuddyHome = resolveRemoteCodeBuddyHome(layout);
  const tracePaths = [
    layout.secureMarkerFile,
    layout.hostPrefixFile,
    layout.monitorPidFile,
    ...(layout.legacyMonitorPidFile ? [layout.legacyMonitorPidFile] : []),
    path.posix.join(layout.claudeHooksDir, "server-config.js"),
  ];
  const configTracePaths = [
    layout.claudeSettingsFile,
    path.posix.join(layout.codexHome, "hooks.json"),
    path.posix.join(layout.copilotHome, "hooks", "hooks.json"),
    path.posix.join(layout.copilotHome, "settings.json"),
    ...(codebuddyHome ? [path.posix.join(codebuddyHome, "settings.json")] : []),
  ];
  const managedConfigMarkers = [
    "clawd-hook.js",
    "auto-start.js",
    "claude-statusline.js",
    "codex-hook.js",
    "copilot-hook.js",
    ...(codebuddyHome ? ["codebuddy-hook.js"] : []),
  ];
  return [
    "const fs=require('fs');",
    `const identityPath=${JSON.stringify(layout.identityFile)};`,
    `const runtimePath=${JSON.stringify(path.posix.join(layout.clawdStateDir, "runtime.json"))};`,
    `const expected=${JSON.stringify(expected)};`,
    `const tracePaths=${JSON.stringify(tracePaths)};`,
    `const configTracePaths=${JSON.stringify(configTracePaths)};`,
    `const managedConfigMarkers=${JSON.stringify(managedConfigMarkers)};`,
    "let localClawdAlive=false;",
    "try{const r=JSON.parse(fs.readFileSync(runtimePath,'utf8'));if(Number.isInteger(r.ownerPid)&&r.ownerPid>0){try{process.kill(r.ownerPid,0);localClawdAlive=true}catch{}}}catch{}",
    `if(${JSON.stringify(layout.runtimeMode)}==='account-default'&&localClawdAlive){console.log(JSON.stringify({ok:false,reason:'local_clawd_conflict'}));process.exit(84)}`,
    "let identity=null;",
    "try{identity=JSON.parse(fs.readFileSync(identityPath,'utf8'))}catch(e){if(e&&e.code!=='ENOENT'){console.log(JSON.stringify({ok:false,reason:'identity_invalid'}));process.exit(82)}}",
    "if(identity){for(const k of Object.keys(expected)){if(identity[k]!==expected[k]){console.log(JSON.stringify({ok:false,reason:'ownership_conflict',field:k}));process.exit(83)}}}",
    "const traces=tracePaths.filter(p=>{try{return fs.existsSync(p)}catch{return true}});",
    "const configTraces=configTracePaths.filter(p=>{try{const raw=fs.readFileSync(p,'utf8');return managedConfigMarkers.some(m=>raw.includes(m))}catch(e){return e&&e.code!=='ENOENT'}});",
    ...buildHermesPreflightLines(layout),
    "console.log(JSON.stringify({ok:true,identity:!!identity,legacyTraces:traces.length,legacyConfigTraces:configTraces.length,legacyMonitorPresent:"
      + (layout.legacyMonitorPidFile
        ? `fs.existsSync(${JSON.stringify(layout.legacyMonitorPidFile)})`
        : "false")
      + ",claudePresent:fs.existsSync(" + JSON.stringify(layout.claudeConfigDir) + "),codexPresent:fs.existsSync(" + JSON.stringify(layout.codexHome) + "),copilotPresent:fs.existsSync(" + JSON.stringify(layout.copilotHome) + "),hermesHome:hermesHome,hermesPresent:hermesPresent,hermesTargets:hermesTargets"
      + (codebuddyHome ? ",codebuddyPresent:fs.existsSync(" + JSON.stringify(codebuddyHome) + ")" : "")
      + "}));",
  ].join("");
}

async function runOwnershipPreflight({
  profile,
  layout,
  installId,
  remoteNode,
  spawn,
  runtime,
}) {
  const command = buildRemoteNodeEvalCommand(
    remoteNode,
    buildOwnershipPreflightScript({ profile, layout, installId }),
  );
  const result = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([command]),
    { profile, runtime },
  );
  let detail = null;
  try {
    const lines = String(result.stdout || "").trim().split(/\r?\n/);
    detail = JSON.parse(lines[lines.length - 1]);
  } catch {}
  if (result.code === 0 && detail && detail.ok) return { ok: true, detail };
  const reason = detail && detail.reason
    ? detail.reason
    : (result.code === 84 ? "local_clawd_conflict" : "ownership_preflight_failed");
  return {
    ok: false,
    reason,
    message: reason === "local_clawd_conflict"
      ? "A live Clawd desktop is using this remote account's default configuration. Deployment is blocked."
      : (reason === "ownership_conflict"
        ? "This remote runtime is owned by another Clawd installation or profile."
        : "Remote ownership could not be verified; no live files were changed."),
  };
}

function buildLegacyMonitorCleanupScript(layout) {
  assertPosixRemoteLayout(layout);
  if (!layout || layout.runtimeMode !== "account-default" || !layout.legacyMonitorPidFile) {
    throw new TypeError("legacy monitor cleanup is account-default only");
  }
  const expectedScript = path.posix.join(layout.claudeHooksDir, "codex-remote-monitor.js");
  return [
    "const fs=require('fs'),cp=require('child_process');",
    `const pidFile=${JSON.stringify(layout.legacyMonitorPidFile)};`,
    `const expected=${JSON.stringify(expectedScript)};`,
    "let raw;try{raw=fs.readFileSync(pidFile,'utf8').trim()}catch(e){if(e&&e.code==='ENOENT'){console.log(JSON.stringify({status:'absent'}));process.exit(0)}console.log(JSON.stringify({status:'unreadable'}));process.exit(0)}",
    "if(!/^[1-9]\\d*$/.test(raw)){console.log(JSON.stringify({status:'invalid-pid'}));process.exit(0)}",
    "const pid=Number(raw);let argv=[];let command='';",
    "try{argv=fs.readFileSync('/proc/'+pid+'/cmdline').toString('utf8').split('\\0').filter(Boolean)}catch{}",
    "if(!argv.length){try{command=cp.execFileSync('ps',['-p',String(pid),'-o','command='],{encoding:'utf8'}).trim()}catch{}}",
    "const escaped=expected.replace(/[.*+?^${}()|[\\]\\\\]/g,'\\\\$&');",
    "const matches=argv.includes(expected)||new RegExp('(?:^|[\\\\s\"\\\\\\'])'+escaped+'(?:$|[\\\\s\"\\\\\\'])').test(command);",
    "if(!matches){console.log(JSON.stringify({status:argv.length||command?'command-mismatch':'pid-not-running'}));process.exit(0)}",
    "try{process.kill(pid,'SIGTERM')}catch(e){console.log(JSON.stringify({status:'kill-failed'}));process.exit(87)}",
    "try{fs.unlinkSync(pidFile)}catch(e){if(!e||e.code!=='ENOENT')process.exit(87)}",
    "console.log(JSON.stringify({status:'stopped'}));",
  ].join("");
}

async function cleanupLegacyMonitor({
  profile,
  layout,
  leaseId,
  remoteNode,
  spawn,
  runtime,
}) {
  if (layout.runtimeMode !== "account-default" || !layout.legacyMonitorPidFile) {
    return { ok: true, status: "not-applicable" };
  }
  const result = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([
      fencedCommand(
        layout,
        leaseId,
        remoteNode,
        buildRemoteNodeEvalCommand(remoteNode, buildLegacyMonitorCleanupScript(layout)),
      ),
    ]),
    { profile, runtime, role: "legacy-monitor-cleanup", mutation: true },
  );
  let detail = null;
  try {
    detail = JSON.parse(String(result.stdout || "").trim().split(/\r?\n/).at(-1));
  } catch {}
  return {
    ok: result.code === 0,
    status: detail && typeof detail.status === "string" ? detail.status : "inspection-failed",
    stderr: result.stderr,
  };
}

// Phase 1 scope: the standard `~/.hermes` root of an account-default layout.
// profile-isolated runtimes get null — the Hermes phase is not applicable
// there and no HERMES_HOME is exported to the remote installers.
function resolveRemoteHermesHome(layout) {
  assertPosixRemoteLayout(layout);
  if (!layout || layout.runtimeMode !== "account-default") return null;
  if (typeof layout.remoteHome !== "string" || !layout.remoteHome) return null;
  return path.posix.join(layout.remoteHome, ".hermes");
}

// CodeBuddy reads ~/.codebuddy/settings.json for both CodeBuddy Code and the
// agent of a CodeBuddy IDE Remote SSH window. The profile-isolated runtime
// only redirects the Claude/Codex/Copilot roots and cannot wrap an IDE-started
// agent, so CodeBuddy is limited to the account-default layout.
function resolveRemoteCodeBuddyHome(layout) {
  assertPosixRemoteLayout(layout);
  if (!layout || layout.runtimeMode !== "account-default") return null;
  if (typeof layout.remoteHome !== "string" || !layout.remoteHome) return null;
  return path.posix.join(layout.remoteHome, ".codebuddy");
}

// Read back exactly what the remote installer wrote. The uploaded installer
// and server-config.js are the source of truth for the event list, command
// ownership and URL shape, so loading them must fail closed. Every event needs
// exactly one command that runs the deployed hook under the verified remote
// Node (compared after resolving symlinks, since a home directory is often a
// link). The permission hook must match the profile's transport: none for
// native, otherwise one verified route per tool scope, or a single global
// route. Each must name CodeBuddy in the agent header.
function buildCodeBuddyVerifyScript(layout, options = {}) {
  assertPosixRemoteLayout(layout);
  const codebuddyHome = resolveRemoteCodeBuddyHome(layout);
  if (!codebuddyHome) throw new TypeError("CodeBuddy verification requires an account-default layout");
  const nodeBin = options.nodeBin;
  if (typeof nodeBin !== "string" || !path.posix.isAbsolute(nodeBin)) {
    throw new TypeError("CodeBuddy verification requires the absolute remote Node path");
  }
  const transport = options.permissionTransport === "query" || options.permissionTransport === "native"
    ? options.permissionTransport
    : "path";
  return [
    "const fs=require('fs'),p=require('path');",
    `const hooksDir=${JSON.stringify(layout.claudeHooksDir)};`,
    `const settingsPath=${JSON.stringify(path.posix.join(codebuddyHome, "settings.json"))};`,
    `const identityPath=${JSON.stringify(layout.identityFile)};`,
    `const nodeBin=${JSON.stringify(nodeBin)};`,
    `const transport=${JSON.stringify(transport)};`,
    "const installer=require(p.join(hooksDir,'codebuddy-install.js'));",
    "const c=require(p.join(hooksDir,'server-config.js'));",
    "const j=require(p.join(hooksDir,'json-utils.js'));",
    "if(!Array.isArray(installer.CODEBUDDY_HOOK_EVENTS)||!installer.CODEBUDDY_HOOK_EVENTS.length"
      + "||['managedPermissionGroups','isDeploymentPermissionHook','parseClawdHookCommand','runsHookScript'].some(k=>typeof installer[k]!=='function')"
      + "||typeof c.buildPermissionUrl!=='function'||typeof c.readRemoteIdentity!=='function'||typeof c.CLAWD_AGENT_ID_HEADER!=='string'||typeof j.readJsonFile!=='function')process.exit(1);",
    "const real=x=>{try{return fs.realpathSync(x)}catch{return null}};",
    "const script=p.join(hooksDir,'codebuddy-hook.js');const node=real(nodeBin);if(!real(script)||!node)process.exit(2);",
    "const i=c.readRemoteIdentity({remoteIdentityPath:identityPath});if(!i||i.ok!==true)process.exit(2);",
    "const s=j.readJsonFile(settingsPath);",
    "const hooks=s&&s.hooks&&typeof s.hooks==='object'?s.hooks:{};",
    "const flat=v=>(Array.isArray(v)?v:[]).flatMap(e=>e&&Array.isArray(e.hooks)?e.hooks:[e]);",
    "for(const ev of installer.CODEBUDDY_HOOK_EVENTS){",
    "const mine=flat(hooks[ev]).filter(h=>h&&typeof h.command==='string'&&installer.runsHookScript(h.command,script));",
    "const cmd=mine.length===1&&mine[0].type==='command'?installer.parseClawdHookCommand(mine[0].command):null;",
    "if(!cmd||!cmd.remote||real(cmd.nodeBin)!==node)process.exit(3)}",
    "const groups=installer.managedPermissionGroups(hooks.PermissionRequest);",
    "if(transport==='native'){if(groups.size)process.exit(4);console.log('native');process.exit(0)}",
    "if(!groups.size||(groups.has('')&&groups.size!==1))process.exit(5);",
    "for(const perms of groups.values()){",
    "if(perms.length!==1||!installer.isDeploymentPermissionHook(perms[0],i)",
    "||perms[0].url!==c.buildPermissionUrl(i.remotePort,i.routingNonce,transport))process.exit(5);",
    "const hd=perms[0].headers&&typeof perms[0].headers==='object'?perms[0].headers:{};",
    "const hk=Object.keys(hd).filter(k=>k.toLowerCase()===c.CLAWD_AGENT_ID_HEADER.toLowerCase());",
    "if(hk.length!==1||hd[hk[0]]!=='codebuddy')process.exit(6);",
    "}",
    "console.log('managed');",
  ].join("");
}

function buildRemoteInstallerEnv(layout, remotePermissionTransport = "path") {
  assertPosixRemoteLayout(layout);
  const hermesHome = resolveRemoteHermesHome(layout);
  return [
    `CLAUDE_CONFIG_DIR=${quoteForPosixShellArg(layout.claudeConfigDir)}`,
    `CODEX_HOME=${quoteForPosixShellArg(layout.codexHome)}`,
    `COPILOT_HOME=${quoteForPosixShellArg(layout.copilotHome)}`,
    "CLAWD_REMOTE=1",
    "CLAWD_SSH_REMOTE=1",
    `CLAWD_REMOTE_IDENTITY_PATH=${quoteForPosixShellArg(layout.identityFile)}`,
    `CLAWD_SSH_SECURE_MARKER_PATH=${quoteForPosixShellArg(layout.secureMarkerFile)}`,
    `CLAWD_HOST_PREFIX_PATH=${quoteForPosixShellArg(layout.hostPrefixFile)}`,
    `CLAWD_REMOTE_LAST_LOG_PATH=${quoteForPosixShellArg(layout.lastLogFile)}`,
    `CLAWD_STATUSLINE_SIDECAR_PATH=${quoteForPosixShellArg(layout.statuslineSidecarFile)}`,
    `CLAWD_REMOTE_PERMISSION_TRANSPORT=${quoteForPosixShellArg(
      remotePermissionTransport === "query" || remotePermissionTransport === "native"
        ? remotePermissionTransport
        : "path"
    )}`,
    ...(hermesHome ? [`HERMES_HOME=${quoteForPosixShellArg(hermesHome)}`] : []),
  ].join(" ");
}

function buildInstallerVerificationCommand(txnStep, layout, remoteNode) {
  assertPosixRemoteLayout(layout);
  const specs = {
    installClaude: {
      file: layout.claudeSettingsFile,
      commandFields: ["command"],
      commandMarkers: [
        "clawd-hook.js",
        layout.identityFile,
      ],
    },
    installCodex: {
      file: path.posix.join(layout.codexHome, "hooks.json"),
      commandFields: ["command"],
      commandMarkers: [
        "codex-hook.js",
        layout.identityFile,
        layout.codexHome,
      ],
    },
    installCopilot: {
      file: path.posix.join(layout.copilotHome, "hooks", "hooks.json"),
      commandFields: ["bash"],
      commandMarkers: [
        "copilot-hook.js",
        layout.identityFile,
        layout.copilotHome,
      ],
    },
  };
  const spec = specs[txnStep];
  if (!spec) throw new TypeError(`Unknown installer transaction step: ${String(txnStep)}`);
  const script = [
    "const fs=require('fs');",
    `const file=${JSON.stringify(spec.file)};`,
    `const commandFields=${JSON.stringify(spec.commandFields)};`,
    `const markers=${JSON.stringify(spec.commandMarkers)};`,
    "let raw;try{raw=fs.readFileSync(file,'utf8')}catch{process.exit(1)}",
    "let doc;try{doc=JSON.parse(raw)}catch{process.exit(2)}",
    "const commands=[];",
    "const walk=v=>{if(!v||typeof v!=='object')return;if(Array.isArray(v)){for(const x of v)walk(x);return}for(const [k,x] of Object.entries(v)){if(commandFields.includes(k)&&typeof x==='string')commands.push(x);else walk(x)}};",
    "walk(doc);",
    "const command=commands.find(value=>markers.every(marker=>value.includes(marker)));",
    "if(!command)process.exit(3);",
    "const commandTokens=command.trim().split(/\\s+/);",
    "const hasEnv=(name,value)=>[name+'='+value,name+\"='\"+value+\"'\",name+'=\"'+value+'\"'].some(token=>commandTokens.includes(token));",
    "if(!hasEnv('CLAWD_REMOTE','1')||!hasEnv('CLAWD_SSH_REMOTE','1'))process.exit(4);",
  ].join("");
  return buildRemoteNodeEvalCommand(remoteNode, script);
}

function buildMonitorVerificationCommand(layout, remoteNode) {
  assertPosixRemoteLayout(layout);
  const script = [
    "const fs=require('fs'),cp=require('child_process');",
    `const pidFile=${JSON.stringify(layout.monitorPidFile)};`,
    `const marker=${JSON.stringify(path.posix.join(layout.claudeHooksDir, "codex-remote-monitor.js"))};`,
    "let pid,stat;try{pid=Number(fs.readFileSync(pidFile,'utf8').trim());stat=fs.statSync(pidFile)}catch{process.exit(1)}",
    "if(!Number.isInteger(pid)||pid<=0)process.exit(2);",
    "try{process.kill(pid,0)}catch{process.exit(3)}",
    "const age=Date.now()-stat.mtimeMs;if(age< -5000||age>120000)process.exit(4);",
    "let command='';try{command=cp.execFileSync('ps',['-p',String(pid),'-o','command='],{encoding:'utf8'}).trim()}catch{process.exit(5)}",
    "if(!command.includes(marker))process.exit(6);",
  ].join("");
  return buildRemoteNodeEvalCommand(remoteNode, script);
}

function buildScpRemoteTarget(host, remoteDir) {
  if (typeof host !== "string" || !host) {
    throw new TypeError("buildScpRemoteTarget: host required");
  }
  if (typeof remoteDir !== "string" || !remoteDir.startsWith("/")) {
    throw new TypeError("buildScpRemoteTarget: absolute remoteDir required");
  }
  // child_process.spawn passes this as one argv token, so shell quoting is not
  // needed here. Embedded quote characters are interpreted literally by the
  // SFTP-backed scp used by current OpenSSH, producing a directory named "'".
  const targetDir = remoteDir.endsWith("/") ? remoteDir : `${remoteDir}/`;
  return `${host}:${targetDir}`;
}

function parseCliVersion(text) {
  const match = String(text || "").match(/(\d+)\.(\d+)\.(\d+)/);
  return match ? {
    raw: String(text || "").trim().slice(0, 160),
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  } : null;
}

function versionAtLeast(version, minimum) {
  if (!version) return false;
  for (const key of ["major", "minor", "patch"]) {
    if (version[key] > minimum[key]) return true;
    if (version[key] < minimum[key]) return false;
  }
  return true;
}

async function probeRemoteCliCapabilities({
  profile,
  layout,
  remoteNode,
  spawn,
  runtime,
  minimums = ISOLATED_CLI_MINIMUMS,
}) {
  assertPosixRemoteLayout(layout);
  const script = [
    "const cp=require('child_process'),fs=require('fs'),p=require('path');",
    "const names=['claude','codex','copilot'];",
    `const roots=${JSON.stringify({
      claude: ["CLAUDE_CONFIG_DIR", layout.claudeConfigDir],
      codex: ["CODEX_HOME", layout.codexHome],
      copilot: ["COPILOT_HOME", layout.copilotHome],
    })};`,
    `const wrapperBin=${JSON.stringify(layout.binDir)};`,
    "const real=x=>{try{return fs.realpathSync(x)}catch{return p.resolve(x)}};",
    "const wrapperReal=real(wrapperBin);",
    "const searchPath=String(process.env.PATH||'').split(':').filter(x=>x&&real(x)!==wrapperReal).join(':');",
    "const out={};",
    "for(const name of names){",
    " let found='';for(const dir of searchPath.split(':')){const candidate=p.join(dir,name);try{fs.accessSync(candidate,fs.constants.X_OK);found=candidate;break}catch{}}",
    " if(!found||!found.startsWith('/')){out[name]={present:false};continue}",
    " const resolved=real(found);if(resolved===wrapperReal||resolved.startsWith(wrapperReal+p.sep)){out[name]={present:false};continue}",
    " const [envName,root]=roots[name];const env={...process.env,[envName]:root};",
    " let version='';try{version=cp.execFileSync(resolved,['--version'],{encoding:'utf8',timeout:10000,env}).trim().split(/\\r?\\n/)[0]}catch(e){version=String(e&&e.stdout||'').trim().split(/\\r?\\n/)[0]}",
    " out[name]={present:true,path:resolved,version:version.slice(0,160)};",
    "}",
    "console.log(JSON.stringify(out));",
  ].join("");
  const result = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([buildRemoteNodeEvalCommand(remoteNode, script)]),
    { profile, runtime },
  );
  if (result.code !== 0) return { ok: false, reason: "cli_probe_failed", stderr: result.stderr };
  let raw;
  try {
    raw = JSON.parse(String(result.stdout || "").trim().split(/\r?\n/).at(-1));
  } catch {
    return { ok: false, reason: "cli_probe_invalid", stderr: "Remote CLI probe returned invalid data" };
  }
  const capabilities = {};
  for (const name of ["claude", "codex", "copilot"]) {
    const entry = raw && raw[name];
    const validPath = entry && entry.present === true
      && typeof entry.path === "string"
      && path.posix.isAbsolute(entry.path)
      && !/[\x00-\x1f\x7f]/.test(entry.path);
    const parsedVersion = validPath ? parseCliVersion(entry.version) : null;
    const minimum = minimums[name];
    capabilities[name] = validPath ? {
      present: true,
      executablePath: entry.path,
      version: parsedVersion ? parsedVersion.raw : String(entry.version || "").slice(0, 160),
      versionVerified: !!minimum && versionAtLeast(parsedVersion, minimum),
    } : { present: false, versionVerified: false };
  }
  return { ok: true, capabilities };
}

function buildWrapperEvidence(executablePath, envName, envValue) {
  return [
    WRAPPER_EVIDENCE_VERSION,
    envName,
    envValue,
    executablePath,
    "",
  ].join("\n");
}

function buildIsolatedWrapper(layout, executablePath, envName, envValue, evidenceFile) {
  assertPosixRemoteLayout(layout);
  const evidenceTmp = `${evidenceFile}.tmp.$$`;
  const evidence = buildWrapperEvidence(executablePath, envName, envValue);
  return [
    "#!/bin/sh",
    "umask 077",
    `mkdir -p ${quoteForPosixShellArg(layout.wrapperEvidenceDir)} || exit 1`,
    `chmod 700 ${quoteForPosixShellArg(layout.wrapperEvidenceDir)} || exit 1`,
    `export ${envName}=${quoteForPosixShellArg(envValue)}`,
    `${quoteForPosixShellArg(executablePath)} "$@"`,
    "status=$?",
    "if [ \"$status\" -eq 0 ]; then",
    `  evidence_tmp=${quoteForPosixShellArg(evidenceTmp)}`,
    `  printf '%s' ${quoteForPosixShellArg(evidence)} > "$evidence_tmp" && chmod 600 "$evidence_tmp" && mv -f "$evidence_tmp" ${quoteForPosixShellArg(evidenceFile)} || { rm -f "$evidence_tmp"; exit 1; }`,
    "fi",
    "exit \"$status\"",
    "",
  ].join("\n");
}

async function writeIsolatedWrappers({
  profile,
  layout,
  capabilities,
  leaseId,
  remoteNode,
  spawn,
  runtime,
}) {
  const specs = [
    ["claude", layout.claudeWrapperFile, "CLAUDE_CONFIG_DIR", layout.claudeConfigDir, layout.claudeWrapperEvidenceFile],
    ["codex", layout.codexWrapperFile, "CODEX_HOME", layout.codexHome, layout.codexWrapperEvidenceFile],
    ["copilot", layout.copilotWrapperFile, "COPILOT_HOME", layout.copilotHome, layout.copilotWrapperEvidenceFile],
  ];
  const files = {};
  for (const [name, wrapperPath, envName, envValue, evidenceFile] of specs) {
    const capability = capabilities[name];
    if (!capability || !capability.present) continue;
    files[wrapperPath] = buildIsolatedWrapper(
      layout,
      capability.executablePath,
      envName,
      envValue,
      evidenceFile,
    );
    capability.wrapperPath = wrapperPath;
  }
  const writer = [
    "const fs=require('fs'),p=require('path');",
    "const files=JSON.parse(fs.readFileSync(0,'utf8'));",
    "for(const [target,body] of Object.entries(files)){",
    " const tmp=target+'.tmp';fs.mkdirSync(p.dirname(target),{recursive:true,mode:0o700});",
    " fs.writeFileSync(tmp,body,{mode:0o700});fs.chmodSync(tmp,0o700);fs.renameSync(tmp,target);",
    " if(fs.readFileSync(target,'utf8')!==body||(fs.statSync(target).mode&0o777)!==0o700)process.exit(1);",
    "}",
  ].join("");
  const command = fencedCommand(
    layout,
    leaseId,
    remoteNode,
    buildRemoteNodeEvalCommand(remoteNode, writer),
  );
  const result = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([command]),
    { profile, stdin: compactJson(files), runtime, role: "isolated-wrapper-write", mutation: true },
  );
  return { ok: result.code === 0, stderr: result.stderr, files };
}

async function verifyIsolatedArtifacts({
  profile,
  layout,
  capabilities,
  leaseId,
  remoteNode,
  spawn,
  runtime,
}) {
  const script = [
    "const fs=require('fs'),p=require('path');",
    `const roots=${JSON.stringify({
      claude: {
        root: layout.claudeConfigDir,
        evidence: layout.claudeWrapperEvidenceFile,
        expectedEvidence: capabilities.claude && capabilities.claude.present
          ? buildWrapperEvidence(
              capabilities.claude.executablePath,
              "CLAUDE_CONFIG_DIR",
              layout.claudeConfigDir,
            )
          : null,
      },
      codex: {
        root: layout.codexHome,
        evidence: layout.codexWrapperEvidenceFile,
        expectedEvidence: capabilities.codex && capabilities.codex.present
          ? buildWrapperEvidence(
              capabilities.codex.executablePath,
              "CODEX_HOME",
              layout.codexHome,
            )
          : null,
      },
      copilot: {
        root: layout.copilotHome,
        evidence: layout.copilotWrapperEvidenceFile,
        expectedEvidence: capabilities.copilot && capabilities.copilot.present
          ? buildWrapperEvidence(
              capabilities.copilot.executablePath,
              "COPILOT_HOME",
              layout.copilotHome,
            )
          : null,
      },
    })};`,
    "const exists=x=>{try{return fs.existsSync(x)}catch{return false}};",
    "const anySession=root=>{const todo=[p.join(root,'sessions')];while(todo.length){const d=todo.pop();let entries;try{entries=fs.readdirSync(d,{withFileTypes:true})}catch{continue}for(const e of entries){if(e.isFile())return true;if(e.isDirectory())todo.push(p.join(d,e.name))}}return false};",
    "const evidenceMatches=x=>{try{return typeof x.expectedEvidence==='string'&&fs.readFileSync(x.evidence,'utf8')===x.expectedEvidence}catch{return false}};",
    "const out={",
    " claude:{artifact:exists(p.join(roots.claude.root,'.claude.json'))||exists(p.join(roots.claude.root,'history.jsonl'))||exists(p.join(roots.claude.root,'projects')),wrapper:evidenceMatches(roots.claude)},",
    " codex:{artifact:exists(p.join(roots.codex.root,'auth.json'))||anySession(roots.codex.root),wrapper:evidenceMatches(roots.codex)},",
    " copilot:{artifact:exists(p.join(roots.copilot.root,'config.json'))||exists(p.join(roots.copilot.root,'session-state'))||exists(p.join(roots.copilot.root,'permissions.json')),wrapper:evidenceMatches(roots.copilot)}",
    "};console.log(JSON.stringify(out));",
  ].join("");
  const result = await spawnAndWait(
    spawn,
    "ssh",
    buildSshArgs(profile).concat([
      fencedCommand(layout, leaseId, remoteNode, buildRemoteNodeEvalCommand(remoteNode, script)),
    ]),
    { profile, runtime },
  );
  let artifactMap = {};
  try { artifactMap = JSON.parse(String(result.stdout || "").trim().split(/\r?\n/).at(-1)); } catch {}
  for (const name of ["claude", "codex", "copilot"]) {
    if (capabilities[name]) {
      capabilities[name].artifactVerified = artifactMap[name] && artifactMap[name].artifact === true;
      capabilities[name].wrapperInvoked = artifactMap[name] && artifactMap[name].wrapper === true;
    }
  }
  const applicable = Object.values(capabilities).filter((entry) => entry.present);
  return {
    ok: result.code === 0,
    active: applicable.length > 0
      && applicable.every((entry) => (
        entry.versionVerified
        && entry.artifactVerified
        && entry.wrapperInvoked
        && entry.wrapperPath
      )),
    capabilities,
  };
}

// Budget the outer fenced command by the frozen target count: each target can
// spend one enable call plus one enable-verification call at the per-profile
// CLI timeout, plus fixed per-target overhead. The maintainer's single-profile
// timing (0.559 s for `plugins list --json`) must not be generalized into a
// multi-profile budget, so this stays a worst case with a hard cap.
function hermesOuterTimeoutMs(targetCount) {
  return Math.min(
    HERMES_OUTER_TIMEOUT_MAX_MS,
    HERMES_OUTER_TIMEOUT_BASE_MS
      + targetCount * (2 * HERMES_CLI_TIMEOUT_MS + HERMES_OUTER_TIMEOUT_PER_TARGET_MS),
  );
}

// One progress line for the Hermes phase. Activation wording is the
// maintainer's: enabling a plugin takes effect on the next session, while a
// replaced module needs a gateway restart Clawd deliberately never performs.
function summarizeHermesTargets(targets) {
  const counts = new Map();
  for (const target of targets) {
    const action = target && target.action;
    if (!action) continue;
    counts.set(action, (counts.get(action) || 0) + 1);
  }
  const actions = [...counts].map(([action, count]) => `${action} ${count}`).join(", ");
  const restart = targets
    .filter((target) => target && target.activation === "restart-required")
    .map((target) => target.home);
  const activation = restart.length
    ? `gateway restart required for: ${restart.join(", ")}`
    : "effective on next session";
  return [actions, activation].filter(Boolean).join("; ");
}

// Windows programs use the deployment transport, including its mutation
// uncertainty fence. runWindowsOperation is intentionally not used here.
async function runWindowsDeployOperation({ profile, spawn, runtime, layout, execPath, operation, mutation = false, timeoutMs, transportWait = spawnAndWait, ...args }) {
  const frame = buildWindowsOperationFrame({ layout, execPath, operation, ...args });
  // The DSH installer is a new operation: its outer SSH budget must cover the
  // inner installer plus the scheduled task's result wait. Existing installers
  // keep their caller-provided budget unchanged.
  const effectiveTimeoutMs = operation === "runInstallerAsUser" && Number.isInteger(args.installerTimeoutMs)
    ? windowsUserInstallerBudgets(args.installerTimeoutMs).transportTimeoutMs
    : timeoutMs;
  const transport = await transportWait(spawn, "ssh", buildSshArgs(profile).concat([REMOTE_NODE_LAUNCH_COMMAND]), {
    profile,
    stdin: frame, runtime, role: `windows-${operation}`, mutation, timeoutMs: effectiveTimeoutMs,
  });
  let detail;
  try { detail = JSON.parse(String(transport.stdout || "").trim().split(/\r?\n/).at(-1)); } catch {}
  const refusal = /^([a-z][a-z0-9_]+): /m.exec(String(transport.stderr || ""));
  let reason = transport.code === 7 ? "windows_node_changed"
    : (refusal && refusal[1]) || (detail && detail.reason) || "windows_operation_failed";
  if (reason === "installer_failed" && detail && /^Windows remote PowerShell hooks cannot use paths containing \$, backtick or double quotes: /m.test(detail.stderrTail || "")) {
    reason = "windows_powershell_path_unsupported";
  }
  if (reason === "installer_failed" && detail && /^codex-windows-remote-unsafe-path: /m.test(detail.stderrTail || "")) {
    reason = "windows_codex_powershell_path_unsupported";
  }
  if (reason === "installer_failed" && detail && /^codex-windows-remote-ownership-conflict: /m.test(detail.stderrTail || "")) {
    reason = "windows_codex_ownership_conflict";
  }
  if (reason === "installer_failed" && detail && /^codex-windows-remote-hooks-disabled: /m.test(detail.stderrTail || "")) {
    reason = "windows_codex_hooks_disabled";
  }
  if (reason === "installer_result_unknown") throw windowsRecoveryError(runtime, reason);
  return {
    ok: transport.code === 0 && !!detail && typeof detail === "object" && !Array.isArray(detail)
      && (detail.ok === true || (operation === "readIdentity" && Object.hasOwn(detail, "identity"))),
    code: transport.code, detail, reason,
    message: transport.stderr || (detail && (detail.stderrTail || detail.message)) || `Windows ${operation} failed.`,
  };
}

function windowsRecoveryError(runtime, code = "manual_lock_inspection_required") {
  const err = Object.assign(new Error("Remote deployment lock requires manual inspection"), {
    name: "TransportRecoveryError", code, recoveryCode: "manual_lock_inspection_required", drainVerified: true,
  });
  if (runtime && typeof runtime.invalidateManagedOperation === "function") {
    try { runtime.invalidateManagedOperation(err); } catch {}
  }
  return err;
}

function windowsDeployContext({ profile, installId, layout, execPath, leaseId, spawn, runtime, transportWait, now = Date.now }) {
  return {
    profile, spawn, runtime, layout, execPath, transportWait,
    owner: { leaseId, installId, profileId: profile.id, runtimeKey: layout.runtimeKey, layoutVersion: layout.layoutVersion, acquiredAt: now() },
    expected: { installId, profileId: profile.id, runtimeKey: layout.runtimeKey, layoutVersion: layout.layoutVersion },
  };
}

function createWindowsOperationRunner(context) {
  return (operation, mutation, args = {}) => runWindowsDeployOperation({ ...context, operation, mutation, ...args });
}

async function acquireWindowsDeployLock(context) {
  const { runtime } = context;
  if (runtime && typeof runtime.setManagedLockStage === "function") runtime.setManagedLockStage("acquire-attempted");
  const result = await runWindowsDeployOperation({ ...context, operation: "acquireLock", mutation: true });
  if (result.code === 0 && result.detail && result.detail.ok === true) {
    if (runtime && typeof runtime.setManagedLockStage === "function") runtime.setManagedLockStage("lock-owned");
    return result;
  }
  if (result.code === 0 && result.detail && result.detail.ok === false && result.detail.reason === "lock_busy") {
    if (runtime && typeof runtime.setManagedLockStage === "function") runtime.setManagedLockStage("before-acquire");
    return { ...result, reason: "lock_busy", message: "Another Clawd deployment owns this remote runtime; try again later." };
  }
  if (result.reason === "windows_node_changed") {
    if (runtime && typeof runtime.setManagedLockStage === "function") runtime.setManagedLockStage("before-acquire");
    return { ...result, hint: "remoteSshErrWindowsNodeChanged" };
  }
  throw windowsRecoveryError(runtime, "lock_acquire_unknown");
}

async function settleWindowsDeployLease(context, operation, progress = () => {}) {
  let result;
  let primaryError;
  try { result = await operation(); } catch (err) { primaryError = err; }
  let releaseError;
  if (!requiresManualLockInspection(primaryError) && !requiresManualLockInspection(result) && managedTransportIsActive(context.runtime)) {
    try {
      const released = await runWindowsDeployOperation({ ...context, operation: "releaseLock", mutation: true });
      if (!released.ok) throw windowsRecoveryError(context.runtime);
      if (context.runtime && typeof context.runtime.setManagedLockStage === "function") context.runtime.setManagedLockStage("before-acquire");
      progress("lock-release", "ok");
    } catch (err) {
      releaseError = err;
      progress("lock-release", "fail", `Lock release requires manual inspection at ${context.layout.deployLockDir}`);
    }
  }
  if (releaseError) {
    const recoveryCode = releaseError.recoveryCode || "manual_lock_inspection_required";
    if (primaryError) Object.assign(primaryError, { recoveryCode, recoveryError: releaseError.message });
    else if (result && result.ok === false) return { ...result, recoveryCode, recoveryError: releaseError.message };
    else throw Object.assign(releaseError, { recoveryCode });
  }
  if (primaryError) throw primaryError;
  return result;
}

function windowsInstallerEnv(layout, permissionTransport) {
  return {
    CLAUDE_CONFIG_DIR: layout.claudeConfigDir, COPILOT_HOME: layout.copilotHome, CODEX_HOME: layout.codexHome,
    CLAWD_REMOTE: "1", CLAWD_SSH_REMOTE: "1", CLAWD_REMOTE_IDENTITY_PATH: layout.identityFile,
    CLAWD_SSH_SECURE_MARKER_PATH: layout.secureMarkerFile, CLAWD_HOST_PREFIX_PATH: layout.hostPrefixFile,
    CLAWD_REMOTE_LAST_LOG_PATH: layout.lastLogFile, CLAWD_STATUSLINE_SIDECAR_PATH: layout.statuslineSidecarFile,
    CLAWD_REMOTE_PERMISSION_TRANSPORT: permissionTransport === "query" || permissionTransport === "native" ? permissionTransport : "path",
  };
}

function dshDeploymentArgs({ layout, profile, installId, clawdVersion, mode, allowLocalMigration = false }) {
  const args = [
    mode === "inspect" ? "--remote-inspect" : "--remote",
    "--profile", "desktop",
    "--remote-root", dshRemoteRoot(layout),
    "--install-id", installId,
    "--profile-id", profile.id,
    "--runtime-key", layout.runtimeKey,
    "--layout-version", String(layout.layoutVersion),
    "--identity-path", layout.identityFile,
    "--host-prefix-path", layout.hostPrefixFile,
  ];
  if (mode !== "inspect") args.splice(1, 0, "--clawd-version", clawdVersion);
  if (mode !== "inspect" && allowLocalMigration) args.push("--allow-local-migration");
  return args;
}

async function uploadDshAssets({ run, spawn, runtime, profile, layout, hooksDir, leaseId }) {
  const stage = path.win32.join(layout.deployStagingDir, `${leaseId}-dsh`);
  const parentDirs = new Set([stage]);
  for (const relative of DSH_ASSET_FILES) {
    let directory = path.win32.dirname(path.win32.join(stage, relative));
    while (directory !== stage && directory.startsWith(`${stage}${path.win32.sep}`)) {
      parentDirs.add(directory);
      directory = path.win32.dirname(directory);
    }
  }
  const mkdir = await run("mkdir", true, { directories: [...parentDirs] });
  if (!mkdir.ok) return { ok: false, reason: mkdir.reason, message: mkdir.message };
  const groups = new Map();
  for (const relative of DSH_ASSET_FILES) {
    const remoteDir = path.win32.dirname(path.win32.join(stage, relative));
    if (!groups.has(remoteDir)) groups.set(remoteDir, []);
    groups.get(remoteDir).push(path.join(hooksDir, ...relative.split("/")));
  }
  for (const [remoteDir, localFiles] of groups) {
    const upload = await spawnAndWait(spawn, "scp", buildScpArgs(profile).concat([
      ...localFiles,
      buildScpRemoteTarget(profile.host, toRemoteSftpPath(remoteDir)),
    ]), { profile, timeoutMs: 120000, runtime, role: "dsh-files-upload", mutation: true });
    if (upload.code !== 0) return { ok: false, reason: "dsh_asset_upload_failed", message: upload.stderr || "DSH asset staging upload failed" };
  }
  const hashes = Object.fromEntries(DSH_ASSET_FILES.map((relative) => [
    relative,
    crypto.createHash("sha256").update(fs.readFileSync(path.join(hooksDir, ...relative.split("/")))).digest("hex"),
  ]));
  const promoted = await run("promoteMany", true, { hashes, staging: stage });
  if (!promoted.ok) return { ok: false, reason: promoted.reason, message: promoted.message };
  return { ok: true };
}

async function runDshInstaller({ run, layout, profile, installId, clawdVersion, mode, allowLocalMigration, dshHome }) {
  const budgets = windowsUserInstallerBudgets(DSH_INSTALLER_TIMEOUT_MS);
  const result = await run("runInstallerAsUser", true, {
    script: "dsh-install.js",
    argv: dshDeploymentArgs({ layout, profile, installId, clawdVersion, mode, allowLocalMigration }),
    env: {},
    dshHome: dshHome || dshDefaultHome(layout),
    installerTimeoutMs: budgets.installerTimeoutMs,
    transportTimeoutMs: budgets.transportTimeoutMs,
  });
  const envelope = result && result.detail && result.detail.installerResult;
  if (!result.ok || !envelope || envelope.status !== "ok") {
    const rawReason = (envelope && envelope.reason) || result.reason || "dsh_install_failed";
    const reason = rawReason === "local-migration-required" ? "dsh_local_migration_required" : rawReason;
    return {
      ok: false,
      reason,
      message: (envelope && envelope.message) || result.message || "DeepSeek Harness remote installer failed",
      envelope: envelope || null,
    };
  }
  return { ok: true, envelope };
}

async function cleanupDshWindows({ runWindows, layout, installId }) {
  const remoteRoot = dshRemoteRoot(layout);
  const preflight = await runWindows("dshCleanupPreflight", false, {
    remoteRoot,
    installId,
    assets: DSH_ASSET_FILES,
  });
  if (!preflight.ok) return { ok: false, reason: preflight.reason, message: preflight.message };
  const state = preflight.detail;
  const incomplete = (reason, message) => ({ ok: false, reason: "windows_dsh_cleanup_incomplete", message, dshReason: reason });
  if (state.recordReadable === false || state.recordInvalid || state.assetUnreadable) {
    return incomplete("dsh_state_unreadable", "DeepSeek Harness remote state could not be read safely");
  }
  if (state.desktop.unreadable || state.web.unreadable
    || state.desktop.state === "unreadable" || state.web.state === "unreadable") {
    return incomplete("dsh_reference_unreadable", "A DeepSeek Harness profile reference could not be read safely");
  }
  const anyState = state.recordExists || state.assetPresent
    || state.desktop.referenced || state.web.referenced;
  if (!anyState) return { ok: true, skipped: true };
  if (state.installerLoadFailed) {
    return incomplete("dsh_installer_unreadable", "The remote DeepSeek Harness installer could not be loaded");
  }
  if (state.recordExists && !state.installerCapable) {
    return incomplete("dsh_installer_cannot_uninstall", "The remote DeepSeek Harness installer cannot remove an owned deployment");
  }
  if (state.recordExists) {
    const budgets = windowsUserInstallerBudgets(DSH_INSTALLER_TIMEOUT_MS);
    const result = await runWindows("runInstallerAsUser", true, {
      script: "dsh-install.js",
      argv: ["--remote-uninstall-owned", "--profile", "desktop", "--remote-root", remoteRoot, "--install-id", installId],
      env: {},
      dshHome: state.dshHome,
      installerTimeoutMs: budgets.installerTimeoutMs,
      transportTimeoutMs: budgets.transportTimeoutMs,
    });
    const envelope = result && result.detail && result.detail.installerResult;
    if (!result.ok || !envelope || envelope.status !== "ok"
      || envelope.registrationRemoved === false
      || (Array.isArray(envelope.conflicts) && envelope.conflicts.length > 0)) {
      return incomplete(
        "dsh_uninstall_incomplete",
        (envelope && (envelope.message || envelope.reason)) || result.message || "DeepSeek Harness cleanup was incomplete",
      );
    }
  } else if (state.desktop.referenced || state.web.referenced) {
    return incomplete(
      "dsh_reference_unconfirmed",
      "DeepSeek Harness profiles still reference this deployment but the installer cannot remove it",
    );
  }
  const files = DSH_ASSET_FILES.map((relative) => path.win32.join(layout.claudeHooksDir, relative));
  const removed = await runWindows("removeFiles", true, { files });
  if (!removed.ok) return incomplete(removed.reason || "dsh_asset_cleanup_failed", removed.message);
  await runWindows("rmdirEmpty", false, {
    directories: [
      path.win32.join(layout.claudeHooksDir, DSH_BRIDGE_DIR, "lib"),
      path.win32.join(layout.claudeHooksDir, DSH_BRIDGE_DIR),
    ],
  });
  return { ok: true, removed: true };
}

async function secureWindowsDeploy({ profile, installId, identityTxn, platformSnapshot, legacyMigrationConfirmed,
  runtime, spawn, hooksDir, leaseId, deps, progress, recordStep, fail }) {
  if (profile.runtimeMode === "profile-isolated") return fail("layout", "Profile-isolated runtimes are not supported on Windows remote hosts.", "windows_profile_isolated_unsupported");
  if (profile.hostPrefix != null && !isValidHostPrefix(profile.hostPrefix)) {
    return fail("host-prefix", "Host prefix contains characters that cannot be written to Windows hooks.", "host_prefix_invalid");
  }
  progress("layout", "start");
  let layout;
  try {
    layout = resolveRemoteRuntimeLayout({ runtimeMode: profile.runtimeMode, runtimeKey: profile.runtimeKey, remoteHome: platformSnapshot.node.homedir });
    if (layout.platform !== "win32") throw new Error("Windows remote home required");
  } catch (err) { return fail("layout", err.message, "remote_home_invalid"); }
  if (layout.runtimeKey !== identityTxn.runtimeKey || layout.layoutVersion !== identityTxn.layoutVersion) {
    return fail("layout", "Identity transaction belongs to another remote runtime layout", "layout_drift");
  }
  progress("layout", "ok", layout.runtimeKey);
  progress("check-node", "start");
  const resolved = platformSnapshot.remoteNode;
  if (!resolved || !resolved.ok) return fail("check-node", "A probed Windows Node execPath is required.", "node_unavailable");
  const remoteNode = { nodeBin: resolved.nodeBin, version: resolved.version || null, source: resolved.source || null };
  progress("check-node", "ok", resolved.version);
  const context = windowsDeployContext({ profile, installId, layout, execPath: resolved.nodeBin, leaseId, spawn, runtime, transportWait: deps.transportWait, now: deps.now });
  progress("lock", "start");
  const lock = await acquireWindowsDeployLock(context);
  if (!lock.ok) return fail("lock", lock.message, lock.reason);
  progress("lock", "ok");
  return settleWindowsDeployLease(context, async () => {
    const run = createWindowsOperationRunner(context);
    progress("preflight", "start");
    const preflight = await run("preflight", false);
    if (!preflight.ok) return fail("preflight", preflight.message, preflight.reason);
    const presence = preflight.detail;
    const dshState = presence.dsh || { status: "absent" };
    if (dshState.status === "ambiguous") {
      return fail("preflight", "More than one DeepSeek Harness desktop installation was found on the remote host.", "dsh_desktop_ambiguous");
    }
    if (dshState.status === "unknown") {
      const reason = dshState.reason === "dsh-home-ambiguous" ? "dsh_home_ambiguous" : "dsh_desktop_unreadable";
      return fail("preflight", "The DeepSeek Harness desktop installation could not be verified on the remote host.", reason);
    }
    if (dshState.status === "present" && dshState.profileReadable === false) {
      return fail("preflight", "The DeepSeek Harness desktop profile manifest could not be read.", "dsh_profile_unreadable");
    }
    const dshApplicable = dshState.status === "present" && dshState.profileInitialized === true;
    const dshDiscoveryIncomplete = dshState.status === "absent" && dshState.reason === "registry-unreadable";
    const dshLocalLinked = dshState.localClawdLinked === true;
    if (presence.identity !== true
      && (presence.legacyTraces > 0 || presence.legacyConfigTraces > 0 || dshLocalLinked)
      && legacyMigrationConfirmed !== true) {
      return fail("preflight", "This remote runtime contains a legacy Clawd deployment with no verifiable owner. Confirm migration before changing it.", "legacy_deployment_confirmation_required");
    }
    if (dshApplicable && presence.identity === true && dshLocalLinked && legacyMigrationConfirmed !== true) {
      return fail("preflight", "The DeepSeek Harness desktop profile is linked to the local Clawd generation. Confirm migration before replacing it.", "dsh_local_migration_required");
    }
    const dshAllowMigration = dshApplicable && dshLocalLinked && legacyMigrationConfirmed === true;
    progress("preflight", "ok");
    // Windows remote hosts do not support the Codex fallback monitor,
    // isolated wrappers, or the Hermes phase.
    const stagingNative = path.win32.join(layout.deployStagingDir, leaseId);
    const mkdir = await run("mkdir", true, { directories: [...remoteLayoutDirectories(layout), stagingNative] });
    if (!mkdir.ok) return fail("mkdir", mkdir.message, mkdir.reason);
    const identity = buildRemoteIdentityDocument({ profile: { ...profile, routingNonce: identityTxn.toNonce }, installId, deployedAt: identityTxn.startedAt });
    // Each write couples its progress row with an identity step and readback evidence.
    for (const [operation, step, txnStep, evidence, args] of [
      ["writeIdentity", "identity", "identity", "identity read-back matched transaction", { identity }],
      ["writeMarker", "secure-marker", "secureMarker", "marker atomically written and read back", {}],
    ]) {
      progress(step, "start");
      const result = await run(operation, true, args);
      if (!result.ok) return fail(step, result.message, result.reason, txnStep);
      await recordStep(txnStep, "done", evidence);
      progress(step, "ok");
    }
    progress("hook-files", "start");
    const localFiles = HOOK_FILES.map((name) => path.join(hooksDir, name));
    const upload = await spawnAndWait(spawn, "scp", buildScpArgs(profile).concat([...localFiles, buildScpRemoteTarget(profile.host, toRemoteSftpPath(stagingNative))]), {
      profile,
      timeoutMs: 120000, runtime, role: "hook-files-upload", mutation: true,
    });
    if (upload.code !== 0) return fail("hook-files", upload.stderr || "Hook staging upload failed", "hook_upload_failed", "hookFiles");
    const hashes = Object.fromEntries(HOOK_FILES.map((name, i) => [name, crypto.createHash("sha256").update(fs.readFileSync(localFiles[i])).digest("hex")]));
    const promoted = await run("promoteMany", true, { hashes });
    if (!promoted.ok) return fail("hook-files", promoted.message, promoted.reason, "hookFiles");
    await recordStep("hookFiles", "done", "uploaded hook hashes matched local files");
    progress("hook-files", "ok");
    let dshAssetsReady = false;
    if (dshApplicable) {
      progress("dsh-files", "start");
      const dshUpload = await uploadDshAssets({ run, spawn, runtime, profile, layout, hooksDir, leaseId });
      if (!dshUpload.ok) return fail("dsh-files", dshUpload.message, dshUpload.reason);
      dshAssetsReady = true;
      progress("dsh-files", "ok");
    }
    if (profile.hostPrefix) {
      const prefix = await run("writeHostPrefix", true, { text: profile.hostPrefix });
      if (!prefix.ok) return fail("host-prefix", prefix.message, prefix.reason);
    }
    const env = windowsInstallerEnv(layout, profile.remotePermissionTransport);
    let codexHooksInstalled = false;
    for (const [txnStep, progressStep, script, present] of [
      ["installClaude", "install-claude", "install.js", presence.claudePresent],
      ["installCodex", "install-codex", "codex-install.js", presence.codexPresent],
      ["installCopilot", "install-copilot", "copilot-install.js", presence.copilotPresent],
    ]) {
      progress(progressStep, "start");
      if (!present) {
        await recordStep(txnStep, "not-applicable", `${script} target root absent before deploy`);
      } else {
        const installed = await run("runInstaller", true, { script, argv: ["--remote"], env, verify: txnStep, timeoutMs: 60000 });
        if (!installed.ok || installed.detail.verified !== true) return fail(progressStep, installed.message, installed.reason === "windows_operation_failed" ? "installer_verification_failed" : installed.reason, txnStep);
        await recordStep(txnStep, "done", `${script} settings readback verified secure managed command shape`);
        if (txnStep === "installCodex") codexHooksInstalled = true;
      }
      progress(progressStep, "ok", present ? null : "not applicable", txnStep === "installClaude" ? "remoteSshWindowsQuotaUnsupported" : null);
    }
    if (!presence.claudePresent) {
      await recordStep("claudePermission", "not-applicable", "Claude config root absent before deploy; native approval remains");
    } else {
      const permission = await run("readClaudePermission", false);
      if (!permission.ok || !["native", "managed"].includes(permission.detail.mode)) return fail("claude-permission", permission.message, permission.reason, "claudePermission");
      const native = permission.detail.mode === "native";
      await recordStep("claudePermission", native ? "not-applicable" : "done", native
        ? "no managed PermissionRequest; Claude native approval retained" : "managed PermissionRequest URL contains transaction nonce");
    }
    await recordStep("codexMonitor", "not-applicable", "Codex monitor is not supported on Windows remote hosts");
    let dshBridgeInstalled = false;
    let dshRestartRequired = false;
    if (dshAssetsReady) {
      progress("install-dsh", "start");
      const install = await runDshInstaller({
        run, layout, profile, installId, clawdVersion: localClawdVersion(deps),
        mode: "install", allowLocalMigration: dshAllowMigration,
        dshHome: dshState.dshHome || dshDefaultHome(layout),
      });
      if (!install.ok) return fail("install-dsh", install.message, install.reason);
      const readback = await runDshInstaller({
        run, layout, profile, installId, clawdVersion: localClawdVersion(deps),
        mode: "inspect", allowLocalMigration: false,
        dshHome: dshState.dshHome || dshDefaultHome(layout),
      });
      const desktop = readback.ok ? readback.envelope.desktop : null;
      if (!readback.ok
        || !desktop
        || desktop.kind !== "ours"
        || desktop.withinDeployment !== true
        || desktop.hashMatches !== true
        || desktop.manifestDeploymentMatches !== true
        || readback.envelope.phase !== "installed"
        || desktop.incomplete === true
        || desktop.residuePresent === true) {
        return fail("install-dsh", "The DeepSeek Harness desktop bridge did not verify as this deployment.", "dsh_readback_failed");
      }
      dshBridgeInstalled = true;
      dshRestartRequired = install.envelope.restartRequired === true;
      progress("install-dsh", "ok");
    }
    progress("install-hermes", "ok", "not applicable", "remoteSshWindowsHermesSkipped");
    return {
      ok: true, secure: true, leaseId, layout, remoteNode, transactionReady: true,
      codexHooksInstalled, isolation: null, hermes: null,
      dshBridgeInstalled, dshRestartRequired,
      ...(dshDiscoveryIncomplete ? {
        dshDiscoveryWarning: {
          reason: "dsh_discovery_incomplete",
          hint: "remoteSshWarnDshDiscoveryIncomplete",
          message: "DeepSeek Harness discovery was incomplete because the Windows registry could not be read; deployment continued without DSH integration.",
        },
      } : {}),
    };
  }, progress);
}

// Revalidate historical Windows targets before acquiring a mutation lease.
// POSIX deliberately retains its existing SSH command count and ordering.
async function withWindowsRemoteLease({ profile, runtime, deps = {}, operation, requireIdentity = true }) {
  const spawn = deps.spawn || childProcess.spawn;
  const discovered = await discoverWindowsRemoteNode({ profile, spawn, buildSshArgs, runtime, runFrame: deps.runRemoteNodeFrame });
  if (!discovered.ok) return { ...discovered, skipped: true };
  if (typeof discovered.homedir !== "string" || path.win32.normalize(discovered.homedir).toLowerCase() !== String(profile.remoteHome).toLowerCase()) {
    return { ok: false, skipped: true, reason: "platform_changed" };
  }
  let layout;
  try {
    layout = resolveRemoteRuntimeLayout({ runtimeMode: profile.runtimeMode, runtimeKey: profile.runtimeKey, remoteHome: profile.remoteHome });
  } catch (err) { return { ok: false, skipped: true, reason: "layout_invalid", stderr: err.message }; }
  if (layout.platform !== "win32" || layout.runtimeMode === "profile-isolated") return { ok: false, skipped: true, reason: "windows_profile_isolated_unsupported" };
  const leaseId = (deps.randomBytes || crypto.randomBytes)(16).toString("hex");
  const context = windowsDeployContext({ profile, installId: profile.installId, layout, execPath: discovered.nodeBin, leaseId, spawn, runtime, transportWait: deps.transportWait, now: deps.now });
  const run = createWindowsOperationRunner(context);
  // Missing identity must stop cleanup before even creating a deployment lock.
  // Recheck under the lease below so this read never authorizes a later write.
  if (requireIdentity) {
    const read = await run("readIdentity", false);
    if (!read.ok || !read.detail.identity) return { ok: false, skipped: true, reason: read.ok ? "ownership_identity_missing" : read.reason, stderr: read.message };
  }
  const lock = await acquireWindowsDeployLock(context);
  if (!lock.ok) return { ok: false, skipped: true, reason: lock.reason, stderr: lock.message };
  return settleWindowsDeployLease(context, async () => {
    if (requireIdentity) {
      const preflight = await run("preflight", false);
      if (!preflight.ok) return { ok: false, skipped: true, reason: preflight.reason, stderr: preflight.message };
      const read = await run("readIdentity", false);
      if (!read.ok || !read.detail.identity) return { ok: false, skipped: true, reason: read.ok ? "ownership_identity_missing" : read.reason, stderr: read.message };
      return operation({ spawn, layout, remoteNode: discovered.nodeBin, leaseId, runWindows: run, identity: read.detail.identity });
    }
    return operation({ layout, runWindows: run });
  });
}

async function secureDeploy({
  profile,
  installId,
  identityTxn,
  platformSnapshot,
  legacyMigrationConfirmed = false,
  runtime,
  deps = {},
}) {
  if (!profile || !profile.id) throw new Error("deploy: profile.id required");
  if (!runtime || typeof runtime.emit !== "function") throw new Error("deploy: runtime emitter required");
  if (!INSTALL_ID_RE.test(installId || "")) throw new Error("deploy: valid installId required");
  if (!identityTxn || !/^[a-f0-9]{32}$/.test(identityTxn.toNonce || "")) {
    throw new Error("deploy: active identity transaction required");
  }
  const spawn = deps.spawn || childProcess.spawn;
  const hooksDir = deps.hooksDir || resolveHooksDir({ isPackaged: deps.isPackaged });
  const detectShellFn = deps.detectRemoteShell || detectRemoteShell;
  const randomBytes = deps.randomBytes || crypto.randomBytes;
  const onStep = typeof deps.onIdentityStep === "function"
    ? deps.onIdentityStep
    : async () => {};
  const leaseId = randomBytes(16).toString("hex");
  if (!LEASE_ID_RE.test(leaseId)) throw new Error("deploy: invalid lease id source");
  let layout = null;
  let remoteNode = null;
  let lockHeld = false;

  function progress(step, status, message, hint, helpHint) {
    runtime.emit("progress", {
      profileId: profile.id,
      step,
      status,
      message: message ? redactTransportDiagnostic(message, profile) : null,
      hint: hint || null,
      ...(helpHint ? { helpHint } : {}),
    });
  }
  async function recordStep(name, status, evidence) {
    await onStep(name, { status, ...(evidence ? { evidence } : {}) });
  }
  async function fail(step, message, reason = null, identityStep = null, hint = null, stderr = message, exitCode = null) {
    if ((platformSnapshot ? platformSnapshot.remotePlatform : profile.remotePlatform) === "win32") {
      hint = hint || windowsFailureHint(reason);
    }
    const helpHint = !hint && shouldSuggestGatewayMode(profile, step, stderr, exitCode)
      ? "remoteSshGatewayHelp" : null;
    const safeMessage = redactTransportDiagnostic(message, profile);
    progress(step, "fail", safeMessage, hint, helpHint);
    if (identityStep) {
      try { await recordStep(identityStep, "failed", String(safeMessage || "failed").slice(0, 500)); } catch {}
    }
    return { ok: false, step, message: safeMessage, reason, ...(hint ? { hint } : {}), ...(helpHint ? { helpHint } : {}) };
  }

  const verification = verifyLocalHookFiles({ hooksDir });
  if (!verification.ok) return fail(verification.step, verification.message, verification.reason);
  progress("verify", "ok");

  progress("remote-shell", "start");
  const shell = platformSnapshot
    ? platformSnapshot.shell
    : await detectShellFn({ profile, spawn, buildSshArgs, runtime });
  if (platformSnapshot && platformSnapshot.remotePlatform === "win32") {
    progress("remote-shell", "ok", "Windows", "remoteSshWindowsPlatform");
    return secureWindowsDeploy({ profile, installId, identityTxn, platformSnapshot, legacyMigrationConfirmed,
      runtime, spawn, hooksDir, leaseId, deps, progress, recordStep, fail });
  }
  if (!platformSnapshot && (profile.remotePlatform === "win32" || (shell && shell.shell === "windows-cmd"))) {
    return fail("remote-shell", "Probe the remote platform before deploying to Windows.", "windows_platform_snapshot_required");
  }
  progress("remote-shell", "ok", shell && shell.os);

  progress("layout", "start");
  const homeResult = await resolveRemoteHome({
    profile: platformSnapshot ? { ...profile, remotePlatform: platformSnapshot.remotePlatform } : profile,
    spawn, runtime,
  });
  if (!homeResult.ok) return fail("layout", homeResult.message, "remote_home_invalid");
  layout = homeResult.layout;
  assertPosixRemoteLayout(layout);
  if (layout.runtimeKey !== identityTxn.runtimeKey
    || layout.layoutVersion !== identityTxn.layoutVersion) {
    return fail("layout", "Identity transaction belongs to another remote runtime layout", "layout_drift");
  }
  progress("layout", "ok", layout.runtimeKey);

  progress("check-node", "start");
  const resolved = (platformSnapshot && platformSnapshot.remoteNode) || await resolveRemoteNodeBin({
    profile: platformSnapshot ? { ...profile, remotePlatform: platformSnapshot.remotePlatform } : profile,
    spawn,
    buildSshArgs,
    runtime,
    verifyCache: true,
  });
  if (!resolved.ok) {
    return fail("check-node", resolved.message || "Remote Node.js not found", null, null,
      resolved.hint || null, resolved.stderr || resolved.message, resolved.code);
  }
  remoteNode = resolved.nodeBin;
  const remoteNodeInfo = {
    nodeBin: resolved.nodeBin,
    version: resolved.version || null,
    source: resolved.source || null,
  };
  progress("check-node", "ok", resolved.version || null);

  // Direct callers that do not go through IPC have no trusted platform snapshot.
  if (!platformSnapshot && (!shell || !/^(Linux|Darwin|FreeBSD|OpenBSD|NetBSD|SunOS|AIX)$/i.test(shell.os))) {
    const checked = await spawnAndWait(spawn, "ssh", buildSshArgs(profile).concat([
      buildRemoteNodeEvalCommand(remoteNode, "console.log(process.platform)"),
    ]), { profile, runtime });
    if (checked.code !== 0 || !String(checked.stdout || "").trim()) {
      return fail("check-node", "Remote Node platform could not be verified.");
    }
    if (String(checked.stdout).trim() === "win32") {
      return fail("remote-shell", "Probe the remote platform before deploying to Windows.", "windows_platform_snapshot_required");
    }
  }

  progress("lock", "start");
  const lock = await acquireDeployLock({
    profile,
    layout,
    installId,
    leaseId,
    spawn,
    runtime,
    now: deps.now,
  });
  if (!lock.ok) return fail("lock", lock.message, lock.reason);
  lockHeld = true;
  progress("lock", "ok");

  let operationResult = null;
  let primaryError = null;
  try {
    operationResult = await (async () => {
    progress("preflight", "start");
    const preflight = await runOwnershipPreflight({
      profile,
      layout,
      installId,
      remoteNode,
      spawn,
      runtime,
    });
    if (!preflight.ok) return fail("preflight", preflight.message, preflight.reason);
    const componentPresence = preflight.detail;
    if (componentPresence.identity !== true
      && (componentPresence.legacyTraces > 0
        || componentPresence.legacyConfigTraces > 0)
      && legacyMigrationConfirmed !== true) {
      return fail(
        "preflight",
        "This remote runtime contains a legacy Clawd deployment with no verifiable owner. Confirm migration before changing it.",
        "legacy_deployment_confirmation_required",
      );
    }
    progress("preflight", "ok");

    if (layout.runtimeMode === "account-default" && componentPresence.legacyMonitorPresent === true) {
      progress("legacy-monitor", "start");
      const legacyMonitor = await cleanupLegacyMonitor({
        profile,
        layout,
        leaseId,
        remoteNode,
        spawn,
        runtime,
      });
      if (!legacyMonitor.ok) {
        return fail(
          "legacy-monitor",
          legacyMonitor.stderr || "The verified legacy Codex monitor could not be stopped",
          "legacy_monitor_cleanup_failed",
        );
      }
      progress("legacy-monitor", "ok", legacyMonitor.status);
    }

    let isolatedCapabilities = null;
    if (layout.runtimeMode === "profile-isolated") {
      const cliProbe = await probeRemoteCliCapabilities({
        profile,
        layout,
        remoteNode,
        spawn,
        runtime,
        minimums: deps.isolatedCliMinimums || ISOLATED_CLI_MINIMUMS,
      });
      if (!cliProbe.ok) return fail("cli-probe", cliProbe.stderr || "Remote CLI capability probe failed", cliProbe.reason);
      isolatedCapabilities = cliProbe.capabilities;
      componentPresence.claudePresent = isolatedCapabilities.claude.present;
      componentPresence.codexPresent = isolatedCapabilities.codex.present;
      componentPresence.copilotPresent = isolatedCapabilities.copilot.present;
    }

    const mkdirs = [
      layout.claudeHooksDir,
      layout.codexHome,
      layout.copilotHome,
      layout.clawdStateDir,
      ...(layout.binDir ? [layout.binDir] : []),
      ...(layout.wrapperEvidenceDir ? [layout.wrapperEvidenceDir] : []),
      path.posix.join(layout.deployStagingDir, leaseId),
    ];
    const mkdirCommand = fencedCommand(
      layout,
      leaseId,
      remoteNode,
      `umask 077 && mkdir -p ${mkdirs.map(quoteForPosixShellArg).join(" ")} && chmod 700 ${mkdirs.map(quoteForPosixShellArg).join(" ")}`,
    );
    const mkdirResult = await spawnAndWait(
      spawn,
      "ssh",
      buildSshArgs(profile).concat([mkdirCommand]),
      { profile, runtime, role: "layout-create", mutation: true },
    );
    if (mkdirResult.code !== 0) return fail("mkdir", mkdirResult.stderr || "Remote layout creation failed");

    const targetProfile = { ...profile, routingNonce: identityTxn.toNonce };
    const identityDocument = buildRemoteIdentityDocument({
      profile: targetProfile,
      installId,
      deployedAt: identityTxn.startedAt,
    });
    progress("identity", "start");
    const identityTmp = `${layout.identityFile}.tmp-${leaseId}`;
    const identityCommand = fencedCommand(
      layout,
      leaseId,
      remoteNode,
      `umask 077 && cat > ${quoteForPosixShellArg(identityTmp)} && chmod 600 ${quoteForPosixShellArg(identityTmp)} && mv -f ${quoteForPosixShellArg(identityTmp)} ${quoteForPosixShellArg(layout.identityFile)}`,
    );
    const identityWrite = await spawnAndWait(
      spawn,
      "ssh",
      buildSshArgs(profile).concat([identityCommand]),
      { profile, stdin: compactJson(identityDocument), runtime, role: "identity-write", mutation: true },
    );
    if (identityWrite.code !== 0) {
      return fail("identity", identityWrite.stderr || "Identity write failed", null, "identity");
    }
    const identityVerifyScript = [
      "const fs=require('fs');",
      `const a=JSON.parse(fs.readFileSync(${JSON.stringify(layout.identityFile)},'utf8'));`,
      "const b=JSON.parse(fs.readFileSync(0,'utf8'));",
      "for(const k of Object.keys(b))if(a[k]!==b[k])process.exit(1);",
    ].join("");
    const identityVerify = await spawnAndWait(
      spawn,
      "ssh",
      buildSshArgs(profile).concat([
        fencedCommand(layout, leaseId, remoteNode, buildRemoteNodeEvalCommand(remoteNode, identityVerifyScript)),
      ]),
      { profile, stdin: compactJson(identityDocument), runtime },
    );
    if (identityVerify.code !== 0) return fail("identity", "Identity read-back verification failed", null, "identity");
    await recordStep("identity", "done", "identity read-back matched transaction");
    progress("identity", "ok");

    progress("secure-marker", "start");
    const markerTmp = `${layout.secureMarkerFile}.tmp-${leaseId}`;
    const markerCommand = fencedCommand(
      layout,
      leaseId,
      remoteNode,
      `umask 077 && cat > ${quoteForPosixShellArg(markerTmp)} && chmod 600 ${quoteForPosixShellArg(markerTmp)} && mv -f ${quoteForPosixShellArg(markerTmp)} ${quoteForPosixShellArg(layout.secureMarkerFile)} && test "$(cat ${quoteForPosixShellArg(layout.secureMarkerFile)})" = "clawd-ssh-secure-v1"`,
    );
    const markerWrite = await spawnAndWait(
      spawn,
      "ssh",
      buildSshArgs(profile).concat([markerCommand]),
      { profile, stdin: "clawd-ssh-secure-v1", runtime, role: "secure-marker-write", mutation: true },
    );
    if (markerWrite.code !== 0) return fail("secure-marker", markerWrite.stderr || "Secure marker write failed", null, "secureMarker");
    await recordStep("secureMarker", "done", "marker atomically written and read back");
    progress("secure-marker", "ok");

    progress("hook-files", "start");
    const stagingDir = path.posix.join(layout.deployStagingDir, leaseId);
    const localFiles = HOOK_FILES.map((name) => path.join(hooksDir, name));
    const remoteTarget = buildScpRemoteTarget(profile.host, stagingDir);
    const scp = await spawnAndWait(
      spawn,
      "scp",
      buildScpArgs(profile).concat([...localFiles, remoteTarget]),
      { profile, timeoutMs: 120000, runtime, role: "hook-files-upload", mutation: true },
    );
    if (scp.code !== 0) return fail("hook-files", scp.stderr || "Hook staging upload failed", null, "hookFiles");
    const promotion = HOOK_FILES
      .map((name) => `mv -f ${quoteForPosixShellArg(path.posix.join(stagingDir, name))} ${quoteForPosixShellArg(path.posix.join(layout.claudeHooksDir, name))}`)
      .join(" && ");
    const promote = await spawnAndWait(
      spawn,
      "ssh",
      buildSshArgs(profile).concat([
        fencedCommand(layout, leaseId, remoteNode, `${promotion} && rmdir ${quoteForPosixShellArg(stagingDir)}`),
      ]),
      { profile, runtime, role: "hook-files-promote", mutation: true },
    );
    if (promote.code !== 0) return fail("hook-files", promote.stderr || "Hook promotion lost its deployment lease", null, "hookFiles");
    const expectedHashes = Object.fromEntries(HOOK_FILES.map((name) => [
      name,
      crypto.createHash("sha256").update(fs.readFileSync(path.join(hooksDir, name))).digest("hex"),
    ]));
    const hashScript = [
      "const fs=require('fs'),c=require('crypto'),p=require('path');",
      `const d=${JSON.stringify(layout.claudeHooksDir)},e=${JSON.stringify(expectedHashes)};`,
      "for(const [n,h] of Object.entries(e)){const a=c.createHash('sha256').update(fs.readFileSync(p.join(d,n))).digest('hex');if(a!==h)process.exit(1)}",
    ].join("");
    const hashVerify = await spawnAndWait(
      spawn,
      "ssh",
      buildSshArgs(profile).concat([
        fencedCommand(layout, leaseId, remoteNode, buildRemoteNodeEvalCommand(remoteNode, hashScript)),
      ]),
      { profile, runtime },
    );
    if (hashVerify.code !== 0) return fail("hook-files", "Remote hook manifest hash verification failed", null, "hookFiles");
    await recordStep("hookFiles", "done", `sha256 verified ${HOOK_FILES.length} files`);
    progress("hook-files", "ok");

    if (isolatedCapabilities) {
      progress("isolated-wrappers", "start");
      const wrappers = await writeIsolatedWrappers({
        profile,
        layout,
        capabilities: isolatedCapabilities,
        leaseId,
        remoteNode,
        spawn,
        runtime,
      });
      if (!wrappers.ok) return fail("isolated-wrappers", wrappers.stderr || "Isolated wrapper generation failed");
      progress("isolated-wrappers", "ok");
    }

    if (profile.hostPrefix) {
      const hpTmp = `${layout.hostPrefixFile}.tmp-${leaseId}`;
      const hpCommand = fencedCommand(
        layout,
        leaseId,
        remoteNode,
        `umask 077 && cat > ${quoteForPosixShellArg(hpTmp)} && chmod 600 ${quoteForPosixShellArg(hpTmp)} && mv -f ${quoteForPosixShellArg(hpTmp)} ${quoteForPosixShellArg(layout.hostPrefixFile)}`,
      );
      const hp = await spawnAndWait(
        spawn,
        "ssh",
        buildSshArgs(profile).concat([hpCommand]),
        { profile, stdin: profile.hostPrefix, runtime, role: "host-prefix-write", mutation: true },
      );
      if (hp.code !== 0) return fail("host-prefix", hp.stderr || "Host prefix write failed");
    }

    const envPrefix = buildRemoteInstallerEnv(layout, profile.remotePermissionTransport);
    const installers = [
      ["installClaude", "install-claude", "install.js", profile.chainStatusline ? ["--remote", "--chain-existing"] : ["--remote"], componentPresence.claudePresent],
      ["installCodex", "install-codex", "codex-install.js", ["--remote"], componentPresence.codexPresent],
      ["installCopilot", "install-copilot", "copilot-install.js", ["--remote"], componentPresence.copilotPresent],
    ];
    for (const [txnStep, progressStep, script, argv, present] of installers) {
      progress(progressStep, "start");
      if (!present) {
        await recordStep(txnStep, "not-applicable", `${script} target root absent before deploy`);
        progress(progressStep, "ok", "not applicable");
        continue;
      }
      const nodeCommand = buildRemoteHookNodeCommand(remoteNode, script, argv, {
        hooksDir: layout.claudeHooksDir,
      });
      const verifyCommand = buildInstallerVerificationCommand(txnStep, layout, remoteNode);
      const result = await spawnAndWait(
        spawn,
        "ssh",
        buildSshArgs(profile).concat([
          fencedCommand(
            layout,
            leaseId,
            remoteNode,
            `${envPrefix} ${nodeCommand} && ${verifyCommand}`,
          ),
        ]),
        { profile, timeoutMs: 60000, runtime, role: `installer-${txnStep}`, mutation: true },
      );
      if (result.code !== 0) {
        return fail(progressStep, summarizeStderr(result.stderr) || "Remote installer failed", null, txnStep);
      }
      await recordStep(
        txnStep,
        "done",
        `${script} settings readback verified secure managed command shape`,
      );
      progress(progressStep, "ok");
    }

    if (!componentPresence.claudePresent) {
      await recordStep(
        "claudePermission",
        "not-applicable",
        "Claude config root absent before deploy; native approval remains",
      );
    } else {
      const permissionVerifyScript = buildClaudePermissionVerifyScript(layout);
      const permissionVerify = await spawnAndWait(
      spawn,
      "ssh",
      buildSshArgs(profile).concat([
        fencedCommand(layout, leaseId, remoteNode, buildRemoteNodeEvalCommand(remoteNode, permissionVerifyScript)),
      ]),
      { profile, runtime },
    );
      if (permissionVerify.code !== 0) return fail("claude-permission", "Claude PermissionRequest shape verification failed", null, "claudePermission");
      const permissionMode = String(permissionVerify.stdout || "").trim().endsWith("native") ? "native" : "managed";
      await recordStep(
        "claudePermission",
        permissionMode === "native" ? "not-applicable" : "done",
        permissionMode === "native"
          ? "no managed PermissionRequest; Claude native approval retained"
          : "managed PermissionRequest URL contains transaction nonce",
      );
    }

    if (profile.autoStartCodexMonitor !== true || !componentPresence.codexPresent) {
      await recordStep(
        "codexMonitor",
        "not-applicable",
        profile.autoStartCodexMonitor !== true
          ? "profile monitor option disabled"
          : "Codex root absent before deploy",
      );
    } else {
      const monitorCommand = [
        secureMonitorStopCommand(layout),
        `nohup env ${envPrefix} ${buildRemoteHookNodeCommand(remoteNode, "codex-remote-monitor.js", [], { hooksDir: layout.claudeHooksDir })} >/dev/null 2>&1 &`,
        `printf '%s\\n' "$!" > ${quoteForPosixShellArg(layout.monitorPidFile)}`,
        buildMonitorVerificationCommand(layout, remoteNode),
      ].join("\n");
      const monitor = await spawnAndWait(
        spawn,
        "ssh",
        buildSshArgs(profile).concat([
          fencedCommand(layout, leaseId, remoteNode, monitorCommand),
        ]),
        { profile, runtime, role: "codex-monitor-restart", mutation: true },
      );
      if (monitor.code !== 0) return fail("codex-monitor", monitor.stderr || "Codex monitor verification failed", null, "codexMonitor");
      await recordStep(
        "codexMonitor",
        "done",
        "fresh layout-scoped monitor pid, liveness, and command path verified",
      );
    }

    let isolation = null;
    if (isolatedCapabilities) {
      const verified = await verifyIsolatedArtifacts({
        profile,
        layout,
        capabilities: isolatedCapabilities,
        leaseId,
        remoteNode,
        spawn,
        runtime,
      });
      if (!verified.ok) return fail("isolated-artifacts", "Isolated CLI artifact verification failed");
      isolation = {
        active: verified.active,
        runtimeRoot: layout.runtimeRoot,
        binDir: layout.binDir,
        capabilities: verified.capabilities,
      };
      progress(
        "isolated-artifacts",
        "ok",
        verified.active
          ? "Isolated CLI artifacts verified"
          : "Wrappers are prepared; run each applicable CLI through its wrapper, then Repair to verify activation",
      );
    }

    // ── CodeBuddy phase ──
    //
    // Runs after every identity-tracked component and before the Hermes phase,
    // which must remain the final remote mutation. Like Hermes it has no
    // identity transaction step: REMOTE_IDENTITY_STEP_NAMES and the persisted
    // transaction schema stay frozen, and a CodeBuddy failure simply leaves the
    // transaction uncommitted. The installer and its read-back run in one
    // fenced command, so a registration is never reported without the exact
    // command shape and the transaction nonce being read back from disk.
    let codebuddySummary = null;
    if (!resolveRemoteCodeBuddyHome(layout) || componentPresence.codebuddyPresent !== true) {
      progress("install-codebuddy", "ok", "not applicable");
    } else {
      progress("install-codebuddy", "start");
      const codebuddyInstall = await spawnAndWait(
        spawn,
        "ssh",
        buildSshArgs(profile).concat([
          fencedCommand(
            layout,
            leaseId,
            remoteNode,
            `${envPrefix} ${buildRemoteHookNodeCommand(remoteNode, "codebuddy-install.js", ["--remote"], {
              hooksDir: layout.claudeHooksDir,
            })} && ${buildRemoteNodeEvalCommand(remoteNode, buildCodeBuddyVerifyScript(layout, {
              nodeBin: remoteNode,
              permissionTransport: profile.remotePermissionTransport,
            }))}`,
          ),
        ]),
        { profile, timeoutMs: 60000, runtime, role: "installer-codebuddy", mutation: true },
      );
      if (codebuddyInstall.code !== 0) {
        return fail(
          "install-codebuddy",
          summarizeStderr(codebuddyInstall.stderr) || "CodeBuddy hook registration could not be verified",
          "codebuddy_install_failed",
        );
      }
      const lastLine = String(codebuddyInstall.stdout || "").trim().split(/\r?\n/).at(-1);
      const permission = lastLine === "native" ? "native" : "managed";
      codebuddySummary = { status: "ok", permission };
      progress("install-codebuddy", "ok", permission === "native" ? "native approval" : null);
    }

    // ── Hermes Agent phase ──
    //
    // Q4: this is the LAST remote mutation of the deploy. It sits after every
    // identity-tracked component — including the Codex monitor restart, which
    // is itself a mutating command — so that once the Hermes installer has
    // run, nothing else touches the remote host except this phase's own stage
    // cleanup and the lease release. Hermes has no identity transaction step:
    // REMOTE_IDENTITY_STEP_NAMES and the persisted transaction schema stay
    // frozen, and a Hermes failure simply leaves the transaction uncommitted.
    let hermesSummary = null;
    const remoteHermesHome = resolveRemoteHermesHome(layout);
    const hermesTargets = Array.isArray(componentPresence.hermesTargets)
      ? componentPresence.hermesTargets
      : [];
    if (componentPresence.hermesPresent !== true || !remoteHermesHome || hermesTargets.length === 0) {
      progress("install-hermes", "ok", "not applicable");
    } else {
      // Ownership gate first: a foreign or symlinked plugin directory fails
      // the deploy before a single byte is staged. Never overwrite, never
      // recursively delete.
      const hermesConflicts = hermesTargets.filter((target) =>
        target && (target.plugin === "foreign" || target.plugin === "symlink"));
      if (hermesConflicts.length) {
        return fail(
          "install-hermes",
          `Hermes plugin directory is not managed by Clawd: ${hermesConflicts.map((target) => target.home).join(", ")}`,
          "hermes_plugin_ownership_conflict",
        );
      }

      progress("hermes-files", "start");
      const hermesAssetPaths = HERMES_PLUGIN_ASSET_FILES
        .map((name) => path.join(hooksDir, HERMES_PLUGIN_DIR, name));
      const missingHermesAssets = hermesAssetPaths.filter((file) => !fs.existsSync(file));
      if (missingHermesAssets.length) {
        return fail("hermes-files", `Missing files: ${missingHermesAssets.join(", ")}`);
      }
      // Sibling of the flat hook stage (`<deployStagingDir>/<leaseId>`), never
      // nested inside it: the flat stage is rmdir'd during hook promotion, and
      // a nested Hermes directory would make that rmdir fail.
      const hermesStage = path.posix.join(layout.deployStagingDir, `${leaseId}-hermes`);
      const hermesStageArg = quoteForPosixShellArg(hermesStage);
      const hermesStageMkdir = await spawnAndWait(
        spawn,
        "ssh",
        buildSshArgs(profile).concat([
          fencedCommand(
            layout,
            leaseId,
            remoteNode,
            `umask 077 && mkdir -p ${hermesStageArg} && chmod 700 ${hermesStageArg}`,
          ),
        ]),
        { profile, runtime, role: "hermes-stage-create", mutation: true },
      );
      if (hermesStageMkdir.code !== 0) {
        return fail("hermes-files", hermesStageMkdir.stderr || "Hermes staging directory creation failed");
      }
      const hermesScp = await spawnAndWait(
        spawn,
        "scp",
        buildScpArgs(profile).concat([
          ...hermesAssetPaths,
          buildScpRemoteTarget(profile.host, hermesStage),
        ]),
        { profile, timeoutMs: 120000, runtime, role: "hermes-files-upload", mutation: true },
      );
      if (hermesScp.code !== 0) {
        return fail("hermes-files", hermesScp.stderr || "Hermes asset staging upload failed");
      }
      const hermesExpectedHashes = Object.fromEntries(HERMES_PLUGIN_ASSET_FILES.map((name, index) => [
        name,
        crypto.createHash("sha256").update(fs.readFileSync(hermesAssetPaths[index])).digest("hex"),
      ]));
      const hermesHashScript = [
        "const fs=require('fs'),c=require('crypto'),p=require('path');",
        `const d=${JSON.stringify(hermesStage)},e=${JSON.stringify(hermesExpectedHashes)};`,
        "for(const [n,h] of Object.entries(e)){const a=c.createHash('sha256').update(fs.readFileSync(p.join(d,n))).digest('hex');if(a!==h)process.exit(1)}",
      ].join("");
      const hermesHashVerify = await spawnAndWait(
        spawn,
        "ssh",
        buildSshArgs(profile).concat([
          fencedCommand(layout, leaseId, remoteNode, buildRemoteNodeEvalCommand(remoteNode, hermesHashScript)),
        ]),
        { profile, runtime },
      );
      if (hermesHashVerify.code !== 0) {
        return fail("hermes-files", "Hermes staged asset hash verification failed");
      }
      progress("hermes-files", "ok");

      progress("install-hermes", "start");
      const hermesArgs = [
        "--remote",
        "--json",
        "--source-dir",
        hermesStage,
        "--cli-timeout-ms",
        String(HERMES_CLI_TIMEOUT_MS),
        ...hermesTargets.flatMap((target) => ["--target-home", target.home]),
      ];
      const hermesRun = await spawnAndWait(
        spawn,
        "ssh",
        buildSshArgs(profile).concat([
          fencedCommand(
            layout,
            leaseId,
            remoteNode,
            `${envPrefix} ${buildRemoteHookNodeCommand(remoteNode, "hermes-install.js", hermesArgs, {
              hooksDir: layout.claudeHooksDir,
            })}`,
          ),
        ]),
        {
          profile,
          timeoutMs: hermesOuterTimeoutMs(hermesTargets.length),
          runtime,
          role: "installer-hermes",
          mutation: true,
        },
      );
      // Reaching this line means the installer returned a KNOWN result, so the
      // stage may be cleaned. An unknown transport result throws out of
      // spawnAndWait above instead: no cleanup mutation, no retry, the lock
      // stays quarantined and the staging evidence survives for recovery.
      // Exact files only — no recursive removal anywhere.
      const hermesParsed = parseHermesInstallerResult(hermesRun.stdout, "install");
      const hermesResult = hermesParsed.ok ? hermesParsed.result : null;
      const hermesResultTargets = hermesResult && Array.isArray(hermesResult.targets) ? hermesResult.targets : [];
      const hermesFailedTargets = hermesResultTargets.filter((target) =>
        target && (target.status === "error" || target.action === "failed"));
      let hermesFailure = null;
      if (!hermesParsed.ok) {
        hermesFailure = await fail("install-hermes", hermesParsed.error, "hermes_install_result_invalid");
      } else if (hermesRun.code !== 0 || hermesResult.status === "error" || hermesFailedTargets.length) {
        const perTarget = hermesFailedTargets
          .map((target) => `${target.home}: ${target.reason || target.message || target.status}`)
          .join("; ");
        hermesFailure = await fail("install-hermes", hermesResult.message || perTarget
          || summarizeStderr(hermesRun.stderr), "hermes_install_failed");
      }
      let hermesCleanup;
      try {
        hermesCleanup = await spawnAndWait(
          spawn,
          "ssh",
          buildSshArgs(profile).concat([
            fencedCommand(
              layout,
              leaseId,
              remoteNode,
              `rm -f ${HERMES_PLUGIN_ASSET_FILES
                .map((name) => quoteForPosixShellArg(path.posix.join(hermesStage, name)))
                .join(" ")} && rmdir ${hermesStageArg}`,
            ),
          ]),
          { profile, timeoutMs: 60000, runtime, role: "hermes-stage-cleanup", mutation: true },
        );
      } catch (err) {
        if (hermesFailure && requiresManualLockInspection(err)) {
          return { ...hermesFailure, recoveryCode: err.recoveryCode, recoveryError: err.message };
        }
        throw err;
      }
      const hermesCleanupWarning = hermesCleanup.code !== 0
        ? `staged assets could not be removed from ${hermesStage}`
        : null;

      // Q2: a per-target error is a hard deploy failure even when the
      // aggregate status would only be a warning. Default-home success plus a
      // named-profile failure is a failed Remote SSH deploy.
      if (hermesFailure) return hermesFailure;
      hermesSummary = {
        status: hermesResult.status,
        message: hermesResult.message || null,
        warning: hermesResult.warning || null,
        targets: hermesResultTargets,
        activeGatewayUnits: Array.isArray(hermesResult.activeGatewayUnits)
          ? hermesResult.activeGatewayUnits
          : null,
      };
      progress(
        "install-hermes",
        "ok",
        [summarizeHermesTargets(hermesResultTargets), hermesCleanupWarning].filter(Boolean).join("; "),
      );
    }

    return {
      ok: true,
      secure: true,
      leaseId,
      layout,
      remoteNode: remoteNodeInfo,
      transactionReady: true,
      codexHooksInstalled: componentPresence.codexPresent === true,
      isolation,
      hermes: hermesSummary,
      codebuddy: codebuddySummary,
    };
    })();
  } catch (err) {
    primaryError = err;
  }

  let releaseError = null;
  if (lockHeld && layout && remoteNode
    && !requiresManualLockInspection(primaryError) && !requiresManualLockInspection(operationResult)
    && managedTransportIsActive(runtime)) {
    try {
      const released = await releaseDeployLock({
        profile,
        layout,
        leaseId,
        remoteNode,
        spawn,
        runtime,
      });
      if (released.code !== 0) {
        releaseError = Object.assign(new Error("Remote deployment lock release requires manual inspection"), {
          code: "manual_lock_inspection_required",
          recoveryCode: "manual_lock_inspection_required",
        });
        progress("lock-release", "fail", `Lock release requires manual inspection at ${layout.deployLockDir}`);
      } else {
        progress("lock-release", "ok");
      }
    } catch (err) {
      releaseError = err;
      progress("lock-release", "fail", `Lock release requires manual inspection at ${layout.deployLockDir}`);
    }
  }

  if (releaseError) {
    const recoveryCode = releaseError.recoveryCode || "manual_lock_inspection_required";
    if (primaryError) {
      primaryError.recoveryCode = recoveryCode;
      primaryError.recoveryError = "Remote deployment lock release requires manual inspection";
      throw primaryError;
    }
    if (operationResult && operationResult.ok === false) {
      return {
        ...operationResult,
        recoveryCode,
        recoveryError: "Remote deployment lock release requires manual inspection",
      };
    }
    releaseError.recoveryCode = recoveryCode;
    throw releaseError;
  }
  if (primaryError) throw primaryError;
  return operationResult;
}

async function deploy(options) {
  if (!options || !INSTALL_ID_RE.test(options.installId || "") || !options.identityTxn) {
    return {
      ok: false,
      skipped: true,
      step: "identity",
      reason: "secure_identity_required",
      stderr: "A trusted installation binding and active identity transaction are required; no remote mutation was attempted.",
    };
  }
  return secureDeploy(options);
}

async function bootstrapIsolatedRuntime({
  profile,
  installId,
  runtimeKey,
  runtime = null,
  deps = {},
}) {
  if (profile && profile.remotePlatform === "win32") {
    return { ok: false, reason: "windows_profile_isolated_unsupported" };
  }
  if (!profile || !profile.id || !INSTALL_ID_RE.test(installId || "")) {
    return { ok: false, skipped: true, reason: "secure_identity_required" };
  }
  try {
    normalizeRemoteRuntimeIdentity({
      runtimeMode: "profile-isolated",
      runtimeKey,
    });
  } catch (err) {
    return { ok: false, reason: "layout_invalid", stderr: err && err.message };
  }
  const spawn = deps.spawn || childProcess.spawn;
  const accountProfile = {
    ...profile,
    runtimeMode: "account-default",
    runtimeKey: "account-default",
    layoutVersion: 1,
  };
  const homeResult = await resolveRemoteHome({ profile: accountProfile, spawn, runtime });
  if (!homeResult.ok) return { ok: false, reason: "remote_home_invalid", stderr: homeResult.message };
  const accountLayout = homeResult.layout;
  let isolatedLayout;
  try {
    isolatedLayout = resolveRemoteRuntimeLayout({
      runtimeMode: "profile-isolated",
      runtimeKey,
      remoteHome: accountLayout.remoteHome,
    });
  } catch (err) {
    return { ok: false, reason: "layout_invalid", stderr: err && err.message };
  }
  const resolved = await resolveRemoteNodeBin({
    profile: accountProfile,
    spawn,
    buildSshArgs,
    runtime,
    verifyCache: true,
  });
  if (!resolved.ok) return { ok: false, reason: "node_unavailable", stderr: resolved.message };
  const remoteNode = resolved.nodeBin;
  const leaseId = (deps.randomBytes || crypto.randomBytes)(16).toString("hex");
  const lock = await acquireDeployLock({
    profile: accountProfile,
    layout: accountLayout,
    installId,
    leaseId,
    spawn,
    runtime,
    now: deps.now,
  });
  if (!lock.ok) return { ok: false, skipped: true, reason: lock.reason, stderr: lock.message };
  let operationError = null;
  try {
    const dirs = [
      isolatedLayout.runtimeRoot,
      isolatedLayout.claudeConfigDir,
      isolatedLayout.codexHome,
      isolatedLayout.copilotHome,
      isolatedLayout.clawdStateDir,
      isolatedLayout.binDir,
      isolatedLayout.wrapperEvidenceDir,
    ];
    const bootstrapOwner = {
      version: 1,
      installId,
      profileId: profile.id,
      runtimeKey,
      layoutVersion: isolatedLayout.layoutVersion,
    };
    const bootstrapScript = [
      "const fs=require('fs'),p=require('path');",
      `const root=${JSON.stringify(isolatedLayout.runtimeRoot)};`,
      `const dirs=${JSON.stringify(dirs)};`,
      `const ownerPath=${JSON.stringify(isolatedLayout.bootstrapOwnerFile)};`,
      `const expected=${JSON.stringify(bootstrapOwner)};`,
      `const tmp=ownerPath+${JSON.stringify(`.tmp-${leaseId}`)};`,
      "function same(a,b){return a&&Object.keys(b).every(k=>a[k]===b[k])}",
      "if(fs.existsSync(root)){let current;try{current=JSON.parse(fs.readFileSync(ownerPath,'utf8'))}catch{process.exit(88)}if(!same(current,expected))process.exit(88)}",
      "else{for(const d of dirs)fs.mkdirSync(d,{recursive:true,mode:0o700});fs.writeFileSync(tmp,JSON.stringify(expected)+'\\n',{mode:0o600});fs.chmodSync(tmp,0o600);fs.renameSync(tmp,ownerPath)}",
      "for(const d of dirs)fs.chmodSync(d,0o700);",
      "fs.chmodSync(ownerPath,0o600);",
      "const actual=JSON.parse(fs.readFileSync(ownerPath,'utf8'));if(!same(actual,expected))process.exit(89);",
    ].join("");
    const command = buildRemoteNodeEvalCommand(remoteNode, bootstrapScript);
    const created = await spawnAndWait(
      spawn,
      "ssh",
      buildSshArgs(accountProfile).concat([
        fencedCommand(accountLayout, leaseId, remoteNode, command),
      ]),
      { profile: accountProfile, runtime, role: "isolated-runtime-bootstrap", mutation: true },
    );
    if (created.code !== 0) {
      return {
        ok: false,
        reason: created.code === 88 ? "isolated_root_exists" : "isolated_root_create_failed",
        stderr: created.stderr || (
          created.code === 88
            ? "The isolated runtime root exists without matching bootstrap ownership; no ownership was assumed."
            : "Could not create isolated runtime root"
        ),
      };
    }
    return {
      ok: true,
      layout: isolatedLayout,
      remoteNode: {
        nodeBin: resolved.nodeBin,
        version: resolved.version || null,
        source: resolved.source || null,
      },
    };
  } catch (err) {
    operationError = err;
    throw err;
  } finally {
    if (!requiresManualLockInspection(operationError) && managedTransportIsActive(runtime)) {
      await releaseDeployLock({
        profile: accountProfile,
        layout: accountLayout,
        leaseId,
        remoteNode,
        spawn,
        runtime,
      });
    }
  }
}

// ── Codex remote monitor PID management ──
//
// `~/.clawd-codex-monitor.pid` on the remote is a fixed marker holding the
// last-launched monitor PID. `startCodexMonitor` first kills any prior
// monitor (avoiding orphan accumulation per v7) then launches a fresh one
// and writes the new PID. `stopCodexMonitor` kills the PID and rms the file.

async function legacyStartCodexMonitor({ profile, runtime = null, deps = {} }) {
  const spawn = deps.spawn || childProcess.spawn;
  let remoteNode = deps.nodeBin;
  if (!remoteNode) {
    const resolved = await resolveRemoteNodeBin({
      profile,
      spawn,
      buildSshArgs,
      runtime,
      verifyCache: true,
    });
    if (!resolved.ok) {
      return { ok: false, stderr: resolved.message || "Remote Node.js not found" };
    }
    remoteNode = resolved.nodeBin;
  }
  // Pre-clean step: best-effort, never fatal. The trailing `; true` makes
  // the whole compound exit 0 even if no PID file exists or kill fails.
  const cleanCmd =
    "[ -f ~/.clawd-codex-monitor.pid ] && kill $(cat ~/.clawd-codex-monitor.pid) 2>/dev/null; " +
    "rm -f ~/.clawd-codex-monitor.pid; true";
  const cleanArgs = buildSshArgs(profile).concat([cleanCmd]);
  await spawnAndWait(spawn, "ssh", cleanArgs, { profile, runtime });

  // Launch new monitor in background and capture its PID.
  const startCmd =
    `nohup ${buildRemoteHookNodeCommand(remoteNode, "codex-remote-monitor.js", ["--port", profile.remoteForwardPort])} ` +
    "> /dev/null 2>&1 & echo $! > ~/.clawd-codex-monitor.pid";
  const startArgs = buildSshArgs(profile).concat([startCmd]);
  const r = await spawnAndWait(spawn, "ssh", startArgs, { profile, runtime });
  return { ok: r.code === 0, stderr: r.stderr };
}

async function legacyStopCodexMonitor({ profile, runtime = null, deps = {} }) {
  const spawn = deps.spawn || childProcess.spawn;
  const cmd =
    "[ -f ~/.clawd-codex-monitor.pid ] && kill $(cat ~/.clawd-codex-monitor.pid) 2>/dev/null; " +
    "rm -f ~/.clawd-codex-monitor.pid";
  const args = buildSshArgs(profile).concat([cmd]);
  const r = await spawnAndWait(spawn, "ssh", args, { profile, runtime });
  // best-effort — don't surface failures. Caller decides whether to log.
  return { ok: true, stderr: r.stderr };
}

// Full remote cleanup for profile deletion: unregister the Claude hooks and
// statusline (restoring a chained third-party statusline from its sidecar)
// plus the Codex hooks, so nothing on the remote keeps firing into a dead
// forward port after the profile is gone. Deliberately NOT run on mere
// disconnect: installed hooks are harmless while the tunnel is down (their
// POSTs die on an instant local connection refusal) and removing them would
// force a full redeploy on every reconnect. Best-effort by design — the
// host may already be unreachable at delete time.
async function legacyUninstallRemoteIntegrations({ profile, runtime = null, deps = {} }) {
  const spawn = deps.spawn || childProcess.spawn;
  let remoteNode = deps.nodeBin;
  if (!remoteNode) {
    const resolved = await resolveRemoteNodeBin({
      profile,
      spawn,
      buildSshArgs,
      runtime,
      verifyCache: true,
    });
    if (!resolved.ok) {
      return { ok: false, stderr: resolved.message || "Remote Node.js not found" };
    }
    remoteNode = resolved.nodeBin;
  }
  const claudeUninstall = buildRemoteHookNodeCommand(remoteNode, "uninstall.js", []);
  // Profiles deployed before uninstall.js joined the manifest still have
  // install.js. Fall back to its exported unregister functions so an app
  // upgrade can clean those remotes instead of silently stranding hooks.
  const legacyClaudeUninstall = buildRemoteNodeEvalCommand(remoteNode,
    'const i=require(process.env.HOME+"/.claude/hooks/install.js");'
    + 'i.unregisterHooks();'
    + 'if(typeof i.unregisterClaudeStatusline==="function")i.unregisterClaudeStatusline();');
  const claudeCleanupStep = `if [ -f "$HOME/.claude/hooks/uninstall.js" ]; then ${claudeUninstall}; else ${legacyClaudeUninstall}; fi`;
  const steps = [
    claudeCleanupStep,
    buildRemoteHookNodeCommand(remoteNode, "codex-install.js", ["--uninstall"]),
  ];
  let lastStderr = null;
  let ok = true;
  for (const cmd of steps) {
    const args = buildSshArgs(profile).concat([cmd]);
    const r = await spawnAndWait(spawn, "ssh", args, { profile, timeoutMs: 30000, runtime });
    if (r.code !== 0) {
      ok = false;
      lastStderr = r.stderr;
    }
  }
  return { ok, stderr: lastStderr };
}

function hasSecureRemoteOwnership(profile) {
  return !!profile
    && INSTALL_ID_RE.test(profile.installId || "")
    && isValidRemoteHome(profile.remoteHome, profile.remotePlatform || "posix")
    && typeof profile.runtimeKey === "string"
    && Number.isInteger(profile.layoutVersion);
}

async function withOwnedRemoteLease({ profile, runtime, deps = {}, operation }) {
  if (!hasSecureRemoteOwnership(profile)) {
    return {
      ok: false,
      skipped: true,
      reason: "ownership_unverified",
      stderr: "Remote ownership metadata is incomplete; no remote mutation was attempted.",
    };
  }
  if (profile.remotePlatform === "win32") {
    return withWindowsRemoteLease({ profile, runtime, deps, operation });
  }
  const spawn = deps.spawn || childProcess.spawn;
  let layout;
  try {
    layout = resolveRemoteRuntimeLayout({
      runtimeMode: profile.runtimeMode,
      runtimeKey: profile.runtimeKey,
      remoteHome: profile.remoteHome,
    });
  } catch (err) {
    return { ok: false, skipped: true, reason: "layout_invalid", stderr: err && err.message };
  }
  assertPosixRemoteLayout(layout);
  let remoteNode = deps.nodeBin;
  if (!remoteNode) {
    const resolved = await resolveRemoteNodeBin({
      profile,
      spawn,
      buildSshArgs,
      runtime,
      verifyCache: true,
    });
    if (!resolved.ok) return { ok: false, reason: "node_unavailable", stderr: resolved.message };
    remoteNode = resolved.nodeBin;
  }
  const leaseId = (deps.randomBytes || crypto.randomBytes)(16).toString("hex");
  const lock = await acquireDeployLock({
    profile,
    layout,
    installId: profile.installId,
    leaseId,
    spawn,
    runtime,
    now: deps.now,
  });
  if (!lock.ok) {
    return { ok: false, skipped: true, reason: lock.reason, stderr: lock.message };
  }
  let operationResult = null;
  let primaryError = null;
  try {
    const ownership = await runOwnershipPreflight({
      profile,
      layout,
      installId: profile.installId,
      remoteNode,
      spawn,
      runtime,
    });
    if (!ownership.ok || !ownership.detail || ownership.detail.identity !== true) {
      operationResult = {
        ok: false,
        skipped: true,
        reason: ownership.ok
          ? "ownership_identity_missing"
          : (ownership.reason || "ownership_conflict"),
        stderr: ownership.ok
          ? "Remote identity is missing; no cleanup or monitor mutation was attempted."
          : ownership.message,
      };
    } else {
      operationResult = await operation({ spawn, layout, remoteNode, leaseId });
    }
  } catch (err) {
    primaryError = err;
  }

  let releaseError = null;
  if (!requiresManualLockInspection(primaryError) && managedTransportIsActive(runtime)) {
    try {
      const released = await releaseDeployLock({
        profile,
        layout,
        leaseId,
        remoteNode,
        spawn,
        runtime,
      });
      if (released.code !== 0) {
        releaseError = Object.assign(new Error("Remote deployment lock release requires manual inspection"), {
          code: "manual_lock_inspection_required",
          recoveryCode: "manual_lock_inspection_required",
        });
      }
    } catch (err) {
      releaseError = err;
    }
  }

  if (releaseError) {
    const recoveryCode = releaseError.recoveryCode || "manual_lock_inspection_required";
    if (primaryError) {
      primaryError.recoveryCode = recoveryCode;
      primaryError.recoveryError = "Remote deployment lock release requires manual inspection";
      throw primaryError;
    }
    if (operationResult && operationResult.ok === false) {
      return {
        ...operationResult,
        recoveryCode,
        recoveryError: "Remote deployment lock release requires manual inspection",
      };
    }
    releaseError.recoveryCode = recoveryCode;
    throw releaseError;
  }
  if (primaryError) throw primaryError;
  return operationResult;
}

function secureMonitorStopCommand(layout) {
  assertPosixRemoteLayout(layout);
  const pidFile = quoteForPosixShellArg(layout.monitorPidFile);
  const marker = quoteForPosixShellArg(path.posix.join(layout.claudeHooksDir, "codex-remote-monitor.js"));
  return [
    `pidfile=${pidFile}`,
    "if [ -f \"$pidfile\" ]; then",
    "  pid=\"$(cat \"$pidfile\" 2>/dev/null || true)\"",
    "  case \"$pid\" in ''|*[!0-9]*) ;; *)",
    `    cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"; case "$cmd" in *${marker}*) kill "$pid" 2>/dev/null || true ;; esac`,
    "  ;; esac",
    "fi",
    "rm -f \"$pidfile\"",
  ].join("\n");
}

async function secureStartCodexMonitor({ profile, runtime = null, deps = {} }) {
  return withOwnedRemoteLease({
    profile,
    runtime,
    deps,
    operation: async ({ spawn, layout, remoteNode, leaseId }) => {
      const envPrefix = buildRemoteInstallerEnv(layout, profile.remotePermissionTransport);
      const stop = secureMonitorStopCommand(layout);
      const start = [
        stop,
        `nohup env ${envPrefix} ${buildRemoteHookNodeCommand(remoteNode, "codex-remote-monitor.js", [], { hooksDir: layout.claudeHooksDir })} >/dev/null 2>&1 &`,
        `printf '%s\\n' "$!" > ${quoteForPosixShellArg(layout.monitorPidFile)}`,
        buildMonitorVerificationCommand(layout, remoteNode),
      ].join("\n");
      const result = await spawnAndWait(
        spawn,
        "ssh",
        buildSshArgs(profile).concat([
          fencedCommand(layout, leaseId, remoteNode, start),
        ]),
        { profile, runtime, role: "codex-monitor-start", mutation: true },
      );
      return { ok: result.code === 0, stderr: result.stderr, layout };
    },
  });
}

async function secureStopCodexMonitor({ profile, runtime = null, deps = {} }) {
  return withOwnedRemoteLease({
    profile,
    runtime,
    deps,
    operation: async ({ spawn, layout, remoteNode, leaseId }) => {
      const result = await spawnAndWait(
        spawn,
        "ssh",
        buildSshArgs(profile).concat([
          fencedCommand(layout, leaseId, remoteNode, secureMonitorStopCommand(layout)),
        ]),
        { profile, runtime, role: "codex-monitor-stop", mutation: true },
      );
      return { ok: result.code === 0, stderr: result.stderr, layout };
    },
  });
}

async function secureUninstallRemoteIntegrations({
  profile,
  runtime = null,
  deps = {},
  preserveIdentity = false,
}) {
  return withOwnedRemoteLease({
    profile,
    runtime,
    deps,
    operation: async ({ spawn, layout, remoteNode, leaseId, runWindows, identity }) => {
      if (layout.platform === "win32") {
        const env = windowsInstallerEnv(layout, profile.remotePermissionTransport);
        const argv = ["--remote-uninstall-owned", "--hooks-dir", layout.claudeHooksDir, "--routing-nonce", identity.routingNonce];
        for (const script of ["install.js", "copilot-install.js"]) {
          const result = await runWindows("runInstaller", true, { script, argv, env });
          if (!result.ok) return { ok: false, reason: result.reason, stderr: result.message, layout };
        }
        const codex = await runWindows("uninstallCodexOwned", true);
        if (!codex.ok) {
          const reason = codex.reason || "windows_codex_cleanup_incomplete";
          return {
            ok: false, reason, stderr: codex.message, message: codex.message,
            hint: windowsFailureHint(reason), layout,
          };
        }
        const dshCleanup = await cleanupDshWindows({ runWindows, layout, installId: profile.installId });
        if (!dshCleanup.ok) {
          const reason = dshCleanup.reason || "windows_dsh_cleanup_incomplete";
          return {
            ok: false, reason, stderr: dshCleanup.message, message: dshCleanup.message,
            hint: windowsFailureHint(reason), layout,
          };
        }
        const files = [...HOOK_FILES.map((name) => path.win32.join(layout.claudeHooksDir, name)), layout.hostPrefixFile, layout.lastLogFile,
          ...(preserveIdentity ? [] : [layout.identityFile, layout.secureMarkerFile])];
        const removed = await runWindows("removeFiles", true, { files });
        return {
          ok: !!removed.ok,
          ...(removed.ok ? {} : { reason: removed.reason, stderr: removed.message }),
          ...(dshCleanup && dshCleanup.removed ? { dshBridgeRemoved: true } : {}),
          layout,
        };
      }
      const envPrefix = buildRemoteInstallerEnv(layout, profile.remotePermissionTransport);
      const optionalInstaller = (script, argv, whenAbsent = "") => {
        const scriptPath = path.posix.join(layout.claudeHooksDir, script);
        return `if [ -f ${quoteForPosixShellArg(scriptPath)} ]; then ${envPrefix} ${buildRemoteHookNodeCommand(remoteNode, script, argv, { hooksDir: layout.claudeHooksDir })};${whenAbsent ? ` else ${whenAbsent};` : ""} fi`;
      };
      const hermesCommand = resolveRemoteHermesHome(layout)
        ? optionalInstaller("hermes-install.js", ["--uninstall", "--remote", "--json"],
          `printf '%s\\n' ${quoteForPosixShellArg(HERMES_RESULT_SENTINEL + JSON.stringify({ schemaVersion: 1, operation: "uninstall", status: "ok", remote: true, targets: [], skipped: "installer-absent" }))}`)
        : null;
      let hermes = null;
      const commands = [
        secureMonitorStopCommand(layout),
        optionalInstaller("uninstall.js", []),
        optionalInstaller("codex-install.js", ["--uninstall"]),
        optionalInstaller("copilot-install.js", ["--uninstall"]),
        // Runs before the hook payload is removed, under the same lease and
        // fence. The installer discovers its own targets from HERMES_HOME
        // (exported by buildRemoteInstallerEnv) and removes exactly the
        // managed leaves — never a recursive delete.
        ...(hermesCommand ? [hermesCommand] : []),
        // Removes only the remote-form command hooks and nonce-carrying
        // permission URLs a Remote SSH deploy writes; a local CodeBuddy
        // integration on the same account is left alone. It must run while
        // codebuddy-install.js is still on disk, so before the rm -f below.
        ...(resolveRemoteCodeBuddyHome(layout)
          ? [optionalInstaller("codebuddy-install.js", ["--uninstall", "--remote"])]
          : []),
        `rm -f ${[
          layout.hostPrefixFile,
          layout.statuslineSidecarFile,
          layout.lastLogFile,
          ...HOOK_FILES.map((name) => path.posix.join(layout.claudeHooksDir, name)),
        ].map(quoteForPosixShellArg).join(" ")}`,
      ];
      if (!preserveIdentity) {
        commands.push(
          `rm -f ${quoteForPosixShellArg(layout.identityFile)}`,
          `rm -f ${quoteForPosixShellArg(layout.secureMarkerFile)}`,
        );
      }
      for (const command of commands) {
        const result = await spawnAndWait(
          spawn,
          "ssh",
          buildSshArgs(profile).concat([
            fencedCommand(layout, leaseId, remoteNode, command),
          ]),
          { profile, timeoutMs: 30000, runtime, role: "remote-cleanup", mutation: true },
        );
        if (command === hermesCommand) {
          const parsed = parseHermesInstallerResult(result.stdout, "uninstall");
          if (!parsed.ok || parsed.result.remote !== true || !Array.isArray(parsed.result.targets)
            || (parsed.result.targets.length === 0 && parsed.result.skipped !== "installer-absent")) {
            return { ok: false, reason: "hermes_cleanup_result_invalid", stderr: parsed.error || "Invalid remote Hermes cleanup targets", layout };
          }
          hermes = parsed.result;
          const residual = hermes.targets.filter((target) => !target
            || !["ok", "warning"].includes(target.status)
            || !(target.action === "removed" || (target.action === "skipped" && target.plugin === "absent")));
          if (result.code !== 0 || hermes.status === "error" || residual.length) {
            const details = residual.map((target) => target && `${target.home}: ${target.message || target.reason || "Plugin cleanup incomplete"}`);
            return {
              ok: false, reason: "hermes_cleanup_incomplete", layout, hermes,
              stderr: details.filter(Boolean).join("\n") || hermes.message || result.stderr || "Hermes cleanup incomplete",
            };
          }
        }
        if (result.code !== 0) {
          return { ok: false, stderr: result.stderr, reason: "cleanup_step_failed", layout };
        }
      }
      return { ok: true, layout, ...(hermes ? { hermes } : {}) };
    },
  });
}

async function finalizeRetiredRemoteLayout({
  profile,
  runtime = null,
  deps = {},
}) {
  if (!hasSecureRemoteOwnership(profile)) {
    return {
      ok: false,
      skipped: true,
      reason: "ownership_unverified",
      stderr: "Remote ownership metadata is incomplete; retirement could not be finalized.",
    };
  }
  if (profile.remotePlatform === "win32") {
    return withWindowsRemoteLease({ profile, runtime, deps, requireIdentity: false,
      operation: async ({ layout, runWindows }) => {
        const result = await runWindows("finalizeIdentity", true);
        return { ok: !!result.ok, ...(result.ok ? {} : { reason: result.reason, stderr: result.message }), layout };
      },
    });
  }
  const spawn = deps.spawn || childProcess.spawn;
  let layout;
  try {
    layout = resolveRemoteRuntimeLayout({
      runtimeMode: profile.runtimeMode,
      runtimeKey: profile.runtimeKey,
      remoteHome: profile.remoteHome,
    });
  } catch (err) {
    return { ok: false, reason: "layout_invalid", stderr: err && err.message };
  }
  assertPosixRemoteLayout(layout);
  let remoteNode = deps.nodeBin;
  if (!remoteNode) {
    const resolved = await resolveRemoteNodeBin({
      profile,
      spawn,
      buildSshArgs,
      runtime,
      verifyCache: true,
    });
    if (!resolved.ok) return { ok: false, reason: "node_unavailable", stderr: resolved.message };
    remoteNode = resolved.nodeBin;
  }
  const leaseId = (deps.randomBytes || crypto.randomBytes)(16).toString("hex");
  const lock = await acquireDeployLock({
    profile,
    layout,
    installId: profile.installId,
    leaseId,
    spawn,
    runtime,
    now: deps.now,
  });
  if (!lock.ok) return { ok: false, skipped: true, reason: lock.reason, stderr: lock.message };
  let operationError = null;
  try {
    const expected = {
      installId: profile.installId,
      profileId: profile.id,
      runtimeKey: layout.runtimeKey,
      layoutVersion: layout.layoutVersion,
    };
    const script = [
      "const fs=require('fs');",
      `const identityPath=${JSON.stringify(layout.identityFile)};`,
      `const markerPath=${JSON.stringify(layout.secureMarkerFile)};`,
      `const expected=${JSON.stringify(expected)};`,
      "let identity=null;try{identity=JSON.parse(fs.readFileSync(identityPath,'utf8'))}catch(e){if(!e||e.code!=='ENOENT')process.exit(82)}",
      "if(!identity){if(fs.existsSync(markerPath))process.exit(86);process.exit(0)}",
      "for(const k of Object.keys(expected))if(identity[k]!==expected[k])process.exit(83);",
      "fs.rmSync(identityPath,{force:true});fs.rmSync(markerPath,{force:true});",
      "if(fs.existsSync(identityPath)||fs.existsSync(markerPath))process.exit(87);",
    ].join("");
    const result = await spawnAndWait(
      spawn,
      "ssh",
      buildSshArgs(profile).concat([
        fencedCommand(layout, leaseId, remoteNode, buildRemoteNodeEvalCommand(remoteNode, script)),
      ]),
      { profile, runtime, role: "runtime-layout-retire", mutation: true },
    );
    if (result.code !== 0) {
      const reason = result.code === 83
        ? "ownership_conflict"
        : (result.code === 86 ? "retirement_marker_without_identity" : "retirement_finalize_failed");
      return {
        ok: false,
        reason,
        stderr: result.stderr || "Retired runtime ownership could not be finalized safely.",
        layout,
      };
    }
    return { ok: true, layout };
  } catch (err) {
    operationError = err;
    throw err;
  } finally {
    if (!requiresManualLockInspection(operationError) && managedTransportIsActive(runtime)) {
      await releaseDeployLock({
        profile,
        layout,
        leaseId,
        remoteNode,
        spawn,
        runtime,
      });
    }
  }
}

async function startCodexMonitor(options) {
  if (isWindowsRemoteTarget(options)) return { ok: true, skipped: true, reason: "not-applicable" };
  return secureStartCodexMonitor(options || {});
}

async function stopCodexMonitor(options) {
  if (isWindowsRemoteTarget(options)) return { ok: true, skipped: true, reason: "not-applicable" };
  return secureStopCodexMonitor(options || {});
}

function isWindowsRemoteTarget(options) {
  return !!options && (options.platformSnapshot
    ? options.platformSnapshot.remotePlatform === "win32"
    : options.profile && options.profile.remotePlatform === "win32");
}

async function uninstallRemoteIntegrations(options) {
  return secureUninstallRemoteIntegrations(options || {});
}

// ── Helpers ──

function formatExit(r) {
  if (r.signal) return `signal ${r.signal}`;
  return `code ${r.code == null ? "?" : r.code}`;
}

function summarizeStderr(text) {
  const t = redactTransportDiagnostic(text);
  if (!t) return null;
  return t.length > 200 ? t.slice(0, 200) + "..." : t;
}

module.exports = {
  HOOK_FILES,
  resolveHooksDir,
  verifyLocalHookFiles,
  deploy,
  startCodexMonitor,
  stopCodexMonitor,
  uninstallRemoteIntegrations,
  finalizeRetiredRemoteLayout,
  bootstrapIsolatedRuntime,
  __test: {
    runWindowsDeployOperation,
    spawnAndWait,
    legacyDeploy,
    legacyStartCodexMonitor,
    legacyStopCodexMonitor,
    legacyUninstallRemoteIntegrations,
    secureDeploy,
    secureStartCodexMonitor,
    secureStopCodexMonitor,
    secureUninstallRemoteIntegrations,
    acquireDeployLock,
    releaseDeployLock,
    buildOwnershipPreflightScript,
    buildClaudePermissionVerifyScript,
    buildCodeBuddyVerifyScript,
    buildHermesPreflightLines,
    resolveRemoteHermesHome,
    resolveRemoteCodeBuddyHome,
    hermesOuterTimeoutMs,
    summarizeHermesTargets,
    buildLegacyMonitorCleanupScript,
    buildInstallerVerificationCommand,
    buildMonitorVerificationCommand,
    buildScpRemoteTarget,
    probeRemoteCliCapabilities,
    buildIsolatedWrapper,
    buildWrapperEvidence,
    cleanupLegacyMonitor,
    runOwnershipPreflight,
    buildRemoteInstallerEnv,
    fencedCommand,
    hasSecureRemoteOwnership,
    secureMonitorStopCommand,
    resolveRemoteHome,
  },
};
