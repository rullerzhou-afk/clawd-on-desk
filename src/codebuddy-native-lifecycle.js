"use strict";

const { TURN_RE } = require("../hooks/codebuddy-native-wire");

function normalizeCodebuddyGenerationId(value) {
  return typeof value === "string" && TURN_RE.test(value) ? value : null;
}

function isStaleCodebuddyTerminalEvent(session, event, generationId) {
  // Only generations actually superseded in this session are stale. A new
  // generation can first appear in Stop when its prompt hook was lost.
  return session?.agentId === "codebuddy" && (session.profileId || "local") === "local"
    && !session.host && !session.wslDistro && !session.headless
    && ["Stop", "PostToolUse", "PostToolUseFailure"].includes(event)
    && !!normalizeCodebuddyGenerationId(generationId)
    && !!normalizeCodebuddyGenerationId(session.codebuddyGenerationId)
    && generationId !== session.codebuddyGenerationId
    && Array.isArray(session.codebuddyRetiredGenerationIds)
    && session.codebuddyRetiredGenerationIds.includes(generationId);
}

function mergeCodebuddyGenerationHistory(session, event, generationId) {
  const previous = normalizeCodebuddyGenerationId(session?.codebuddyGenerationId);
  const current = normalizeCodebuddyGenerationId(generationId) || previous;
  const retired = event === "SessionStart" ? []
    : (session?.codebuddyRetiredGenerationIds || []).filter(normalizeCodebuddyGenerationId);
  if (event !== "SessionStart" && previous && previous !== current) retired.push(previous);
  return { codebuddyGenerationId: current,
    codebuddyRetiredGenerationIds: [...new Set(retired)].filter(id => id !== current).slice(-32) };
}

module.exports = { normalizeCodebuddyGenerationId, isStaleCodebuddyTerminalEvent, mergeCodebuddyGenerationHistory };
