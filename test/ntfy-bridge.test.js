"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { Readable } = require("node:stream");
const { isCustomApplicationId } = require("../src/custom-applications");
const {
  messageToState, createLineSplitter, parseArgs, validateOptions, readRuntimePort, run,
} = require("../scripts/ntfy-bridge");

const AGENT = "custom-nova-ai-0123456789ab";
const msg = (tags, extra = {}) => ({ id: "x1", event: "message", topic: "t1", tags, ...extra });

describe("ntfy bridge", () => {
  it("maps a state tag to a /state body with a default event", () => {
    assert.deepStrictEqual(messageToState(msg(["clawd-working"]), AGENT), {
      agent_id: AGENT, session_id: "ntfy", session_title: "ntfy", state: "working", event: "PreToolUse",
    });
  });

  it("honours session and event tags", () => {
    const body = messageToState(msg(["clawd-attention", "clawd-session-job_7", "clawd-event-Stop"]), AGENT);
    assert.strictEqual(body.session_id, "job_7");
    assert.strictEqual(body.session_title, "job_7", "the HUD shows the session tag as the session name");
    assert.strictEqual(body.event, "Stop");
  });

  it("ignores unrelated, unknown-state, and non-message events", () => {
    assert.strictEqual(messageToState(msg(["deploy"]), AGENT), null);
    assert.strictEqual(messageToState(msg(["clawd-dancing"]), AGENT), null);
    assert.strictEqual(messageToState({ event: "keepalive", tags: ["clawd-idle"] }, AGENT), null);
    assert.strictEqual(messageToState(msg(undefined), AGENT), null);
  });

  it("drops unsafe session/event tag values instead of forwarding them", () => {
    const body = messageToState(msg(["clawd-idle", "clawd-session-a/b", "clawd-event-x y"]), AGENT);
    assert.strictEqual(body.session_id, "ntfy");
    assert.strictEqual(body.event, "SessionStart");
  });

  it("splits streamed chunks on newlines and buffers partial lines", async () => {
    const lines = [];
    const feed = createLineSplitter((l) => lines.push(l));
    await feed('{"a":1}\n{"b"');
    await feed(':2}\n\n');
    assert.deepStrictEqual(lines, ['{"a":1}', '{"b":2}']);
  });

  it("validates options and reads env defaults", () => {
    const opts = parseArgs(["--topic", "abc"], { CLAWD_AGENT_ID: AGENT, NTFY_TOKEN: "tk" });
    assert.strictEqual(validateOptions(opts), null);
    assert.strictEqual(opts.token, "tk");
    assert.match(validateOptions(parseArgs([], {})), /topic/);
    assert.match(validateOptions({ topic: "a", agentId: AGENT, server: "ftp://x" }), /http/);
  });

  it("rejects --server values that would break the topic path or carry credentials", () => {
    const check = server => validateOptions({ topic: "a", agentId: AGENT, server });
    for (const server of ["https://ntfy.sh/?x=1", "https://ntfy.sh/?", "https://ntfy.sh/#a", "https://ntfy.sh/#"]) {
      assert.match(check(server), /query or fragment/, server);
    }
    assert.match(check("https://user:pass@ntfy.sh"), /credentials; use NTFY_TOKEN/);
    assert.strictEqual(check("https://ntfy.example.com/sub/path"), null);
  });
});

const options = { topic: "private-topic", server: "https://ntfy.invalid", agentId: AGENT };
const frame = (id, state = "working", event = "message") =>
  JSON.stringify(msg(["clawd-" + state], { id, event, time: 100, topic: options.topic })) + "\n";

function runtime(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-ntfy-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(homeDir, ".clawd"));
  const setPort = (port, app = "clawd-on-desk") =>
    fs.writeFileSync(path.join(homeDir, ".clawd", "runtime.json"), JSON.stringify({ app, port }));
  return { homeDir, setPort };
}

// Each array is a separate subscription. Never read the user's runtime file.
async function replay(homeDir, streams, forward) {
  const control = new AbortController();
  const cursors = [];
  const logs = [];
  await run(options, {
    homeDir, signal: control.signal, forward,
    log: line => logs.push(line),
    wait: async () => { if (cursors.length >= streams.length) control.abort(); },
    fetchImpl: async url => {
      const chunks = streams[cursors.length];
      cursors.push(new URL(url).searchParams.get("since"));
      if (chunks instanceof Error) throw chunks;
      return { ok: true, body: chunks.map(chunk => Buffer.from(chunk)) };
    },
  });
  return { cursors, logs };
}

// A body that yields `chunks` and ends, or stalls when `end` is false. Like a
// real fetch body, aborting the connection makes the pending read reject, so
// the end of the stream is only signalled once every chunk was consumed.
function fakeBody(signal, chunks, end = true) {
  const queue = chunks.map(chunk => Buffer.from(chunk));
  const body = new Readable({
    read() {
      if (queue.length) body.push(queue.shift());
      else if (end) body.push(null);
    },
  });
  signal.addEventListener("abort", () => body.destroy(new Error("idle")), { once: true });
  return body;
}

// A body that yields one keepalive frame every `intervalMs`, `count` times, then ends.
function pacedBody(signal, count, intervalMs) {
  const body = new Readable({ read() {} });
  const timer = setInterval(() => {
    if (--count <= 0) { clearInterval(timer); body.push(null); return; }
    body.push(Buffer.from(frame("KKKKKKKKKKKK", "working", "keepalive")));
  }, intervalMs);
  signal.addEventListener("abort", () => { clearInterval(timer); body.destroy(new Error("idle")); }, { once: true });
  return body;
}

// A connection that never returns headers and rejects when aborted.
function pendingFetch(signal) {
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("connect timed out")), { once: true });
  });
}

describe("ntfy lifecycle", () => {
  it("rejects built-in and malformed agent IDs before subscribing", async () => {
    let calls = 0;
    for (const agentId of ["claude-code", "codex", "custom-xyz", "custom-XYZ-0123456789ab", [AGENT], AGENT]) {
      const opts = { ...options, agentId };
      assert.strictEqual(!validateOptions(opts), isCustomApplicationId(agentId));
      if (agentId === AGENT) continue;
      await assert.rejects(run(opts, {
        signal: AbortSignal.abort(), fetchImpl: () => { calls++; },
      }), /agent-id/);
    }
    assert.strictEqual(calls, 0);
  });

  it("only accepts a Clawd runtime with a canonical port", t => {
    const { homeDir, setPort } = runtime(t);
    for (const port of [0, -1, 1.5, 65536, "65536", "01", "1e3", false, [42]]) {
      setPort(port);
      assert.strictEqual(readRuntimePort(homeDir), null);
    }
    setPort(80, "other");
    assert.strictEqual(readRuntimePort(homeDir), null);
    for (const port of [1, "4567", 65535]) {
      setPort(port);
      assert.strictEqual(readRuntimePort(homeDir), Number(port));
    }
  });

  it("starts live, ignores control frames and never rewinds on same-second replay", async t => {
    const { homeDir, setPort } = runtime(t);
    setPort(4200);
    const stop = frame("AAAAAAAAAAAA", "attention");
    const work = frame("BBBBBBBBBBBB");
    const keep = frame("KKKKKKKKKKKK", "working", "keepalive");
    const received = [];
    const { cursors } = await replay(homeDir, [
      [frame("OOOOOOOOOOOO", "working", "open"), keep, frame("bad&id"), frame(null)],
      [stop + work, keep],
      [stop, work + keep, frame("invalid#1234")],
      [frame("CCCCCCCCCCCC", "thinking")],
    ], async (_, body) => { received.push(body.event); return 200; });
    assert.deepStrictEqual(cursors, [null, null, "BBBBBBBBBBBB", "BBBBBBBBBBBB"]);
    assert.deepStrictEqual(received, ["Stop", "PreToolUse", "UserPromptSubmit"]);
  });

  it("keeps the cursor on the newest message when a reconnect replays it out of order", async t => {
    const { homeDir, setPort } = runtime(t);
    setPort(4200);
    const a = frame("AAAAAAAAAAAA");
    const b = frame("BBBBBBBBBBBB");
    const bodies = [];
    const { cursors } = await replay(homeDir, [[a, b], [b + a], []], async (_, body) => { bodies.push(body); return 200; });
    assert.deepStrictEqual(cursors, [null, "BBBBBBBBBBBB", "BBBBBBBBBBBB"]);
    assert.strictEqual(bodies.length, 2, "replayed duplicates are not forwarded again");
  });

  it("reconnects when the stream goes silent and keeps the topic out of the log", async t => {
    const { homeDir, setPort } = runtime(t);
    setPort(4200);
    const control = new AbortController();
    const logs = [];
    const forwards = [];
    let calls = 0;
    await run(options, {
      homeDir, signal: control.signal, idleMs: 150,
      log: line => logs.push(line),
      forward: async (_, body) => { forwards.push(body); return 200; },
      wait: async () => { if (calls >= 2) control.abort(); },
      fetchImpl: async (url, { signal }) => {
        calls++;
        if (calls === 1) return { ok: true, body: fakeBody(signal, [frame("AAAAAAAAAAAA")], false) };
        return { ok: true, body: [Buffer.from(frame("BBBBBBBBBBBB"))] };
      },
    });
    assert.strictEqual(calls, 2);
    assert.deepStrictEqual(forwards.map(body => body.state), ["working", "working"]);
    assert.match(logs[0], /^ntfy stream idle for \d+s, retrying in 1000ms$/);
    assert.strictEqual(logs[1], "ntfy stream ended, retrying in 1000ms");
    assert.ok(!logs.join("").includes(options.topic));
  });

  it("reports a connect timeout separately from a silent stream", async t => {
    const { homeDir } = runtime(t);
    const control = new AbortController();
    const logs = [];
    let calls = 0;
    await run(options, {
      homeDir, signal: control.signal, idleMs: 150,
      log: line => logs.push(line),
      wait: async () => { if (++calls >= 2) control.abort(); },
      fetchImpl: async (url, { signal }) => (calls === 0 ? pendingFetch(signal) : { ok: true, body: [] }),
    });
    assert.deepStrictEqual(logs, [
      "ntfy connect timed out after 0s, retrying in 1000ms",
      "ntfy stream ended, retrying in 2000ms",
    ]);
    assert.ok(!logs.join("").includes(options.topic));
  });

  it("keeps a connection alive while data keeps arriving", async t => {
    const { homeDir, setPort } = runtime(t);
    setPort(4200);
    const control = new AbortController();
    const logs = [];
    let calls = 0;
    await run(options, {
      // 10x margin over the 40 ms chunk spacing: Windows timers are coarse.
      homeDir, signal: control.signal, idleMs: 400,
      log: line => logs.push(line),
      forward: async () => 200,
      fetchImpl: async (url, { signal }) => {
        // The second request only exists to be aborted; it must not stream.
        if (++calls > 1) { control.abort(); return { ok: true, body: [] }; }
        return { ok: true, body: pacedBody(signal, 6, 40) };
      },
    });
    assert.strictEqual(calls, 2, "the paced stream ended on its own and was followed by one reconnect");
    assert.deepStrictEqual(logs, ["ntfy stream ended, retrying in 1000ms"]);
  });

  it("does not count slow local forwarding as idle", async t => {
    const { homeDir, setPort } = runtime(t);
    setPort(4200);
    const control = new AbortController();
    const logs = [];
    const forwards = [];
    let calls = 0;
    await run(options, {
      homeDir, signal: control.signal, idleMs: 100,
      log: line => logs.push(line),
      forward: async (_, body) => {
        await new Promise(resolve => setTimeout(resolve, 150));
        forwards.push(body);
        return 200;
      },
      fetchImpl: async (url, { signal }) => {
        if (++calls > 1) { control.abort(); return { ok: true, body: [] }; }
        return { ok: true, body: fakeBody(signal, [frame("AAAAAAAAAAAA") + frame("BBBBBBBBBBBB")]) };
      },
    });
    assert.deepStrictEqual(forwards.map(body => body.state), ["working", "working"]);
    assert.deepStrictEqual(logs, ["ntfy stream ended, retrying in 1000ms"]);
  });

  it("logs the subscription status code without the topic", async t => {
    const { homeDir } = runtime(t);
    const control = new AbortController();
    const logs = [];
    let calls = 0;
    await run(options, {
      homeDir, signal: control.signal,
      log: line => logs.push(line),
      wait: async () => { if (++calls >= 2) control.abort(); },
      fetchImpl: async () => (calls === 0 ? { ok: false, status: 401 } : { ok: true, body: [] }),
    });
    assert.deepStrictEqual(logs, [
      "ntfy subscription returned 401, retrying in 1000ms",
      "ntfy stream ended, retrying in 2000ms",
    ]);
    assert.ok(!logs.join("").includes(options.topic));
  });

  it("keeps the status code when cancelling the rejected body throws", async t => {
    const { homeDir } = runtime(t);
    const control = new AbortController();
    const logs = [];
    let calls = 0;
    await run(options, {
      homeDir, signal: control.signal,
      log: line => logs.push(line),
      wait: async () => { if (++calls >= 2) control.abort(); },
      fetchImpl: async () => (calls === 0
        ? { ok: false, status: 401, body: { cancel: async () => { throw new Error(options.topic); } } }
        : { ok: true, body: [] }),
    });
    assert.strictEqual(logs[0], "ntfy subscription returned 401, retrying in 1000ms");
    assert.ok(!logs.join("").includes(options.topic));
  });

  it("stays quiet when the external signal aborts during forwarding", async t => {
    const { homeDir, setPort } = runtime(t);
    setPort(4200);
    const control = new AbortController();
    const logs = [];
    let calls = 0;
    await run(options, {
      homeDir, signal: control.signal,
      log: line => logs.push(line),
      forward: async () => { control.abort(); return 500; },
      fetchImpl: async () => {
        calls++;
        return { ok: true, body: [Buffer.from(frame("AAAAAAAAAAAA") + frame("BBBBBBBBBBBB"))] };
      },
    });
    assert.strictEqual(calls, 1);
    assert.deepStrictEqual(logs, []);
  });

  it("resets the backoff only after a frame other than open", async t => {
    const { homeDir, setPort } = runtime(t);
    setPort(4200);
    const control = new AbortController();
    const delays = [];
    const logs = [];
    const open = frame("OOOOOOOOOOOO", "working", "open");
    const keep = frame("KKKKKKKKKKKK", "working", "keepalive");
    // Empty body, then open-only bodies: none prove the subscription is live.
    const streams = [[], [open], [open + "not json\n"], [keep]];
    await run(options, {
      homeDir, signal: control.signal,
      log: line => logs.push(line),
      forward: async () => 200,
      wait: async ms => { delays.push(ms); if (delays.length >= streams.length) control.abort(); },
      fetchImpl: async () => ({ ok: true, body: streams[delays.length].map(chunk => Buffer.from(chunk)) }),
    });
    assert.deepStrictEqual(delays, [1000, 2000, 4000, 1000]);
    assert.strictEqual(logs.filter(line => line.includes("retrying")).length, 4, "one log line per reconnect");
    assert.ok(!logs.join("").includes(options.topic));
  });

  it("serializes forwarding within and across chunks and re-reads the port", async t => {
    const { homeDir, setPort } = runtime(t);
    setPort(4200);
    const seen = [];
    const { logs } = await replay(homeDir, [
      [frame("AAAAAAAAAAAA") + frame("BBBBBBBBBBBB", "attention"), frame("CCCCCCCCCCCC", "idle")],
    ], async (port, body) => {
      if (body.state === "working") {
        await new Promise(resolve => setTimeout(resolve, 20));
        setPort(4201);
      }
      seen.push([port, body.state]);
      if (body.state === "attention") throw new Error(options.topic);
      return 200;
    });
    assert.deepStrictEqual(seen, [[4200, "working"], [4201, "attention"], [4201, "idle"]]);
    // One forwarding failure, plus the "stream ended" line for the reconnect.
    assert.strictEqual(logs.length, 2);
    assert.ok(!logs.join("").includes(options.topic));
  });

  it("drops offline messages once and keeps the topic out of logs and session IDs", async t => {
    const { homeDir } = runtime(t);
    const offline = frame("AAAAAAAAAAAA");
    const bodies = [];
    const { logs, cursors } = await replay(homeDir, [
      new Error(options.topic), [offline], [offline + frame("BBBBBBBBBBBB")],
    ], async (_, body) => { bodies.push(body); return 200; });
    assert.strictEqual(bodies.length, 0);
    assert.deepStrictEqual(cursors, [null, null, "AAAAAAAAAAAA"]);
    assert.strictEqual(logs.filter(l => l.includes("offline")).length, 2);
    assert.ok(!logs.join("").includes(options.topic));
    assert.strictEqual(messageToState(JSON.parse(offline), AGENT).session_id, "ntfy");
  });

  it("bounds recent IDs and drops an oversized line through its terminating newline", async t => {
    const { homeDir, setPort } = runtime(t);
    setPort(4200);
    let calls = 0;
    const events = Array.from({ length: 1025 }, (_, i) => frame("A" + String(i).padStart(11, "0")));
    await replay(homeDir, [
      ["a".repeat(65537), frame("XXXXXXXXXXXX"), ...events],
      [events[1024], events[0]],
    ], async () => { calls++; return 200; });
    assert.strictEqual(calls, 1026);
  });

  it("streams and resumes over real HTTP with test-owned loopback endpoints", async t => {
    const { homeDir, setPort } = runtime(t);
    const requests = [];
    const subscriptions = [];
    const stop = frame("AAAAAAAAAAAA", "attention");
    const work = frame("BBBBBBBBBBBB");
    const server = http.createServer(async (req, res) => {
      if (req.method === "GET") {
        subscriptions.push(req.url);
        res.setHeader("Content-Type", "application/x-ndjson");
        if (subscriptions.length === 1) {
          res.write(stop + work.slice(0, 20));
          res.end(work.slice(20) + frame("KKKKKKKKKKKK", "working", "keepalive"));
        } else {
          res.end(stop + frame("CCCCCCCCCCCC", "thinking"));
        }
        return;
      }
      let data = "";
      for await (const chunk of req) data += chunk;
      requests.push([req.method, req.url, JSON.parse(data)]);
      res.end("ok");
    });
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    t.after(() => { server.close(); server.closeAllConnections(); });
    const port = server.address().port;
    setPort(port);
    const control = new AbortController();
    let attempts = 0;
    await run({ ...options, server: "http://127.0.0.1:" + port }, {
      homeDir, signal: control.signal,
      wait: async () => { if (++attempts >= 2) control.abort(); },
    });
    assert.deepStrictEqual(subscriptions, ["/private-topic/json", "/private-topic/json?since=BBBBBBBBBBBB"]);
    assert.deepStrictEqual(requests, [
      ["POST", "/state", { agent_id: AGENT, session_id: "ntfy", session_title: "ntfy", state: "attention", event: "Stop" }],
      ["POST", "/state", { agent_id: AGENT, session_id: "ntfy", session_title: "ntfy", state: "working", event: "PreToolUse" }],
      ["POST", "/state", { agent_id: AGENT, session_id: "ntfy", session_title: "ntfy", state: "thinking", event: "UserPromptSubmit" }],
    ]);
  });
});
