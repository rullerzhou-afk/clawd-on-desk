"use strict";

const crypto = require("node:crypto");
const fsDefault = require("node:fs");
const path = require("node:path");

const TOKEN_RE = /^[a-f0-9]{64}$/;
const KIND = "clawd.external-session-api";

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

// Independent of Mobile credentials and ordinary preference snapshots. Only
// the trusted Settings IPC may retrieve the plaintext value for copying.
function createExternalApiTokenStore({ filePath, fs = fsDefault, platform = process.platform } = {}) {
  if (!filePath || !path.isAbsolute(filePath)) throw new TypeError("absolute token filePath required");

  function read() {
    let stat;
    try { stat = fs.lstatSync(filePath); }
    catch (error) {
      if (error.code === "ENOENT") return null;
      throw credentialError("TOKEN_UNREADABLE");
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) {
      throw credentialError("TOKEN_INVALID");
    }
    let record;
    try {
      if (platform !== "win32") fs.chmodSync(filePath, 0o600);
      record = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch { throw credentialError("TOKEN_UNREADABLE"); }
    if (record?.version !== 1 || record.kind !== KIND || !TOKEN_RE.test(record.token)) {
      throw credentialError("TOKEN_INVALID");
    }
    return record.token;
  }

  function writeNewToken() {
    const token = crypto.randomBytes(32).toString("hex");
    const temporary = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
    let fd = null;
    let committed = false;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      // Refuse to replace links/other objects even for explicit rotation.
      try {
        const stat = fs.lstatSync(filePath);
        if (!stat.isFile() || stat.isSymbolicLink()) throw credentialError("TOKEN_INVALID");
      } catch (error) { if (error.code !== "ENOENT") throw error; }
      fd = fs.openSync(temporary, "wx", 0o600);
      if (platform !== "win32") fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, `${JSON.stringify({ version: 1, kind: KIND, token })}\n`, "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(temporary, filePath);
      committed = true;
      return token;
    } catch (error) {
      throw credentialError(error.code === "TOKEN_INVALID" ? error.code : "TOKEN_WRITE_FAILED");
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch {} }
      if (!committed) { try { fs.unlinkSync(temporary); } catch {} }
    }
  }

  return Object.freeze({
    read,
    ensure: () => read() || writeNewToken(),
    rotate: writeNewToken,
  });
}

module.exports = { createExternalApiTokenStore, tokensEqual, TOKEN_RE };
