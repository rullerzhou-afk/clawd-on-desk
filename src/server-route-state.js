"use strict";
const { readCodexClientEphemeral } = require("./codex-session-persistence");
const { normalizeCodebuddyGenerationId, isStaleCodebuddyTerminalEvent,
  isDuplicateCodebuddyIdeStart } = require("./codebuddy-native-lifecycle");
const { HEADER: CODEBUDDY_HANDOFF_HEADER, buildNativeHandoffResponse } = require("../hooks/codebuddy-native-handoff");
const { matchesNativeSession } = require("./server-route-codebuddy");

const path = require("path");
const { resolveSessionIdentity } = require("./session-key");
const { codexProfileIdentity, resolveExtraCodexHookProfile } = require("./codex-profiles");
const { normalizeOpencodeAttachUrl } = require("./opencode-attach-target");
const {
  assessSessionAutomationIdentity,
  assessCodebuddyStateUpdateIdentity,
} = require("./session-automation-identity");
const {
  CLAWD_SERVER_HEADER,
  CLAWD_SERVER_ID,
  CLAWD_CODEBUDDY_ELIGIBLE_HEADER,
  CLAWD_HOOK_PID_HEADER,
  CLAWD_LEGACY_PROCESS_CACHE_HEADER,
  CLAWD_PROCESS_INSTANCE_HEADER,
} = require("../hooks/server-config");
const { isCodexDesktopOriginator } = require("../hooks/codex-originator");
const {
  isCodexInternalThread,
} = require("../hooks/codex-internal-worker");
const {
  assessWindowsProcessChainRequest,
  buildShadowComparison,
  processMetadataForState,
} = require("./server-windows-process-metadata");
const { isWslSourced, stripRemoteProcessMetadata } = require("./remote-process-metadata");
const { resolveDshCarrier } = require("./dsh-carrier");
const {
  CLAUDE_WRAP_UP_TOOL_NAME,
  normalizeClaudeTurnAsk,
  decideClaudeTurnAskAction,
} = require("./claude-turn-ask");
const {
  normalizeHookToolUseId,
  bindClaudeDecisionToolUseId,
  findPendingPermissionForStateEvent,
} = require("./server-permission-utils");
const {
  INTERACTION_INTENT,
  classifyPermissionInteraction,
  isDecisionInteraction,
} = require("./permission-automation-policy");
const {
  MAX_SUBAGENT_ID_LENGTH,
  MAX_SUBAGENT_TYPE_LENGTH,
  normalizeSubagentMetadata,
  resolveHookAgentId,
} = require("./server-agent-id");
const { resolveCodexOfficialHookState } = require("./server-codex-official-turns");
const { normalizeClaudePhaseId, normalizeClaudeBatchToolUseIds } = require("../hooks/claude-tool-batch");
const { normalizeTranscriptPath } = require("./transcript-path");
const { normalizeClaudeConfigDir } = require("../hooks/claude-config-dirs");

// CLAUDE_CONFIG_DIR as the Claude hook saw it. Remote and WSL hosts report
// their own paths, so accept either path flavour; it is only used as a label.
function normalizeReportedClaudeConfigDir(value) {
  return normalizeClaudeConfigDir(value, { platform: "linux" })
    || normalizeClaudeConfigDir(value, { platform: "win32" });
}

// Mirrors hooks/clawd-hook.js normalizeClaudeEntrypoint: both ends accept only
// a short opaque token, so a malformed value is dropped instead of stored.
// Keep the allowlist and length in sync with the hook side.
const CLAUDE_ENTRYPOINT_MAX_LENGTH = 64;
const CLAUDE_ENTRYPOINT_RE = /^[A-Za-z0-9._-]+$/;

function normalizeClaudeEntrypoint(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > CLAUDE_ENTRYPOINT_MAX_LENGTH || !CLAUDE_ENTRYPOINT_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

const { normalizeQuotaGroup } = require("../hooks/quota-bucket");
const { ANTIGRAVITY_QUOTA_FIELDS } = require("../hooks/antigravity-context-usage");
const { CLAUDE_QUOTA_FIELDS } = require("../hooks/claude-rate-limits");
const { CODEX_QUOTA_FIELDS } = require("../hooks/codex-rate-limits");
const { extractPermissionToolInput } = require("../hooks/kimi-hook");
const { normalizeCodexUserInputWire } = require("../hooks/codex-user-input");
const { isCodexPlanTool, normalizePlanProgress } = require("../hooks/codex-plan-progress");
const { sanitizeShadowRecord } = require("./windows-process-chain-shadow-log");

const NATIVE_TERMINAL_ANSWER_OPTIONS = Object.freeze({
  disposition: Object.freeze({ reason: "handed_to_terminal", decided: true }),
});
const SESSION_ENDED_OPTIONS = Object.freeze({
  disposition: Object.freeze({ reason: "agent_gone", decided: false }),
});

// /state POST body size cap. Raised 1024 → 4096 → 16384: a CJK
// assistant_last_output (3 UTF-8 bytes/char) on a Stop completion blew past
// 4096, and the server's headerless 413 made the hook read posted=false, so the
// happy animation was silently dropped for Chinese/Japanese/Korean users. Hooks
// clamp that field by CHARACTER count while this caps by BYTE count — hooks now
// also byte-fit the body before POST (hooks/state-payload-size.js); this cap is
// the matching receive-side headroom. Still a local-only 127.0.0.1 endpoint —
// not an Internet DoS concern.
const MAX_STATE_BODY_BYTES = 16 * 1024;
const ASSISTANT_LAST_OUTPUT_MAX = 2400;
const RECAP_PERMISSION_BOUNDARY_AGENT_IDS = new Set([
  "qoder",
  "qoderwork",
  "qwenwork",
]);
// Transport recognition and metadata acceptance are distinct wire facts.
// A recognized 204 may still mean "unknown session" or another designed
// metadata drop; only this header allows a metadata sender to advance its
// application-level dedup baseline.
const CLAWD_METADATA_ACCEPTED_HEADER = "X-Clawd-Metadata-Accepted";
const MAX_PERMISSION_LIFECYCLE_SESSION_ID_LENGTH = 512;

function hasExplicitPermissionLifecycleSessionIdentity(rawSessionId, agentId) {
  if (typeof rawSessionId !== "string") return false;
  const normalized = rawSessionId.trim();
  if (!normalized || normalized.length > MAX_PERMISSION_LIFECYCLE_SESSION_ID_LENGTH) return false;
  if (/[\u0000-\u001f\u007f]/u.test(normalized)) return false;
  const lowered = normalized.toLowerCase();
  if (lowered === "default") return false;
  const normalizedAgentId = typeof agentId === "string" ? agentId.trim().toLowerCase() : "";
  if (normalizedAgentId && (lowered === `${normalizedAgentId}:default` || lowered === `${normalizedAgentId}:`)) {
    return false;
  }
  return true;
}

function normalizeHwndString(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!/^[1-9]\d{0,18}$/.test(text)) return null;
  try {
    return BigInt(text) <= 9223372036854775807n ? text : null;
  } catch {
    return null;
  }
}

function normalizeTmuxSocket(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > 4096 || /[\0\r\n]/.test(text)) return null;
  if (text.startsWith("/")) return text;
  return text !== "default" && /^[\w.-]{1,64}$/.test(text) ? text : null;
}

function normalizeTmuxClient(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > 256 || text.startsWith("-")) return null;
  return /^[\w./:-]+$/.test(text) ? text : null;
}

function normalizeOrcaPaneKey(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > 256) return null;
  return /^[\w-]+:[\w-]+$/.test(text) ? text : null;
}

// herdr pane ids look like "w5:p4" (#1139); same shape check as the Orca key.
const normalizeHerdrPaneId = normalizeOrcaPaneKey;

// Absolute socket path only: it is handed to the herdr CLI as HERDR_SOCKET_PATH.
function normalizeHerdrSocket(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > 4096 || !text.startsWith("/")) return null;
  return /[\0\r\n]/.test(text) ? null : text;
}

// cmux 2.0 terminal ids look like "term_<32 lowercase hex>" (#1506).
function normalizeCmuxTerminalId(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return /^term_[0-9a-f]{32}$/.test(text) ? text : null;
}

// Absolute socket path only, same rules as the herdr socket: it is handed to
// the cmux CLI as CMUX_TUI_SOCKET.
const normalizeCmuxSocket = normalizeHerdrSocket;

function normalizeAssistantLastOutput(value) {
  if (typeof value !== "string") return null;
  const text = value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
  if (!text) return null;
  return text.length > ASSISTANT_LAST_OUTPUT_MAX
    ? text.slice(0, ASSISTANT_LAST_OUTPUT_MAX)
    : text;
}

function normalizeContextUsage(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const used = Number(value.used);
  if (!Number.isFinite(used) || used < 0) return null;

  const out = { used };
  const limit = Number(value.limit);
  if (Number.isFinite(limit) && limit > 0) out.limit = limit;

  const percent = Number(value.percent);
  if (Number.isFinite(percent)) {
    out.percent = Math.max(0, Math.min(100, Math.round(percent)));
  } else if (out.limit) {
    out.percent = Math.max(0, Math.min(100, Math.round((used / out.limit) * 100)));
  }

  if (value.source === "claude" || value.source === "codex" || value.source === "antigravity" || value.source === "opencode" || value.source === "workbuddy") out.source = value.source;
  return out;
}

// Context-usage provenance for metadata_only POSTs (statusline / plugin
// quota path). Only sources whose posts are a live telemetry stream get an
// origin; everything else reports plain usage without provenance.
const OPENCODE_FAMILY_AGENT_IDS = new Set(["opencode", "mimocode"]);

function resolveMetadataContextUsageOrigin(agentId, contextUsage) {
  if (!contextUsage || typeof contextUsage !== "object") return null;
  if (agentId === "claude-code" && contextUsage.source === "claude") return "claude-statusline";
  if (OPENCODE_FAMILY_AGENT_IDS.has(agentId) && contextUsage.source === "opencode") return "opencode-statusline";
  return null;
}

// Context-usage provenance for real lifecycle state POSTs. Claude keeps the
// transcript origin (the state event itself is the delivery path); the
// opencode family plugin reports the same summary on its own channel, so the
// state-event usage carries the statusline origin like the metadata branch.
function resolveStateContextUsageOrigin(agentId, contextUsage) {
  if (!contextUsage || typeof contextUsage !== "object") return null;
  if (agentId === "claude-code" && contextUsage.source === "claude") return "claude-transcript";
  if (OPENCODE_FAMILY_AGENT_IDS.has(agentId) && contextUsage.source === "opencode") return "opencode-statusline";
  return null;
}

// Account-wide rate-limit quota. Re-validated here rather than trusted from
// the hook, matching normalizeContextUsage. Two independent sources - see
// hooks/antigravity-context-usage.js and hooks/claude-rate-limits.js.
function normalizeAntigravityQuota(value) {
  return normalizeQuotaGroup(value, ANTIGRAVITY_QUOTA_FIELDS);
}

function normalizeClaudeQuota(value) {
  return normalizeQuotaGroup(value, CLAUDE_QUOTA_FIELDS);
}

function normalizeCodexQuota(value) {
  return normalizeQuotaGroup(value, CODEX_QUOTA_FIELDS);
}

function sendStateHealthResponse(res, options) {
  const body = JSON.stringify({ ok: true, app: CLAWD_SERVER_ID, port: options.getHookServerPort() });
  res.writeHead(200, {
    "Content-Type": "application/json",
    [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID,
  });
  res.end(body);
}

function handleStatePost(req, res, options) {
  const {
    ctx,
    createRequestHookRecorder,
    shouldDropForDnd,
    codexOfficialTurns,
    boundClaudeToolUseIds = new Set(),
    dshStateSequenceFence = null,
    grokTurnFence = null,
    pathApi = path,
    // #627 residual: injectable so unit tests never load the real koffi FFI.
    // Defaults to the real host OS check / a probe that never samples.
    isWinHost = process.platform === "win32",
    captureForegroundWindowsTerminal = () => null,
    remoteProfile = null,
    isClaudeStatuslineMetadataAllowed = () => true,
    windowsProcessChainRuntime = null,
    resolveWindowsProcessMetadata = null,
    recordWindowsProcessChainShadow = null,
  } = options;
  let body = "";
  let bodySize = 0;
  let tooLarge = false;
  req.on("data", (chunk) => {
    if (tooLarge) return;
    bodySize += chunk.length;
    if (bodySize > MAX_STATE_BODY_BYTES) { tooLarge = true; return; }
    body += chunk;
  });
  req.on("end", () => {
    if (tooLarge) {
      res.writeHead(413);
      res.end("state payload too large");
      return;
    }
    try {
      const data = JSON.parse(body);
      const requestHeaders = req && req.headers && typeof req.headers === "object"
        ? req.headers
        : {};
      const agentIdentity = resolveHookAgentId(data, {
        customAgentIds: typeof ctx.getCustomAgentIds === "function" ? ctx.getCustomAgentIds() : [],
      });
      const recordRequestHookEvent = createRequestHookRecorder(agentIdentity, data, "state");
      if (agentIdentity.rejected) {
        recordRequestHookEvent.droppedInvalidAgent();
        res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
        res.end();
        return;
      }
      // Older CodeBuddy hooks may report startup notifications without a
      // session. They must not create a shared default conversation or feed
      // its completion/notification state into the session UI.
      if (agentIdentity.agentId === "codebuddy"
        && !hasExplicitPermissionLifecycleSessionIdentity(data.session_id, "codebuddy")) {
        recordRequestHookEvent.droppedUnsupported();
        res.writeHead(200, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
        res.end("ok");
        return;
      }
      let { state, svg, session_id, event } = data;
      let display_svg;
      if (data.display_svg === null) display_svg = null;
      else if (typeof data.display_svg === "string") display_svg = pathApi.basename(data.display_svg);
      else display_svg = undefined;
      const rawWtHwnd = normalizeHwndString(data.wt_hwnd ?? data.wtHwnd);
      const cwd = typeof data.cwd === "string" ? data.cwd : "";
      const rawAgentPid = data.agent_pid ?? data.claude_pid ?? data.cursor_pid;
      // A WSL hook reports Linux PIDs that alias unrelated processes on this
      // Windows host, so they are stripped exactly like Remote SSH metadata.
      // `orcaPaneKey`, `cwd` and `host` are untouched by design — see
      // remote-process-metadata.js.
      const wslSourced = isWslSourced({ wslDistro: data.wsl_distro, host: data.host });
      // Stripped at the parse boundary rather than at the updateSession call so
      // that no downstream consumer (legacy metadata, the Windows chain gate,
      // the codex user-input bubble) has to remember the rule.
      const {
        sourcePid: source_pid,
        wtHwnd,
        agentPid,
        pidChain,
        editor,
        tmuxSocket,
        tmuxClient,
        herdrPaneId,
        herdrSocket,
        cmuxTerminalId,
        cmuxSocket,
      } = stripRemoteProcessMetadata({
        sourcePid: Number.isFinite(data.source_pid) && data.source_pid > 0 ? Math.floor(data.source_pid) : null,
        wtHwnd: rawWtHwnd,
        agentPid: Number.isFinite(rawAgentPid) && rawAgentPid > 0 ? Math.floor(rawAgentPid) : null,
        pidChain: Array.isArray(data.pid_chain) ? data.pid_chain.filter(n => Number.isFinite(n) && n > 0) : null,
        editor: (data.editor === "code" || data.editor === "cursor") ? data.editor : null,
        tmuxSocket: normalizeTmuxSocket(data.tmux_socket),
        tmuxClient: normalizeTmuxClient(data.tmux_client),
        herdrPaneId: normalizeHerdrPaneId(data.herdr_pane_id),
        herdrSocket: normalizeHerdrSocket(data.herdr_socket),
        cmuxTerminalId: normalizeCmuxTerminalId(data.cmux_terminal_id),
        cmuxSocket: normalizeCmuxSocket(data.cmux_socket),
      }, remoteProfile, wslSourced);
      // Intentional exception to the WSL PID strip: per-session automation
      // eligibility only strips Remote SSH, never WSL, to preserve the pre-fix
      // user-visible automation. Its trust therefore ends on session timeout,
      // not process exit (known gap, tracked).
      const automationAgentPid = stripRemoteProcessMetadata(
        { agentPid: Number.isFinite(rawAgentPid) && rawAgentPid > 0 ? Math.floor(rawAgentPid) : null },
        remoteProfile
      ).agentPid;
      const orcaPaneKey = normalizeOrcaPaneKey(data.orca_pane_key);
      const agentId = agentIdentity.agentId;
      const hasExplicitPermissionLifecycleSession = hasExplicitPermissionLifecycleSessionIdentity(
        session_id,
        agentId,
      );
      const trustedProfileId = remoteProfile && typeof remoteProfile.profileId === "string"
        ? remoteProfile.profileId
        : "local";
      const codexProfile = resolveExtraCodexHookProfile(ctx, data, { agentId, remoteProfile, wslSourced });
      let sessionAutomationIdentity = assessSessionAutomationIdentity({
        agentId,
        channel: "state",
        event,
        // Preserve the actual wire value. The custom-agent namespace and the
        // resolveSessionIdentity fallback below must not manufacture evidence
        // of a stable session.
        rawSessionId: session_id,
        profileId: trustedProfileId,
        hookSource: data.hook_source,
        codexOriginator: data.codex_originator,
        codexSource: data.codex_source,
        agentPid: automationAgentPid,
        codebuddyClient: data.codebuddy_client,
        transcriptPath: data.transcript_path,
        host: data.host,
        wslDistro: data.wsl_distro || (data.wsl_sourced === true ? "wsl" : null),
        headless: data.headless,
      });
      const reportedSubagentId = agentId === "claude-code"
        ? normalizeSubagentMetadata(data.subagent_id, MAX_SUBAGENT_ID_LENGTH)
        : null;
      const reportedSubagentType = reportedSubagentId
        ? normalizeSubagentMetadata(data.subagent_type, MAX_SUBAGENT_TYPE_LENGTH)
        : null;
      const subagentId = agentIdentity.source === "subagent"
        ? agentIdentity.subagentId
        : reportedSubagentId;
      const subagentType = agentIdentity.source === "subagent"
        ? agentIdentity.subagentType
        : reportedSubagentType;
      // Invalid wire identities may still contribute bounded lifecycle state,
      // but they must not create attacker-chosen state buckets. Permission
      // cleanup remains gated by the original verdict captured above.
      if (!hasExplicitPermissionLifecycleSession) session_id = undefined;
      const usesBuiltInDefaultStateBucket = !session_id && agentIdentity.source !== "custom";
      // State sessions share one process-wide Map keyed only by session id.
      // Registered custom applications commonly send generic ids such as
      // "default" or "project-a", so namespace them at the trust boundary to
      // prevent two custom apps (or a custom app and a built-in agent) from
      // overwriting or ending each other's sessions.
      if (agentIdentity.source === "custom") {
        const rawCustomSessionId = typeof session_id === "string" && session_id.trim()
          ? session_id.trim()
          : "default";
        const customSessionPrefix = `${agentId}:`;
        session_id = rawCustomSessionId.startsWith(customSessionPrefix)
          ? rawCustomSessionId
          : `${customSessionPrefix}${rawCustomSessionId}`;
      }
      // Missing/default built-in identities are deliberately ineligible for
      // permission cleanup, but their lifecycle state still needs a bounded
      // bucket. Namespace that fallback by agent so one agent cannot replace
      // or end another agent's `default` state. Keep the public raw id below
      // as `default` so Kiro's cwd-scoped aliases and existing UI contracts do
      // not acquire the internal namespace.
      if (!session_id) session_id = `${agentId}:default`;
      const sessionIdentity = codexProfile
        ? codexProfileIdentity(session_id, codexProfile, "default")
        : resolveSessionIdentity(session_id, trustedProfileId, "default");
      const rawStateSessionId = usesBuiltInDefaultStateBucket
        ? "default"
        : sessionIdentity.rawSessionId;
      session_id = sessionIdentity.sessionId;
      const host = remoteProfile && typeof remoteProfile.displayHost === "string"
        ? remoteProfile.displayHost
        : (typeof data.host === "string" ? data.host : null);
      const wslDistro = typeof data.wsl_distro === "string" && data.wsl_distro.trim()
        ? data.wsl_distro.trim()
        : null;
      const claudeConfigDir = normalizeReportedClaudeConfigDir(data.claude_config_dir);
      const claudeEntrypoint = normalizeClaudeEntrypoint(data.claude_entrypoint);
      const headless = data.headless === true;
      const platform = typeof data.platform === "string" && data.platform.trim()
        ? data.platform.trim()
        : null;
      const model = typeof data.model === "string" && data.model.trim()
        ? data.model.trim()
        : null;
      const provider = typeof data.provider === "string" && data.provider.trim()
        ? data.provider.trim()
        : null;
      const codexOriginator = typeof data.codex_originator === "string" && data.codex_originator.trim()
        ? data.codex_originator.trim()
        : null;
      const codexSource = typeof data.codex_source === "string" && data.codex_source.trim()
        ? data.codex_source.trim()
        : null;
      const ghosttyTerminalId = typeof data.ghostty_terminal_id === "string" && data.ghostty_terminal_id.trim()
        ? data.ghostty_terminal_id.trim()
        : null;
      const toolName = typeof data.tool_name === "string" && data.tool_name ? data.tool_name : null;
      const subagentLifecycleSource = (
        data.subagent_lifecycle_source === "native"
        || ["synthetic-tool", "synthetic-task"].includes(data.subagent_lifecycle_source)
        || data.subagent_lifecycle_source === "anonymous"
      ) ? data.subagent_lifecycle_source : null;
      const sessionStartSource = (
        data.session_start_source === "startup"
        || data.session_start_source === "resume"
        || data.session_start_source === "clear"
        || data.session_start_source === "compact"
      ) ? data.session_start_source : null;
      // Closed provenance used only by recap metric mapping. Never forward a
      // free-form upstream event name into state, snapshots or future storage.
      const recapBoundary = data.recap_boundary === "permission"
        && RECAP_PERMISSION_BOUNDARY_AGENT_IDS.has(agentId)
        ? "permission"
        : (data.recap_boundary === "tool-call"
            && agentId === "kimi-cli"
            && event === "PermissionRequest"
            && data.permission_gate_open === true
          ? "tool-call"
          : null);
      const recapIsSubagent = data.recap_is_subagent === true
        && agentId === "deepseek-harness"
        && data.hook_source === "dsh-plugin";
      // #583: hook-reported stdin diagnostics, attached only when the hook's
      // stdin payload carried no session_id. Normalized here so state.js can
      // log it without trusting hook-side shapes.
      const stdinDiag = data.stdin_diag && typeof data.stdin_diag === "object"
        ? {
            bytes: Number.isFinite(data.stdin_diag.bytes) ? Math.max(0, Math.floor(data.stdin_diag.bytes)) : null,
            timedOut: data.stdin_diag.timed_out === true,
            durationMs: Number.isFinite(data.stdin_diag.duration_ms) ? Math.max(0, Math.floor(data.stdin_diag.duration_ms)) : null,
            parseError: typeof data.stdin_diag.parse_error === "string" && data.stdin_diag.parse_error
              ? data.stdin_diag.parse_error.slice(0, 120)
              : null,
          }
        : null;
      const toolUseId = normalizeHookToolUseId(
        data.tool_use_id ?? data.toolUseId ?? data.toolUseID
      );
      const toolInputFingerprint = typeof data.tool_input_fingerprint === "string" && data.tool_input_fingerprint
        ? data.tool_input_fingerprint
        : null;
      const isCopilotWaitKey = value => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
      const copilotWaitKey = agentId === "copilot-cli" && isCopilotWaitKey(data.copilot_wait_key)
        ? data.copilot_wait_key : null;
      const copilotToolKeys = agentId === "copilot-cli" && Array.isArray(data.copilot_tool_keys)
        && data.copilot_tool_keys.length <= 4 && data.copilot_tool_keys.every(isCopilotWaitKey)
        ? [...new Set(data.copilot_tool_keys)] : null;
      const copilotEventTs = agentId === "copilot-cli" && Number.isFinite(data.copilot_event_ts)
        && data.copilot_event_ts > 0 ? data.copilot_event_ts : null;
      const claudePromptId = agentId === "claude-code" ? normalizeClaudePhaseId(data.prompt_id) : null;
      const batchToolUseIds = event === "PostToolBatch" ? normalizeClaudeBatchToolUseIds(data.tool_use_ids) : null;
      if (event === "PostToolBatch" && (agentId !== "claude-code" || !claudePromptId
        || !batchToolUseIds || subagentId || svg || state !== "thinking")) {
        res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
        res.end();
        return;
      }
      // Session title (Claude Code /rename or Codex turn_context.summary).
      // Non-string / empty values are silently dropped - matches the
      // "ignore + fall back" pattern used by cwd / agent_id above.
      const rawTitle = typeof data.session_title === "string" ? data.session_title.trim() : "";
      const sessionTitle = rawTitle || null;
      // A title derived from the prompt's first line is only a fallback: flag
      // it so the state machine never lets it displace a formal title.
      const sessionTitleFromPrompt =
        sessionTitle !== null && data.session_title_from_prompt === true;
      const contextUsage = normalizeContextUsage(data.context_usage);
      // DeepSeek balance is owned by the local API-key runtime. Deliberately
      // exclude deepseek_quota/deepseekQuota from HTTP ingress, even on localhost.
      const antigravityQuota = normalizeAntigravityQuota(data.antigravity_quota);
      const claudeQuota = normalizeClaudeQuota(data.claude_quota);
      const codexQuota = normalizeCodexQuota(data.codex_quota);
      const codexSparkQuota = normalizeCodexQuota(data.codex_spark_quota);
      const assistantLastOutput = normalizeAssistantLastOutput(data.assistant_last_output);
      const assistantLastOutputTruncated = data.assistant_last_output_truncated === true;
      const transcriptPath = normalizeTranscriptPath(data.transcript_path);
      const permissionSuspect = data.permission_suspect === true;
      // #563: Kimi Code native PermissionRequest carries a human-readable
      // action ("Running: echo hi") and the real command; the passive bubble
      // shows them instead of the generic "check the terminal" line.
      const permissionAction = typeof data.permission_action === "string" && data.permission_action.trim()
        ? data.permission_action.trim().slice(0, 300)
        : null;
      const permissionCommand = typeof data.permission_command === "string" && data.permission_command.trim()
        ? data.permission_command.trim().slice(0, 500)
        : null;
      // Whitelisted tool_input subset from a Kimi Code native
      // PermissionRequest. Same validator the hook runs before POSTing —
      // re-run here at the trust boundary rather than trusted from the hook,
      // matching normalizeContextUsage.
      const permissionToolInput = extractPermissionToolInput(data.permission_tool_input);
      // Kimi legacy gate-ledger markers (batched-approvals fix). Booleans plus
      // a clamped opaque tool_call_id, re-validated at the trust boundary like
      // permission_suspect above — the hook's word alone is not enough.
      const permissionGateOpen = data.permission_gate_open === true;
      const permissionGated = data.permission_gated === true;
      const permissionGateId = typeof data.permission_gate_id === "string" && data.permission_gate_id.trim()
        ? data.permission_gate_id.trim().slice(0, 100)
        : null;
      const preserveState = data.preserve_state === true;
      const testResult = (
        (agentId === "claude-code" || agentId === "cursor-agent")
        && (event === "PostToolUse" || event === "PostToolUseFailure")
        && (data.test_result === "pass" || data.test_result === "fail")
      ) ? data.test_result : null;
      // Statusline refresh POSTs are metadata, not lifecycle (#590 B2): they
      // may only annotate an existing session with quota/context and must
      // never create one, touch recentEvents, or bump updatedAt. state.js
      // updateSessionMetadata owns those guarantees; this flag just routes
      // around the full updateSession lifecycle machine.
      const metadataOnly = data.metadata_only === true;
      const hookSource = typeof data.hook_source === "string" ? data.hook_source : null;
      const codexClientEphemeral = readCodexClientEphemeral(data,
        agentId === "codex" && hookSource === "codex-official"
        && trustedProfileId === "local" && !host && !wslDistro);
      // Only distinguishes an IDE conversation from a terminal; app ownership
      // is verified at click time from the live process.
      const codebuddyClient = agentId === "codebuddy" && typeof data.codebuddy_client === "string" && data.codebuddy_client.trim()
        ? data.codebuddy_client.trim().slice(0, 64)
        : null;
      const codebuddyGenerationId = agentId === "codebuddy" && hookSource === "codebuddy-hook"
        ? normalizeCodebuddyGenerationId(data.codebuddy_generation_id) : null;
      const attachMetadata = agentId === "opencode" && hookSource === "opencode-plugin"
        && trustedProfileId === "local" && !host && !wslDistro && !headless
        && Object.hasOwn(data, "opencode_attach_url")
        ? { opencodeAttachUrl: normalizeOpencodeAttachUrl(data.opencode_attach_url) }
        : {};
      // The hook tags recognized Codex Desktop ambient/title-refresh threads.
      // Only a local, official Codex state event may carry it — remote/WSL and
      // other agents never do — and the value is re-validated at this trust
      // boundary rather than trusted from the hook.
      const codexInternalThread = isCodexInternalThread(data.codex_internal_thread)
        && agentId === "codex"
        && hookSource === "codex-official"
        && trustedProfileId === "local"
        && !host
        && !wslDistro
        ? data.codex_internal_thread
        : null;
      const clearDshContextUsage = metadataOnly
        && agentId === "deepseek-harness"
        && hookSource === "dsh-plugin"
        && Object.hasOwn(data, "context_usage")
        && data.context_usage === null;
      // The desktop app's bridge marks its traffic with a carrier. Only the DSH
      // bridge's own local, non-WSL requests may carry it (shared rule below);
      // metadata-only requests never reach the lifecycle update, so they can
      // never change where a session came from.
      const dshCarrier = resolveDshCarrier({
        agentId,
        hookSource,
        value: data.dsh_carrier,
        remoteProfile,
        wslSourced,
      });
      // #406 completion-gate inputs from the Claude Stop hook. Counts / boolean
      // only — the hook never forwards task command or description text.
      const backgroundTasksCount = Number.isFinite(data.background_tasks_count)
        ? data.background_tasks_count : 0;
      const backgroundSubagentsCount = Number.isSafeInteger(data.background_subagents_count)
        && data.background_subagents_count >= 0
        ? data.background_subagents_count
        : null;
      const sessionCronsCount = Number.isFinite(data.session_crons_count)
        ? data.session_crons_count : 0;
      const stopHookActive = data.stop_hook_active === true;
      const codexUserInput = normalizeCodexUserInputWire(data.codex_user_input);
      // Agent gate: user disabled this agent in the settings panel. Drop
      // with 204 so hook scripts get a quick no-op response instead of
      // hanging on our HTTP connection. Still surfaces as a success code
      // so hook exit behavior is unchanged.
      if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled(agentId)) {
        recordRequestHookEvent.droppedByDisabled();
        res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
        res.end();
        return;
      }
      // The DSH bridge reports pending user questions and their resolution on
      // its own channel. DSH keeps the answer, so Clawd only raises a read-only
      // reminder. This is deliberately outside the lifecycle sequence fence: a
      // question is not a session event and must never consume an upstream
      // sequence.
      if (agentId === "deepseek-harness" && data.hook_source === "dsh-plugin"
        && data.dsh_question && typeof data.dsh_question === "object"
        && (data.dsh_question.phase === "request" || data.dsh_question.phase === "resolved")) {
        if (data.dsh_question.phase === "resolved") {
          if (typeof ctx.clearDshUserInputBubbles === "function") {
            ctx.clearDshUserInputBubbles(sessionIdentity.sessionId, "dsh-question-resolved");
          }
        } else if (typeof ctx.showDshUserInputBubble === "function" && !headless) {
          ctx.showDshUserInputBubble({
            sessionId: sessionIdentity.sessionId,
            sourcePid: source_pid,
            agentPid,
            dshCarrier,
            host,
            rawSessionId: sessionIdentity.rawSessionId,
          });
        }
        res.writeHead(200, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
        res.end("ok");
        return;
      }
      if (agentId === "deepseek-harness" && metadataOnly && (
        hookSource !== "dsh-plugin"
        || !sessionIdentity.rawSessionId.startsWith("deepseek-harness:")
      )) {
        recordRequestHookEvent.droppedUnsupported();
        res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
        res.end();
        return;
      }
      // Projection updates are not lifecycle events and may share an upstream
      // seq with a mapped turn/tool event. Only the lifecycle path advances the
      // DSH fence; metadata_only can annotate an existing session below.
      if (agentId === "deepseek-harness" && !metadataOnly) {
        const sequenceResult = dshStateSequenceFence
          && typeof dshStateSequenceFence.accept === "function"
          ? dshStateSequenceFence.accept({
              // The fence keeps DSH's raw canonical id. A remote session also
              // needs its own namespace: profile ids are only unique per
              // upstream profile, so two machines may legitimately use the
              // same raw id. Local sessions pass no remoteProfile and keep
              // their existing key and capacity.
              sessionId: sessionIdentity.rawSessionId,
              event,
              eventSeq: data.event_seq,
              sessionSeq: data.session_seq,
              remoteProfile,
            })
          : { accepted: false, reason: "sequence-fence-unavailable" };
        if (!sequenceResult.accepted) {
          recordRequestHookEvent.droppedUnsupported();
          res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
          res.end();
          return;
        }
      }
      // The persisted preference authorizes statusline telemetry only for the
      // local profile. Remote SSH profiles have their own deployed lifecycle
      // and must keep reporting even when this machine's local statusline is
      // disabled. A WSL session still belongs to profileId="local" — its
      // client-supplied host label must not bypass the local gate.
      const localClaudeStatuslineMetadataAllowed = agentId !== "claude-code"
        || trustedProfileId !== "local"
        || isClaudeStatuslineMetadataAllowed() === true;
      // Account quota goes to the session-independent per-source store,
      // regardless of POST shape — it must survive with no live session at
      // all ("check the remote's quota before starting work"), so it is
      // never gated on the session lookup that contextUsage annotation
      // performs. The source is the reporting host (null = this machine).
      // `host` is client-supplied and cannot be origin-verified (every
      // remote's reverse tunnel lands on the same local port) — same trust
      // model as the session cards' host grouping: machines the user
      // deployed Clawd hooks to. The store shape-sanitizes the label.
      const acceptedClaudeQuota = localClaudeStatuslineMetadataAllowed ? claudeQuota : null;
      if (typeof ctx.updateAccountQuota === "function"
        && (antigravityQuota || acceptedClaudeQuota || codexQuota || codexSparkQuota)) {
        const quotaSource = codexProfile
          ? codexProfile.quotaSource
          : (trustedProfileId === "local" ? host : `remote:${trustedProfileId}`);
        ctx.updateAccountQuota(quotaSource, {
          antigravityQuota,
          claudeQuota: acceptedClaudeQuota,
          codexQuota,
          ...(codexSparkQuota ? { codexSparkQuota } : {}),
          ...(codexProfile
            ? { displayHost: codexProfile.label }
            : (trustedProfileId === "local" ? {} : { displayHost: host })),
        });
      }
      // Local Codex archive lifecycle (#655): once the local task's rollout is
      // confirmed archived, a late lifecycle hook or passive user-input request
      // must not recreate its card/focus entry. Quota/context above already
      // landed, so this only drops session lifecycle. Remote SSH and WSL
      // sessions are excluded even when their raw id collides.
      const codexArchiveSuppressed = agentId === "codex"
        && trustedProfileId === "local"
        && !host
        && !wslDistro
        && !metadataOnly
        && !(codexUserInput && codexUserInput.phase === "resolved")
        && typeof ctx.shouldSuppressCodexArchive === "function"
        && ctx.shouldSuppressCodexArchive(sessionIdentity.rawSessionId, {
          agentId,
          profileId: trustedProfileId,
          ...(codexProfile ? { codexProfileId: codexProfile.id } : {}),
          host,
          wslDistro,
        });
      if (codexArchiveSuppressed) {
        recordRequestHookEvent.droppedUnsupported();
        res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
        res.end();
        return;
      }
      if (agentId === "codex" && codexUserInput) {
        const sid = session_id || "default";
        if (codexUserInput.phase === "resolved") {
          if (typeof ctx.clearCodexUserInputBubbles === "function") {
            ctx.clearCodexUserInputBubbles(sid, codexUserInput.callId, "codex-user-input-resolved");
          }
          res.writeHead(200, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
          res.end("ok");
          return;
        }
        if (headless || shouldDropForDnd()) {
          recordRequestHookEvent.droppedByDnd();
          res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
          res.end();
          return;
        }
        const shown = typeof ctx.showCodexUserInputBubble === "function"
          && ctx.showCodexUserInputBubble({
            sessionId: sid,
            callId: codexUserInput.callId,
            questions: codexUserInput.questions,
            autoResolutionMs: codexUserInput.autoResolutionMs,
            sourcePid: source_pid,
            agentPid,
            cwd,
            host,
            codexOriginator,
            codexSource,
            ...(codexProfile ? { codexProfileId: codexProfile.id } : {}),
          });
        if (!shown) {
          res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
          res.end();
          return;
        }
        state = "notification";
        event = "CodexUserInputRequest";
      }
      if (metadataOnly) {
        // Deliberately NOT recorded in the recent-hook-events ring: a
        // statusline refreshing every few hundred ms would evict the real
        // hook events the diagnostics exist to show. 204 either way — legacy
        // statusline scripts ignore the response, while delivery-aware
        // plugins use CLAWD_METADATA_ACCEPTED_HEADER to distinguish a live
        // accepted session from the designed "session unknown" drop.
        let metadataAccepted = false;
        if (typeof ctx.updateSessionMetadata === "function") {
          const metaUpdate = {};
          if (
            contextUsage
            && localClaudeStatuslineMetadataAllowed
          ) {
            metaUpdate.contextUsage = contextUsage;
            metaUpdate.contextUsageOrigin = resolveMetadataContextUsageOrigin(agentId, contextUsage);
          }
          if (clearDshContextUsage) metaUpdate.clearContextUsage = true;
          if (model && localClaudeStatuslineMetadataAllowed) metaUpdate.model = model;
          // OpenCode title changes ride the same metadata-only channel (the
          // placeholder → real title swap arrives on session.updated, which
          // maps to no Clawd state). Not gated on the Claude telemetry flag —
          // it's not Claude statusline data. A metadata-only title is always
          // formal: only hooks/clawd-hook.js and hooks/workbuddy-hook.js send
          // session_title_from_prompt, and neither sends it on a metadata-only
          // request, so any marker here is ignored.
          if (sessionTitle) metaUpdate.sessionTitle = sessionTitle;
          if (Object.hasOwn(attachMetadata, "opencodeAttachUrl")) {
            Object.assign(metaUpdate, attachMetadata, { expectedAgentId: "opencode", opencodeAttachSource: hookSource });
          }
          // DSH metadata bypasses the lifecycle sequence fence, so it must
          // only ever annotate DSH's own session. Pass the expected owner so
          // updateSessionMetadata drops a colliding raw id owned by another
          // agent instead of silently rewriting its title/usage.
          if (agentId === "deepseek-harness" && Object.keys(metaUpdate).length > 0) {
            metaUpdate.expectedAgentId = "deepseek-harness";
          }
          if (Object.keys(metaUpdate).length > 0) {
            metadataAccepted = ctx.updateSessionMetadata(session_id || "default", metaUpdate) === true;
          }
        }
        res.writeHead(204, {
          [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID,
          ...(metadataAccepted ? { [CLAWD_METADATA_ACCEPTED_HEADER]: "1" } : {}),
        });
        res.end();
        return;
      }
      // Grok Build turn-order fence. Assessed before any lifecycle mutation but
      // committed only after the synchronous state update succeeds, so a
      // dropped event returns immediately (no state / recentEvents touched) and
      // a state-update exception can never mark an un-applied terminal event as
      // handled.
      let grokFenceDecision = null;
      if (agentId === "grok-build" && grokTurnFence && typeof grokTurnFence.assess === "function") {
        grokFenceDecision = grokTurnFence.assess({
          sessionId: sessionIdentity.sessionId,
          event,
          state,
          promptId: typeof data.prompt_id === "string" ? data.prompt_id : null,
          notificationType: typeof data.notification_type === "string" ? data.notification_type : null,
        });
        if (!grokFenceDecision.accept) {
          recordRequestHookEvent.droppedUnsupported();
          res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
          res.end();
          return;
        }
      }
      // executing is a server-derived Claude hint, never an inbound claim.
      // Keep this independent of whether the current theme supplies its art.
      if (state === "executing") state = "working";
      if (ctx.STATE_SVGS[state]) {
        const sid = session_id || "default";
        const codexHookState = resolveCodexOfficialHookState(
          data,
          state,
          codexOfficialTurns,
          ctx.codexSubagentClassifier,
          sid,
        );
        // Remote Codex fallback notices are cleared by the same lifecycle
        // events that finish a native request. This runs after the identity
        // gates (metadata-only returned above) and before state-machine drops,
        // so a turn's Stop still releases its notice even when the visual
        // state is dropped as a continuation.
        if (remoteProfile && agentId === "codex"
          && typeof ctx.onCodexRemoteStateEvent === "function") {
          ctx.onCodexRemoteStateEvent({
            sessionId: sessionIdentity.sessionId,
            rawSessionId: sessionIdentity.rawSessionId,
            profileId: trustedProfileId,
            event,
            toolName,
            toolUseId,
            toolInputFingerprint,
            turnId: codexHookState.turnId || null,
          });
        }
        if (codexHookState.drop) {
          res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
          res.end();
          return;
        }
        state = codexHookState.state;
        if (state.startsWith("mini-") && !svg) {
          res.writeHead(400);
          res.end("mini states require svg override");
          return;
        }
        // #627 residual: UserPromptSubmit no longer carries a fresh wt_hwnd
        // from the hook (cache-only prompt path, hooks/clawd-hook.js) — sample
        // the foreground Windows Terminal window synchronously here instead
        // (koffi FFI inside the already-running Electron process, never a
        // subprocess, so it cannot reproduce the console flash #627 was
        // about). Priority: incoming hook wt_hwnd (older hook versions, or a
        // pre-#627-residual sample) > this sample > existing session's last
        // value (state.js:1431 MERGE, handled automatically by passing null
        // through when we have nothing new).
        //
        // Placed AFTER resolveCodexOfficialHookState on purpose: a codex
        // subagent prompt is classified headless THERE, and that verdict must
        // join the effective metadata below — otherwise a first-seen subagent
        // prompt arriving without a hook wt_hwnd could sample the local
        // foreground WT before anything knows the session is headless
        // (matters most once PR2/#634 makes the codex hook cache-only too).
        // Dropped/invalid requests above never reach the probe at all.
        //
        // The eligibility check below MUST use "effective" metadata —
        // incoming body fields merged with the existing session's known
        // fields — not just the incoming body: a cache-miss prompt
        // deliberately omits process metadata (host/wslDistro/platform/
        // headless/sourcePid), and judging eligibility on the bare incoming
        // body would misjudge an already-known headless/remote session as
        // interactive and sample a Windows Terminal window that has nothing
        // to do with it. See docs/plans/plan-issue-627-residual-userprompt-flash.md §4.2.
        const existingSession = ctx.sessions && typeof ctx.sessions.get === "function"
          ? ctx.sessions.get(sid)
          : null;
        if (agentId === "codebuddy"
          && isStaleCodebuddyTerminalEvent(existingSession, event, codebuddyGenerationId)) {
          res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
          res.end();
          return;
        }
        const effHost = host || (existingSession && existingSession.host) || null;
        const effWslDistro = wslDistro || (existingSession && existingSession.wslDistro) || null;
        const effPlatform = platform || (existingSession && existingSession.platform) || null;
        const effHeadless = headless === true
          || codexHookState.headless === true
          || (existingSession && existingSession.headless) === true;
        const processChainAssessment = codexUserInput
          ? { eligible: false, reason: "codex-user-input-outside-b1a", mode: "legacy", hookPid: null }
          : assessWindowsProcessChainRequest({
              agentId,
              runtime: windowsProcessChainRuntime,
              isWinHost,
              remoteProfile,
              effectiveHost: effHost,
              effectiveWslDistro: effWslDistro,
              effectivePlatform: effPlatform,
              effectiveHeadless: effHeadless,
              hookPidHeader: requestHeaders[CLAWD_HOOK_PID_HEADER.toLowerCase()],
              instanceGeneration: requestHeaders[CLAWD_PROCESS_INSTANCE_HEADER.toLowerCase()],
            });
        let processChainResult = null;
        if (processChainAssessment.eligible && typeof resolveWindowsProcessMetadata === "function") {
          try {
            processChainResult = resolveWindowsProcessMetadata({
              agentId,
              hookPid: processChainAssessment.hookPid,
              preferAgentPid: agentId === "codex" && isCodexDesktopOriginator(codexOriginator),
            });
          } catch {
            processChainResult = {
              status: "unavailable",
              reason: "resolver-threw",
              sourcePid: null,
              agentPid: null,
              pidChain: null,
              editor: null,
            };
          }
        }
        const legacyProcessMetadata = {
          sourcePid: source_pid,
          agentPid,
          pidChain,
          editor,
        };
        const authoritativeProcessMetadata = processMetadataForState(processChainResult);
        if (
          processChainAssessment.mode === "b1a-authoritative"
          && agentId === "cursor-agent"
          && !authoritativeProcessMetadata.editor
        ) {
          // Cursor's editor label is an adapter-owned constant, not ancestry
          // output. Preserve it even when the authoritative walk fails.
          authoritativeProcessMetadata.editor = "cursor";
        }
        const replaceProcessMetadata = processChainAssessment.eligible
          && processChainAssessment.mode === "b1a-authoritative";
        const effectiveProcessMetadata = replaceProcessMetadata
          ? authoritativeProcessMetadata
          : legacyProcessMetadata;
        if (agentId === "codebuddy" && replaceProcessMetadata) {
          sessionAutomationIdentity = assessSessionAutomationIdentity({
            agentId, channel: "state", event, rawSessionId: sessionIdentity.rawSessionId,
            profileId: trustedProfileId, hookSource, codebuddyClient, transcriptPath,
            agentPid: effectiveProcessMetadata.agentPid, host: effHost,
            wslDistro: effWslDistro, headless: effHeadless,
          });
        }
        if (agentId === "codebuddy") {
          sessionAutomationIdentity = assessCodebuddyStateUpdateIdentity({
            assessment: sessionAutomationIdentity, data, session: existingSession, event, profileId: trustedProfileId,
            agentPid: effectiveProcessMetadata.agentPid, sourcePid: effectiveProcessMetadata.sourcePid, replaceProcessMetadata,
            processChainMode: processChainAssessment.mode,
            authoritativeProcessAccepted: processChainAssessment.eligible && processChainResult?.status === "ok",
            host: effHost, wslDistro: effWslDistro, headless: effHeadless,
            isProcessAlive: pid => { try { (ctx.processKill || process.kill)(pid, 0); return true; } catch { return false; } },
          });
        }
        const duplicateCodebuddyStart = isDuplicateCodebuddyIdeStart(existingSession, event, {
          agentId, agentIdDefaulted: agentIdentity.defaulted, hookSource, codebuddyClient, codebuddyGenerationId,
          rawSessionId: sessionIdentity.rawSessionId, profileId: trustedProfileId, transcriptPath,
          agentPid: effectiveProcessMetadata.agentPid, sourcePid: effectiveProcessMetadata.sourcePid,
          host: effHost, wslDistro: effWslDistro, headless: effHeadless,
          subagentId, subagentType, sessionAutomationIdentity,
        }, { isProcessAlive: pid => {
          try { (ctx.processKill || process.kill)(pid, 0); return true; } catch { return false; }
        } });
        if (processChainAssessment.eligible && processChainAssessment.mode === "shadow") {
          const shadowRecord = {
            channel: "state",
            agentId,
            event,
            status: processChainResult && processChainResult.status || "unavailable",
            reason: processChainResult && processChainResult.reason || "resolver-unavailable",
            comparisonClass: processChainResult && processChainResult.comparisonClass || null,
            agentSeenBeforeFailure: processChainResult && processChainResult.agentSeenBeforeFailure === true,
            failureStage: processChainResult && processChainResult.failureStage || null,
            errorKind: processChainResult && processChainResult.errorKind || null,
            depth: processChainResult && processChainResult.depth || 0,
            durationMs: processChainResult && processChainResult.durationMs || 0,
            cacheSource: requestHeaders[CLAWD_LEGACY_PROCESS_CACHE_HEADER.toLowerCase()] || null,
            rawEditor: processChainResult && processChainResult.rawEditor || null,
            effectiveEditor: authoritativeProcessMetadata.editor,
            legacyMetadata: legacyProcessMetadata,
            candidateMetadata: authoritativeProcessMetadata,
            comparison: buildShadowComparison(legacyProcessMetadata, processChainResult),
          };
          if (typeof recordWindowsProcessChainShadow === "function") {
            try { recordWindowsProcessChainShadow(shadowRecord); } catch {}
          } else if (typeof ctx.debugLog === "function") {
            const safeShadowRecord = sanitizeShadowRecord(shadowRecord);
            if (safeShadowRecord) ctx.debugLog(`win-chain-shadow ${JSON.stringify(safeShadowRecord)}`);
          }
        }
        const effSourcePid = effectiveProcessMetadata.sourcePid
          || (!replaceProcessMetadata && existingSession && existingSession.sourcePid)
          || null;
        // effectiveSourcePid gate: the focus entry point is a hard sourcePid
        // requirement (src/session-focus.js:41, src/main.js:1668) — sampling
        // for a session nobody can focus yet risks mis-attributing whatever
        // WT window the user happens to have foreground to a headless/unknown
        // session. A cache HIT (server already knows sourcePid) still samples
        // normally; only a miss on a completely unknown session skips.
        let sampledWtHwnd = null;
        const authoritativeCodexSessionStart = replaceProcessMetadata
          && agentId === "codex"
          && event === "SessionStart";
        const trustedIncomingWtHwnd = replaceProcessMetadata ? null : wtHwnd;
        const wtHwndSamplingEligible = !trustedIncomingWtHwnd
          && (event === "UserPromptSubmit" || authoritativeCodexSessionStart)
          && isWinHost
          && !effHost
          && !effWslDistro
          && effPlatform !== "webui"
          && !effHeadless
          && !!effSourcePid;
        if (wtHwndSamplingEligible) {
          try { sampledWtHwnd = captureForegroundWindowsTerminal(); } catch { sampledWtHwnd = null; }
        }
        // Shadow SessionStart comparison intentionally bypasses the legacy
        // `!wtHwnd` gate: the point is to compare a server-side sample with
        // the hook-provided HWND. A foreground change between the two sample
        // times is diagnostic, not a strict parity failure.
        if (
          processChainAssessment.eligible
          && processChainAssessment.mode === "shadow"
          && agentId === "codex"
          && event === "SessionStart"
          && isWinHost
          && !effHost
          && !effWslDistro
          && effPlatform !== "webui"
          && !effHeadless
          && !!effSourcePid
        ) {
          let shadowWtHwnd = null;
          try { shadowWtHwnd = captureForegroundWindowsTerminal(); } catch { shadowWtHwnd = null; }
          const hwndShadowRecord = {
            channel: "state",
            agentId,
            event,
            kind: "wt-hwnd",
            hookPresent: !!wtHwnd,
            serverPresent: !!shadowWtHwnd,
            equal: !!wtHwnd && !!shadowWtHwnd && wtHwnd === shadowWtHwnd,
            timingSensitive: true,
          };
          if (typeof recordWindowsProcessChainShadow === "function") {
            try { recordWindowsProcessChainShadow(hwndShadowRecord); } catch {}
          } else if (typeof ctx.debugLog === "function") {
            ctx.debugLog(`win-chain-shadow ${JSON.stringify(hwndShadowRecord)}`);
          }
        }
        // Failure/ineligibility red line: never anything but null here — no
        // hook-side PowerShell fallback is ever triggered by this route.
        const effectiveWtHwnd = trustedIncomingWtHwnd || sampledWtHwnd || null;
        const wtHwndSource = trustedIncomingWtHwnd
          ? "hook"
          : (sampledWtHwnd
            ? "server"
            : ((existingSession && existingSession.wtHwnd) ? "previous" : "none"));
        // Provenance is only meaningful where sampling can happen; logging it
        // on every PreToolUse/PostToolUse would flood session-debug.log
        // (sessionLog is unconditionally enabled once the app is ready).
        if (event === "UserPromptSubmit" && typeof ctx.debugLog === "function") {
          ctx.debugLog(`wt-hwnd sid=${sid} event=${event} source=${wtHwndSource}`);
        }
        const pendingForSessionAgent = () => (ctx.pendingPermissions || []).filter((perm) => (
          perm
          && perm.res
          && perm.sessionId === sid
          && perm.agentId === agentId
          && !perm.isCodebuddyNative
        ));
        const pendingForSource = () => pendingForSessionAgent().filter(
          (perm) => (perm.subagentId || null) === subagentId
        );
        // A finished batch proves its tools are over, not how the user answered,
        // so close those bubbles without a decision. Do it before the phase check
        // below, which ignores a batch while any approval is still pending.
        if (event === "PostToolBatch") {
          if (hasExplicitPermissionLifecycleSession) {
            for (const perm of pendingForSource()) {
              if (!batchToolUseIds.includes(perm.toolUseId) || !isDecisionInteraction(perm.interaction)) continue;
              ctx.resolvePermissionEntry(
                perm, "no-decision", "User answered in terminal", NATIVE_TERMINAL_ANSWER_OPTIONS
              );
            }
          }
          if (pendingForSessionAgent().length) {
            res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
            res.end();
            return;
          }
        }
        // Consume phase evidence only after enablement, metadata-only and
        // state validation gates.
        const claudeToolPhaseDecision = agentId === "claude-code"
          && typeof ctx.observeClaudeToolPhase === "function"
          ? ctx.observeClaudeToolPhase(sid, event, { agentId, toolUseId,
              claudePromptId, batchToolUseIds, subagentId, subagentLifecycleSource, headless: effHeadless })
          : null;
        if (claudeToolPhaseDecision && !claudeToolPhaseDecision.accept) {
          res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
          res.end();
          return;
        }
        const isRetiredClaudePhase = !!(claudeToolPhaseDecision && claudeToolPhaseDecision.retired);
        if (hasExplicitPermissionLifecycleSession && !isRetiredClaudePhase
          && agentId === "claude-code" && event === "PreToolUse") {
          bindClaudeDecisionToolUseId(ctx.pendingPermissions, boundClaudeToolUseIds, {
            sessionId: sid, subagentId, toolName, toolUseId, toolInputFingerprint,
          });
        }
        const isToolResult = event === "PostToolUse" || event === "PostToolUseFailure";
        const stateEventInteraction = classifyPermissionInteraction({
          agentId,
          toolName,
        });
        // Native-fallback adapters (codex, qwen-code, zcode, deepseek-harness) answer
        // their hook with "{}"/no-decision when Clawd has no real user
        // decision, and the agent falls back to its own permission UI. For
        // them, a /state lifecycle sweep must NEVER fabricate a deny — the
        // user merely answered in the agent's native terminal. CC/CodeBuddy
        // keep the explicit deny: their hook transport treats the missing
        // answer as a denial of that tool call. The PostToolBatch cleanup above
        // is the exception: by then the tool call is already over.
        const stateSweepBehaviorFor = (perm) => (
          perm.isCodex || perm.isQwenCode || perm.isZcode || perm.isDsh || perm.isCodebuddyNative
            ? "no-decision" : "deny"
        );
        const resolveOnlyUnambiguous = (candidates, behaviorFor, message) => {
          if (candidates.length !== 1) {
            if (candidates.length > 1 && typeof ctx.permLog === "function") {
              ctx.permLog(
                `decision sweep ambiguous: event=${event} session=${sid} agent=${agentId}`
                + ` subagent=${subagentId || "main"} candidates=${candidates.length}`
              );
            }
            return;
          }
          const [candidate] = candidates;
          // Claude's async hooks can arrive after a newer PermissionRequest.
          // A terminal answer can change the input (AskUserQuestion adds answers),
          // but it cannot change the decision kind or contradict a known tool ID.
          if (agentId === "claude-code" && isToolResult) {
            if (stateEventInteraction.intent !== candidate.interaction.intent) return;
            if (toolUseId && candidate.toolUseId && toolUseId !== candidate.toolUseId) return;
          }
          const behavior = typeof behaviorFor === "function"
            ? behaviorFor(candidate)
            : behaviorFor;
          ctx.resolvePermissionEntry(
            candidate,
            behavior,
            message,
            NATIVE_TERMINAL_ANSWER_OPTIONS
          );
        };
        const permissionLifecycleEvent = isToolResult
          || event === "Stop"
          || event === "SessionEnd"
          || event === "UserPromptSubmit"
          || event === "PreToolUse";
        // Native CodeBuddy choices have their own delivery receipt. A generic
        // singleton sweep cannot associate an old Stop with a newer native card.
        // Submitted choices stay until receipt/timeout while the host settles;
        // a new prompt/start or SessionEnd still revokes them immediately.
        if (agentId === "codebuddy" && hasExplicitPermissionLifecycleSession
          && data.hook_source === "codebuddy-hook") {
          const nativeTurnId = codebuddyGenerationId;
          for (const entry of [...ctx.pendingPermissions]) {
            if (!entry.isCodebuddyNative || entry.agentId !== agentId || entry.sessionId !== sid) continue;
            const authoritativeEnd = event === "SessionEnd" || (event === "SessionStart" && !duplicateCodebuddyStart);
            const newPrompt = event === "UserPromptSubmit" && nativeTurnId && nativeTurnId !== entry.nativeTurnId;
            const settled = nativeTurnId === entry.nativeTurnId && !entry.questionAwaitingDelivery
              && (event === "Stop" || (isToolResult && toolUseId === entry.toolUseId));
            if (authoritativeEnd || newPrompt || settled) {
              ctx.resolvePermissionEntry(entry, "no-decision", "Native interruption ended", NATIVE_TERMINAL_ANSWER_OPTIONS);
            }
          }
        }
        if (!hasExplicitPermissionLifecycleSession && permissionLifecycleEvent
          && typeof ctx.debugLog === "function") {
          ctx.debugLog("state-permission-cleanup-skipped reason=missing-or-invalid-session-id");
        }
        // Once its bubble closes, a late result must not match a newer request even with identical input.
        const isLateClaudeResult = agentId === "claude-code" && isToolResult
          && boundClaudeToolUseIds.has(toolUseId)
          && !pendingForSource().some(perm => perm.toolUseId === toolUseId);
        if (hasExplicitPermissionLifecycleSession && !isLateClaudeResult && (isToolResult || event === "Stop")) {
          const perm = findPendingPermissionForStateEvent(
            ctx.pendingPermissions.filter(entry => !entry.isCodebuddyNative), {
            sessionId: sid,
            agentId,
            subagentId,
            toolName,
            toolUseId,
            toolInputFingerprint: isRetiredClaudePhase ? null : toolInputFingerprint,
            allowSingletonFallback: event === "Stop" && !isRetiredClaudePhase,
          });
          if (perm) {
            ctx.resolvePermissionEntry(
              perm,
              stateSweepBehaviorFor(perm),
              "User answered in terminal",
              NATIVE_TERMINAL_ANSWER_OPTIONS
            );
          }
          // A later hook event may be the only evidence that the user answered
          // a decision in the agent's native terminal UI. Never sweep across
          // agent/subagent sources, and never guess when more than one decision
          // remains for the same canonical source.
          // An exact match already identifies which decision completed. Do
          // not infer that a sibling decision from the same session/subagent
          // also completed — concurrent questions can legitimately coexist.
          if (!isRetiredClaudePhase && (!perm || !isDecisionInteraction(perm.interaction))) {
            const staleDecisions = pendingForSource().filter((stale) => (
              stale !== perm && isDecisionInteraction(stale.interaction)
            ));
            resolveOnlyUnambiguous(
              staleDecisions,
              stateSweepBehaviorFor,
              "User answered in terminal"
            );
          }
        }
        // Decision lifecycle for events outside the PostToolUse/Stop block:
        // UserPromptSubmit can carry plan feedback. Claude's asynchronous
        // PreToolUse may belong to an earlier tool, so it cannot prove the
        // plan was answered; the PostToolBatch cleanup above handles that by
        // tool ID. SessionEnd is authoritative and clears all pending
        // approvals, including ordinary tools, without inventing a decision.
        if (hasExplicitPermissionLifecycleSession && event === "SessionEnd") {
          // A main-thread SessionEnd is authoritative for the whole agent
          // session and must clear requests from every subagent. A SessionEnd
          // emitted by a subagent only closes that subagent's own requests; its
          // siblings and parent session can still be live.
          const sessionEndPending = subagentId
            ? pendingForSource()
            : pendingForSessionAgent();
          for (const stale of sessionEndPending) {
            ctx.resolvePermissionEntry(
              stale,
              "no-decision",
              "Session ended",
              SESSION_ENDED_OPTIONS
            );
          }
        } else if (hasExplicitPermissionLifecycleSession && !isRetiredClaudePhase && (
          event === "UserPromptSubmit"
          || (
            event === "PreToolUse"
            && agentId !== "claude-code"
            && stateEventInteraction.intent !== INTERACTION_INTENT.PLAN_REVIEW
          )
        )) {
          const stalePlans = pendingForSource().filter((entry) => (
            entry.interaction
            && entry.interaction.intent === INTERACTION_INTENT.PLAN_REVIEW
          ));
          resolveOnlyUnambiguous(
            stalePlans,
            stateSweepBehaviorFor,
            "Plan dialog dismissed in terminal"
          );
        }
        // #1326: Claude Desktop's end-of-turn question box. Main-thread Claude
        // Code events only; the show/clear/ignore rules live in
        // claude-turn-ask.js. A non-empty subagentId excludes a child or a
        // prompt-suggestion phantom that carries a fresh agent_id, and a
        // retired phase excludes stale tool evidence from an older turn.
        if (hasExplicitPermissionLifecycleSession
          && agentId === "claude-code"
          && !subagentId
          && !isRetiredClaudePhase) {
          const claudeTurnAsk = event === "PreToolUse" && toolName === CLAUDE_WRAP_UP_TOOL_NAME
            ? normalizeClaudeTurnAsk(data.claude_turn_ask)
            : null;
          const turnAskAction = decideClaudeTurnAskAction({
            event,
            toolName,
            hasAsk: !!claudeTurnAsk,
            subagentLifecycleSource,
          });
          if (turnAskAction === "show") {
            const turnAskPayload = {
              sessionId: sid,
              toolUseId,
              ask: claudeTurnAsk.ask,
              actions: claudeTurnAsk.actions,
              sourcePid: effectiveProcessMetadata.sourcePid,
              agentPid: effectiveProcessMetadata.agentPid,
              cwd,
              host,
            };
            if (typeof ctx.showClaudeTurnAskBubble === "function") ctx.showClaudeTurnAskBubble(turnAskPayload);
            // Opt-in "still unanswered" reminder; the countdown runs even if the
            // card is dismissed, until the session actually moves on.
            if (typeof ctx.trackClaudeTurnAskReminder === "function") ctx.trackClaudeTurnAskReminder(turnAskPayload);
          } else if (turnAskAction === "clear") {
            if (typeof ctx.clearClaudeTurnAskBubbles === "function") {
              ctx.clearClaudeTurnAskBubbles(sid, `claude-turn-ask:${event}`);
            }
            if (typeof ctx.resolveClaudeTurnAskReminder === "function") ctx.resolveClaudeTurnAskReminder(sid);
          }
        }
        recordRequestHookEvent.acceptedUnlessDnd(shouldDropForDnd());
        let sessionUpdateApplied = true;
        if (svg && !(claudeToolPhaseDecision && claudeToolPhaseDecision.preservePhase)) {
          const safeSvg = pathApi.basename(svg);
          ctx.setState(state, safeSvg, { notificationCue: state === "notification" });
        } else {
          sessionUpdateApplied = ctx.updateSession(sid, state, event, {
            sourcePid: effectiveProcessMetadata.sourcePid,
            wtHwnd: effectiveWtHwnd,
            cwd,
            editor: effectiveProcessMetadata.editor,
            pidChain: effectiveProcessMetadata.pidChain,
            tmuxSocket,
            tmuxClient,
            orcaPaneKey,
            herdrPaneId,
            herdrSocket,
            cmuxTerminalId,
            cmuxSocket,
            agentPid: effectiveProcessMetadata.agentPid,
            agentId,
            ...(subagentId ? { subagentId } : {}),
            ...(subagentType ? { subagentType } : {}),
            ...(subagentLifecycleSource ? { subagentLifecycleSource } : {}),
            ...(sessionStartSource ? { sessionStartSource } : {}),
            ...(recapBoundary ? { recapBoundary } : {}),
            ...((recapIsSubagent || codexHookState.headless === true) ? { recapIsSubagent: true } : {}),
            profileId: sessionIdentity.profileId,
            ...(codexProfile ? { codexProfileId: codexProfile.id, codexProfileLabel: codexProfile.label } : {}),
            rawSessionId: rawStateSessionId,
            host,
            wslDistro,
            ...(agentId === "claude-code" && claudeConfigDir ? { claudeConfigDir } : {}),
            ...(agentId === "claude-code" && claudeEntrypoint ? { claudeEntrypoint } : {}),
            headless: headless || codexHookState.headless === true,
            platform,
            model,
            provider,
            codexOriginator,
            codexSource,
            dshCarrier,
            ...(codebuddyClient ? { codebuddyClient } : {}),
            ...(codebuddyGenerationId ? { codebuddyGenerationId } : {}),
            ghosttyTerminalId,
            displayHint: display_svg,
            sessionTitle,
            sessionTitleFromPrompt,
            ...attachMetadata,
            ...(agentId === "codex" && hookSource === "codex-official"
              && event === "PostToolUse" && isCodexPlanTool(toolName) && codexHookState.turnId
              && trustedProfileId === "local" && !effHost && !effWslDistro && data.wsl_sourced !== true && !effHeadless
              && (!existingSession || existingSession.agentId === "codex")
              && Object.hasOwn(data, "plan_progress")
              ? { planProgress: normalizePlanProgress(data.plan_progress),
                planProgressTurnId: codexHookState.turnId, planProgressSource: "codex-official" }
              : {}),
            contextUsage,
            contextUsageOrigin: resolveStateContextUsageOrigin(agentId, contextUsage),
            assistantLastOutput,
            assistantLastOutputTruncated,
            toolName,
            ...(toolUseId ? { toolUseId } : {}),
            ...(copilotWaitKey ? { copilotWaitKey } : {}),
            ...(copilotToolKeys ? { copilotToolKeys } : {}),
            ...(copilotEventTs ? { copilotEventTs } : {}),
            ...(claudePromptId ? { claudePromptId } : {}),
            ...(batchToolUseIds ? { batchToolUseIds } : {}),
            ...(claudeToolPhaseDecision ? { claudeToolPhaseDecision } : {}),
            transcriptPath,
            permissionSuspect,
            permissionAction,
            permissionCommand,
            permissionToolInput,
            permissionGateOpen,
            permissionGated,
            permissionGateId,
            preserveState,
            hookSource,
            ...(typeof codexClientEphemeral === "boolean" ? { codexClientEphemeral } : {}),
            ...(codexInternalThread ? { codexInternalThread } : {}),
            ...(codexHookState.turnId ? { turnId: codexHookState.turnId } : {}),
            ...(codexHookState.turnId ? { recapDedupeId: codexHookState.turnId } : {}),
            backgroundTasksCount,
            ...(backgroundSubagentsCount !== null ? { backgroundSubagentsCount } : {}),
            sessionCronsCount,
            stopHookActive,
            stdinDiag,
            sessionAutomationIdentity,
            ...(codexUserInput ? { transientPermissionEvent: true } : {}),
            ...(agentIdentity.defaulted ? { agentIdDefaulted: true } : {}),
            ...(replaceProcessMetadata ? { replaceProcessMetadata: true } : {}),
          }) !== false;
        }
        if (grokFenceDecision && typeof grokFenceDecision.commit === "function" && sessionUpdateApplied) {
          grokFenceDecision.commit();
        }
        // A pending question is opened by the bridge's own channel above. Any
        // lifecycle event means DSH moved on (the answer landed, the turn
        // ended, or the session closed), so the read-only reminder goes away.
        if (agentId === "deepseek-harness" && hookSource === "dsh-plugin" && !effHeadless
          && typeof ctx.clearDshUserInputBubbles === "function") {
          ctx.clearDshUserInputBubbles(sid, "dsh-agent-moved-on");
        }
        // Decorative only: the lifecycle update above remains authoritative.
        // Main owns the opt-in / DND / visibility / mini / drag gate; a visual
        // failure must never turn a valid hook state POST into a 400.
        if (testResult && !isRetiredClaudePhase && typeof ctx.handleTestResult === "function") {
          try {
            ctx.handleTestResult(testResult, {
              sessionId: sid,
              agentId,
              event,
              headless: effHeadless,
            });
          } catch {}
        }
        // Worker startup follows the same live session and preference checks as
        // native interactions. A delivery acknowledgement alone is not enough.
        const ideStart = codebuddyClient === "CodeBuddyIDE" && (event === "SessionStart" || event === "UserPromptSubmit");
        const nativeEligible = (ideStart || (codebuddyClient === "CLI" && event === "Notification"))
          && data.agent_id === "codebuddy" && hookSource === "codebuddy-hook" && hasExplicitPermissionLifecycleSession
          && sessionUpdateApplied && !svg && !subagentId && !subagentType
          && !data.subagent_id && !data.subagent_type && !data.subagentId && !data.subagentType
          && !remoteProfile && !wslSourced && !data.wsl_sourced && !effHost && !effWslDistro && !effHeadless
          && codebuddyGenerationId && transcriptPath && !shouldDropForDnd() && typeof ctx.sessions?.get === "function"
          && matchesNativeSession(ctx, data, { sessionId: data.session_id, turnId: codebuddyGenerationId });
        const needsHandoff = ideStart && processChainAssessment.mode === "b1a-authoritative";
        let nativeHandoff = null;
        if (nativeEligible && needsHandoff && processChainAssessment.eligible && processChainResult?.status === "ok") {
          nativeHandoff = buildNativeHandoffResponse(requestHeaders[CODEBUDDY_HANDOFF_HEADER.toLowerCase()], {
            body: data, runtime: windowsProcessChainRuntime, hookPid: processChainAssessment.hookPid,
            ownerPid: process.pid, port: req.socket?.localPort, metadata: effectiveProcessMetadata,
            processResult: processChainResult,
            session: ctx.sessions?.get(sid),
            isAlive: pid => { try { (ctx.processKill || process.kill)(pid, 0); return true; } catch { return false; } },
          });
        }
        res.writeHead(200, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID,
          ...(nativeEligible && (!needsHandoff || nativeHandoff) ? { [CLAWD_CODEBUDDY_ELIGIBLE_HEADER]: "1" } : {}),
          ...(nativeHandoff ? { [CODEBUDDY_HANDOFF_HEADER]: nativeHandoff } : {}) });
        res.end("ok");
      } else {
        res.writeHead(400);
        res.end("unknown state");
      }
    } catch {
      res.writeHead(400);
      res.end("bad json");
    }
  });
}

module.exports = {
  MAX_STATE_BODY_BYTES,
  CLAWD_METADATA_ACCEPTED_HEADER,
  sendStateHealthResponse,
  handleStatePost,
};
