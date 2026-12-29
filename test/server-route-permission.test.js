"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const initPermission = require("../src/permission");
const { handleStatePost } = require("../src/server-route-state");
const { buildStateBody } = require("../hooks/clawd-hook");
const os = require("node:os");
const path = require("node:path");

const {
  CLAWD_SERVER_HEADER,
  CLAWD_SERVER_ID,
  CLAWD_HOOK_PID_HEADER,
  CLAWD_PROCESS_INSTANCE_HEADER,
} = require("../hooks/server-config");
const { PREVIEW_MAX } = require("../src/server-permission-utils");
const {
  MAX_PERMISSION_BODY_BYTES,
  handlePermissionPost,
  shouldBypassCCBubble,
  shouldBypassCCSubagentBubble,
  shouldBypassCodexBubble,
  shouldBypassCopilotBubble,
  shouldBypassFamilyBubble,
} = require("../src/server-route-permission");
const {
  INTERACTION_INTENT,
  classifyPermissionInteraction,
  isValidInteraction,
} = require("../src/permission-automation-policy");
const { makeSessionKey } = require("../src/session-key");
const { codexProfileIdentity, normalizeCodexProfileConfig } = require("../src/codex-profiles");

function localSessionKey(rawSessionId) {
  return makeSessionKey({ profileId: "local", rawSessionId });
}

function interaction(agentId, toolName) {
  return classifyPermissionInteraction({ agentId, toolName });
}

function makeReq(body, headers = {}) {
  const req = new EventEmitter();
  req.headers = headers;
  setImmediate(() => {
    if (body != null) req.emit("data", Buffer.from(body));
    req.emit("end");
  });
  return req;
}

function makeRes() {
  const res = new EventEmitter();
  res.statusCode = null;
  res.headers = {};
  res.body = "";
  res.headersSent = false;
  res.writableFinished = false;
  res.destroyed = false;
  res.writeHead = function writeHead(code, headers) {
    this.statusCode = code;
    this.headersSent = true;
    if (headers) this.headers = headers;
  };
  res.end = function end(data) {
    if (data) this.body += String(data);
    this.writableFinished = true;
  };
  res.destroy = function destroy() {
    this.destroyed = true;
    this.emit("close");
  };
  return res;
}

function makeCtx(overrides = {}) {
  const calls = {
    logs: [],
    updateSession: [],
    showPermissionBubble: [],
    sendPermissionResponse: [],
    replyOpencodeFamilyPermission: [],
    dismissOpencodeFamilyPermissionResolvedExternally: [],
    resolved: [],
    maybeStartRemoteApproval: [],
    addPendingPermission: [],
    removePendingPermission: [],
  };
  const ctx = {
    doNotDisturb: false,
    hideBubbles: false,
    pendingPermissions: [],
    sessions: new Map(),
    PASSTHROUGH_TOOLS: new Set(),
    permLog: (message) => calls.logs.push(message),
    isAgentEnabled: () => true,
    isAgentPermissionsEnabled: () => true,
    isCodexPermissionInterceptEnabled: () => true,
    isAgentSubagentPermissionsEnabled: () => true,
    updateSession: (...args) => calls.updateSession.push(args),
    showPermissionBubble: (entry) => calls.showPermissionBubble.push(entry),
    sendPermissionResponse: (res, behavior, message) => {
      calls.sendPermissionResponse.push({ behavior, message });
      res.writeHead(200);
      res.end(behavior);
    },
    replyOpencodeFamilyPermission: (payload) => calls.replyOpencodeFamilyPermission.push(payload),
    dismissOpencodeFamilyPermissionResolvedExternally: (payload) => {
      calls.dismissOpencodeFamilyPermissionResolvedExternally.push(payload);
      return 0;
    },
    resolvePermissionEntry: (entry, behavior, message, options) => calls.resolved.push({ entry, behavior, message, options }),
    maybeStartRemoteApproval: (entry) => calls.maybeStartRemoteApproval.push(entry),
    addPendingPermission(entry) {
      calls.addPendingPermission.push(entry);
      this.pendingPermissions.push(entry);
      return entry;
    },
    removePendingPermission(entry, reason) {
      calls.removePendingPermission.push({ entry, reason });
      const idx = this.pendingPermissions.indexOf(entry);
      if (idx === -1) return false;
      this.pendingPermissions.splice(idx, 1);
      return true;
    },
    ...overrides,
  };
  ctx.calls = calls;
  return ctx;
}

function callPermissionPost(body, overrides = {}) {
  return new Promise((resolve) => {
    const res = makeRes();
    const ctx = makeCtx(overrides.ctx);
    const recorder = [];
    if (typeof overrides.onContext === "function") overrides.onContext(ctx);
    handlePermissionPost(makeReq(body, overrides.headers), res, {
      ctx,
      createRequestHookRecorder: (identity, data, route) => {
        recorder.push({ identity, data, route });
        return {
          accepted: () => recorder.push({ outcome: "accepted" }),
          droppedByDisabled: () => recorder.push({ outcome: "disabled" }),
          droppedByDnd: () => recorder.push({ outcome: "dnd" }),
          droppedInvalidAgent: () => recorder.push({ outcome: "invalid-agent" }),
          droppedUnsupported: () => recorder.push({ outcome: "unsupported" }),
        };
      },
      ...overrides.options,
    });
    setImmediate(() => {
      setImmediate(() => {
        res.ctx = ctx;
        res.recorder = recorder;
        resolve(res);
      });
    });
  });
}

function callPermissionPostThroughAutomation(body, mode, options = {}) {
  return new Promise((resolve) => {
    const res = makeRes();
    const ctx = makeCtx({
      focusTerminalForSession() {},
      getSettingsSnapshot: () => ({}),
      getPermissionAutomationMode: () => mode,
      getBubblePolicy: () => ({ enabled: true, autoCloseMs: 0 }),
      getPetWindowBounds: () => null,
      getNearestWorkArea: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
      getHitRectScreen: () => null,
      getHudReservedOffset: () => 0,
      guardAlwaysOnTop() {},
      reapplyMacVisibility() {},
      repositionUpdateBubble() {},
      subscribeShortcuts: () => () => {},
      reportShortcutFailure() {},
      clearShortcutFailure() {},
      maybeStartRemoteApproval: () => false,
      win: null,
      bubbleFollowPet: false,
      petHidden: false,
    });
    const permission = initPermission(ctx);
    Object.assign(ctx, {
      pendingPermissions: permission.pendingPermissions,
      PASSTHROUGH_TOOLS: permission.PASSTHROUGH_TOOLS,
      addPendingPermission: permission.addPendingPermission,
      removePendingPermission: permission.removePendingPermission,
      showPermissionBubble: options.showPermissionBubble || permission.showPermissionBubble,
      resolvePermissionEntry: permission.resolvePermissionEntry,
      sendPermissionResponse: permission.sendPermissionResponse,
      syncPermissionShortcuts: permission.syncPermissionShortcuts,
    });
    const recorder = [];
    handlePermissionPost(makeReq(body), res, {
      ctx,
      createRequestHookRecorder: (identity, data, route) => {
        recorder.push({ identity, data, route });
        return {
          accepted: () => recorder.push({ outcome: "accepted" }),
          droppedByDisabled: () => recorder.push({ outcome: "disabled" }),
          droppedByDnd: () => recorder.push({ outcome: "dnd" }),
          droppedInvalidAgent: () => recorder.push({ outcome: "invalid-agent" }),
          droppedUnsupported: () => recorder.push({ outcome: "unsupported" }),
        };
      },
    });
    setImmediate(() => {
      setImmediate(() => {
        res.ctx = ctx;
        res.permission = permission;
        res.recorder = recorder;
        resolve(res);
      });
    });
  });
}

async function waitForRoute(predicate, message, timeout = 5000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("Claude pending decisions and asynchronous state hooks", () => {
  const source = { agent_id: "claude-code", session_id: "pending-decision" };

  function makePostHook(ctx) {
    const options = {
      ctx: { ...ctx, STATE_SVGS: { working: "working.svg", thinking: "thinking.svg", error: "error.svg" } },
      createRequestHookRecorder: () => ({ acceptedUnlessDnd() {} }),
      shouldDropForDnd: () => false,
      codexOfficialTurns: new Map(),
      boundClaudeToolUseIds: new Set(),
    };
    return async (event, fields, expectedStatus = 200) => {
      const body = buildStateBody(event, { ...source, prompt_id: "turn", ...fields }, () => ({}));
      const res = makeRes();
      await new Promise((resolve) => {
        res.end = resolve;
        handleStatePost(makeReq(JSON.stringify(body)), res, options);
      });
      assert.strictEqual(res.statusCode, expectedStatus);
    };
  }

  it("keeps ExitPlanMode pending when an earlier Write result arrives", async () => {
    const res = await callPermissionPostThroughAutomation(JSON.stringify({
      ...source, tool_name: "ExitPlanMode", tool_input: { plan: "Example" }, tool_use_id: "plan",
    }), "off", { showPermissionBubble() {} });
    const [entry] = res.permission.pendingPermissions;
    assert.strictEqual(entry.toolUseId, "plan");

    const post = makePostHook(res.ctx);
    await post("PostToolUse", { tool_name: "Write", tool_use_id: "earlier" });
    assert.strictEqual(res.body, "");
    assert.strictEqual(res.writableFinished, false);
    assert.strictEqual(res.destroyed, false);
    assert.strictEqual(res.permission.pendingPermissions[0], entry);

    await post("PostToolUse", { tool_name: "ExitPlanMode", tool_use_id: "plan" });
    assert.strictEqual(res.permission.pendingPermissions.length, 0);
    assert.strictEqual(JSON.parse(res.body).hookSpecificOutput.decision.message, "User answered in terminal");
  });

  it("closes an ID-less plan without a decision on its batch and protects the next plan", async t => {
    const plan = { tool_name: "ExitPlanMode", tool_input: { plan: "First", planFilePath: "/plan.md" } };
    const res = await callPermissionPostThroughAutomation(JSON.stringify({ ...source, ...plan }),
      "off", { showPermissionBubble() {} });
    const { ctx } = res;
    const resolve = t.mock.method(ctx, "resolvePermissionEntry");
    const post = makePostHook(ctx);
    const pending = res.permission.pendingPermissions;
    const write = { tool_name: "Write", tool_use_id: "writeH" };
    const batch = { tool_calls: [write, { tool_use_id: "planH" }] };
    assert.strictEqual(pending[0].toolUseId, null);
    await post("PreToolUse", write);
    await post("PreToolUse", { ...plan, tool_use_id: "planH" });
    await post("PostToolUse", write);
    assert.strictEqual(pending[0].toolUseId, "planH");
    assert.strictEqual(res.destroyed, false);

    await post("PostToolBatch", batch);
    assert.strictEqual(resolve.mock.callCount(), 1);
    assert.deepStrictEqual(resolve.mock.calls[0].arguments.slice(1), [
      "no-decision", "User answered in terminal", { disposition: { reason: "handed_to_terminal", decided: true } },
    ]);
    assert.strictEqual(pending.length, 0);
    assert.strictEqual(res.destroyed, true);
    assert.strictEqual(res.headersSent, false);
    assert.strictEqual(res.body, "");

    const revised = { ...plan, tool_input: { ...plan.tool_input, plan: "Revised" } };
    const next = await callPermissionPost(JSON.stringify({ ...source, ...revised }), { ctx });
    await post("PreToolUse", { ...revised, tool_use_id: "planI" });
    await post("PostToolBatch", batch, 204);
    await post("PostToolUse", { ...plan, tool_use_id: "planH" });
    assert.strictEqual(pending.length, 1);
    assert.strictEqual(pending[0].res, next);
    assert.strictEqual(pending[0].toolUseId, "planI");
    assert.strictEqual(next.destroyed, false);
    assert.strictEqual(next.writableFinished, false);
  });

  for (const [closedBy, lateEvent] of [
    ["batch", "PostToolUse"], ["bubble", "PostToolUse"],
    ["batch", "PostToolUseFailure"], ["batch", "PreToolUse"],
  ]) {
    it(`protects the next question from a late ${lateEvent} after the first closes via ${closedBy}`, async () => {
      const ask = { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Continue?" }] } };
      const body = JSON.stringify({ ...source, ...ask });
      const first = await callPermissionPostThroughAutomation(body, "off", { showPermissionBubble() {} });
      const { ctx } = first;
      const post = makePostHook(ctx);
      const pending = ctx.pendingPermissions;
      const a = { ...ask, tool_use_id: "a" };
      await post("PreToolUse", a);
      assert.strictEqual(pending[0].toolUseId, "a");
      const answered = { ...ask.tool_input, answers: { "Continue?": "Yes" } };
      if (closedBy === "bubble") {
        pending[0].resolvedUpdatedInput = answered;
        ctx.resolvePermissionEntry(pending[0], "allow");
        assert.strictEqual(JSON.parse(first.body).hookSpecificOutput.decision.behavior, "allow");
      } else {
        await post("PostToolBatch", { tool_calls: [a] });
      }
      assert.strictEqual(pending.length, 0);

      const next = await callPermissionPost(body, { ctx });
      await post(lateEvent, closedBy === "bubble" ? { ...a, tool_input: answered } : a);
      assert.strictEqual(ctx.calls.updateSession.at(-1)[2], lateEvent);
      assert.strictEqual(pending.length, 1);
      assert.strictEqual(pending[0].res, next);
      assert.strictEqual(pending[0].toolUseId, null);
      assert.strictEqual(next.destroyed, false);
      assert.strictEqual(next.writableFinished, false);
      assert.strictEqual(next.headersSent, false);
      assert.strictEqual(next.body, "");

      const b = { ...ask, tool_use_id: "b" };
      await post("PreToolUse", b);
      assert.strictEqual(pending[0].toolUseId, "b");
      await post("PostToolUse", b);
      assert.strictEqual(pending.length, 0);
      assert.strictEqual(next.writableFinished, true);
    });
  }
});

describe("Claude ExitPlanMode updatedInput compatibility", () => {
  it("keeps the exact request input separate from the truncated display copy", async () => {
    const rawInput = {
      plan: `Start of plan ${"x".repeat(700)} end-of-plan`,
      planFilePath: "C:\\Users\\Ruller\\.claude\\plans\\exact.md",
      metadata: { source: "permission-hook", untouched: true },
      steps: ["first", "second"],
    };
    const res = await callPermissionPostThroughAutomation(JSON.stringify({
      agent_id: "claude-code",
      session_id: "claude:exact-plan-input",
      tool_name: "ExitPlanMode",
      tool_input: rawInput,
    }), "off", { showPermissionBubble() {} });

    assert.strictEqual(res.permission.pendingPermissions.length, 1);
    const entry = res.permission.pendingPermissions[0];
    assert.notStrictEqual(entry.toolInput.plan, rawInput.plan, "display copy should remain truncated");
    assert.deepStrictEqual(entry.planReviewWireInput, rawInput, "wire input must remain unmodified");

    res.permission.resolvePermissionEntry(entry, "allow");

    assert.strictEqual(res.body, JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "allow",
          updatedInput: rawInput,
        },
      },
    }));
  });

  it("drops the connection instead of allowing when the request omitted tool_input", async () => {
    const res = await callPermissionPostThroughAutomation(JSON.stringify({
      agent_id: "claude-code",
      session_id: "claude:missing-plan-input",
      tool_name: "ExitPlanMode",
    }), "off", { showPermissionBubble() {} });

    assert.strictEqual(res.permission.pendingPermissions.length, 1);
    const entry = res.permission.pendingPermissions[0];
    assert.strictEqual(entry.planReviewWireInput, null);

    res.permission.resolvePermissionEntry(entry, "allow");

    assert.strictEqual(res.body, "", "fallback must not write a decision payload");
    assert.strictEqual(res.writableFinished, false, "fallback must not end with a false allow");
    assert.strictEqual(res.destroyed, true, "connection drop returns control to Claude's native prompt");
    assert.deepStrictEqual(res.permission.pendingPermissions, []);
  });
});

describe("server-route-permission helpers", () => {
  it("preserves bubble bypass decisions for CC, Codex, and opencode", () => {
    assert.strictEqual(shouldBypassCCBubble({ hideBubbles: true }, interaction("claude-code", "Bash"), "claude-code"), true);
    assert.strictEqual(shouldBypassCCBubble({ hideBubbles: true }, interaction("claude-code", "ExitPlanMode"), "claude-code"), false);
    assert.strictEqual(shouldBypassCCBubble({ hideBubbles: true }, interaction("claude-code", "AskUserQuestion"), "claude-code"), false);
    assert.strictEqual(shouldBypassCodexBubble({ hideBubbles: true }), true);
    assert.strictEqual(shouldBypassCodexBubble({
      isAgentPermissionsEnabled: (agentId) => agentId !== "codex",
    }), true);
    assert.strictEqual(shouldBypassFamilyBubble({
      isAgentPermissionsEnabled: (agentId) => agentId !== "opencode",
    }, "opencode"), true);
    assert.strictEqual(shouldBypassCopilotBubble({ hideBubbles: true }), true);
    assert.strictEqual(shouldBypassCopilotBubble({
      isAgentPermissionsEnabled: (agentId) => agentId !== "copilot-cli",
    }), true);
    assert.strictEqual(shouldBypassCopilotBubble({
      isAgentPermissionsEnabled: () => true,
    isCodexPermissionInterceptEnabled: () => true,
    }), false);
  });

  it("bypasses CC subagent bubbles only for subagent-origin requests with the sub-gate off", () => {
    const gateOff = { isAgentSubagentPermissionsEnabled: () => false };
    const gateOn = { isAgentSubagentPermissionsEnabled: () => true };
    const subagent = { source: "subagent", subagentId: "uuid-1", subagentType: "Explore" };
    const mainThread = { source: "explicit" };

    assert.strictEqual(shouldBypassCCSubagentBubble(gateOff, interaction("claude-code", "Bash"), "claude-code", subagent), true);
    assert.strictEqual(shouldBypassCCSubagentBubble(gateOn, interaction("claude-code", "Bash"), "claude-code", subagent), false);
    assert.strictEqual(shouldBypassCCSubagentBubble(gateOff, interaction("claude-code", "Bash"), "claude-code", mainThread), false);
    // UX flows stay exempt, mirroring shouldBypassCCBubble.
    assert.strictEqual(shouldBypassCCSubagentBubble(gateOff, interaction("claude-code", "ExitPlanMode"), "claude-code", subagent), false);
    assert.strictEqual(shouldBypassCCSubagentBubble(gateOff, interaction("claude-code", "AskUserQuestion"), "claude-code", subagent), false);
    // Missing gate reader (older ctx) keeps current behavior: bubble.
    assert.strictEqual(shouldBypassCCSubagentBubble({}, interaction("claude-code", "Bash"), "claude-code", subagent), false);
  });

});

describe("server-route-permission POST", () => {
  it("rechecks each branch-specific gate after an external review", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-review-gates-"));
    const cases = [
      {
        label: "qwen",
        agentId: "qwen-code",
        body: {
          agent_id: "qwen-code", session_id: "qwen-code:review-gate",
          tool_name: "Bash", tool_input: { command: "echo qwen" },
        },
        disabled: (ctx, marker) => {
          ctx.isAgentPermissionsEnabled = (agentId) => !fs.existsSync(marker) || agentId !== "qwen-code";
        },
        done: (res) => res.statusCode === 204,
      },
      {
        label: "opencode-v2",
        agentId: "opencode",
        body: {
          agent_id: "opencode", hook_source: "opencode-plugin-v2",
          session_id: "opencode:review-v2", request_id: "review-v2",
          tool_name: "bash", tool_input: { command: "echo v2" },
        },
        disabled: (ctx, marker) => {
          ctx.isAgentPermissionsEnabled = (agentId) => !fs.existsSync(marker) || agentId !== "opencode";
        },
        done: (res) => res.statusCode === 204,
      },
      {
        label: "opencode-v1",
        agentId: "opencode",
        body: {
          agent_id: "opencode", hook_source: "opencode-plugin",
          session_id: "opencode:review-v1", request_id: "review-v1",
          tool_name: "bash", tool_input: { command: "echo v1" },
          bridge_url: "http://127.0.0.1:43210", bridge_token: "review-v1-token",
        },
        disabled: (ctx, marker) => {
          ctx.isAgentPermissionsEnabled = (agentId) => !fs.existsSync(marker) || agentId !== "opencode";
        },
        done: (res) => res.ctx.pendingPermissions.length === 0
          && res.ctx.calls.showPermissionBubble.length === 0
          && res.ctx.calls.logs.some((line) => line.includes("family-bubbles-disabled")),
      },
      {
        label: "copilot",
        agentId: "copilot-cli",
        body: {
          agent_id: "copilot-cli", hook_source: "copilot-hook",
          session_id: "copilot:review-gate", tool_name: "edit",
          tool_input: { filePath: "a.txt" },
        },
        disabled: (ctx, marker) => {
          ctx.isAgentPermissionsEnabled = (agentId) => !fs.existsSync(marker) || agentId !== "copilot-cli";
        },
        done: (res) => res.statusCode === 204,
      },
      {
        label: "hermes",
        agentId: "hermes",
        body: {
          agent_id: "hermes", session_id: "hermes:review-gate",
          tool_name: "execute_bash", tool_input: { command: "echo hermes" },
        },
        disabled: (ctx, marker) => {
          ctx.isAgentPermissionsEnabled = (agentId) => !fs.existsSync(marker) || agentId !== "hermes";
        },
        done: (res) => res.statusCode === 204,
      },
      {
        label: "claude-subagent",
        agentId: "claude-code",
        body: {
          agent_id: "0199f2c5-1bb8-7892-9e3b-1d6f4a1c2b3d", agent_type: "code-reviewer",
          session_id: "claude:review-subagent", tool_name: "Bash",
          tool_input: { command: "echo subagent" },
        },
        disabled: (ctx, marker) => {
          ctx.isAgentSubagentPermissionsEnabled = () => !fs.existsSync(marker);
        },
        done: (res) => res.destroyed === true,
      },
    ];

    try {
      for (const testCase of cases) {
        const marker = path.join(tempRoot, `${testCase.label}.started`);
        const doneMarker = path.join(tempRoot, `${testCase.label}.done`);
        const command = [
          process.execPath,
          "-e",
          `require("fs").writeFileSync(${JSON.stringify(marker)}, "started");setTimeout(() => { require("fs").writeFileSync(${JSON.stringify(doneMarker)}, "done"); process.exit(0); }, 180);`,
        ];
        const ctxOverrides = {
          getPermissionAutomationMode: () => "auto-tools",
          getPermissionReviewConfig: () => ({ command, timeoutMs: 5000 }),
        };
        testCase.disabled(ctxOverrides, marker);
        const res = await callPermissionPost(JSON.stringify(testCase.body), {
          ctx: ctxOverrides,
        });
        await waitForRoute(() => fs.existsSync(marker), `${testCase.label} review did not start`);
        await waitForRoute(() => fs.existsSync(doneMarker), `${testCase.label} review did not finish`);
        await waitForRoute(() => testCase.done(res), `${testCase.label} did not return native fallback`);
        assert.strictEqual(res.ctx.pendingPermissions.length, 0, testCase.label);
        assert.strictEqual(res.ctx.calls.showPermissionBubble.length, 0, testCase.label);
        assert.deepStrictEqual(
          res.recorder.map((entry) => entry.outcome).filter(Boolean),
          testCase.expectedOutcome || ["accepted"],
          testCase.label
        );
      }
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("records DND exactly once when it changes during an external review", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-review-dnd-"));
    const startedMarker = path.join(tempRoot, "started");
    const doneMarker = path.join(tempRoot, "done");
    const command = [
      process.execPath,
      "-e",
      `require("fs").writeFileSync(${JSON.stringify(startedMarker)}, "started");setTimeout(() => { require("fs").writeFileSync(${JSON.stringify(doneMarker)}, "done"); process.exit(0); }, 180);`,
    ];
    try {
      const res = await callPermissionPost(JSON.stringify({
        agent_id: "qwen-code",
        session_id: "qwen-code:review-dnd",
        tool_name: "Bash",
        tool_input: { command: "echo qwen" },
      }), {
        ctx: {
          getPermissionAutomationMode: () => "auto-tools",
        },
        onContext: (ctx) => {
          ctx.getPermissionReviewConfig = () => {
            setTimeout(() => { ctx.doNotDisturb = true; }, 10);
            return { command, timeoutMs: 5000 };
          };
        },
      });

      await waitForRoute(() => fs.existsSync(startedMarker), "DND review did not start");
      await waitForRoute(() => fs.existsSync(doneMarker), "DND review did not finish");
      await waitForRoute(() => res.recorder.some((entry) => entry.outcome), "DND review did not record an outcome");
      assert.strictEqual(res.statusCode, 204);
      assert.deepStrictEqual(res.recorder.map((entry) => entry.outcome).filter(Boolean), ["dnd"]);
      assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("stamps a valid tool-approval interaction on every entry-producing adapter", async () => {
    const cases = [
      { agentId: "claude-code", body: {} },
      { agentId: "codebuddy", body: {} },
      { agentId: "codex", body: {} },
      { agentId: "qwen-code", body: {} },
      { agentId: "copilot-cli", body: {} },
      { agentId: "hermes", body: {} },
      {
        agentId: "opencode",
        body: {
          request_id: "req-stamp",
          bridge_url: "http://127.0.0.1:9",
          bridge_token: "stamp-token",
        },
      },
    ];

    for (const { agentId, body } of cases) {
      const res = await callPermissionPost(JSON.stringify({
        agent_id: agentId,
        session_id: `${agentId}:stamp`,
        tool_name: "Bash",
        tool_input: { command: "npm test" },
        ...body,
      }));
      assert.strictEqual(res.ctx.pendingPermissions.length, 1, agentId);
      const entry = res.ctx.pendingPermissions[0];
      assert.strictEqual(isValidInteraction(entry.interaction), true, agentId);
      assert.strictEqual(entry.interaction.intent, INTERACTION_INTENT.TOOL_APPROVAL, agentId);
      assert.strictEqual(entry.sessionAutomationIdentity.eligible, false, agentId);
      assert.strictEqual(Object.isFrozen(entry.sessionAutomationIdentity), true, agentId);
      assert.deepStrictEqual(
        res.ctx.calls.updateSession.at(-1)[3].sessionAutomationIdentity,
        entry.sessionAutomationIdentity,
        `${agentId} permission identity must reach the main-owned session path`
      );
    }
  });

  it("keeps a bounded compact preview and a complete local detail across permission adapters", async () => {
    const marker = "__CLAWD_PERMISSION_DETAIL_END__";
    const command = `${"printf x; ".repeat(260)}${marker}`;
    const cases = [
      { agentId: "claude-code", body: {} },
      { agentId: "codebuddy", body: {} },
      { agentId: "codex", body: { tool_input_description: "Run a generated command" } },
      { agentId: "qwen-code", body: {} },
      { agentId: "zcode", body: {} },
      { agentId: "copilot-cli", body: {} },
      { agentId: "hermes", body: {} },
      {
        agentId: "opencode",
        body: {
          request_id: "req-detail",
          bridge_url: "http://127.0.0.1:9",
          bridge_token: "detail-token",
        },
      },
    ];

    for (const { agentId, body } of cases) {
      const res = await callPermissionPost(JSON.stringify({
        agent_id: agentId,
        session_id: `${agentId}:detail`,
        tool_name: "Bash",
        tool_input: { command },
        ...body,
      }));
      assert.strictEqual(res.ctx.pendingPermissions.length, 1, agentId);
      const entry = res.ctx.pendingPermissions[0];
      assert.strictEqual(entry.detailText.endsWith(marker), true, agentId);
      assert.strictEqual(entry.detailTruncated, false, agentId);
      assert.strictEqual(JSON.stringify(entry.toolInput).includes(marker), false, agentId);
    }
  });

  it("keeps long Ask text for the expanded view without changing the wire answer keys", async () => {
    const marker = "__CLAWD_ASK_DETAIL_END__";
    const question = [
      "Compare the tradeoffs carefully.",
      "",
      "1. Keep the compact window.",
      "2. Open a scrollable detail view.",
      "",
      `${"Include every relevant constraint. ".repeat(20)}${marker}`,
    ].join("\n");
    const optionDescription = [
      "Open the detail view.",
      "",
      "- Preserve paragraphs.",
      "- Preserve list structure.",
    ].join("\n");
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "claude-code",
      session_id: "claude-code:ask-detail",
      tool_name: "AskUserQuestion",
      tool_input: {
        questions: [{
          question,
          header: "Approach",
          multiSelect: false,
          options: [
            { label: "Option A", description: "Keep the compact window." },
            { label: "Option B", description: optionDescription },
          ],
        }],
      },
    }));

    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    const entry = res.ctx.pendingPermissions[0];
    assert.strictEqual(entry.toolInput.questions[0].question.includes(marker), false);
    assert.strictEqual(entry.elicitationDetailInput.questions[0].question, question);
    assert.strictEqual(entry.elicitationDetailInput.questions[0].options[1].description, optionDescription);
    assert.strictEqual(entry.elicitationWireInput.questions[0].question, question);
  });

  it("uses the raw permission session id and ignores sender eligibility claims", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "claude-code",
      session_id: "default",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      sessionAutomationEligible: true,
    }));

    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    assert.deepStrictEqual(
      res.ctx.pendingPermissions[0].sessionAutomationIdentity,
      { eligible: false, reason: "placeholder-session-id" }
    );
    assert.deepStrictEqual(
      res.ctx.calls.updateSession[0][3].sessionAutomationIdentity,
      { eligible: false, reason: "placeholder-session-id" }
    );
  });

  it("runs ordinary CodeBuddy tools, including Hermes-only clarify names, through auto-tools end to end", async () => {
    for (const [toolName, toolInput] of [
      ["Bash", { command: "npm test" }],
      ["clarify", { topic: "release notes" }],
      ["clarifyTool", { topic: "release notes" }],
    ]) {
      const res = await callPermissionPostThroughAutomation(JSON.stringify({
        agent_id: "codebuddy",
        session_id: `codebuddy:auto-tools:${toolName}`,
        tool_name: toolName,
        tool_input: toolInput,
      }), "auto-tools");

      assert.strictEqual(res.statusCode, 200, toolName);
      assert.strictEqual(res.permission.pendingPermissions.length, 0, toolName);
      assert.strictEqual(res.destroyed, false, toolName);
      assert.strictEqual(
        JSON.parse(res.body).hookSpecificOutput.decision.behavior,
        "allow",
        toolName
      );
      assert.deepStrictEqual(
        res.recorder.map((item) => item.outcome).filter(Boolean),
        ["accepted"],
        toolName
      );
    }
  });

  it("runs an unreviewed non-empty Claude tool through unattended compatibility without weakening auto-tools", async () => {
    const body = JSON.stringify({
      agent_id: "claude-code",
      session_id: "claude:new-tool",
      tool_name: "FutureBuiltinTool",
      tool_input: { action: "run" },
    });
    const unattended = await callPermissionPostThroughAutomation(body, "unattended");
    assert.strictEqual(unattended.statusCode, 200);
    assert.strictEqual(
      JSON.parse(unattended.body).hookSpecificOutput.decision.behavior,
      "allow"
    );
    assert.strictEqual(unattended.permission.pendingPermissions.length, 0);

    const autoTools = await callPermissionPostThroughAutomation(body, "auto-tools", {
      // Exercise the successful DEFER lifecycle without constructing an
      // Electron BrowserWindow in the pure Node route test.
      showPermissionBubble() {},
    });
    assert.strictEqual(autoTools.statusCode, null);
    assert.strictEqual(autoTools.body, "");
    assert.strictEqual(autoTools.writableFinished, false);
    assert.strictEqual(autoTools.destroyed, false);
    assert.strictEqual(autoTools.permission.pendingPermissions.length, 1);
  });

  it("normalizes unattended Claude question aliases before generating the wire response", async () => {
    for (const toolName of ["askuserquestion", "AskUserQuestionTool"]) {
      const res = await callPermissionPostThroughAutomation(JSON.stringify({
        agent_id: "claude-code",
        session_id: `claude:${toolName}`,
        tool_name: toolName,
        tool_input: {
          questions: [{
            question: "Which approach?",
            options: [{ label: "A" }, { label: "B" }],
          }],
        },
      }), "unattended");

      assert.strictEqual(res.statusCode, 200, toolName);
      assert.strictEqual(res.destroyed, false, toolName);
      assert.strictEqual(res.permission.pendingPermissions.length, 0, toolName);
      const decision = JSON.parse(res.body).hookSpecificOutput.decision;
      assert.strictEqual(decision.behavior, "allow", toolName);
      assert.deepStrictEqual(
        decision.updatedInput.answers,
        {
          "Which approach?": "You choose whatever is best.",
        },
        toolName
      );
      assert.deepStrictEqual(
        decision.updatedInput.questions,
        [{
          question: "Which approach?",
          options: [{ label: "A" }, { label: "B" }],
        }],
        toolName
      );
    }
  });

  it("releases a deferred decision entry when the blocking hook client disconnects", async () => {
    const res = await callPermissionPostThroughAutomation(JSON.stringify({
      agent_id: "claude-code",
      session_id: "claude:disconnect-question",
      tool_name: "AskUserQuestion",
      tool_input: {
        questions: [{
          question: "Continue?",
          options: [{ label: "Yes" }, { label: "No" }],
        }],
      },
    }), "auto-tools", {
      // Keep the real entry/resolver lifecycle while avoiding an Electron
      // window in this route-level integration test.
      showPermissionBubble() {},
    });

    assert.strictEqual(res.permission.pendingPermissions.length, 1);
    res.emit("close");
    assert.strictEqual(res.permission.pendingPermissions.length, 0);
    assert.strictEqual(res.destroyed, true);
    assert.strictEqual(res.body, "");
  });

  it("stamps questions conservatively and treats unverified plan-name collisions as unknown", async () => {
    const cases = [
      { agentId: "codex", toolName: "AskUserQuestion", intent: INTERACTION_INTENT.HUMAN_QUESTION },
      { agentId: "qwen-code", toolName: "AskUserQuestion", intent: INTERACTION_INTENT.HUMAN_QUESTION },
      { agentId: "copilot-cli", toolName: "ExitPlanMode", intent: INTERACTION_INTENT.UNKNOWN },
      { agentId: "hermes", toolName: "clarify", intent: INTERACTION_INTENT.HUMAN_QUESTION },
      {
        agentId: "opencode",
        toolName: "ExitPlanMode",
        intent: INTERACTION_INTENT.UNKNOWN,
        extra: {
          request_id: "req-decision-stamp",
          bridge_url: "http://127.0.0.1:9",
          bridge_token: "stamp-token",
        },
      },
    ];

    for (const { agentId, toolName, intent, extra = {} } of cases) {
      const toolInput = intent === INTERACTION_INTENT.HUMAN_QUESTION
        ? { questions: [{ question: "Continue?" }] }
        : { plan: "ship it" };
      const res = await callPermissionPost(JSON.stringify({
        agent_id: agentId,
        session_id: `${agentId}:decision-stamp`,
        tool_name: toolName,
        tool_input: toolInput,
        ...extra,
      }));
      assert.strictEqual(res.ctx.pendingPermissions.length, 1, `${agentId}:${toolName}`);
      const entry = res.ctx.pendingPermissions[0];
      assert.strictEqual(isValidInteraction(entry.interaction), true, `${agentId}:${toolName}`);
      assert.strictEqual(entry.interaction.intent, intent, `${agentId}:${toolName}`);
      if (agentId !== "hermes") {
        assert.strictEqual(entry.interaction.capabilities.answerQuestions, false, agentId);
        assert.strictEqual(entry.interaction.capabilities.planFeedback, false, agentId);
      }
    }
  });

  it("keeps identical remote raw ids in separate permission queues with trusted profile metadata", async () => {
    const body = JSON.stringify({
      agent_id: "claude-code",
      session_id: "same-raw",
      host: "spoofed-by-hook",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    });
    const postFor = (profileId) => callPermissionPost(body, {
      options: {
        remoteProfile: {
          profileId,
          displayHost: "same-display-host",
        },
      },
    });
    const [a, b] = await Promise.all([postFor("profile-a"), postFor("profile-b")]);
    const aId = makeSessionKey({ profileId: "profile-a", rawSessionId: "same-raw" });
    const bId = makeSessionKey({ profileId: "profile-b", rawSessionId: "same-raw" });
    assert.strictEqual(a.ctx.pendingPermissions[0].sessionId, aId);
    assert.strictEqual(b.ctx.pendingPermissions[0].sessionId, bId);
    assert.notStrictEqual(a.ctx.pendingPermissions[0].sessionId, b.ctx.pendingPermissions[0].sessionId);
    assert.deepStrictEqual({
      profileId: a.ctx.pendingPermissions[0].profileId,
      rawSessionId: a.ctx.pendingPermissions[0].rawSessionId,
      host: a.ctx.pendingPermissions[0].host,
    }, {
      profileId: "profile-a",
      rawSessionId: "same-raw",
      host: "same-display-host",
    });
    assert.deepStrictEqual(a.ctx.calls.updateSession[0].slice(0, 3), [
      aId, "notification", "PermissionRequest",
    ]);
    assert.deepStrictEqual(b.ctx.calls.updateSession[0].slice(0, 3), [
      bId, "notification", "PermissionRequest",
    ]);
  });

  it("returns 400 for invalid JSON", async () => {
    const res = await callPermissionPost("{not json");

    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res.body, "bad json");
    assert.strictEqual(res.recorder.length, 0);
  });

  it("never forges a deny for oversized permission bodies (connection closed, native fallback)", async () => {
    const res = await callPermissionPost("x".repeat(MAX_PERMISSION_BODY_BYTES + 1));

    // A transport-level rejection happens before the agent is identified, and
    // qwen/zcode hooks pass hookSpecificOutput denies straight through as real
    // decisions — so the only safe answer is no answer: destroy the socket so
    // CC/CodeBuddy fall back to their chat prompt and qwen/zcode emit "{}".
    assert.deepStrictEqual(res.ctx.calls.sendPermissionResponse, []);
    assert.strictEqual(res.destroyed, true);
  });

  it("returns no-decision for Codex DND fallback", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "codex",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    }), {
      ctx: { doNotDisturb: true },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.deepStrictEqual(res.recorder.map((entry) => entry.outcome).filter(Boolean), ["dnd"]);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
  });

  it("keeps Codex native fallback side effects split before external review", async () => {
    const intercept = await callPermissionPost(JSON.stringify({
      agent_id: "codex",
      hook_source: "codex-official",
      session_id: "codex:intercept-bubble-off",
      wsl_distro: "Ubuntu",
      tool_name: "Bash",
      tool_input: { command: "echo native" },
    }), {
      ctx: {
        getCodexPermissionMode: () => "intercept",
        getBubblePolicy: () => ({ enabled: false, autoCloseMs: 0 }),
      },
    });
    assert.strictEqual(intercept.statusCode, 204);
    assert.deepStrictEqual(intercept.ctx.calls.updateSession, []);

    const mcp = await callPermissionPost(JSON.stringify({
      agent_id: "codex",
      hook_source: "codex-official",
      session_id: "codex:auto-mcp",
      tool_name: "mcp__github__get_issue",
      tool_input: { number: 1 },
    }), {
      ctx: {
        getCodexPermissionMode: () => "auto",
        getBubblePolicy: () => ({ enabled: true, autoCloseMs: 0 }),
      },
    });
    assert.strictEqual(mcp.statusCode, 204);
    assert.deepStrictEqual(mcp.ctx.calls.updateSession.map((args) => args.slice(0, 3)), [[
      localSessionKey("codex:auto-mcp"),
      "notification",
      "PermissionRequest",
    ]]);
  });

  it("passes Codex Desktop focus metadata through permission bubbles", async () => {
    const sessionId = "codex:019e115a-4df2-7ed0-b90e-8e6345aca777";
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "codex",
      session_id: sessionId,
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      source_pid: 456,
      agent_pid: 456,
      pid_chain: [789, 456, -1],
      tmux_socket: "/tmp/tmux-1000/work",
      tmux_client: "/dev/pts/7",
      orca_pane_key: "8ce1fff7-tab:9813824b-leaf",
      cwd: "/repo",
      platform: "webui",
      model: "gpt-5.4",
      codex_originator: "Codex Desktop",
      codex_source: "vscode",
      hook_source: "codex-official",
    }));

    assert.strictEqual(res.statusCode, null);
    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    const entry = res.ctx.pendingPermissions[0];
    assert.strictEqual(entry.sessionId, localSessionKey(sessionId));
    assert.strictEqual(entry.agentId, "codex");
    assert.strictEqual(entry.isCodex, true);
    assert.strictEqual(entry.sourcePid, 456);
    assert.strictEqual(entry.agentPid, 456);
    assert.deepStrictEqual(entry.pidChain, [789, 456]);
    assert.strictEqual(entry.tmuxSocket, "/tmp/tmux-1000/work");
    assert.strictEqual(entry.tmuxClient, "/dev/pts/7");
    assert.strictEqual(entry.orcaPaneKey, "8ce1fff7-tab:9813824b-leaf");
    assert.strictEqual(entry.cwd, "/repo");
    assert.strictEqual(entry.platform, "webui");
    assert.strictEqual(entry.model, "gpt-5.4");
    assert.strictEqual(entry.codexOriginator, "Codex Desktop");
    assert.strictEqual(entry.codexSource, "vscode");
    assert.deepStrictEqual(res.ctx.calls.updateSession, [[
      localSessionKey(sessionId),
      "notification",
      "PermissionRequest",
      {
        agentId: "codex",
        hookSource: "codex-official",
        sourcePid: 456,
        agentPid: 456,
        pidChain: [789, 456],
        tmuxSocket: "/tmp/tmux-1000/work",
        tmuxClient: "/dev/pts/7",
        orcaPaneKey: "8ce1fff7-tab:9813824b-leaf",
        cwd: "/repo",
        platform: "webui",
        model: "gpt-5.4",
        codexOriginator: "Codex Desktop",
        codexSource: "vscode",
        profileId: "local",
        rawSessionId: sessionId,
        sessionAutomationIdentity: {
          eligible: false,
          reason: "unsupported-codex-session-source",
        },
      },
    ]]);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, [entry]);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, [entry]);
    assert.deepStrictEqual(res.ctx.calls.addPendingPermission, [entry]);
  });

  it("strips Codex permission process metadata on the profile-bound ingress", async () => {
    const sessionId = "codex:019e115a-4df2-7ed0-b90e-8e6345aca777";
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "codex",
      session_id: sessionId,
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      source_pid: 456,
      agent_pid: 456,
      pid_chain: [789, 456, -1],
      editor: "cursor",
      tmux_socket: "/tmp/tmux-1000/work",
      tmux_client: "/dev/pts/7",
      orca_pane_key: "8ce1fff7-tab:9813824b-leaf",
      cwd: "/repo",
      host: "spoofed-by-hook",
      platform: "webui",
      model: "gpt-5.4",
      codex_originator: "Codex Desktop",
      codex_source: "vscode",
      hook_source: "codex-official",
    }), {
      options: {
        remoteProfile: { profileId: "ssh-work", displayHost: "workbox" },
      },
    });

    const remoteSessionId = makeSessionKey({ profileId: "ssh-work", rawSessionId: sessionId });
    assert.deepStrictEqual(res.ctx.calls.updateSession, [[
      remoteSessionId,
      "notification",
      "PermissionRequest",
      {
        agentId: "codex",
        hookSource: "codex-official",
        sourcePid: null,
        agentPid: null,
        pidChain: null,
        editor: null,
        tmuxSocket: null,
        tmuxClient: null,
        // Survives the gate — it is the one terminal identity the secure
        // transport is still allowed to send.
        orcaPaneKey: "8ce1fff7-tab:9813824b-leaf",
        cwd: "/repo",
        host: "workbox",
        platform: "webui",
        model: "gpt-5.4",
        codexOriginator: "Codex Desktop",
        codexSource: "vscode",
        profileId: "ssh-work",
        rawSessionId: sessionId,
        sessionAutomationIdentity: {
          eligible: false,
          reason: "remote-session-lifecycle-not-authoritative",
        },
      },
    ]]);
    // The Codex permEntry never carried an `editor` key, hence the `?? null`.
    const entry = res.ctx.pendingPermissions[0];
    assert.deepStrictEqual({
      sourcePid: entry.sourcePid ?? null,
      agentPid: entry.agentPid ?? null,
      pidChain: entry.pidChain ?? null,
      editor: entry.editor ?? null,
      tmuxSocket: entry.tmuxSocket ?? null,
      tmuxClient: entry.tmuxClient ?? null,
      orcaPaneKey: entry.orcaPaneKey ?? null,
      cwd: entry.cwd ?? null,
    }, {
      sourcePid: null,
      agentPid: null,
      pidChain: null,
      editor: null,
      tmuxSocket: null,
      tmuxClient: null,
      orcaPaneKey: "8ce1fff7-tab:9813824b-leaf",
      cwd: "/repo",
    });
  });

  it("strips WSL permission process metadata without changing Codex automation eligibility", async () => {
    const sessionId = "codex:019e115a-4df2-7ed0-b90e-8e6345aca777";
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "codex",
      session_id: sessionId,
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      source_pid: 456,
      agent_pid: 456,
      pid_chain: [789, 456, -1],
      editor: "cursor",
      tmux_socket: "/tmp/tmux-1000/work",
      tmux_client: "/dev/pts/7",
      orca_pane_key: "8ce1fff7-tab:9813824b-leaf",
      cwd: "/repo",
      wsl_distro: "Ubuntu",
      host: "wsl:Ubuntu",
      platform: "cli",
      model: "gpt-5.4",
      codex_originator: "codex-tui",
      codex_source: "cli",
      hook_source: "codex-official",
    }));

    const opts = res.ctx.calls.updateSession[0][3];
    assert.strictEqual(opts.sourcePid ?? null, null);
    assert.strictEqual(opts.agentPid ?? null, null);
    assert.strictEqual(opts.pidChain ?? null, null);
    assert.strictEqual(opts.editor ?? null, null);
    assert.strictEqual(opts.tmuxSocket ?? null, null);
    assert.strictEqual(opts.tmuxClient ?? null, null);
    assert.strictEqual(opts.orcaPaneKey, "8ce1fff7-tab:9813824b-leaf");
    assert.strictEqual(opts.cwd, "/repo");
    assert.strictEqual(opts.host, "wsl:Ubuntu");
    assert.deepStrictEqual(opts.sessionAutomationIdentity, {
      eligible: true,
      reason: "eligible",
    });

    assert.ok(res.ctx.pendingPermissions[0], "the WSL request must produce a permission entry");
    const entry = res.ctx.pendingPermissions[0];
    assert.strictEqual(entry.sourcePid ?? null, null);
    assert.strictEqual(entry.agentPid ?? null, null);
    assert.strictEqual(entry.pidChain ?? null, null);
    assert.deepStrictEqual(entry.sessionAutomationIdentity, {
      eligible: true,
      reason: "eligible",
    });
  });

  it("keeps a WSL Codex interactive subagent eligible for global auto-approval", async () => {
    const sessionId = "codex:019e115a-4df2-7ed0-b90e-8e6345aca778";
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "codex",
      session_id: sessionId,
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      hook_source: "codex-official",
      codex_session_role: "subagent",
      codex_originator: "codex-tui",
      codex_source: "cli",
      source_pid: 456,
      agent_pid: 456,
      pid_chain: [789, 456, -1],
      wsl_distro: "Ubuntu",
      host: "wsl:Ubuntu",
    }));

    assert.ok(res.ctx.pendingPermissions[0], "the WSL subagent request must produce a permission entry");
    const entry = res.ctx.pendingPermissions[0];
    assert.strictEqual(entry.codexInteractiveSubagent, true);
    assert.deepStrictEqual(entry.sessionAutomationIdentity, {
      eligible: true,
      reason: "eligible",
    });
    assert.strictEqual(entry.sourcePid ?? null, null);
    assert.strictEqual(entry.agentPid ?? null, null);
    assert.strictEqual(entry.pidChain ?? null, null);
  });

  it("strips WSL process metadata for the qwen-code permission builder", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "qwen-code",
      session_id: "qwen-code:wsl-session",
      tool_name: "Bash",
      tool_input: { command: "ls" },
      source_pid: 111,
      agent_pid: 222,
      pid_chain: [333, 222, -1],
      tmux_socket: "/tmp/tmux-1000/work",
      tmux_client: "/dev/pts/7",
      orca_pane_key: "8ce1fff7-tab:9813824b-leaf",
      cwd: "/repo",
      wsl_distro: "Ubuntu",
    }));

    const opts = res.ctx.calls.updateSession[0][3];
    assert.strictEqual(opts.sourcePid ?? null, null);
    assert.strictEqual(opts.agentPid ?? null, null);
    assert.strictEqual(opts.pidChain ?? null, null);
    assert.strictEqual(opts.tmuxSocket ?? null, null);
    assert.strictEqual(opts.tmuxClient ?? null, null);
    assert.strictEqual(opts.orcaPaneKey, "8ce1fff7-tab:9813824b-leaf");
    assert.strictEqual(opts.cwd, "/repo");

    assert.ok(res.ctx.pendingPermissions[0], "the WSL request must produce a permission entry");
    const entry = res.ctx.pendingPermissions[0];
    assert.strictEqual(entry.sourcePid ?? null, null);
    assert.strictEqual(entry.agentPid ?? null, null);
    assert.strictEqual(entry.pidChain ?? null, null);
  });

  it("strips Hermes permission process metadata on the profile-bound ingress", async () => {
    const sessionId = "hermes:01HQABCD";
    const body = JSON.stringify({
      agent_id: "hermes",
      session_id: sessionId,
      tool_name: "execute_bash",
      tool_input: { command: "rm -rf /tmp/test" },
      tool_use_id: "tool-1",
      source_pid: 1234,
      agent_pid: 1234,
      pid_chain: [9999, 1234, -1],
      tmux_socket: "/tmp/tmux-1000/work",
      tmux_client: "/dev/pts/7",
      orca_pane_key: "8ce1fff7-tab:9813824b-leaf",
      cwd: "/home/user/repo",
      editor: "cursor",
    });
    const processFields = (opts) => ({
      sourcePid: opts.sourcePid ?? null,
      agentPid: opts.agentPid ?? null,
      pidChain: opts.pidChain ?? null,
      editor: opts.editor ?? null,
      tmuxSocket: opts.tmuxSocket ?? null,
      tmuxClient: opts.tmuxClient ?? null,
      orcaPaneKey: opts.orcaPaneKey ?? null,
      cwd: opts.cwd ?? null,
    });

    const remote = await callPermissionPost(body, {
      options: {
        remoteProfile: { profileId: "ssh-work", displayHost: "workbox" },
      },
    });
    const remoteOpts = remote.ctx.calls.updateSession[0][3];
    assert.deepStrictEqual(remote.ctx.calls.updateSession[0].slice(0, 3), [
      makeSessionKey({ profileId: "ssh-work", rawSessionId: sessionId }),
      "notification",
      "PermissionRequest",
    ]);
    assert.deepStrictEqual(processFields(remoteOpts), {
      sourcePid: null,
      agentPid: null,
      pidChain: null,
      editor: null,
      tmuxSocket: null,
      tmuxClient: null,
      orcaPaneKey: "8ce1fff7-tab:9813824b-leaf",
      cwd: "/home/user/repo",
    });
    assert.strictEqual(remoteOpts.host, "workbox");
    assert.deepStrictEqual(processFields(remote.ctx.pendingPermissions[0]), {
      sourcePid: null,
      agentPid: null,
      pidChain: null,
      editor: null,
      tmuxSocket: null,
      tmuxClient: null,
      orcaPaneKey: "8ce1fff7-tab:9813824b-leaf",
      cwd: "/home/user/repo",
    });

    // Regression: the local path must stay exactly what it was before the gate.
    const local = await callPermissionPost(body);
    assert.deepStrictEqual(processFields(local.ctx.calls.updateSession[0][3]), {
      sourcePid: 1234,
      agentPid: 1234,
      pidChain: [9999, 1234],
      editor: "cursor",
      tmuxSocket: "/tmp/tmux-1000/work",
      tmuxClient: "/dev/pts/7",
      orcaPaneKey: "8ce1fff7-tab:9813824b-leaf",
      cwd: "/home/user/repo",
    });
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(local.ctx.calls.updateSession[0][3], "host"),
      false,
    );
  });

  it("keeps every permission focus entry carrying the same terminal identity fields", () => {
    // The test above covers the shared applyTerminalSessionOptions and the Codex
    // entry. The qwen, copilot and two hermes entries are hand-copied versions of
    // that same object, so dropping one field from one of them kills Orca tab
    // focus for that agent without failing any behavioural test. Assert the
    // replication directly rather than duplicating four whole bubble tests.
    const fs = require("node:fs");
    const path = require("node:path");
    const lines = fs
      .readFileSync(path.join(__dirname, "..", "src", "server-route-permission.js"), "utf8")
      .split("\n");

    const sites = [];
    lines.forEach((line, idx) => {
      if (/tmuxClient: \w+SessionOptions\.tmuxClient \|\| null,/.test(line)) sites.push(idx);
    });
    assert.ok(sites.length >= 5, `expected at least 5 focus-entry sites, found ${sites.length}`);
    for (const idx of sites) {
      assert.match(
        lines.slice(idx + 1, idx + 3).join("\n"),
        /orcaPaneKey: \w+SessionOptions\.orcaPaneKey \|\| null,/,
        `focus entry at src/server-route-permission.js:${idx + 1} does not carry orcaPaneKey`
      );
    }
  });

  it("returns no-decision for headless Codex sessions before auto-pilot can allow", async () => {
    const sessionId = "codex:headless-subagent";
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "codex",
      session_id: sessionId,
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    }), {
      ctx: {
        sessions: new Map([[localSessionKey(sessionId), { agentId: "codex", headless: true }]]),
      },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.deepStrictEqual(res.recorder.map((entry) => entry.outcome).filter(Boolean), ["accepted"]);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
    assert.deepStrictEqual(res.ctx.calls.addPendingPermission, []);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, []);
  });

  it("silently drops disabled opencode permissions after ACK", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "opencode",
      tool_name: "Bash",
      request_id: "req-1",
      bridge_url: "http://127.0.0.1:1234",
      bridge_token: "token",
    }), {
      ctx: {
        isAgentEnabled: (agentId) => agentId !== "opencode",
      },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body, "ok");
    assert.deepStrictEqual(res.recorder.map((entry) => entry.outcome).filter(Boolean), ["disabled"]);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.replyOpencodeFamilyPermission, []);
  });

  it("routes opencode permissions by hook_source when agent_id is missing", async () => {
    const res = await callPermissionPost(JSON.stringify({
      hook_source: "opencode-plugin",
      session_id: "opencode:s1",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      request_id: "req-1",
      bridge_url: "http://127.0.0.1:1234",
      bridge_token: "token",
    }));

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body, "ok");
    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    const entry = res.ctx.pendingPermissions[0];
    assert.strictEqual(entry.agentId, "opencode");
    assert.strictEqual(entry.familyRequestId, "req-1");
    assert.deepStrictEqual(res.ctx.calls.updateSession, [[
      localSessionKey("opencode:s1"),
      "notification",
      "PermissionRequest",
      {
        agentId: "opencode",
        profileId: "local",
        rawSessionId: "opencode:s1",
        sessionAutomationIdentity: {
          eligible: false,
          reason: "permission-session-association-not-authoritative",
        },
      },
    ]]);
    assert.deepStrictEqual(res.recorder.map((item) => item.outcome).filter(Boolean), ["accepted"]);
  });

  it("keeps an opencode permission with a missing tool name manually actionable but never automatable", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "opencode",
      session_id: "opencode:unknown",
      tool_input: { command: "custom action" },
      request_id: "req-unknown",
      bridge_url: "http://127.0.0.1:1234",
      bridge_token: "token",
    }));

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    const entry = res.ctx.pendingPermissions[0];
    assert.strictEqual(entry.toolName, "unknown");
    assert.strictEqual(entry.interaction.intent, INTERACTION_INTENT.UNKNOWN);
    assert.strictEqual(entry.interaction.capabilities.allowDeny, true);
    assert.deepStrictEqual(
      { ...entry.interaction.automationEligibility },
      { autoTools: false, unattended: false }
    );
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, [entry]);
  });

  it("rejects non-loopback or path-bearing opencode bridges before enqueue", async () => {
    for (const bridgeUrl of [
      "https://127.0.0.1:1234",
      "http://localhost:1234",
      "http://127.0.0.1:1234/reply",
      "http://192.168.1.20:1234",
      "http://example.com:1234",
    ]) {
      const res = await callPermissionPost(JSON.stringify({
        agent_id: "opencode",
        session_id: "opencode:invalid-bridge",
        tool_name: "Bash",
        request_id: "req-invalid-bridge",
        bridge_url: bridgeUrl,
        bridge_token: "token",
      }));
      assert.strictEqual(res.statusCode, 200, bridgeUrl);
      assert.deepStrictEqual(res.ctx.pendingPermissions, [], bridgeUrl);
      assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, [], bridgeUrl);
      assert.deepStrictEqual(res.ctx.calls.replyOpencodeFamilyPermission, [], bridgeUrl);
    }
  });

  it("silently drops headless opencode sessions before auto-pilot can bridge allow", async () => {
    const sessionId = "opencode:headless";
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "opencode",
      hook_source: "codex-official",
      codex_session_role: "subagent",
      codex_originator: "codex-tui",
      session_id: sessionId,
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      request_id: "req-headless",
      bridge_url: "http://127.0.0.1:1234",
      bridge_token: "token",
    }), {
      ctx: {
        sessions: new Map([[localSessionKey(sessionId), { agentId: "opencode", headless: true }]]),
      },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body, "ok");
    assert.deepStrictEqual(res.recorder.map((entry) => entry.outcome).filter(Boolean), ["accepted"]);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
    assert.deepStrictEqual(res.ctx.calls.replyOpencodeFamilyPermission, []);
  });

  it("silently drops opencode permissions during DND — no bubble, no bridge reply", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "opencode",
      session_id: "opencode:dnd",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      request_id: "req-dnd",
      bridge_url: "http://127.0.0.1:1234",
      bridge_token: "token",
    }), {
      ctx: { doNotDisturb: true },
    });

    // Fire-and-forget: 200 ACK satisfies the plugin; skipping the bridge
    // reply lets the TUI fall back to its own prompt.
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body, "ok");
    assert.deepStrictEqual(res.recorder.map((entry) => entry.outcome).filter(Boolean), ["dnd"]);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
    assert.deepStrictEqual(res.ctx.calls.replyOpencodeFamilyPermission, []);
  });

  it("rescues a failed opencode bubble with an immediate bridge reject", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "opencode",
      session_id: "opencode:boom",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      request_id: "req-boom",
      bridge_url: "http://127.0.0.1:1234",
      bridge_token: "token",
    }), {
      ctx: {
        showPermissionBubble: () => { throw new Error("BrowserWindow boom"); },
      },
    });

    assert.strictEqual(res.statusCode, 200);
    // Ghost entry popped, TUI unblocked via reject — without this the plugin
    // waits on the bridge until its own multi-minute timeout.
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.strictEqual(res.ctx.calls.replyOpencodeFamilyPermission.length, 1);
    const reply = res.ctx.calls.replyOpencodeFamilyPermission[0];
    assert.strictEqual(reply.agentId, "opencode");
    assert.strictEqual(reply.reply, "reject");
    assert.strictEqual(reply.requestId, "req-boom");
    assert.strictEqual(reply.bridgeUrl, "http://127.0.0.1:1234");
    assert.strictEqual(reply.bridgeToken, "token");
  });

  it("routes a strict family replied lifecycle before every create/decision gate and never records a request", async () => {
    const lifecycleCalls = [];
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "opencode",
      hook_source: "opencode-plugin",
      permission_event: "replied",
      session_id: "opencode:ses-life",
      request_id: "per-life",
      lifecycle_bridge_url: "http://127.0.0.1:43210",
      lifecycle_bridge_token: "token_life",
    }), {
      ctx: {
        doNotDisturb: true,
        hideBubbles: true,
        isAgentEnabled: () => false,
        isAgentPermissionsEnabled: () => false,
        dismissOpencodeFamilyPermissionResolvedExternally: (identity) => {
          lifecycleCalls.push(identity);
          return 1;
        },
      },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.strictEqual(res.body, "ok");
    assert.deepStrictEqual(lifecycleCalls, [{
      agentId: "opencode",
      requestId: "per-life",
      sessionId: localSessionKey("opencode:ses-life"),
      bridgeUrl: "http://127.0.0.1:43210",
      bridgeToken: "token_life",
    }]);
    assert.deepStrictEqual(res.recorder, [], "lifecycle must not create a PermissionRequest recorder");
    assert.deepStrictEqual(res.ctx.calls.updateSession, []);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
    assert.deepStrictEqual(res.ctx.calls.addPendingPermission, []);
    assert.deepStrictEqual(res.ctx.calls.replyOpencodeFamilyPermission, []);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, []);
  });

  it("200-no-ops malformed lifecycle identity without a default session or a thrown validator error", async () => {
    const invalidBodies = [
      { session_id: null },
      { session_id: 42 },
      { lifecycle_bridge_url: "http://localhost:43210" },
      { lifecycle_bridge_url: { href: "http://127.0.0.1:43210" } },
      { lifecycle_bridge_token: 42 },
      { lifecycle_bridge_token: "x".repeat(129) },
      { request_id: "" },
    ];
    for (const delta of invalidBodies) {
      const res = await callPermissionPost(JSON.stringify({
        agent_id: "opencode",
        permission_event: "replied",
        session_id: "opencode:strict",
        request_id: "per-strict",
        lifecycle_bridge_url: "http://127.0.0.1:43210",
        lifecycle_bridge_token: "token_strict",
        ...delta,
      }));
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
      assert.deepStrictEqual(res.recorder, []);
      assert.deepStrictEqual(
        res.ctx.calls.dismissOpencodeFamilyPermissionResolvedExternally,
        [],
        JSON.stringify(delta)
      );
      assert.deepStrictEqual(res.ctx.pendingPermissions, []);
      assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
    }
  });

  it("fails closed for unknown permission_event instead of creating an unknown family bubble", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "opencode",
      permission_event: "resolved-someday",
      session_id: "opencode:unknown-event",
      request_id: "per-unknown-event",
      lifecycle_bridge_url: "http://127.0.0.1:1234",
      lifecycle_bridge_token: "token-unknown-event",
    }));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.recorder, []);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
    assert.deepStrictEqual(res.ctx.calls.dismissOpencodeFamilyPermissionResolvedExternally, []);
  });

  it("keeps ACK and ordinary family enqueue in one synchronous execution segment", () => {
    const body = JSON.stringify({
      agent_id: "opencode",
      session_id: "opencode:sync",
      tool_name: "Bash",
      request_id: "per-sync",
      bridge_url: "http://127.0.0.1:1234",
      bridge_token: "token",
    });
    const ctx = makeCtx();
    let dataHandler = null;
    const req = {
      headers: {},
      on(eventName, handler) {
        if (eventName === "data") dataHandler = handler;
        if (eventName === "end") {
          dataHandler(Buffer.from(body));
          handler();
        }
        return this;
      },
    };
    const res = makeRes();
    let pendingAtAck = null;
    const originalEnd = res.end;
    res.end = function endAndSnapshot(data) {
      originalEnd.call(this, data);
      pendingAtAck = ctx.pendingPermissions.length;
    };

    handlePermissionPost(req, res, {
      ctx,
      createRequestHookRecorder: () => ({
        accepted() {}, droppedByDisabled() {}, droppedByDnd() {},
        droppedInvalidAgent() {}, droppedUnsupported() {},
      }),
    });

    assert.strictEqual(pendingAtAck, 0, "ACK is written immediately before enqueue");
    assert.strictEqual(ctx.pendingPermissions.length, 1, "enqueue completes before the handler returns");
    assert.strictEqual(ctx.pendingPermissions[0].familyRequestId, "per-sync");
  });

  it("destroys the Claude/CodeBuddy connection during DND", async () => {
    const res = await callPermissionPost(JSON.stringify({
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    }), {
      ctx: { doNotDisturb: true },
    });

    assert.strictEqual(res.destroyed, true);
    assert.deepStrictEqual(res.recorder.map((entry) => entry.outcome).filter(Boolean), ["dnd"]);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
  });

  it("allows legacy Pi permission requests during DND to preserve Pi YOLO behavior", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "pi",
      session_id: "pi:sid",
      tool_name: "bash",
      tool_input: { command: "npm test" },
    }), {
      ctx: { doNotDisturb: true },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.strictEqual(JSON.parse(res.body).hookSpecificOutput.decision.behavior, "allow");
    assert.deepStrictEqual(res.recorder.map((entry) => entry.outcome).filter(Boolean), ["dnd"]);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
  });

  it("returns no-decision for Antigravity DND fallback", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "antigravity-cli",
      session_id: "antigravity:sid",
      tool_name: "run_command",
      tool_input: { CommandLine: "npm test", Cwd: "/repo" },
    }), {
      ctx: { doNotDisturb: true },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.deepStrictEqual(res.recorder.map((entry) => entry.outcome).filter(Boolean), ["dnd"]);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
  });

  it("still returns 204 when Antigravity permission subgate is disabled (subgate has no effect on state-only flow)", async () => {
    // D2: Antigravity is state-only. The permission subgate (per-agent
    // bubble switch) no longer participates in any decision — kept here as
    // a regression guard so a future Settings change cannot accidentally
    // re-introduce a bubble path through the subgate.
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "antigravity-cli",
      session_id: "antigravity:sid",
      tool_name: "write_to_file",
      tool_input: { TargetFile: "out.txt", CodeContent: "x" },
    }), {
      ctx: {
        isAgentPermissionsEnabled: (agentId) => agentId !== "antigravity-cli",
      },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
  });

  it("returns no-decision when the Antigravity agent master switch is off", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "antigravity-cli",
      session_id: "antigravity:sid",
      tool_name: "run_command",
      tool_input: { CommandLine: "npm test", Cwd: "/repo" },
    }), {
      ctx: {
        isAgentEnabled: (agentId) => agentId !== "antigravity-cli",
      },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.deepStrictEqual(res.recorder.map((entry) => entry.outcome).filter(Boolean), ["disabled"]);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
  });

  it("hard-blocks a stray Antigravity PreToolUse: 204, no bubble, no entry", async () => {
    // D2 (post-codex-review-4): even if a user manually re-registers a
    // PreToolUse hook in their hooks.json (or auto-sync is skipped), the
    // server-side antigravity branch never creates a Clawd bubble. The
    // hook will print decision:"ask" and agy's own native menu owns the
    // permission decision.
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "antigravity-cli",
      session_id: "antigravity:sid",
      tool_name: "run_command",
      tool_input: { CommandLine: "npm test", Cwd: "/repo" },
      tool_use_id: "tool-1",
      source_pid: 456,
      agent_pid: 456,
      pid_chain: [789, 456, -1],
      cwd: "/repo",
      host: "devbox",
      platform: "win32",
    }));

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble || [], []);
    assert.deepStrictEqual(res.ctx.calls.addPendingPermission || [], []);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval || [], []);
    assert.deepStrictEqual(res.ctx.calls.updateSession || [], []);
    assert.deepStrictEqual(res.ctx.calls.removePendingPermission || [], []);
    assert.deepStrictEqual(res.ctx.calls.sendPermissionResponse || [], []);
    assert.deepStrictEqual(res.recorder.map((item) => item.outcome).filter(Boolean), ["accepted"]);
  });

  it("fails closed for every QwenWork /permission shape before bubbles, passthrough, or remote approval", async () => {
    const cases = [
      {
        label: "tool approval",
        toolName: "Bash",
        toolInput: { command: "npm test" },
      },
      {
        label: "elicitation",
        toolName: "AskUserQuestion",
        toolInput: {
          questions: [{
            question: "Continue?",
            header: "Review",
            options: [{ label: "Yes", description: "Continue" }],
            multiSelect: false,
          }],
        },
        ctx: { isAgentPermissionsEnabled: () => false },
      },
      {
        label: "passthrough tool",
        toolName: "TaskList",
        toolInput: {},
        ctx: { PASSTHROUGH_TOOLS: new Set(["TaskList"]) },
      },
      {
        label: "DND",
        toolName: "Bash",
        toolInput: { command: "npm test" },
        ctx: { doNotDisturb: true },
      },
      {
        label: "agent disabled",
        toolName: "Bash",
        toolInput: { command: "npm test" },
        ctx: { isAgentEnabled: () => false },
      },
    ];

    for (const testCase of cases) {
      const res = await callPermissionPost(JSON.stringify({
        agent_id: "qwenwork",
        session_id: "qwenwork:sid",
        tool_name: testCase.toolName,
        tool_input: testCase.toolInput,
        tool_use_id: "tool-qwenwork-1",
      }), { ctx: testCase.ctx });

      assert.strictEqual(res.statusCode, 204, testCase.label);
      assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID, testCase.label);
      assert.strictEqual(res.body, "", testCase.label);
      assert.strictEqual(res.destroyed, false, testCase.label);
      assert.deepStrictEqual(res.ctx.pendingPermissions, [], testCase.label);
      assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, [], testCase.label);
      assert.deepStrictEqual(res.ctx.calls.addPendingPermission, [], testCase.label);
      assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, [], testCase.label);
      assert.deepStrictEqual(res.ctx.calls.updateSession, [], testCase.label);
      assert.deepStrictEqual(res.ctx.calls.sendPermissionResponse, [], testCase.label);
      assert.deepStrictEqual(
        res.recorder.map((item) => item.outcome).filter(Boolean),
        ["unsupported"],
        testCase.label
      );
    }
  });

  it("allows legacy Pi permission requests without creating a bubble", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "pi",
      session_id: "pi:sid",
      tool_name: "write",
      tool_input: { path: "out.txt", content: "x" },
      tool_use_id: "tool-1",
    }));

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.strictEqual(JSON.parse(res.body).hookSpecificOutput.decision.behavior, "allow");
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.updateSession, []);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, []);
    assert.deepStrictEqual(res.ctx.calls.addPendingPermission, []);
    assert.deepStrictEqual(res.recorder.map((item) => item.outcome).filter(Boolean), ["accepted"]);
  });

  it("allows legacy Pi permission requests when the Pi agent is disabled", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "pi",
      session_id: "pi:sid",
      tool_name: "edit",
      tool_input: { path: "a.txt" },
    }), {
      ctx: {
        isAgentEnabled: (agentId) => agentId !== "pi",
      },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.strictEqual(JSON.parse(res.body).hookSpecificOutput.decision.behavior, "allow");
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.recorder.map((item) => item.outcome).filter(Boolean), ["disabled"]);
  });

  it("pushes a normal Claude permission entry and shows the bubble", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "claude-code",
      session_id: "sid",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      tool_use_id: "tool-1",
    }));

    assert.strictEqual(res.statusCode, null);
    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    const entry = res.ctx.pendingPermissions[0];
    assert.strictEqual(entry.res, res);
    assert.strictEqual(entry.sessionId, localSessionKey("sid"));
    assert.strictEqual(entry.profileId, "local");
    assert.strictEqual(entry.rawSessionId, "sid");
    assert.strictEqual(entry.toolName, "Bash");
    assert.strictEqual(entry.toolUseId, "tool-1");
    assert.strictEqual(entry.agentId, "claude-code");
    assert.deepStrictEqual(res.ctx.calls.updateSession, [[
      localSessionKey("sid"),
      "notification",
      "PermissionRequest",
      {
        agentId: "claude-code",
        profileId: "local",
        rawSessionId: "sid",
        sessionAutomationIdentity: {
          eligible: false,
          reason: "identity-verification-required",
        },
      },
    ]]);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, [entry]);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, [entry]);
    assert.deepStrictEqual(res.recorder.map((item) => item.outcome).filter(Boolean), ["accepted"]);
  });

  it("returns no-decision for a currently registered state-only custom AI", async () => {
    const id = "custom-nova-ai-0123456789ab";
    const res = await callPermissionPost(JSON.stringify({
      agent_id: id,
      session_id: "nova:sid",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      tool_use_id: "tool-custom-1",
    }), { ctx: { getCustomAgentIds: () => [id] } });
    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.ctx.pendingPermissions.length, 0);
    assert.deepStrictEqual(res.recorder.map((item) => item.outcome).filter(Boolean), ["unsupported"]);
  });

  it("rejects stale custom ids without creating a Claude permission bubble", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "custom-stale-0123456789ab",
      hook_source: "copilot-hook",
      session_id: "stale:sid",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    }));

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.ctx.pendingPermissions.length, 0);
    assert.strictEqual(res.ctx.calls.showPermissionBubble.length, 0);
    assert.deepStrictEqual(res.recorder.map((item) => item.outcome).filter(Boolean), ["invalid-agent"]);
  });

  it("rejects an invalid overlong Claude subagent id instead of creating an unmatchable entry", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "x".repeat(257),
      session_id: "sid-overlong-subagent",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    }));

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.ctx.pendingPermissions.length, 0);
    assert.strictEqual(res.ctx.calls.showPermissionBubble.length, 0);
    assert.deepStrictEqual(res.recorder.map((item) => item.outcome).filter(Boolean), ["invalid-agent"]);
  });

  it("starts remote approval only after a Claude bubble is shown", async () => {
    const order = [];
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "claude-code",
      session_id: "sid",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    }), {
      ctx: {
        showPermissionBubble: () => order.push("bubble"),
        maybeStartRemoteApproval: () => order.push("remote"),
      },
    });

    assert.strictEqual(res.statusCode, null);
    assert.deepStrictEqual(order, ["bubble", "remote"]);
  });

  it("does not start remote approval when a Claude bubble fails", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "claude-code",
      session_id: "sid",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    }), {
      ctx: {
        showPermissionBubble: () => {
          throw new Error("no window");
        },
      },
    });

    assert.strictEqual(res.destroyed, true);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, []);
    assert.deepStrictEqual(res.ctx.calls.removePendingPermission.map((item) => item.reason), ["bubble-failed"]);
  });

  it("routes to Telegram-only approval when permission bubbles are disabled but remote approval picks it up", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "claude-code",
      session_id: "sid",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      tool_use_id: "tool-1",
    }), {
      ctx: {
        hideBubbles: true,
        maybeStartRemoteApproval: () => true,
      },
    });

    // Connection must stay open — it's answered later once Telegram responds.
    assert.strictEqual(res.destroyed, false);
    assert.strictEqual(res.statusCode, null);
    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    const entry = res.ctx.pendingPermissions[0];
    assert.strictEqual(entry.bubble, null);
    assert.strictEqual(entry.sessionId, localSessionKey("sid"));
    assert.strictEqual(entry.agentId, "claude-code");
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
    assert.deepStrictEqual(res.ctx.calls.updateSession, [[
      localSessionKey("sid"),
      "notification",
      "PermissionRequest",
      {
        agentId: "claude-code",
        profileId: "local",
        rawSessionId: "sid",
        sessionAutomationIdentity: {
          eligible: false,
          reason: "identity-verification-required",
        },
      },
    ]]);
  });

  it("skips external review before a Claude per-agent permission gate fallback", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-cc-review-gate-"));
    const marker = path.join(tempRoot, "reviewed");
    try {
      const res = await callPermissionPost(JSON.stringify({
        agent_id: "claude-code",
        session_id: "claude:gate-off",
        tool_name: "Bash",
        tool_input: { command: "echo native" },
      }), {
        ctx: {
          getPermissionAutomationMode: () => "auto-tools",
          getPermissionReviewConfig: () => ({
            command: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "called");process.exit(0);`],
            timeoutMs: 5000,
          }),
          isAgentPermissionsEnabled: (agentId) => agentId !== "claude-code",
        },
      });
      assert.strictEqual(res.destroyed, true);
      assert.strictEqual(fs.existsSync(marker), false);
      assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("still reviews a Claude request for a global-bubble-off remote-only path", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-cc-review-remote-"));
    const marker = path.join(tempRoot, "reviewed");
    try {
      const res = await callPermissionPost(JSON.stringify({
        agent_id: "claude-code",
        session_id: "claude:remote-review",
        tool_name: "Bash",
        tool_input: { command: "echo remote" },
      }), {
        ctx: {
          hideBubbles: true,
          getPermissionAutomationMode: () => "auto-tools",
          getPermissionReviewConfig: () => ({
            command: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "called");process.exit(0);`],
            timeoutMs: 5000,
          }),
          maybeStartRemoteApproval: () => true,
        },
      });
      await waitForRoute(() => fs.existsSync(marker), "Claude remote-only review did not run");
      await waitForRoute(() => res.ctx.pendingPermissions.length === 1, "Claude remote-only request was not queued");
      assert.strictEqual(res.destroyed, false);
      assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
      assert.strictEqual(res.ctx.pendingPermissions[0].remoteOnly, true);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("resolves a remote-only entry from the session override before sending a remote card", async () => {
    let sawSessionOnly = false;
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "claude-code",
      session_id: "sid",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      tool_use_id: "tool-session-auto",
    }), {
      ctx: {
        hideBubbles: true,
        maybeAutoResolveSessionPermission(entry, options) {
          assert.strictEqual(this.pendingPermissions.includes(entry), true);
          assert.deepStrictEqual(options, { sessionOnly: true });
          sawSessionOnly = true;
          this.resolvePermissionEntry(entry, "allow", "session automation");
          this.removePendingPermission(entry, "resolved-by-session-automation");
          entry.res.writeHead(200);
          entry.res.end("allow");
          return true;
        },
        maybeStartRemoteApproval: () => {
          throw new Error("remote client must not run after session automation");
        },
      },
    });

    assert.strictEqual(sawSessionOnly, true);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body, "allow");
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.updateSession, []);
  });

  it("keeps trusted remote profile metadata on Telegram-only approval entries", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "claude-code",
      session_id: "same-raw",
      host: "spoofed-by-hook",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      tool_use_id: "tool-remote",
    }), {
      ctx: {
        hideBubbles: true,
        maybeStartRemoteApproval: () => true,
      },
      options: {
        remoteProfile: {
          profileId: "profile-a",
          displayHost: "trusted-host",
        },
      },
    });

    const entry = res.ctx.pendingPermissions[0];
    assert.strictEqual(
      entry.sessionId,
      makeSessionKey({ profileId: "profile-a", rawSessionId: "same-raw" }),
    );
    assert.strictEqual(entry.profileId, "profile-a");
    assert.strictEqual(entry.rawSessionId, "same-raw");
    assert.strictEqual(entry.host, "trusted-host");
    assert.deepStrictEqual(res.ctx.calls.updateSession[0].slice(0, 3), [
      entry.sessionId,
      "notification",
      "PermissionRequest",
    ]);
    assert.deepStrictEqual(res.ctx.calls.updateSession[0][3], {
      agentId: "claude-code",
      profileId: "profile-a",
      rawSessionId: "same-raw",
      host: "trusted-host",
      sessionAutomationIdentity: {
        eligible: false,
        reason: "identity-verification-required",
      },
    });
  });

  it("falls back to destroying the connection when bubbles are disabled and remote approval has nowhere to send it", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "claude-code",
      session_id: "sid",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    }), {
      ctx: {
        hideBubbles: true,
        maybeStartRemoteApproval: () => false,
      },
    });

    assert.strictEqual(res.destroyed, true);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
    // No card went out, so the pet must not play the PermissionRequest
    // notification animation — there is nothing for the user to act on.
    assert.deepStrictEqual(res.ctx.calls.updateSession, []);
  });

  it("keeps the per-agent gate authoritative over remote-only routing when both toggles are off", async () => {
    // Recording stub, NOT a throwing one: tryRemoteOnlyApproval swallows
    // exceptions from maybeStartRemoteApproval (started=false → destroy), so a
    // throw here would leave every assertion below green even if the gate were
    // bypassed. Returning true makes a bypass keep the connection open, which
    // res.destroyed then catches — and the call log catches it directly.
    const remoteCalls = [];
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "claude-code",
      session_id: "sid",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    }), {
      ctx: {
        hideBubbles: true,
        // Stronger opt-out: the user disabled permission handling for this
        // agent entirely — its requests must never reach a remote channel,
        // even though the global bubble toggle alone would route there.
        isAgentPermissionsEnabled: () => false,
        maybeStartRemoteApproval: (entry) => {
          remoteCalls.push(entry);
          return true;
        },
      },
    });

    assert.deepStrictEqual(remoteCalls, []);
    assert.strictEqual(res.destroyed, true);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
    assert.deepStrictEqual(res.ctx.calls.updateSession, []);
  });

  it("returns terminal fallback when an elicitation bubble fails", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "claude-code",
      session_id: "sid",
      tool_name: "AskUserQuestion",
      tool_input: { questions: [{ question: "Continue?" }] },
    }), {
      ctx: {
        showPermissionBubble: () => {
          throw new Error("no window");
        },
      },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, []);
    assert.deepStrictEqual(res.ctx.calls.sendPermissionResponse, [{
      behavior: "deny",
      message: "Elicitation bubble unavailable; answer in terminal",
    }]);
  });

  it("starts remote approval for Claude AskUserQuestion after the bubble is shown", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "claude-code",
      session_id: "sid",
      tool_name: "AskUserQuestion",
      tool_input: { questions: [{ question: "Continue?" }] },
    }));

    assert.strictEqual(res.statusCode, null);
    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    const entry = res.ctx.pendingPermissions[0];
    assert.strictEqual(entry.isElicitation, true);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, [entry]);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, [entry]);
  });

  it("hands every known CodeBuddy decision signal back before creating a Claude-shaped entry", async () => {
    for (const [toolName, toolInput] of [
      ["AskUserQuestion", { questions: [{ question: "Continue?" }] }],
      ["askuserquestion", { questions: [{ question: "Continue?" }] }],
      ["AskUserQuestionTool", { questions: [{ question: "Continue?" }] }],
      ["ExitPlanMode", { plan: "ship it" }],
      ["exitplanmode", { plan: "ship it" }],
      ["ExitPlanModeTool", { plan: "ship it" }],
    ]) {
      const res = await callPermissionPost(JSON.stringify({
        agent_id: "codebuddy",
        session_id: `cb-${toolName}`,
        tool_name: toolName,
        tool_input: toolInput,
      }));

      assert.strictEqual(res.destroyed, true, toolName);
      assert.deepStrictEqual(res.ctx.pendingPermissions, [], toolName);
      assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, [], toolName);
      assert.deepStrictEqual(res.ctx.calls.updateSession, [], toolName);
    }
  });

  it("keeps local Claude permission pending if remote approval startup throws", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "claude-code",
      session_id: "sid",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    }), {
      ctx: {
        maybeStartRemoteApproval: () => {
          throw new Error("sidecar unavailable");
        },
      },
    });

    assert.strictEqual(res.statusCode, null);
    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    assert.match(res.ctx.calls.logs.join("\n"), /sidecar unavailable/);
  });

  it("does not start remote approval for elicitation, passthrough, DND, or opencode paths", async () => {
    const cases = [
      {
        body: { tool_name: "ExitPlanMode", tool_input: { plan: "ship it" } },
      },
      {
        body: { tool_name: "AskUserQuestion", tool_input: { questions: [] } },
      },
      {
        body: { tool_name: "TaskList", tool_input: {} },
        ctx: { PASSTHROUGH_TOOLS: new Set(["TaskList"]) },
      },
      {
        body: { tool_name: "Bash", tool_input: { command: "npm test" } },
        ctx: { doNotDisturb: true },
      },
      {
        body: {
          agent_id: "opencode",
          tool_name: "Bash",
          request_id: "req-1",
          bridge_url: "http://127.0.0.1:1234",
          bridge_token: "token",
        },
      },
    ];

    for (const item of cases) {
      const res = await callPermissionPost(JSON.stringify(item.body), { ctx: item.ctx || {} });
      assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, [], item.body.tool_name);
    }
  });

  // ── Copilot CLI branch ──
  // Phase 0 locked: empty stdout + exit 0 means "no decision, native flow".
  // Every Clawd fallback (DND / disabled / bubble bypass / bubble failure /
  // abort) must end with 204 so the hook emits empty stdout and Copilot's
  // native menu owns the decision. v1 explicitly excludes Telegram remote
  // approval (plan §6, Phase 6 lifecycle table).

  it("returns no-decision for Copilot DND fallback", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "copilot-cli",
      session_id: "copilot:s1",
      tool_name: "edit",
      tool_input: { filePath: "a.txt", newString: "x", oldString: "" },
    }), {
      ctx: { doNotDisturb: true },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.deepStrictEqual(res.recorder.map((entry) => entry.outcome).filter(Boolean), ["dnd"]);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, []);
  });

  it("returns no-decision when the Copilot agent master switch is off", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "copilot-cli",
      session_id: "copilot:s1",
      tool_name: "powershell",
      tool_input: { command: "ls" },
    }), {
      ctx: {
        isAgentEnabled: (agentId) => agentId !== "copilot-cli",
      },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.deepStrictEqual(res.recorder.map((entry) => entry.outcome).filter(Boolean), ["disabled"]);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
  });

  it("returns no-decision when the global permission bubble gate is off (Copilot)", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "copilot-cli",
      session_id: "copilot:s1",
      tool_name: "edit",
      tool_input: { filePath: "a.txt" },
    }), {
      ctx: { hideBubbles: true },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.deepStrictEqual(res.recorder.map((entry) => entry.outcome).filter(Boolean), ["accepted"]);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
  });

  it("returns no-decision when the per-agent Copilot permission subgate is off", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "copilot-cli",
      session_id: "copilot:s1",
      tool_name: "edit",
      tool_input: { filePath: "a.txt" },
    }), {
      ctx: {
        isAgentPermissionsEnabled: (agentId) => agentId !== "copilot-cli",
      },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
  });

  it("returns no-decision for headless Copilot sessions before auto-pilot can allow", async () => {
    const sessionId = "copilot:headless";
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "copilot-cli",
      hook_source: "codex-official",
      codex_session_role: "subagent",
      codex_originator: "codex-tui",
      session_id: sessionId,
      tool_name: "edit",
      tool_input: { filePath: "a.txt" },
    }), {
      ctx: {
        sessions: new Map([[localSessionKey(sessionId), { agentId: "copilot-cli", headless: true }]]),
      },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.deepStrictEqual(res.recorder.map((entry) => entry.outcome).filter(Boolean), ["accepted"]);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
    assert.deepStrictEqual(res.ctx.calls.addPendingPermission, []);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, []);
  });

  it("pushes a Copilot permission entry with isCopilotCli=true and shows the bubble", async () => {
    const sessionId = "copilot:01HQABCD";
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "copilot-cli",
      session_id: sessionId,
      tool_name: "edit",
      tool_input: { filePath: "src/a.ts", newString: "x", oldString: "" },
      tool_use_id: "tool-1",
      source_pid: 1234,
      agent_pid: 1234,
      pid_chain: [9999, 1234, -1],
      cwd: "D:/repo",
      host: "devbox",
    }));

    assert.strictEqual(res.statusCode, null);
    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    const entry = res.ctx.pendingPermissions[0];
    assert.strictEqual(entry.res, res);
    assert.strictEqual(entry.sessionId, localSessionKey(sessionId));
    assert.strictEqual(entry.agentId, "copilot-cli");
    assert.strictEqual(entry.isCopilotCli, true);
    assert.strictEqual(entry.toolName, "edit");
    assert.strictEqual(entry.toolUseId, "tool-1");
    assert.strictEqual(entry.sourcePid, 1234);
    assert.strictEqual(entry.agentPid, 1234);
    assert.deepStrictEqual(entry.pidChain, [9999, 1234]);
    assert.strictEqual(entry.cwd, "D:/repo");
    assert.strictEqual(entry.host, "devbox");
    assert.deepStrictEqual(res.ctx.calls.updateSession, [[
      localSessionKey(sessionId),
      "notification",
      "PermissionRequest",
      {
        agentId: "copilot-cli",
        sourcePid: 1234,
        agentPid: 1234,
        pidChain: [9999, 1234],
        cwd: "D:/repo",
        host: "devbox",
        profileId: "local",
        rawSessionId: sessionId,
        sessionAutomationIdentity: {
          eligible: false,
          reason: "session-lifecycle-not-authoritative",
        },
      },
    ]]);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, [entry]);
    assert.deepStrictEqual(res.ctx.calls.addPendingPermission, [entry]);
    assert.deepStrictEqual(res.recorder.map((item) => item.outcome).filter(Boolean), ["accepted"]);
  });

  it("does NOT start remote approval for Copilot (v1 excludes Telegram)", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "copilot-cli",
      session_id: "copilot:s1",
      tool_name: "edit",
      tool_input: { filePath: "a.txt" },
    }));

    assert.strictEqual(res.statusCode, null);
    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, []);
  });

  it("recovers via 204 when the Copilot bubble fails to construct", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "copilot-cli",
      session_id: "copilot:s1",
      tool_name: "edit",
      tool_input: { filePath: "a.txt" },
    }), {
      ctx: {
        showPermissionBubble: () => {
          throw new Error("no window");
        },
      },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.removePendingPermission.map((item) => item.reason), ["copilot-bubble-failed"]);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, []);
  });

  it("resolves Copilot abort as no-decision (NOT deny) when the connection closes", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "copilot-cli",
      session_id: "copilot:s1",
      tool_name: "edit",
      tool_input: { filePath: "a.txt" },
    }));

    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    const entry = res.ctx.pendingPermissions[0];
    res.emit("close");

    assert.strictEqual(res.ctx.calls.resolved.length, 1);
    assert.strictEqual(res.ctx.calls.resolved[0].entry, entry);
    assert.strictEqual(res.ctx.calls.resolved[0].behavior, "no-decision");
  });

  it("routes Copilot permissions by hook_source when agent_id is missing", async () => {
    const res = await callPermissionPost(JSON.stringify({
      hook_source: "copilot-hook",
      session_id: "copilot:s1",
      tool_name: "edit",
      tool_input: { filePath: "a.txt" },
    }));

    assert.strictEqual(res.statusCode, null);
    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    const entry = res.ctx.pendingPermissions[0];
    assert.strictEqual(entry.agentId, "copilot-cli");
    assert.strictEqual(entry.isCopilotCli, true);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, []);
  });

  // ── Hermes Agent branch ──
  // Hermes permissions behave like Copilot: every Clawd fallback (DND /
  // disabled / subgate / bubble failure / abort) emits 204 so the Hermes
  // plugin falls back to its native clarify or terminal-based approval.

  it("returns no-decision for Hermes DND fallback", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "hermes",
      session_id: "hermes:s1",
      tool_name: "execute_bash",
      tool_input: { command: "rm -rf /tmp/test" },
    }), {
      ctx: { doNotDisturb: true },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.deepStrictEqual(res.recorder.map((entry) => entry.outcome).filter(Boolean), ["dnd"]);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, []);
  });

  it("returns no-decision when the Hermes agent master switch is off", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "hermes",
      session_id: "hermes:s1",
      tool_name: "execute_bash",
      tool_input: { command: "rm -rf /tmp/test" },
    }), {
      ctx: {
        isAgentEnabled: (agentId) => agentId !== "hermes",
      },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.deepStrictEqual(res.recorder.map((entry) => entry.outcome).filter(Boolean), ["disabled"]);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
  });

  it("returns no-decision when the global permission bubble gate is off (Hermes)", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "hermes",
      session_id: "hermes:s1",
      tool_name: "execute_bash",
      tool_input: { command: "rm -rf /tmp/test" },
    }), {
      ctx: { hideBubbles: true },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.deepStrictEqual(res.recorder.map((entry) => entry.outcome).filter(Boolean), ["accepted"]);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
  });

  it("returns no-decision when the per-agent Hermes permission subgate is off", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "hermes",
      session_id: "hermes:s1",
      tool_name: "execute_bash",
      tool_input: { command: "rm -rf /tmp/test" },
    }), {
      ctx: {
        isAgentPermissionsEnabled: (agentId) => agentId !== "hermes",
      },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
  });

  it("returns no-decision for headless Hermes sessions before auto-pilot can allow", async () => {
    const sessionId = "hermes:headless";
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "hermes",
      hook_source: "codex-official",
      codex_session_role: "subagent",
      codex_originator: "codex-tui",
      session_id: sessionId,
      tool_name: "execute_bash",
      tool_input: { command: "rm -rf /tmp/test" },
    }), {
      ctx: {
        sessions: new Map([[localSessionKey(sessionId), { agentId: "hermes", headless: true }]]),
      },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.deepStrictEqual(res.recorder.map((entry) => entry.outcome).filter(Boolean), ["accepted"]);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
    assert.deepStrictEqual(res.ctx.calls.addPendingPermission, []);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, []);
  });

  it("pushes a Hermes permission entry with isHermes=true and full metadata", async () => {
    const sessionId = "hermes:01HQABCD";
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "hermes",
      session_id: sessionId,
      tool_name: "execute_bash",
      tool_input: { command: "rm -rf /tmp/test" },
      tool_use_id: "tool-1",
      source_pid: 1234,
      agent_pid: 1234,
      pid_chain: [9999, 1234, -1],
      cwd: "/home/user/repo",
      editor: "cursor",
    }));

    assert.strictEqual(res.statusCode, null);
    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    const entry = res.ctx.pendingPermissions[0];
    assert.strictEqual(entry.res, res);
    assert.strictEqual(entry.sessionId, localSessionKey(sessionId));
    assert.strictEqual(entry.agentId, "hermes");
    assert.strictEqual(entry.isHermes, true);
    assert.strictEqual(entry.toolName, "execute_bash");
    assert.strictEqual(entry.toolUseId, "tool-1");
    assert.strictEqual(entry.sourcePid, 1234);
    assert.strictEqual(entry.agentPid, 1234);
    assert.deepStrictEqual(entry.pidChain, [9999, 1234]);
    assert.strictEqual(entry.cwd, "/home/user/repo");
    assert.strictEqual(entry.editor, "cursor");
    assert.deepStrictEqual(res.ctx.calls.updateSession, [[
      localSessionKey(sessionId),
      "notification",
      "PermissionRequest",
      {
        agentId: "hermes",
        sourcePid: 1234,
        agentPid: 1234,
        pidChain: [9999, 1234],
        cwd: "/home/user/repo",
        editor: "cursor",
        profileId: "local",
        rawSessionId: sessionId,
        sessionAutomationIdentity: {
          eligible: false,
          reason: "session-lifecycle-not-authoritative",
        },
      },
    ]]);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, [entry]);
    assert.deepStrictEqual(res.ctx.calls.addPendingPermission, [entry]);
    assert.deepStrictEqual(res.recorder.map((item) => item.outcome).filter(Boolean), ["accepted"]);
  });

  it("handles Hermes clarify tool as an elicitation entry", async () => {
    const sessionId = "hermes:clarify-s1";
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "hermes",
      session_id: sessionId,
      tool_name: "clarify",
      tool_input: { questions: [{ question: "Which approach?", options: [{ label: "A" }, { label: "B" }] }] },
      cwd: "/home/user/repo",
      agent_pid: 5678,
    }));

    assert.strictEqual(res.statusCode, null);
    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    const entry = res.ctx.pendingPermissions[0];
    assert.strictEqual(entry.agentId, "hermes");
    assert.strictEqual(entry.isHermes, true);
    assert.strictEqual(entry.isElicitation, true);
    assert.strictEqual(entry.toolName, "clarify");
    // updateSession should be called with "Elicitation" kind, not "PermissionRequest"
    assert.deepStrictEqual(res.ctx.calls.updateSession, [[
      localSessionKey(sessionId),
      "notification",
      "Elicitation",
      {
        agentId: "hermes",
        cwd: "/home/user/repo",
        agentPid: 5678,
        profileId: "local",
        rawSessionId: sessionId,
        sessionAutomationIdentity: {
          eligible: false,
          reason: "session-lifecycle-not-authoritative",
        },
      },
    ]]);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, [entry]);
    assert.deepStrictEqual(res.ctx.calls.addPendingPermission, [entry]);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, [entry]);
  });

  it("returns 204 so the Hermes plugin blocks and asks the user to retry when the bubble fails", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "hermes",
      session_id: "hermes:s1",
      tool_name: "execute_bash",
      tool_input: { command: "rm -rf /tmp/test" },
    }), {
      ctx: {
        showPermissionBubble: () => {
          throw new Error("no window");
        },
      },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.removePendingPermission.map((item) => item.reason), ["hermes-bubble-failed"]);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, []);
  });

  it("resolves Hermes abort as no-decision when the connection closes", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "hermes",
      session_id: "hermes:s1",
      tool_name: "execute_bash",
      tool_input: { command: "rm -rf /tmp/test" },
    }));

    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    const entry = res.ctx.pendingPermissions[0];
    res.emit("close");

    assert.strictEqual(res.ctx.calls.resolved.length, 1);
    assert.strictEqual(res.ctx.calls.resolved[0].entry, entry);
    assert.strictEqual(res.ctx.calls.resolved[0].behavior, "no-decision");
  });

  // ── DeepSeek Harness branch ──

  it("creates an independent DSH approval entry with no Claude response vocabulary", async () => {
    const rawSessionId = "deepseek-harness:session-1";
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "deepseek-harness",
      hook_source: "dsh-plugin",
      session_id: rawSessionId,
      tool_name: "execute_shell",
      tool_use_id: "call-1",
      tool_input: { command: "must-not-cross-the-public-contract" },
      reason: `  Run the formatter\u0000 safely\r\n${"x".repeat(600)}`,
      source_pid: 111,
      agent_pid: 222,
      pid_chain: [111, 222],
      cwd: "C:/repo",
    }));
    assert.strictEqual(res.statusCode, null);
    assert.strictEqual(res.destroyed, false);
    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    const entry = res.ctx.pendingPermissions[0];
    assert.strictEqual(entry.agentId, "deepseek-harness");
    assert.strictEqual(entry.isDsh, true);
    assert.strictEqual(entry.sessionId, localSessionKey(rawSessionId));
    assert.strictEqual(entry.toolName, "execute_shell");
    assert.strictEqual(entry.toolUseId, "call-1");
    assert.deepStrictEqual(Object.keys(entry.toolInput), ["description"]);
    assert.match(entry.toolInput.description, /^Run the formatter safely /);
    assert.ok(entry.toolInput.description.length <= 500);
    assert.doesNotMatch(entry.toolInput.description, /[\u0000-\u001F\u007F-\u009F]/);
    assert.strictEqual(JSON.stringify(entry.toolInput).includes("must-not-cross"), false);
    assert.deepStrictEqual(entry.suggestions, []);
    assert.deepStrictEqual(entry.sessionAutomationIdentity, {
      eligible: false,
      reason: "automation-not-audited",
    });
    assert.deepStrictEqual(res.ctx.calls.sendPermissionResponse, []);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, [entry]);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, [entry]);
  });

  it("carries the desktop marker into the DSH permission record only for bridge-local traffic", async () => {
    const base = {
      agent_id: "deepseek-harness",
      hook_source: "dsh-plugin",
      session_id: "deepseek-harness:carrier",
      tool_name: "execute_shell",
      tool_input: {},
      dsh_carrier: "desktop",
    };

    const local = await callPermissionPost(JSON.stringify(base));
    assert.strictEqual(local.ctx.calls.updateSession[0][3].dshCarrier, "desktop");
    assert.strictEqual(local.ctx.pendingPermissions[0].dshCarrier, "desktop");

    const web = await callPermissionPost(JSON.stringify({ ...base, dsh_carrier: "web" }));
    assert.strictEqual(web.ctx.calls.updateSession[0][3].dshCarrier, undefined);
    assert.strictEqual(web.ctx.pendingPermissions[0].dshCarrier, undefined);

    const foreignSource = await callPermissionPost(JSON.stringify({ ...base, hook_source: "external" }));
    assert.strictEqual(foreignSource.ctx.calls.updateSession[0][3].dshCarrier, undefined);

    const remote = await callPermissionPost(JSON.stringify(base), {
      options: { remoteProfile: { profileId: "remote-1", displayHost: "remote-host" } },
    });
    assert.strictEqual(remote.ctx.calls.updateSession[0][3].dshCarrier, undefined);

    const wsl = await callPermissionPost(JSON.stringify({ ...base, wsl_distro: "Ubuntu" }));
    assert.strictEqual(wsl.ctx.calls.updateSession[0][3].dshCarrier, undefined);
  });

  it("leaves DSH ask_user_question with the native provider", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "deepseek-harness",
      session_id: "deepseek-harness:q1",
      tool_name: "ask_user_question",
      tool_input: { questions: [{ id: "q1", question: "Continue?" }] },
    }));
    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
    assert.deepStrictEqual(res.recorder.map((entry) => entry.outcome).filter(Boolean), ["unsupported"]);
  });

  it("returns DSH no-decision for DND, headless, disabled, and the per-agent gate", async () => {
    const cases = [
      { ctx: { doNotDisturb: true }, outcome: "dnd" },
      { extra: { headless: true }, outcome: "accepted" },
      { ctx: { isAgentEnabled: (agentId) => agentId !== "deepseek-harness" }, outcome: "disabled" },
      { ctx: { isAgentPermissionsEnabled: (agentId) => agentId !== "deepseek-harness" }, outcome: "accepted" },
    ];
    for (const testCase of cases) {
      const res = await callPermissionPost(JSON.stringify({
        agent_id: "deepseek-harness",
        session_id: "deepseek-harness:fallback",
        tool_name: "execute_shell",
        tool_input: {},
        ...(testCase.extra || {}),
      }), { ctx: testCase.ctx || {} });
      assert.strictEqual(res.statusCode, 204, testCase.outcome);
      assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID, testCase.outcome);
      assert.deepStrictEqual(res.ctx.pendingPermissions, [], testCase.outcome);
      assert.deepStrictEqual(res.ctx.calls.sendPermissionResponse, [], testCase.outcome);
      assert.deepStrictEqual(res.recorder.map((entry) => entry.outcome).filter(Boolean), [testCase.outcome]);
    }
  });

  it("routes DSH to remote-only approval when local bubbles are off, but never crosses a disabled agent gate", async () => {
    const remoteCalls = [];
    const remote = await callPermissionPost(JSON.stringify({
      agent_id: "deepseek-harness",
      session_id: "deepseek-harness:remote",
      tool_name: "execute_shell",
      tool_input: {},
      reason: "Needs a visible remote explanation",
    }), {
      ctx: {
        hideBubbles: true,
        maybeStartRemoteApproval(entry) { remoteCalls.push(entry); return true; },
      },
    });
    assert.strictEqual(remote.statusCode, null);
    assert.strictEqual(remote.ctx.pendingPermissions.length, 1);
    assert.strictEqual(remote.ctx.pendingPermissions[0].remoteOnly, true);
    assert.strictEqual(remote.ctx.pendingPermissions[0].isDsh, true);
    assert.strictEqual(remoteCalls.length, 1);
    assert.deepStrictEqual(remoteCalls[0].toolInput, {
      description: "Needs a visible remote explanation",
    });

    const blockedCalls = [];
    const blocked = await callPermissionPost(JSON.stringify({
      agent_id: "deepseek-harness",
      session_id: "deepseek-harness:blocked",
      tool_name: "execute_shell",
      tool_input: {},
    }), {
      ctx: {
        hideBubbles: true,
        isAgentPermissionsEnabled: () => false,
        maybeStartRemoteApproval(entry) { blockedCalls.push(entry); return true; },
      },
    });
    assert.strictEqual(blocked.statusCode, 204);
    assert.deepStrictEqual(blockedCalls, []);
    assert.deepStrictEqual(blocked.ctx.pendingPermissions, []);
  });

  it("returns DSH no-decision and removes the pending entry when bubble creation fails", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "deepseek-harness",
      session_id: "deepseek-harness:bubble-fail",
      tool_name: "execute_shell",
      tool_input: {},
    }), {
      ctx: { showPermissionBubble() { throw new Error("no window"); } },
    });
    assert.strictEqual(res.statusCode, 204);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.removePendingPermission.map((item) => item.reason), ["dsh-bubble-failed"]);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, []);
  });

  it("returns DSH no-decision without enqueue when the session update fails", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "deepseek-harness",
      session_id: "deepseek-harness:update-fail",
      tool_name: "execute_shell",
      tool_input: {},
    }), {
      ctx: { updateSession() { throw new Error("state unavailable"); } },
    });
    assert.strictEqual(res.statusCode, 204);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.addPendingPermission, []);
    assert.deepStrictEqual(res.ctx.calls.removePendingPermission.map((item) => item.reason), [
      "dsh-update-session-failed",
    ]);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, []);
  });
});

// ── Claude Code subagent requests (#451) ──
// CC ≥ 2.1.x stamps PermissionRequest hook input with agent_id (per-instance
// subagent uuid) + agent_type when the request fires from inside a Task
// subagent. resolveHookAgentId normalizes that to claude-code, and the
// per-agent subagent sub-gate decides whether to bubble or drop the
// connection (CC terminal fallback).
describe("server-route-permission Windows B1a Codex metadata", () => {
  const generation = "permission-route-generation";
  const headers = {
    [CLAWD_HOOK_PID_HEADER.toLowerCase()]: "7654",
    [CLAWD_PROCESS_INSTANCE_HEADER.toLowerCase()]: generation,
  };
  const runtime = (mode) => ({
    version: 1,
    instanceGeneration: generation,
    agents: { codex: mode },
  });
  const body = (extra = {}) => JSON.stringify({
    agent_id: "codex",
    hook_source: "codex-official",
    hook_event_name: "PermissionRequest",
    session_id: "codex:b1a-permission",
    tool_name: "Shell",
    tool_input: { command: "echo ok" },
    source_pid: 11,
    agent_pid: 12,
    pid_chain: [11, 12],
    ...extra,
  });

  it("replaces bubble and transient-session focus with the fresh walk", async () => {
    let resolverCalls = 0;
    const res = await callPermissionPost(body(), {
      headers,
      options: {
        isWinHost: true,
        windowsProcessChainRuntime: runtime("b1a-authoritative"),
        resolveWindowsProcessMetadata: ({ agentId, hookPid, preferAgentPid }) => {
          resolverCalls++;
          assert.deepStrictEqual({ agentId, hookPid, preferAgentPid }, {
            agentId: "codex",
            hookPid: 7654,
            preferAgentPid: false,
          });
          return {
            status: "ok",
            sourcePid: 101,
            agentPid: 202,
            pidChain: [101, 202, 303],
            editor: null,
          };
        },
      },
    });

    assert.strictEqual(resolverCalls, 1);
    const entry = res.ctx.pendingPermissions[0];
    assert.strictEqual(entry.sourcePid, 101);
    assert.strictEqual(entry.agentPid, 202);
    assert.deepStrictEqual(entry.pidChain, [101, 202, 303]);
    const opts = res.ctx.calls.updateSession[0][3];
    assert.strictEqual(opts.sourcePid, 101);
    assert.strictEqual(opts.agentPid, 202);
    assert.deepStrictEqual(opts.pidChain, [101, 202, 303]);
    assert.strictEqual(opts.replaceProcessMetadata, true);
  });

  it("persists an authoritative unavailable result as an explicit clear", async () => {
    const res = await callPermissionPost(body(), {
      headers,
      options: {
        isWinHost: true,
        windowsProcessChainRuntime: runtime("b1a-authoritative"),
        resolveWindowsProcessMetadata: () => ({ status: "unavailable", reason: "access-denied" }),
      },
    });

    const entry = res.ctx.pendingPermissions[0];
    assert.strictEqual(entry.sourcePid, null);
    assert.strictEqual(entry.agentPid, null);
    assert.strictEqual(entry.pidChain, null);
    const opts = res.ctx.calls.updateSession[0][3];
    assert.strictEqual(opts.sourcePid, null);
    assert.strictEqual(opts.agentPid, null);
    assert.strictEqual(opts.pidChain, null);
    assert.strictEqual(opts.replaceProcessMetadata, true);
  });

  it("also resolves before native-mode updateSession and preserves no-decision", async () => {
    const res = await callPermissionPost(body(), {
      headers,
      ctx: { isCodexPermissionInterceptEnabled: () => false },
      options: {
        isWinHost: true,
        windowsProcessChainRuntime: runtime("b1a-authoritative"),
        resolveWindowsProcessMetadata: () => ({
          status: "ok",
          sourcePid: 401,
          agentPid: 402,
          pidChain: [401, 402],
          editor: null,
        }),
      },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.ctx.pendingPermissions.length, 0);
    const opts = res.ctx.calls.updateSession[0][3];
    assert.strictEqual(opts.sourcePid, 401);
    assert.strictEqual(opts.replaceProcessMetadata, true);
    assert.strictEqual(opts.transientPermissionEvent, true);
  });

  it("does not resolve on DND/headless/disabled no-decision short circuits", async () => {
    const variants = [
      { ctx: { doNotDisturb: true }, extra: {} },
      { ctx: {}, extra: { headless: true } },
      { ctx: { isAgentEnabled: () => false }, extra: {} },
    ];
    for (const variant of variants) {
      let resolverCalls = 0;
      const res = await callPermissionPost(body(variant.extra), {
        headers,
        ctx: variant.ctx,
        options: {
          isWinHost: true,
          windowsProcessChainRuntime: runtime("b1a-authoritative"),
          resolveWindowsProcessMetadata: () => { resolverCalls++; return { status: "ok" }; },
        },
      });
      assert.strictEqual(resolverCalls, 0);
      assert.strictEqual(res.statusCode, 204);
    }
  });

  it("keeps shadow metadata legacy-authoritative and records parity", async () => {
    const records = [];
    const res = await callPermissionPost(body({ editor: "code" }), {
      headers,
      options: {
        isWinHost: true,
        windowsProcessChainRuntime: runtime("shadow"),
        resolveWindowsProcessMetadata: () => ({
          status: "ok",
          sourcePid: 21,
          agentPid: 22,
          pidChain: [21, 22],
          editor: "code",
        }),
        recordWindowsProcessChainShadow: (record) => records.push(record),
      },
    });

    assert.strictEqual(res.ctx.pendingPermissions[0].sourcePid, 11);
    assert.strictEqual(res.ctx.calls.updateSession[0][3].replaceProcessMetadata, undefined);
    assert.strictEqual(records.length, 1);
    assert.strictEqual(records[0].comparison.all, false);
    assert.strictEqual(records[0].comparison.editor, true);
    assert.deepStrictEqual(records[0].legacyMetadata, {
      sourcePid: 11, agentPid: 12, pidChain: [11, 12], editor: "code",
    });
    assert.deepStrictEqual(records[0].candidateMetadata, {
      sourcePid: 21, agentPid: 22, pidChain: [21, 22], editor: "code",
    });
  });

  it("drops an unrecognized legacy editor before permission shadow comparison", async () => {
    const records = [];
    await callPermissionPost(body({ editor: "notepad" }), {
      headers,
      options: {
        isWinHost: true,
        windowsProcessChainRuntime: runtime("shadow"),
        resolveWindowsProcessMetadata: () => ({
          status: "ok",
          sourcePid: 11,
          agentPid: 12,
          pidChain: [11, 12],
          editor: null,
        }),
        recordWindowsProcessChainShadow: (record) => records.push(record),
      },
    });
    assert.strictEqual(records[0].legacyMetadata.editor, null);
    assert.strictEqual(records[0].comparison.editor, true);
  });

  it("uses agentPid as the Codex Desktop source and rejects mismatched generations", async () => {
    let preferAgentPid = null;
    const desktop = await callPermissionPost(body({ codex_originator: "codex_work_desktop" }), {
      headers,
      options: {
        isWinHost: true,
        windowsProcessChainRuntime: runtime("b1a-authoritative"),
        resolveWindowsProcessMetadata: (request) => {
          preferAgentPid = request.preferAgentPid;
          return { status: "ok", sourcePid: 99, agentPid: 99, pidChain: [99], editor: null };
        },
      },
    });
    assert.strictEqual(preferAgentPid, true);
    assert.strictEqual(desktop.ctx.pendingPermissions[0].sourcePid, 99);

    let mismatchCalls = 0;
    const mismatch = await callPermissionPost(body(), {
      headers: {
        [CLAWD_HOOK_PID_HEADER.toLowerCase()]: "7654",
        [CLAWD_PROCESS_INSTANCE_HEADER.toLowerCase()]: "old-generation",
      },
      options: {
        isWinHost: true,
        windowsProcessChainRuntime: runtime("b1a-authoritative"),
        resolveWindowsProcessMetadata: () => { mismatchCalls++; return { status: "ok" }; },
      },
    });
    assert.strictEqual(mismatchCalls, 0);
    assert.strictEqual(mismatch.ctx.pendingPermissions[0].sourcePid, 11);
  });
});

describe("server-route-permission local Codex profile routing", () => {
  it("PR #1196 follow-up: Auto checks the extra profile home before and after review", async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-codex-auto-homes-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const savedHome = process.env.CODEX_HOME;
    t.after(() => {
      if (savedHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = savedHome;
    });
    process.env.CODEX_HOME = "relative-home";
    const profiles = normalizeCodexProfileConfig({
      profiles: [{ id: "company", label: "Company", home: path.join(home, "company") }],
    }, { home, env: process.env });
    const uuid = "aaaaaaaa-1111-4111-8111-111111111111";
    const rawSessionId = `codex:${uuid}`;
    const request = (profile, reviewer) => {
      const sessions = path.join(profile.home, "sessions");
      fs.mkdirSync(sessions, { recursive: true });
      const transcript = path.join(sessions, `rollout-${uuid}.jsonl`);
      fs.writeFileSync(transcript, [
        { type: "session_meta", payload: { id: uuid } },
        { type: "turn_context", payload: { turn_id: "A", approvals_reviewer: reviewer, approval_policy: "on-request" } },
      ].map((record) => JSON.stringify(record) + "\n").join(""));
      return JSON.stringify({
        agent_id: "codex", hook_source: "codex-official", session_id: rawSessionId,
        turn_id: "A", transcript_path: transcript, permission_mode: "default",
        tool_name: "Bash", tool_input: { command: "echo test" },
      });
    };
    const ctx = { getCodexProfiles: () => profiles, getCodexPermissionMode: () => "auto" };
    const marker = path.join(home, "reviewed");
    const reviewed = await callPermissionPost(request(profiles[1], "user"), {
      ctx: {
        ...ctx,
        getPermissionAutomationMode: () => "auto-tools",
        getPermissionReviewConfig: () => ({
          command: [process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "done")`],
          timeoutMs: 5000,
        }),
      },
    });
    assert.notStrictEqual(reviewed.statusCode, 204, "the extra profile's human reviewer can enter review");
    await waitForRoute(() => reviewed.ctx.pendingPermissions.length > 0 || reviewed.statusCode === 204,
      "Codex review did not settle");
    assert.strictEqual(fs.existsSync(marker), true);
    assert.strictEqual(reviewed.ctx.pendingPermissions[0]?.sessionId,
      codexProfileIdentity(rawSessionId, profiles[1]).sessionId);

    const invalidated = request(profiles[1], "user");
    const transcript = JSON.parse(invalidated).transcript_path;
    const latestTurnContext = JSON.stringify({ type: "turn_context", payload: {
      turn_id: "A", approvals_reviewer: "auto_review", approval_policy: "on-request",
    } }) + "\n";
    const rechecked = await callPermissionPost(invalidated, {
      ctx: {
        ...ctx,
        getPermissionAutomationMode: () => "auto-tools",
        getPermissionReviewConfig: () => ({
          command: [process.execPath, "-e",
            `require("node:fs").appendFileSync(${JSON.stringify(transcript)}, ${JSON.stringify(latestTurnContext)})`],
          timeoutMs: 5000,
        }),
      },
    });
    await waitForRoute(() => rechecked.ctx.pendingPermissions.length > 0 || rechecked.statusCode === 204,
      "Codex review did not settle after the reviewer changed");
    assert.ok(fs.readFileSync(transcript, "utf8").endsWith(latestTurnContext));
    assert.strictEqual(rechecked.statusCode, 204);
    assert.strictEqual(rechecked.ctx.pendingPermissions.length, 0);

    for (const [profile, reviewer] of [[profiles[0], "user"], [profiles[1], "auto_review"]]) {
      const native = await callPermissionPost(request(profile, reviewer), { ctx });
      assert.strictEqual(native.statusCode, 204);
      assert.strictEqual(native.ctx.pendingPermissions.length, 0);
    }
  });

  it("retains native default permission handling when config is missing or invalid", async () => {
    const os = require("node:os");
    const path = require("node:path");
    const home = path.join(os.tmpdir(), "clawd-default-codex-route");
    const rawSessionId = "codex:default-permission-key";
    const body = JSON.stringify({
      agent_id: "codex",
      hook_source: "codex-official",
      hook_event_name: "PermissionRequest",
      session_id: rawSessionId,
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    });
    for (const config of [null, { profiles: [{ id: "../bad", label: "Bad", home: home }] }]) {
      const profiles = normalizeCodexProfileConfig(config, { home, env: {} });
      assert.equal(profiles.length, 1);
      const response = await callPermissionPost(body, {
        ctx: { getCodexProfiles: () => profiles },
      });
      assert.equal(response.ctx.calls.updateSession[0][0], localSessionKey(rawSessionId));
      assert.equal(response.ctx.calls.updateSession[0][3].profileId, "local");
      assert.equal(response.ctx.calls.updateSession[0][3].codexProfileId, undefined);
      assert.equal(response.ctx.pendingPermissions.length, 1,
        "default Codex requests still enter Clawd's permission handling");
      assert.equal(response.ctx.pendingPermissions[0].sessionId, localSessionKey(rawSessionId));
      assert.notEqual(response.statusCode, 204, "invalid extra config must not trigger native fallback");
    }
  });

  it("PR #1196 follow-up: routes Codex permissions by rollout directory and defaults without one", async () => {
    const os = require("node:os");
    const path = require("node:path");
    const home = path.join(os.tmpdir(), "clawd-codex-permission-profiles");
    const defaultHome = path.join(home, ".codex");
    const companyHome = path.join(home, "company-codex");
    const profiles = normalizeCodexProfileConfig({
      profiles: [{ id: "company", label: "Company", home: companyHome }],
    }, { home, env: {} });
    const rawSessionId = "codex:shared-permission-id";
    const base = {
      agent_id: "codex",
      hook_source: "codex-official",
      hook_event_name: "PermissionRequest",
      session_id: rawSessionId,
      transcript_path: path.join(companyHome, "sessions", "rollout.jsonl"),
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    };
    const personal = await callPermissionPost(JSON.stringify({
      ...base,
      transcript_path: path.join(defaultHome, "sessions", "personal.jsonl"),
    }), { ctx: { getCodexProfiles: () => profiles } });
    assert.equal(personal.ctx.calls.updateSession[0][0], localSessionKey(rawSessionId));
    assert.equal(Object.hasOwn(personal.ctx.calls.updateSession[0][3], "codexProfileId"), false);

    const company = await callPermissionPost(JSON.stringify(base), {
      ctx: { getCodexProfiles: () => profiles },
    });
    const companyId = codexProfileIdentity(rawSessionId, profiles[1]).sessionId;
    assert.equal(company.ctx.calls.updateSession[0][0], companyId);
    assert.equal(company.ctx.calls.updateSession[0][3].codexProfileId, "company");
    assert.equal(company.ctx.calls.updateSession[0][3].codexProfileLabel, "Company");
    assert.equal(company.ctx.pendingPermissions[0].sessionId, companyId);

    for (const [configured, transcript] of [
      [profiles, undefined], [profiles.slice(0, 1), undefined], [profiles.slice(0, 1), "relative.jsonl"],
    ]) {
      const result = await callPermissionPost(JSON.stringify({ ...base, transcript_path: transcript }), {
        ctx: { getCodexProfiles: () => configured },
      });
      assert.equal(result.ctx.pendingPermissions[0].sessionId, localSessionKey(rawSessionId));
      assert.equal(result.ctx.calls.updateSession[0][0], localSessionKey(rawSessionId));
      assert.equal(Object.hasOwn(result.ctx.calls.updateSession[0][3], "codexProfileId"), false);
    }
  });
});

describe("server-route-permission POST — CC subagent requests (#451)", () => {
  const SUBAGENT_UUID = "0199f2c5-1bb8-7892-9e3b-1d6f4a1c2b3d";

  function subagentBody(overrides = {}) {
    return JSON.stringify({
      agent_id: SUBAGENT_UUID,
      agent_type: "code-reviewer",
      session_id: "sid",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      tool_use_id: "tool-1",
      ...overrides,
    });
  }

  it("bubbles a subagent permission under the claude-code identity by default", async () => {
    const res = await callPermissionPost(subagentBody());

    assert.strictEqual(res.statusCode, null);
    assert.strictEqual(res.destroyed, false);
    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    const entry = res.ctx.pendingPermissions[0];
    // Regression guard: the uuid used to leak into permEntry.agentId /
    // updateSession, mislabeling the session and dodging every per-agent gate.
    assert.strictEqual(entry.agentId, "claude-code");
    assert.strictEqual(entry.subagentId, SUBAGENT_UUID);
    assert.strictEqual(entry.subagentType, "code-reviewer");
    assert.deepStrictEqual(res.ctx.calls.updateSession, [[
      localSessionKey("sid"),
      "notification",
      "PermissionRequest",
      {
        agentId: "claude-code",
        profileId: "local",
        rawSessionId: "sid",
        sessionAutomationIdentity: {
          eligible: false,
          reason: "identity-verification-required",
        },
      },
    ]]);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, [entry]);
  });

  it("stamps main-thread CC entries with null subagent fields", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "claude-code",
      session_id: "sid",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    }));

    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    const entry = res.ctx.pendingPermissions[0];
    assert.strictEqual(entry.subagentId, null);
    assert.strictEqual(entry.subagentType, null);
  });

  for (const [label, toolName, toolInput] of [
    ["permission", "Bash", { command: "npm test" }],
    ["elicitation", "AskUserQuestion", { questions: [{ question: "Continue?" }] }],
  ]) {
    it(`records a disconnected Claude ${label} as no-decision, not a user denial`, async () => {
      const res = await callPermissionPost(JSON.stringify({
        agent_id: "claude-code",
        session_id: "sid-disconnect",
        tool_name: toolName,
        tool_input: toolInput,
      }));

      assert.strictEqual(res.ctx.pendingPermissions.length, 1);
      const entry = res.ctx.pendingPermissions[0];
      res.emit("close");
      assert.strictEqual(res.ctx.calls.resolved.length, 1);
      assert.strictEqual(res.ctx.calls.resolved[0].entry, entry);
      assert.strictEqual(res.ctx.calls.resolved[0].behavior, "no-decision");
      assert.strictEqual(res.ctx.calls.resolved[0].message, "Client disconnected");
      assert.deepStrictEqual(res.ctx.calls.resolved[0].options.disposition, {
        reason: "agent_gone",
        decided: false,
      });
    });
  }

  it("destroys the connection when the subagent sub-gate is off", async () => {
    const res = await callPermissionPost(subagentBody(), {
      ctx: {
        isAgentSubagentPermissionsEnabled: (agentId) => agentId !== "claude-code",
      },
    });

    assert.strictEqual(res.destroyed, true);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
    assert.deepStrictEqual(res.ctx.calls.maybeStartRemoteApproval, []);
    assert.deepStrictEqual(res.recorder.map((item) => item.outcome).filter(Boolean), ["accepted"]);
  });

  it("checks the subagent gate before the remote-only path", async () => {
    const remoteCalls = [];
    const res = await callPermissionPost(subagentBody(), {
      ctx: {
        hideBubbles: true,
        isAgentSubagentPermissionsEnabled: () => false,
        maybeStartRemoteApproval: (entry) => {
          remoteCalls.push(entry);
          return true;
        },
      },
    });

    assert.strictEqual(res.destroyed, true);
    assert.deepStrictEqual(remoteCalls, []);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
  });

  it("keeps bubbling main-thread requests while the subagent sub-gate is off", async () => {
    const res = await callPermissionPost(JSON.stringify({
      session_id: "sid",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    }), {
      ctx: {
        isAgentSubagentPermissionsEnabled: () => false,
      },
    });

    assert.strictEqual(res.statusCode, null);
    assert.strictEqual(res.destroyed, false);
    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    assert.strictEqual(res.ctx.pendingPermissions[0].agentId, "claude-code");
  });

  it("still bubbles subagent AskUserQuestion as elicitation when the sub-gate is off", async () => {
    const res = await callPermissionPost(subagentBody({
      tool_name: "AskUserQuestion",
      tool_input: { questions: [{ question: "Continue?" }] },
    }), {
      ctx: {
        isAgentSubagentPermissionsEnabled: () => false,
      },
    });

    assert.strictEqual(res.destroyed, false);
    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    const entry = res.ctx.pendingPermissions[0];
    assert.strictEqual(entry.isElicitation, true);
    assert.strictEqual(entry.agentId, "claude-code");
    assert.strictEqual(entry.subagentId, SUBAGENT_UUID);
  });

  it("still bubbles subagent ExitPlanMode when the sub-gate is off", async () => {
    const res = await callPermissionPost(subagentBody({
      tool_name: "ExitPlanMode",
      tool_input: { plan: "ship it" },
    }), {
      ctx: {
        isAgentSubagentPermissionsEnabled: () => false,
      },
    });

    assert.strictEqual(res.destroyed, false);
    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    assert.strictEqual(res.ctx.pendingPermissions[0].toolName, "ExitPlanMode");
  });

  it("handles a verbatim CC 2.1.169 subagent payload (live capture 2026-06-10)", async () => {
    // Captured from a real Claude Code 2.1.169 Task-subagent run via an
    // isolated PermissionRequest HTTP hook (paths anonymized). Ground truth
    // for the field shapes the #451 gate relies on: agent_id is a 17-hex
    // instance id (NOT a uuid), agent_type is the subagent type, and
    // session_id is the PARENT session's id.
    const realBody = {
      session_id: "0c2c2e1a-614f-4928-84bf-f4baf5e197f4",
      transcript_path: "/Users/tester/.claude/projects/-Users-tester-repo/0c2c2e1a-614f-4928-84bf-f4baf5e197f4.jsonl",
      cwd: "/Users/tester/repo",
      permission_mode: "default",
      agent_id: "a8fb8638225be89d4",
      agent_type: "general-purpose",
      hook_event_name: "PermissionRequest",
      tool_name: "Bash",
      tool_input: { command: "touch /tmp/cc451-proof.txt", description: "Create proof file" },
      permission_suggestions: [
        { type: "addDirectories", directories: ["/tmp"], destination: "session" },
        { type: "setMode", mode: "acceptEdits", destination: "session" },
      ],
    };

    const bubbled = await callPermissionPost(JSON.stringify(realBody));
    assert.strictEqual(bubbled.ctx.pendingPermissions.length, 1);
    const entry = bubbled.ctx.pendingPermissions[0];
    assert.strictEqual(entry.agentId, "claude-code");
    assert.strictEqual(entry.subagentId, "a8fb8638225be89d4");
    assert.strictEqual(entry.subagentType, "general-purpose");
    assert.strictEqual(entry.suggestions.length, 2);

    const suppressed = await callPermissionPost(JSON.stringify(realBody), {
      ctx: { isAgentSubagentPermissionsEnabled: () => false },
    });
    assert.strictEqual(suppressed.destroyed, true);
    assert.deepStrictEqual(suppressed.ctx.pendingPermissions, []);
  });

  it("lets the headless guard win over the subagent sub-gate (auto-deny, no destroy)", async () => {
    const res = await callPermissionPost(subagentBody(), {
      ctx: {
        sessions: new Map([[localSessionKey("sid"), { headless: true }]]),
        isAgentSubagentPermissionsEnabled: () => false,
      },
    });

    assert.strictEqual(res.destroyed, false);
    assert.deepStrictEqual(res.ctx.calls.sendPermissionResponse, [{
      behavior: "deny",
      message: "Non-interactive session; auto-denied",
    }]);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
  });

  it("lets PASSTHROUGH tools auto-allow before the subagent sub-gate", async () => {
    const res = await callPermissionPost(subagentBody({
      tool_name: "TaskList",
      tool_input: {},
    }), {
      ctx: {
        PASSTHROUGH_TOOLS: new Set(["TaskList"]),
        isAgentSubagentPermissionsEnabled: () => false,
      },
    });

    assert.strictEqual(res.destroyed, false);
    assert.deepStrictEqual(res.ctx.calls.sendPermissionResponse, [{
      behavior: "allow",
      message: undefined,
    }]);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
  });

  it("keeps CodeBuddy requests on the explicit identity, unaffected by the subagent sub-gate", async () => {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "codebuddy",
      session_id: "cb:sid",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    }), {
      ctx: {
        isAgentSubagentPermissionsEnabled: () => false,
      },
    });

    assert.strictEqual(res.destroyed, false);
    assert.strictEqual(res.ctx.pendingPermissions.length, 1);
    const entry = res.ctx.pendingPermissions[0];
    assert.strictEqual(entry.agentId, "codebuddy");
    assert.strictEqual(entry.subagentId, null);
    assert.strictEqual(entry.subagentType, null);
  });

  // CodeBuddy's HTTP PermissionRequest body has no agent_id (captured from
  // CodeBuddy Code 2.146 and 2.184). The managed hook names the sender in a
  // header, and the agent gate, entry stamp and decision policy follow it.
  describe("CodeBuddy body without agent_id", () => {
    const codebuddyBody = () => JSON.stringify({
      session_id: "cb-native-sid",
      hook_event_name: "PermissionRequest",
      tool_name: "Bash",
      tool_input: { command: "touch synthetic.txt" },
      client: "CLI",
      agent_type: "cli",
      permission_mode: "default",
    });
    const headers = { "x-clawd-agent-id": "codebuddy" };

    it("attributes the request to CodeBuddy when the header names it", async () => {
      const gates = [];
      const res = await callPermissionPost(codebuddyBody(), {
        headers,
        ctx: { isAgentEnabled: (agentId) => { gates.push(agentId); return agentId === "codebuddy"; } },
      });
      assert.strictEqual(res.destroyed, false);
      assert.deepStrictEqual(gates, ["codebuddy"]);
      assert.strictEqual(res.ctx.pendingPermissions.length, 1);
      assert.strictEqual(res.ctx.pendingPermissions[0].agentId, "codebuddy");
      assert.strictEqual(res.recorder[0].identity.agentId, "codebuddy");
    });

    it("follows the CodeBuddy gate, not the Claude Code gate", async () => {
      const res = await callPermissionPost(codebuddyBody(), {
        headers,
        ctx: { isAgentEnabled: (agentId) => agentId === "claude-code" },
      });
      assert.strictEqual(res.destroyed, true);
      assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    });

    it("still defaults to Claude Code without the header", async () => {
      const res = await callPermissionPost(codebuddyBody(), {
        ctx: { isAgentEnabled: (agentId) => agentId === "claude-code" },
      });
      assert.strictEqual(res.destroyed, false);
      assert.strictEqual(res.ctx.pendingPermissions[0].agentId, "claude-code");
    });

    it("lets the body override the header", async () => {
      const res = await callPermissionPost(JSON.stringify({
        ...JSON.parse(codebuddyBody()),
        agent_id: "claude-code",
      }), { headers });
      assert.strictEqual(res.ctx.pendingPermissions[0].agentId, "claude-code");
    });
  });

  it("applies the per-agent permission subgate to subagent requests (uuid no longer dodges it)", async () => {
    const res = await callPermissionPost(subagentBody(), {
      ctx: {
        isAgentPermissionsEnabled: (agentId) => agentId !== "claude-code",
      },
    });

    assert.strictEqual(res.destroyed, true);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.ctx.calls.showPermissionBubble, []);
  });

  it("applies the agent master switch to subagent requests (uuid no longer dodges it)", async () => {
    const res = await callPermissionPost(subagentBody(), {
      ctx: {
        isAgentEnabled: (agentId) => agentId !== "claude-code",
      },
    });

    assert.strictEqual(res.destroyed, true);
    assert.deepStrictEqual(res.ctx.pendingPermissions, []);
    assert.deepStrictEqual(res.recorder.map((item) => item.outcome).filter(Boolean), ["disabled"]);
  });
});

// The destructive-action reminder is decided in two places, and these lanes own
// the route's half: whether the *stamp* on the pending entry is derived from the
// accepted request. Whether a stamp then holds the request is the automation
// chokepoint's half, in test/permission-destructive-reminder.test.js.
describe("destructive-action reminder — the route stamps what it accepted", () => {
  const ADAPTERS = [
    { agentId: "claude-code", body: {} },
    { agentId: "codebuddy", body: {} },
    { agentId: "codex", body: { tool_input_description: "Run a generated command" } },
    { agentId: "qwen-code", body: {} },
    { agentId: "zcode", body: {} },
    { agentId: "copilot-cli", body: {} },
    { agentId: "hermes", body: {} },
  ];

  async function stampFor(agentId, extra, command) {
    const res = await callPermissionPost(JSON.stringify({
      agent_id: agentId,
      session_id: `${agentId}:reminder`,
      tool_name: "Bash",
      tool_input: { command },
      ...extra,
    }));
    assert.strictEqual(res.ctx.pendingPermissions.length, 1, agentId);
    return res.ctx.pendingPermissions[0].permissionReminder;
  }

  it("stamps a recognized destructive command on every permission adapter", async () => {
    for (const { agentId, body } of ADAPTERS) {
      assert.deepStrictEqual(
        await stampFor(agentId, body, "git push --force origin main"),
        { hold: true, tag: "force-push" },
        agentId
      );
    }
  });

  it("stamps nothing for an ordinary command", async () => {
    for (const { agentId, body } of ADAPTERS) {
      assert.strictEqual(await stampFor(agentId, body, "npm test"), null, agentId);
    }
  });

  it("stamps a deliberate exception as excused rather than as a hold", async () => {
    assert.deepStrictEqual(
      await stampFor("claude-code", {}, "git push --force-with-lease origin main"),
      { hold: false, tag: "force-push", exception: "force-with-lease" }
    );
    assert.deepStrictEqual(
      await stampFor("claude-code", {}, "npm publish --dry-run"),
      { hold: false, tag: "publish", exception: "dry-run" }
    );
  });

  it("fails closed on takeover regressions before an automatic allow can use the stamp", async () => {
    const cases = [
      ["psql -c --dry-run -c 'DROP TABLE users'", "db-destroy"],
      [
        `echo "$(git push --force-with-lease origin main && printf ')' && git reset --hard HEAD^)"`,
        "history-rewrite",
      ],
      [`echo "it's $(rm -rf /etc)"`, "file-delete"],
      ["git push --force-with-lease -fu origin main", "force-push"],
      ["rm -rf dist <&0 /etc", "file-delete"],
      [[...new Array(300).fill("x"), "&&", "rm", "-rf", "/etc"], "file-delete"],
      [["rm", "-rf", "/etc", 5], "scan-error"],
      [null, "scan-error"],
    ];
    for (const [command, tag] of cases) {
      assert.deepStrictEqual(
        await stampFor("claude-code", {}, command),
        { hold: true, tag },
        command
      );
    }
  });

  it("keeps an incomplete quote caused only by the scan budget as unmatched", async () => {
    assert.strictEqual(
      await stampFor("claude-code", {}, `echo "${"x".repeat(5000)}"`),
      null
    );
  });

  it("carries a view on every accepted request", async () => {
    // The invariant that matters is totality at runtime, not a source-text count.
    // An earlier version of this lane compared call counts against the display-view
    // helper; those counts stayed equal while the remote-only path spread neither,
    // so it could not see that a bubbles-disabled install had no reminder at all.
    const { NOT_INSPECTED_TAG } = require("../src/permission-reminder");
    for (const { agentId, body } of ADAPTERS) {
      const res = await callPermissionPost(JSON.stringify({
        agent_id: agentId,
        session_id: `${agentId}:reminder-total`,
        tool_name: "Bash",
        tool_input: { command: "git push --force origin main" },
        ...body,
      }));
      const [entry] = res.ctx.pendingPermissions;
      assert.ok(entry, agentId);
      assert.notStrictEqual(entry.permissionReminder, undefined, agentId);
      assert.notStrictEqual(entry.permissionReminder.tag, NOT_INSPECTED_TAG,
        `${agentId}: the safety net must be unreachable on a real path`);
      assert.deepStrictEqual(entry.permissionReminder, { hold: true, tag: "force-push" }, agentId);
    }
  });

  it("carries a view on the remote-only path too, where bubbles are disabled", async () => {
    // This is the path a reminder would otherwise miss entirely: with bubbles off
    // the entry is built by tryRemoteOnlyApproval from its own field list, and a
    // session grant resolves it through maybeAutoResolveSessionPermission without
    // a card ever existing. claude-code and codebuddy reach it AND are eligible for
    // an automatic allow, so an unstamped entry there is a silent miss.
    const { NOT_INSPECTED_TAG } = require("../src/permission-reminder");
    const bubblesOff = { ctx: { getBubblePolicy: () => ({ enabled: false, autoCloseMs: 0 }) } };
    const cases = [
      ["claude-code", {}, { hold: true, tag: "force-push" }],
      ["codebuddy", {}, { hold: true, tag: "force-push" }],
      ["zcode", {}, { hold: true, tag: "force-push" }],
      // DeepSeek Harness deliberately exposes no tool arguments, so there is
      // nothing to recognize -- but the view is still derived, which is what
      // distinguishes "inspected, no match" from "nobody looked".
      ["deepseek-harness", { reason: "run a generated command" }, null],
    ];
    for (const [agentId, extra, expected] of cases) {
      const res = await callPermissionPost(JSON.stringify({
        agent_id: agentId,
        session_id: `${agentId}:reminder-remote-only`,
        tool_name: "Bash",
        tool_input: { command: "git push --force origin main" },
        ...extra,
      }), bubblesOff);
      const [entry] = res.ctx.pendingPermissions;
      assert.ok(entry, `${agentId}: a remote-only request must still be pending`);
      assert.strictEqual(res.ctx.calls.showPermissionBubble.length, 0,
        `${agentId}: this arm must exercise the remote-only branch, not the ordinary one`);
      assert.notStrictEqual(entry.permissionReminder, undefined,
        `${agentId}: a remote-only entry must carry a view`);
      if (entry.permissionReminder) {
        assert.notStrictEqual(entry.permissionReminder.tag, NOT_INSPECTED_TAG, agentId);
      }
      assert.deepStrictEqual(entry.permissionReminder, expected, agentId);
    }
  });

  it("stamps from the accepted input, not from the truncated display copy", async () => {
    const command = `echo ${"x".repeat(PREVIEW_MAX + 100)} && npm publish`;
    const res = await callPermissionPost(JSON.stringify({
      agent_id: "claude-code",
      session_id: "claude:reminder-long",
      tool_name: "Bash",
      tool_input: { command },
    }));
    const entry = res.ctx.pendingPermissions[0];
    assert.ok(
      !String(entry.toolInput.command).includes("npm publish"),
      "the display copy really has lost the destructive part -- otherwise this proves nothing"
    );
    assert.deepStrictEqual(entry.permissionReminder, { hold: true, tag: "publish" });
  });
});
