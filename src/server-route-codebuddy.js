"use strict";

const { randomBytes, timingSafeEqual } = require("node:crypto");
const { CLAWD_SERVER_HEADER, CLAWD_SERVER_ID } = require("../hooks/server-config");
const { PROTOCOL, MAX_BODY_BYTES, prepareNativeRequest, validateNativeDecision } = require("../hooks/codebuddy-native-wire");
const { resolveSessionIdentity } = require("./session-key");
const { classifyPermissionInteraction } = require("./permission-automation-policy");
const { prepareElicitationToolInput, preparePermissionDetail, buildToolInputFingerprint } = require("./server-permission-utils");
const { arePermissionBubblesEnabled, settlePermissionReview, REVIEW_CANCELLED } = require("./server-route-permission");
const { assessSessionAutomationIdentity } = require("./session-automation-identity");
const { preparePermissionReminder } = require("./permission-reminder");
const { isPermissionReviewEnabled } = require("./permission-review");
const { processAlive } = require("../hooks/shared-process");

function matchesNativeSession(ctx, data, wire) {
  const { sessionId } = resolveSessionIdentity(wire.sessionId, "local");
  const session = ctx.sessions.get(sessionId);
  const alive = typeof ctx.isProcessAlive === "function" ? ctx.isProcessAlive : processAlive;
  return !!(session && session.agentId === "codebuddy" && session.rawSessionId === wire.sessionId
    && (session.profileId || "local") === "local"
    && session.codebuddyClient === data.codebuddy_client && !session.host && !session.wslDistro && !session.headless
    && session.codebuddyGenerationId === wire.turnId && session.transcriptPath === data.transcript_path
    && (!session.agentPid || alive(session.agentPid))
    && !ctx.doNotDisturb && arePermissionBubblesEnabled(ctx)
    && ctx.isAgentEnabled?.("codebuddy") === true && ctx.isAgentPermissionsEnabled?.("codebuddy") === true);
}

function markUnconfirmed(entry, ctx) {
  if (!ctx.pendingPermissions.includes(entry)) return;
  entry.questionAwaitingDelivery = false;
  entry.questionDeliveryUnconfirmed = true;
  entry.interaction = { ...entry.interaction,
    automationEligibility: { autoTools: false, unattended: false },
    capabilities: { answerQuestions: false, allowDeny: false, planFeedback: false, nativeFallback: true } };
  if (entry.bubble) { ctx.syncPermissionBubbleContent?.(entry); return; }
  // An automatically approved tool never had a card. CodeBuddy may still be
  // waiting on it, so show the read-only one now.
  try { ctx.showPermissionBubble(entry); }
  catch { ctx.resolvePermissionEntry(entry, "no-decision", "Native interaction bubble unavailable"); }
}

function handleCodebuddyInteractionPost(req, res, { ctx, remoteProfile }) {
  const fallback = () => {
    if (!res.writableEnded && !res.destroyed) {
      res.writeHead(204, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID }); res.end();
    }
  };
  if (remoteProfile) { req.resume(); fallback(); return; }
  let size = 0;
  const chunks = [];
  req.on("data", chunk => {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) { chunks.length = 0; fallback(); }
    else chunks.push(chunk);
  });
  req.on("end", async () => {
    let createdEntry;
    try {
      if (size > MAX_BODY_BYTES || res.writableEnded || res.destroyed) return;
      let data;
      try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { fallback(); return; }
      // An attached IDE worker asks this while it waits, and leaves on a 204.
      if (data?.interaction_gate === true) {
        if (!matchesNativeSession(ctx, data, { sessionId: data.session_id, turnId: data.generation_id })) {
          fallback(); return;
        }
        res.writeHead(200, { [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID }); res.end(); return;
      }
      const wire = prepareNativeRequest(data);
      if (!wire) { fallback(); return; }
      if (wire.toolName === "ExitPlanMode" && data.codebuddy_client === "CodeBuddyIDE" && !wire.approvalLabel) {
        fallback(); return;
      }
      const identity = resolveSessionIdentity(wire.sessionId, "local");
      const { sessionId, rawSessionId, profileId } = identity;
      const keyMatches = entry => entry.isCodebuddyNative && entry.sessionId === sessionId
        && entry.nativeTurnId === wire.turnId && entry.toolUseId === wire.toolUseId;
      if (data.interaction_result !== undefined || data.interaction_check === true) {
        const entry = ctx.pendingPermissions.find(keyMatches);
        const token = data.confirmation_token;
        if (!entry || !/^[a-f0-9]{64}$/.test(token || "") || !entry.questionSubmissionToken
          || !timingSafeEqual(Buffer.from(token), Buffer.from(entry.questionSubmissionToken))
          || JSON.stringify(wire.toolInput) !== JSON.stringify(entry.nativeWire.toolInput)
          || wire.toolName !== entry.nativeWire.toolName || wire.approvalLabel !== entry.nativeWire.approvalLabel
          || data.transcript_path !== entry.nativeTranscriptPath
          || data.codebuddy_client !== entry.codebuddyClient
          || (data.interaction_check !== true && !["accepted", "resolved-elsewhere", "unknown"].includes(data.interaction_result))) {
          fallback(); return;
        }
        if (data.interaction_check === true) {
          if (!entry.questionAwaitingDelivery || entry.questionDeliveryUnconfirmed
            || entry._sessionTrustLifecycleCancelled === true
            || !matchesNativeSession(ctx, data, wire) || ctx.sessions.get(sessionId).agentPid !== entry.agentPid) {
            fallback(); return;
          }
          res.writeHead(200, { "Content-Type": "application/json", [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
          res.end(JSON.stringify({ authorized: true })); return;
        }
        clearTimeout(entry.nativeReceiptTimer); entry.nativeReceiptTimer = null;
        if (data.interaction_result === "unknown") markUnconfirmed(entry, ctx);
        else ctx.resolvePermissionEntry(entry,
          data.interaction_result === "accepted" ? entry.nativeDecision.behavior : "no-decision",
          "Native interaction resolved", { nativeConfirmed: true,
            disposition: { reason: "resolved", decided: data.interaction_result === "accepted" } });
        fallback(); return;
      }
      const session = ctx.sessions.get(sessionId);
      const duplicate = () => ctx.pendingPermissions.some(entry => keyMatches(entry) || (entry.agentId === "codebuddy"
        && entry.sessionId === sessionId && entry.toolUseId === wire.toolUseId));
      if (!matchesNativeSession(ctx, data, wire) || duplicate()
        || (data.codebuddy_client !== "CodeBuddyIDE" && !["AskUserQuestion", "ExitPlanMode"].includes(wire.toolName))) {
        fallback(); return;
      }
      const elicitation = wire.toolName === "AskUserQuestion" ? prepareElicitationToolInput(wire.toolInput) : null;
      if (elicitation && !elicitation.canAnswer) { fallback(); return; }
      const detail = preparePermissionDetail(wire.toolName, wire.plan ? { ...wire.toolInput, plan: wire.plan } : wire.toolInput);
      const interaction = classifyPermissionInteraction({ agentId: "codebuddy", eventKind: "codebuddy-native", toolName: wire.toolName });
      const sessionAutomationIdentity = assessSessionAutomationIdentity({ agentId: "codebuddy", channel: "permission",
        rawSessionId, profileId, hookSource: "codebuddy-hook", codebuddyClient: session.codebuddyClient,
        transcriptPath: session.transcriptPath, session });
      const reminder = preparePermissionReminder(wire.toolName, wire.toolInput);
      const permissionReview = interaction.intent === "tool-approval" && isPermissionReviewEnabled(ctx)
        ? await settlePermissionReview(ctx, res, { agentId: "codebuddy", sessionId, interaction,
          sessionAutomationIdentity, toolName: wire.toolName, toolInput: wire.toolInput, cwd: session.cwd,
          permissionReminder: reminder.permissionReminder,
          authorizationChanged: () => matchesNativeSession(ctx, data, wire) ? null : "native-identity-changed",
          onCancelled: fallback }) : null;
      if (permissionReview === REVIEW_CANCELLED || res.destroyed || res.writableEnded) return;
      if (!matchesNativeSession(ctx, data, wire) || duplicate()) { fallback(); return; }
      const entry = { res, abortHandler: null, sessionId, rawSessionId, profileId, agentId: "codebuddy",
        sourcePid: session.sourcePid, agentPid: session.agentPid, codebuddyClient: session.codebuddyClient,
        cwd: session.cwd, toolName: wire.toolName, toolUseId: wire.toolUseId,
        nativeTurnId: wire.turnId, nativeWire: wire, nativeProtocol: PROTOCOL,
        nativeTranscriptPath: data.transcript_path,
        nativeApprovalLabel: wire.approvalLabel,
        sessionAutomationIdentity, permissionReview, ...reminder,
        toolInputFingerprint: buildToolInputFingerprint(wire.toolInput),
        isCodebuddyNative: true, isElicitation: !!elicitation, suggestions: [],
        toolInput: elicitation ? elicitation.displayInput : wire.toolInput,
        elicitationWireInput: elicitation?.wireInput, elicitationDetailInput: elicitation?.detailDisplayInput,
        ...detail, createdAt: Date.now(), bubble: null,
        interaction };
      createdEntry = entry;
      entry.submitNativeDecision = (behavior, feedback) => {
        if (!ctx.pendingPermissions.includes(entry) || entry.questionAwaitingDelivery
          || entry.questionDeliveryUnconfirmed || res.writableEnded || res.destroyed) return;
        const currentSession = ctx.sessions.get(sessionId);
        if (entry._sessionTrustLifecycleCancelled === true || !matchesNativeSession(ctx, data, wire)
          || currentSession.agentPid !== entry.agentPid) {
          ctx.resolvePermissionEntry(entry, "no-decision", "Native identity changed"); return;
        }
        const decision = validateNativeDecision(wire, { behavior,
          ...(entry.resolvedUpdatedInput?.answers ? { answers: entry.resolvedUpdatedInput.answers } : {}),
          ...(feedback ? { message: feedback } : {}) });
        if (!decision) { ctx.resolvePermissionEntry(entry, "no-decision", "Invalid native decision"); return; }
        entry.nativeDecision = decision;
        entry.questionSubmissionToken = randomBytes(32).toString("hex");
        entry.questionAwaitingDelivery = true;
        clearTimeout(entry.autoCloseTimer); entry.autoCloseTimer = null;
        entry.nativeReceiptTimer = setTimeout(() => {
          entry.nativeReceiptTimer = null; markUnconfirmed(entry, ctx);
        }, 12000);
        entry.nativeReceiptTimer.unref?.();
        res.writeHead(200, { "Content-Type": "application/json", [CLAWD_SERVER_HEADER]: CLAWD_SERVER_ID });
        res.end(JSON.stringify({ decision, confirmation_token: entry.questionSubmissionToken }));
        ctx.syncPermissionBubbleContent?.(entry);
      };
      entry.abortHandler = () => {
        if (!res.writableEnded) ctx.resolvePermissionEntry(entry, "no-decision", "Native owner disconnected");
      };
      res.on("close", entry.abortHandler);
      ctx.addPendingPermission(entry, "codebuddy-native-added");
      ctx.updateSession(sessionId, "notification", "PermissionRequest", { agentId: "codebuddy", rawSessionId, profileId });
      try { ctx.showPermissionBubble(entry); }
      catch { ctx.resolvePermissionEntry(entry, "no-decision", "Native interaction bubble unavailable"); }
    } catch {
      if (createdEntry && ctx.pendingPermissions.includes(createdEntry)) {
        ctx.resolvePermissionEntry(createdEntry, "no-decision", "Native interaction unavailable");
      }
      fallback();
    }
  });
  req.on("error", fallback);
}

module.exports = { handleCodebuddyInteractionPost, matchesNativeSession };
