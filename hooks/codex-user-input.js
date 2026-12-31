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

function normalizeQuestion(value, index, asyncInput) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const question = cleanText(asyncInput ? value.title : value.question, LIMITS.question);
  if (!question) return null;
  const id = cleanText(value.id, LIMITS.questionId) || `question_${index + 1}`;
  const header = cleanText(value.header, LIMITS.header);
  const options = Array.isArray(value.options)
    ? value.options.slice(0, LIMITS.options).map((option) => {
      if (asyncInput && typeof option === "string") option = { label: option };
      if (!option || typeof option !== "object" || Array.isArray(option)) return null;
      const label = cleanText(option.label, LIMITS.optionLabel);
      if (!label) return null;
      return {
        label,
        description: cleanText(option.description, LIMITS.optionDescription),
      };
    }).filter(Boolean)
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

function normalizeRequestArguments(value, asyncInput = false) {
  let parsed = value;
  if (typeof parsed === "string") {
    try { parsed = JSON.parse(parsed); } catch { return null; }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const questions = Array.isArray(parsed.questions)
    ? parsed.questions.slice(0, LIMITS.questions).map((q, i) => normalizeQuestion(q, i, asyncInput)).filter(Boolean)
    : [];
  if (!questions.length) return null;
  const rawAutoResolutionMs = Number(parsed.autoResolutionMs ?? parsed.auto_resolution_ms);
  const autoResolutionMs = Number.isFinite(rawAutoResolutionMs) && rawAutoResolutionMs > 0
    ? Math.min(LIMITS.autoResolutionMs, Math.floor(rawAutoResolutionMs))
    : null;
  return { questions, autoResolutionMs };
}

const ASYNC_INPUT = "request_user_input_async";

// Desktop acknowledges delivery with a function_call_output before the user
// answers. Keep a separate pending key so that receipt cannot dismiss the card.
function asyncKey(id) {
  if (typeof id !== "string" || !id || id !== cleanText(id, LIMITS.callId)) return null;
  const key = "async_" + id;
  return key.length <= LIMITS.callId ? key : null;
}

function parseAsyncReply(payload) {
  if (payload.role !== "user" || !Array.isArray(payload.content)) return null;
  for (const part of payload.content) {
    if (part?.type !== "input_text" || typeof part.text !== "string") continue;
    const match = /^<send_user_message_question_reply>([\s\S]*)<\/send_user_message_question_reply>$/.exec(part.text.trim());
    if (!match) continue;
    try {
      const items = JSON.parse(match[1]);
      if (!Array.isArray(items) || !items.length) continue;
      let callId = null;
      for (const item of items) {
        const id = JSON.parse(item.questionItemId);
        if (!Array.isArray(id) || id.length !== 3 || id[0] !== ASYNC_INPUT
            || !Number.isSafeInteger(id[2]) || id[2] < 0) return null;
        const key = asyncKey(id[1]);
        if (!key || (callId && callId !== key)) return null;
        callId = key;
      }
      return { phase: "resolved", callId };
    } catch { /* Ignore malformed reply envelopes. */ }
  }
  return null;
}

function parseCodexUserInputRecord(record) {
  if (!record || record.type !== "response_item") return null;
  const payload = record.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  if (payload.type === "message") return parseAsyncReply(payload);
  const asyncInput = payload.type === "function_call" && payload.name === ASYNC_INPUT;
  const rawId = payload.call_id ?? payload.callId;
  const callId = asyncInput ? asyncKey(rawId) : normalizeCallId(rawId);
  if (!callId) return null;
  if (asyncInput || (payload.type === "function_call" && payload.name === "request_user_input")) {
    const request = normalizeRequestArguments(payload.arguments, asyncInput);
    return request ? { phase: "request", callId, ...request } : null;
  }
  if (payload.type === "function_call_output") {
    return { phase: "resolved", callId };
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
  normalizeCodexUserInputWire,
  normalizeRequestArguments,
  parseCodexUserInputRecord,
};
