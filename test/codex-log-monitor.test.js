const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const os = require("os");
const CodexLogMonitor = require("../agents/codex-log-monitor");
const { readStats, toNumberStats } = require("../hooks/file-identity");
const codexConfig = require("../agents/codex");

// Helper: create a temp session dir with today's date structure
function makeTempSessionDir() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-test-"));
  const now = new Date();
  const dateDir = path.join(
    tmpDir,
    String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0")
  );
  fs.mkdirSync(dateDir, { recursive: true });
  return { tmpDir, dateDir };
}

// Helper: create a config pointing to our temp dir
function makeConfig(tmpDir) {
  return {
    ...codexConfig,
    logConfig: { ...codexConfig.logConfig, sessionDir: tmpDir, pollIntervalMs: 100 },
  };
}

const TEST_FILENAME = "rollout-2026-03-25T15-10-51-019d23d4-f1a9-7633-b9c7-758327137228.jsonl";
const EXPECTED_SID = "codex:019d23d4-f1a9-7633-b9c7-758327137228";
const DESKTOP_TURN_FILENAME = "rollout-2026-09-01T09-35-17-01a04e10-d510-7be1-9577-ba8145e64c2c_01a05a9b-3a56-7af3-b0c3-d599832f7b06.jsonl";
const EXPECTED_DESKTOP_TURN_SID = "codex:01a04e10-d510-7be1-9577-ba8145e64c2c";

function uniqueRolloutName(index) {
  return `rollout-2026-03-25T15-10-51-${String(index).padStart(8, "0")}-f1a9-7633-b9c7-758327137228.jsonl`;
}

describe("CodexLogMonitor", () => {
  let tmpDir, dateDir, monitor;

  beforeEach(() => {
    const dirs = makeTempSessionDir();
    tmpDir = dirs.tmpDir;
    dateDir = dirs.dateDir;
  });

  afterEach(() => {
    if (monitor) monitor.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("PR #1196 follow-up: reads rollouts from both Codex homes without opening auth or token files", (t) => {
    const companyHome = path.join(tmpDir, "company-home");
    const companySessions = path.join(companyHome, "sessions");
    const companyDay = new Date();
    const companyDateDir = path.join(
      companySessions,
      String(companyDay.getFullYear()),
      String(companyDay.getMonth() + 1).padStart(2, "0"),
      String(companyDay.getDate()).padStart(2, "0")
    );
    fs.mkdirSync(companyDateDir, { recursive: true });
    const rollout = '{"type":"session_meta","payload":{"cwd":"/tmp"}}\n';
    const rolloutPaths = [path.join(dateDir, TEST_FILENAME), path.join(companyDateDir, DESKTOP_TURN_FILENAME)];
    for (const file of rolloutPaths) fs.writeFileSync(file, rollout);
    for (const home of [tmpDir, companyHome]) {
      fs.writeFileSync(path.join(home, "auth.json"), '{"access_token":"must-not-read"}');
      fs.writeFileSync(path.join(home, "tokens.json"), '{"secret":"must-not-read"}');
    }
    const accessed = [];
    const originalOpen = fs.openSync;
    const originalReadFile = fs.readFileSync;
    t.mock.method(fs, "openSync", function trackedOpen(file, ...args) {
      accessed.push(String(file));
      return originalOpen.call(fs, file, ...args);
    });
    t.mock.method(fs, "readFileSync", function trackedRead(file, ...args) {
      accessed.push(String(file));
      return originalReadFile.call(fs, file, ...args);
    });
    const monitors = [
      new CodexLogMonitor(makeConfig(tmpDir), () => {}),
      new CodexLogMonitor(makeConfig(companySessions), () => {}),
    ];
    try {
      monitors.forEach((instance) => instance.start());
      for (const file of rolloutPaths) assert.ok(accessed.includes(file), `rollout was not read: ${file}`);
      assert.equal(accessed.some((file) =>
        ["auth.json", "tokens.json"].includes(path.basename(file))), false,
      "neither profile scanner may open auth or token data");
    } finally {
      monitors.forEach((instance) => instance.stop());
    }
  });

  it("should extract session ID from filename", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, '{"type":"session_meta","payload":{"cwd":"/tmp"}}\n');

    const config = makeConfig(tmpDir);
    monitor = new CodexLogMonitor(config, (sid, state) => {
      assert.strictEqual(sid, EXPECTED_SID);
      assert.strictEqual(state, "idle");
      done();
    });
    monitor.start();
  });

  it("extracts the parent thread from a Codex Desktop turn-suffixed rollout filename", () => {
    const testFile = path.join(dateDir, DESKTOP_TURN_FILENAME);
    fs.writeFileSync(testFile, JSON.stringify({
      type: "session_meta",
      payload: {
        session_id: "01a04e10-d510-7be1-9577-ba8145e64c2c",
        cwd: "C:\\GitRepos\\clawd-on-desk",
        originator: "Codex Desktop",
        source: "vscode",
      },
    }) + "\n");

    const config = makeConfig(tmpDir);
    const events = [];
    monitor = new CodexLogMonitor(config, (sid, state) => events.push({ sid, state }));
    monitor._pollFile(testFile, path.basename(testFile));

    assert.deepStrictEqual(events, [{ sid: EXPECTED_DESKTOP_TURN_SID, state: "idle" }]);
  });

  it("should map session_meta to idle", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, '{"type":"session_meta","payload":{"cwd":"/projects/foo"}}\n');

    const config = makeConfig(tmpDir);
    monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
      assert.strictEqual(state, "idle");
      assert.strictEqual(extra.cwd, "/projects/foo");
      done();
    });
    monitor.start();
  });

  it("emits Codex Desktop session metadata from session_meta records", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, JSON.stringify({
      type: "session_meta",
      payload: {
        cwd: "/projects/foo",
        originator: "codex_work_desktop",
        source: "vscode",
      },
    }) + "\n");

    const config = makeConfig(tmpDir);
    const events = [];
    monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
      events.push({ sid, state, event, extra });
    });

    monitor._pollFile(testFile, path.basename(testFile));

    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].sid, EXPECTED_SID);
    assert.strictEqual(events[0].state, "idle");
    assert.strictEqual(events[0].extra.cwd, "/projects/foo");
    assert.strictEqual(events[0].extra.codexOriginator, "codex_work_desktop");
    assert.strictEqual(events[0].extra.codexSource, "vscode");
  });

  it("emits request_user_input and closes only the matching call", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/foo", source: "cli" } }),
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { total_tokens: 24846 },
            model_context_window: 258400,
          },
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_question",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [
            { label: "A", description: "First" },
            { label: "B", description: "Second" },
          ] }] }),
        },
      }),
    ].join("\n") + "\n");

    const requests = [];
    const resolved = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
      onUserInputResolved: (...args) => resolved.push(args),
    });
    monitor._findCodexWriterPid = () => null;
    monitor._pollFile(testFile, path.basename(testFile));

    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0][0], EXPECTED_SID);
    assert.strictEqual(requests[0][1].callId, "call_question");
    assert.deepStrictEqual(requests[0][2].contextUsage, {
      used: 24846,
      limit: 258400,
      percent: 10,
      source: "codex",
    });
    assert.strictEqual(requests[0][2].cwd, "/projects/foo");

    fs.appendFileSync(testFile, JSON.stringify({
      type: "response_item",
      payload: { type: "function_call_output", call_id: "unrelated", output: "{}" },
    }) + "\n");
    monitor._pollFile(testFile, path.basename(testFile));
    assert.deepStrictEqual(resolved, []);

    fs.appendFileSync(testFile, JSON.stringify({
      type: "response_item",
      payload: { type: "function_call_output", call_id: "call_question", output: "{}" },
    }) + "\n");
    monitor._pollFile(testFile, path.basename(testFile));
    assert.deepStrictEqual(resolved, [[EXPECTED_SID, "call_question", { source: "function-call-output", turnId: null, recapOccurredAt: null, userInputReplay: true }]]);
  });

  it("keeps request_user_input_async open across accepted ack and task_complete until user replies", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/foo", source: "desktop" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input_async",
          call_id: "call_async_q",
          arguments: JSON.stringify({
            questions: [{ title: "Which option next?", options: ["Option A", "Option B"] }],
          }),
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "function_call_output", call_id: "call_async_q", output: "{\"accepted\":true}" },
      }),
    ].join("\n") + "\n");

    const requests = [];
    const resolved = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
      onUserInputResolved: (...args) => resolved.push(args),
    });
    monitor._findCodexWriterPid = () => null;
    monitor._pollFile(testFile, path.basename(testFile));

    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0][1].callId, "call_async_q");
    assert.strictEqual(requests[0][1].questions[0].question, "Which option next?");
    assert.deepStrictEqual(requests[0][1].questions[0].options, [
      { label: "Option A", description: "" },
      { label: "Option B", description: "" },
    ]);
    assert.deepStrictEqual(resolved, []);

    fs.appendFileSync(testFile, JSON.stringify({
      type: "event_msg",
      payload: { type: "task_complete", last_agent_message: "Choose above." },
    }) + "\n");
    monitor._pollFile(testFile, path.basename(testFile));
    assert.deepStrictEqual(resolved, []);

    // Injected system/harness user-role records must not dismiss an open async card.
    fs.appendFileSync(testFile, [
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>\n<cwd>/projects/foo</cwd>\n</environment_context>" }] },
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions for /projects/foo" }] },
      }),
    ].join("\n") + "\n");
    monitor._pollFile(testFile, path.basename(testFile));
    assert.deepStrictEqual(resolved, []);

    // Real ChatGPT Desktop user reply arrives as response_item:message role:"user".
    fs.appendFileSync(testFile, JSON.stringify({
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Option A" }] },
    }) + "\n");
    monitor._pollFile(testFile, path.basename(testFile));
    assert.strictEqual(resolved.length, 1);
    assert.strictEqual(resolved[0][0], EXPECTED_SID);
    assert.strictEqual(resolved[0][1], "call_async_q");
    assert.strictEqual(resolved[0][2].source, "user-message");
  });

  it("clears only async user input on task_started while preserving sync request_user_input", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/foo", source: "desktop" } }),
    ].join("\n") + "\n");

    const requests = [];
    const resolved = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
      onUserInputResolved: (...args) => resolved.push(args),
    });
    monitor._findCodexWriterPid = () => null;
    monitor._pollFile(testFile, path.basename(testFile));

    fs.appendFileSync(testFile, [
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_sync_keep",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Sync", question: "Keep me?", options: [] }] }),
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input_async",
          call_id: "call_async_clear",
          arguments: JSON.stringify({ questions: [{ title: "Clear me on new turn?", options: ["Yes"] }] }),
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "function_call_output", call_id: "call_async_clear", output: "{\"accepted\":true}" },
      }),
      JSON.stringify({
        type: "event_msg",
        payload: { type: "task_started", turn_id: "turn_next" },
      }),
    ].join("\n") + "\n");
    monitor._pollFile(testFile, path.basename(testFile));

    assert.strictEqual(requests.length, 2);
    assert.deepStrictEqual(
      resolved.map((entry) => [entry[1], entry[2].source]),
      [["call_async_clear", "turn-started"]]
    );
  });

  it("recovers unanswered request_user_input_async across accepted ack and task_complete, and skips answered ones", () => {
    const staleOpenFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(staleOpenFile, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/foo", source: "desktop" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input_async",
          call_id: "call_async_recover",
          arguments: JSON.stringify({ questions: [{ title: "Still waiting?", options: ["A", "B"] }] }),
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "function_call_output", call_id: "call_async_recover", output: "{\"accepted\":true}" },
      }),
      JSON.stringify({
        type: "event_msg",
        payload: { type: "task_complete", last_agent_message: "Waiting on user." },
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context></environment_context>" }] },
      }),
    ].join("\n") + "\n");
    const oldTime = new Date(Date.now() - 600000);
    fs.utimesSync(staleOpenFile, oldTime, oldTime);

    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {});
    monitor._findCodexWriterPid = () => null;
    const recovered = monitor._recoverStalePendingUserInput(staleOpenFile, path.basename(staleOpenFile));
    assert.ok(recovered);
    assert.strictEqual(recovered.pendingUserInputs.has("call_async_recover"), true);
    assert.strictEqual(recovered.pendingUserInputs.get("call_async_recover").questions[0].question, "Still waiting?");

    // Once a real user reply follows, tail recovery must not resurrect the card.
    fs.appendFileSync(staleOpenFile, JSON.stringify({
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "A" }] },
    }) + "\n");
    fs.utimesSync(staleOpenFile, oldTime, oldTime);

    const monitor2 = new CodexLogMonitor(makeConfig(tmpDir), () => {});
    monitor2._findCodexWriterPid = () => null;
    const recoveredAfterReply = monitor2._recoverStalePendingUserInput(
      staleOpenFile,
      path.basename(staleOpenFile)
    );
    assert.strictEqual(recoveredAfterReply, null);
  });

  it("dismisses request_user_input_async on non-accepted output or turn_aborted", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/foo", source: "desktop" } }),
    ].join("\n") + "\n");

    const requests = [];
    const resolved = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
      onUserInputResolved: (...args) => resolved.push(args),
    });
    monitor._findCodexWriterPid = () => null;
    monitor._pollFile(testFile, path.basename(testFile));

    fs.appendFileSync(testFile, [
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input_async",
          call_id: "call_async_rejected",
          arguments: JSON.stringify({ questions: [{ title: "Rejected?", options: ["Yes"] }] }),
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "function_call_output", call_id: "call_async_rejected", output: "{\"accepted\":false}" },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input_async",
          call_id: "call_async_aborted",
          arguments: JSON.stringify({ questions: [{ title: "Aborted?", options: ["Yes"] }] }),
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "function_call_output", call_id: "call_async_aborted", output: "{\"accepted\":true}" },
      }),
      JSON.stringify({
        type: "event_msg",
        payload: { type: "turn_aborted" },
      }),
    ].join("\n") + "\n");
    monitor._pollFile(testFile, path.basename(testFile));

    assert.strictEqual(requests.length, 2);
    assert.deepStrictEqual(
      resolved.map((entry) => [entry[1], entry[2].source]),
      [
        ["call_async_rejected", "function-call-output"],
        ["call_async_aborted", "turn-terminal"],
      ]
    );
  });

  it("does not flash a request_user_input already resolved before initial attach", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_done",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "function_call_output", call_id: "call_done", output: "{}" },
      }),
    ].join("\n") + "\n");
    const requests = [];
    const resolved = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
      onUserInputResolved: (...args) => resolved.push(args),
    });
    monitor._pollFile(testFile, path.basename(testFile));
    assert.deepStrictEqual(requests, []);
    assert.deepStrictEqual(resolved, []);
  });

  it("recovers a still-open request_user_input from an old (>5min mtime) untracked file on startup", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({
        type: "session_meta",
        payload: {
          cwd: "/projects/foo",
          originator: "Codex Desktop",
          source: "vscode",
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_stale_pending",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
    ].join("\n") + "\n");
    const oldTime = new Date(Date.now() - 600000); // 10 minutes ago
    fs.utimesSync(testFile, oldTime, oldTime);

    const requests = [];
    let classifierRegistrations = 0;
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
      classifier: {
        registerSession() {
          classifierRegistrations += 1;
          return "root";
        },
      },
    });
    monitor.start();

    setTimeout(() => {
      assert.strictEqual(requests.length, 1);
      assert.strictEqual(requests[0][0], EXPECTED_SID);
      assert.strictEqual(requests[0][1].callId, "call_stale_pending");
      assert.strictEqual(requests[0][2].cwd, "/projects/foo");
      assert.strictEqual(requests[0][2].codexOriginator, "Codex Desktop");
      assert.strictEqual(requests[0][2].codexSource, "vscode");
      assert.strictEqual(classifierRegistrations, 1, "validated stale pending recovery must classify once");
      done();
    }, 300);
  });

  it("preserves metadata and classifies once in direct stale-pending recovery", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({
        type: "session_meta",
        payload: {
          cwd: "/projects/direct-stale",
          originator: "Codex Desktop",
          source: "vscode",
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_direct_stale",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
    ].join("\n") + "\n");
    const oldTime = new Date(Date.now() - 600000);
    fs.utimesSync(testFile, oldTime, oldTime);

    let classifierRegistrations = 0;
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      classifier: {
        registerSession() {
          classifierRegistrations += 1;
          return "root";
        },
      },
    });
    const recovered = monitor._recoverStalePendingUserInput(testFile, path.basename(testFile));

    assert.ok(recovered);
    assert.strictEqual(recovered.cwd, "/projects/direct-stale");
    assert.strictEqual(recovered.codexOriginator, "Codex Desktop");
    assert.strictEqual(recovered.codexSource, "vscode");
    assert.ok(recovered.pendingUserInputs.has("call_direct_stale"));
    assert.strictEqual(classifierRegistrations, 1);
  });

  it("classifies direct recent recovery once with session_meta inside or outside the tail", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const timestamp = new Date().toISOString();
    const sessionMetaLine = JSON.stringify({
      timestamp,
      type: "session_meta",
      payload: {
        cwd: "/projects/direct-recent",
        originator: "Codex Desktop",
        source: "vscode",
      },
    });
    const activeLine = JSON.stringify({
      timestamp,
      type: "event_msg",
      payload: { type: "task_started" },
    });
    let classifierRegistrations = 0;
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      classifier: {
        registerSession() {
          classifierRegistrations += 1;
          return "root";
        },
      },
    });

    fs.writeFileSync(testFile, sessionMetaLine + "\n" + activeLine + "\n");
    let recovered = monitor._recoverStalePendingUserInput(testFile, path.basename(testFile));
    assert.ok(recovered);
    assert.strictEqual(recovered.codexOriginator, "Codex Desktop");
    assert.strictEqual(recovered.codexSource, "vscode");
    assert.strictEqual(classifierRegistrations, 1, "small tail must use its session_meta exactly once");

    classifierRegistrations = 0;
    const fillerLine = JSON.stringify({ type: "response_item", payload: { type: "message", text: "x".repeat(2 * 1024 * 1024) } });
    fs.writeFileSync(testFile, sessionMetaLine + "\n" + fillerLine + "\n" + activeLine + "\n");
    recovered = monitor._recoverStalePendingUserInput(testFile, path.basename(testFile));
    assert.ok(recovered);
    assert.strictEqual(recovered.codexOriginator, "Codex Desktop");
    assert.strictEqual(recovered.codexSource, "vscode");
    assert.strictEqual(classifierRegistrations, 1, "head outside the tail must use the explicit metadata exactly once");
  });

  it("does not recover an old untracked file whose request_user_input was already resolved", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_stale_done",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "function_call_output", call_id: "call_stale_done", output: "{}" },
      }),
    ].join("\n") + "\n");
    const oldTime = new Date(Date.now() - 600000);
    fs.utimesSync(testFile, oldTime, oldTime);

    const requests = [];
    let anyState = false;
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => { anyState = true; }, {
      onUserInputRequest: (...args) => requests.push(args),
    });
    monitor.start();

    setTimeout(() => {
      assert.deepStrictEqual(requests, []);
      assert.strictEqual(anyState, false, "an already-resolved old file must stay untracked, not just card-less");
      done();
    }, 300);
  });

  it("recovers and routes fresh Spark quota from an active Windows rollout whose mtime stayed old", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const timestamp = new Date().toISOString();
    const resetAt = Math.floor((Date.now() + 60 * 60 * 1000) / 1000);
    fs.writeFileSync(testFile, [
      JSON.stringify({ timestamp, type: "session_meta", payload: { cwd: "/projects/live-frozen-mtime" } }),
      JSON.stringify({
        timestamp,
        type: "turn_context",
        payload: { model: "gpt-5.3-codex-spark", effort: "low" },
      }),
      JSON.stringify({
        timestamp,
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            primary: {
              used_percent: 0,
              window_minutes: 10080,
              resets_at: resetAt,
            },
          },
        },
      }),
    ].join("\n") + "\n");
    const frozenTime = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(testFile, frozenTime, frozenTime);

    const states = [];
    let classifierRegistrations = 0;
    const classifier = {
      registerSession() {
        classifierRegistrations += 1;
        return "unknown";
      },
    };
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event, extra) => {
      states.push({ sid, state, event, extra });
    }, { classifier });
    monitor.start();

    setTimeout(() => {
      const quotaEvent = states.find((entry) => entry.event === "event_msg:token_count");
      assert.ok(quotaEvent, "fresh embedded activity must override a frozen old mtime");
      assert.strictEqual(quotaEvent.sid, EXPECTED_SID);
      assert.strictEqual(quotaEvent.extra.cwd, "/projects/live-frozen-mtime");
      assert.strictEqual(quotaEvent.extra.codexQuota, undefined);
      assert.strictEqual(quotaEvent.extra.codexSparkQuota.codexWeekly.usedPercent, 0);
      assert.ok(monitor._tracked.has(testFile), "the recovered active file must stay tracked");
      assert.strictEqual(classifierRegistrations, 1, "validated recent recovery must classify once");
      done();
    }, 300);
  });

  it("only sweeps for stale pending questions once, on the first poll after start", (_, done) => {
    const requests = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
    });
    monitor.start();

    setTimeout(() => {
      // Drop in an old, untracked file with a pending question AFTER the
      // startup sweep already ran — this must not be recovered. Only the
      // one-time sweep at start() is allowed to look past the active window.
      const testFile = path.join(dateDir, TEST_FILENAME);
      fs.writeFileSync(testFile, JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_too_late",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }) + "\n");
      const oldTime = new Date(Date.now() - 600000);
      fs.utimesSync(testFile, oldTime, oldTime);

      setTimeout(() => {
        assert.deepStrictEqual(requests, [], "a file that only appears after the startup sweep must not be recovered");
        done();
      }, 300);
    }, 150);
  });

  it("recovers a pending request whose own timestamp is stale even though the file's mtime is fresh (token_count refresh)", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const oldTimestamp = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    fs.writeFileSync(testFile, JSON.stringify({
      type: "response_item",
      timestamp: oldTimestamp,
      payload: {
        type: "function_call",
        name: "request_user_input",
        call_id: "call_fresh_mtime_stale_ts",
        arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
      },
    }) + "\n");
    // File was just written — mtime is "now", well inside BACKFILL_GRACE_MS,
    // so this attaches in LIVE mode (backfilling=false) despite the stale
    // embedded timestamp on the only line it contains.

    const requests = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
    });
    monitor._pollFile(testFile, path.basename(testFile));

    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0][1].callId, "call_fresh_mtime_stale_ts");
  });

  it("recovering a stale pending question does not replay the file's ordinary historical state", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/stale" } }),
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      '{"type":"event_msg","payload":{"type":"task_complete"}}',
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_amid_history",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
    ].join("\n") + "\n");
    const oldTime = new Date(Date.now() - 600000);
    fs.utimesSync(testFile, oldTime, oldTime);

    const states = [];
    const requests = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event) => {
      states.push({ state, event });
    }, {
      onUserInputRequest: (...args) => requests.push(args),
    });
    monitor.start();

    setTimeout(() => {
      assert.strictEqual(requests.length, 1);
      assert.strictEqual(requests[0][1].callId, "call_amid_history");
      assert.deepStrictEqual(states, [], "task_started/task_complete history must stay silent, only the pending question surfaces");
      done();
    }, 300);
  });

  it("backfill seeds account quota even when a recovered root question suppresses the state snapshot", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const timestamp = new Date().toISOString();
    const resetAt = Math.floor((Date.now() + 60 * 60 * 1000) / 1000);
    fs.writeFileSync(testFile, [
      JSON.stringify({ timestamp, type: "session_meta", payload: { cwd: "/projects/pending-quota" } }),
      JSON.stringify({ timestamp, type: "event_msg", payload: { type: "task_started" } }),
      JSON.stringify({
        timestamp,
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            primary: { used_percent: 12, resets_at: resetAt },
          },
        },
      }),
      JSON.stringify({
        timestamp,
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex_bengalfox",
            limit_name: "GPT-5.3-Codex-Spark",
            primary: { used_percent: 7, window_minutes: 10080, resets_at: resetAt },
          },
        },
      }),
      JSON.stringify({
        timestamp,
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_pending_quota",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
    ].join("\n") + "\n");
    const oldTime = new Date(Date.now() - 60000);
    fs.utimesSync(testFile, oldTime, oldTime);

    const states = [];
    const requests = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event, extra) => {
      states.push({ sid, state, event, extra });
    }, {
      onUserInputRequest: (...args) => requests.push(args),
    });
    monitor._pollFile(testFile, path.basename(testFile));

    assert.strictEqual(requests.length, 1);
    assert.strictEqual(states.length, 1, "only quota metadata should emit beside the question card");
    assert.strictEqual(states[0].event, "event_msg:token_count");
    assert.strictEqual(states[0].state, "idle");
    assert.strictEqual(states[0].extra.codexQuota.codexFiveHour.usedPercent, 12);
    assert.strictEqual(states[0].extra.codexSparkQuota.codexWeekly.usedPercent, 7);
  });

  it("keeps a subagent's normal headless backfill snapshot when it has a pending question within the active window", (_, done) => {
    // Within ACTIVE_SESSION_WINDOW_MS (mtime 3 min old): discovered through
    // the normal slow-write-cadence path, so it runs the full _pollFile
    // pipeline and _emitBackfillSnapshot's subagent carve-out applies.
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({
        type: "session_meta",
        payload: {
          cwd: "/projects/sub",
          source: { subagent: { thread_spawn: { parent_thread_id: "root", agent_role: "explorer" } } },
          agent_role: "explorer",
        },
      }),
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      '{"type":"response_item","payload":{"type":"function_call","name":"shell_command","arguments":"{\\"command\\":\\"ls\\"}"}}',
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_sub_pending",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
    ].join("\n") + "\n");
    const recent = new Date(Date.now() - 3 * 60 * 1000);
    fs.utimesSync(testFile, recent, recent);

    const states = [];
    const requests = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event, extra) => {
      states.push({ state, event, headless: extra.headless });
    }, {
      onUserInputRequest: (...args) => requests.push(args),
    });
    monitor.start();

    setTimeout(() => {
      assert.deepStrictEqual(requests, [], "subagents never get a question card");
      assert.strictEqual(states.length, 1);
      assert.strictEqual(states[0].state, "working");
      assert.strictEqual(states[0].headless, true);
      done();
    }, 300);
  });

  it("recovering a stale (>5min) subagent file never shows a card and never crashes, even with a pending question", (_, done) => {
    // The bounded startup recovery sweep does not run the full state
    // pipeline (that's the point — see #707 follow-up review on read cost),
    // so it can't reconstruct a subagent's last sustained state the way the
    // active-window path above does. It only decides card-or-not, and a
    // subagent must never get a card either way.
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({
        type: "session_meta",
        payload: {
          cwd: "/projects/sub",
          source: { subagent: { thread_spawn: { parent_thread_id: "root", agent_role: "explorer" } } },
          agent_role: "explorer",
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_sub_stale",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
    ].join("\n") + "\n");
    const oldTime = new Date(Date.now() - 600000);
    fs.utimesSync(testFile, oldTime, oldTime);

    const requests = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
    });
    monitor.start();

    setTimeout(() => {
      assert.deepStrictEqual(requests, [], "subagents never get a question card, recovered or not");
      done();
    }, 300);
  });

  it("does not resurrect a request_user_input abandoned by task_complete before the restart that recovers it", () => {
    // #707 follow-up review, finding 1: the recovery sweep must apply the
    // same "turn ended -> question moot" rule the live path applies, or a
    // long-dead request survives every future restart forever.
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/foo" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_ended_before_restart",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
      '{"type":"event_msg","payload":{"type":"task_complete"}}',
    ].join("\n") + "\n");
    const oldTime = new Date(Date.now() - 600000);
    fs.utimesSync(testFile, oldTime, oldTime);

    const requests = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
    });
    const recovered = monitor._recoverStalePendingUserInput(testFile, path.basename(testFile));
    assert.strictEqual(recovered, null, "task_complete after the request must prevent recovery, not just live clearing");
  });

  it("does not resurrect a request_user_input a turn_aborted already abandoned before the restart that recovers it", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/foo" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_aborted_before_restart",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
      '{"type":"event_msg","payload":{"type":"turn_aborted"}}',
    ].join("\n") + "\n");
    const oldTime = new Date(Date.now() - 600000);
    fs.utimesSync(testFile, oldTime, oldTime);

    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {});
    const recovered = monitor._recoverStalePendingUserInput(testFile, path.basename(testFile));
    assert.strictEqual(recovered, null);
  });

  it("recovers a request that begins exactly at the 1 MiB tail boundary", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const sessionMetaLine = JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/boundary" } }) + "\n";
    const requestLine = JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "request_user_input",
        call_id: "call_exact_tail_boundary",
        arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
      },
    }) + "\n";
    const tailWindow = 1024 * 1024;
    const fillerLength = tailWindow - Buffer.byteLength(requestLine, "utf8") - 1;
    assert.ok(fillerLength > 0);
    fs.writeFileSync(testFile, sessionMetaLine + requestLine + "x".repeat(fillerLength) + "\n", "utf8");
    assert.strictEqual(fs.statSync(testFile).size - tailWindow, Buffer.byteLength(sessionMetaLine, "utf8"));
    const oldTime = new Date(Date.now() - 600000);
    fs.utimesSync(testFile, oldTime, oldTime);

    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {});
    const recovered = monitor._recoverStalePendingUserInput(testFile, path.basename(testFile));

    assert.ok(recovered, "the complete first tail record must not be dropped");
    assert.ok(recovered.pendingUserInputs.has("call_exact_tail_boundary"));
  });

  it("does not recover a file older than RECOVERY_MAX_AGE_MS even with a genuinely unresolved question", () => {
    // #707 follow-up review, finding 3: without an age cap, a session killed
    // with an unanswered question resurrects as a permanent ghost card on
    // every future restart. This bounds the damage.
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "request_user_input",
        call_id: "call_ancient",
        arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
      },
    }) + "\n");
    const ancient = new Date(Date.now() - 25 * 60 * 60 * 1000); // 25h — past the 24h cap
    fs.utimesSync(testFile, ancient, ancient);

    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {});
    const recovered = monitor._recoverStalePendingUserInput(testFile, path.basename(testFile));
    assert.strictEqual(recovered, null);
  });

  it("does not lose a trailing partial line split by the recovery scan's read window", () => {
    // #700 follow-up: recovery must not silently swallow a line that's
    // genuinely still being appended. #700 removed the tracker's `partial`
    // buffer entirely (offset now stops at the last complete newline; an
    // incomplete tail is simply left on disk for the next poll to reread
    // whole), so recovery must follow the same convention instead of
    // consuming through true EOF and stashing the fragment separately.
    const testFile = path.join(dateDir, TEST_FILENAME);
    const sessionMetaLine = JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/foo" } });
    const requestLine = JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "request_user_input",
        call_id: "call_partial_tail",
        arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
      },
    });
    fs.writeFileSync(
      testFile,
      sessionMetaLine + "\n"
      + requestLine + "\n"
      + '{"type":"response_item","payload":{"type":"function_call_output","call_id":"call_partial_ta' // deliberately unterminated
    );
    const oldTime = new Date(Date.now() - 600000);
    fs.utimesSync(testFile, oldTime, oldTime);

    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {});
    const recovered = monitor._recoverStalePendingUserInput(testFile, path.basename(testFile));
    assert.ok(recovered, "the request itself is still genuinely pending");
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(recovered, "partial"), false,
      "#700's tracker shape has no `partial` field — the incomplete tail stays on disk instead"
    );
    assert.strictEqual(
      recovered.offset,
      Buffer.byteLength(sessionMetaLine + "\n" + requestLine + "\n", "utf8"),
      "offset must stop at the last complete newline (matching _pollFile's own commit convention), not run through the unterminated tail"
    );
    assert.notStrictEqual(recovered.fileIdentity, null);

    // Completing the line on a normal poll must resolve the question — this
    // is what an unconditional offset-to-EOF would have permanently broken
    // once _pollFile stopped reading a `partial` prefix.
    monitor._tracked.set(testFile, recovered);
    fs.appendFileSync(testFile, 'il","output":"{}"}}\n');
    const resolved = [];
    monitor._onUserInputResolved = (...args) => resolved.push(args);
    monitor._pollFile(testFile, path.basename(testFile));
    assert.deepStrictEqual(resolved, [[recovered.sessionId, "call_partial_tail", { source: "function-call-output", turnId: null, recapOccurredAt: null, userInputReplay: true }]]);
  });

  it("seeds fileIdentity on the recovered tracker and mirrors it into the read-position ledger", () => {
    // _runRecoverySweep bypasses _pollFile's normal new-tracker construction,
    // which is where fileIdentity and _readPositions are otherwise populated
    // together. Leaving fileIdentity unset reads as "identity changed" on
    // the very next regular poll (undefined !== null, same as a real
    // identity string would), silently resetting the offset to EOF and
    // dropping whatever landed between the sweep and that poll. Leaving the
    // ledger unseeded defeats #700's own fix the next time this tracker is
    // evicted from both LRUs.
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/foo" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_identity_check",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
    ].join("\n") + "\n");
    const oldTime = new Date(Date.now() - 600000);
    fs.utimesSync(testFile, oldTime, oldTime);

    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {});
    const expectedIdentity = monitor._getFileIdentity(readStats(fs.statSync, testFile));
    assert.notStrictEqual(expectedIdentity, null, "sanity: this file must have a real dev/ino identity");

    monitor._runRecoverySweep([{
      filePath: testFile,
      file: path.basename(testFile),
      mtimeMs: oldTime.getTime(),
      size: fs.statSync(testFile).size,
    }]);
    const tracked = monitor._tracked.get(testFile);
    assert.ok(tracked);
    assert.strictEqual(tracked.fileIdentity, expectedIdentity);
    assert.deepStrictEqual(monitor._readPositions.get(testFile), {
      offset: tracked.offset,
      identity: expectedIdentity,
    });

    // Prove the fix actually matters: a normal poll right after recovery
    // must not misfire the identityChanged guard and skip freshly appended
    // bytes.
    fs.appendFileSync(testFile, JSON.stringify({
      type: "response_item",
      payload: { type: "function_call_output", call_id: "call_identity_check", output: "{}" },
    }) + "\n");
    const resolved = [];
    monitor._onUserInputResolved = (...args) => resolved.push(args);
    monitor._pollFile(testFile, path.basename(testFile));
    assert.deepStrictEqual(resolved, [[tracked.sessionId, "call_identity_check", { source: "function-call-output", turnId: null, recapOccurredAt: null, userInputReplay: true }]]);
  });

  it("resets the recovery sweep on every real start(), not just the first one this instance ever saw", (_, done) => {
    // #707 follow-up review, finding 4: the agent gate can stop() then
    // start() the same CodexLogMonitor instance (disable -> re-enable Codex
    // within one Clawd process run).
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {});
    monitor.start();
    assert.strictEqual(monitor._didInitialRecoveryScan, true);
    monitor.stop();
    assert.strictEqual(monitor._interval, null);

    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/foo" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_after_restart",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
    ].join("\n") + "\n");
    const oldTime = new Date(Date.now() - 600000);
    fs.utimesSync(testFile, oldTime, oldTime);

    const requests = [];
    monitor._onUserInputRequest = (...args) => requests.push(args);
    monitor.start();

    setTimeout(() => {
      assert.strictEqual(requests.length, 1, "the second start() must run its own recovery sweep");
      assert.strictEqual(requests[0][1].callId, "call_after_restart");
      done();
    }, 300);
  });

  it("correctly classifies a subagent whose session_meta exceeds the old 16KB head-scan bound", (_, done) => {
    // #707 follow-up review round 3, finding 1: a session_meta that runs
    // past a fixed head-read window makes JSON.parse throw on the truncated
    // fragment, and the caller silently defaults to "not a subagent" —
    // exactly backwards from the intended fail-closed behavior.
    const testFile = path.join(dateDir, TEST_FILENAME);
    const bigSessionMeta = JSON.stringify({
      type: "session_meta",
      payload: {
        cwd: "/projects/sub-big",
        source: { subagent: { thread_spawn: { parent_thread_id: "root", agent_role: "explorer" } } },
        agent_role: "explorer",
        _pad: "p".repeat(20000), // pushes this single line past the old fixed 16KB window
      },
    });
    fs.writeFileSync(testFile, [
      bigSessionMeta,
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_big_meta_sub",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
    ].join("\n") + "\n");
    const oldTime = new Date(Date.now() - 600000);
    fs.utimesSync(testFile, oldTime, oldTime);

    const requests = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
    });
    monitor.start();

    setTimeout(() => {
      assert.deepStrictEqual(requests, [], "a subagent must not get a card even with an oversized session_meta line");
      done();
    }, 300);
  });

  it("still extracts cwd and recovers a root session whose session_meta exceeds the old 16KB head-scan bound", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const bigSessionMeta = JSON.stringify({
      type: "session_meta",
      payload: { cwd: "/projects/root-big", _pad: "p".repeat(20000) },
    });
    fs.writeFileSync(testFile, [
      bigSessionMeta,
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_big_meta_root",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
    ].join("\n") + "\n");
    const oldTime = new Date(Date.now() - 600000);
    fs.utimesSync(testFile, oldTime, oldTime);

    const requests = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
    });
    monitor.start();

    setTimeout(() => {
      assert.strictEqual(requests.length, 1);
      assert.strictEqual(requests[0][1].callId, "call_big_meta_root");
      assert.strictEqual(requests[0][2].cwd, "/projects/root-big");
      done();
    }, 300);
  });

  it("fails closed (no recovery) when session_meta exceeds even the new head-line budget", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const hugeSessionMeta = JSON.stringify({
      type: "session_meta",
      payload: { cwd: "/projects/huge", _pad: "p".repeat(400 * 1024) }, // past RECOVERY_HEAD_LINE_MAX_BYTES (256KB)
    });
    fs.writeFileSync(testFile, [
      hugeSessionMeta,
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_huge_meta",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
    ].join("\n") + "\n");
    const oldTime = new Date(Date.now() - 600000);
    fs.utimesSync(testFile, oldTime, oldTime);

    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {});
    const recovered = monitor._recoverStalePendingUserInput(testFile, path.basename(testFile));
    assert.strictEqual(
      recovered, null,
      "must fail closed rather than guess a role when session_meta can't be read completely within budget"
    );
  });

  it("_readByteRange reports the true raw bytesRead, not a length re-derived from the decoded string", () => {
    // #707 follow-up review round 3, finding 2: reading raw bytes and then
    // computing Buffer.byteLength(decoded_string) are NOT interchangeable
    // when the read window starts mid-character.
    const testFile = path.join(dateDir, "utf8-boundary.jsonl");
    // "中" is 3 bytes in UTF-8. Reading starting 1 byte into one of them
    // makes the leading malformed byte decode as U+FFFD (3 UTF-8 bytes
    // itself) — its re-encoded length does not equal the 1 raw byte read.
    fs.writeFileSync(testFile, "中".repeat(50), "utf8");
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {});
    const { text, bytesRead } = monitor._readByteRange(testFile, 1, 30);
    assert.strictEqual(bytesRead, 30, "bytesRead must equal the raw byte count requested");
    assert.notStrictEqual(
      Buffer.byteLength(text, "utf8"), bytesRead,
      "sanity check: this exact case is where byteLength(text) would have been wrong"
    );
  });

  it("recovery head and tail readers advance by raw short reads and stop after 8 attempts", () => {
    const testFile = path.join(dateDir, "recovery-short-reads.jsonl");
    const firstLine = JSON.stringify({
      type: "session_meta",
      payload: { cwd: "/projects/短读", pad: "中".repeat(6000) },
    });
    fs.writeFileSync(testFile, firstLine + "\n" + "tail-data");
    const expectedBytes = fs.readFileSync(testFile);
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {});

    const originalReadSync = fs.readSync;
    let calls = 0;
    fs.readSync = (fd, buffer, offset, length, position) => {
      calls += 1;
      return originalReadSync(fd, buffer, offset, Math.min(length, 4097), position);
    };
    try {
      assert.strictEqual(
        monitor._readCompleteFirstLine(testFile, fs.statSync(testFile).size, 256 * 1024),
        firstLine
      );
      const exact = monitor._readExactRange(testFile, 0, fs.statSync(testFile).size);
      assert.strictEqual(exact.complete, true);
      assert.deepStrictEqual(exact.buf, expectedBytes);
      assert.ok(calls <= 16, "head and tail each have their own 8-attempt ceiling");

      calls = 0;
      fs.readSync = (fd, buffer, offset, length, position) => {
        calls += 1;
        return originalReadSync(fd, buffer, offset, Math.min(length, 1), position);
      };
      assert.strictEqual(
        monitor._readCompleteFirstLine(testFile, fs.statSync(testFile).size, 256 * 1024),
        null
      );
      assert.strictEqual(calls, 8);
      calls = 0;
      assert.strictEqual(monitor._readExactRange(testFile, 0, 100).complete, false);
      assert.strictEqual(calls, 8);
    } finally {
      fs.readSync = originalReadSync;
    }
  });

  it("recovery head advances from the true short-read cursor", () => {
    const testFile = path.join(dateDir, "recovery-head-short-cursor.jsonl");
    const firstLine = JSON.stringify({
      type: "session_meta",
      payload: { cwd: "/projects/短读游标", pad: "中".repeat(14000) },
    });
    fs.writeFileSync(testFile, firstLine + "\n" + "tail".repeat(4096));
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {});

    const originalReadSync = fs.readSync;
    const requested = [];
    let calls = 0;
    fs.readSync = (fd, buffer, offset, length, position) => {
      calls += 1;
      requested.push({ length, position });
      return originalReadSync(
        fd,
        buffer,
        offset,
        calls === 1 ? Math.min(length, 4097) : length,
        position
      );
    };
    try {
      assert.strictEqual(
        monitor._readCompleteFirstLine(testFile, fs.statSync(testFile).size, 256 * 1024),
        firstLine
      );
    } finally {
      fs.readSync = originalReadSync;
    }
    assert.ok(requested[0].length > 4097, "the first read must actually be short");
    assert.strictEqual(requested[1].position, 4097, "the next read must resume at bytesRead, not requestLength");
    assert.ok(calls <= 8);
  });

  it("does not overshoot true EOF when the tail window starts mid-character, and still resolves after completion", () => {
    // #707 follow-up review round 3, finding 2 — full scenario: construct a
    // file where the 1MB tail window's start byte deterministically lands
    // inside a 3-byte CJK character, then verify the recovered offset never
    // exceeds true EOF and the question still resolves once its
    // function_call_output is appended.
    const testFile = path.join(dateDir, TEST_FILENAME);
    const CJK = "中";
    const CJK_BYTES = Buffer.byteLength(CJK, "utf8");
    assert.strictEqual(CJK_BYTES, 3);
    const sessionMetaLine = JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/foo" } }) + "\n";
    const requestLine = JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "request_user_input",
        call_id: "call_utf8_boundary",
        arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
      },
    }) + "\n";
    const TAIL_WINDOW = 1024 * 1024;
    const sessionMetaBytes = Buffer.byteLength(sessionMetaLine, "utf8");
    const paddingCharCount = Math.ceil(TAIL_WINDOW / CJK_BYTES) + 1000;
    const paddingBytes = paddingCharCount * CJK_BYTES;

    // Find a filler length (0-2 ASCII bytes, inserted AFTER the padding) that
    // puts the tail window's start byte strictly inside a CJK character
    // rather than on a clean 3-byte boundary. Filler placed BEFORE the
    // padding would shift both the window start and the padding start by the
    // same amount and cancel out — it has to go after.
    let filler = "";
    for (let k = 0; k < CJK_BYTES; k++) {
      const candidateFiller = "X".repeat(k);
      const totalSize = sessionMetaBytes + paddingBytes + candidateFiller.length + 1 /* \n */ + Buffer.byteLength(requestLine, "utf8");
      const tailStart = totalSize - TAIL_WINDOW;
      const offsetIntoPadding = tailStart - sessionMetaBytes;
      if (((offsetIntoPadding % CJK_BYTES) + CJK_BYTES) % CJK_BYTES !== 0) {
        filler = candidateFiller;
        break;
      }
    }

    fs.writeFileSync(testFile, sessionMetaLine + CJK.repeat(paddingCharCount) + filler + "\n" + requestLine, "utf8");
    const stat = fs.statSync(testFile);
    const tailStart = stat.size - TAIL_WINDOW;
    const offsetIntoPadding = tailStart - sessionMetaBytes;
    assert.notStrictEqual(
      offsetIntoPadding % CJK_BYTES, 0,
      "test construction sanity check: the tail window must start mid-character or this isn't exercising the bug"
    );
    const oldTime = new Date(Date.now() - 600000);
    fs.utimesSync(testFile, oldTime, oldTime);

    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {});
    const recovered = monitor._recoverStalePendingUserInput(testFile, path.basename(testFile));
    assert.ok(recovered, "the request must still be found despite the mid-character tail cut");
    assert.strictEqual(recovered.pendingUserInputs.size, 1);
    assert.ok(recovered.offset <= stat.size, `offset (${recovered.offset}) must not overshoot true EOF (${stat.size})`);

    monitor._tracked.set(testFile, recovered);
    fs.appendFileSync(testFile, JSON.stringify({
      type: "response_item",
      payload: { type: "function_call_output", call_id: "call_utf8_boundary", output: "{}" },
    }) + "\n");
    const resolved = [];
    monitor._onUserInputResolved = (...args) => resolved.push(args);
    monitor._pollFile(testFile, path.basename(testFile));
    assert.deepStrictEqual(resolved, [[recovered.sessionId, "call_utf8_boundary", { source: "function-call-output", turnId: null, recapOccurredAt: null, userInputReplay: true }]]);
  });

  it("caps the recovery sweep to RECOVERY_SWEEP_MAX_FILES, prioritizing the most recently modified candidates", (_, done) => {
    // #707 follow-up review round 3, finding 3: each candidate's own read is
    // bounded, but an unbounded NUMBER of candidates still adds up to
    // unbounded main-process blocking.
    const CANDIDATE_COUNT = 25; // > RECOVERY_SWEEP_MAX_FILES (20)
    for (let i = 0; i < CANDIDATE_COUNT; i++) {
      const uniqueName = `rollout-2026-03-25T15-10-51-${String(i).padStart(8, "0")}-f1a9-7633-b9c7-758327137228.jsonl`;
      const filePath = path.join(dateDir, uniqueName);
      fs.writeFileSync(filePath, [
        JSON.stringify({ type: "session_meta", payload: { cwd: `/projects/n${i}` } }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call",
            name: "request_user_input",
            call_id: `call_budget_${i}`,
            arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
          },
        }),
      ].join("\n") + "\n");
      // Spread mtimes across the recoverable range (10min .. ~24h ago); i=0
      // is the MOST recent and must always survive a budget cut.
      const ageMs = 600000 + i * 60 * 60 * 1000;
      const mtime = new Date(Date.now() - ageMs);
      fs.utimesSync(filePath, mtime, mtime);
    }

    const requests = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
    });
    monitor.start();

    setTimeout(() => {
      assert.ok(requests.length <= 20, `sweep must not exceed RECOVERY_SWEEP_MAX_FILES, got ${requests.length}`);
      assert.ok(requests.length > 0, "at least the most recent candidates must still be recovered");
      const recoveredCallIds = requests.map((args) => args[1].callId);
      assert.ok(
        recoveredCallIds.includes("call_budget_0"),
        "the most recently modified candidate must survive the budget cut"
      );
      done();
    }, 800);
  });

  it("rejects a request whose own timestamp is 48h old even when the file's mtime is fresh (Desktop refresh bypass)", (_, done) => {
    // #707 follow-up review round 4, finding 1: the recovery sweep's own
    // age cap only protects files it actually opens (mtime outside the
    // active window). A file Codex Desktop refreshed back into the active
    // window attaches via the normal live path instead, which had no age
    // check at all.
    const testFile = path.join(dateDir, TEST_FILENAME);
    const oldTimestamp = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(testFile, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/foo" } }),
      JSON.stringify({
        type: "response_item",
        timestamp: oldTimestamp,
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_desktop_refresh_bypass",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
      JSON.stringify({ type: "event_msg", payload: { type: "token_count" } }),
    ].join("\n") + "\n");
    // mtime is "now" (just written) — well inside the active window, so this
    // attaches via the normal live path, not the recovery sweep.

    const requests = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
    });
    monitor.start();

    setTimeout(() => {
      assert.deepStrictEqual(
        requests, [],
        "a 48h-old request must not flash a card just because the file's mtime is fresh"
      );
      done();
    }, 300);
  });

  it("does not reject a request with a genuinely recent embedded timestamp on the fresh-mtime attach path", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const recentTimestamp = new Date(Date.now() - 60 * 1000).toISOString();
    fs.writeFileSync(testFile, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/foo" } }),
      JSON.stringify({
        type: "response_item",
        timestamp: recentTimestamp,
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_recent_ts",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
    ].join("\n") + "\n");

    const requests = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
    });
    monitor.start();

    setTimeout(() => {
      assert.strictEqual(requests.length, 1);
      assert.strictEqual(requests[0][1].callId, "call_recent_ts");
      done();
    }, 300);
  });

  it("does not overshoot RECOVERY_SWEEP_MAX_TOTAL_BYTES (20MB) even when the next candidate would push it over the line", () => {
    // #707 follow-up review round 4, finding 2: checking bytesScanned BEFORE
    // adding the next candidate's cost, not after — otherwise exactly one
    // over-budget candidate slips through whenever the running total lands
    // just under the cap.
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {});
    const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
    const perCandidateSize = Math.floor(1.1 * 1024 * 1024);
    const perCandidateCost = 256 * 1024 + 1024 * 1024 + 1;
    const candidateCount = Math.ceil(MAX_TOTAL_BYTES / perCandidateCost) + 3;
    const candidates = [];
    for (let i = 0; i < candidateCount; i++) {
      const testFile = path.join(
        dateDir,
        `rollout-2026-03-25T15-10-51-${String(i).padStart(8, "0")}-f1a9-7633-b9c7-758327137228.jsonl`
      );
      const head = JSON.stringify({ type: "session_meta", payload: { cwd: `/projects/n${i}` } }) + "\n";
      const request = JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: `call_ledger_${i}`,
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }) + "\n";
      const fillerBytes = perCandidateSize - Buffer.byteLength(head) - Buffer.byteLength(request);
      fs.writeFileSync(testFile, head + "x".repeat(fillerBytes - 1) + "\n" + request);
      const stat = fs.statSync(testFile);
      candidates.push({
        filePath: testFile,
        file: path.basename(testFile),
        mtimeMs: Date.now() - i,
        size: stat.size,
      });
    }

    monitor._runRecoverySweep(candidates);

    const maxCandidatesUnderBudget = Math.floor(MAX_TOTAL_BYTES / perCandidateCost);
    assert.ok(
      monitor._tracked.size <= maxCandidatesUnderBudget,
      `expected at most ${maxCandidatesUnderBudget} candidates processed within the 20MB budget, got ${monitor._tracked.size}`
    );
    assert.ok(monitor._tracked.size > 0, "at least some candidates within budget must still be recovered");
  });

  it("accounts overlapping recovery head and tail reads against the real 20 MiB I/O budget", () => {
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {});
    const fileSize = 2 * 1024 * 1024;
    const headPrefix = '{"type":"session_meta","payload":{"cwd":"';
    const headSuffix = '"}}\n';
    const head = headPrefix
      + "h".repeat(256 * 1024 - Buffer.byteLength(headPrefix) - Buffer.byteLength(headSuffix))
      + headSuffix;
    const candidates = [];
    for (let i = 0; i < 17; i++) {
      const file = uniqueRolloutName(i + 300);
      const filePath = path.join(dateDir, file);
      const request = JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: `call_physical_budget_${i}`,
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }) + "\n";
      const fillerBytes = fileSize - Buffer.byteLength(head) - Buffer.byteLength(request);
      fs.writeFileSync(filePath, head + "x".repeat(fillerBytes - 1) + "\n" + request);
      const stat = fs.statSync(filePath);
      candidates.push({ filePath, file, mtimeMs: stat.mtimeMs - i, size: stat.size });
    }
    const originalReadSync = fs.readSync;
    let requestedBytes = 0;
    fs.readSync = (fd, buffer, offset, length, position) => {
      requestedBytes += length;
      return originalReadSync(fd, buffer, offset, length, position);
    };
    try {
      monitor._runRecoverySweep(candidates);
    } finally {
      fs.readSync = originalReadSync;
    }
    assert.strictEqual(monitor._tracked.size, 15);
    assert.ok(requestedBytes <= 20 * 1024 * 1024, `requested ${requestedBytes} bytes`);

    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {});
    requestedBytes = 0;
    const tailStart = fileSize - 1024 * 1024;
    fs.readSync = (fd, buffer, offset, length, position) => {
      requestedBytes += length;
      const boundedLength = position >= tailStart ? Math.min(length, 1) : length;
      return originalReadSync(fd, buffer, offset, boundedLength, position);
    };
    try {
      monitor._runRecoverySweep(candidates);
    } finally {
      fs.readSync = originalReadSync;
    }
    assert.ok(
      requestedBytes <= 20 * 1024 * 1024,
      `short-read retries requested ${requestedBytes} bytes`
    );
  });

  it("keeps the startup recovery byte budget cumulative when attempt exhaustion spans polls", () => {
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {});
    const calls = [];
    monitor._recoverStalePendingUserInput = (filePath) => {
      calls.push(filePath);
      return null;
    };
    const candidateSize = 1.1 * 1024 * 1024;
    const candidateCost = 256 * 1024 + 1024 * 1024 + 1;
    const fakeStats = new Map();
    for (let i = 0; i < 20; i++) {
      const filePath = `candidate-${i}`;
      const mtimeMs = Date.now() - 10 * 60 * 1000 - i;
      fakeStats.set(filePath, { size: candidateSize, mtimeMs });
      monitor._insertStartupRecoveryCandidate({
        filePath,
        file: uniqueRolloutName(i),
        mtimeMs,
        size: candidateSize,
      });
    }
    const originalStatSync = fs.statSync;
    fs.statSync = (filePath, ...args) => fakeStats.get(filePath) || originalStatSync(filePath, ...args);
    try {
      monitor._startupRecoveryReady = true;
      monitor._runReadyStartupRecovery({ remainingAttempts: 9 });
      assert.strictEqual(calls.length, 9);
      assert.strictEqual(monitor._didInitialRecoveryScan, false);
      assert.strictEqual(monitor._startupRecoveryCandidates.size, 11);

      monitor._runReadyStartupRecovery({ remainingAttempts: 64 });
      assert.strictEqual(calls.length, Math.floor((20 * 1024 * 1024) / candidateCost));
      assert.strictEqual(new Set(calls).size, calls.length, "resuming must not recover a candidate twice");
      assert.strictEqual(monitor._didInitialRecoveryScan, true);
    } finally {
      fs.statSync = originalStatSync;
    }
  });

  it("revalidates a cached startup recovery candidate before replacing a live tracker", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/recovery-race" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_recovery_race",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
    ].join("\n") + "\n");
    const old = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(testFile, old, old);
    const requests = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
    });

    monitor._pollFile(testFile, path.basename(testFile));
    const liveTracker = monitor._tracked.get(testFile);
    assert.strictEqual(requests.length, 1);
    const stat = fs.statSync(testFile);
    monitor._insertStartupRecoveryCandidate({
      filePath: testFile,
      file: path.basename(testFile),
      mtimeMs: stat.mtimeMs,
      size: stat.size,
    });
    monitor._startupRecoveryReady = true;
    monitor._runReadyStartupRecovery({ remainingAttempts: 64 });

    assert.strictEqual(requests.length, 1, "ready recovery must not publish the same pending request twice");
    assert.strictEqual(monitor._tracked.get(testFile), liveTracker, "ready recovery must preserve the newer tracker");
    assert.strictEqual(monitor._startupRecoveryCandidates.has(testFile), false);
  });

  it("keeps a frozen-mtime candidate when it grows after the pinned recovery stat", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, JSON.stringify({
      type: "session_meta",
      payload: { cwd: "/frozen-growth" },
    }) + "\n");
    const frozen = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(testFile, frozen, frozen);
    const admissionStat = fs.statSync(testFile);
    const requests = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
    });
    monitor._insertStartupRecoveryCandidate({
      filePath: testFile,
      file: path.basename(testFile),
      mtimeMs: admissionStat.mtimeMs,
      size: admissionStat.size,
    });
    monitor._startupRecoveryReady = true;

    const originalReadByteRange = monitor._readByteRange.bind(monitor);
    let appended = false;
    monitor._readByteRange = (...args) => {
      const result = originalReadByteRange(...args);
      if (!appended) {
        appended = true;
        fs.appendFileSync(testFile, JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call",
            name: "request_user_input",
            call_id: "call_frozen_growth",
            arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
          },
        }) + "\n");
        fs.utimesSync(testFile, frozen, frozen);
      }
      return result;
    };
    monitor._runReadyStartupRecovery({ remainingAttempts: 64 });
    monitor._readByteRange = originalReadByteRange;

    assert.deepStrictEqual(requests, []);
    assert.strictEqual(monitor._tracked.has(testFile), false);
    assert.strictEqual(monitor._startupRecoveryCandidates.has(testFile), true);
    assert.strictEqual(monitor._didInitialRecoveryScan, false);
    assert.strictEqual(
      monitor._startupRecoveryBytesScanned,
      admissionStat.size * 2,
      "the first slice must charge only the pinned head/tail snapshot"
    );

    monitor._runReadyStartupRecovery({ remainingAttempts: 64 });
    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0][1].callId, "call_frozen_growth");
    assert.strictEqual(monitor._tracked.has(testFile), true);
    assert.strictEqual(monitor._startupRecoveryCandidates.has(testFile), false);
    assert.strictEqual(monitor._didInitialRecoveryScan, true);
  });

  it("fails closed and retries when the recovery path is replaced between head and tail reads", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const replacement = path.join(dateDir, "replacement.jsonl");
    const targetSize = 2 * 1024 * 1024;
    const writeSized = (filePath, meta, tail = "") => {
      const head = JSON.stringify(meta) + "\n";
      const tailText = tail ? tail + "\n" : "";
      const fillerBytes = targetSize - Buffer.byteLength(head) - Buffer.byteLength(tailText);
      fs.writeFileSync(filePath, head + "x".repeat(fillerBytes - 1) + "\n" + tailText);
      assert.strictEqual(fs.statSync(filePath).size, targetSize);
    };
    writeSized(testFile, {
      type: "session_meta",
      payload: {
        cwd: "/old-subagent",
        source: { subagent: { thread_spawn: { parent_thread_id: "root", agent_role: "explorer" } } },
      },
    });
    const rootRequest = JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "request_user_input",
        call_id: "call_replaced_root",
        arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
      },
    });
    writeSized(replacement, {
      type: "session_meta",
      payload: { cwd: "/replacement-root" },
    }, rootRequest);
    const frozen = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(testFile, frozen, frozen);
    fs.utimesSync(replacement, frozen, frozen);
    const admissionStat = fs.statSync(testFile);
    const requests = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
    });
    monitor._insertStartupRecoveryCandidate({
      filePath: testFile,
      file: path.basename(testFile),
      mtimeMs: admissionStat.mtimeMs,
      size: admissionStat.size,
    });
    monitor._startupRecoveryReady = true;

    const originalReadByteRange = monitor._readByteRange.bind(monitor);
    let replaced = false;
    monitor._readByteRange = (...args) => {
      const result = originalReadByteRange(...args);
      if (!replaced) {
        replaced = true;
        fs.renameSync(replacement, testFile);
      }
      return result;
    };
    monitor._runReadyStartupRecovery({ remainingAttempts: 64 });
    monitor._readByteRange = originalReadByteRange;

    assert.deepStrictEqual(requests, [], "mixed old head/new tail data must not emit");
    assert.strictEqual(monitor._tracked.has(testFile), false);
    assert.strictEqual(monitor._startupRecoveryCandidates.has(testFile), true);

    monitor._runReadyStartupRecovery({ remainingAttempts: 64 });
    assert.strictEqual(requests.length, 1, "the stable replacement must be recovered exactly once");
    assert.strictEqual(requests[0][1].callId, "call_replaced_root");
    assert.strictEqual(monitor._tracked.get(testFile).isSubagent, false);
    assert.strictEqual(
      monitor._tracked.get(testFile).fileIdentity,
      monitor._getFileIdentity(readStats(fs.statSync, testFile))
    );
  });

  it("fails closed and releases a recovery candidate after an in-place shrink stabilizes", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const metaLine = JSON.stringify({ type: "session_meta", payload: { cwd: "/shrink" } }) + "\n";
    const requestLine = JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "request_user_input",
        call_id: "call_truncated_away",
        arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
      },
    }) + "\n";
    fs.writeFileSync(testFile, metaLine + "x".repeat(1024 * 1024) + "\n" + requestLine);
    const frozen = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(testFile, frozen, frozen);
    const admissionStat = fs.statSync(testFile);
    const requests = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
    });
    monitor._insertStartupRecoveryCandidate({
      filePath: testFile,
      file: path.basename(testFile),
      mtimeMs: admissionStat.mtimeMs,
      size: admissionStat.size,
    });
    monitor._startupRecoveryReady = true;

    const originalReadByteRange = monitor._readByteRange.bind(monitor);
    let truncated = false;
    monitor._readByteRange = (...args) => {
      const result = originalReadByteRange(...args);
      if (!truncated) {
        truncated = true;
        fs.truncateSync(testFile, Buffer.byteLength(metaLine));
        fs.utimesSync(testFile, frozen, frozen);
      }
      return result;
    };
    monitor._runReadyStartupRecovery({ remainingAttempts: 64 });
    monitor._readByteRange = originalReadByteRange;

    assert.deepStrictEqual(requests, []);
    assert.strictEqual(monitor._startupRecoveryCandidates.has(testFile), true);
    monitor._runReadyStartupRecovery({ remainingAttempts: 64 });
    assert.deepStrictEqual(requests, []);
    assert.strictEqual(monitor._startupRecoveryCandidates.has(testFile), false);
    assert.strictEqual(monitor._didInitialRecoveryScan, true);
  });

  it("does not let newer empty recovery candidates crowd out a tiny valid pending request", () => {
    const requests = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
    });
    const oldBase = Date.now() - 10 * 60 * 1000;
    for (let i = 0; i < 15; i++) {
      const file = uniqueRolloutName(i + 800);
      const filePath = path.join(dateDir, file);
      fs.writeFileSync(filePath, "");
      const stamp = new Date(oldBase - i);
      fs.utimesSync(filePath, stamp, stamp);
      const stat = fs.statSync(filePath);
      monitor._insertStartupRecoveryCandidate({ filePath, file, mtimeMs: stat.mtimeMs, size: 0 });
    }
    const validFile = uniqueRolloutName(899);
    const validPath = path.join(dateDir, validFile);
    fs.writeFileSync(validPath, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/tiny-valid" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_tiny_valid",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
    ].join("\n") + "\n");
    const validStamp = new Date(oldBase - 60_000);
    fs.utimesSync(validPath, validStamp, validStamp);
    const validStat = fs.statSync(validPath);
    monitor._insertStartupRecoveryCandidate({
      filePath: validPath,
      file: validFile,
      mtimeMs: validStat.mtimeMs,
      size: validStat.size,
    });

    monitor._startupRecoveryReady = true;
    monitor._runReadyStartupRecovery({ remainingAttempts: 64 });

    assert.strictEqual(requests.length, 1);
    assert.strictEqual(requests[0][1].callId, "call_tiny_valid");
    assert.strictEqual(monitor._tracked.has(validPath), true);
  });

  it("clears a pending question's card on task_complete even without a matching function_call_output", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/foo" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_abandoned",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
    ].join("\n") + "\n");

    const requests = [];
    const resolved = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
      onUserInputResolved: (...args) => resolved.push(args),
    });
    monitor._pollFile(testFile, path.basename(testFile));
    assert.strictEqual(requests.length, 1);
    assert.deepStrictEqual(resolved, []);

    fs.appendFileSync(testFile, '{"type":"event_msg","payload":{"type":"task_complete"}}\n');
    monitor._pollFile(testFile, path.basename(testFile));

    assert.deepStrictEqual(resolved, [[EXPECTED_SID, "call_abandoned", {
      source: "turn-terminal",
      reason: "turn-complete",
    }]]);
  });

  it("clears a pending question's card on turn_aborted even without a matching function_call_output", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/foo" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_aborted",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
    ].join("\n") + "\n");

    const resolved = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: () => {},
      onUserInputResolved: (...args) => resolved.push(args),
    });
    monitor._pollFile(testFile, path.basename(testFile));
    assert.deepStrictEqual(resolved, []);

    fs.appendFileSync(testFile, '{"type":"event_msg","payload":{"type":"turn_aborted"}}\n');
    monitor._pollFile(testFile, path.basename(testFile));

    assert.deepStrictEqual(resolved, [[EXPECTED_SID, "call_aborted", {
      source: "turn-terminal",
      reason: "turn-aborted",
    }]]);
  });

  it("uses stale Codex Desktop session_meta for later live events without replaying it", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, JSON.stringify({
      timestamp: new Date(Date.now() - 60 * 1000).toISOString(),
      type: "session_meta",
      payload: {
        cwd: "/projects/foo",
        originator: "Codex Desktop",
        source: "vscode",
      },
    }) + "\n");

    const config = makeConfig(tmpDir);
    const events = [];
    monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
      events.push({ sid, state, event, extra });
    });

    monitor._pollFile(testFile, path.basename(testFile));
    assert.strictEqual(events.length, 0, "old session_meta must not emit idle");

    fs.appendFileSync(testFile, '{"type":"event_msg","payload":{"type":"task_started"}}\n');
    monitor._pollFile(testFile, path.basename(testFile));

    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].sid, EXPECTED_SID);
    assert.strictEqual(events[0].state, "thinking");
    assert.strictEqual(events[0].extra.cwd, "/projects/foo");
    assert.strictEqual(events[0].extra.codexOriginator, "Codex Desktop");
    assert.strictEqual(events[0].extra.codexSource, "vscode");
  });

  it("preserves Codex Desktop session metadata across tracker retirement and resume", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, JSON.stringify({
      type: "session_meta",
      payload: {
        cwd: "/projects/foo",
        originator: "Codex Desktop",
        source: "vscode",
      },
    }) + "\n");

    const config = makeConfig(tmpDir);
    const events = [];
    monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
      events.push({ sid, state, event, extra });
    });

    monitor._pollFile(testFile, path.basename(testFile));
    const tracked = monitor._tracked.get(testFile);
    assert.ok(tracked);
    monitor._retireTrackedFile(testFile, tracked);

    fs.appendFileSync(testFile, '{"type":"event_msg","payload":{"type":"task_started"}}\n');
    monitor._pollFile(testFile, path.basename(testFile));

    assert.strictEqual(events.length, 2);
    assert.strictEqual(events[1].state, "thinking");
    assert.strictEqual(events[1].extra.codexOriginator, "Codex Desktop");
    assert.strictEqual(events[1].extra.codexSource, "vscode");
  });

  it("should map task_started to thinking", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    const states = [];
    monitor = new CodexLogMonitor(config, (sid, state) => {
      states.push(state);
      if (states.length === 2) {
        assert.strictEqual(states[0], "idle");
        assert.strictEqual(states[1], "thinking");
        done();
      }
    });
    monitor.start();
  });

  for (const [format, payload] of Object.entries({
    legacy: { type: "context_compacted" },
    "item-completed": { type: "item_completed", item: { type: "ContextCompaction", id: "compaction-1" } },
  })) {
    it(`emits live ${format} compaction without ending the turn or resolving a question`, () => {
      const testFile = path.join(dateDir, TEST_FILENAME);
      fs.writeFileSync(testFile, [
        { type: "session_meta", payload: { cwd: "/projects/compaction" } },
        { type: "event_msg", payload: { type: "task_started", turn_id: "turn-compaction" } },
        { type: "response_item", payload: { type: "function_call", name: "shell_command" } },
      ].map((record) => JSON.stringify(record)).join("\n") + "\n");
      const events = [];
      const resolved = [];
      monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event, extra) => {
        events.push({ sid, state, event, extra });
      }, { onUserInputResolved: (...args) => resolved.push(args) });
      monitor._findCodexWriterPid = () => null;
      monitor._pollFile(testFile, TEST_FILENAME);
      assert.strictEqual(events.at(-1).state, "working");
      const tracked = monitor._tracked.get(testFile);
      tracked.pendingUserInputs.set("call_question", { callId: "call_question" });
      events.length = 0;

      const timestamp = new Date().toISOString();
      fs.appendFileSync(testFile, JSON.stringify({ type: "event_msg", timestamp, payload }) + "\n");
      monitor._pollFile(testFile, TEST_FILENAME);

      assert.deepStrictEqual(events.map(({ state, event }) => ({ state, event })), [
        { state: "sweeping", event: "event_msg:context_compacted" },
      ]);
      assert.strictEqual(events[0].sid, EXPECTED_SID);
      assert.strictEqual(events[0].extra.turnId, "turn-compaction");
      assert.strictEqual(events[0].extra.recapOccurredAt, Date.parse(timestamp));
      assert.strictEqual(tracked.activeTurnId, "turn-compaction");
      assert.strictEqual(tracked.turnBoundaryOpen, true);
      assert.strictEqual(tracked.hadToolUse, true);
      assert.strictEqual(tracked.pendingUserInputs.has("call_question"), true);
      assert.deepStrictEqual(resolved, []);

      fs.appendFileSync(testFile, '{"type":"event_msg","payload":{"type":"task_complete"}}\n');
      monitor._pollFile(testFile, TEST_FILENAME);
      assert.strictEqual(events.at(-1).state, "attention");
      assert.strictEqual(events.at(-1).event, "event_msg:task_complete");
      assert.strictEqual(tracked.activeTurnId, null);
      assert.strictEqual(tracked.pendingUserInputs.size, 0);
      assert.strictEqual(resolved.length, 1);
    });

    it(`does not replay ${format} compaction from an old timestamp in a fresh rollout`, () => {
      const testFile = path.join(dateDir, TEST_FILENAME);
      const events = [];
      monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event) => {
        events.push({ state, event });
      });
      monitor._findCodexWriterPid = () => null;
      fs.writeFileSync(testFile, JSON.stringify({
        type: "event_msg", payload,
        timestamp: new Date(monitor._startedAtMs - 60_000).toISOString(),
      }) + "\n");
      monitor._pollFile(testFile, TEST_FILENAME);
      assert.deepStrictEqual(events, []);

      fs.appendFileSync(testFile, JSON.stringify({ type: "event_msg", payload }) + "\n");
      monitor._pollFile(testFile, TEST_FILENAME);
      assert.deepStrictEqual(events, [{ state: "sweeping", event: "event_msg:context_compacted" }]);
    });

    it(`backfills ${format} compaction silently, then accepts a live append`, () => {
      const testFile = path.join(dateDir, TEST_FILENAME);
      fs.writeFileSync(testFile, [
        { type: "session_meta", payload: { cwd: "/projects/compaction" } },
        { type: "event_msg", payload: { type: "task_started" } },
        { type: "response_item", payload: { type: "function_call" } },
        { type: "event_msg", payload },
      ].map((record) => JSON.stringify(record)).join("\n") + "\n");
      const oldTime = new Date(Date.now() - 10_000);
      fs.utimesSync(testFile, oldTime, oldTime);
      const events = [];
      monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event) => {
        events.push({ state, event });
      });
      monitor._findCodexWriterPid = () => null;
      monitor._pollFile(testFile, TEST_FILENAME);
      assert.deepStrictEqual(events, [], "history must not restore working or replay sweeping");

      fs.appendFileSync(testFile, JSON.stringify({ type: "event_msg", payload }) + "\n");
      monitor._pollFile(testFile, TEST_FILENAME);
      assert.deepStrictEqual(events, [{ state: "sweeping", event: "event_msg:context_compacted" }]);
    });
  }

  it("does not treat checkpoints or unrelated item events as live compaction", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, '{"type":"response_item","payload":{"type":"function_call"}}\n');
    const events = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event) => {
      events.push({ state, event });
    });
    monitor._findCodexWriterPid = () => null;
    monitor._pollFile(testFile, TEST_FILENAME);
    assert.strictEqual(events.at(-1).state, "working");
    events.length = 0;

    for (const record of [
      { type: "compacted", payload: {} },
      { type: "response_item", payload: { type: "compaction" } },
      { type: "event_msg", payload: { type: "item_started", item: { type: "ContextCompaction" } } },
      { type: "response_item", payload: { type: "item_completed", item: { type: "ContextCompaction" } } },
      { type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage" } } },
      { type: "event_msg", payload: { type: "item_completed", item: null } },
      { type: "event_msg", payload: { type: "item_completed" } },
    ]) {
      fs.appendFileSync(testFile, JSON.stringify(record) + "\n");
      monitor._pollFile(testFile, TEST_FILENAME);
      assert.deepStrictEqual(events, [], JSON.stringify(record));
      assert.strictEqual(monitor._tracked.get(testFile).lastState, "working");
    }
  });

  it("normalizes, inherits, and clears JSONL turn identity around terminal emission", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"event_msg","payload":{"type":"task_started","turn_id":"  turn-A  "}}',
      '{"type":"response_item","payload":{"type":"function_call","name":"shell_command"}}',
      '{"type":"event_msg","payload":{"type":"task_complete","turn_id":"turn-terminal"}}',
    ].join("\n") + "\n");

    const events = [];
    let activeDuringTerminal = null;
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event, extra) => {
      events.push({ sid, state, event, extra });
      if (event === "event_msg:task_complete") {
        activeDuringTerminal = monitor._tracked.get(testFile).activeTurnId;
      }
    });
    monitor._pollFile(testFile, path.basename(testFile));

    assert.strictEqual(events.find((entry) => entry.event === "event_msg:task_started").extra.turnId, "turn-A");
    assert.strictEqual(events.find((entry) => entry.event === "response_item:function_call").extra.turnId, "turn-A");
    assert.strictEqual(events.find((entry) => entry.event === "event_msg:task_complete").extra.turnId, "turn-terminal");
    assert.strictEqual(activeDuringTerminal, "turn-A", "terminal callback must run before tracker clear");
    assert.strictEqual(monitor._tracked.get(testFile).activeTurnId, null);
    assert.strictEqual(monitor._tracked.get(testFile).turnBoundaryOpen, false);
  });

  it("applies skipped historical start and terminal bookkeeping before replay guard", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const oldTimestamp = new Date(Date.now() - 60_000).toISOString();
    const liveTimestamp = new Date().toISOString();
    fs.writeFileSync(testFile, [
      JSON.stringify({ type: "session_meta", timestamp: oldTimestamp, payload: { cwd: "/tmp" } }),
      JSON.stringify({ type: "event_msg", timestamp: oldTimestamp, payload: { type: "task_started", turn_id: "old-turn" } }),
      JSON.stringify({ type: "event_msg", timestamp: oldTimestamp, payload: { type: "task_complete", turn_id: "old-turn" } }),
      JSON.stringify({ type: "response_item", timestamp: liveTimestamp, payload: { type: "function_call", name: "shell_command", call_id: "live-call" } }),
    ].join("\n") + "\n");

    const events = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event, extra) => {
      events.push({ sid, state, event, extra });
    });
    monitor._pollFile(testFile, path.basename(testFile));

    assert.deepStrictEqual(events.map((entry) => entry.event), ["response_item:function_call"]);
    assert.strictEqual(events[0].extra.turnId, undefined);
    assert.strictEqual(events[0].extra.recapOccurredAt, Date.parse(liveTimestamp));
    assert.strictEqual(events[0].extra.toolUseId, "live-call");
    assert.strictEqual(monitor._tracked.get(testFile).activeTurnId, null);
    assert.strictEqual(monitor._tracked.get(testFile).turnBoundaryOpen, false);
  });

  it("marks an active-turn backfill snapshot with its recovered turn identity", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"event_msg","payload":{"type":"task_started","turn_id":"turn-backfill"}}',
    ].join("\n") + "\n");
    const oldTime = new Date(Date.now() - 10_000);
    fs.utimesSync(testFile, oldTime, oldTime);

    const events = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event, extra) => {
      events.push({ sid, state, event, extra });
    });
    monitor._pollFile(testFile, path.basename(testFile));

    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].state, "thinking");
    assert.strictEqual(events[0].extra.syntheticBackfill, true);
    assert.strictEqual(events[0].extra.turnBoundaryOpen, true);
    assert.strictEqual(events[0].extra.turnId, "turn-backfill");
  });

  it("emits every JSONL tool boundary even while the visual state stays working", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"response_item","payload":{"type":"function_call","name":"shell_command","call_id":"call-1"}}',
      '{"type":"response_item","payload":{"type":"custom_tool_call","name":"custom","call_id":"call-2"}}',
      '{"type":"response_item","payload":{"type":"web_search_call","id":"call-3"}}',
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    const events = [];
    monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
      events.push({ state, event, toolUseId: extra && extra.toolUseId });
      if (events.length === 4) {
        assert.deepStrictEqual(events, [
          { state: "idle", event: "session_meta", toolUseId: undefined },
          { state: "working", event: "response_item:function_call", toolUseId: "call-1" },
          { state: "working", event: "response_item:custom_tool_call", toolUseId: "call-2" },
          { state: "working", event: "response_item:web_search_call", toolUseId: "call-3" },
        ]);
        done();
      }
    });
    monitor.start();
  });

  it("should map task_complete to idle when no tools were used", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      '{"type":"event_msg","payload":{"type":"task_complete"}}',
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    const states = [];
    monitor = new CodexLogMonitor(config, (sid, state) => {
      states.push(state);
      if (states.length === 3) {
        assert.deepStrictEqual(states, ["idle", "thinking", "idle"]);
        done();
      }
    });
    monitor.start();
  });

  it("should map no-tool task_complete to attention when assistant output is present", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      '{"type":"event_msg","payload":{"type":"agent_message","message":"Short answer."}}',
      '{"type":"event_msg","payload":{"type":"task_complete"}}',
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    const states = [];
    monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
      states.push(state);
      if (state === "attention") {
        assert.deepStrictEqual(states, ["idle", "thinking", "attention"]);
        assert.strictEqual(extra.assistantLastOutput, "Short answer.");
        done();
      }
    });
    monitor.start();
  });

  it("should map task_complete to attention when tools were used", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      '{"type":"response_item","payload":{"type":"function_call","name":"shell_command","arguments":"{\\"command\\":\\"ls\\"}"}}',
      '{"type":"event_msg","payload":{"type":"exec_command_end"}}',
      '{"type":"event_msg","payload":{"type":"task_complete"}}',
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    const states = [];
    monitor = new CodexLogMonitor(config, (sid, state) => {
      states.push(state);
      if (state === "attention") {
        assert.deepStrictEqual(states, ["idle", "thinking", "working", "attention"]);
        done();
      }
    });
    monitor.start();
  });

  it("carries Codex assistant output on task_complete", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      '{"type":"response_item","payload":{"type":"function_call","name":"shell_command","arguments":"{\\"command\\":\\"ls\\"}"}}',
      '{"type":"event_msg","payload":{"type":"exec_command_end"}}',
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Implemented the Codex fix." }],
        },
      }),
      '{"type":"event_msg","payload":{"type":"task_complete"}}',
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
      if (event === "event_msg:task_complete") {
        assert.strictEqual(state, "attention");
        assert.strictEqual(extra.assistantLastOutput, "Implemented the Codex fix.");
        assert.strictEqual(extra.assistantLastOutputTruncated, false);
        done();
      }
    });
    monitor.start();
  });

  it("clears Codex assistant output on a new task_started turn", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      '{"type":"event_msg","payload":{"type":"agent_message","message":"Previous answer"}}',
      '{"type":"event_msg","payload":{"type":"task_complete"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      '{"type":"response_item","payload":{"type":"function_call","name":"shell_command","arguments":"{\\"command\\":\\"ls\\"}"}}',
      '{"type":"event_msg","payload":{"type":"exec_command_end"}}',
      '{"type":"event_msg","payload":{"type":"task_complete"}}',
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    const completions = [];
    monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
      if (event !== "event_msg:task_complete") return;
      completions.push(extra);
      if (completions.length === 2) {
        assert.strictEqual(completions[0].assistantLastOutput, "Previous answer");
        assert.strictEqual(Object.prototype.hasOwnProperty.call(completions[1], "assistantLastOutput"), false);
        done();
      }
    });
    monitor.start();
  });

  it("marks subagent emits headless and resolves task_complete to idle", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({
        type: "session_meta",
        payload: {
          cwd: "/projects/sub",
          source: { subagent: { thread_spawn: { parent_thread_id: "root", agent_role: "explorer" } } },
          agent_role: "explorer",
        },
      }),
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      '{"type":"response_item","payload":{"type":"function_call","name":"shell_command","arguments":"{\\"command\\":\\"ls\\"}"}}',
      '{"type":"event_msg","payload":{"type":"exec_command_end"}}',
      '{"type":"event_msg","payload":{"type":"task_complete"}}',
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    const events = [];
    monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
      events.push({ state, event, headless: extra.headless, cwd: extra.cwd });
      if (event === "event_msg:task_complete") {
        assert.deepStrictEqual(events.map((entry) => entry.state), ["idle", "thinking", "working", "idle"]);
        assert.ok(events.every((entry) => entry.headless === true));
        assert.ok(events.every((entry) => entry.cwd === "/projects/sub"));
        done();
      }
    });
    monitor.start();
  });

  it("should map turn_aborted to idle", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"response_item","payload":{"type":"function_call","name":"shell_command"}}',
      '{"type":"event_msg","payload":{"type":"turn_aborted"}}',
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    const states = [];
    monitor = new CodexLogMonitor(config, (sid, state) => {
      states.push(state);
      if (states.length === 3) {
        assert.strictEqual(states[2], "idle");
        done();
      }
    });
    monitor.start();
  });

  it("dedups repeated non-boundary working states without dropping the tool boundary", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      '{"type":"response_item","payload":{"type":"function_call","name":"shell_command"}}',
      '{"type":"event_msg","payload":{"type":"exec_command_end"}}',
      '{"type":"event_msg","payload":{"type":"patch_apply_end"}}',
      '{"type":"event_msg","payload":{"type":"task_complete"}}',
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    const states = [];
    monitor = new CodexLogMonitor(config, (sid, state) => {
      states.push(state);
      if (state === "attention") {
        // The tool start survives; repeated working-like completion signals
        // remain visually deduped.
        assert.deepStrictEqual(states, ["idle", "thinking", "working", "attention"]);
        done();
      }
    });
    monitor.start();
  });

  it("should handle incremental writes (tail behavior)", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, '{"type":"session_meta","payload":{"cwd":"/tmp"}}\n');

    const config = makeConfig(tmpDir);
    const states = [];
    monitor = new CodexLogMonitor(config, (sid, state) => {
      states.push(state);
      if (state === "thinking") {
        assert.deepStrictEqual(states, ["idle", "thinking"]);
        done();
      }
    });
    monitor.start();

    // Append after a delay (simulates Codex writing during session)
    setTimeout(() => {
      fs.appendFileSync(testFile, '{"type":"event_msg","payload":{"type":"task_started"}}\n');
    }, 200);
  });

  it("advances only by bytesRead when a poll encounters a short read", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const firstLine = '{"type":"session_meta","payload":{"cwd":"/tmp"}}\n';
    fs.writeFileSync(testFile, firstLine +
      '{"type":"event_msg","payload":{"type":"task_started"}}\n');
    const events = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event) => {
      events.push({ sid, state, event });
    });

    const originalReadSync = fs.readSync;
    fs.readSync = (fd, buffer, offset, length, position) =>
      originalReadSync(fd, buffer, offset, Math.min(length, Buffer.byteLength(firstLine)), position);
    try {
      monitor._poll();
    } finally {
      fs.readSync = originalReadSync;
    }
    assert.deepStrictEqual(events.map((entry) => entry.state), ["idle"]);

    monitor._poll();
    assert.deepStrictEqual(events.map((entry) => entry.state), ["idle", "thinking"]);
  });

  it("caps one rollout read at 4 MiB and keeps replay initialization until snapshot EOF", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const line = "x".repeat(1023) + "\n";
    fs.writeFileSync(testFile,
      JSON.stringify({ type: "session_meta", payload: { cwd: "/large" } }) + "\n" +
      line.repeat(5200));
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {});

    const first = monitor._pollFile(testFile, path.basename(testFile));
    const tracked = monitor._tracked.get(testFile);
    assert.ok(first.requestedBytes <= 4 * 1024 * 1024);
    assert.ok(first.bytesRead <= 4 * 1024 * 1024);
    assert.ok(tracked.offset > 0 && tracked.offset < fs.statSync(testFile).size);
    assert.strictEqual(tracked.initializingUserInputs, true);
    assert.strictEqual(monitor._replayWork.has(testFile), true);

    monitor._pollFile(testFile, path.basename(testFile));
    assert.strictEqual(tracked.offset, fs.statSync(testFile).size);
    assert.strictEqual(tracked.initializingUserInputs, false);
    assert.strictEqual(monitor._replayWork.has(testFile), false);
  });

  it("does not flash a pending question whose resolution is in a later quantum", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const request = JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "request_user_input",
        call_id: "call_cross_quantum",
        arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick", options: [] }] }),
      },
    });
    const resolution = JSON.stringify({
      type: "response_item",
      payload: { type: "function_call_output", call_id: "call_cross_quantum", output: "{}" },
    });
    const fillerLine = "x".repeat(1023) + "\n";
    fs.writeFileSync(testFile, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/cross-quantum" } }),
      request,
      fillerLine.repeat(4200).slice(0, -1),
      resolution,
    ].join("\n") + "\n");
    const requests = [];
    const resolved = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {}, {
      onUserInputRequest: (...args) => requests.push(args),
      onUserInputResolved: (...args) => resolved.push(args),
    });

    monitor._pollFile(testFile, TEST_FILENAME);
    assert.strictEqual(monitor._tracked.get(testFile).initializingUserInputs, true);
    assert.deepStrictEqual(requests, []);
    monitor._pollFile(testFile, TEST_FILENAME);
    assert.strictEqual(monitor._tracked.get(testFile).initializingUserInputs, false);
    assert.deepStrictEqual(requests, []);
    assert.deepStrictEqual(resolved, []);
  });

  it("does not discard a >64 KiB short read that has not reached snapshot EOF", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const record = JSON.stringify({
      type: "session_meta",
      payload: { cwd: "/short", blob: "界".repeat(80 * 1024) },
    }) + "\n";
    fs.writeFileSync(testFile, record);
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {});

    const originalReadSync = fs.readSync;
    fs.readSync = (fd, buffer, offset, length, position) =>
      originalReadSync(fd, buffer, offset, Math.min(length, 96 * 1024), position);
    try {
      const first = monitor._pollFile(testFile, path.basename(testFile));
      assert.strictEqual(first.kind, "incomplete");
      assert.strictEqual(monitor._tracked.get(testFile).offset, 0);
    } finally {
      fs.readSync = originalReadSync;
    }

    monitor._pollFile(testFile, path.basename(testFile));
    assert.strictEqual(monitor._tracked.get(testFile).offset, Buffer.byteLength(record));
  });

  it("finalizes replay after scanning a small incomplete EOF without committing its tail", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, '{"type":"event_msg","payload":{"type":"task_');
    const events = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event) => {
      events.push({ sid, state, event });
    });

    monitor._pollFile(testFile, path.basename(testFile));
    const tracked = monitor._tracked.get(testFile);
    assert.strictEqual(tracked.offset, 0);
    assert.strictEqual(tracked.initializingUserInputs, false);
    assert.strictEqual(monitor._replayWork.has(testFile), false);

    fs.appendFileSync(testFile, 'started"}}\n');
    monitor._pollFile(testFile, path.basename(testFile));
    assert.deepStrictEqual(events.map((entry) => entry.event), ["event_msg:task_started"]);
  });

  it("abandons a stuck replay at validated EOF without replaying emitted lifecycle", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const prefix = [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/stuck" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }),
      JSON.stringify({ type: "response_item", payload: { type: "function_call", name: "shell_command" } }),
    ].join("\n") + "\n";
    const fillerLine = "x".repeat(1023) + "\n";
    const filler = fillerLine.repeat(Math.ceil(
      (4 * 1024 * 1024 + 4096 - Buffer.byteLength(prefix)) / Buffer.byteLength(fillerLine)
    ));
    fs.writeFileSync(testFile, prefix + filler);
    const events = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event) => {
      events.push({ sid, state, event });
    });

    monitor._pollFile(testFile, path.basename(testFile));
    const item = monitor._replayWork.get(testFile);
    assert.ok(item, "the >4 MiB replay must remain admitted after its first quantum");
    assert.deepStrictEqual(events.map((entry) => entry.event).slice(0, 3), [
      "session_meta",
      "event_msg:task_started",
      "response_item:function_call",
    ]);
    item.lastProgressAt = Date.now() - 31_000;
    events.length = 0;

    const originalReadSync = fs.readSync;
    fs.readSync = () => 0;
    try {
      for (let i = 0; i < 8; i++) monitor._pollFile(testFile, path.basename(testFile));
    } finally {
      fs.readSync = originalReadSync;
    }
    const ledger = monitor._readPositions.get(testFile);
    assert.strictEqual(monitor._replayWork.has(testFile), false);
    assert.strictEqual(ledger.offset, fs.statSync(testFile).size);
    assert.ok(ledger.readBackoffUntil > Date.now());
    assert.deepStrictEqual(events, []);

    fs.appendFileSync(testFile,
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }) + "\n");
    assert.strictEqual(monitor._pollFile(testFile, path.basename(testFile)).kind, "backoff");
    ledger.readBackoffUntil = Date.now() - 1;
    monitor._pollFile(testFile, path.basename(testFile));
    assert.deepStrictEqual(events.map((entry) => ({ state: entry.state, event: entry.event })), [{
      state: "attention",
      event: "event_msg:task_complete",
    }]);
  });

  it("continues exponential backoff when a validated baseline keeps failing", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const prefix = JSON.stringify({ type: "session_meta", payload: { cwd: "/stuck-again" } }) + "\n";
    const fillerLine = "x".repeat(1023) + "\n";
    const filler = fillerLine.repeat(Math.ceil(
      (4 * 1024 * 1024 + 4096 - Buffer.byteLength(prefix)) / Buffer.byteLength(fillerLine)
    ));
    fs.writeFileSync(testFile, prefix + filler);
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {});

    monitor._pollFile(testFile, path.basename(testFile));
    const item = monitor._replayWork.get(testFile);
    item.lastProgressAt = Date.now() - 31_000;
    const originalReadSync = fs.readSync;
    fs.readSync = () => 0;
    try {
      for (let i = 0; i < 8; i++) monitor._pollFile(testFile, path.basename(testFile));
    } finally {
      fs.readSync = originalReadSync;
    }

    const ledger = monitor._readPositions.get(testFile);
    assert.strictEqual(ledger.readBackoffLevel, 1);
    fs.appendFileSync(testFile,
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }) + "\n");
    ledger.readBackoffUntil = Date.now() - 1;
    const secondFailureStartedAt = Date.now();
    let reads = 0;
    fs.readSync = () => { reads += 1; return 0; };
    try {
      assert.strictEqual(monitor._pollFile(testFile, path.basename(testFile)).kind, "no-progress");
      assert.strictEqual(monitor._readPositions.get(testFile).readBackoffLevel, 2);
      assert.ok(
        monitor._readPositions.get(testFile).readBackoffUntil >= secondFailureStartedAt + 59_000,
        "the second failure epoch must back off for about 60 seconds"
      );
      assert.strictEqual(monitor._pollFile(testFile, path.basename(testFile)).kind, "backoff");
      assert.strictEqual(reads, 1, "the active backoff must prevent per-poll read retries");
    } finally {
      fs.readSync = originalReadSync;
    }
  });

  it("bounds a whole poll to 16 MiB of requests and advances the cyclic cursor", () => {
    const filePaths = [];
    for (let i = 0; i < 10; i++) {
      const filePath = path.join(dateDir, uniqueRolloutName(i));
      fs.writeFileSync(filePath, "");
      fs.truncateSync(filePath, 5 * 1024 * 1024);
      filePaths.push(filePath);
    }
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {});

    const originalReadSync = fs.readSync;
    const originalStatSync = fs.statSync;
    const originalBufferAlloc = Buffer.alloc;
    const requested = [];
    const allocations = [];
    let rolloutStats = 0;
    fs.readSync = (fd, buffer, offset, length, position) => {
      requested.push(length);
      return originalReadSync(fd, buffer, offset, length, position);
    };
    fs.statSync = (...args) => {
      if (typeof args[0] === "string" && args[0].startsWith(dateDir + path.sep)) rolloutStats += 1;
      return originalStatSync(...args);
    };
    Buffer.alloc = (size, ...args) => {
      if (size > 0) allocations.push(size);
      return originalBufferAlloc(size, ...args);
    };
    try {
      monitor._poll();
    } finally {
      fs.readSync = originalReadSync;
      fs.statSync = originalStatSync;
      Buffer.alloc = originalBufferAlloc;
    }

    assert.ok(requested.length > 0);
    assert.ok(requested.every((length) => length <= 4 * 1024 * 1024));
    assert.strictEqual(requested.reduce((sum, length) => sum + length, 0), 16 * 1024 * 1024);
    assert.ok(allocations.every((length) => length <= 4 * 1024 * 1024));
    assert.strictEqual(allocations.reduce((sum, length) => sum + length, 0), 16 * 1024 * 1024);
    assert.ok(rolloutStats <= 64, `expected at most 64 rollout stat attempts, got ${rolloutStats}`);
    const firstOffsets = new Map(filePaths.map((filePath) => [
      filePath,
      monitor._tracked.get(filePath) ? monitor._tracked.get(filePath).offset : 0,
    ]));

    monitor._poll();
    assert.ok(
      filePaths.some((filePath) => (
        (monitor._tracked.get(filePath) ? monitor._tracked.get(filePath).offset : 0)
        > firstOffsets.get(filePath)
      )),
      "a later poll must continue the cyclic backlog instead of restarting at the first file"
    );
  });

  it("defers an intact 3 MiB quantum when only 1 MiB remains, then reads it whole", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const fileSize = 3 * 1024 * 1024;
    fs.writeFileSync(testFile, "");
    fs.truncateSync(testFile, fileSize);
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {});

    const originalReadSync = fs.readSync;
    const requested = [];
    fs.readSync = (fd, buffer, offset, length, position) => {
      requested.push(length);
      return originalReadSync(fd, buffer, offset, length, position);
    };
    try {
      const constrained = { remainingRequestBytes: 1024 * 1024 };
      assert.deepStrictEqual(
        monitor._pollFile(testFile, path.basename(testFile), constrained),
        { kind: "budget", requestedBytes: 0, bytesRead: 0 }
      );
      assert.deepStrictEqual(requested, [], "an undersized remainder must not issue a fragmentary read");
      assert.strictEqual(constrained.remainingRequestBytes, 1024 * 1024);
      assert.strictEqual(monitor._tracked.get(testFile).offset, 0);

      const nextPoll = { remainingRequestBytes: 16 * 1024 * 1024 };
      const result = monitor._pollFile(testFile, path.basename(testFile), nextPoll);
      assert.strictEqual(result.kind, "discarded");
      assert.deepStrictEqual(requested, [fileSize]);
      assert.strictEqual(monitor._tracked.get(testFile).offset, fileSize);
      assert.strictEqual(monitor._replayWork.has(testFile), false);
    } finally {
      fs.readSync = originalReadSync;
    }
  });

  it("shares the 64-attempt cap with active-day discovery and visits new paths next poll", () => {
    const filePaths = [];
    for (let i = 0; i < 80; i++) {
      const filePath = path.join(dateDir, uniqueRolloutName(i));
      fs.writeFileSync(filePath, "");
      filePaths.push(filePath);
    }
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {});
    const originalStatSync = fs.statSync;
    const callsByPoll = [];
    let current = null;
    fs.statSync = (...args) => {
      if (current && typeof args[0] === "string" && args[0].startsWith(dateDir + path.sep)) {
        current.push(args[0]);
      }
      return originalStatSync(...args);
    };
    try {
      current = [];
      monitor._poll();
      callsByPoll.push(current);
      current = [];
      monitor._poll();
      callsByPoll.push(current);
    } finally {
      fs.statSync = originalStatSync;
    }

    assert.ok(callsByPoll[0].length <= 64);
    assert.ok(callsByPoll[1].length <= 64);
    const first = new Set(callsByPoll[0]);
    assert.ok(callsByPoll[1].some((filePath) => !first.has(filePath)));
  });

  function makeColdRollouts(count, firstIndex = 0, dir = dateDir) {
    const old = new Date(Date.now() - 10 * 60 * 1000);
    return Array.from({ length: count }, (_, index) => {
      const filePath = path.join(dir, uniqueRolloutName(firstIndex + index));
      fs.writeFileSync(filePath, "");
      fs.utimesSync(filePath, old, old);
      return filePath;
    });
  }

  function preparePollingMonitor(onStateChange = () => {}, options = {}) {
    monitor = new CodexLogMonitor(makeConfig(tmpDir), onStateChange, { codexDir: tmpDir, ...options });
    // Isolate scheduling from the independent startup and old-directory walks.
    monitor._didInitialRecoveryScan = true;
    monitor._activeDayDirsCache = [];
    monitor._activeDayDirsCacheAt = Date.now();
  }

  function pollRolloutStats() {
    const originalStatSync = fs.statSync;
    const visited = [];
    fs.statSync = (filePath, ...args) => {
      if (typeof filePath === "string" && filePath.startsWith(tmpDir + path.sep)
        && path.basename(filePath).startsWith("rollout-") && filePath.endsWith(".jsonl")) visited.push(filePath);
      return originalStatSync(filePath, ...args);
    };
    try {
      monitor._poll();
    } finally {
      fs.statSync = originalStatSync;
    }
    return visited;
  }

  function readHotRollouts(count) {
    return Array.from({ length: count }, (_, index) => {
      const filePath = path.join(dateDir, uniqueRolloutName(1000 + index));
      fs.writeFileSync(filePath, JSON.stringify({ type: "session_meta", payload: { cwd: "/hot" } }) + "\n");
      monitor._pollFile(filePath, path.basename(filePath));
      return filePath;
    });
  }

  function skipColdFileNextPoll(filePath) {
    const files = fs.readdirSync(dateDir);
    monitor._pollCursor = (files.indexOf(path.basename(filePath)) + 1) % files.length;
  }

  function delegatedRolloutText() {
    const timestamp = new Date().toISOString();
    return [
      JSON.stringify({ timestamp, type: "session_meta", payload: {
        cwd: "/child", source: { subagent: { thread_spawn: {
          parent_thread_id: "00000000-0000-4000-8000-000000000099",
        } } },
      } }),
      JSON.stringify({ timestamp, type: "event_msg", payload: { type: "task_started", turn_id: "child-turn" } }),
    ].join("\n") + "\n";
  }

  it("rollout polling: reads and publishes a hot append next poll at any cold cursor", () => {
    makeColdRollouts(200);
    const events = [];
    preparePollingMonitor((sid, state, event) => events.push({ sid, state, event }));
    const [hot] = readHotRollouts(1);
    monitor._poll();
    const files = fs.readdirSync(dateDir);
    const afterHot = (files.indexOf(path.basename(hot)) + 1) % files.length;

    for (const cursor of [afterHot, (afterHot + 65) % files.length, (afterHot + 130) % files.length]) {
      monitor._pollCursor = cursor;
      events.length = 0;
      fs.appendFileSync(hot, JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }) + "\n");
      const visited = pollRolloutStats();
      assert.strictEqual(visited.filter((filePath) => filePath === hot).length, 1);
      assert.ok(events.some((entry) => entry.event === "event_msg:task_started"));
    }
  });

  it("rollout polling: discovers a new delegated rollout and publishes start next poll", () => {
    makeColdRollouts(200);
    const children = [];
    preparePollingMonitor(() => {}, { onSubagentActivity: (parentId, entry) => children.push({ parentId, ...entry }) });
    monitor._poll();
    const child = path.join(dateDir, uniqueRolloutName(9000));
    const timestamp = new Date().toISOString();
    fs.writeFileSync(child, [
      JSON.stringify({ timestamp, type: "session_meta", payload: {
        cwd: "/child", source: { subagent: { thread_spawn: {
          parent_thread_id: "019d23d4-f1a9-7633-b9c7-758327137228", depth: 1,
        } } },
      } }),
      JSON.stringify({ timestamp, type: "event_msg", payload: { type: "task_started", turn_id: "new-child-turn" } }),
    ].join("\n") + "\n");
    const files = fs.readdirSync(dateDir);
    monitor._pollCursor = (files.indexOf(path.basename(child)) + 1) % files.length;

    assert.ok(pollRolloutStats().includes(child));
    assert.ok(children.some((entry) => entry.phase === "start"));
  });

  it("rollout polling: drops missing priority paths but retains transient stat failures", () => {
    preparePollingMonitor();
    monitor._poll();
    const failures = new Map(["ENOENT", "ENOTDIR", "EBUSY"].map((code, index) => {
      const filePath = path.join(dateDir, uniqueRolloutName(9000 + index));
      // Keep each entry visible to readdir, as a dangling symlink would be.
      fs.writeFileSync(filePath, "");
      return [filePath, code];
    }));
    const originalStatSync = fs.statSync;
    fs.statSync = (filePath, ...args) => {
      if (failures.has(filePath)) throw Object.assign(new Error("simulated stat failure"), { code: failures.get(filePath) });
      return originalStatSync(filePath, ...args);
    };
    try {
      const visited = pollRolloutStats();
      for (const [filePath, code] of failures) {
        assert.strictEqual(visited.filter((entry) => entry === filePath).length, 1);
        assert.strictEqual(monitor._pendingPriorityFiles.has(filePath), code === "EBUSY", code);
      }
    } finally {
      fs.statSync = originalStatSync;
    }
  });

  it("rollout polling: caps hot attempts at 24 and rotates all 30 within two polls", () => {
    makeColdRollouts(200);
    preparePollingMonitor();
    const hot = new Set(readHotRollouts(30));
    monitor._poll();
    const visitedHot = new Set();
    for (let round = 0; round < 2; round++) {
      const visited = pollRolloutStats().filter((filePath) => hot.has(filePath));
      assert.strictEqual(visited.length, 24, "hot work must use its capped share");
      for (const filePath of visited) visitedHot.add(filePath);
    }
    assert.strictEqual(visitedHot.size, 30);
  });

  it("rollout polling: keeps all 40 new paths hot until their first attempt", () => {
    makeColdRollouts(200);
    preparePollingMonitor();
    monitor._poll();
    const added = new Set(makeColdRollouts(40, 1000));
    const visitedNew = new Set();
    for (let round = 0; round < 2; round++) {
      // Already-attempted old-mtime paths may be visited again by cold polling.
      const visited = pollRolloutStats().filter((filePath) => added.has(filePath) && !visitedNew.has(filePath));
      assert.ok(visited.length <= 24);
      if (round === 0) assert.strictEqual(visited.length, 24);
      for (const filePath of visited) visitedNew.add(filePath);
    }
    assert.strictEqual(visitedNew.size, 40);
    assert.ok([...added].every((filePath) => !monitor._tracked.has(filePath)),
      "old-mtime newcomers must only establish a growth baseline");
  });

  it("rollout polling: baselines existing paths and continues the cold cursor on poll two", () => {
    makeColdRollouts(200);
    preparePollingMonitor();
    const first = pollRolloutStats();
    const second = pollRolloutStats();
    assert.strictEqual(first.length, 64);
    assert.strictEqual(second.length, 64);
    assert.strictEqual(new Set([...first, ...second]).size, 128,
      "existing paths must stay cold while their cursor advances");
  });

  it("rollout polling: skips deferred backoff without reducing cold stat attempts", () => {
    makeColdRollouts(200);
    preparePollingMonitor();
    monitor._poll();
    const blocked = new Set(fs.readdirSync(dateDir).slice(0, 80).map((file) => path.join(dateDir, file)));
    for (const filePath of blocked) {
      monitor._enqueueDeferred(filePath, path.basename(filePath), readStats(fs.statSync, filePath), "recent",
        { notBefore: Date.now() + 60_000 });
    }
    monitor._pollCursor = 0;

    const visited = pollRolloutStats();
    assert.strictEqual(visited.length, 64, "skipping deferred candidates must leave the stat budget available");
    assert.strictEqual(new Set(visited).size, 64);
    assert.ok(visited.every((filePath) => !blocked.has(filePath)));
  });

  it("rollout polling: keeps a budget-blocked new path hot for the next poll", () => {
    makeColdRollouts(200);
    const events = [];
    preparePollingMonitor((sid, state, event) => events.push({ sid, state, event }));
    const hot = readHotRollouts(4);
    monitor._poll();
    const quantum = " ".repeat(4 * 1024 * 1024 - 1) + "\n";
    for (const filePath of hot) fs.appendFileSync(filePath, quantum);
    const added = path.join(dateDir, uniqueRolloutName(9000));
    fs.writeFileSync(added, JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }) + "\n");
    const hotPaths = new Set([...hot, added]);
    const hotOrder = fs.readdirSync(dateDir).map((file) => path.join(dateDir, file))
      .filter((filePath) => hotPaths.has(filePath));
    // Read the four full quanta first, leaving the newcomer no byte budget.
    monitor._hotPollCursor = (hotOrder.indexOf(added) + 1) % hotOrder.length;
    events.length = 0;

    assert.ok(pollRolloutStats().includes(added));
    assert.strictEqual(monitor._tracked.get(added).offset, 0);
    assert.ok(monitor._replayWork.has(added));
    assert.deepStrictEqual(events, []);
    // The unread newcomer keeps its existing pending priority. Park the cold
    // cursor past its replay so the next poll must use that priority.
    monitor._pollCursor = 1;

    assert.ok(pollRolloutStats().includes(added));
    assert.strictEqual(monitor._tracked.get(added).offset, fs.statSync(added).size);
    assert.ok(events.some((entry) => entry.event === "event_msg:task_started"));
  });

  it("rollout polling: promotes a budget-blocked tracked cold path for the next poll", () => {
    makeColdRollouts(200);
    const events = [];
    preparePollingMonitor((sid, state, event) => events.push({ sid, state, event }));
    const cold = path.join(dateDir, uniqueRolloutName(9000));
    fs.writeFileSync(cold, JSON.stringify({ type: "session_meta", payload: { cwd: "/cold" } }) + "\n");
    monitor._pollFile(cold, path.basename(cold));
    monitor._poll();
    const hot = new Set(readHotRollouts(4));
    const quantum = " ".repeat(4 * 1024 * 1024 - 1) + "\n";
    for (const filePath of hot) fs.appendFileSync(filePath, quantum);
    fs.appendFileSync(cold, JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }) + "\n");
    const old = Date.now() - 10 * 60 * 1000;
    fs.utimesSync(cold, new Date(old), new Date(old));
    monitor._tracked.get(cold).lastReadAt = old;
    const offset = monitor._tracked.get(cold).offset;
    const coldOrder = fs.readdirSync(dateDir).map((file) => path.join(dateDir, file))
      .filter((filePath) => !hot.has(filePath));
    monitor._pollCursor = coldOrder.indexOf(cold);
    events.length = 0;

    // Four hot quanta exactly exhaust the budget, so the first cold path stops
    // before reading and must acquire priority for its next attempt.
    assert.ok(pollRolloutStats().includes(cold));
    assert.strictEqual(monitor._tracked.get(cold).offset, offset);
    assert.deepStrictEqual(events, []);

    assert.ok(pollRolloutStats().includes(cold));
    assert.strictEqual(monitor._tracked.get(cold).offset, fs.statSync(cold).size);
    assert.ok(events.some((entry) => entry.event === "event_msg:task_started"));
  });

  for (const initial of ["empty", "partial"]) {
    it(`rollout polling: keeps an initially ${initial} rollout hot until its first records arrive`, () => {
      makeColdRollouts(200);
      const children = [];
      preparePollingMonitor(() => {}, { onSubagentActivity: (parentId, entry) => children.push({ parentId, ...entry }) });
      monitor._poll();
      const added = path.join(dateDir, uniqueRolloutName(9000));
      const content = delegatedRolloutText();
      const prefixLength = initial === "empty" ? 0 : Math.floor(content.indexOf("\n") / 2);
      fs.writeFileSync(added, content.slice(0, prefixLength));
      assert.ok(pollRolloutStats().includes(added));
      assert.strictEqual(monitor._tracked.get(added).offset, 0);
      assert.deepStrictEqual(children, []);

      skipColdFileNextPoll(added);
      fs.appendFileSync(added, content.slice(prefixLength));
      assert.ok(pollRolloutStats().includes(added));
      assert.ok(children.some((entry) => entry.phase === "start"));
    });
  }

  it("rollout polling: removes an already old empty newcomer from priority after one stat", () => {
    makeColdRollouts(200);
    preparePollingMonitor();
    monitor._poll();
    const [added] = makeColdRollouts(1, 9000);

    assert.ok(pollRolloutStats().includes(added));
    assert.strictEqual(monitor._tracked.has(added), false, "old mtime must only establish a growth baseline");
    skipColdFileNextPoll(added);
    assert.ok(!pollRolloutStats().includes(added), "old empty paths must return to cold rotation");
  });

  it("rollout polling: ages an unread empty newcomer out of priority after five minutes", () => {
    makeColdRollouts(200);
    preparePollingMonitor();
    monitor._poll();
    const added = path.join(dateDir, uniqueRolloutName(9000));
    fs.writeFileSync(added, "");
    assert.ok(pollRolloutStats().includes(added));
    const later = fs.statSync(added).mtimeMs + 5 * 60 * 1000 + 1;
    const originalNow = Date.now;
    Date.now = () => later;
    try {
      monitor._activeDayDirsCacheAt = later;
      assert.ok(pollRolloutStats().includes(added), "an aged pending path needs one final stat to expire");
      skipColdFileNextPoll(added);
      assert.ok(!pollRolloutStats().includes(added), "an empty path must not reserve priority indefinitely");
    } finally {
      Date.now = originalNow;
    }
  });

  it("rollout polling: repeated EOF visits do not renew the five-minute read window", () => {
    makeColdRollouts(200);
    preparePollingMonitor();
    const [hot] = readHotRollouts(1);
    monitor._poll();
    const readAt = monitor._tracked.get(hot).lastReadAt;
    const originalNow = Date.now;
    let now = readAt;
    Date.now = () => now;
    try {
      for (let minute = 1; minute <= 4; minute++) {
        now = readAt + minute * 60 * 1000;
        monitor._activeDayDirsCacheAt = now;
        assert.ok(pollRolloutStats().includes(hot));
      }
      now = readAt + 5 * 60 * 1000 + 1;
      monitor._activeDayDirsCacheAt = now;
      skipColdFileNextPoll(hot);
      assert.ok(!pollRolloutStats().includes(hot), "EOF must not make an inactive rollout stay hot");
    } finally {
      Date.now = originalNow;
    }
  });

  it("rollout polling: discarded oversized content without a newline establishes read heat", () => {
    makeColdRollouts(200);
    const events = [];
    preparePollingMonitor((sid, state, event) => events.push({ sid, state, event }));
    const hot = path.join(dateDir, uniqueRolloutName(9000));
    fs.writeFileSync(hot, "x".repeat(65537));
    assert.strictEqual(monitor._pollFile(hot, path.basename(hot)).kind, "discarded");
    monitor._poll();

    skipColdFileNextPoll(hot);
    fs.appendFileSync(hot, JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }) + "\n");
    assert.ok(pollRolloutStats().includes(hot));
    assert.ok(events.some((entry) => entry.event === "event_msg:task_started"));
  });

  it("rollout polling: a hot byte-budget stop prevents cold stats in the same poll", () => {
    makeColdRollouts(200);
    preparePollingMonitor();
    const hot = new Set(readHotRollouts(5));
    monitor._poll();
    const order = fs.readdirSync(dateDir).map((file) => path.join(dateDir, file))
      .filter((filePath) => hot.has(filePath));
    const quantum = " ".repeat(4 * 1024 * 1024 - 1) + "\n";
    for (const filePath of order.slice(0, 4)) fs.appendFileSync(filePath, quantum);
    const blocked = order[4];
    const offset = monitor._tracked.get(blocked).offset;
    fs.appendFileSync(blocked, "\n");
    monitor._hotPollCursor = 0;

    const visited = pollRolloutStats();
    assert.strictEqual(monitor._tracked.get(blocked).offset, offset, "the fifth quantum must hit the byte budget");
    assert.strictEqual(visited.length, 5, "cold files must wait after a hot byte-budget stop");
    assert.ok(visited.every((filePath) => hot.has(filePath)));
  });

  it("rollout polling: deferred backoff retains pending priority until the request is due", () => {
    makeColdRollouts(200);
    const children = [];
    preparePollingMonitor(() => {}, { onSubagentActivity: (parentId, entry) => children.push({ parentId, ...entry }) });
    monitor._poll();
    const added = path.join(dateDir, uniqueRolloutName(9000));
    fs.writeFileSync(added, delegatedRolloutText());
    monitor._enqueueDeferred(added, path.basename(added), readStats(fs.statSync, added), "recent",
      { notBefore: Date.now() + 60_000 });
    for (let round = 0; round < 2; round++) {
      assert.ok(!pollRolloutStats().includes(added));
      assert.ok(monitor._pendingPriorityFiles.has(added), "backoff is not a completed priority attempt");
    }

    monitor._deferredRecent.get(added).notBefore = Date.now() - 1;
    monitor._pollCursor = 1;
    assert.ok(pollRolloutStats().includes(added));
    assert.ok(children.some((entry) => entry.phase === "start"));
    assert.strictEqual(monitor._pendingPriorityFiles.has(added), false);
  });

  it("rollout polling: visits every cold path despite 30 continuously hot paths", () => {
    const cold = new Set(makeColdRollouts(300));
    preparePollingMonitor();
    readHotRollouts(30);
    const visitedCold = new Set();
    const rounds = Math.ceil(cold.size / (64 - 24)) + 1;
    for (let round = 0; round < rounds; round++) {
      for (const filePath of pollRolloutStats()) {
        if (cold.has(filePath)) visitedCold.add(filePath);
      }
    }
    assert.strictEqual(visitedCold.size, cold.size);
  });

  it("rollout polling: shares 64 attempts with 16 discovery stats without duplicate candidate visits", () => {
    makeColdRollouts(200);
    preparePollingMonitor();
    readHotRollouts(30);
    const oldDir = path.join(tmpDir, "2000", "01", "01");
    fs.mkdirSync(oldDir, { recursive: true });
    const discovery = new Set(makeColdRollouts(16, 5000, oldDir));
    monitor._recentDayDirsCache = [dateDir];
    monitor._recentDayDirsCacheAt = Date.now();
    monitor._recentDayDirsDateKey = monitor._getLocalDateKey();
    monitor._activeDayWalker = {
      years: ["2000"], yearIndex: 0, months: ["01"], monthIndex: 0,
      days: ["01"], dayIndex: 0, files: [...discovery].map((filePath) => path.basename(filePath)),
      fileIndex: 0, found: new Set(), complete: false,
    };

    const visited = pollRolloutStats();
    assert.strictEqual(visited.filter((filePath) => discovery.has(filePath)).length, 16);
    assert.strictEqual(visited.length, 64);
    assert.strictEqual(new Set(visited).size, visited.length);
    assert.ok(visited.some((filePath) => !discovery.has(filePath)));
  });

  it("rollout polling: expires read heat after five minutes even when event time is fresh", () => {
    makeColdRollouts(200);
    preparePollingMonitor();
    const [hot] = readHotRollouts(1);
    monitor._poll();
    const files = fs.readdirSync(dateDir);
    monitor._pollCursor = (files.indexOf(path.basename(hot)) + 1) % files.length;
    const originalNow = Date.now;
    const later = Date.now() + 5 * 60 * 1000 + 1;
    Date.now = () => later;
    try {
      monitor._activeDayDirsCacheAt = later;
      monitor._tracked.get(hot).lastEventTime = later;
      assert.ok(!pollRolloutStats().includes(hot), "expired heat must use the cold cursor");
    } finally {
      Date.now = originalNow;
    }
  });

  it("rollout polling: preserves hot replay quanta and deferred notBefore and source", () => {
    preparePollingMonitor();
    monitor._poll();
    const replay = path.join(dateDir, uniqueRolloutName(1000));
    fs.writeFileSync(replay, "x".repeat(1023) + "\n");
    fs.truncateSync(replay, 5 * 1024 * 1024);
    const [deferred] = makeColdRollouts(1, 1001);
    fs.writeFileSync(deferred, JSON.stringify({ type: "session_meta", payload: { cwd: "/deferred" } }) + "\n");
    const old = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(replay, old, old);
    fs.utimesSync(deferred, old, old);
    monitor._pollFile(replay, path.basename(replay));
    monitor._enqueueDeferred(deferred, path.basename(deferred), readStats(fs.statSync, deferred), "background",
      { notBefore: Date.now() + 60_000 });
    const offset = monitor._tracked.get(replay).offset;

    const first = pollRolloutStats();
    assert.strictEqual(first.filter((filePath) => filePath === replay).length, 1);
    assert.ok(monitor._tracked.get(replay).offset > offset);
    assert.ok(!first.includes(deferred), "hot discovery must honor deferred backoff before stat");
    assert.strictEqual(monitor._tracked.has(deferred), false);

    monitor._deferredBackground.get(deferred).notBefore = Date.now() - 1;
    monitor._pollCursor = 0;
    const second = pollRolloutStats();
    assert.strictEqual(second.filter((filePath) => filePath === deferred).length, 1);
    assert.strictEqual(monitor._tracked.get(deferred).offset, fs.statSync(deferred).size,
      "a due deferred source must bypass the normal old-mtime pickup gate");
  });

  it("deduplicates one admitted replay that is also found by normal discovery", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, "x".repeat(1023) + "\n");
    fs.truncateSync(testFile, 5 * 1024 * 1024);
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {});
    monitor._pollFile(testFile, path.basename(testFile));
    assert.strictEqual(monitor._replayWork.has(testFile), true);

    const originalReadSync = fs.readSync;
    let reads = 0;
    fs.readSync = (...args) => {
      reads += 1;
      return originalReadSync(...args);
    };
    try {
      monitor._poll();
    } finally {
      fs.readSync = originalReadSync;
    }
    assert.strictEqual(reads, 1, "the replay/normal duplicate path must get only one quantum");
  });

  it("keeps an unfinished admitted replay out of both active and retired LRU eviction", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const prefix = [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/lru-replay" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "request_user_input",
          call_id: "call_lru_replay",
          arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
        },
      }),
    ].join("\n") + "\n";
    fs.writeFileSync(testFile, prefix);
    fs.truncateSync(testFile, 5 * 1024 * 1024);
    const oldTime = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(testFile, oldTime, oldTime);

    const emitted = [];
    const requests = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (...args) => emitted.push(args), {
      onUserInputRequest: (...args) => requests.push(args),
    });
    assert.strictEqual(monitor._pollFile(testFile, path.basename(testFile)).kind, "progress");
    const replay = monitor._tracked.get(testFile);
    assert.ok(replay);
    assert.strictEqual(monitor._replayWork.has(testFile), true);
    assert.strictEqual(replay.backfilling, true);
    assert.strictEqual(replay.lastState, "thinking");
    assert.ok(replay.pendingUserInputs.has("call_lru_replay"));
    assert.deepStrictEqual(emitted, []);
    assert.deepStrictEqual(requests, []);
    const replayOffset = replay.offset;
    replay.lastEventTime = 1;

    for (let i = 0; i < 50; i += 1) {
      monitor._tracked.set(`ordinary-lru-${i}`, {
        hasEmittedState: true,
        lastEventTime: 100 + i,
      });
    }
    assert.strictEqual(monitor._tracked.size, 51);

    const originalRetire = monitor._retireTrackedFile;
    const retirementAttempts = [];
    monitor._retireTrackedFile = function retireWithProbe(filePath, tracked) {
      retirementAttempts.push(filePath);
      return originalRetire.call(this, filePath, tracked);
    };
    try {
      monitor._pruneTrackedFilesIfNeeded();
    } finally {
      monitor._retireTrackedFile = originalRetire;
    }

    assert.strictEqual(retirementAttempts.includes(testFile), false, "pruning must not target admitted replay work");
    assert.strictEqual(monitor._tracked.get(testFile), replay);
    assert.strictEqual(monitor._tracked.has("ordinary-lru-0"), false);
    assert.strictEqual(replay.offset, replayOffset);
    assert.strictEqual(replay.lastState, "thinking");
    assert.ok(replay.pendingUserInputs.has("call_lru_replay"));

    originalRetire.call(monitor, testFile, replay);
    assert.strictEqual(monitor._tracked.get(testFile), replay, "the retire guard must independently preserve admitted replay");
    assert.strictEqual(monitor._retiredTracked.has(testFile), false);
  });

  it("admits at most 40 replay items, reserves background capacity, and weights deferred lanes 3:1", () => {
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {});
    const recentStat = { mtimeMs: Date.now(), dev: 1, ino: 1 };
    for (let i = 0; i < 40; i++) {
      const tracker = {};
      assert.strictEqual(
        monitor._admitReplayWork(`recent-${i}`, uniqueRolloutName(i), tracker, recentStat),
        true
      );
      monitor._tracked.set(`recent-${i}`, tracker);
    }
    for (let i = 0; i < 10; i++) {
      monitor._tracked.set(`ordinary-${i}`, {
        hasEmittedState: true,
        lastEventTime: i,
      });
    }
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, "");
    fs.truncateSync(testFile, 5 * 1024 * 1024);
    const originalReadSync = fs.readSync;
    let reads = 0;
    fs.readSync = () => { reads += 1; return 0; };
    try {
      assert.strictEqual(monitor._pollFile(testFile, TEST_FILENAME).kind, "deferred");
    } finally {
      fs.readSync = originalReadSync;
    }
    assert.strictEqual(reads, 0, "a file without a work slot must not be read partially");
    assert.strictEqual(monitor._tracked.has(testFile), false);
    assert.strictEqual(monitor._tracked.size, 50);
    assert.strictEqual(monitor._tracked.has("ordinary-0"), true, "failed admission must not evict live state");
    assert.strictEqual(monitor._deferredRecent.has(testFile), true);

    monitor.stop();
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {});
    const backgroundStat = { mtimeMs: Date.now() - 10 * 60 * 1000, dev: 1, ino: 2 };
    for (let i = 0; i < 32; i++) {
      assert.strictEqual(
        monitor._admitReplayWork(`background-${i}`, uniqueRolloutName(i), {}, backgroundStat),
        true
      );
    }
    assert.strictEqual(
      monitor._admitReplayWork("background-overflow", uniqueRolloutName(99), {}, backgroundStat),
      false
    );
    assert.strictEqual(monitor._deferredBackground.has("background-overflow"), true);

    monitor.stop();
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {});
    for (let i = 0; i < 4; i++) {
      monitor._enqueueDeferred(`r${i}`, uniqueRolloutName(i), recentStat, "recent");
    }
    for (let i = 0; i < 2; i++) {
      monitor._enqueueDeferred(`b${i}`, uniqueRolloutName(i + 10), backgroundStat, "background");
    }
    assert.deepStrictEqual(
      monitor._collectDueDeferredCandidates().map((entry) => entry.filePath),
      ["r0", "r1", "r2", "b0", "r3", "b1"]
    );
  });

  it("backs off an unvalidated replay without letting mtime growth bypass notBefore", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, "x".repeat(128 * 1024));
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {});
    const originalOpenSync = fs.openSync;
    let openAttempts = 0;
    fs.openSync = (filePath, ...args) => {
      if (filePath === testFile) {
        openAttempts += 1;
        throw new Error("simulated open failure");
      }
      return originalOpenSync(filePath, ...args);
    };
    try {
      monitor._pollFile(testFile, TEST_FILENAME);
      monitor._replayWork.get(testFile).lastProgressAt = Date.now() - 31_000;
      for (let i = 1; i < 8; i++) monitor._pollFile(testFile, TEST_FILENAME);
      assert.strictEqual(monitor._replayWork.has(testFile), false);
      assert.strictEqual(monitor._tracked.has(testFile), false);
      const deferred = monitor._deferredRecent.get(testFile);
      assert.ok(deferred.notBefore > Date.now());

      const now = new Date();
      fs.utimesSync(testFile, now, now);
      const beforePoll = openAttempts;
      monitor._poll();
      assert.strictEqual(openAttempts, beforePoll, "normal discovery must honor the deferred backoff");

      deferred.notBefore = Date.now() - 1;
      const secondFailureStartedAt = Date.now();
      monitor._pollFile(testFile, TEST_FILENAME);
      monitor._replayWork.get(testFile).lastProgressAt = Date.now() - 31_000;
      for (let i = 1; i < 8; i++) monitor._pollFile(testFile, TEST_FILENAME);
      const deferredAgain = monitor._deferredRecent.get(testFile);
      assert.strictEqual(deferredAgain.retryLevel, 2);
      assert.ok(
        deferredAgain.notBefore >= secondFailureStartedAt + 59_000,
        "a second unvalidated failure should double the retry delay to about 60 seconds"
      );
    } finally {
      fs.openSync = originalOpenSync;
    }
  });

  it("backs off a deferred path whose latest stat fails", () => {
    const missingFile = path.join(dateDir, uniqueRolloutName(777));
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {});
    monitor._enqueueDeferred(missingFile, path.basename(missingFile), {
      mtimeMs: Date.now(),
      dev: 1,
      ino: 777,
    }, "recent");
    const originalStatSync = fs.statSync;
    let missingStats = 0;
    fs.statSync = (filePath, ...args) => {
      if (filePath === missingFile) missingStats += 1;
      return originalStatSync(filePath, ...args);
    };
    try {
      monitor._poll();
      const deferred = monitor._deferredRecent.get(missingFile);
      assert.strictEqual(deferred.retryLevel, 1);
      assert.ok(deferred.notBefore > Date.now());
      monitor._poll();
      assert.strictEqual(missingStats, 1, "notBefore must suppress repeated stat attempts");
    } finally {
      fs.statSync = originalStatSync;
    }
  });

  it("baselines a validated zero-byte replay to opened fstat EOF, not the pre-stat size", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, "");
    fs.truncateSync(testFile, 5 * 1024 * 1024);
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {});
    const originalStatSync = fs.statSync;
    const originalReadSync = fs.readSync;
    const actualSize = originalStatSync(testFile).size;
    fs.statSync = (candidate, ...args) => {
      const stat = originalStatSync(candidate, ...args);
      const size = typeof stat.size === "bigint" ? BigInt(actualSize + 1234) : actualSize + 1234;
      return candidate === testFile ? { ...stat, size } : stat;
    };
    fs.readSync = () => 0;
    try {
      monitor._pollFile(testFile, TEST_FILENAME);
      const item = monitor._replayWork.get(testFile);
      assert.strictEqual(item.lastValidatedSnapshotSize, actualSize);
      item.lastProgressAt = Date.now() - 31_000;
      for (let i = 1; i < 8; i++) monitor._pollFile(testFile, TEST_FILENAME);
    } finally {
      fs.statSync = originalStatSync;
      fs.readSync = originalReadSync;
    }
    const ledger = monitor._readPositions.get(testFile);
    assert.strictEqual(ledger.offset, actualSize);
    assert.notStrictEqual(ledger.offset, actualSize + 1234);
    assert.ok(ledger.readBackoffUntil > Date.now());
  });

  it("finalizes replay when pre-stat is larger but opened fstat is exactly at offset", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const contents = JSON.stringify({ type: "session_meta", payload: { cwd: "/post-fstat-eof" } }) + "\n";
    fs.writeFileSync(testFile, contents);
    const events = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event) => {
      events.push({ sid, state, event });
    });
    const stat = readStats(fs.statSync, testFile);
    const tracker = {
      offset: stat.size,
      sessionId: EXPECTED_SID,
      filePath: testFile,
      fileIdentity: monitor._getFileIdentity(stat),
      cwd: "/post-fstat-eof",
      lastEventTime: Date.now(),
      lastState: "thinking",
      lastStateEvent: "event_msg:task_started",
      hasEmittedState: false,
      hadToolUse: false,
      isSubagent: false,
      pendingUserInputs: new Map(),
      initializingUserInputs: true,
      backfilling: true,
    };
    monitor._tracked.set(testFile, tracker);
    monitor._readPositions.set(testFile, { offset: stat.size, identity: tracker.fileIdentity });
    monitor._admitReplayWork(testFile, TEST_FILENAME, tracker, stat);
    const originalStatSync = fs.statSync;
    fs.statSync = (candidate, ...args) => {
      const current = originalStatSync(candidate, ...args);
      const size = current.size + (typeof current.size === "bigint" ? 1n : 1);
      return candidate === testFile ? { ...current, size } : current;
    };
    try {
      assert.strictEqual(monitor._pollFile(testFile, TEST_FILENAME).kind, "eof");
    } finally {
      fs.statSync = originalStatSync;
    }
    assert.strictEqual(tracker.backfilling, false);
    assert.strictEqual(tracker.initializingUserInputs, false);
    assert.strictEqual(monitor._replayWork.has(testFile), false);
    assert.deepStrictEqual(events.map((entry) => entry.state), ["thinking"]);
  });

  it("keeps read backoff after both rich tracker tiers evict the path", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, "x\n");
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {});
    const stat = readStats(fs.statSync, testFile);
    const identity = monitor._getFileIdentity(stat);
    const tracker = {
      offset: 0,
      fileIdentity: identity,
      pendingUserInputs: new Map(),
      lastEventTime: 1,
    };
    monitor._tracked.set(testFile, tracker);
    monitor._readPositions.set(testFile, {
      offset: 0,
      identity,
      readBackoffUntil: Date.now() + 30_000,
      readBackoffLevel: 1,
    });
    monitor._retireTrackedFile(testFile, tracker);
    for (let i = 0; i <= 100; i++) {
      monitor._retireTrackedFile(`dummy-${i}`, { offset: 0, lastEventTime: i });
    }
    assert.strictEqual(monitor._tracked.has(testFile), false);
    assert.strictEqual(monitor._retiredTracked.has(testFile), false);
    assert.strictEqual(monitor._pollFile(testFile, TEST_FILENAME).kind, "backoff");
    const ledger = monitor._readPositions.get(testFile);
    ledger.readBackoffUntil = Date.now() - 1;
    const secondFailureStartedAt = Date.now();
    const originalStatSync = fs.statSync;
    fs.statSync = (filePath, ...args) => {
      if (filePath === testFile) throw new Error("simulated missing rollout");
      return originalStatSync(filePath, ...args);
    };
    try {
      assert.strictEqual(monitor._pollFile(testFile, TEST_FILENAME).kind, "error");
    } finally {
      fs.statSync = originalStatSync;
    }
    assert.strictEqual(monitor._readPositions.get(testFile).readBackoffLevel, 2);
    assert.ok(monitor._readPositions.get(testFile).readBackoffUntil >= secondFailureStartedAt + 59_000);
  });

  it("keeps an LF-inclusive 4 MiB record and deterministically discards one byte over", () => {
    const cap = 4 * 1024 * 1024;
    const prefix = '{"type":"session_meta","payload":{"cwd":"/boundary","blob":"';
    const suffix = '"}}\n';
    const exactFile = path.join(dateDir, TEST_FILENAME);
    const exactRecord = prefix + "a".repeat(cap - Buffer.byteLength(prefix) - Buffer.byteLength(suffix)) + suffix;
    assert.strictEqual(Buffer.byteLength(exactRecord), cap);
    fs.writeFileSync(exactFile, exactRecord);
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {});
    assert.strictEqual(monitor._pollFile(exactFile, TEST_FILENAME).kind, "progress");
    assert.strictEqual(monitor._tracked.get(exactFile).offset, cap);

    monitor.stop();
    monitor = new CodexLogMonitor(makeConfig(tmpDir), () => {});
    const oversizedFile = path.join(dateDir, uniqueRolloutName(999));
    const oversizedRecord = prefix + "a".repeat(cap + 1 - Buffer.byteLength(prefix) - Buffer.byteLength(suffix)) + suffix;
    assert.strictEqual(Buffer.byteLength(oversizedRecord), cap + 1);
    fs.writeFileSync(oversizedFile, oversizedRecord);
    assert.strictEqual(monitor._pollFile(oversizedFile, path.basename(oversizedFile)).kind, "discarded");
    assert.strictEqual(monitor._tracked.get(oversizedFile).offset, cap);
    monitor._pollFile(oversizedFile, path.basename(oversizedFile));
    assert.strictEqual(monitor._tracked.get(oversizedFile).offset, cap + 1);
  });

  it("closes the rollout fd and preserves its offset when readSync throws", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, '{"type":"session_meta","payload":{"cwd":"/tmp"}}\n');
    const events = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state) => events.push({ sid, state }));

    const originalReadSync = fs.readSync;
    const originalCloseSync = fs.closeSync;
    let closes = 0;
    fs.readSync = () => { throw new Error("simulated read failure"); };
    fs.closeSync = (fd) => {
      closes += 1;
      return originalCloseSync(fd);
    };
    try {
      monitor._poll();
    } finally {
      fs.readSync = originalReadSync;
      fs.closeSync = originalCloseSync;
    }
    assert.strictEqual(closes, 1);
    assert.deepStrictEqual(events, []);

    monitor._poll();
    assert.deepStrictEqual(events.map((entry) => entry.state), ["idle"]);
  });

  it("keeps successfully read bytes when closeSync reports an error", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, '{"type":"session_meta","payload":{"cwd":"/tmp"}}\n');
    const events = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state) => events.push({ sid, state }));

    const originalCloseSync = fs.closeSync;
    fs.closeSync = (fd) => {
      originalCloseSync(fd);
      throw new Error("simulated close failure");
    };
    try {
      monitor._poll();
    } finally {
      fs.closeSync = originalCloseSync;
    }
    assert.deepStrictEqual(events.map((entry) => entry.state), ["idle"]);
  });

  it("recovers when a rollout is truncated between statSync and readSync", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, '{"type":"session_meta","payload":{"cwd":"/tmp"}}\n');
    const events = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event) => {
      events.push({ sid, state, event });
    });
    monitor._poll();
    events.length = 0;
    fs.appendFileSync(testFile, '{"type":"event_msg","payload":{"type":"task_started"}}\n');

    const originalReadSync = fs.readSync;
    fs.readSync = () => {
      fs.truncateSync(testFile, 0);
      return 0;
    };
    try {
      monitor._poll();
    } finally {
      fs.readSync = originalReadSync;
    }
    assert.deepStrictEqual(events, []);

    monitor._poll();
    fs.appendFileSync(testFile, '{"type":"event_msg","payload":{"type":"task_started"}}\n');
    monitor._poll();
    assert.deepStrictEqual(events, [{
      sid: EXPECTED_SID,
      state: "thinking",
      event: "event_msg:task_started",
    }]);
  });

  it("uses birthtime identity when Windows reports dev and ino as zero", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const initial = '{"type":"session_meta","payload":{"cwd":"/old"}}\n';
    fs.writeFileSync(testFile, initial);
    const events = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event) => {
      events.push({ sid, state, event });
    });

    const originalStatSync = fs.statSync;
    const originalFstatSync = fs.fstatSync;
    let simulatedBirthtime = 1000;
    fs.statSync = (candidate, ...args) => {
      const stat = toNumberStats(originalStatSync(candidate, ...args));
      if (candidate !== testFile) return stat;
      return { ...stat, dev: 0, ino: 0, birthtimeMs: simulatedBirthtime };
    };
    fs.fstatSync = (fd, ...args) => {
      const stat = toNumberStats(originalFstatSync(fd, ...args));
      return { ...stat, dev: 0, ino: 0, birthtimeMs: simulatedBirthtime };
    };
    try {
      monitor._poll();
      events.length = 0;
      fs.appendFileSync(testFile, '{"type":"event_msg","payload":{"type":"task_started"}}\n');
      monitor._poll();
      assert.deepStrictEqual(events.map((entry) => entry.state), ["thinking"]);
      events.length = 0;

      const replacement = path.join(dateDir, "windows-zero-identity.jsonl");
      fs.writeFileSync(replacement, " ".repeat(Buffer.byteLength(initial)) +
        '{"type":"event_msg","payload":{"type":"task_started"}}\n');
      fs.renameSync(replacement, testFile);
      simulatedBirthtime = 2000;
      monitor._poll();
      assert.deepStrictEqual(events, []);

      fs.appendFileSync(testFile, '{"type":"event_msg","payload":{"type":"task_started"}}\n');
      monitor._poll();
      assert.deepStrictEqual(events.map((entry) => entry.state), ["thinking"]);
    } finally {
      fs.statSync = originalStatSync;
      fs.fstatSync = originalFstatSync;
    }
  });

  it("silently rebaselines an actively tracked rollout after truncation", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/old"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      '{"type":"response_item","payload":{"type":"function_call","name":"shell_command"}}',
    ].join("\n") + "\n");
    const events = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event) => {
      events.push({ sid, state, event });
    });
    monitor._poll();
    events.length = 0;

    fs.writeFileSync(testFile, '{"type":"session_meta","payload":{"cwd":"/new"}}\n');
    monitor._poll();
    assert.deepStrictEqual(events, []);

    fs.appendFileSync(testFile, '{"type":"event_msg","payload":{"type":"task_started"}}\n');
    monitor._poll();
    assert.deepStrictEqual(events, [{
      sid: EXPECTED_SID,
      state: "thinking",
      event: "event_msg:task_started",
    }]);
  });

  it("silently rebaselines an actively tracked rollout after inode replacement", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const initial = '{"type":"session_meta","payload":{"cwd":"/old"}}\n';
    fs.writeFileSync(testFile, initial);
    const events = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event) => {
      events.push({ sid, state, event });
    });
    monitor._poll();
    events.length = 0;

    const replacement = path.join(dateDir, "active-replacement.jsonl");
    fs.writeFileSync(replacement, " ".repeat(Buffer.byteLength(initial)) +
      '{"type":"event_msg","payload":{"type":"task_started"}}\n');
    fs.renameSync(replacement, testFile);
    monitor._poll();
    assert.deepStrictEqual(events, []);

    fs.appendFileSync(testFile, '{"type":"event_msg","payload":{"type":"task_started"}}\n');
    monitor._poll();
    assert.deepStrictEqual(events, [{
      sid: EXPECTED_SID,
      state: "thinking",
      event: "event_msg:task_started",
    }]);
  });

  it("silently rebaselines when a rollout is replaced between statSync and openSync", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const initial = '{"type":"session_meta","payload":{"cwd":"/old"}}\n';
    const taskStarted = '{"type":"event_msg","payload":{"type":"task_started"}}\n';
    fs.writeFileSync(testFile, initial);
    const events = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event) => {
      events.push({ sid, state, event });
    });
    monitor._poll();
    events.length = 0;

    fs.appendFileSync(testFile, taskStarted);
    const replacement = path.join(dateDir, "stat-open-replacement.jsonl");
    fs.writeFileSync(replacement, " ".repeat(Buffer.byteLength(initial)) + taskStarted);
    const originalOpenSync = fs.openSync;
    let replaced = false;
    fs.openSync = (candidate, flags, mode) => {
      if (candidate === testFile && !replaced) {
        replaced = true;
        fs.renameSync(replacement, testFile);
      }
      return originalOpenSync(candidate, flags, mode);
    };
    try {
      monitor._poll();
    } finally {
      fs.openSync = originalOpenSync;
    }
    assert.strictEqual(replaced, true);
    assert.deepStrictEqual(events, []);

    fs.appendFileSync(testFile, taskStarted);
    monitor._poll();
    assert.deepStrictEqual(events, [{
      sid: EXPECTED_SID,
      state: "thinking",
      event: "event_msg:task_started",
    }]);
  });

  it("closes the rollout fd without advancing when fstatSync fails", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, '{"type":"session_meta","payload":{"cwd":"/tmp"}}\n');
    const events = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state) => events.push({ sid, state }));

    const originalOpenSync = fs.openSync;
    const originalFstatSync = fs.fstatSync;
    const originalCloseSync = fs.closeSync;
    let rolloutFd = null;
    let closes = 0;
    fs.openSync = (candidate, flags, mode) => {
      const fd = originalOpenSync(candidate, flags, mode);
      if (candidate === testFile) rolloutFd = fd;
      return fd;
    };
    fs.fstatSync = (fd, ...args) => {
      if (fd === rolloutFd) throw new Error("simulated fstat failure");
      return originalFstatSync(fd, ...args);
    };
    fs.closeSync = (fd) => {
      if (fd === rolloutFd) {
        closes += 1;
        rolloutFd = null;
      }
      return originalCloseSync(fd);
    };
    try {
      monitor._poll();
    } finally {
      fs.openSync = originalOpenSync;
      fs.fstatSync = originalFstatSync;
      fs.closeSync = originalCloseSync;
    }
    assert.strictEqual(closes, 1);
    assert.deepStrictEqual(events, []);
    assert.strictEqual(monitor._tracked.get(testFile).offset, 0);

    monitor._poll();
    assert.deepStrictEqual(events.map((entry) => entry.state), ["idle"]);
  });

  it("should ignore unmapped event types", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      '{"type":"event_msg","payload":{"type":"token_count"}}',
      '{"type":"response_item","payload":{"type":"reasoning"}}',
      '{"type":"event_msg","payload":{"type":"task_complete"}}',
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    const states = [];
    monitor = new CodexLogMonitor(config, (sid, state) => {
      states.push(state);
      if (states.length === 3) {
        // token_count and reasoning should be ignored; no tool use → idle
        assert.deepStrictEqual(states, ["idle", "thinking", "idle"]);
        done();
      }
    });
    monitor.start();
  });

  it("carries token_count context usage on the next mapped state update", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { total_tokens: 999999 },
            last_token_usage: { total_tokens: 24846 },
            model_context_window: 258400,
          },
        },
      }),
      '{"type":"event_msg","payload":{"type":"task_complete"}}',
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    const events = [];
    monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
      events.push({ sid, state, event, extra });
    });

    monitor._pollFile(testFile, path.basename(testFile));

    assert.deepStrictEqual(events.map((entry) => entry.event), [
      "session_meta",
      "event_msg:task_started",
      "event_msg:token_count",
      "event_msg:task_complete",
    ]);
    assert.deepStrictEqual(events[2].extra.contextUsage, {
      used: 24846,
      limit: 258400,
      percent: 10,
      source: "codex",
    });
    assert.deepStrictEqual(events[3].extra.contextUsage, {
      used: 24846,
      limit: 258400,
      percent: 10,
      source: "codex",
    });
  });

  it("does not replay attention from a metadata-only token_count write (#535)", () => {
    // token_count is a metadata refresh, not a turn boundary — Codex Desktop
    // rewrites it on focus, long after a session went idle. Carrying lastState
    // verbatim re-announces the finished turn's one-shot `attention`, and the
    // pet celebrates work the user already watched complete.
    //
    // The consumer's preserveState does not save us: it pins the stored state
    // only, while state.js's one-shot branch plays whatever state it is handed
    // (`attention` is in ONESHOT_STATE_NAMES). So a stored-idle session still
    // animates unless the carry is filtered here.
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      '{"type":"response_item","payload":{"type":"function_call","name":"shell_command","arguments":"{}"}}',
      '{"type":"event_msg","payload":{"type":"task_complete"}}',
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    const events = [];
    monitor = new CodexLogMonitor(config, (sid, state, event) => {
      events.push({ state, event });
    });

    monitor._pollFile(testFile, path.basename(testFile));
    assert.strictEqual(events[events.length - 1].state, "attention",
      "the real turn end must still celebrate once");

    // Desktop refreshes token_count against the now-idle session.
    fs.appendFileSync(testFile, JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        info: { last_token_usage: { total_tokens: 2000 }, model_context_window: 200000 },
      },
    }) + "\n");
    monitor._pollFile(testFile, path.basename(testFile));

    const last = events[events.length - 1];
    assert.strictEqual(last.event, "event_msg:token_count");
    assert.strictEqual(last.state, "idle",
      `token_count must not re-emit the one-shot attention, got: ${last.state}`);
  });

  it("does not treat cumulative Codex total_token_usage as context-window usage", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { total_tokens: 27799148 },
            model_context_window: 258400,
          },
        },
      }),
      '{"type":"event_msg","payload":{"type":"task_complete"}}',
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    const events = [];
    monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
      events.push({ sid, state, event, extra });
    });

    monitor._pollFile(testFile, path.basename(testFile));

    assert.strictEqual(events.length, 3);
    assert.deepStrictEqual(events.map((entry) => entry.event), [
      "session_meta",
      "event_msg:task_started",
      "event_msg:task_complete",
    ]);
    assert.strictEqual(events[2].extra.contextUsage, undefined);
  });

  it("emits token_count context usage even when token_count is the final live record", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { total_tokens: 8118607 },
            last_token_usage: { total_tokens: 23959 },
            model_context_window: 258400,
          },
        },
      }),
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    const events = [];
    monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
      events.push({ sid, state, event, extra });
    });

    monitor._pollFile(testFile, path.basename(testFile));

    assert.deepStrictEqual(events.map((entry) => entry.event), [
      "session_meta",
      "event_msg:task_started",
      "event_msg:token_count",
    ]);
    assert.deepStrictEqual(events[2].extra.contextUsage, {
      used: 23959,
      limit: 258400,
      percent: 9,
      source: "codex",
    });
  });

  it("carries token_count subscription quota with a fresh line timestamp", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const lineTimestamp = new Date().toISOString();
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      JSON.stringify({
        type: "event_msg",
        timestamp: lineTimestamp,
        payload: {
          type: "token_count",
          rate_limits: {
            primary: { used_percent: 1.0, window_minutes: 300, resets_at: 1783669570 },
            secondary: { used_percent: 42.6, window_minutes: 10080, resets_at: 1784256370 },
          },
        },
      }),
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    const events = [];
    monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
      events.push({ sid, state, event, extra });
    });

    monitor._pollFile(testFile, path.basename(testFile));

    const tokenEvent = events.find((entry) => entry.event === "event_msg:token_count");
    assert.ok(tokenEvent, "quota-only token_count must still emit a metadata event");
    // capturedAt = the line's own timestamp: the account store orders writes
    // by observation time, not receive time.
    const capturedAt = Date.parse(lineTimestamp);
    assert.deepStrictEqual(tokenEvent.extra.codexQuota, {
      codexFiveHour: {
        usedPercent: 1,
        windowMinutes: 300,
        resetAt: 1783669570000,
        capturedAt,
      },
      codexWeekly: {
        usedPercent: 43,
        windowMinutes: 10080,
        resetAt: 1784256370000,
        capturedAt,
      },
    });
  });

  it("routes fresh Spark quota separately without attaching it as generic quota", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const lineTimestamp = new Date().toISOString();
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      JSON.stringify({
        type: "event_msg",
        timestamp: lineTimestamp,
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex_bengalfox",
            limit_name: "GPT-5.3-Codex-Spark",
            primary: { used_percent: 7, window_minutes: 10080, resets_at: 1784256370 },
          },
        },
      }),
    ].join("\n") + "\n");

    const events = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event, extra) => {
      events.push({ sid, state, event, extra });
    });
    monitor._pollFile(testFile, path.basename(testFile));

    const tokenEvent = events.find((entry) => entry.event === "event_msg:token_count");
    assert.ok(tokenEvent);
    assert.strictEqual(tokenEvent.extra.codexQuota, undefined);
    assert.deepStrictEqual(tokenEvent.extra.codexSparkQuota, {
      codexWeekly: {
        usedPercent: 7,
        windowMinutes: 10080,
        resetAt: 1784256370000,
        capturedAt: Date.parse(lineTimestamp),
      },
    });
  });

  it("routes generic codex quota by the current turn model and follows model switches", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const sparkTimestamp = new Date(Date.now() - 1000).toISOString();
    const mainTimestamp = new Date().toISOString();
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      JSON.stringify({
        type: "turn_context",
        timestamp: sparkTimestamp,
        payload: { model: "gpt-5.3-codex-spark", effort: "low" },
      }),
      JSON.stringify({
        type: "event_msg",
        timestamp: sparkTimestamp,
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            primary: { used_percent: 0, window_minutes: 10080 },
          },
        },
      }),
      JSON.stringify({
        type: "turn_context",
        timestamp: mainTimestamp,
        payload: { model: "gpt-5.6-sol", effort: "xhigh" },
      }),
      JSON.stringify({
        type: "event_msg",
        timestamp: mainTimestamp,
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            primary: { used_percent: 14, window_minutes: 10080 },
          },
        },
      }),
    ].join("\n") + "\n");

    const events = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event, extra) => {
      if (event === "event_msg:token_count") events.push(extra);
    });
    monitor._pollFile(testFile, path.basename(testFile));

    assert.strictEqual(events.length, 2);
    assert.strictEqual(events[0].codexQuota, undefined);
    assert.strictEqual(events[0].codexSparkQuota.codexWeekly.usedPercent, 0);
    assert.strictEqual(events[1].codexSparkQuota, undefined);
    assert.strictEqual(events[1].codexQuota.codexWeekly.usedPercent, 14);
    const tracked = monitor._tracked.get(testFile);
    assert.strictEqual(tracked.codexQuotaProviderHint, "codexQuota");
  });

  it("drops token_count subscription quota from stale backfill replays but keeps context usage", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      JSON.stringify({
        type: "event_msg",
        // Older than CODEX_QUOTA_MAX_AGE_MS — a restart replay, not live data.
        // Posting it would stamp fresh arbitration metadata on stale quota.
        timestamp: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
        payload: {
          type: "token_count",
          info: { last_token_usage: { total_tokens: 23959 }, model_context_window: 258400 },
          rate_limits: {
            primary: { used_percent: 1.0, window_minutes: 300, resets_at: 1783669570 },
          },
        },
      }),
    ].join("\n") + "\n");
    // Backdate mtime past BACKFILL_GRACE_MS so the file replays as history:
    // backfill bypasses the line-level timestamp guard, which is exactly the
    // path where the quota freshness gate has to hold the line.
    const backfillTime = new Date(Date.now() - 60000);
    fs.utimesSync(testFile, backfillTime, backfillTime);

    const config = makeConfig(tmpDir);
    const events = [];
    monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
      events.push({ sid, state, event, extra });
    });

    monitor._pollFile(testFile, path.basename(testFile));

    assert.strictEqual(events.length, 1, "backfill must emit exactly one snapshot");
    assert.strictEqual(events[0].extra.codexQuota, undefined);
    assert.deepStrictEqual(events[0].extra.contextUsage, {
      used: 23959,
      limit: 258400,
      percent: 9,
      source: "codex",
    });
  });

  it("should skip old files (>5min mtime)", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, '{"type":"session_meta","payload":{"cwd":"/tmp"}}\n');
    // Backdate mtime to 10 minutes ago — outside the 5 min active window
    const oldTime = new Date(Date.now() - 600000);
    fs.utimesSync(testFile, oldTime, oldTime);

    const config = makeConfig(tmpDir);
    let called = false;
    monitor = new CodexLogMonitor(config, () => { called = true; });
    monitor.start();

    setTimeout(() => {
      assert.strictEqual(called, false, "should not have processed old file");
      done();
    }, 300);
  });

  it("picks up slow Codex desktop sessions (mtime 3 min old) and emits only live writes", (_, done) => {
    // Two guards bundled:
    //   1. #139 gap: _getActiveDayDirs + _poll both need to find a file
    //      whose last write is in the 2–5 min range. If the file wasn't
    //      picked up, the appended live write below would never emit.
    //   2. Replay protection: the historical session_meta line (3 min old)
    //      must NOT emit "idle" on attach — that would be a replay of a
    //      stale transition on Clawd restart. Backfill mode drops it.
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, '{"type":"session_meta","payload":{"cwd":"/projects/slow"}}\n');
    const recent = new Date(Date.now() - 3 * 60 * 1000);
    fs.utimesSync(testFile, recent, recent);

    const config = makeConfig(tmpDir);
    const seen = [];
    monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
      seen.push({ state, cwd: extra.cwd });
      if (state === "thinking") {
        // Historical session_meta must not appear; only the live task_started
        // after the append should fire.
        assert.strictEqual(seen.length, 1, `expected a single live emit, got: ${JSON.stringify(seen)}`);
        assert.strictEqual(extra.cwd, "/projects/slow");
        done();
      }
    });
    monitor.start();

    // Live append after monitor has attached. This is what the user's next
    // prompt would look like in a real slow session.
    setTimeout(() => {
      fs.appendFileSync(testFile, '{"type":"event_msg","payload":{"type":"task_started"}}\n');
    }, 200);
  });

  it("backfills historical turns silently, then emits live turns normally", (_, done) => {
    // Simulates Clawd restart discovering a completed turn that finished
    // minutes ago. The historical task_started/function_call/task_complete
    // sequence must NOT emit — those states belong to the past. Only
    // content appended after monitor start should reach the callback.
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      '{"type":"response_item","payload":{"type":"function_call","name":"shell_command","arguments":"{\\"command\\":\\"ls\\"}"}}',
      '{"type":"event_msg","payload":{"type":"exec_command_end"}}',
      '{"type":"event_msg","payload":{"type":"task_complete"}}',
    ].join("\n") + "\n");
    // Backdate past the grace window so backfill engages.
    const recent = new Date(Date.now() - 60 * 1000);
    fs.utimesSync(testFile, recent, recent);

    const config = makeConfig(tmpDir);
    const seen = [];
    monitor = new CodexLogMonitor(config, (sid, state) => {
      seen.push(state);
      if (state === "thinking") {
        // Should only see the live task_started; the four historical
        // state-bearing events must have been swallowed by backfill.
        assert.deepStrictEqual(seen, ["thinking"]);
        done();
      }
    });
    monitor.start();

    setTimeout(() => {
      fs.appendFileSync(testFile, '{"type":"event_msg","payload":{"type":"task_started"}}\n');
    }, 200);
  });

  it("emits the current thinking state once when attaching to a stale in-progress turn", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
    ].join("\n") + "\n");
    const recent = new Date(Date.now() - 60 * 1000);
    fs.utimesSync(testFile, recent, recent);

    const config = makeConfig(tmpDir);
    const seen = [];
    monitor = new CodexLogMonitor(config, (sid, state) => {
      seen.push(state);
    });
    monitor.start();

    setTimeout(() => {
      assert.deepStrictEqual(seen, ["thinking"]);
      done();
    }, 250);
  });

  it("emits working before attention when attaching mid-turn to a stale shell call", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/tmp" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "shell_command",
          arguments: JSON.stringify({ command: "echo hi" }),
        },
      }),
    ].join("\n") + "\n");
    const recent = new Date(Date.now() - 60 * 1000);
    fs.utimesSync(testFile, recent, recent);

    const config = makeConfig(tmpDir);
    const seen = [];
    monitor = new CodexLogMonitor(config, (sid, state) => {
      seen.push(state);
      if (state === "attention") {
        assert.deepStrictEqual(seen, ["working", "attention"]);
        done();
      }
    });
    monitor.start();

    setTimeout(() => {
      fs.appendFileSync(testFile, '{"type":"event_msg","payload":{"type":"task_complete"}}\n');
    }, 200);
  });

  it("keeps history-only backfills instead of timing them out", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"event_msg","payload":{"type":"task_complete"}}',
    ].join("\n") + "\n");
    const recent = new Date(Date.now() - 60 * 1000);
    fs.utimesSync(testFile, recent, recent);

    const config = makeConfig(tmpDir);
    const seen = [];
    monitor = new CodexLogMonitor(config, (sid, state) => {
      seen.push(state);
    });
    monitor.start();

    for (const tracked of monitor._tracked.values()) {
      tracked.lastEventTime = Date.now() - 301000;
    }
    monitor._pruneTrackedFilesIfNeeded();

    assert.deepStrictEqual(seen, []);
    assert.strictEqual(monitor._tracked.size, 1);
  });

  it("does not synthesize SessionEnd from a 5 minute idle log timeout", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    const events = [];
    monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
      events.push({ sid, state, event, extra });
      if (events.length === 2) {
        for (const tracked of monitor._tracked.values()) {
          tracked.lastEventTime = Date.now() - 301000;
        }
        monitor._pruneTrackedFilesIfNeeded();

        assert.strictEqual(events.some((entry) => entry.event === "SessionEnd"), false);
        assert.strictEqual(monitor._tracked.size, 1);
        done();
      }
    });
    monitor.start();
  });

  it("prunes only never-emitted tracked files when the tracker exceeds capacity", () => {
    const config = makeConfig(tmpDir);
    monitor = new CodexLogMonitor(config, () => {});

    monitor._tracked.set("visible-session", { hasEmittedState: true, lastEventTime: 1 });
    for (let i = 0; i < 50; i++) {
      monitor._tracked.set(`silent-backfill-${i}`, {
        hasEmittedState: false,
        lastEventTime: 2 + i,
      });
    }

    monitor._pruneTrackedFilesIfNeeded();

    assert.strictEqual(monitor._tracked.size, 50);
    assert.strictEqual(monitor._tracked.has("visible-session"), true);
    assert.strictEqual(monitor._tracked.has("silent-backfill-0"), false);
  });

  it("retired emitted trackers resume from their stored offset if the file becomes active again", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const initial = '{"type":"session_meta","payload":{"cwd":"/tmp"}}\n';
    fs.writeFileSync(testFile, initial);

    const config = makeConfig(tmpDir);
    const events = [];
    monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
      events.push({ sid, state, event, cwd: extra.cwd, contextUsage: extra.contextUsage });
    });

    monitor._tracked.set(testFile, {
      offset: Buffer.byteLength(initial),
      cwd: "/tmp",
      sessionTitle: null,
      lastState: "idle",
      lastStateEvent: "session_meta",
      hasEmittedState: true,
      hadToolUse: false,
      isSubagent: false,
      agentPid: null,
      contextUsage: { used: 1200, limit: 12000, percent: 10, source: "codex" },
      lastEventTime: 1,
    });
    for (let i = 0; i < 50; i++) {
      monitor._tracked.set(`visible-${i}`, {
        offset: 1,
        hasEmittedState: true,
        lastEventTime: 2 + i,
      });
    }

    monitor._pruneTrackedFilesIfNeeded();
    assert.strictEqual(monitor._tracked.has(testFile), false);
    assert.strictEqual(monitor._retiredTracked.has(testFile), true);

    fs.appendFileSync(testFile, '{"type":"event_msg","payload":{"type":"task_started"}}\n');
    monitor._pollFile(testFile, TEST_FILENAME);

    assert.deepStrictEqual(events, [{
      sid: EXPECTED_SID,
      state: "thinking",
      event: "event_msg:task_started",
      cwd: "/tmp",
      contextUsage: { used: 1200, limit: 12000, percent: 10, source: "codex" },
    }]);
  });

  it("does not replay a rollout after its active and retired trackers are both evicted", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/target"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      '{"type":"response_item","payload":{"type":"function_call","name":"shell_command"}}',
      '{"type":"event_msg","payload":{"type":"task_complete"}}',
    ].join("\n") + "\n");

    const events = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event) => {
      events.push({ sid, state, event });
    });

    // Consume the target through polling, then read every filler explicitly
    // so directory order cannot keep the target in either tracker LRU.
    monitor._poll();
    for (let i = 0; i < 150; i++) {
      const suffix = String(i + 1).padStart(12, "0");
      const fileName = `rollout-2026-03-25T15-11-51-019d23d4-f1a9-7633-b9c7-${suffix}.jsonl`;
      fs.writeFileSync(
        path.join(dateDir, fileName),
        `{"type":"session_meta","payload":{"cwd":"/filler-${i}"}}\n`
      );
      monitor._pollFile(path.join(dateDir, fileName), fileName);
    }

    assert.strictEqual(monitor._tracked.has(testFile), false);
    assert.strictEqual(monitor._retiredTracked.has(testFile), false);
    events.length = 0;

    // A live append makes the old path discoverable again. Only that append
    // should emit; the historical thinking/working/attention turn must not.
    fs.appendFileSync(testFile, '{"type":"event_msg","payload":{"type":"task_started"}}\n');
    monitor._poll();

    assert.deepStrictEqual(events.filter((entry) => entry.sid === EXPECTED_SID), [{
      sid: EXPECTED_SID,
      state: "thinking",
      event: "event_msg:task_started",
    }]);
  });

  it("emits exactly one request when a pending question arrives after both trackers are evicted", () => {
    // #700/#707 integration: the read-position ledger must let a rollout
    // resume from its saved offset after eviction from both the 50-active
    // and 100-retired LRUs — this exercises that same real _poll() reattach
    // path for a request_user_input line rather than a plain state event.
    // The request must fire exactly once: not zero (silently absorbed by a
    // stale-identity reattach or a ledger that failed to survive eviction),
    // and not duplicated by initializingUserInputs' deferred-emit firing on
    // top of an inline one.
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/target"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      '{"type":"response_item","payload":{"type":"function_call","name":"shell_command"}}',
      '{"type":"event_msg","payload":{"type":"task_complete"}}',
    ].join("\n") + "\n");

    const states = [];
    const requests = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event) => {
      states.push({ sid, state, event });
    }, {
      onUserInputRequest: (...args) => requests.push(args),
    });
    monitor._findCodexWriterPid = () => null;

    monitor._poll();
    for (let i = 0; i < 150; i++) {
      const suffix = String(i + 1).padStart(12, "0");
      const fileName = `rollout-2026-03-25T15-16-51-019d23d4-f1a9-7633-b9c7-${suffix}.jsonl`;
      fs.writeFileSync(
        path.join(dateDir, fileName),
        `{"type":"session_meta","payload":{"cwd":"/filler-${i}"}}\n`
      );
      monitor._pollFile(path.join(dateDir, fileName), fileName);
    }

    assert.strictEqual(monitor._tracked.has(testFile), false);
    assert.strictEqual(monitor._retiredTracked.has(testFile), false);
    assert.strictEqual(monitor._readPositions.has(testFile), true, "the ledger must survive double eviction");
    states.length = 0;
    requests.length = 0;

    fs.appendFileSync(testFile, JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "request_user_input",
        call_id: "call_after_double_eviction",
        arguments: JSON.stringify({ questions: [{ id: "q", header: "Choice", question: "Pick one", options: [] }] }),
      },
    }) + "\n");
    monitor._poll();

    assert.deepStrictEqual(
      states.filter((entry) => entry.sid === EXPECTED_SID), [],
      "the historical turn must not replay"
    );
    assert.strictEqual(requests.length, 1, "the fresh request must fire exactly once");
    assert.strictEqual(requests[0][0], EXPECTED_SID);
    assert.strictEqual(requests[0][1].callId, "call_after_double_eviction");
  });

  it("preserves an incomplete JSONL record across 150-file tracker churn", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile,
      '{"type":"session_meta","payload":{"cwd":"/target"}}\n' +
      '{"type":"event_msg","payload":{"type":"task_');
    const events = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event) => {
      events.push({ sid, state, event });
    });
    monitor._poll();

    for (let i = 0; i < 150; i++) {
      const suffix = String(i + 601).padStart(12, "0");
      const fileName = `rollout-2026-03-25T15-14-51-019d23d4-f1a9-7633-b9c7-${suffix}.jsonl`;
      fs.writeFileSync(path.join(dateDir, fileName), '{"type":"session_meta","payload":{}}\n');
      monitor._pollFile(path.join(dateDir, fileName), fileName);
    }

    assert.strictEqual(monitor._tracked.has(testFile), false);
    assert.strictEqual(monitor._retiredTracked.has(testFile), false);
    events.length = 0;

    fs.appendFileSync(testFile, 'started"}}\n');
    monitor._poll();
    assert.deepStrictEqual(events.filter((entry) => entry.sid === EXPECTED_SID), [{
      sid: EXPECTED_SID,
      state: "thinking",
      event: "event_msg:task_started",
    }]);
  });

  it("silently rebaselines a truncated rollout after its rich trackers are evicted", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/old"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
      '{"type":"response_item","payload":{"type":"function_call","name":"shell_command"}}',
    ].join("\n") + "\n");

    const events = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event) => {
      events.push({ sid, state, event });
    });
    monitor._poll();
    for (let i = 0; i < 150; i++) {
      const suffix = String(i + 201).padStart(12, "0");
      const fileName = `rollout-2026-03-25T15-12-51-019d23d4-f1a9-7633-b9c7-${suffix}.jsonl`;
      fs.writeFileSync(path.join(dateDir, fileName), '{"type":"session_meta","payload":{}}\n');
      monitor._pollFile(path.join(dateDir, fileName), fileName);
    }

    assert.strictEqual(monitor._tracked.has(testFile), false);
    assert.strictEqual(monitor._retiredTracked.has(testFile), false);
    events.length = 0;

    fs.writeFileSync(testFile, '{"type":"session_meta","payload":{"cwd":"/replacement"}}\n');
    monitor._poll();
    assert.deepStrictEqual(events.filter((entry) => entry.sid === EXPECTED_SID), []);

    fs.appendFileSync(testFile, '{"type":"event_msg","payload":{"type":"task_started"}}\n');
    for (let i = 0; i < 10 && events.length === 0; i++) monitor._poll();
    assert.deepStrictEqual(events.filter((entry) => entry.sid === EXPECTED_SID), [{
      sid: EXPECTED_SID,
      state: "thinking",
      event: "event_msg:task_started",
    }]);
  });

  it("silently rebaselines a replaced rollout after its rich trackers are evicted", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const initial = [
      '{"type":"session_meta","payload":{"cwd":"/old"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
    ].join("\n") + "\n";
    fs.writeFileSync(testFile, initial);

    const events = [];
    monitor = new CodexLogMonitor(makeConfig(tmpDir), (sid, state, event) => {
      events.push({ sid, state, event });
    });
    monitor._poll();
    for (let i = 0; i < 150; i++) {
      const suffix = String(i + 401).padStart(12, "0");
      const fileName = `rollout-2026-03-25T15-13-51-019d23d4-f1a9-7633-b9c7-${suffix}.jsonl`;
      fs.writeFileSync(path.join(dateDir, fileName), '{"type":"session_meta","payload":{}}\n');
      monitor._pollFile(path.join(dateDir, fileName), fileName);
    }

    assert.strictEqual(monitor._tracked.has(testFile), false);
    assert.strictEqual(monitor._retiredTracked.has(testFile), false);
    events.length = 0;

    // Replace the inode with a larger file whose valid events begin exactly
    // at the old offset. Offset-only recovery would replay these records.
    const replacement = path.join(dateDir, "replacement.jsonl");
    fs.writeFileSync(replacement, " ".repeat(Buffer.byteLength(initial)) + [
      '{"type":"session_meta","payload":{"cwd":"/replacement"}}',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
    ].join("\n") + "\n");
    fs.renameSync(replacement, testFile);
    monitor._poll();
    assert.deepStrictEqual(events.filter((entry) => entry.sid === EXPECTED_SID), []);

    fs.appendFileSync(testFile, '{"type":"event_msg","payload":{"type":"task_started"}}\n');
    for (let i = 0; i < 10 && events.length === 0; i++) monitor._poll();
    assert.deepStrictEqual(events.filter((entry) => entry.sid === EXPECTED_SID), [{
      sid: EXPECTED_SID,
      state: "thinking",
      event: "event_msg:task_started",
    }]);
  });

  it("includes token_count context usage in backfill snapshots", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const oldTimestamp = new Date(Date.now() - 60 * 1000).toISOString();
    fs.writeFileSync(testFile, [
      JSON.stringify({
        timestamp: oldTimestamp,
        type: "session_meta",
        payload: { cwd: "/tmp" },
      }),
      JSON.stringify({
        timestamp: oldTimestamp,
        type: "event_msg",
        payload: { type: "task_started" },
      }),
      JSON.stringify({
        timestamp: oldTimestamp,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { total_tokens: 50000 },
            model_context_window: 200000,
          },
        },
      }),
    ].join("\n") + "\n");
    const oldTime = new Date(Date.now() - 60 * 1000);
    fs.utimesSync(testFile, oldTime, oldTime);

    const config = makeConfig(tmpDir);
    const events = [];
    monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
      events.push({ sid, state, event, extra });
    });

    monitor._pollFile(testFile, path.basename(testFile));

    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].state, "thinking");
    assert.deepStrictEqual(events[0].extra.contextUsage, {
      used: 50000,
      limit: 200000,
      percent: 25,
      source: "codex",
    });
  });

  it("emits token_count metadata when backfill has context usage but no sustained state", () => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    const oldTimestamp = new Date(Date.now() - 60 * 1000).toISOString();
    fs.writeFileSync(testFile, [
      JSON.stringify({
        timestamp: oldTimestamp,
        type: "session_meta",
        payload: { cwd: "/tmp" },
      }),
      JSON.stringify({
        timestamp: oldTimestamp,
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { total_tokens: 64027 },
            model_context_window: 258400,
          },
        },
      }),
    ].join("\n") + "\n");
    const oldTime = new Date(Date.now() - 60 * 1000);
    fs.utimesSync(testFile, oldTime, oldTime);

    const config = makeConfig(tmpDir);
    const events = [];
    monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
      events.push({ sid, state, event, extra });
    });

    monitor._pollFile(testFile, path.basename(testFile));

    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].state, "idle");
    assert.strictEqual(events[0].event, "event_msg:token_count");
    assert.deepStrictEqual(events[0].extra.contextUsage, {
      used: 64027,
      limit: 258400,
      percent: 25,
      source: "codex",
    });
  });

  it("should handle corrupted JSON lines gracefully", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      'THIS IS NOT JSON',
      '{"type":"event_msg","payload":{"type":"task_started"}}',
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    const states = [];
    monitor = new CodexLogMonitor(config, (sid, state) => {
      states.push(state);
      if (states.length === 2) {
        // Should skip corrupted line and continue
        assert.deepStrictEqual(states, ["idle", "thinking"]);
        done();
      }
    });
    monitor.start();
  });

  // ── Shell function_call mapping tests ──

  it("should map shell function_call to working without inferring codex-permission", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/foo" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "shell_command",
          arguments: JSON.stringify({ command: "rm -rf node_modules" }),
        },
      }),
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    const states = [];
    monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
      states.push(state);
      if (state === "working") assert.strictEqual(extra.cwd, "/projects/foo");
    });
    monitor.start();

    setTimeout(() => {
      assert.deepStrictEqual(states, ["idle", "working"]);
      assert.ok(!states.includes("codex-permission"), "JSONL must not synthesize approval notifications");
      done();
    }, 2300);
  });

  it("should keep command completion and guardian activity as working signals", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/tmp" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "shell_command",
          arguments: JSON.stringify({ command: "npm run build" }),
        },
      }),
      JSON.stringify({ type: "event_msg", payload: { type: "guardian_assessment", status: "in_progress" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "exec_command_end" } }),
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    const states = [];
    monitor = new CodexLogMonitor(config, (sid, state) => {
      states.push(state);
    });
    monitor.start();

    setTimeout(() => {
      assert.ok(!states.includes("codex-permission"));
      assert.deepStrictEqual(states, ["idle", "working"]);
      done();
    }, 100);
  });

  it("should map explicit escalated exec_command JSONL records to working only", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/foo" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          arguments: JSON.stringify({
            cmd: "git push",
            sandbox_permissions: "require_escalated",
            justification: "needs network",
          }),
        },
      }),
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    const states = [];
    monitor = new CodexLogMonitor(config, (sid, state) => {
      states.push(state);
    });
    monitor.start();

    setTimeout(() => {
      assert.deepStrictEqual(states, ["idle", "working"]);
      assert.ok(!states.includes("codex-permission"));
      done();
    }, 100);
  });

  it("should map non-shell function_call records to working without approval detail", (_, done) => {
    const testFile = path.join(dateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, [
      JSON.stringify({ type: "session_meta", payload: { cwd: "/tmp" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "web_search",
          arguments: JSON.stringify({ query: "private-query-marker" }),
        },
      }),
    ].join("\n") + "\n");

    const config = makeConfig(tmpDir);
    const observed = [];
    monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
      observed.push({ state, event, extra });
      assert.strictEqual(extra.permissionDetail, undefined);
    });
    monitor.start();

    setTimeout(() => {
      assert.deepStrictEqual(observed.map((entry) => entry.state), ["idle", "working"]);
      assert.strictEqual(observed[1].event, "response_item:function_call");
      assert.strictEqual(observed[1].extra.recapIsWebSearch, true);
      assert.strictEqual(JSON.stringify(observed[1].extra).includes("private-query-marker"), false);
      assert.strictEqual(JSON.stringify(observed[1].extra).includes("web_search"), false);
      done();
    }, 100);
  });

  describe("session title extraction (turn_context.summary)", () => {
    it("captures sessionTitle on next state emit after turn_context", (_, done) => {
      const testFile = path.join(dateDir, TEST_FILENAME);
      // turn_context carries the summary; session_meta (emitted after) triggers idle
      fs.writeFileSync(testFile, [
        '{"type":"turn_context","payload":{"summary":"Fix auth bug"}}',
        '{"type":"session_meta","payload":{"cwd":"/projects/foo"}}',
      ].join("\n") + "\n");

      const config = makeConfig(tmpDir);
      monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
        if (state !== "idle") return;
        assert.strictEqual(extra.sessionTitle, "Fix auth bug");
        done();
      });
      monitor.start();
    });

    it("ignores 'none' placeholder summary", (_, done) => {
      const testFile = path.join(dateDir, TEST_FILENAME);
      fs.writeFileSync(testFile, [
        '{"type":"turn_context","payload":{"summary":"none"}}',
        '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      ].join("\n") + "\n");

      const config = makeConfig(tmpDir);
      monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
        if (state !== "idle") return;
        assert.strictEqual(extra.sessionTitle, null);
        done();
      });
      monitor.start();
    });

    it("ignores 'auto' placeholder summary", (_, done) => {
      const testFile = path.join(dateDir, TEST_FILENAME);
      fs.writeFileSync(testFile, [
        '{"type":"turn_context","payload":{"summary":"auto"}}',
        '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
      ].join("\n") + "\n");

      const config = makeConfig(tmpDir);
      monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
        if (state !== "idle") return;
        assert.strictEqual(extra.sessionTitle, null);
        done();
      });
      monitor.start();
    });

    it("does not emit a 'metaOnly' event just to deliver title", (_, done) => {
      // Writing turn_context alone (with no followed mapped event) must NOT
      // trigger _onStateChange. Title delivery rides on the next mapped event.
      const testFile = path.join(dateDir, TEST_FILENAME);
      fs.writeFileSync(testFile, [
        '{"type":"turn_context","payload":{"summary":"Title Only"}}',
      ].join("\n") + "\n");

      const config = makeConfig(tmpDir);
      let emittedCount = 0;
      monitor = new CodexLogMonitor(config, () => { emittedCount++; });
      monitor.start();

      // Give the monitor a poll cycle (pollIntervalMs=100ms) to prove nothing fires
      setTimeout(() => {
        assert.strictEqual(emittedCount, 0, `expected no emits, got ${emittedCount}`);
        done();
      }, 300);
    });

    it("updates sessionTitle when a later turn_context replaces an earlier one", (_, done) => {
      const testFile = path.join(dateDir, TEST_FILENAME);
      fs.writeFileSync(testFile, [
        '{"type":"turn_context","payload":{"summary":"Old Title"}}',
        '{"type":"session_meta","payload":{"cwd":"/tmp"}}',
        '{"type":"turn_context","payload":{"summary":"New Title"}}',
        '{"type":"event_msg","payload":{"type":"task_started"}}',
      ].join("\n") + "\n");

      const config = makeConfig(tmpDir);
      const observed = [];
      monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
        observed.push({ state, title: extra.sessionTitle });
        // task_started → thinking: we should see the new title by this point
        if (state === "thinking") {
          assert.strictEqual(extra.sessionTitle, "New Title");
          done();
        }
      });
      monitor.start();
    });

    it("issue #1103: re-sends a restored index title after another title source displaced it", () => {
      const testFile = path.join(dateDir, TEST_FILENAME);
      fs.writeFileSync(testFile, JSON.stringify({
        type: "session_meta", payload: { cwd: "/projects/title-fixture" },
      }) + "\n");
      const events = [];
      monitor = new CodexLogMonitor(makeConfig(tmpDir), (...args) => events.push(args), { codexDir: tmpDir });
      monitor._poll();
      const tracked = monitor._tracked.get(testFile);
      let before = { state: tracked.lastState, at: tracked.lastEventTime, offset: tracked.offset };
      events.length = 0;
      fs.writeFileSync(path.join(tmpDir, "session_index.jsonl"), JSON.stringify({
        id: EXPECTED_SID.slice("codex:".length), thread_name: "A",
      }) + "\n");
      monitor._poll();
      assert.deepStrictEqual(events, [[EXPECTED_SID, null, "session_index:title", { sessionTitle: "A" }]]);
      assert.deepStrictEqual({ state: tracked.lastState, at: tracked.lastEventTime, offset: tracked.offset }, before);
      assert.strictEqual(tracked.sessionTitle, "A");
      events.length = 0;
      monitor._poll();
      assert.strictEqual(events.length, 0, "unchanged title must not emit again");
      fs.unlinkSync(path.join(tmpDir, "session_index.jsonl"));
      monitor._poll();
      assert.strictEqual(events.length, 0, "missing index must not erase a known title");
      assert.strictEqual(tracked.sessionTitle, "A");
      // _extractSessionTitle() displaces via summary; adjust if that source is removed.
      fs.appendFileSync(testFile, [
        { type: "turn_context", payload: { summary: "detailed" } },
        { type: "event_msg", payload: { type: "task_started" } },
      ].map((record) => JSON.stringify(record)).join("\n") + "\n");
      monitor._poll();
      before = { state: tracked.lastState, at: tracked.lastEventTime, offset: tracked.offset };
      events.length = 0;
      fs.writeFileSync(path.join(tmpDir, "session_index.jsonl"), JSON.stringify({
        id: EXPECTED_SID.slice("codex:".length), thread_name: "A",
      }) + "\n");
      monitor._poll();
      assert.deepStrictEqual(events, [[EXPECTED_SID, null, "session_index:title", { sessionTitle: "A" }]]);
      assert.deepStrictEqual({ state: tracked.lastState, at: tracked.lastEventTime, offset: tracked.offset }, before);
      events.length = 0;
      monitor._poll();
      assert.deepStrictEqual(events, []);
      fs.writeFileSync(path.join(tmpDir, "session_index.jsonl"), JSON.stringify({
        id: EXPECTED_SID.slice("codex:".length), thread_name: "Renamed title",
      }) + "\n");
      monitor._poll();
      assert.strictEqual(events.length, 1);
      assert.strictEqual(events[0][3].sessionTitle, "Renamed title");
    });

    it("issue #1103: does not repeat an index title after tracker retirement and reattachment", () => {
      const testFile = path.join(dateDir, TEST_FILENAME);
      fs.writeFileSync(testFile, JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/title-fixture" } }) + "\n");
      fs.writeFileSync(path.join(tmpDir, "session_index.jsonl"), JSON.stringify({
        id: EXPECTED_SID.slice("codex:".length), thread_name: "A",
      }) + "\n");
      const events = [];
      monitor = new CodexLogMonitor(makeConfig(tmpDir), (...args) => events.push(args), { codexDir: tmpDir });
      monitor._findCodexWriterPid = () => null;
      monitor._poll();
      assert.deepStrictEqual(events.filter((entry) => entry[2] === "session_index:title"), [
        [EXPECTED_SID, null, "session_index:title", { sessionTitle: "A" }],
      ]);
      monitor._retireTrackedFile(testFile, monitor._tracked.get(testFile));
      assert.strictEqual(monitor._tracked.has(testFile), false);
      events.length = 0;
      monitor._poll();
      assert.strictEqual(monitor._tracked.has(testFile), true);
      assert.strictEqual(monitor._retiredTracked.has(testFile), false, "ordinary reattachment must consume the retired record");
      assert.deepStrictEqual(events, [], "an unchanged title must remain delivered after reattachment");
    });

    it("issue #1103: prefers the active tracker when startup recovery leaves a retired copy", () => {
      const testFile = path.join(dateDir, TEST_FILENAME);
      const indexFile = path.join(tmpDir, "session_index.jsonl");
      const writeTitle = (title) => fs.writeFileSync(indexFile, JSON.stringify({
        id: EXPECTED_SID.slice("codex:".length), thread_name: title,
      }) + "\n");
      fs.writeFileSync(testFile, JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/title-fixture" } }) + "\n");
      writeTitle("A");
      const events = [];
      monitor = new CodexLogMonitor(makeConfig(tmpDir), (...args) => events.push(args), { codexDir: tmpDir });
      monitor._findCodexWriterPid = () => null;
      monitor._poll();
      const active = monitor._tracked.get(testFile);
      // Startup recovery can leave an older retired copy beside the active tracker.
      const retired = { ...active };
      monitor._retiredTracked.set(testFile, retired);
      events.length = 0;
      writeTitle("B");
      monitor._poll();
      assert.deepStrictEqual(events, [[EXPECTED_SID, null, "session_index:title", { sessionTitle: "B" }]]);
      assert.strictEqual(active.sessionTitle, "B");
      assert.strictEqual(active.reportedIndexTitle, "B");
      assert.strictEqual(retired.sessionTitle, "A");
      assert.strictEqual(retired.reportedIndexTitle, "A");
      events.length = 0;
      monitor._poll();
      assert.deepStrictEqual(events, []);
      assert.strictEqual(monitor._retiredTracked.get(testFile), retired);
    });

    it("issue #1103: refreshes an observed retired tracker title without reattachment", () => {
      const testFile = path.join(dateDir, TEST_FILENAME);
      const indexFile = path.join(tmpDir, "session_index.jsonl");
      const writeTitle = (title) => fs.writeFileSync(indexFile, JSON.stringify({
        id: EXPECTED_SID.slice("codex:".length), thread_name: title,
      }) + "\n");
      fs.writeFileSync(testFile, JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/title-fixture" } }) + "\n");
      writeTitle("A");
      const events = [];
      monitor = new CodexLogMonitor(makeConfig(tmpDir), (...args) => events.push(args), { codexDir: tmpDir });
      monitor._findCodexWriterPid = () => null;
      monitor._poll();
      monitor._retireTrackedFile(testFile, monitor._tracked.get(testFile));
      const retired = monitor._retiredTracked.get(testFile);
      // Keep the real retired record outside the rollout discovery set.
      fs.renameSync(testFile, `${testFile}.parked`);
      events.length = 0;
      writeTitle("B");
      monitor._poll();
      assert.strictEqual(monitor._tracked.has(testFile), false);
      assert.deepStrictEqual(events, [[EXPECTED_SID, null, "session_index:title", { sessionTitle: "B" }]]);
      assert.strictEqual(retired.sessionTitle, "B");
      assert.strictEqual(retired.reportedIndexTitle, "B");
      events.length = 0;
      monitor._poll();
      assert.deepStrictEqual(events, []);
    });

    it("issue #1103: separately delivers an index title read by a lifecycle event in the same poll", () => {
      const testFile = path.join(dateDir, TEST_FILENAME);
      const indexFile = path.join(tmpDir, "session_index.jsonl");
      fs.writeFileSync(testFile, JSON.stringify({ type: "session_meta", payload: { cwd: "/projects/title-fixture" } }) + "\n");
      fs.writeFileSync(indexFile, JSON.stringify({ id: EXPECTED_SID.slice("codex:".length), thread_name: "A" }) + "\n");
      const events = [];
      monitor = new CodexLogMonitor(makeConfig(tmpDir), (...args) => events.push(args), { codexDir: tmpDir });
      monitor._findCodexWriterPid = () => null;
      monitor._poll();
      events.length = 0;
      fs.writeFileSync(indexFile, JSON.stringify({ id: EXPECTED_SID.slice("codex:".length), thread_name: "B" }) + "\n");
      fs.appendFileSync(testFile, JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }) + "\n");
      monitor._poll();
      const lifecycle = events.filter((entry) => entry[2] === "event_msg:task_started");
      assert.strictEqual(lifecycle.length, 1);
      assert.strictEqual(lifecycle[0][3].sessionTitle, "B");
      assert.deepStrictEqual(events.filter((entry) => entry[2] === "session_index:title"), [
        [EXPECTED_SID, null, "session_index:title", { sessionTitle: "B" }],
      ]);
    });

    it("uses Codex /rename thread_name from session_index.jsonl", (_, done) => {
      const testFile = path.join(dateDir, TEST_FILENAME);
      fs.writeFileSync(testFile, [
        '{"type":"turn_context","payload":{"summary":"Auto Summary"}}',
        '{"type":"session_meta","payload":{"cwd":"/projects/foo"}}',
      ].join("\n") + "\n");
      const codexDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-index-"));
      fs.writeFileSync(path.join(codexDir, "session_index.jsonl"), [
        JSON.stringify({
          id: "019d23d4-f1a9-7633-b9c7-758327137228",
          thread_name: "요구사항개선",
        }),
      ].join("\n") + "\n", "utf8");

      const config = makeConfig(tmpDir);
      monitor = new CodexLogMonitor(config, (sid, state, event, extra) => {
        if (state !== "idle") return;
        try {
          assert.strictEqual(extra.sessionTitle, "요구사항개선");
          done();
        } finally {
          fs.rmSync(codexDir, { recursive: true, force: true });
        }
      }, { codexDir });
      monitor.start();
    });
  });

  it("should process recent existing day dirs even if not today/yesterday", (_, done) => {
    const oldDateDir = path.join(tmpDir, "2024", "01", "02");
    fs.mkdirSync(oldDateDir, { recursive: true });
    const testFile = path.join(oldDateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, '{"type":"session_meta","payload":{"cwd":"/tmp"}}\n');

    const config = makeConfig(tmpDir);
    monitor = new CodexLogMonitor(config, (sid, state) => {
      assert.strictEqual(sid, EXPECTED_SID);
      assert.strictEqual(state, "idle");
      done();
    });
    monitor.start();
  });

  it("should process recently modified rollout files even when their day dir falls outside the 7 newest by name", (_, done) => {
    const oldDateDir = path.join(tmpDir, "2024", "01", "02");
    fs.mkdirSync(oldDateDir, { recursive: true });
    const testFile = path.join(oldDateDir, TEST_FILENAME);
    fs.writeFileSync(testFile, '{"type":"session_meta","payload":{"cwd":"/tmp"}}\n');

    // Create 8 lexically newer day dirs so the old dir is excluded from the
    // name-based fallback window that existed before the mtime scan.
    for (let day = 3; day <= 10; day++) {
      fs.mkdirSync(path.join(tmpDir, "2024", "01", String(day).padStart(2, "0")), {
        recursive: true,
      });
    }

    const config = makeConfig(tmpDir);
    monitor = new CodexLogMonitor(config, (sid, state) => {
      assert.strictEqual(sid, EXPECTED_SID);
      assert.strictEqual(state, "idle");
      done();
    });

    assert.strictEqual(
      monitor._getCachedRecentExistingDayDirs(7).includes(oldDateDir),
      false,
      "old dir should be outside the legacy name-based fallback window"
    );

    monitor.start();
  });
});
