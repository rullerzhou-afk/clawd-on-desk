"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { discoverClawdPort, CLAWD_SERVER_HEADER, CLAWD_SERVER_ID } = require("./server-config");
const { PROTOCOL, ROUTE, SESSION_RE, TURN_RE, MAX_BODY_BYTES,
  NATIVE_TOOL_APPROVAL_NAMES, supportedVersion, unwrapDeferredTool, sameNativeInteraction,
  validateNativeDecision, authorizeNativeDecision } = require("./codebuddy-native-wire");
const { bridgeIdeNative } = require("./codebuddy-ide-native");
const { withNativeFile } = require("./codebuddy-native-file");
const workerClaims = require("./codebuddy-native-worker-claims");
const MAX_TRANSCRIPT_BYTES = 512 * 1024;
const WAIT_MS = 580000;
// CodeBuddy appends to the transcript while it is being read, so one read can
// see half a line or a changed size. Without a retry, that would look like the
// call was already answered.
const TRANSCRIPT_READ_ATTEMPTS = 3;
const TRANSCRIPT_RETRY_MS = 20;
// A CLI card is withdrawn on this many polls in a row (one per second) that
// all catch the transcript mid-append.
const MAX_MID_WRITE_POLLS = 5;

function nativeOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
      || !url.port || url.username || url.password || url.search || url.hash
      || url.pathname !== "/internal/hooks/services/invoke") return null;
    if (url.hostname === "localhost") url.hostname = "127.0.0.1";
    return url.origin;
  } catch { return null; }
}

function request(origin, pathname, { method = "GET", body, headers = {},
  timeoutMs = 5000, signal, maxBytes = MAX_BODY_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) { reject(new Error("cancelled")); return; }
    let size = 0;
    const chunks = [];
    const req = http.request(new URL(pathname, origin), { method,
      headers: { "x-codebuddy-request": "1", "Content-Type": "application/json", ...headers } }, res => {
      res.on("data", chunk => {
        size += chunk.length;
        if (size > maxBytes) req.destroy(new Error("response too large"));
        else chunks.push(chunk);
      });
      res.on("end", () => resolve({ status: res.statusCode,
        text: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
      res.on("error", reject);
      res.on("aborted", () => reject(new Error("response interrupted")));
    });
    const abort = () => req.destroy(new Error("cancelled"));
    signal?.addEventListener("abort", abort, { once: true });
    req.on("close", () => signal?.removeEventListener("abort", abort));
    req.on("error", reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error("request timeout")));
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

// Returns undefined, not null, when the file was still being written on every
// attempt: that says nothing about whether the call was answered.
function readTranscript(payload, fsApi = fs, platform = process.platform) {
  const sid = payload?.session_id, file = payload?.transcript_path;
  if (typeof sid !== "string" || typeof payload?.generation_id !== "string"
    || !SESSION_RE.test(sid) || !TURN_RE.test(payload.generation_id)
    || typeof file !== "string" || !path.isAbsolute(file) || path.basename(file) !== sid + ".jsonl") return null;
  for (let attempt = 1; ; attempt++) {
    const { records, midWrite } = readTranscriptOnce(file, fsApi, platform);
    if (!midWrite) return records;
    if (attempt === TRANSCRIPT_READ_ATTEMPTS) return undefined;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, TRANSCRIPT_RETRY_MS);
  }
}

// `midWrite` is only about the content. A file that fails the identity checks
// in withNativeFile is refused outright and never read again.
function readTranscriptOnce(file, fsApi, platform) {
  let midWrite = false;
  let records = null;
  try {
    withNativeFile(file, fsApi, platform, (fd, stat) => {
      const size = Number(stat.size);
      if (!Number.isSafeInteger(size)) return;
      const start = Math.max(0, size - MAX_TRANSCRIPT_BYTES);
      const buffer = Buffer.alloc(size - start);
      const count = fsApi.readSync(fd, buffer, 0, buffer.length, start);
      const after = fsApi.fstatSync(fd, { bigint: true });
      if (count !== buffer.length || after.size !== stat.size || after.mtimeNs !== stat.mtimeNs) {
        midWrite = true;
        return;
      }
      const lines = buffer.toString("utf8").split("\n");
      if (start) lines.shift();
      try { records = lines.filter(line => line.trim()).map(line => JSON.parse(line)); }
      catch { midWrite = true; }
    });
  } catch { return { records: null, midWrite: false }; }
  return { records, midWrite };
}

// Replay hydrates an offline copy and marks unfinished calls cancelled. Only
// the hook-owned transcript/turn can select an interruption. No title/cwd
// matching, cross-project scans, session/load or writer takeover is used.
function readNativeInteraction(payload, fsApi = fs, { includeTools = false, platform = process.platform } = {}) {
  const records = readTranscript(payload, fsApi, platform);
  if (!records) return records;
  const completed = new Set();
  const pending = [];
  for (let index = records.length - 1; index >= 0; index--) {
    const item = records[index];
    if (item.sessionId !== payload.session_id) continue;
    const turn = item.providerData?.conversationRequestId;
    if (turn && turn !== payload.generation_id) break;
    if (item.type === "function_call_result" && item.callId) completed.add(item.callId);
    if (item.type !== "function_call" || completed.has(item.callId)) continue;
    if (turn !== payload.generation_id || (!["AskUserQuestion", "ExitPlanMode", "DeferExecuteTool"].includes(item.name)
      && !(includeTools && NATIVE_TOOL_APPROVAL_NAMES.has(item.name)))) continue;
    if (item.providerData?.isSubAgent || item.providerData?.isTeamMember
      || item.providerData?.subagentId || !item.callId) return null;
    let input;
    try { input = typeof item.arguments === "string" ? JSON.parse(item.arguments) : item.arguments; }
    catch { return null; }
    if (!input || typeof input !== "object" || Array.isArray(input)) return null;
    let toolName = item.name;
    if (toolName === "DeferExecuteTool") {
      ({ toolName, toolInput: input } = unwrapDeferredTool(toolName, input));
      if (toolName !== "ExitPlanMode") continue;
    }
    const content = item.providerData?.toolResult?.content;
    const plan = toolName === "ExitPlanMode" && typeof content === "string" ? content : null;
    // Too long to show on the card, but a change must still void the decision.
    const oversized = plan !== null && Buffer.byteLength(plan, "utf8") > 64 * 1024;
    pending.push({ toolName, toolUseId: item.callId, toolInput: input,
      plan: oversized ? null : plan, ...(oversized ? { oversizedPlan: plan } : {}) });
  }
  return pending.length === 1 ? pending[0] : null;
}

function rpcResult(response, id) {
  if (response.status !== 200) return null;
  // ACP supports either a JSON body or streamable HTTP SSE. Match the exact
  // request ID; notifications and another RPC's response cannot acknowledge it.
  for (const text of [response.text, ...response.text.split("\n")
    .filter(line => line.startsWith("data:")).map(line => line.slice(5).trim())]) {
    try {
      const value = JSON.parse(text);
      if (value.id === id && !value.error && value.result && typeof value.result === "object") return value.result;
    } catch {}
  }
  return null;
}

async function deliverPlanFeedback(origin, payload, interaction, feedback, { requestFn = request,
  readRecords = () => readTranscript(payload), signal, authorize = async () => true } = {}) {
  // A native plan rejection stops the old run and discards its steer buffer.
  // Send the user's feedback through CodeBuddy's own live-session reply entry.
  // It checks the exact live SID without loading a session or claiming a writer.
  // The reply endpoint may stay open for the new run, so a persisted exact user
  // message is the delivery acknowledgement; never replay an ambiguous send.
  let rejected = false;
  for (let attempt = 0; attempt < 50; attempt++) {
    if (signal?.aborted) return false;
    const records = readRecords();
    if (!records) return false;
    const userMessages = records.filter(item => item.sessionId === payload.session_id && item.type === "message" && item.role === "user");
    const latest = userMessages.at(-1);
    if (latest?.providerData?.conversationRequestId && latest.providerData.conversationRequestId !== payload.generation_id) return false;
    rejected = records.some(item => item.sessionId === payload.session_id && item.type === "function_call_result"
      && item.callId === interaction.toolUseId && item.providerData?.conversationRequestId === payload.generation_id
      && item.status === "incomplete" && item.providerData?.skipRun === true);
    if (rejected) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!rejected) return false;
  const live = await requestFn(origin, "/api/v1/sessions/live", { signal });
  if (live.status !== 200 || JSON.parse(live.text)?.data?.sessionId !== payload.session_id) return false;
  if (!await authorize() || signal?.aborted) return false;
  // Both requests above can outlive the rejected turn. This fresh snapshot
  // owns the generation check and receipt baseline; failed reads cannot send.
  const currentRecords = readRecords();
  if (!currentRecords) return false;
  const ownerPrompt = currentRecords.filter(item => item.sessionId === payload.session_id
    && item.type === "message" && item.role === "user").at(-1);
  if (ownerPrompt?.providerData?.conversationRequestId !== payload.generation_id) return false;
  const baseline = new Set(currentRecords.map(item => item.id).filter(Boolean));
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  let outcome = null;
  const sending = requestFn(origin, "/api/v1/sessions/" + encodeURIComponent(payload.session_id) + "/reply", {
    method: "POST", body: { text: feedback }, timeoutMs: 9000, signal: controller.signal,
  }).then(response => { outcome = response; }, () => { outcome = { status: 0 }; });
  try {
    for (let attempt = 0; attempt < 80; attempt++) {
      const records = readRecords();
      const delivered = records?.some(item => item.sessionId === payload.session_id && item.type === "message"
        && item.role === "user" && item.id && !baseline.has(item.id)
        && (typeof item.content === "string" ? item.content
          : Array.isArray(item.content) ? item.content.filter(block => block.type === "input_text").map(block => block.text).join("\n") : "") === feedback);
      if (delivered) return true;
      if (outcome) {
        try { return outcome.status === 200 && JSON.parse(outcome.text)?.data?.delivered === true; } catch { return false; }
      }
      if (controller.signal.aborted) return false;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  } finally {
    controller.abort(); signal?.removeEventListener("abort", abort); await sending;
  }
}

async function startNativeInteractionWorker(payload, metadata, { nativeAuthority } = {}) {
  if (process.env.CLAWD_REMOTE || process.env.WSL_DISTRO_NAME || !supportedVersion(payload?.version, payload?.client)
    || !["CLI", "CodeBuddyIDE"].includes(payload.client)) return false;
  const ide = payload.client === "CodeBuddyIDE";
  if (ide) {
    if (!["SessionStart", "UserPromptSubmit"].includes(payload.hook_event_name) || typeof payload.session_id !== "string"
      || typeof payload.generation_id !== "string" || !SESSION_RE.test(payload.session_id)
      || !TURN_RE.test(payload.generation_id)) return false;
    if (!Number.isSafeInteger(metadata.agent_pid) || metadata.agent_pid <= 0) return false;
  } else if (payload.hook_event_name !== "Notification" || payload.notification_type !== "permission_prompt"
    || !nativeOrigin(process.env.CODEBUDDY_SERVICE_PROXY_URL) || !readNativeInteraction(payload)) return false;
  // SessionStart can carry the real fresh PID even when its cwd is missing and
  // the subsequent prompt must remain cache-only. Reserve the same exact turn
  // for both hooks before spawning; an uncertain reservation remains native.
  const claim = ide ? workerClaims.reserve(payload, nativeAuthority) : null;
  if (ide && !claim) return false;
  try {
    const child = spawn(process.execPath, [...process.execArgv, path.join(__dirname, "codebuddy-native-worker.js")], { stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true, detached: true });
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.stdin.once("error", reject);
      child.once("spawn", () => child.stdin.end(JSON.stringify({ payload, metadata, ...(claim ? { nativeClaim: claim } : {}) }), resolve));
    });
    child.unref();
    if (claim) {
      // Only wait for the short process handoff, never a native question or
      // tool result. The separate ACK survives a rapidly completed worker.
      let acknowledged = false;
      const until = Date.now() + 1500;
      do {
        if (workerClaims.acknowledgement(claim, child.pid)) { acknowledged = true; break; }
        await new Promise(resolve => setTimeout(resolve, 30));
      } while (Date.now() < until);
      if (!acknowledged) { workerClaims.releaseReserved(claim); return false; }
    }
    return true;
  } catch { if (claim) workerClaims.releaseReserved(claim); return false; }
}

async function resolveNativeInteraction(origin, payload, interaction, decision, { requestFn = request,
  readInteraction = () => readNativeInteraction(payload), readRecords, signal, authorize = async () => true } = {}) {
  let connection;
  let sequence = 0;
  const headers = { Accept: "application/json, text/event-stream" };
  const current = () => sameNativeInteraction(readInteraction(), interaction);
  const rpc = async (method, params) => {
    const id = ++sequence;
    return rpcResult(await requestFn(origin, "/api/v1/acp", { method: "POST", headers,
      body: { jsonrpc: "2.0", id, method, params }, signal }), id);
  };
  try {
    if (!current()) return false;
    const response = await requestFn(origin, "/api/v1/acp/connect", { method: "POST", body: {}, signal });
    if (response.status !== 200) return false;
    connection = JSON.parse(response.text);
    if (typeof connection.connectionId !== "string" || !connection.connectionId
      || typeof connection.sessionToken !== "string" || !connection.sessionToken) return false;
    headers["acp-connection-id"] = connection.connectionId;
    headers["acp-session-token"] = connection.sessionToken;
    const initialized = await rpc("initialize", { protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: "clawd-on-desk", version: "1" } });
    if (initialized?.protocolVersion !== 1 || !current()) return false;
    if (!await authorize() || !current() || signal?.aborted) return false;
    const result = await rpc("_codebuddy.ai/resolveInterruption", { sessionId: payload.session_id,
      toolCallId: interaction.toolUseId, decision: decision.behavior,
      ...(decision.answers ? { answers: decision.answers } : {}) });
    if (result?.resolved !== true || result.queued !== false) return false;
    return decision.message ? await deliverPlanFeedback(origin, payload, interaction, decision.message,
      { requestFn, readRecords, signal, authorize }) : true;
  } catch { return false; }
  finally {
    if (connection?.connectionId && connection.sessionToken) {
      try { await requestFn(origin, "/api/v1/acp", { method: "DELETE", headers, timeoutMs: 1500 }); } catch {}
    }
  }
}

async function bridgeNativeInteraction(payload, metadata = {}, options = {}) {
  if (!process.env.CLAWD_REMOTE && !process.env.WSL_DISTRO_NAME && supportedVersion(payload?.version, payload?.client)
    && payload?.client === "CodeBuddyIDE" && ["SessionStart", "UserPromptSubmit"].includes(payload.hook_event_name)) {
    return bridgeIdeNative(payload, metadata, { ...options, requestFn: options.requestFn || request,
      readInteraction: options.readInteraction || (() => readNativeInteraction(payload, fs, { includeTools: true })),
      readRecords: options.readRecords || (() => readTranscript(payload)) });
  }
  if (process.env.CLAWD_REMOTE || process.env.WSL_DISTRO_NAME || !supportedVersion(payload?.version, payload?.client)
    || payload?.hook_event_name !== "Notification" || payload.notification_type !== "permission_prompt"
    || payload.client !== "CLI") return false;
  const origin = nativeOrigin(options.proxyUrl ?? process.env.CODEBUDDY_SERVICE_PROXY_URL);
  if (!origin) return false;
  const requestFn = options.requestFn || request;
  const readInteraction = options.readInteraction || (() => readNativeInteraction(payload));
  const interaction = readInteraction();
  if (!interaction) return false;
  const body = { ...metadata, agent_id: "codebuddy", hook_source: "codebuddy-native",
    interaction_protocol: PROTOCOL, version: payload.version, codebuddy_client: payload.client,
    session_id: payload.session_id, generation_id: payload.generation_id,
    tool_name: interaction.toolName, tool_use_id: interaction.toolUseId,
    tool_input: interaction.toolInput, ...(interaction.plan ? { plan_preview: interaction.plan } : {}) };
  if (Buffer.byteLength(JSON.stringify(body), "utf8") > MAX_BODY_BYTES) return false;
  const controller = new AbortController();
  const current = () => sameNativeInteraction(readInteraction(), interaction);
  let poll;
  let port;
  let confirmation;
  try {
    const live = await requestFn(origin, "/api/v1/sessions/live");
    // writerOccupied is a navigation hint, not busy/pending evidence. CLI has
    // no ACP writer and correctly returns false even while a question waits.
    if (live.status !== 200 || JSON.parse(live.text)?.data?.sessionId !== payload.session_id) return false;
    port = options.port || await new Promise(resolve => discoverClawdPort({ timeoutMs: 200 }, resolve));
    if (!port || !current()) return false;
    let midWritePolls = 0;
    poll = setInterval(() => {
      const latest = readInteraction();
      if (latest === undefined && ++midWritePolls < MAX_MID_WRITE_POLLS) return;
      if (latest !== undefined) midWritePolls = 0;
      if (!sameNativeInteraction(latest, interaction)) controller.abort();
    }, options.pollMs || 1000);
    const response = await requestFn("http://127.0.0.1:" + port, ROUTE, { method: "POST", body,
      timeoutMs: options.waitMs || WAIT_MS, signal: controller.signal });
    clearInterval(poll); poll = null;
    if (response.status !== 200 || response.headers[CLAWD_SERVER_HEADER] !== CLAWD_SERVER_ID) return false;
    const value = JSON.parse(response.text);
    confirmation = value.confirmation_token;
    if (!/^[a-f0-9]{64}$/.test(confirmation || "")) return false;
    const decision = validateNativeDecision(interaction, value.decision);
    if (!decision || !current()) return false;
    const result = await resolveNativeInteraction(origin, payload, interaction, decision,
      { requestFn, readInteraction, authorize: () => authorizeNativeDecision(port, body, confirmation, requestFn) });
    await requestFn("http://127.0.0.1:" + port, ROUTE, { method: "POST",
      body: { ...body, confirmation_token: confirmation, interaction_result: result ? "accepted" : "unknown" } });
    confirmation = null;
    return result;
  } catch { return false; }
  finally {
    if (poll) clearInterval(poll);
    controller.abort();
    if (confirmation && port) {
      const latest = readInteraction();
      const unresolved = latest === undefined || sameNativeInteraction(latest, interaction);
      try { await requestFn("http://127.0.0.1:" + port, ROUTE, { method: "POST",
        body: { ...body, confirmation_token: confirmation,
          interaction_result: unresolved ? "unknown" : "resolved-elsewhere" } }); } catch {}
    }
  }
}

module.exports = { nativeOrigin, readTranscript, readNativeInteraction, request, rpcResult,
  deliverPlanFeedback, resolveNativeInteraction, bridgeNativeInteraction, startNativeInteractionWorker };
