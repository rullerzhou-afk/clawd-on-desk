#!/usr/bin/env node
// Merge Clawd CodeBuddy hooks into ~/.codebuddy/settings.json (append-only, idempotent)
// CodeBuddy uses Claude Code-compatible hook format: { matcher, hooks: [{ type, command }] }

const fs = require("fs");
const path = require("path");
const os = require("os");
const {
  resolveNodeBin,
  CLAWD_AGENT_ID_HEADER,
  buildPermissionUrl,
  isManagedPermissionUrl,
  resolveInstallServerPort,
} = require("./server-config");
const {
  readJsonFile,
  writeJsonAtomic,
  writeJsonAtomicWithBackup,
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

/**
 * Register Clawd hooks into ~/.codebuddy/settings.json
 * Uses Claude Code-compatible nested format: { matcher, hooks: [{ type, command }] }
 * @param {object} [options]
 * @param {boolean} [options.silent]
 * @param {string} [options.settingsPath]
 * @param {{ mode: "local" }|{ mode: "custom", url: string }|{ mode: "preserve" }} [options.permissionTarget]
 * @returns {{ added: number, skipped: number, updated: number }}
 */
function registerCodeBuddyHooks(options = {}) {
  const settingsPath = options.settingsPath || path.join(os.homedir(), ".codebuddy", "settings.json");

  // Skip if ~/.codebuddy/ doesn't exist (CodeBuddy not installed)
  const codebuddyDir = path.dirname(settingsPath);
  if (!options.settingsPath && !fs.existsSync(codebuddyDir)) {
    if (!options.silent) console.log("Clawd: ~/.codebuddy/ not found — skipping CodeBuddy hook registration");
    return { added: 0, skipped: 0, updated: 0 };
  }

  const hookScript = asarUnpackedPath(path.resolve(__dirname, "codebuddy-hook.js").replace(/\\/g, "/"));

  let settings = {};
  try {
    settings = readJsonFile(settingsPath);
  } catch (err) {
    if (err.code !== "ENOENT") {
      throw new Error(`Failed to read settings.json: ${err.message}`);
    }
  }

  // Resolve node path; if detection fails, preserve existing absolute path
  const resolved = options.nodeBin !== undefined ? options.nodeBin : resolveNodeBin();
  const nodeBin = resolved
    || extractExistingNodeBin(settings, MARKER, { nested: true })
    || "node";
  const desiredCommand = `"${nodeBin}" "${hookScript}"`;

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

    for (const entry of arr) {
      if (!entry || typeof entry !== "object") continue;
      // Check nested hooks array (Claude Code format)
      const innerHooks = entry.hooks;
      if (Array.isArray(innerHooks)) {
        for (const h of innerHooks) {
          if (!h || !h.command) continue;
          if (!h.command.includes(MARKER)) continue;
          found = true;
          if (h.command !== desiredCommand) {
            h.command = desiredCommand;
            stalePath = true;
          }
          break;
        }
      }
      // Also check flat format for migration
      if (!found && entry.command && entry.command.includes(MARKER)) {
        found = true;
        if (entry.command !== desiredCommand) {
          entry.command = desiredCommand;
          stalePath = true;
        }
      }
      if (found) break;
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
  const hookPort = resolveInstallServerPort(options.port);
  const permissionTarget = normalizePermissionTarget(options.permissionTarget);
  const permEvent = "PermissionRequest";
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

  if (added > 0 || changed) {
    writeJsonAtomic(settingsPath, settings);
  }

  if (!options.silent) {
    console.log(`Clawd CodeBuddy hooks → ${settingsPath}`);
    console.log(`  Added: ${added}, updated: ${updated}, skipped: ${skipped}`);
  }

  return { added, skipped, updated };
}

function unregisterCodeBuddyHooks(options = {}) {
  const settingsPath = options.settingsPath || path.join(os.homedir(), ".codebuddy", "settings.json");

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
    const result = removeMatchingCommandHooks(entries, (command) => commandMatchesMarker(command, MARKER));
    if (!result.changed) continue;
    removed += result.removed;
    changed = true;
    if (result.entries.length > 0) settings.hooks[event] = result.entries;
    else delete settings.hooks[event];
  }

  if (Array.isArray(settings.hooks.PermissionRequest)) {
    const result = removeMatchingHttpHooks(settings.hooks.PermissionRequest, (hook) =>
      isManagedPermissionHook(hook)
    );
    if (result.changed) {
      removed += result.removed;
      changed = true;
      if (result.entries.length > 0) settings.hooks.PermissionRequest = result.entries;
      else delete settings.hooks.PermissionRequest;
    }
  }

  let backupPath = null;
  if (changed) backupPath = writeJsonAtomicWithBackup(settingsPath, settings, options);
  if (!options.silent) console.log(`Clawd CodeBuddy hooks removed: ${removed}`);
  const result = { removed, changed, settingsPath };
  if (options.backup === true) result.backupPath = backupPath;
  return result;
}

module.exports = {
  DEFAULT_PARENT_DIR,
  DEFAULT_CONFIG_PATH,
  CLAWD_PERMISSION_HOOK_NAME,
  isManagedPermissionHook,
  registerCodeBuddyHooks,
  unregisterCodeBuddyHooks,
  CODEBUDDY_HOOK_EVENTS,
  __test: {
    isManagedPermissionHook,
    isManagedPermissionUrl,
    normalizeCustomPermissionUrl,
    normalizePreservedPermissionUrl,
    normalizePermissionTarget,
    parsePermissionTargetArgv,
    resolvePermissionUrl,
  },
};

if (require.main === module) {
  try {
    if (process.argv.includes("--uninstall")) unregisterCodeBuddyHooks({});
    else registerCodeBuddyHooks({ permissionTarget: parsePermissionTargetArgv(process.argv.slice(2)) });
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
