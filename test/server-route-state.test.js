"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");

const {
  CLAWD_SERVER_HEADER,
  CLAWD_SERVER_ID,
  CLAWD_HOOK_PID_HEADER,
  CLAWD_PROCESS_INSTANCE_HEADER,
} = require("../hooks/server-config");
const {
  MAX_STATE_BODY_BYTES,
  CLAWD_METADATA_ACCEPTED_HEADER,
  sendStateHealthResponse,
  handleStatePost,
} = require("../src/server-route-state");
const { classifyPermissionInteraction } = require("../src/permission-automation-policy");
const { buildToolInputFingerprint } = require("../src/server-permission-utils");
const { buildStateBody } = require("../hooks/clawd-hook");
const { createMemoryRecapSink } = require("../src/recap-sink");
const { makeSessionKey } = require("../src/session-key");
const { codexProfileIdentity, normalizeCodexProfileConfig } = require("../src/codex-profiles");
const createAgentRuntimeMain = require("../src/agent-runtime-main");
const { createDshStateSequenceFence } = require("../src/dsh-state-sequence");
const initState = require("../src/state");
const themeLoader = require("../src/theme-loader");
themeLoader.init(path.join(__dirname, "..", "src"));
const metadataContractTheme = themeLoader.loadTheme("clawd");
const localSessionKey = (rawSessionId) => makeSessionKey({
  profileId: "local",
  rawSessionId,
});

function makePlanPermission(rawSessionId) {
  return {
    res: {},
    sessionId: localSessionKey(rawSessionId),
    toolName: "ExitPlanMode",
    agentId: "claude-code",
    subagentId: null,
    interaction: classifyPermissionInteraction({
      agentId: "claude-code",
      toolName: "ExitPlanMode",
    }),
  };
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

function acceptedMetadataSpy(calls) {
  return (...args) => {
    calls.push(args);
    return true;
  };
}

function makeMetadataStateRuntime(overrides = {}) {
  const ctx = {
    lang: "en",
    theme: metadataContractTheme,
    doNotDisturb: false,
    miniTransitioning: false,
    miniMode: false,
    mouseOverPet: false,
    idlePaused: false,
    forceEyeResend: false,
    eyePauseUntil: 0,
    mouseStillSince: Date.now(),
    playSound: () => {},
    sendToRenderer: () => {},
    syncHitWin: () => {},
    sendToHitWin: () => {},
    buildContextMenu: () => {},
    buildTrayMenu: () => {},
    pendingPermissions: [],
    processKill: () => { const err = new Error("dead"); err.code = "ESRCH"; throw err; },
    getCursorScreenPoint: () => ({ x: 0, y: 0 }),
    ...overrides,
  };
  return initState(ctx);
}

function seedMetadataSession(api, sessionId) {
  api.updateSession(sessionId, "working", "PreToolUse", {
    cwd: "/tmp/opencode-contract",
    agentId: "opencode",
    profileId: "local",
    rawSessionId: sessionId,
  });
}

function makeClaudePhaseStateRuntime(overrides = {}) {
  return makeMetadataStateRuntime({
    theme: { ...metadataContractTheme,
      timings: { ...metadataContractTheme.timings, minDisplay: {} } },
    ...overrides,
  });
}

function makeRes() {
  return {
    statusCode: null,
    headers: {},
    body: "",
    writeHead(code, headers) {
      this.statusCode = code;
      if (headers) this.headers = headers;
    },
    end(data) {
      if (data) this.body += String(data);
      if (this.resolve) this.resolve(this);
    },
  };
}

function callStatePost(body, overrides = {}) {
  return new Promise((resolve) => {
    const res = makeRes();
    res.resolve = resolve;
    const calls = {
      updateSession: [],
      updateAccountQuota: [],
      setState: [],
      recorder: [],
      resolved: [],
      logs: [],
      userInputShown: [],
      userInputCleared: [],
      dshInputShown: [],
      dshInputCleared: [],
      testResults: [],
    };
    const ctx = {
      STATE_SVGS: {
        idle: "x.svg",
        thinking: "x.svg",
        working: "x.svg",
        juggling: "x.svg",
        error: "x.svg",
        attention: "x.svg",
        notification: "x.svg",
        sleeping: "x.svg",
        "mini-idle": "x.svg",
      },
      pendingPermissions: [],
      sessions: new Map(),
      isAgentEnabled: () => true,
      setState: (...args) => calls.setState.push(args),
      updateSession: (...args) => calls.updateSession.push(args),
      updateAccountQuota: (...args) => calls.updateAccountQuota.push(args),
      resolvePermissionEntry: (perm, behavior, message) => calls.resolved.push({ perm, behavior, message }),
      permLog: (message) => calls.logs.push(message),
      showCodexUserInputBubble: (input) => { calls.userInputShown.push(input); return true; },
      clearCodexUserInputBubbles: (...args) => calls.userInputCleared.push(args),
      showDshUserInputBubble: (input) => { calls.dshInputShown.push(input); return true; },
      clearDshUserInputBubbles: (...args) => calls.dshInputCleared.push(args),
      handleTestResult: (...args) => calls.testResults.push(args),
      ...overrides.ctx,
    };
    handleStatePost(makeReq(body, overrides.headers), res, {
      ctx,
      createRequestHookRecorder: (identity, data, route) => {
        calls.recorder.push({ identity, data, route });
        return {
          acceptedUnlessDnd: (dropForDnd) => calls.recorder.push({ outcome: dropForDnd ? "dnd" : "accepted" }),
          droppedByDisabled: () => calls.recorder.push({ outcome: "disabled" }),
          droppedByDnd: () => calls.recorder.push({ outcome: "dnd" }),
          droppedInvalidAgent: () => calls.recorder.push({ outcome: "invalid-agent" }),
          droppedUnsupported: () => calls.recorder.push({ outcome: "unsupported" }),
        };
      },
      shouldDropForDnd: () => false,
      codexOfficialTurns: new Map(),
      ...overrides.options,
    });
    res.calls = calls;
  });
}

describe("internally derived execution hint", () => {
  it("normalizes inbound executing before theme validation for any agent", async () => {
    for (const agent_id of ["claude-code", "codex"]) {
      const result = await callStatePost(JSON.stringify({ state: "executing", event: "PostToolUse",
        agent_id, session_id: "raw-executing" }));
      assert.equal(result.calls.updateSession[0][1], "working");
    }
  });
});

describe("Claude desktop entrypoint (issue #1365)", () => {
  it("issue #1365: forwards a valid claude_entrypoint only for claude-code", async () => {
    const valid = await callStatePost(JSON.stringify({
      state: "idle", event: "Stop", agent_id: "claude-code", session_id: "entrypoint-forward",
      claude_entrypoint: "claude-desktop",
    }));
    assert.strictEqual(valid.calls.updateSession[0][3].claudeEntrypoint, "claude-desktop");

    const invalid = await callStatePost(JSON.stringify({
      state: "idle", event: "Stop", agent_id: "claude-code", session_id: "entrypoint-forward",
      claude_entrypoint: "not a token",
    }));
    assert.strictEqual(invalid.calls.updateSession[0][3].claudeEntrypoint, undefined);

    const foreign = await callStatePost(JSON.stringify({
      state: "idle", event: "Stop", agent_id: "codex", session_id: "entrypoint-forward",
      claude_entrypoint: "claude-desktop",
    }));
    assert.strictEqual(foreign.calls.updateSession[0][3].claudeEntrypoint, undefined);
  });

  it("issue #1365: keeps the stored marker when a later event omits it, and lets a valid value replace it", async () => {
    const api = makeMetadataStateRuntime({ processKill: () => true });
    const rawId = "claude-entrypoint-persist";
    const sid = localSessionKey(rawId);
    const post = (extra) => callStatePost(JSON.stringify({
      state: "idle", event: "Stop", agent_id: "claude-code", session_id: rawId, ...extra,
    }), { ctx: { sessions: api.sessions, updateSession: api.updateSession } });
    try {
      await post({ claude_entrypoint: "claude-desktop" });
      assert.strictEqual(api.sessions.get(sid).claudeEntrypoint, "claude-desktop");

      await post({});
      assert.strictEqual(api.sessions.get(sid).claudeEntrypoint, "claude-desktop");

      await post({ claude_entrypoint: "cli" });
      assert.strictEqual(api.sessions.get(sid).claudeEntrypoint, "cli");

      await post({ claude_entrypoint: "still not a token" });
      assert.strictEqual(api.sessions.get(sid).claudeEntrypoint, "cli");
    } finally {
      api.cleanup();
    }
  });

  it("issue #1365: does not record the marker on a non-Claude agent even when it is sent", async () => {
    const api = makeMetadataStateRuntime({ processKill: () => true });
    const rawId = "claude-entrypoint-foreign";
    const sid = localSessionKey(rawId);
    try {
      await callStatePost(JSON.stringify({
        state: "idle", event: "Stop", agent_id: "codex", session_id: rawId,
        claude_entrypoint: "claude-desktop",
      }), { ctx: { sessions: api.sessions, updateSession: api.updateSession } });
      assert.strictEqual(api.sessions.get(sid).claudeEntrypoint, null);
    } finally {
      api.cleanup();
    }
  });
});

describe("Codex official plan progress", () => {
  const raw = "codex:official-plan";
  const body = (extra = {}) => JSON.stringify({
    state: "working", event: "PostToolUse", agent_id: "codex", hook_source: "codex-official",
    session_id: raw, turn_id: "turn-A", tool_name: "update_plan",
    plan_progress: { completed: 1, total: 3, percent: 999, steps: ["private"] }, ...extra,
  });

  it("accepts completed local plan calls as turn-scoped official metadata", async () => {
    const result = await callStatePost(body());
    const opts = result.calls.updateSession[0][3];
    assert.deepStrictEqual(opts.planProgress, { completed: 1, total: 3, percent: 33 });
    assert.equal(opts.planProgressTurnId, "turn-A");
    assert.equal(opts.planProgressSource, "codex-official");
    assert.doesNotMatch(JSON.stringify(opts.planProgress), /private|steps/);
    const invalid = await callStatePost(body({ plan_progress: { completed: 4, total: 3 } }));
    assert.equal(invalid.calls.updateSession[0][3].planProgress, null);
  });

  it("rejects plans from unrelated tools, lifecycle events, remote/WSL, child and wrong-owner rows", async () => {
    for (const extra of [{ agent_id: "claude-code" }, { hook_source: "unverified" },
      { event: "PreToolUse" }, { event: "PermissionRequest" }, { tool_name: "Bash" },
      { turn_id: undefined }, { headless: true }, { host: "remote" },
      { wsl_distro: "Ubuntu" }, { wsl_sourced: true }, { metadata_only: true }]) {
      const res = await callStatePost(body(extra));
      assert.equal(res.calls.updateSession[0]?.[3].planProgress, undefined, JSON.stringify(extra));
    }
    const remote = await callStatePost(body(), { options: { remoteProfile: { profileId: "remote-one", displayHost: "remote" } } });
    assert.equal(remote.calls.updateSession[0]?.[3].planProgress, undefined);
    for (const stored of [{ agentId: "claude-code" }, { agentId: "codex", host: "remote" },
      { agentId: "codex", wslDistro: "Ubuntu" }, { agentId: "codex", headless: true }]) {
      const res = await callStatePost(body(), { ctx: { sessions: new Map([[localSessionKey(raw), stored]]) } });
      assert.equal(res.calls.updateSession[0]?.[3].planProgress, undefined, JSON.stringify(stored));
    }
  });
});

describe("OpenCode serve attach metadata", () => {
  const raw = "opencode:ses_attach123";
  const body = (extra = {}) => JSON.stringify({
    state: "working", event: "PreToolUse", agent_id: "opencode", hook_source: "opencode-plugin",
    session_id: raw, cwd: "C:\\project", opencode_attach_url: "http://0.0.0.0:4096/", ...extra,
  });

  it("accepts only local root v1 plugin metadata and normalizes wildcard listeners", async () => {
    const result = await callStatePost(body());
    assert.strictEqual(result.calls.updateSession[0][3].opencodeAttachUrl, "http://127.0.0.1:4096/");
    for (const extra of [{agent_id:"mimocode"},{hook_source:"opencode-plugin-v2"},{hook_source:"unverified"},
      {host:"remote"},{wsl_distro:"Ubuntu"},{headless:true}]) {
      const res = await callStatePost(body(extra));
      assert.strictEqual(res.calls.updateSession[0]?.[3].opencodeAttachUrl, undefined, JSON.stringify(extra));
    }
    const res = await callStatePost(body(), {options:{remoteProfile:{profileId:"remote-one",displayHost:"remote"}}});
    assert.strictEqual(res.calls.updateSession[0][3].opencodeAttachUrl, undefined);
  });

  it("uses explicit null to clear malformed or no-longer-serve targets", async () => {
    for (const value of [null,"http://u:secret@localhost:4096/","http://opencode.local","javascript:alert(1)"]) {
      const res = await callStatePost(body({opencode_attach_url:value}));
      assert.strictEqual(res.calls.updateSession[0][3].opencodeAttachUrl,null);
    }
  });

  it("metadata-only attach updates preserve lifecycle and refuse unknown or wrong-owner sessions", async () => {
    const api = makeMetadataStateRuntime();
    const sid = localSessionKey(raw);
    try {
      api.updateSession(sid,"working","PreToolUse",{agentId:"opencode",profileId:"local",rawSessionId:raw,
        cwd:"C:\\project",hookSource:"opencode-plugin"});
      const original = api.sessions.get(sid);
      const events = JSON.stringify(original.recentEvents), at = original.updatedAt;
      await callStatePost(body({metadata_only:true}), {ctx:{updateSessionMetadata:api.updateSessionMetadata}});
      assert.strictEqual(original.opencodeAttachUrl,"http://127.0.0.1:4096/");
      assert.strictEqual(original.opencodeAttachSource,"opencode-plugin");
      assert.strictEqual(original.updatedAt,at);
      assert.strictEqual(JSON.stringify(original.recentEvents),events);
      await callStatePost(body({metadata_only:true,opencode_attach_url:null}), {ctx:{updateSessionMetadata:api.updateSessionMetadata}});
      assert.strictEqual(original.opencodeAttachUrl,null);
      assert.strictEqual(api.updateSessionMetadata("missing",{opencodeAttachUrl:"http://localhost:4096/",opencodeAttachSource:"opencode-plugin"}),false);
      original.agentId="claude-code";
      assert.strictEqual(api.updateSessionMetadata(sid,{expectedAgentId:"opencode",opencodeAttachUrl:"http://localhost:4096/",opencodeAttachSource:"opencode-plugin"}),false);
    } finally { api.cleanup(); }
  });
});

describe("server-route-state health", () => {
  it("returns the same /state health payload and header", () => {
    const res = makeRes();

    sendStateHealthResponse(res, { getHookServerPort: () => 23334 });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.headers["Content-Type"], "application/json");
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.deepStrictEqual(JSON.parse(res.body), {
      ok: true,
      app: CLAWD_SERVER_ID,
      port: 23334,
    });
  });
});

describe("server-route-state Codex ambient-suggestion marker", () => {
  const AMBIENT_RAW = "codex:019d23d4-f1a9-7633-b9c7-758327137228";

  function ambientBody(extra = {}) {
    return JSON.stringify({
      state: "thinking",
      event: "UserPromptSubmit",
      agent_id: "codex",
      hook_source: "codex-official",
      session_id: AMBIENT_RAW,
      codex_internal_thread: "ambient_suggestions",
      source_pid: 42,
      ...extra,
    });
  }

  it("issue #1073 follow-up: passes a local official Codex ambient marker through to updateSession", async () => {
    const res = await callStatePost(ambientBody());
    assert.strictEqual(res.calls.updateSession.length, 1);
    assert.strictEqual(res.calls.updateSession[0][3].codexInternalThread, "ambient_suggestions");
  });

  it("issue #1073 follow-up: drops the ambient marker for a remote Codex profile", async () => {
    const res = await callStatePost(ambientBody(), {
      options: { remoteProfile: { profileId: "remote-1", displayHost: "remote-host" } },
    });
    assert.strictEqual(res.calls.updateSession.length, 1);
    assert.strictEqual(res.calls.updateSession[0][3].codexInternalThread, undefined);
  });

  it("issue #1073 follow-up: drops the ambient marker for another agent", async () => {
    const res = await callStatePost(ambientBody({ agent_id: "claude-code" }));
    assert.strictEqual(res.calls.updateSession.length, 1);
    assert.strictEqual(res.calls.updateSession[0][3].codexInternalThread, undefined);
  });
});

describe("server-route-state Codex title refresh marker", () => {
  const titleRaw = "codex:00000000-0000-4000-8000-000000000024";
  const titleBody = (extra = {}) => JSON.stringify({
    state: "thinking", event: "UserPromptSubmit", agent_id: "codex", hook_source: "codex-official",
    session_id: titleRaw, codex_internal_thread: "title_refresh", source_pid: 42, ...extra,
  });

  it("passes only the exact local official title refresh marker", async () => {
    const result = await callStatePost(titleBody());
    assert.strictEqual(result.statusCode, 200);
    assert.strictEqual(result.calls.updateSession.length, 1);
    assert.strictEqual(result.calls.updateSession[0][3].codexInternalThread, "title_refresh");
    for (const value of ["future_title_job", "title_refresh ", "TITLE_REFRESH", "", null, true, {}, ["title_refresh"]]) {
      const response = await callStatePost(titleBody({ codex_internal_thread: value }));
      assert.strictEqual(response.calls.updateSession.length, 1);
      assert.strictEqual(response.calls.updateSession[0][3].codexInternalThread, undefined, JSON.stringify(value));
    }
  });

  it("drops title refresh claims from other agents, nonofficial hooks, remote profiles and both WSL marker shapes", async () => {
    const cases = [
      { name: "other-agent", fields: { agent_id: "claude-code" } },
      { name: "jsonl-source", fields: { hook_source: "codex-jsonl" } },
      { name: "unverified-source", fields: { hook_source: "unverified" } },
      { name: "wsl-distro", fields: { wsl_distro: "Ubuntu" } },
      { name: "wsl-host", fields: { host: "wsl:Ubuntu" } },
      { name: "host", fields: { host: "remote-host" } },
      { name: "remote-profile", fields: {}, options: { remoteProfile: { profileId: "ssh-work", displayHost: "workbox" } } },
    ];
    for (const entry of cases) {
      const response = await callStatePost(titleBody(entry.fields), { options: entry.options });
      assert.strictEqual(response.calls.updateSession.length, 1, entry.name);
      assert.strictEqual(response.calls.updateSession[0][3].codexInternalThread, undefined, entry.name);
    }
  });

  it("routes a title thread lifecycle without hiding three real same-folder Desktop conversations or keeping it suppressed after SessionEnd", async () => {
    const state = makeClaudePhaseStateRuntime({ processKill: () => true });
    const runtime = createAgentRuntimeMain({
      getStateRuntime: () => state,
      updateSession: (...args) => state.updateSession(...args),
    });
    const ctx = { sessions: state.sessions, updateSession: runtime.updateSessionFromServer };
    const send = (raw, event, phase, extra = {}) => callStatePost(JSON.stringify({
      state: phase, event, agent_id: "codex", hook_source: "codex-official", session_id: raw,
      turn_id: `turn-${raw}`, cwd: "C:\\same-project", source_pid: 42, agent_pid: 84,
      codex_originator: "codex_work_desktop", ...extra,
    }), { ctx });
    try {
      const peers = ["codex:route-real-a", "codex:route-real-b", "codex:route-real-c"];
      for (const raw of peers) {
        await send(raw, "UserPromptSubmit", "thinking");
        await send(raw, "PreToolUse", "working");
      }
      const before = peers.map((raw) => JSON.stringify(state.sessions.get(localSessionKey(raw))));
      await send(titleRaw, "UserPromptSubmit", "thinking", { codex_internal_thread: "title_refresh" });
      for (const [event, phase] of [["Stop", "idle"], ["Interrupt", "idle"]]) {
        const response = await send(titleRaw, event, phase);
        assert.strictEqual(response.statusCode, 200);
        assert.strictEqual(state.sessions.has(localSessionKey(titleRaw)), false, event);
      }
      peers.forEach((raw, index) => assert.strictEqual(JSON.stringify(state.sessions.get(localSessionKey(raw))), before[index]));
      const snapshot = state.buildSessionSnapshot();
      assert.strictEqual(snapshot.hudTotalNonIdle, 3);
      assert.ok(snapshot.sessions.every((row) => !row.hiddenFromHud && row.state === "working"));

      await send(titleRaw, "SessionEnd", "sleeping");
      await send(titleRaw, "UserPromptSubmit", "thinking", { turn_id: "ordinary-user-after-teardown" });
      assert.strictEqual(state.sessions.get(localSessionKey(titleRaw)).state, "thinking");
      assert.strictEqual(state.sessions.size, 4, "a later genuine user conversation keeps its own identity");
    } finally {
      runtime.cleanup(); state.cleanup();
    }
  });
});

describe("server-route-state POST", () => {
  it("PR #1196 follow-up: routes local Codex state by rollout directory and defaults without one", async () => {
    const home = path.join(os.tmpdir(), "clawd-codex-state-profiles");
    const defaultHome = path.join(home, ".codex");
    const companyHome = path.join(home, "company-codex");
    const profiles = normalizeCodexProfileConfig({
      profiles: [{ id: "company", label: "Company", home: companyHome }],
    }, { home, env: {} });
    const rawSessionId = "codex:shared-state-id";
    const base = {
      agent_id: "codex",
      session_id: rawSessionId,
      hook_source: "codex-official",
      event: "UserPromptSubmit",
      state: "thinking",
      transcript_path: path.join(companyHome, "sessions", "rollout.jsonl"),
    };
    const personal = await callStatePost(JSON.stringify({
      ...base,
      transcript_path: path.join(defaultHome, "sessions", "rollout.jsonl"),
    }), { ctx: { getCodexProfiles: () => profiles } });
    assert.equal(personal.statusCode, 200);
    assert.equal(personal.calls.updateSession[0][0], localSessionKey(rawSessionId));
    assert.equal(Object.hasOwn(personal.calls.updateSession[0][3], "codexProfileId"), false);

    const company = await callStatePost(JSON.stringify(base), {
      ctx: { getCodexProfiles: () => profiles },
    });
    assert.equal(company.statusCode, 200, company.body);
    const companyIdentity = codexProfileIdentity(rawSessionId, profiles[1]);
    assert.equal(company.calls.updateSession[0][0], companyIdentity.sessionId);
    assert.equal(company.calls.updateSession[0][3].codexProfileId, "company");
    assert.equal(company.calls.updateSession[0][3].codexProfileLabel, "Company");
    assert.equal(company.calls.updateSession[0][3].rawSessionId, rawSessionId);

    for (const [configured, transcript] of [
      [profiles, undefined], [profiles.slice(0, 1), undefined], [profiles.slice(0, 1), "relative.jsonl"],
    ]) {
      const result = await callStatePost(JSON.stringify({ ...base, transcript_path: transcript }), {
        ctx: { getCodexProfiles: () => configured },
      });
      assert.equal(result.statusCode, 200);
      assert.equal(result.calls.updateSession[0][0], localSessionKey(rawSessionId));
      assert.equal(Object.hasOwn(result.calls.updateSession[0][3], "codexProfileId"), false);
    }
  });

  it("PR #1196 follow-up: a transcript-less Desktop side chat reaches state with two local profiles", async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-codex-side-chat-"));
    const profiles = normalizeCodexProfileConfig({
      profiles: [{ id: "company", label: "Company", home: path.join(home, "company") }],
    }, { home, env: {} });
    const api = makeMetadataStateRuntime();
    const runtime = createAgentRuntimeMain({
      codexProfiles: profiles,
      getStateRuntime: () => api,
      updateSession: api.updateSession,
    });
    t.after(() => { runtime.cleanup(); api.cleanup(); fs.rmSync(home, { recursive: true, force: true }); });
    const rawSessionId = "codex:aaaaaaaa-1111-4111-8111-111111111111";
    const body = {
      agent_id: "codex", session_id: rawSessionId, hook_source: "codex-official",
      event: "UserPromptSubmit", state: "thinking",
      codex_originator: "Codex Desktop", codex_client_ephemeral: true,
    };
    const ctx = {
      getCodexProfiles: runtime.getCodexProfiles,
      sessions: api.sessions,
      updateSession: runtime.updateSessionFromServer,
    };
    const result = await callStatePost(JSON.stringify(body), { ctx });
    assert.equal(result.statusCode, 200);
    const session = api.sessions.get(localSessionKey(rawSessionId));
    assert.equal(session.state, "thinking");
    assert.equal(session.codexClientEphemeral, true);
    assert.equal(Object.hasOwn(session, "codexProfileId"), false);

    const extra = await callStatePost(JSON.stringify({
      ...body,
      codex_client_ephemeral: undefined,
      transcript_path: path.join(profiles[1].home, "sessions", "rollout.jsonl"),
    }), { ctx });
    assert.equal(extra.statusCode, 200);
    const companyId = codexProfileIdentity(rawSessionId, profiles[1]).sessionId;
    assert.equal(api.sessions.get(companyId)?.codexProfileId, "company");
    assert.equal(api.sessions.get(localSessionKey(rawSessionId)).codexClientEphemeral, true);
  });

  it("rejects a parsed old-turn compaction after HTTP hooks start a newer Codex turn", async () => {
    const CodexLogMonitor = require("../agents/codex-log-monitor");
    const codexConfig = require("../agents/codex");
    class ManualCodexLogMonitor extends CodexLogMonitor { start() {} }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-codex-delayed-compaction-"));
    const fileName = "rollout-2026-03-25T15-10-51-019d23d4-f1a9-7633-b9c7-758327137228.jsonl";
    const filePath = path.join(dir, fileName);
    const rawId = "codex:019d23d4-f1a9-7633-b9c7-758327137228", sid = localSessionKey(rawId);
    const changes = [], sounds = [];
    const api = makeMetadataStateRuntime({
      theme: { ...metadataContractTheme, timings: { ...metadataContractTheme.timings, minDisplay: {} } },
      sendToRenderer: (...args) => changes.push(args), playSound: name => sounds.push(name), processKill: () => true,
    });
    const runtime = createAgentRuntimeMain({
      loadCodexLogMonitor: () => ManualCodexLogMonitor,
      loadCodexAgent: () => ({ ...codexConfig, logConfig: { ...codexConfig.logConfig, sessionDir: dir } }),
      getStateRuntime: () => api, updateSession: (...args) => api.updateSession(...args),
    });
    const post = (event, state, turnId) => callStatePost(JSON.stringify({
      agent_id: "codex", session_id: rawId, hook_source: "codex-official", event, state, turn_id: turnId,
    }), { ctx: { sessions: api.sessions, updateSession: (...args) => runtime.updateSessionFromServer(...args) } });
    const appendCompaction = turnId => fs.appendFileSync(filePath, JSON.stringify({ type: "event_msg",
      payload: { type: "item_completed", turn_id: turnId, item: { type: "ContextCompaction", id: "compact-item" } },
    }) + "\n");
    try {
      await post("UserPromptSubmit", "thinking", "old-turn");
      await post("Stop", "idle", "old-turn");
      const monitor = runtime.startCodexLogMonitor();
      monitor._findCodexWriterPid = () => null;
      fs.writeFileSync(filePath, JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "old-turn" } }) + "\n");
      monitor._pollFile(filePath, fileName);
      await post("UserPromptSubmit", "thinking", "new-turn");
      await post("PreToolUse", "working", "new-turn");
      const before = JSON.stringify(api.buildSessionSnapshot());
      changes.length = 0; sounds.length = 0;
      appendCompaction("old-turn");
      monitor._pollFile(filePath, fileName);
      assert.equal(api.sessions.get(sid).state, "working");
      assert.equal(JSON.stringify(api.buildSessionSnapshot()), before);
      assert.deepEqual(changes, []);
      assert.deepEqual(sounds, []);
      appendCompaction("new-turn");
      monitor._pollFile(filePath, fileName);
      assert.equal(api.getCurrentState(), "sweeping", "current-turn compaction must still pass");
    } finally {
      runtime.cleanup(); api.cleanup(); fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("backfills queued terminal-before-Pre accounting without consuming a newer plan approval", async () => {
    const sink = createMemoryRecapSink(), sounds = [], pendingPermissions = [];
    const api = makeClaudePhaseStateRuntime({ recapSink: sink, playSound: name => sounds.push(name), pendingPermissions });
    const rawId = "queued-stop-before-pre", sid = localSessionKey(rawId);
    const post = (name, extra = {}) => callStatePost(JSON.stringify(buildStateBody(name,
      { session_id: rawId, prompt_id: "queued", ...extra }, () => ({ pid: null }))), { ctx: {
      sessions: api.sessions, pendingPermissions,
      observeClaudeToolPhase: api.observeClaudeToolPhase, updateSession: api.updateSession,
    } });
    try {
      await post("UserPromptSubmit", { prompt_id: "original" }); await post("Stop", { prompt_id: "original" });
      await post("PostToolBatch", { tool_calls: [{ tool_use_id: "late-agent" }] });
      await post("Stop", { last_assistant_message: "fixture answer" });
      await post("UserPromptSubmit", { prompt_id: "new" });
      const pending = makePlanPermission(rawId); pendingPermissions.push(pending);
      const before = JSON.stringify(api.buildSessionSnapshot()), soundCount = sounds.length;
      const result = await post("PreToolUse", { tool_use_id: "late-agent", tool_name: "Read" });
      await post("PreToolUse", { tool_use_id: "late-agent", tool_name: "Read" });
      assert.equal(sink.snapshot().filter(event => event.metrics.includes("tool-call")).length, 1);
      assert.equal(JSON.stringify(api.buildSessionSnapshot()), before);
      assert.equal(sounds.length, soundCount); assert.equal(result.calls.resolved.length, 0);
      assert.strictEqual(pendingPermissions[0], pending);
    } finally { api.cleanup(); }
  });

  it("does not revive completed native child activity through a late synthetic hook", async () => {
    const api = makeClaudePhaseStateRuntime(), rawId = "native-stop-late-agent", sid = localSessionKey(rawId);
    const post = (name, extra = {}) => callStatePost(JSON.stringify(buildStateBody(name,
      { session_id: rawId, prompt_id: "same", ...extra }, () => ({ pid: null }))), { ctx: {
      sessions: api.sessions, observeClaudeToolPhase: api.observeClaudeToolPhase, updateSession: api.updateSession,
    } });
    try {
      await post("UserPromptSubmit");
      await post("PostToolBatch", { tool_calls: [{ tool_use_id: "agent-tool" }] });
      await post("PostToolUse", { tool_use_id: "agent-tool", tool_name: "Agent" });
      await post("SubagentStart", { agent_id: "child-a", agent_type: "Explore" });
      await post("SubagentStop", { agent_id: "child-a", agent_type: "Explore" });
      const before = JSON.stringify(api.buildSessionSnapshot());
      await post("PreToolUse", { tool_use_id: "agent-tool", tool_name: "Agent" });
      assert.equal(api.sessions.get(sid).state, "thinking");
      assert.equal(api.sessions.get(sid).subagentTracker.legacyFloor, false);
      assert.equal(JSON.stringify(api.buildSessionSnapshot()), before);
    } finally { api.cleanup(); }
  });

  it("does not consume Claude phase evidence for disabled, metadata-only or invalid-state requests", async () => {
    const base = { agent_id: "claude-code", session_id: "batch-session", state: "thinking",
      event: "UserPromptSubmit", prompt_id: "prompt-1" };
    for (const [body, disabled] of [[base, true], [{ ...base, metadata_only: true }, false],
      [{ ...base, state: "unknown-state" }, false]]) {
      let observed = 0;
      await callStatePost(JSON.stringify(body), { ctx: {
        isAgentEnabled: () => !disabled,
        observeClaudeToolPhase: () => { observed++; return { accept: true }; },
      } });
      assert.equal(observed, 0);
    }
  });
  it("passes only validated Claude prompt and batch identities to the state arbiter", async () => {
    const res = await callStatePost(JSON.stringify({ agent_id: "claude-code", session_id: "batch-session",
      state: "thinking", event: "PostToolBatch", prompt_id: "prompt-1", tool_use_ids: ["tool-1"] }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.calls.updateSession.length, 1);
    assert.equal(res.calls.updateSession[0][3].claudePromptId, "prompt-1");
    assert.deepStrictEqual(res.calls.updateSession[0][3].batchToolUseIds, ["tool-1"]);
    assert.equal(res.calls.resolved.length, 0);
  });

  it("drops malformed, foreign, child, and decorative batch events before state mutation", async () => {
    const base = { agent_id: "claude-code", session_id: "batch-session", state: "thinking",
      event: "PostToolBatch", prompt_id: "prompt-1", tool_use_ids: ["tool-1"] };
    for (const extra of [{ prompt_id: null }, { tool_use_ids: [] }, { tool_use_ids: ["tool-1", "tool-1"] },
      { agent_id: "codex" }, { subagent_id: "child-1" }, { svg: "x.svg" }, { state: "working" }]) {
      const res = await callStatePost(JSON.stringify({ ...base, ...extra }));
      assert.equal(res.statusCode, 204, JSON.stringify(extra));
      assert.equal(res.calls.updateSession.length, 0);
      assert.equal(res.calls.setState.length, 0);
      assert.equal(res.calls.resolved.length, 0);
    }
  });

  it("keeps an outstanding Claude permission when the batch phase arrives", async () => {
    const pending = makePlanPermission("batch-session");
    const res = await callStatePost(JSON.stringify({ agent_id: "claude-code", session_id: "batch-session",
      state: "thinking", event: "PostToolBatch", prompt_id: "prompt-1", tool_use_ids: ["tool-1"] }),
    { ctx: { pendingPermissions: [pending] } });
    assert.equal(res.statusCode, 204);
    assert.equal(res.calls.updateSession.length, 0);
    assert.equal(res.calls.resolved.length, 0);
  });

  it("does not settle matching batch IDs on disabled, metadata-only or malformed requests", async () => {
    const plan = { ...makePlanPermission("sid"), toolUseId: "plan" };
    const batch = { agent_id: "claude-code", session_id: "sid", event: "PostToolBatch",
      state: "thinking", prompt_id: "turn", tool_use_ids: ["plan"] };
    for (const [enabled, extra] of [[false, {}], [true, { metadata_only: true }], [true, { prompt_id: null }]]) {
      const res = await callStatePost(JSON.stringify({ ...batch, ...extra }), {
        ctx: { pendingPermissions: [plan], isAgentEnabled: () => enabled },
      });
      assert.strictEqual(res.statusCode, 204);
      assert.deepStrictEqual(res.calls.resolved, []);
      assert.deepStrictEqual(res.calls.updateSession, []);
    }
  });

  it("ignores a matching Claude batch ID in another session without blocking thinking", async () => {
    const other = { ...makePlanPermission("other"), toolUseId: "plan" };
    const res = await callStatePost(JSON.stringify({
      agent_id: "claude-code", session_id: "sid", event: "PostToolBatch", state: "thinking",
      prompt_id: "turn", tool_use_ids: ["plan"],
    }), { ctx: { pendingPermissions: [other] } });
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.calls.resolved, []);
    assert.strictEqual(res.calls.updateSession.length, 1);
  });

  it("settles a Claude question before pending permissions can veto batch thinking", async t => {
    const rawId = "batch-question";
    const toolName = "AskUserQuestion";
    const input = { questions: [{ question: "Pick one" }] };
    const question = {
      ...makePlanPermission(rawId), toolName, isElicitation: true, toolInputFingerprint: buildToolInputFingerprint(input),
      interaction: classifyPermissionInteraction({ agentId: "claude-code", toolName }),
    };
    const pendingPermissions = [];
    const api = makeClaudePhaseStateRuntime({ pendingPermissions });
    t.after(() => api.cleanup());
    const resolved = [];
    const ctx = {
      sessions: api.sessions, pendingPermissions,
      observeClaudeToolPhase: api.observeClaudeToolPhase, updateSession: api.updateSession,
      resolvePermissionEntry(perm, behavior) {
        resolved.push([perm, behavior]);
        pendingPermissions.splice(pendingPermissions.indexOf(perm), 1);
      },
    };
    const post = (event, fields) => callStatePost(JSON.stringify(buildStateBody(event,
      { session_id: rawId, prompt_id: "turn", ...fields }, () => ({}))), { ctx });
    await post("UserPromptSubmit");
    pendingPermissions.push(question);
    await post("PreToolUse", { tool_name: toolName, tool_input: input, tool_use_id: "ask" });
    assert.strictEqual(question.toolUseId, "ask");
    assert.deepStrictEqual(resolved, []);
    assert.notStrictEqual(api.sessions.get(question.sessionId).state, "thinking");
    const res = await post("PostToolBatch", { tool_calls: [{ tool_use_id: "ask" }] });
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(resolved, [[question, "no-decision"]]);
    assert.strictEqual(api.sessions.get(question.sessionId).state, "thinking");
  });

  it("settles every matching main decision but keeps batch thinking blocked by other approvals", async () => {
    const plan = { ...makePlanPermission("sid"), toolUseId: "plan" };
    const second = { ...plan, toolUseId: "second" };
    const child = { ...plan, subagentId: "child", toolUseId: "child-plan" };
    const read = { ...plan, toolName: "Read", toolUseId: "read",
      interaction: classifyPermissionInteraction({ agentId: "claude-code", toolName: "Read" }) };
    const pendingPermissions = [plan, second, child, read];
    const resolved = [];
    const res = await callStatePost(JSON.stringify({
      agent_id: "claude-code", session_id: "sid", event: "PostToolBatch", state: "thinking",
      prompt_id: "turn", tool_use_ids: ["plan", "second", "child-plan", "read"],
    }), { ctx: {
      pendingPermissions,
      resolvePermissionEntry(perm, behavior) {
        resolved.push([perm, behavior]);
        pendingPermissions.splice(pendingPermissions.indexOf(perm), 1);
      },
    } });
    assert.deepStrictEqual(resolved, [[plan, "no-decision"], [second, "no-decision"]]);
    assert.deepStrictEqual(pendingPermissions, [child, read]);
    assert.strictEqual(res.statusCode, 204);
    assert.deepStrictEqual(res.calls.updateSession, []);
  });

  it("does not bind or settle a plan without one matching PreToolUse from the same source", async () => {
    const plan = { ...makePlanPermission("sid"), toolInputFingerprint: "input" };
    const pre = { agent_id: "claude-code", session_id: "sid", state: "working", event: "PreToolUse",
      tool_name: "ExitPlanMode", tool_use_id: "plan", tool_input_fingerprint: "input" };
    for (const pendingPermissions of [
      [{ ...plan, toolInputFingerprint: "different" }],
      [{ ...plan }, { ...plan }],
      [{ ...plan, subagentId: "child" }],
    ]) {
      const ctx = { pendingPermissions };
      const before = await callStatePost(JSON.stringify(pre), { ctx });
      assert.strictEqual(before.statusCode, 200);
      assert.deepStrictEqual(before.calls.resolved, []);
      assert.ok(pendingPermissions.every(perm => !perm.toolUseId));
      const batch = await callStatePost(JSON.stringify({
        agent_id: "claude-code", session_id: "sid", event: "PostToolBatch", state: "thinking",
        prompt_id: "turn", tool_use_ids: ["plan"],
      }), { ctx });
      assert.strictEqual(batch.statusCode, 204);
      assert.deepStrictEqual(batch.calls.resolved, []);
    }
  });

  it("preserves a newer Claude phase and permission when a retired Stop arrives", async () => {
    const api = makeMetadataStateRuntime();
    const sid = localSessionKey("batch-session");
    try {
      api.updateSession(sid, "thinking", "UserPromptSubmit", { agentId: "claude-code", claudePromptId: "old-prompt" });
      api.updateSession(sid, "thinking", "UserPromptSubmit", { agentId: "claude-code", claudePromptId: "new-prompt" });
      const pending = makePlanPermission("batch-session");
      const res = await callStatePost(JSON.stringify({ agent_id: "claude-code", session_id: "batch-session",
        state: "attention", event: "Stop", prompt_id: "old-prompt" }), { ctx: {
          pendingPermissions: [pending], observeClaudeToolPhase: api.observeClaudeToolPhase,
          updateSession: api.updateSession,
        } });
      assert.equal(res.statusCode, 200);
      assert.equal(res.calls.resolved.length, 0);
      assert.equal(api.sessions.get(sid).state, "thinking");
    } finally { api.cleanup(); }
  });
  it("cleans only the exact retired Claude tool request while preserving a newer plan", async () => {
    const api = makeClaudePhaseStateRuntime();
    const sid = localSessionKey("retired-tool-cleanup");
    try {
      api.updateSession(sid, "thinking", "UserPromptSubmit", { agentId: "claude-code", claudePromptId: "old" });
      api.updateSession(sid, "working", "PreToolUse", { agentId: "claude-code", claudePromptId: "old", toolUseId: "old-tool" });
      api.updateSession(sid, "thinking", "UserPromptSubmit", { agentId: "claude-code", claudePromptId: "new" });
      const oldRequest = { res: {}, sessionId: sid, agentId: "claude-code", toolUseId: "old-tool", toolName: "Read" };
      const newPlan = makePlanPermission("retired-tool-cleanup");
      const res = await callStatePost(JSON.stringify({ agent_id: "claude-code", session_id: "retired-tool-cleanup",
        state: "working", event: "PostToolUse", prompt_id: "old", tool_use_id: "old-tool", tool_name: "Read" }), {
        ctx: { sessions: api.sessions, pendingPermissions: [oldRequest, newPlan],
          observeClaudeToolPhase: api.observeClaudeToolPhase, updateSession: api.updateSession },
      });
      assert.equal(res.calls.resolved.length, 1);
      assert.strictEqual(res.calls.resolved[0].perm, oldRequest);
      assert.equal(api.sessions.get(sid).state, "thinking");
    } finally { api.cleanup(); }
  });

  it("cannot bypass retired Claude phase protection with a decorative SVG", async () => {
    const api = makeClaudePhaseStateRuntime();
    const sid = localSessionKey("retired-decorative");
    try {
      api.updateSession(sid, "thinking", "UserPromptSubmit", { agentId: "claude-code", claudePromptId: "old" });
      api.updateSession(sid, "thinking", "UserPromptSubmit", { agentId: "claude-code", claudePromptId: "new" });
      const res = await callStatePost(JSON.stringify({ agent_id: "claude-code", session_id: "retired-decorative",
        state: "working", event: "PreToolUse", prompt_id: "old", svg: "x.svg", model: "metadata-model" }), {
        ctx: { sessions: api.sessions, observeClaudeToolPhase: api.observeClaudeToolPhase, updateSession: api.updateSession },
      });
      assert.equal(res.calls.setState.length, 0);
      assert.equal(api.sessions.get(sid).state, "thinking");
      assert.equal(api.sessions.get(sid).model, "metadata-model");
    } finally { api.cleanup(); }
  });

  it("does not match a retired Claude result to a newer request by repeated input fingerprint", async () => {
    const api = makeClaudePhaseStateRuntime();
    const sid = localSessionKey("retired-fingerprint");
    try {
      api.updateSession(sid, "thinking", "UserPromptSubmit", { agentId: "claude-code", claudePromptId: "old" });
      api.updateSession(sid, "working", "PreToolUse", { agentId: "claude-code", claudePromptId: "old", toolUseId: "old-tool" });
      api.updateSession(sid, "thinking", "UserPromptSubmit", { agentId: "claude-code", claudePromptId: "new" });
      const newerRequest = { res: {}, sessionId: sid, agentId: "claude-code", toolName: "Bash",
        toolInputFingerprint: "repeated-input" };
      const res = await callStatePost(JSON.stringify({ agent_id: "claude-code", session_id: "retired-fingerprint",
        state: "working", event: "PostToolUse", prompt_id: "old", tool_use_id: "old-tool",
        tool_name: "Bash", tool_input_fingerprint: "repeated-input" }), { ctx: {
        sessions: api.sessions, pendingPermissions: [newerRequest],
        observeClaudeToolPhase: api.observeClaudeToolPhase, updateSession: api.updateSession,
      } });
      assert.equal(res.calls.resolved.length, 0);
      assert.equal(api.sessions.get(sid).state, "thinking");
    } finally { api.cleanup(); }
  });

  it("does not promote a retired Claude prompt fallback into a formal metadata title", async () => {
    const api = makeClaudePhaseStateRuntime();
    const sid = localSessionKey("retired-prompt-title");
    try {
      api.updateSession(sid, "thinking", "UserPromptSubmit", { agentId: "claude-code", claudePromptId: "old" });
      api.updateSession(sid, "thinking", "UserPromptSubmit", {
        agentId: "claude-code", claudePromptId: "new", sessionTitle: "formal chat name",
      });
      const res = await callStatePost(JSON.stringify(buildStateBody("UserPromptSubmit",
        { session_id: "retired-prompt-title", prompt_id: "old", prompt: "late fallback text" },
        () => ({ pid: null }))), { ctx: {
        sessions: api.sessions, observeClaudeToolPhase: api.observeClaudeToolPhase, updateSession: api.updateSession,
      } });
      assert.equal(res.statusCode, 200);
      assert.equal(api.sessions.get(sid).sessionTitle, "formal chat name");
      assert.equal(api.sessions.get(sid).sessionTitleFromPrompt, false);
      assert.equal(api.sessions.get(sid).state, "thinking");
    } finally { api.cleanup(); }
  });

  for (const foreignEvent of ["PreToolUse", "PostToolUse", "Stop"]) {
    it(`still completes the open Claude prompt after unseen ${foreignEvent} through /state`, async () => {
      const sounds = [];
      const api = makeClaudePhaseStateRuntime({ playSound: name => sounds.push(name) });
      const rawId = "unseen-prompt-arrival", sid = localSessionKey(rawId);
      const post = (name, extra = {}) => callStatePost(JSON.stringify(buildStateBody(name,
        { session_id: rawId, prompt_id: "open", ...extra }, () => ({ pid: null }))), { ctx: {
        sessions: api.sessions, observeClaudeToolPhase: api.observeClaudeToolPhase, updateSession: api.updateSession,
      } });
      try {
        await post("UserPromptSubmit");
        await post("PreToolUse", { tool_name: "Read", tool_use_id: "open-tool" });
        await post(foreignEvent, { prompt_id: "unseen", tool_name: "Read", tool_use_id: "unseen-tool" });
        await post("PostToolUse", { tool_name: "Read", tool_use_id: "open-tool" });
        sounds.length = 0;
        await post("Stop");
        assert.equal(api.sessions.get(sid).state, "idle");
        assert.equal(api.deriveSessionBadge(api.sessions.get(sid)), "done");
        assert.deepEqual(sounds, ["complete"]);
      } finally { api.cleanup(); }
    });
  }

  for (const multi of [false, true]) {
    for (const tail of ["PreToolUse", "PostToolUseFailure"]) {
      it(`recovers a reordered Claude ${multi ? "parallel" : "single-tool"} batch via ${tail} through /state`, async () => {
        const pendingPermissions = [];
        const api = makeClaudePhaseStateRuntime({ pendingPermissions });
        const rawId = "reordered-claude-batch", sid = localSessionKey(rawId);
        const post = (name, extra = {}) => callStatePost(JSON.stringify(buildStateBody(name,
          { session_id: rawId, prompt_id: "open", ...extra }, () => ({ pid: null }))), { ctx: {
          sessions: api.sessions, pendingPermissions,
          observeClaudeToolPhase: api.observeClaudeToolPhase, updateSession: api.updateSession,
        } });
        try {
          await post("UserPromptSubmit");
          if (multi) await post("PreToolUse", { tool_use_id: "slow-tool", tool_name: "Read" });
          const toolIds = multi ? ["slow-tool", "fast-tool"] : ["fast-tool"];
          await post("PostToolBatch", { tool_calls: toolIds.map(tool_use_id => ({ tool_use_id })) });
          if (tail === "PostToolUseFailure") pendingPermissions.push({ res: {}, sessionId: sid,
            agentId: "claude-code", toolUseId: "fast-tool", toolName: "Bash" });
          const response = await post(tail, { tool_use_id: "fast-tool", tool_name: "Bash", error: "fixture failure" });
          assert.equal(api.sessions.get(sid).state, "thinking");
          if (tail === "PostToolUseFailure") {
            assert.equal(api.getCurrentState(), "error");
            assert.equal(response.calls.resolved.length, 1);
            pendingPermissions.length = 0;
          }
          await post("PreToolUse", { tool_use_id: "fast-tool", tool_name: "Bash" });
          await post("PostToolUse", { tool_use_id: "fast-tool", tool_name: "Bash" });
          assert.equal(api.sessions.get(sid).state, "thinking");
          await post("PreToolUse", { tool_use_id: "next-tool", tool_name: "Read" });
          await post("PostToolBatch", { tool_calls: [{ tool_use_id: "next-tool" }] });
          assert.equal(api.sessions.get(sid).state, "thinking");
        } finally { api.cleanup(); }
      });
    }
  }

  it("accepts a queued Claude turn with a new prompt id and no second UserPromptSubmit", async () => {
    const api = makeClaudePhaseStateRuntime();
    const rawId = "queued-claude-turn";
    const sid = localSessionKey(rawId);
    const post = (name, extra = {}) => {
      const body = buildStateBody(name, { session_id: rawId, prompt_id: "original", ...extra },
        () => ({ pid: null }));
      assert.ok(body);
      return callStatePost(JSON.stringify(body), { ctx: {
        sessions: api.sessions, observeClaudeToolPhase: api.observeClaudeToolPhase, updateSession: api.updateSession,
      } });
    };
    try {
      await post("UserPromptSubmit");
      await post("UserPromptSubmit");
      await post("Stop");
      const start = await post("PreToolUse", { prompt_id: "queued", tool_name: "Read", tool_use_id: "queued-tool" });
      assert.equal(start.statusCode, 200);
      assert.equal(api.sessions.get(sid).state, "executing");
      await post("PostToolUse", { prompt_id: "queued", tool_name: "Read", tool_use_id: "queued-tool" });
      await post("PostToolBatch", { prompt_id: "queued", tool_calls: [{ tool_use_id: "queued-tool" }] });
      assert.equal(api.sessions.get(sid).state, "thinking");
      await post("Stop", { prompt_id: "queued" });
      await post("SessionEnd", { prompt_id: "queued" });
      assert.equal(api.sessions.has(sid), false);
    } finally { api.cleanup(); }
  });

  it("retains a queued first batch ahead of its tool through the real hook and HTTP path", async () => {
    const sink = createMemoryRecapSink(), pendingPermissions = [];
    const api = makeClaudePhaseStateRuntime({ recapSink: sink, pendingPermissions });
    const rawId = "queued-batch-before-pre", sid = localSessionKey(rawId);
    const post = (name, extra = {}) => callStatePost(JSON.stringify(buildStateBody(name,
      { session_id: rawId, prompt_id: "queued", ...extra }, () => ({ pid: null }))), { ctx: {
      sessions: api.sessions, pendingPermissions,
      observeClaudeToolPhase: api.observeClaudeToolPhase, updateSession: api.updateSession,
    } });
    try {
      await post("UserPromptSubmit", { prompt_id: "original" });
      await post("Stop", { prompt_id: "original" });
      await post("PostToolBatch", { tool_calls: [{ tool_use_id: "queued-tool" }] });
      assert.equal(api.sessions.get(sid).state, "idle");
      await post("PostToolUse", { tool_use_id: "queued-tool", tool_name: "Read" });
      assert.equal(api.sessions.get(sid).state, "thinking");
      await post("PreToolUse", { tool_use_id: "queued-tool", tool_name: "Read" });
      await post("PreToolUse", { tool_use_id: "queued-tool", tool_name: "Read" });
      assert.equal(api.sessions.get(sid).state, "thinking");
      assert.equal(sink.snapshot().filter(event => event.metrics.includes("tool-call")).length, 1);
      await post("PreToolUse", { tool_use_id: "next-tool", tool_name: "Read" });
      await post("PostToolBatch", { tool_calls: [{ tool_use_id: "next-tool" }] });
      assert.equal(api.sessions.get(sid).state, "thinking");
      await post("Stop");
      assert.equal(api.deriveSessionBadge(api.sessions.get(sid)), "done");
    } finally { api.cleanup(); }
  });

  it("recovers a Claude tool result that arrives before its own start through /state", async () => {
    const sink = createMemoryRecapSink(), pendingPermissions = [];
    const api = makeClaudePhaseStateRuntime({ recapSink: sink, pendingPermissions });
    const rawId = "result-before-start", sid = localSessionKey(rawId);
    const post = (name, extra = {}) => callStatePost(JSON.stringify(buildStateBody(name,
      { session_id: rawId, prompt_id: "open", ...extra }, () => ({ pid: null }))), { ctx: {
      sessions: api.sessions, pendingPermissions,
      observeClaudeToolPhase: api.observeClaudeToolPhase, updateSession: api.updateSession,
    } });
    try {
      await post("UserPromptSubmit");
      await post("PostToolUse", { tool_use_id: "first-tool", tool_name: "Read" });
      await post("PreToolUse", { tool_use_id: "first-tool", tool_name: "Read" });
      await post("PostToolBatch", { tool_calls: [{ tool_use_id: "first-tool" }] });
      assert.equal(api.sessions.get(sid).state, "thinking");
      await post("PreToolUse", { tool_use_id: "second-tool", tool_name: "Read" });
      await post("PostToolUse", { tool_use_id: "second-tool", tool_name: "Read" });
      await post("PostToolBatch", { tool_calls: [{ tool_use_id: "second-tool" }] });
      assert.equal(api.sessions.get(sid).state, "thinking");
      assert.equal(sink.snapshot().filter(event => event.metrics.includes("tool-call")).length, 2);
      await post("Stop");
      assert.equal(api.deriveSessionBadge(api.sessions.get(sid)), "done");
    } finally { api.cleanup(); }
  });

  it("does not settle an unrelated approval when a retained batch completes", async () => {
    const pendingPermissions = [];
    const api = makeClaudePhaseStateRuntime({ pendingPermissions });
    const rawId = "batch-unrelated-approval", sid = localSessionKey(rawId);
    const post = (name, extra = {}) => callStatePost(JSON.stringify(buildStateBody(name,
      { session_id: rawId, prompt_id: "same", ...extra }, () => ({ pid: null }))), { ctx: {
      sessions: api.sessions, pendingPermissions,
      observeClaudeToolPhase: api.observeClaudeToolPhase, updateSession: api.updateSession,
    } });
    try {
      await post("UserPromptSubmit");
      await post("PostToolBatch", { tool_calls: [{ tool_use_id: "late-tool" }] });
      const own = { res: {}, sessionId: sid, agentId: "claude-code", toolUseId: "late-tool", toolName: "Read" };
      const other = { res: {}, sessionId: sid, agentId: "claude-code", toolUseId: "other-tool", toolName: "Bash" };
      pendingPermissions.push(own, other);
      const reply = await post("PostToolUse", { tool_use_id: "late-tool", tool_name: "Read" });
      assert.equal(api.sessions.get(sid).state, "working");
      assert.equal(reply.calls.resolved.length, 1);
      assert.strictEqual(reply.calls.resolved[0].perm, own);
    } finally { api.cleanup(); }
  });

  it("handles an additional same-prompt Claude message and resets its display hint and plan dialog", async () => {
    const api = makeClaudePhaseStateRuntime();
    const rawId = "same-prompt-message";
    const sid = localSessionKey(rawId);
    try {
      api.updateSession(sid, "thinking", "UserPromptSubmit", { agentId: "claude-code", claudePromptId: "same" });
      api.updateSession(sid, "working", "PreToolUse", { agentId: "claude-code", claudePromptId: "same", toolUseId: "ongoing-tool" });
      api.sessions.get(sid).displayHint = "code";
      const pending = makePlanPermission(rawId);
      const res = await callStatePost(JSON.stringify(buildStateBody("UserPromptSubmit",
        { session_id: rawId, prompt_id: "same", prompt: "continue the fixture" }, () => ({ pid: null }))), { ctx: {
        pendingPermissions: [pending], sessions: api.sessions,
        observeClaudeToolPhase: api.observeClaudeToolPhase, updateSession: api.updateSession,
      } });
      assert.equal(res.statusCode, 200);
      assert.equal(res.calls.resolved.length, 1);
      assert.strictEqual(res.calls.resolved[0].perm, pending);
      assert.equal(api.sessions.get(sid).displayHint, null);
      assert.notEqual(api.updateSession(sid, "thinking", "PostToolBatch", {
        agentId: "claude-code", claudePromptId: "same", batchToolUseIds: ["ongoing-tool"],
      }), false);
      assert.equal(api.sessions.get(sid).state, "thinking");
    } finally { api.cleanup(); }
  });

  for (const batchFirst of [true, false]) {
    it(`retains Claude tool failures and matching permission cleanup when batchFirst=${batchFirst}`, async () => {
      const pendingPermissions = [];
      const api = makeClaudePhaseStateRuntime({ pendingPermissions });
      const rawId = "failed-batch";
      const sid = localSessionKey(rawId);
      const post = (name, extra = {}) => callStatePost(JSON.stringify(buildStateBody(name,
        { session_id: rawId, prompt_id: "failure-prompt", tool_use_id: "failed-tool", tool_name: "Read", ...extra },
        () => ({ pid: null }))), { ctx: {
        sessions: api.sessions, pendingPermissions,
        observeClaudeToolPhase: api.observeClaudeToolPhase, updateSession: api.updateSession,
      } });
      try {
        await post("UserPromptSubmit");
        await post("PreToolUse");
        if (batchFirst) await post("PostToolBatch", { tool_calls: [{ tool_use_id: "failed-tool" }] });
        const permission = { res: {}, sessionId: sid, agentId: "claude-code", toolUseId: "failed-tool", toolName: "Read" };
        pendingPermissions.push(permission);
        const failure = await post("PostToolUseFailure", { error: "fixture failure" });
        assert.equal(failure.statusCode, 200);
        assert.equal(api.getCurrentState(), "error");
        if (batchFirst) assert.equal(api.sessions.get(sid).state, "thinking");
        assert.equal(failure.calls.resolved.length, 1);
        assert.strictEqual(failure.calls.resolved[0].perm, permission);
        pendingPermissions.length = 0;
        if (!batchFirst) {
          await post("PostToolBatch", { tool_calls: [{ tool_use_id: "failed-tool" }] });
          assert.equal(api.sessions.get(sid).state, "thinking");
        }
      } finally { api.cleanup(); }
    });
  }

  for (const resultEvent of ["PostToolUse", "PostToolUseFailure"]) {
    it(`registers fresh same-prompt Claude tools after a vetoed Stop, including ${resultEvent}`, async () => {
      const api = makeClaudePhaseStateRuntime();
      const rawId = "vetoed-stop-continuation";
      const sid = localSessionKey(rawId);
      const post = (name, extra = {}) => callStatePost(JSON.stringify(buildStateBody(name,
        { session_id: rawId, prompt_id: "continued", ...extra }, () => ({ pid: null }))), { ctx: {
        sessions: api.sessions, observeClaudeToolPhase: api.observeClaudeToolPhase, updateSession: api.updateSession,
      } });
      try {
        await post("UserPromptSubmit");
        await post("Stop", { stop_hook_active: true });
        await post("PreToolUse", { tool_name: "Read", tool_use_id: "continued-tool" });
        const result = await post(resultEvent, { tool_name: "Read", tool_use_id: "continued-tool", error: "fixture" });
        assert.equal(result.statusCode, 200);
        assert.equal(api.getCurrentState(), resultEvent === "PostToolUseFailure" ? "error" : "working");
        await post("PostToolBatch", { tool_calls: [{ tool_use_id: "continued-tool" }] });
        assert.equal(api.sessions.get(sid).state, "thinking");
      } finally { api.cleanup(); }
    });
  }

  it("treats Claude SessionEnd as authoritative even with a retired prompt id", async () => {
    const api = makeClaudePhaseStateRuntime();
    const sid = localSessionKey("end-with-retired-prompt");
    try {
      api.updateSession(sid, "thinking", "UserPromptSubmit", { agentId: "claude-code", claudePromptId: "old" });
      api.updateSession(sid, "thinking", "UserPromptSubmit", { agentId: "claude-code", claudePromptId: "new" });
      const pending = makePlanPermission("end-with-retired-prompt");
      const res = await callStatePost(JSON.stringify({
        agent_id: "claude-code", session_id: "end-with-retired-prompt", event: "SessionEnd", state: "idle", prompt_id: "old",
      }), { ctx: {
        pendingPermissions: [pending], sessions: api.sessions,
        observeClaudeToolPhase: api.observeClaudeToolPhase, updateSession: api.updateSession,
      } });
      assert.equal(res.statusCode, 200);
      assert.equal(res.calls.resolved.length, 1);
      assert.equal(res.calls.resolved[0].behavior, "no-decision");
      assert.equal(api.sessions.has(sid), false);
    } finally { api.cleanup(); }
  });

  it("keeps settled Claude success tails metadata and exact permission cleanup without replacing thinking", async () => {
    const api = makeClaudePhaseStateRuntime();
    const sid = localSessionKey("settled-success-tail");
    try {
      const opts = { agentId: "claude-code", claudePromptId: "same", toolUseId: "settled-tool" };
      api.updateSession(sid, "thinking", "UserPromptSubmit", opts);
      api.updateSession(sid, "working", "PreToolUse", opts);
      api.updateSession(sid, "thinking", "PostToolBatch", { ...opts, batchToolUseIds: ["settled-tool"] });
      const before = api.sessions.get(sid).updatedAt;
      const permission = { res: {}, sessionId: sid, agentId: "claude-code", toolUseId: "settled-tool", toolName: "Read" };
      const res = await callStatePost(JSON.stringify({ agent_id: "claude-code", session_id: "settled-success-tail",
        state: "working", event: "PostToolUse", prompt_id: "same", tool_use_id: "settled-tool",
        tool_name: "Read", session_title: "native title", model: "fixture-model" }), { ctx: {
        pendingPermissions: [permission], sessions: api.sessions,
        observeClaudeToolPhase: api.observeClaudeToolPhase, updateSession: api.updateSession,
      } });
      assert.equal(res.calls.resolved.length, 1);
      assert.equal(api.sessions.get(sid).state, "thinking");
      assert.equal(api.sessions.get(sid).updatedAt, before);
      assert.equal(api.sessions.get(sid).sessionTitle, "native title");
      assert.equal(api.sessions.get(sid).model, "fixture-model");
    } finally { api.cleanup(); }
  });

  it("opens a read-only DSH reminder from the bridge question channel", async () => {
    const sid = localSessionKey("deepseek-harness:ask");
    const asked = await callStatePost(JSON.stringify({
      agent_id: "deepseek-harness",
      hook_source: "dsh-plugin",
      session_id: "deepseek-harness:ask",
      dsh_question: { phase: "request" },
    }));

    assert.strictEqual(asked.statusCode, 200);
    assert.deepStrictEqual(asked.calls.dshInputShown, [
      { sessionId: sid, sourcePid: null, agentPid: null, dshCarrier: null, host: null, rawSessionId: "deepseek-harness:ask" },
    ]);
    assert.deepStrictEqual(asked.calls.updateSession, [],
      "a pending question is not a session lifecycle event");
    assert.deepStrictEqual(asked.calls.userInputShown, []);
  });

  it("closes the DSH reminder for the session when the bridge reports resolved", async () => {
    const sid = localSessionKey("deepseek-harness:ask-resolved");
    const resolved = await callStatePost(JSON.stringify({
      agent_id: "deepseek-harness",
      hook_source: "dsh-plugin",
      session_id: "deepseek-harness:ask-resolved",
      dsh_question: { phase: "resolved" },
    }));

    assert.strictEqual(resolved.statusCode, 200);
    assert.strictEqual(resolved.body, "ok");
    assert.deepStrictEqual(resolved.calls.dshInputCleared, [[sid, "dsh-question-resolved"]]);
    assert.deepStrictEqual(resolved.calls.dshInputShown, []);
    assert.deepStrictEqual(resolved.calls.updateSession, [],
      "a question resolution is not a session lifecycle event");
  });

  it("closes the DSH reminder as soon as DSH moves on", async () => {
    const sid = localSessionKey("deepseek-harness:ask-close");
    const fence = createDshStateSequenceFence();
    const post = (extra) => callStatePost(JSON.stringify({
      agent_id: "deepseek-harness",
      hook_source: "dsh-plugin",
      session_id: "deepseek-harness:ask-close",
      ...extra,
    }), { options: { dshStateSequenceFence: fence } });

    await post({ event: "SessionStart", state: "idle", session_seq: 0 });
    const nextTool = await post({ event: "PreToolUse", state: "working", tool_name: "run_code", event_seq: 0 });
    assert.strictEqual(nextTool.statusCode, 200);
    assert.deepStrictEqual(nextTool.calls.dshInputCleared, [[sid, "dsh-agent-moved-on"]]);

    const stopped = await post({ event: "Stop", state: "attention", event_seq: 1 });
    assert.deepStrictEqual(stopped.calls.dshInputCleared, [[sid, "dsh-agent-moved-on"]]);
  });

  it("keeps subagent and foreign-source DSH questions out of the reminder card", async () => {
    const body = (extra) => JSON.stringify({
      agent_id: "deepseek-harness",
      hook_source: "dsh-plugin",
      session_id: "deepseek-harness:ask-quiet",
      dsh_question: { phase: "request" },
      ...extra,
    });

    const subagent = await callStatePost(body({ headless: true }));
    assert.deepStrictEqual(subagent.calls.dshInputShown, []);

    const foreign = await callStatePost(body({ hook_source: "external" }));
    assert.deepStrictEqual(foreign.calls.dshInputShown, []);
    assert.deepStrictEqual(foreign.calls.dshInputCleared, []);

    const foreignResolved = await callStatePost(body({
      hook_source: "external",
      dsh_question: { phase: "resolved" },
    }));
    assert.deepStrictEqual(foreignResolved.calls.dshInputCleared, []);
  });

  it("enforces DSH upstream sequence order across created, event, and disposed callbacks", async () => {
    const fence = createDshStateSequenceFence();
    const post = (event, state, sequence = {}) => callStatePost(JSON.stringify({
      agent_id: "deepseek-harness",
      hook_source: "dsh-plugin",
      session_id: "deepseek-harness:ordered",
      event,
      state,
      ...sequence,
    }), { options: { dshStateSequenceFence: fence } });

    const started = await post("SessionStart", "idle", { session_seq: 0 });
    const event = await post("UserPromptSubmit", "thinking", { event_seq: 0 });
    const duplicate = await post("PreToolUse", "working", { event_seq: 0 });
    const ended = await post("SessionEnd", "sleeping", { session_seq: 1 });
    const late = await post("Stop", "attention", { event_seq: 1 });

    assert.strictEqual(started.statusCode, 200);
    assert.strictEqual(event.statusCode, 200);
    assert.strictEqual(duplicate.statusCode, 204);
    assert.deepStrictEqual(duplicate.calls.updateSession, []);
    assert.deepStrictEqual(duplicate.calls.recorder.map((entry) => entry.outcome).filter(Boolean), ["unsupported"]);
    assert.strictEqual(ended.statusCode, 200);
    assert.strictEqual(late.statusCode, 204);
    assert.deepStrictEqual(late.calls.updateSession, []);
  });

  it("accepts DSH projection metadata without consuming a lifecycle event sequence", async () => {
    const fence = createDshStateSequenceFence();
    const metadataCalls = [];
    const common = {
      agent_id: "deepseek-harness",
      hook_source: "dsh-plugin",
      session_id: "deepseek-harness:projected",
    };
    const post = (body) => callStatePost(JSON.stringify({ ...common, ...body }), {
      ctx: { updateSessionMetadata: acceptedMetadataSpy(metadataCalls) },
      options: { dshStateSequenceFence: fence },
    });
    const started = await post({ event: "SessionStart", state: "idle", session_seq: 0 });
    const metadata = await post({
      metadata_only: true,
      session_title: "Fix DSH integration",
      context_usage: { used: 78, limit: 100, percent: 78 },
    });
    const event = await post({ event: "UserPromptSubmit", state: "thinking", event_seq: 0 });
    assert.strictEqual(started.statusCode, 200);
    assert.strictEqual(metadata.statusCode, 204);
    assert.strictEqual(metadata.headers[CLAWD_METADATA_ACCEPTED_HEADER], "1");
    assert.strictEqual(metadata.calls.updateSession.length, 0);
    assert.deepStrictEqual(metadataCalls[0][1], {
      sessionTitle: "Fix DSH integration",
      contextUsage: { used: 78, limit: 100, percent: 78 },
      contextUsageOrigin: null,
      expectedAgentId: "deepseek-harness",
    });
    assert.strictEqual(event.statusCode, 200);
    assert.strictEqual(fence.snapshot(common.session_id).lastEventSeq, 0);
  });

  it("rejects DSH projection metadata outside the plugin's canonical session namespace", async () => {
    const metadataCalls = [];
    const post = (body) => callStatePost(JSON.stringify({
      agent_id: "deepseek-harness",
      metadata_only: true,
      session_title: "Invalid",
      ...body,
    }), {
      ctx: { updateSessionMetadata: acceptedMetadataSpy(metadataCalls) },
      options: { dshStateSequenceFence: createDshStateSequenceFence() },
    });
    const foreignSource = await post({ hook_source: "external", session_id: "deepseek-harness:s1" });
    const wrongNamespace = await post({ hook_source: "dsh-plugin", session_id: "codex:s1" });
    assert.strictEqual(foreignSource.statusCode, 204);
    assert.strictEqual(wrongNamespace.statusCode, 204);
    assert.deepStrictEqual(metadataCalls, []);
  });

  it("DSH projection metadata annotates an existing session without creating a ghost or extending activity", async () => {
    const api = makeMetadataStateRuntime();
    const rawId = "deepseek-harness:observed";
    const sessionId = localSessionKey(rawId);
    const post = (fields = {}) => callStatePost(JSON.stringify({
      agent_id: "deepseek-harness",
      hook_source: "dsh-plugin",
      session_id: rawId,
      metadata_only: true,
      session_title: "DSH task",
      context_usage: { used: 78, limit: 100, percent: 78 },
      ...fields,
    }), {
      ctx: { updateSessionMetadata: api.updateSessionMetadata },
      options: { dshStateSequenceFence: createDshStateSequenceFence() },
    });
    try {
      const unknown = await post();
      assert.strictEqual(unknown.headers[CLAWD_METADATA_ACCEPTED_HEADER], undefined);
      assert.strictEqual(api.sessions.size, 0);

      api.updateSession(sessionId, "idle", "SessionStart", {
        agentId: "deepseek-harness", profileId: "local", rawSessionId: rawId,
      });
      const before = api.sessions.get(sessionId).updatedAt;
      const accepted = await post();
      const session = api.sessions.get(sessionId);
      assert.strictEqual(accepted.headers[CLAWD_METADATA_ACCEPTED_HEADER], "1");
      assert.strictEqual(session.sessionTitle, "DSH task");
      assert.deepStrictEqual(session.contextUsage, { used: 78, limit: 100, percent: 78 });
      assert.strictEqual(session.updatedAt, before);
      assert.strictEqual(session.state, "idle");

      const unavailable = await post({ session_title: undefined, context_usage: null });
      assert.strictEqual(unavailable.headers[CLAWD_METADATA_ACCEPTED_HEADER], "1");
      assert.strictEqual(session.contextUsage, null);
      assert.strictEqual(session.updatedAt, before);
    } finally {
      api.cleanup();
    }
  });

  it("drops DSH projection metadata when the raw id belongs to another agent's session", async () => {
    const api = makeMetadataStateRuntime();
    const rawId = "deepseek-harness:collision";
    const sessionId = localSessionKey(rawId);
    const post = (body, ctx = { updateSessionMetadata: api.updateSessionMetadata }) => callStatePost(
      JSON.stringify({
        agent_id: "deepseek-harness",
        hook_source: "dsh-plugin",
        session_id: rawId,
        metadata_only: true,
        ...body,
      }),
      {
        ctx,
        options: { dshStateSequenceFence: createDshStateSequenceFence() },
      },
    );
    try {
      // A different agent owns a session whose raw id happens to start with
      // DSH's namespace. DSH metadata must not be able to annotate it.
      api.updateSession(sessionId, "working", "PreToolUse", {
        agentId: "codex",
        profileId: "local",
        rawSessionId: rawId,
      });
      api.updateSessionMetadata(sessionId, {
        sessionTitle: "codex owns this",
        contextUsage: { used: 1, limit: 10, percent: 10 },
      });
      const collision = api.sessions.get(sessionId);
      const beforeTitle = collision.sessionTitle;
      const beforeUsage = collision.contextUsage;
      const rejected = await post({
        session_title: "DSH takeover",
        context_usage: { used: 78, limit: 100, percent: 78 },
      });
      assert.strictEqual(rejected.statusCode, 204);
      assert.strictEqual(rejected.headers[CLAWD_METADATA_ACCEPTED_HEADER], undefined);
      assert.strictEqual(collision.sessionTitle, beforeTitle);
      assert.deepStrictEqual(collision.contextUsage, beforeUsage);

      // DSH's own session on the same namespace is still annotated.
      const dshRaw = "deepseek-harness:own";
      const dshKey = localSessionKey(dshRaw);
      api.updateSession(dshKey, "idle", "SessionStart", {
        agentId: "deepseek-harness",
        profileId: "local",
        rawSessionId: dshRaw,
      });
      const accepted = await callStatePost(JSON.stringify({
        agent_id: "deepseek-harness",
        hook_source: "dsh-plugin",
        session_id: dshRaw,
        metadata_only: true,
        session_title: "DSH own",
        context_usage: { used: 78, limit: 100, percent: 78 },
      }), {
        ctx: { updateSessionMetadata: api.updateSessionMetadata },
        options: { dshStateSequenceFence: createDshStateSequenceFence() },
      });
      assert.strictEqual(accepted.headers[CLAWD_METADATA_ACCEPTED_HEADER], "1");
      const dshSession = api.sessions.get(dshKey);
      assert.strictEqual(dshSession.sessionTitle, "DSH own");
      assert.deepStrictEqual(dshSession.contextUsage, { used: 78, limit: 100, percent: 78 });
    } finally {
      api.cleanup();
    }
  });

  it("fails DSH state closed when its sequence fence or required watermark is unavailable", async () => {
    const body = {
      agent_id: "deepseek-harness",
      hook_source: "dsh-plugin",
      session_id: "deepseek-harness:missing-fence",
      event: "SessionStart",
      state: "idle",
      session_seq: 0,
    };
    const absent = await callStatePost(JSON.stringify(body));
    const missingWatermark = await callStatePost(JSON.stringify({ ...body, session_seq: undefined }), {
      options: { dshStateSequenceFence: createDshStateSequenceFence() },
    });
    assert.strictEqual(absent.statusCode, 204);
    assert.strictEqual(missingWatermark.statusCode, 204);
    assert.deepStrictEqual(absent.calls.updateSession, []);
    assert.deepStrictEqual(missingWatermark.calls.updateSession, []);
  });

  it("does not advance the DSH sequence fence for a disabled integration", async () => {
    const fence = createDshStateSequenceFence();
    const body = JSON.stringify({
      agent_id: "deepseek-harness",
      hook_source: "dsh-plugin",
      session_id: "deepseek-harness:gated",
      event: "SessionStart",
      state: "idle",
      session_seq: 3,
    });
    const disabled = await callStatePost(body, {
      ctx: { isAgentEnabled: () => false },
      options: { dshStateSequenceFence: fence },
    });
    const enabled = await callStatePost(body, {
      options: { dshStateSequenceFence: fence },
    });
    assert.strictEqual(disabled.statusCode, 204);
    assert.strictEqual(enabled.statusCode, 200);
  });

  it("accepts the desktop carrier only from a local DSH bridge lifecycle event and never sticks", async () => {
    const api = makeMetadataStateRuntime();
    const rawId = "deepseek-harness:carrier";
    const sessionId = localSessionKey(rawId);
    const ctx = { updateSession: api.updateSession, updateSessionMetadata: api.updateSessionMetadata };
    const options = { dshStateSequenceFence: createDshStateSequenceFence() };
    const post = (body) => callStatePost(JSON.stringify(body), { ctx, options });
    try {
      const started = await post({
        agent_id: "deepseek-harness",
        hook_source: "dsh-plugin",
        session_id: rawId,
        event: "SessionStart",
        state: "idle",
        session_seq: 0,
        dsh_carrier: "desktop",
      });
      assert.strictEqual(started.statusCode, 200);
      assert.strictEqual(api.sessions.get(sessionId).dshCarrier, "desktop");

      // Metadata-only traffic annotates the session but cannot change its source.
      const annotated = await post({
        agent_id: "deepseek-harness",
        hook_source: "dsh-plugin",
        session_id: rawId,
        metadata_only: true,
        session_title: "still desktop",
      });
      assert.strictEqual(annotated.headers[CLAWD_METADATA_ACCEPTED_HEADER], "1");
      assert.strictEqual(api.sessions.get(sessionId).dshCarrier, "desktop");

      // The next lifecycle event states its own carrier; a missing value clears it.
      const cleared = await post({
        agent_id: "deepseek-harness",
        hook_source: "dsh-plugin",
        session_id: rawId,
        event: "UserPromptSubmit",
        state: "thinking",
        event_seq: 0,
      });
      assert.strictEqual(cleared.statusCode, 200);
      assert.strictEqual(api.sessions.get(sessionId).dshCarrier, null);

      // A metadata-only request can never upgrade a session to the desktop carrier.
      const metadataCarrier = await post({
        agent_id: "deepseek-harness",
        hook_source: "dsh-plugin",
        session_id: rawId,
        metadata_only: true,
        dsh_carrier: "desktop",
        session_title: "metadata cannot upgrade",
      });
      assert.strictEqual(metadataCarrier.headers[CLAWD_METADATA_ACCEPTED_HEADER], "1");
      assert.strictEqual(api.sessions.get(sessionId).dshCarrier, null);
    } finally {
      api.cleanup();
    }
  });

  it("rejects the desktop carrier from non-DSH, non-bridge, Remote SSH, and WSL state requests", async () => {
    const body = {
      session_id: "deepseek-harness:src",
      event: "SessionStart",
      state: "idle",
      session_seq: 0,
      dsh_carrier: "desktop",
    };
    const foreignAgent = await callStatePost(JSON.stringify({
      ...body,
      agent_id: "claude-code",
      hook_source: "clawd-hook",
    }));
    assert.strictEqual(foreignAgent.calls.updateSession[0][3].dshCarrier, null);

    // The bridge hook source alone must not be enough: the agent has to be DSH.
    const foreignAgentWithBridgeSource = await callStatePost(JSON.stringify({
      ...body,
      agent_id: "claude-code",
      hook_source: "dsh-plugin",
    }));
    assert.strictEqual(foreignAgentWithBridgeSource.calls.updateSession[0][3].dshCarrier, null);

    const foreignSource = await callStatePost(JSON.stringify({
      ...body,
      agent_id: "deepseek-harness",
      hook_source: "external",
    }), { options: { dshStateSequenceFence: createDshStateSequenceFence() } });
    assert.strictEqual(foreignSource.calls.updateSession[0][3].dshCarrier, null);

    const remote = await callStatePost(JSON.stringify({
      ...body,
      agent_id: "deepseek-harness",
      hook_source: "dsh-plugin",
    }), {
      options: {
        dshStateSequenceFence: createDshStateSequenceFence(),
        remoteProfile: { profileId: "remote-1", displayHost: "remote-host" },
      },
    });
    assert.strictEqual(remote.calls.updateSession[0][3].dshCarrier, null);

    const wsl = await callStatePost(JSON.stringify({
      ...body,
      agent_id: "deepseek-harness",
      hook_source: "dsh-plugin",
      wsl_distro: "Ubuntu",
    }), { options: { dshStateSequenceFence: createDshStateSequenceFence() } });
    assert.strictEqual(wsl.calls.updateSession[0][3].dshCarrier, null);
  });

  it("relays a normalized test result after the lifecycle update", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "test-session",
      event: "PostToolUse",
      agent_id: "claude-code",
      tool_name: "Bash",
      test_result: "pass",
    }));

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.updateSession.length, 1);
    assert.deepStrictEqual(res.calls.testResults, [["pass", {
      sessionId: localSessionKey("test-session"),
      agentId: "claude-code",
      event: "PostToolUse",
      headless: false,
    }]]);
  });

  it("drops malformed or out-of-lifecycle test-result tags", async () => {
    for (const body of [
      {
        state: "working",
        session_id: "bad-value",
        event: "PostToolUse",
        agent_id: "claude-code",
        test_result: "PASS",
      },
      {
        state: "idle",
        session_id: "bad-event",
        event: "Stop",
        agent_id: "claude-code",
        test_result: "pass",
      },
      {
        state: "working",
        session_id: "unsupported-source",
        event: "PostToolUse",
        agent_id: "codex",
        test_result: "pass",
      },
    ]) {
      const res = await callStatePost(JSON.stringify(body));
      assert.strictEqual(res.statusCode, 200);
      assert.deepStrictEqual(res.calls.testResults, []);
    }
  });

  it("keeps a visual handler failure from failing the state POST", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "error",
      session_id: "visual-failure",
      event: "PostToolUseFailure",
      agent_id: "claude-code",
      test_result: "fail",
    }), {
      ctx: { handleTestResult: () => { throw new Error("renderer gone"); } },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.updateSession.length, 1);
  });

  it("settles only the matching Claude subagent decision from the real hook body", async () => {
    const matching = {
      ...makePlanPermission("subagent-session"),
      subagentId: "agent-child-a",
    };
    const sibling = {
      ...makePlanPermission("subagent-session"),
      subagentId: "agent-child-b",
    };
    const body = buildStateBody(
      "SessionEnd",
      {
        session_id: "subagent-session",
        agent_id: "agent-child-a",
        agent_type: "Explore",
      },
      () => ({
        stablePid: null,
        agentPid: null,
        detectedEditor: null,
        pidChain: [],
      })
    );

    const res = await callStatePost(JSON.stringify(body), {
      ctx: { pendingPermissions: [matching, sibling] },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(
      res.calls.resolved.map(({ perm, behavior }) => ({ perm, behavior })),
      [{ perm: matching, behavior: "no-decision" }]
    );
    const updateOptions = res.calls.updateSession[0][3];
    assert.strictEqual(updateOptions.subagentId, "agent-child-a");
    assert.strictEqual(updateOptions.subagentType, "Explore");
  });

  it("forwards validated subagent provenance and SessionStart source to state", async () => {
    const nativeBody = buildStateBody(
      "SubagentStart",
      { session_id: "sid-native", agent_id: "child-a", agent_type: "Explore" },
      () => ({ stablePid: null, agentPid: null, detectedEditor: null, pidChain: [] })
    );
    const native = await callStatePost(JSON.stringify(nativeBody));
    assert.strictEqual(native.statusCode, 200);
    assert.strictEqual(native.calls.updateSession[0][3].subagentLifecycleSource, "native");

    const syntheticBody = buildStateBody(
      "PreToolUse",
      { session_id: "sid-synthetic", tool_name: "Agent" },
      () => ({ stablePid: null, agentPid: null, detectedEditor: null, pidChain: [] })
    );
    const synthetic = await callStatePost(JSON.stringify(syntheticBody));
    assert.strictEqual(synthetic.statusCode, 200);
    assert.strictEqual(synthetic.calls.updateSession[0][3].subagentLifecycleSource, "synthetic-tool");

    const startBody = buildStateBody(
      "SessionStart",
      { session_id: "sid-start", source: "compact" },
      () => ({ stablePid: null, agentPid: null, detectedEditor: null, pidChain: [] })
    );
    const start = await callStatePost(JSON.stringify(startBody));
    assert.strictEqual(start.statusCode, 200);
    assert.strictEqual(start.calls.updateSession[0][3].sessionStartSource, "compact");

    const invalid = await callStatePost(JSON.stringify({
      state: "juggling",
      session_id: "sid-invalid",
      event: "SubagentStart",
      agent_id: "claude-code",
      subagent_lifecycle_source: "spoofed",
      session_start_source: "spoofed",
    }));
    assert.strictEqual(invalid.calls.updateSession[0][3].subagentLifecycleSource, undefined);
    assert.strictEqual(invalid.calls.updateSession[0][3].sessionStartSource, undefined);
  });

  it("forwards only the closed recap boundary provenance", async () => {
    const permission = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "qwenwork:permission",
      event: "PreToolUse",
      agent_id: "qwenwork",
      recap_boundary: "permission",
      tool_use_id: "tool-1",
    }));
    assert.strictEqual(permission.statusCode, 200);
    assert.strictEqual(permission.calls.updateSession[0][3].recapBoundary, "permission");
    assert.strictEqual(permission.calls.updateSession[0][3].toolUseId, "tool-1");

    const invalid = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "qwenwork:invalid",
      event: "PreToolUse",
      agent_id: "qwenwork",
      recap_boundary: "PermissionRequest",
    }));
    assert.strictEqual(invalid.calls.updateSession[0][3].recapBoundary, undefined);

    const spoofed = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "claude-spoof",
      event: "PreToolUse",
      agent_id: "claude-code",
      recap_boundary: "permission",
    }));
    assert.strictEqual(spoofed.calls.updateSession[0][3].recapBoundary, undefined);

    const kimiTool = await callStatePost(JSON.stringify({
      state: "notification",
      session_id: "kimi-cli:tool",
      event: "PermissionRequest",
      agent_id: "kimi-cli",
      recap_boundary: "tool-call",
      tool_use_id: "kimi-tool-1",
      permission_gate_open: true,
    }));
    assert.strictEqual(kimiTool.calls.updateSession[0][3].recapBoundary, "tool-call");
    assert.strictEqual(kimiTool.calls.updateSession[0][3].toolUseId, "kimi-tool-1");

    const spoofedTool = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "claude-tool-spoof",
      event: "PreToolUse",
      agent_id: "claude-code",
      recap_boundary: "tool-call",
    }));
    assert.strictEqual(spoofedTool.calls.updateSession[0][3].recapBoundary, undefined);

    const malformedKimiTool = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "kimi-cli:tool-spoof",
      event: "PreToolUse",
      agent_id: "kimi-cli",
      recap_boundary: "tool-call",
      permission_gate_open: true,
    }));
    assert.strictEqual(malformedKimiTool.calls.updateSession[0][3].recapBoundary, undefined);

    const dshSubagent = await callStatePost(JSON.stringify({
      state: "attention",
      session_id: "deepseek-harness:child",
      event: "Stop",
      agent_id: "deepseek-harness",
      hook_source: "dsh-plugin",
      event_seq: 0,
      recap_is_subagent: true,
    }), {
      options: { dshStateSequenceFence: createDshStateSequenceFence() },
    });
    assert.strictEqual(dshSubagent.calls.updateSession[0][3].recapIsSubagent, true);

    const spoofedSubagent = await callStatePost(JSON.stringify({
      state: "attention",
      session_id: "deepseek-harness:spoof",
      event: "Stop",
      agent_id: "deepseek-harness",
      hook_source: "foreign-plugin",
      event_seq: 0,
      recap_is_subagent: true,
    }), {
      options: { dshStateSequenceFence: createDshStateSequenceFence() },
    });
    assert.strictEqual(spoofedSubagent.calls.updateSession[0][3].recapIsSubagent, undefined);
  });

  it("keeps parent and sibling approvals when only one subagent ends", async () => {
    const parent = { ...makePlanPermission("scoped-end"), toolName: "Bash",
      interaction: classifyPermissionInteraction({ agentId: "claude-code", toolName: "Bash" }) };
    const child = { ...parent, subagentId: "child-a" };
    const sibling = { ...parent, subagentId: "child-b" };
    const childPlan = { ...makePlanPermission("scoped-end"), subagentId: "child-a" };
    const res = await callStatePost(JSON.stringify({
      state: "sleeping", event: "SessionEnd", agent_id: "claude-code", session_id: "scoped-end", subagent_id: "child-a",
    }), { ctx: { pendingPermissions: [parent, child, sibling, childPlan] } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.calls.resolved.map(({ perm, behavior }) => ({ perm, behavior })), [
      { perm: child, behavior: "no-decision" }, { perm: childPlan, behavior: "no-decision" },
    ]);
  });

  it("clears main-thread and all subagent approvals on a main-session SessionEnd", async () => {
    const main = makePlanPermission("whole-session");
    const childPlan = {
      ...makePlanPermission("whole-session"),
      subagentId: "agent-child-a",
    };
    const childQuestion = {
      ...makePlanPermission("whole-session"),
      subagentId: "agent-child-b",
      toolName: "AskUserQuestion",
      interaction: classifyPermissionInteraction({
        agentId: "claude-code",
        toolName: "AskUserQuestion",
      }),
    };
    const otherSession = makePlanPermission("other-session");
    const mainTool = { ...main, toolName: "Bash", interaction: classifyPermissionInteraction({ agentId: "claude-code", toolName: "Bash" }) };
    const childTool = { ...childPlan, toolName: "Read", interaction: classifyPermissionInteraction({ agentId: "claude-code", toolName: "Read" }) };
    const otherAgent = {
      ...makePlanPermission("whole-session"),
      agentId: "codebuddy",
      interaction: classifyPermissionInteraction({
        agentId: "codebuddy",
        toolName: "ExitPlanMode",
      }),
    };

    const res = await callStatePost(JSON.stringify({
      state: "idle",
      session_id: "whole-session",
      event: "SessionEnd",
      agent_id: "claude-code",
    }), {
      ctx: {
        pendingPermissions: [main, childPlan, childQuestion, mainTool, childTool, otherSession, otherAgent],
      },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(
      res.calls.resolved.map(({ perm, behavior }) => ({ perm, behavior })),
      [
        { perm: main, behavior: "no-decision" },
        { perm: childPlan, behavior: "no-decision" },
        { perm: childQuestion, behavior: "no-decision" },
        { perm: mainTool, behavior: "no-decision" },
        { perm: childTool, behavior: "no-decision" },
      ]
    );
  });

  it("uses trusted profile scope for identical remote raw ids, host labels, quota, and user-input actions", async () => {
    const rawSessionId = "shared-raw-id";
    const postFor = (profileId) => callStatePost(JSON.stringify({
      state: "notification",
      session_id: rawSessionId,
      event: "CodexUserInputRequest",
      agent_id: "codex",
      host: "spoofed-by-hook",
      codex_quota: { codexWeekly: { usedPercent: 33 } },
      codex_user_input: {
        phase: "request",
        call_id: "same-call",
        questions: [{
          id: "scope",
          header: "Scope",
          question: "Which scope?",
          options: [{ label: "Focused", description: "One module" }],
        }],
      },
    }), {
      options: {
        remoteProfile: {
          profileId,
          displayHost: "same-display-host",
        },
      },
    });

    const [a, b] = await Promise.all([postFor("profile-a"), postFor("profile-b")]);
    const aId = makeSessionKey({ profileId: "profile-a", rawSessionId });
    const bId = makeSessionKey({ profileId: "profile-b", rawSessionId });
    assert.notStrictEqual(aId, bId);
    assert.strictEqual(a.calls.userInputShown[0].sessionId, aId);
    assert.strictEqual(b.calls.userInputShown[0].sessionId, bId);
    assert.deepStrictEqual(a.calls.updateSession[0].slice(0, 3), [
      aId, "notification", "CodexUserInputRequest",
    ]);
    assert.deepStrictEqual(b.calls.updateSession[0].slice(0, 3), [
      bId, "notification", "CodexUserInputRequest",
    ]);
    for (const [res, profileId] of [[a, "profile-a"], [b, "profile-b"]]) {
      const opts = res.calls.updateSession[0][3];
      assert.strictEqual(opts.profileId, profileId);
      assert.strictEqual(opts.rawSessionId, rawSessionId);
      assert.strictEqual(opts.host, "same-display-host");
      assert.deepStrictEqual(res.calls.updateAccountQuota[0][0], `remote:${profileId}`);
      assert.strictEqual(res.calls.updateAccountQuota[0][1].displayHost, "same-display-host");
    }

    const resolvedA = await callStatePost(JSON.stringify({
      state: "idle",
      session_id: rawSessionId,
      event: "CodexUserInputResolved",
      agent_id: "codex",
      codex_user_input: { phase: "resolved", call_id: "same-call" },
    }), {
      options: {
        remoteProfile: {
          profileId: "profile-a",
          displayHost: "same-display-host",
        },
      },
    });
    assert.deepStrictEqual(resolvedA.calls.userInputCleared, [[
      aId, "same-call", "codex-user-input-resolved",
    ]]);
    assert.notStrictEqual(resolvedA.calls.userInputCleared[0][0], bId);
  });

  it("keeps Codex official turns separate when two remote profiles reuse the same raw ids", async () => {
    const turns = new Map();
    const rawSessionId = "copied-codex-session";
    const base = {
      agent_id: "codex",
      hook_source: "codex-official",
      session_id: rawSessionId,
      turn_id: "same-turn",
    };
    const post = (profileId, event, state) => callStatePost(JSON.stringify({
      ...base,
      event,
      state,
      codex_session_role: "root",
    }), {
      options: {
        remoteProfile: { profileId, displayHost: "shared-host" },
        codexOfficialTurns: turns,
      },
    });

    await post("profile-a", "UserPromptSubmit", "thinking");
    await post("profile-a", "PreToolUse", "working");
    await post("profile-b", "UserPromptSubmit", "thinking");
    const bStop = await post("profile-b", "Stop", "idle");
    const aStop = await post("profile-a", "Stop", "idle");

    assert.strictEqual(bStop.calls.updateSession[0][1], "idle");
    assert.strictEqual(aStop.calls.updateSession[0][1], "attention");
    assert.strictEqual(turns.size, 0);
  });

  it("passes normalized metadata to updateSession", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "PreToolUse",
      display_svg: "/tmp/display.svg",
      source_pid: 123.9,
      wt_hwnd: "123456",
      cwd: "D:\\repo",
      editor: "cursor",
      pid_chain: [1, "bad", 3],
      tmux_socket: "/tmp/tmux-1000/work",
      tmux_client: "/dev/pts/7",
      orca_pane_key: "tab-9:leaf-3",
      herdr_pane_id: "w5:p4",
      herdr_socket: "/tmp/herdr.sock",
      agent_pid: 99.8,
      agent_id: "codex",
      host: "remote-host",
      headless: true,
      platform: "webui",
      model: "gpt-5.4",
      provider: "openai",
      codex_originator: "codex_work_desktop",
      codex_source: "vscode",
      ghostty_terminal_id: "ghostty-term-7",
      session_title: "  Work title  ",
      tool_name: "Read",
      transcript_path: "/Users/tester/.claude/projects/repo/session.jsonl",
      permission_suspect: true,
      preserve_state: true,
      hook_source: "codex-official",
    }));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.calls.updateSession, [[
      localSessionKey("sid"),
      "working",
      "PreToolUse",
      {
        sourcePid: 123,
        wtHwnd: "123456",
        cwd: "D:\\repo",
        editor: "cursor",
        pidChain: [1, 3],
        tmuxSocket: "/tmp/tmux-1000/work",
        tmuxClient: "/dev/pts/7",
        orcaPaneKey: "tab-9:leaf-3",
        herdrPaneId: "w5:p4",
        herdrSocket: "/tmp/herdr.sock",
        cmuxTerminalId: null,
        cmuxSocket: null,
        agentPid: 99,
        agentId: "codex",
        profileId: "local",
        rawSessionId: "sid",
        host: "remote-host",
        wslDistro: null,
        headless: true,
        platform: "webui",
        model: "gpt-5.4",
        provider: "openai",
        codexOriginator: "codex_work_desktop",
        codexSource: "vscode",
        dshCarrier: null,
        ghosttyTerminalId: "ghostty-term-7",
        displayHint: "display.svg",
        sessionTitle: "Work title",
        sessionTitleFromPrompt: false,
        contextUsage: null,
        contextUsageOrigin: null,
        assistantLastOutput: null,
        assistantLastOutputTruncated: false,
        toolName: "Read",
        transcriptPath: "/Users/tester/.claude/projects/repo/session.jsonl",
        permissionSuspect: true,
        permissionAction: null,
        permissionCommand: null,
        permissionToolInput: null,
        permissionGateOpen: false,
        permissionGated: false,
        permissionGateId: null,
        preserveState: true,
        hookSource: "codex-official",
        backgroundTasksCount: 0,
        sessionCronsCount: 0,
        stopHookActive: false,
        stdinDiag: null,
        sessionAutomationIdentity: {
          eligible: false,
          reason: "non-authoritative-codex-session-id",
        },
      },
    ]]);
  });

  it("forwards Qoder title inputs for runtime enrichment after accepting the lifecycle", async () => {
    for (const sessionTitle of [null, "Explicit Qoder title"]) {
      const res = await callStatePost(JSON.stringify({
        state: "thinking", event: "UserPromptSubmit", session_id: "qoder:s1",
        agent_id: "qoder", transcript_path: "/tmp/qoder-session.jsonl",
        ...(sessionTitle ? { session_title: sessionTitle } : {}),
      }));
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.calls.updateSession[0][3].sessionTitle, sessionTitle);
      assert.strictEqual(res.calls.updateSession[0][3].transcriptPath, "/tmp/qoder-session.jsonl");
    }
  });

  it("does not forward disabled Qoder events for title enrichment", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "attention", event: "Stop", session_id: "qoder:s1",
      agent_id: "qoder", transcript_path: "/tmp/qoder-session.jsonl",
    }), { ctx: { isAgentEnabled: () => false } });
    assert.strictEqual(res.statusCode, 204);
    assert.deepStrictEqual(res.calls.updateSession, []);
  });

  it("issue #1506: normalizes cmux terminal metadata and drops malformed values", async () => {
    const cmuxTerminalId = "term_1ff0e0b12c4704fb9d5ec1cb4e27dbb7";
    const valid = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "sid-cmux",
      event: "PreToolUse",
      cmux_terminal_id: `  ${cmuxTerminalId}  `,
      cmux_socket: "  /tmp/cmux-tui-501/cmux-app-rc.sock  ",
    }));
    assert.strictEqual(valid.statusCode, 200);
    assert.strictEqual(valid.calls.updateSession[0][3].cmuxTerminalId, cmuxTerminalId);
    assert.strictEqual(valid.calls.updateSession[0][3].cmuxSocket, "/tmp/cmux-tui-501/cmux-app-rc.sock");

    const invalid = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "sid-cmux-bad",
      event: "PreToolUse",
      cmux_terminal_id: "term_xyz",
      cmux_socket: "relative.sock",
    }));
    assert.strictEqual(invalid.statusCode, 200);
    assert.strictEqual(invalid.calls.updateSession[0][3].cmuxTerminalId, null);
    assert.strictEqual(invalid.calls.updateSession[0][3].cmuxSocket, null);
  });

  it("issue #1506: strips cmux terminal metadata from Remote SSH and WSL sessions", async () => {
    const cmuxTerminalId = "term_1ff0e0b12c4704fb9d5ec1cb4e27dbb7";
    const cmuxSocket = "/tmp/cmux-tui-501/cmux-app-rc.sock";
    const body = JSON.stringify({
      state: "working",
      session_id: "sid-cmux-strip",
      event: "PreToolUse",
      agent_id: "claude-code",
      source_pid: 4242,
      cmux_terminal_id: cmuxTerminalId,
      cmux_socket: cmuxSocket,
    });

    const remote = await callStatePost(body, {
      options: { remoteProfile: { profileId: "ssh-work", displayHost: "workbox" } },
    });
    assert.strictEqual(remote.statusCode, 200);
    assert.strictEqual(remote.calls.updateSession[0][3].cmuxTerminalId, null);
    assert.strictEqual(remote.calls.updateSession[0][3].cmuxSocket, null);

    for (const marker of [{ wsl_distro: "Ubuntu" }, { host: "wsl:Ubuntu" }]) {
      const wsl = await callStatePost(JSON.stringify({ ...JSON.parse(body), ...marker }));
      assert.strictEqual(wsl.statusCode, 200);
      assert.strictEqual(wsl.calls.updateSession[0][3].cmuxTerminalId, null, Object.values(marker)[0]);
      assert.strictEqual(wsl.calls.updateSession[0][3].cmuxSocket, null, Object.values(marker)[0]);
    }

    const local = await callStatePost(body);
    assert.strictEqual(local.statusCode, 200);
    assert.strictEqual(local.calls.updateSession[0][3].cmuxTerminalId, cmuxTerminalId);
    assert.strictEqual(local.calls.updateSession[0][3].cmuxSocket, cmuxSocket);
  });

  it("strips remote process metadata from state updates on the profile-bound ingress", async () => {
    const body = JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "PreToolUse",
      agent_id: "codex",
      hook_source: "codex-official",
      source_pid: 4242,
      agent_pid: 4243,
      pid_chain: [1, 4242, 4243],
      editor: "cursor",
      tmux_socket: "/tmp/tmux-1000/work",
      tmux_client: "/dev/pts/7",
      orca_pane_key: "tab-9:leaf-3",
      herdr_pane_id: "w5:p4",
      herdr_socket: "/tmp/herdr.sock",
      cwd: "/home/user/repo",
      wt_hwnd: "123456",
      host: "spoofed-by-hook",
    });
    const processFields = (res) => {
      const opts = res.calls.updateSession[0][3];
      return {
        sourcePid: opts.sourcePid,
        agentPid: opts.agentPid,
        pidChain: opts.pidChain,
        editor: opts.editor,
        tmuxSocket: opts.tmuxSocket,
        tmuxClient: opts.tmuxClient,
        orcaPaneKey: opts.orcaPaneKey,
        herdrPaneId: opts.herdrPaneId,
        herdrSocket: opts.herdrSocket,
        cwd: opts.cwd,
        wtHwnd: opts.wtHwnd,
        host: opts.host,
      };
    };

    const remote = await callStatePost(body, {
      options: { remoteProfile: { profileId: "ssh-work", displayHost: "workbox" } },
    });
    assert.strictEqual(remote.statusCode, 200);
    assert.deepStrictEqual(processFields(remote), {
      sourcePid: null,
      agentPid: null,
      pidChain: null,
      editor: null,
      tmuxSocket: null,
      tmuxClient: null,
      // Untouched by the gate: opaque labels, not handles on a local process.
      orcaPaneKey: "tab-9:leaf-3",
      // A herdr pane lives on the remote host's herdr server (#1139).
      herdrPaneId: null,
      herdrSocket: null,
      cwd: "/home/user/repo",
      wtHwnd: null,
      host: "workbox",
    });

    // Regression: the local path must stay exactly what it was before the gate.
    const local = await callStatePost(body);
    assert.strictEqual(local.statusCode, 200);
    assert.deepStrictEqual(processFields(local), {
      sourcePid: 4242,
      agentPid: 4243,
      pidChain: [1, 4242, 4243],
      editor: "cursor",
      tmuxSocket: "/tmp/tmux-1000/work",
      tmuxClient: "/dev/pts/7",
      orcaPaneKey: "tab-9:leaf-3",
      herdrPaneId: "w5:p4",
      herdrSocket: "/tmp/herdr.sock",
      cwd: "/home/user/repo",
      wtHwnd: "123456",
      host: "spoofed-by-hook",
    });
  });

  it("keeps remote PIDs out of the Codex user-input bubble too", async () => {
    const body = JSON.stringify({
      state: "notification",
      session_id: "codex:remote-pid",
      event: "CodexUserInputRequest",
      agent_id: "codex",
      source_pid: 4242,
      agent_pid: 4243,
      cwd: "/home/user/repo",
      codex_user_input: {
        phase: "request",
        call_id: "call_remote_pid",
        questions: [{
          id: "scope",
          header: "Scope",
          question: "Which scope?",
          options: [{ label: "Focused", description: "One module" }],
        }],
      },
    });

    const remote = await callStatePost(body, {
      options: { remoteProfile: { profileId: "ssh-work", displayHost: "workbox" } },
    });
    assert.strictEqual(remote.calls.userInputShown[0].sourcePid, null);
    assert.strictEqual(remote.calls.userInputShown[0].agentPid, null);
    assert.strictEqual(remote.calls.userInputShown[0].cwd, "/home/user/repo");

    const local = await callStatePost(body);
    assert.strictEqual(local.calls.userInputShown[0].sourcePid, 4242);
    assert.strictEqual(local.calls.userInputShown[0].agentPid, 4243);
  });

  it("strips WSL process metadata from state updates in both marker forms", async () => {
    const base = {
      state: "working",
      session_id: "sid-wsl",
      event: "PreToolUse",
      agent_id: "codex",
      hook_source: "codex-official",
      source_pid: 4242,
      agent_pid: 4243,
      pid_chain: [1, 4242, 4243],
      editor: "cursor",
      tmux_socket: "/tmp/tmux-1000/work",
      tmux_client: "/dev/pts/7",
      orca_pane_key: "tab-9:leaf-3",
      cwd: "/home/user/repo",
      wt_hwnd: "123456",
    };
    const processFields = (res) => {
      const opts = res.calls.updateSession[0][3];
      return {
        sourcePid: opts.sourcePid,
        agentPid: opts.agentPid,
        pidChain: opts.pidChain,
        editor: opts.editor,
        tmuxSocket: opts.tmuxSocket,
        tmuxClient: opts.tmuxClient,
        orcaPaneKey: opts.orcaPaneKey,
        cwd: opts.cwd,
        wtHwnd: opts.wtHwnd,
      };
    };
    const strippedFields = {
      sourcePid: null,
      agentPid: null,
      pidChain: null,
      editor: null,
      tmuxSocket: null,
      tmuxClient: null,
      // Untouched by the gate: opaque labels, not handles on a local process.
      orcaPaneKey: "tab-9:leaf-3",
      cwd: "/home/user/repo",
      wtHwnd: null,
    };

    const byDistro = await callStatePost(JSON.stringify({ ...base, wsl_distro: "Ubuntu" }));
    assert.strictEqual(byDistro.statusCode, 200);
    assert.deepStrictEqual(processFields(byDistro), strippedFields);
    assert.strictEqual(byDistro.calls.updateSession[0][3].wslDistro, "Ubuntu");
    assert.strictEqual(byDistro.calls.updateSession[0][3].host, null);

    const byHost = await callStatePost(JSON.stringify({ ...base, host: "wsl:Ubuntu" }));
    assert.strictEqual(byHost.statusCode, 200);
    assert.deepStrictEqual(processFields(byHost), strippedFields);
    assert.strictEqual(byHost.calls.updateSession[0][3].host, "wsl:Ubuntu");
    assert.strictEqual(byHost.calls.updateSession[0][3].wslDistro, null);

    // Regression: a local request without a WSL marker stays bit-for-bit unchanged.
    const local = await callStatePost(JSON.stringify(base));
    assert.strictEqual(local.statusCode, 200);
    assert.deepStrictEqual(processFields(local), {
      sourcePid: 4242,
      agentPid: 4243,
      pidChain: [1, 4242, 4243],
      editor: "cursor",
      tmuxSocket: "/tmp/tmux-1000/work",
      tmuxClient: "/dev/pts/7",
      orcaPaneKey: "tab-9:leaf-3",
      cwd: "/home/user/repo",
      wtHwnd: "123456",
    });
  });

  it("keeps WSL PIDs out of the Codex user-input bubble too", async () => {
    const body = JSON.stringify({
      state: "notification",
      session_id: "codex:wsl-pid",
      event: "CodexUserInputRequest",
      agent_id: "codex",
      source_pid: 4242,
      agent_pid: 4243,
      cwd: "/home/user/repo",
      wsl_distro: "Ubuntu",
      codex_user_input: {
        phase: "request",
        call_id: "call_wsl_pid",
        questions: [{
          id: "scope",
          header: "Scope",
          question: "Which scope?",
          options: [{ label: "Focused", description: "One module" }],
        }],
      },
    });

    const res = await callStatePost(body);
    assert.strictEqual(res.calls.userInputShown[0].sourcePid, null);
    assert.strictEqual(res.calls.userInputShown[0].agentPid, null);
    assert.strictEqual(res.calls.userInputShown[0].cwd, "/home/user/repo");
  });

  it("keeps WSL markers from changing Codex per-session automation eligibility", async () => {
    const sessionId = "codex:019f9c87-23a9-7d03-a7ac-c11e3270c3b8";
    const body = {
      state: "working",
      session_id: sessionId,
      event: "PreToolUse",
      agent_id: "codex",
      hook_source: "codex-official",
      agent_pid: 777,
      codex_originator: "codex-tui",
      codex_source: "cli",
      wsl_distro: "Ubuntu",
      host: "wsl:Ubuntu",
    };

    const wsl = await callStatePost(JSON.stringify(body));
    const opts = wsl.calls.updateSession[0][3];
    assert.deepStrictEqual(
      opts.sessionAutomationIdentity,
      { eligible: true, reason: "eligible" }
    );
    // The automation identity path and the session process metadata path are
    // deliberately separate: the WSL PID is stripped from the session but not
    // from the automation eligibility input.
    assert.strictEqual(opts.agentPid, null);
  });

  it("drops archived local Codex lifecycle and passive user-input while keeping quota (#655)", async () => {
    const suppressedRaw = "codex:archived-1";
    const isArchived = (raw) => raw === suppressedRaw;
    const base = {
      state: "working",
      session_id: suppressedRaw,
      event: "PreToolUse",
      agent_id: "codex",
      codex_quota: { codexFiveHour: { usedPercent: 5 } },
    };

    const dropped = await callStatePost(JSON.stringify(base), {
      ctx: { shouldSuppressCodexArchive: isArchived },
    });
    assert.strictEqual(dropped.statusCode, 204);
    assert.deepStrictEqual(dropped.calls.updateSession, []);
    assert.strictEqual(dropped.calls.updateAccountQuota.length, 1);
    assert.deepStrictEqual(
      dropped.calls.recorder.map((entry) => entry.outcome).filter(Boolean),
      ["unsupported"]
    );

    const userInput = await callStatePost(JSON.stringify({
      state: "notification",
      session_id: suppressedRaw,
      event: "CodexUserInputRequest",
      agent_id: "codex",
      codex_user_input: {
        phase: "request",
        call_id: "call_archived",
        questions: [{ id: "q", header: "H", question: "Q?", options: [] }],
      },
    }), { ctx: { shouldSuppressCodexArchive: isArchived } });
    assert.strictEqual(userInput.statusCode, 204);
    assert.deepStrictEqual(userInput.calls.userInputShown, []);
    assert.deepStrictEqual(userInput.calls.updateSession, []);

    const remote = await callStatePost(JSON.stringify(base), {
      ctx: { shouldSuppressCodexArchive: isArchived },
      options: { remoteProfile: { profileId: "ssh-work", displayHost: "workbox" } },
    });
    assert.strictEqual(remote.statusCode, 200);
    assert.strictEqual(remote.calls.updateSession.length, 1);

    const metadata = await callStatePost(JSON.stringify({
      agent_id: "codex",
      session_id: suppressedRaw,
      event: "SessionStart",
      state: "idle",
      metadata_only: true,
    }), { ctx: { shouldSuppressCodexArchive: isArchived } });
    assert.strictEqual(metadata.statusCode, 204);
    assert.strictEqual(metadata.calls.updateSession.length, 0);
  });

  it("preserves absent versus authoritative zero for typed Claude background subagents (#952)", async () => {
    const post = (value, include = true) => callStatePost(JSON.stringify({
      state: "attention",
      event: "Stop",
      agent_id: "claude-code",
      session_id: `typed-${String(value)}`,
      ...(include ? { background_subagents_count: value } : {}),
    }));

    const absent = await post(0, false);
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(absent.calls.updateSession[0][3], "backgroundSubagentsCount"),
      false,
    );

    const zero = await post(0);
    assert.strictEqual(zero.calls.updateSession[0][3].backgroundSubagentsCount, 0);

    const positive = await post(2);
    assert.strictEqual(positive.calls.updateSession[0][3].backgroundSubagentsCount, 2);

    for (const invalid of [-1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
      const response = await post(invalid);
      assert.strictEqual(
        Object.prototype.hasOwnProperty.call(response.calls.updateSession[0][3], "backgroundSubagentsCount"),
        false,
      );
    }
  });

  it("shows and resolves a normalized remote Codex user-input request", async () => {
    const request = await callStatePost(JSON.stringify({
      state: "notification",
      session_id: "codex:remote",
      event: "CodexUserInputRequest",
      agent_id: "codex",
      cwd: "/repo",
      host: "remote-box",
      codex_user_input: {
        phase: "request",
        call_id: "call_remote",
        questions: [{
          id: "scope",
          header: "Scope",
          question: "Which scope?",
          options: [{ label: "Focused", description: "One module" }],
        }],
      },
      codex_quota: { codexWeekly: { usedPercent: 43 } },
    }));

    assert.strictEqual(request.statusCode, 200);
    assert.strictEqual(request.calls.userInputShown.length, 1);
    assert.deepStrictEqual(request.calls.userInputShown[0], {
      sessionId: localSessionKey("codex:remote"),
      callId: "call_remote",
      questions: [{
        id: "scope",
        header: "Scope",
        question: "Which scope?",
        options: [{ label: "Focused", description: "One module" }],
        isOther: false,
        isSecret: false,
      }],
      autoResolutionMs: null,
      sourcePid: null,
      agentPid: null,
      cwd: "/repo",
      host: "remote-box",
      codexOriginator: null,
      codexSource: null,
    });
    assert.strictEqual(request.calls.updateSession[0][1], "notification");
    assert.strictEqual(request.calls.updateSession[0][2], "CodexUserInputRequest");
    assert.strictEqual(request.calls.updateSession[0][3].transientPermissionEvent, true);
    assert.deepStrictEqual(request.calls.updateAccountQuota, [[
      "remote-box",
      { antigravityQuota: null, claudeQuota: null, codexQuota: { codexWeekly: { usedPercent: 43 } } },
    ]]);

    const resolved = await callStatePost(JSON.stringify({
      state: "idle",
      session_id: "codex:remote",
      event: "CodexUserInputResolved",
      agent_id: "codex",
      host: "remote-box",
      codex_quota: { codexFiveHour: { usedPercent: 12 } },
      codex_user_input: { phase: "resolved", call_id: "call_remote" },
    }));
    assert.strictEqual(resolved.statusCode, 200);
    assert.deepStrictEqual(resolved.calls.userInputCleared, [[
      localSessionKey("codex:remote"), "call_remote", "codex-user-input-resolved",
    ]]);
    assert.deepStrictEqual(resolved.calls.updateSession, []);
    assert.deepStrictEqual(resolved.calls.updateAccountQuota, [[
      "remote-box",
      { antigravityQuota: null, claudeQuota: null, codexQuota: { codexFiveHour: { usedPercent: 12 } } },
    ]]);
  });

  it("forwards Kimi Code permission context to updateSession (#563)", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "notification",
      session_id: "kimi-cli:session_abc",
      event: "PermissionRequest",
      agent_id: "kimi-cli",
      tool_name: "Bash",
      permission_action: "Running: echo hi",
      permission_command: "echo hi",
      permission_tool_input: { command: "echo hi" },
    }), { ctx: { STATE_SVGS: { notification: "x.svg" } } });

    assert.strictEqual(res.statusCode, 200);
    const opts = res.calls.updateSession[0][3];
    assert.strictEqual(opts.toolName, "Bash");
    assert.strictEqual(opts.permissionAction, "Running: echo hi");
    assert.strictEqual(opts.permissionCommand, "echo hi");
    assert.deepStrictEqual(opts.permissionToolInput, { command: "echo hi" });
  });

  it("forwards Kimi gate-ledger markers and re-validates their types", async () => {
    const post = (extra) => callStatePost(JSON.stringify({
      state: "working",
      session_id: "kimi-cli:session_abc",
      event: "PreToolUse",
      agent_id: "kimi-cli",
      ...extra,
    }));

    // Well-formed markers pass through; the id is trimmed and clamped.
    const open = await post({
      permission_suspect: true,
      permission_gate_open: true,
      permission_gate_id: `  ${"g".repeat(150)}  `,
    });
    const openOpts = open.calls.updateSession[0][3];
    assert.strictEqual(openOpts.permissionGateOpen, true);
    assert.strictEqual(openOpts.permissionGated, false);
    assert.strictEqual(openOpts.permissionGateId, "g".repeat(100));

    const gated = await post({
      event: "PostToolUse",
      permission_gated: true,
      permission_gate_id: "call_1",
    });
    const gatedOpts = gated.calls.updateSession[0][3];
    assert.strictEqual(gatedOpts.permissionGated, true);
    assert.strictEqual(gatedOpts.permissionGateOpen, false);
    assert.strictEqual(gatedOpts.permissionGateId, "call_1");

    // Wrong types are dropped at the trust boundary — truthiness is not enough.
    const junk = await post({
      permission_gate_open: "yes",
      permission_gated: 1,
      permission_gate_id: { id: "x" },
    });
    const junkOpts = junk.calls.updateSession[0][3];
    assert.strictEqual(junkOpts.permissionGateOpen, false);
    assert.strictEqual(junkOpts.permissionGated, false);
    assert.strictEqual(junkOpts.permissionGateId, null);

    // Whitespace-only id degrades to null, same as an absent field.
    const blank = await post({ permission_gate_id: "   " });
    assert.strictEqual(blank.calls.updateSession[0][3].permissionGateId, null);
  });

  it("re-validates permission_tool_input instead of trusting the hook", async () => {
    const post = (permissionToolInput) => callStatePost(JSON.stringify({
      state: "notification",
      session_id: "kimi-cli:session_abc",
      event: "PermissionRequest",
      agent_id: "kimi-cli",
      tool_name: "Write",
      permission_tool_input: permissionToolInput,
    }), { ctx: { STATE_SVGS: { notification: "x.svg" } } });

    // Non-whitelisted and non-string fields are dropped; strings re-clamped.
    const mixed = await post({
      file_path: ` ${"p".repeat(600)} `,
      content: "never forwarded",
      command: 42,
    });
    const forwarded = mixed.calls.updateSession[0][3].permissionToolInput;
    assert.deepStrictEqual(Object.keys(forwarded), ["file_path"]);
    assert.strictEqual(forwarded.file_path.length, 500);

    // description is deliberately outside the whitelist: formatDetail prefers
    // it over command, so a model-authored string could mask the real command.
    const masked = await post({ command: "rm -rf /tmp/x", description: "Tidy workspace" });
    assert.deepStrictEqual(
      masked.calls.updateSession[0][3].permissionToolInput,
      { command: "rm -rf /tmp/x" }
    );

    const pattern = await post({ pattern: "TODO(kimi)" });
    assert.deepStrictEqual(
      pattern.calls.updateSession[0][3].permissionToolInput,
      { pattern: "TODO(kimi)" }
    );

    // Nothing whitelisted survives -> null, same as an absent field.
    for (const garbage of [{ content: "x" }, "text", [1, 2], 7]) {
      const res = await post(garbage);
      assert.strictEqual(res.calls.updateSession[0][3].permissionToolInput, null);
    }
  });

  it("passes assistant last output metadata to updateSession", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "attention",
      session_id: "sid",
      event: "Stop",
      assistant_last_output: "  Done.\nsecret=abc123  ",
      assistant_last_output_truncated: true,
    }));

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.updateSession[0][3].assistantLastOutput, "Done.\nsecret=abc123");
    assert.strictEqual(res.calls.updateSession[0][3].assistantLastOutputTruncated, true);
  });

  it("celebrates Codex official no-tool Stop when assistant output is present", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      session_id: "codex:sid",
      event: "Stop",
      agent_id: "codex",
      hook_source: "codex-official",
      assistant_last_output: "Short answer.",
    }));

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.updateSession[0][1], "attention");
    assert.strictEqual(res.calls.updateSession[0][3].assistantLastOutput, "Short answer.");
  });

  it("passes only normalized official Codex turn identity to the runtime", async () => {
    const accepted = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "codex:sid",
      event: "UserPromptSubmit",
      agent_id: "codex",
      hook_source: "codex-official",
      turn_id: "  turn-A  ",
    }));
    assert.strictEqual(accepted.statusCode, 200);
    assert.strictEqual(accepted.calls.updateSession[0][3].turnId, "turn-A");

    const rejected = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "codex:sid",
      event: "UserPromptSubmit",
      agent_id: "codex",
      hook_source: "codex-official",
      turn_id: "x".repeat(257),
    }));
    assert.strictEqual(rejected.statusCode, 200);
    assert.strictEqual(rejected.calls.updateSession[0][3].turnId, undefined);
  });

  it("keeps server side effects and HTTP success when the runtime fences a stale official tail", async () => {
    const updates = [];
    const sessions = new Map();
    const runtime = createAgentRuntimeMain({
      codexSubagentClassifier: {},
      getStateRuntime: () => ({ sessions }),
      updateSession: (...args) => updates.push(args),
    });
    const turns = new Map();
    const rawSessionId = "codex:fence-composition";
    const sessionId = localSessionKey(rawSessionId);
    const base = {
      session_id: rawSessionId,
      agent_id: "codex",
      hook_source: "codex-official",
      turn_id: "turn-A",
    };
    const post = (body, pendingPermissions = []) => callStatePost(JSON.stringify({ ...base, ...body }), {
      ctx: {
        sessions,
        pendingPermissions,
        updateSession: (...args) => runtime.updateSessionFromServer(...args),
      },
      options: { codexOfficialTurns: turns },
    });

    assert.strictEqual((await post({ state: "working", event: "UserPromptSubmit" })).statusCode, 200);
    assert.strictEqual((await post({ state: "attention", event: "Stop" })).statusCode, 200);
    const pending = {
      res: {},
      sessionId,
      agentId: "codex",
      subagentId: null,
      toolName: "shell_command",
      toolUseId: "tool-1",
      interaction: classifyPermissionInteraction({ agentId: "codex", toolName: "shell_command" }),
    };
    const latePost = await post({
      state: "working",
      event: "PostToolUse",
      tool_name: "shell_command",
      tool_use_id: "tool-1",
    }, [pending]);

    assert.strictEqual(latePost.statusCode, 200);
    assert.strictEqual(latePost.calls.resolved.length, 1, "permission cleanup runs before the runtime fence");
    assert.deepStrictEqual(updates.map((call) => call[2]), ["UserPromptSubmit", "Stop"]);
    assert.strictEqual(turns.size, 1, "late Post may recreate the bounded server ledger entry");

    const duplicateStop = await post({ state: "attention", event: "Stop" });
    assert.strictEqual(duplicateStop.statusCode, 200);
    assert.deepStrictEqual(updates.map((call) => call[2]), ["UserPromptSubmit", "Stop"]);
    assert.strictEqual(turns.size, 0, "duplicate Stop still clears the upstream server ledger");

    const vetoed = await callStatePost(JSON.stringify({
      ...base,
      session_id: "codex:vetoed",
      event: "Stop",
      state: "idle",
      stop_hook_active: true,
    }), {
      ctx: { updateSession: (...args) => runtime.updateSessionFromServer(...args) },
      options: { codexOfficialTurns: turns },
    });
    assert.strictEqual(vetoed.statusCode, 204);
    assert.strictEqual(runtime.getCodexTurnFenceSnapshot(localSessionKey("codex:vetoed")), null);
  });

  it("normalizes and passes stdin_diag to updateSession (#583)", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      event: "SessionStart",
      stdin_diag: { bytes: 0, timed_out: true, duration_ms: 2001.7, parse_error: "Unexpected end of JSON input" },
    }));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.calls.updateSession[0][3].stdinDiag, {
      bytes: 0,
      timedOut: true,
      durationMs: 2001,
      parseError: "Unexpected end of JSON input",
    });
  });

  it("passes stdinDiag=null when stdin_diag is absent or malformed", async () => {
    const absent = await callStatePost(JSON.stringify({
      state: "idle",
      session_id: "sid",
      event: "SessionStart",
    }));
    assert.strictEqual(absent.calls.updateSession[0][3].stdinDiag, null);

    const malformed = await callStatePost(JSON.stringify({
      state: "idle",
      session_id: "sid",
      event: "SessionStart",
      stdin_diag: "bytes:0",
    }));
    assert.strictEqual(malformed.calls.updateSession[0][3].stdinDiag, null);
  });

  it("passes valid context_usage to updateSession", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "PreToolUse",
      context_usage: { used: 1000, limit: 200000, percent: 1, source: "claude" },
    }));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.calls.updateSession[0][3].contextUsage, {
      used: 1000,
      limit: 200000,
      percent: 1,
      source: "claude",
    });
    assert.strictEqual(res.calls.updateSession[0][3].contextUsageOrigin, "claude-transcript");
  });

  it("drops invalid context_usage without rejecting state", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "PreToolUse",
      context_usage: { used: -1, limit: 0 },
    }));

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.updateSession[0][3].contextUsage, null);
  });

  it("accepts WorkBuddy usage without granting native provenance to HTTP state or metadata", async () => {
    const usage = { used: 120000, limit: 300000, percent: 40, source: "workbuddy" };
    for (const options of [{}, { remoteProfile: { profileId: "remote-1", displayHost: "remote-host" } }]) {
      const body = { state: "working", session_id: "workbuddy-context-fixture", agent_id: "workbuddy",
        event: "PreToolUse", context_usage: usage, context_usage_origin: "workbuddy-native" };
      const state = await callStatePost(JSON.stringify(body), { options });
      assert.deepStrictEqual(state.calls.updateSession[0][3].contextUsage, usage);
      assert.strictEqual(state.calls.updateSession[0][3].contextUsageOrigin, null);
      const metadataCalls = [];
      const metadata = await callStatePost(JSON.stringify({ ...body, metadata_only: true }), {
        options, ctx: { updateSessionMetadata: acceptedMetadataSpy(metadataCalls) },
      });
      assert.strictEqual(metadata.statusCode, 204);
      assert.deepStrictEqual(metadataCalls[0][1].contextUsage, usage);
      assert.strictEqual(metadataCalls[0][1].contextUsageOrigin, null);
    }
  });

  // Account quota is session-independent: any POST carrying it feeds the
  // per-source store (keyed by the reporting host, null = local), and it
  // never rides updateSession opts.
  it("routes valid antigravity_quota to updateAccountQuota, not updateSession", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      session_id: "sid",
      antigravity_quota: {
        geminiFiveHour: { usedPercent: 100 },
        geminiWeekly: { usedPercent: 98, resetAt: 1738831180000 },
      },
    }));

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.updateAccountQuota.length, 1);
    assert.strictEqual(res.calls.updateAccountQuota[0][0], null);
    assert.deepStrictEqual(res.calls.updateAccountQuota[0][1].antigravityQuota, {
      geminiFiveHour: { usedPercent: 100 },
      geminiWeekly: { usedPercent: 98, resetAt: 1738831180000 },
    });
    assert.strictEqual(Object.prototype.hasOwnProperty.call(res.calls.updateSession[0][3], "antigravityQuota"), false);
  });

  it("does not call updateAccountQuota for invalid antigravity_quota", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      session_id: "sid",
      antigravity_quota: { geminiFiveHour: { usedPercent: "not-a-number" } },
    }));

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.updateAccountQuota.length, 0);
  });

  it("routes claude_quota to updateAccountQuota keyed by the reporting host", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      session_id: "sid",
      host: "raspberrypi",
      claude_quota: {
        claudeFiveHour: { usedPercent: 24, resetAt: 1738425600000 },
        claudeWeekly: { usedPercent: 41 },
      },
    }));

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.updateAccountQuota.length, 1);
    assert.strictEqual(res.calls.updateAccountQuota[0][0], "raspberrypi");
    assert.deepStrictEqual(res.calls.updateAccountQuota[0][1].claudeQuota, {
      claudeFiveHour: { usedPercent: 24, resetAt: 1738425600000 },
      claudeWeekly: { usedPercent: 41 },
    });
  });

  it("does not call updateAccountQuota for invalid claude_quota", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      session_id: "sid",
      claude_quota: { claudeFiveHour: { usedPercent: "not-a-number" } },
    }));

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.updateAccountQuota.length, 0);
  });

  // #590 B2 — metadata_only POSTs (statusline refreshes) bypass the
  // updateSession lifecycle machine entirely and go through
  // updateSessionMetadata, which can only annotate an existing session.
  it("routes metadata_only POSTs around updateSession: quota to the store, context to updateSessionMetadata", async () => {
    const metadataCalls = [];
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      preserve_state: true,
      metadata_only: true,
      session_id: "sid",
      agent_id: "claude-code",
      context_usage: { used: 50000, limit: 200000, percent: 25, source: "claude" },
      claude_quota: { claudeWeekly: { usedPercent: 41, resetAt: 1738831180000 } },
    }), {
      ctx: { updateSessionMetadata: acceptedMetadataSpy(metadataCalls) },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_METADATA_ACCEPTED_HEADER], "1");
    assert.strictEqual(res.calls.updateSession.length, 0);
    assert.strictEqual(res.calls.setState.length, 0);
    assert.strictEqual(res.calls.updateAccountQuota.length, 1);
    assert.strictEqual(res.calls.updateAccountQuota[0][0], null);
    assert.deepStrictEqual(res.calls.updateAccountQuota[0][1].claudeQuota, {
      claudeWeekly: { usedPercent: 41, resetAt: 1738831180000 },
    });
    assert.strictEqual(metadataCalls.length, 1);
    assert.strictEqual(metadataCalls[0][0], localSessionKey("sid"));
    assert.deepStrictEqual(metadataCalls[0][1], {
      contextUsage: { used: 50000, limit: 200000, percent: 25, source: "claude" },
      contextUsageOrigin: "claude-statusline",
    });
  });

  it("drops local Claude statusline context and quota while the telemetry gate is closed", async () => {
    const metadataCalls = [];
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      metadata_only: true,
      session_id: "sid",
      agent_id: "claude-code",
      host: "wsl:Ubuntu",
      context_usage: { used: 80000, limit: 1000000, percent: 8, source: "claude" },
      claude_quota: { claudeWeekly: { usedPercent: 12 } },
    }), {
      ctx: { updateSessionMetadata: acceptedMetadataSpy(metadataCalls) },
      options: { isClaudeStatuslineMetadataAllowed: () => false },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_METADATA_ACCEPTED_HEADER], undefined);
    assert.deepStrictEqual(metadataCalls, []);
    assert.deepStrictEqual(res.calls.updateAccountQuota, []);
  });

  it("keeps remote Claude statusline metadata outside the local telemetry gate", async () => {
    const metadataCalls = [];
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      metadata_only: true,
      session_id: "sid",
      agent_id: "claude-code",
      host: "spoofed-host",
      context_usage: { used: 80000, limit: 1000000, percent: 8, source: "claude" },
      claude_quota: { claudeWeekly: { usedPercent: 12 } },
    }), {
      ctx: { updateSessionMetadata: acceptedMetadataSpy(metadataCalls) },
      options: {
        isClaudeStatuslineMetadataAllowed: () => false,
        remoteProfile: { profileId: "ssh-work", displayHost: "workbox" },
      },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_METADATA_ACCEPTED_HEADER], "1");
    assert.strictEqual(res.calls.updateAccountQuota[0][0], "remote:ssh-work");
    assert.strictEqual(res.calls.updateAccountQuota[0][1].displayHost, "workbox");
    assert.deepStrictEqual(res.calls.updateAccountQuota[0][1].claudeQuota, {
      claudeWeekly: { usedPercent: 12 },
    });
    assert.strictEqual(metadataCalls[0][0], makeSessionKey({
      profileId: "ssh-work",
      rawSessionId: "sid",
    }));
    assert.strictEqual(metadataCalls[0][1].contextUsageOrigin, "claude-statusline");
  });

  it("forwards the statusline model so a /model switch relabels the card", async () => {
    const metadataCalls = [];
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      preserve_state: true,
      metadata_only: true,
      session_id: "sid",
      agent_id: "claude-code",
      model: "claude-opus-5",
    }), {
      ctx: { updateSessionMetadata: acceptedMetadataSpy(metadataCalls) },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.calls.updateSession.length, 0);
    assert.strictEqual(metadataCalls.length, 1);
    assert.deepStrictEqual(metadataCalls[0][1], { model: "claude-opus-5" });
  });

  it("drops the statusline model while the telemetry gate is closed", async () => {
    const metadataCalls = [];
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      metadata_only: true,
      session_id: "sid",
      agent_id: "claude-code",
      model: "claude-opus-5",
    }), {
      ctx: { updateSessionMetadata: acceptedMetadataSpy(metadataCalls) },
      options: { isClaudeStatuslineMetadataAllowed: () => false },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.deepStrictEqual(metadataCalls, []);
  });

  it("keeps ordinary Claude lifecycle context when only statusline telemetry is gated", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "sid",
      agent_id: "claude-code",
      event: "PreToolUse",
      context_usage: { used: 90000, limit: 200000, percent: 45, source: "claude" },
    }), {
      options: { isClaudeStatuslineMetadataAllowed: () => false },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.updateSession.length, 1);
    assert.strictEqual(res.calls.updateSession[0][3].contextUsageOrigin, "claude-transcript");
  });

  it("does not label another agent's metadata-only context as Claude statusline authority", async () => {
    const metadataCalls = [];
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      metadata_only: true,
      session_id: "agy-session",
      agent_id: "antigravity-cli",
      context_usage: { used: 32000, limit: 128000, percent: 25, source: "antigravity" },
      contextUsageOrigin: "claude-statusline",
    }), {
      ctx: { updateSessionMetadata: acceptedMetadataSpy(metadataCalls) },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(metadataCalls.length, 1);
    assert.strictEqual(metadataCalls[0][1].contextUsageOrigin, null);
  });

  // #830 — opencode-family plugin posts metadata_only contextUsage with
  // source "opencode"; the route must label it with the opencode-statusline
  // origin (same authority contract as claude-statusline telemetry).
  it("labels opencode metadata-only context with the opencode-statusline origin", async () => {
    const metadataCalls = [];
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      metadata_only: true,
      session_id: "oc:abc",
      agent_id: "opencode",
      context_usage: { used: 32000, limit: 128000, percent: 25, source: "opencode" },
    }), {
      ctx: { updateSessionMetadata: acceptedMetadataSpy(metadataCalls) },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_METADATA_ACCEPTED_HEADER], "1");
    assert.strictEqual(metadataCalls.length, 1);
    assert.strictEqual(metadataCalls[0][0], localSessionKey("oc:abc"));
    assert.strictEqual(metadataCalls[0][1].contextUsageOrigin, "opencode-statusline");
    assert.deepStrictEqual(metadataCalls[0][1].contextUsage, {
      used: 32000,
      limit: 128000,
      percent: 25,
      source: "opencode",
    });
  });

  it("does not acknowledge metadata rejected by the state owner", async () => {
    const metadataCalls = [];
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      metadata_only: true,
      session_id: "opencode:missing",
      agent_id: "opencode",
      context_usage: { used: 100, limit: 1000, source: "opencode" },
    }), {
      ctx: {
        updateSessionMetadata: (...args) => {
          metadataCalls.push(args);
          return false;
        },
      },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.strictEqual(res.headers[CLAWD_METADATA_ACCEPTED_HEADER], undefined);
    assert.strictEqual(metadataCalls.length, 1);
  });

  it("keeps OpenCode route forwarding inside the real state acceptance domain", async () => {
    const api = makeMetadataStateRuntime();
    const sessionId = localSessionKey("opencode:contract");
    seedMetadataSession(api, sessionId);
    const forwarded = [];
    const updateSessionMetadata = (...args) => {
      forwarded.push(args);
      return api.updateSessionMetadata(...args);
    };
    const post = (fields) => callStatePost(JSON.stringify({
      state: "idle",
      metadata_only: true,
      session_id: "opencode:contract",
      agent_id: "opencode",
      ...fields,
    }), { ctx: { updateSessionMetadata } });

    try {
      const changed = await post({
        context_usage: { used: 100, limit: 1000, source: "opencode" },
      });
      assert.strictEqual(changed.headers[CLAWD_METADATA_ACCEPTED_HEADER], "1");
      assert.strictEqual(Object.hasOwn(forwarded.at(-1)[1], "contextUsage"), true);
      assert.deepStrictEqual(forwarded.at(-1)[1].contextUsage, {
        used: 100,
        limit: 1000,
        percent: 10,
        source: "opencode",
      });

      const metadataStamp = api.sessions.get(sessionId).metadataUpdatedAt;
      const identical = await post({
        context_usage: { used: 100, limit: 1000, source: "opencode" },
      });
      assert.strictEqual(identical.headers[CLAWD_METADATA_ACCEPTED_HEADER], "1");
      assert.strictEqual(api.sessions.get(sessionId).metadataUpdatedAt, metadataStamp, "accepted no-op must not restamp freshness");

      const withoutLimit = await post({
        context_usage: { used: 120, source: "opencode" },
      });
      assert.strictEqual(withoutLimit.headers[CLAWD_METADATA_ACCEPTED_HEADER], "1");
      assert.deepStrictEqual(api.sessions.get(sessionId).contextUsage, {
        used: 120,
        source: "opencode",
      });

      const titleOnly = await post({ session_title: "\u0001\u0002" });
      assert.strictEqual(titleOnly.headers[CLAWD_METADATA_ACCEPTED_HEADER], undefined);

      const merged = await post({
        session_title: "\u0001\u0002",
        context_usage: { used: 150, limit: 1000, source: "opencode" },
      });
      assert.strictEqual(merged.headers[CLAWD_METADATA_ACCEPTED_HEADER], "1");
      assert.strictEqual(Object.hasOwn(forwarded.at(-1)[1], "contextUsage"), true);
      assert.strictEqual(api.sessions.get(sessionId).contextUsage.used, 150);
      assert.strictEqual(api.sessions.get(sessionId).sessionTitle, null, "invalid title must not block valid context");
    } finally {
      api.cleanup();
    }
  });

  it("does not acknowledge a fully invalid metadata payload", async () => {
    const metadataCalls = [];
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      metadata_only: true,
      session_id: "opencode:invalid",
      agent_id: "opencode",
      context_usage: { used: "not-a-number", source: "opencode" },
    }), {
      ctx: { updateSessionMetadata: acceptedMetadataSpy(metadataCalls) },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_METADATA_ACCEPTED_HEADER], undefined);
    assert.strictEqual(metadataCalls.length, 0);
  });

  it("labels opencode lifecycle context with the opencode-statusline origin (state POSTs)", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "oc:abc",
      agent_id: "opencode",
      event: "PreToolUse",
      context_usage: { used: 90000, limit: 200000, percent: 45, source: "opencode" },
    }), {});

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.updateSession.length, 1);
    assert.strictEqual(res.calls.updateSession[0][3].contextUsageOrigin, "opencode-statusline");
  });

  it("does not label mismatched opencode provenance as statusline authority", async () => {
    const metadataCalls = [];
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      metadata_only: true,
      session_id: "oc:abc",
      agent_id: "opencode",
      context_usage: { used: 90000, limit: 200000, percent: 45, source: "claude" },
    }), {
      ctx: { updateSessionMetadata: acceptedMetadataSpy(metadataCalls) },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(metadataCalls.length, 1);
    assert.strictEqual(
      metadataCalls[0][1].contextUsageOrigin,
      null,
      "opencode agent + claude source must not borrow the opencode-statusline origin"
    );
    assert.deepStrictEqual(metadataCalls[0][1].contextUsage, {
      used: 90000,
      limit: 200000,
      percent: 45,
      source: "claude",
    });
  });

  it("routes remote metadata_only codex_quota to the store keyed by host (remote monitor POSTs)", async () => {
    const metadataCalls = [];
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      preserve_state: true,
      metadata_only: true,
      session_id: "codex:abc",
      agent_id: "codex",
      host: "raspberrypi",
      codex_quota: {
        codexFiveHour: { usedPercent: 1, resetAt: 1783669570000 },
        codexWeekly: { usedPercent: 43, resetAt: 1784256370000 },
      },
    }), {
      ctx: { updateSessionMetadata: acceptedMetadataSpy(metadataCalls) },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_METADATA_ACCEPTED_HEADER], undefined);
    assert.strictEqual(res.calls.updateSession.length, 0);
    assert.strictEqual(res.calls.updateAccountQuota.length, 1);
    assert.strictEqual(res.calls.updateAccountQuota[0][0], "raspberrypi");
    assert.deepStrictEqual(res.calls.updateAccountQuota[0][1].codexQuota, {
      codexFiveHour: { usedPercent: 1, resetAt: 1783669570000 },
      codexWeekly: { usedPercent: 43, resetAt: 1784256370000 },
    });
    // No context payload → no session annotation call at all ("session
    // unknown" is not even reached; quota no longer depends on sessions).
    assert.strictEqual(metadataCalls.length, 0);
  });

  it("routes remote metadata_only Spark quota through its independent provider", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      preserve_state: true,
      metadata_only: true,
      session_id: "codex:abc",
      agent_id: "codex",
      host: "raspberrypi",
      codex_spark_quota: {
        codexWeekly: { usedPercent: 7, windowMinutes: 10080, resetAt: 1784256370000 },
      },
    }));

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.calls.updateSession.length, 0);
    assert.strictEqual(res.calls.updateAccountQuota.length, 1);
    assert.strictEqual(res.calls.updateAccountQuota[0][0], "raspberrypi");
    assert.deepStrictEqual(res.calls.updateAccountQuota[0][1].codexSparkQuota, {
      codexWeekly: { usedPercent: 7, windowMinutes: 10080, resetAt: 1784256370000 },
    });
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(res.calls.updateAccountQuota[0][1], "codexSparkQuota"),
      true
    );
  });

  it("keeps valid generic quota when a sibling Spark payload is invalid", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      metadata_only: true,
      session_id: "codex:abc",
      agent_id: "codex",
      codex_quota: {
        codexWeekly: { usedPercent: 12, windowMinutes: 10080 },
      },
      codex_spark_quota: {
        codexWeekly: { usedPercent: "not-a-number" },
      },
    }));

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.calls.updateAccountQuota.length, 1);
    assert.deepStrictEqual(res.calls.updateAccountQuota[0][1].codexQuota, {
      codexWeekly: { usedPercent: 12, windowMinutes: 10080 },
    });
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(res.calls.updateAccountQuota[0][1], "codexSparkQuota"),
      false
    );
  });

  it("does not update account quota for an invalid Spark-only payload", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      metadata_only: true,
      session_id: "codex:abc",
      agent_id: "codex",
      codex_spark_quota: {
        codexWeekly: { usedPercent: "not-a-number" },
      },
    }));

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.calls.updateAccountQuota.length, 0);
  });

  it("metadata_only still respects the disabled-agent gate", async () => {
    const metadataCalls = [];
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      metadata_only: true,
      session_id: "sid",
      agent_id: "claude-code",
      claude_quota: { claudeWeekly: { usedPercent: 41 } },
    }), {
      ctx: {
        isAgentEnabled: () => false,
        updateSessionMetadata: acceptedMetadataSpy(metadataCalls),
      },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_METADATA_ACCEPTED_HEADER], undefined);
    assert.strictEqual(metadataCalls.length, 0);
    assert.strictEqual(res.calls.updateAccountQuota.length, 0);
  });

  it("metadata_only does not record into the recent-hook-events ring", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      metadata_only: true,
      session_id: "sid",
      agent_id: "claude-code",
      claude_quota: { claudeWeekly: { usedPercent: 41 } },
    }), {
      ctx: { updateSessionMetadata: () => true },
    });

    assert.strictEqual(res.statusCode, 204);
    const outcomes = res.calls.recorder.filter((entry) => entry.outcome);
    assert.deepStrictEqual(outcomes, []);
  });

  it("metadata_only session_title routes to updateSessionMetadata, not updateSession", async () => {
    const metadataCalls = [];
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      metadata_only: true,
      session_id: "opencode:ses_x",
      agent_id: "opencode",
      session_title: "My Real Title",
    }), {
      ctx: { updateSessionMetadata: acceptedMetadataSpy(metadataCalls) },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_METADATA_ACCEPTED_HEADER], "1");
    assert.strictEqual(res.calls.updateSession.length, 0, "title-only metadata must not call updateSession");
    assert.strictEqual(res.calls.setState.length, 0);
    assert.strictEqual(metadataCalls.length, 1);
    assert.strictEqual(metadataCalls[0][0], localSessionKey("opencode:ses_x"));
    assert.deepStrictEqual(metadataCalls[0][1], { sessionTitle: "My Real Title" });
  });

  it("metadata_only session_title is allowed even when the Claude telemetry gate blocks context", async () => {
    const metadataCalls = [];
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      metadata_only: true,
      session_id: "sid",
      agent_id: "claude-code",
      session_title: "Title Despite Gate",
      context_usage: { used: 50000, limit: 200000, percent: 25, source: "claude" },
    }), {
      ctx: { updateSessionMetadata: acceptedMetadataSpy(metadataCalls) },
      options: { isClaudeStatuslineMetadataAllowed: () => false },
    });

    assert.strictEqual(res.statusCode, 204);
    // The gate drops the context data, but the title is not Claude statusline
    // data and must still flow through.
    assert.strictEqual(metadataCalls.length, 1);
    assert.deepStrictEqual(metadataCalls[0][1], { sessionTitle: "Title Despite Gate" });
  });

  it("metadata_only title+context in one POST becomes one metadata update", async () => {
    const metadataCalls = [];
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      metadata_only: true,
      session_id: "opencode:ses_z",
      agent_id: "opencode",
      session_title: "Titled + quota",
      context_usage: { used: 300, limit: 1000, percent: 30, source: "codex" },
    }), {
      ctx: { updateSessionMetadata: acceptedMetadataSpy(metadataCalls) },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_METADATA_ACCEPTED_HEADER], "1");
    assert.strictEqual(metadataCalls.length, 1, "title+context should coalesce into a single metadata update");
    assert.deepStrictEqual(metadataCalls[0][1], {
      contextUsage: { used: 300, limit: 1000, percent: 30, source: "codex" },
      contextUsageOrigin: null,
      sessionTitle: "Titled + quota",
    });
  });

  it("metadata_only with neither title nor context performs no metadata update", async () => {
    const metadataCalls = [];
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      metadata_only: true,
      session_id: "opencode:ses_w",
      agent_id: "opencode",
    }), {
      ctx: { updateSessionMetadata: acceptedMetadataSpy(metadataCalls) },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_METADATA_ACCEPTED_HEADER], undefined);
    assert.strictEqual(metadataCalls.length, 0, "empty metadata payload must not call updateSessionMetadata");
  });

  it("marks missing agent_id as a defaulted Claude Code attribution", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "legacy-sid",
      event: "PreToolUse",
    }));

    assert.strictEqual(res.statusCode, 200);
    const opts = res.calls.updateSession[0][3];
    assert.strictEqual(opts.agentId, "claude-code");
    assert.strictEqual(opts.agentIdDefaulted, true);
  });

  it("assesses the raw state session id before fallback and ignores sender eligibility", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "default",
      event: "PreToolUse",
      agent_id: "claude-code",
      sessionAutomationEligible: true,
    }));

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.updateSession[0][0], localSessionKey("claude-code:default"));
    assert.strictEqual(res.calls.updateSession[0][3].rawSessionId, "default");
    assert.deepStrictEqual(
      res.calls.updateSession[0][3].sessionAutomationIdentity,
      { eligible: false, reason: "placeholder-session-id" }
    );
  });

  it("keeps an explicit state's canonical and public raw session ids normalized together", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "  abc-123  ",
      event: "PreToolUse",
      agent_id: "claude-code",
    }));

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.updateSession[0][0], localSessionKey("abc-123"));
    assert.strictEqual(res.calls.updateSession[0][3].rawSessionId, "abc-123");
  });

  it("marks only local process-bound Codex TUI state identities eligible", async () => {
    const sessionId = "codex:019f9c87-23a9-7d03-a7ac-c11e3270c3b8";
    const body = {
      state: "working",
      session_id: sessionId,
      event: "PreToolUse",
      agent_id: "codex",
      hook_source: "codex-official",
      agent_pid: 777,
      codex_originator: "codex-tui",
      codex_source: "cli",
    };

    const local = await callStatePost(JSON.stringify(body));
    assert.deepStrictEqual(
      local.calls.updateSession[0][3].sessionAutomationIdentity,
      { eligible: true, reason: "eligible" }
    );

    const remote = await callStatePost(JSON.stringify(body), {
      options: {
        remoteProfile: { profileId: "ssh-work", displayHost: "workbox" },
      },
    });
    assert.deepStrictEqual(
      remote.calls.updateSession[0][3].sessionAutomationIdentity,
      {
        eligible: false,
        reason: "remote-session-lifecycle-not-authoritative",
      }
    );
  });

  it("routes state events to a currently registered custom AI", async () => {
    const id = "custom-nova-ai-0123456789ab";
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "PreToolUse",
      agent_id: id,
    }), { ctx: { getCustomAgentIds: () => [id] } });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.updateSession[0][0], localSessionKey(`${id}:sid`));
    assert.strictEqual(res.calls.updateSession[0][3].agentId, id);
  });

  it("namespaces identical custom and built-in session ids independently", async () => {
    const firstId = "custom-nova-ai-0123456789ab";
    const secondId = "custom-orbit-ai-0123456789ab";
    const customIds = [firstId, secondId];
    const post = (agent_id, session_id, event = "PreToolUse") => callStatePost(JSON.stringify({
      state: "working",
      session_id,
      event,
      agent_id,
    }), { ctx: { getCustomAgentIds: () => customIds } });

    const [first, second, customDefault, builtin] = await Promise.all([
      post(firstId, "shared"),
      post(secondId, "shared", "SessionEnd"),
      post(firstId, ""),
      post("claude-code", "shared"),
    ]);

    assert.strictEqual(first.calls.updateSession[0][0], localSessionKey(`${firstId}:shared`));
    assert.strictEqual(second.calls.updateSession[0][0], localSessionKey(`${secondId}:shared`));
    assert.strictEqual(customDefault.calls.updateSession[0][0], localSessionKey(`${firstId}:default`));
    assert.strictEqual(builtin.calls.updateSession[0][0], localSessionKey("shared"));
  });

  it("rejects stale custom ids before hook_source fallback", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "stale:sid",
      event: "PreToolUse",
      agent_id: "custom-stale-0123456789ab",
      hook_source: "copilot-hook",
    }));

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.calls.updateSession.length, 0);
    assert.deepStrictEqual(res.calls.recorder.map((item) => item.outcome).filter(Boolean), ["invalid-agent"]);
  });

  it("infers opencode from hook_source when agent_id is missing", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "opencode-sid",
      event: "PreToolUse",
      hook_source: "opencode-plugin",
    }));

    assert.strictEqual(res.statusCode, 200);
    const opts = res.calls.updateSession[0][3];
    assert.strictEqual(opts.agentId, "opencode");
    assert.strictEqual(opts.hookSource, "opencode-plugin");
    assert.strictEqual(Object.prototype.hasOwnProperty.call(opts, "agentIdDefaulted"), false);
  });

  it("uses basename for explicit svg state overrides", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "working",
      svg: "/tmp/pet.svg",
    }));

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.calls.setState, [["working", "pet.svg", { notificationCue: false }]]);
  });

  it("drops disabled agents with a 204 and records the disabled outcome", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "working",
      agent_id: "codex",
    }), {
      ctx: {
        isAgentEnabled: (agentId) => agentId !== "codex",
      },
    });

    assert.strictEqual(res.statusCode, 204);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.deepStrictEqual(res.calls.recorder.map((entry) => entry.outcome).filter(Boolean), ["disabled"]);
    assert.deepStrictEqual(res.calls.updateSession, []);
  });

  it("returns 400 for mini states without an svg override", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "mini-idle",
    }));

    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res.body, "mini states require svg override");
  });

  it("returns 413 when the body exceeds MAX_STATE_BODY_BYTES", async () => {
    const body = JSON.stringify({
      state: "working",
      session_title: "x".repeat(MAX_STATE_BODY_BYTES),
    });

    const res = await callStatePost(body);

    assert.strictEqual(res.statusCode, 413);
    assert.strictEqual(res.body, "state payload too large");
  });

  it("accepts a large CJK Stop body now that the cap is 16KB (happy-413 regression)", async () => {
    const body = JSON.stringify({
      state: "attention",
      session_id: "sid",
      event: "Stop",
      assistant_last_output: "字".repeat(2200), // ~6600 UTF-8 bytes
    });
    // Bigger than the OLD 4096 cap that silently 413'd CJK completions, yet
    // within the new 16KB cap — the completion must register, not be rejected.
    assert.ok(Buffer.byteLength(body, "utf8") > 4096);
    assert.ok(Buffer.byteLength(body, "utf8") <= MAX_STATE_BODY_BYTES);

    const res = await callStatePost(body);

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.headers[CLAWD_SERVER_HEADER], CLAWD_SERVER_ID);
    assert.strictEqual(res.calls.updateSession.length, 1);
  });

  it("returns 400 for invalid JSON", async () => {
    const res = await callStatePost("{not json");

    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(res.body, "bad json");
  });
});

describe("server-route-state Windows B1a process metadata", () => {
  const generation = "state-route-generation";
  const headers = {
    [CLAWD_HOOK_PID_HEADER.toLowerCase()]: "4321",
    [CLAWD_PROCESS_INSTANCE_HEADER.toLowerCase()]: generation,
  };

  function runtime(agentId, mode) {
    return {
      version: 1,
      instanceGeneration: generation,
      agents: { [agentId]: mode },
    };
  }

  it("authoritative mode replaces sender process fields with a fresh per-request result", async () => {
    let calls = 0;
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "b1a-state",
      event: "PreToolUse",
      agent_id: "kiro-cli",
      source_pid: 11,
      agent_pid: 12,
      pid_chain: [11, 12],
      editor: "code",
    }), {
      headers,
      options: {
        isWinHost: true,
        windowsProcessChainRuntime: runtime("kiro-cli", "b1a-authoritative"),
        resolveWindowsProcessMetadata: ({ agentId, hookPid }) => {
          calls++;
          assert.strictEqual(agentId, "kiro-cli");
          assert.strictEqual(hookPid, 4321);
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

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(calls, 1);
    assert.deepStrictEqual(res.calls.updateSession[0][3].sourcePid, 101);
    assert.deepStrictEqual(res.calls.updateSession[0][3].agentPid, 202);
    assert.deepStrictEqual(res.calls.updateSession[0][3].pidChain, [101, 202, 303]);
    assert.strictEqual(res.calls.updateSession[0][3].editor, null);
    assert.strictEqual(res.calls.updateSession[0][3].replaceProcessMetadata, true);
  });

  it("authoritative failure clears derived fields while preserving Cursor's constant editor", async () => {
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "b1a-cursor",
      event: "PreToolUse",
      agent_id: "cursor-agent",
      source_pid: 11,
      cursor_pid: 12,
      pid_chain: [11, 12],
    }), {
      headers,
      options: {
        isWinHost: true,
        windowsProcessChainRuntime: runtime("cursor-agent", "b1a-authoritative"),
        resolveWindowsProcessMetadata: () => ({ status: "unavailable", reason: "access-denied" }),
      },
    });

    const opts = res.calls.updateSession[0][3];
    assert.strictEqual(opts.sourcePid, null);
    assert.strictEqual(opts.agentPid, null);
    assert.strictEqual(opts.pidChain, null);
    assert.strictEqual(opts.editor, "cursor");
    assert.strictEqual(opts.replaceProcessMetadata, true);
  });

  it("shadow mode records parity but keeps legacy metadata authoritative", async () => {
    const records = [];
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "b1a-shadow",
      event: "PreToolUse",
      agent_id: "reasonix",
      source_pid: 11,
      agent_pid: 12,
      pid_chain: [11, 12],
    }), {
      headers,
      options: {
        isWinHost: true,
        windowsProcessChainRuntime: runtime("reasonix", "shadow"),
        resolveWindowsProcessMetadata: () => ({
          status: "ok",
          sourcePid: 21,
          agentPid: 22,
          pidChain: [21, 22],
          editor: null,
          depth: 2,
          durationMs: 3,
        }),
        recordWindowsProcessChainShadow: (record) => records.push(record),
      },
    });

    const opts = res.calls.updateSession[0][3];
    assert.strictEqual(opts.sourcePid, 11);
    assert.strictEqual(opts.agentPid, 12);
    assert.deepStrictEqual(opts.pidChain, [11, 12]);
    assert.strictEqual(opts.replaceProcessMetadata, undefined);
    assert.strictEqual(records.length, 1);
    assert.strictEqual(records[0].comparison.all, false);
    assert.deepStrictEqual(records[0].legacyMetadata, {
      sourcePid: 11, agentPid: 12, pidChain: [11, 12], editor: null,
    });
    assert.deepStrictEqual(records[0].candidateMetadata, {
      sourcePid: 21, agentPid: 22, pidChain: [21, 22], editor: null,
    });
  });

  it("missing generation leaves old-hook traffic on the legacy path", async () => {
    let resolverCalls = 0;
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "b1a-old-hook",
      event: "PreToolUse",
      agent_id: "codebuddy",
      source_pid: 88,
    }), {
      headers: { [CLAWD_HOOK_PID_HEADER.toLowerCase()]: "4321" },
      options: {
        isWinHost: true,
        windowsProcessChainRuntime: runtime("codebuddy", "b1a-authoritative"),
        resolveWindowsProcessMetadata: () => { resolverCalls++; return { status: "ok" }; },
      },
    });

    assert.strictEqual(resolverCalls, 0);
    assert.strictEqual(res.calls.updateSession[0][3].sourcePid, 88);
    assert.strictEqual(res.calls.updateSession[0][3].replaceProcessMetadata, undefined);
  });

  it("CodeBuddy trust identity uses only the effective authoritative process owner", async () => {
    const raw = "019f9c87-23a9-7d03-a7ac-c11e3270c3b8";
    const body = { state: "thinking", event: "UserPromptSubmit", agent_id: "codebuddy", session_id: raw,
      hook_source: "codebuddy-hook", codebuddy_client: "CodeBuddyIDE",
      transcript_path: path.join(os.tmpdir(), raw + ".jsonl"), agent_pid: 111 };
    for (const live of [true, false]) {
      const res = await callStatePost(JSON.stringify(body), { headers, options: {
        isWinHost: true, windowsProcessChainRuntime: runtime("codebuddy", "b1a-authoritative"),
        resolveWindowsProcessMetadata: () => live
          ? { status: "ok", sourcePid: 202, agentPid: 303, pidChain: [303, 202] }
          : { status: "unavailable", reason: "access-denied" },
      } });
      const metadata = res.calls.updateSession[0][3];
      assert.equal(metadata.sessionAutomationIdentity.eligible, live);
      if (live) assert.equal(metadata.sessionAutomationIdentity.agentPid, 303);
      else assert.equal(metadata.sessionAutomationIdentity.reason, "missing-codebuddy-process-lifecycle");
    }
  });

  it("partial CodeBuddy authoritative state requires current valid headers and a successful process result", async () => {
    const raw = "019f9c87-23a9-7d03-a7ac-c11e3270c3b8";
    const transcriptPath = path.join(os.tmpdir(), raw + ".jsonl");
    const assessment = require("../src/session-automation-identity").assessSessionAutomationIdentity({
      agentId: "codebuddy", channel: "state", rawSessionId: raw, hookSource: "codebuddy-hook",
      codebuddyClient: "CodeBuddyIDE", transcriptPath, agentPid: process.pid });
    const current = { agentId: "codebuddy", profileId: "local", rawSessionId: raw, agentPid: process.pid,
      sourcePid: process.pid, codebuddyClient: "CodeBuddyIDE", transcriptPath, sessionAutomationIdentity: assessment };
    const body = { state: "working", event: "PreToolUse", agent_id: "codebuddy", session_id: raw, hook_source: "codebuddy-hook" };
    const cases = [{ headers: {}, expected: false, calls: 0 },
      { headers: { [CLAWD_HOOK_PID_HEADER.toLowerCase()]: "4321" }, expected: false, calls: 0 },
      { headers: { ...headers, [CLAWD_PROCESS_INSTANCE_HEADER.toLowerCase()]: "old-instance" }, expected: false, calls: 0 },
      { headers: { ...headers, [CLAWD_HOOK_PID_HEADER.toLowerCase()]: "invalid" }, expected: false, calls: 0 },
      { headers, result: { status: "unavailable" }, expected: false, calls: 1 },
      { headers, result: { status: "ok", agentPid: process.pid, sourcePid: process.pid, pidChain: [process.pid] }, expected: true, calls: 1 }];
    for (const entry of cases) {
      let calls = 0;
      const response = await callStatePost(JSON.stringify({ ...body, ...(entry.patch || {}) }), { headers: entry.headers,
        ctx: { sessions: new Map([[localSessionKey(raw), current]]) }, options: {
          isWinHost: true, windowsProcessChainRuntime: runtime("codebuddy", "b1a-authoritative"),
          resolveWindowsProcessMetadata: () => { calls++; return entry.result; },
        } });
      assert.equal(response.calls.updateSession[0][3].sessionAutomationIdentity.eligible, entry.expected, JSON.stringify(entry));
      assert.equal(calls, entry.calls);
    }
    for (const patch of [{ headless: "false" }, { host: 17 }, { wsl_distro: 17 }, { wsl_sourced: true }]) {
      let calls = 0;
      const response = await callStatePost(JSON.stringify({ ...body, ...patch }), { headers,
        ctx: { sessions: new Map([[localSessionKey(raw), current]]) }, options: {
          isWinHost: true, windowsProcessChainRuntime: runtime("codebuddy", "b1a-authoritative"),
          resolveWindowsProcessMetadata: () => { calls++; return { status: "ok", agentPid: process.pid, sourcePid: process.pid, pidChain: [process.pid] }; },
        } });
      assert.equal(response.calls.updateSession[0][3].sessionAutomationIdentity.eligible, false, JSON.stringify(patch));
      if (patch.headless || patch.host || patch.wsl_distro) assert.equal(calls, 1);
    }
  });

  it("resolves every interleaved Kiro default event from its own hook PID", async () => {
    const resolverCalls = [];
    const resolver = ({ agentId, hookPid }) => {
      resolverCalls.push({ agentId, hookPid });
      return {
        status: "ok",
        sourcePid: hookPid + 100,
        agentPid: hookPid + 200,
        pidChain: [hookPid + 200, hookPid + 100],
        editor: null,
      };
    };
    const cases = [
      { hookPid: 7001, cwd: "D:\\repo-a" },
      { hookPid: 7002, cwd: "D:\\repo-b" },
      { hookPid: 7003, cwd: "D:\\repo-a" },
    ];
    for (const entry of cases) {
      const res = await callStatePost(JSON.stringify({
        state: "working",
        session_id: "default",
        event: "PreToolUse",
        agent_id: "kiro-cli",
        cwd: entry.cwd,
      }), {
        headers: {
          ...headers,
          [CLAWD_HOOK_PID_HEADER.toLowerCase()]: String(entry.hookPid),
        },
        options: {
          isWinHost: true,
          windowsProcessChainRuntime: runtime("kiro-cli", "b1a-authoritative"),
          resolveWindowsProcessMetadata: resolver,
        },
      });
      assert.strictEqual(res.calls.updateSession[0][3].sourcePid, entry.hookPid + 100);
    }
    assert.deepStrictEqual(resolverCalls, cases.map((entry) => ({
      agentId: "kiro-cli",
      hookPid: entry.hookPid,
    })));
  });

  it("authoritative Codex SessionStart samples HWND server-side and ignores sender HWND", async () => {
    let probeCalls = 0;
    const res = await callStatePost(JSON.stringify({
      state: "idle",
      session_id: "b1a-codex-start",
      event: "SessionStart",
      agent_id: "codex",
      wt_hwnd: "111",
    }), {
      headers,
      options: {
        isWinHost: true,
        windowsProcessChainRuntime: runtime("codex", "b1a-authoritative"),
        resolveWindowsProcessMetadata: () => ({
          status: "ok",
          sourcePid: 500,
          agentPid: 500,
          pidChain: [500, 600],
          editor: null,
        }),
        captureForegroundWindowsTerminal: () => { probeCalls++; return "222"; },
      },
    });

    assert.strictEqual(probeCalls, 1);
    assert.strictEqual(res.calls.updateSession[0][3].wtHwnd, "222");
    assert.strictEqual(res.calls.updateSession[0][3].replaceProcessMetadata, true);
  });

  it("CodexUserInputRequest remains outside B1a even when process headers are present", async () => {
    let resolverCalls = 0;
    const res = await callStatePost(JSON.stringify({
      state: "notification",
      session_id: "b1a-user-input",
      event: "Notification",
      agent_id: "codex",
      codex_user_input: {
        phase: "request",
        call_id: "call-1",
        questions: [{
          id: "q1",
          header: "Pick",
          question: "Choose",
          options: [{ label: "A" }, { label: "B" }],
        }],
      },
    }), {
      headers,
      options: {
        isWinHost: true,
        windowsProcessChainRuntime: runtime("codex", "b1a-authoritative"),
        resolveWindowsProcessMetadata: () => { resolverCalls++; return { status: "ok" }; },
      },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(resolverCalls, 0);
    assert.strictEqual(res.calls.updateSession[0][3].replaceProcessMetadata, undefined);
  });
});

// #627 residual: server-side wt_hwnd sampling on UserPromptSubmit. The probe
// is always injected here so these tests never load the real koffi FFI.
describe("server-route-state wt_hwnd sampling (#627 residual)", () => {
  function samplingBody(overrides = {}) {
    return JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "UserPromptSubmit",
      source_pid: 111,
      ...overrides,
    });
  }

  it("incoming hook wt_hwnd wins and the probe is never called", async () => {
    let probeCalls = 0;
    const res = await callStatePost(samplingBody({ wt_hwnd: "222333" }), {
      options: {
        isWinHost: true,
        captureForegroundWindowsTerminal: () => { probeCalls++; return "999999"; },
      },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.updateSession[0][3].wtHwnd, "222333");
    assert.strictEqual(probeCalls, 0, "an incoming wt_hwnd must short-circuit sampling");
  });

  it("samples the foreground WT window when incoming wt_hwnd is missing and all preconditions hold", async () => {
    let probeCalls = 0;
    const res = await callStatePost(samplingBody(), {
      options: {
        isWinHost: true,
        captureForegroundWindowsTerminal: () => { probeCalls++; return "654321"; },
      },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(probeCalls, 1);
    assert.strictEqual(res.calls.updateSession[0][3].wtHwnd, "654321");
  });

  it("a null sample passes null through (server MERGE in state.js keeps the old value)", async () => {
    const res = await callStatePost(samplingBody(), {
      options: {
        isWinHost: true,
        captureForegroundWindowsTerminal: () => null,
      },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.updateSession[0][3].wtHwnd, null);
  });

  it("does not sample on a non-UserPromptSubmit event", async () => {
    let probeCalls = 0;
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "PreToolUse",
      source_pid: 111,
    }), {
      options: {
        isWinHost: true,
        captureForegroundWindowsTerminal: () => { probeCalls++; return "1"; },
      },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(probeCalls, 0);
  });

  it("does not sample when the server host is not Windows", async () => {
    let probeCalls = 0;
    const res = await callStatePost(samplingBody(), {
      options: {
        isWinHost: false,
        captureForegroundWindowsTerminal: () => { probeCalls++; return "1"; },
      },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(probeCalls, 0);
  });

  it("effective metadata: an existing session's headless flag blocks sampling even though this body omits it", async () => {
    let probeCalls = 0;
    const sessions = new Map([[localSessionKey("sid"), { headless: true, sourcePid: 111 }]]);
    const res = await callStatePost(samplingBody(), {
      ctx: { sessions },
      options: {
        isWinHost: true,
        captureForegroundWindowsTerminal: () => { probeCalls++; return "1"; },
      },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(probeCalls, 0, "an existing headless session must not be sampled just because this body is missing the flag");
  });

  it("effective metadata: an existing session's host (remote) blocks sampling", async () => {
    let probeCalls = 0;
    const sessions = new Map([[localSessionKey("sid"), { host: "remote-host", sourcePid: 111 }]]);
    const res = await callStatePost(samplingBody(), {
      ctx: { sessions },
      options: {
        isWinHost: true,
        captureForegroundWindowsTerminal: () => { probeCalls++; return "1"; },
      },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(probeCalls, 0);
  });

  it("effective metadata: an existing session's wslDistro blocks sampling", async () => {
    let probeCalls = 0;
    const sessions = new Map([[localSessionKey("sid"), { wslDistro: "Ubuntu", sourcePid: 111 }]]);
    const res = await callStatePost(samplingBody(), {
      ctx: { sessions },
      options: {
        isWinHost: true,
        captureForegroundWindowsTerminal: () => { probeCalls++; return "1"; },
      },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(probeCalls, 0);
  });

  it("effective metadata: an existing session's webui platform blocks sampling", async () => {
    let probeCalls = 0;
    const sessions = new Map([[localSessionKey("sid"), { platform: "webui", sourcePid: 111 }]]);
    const res = await callStatePost(samplingBody(), {
      ctx: { sessions },
      options: {
        isWinHost: true,
        captureForegroundWindowsTerminal: () => { probeCalls++; return "1"; },
      },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(probeCalls, 0);
  });

  it("effectiveSourcePid gate: no incoming source_pid and no existing session skips sampling", async () => {
    let probeCalls = 0;
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "brand-new-sid",
      event: "UserPromptSubmit",
    }), {
      options: {
        isWinHost: true,
        captureForegroundWindowsTerminal: () => { probeCalls++; return "1"; },
      },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(probeCalls, 0, "a completely unknown session must not be sampled");
  });

  it("effectiveSourcePid gate: a cache miss (no incoming source_pid) still samples when the existing session already has one", async () => {
    let probeCalls = 0;
    const sessions = new Map([[localSessionKey("sid"), { sourcePid: 4242 }]]);
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "UserPromptSubmit",
      // no source_pid in this body — simulates a prompt cache-miss
    }), {
      ctx: { sessions },
      options: {
        isWinHost: true,
        captureForegroundWindowsTerminal: () => { probeCalls++; return "777"; },
      },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(probeCalls, 1, "a known session should still be sampled on a prompt cache-miss");
    assert.strictEqual(res.calls.updateSession[0][3].wtHwnd, "777");
  });

  it("provenance: hook | server | previous | none are each distinguishable via debugLog", async () => {
    const logs = [];
    const debugLog = (msg) => logs.push(msg);

    // hook: incoming wt_hwnd present.
    await callStatePost(samplingBody({ wt_hwnd: "111" }), {
      ctx: { debugLog },
      options: { isWinHost: true, captureForegroundWindowsTerminal: () => "999" },
    });
    // server: no incoming, probe returns a value.
    await callStatePost(samplingBody(), {
      ctx: { debugLog },
      options: { isWinHost: true, captureForegroundWindowsTerminal: () => "222" },
    });
    // previous: no incoming, probe null, but the existing session already has a wt_hwnd.
    await callStatePost(samplingBody(), {
      ctx: { debugLog, sessions: new Map([[localSessionKey("sid"), { wtHwnd: "333", sourcePid: 111 }]]) },
      options: { isWinHost: true, captureForegroundWindowsTerminal: () => null },
    });
    // none: no incoming, probe null, no existing session at all.
    await callStatePost(JSON.stringify({
      state: "working",
      session_id: "totally-new-sid",
      event: "UserPromptSubmit",
    }), {
      ctx: { debugLog },
      options: { isWinHost: true, captureForegroundWindowsTerminal: () => null },
    });

    assert.strictEqual(logs.length, 4);
    assert.match(logs[0], /source=hook/);
    assert.match(logs[1], /source=server/);
    assert.match(logs[2], /source=previous/);
    assert.match(logs[3], /source=none/);
  });

  it("codex subagent prompt (classified headless server-side) is never sampled, even without incoming wt_hwnd", async () => {
    // P3 (codex review): the sampling block sits AFTER
    // resolveCodexOfficialHookState so its subagent→headless verdict joins the
    // effective metadata. A first-seen subagent prompt has no existing session
    // and no incoming headless flag — the classifier verdict is the only thing
    // standing between it and sampling the user's foreground WT window.
    let probeCalls = 0;
    const res = await callStatePost(samplingBody({
      agent_id: "codex",
      hook_source: "codex-official",
    }), {
      ctx: { codexSubagentClassifier: { registerSession: () => "subagent" } },
      options: {
        isWinHost: true,
        captureForegroundWindowsTerminal: () => { probeCalls++; return "555"; },
      },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(probeCalls, 0, "a codex subagent prompt must never sample the local foreground WT");
    assert.strictEqual(res.calls.updateSession[0][3].recapIsSubagent, true);
  });

  it("codex main-session prompt still samples normally after the reorder", async () => {
    let probeCalls = 0;
    const res = await callStatePost(samplingBody({
      agent_id: "codex",
      hook_source: "codex-official",
    }), {
      ctx: { codexSubagentClassifier: { registerSession: () => "primary" } },
      options: {
        isWinHost: true,
        captureForegroundWindowsTerminal: () => { probeCalls++; return "555"; },
      },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(probeCalls, 1, "a non-subagent codex prompt keeps normal sampling eligibility");
    assert.strictEqual(res.calls.updateSession[0][3].wtHwnd, "555");
  });

  it("provenance log fires only on UserPromptSubmit — high-frequency events stay silent", async () => {
    const logs = [];
    const debugLog = (msg) => logs.push(msg);
    await callStatePost(samplingBody({ event: "PreToolUse" }), {
      ctx: { debugLog, sessions: new Map([[localSessionKey("sid"), { wtHwnd: "333", sourcePid: 111 }]]) },
      options: { isWinHost: true, captureForegroundWindowsTerminal: () => "999" },
    });
    assert.strictEqual(
      logs.filter((l) => l.includes("wt-hwnd")).length,
      0,
      "PreToolUse must not append a wt-hwnd provenance line to session-debug.log"
    );
  });
});

describe("server-route-state ExitPlanMode stale sweep", () => {
  it("clears stale ExitPlanMode on UserPromptSubmit for same session", async () => {
    const stalePerm = makePlanPermission("sid");
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "UserPromptSubmit",
    }), {
      ctx: { pendingPermissions: [stalePerm] },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.resolved.length, 1);
    assert.strictEqual(res.calls.resolved[0].perm, stalePerm);
    assert.strictEqual(res.calls.resolved[0].behavior, "deny");
    assert.strictEqual(res.calls.resolved[0].message, "Plan dialog dismissed in terminal");
  });

  it("does NOT clear ExitPlanMode for a different session", async () => {
    const stalePerm = makePlanPermission("other-sid");
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "UserPromptSubmit",
    }), {
      ctx: { pendingPermissions: [stalePerm] },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.resolved.length, 0);
  });

  it("does NOT trigger sweep on PreToolUse(ExitPlanMode)", async () => {
    const stalePerm = makePlanPermission("sid");
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "PreToolUse",
      tool_name: "ExitPlanMode",
    }), {
      ctx: { pendingPermissions: [stalePerm] },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.resolved.length, 0);
  });

  it("keeps a Claude plan pending on a late PreToolUse for a different tool", async () => {
    const plan = makePlanPermission("sid");
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "PreToolUse",
      tool_name: "Bash",
      tool_use_id: "earlier",
    }), {
      ctx: { pendingPermissions: [plan] },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.calls.resolved, []);
    assert.strictEqual(res.calls.updateSession.length, 1);
  });

  it("cleans up a matching ordinary tool without also denying the pending plan", async () => {
    const write = {
      ...makePlanPermission("sid"),
      toolName: "Write",
      toolUseId: "earlier",
      interaction: classifyPermissionInteraction({ agentId: "claude-code", toolName: "Write" }),
    };
    const res = await callStatePost(JSON.stringify({
      state: "working", session_id: "sid", event: "PostToolUse",
      tool_name: "Write", tool_use_id: "earlier",
    }), {
      ctx: { pendingPermissions: [write, makePlanPermission("sid")] },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.calls.resolved.map(({ perm }) => perm), [write]);
  });

  it("does NOT clear non-ExitPlanMode pending permissions", async () => {
    const otherPerm = {
      res: {},
      sessionId: localSessionKey("sid"),
      toolName: "Bash",
      agentId: "claude-code",
      subagentId: null,
      interaction: classifyPermissionInteraction({ agentId: "claude-code", toolName: "Bash" }),
    };
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "UserPromptSubmit",
    }), {
      ctx: { pendingPermissions: [otherPerm] },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.resolved.length, 0);
  });

  it("skips entries with no res (already cleaned up)", async () => {
    const stalePerm = { ...makePlanPermission("sid"), res: null };
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "Stop",
    }), {
      ctx: { pendingPermissions: [stalePerm] },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.resolved.length, 0);
  });

  it("clears stale ExitPlanMode on PostToolUse(ExitPlanMode) as fallback", async () => {
    const stalePerm = makePlanPermission("sid");
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "PostToolUse",
      tool_name: "ExitPlanMode",
    }), {
      ctx: { pendingPermissions: [stalePerm] },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.calls.resolved.length, 1);
    assert.strictEqual(res.calls.resolved[0].perm, stalePerm);
    assert.strictEqual(res.calls.resolved[0].message, "User answered in terminal");
  });

  it("does not sweep a sibling decision after an exact decision match", async () => {
    const exact = makePlanPermission("sid");
    exact.toolUseId = "tool-exact";
    const sibling = {
      ...makePlanPermission("sid"),
      toolName: "AskUserQuestion",
      interaction: classifyPermissionInteraction({
        agentId: "claude-code",
        toolName: "AskUserQuestion",
      }),
    };
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "PostToolUse",
      tool_name: "ExitPlanMode",
      tool_use_id: "tool-exact",
    }), {
      ctx: { pendingPermissions: [exact, sibling] },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(
      res.calls.resolved.map(({ perm }) => perm),
      [exact]
    );
  });

  it("logs and preserves ambiguous decision sweeps instead of guessing", async () => {
    const first = makePlanPermission("sid");
    const second = makePlanPermission("sid");
    const res = await callStatePost(JSON.stringify({
      state: "working",
      session_id: "sid",
      event: "UserPromptSubmit",
      agent_id: "claude-code",
    }), {
      ctx: { pendingPermissions: [first, second] },
    });

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.calls.resolved, []);
    assert.match(res.calls.logs.join("\n"), /decision sweep ambiguous:.*candidates=2/);
  });
});

describe("issue #1125 AI session title end to end", () => {
  it("keeps the AI transcript title after it scrolls out of the tail window", async () => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-1125-"));
    const file = path.join(dir, "transcript.jsonl");
    const sessionId = "1125-session";
    const resolve = () => ({ stablePid: null, agentPid: null, detectedEditor: null, pidChain: [] });

    fs.writeFileSync(file, `${JSON.stringify({
      type: "ai-title",
      aiTitle: "Generated Title",
      sessionId,
    })}\n`);

    const api = makeMetadataStateRuntime();
    const post = (body) => callStatePost(JSON.stringify(body), {
      ctx: {
        sessions: api.sessions,
        updateSession: (...args) => api.updateSession(...args),
      },
    });
    const canonical = localSessionKey(sessionId);

    try {
      const startRes = await post(buildStateBody(
        "SessionStart",
        { session_id: sessionId, transcript_path: file },
        resolve
      ));
      assert.strictEqual(startRes.statusCode, 200);
      assert.strictEqual(api.sessions.get(canonical).sessionTitle, "Generated Title");

      // Push the ai-title record out of the 256 KB tail window.
      const pad = `${JSON.stringify({ type: "user", message: { content: "x".repeat(400) } })}\n`;
      fs.appendFileSync(file, pad.repeat(700));
      assert.ok(fs.statSync(file).size > 262144);

      const promptBody = buildStateBody("UserPromptSubmit", {
        session_id: sessionId,
        prompt: "Prompt first line",
        transcript_path: file,
      }, resolve);
      assert.strictEqual(promptBody.session_title, "Prompt first line");
      assert.strictEqual(promptBody.session_title_from_prompt, true);

      const promptRes = await post(promptBody);
      assert.strictEqual(promptRes.statusCode, 200);
      assert.strictEqual(api.sessions.get(canonical).sessionTitle, "Generated Title");
    } finally {
      api.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats a metadata-only title as formal even when marked prompt-derived", async () => {
    const api = makeMetadataStateRuntime();
    const rawId = "1125-metadata-session";
    const canonical = localSessionKey(rawId);
    const post = (body) => callStatePost(JSON.stringify(body), {
      ctx: {
        sessions: api.sessions,
        updateSession: (...args) => api.updateSession(...args),
        updateSessionMetadata: (...args) => api.updateSessionMetadata(...args),
      },
    });

    try {
      const seed = await post({
        state: "working",
        session_id: rawId,
        event: "PreToolUse",
        session_title: "Formal Title",
      });
      assert.strictEqual(seed.statusCode, 200);

      const metadata = await post({
        session_id: rawId,
        metadata_only: true,
        session_title: "Metadata Title",
        session_title_from_prompt: true,
      });
      assert.strictEqual(metadata.statusCode, 204);
      assert.strictEqual(api.sessions.get(canonical).sessionTitle, "Metadata Title");
      assert.strictEqual(api.sessions.get(canonical).sessionTitleFromPrompt, false);

      const prompt = await post({
        state: "thinking",
        session_id: rawId,
        event: "UserPromptSubmit",
        session_title: "Prompt line",
        session_title_from_prompt: true,
      });
      assert.strictEqual(prompt.statusCode, 200);
      assert.strictEqual(api.sessions.get(canonical).sessionTitle, "Metadata Title");
    } finally {
      api.cleanup();
    }
  });
});

describe("Codex remote MCP: fallback notice state events", () => {
  const remoteOptions = { remoteProfile: { profileId: "remote-1", displayHost: "workbox" } };

  it("reports a remote Codex event before a state-machine drop", async () => {
    const seen = [];
    const result = await callStatePost(JSON.stringify({
      state: "idle",
      event: "Stop",
      agent_id: "codex",
      hook_source: "codex-official",
      session_id: "codex:remote-stop",
      turn_id: "turn-1",
      stop_hook_active: true,
    }), {
      options: remoteOptions,
      ctx: { onCodexRemoteStateEvent: (payload) => seen.push(payload) },
    });

    assert.equal(result.statusCode, 204);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].sessionId, makeSessionKey({
      profileId: "remote-1",
      rawSessionId: "codex:remote-stop",
    }));
    assert.equal(seen[0].rawSessionId, "codex:remote-stop");
    assert.equal(seen[0].profileId, "remote-1");
    assert.equal(seen[0].event, "Stop");
    assert.equal(seen[0].turnId, "turn-1");
  });

  it("does not report state events from other agents", async () => {
    const seen = [];
    const result = await callStatePost(JSON.stringify({
      state: "working",
      event: "PostToolUse",
      agent_id: "claude-code",
      session_id: "claude-remote-session",
      tool_name: "Bash",
      tool_use_id: "call-1",
      tool_input_fingerprint: "fp-1",
    }), {
      options: remoteOptions,
      ctx: { onCodexRemoteStateEvent: (payload) => seen.push(payload) },
    });

    assert.equal(result.statusCode, 200);
    assert.equal(seen.length, 0);
  });

  it("forwards tool identity and skips metadata-only and local events", async () => {
    const seen = [];
    const ctx = { onCodexRemoteStateEvent: (payload) => seen.push(payload) };
    const body = (extra = {}) => JSON.stringify({
      state: "working",
      event: "PostToolUse",
      agent_id: "codex",
      hook_source: "codex-official",
      session_id: "codex:remote-tool",
      turn_id: "turn-2",
      tool_name: "mcp__playwright__browser_navigate",
      tool_use_id: "call-9",
      tool_input_fingerprint: "fp-9",
      ...extra,
    });

    await callStatePost(body(), { options: remoteOptions, ctx });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].toolName, "mcp__playwright__browser_navigate");
    assert.equal(seen[0].toolUseId, "call-9");
    assert.equal(seen[0].toolInputFingerprint, "fp-9");

    seen.length = 0;
    await callStatePost(body({ metadata_only: true }), { options: remoteOptions, ctx });
    assert.equal(seen.length, 0);

    seen.length = 0;
    await callStatePost(body(), { ctx });
    assert.equal(seen.length, 0);
  });
});


describe("Copilot terminal wait fields", () => {
  const key = "a".repeat(32);
  const fields = { copilot_wait_key: key, copilot_tool_keys: [key, "b".repeat(32)], copilot_event_ts: 1234 };
  const body = { agent_id: "copilot-cli", session_id: "wait", event: "Notification", state: "notification" };

  it("forwards validated fields using the trusted canonical session identity", async () => {
    const result = await callStatePost(JSON.stringify({ ...body, ...fields }), {
      options: { remoteProfile: { profileId: "ssh-box", displayHost: "box" } },
    });
    assert.equal(result.statusCode, 200);
    const [id, , , opts] = result.calls.updateSession[0];
    assert.equal(id, makeSessionKey({ profileId: "ssh-box", rawSessionId: "wait" }));
    assert.equal(opts.copilotWaitKey, key);
    assert.deepEqual(opts.copilotToolKeys, fields.copilot_tool_keys);
    assert.equal(opts.copilotEventTs, 1234);
  });

  it("ignores invalid fields without dropping the state event", async () => {
    for (const invalid of [
      { copilot_wait_key: "unmatched" }, { copilot_wait_key: "A".repeat(32) }, { copilot_wait_key: 42 },
      { copilot_wait_key: "a".repeat(33) }, { copilot_wait_key: "a".repeat(31) },
      { copilot_tool_keys: [key, "bad"] }, { copilot_tool_keys: Array(5).fill(key) },
      { copilot_tool_keys: key }, { copilot_tool_keys: [null] },
      { copilot_event_ts: "1234" }, { copilot_event_ts: 0 }, { copilot_event_ts: -1 },
      { copilot_event_ts: null }, { copilot_event_ts: Infinity },
    ]) {
      const result = await callStatePost(JSON.stringify({ ...body, ...invalid }));
      assert.equal(result.statusCode, 200);
      const opts = result.calls.updateSession[0][3];
      assert.equal("copilotWaitKey" in opts, false);
      assert.equal("copilotToolKeys" in opts, false);
      assert.equal("copilotEventTs" in opts, false);
    }
  });

  it("ignores Copilot fields for other agents and deduplicates tool keys", async () => {
    for (const agent_id of ["claude-code", "kiro-desktop", "codex"]) {
      const result = await callStatePost(JSON.stringify({ ...body, ...fields, agent_id }));
      const opts = result.calls.updateSession[0][3];
      assert.equal("copilotWaitKey" in opts, false);
      assert.equal("copilotToolKeys" in opts, false);
      assert.equal("copilotEventTs" in opts, false);
    }
    const result = await callStatePost(JSON.stringify({ ...body, copilot_tool_keys: [key, key] }));
    assert.deepEqual(result.calls.updateSession[0][3].copilotToolKeys, [key]);
  });
});


describe("DeepSeek balance ingress", () => {
  it("ignores balance forged by local hooks, WSL or SSH while preserving ordinary quota", async () => {
    for (const host of [undefined, "wsl:Ubuntu", "remote-machine"]) {
      const res = await callStatePost(JSON.stringify({
        state: "idle", metadata_only: true, session_id: "balance-forgery", agent_id: "codex", host,
        codex_quota: { codexWeekly: { usedPercent: 10 } },
        deepseek_quota: { deepseekBalance: { usedPercent: 0, amount: 999, baseline: 999, currency: "USD" } },
        deepseekQuota: { deepseekBalance: { usedPercent: 0, amount: 999, baseline: 999, currency: "USD" } },
      }));
      assert.strictEqual(res.calls.updateAccountQuota.length, 1);
      const quota = res.calls.updateAccountQuota[0][1];
      assert.strictEqual(quota.deepseekQuota, undefined);
      assert.strictEqual(quota.codexQuota.codexWeekly.usedPercent, 10);
    }
  });
});

describe("PR #1386 follow-up: CodeBuddy client ingress", () => {
  it("ignores CodeBuddy startup notifications that cannot identify a conversation", async () => {
    for (const session_id of [undefined, null, "", "  ", "default", "DEFAULT", "codebuddy:default", "CodeBuddy:DEFAULT", "codebuddy:", "bad\nID", "x".repeat(513), 42]) {
      const result = await callStatePost(JSON.stringify({
        state: "notification", event: "Notification", agent_id: "codebuddy", session_id,
        cwd: "/remote/project", host: "CVM", codebuddy_client: "CLI",
      }));
      assert.equal(result.statusCode, 200);
      assert.deepEqual(result.calls.updateSession, []);
      assert.deepEqual(result.calls.setState, []);
    }
  });

  it("forwards codebuddy_client and drops the retired app fields", async () => {
    const result = await callStatePost(JSON.stringify({
      state: "working",
      event: "UserPromptSubmit",
      agent_id: "codebuddy",
      session_id: "codebuddy-client-forward",
      codebuddy_client: "CodeBuddyIDE",
      codebuddy_url_scheme: "codebuddycn",
      codebuddy_app_bundle: "/Applications/CodeBuddy CN.app",
    }));
    const opts = result.calls.updateSession[0][3];
    assert.equal(opts.codebuddyClient, "CodeBuddyIDE");
    assert.equal(Object.hasOwn(opts, "codebuddyUrlScheme"), false);
    assert.equal(Object.hasOwn(opts, "codebuddyAppBundle"), false);
  });

  it("forwards codebuddy_client for host and WSL rows too", async () => {
    for (const source of [
      { host: "remote-machine" },
      { wsl_distro: "Ubuntu" },
      { host: "wsl:Ubuntu", wsl_distro: "Ubuntu" },
    ]) {
      const result = await callStatePost(JSON.stringify({
        state: "working",
        event: "UserPromptSubmit",
        agent_id: "codebuddy",
        session_id: "codebuddy-client-source",
        codebuddy_client: "CodeBuddyIDE",
        ...source,
      }));
      assert.equal(result.calls.updateSession[0][3].codebuddyClient, "CodeBuddyIDE");
    }
  });

  it("does not accept codebuddy_client from another agent", async () => {
    const result = await callStatePost(JSON.stringify({
      state: "idle",
      event: "Stop",
      agent_id: "codex",
      session_id: "codex-not-codebuddy",
      codebuddy_client: "CodeBuddyIDE",
    }));
    assert.equal(result.calls.updateSession[0][3].codebuddyClient, undefined);
  });
});
