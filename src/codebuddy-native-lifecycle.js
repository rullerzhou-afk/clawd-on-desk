"use strict";

const { SESSION_RE, TURN_RE } = require("../hooks/codebuddy-native-wire");
const path = require("node:path");
const { matchesCodebuddySessionIdentity } = require("./session-automation-identity");

function normalizeCodebuddyGenerationId(value) {
  return typeof value === "string" && TURN_RE.test(value) ? value : null;
}

function isStaleCodebuddyTerminalEvent(session, event, generationId) {
  // Only generations actually superseded in this session are stale. A new
  // generation can first appear in Stop when its prompt hook was lost.
  return session?.agentId === "codebuddy" && (session.profileId || "local") === "local"
    && !session.host && !session.wslDistro && !session.headless
    && (["Stop", "PostToolUse", "PostToolUseFailure"].includes(event)
      || (event === "SessionStart" && session.codebuddyClient === "CodeBuddyIDE"))
    && !!normalizeCodebuddyGenerationId(generationId)
    && !!normalizeCodebuddyGenerationId(session.codebuddyGenerationId)
    && generationId !== session.codebuddyGenerationId
    && Array.isArray(session.codebuddyRetiredGenerationIds)
    && session.codebuddyRetiredGenerationIds.includes(generationId);
}

function isDuplicateCodebuddyIdeStart(session, event, incoming, { identityChanged = false, isProcessAlive } = {}) {
  if (event !== "SessionStart" || identityChanged || !session || !incoming
    || incoming.agentId !== "codebuddy" || incoming.agentIdDefaulted === true
    || incoming.hookSource !== "codebuddy-hook" || incoming.codebuddyClient !== "CodeBuddyIDE"
    || session.codebuddyClient !== "CodeBuddyIDE" || (incoming.profileId || "local") !== "local"
    || incoming.host || incoming.wslDistro || incoming.headless || incoming.subagentId || incoming.subagentType
    || !SESSION_RE.test(incoming.rawSessionId || "") || incoming.rawSessionId !== session.rawSessionId
    || !normalizeCodebuddyGenerationId(incoming.codebuddyGenerationId)
    || incoming.codebuddyGenerationId !== session.codebuddyGenerationId
    || typeof incoming.transcriptPath !== "string" || !path.isAbsolute(incoming.transcriptPath)
    || path.basename(incoming.transcriptPath) !== incoming.rawSessionId + ".jsonl"
    || incoming.transcriptPath !== session.transcriptPath
    || !Number.isSafeInteger(incoming.agentPid) || incoming.agentPid <= 0 || incoming.agentPid !== session.agentPid
    || (incoming.sourcePid && incoming.sourcePid !== session.sourcePid)
    || (incoming.sessionAutomationIdentity && incoming.sessionAutomationIdentity.eligible !== true)
    || !matchesCodebuddySessionIdentity(session, session.sessionAutomationIdentity)
    || typeof isProcessAlive !== "function") return false;
  try { return isProcessAlive(incoming.agentPid) === true; } catch { return false; }
}

function mergeCodebuddyGenerationHistory(session, event, generationId, { resetIdentity = false } = {}) {
  const previous = normalizeCodebuddyGenerationId(session?.codebuddyGenerationId);
  const current = normalizeCodebuddyGenerationId(generationId) || previous;
  // IDE Start can repeat within one live conversation. Preserve its known
  // retired turns until the process/client/transcript identity is rebuilt.
  const reset = event === "SessionStart" && (resetIdentity || session?.codebuddyClient !== "CodeBuddyIDE");
  const retired = reset ? []
    : (session?.codebuddyRetiredGenerationIds || []).filter(normalizeCodebuddyGenerationId);
  if (!reset && previous && previous !== current) retired.push(previous);
  return { codebuddyGenerationId: current,
    codebuddyRetiredGenerationIds: [...new Set(retired)].filter(id => id !== current).slice(-32) };
}

module.exports = { normalizeCodebuddyGenerationId, isStaleCodebuddyTerminalEvent, isDuplicateCodebuddyIdeStart,
  mergeCodebuddyGenerationHistory };
