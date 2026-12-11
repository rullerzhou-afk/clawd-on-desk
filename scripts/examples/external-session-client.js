#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const { WebSocket } = require("ws");
const { ExternalSessionClient } = require("../../src/network/external-session-client");

async function main(argv) {
  let url = "ws://127.0.0.1:23339/api/v1/ws";
  let token = process.env.CLAWD_EXTERNAL_API_TOKEN;
  let answersFile, feedbackFile, confirmTrust = false;
  const args = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--url") url = argv[++index];
    else if (argv[index] === "--answers-file") answersFile = argv[++index];
    else if (argv[index] === "--feedback-file") feedbackFile = argv[++index];
    else if (argv[index] === "--confirm-session-trust") confirmTrust = true;
    else if (argv[index] === "--token-file") {
      const text = fs.readFileSync(argv[++index], "utf8").trim();
      try { token = text.startsWith("{") ? JSON.parse(text).token : text; }
      catch { throw new Error("Token file must contain a token or a valid token JSON record"); }
    } else args.push(argv[index]);
  }
  const [mode = "watch", target, decision] = args;
  const watching = mode === "watch" || mode === "watch-pet";
  if (!["watch", "watch-pet", "focus", "decide", "answer", "review-plan", "trust-session", "revoke-trust"].includes(mode) || (!watching && !target)
    || (mode === "decide" && !["allow", "deny"].includes(decision))
    || (mode === "answer" && !answersFile) || (mode === "review-plan" && !["accept", "feedback"].includes(decision))
    || (mode === "review-plan" && decision === "feedback" && !feedbackFile)) {
    throw new Error("Usage: external-session-client.js [--url URL] [--token-file FILE] watch | watch-pet | focus SESSION_ID | decide REQUEST_ID allow|deny | answer REQUEST_ID --answers-file FILE | review-plan REQUEST_ID accept|feedback [--feedback-file FILE] | trust-session REQUEST_ID [--confirm-session-trust] | revoke-trust GRANT_ID");
  }
  let answers;
  if (answersFile) { try { answers = JSON.parse(fs.readFileSync(answersFile, "utf8")); } catch { throw new Error("Answers file must contain valid indexed-answer JSON"); } }
  const planFeedback = feedbackFile ? fs.readFileSync(feedbackFile, "utf8") : null;
  async function act() {
    if (mode === "focus") return client.command("session.focus", { sessionId: target });
    if (mode === "decide") return client.command("permission.decide", { requestId: target, decision });
    if (mode === "answer") return client.command("permission.answer", { requestId: target, answers });
    if (mode === "review-plan") return client.command("permission.reviewPlan", { requestId: target, decision,
      ...(decision === "feedback" ? { feedback: planFeedback } : {}) });
    if (mode === "revoke-trust") return client.command("permission.revokeSessionTrust", { grantId: target });
    const result = await client.command("permission.beginSessionTrust", { requestId: target });
    if (result.status !== "confirmation_required" || !confirmTrust) return result;
    console.error(result.confirmation.title + "\n" + result.confirmation.detail);
    return client.command("permission.confirmSessionTrust", { requestId: target, confirmationId: result.confirmation.id });
  }
  let didCommand = false;
  let reportedConnectionFailure = false;
  const client = new ExternalSessionClient({ url, token, WebSocket, reconnect: watching,
    onPet(message) { if (mode === "watch-pet" && message) console.log(JSON.stringify(message)); },
    onStatus(status) {
      if (status === "access_changed") { console.error("Access changed: use the current External API token."); process.exitCode = 1; return; }
      if (!watching && !didCommand && !reportedConnectionFailure && ["connection_error", "disconnected"].includes(status)) {
        reportedConnectionFailure = true;
        console.error("External API connection ended before a snapshot; no command was sent.");
        process.exitCode = 1;
      }
    },
    onState(state) {
      if (!state) { if (watching) didCommand = false; return; }
      if (mode === "watch") { console.log(JSON.stringify(state)); return; }
      if (didCommand) return;
      didCommand = true;
      if (mode === "watch-pet") {
        client.command("pet.subscribe", {}).then(result => {
          if (result.status !== "subscribed") { console.error("Pet sharing is disabled or this client lacks Show pet permission."); process.exitCode = 1; client.close(); }
        }).catch(error => { console.error(error.message); client.close(); });
        return;
      }
      act().then(result => {
        console.log(JSON.stringify(result));
        if (!["dispatched", "applied", "submitted", "already_active", "confirmation_required"].includes(result.status)) process.exitCode = 1;
      }).catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => client.close());
    },
  });
  process.once("SIGINT", () => client.close());
  client.connect();
}

if (require.main === module) main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { main };
