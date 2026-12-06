"use strict";

// A read-only response to one local authoritative /state request. This is a
// correlation/liveness contract inside Clawd's existing same-user loopback
// boundary, not a credential and not permission to mutate a conversation.
const crypto = require("crypto");
const path = require("path");
const { SESSION_RE, TURN_RE, supportedVersion } = require("./codebuddy-native-wire");

const HEADER = "X-Clawd-CodeBuddy-Native-Handoff";
const MAX_HEADER_BYTES = 8192;
const NONCE_RE = /^[a-f0-9]{64}$/;
const INSTANCE_RE = /^[A-Za-z0-9_-]{1,128}$/;
const REQUEST_FIELDS = ["v", "nonce", "ownerPid", "port", "instanceGeneration", "hookPid",
  "sessionId", "generationId", "client", "transcriptPath", "event", "runtimeVersion"];
const pid = value => Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff;
const ticks = value => typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value);

function fileTimeBirth(value) {
  if (!value || !Number.isInteger(value.high) || value.high < 0 || value.high > 0xffffffff
    || !Number.isInteger(value.low) || value.low < 0 || value.low > 0xffffffff) return null;
  const fileTime = (BigInt(value.high) << 32n) | BigInt(value.low);
  const dotNetTicks = fileTime + 504911232000000000n;
  return fileTime > 0n && dotNetTicks <= 3155378975999999999n ? dotNetTicks.toString() : null;
}

function validRequest(value) {
  return !!(value && typeof value === "object" && !Array.isArray(value) && value.v === 1
    && typeof value.nonce === "string" && NONCE_RE.test(value.nonce) && pid(value.ownerPid) && pid(value.hookPid)
    && Number.isInteger(value.port) && value.port > 0 && value.port <= 65535
    && typeof value.instanceGeneration === "string" && INSTANCE_RE.test(value.instanceGeneration) && value.client === "CodeBuddyIDE"
    && typeof value.sessionId === "string" && SESSION_RE.test(value.sessionId)
    && typeof value.generationId === "string" && TURN_RE.test(value.generationId)
    && ["SessionStart", "UserPromptSubmit"].includes(value.event)
    && supportedVersion(value.runtimeVersion, value.client)
    && typeof value.transcriptPath === "string" && path.isAbsolute(value.transcriptPath)
    && path.basename(value.transcriptPath) === value.sessionId + ".jsonl"
    && !/[\u0000-\u001f\u007f]/.test(value.transcriptPath)
    && Object.keys(value).every(key => REQUEST_FIELDS.includes(key) || key === "metadata"));
}

function validMetadata(value, hookPid) {
  return !!(value && typeof value === "object" && !Array.isArray(value)
    && pid(value.agentPid) && pid(value.sourcePid)
    && Array.isArray(value.pidChain) && value.pidChain.length > 0 && value.pidChain.length <= 32
    && value.pidChain.every(pid) && new Set(value.pidChain).size === value.pidChain.length
    && value.pidChain[0] === hookPid && value.pidChain.includes(value.agentPid) && value.pidChain.includes(value.sourcePid)
    && ticks(value.hookBirth) && ticks(value.agentBirth) && ticks(value.sourceBirth)
    && (value.editor === null || ["code", "cursor", "codebuddy"].includes(value.editor))
    && Object.keys(value).every(key => ["agentPid", "sourcePid", "pidChain", "editor", "hookBirth", "agentBirth", "sourceBirth"].includes(key)));
}

function encode(value) {
  if (!validRequest(value)) return null;
  const header = Buffer.from(JSON.stringify(value), "utf8").toString("base64");
  return header.length <= MAX_HEADER_BYTES ? header : null;
}

function decode(header) {
  if (typeof header !== "string" || !header.length || header.length > MAX_HEADER_BYTES
    || header.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(header)) return null;
  try {
    const bytes = Buffer.from(header, "base64");
    if (bytes.toString("base64") !== header) return null;
    const value = JSON.parse(bytes.toString("utf8"));
    return validRequest(value) ? value : null;
  } catch { return null; }
}

function runtimeMatches(request, observation) {
  return !!(observation && observation.version === 1 && observation.agentId === "codebuddy"
    && observation.agentMode === "b1a-authoritative" && observation.ownerPid === request.ownerPid
    && observation.port === request.port && observation.instanceGeneration === request.instanceGeneration);
}

function createNativeHandoffRequest(payload, observation, hookPid) {
  if (payload?.headless || payload?.subagent_id || payload?.subagent_type || payload?.subagentId || payload?.subagentType
    || payload?.host || payload?.wsl_distro || payload?.wsl_sourced) return null;
  const value = { v: 1, nonce: crypto.randomBytes(32).toString("hex"), ownerPid: observation?.ownerPid,
    port: observation?.port, instanceGeneration: observation?.instanceGeneration, hookPid,
    sessionId: payload?.session_id, generationId: payload?.generation_id, client: payload?.client,
    transcriptPath: payload?.transcript_path, event: payload?.hook_event_name, runtimeVersion: payload?.version };
  return validRequest(value) && runtimeMatches(value, observation) && encode(value) ? Object.freeze(value) : null;
}

function buildNativeHandoffResponse(header, { body, runtime, hookPid, ownerPid, port, metadata, processResult, session, isAlive } = {}) {
  const request = decode(header);
  const chain = metadata?.pidChain;
  const handoffMetadata = metadata && Array.isArray(chain) && chain.length > 0 && chain.length < 32
    && chain.every(pid) && !chain.includes(hookPid) && new Set(chain).size === chain.length
    ? { ...metadata, pidChain: [hookPid, ...chain], hookBirth: fileTimeBirth(processResult?.hookCreationTime),
      agentBirth: fileTimeBirth(processResult?.agentCreationTime), sourceBirth: fileTimeBirth(processResult?.sourceCreationTime) } : null;
  if (!request || request.ownerPid !== ownerPid || request.port !== port || request.hookPid !== hookPid
    || runtime?.version !== 1 || runtime.instanceGeneration !== request.instanceGeneration
    || runtime.agents?.codebuddy !== "b1a-authoritative" || !validMetadata(handoffMetadata, hookPid)
    || body?.agent_id !== "codebuddy" || body.hook_source !== "codebuddy-hook"
    || body.event !== request.event || body.session_id !== request.sessionId
    || body.codebuddy_client !== request.client || body.transcript_path !== request.transcriptPath
    || body.codebuddy_generation_id !== request.generationId
    || body.subagent_id || body.subagent_type || body.subagentId || body.subagentType
    || !session || session.agentId !== "codebuddy" || session.rawSessionId !== request.sessionId
    || (session.profileId || "local") !== "local" || session.host || session.wslDistro || session.headless
    || session.codebuddyClient !== request.client || session.transcriptPath !== request.transcriptPath
    || session.codebuddyGenerationId !== request.generationId || session.agentPid !== metadata.agentPid
    || session.sourcePid !== metadata.sourcePid || session.sessionAutomationIdentity?.eligible !== true
    || JSON.stringify(session.pidChain) !== JSON.stringify(chain)
    || session.sessionAutomationIdentity.agentPid !== metadata.agentPid
    || session.sessionAutomationIdentity.codebuddyClient !== request.client
    || session.sessionAutomationIdentity.transcriptPath !== request.transcriptPath) return null;
  try {
    if (typeof isAlive !== "function" || !isAlive(ownerPid) || !isAlive(metadata.agentPid) || !isAlive(metadata.sourcePid)) return null;
  } catch { return null; }
  return encode({ ...request, metadata: { agentPid: metadata.agentPid, sourcePid: metadata.sourcePid,
    pidChain: handoffMetadata.pidChain, editor: metadata.editor, hookBirth: handoffMetadata.hookBirth,
    agentBirth: handoffMetadata.agentBirth, sourceBirth: handoffMetadata.sourceBirth } });
}

function readNativeHandoffResponse(header, expected, observation, actualPort, isAlive) {
  const value = decode(header);
  if (!validRequest(expected) || !value || actualPort !== expected.port
    || !REQUEST_FIELDS.every(field => value[field] === expected[field])
    || !runtimeMatches(expected, observation) || !validMetadata(value.metadata, expected.hookPid)) return null;
  try {
    if (typeof isAlive !== "function" || !isAlive(expected.ownerPid)
      || !isAlive(value.metadata.agentPid) || !isAlive(value.metadata.sourcePid)) return null;
  } catch { return null; }
  return { metadata: { agent_pid: value.metadata.agentPid, source_pid: value.metadata.sourcePid,
    pid_chain: [...value.metadata.pidChain], ...(value.metadata.editor ? { editor: value.metadata.editor } : {}) },
    authority: { runtime: { ownerPid: expected.ownerPid, port: expected.port, instanceGeneration: expected.instanceGeneration },
      hook: { pid: expected.hookPid, birth: value.metadata.hookBirth },
      agent: { pid: value.metadata.agentPid, birth: value.metadata.agentBirth },
      source: { pid: value.metadata.sourcePid, birth: value.metadata.sourceBirth } } };
}

module.exports = { HEADER, MAX_HEADER_BYTES, encode, decode, fileTimeBirth, createNativeHandoffRequest,
  buildNativeHandoffResponse, readNativeHandoffResponse };
