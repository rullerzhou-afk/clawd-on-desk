"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const MAX_SCAN_BYTES = 256 * 1024;
const CHUNK_BYTES = 32 * 1024;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function normalizeCodeBuddySessionId(value) {
  if (typeof value !== "string") return null;
  const sid = value.trim();
  if (!sid || sid.length > 512 || /[\u0000-\u001f\u007f]/u.test(sid)
    || ["default", "codebuddy:default", "codebuddy:"].includes(sid.toLowerCase())) return null;
  return sid;
}

// CodeBuddy writes local slash commands and their output as user-role
// transcript records. They are UI bookkeeping, not a conversation prompt.
// Keep the filter tied to these typed wrappers rather than skipping every
// slash-prefixed message (which may legitimately invoke a skill).
function isNonUserPromptText(value) {
  return typeof value === "string"
    && /^<(?:system-reminder|command-name|local-command-stdout|local-command-stderr)(?:\s|>)/i.test(value.trim());
}

function userText(record) {
  if (!record || record.isMeta === true || record.isSidechain === true
    || record.isCompactSummary === true || record.isSynthetic === true) return null;
  const content = record.type === "message" && record.role === "user"
    ? record.content
    : record.type === "user" && record.message ? record.message.content : null;
  if (typeof content === "string") return content.trim() && !isNonUserPromptText(content) ? content : null;
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (!block || !["text", "input_text"].includes(block.type) || typeof block.text !== "string") continue;
    const text = block.text.trim();
    // The native IDE prepends runtime instructions as separate input_text
    // blocks. These are not the user's message or a title source.
    if (!text || isNonUserPromptText(text)) continue;
    return block.text;
  }
  return null;
}

// A hook may first reach Clawd halfway through a turn, after the prompt hook
// has already fired. Read the first human message from this session's own
// transcript, on the machine that owns it. Never send the transcript itself.
// Head reads are bounded and usually stop after the first 32 KiB chunk; no
// prompt-derived title is persisted, and every event can retry a missing file.
// A non-null result also means the first human message was found, even when
// its title is null because the full first line failed the secret filter.
function readTranscriptPromptTitleInfo(payload, extractPromptTitle, options = {}) {
  const sid = normalizeCodeBuddySessionId(payload && payload.session_id);
  const filename = payload && payload.transcript_path;
  if (!sid || !SESSION_ID_RE.test(sid)
    || typeof filename !== "string" || !path.isAbsolute(filename)
    || path.basename(filename) !== sid + ".jsonl"
    || typeof extractPromptTitle !== "function") return null;
  const fsApi = options.fs || fs;
  const env = options.env || process.env;
  const configHome = env.CODEBUDDY_CONFIG_DIR || path.join(options.homedir || os.homedir(), ".codebuddy");
  if (!path.isAbsolute(configHome)) return null;
  let fd;
  try {
    const projects = fsApi.realpathSync(path.join(configHome, "projects"));
    const target = fsApi.realpathSync(filename);
    const relative = path.relative(projects, target);
    if (!relative || relative === ".." || relative.startsWith(".." + path.sep)
      || path.isAbsolute(relative) || path.basename(target) !== sid + ".jsonl") return null;
    const expectedStat = fsApi.statSync(target, { bigint: true });
    if (!expectedStat.isFile()) return null;
    // Do not follow a replacement link after resolving the owning directory.
    // The descriptor identity also catches replacements of parent directories.
    fd = fsApi.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fsApi.fstatSync(fd, { bigint: true });
    // Older Windows Node reports dev=0 for path stats but a real volume id
    // for fd stats. Keep the exact file id check and recheck the canonical path
    // when the path's device id is unavailable, rather than dropping identity.
    const missingDevice = process.platform === "win32" && expectedStat.dev === 0n;
    if (!stat.isFile() || !stat.ino || stat.ino !== expectedStat.ino
      || (!missingDevice && stat.dev !== expectedStat.dev)
      || (missingDevice && fsApi.realpathSync(filename) !== target)) return null;
    const fileSize = Number(stat.size);
    const scanBytes = Math.min(fileSize, MAX_SCAN_BYTES);
    const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, scanBytes));
    let position = 0;
    let pending = Buffer.alloc(0);
    const inspect = (line) => {
      let record;
      try { record = JSON.parse(line.toString("utf8").replace(/^\uFEFF/, "")); } catch { return null; }
      if (!record || typeof record !== "object"
        || (Object.prototype.hasOwnProperty.call(record, "sessionId") && record.sessionId !== sid)
        || (Object.prototype.hasOwnProperty.call(record, "session_id") && record.session_id !== sid)) return null;
      const text = userText(record);
      // Even a secret-looking first prompt ends the search; do not reveal a
      // later message instead merely because it happens to pass the filter.
      return text === null ? null : { title: extractPromptTitle(text) };
    };
    while (position < scanBytes) {
      const bytesRead = fsApi.readSync(fd, chunk, 0, Math.min(chunk.length, scanBytes - position), position);
      if (!bytesRead) break;
      position += bytesRead;
      const data = Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
      let start = 0;
      let newline;
      while ((newline = data.indexOf(10, start)) >= 0) {
        const found = inspect(data.subarray(start, newline));
        if (found) return found;
        start = newline + 1;
      }
      pending = Buffer.from(data.subarray(start));
    }
    if (position === fileSize && pending.length) {
      const found = inspect(pending);
      if (found) return found;
    }
  } catch {
    // Missing, incomplete or unfamiliar transcripts never block the agent.
  } finally {
    if (fd !== undefined) { try { fsApi.closeSync(fd); } catch {} }
  }
  return null;
}

function readTranscriptPromptTitle(payload, extractPromptTitle, options = {}) {
  const info = readTranscriptPromptTitleInfo(payload, extractPromptTitle, options);
  return info ? info.title : null;
}

module.exports = {
  readTranscriptPromptTitle,
  readTranscriptPromptTitleInfo,
  normalizeCodeBuddySessionId,
  isNonUserPromptText,
  MAX_SCAN_BYTES,
};
