"use strict";
const { readCodexClientEphemeral } = require("./codex-session-persistence");

const {
  isNonlocalCodexRequest,
  resolveCodexApprovalRoute,
} = require("./codex-approval-routing");

const {
  CLAWD_SERVER_HEADER,
  CLAWD_SERVER_ID,
  CLAWD_AGENT_ID_HEADER,
  CLAWD_HOOK_PID_HEADER,
  CLAWD_LEGACY_PROCESS_CACHE_HEADER,
  CLAWD_PROCESS_INSTANCE_HEADER,
} = require("../hooks/server-config");
const {
  assessWindowsProcessChainRequest,
  buildShadowComparison,
  processMetadataForState,
} = require("./server-windows-process-metadata");
const { isWslSourced, stripRemoteProcessMetadata } = require("./remote-process-metadata");
const { resolveDshCarrier } = require("./dsh-carrier");
const {
  CODEX_OFFICIAL_HOOK_SOURCE,
  CODEX_SESSION_ROLE_SUBAGENT,
} = require("./server-codex-official-turns");
const {
  isCodexCliOriginator,
  isCodexDesktopOriginator,
} = require("../hooks/codex-originator");
const {
  truncateDeep,
  preparePermissionDetail,
  normalizePermissionSuggestions,
  prepareElicitationToolInput,
  normalizeHookToolUseId,
  normalizeCodexPermissionToolInput,
  buildToolInputFingerprint,
} = require("./server-permission-utils");
const { preparePermissionReminder, NOT_INSPECTED_TAG } = require("./permission-reminder");
const {
  isPermissionReviewEnabled,
  preparePermissionReview,
} = require("./permission-review");
const { shouldScanIrreversibleCommand } = require("./bubble-format");
const { resolveHookAgentId } = require("./server-agent-id");
const { getAgent } = require("../agents/registry");
const { isOpencodeFamily, getFamilyConfig } = require("../agents/opencode-family");
const {
  normalizeOpencodeFamilyBridgeUrl,
  isValidOpencodeFamilyBridgeToken,
} = require("./opencode-family-bridge-url");
const {
  normalizeExternalFamilyPermissionIdentity,
  opencodeFamilyBridgeTokensEqual,
} = require("./opencode-family-permission-identity");
const { resolveSessionIdentity } = require("./session-key");
const { codexProfileIdentity, resolveExtraCodexHookProfile } = require("./codex-profiles");
const {
  assessSessionAutomationIdentity,
} = require("./session-automation-identity");
const {
  INTERACTION_INTENT,
  classifyPermissionInteraction,
  isCodexClaimableMcpTool,
  isDecisionInteraction,
  isValidInteraction,
} = require("./permission-automation-policy");
const { normalizeCodexTurnId } = require("./codex-turn-id");
const { unwrapDeferredTool } = require("../hooks/codebuddy-native-wire");
const { sanitizeShadowRecord } = require("./windows-process-chain-shadow-log");

const MAX_PERMISSION_BODY_BYTES = 524288;
const CLIENT_DISCONNECTED_OPTIONS = Object.freeze({
  disposition: Object.freeze({ reason: "agent_gone", decided: false }),
});

// opencode v2 sends a single shell command as tool_input.resource
// (hooks/opencode-family-plugin/core.mjs buildV2PermissionBody), while the
// destructive-action reminder scans command-carrying fields only. Alias a
// shell `resource` or string `resources` to `command` for the detail/reminder view so a v2
// `rm -rf` is held for a human under permission automation and the bubble
// shows the destructive hint. The raw resource field stays in place for
// display; the stored toolInput keeps the original payload.
function mapOpencodeV2ShellResource(toolName, rawInput) {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return rawInput;
  if (typeof rawInput.command === "string" && rawInput.command) return rawInput;
  if (!shouldScanIrreversibleCommand(toolName)) return rawInput;
  if (typeof rawInput.resource === "string" && rawInput.resource) {
    return { ...rawInput, command: rawInput.resource };
  }
  if (Array.isArray(rawInput.resources) && rawInput.resources.length > 0
    && rawInput.resources.every((resource) => typeof resource === "string")) {
    return { ...rawInput, command: rawInput.resources.join("\n") };
  }
  return rawInput;
}

// ExitPlanMode (Plan Review) and AskUserQuestion (elicitation) happen to
// travel through /permission, but they're UX flows — not approvals the
// sub-gate is named for. Silencing them would break plan-mode and leave
// CC hanging on an elicitation.
//
// The aggregate/split permission bubble gates are also honored here:
// dropping the HTTP connection lets CC/codebuddy fall back to their terminal
// chat prompt. The previous behavior merely skipped showPermissionBubble,
// leaving the request parked in pendingPermissions — CC would then hang for
// 600s before timing out with nothing in the terminal.
function shouldBypassCCBubble(ctx, interaction, agentId) {
  if (isDecisionInteraction(interaction)) return false;
  if (!arePermissionBubblesEnabled(ctx)) return true;
  if (typeof ctx.isAgentPermissionsEnabled !== "function") return false;
  return !ctx.isAgentPermissionsEnabled(agentId);
}

// #451: PermissionRequests fired from inside a Claude Code subagent (Task
// tool) carry agent_id/agent_type in the common hook fields; resolveHookAgentId
// surfaces that as source:"subagent". When the per-agent subagent sub-gate is
// off, dropping the HTTP connection lets CC fall back to its native flow
// (terminal chat prompt, or the background-subagent auto-deny) exactly as if
// Clawd weren't installed — never answer allow/deny on the user's behalf.
// ExitPlanMode / AskUserQuestion stay exempt for the same reason they're
// exempt from shouldBypassCCBubble above.
function shouldBypassCCSubagentBubble(ctx, interaction, agentId, hookIdentity) {
  if (!hookIdentity || hookIdentity.source !== "subagent") return false;
  if (isDecisionInteraction(interaction)) return false;
  if (typeof ctx.isAgentSubagentPermissionsEnabled !== "function") return false;
  return !ctx.isAgentSubagentPermissionsEnabled(agentId);
}

function shouldBypassFamilyBubble(ctx, agentId) {
  if (typeof ctx.isAgentPermissionsEnabled !== "function") return false;
  // Sub-gates stay per-agent: the registry parameterizes the check, it does
  // not merge the user-facing switches (plan §3.5).
  return !ctx.isAgentPermissionsEnabled(agentId);
}

function shouldBypassCodexBubble(ctx) {
  if (!arePermissionBubblesEnabled(ctx)) return true;
  if (typeof ctx.isAgentPermissionsEnabled !== "function") return false;
  return !ctx.isAgentPermissionsEnabled("codex");
}

function shouldBypassQwenCodeBubble(ctx) {
  if (!arePermissionBubblesEnabled(ctx)) return true;
  if (typeof ctx.isAgentPermissionsEnabled !== "function") return false;
  return !ctx.isAgentPermissionsEnabled("qwen-code");
}

function shouldBypassCopilotBubble(ctx) {
  if (!arePermissionBubblesEnabled(ctx)) return true;
  if (typeof ctx.isAgentPermissionsEnabled !== "function") return false;
  return !ctx.isAgentPermissionsEnabled("copilot-cli");
}

function shouldBypassHermesBubble(ctx) {
  if (!arePermissionBubblesEnabled(ctx)) return true;
  if (typeof ctx.isAgentPermissionsEnabled !== "function") return false;
  return !ctx.isAgentPermissionsEnabled("hermes");
}

function shouldBypassDshBubble(ctx) {
  if (!arePermissionBubblesEnabled(ctx)) return true;
  if (typeof ctx.isAgentPermissionsEnabled !== "function") return false;
  return !ctx.isAgentPermissionsEnabled("deepseek-harness");
}

function shouldInterceptCodexPermission(ctx, data, codexProfile) {
  if (typeof ctx.getCodexPermissionMode === "function") {
    const mode = ctx.getCodexPermissionMode();
    if (mode === "intercept") return true;
    if (mode !== "auto") return false;
    const options = codexProfile && !codexProfile.isDefault ? { codexHome: codexProfile.home } : undefined;
    return resolveCodexApprovalRoute(data, options).owner === "clawd";
  }
  // Old callers can still supply the explicit interception gate. With no
  // authoritative settings reader, preserve Codex ownership.
  return typeof ctx.isCodexPermissionInterceptEnabled === "function"
    && ctx.isCodexPermissionInterceptEnabled();
}

// Auto hands remote and WSL requests back to Codex because their transcript is
// not readable here. When the user's global automation would allow such a
// request on the spot, Clawd answers it instead, as Intercept did before Auto
// (#1186). For shell/file tools only the `nonlocal` route reason qualifies; a
// local automatic reviewer chosen in Codex stays in charge. Ordinary
// namespaced MCP tools follow the same rule when the wire request is nonlocal,
// except the Codex `codex_apps` connector namespace. This deliberately
// overrides a per-plugin `approval_mode = "prompt"` on the remote Codex: the
// user's global automation is the authorization the product agreed to.
// Anything that would wait for a human still goes to Codex.
function isCodexAutomationClaimTool(data) {
  if (!data) return false;
  // The route resolves shell/file tools by tool first and nonlocal second, so
  // for these two names `reason === "nonlocal"` is exactly this pure check.
  // Do not call the resolver here: it synchronously reads the transcript and
  // this helper runs before the permission-mode gate.
  if (data.tool_name === "Bash" || data.tool_name === "apply_patch") {
    return isNonlocalCodexRequest(data);
  }
  return isCodexClaimableMcpTool(data.tool_name) && isNonlocalCodexRequest(data);
}

function shouldClaimCodexPermissionForAutomation(ctx, data, probe) {
  if (!isCodexAutomationClaimTool(data)) return false;
  if (typeof ctx.getCodexPermissionMode !== "function"
    || ctx.getCodexPermissionMode() !== "auto") return false;
  if (typeof ctx.wouldAutoAllowPermission !== "function") return false;
  if (shouldBypassCodexBubble(ctx)) return false;
  return ctx.wouldAutoAllowPermission(probe) === true;
}

function isCodexAutomationClaimShape(ctx, data) {
  return !!(
    data
    && isCodexAutomationClaimTool(data)
    && typeof ctx.getCodexPermissionMode === "function"
    && ctx.getCodexPermissionMode() === "auto"
  );
}

function shouldMuteCodexNativeNotificationSound(ctx) {
  if (typeof ctx.isCodexNativeNotificationSoundEnabled !== "function") return false;
  return ctx.isCodexNativeNotificationSoundEnabled() === false;
}

function isOfficialCodexSubagentPermission(agentId, data) {
  return !!(data
    && agentId === "codex"
    && data.hook_source === CODEX_OFFICIAL_HOOK_SOURCE
    && data.codex_session_role === CODEX_SESSION_ROLE_SUBAGENT);
}

function isInteractiveCodexSubagentPermission(agentId, data) {
  return !!(isOfficialCodexSubagentPermission(agentId, data)
    && (
      isCodexCliOriginator(data.codex_originator)
      || isCodexDesktopOriginator(data.codex_originator)
    )
    && data.headless !== true);
}

function isHeadlessPermissionRequest(ctx, sessionId, data, agentId) {
  // An explicit process-level signal always wins. In contrast, Codex state
  // sessions use headless=true for subagents as a presentation/focus policy
  // (keep them out of HUD priority and completion noise). A PermissionRequest
  // from a visible official Agent thread is still interactive, so that state
  // marker must not suppress the approval bubble.
  if (data && data.headless === true) return true;
  if (isOfficialCodexSubagentPermission(agentId, data)) {
    // PermissionRequest may be the first event for a child, before a session
    // exists in memory. Only audited interactive clients may cross the
    // chokepoint; exec/unknown children must fail safe to the native prompt.
    return !isInteractiveCodexSubagentPermission(agentId, data);
  }
  if (ctx && ctx.sessions && typeof ctx.sessions.get === "function") {
    const session = ctx.sessions.get(sessionId);
    if (session && session.headless) {
      return !isInteractiveCodexSubagentPermission(agentId, data);
    }
  }
  return false;
}

function arePermissionBubblesEnabled(ctx) {
  if (typeof ctx.getBubblePolicy === "function") {
    try {
      const policy = ctx.getBubblePolicy("permission");
      if (policy && typeof policy.enabled === "boolean") return policy.enabled;
    } catch {}
  }
  return !ctx.hideBubbles;
}

function normalizeString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function boundedPermissionLogValue(value) {
  if (typeof value !== "string") return "(invalid)";
  const clean = value.replace(/[\u0000-\u001F\u007F-\u009F]/g, " ").trim();
  if (!clean) return "(empty)";
  return clean.length > 120 ? `${clean.slice(0, 119)}…` : clean;
}

function normalizeOpencodeFamilySessionId(agentId, value) {
  const config = getFamilyConfig(agentId);
  if (!config || typeof value !== "string" || !value.trim()) return null;
  const raw = value.trim();
  return raw.startsWith(config.sessionIdPrefix)
    ? raw
    : `${config.sessionIdPrefix}${raw}`;
}

const DSH_REASON_MAX_CHARS = 500;

function normalizeDshReason(value) {
  if (typeof value !== "string") return null;
  let text = value
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  if (text.length > DSH_REASON_MAX_CHARS) {
    text = `${text.slice(0, DSH_REASON_MAX_CHARS - 1).trimEnd()}…`;
  }
  return text;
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

function normalizePositiveInteger(value) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

function applyTerminalSessionOptions(options, data) {
  const tmuxSocket = normalizeTmuxSocket(data.tmux_socket);
  const tmuxClient = normalizeTmuxClient(data.tmux_client);
  const orcaPaneKey = normalizeOrcaPaneKey(data.orca_pane_key);
  if (tmuxSocket) options.tmuxSocket = tmuxSocket;
  if (tmuxClient) options.tmuxClient = tmuxClient;
  if (orcaPaneKey) options.orcaPaneKey = orcaPaneKey;
}

// Every build*PermissionSessionOptions below takes `remoteProfile` and
// `wslSourced` for one reason: their result is spread straight into
// ctx.updateSession (and into the permEntry that focus/liveness reads), so this
// is the single choke point where a PID from the Remote SSH ingress or from a
// WSL hook would otherwise become local session state. See
// remote-process-metadata.js for why `orcaPaneKey`/`cwd`/`host` survive.
function buildCodexPermissionSessionOptions(data, remoteProfile, wslSourced) {
  const sourcePid = normalizePositiveInteger(data.source_pid);
  const rawAgentPid = data.agent_pid ?? data.claude_pid ?? data.cursor_pid;
  const agentPid = normalizePositiveInteger(rawAgentPid);
  const pidChain = Array.isArray(data.pid_chain)
    ? data.pid_chain.filter((n) => Number.isFinite(n) && n > 0).map((n) => Math.floor(n))
    : null;
  const options = {
    agentId: "codex",
    hookSource: CODEX_OFFICIAL_HOOK_SOURCE,
  };
  const ephemeral = readCodexClientEphemeral(data,
    data.hook_source === CODEX_OFFICIAL_HOOK_SOURCE && !remoteProfile && !wslSourced && !data.host);
  if (typeof ephemeral === "boolean") options.codexClientEphemeral = ephemeral;
  if (ephemeral === false) options.transcriptPath = data.transcript_path;

  if (sourcePid) options.sourcePid = sourcePid;
  if (agentPid) options.agentPid = agentPid;
  if (pidChain && pidChain.length) options.pidChain = pidChain;
  applyTerminalSessionOptions(options, data);
  const cwd = normalizeString(data.cwd);
  const host = normalizeString(data.host);
  const platform = normalizeString(data.platform);
  const model = normalizeString(data.model);
  const editor = data.editor === "code" || data.editor === "cursor" ? data.editor : null;
  const codexOriginator = normalizeString(data.codex_originator);
  const codexSource = normalizeString(data.codex_source);
  const codexSessionRole = normalizeString(data.codex_session_role);
  const codexAgentNickname = normalizeString(data.codex_agent_nickname);
  const codexAgentRole = normalizeString(data.codex_agent_role);
  const codexParentThreadId = normalizeString(data.codex_parent_thread_id);
  if (cwd) options.cwd = cwd;
  if (host) options.host = host;
  if (platform) options.platform = platform;
  if (model) options.model = model;
  if (editor) options.editor = editor;
  if (codexOriginator) options.codexOriginator = codexOriginator;
  if (codexSource) options.codexSource = codexSource;
  if (codexSessionRole) options.codexSessionRole = codexSessionRole;
  if (codexAgentNickname) options.codexAgentNickname = codexAgentNickname;
  if (codexAgentRole) options.codexAgentRole = codexAgentRole;
  if (codexParentThreadId) options.codexParentThreadId = codexParentThreadId;
  return stripRemoteProcessMetadata(options, remoteProfile, wslSourced);
}

function buildQwenCodePermissionSessionOptions(data, remoteProfile, wslSourced) {
  const sourcePid = normalizePositiveInteger(data.source_pid);
  const rawAgentPid = data.agent_pid ?? data.claude_pid ?? data.cursor_pid;
  const agentPid = normalizePositiveInteger(rawAgentPid);
  const pidChain = Array.isArray(data.pid_chain)
    ? data.pid_chain.filter((n) => Number.isFinite(n) && n > 0).map((n) => Math.floor(n))
    : null;
  const options = { agentId: "qwen-code" };

  if (sourcePid) options.sourcePid = sourcePid;
  if (agentPid) options.agentPid = agentPid;
  if (pidChain && pidChain.length) options.pidChain = pidChain;
  applyTerminalSessionOptions(options, data);
  const cwd = normalizeString(data.cwd);
  const host = normalizeString(data.host);
  const platform = normalizeString(data.platform);
  const model = normalizeString(data.model);
  if (cwd) options.cwd = cwd;
  if (host) options.host = host;
  if (platform) options.platform = platform;
  if (model) options.model = model;
  return stripRemoteProcessMetadata(options, remoteProfile, wslSourced);
}

function buildCopilotPermissionSessionOptions(data, remoteProfile, wslSourced) {
  const sourcePid = normalizePositiveInteger(data.source_pid);
  const agentPid = normalizePositiveInteger(data.agent_pid);
  const pidChain = Array.isArray(data.pid_chain)
    ? data.pid_chain.filter((n) => Number.isFinite(n) && n > 0).map((n) => Math.floor(n))
    : null;
  const options = { agentId: "copilot-cli" };

  if (sourcePid) options.sourcePid = sourcePid;
  if (agentPid) options.agentPid = agentPid;
  if (pidChain && pidChain.length) options.pidChain = pidChain;
  applyTerminalSessionOptions(options, data);
  const cwd = normalizeString(data.cwd);
  const host = normalizeString(data.host);
  if (cwd) options.cwd = cwd;
  if (host) options.host = host;
  return stripRemoteProcessMetadata(options, remoteProfile, wslSourced);
}

function buildHermesPermissionSessionOptions(data, remoteProfile, wslSourced) {
  const sourcePid = normalizePositiveInteger(data.source_pid);
  const agentPid = normalizePositiveInteger(data.agent_pid);
  const pidChain = Array.isArray(data.pid_chain)
    ? data.pid_chain.filter((n) => Number.isFinite(n) && n > 0).map((n) => Math.floor(n))
    : null;
  const options = { agentId: "hermes" };

  if (sourcePid) options.sourcePid = sourcePid;
  if (agentPid) options.agentPid = agentPid;
  if (pidChain && pidChain.length) options.pidChain = pidChain;
  applyTerminalSessionOptions(options, data);
  const cwd = normalizeString(data.cwd);
  if (cwd) options.cwd = cwd;
  const editor = normalizeString(data.editor);
  if (editor) options.editor = editor;
  return stripRemoteProcessMetadata(options, remoteProfile, wslSourced);
}

function buildZcodePermissionSessionOptions(data, remoteProfile, wslSourced) {
  const sourcePid = normalizePositiveInteger(data.source_pid);
  const agentPid = normalizePositiveInteger(data.agent_pid);
  const pidChain = Array.isArray(data.pid_chain)
    ? data.pid_chain.filter((n) => Number.isFinite(n) && n > 0).map((n) => Math.floor(n))
    : null;
  const options = { agentId: "zcode" };

  if (sourcePid) options.sourcePid = sourcePid;
  if (agentPid) options.agentPid = agentPid;
  if (pidChain && pidChain.length) options.pidChain = pidChain;
  applyTerminalSessionOptions(options, data);
  const cwd = normalizeString(data.cwd);
  const host = normalizeString(data.host);
  const model = normalizeString(data.model);
  if (cwd) options.cwd = cwd;
  if (host) options.host = host;
  if (model) options.model = model;
  return stripRemoteProcessMetadata(options, remoteProfile, wslSourced);
}

function buildDshPermissionSessionOptions(data, remoteProfile, wslSourced) {
  const sourcePid = normalizePositiveInteger(data.source_pid);
  const agentPid = normalizePositiveInteger(data.agent_pid);
  const pidChain = Array.isArray(data.pid_chain)
    ? data.pid_chain.filter((n) => Number.isFinite(n) && n > 0).map((n) => Math.floor(n))
    : null;
  const options = { agentId: "deepseek-harness" };
  if (sourcePid) options.sourcePid = sourcePid;
  if (agentPid) options.agentPid = agentPid;
  if (pidChain && pidChain.length) options.pidChain = pidChain;
  applyTerminalSessionOptions(options, data);
  const cwd = normalizeString(data.cwd);
  if (cwd) options.cwd = cwd;
  // The permission card may arrive before any session lifecycle event, so the
  // desktop carrier has to land on the permission record itself. That record
  // is what `buildPermissionFocusEntry` copies into the fallback focus entry.
  const carrier = resolveDshCarrier({
    agentId: "deepseek-harness",
    hookSource: normalizeString(data.hook_source),
    value: data.dsh_carrier,
    remoteProfile,
    wslSourced,
  });
  if (carrier) options.dshCarrier = carrier;
  return stripRemoteProcessMetadata(options, remoteProfile, wslSourced);
}

function sendCodexPermissionNoDecision(res) {
  res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
  res.end();
}

// opencode v2 (issue #1039): the evaluate hook treats 204 as "no decision"
// and leaves the permission effect untouched — native ask UI takes over.
function sendOpencodeV2PermissionNoDecision(res) {
  res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
  res.end();
}

function sendQwenCodePermissionNoDecision(res) {
  res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
  res.end();
}

function sendCopilotPermissionNoDecision(res) {
  res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
  res.end();
}

function sendZcodePermissionNoDecision(res) {
  res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
  res.end();
}

function sendPiPermissionAllow(res) {
  const responseBody = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: { behavior: "allow" },
    },
  });
  res.writeHead(200, {
    "Content-Type": "application/json",
    [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID,
  });
  res.end(responseBody);
}

function sendAntigravityPermissionNoDecision(res) {
  res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
  res.end();
}

function sendHermesPermissionNoDecision(res) {
  res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
  res.end();
}

function sendDshPermissionNoDecision(res) {
  res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
  res.end();
}

function sendGenericPermissionNoDecision(res) {
  res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
  res.end();
}

// Turning off the desktop permission bubble (arePermissionBubblesEnabled ===
// false) means "don't show a window on this computer" — it must not also
// silence Telegram remote approval, since that's a separate channel the user
// may still be relying on. Builds a permEntry with no bubble (bubble stays
// null forever) and hands it straight to Telegram. Returns true if Telegram
// picked it up — caller must leave the HTTP connection open; it's answered
// later via the normal resolvePermissionEntry path. Returns false if there's
// nowhere to send it (Telegram not configured/enabled), in which case the
// caller keeps the pre-existing destroy-connection/native-chat-fallback
// behavior.
function tryRemoteOnlyApproval(ctx, fields) {
  const { res } = fields;
  const permEntry = {
    ...fields,
    bubble: null,
    hideTimer: null,
    resolvedSuggestion: null,
    createdAt: Date.now(),
    // Never gets a desktop bubble (that's the whole point of this path) —
    // lets the bubble-stack layout skip it instead of reserving an empty slot.
    remoteOnly: true,
  };
  const abortHandler = () => {
    if (res.writableFinished) return;
    ctx.permLog("abortHandler fired (remote-only, bubbles disabled)");
    // no-decision, not deny: the agent went away (timeout/exit) — nobody
    // denied anything. The socket is already closed so no response is sent
    // either way; this only keeps the remote-card status line honest
    // ("no decision" instead of "denied") when the card is cancelled.
    ctx.resolvePermissionEntry(
      permEntry,
      "no-decision",
      "Client disconnected",
      CLIENT_DISCONNECTED_OPTIONS
    );
  };
  permEntry.abortHandler = abortHandler;
  res.on("close", abortHandler);
  addPendingPermission(ctx, permEntry);

  if (typeof ctx.maybeAutoResolveSessionPermission === "function") {
    try {
      if (ctx.maybeAutoResolveSessionPermission(permEntry, { sessionOnly: true })) {
        return { handled: true, resolution: "session-automation" };
      }
    } catch (err) {
      ctx.permLog(`session automation check failed (remote-only): ${err && err.message ? err.message : err}`);
    }
  }

  let started = false;
  if (typeof ctx.maybeStartRemoteApproval === "function") {
    try {
      started = !!ctx.maybeStartRemoteApproval(permEntry);
    } catch (err) {
      ctx.permLog(`telegram remote approval start failed (remote-only): ${err && err.message ? err.message : err}`);
      started = false;
    }
  }

  if (!started) {
    removePendingPermission(ctx, permEntry, "remote-only-approval-unavailable");
    res.removeListener("close", abortHandler);
    return { handled: false, resolution: "unhandled" };
  }

  // Only after a remote client actually took the request: a card is on its
  // way, so the pet's PermissionRequest notification animation has something
  // to announce. Playing it before the `started` check meant a no-op flash
  // when Telegram wasn't available and the caller fell back to res.destroy().
  try {
    ctx.updateSession(fields.sessionId, "notification", "PermissionRequest", {
      agentId: fields.agentId,
      profileId: fields.profileId,
      rawSessionId: fields.rawSessionId,
      ...(fields.host ? { host: fields.host } : {}),
      sessionAutomationIdentity: fields.sessionAutomationIdentity,
    });
  } catch (err) {
    // The remote client has already accepted the request, so an uncaught
    // session-update error would leave a pending entry and a stale remote card
    // while the outer route emits 500. Resolve through the normal no-decision
    // path so the remote channel is cancelled and the agent regains control.
    ctx.permLog(`remote-only session update failed: ${err && err.message ? err.message : err}`);
    try {
      ctx.resolvePermissionEntry(
        permEntry,
        "no-decision",
        "Remote-only permission session update failed"
      );
    } catch (resolveErr) {
      ctx.permLog(`remote-only rollback failed: ${resolveErr && resolveErr.message ? resolveErr.message : resolveErr}`);
      removePendingPermission(ctx, permEntry, "remote-only-session-update-failed");
      res.removeListener("close", abortHandler);
      try { res.destroy(); } catch {}
    }
    return { handled: true, resolution: "session-update-failed" };
  }
  if (typeof ctx.syncPermissionShortcuts === "function") {
    try { ctx.syncPermissionShortcuts(); } catch {}
  }
  ctx.permLog(`permission bubbles disabled, routed to Telegram-only approval: tool=${fields.toolName} session=${fields.sessionId}`);
  return { handled: true, resolution: "remote" };
}

const REVIEW_CANCELLED = Symbol("permission-review-cancelled");

const inFlightOpencodeFamilyReviews = new Set();

function registerInFlightOpencodeFamilyReview(identity) {
  const normalized = normalizeExternalFamilyPermissionIdentity(identity);
  if (!normalized) return null;
  const record = { identity: normalized, resolvedExternally: false };
  inFlightOpencodeFamilyReviews.add(record);
  return record;
}

function markInFlightOpencodeFamilyReviewResolvedExternally(identity) {
  const normalized = normalizeExternalFamilyPermissionIdentity(identity);
  if (!normalized) return 0;
  let marked = 0;
  for (const record of inFlightOpencodeFamilyReviews) {
    const candidate = record.identity;
    if (
      candidate.agentId !== normalized.agentId
      || candidate.requestId !== normalized.requestId
      || candidate.sessionId !== normalized.sessionId
      || candidate.bridgeUrl !== normalized.bridgeUrl
      || !opencodeFamilyBridgeTokensEqual(candidate.bridgeToken, normalized.bridgeToken)
    ) continue;
    record.resolvedExternally = true;
    marked++;
  }
  return marked;
}

function unregisterInFlightOpencodeFamilyReview(record) {
  if (record) inFlightOpencodeFamilyReviews.delete(record);
}

// Request-scoped external review (#995).
//
// The review is awaited before the permEntry exists, so the usual
// `res.on("close", abortHandler)` registration in every branch is too late: a
// client that disconnects while the gate runs would leave a ghost card and a
// child process occupying a concurrency slot. This scopes the review to the
// request:
//
//   - `close` on the response aborts the child immediately;
//   - after the await, DND / agent-disabled and the caller's branch-specific
//     gates are re-checked, because the result was authorized for the state at
//     accept time, not for the state now;
//   - a cancelled review never becomes a verdict. The caller's onCancelled
//     fallback runs and no entry is created.
//
// `res` may be null (opencode v1): that branch has already answered 200 and
// the response's `close` says nothing about the request, which lives in the
// plugin's bridge until the reverse reply.
// The global bubble toggle is intentionally not a generic cancellation: some
// branches keep Telegram/Feishu remote-only approval alive when the desktop
// window is disabled. Those branches pass their own narrower re-check below.
function reviewAuthorizationChanged(ctx, agentId, branchAuthorizationChanged) {
  try {
    if (ctx.doNotDisturb) return "dnd";
    if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled(agentId)) return "agent-disabled";
  } catch (_err) {
    return "authorization-unreadable";
  }
  if (typeof branchAuthorizationChanged === "function") {
    try {
      const changed = branchAuthorizationChanged();
      if (changed) return typeof changed === "string" ? changed : "branch-authorization-changed";
    } catch (_err) {
      return "authorization-unreadable";
    }
  }
  return null;
}

async function settlePermissionReview(ctx, res, options = {}) {
  const {
    onCancelled,
    authorizationChanged,
    recordRequestHookEvent,
    ...reviewOptions
  } = options;
  const controller = new AbortController();
  const abortForClose = () => {
    if (!controller.signal.aborted) controller.abort("client-disconnected");
  };
  const watched = !!res && typeof res.once === "function";
  if (watched) res.once("close", abortForClose);
  let result;
  try {
    result = await preparePermissionReview({
      ctx,
      ...reviewOptions,
      signal: controller.signal,
    });
  } catch (err) {
    // preparePermissionReview resolves by contract; this is a defensive net so
    // a surprise cannot leave the request unanswered.
    result = { permissionReview: null, cancelled: true, reason: "review-error" };
    if (typeof ctx.permLog === "function") {
      ctx.permLog(`external review: unexpected failure (${err && err.message ? err.message : err}) tool=${options.toolName || "(missing)"} session=${options.sessionId}`);
    }
  } finally {
    if (watched) res.removeListener("close", abortForClose);
  }

  let reason = result.cancelled === true
    ? (result.reason || "cancelled")
    : (controller.signal.aborted ? "client-disconnected" : null);
  if (!reason && res && res.destroyed === true) reason = "client-disconnected";
  const changed = reason
    ? null
    : reviewAuthorizationChanged(ctx, options.agentId, authorizationChanged);
  if (changed) reason = changed;

  if (!reason) return result.permissionReview;
  if (typeof ctx.permLog === "function") {
    ctx.permLog(`external review: request no longer actionable (${reason}) — discarding result tool=${options.toolName || "(missing)"} session=${options.sessionId} agent=${options.agentId || "unknown"}`);
  }
  if (recordRequestHookEvent && typeof recordRequestHookEvent === "object") {
    const recordCancellation = reason === "dnd"
      ? recordRequestHookEvent.droppedByDnd
      : reason === "agent-disabled"
        ? recordRequestHookEvent.droppedByDisabled
        : recordRequestHookEvent.accepted;
    if (typeof recordCancellation === "function") recordCancellation();
  }
  if (typeof onCancelled === "function") onCancelled(reason);
  return REVIEW_CANCELLED;
}

function startRemoteApproval(ctx, permEntry) {
  if (
    permEntry
    && isDecisionInteraction(permEntry.interaction)
    && permEntry.interaction.intent === INTERACTION_INTENT.PLAN_REVIEW
  ) return;
  if (typeof ctx.maybeStartRemoteApproval !== "function") return;
  try {
    ctx.maybeStartRemoteApproval(permEntry);
  } catch (err) {
    ctx.permLog(`telegram remote approval start failed: ${err && err.message ? err.message : err}`);
  }
}

function addPendingPermission(ctx, permEntry) {
  // Safety net for the destructive-action reminder: every path above derives a
  // view from the accepted request, and a runtime test asserts that none of them
  // land here without one. If a path added later does, it must fail toward the
  // human -- an absent view is "not inspected", never "unmatched".
  if (permEntry && permEntry.permissionReminder === undefined) {
    permEntry.permissionReminder = { hold: true, tag: NOT_INSPECTED_TAG };
    if (typeof ctx.permLog === "function") {
      ctx.permLog(`destructive reminder: no view derived for tool=${permEntry.toolName || "(missing)"} agent=${permEntry.agentId || "unknown"} — treating as not inspected`);
    }
  }
  // Same fail-closed net for the optional external review command (#995): a
  // configured review that a path forgot to stamp holds the request instead of
  // letting it become an unreviewed automatic allow. `null` is the deliberate
  // "not configured at accept time" value, so only `undefined` is suspicious.
  if (permEntry && permEntry.permissionReview === undefined && isPermissionReviewEnabled(ctx)) {
    permEntry.permissionReview = {
      configured: true,
      hold: true,
      tag: NOT_INSPECTED_TAG,
      note: null,
      warning: false,
      exitCode: null,
    };
    if (typeof ctx.permLog === "function") {
      ctx.permLog(`external review: no verdict derived for tool=${permEntry.toolName || "(missing)"} agent=${permEntry.agentId || "unknown"} — treating as not reviewed`);
    }
  }
  if (typeof ctx.addPendingPermission === "function") {
    return ctx.addPendingPermission(permEntry);
  }
  ctx.pendingPermissions.push(permEntry);
  return permEntry;
}

function removePendingPermission(ctx, permEntry, reason) {
  if (typeof ctx.removePendingPermission !== "function") {
    throw new TypeError("permission route requires ctx.removePendingPermission");
  }
  return ctx.removePendingPermission(permEntry, reason);
}

function handlePermissionPost(req, res, options) {
  const {
    ctx,
    createRequestHookRecorder,
    remoteProfile = null,
    isWinHost = process.platform === "win32",
    windowsProcessChainRuntime = null,
    resolveWindowsProcessMetadata = null,
    recordWindowsProcessChainShadow = null,
  } = options;
  ctx.permLog(`/permission hit | DND=${ctx.doNotDisturb} pending=${ctx.pendingPermissions.length}`);
  let body = "";
  let bodySize = 0;
  let tooLarge = false;
  req.on("data", (chunk) => {
    if (tooLarge) return;
    bodySize += chunk.length;
    if (bodySize > MAX_PERMISSION_BODY_BYTES) { tooLarge = true; return; }
    body += chunk;
  });
  req.on("end", async () => {
    if (tooLarge) {
      // Never forge a user deny on a transport-level rejection: the agent id
      // is not even parsed yet, and qwen/zcode hooks would pass a
      // hookSpecificOutput deny straight into the agent as a real decision.
      // Destroy the socket instead — CC/CodeBuddy fall back to their chat
      // prompt, qwen/zcode emit "{}" and their native permission flow runs.
      ctx.permLog("SKIPPED: permission payload too large -> connection closed, native fallback");
      try { res.destroy(); } catch {}
      return;
    }

    let data;
    try {
      data = JSON.parse(body);
    } catch {
      res.writeHead(400);
      res.end("bad json");
      return;
    }
    const requestHeaders = req && req.headers && typeof req.headers === "object"
      ? req.headers
      : {};
    const hasPermissionEventDiscriminator = !!data
      && typeof data === "object"
      && Object.prototype.hasOwnProperty.call(data, "permission_event");
    const hookIdentity = resolveHookAgentId(data, {
      customAgentIds: typeof ctx.getCustomAgentIds === "function" ? ctx.getCustomAgentIds() : [],
      headerAgentId: requestHeaders[CLAWD_AGENT_ID_HEADER.toLowerCase()],
    });
    // Lifecycle cleanup is not a new PermissionRequest. Do not even construct a
    // request recorder for it, otherwise a no-op completion can appear in the
    // hook-event ring as user-facing permission activity.
    const recordRequestHookEvent = hasPermissionEventDiscriminator
      ? {
        accepted() {},
        droppedByDisabled() {},
        droppedByDnd() {},
        droppedInvalidAgent() {},
        droppedUnsupported() {},
      }
      : createRequestHookRecorder(hookIdentity, data, "permission");
    if (hookIdentity.rejected) {
      recordRequestHookEvent.droppedInvalidAgent();
      sendGenericPermissionNoDecision(res);
      return;
    }
    if (hookIdentity.source === "custom") {
      recordRequestHookEvent.droppedUnsupported();
      sendGenericPermissionNoDecision(res);
      return;
    }
    const { agentId } = hookIdentity;
    if (hasPermissionEventDiscriminator && !isOpencodeFamily(agentId)) {
      res.writeHead(200, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
      res.end("ok");
      ctx.permLog(`permission lifecycle no-op: unsupported agent=${agentId || "unknown"}`);
      return;
    }
    const trustedProfileId = remoteProfile && typeof remoteProfile.profileId === "string"
      ? remoteProfile.profileId
      : "local";
    const trustedDisplayHost = remoteProfile && typeof remoteProfile.displayHost === "string"
      ? remoteProfile.displayHost
      : null;
    // A WSL hook reports Linux PIDs that can alias live processes on this
    // Windows host, so they are stripped exactly like Remote SSH metadata.
    const wslSourced = isWslSourced({ wslDistro: data.wsl_distro, host: data.host });
    const codexProfile = resolveExtraCodexHookProfile(ctx, data, { agentId, remoteProfile, wslSourced });
    // Intentional exception to the WSL PID strip: per-session automation
    // eligibility only strips Remote SSH, never WSL, to preserve the pre-fix
    // user-visible automation. Its trust therefore ends on session timeout,
    // not process exit (known gap, tracked).
    const automationAgentPid = stripRemoteProcessMetadata(
      { agentPid: normalizePositiveInteger(data.agent_pid) },
      remoteProfile
    ).agentPid;
    const sessionAutomationIdentity = assessSessionAutomationIdentity({
      agentId,
      channel: "permission",
      event: data.hook_event_name || data.event || "PermissionRequest",
      // This must stay the original wire value. In particular, do not feed the
      // "default" fallbacks below back into the eligibility decision.
      rawSessionId: data.session_id,
      profileId: trustedProfileId,
      hookSource: data.hook_source || (agentId === "codebuddy" && hookIdentity.source === "header" ? "codebuddy-http" : undefined),
      codexOriginator: data.codex_originator,
      codexSource: data.codex_source,
      agentPid: automationAgentPid,
      codebuddyClient: data.client || data.codebuddy_client,
      transcriptPath: data.transcript_path,
      host: data.host,
      wslDistro: data.wsl_distro || (wslSourced ? "wsl" : null),
      headless: data.headless,
      session: agentId === "codebuddy" ? ctx.sessions.get(resolveSessionIdentity(data.session_id, trustedProfileId).sessionId) : undefined,
    });
    const resolvePermissionSession = (value, fallback) => codexProfile
      ? codexProfileIdentity(value, codexProfile, fallback)
      : resolveSessionIdentity(value, trustedProfileId, fallback);
    // The route owns this identity: callers cannot choose the profile, and the
    // raw id must survive canonical Map-key normalization on both local and
    // remote requests. The display host remains remote-only.
    const trustedSessionFields = (sessionIdentity) => ({
      profileId: sessionIdentity.profileId,
      rawSessionId: sessionIdentity.rawSessionId,
      ...(codexProfile ? { codexProfileId: codexProfile.id, codexProfileLabel: codexProfile.label } : {}),
      ...(trustedProfileId !== "local" && trustedDisplayHost ? { host: trustedDisplayHost } : {}),
    });

    try {
      // ── opencode-family branch (opencode + opencode-derived runtimes) ──
      // The family plugin (hooks/opencode-family-plugin/) posts fire-and-forget.
      // We always 200 ACK immediately; the user's decision routes through
      // the plugin's reverse bridge (see permission.js
      // replyOpencodeFamilyPermission). This means no res is retained on the
      // permEntry, no res.on("close") abort handler, and hideBubbles
      // degrades to "TUI only" (plugin doesn't wait on us).
      //
      // DND handling is branch-specific: the plugin cannot observe the
      // HTTP response (fire-and-forget), so a generic HTTP deny would
      // leave the TUI hanging until timeout. Instead we route DND
      // through the same reverse bridge the plugin uses for replies.
      if (isOpencodeFamily(agentId)) {
        // ── opencode v2 blocking sub-branch (issue #1039) ──
        // The v2 plugin (hooks/opencode-plugin-v2/, `plugins` config key) no
        // longer uses the reverse bridge: its permission evaluate hook blocks
        // on this very request, and the decision IS the response body
        // ({ decision: "allow" | "always" | "deny" }). Every "Clawd stays out"
        // path answers 204 no-decision — the hook leaves the effect untouched
        // and opencode's native ask UI takes over. DND therefore needs no
        // special bridge routing here (unlike the v1 fire-and-forget flow
        // below): a 204 IS the no-decision fallback.
        if (data.hook_source === "opencode-plugin-v2") {
          if (hasPermissionEventDiscriminator) {
            // v2 has no lifecycle posts (the evaluate hook resolves inline).
            recordRequestHookEvent.accepted();
            ctx.permLog(`${agentId} v2 permission lifecycle no-op: unsupported event`);
            sendOpencodeV2PermissionNoDecision(res);
            return;
          }

          const toolName = typeof data.tool_name === "string" && data.tool_name ? data.tool_name : "unknown";
          const interaction = classifyPermissionInteraction({
            agentId,
            eventKind: "permission",
            toolName,
          });

          if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled(agentId)) {
            recordRequestHookEvent.droppedByDisabled();
            ctx.permLog(`${agentId} disabled -> no decision, native prompt fallback (tool=${toolName})`);
            sendOpencodeV2PermissionNoDecision(res);
            return;
          }

          const rawInput = data.tool_input && typeof data.tool_input === "object" ? data.tool_input : {};
          const toolInput = truncateDeep(rawInput);
          const viewInput = mapOpencodeV2ShellResource(toolName, rawInput);
          const permissionDetail = preparePermissionDetail(toolName, viewInput);
          const permissionReminder = preparePermissionReminder(toolName, viewInput);
          const sessionIdentity = resolvePermissionSession(data.session_id, "default");
          const sessionId = sessionIdentity.sessionId;
          const requestId = typeof data.request_id === "string" ? data.request_id : null;
          const alwaysCandidates = Array.isArray(data.always) ? data.always : [];

          ctx.permLog(`${agentId} v2 perm (blocking): tool=${toolName} session=${sessionId} req=${requestId} always=${alwaysCandidates.length}`);

          if (ctx.doNotDisturb) {
            recordRequestHookEvent.droppedByDnd();
            ctx.permLog(`${agentId} v2 DND -> no decision, native prompt fallback — request=${requestId}`);
            sendOpencodeV2PermissionNoDecision(res);
            return;
          }

          if (isHeadlessPermissionRequest(ctx, sessionId, data, agentId)) {
            recordRequestHookEvent.accepted();
            ctx.permLog(`${agentId} v2 headless session=${sessionId} -> no decision, native prompt fallback — request=${requestId}`);
            sendOpencodeV2PermissionNoDecision(res);
            return;
          }

          // Per-family sub-gate (e.g. permissionsEnabled=false for opencode)
          // keeps Clawd fully out of the loop, including remote channels.
          const v2SubGateBypass = shouldBypassFamilyBubble(ctx, agentId);
          if (v2SubGateBypass) {
            recordRequestHookEvent.accepted();
            ctx.permLog(`${agentId} v2 bubble hidden (subGateBypass) -> no decision, native prompt fallback (tool=${toolName})`);
            sendOpencodeV2PermissionNoDecision(res);
            return;
          }

          // Optional external review (#995), settled before the remote-only and
          // automatic-allow paths below. Conditionally awaited so the feature
          // being off keeps the handler synchronous.
          const permissionReview = isPermissionReviewEnabled(ctx)
            ? await settlePermissionReview(ctx, res, {
              agentId,
              recordRequestHookEvent,
              sessionId,
              sessionAutomationIdentity,
              interaction,
              toolName,
              toolInput: rawInput,
              cwd: typeof data.cwd === "string" ? data.cwd : "",
              permissionReminder: permissionReminder.permissionReminder,
              // A v2 permission request blocks on its response: a request
              // whose authorization changed mid-review (DND, agent disabled)
              // gets the same no-decision the pre-review gate would have sent.
              // A disconnected client has nobody left to answer.
              authorizationChanged: () => shouldBypassFamilyBubble(ctx, agentId)
                ? "family-bubbles-disabled"
                : null,
              onCancelled: () => {
                if (!res.headersSent && !res.destroyed) sendOpencodeV2PermissionNoDecision(res);
              },
            })
            : null;
          if (permissionReview === REVIEW_CANCELLED) {
            return;
          }

          // Global bubble switch only means "no desktop window": Telegram /
          // Feishu remote-only approval stays alive (same contract as zcode).
          if (!arePermissionBubblesEnabled(ctx)) {
            recordRequestHookEvent.accepted();
            const remoteOnlyResult = tryRemoteOnlyApproval(ctx, {
              res, sessionId, toolName, toolInput,
              agentId, isOpencodeV2: true, interaction, sessionAutomationIdentity,
              cwd: typeof data.cwd === "string" ? data.cwd : "",
              ...trustedSessionFields(sessionIdentity),
              ...permissionReminder,
              permissionReview,
            });
            if (remoteOnlyResult.handled) return;
            ctx.permLog(`${agentId} v2 permission bubbles disabled, no remote approval -> no decision, native prompt fallback (tool=${toolName})`);
            sendOpencodeV2PermissionNoDecision(res);
            return;
          }

          const permEntry = {
            res,
            abortHandler: null,
            suggestions: [],
            sessionId,
            ...trustedSessionFields(sessionIdentity),
            bubble: null,
            hideTimer: null,
            toolName,
            toolInput,
            ...permissionDetail,
            ...permissionReminder,
            permissionReview,
            resolvedSuggestion: null,
            createdAt: Date.now(),
            interaction,
            sessionAutomationIdentity,
            agentId,
            isOpencodeV2: true,
            familyRequestId: requestId,
            familyAlwaysCandidates: alwaysCandidates,
            familyPatterns: [],
            // v2 runs inside the shared background service: the plugin sends
            // no process-tree fields, so terminal focus degrades gracefully.
            cwd: typeof data.cwd === "string" ? data.cwd : "",
            agentPid: Number.isInteger(data.agent_pid) ? data.agent_pid : null,
          };
          const abortHandler = () => {
            if (res.writableFinished) return;
            ctx.permLog("abortHandler fired (opencode-v2)");
            ctx.resolvePermissionEntry(permEntry, "no-decision", "Client disconnected");
          };
          permEntry.abortHandler = abortHandler;
          res.on("close", abortHandler);

          addPendingPermission(ctx, permEntry);
          ctx.updateSession(sessionId, "notification", "PermissionRequest", {
            agentId,
            sessionAutomationIdentity,
            ...trustedSessionFields(sessionIdentity),
          });

          ctx.permLog(`${agentId} v2 showing bubble: tool=${toolName} session=${sessionId} stack=${ctx.pendingPermissions.length}`);
          recordRequestHookEvent.accepted();
          try {
            ctx.showPermissionBubble(permEntry);
          } catch (bubbleErr) {
            ctx.permLog(`${agentId} v2 bubble failed: ${bubbleErr && bubbleErr.message} -> no decision`);
            removePendingPermission(ctx, permEntry, "opencode-v2-bubble-failed");
            if (permEntry.abortHandler) res.removeListener("close", permEntry.abortHandler);
            sendOpencodeV2PermissionNoDecision(res);
            return;
          }
          startRemoteApproval(ctx, permEntry);
          return;
        }

        res.writeHead(200, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
        res.end("ok");

        if (hasPermissionEventDiscriminator) {
          if (data.permission_event !== "replied") {
            ctx.permLog(`${agentId} permission lifecycle no-op: unsupported event`);
            return;
          }

          const rawSessionId = normalizeOpencodeFamilySessionId(agentId, data.session_id);
          const requestId = typeof data.request_id === "string" && data.request_id
            ? data.request_id
            : null;
          const bridgeUrl = normalizeOpencodeFamilyBridgeUrl(data.lifecycle_bridge_url);
          const bridgeToken = isValidOpencodeFamilyBridgeToken(data.lifecycle_bridge_token)
            ? data.lifecycle_bridge_token
            : null;
          if (!rawSessionId || !requestId || !bridgeUrl || !bridgeToken) {
            const reason = !rawSessionId
              ? "missing session_id"
              : !requestId
                ? "missing request_id"
                : !bridgeUrl
                  ? "invalid lifecycle_bridge_url"
                  : "invalid lifecycle_bridge_token";
            ctx.permLog(`${agentId} permission lifecycle no-op: ${reason}`);
            return;
          }

          const sessionIdentity = resolvePermissionSession(rawSessionId, rawSessionId);
          const dismissed = typeof ctx.dismissOpencodeFamilyPermissionResolvedExternally === "function"
            ? ctx.dismissOpencodeFamilyPermissionResolvedExternally({
              agentId,
              requestId,
              sessionId: sessionIdentity.sessionId,
              bridgeUrl,
              bridgeToken,
            })
            : 0;
          const reviewMarked = dismissed === 0
            && markInFlightOpencodeFamilyReviewResolvedExternally({
              agentId,
              requestId,
              sessionId: sessionIdentity.sessionId,
              bridgeUrl,
              bridgeToken,
            }) > 0;
          ctx.permLog(`${agentId} permission lifecycle replied: request=${boundedPermissionLogValue(requestId)} matched=${dismissed}`);
          if (reviewMarked) {
            ctx.permLog(`${agentId} permission lifecycle replied during external review — request marked resolved; no stale bubble will be queued`);
          }
          return;
        }

        const toolName = typeof data.tool_name === "string" && data.tool_name ? data.tool_name : "unknown";
        const interaction = classifyPermissionInteraction({
          agentId,
          eventKind: "permission",
          toolName,
        });

        // Agent gate: same silent-drop semantics as DND — plugin is
        // fire-and-forget, so 200 ACK satisfies it; skipping the bridge
        // reply lets the host TUI fall back to its built-in prompt.
        if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled(agentId)) {
          recordRequestHookEvent.droppedByDisabled();
          ctx.permLog(`${agentId} disabled → silent drop, TUI fallback`);
          return;
        }

        const rawInput = data.tool_input && typeof data.tool_input === "object" ? data.tool_input : {};
        const toolInput = truncateDeep(rawInput);
        const permissionDetail = preparePermissionDetail(toolName, rawInput);
        const permissionReminder = preparePermissionReminder(toolName, rawInput);
        const sessionIdentity = resolvePermissionSession(data.session_id, "default");
        const sessionId = sessionIdentity.sessionId;
        const requestId = typeof data.request_id === "string" ? data.request_id : null;
        const bridgeUrl = normalizeOpencodeFamilyBridgeUrl(data.bridge_url);
        const bridgeToken = isValidOpencodeFamilyBridgeToken(data.bridge_token)
          ? data.bridge_token
          : "";
        const alwaysCandidates = Array.isArray(data.always) ? data.always : [];
        const patterns = Array.isArray(data.patterns) ? data.patterns : [];

        ctx.permLog(`${agentId} perm: tool=${toolName} session=${sessionId} req=${requestId} bridge=${bridgeUrl} always=${alwaysCandidates.length}`);

        // bridge_url/bridge_token are required — this is the reverse
        // channel Clawd uses to send the decision back to the plugin,
        // which then calls the host's in-process Hono route. Without it
        // we have no way to resolve the pending permission.
        if (!requestId || !bridgeUrl || !bridgeToken) {
          const missing = !requestId ? "request_id" : (!bridgeUrl ? "valid bridge_url" : "valid bridge_token");
          recordRequestHookEvent.accepted();
          ctx.permLog(`SKIPPED ${agentId} perm: missing ${missing}`);
          return;
        }

        // DND: drop silently — do NOT reply via bridge. The host TUI
        // will fall back to its built-in permission prompt so the user
        // can confirm in the terminal themselves. Spike 2026-04-06
        // confirmed this works: TUI shows Allow/Reject without hanging.
        if (ctx.doNotDisturb) {
          recordRequestHookEvent.droppedByDnd();
          ctx.permLog(`${agentId} DND → silent drop, TUI fallback — request=${requestId}`);
          return;
        }

        if (isHeadlessPermissionRequest(ctx, sessionId, data, agentId)) {
          recordRequestHookEvent.accepted();
          ctx.permLog(`${agentId} headless session=${sessionId} → silent drop, TUI fallback — request=${requestId}`);
          return;
        }

        // No HTTP connection to hold open — only degradation is to
        // not render a bubble and let the TUI prompt handle it.
        const familySubGateBypass = shouldBypassFamilyBubble(ctx, agentId);
        if (!arePermissionBubblesEnabled(ctx) || familySubGateBypass) {
          recordRequestHookEvent.accepted();
          ctx.permLog(`${agentId} bubble hidden: tool=${toolName} — TUI fallback (permissionBubblesEnabled=${arePermissionBubblesEnabled(ctx)} subGateBypass=${familySubGateBypass})`);
          return;
        }

        // Optional external review (#995), settled before the entry can reach
        // the automatic-allow path in showPermissionBubble(). Conditionally
        // awaited: with the feature off this branch stays synchronous, which
        // the opencode-family ACK/enqueue contract depends on.
        //
        // `null` response on purpose: this branch already answered 200, so the
        // response's `close` says nothing about the request -- the request
        // lives in the plugin's bridge until the reverse reply, and its fate
        // is resolved through the entry's own lifecycle.
        const reviewEnabled = isPermissionReviewEnabled(ctx);
        const reviewRegistration = reviewEnabled
          ? registerInFlightOpencodeFamilyReview({
            agentId,
            requestId,
            sessionId,
            bridgeUrl,
            bridgeToken,
          })
          : null;
        let permissionReview = null;
        let resolvedExternally = false;
        try {
          permissionReview = reviewEnabled
            ? await settlePermissionReview(ctx, null, {
              agentId,
              recordRequestHookEvent,
              sessionId,
              sessionAutomationIdentity,
              interaction,
              toolName,
              toolInput: rawInput,
              cwd: typeof data.cwd === "string" ? data.cwd : "",
              permissionReminder: permissionReminder.permissionReminder,
              authorizationChanged: () => (
                !arePermissionBubblesEnabled(ctx) || shouldBypassFamilyBubble(ctx, agentId)
                  ? "family-bubbles-disabled"
                  : null
              ),
            })
            : null;
        } finally {
          resolvedExternally = !!(
            reviewRegistration && reviewRegistration.resolvedExternally === true
          );
          unregisterInFlightOpencodeFamilyReview(reviewRegistration);
        }
        if (permissionReview === REVIEW_CANCELLED) {
          return;
        }
        if (resolvedExternally) {
          recordRequestHookEvent.accepted();
          ctx.permLog(`${agentId} permission review ended after native resolve — skipping stale bubble request=${boundedPermissionLogValue(requestId)}`);
          return;
        }

        const permEntry = {
          res: null,
          abortHandler: null,
          suggestions: [],
          sessionId,
          ...trustedSessionFields(sessionIdentity),
          bubble: null,
          hideTimer: null,
          toolName,
          toolInput,
          ...permissionDetail,
          ...permissionReminder,
          permissionReview,
          resolvedSuggestion: null,
          createdAt: Date.now(),
          interaction,
          sessionAutomationIdentity,
          // Public identity field — generic consumers (focus, logging, remote
          // approval, disable-agent sweep) key off it; never replace it with a
          // family-specific field (plan §3.5).
          agentId,
          // Neutral family bridge fields — one vocabulary for every member.
          familyRequestId: requestId,
          familyBridgeUrl: bridgeUrl,
          familyBridgeToken: bridgeToken,
          familyAlwaysCandidates: alwaysCandidates,
          familyPatterns: patterns,
        };
        addPendingPermission(ctx, permEntry);
        // Play notification animation on the pet body so the bubble doesn't
        // appear "silently". Mirrors the Codex path (main.js showCodexNotifyBubble)
        // and the Elicitation branch below. state.js:581 has a special
        // PermissionRequest branch that setStates notification without
        // mutating session state — so working/thinking is preserved for resolve.
        ctx.updateSession(sessionId, "notification", "PermissionRequest", {
          agentId,
          sessionAutomationIdentity,
          ...trustedSessionFields(sessionIdentity),
        });
        ctx.permLog(`${agentId} showing bubble: tool=${toolName} session=${sessionId}`);
        recordRequestHookEvent.accepted();
        try {
          ctx.showPermissionBubble(permEntry);
        } catch (bubbleErr) {
          // If bubble creation fails (BrowserWindow error, bad html,
          // window-positioning crash, etc), we have already 200-ACKed
          // the plugin and it is waiting for a bridge reply. Without
          // this rescue the permEntry would linger in pendingPermissions
          // until the host TUI hits its own timeout (minutes).
          // Pop the ghost entry and send an immediate reject so the
          // TUI unblocks and the user can re-answer in the terminal.
          ctx.permLog(`${agentId} bubble failed: ${bubbleErr && bubbleErr.message} — reject via bridge`);
          removePendingPermission(ctx, permEntry, `${agentId}-bubble-failed`);
          ctx.replyOpencodeFamilyPermission({ agentId, bridgeUrl, bridgeToken, requestId, reply: "reject", toolName });
        }
        return;
      }

      // ── Antigravity CLI PreToolUse branch (state-only after D2 decision) ──
      // Clawd intentionally does NOT show a permission bubble for agy. If a
      // stray PreToolUse request arrives anyway (legacy hooks.json entry, user
      // manually re-registered the hook, or auto-sync was skipped), respond
      // with 204 so the hook prints `decision:"ask"` and agy's own 5-option
      // native menu owns the decision. The downstream antigravity branches in
      // permission.js / bubble-format.js are kept as intentional dead code so
      // a future Path C restoration (e.g. if agy ships a final-allow protocol
      // field) only needs to re-enable this entry point.
      if (agentId === "antigravity-cli") {
        const toolName = typeof data.tool_name === "string" && data.tool_name ? data.tool_name : "Unknown";
        if (ctx.doNotDisturb) {
          recordRequestHookEvent.droppedByDnd();
        } else if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled("antigravity-cli")) {
          recordRequestHookEvent.droppedByDisabled();
        } else {
          recordRequestHookEvent.accepted();
        }
        ctx.permLog(`antigravity state-only -> ask fallback (tool=${toolName})`);
        sendAntigravityPermissionNoDecision(res);
        return;
      }

      // ── Codex official PermissionRequest branch ──
      // The hook is blocking, but fallback must be no-decision rather than
      // Deny: Codex will then continue to its native approval prompt.
      if (agentId === "codex") {
        const toolName = typeof data.tool_name === "string" && data.tool_name ? data.tool_name : "Unknown";
        const interaction = classifyPermissionInteraction({
          agentId: "codex",
          eventKind: "permission",
          toolName,
        });
        const rawInput = data.tool_input && typeof data.tool_input === "object" ? data.tool_input : {};
        const description = typeof data.tool_input_description === "string" && data.tool_input_description
          ? data.tool_input_description
          : (typeof rawInput.description === "string" ? rawInput.description : "");
        const toolInput = normalizeCodexPermissionToolInput(rawInput, description);
        const permissionDetail = preparePermissionDetail(toolName, rawInput, { description });
        const permissionReminder = preparePermissionReminder(toolName, rawInput);
        const sessionIdentity = resolvePermissionSession(data.session_id, "codex:default");
        const sessionId = sessionIdentity.sessionId;
        // Local Codex archive lifecycle (#655): an archived task's approval is
        // handed back to Codex's native flow BEFORE any bubble, state or
        // automation is created. Always no-decision, never allow/deny, and only
        // for the exact local codex/profile boundary (remote SSH and WSL are
        // excluded even on a raw-id collision).
        if (typeof ctx.shouldSuppressCodexArchive === "function"
          && ctx.shouldSuppressCodexArchive(sessionIdentity.rawSessionId, {
            agentId: "codex",
            profileId: trustedProfileId,
            ...(codexProfile ? { codexProfileId: codexProfile.id } : {}),
            host: trustedDisplayHost || normalizeString(data.host),
            wslDistro: normalizeString(data.wsl_distro),
          })) {
          recordRequestHookEvent.droppedUnsupported();
          ctx.permLog(`codex archived session=${sessionId} -> no decision, native prompt fallback (tool=${toolName})`);
          sendCodexPermissionNoDecision(res);
          return;
        }
        const toolUseId = normalizeHookToolUseId(
          data.tool_use_id ?? data.toolUseId ?? data.toolUseID
        );
        const toolInputFingerprint = typeof data.tool_input_fingerprint === "string" && data.tool_input_fingerprint
          ? data.tool_input_fingerprint
          : buildToolInputFingerprint(rawInput);
        const legacyCodexSessionOptions = {
          ...buildCodexPermissionSessionOptions(data, remoteProfile, wslSourced),
          sessionAutomationIdentity,
          ...trustedSessionFields(sessionIdentity),
        };
        const isCodexSubagent = isInteractiveCodexSubagentPermission(agentId, data);
        let codexSessionOptions = legacyCodexSessionOptions;
        let codexProcessMetadataResolved = false;
        const resolveCodexSessionProcessMetadata = () => {
          if (codexProcessMetadataResolved) return codexSessionOptions;
          codexProcessMetadataResolved = true;
          const existingSession = ctx.sessions && typeof ctx.sessions.get === "function"
            ? ctx.sessions.get(sessionId)
            : null;
          const effectiveHost = legacyCodexSessionOptions.host
            || (existingSession && existingSession.host)
            || null;
          const effectiveWslDistro = normalizeString(data.wsl_distro)
            || (existingSession && existingSession.wslDistro)
            || null;
          const effectivePlatform = legacyCodexSessionOptions.platform
            || (existingSession && existingSession.platform)
            || null;
          const assessment = assessWindowsProcessChainRequest({
            agentId: "codex",
            runtime: windowsProcessChainRuntime,
            isWinHost,
            remoteProfile,
            effectiveHost,
            effectiveWslDistro,
            effectivePlatform,
            // All headless paths returned before this resolver is invoked.
            effectiveHeadless: false,
            hookPidHeader: requestHeaders[CLAWD_HOOK_PID_HEADER.toLowerCase()],
            instanceGeneration: requestHeaders[CLAWD_PROCESS_INSTANCE_HEADER.toLowerCase()],
          });
          if (!assessment.eligible || typeof resolveWindowsProcessMetadata !== "function") {
            return codexSessionOptions;
          }

          let result;
          try {
            result = resolveWindowsProcessMetadata({
              agentId: "codex",
              hookPid: assessment.hookPid,
              preferAgentPid: isCodexDesktopOriginator(legacyCodexSessionOptions.codexOriginator),
            });
          } catch {
            result = {
              status: "unavailable",
              reason: "resolver-threw",
              sourcePid: null,
              agentPid: null,
              pidChain: null,
              editor: null,
            };
          }

          if (assessment.mode === "shadow") {
            const candidateMetadata = processMetadataForState(result);
            const legacyMetadata = {
              sourcePid: legacyCodexSessionOptions.sourcePid || null,
              agentPid: legacyCodexSessionOptions.agentPid || null,
              pidChain: legacyCodexSessionOptions.pidChain || null,
              editor: legacyCodexSessionOptions.editor || null,
            };
            const record = {
              channel: "permission",
              agentId: "codex",
              event: "PermissionRequest",
              status: result && result.status || "unavailable",
              reason: result && result.reason || "resolver-unavailable",
              comparisonClass: result && result.comparisonClass || null,
              agentSeenBeforeFailure: result && result.agentSeenBeforeFailure === true,
              failureStage: result && result.failureStage || null,
              errorKind: result && result.errorKind || null,
              depth: result && result.depth || 0,
              durationMs: result && result.durationMs || 0,
              cacheSource: requestHeaders[CLAWD_LEGACY_PROCESS_CACHE_HEADER.toLowerCase()] || null,
              rawEditor: result && result.rawEditor || null,
              effectiveEditor: candidateMetadata.editor,
              legacyMetadata,
              candidateMetadata,
              comparison: buildShadowComparison(legacyMetadata, result),
            };
            if (typeof recordWindowsProcessChainShadow === "function") {
              try { recordWindowsProcessChainShadow(record); } catch {}
            } else if (typeof ctx.debugLog === "function") {
              const safeShadowRecord = sanitizeShadowRecord(record);
              if (safeShadowRecord) ctx.debugLog(`win-chain-shadow ${JSON.stringify(safeShadowRecord)}`);
            }
            return codexSessionOptions;
          }

          if (assessment.mode === "b1a-authoritative") {
            const metadata = processMetadataForState(result);
            codexSessionOptions = {
              ...legacyCodexSessionOptions,
              sourcePid: metadata.sourcePid,
              agentPid: metadata.agentPid,
              pidChain: metadata.pidChain,
              editor: metadata.editor,
              replaceProcessMetadata: true,
            };
          }
          return codexSessionOptions;
        };

        const queueCodexRemoteFallbackNotice = () => {
          if (typeof ctx.queueCodexRemoteFallbackForEntry !== "function") return false;
          return ctx.queueCodexRemoteFallbackForEntry({
            agentId: "codex",
            sessionId,
            rawSessionId: sessionIdentity.rawSessionId,
            profileId: trustedProfileId,
            codexRemoteDisplayHost: trustedDisplayHost,
            toolName,
            toolInput,
            turnId: normalizeCodexTurnId(data.turn_id),
            toolUseId,
            toolInputFingerprint,
          });
        };

        const sendCodexNativePermissionFallback = (reason) => {
          codexSessionOptions = resolveCodexSessionProcessMetadata();
          const nativeSessionOptions = { ...codexSessionOptions };
          if (shouldMuteCodexNativeNotificationSound(ctx)) {
            nativeSessionOptions.muteNotificationSound = true;
          }
          nativeSessionOptions.transientPermissionEvent = true;
          ctx.updateSession(sessionId, "notification", "PermissionRequest", nativeSessionOptions);
          ctx.permLog(`codex ${reason} -> no decision, native prompt fallback (tool=${toolName})`);
          queueCodexRemoteFallbackNotice();
          recordRequestHookEvent.accepted();
          sendCodexPermissionNoDecision(res);
        };

        if (ctx.doNotDisturb) {
          recordRequestHookEvent.droppedByDnd();
          ctx.permLog(`codex DND -> no decision, native prompt fallback (tool=${toolName})`);
          sendCodexPermissionNoDecision(res);
          return;
        }

        if (isHeadlessPermissionRequest(ctx, sessionId, data, agentId)) {
          recordRequestHookEvent.accepted();
          ctx.permLog(`codex headless session=${sessionId} -> no decision, native prompt fallback (tool=${toolName})`);
          sendCodexPermissionNoDecision(res);
          return;
        }

        if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled("codex")) {
          recordRequestHookEvent.droppedByDisabled();
          ctx.permLog(`codex disabled -> no decision, native prompt fallback (tool=${toolName})`);
          sendCodexPermissionNoDecision(res);
          return;
        }

        const codexBubbleBypass = shouldBypassCodexBubble(ctx);
        const codexClaimShape = isCodexAutomationClaimShape(ctx, data);
        if (!shouldInterceptCodexPermission(ctx, data, codexProfile) && (!codexClaimShape || codexBubbleBypass)) {
          sendCodexNativePermissionFallback("native permission mode");
          return;
        }
        if (codexBubbleBypass) {
          recordRequestHookEvent.accepted();
          const reason = !arePermissionBubblesEnabled(ctx)
            ? "permission bubbles disabled"
            : "codex bubbles disabled";
          ctx.permLog(`${reason} -> no decision, native prompt fallback (tool=${toolName})`);
          sendCodexPermissionNoDecision(res);
          return;
        }

        // Optional external review (#995). A held request must not be claimed
        // for a bubble-less automatic allow: wouldAutoAllowPermission() sees
        // the frozen stamp and answers false, so Codex keeps its native prompt.
        const permissionReview = isPermissionReviewEnabled(ctx)
          ? await settlePermissionReview(ctx, res, {
            agentId: "codex",
            recordRequestHookEvent,
            sessionId,
            sessionAutomationIdentity,
            interaction,
            toolName,
            toolInput: rawInput,
            cwd: legacyCodexSessionOptions.cwd
              || (ctx.sessions && typeof ctx.sessions.get === "function"
                ? (ctx.sessions.get(sessionId) || {}).cwd
                : "")
              || (typeof data.cwd === "string" ? data.cwd : "")
              || "",
            permissionReminder: permissionReminder.permissionReminder,
            // Codex's fallback is its own native prompt: hand it back the
            // same way the pre-review DND/disabled gates do.
            onCancelled: (cancelReason) => {
              if (res.headersSent || res.destroyed) return;
              // A client that already went away will not read the reminder; a
              // normal cancellation still goes back to Codex and deserves it.
              // DND/disabled are filtered by the manager's live gate.
              if (cancelReason !== "client-disconnected") queueCodexRemoteFallbackNotice();
              sendCodexPermissionNoDecision(res);
            },
          })
          : null;
        if (permissionReview === REVIEW_CANCELLED) {
          return;
        }

        const codexAutomationClaim = shouldClaimCodexPermissionForAutomation(ctx, data, {
          agentId: "codex",
          isCodex: true,
          codexAutoManual: true,
          toolName,
          toolInput,
          ...permissionReminder,
          permissionReview,
          interaction,
          sessionId,
          ...trustedSessionFields(sessionIdentity),
          sessionAutomationIdentity,
          codexInteractiveSubagent: isCodexSubagent,
          headless: data.headless === true,
        });
        if (codexAutomationClaim) {
          ctx.permLog(`codex auto mode: global automation claims delegated request (tool=${toolName})`);
        } else if (!shouldInterceptCodexPermission(ctx, data, codexProfile)) {
          sendCodexNativePermissionFallback("native permission mode");
          return;
        }

        if (shouldBypassCodexBubble(ctx)) {
          recordRequestHookEvent.accepted();
          const reason = !arePermissionBubblesEnabled(ctx)
            ? "permission bubbles disabled"
            : "codex bubbles disabled";
          ctx.permLog(`${reason} -> no decision, native prompt fallback (tool=${toolName})`);
          sendCodexPermissionNoDecision(res);
          return;
        }

        codexSessionOptions = resolveCodexSessionProcessMetadata();

        const permEntry = {
          res,
          abortHandler: null,
          suggestions: [],
          sessionId,
          ...trustedSessionFields(sessionIdentity),
          bubble: null,
          hideTimer: null,
          toolName,
          toolInput,
          ...permissionDetail,
          ...permissionReminder,
          permissionReview,
          toolUseId,
          toolInputFingerprint,
          resolvedSuggestion: null,
          createdAt: Date.now(),
          interaction,
          sessionAutomationIdentity,
          agentId: "codex",
          isCodex: true,
          codexAutoManual: typeof ctx.getCodexPermissionMode === "function"
            && ctx.getCodexPermissionMode() === "auto",
          codexInteractiveSubagent: isCodexSubagent,
          codexAutomationClaim,
          codexTurnId: normalizeCodexTurnId(data.turn_id),
          codexRemoteDisplayHost: trustedDisplayHost,
          headless: data.headless === true,
          codexSessionRole: codexSessionOptions.codexSessionRole || null,
          codexAgentNickname: codexSessionOptions.codexAgentNickname || null,
          codexAgentRole: codexSessionOptions.codexAgentRole || null,
          codexParentThreadId: codexSessionOptions.codexParentThreadId || null,
          subagentId: isCodexSubagent ? sessionId : null,
          subagentType: isCodexSubagent
            ? (codexSessionOptions.codexAgentNickname || codexSessionOptions.codexAgentRole || "Agent")
            : null,
          sourcePid: codexSessionOptions.sourcePid || null,
          cwd: codexSessionOptions.cwd || "",
          agentPid: codexSessionOptions.agentPid || null,
          pidChain: codexSessionOptions.pidChain || null,
          tmuxSocket: codexSessionOptions.tmuxSocket || null,
          tmuxClient: codexSessionOptions.tmuxClient || null,
          orcaPaneKey: codexSessionOptions.orcaPaneKey || null,
          host: codexSessionOptions.host || null,
          platform: codexSessionOptions.platform || null,
          model: codexSessionOptions.model || null,
          codexOriginator: codexSessionOptions.codexOriginator || null,
          codexSource: codexSessionOptions.codexSource || null,
          ...(typeof codexSessionOptions.codexClientEphemeral === "boolean"
            ? { codexClientEphemeral: codexSessionOptions.codexClientEphemeral } : {}),
        };
        const abortHandler = () => {
          if (res.writableFinished) return;
          ctx.permLog("abortHandler fired (codex)");
          ctx.resolvePermissionEntry(permEntry, "no-decision", "Client disconnected", CLIENT_DISCONNECTED_OPTIONS);
        };
        permEntry.abortHandler = abortHandler;
        res.on("close", abortHandler);

        addPendingPermission(ctx, permEntry);
        ctx.updateSession(sessionId, "notification", "PermissionRequest", codexSessionOptions);

        ctx.permLog(`codex showing bubble: tool=${toolName} session=${sessionId} stack=${ctx.pendingPermissions.length}`);
        recordRequestHookEvent.accepted();
        try {
          ctx.showPermissionBubble(permEntry);
        } catch (bubbleErr) {
          ctx.permLog(`codex bubble failed: ${bubbleErr && bubbleErr.message} -> no decision`);
          removePendingPermission(ctx, permEntry, "codex-bubble-failed");
          if (permEntry.abortHandler) res.removeListener("close", permEntry.abortHandler);
          queueCodexRemoteFallbackNotice();
          sendCodexPermissionNoDecision(res);
          return;
        }
        startRemoteApproval(ctx, permEntry);
        return;
      }

      // ── Qwen Code PermissionRequest branch ──
      // Qwen command hooks treat empty/no-decision output as "show native
      // permission prompt". Keep every fallback as 204/no-decision so Clawd
      // never denies tools on cleanup or disabled bubble paths.
      if (agentId === "qwen-code") {
        const toolName = typeof data.tool_name === "string" && data.tool_name ? data.tool_name : "Unknown";
        const interaction = classifyPermissionInteraction({
          agentId: "qwen-code",
          eventKind: "permission",
          toolName,
        });
        const rawInput = data.tool_input && typeof data.tool_input === "object" ? data.tool_input : {};
        const toolInput = truncateDeep(rawInput);
        const permissionDetail = preparePermissionDetail(toolName, rawInput);
        const permissionReminder = preparePermissionReminder(toolName, rawInput);
        const sessionIdentity = resolvePermissionSession(data.session_id, "qwen-code:default");
        const sessionId = sessionIdentity.sessionId;
        const toolUseId = normalizeHookToolUseId(
          data.tool_use_id ?? data.toolUseId ?? data.toolUseID
        );
        const toolInputFingerprint = typeof data.tool_input_fingerprint === "string" && data.tool_input_fingerprint
          ? data.tool_input_fingerprint
          : buildToolInputFingerprint(rawInput);
        const qwenSessionOptions = {
          ...buildQwenCodePermissionSessionOptions(data, remoteProfile, wslSourced),
          sessionAutomationIdentity,
          ...trustedSessionFields(sessionIdentity),
        };

        if (ctx.doNotDisturb) {
          recordRequestHookEvent.droppedByDnd();
          ctx.permLog(`qwen DND -> no decision, native prompt fallback (tool=${toolName})`);
          sendQwenCodePermissionNoDecision(res);
          return;
        }

        if (isHeadlessPermissionRequest(ctx, sessionId, data, agentId)) {
          recordRequestHookEvent.accepted();
          ctx.permLog(`qwen headless session=${sessionId} -> no decision, native prompt fallback (tool=${toolName})`);
          sendQwenCodePermissionNoDecision(res);
          return;
        }

        if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled("qwen-code")) {
          recordRequestHookEvent.droppedByDisabled();
          ctx.permLog(`qwen disabled -> no decision, native prompt fallback (tool=${toolName})`);
          sendQwenCodePermissionNoDecision(res);
          return;
        }

        if (shouldBypassQwenCodeBubble(ctx)) {
          recordRequestHookEvent.accepted();
          const reason = !arePermissionBubblesEnabled(ctx)
            ? "permission bubbles disabled"
            : "qwen bubbles disabled";
          ctx.permLog(`${reason} -> no decision, native prompt fallback (tool=${toolName})`);
          sendQwenCodePermissionNoDecision(res);
          return;
        }

        // Optional external review (#995), settled before the automatic-allow
        // path in showPermissionBubble().
        const permissionReview = isPermissionReviewEnabled(ctx)
          ? await settlePermissionReview(ctx, res, {
            agentId: "qwen-code",
            recordRequestHookEvent,
            sessionId,
            sessionAutomationIdentity,
            interaction,
            toolName,
            toolInput: rawInput,
            cwd: qwenSessionOptions.cwd || "",
            permissionReminder: permissionReminder.permissionReminder,
            authorizationChanged: () => shouldBypassQwenCodeBubble(ctx)
              ? "qwen-bubbles-disabled"
              : null,
            onCancelled: () => {
              if (!res.headersSent && !res.destroyed) sendQwenCodePermissionNoDecision(res);
            },
          })
          : null;
        if (permissionReview === REVIEW_CANCELLED) return;

        const permEntry = {
          res,
          abortHandler: null,
          suggestions: [],
          sessionId,
          ...trustedSessionFields(sessionIdentity),
          bubble: null,
          hideTimer: null,
          toolName,
          toolInput,
          ...permissionDetail,
          ...permissionReminder,
          permissionReview,
          toolUseId,
          toolInputFingerprint,
          resolvedSuggestion: null,
          createdAt: Date.now(),
          interaction,
          sessionAutomationIdentity,
          agentId: "qwen-code",
          isQwenCode: true,
          sourcePid: qwenSessionOptions.sourcePid || null,
          cwd: qwenSessionOptions.cwd || "",
          agentPid: qwenSessionOptions.agentPid || null,
          pidChain: qwenSessionOptions.pidChain || null,
          tmuxSocket: qwenSessionOptions.tmuxSocket || null,
          tmuxClient: qwenSessionOptions.tmuxClient || null,
          orcaPaneKey: qwenSessionOptions.orcaPaneKey || null,
          host: qwenSessionOptions.host || null,
          platform: qwenSessionOptions.platform || null,
          model: qwenSessionOptions.model || null,
        };
        const abortHandler = () => {
          if (res.writableFinished) return;
          ctx.permLog("abortHandler fired (qwen)");
          ctx.resolvePermissionEntry(permEntry, "no-decision", "Client disconnected", CLIENT_DISCONNECTED_OPTIONS);
        };
        permEntry.abortHandler = abortHandler;
        res.on("close", abortHandler);

        addPendingPermission(ctx, permEntry);
        ctx.updateSession(sessionId, "notification", "PermissionRequest", qwenSessionOptions);

        ctx.permLog(`qwen showing bubble: tool=${toolName} session=${sessionId} stack=${ctx.pendingPermissions.length}`);
        recordRequestHookEvent.accepted();
        try {
          ctx.showPermissionBubble(permEntry);
        } catch (bubbleErr) {
          ctx.permLog(`qwen bubble failed: ${bubbleErr && bubbleErr.message} -> no decision`);
          removePendingPermission(ctx, permEntry, "qwen-bubble-failed");
          if (permEntry.abortHandler) res.removeListener("close", permEntry.abortHandler);
          sendQwenCodePermissionNoDecision(res);
          return;
        }
        startRemoteApproval(ctx, permEntry);
        return;
      }

      // ── ZCode PermissionRequest branch ──
      // ZCode's hook runner treats "{}"/no-decision (HTTP 204 here) as "show
      // the native permission flow" and honors hookSpecificOutput decisions
      // (minimal union derived from ZCode 3.5.x's strict output schema;
      // end-to-end Allow/Deny verified on macOS ZCode 3.8.1). Keep every
      // fallback 204/no-decision so Clawd never denies tools on cleanup or
      // disabled bubble paths (same contract as qwen).
      if (agentId === "zcode") {
        const toolName = typeof data.tool_name === "string" && data.tool_name ? data.tool_name : "Unknown";
        const interaction = classifyPermissionInteraction({
          agentId: "zcode",
          eventKind: "permission",
          toolName,
        });
        const rawInput = data.tool_input && typeof data.tool_input === "object" ? data.tool_input : {};
        const toolInput = truncateDeep(rawInput);
        const permissionDetail = preparePermissionDetail(toolName, rawInput);
        const permissionReminder = preparePermissionReminder(toolName, rawInput);
        const sessionIdentity = resolvePermissionSession(data.session_id, "zcode:default");
        const sessionId = sessionIdentity.sessionId;
        const toolUseId = normalizeHookToolUseId(
          data.tool_use_id ?? data.toolUseId ?? data.toolUseID
        );
        const toolInputFingerprint = typeof data.tool_input_fingerprint === "string" && data.tool_input_fingerprint
          ? data.tool_input_fingerprint
          : buildToolInputFingerprint(rawInput);
        const zcodeSessionOptions = {
          ...buildZcodePermissionSessionOptions(data, remoteProfile, wslSourced),
          sessionAutomationIdentity,
          ...trustedSessionFields(sessionIdentity),
        };

        if (ctx.doNotDisturb) {
          recordRequestHookEvent.droppedByDnd();
          ctx.permLog(`zcode DND -> no decision, native prompt fallback (tool=${toolName})`);
          sendZcodePermissionNoDecision(res);
          return;
        }

        if (isHeadlessPermissionRequest(ctx, sessionId, data, agentId)) {
          recordRequestHookEvent.accepted();
          ctx.permLog(`zcode headless session=${sessionId} -> no decision, native prompt fallback (tool=${toolName})`);
          sendZcodePermissionNoDecision(res);
          return;
        }

        if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled("zcode")) {
          recordRequestHookEvent.droppedByDisabled();
          ctx.permLog(`zcode disabled -> no decision, native prompt fallback (tool=${toolName})`);
          sendZcodePermissionNoDecision(res);
          return;
        }

        // No-capability interactions must not offer decisions anywhere. ZCode
        // exposes a real ExitPlanMode (needsApproval:true); without a reviewed
        // decision-tool contract it classifies as UNKNOWN with no
        // allow/answer/plan capability, so neither the local bubble nor a
        // remote card may show Allow/Deny — hand it back to ZCode's native UI.
        // Keep this guard before the global bubble-off remote-only path: that
        // path intentionally has no desktop window and otherwise relies on the
        // remote transport's broader legacy actionability predicate.
        if (
          !isValidInteraction(interaction)
          || (
            interaction.capabilities.allowDeny !== true
            && interaction.capabilities.answerQuestions !== true
            && interaction.capabilities.planFeedback !== true
          )
        ) {
          recordRequestHookEvent.accepted();
          ctx.permLog(`zcode no-capability interaction (${interaction.intent}) -> no decision, native prompt fallback (tool=${toolName})`);
          // #1264: the hook short-circuits before its /state POST on this
          // path, so without this flash the pet stays fully silent while
          // ZCode waits on its native prompt. Same transient PermissionRequest
          // notification as the hook's fail-closed path: global ~5s flash,
          // no HUD row, auto-return, DND-safe.
          try {
            ctx.updateSession(sessionId, "notification", "PermissionRequest", zcodeSessionOptions);
          } catch (sessionErr) {
            ctx.permLog(`zcode updateSession failed: ${sessionErr && sessionErr.message} -> no decision`);
          }
          sendZcodePermissionNoDecision(res);
          return;
        }

        // Split the two off-switches: "permission bubbles disabled" only means
        // no desktop window — Telegram/Feishu remote approval must stay alive
        // (same contract as the CC and DSH branches). "zcode bubbles disabled"
        // (the per-agent gate) is the stronger opt-out that keeps Clawd fully
        // out of ZCode's loop, including remote channels.
        const agentGateOff = typeof ctx.isAgentPermissionsEnabled === "function"
          && !ctx.isAgentPermissionsEnabled("zcode");
        if (agentGateOff) {
          recordRequestHookEvent.accepted();
          ctx.permLog(`zcode bubbles disabled -> no decision, native prompt fallback (tool=${toolName})`);
          sendZcodePermissionNoDecision(res);
          return;
        }

        // ZCode 3.16.3 answers AskUserQuestion over this same transport: the
        // tool's input schema carries an optional `answers` record ("User
        // answers collected by the permission component") and an allow decision
        // with updatedInput is applied as a modify — the same contract the
        // Claude Code elicitation path implements. Validate the question shape
        // up front; unsupported shapes fall back to the native prompt with the
        // same pet flash as the no-capability drop (#1264).
        const isZcodeElicitation = interaction.intent === INTERACTION_INTENT.HUMAN_QUESTION
          && interaction.capabilities.answerQuestions === true;
        const zcodeElicitation = isZcodeElicitation
          ? prepareElicitationToolInput(rawInput)
          : null;
        if (zcodeElicitation && !zcodeElicitation.canAnswer) {
          recordRequestHookEvent.accepted();
          ctx.permLog(`zcode elicitation unsupported shape (${zcodeElicitation.reason}) -> no decision, native prompt fallback (tool=${toolName})`);
          try {
            ctx.updateSession(sessionId, "notification", "PermissionRequest", zcodeSessionOptions);
          } catch (sessionErr) {
            ctx.permLog(`zcode updateSession failed: ${sessionErr && sessionErr.message} -> no decision`);
          }
          sendZcodePermissionNoDecision(res);
          return;
        }

        // Optional external review (#995), settled before either the
        // remote-only or the local automatic-allow path can decide.
        const permissionReview = isPermissionReviewEnabled(ctx)
          ? await settlePermissionReview(ctx, res, {
            agentId: "zcode",
            recordRequestHookEvent,
            sessionId,
            sessionAutomationIdentity,
            interaction,
            toolName,
            toolInput: rawInput,
            cwd: zcodeSessionOptions.cwd || "",
            permissionReminder: permissionReminder.permissionReminder,
            authorizationChanged: () => (
              typeof ctx.isAgentPermissionsEnabled === "function"
              && !ctx.isAgentPermissionsEnabled("zcode")
                ? "zcode-bubbles-disabled"
                : null
            ),
            onCancelled: () => {
              if (!res.headersSent && !res.destroyed) sendZcodePermissionNoDecision(res);
            },
          })
          : null;
        if (permissionReview === REVIEW_CANCELLED) return;
        if (!agentGateOff && !arePermissionBubblesEnabled(ctx)) {
          recordRequestHookEvent.accepted();
          const remoteOnlyResult = tryRemoteOnlyApproval(ctx, {
            res, sessionId, toolName,
            // Answerable questions carry the same elicitation fields as the
            // local entry: the remote resolver keys submitted answers off
            // elicitationWireInput, so a truncated toolInput copy would
            // produce answer keys ZCode cannot match (#1264 review).
            ...(zcodeElicitation
              ? {
                  toolInput: zcodeElicitation.displayInput,
                  elicitationDetailInput: zcodeElicitation.detailDisplayInput,
                  detailTruncated: zcodeElicitation.detailTruncated,
                  elicitationWireInput: zcodeElicitation.wireInput,
                  isElicitation: true,
                }
              : { toolInput }),
            toolUseId, toolInputFingerprint,
            agentId: "zcode", isZcode: true, interaction, sessionAutomationIdentity,
            cwd: zcodeSessionOptions.cwd || "",
            host: zcodeSessionOptions.host || null,
            model: zcodeSessionOptions.model || null,
            ...trustedSessionFields(sessionIdentity),
            ...(zcodeElicitation ? {} : permissionReminder),
            permissionReview,
          });
          if (remoteOnlyResult.handled) return;
          ctx.permLog(`permission bubbles disabled, no remote approval available -> no decision, native prompt fallback (tool=${toolName})`);
          sendZcodePermissionNoDecision(res);
          return;
        }

        const permEntry = {
          res,
          abortHandler: null,
          suggestions: [],
          sessionId,
          ...trustedSessionFields(sessionIdentity),
          bubble: null,
          hideTimer: null,
          toolName,
          toolInput: zcodeElicitation ? zcodeElicitation.displayInput : toolInput,
          ...(zcodeElicitation
            ? {
                elicitationDetailInput: zcodeElicitation.detailDisplayInput,
                detailTruncated: zcodeElicitation.detailTruncated,
                elicitationWireInput: zcodeElicitation.wireInput,
                isElicitation: true,
              }
            : {
                ...permissionDetail,
                ...permissionReminder,
              }),
          permissionReview,
          toolUseId,
          toolInputFingerprint,
          resolvedSuggestion: null,
          createdAt: Date.now(),
          interaction,
          sessionAutomationIdentity,
          agentId: "zcode",
          isZcode: true,
          sourcePid: zcodeSessionOptions.sourcePid || null,
          cwd: zcodeSessionOptions.cwd || "",
          agentPid: zcodeSessionOptions.agentPid || null,
          pidChain: zcodeSessionOptions.pidChain || null,
          tmuxSocket: zcodeSessionOptions.tmuxSocket || null,
          tmuxClient: zcodeSessionOptions.tmuxClient || null,
          orcaPaneKey: zcodeSessionOptions.orcaPaneKey || null,
          host: zcodeSessionOptions.host || null,
          platform: zcodeSessionOptions.platform || null,
          model: zcodeSessionOptions.model || null,
        };
        const abortHandler = () => {
          if (res.writableFinished) return;
          ctx.permLog("abortHandler fired (zcode)");
          ctx.resolvePermissionEntry(permEntry, "no-decision", "Client disconnected");
        };
        permEntry.abortHandler = abortHandler;
        res.on("close", abortHandler);

        // Transactional enqueue: a throw from updateSession or a partial
        // bubble create must not leak a windowless pending entry — its close
        // handler only fires on client disconnect, i.e. after the 600s hook
        // timeout. The session update runs BEFORE the entry is queued so a
        // failure leaves nothing behind.
        const rollbackZcodePermission = (reason) => {
          removePendingPermission(ctx, permEntry, reason);
          if (permEntry.bubble) {
            try { permEntry.bubble.destroy(); } catch {}
          }
          if (permEntry.hideTimer) {
            try { clearTimeout(permEntry.hideTimer); } catch {}
          }
          if (permEntry.abortHandler) res.removeListener("close", permEntry.abortHandler);
        };

        try {
          ctx.updateSession(sessionId, "notification", "PermissionRequest", zcodeSessionOptions);
        } catch (sessionErr) {
          ctx.permLog(`zcode updateSession failed: ${sessionErr && sessionErr.message} -> no decision`);
          rollbackZcodePermission("zcode-update-session-failed");
          sendZcodePermissionNoDecision(res);
          return;
        }
        addPendingPermission(ctx, permEntry);

        ctx.permLog(`zcode showing bubble: tool=${toolName} session=${sessionId} stack=${ctx.pendingPermissions.length}`);
        recordRequestHookEvent.accepted();
        try {
          ctx.showPermissionBubble(permEntry);
        } catch (bubbleErr) {
          ctx.permLog(`zcode bubble failed: ${bubbleErr && bubbleErr.message} -> no decision`);
          rollbackZcodePermission("zcode-bubble-failed");
          sendZcodePermissionNoDecision(res);
          return;
        }
        startRemoteApproval(ctx, permEntry);
        return;
      }

      // ── Copilot CLI PermissionRequest branch ──
      // Copilot command hooks treat empty stdout + exit 0 as "no decision,
      // continue native flow" (Phase 0 §3, locked). Every Clawd path here
      // either resolves through the bubble or returns 204 so the hook
      // emits empty stdout and lets Copilot's native menu run. We must
      // NOT route Copilot through the Claude/CodeBuddy branch below,
      // which would emit hookSpecificOutput JSON that Copilot can't parse.
      //
      // Telegram remote approval is intentionally excluded in v1
      // (plan §6, Phase 6 lifecycle table). Track follow-up after a
      // safe human-readable summary format is designed for Copilot's
      // tool-specific toolInput shapes (edit's full diff is the
      // worst-case carrier and shouldn't be telegrammed verbatim).
      if (agentId === "copilot-cli") {
        const toolName = typeof data.tool_name === "string" && data.tool_name ? data.tool_name : "Unknown";
        const interaction = classifyPermissionInteraction({
          agentId: "copilot-cli",
          eventKind: "permission",
          toolName,
        });
        const rawInput = data.tool_input && typeof data.tool_input === "object" ? data.tool_input : {};
        const toolInput = truncateDeep(rawInput);
        const permissionDetail = preparePermissionDetail(toolName, rawInput);
        const permissionReminder = preparePermissionReminder(toolName, rawInput);
        const sessionIdentity = resolvePermissionSession(data.session_id, "copilot-cli:default");
        const sessionId = sessionIdentity.sessionId;
        const toolUseId = normalizeHookToolUseId(
          data.tool_use_id ?? data.toolUseId ?? data.toolUseID
        );
        const toolInputFingerprint = typeof data.tool_input_fingerprint === "string" && data.tool_input_fingerprint
          ? data.tool_input_fingerprint
          : buildToolInputFingerprint(rawInput);
        const copilotSessionOptions = {
          ...buildCopilotPermissionSessionOptions(data, remoteProfile, wslSourced),
          sessionAutomationIdentity,
          ...trustedSessionFields(sessionIdentity),
        };

        if (ctx.doNotDisturb) {
          recordRequestHookEvent.droppedByDnd();
          ctx.permLog(`copilot DND -> no decision, native prompt fallback (tool=${toolName})`);
          sendCopilotPermissionNoDecision(res);
          return;
        }

        if (isHeadlessPermissionRequest(ctx, sessionId, data, agentId)) {
          recordRequestHookEvent.accepted();
          ctx.permLog(`copilot headless session=${sessionId} -> no decision, native prompt fallback (tool=${toolName})`);
          sendCopilotPermissionNoDecision(res);
          return;
        }

        if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled("copilot-cli")) {
          recordRequestHookEvent.droppedByDisabled();
          ctx.permLog(`copilot disabled -> no decision, native prompt fallback (tool=${toolName})`);
          sendCopilotPermissionNoDecision(res);
          return;
        }

        if (shouldBypassCopilotBubble(ctx)) {
          recordRequestHookEvent.accepted();
          const reason = !arePermissionBubblesEnabled(ctx)
            ? "permission bubbles disabled"
            : "copilot bubbles disabled";
          ctx.permLog(`${reason} -> no decision, native prompt fallback (tool=${toolName})`);
          sendCopilotPermissionNoDecision(res);
          return;
        }

        // Optional external review (#995).
        const permissionReview = isPermissionReviewEnabled(ctx)
          ? await settlePermissionReview(ctx, res, {
            agentId: "copilot-cli",
            recordRequestHookEvent,
            sessionId,
            sessionAutomationIdentity,
            interaction,
            toolName,
            toolInput: rawInput,
            cwd: copilotSessionOptions.cwd || "",
            permissionReminder: permissionReminder.permissionReminder,
            authorizationChanged: () => shouldBypassCopilotBubble(ctx)
              ? "copilot-bubbles-disabled"
              : null,
            onCancelled: () => {
              if (!res.headersSent && !res.destroyed) sendCopilotPermissionNoDecision(res);
            },
          })
          : null;
        if (permissionReview === REVIEW_CANCELLED) return;

        const permEntry = {
          res,
          abortHandler: null,
          suggestions: [],
          sessionId,
          ...trustedSessionFields(sessionIdentity),
          bubble: null,
          hideTimer: null,
          toolName,
          toolInput,
          ...permissionDetail,
          ...permissionReminder,
          permissionReview,
          toolUseId,
          toolInputFingerprint,
          resolvedSuggestion: null,
          createdAt: Date.now(),
          interaction,
          sessionAutomationIdentity,
          agentId: "copilot-cli",
          isCopilotCli: true,
          sourcePid: copilotSessionOptions.sourcePid || null,
          cwd: copilotSessionOptions.cwd || "",
          agentPid: copilotSessionOptions.agentPid || null,
          pidChain: copilotSessionOptions.pidChain || null,
          tmuxSocket: copilotSessionOptions.tmuxSocket || null,
          tmuxClient: copilotSessionOptions.tmuxClient || null,
          orcaPaneKey: copilotSessionOptions.orcaPaneKey || null,
          host: copilotSessionOptions.host || null,
        };
        // Closed connection => no-decision (NOT deny). Phase 0 §4.2:
        // Copilot deadlocks if the hook gets killed; a defensive deny
        // here would also surprise users by overriding native flow on
        // transient errors. Native fallback is always safer.
        const abortHandler = () => {
          if (res.writableFinished) return;
          ctx.permLog("abortHandler fired (copilot)");
          ctx.resolvePermissionEntry(permEntry, "no-decision", "Client disconnected", CLIENT_DISCONNECTED_OPTIONS);
        };
        permEntry.abortHandler = abortHandler;
        res.on("close", abortHandler);

        addPendingPermission(ctx, permEntry);
        ctx.updateSession(sessionId, "notification", "PermissionRequest", copilotSessionOptions);

        ctx.permLog(`copilot showing bubble: tool=${toolName} session=${sessionId} stack=${ctx.pendingPermissions.length}`);
        recordRequestHookEvent.accepted();
        try {
          ctx.showPermissionBubble(permEntry);
        } catch (bubbleErr) {
          ctx.permLog(`copilot bubble failed: ${bubbleErr && bubbleErr.message} -> no decision`);
          removePendingPermission(ctx, permEntry, "copilot-bubble-failed");
          if (permEntry.abortHandler) res.removeListener("close", permEntry.abortHandler);
          sendCopilotPermissionNoDecision(res);
          return;
        }
        // v1: no startRemoteApproval. Telegram remote approval requires
        // a Copilot-aware safe summary formatter (see Phase 7 follow-up).
        return;
      }

      // ── Pi extension legacy PermissionRequest branch ──
      // Pi is state-only in Clawd. Current extensions never POST /permission.
      // A pre-state-only managed extension may still be loaded in an existing
      // Pi process, so return "allow" to preserve Pi's native YOLO behavior
      // instead of turning Clawd fallback into a terminal confirmation prompt.
      if (agentId === "pi") {
        const toolName = typeof data.tool_name === "string" && data.tool_name ? data.tool_name : "unknown";
        if (ctx.doNotDisturb) {
          recordRequestHookEvent.droppedByDnd();
        } else if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled("pi")) {
          recordRequestHookEvent.droppedByDisabled();
        } else {
          recordRequestHookEvent.accepted();
        }
        ctx.permLog(`pi state-only -> allow native YOLO fallback (tool=${toolName})`);
        sendPiPermissionAllow(res);
        return;
      }

      // ── DeepSeek Harness branch ──
      // Blocking HTTP. The in-process DSH plugin awaits this response inside
      // approval/request. A 204 means no Clawd decision; the plugin calls
      // next() so DSH's downstream web answerer remains authoritative.
      if (agentId === "deepseek-harness") {
        const toolName = typeof data.tool_name === "string" && data.tool_name.trim()
          ? data.tool_name.trim()
          : "unknown";
        const interaction = classifyPermissionInteraction({
          agentId: "deepseek-harness",
          eventKind: "permission",
          toolName,
        });
        const sessionIdentity = resolvePermissionSession(data.session_id, "deepseek-harness:default");
        const sessionId = sessionIdentity.sessionId;

        // ask_user_question is intentionally DSH-native. This guard is
        // defense-in-depth for stale/foreign bridge builds that still POST it.
        if (
          interaction.intent === INTERACTION_INTENT.HUMAN_QUESTION
          || interaction.intent !== INTERACTION_INTENT.TOOL_APPROVAL
        ) {
          recordRequestHookEvent.droppedUnsupported();
          ctx.permLog(`dsh unsupported interaction -> native fallback (tool=${toolName})`);
          sendDshPermissionNoDecision(res);
          return;
        }

        if (ctx.doNotDisturb) {
          recordRequestHookEvent.droppedByDnd();
          ctx.permLog(`dsh DND -> no decision, native fallback (tool=${toolName})`);
          sendDshPermissionNoDecision(res);
          return;
        }
        if (isHeadlessPermissionRequest(ctx, sessionId, data, agentId)) {
          recordRequestHookEvent.accepted();
          ctx.permLog(`dsh headless session=${sessionId} -> no decision, native fallback`);
          sendDshPermissionNoDecision(res);
          return;
        }
        if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled(agentId)) {
          recordRequestHookEvent.droppedByDisabled();
          sendDshPermissionNoDecision(res);
          return;
        }

        const agentGateOff = typeof ctx.isAgentPermissionsEnabled === "function"
          && !ctx.isAgentPermissionsEnabled(agentId);
        // ApprovalRequest intentionally does not expose tool arguments. Ignore
        // any foreign/stale bridge payload that tries to supply them. The
        // public human-readable reason is bounded again at this trust boundary
        // and is display-only; it never participates in automation/fingerprints.
        const rawInput = {};
        const reason = normalizeDshReason(data.reason);
        const toolInput = reason ? { description: reason } : {};
        const toolUseId = normalizeHookToolUseId(
          data.tool_use_id ?? data.toolUseId ?? data.toolUseID
        );
        const toolInputFingerprint = buildToolInputFingerprint(rawInput);
        // DSH exposes no tool arguments, so there is nothing in rawInput to scan.
        // The view is still derived so that every accepted request carries one.
        const permissionReminder = preparePermissionReminder(toolName, rawInput);
        const sessionOptions = {
          ...buildDshPermissionSessionOptions(data, remoteProfile, wslSourced),
          sessionAutomationIdentity,
          ...trustedSessionFields(sessionIdentity),
        };

        // Optional external review (#995). DSH's ApprovalRequest carries no
        // tool arguments, so the command receives an empty toolInput; that
        // limitation is documented with the setting.
        const permissionReview = agentGateOff || !isPermissionReviewEnabled(ctx)
          ? null
          : await settlePermissionReview(ctx, res, {
            agentId,
            recordRequestHookEvent,
            sessionId,
            sessionAutomationIdentity,
            interaction,
            toolName,
            toolInput: rawInput,
            cwd: sessionOptions.cwd
              || (typeof data.cwd === "string" ? data.cwd : "")
              || "",
            permissionReminder: permissionReminder.permissionReminder,
            authorizationChanged: () => (
              typeof ctx.isAgentPermissionsEnabled === "function"
              && !ctx.isAgentPermissionsEnabled(agentId)
                ? "dsh-bubbles-disabled"
                : null
            ),
            onCancelled: () => {
              if (!res.headersSent && !res.destroyed) sendDshPermissionNoDecision(res);
            },
          });
        if (permissionReview === REVIEW_CANCELLED) return;

        if (shouldBypassDshBubble(ctx)) {
          recordRequestHookEvent.accepted();
          if (!agentGateOff && !arePermissionBubblesEnabled(ctx)) {
            const remoteOnlyResult = tryRemoteOnlyApproval(ctx, {
              res,
              sessionId,
              toolName,
              toolInput,
              toolUseId,
              toolInputFingerprint,
              agentId,
              suggestions: [],
              interaction,
              sessionAutomationIdentity,
              isDsh: true,
              ...sessionOptions,
              ...permissionReminder,
              permissionReview,
            });
            if (remoteOnlyResult.handled) return;
          }
          ctx.permLog(`dsh ${agentGateOff ? "agent gate" : "local bubble"} disabled -> native fallback`);
          sendDshPermissionNoDecision(res);
          return;
        }

        const permEntry = {
          res,
          abortHandler: null,
          suggestions: [],
          sessionId,
          ...sessionOptions,
          bubble: null,
          hideTimer: null,
          toolName,
          toolInput,
          toolUseId,
          toolInputFingerprint,
          ...permissionReminder,
          permissionReview,
          resolvedSuggestion: null,
          createdAt: Date.now(),
          interaction,
          sessionAutomationIdentity,
          isDsh: true,
          agentId,
        };
        const abortHandler = () => {
          if (res.writableFinished) return;
          ctx.permLog("dsh abortHandler fired");
          ctx.resolvePermissionEntry(permEntry, "no-decision", "Client disconnected", CLIENT_DISCONNECTED_OPTIONS);
        };
        permEntry.abortHandler = abortHandler;
        res.on("close", abortHandler);

        const rollbackDshPermission = (reason) => {
          removePendingPermission(ctx, permEntry, reason);
          if (permEntry.bubble && !permEntry.bubble.isDestroyed()) {
            try { permEntry.bubble.destroy(); } catch {}
          }
          permEntry.bubble = null;
          if (permEntry.autoCloseTimer) {
            try { clearTimeout(permEntry.autoCloseTimer); } catch {}
            permEntry.autoCloseTimer = null;
          }
          if (permEntry.hideTimer) {
            try { clearTimeout(permEntry.hideTimer); } catch {}
            permEntry.hideTimer = null;
          }
          if (permEntry.abortHandler) res.removeListener("close", permEntry.abortHandler);
        };

        // Keep enqueue transactional: an updateSession failure must not leave a
        // windowless pending request after the DSH plugin receives its native
        // fallback response.
        try {
          ctx.updateSession(sessionId, "notification", "PermissionRequest", sessionOptions);
        } catch (sessionErr) {
          ctx.permLog(`dsh updateSession failed: ${sessionErr && sessionErr.message} -> native fallback`);
          rollbackDshPermission("dsh-update-session-failed");
          sendDshPermissionNoDecision(res);
          return;
        }
        addPendingPermission(ctx, permEntry);
        recordRequestHookEvent.accepted();
        try {
          ctx.showPermissionBubble(permEntry);
        } catch (bubbleErr) {
          ctx.permLog(`dsh bubble failed: ${bubbleErr && bubbleErr.message} -> native fallback`);
          rollbackDshPermission("dsh-bubble-failed");
          sendDshPermissionNoDecision(res);
          return;
        }
        startRemoteApproval(ctx, permEntry);
        return;
      }

      // ── Hermes Agent branch ──
      // Blocking HTTP. Fallback is 204 (no-decision) so the Hermes plugin
      // returns None and the tool executes via Hermes's native flow.
      if (data.agent_id === "hermes") {
        const toolName = typeof data.tool_name === "string" && data.tool_name ? data.tool_name : "Unknown";
        const interaction = classifyPermissionInteraction({
          agentId: "hermes",
          eventKind: "permission",
          toolName,
        });
        const rawInput = data.tool_input && typeof data.tool_input === "object" ? data.tool_input : {};
        const toolInput = truncateDeep(rawInput);
        const permissionDetail = preparePermissionDetail(toolName, rawInput);
        const permissionReminder = preparePermissionReminder(toolName, rawInput);
        const sessionIdentity = resolvePermissionSession(data.session_id, "hermes:default");
        const sessionId = sessionIdentity.sessionId;
        const toolUseId = normalizeHookToolUseId(
          data.tool_use_id ?? data.toolUseId ?? data.toolUseID
        );
        const toolInputFingerprint = buildToolInputFingerprint(rawInput);

        if (ctx.doNotDisturb) {
          recordRequestHookEvent.droppedByDnd();
          ctx.permLog(`hermes DND -> no decision, native fallback (tool=${toolName})`);
          sendHermesPermissionNoDecision(res);
          return;
        }

        if (isHeadlessPermissionRequest(ctx, sessionId, data, agentId)) {
          recordRequestHookEvent.accepted();
          ctx.permLog(`hermes headless session=${sessionId} -> no decision, native fallback (tool=${toolName})`);
          sendHermesPermissionNoDecision(res);
          return;
        }

        if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled("hermes")) {
          recordRequestHookEvent.droppedByDisabled();
          ctx.permLog(`hermes disabled -> no decision, native fallback (tool=${toolName})`);
          sendHermesPermissionNoDecision(res);
          return;
        }

        if (shouldBypassHermesBubble(ctx)) {
          recordRequestHookEvent.accepted();
          const reason = !arePermissionBubblesEnabled(ctx)
            ? "permission bubbles disabled"
            : "hermes bubbles disabled";
          ctx.permLog(`${reason} -> no decision, native fallback (tool=${toolName})`);
          sendHermesPermissionNoDecision(res);
          return;
        }

        const isElicitation = interaction.intent === INTERACTION_INTENT.HUMAN_QUESTION;

        if (isElicitation) {
          const elicitation = prepareElicitationToolInput(rawInput);
          if (!elicitation.canAnswer) {
            recordRequestHookEvent.accepted();
            ctx.permLog(`HERMES ELICITATION unsupported shape (${elicitation.reason}) -> native fallback`);
            sendHermesPermissionNoDecision(res);
            return;
          }
          const elicitationInput = elicitation.displayInput;
          const hermesSessionOptions = {
            ...buildHermesPermissionSessionOptions(data, remoteProfile, wslSourced),
            sessionAutomationIdentity,
            ...trustedSessionFields(sessionIdentity),
          };
          ctx.permLog(`HERMES ELICITATION: tool=${toolName} session=${sessionId}`);
          ctx.updateSession(sessionId, "notification", "Elicitation", hermesSessionOptions);

          const permEntry = {
            res,
            abortHandler: null,
            suggestions: [],
            sessionId,
            ...trustedSessionFields(sessionIdentity),
            bubble: null,
            hideTimer: null,
            toolName,
            toolInput: elicitationInput,
            elicitationDetailInput: elicitation.detailDisplayInput,
            detailTruncated: elicitation.detailTruncated,
            elicitationWireInput: elicitation.wireInput,
            toolUseId,
            toolInputFingerprint,
            resolvedSuggestion: null,
            createdAt: Date.now(),
            interaction,
            sessionAutomationIdentity,
            isElicitation: true,
            isHermes: true,
            agentId: "hermes",
            cwd: hermesSessionOptions.cwd || "",
            agentPid: hermesSessionOptions.agentPid || null,
            sourcePid: hermesSessionOptions.sourcePid || null,
            pidChain: hermesSessionOptions.pidChain || null,
            tmuxSocket: hermesSessionOptions.tmuxSocket || null,
            tmuxClient: hermesSessionOptions.tmuxClient || null,
            orcaPaneKey: hermesSessionOptions.orcaPaneKey || null,
            editor: hermesSessionOptions.editor || null,
          };
          const abortHandler = () => {
            if (res.writableFinished) return;
            ctx.permLog("hermes abortHandler fired (elicitation)");
            ctx.resolvePermissionEntry(permEntry, "no-decision", "Client disconnected", CLIENT_DISCONNECTED_OPTIONS);
          };
          permEntry.abortHandler = abortHandler;
          res.on("close", abortHandler);
          addPendingPermission(ctx, permEntry);
          recordRequestHookEvent.accepted();
          try {
            ctx.showPermissionBubble(permEntry);
          } catch (bubbleErr) {
            ctx.permLog(`hermes elicitation bubble failed: ${bubbleErr && bubbleErr.message} -> no decision`);
            removePendingPermission(ctx, permEntry, "hermes-elicitation-bubble-failed");
            if (permEntry.abortHandler) res.removeListener("close", permEntry.abortHandler);
            if (permEntry.autoCloseTimer) { clearTimeout(permEntry.autoCloseTimer); permEntry.autoCloseTimer = null; }
            if (permEntry.hideTimer) { clearTimeout(permEntry.hideTimer); permEntry.hideTimer = null; }
            if (permEntry.bubble && !permEntry.bubble.isDestroyed()) {
              try { permEntry.bubble.destroy(); } catch {}
            }
            permEntry.bubble = null;
            sendHermesPermissionNoDecision(res);
            return;
          }
          if (Array.isArray(elicitationInput.questions) && elicitationInput.questions.length > 0) {
            startRemoteApproval(ctx, permEntry);
          }
          return;
        }

        // General permission request
        const hermesSessionOptions = {
          ...buildHermesPermissionSessionOptions(data, remoteProfile, wslSourced),
          sessionAutomationIdentity,
          ...trustedSessionFields(sessionIdentity),
        };
        // Optional external review (#995), settled before the automatic-allow
        // path in showPermissionBubble().
        const permissionReview = isPermissionReviewEnabled(ctx)
          ? await settlePermissionReview(ctx, res, {
            agentId: "hermes",
            recordRequestHookEvent,
            sessionId,
            sessionAutomationIdentity,
            interaction,
            toolName,
            toolInput: rawInput,
            cwd: hermesSessionOptions.cwd || "",
            permissionReminder: permissionReminder.permissionReminder,
            authorizationChanged: () => shouldBypassHermesBubble(ctx)
              ? "hermes-bubbles-disabled"
              : null,
            onCancelled: () => {
              if (!res.headersSent && !res.destroyed) sendHermesPermissionNoDecision(res);
            },
          })
          : null;
        if (permissionReview === REVIEW_CANCELLED) return;
        ctx.permLog(`HERMES PERMISSION: tool=${toolName} session=${sessionId}`);
        ctx.updateSession(sessionId, "notification", "PermissionRequest", hermesSessionOptions);

        const permEntry = {
          res,
          abortHandler: null,
          suggestions: [],
          sessionId,
          ...trustedSessionFields(sessionIdentity),
          bubble: null,
          hideTimer: null,
          toolName,
          toolInput,
          ...permissionDetail,
          ...permissionReminder,
          permissionReview,
          toolUseId,
          toolInputFingerprint,
          resolvedSuggestion: null,
          createdAt: Date.now(),
          interaction,
          sessionAutomationIdentity,
          isHermes: true,
          agentId: "hermes",
          cwd: hermesSessionOptions.cwd || "",
          agentPid: hermesSessionOptions.agentPid || null,
          sourcePid: hermesSessionOptions.sourcePid || null,
          pidChain: hermesSessionOptions.pidChain || null,
          tmuxSocket: hermesSessionOptions.tmuxSocket || null,
          tmuxClient: hermesSessionOptions.tmuxClient || null,
          orcaPaneKey: hermesSessionOptions.orcaPaneKey || null,
          editor: hermesSessionOptions.editor || null,
        };
        const abortHandler = () => {
          if (res.writableFinished) return;
          ctx.permLog("hermes abortHandler fired");
          ctx.resolvePermissionEntry(permEntry, "no-decision", "Client disconnected", CLIENT_DISCONNECTED_OPTIONS);
        };
        permEntry.abortHandler = abortHandler;
        res.on("close", abortHandler);
        addPendingPermission(ctx, permEntry);
        recordRequestHookEvent.accepted();
        try {
          ctx.showPermissionBubble(permEntry);
        } catch (bubbleErr) {
          ctx.permLog(`hermes bubble failed: ${bubbleErr && bubbleErr.message} -> no decision`);
          removePendingPermission(ctx, permEntry, "hermes-bubble-failed");
          if (permEntry.abortHandler) res.removeListener("close", permEntry.abortHandler);
          if (permEntry.autoCloseTimer) { clearTimeout(permEntry.autoCloseTimer); permEntry.autoCloseTimer = null; }
          if (permEntry.hideTimer) { clearTimeout(permEntry.hideTimer); permEntry.hideTimer = null; }
          if (permEntry.bubble && !permEntry.bubble.isDestroyed()) {
            try { permEntry.bubble.destroy(); } catch {}
          }
          permEntry.bubble = null;
          sendHermesPermissionNoDecision(res);
        }
        return;
      }

      // The remaining branch is the shared Claude Code / CodeBuddy-style
      // blocking permission transport. Registry capabilities are the routing
      // authority: a known state-only agent must never inherit this path just
      // because it has a valid agent_id. Pi and Antigravity are intentionally
      // handled above because their stale-client compatibility responses are
      // agent-specific; every other non-approving agent gets a neutral 204.
      const registeredAgent = getAgent(agentId);
      if (!registeredAgent
        || !registeredAgent.capabilities
        || registeredAgent.capabilities.permissionApproval !== true) {
        recordRequestHookEvent.droppedUnsupported();
        ctx.permLog(`${agentId} has no permission-approval capability -> no decision`);
        sendGenericPermissionNoDecision(res);
        return;
      }

      // ── Claude Code branch ──
      // DND: destroy connection — do NOT send deny on the user's behalf.
      // CC falls back to its built-in chat permission prompt so the user
      // decides themselves. Spike 2026-04-07 confirmed: CC shows Allow/
      // Deny in chat, no hang, no timeout. Same pattern as opencode
      // silent drop (95cbfc7).
      const ccAgentId = agentId;
      const toolName = typeof data.tool_name === "string" ? data.tool_name : "Unknown";
      // The card shows the request as sent; automation judges the tool that
      // would really run.
      const requestedTool = ccAgentId === "codebuddy"
        ? unwrapDeferredTool(toolName, data.tool_input)
        : { toolName, toolInput: null };
      const interaction = classifyPermissionInteraction({
        agentId: ccAgentId,
        eventKind: "permission",
        toolName: requestedTool.toolName,
      });
      if (ctx.doNotDisturb) {
        recordRequestHookEvent.droppedByDnd();
        ctx.permLog("CC DND → destroy connection, CC chat fallback");
        res.destroy();
        return;
      }

      // Agent gate: mirror DND — destroy the connection so CC (or
      // codebuddy, since they share this path) falls back to its built-in
      // chat prompt. Any non-opencode agent_id passing through here
      // gets the same treatment.
      if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled(ccAgentId)) {
        recordRequestHookEvent.droppedByDisabled();
        ctx.permLog(`${ccAgentId} disabled → destroy connection, chat fallback`);
        res.destroy();
        return;
      }

      const hasExactToolInput = data.tool_input !== null
        && typeof data.tool_input === "object"
        && !Array.isArray(data.tool_input);
      const rawInput = hasExactToolInput ? data.tool_input : {};
      const toolInput = truncateDeep(rawInput);
      // Claude Code's PermissionRequest contract needs updatedInput when an
      // interactive built-in such as ExitPlanMode is allowed. Keep the exact
      // parsed request object separate from the truncated display copy so an
      // approval can never echo normalized, clipped, or otherwise unseen data.
      const planReviewWireInput = interaction.intent === INTERACTION_INTENT.PLAN_REVIEW
        && hasExactToolInput
        ? rawInput
        : null;
      const permissionDetail = preparePermissionDetail(toolName, rawInput);
      const permissionReminder = requestedTool.toolName === toolName
        ? preparePermissionReminder(toolName, rawInput)
        : preparePermissionReminder(requestedTool.toolName, requestedTool.toolInput);
      const toolUseId = normalizeHookToolUseId(
        data.tool_use_id ?? data.toolUseId ?? data.toolUseID
      );
      const toolInputFingerprint = buildToolInputFingerprint(rawInput);
      const sessionIdentity = resolvePermissionSession(data.session_id, "default");
      const sessionId = sessionIdentity.sessionId;
      // Tag the permEntry with the source agent. Clawd's HTTP permission
      // path is shared between Claude Code and codebuddy (both set
      // capabilities.permissionApproval=true and POST here). Stamping lets
      // dismissPermissionsByAgent() clean up the right ones when the user
      // disables an agent mid-flight.
      const permAgentId = agentId;
      // CC subagent origin (#451): stamped on the permEntry so the settings
      // side effect can dismiss exactly the subagent bubbles when the
      // sub-gate flips off, without touching main-thread ones.
      const subagentId = hookIdentity.source === "subagent" ? hookIdentity.subagentId : null;
      const subagentType = hookIdentity.source === "subagent" ? hookIdentity.subagentType : null;
      const rawSuggestions = Array.isArray(data.permission_suggestions) ? data.permission_suggestions : [];
      const suggestions = normalizePermissionSuggestions(rawSuggestions);

      const existingSession = ctx.sessions.get(sessionId);
      if (existingSession && existingSession.headless) {
        recordRequestHookEvent.accepted();
        ctx.permLog(`SKIPPED: headless session=${sessionId}`);
        ctx.sendPermissionResponse(res, "deny", "Non-interactive session; auto-denied");
        return;
      }

      if (ctx.PASSTHROUGH_TOOLS.has(toolName)) {
        recordRequestHookEvent.accepted();
        ctx.permLog(`PASSTHROUGH: tool=${toolName} session=${sessionId}`);
        ctx.sendPermissionResponse(res, "allow");
        return;
      }

      if (shouldBypassCCSubagentBubble(ctx, interaction, permAgentId, hookIdentity)) {
        recordRequestHookEvent.accepted();
        ctx.permLog(`${permAgentId} subagent bubbles disabled → destroy connection, chat fallback (tool=${toolName} subagent=${subagentType || subagentId})`);
        res.destroy();
        return;
      }

      // The per-agent permission gate is a pre-review native fallback. The
      // global bubble switch is deliberately not folded in here: when it is
      // the only switch that is off, a configured remote-only reviewer still
      // needs the request and the review result.
      const ccAgentGateOff = !isDecisionInteraction(interaction)
        && typeof ctx.isAgentPermissionsEnabled === "function"
        && !ctx.isAgentPermissionsEnabled(permAgentId);
      if (ccAgentGateOff) {
        recordRequestHookEvent.accepted();
        ctx.permLog(`${permAgentId} bubbles disabled → destroy connection, chat fallback before external review (tool=${toolName})`);
        res.destroy();
        return;
      }

      // Optional external review (#995): settled here, once, before any path
      // below can auto-allow or hand the request to a remote channel. The
      // verdict is frozen on the entry; decision helpers stay synchronous.
      // The synchronous enable check keeps this handler in one execution
      // segment when the feature is off (README: opencode v1 ACK + enqueue).
      //
      // The response is scoped here: every branch below registers its own
      // abortHandler only AFTER the entry exists, which is too late for a
      // client that disconnects while the gate runs.
      const permissionReview = isPermissionReviewEnabled(ctx)
        ? await settlePermissionReview(ctx, res, {
          agentId: permAgentId,
          recordRequestHookEvent,
          sessionId,
          sessionAutomationIdentity,
          interaction,
          toolName,
          toolInput: rawInput,
          cwd: existingSession && typeof existingSession.cwd === "string"
            ? existingSession.cwd
            : (typeof data.cwd === "string" ? data.cwd : ""),
          permissionReminder: permissionReminder.permissionReminder,
          authorizationChanged: () => {
            if (
              !isDecisionInteraction(interaction)
              && typeof ctx.isAgentPermissionsEnabled === "function"
              && !ctx.isAgentPermissionsEnabled(permAgentId)
            ) return "agent-bubbles-disabled";
            if (shouldBypassCCSubagentBubble(ctx, interaction, permAgentId, hookIdentity)) {
              return "subagent-bubbles-disabled";
            }
            return null;
          },
          // The Claude/CodeBuddy fallback is the native chat prompt: destroy
          // the connection so no decision is forged, then stop.
          onCancelled: () => {
            if (!res.headersSent && !res.destroyed) {
              try { res.destroy(); } catch {}
            }
          },
        })
        : null;
      if (permissionReview === REVIEW_CANCELLED) return;

      if (shouldBypassCCBubble(ctx, interaction, permAgentId)) {
        recordRequestHookEvent.accepted();
        // "Permission bubbles disabled" (the global/local toggle) only means
        // no desktop window — it must not also drop Telegram remote approval.
        // "<agent> bubbles disabled" is the per-agent gate (isAgentPermissionsEnabled),
        // a stronger opt-out that keeps Clawd fully out of that agent's loop —
        // including remote channels — so it is checked first and falls straight
        // back to the native chat prompt even when the global toggle is also off.
        const agentGateOff = typeof ctx.isAgentPermissionsEnabled === "function"
          && !ctx.isAgentPermissionsEnabled(permAgentId);
        if (!agentGateOff && !arePermissionBubblesEnabled(ctx)) {
          const remoteOnlyResult = tryRemoteOnlyApproval(ctx, {
            res, sessionId, toolName, toolInput, toolUseId, toolInputFingerprint,
            agentId: permAgentId, subagentId, subagentType, suggestions, interaction,
            sessionAutomationIdentity,
            ...trustedSessionFields(sessionIdentity),
            ...permissionReminder,
            permissionReview,
          });
          if (remoteOnlyResult.handled) return;
          ctx.permLog(`permission bubbles disabled, no remote approval available → destroy connection, chat fallback (tool=${toolName})`);
          res.destroy();
          return;
        }
        const reason = agentGateOff ? `${permAgentId} bubbles disabled` : "permission bubbles disabled";
        ctx.permLog(`${reason} → destroy connection, chat fallback (tool=${toolName})`);
        res.destroy();
        return;
      }

      // CodeBuddy shares the transport route but its rich elicitation/plan
      // response contract is not verified. Do not create a Claude-shaped entry;
      // dropping the connection reuses the route's existing native fallback
      // primitive while keeping the new decision branch explicit.
      if (permAgentId === "codebuddy" && isDecisionInteraction(interaction)) {
        recordRequestHookEvent.accepted();
        ctx.permLog(`codebuddy decision -> native fallback before entry (intent=${interaction.intent} tool=${toolName})`);
        res.destroy();
        return;
      }

      // Elicitation (AskUserQuestion) — show notification bubble, not permission bubble.
      // User clicks "Go to Terminal" → deny → Claude Code falls back to terminal.
      if (interaction.intent === INTERACTION_INTENT.HUMAN_QUESTION) {
        const elicitation = prepareElicitationToolInput(rawInput);
        if (!elicitation.canAnswer) {
          recordRequestHookEvent.accepted();
          ctx.permLog(`ELICITATION unsupported shape (${elicitation.reason}) -> native fallback`);
          res.destroy();
          return;
        }
        const elicitationInput = elicitation.displayInput;
        ctx.permLog(`ELICITATION: tool=${toolName} session=${sessionId}`);
        ctx.updateSession(sessionId, "notification", "Elicitation", {
          agentId: permAgentId,
          sessionAutomationIdentity,
          ...trustedSessionFields(sessionIdentity),
        });

        const permEntry = {
          res,
          abortHandler: null,
          suggestions: [],
          sessionId,
          ...trustedSessionFields(sessionIdentity),
          bubble: null,
          hideTimer: null,
          toolName,
          toolInput: elicitationInput,
          elicitationDetailInput: elicitation.detailDisplayInput,
          detailTruncated: elicitation.detailTruncated,
          elicitationWireInput: elicitation.wireInput,
          toolUseId,
          toolInputFingerprint,
          resolvedSuggestion: null,
          createdAt: Date.now(),
          interaction,
          sessionAutomationIdentity,
          isElicitation: true,
          agentId: permAgentId,
          subagentId,
          subagentType,
        };
        const abortHandler = () => {
          if (res.writableFinished) return;
          ctx.permLog("abortHandler fired (elicitation)");
          ctx.resolvePermissionEntry(permEntry, "no-decision", "Client disconnected", CLIENT_DISCONNECTED_OPTIONS);
        };
        permEntry.abortHandler = abortHandler;
        res.on("close", abortHandler);
        addPendingPermission(ctx, permEntry);
        recordRequestHookEvent.accepted();
        try {
          ctx.showPermissionBubble(permEntry);
        } catch (bubbleErr) {
          ctx.permLog(`elicitation bubble failed: ${bubbleErr && bubbleErr.message} -> terminal fallback`);
          removePendingPermission(ctx, permEntry, "elicitation-bubble-failed");
          if (permEntry.abortHandler) res.removeListener("close", permEntry.abortHandler);
          if (permEntry.autoCloseTimer) { clearTimeout(permEntry.autoCloseTimer); permEntry.autoCloseTimer = null; }
          if (permEntry.hideTimer) { clearTimeout(permEntry.hideTimer); permEntry.hideTimer = null; }
          if (permEntry.bubble && !permEntry.bubble.isDestroyed()) {
            try { permEntry.bubble.destroy(); } catch {}
          }
          permEntry.bubble = null;
          ctx.sendPermissionResponse(res, "deny", "Elicitation bubble unavailable; answer in terminal", "Elicitation");
          return;
        }
        if (Array.isArray(elicitationInput.questions) && elicitationInput.questions.length > 0) {
          startRemoteApproval(ctx, permEntry);
        }
        return;
      }

      const permEntry = {
        res,
        abortHandler: null,
        suggestions,
        sessionId,
        ...trustedSessionFields(sessionIdentity),
        bubble: null,
        hideTimer: null,
        toolName,
        toolInput,
        planReviewWireInput,
        ...permissionDetail,
        ...permissionReminder,
        permissionReview,
        toolUseId,
        toolInputFingerprint,
        resolvedSuggestion: null,
        createdAt: Date.now(),
        interaction,
        sessionAutomationIdentity,
        agentId: permAgentId,
        subagentId,
        subagentType,
      };
      const abortHandler = () => {
        if (res.writableFinished) return;
        ctx.permLog("abortHandler fired");
        ctx.resolvePermissionEntry(permEntry, "no-decision", "Client disconnected", CLIENT_DISCONNECTED_OPTIONS);
      };
      permEntry.abortHandler = abortHandler;
      res.on("close", abortHandler);

      addPendingPermission(ctx, permEntry);

      // Play notification animation on the pet body so the bubble doesn't
      // appear "silently". Mirrors the other permission-notification branches
      // and the Elicitation branch above. state.js:581 has a special
      // PermissionRequest branch that setStates notification without
      // mutating session state — so working/thinking is preserved for resolve.
      ctx.updateSession(sessionId, "notification", "PermissionRequest", {
        agentId: permAgentId,
        sessionAutomationIdentity,
        ...trustedSessionFields(sessionIdentity),
      });

      ctx.permLog(`showing bubble: tool=${toolName} session=${sessionId} suggestions=${suggestions.length} stack=${ctx.pendingPermissions.length}`);
      recordRequestHookEvent.accepted();
      try {
        ctx.showPermissionBubble(permEntry);
      } catch (bubbleErr) {
        // Mirror the Codex branch: a BrowserWindow construction failure
        // here would leave a ghost permEntry in pendingPermissions because
        // abortHandler only fires on res close. Pop the entry explicitly and
        // destroy the socket so CC falls back to its built-in chat prompt
        // (non-blocking error per hooks doc) instead of hanging on a stale
        // bubble that was never visible. showPermissionBubble assigns
        // permEntry.bubble before loadFile/showInactive/reposition, so a
        // throw after that point leaves a partially-constructed window —
        // tear it down along with any timers we've armed.
        ctx.permLog(`bubble failed: ${bubbleErr && bubbleErr.message} -> drop connection, chat fallback`);
        removePendingPermission(ctx, permEntry, "bubble-failed");
        if (permEntry.abortHandler) res.removeListener("close", permEntry.abortHandler);
        if (permEntry.autoCloseTimer) { clearTimeout(permEntry.autoCloseTimer); permEntry.autoCloseTimer = null; }
        if (permEntry.hideTimer) { clearTimeout(permEntry.hideTimer); permEntry.hideTimer = null; }
        if (permEntry.bubble && !permEntry.bubble.isDestroyed()) {
          try { permEntry.bubble.destroy(); } catch {}
        }
        permEntry.bubble = null;
        try { res.destroy(); } catch {}
        return;
      }
      startRemoteApproval(ctx, permEntry);
    } catch (err) {
      ctx.permLog(`/permission handler error: ${err && err.message}`);
      // Response may already be sent (opencode branch 200-ACKs before
      // processing), so guard against a second writeHead.
      if (!res.headersSent) {
        res.writeHead(500);
        res.end("internal error");
      }
    }
  });
}

module.exports = {
  settlePermissionReview,
  REVIEW_CANCELLED,
  MAX_PERMISSION_BODY_BYTES,
  mapOpencodeV2ShellResource,
  shouldBypassCCBubble,
  shouldBypassCCSubagentBubble,
  shouldBypassCodexBubble,
  shouldBypassQwenCodeBubble,
  shouldBypassCopilotBubble,
  shouldBypassFamilyBubble,
  arePermissionBubblesEnabled,
  shouldInterceptCodexPermission,
  shouldMuteCodexNativeNotificationSound,
  sendCodexPermissionNoDecision,
  sendQwenCodePermissionNoDecision,
  sendCopilotPermissionNoDecision,
  sendPiPermissionAllow,
  sendAntigravityPermissionNoDecision,
  sendDshPermissionNoDecision,
  sendHermesPermissionNoDecision,
  shouldBypassDshBubble,
  shouldBypassHermesBubble,
  handlePermissionPost,
};

module.exports.__test = {
  isCodexAutomationClaimTool,
  isCodexAutomationClaimShape,
  shouldClaimCodexPermissionForAutomation,
};
