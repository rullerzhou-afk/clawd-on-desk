"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readTranscriptPromptTitle, MAX_SCAN_BYTES } = require("../hooks/codebuddy-session-title");
const { extractPromptTitle, resolveSessionTitle } = require("../hooks/codebuddy-hook");

function fixture(t, lines = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-cb-title-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const sid = "mid-turn-session";
  const projects = path.join(home, ".codebuddy", "projects", "project");
  fs.mkdirSync(projects, { recursive: true });
  const transcript = path.join(projects, sid + ".jsonl");
  fs.writeFileSync(transcript, lines.map(r => JSON.stringify(r)).join("\n") + "\n");
  const payload = { session_id: sid, transcript_path: transcript };
  const options = { homedir: home, env: {} };
  const read = (overrides = {}, extra = {}) => readTranscriptPromptTitle({ ...payload, ...overrides }, extractPromptTitle, { ...options, ...extra });
  return { home, sid, transcript, payload, read };
}

const nativeUser = content => ({ type: "message", role: "user", sessionId: "mid-turn-session", content });

test("a rejected original prompt cannot be replaced by a later safe prompt title", t => {
  const { home, payload } = fixture(t, [nativeUser("secret=" + "x".repeat(40)), nativeUser("later safe input")]);
  assert.deepEqual(resolveSessionTitle({ ...payload, prompt: "later safe input" }, "UserPromptSubmit", {
    homedir: home, env: {},
  }), { title: null, fromPrompt: false });
});

test("a transcript record with an explicit empty or malformed identity cannot name this session", t => {
  const { read, transcript } = fixture(t);
  for (const sessionId of ["", null, 0]) {
    fs.writeFileSync(transcript, [
      { ...nativeUser("wrong session title"), sessionId }, nativeUser("actual session title"),
    ].map(JSON.stringify).join("\n") + "\n");
    assert.equal(read(), "actual session title");
  }
});

test("a link replacement between path validation and open cannot read outside the projects directory", {
  skip: process.platform === "win32" ? "requires POSIX symlinks" : false,
}, t => {
  const { home, read, transcript } = fixture(t, [nativeUser("owned title")]);
  const outside = path.join(home, "mid-turn-session.jsonl");
  fs.writeFileSync(outside, JSON.stringify(nativeUser("outside private data")) + "\n");
  const fsApi = { ...fs, statSync(file, options) {
    const stat = fs.statSync(file, options);
    if (file === fs.realpathSync(transcript)) {
      fs.unlinkSync(transcript);
      fs.symlinkSync(outside, transcript);
    }
    return stat;
  } };
  assert.equal(read({}, { fs: fsApi }), null);
});

test("a missing Windows path-stat device id still reads the same file", t => {
  const { read } = fixture(t, [nativeUser("owned title")]);
  const fsApi = { ...fs, statSync(file, options) {
    const stat = fs.statSync(file, options);
    stat.dev = 0n;
    return stat;
  } };
  assert.equal(read({}, { fs: fsApi }), process.platform === "win32" ? "owned title" : null);
});

test("a missing Windows device id cannot admit a replacement descriptor", t => {
  const { home, read } = fixture(t, [nativeUser("owned title")]);
  const outside = path.join(home, "mid-turn-session.jsonl");
  fs.writeFileSync(outside, JSON.stringify(nativeUser("outside private data")) + "\n");
  const fsApi = { ...fs, statSync(file, options) {
    const stat = fs.statSync(file, options);
    stat.dev = 0n;
    return stat;
  }, openSync(_file, flags) { return fs.openSync(outside, flags); } };
  assert.equal(read({}, { fs: fsApi }), null);
});

test("missing device and file ids cannot authorize a transcript read", t => {
  const { read } = fixture(t, [nativeUser("owned title")]);
  const fsApi = { ...fs };
  for (const method of ["statSync", "fstatSync"]) {
    fsApi[method] = (...args) => {
      const stat = fs[method](...args);
      stat.dev = 0n;
      stat.ino = 0n;
      return stat;
    };
  }
  assert.equal(read({}, { fs: fsApi }), null);
});


test("CLI local-command transcript records do not replace the real question", t => {
  const { read } = fixture(t, [
    nativeUser([{ type: "input_text", text: '<system-reminder data-role="command-caveat">local command bookkeeping</system-reminder>' }]),
    nativeUser([{ type: "input_text", text: "<command-name>/model</command-name>" }]),
    nativeUser([{ type: "input_text", text: "<local-command-stdout>Switch model to hy4flash</local-command-stdout>" }]),
    nativeUser([{ type: "input_text", text: "<local-command-stderr>command diagnostic</local-command-stderr>" }]),
    nativeUser([{ type: "input_text", text: "who you are?" }]),
    nativeUser([{ type: "input_text", text: "later question" }]),
  ]);
  assert.equal(read(), "who you are?");
});

test("typed CLI command wrappers are ignored in plain-text transcripts and direct prompts too", t => {
  const { read } = fixture(t, [
    { type: "user", message: { content: "<command-name>/model</command-name>" } },
    { type: "user", message: { content: "<local-command-stdout>model changed</local-command-stdout>" } },
    { type: "user", message: { content: "/my-skill evaluate this project" } },
  ]);
  assert.equal(read(), "/my-skill evaluate this project");
  for (const prompt of ["<command-name>/model</command-name>", "<local-command-stdout>model changed</local-command-stdout>"]) {
    assert.equal(extractPromptTitle(prompt), null);
  }
});


test("late IDE hook reads the original user input and skips runtime instruction blocks", t => {
  const { read } = fixture(t, [
    { type: "session-meta", contextWindow: 200000 },
    nativeUser([
      { type: "input_text", text: '<system-reminder data-role="sandbox-context">internal instructions</system-reminder>' },
      { type: "input_image", image_url: "private-image" },
      { type: "input_text", text: "\n  排查 CPU 峰值\n并检查内存" },
    ]),
    nativeUser([{ type: "input_text", text: "later follow-up" }]),
  ]);
  assert.equal(read(), "排查 CPU 峰值");
});

test("CLI transcript text is supported while tool results and synthetic messages are ignored", t => {
  const { read } = fixture(t, [
    { type: "user", message: { content: [{ type: "tool_result", content: "tool output" }] } },
    { type: "user", isMeta: true, message: { content: "internal note" } },
    { type: "user", isCompactSummary: true, message: { content: "compaction summary" } },
    { type: "user", sessionId: "mid-turn-session", message: { content: "first CLI prompt" } },
  ]);
  assert.equal(read(), "first CLI prompt");
});

test("another conversation's records cannot supply the title", t => {
  const { read } = fixture(t, [
    { ...nativeUser("wrong title"), sessionId: "another-session" },
    nativeUser("right title"),
  ]);
  assert.equal(read(), "right title");
  assert.equal(read({ session_id: "another-session" }), null);
});

test("secret-looking first input is rejected before truncation without using a later input", t => {
  const { read } = fixture(t, [nativeUser("public words ".repeat(10) + "password=hidden"), nativeUser("later safe input")]);
  assert.equal(read(), null);
});

test("BOM and a final line without newline are supported; partial JSON fails softly", t => {
  const { read, transcript } = fixture(t);
  fs.writeFileSync(transcript, "\uFEFF" + JSON.stringify(nativeUser("中文标题 😀")));
  assert.equal(read(), "中文标题 😀");
  fs.writeFileSync(transcript, '{"type":"message","role":"user","content":"unfinished');
  assert.equal(read(), null);
});

test("head scan stops at the byte budget, without reading a huge assistant message", t => {
  const { read, transcript } = fixture(t);
  fs.writeFileSync(transcript, JSON.stringify({ type: "message", role: "assistant", content: "x".repeat(MAX_SCAN_BYTES + 300) }) + "\n" + JSON.stringify(nativeUser("too far")));
  let readBytes = 0;
  const fsApi = { ...fs, readSync(...args) { const n = fs.readSync(...args); readBytes += n; return n; } };
  assert.equal(read({}, { fs: fsApi }), null);
  assert.equal(readBytes, MAX_SCAN_BYTES);
});

test("the normal head read stops after one small chunk and does not scan the tail", t => {
  const { read, transcript } = fixture(t, [nativeUser("small initial prompt")]);
  fs.appendFileSync(transcript, "x".repeat(MAX_SCAN_BYTES * 4));
  let readBytes = 0;
  const fsApi = { ...fs, readSync(...args) { const n = fs.readSync(...args); readBytes += n; return n; } };
  assert.equal(read({}, { fs: fsApi }), "small initial prompt");
  assert.equal(readBytes, 32 * 1024);
});

test("paths outside CodeBuddy projects, including symlink escapes, cannot be read", { skip: process.platform === "win32" }, t => {
  const { read, home, transcript } = fixture(t, [nativeUser("owned")]);
  const outside = path.join(home, "mid-turn-session.jsonl");
  fs.writeFileSync(outside, JSON.stringify(nativeUser("unrelated private data")) + "\n");
  assert.equal(read({ transcript_path: outside }), null);
  fs.unlinkSync(transcript);
  fs.symlinkSync(outside, transcript);
  assert.equal(read(), null);
});

test("missing files can be retried and custom absolute CodeBuddy roots are supported", t => {
  const { read, home, transcript } = fixture(t, [nativeUser("custom root title")]);
  assert.equal(read({}, { env: { CODEBUDDY_CONFIG_DIR: "relative" } }), null);
  assert.equal(read({}, { env: { CODEBUDDY_CONFIG_DIR: path.join(home, ".codebuddy") } }), "custom root title");
  fs.unlinkSync(transcript);
  assert.equal(read(), null);
  fs.writeFileSync(transcript, JSON.stringify(nativeUser("retry title")));
  assert.equal(read(), "retry title");
});
