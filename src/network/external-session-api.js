"use strict";

const crypto = require("node:crypto");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { WebSocketServer, WebSocket } = require("ws");
const { tokensEqual } = require("./external-api-token-store");
const { projectExternalSessions, diffExternalSnapshots } = require("./external-session-projection");

const PROTOCOL_VERSION = 1;
const WS_PATH = "/api/v1/ws";
const DEFAULT_PORT = 23339;
const COMMAND_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const LIMITS = Object.freeze({
  authTimeoutMs: 5000, heartbeatMs: 30000, clientTimeoutMs: 90000,
  maxClients: 10, maxPayload: 4096, maxBufferedBytes: 1024 * 1024,
  commandsPerMinute: 60, resultCacheSize: 128,
});
const EXAMPLE_ROOT = path.join(__dirname, "external-example");
const STATIC_FILES = new Map([
  ["/api/v1/example/", ["index.html", "text/html; charset=utf-8"]],
  ["/api/v1/example/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/api/v1/example/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/api/v1/example/style.css", ["style.css", "text/css; charset=utf-8"]],
  ["/api/v1/example/client.js", ["../external-session-client.js", "text/javascript; charset=utf-8"]],
]);

function normalizeSettings(settings = {}) {
  return {
    externalApiEnabled: settings.externalApiEnabled === true,
    externalApiLanEnabled: settings.externalApiLanEnabled === true,
    externalApiFocusEnabled: settings.externalApiEnabled === true && settings.externalApiFocusEnabled === true,
    externalApiApprovalEnabled: settings.externalApiEnabled === true && settings.externalApiApprovalEnabled === true,
    externalApiPort: Number.isInteger(settings.externalApiPort) && settings.externalApiPort >= 1
      && settings.externalApiPort <= 65535 ? settings.externalApiPort : DEFAULT_PORT,
  };
}

function exactKeys(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("|") === keys.slice().sort().join("|");
}

function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat().filter(address => address
    && address.family === "IPv4" && !address.internal).map(address => address.address);
}

function createExternalSessionApi(options = {}) {
  const { tokenStore, permissionApi, getSessionSnapshot, focusSession } = options;
  if (!tokenStore || typeof getSessionSnapshot !== "function" || typeof focusSession !== "function") {
    throw new TypeError("external API dependencies required");
  }
  const limits = { ...LIMITS, ...options.limits };
  const peers = new Set();
  let desired = normalizeSettings();
  let server = null;
  let wss = null;
  let heartbeat = null;
  let instanceId = crypto.randomUUID();
  let seq = 0;
  let accessRevision = 0;
  let token = null;
  let status = "off";
  let errorCode = null;
  let actualPort = null;
  let boundHost = null;
  let view = projectExternalSessions();
  let lifecycle = Promise.resolve();
  let disposed = false;

  function policy() {
    try { return normalizeSettings(options.getSettings ? options.getSettings() : desired); }
    catch { return normalizeSettings(); }
  }

  function clientCount() {
    return Array.from(peers).filter(peer => peer.authenticated).length;
  }

  function updateClientCount() { permissionApi?.setConnectedClientCount(clientCount()); }

  function closePeer(peer, code, reason) {
    peer.authenticated = false;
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

  function envelope(type, payload) {
    return { version: PROTOCOL_VERSION, instanceId, seq, type, timestamp: Date.now(), ...payload };
  }

  function send(peer, type, payload) {
    if (!peer.authenticated || peer.ws.readyState !== WebSocket.OPEN) return false;
    const serialized = JSON.stringify(envelope(type, payload));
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
    let next;
    try {
      next = projectExternalSessions(snapshot || getSessionSnapshot(), permissionApi?.snapshot() || [], policy());
    } catch { return; }
    const delta = diffExternalSnapshots(view, next);
    view = next;
    if (!delta) return;
    seq += 1;
    for (const peer of peers) {
      if (send(peer, "update", delta)) permissionApi?.markDelivered(delta.upsert.permissions.map(record => record.requestId));
    }
  }

  const unsubscribe = permissionApi?.subscribe(() => refreshView());

  function getStatus() {
    return {
      status, errorCode, port: actualPort, host: boundHost, clients: clientCount(),
      lanAddresses: boundHost === "0.0.0.0" ? lanAddresses() : [],
      wsPath: WS_PATH, examplePath: "/api/v1/example/",
      capabilities: { focus: policy().externalApiFocusEnabled, approve: policy().externalApiApprovalEnabled },
    };
  }

  function validateCommand(message) {
    if (!exactKeys(message, ["version", "type", "instanceId", "id", "name", "args"])
      || message.version !== PROTOCOL_VERSION || message.type !== "command"
      || !COMMAND_ID_RE.test(message.id) || typeof message.id !== "string") return "invalid";
    if (message.instanceId !== instanceId) return "stale_instance";
    if (message.name === "session.focus") {
      return exactKeys(message.args, ["sessionId"]) && typeof message.args.sessionId === "string"
        && message.args.sessionId.length > 0 ? null : "invalid";
    }
    if (message.name === "permission.decide") {
      return exactKeys(message.args, ["requestId", "decision"]) && typeof message.args.requestId === "string"
        && message.args.requestId.length > 0 && message.args.requestId.length <= 64
        && ["allow", "deny"].includes(message.args.decision) ? null : "invalid";
    }
    return "unsupported";
  }

  async function executeCommand(peer, message) {
    const rejected = validateCommand(message);
    if (rejected) return { status: rejected };
    const livePolicy = policy();
    if (!peer.authenticated || peer.revision !== accessRevision || !livePolicy.externalApiEnabled) return { status: "forbidden" };
    if (message.name === "permission.decide") {
      if (!livePolicy.externalApiApprovalEnabled || !permissionApi) return { status: "forbidden" };
      return permissionApi.decide(message.args.requestId, message.args.decision);
    }
    if (!livePolicy.externalApiFocusEnabled) return { status: "forbidden" };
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
    if (!peer.authenticated) {
      if (!exactKeys(message, ["version", "type", "token"])
        || message.version !== PROTOCOL_VERSION || message.type !== "authenticate"
        || status !== "running" || !policy().externalApiEnabled
        || !tokensEqual(token, message.token) || peer.revision !== accessRevision) {
        closePeer(peer, 1008, "Authentication failed"); return;
      }
      clearTimeout(peer.authTimer);
      // Capture both owners before joining the update set. The synchronous
      // sends below guarantee ready -> snapshot -> updates for this client.
      refreshView();
      peer.authenticated = true;
      if (!send(peer, "ready", { capabilities: view.capabilities })) return;
      if (!send(peer, "snapshot", view)) return;
      updateClientCount();
      permissionApi?.markDelivered(view.permissions.map(record => record.requestId));
      return;
    }
    const now = Date.now();
    if (now - peer.rateStart >= 60000) { peer.rateStart = now; peer.rateCount = 0; }
    if (++peer.rateCount > limits.commandsPerMinute) { closePeer(peer, 1008, "Command rate exceeded"); return; }
    const id = typeof message?.id === "string" && COMMAND_ID_RE.test(message.id) ? message.id : null;
    const fingerprint = JSON.stringify(message);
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
      results: new Map(), rateStart: Date.now(), rateCount: 0 };
    peers.add(peer);
    peer.authTimer = setTimeout(() => closePeer(peer, 1008, "Authentication timed out"), limits.authTimeoutMs);
    peer.authTimer.unref?.();
    ws.on("message", (bytes, binary) => onMessage(peer, bytes, binary));
    ws.on("pong", () => { peer.lastPong = Date.now(); });
    ws.on("error", () => closePeer(peer, 1011, "Connection failed"));
    ws.on("close", () => { clearTimeout(peer.authTimer); peers.delete(peer); updateClientCount(); });
  }

  function serveExample(req, res) {
    let url;
    try { url = new URL(req.url, "http://localhost"); } catch { res.writeHead(400); res.end(); return; }
    const item = url.search ? null : STATIC_FILES.get(url.pathname);
    if (!item || !["GET", "HEAD"].includes(req.method)) { res.writeHead(404); res.end(); return; }
    fs.readFile(path.join(EXAMPLE_ROOT, item[0]), (error, data) => {
      if (error) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, {
        "Content-Type": item[1], "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src ws: wss:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      });
      res.end(req.method === "HEAD" ? undefined : data);
    });
  }

  async function stop() {
    clearInterval(heartbeat); heartbeat = null;
    revokeConnections("Server stopped");
    const oldServer = server; const oldWss = wss;
    server = null; wss = null; token = null; actualPort = null; boundHost = null;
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
    try { token = tokenStore.ensure(); }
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
      sockets.close(); token = null; status = "error";
      errorCode = error.code === "EADDRINUSE" ? "PORT_IN_USE" : "LISTEN_FAILED";
      return;
    }
    server = candidate; wss = sockets; actualPort = candidate.address().port; boundHost = host;
    instanceId = crypto.randomUUID(); seq = 0; status = "running";
    candidate.on("error", () => { errorCode = "LISTEN_FAILED"; void reconcile({ ...policy(), externalApiEnabled: false }); });
    view = projectExternalSessions(); refreshView();
    heartbeat = setInterval(() => {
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
    permissionApi?.setEnabled(requested.externalApiApprovalEnabled);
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
    reconcile, getStatus, onSnapshot: refreshView,
    getToken: () => tokenStore.ensure(),
    rotateToken() {
      // The old token and sockets remain valid if the atomic write fails.
      const next = tokenStore.rotate();
      token = next; revokeConnections("Token rotated"); return { status: "ok" };
    },
    async cleanup() {
      disposed = true; unsubscribe?.(); permissionApi?.setEnabled(false);
      await reconcile({ externalApiEnabled: false });
    },
  });
}

module.exports = { createExternalSessionApi, normalizeSettings, PROTOCOL_VERSION, WS_PATH, DEFAULT_PORT, LIMITS };
