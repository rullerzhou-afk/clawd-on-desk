"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const { once } = require("node:events");
const { nativeOrigin, readTranscript, readNativeInteraction, resolveNativeInteraction,
  bridgeNativeInteraction, rpcResult, deliverPlanFeedback, request } = require("../hooks/codebuddy-native-interactions");
const { PROTOCOL, ROUTE, supportedVersion, prepareNativeRequest, validateNativeDecision, matchesNativeQuestionReceipt,
  sameNativeInteraction } = require("../hooks/codebuddy-native-wire");
const { isCodebuddyAgentCommandLine } = require("../hooks/codebuddy-hook");
const sid = "019f9c87-23a9-7d03-a7ac-c11e3270c3b8";
const turn = "a".repeat(32);
const input = { questions: [{ question: "Language?", header: "Pick", options: [{ label: "中文", description: "Chinese" }] }] };

function transcript(t, records) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-cb-native-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, sid + ".jsonl");
  fs.writeFileSync(file, records.map(record => JSON.stringify(record)).join("\n") + "\n");
  return { session_id: sid, generation_id: turn, transcript_path: file };
}
const call = (extra = {}) => ({ type: "function_call", sessionId: sid, callId: "call1", name: "AskUserQuestion",
  arguments: JSON.stringify(input), providerData: { conversationRequestId: turn }, ...extra });

test("native requests require the reviewed runtime and carrier together", () => {
  const data = { agent_id: "codebuddy", hook_source: "codebuddy-native", interaction_protocol: PROTOCOL,
    session_id: sid, generation_id: turn, transcript_path: path.join(os.tmpdir(), sid + ".jsonl"),
    tool_use_id: "call1", tool_name: "AskUserQuestion", tool_input: input };
  for (const [client, versions] of [
    ["CodeBuddyIDE", ["2.185.0", "2.190.0", "5.1.1", "5.1.99", "5.2.0", "5.2.1", "5.10.0"]],
    ["CLI", ["2.191.3", "2.191.6", "2.192.0", "2.1000.0"]],
  ]) {
    for (const version of versions) {
      for (const other of ["CLI", "CodeBuddyIDE", undefined, "Other"]) {
        assert.equal(supportedVersion(version, other), client === other, version);
        assert.equal(!!prepareNativeRequest({ ...data, version, codebuddy_client: other }), client === other, version);
      }
    }
  }
  for (const client of ["CLI", "CodeBuddyIDE"]) {
    for (const version of ["2.185.1", "2.185.00", "2.185.0-dev", "2.188.0", "2.190.1", "2.191.2", "3.0.0",
      "5.0.99", "5.1.0", "5.1.01", "5.1.1.47342906", "6.0.0", "5.2.0-rc.1", "5.2.0.123",
      "5.02.0", "2.191.03", "2.191.6+build",
      "5.2.9007199254740992", "2.99999999999999999.0", null, 5]) {
      assert.equal(prepareNativeRequest({ ...data, version, codebuddy_client: client }), null);
    }
    for (const version of ["2.188.1", "2.188.99", "2.189.0", "2.189.12"]) {
      assert.ok(prepareNativeRequest({ ...data, version, codebuddy_client: client }));
    }
  }
});

test("native origin allows only the exact hook loopback service URL", () => {
  assert.equal(nativeOrigin("http://localhost:4444/internal/hooks/services/invoke"), "http://127.0.0.1:4444");
  for (const value of ["https://127.0.0.1:4444/internal/hooks/services/invoke", "http://example.com:4444/internal/hooks/services/invoke",
    "http://127.0.0.1:4444/api", "http://user@127.0.0.1:4444/internal/hooks/services/invoke",
    "http://127.0.0.1:4444/internal/hooks/services/invoke?token=1"]) assert.equal(nativeOrigin(value), null);
});

test("native transcript selects only an uncompleted exact session/turn call", t => {
  const payload = transcript(t, [call()]);
  assert.deepEqual(readNativeInteraction(payload), { toolName: "AskUserQuestion", toolUseId: "call1", toolInput: input, plan: null });
  fs.appendFileSync(payload.transcript_path, JSON.stringify({ type: "function_call_result", sessionId: sid, callId: "call1" }) + "\n");
  assert.equal(readNativeInteraction(payload), null);
  assert.equal(readNativeInteraction({ ...payload, session_id: "other" }), null);
});

test("a Windows transcript with no path device ID still requires the original file and canonical path", t => {
  const payload = transcript(t, [call()]);
  const replacement = transcript(t, [call({ callId: "different" })]);
  const fsApi = { ...fs, lstatSync(file, options) {
    const stat = fs.lstatSync(file, options);
    stat.dev = 0n;
    return stat;
  } };
  const read = (overrides = {}, platform = "win32") =>
    readNativeInteraction(payload, { ...fsApi, ...overrides }, { platform });
  assert.equal(read()?.toolUseId, "call1");
  assert.equal(read({}, "linux"), null, "the zero-device exception is Windows-only");
  assert.equal(read({ openSync: (_, flags) => fs.openSync(replacement.transcript_path, flags) }), null);
  let snapshots = 0;
  assert.equal(read({ lstatSync(file, options) {
    const stat = fsApi.lstatSync(file, options);
    if (++snapshots === 2) stat.isSymbolicLink = () => true;
    return stat;
  } }), null, "a link inserted after open is not the original leaf");
  let checks = 0;
  assert.equal(read({ realpathSync: () => ++checks === 1 ? payload.transcript_path : replacement.transcript_path }), null);
  assert.equal(checks, 2);
});

test("another turn, duplicate pending calls, malformed tails and symlinks keep the native UI", t => {
  const payload = transcript(t, [call(), call({ callId: "call2" })]);
  assert.equal(readNativeInteraction(payload), null);
  fs.writeFileSync(payload.transcript_path, JSON.stringify(call({ providerData: { conversationRequestId: "b".repeat(32) } })) + "\n");
  assert.equal(readNativeInteraction(payload), null);
  fs.appendFileSync(payload.transcript_path, "{\"type\":");
  assert.equal(readNativeInteraction(payload), undefined, "possibly still being written");
  const original = payload.transcript_path + ".original";
  fs.renameSync(payload.transcript_path, original);
  fs.symlinkSync(original, payload.transcript_path);
  assert.equal(readNativeInteraction(payload), null);
});

test("question cancellation never becomes CodeBuddy's native skip/approve", () => {
  const interaction = { toolName: "AskUserQuestion", toolInput: input };
  assert.equal(validateNativeDecision(interaction, { behavior: "deny" }), null);
  assert.equal(validateNativeDecision(interaction, { behavior: "allow", answers: {} }), null);
  assert.equal(validateNativeDecision(interaction, { behavior: "allow", answers: { "Language?": "中文", wrong: "value" } }), null);
  assert.deepEqual({ ...validateNativeDecision(interaction, { behavior: "allow", answers: { "Language?": "中文" } }).answers }, { "Language?": ["中文"] });
});

test("npm lifecycle detection cannot match Node eval, options or later prompt text", () => {
  for (const command of ["node /x/@tencent-ai/codebuddy-code/dist/codebuddy.js", "node /opt/bin/codebuddy",
    'node -r "/test/preload.js" "/x/@tencent-ai/codebuddy-code/dist/codebuddy.js"']) assert.equal(isCodebuddyAgentCommandLine(command), true, command);
  for (const command of ["node -e codebuddy", "node /unrelated.js /x/codebuddy", "node --title codebuddy /unrelated.js",
    "node --eval=codebuddy", "node /x/codebuddy-hook.js"]) assert.equal(isCodebuddyAgentCommandLine(command), false, command);
});

function nativeServer() {
  const calls = [];
  return { calls, requestFn: async (_origin, pathname, options = {}) => {
    calls.push({ pathname, ...options });
    if (pathname.endsWith("connect")) return { status: 200, text: JSON.stringify({ connectionId: "connection", sessionToken: "token" }) };
    if (options.method === "DELETE") return { status: 204, text: "" };
    if (pathname === "/api/v1/sessions/live") return { status: 200, text: JSON.stringify({ data: { sessionId: sid } }) };
    if (pathname.endsWith("/reply")) return { status: 200, text: JSON.stringify({ data: { delivered: true } }) };
    const result = options.body.method === "initialize" ? { protocolVersion: 1 }
      : options.body.method === "session/steer" ? { steered: true, ownerRequestId: turn } : { resolved: true, queued: false };
    return { status: 200, text: "data: " + JSON.stringify({ id: options.body.id, result }) + "\n\n" };
  } };
}

test("answers use a short-lived non-writer ACP connection and exact tool ID", async () => {
  const server = nativeServer();
  const interaction = { toolName: "AskUserQuestion", toolUseId: "call1", toolInput: input };
  assert.equal(await resolveNativeInteraction("http://127.0.0.1:4444", { session_id: sid }, interaction,
    { behavior: "allow", answers: { "Language?": "中文" } }, { ...server, readInteraction: () => interaction }), true);
  assert.deepEqual(server.calls.filter(c => c.body?.method).map(c => c.body.method), ["initialize", "_codebuddy.ai/resolveInterruption"]);
  const resolved = server.calls.find(c => c.body?.method === "_codebuddy.ai/resolveInterruption");
  assert.deepEqual(resolved.body.params, { sessionId: sid, toolCallId: "call1", decision: "allow", answers: { "Language?": "中文" } });
  assert.equal(server.calls.at(-1).method, "DELETE");
  assert.equal(rpcResult({ status: 200, text: '{"id":2,"result":{"resolved":true}}' }, 1), null);
});

test("plan feedback replies to the rejected live conversation and never retries", async () => {
  const server = nativeServer();
  const interaction = { toolName: "ExitPlanMode", toolUseId: "plan1", toolInput: {} };
  assert.equal(await resolveNativeInteraction("http://127.0.0.1:4444", { session_id: sid, generation_id: turn }, interaction,
    { behavior: "deny", message: "Add verification" }, { ...server, readInteraction: () => interaction,
      readRecords: () => [{ type: "message", role: "user", sessionId: sid,
        providerData: { conversationRequestId: turn } }, { type: "function_call_result", callId: "plan1", sessionId: sid,
        status: "incomplete", providerData: { conversationRequestId: turn, skipRun: true } }] }), true);
  assert.deepEqual(server.calls.filter(c => c.body?.method).map(c => c.body.method), ["initialize", "_codebuddy.ai/resolveInterruption"]);
  assert.equal(server.calls.filter(c => c.pathname.endsWith("/reply")).length, 1);
  assert.deepEqual(server.calls.find(c => c.pathname.endsWith("/reply")).body, { text: "Add verification" });
  const staleServer = nativeServer();
  let reads = 0;
  assert.equal(await resolveNativeInteraction("http://127.0.0.1:4444", { session_id: sid }, interaction,
    { behavior: "allow" }, { ...staleServer, readInteraction: () => ++reads === 1 ? interaction : null }), false);
  assert.equal(staleServer.calls.some(c => c.body?.method === "_codebuddy.ai/resolveInterruption"), false);
});

for (const outcome of ["live-advance", "authorization-advance", "read-failure", "empty-records",
  "missing-generation", "authorization-denied", "other-session", "stable"]) {
  test(`CLI feedback ${outcome} revalidates its transcript after asynchronous authorization`, async t => {
    const user = { id: "owner-message", type: "message", role: "user", sessionId: sid, content: "Original plan",
      providerData: { conversationRequestId: turn } };
    const rejected = { type: "function_call_result", callId: "plan1", sessionId: sid,
      status: "incomplete", providerData: { conversationRequestId: turn, skipRun: true } };
    const payload = transcript(t, [user, rejected]);
    const calls = [];
    let changed = false;
    const advance = () => {
      if (outcome === "read-failure") fs.appendFileSync(payload.transcript_path, "{incomplete");
      else if (outcome === "empty-records") fs.writeFileSync(payload.transcript_path, "");
      else if (outcome === "missing-generation") fs.appendFileSync(payload.transcript_path, JSON.stringify({
        ...user, id: "unknown-generation", providerData: {} }) + "\n");
      else fs.appendFileSync(payload.transcript_path, JSON.stringify({ ...user, id: "next-message",
        sessionId: outcome === "other-session" ? "029f9c87-23a9-7d03-a7ac-c11e3270c3b8" : sid,
        providerData: { conversationRequestId: "b".repeat(32) } }) + "\n");
      changed = true;
    };
    const server = http.createServer((req, res) => {
      calls.push(req.url);
      if (req.url === "/api/v1/sessions/live") {
        if (outcome === "live-advance") advance();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: { sessionId: sid } }));
      } else if (req.url === "/fixture/authorize") {
        if (!["live-advance", "authorization-denied", "stable"].includes(outcome)) advance();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ authorized: outcome !== "authorization-denied" }));
      } else {
        res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ data: { delivered: true } }));
      }
    });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
    const origin = "http://127.0.0.1:" + server.address().port;
    const delivered = await deliverPlanFeedback(origin, payload, { toolUseId: "plan1" }, "Refine this plan", {
      authorize: async () => { const response = await request(origin, "/fixture/authorize", { method: "POST" });
        return JSON.parse(response.text).authorized; },
    });
    const accepted = ["other-session", "stable"].includes(outcome);
    t.diagnostic(`CLI feedback ${outcome}: changed=${changed}, replies=${calls.filter(value => value.endsWith('/reply')).length}, delivered=${delivered}`);
    assert.equal(delivered, accepted);
    assert.equal(calls.filter(value => value.endsWith("/reply")).length, accepted ? 1 : 0);
    if (!["authorization-denied", "stable"].includes(outcome)) assert.equal(changed, true);
  });
}

test("a CLI with writerOccupied=false still reaches Clawd and confirms native delivery", async t => {
  const payload = { ...transcript(t, [call()]), hook_event_name: "Notification", notification_type: "permission_prompt", version: "2.189.0", client: "CLI" };
  const interaction = readNativeInteraction(payload);
  const native = nativeServer();
  const clawdCalls = [];
  const requestFn = async (origin, pathname, options) => {
    if (pathname === "/api/v1/sessions/live") return { status: 200, text: JSON.stringify({ data: { sessionId: sid, writerOccupied: false } }) };
    if (pathname === ROUTE) {
      clawdCalls.push(options.body);
      if (options.body.interaction_check) return { status: 200, headers: { "x-clawd-server": "clawd-on-desk" },
        text: JSON.stringify({ authorized: true }) };
      return options.body.interaction_result ? { status: 204, text: "" }
        : { status: 200, headers: { "x-clawd-server": "clawd-on-desk" }, text: JSON.stringify({ confirmation_token: "c".repeat(64),
          decision: { behavior: "allow", answers: { "Language?": "中文" } } }) };
    }
    return native.requestFn(origin, pathname, options);
  };
  assert.equal(await bridgeNativeInteraction(payload, {}, { port: 4445, proxyUrl: "http://127.0.0.1:4444/internal/hooks/services/invoke", requestFn }), true);
  assert.equal(clawdCalls[0].interaction_protocol, PROTOCOL);
  assert.equal(clawdCalls[1].interaction_check, true);
  assert.equal(clawdCalls[2].interaction_result, "accepted");
  assert.equal(clawdCalls[0].tool_use_id, interaction.toolUseId);
});

for (const [name, damage, expected] of [
  ["mid-append for a few polls keeps the card", { midWrite: poll => poll <= 4 }, { delivered: true }],
  ["mid-append polls separated by a good read keep the card", { midWrite: poll => poll !== 3 && poll <= 6 }, { delivered: true }],
  ["mid-append on every poll withdraws the card", { midWrite: () => true }, { delivered: false, results: [] }],
  ["mid-append after the choice reports unknown", { afterChoice: undefined }, { delivered: false, results: ["unknown"] }],
  ["an answer given elsewhere after the choice is reported as such", { afterChoice: null }, { delivered: false, results: ["resolved-elsewhere"] }],
]) {
  test("CLI: " + name, async t => {
    const payload = { ...transcript(t, [call()]), hook_event_name: "Notification", notification_type: "permission_prompt", version: "2.189.0", client: "CLI" };
    const interaction = readNativeInteraction(payload);
    const native = nativeServer();
    const results = [];
    let polls = 0, waiting = false, chosen = false, aborted = false;
    const requestFn = async (origin, pathname, options) => {
      if (pathname === "/api/v1/sessions/live") return { status: 200, text: JSON.stringify({ data: { sessionId: sid } }) };
      if (pathname !== ROUTE) return native.requestFn(origin, pathname, options);
      const headers = { "x-clawd-server": "clawd-on-desk" };
      if (options.body.interaction_check) return { status: 200, headers, text: JSON.stringify({ authorized: true }) };
      if (options.body.interaction_result) { results.push(options.body.interaction_result); return { status: 204, text: "" }; }
      waiting = true;
      for (let index = 0; index < 100 && polls < 8 && !options.signal.aborted; index++) await new Promise(resolve => setTimeout(resolve, 5));
      waiting = false; aborted = options.signal.aborted;
      if (aborted) throw new Error("cancelled");
      chosen = true;
      return { status: 200, headers, text: JSON.stringify({ confirmation_token: "c".repeat(64),
        decision: { behavior: "allow", answers: { "Language?": "中文" } } }) };
    };
    const readInteraction = () => {
      if (waiting && damage.midWrite?.(++polls)) return undefined;
      return chosen && "afterChoice" in damage ? damage.afterChoice : interaction;
    };
    assert.equal(await bridgeNativeInteraction(payload, {}, { port: 4445, pollMs: 5, readInteraction, requestFn,
      proxyUrl: "http://127.0.0.1:4444/internal/hooks/services/invoke" }), expected.delivered);
    assert.equal(aborted, expected.results?.length === 0);
    assert.deepEqual(results, expected.results || ["accepted"]);
  });
}

test("a plan too long for the card still voids the decision when its text changes", t => {
  const planCall = text => call({ name: "ExitPlanMode", arguments: "{}",
    providerData: { conversationRequestId: turn, toolResult: { content: text } } });
  const read = text => readNativeInteraction(transcript(t, [planCall(text)]));
  for (const size of [64 * 1024, 64 * 1024 + 1]) {
    const shown = read("a".repeat(size));
    assert.equal(shown.plan === null, size > 64 * 1024);
    assert.equal(sameNativeInteraction(shown, read("a".repeat(size))), true);
    assert.equal(sameNativeInteraction(shown, read("b".repeat(size))), false);
  }
});

test("revocation during ACP initialization prevents a native mutation and releases the connection", async () => {
  const server = nativeServer();
  const interaction = { toolName: "AskUserQuestion", toolUseId: "call1", toolInput: input };
  const result = await resolveNativeInteraction("http://127.0.0.1:4444", { session_id: sid }, interaction,
    { behavior: "allow", answers: { "Language?": ["中文"] } }, { ...server, readInteraction: () => interaction,
      authorize: async () => false });
  assert.equal(result, false);
  assert.equal(server.calls.some(call => call.body?.method === "_codebuddy.ai/resolveInterruption"), false);
  assert.equal(server.calls.at(-1).method, "DELETE");
});

test("an unknown ACP initialization protocol cannot receive a decision", async () => {
  const server = nativeServer();
  const interaction = { toolName: "AskUserQuestion", toolUseId: "call1", toolInput: input };
  const requestFn = async (...args) => {
    const response = await server.requestFn(...args);
    if (args[2]?.body?.method === "initialize") response.text = JSON.stringify({ id: args[2].body.id, result: { protocolVersion: 2 } });
    return response;
  };
  assert.equal(await resolveNativeInteraction("http://127.0.0.1:4444", { session_id: sid }, interaction,
    { behavior: "allow", answers: { "Language?": ["中文"] } }, { requestFn, readInteraction: () => interaction }), false);
  assert.equal(server.calls.some(call => call.body?.method === "_codebuddy.ai/resolveInterruption"), false);
  assert.equal(server.calls.at(-1).method, "DELETE");
});

test("question receipts require exact question/answer pairs and a completed result", () => {
  const interaction = { toolName: "AskUserQuestion", toolInput: { questions: [
    { question: "First?", options: [{ label: "A", description: "First" }] },
    { question: "Second?", options: [{ label: "B", description: "Second" }] },
  ] } };
  const decision = { behavior: "allow", answers: { "First?": ["A"], "Second?": ["B"] } };
  const result = text => ({ status: "completed", output: { type: "text", text } });
  assert.equal(matchesNativeQuestionReceipt(interaction, decision, result(" · First? → A\n · Second? → B")), true);
  for (const text of ["A and B", " · First? → B\n · Second? → A", " · First? → A, wrong\n · Second? → B"]) {
    assert.equal(matchesNativeQuestionReceipt(interaction, decision, result(text)), false);
  }
  assert.equal(matchesNativeQuestionReceipt(interaction, decision,
    { ...result(" · First? → A\n · Second? → B"), status: "incomplete" }), false);
});

test("a transcript caught mid-append is read again, a broken one is not trusted", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-codebuddy-append-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, sid + ".jsonl"), payload = { session_id: sid, generation_id: turn, transcript_path: file };
  const line = JSON.stringify({ type: "function_call", sessionId: sid });
  let reads = 0;
  const appendingFs = completeAfter => ({ ...fs, readSync(fd, buffer, ...rest) {
    const count = fs.readSync(fd, buffer, ...rest);
    if (++reads === completeAfter) fs.writeFileSync(file, line + "\n" + line + "\n");
    return count;
  } });
  fs.writeFileSync(file, line + "\n" + line.slice(0, 10));
  assert.equal(readTranscript(payload, appendingFs(1)).length, 2);
  assert.equal(reads, 2);
  reads = 0;
  fs.writeFileSync(file, line + "\n" + line.slice(0, 10));
  assert.equal(readTranscript(payload, appendingFs(0)), undefined, "still being written is not the same as no call");
  assert.equal(reads, 3, "a permanently broken file costs a bounded number of reads");
  let opens = 0;
  assert.equal(readTranscript(payload, { ...fs, openSync() { opens++; throw new Error("refused"); } }), null);
  assert.equal(opens, 1, "a refused file is not tried again");
});
