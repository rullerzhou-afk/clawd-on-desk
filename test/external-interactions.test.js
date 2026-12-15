"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { WebSocket } = require("ws");
const { createExternalSessionApi } = require("../src/network/external-session-api");
const { createExternalApiClientStore } = require("../src/network/external-api-token-store");
const { ExternalSessionClient } = require("../src/network/external-session-client");
const { createSessionAutomationStore } = require("../src/session-automation-store");
const { createSessionAutomationCoordinator } = require("../src/session-automation-coordinator");
const { createPermissionIngressHarness, postPermission, waitUntil } = require("./helpers/permission-ingress-harness");
const { describeExternalPlan, describeExternalQuestions, mapExternalAnswers } = require("../src/external-interaction-wire");
const { createExternalPermissionChannel } = require("../src/external-permission-channel");

const CODEX_SID = "codex:019e115a-4df2-7ed0-b90e-8e6345aca777";
async function setup(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-external-interactions-"));
  const credentials = createExternalApiClientStore({ filePath: path.join(directory, "clients.json") });
  let settings = { externalApiEnabled: true, externalApiApprovalEnabled: true, externalApiAnswerEnabled: true,
    externalApiPlanReviewEnabled: true, externalApiSessionTrustEnabled: true, ...options.settings };
  let harness, coordinator;
  const grants = createSessionAutomationStore({ onChange: changes => harness?.permission.externalApi.handleSessionAutomationChanges(changes) });
  harness = await createPermissionIngressHarness({ render: entry => coordinator?.getRecordForEntry(entry)?.mode === "auto-tools", ctxOverrides: {
    maybeStartRemoteApproval: entry => harness.permission.maybeStartRemoteApproval(entry),
    getEffectivePermissionAutomationMode: (entry, config) => coordinator?.getEffectiveMode(entry, config) || "off",
    hasSessionAutomationOverride: entry => !!coordinator?.getRecordForEntry(entry),
    canOfferSessionTrust: entry => coordinator?.canOfferSessionTrust(entry) || false,
    getExternalSessionTrustRecord: entry => coordinator?.getRecordForEntry(entry) || null,
    grantExternalSessionTrust: (entry, proof) => coordinator.applyExternallyConfirmedEntryTrust(entry, proof),
    revokeExternalSessionTrust: grantId => coordinator.revokeRemoteGrant({ grantId }),
    ...options.ctx,
  } });
  coordinator = createSessionAutomationCoordinator({ store: grants, getSession: id => harness.ctx.sessions.get(id),
    listPending: () => harness.permission.pendingPermissions, getGlobalMode: () => "off",
    canAutoResolvePendingPermission: harness.permission.canAutoResolvePendingPermission,
    resolvePermissionEntry: harness.permission.resolvePermissionEntry,
    beginConfirmation: harness.permission.beginSessionTrustConfirmation,
    endConfirmation: harness.permission.endSessionTrustConfirmation,
    restoreBubble() {},
  });
  const api = createExternalSessionApi({ clientStore: credentials, copyToken() {}, permissionApi: harness.permission.externalApi,
    getSettings: () => settings, getSessionSnapshot: () => ({ sessions: [], orderedIds: [] }), focusSession: () => false, listenPort: 0 });
  await api.reconcile(settings);
  const clients = [];
  t.after(async () => { for (const client of clients) client.close(); await api.cleanup(); await harness.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  async function connect(scopes = ["state", "approve", "answer", "plan", "trust"], issued) {
    const credential = issued || credentials.create({ name: "Interaction client " + clients.length, scopes });
    const client = new ExternalSessionClient({ url: `ws://127.0.0.1:${api.getStatus().port}/api/v1/ws`,
      token: credential.token, WebSocket, reconnect: false });
    clients.push(client); client.connect(); await waitUntil(() => client.data, "client snapshot missing");
    return { client, credential };
  }
  function question(input, agentId = "claude-code", extra = {}) {
    return postPermission(harness.port, { agent_id: agentId, session_id: "question-fixture", tool_name: "AskUserQuestion",
      tool_input: input, ...extra });
  }
  function plan(input, extra = {}) {
    return postPermission(harness.port, { agent_id: "claude-code", session_id: "plan-fixture", tool_name: "ExitPlanMode", tool_input: input, ...extra });
  }
  function tool(sid = CODEX_SID, extra = {}) {
    return postPermission(harness.port, { agent_id: "codex", session_id: sid, tool_name: "Bash", tool_input: { command: "echo fixture", description: "Run isolated tool" },
      hook_source: "codex-official", codex_source: "cli", codex_originator: "codex-tui", agent_pid: process.pid, ...extra });
  }
  return { api, harness, coordinator, grants, credentials, connect, question, plan, tool,
    async settings(values) { settings = { ...settings, ...values }; await api.reconcile(settings); } };
}

function questions() {
  return { questions: [
    { header: "Language", question: "Which language?", options: [{ label: "中文", description: "Chinese text" }, { label: "English", description: "English text" }], multiSelect: false },
    { header: "Checks", question: "Which checks?", options: [{ label: "Unit tests", description: "Core" }, { label: "UI tests", description: "UI" }], multiSelect: true },
  ] };
}

test("existing client grants do not silently acquire new decision capabilities", async t => {
  const h = await setup(t);
  const { client } = await h.connect(["state", "approve"]);
  assert.equal(client.data.capabilities.answer, false); assert.equal(client.data.capabilities.plan, false); assert.equal(client.data.capabilities.trust, false);
  const pending = h.question(questions());
  await waitUntil(() => h.harness.permission.pendingPermissions.length === 1, "question missing");
  assert.deepEqual(client.data.permissions, []);
  assert.equal((await client.command("permission.answer", { requestId: "guessed", answers: {} })).status, "forbidden");
  pending.request.destroy(); await pending.response;
});

test("question indices preserve exact upstream text while single, multiple and free-text answers round-trip", async t => {
  const h = await setup(t); const { client } = await h.connect(["state", "answer"]);
  const input = questions(); input.questions[0].question = "  " + "原始问题".repeat(100) + "  ";
  const pending = h.question(input);
  await waitUntil(() => client.data.permissions.length === 1, "answerable question missing");
  const record = client.data.permissions[0];
  assert.equal(record.kind, "human-question"); assert.deepEqual(record.actions, ["answer"]);
  assert.equal(record.questions[0].id, "0"); assert.equal(record.questions[0].options[0].id, "0");
  assert.equal((await client.command("permission.decide", { requestId: record.requestId, decision: "allow" })).status, "forbidden");
  const answers = { "0": { optionIds: ["0"] }, "1": { optionIds: ["0", "1"], other: "Also smoke tests" } };
  assert.equal((await client.command("permission.answer", { requestId: record.requestId, answers })).status, "applied");
  const result = JSON.parse((await pending.response).body).hookSpecificOutput.decision;
  assert.equal(result.behavior, "allow");
  assert.equal(result.updatedInput.answers[input.questions[0].question], "中文");
  assert.equal(result.updatedInput.answers["Which checks?"], "Unit tests, UI tests, Also smoke tests");
  assert.deepEqual(result.updatedInput.questions, input.questions);
  assert.equal((await client.command("permission.answer", { requestId: record.requestId, answers })).status, "resolved");
});

test("invalid answers stay pending instead of turning into a bare allow", async t => {
  const h = await setup(t); const { client } = await h.connect(["state", "answer"]);
  const pending = h.question(questions());
  await waitUntil(() => client.data.permissions.length, "question missing");
  const requestId = client.data.permissions[0].requestId;
  for (const answers of [{}, { "0": { optionIds: ["0"] } }, { "0": { optionIds: ["0", "1"] }, "1": { optionIds: ["0"] } },
    { "0": { optionIds: ["8"] }, "1": { optionIds: ["0"] } }, { "0": { optionIds: ["0", "0"] }, "1": { optionIds: ["0"] } },
    { "0": { optionIds: [], other: " " }, "1": { optionIds: ["0"] } }]) {
    assert.equal((await client.command("permission.answer", { requestId, answers })).status, "invalid"); assert.equal(pending.settled, false);
  }
  pending.request.destroy(); await pending.response;
});

test("the first valid question answer wins and a late competing answer cannot replace it", async t => {
  const h = await setup(t); const a = await h.connect(["state", "answer"]); const b = await h.connect(["state", "answer"]);
  const pending = h.question(questions());
  await waitUntil(() => a.client.data.permissions.length && b.client.data.permissions.length, "question missing");
  const requestId = a.client.data.permissions[0].requestId;
  const results = await Promise.all([
    a.client.command("permission.answer", { requestId, answers: { "0": { optionIds: ["0"] }, "1": { optionIds: ["0"] } } }),
    b.client.command("permission.answer", { requestId, answers: { "0": { optionIds: ["1"] }, "1": { optionIds: ["1"] } } }),
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), ["applied", "resolved"]);
  const answers = JSON.parse((await pending.response).body).hookSpecificOutput.decision.updatedInput.answers;
  assert.equal(answers["Which language?"], results[0].status === "applied" ? "中文" : "English");
  assert.equal(answers["Which checks?"], results[0].status === "applied" ? "Unit tests" : "UI tests");
});

test("live DND and answer authorization withdrawal reject question input without deciding it", async t => {
  const h = await setup(t); const { client } = await h.connect(["state", "answer"]);
  const pending = h.question(questions()); await waitUntil(() => client.data.permissions.length, "question missing");
  const requestId = client.data.permissions[0].requestId;
  const answers = { "0": { optionIds: ["0"] }, "1": { optionIds: ["0"] } };
  h.harness.ctx.doNotDisturb = true;
  assert.equal((await client.command("permission.answer", { requestId, answers })).status, "unavailable");
  assert.equal(pending.settled, false);
  h.harness.ctx.doNotDisturb = false;
  await h.settings({ externalApiAnswerEnabled: false });
  assert.equal((await client.command("permission.answer", { requestId, answers })).status, "forbidden");
  assert.equal(pending.settled, false); pending.request.destroy(); await pending.response;
});

test("a prototype-named question remains an exact own answer key in the native response", async t => {
  const h = await setup(t); const { client } = await h.connect(["state", "answer"]);
  const input = questions(); input.questions[0].question = "__proto__";
  const pending = h.question(input); await waitUntil(() => client.data.permissions.length, "question missing");
  const result = await client.command("permission.answer", { requestId: client.data.permissions[0].requestId,
    answers: { "0": { optionIds: ["0"] }, "1": { optionIds: ["1"] } } });
  assert.equal(result.status, "applied");
  const wire = JSON.parse((await pending.response).body).hookSpecificOutput.decision.updatedInput;
  assert.equal(Object.hasOwn(wire.answers, "__proto__"), true); assert.equal(wire.answers.__proto__, "中文");
  assert.equal(wire.answers["Which checks?"], "UI tests");
});

test("an ordinary approver cannot read question/plan content or use the new commands on its tool request", async t => {
  const h = await setup(t); const legacy = await h.connect(["state", "approve"]); const answerer = await h.connect(["state", "answer"]);
  const pending = h.question(questions()); await waitUntil(() => answerer.client.data.permissions.length, "question missing");
  assert.deepEqual(legacy.client.data.permissions, []);
  const requestId = answerer.client.data.permissions[0].requestId;
  assert.equal((await legacy.client.command("permission.decide", { requestId, decision: "allow" })).status, "unavailable");
  assert.equal(pending.settled, false); pending.request.destroy(); await pending.response;
  const tool = h.tool(); await waitUntil(() => legacy.client.data.permissions.length, "tool request missing");
  const editor = await h.connect(["state", "plan"]);
  assert.deepEqual(editor.client.data.permissions, []);
  assert.equal((await editor.client.command("permission.reviewPlan", { requestId: legacy.client.data.permissions[0].requestId, decision: "accept" })).status, "unavailable");
  assert.equal(tool.settled, false); tool.request.destroy(); await tool.response;
});

test("an answer client can send bounded long text beyond the old tool-command limit", async t => {
  const h = await setup(t); const { client } = await h.connect(["state", "answer"]);
  const pending = h.question(questions()); await waitUntil(() => client.data.permissions.length, "question missing");
  const text = "答复".repeat(1800);
  assert.ok(Buffer.byteLength(text) > 4096);
  assert.equal((await client.command("permission.answer", { requestId: client.data.permissions[0].requestId,
    answers: { "0": { optionIds: [], other: text }, "1": { optionIds: ["0"] } } })).status, "applied");
  const body = JSON.parse((await pending.response).body);
  assert.equal(body.hookSpecificOutput.decision.updatedInput.answers["Which language?"], text);
});

test("ZCode questions retain their reviewed updatedInput shape and CodeBuddy questions remain native", async t => {
  const h = await setup(t); const { client } = await h.connect(["state", "answer"]);
  const pending = h.question(questions(), "zcode");
  await waitUntil(() => client.data.permissions.length, "ZCode question missing");
  assert.equal((await client.command("permission.answer", { requestId: client.data.permissions[0].requestId,
    answers: { "0": { optionIds: [], other: "Custom" }, "1": { optionIds: ["1"] } } })).status, "applied");
  const result = JSON.parse((await pending.response).body).decision || JSON.parse((await pending.response).body).hookSpecificOutput?.decision;
  assert.equal(result.behavior, "allow"); assert.equal(result.updatedInput.answers["Which language?"], "Custom");
  const unsupported = h.question(questions(), "codebuddy"); const fallback = await unsupported.response;
  assert.ok(fallback.error || fallback.status === 204);
  await waitUntil(() => client.data.permissions.length === 0, "ZCode card not retracted");
});

test("CodeBuddy native questions stay local even if the desktop can answer them", async t => {
  const h = await setup(t);
  const { client } = await h.connect();
  const owner = h.harness.permission;
  // A local adapter can understand this question but needs its own delivery receipt.
  const entry = { agentId: "codebuddy", sessionId: "local-question", toolName: "AskUserQuestion",
    isCodebuddyNative: true, res: { destroyed: false, writableEnded: false }, elicitationWireInput: questions(),
    interaction: { intent: "human-question", automationEligibility: { autoTools: false, unattended: false },
      capabilities: { answerQuestions: true, nativeFallback: true, allowDeny: false, planFeedback: false } } };
  owner.addPendingPermission(entry);
  try {
    assert.equal(owner.trackExternalInteraction(entry), null);
    assert.deepEqual(owner.externalApi.snapshot(), []);
    assert.deepEqual(client.data.permissions, []);
    assert.ok(owner.pendingPermissions.includes(entry));
  } finally { owner.removePendingPermission(entry); }
});

test("CodeBuddy desktop trust eligibility does not broaden the single-request HTTP approval contract", async t => {
  const h = await setup(t, { ctx: { canOfferSessionTrust: () => true } });
  const { client } = await h.connect();
  const pending = postPermission(h.harness.port, { agent_id: "codebuddy", session_id: "codebuddy-http",
    tool_name: "Bash", tool_input: { command: "echo fixture" } });
  try {
    await waitUntil(() => client.data.permissions.length === 1, "CodeBuddy HTTP approval missing");
    const { requestId, actions } = client.data.permissions[0];
    assert.deepEqual(actions, ["allow", "deny"]);
    assert.equal((await client.command("permission.beginSessionTrust", { requestId })).status, "unavailable");
    assert.equal((await client.command("permission.decide", { requestId, decision: "allow" })).status, "applied");
    assert.equal(JSON.parse((await pending.response).body).hookSpecificOutput.decision.behavior, "allow");
  } finally { pending.request.destroy(); await pending.response; }
});

test("remote-only question fallback counts answer-capable connections rather than unrelated tool approvers", async t => {
  const h = await setup(t, { ctx: { getBubblePolicy: () => ({ enabled: false, autoCloseMs: 0 }) } });
  const answerer = await h.connect(["state", "answer"]); const approver = await h.connect(["state", "approve"]);
  const pending = h.question(questions(), "zcode");
  await waitUntil(() => answerer.client.data.permissions.length, "remote-only question missing");
  assert.equal(h.harness.permission.pendingPermissions[0].remoteOnly, true);
  assert.deepEqual(approver.client.data.permissions, []);
  answerer.client.close();
  const fallback = await pending.response;
  assert.equal(fallback.status, 204); assert.equal(fallback.body, "");
  assert.equal(h.harness.permission.pendingPermissions.length, 0); assert.ok(approver.client.data);
});

test("external observation errors cannot resolve or break an existing local question or plan request", async t => {
  const h = await setup(t, { ctx: { trackExternalInteraction() { throw new Error("test observer failure"); } } });
  const plan = h.plan({ plan: "Preserve native request" });
  await waitUntil(() => h.harness.permission.pendingPermissions.length === 1, "plan was lost");
  assert.equal(plan.settled, false); assert.ok(h.harness.logs.some(log => log.includes("external plan observation unavailable")));
  plan.request.destroy(); await plan.response;
  await waitUntil(() => h.harness.permission.pendingPermissions.length === 0, "plan disconnect not drained");
  const body = { agent_id: "opencode", hook_source: "opencode-plugin", host_version: "1.18.31", question_protocol: "clawd.question.v1",
    question_instance_id: "b".repeat(32), request: { id: "que_failure", sessionID: "ses_failure", tool: { messageID: "msg_failure", callID: "call" },
      questions: [{ question: "Still answer locally?", header: "Local", options: [{ label: "Yes", description: "Native" }], custom: false }] } };
  const question = postPermission(h.harness.port, body, {}, "/question");
  await waitUntil(() => h.harness.permission.pendingPermissions.some(entry => entry.isFamilyQuestion), "native question was lost");
  assert.equal(question.settled, false); assert.ok(h.harness.logs.some(log => log.includes("external question observation unavailable")));
  question.request.destroy(); await question.response;
});

test("plan approval sends the original input and plan feedback sends an explicit revision request", async t => {
  const h = await setup(t); const { client } = await h.connect(["state", "plan"]);
  const original = { plan: "# Plan\n\nBuild the API.", allowedPrompts: [{ tool: "Bash", prompt: "npm test" }], planFilePath: "/private/plan.md" };
  const pending = h.plan(original);
  await waitUntil(() => client.data.permissions.length, "plan missing");
  const record = client.data.permissions[0]; assert.equal(record.plan.text, original.plan); assert.ok(!JSON.stringify(record).includes("/private/plan.md"));
  assert.deepEqual(record.actions, ["plan-accept", "plan-feedback"]);
  assert.equal((await client.command("permission.reviewPlan", { requestId: record.requestId, decision: "accept" })).status, "applied");
  const accepted = JSON.parse((await pending.response).body).hookSpecificOutput.decision;
  assert.equal(accepted.behavior, "allow"); assert.deepEqual(accepted.updatedInput, original);
  const next = h.plan(original); await waitUntil(() => client.data.permissions.length, "feedback plan missing");
  const requestId = client.data.permissions[0].requestId;
  for (const feedback of [" ", "x".repeat(4001)]) assert.equal((await client.command("permission.reviewPlan", { requestId, decision: "feedback", feedback })).status, "invalid");
  assert.equal(next.settled, false);
  assert.equal((await client.command("permission.reviewPlan", { requestId, decision: "feedback", feedback: "  Add rollback checks.  " })).status, "applied");
  const rejected = JSON.parse((await next.response).body).hookSpecificOutput.decision;
  assert.equal(rejected.behavior, "deny"); assert.equal(rejected.message, "Add rollback checks."); assert.equal(Object.hasOwn(rejected, "updatedInput"), false);
});

test("the reviewed local OpenCode question route returns ordered answers and waits for native acknowledgement", async t => {
  const h = await setup(t); const { client } = await h.connect(["state", "answer"]);
  const body = { agent_id: "opencode", hook_source: "opencode-plugin", host_version: "1.18.31", question_protocol: "clawd.question.v1",
    question_instance_id: "a".repeat(32), request: { id: "que_fixture", sessionID: "ses_fixture", tool: { messageID: "msg_fixture", callID: "call_fixture" },
      questions: [{ question: "Pick one", header: "Choice", options: [{ label: "One", description: "First" }, { label: "Two", description: "Second" }], multiple: false, custom: false }] } };
  const pending = postPermission(h.harness.port, body, {}, "/question");
  await waitUntil(() => client.data.permissions.length, "native family question missing");
  const requestId = client.data.permissions[0].requestId;
  assert.equal(client.data.permissions[0].questions[0].allowOther, false);
  assert.equal((await client.command("permission.answer", { requestId, answers: { "0": { optionIds: [], other: "Unsupported custom" } } })).status, "invalid");
  assert.equal((await client.command("permission.answer", { requestId, answers: { "0": { optionIds: ["1"] } } })).status, "submitted");
  const response = JSON.parse((await pending.response).body); assert.deepEqual(response.answers, [["Two"]]);
  assert.equal(h.harness.permission.pendingPermissions[0].questionAwaitingDelivery, true);
  await postPermission(h.harness.port, { ...body, question_result: "accepted", confirmation_token: response.confirmation_token }, {}, "/question").response;
  assert.equal(h.harness.permission.pendingPermissions.length, 0);
});

test("session trust uses two request/connection-bound steps, the existing CAS grant and explicit revocation", async t => {
  const h = await setup(t); const { client } = await h.connect(["state", "trust"]);
  const pending = h.tool(); await waitUntil(() => client.data.permissions.length, "trust request missing");
  const entry = h.harness.permission.pendingPermissions[0]; assert.equal(entry.sessionAutomationIdentity.eligible, true);
  assert.deepEqual(client.data.permissions[0].actions, ["session-trust"]);
  const requestId = client.data.permissions[0].requestId;
  assert.equal((await client.command("permission.confirmSessionTrust", { requestId, confirmationId: "never-issued" })).status, "invalid_confirmation");
  const first = await client.command("permission.beginSessionTrust", { requestId });
  assert.equal(first.status, "confirmation_required"); assert.equal(pending.settled, false); assert.equal(h.grants.list().length, 0);
  const confirmed = await client.command("permission.confirmSessionTrust", { requestId, confirmationId: first.confirmation.id });
  assert.equal(confirmed.status, "applied"); assert.equal(h.grants.list()[0].mode, "auto-tools");
  assert.equal(JSON.parse((await pending.response).body).hookSpecificOutput.decision.behavior, "allow");
  await waitUntil(() => client.data.sessionGrants.length === 1, "active grant not projected");
  assert.ok(!JSON.stringify(client.data).includes(h.grants.list()[0].grantId));
  const automatic = h.tool(); assert.equal(JSON.parse((await automatic.response).body).hookSpecificOutput.decision.behavior, "allow");
  const publicId = client.data.sessionGrants[0].id;
  assert.equal((await client.command("permission.revokeSessionTrust", { grantId: publicId })).status, "applied");
  assert.equal(h.grants.list()[0].mode, "off"); await waitUntil(() => client.data.sessionGrants.length === 0, "grant not retracted");
  const manual = h.tool(); await waitUntil(() => client.data.permissions.length, "manual approval did not return");
  assert.equal(manual.settled, false); manual.request.destroy(); await manual.response;
});

test("confirmations cannot move between connections and permission withdrawal never grants trust", async t => {
  const h = await setup(t); const a = await h.connect(["state", "trust"]); const b = await h.connect(["state", "trust"], a.credential);
  const pending = h.tool(); await waitUntil(() => a.client.data.permissions.length, "request missing");
  const requestId = a.client.data.permissions[0].requestId;
  const first = await a.client.command("permission.beginSessionTrust", { requestId });
  assert.equal((await b.client.command("permission.confirmSessionTrust", { requestId, confirmationId: first.confirmation.id })).status, "invalid_confirmation");
  const second = await a.client.command("permission.beginSessionTrust", { requestId });
  assert.notEqual(first.confirmation.id, second.confirmation.id);
  assert.equal((await a.client.command("permission.confirmSessionTrust", { requestId, confirmationId: first.confirmation.id })).status, "invalid_confirmation");
  h.api.updateClient({ id: a.credential.client.id, name: a.credential.client.name, scopes: ["state"] });
  assert.equal((await a.client.command("permission.confirmSessionTrust", { requestId, confirmationId: first.confirmation.id })).status, "forbidden");
  assert.equal(h.grants.list().length, 0); assert.equal(pending.settled, false);
  pending.request.destroy(); await pending.response;
});

test("changing a session grant while external confirmation is open cannot overwrite the newer decision", async t => {
  const h = await setup(t); const { client } = await h.connect(["state", "trust"]);
  const pending = h.tool(); await waitUntil(() => client.data.permissions.length, "request missing");
  const requestId = client.data.permissions[0].requestId;
  const first = await client.command("permission.beginSessionTrust", { requestId });
  const entry = h.harness.permission.pendingPermissions[0];
  h.grants.compareAndSet({ sessionId: entry.sessionId, agentId: entry.agentId }, "off", { expectedGrantId: null, nextGrantId: "newer-off" });
  assert.equal((await client.command("permission.confirmSessionTrust", { requestId, confirmationId: first.confirmation.id })).status, "stale");
  assert.equal(h.grants.list()[0].grantId, "newer-off"); assert.equal(h.grants.list()[0].mode, "off");
  assert.equal(pending.settled, false); pending.request.destroy(); await pending.response;
});

test("session lifecycle cleanup retracts a grant and makes the original request/confirmation unusable", async t => {
  const h = await setup(t); const { client } = await h.connect(["state", "trust"]);
  const pending = h.tool(); await waitUntil(() => client.data.permissions.length, "request missing");
  const requestId = client.data.permissions[0].requestId;
  const first = await client.command("permission.beginSessionTrust", { requestId });
  const result = await client.command("permission.confirmSessionTrust", { requestId, confirmationId: first.confirmation.id });
  assert.equal(result.status, "applied"); await pending.response;
  h.coordinator.onSessionLifecycleEnd({ agentId: result.sessionGrant.agentId, sessionId: result.sessionGrant.sessionId, reason: "session-ended" });
  await waitUntil(() => client.data.sessionGrants.length === 0, "session grant still visible");
  assert.equal(h.grants.list().length, 0);
  assert.equal((await client.command("permission.confirmSessionTrust", { requestId, confirmationId: first.confirmation.id })).status, "invalid_confirmation");
});

test("revoke a registered client or its trust permission to demote only session grants it created", async t => {
  const h = await setup(t); const a = await h.connect(["state", "trust"]); const b = await h.connect(["state", "trust"]);
  async function trust(client, sid) {
    const pending = h.tool(sid); await waitUntil(() => client.data.permissions.some(record => record.actions.includes("session-trust")), "request missing");
    const requestId = client.data.permissions.find(record => record.actions.includes("session-trust")).requestId;
    const first = await client.command("permission.beginSessionTrust", { requestId });
    const result = await client.command("permission.confirmSessionTrust", { requestId, confirmationId: first.confirmation.id });
    assert.equal(result.status, "applied"); await pending.response; return result.sessionGrant;
  }
  const grantA = await trust(a.client, CODEX_SID);
  const grantB = await trust(b.client, "codex:019e115a-4df2-7ed0-b90e-8e6345aca778");
  assert.equal((await b.client.command("permission.revokeSessionTrust", { grantId: grantA.id })).status, "forbidden");
  h.api.revokeClient({ id: a.credential.client.id });
  assert.equal(h.grants.list().find(record => record.sessionId === grantA.sessionId).mode, "off");
  assert.equal(h.grants.list().find(record => record.sessionId === grantB.sessionId).mode, "auto-tools");
  await h.settings({ externalApiSessionTrustEnabled: false });
  assert.equal(h.grants.list().find(record => record.sessionId === grantB.sessionId).mode, "off");
});

test("unsupported source identities and passive notifications cannot acquire decision or trust capabilities", async t => {
  const h = await setup(t); const { client } = await h.connect();
  const claude = postPermission(h.harness.port, { agent_id: "claude-code", session_id: "unverified", tool_name: "Bash", tool_input: { command: "echo noop" } });
  await waitUntil(() => client.data.permissions.length, "ordinary request missing");
  assert.equal(client.data.permissions[0].actions.includes("session-trust"), false);
  const requestId = client.data.permissions[0].requestId;
  assert.equal((await client.command("permission.beginSessionTrust", { requestId })).status, "unavailable");
  claude.request.destroy(); await claude.response;
  h.harness.permission.showCodexUserInputBubble({ sessionId: "native-only", question: "Native question" });
  assert.equal(h.harness.permission.externalApi.snapshot().some(record => record.sessionId === "native-only"), false);
});

test("confirmation expiry is enforced without an elapsed-time assumption or a new session grant", () => {
  let clock = 100, grants = 0; const entry = {};
  const channel = createExternalPermissionChannel({ now: () => clock, isPending: item => item === entry,
    describeEntry: () => ({ sessionId: "exact", actions: ["session-trust"] }), applyDecision() {},
    getTrustRecord: () => null, grantTrust: () => { grants++; return { status: "unavailable" }; } });
  channel.api.setCapabilities({ trust: true }); const context = { connectionId: "one", clientId: "client" };
  channel.api.setConnections([{ ...context, scopes: ["state", "trust"] }]); const record = channel.track(entry);
  const first = channel.api.beginSessionTrust(record.requestId, context, { title: "Confirm", detail: "Details" });
  clock = first.confirmation.expiresAt;
  assert.equal(channel.api.confirmSessionTrust(record.requestId, first.confirmation.id, context).status, "invalid_confirmation");
  assert.equal(grants, 0); channel.cleanup();
});

test("a plan preview does not fall back to the local generic tool-input detail", () => {
  const record = describeExternalPlan({ planReviewWireInput: { planFilePath: "/private/plan.md", allowedPrompts: [] },
    detailText: '{"planFilePath":"/private/plan.md"}' });
  assert.deepEqual(record, { text: null, truncated: false, contentAvailable: false });
});

test("an equivalent existing grant is not claimed and a failed revoke keeps ownership for retry", () => {
  const entry = {}; let pending = true, equivalent = true, revokeFails = true, revokeCalls = 0;
  const record = { grantId: "internal", sessionId: "exact-session", agentId: "codex", displayLabel: "Session" };
  const channel = createExternalPermissionChannel({ isPending: item => pending && item === entry,
    describeEntry: () => ({ sessionId: record.sessionId, actions: ["session-trust"] }), applyDecision() {}, getTrustRecord: () => null,
    grantTrust: () => { pending = false; return { status: equivalent ? "equivalent" : "applied", record }; },
    revokeTrust: () => { revokeCalls++; return { status: revokeFails ? "invalid" : "applied" }; },
  });
  const context = { connectionId: "connection", clientId: "client" };
  channel.api.setCapabilities({ trust: true }); channel.api.setConnections([{ ...context, scopes: ["state", "trust"] }]);
  let request = channel.track(entry), first = channel.api.beginSessionTrust(request.requestId, context, {});
  assert.equal(channel.api.confirmSessionTrust(request.requestId, first.confirmation.id, context).status, "already_active");
  assert.deepEqual(channel.api.snapshotGrants(context.clientId), []); assert.equal(revokeCalls, 0);
  pending = true; equivalent = false; request = channel.track(entry); first = channel.api.beginSessionTrust(request.requestId, context, {});
  const confirmed = channel.api.confirmSessionTrust(request.requestId, first.confirmation.id, context);
  assert.equal(confirmed.status, "applied");
  const publicId = confirmed.sessionGrant.id;
  assert.equal(channel.api.revokeSessionTrust(publicId, context).status, "unavailable");
  assert.equal(channel.api.snapshotGrants(context.clientId)[0].id, publicId);
  revokeFails = false;
  assert.equal(channel.api.revokeSessionTrust(publicId, context).status, "applied");
  assert.deepEqual(channel.api.snapshotGrants(context.clientId), []); channel.cleanup();
});

test("option labels cannot be rewritten into ambiguous display identities", () => {
  for (const label of ["A\u202eB", "A\nB", "A\0B", "bad\ud800"]) {
    const entry = { elicitationWireInput: { questions: [{ question: "Pick one", options: [
      { label, description: "First" }, { label: "A B", description: "Second" },
    ] }] } };
    assert.equal(describeExternalQuestions(entry), null);
    assert.equal(mapExternalAnswers(entry, { "0": { optionIds: ["0"] } }), null);
  }
});
