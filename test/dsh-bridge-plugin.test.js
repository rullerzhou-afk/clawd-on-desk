"use strict";

const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

let bridgePromise;
function bridge() {
  bridgePromise ||= import(pathToFileURL(path.join(__dirname, "..", "hooks", "dsh-clawd-bridge", "lib", "index.js")).href);
  return bridgePromise;
}

test("DSH bridge maps only public session events and never copies tool arguments", async () => {
  const { mapSessionEvent, statePayload } = await bridge();
  assert.deepStrictEqual(mapSessionEvent({ type: "turn/start" }), { event: "UserPromptSubmit", state: "thinking" });
  assert.deepStrictEqual(mapSessionEvent({ type: "tool/call", data: { name: "bash", arguments: { secret: true } } }), {
    event: "PreToolUse",
    state: "working",
    toolName: "bash",
  });
  assert.deepStrictEqual(mapSessionEvent({
    type: "tool/result",
    data: { message: { content: [{ type: "tool_result", isError: true }] } },
  }), {
    event: "PostToolUseFailure",
    state: "error",
  });
  assert.deepStrictEqual(mapSessionEvent({ type: "turn/end", data: { reason: { kind: "error" } } }), {
    event: "StopFailure",
    state: "error",
  });
  assert.strictEqual(mapSessionEvent({ type: "compaction/prune", data: {} }), null);
  const payload = statePayload(
    { id: "s1", header: { cwd: "C:/repo", origin: "subagent" } },
    mapSessionEvent({ type: "tool/call", data: { name: "bash", arguments: { token: "never" } } }),
    { eventSeq: 7 },
  );
  assert.strictEqual(payload.session_id, "deepseek-harness:s1");
  assert.strictEqual(payload.event_seq, 7);
  assert.strictEqual(payload.headless, true);
  assert.strictEqual(payload.recap_is_subagent, true);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(payload, "tool_input"), false);
  assert.strictEqual(JSON.stringify(payload).includes("never"), false);
});

test("DSH bridge observes a user question without changing the answer", async () => {
  const { questionPayload, createSessionObservers } = await bridge();
  const payload = questionPayload({ id: "s1", header: { cwd: "C:/repo" } }, "desktop");
  assert.strictEqual(payload.session_id, "deepseek-harness:s1");
  assert.strictEqual(payload.dsh_carrier, "desktop");
  assert.deepStrictEqual(payload.dsh_question, { phase: "request" });
  assert.deepStrictEqual(
    questionPayload({ id: "s1", header: { cwd: "C:/repo" } }, "desktop", "resolved").dsh_question,
    { phase: "resolved" },
  );
  assert.strictEqual(questionPayload(undefined), null, "a question without a session cannot be reported");

  const posted = [];
  const observers = createSessionObservers({
    enqueue: (entry) => { posted.push(entry); return true; },
    clear() {},
  }, { carrier: "desktop" });
  let released = 0;
  const answer = observers.handleUserQuestion(
    { agent: { session: { id: "s1" } }, questions: [{ question: "never copied" }] },
    () => { released += 1; return "native-answer"; },
  );
  assert.strictEqual(answer, "native-answer", "the native answerer must still own the answer");
  assert.strictEqual(released, 1);
  await Promise.resolve();
  assert.strictEqual(posted.length, 2);
  assert.deepStrictEqual(posted.map((entry) => entry.dsh_question), [
    { phase: "request" },
    { phase: "resolved" },
  ]);
  assert.deepStrictEqual(posted.map((entry) => entry.dsh_carrier), ["desktop", "desktop"]);
  assert.strictEqual(posted.some((entry) => JSON.stringify(entry).includes("never copied")), false);
});

test("DSH bridge reports resolved after an async answer settles and returns next()'s promise", async () => {
  const { createSessionObservers } = await bridge();
  const posted = [];
  const observers = createSessionObservers({
    enqueue: (entry) => { posted.push(entry); return true; },
    clear() {},
  });
  let settle;
  const answerPromise = new Promise((resolve) => { settle = resolve; });
  const returned = observers.handleUserQuestion(
    { agent: { session: { id: "s-async" } } },
    () => answerPromise,
  );
  assert.strictEqual(returned, answerPromise, "next()'s promise must be returned unchanged");
  assert.deepStrictEqual(posted.map((entry) => entry.dsh_question), [{ phase: "request" }]);
  settle("native-answer");
  assert.strictEqual(await returned, "native-answer");
  assert.deepStrictEqual(posted.map((entry) => entry.dsh_question), [
    { phase: "request" },
    { phase: "resolved" },
  ]);
});

test("DSH bridge reports resolved when the answer rejects or next() throws", async () => {
  const { createSessionObservers } = await bridge();
  const posted = [];
  const observers = createSessionObservers({
    enqueue: (entry) => { posted.push(entry); return true; },
    clear() {},
  });
  const asyncFailure = new Error("answer failed");
  const rejected = observers.handleUserQuestion(
    { agent: { session: { id: "s-reject" } } },
    () => Promise.reject(asyncFailure),
  );
  await assert.rejects(rejected, (err) => err === asyncFailure);
  assert.deepStrictEqual(posted.map((entry) => entry.dsh_question), [
    { phase: "request" },
    { phase: "resolved" },
  ]);

  posted.length = 0;
  const syncFailure = new Error("answer threw");
  assert.throws(
    () => observers.handleUserQuestion(
      { agent: { session: { id: "s-throw" } } },
      () => { throw syncFailure; },
    ),
    (err) => err === syncFailure,
  );
  assert.deepStrictEqual(posted.map((entry) => entry.dsh_question), [
    { phase: "request" },
    { phase: "resolved" },
  ]);
});

test("DSH bridge reports resolved only after every open question in a session settles", async () => {
  const { createSessionObservers } = await bridge();
  const posted = [];
  const observers = createSessionObservers({
    enqueue: (entry) => { posted.push(entry); return true; },
    clear() {},
  });
  let settleFirst;
  let settleSecond;
  const first = observers.handleUserQuestion(
    { agent: { session: { id: "s-shared" } } },
    () => new Promise((resolve) => { settleFirst = resolve; }),
  );
  const second = observers.handleUserQuestion(
    { agent: { session: { id: "s-shared" } } },
    () => new Promise((resolve) => { settleSecond = resolve; }),
  );
  assert.deepStrictEqual(posted.map((entry) => entry.dsh_question.phase), ["request", "request"]);

  settleFirst("one");
  await first;
  assert.deepStrictEqual(posted.map((entry) => entry.dsh_question.phase), ["request", "request"]);

  settleSecond("two");
  await second;
  assert.deepStrictEqual(posted.map((entry) => entry.dsh_question.phase), [
    "request",
    "request",
    "resolved",
  ]);
});

test("DSH bridge reports resolved for each question asked in turn in the same session", async () => {
  const { createSessionObservers } = await bridge();
  const posted = [];
  const observers = createSessionObservers({
    enqueue: (entry) => { posted.push(entry); return true; },
    clear() {},
  });
  const request = { agent: { session: { id: "s-again" } } };

  assert.strictEqual(observers.handleUserQuestion(request, () => "first"), "first");
  await Promise.resolve();
  assert.strictEqual(observers.handleUserQuestion(request, () => "second"), "second");
  await Promise.resolve();

  assert.deepStrictEqual(posted.map((entry) => entry.dsh_question), [
    { phase: "request" },
    { phase: "resolved" },
    { phase: "request" },
    { phase: "resolved" },
  ]);
});

test("DSH bridge resolves each session independently when two sessions ask at once", async () => {
  const { createSessionObservers } = await bridge();
  const posted = [];
  const observers = createSessionObservers({
    enqueue: (entry) => { posted.push(entry); return true; },
    clear() {},
  });
  let settleFirst;
  let settleSecond;
  const first = observers.handleUserQuestion(
    { agent: { session: { id: "s-one" } } },
    () => new Promise((resolve) => { settleFirst = resolve; }),
  );
  const second = observers.handleUserQuestion(
    { agent: { session: { id: "s-two" } } },
    () => new Promise((resolve) => { settleSecond = resolve; }),
  );
  const resolvedFor = (id) => posted.filter((entry) =>
    entry.session_id === `deepseek-harness:${id}` && entry.dsh_question.phase === "resolved");

  settleFirst("one");
  await first;
  assert.strictEqual(resolvedFor("s-one").length, 1, "the first session resolves immediately");
  assert.strictEqual(resolvedFor("s-two").length, 0);

  settleSecond("two");
  await second;
  assert.strictEqual(resolvedFor("s-two").length, 1);
});

test("DSH bridge sends no resolved signal after plugin disposal", async () => {
  const { createSessionObservers } = await bridge();
  const lifetime = new AbortController();
  const posted = [];
  const observers = createSessionObservers({
    enqueue: (entry) => { posted.push(entry); return true; },
    clear() {},
  }, { lifetimeSignal: lifetime.signal });
  let settle;
  const pending = observers.handleUserQuestion(
    { agent: { session: { id: "s-disposed" } } },
    () => new Promise((resolve) => { settle = resolve; }),
  );
  assert.deepStrictEqual(posted.map((entry) => entry.dsh_question.phase), ["request"]);
  lifetime.abort();
  settle("late");
  await pending;
  assert.deepStrictEqual(posted.map((entry) => entry.dsh_question.phase), ["request"]);
});

test("DSH bridge flags a failed tool result from the message or its content items", async () => {
  const { mapSessionEvent } = await bridge();
  const failure = { event: "PostToolUseFailure", state: "error" };
  const success = { event: "PostToolUse", state: "working" };
  assert.deepStrictEqual(mapSessionEvent({
    type: "tool/result",
    data: {
      turn: 3,
      step: 1,
      message: {
        role: "tool",
        toolCallId: "call-1",
        content: [{ type: "text", text: "Error: the user rejected escalating this command" }],
        isError: true,
      },
    },
  }), failure);
  assert.deepStrictEqual(mapSessionEvent({
    type: "tool/result",
    data: { message: { content: [{ type: "tool_result", isError: true }], isError: false } },
  }), failure);
  assert.deepStrictEqual(mapSessionEvent({
    type: "tool/result",
    data: { message: { content: [{ type: "text", text: "ok" }], isError: "true" } },
  }), success);
  assert.deepStrictEqual(mapSessionEvent({
    type: "tool/result",
    data: { message: { content: [{ type: "text", text: "ok" }] } },
  }), success);
  assert.deepStrictEqual(mapSessionEvent({
    type: "tool/result",
    data: { message: { content: [{ type: "text", text: "aborted" }] }, error: { name: "AbortError" } },
  }), failure);
});

test("DSH projection metadata uses the same context occupancy as DSH and keeps titles bounded", async () => {
  const { contextUsageFromPressure, metadataPayload, statePayload } = await bridge();
  const pressure = { pressureTokens: 70, projectedTokens: 78, contextWindow: 100 };
  assert.deepStrictEqual(contextUsageFromPressure(pressure), { used: 78, limit: 100, percent: 78 });
  assert.deepStrictEqual(contextUsageFromPressure({ pressureTokens: 70, contextWindow: 100 }), {
    used: 70, limit: 100, percent: 70,
  });
  assert.strictEqual(contextUsageFromPressure({ projectedTokens: 78 }), null);
  assert.strictEqual(contextUsageFromPressure({ projectedTokens: 78, contextWindow: 0 }), null);
  assert.strictEqual(contextUsageFromPressure({ projectedTokens: Number.POSITIVE_INFINITY, contextWindow: 100 }), null);
  assert.deepStrictEqual(contextUsageFromPressure({ projectedTokens: 120, contextWindow: 100 }), {
    used: 120, limit: 100, percent: 100,
  });

  const session = { id: "s1", header: { cwd: "/repo" } };
  const metadata = metadataPayload(session, { title: "  Fix\nDSH  ", contextPressure: pressure });
  assert.deepStrictEqual({
    session_id: metadata.session_id,
    metadata_only: metadata.metadata_only,
    session_title: metadata.session_title,
    context_usage: metadata.context_usage,
    state: metadata.state,
    event: metadata.event,
  }, {
    session_id: "deepseek-harness:s1",
    metadata_only: true,
    session_title: "Fix DSH",
    context_usage: { used: 78, limit: 100, percent: 78 },
    state: undefined,
    event: undefined,
  });
  assert.strictEqual(metadataPayload(session, {}), null);
  assert.deepStrictEqual(metadataPayload(session, { contextPressure: { contextWindow: 100 } }).context_usage, null);
  assert.strictEqual(statePayload(session, {
    event: "SessionStart", state: "idle", title: "Restored", contextUsage: metadata.context_usage,
  }).context_usage.percent, 78);
});

test("DSH bridge reports the desktop carrier only from an exact desktop profile context", async () => {
  const {
    resolveProfileCarrier,
    statePayload,
    buildApprovalPayload,
    metadataPayload,
    mapSessionEvent,
  } = await bridge();

  assert.strictEqual(resolveProfileCarrier({ profileContext: { name: "desktop" } }), "desktop");
  assert.strictEqual(resolveProfileCarrier({ profileContext: { name: "web" } }), null);
  assert.strictEqual(resolveProfileCarrier({ profileContext: { name: "Desktop" } }), null);
  assert.strictEqual(resolveProfileCarrier({ profileContext: { name: 7 } }), null);
  assert.strictEqual(resolveProfileCarrier({}), null);
  assert.strictEqual(resolveProfileCarrier(null), null);
  assert.strictEqual(resolveProfileCarrier({
    profileContext: { get name() { throw new Error("context read failed"); } },
  }), null);

  const session = { id: "s1", header: { cwd: "/repo" } };
  const mapping = mapSessionEvent({ type: "turn/start" });
  assert.strictEqual(statePayload(session, mapping, {}, "desktop").dsh_carrier, "desktop");
  assert.strictEqual(Object.hasOwn(statePayload(session, mapping, {}, "web"), "dsh_carrier"), false);
  assert.strictEqual(Object.hasOwn(statePayload(session, mapping), "dsh_carrier"), false);
  assert.strictEqual(buildApprovalPayload({ agent: { session } }, "desktop").dsh_carrier, "desktop");
  assert.strictEqual(Object.hasOwn(buildApprovalPayload({ agent: { session } }), "dsh_carrier"), false);
  const metadata = metadataPayload(session, { title: "Fix DSH" });
  assert.strictEqual(Object.hasOwn(metadata, "dsh_carrier"), false);
});

test("DSH observers attach the carrier to lifecycle and approval payloads but never metadata", async () => {
  const { createSessionObservers } = await bridge();
  const posted = [];
  const sender = { enqueue: (payload) => { posted.push(payload); return true; } };
  let approvalPayload = null;
  const observers = createSessionObservers(sender, {
    carrier: "desktop",
    requestPermissionImpl: async (payload) => {
      approvalPayload = payload;
      return { kind: "no-decision" };
    },
  });
  const session = { id: "s1", header: { cwd: "/repo" } };
  observers.handleSessionCreated(session);
  observers.handleSessionEvent(session, { type: "turn/start" });
  observers.handleSessionDisposed(session);
  assert.ok(posted.length >= 3);
  assert.ok(posted.filter((payload) => !payload.metadata_only)
    .every((payload) => payload.dsh_carrier === "desktop"));
  assert.ok(posted.filter((payload) => payload.metadata_only)
    .every((payload) => !Object.hasOwn(payload, "dsh_carrier")));

  let approvalHandler = null;
  observers.attachApproval({ on(name, handler) { approvalHandler = handler; } });
  assert.strictEqual(typeof approvalHandler, "function");
  await approvalHandler({ agent: { session }, toolName: "bash" }, async () => "native");
  assert.strictEqual(approvalPayload.dsh_carrier, "desktop");

  const webPosted = [];
  const webObservers = createSessionObservers(
    { enqueue: (payload) => { webPosted.push(payload); return true; } },
    { carrier: "web" },
  );
  webObservers.handleSessionCreated(session);
  assert.ok(webPosted.every((payload) => !Object.hasOwn(payload, "dsh_carrier")));
});

test("DSH approval payload uses only ApprovalRequest public fields", async () => {
  const { buildApprovalPayload } = await bridge();
  const payload = buildApprovalPayload({
    agent: { session: { id: "s2", header: { cwd: "/repo", origin: "subagent" } } },
    toolName: "write_file",
    callId: "call-1",
    reason: "needs sandbox escalation",
    arguments: { secret: "must-not-cross" },
  });
  assert.deepStrictEqual(payload.tool_input, {});
  assert.strictEqual(payload.tool_use_id, "call-1");
  assert.strictEqual(payload.session_id, "deepseek-harness:s2");
  assert.strictEqual(payload.headless, true);
  assert.strictEqual(JSON.stringify(payload).includes("must-not-cross"), false);
});

test("DSH approval handler maps decisions and delegates every no-decision to next()", async () => {
  const { createApprovalHandler } = await bridge();
  const allow = createApprovalHandler(async () => ({ kind: "decision", decision: "allow" }));
  const deny = createApprovalHandler(async () => ({ kind: "decision", decision: "deny" }));
  const defer = createApprovalHandler(async () => ({ kind: "no-decision" }));
  assert.strictEqual(await allow({ toolName: "bash" }, async () => "native"), "allowed-once");
  assert.strictEqual(await deny({ toolName: "bash" }, async () => "native"), "rejected");
  let nextCalls = 0;
  assert.strictEqual(await defer({ toolName: "bash" }, async () => { nextCalls += 1; return "web-answerer"; }), "web-answerer");
  assert.strictEqual(nextCalls, 1);
  assert.strictEqual(await createApprovalHandler(async () => { throw new Error("offline"); })({}, async () => "native"), "native");
  nextCalls = 0;
  await assert.rejects(
    createApprovalHandler(async () => ({ kind: "no-decision" }))({}, async () => {
      nextCalls += 1;
      throw new Error("missing");
    }),
    /missing/,
  );
  assert.strictEqual(nextCalls, 1);
});

test("DSH approval handler honors abort without calling Clawd or downstream", async () => {
  const { createApprovalHandler } = await bridge();
  let called = false;
  const handler = createApprovalHandler(async () => { called = true; return { kind: "decision", decision: "allow" }; });
  const outcome = await handler({ signal: { aborted: true } }, async () => { called = true; return "native"; });
  assert.strictEqual(outcome, "cancelled");
  assert.strictEqual(called, false);
});

test("DSH approval handler delegates exactly once when plugin disposal aborts an in-flight request", async () => {
  const { createApprovalHandler } = await bridge();
  const lifetime = new AbortController();
  let downstreamCalls = 0;
  const handler = createApprovalHandler((_payload, { signal }) => new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve({ kind: "cancelled" }), { once: true });
  }), 1000, lifetime.signal);
  const pending = handler({ toolName: "bash" }, async () => { downstreamCalls += 1; return "native"; });
  lifetime.abort();
  assert.strictEqual(await pending, "native");
  assert.strictEqual(downstreamCalls, 1);
});

test("DSH approval handler gives asker cancellation priority over a simultaneous plugin disposal", async () => {
  const { createApprovalHandler } = await bridge();
  const lifetime = new AbortController();
  const asker = new AbortController();
  let downstreamCalls = 0;
  const handler = createApprovalHandler((_payload, { signal }) => new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve({ kind: "cancelled" }), { once: true });
  }), 1000, lifetime.signal);
  const pending = handler({ toolName: "bash", signal: asker.signal }, async () => {
    downstreamCalls += 1;
    return "native";
  });
  lifetime.abort();
  asker.abort();
  assert.strictEqual(await pending, "cancelled");
  assert.strictEqual(downstreamCalls, 0);
});

test("DSH approval handler delegates without contacting Clawd after plugin disposal", async () => {
  const { createApprovalHandler } = await bridge();
  const lifetime = new AbortController();
  lifetime.abort();
  let clawdCalls = 0;
  let downstreamCalls = 0;
  const handler = createApprovalHandler(async () => {
    clawdCalls += 1;
    return { kind: "decision", decision: "allow" };
  }, 1000, lifetime.signal);
  assert.strictEqual(await handler({}, async () => {
    downstreamCalls += 1;
    return "native";
  }), "native");
  assert.strictEqual(clawdCalls, 0);
  assert.strictEqual(downstreamCalls, 1);
});

test("DSH approval handler races downstream and aborts the Clawd bubble when downstream answers first", async () => {
  const { createApprovalHandler } = await bridge();
  let bubbleAborted = false;
  let resolveDownstream;
  let nextCalls = 0;
  const handler = createApprovalHandler((_payload, { signal }) => new Promise((resolve) => {
    signal.addEventListener("abort", () => {
      bubbleAborted = true;
      resolve({ kind: "cancelled" });
    }, { once: true });
  }));
  const pending = handler({ toolName: "bash" }, () => new Promise((resolve) => {
    nextCalls += 1;
    resolveDownstream = resolve;
  }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(nextCalls, 1);
  assert.strictEqual(bubbleAborted, false);
  resolveDownstream("allowed-once");
  assert.strictEqual(await pending, "allowed-once");
  assert.strictEqual(bubbleAborted, true);
  assert.strictEqual(nextCalls, 1);
});

test("DSH approval handler aborts only the forwarded signal when the Clawd bubble answers first", async () => {
  const { createApprovalHandler } = await bridge();
  const asker = new AbortController();
  let resolveBubble;
  let forwardedSignal = null;
  let forwardedAborted = false;
  let nextCalls = 0;
  const req = { toolName: "bash", signal: asker.signal };
  const handler = createApprovalHandler(() => new Promise((resolve) => {
    resolveBubble = resolve;
  }));
  const pending = handler(req, () => new Promise((_resolve, reject) => {
    nextCalls += 1;
    forwardedSignal = req.signal;
    forwardedSignal.addEventListener("abort", () => {
      forwardedAborted = true;
      reject(new Error("cancelled by forwarder"));
    }, { once: true });
  }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(nextCalls, 1);
  assert.ok(forwardedSignal);
  assert.notStrictEqual(forwardedSignal, asker.signal);
  assert.strictEqual(forwardedSignal.aborted, false);
  resolveBubble({ kind: "decision", decision: "allow" });
  assert.strictEqual(await pending, "allowed-once");
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(forwardedAborted, true);
  assert.strictEqual(forwardedSignal.aborted, true);
  assert.strictEqual(asker.signal.aborted, false);
  assert.strictEqual(req.signal, asker.signal);
  assert.strictEqual(nextCalls, 1);
});

test("DSH approval handler keeps the aborted forwarded signal visible to async downstream listeners reading req.signal after await", async () => {
  const { createApprovalHandler } = await bridge();
  const asker = new AbortController();
  let resolveBubble;
  let releaseDownstream;
  let observedSignalAfterAwait = null;
  let observedAbortedAfterAwait = false;
  const req = { toolName: "bash", signal: asker.signal };
  const handler = createApprovalHandler(() => new Promise((resolve) => {
    resolveBubble = resolve;
  }));
  const pending = handler(req, async () => {
    await new Promise((resolve) => { releaseDownstream = resolve; });
    observedSignalAfterAwait = req.signal;
    observedAbortedAfterAwait = Boolean(req.signal?.aborted);
    return "cancelled";
  });
  await new Promise((resolve) => setImmediate(resolve));
  resolveBubble({ kind: "decision", decision: "allow" });
  assert.strictEqual(await pending, "allowed-once");
  releaseDownstream();
  await new Promise((resolve) => setImmediate(resolve));
  assert.notStrictEqual(observedSignalAfterAwait, asker.signal);
  assert.strictEqual(observedAbortedAfterAwait, true);
  assert.strictEqual(asker.signal.aborted, false);
  assert.strictEqual(req.signal, asker.signal);
});

test("DSH approval handler attaches and cleans up a forwarded signal when req has no signal", async () => {
  const { createApprovalHandler } = await bridge();
  let resolveBubble;
  let seenSignal = null;
  const req = { toolName: "bash" };
  const handler = createApprovalHandler(() => new Promise((resolve) => {
    resolveBubble = resolve;
  }));
  const pending = handler(req, () => new Promise((resolve) => {
    seenSignal = req.signal;
    seenSignal.addEventListener("abort", () => resolve("cancelled"), { once: true });
  }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(seenSignal instanceof AbortSignal);
  assert.strictEqual(seenSignal.aborted, false);
  resolveBubble({ kind: "decision", decision: "deny" });
  assert.strictEqual(await pending, "rejected");
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(seenSignal.aborted, true);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(req, "signal"), false);
});

test("DSH approval handler does not let downstream unavailable preempt a pending Clawd bubble", async () => {
  const { createApprovalHandler } = await bridge();
  let resolveBubble;
  let bubbleAborted = false;
  const handler = createApprovalHandler((_payload, { signal }) => new Promise((resolve) => {
    signal.addEventListener("abort", () => { bubbleAborted = true; }, { once: true });
    resolveBubble = resolve;
  }));
  const pending = handler({ toolName: "bash" }, async () => "unavailable");
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(bubbleAborted, false);
  resolveBubble({ kind: "decision", decision: "allow" });
  assert.strictEqual(await pending, "allowed-once");
  assert.strictEqual(bubbleAborted, false);

  const fallback = createApprovalHandler(() => new Promise((resolve) => {
    setImmediate(() => resolve({ kind: "no-decision" }));
  }));
  assert.strictEqual(await fallback({ toolName: "bash" }, async () => "unavailable"), "unavailable");
});

test("DSH approval handler keeps pending downstream alive without re-calling next() on mid-flight plugin disposal", async () => {
  const { createApprovalHandler } = await bridge();
  const lifetime = new AbortController();
  const asker = new AbortController();
  let bubbleAborted = false;
  let forwardedSignal = null;
  let resolveDownstream;
  let nextCalls = 0;
  const req = { toolName: "bash", signal: asker.signal };
  const handler = createApprovalHandler((_payload, { signal }) => new Promise((resolve) => {
    signal.addEventListener("abort", () => {
      bubbleAborted = true;
      resolve({ kind: "cancelled" });
    }, { once: true });
  }), 1000, lifetime.signal);
  const pending = handler(req, () => new Promise((resolve) => {
    nextCalls += 1;
    forwardedSignal = req.signal;
    resolveDownstream = resolve;
  }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(nextCalls, 1);
  lifetime.abort();
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(bubbleAborted, true);
  assert.strictEqual(forwardedSignal.aborted, false);
  resolveDownstream("allowed-once");
  assert.strictEqual(await pending, "allowed-once");
  assert.strictEqual(nextCalls, 1);
});

test("DSH approval handler cancels both channels on mid-flight asker abort", async () => {
  const { createApprovalHandler } = await bridge();
  const asker = new AbortController();
  let bubbleAborted = false;
  let forwardedSignal = null;
  const req = { toolName: "bash", signal: asker.signal };
  const handler = createApprovalHandler((_payload, { signal }) => new Promise((resolve) => {
    signal.addEventListener("abort", () => {
      bubbleAborted = true;
      resolve({ kind: "cancelled" });
    }, { once: true });
  }));
  const pending = handler(req, () => new Promise(() => {
    forwardedSignal = req.signal;
  }));
  await new Promise((resolve) => setImmediate(resolve));
  asker.abort();
  assert.strictEqual(await pending, "cancelled");
  assert.strictEqual(bubbleAborted, true);
  assert.strictEqual(forwardedSignal.aborted, true);
});

test("DSH approval handler falls back sequentially on frozen request objects so downstream never lingers", async () => {
  const { createApprovalHandler } = await bridge();
  const asker = new AbortController();
  const req = Object.freeze({ toolName: "bash", signal: asker.signal });
  let resolveBubble;
  let nextCalls = 0;
  const handler = createApprovalHandler(() => new Promise((resolve) => {
    resolveBubble = resolve;
  }));
  const pending = handler(req, async () => {
    nextCalls += 1;
    return "allowed-once";
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(nextCalls, 0);
  resolveBubble({ kind: "decision", decision: "allow" });
  assert.strictEqual(await pending, "allowed-once");
  assert.strictEqual(nextCalls, 0);
  assert.strictEqual(req.signal, asker.signal);
  assert.strictEqual(asker.signal.aborted, false);

  let fallbackNextCalls = 0;
  const fallbackHandler = createApprovalHandler(async () => ({ kind: "no-decision" }));
  const fallbackResult = await fallbackHandler(req, async () => {
    fallbackNextCalls += 1;
    return "rejected";
  });
  assert.strictEqual(fallbackResult, "rejected");
  assert.strictEqual(fallbackNextCalls, 1);
});

test("DSH approval handler lets a later bubble decision win when downstream throws first", async () => {
  const { createApprovalHandler } = await bridge();
  let resolveBubble;
  let nextCalls = 0;
  const handler = createApprovalHandler(() => new Promise((resolve) => {
    resolveBubble = resolve;
  }));
  const pending = handler({ toolName: "bash" }, () => {
    nextCalls += 1;
    return Promise.reject(new Error("downstream boom"));
  });
  await new Promise((resolve) => setImmediate(resolve));
  resolveBubble({ kind: "decision", decision: "allow" });
  assert.strictEqual(await pending, "allowed-once");
  assert.strictEqual(nextCalls, 1);
});

test("DSH approval handler returns downstream unavailable when lifetime aborts while the bubble is still pending", async () => {
  const { createApprovalHandler } = await bridge();
  const lifetime = new AbortController();
  let bubbleAborted = false;
  let nextCalls = 0;
  const handler = createApprovalHandler((_payload, { signal }) => new Promise((resolve) => {
    signal.addEventListener("abort", () => {
      bubbleAborted = true;
      resolve({ kind: "no-decision" });
    }, { once: true });
  }), 1000, lifetime.signal);
  const pending = handler({ toolName: "bash" }, () => {
    nextCalls += 1;
    return Promise.resolve("unavailable");
  });
  await new Promise((resolve) => setImmediate(resolve));
  lifetime.abort();
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(await pending, "unavailable");
  assert.strictEqual(bubbleAborted, true);
  assert.strictEqual(nextCalls, 1);
});

test("DSH approval handler dismisses forwarded cards when the Clawd bubble itself is cancelled", async () => {
  const { createApprovalHandler } = await bridge();
  const asker = new AbortController();
  let resolveBubble;
  let forwardedAborted = false;
  let nextCalls = 0;
  const req = { toolName: "bash", signal: asker.signal };
  const handler = createApprovalHandler(() => new Promise((resolve) => {
    resolveBubble = resolve;
  }));
  const pending = handler(req, () => {
    nextCalls += 1;
    const seen = req.signal;
    return new Promise((_resolve, reject) => {
      seen.addEventListener("abort", () => {
        forwardedAborted = true;
        reject(new Error("cancelled by forwarder"));
      }, { once: true });
    });
  });
  await new Promise((resolve) => setImmediate(resolve));
  resolveBubble({ kind: "cancelled" });
  assert.strictEqual(await pending, "cancelled");
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(forwardedAborted, true);
  assert.strictEqual(asker.signal.aborted, false);
  assert.strictEqual(req.signal, asker.signal);
  assert.strictEqual(nextCalls, 1);
});

test("DSH approval handler links a non-AbortSignal original signal and restores it after downstream settles", async () => {
  const { createApprovalHandler } = await bridge();
  const fake = {
    aborted: false,
    _fn: null,
    addEventListener(_type, fn) { this._fn = fn; },
    removeEventListener() { this._fn = null; },
  };
  let resolveBubble;
  let releaseDownstream;
  let seen;
  let nextCalls = 0;
  const handler = createApprovalHandler(() => new Promise((resolve) => {
    resolveBubble = resolve;
  }));
  const req = { toolName: "bash", signal: fake };
  const pending = handler(req, () => {
    nextCalls += 1;
    seen = req.signal;
    return new Promise((resolve) => { releaseDownstream = resolve; });
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(seen instanceof AbortSignal);
  assert.notStrictEqual(seen, fake);
  resolveBubble({ kind: "decision", decision: "deny" });
  assert.strictEqual(await pending, "rejected");
  assert.strictEqual(seen.aborted, true);
  assert.strictEqual(fake.aborted, false);
  releaseDownstream("cancelled");
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(req.signal, fake);
  assert.strictEqual(nextCalls, 1);
});

test("DSH approval handler links signals when AbortSignal.any is unavailable", async () => {
  const { createApprovalHandler } = await bridge();
  const originalAny = AbortSignal.any;
  try {
    AbortSignal.any = undefined;
    const asker = new AbortController();
    let resolveBubble;
    let releaseDownstream;
    let seen;
    let nextCalls = 0;
    const handler = createApprovalHandler(() => new Promise((resolve) => {
      resolveBubble = resolve;
    }));
    const req = { toolName: "bash", signal: asker.signal };
    const pending = handler(req, () => {
      nextCalls += 1;
      seen = req.signal;
      return new Promise((resolve) => { releaseDownstream = resolve; });
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(seen instanceof AbortSignal);
    assert.notStrictEqual(seen, asker.signal);
    resolveBubble({ kind: "decision", decision: "allow" });
    assert.strictEqual(await pending, "allowed-once");
    assert.strictEqual(seen.aborted, true);
    assert.strictEqual(asker.signal.aborted, false);
    releaseDownstream("cancelled");
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(req.signal, asker.signal);
    assert.strictEqual(nextCalls, 1);
  } finally {
    AbortSignal.any = originalAny;
  }
});

test("DSH approval handler keeps the aborted forwarded signal attached until downstream settles", async () => {
  const { createApprovalHandler } = await bridge();
  const asker = new AbortController();
  let resolveBubble;
  let releaseDownstream;
  let nextCalls = 0;
  const handler = createApprovalHandler(() => new Promise((resolve) => {
    resolveBubble = resolve;
  }));
  const req = { toolName: "bash", signal: asker.signal };
  const pending = handler(req, () => {
    nextCalls += 1;
    return new Promise((resolve) => { releaseDownstream = resolve; });
  });
  await new Promise((resolve) => setImmediate(resolve));
  resolveBubble({ kind: "decision", decision: "allow" });
  assert.strictEqual(await pending, "allowed-once");
  await new Promise((resolve) => setImmediate(resolve));
  assert.notStrictEqual(req.signal, asker.signal);
  assert.strictEqual(req.signal.aborted, true);
  releaseDownstream("cancelled");
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(req.signal, asker.signal);
  assert.strictEqual(nextCalls, 1);
});
test("DSH state sender preserves FIFO per session and can progress sessions independently", async () => {
  const { createStateSender } = await bridge();
  const controller = new AbortController();
  const calls = [];
  const resolvers = [];
  const sender = createStateSender(controller.signal, (payload) => new Promise((resolve) => {
    calls.push(payload);
    resolvers.push(resolve);
  }));
  sender.enqueue({ session_id: "deepseek-harness:a", event: "SessionStart" });
  sender.enqueue({ session_id: "deepseek-harness:a", event: "PreToolUse" });
  sender.enqueue({ session_id: "deepseek-harness:b", event: "SessionStart" });
  await Promise.resolve();
  assert.deepStrictEqual(calls.map((item) => `${item.session_id}:${item.event}`), [
    "deepseek-harness:a:SessionStart",
    "deepseek-harness:b:SessionStart",
  ]);
  resolvers[0]({ ok: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(calls[2].event, "PreToolUse");
  controller.abort();
  resolvers.slice(1).forEach((resolve) => resolve({ ok: true }));
});

test("DSH state sender keeps its pending queue bounded and preserves terminal state by eviction", async () => {
  const { createStateSender } = await bridge();
  const controller = new AbortController();
  let release;
  const sent = [];
  const sender = createStateSender(controller.signal, (payload) => {
    sent.push(payload);
    return new Promise((resolve) => { release = resolve; });
  });
  sender.enqueue({ session_id: "deepseek-harness:a", event: "SessionStart" });
  let accepted = 0;
  for (let seq = 0; seq < 40; seq += 1) {
    if (sender.enqueue({ session_id: "deepseek-harness:a", event: "PreToolUse", event_seq: seq })) accepted += 1;
  }
  assert.strictEqual(accepted, 32);
  assert.strictEqual(sender.enqueue({ session_id: "deepseek-harness:a", event: "SessionEnd", session_seq: 41 }), true);
  controller.abort();
  release({ ok: true });
  assert.strictEqual(sent[0].event, "SessionStart");
});

test("DSH state sender coalesces pending projection metadata without losing title or context", async () => {
  const { createStateSender } = await bridge();
  const controller = new AbortController();
  const calls = [];
  let release;
  const sender = createStateSender(controller.signal, (payload) => {
    calls.push(payload);
    return new Promise((resolve) => { release = resolve; });
  });
  const id = "deepseek-harness:s1";
  sender.enqueue({ session_id: id, event: "SessionStart" });
  sender.enqueue({ session_id: id, metadata_only: true, session_title: "First" });
  sender.enqueue({ session_id: id, metadata_only: true, context_usage: { used: 2, limit: 10, percent: 20 } });
  sender.enqueue({ session_id: id, metadata_only: true, session_title: "Second" });
  release({ ok: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(calls.length, 2);
  assert.deepStrictEqual(calls[1], {
    session_id: id,
    metadata_only: true,
    session_title: "Second",
    context_usage: { used: 2, limit: 10, percent: 20 },
  });
  controller.abort();
  release({ ok: true });
});

test("DSH metadata backpressure cannot carry an old title across a restarted session", async () => {
  const { createStateSender } = await bridge();
  const controller = new AbortController();
  const calls = [];
  let releaseFirst;
  const sender = createStateSender(controller.signal, (payload) => {
    calls.push(payload);
    if (calls.length === 1) return new Promise((resolve) => { releaseFirst = resolve; });
    return Promise.resolve({ ok: true });
  });
  const id = "deepseek-harness:reused";
  sender.enqueue({ session_id: id, event: "SessionStart", session_seq: 0 });
  sender.enqueue({ session_id: id, metadata_only: true, session_title: "Old" });
  sender.enqueue({ session_id: id, event: "SessionEnd", session_seq: 1 });
  sender.enqueue({ session_id: id, event: "SessionStart", session_seq: 1, session_title: "New" });
  for (let index = 0; index < 29; index += 1) {
    sender.enqueue({ session_id: id, event: "PreToolUse", event_seq: index + 1 });
  }
  sender.enqueue({ session_id: id, metadata_only: true, context_usage: { used: 8, limit: 10, percent: 80 } });
  releaseFirst({ ok: true });
  await new Promise((resolve) => setImmediate(resolve));
  const restartIndex = calls.findIndex((item) => item.event === "SessionStart" && item.session_title === "New");
  assert.ok(restartIndex > 0);
  assert.strictEqual(calls.at(-1).context_usage.percent, 80);
  assert.strictEqual(calls.at(-1).session_title, undefined);
  assert.ok(calls.slice(restartIndex + 1).every((item) => item.session_title !== "Old"));
  controller.abort();
});

test("DSH plugin registers public seams only and contains session/created exceptions", async () => {
  const { apply } = await bridge();
  const listeners = new Map();
  const listenerOptions = new Map();
  const approvalListeners = [];
  const projectionListeners = [];
  const injections = [];
  let disposer = null;
  let projectionDisposer = null;
  let projectionUnsubscribes = 0;
  const approvalCtx = {
    on(name, handler, options) { approvalListeners.push({ name, handler, options }); },
  };
  const ctx = {
    on(name, handler, options) {
      listeners.set(name, handler);
      listenerOptions.set(name, options);
    },
    inject(dependencies, register) {
      injections.push(dependencies);
      if (dependencies[0] === "approval") register(approvalCtx);
      else if (dependencies[0] === "sessionProjections") register({
        sessionProjections: {
          onChanged(handler) {
            projectionListeners.push(handler);
            return () => { projectionUnsubscribes += 1; };
          },
          snapshot() { return { values: { title: "Restored", contextPressure: { projectedTokens: 78, contextWindow: 100 } } }; },
        },
        effect(factory) { projectionDisposer = factory(); },
      });
      else assert.fail(`unexpected injection ${dependencies}`);
    },
    effect(factory) { disposer = factory(); },
  };
  apply(ctx);
  assert.deepStrictEqual([...listeners.keys()], [
    "session/created", "session/event", "session/disposed", "user-questions/request",
  ]);
  assert.strictEqual(typeof listeners.get("user-questions/request"), "function");
  assert.deepStrictEqual(listenerOptions.get("user-questions/request"), { prepend: true });
  assert.deepStrictEqual(injections, [["sessionProjections"], ["approval"]]);
  assert.strictEqual(approvalListeners.length, 1);
  assert.strictEqual(approvalListeners[0].name, "approval/request");
  assert.deepStrictEqual(approvalListeners[0].options, { prepend: true });
  assert.strictEqual(projectionListeners.length, 1);
  assert.strictEqual(typeof projectionDisposer, "function");
  const hostileSession = {};
  Object.defineProperty(hostileSession, "id", { get() { throw new Error("observer bug"); } });
  assert.doesNotThrow(() => listeners.get("session/created")(hostileSession));
  assert.strictEqual(typeof disposer, "function");
  projectionDisposer();
  assert.strictEqual(projectionUnsubscribes, 1);
  disposer();
});

test("DSH plugin sends projection pressure, missing operands, and title updates to the sender", async () => {
  const { createSessionObservers } = await bridge();
  const posted = [];
  const sender = { enqueue: (payload) => { posted.push(payload); return true; } };
  const observers = createSessionObservers(sender);
  const projectionListeners = [];
  observers.attachProjections({
    sessionProjections: {
      onChanged(handler) { projectionListeners.push(handler); return () => {}; },
      snapshot() { return { values: {} }; },
    },
    effect() {},
  });
  const session = { id: "s1", header: { cwd: "/repo" } };
  projectionListeners[0](session, "contextPressure", { projectedTokens: 78, contextWindow: 100 });
  projectionListeners[0](session, "contextPressure", { contextWindow: 100 });
  observers.handleSessionEvent(session, { type: "session/title", data: { title: "Fix DSH" } });
  assert.deepStrictEqual(posted.map((payload) => ({
    session_id: payload.session_id,
    metadata_only: payload.metadata_only,
    session_title: payload.session_title,
    context_usage: payload.context_usage,
  })), [
    {
      session_id: "deepseek-harness:s1",
      metadata_only: true,
      session_title: undefined,
      context_usage: { used: 78, limit: 100, percent: 78 },
    },
    {
      session_id: "deepseek-harness:s1",
      metadata_only: true,
      session_title: undefined,
      context_usage: null,
    },
    {
      session_id: "deepseek-harness:s1",
      metadata_only: true,
      session_title: "Fix DSH",
      context_usage: undefined,
    },
  ]);
});

test("DSH lifecycle events re-supply the current folded title after a missed SessionStart", async () => {
  const { createSessionObservers } = await bridge();
  const posted = [];
  const observers = createSessionObservers({
    enqueue: (payload) => { posted.push(payload); return true; },
  });
  let title = "Prompted while Clawd was closed";
  observers.attachProjections({
    sessionProjections: {
      onChanged() { return () => {}; },
      snapshot(_session, keys) { return { values: keys?.includes("title") ? { title } : {} }; },
    },
    effect() {},
  });
  const session = { id: "s1", header: { cwd: "/repo" } };
  // Clawd restarted mid-session: no session/created, so the title was never posted.
  observers.handleSessionEvent(session, { type: "turn/start" });
  assert.strictEqual(posted.at(-1).event, "UserPromptSubmit");
  assert.strictEqual(posted.at(-1).session_title, "Prompted while Clawd was closed");
  // DSH renames it: the event title and the projection agree, and the next
  // unrelated lifecycle event carries the new title too.
  title = "Renamed in DSH";
  observers.handleSessionEvent(session, { type: "session/title", data: { title } });
  observers.handleSessionEvent(session, { type: "turn/end" });
  assert.strictEqual(posted.at(-1).event, "Stop");
  assert.strictEqual(posted.at(-1).session_title, "Renamed in DSH");
  observers.handleSessionDisposed(session);
  assert.strictEqual(posted.at(-1).event, "SessionEnd");
  assert.strictEqual(posted.at(-1).session_title, "Renamed in DSH");
});

test("DSH plugin seeds a new session from the projection snapshot without waiting for onChanged", async () => {
  const { createSessionObservers } = await bridge();
  const session = { id: "restored", header: { cwd: "/repo" } };

  const restored = [];
  const restoredObservers = createSessionObservers({
    enqueue: (payload) => { restored.push(payload); return true; },
  });
  let restoredOnChangedRegistrations = 0;
  restoredObservers.attachProjections({
    sessionProjections: {
      onChanged() { restoredOnChangedRegistrations += 1; return () => {}; },
      snapshot() {
        return { values: { title: "Restored", contextPressure: { projectedTokens: 78, contextWindow: 100 } } };
      },
    },
    effect() {},
  });
  assert.strictEqual(restoredOnChangedRegistrations, 1);
  restoredObservers.handleSessionCreated(session);
  assert.strictEqual(restored.length, 1, "a complete snapshot must not emit a second metadata post");
  assert.strictEqual(restored[0].event, "SessionStart");
  assert.strictEqual(restored[0].state, "idle");
  assert.strictEqual(restored[0].session_id, "deepseek-harness:restored");
  assert.strictEqual(restored[0].session_title, "Restored");
  assert.deepStrictEqual(restored[0].context_usage, { used: 78, limit: 100, percent: 78 });

  const missing = [];
  const missingObservers = createSessionObservers({
    enqueue: (payload) => { missing.push(payload); return true; },
  });
  missingObservers.attachProjections({
    sessionProjections: {
      onChanged() { return () => {}; },
      snapshot() {
        return { values: { title: "Restored", contextPressure: { contextWindow: 100 } } };
      },
    },
    effect() {},
  });
  missingObservers.handleSessionCreated(session);
  assert.deepStrictEqual(missing.map((payload) => ({
    event: payload.event,
    metadata_only: payload.metadata_only,
    session_title: payload.session_title,
    context_usage: payload.context_usage,
  })), [
    {
      event: "SessionStart",
      metadata_only: undefined,
      session_title: "Restored",
      context_usage: undefined,
    },
    {
      event: undefined,
      metadata_only: true,
      session_title: undefined,
      context_usage: null,
    },
  ]);
});

test("DSH plugin ignores projection changes for keys other than contextPressure", async () => {
  const { createSessionObservers } = await bridge();
  const posted = [];
  const observers = createSessionObservers({
    enqueue: (payload) => { posted.push(payload); return true; },
  });
  const projectionListeners = [];
  observers.attachProjections({
    sessionProjections: {
      onChanged(handler) { projectionListeners.push(handler); return () => {}; },
      snapshot() { return { values: {} }; },
    },
    effect() {},
  });
  const session = { id: "s2", header: { cwd: "/repo" } };
  for (const key of ["title", "model", "cwd"]) {
    projectionListeners[0](session, key, "ignored");
  }
  assert.deepStrictEqual(posted, [], "non-contextPressure projection keys must not enqueue anything");
});

test("the bridge declares its browser half for session-level focus", async () => {
  const fs = require("node:fs");
  const root = path.join(__dirname, "..", "hooks", "dsh-clawd-bridge");
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  // Without these two declarations DSH never serves /plugins/.../client.js, and
  // the page half that switches sessions would simply not exist.
  assert.strictEqual(pkg.exports["./client"], "./lib/client.js");
  assert.deepStrictEqual(pkg.dsh.client, { platform: "web" });
  const source = fs.readFileSync(path.join(root, "lib", "client.js"), "utf8");
  assert.match(source, /__ModuleLoader__/, "browser half must register with the DSH module loader");
  assert.match(source, /openSession/, "browser half must switch the session");
  assert.match(source, /\/dsh\/focus-stream/, "browser half must read Clawd's focus stream");
  let plugin;
  require("node:vm").runInNewContext(source, {
    window: { __ModuleLoader__: { load({ id, factory }) {
      assert.strictEqual(id, pkg.name);
      plugin = factory(() => { throw new Error("unexpected client dependency"); });
    } } },
  });
  assert.strictEqual(plugin.name, "dsh-clawd-bridge-client");
  assert.strictEqual(typeof plugin.apply, "function");
});
