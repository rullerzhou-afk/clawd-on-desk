"use strict";

// Run an installed CodeBuddy CLI or IDE against a deterministic loopback model and
// Clawd's real state/HTTP/decision owners, in a private temporary workspace.
// No user hooks, preferences, runtime discovery file or paid model is used.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const crypto = require("node:crypto");
const { spawn, execFileSync } = require("node:child_process");
const { once } = require("node:events");
const Module = require("node:module");
const root = path.resolve(__dirname, "../..");
const render = !!process.versions.electron;
const originalLoad = Module._load;
if (!render) Module._load = function(name) {
  if (name === "electron") return { BrowserWindow: { fromWebContents: sender => sender.__window },
    globalShortcut: { register: () => true, unregister() {}, isRegistered: () => false } };
  return originalLoad.apply(this, arguments);
};
const { createPermissionIngressHarness } = require("../../test/helpers/permission-ingress-harness");
const { registerPermissionIpc } = require("../../src/permission");
Module._load = originalLoad;
const initState = require("../../src/state");
const themeLoader = require("../../src/theme-loader");
const { createTranslator } = require("../../src/i18n");
const { createSessionAutomationStore } = require("../../src/session-automation-store");
const { createSessionAutomationCoordinator } = require("../../src/session-automation-coordinator");
const { connectIdeBridge } = require("../../hooks/codebuddy-ide-native");
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : fallback; };

async function main() {
  const scenario = arg("--scenario", "question");
  const ideBin = arg("--ide-bin", "");
  const receiptMode = arg("--receipt-mode", "accepted");
  const hookNode = render ? arg("--node-bin", execFileSync("/usr/bin/which", ["node"], { encoding: "utf8" }).trim()) : process.execPath;
  if (!["question", "plan-allow", "plan-feedback", "trust"].includes(scenario)) throw new Error("Unknown scenario");
  if (!["accepted", "unknown"].includes(receiptMode)) throw new Error("Unknown receipt mode");
  const output = arg("--out", fs.mkdtempSync(path.join(os.tmpdir(), "clawd-codebuddy-smoke-")));
  const config = path.join(output, "config"), workspace = path.join(output, "workspace");
  const runtimePath = path.join(output, "home", ".clawd", "runtime.json");
  const runtimeConfig = require("../../hooks/server-config");
  fs.mkdirSync(config, { recursive: true }); fs.mkdirSync(workspace, { recursive: true });
  let sid = crypto.randomUUID();
  const report = { scenario, carrier: ideBin ? "IDE" : "CLI", renderer: render, receiptMode,
    sessionId: sid, model: "deterministic-loopback", modelCalls: 0,
    states: [], cards: [], decisions: [], modelObservedAnswer: false, modelObservedFeedback: false,
    trustApplied: false, completed: false };
  if (render) report.ui = { actions: [], screenshots: [], sending: false, unconfirmed: false };
  const uiTasks = new Set();
  const uiStatus = new Set();
  let ingress, child, model, checkTimer, deadline;
  let ipcRegistration;
  let confirmationRuntime;
  let ideBridge;
  let ideSubscription;
  const stateCtx = { lang: "en", pendingPermissions: [], processKill: process.kill.bind(process),
    sendToRenderer() {}, playSound() {}, sendToHitWin() {}, syncHitWin() {}, buildContextMenu() {},
    buildTrayMenu() {}, focusTerminalWindow() {}, getCursorScreenPoint: () => ({ x: 0, y: 0 }) };
  themeLoader.init(path.join(root, "src")); stateCtx.theme = themeLoader.loadTheme("clawd");
  stateCtx.t = createTranslator(() => "en");
  const state = initState(stateCtx);
  const store = createSessionAutomationStore();
  let coordinator;
  let terminal = "", trustedWorkspace = false, exitSent = false;
  const requestTrust = async entry => {
    try {
      const result = await coordinator.requestEntryTrust(entry);
      report.decisions.push({ action: "trust", status: result.status });
      report.trustApplied ||= result.status === "applied";
      return result;
    } catch (error) {
      report.decisions.push({ action: "trust", error: error.message });
      throw error;
    }
  };
  const captureUi = async (entry, filename) => {
    if (!entry.bubble || entry.bubble.isDestroyed()) return;
    for (let i = 0; i < 80 && !entry.bubble.isVisible(); i++) await new Promise(resolve => setTimeout(resolve, 25));
    if (!entry.bubble.isVisible()) throw new Error("Native interaction window never became visible");
    await new Promise(resolve => setTimeout(resolve, 150));
    fs.writeFileSync(path.join(output, filename), (await entry.bubble.webContents.capturePage()).toPNG());
    report.ui.screenshots.push(filename);
  };
  const clickUi = async (entry, source) => {
    const value = await entry.bubble.webContents.executeJavaScript("(() => {" + source + "})()", true);
    report.ui.actions.push(value);
    return value;
  };
  const actThroughRenderer = async entry => {
    await captureUi(entry, "card-initial.png");
    if (scenario === "trust") {
      await clickUi(entry, 'const btn = [...document.querySelectorAll("#footerSecondary button")].find(b => b.textContent === "Don’t ask again in this session"); if (!btn || btn.disabled) throw new Error("Missing session trust button"); const label=btn.textContent; btn.click(); return {action:"trust",label};');
      return;
    }
    await clickUi(entry, 'if(document.getElementById("card").classList.contains("expanded")) return {action:"already-expanded"}; const btn=document.getElementById("btnExpand"); if (!btn.classList.contains("visible")) throw new Error("Missing details button"); const label=btn.textContent; btn.click(); return {action:"expand",label};');
    let expanded = false;
    for (let i = 0; i < 80 && !expanded; i++) {
      expanded = await entry.bubble.webContents.executeJavaScript('document.getElementById("card").classList.contains("expanded")');
      if (!expanded) await new Promise(resolve => setTimeout(resolve, 25));
    }
    if (!expanded) throw new Error("The native interaction did not expand");
    if (entry.toolName === "AskUserQuestion") {
      await clickUi(entry, 'const input=document.querySelector("input[name=elicitation-0][data-answer=中文]"); if (!input || input.type!=="radio") throw new Error("Missing single choice"); input.click(); const next=document.getElementById("btnAllow"); if (next.disabled) throw new Error("Next stayed disabled"); const label=next.textContent; next.click(); return {action:"single-and-next",choice:input.value,label};');
      await clickUi(entry, 'const inputs=[...document.querySelectorAll("input[name=elicitation-1]:not([data-other])")]; if (inputs.length!==2 || inputs.some(i=>i.type!=="checkbox")) throw new Error("Missing multiple choices"); inputs.forEach(i=>i.click()); document.querySelector("input[name=elicitation-1][data-other]").click(); const text=document.querySelector("[data-other-textarea]"); if (!text || !text.classList.contains("visible")) throw new Error("Missing custom answer field"); text.value="native custom"; text.dispatchEvent(new Event("input",{bubbles:true})); const btn=document.getElementById("btnAllow"); if (btn.disabled) throw new Error("Submit stayed disabled"); return {action:"multiple-and-custom",choices:inputs.map(i=>i.value),custom:text.value,submitLabel:btn.textContent};');
      await captureUi(entry, "question-choices.png");
      await clickUi(entry, 'const btn=document.getElementById("btnAllow"); if (btn.disabled) throw new Error("Answer cannot be submitted"); const label=btn.textContent; btn.click(); return {action:"submit-answer",label};');
      report.decisions.push({ action: "elicitation-submit", via: "renderer" });
    } else {
      const plan = await clickUi(entry, 'const text=document.getElementById("commandBlock").textContent; if (!text.includes("Make the isolated change") || !text.includes("Verify it")) throw new Error("Plan body was not rendered"); return {action:"read-plan",text,approvalLabel:document.getElementById("btnAllow").textContent};');
      report.ui.planText = plan.text;
      await captureUi(entry, "plan-preview.png");
      if (scenario === "plan-feedback") {
        await clickUi(entry, 'const btn=[...document.querySelectorAll("#suggestions button")].find(b=>b.textContent==="Suggest changes"); if (!btn) throw new Error("Missing feedback button"); btn.click(); const text=document.getElementById("planFeedbackTextarea"); text.value="Add a rollback step"; text.dispatchEvent(new Event("input",{bubbles:true})); const send=document.getElementById("planFeedbackSubmit"); if (send.disabled) throw new Error("Feedback cannot be submitted"); return {action:"edit-feedback",text:text.value,submitLabel:send.textContent};');
        await captureUi(entry, "plan-feedback.png");
        await clickUi(entry, 'document.getElementById("planFeedbackSubmit").click(); return {action:"submit-feedback"};');
        report.decisions.push({ action: "plan-feedback", via: "renderer" });
      } else {
        await clickUi(entry, 'const btn=document.getElementById("btnAllow"); if (btn.disabled) throw new Error("Plan approval is disabled"); const label=btn.textContent; btn.click(); return {action:"approve-plan",label};');
        report.decisions.push({ action: "allow", via: "renderer" });
      }
    }
  };
  const observeDeliveryUi = async (entry, stage) => {
    const view = await entry.bubble.webContents.executeJavaScript('(() => { const visible=e=>!!e && getComputedStyle(e).display!=="none" && e.getBoundingClientRect().height>0; return {text:document.getElementById("compactBlock").textContent,allowVisible:visible(document.getElementById("btnAllow")),denyVisible:visible(document.getElementById("btnDeny")),feedbackVisible:document.getElementById("planFeedbackForm").classList.contains("visible"),fallback:[...document.querySelectorAll("#suggestions button")].map(b=>b.textContent)}; })()');
    const expected = stage === "sending" ? "Sending your choice to CodeBuddy" : "This choice was not confirmed";
    if (!view.text.includes(expected) || view.allowVisible || view.denyVisible || view.feedbackVisible
      || !view.fallback.includes("Go to CodeBuddy")) throw new Error("Invalid native delivery UI: " + JSON.stringify(view));
    report.ui[stage] = view;
    await captureUi(entry, "native-" + stage + ".png");
  };
  const runUiTask = promise => {
    uiTasks.add(promise);
    promise.catch(error => { report.uiError = error.message; child?.kill("SIGTERM"); })
      .finally(() => uiTasks.delete(promise));
  };
  try {
    ingress = await createPermissionIngressHarness({ render, ctxOverrides: {
      sessions: state.sessions, theme: stateCtx.theme, STATE_SVGS: state.STATE_SVGS,
      ...(render ? { win: { isDestroyed: () => false } } : {}),
      focusTerminalForSession() {},
      updateSession(id, next, event, metadata) {
        if (metadata.agentId === "codebuddy") report.states.push({ event, state: next,
          client: metadata.codebuddyClient, model: metadata.model, agentPid: metadata.agentPid });
        return state.updateSession(id, next, event, metadata);
      },
      getSessionAutomationCoordinator: () => coordinator,
      getEffectivePermissionAutomationMode: entry => coordinator?.getEffectiveMode(entry) || "off",
      canOfferSessionTrust: entry => coordinator?.canOfferSessionTrust(entry) || false,
      hasSessionAutomationOverride: entry => !!coordinator?.getRecordForEntry(entry),
      requestSessionTrust: requestTrust,
    } });
    if (render) ipcRegistration = registerPermissionIpc({ ipcMain: require("electron").ipcMain, permission: ingress.permission });
    if (render) confirmationRuntime = require("../../src/permission-automation-confirmation")({
      BrowserWindow: require("electron").BrowserWindow, ipcMain: require("electron").ipcMain,
      screen: require("electron").screen, nativeTheme: require("electron").nativeTheme });
    stateCtx.pendingPermissions = ingress.permission.pendingPermissions;
    stateCtx.resolvePermissionEntry = ingress.permission.resolvePermissionEntry;
    if (!runtimeConfig.writeRuntimeConfig(ingress.port, { runtimeConfigPath: runtimePath, ownerPid: process.pid })) {
      throw new Error("The private real ingress owner could not publish runtime");
    }
    const identity = runtimeConfig.readRuntimeIdentity({ runtimeConfigPath: runtimePath });
    if (!identity.ok || identity.ownerPid !== process.pid || identity.port !== ingress.port) {
      throw new Error("The private runtime does not identify this ingress owner");
    }
    report.runtimePublished = true;
    report.runtimeOwner = { pid: identity.ownerPid, port: identity.port };
    coordinator = createSessionAutomationCoordinator({ store, getSession: id => state.sessions.get(id),
      listPending: () => ingress.permission.pendingPermissions, getGlobalMode: () => "off",
      canAutoResolvePendingPermission: ingress.permission.canAutoResolvePendingPermission,
      resolvePermissionEntry: ingress.permission.resolvePermissionEntry,
      beginConfirmation: render ? ingress.permission.beginSessionTrustConfirmation : () => true,
      endConfirmation: render ? ingress.permission.endSessionTrustConfirmation : () => {},
      restoreBubble: render ? ingress.permission.syncPermissionBubbleContent : () => {},
      showWarning: async entry => {
        report.trustWarnings = (report.trustWarnings || 0) + 1;
        if (!confirmationRuntime) return { confirmed: true };
        const confirming = confirmationRuntime.confirmPermissionAutomation({ parent: entry.bubble, lang: "en",
          title: "Trust this CodeBuddy session?", message: "Clawd will approve ordinary tools in this session.",
          detail: "Questions and plans still wait for your decision. You can revoke this permission in Dashboard.",
          confirmLabel: "Trust session", cancelLabel: "Cancel" });
        for (let i = 0; i < 80; i++) {
          const win = confirmationRuntime.getWindow();
          if (win && !win.isDestroyed() && win.isVisible()) {
            fs.writeFileSync(path.join(output, "trust-confirmation.png"), (await win.webContents.capturePage()).toPNG());
            await win.webContents.executeJavaScript("document.getElementById('confirm').click()");
            break;
          }
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        return confirming;
      }, isWarningDismissed: () => false });
    stateCtx.onSessionAutomationLifecycleEnd = value => coordinator.onSessionLifecycleEnd(value);
    // Publish through the real owner above; preload redirects only this run's
    // standard runtime readers and discovery. Hook/worker claims never consult
    // the installed Clawd runtime. Native payloads and process checks stay real.
    const preload = path.join(output, "hook-preload.cjs");
    fs.writeFileSync(preload, [
      'const cfg = require(' + JSON.stringify(path.join(root, "hooks/server-config")) + ');',
      'const post = cfg.postStateToRunningServer, discover = cfg.discoverClawdPort;',
      'const readIdentity = cfg.readRuntimeIdentity, readPort = cfg.readRuntimePort;',
      'cfg.readRuntimeIdentity = opts => readIdentity({ ...opts, runtimeConfigPath: ' + JSON.stringify(runtimePath) + ' });',
      'cfg.readRuntimePort = opts => readPort({ ...opts, runtimeConfigPath: ' + JSON.stringify(runtimePath) + ' });',
      'cfg.defaultRuntimeConfigPath = () => ' + JSON.stringify(runtimePath) + ';',
      'cfg.postStateToRunningServer = (body, opts, cb) => post(body, { ...opts, runtimeConfigPath: ' + JSON.stringify(runtimePath) + ', runtimePort: ' + ingress.port + ', preferredPort: ' + ingress.port + ' }, cb);',
      'cfg.discoverClawdPort = (opts, cb) => discover({ ...opts, runtimeConfigPath: ' + JSON.stringify(runtimePath) + ', runtimePort: ' + ingress.port + ', preferredPort: ' + ingress.port + ' }, cb);',
      'const native = require(' + JSON.stringify(path.join(root, "hooks/codebuddy-native-interactions")) + ');',
      'const start = native.startNativeInteractionWorker; native.startNativeInteractionWorker = async (p, m, ...rest) => { const candidate = native.readNativeInteraction(p), result = await start(p, m, ...rest); require("fs").appendFileSync(' + JSON.stringify(path.join(output, "worker-start.jsonl")) + ', JSON.stringify({ sid: p.session_id, version: p.version, candidate: !!candidate, proxy: !!process.env.CODEBUDDY_SERVICE_PROXY_URL, result, chain: m.pid_chain, agentPid: m.agent_pid, sourcePid: m.source_pid }) + "\\n"); return result; };',
      'const bridge = native.bridgeNativeInteraction;',
      'const ide = require(' + JSON.stringify(path.join(root, "hooks/codebuddy-ide-native")) + '); const ideBridge = ide.bridgeIdeNative; ide.bridgeIdeNative = async (payload, metadata, opts) => ideBridge(payload, metadata, { ...opts, endpoint: ide.findIdeEndpoint(metadata, { trace: event => require("fs").appendFileSync(' + JSON.stringify(path.join(output, "ide-discovery.jsonl")) + ', JSON.stringify(event) + "\\n") }) });',
      'native.bridgeNativeInteraction = async (payload, metadata, opts) => { const trace = event => require("fs").appendFileSync(' + JSON.stringify(path.join(output, "ide-discovery.jsonl")) + ', JSON.stringify(event) + "\\n"); const result = await bridge(payload, metadata, { ...opts, trace, requestFn: async (origin, pathname, options) => { if (options?.body?.interaction_result) { await new Promise(resolve=>setTimeout(resolve,350)); if (' + JSON.stringify(receiptMode) + ' === "unknown") options={...options,body:{...options.body,interaction_result:"unknown"}}; } const r = await native.request(origin, pathname, options); require("fs").appendFileSync(' + JSON.stringify(path.join(output, "native-http.jsonl")) + ', JSON.stringify({ pathname, status: r.status, body: pathname.includes("/reply") || pathname.endsWith("/live") ? r.text : undefined }) + "\\n"); return r; } }); require("fs").appendFileSync(' + JSON.stringify(path.join(output, "bridge-results.jsonl")) + ', JSON.stringify({ sid: payload.session_id, result }) + "\\n"); return result; };',
    ].join("\n"));
    const settingsFile = path.join(output, "settings.json"); fs.writeFileSync(settingsFile, "{}");
    require("../../hooks/codebuddy-install").registerCodeBuddyHooks({ settingsPath: settingsFile,
      nodeBin: hookNode, port: ingress.port, permissionTarget: { mode: "local" }, silent: true });
    const settings = JSON.parse(fs.readFileSync(settingsFile));
    for (const groups of Object.values(settings.hooks)) for (const group of groups) for (const hook of group.hooks || []) {
      if (hook.type === "command") hook.command = '"' + hookNode + '" -r "' + preload + '" "' + path.join(root, "hooks/codebuddy-hook.js") + '"';
    }
    fs.writeFileSync(settingsFile, JSON.stringify(settings));
    let step = 0;
    model = http.createServer((req, res) => {
      let raw = ""; req.on("data", chunk => raw += chunk);
      req.on("end", () => {
        let payload; try { payload = JSON.parse(raw); } catch { res.end("{}"); return; }
        report.modelCalls++;
        const messages = JSON.stringify(payload.messages || []);
        const hasTools = payload.tools?.some(tool => tool.function?.name === "AskUserQuestion");
        const hasToolResult = payload.messages?.some(message => message.role === "tool");
        (report.modelRequests ||= []).push({ tools: payload.tools?.map(tool => tool.function?.name),
          roles: payload.messages?.map(message => message.role), hasTools, hasToolResult, step });
        if (hasToolResult && messages.includes("native custom") && messages.includes("中文")) report.modelObservedAnswer = true;
        if (hasToolResult && messages.includes("Add a rollback step")) report.modelObservedFeedback = true;
        if (scenario === "trust" && payload.messages?.filter(message => message.role === "tool").length >= 2) report.twoToolResults = true;
        let tool;
        if (hasTools && !hasToolResult) {
          if (scenario === "question") tool = { name: "AskUserQuestion", input: { questions: [
            { question: "Which language?", header: "Language", multiSelect: false, options: [{ label: "中文", description: "Chinese" }, { label: "English", description: "English" }] },
            { question: "Which checks?", header: "Checks", multiSelect: true, options: [{ label: "Unit, tests", description: "One label containing a comma" }, { label: "UI", description: "UI tests" }] },
          ] } };
          else if (scenario.startsWith("plan")) {
            const planPaths = [...messages.matchAll(/\/[^"\s\\<>]+\.md/g)].map(match => match[0]);
            const planPath = planPaths.find(file => path.resolve(file).startsWith(config + path.sep) && file.includes("/plans/"));
            report.planPathFound = !!planPath;
            if (!planPath) {
              report.planInstructions = messages.match(/.{0,150}plan.{0,220}/gi)?.slice(0,8);
              tool = { name: "ExitPlanMode", input: { allowedPrompts: [] } };
            } else tool = { name: "Write", input: { file_path: planPath,
              content: "## Clawd native plan\n\n1. Make the isolated change.\n2. Verify it.\n" } };
          }
          else tool = { name: "Bash", input: { command: "printf clawd-trust-one" } };
        } else if (hasTools && scenario.startsWith("plan") && hasToolResult && step === 1 && report.planPathFound) {
          tool = { name: "ExitPlanMode", input: { allowedPrompts: [] } };
        } else if (hasTools && scenario === "trust" && hasToolResult && step === 1) {
          tool = { name: "Bash", input: { command: "printf clawd-trust-two" } };
        }
        if (tool?.name === "ExitPlanMode" && !payload.tools?.some(item => item.function?.name === "ExitPlanMode")
          && payload.tools?.some(item => item.function?.name === "DeferExecuteTool")) {
          tool = { name: "DeferExecuteTool", input: { toolName: "ExitPlanMode", params: tool.input } };
        }
        const message = tool ? { role: "assistant", content: null, tool_calls: [{ id: "smoke_call_" + ++step,
          type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.input) } }] }
          : { role: "assistant", content: "Clawd native smoke complete." };
        const base = { id: "chatcmpl-fixture", object: "chat.completion", created: 1, model: "fixture-model",
          usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 } };
        if (!payload.stream) { res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ...base, choices: [{ index: 0, message, finish_reason: tool ? "tool_calls" : "stop" }] })); return; }
        res.setHeader("Content-Type", "text/event-stream");
        const send = (delta, finish = null) => res.write("data: " + JSON.stringify({ ...base, object: "chat.completion.chunk",
          choices: [{ index: 0, delta, finish_reason: finish }] }) + "\n\n");
        send({ role: "assistant" }); send(tool ? { tool_calls: message.tool_calls.map(call => ({ ...call, index: 0 })) } : { content: message.content });
        send({}, tool ? "tool_calls" : "stop"); res.end("data: [DONE]\n\n");
      });
    });
    model.listen(0, "127.0.0.1"); await once(model, "listening");
    fs.writeFileSync(path.join(config, "models.json"), JSON.stringify({ models: [{ id: "fixture-model", name: "Fixture", vendor: "custom",
      url: "http://127.0.0.1:" + model.address().port + "/v1", apiKey: "local-fixture-only", api: "openai", supportsToolCall: true,
      maxInputTokens: 128000, maxOutputTokens: 4000 }] }));
    const runner = path.join(output, "pty-runner.py");
    fs.writeFileSync(runner, 'import os,sys,pty,subprocess,select,json,fcntl,termios,struct,signal\nargs=json.loads(sys.argv[1]);master,slave=pty.openpty();fcntl.ioctl(slave,termios.TIOCSWINSZ,struct.pack("HHHH",40,120,0,0))\np=subprocess.Popen(args,stdin=slave,stdout=slave,stderr=slave);os.close(slave)\nsignal.signal(signal.SIGTERM,lambda *_:p.terminate())\nwhile p.poll() is None:\n r,_,_=select.select([master,sys.stdin],[],[],0.2)\n if master in r:\n  try:data=os.read(master,65536)\n  except OSError:break\n  if data:sys.stdout.buffer.write(data);sys.stdout.buffer.flush()\n if sys.stdin in r:\n  data=os.read(sys.stdin.fileno(),4096)\n  if data:os.write(master,data)\nsys.exit(p.wait())\n');
    const argv = [arg("--codebuddy-bin", "codebuddy"), "--setting-sources", "", "--settings", settingsFile,
      "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--session-id", sid,
      "--tools", "AskUserQuestion,ExitPlanMode,Bash,Write", "--model", "custom-local:fixture-model",
      ...(scenario.startsWith("plan") ? ["--permission-mode", "plan"] : []), "Run the isolated Clawd native " + scenario + " smoke."];
    // A private config does not stop the CLI updater replacing its npm package.
    const env = { ...process.env, DISABLE_AUTOUPDATER: "1", CODEBUDDY_CONFIG_DIR: config, CODEBUDDY_REMOTE_CONFIG_DISABLED: "1",
      CODEBUDDY_SKIP_BUILTIN_MARKETPLACE: "1", CODEBUDDY_DISABLE_REMOTE_CONTROL: "1", CODEBUDDY_DISABLE_ENTERPRISE_POLICY: "1",
      CODEBUDDY_DISABLE_AUTO_MEMORY: "1", CODEBUDDY_MEMORY_EXTRACTION_DISABLED: "1", CODEBUDDY_CODE_DISABLE_SESSION_SUMMARY: "1" };
    for (const key of ["CLAUDECODE", "ELECTRON_RUN_AS_NODE", "CODEBUDDY_API_KEY", "CODEBUDDY_AUTH_TOKEN", "WORKBUDDY_CONFIG_DIR", "CLAWD_REMOTE", "CLAWD_SSH_REMOTE"]) delete env[key];
    if (ideBin) {
      fs.copyFileSync(settingsFile, path.join(config, "settings.json"));
      if (scenario.startsWith("plan")) {
        // The generic CLI persona in the IDE Product omits plan tools. Enable
        // the existing native tools in this private test Product so the fixture
        // can trigger a real plan interruption without replacing a tool result.
        const fragment = path.join(output, "plan-tools-product.json");
        const appRoot = path.resolve(path.dirname(ideBin), "../Resources/app");
        const product = JSON.parse(fs.readFileSync(path.join(appRoot, "extensions/genie/product.json"), "utf8"));
        const agent = product.agents.find(item => item.name === "cli");
        fs.writeFileSync(fragment, JSON.stringify({ agents: [{ ...agent,
          tools: [...agent.tools, "EnterPlanMode", "ExitPlanMode"] }], mergeStrategy: "smartMerge" }));
        env.ACC_PRODUCT_CONFIG_PATH = fragment;
      }
      if (scenario === "trust") {
        const configSettings = JSON.parse(fs.readFileSync(path.join(config, "settings.json")));
        configSettings.permissions = { ask: ["Bash"] };
        const forceAsk = path.join(output, "force-ask.cjs");
        fs.writeFileSync(forceAsk, 'process.stdin.resume();process.stdin.on("end",()=>process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"ask"}})));');
        configSettings.hooks.PreToolUse.push({ matcher: "Bash", hooks: [{ type: "command", command: '"' + hookNode + '" "' + forceAsk + '"' }] });
        fs.writeFileSync(path.join(config, "settings.json"), JSON.stringify(configSettings));
      }
      const ideProfile = path.join(output, "ide-profile"), user = path.join(ideProfile, "User");
      fs.mkdirSync(user, { recursive: true });
      fs.writeFileSync(path.join(user, "settings.json"), JSON.stringify({
        "workbench.startupEditor": "none", "security.workspace.trust.enabled": false,
        "extensions.autoUpdate": false, "extensions.autoCheckUpdates": false, "update.mode": "none",
        "codingcopilot.enableAcpTransportLog": true, "telemetry.telemetryLevel": "off",
        ...(scenario === "trust" ? { "codingcopilot.sandboxEnabled": false } : {}),
      }));
      child = spawn(ideBin, ["--new-window", "--user-data-dir", ideProfile,
        "--extensions-dir", path.join(output, "ide-extensions"), "--skip-welcome", "--skip-release-notes", workspace],
      { cwd: workspace, env, stdio: ["ignore", "pipe", "pipe"] });
      report.idePid = child.pid;
      // The unique test workspace is used only to find this newly launched
      // profile's published endpoint. Production selection remains PID-chain
      // based and never scans by directory.
      const registry = path.join(os.homedir(), ".codebuddy", "ide-acp");
      for (let attempt = 0; attempt < 150 && !ideBridge; attempt++) {
        for (const filename of fs.existsSync(registry) ? fs.readdirSync(registry) : []) {
          try {
            const endpoint = JSON.parse(fs.readFileSync(path.join(registry, filename)));
            if (endpoint.cwd !== workspace || !endpoint.pid || !fs.existsSync(endpoint.socket)) continue;
            process.kill(endpoint.pid, 0);
            ideBridge = await connectIdeBridge(endpoint, { onUpdate(value) {
              if (value?.conversationId !== sid) return;
              if (value.state?.pendingQuestion) report.nativeQuestionSchema = value.state.pendingQuestion;
              if (value.state?.pendingPermissions?.length) report.nativePermissionOptions = value.state.pendingPermissions.map(item => ({ requestId: item.requestId, options: item.options }));
            } }); report.ideExtensionPid = endpoint.pid; break;
          } catch {}
        }
        if (!ideBridge) await new Promise(resolve => setTimeout(resolve, 200));
      }
      if (!ideBridge) throw new Error("The isolated IDE did not publish its conversation bridge");
      const originalRpc = ideBridge.rpc;
      ideBridge.rpc = async (method, params, timeoutMs) => {
        report.ideLastRpc = method;
        const value = await originalRpc(method, params, timeoutMs);
        report.ideLastCompletedRpc = method;
        return value;
      };
      const created = await ideBridge.rpc("conversation/create", {});
      if (!created?.conversationId) throw new Error("The IDE did not create its test conversation");
      sid = created.conversationId; report.sessionId = sid;
      const available = await ideBridge.rpc("config/get", { conversationId: sid });
      report.ideConfigKeys = Object.keys(available || {});
      await ideBridge.rpc("config/set", { conversationId: sid, patch: {
        modelId: "custom-local:fixture-model", mode: scenario.startsWith("plan") ? "plan" : "craft" } });
      ideSubscription = (await ideBridge.rpc("conversation/attach", { conversationId: sid })).subscriptionId;
      const submitted = await ideBridge.rpc("prompt/submit", { conversationId: sid,
        prompt: "Run the isolated Clawd native " + scenario + " smoke." }, 15000);
      report.idePromptAccepted = !!submitted;
    } else child = spawn("python3", [runner, JSON.stringify(argv)], { cwd: workspace, env, stdio: ["pipe", "pipe", "pipe"] });
    const capture = chunk => {
      const text = chunk.toString(); terminal += text; fs.appendFileSync(path.join(output, "terminal.log"), text);
      if (!trustedWorkspace && terminal.includes("Trust folder only")) { trustedWorkspace = true; child.stdin.write("\r"); }
      if (!ideBin && !exitSent && terminal.includes("Clawd native smoke complete.") && report.decisions.length) {
        // Raw TUI input can treat several control bytes in one write as a
        // paste. Send the slash command and Enter in separate events instead.
        exitSent = true; setTimeout(() => { child.stdin.write("/exit");
          setTimeout(() => child.stdin.write("\r"), 200); }, 1200);
      }
    };
    child.stdout.on("data", capture); child.stderr.on("data", capture);
    const acted = new Set();
    checkTimer = setInterval(() => {
      if (ideBin && report.decisions.length && report.states.some(item => item.event === "Stop")
        && !exitSent && (scenario !== "question" || report.modelObservedAnswer)
        && (scenario !== "plan-feedback" || report.modelObservedFeedback)) {
        exitSent = true;
        setTimeout(async () => {
          if (ideSubscription && !ideBridge.closed) {
            try { await ideBridge.rpc("conversation/detach", { subscriptionId: ideSubscription }); } catch {}
            ideSubscription = null;
          }
          child.kill("SIGTERM");
        }, 1500);
      }
      for (const entry of [...ingress.permission.pendingPermissions]) {
        if (render && entry.rawSessionId === sid && entry.bubbleReady && !entry.bubble.isDestroyed()) {
          const stage = entry.questionDeliveryUnconfirmed ? "unconfirmed" : entry.questionAwaitingDelivery ? "sending" : null;
          if (stage && !uiStatus.has(stage)) {
            uiStatus.add(stage);
            report.submittedNativeDecision = entry.nativeDecision;
            runUiTask(observeDeliveryUi(entry, stage));
          }
        }
        if (entry.rawSessionId !== sid || acted.has(entry)) continue;
        acted.add(entry);
        report.cards.push({ tool: entry.toolName, native: entry.isCodebuddyNative === true,
          canTrust: coordinator.canOfferSessionTrust(entry), planText: entry.detailText });
        if (!render) entry.bubble = { isDestroyed: () => false };
        if (render && !entry.bubbleReady) { acted.delete(entry); report.cards.pop(); continue; }
        if (render) { runUiTask(actThroughRenderer(entry)); continue; }
        if (scenario === "trust" && entry.interaction?.intent === "tool-approval") {
          requestTrust(entry).catch(() => {});
        } else {
          const action = entry.toolName === "AskUserQuestion" ? { type: "elicitation-submit", answers: { 0: ["中文"], 1: ["Unit, tests", "UI", "native custom"] } }
            : scenario === "plan-feedback" ? { type: "plan-feedback", feedback: "Add a rollback step" } : "allow";
          ingress.permission.handleDecide({ sender: { __window: entry.bubble } }, action);
          report.decisions.push({ action: typeof action === "string" ? action : action.type });
        }
      }
    }, 50);
    deadline = setTimeout(() => { report.timedOut = true; child.kill("SIGTERM"); }, 55000);
    report.exit = await once(child, "close"); clearTimeout(deadline); deadline = null;
    await Promise.allSettled([...uiTasks]);
    await new Promise(resolve => setTimeout(resolve, 500));
    state.cleanStaleSessions();
    report.remainingCards = ingress.permission.pendingPermissions.filter(entry => entry.rawSessionId === sid).length;
    report.sessionEnded = ![...state.sessions.values()].some(session => session.rawSessionId === sid);
    report.grantsAfterExit = store.list().filter(record => record.agentId === "codebuddy").length;
    const nativeSession = [...state.sessions.values()].find(session => session.rawSessionId === sid);
    report.sessionRetainedAfterCarrierExit = !!nativeSession;
    report.sessionTrustEligibleAfterExit = nativeSession?.sessionAutomationIdentity?.eligible === true;
    try { if (nativeSession?.agentPid) process.kill(nativeSession.agentPid, 0);
      report.nativeProcessExited = !nativeSession?.agentPid; }
    catch (error) { report.nativeProcessExited = error.code === "ESRCH"; }
    const bridgeFile = path.join(output, "bridge-results.jsonl");
    report.nativeResults = fs.existsSync(bridgeFile) ? fs.readFileSync(bridgeFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
    report.completed = !report.uiError && report.remainingCards === 0 && report.decisions.length > 0
      && (scenario === "question" ? report.modelObservedAnswer
        : scenario === "plan-feedback" ? report.modelObservedFeedback
        : scenario === "trust" ? report.trustApplied && report.twoToolResults : report.nativeResults.some(result => result.result));
    if (render && scenario !== "trust") report.completed &&= !!report.ui.sending
      && (receiptMode !== "unknown" || !!report.ui.unconfirmed);
    if (scenario === "trust") report.followupAutoApproved = report.trustApplied && report.twoToolResults
      && report.cards.length === 1 && report.decisions.length === 1;
    if (scenario === "trust") report.completed &&= report.followupAutoApproved;
    report.cleanExit = !report.timedOut && (report.sessionEnded || (!!ideBin && report.nativeProcessExited
      && !report.sessionTrustEligibleAfterExit && report.remainingCards === 0 && report.grantsAfterExit === 0));
    report.completed &&= report.cleanExit;
    fs.writeFileSync(path.join(output, "report.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ output, ...report }));
    if (!report.completed) process.exitCode = 1;
  } catch (error) {
    report.failure = error.message;
    fs.writeFileSync(path.join(output, "report.json"), JSON.stringify(report, null, 2));
    throw error;
  } finally {
    if (deadline) clearTimeout(deadline); if (checkTimer) clearInterval(checkTimer);
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    ideBridge?.close();
    confirmationRuntime?.dispose();
    ipcRegistration?.dispose();
    if (ingress) await ingress.close(); state.cleanup();
    if (model) { model.closeAllConnections(); model.close(); }
    report.runtimeCleared = runtimeConfig.clearRuntimeConfig(runtimePath, { ownerPid: process.pid });
    report.runtimeRemaining = fs.existsSync(runtimePath);
    if (report.runtimeRemaining) { report.completed = false; process.exitCode = 1; }
    fs.writeFileSync(path.join(output, "report.json"), JSON.stringify(report, null, 2));
  }
}
if (render) {
  const { app } = require("electron");
  const out = arg("--out", path.join(os.tmpdir(), "clawd-codebuddy-render-" + process.pid));
  fs.mkdirSync(out, { recursive: true });
  app.setPath("userData", path.join(out, "electron-profile"));
  app.on("window-all-closed", () => {});
  app.whenReady().then(main).then(() => app.exit(process.exitCode || 0), error => { console.error(error.stack); app.exit(1); });
} else main().catch(error => { console.error(error.message); process.exitCode = 1; });
