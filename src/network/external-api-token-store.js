"use strict";

const crypto = require("node:crypto");
const fsDefault = require("node:fs");
const path = require("node:path");

const TOKEN_RE = /^[a-f0-9]{64}$/;
const CLIENT_ID_RE = /^c_[a-f0-9]{24}$/;
const KIND = "clawd.external-session-api";
const SCOPES = Object.freeze(["state", "focus", "approve", "answer", "plan", "trust", "pet"]);
const MAX_CLIENTS = 20;
const MAX_STORE_BYTES = 64 * 1024;
const LEGACY_CLIENT_NAME = "Legacy shared client";

function credentialError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function tokensEqual(left, right) {
  return typeof left === "string" && TOKEN_RE.test(left)
    && typeof right === "string" && TOKEN_RE.test(right)
    && crypto.timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

function hashToken(token) {
  return crypto.createHash("sha256").update(Buffer.from(token, "hex")).digest("hex");
}

function normalizeScopes(value = ["state"]) {
  if (!Array.isArray(value) || !value.includes("state") || value.length > SCOPES.length
    || new Set(value).size !== value.length || value.some(scope => !SCOPES.includes(scope))) {
    throw credentialError("CLIENT_SCOPES_INVALID");
  }
  return SCOPES.filter(scope => value.includes(scope));
}

function normalizeName(value) {
  if (typeof value !== "string" || !value.trim() || Array.from(value.trim()).length > 80
    || /[\u0000-\u001f\u007f-\u009f\u061c\u200e-\u200f\u202a-\u202e\u2066-\u2069]/.test(value)
    || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)) throw credentialError("CLIENT_NAME_INVALID");
  return value.trim();
}

function publicClient(record) {
  return { id: record.id, name: record.name, scopes: [...record.scopes],
    createdAt: record.createdAt, updatedAt: record.updatedAt, origin: record.origin };
}

function validateDocument(value) {
  if (!value || value.version !== 2 || value.kind !== KIND
    || !Number.isSafeInteger(value.revision) || value.revision < 0
    || !Array.isArray(value.clients) || value.clients.length > MAX_CLIENTS) throw credentialError("TOKEN_INVALID");
  const ids = new Set();
  const hashes = new Set();
  for (const record of value.clients) {
    try {
      if (!record || typeof record.id !== "string" || !CLIENT_ID_RE.test(record.id) || ids.has(record.id)
        || typeof record.tokenHash !== "string" || !TOKEN_RE.test(record.tokenHash) || hashes.has(record.tokenHash)
        || !["issued", "legacy"].includes(record.origin)
        || !Number.isFinite(record.createdAt) || !Number.isFinite(record.updatedAt)
        || record.createdAt < 0 || record.updatedAt < record.createdAt) throw credentialError("TOKEN_INVALID");
      record.name = normalizeName(record.name);
      record.scopes = normalizeScopes(record.scopes);
    } catch { throw credentialError("TOKEN_INVALID"); }
    ids.add(record.id); hashes.add(record.tokenHash);
  }
  // Rebuild explicitly: plaintext and unknown fields never enter metadata.
  return { version: 2, kind: KIND, revision: value.revision,
    clients: value.clients.map(record => ({ ...publicClient(record), tokenHash: record.tokenHash })) };
}

// Replaces the old plaintext document in the same private file. Tokens are
// issued once; only hashes persist. Migration makes the old token one client
// and never reimports it after a restart or revocation.
function createExternalApiClientStore({ filePath, fs = fsDefault, platform = process.platform,
  now = Date.now, legacyScopes = () => ["state"] } = {}) {
  if (!filePath || !path.isAbsolute(filePath)) throw new TypeError("absolute token filePath required");
  const listeners = new Set();

  function read() {
    let stat;
    try { stat = fs.lstatSync(filePath); }
    catch (error) { if (error.code === "ENOENT") return undefined; throw credentialError("TOKEN_UNREADABLE"); }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_STORE_BYTES) throw credentialError("TOKEN_INVALID");
    let fd;
    try {
      const constants = fsDefault.constants;
      fd = fs.openSync(filePath, constants.O_RDONLY | (platform === "win32" ? 0 : (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0)));
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.size > MAX_STORE_BYTES
        || (stat.ino && opened.ino && stat.ino !== opened.ino)) throw credentialError("TOKEN_INVALID");
      if (platform !== "win32") fs.fchmodSync(fd, 0o600);
      const buffer = Buffer.alloc(MAX_STORE_BYTES + 1);
      let bytes = 0, count;
      do { count = fs.readSync(fd, buffer, bytes, buffer.length - bytes, null); bytes += count; }
      while (count > 0 && bytes < buffer.length);
      if (bytes > MAX_STORE_BYTES) throw credentialError("TOKEN_INVALID");
      return JSON.parse(buffer.toString("utf8", 0, bytes));
    } catch (error) { throw credentialError(error.code === "TOKEN_INVALID" ? "TOKEN_INVALID" : "TOKEN_UNREADABLE"); }
    finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch {} } }
  }

  function write(document, event) {
    const temporary = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
    let fd = null, committed = false;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      try {
        const stat = fs.lstatSync(filePath);
        if (!stat.isFile() || stat.isSymbolicLink()) throw credentialError("TOKEN_INVALID");
      } catch (error) { if (error.code !== "ENOENT") throw error; }
      fd = fs.openSync(temporary, "wx", 0o600);
      if (platform !== "win32") fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, JSON.stringify(document) + "\n", "utf8");
      fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
      fs.renameSync(temporary, filePath); committed = true;
    } catch (error) { throw credentialError(error.code === "TOKEN_INVALID" ? "TOKEN_INVALID" : "TOKEN_WRITE_FAILED"); }
    finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch {} }
      if (!committed) { try { fs.unlinkSync(temporary); } catch {} }
    }
    for (const listener of listeners) { try { listener(Object.freeze(event)); } catch {} }
  }

  function load() {
    const record = read();
    if (record === undefined) return { version: 2, kind: KIND, revision: 0, clients: [] };
    if (record && record.version === 1 && record.kind === KIND && typeof record.token === "string" && TOKEN_RE.test(record.token)) {
      const createdAt = now();
      const client = { id: "c_" + crypto.randomBytes(12).toString("hex"), name: LEGACY_CLIENT_NAME,
        scopes: normalizeScopes(legacyScopes()), tokenHash: hashToken(record.token), createdAt, updatedAt: createdAt, origin: "legacy" };
      const migrated = { version: 2, kind: KIND, revision: 1, clients: [client] };
      write(migrated, { type: "migrated", clientId: client.id });
      return migrated;
    }
    return validateDocument(record);
  }

  function getRecord(document, id) {
    if (typeof id !== "string" || !CLIENT_ID_RE.test(id)) throw credentialError("CLIENT_ID_INVALID");
    const record = document.clients.find(client => client.id === id);
    if (!record) throw credentialError("CLIENT_NOT_FOUND");
    return record;
  }

  function issue(name, scopes, document, previous = null) {
    const token = crypto.randomBytes(32).toString("hex");
    const timestamp = now();
    const record = previous || { id: "c_" + crypto.randomBytes(12).toString("hex"), createdAt: timestamp, origin: "issued" };
    Object.assign(record, { name, scopes, tokenHash: hashToken(token), updatedAt: timestamp });
    if (!previous) document.clients.push(record);
    document.revision += 1;
    write(document, { type: previous ? "rotated" : "created", clientId: record.id });
    return { client: publicClient(record), token };
  }

  return Object.freeze({
    ensure() { const document = load(); if (!document.revision) write({ ...document, revision: 1 }, { type: "initialized" }); return document.clients.map(publicClient); },
    list: () => load().clients.map(publicClient),
    subscribe(listener) { if (typeof listener !== "function") throw new TypeError("listener required"); listeners.add(listener); return () => listeners.delete(listener); },
    authenticate(token) {
      if (typeof token !== "string" || !TOKEN_RE.test(token)) return null;
      const tokenHash = hashToken(token);
      const client = load().clients.find(record => tokensEqual(record.tokenHash, tokenHash));
      return client ? { client: publicClient(client), credentialHash: tokenHash } : null;
    },
    resolveClient(id, credentialHash) {
      const record = load().clients.find(client => client.id === id);
      return record && tokensEqual(record.tokenHash, credentialHash) ? publicClient(record) : null;
    },
    create({ name, scopes } = {}) {
      const normalizedName = normalizeName(name), normalizedScopes = normalizeScopes(scopes);
      const document = load();
      if (document.clients.length >= MAX_CLIENTS) throw credentialError("CLIENT_LIMIT");
      return issue(normalizedName, normalizedScopes, document);
    },
    update({ id, name, scopes } = {}) {
      const document = load(); const record = getRecord(document, id);
      const nextName = name === undefined ? record.name : normalizeName(name);
      const nextScopes = scopes === undefined ? record.scopes : normalizeScopes(scopes);
      if (nextName !== record.name || JSON.stringify(nextScopes) !== JSON.stringify(record.scopes)) {
        Object.assign(record, { name: nextName, scopes: nextScopes, updatedAt: now() });
        document.revision += 1; write(document, { type: "updated", clientId: id });
      }
      return publicClient(record);
    },
    rotate({ id } = {}) { const document = load(); const record = getRecord(document, id); return issue(record.name, record.scopes, document, record); },
    revoke({ id } = {}) {
      const document = load(); getRecord(document, id);
      document.clients = document.clients.filter(client => client.id !== id);
      document.revision += 1; write(document, { type: "revoked", clientId: id });
    },
  });
}

module.exports = { createExternalApiClientStore, tokensEqual, TOKEN_RE, SCOPES, MAX_CLIENTS, LEGACY_CLIENT_NAME, normalizeScopes, normalizeName };
