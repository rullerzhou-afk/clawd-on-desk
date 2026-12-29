"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");

const initServer = require("../src/server");

const {
  buildToolInputFingerprint,
  bindClaudeDecisionToolUseId,
  findPendingPermissionForStateEvent,
} = require("../src/server-permission-utils");
const { classifyPermissionInteraction } = require("../src/permission-automation-policy");
const { makeSessionKey } = require("../src/session-key");

const localSessionKey = (rawSessionId) => makeSessionKey({
  profileId: "local",
  rawSessionId,
});

function makeFakeHttp() {
  let capturedHandler = null;
  function createHttpServer(handler) {
    capturedHandler = handler;
    const server = new EventEmitter();
    server.listen = function (port) { this.boundPort = port; this.emit("listening"); };
    server.address = function () { return { port: this.boundPort }; };
    server.close = function () {};
    return server;
  }
  return { createHttpServer, getHandler: () => capturedHandler };
}

function makeReq(method, url, body) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = {
    host: "127.0.0.1:23333",
    "content-type": "application/json",
  };
  req.rawHeaders = [
    "Host", "127.0.0.1:23333",
    "Content-Type", "application/json",
  ];
  setImmediate(() => {
    if (body != null) req.emit("data", Buffer.from(body));
    req.emit("end");
  });
  return req;
}

function callHandler(handler, req) {
  return new Promise((resolve) => {
    const res = {
      statusCode: null,
      headers: {},
      body: "",
      writeHead(code, headers) {
        this.statusCode = code;
        if (headers) this.headers = headers;
      },
      end(data) {
        if (data) this.body += String(data);
        resolve(this);
      },
    };
    handler(req, res);
  });
}

function makeCtx(overrides = {}) {
  const resolved = [];
  const ctx = {
    createHttpServer: null,
    setImmediate: () => {},
    getPortCandidates: () => [23333],
    writeRuntimeConfig: () => true,
    clearRuntimeConfig: () => true,
    readRuntimePort: () => null,
    syncClawdHooksImpl: () => {},
    syncGeminiHooksImpl: () => {},
    syncCursorHooksImpl: () => {},
    syncCodeBuddyHooksImpl: () => {},
    syncKiroHooksImpl: () => {},
    syncQwenHooksImpl: () => {},
    syncOpencodePluginImpl: () => {},
    STATE_SVGS: {
      working: "x.svg",
      error: "x.svg",
      attention: "x.svg",
    },
    pendingPermissions: [],
    isAgentEnabled: () => true,
    isAgentPermissionsEnabled: () => true,
    setState: () => {},
    updateSession: () => {},
    resolvePermissionEntry: (perm, behavior, message, options) => {
      resolved.push({ perm, behavior, message, options });
    },
    permLog: () => {},
    updateLog: () => {},
    ...overrides,
  };
  ctx.pendingPermissions = (ctx.pendingPermissions || []).map((entry) => {
    const agentId = entry.agentId || (entry.isQwenCode ? "qwen-code" : "claude-code");
    return {
      ...entry,
      agentId,
      subagentId: entry.subagentId || null,
      interaction: entry.interaction || classifyPermissionInteraction({
        agentId,
        toolName: entry.toolName,
      }),
    };
  });
  return { ctx, resolved };
}

function startServer(overrides) {
  const http = makeFakeHttp();
  const { ctx, resolved } = makeCtx(overrides);
  ctx.createHttpServer = http.createHttpServer;
  const api = initServer(ctx);
  api.startHttpServer();
  return {
    handler: http.getHandler(),
    pendingPermissions: ctx.pendingPermissions,
    resolved,
  };
}

describe("findPendingPermissionForStateEvent", () => {
  it("matches concurrent requests by tool_use_id", () => {
    const pending = [
      { id: "a", sessionId: "sid", toolUseId: "toolu_a", toolName: "Read", res: {} },
      { id: "b", sessionId: "sid", toolUseId: "toolu_b", toolName: "Read", res: {} },
    ];
    const match = findPendingPermissionForStateEvent(pending, {
      sessionId: "sid",
      toolUseId: "toolu_b",
    });
    assert.strictEqual(match.id, "b");
  });

  it("falls back to tool fingerprint when tool_use_id is missing", () => {
    const fingerprintA = buildToolInputFingerprint({ file_path: "src/a.js" });
    const fingerprintB = buildToolInputFingerprint({ file_path: "src/b.js" });
    const pending = [
      { id: "a", sessionId: "sid", toolName: "Read", toolInputFingerprint: fingerprintA, res: {} },
      { id: "b", sessionId: "sid", toolName: "Read", toolInputFingerprint: fingerprintB, res: {} },
    ];
    const match = findPendingPermissionForStateEvent(pending, {
      sessionId: "sid",
      toolName: "Read",
      toolInputFingerprint: fingerprintB,
    });
    assert.strictEqual(match.id, "b");
  });

  it("falls back to fingerprint when the event has tool_use_id but the pending request does not", () => {
    const fingerprint = buildToolInputFingerprint({ command: "printenv COMPUTERNAME" });
    const pending = [
      { id: "only", sessionId: "sid", toolName: "Bash", toolInputFingerprint: fingerprint, res: {} },
    ];
    const match = findPendingPermissionForStateEvent(pending, {
      sessionId: "sid",
      toolName: "Bash",
      toolUseId: "toolu_terminal",
      toolInputFingerprint: fingerprint,
    });
    assert.strictEqual(match.id, "only");
  });

  it("uses the single pending request fallback for Stop cleanup", () => {
    const pending = [
      { id: "only", sessionId: "sid", toolName: "Bash", res: {} },
    ];
    const match = findPendingPermissionForStateEvent(pending, {
      sessionId: "sid",
      allowSingletonFallback: true,
    });
    assert.strictEqual(match.id, "only");
  });

  it("refuses ambiguous Stop cleanup when multiple requests are pending", () => {
    const pending = [
      { id: "a", sessionId: "sid", toolName: "Bash", res: {} },
      { id: "b", sessionId: "sid", toolName: "Bash", res: {} },
    ];
    const match = findPendingPermissionForStateEvent(pending, {
      sessionId: "sid",
      allowSingletonFallback: true,
    });
    assert.strictEqual(match, null);
  });

  it("does not use singleton fallback for unrelated PostToolUse events", () => {
    const pending = [
      { id: "only", sessionId: "sid", toolName: "Bash", res: {} },
    ];
    const match = findPendingPermissionForStateEvent(pending, {
      sessionId: "sid",
      toolName: "Read",
    });
    assert.strictEqual(match, null);
  });

  it("does not match by tool name alone when only one pending request exists", () => {
    const pending = [
      { id: "only", sessionId: "sid", toolUseId: "toolu_pending", toolName: "Bash", res: {} },
    ];
    const match = findPendingPermissionForStateEvent(pending, {
      sessionId: "sid",
      toolName: "Bash",
    });
    assert.strictEqual(match, null);
  });

  it("does not fall back to fingerprint when tool_use_id mismatches", () => {
    const fingerprint = buildToolInputFingerprint({ command: "stat -c '%n %y' src/server.js" });
    const pending = [
      {
        id: "only",
        sessionId: "sid",
        toolUseId: "toolu_pending",
        toolName: "Bash",
        toolInputFingerprint: fingerprint,
        res: {},
      },
    ];
    const match = findPendingPermissionForStateEvent(pending, {
      sessionId: "sid",
      toolName: "Bash",
      toolUseId: "toolu_other",
      toolInputFingerprint: fingerprint,
    });
    assert.strictEqual(match, null);
  });
});

describe("bindClaudeDecisionToolUseId", () => {
  const source = { sessionId: "sid", subagentId: null, toolInputFingerprint: "same" };

  it("does not bind ordinary tool approvals even with a matching fingerprint", () => {
    const tool = { ...source, toolName: "Bash" };
    const { ctx } = makeCtx({ pendingPermissions: [{ ...tool, res: {} }] });
    const boundIds = new Set();
    bindClaudeDecisionToolUseId(ctx.pendingPermissions, boundIds, { ...tool, toolUseId: "bash" });
    assert.strictEqual(ctx.pendingPermissions[0].toolUseId, undefined);
    assert.strictEqual(boundIds.size, 0);
  });

  it("does not assign the same ID twice when PreToolUse repeats", () => {
    const plan = { ...source, toolName: "ExitPlanMode" };
    const { ctx } = makeCtx({ pendingPermissions: [
      { ...plan, toolUseId: "first", res: {} }, { ...plan, res: {} },
    ] });
    const boundIds = new Set();
    bindClaudeDecisionToolUseId(ctx.pendingPermissions, boundIds, { ...plan, toolUseId: "first" });
    assert.deepStrictEqual(ctx.pendingPermissions.map(perm => perm.toolUseId), ["first", undefined]);
    assert.strictEqual(boundIds.size, 0);
  });

  it("remembers only the last 256 IDs bound to decisions", () => {
    const plan = { ...source, toolName: "ExitPlanMode" };
    const { ctx } = makeCtx({ pendingPermissions: [{ ...plan, res: {} }] });
    const boundIds = new Set(Array.from({ length: 256 }, (_, i) => `tool-${i}`));
    bindClaudeDecisionToolUseId(ctx.pendingPermissions, boundIds, { ...plan, toolUseId: "new" });
    assert.strictEqual(boundIds.size, 256);
    assert.ok(!boundIds.has("tool-0"));
    assert.ok(boundIds.has("new"));
  });
});

describe("/state permission cleanup", () => {
  it("remembers bound Claude IDs across requests even in another session", async () => {
    const sessions = ["first", "second"];
    const { handler, pendingPermissions } = startServer({
      pendingPermissions: sessions.map(id => ({
        sessionId: localSessionKey(id), res: {}, toolName: "ExitPlanMode", toolInputFingerprint: "same",
      })),
    });
    for (const id of sessions) {
      const res = await callHandler(handler, makeReq("POST", "/state", JSON.stringify({
        agent_id: "claude-code", session_id: id, state: "working", event: "PreToolUse",
        tool_name: "ExitPlanMode", tool_input_fingerprint: "same", tool_use_id: "a",
      })));
      assert.strictEqual(res.statusCode, 200);
    }
    assert.deepStrictEqual(pendingPermissions.map(perm => perm.toolUseId), ["a", undefined]);
  });

  it("keeps lifecycle state but skips every permission side effect without an explicit session identity", async () => {
    const fallbackSessionId = localSessionKey("claude-code:default");
    for (const rawSessionId of [
      undefined,
      "",
      "default",
      "claude-code:default",
      "bad\nidentity",
      "x".repeat(513),
      42,
      ["sid"],
      { id: "sid" },
    ]) {
      for (const event of ["Stop", "SessionEnd"]) {
        const pendingPermissions = [{
          id: `${String(rawSessionId)}-${event}`,
          sessionId: fallbackSessionId,
          agentId: "claude-code",
          toolName: "Bash",
          res: {},
        }];
        const updates = [];
        const debugLogs = [];
        const { handler, resolved } = startServer({
          pendingPermissions,
          updateSession: (...args) => updates.push(args),
          debugLog: (message) => debugLogs.push(message),
        });
        const payload = {
          agent_id: "claude-code",
          state: "attention",
          event,
        };
        if (rawSessionId !== undefined) payload.session_id = rawSessionId;

        const res = await callHandler(handler, makeReq("POST", "/state", JSON.stringify(payload)));

        assert.strictEqual(res.statusCode, 200, JSON.stringify({ rawSessionId, event }));
        assert.deepStrictEqual(resolved, [], JSON.stringify({ rawSessionId, event }));
        assert.strictEqual(updates.length, 1, "state update must retain the bounded per-agent default bucket");
        assert.strictEqual(updates[0][0], fallbackSessionId);
        assert.strictEqual(updates[0][3].rawSessionId, "default");
        assert.deepStrictEqual(debugLogs, [
          "state-permission-cleanup-skipped reason=missing-or-invalid-session-id",
        ]);
      }
    }
  });

  it("keeps missing/default lifecycle state isolated between built-in agents", async () => {
    const updates = [];
    const { handler } = startServer({ updateSession: (...args) => updates.push(args) });

    for (const payload of [
      { agent_id: "kimi-cli", session_id: "kimi-cli:default", state: "working", event: "PreToolUse" },
      { agent_id: "kiro-cli", session_id: "default", state: "working", event: "PreToolUse" },
      { agent_id: "kimi-cli", session_id: "kimi-cli:default", state: "attention", event: "SessionEnd" },
    ]) {
      const res = await callHandler(handler, makeReq("POST", "/state", JSON.stringify(payload)));
      assert.strictEqual(res.statusCode, 200);
    }

    assert.deepStrictEqual(updates.map((args) => args[0]), [
      localSessionKey("kimi-cli:default"),
      localSessionKey("kiro-cli:default"),
      localSessionKey("kimi-cli:default"),
    ]);
    assert.deepStrictEqual(updates.map((args) => args[3].rawSessionId), ["default", "default", "default"]);
  });

  it("retains explicit-session Stop compatibility within the exact source scope", async () => {
    const pendingPermissions = [{
      id: "explicit-stop",
      sessionId: localSessionKey("sid-explicit"),
      agentId: "claude-code",
      toolName: "Bash",
      res: {},
    }];
    const { handler, resolved } = startServer({ pendingPermissions });

    const res = await callHandler(handler, makeReq("POST", "/state", JSON.stringify({
      agent_id: "claude-code",
      state: "attention",
      session_id: "sid-explicit",
      event: "Stop",
    })));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(resolved.map((entry) => entry.perm.id), ["explicit-stop"]);
    assert.deepStrictEqual(resolved.map((entry) => entry.behavior), ["deny"]);
  });

  it("resolves only the matching concurrent permission entry", async () => {
    const pendingPermissions = [
      {
        id: "a",
        sessionId: localSessionKey("sid"),
        toolUseId: "toolu_a",
        toolName: "Read",
        toolInputFingerprint: buildToolInputFingerprint({ file_path: "src/a.js" }),
        res: {},
      },
      {
        id: "b",
        sessionId: localSessionKey("sid"),
        toolUseId: "toolu_b",
        toolName: "Read",
        toolInputFingerprint: buildToolInputFingerprint({ file_path: "src/b.js" }),
        res: {},
      },
    ];
    const { handler, resolved } = startServer({ pendingPermissions });

    const res = await callHandler(handler, makeReq("POST", "/state", JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "PostToolUse",
      tool_name: "Read",
      tool_use_id: "toolu_b",
      tool_input_fingerprint: buildToolInputFingerprint({ file_path: "src/b.js" }),
    })));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(resolved.map((entry) => entry.perm.id), ["b"]);
    assert.deepStrictEqual(resolved.map((entry) => entry.message), ["User answered in terminal"]);
    assert.deepStrictEqual(resolved[0].options.disposition, {
      reason: "handed_to_terminal",
      decided: true,
    });
  });

  it("clears matching Qwen pending entries as no-decision instead of deny", async () => {
    const pendingPermissions = [
      {
        id: "qwen",
        sessionId: localSessionKey("qwen-code:sid"),
        toolUseId: "toolu_qwen",
        toolName: "Bash",
        toolInputFingerprint: buildToolInputFingerprint({ command: "npm test" }),
        isQwenCode: true,
        res: {},
      },
    ];
    const { handler, resolved } = startServer({ pendingPermissions });

    const res = await callHandler(handler, makeReq("POST", "/state", JSON.stringify({
      agent_id: "qwen-code",
      state: "working",
      session_id: "qwen-code:sid",
      event: "PostToolUse",
      tool_name: "Bash",
      tool_use_id: "toolu_qwen",
      tool_input_fingerprint: buildToolInputFingerprint({ command: "npm test" }),
    })));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(resolved.map((entry) => entry.perm.id), ["qwen"]);
    assert.deepStrictEqual(resolved.map((entry) => entry.behavior), ["no-decision"]);
    assert.deepStrictEqual(resolved.map((entry) => entry.message), ["User answered in terminal"]);
    assert.deepStrictEqual(resolved[0].options.disposition, {
      reason: "handed_to_terminal",
      decided: true,
    });
  });

  it("clears matching ZCode pending entries as no-decision instead of deny", async () => {
    const pendingPermissions = [
      {
        id: "zcode",
        agentId: "zcode",
        sessionId: localSessionKey("zcode:sid"),
        toolUseId: "toolu_zcode",
        toolName: "Bash",
        toolInputFingerprint: buildToolInputFingerprint({ command: "npm test" }),
        isZcode: true,
        res: {},
      },
    ];
    const { handler, resolved } = startServer({ pendingPermissions });

    const res = await callHandler(handler, makeReq("POST", "/state", JSON.stringify({
      agent_id: "zcode",
      state: "working",
      session_id: "zcode:sid",
      event: "PostToolUse",
      tool_name: "Bash",
      tool_use_id: "toolu_zcode",
      tool_input_fingerprint: buildToolInputFingerprint({ command: "npm test" }),
    })));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(resolved.map((entry) => entry.perm.id), ["zcode"]);
    // ZCode answers "{}" for no-decision and falls back to its native
    // permission UI — a sweep deny would reach ZCode as a real decision.
    assert.deepStrictEqual(resolved.map((entry) => entry.behavior), ["no-decision"]);
    assert.deepStrictEqual(resolved.map((entry) => entry.message), ["User answered in terminal"]);
  });

  it("sweeps a stale ZCode decision entry as no-decision, never a forged deny", async () => {
    // Defense in depth: the route's capability gate keeps decision-type
    // interactions out of the pending stack, but if one ever lands here the
    // sweep must still not fabricate a deny for a native-fallback adapter.
    const pendingPermissions = [
      {
        id: "zcode-ask",
        agentId: "zcode",
        sessionId: localSessionKey("zcode:sid"),
        toolName: "AskUserQuestion",
        interaction: classifyPermissionInteraction({ agentId: "zcode", toolName: "AskUserQuestion" }),
        isZcode: true,
        res: {},
      },
    ];
    const { handler, resolved } = startServer({ pendingPermissions });

    // A Stop with no matching tool is the singleton-fallback trigger for the
    // stale-decision sweep.
    const res = await callHandler(handler, makeReq("POST", "/state", JSON.stringify({
      agent_id: "zcode",
      state: "attention",
      session_id: "zcode:sid",
      event: "Stop",
    })));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(resolved.map((entry) => entry.perm.id), ["zcode-ask"]);
    assert.deepStrictEqual(resolved.map((entry) => entry.behavior), ["no-decision"]);
  });

  it("sweeps a stale Qwen decision entry as no-decision, never a forged deny", async () => {
    const pendingPermissions = [
      {
        id: "qwen-ask",
        agentId: "qwen-code",
        sessionId: localSessionKey("qwen-code:sid"),
        toolName: "AskUserQuestion",
        interaction: classifyPermissionInteraction({ agentId: "qwen-code", toolName: "AskUserQuestion" }),
        isQwenCode: true,
        res: {},
      },
    ];
    const { handler, resolved } = startServer({ pendingPermissions });

    const res = await callHandler(handler, makeReq("POST", "/state", JSON.stringify({
      agent_id: "qwen-code",
      state: "attention",
      session_id: "qwen-code:sid",
      event: "Stop",
    })));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(resolved.map((entry) => entry.perm.id), ["qwen-ask"]);
    assert.deepStrictEqual(resolved.map((entry) => entry.behavior), ["no-decision"]);
  });

  it("keeps the ZCode question sweep on unrelated PostToolUse as no-decision", async () => {
    const { handler, resolved } = startServer({
      pendingPermissions: [{
        agentId: "zcode", sessionId: localSessionKey("zcode:sid"), isZcode: true,
        toolName: "AskUserQuestion", toolUseId: "ask", isElicitation: true, res: {},
      }],
    });
    const res = await callHandler(handler, makeReq("POST", "/state", JSON.stringify({
      agent_id: "zcode", session_id: "zcode:sid", state: "working",
      event: "PostToolUse", tool_name: "Bash", tool_use_id: "other",
    })));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(resolved.map(({ behavior }) => behavior), ["no-decision"]);
  });

  it("keeps concurrent pending requests untouched when Stop is ambiguous", async () => {
    const pendingPermissions = [
      { id: "a", sessionId: localSessionKey("sid"), toolName: "Bash", res: {} },
      { id: "b", sessionId: localSessionKey("sid"), toolName: "Bash", res: {} },
    ];
    const { handler, resolved } = startServer({ pendingPermissions });

    const res = await callHandler(handler, makeReq("POST", "/state", JSON.stringify({
      state: "attention",
      session_id: "sid",
      event: "Stop",
    })));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(resolved, []);
  });

  it("marks authoritative session-end cleanup as agent-gone without a decision", async () => {
    const pendingPermissions = [
      {
        id: "ended",
        sessionId: localSessionKey("sid"),
        toolName: "AskUserQuestion",
        res: {},
      },
    ];
    const { handler, resolved } = startServer({ pendingPermissions });

    const res = await callHandler(handler, makeReq("POST", "/state", JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "SessionEnd",
    })));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(resolved.map((entry) => entry.perm.id), ["ended"]);
    assert.deepStrictEqual(resolved[0].options.disposition, {
      reason: "agent_gone",
      decided: false,
    });
  });

  it("does not clear a single pending Bash request when another tool finishes", async () => {
    const pendingPermissions = [
      { id: "bash", sessionId: localSessionKey("sid"), toolName: "Bash", res: {} },
    ];
    const { handler, resolved } = startServer({ pendingPermissions });

    const res = await callHandler(handler, makeReq("POST", "/state", JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "PostToolUse",
      tool_name: "Read",
    })));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(resolved, []);
  });

  it("does not clear a pending Bash request when another Bash finishes", async () => {
    const pendingPermissions = [
      {
        id: "pending-bash",
        sessionId: localSessionKey("sid"),
        toolUseId: "toolu_pending",
        toolName: "Bash",
        toolInputFingerprint: buildToolInputFingerprint({ command: "stat -c '%n %y' src/server.js" }),
        res: {},
      },
    ];
    const { handler, resolved } = startServer({ pendingPermissions });

    const res = await callHandler(handler, makeReq("POST", "/state", JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "PostToolUse",
      tool_name: "Bash",
      tool_use_id: "toolu_other",
      tool_input_fingerprint: buildToolInputFingerprint({ command: "tail -100 permission-debug.log" }),
    })));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(resolved, []);
  });

  it("does not clear a pending Bash request when another Bash fails", async () => {
    const pendingPermissions = [
      {
        id: "pending-bash",
        sessionId: localSessionKey("sid"),
        toolUseId: "toolu_pending",
        toolName: "Bash",
        toolInputFingerprint: buildToolInputFingerprint({ command: "stat -c '%n %y' src/server.js" }),
        res: {},
      },
    ];
    const { handler, resolved } = startServer({ pendingPermissions });

    const res = await callHandler(handler, makeReq("POST", "/state", JSON.stringify({
      state: "error",
      session_id: "sid",
      event: "PostToolUseFailure",
      tool_name: "Bash",
      tool_use_id: "toolu_other",
      tool_input_fingerprint: buildToolInputFingerprint({ command: "find /tmp -name '*clawd*'" }),
    })));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(resolved, []);
  });

  for (const toolName of ["ExitPlanMode", "AskUserQuestion"]) {
    it(`keeps Claude ${toolName} pending on unrelated or conflicting tool results`, async () => {
      const { handler, resolved } = startServer({
        pendingPermissions: [{
          sessionId: localSessionKey("sid"), toolName, toolUseId: "current", res: {},
        }],
      });
      for (const event of ["PostToolUse", "PostToolUseFailure"]) {
        for (const tool_name of ["Bash", toolName]) {
          const res = await callHandler(handler, makeReq("POST", "/state", JSON.stringify({
            state: "working", session_id: "sid", event, tool_name, tool_use_id: "earlier",
          })));
          assert.strictEqual(res.statusCode, 200);
          assert.deepStrictEqual(resolved, [], `${event} for ${tool_name}`);
        }
      }
    });
  }

  it("keeps an ID-less Claude plan pending when a different tool fails", async () => {
    const { handler, resolved } = startServer({
      pendingPermissions: [{ sessionId: localSessionKey("sid"), toolName: "ExitPlanMode", res: {} }],
    });
    const res = await callHandler(handler, makeReq("POST", "/state", JSON.stringify({
      agent_id: "claude-code", session_id: "sid", state: "error",
      event: "PostToolUseFailure", tool_name: "Bash", tool_use_id: "earlier",
    })));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(resolved, []);
  });

  it("keeps an ID-less Claude question pending until its terminal answer changes the input", async () => {
    const questions = [{ question: "Pick one" }];
    const pendingPermissions = [
      {
        id: "elicit",
        sessionId: localSessionKey("sid"),
        toolName: "AskUserQuestion",
        toolInputFingerprint: buildToolInputFingerprint({ questions }),
        isElicitation: true,
        res: {},
      },
    ];
    const { handler, resolved } = startServer({ pendingPermissions });

    const late = await callHandler(handler, makeReq("POST", "/state", JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "PostToolUse",
      tool_name: "Bash",
      tool_use_id: "earlier",
      tool_input_fingerprint: buildToolInputFingerprint({ command: "echo hi" }),
    })));
    assert.strictEqual(late.statusCode, 200);
    assert.deepStrictEqual(resolved, []);

    const res = await callHandler(handler, makeReq("POST", "/state", JSON.stringify({
      state: "working", session_id: "sid", event: "PostToolUse",
      tool_name: "AskUserQuestion", tool_use_id: "question",
      tool_input_fingerprint: buildToolInputFingerprint({ questions, answers: { "Pick one": "A" } }),
    })));
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(resolved.map((e) => e.perm.id), ["elicit"]);
    assert.deepStrictEqual(resolved.map((e) => e.message), ["User answered in terminal"]);
  });

  it("does not sweep non-elicitation bubbles from other sessions", async () => {
    const pendingPermissions = [
      {
        id: "elicit",
        sessionId: localSessionKey("other-sid"),
        toolName: "AskUserQuestion",
        toolUseId: "toolu_elicit",
        isElicitation: true,
        res: {},
      },
      {
        id: "bash-perm",
        sessionId: localSessionKey("sid"),
        toolUseId: "toolu_bash_perm",
        toolName: "Bash",
        res: {},
      },
    ];
    const { handler, resolved } = startServer({ pendingPermissions });

    const res = await callHandler(handler, makeReq("POST", "/state", JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "PostToolUse",
      tool_name: "Read",
      tool_use_id: "toolu_read",
    })));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(resolved, []);
  });

  it("clears a terminal-answered pending Bash request when the pending entry lacks tool_use_id", async () => {
    const command = "printenv COMPUTERNAME";
    const pendingPermissions = [
      {
        id: "pending-bash",
        sessionId: localSessionKey("sid"),
        toolName: "Bash",
        toolInputFingerprint: buildToolInputFingerprint({ command }),
        res: {},
      },
    ];
    const { handler, resolved } = startServer({ pendingPermissions });

    const res = await callHandler(handler, makeReq("POST", "/state", JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "PostToolUse",
      tool_name: "Bash",
      tool_use_id: "toolu_terminal",
      tool_input_fingerprint: buildToolInputFingerprint({ command }),
    })));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(resolved.map((entry) => entry.perm.id), ["pending-bash"]);
    assert.deepStrictEqual(resolved.map((entry) => entry.message), ["User answered in terminal"]);
  });
});
