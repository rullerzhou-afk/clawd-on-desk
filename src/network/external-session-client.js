"use strict";

(function exportClient(root) {
  function normalizeEndpoint(value) {
    const url = new URL(value);
    if (url.protocol === "http:") url.protocol = "ws:";
    if (url.protocol === "https:") url.protocol = "wss:";
    if (!["ws:", "wss:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error("Use a ws:// or wss:// endpoint without credentials or query parameters");
    }
    if (url.pathname === "/") url.pathname = "/api/v1/ws";
    if (url.pathname !== "/api/v1/ws") throw new Error("Expected /api/v1/ws");
    return url.href;
  }

  class ExternalSessionClient {
    constructor({ url, token, WebSocket: Socket = root.WebSocket, reconnect = true, onState = () => {}, onStatus = () => {}, onPet = () => {} }) {
      this.url = normalizeEndpoint(url);
      if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) throw new Error("A 64-character API token is required");
      this.token = token;
      this.Socket = Socket;
      this.reconnect = reconnect;
      this.onState = onState;
      this.onStatus = onStatus;
      this.onPet = onPet;
      this.petRevision = 0;
      this.data = null;
      this.ws = null;
      this.instanceId = null;
      this.pending = new Map();
      this.stopped = true;
      this.retryMs = 300;
      this.nextId = 1;
    }

    connect() {
      this.stopped = false;
      // Returning from a page-cache suspension can request reconnect before
      // the old socket's close event arrives. Preserve that intent so close
      // schedules the normal fresh authentication instead of leaving it idle.
      if (this.ws) return;
      clearTimeout(this.retryTimer);
      this.onStatus("connecting");
      const ws = new this.Socket(this.url);
      this.ws = ws;
      ws.addEventListener("open", () => {
        if (this.ws === ws) ws.send(JSON.stringify({ version: 1, type: "authenticate", token: this.token }));
      });
      ws.addEventListener("message", event => {
        if (this.ws !== ws) return;
        try { this.receive(JSON.parse(typeof event.data === "string" ? event.data : event.data.toString())); }
        catch { this.resync(); }
      });
      ws.addEventListener("error", () => { if (this.ws === ws) this.onStatus("connection_error"); });
      ws.addEventListener("close", event => {
        if (this.ws !== ws) return;
        this.ws = null; this.instanceId = null; this.data = null;
        this.petRevision = 0; this.onPet(null);
        this.rejectPending(); this.onState(null);
        this.onStatus(event.code === 1008 ? "access_changed" : "disconnected");
        if (!this.stopped && this.reconnect && event.code !== 1008) {
          this.retryTimer = setTimeout(() => this.connect(), this.retryMs);
          this.retryMs = Math.min(this.retryMs * 2, 5000);
        }
      });
    }

    receive(message) {
      if (!message || message.version !== 1 || typeof message.instanceId !== "string"
        || !Number.isSafeInteger(message.seq) || message.seq < 0) throw new Error("Invalid envelope");
      if (message.type === "ready") {
        if (this.instanceId) throw new Error("Unexpected ready");
        this.instanceId = message.instanceId; return;
      }
      if (!this.instanceId || message.instanceId !== this.instanceId) throw new Error("Server instance changed");
      if (message.type === "snapshot") {
        if (this.data) throw new Error("Unexpected snapshot");
        for (const key of ["sessions", "harnesses", "permissions", "orderedIds"]) {
          if (!Array.isArray(message[key])) throw new Error("Invalid snapshot");
        }
        this.data = { instanceId: message.instanceId, seq: message.seq, client: message.client || null, capabilities: message.capabilities,
          sessions: message.sessions, harnesses: message.harnesses, permissions: message.permissions,
          sessionGrants: Array.isArray(message.sessionGrants) ? message.sessionGrants : [], orderedIds: message.orderedIds };
        this.retryMs = 300; this.onStatus("connected"); this.onState(this.data); return;
      }
      if (message.type === "command_result") {
        const operation = this.pending.get(message.id);
        if (operation) { clearTimeout(operation.timer); this.pending.delete(message.id); operation.resolve(message); }
        return;
      }
      if (message.type === "pet") {
        if (!this.data || !Number.isSafeInteger(message.revision) || message.revision !== this.petRevision + 1
          || !["loading", "ready", "unavailable", "forbidden"].includes(message.status)) throw new Error("Invalid pet update");
        this.petRevision = message.revision; this.onPet(message); return;
      }
      if (message.type !== "update" || !this.data || message.seq !== this.data.seq + 1) throw new Error("Sequence gap");
      const next = { ...this.data, seq: message.seq, client: message.client || null, capabilities: message.capabilities, orderedIds: message.orderedIds };
      for (const kind of ["sessions", "harnesses", "permissions", "sessionGrants"]) {
        const key = kind === "permissions" ? "requestId" : "id";
        const upserts = kind === "sessionGrants" ? message.upsert?.[kind] || [] : message.upsert?.[kind];
        const removed = kind === "sessionGrants" ? message.removed?.[kind] || [] : message.removed?.[kind];
        if (!Array.isArray(upserts) || !Array.isArray(removed)) throw new Error("Invalid update");
        const records = new Map(this.data[kind].map(record => [record[key], record]));
        for (const id of removed) records.delete(id);
        for (const record of upserts) records.set(record[key], record);
        next[kind] = Array.from(records.values());
      }
      this.data = next; this.onState(this.data);
    }

    command(name, args) {
      if (!this.data || this.ws?.readyState !== 1) return Promise.reject(new Error("Connect and receive a snapshot first"));
      const id = `c_${Date.now()}_${this.nextId++}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("Command outcome unknown; it will not be retried")); }, 8000);
        timer.unref?.();
        this.pending.set(id, { resolve, reject, timer });
        try { this.ws.send(JSON.stringify({ version: 1, type: "command", instanceId: this.instanceId, id, name, args })); }
        catch { clearTimeout(timer); this.pending.delete(id); reject(new Error("Connection closed; command was not retried")); }
      });
    }

    rejectPending() {
      for (const operation of this.pending.values()) { clearTimeout(operation.timer); operation.reject(new Error("Disconnected; command outcome may be unknown and will not be retried")); }
      this.pending.clear();
    }

    resync() {
      this.data = null; this.rejectPending(); this.onState(null); this.onPet(null); this.onStatus("resyncing");
      this.ws?.close(4000, "Snapshot required");
    }

    close() {
      this.stopped = true; clearTimeout(this.retryTimer); this.rejectPending();
      this.ws?.close(1000, "Client closed");
    }
  }

  const exported = { ExternalSessionClient, normalizeEndpoint };
  if (typeof module !== "undefined" && module.exports) module.exports = exported;
  else root.ClawdExternalSessionClient = exported;
})(globalThis);
