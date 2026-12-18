"use strict";

const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const uuidDirectory = new RegExp("^" + UUID + "$", "i");
const session = "(local_" + UUID + ")";
const prefix = "^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2} \\[info\\] ";
const lifecycle = new RegExp(prefix + "\\[Lifecycle\\] Session " + session
  + ": (initializing|idle|running|stopping) → (running|stopping|idle)\\r?$");
const success = new RegExp(prefix + "\\[Result\\] Turn succeeded for session " + session + "\\r?$");
const buffered = new RegExp(prefix + "Merging ([1-9]\\d*) buffered message\\(s\\) not yet on disk for session " + session + "\\r?$");
const shutdown = new RegExp(prefix + "Running onQuitCleanup: lam-session-stop-all\\r?$");
const MAX_BACKLOG = 1024 * 1024;
const READ_SIZE = 128 * 1024;
const MAX_LINE = 256;
const MAX_SESSIONS = 128;
const MAX_METADATA = 4 * 1024 * 1024;

function defaultProfileRoots({ platform = process.platform, env = process.env, homeDir = os.homedir() } = {}) {
  let bases;
  if (platform === "win32") bases = [env.LOCALAPPDATA, env.APPDATA];
  else if (platform === "darwin") bases = [path.join(homeDir, "Library", "Application Support")];
  else if (platform === "linux") bases = [env.XDG_CONFIG_HOME || path.join(homeDir, ".config")];
  else return [];
  return [...new Set(bases.filter(Boolean).flatMap(base =>
    ["Claude", "Claude-3p"].map(name => path.join(base, name))))];
}

async function accountDirectories(parent) {
  try {
    return (await fs.readdir(parent, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && uuidDirectory.test(entry.name))
      .map(entry => path.join(parent, entry.name));
  } catch {
    return [];
  }
}

// Both Code and Cowork can use local_<UUID> in the shared log. Only the
// matching Cowork metadata FILE in this profile establishes identity; the
// file's existence alone admits a session, its content is never required.
// Returns the metadata path, or null.
async function findCoworkMetadata(root, sid) {
  for (const org of await accountDirectories(path.join(root, "local-agent-mode-sessions"))) {
    for (const account of await accountDirectories(org)) {
      const file = path.join(account, sid + ".json");
      try {
        if ((await fs.lstat(file)).isFile()) return file;
      } catch { /* This account doesn't own the session. */ }
    }
  }
  return null;
}

// The metadata also contains prompts, folder names and account information.
// Only the top-level string `title` is extracted; the parsed object is
// dropped immediately and nothing else is retained, logged or forwarded.
// Any failure (oversized, unreadable, mid-write, missing title) yields null.
async function readCoworkTitle(file) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > MAX_METADATA) return null;
    const parsed = JSON.parse(await fs.readFile(file, "utf8"));
    const title = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed.title : null;
    return typeof title === "string" && title.trim() ? title : null;
  } catch {
    return null;
  }
}

class ClaudeDesktopMonitor {
  constructor(onEvent, { roots = defaultProfileRoots(), intervalMs = 1500 } = {}) {
    this.onEvent = onEvent;
    this.roots = roots;
    this.intervalMs = intervalMs;
    this.run = null;
  }

  start() {
    if (this.run) return this.run.polling;
    const profiles = this.roots.map(root => ({
      root, baseline: true, identity: null, mtimeNs: null, offset: 0, partial: "", dropping: false, anchor: null,
      active: new Map(), pending: new Map(), files: new Map(),
    }));
    const run = { profiles, polling: null, timer: null };
    this.run = run;
    run.timer = setInterval(() => this.poll(), this.intervalMs);
    run.timer.unref();
    return this.poll();
  }

  stop() {
    if (this.run) clearInterval(this.run.timer);
    this.run = null;
  }

  poll() {
    const run = this.run;
    if (!run) return;
    if (!run.polling) {
      run.polling = Promise.all(run.profiles.map(profile => this.readProfile(run, profile)))
        .finally(() => { run.polling = null; });
    }
    return run.polling;
  }

  emit(run, sid, state, event, meta) {
    if (run === this.run) this.onEvent(sid, state, event, meta || {});
  }

  async titleMeta(profile, sid) {
    const file = profile.files.get(sid);
    const title = file ? await readCoworkTitle(file) : null;
    return title ? { title } : {};
  }

  reset(run, profile) {
    this.retireSessions(run, profile);
    profile.identity = null;
    profile.mtimeNs = null;
    profile.offset = 0;
    profile.partial = "";
    profile.dropping = false;
    profile.anchor = null;
  }

  retireSessions(run, profile) {
    for (const sid of profile.active.keys()) this.emit(run, sid, "idle", "Interrupt");
    profile.active.clear();
    profile.pending.clear();
    profile.files.clear();
  }

  async admit(run, profile, sid) {
    const file = await findCoworkMetadata(profile.root, sid);
    // A terminal record or reset may have landed while the lookup was awaiting.
    if (!file || !profile.pending.has(sid)) return;
    profile.pending.delete(sid);
    profile.active.set(sid, 0);
    profile.files.set(sid, file);
    const meta = await this.titleMeta(profile, sid);
    if (profile.active.has(sid)) this.emit(run, sid, "working", "CoworkRunning", meta);
  }

  async readProfile(run, profile) {
    let handle;
    try {
      handle = await fs.open(path.join(profile.root, "logs", "main.log"), "r");
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile()) return;
      const size = Number(stat.size);
      const identity = String(stat.dev) + ":" + String(stat.ino);
      if (profile.identity !== identity || size < profile.offset) this.reset(run, profile);
      else if (profile.anchor && (size > profile.offset || stat.mtimeNs !== profile.mtimeNs)) {
        const anchor = Buffer.alloc(profile.anchor.length);
        await handle.read(anchor, 0, anchor.length, profile.offset - anchor.length);
        if (!anchor.equals(profile.anchor)) this.reset(run, profile);
      }
      profile.identity = identity;
      if (profile.baseline || size - profile.offset > MAX_BACKLOG) {
        // Start from EOF on enable. Discontinuities never replay old turns.
        this.reset(run, profile);
        profile.identity = identity;
        profile.offset = size;
        if (size) {
          profile.anchor = Buffer.alloc(Math.min(32, size));
          await handle.read(profile.anchor, 0, profile.anchor.length, size - profile.anchor.length);
          profile.dropping = profile.anchor.at(-1) !== 10;
        }
      }
      profile.baseline = false;
      profile.mtimeNs = stat.mtimeNs;
      const length = Math.min(READ_SIZE, size - profile.offset);
      if (length) {
        const bytes = Buffer.allocUnsafe(length);
        const { bytesRead } = await handle.read(bytes, 0, length, profile.offset);
        profile.offset += bytesRead;
        if (bytesRead) profile.anchor = Buffer.from(bytes.subarray(Math.max(0, bytesRead - 32), bytesRead));
        // latin1 preserves raw bytes even when a UTF-8 arrow spans reads.
        const lines = bytes.toString("latin1", 0, bytesRead).split("\n");
        for (let i = 0; i < lines.length; i++) {
          const piece = lines[i];
          if (profile.partial.length + piece.length > MAX_LINE) profile.dropping = true;
          if (!profile.dropping) profile.partial += piece;
          if (i === lines.length - 1) break;
          if (!profile.dropping) {
            const admission = this.acceptLine(run, profile, Buffer.from(profile.partial, "latin1").toString("utf8"));
            if (admission) await admission;
          }
          profile.dropping = false;
          profile.partial = "";
        }
      }
      // The metadata can be committed slightly after the first lifecycle
      // record. Retry briefly; an intervening terminal event cancels admission.
      for (const [sid, deadline] of profile.pending) {
        if (Date.now() > deadline) profile.pending.delete(sid);
        else await this.admit(run, profile, sid);
      }
    } catch (error) {
      if (error.code === "ENOENT") {
        this.reset(run, profile);
        profile.baseline = false;
      }
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  acceptLine(run, profile, line) {
    if (shutdown.test(line)) {
      this.retireSessions(run, profile);
      return;
    }
    const transition = lifecycle.exec(line);
    if (transition) {
      const [, sid, from, to] = transition;
      if (to === "running" && (from === "idle" || from === "initializing")) {
        if (!profile.active.has(sid) && !profile.pending.has(sid)
          && profile.active.size + profile.pending.size < MAX_SESSIONS) {
          profile.pending.set(sid, Date.now() + 15000);
          return this.admit(run, profile, sid);
        }
      } else if (to === "idle" || to === "stopping") {
        profile.pending.delete(sid);
        profile.files.delete(sid);
        if (profile.active.delete(sid)) this.emit(run, sid, "idle", "Interrupt");
      }
      return;
    }
    const done = success.exec(line);
    if (done) {
      const sid = done[1];
      profile.pending.delete(sid);
      if (!profile.active.delete(sid)) return;
      // Cowork usually names a new conversation after its first turn, so the
      // title is re-read here to pick up that rename.
      return this.titleMeta(profile, sid).then(meta => {
        profile.files.delete(sid);
        this.emit(run, sid, "attention", "Stop", meta);
      });
    }
    const progress = buffered.exec(line);
    if (progress && profile.active.has(progress[2])) {
      // Desktop may merge the same buffer repeatedly while rendering history.
      const count = Number(progress[1]);
      if (count > profile.active.get(progress[2])) {
        profile.active.set(progress[2], count);
        this.emit(run, progress[2], "working", "CoworkProgress");
      }
    }
  }
}

module.exports = { ClaudeDesktopMonitor, defaultProfileRoots };
