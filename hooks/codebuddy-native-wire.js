"use strict";

const { CLAWD_SERVER_HEADER, CLAWD_SERVER_ID } = require("./server-config");
const path = require("path");

// Native interruption protocol is separate from CodeBuddy's HTTP permission
// hook. Keep this helper pure Node so the deployed command hook can share it.
const PROTOCOL = "clawd.codebuddy.interaction.v1";
const ROUTE = "/codebuddy/interaction";
const SESSION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TURN_RE = /^[0-9a-f]{32}$/i;
const MAX_BODY_BYTES = 256 * 1024;
const NATIVE_TOOL_APPROVAL_NAMES = new Set(["Bash", "Read", "Write", "Edit", "Glob", "Grep", "PowerShell"]);

// CodeBuddy can run a tool through a generic wrapper whose input names the real
// one. Decide on the real tool: the wrapper may hold a plan or a question. An
// unreadable or nested wrapper has no known tool, so it gets an empty name.
function unwrapDeferredTool(toolName, toolInput) {
  if (typeof toolName !== "string" || toolName.trim().toLowerCase() !== "deferexecutetool") {
    return { toolName, toolInput };
  }
  const innerName = typeof toolInput?.toolName === "string" ? toolInput.toolName.trim() : "";
  const params = toolInput?.params;
  if (!innerName || innerName.toLowerCase() === "deferexecutetool"
    || !params || typeof params !== "object" || Array.isArray(params)) return { toolName: "", toolInput: {} };
  return { toolName: innerName, toolInput: params };
}

// The user decided on exactly this content. Any difference, including the plan
// text shown on the card, means the decision no longer applies.
function sameNativeInteraction(left, right) {
  return !!left && !!right && left.toolName === right.toolName && left.toolUseId === right.toolUseId
    && left.plan === right.plan && left.oversizedPlan === right.oversizedPlan
    && JSON.stringify(left.toolInput) === JSON.stringify(right.toolInput);
}

function supportedVersion(version, client) {
  if (typeof version !== "string" || (client !== "CLI" && client !== "CodeBuddyIDE")) return false;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  if (![major, minor, patch].every(Number.isSafeInteger)) return false;

  // Keep the shared runtime ranges and the IDE-only exceptions. IDE 5.1.0
  // still sends 2.190.0. The 5.1.1 release already reports the IDE version.
  if (major === 2 && ((minor === 188 && patch >= 1) || minor === 189)) return true;
  if (client === "CodeBuddyIDE") {
    return version === "2.185.0" || version === "2.190.0"
      || (major === 5 && (minor > 1 || (minor === 1 && patch >= 1)));
  }
  return major === 2 && (minor > 191 || (minor === 191 && patch >= 3));
}

function prepareNativeRequest(data) {
  if (!data || data.agent_id !== "codebuddy" || data.hook_source !== "codebuddy-native"
    || data.interaction_protocol !== PROTOCOL || !supportedVersion(data.version, data.codebuddy_client)
    || !["CLI", "CodeBuddyIDE"].includes(data.codebuddy_client)
    || typeof data.session_id !== "string" || typeof data.generation_id !== "string"
    || !SESSION_RE.test(data.session_id) || !TURN_RE.test(data.generation_id)
    || typeof data.transcript_path !== "string" || !path.isAbsolute(data.transcript_path)
    || path.basename(data.transcript_path) !== data.session_id + ".jsonl"
    || typeof data.tool_use_id !== "string" || !data.tool_use_id || data.tool_use_id.length > 128
    || /[\u0000-\u001f\u007f]/.test(data.tool_use_id)
    || (!["AskUserQuestion", "ExitPlanMode"].includes(data.tool_name) && !NATIVE_TOOL_APPROVAL_NAMES.has(data.tool_name))
    || !data.tool_input || typeof data.tool_input !== "object" || Array.isArray(data.tool_input)
    || data.host || data.wsl || data.wsl_distro || data.wsl_sourced || data.headless || data.subagent_id || data.subagent_type
    || (data.approval_label !== undefined && (typeof data.approval_label !== "string"
      || !data.approval_label.trim() || data.approval_label.length > 160
      || /[\u0000-\u001f\u007f]/.test(data.approval_label)))
    || (data.plan_preview !== undefined && (typeof data.plan_preview !== "string"
      || Buffer.byteLength(data.plan_preview, "utf8") > 64 * 1024))) return null;
  return { sessionId: data.session_id, turnId: data.generation_id,
    toolUseId: data.tool_use_id, toolName: data.tool_name, toolInput: data.tool_input,
    plan: data.plan_preview || null, approvalLabel: data.approval_label || null };
}

function validateNativeDecision(interaction, decision) {
  if (!decision || !["allow", "deny"].includes(decision.behavior)) return null;
  if (interaction.toolName === "AskUserQuestion") {
    // Closing a question card must never call native deny: CodeBuddy interprets
    // deny as "skip question" and approves the tool with a fabricated answer.
    if (decision.behavior !== "allow" || !decision.answers || typeof decision.answers !== "object"
      || Array.isArray(decision.answers)) return null;
    const questions = interaction.toolInput.questions;
    if (!Array.isArray(questions) || !questions.length || questions.length > 5
      || Object.keys(decision.answers).length !== questions.length) return null;
    const answers = Object.create(null);
    for (const question of questions) {
      const key = question && question.question;
      const rawAnswer = decision.answers[key];
      const answer = Array.isArray(rawAnswer) ? rawAnswer : [rawAnswer];
      if (typeof key !== "string" || !Object.prototype.hasOwnProperty.call(decision.answers, key)
        || !answer.length || answer.length > 6 || (question.multiSelect !== true && answer.length !== 1)
        || (question.multiSelect === true && !Array.isArray(rawAnswer))
        || new Set(answer).size !== answer.length
        || answer.some(value => typeof value !== "string" || !value.trim() || value.length > 4000)
        || answer.filter(value => !question.options?.some(option => option.label === value)).length > 1
        || Object.prototype.hasOwnProperty.call(answers, key)) return null;
      answers[key] = [...answer];
    }
    return { behavior: "allow", answers };
  }
  if (decision.answers !== undefined) return null;
  if (decision.message !== undefined && (typeof decision.message !== "string"
    || !decision.message.trim() || decision.message.length > 4000)) return null;
  return { behavior: decision.behavior, ...(interaction.toolName === "ExitPlanMode" && decision.behavior === "deny" && decision.message
    ? { message: decision.message } : {}) };
}

function nativeAnswersFromIndexed(interaction, indexed) {
  const questions = interaction.toolInput?.questions;
  if (!Array.isArray(questions) || !indexed || typeof indexed !== "object" || Array.isArray(indexed)
    || Object.keys(indexed).length !== questions.length) return null;
  const answers = Object.create(null);
  for (const [index, question] of questions.entries()) {
    if (!Object.prototype.hasOwnProperty.call(indexed, String(index))) return null;
    answers[question.question] = indexed[String(index)];
  }
  return validateNativeDecision(interaction, { behavior: "allow", answers })?.answers || null;
}

function matchesNativeQuestionReceipt(interaction, decision, result) {
  if (result?.status !== "completed" || interaction?.toolName !== "AskUserQuestion") return false;
  const checked = validateNativeDecision(interaction, decision);
  const text = result.output?.type === "text" ? result.output.text : null;
  if (!checked || typeof text !== "string") return false;
  const expected = interaction.toolInput.questions.map(question =>
    " · " + question.question + " → " + checked.answers[question.question].join(", ")).join("\n");
  return text.trim() === expected.trim();
}

async function authorizeNativeDecision(port, body, token, requestFn, signal) {
  try {
    const response = await requestFn("http://127.0.0.1:" + port, ROUTE, { method: "POST", signal,
      body: { ...body, confirmation_token: token, interaction_check: true }, timeoutMs: 2000 });
    return response.status === 200 && response.headers?.[CLAWD_SERVER_HEADER] === CLAWD_SERVER_ID
      && JSON.parse(response.text)?.authorized === true;
  } catch { return false; }
}

module.exports = { PROTOCOL, ROUTE, SESSION_RE, TURN_RE, MAX_BODY_BYTES,
  NATIVE_TOOL_APPROVAL_NAMES, supportedVersion, unwrapDeferredTool, sameNativeInteraction, prepareNativeRequest, validateNativeDecision, nativeAnswersFromIndexed };
module.exports.authorizeNativeDecision = authorizeNativeDecision;
module.exports.matchesNativeQuestionReceipt = matchesNativeQuestionReceipt;
