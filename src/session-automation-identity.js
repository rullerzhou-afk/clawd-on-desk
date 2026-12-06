"use strict";

const {
  CODEX_PLACEHOLDER_SESSION_IDS,
  isCodexCliOriginator,
} = require("../hooks/codex-originator");
const path = require("node:path");
const { SESSION_RE } = require("../hooks/codebuddy-native-wire");

// Session automation is a security-sensitive opt-in. This table is deliberately
// small and static: it records only adapter identity facts that have been
// audited for this feature. It is not a runtime capability registry.
const ADAPTER_POLICY = Object.freeze({
  "claude-code": Object.freeze({
    eligible: false,
    reason: "identity-verification-required",
    placeholders: Object.freeze(["default"]),
  }),
  codebuddy: Object.freeze({
    eligible: true,
    reason: "codebuddy-local-identity-required",
    placeholders: Object.freeze(["default"]),
  }),
  "qwen-code": Object.freeze({
    eligible: false,
    reason: "identity-verification-required",
    placeholders: Object.freeze(["default", "qwen-code:", "qwen-code:default"]),
  }),
  // ZCode permissions are manual-only until both its tool surface and its
  // session-lifecycle identity facts have been audited for automation.
  zcode: Object.freeze({
    eligible: false,
    reason: "automation-not-audited",
    placeholders: Object.freeze(["default", "zcode:", "zcode:default"]),
  }),
  "copilot-cli": Object.freeze({
    eligible: false,
    reason: "session-lifecycle-not-authoritative",
    placeholders: Object.freeze(["default", "copilot-cli:", "copilot-cli:default"]),
  }),
  opencode: Object.freeze({
    eligible: false,
    reason: "permission-session-association-not-authoritative",
    placeholders: Object.freeze(["default", "opencode:", "opencode:default"]),
  }),
  mimocode: Object.freeze({
    eligible: false,
    reason: "permission-session-association-not-authoritative",
    placeholders: Object.freeze(["default", "mimocode:", "mimocode:default"]),
  }),
  codex: Object.freeze({
    // Conditional, not blanket eligibility. Only the local, process-bound TUI
    // identity audited below may pass. Codex Desktop/app-server, remote and
    // unknown identities remain fail-closed.
    eligible: true,
    reason: "codex-local-cli-identity-required",
    placeholders: CODEX_PLACEHOLDER_SESSION_IDS,
  }),
  hermes: Object.freeze({
    eligible: false,
    reason: "session-lifecycle-not-authoritative",
    placeholders: Object.freeze(["default", "hermes:", "hermes:default"]),
  }),
  "deepseek-harness": Object.freeze({
    // ApprovalRequest intentionally exposes no arguments, so the DSH adapter's
    // tool-input fingerprint is the same empty-object hash for every request.
    // Do not make this eligible until an audited identity adds a public,
    // per-call discriminator; otherwise unrelated tools could share a grant.
    eligible: false,
    reason: "automation-not-audited",
    placeholders: Object.freeze([
      "default",
      "deepseek-harness:",
      "deepseek-harness:default",
    ]),
  }),
  "kimi-cli": Object.freeze({
    eligible: false,
    reason: "no-blocking-permission-decision",
    placeholders: Object.freeze(["default", "kimi-cli:", "kimi-cli:default"]),
  }),
});

const VALID_CHANNELS = new Set(["state", "permission"]);
const CODEX_SESSION_ID_PATTERN =
  /^codex:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function result(eligible, reason) {
  return Object.freeze({ eligible: eligible === true, reason });
}

function normalizeString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function matchesCodebuddySessionIdentity(session, assessment) {
  return !!(session && session.agentId === "codebuddy" && !session.host && !session.wslDistro
    && !session.headless && (session.profileId || "local") === "local"
    && session.sessionAutomationIdentity?.eligible === true
    && assessment && assessment.eligible === true && assessment.agentPid > 0
    && session.agentPid === assessment.agentPid && session.codebuddyClient === assessment.codebuddyClient
    && session.transcriptPath === assessment.transcriptPath);
}

function assessCodebuddyStateUpdateIdentity({ assessment, data, session, event, profileId,
  agentPid, sourcePid, replaceProcessMetadata, processChainMode, authoritativeProcessAccepted,
  host, wslDistro, headless, isProcessAlive } = {}) {
  if (!["PreToolUse", "PostToolUse", "PostToolUseFailure", "Stop", "Notification", "PreCompact"].includes(event)) return assessment;
  const pidFields = ["agent_pid", "claude_pid", "cursor_pid"].filter(key => Object.hasOwn(data, key));
  if (pidFields.some(key => !Number.isSafeInteger(data[key]) || data[key] <= 0)
    || (Object.hasOwn(data, "source_pid") && (!Number.isSafeInteger(data.source_pid) || data.source_pid <= 0))) {
    return result(false, "invalid-codebuddy-process-identity");
  }
  // Presence is checked on the original route-owned wire object. Normalized
  // null/empty fields must never be confused with genuinely omitted metadata.
  const clientMissing = !Object.hasOwn(data, "codebuddy_client");
  const transcriptMissing = !Object.hasOwn(data, "transcript_path");
  const pidMissing = pidFields.length === 0;
  if ((clientMissing || transcriptMissing || pidMissing)
    && (data.headless || data.host || data.wsl_distro || data.wsl_sourced === true)) {
    return result(false, "nonlocal-codebuddy-identity");
  }
  if ((!clientMissing && !["CLI", "CodeBuddyIDE"].includes(data.codebuddy_client))
    || (!transcriptMissing && (typeof data.transcript_path !== "string" || !path.isAbsolute(data.transcript_path)
      || path.basename(data.transcript_path) !== data.session_id + ".jsonl"
      || /[\u0000-\u001f\u007f]/.test(data.transcript_path)))) return result(false, "invalid-codebuddy-state-metadata");
  if (!clientMissing && !transcriptMissing && !pidMissing) return assessment;
  if (processChainMode === "b1a-authoritative" && authoritativeProcessAccepted !== true) return assessment;
  if (assessment?.eligible !== true && !["unknown-codebuddy-client", "missing-codebuddy-transcript-identity",
    "missing-codebuddy-process-lifecycle"].includes(assessment?.reason)) return assessment;
  if (data.agent_id !== "codebuddy" || data.hook_source !== "codebuddy-hook"
    || data.subagent_id || data.subagent_type || data.subagentId || data.subagentType
    || !session || data.session_id !== session.rawSessionId
    || profileId !== "local" || host || wslDistro || headless
    || !matchesCodebuddySessionIdentity(session, session.sessionAutomationIdentity)) return assessment;
  const currentAgentPid = replaceProcessMetadata || !pidMissing ? agentPid : session.agentPid;
  const currentSourcePid = replaceProcessMetadata || Object.hasOwn(data, "source_pid") ? sourcePid : session.sourcePid;
  if (currentAgentPid !== session.agentPid || currentSourcePid !== session.sourcePid) return assessment;
  try {
    if (typeof isProcessAlive !== "function" || !isProcessAlive(currentAgentPid)
      || (currentSourcePid && !isProcessAlive(currentSourcePid))) return result(false, "codebuddy-process-exit");
  } catch { return result(false, "codebuddy-process-exit"); }
  return assessSessionAutomationIdentity({ agentId: "codebuddy", channel: "state", event,
    rawSessionId: data.session_id, profileId, hookSource: data.hook_source, agentPid: currentAgentPid,
    codebuddyClient: clientMissing ? session.codebuddyClient : data.codebuddy_client,
    transcriptPath: transcriptMissing ? session.transcriptPath : data.transcript_path, host, wslDistro, headless });
}

function assessCodebuddyIdentity({ channel, rawSessionId, profileId, hookSource, agentPid,
  codebuddyClient, transcriptPath, host, wslDistro, headless, session }) {
  if (profileId !== "local" || host || wslDistro || headless) return result(false, "nonlocal-codebuddy-identity");
  if (!SESSION_RE.test(rawSessionId)) return result(false, "non-authoritative-codebuddy-session-id");
  if (!["codebuddy-hook", "codebuddy-http"].includes(hookSource)
    || (channel === "state" && hookSource !== "codebuddy-hook")) return result(false, "untrusted-codebuddy-hook-source");
  if (channel === "permission") {
    if (!session || session.rawSessionId !== rawSessionId
      || !matchesCodebuddySessionIdentity(session, session.sessionAutomationIdentity)
      || codebuddyClient !== session.codebuddyClient || transcriptPath !== session.transcriptPath) {
      return result(false, "codebuddy-permission-session-mismatch");
    }
    agentPid = session.agentPid;
  }
  if (!["CLI", "CodeBuddyIDE"].includes(codebuddyClient)) return result(false, "unknown-codebuddy-client");
  if (typeof transcriptPath !== "string" || !path.isAbsolute(transcriptPath)
    || path.basename(transcriptPath) !== rawSessionId + ".jsonl") return result(false, "missing-codebuddy-transcript-identity");
  if (!Number.isSafeInteger(agentPid) || agentPid <= 0) return result(false, "missing-codebuddy-process-lifecycle");
  return Object.freeze({ eligible: true, reason: "eligible", agentPid, codebuddyClient, transcriptPath });
}

function assessCodexIdentity({
  rawSessionId,
  profileId,
  hookSource,
  codexOriginator,
  codexSource,
  agentPid,
}) {
  // Remote Codex hooks do not currently provide a locally probeable process
  // lifecycle, and the official SessionEnd does not make remote session end
  // evidence authoritative for automation. Keep them ineligible until the
  // remote runtime supplies equally authoritative end evidence.
  if (profileId !== "local") {
    return result(false, "remote-session-lifecycle-not-authoritative");
  }
  if (normalizeString(hookSource) !== "codex-official") {
    return result(false, "untrusted-codex-hook-source");
  }
  if (!CODEX_SESSION_ID_PATTERN.test(normalizeString(rawSessionId))) {
    return result(false, "non-authoritative-codex-session-id");
  }
  if (normalizeString(codexSource).toLowerCase() !== "cli") {
    return result(false, "unsupported-codex-session-source");
  }
  const originator = normalizeString(codexOriginator).toLowerCase();
  if (!isCodexCliOriginator(originator)) {
    return result(false, "unsupported-codex-originator");
  }
  if (!Number.isFinite(agentPid) || agentPid <= 0) {
    return result(false, "missing-codex-process-lifecycle");
  }
  return result(true, "eligible");
}

function assessSessionAutomationIdentity({
  agentId,
  channel,
  event,
  rawSessionId,
  profileId = "local",
  hookSource,
  codexOriginator,
  codexSource,
  agentPid,
  codebuddyClient,
  transcriptPath,
  host,
  wslDistro,
  headless,
  session,
} = {}) {
  // `event` is intentionally accepted as part of the stable API. Adapter
  // policies may later need to distinguish state/end evidence, but callers
  // cannot use a sender-provided eligibility bit to bypass this function.
  void event;

  if (!VALID_CHANNELS.has(channel)) {
    return result(false, "unsupported-channel");
  }

  const trustedAgentId = typeof agentId === "string" ? agentId.trim() : "";
  const policy = ADAPTER_POLICY[trustedAgentId];
  if (!policy) {
    return result(false, "unsupported-adapter");
  }

  const raw = typeof rawSessionId === "string" ? rawSessionId.trim() : "";
  if (!raw) {
    return result(false, "missing-session-id");
  }

  const normalized = raw.toLowerCase();
  if (policy.placeholders.some((placeholder) => normalized === placeholder)) {
    return result(false, "placeholder-session-id");
  }
  if (normalized === `${trustedAgentId.toLowerCase()}:default`) {
    return result(false, "placeholder-session-id");
  }
  if (normalized === `${trustedAgentId.toLowerCase()}:`) {
    return result(false, "prefix-only-session-id");
  }

  if (!policy.eligible) {
    return result(false, policy.reason);
  }

  if (trustedAgentId === "codex") {
    return assessCodexIdentity({
      rawSessionId: raw,
      profileId,
      hookSource,
      codexOriginator,
      codexSource,
      agentPid,
    });
  }

  if (trustedAgentId === "codebuddy") {
    return assessCodebuddyIdentity({ channel, rawSessionId: raw, profileId, hookSource,
      agentPid, codebuddyClient, transcriptPath, host, wslDistro, headless, session });
  }

  return result(true, "eligible");
}

module.exports = {
  ADAPTER_POLICY,
  assessSessionAutomationIdentity,
  assessCodebuddyStateUpdateIdentity,
  matchesCodebuddySessionIdentity,
};
