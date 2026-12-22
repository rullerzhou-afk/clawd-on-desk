"use strict";
const { getAgent } = require("../agents/registry");

function isLocalApprovalReminderSession(session) {
  return getAgent(session?.agentId)?.capabilities.approvalReminder === true
    && !session.host
    && !session.wslDistro
    && session.platform !== "wsl"
    && (session.profileId || "local") === "local";
}

function isTerminalWaitSession(session) {
  return getAgent(session?.agentId)?.capabilities.terminalWaitReminder === true && !session.headless;
}

// Codex waits are projected from pending attention. Kiro reminders, Claude
// turn-ask cards and DSH question cards have no decision channel of their own.
function isBlockingPermissionEntry(entry) {
  return !!entry
    && entry.agentId !== "codex"
    && !entry.isKiroDesktopNotify
    && !entry.isClaudeTurnAskNotify
    && !entry.isDshUserInputNotify
    && !entry.headless
    && !(entry.res && (entry.res.destroyed || entry.res.writableEnded));
}

module.exports = { isLocalApprovalReminderSession, isTerminalWaitSession, isBlockingPermissionEntry };
