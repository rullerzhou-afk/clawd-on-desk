"use strict";

// Windows-only real consumer smoke, using ConPTY and private IDE profiles.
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
if (process.platform !== "win32") throw new Error("This harness requires Windows");
const option = (name, fallback) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : fallback; };
const dependencyRoot = option("--dependency-root", "");
if (dependencyRoot) { process.env.NODE_PATH = dependencyRoot; Module._initPaths(); }
function closeOwnedIdeWindow(pid, profile, expected = {}) {
  const processName = "ClawdCodebuddyOwnedWindow";
  const script = [
    '$ErrorActionPreference="Stop";',
    'Add-Type -TypeDefinition ' + "'using System; using System.Runtime.InteropServices; public static class " + processName
      + ' { [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd,uint msg,IntPtr w,IntPtr l); }' + "';",
    '$p=Get-CimInstance Win32_Process -Filter "ProcessId=' + pid + '";',
    '$profile=' + "'" + profile.replace(/'/g, "''") + "';",
    'if (!$p -or !$p.CommandLine.Replace([string][char]92,"/").Contains($profile.Replace([string][char]92,"/"))) {throw "Test-owned IDE identity changed"};',
    ...(expected.image ? ['if ($p.ExecutablePath -ne ' + "'" + expected.image.replace(/'/g,"''") + "'" + ') {throw "Test IDE image changed"};'] : []),
    ...(expected.birth ? ['if ($p.CreationDate.ToUniversalTime().Ticks.ToString() -ne ' + "'" + expected.birth + "'" + ') {throw "Test IDE birth changed"};'] : []),
    'Add-Type -TypeDefinition ' + "'using System; using System.Runtime.InteropServices; public static class ClawdOwnedEnumerate { [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr h,out uint p); [DllImport(\"user32.dll\")] public static extern bool IsWindowVisible(IntPtr h); [DllImport(\"user32.dll\")] public static extern bool EnumWindows(Func<IntPtr,IntPtr,bool> fn,IntPtr l); public static IntPtr Find(uint pid) { IntPtr found=IntPtr.Zero; EnumWindows((h,l)=>{uint p;GetWindowThreadProcessId(h,out p);if(p==pid && IsWindowVisible(h)){found=h;return false;}return true;},IntPtr.Zero);return found;} public static bool Owns(IntPtr h,uint pid){uint p;GetWindowThreadProcessId(h,out p);return p==pid;}}';",
    '$hwnd=' + (expected.windowId ? '[IntPtr]' + expected.windowId : '[ClawdOwnedEnumerate]::Find(' + pid + ')') + ';if($hwnd -eq [IntPtr]::Zero -or ![ClawdOwnedEnumerate]::Owns($hwnd,' + pid + ')){throw "No owned IDE window"};',
    '[' + processName + ']::PostMessage($hwnd,0x10,[IntPtr]::Zero,[IntPtr]::Zero)|Out-Null;',
  ].join(' ');
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script,"utf16le").toString("base64")],
    {encoding:"utf8",windowsHide:true,timeout:7000});
}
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
  const ideProfileTemplate = arg("--ide-profile-template", "");
  const ideAttachPid=Number(arg("--ide-attach-pid","0"));
  const ideAttachRegistryPid=Number(arg("--ide-registry-pid","0"));
  const ideExistingSid=arg("--ide-session-id","");
  const closeTestIde=process.argv.includes("--close-test-ide");
  const ideWindowId=Number(arg("--ide-window-id","0"));
  const appExitAfterTrust=process.argv.includes("--app-exit-after-trust");
  const duplicateStartHook=process.argv.includes("--duplicate-start-hook");
  if(appExitAfterTrust && (!closeTestIde || !ideAttachPid || scenario!=="trust"))throw new Error("App exit case needs the exact attached test IDE and trust scenario");
  const receiptMode = arg("--receipt-mode", "accepted");
  const gate = arg("--gate", "");
  const gateNames=["dnd","disabled","bubbles-disabled","agent-permissions-disabled","handoff","cancel","session-end","process-exit","disable-after-selection"];
  if(gate && !gateNames.includes(gate))throw new Error("Unknown gate case");
  let agentEnabled = gate !== "disabled";
  const hookNode = arg("--node-bin", render ? "C:\\Program Files\\nodejs\\node.exe" : process.execPath);
  const ptyModule = arg("--pty-module", "");
  if (!ideBin && !ptyModule) throw new Error("CLI scenarios require --pty-module");
  if (!["question", "plan-allow", "plan-feedback", "trust", "ordinary"].includes(scenario)) throw new Error("Unknown scenario");
  if (!["accepted", "unknown"].includes(receiptMode)) throw new Error("Unknown receipt mode");
  const output = arg("--out", "");
  if (!output || !path.isAbsolute(output) || fs.existsSync(path.join(output,"report.json"))) throw new Error("Use a fresh absolute --out directory");
  const config = path.join(output, "config"), workspace = arg("--workspace",path.join(output, "workspace"));
  fs.mkdirSync(config, { recursive: true }); fs.mkdirSync(workspace, { recursive: true });
  const privateHome = path.join(output, "home"); fs.mkdirSync(privateHome, { recursive: true });
  const runtimePath = path.join(privateHome, ".clawd", "runtime.json");
  let sid = crypto.randomUUID();
  const runToolPrefix="clawd_win_"+crypto.randomBytes(5).toString("hex")+"_call_";
  const allowFile=path.join(workspace,runToolPrefix+"allow.txt"),denyFile=path.join(workspace,runToolPrefix+"deny.txt");
  const processSession = (() => { try { return Number(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "(Get-Process -Id " + process.pid + ").SessionId"], {encoding:"utf8",windowsHide:true}).trim()); } catch { return null; } })();
  const report = { scenario, gate, carrier: ideBin ? "IDE" : "CLI", renderer: render, receiptMode,
    sessionId: sid, windowsSessionId: processSession, claimedDesktopValidation: render && processSession > 0, model: "deterministic-loopback", modelCalls: 0,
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
  let actualIdeProfile, ideOwner, workspaceLease, ownedIdeExitTimer;
  const stateCtx = { lang: "en", pendingPermissions: [], processKill: process.kill.bind(process),
    sendToRenderer() {}, playSound() {}, sendToHitWin() {}, syncHitWin() {}, buildContextMenu() {},
    buildTrayMenu() {}, focusTerminalWindow() {}, getCursorScreenPoint: () => ({ x: 0, y: 0 }) };
  themeLoader.init(path.join(root, "src")); stateCtx.theme = themeLoader.loadTheme("clawd");
  stateCtx.t = createTranslator(() => "en");
  const state = initState(stateCtx);
  const store = createSessionAutomationStore();
  let coordinator;
  const nativeClaimSnapshot=()=>{
    const base=path.join(path.dirname(runtimePath),"codebuddy-native-workers");
    const found=[];
    const walk=(dir,depth)=>{if(depth>3 || !fs.existsSync(dir))return;for(const item of fs.readdirSync(dir,{withFileTypes:true})){const file=path.join(dir,item.name);if(item.isDirectory())walk(file,depth+1);else if(item.isFile())found.push({name:item.name,file});}};
    walk(base,0);
    return {owners:found.filter(f=>f.name==="owner.json").length,ready:found.filter(f=>f.name.startsWith(".ready-")).length,
      files:found.map(f=>path.relative(base,f.file))};
  };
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
    if(appExitAfterTrust && entry.toolName==="AskUserQuestion"){
      report.appExitPendingQuestion=true;
      report.grantsBeforeAppExit=store.list().filter(record=>record.agentId==="codebuddy").length;
      report.cardsBeforeAppExit=ingress.permission.pendingPermissions.filter(item=>item.rawSessionId===sid).length;
      report.claimsBeforeAppExit=nativeClaimSnapshot();
      if(!report.trustApplied || !report.twoToolResults || report.grantsBeforeAppExit!==1 || report.cardsBeforeAppExit!==1)throw new Error("App exit did not preserve the active trust and manual native question");
      exitSent=true;
      child.requestExit();
      return;
    }
    if (scenario === "trust") {
      await clickUi(entry, 'const btn = [...document.querySelectorAll("#footerSecondary button")].find(b => b.textContent === "Don’t ask again in this session"); if (!btn || btn.disabled) throw new Error("Missing session trust button"); const label=btn.textContent; btn.click(); return {action:"trust",label};');
      return;
    }
    if(scenario === "ordinary"){
      const action=entry.toolUseId.endsWith("_call_1") ? "allow" : "deny";
      await clickUi(entry,'const btn=document.getElementById('+JSON.stringify(action==="allow"?"btnAllow":"btnDeny")+');if(btn.disabled)throw new Error("Ordinary tool cannot be decided");const label=btn.textContent;btn.click();return {action:'+JSON.stringify(action)+',label};');
      report.decisions.push({action,via:"renderer"});return;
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
    promise.catch(error => { report.uiError = error.message; child?.requestExit?.(); })
      .finally(() => uiTasks.delete(promise));
  };
  try {
    if(ideAttachPid){
      const ownerScript='$p=Get-CimInstance Win32_Process -Filter "ProcessId='+ideAttachPid+'"; if(!$p){throw "Missing test-owned IDE"}; [ordered]@{ExecutablePath=$p.ExecutablePath;CommandLine=$p.CommandLine;birth=$p.CreationDate.ToUniversalTime().Ticks.ToString()}|ConvertTo-Json -Compress';
      ideOwner=JSON.parse(execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-EncodedCommand",Buffer.from(ownerScript,"utf16le").toString("base64")],{encoding:"utf8",windowsHide:true,timeout:5000}));
      const profileArg=ideOwner.CommandLine.match(/--user-data-dir(?:=|\s+)(?:"([^"]+)"|(\S+))/);
      const qaRoot=path.resolve(path.dirname(ideBin),"..");
      actualIdeProfile=profileArg && path.resolve(profileArg[1]||profileArg[2]);
      if(path.resolve(ideOwner.ExecutablePath).toLowerCase()!==path.resolve(ideBin).toLowerCase()
        || !actualIdeProfile || !actualIdeProfile.toLowerCase().startsWith((qaRoot+path.sep).toLowerCase())
        || !path.resolve(workspace).toLowerCase().startsWith((qaRoot+path.sep).toLowerCase()))throw new Error("Cannot attach another IDE/profile/workspace");
      const leaseDir=path.join(workspace,".clawd-native-case");
      fs.mkdirSync(leaseDir);
      workspaceLease={dir:leaseDir,pid:process.pid,sid,output,idePid:ideAttachPid,token:crypto.randomBytes(24).toString("hex")};
      fs.writeFileSync(path.join(leaseDir,"owner.json"),JSON.stringify(workspaceLease),{flag:"wx"});
      report.actualIdeProfile=actualIdeProfile;
    }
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
      permLog: value=>fs.appendFileSync(path.join(output,"permission.log"),value+"\n"),
      debugLog: value=>fs.appendFileSync(path.join(output,"state-debug.log"),value+"\n"),
      doNotDisturb: gate === "dnd",
      isAgentEnabled:()=>agentEnabled,
      isAgentPermissionsEnabled:()=>gate !== "agent-permissions-disabled",
      getBubblePolicy:()=>({enabled:gate !== "bubbles-disabled",autoCloseMs:0}),
    } });
    if (render) ipcRegistration = registerPermissionIpc({ ipcMain: require("electron").ipcMain, permission: ingress.permission });
    if (render) confirmationRuntime = require("../../src/permission-automation-confirmation")({
      BrowserWindow: require("electron").BrowserWindow, ipcMain: require("electron").ipcMain,
      screen: require("electron").screen, nativeTheme: require("electron").nativeTheme });
    stateCtx.pendingPermissions = ingress.permission.pendingPermissions;
    stateCtx.resolvePermissionEntry = ingress.permission.resolvePermissionEntry;
    const runtimeCfg = require("../../hooks/server-config");
    if (!runtimeCfg.writeRuntimeConfig(ingress.port, { runtimeConfigPath: runtimePath, ownerPid: process.pid })) {
      throw new Error("The private real ingress owner could not publish runtime");
    }
    report.runtimePublished = true;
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
    fs.writeFileSync(path.join(output,"source-hashes.json"),JSON.stringify(Object.fromEntries([
      "hooks/codebuddy-native-interactions.js","hooks/codebuddy-native-worker.js","hooks/codebuddy-hook.js","hooks/codebuddy-ide-native.js",
      "src/server-route-codebuddy.js","src/server-route-state.js","src/state.js","src/codebuddy-native-lifecycle.js",
      "hooks/codebuddy-native-claim-candidate.js","hooks/codebuddy-native-claims.js","scripts/manual/codebuddy-native-windows-smoke.js"
    ].filter(file=>fs.existsSync(path.join(root,file))).map(file=>[file,crypto.createHash("sha256").update(fs.readFileSync(path.join(root,file))).digest("hex")]))));
    // Preload only redirects this test hook's discovery. Its state payload,
    // process resolver, native bridge and production routing stay unchanged.
    const preload = path.join(output, "hook-preload.cjs");
    fs.writeFileSync(preload, [
      'if(process.argv.some(x=>String(x).endsWith("codebuddy-native-worker.js"))){require("fs").appendFileSync(' + JSON.stringify(path.join(output,"worker-startup.jsonl")) + ',JSON.stringify({pid:process.pid,ppid:process.ppid,started:true,home:require("os").homedir()})+"\\n"); process.on("exit",code=>require("fs").appendFileSync(' + JSON.stringify(path.join(output,"worker-finalize.jsonl")) + ',JSON.stringify({pid:process.pid,code})+"\\n"));}',
      'const cfg = require(' + JSON.stringify(path.join(root, "hooks/server-config")) + ');',
      'const post = cfg.postStateToRunningServer, discover = cfg.discoverClawdPort;',
      'const identityReader=cfg.readRuntimeIdentity;cfg.readRuntimeIdentity=opts=>identityReader({...opts,runtimeConfigPath:' + JSON.stringify(runtimePath) + '});cfg.defaultRuntimeConfigPath=()=>'+JSON.stringify(runtimePath)+';',
      'let hookInput="";process.stdin.on("data",chunk=>hookInput+=chunk);process.stdin.on("end",()=>{try{const p=JSON.parse(hookInput);require("fs").appendFileSync(' + JSON.stringify(path.join(output,"hook-events.jsonl")) + ',JSON.stringify({event:p.hook_event_name,sid:p.session_id,version:p.version,generation:p.generation_id,client:p.client,transcript:p.transcript_path})+"\\n");}catch{}});',
      'const context=cfg.readWindowsProcessChainHookContext; cfg.readWindowsProcessChainHookContext=(agent,opts)=>{const value=context(agent,{...opts,runtimeConfigPath:' + JSON.stringify(runtimePath) + '}); require("fs").appendFileSync(' + JSON.stringify(path.join(output,"runtime-read.jsonl")) + ',JSON.stringify({ok:value.identity?.ok,reason:value.identity?.reason,ownerPid:value.identity?.ownerPid,port:value.identity?.port,home:require("os").homedir()})+"\\n"); return value;};',
      'cfg.postStateToRunningServer = (body, opts, cb) => post(body, { ...opts, runtimePort: ' + ingress.port + ', preferredPort: ' + ingress.port + ' }, cb);',
      'cfg.discoverClawdPort = (opts, cb) => discover({ ...opts, runtimePort: ' + ingress.port + ', preferredPort: ' + ingress.port + ' }, cb);',
      'const shared=require(' + JSON.stringify(path.join(root,"hooks/shared-process")) + '),create=shared.createPidResolver; shared.createPidResolver=(...options)=>{const resolver=create(...options);return(...args)=>{const started=Date.now(),value=resolver(...args);require("fs").appendFileSync(' + JSON.stringify(path.join(output,"resolver-timing.jsonl")) + ',JSON.stringify({started,finished:Date.now(),context:args[0],home:require("os").homedir(),temp:require("os").tmpdir(),metadata:{stablePid:value.stablePid,agentPid:value.agentPid,pidChain:value.pidChain,cacheSource:value.cacheSource,skipReason:value.skipReason,attempted:value.attempted,snapshotOk:value.snapshotOk}})+"\\n");return value;};};',
      'const native = require(' + JSON.stringify(path.join(root, "hooks/codebuddy-native-interactions")) + ');',
      'const start = native.startNativeInteractionWorker; native.startNativeInteractionWorker = async (p, m, ...rest) => { const candidate = native.readNativeInteraction(p); if ('+JSON.stringify(duplicateStartHook)+' && p.hook_event_name==="SessionStart") { const fs=require("fs"), path=require("path"), barrier='+JSON.stringify(path.join(output,"start-hook-barrier"))+'; fs.mkdirSync(barrier,{recursive:true});fs.writeFileSync(path.join(barrier,String(process.pid)+".json"),JSON.stringify({pid:process.pid,ppid:process.ppid,sid:p.session_id,generation:p.generation_id,agentPid:m.agent_pid,sourcePid:m.source_pid})); const until=Date.now()+2000;while(fs.readdirSync(barrier).length<2 && Date.now()<until)await new Promise(resolve=>setTimeout(resolve,20));if(fs.readdirSync(barrier).length!==2)throw new Error("The two real host hooks did not meet at their barrier"); } const result = await start(p, m, ...rest); require("fs").appendFileSync(' + JSON.stringify(path.join(output, "worker-start.jsonl")) + ', JSON.stringify({ hookPid:process.pid,event:p.hook_event_name,sid: p.session_id, generation:p.generation_id, version: p.version, candidate: !!candidate, proxy: !!process.env.CODEBUDDY_SERVICE_PROXY_URL, result, chain: m.pid_chain, agentPid: m.agent_pid, sourcePid: m.source_pid }) + "\\n"); return result; };',
      'const bridge = native.bridgeNativeInteraction;',
      'const ide = require(' + JSON.stringify(path.join(root, "hooks/codebuddy-ide-native")) + '); const ideBridge = ide.bridgeIdeNative; ide.bridgeIdeNative = async (payload, metadata, opts) => ideBridge(payload, metadata, { ...opts, endpoint: ide.findIdeEndpoint(metadata, { trace: event => require("fs").appendFileSync(' + JSON.stringify(path.join(output, "ide-discovery.jsonl")) + ', JSON.stringify(event) + "\\n") }) });',
      'native.bridgeNativeInteraction = async (payload, metadata, opts) => { require("fs").appendFileSync(' + JSON.stringify(path.join(output,"bridge-entry.jsonl")) + ',JSON.stringify({pid:process.pid,sid:payload.session_id,event:payload.hook_event_name,version:payload.version,client:payload.client,proxy:!!process.env.CODEBUDDY_SERVICE_PROXY_URL})+"\\n"); const trace = event => require("fs").appendFileSync(' + JSON.stringify(path.join(output, "ide-discovery.jsonl")) + ', JSON.stringify(event) + "\\n"); const result = await bridge(payload, metadata, { ...opts, trace, requestFn: async (origin, pathname, options) => { if (' + JSON.stringify(gate) + ' === "disable-after-selection" && options?.body?.interaction_check)await new Promise(resolve=>setTimeout(resolve,500)); if (options?.body?.interaction_result) { await new Promise(resolve=>setTimeout(resolve,350)); if (' + JSON.stringify(receiptMode) + ' === "unknown") options={...options,body:{...options.body,interaction_result:"unknown"}}; } const r = await native.request(origin, pathname, options); require("fs").appendFileSync(' + JSON.stringify(path.join(output, "native-http.jsonl")) + ', JSON.stringify({ pathname, status: r.status, result:options?.body?.interaction_result,check:options?.body?.interaction_check===true,sid:options?.body?.session_id,tool:options?.body?.tool_use_id, body: pathname.includes("/reply") || pathname.endsWith("/live") ? r.text : undefined }) + "\\n"); return r; } }); require("fs").appendFileSync(' + JSON.stringify(path.join(output, "bridge-results.jsonl")) + ', JSON.stringify({ sid: payload.session_id, generation:payload.generation_id,result }) + "\\n"); return result; };',
    ].join("\n"));
    const settingsFile = path.join(output, "settings.json"); fs.writeFileSync(settingsFile, "{}");
    require("../../hooks/codebuddy-install").registerCodeBuddyHooks({ settingsPath: settingsFile,
      nodeBin: hookNode, port: ingress.port, permissionTarget: { mode: "local" }, silent: true });
    const settings = JSON.parse(fs.readFileSync(settingsFile));
    for (const groups of Object.values(settings.hooks)) for (const group of groups) for (const hook of group.hooks || []) {
      if (hook.type === "command") hook.command = '"' + hookNode + '" -r "' + preload + '" "' + path.join(root, "hooks/codebuddy-hook.js") + '"';
    }
    if(duplicateStartHook){
      const command=settings.hooks.SessionStart.flatMap(group=>group.hooks||[]).find(hook=>hook.type==="command");
      if(!command)throw new Error("No real SessionStart hook to duplicate");
      settings.hooks.SessionStart.push({matcher:"",hooks:[{...command}]});
    }
    fs.writeFileSync(settingsFile, JSON.stringify(settings));
    if(ideBin && ["ordinary","trust"].includes(scenario)){
      settings.permissions={ask:["Bash"]};
      const forceAsk=path.join(output,"force-ask.cjs");
      fs.writeFileSync(forceAsk,'process.stdin.resume();process.stdin.on("end",()=>process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"ask"}})));');
      settings.hooks.PreToolUse.push({matcher:"Bash",hooks:[{type:"command",command:'"'+hookNode+'" "'+forceAsk+'"'}]});
      fs.writeFileSync(settingsFile,JSON.stringify(settings));
      if(actualIdeProfile){
        const userSettings=path.join(actualIdeProfile,"User","settings.json");
        const current=JSON.parse(fs.readFileSync(userSettings,"utf8"));
        if(!fs.existsSync(path.join(output,"actual-profile-settings-before.json")))fs.copyFileSync(userSettings,path.join(output,"actual-profile-settings-before.json"));
        current["codingcopilot.sandboxEnabled"]=false;
        fs.writeFileSync(userSettings,JSON.stringify(current));
        report.actualSandboxDisabled=JSON.parse(fs.readFileSync(userSettings,"utf8"))["codingcopilot.sandboxEnabled"]===false;
      }
    }
    let step = 0;
    model = http.createServer((req, res) => {
      let raw = ""; req.on("data", chunk => raw += chunk);
      req.on("end", () => {
        let payload; try { payload = JSON.parse(raw); } catch { res.end("{}"); return; }
        report.modelCalls++;
        const messages = JSON.stringify(payload.messages || []);
        const hasTools = payload.tools?.some(tool => tool.function?.name === "AskUserQuestion");
        const runResults=payload.messages?.filter(message=>message.role==="tool" && String(message.tool_call_id||"").startsWith(runToolPrefix)) || [];
        const hasToolResult = runResults.length > 0;
        (report.modelRequests ||= []).push({ tools: payload.tools?.map(tool => tool.function?.name),
          roles: payload.messages?.map(message => message.role), hasTools, hasToolResult, step });
        if (hasToolResult && messages.includes("native custom") && messages.includes("中文")) report.modelObservedAnswer = true;
        if (hasToolResult && messages.includes("Add a rollback step")) report.modelObservedFeedback = true;
        if (["trust","ordinary"].includes(scenario) && runResults.length >= 2) report.twoToolResults = true;
        let tool;
        if (hasTools && !hasToolResult) {
          if (scenario === "question") tool = { name: "AskUserQuestion", input: { questions: [
            { question: "Which language?", header: "Language", multiSelect: false, options: [{ label: "中文", description: "Chinese" }, { label: "English", description: "English" }] },
            { question: "Which checks?", header: "Checks", multiSelect: true, options: [{ label: "Unit, tests", description: "One label containing a comma" }, { label: "UI", description: "UI tests" }] },
          ] } };
          else if (scenario.startsWith("plan")) {
            const text = payload.messages.map(message => typeof message.content === "string" ? message.content
              : Array.isArray(message.content) ? message.content.map(item=>item.text || "").join("\n") : "").join("\n");
            const planPaths=[...text.matchAll(/[A-Za-z]:[^\n<>]+?\.md/g)].map(match=>match[0]);
            const planPath = planPaths.find(file => path.resolve(file).toLowerCase().startsWith((config+path.sep).toLowerCase())
              && file.split(String.fromCharCode(92)).join("/").includes("/plans/"));
            const allText = payload.messages.map(message => typeof message.content === "string" ? message.content
              : Array.isArray(message.content) ? message.content.map(item=>item.text || "").join("\n") : "").join("\n");
            const advertisedPlan = [...allText.matchAll(/(?:[A-Za-z]:[^\n<>]+?|\/[^\s<>]+?)\.md/g)].map(match=>match[0])
              .find(file=>file.split(String.fromCharCode(92)).join("/").includes("/plans/"));
            const targetPlan = planPath || (ideBin ? advertisedPlan : null);
            report.planPathFound = !!targetPlan;
            if (!targetPlan) {
              report.planInstructions = messages.match(/.{0,150}plan.{0,220}/gi)?.slice(0,8);
              tool = { name: "ExitPlanMode", input: { allowedPrompts: [] } };
            } else tool = { name: "Write", input: { file_path: targetPlan,
              content: "## Clawd native plan\n\n1. Make the isolated change.\n2. Verify it.\n" } };
          }
          else tool = { name: "Bash", input: { command: scenario === "ordinary" ? "printf allowed > '"+allowFile.split(String.fromCharCode(92)).join("/")+"'" : "printf clawd-trust-one" } };
        } else if (hasTools && scenario.startsWith("plan") && hasToolResult && step === 1 && report.planPathFound) {
          tool = { name: "ExitPlanMode", input: { allowedPrompts: [] } };
        } else if (hasTools && scenario === "trust" && hasToolResult && step === 1) {
          tool = { name: "Bash", input: { command: "printf clawd-trust-two" } };
        } else if(hasTools && appExitAfterTrust && runResults.length===2 && step===2){
          tool={name:"AskUserQuestion",input:{questions:[{question:"Keep this native question pending for the private App exit check?",header:"Exit",options:[{label:"Continue",description:"Manual only"},{label:"Stop",description:"Manual only"}],multiSelect:false}]}};
        } else if (hasTools && scenario === "ordinary" && hasToolResult && step === 1) {
          tool={name:"Bash",input:{command:"printf denied > '"+denyFile.split(String.fromCharCode(92)).join("/")+"'"}};
        }
        if (tool?.name === "ExitPlanMode" && !payload.tools?.some(item => item.function?.name === "ExitPlanMode")
          && payload.tools?.some(item => item.function?.name === "DeferExecuteTool")) {
          tool = { name: "DeferExecuteTool", input: { toolName: "ExitPlanMode", params: tool.input } };
        }
        const message = tool ? { role: "assistant", content: null, tool_calls: [{ id: runToolPrefix + ++step,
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
    if(ideAttachPid){
      const projectConfig=path.join(workspace,".codebuddy");fs.mkdirSync(projectConfig,{recursive:true});
      fs.copyFileSync(path.join(config,"models.json"),path.join(projectConfig,"models.json"));
      fs.copyFileSync(settingsFile,path.join(projectConfig,"settings.json"));
      report.actualProjectAsk=JSON.parse(fs.readFileSync(path.join(projectConfig,"settings.json"),"utf8")).permissions?.ask?.includes("Bash")===true;
      if(scenario.startsWith("plan")){
        const productFile=path.join(path.dirname(ideBin),"resources/app/extensions/genie/product.json");
        const product=JSON.parse(fs.readFileSync(productFile,"utf8"));
        const cliAgent=product.agents.find(agent=>agent.name==="cli");
        fs.writeFileSync(path.join(projectConfig,"product.json"),JSON.stringify({agents:[{...cliAgent,tools:[...cliAgent.tools,"EnterPlanMode","ExitPlanMode"]}],mergeStrategy:"smartMerge"}));
      }
      await new Promise(resolve=>setTimeout(resolve,2200));
    }
    const argv = [arg("--codebuddy-bin", "codebuddy"), "--setting-sources", "", "--settings", settingsFile,
      "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--session-id", sid,
      "--tools", "AskUserQuestion,ExitPlanMode,Bash,Write", "--model", "custom-local:fixture-model",
      ...(scenario.startsWith("plan") ? ["--permission-mode", "plan"] : []), "Run the isolated Clawd native " + scenario + " smoke."];
    const env = { ...process.env, DISABLE_AUTOUPDATER: "1", USERPROFILE: privateHome, CODEBUDDY_CONFIG_DIR: config, CODEBUDDY_REMOTE_CONFIG_DISABLED: "1",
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
        const appRoot = path.join(path.dirname(ideBin), "resources", "app");
        const product = JSON.parse(fs.readFileSync(path.join(appRoot, "extensions/genie/product.json"), "utf8"));
        const agent = product.agents.find(item => item.name === "cli");
        fs.writeFileSync(fragment, JSON.stringify({ agents: [{ ...agent,
          tools: [...agent.tools, "EnterPlanMode", "ExitPlanMode"] }], mergeStrategy: "smartMerge" }));
        env.ACC_PRODUCT_CONFIG_PATH = fragment;
      }
      const ideProfile = path.join(output, "ide-profile"), user = path.join(ideProfile, "User");
      if (ideProfileTemplate) fs.cpSync(path.join(ideProfileTemplate,"User"),user,{recursive:true});
      fs.mkdirSync(user, { recursive: true });
      fs.writeFileSync(path.join(user, "settings.json"), JSON.stringify({
        "workbench.startupEditor": "none", "security.workspace.trust.enabled": false,
        "extensions.autoUpdate": false, "extensions.autoCheckUpdates": false, "update.mode": "none",
        "codingcopilot.enableAcpTransportLog": true, "telemetry.telemetryLevel": "off", "locale": "en",
        ...(["ordinary","trust"].includes(scenario) ? { "codingcopilot.sandboxEnabled": false } : {}),
      }));
      if(!ideAttachPid) child = spawn(ideBin, ["--new-window", "--user-data-dir", ideProfile,
        "--extensions-dir", path.join(output, "ide-extensions"), "--skip-welcome", "--skip-release-notes", workspace],
      { cwd: workspace, env, stdio: ["ignore", "pipe", "pipe"] });
      if(ideAttachPid){
        const {EventEmitter}=require("node:events"); child=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.pid=ideAttachPid;child.exitCode=null;child.signalCode=null;
        child.requestExit=()=>{
          if(!closeTestIde){child.exitCode=0;child.emit("close",0,null);return;}
          try{closeOwnedIdeWindow(ideAttachPid,actualIdeProfile,{image:ideOwner.ExecutablePath,birth:ideOwner.birth,windowId:ideWindowId});}
          catch(error){report.cleanupWarning=error.message;report.cleanupStack=error.stack;child.exitCode=1;child.emit("close",1,null);return;}
          if(!ownedIdeExitTimer)ownedIdeExitTimer=setInterval(()=>{try{process.kill(ideAttachPid,0);}catch(error){if(error.code==="ESRCH"){clearInterval(ownedIdeExitTimer);ownedIdeExitTimer=null;report.actualIdeExited=true;child.exitCode=0;child.emit("close",0,null);}}},100);
        };
        report.attachedExistingTestIde=true;
      } else child.requestExit = () => {
        try { closeOwnedIdeWindow(child.pid, ideProfile); }
        catch(error) { report.cleanupWarning = error.message; }
      };
      report.idePid = child.pid;
      // The unique test workspace is used only to find this newly launched
      // profile's published endpoint. Production selection remains PID-chain
      // based and never scans by directory.
      const registry = path.join(os.homedir(), ".codebuddy", "ide-acp");
      for (let attempt = 0; attempt < 150 && !ideBridge; attempt++) {
        for (const filename of fs.existsSync(registry) ? fs.readdirSync(registry) : []) {
          try {
            const endpoint = JSON.parse(fs.readFileSync(path.join(registry, filename)));
            if ((ideAttachRegistryPid && endpoint.pid!==ideAttachRegistryPid) || path.resolve(endpoint.cwd||"").toLowerCase() !== path.resolve(workspace).toLowerCase()
              || !endpoint.pid || typeof endpoint.socket !== "string" || !endpoint.socket.startsWith("\\\\.\\pipe\\codebuddy-cli-bridge-")) continue;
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
      const created = ideExistingSid ? {conversationId:ideExistingSid} : await ideBridge.rpc("conversation/create", {});
      if (!created?.conversationId) throw new Error("The IDE did not create its test conversation");
      sid = created.conversationId; report.sessionId = sid;
      if(workspaceLease){workspaceLease.sid=sid;fs.writeFileSync(path.join(workspaceLease.dir,"owner.json"),JSON.stringify(workspaceLease));}
      const available = await ideBridge.rpc("config/get", { conversationId: sid });
      report.ideConfigKeys = Object.keys(available || {});
      report.ideAvailable = available;
      await ideBridge.rpc("config/set", { conversationId: sid, patch: {
        modelId: "custom-local:fixture-model", mode: scenario.startsWith("plan") ? "plan" : "craft" } });
      report.ideEffectiveConfig=(await ideBridge.rpc("config/get",{conversationId:sid})).config;
      ideSubscription = (await ideBridge.rpc("conversation/attach", { conversationId: sid })).subscriptionId;
      const submitted = await ideBridge.rpc("prompt/submit", { conversationId: sid,
        prompt: "Run the isolated Clawd native " + scenario + " smoke." }, 15000);
      report.idePromptAccepted = !!submitted;
    } else {
      const pty = require(ptyModule);
      const { EventEmitter } = require("node:events");
      const terminalOwner = pty.spawn(argv[0], argv.slice(1), { cwd: workspace, env, name: "xterm-256color", cols: 120, rows: 40, useConpty: true });
      const events = new EventEmitter(); events.stdout = new EventEmitter(); events.stderr = new EventEmitter();
      events.stdin = { write: text => terminalOwner.write(text) };
      Object.defineProperty(events,"pid",{get:()=>terminalOwner.pid}); events.exitCode = null; events.signalCode = null;
      events.requestExit = () => terminalOwner.write("/exit\r");
      let ownedBirth;
      events.stopOnlyOwnedChild = () => {
        const taskPid=terminalOwner.pid;
        const script='$p=Get-CimInstance Win32_Process -Filter "ProcessId='+taskPid+'"; if(!$p){return}; $p|Select-Object ProcessId,ParentProcessId,CreationDate,ExecutablePath,CommandLine|ConvertTo-Json -Compress';
        const raw=execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-EncodedCommand",Buffer.from(script,"utf16le").toString("base64")],{encoding:"utf8",windowsHide:true});
        if(!raw.trim())return;
        const own=JSON.parse(raw);
        if (!own.CommandLine.includes(sid) || !own.CommandLine.includes(settingsFile)
          || path.resolve(own.ExecutablePath)!==path.resolve(argv[0]) || !ownedBirth
          || own.CreationDate !== ownedBirth.CreationDate || own.ParentProcessId !== ownedBirth.ParentProcessId) {
          throw new Error("Test-owned CLI changed before cleanup");
        }
        process.kill(taskPid); report.controlledCliTermination=true;
      };
      const birthTimer=setInterval(()=>{
        if(!terminalOwner.pid)return;
        const raw=execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-Command","Get-CimInstance Win32_Process -Filter \"ProcessId="+terminalOwner.pid+"\" | Select-Object ProcessId,ParentProcessId,CreationDate | ConvertTo-Json -Compress"],{encoding:"utf8",windowsHide:true});
        ownedBirth=JSON.parse(raw);clearInterval(birthTimer);
      },100);
      terminalOwner.onData(data => { report.cliPid=terminalOwner.pid; events.stdout.emit("data", Buffer.from(data)); });
      terminalOwner.onExit(value => { events.exitCode = value.exitCode; events.emit("close", value.exitCode, null); });
      report.cliPid = events.pid; report.terminal = "ConPTY"; child = events;
    }
    const capture = chunk => {
      const text = chunk.toString(); terminal += text; fs.appendFileSync(path.join(output, "terminal.log"), text);
      if (!trustedWorkspace && terminal.includes("Trust folder only")) { trustedWorkspace = true; child.stdin.write("\r"); }
      if (!ideBin && !exitSent && terminal.includes("Clawd native smoke complete.") && report.decisions.length) {
        // Raw TUI input can treat several control bytes in one write as a
        // paste. Send the slash command and Enter in separate events instead.
        exitSent = true; setTimeout(() => { child.stdin.write("/exit");
          setTimeout(() => child.stdin.write("\r"), 200); }, 1200);
        setTimeout(()=>{if(child.exitCode===null){try{child.stopOnlyOwnedChild?.();}catch(error){report.cleanupWarning=error.message;}}},4500);
      }
    };
    child.stdout.on("data", capture); child.stderr.on("data", capture);
    const acted = new Set();
    let gateSettled = false;
    const pendingNativePayload=()=>{
      const file=path.join(output,"hook-events.jsonl");if(!fs.existsSync(file))return null;
      for(const line of fs.readFileSync(file,"utf8").split("\n").filter(Boolean)){
        let value;try{value=JSON.parse(line);}catch{continue;}
        const payload={session_id:value.sid,generation_id:value.generation,transcript_path:value.transcript};
        if(value.sid===sid && require("../../hooks/codebuddy-native-interactions").readNativeInteraction(payload))return payload;
      }
      return null;
    };
    checkTimer = setInterval(() => {
      if(gate && !ideBin && !gateSettled && ["dnd","disabled","bubbles-disabled","agent-permissions-disabled"].includes(gate)
        && pendingNativePayload()){
        gateSettled=true;setTimeout(()=>{
          report.nativePendingBeforeCleanup=!!pendingNativePayload() && !report.modelObservedAnswer;
          report.cardsBeforeCleanup=ingress.permission.pendingPermissions.filter(entry=>entry.rawSessionId===sid).length;
          try{child.stopOnlyOwnedChild?.();}catch(error){report.cleanupWarning=error.message;}
        },1500);
      }
      if (!ideBin && report.decisions.length && report.states.some(item=>item.event === "Stop") && !exitSent
        && (scenario !== "question" || report.modelObservedAnswer) && (scenario !== "plan-feedback" || report.modelObservedFeedback)) {
        exitSent=true; setTimeout(()=>{child.stdin.write("/exit");setTimeout(()=>child.stdin.write("\r"),200);},800);
        setTimeout(()=>{if(child.exitCode===null){try{child.stopOnlyOwnedChild?.();}catch(error){report.cleanupWarning=error.message;}}},4500);
      }
      if (ideBin && report.decisions.length && report.states.some(item => item.event === "Stop")
        && fs.existsSync(path.join(output,"bridge-results.jsonl"))
        && fs.readFileSync(path.join(output,"bridge-results.jsonl"),"utf8").split("\n").filter(Boolean).map(line=>JSON.parse(line)).some(value=>value.sid===sid && value.result===true)
        && !exitSent && (scenario !== "question" || report.modelObservedAnswer)
        && (scenario !== "plan-feedback" || report.modelObservedFeedback)) {
        exitSent = true;
        setTimeout(async () => {
          if (ideSubscription && !ideBridge.closed) {
            try { await ideBridge.rpc("conversation/detach", { subscriptionId: ideSubscription }); } catch {}
            ideSubscription = null;
          }
          child.requestExit?.();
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
        if(gate && !["dnd","disabled","bubbles-disabled","agent-permissions-disabled"].includes(gate)){
          if(gate === "disable-after-selection"){
            const task=async()=>{await actThroughRenderer(entry);agentEnabled=false;ingress.permission.dismissPermissionsByAgent("codebuddy");report.nativePendingBeforeCleanup=!report.modelObservedAnswer;setTimeout(()=>{try{child.stopOnlyOwnedChild?.();}catch(error){report.cleanupWarning=error.message;}},1800);};
            runUiTask(task());continue;
          }
          const task=async()=>{await captureUi(entry,"gate-before.png");
            if(gate === "handoff" || gate === "cancel"){
              ingress.permission.handleDecide({sender:render?entry.bubble.webContents:{__window:entry.bubble}},gate==="handoff"?"deny-and-focus":"deny");
              report.decisions.push({action:gate,via:"permission-owner"});
            }
            report.cardsBeforeCleanup=ingress.permission.pendingPermissions.filter(item=>item.rawSessionId===sid).length;
            report.nativePendingBeforeCleanup=!report.modelObservedAnswer;
            setTimeout(()=>{try{child.stopOnlyOwnedChild?.();}catch(error){report.cleanupWarning=error.message;}},1000);
          };
          runUiTask(task());continue;
        }
        if (!render && coordinator.getRecordForEntry(entry)?.mode === "auto-tools" && coordinator.resolveIfAllowed(entry)) {
          report.cards.pop(); continue;
        }
        if (render) { runUiTask(actThroughRenderer(entry)); continue; }
        if (scenario === "trust" && entry.interaction?.intent === "tool-approval") {
          requestTrust(entry).catch(() => {});
        } else {
          const action = scenario === "ordinary" ? (entry.toolUseId.endsWith("_call_1")?"allow":"deny") : entry.toolName === "AskUserQuestion" ? { type: "elicitation-submit", answers: { 0: ["中文"], 1: ["Unit, tests", "UI", "native custom"] } }
            : scenario === "plan-feedback" ? { type: "plan-feedback", feedback: "Add a rollback step" } : "allow";
          ingress.permission.handleDecide({ sender: { __window: entry.bubble } }, action);
          report.decisions.push({ action: typeof action === "string" ? action : action.type });
        }
      }
    }, 50);
    deadline = setTimeout(() => { report.timedOut = true; child.requestExit?.();
      if(!ideBin){setTimeout(()=>{try{child.stopOnlyOwnedChild?.();}catch(error){report.cleanupWarning=error.message;}},1000);}
    }, 55000);
    let closeDeadline;
    report.exit = await Promise.race([once(child, "close"), new Promise(resolve => { closeDeadline=setTimeout(() => { report.timedOut = true; resolve([null, "timeout-preserved"]); }, 60000); })]);
    clearTimeout(closeDeadline); clearTimeout(deadline); deadline = null;
    await Promise.allSettled([...uiTasks]);
    await new Promise(resolve => setTimeout(resolve, 500));
    for(let i=0;i<70;i++){
      const pending=nativeClaimSnapshot();state.cleanStaleSessions();
      if(pending.owners===0 && pending.ready===0)break;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    report.claimsAfterExit=nativeClaimSnapshot();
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
    if(duplicateStartHook){
      const hookFile=path.join(output,"worker-start.jsonl"),barrier=path.join(output,"start-hook-barrier");
      report.doubleHookRecords=fs.existsSync(barrier)?fs.readdirSync(barrier).map(file=>JSON.parse(fs.readFileSync(path.join(barrier,file),"utf8"))):[];
      report.doubleHookStarts=fs.existsSync(hookFile)?fs.readFileSync(hookFile,"utf8").split("\n").filter(Boolean).map(line=>JSON.parse(line)).filter(value=>value.event==="SessionStart" && value.sid===sid):[];
      report.doubleHookDedupe=report.doubleHookRecords.length===2 && report.doubleHookStarts.length===2
        && new Set(report.doubleHookStarts.map(value=>value.hookPid)).size===2
        && report.doubleHookStarts.filter(value=>value.result===true).length===1
        && report.doubleHookStarts.every(value=>value.agentPid>0 && value.sourcePid>0)
        && report.nativeResults.filter(value=>value.sid===sid && value.result===true).length===1;
    }
    report.completed = !report.uiError && !report.cleanupWarning && report.remainingCards === 0 && report.decisions.length > 0
      && (scenario === "question" ? report.modelObservedAnswer
        : scenario === "plan-feedback" ? report.modelObservedFeedback
        : scenario === "trust" ? report.trustApplied && report.twoToolResults
        : scenario === "ordinary" ? report.twoToolResults && fs.existsSync(allowFile) && !fs.existsSync(denyFile)
        : report.nativeResults.some(result => result.result));
    if (render && !["trust","ordinary"].includes(scenario)) report.completed &&= !!report.ui.sending
      && (receiptMode !== "unknown" || !!report.ui.unconfirmed);
    if (scenario === "trust") report.followupAutoApproved = report.trustApplied && report.twoToolResults
      && report.cards.filter(card=>card.tool==="Bash").length === 1 && report.decisions.length === 1
      && (appExitAfterTrust ? report.appExitPendingQuestion===true : report.cards.length===1);
    if (scenario === "trust") report.completed &&= report.followupAutoApproved;
    report.cleanExit = !report.timedOut && ((report.attachedExistingTestIde && report.remainingCards===0 && report.grantsAfterExit===0)
      || report.sessionEnded || (report.controlledCliTermination && report.nativeProcessExited
      && !report.sessionTrustEligibleAfterExit && report.remainingCards===0 && report.grantsAfterExit===0) || (!!ideBin && report.nativeProcessExited
      && !report.sessionTrustEligibleAfterExit && report.remainingCards === 0 && report.grantsAfterExit === 0));
    report.completed &&= report.cleanExit;
    if(duplicateStartHook)report.completed &&= report.doubleHookDedupe===true;
    if(appExitAfterTrust)report.completed &&= report.actualIdeExited===true && report.grantsBeforeAppExit===1
      && report.cardsBeforeAppExit===1 && report.grantsAfterExit===0 && report.claimsAfterExit.owners===0
      && report.claimsAfterExit.ready===0 && !report.modelObservedAnswer;
    if(gate) report.completed = !report.uiError && !report.cleanupWarning && report.cleanExit
      && report.nativePendingBeforeCleanup && !report.modelObservedAnswer && report.remainingCards===0 && report.grantsAfterExit===0
      && (!["dnd","disabled","bubbles-disabled","agent-permissions-disabled"].includes(gate) || report.cardsBeforeCleanup===0);
    fs.writeFileSync(path.join(output, "report.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ output, ...report }));
    if (!report.completed) process.exitCode = 1;
  } catch (error) {
    report.failure = error.message;
    report.failureStack=error.stack;
    fs.writeFileSync(path.join(output, "report.json"), JSON.stringify(report, null, 2));
    throw error;
  } finally {
    if (deadline) clearTimeout(deadline); if (checkTimer) clearInterval(checkTimer);
    if(ownedIdeExitTimer)clearInterval(ownedIdeExitTimer);
    if (child && child.exitCode === null && child.signalCode === null) child.requestExit?.();
    ideBridge?.close();
    confirmationRuntime?.dispose();
    ipcRegistration?.dispose();
    if (ingress) await ingress.close(); state.cleanup();
    require("../../hooks/server-config").clearRuntimeConfig(runtimePath,{ownerPid:process.pid});
    if (model) { model.closeAllConnections(); model.close(); }
    if(workspaceLease){
      const file=path.join(workspaceLease.dir,"owner.json");
      try{const current=JSON.parse(fs.readFileSync(file,"utf8"));if(current.pid===process.pid && current.token===workspaceLease.token && current.output===output){fs.unlinkSync(file);fs.rmdirSync(workspaceLease.dir);}}catch{}
    }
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
