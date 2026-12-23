#!/usr/bin/env node
// Merge Clawd CodeBuddy hooks into ~/.codebuddy/settings.json (append-only, idempotent)
// CodeBuddy uses Claude Code-compatible hook format: { matcher, hooks: [{ type, command }] }
//
// `--remote` is the Remote SSH form, run on the remote host by the Settings
// deploy controller. CodeBuddy Code (CLI) and the agent that a CodeBuddy IDE
// Remote SSH window starts on that host both read the same remote
// ~/.codebuddy/settings.json, so one registration covers both. Remote command
// hooks carry --clawd-ssh-remote, which makes codebuddy-hook.js read the
// identity, secure marker and host prefix that sit next to it.

const fs = require("fs");
const path = require("path");
const os = require("os");
const {
  resolveNodeBin,
  CLAWD_AGENT_ID_HEADER,
  buildPermissionUrl,
  isManagedPermissionUrl,
  resolveInstallServerPort,
  readRemoteIdentity,
  PERMISSION_PATH,
} = require("./server-config");
const {
  readJsonFile,
  writeTextAtomicWithBackup,
  asarUnpackedPath,
  commandMatchesMarker,
  extractExistingNodeBin,
  removeMatchingCommandHooks,
  removeMatchingHttpHooks,
} = require("./json-utils");
const MARKER = "codebuddy-hook.js";
const DEFAULT_PARENT_DIR = path.join(os.homedir(), ".codebuddy");
const DEFAULT_CONFIG_PATH = path.join(DEFAULT_PARENT_DIR, "settings.json");
const CLAWD_PERMISSION_HOOK_NAME = "clawd-on-desk.permission.v1";
const REMOTE_HOOK_FLAG = "--clawd-ssh-remote";
// The exact command forms a Clawd installer writes: the local form
// "<node>" "<dir>/codebuddy-hook.js" and the Remote SSH form with the flag.
const CLAWD_HOOK_COMMAND_RE = new RegExp(`^"([^"]+)" "([^"]+)"( ${REMOTE_HOOK_FLAG})?$`);

// CodeBuddy supported hook events (as of v1.16+)
const CODEBUDDY_HOOK_EVENTS = [
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Stop",
  "Notification",
  "PreCompact",
];

function normalizeCustomPermissionUrl(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("permission URL must be a valid http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("permission URL must be a valid http(s) URL");
  }
  return trimmed;
}

function normalizePermissionTarget(value) {
  if (value === undefined) return { mode: "preserve" };
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("permissionTarget must be an object");
  }
  if (value.mode === "local" || value.mode === "preserve") return { mode: value.mode };
  if (value.mode === "custom") {
    const url = normalizeCustomPermissionUrl(value.url);
    if (!url) throw new Error("permissionTarget custom mode requires an http(s) URL");
    return { mode: "custom", url };
  }
  throw new Error("permissionTarget.mode must be local, custom, or preserve");
}

function normalizePreservedPermissionUrl(value) {
  try {
    return normalizeCustomPermissionUrl(value);
  } catch {
    // Preserve is a best-effort compatibility mode for config that already
    // exists on disk. A malformed marker-owned URL must not prevent the
    // command hooks from being installed; repair it to the local endpoint.
    return "";
  }
}

function isManagedPermissionHook(hook) {
  if (!hook || hook.type !== "http") return false;
  return hook.name === CLAWD_PERMISSION_HOOK_NAME || isManagedPermissionUrl(hook.url);
}

// CodeBuddy omits agent_id from HTTP PermissionRequest. Add the routing
// header only for Clawd endpoints; remove our own header when switching
// away, without touching headers configured for a custom endpoint.
function syncAgentHeader(hook, permissionUrl) {
  const managed = isManagedPermissionUrl(permissionUrl);
  if (!managed && !isManagedPermissionUrl(hook.url)) return false;
  const headers = hook.headers && typeof hook.headers === "object" && !Array.isArray(hook.headers)
    ? hook.headers : {};
  const lower = CLAWD_AGENT_ID_HEADER.toLowerCase();
  const keys = Object.keys(headers).filter(key => key.toLowerCase() === lower);
  if (managed && keys.length === 1 && headers[CLAWD_AGENT_ID_HEADER] === "codebuddy") return false;
  if (!managed && !keys.some(key => headers[key] === "codebuddy")) return false;
  const next = { ...headers };
  for (const key of keys) {
    if (managed || headers[key] === "codebuddy") delete next[key];
  }
  if (managed) next[CLAWD_AGENT_ID_HEADER] = "codebuddy";
  if (Object.keys(next).length) hook.headers = next;
  else delete hook.headers;
  return true;
}

// Flat hooks and groups without a matcher apply to all tools. Other matchers
// are opaque; combining patterns could grant a scoped endpoint more tools.
function managedPermissionGroups(entries) {
  const groups = new Map();
  if (!Array.isArray(entries)) return groups;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const scope = entry.matcher == null || entry.matcher === "*" ? "" : entry.matcher;
    for (const hook of Array.isArray(entry.hooks) ? entry.hooks : [entry]) {
      if (!isManagedPermissionHook(hook)) continue;
      if (!groups.has(scope)) groups.set(scope, []);
      groups.get(scope).push(hook);
    }
  }
  return groups;
}

function selectPermissionHook(hooks, target, port) {
  // A valid marked custom endpoint wins over a stale local copy in preserve
  // mode. Otherwise prefer the requested URL's own headers and timeout.
  if (target.mode === "preserve") {
    const custom = hooks.find(h => !isManagedPermissionUrl(h.url) && normalizePreservedPermissionUrl(h.url));
    if (custom) return custom;
  }
  const url = target.mode === "custom" ? target.url : buildPermissionUrl(port);
  return hooks.find(h => h.url === url) || hooks[0];
}

function resolvePermissionUrl(permissionTarget, existingHook, hookPort) {
  if (permissionTarget.mode === "custom") return permissionTarget.url;
  if (
    permissionTarget.mode === "preserve"
    && existingHook
    && existingHook.name === CLAWD_PERMISSION_HOOK_NAME
    && !isManagedPermissionUrl(existingHook.url)
  ) {
    return normalizePreservedPermissionUrl(existingHook.url) || buildPermissionUrl(hookPort);
  }
  return buildPermissionUrl(hookPort);
}

function parsePermissionTargetArgv(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const index = args.indexOf("--permission-url");
  if (index < 0) return { mode: "preserve" };
  const value = args[index + 1];
  if (typeof value !== "string" || !value.trim() || value.startsWith("--")) {
    throw new Error("--permission-url requires local, preserve, or an http(s) URL");
  }
  const trimmed = value.trim();
  if (trimmed === "local" || trimmed === "preserve") return { mode: trimmed };
  return { mode: "custom", url: normalizeCustomPermissionUrl(trimmed) };
}

function parseClawdHookCommand(command) {
  const match = typeof command === "string" ? CLAWD_HOOK_COMMAND_RE.exec(command) : null;
  if (!match || path.posix.basename(match[2]) !== MARKER) return null;
  return { nodeBin: match[1], hookScript: match[2], remote: !!match[3] };
}

// Compare script paths after resolving symlinks, so /home/u and a symlinked
// /data/home/u name the same deployed file.
function canonicalPath(value) {
  if (typeof value !== "string" || !path.posix.isAbsolute(value)) return null;
  try {
    return fs.realpathSync(value);
  } catch {}
  try {
    return path.posix.join(fs.realpathSync(path.posix.dirname(value)), path.posix.basename(value));
  } catch {
    return path.posix.normalize(value);
  }
}

// Remote ownership is the deployed script itself: a command belongs to this
// deployment only when it is one of Clawd's exact command forms and runs the
// codebuddy-hook.js in the deployed hooks directory. A command that merely
// mentions the script name, or runs a copy elsewhere, is left alone.
function runsHookScript(command, hookScript) {
  const parsed = parseClawdHookCommand(command);
  if (!parsed) return false;
  // Exact absolute paths already name the same invocation. Keep realpath for
  // aliases such as /home/u -> /data/home/u, without re-reading identical paths
  // for every event during an idempotent install or the deploy read-back.
  if (typeof hookScript === "string" && path.posix.isAbsolute(hookScript)
    && parsed.hookScript === hookScript) return true;
  const expected = canonicalPath(hookScript);
  return expected !== null && canonicalPath(parsed.hookScript) === expected;
}

// The permission hook of one deployment: a managed URL carrying exactly that
// deployment's routing nonce and remote port.
function isDeploymentPermissionHook(hook, identity) {
  if (!identity || !isManagedPermissionHook(hook) || !isManagedPermissionUrl(hook.url)) return false;
  let url;
  try {
    url = new URL(hook.url);
  } catch {
    return false;
  }
  const nonce = url.pathname === PERMISSION_PATH
    ? url.searchParams.get("nonce")
    : url.pathname.slice(PERMISSION_PATH.length + 1);
  return nonce === identity.routingNonce && Number(url.port) === identity.remotePort;
}

// Write through a symlinked settings.json (for example one kept in a dotfiles
// repository) instead of replacing the link with a regular file.
function resolveWritePath(settingsPath) {
  try {
    return fs.realpathSync(settingsPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return settingsPath;
    throw err;
  }
}

function fileMode(filePath) {
  try {
    return fs.statSync(filePath).mode & 0o777;
  } catch {
    return undefined;
  }
}

// settings.json can hold provider tokens. Keep the original permission bits;
// the rename-into-place write would otherwise leave a umask-default file.
function writeSettingsFile(settingsPath, settings, options = {}) {
  const writePath = resolveWritePath(settingsPath);
  return writeTextAtomicWithBackup(writePath, JSON.stringify(settings, null, 2), {
    ...options,
    mode: fileMode(writePath),
  });
}

// Remote commands are run by CodeBuddy through a POSIX shell. The installer
// quotes both paths, so refuse characters that a double-quoted shell word
// would still interpret instead of trying to escape them.
function buildRemoteHookCommand(nodeBin, hookScript) {
  for (const value of [nodeBin, hookScript]) {
    if (typeof value !== "string" || !path.posix.isAbsolute(value) || /["`$\\\u0000-\u001f\u007f]/.test(value)) {
      throw new Error(`CodeBuddy remote hooks need an absolute POSIX path without quotes, $, backticks, backslashes or control characters: ${value}`);
    }
  }
  return `"${nodeBin}" "${hookScript}" ${REMOTE_HOOK_FLAG}`;
}

function resolveRemotePermissionTransport(options = {}) {
  const value = options.remotePermissionTransport
    || (options.env || process.env).CLAWD_REMOTE_PERMISSION_TRANSPORT
    || "path";
  return value === "query" || value === "native" ? value : "path";
}

function requireRemoteIdentity(options = {}, action = "installing") {
  if ((options.platform || process.platform) === "win32") {
    throw new Error("CodeBuddy Remote SSH hooks are not supported on Windows remote hosts");
  }
  const identity = options.remoteIdentity && options.remoteIdentity.ok !== undefined
    ? options.remoteIdentity
    : readRemoteIdentity({ env: options.env || process.env, remoteIdentityPath: options.remoteIdentityPath });
  if (!identity || identity.ok !== true) {
    const reason = identity && identity.reason ? identity.reason : "identity-invalid";
    throw new Error(`Secure Remote SSH identity is required before ${action} CodeBuddy hooks (${reason})`);
  }
  return identity;
}

/**
 * Register Clawd hooks into ~/.codebuddy/settings.json
 * Uses Claude Code-compatible nested format: { matcher, hooks: [{ type, command }] }
 * @param {object} [options]
 * @param {boolean} [options.silent]
 * @param {string} [options.settingsPath]
 * @param {{ mode: "local" }|{ mode: "custom", url: string }|{ mode: "preserve" }} [options.permissionTarget]
 * @param {boolean} [options.remote] Remote SSH registration. Requires the deployed
 *   secure identity; the permission URL comes from it and permissionTarget is ignored.
 * @returns {{ added: number, skipped: number, updated: number }}
 */
function registerCodeBuddyHooks(options = {}) {
  const settingsPath = options.settingsPath || path.join(os.homedir(), ".codebuddy", "settings.json");
  const remote = options.remote === true;
  const remoteIdentity = remote ? requireRemoteIdentity(options) : null;

  // Skip if ~/.codebuddy/ doesn't exist (CodeBuddy not installed)
  const codebuddyDir = path.dirname(settingsPath);
  if (!options.settingsPath && !fs.existsSync(codebuddyDir)) {
    if (!options.silent) console.log("Clawd: ~/.codebuddy/ not found — skipping CodeBuddy hook registration");
    return { added: 0, skipped: 0, updated: 0 };
  }

  const hookScript = remote
    ? (options.hookScript || path.resolve(__dirname, "codebuddy-hook.js"))
    : asarUnpackedPath(path.resolve(__dirname, "codebuddy-hook.js").replace(/\\/g, "/"));
  // Local registration keeps its historical marker match. Remote registration
  // claims only commands that run the deployed script.
  const ownsCommand = remote
    ? (command) => runsHookScript(command, hookScript)
    : (command) => typeof command === "string" && command.includes(MARKER);

  let settings = {};
  let preExisting = false;
  try {
    settings = readJsonFile(settingsPath);
    preExisting = true;
  } catch (err) {
    if (err.code !== "ENOENT") {
      throw new Error(`Failed to read settings.json: ${err.message}`);
    }
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error("Failed to read settings.json: root must be a JSON object");
  }

  let desiredCommand;
  if (remote) {
    // The deploy controller starts this installer with the verified remote
    // Node, so the hook runs under that same binary without relying on the
    // agent's PATH.
    desiredCommand = buildRemoteHookCommand(options.nodeBin || process.execPath, hookScript);
  } else {
    // Resolve node path; if detection fails, preserve existing absolute path
    const resolved = options.nodeBin !== undefined ? options.nodeBin : resolveNodeBin();
    const nodeBin = resolved
      || extractExistingNodeBin(settings, MARKER, { nested: true })
      || "node";
    desiredCommand = `"${nodeBin}" "${hookScript}"`;
  }

  if (!settings.hooks || typeof settings.hooks !== "object") settings.hooks = {};

  let added = 0;
  let skipped = 0;
  let updated = 0;
  let removed = 0;
  let changed = false;

  for (const event of CODEBUDDY_HOOK_EVENTS) {
    if (!Array.isArray(settings.hooks[event])) {
      settings.hooks[event] = [];
      changed = true;
    }

    const arr = settings.hooks[event];
    let found = false;
    let stalePath = false;
    let keptHook = null;

    for (const entry of arr) {
      if (!entry || typeof entry !== "object") continue;
      // Check nested hooks array (Claude Code format)
      const innerHooks = entry.hooks;
      if (Array.isArray(innerHooks)) {
        for (const h of innerHooks) {
          if (!h || !h.command) continue;
          if (!ownsCommand(h.command)) continue;
          found = true;
          keptHook = h;
          if (h.command !== desiredCommand) {
            h.command = desiredCommand;
            stalePath = true;
          }
          break;
        }
      }
      // Also check flat format for migration
      if (!found && entry.command && ownsCommand(entry.command)) {
        found = true;
        keptHook = entry;
        if (entry.command !== desiredCommand) {
          entry.command = desiredCommand;
          stalePath = true;
        }
      }
      if (found) break;
    }

    // A second entry that runs the deployed script (for example a hand-made
    // local-form copy) would report every event twice, once without the
    // secure identity, so remote registration keeps only the entry it just
    // synchronized. Entries that run any other script are not touched.
    if (remote && keptHook) {
      let keptOne = false;
      const result = removeMatchingCommandHooks(settings.hooks[event], (command) => {
        if (!ownsCommand(command)) return false;
        if (command === desiredCommand && !keptOne) {
          keptOne = true;
          return false;
        }
        return true;
      });
      if (result.changed) {
        settings.hooks[event] = result.entries;
        removed += result.removed;
        changed = true;
      }
    }

    if (found) {
      if (stalePath) {
        updated++;
        changed = true;
      } else {
        skipped++;
      }
      continue;
    }

    // Add in Claude Code-compatible nested format
    arr.push({
      matcher: "",
      hooks: [{ type: "command", command: desiredCommand }],
    });
    added++;
    changed = true;
  }

  // Register PermissionRequest HTTP hook (blocking, for permission bubble)
  const permEvent = "PermissionRequest";
  const remotePermissionTransport = remote ? resolveRemotePermissionTransport(options) : null;
  if (remotePermissionTransport === "native") {
    // Native transport keeps every approval in CodeBuddy's own prompt.
    const result = removeMatchingHttpHooks(settings.hooks[permEvent], isManagedPermissionHook);
    if (result.changed) {
      if (result.entries.length > 0) settings.hooks[permEvent] = result.entries;
      else delete settings.hooks[permEvent];
      removed += result.removed;
      changed = true;
    }
    return finishRegistration();
  }
  const hookPort = remote ? remoteIdentity.remotePort : resolveInstallServerPort(options.port);
  const permissionTarget = remote
    ? { mode: "custom", url: buildPermissionUrl(hookPort, remoteIdentity.routingNonce, remotePermissionTransport) }
    : normalizePermissionTarget(options.permissionTarget);
  if (!Array.isArray(settings.hooks[permEvent])) {
    settings.hooks[permEvent] = [];
    changed = true;
  }
  const groups = managedPermissionGroups(settings.hooks[permEvent]);
  if (groups.size) {
    const duplicates = new Set();
    const globalHooks = groups.get("");
    const globalUrl = globalHooks && resolvePermissionUrl(permissionTarget,
      selectPermissionHook(globalHooks, permissionTarget, hookPort), hookPort);
    for (const [scope, hooks] of groups) {
      const selected = selectPermissionHook(hooks, permissionTarget, hookPort);
      const url = resolvePermissionUrl(permissionTarget, selected, hookPort);
      // A global rule already covers every narrower copy of the same route.
      // A different preserved custom URL stays confined to its own matcher.
      const covered = scope !== "" && url === globalUrl;
      for (const hook of hooks) {
        if (covered || hook !== selected) duplicates.add(hook);
      }
      if (covered) continue;
      if (selected.name !== CLAWD_PERMISSION_HOOK_NAME) {
        selected.name = CLAWD_PERMISSION_HOOK_NAME;
        changed = true;
      }
      const headerChanged = syncAgentHeader(selected, url);
      if (selected.url !== url || headerChanged) {
        selected.url = url;
        updated++;
        changed = true;
      }
    }
    if (duplicates.size) {
      const result = removeMatchingHttpHooks(settings.hooks[permEvent], hook => duplicates.has(hook));
      settings.hooks[permEvent] = result.entries;
      removed += result.removed;
      if (removed > 0) changed = true;
    }
  } else {
    const permissionUrl = resolvePermissionUrl(permissionTarget, null, hookPort);
    const hook = { name: CLAWD_PERMISSION_HOOK_NAME, type: "http", url: permissionUrl, timeout: 600 };
    syncAgentHeader(hook, permissionUrl);
    settings.hooks[permEvent].push({ matcher: "", hooks: [hook] });
    added++;
    changed = true;
  }

  return finishRegistration();

  function finishRegistration() {
    if (added > 0 || changed) {
      // A remote deploy edits a user-owned global config the user is not
      // looking at, so keep a recoverable copy of the prior file.
      writeSettingsFile(settingsPath, settings, { backup: remote && preExisting });
    }

    if (!options.silent) {
      console.log(`Clawd CodeBuddy hooks → ${settingsPath}`);
      console.log(`  Added: ${added}, updated: ${updated}, skipped: ${skipped}${removed ? `, removed: ${removed}` : ""}`);
    }

    return remote ? { added, skipped, updated, removed } : { added, skipped, updated };
  }
}

function unregisterCodeBuddyHooks(options = {}) {
  const settingsPath = options.settingsPath || path.join(os.homedir(), ".codebuddy", "settings.json");
  const ownsCommand = typeof options.ownsCommand === "function"
    ? options.ownsCommand
    : (command) => commandMatchesMarker(command, MARKER);
  const ownsPermission = typeof options.ownsPermission === "function"
    ? options.ownsPermission
    : isManagedPermissionHook;

  let settings = {};
  try {
    settings = readJsonFile(settingsPath);
  } catch (err) {
    if (err.code === "ENOENT") return { removed: 0, changed: false, settingsPath };
    throw new Error(`Failed to read settings.json: ${err.message}`);
  }

  if (!settings.hooks || typeof settings.hooks !== "object") {
    return { removed: 0, changed: false, settingsPath };
  }

  let removed = 0;
  let changed = false;
  for (const event of CODEBUDDY_HOOK_EVENTS) {
    const entries = settings.hooks[event];
    if (!Array.isArray(entries)) continue;
    const result = removeMatchingCommandHooks(entries, ownsCommand);
    if (!result.changed) continue;
    removed += result.removed;
    changed = true;
    if (result.entries.length > 0) settings.hooks[event] = result.entries;
    else delete settings.hooks[event];
  }

  if (Array.isArray(settings.hooks.PermissionRequest)) {
    const result = removeMatchingHttpHooks(settings.hooks.PermissionRequest, ownsPermission);
    if (result.changed) {
      removed += result.removed;
      changed = true;
      if (result.entries.length > 0) settings.hooks.PermissionRequest = result.entries;
      else delete settings.hooks.PermissionRequest;
    }
  }

  let backupPath = null;
  if (changed) backupPath = writeSettingsFile(settingsPath, settings, options);
  if (!options.silent) console.log(`Clawd CodeBuddy hooks removed: ${removed}`);
  const result = { removed, changed, settingsPath };
  if (options.backup === true) result.backupPath = backupPath;
  return result;
}

// Remote uninstall is narrower than the local marker: it removes only Clawd
// command forms that run this deployment's codebuddy-hook.js (which the
// cleanup deletes next), and only the permission URL that carries this
// deployment's nonce and port. It runs before the identity file is deleted,
// so an unreadable identity is an error instead of a reason to guess.
function unregisterRemoteCodeBuddyHooks(options = {}) {
  const identity = requireRemoteIdentity(options, "removing");
  const hookScript = options.hookScript || path.resolve(__dirname, MARKER);
  return unregisterCodeBuddyHooks({
    backup: true,
    ...options,
    ownsCommand: (command) => runsHookScript(command, hookScript),
    ownsPermission: (hook) => isDeploymentPermissionHook(hook, identity),
  });
}

module.exports = {
  DEFAULT_PARENT_DIR,
  DEFAULT_CONFIG_PATH,
  CLAWD_PERMISSION_HOOK_NAME,
  REMOTE_HOOK_FLAG,
  isManagedPermissionHook,
  managedPermissionGroups,
  isDeploymentPermissionHook,
  parseClawdHookCommand,
  runsHookScript,
  registerCodeBuddyHooks,
  unregisterCodeBuddyHooks,
  unregisterRemoteCodeBuddyHooks,
  CODEBUDDY_HOOK_EVENTS,
  __test: {
    isManagedPermissionHook,
    isManagedPermissionUrl,
    normalizeCustomPermissionUrl,
    normalizePreservedPermissionUrl,
    normalizePermissionTarget,
    parsePermissionTargetArgv,
    resolvePermissionUrl,
    buildRemoteHookCommand,
  },
};

if (require.main === module) {
  try {
    const remote = process.argv.includes("--remote");
    if (process.argv.includes("--uninstall")) {
      if (remote) unregisterRemoteCodeBuddyHooks({});
      else unregisterCodeBuddyHooks({});
    } else if (remote) {
      registerCodeBuddyHooks({ remote: true });
    } else {
      registerCodeBuddyHooks({ permissionTarget: parsePermissionTargetArgv(process.argv.slice(2)) });
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
