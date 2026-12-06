"use strict";

const { readStdinJson } = require("./shared-process");
const { bridgeNativeInteraction } = require("./codebuddy-native-interactions");

// CodeBuddy awaits Notification hooks while it settles a rejected tool. Keep
// the native decision waiter in a separately bounded process, so the state hook
// can exit and the host can persist the result before feedback is delivered.
const deadline = setTimeout(() => process.exit(0), 595000);
readStdinJson().then(async data => {
  try { await bridgeNativeInteraction(data.payload, data.metadata); } catch {}
}).catch(() => {}).finally(() => { clearTimeout(deadline); process.exit(0); });
