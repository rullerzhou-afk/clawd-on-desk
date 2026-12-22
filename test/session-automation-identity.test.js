"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const {
  ADAPTER_POLICY,
  assessSessionAutomationIdentity,
  assessCodebuddyStateUpdateIdentity,
} = require("../src/session-automation-identity");
const {
  CODEX_PLACEHOLDER_SESSION_IDS,
} = require("../hooks/codex-originator");

function assess(agentId, rawSessionId, overrides = {}) {
  return assessSessionAutomationIdentity({
    agentId,
    channel: "permission",
    event: "PermissionRequest",
    rawSessionId,
    ...overrides,
  });
}

const CODEX_SESSION_ID = "codex:019f9c87-23a9-7d03-a7ac-c11e3270c3b8";
const CODEX_LOCAL_CLI = Object.freeze({
  profileId: "local",
  hookSource: "codex-official",
  codexOriginator: "codex-tui",
  codexSource: "cli",
  agentPid: 1234,
});

describe("CodeBuddy partial state identity", () => {
  const raw = "019f9c87-23a9-7d03-a7ac-c11e3270c3b8";
  const transcript = require("node:path").join(require("node:os").tmpdir(), raw + ".jsonl");
  const verified = assessSessionAutomationIdentity({ agentId: "codebuddy", channel: "state", rawSessionId: raw,
    profileId: "local", hookSource: "codebuddy-hook", agentPid: 123, codebuddyClient: "CodeBuddyIDE", transcriptPath: transcript });
  const session = { agentId: "codebuddy", profileId: "local", rawSessionId: raw, sourcePid: 456, agentPid: 123,
    codebuddyClient: "CodeBuddyIDE", transcriptPath: transcript, sessionAutomationIdentity: verified };
  const assessment = Object.freeze({ eligible: false, reason: "unknown-codebuddy-client" });
  const options = { assessment, data: { agent_id: "codebuddy", hook_source: "codebuddy-hook", session_id: raw },
    session, event: "PreToolUse", profileId: "local", agentPid: null, sourcePid: null, isProcessAlive: () => true };

  it("merges only the same verified ordinary session and honors successful authoritative metadata", () => {
    assert.deepStrictEqual(assessCodebuddyStateUpdateIdentity(options), verified);
    assert.deepStrictEqual(assessCodebuddyStateUpdateIdentity({ ...options, replaceProcessMetadata: true,
      agentPid: 123, sourcePid: 456 }), verified);
    assert.deepStrictEqual(assessCodebuddyStateUpdateIdentity({ ...options, processChainMode: "b1a-authoritative",
      authoritativeProcessAccepted: true, replaceProcessMetadata: true, agentPid: 123, sourcePid: 456 }), verified);
    for (const patch of [{ replaceProcessMetadata: true }, { replaceProcessMetadata: true, agentPid: 123 },
      { processChainMode: "b1a-authoritative", authoritativeProcessAccepted: false },
      { replaceProcessMetadata: true, agentPid: 789, sourcePid: 456 }, { session: null },
      { session: { ...session, sessionAutomationIdentity: { eligible: false } } },
      { session: { ...session, agentPid: 789 } }, { event: "SessionStart" }, { event: "PermissionRequest" },
      { event: "UserPromptSubmit" }, { event: "SessionEnd" }, { profileId: "ssh:fixture" },
      { host: "remote" }, { wslDistro: "Ubuntu" }, { headless: true }]) {
      assert.equal(assessCodebuddyStateUpdateIdentity({ ...options, ...patch }).eligible, false, JSON.stringify(patch));
    }
    assert.equal(assessCodebuddyStateUpdateIdentity({ ...options, isProcessAlive: () => false }).eligible, false);
    for (const raw of [{ headless: "false" }, { host: 17 }, { wsl_distro: 17 }, { wsl_sourced: true }]) {
      assert.equal(assessCodebuddyStateUpdateIdentity({ ...options, assessment: verified,
        processChainMode: "b1a-authoritative", authoritativeProcessAccepted: true, replaceProcessMetadata: true,
        agentPid: 123, sourcePid: 456, data: { ...options.data, ...raw } }).eligible, false);
    }
    for (const reason of ["nonlocal-codebuddy-identity", "untrusted-codebuddy-hook-source", "invalid-route-assessment",
      "non-authoritative-codebuddy-session-id"]) {
      const failed = { eligible: false, reason };
      assert.equal(assessCodebuddyStateUpdateIdentity({ ...options, assessment: failed }), failed);
    }
  });

  it("wire presence and explicit adapter identity cannot be overridden by sender flags", () => {
    for (const patch of [{ agent_id: undefined }, { agent_id: "claude-code" }, { hook_source: "unknown" },
      { session_id: "029f9c87-23a9-7d03-a7ac-c11e3270c3b8" }, { subagent_id: "child" }, { wsl_sourced: true },
      { codebuddy_client: null }, { codebuddy_client: "" }, { transcript_path: null }, { agent_pid: null },
      { source_pid: 0 }, { agent_pid: 123, cursor_pid: "123" }]) {
      const data = { ...options.data, ...patch, codebuddy_field_presence: { codebuddy_client: false },
        sessionAutomationIdentity: verified };
      assert.equal(assessCodebuddyStateUpdateIdentity({ ...options, data }).eligible, false, JSON.stringify(patch));
    }
    assert.equal(assessCodebuddyStateUpdateIdentity({ ...options, data: { ...options.data,
      codebuddy_client: "CLI", transcript_path: transcript, agent_pid: 123 }, assessment: verified }), verified,
      "complete state packets keep their original assessment; no partial merge grants fresh authority");
  });
});

describe("session automation identity", () => {
  it("shares the audited Codex placeholder identity contract", () => {
    assert.strictEqual(ADAPTER_POLICY.codex.placeholders, CODEX_PLACEHOLDER_SESSION_IDS);
  });

  it("fails closed for missing and blank raw session ids", () => {
    for (const rawSessionId of [undefined, null, "", "   "]) {
      assert.deepStrictEqual(
        assess("claude-code", rawSessionId),
        { eligible: false, reason: "missing-session-id" }
      );
    }
  });

  it("rejects every adapter default, prefix-only, and prefix-default before canonicalization", () => {
    for (const [agentId, policy] of Object.entries(ADAPTER_POLICY)) {
      const placeholders = new Set([
        ...policy.placeholders,
        "default",
        `${agentId}:`,
        `${agentId}:default`,
      ]);
      for (const rawSessionId of placeholders) {
        assert.deepStrictEqual(
          assess(agentId, rawSessionId),
          {
            eligible: false,
            reason: rawSessionId === `${agentId}:`
              && !policy.placeholders.includes(rawSessionId)
              ? "prefix-only-session-id"
              : "placeholder-session-id",
          },
          `${agentId}:${rawSessionId}`
        );
      }
    }
  });

  it("keeps all adapters closed except conditional Codex and CodeBuddy identities", () => {
    for (const [agentId, policy] of Object.entries(ADAPTER_POLICY)) {
      const assessed = assess(agentId, `${agentId}:stable-looking-id`);
      assert.strictEqual(policy.eligible, ["codex", "codebuddy"].includes(agentId), agentId);
      assert.strictEqual(assessed.eligible, false, agentId);
      if (!["codex", "codebuddy"].includes(agentId)) {
        assert.strictEqual(assessed.reason, policy.reason, agentId);
      }
    }
  });

  it("allows only audited local process-bound Codex TUI identities", () => {
    for (const codexOriginator of ["codex-tui", "codex_cli_rs", " CODEX-TUI "]) {
      assert.deepStrictEqual(
        assess("codex", CODEX_SESSION_ID, {
          ...CODEX_LOCAL_CLI,
          codexOriginator,
        }),
        { eligible: true, reason: "eligible" }
      );
    }
  });

  it("keeps Codex Desktop, remote and incomplete lifecycle identities fail-closed", () => {
    const cases = [
      [{ profileId: "ssh-profile" }, "remote-session-lifecycle-not-authoritative"],
      [{ hookSource: "manual" }, "untrusted-codex-hook-source"],
      [{ rawSessionId: "codex:stable-looking" }, "non-authoritative-codex-session-id"],
      [{ codexSource: "vscode" }, "unsupported-codex-session-source"],
      [{ codexOriginator: "codex_work_desktop" }, "unsupported-codex-originator"],
      [{ codexOriginator: "Codex Desktop" }, "unsupported-codex-originator"],
      [{ agentPid: null }, "missing-codex-process-lifecycle"],
    ];
    for (const [overrides, reason] of cases) {
      const rawSessionId = overrides.rawSessionId || CODEX_SESSION_ID;
      assert.deepStrictEqual(
        assess("codex", rawSessionId, {
          ...CODEX_LOCAL_CLI,
          ...overrides,
        }),
        { eligible: false, reason }
      );
    }
  });

  it("keeps opencode and MiMo independently closed for non-authoritative permission association", () => {
    for (const agentId of ["opencode", "mimocode"]) {
      assert.deepStrictEqual(
        assess(agentId, `${agentId}:ses-real-looking`),
        {
          eligible: false,
          reason: "permission-session-association-not-authoritative",
        }
      );
    }
  });

  it("ignores sender self-reported eligibility and rejects unsupported adapters/channels", () => {
    assert.deepStrictEqual(
      assess("claude-code", "real-id", {
        sessionAutomationEligible: true,
      }),
      { eligible: false, reason: "identity-verification-required" }
    );
    assert.deepStrictEqual(
      assess("custom-example", "real-id"),
      { eligible: false, reason: "unsupported-adapter" }
    );
    assert.deepStrictEqual(
      assess("claude-code", "real-id", { channel: "renderer" }),
      { eligible: false, reason: "unsupported-channel" }
    );
  });
});
