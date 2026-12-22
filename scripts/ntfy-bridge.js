#!/usr/bin/env node
"use strict";

// Bridge an ntfy topic to Clawd's custom HTTP agent /state endpoint.
//
// Agents on a server or remote desktop cannot reach Clawd's loopback port, but
// they can publish to ntfy. This script runs next to Clawd, subscribes to the
// topic, and forwards lifecycle messages as state events. It is state-only:
// permission decisions stay in the agent's own UI (see custom-agent-http.md).
//
//   node scripts/ntfy-bridge.js --topic my-agents --agent-id custom-nova-ai-0123456789ab
//
// Sender side (any agent hook), tags carry the state:
//   curl -H "Tags: clawd-working" -d "PreToolUse" https://ntfy.sh/my-agents
// Optional tags: clawd-session-<id>, clawd-event-<Event>. Messages without a
// clawd-<state> tag are ignored so the topic can carry other traffic.

const { setTimeout: sleep } = require("node:timers/promises");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const STATES = new Set([
  "idle", "thinking", "working", "juggling", "error", "attention", "notification",
]);
const DEFAULT_EVENTS = {
  idle: "SessionStart",
  thinking: "UserPromptSubmit",
  working: "PreToolUse",
  juggling: "SubagentStart",
  error: "PostToolUseFailure",
  attention: "Stop",
  notification: "Notification",
};
const SAFE_TOKEN = /^[A-Za-z0-9._-]{1,64}$/;
// Keep this script standalone. Mirror isCustomApplicationId in src/custom-applications.js.
const CUSTOM_ID = /^custom-[a-z0-9-]+-[a-f0-9]{12}$/;
const MESSAGE_ID = /^[A-Za-z0-9]{12}$/;
const RECENT_LIMIT = 1024;
const DEFAULT_SERVER = "https://ntfy.sh";
const MAX_LINE_BYTES = 64 * 1024;
// ntfy sends a keepalive frame about every 45s; silence longer than two of
// those means the connection died without a TCP reset (sleep, network change).
const IDLE_TIMEOUT_MS = 90_000;

// Map one ntfy message to a Clawd /state body, or null when it is not ours.
function messageToState(msg, agentId) {
  if (!msg || msg.event !== "message" || !Array.isArray(msg.tags)) return null;
  let state = null;
  let session = null;
  let event = null;
  for (const raw of msg.tags) {
    const tag = String(raw);
    if (!tag.startsWith("clawd-")) continue;
    const rest = tag.slice("clawd-".length);
    if (rest.startsWith("session-")) {
      const v = rest.slice("session-".length);
      if (SAFE_TOKEN.test(v)) session = v;
    } else if (rest.startsWith("event-")) {
      const v = rest.slice("event-".length);
      if (SAFE_TOKEN.test(v)) event = v;
    } else if (STATES.has(rest) && !state) {
      state = rest;
    }
  }
  if (!state) return null;
  // The session tag doubles as the HUD session title, so it is sent as both.
  const sessionId = session || "ntfy";
  return {
    agent_id: agentId,
    session_id: sessionId,
    session_title: sessionId,
    state,
    event: event || DEFAULT_EVENTS[state],
  };
}

function readRuntimePort(homeDir = os.homedir()) {
  try {
    const r = JSON.parse(fs.readFileSync(path.join(homeDir, ".clawd", "runtime.json"), "utf8"));
    if (r?.app !== "clawd-on-desk") return null;
    const port = typeof r.port === "string" && /^[1-9]\d{0,4}$/.test(r.port) ? Number(r.port) : r.port;
    if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
  } catch {}
  return null;
}

function postState(port, body) {
  return new Promise((resolve) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: "127.0.0.1", port, path: "/state", method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": data.length },
      timeout: 3000,
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", () => resolve(0));
    req.on("timeout", () => { req.destroy(); resolve(0); });
    req.end(data);
  });
}

// Split a streamed body into complete lines; the tail stays buffered.
function createLineSplitter(onLine) {
  let buf = "";
  let dropping = false;
  return async (chunk) => {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf("\n", start);
      if (!dropping) {
        buf += chunk.slice(start, end < 0 ? chunk.length : end);
        if (Buffer.byteLength(buf) > MAX_LINE_BYTES) {
          buf = "";
          dropping = true;
        }
      }
      if (end < 0) return;
      const line = buf.trim();
      buf = "";
      dropping = false;
      if (line) await onLine(line);
      start = end + 1;
    }
  };
}

function parseArgs(argv, env = process.env) {
  const opts = {
    server: env.NTFY_SERVER || DEFAULT_SERVER,
    topic: env.NTFY_TOPIC || "",
    agentId: env.CLAWD_AGENT_ID || "",
    token: env.NTFY_TOKEN || "",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--server") opts.server = argv[++i];
    else if (a === "--topic") opts.topic = argv[++i];
    else if (a === "--agent-id") opts.agentId = argv[++i];
    else if (a === "--help" || a === "-h") opts.help = true;
  }
  return opts;
}

function validateOptions(opts) {
  if (!opts.topic || !/^[A-Za-z0-9_-]{1,64}$/.test(opts.topic)) return "a valid --topic is required";
  if (typeof opts.agentId !== "string" || !CUSTOM_ID.test(opts.agentId)) {
    return "--agent-id must be a registered custom agent ID from Settings";
  }
  let url;
  try { url = new URL(opts.server); } catch { return "--server must be an http(s) URL"; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "--server must be an http(s) URL";
  // The topic is appended as a path segment, so it must not land in a query
  // or fragment, and fetch rejects URLs with embedded credentials. A bare
  // `?` or `#` leaves url.search / url.hash empty, so inspect the href.
  if (url.href.includes("?") || url.href.includes("#")) return "--server must not include a query or fragment";
  if (url.username || url.password) return "--server must not include credentials; use NTFY_TOKEN";
  return null;
}

async function run(opts, {
  fetchImpl = fetch, log = console.log, signal, homeDir,
  forward = postState, wait = sleep, idleMs = IDLE_TIMEOUT_MS,
} = {}) {
  const error = validateOptions(opts);
  if (error) throw new Error(error);

  const recent = new Set();
  let since = null;
  let delay = 1000;
  const base = opts.server.replace(/\/+$/, "");
  const streamUrl = `${base}/${opts.topic}/json`;
  const headers = opts.token ? { Authorization: `Bearer ${opts.token}` } : {};

  function parseFrame(line) {
    try {
      const msg = JSON.parse(line);
      return msg && typeof msg === "object" ? msg : null;
    } catch {
      return null;
    }
  }

  async function consume(msg) {
    if (signal?.aborted || msg?.event !== "message" || typeof msg.id !== "string" || !MESSAGE_ID.test(msg.id)) return;
    // ntfy can replay other messages from the cursor's second. A duplicate
    // must not move the cursor backwards. Consume offline drops as well.
    if (recent.has(msg.id)) return;
    recent.add(msg.id);
    if (recent.size > RECENT_LIMIT) recent.delete(recent.values().next().value);
    since = msg.id;
    const body = messageToState(msg, opts.agentId);
    if (!body) return;
    const port = readRuntimePort(homeDir);
    if (!port) return log("clawd is offline, dropping event");
    try {
      const status = await forward(port, body);
      // The external signal can fire while a slow /state post is in flight;
      // its outcome no longer matters and must not be logged as a failure.
      if (signal?.aborted) return;
      if (status !== 200) log(`clawd /state returned ${status || "no response"} for ${body.state}`);
    } catch {
      if (!signal?.aborted) log("clawd forwarding failed, dropping event");
    }
  }

  // Open one subscription and stream it until it ends, errors, or goes idle.
  // Returns the log line explaining the reconnect, or null when the external
  // signal aborted. The idle timer and the abort listener are scoped to this
  // connection so nothing outlives it.
  async function streamOnce() {
    const connection = new AbortController();
    let idleTimer = null;
    // "connect" while waiting for the response headers, "stream" while
    // waiting for the next chunk; set when the idle timer gives up.
    let idlePhase = null;
    const onAbort = () => connection.abort();
    const armIdleTimer = (phase) => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idlePhase = phase;
        connection.abort();
      }, idleMs);
    };
    const seconds = Math.round(idleMs / 1000);
    try {
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) return null;
      }
      armIdleTimer("connect");
      // Stay live-only until we have a real published message to resume from.
      const res = await fetchImpl(since ? `${streamUrl}?since=${since}` : streamUrl, { headers, signal: connection.signal });
      if (!res.ok) {
        try { await res.body?.cancel?.(); } catch {}
        return `ntfy subscription returned ${res.status}, retrying in ${delay}ms`;
      }
      const decoder = new TextDecoder();
      const split = createLineSplitter(async (line) => {
        const frame = parseFrame(line);
        // ntfy sends an `open` frame the moment the socket connects, so it
        // proves nothing about the subscription. A server or proxy that closes
        // right after it would otherwise reset the backoff on every attempt.
        if (frame && typeof frame.event === "string" && frame.event !== "open") delay = 1000;
        await consume(frame);
      });
      armIdleTimer("stream");
      for await (const chunk of res.body) {
        if (signal?.aborted) return null;
        // Forwarding is local work (each /state post may wait up to 3s); only
        // waiting for the server counts as idle.
        clearTimeout(idleTimer);
        await split(decoder.decode(chunk, { stream: true }));
        armIdleTimer("stream");
      }
      return `ntfy stream ended, retrying in ${delay}ms`;
    } catch {
      if (signal?.aborted) return null;
      if (idlePhase === "connect") return `ntfy connect timed out after ${seconds}s, retrying in ${delay}ms`;
      if (idlePhase === "stream") return `ntfy stream idle for ${seconds}s, retrying in ${delay}ms`;
      // Fetch errors can include the private topic URL.
      return `ntfy stream error, retrying in ${delay}ms`;
    } finally {
      clearTimeout(idleTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  while (!signal?.aborted) {
    const reason = await streamOnce();
    if (signal?.aborted) return;
    if (reason) log(reason);
    try {
      await wait(delay, undefined, { signal });
    } catch (err) {
      if (signal?.aborted) return;
      throw err;
    }
    delay = Math.min(delay * 2, 30000);
  }
}

module.exports = { messageToState, createLineSplitter, parseArgs, validateOptions, readRuntimePort, run };

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  const err = opts.help ? "usage: ntfy-bridge --topic <t> --agent-id <id> [--server <url>] (NTFY_TOKEN for auth)" : validateOptions(opts);
  if (err) { console.error(err); process.exit(opts.help ? 0 : 2); }
  run(opts).catch(() => {
    // Error objects can carry the private topic URL.
    console.error("ntfy bridge stopped unexpectedly");
    process.exitCode = 1;
  });
}
