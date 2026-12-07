"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { randomUUID } = require("node:crypto");
const { ClaudeDesktopMonitor } = require("../agents/claude-desktop-monitor");

const line = text => "2026-12-07 01:17:03 [info] " + text + "\r\n";
const change = (sid, transition) => line("[Lifecycle] Session " + sid + ": " + transition);
const running = sid => change(sid, "initializing → running");
const done = sid => line("[Result] Turn succeeded for session " + sid);
const merge = (sid, count) => line("Merging " + count + " buffered message(s) not yet on disk for session " + sid);

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "clawd-desktop-"));
  const log = path.join(root, "logs", "main.log");
  await fs.mkdir(path.dirname(log));
  const account = [randomUUID(), randomUUID()];
  const sid = "local_" + randomUUID();
  const events = [];
  const metas = [];
  const monitor = new ClaudeDesktopMonitor((sid, state, event, meta) => {
    events.push([sid, state, event]);
    metas.push(meta);
  }, { roots: [root], intervalMs: 60000 });
  t.after(async () => {
    monitor.stop();
    await fs.rm(root, { recursive: true, force: true });
  });
  async function metadata(id = sid, type = "local-agent-mode-sessions", content = "opaque") {
    const dir = path.join(root, type, ...account);
    await fs.mkdir(dir, { recursive: true });
    // Admission must work without parseable metadata (content defaults opaque).
    await fs.writeFile(path.join(dir, id + ".json"), content);
  }
  async function append(data) {
    await fs.appendFile(log, data);
    await monitor.poll();
  }
  return { sid, log, events, metas, monitor, metadata, append };
}

test("forwards only the Cowork conversation title, re-read when a turn succeeds", async t => {
  const { sid, events, metas, monitor, metadata, append } = await fixture(t);
  const other = "local_" + randomUUID();
  await metadata(sid, undefined, JSON.stringify({
    title: "Untitled", initialMessage: "secret prompt", userSelectedFolders: ["D:\\private"],
  }));
  await metadata(other, undefined, "{not json");
  await monitor.start();
  await append(running(sid) + running(other));
  await metadata(sid, undefined, JSON.stringify({ title: "整理季度报表", initialMessage: "secret prompt" }));
  await append(done(sid) + done(other));
  assert.deepEqual(events, [
    [sid, "working", "CoworkRunning"], [other, "working", "CoworkRunning"],
    [sid, "attention", "Stop"], [other, "attention", "Stop"],
  ]);
  assert.deepEqual(metas, [{ title: "Untitled" }, {}, { title: "整理季度报表" }, {}]);
});

test("accepts verified live Cowork turns, updates on new progress, suppresses Code and old history", async t => {
  const { sid, log, events, monitor, metadata, append } = await fixture(t);
  const code = "local_" + randomUUID();
  await metadata();
  await metadata(code, "claude-code-sessions");
  await fs.writeFile(log, running(sid) + done(sid));
  await monitor.start();
  assert.deepEqual(events, []);
  await append(running(code) + done(code) + merge(sid, 1));
  await append(running(sid) + merge(sid, 3) + merge(sid, 3) + done(sid) + change(sid, "running → idle"));
  assert.deepEqual(events, [
    [sid, "working", "CoworkRunning"], [sid, "working", "CoworkProgress"], [sid, "attention", "Stop"],
  ]);
});

test("finds newly created logs, buffers split UTF-8, and retries delayed identity", async t => {
  const { sid, events, monitor, metadata, append } = await fixture(t);
  await monitor.start();
  const record = Buffer.from(running(sid));
  const split = record.indexOf(Buffer.from("→")) + 1;
  await append(record.subarray(0, split));
  await append(record.subarray(split));
  assert.deepEqual(events, []);
  await metadata();
  await monitor.poll();
  await append(change(sid, "running → stopping") + change(sid, "stopping → idle") + done(sid));
  assert.deepEqual(events, [[sid, "working", "CoworkRunning"], [sid, "idle", "Interrupt"]]);
});

test("handles replacement, copy-truncation, process shutdown and re-enable", async t => {
  const { sid, log, events, monitor, metadata, append } = await fixture(t);
  await metadata();
  await monitor.start();
  await append(running(sid));
  await fs.rename(log, log + ".1");
  await append(running(sid));
  await fs.writeFile(log, "unrelated".repeat(60) + "\n" + running(sid));
  await monitor.poll();
  await append(line("Running onQuitCleanup: lam-session-stop-all"));
  monitor.stop();
  await fs.appendFile(log, running(sid));
  await monitor.start();
  await append(done(sid));
  assert.deepEqual(events.map(e => e[2]), [
    "CoworkRunning", "Interrupt", "CoworkRunning", "Interrupt", "CoworkRunning", "Interrupt",
  ]);
});

test("in-flight read cannot publish after disabling", async t => {
  const { sid, log, events, monitor, metadata } = await fixture(t);
  await metadata();
  await monitor.start();
  await fs.writeFile(log, running(sid));
  const reading = monitor.poll();
  monitor.stop();
  await reading;
  await monitor.start();
  assert.deepEqual(events, []);
});

test("detects a same-size log rewrite before any further append", async t => {
  const { sid, log, events, monitor, metadata, append } = await fixture(t);
  const other = "local_" + randomUUID();
  await metadata();
  await metadata(other);
  await monitor.start();
  await append(running(sid));
  await fs.writeFile(log, running(other));
  const later = new Date(Date.now() + 2000);
  await fs.utimes(log, later, later);
  await monitor.poll();
  assert.deepEqual(events, [
    [sid, "working", "CoworkRunning"], [sid, "idle", "Interrupt"], [other, "working", "CoworkRunning"],
  ]);
});
