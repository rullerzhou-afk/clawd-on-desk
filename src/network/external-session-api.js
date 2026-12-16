"use strict";

const crypto = require("node:crypto");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { WebSocketServer, WebSocket } = require("ws");
const { MAX_CLIENTS: MAX_REGISTERED_CLIENTS } = require("./external-api-token-store");
const { projectExternalSessions, diffExternalSnapshots } = require("./external-session-projection");

const PROTOCOL_VERSION = 1;
const WS_PATH = "/api/v1/ws";
const PET_PATH = "/api/v1/pet/";
const PET_ASSET_PATH = /^\/api\/v1\/pet\/assets\/([a-f0-9]{64})$/;
const DEFAULT_PORT = 23339;
const COMMAND_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const LIMITS = Object.freeze({
  authTimeoutMs: 5000, heartbeatMs: 30000, clientTimeoutMs: 90000,
  maxClients: 10, maxPayload: 64 * 1024, maxBufferedBytes: 1024 * 1024,
  maxJsonDepth: 16,
  commandsPerMinute: 60, resultCacheSize: 128,
  maxAssetResponses: 8, maxAssetResponsesPerClient: 2,
});
const EXAMPLE_ROOT = path.join(__dirname, "external-example");
const STATIC_FILES = new Map([
  ["/api/v1/example/", ["index.html", "text/html; charset=utf-8"]],
  ["/api/v1/example/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/api/v1/example/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/api/v1/example/style.css", ["style.css", "text/css; charset=utf-8"]],
  ["/api/v1/example/client.js", ["../external-session-client.js", "text/javascript; charset=utf-8"]],
  [PET_PATH, ["../external-pet/index.html", "text/html; charset=utf-8"]],
  [PET_PATH + "index.html", ["../external-pet/index.html", "text/html; charset=utf-8"]],
  [PET_PATH + "app.js", ["../external-pet/app.js", "text/javascript; charset=utf-8"]],
  [PET_PATH + "player.js", ["../external-pet/player.js", "text/javascript; charset=utf-8"]],
  [PET_PATH + "asset-client.js", ["../external-pet/asset-client.js", "text/javascript; charset=utf-8"]],
  [PET_PATH + "style.css", ["../external-pet/style.css", "text/css; charset=utf-8"]],
  [PET_PATH + "client.js", ["../external-session-client.js", "text/javascript; charset=utf-8"]],
]);

function normalizeSettings(settings = {}) {
  return {
    externalApiEnabled: settings.externalApiEnabled === true,
    externalApiLanEnabled: settings.externalApiLanEnabled === true,
    externalApiFocusEnabled: settings.externalApiEnabled === true && settings.externalApiFocusEnabled === true,
    externalApiApprovalEnabled: settings.externalApiEnabled === true && settings.externalApiApprovalEnabled === true,
    externalApiAnswerEnabled: settings.externalApiEnabled === true && settings.externalApiAnswerEnabled === true,
    externalApiPlanReviewEnabled: settings.externalApiEnabled === true && settings.externalApiPlanReviewEnabled === true,
    externalApiSessionTrustEnabled: settings.externalApiEnabled === true && settings.externalApiSessionTrustEnabled === true,
    externalApiPetEnabled: settings.externalApiEnabled === true && settings.externalApiPetEnabled === true,
    externalApiPort: Number.isInteger(settings.externalApiPort) && settings.externalApiPort >= 1
      && settings.externalApiPort <= 65535 ? settings.externalApiPort : DEFAULT_PORT,
  };
}

function exactKeys(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("|") === keys.slice().sort().join("|");
}

function hasBoundedJsonDepth(value, maximum) {
  // JSON.parse accepts deeply nested values that recursive consumers such as
  // JSON.stringify cannot handle. Walk iteratively before any fingerprinting.
  const pending = [[value, 1]];
  while (pending.length) {
    const [item, depth] = pending.pop();
    if (!item || typeof item !== "object") continue;
    if (depth > maximum) return false;
    for (const child of Object.values(item)) {
      if (child && typeof child === "object") pending.push([child, depth + 1]);
    }
  }
  return true;
}

function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat().filter(address => address
    && address.family === "IPv4" && !address.internal).map(address => address.address);
}

function createExternalSessionApi(options = {}) {
  const { clientStore, permissionApi, getSessionSnapshot, focusSession } = options;
  if (!clientStore || typeof getSessionSnapshot !== "function" || typeof focusSession !== "function") {
    throw new TypeError("external API dependencies required");
  }
  const limits = { ...LIMITS, ...options.limits };
  const peers = new Set();
  let desired = normalizeSettings();
  let server = null;
  let wss = null;
  let heartbeat = null;
  let instanceId = crypto.randomUUID();
  let accessRevision = 0;
  let status = "off";
  let errorCode = null;
  let actualPort = null;
  let boundHost = null;
  let refreshing = false;
  let refreshAgain = false;
  let lifecycle = Promise.resolve();
  let disposed = false;
  let petChannel = null;
  const assetResponses = new Map();

  function hasPetSubscription(principal) {
    return !!principal && principal.client.scopes.includes("pet") && Array.from(peers).some(peer => peer.petSubscribed
      && peer.client?.id === principal.client.id && peer.credentialHash === principal.credentialHash
      && revalidatePeer(peer) && canWatchPet(peer));
  }

  function canWatchPet(peer) {
    return peer.authenticated && policy().externalApiPetEnabled && peer.client.scopes.includes("pet");
  }
  function sendPet(peer, value) {
    if (!peer.petSubscribed || !canWatchPet(peer)) return;
    peer.petRevision++;
    // A separate revision keeps animation changes out of Dashboard sequencing
    // and leaves old clients unchanged unless they explicitly subscribe.
    send(peer, "pet", { revision: peer.petRevision, ...value });
  }
  function syncPetSubscriptions() {
    for (const peer of peers) if (peer.petSubscribed && !canWatchPet(peer)) {
      peer.petSubscribed = false;
      if (peer.authenticated) send(peer, "pet", { revision: ++peer.petRevision, status: "forbidden", pet: null });
    }
    const watching = Array.from(peers).some(peer => peer.petSubscribed && canWatchPet(peer));
    for (const [response, principal] of assetResponses) if (!hasPetSubscription(principal)) response.destroy();
    if (!watching) { petChannel?.deactivate(); return; }
    if (!petChannel) {
      const { createExternalPetChannel } = require("./external-pet-channel");
      petChannel = createExternalPetChannel({ getSource: options.getPetSource, subscribeSource: options.subscribePetSource,
        onPublish: value => { for (const peer of peers) sendPet(peer, value); } });
    }
    petChannel.activate();
  }

  function policy() {
    try { return normalizeSettings(options.getSettings ? options.getSettings() : desired); }
    catch { return normalizeSettings(); }
  }

  function clientCount() {
    return Array.from(peers).filter(peer => peer.authenticated).length;
  }

  function updateClientCount() {
    // Per-request scope availability lives in the permission owner. An answer
    // client must not retain a tool approval, nor a viewer a pending question.
    permissionApi?.setConnections(Array.from(peers).filter(peer => peer.authenticated).map(peer => ({
      connectionId: peer.connectionId, clientId: peer.client.id, scopes: peer.client.scopes,
    })));
  }

  function interactionCapabilities() {
    const current = policy();
    return { approve: current.externalApiApprovalEnabled, answer: current.externalApiAnswerEnabled,
      plan: current.externalApiPlanReviewEnabled, trust: current.externalApiSessionTrustEnabled };
  }

  function syncTrustClients() {
    let ids = [];
    try { if (policy().externalApiSessionTrustEnabled) ids = clientStore.list().filter(client => client.scopes.includes("trust")).map(client => client.id); } catch {}
    permissionApi?.syncTrustClients(ids);
  }

  function peerProjection(peer, snapshot, permissions) {
    return { ...projectExternalSessions(snapshot, permissions, policy(), peer.client.scopes,
      permissionApi?.snapshotGrants(peer.client.id) || []), client: peer.client };
  }

  function revalidatePeer(peer) {
    if (!peer.authenticated || peer.revision !== accessRevision) return false;
    let client;
    try { client = clientStore.resolveClient(peer.client.id, peer.credentialHash); } catch {}
    if (!client || !policy().externalApiEnabled) {
      closePeer(peer, 1008, "Client access revoked"); return false;
    }
    peer.client = client;
    return true;
  }

  function closePeer(peer, code, reason) {
    peer.authenticated = false;
    peer.petSubscribed = false;
    syncPetSubscriptions();
    clearTimeout(peer.authTimer);
    updateClientCount();
    try { peer.ws.close(code, reason); } catch { peer.ws.terminate(); }
    const timer = setTimeout(() => { if (peer.ws.readyState !== WebSocket.CLOSED) peer.ws.terminate(); }, 250);
    timer.unref?.();
  }

  function revokeConnections(reason = "Access changed") {
    accessRevision += 1;
    for (const peer of peers) peer.authenticated = false;
    updateClientCount();
    for (const peer of peers) closePeer(peer, 1008, reason);
  }

  function envelope(peer, type, payload) {
    return { version: PROTOCOL_VERSION, instanceId, seq: peer.seq, type, timestamp: Date.now(), ...payload };
  }

  function send(peer, type, payload) {
    if (!peer.authenticated || peer.ws.readyState !== WebSocket.OPEN) return false;
    const serialized = JSON.stringify(envelope(peer, type, payload));
    if (peer.ws.bufferedAmount + Buffer.byteLength(serialized) > limits.maxBufferedBytes) {
      closePeer(peer, 1013, "Client is too slow"); return false;
    }
    try {
      peer.ws.send(serialized, error => { if (error) closePeer(peer, 1011, "Send failed"); });
      return true;
    } catch { closePeer(peer, 1011, "Send failed"); return false; }
  }

  function refreshView(snapshot) {
    if (status === "off" && !desired.externalApiEnabled) return;
    if (!Array.from(peers).some(peer => peer.authenticated)) return;
    if (refreshing) { refreshAgain = true; return; }
    refreshing = true;
    try {
      const source = snapshot || getSessionSnapshot();
      const permissions = permissionApi?.snapshot() || [];
      for (const peer of peers) {
        if (!revalidatePeer(peer)) continue;
        const next = peerProjection(peer, source, permissions);
        if (!peer.view) continue; // Initial snapshot has not been sent yet.
        const delta = diffExternalSnapshots(peer.view, next);
        peer.view = next;
        if (!delta) continue;
        // Scope filtering has its own sequence: invisible changes never make
        // read-only clients believe they missed a message.
        peer.seq += 1;
        if (send(peer, "update", delta)) permissionApi?.markDelivered(delta.upsert.permissions.map(record => record.requestId));
      }
      updateClientCount();
    } catch {
      // No broad fallback projection when either owner cannot be read.
    } finally {
      refreshing = false;
      if (refreshAgain) { refreshAgain = false; queueMicrotask(() => refreshView()); }
    }
  }

  const unsubscribe = permissionApi?.subscribe(() => refreshView());
  const unsubscribeClients = clientStore.subscribe(() => {
    // Access withdrawal is independent of snapshot availability. A failed
    // Dashboard read must not retain revoked sockets or phantom reviewers.
    for (const peer of peers) revalidatePeer(peer);
    updateClientCount();
    syncTrustClients();
    syncPetSubscriptions();
    refreshView();
  });

  function getStatus() {
    return {
      status, errorCode, port: actualPort, host: boundHost, clients: clientCount(),
      lanAddresses: boundHost === "0.0.0.0" ? lanAddresses() : [],
      wsPath: WS_PATH, examplePath: "/api/v1/example/",
      petPath: PET_PATH, petSubscribers: Array.from(peers).filter(peer => peer.petSubscribed && canWatchPet(peer)).length,
      pet: petChannel?.getStatus() || { active: false, cacheBytes: 0, cacheEntries: 0, preparing: false, workerStarts: 0, bundlesBuilt: 0 },
      capabilities: { focus: policy().externalApiFocusEnabled, ...interactionCapabilities(), pet: policy().externalApiPetEnabled },
    };
  }

  function getClients() {
    try {
      return { status: "ok", maxClients: MAX_REGISTERED_CLIENTS, clients: clientStore.list().map(client => ({ ...client,
        connections: Array.from(peers).filter(peer => peer.authenticated && peer.client.id === client.id).length,
      })) };
    } catch (error) { return { status: "error", code: error.code || "TOKEN_UNREADABLE", clients: [] }; }
  }

  function credentialResult(operation, copiesToken = false) {
    try {
      const result = operation();
      if (!copiesToken) return { status: "ok", ...(result ? { client: result } : {}) };
      try {
        if (typeof options.copyToken !== "function") throw new Error("clipboard unavailable");
        options.copyToken(result.token);
      } catch {
        return { status: "error", code: "TOKEN_COPY_FAILED", client: result.client, credentialIssued: true };
      }
      return { status: "ok", client: result.client, copied: true };
    } catch (error) { return { status: "error", code: error.code || "TOKEN_WRITE_FAILED" }; }
  }

  function validateCommand(message) {
    if (!exactKeys(message, ["version", "type", "instanceId", "id", "name", "args"])
      || message.version !== PROTOCOL_VERSION || message.type !== "command"
      || !COMMAND_ID_RE.test(message.id) || typeof message.id !== "string") return "invalid";
    if (message.instanceId !== instanceId) return "stale_instance";
    if (message.name === "pet.subscribe" || message.name === "pet.unsubscribe") return exactKeys(message.args, []) ? null : "invalid";
    if (message.name === "session.focus") {
      return exactKeys(message.args, ["sessionId"]) && typeof message.args.sessionId === "string"
        && message.args.sessionId.length > 0 ? null : "invalid";
    }
    if (message.name === "permission.decide") {
      return exactKeys(message.args, ["requestId", "decision"]) && typeof message.args.requestId === "string"
        && message.args.requestId.length > 0 && message.args.requestId.length <= 64
        && ["allow", "deny"].includes(message.args.decision) ? null : "invalid";
    }
    const args = message.args;
    const requestId = args && typeof args.requestId === "string" && args.requestId.length > 0 && args.requestId.length <= 64;
    if (message.name === "permission.answer") return requestId && exactKeys(args, ["requestId", "answers"]) ? null : "invalid";
    if (message.name === "permission.reviewPlan") return requestId
      && ((args.decision === "accept" && exactKeys(args, ["requestId", "decision"]))
        || (args.decision === "feedback" && typeof args.feedback === "string" && exactKeys(args, ["requestId", "decision", "feedback"]))) ? null : "invalid";
    if (message.name === "permission.beginSessionTrust") return requestId && exactKeys(args, ["requestId"]) ? null : "invalid";
    if (message.name === "permission.confirmSessionTrust") return requestId && exactKeys(args, ["requestId", "confirmationId"])
      && typeof args.confirmationId === "string" && args.confirmationId.length <= 64 ? null : "invalid";
    if (message.name === "permission.revokeSessionTrust") return exactKeys(args, ["grantId"])
      && typeof args.grantId === "string" && args.grantId.length > 0 && args.grantId.length <= 64 ? null : "invalid";
    return "unsupported";
  }

  async function executeCommand(peer, message) {
    const rejected = validateCommand(message);
    if (rejected) return { status: rejected };
    const livePolicy = policy();
    if (!revalidatePeer(peer) || !livePolicy.externalApiEnabled) return { status: "forbidden" };
    if (message.name === "pet.unsubscribe") {
      peer.petSubscribed = false; syncPetSubscriptions();
      return { status: "unsubscribed" };
    }
    if (message.name === "pet.subscribe") {
      if (!canWatchPet(peer) || typeof options.getPetSource !== "function" || typeof options.subscribePetSource !== "function") return { status: "forbidden" };
      if (!peer.petSubscribed) {
        peer.petSubscribed = true; syncPetSubscriptions();
        sendPet(peer, petChannel.snapshot());
      }
      return { status: "subscribed" };
    }
    const context = { connectionId: peer.connectionId, clientId: peer.client.id };
    if (message.name === "permission.decide") {
      if (!livePolicy.externalApiApprovalEnabled || !peer.client.scopes.includes("approve") || !permissionApi) return { status: "forbidden" };
      return permissionApi.submit(message.args.requestId, message.args.decision, null, context);
    }
    const commandScope = { "permission.answer": "answer", "permission.reviewPlan": "plan",
      "permission.beginSessionTrust": "trust", "permission.confirmSessionTrust": "trust", "permission.revokeSessionTrust": "trust" }[message.name];
    if (commandScope) {
      if (!interactionCapabilities()[commandScope] || !peer.client.scopes.includes(commandScope) || !permissionApi) return { status: "forbidden" };
      const args = message.args;
      if (message.name === "permission.answer") return permissionApi.submit(args.requestId, "answer", args.answers, context);
      if (message.name === "permission.reviewPlan") return permissionApi.submit(args.requestId,
        args.decision === "accept" ? "plan-accept" : "plan-feedback", args.feedback, context);
      if (message.name === "permission.beginSessionTrust") return permissionApi.beginSessionTrust(args.requestId, context, {
        title: options.translate?.("sessionAutomationConfirmTitle") || "Trust this session for ordinary tools?",
        detail: options.translate?.("sessionAutomationConfirmDetail") || "Allow the current request and enable Auto tools for this live session. Future eligible tool requests may run without asking. Questions, plan review and safety holds retain their own rules. You can revoke this session grant here or in Dashboard; it also ends with the session or Clawd restart.",
      });
      if (message.name === "permission.confirmSessionTrust") return permissionApi.confirmSessionTrust(args.requestId, args.confirmationId, context);
      return permissionApi.revokeSessionTrust(args.grantId, context);
    }
    if (!livePolicy.externalApiFocusEnabled || !peer.client.scopes.includes("focus")) return { status: "forbidden" };
    const snapshot = getSessionSnapshot();
    const row = snapshot?.sessions?.find(entry => entry.id === message.args.sessionId);
    if (!row) return { status: "not_found" };
    if (typeof options.isAgentEnabled === "function" && !options.isAgentEnabled(row.agentId)) return { status: "unavailable" };
    if (row.canFocus !== true) return { status: "unavailable", reason: row.focusUnavailableReason || "unavailable" };
    const dispatched = await focusSession(row.id, { requestSource: "external-api" });
    return { status: dispatched === true ? "dispatched" : "unavailable" };
  }

  function onMessage(peer, bytes, binary) {
    if (peer.ws.readyState !== WebSocket.OPEN) return;
    if (binary) { closePeer(peer, 1008, "JSON text required"); return; }
    let message;
    try { message = JSON.parse(bytes.toString()); }
    catch { closePeer(peer, 1008, "Invalid JSON"); return; }
    if (!hasBoundedJsonDepth(message, limits.maxJsonDepth)) {
      closePeer(peer, 1008, "JSON nesting limit exceeded"); return;
    }
    if (!peer.authenticated) {
      if (!exactKeys(message, ["version", "type", "token"])
        || message.version !== PROTOCOL_VERSION || message.type !== "authenticate"
        || status !== "running" || !policy().externalApiEnabled
        || peer.revision !== accessRevision) {
        closePeer(peer, 1008, "Authentication failed"); return;
      }
      let principal;
      try { principal = clientStore.authenticate(message.token); } catch {}
      if (!principal) { closePeer(peer, 1008, "Authentication failed"); return; }
      clearTimeout(peer.authTimer);
      // Capture both owners before joining the update set. The synchronous
      // sends below guarantee ready -> snapshot -> updates for this client.
      refreshView();
      peer.client = principal.client;
      peer.credentialHash = principal.credentialHash;
      peer.authenticated = true;
      try {
        peer.view = peerProjection(peer, getSessionSnapshot(), permissionApi?.snapshot() || []);
      } catch { closePeer(peer, 1011, "Snapshot unavailable"); return; }
      if (!send(peer, "ready", { client: peer.client, capabilities: peer.view.capabilities })) return;
      if (!send(peer, "snapshot", peer.view)) return;
      updateClientCount();
      permissionApi?.markDelivered(peer.view.permissions.map(record => record.requestId));
      return;
    }
    if (!revalidatePeer(peer)) return;
    const now = Date.now();
    if (now - peer.rateStart >= 60000) { peer.rateStart = now; peer.rateCount = 0; }
    if (++peer.rateCount > limits.commandsPerMinute) { closePeer(peer, 1008, "Command rate exceeded"); return; }
    const id = typeof message?.id === "string" && COMMAND_ID_RE.test(message.id) ? message.id : null;
    let fingerprint;
    try { fingerprint = JSON.stringify(message); }
    catch { closePeer(peer, 1008, "Invalid command JSON"); return; }
    const cached = id && peer.results.get(id);
    if (cached && cached.fingerprint !== fingerprint) { send(peer, "command_result", { id, status: "invalid" }); return; }
    const operation = cached?.operation || executeCommand(peer, message).catch(() => ({ status: "unavailable" }));
    if (id && !cached) {
      peer.results.set(id, { fingerprint, operation });
      if (peer.results.size > limits.resultCacheSize) peer.results.delete(peer.results.keys().next().value);
    }
    operation.then(result => {
      if (peer.revision === accessRevision) send(peer, "command_result", { id, ...result });
    });
  }

  function accept(ws) {
    const peer = { ws, authenticated: false, revision: accessRevision, lastPong: Date.now(),
      client: null, credentialHash: null, seq: 0, view: null,
      connectionId: crypto.randomUUID(),
      petSubscribed: false, petRevision: 0,
      results: new Map(), rateStart: Date.now(), rateCount: 0 };
    peers.add(peer);
    peer.authTimer = setTimeout(() => closePeer(peer, 1008, "Authentication timed out"), limits.authTimeoutMs);
    peer.authTimer.unref?.();
    ws.on("message", (bytes, binary) => onMessage(peer, bytes, binary));
    ws.on("pong", () => { peer.lastPong = Date.now(); });
    ws.on("error", () => closePeer(peer, 1011, "Connection failed"));
    ws.on("close", () => { clearTimeout(peer.authTimer); peers.delete(peer); updateClientCount(); syncPetSubscriptions(); });
  }

  function serveExample(req, res) {
    let url;
    try { url = new URL(req.url, "http://localhost"); } catch { res.writeHead(400); res.end(); return; }
    const assetId = !url.search && PET_ASSET_PATH.exec(url.pathname)?.[1];
    const assetHeaders = { "Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "ETag, Content-Length",
      "Vary": "Authorization", "Cache-Control": "private, no-cache" };
    if (assetId && req.method === "OPTIONS") {
      // Bearer-only CORS for browser-based device bridges. No cookies or
      // ambient credentials, and preflight never reads or prepares an asset.
      res.writeHead(204, { ...assetHeaders, "Cache-Control": "no-store", "Access-Control-Allow-Methods": "GET, HEAD",
        "Access-Control-Allow-Headers": "Authorization, If-None-Match", "Access-Control-Max-Age": "300" });
      res.end(); return;
    }
    if (assetId && ["GET", "HEAD"].includes(req.method)) {
      const token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || "")?.[1];
      let principal;
      try { if (token) principal = clientStore.authenticate(token); } catch {}
      if (!principal) { res.writeHead(401, { ...assetHeaders, "Cache-Control": "no-store" }); res.end(); return; }
      if (!hasPetSubscription(principal)) { res.writeHead(403, { ...assetHeaders, "Cache-Control": "no-store" }); res.end(); return; }
      const asset = petChannel?.getAsset(assetId);
      if (!asset) { res.writeHead(404, { ...assetHeaders, "Cache-Control": "no-store" }); res.end(); return; }
      const etag = '"' + asset.id + '"';
      const headers = { ...assetHeaders, "Content-Type": asset.mime, "ETag": etag,
        "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox", };
      if (req.headers["if-none-match"] === etag) { res.writeHead(304, headers); res.end(); return; }
      if (req.method !== "HEAD" && (assetResponses.size >= limits.maxAssetResponses
        || Array.from(assetResponses.values()).filter(value => value.client.id === principal.client.id).length >= limits.maxAssetResponsesPerClient)) {
        res.writeHead(429, { ...assetHeaders, "Cache-Control": "no-store", "Retry-After": "1" }); res.end(); return;
      }
      if (req.method !== "HEAD") {
        assetResponses.set(res, principal);
        const deadline = setTimeout(() => res.destroy(), 20000); deadline.unref?.();
        const finish = () => { clearTimeout(deadline); assetResponses.delete(res); };
        res.once("finish", finish); res.once("close", finish);
      }
      res.writeHead(200, { ...headers, "Content-Length": asset.bytes.length });
      res.end(req.method === "HEAD" ? undefined : asset.bytes); return;
    }
    const item = url.search ? null : STATIC_FILES.get(url.pathname);
    if (!item || !["GET", "HEAD"].includes(req.method)) { res.writeHead(404); res.end(); return; }
    fs.readFile(path.join(EXAMPLE_ROOT, item[0]), (error, data) => {
      if (error) { res.writeHead(404); res.end(); return; }
      // The pet page accepts a user-selected WS endpoint. Its image GETs use
      // that endpoint's HTTP(S) origin; CORS alone cannot relax this CSP.
      // Keep the session board's existing connection policy unchanged.
      const connectSources = url.pathname.startsWith(PET_PATH)
        ? "'self' ws: wss: http: https:" : "'self' ws: wss:";
      res.writeHead(200, {
        "Content-Type": item[1], "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src blob: data:; connect-src "
          + connectSources + "; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'",
      });
      res.end(req.method === "HEAD" ? undefined : data);
    });
  }

  async function stop() {
    clearInterval(heartbeat); heartbeat = null;
    revokeConnections("Server stopped");
    const oldServer = server; const oldWss = wss;
    server = null; wss = null; actualPort = null; boundHost = null;
    status = "off";
    if (!oldServer) return;
    await new Promise(resolve => {
      const timer = setTimeout(() => {
        for (const peer of peers) peer.ws.terminate();
        oldServer.closeAllConnections?.();
      }, 250);
      oldWss?.close();
      oldServer.close(() => { clearTimeout(timer); resolve(); });
      oldServer.closeIdleConnections?.();
    });
  }

  async function start(settings) {
    status = "starting"; errorCode = null;
    try { clientStore.ensure(); }
    catch (error) { status = "error"; errorCode = error.code || "TOKEN_UNREADABLE"; return; }
    const candidate = http.createServer(serveExample);
    candidate.headersTimeout = 5000;
    candidate.requestTimeout = 5000;
    const sockets = new WebSocketServer({ noServer: true, maxPayload: limits.maxPayload, perMessageDeflate: false });
    candidate.on("upgrade", (req, socket, head) => {
      if (req.url !== WS_PATH || status !== "running" || !policy().externalApiEnabled || peers.size >= limits.maxClients) {
        socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n"); return;
      }
      sockets.handleUpgrade(req, socket, head, accept);
    });
    sockets.on("error", () => { /* Per-socket failures are handled by accept. */ });
    candidate.on("clientError", (_error, socket) => socket.destroy());
    const listenPort = options.listenPort === undefined ? settings.externalApiPort : options.listenPort;
    const host = settings.externalApiLanEnabled ? "0.0.0.0" : "127.0.0.1";
    try {
      await new Promise((resolve, reject) => {
        candidate.once("error", reject);
        candidate.listen(listenPort, host, () => { candidate.removeListener("error", reject); resolve(); });
      });
    } catch (error) {
      sockets.close(); status = "error";
      errorCode = error.code === "EADDRINUSE" ? "PORT_IN_USE" : "LISTEN_FAILED";
      return;
    }
    server = candidate; wss = sockets; actualPort = candidate.address().port; boundHost = host;
    instanceId = crypto.randomUUID(); status = "running";
    candidate.on("error", () => { errorCode = "LISTEN_FAILED"; void reconcile({ ...policy(), externalApiEnabled: false }); });
    refreshView();
    heartbeat = setInterval(() => {
      refreshView();
      for (const peer of peers) {
        if (Date.now() - peer.lastPong > limits.clientTimeoutMs) { closePeer(peer, 1001, "Heartbeat timed out"); continue; }
        if (peer.ws.readyState === WebSocket.OPEN) { try { peer.ws.ping(); } catch { closePeer(peer, 1011, "Heartbeat failed"); } }
      }
    }, limits.heartbeatMs);
    heartbeat.unref?.();
  }

  function reconcile(settings) {
    desired = normalizeSettings(settings);
    const requested = desired;
    permissionApi?.setCapabilities(interactionCapabilities());
    syncTrustClients();
    syncPetSubscriptions();
    updateClientCount();
    if (!requested.externalApiEnabled || (server && (
      boundHost !== (requested.externalApiLanEnabled ? "0.0.0.0" : "127.0.0.1")
      || (options.listenPort === undefined && actualPort !== requested.externalApiPort)))) revokeConnections();
    refreshView();
    lifecycle = lifecycle.catch(() => {}).then(async () => {
      if (requested !== desired) return;
      if (!requested.externalApiEnabled || disposed) { await stop(); return; }
      const host = requested.externalApiLanEnabled ? "0.0.0.0" : "127.0.0.1";
      if (server && (boundHost !== host || (options.listenPort === undefined && actualPort !== requested.externalApiPort))) await stop();
      if (!server) await start(requested);
      if (requested !== desired || disposed) await stop();
    });
    return lifecycle;
  }

  return Object.freeze({
    reconcile, getStatus, getClients, onSnapshot: refreshView,
    createClient(payload) {
      if (!exactKeys(payload, ["name", "scopes"])) return { status: "error", code: "CLIENT_INPUT_INVALID" };
      return credentialResult(() => clientStore.create(payload), true);
    },
    updateClient(payload) {
      if (!exactKeys(payload, ["id", "name", "scopes"])) return { status: "error", code: "CLIENT_INPUT_INVALID" };
      return credentialResult(() => clientStore.update(payload));
    },
    rotateClientToken(payload) {
      if (!exactKeys(payload, ["id"])) return { status: "error", code: "CLIENT_INPUT_INVALID" };
      return credentialResult(() => clientStore.rotate(payload), true);
    },
    revokeClient(payload) {
      if (!exactKeys(payload, ["id"])) return { status: "error", code: "CLIENT_INPUT_INVALID" };
      return credentialResult(() => clientStore.revoke(payload));
    },
    async cleanup() {
      disposed = true; unsubscribe?.(); unsubscribeClients?.(); permissionApi?.setCapabilities({});
      await reconcile({ externalApiEnabled: false });
    },
  });
}

module.exports = { createExternalSessionApi, normalizeSettings, PROTOCOL_VERSION, WS_PATH, DEFAULT_PORT, LIMITS };
