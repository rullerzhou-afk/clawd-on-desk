"use strict";

const { readStdinJson } = require("./shared-process");
const { bridgeNativeInteraction } = require("./codebuddy-native-interactions");
const workerClaims = require("./codebuddy-native-worker-claims");
let nativeClaim;
process.on("exit", () => { if (nativeClaim) workerClaims.releaseWorker(nativeClaim); });

// CodeBuddy awaits Notification hooks while it settles a rejected tool. Keep
// the native decision waiter in a separately bounded process, so the state hook
// can exit and the host can persist the result before feedback is delivered.
const deadline = setTimeout(() => process.exit(0), 595000);
readStdinJson().then(async data => {
  nativeClaim = data.nativeClaim;
  if (data.payload?.client === "CodeBuddyIDE" && (!nativeClaim || !workerClaims.activate(nativeClaim))) return;
  let guardTicks = 0;
  const guard = nativeClaim ? setInterval(() => {
    guardTicks += 1;
    if (workerClaims.runtimeGone(nativeClaim, { checkBirths: guardTicks % 12 === 0 })) process.exit(0);
  }, 5000) : null;
  try { await bridgeNativeInteraction(data.payload, data.metadata); } catch {}
  finally { if (guard) clearInterval(guard); }
}).catch(() => {}).finally(() => { clearTimeout(deadline); process.exit(0); });
