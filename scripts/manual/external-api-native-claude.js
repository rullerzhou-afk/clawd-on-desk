"use strict";

// Native Claude Code smoke. The deterministic loopback provider chooses two
// tool calls; the real CLI runs its hooks and receives the external decisions.
// No provider credentials, paid API calls, or production settings are used.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { WebSocket } = require("ws");
const { ExternalSessionClient } = require("../../src/network/external-session-client");
const { makeSessionKey } = require("../../src/session-key");

async function wait(predicate, message, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

async function main() {
  const fixtureDir = process.env.CLAWD_EXTERNAL_API_QA_DIR;
  const binary = process.env.CLAWD_NATIVE_CLAUDE_BINARY;
  assert.ok(fixtureDir && path.isAbsolute(fixtureDir) && binary && path.isAbsolute(binary));
  const info = JSON.parse(fs.readFileSync(path.join(fixtureDir, "fixture-info.json"), "utf8"));
  const runDir = fs.mkdtempSync(path.join(fixtureDir, "native-claude-"));
  const token = JSON.parse(fs.readFileSync(info.clientTokenPath || info.tokenPath, "utf8")).token;
  const interactionSmoke = process.env.CLAWD_EXTERNAL_API_INTERACTION_SMOKE === "1";
  const report = { harness: "Claude Code native CLI", provider: "deterministic loopback fixture", realProvider: false,
    allow: null, deny: null, completion: false, events: [], interactionSmoke,
    questionAnswered: false, planFeedback: false, planAccepted: false, answerObservedByNative: false, feedbackObservedByNative: false };
  const workdir = path.join(runDir, "native-claude-workspace"); fs.mkdirSync(workdir, { recursive: true });
  const proofPaths = [path.join(workdir, "allow-proof.txt"), path.join(workdir, "deny-proof.txt")];
  assert.ok(proofPaths.every(file => !fs.existsSync(file)), "use a fresh directory for native smoke");
  const submitted = new Set();
  const eventsPath = path.join(runDir, "native-hook-events.jsonl");
  let nativeSessionId = null;
  let approvals = 0;
  let modelCalls = 0;
  let planReplies = 0, interactionStage = 0;
  const client = new ExternalSessionClient({ url: `ws://127.0.0.1:${info.apiPort}/api/v1/ws`, token, WebSocket,
    onState(state) {
      if (!state) return;
      if (!nativeSessionId && fs.existsSync(eventsPath)) {
        const first = fs.readFileSync(eventsPath, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))
          .find(event => event.event === "SessionStart");
        if (first?.sessionId) nativeSessionId = makeSessionKey({ rawSessionId: first.sessionId });
      }
      for (const permission of state.permissions) {
        if (permission.sessionId !== nativeSessionId || submitted.has(permission.requestId)) continue;
        if (interactionSmoke && permission.kind === "human-question" && permission.actions.includes("answer")) {
          submitted.add(permission.requestId);
          const answers = Object.fromEntries(permission.questions.map((question, index) => [question.id,
            { optionIds: question.multiSelect ? question.options.map(option => option.id) : [question.options[0].id],
              ...(index === 1 && question.allowOther ? { other: "Native custom answer" } : {}) }]));
          client.command("permission.answer", { requestId: permission.requestId, answers }).then(result => {
            report.questionAnswered = result.status === "applied";
          }).catch(error => { report.error = error.message; });
          continue;
        }
        if (interactionSmoke && permission.kind === "plan-review") {
          submitted.add(permission.requestId); const feedback = planReplies++ === 0;
          client.command("permission.reviewPlan", { requestId: permission.requestId, decision: feedback ? "feedback" : "accept",
            ...(feedback ? { feedback: "Native plan revision verified." } : {}) }).then(result => {
            if (feedback) report.planFeedback = result.status === "applied"; else report.planAccepted = result.status === "applied";
          }).catch(error => { report.error = error.message; });
          continue;
        }
        if (permission.toolName !== "Bash") continue;
        submitted.add(permission.requestId);
        const decision = approvals++ === 0 ? "allow" : "deny";
        client.command("permission.decide", { requestId: permission.requestId, decision }).then(result => {
          report[decision] = { commandStatus: result.status, requestId: permission.requestId };
        }).catch(error => { report.error = error.message; });
      }
    },
  });
  client.connect(); await wait(() => client.data, "API connection missing");
  const model = http.createServer((req, res) => {
    let body = ""; req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      let input = {}; try { input = JSON.parse(body); } catch {}
      if (req.url.includes("count_tokens")) { res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"input_tokens":100}'); return; }
      if (!req.url.includes("/messages")) { res.writeHead(200, { "Content-Type": "application/json" }); res.end('{}'); return; }
      modelCalls += 1;
      const resultIds = (input.messages || []).flatMap(message => Array.isArray(message.content) ? message.content : [])
        .filter(block => block.type === "tool_result").map(block => block.tool_use_id);
      // Native startup/title requests can precede the main turn. Determine
      // phase from that turn's real tool results rather than request count.
      for (const id of resultIds) if (/^toolu_interaction_[0-4]$/.test(id)) interactionStage = Math.max(interactionStage, Number(id.at(-1)) + 1);
      const phase = interactionSmoke ? interactionStage : resultIds.includes("toolu_native_1") ? 2 : resultIds.includes("toolu_native_0") ? 1 : 0;
      const offersTools = Array.isArray(input.tools) && input.tools.some(tool => ["Bash", "AskUserQuestion", "ExitPlanMode"].includes(tool.name));
      const serializedMessages = JSON.stringify(input.messages || []);
      if (interactionSmoke && resultIds.includes("toolu_interaction_0") && serializedMessages.includes("中文") && serializedMessages.includes("Native custom answer")) report.answerObservedByNative = true;
      if (interactionSmoke && serializedMessages.includes("Native plan revision verified.")) report.feedbackObservedByNative = true;
      const bashPhase = interactionSmoke ? phase - 3 : phase;
      const command = bashPhase === 0 ? `printf 'external-allow-ok\n' > '${proofPaths[0]}'` : `printf 'must-not-execute\n' > '${proofPaths[1]}'`;
      let block = offersTools && (interactionSmoke ? phase >= 3 && phase < 5 : phase < 2) ? { type: "tool_use", id: interactionSmoke ? `toolu_interaction_${phase}` : `toolu_native_${phase}`, name: "Bash",
        input: { command, description: bashPhase === 0 ? "Create the isolated Allow proof file" : "Create the isolated Deny proof file" } }
        : { type: "text", text: "Native Clawd API smoke complete." };
      if (interactionSmoke && offersTools && phase === 0) block = { type: "tool_use", id: "toolu_interaction_0", name: "AskUserQuestion",
        input: { questions: [
          { header: "Language", question: "Which language should the fixture use?", multiSelect: false,
            options: [{ label: "中文", description: "Chinese" }, { label: "English", description: "English" }] },
          { header: "Checks", question: "Which checks should run?", multiSelect: true,
            options: [{ label: "Unit", description: "Unit tests" }, { label: "UI", description: "UI tests" }] },
        ] } };
      if (interactionSmoke && offersTools && (phase === 1 || phase === 2)) block = { type: "tool_use", id: `toolu_interaction_${phase}`, name: "ExitPlanMode",
        input: { allowedPrompts: [{ tool: "Bash", prompt: "run isolated fixture checks" }], plan: "# Native plan\n\nRun the local Allow and Deny proof commands." } };
      const stopReason = block.type === "tool_use" ? "tool_use" : "end_turn";
      const message = { id: `msg_native_${phase}`, type: "message", role: "assistant", model: "claude-sonnet-4-5-20250929",
        content: [block], stop_reason: stopReason, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 30 } };
      if (!input.stream) { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(message)); return; }
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      event("message_start", { message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 0 } } });
      event("content_block_start", { index: 0, content_block: block.type === "tool_use" ? { ...block, input: {} } : { type: "text", text: "" } });
      event("content_block_delta", { index: 0, delta: block.type === "tool_use" ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) } : { type: "text_delta", text: block.text } });
      event("content_block_stop", { index: 0 });
      event("message_delta", { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 30 } });
      event("message_stop", {}); res.end();
    });
  });
  model.listen(0, "127.0.0.1"); await once(model, "listening");
  const hookFile = path.join(runDir, "native-state-hook.cjs");
  fs.writeFileSync(hookFile, `const fs=require('node:fs'),http=require('node:http');let raw='';
process.stdin.setEncoding('utf8');process.stdin.on('data',c=>raw+=c);process.stdin.on('end',()=>{
let p;try{p=JSON.parse(raw)}catch{process.exit(0)};const event=p.hook_event_name;
fs.appendFileSync(${JSON.stringify(eventsPath)},JSON.stringify({event,sessionId:p.session_id,toolName:p.tool_name,toolUseId:p.tool_use_id})+'\\n');
const mapping={SessionStart:'idle',UserPromptSubmit:'thinking',PreToolUse:'working',PostToolUse:'working',PostToolUseFailure:'error',Stop:'attention',SessionEnd:'sleeping'};
if(!mapping[event])process.exit(0);
const shared=require(${JSON.stringify(path.resolve(__dirname,"../../hooks/shared-process.js"))});
const clawd=require(${JSON.stringify(path.resolve(__dirname,"../../hooks/clawd-hook.js"))});
const resolver=shared.createPidResolver({agentNames:{mac:new Set(['claude','claude.exe']),win:new Set(['claude.exe'])},platformConfig:shared.getPlatformConfig(),headlessCheck:clawd.isClaudeHeadlessCommandLine});
const body=JSON.stringify(clawd.buildStateBody(event,p,resolver));
const r=http.request({host:'127.0.0.1',port:${info.hookPort},path:'/state',method:'POST',headers:{'Content-Type':'application/json'}},res=>{res.resume();res.on('end',()=>process.exit(0))});r.on('error',()=>process.exit(0));r.setTimeout(1000,()=>r.destroy());r.end(body);});`);
  const hooks = {};
  for (const event of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "Stop", "SessionEnd"]) {
    hooks[event] = [{ matcher: "", hooks: [{ type: "command", command: `"${process.execPath}" "${hookFile}"`, timeout: 5 }] }];
  }
  hooks.PermissionRequest = [{ matcher: "", hooks: [{ type: "http", url: `http://127.0.0.1:${info.hookPort}/permission`, timeout: 30 }] }];
  const configFile = path.join(runDir, "native-claude-settings.json");
  fs.writeFileSync(configFile, JSON.stringify({ hooks, permissions: { defaultMode: "manual" } }));
  const configDir = path.join(runDir, "native-claude-config"); fs.mkdirSync(configDir, { recursive: true });
  // These records are the native CLI's own verified first-run/trust shape.
  // They apply only to this new fixture directory and the fake local key.
  fs.writeFileSync(path.join(configDir, "settings.json"), JSON.stringify({ theme: "dark" }));
  fs.writeFileSync(path.join(configDir, ".claude.json"), JSON.stringify({
    hasCompletedOnboarding: true,
    customApiKeyResponses: { approved: ["sk-local-fixture-only".slice(-20)], rejected: [] },
    projects: { [workdir]: { allowedTools: [], mcpContextUris: [], mcpServers: {},
      enabledMcpjsonServers: [], disabledMcpjsonServers: [], hasTrustDialogAccepted: true } },
  }));
  const args = [binary, "--setting-sources", "", "--settings", configFile, "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
    "--disable-slash-commands", "--tools", interactionSmoke ? "Bash,AskUserQuestion,ExitPlanMode" : "Bash", "--model", "claude-sonnet-4-5-20250929", "--permission-mode", interactionSmoke ? "plan" : "manual",
    "Execute the two isolated smoke commands supplied by the server, then stop."];
  const env = { ...process.env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.address().port}`, ANTHROPIC_API_KEY: "sk-local-fixture-only",
    CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", DISABLE_AUTOUPDATER: "1" };
  const runner = path.join(runDir, "native-pty-runner.py");
  // Keeping a real PTY avoids bypassing the headless approval gate.
  fs.writeFileSync(runner, `import os,sys,pty,subprocess,select,json,fcntl,termios,struct,signal
args=json.loads(sys.argv[1]);master,slave=pty.openpty();fcntl.ioctl(slave,termios.TIOCSWINSZ,struct.pack('HHHH',40,120,0,0))
p=subprocess.Popen(args,stdin=slave,stdout=slave,stderr=slave);os.close(slave)
signal.signal(signal.SIGTERM,lambda *_:p.terminate())
while p.poll() is None:
 r,_,_=select.select([master,sys.stdin],[],[],0.2)
 if master in r:
  try:data=os.read(master,65536)
  except OSError:break
  if data:sys.stdout.buffer.write(data);sys.stdout.buffer.flush()
 if sys.stdin in r:
  data=os.read(sys.stdin.fileno(),4096)
  if data:os.write(master,data)
sys.exit(p.wait())
`);
  const terminal = spawn("python3", [runner, JSON.stringify(args)], { cwd: workdir, env, stdio: ["pipe", "pipe", "pipe"] });
  const out = fs.createWriteStream(path.join(runDir, "native-claude-terminal.log"));
  let tail = "";
  const capture = chunk => {
    out.write(chunk); tail = (tail + chunk.toString()).slice(-6000);
  };
  terminal.stdout.on("data", capture); terminal.stderr.on("data", capture);
  let released = false;
  const control = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/key") terminal.stdin.write(url.searchParams.get("text") || "\r");
    if (url.pathname === "/release") released = true;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ modelCalls, approvals, nativeSessionId, completed: report.completion,
      terminalTail: tail.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "") }));
  });
  control.listen(0, "127.0.0.1"); await once(control, "listening");
  fs.writeFileSync(path.join(fixtureDir, "native-control.json"), JSON.stringify({ port: control.address().port, runDir }));
  const exit = once(terminal, "close");
  try {
    await wait(() => {
      if (terminal.exitCode !== null) throw new Error("Native CLI exited before completion: " + terminal.exitCode);
      if (fs.existsSync(eventsPath)) report.events = fs.readFileSync(eventsPath, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
      return report.events.some(event => event.event === "Stop");
    }, "native Claude did not complete; inspect terminal evidence", 600000);
    assert.equal(approvals, 2); assert.equal(report.allow?.commandStatus, "applied"); assert.equal(report.deny?.commandStatus, "applied");
    if (interactionSmoke) {
      assert.equal(report.questionAnswered, true); assert.equal(report.planFeedback, true); assert.equal(report.planAccepted, true);
      assert.equal(report.answerObservedByNative, true); assert.equal(report.feedbackObservedByNative, true);
    }
    assert.equal(fs.readFileSync(proofPaths[0], "utf8"), "external-allow-ok\n"); assert.ok(!fs.existsSync(proofPaths[1]));
    report.allow.fileCreated = true; report.deny.fileAbsent = true; report.completion = true;
    if (process.env.CLAWD_NATIVE_CLAUDE_HOLD === "1") {
      fs.writeFileSync(path.join(runDir, "native-claude-smoke.json"), JSON.stringify(report, null, 2));
      await wait(() => released, "focus verification did not release the fixture", 600000);
    }
    terminal.stdin.write("/exit\r");
    await Promise.race([exit, new Promise(resolve => setTimeout(resolve, 3000))]);
  } catch (error) { report.error = error.message; throw error; }
  finally {
    // Only the child spawned by this fixture is terminated; never a user's CLI.
    if (terminal.exitCode === null) terminal.kill("SIGTERM");
    client.close(); model.closeAllConnections(); await new Promise(resolve => model.close(resolve));
    control.close(); out.end(); fs.writeFileSync(path.join(runDir, "native-claude-smoke.json"), JSON.stringify(report, null, 2));
  }
  console.log(JSON.stringify({ status: "passed", harness: report.harness, realProvider: false, allow: true, deny: true,
    interactionSmoke, questionAnswered: report.questionAnswered, planFeedback: report.planFeedback, planAccepted: report.planAccepted }));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
