#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const { WebSocket } = require("ws");
const { ExternalSessionClient } = require("../../src/network/external-session-client");

async function main(argv) {
  let url = "ws://127.0.0.1:23339/api/v1/ws";
  let token = process.env.CLAWD_EXTERNAL_API_TOKEN;
  const args = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--url") url = argv[++index];
    else if (argv[index] === "--token-file") {
      const text = fs.readFileSync(argv[++index], "utf8").trim();
      try { token = text.startsWith("{") ? JSON.parse(text).token : text; }
      catch { throw new Error("Token file must contain a token or a valid token JSON record"); }
    } else args.push(argv[index]);
  }
  const [mode = "watch", target, decision] = args;
  if (!["watch", "focus", "decide"].includes(mode) || (mode !== "watch" && !target)
    || (mode === "decide" && !["allow", "deny"].includes(decision))) {
    throw new Error("Usage: external-session-client.js [--url URL] [--token-file FILE] watch | focus SESSION_ID | decide REQUEST_ID allow|deny");
  }
  let didCommand = false;
  const client = new ExternalSessionClient({ url, token, WebSocket, reconnect: mode === "watch",
    onStatus(status) {
      if (status === "access_changed") { console.error("Access changed: use the current External API token."); process.exitCode = 1; }
    },
    onState(state) {
      if (!state) return;
      if (mode === "watch") { console.log(JSON.stringify(state)); return; }
      if (didCommand) return;
      didCommand = true;
      client.command(mode === "focus" ? "session.focus" : "permission.decide",
        mode === "focus" ? { sessionId: target } : { requestId: target, decision }
      ).then(result => {
        console.log(JSON.stringify(result));
        if (!["dispatched", "applied"].includes(result.status)) process.exitCode = 1;
      }).catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => client.close());
    },
  });
  process.once("SIGINT", () => client.close());
  client.connect();
}

if (require.main === module) main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { main };
