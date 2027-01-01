"use strict";

// Shared, zero-dependency parser for Codex request_user_input transcript
// records. This file is deployed beside both local and remote monitors, so it
// intentionally uses no dependencies outside Node built-ins / hooks/.

const LIMITS = Object.freeze({
  callId: 128,
  questionId: 64,
  header: 48,
  question: 240,
  optionLabel: 80,
  optionDescription: 160,
  questions: 3,
  options: 3,
  autoResolutionMs: 240000,
});

function cleanText(value, maxLength) {
  if (typeof value !== "string") return "";
  const text = value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.slice(0, maxLength);
}

function normalizeCallId(value) {
  const callId = cleanText(value, LIMITS.callId);
  return callId || null;
}

function normalizeOption(option) {
  if (typeof option === "string") {
    const label = cleanText(option, LIMITS.optionLabel);
    return label ? { label, description: "" } : null;
  }
  if (!option || typeof option !== "object" || Array.isArray(option)) return null;
  const label = cleanText(option.label, LIMITS.optionLabel);
  if (!label) return null;
  return {
    label,
    description: cleanText(option.description, LIMITS.optionDescription),
  };
}

function normalizeQuestion(value, index) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const question = cleanText(value.question, LIMITS.question) || cleanText(value.title, LIMITS.question);
  if (!question) return null;
  const id = cleanText(value.id, LIMITS.questionId) || `question_${index + 1}`;
  const header = cleanText(value.header, LIMITS.header);
  const options = Array.isArray(value.options)
    ? value.options.slice(0, LIMITS.options).map(normalizeOption).filter(Boolean)
    : [];
  return {
    id,
    header,
    question,
    options,
    isOther: value.isOther === true,
    isSecret: value.isSecret === true,
  };
}

function normalizeRequestArguments(value) {
  let parsed = value;
  if (typeof parsed === "string") {
    try { parsed = JSON.parse(parsed); } catch { return null; }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const questions = Array.isArray(parsed.questions)
    ? parsed.questions.slice(0, LIMITS.questions).map(normalizeQuestion).filter(Boolean)
    : [];
  if (!questions.length) return null;
  const rawAutoResolutionMs = Number(parsed.autoResolutionMs ?? parsed.auto_resolution_ms);
  const autoResolutionMs = Number.isFinite(rawAutoResolutionMs) && rawAutoResolutionMs > 0
    ? Math.min(LIMITS.autoResolutionMs, Math.floor(rawAutoResolutionMs))
    : null;
  return { questions, autoResolutionMs };
}

function isAcceptedAsyncOutput(output) {
  if (output && typeof output === "object" && !Array.isArray(output)) {
    return output.accepted === true;
  }
  if (typeof output !== "string") return false;
  try {
    const parsed = JSON.parse(output);
    return !!(parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.accepted === true);
  } catch {
    return false;
  }
}

const INJECTED_USER_MESSAGE_PREFIXES = [
  /^#\s*AGENTS\.md instructions\b/i,
  /^<environment_context\b/i,
  /^<user_instructions\b/i,
  /^<instructions\b/i,
  /^<permissions\s+instructions\b/i,
  /^<collaboration_mode\b/i,
  /^<skills_instructions\b/i,
  /^<turn_aborted\b/i,
];

function extractFirstMessageText(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  for (const item of content) {
    if (typeof item === "string" && item.trim()) return item.trim();
    if (item && typeof item === "object" && typeof item.text === "string" && item.text.trim()) {
      return item.text.trim();
    }
  }
  return "";
}

function isCodexUserMessageRecord(record) {
  if (!record || typeof record !== "object") return false;
  const payload = record.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  if (record.type === "event_msg" && payload.type === "user_message") return true;
  if (record.type === "response_item" && payload.type === "message" && payload.role === "user") {
    const firstText = extractFirstMessageText(payload.content);
    if (firstText && INJECTED_USER_MESSAGE_PREFIXES.some((pattern) => pattern.test(firstText))) {
      return false;
    }
    return true;
  }
  return false;
}

function parseCodexUserInputRecord(record) {
  if (!record || record.type !== "response_item") return null;
  const payload = record.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const callId = normalizeCallId(payload.call_id ?? payload.callId);
  if (!callId) return null;
  if (
    payload.type === "function_call"
    && (payload.name === "request_user_input" || payload.name === "request_user_input_async")
  ) {
    const request = normalizeRequestArguments(payload.arguments);
    if (!request) return null;
    return payload.name === "request_user_input_async"
      ? { phase: "request", callId, async: true, ...request }
      : { phase: "request", callId, ...request };
  }
  if (payload.type === "function_call_output") {
    return isAcceptedAsyncOutput(payload.output)
      ? { phase: "resolved", callId, accepted: true }
      : { phase: "resolved", callId };
  }
  return null;
}

function normalizeCodexUserInputWire(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const phase = value.phase === "request" || value.phase === "resolved" ? value.phase : null;
  const callId = normalizeCallId(value.call_id ?? value.callId);
  if (!phase || !callId) return null;
  if (phase === "resolved") return { phase, callId };
  const request = normalizeRequestArguments(value);
  return request ? { phase, callId, ...request } : null;
}

module.exports = {
  LIMITS,
  isCodexUserMessageRecord,
  normalizeCodexUserInputWire,
  normalizeRequestArguments,
  parseCodexUserInputRecord,
};
