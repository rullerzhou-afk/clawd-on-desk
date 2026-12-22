"use strict";

// Real Linux CLI fallback/lifecycle fixture. This is intentionally separate from
// normal application startup and never installs hooks in the user's profile.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const net = require("node:net");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { app, ipcMain } = require("electron");
const { createPermissionIngressHarness, postPermission, waitUntil } = require("../../test/helpers/permission-ingress-harness");
const { registerPermissionIpc } = require("../../src/permission");
const initState = require("../../src/state");
const themeLoader = require("../../src/theme-loader");
const { createTranslator } = require("../../src/i18n");
const { sourceEvidence } = require("./codebuddy-native-linux");
const { readNativeInteraction } = require("../../hooks/codebuddy-native-interactions");
const { ROUTE } = require("../../hooks/codebuddy-native-wire");
const root = path.resolve(__dirname, "../..");
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i < 0 ? fallback : process.argv[i + 1]; };
const caseName = arg("--case", "dnd");
const out = path.resolve(arg("--out", path.join(os.homedir(), "Downloads", "clawd-codebuddy-linux-gate-" + crypto.randomUUID())));
const allowedCases = ["dnd", "disabled", "bubbles-disabled", "agent-permissions-disabled", "handoff",
  "cancel", "session-end", "process-exit", "disable-after-selection", "remote-allow", "remote-deny",
  "remote-native", "unknown-version"];
if (!allowedCases.includes(caseName)) throw new Error("Unknown Linux gate case");
if (process.platform !== "linux" || !process.versions.electron) throw new Error("Run with Linux Electron on an existing display");
if (fs.existsSync(out)) throw new Error("Use a fresh output directory");
fs.mkdirSync(out, { recursive: true });
app.setPath("userData", path.join(out, "electron-profile"));
app.on("window-all-closed", () => {});

async function main() {
  const cli = arg("--codebuddy-bin", ""), node = arg("--node-bin", "");
  if (!cli || !node) throw new Error("Supply private CLI and normal Node binary paths");
  const sid = crypto.randomUUID(), remote = caseName.startsWith("remote-");
  const ordinary = caseName === "remote-allow" || caseName === "remote-deny";
  const config = path.join(out, "config"), workspace = path.join(out, "workspace");
  fs.mkdirSync(config); fs.mkdirSync(workspace);
  const report = { case: caseName, carrier: "CLI", renderer: true, sessionId: sid,
    evidence: { ...sourceEvidence(arg("--source-commit", "")), display: process.env.DISPLAY, electron: process.versions.electron },
    modelCalls: 0, modelObservedAnswer: false, modelToolResults: [], states: [], decisions: [],
    gates: [], screenshots: [], focusCalls: [], completed: false };
  let ingress, child, model, registration, state, nativePayload, carrierPid, forwarder;
  const forwardedSockets = new Set();
  let enabled = caseName !== "disabled", terminal = "", trusted = false, hookCount = 0;
  const stateCtx = { lang: "en", pendingPermissions: [], processKill: process.kill.bind(process),
    sendToRenderer() {}, playSound() {}, sendToHitWin() {}, syncHitWin() {}, buildContextMenu() {}, buildTrayMenu() {} };
  themeLoader.init(path.join(root, "src")); stateCtx.theme = themeLoader.loadTheme("clawd");
  stateCtx.t = createTranslator(() => "en"); state = initState(stateCtx);
  const rows = () => [...state.sessions.values()].filter(s => s.rawSessionId === sid);
  const cards = () => ingress.permission.pendingPermissions.filter(e => e.rawSessionId === sid);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const capture = async (entry, filename) => {
    await waitUntil(() => entry.bubbleReady && entry.bubble && !entry.bubble.isDestroyed() && entry.bubble.isVisible(), "visible private bubble");
    await sleep(120);
    fs.writeFileSync(path.join(out, filename), (await entry.bubble.webContents.capturePage()).toPNG());
    report.screenshots.push(filename);
  };
  const click = async (entry, source) => entry.bubble.webContents.executeJavaScript("(() => {" + source + "})()", true);
  const records = filename => { const p = path.join(out, filename); return fs.existsSync(p)
    ? fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : []; };
  const getHook = () => {
    const hooks = records("hooks.jsonl");
    hookCount = hooks.length;
    return hooks.find(h => h.payload.session_id === sid && (readNativeInteraction(h.payload)
      || (caseName === "unknown-version" && h.payload.hook_event_name === "Notification"
        && terminal.includes("Keep this native question?")))) || null;
  };
  const ownedCarrier = () => {
    if (!carrierPid) return false;
    try {
      const cmd = fs.readFileSync("/proc/" + carrierPid + "/cmdline", "utf8");
      return cmd.includes(sid) && cmd.includes(cli);
    } catch { return false; }
  };
  const stopCarrier = async abrupt => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    if (abrupt) {
      if (!ownedCarrier()) throw new Error("Cannot prove ownership of CLI PID");
      process.kill(carrierPid, "SIGKILL");
    } else {
      // A native question consumes slash text as answer input. Two independent
      // Ctrl-C events use the CLI's actual exit gesture without answering it.
      child.stdin.write("\x03"); await sleep(180); child.stdin.write("\x03");
    }
    const deadline = Date.now() + 10000;
    while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) await sleep(50);
    if (child.exitCode === null && child.signalCode === null) {
      report.neededForcedCleanup = true;
      if (!ownedCarrier()) throw new Error("Carrier did not exit and ownership is unavailable");
      process.kill(carrierPid, "SIGTERM"); await sleep(1000);
    }
  };
  try {
    const nonce = crypto.randomBytes(16).toString("hex");
    const remoteProfile = { profileId: "linux-qa-" + sid, displayHost: "linux-isolated-qa", runtimeKey: "linux-qa" };
    ingress = await createPermissionIngressHarness({ render: true,
      ...(remote ? { remoteProfile, routingNonces: [nonce] } : {}),
      ctxOverrides: { sessions: state.sessions, theme: stateCtx.theme, STATE_SVGS: state.STATE_SVGS,
        win: { isDestroyed: () => false }, doNotDisturb: caseName === "dnd",
        isAgentEnabled: () => enabled, isAgentPermissionsEnabled: () => caseName !== "agent-permissions-disabled",
        getBubblePolicy: () => ({ enabled: caseName !== "bubbles-disabled", autoCloseMs: 0 }),
        focusTerminalForSession(id) { report.focusCalls.push(id); },
        updateSession(id, next, event, metadata) {
          if (metadata.agentId === "codebuddy") report.states.push({ event, state: next, client: metadata.codebuddyClient,
            model: metadata.model, agentPid: metadata.agentPid, profileId: metadata.profileId, host: metadata.host });
          return state.updateSession(id, next, event, metadata);
        } } });
    registration = registerPermissionIpc({ ipcMain, permission: ingress.permission });
    stateCtx.pendingPermissions = ingress.permission.pendingPermissions;
    stateCtx.resolvePermissionEntry = ingress.permission.resolvePermissionEntry;
    let remoteTargetPort = ingress.remotePort;
    if (remote) {
      // A deployed hook's secure identity accepts the managed 23333..23337
      // tunnel port range. Reproduce that forwarding hop using a free port,
      // never displacing the existing Clawd owner on 23333.
      for (const port of [23337, 23336, 23335, 23334]) {
        const candidate = net.createServer(socket => {
          const upstream = net.connect({ host: "127.0.0.1", port: ingress.remotePort });
          forwardedSockets.add(socket); forwardedSockets.add(upstream);
          socket.on("close", () => { forwardedSockets.delete(socket); upstream.destroy(); });
          upstream.on("close", () => { forwardedSockets.delete(upstream); socket.destroy(); });
          socket.on("error", () => upstream.destroy()); upstream.on("error", () => socket.destroy());
          socket.pipe(upstream); upstream.pipe(socket);
        });
        const bound = await new Promise(resolve => {
          candidate.once("error", () => resolve(false));
          candidate.listen(port, "127.0.0.1", () => resolve(true));
        });
        if (bound) { forwarder = candidate; remoteTargetPort = port; break; }
      }
      if (!forwarder) throw new Error("No free managed tunnel port; existing listeners were preserved");
      report.privateForwardPort = remoteTargetPort;
    }
    const preload = path.join(out, "hook-preload.cjs");
    const lines = [
      'const fs=require("node:fs"),trace=(f,v)=>fs.appendFileSync(' + JSON.stringify(out) + '+"/"+f,JSON.stringify(v)+"\\n");',
      'const cfg=require(' + JSON.stringify(path.join(root, "hooks/server-config")) + ');',
      'const post=cfg.postStateToRunningServer,discover=cfg.discoverClawdPort;',
      'cfg.postStateToRunningServer=(body,opts,cb)=>{let p;try{p=typeof body==="string"?JSON.parse(body):body}catch{}return post(body,{...opts,runtimePort:' + ingress.port + ',preferredPort:' + ingress.port + '},(ok,info,...rest)=>{trace("state-posts.jsonl",{event:p?.event,sid:p?.session_id,client:p?.codebuddy_client,agentPid:p?.agent_pid,ok,info});cb(ok,info,...rest)});};',
      'cfg.discoverClawdPort=(opts,cb)=>discover({...opts,runtimePort:' + ingress.port + ',preferredPort:' + ingress.port + '},cb);',
      'const native=require(' + JSON.stringify(path.join(root, "hooks/codebuddy-native-interactions")) + ');',
      'let input="";process.stdin.on("data",b=>input+=b);process.stdin.on("end",()=>{try{const p=JSON.parse(input);trace("hooks.jsonl",{payload:{session_id:p.session_id,generation_id:p.generation_id,transcript_path:p.transcript_path,version:p.version,client:p.client,hook_event_name:p.hook_event_name}})}catch{}});',
      'const start=native.startNativeInteractionWorker;native.startNativeInteractionWorker=async(p,m,...rest)=>{const r=await start(p,m,...rest);trace("worker-start.jsonl",{sid:p.session_id,version:p.version,result:r});return r;};',
      'const bridge=native.bridgeNativeInteraction;native.bridgeNativeInteraction=async(p,m)=>{trace("worker-pids.jsonl",{sid:p.session_id,pid:process.pid});const r=await bridge(p,m,{requestFn:async(origin,pathname,opts)=>{if(' + JSON.stringify(caseName) + '==="disable-after-selection"&&opts?.body?.interaction_check)await new Promise(r=>setTimeout(r,350));const r=await native.request(origin,pathname,opts);trace("native-http.jsonl",{pathname,status:r.status,check:opts?.body?.interaction_check===true,result:opts?.body?.interaction_result});return r;}});trace("bridge-results.jsonl",{sid:p.session_id,result:r});return r;};',
    ];
    fs.writeFileSync(preload, lines.join("\n"));
    const settingsFile = path.join(out, "settings.json"); fs.writeFileSync(settingsFile, "{}");
    require("../../hooks/codebuddy-install").registerCodeBuddyHooks({ settingsPath: settingsFile, nodeBin: node,
      port: ingress.port, permissionTarget: remote ? { mode: "custom",
        url: "http://127.0.0.1:" + remoteTargetPort + "/permission/" + nonce } : { mode: "local" }, silent: true });
    const settings = JSON.parse(fs.readFileSync(settingsFile));
    for (const groups of Object.values(settings.hooks)) for (const group of groups) for (const hook of group.hooks || [])
      if (hook.type === "command") hook.command = '"' + node + '" -r "' + preload + '" "' + path.join(root, "hooks/codebuddy-hook.js") + '"';
    fs.writeFileSync(settingsFile, JSON.stringify(settings));
    const env = { ...process.env, DISABLE_AUTOUPDATER: "1", CODEBUDDY_CONFIG_DIR: config, CODEBUDDY_REMOTE_CONFIG_DISABLED: "1",
      CODEBUDDY_SKIP_BUILTIN_MARKETPLACE: "1", CODEBUDDY_DISABLE_REMOTE_CONTROL: "1", CODEBUDDY_DISABLE_ENTERPRISE_POLICY: "1",
      CODEBUDDY_DISABLE_AUTO_MEMORY: "1", CODEBUDDY_MEMORY_EXTRACTION_DISABLED: "1", CODEBUDDY_CODE_DISABLE_SESSION_SUMMARY: "1" };
    for (const k of ["CLAUDECODE", "ELECTRON_RUN_AS_NODE", "CODEBUDDY_API_KEY", "CODEBUDDY_AUTH_TOKEN",
      "WORKBUDDY_CONFIG_DIR", "CLAWD_REMOTE", "CLAWD_SSH_REMOTE", "CLAWD_REMOTE_IDENTITY_PATH", "WSL_DISTRO_NAME"]) delete env[k];
    if (remote) {
      const identity = path.join(out, "remote-identity.json");
      fs.writeFileSync(identity, JSON.stringify({ version: 2, layoutVersion: 1, runtimeKey: "linux-qa",
        profileId: remoteProfile.profileId, installId: crypto.randomBytes(32).toString("hex"), remotePort: remoteTargetPort,
        routingNonce: nonce, deployedAt: Date.now() }), { mode: 0o600 });
      env.CLAWD_REMOTE = "1"; env.CLAWD_SSH_REMOTE = "1"; env.CLAWD_REMOTE_IDENTITY_PATH = identity;
    }
    let issued = false;
    model = http.createServer((req, res) => {
      let raw = ""; req.on("data", b => raw += b); req.on("end", () => {
        const payload = JSON.parse(raw); report.modelCalls++;
        const results = payload.messages?.filter(m => m.role === "tool") || [];
        for (const result of results) if (!report.modelToolResults.some(r => r.tool_call_id === result.tool_call_id))
          report.modelToolResults.push({ tool_call_id: result.tool_call_id, content: result.content });
        report.modelObservedAnswer ||= results.some(m => JSON.stringify(m.content).includes("linux-gate-answer"));
        const tools = payload.tools?.some(t => ["AskUserQuestion", "Bash"].includes(t.function?.name));
        const tool = tools && !issued && !results.length; if (tool) issued = true;
        const message = tool ? { role: "assistant", content: null, tool_calls: [{ id: "linux_gate_call", type: "function",
          function: { name: ordinary ? "Bash" : "AskUserQuestion", arguments: JSON.stringify(ordinary
            ? { command: "printf clawd-linux-remote" } : { questions: [{ question: "Keep this native question?",
              header: "Linux gate", options: [{ label: "linux-gate-answer", description: "Explicit test choice" },
                { label: "Native", description: "Retain the native prompt" }], multiSelect: false }] }) } }] }
          : { role: "assistant", content: "Linux gate fixture complete." };
        const base = { id: "chatcmpl-linux-gate", created: 1, model: "fixture-model",
          usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 } };
        if (!payload.stream) { res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: tool ? "tool_calls" : "stop" }] })); return; }
        res.setHeader("Content-Type", "text/event-stream");
        const send = (delta, finish = null) => res.write("data: " + JSON.stringify({ ...base, object: "chat.completion.chunk",
          choices: [{ index: 0, delta, finish_reason: finish }] }) + "\n\n");
        send({ role: "assistant" }); send(tool ? { tool_calls: message.tool_calls.map(c => ({ ...c, index: 0 })) } : { content: message.content });
        send({}, tool ? "tool_calls" : "stop"); res.end("data: [DONE]\n\n");
      });
    });
    model.listen(0, "127.0.0.1"); await once(model, "listening");
    fs.writeFileSync(path.join(config, "models.json"), JSON.stringify({ models: [{ id: "fixture-model", name: "Fixture",
      vendor: "custom", url: "http://127.0.0.1:" + model.address().port + "/v1", apiKey: "local-fixture-only",
      api: "openai", supportsToolCall: true, maxInputTokens: 128000, maxOutputTokens: 4000 }] }));
    const pty = path.join(out, "pty-runner.py");
    fs.writeFileSync(pty, 'import os,sys,pty,subprocess,select,json,fcntl,termios,struct,signal\nargs=json.loads(sys.argv[1]);master,slave=pty.openpty();fcntl.ioctl(slave,termios.TIOCSWINSZ,struct.pack("HHHH",40,120,0,0))\np=subprocess.Popen(args,stdin=slave,stdout=slave,stderr=slave);os.close(slave)\nopen(sys.argv[2],"w").write(str(p.pid))\nsignal.signal(signal.SIGTERM,lambda *_:p.terminate())\nwhile p.poll() is None:\n r,_,_=select.select([master,sys.stdin],[],[],0.2)\n if master in r:\n  try:data=os.read(master,65536)\n  except OSError:break\n  if data:sys.stdout.buffer.write(data);sys.stdout.buffer.flush()\n if sys.stdin in r:\n  data=os.read(sys.stdin.fileno(),4096)\n  if data:os.write(master,data)\nsys.exit(p.wait())\n');
    const argv = [cli, "--setting-sources", "", "--settings", settingsFile, "--strict-mcp-config",
      "--mcp-config", '{"mcpServers":{}}', "--session-id", sid, "--tools", "AskUserQuestion,Bash",
      "--model", "custom-local:fixture-model", "Run this isolated Linux gate fixture."];
    child = spawn("python3", [pty, JSON.stringify(argv), path.join(out, "carrier-pid")],
      { cwd: workspace, env, stdio: ["pipe", "pipe", "pipe"] });
    const collect = chunk => { terminal += chunk.toString(); fs.appendFileSync(path.join(out, "terminal.log"), chunk);
      if (!trusted && terminal.includes("Trust folder only")) { trusted = true; child.stdin.write("\r"); } };
    child.stdout.on("data", collect); child.stderr.on("data", collect);
    await waitUntil(() => fs.existsSync(path.join(out, "carrier-pid")), "private carrier PID");
    carrierPid = Number(fs.readFileSync(path.join(out, "carrier-pid"), "utf8"));
    await waitUntil(() => ordinary ? cards().length === 1 : !!getHook(), "real CLI request", 30000);
    if (!ordinary) {
      nativePayload = getHook().payload; report.hookRuntimeVersion = nativePayload.version;
      await sleep(1000);
    }
    if (ordinary) {
      const entry = cards()[0]; await capture(entry, "ordinary-remote.png");
      report.remoteIdentity = { host: entry.host, profileId: entry.profileId, canTrust: entry.sessionAutomationIdentity?.eligible === true };
      const behavior = caseName === "remote-allow" ? "allow" : "deny";
      const value = await click(entry, 'const btn=document.getElementById(' + JSON.stringify(behavior === "allow" ? "btnAllow" : "btnDeny") + ');if(!btn||btn.disabled)throw new Error("missing ordinary control");const label=btn.textContent;btn.click();return {label};');
      report.decisions.push({ behavior, via: "renderer", ...value });
      await waitUntil(() => report.modelToolResults.length > 0, "real ordinary tool result in model", 10000);
      const text = JSON.stringify(report.modelToolResults);
      report.ordinaryResultMatches = behavior === "allow" ? text.includes("clawd-linux-remote") : !text.includes("clawd-linux-remote");
    } else if (["handoff", "cancel", "session-end", "process-exit", "disable-after-selection"].includes(caseName)) {
      await waitUntil(() => cards().length === 1, "native card before lifecycle action");
      const entry = cards()[0]; await capture(entry, "native-before.png");
      if (caseName === "handoff") {
        await click(entry, 'if(!document.getElementById("card").classList.contains("expanded"))document.getElementById("btnExpand").click();return true;');
        report.decisions.push(await click(entry, 'const btn=[...document.querySelectorAll("#footerSecondary button")].find(b=>b.textContent==="Go to CodeBuddy");if(!btn)throw new Error("missing handoff");btn.click();return {action:"handoff"};'));
      } else if (caseName === "cancel") {
        // AskUserQuestion's Back button changes the questionnaire page. Close
        // this owned native window to exercise the production close cleanup.
        entry.bubble.close(); report.decisions.push({ action: "close-owned-window", via: "BrowserWindow.close" });
      } else if (caseName === "disable-after-selection") {
        const selected = new Promise(resolve => {
          // Interpose only the receipt/check transport, immediately before the
          // real worker's authorization call. No native result is fabricated.
          const timer = setInterval(() => { if (entry.questionAwaitingDelivery) { clearInterval(timer); resolve(); } }, 5);
          timer.unref();
        });
        await click(entry, 'document.getElementById("btnExpand").click();return true;');
        await click(entry, 'document.querySelector("input[name=elicitation-0]").click();document.getElementById("btnAllow").click();return true;');
        await selected; enabled = false; ingress.permission.dismissPermissionsForDnd();
        report.decisions.push({ action: "disable-after-selection", via: "production dismiss effect" });
      }
      if (["handoff", "cancel", "disable-after-selection"].includes(caseName)) {
        await waitUntil(() => cards().length === 0, "card retires without a native answer");
        await sleep(300); report.nativeStillPending = !!readNativeInteraction(nativePayload);
      }
    } else {
      report.nativeStillPending = !!readNativeInteraction(nativePayload);
      if (caseName === "unknown-version") {
        // Old native transcripts differ from the reviewed contract. Use the
        // real TUI and actual worker gate result, without forcing a new schema.
        report.nativeTuiVisible = terminal.includes("Keep this native question?") && terminal.includes("Esc to cancel");
        report.nativeStillPending = report.nativeTuiVisible;
      }
      report.cardsBeforeCancel = cards().length;
    }
    report.cardsBeforeCarrierExit = cards().length;
    report.modelResultsBeforeCancel = report.modelToolResults.length;
    report.answeredBeforeCancel = report.modelObservedAnswer;
    report.nativeHttpBeforeCancel = records("native-http.jsonl");
    if (remote && !ordinary) {
      const rejected = await postPermission(ingress.remotePort, { agent_id: "codebuddy",
        hook_source: "codebuddy-native", interaction_protocol: "clawd.codebuddy.interaction.v1" },
      { "x-clawd-routing-nonce": nonce }, ROUTE).response;
      report.remoteNativeRouteStatus = rejected.status;
    }
    await stopCarrier(caseName === "process-exit"); await sleep(700); state.cleanStaleSessions();
    report.exit = [child.exitCode, child.signalCode];
    report.remainingCards = cards().length; report.grantsAfterExit = 0;
    report.sessionEnded = rows().length === 0;
    report.nativeProcessExited = !ownedCarrier();
    report.sessionTrustEligibleAfterExit = rows().some(s => s.sessionAutomationIdentity?.eligible === true);
    report.workerStarts = records("worker-start.jsonl");
    report.nativeHttp = records("native-http.jsonl");
    report.bridgeResults = records("bridge-results.jsonl"); report.hookCount = hookCount;
    report.statePostResults = records("state-posts.jsonl"); report.ingressRequests = ingress.requests;
    report.remoteSourcesPreserved = !remote || report.states.some(s => s.profileId === remoteProfile.profileId
      && s.host === remoteProfile.displayHost && !s.agentPid && s.client === "CLI");
    report.cleanExit = report.nativeProcessExited && report.remainingCards === 0 && !report.sessionTrustEligibleAfterExit && !report.neededForcedCleanup;
    const fallback = ordinary ? report.ordinaryResultMatches === true
      : !report.answeredBeforeCancel && report.modelResultsBeforeCancel === 0
        && (!["session-end", "process-exit"].includes(caseName) ? report.nativeStillPending === true : true);
    const initialGate = ["dnd", "disabled", "bubbles-disabled", "agent-permissions-disabled", "remote-native", "unknown-version"].includes(caseName)
      ? report.cardsBeforeCancel === 0 : true;
    report.completed = report.cleanExit && fallback && initialGate && report.remoteSourcesPreserved
      && (caseName !== "handoff" || report.focusCalls.length === 1)
      && (caseName !== "session-end" || report.states.some(s => s.event === "SessionEnd"))
      && (caseName !== "remote-native" || report.remoteNativeRouteStatus === 404)
      && (caseName !== "unknown-version" || (report.workerStarts.some(s => s.version === report.hookRuntimeVersion && s.result === false)
        && report.nativeTuiVisible && report.nativeHttp.length === 0));
  } catch (error) { report.failure = error.stack; }
  finally {
    try { await stopCarrier(false); } catch (error) { report.cleanupFailure = error.message; }
    registration?.dispose();
    for (const socket of forwardedSockets) socket.destroy();
    forwarder?.close();
    if (ingress) await ingress.close(); state?.cleanup();
    if (model) { model.closeAllConnections(); model.close(); }
    for (const worker of records("worker-pids.jsonl")) {
      if (worker.sid !== sid) continue;
      try {
        const cmd = fs.readFileSync("/proc/" + worker.pid + "/cmdline", "utf8");
        if (cmd.includes(path.join(out, "hook-preload.cjs"))) { process.kill(worker.pid, "SIGTERM"); report.workerForcedCleanup = true; }
      } catch {}
    }
    fs.writeFileSync(path.join(out, "report.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ case: caseName, completed: report.completed, failure: report.failure,
      modelCalls: report.modelCalls, cards: report.remainingCards, cleanExit: report.cleanExit }));
  }
  if (!report.completed) process.exitCode = 1;
}

app.whenReady().then(main).then(() => app.exit(process.exitCode || 0), error => {
  console.error(error.stack); app.exit(1);
});
