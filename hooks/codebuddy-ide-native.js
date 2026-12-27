"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const { isDeepStrictEqual } = require("util");
const { execFileSync } = require("child_process");
const { withNativeFile } = require("./codebuddy-native-file");
const { processAlive, createPidResolver, getPlatformConfig } = require("./shared-process");
const { discoverClawdPort, CLAWD_SERVER_HEADER, CLAWD_SERVER_ID } = require("./server-config");
const { PROTOCOL, ROUTE, MAX_BODY_BYTES, NATIVE_TOOL_APPROVAL_NAMES, sameNativeInteraction,
  validateNativeDecision, authorizeNativeDecision, matchesNativeQuestionReceipt } = require("./codebuddy-native-wire");

function readIdeEndpoint(metadata, { directory = path.join(os.homedir(), ".codebuddy", "ide-acp"),
  fsApi = fs, alive = processAlive, platform = process.platform, trace } = {}) {
  const isPrivateRegistryFile = stat => stat.size <= 8192 && (platform === "win32"
    || ((Number(stat.mode) & 0o077) === 0 && (typeof process.getuid !== "function" || Number(stat.uid) === process.getuid())));
  // Registry filenames are extension-host PIDs. Read only the hook's observed
  // process ancestors, never every IDE/window or a directory/title match.
  const pids = [...new Set([...(Array.isArray(metadata.pid_chain) ? metadata.pid_chain : []), metadata.agent_pid, metadata.source_pid]
    .filter(pid => Number.isSafeInteger(pid) && pid > 0))].slice(0, 32);
  for (const pid of pids) {
    try {
      if (!alive(pid)) continue;
      const file = path.join(directory, pid + ".json");
      const value = withNativeFile(file, fsApi, platform, (fd, stat) => {
        trace?.({ stage: "endpoint-file", pid, mode: Number(stat.mode) & 0o777,
          uid: Number(stat.uid), ownUid: process.getuid?.() });
        return JSON.parse(fsApi.readFileSync(fd, "utf8"));
      }, isPrivateRegistryFile);
      if (!value) continue;
      const socket = value.socket;
      trace?.({ stage: "endpoint-shape", pid, reportedPid: value.pid, tokenLength: value.token?.length,
        socketBase: typeof socket === "string" ? path.basename(socket) : null,
        socketParent: typeof socket === "string" ? path.basename(path.dirname(socket)) : null });
      if (value.pid !== pid || typeof value.token !== "string" || !/^[a-f0-9-]{36}$/i.test(value.token)
        || typeof socket !== "string" || socket.includes("\0") || socket.includes("..")) continue;
      if (platform === "win32") {
        if (!/^\\\\\.\\pipe\\codebuddy-cli-bridge-[a-f0-9-]{36}$/i.test(socket)) continue;
      } else if (!path.isAbsolute(socket) || !/^cb-cli-[A-Za-z0-9]+$/.test(path.basename(path.dirname(socket)))
        || path.basename(socket) !== "b.sock" || !fsApi.lstatSync(socket).isSocket()) continue;
      return { socket, token: value.token, pid };
    } catch (error) { trace?.({ stage: "endpoint-error", pid, error: error.code || error.name }); }
  }
  return null;
}

function findIdeEndpoints(metadata, options = {}) {
  const platform = options.platform || process.platform;
  const direct = readIdeEndpoint(metadata, options);
  options.trace?.({ stage: "direct", matched: !!direct });
  const endpoints = direct ? [direct] : [];
  if (direct || !["darwin", "win32", "linux"].includes(platform)) return endpoints;
  // New IDEs launch one shared harness from the main app. The native-chat
  // worker, which owns the interaction ledger, is its sibling rather than its
  // parent. Verify the common CodeBuddy main app before consulting the private
  // endpoint registry, then require the candidate's live ancestry to reach it.
  const chain = Array.isArray(metadata.pid_chain) ? metadata.pid_chain : [];
  const index = chain.indexOf(metadata.agent_pid);
  const anchor = index >= 0 ? chain[index + 1] : null;
  const alive = options.alive || processAlive;
  if (!Number.isSafeInteger(anchor) || anchor <= 0 || !alive(anchor)) return endpoints;
  const fsApi = options.fsApi || fs;
  try {
    const readImage = options.readImage || (pid => platform === "win32"
      ? execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command",
        "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; (Get-Process -Id " + pid + " -ErrorAction Stop).Path"],
      { encoding: "utf8", windowsHide: true, timeout: 1500, maxBuffer: 16384 })
      : execFileSync("ps", ["-o", "comm=", "-p", String(pid)],
        { encoding: "utf8", timeout: 500, maxBuffer: 16384 }));
    // Linux ps comm is a short process name, not the installed executable path.
    const linux = platform === "linux";
    const linuxImage = pid => fsApi.readlinkSync("/proc/" + pid + "/exe");
    const image = linux ? linuxImage(anchor) : readImage(anchor).trim();
    options.trace?.({ stage: "anchor", pid: anchor, image });
    // 5.1.0 is named "WorkBuddy Code" on both platforms, but its product.json
    // still says CodeBuddy, and that decides below. WorkBuddy is another product.
    let productFile;
    if (platform === "win32") {
      if (!/^[A-Za-z]:\\/.test(image) || path.win32.normalize(image) !== image
        || !/^(codebuddy[^\\]*|workbuddy code)\.exe$/i.test(path.win32.basename(image))) return endpoints;
      productFile = path.win32.join(path.win32.dirname(image), "resources", "app", "product.json");
    } else if (linux) {
      if (!path.isAbsolute(image) || path.normalize(image) !== image) return endpoints;
      productFile = path.join(path.dirname(image), "resources/app/product.json");
    } else {
      const match = /^(\/.*\.app)\/Contents\/MacOS\/[^/]+$/.exec(image);
      if (!match || path.normalize(image) !== image) return endpoints;
      productFile = path.join(match[1], "Contents/Resources/app/product.json");
    }
    const product = JSON.parse(fsApi.readFileSync(productFile, "utf8"));
    if (linux && product.applicationName !== path.basename(image)) return endpoints;
    if (![product.nameShort, product.applicationName, product.urlProtocol]
      .some(value => /codebuddy/i.test(value || ""))) return endpoints;
    // On Windows, 5.1.0 starts agent-harness.exe through a launcher that runs the
    // main app's own executable. The chat worker is below the main app, not below
    // the launcher, so step over it.
    const parent = chain[index + 2];
    let mainApp = anchor;
    if (platform === "win32" && Number.isSafeInteger(parent) && parent > 0 && alive(parent)) {
      try { if (readImage(parent).trim().toLowerCase() === image.toLowerCase()) mainApp = parent; } catch {}
      options.trace?.({ stage: "main-app", pid: mainApp });
    }
    const directory = options.directory || path.join(os.homedir(), ".codebuddy", "ide-acp");
    const candidates = fsApi.readdirSync(directory).filter(name => /^[1-9]\d*\.json$/.test(name)).slice(0, 512);
    options.trace?.({ stage: "registry", candidates: candidates.length });
    for (const filename of candidates) {
      const pid = Number(filename.slice(0, -5));
      if (!alive(pid)) continue;
      // Both Linux channels run the chat worker as a direct child of the
      // same executable. A stale registry entry must not hide later workers.
      if (linux) {
        try { if (linuxImage(pid) !== image) continue; } catch { continue; }
      }
      const endpoint = readIdeEndpoint({ pid_chain: [pid] }, options);
      if (!endpoint) continue;
      const candidateChain = options.readChain ? options.readChain(pid)
        : createPidResolver({ startPid: pid, maxDepth: linux ? 2 : 12, platformConfig: getPlatformConfig() })().pidChain;
      options.trace?.({ stage: "candidate", pid, chain: candidateChain });
      if (!Array.isArray(candidateChain)) continue;
      if (linux ? candidateChain[1] === mainApp : candidateChain.includes(mainApp)) endpoints.push(endpoint);
      if (endpoints.length >= 16) break;
    }
  } catch {}
  return endpoints;
}

function findIdeEndpoint(metadata, options = {}) {
  return findIdeEndpoints(metadata, options)[0] || null;
}

function connectIdeBridge(endpoint, { connect = net.connect, onUpdate = () => {}, onClose = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    const socket = connect(endpoint.socket);
    socket.setEncoding("utf8");
    let sequence = 0, buffer = "", closed = false;
    const pending = new Map();
    const fail = error => {
      if (!closed) { closed = true; try { onClose(); } catch {} }
      for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(error); }
      pending.clear();
    };
    const readyTimer = setTimeout(() => { socket.destroy(); reject(new Error("IDE connect timeout")); }, 3000);
    socket.on("error", error => { clearTimeout(readyTimer); fail(error); reject(error); });
    socket.on("close", () => {
      clearTimeout(readyTimer);
      const error = new Error("IDE disconnected");
      fail(error); reject(error);
    });
    socket.on("data", data => {
      buffer += data;
      if (buffer.length > 4 * 1024 * 1024) { socket.destroy(new Error("IDE frame too large")); return; }
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        let frame;
        try { frame = JSON.parse(line); } catch { socket.destroy(new Error("Invalid IDE frame")); return; }
        const waiter = pending.get(frame.id);
        if (waiter) {
          pending.delete(frame.id); clearTimeout(waiter.timer);
          if (frame.error) waiter.reject(new Error("IDE RPC failed: " + frame.error.code));
          else waiter.resolve(frame.result);
        } else if (["conversation/state", "conversation/messages"].includes(frame.method)) onUpdate(frame.params, frame.method);
      }
    });
    const rpc = (method, params, timeoutMs = 5000) => new Promise((done, failed) => {
      if (closed || socket.destroyed) { failed(new Error("IDE disconnected")); return; }
      const id = ++sequence;
      const timer = setTimeout(() => { pending.delete(id); failed(new Error("IDE RPC timeout")); }, timeoutMs);
      pending.set(id, { resolve: done, reject: failed, timer });
      socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
    socket.once("connect", async () => {
      clearTimeout(readyTimer);
      try {
        const result = await rpc("bridge/initialize", { protocolVersion: 1, token: endpoint.token,
          client: { name: "clawd-on-desk", version: "1", kind: "standalone" } });
        if (result?.protocolVersion !== 1) throw new Error("Unknown IDE bridge protocol");
        resolve({ rpc, close: () => socket.destroy(), get closed() { return closed; } });
      } catch (error) { socket.destroy(); reject(error); }
    });
  });
}

// Recent 5.2 builds expose an approval UUID, not a tool call ID. Only bind
// the two when a single live snapshot proves the exact transcript call.
function splitApproval(state, interaction, turnId) {
  if (state?.activityState !== "waiting_user_input" || state.hasInflight !== true
    || state.currentRequestId !== turnId || state.streamingMessageId !== "acp-asst-" + turnId
    || state.pendingQuestion || !Array.isArray(state.pendingPermissions) || state.pendingPermissions.length !== 1
    || interaction.toolName === "AskUserQuestion") return null;
  const permission = state.pendingPermissions[0];
  if (typeof permission?.requestId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(permission.requestId)
    || permission.requestId === interaction.toolUseId || permission.title !== interaction.toolName
    || Object.keys(permission).some(key => !["requestId", "title", "options"].includes(key))) return null;
  return permission;
}

// Read a fresh projection only for a split approval, not for every state
// event. Do not retain message contents or replace the live subscription.
async function verifySplitApproval(bridge, subscription, payload, interaction, permission) {
  const { subscriptionId, snapshot } = await bridge.rpc("conversation/attach", { conversationId: payload.session_id });
  if (typeof subscriptionId !== "string" || !subscriptionId || subscriptionId === subscription) throw Error("Invalid approval subscription");
  try {
    if (snapshot?.conversationId !== payload.session_id || !Array.isArray(snapshot.messages)
      || !isDeepStrictEqual(splitApproval(snapshot.state, interaction, payload.generation_id), permission)) return false;
    const current = snapshot.messages.filter(message => message?.id === snapshot.state.streamingMessageId);
    if (current.length !== 1 || current[0].messageType !== "assistant" || !Array.isArray(current[0].content)) return false;
    const calls = current[0].content.filter(part => part?.type === "tool-call" && part.tool?.status !== "executed");
    const tool = calls[0]?.tool;
    return calls.length === 1 && tool?.status === "pending" && tool.id === interaction.toolUseId
      && tool.name === interaction.toolName && isDeepStrictEqual(tool.args, interaction.toolInput);
  } finally {
    await bridge.rpc("conversation/detach", { subscriptionId });
  }
}

function nativePending(state, interaction, turnId, verified = null) {
  if (!state || typeof state.currentRequestId !== "string"
    || state.currentRequestId.replace(/-/g, "") !== turnId) return null;
  if (interaction.toolName === "AskUserQuestion") {
    const question = state.pendingQuestion;
    return question?.requestId === interaction.toolUseId ? question : null;
  }
  const permission = verified
    ? splitApproval(state, interaction, turnId)
    : state.pendingPermissions?.find(item => item.requestId === interaction.toolUseId);
  if (verified && !isDeepStrictEqual(verified, permission)) return null;
  if (!permission || !Array.isArray(permission.options)) return null;
  const ids = permission.options.map(option => option.id);
  // One ordinary approval restores the host's previous mode. Never choose
  // Auto, Bypass or Full Access merely because they share an allow kind.
  if (interaction.toolName === "ExitPlanMode") {
    const explicit = permission.options.filter(option => ["exit-plan-auto", "exit-plan-bypass", "exit-plan-accept-edits", "exit-plan-full-access"].includes(option.id));
    const allow = ids.includes("exit-plan-restore") ? "exit-plan-restore"
      : ids.includes("exit-plan-default") ? "exit-plan-default" : explicit.length === 1 ? explicit[0].id : null;
    const label = permission.options.find(option => option.id === allow)?.label;
    return allow && ids.includes("reject") && typeof label === "string" && label.trim()
      ? { ...permission, allow, deny: "reject", approvalLabel: label } : null;
  }
  const allow = ids.includes("allow_once") ? "allow_once" : null;
  const deny = ids.includes("reject_once") ? "reject_once" : ids.includes("reject") ? "reject" : null;
  return allow && deny ? { ...permission, allow, deny } : null;
}

function pendingRequestIds(state) {
  return [state?.pendingQuestion, ...(state?.pendingPermissions || [])].map(item => item?.requestId).filter(Boolean);
}

function sameNativePending(left, right) {
  return !!left && !!right && left.requestId === right.requestId && left.allow === right.allow && left.deny === right.deny
    && isDeepStrictEqual(left.options, right.options)
    && left.approvalLabel === right.approvalLabel
    && JSON.stringify(left.questions) === JSON.stringify(right.questions);
}

// True only when Clawd itself says this turn no longer wants native cards:
// CodeBuddy or its bubbles were turned off, DND started, or the session moved
// on. An unreachable server is not an answer; the worker's own guard covers it.
async function nativeCardsRevoked(port, identity, requestFn) {
  try {
    const response = await requestFn("http://127.0.0.1:" + port, ROUTE, { method: "POST",
      body: { ...identity, interaction_gate: true }, timeoutMs: 1500 });
    return response.headers[CLAWD_SERVER_HEADER] === CLAWD_SERVER_ID && response.status === 204;
  } catch { return false; }
}

async function bridgeIdeNative(payload, metadata, { readInteraction, readRecords, requestFn,
  endpoint, endpoints, connectFn = connectIdeBridge, port,
  waitMs = 580000, pollMs = 500, gateCheckMs = 5000, trace } = {}) {
  if (!readInteraction || !requestFn) return false;
  const candidates = endpoints || (endpoint ? [endpoint] : findIdeEndpoints(metadata));
  if (!candidates.length) return false;
  let bridge, state, subscription, selectedUpdates;
  const ownerTurn = payload.generation_id;
  const controllers = new Set();
  const tasks = new Set();
  const submitted = new Set();
  const offeredCalls = new Set();
  let approvalRevision = 0;
  let messageRevision = 0;
  let acted = false;
  let seenTurn = false;
  let idleSince = null;
  let previousState = "";
  const validState = value => value && typeof value === "object" && !Array.isArray(value);
  const validSubscription = value => typeof value === "string" && value.length > 0 && value.length <= 128;
  const clearEarly = updates => { updates.early.clear(); updates.bytes = 0; };
  const abandon = updates => { updates.active = false; updates.attaching = false; clearEarly(updates); };
  try {
    // A shared IDE main process can have several native-chat workers. Ask each
    // verified endpoint for the exact SID before subscribing or mutating it.
    for (const candidate of candidates) {
      let connection;
      const updates = { active: true, attaching: false, subscription: null, early: new Map(), bytes: 0 };
      const onUpdate = (value, method) => {
        // Both state and messages notifications can carry state. Keep only
        // that object, never message bodies, and isolate each connection.
        if (!updates.active || value?.conversationId !== payload.session_id
          || !validSubscription(value.subscriptionId)) return;
        if (updates.subscription) {
          if (updates === selectedUpdates && value.subscriptionId === updates.subscription) {
            // Message edits can invalidate the tool snapshot even without a
            // state field. Never replace live state with an absent one.
            const hasState = validState(value.state);
            if (method === "conversation/messages" || value.ops || value.reset || value.messages
              || (hasState && !isDeepStrictEqual(state, value.state))) messageRevision++;
            // Track new approvals even if another update removes them
            // before the reply or the next receipt poll.
            if (hasState && value.state.pendingPermissions?.length
              && !isDeepStrictEqual(state.pendingPermissions, value.state.pendingPermissions)) approvalRevision++;
            if (hasState) state = value.state;
          }
          return;
        }
        if (!updates.attaching || !validState(value.state)) return;
        let bytes;
        try { bytes = Buffer.byteLength(JSON.stringify(value.state), "utf8"); }
        catch { abandon(updates); return; }
        const old = updates.early.get(value.subscriptionId);
        const total = updates.bytes + bytes - (old?.bytes || 0);
        // Exceeding either bound cancels attachment rather than falling back
        // to a snapshot that may predate a resolved or cancelled prompt.
        if ((!old && updates.early.size >= 16) || total > MAX_BODY_BYTES) { abandon(updates); return; }
        updates.early.set(value.subscriptionId, { state: value.state, bytes });
        updates.bytes = total;
      };
      try {
        connection = await connectFn(candidate, { onUpdate, onClose: () => abandon(updates) });
        const list = await connection.rpc("conversation/list", {});
        if (updates.active && !connection.closed && list?.conversations?.some(item => item.conversationId === payload.session_id)) {
          bridge = connection; selectedUpdates = updates; break;
        }
      } catch {}
      abandon(updates);
      if (connection && connection !== bridge) connection.close();
    }
    if (!bridge) return false;
    selectedUpdates.attaching = true;
    const attached = await bridge.rpc("conversation/attach", { conversationId: payload.session_id });
    if (!selectedUpdates.active || bridge.closed || attached?.snapshot?.conversationId !== payload.session_id
      || !validSubscription(attached.subscriptionId) || !validState(attached.snapshot.state)) return false;
    subscription = attached.subscriptionId; state = attached.snapshot.state;
    selectedUpdates.subscription = subscription; selectedUpdates.attaching = false;
    // The socket parser can dispatch notifications from the attach reply's
    // same read before this awaiting continuation installs the subscription.
    // Latest includes settled/cancelled states and new turns, not just pending.
    const early = selectedUpdates.early.get(subscription);
    if (early) state = early.state;
    clearEarly(selectedUpdates);
    trace?.({ stage: "attached", state });
    if (!port) port = await new Promise(resolve => discoverClawdPort({ timeoutMs: 200 }, resolve));
    if (!port) return false;
    const until = Date.now() + waitMs;
    const initialTurnDeadline = Date.now() + 10000;
    const identity = { agent_id: "codebuddy", hook_source: "codebuddy-native", interaction_protocol: PROTOCOL,
      version: payload.version, codebuddy_client: "CodeBuddyIDE", session_id: payload.session_id,
      generation_id: ownerTurn, transcript_path: payload.transcript_path };
    let gateCheckedAt = Date.now();
    let waiting;
    while (!bridge.closed && Date.now() < until) {
      const currentTurn = state?.currentRequestId?.replace(/-/g, "");
      if (currentTurn === ownerTurn) seenTurn = true;
      else if (seenTurn || Date.now() > initialTurnDeadline) break;
      if (Date.now() - gateCheckedAt >= gateCheckMs) {
        gateCheckedAt = Date.now();
        if (await nativeCardsRevoked(port, identity, requestFn)) break;
      }
      // Streamed pending state is the discovery signal. Idle/model work does
      // not cause transcript polling, and an early prompt hook waits for its
      // own turn instead of treating the previous idle snapshot as its end.
      const hasNativePending = state?.pendingQuestion || state?.pendingPermissions?.length;
      // A request already offered and handed back stays pending until the user
      // answers in CodeBuddy; there is nothing left to read for it.
      const needsRead = (waiting && !waiting.done) || pendingRequestIds(state).some(id => !submitted.has(id));
      const interaction = seenTurn && hasNativePending && needsRead ? readInteraction() : null;
      const split = interaction && payload.version?.startsWith("5.") ? splitApproval(state, interaction, ownerTurn) : null;
      const pending = interaction && nativePending(state, interaction, ownerTurn, split);
      const signature = JSON.stringify(state);
      if (signature !== previousState) {
        previousState = signature;
        trace?.({ stage: "state", state, tool: interaction?.toolName, callId: interaction?.toolUseId, pending: !!pending });
      }
      if (waiting && (!pending || waiting.toolUseId !== interaction?.toolUseId || waiting.done
        || waiting.requestId !== pending.requestId)) {
        if (!waiting.done && !waiting.nativeCommitted) {
          waiting.controller.abort();
          // Withdrawn by us, not answered: offer it again if it is still open.
          // Once Clawd has decided, the card reports "unconfirmed" instead. A
          // second offer could approve again what the user took to CodeBuddy.
          if (!waiting.decided) {
            submitted.delete(waiting.requestId);
            offeredCalls.delete(waiting.toolUseId);
          }
        }
        waiting = null;
      }
      if (pending && !submitted.has(pending.requestId) && !waiting) {
        submitted.add(pending.requestId);
        if (offeredCalls.has(interaction.toolUseId)) continue;
        if (split) {
          const revision = messageRevision;
          let latest;
          // A concurrent append can hide an otherwise valid call. Only
          // retry before offering, once, with a completely fresh snapshot.
          for (let attempt = 0; attempt < 2; attempt++) {
            if (attempt) await new Promise(resolve => setTimeout(resolve, pollMs));
            if (revision !== messageRevision || bridge.closed
              || !await verifySplitApproval(bridge, subscription, payload, interaction, split)
              || revision !== messageRevision || bridge.closed) break;
            latest = readInteraction();
            if (latest !== undefined) break;
          }
          if (!sameNativeInteraction(latest, interaction)) continue;
        }
        offeredCalls.add(interaction.toolUseId);
        const controller = new AbortController(); controllers.add(controller);
        const body = { ...metadata, ...identity,
          ...(metadata.orca_pane_key ? { orca_pane_key: metadata.orca_pane_key } : {}),
          tool_name: interaction.toolName, tool_use_id: interaction.toolUseId, tool_input: interaction.toolInput,
          ...(pending.approvalLabel ? { approval_label: pending.approvalLabel } : {}),
          ...(interaction.plan ? { plan_preview: interaction.plan } : {}) };
        if (Buffer.byteLength(JSON.stringify(body), "utf8") > MAX_BODY_BYTES) break;
        const active = { controller, toolUseId: interaction.toolUseId, requestId: pending.requestId,
          done: false, decided: false, nativeCommitted: false };
        const offeredRevision = approvalRevision;
        const approvalReplaced = () => split && approvalRevision !== offeredRevision;
        const task = async () => {
          let confirmation;
          let accepted = false;
          try {
            const response = await requestFn("http://127.0.0.1:" + port, ROUTE, { method: "POST", body,
              signal: controller.signal, timeoutMs: waitMs });
            if (response.status !== 200 || response.headers[CLAWD_SERVER_HEADER] !== CLAWD_SERVER_ID) return;
            active.decided = true;
            const value = JSON.parse(response.text); confirmation = value.confirmation_token;
            if (!/^[a-f0-9]{64}$/.test(confirmation || "")) return;
            const decision = validateNativeDecision(interaction, value.decision);
            // Both CodeBuddy's prompt and the transcript can change while Clawd
            // is answering, so compare them with the card again afterwards.
            const unchangedNative = () => {
              const native = nativePending(state, interaction, ownerTurn, split);
              return !approvalReplaced() && sameNativePending(native, pending) && sameNativeInteraction(readInteraction(), interaction)
                ? native : null;
            };
            if (!decision || !unchangedNative()) return;
            const revision = messageRevision;
            if (split && (!await verifySplitApproval(bridge, subscription, payload, interaction, split)
              || revision !== messageRevision || !unchangedNative())) return;
            if (!await authorizeNativeDecision(port, body, confirmation, requestFn, controller.signal)) return;
            const native = unchangedNative();
            if (!native || controller.signal.aborted || bridge.closed || (split && revision !== messageRevision)) return;
            active.nativeCommitted = true;
            controllers.delete(controller);
            const params = { conversationId: payload.session_id, requestId: native.requestId };
            if (decision.answers) {
              // The IDE question schema owns its field ids; map in order after
              // checking the exact tool call, rather than guessing from labels.
              if (!Array.isArray(native.questions) || native.questions.length !== interaction.toolInput.questions.length) return;
              const answers = Object.create(null);
              for (const [index, question] of native.questions.entries()) {
                const original = interaction.toolInput.questions[index];
                if (typeof question.id !== "string" || !question.id || Object.hasOwn(answers, question.id)
                  || question.question !== original.question
                  || (question.multiSelect === true) !== (original.multiSelect === true)
                  || !Array.isArray(question.options)
                  || JSON.stringify(question.options) !== JSON.stringify(original.options.map(option => option.label))) return;
                answers[question.id] = decision.answers[original.question];
              }
              await bridge.rpc("question/respond", { ...params, answers });
            } else await bridge.rpc("permission/respond", { ...params,
              optionId: decision.behavior === "allow" ? native.allow : native.deny });
            // These RPCs return an ACK even when the native prompt has vanished.
            // Require the matching tool result (and exact answer content) before
            // reporting success; never send the same mutation again.
            for (let index = 0; index < 60; index++) {
              const result = readRecords?.()?.find(item => item.sessionId === payload.session_id
                && item.type === "function_call_result" && item.callId === interaction.toolUseId
                && item.providerData?.conversationRequestId === ownerTurn);
              if (result) {
                accepted = decision.answers ? matchesNativeQuestionReceipt(interaction, decision, result)
                  : decision.behavior === "deny" ? result.status === "incomplete" : result.status !== "incomplete";
                break;
              }
              // A tool result only appears once the tool has finished, which can
              // take minutes. For an approval it is enough that this exact
              // prompt has left the still running turn. hasInflight only says
              // whether a message is streaming, so it can be false here.
              // A replacement UUID can still be asking about the same tool.
              // In that case only its transcript result proves delivery.
              if (!approvalReplaced() && decision.behavior === "allow" && NATIVE_TOOL_APPROVAL_NAMES.has(interaction.toolName)
                && !bridge.closed && state?.currentRequestId?.replace(/-/g, "") === ownerTurn
                && ["running", "waiting_user_input"].includes(state.activityState)
                && !pendingRequestIds(state).includes(native.requestId)) {
                accepted = true; break;
              }
              // The IDE's explicit plan rejection ends the turn without a
              // function_call_result. Its exact pending ID disappears and the
              // subscribed turn reports a settled terminal state. A socket ACK
              // alone is still insufficient to acknowledge the rejection.
              if (!approvalReplaced() && interaction.toolName === "ExitPlanMode" && decision.behavior === "deny"
                && state?.currentRequestId?.replace(/-/g, "") === ownerTurn
                && state.hasInflight !== true && ["idle", "completed"].includes(state.activityState)
                && !state.pendingPermissions?.some(item => item.requestId === native.requestId)) {
                accepted = true; break;
              }
              await new Promise(resolve => setTimeout(resolve, 100));
            }
            if (accepted && decision.message) {
              // Rejection only confirms the first stage. Feedback delivery
              // stays unknown until prompt/submit returns a verified receipt.
              accepted = false;
              const canSubmitFeedback = () => !bridge.closed && !approvalReplaced()
                && state?.currentRequestId?.replace(/-/g, "") === ownerTurn
                && state.hasInflight !== true && ["idle", "completed"].includes(state.activityState)
                && !state.pendingQuestion && !state.pendingPermissions?.length;
              for (let index = 0; index < 30 && (state?.hasInflight === true
                || !["idle", "completed"].includes(state?.activityState)); index++) await new Promise(resolve => setTimeout(resolve, 100));
              if (!canSubmitFeedback()) return;
              if (!await authorizeNativeDecision(port, body, confirmation, requestFn) || !canSubmitFeedback()) return;
              const response = await bridge.rpc("prompt/submit", { conversationId: payload.session_id, prompt: decision.message });
              accepted = typeof response?.requestId === "string" && response.requestId.trim().length > 0 && response.queued === false;
            }
            acted = acted || accepted;
          } catch {}
          finally {
            if (confirmation) {
              try { await requestFn("http://127.0.0.1:" + port, ROUTE, { method: "POST", body: { ...body,
                confirmation_token: confirmation, interaction_result: accepted ? "accepted" : "unknown" } }); } catch {}
            }
            controllers.delete(controller);
          }
        };
        const promise = task(); tasks.add(promise);
        promise.finally(() => { active.done = true; tasks.delete(promise); });
        active.promise = promise;
        waiting = active;
      }
      if (seenTurn && ["idle", "completed"].includes(state?.activityState) && state.hasInflight !== true && !hasNativePending) {
        if (idleSince === null) idleSince = Date.now();
        if (Date.now() - idleSince >= 1500) break;
      } else idleSince = null;
      await new Promise(resolve => setTimeout(resolve, pollMs));
    }
    for (const controller of controllers) controller.abort();
    await Promise.allSettled([...tasks]);
    return acted;
  } catch { return false; }
  finally {
    for (const controller of controllers) controller.abort();
    if (selectedUpdates) abandon(selectedUpdates);
    if (subscription && bridge && !bridge.closed) {
      try { await bridge.rpc("conversation/detach", { subscriptionId: subscription }); } catch {}
    }
    bridge?.close();
  }
}

module.exports = { readIdeEndpoint, findIdeEndpoint, findIdeEndpoints, connectIdeBridge, nativePending, bridgeIdeNative };
