"use strict";

// One exact IDE turn per real Clawd runtime. An uncertain reservation is never
// auto-reclaimed; a new turn or runtime uses a different namespace.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");
const { readRuntimeIdentity, defaultRuntimeConfigPath } = require("./server-config");
const { SESSION_RE, TURN_RE } = require("./codebuddy-native-wire");

const HASH = /^[a-f0-9]{64}$/;
const BIRTH = /^[^\u0000-\u001f\u007f]{1,160}$/;
const pidValid = value => Number.isSafeInteger(value) && value > 0;
const digest = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

function processIdentities(pids) {
  const ids = [...new Set(pids.filter(pidValid))];
  if (process.platform === "win32") {
    const script = [
      "$result=@{};",
      ...ids.map(id => "$p=Get-Process -Id " + id + " -ErrorAction SilentlyContinue; if (!$p) {$result['" + id + "']='dead'} else {try {$result['" + id + "']=$p.StartTime.ToUniversalTime().Ticks.ToString()} catch {$result['" + id + "']='unknown'}};"),
      "$result|ConvertTo-Json -Compress",
    ].join(" ");
    try {
      const raw = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
        { encoding: "utf8", windowsHide: true, timeout: 1500, maxBuffer: 8192 });
      const result = JSON.parse(raw);
      return Object.fromEntries(ids.map(id => [id, result[id] === "dead" ? { status: "dead" }
        : /^[0-9]{1,25}$/.test(result[id] || "") ? { status: "alive", birth: result[id] } : { status: "unknown" }]));
    } catch { return Object.fromEntries(ids.map(id => [id, { status: "unknown" }])); }
  }
  return Object.fromEntries(ids.map(id => {
    try {
      process.kill(id, 0);
      const birth = execFileSync("ps", ["-p", String(id), "-o", "lstart="], { encoding: "utf8", timeout: 500, maxBuffer: 2000 }).trim();
      return [id, birth && BIRTH.test(birth) ? { status: "alive", birth } : { status: "unknown" }];
    } catch (error) { return [id, { status: error.code === "ESRCH" ? "dead" : "unknown" }]; }
  }));
}

function createNativeWorkerClaims(options = {}) {
  const fsApi = options.fs || fs;
  const currentPid = options.pid || process.pid;
  const identities = options.processIdentities || processIdentities;
  const killProcess = options.processKill || process.kill.bind(process);
  const runtimePath = options.runtimeConfigPath || defaultRuntimeConfigPath();
  const readRuntime = options.readRuntimeIdentity || (() => readRuntimeIdentity({ runtimeConfigPath: runtimePath }));
  let selfBirth = null;
  const selfIdentity = () => {
    if (selfBirth) return { status: "alive", birth: selfBirth };
    const value = identities([currentPid])[currentPid];
    if (value?.status === "alive") selfBirth = value.birth;
    return value;
  };
  const expectedDir = (namespace, key) => path.join(path.dirname(runtimePath), "codebuddy-native-workers", namespace, key);
  const readyFile = claim => path.join(path.dirname(claim.dir), ".ready-" + claim.key + "-" + claim.token + ".json");

  function validOwner(value) {
    return !!(value && pidValid(value.pid) && typeof value.birth === "string" && BIRTH.test(value.birth)
      && Number.isInteger(value.port) && value.port > 0 && value.port <= 65535
      && (value.generation === null || (typeof value.generation === "string" && value.generation.length <= 128 && BIRTH.test(value.generation))));
  }
  function validAuthority(value) {
    const runtime = value?.runtime;
    return !!(runtime && pidValid(runtime.ownerPid) && Number.isInteger(runtime.port) && runtime.port > 0 && runtime.port <= 65535
      && typeof runtime.instanceGeneration === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(runtime.instanceGeneration)
      && ["hook", "agent", "source"].every(name => pidValid(value[name]?.pid)
        && typeof value[name].birth === "string" && /^[1-9][0-9]{0,18}$/.test(value[name].birth)));
  }
  const authorityPids = value => value ? [value.agent.pid, value.source.pid] : [];
  function authorityRuntimeMatches(value, identity) {
    return value === undefined || (validAuthority(value) && identity?.ownerPid === value.runtime.ownerPid
      && identity.port === value.runtime.port && identity.windowsProcessChain?.version === 1
      && identity.windowsProcessChain.instanceGeneration === value.runtime.instanceGeneration
      && identity.windowsProcessChain.agents?.codebuddy === "b1a-authoritative");
  }
  function authorityProcessesMatch(value, facts, includeHook = false) {
    return !value || ["agent", "source", ...(includeHook ? ["hook"] : [])].every(name => {
      const expected = value[name], observed = facts[expected.pid];
      return observed?.status === "alive" && observed.birth === expected.birth;
    });
  }
  function validRecord(value) {
    return !!(value && value.version === 1 && ["reserved", "worker"].includes(value.stage)
      && value.runtime === runtimePath && HASH.test(value.namespace || "") && HASH.test(value.key || "") && HASH.test(value.token || "")
      && value.dir === expectedDir(value.namespace, value.key) && validOwner(value.runtimeOwner)
      && value.namespace === digest(value.runtimeOwner)
      && pidValid(value.hookPid) && typeof value.hookBirth === "string" && BIRTH.test(value.hookBirth)
      && pidValid(value.pid) && typeof value.birth === "string" && BIRTH.test(value.birth)
      && (value.nativeAuthority === undefined || (validAuthority(value.nativeAuthority)
        && value.nativeAuthority.hook.pid === value.hookPid && value.nativeAuthority.hook.birth === value.hookBirth))
      && (value.stage !== "reserved" || (value.pid === value.hookPid && value.birth === value.hookBirth)));
  }
  function readRecord(claim) {
    if (!validRecord(claim)) return null;
    try {
      const dirStat = fsApi.lstatSync(claim.dir);
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return null;
      const file = path.join(claim.dir, "owner.json"), stat = fsApi.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8192) return null;
      const value = JSON.parse(fsApi.readFileSync(file, "utf8"));
      return validRecord(value) && value.token === claim.token && value.namespace === claim.namespace && value.key === claim.key
        && value.hookPid === claim.hookPid && value.hookBirth === claim.hookBirth
        && JSON.stringify(value.nativeAuthority) === JSON.stringify(claim.nativeAuthority) ? value : null;
    } catch { return null; }
  }
  function runtimeMatches(claim, known, knownFacts) {
    if (!validRecord(claim)) return false;
    const identity = readRuntime();
    if (!identity?.ok || identity.ownerPid !== claim.runtimeOwner.pid || identity.port !== claim.runtimeOwner.port
      || (identity.windowsProcessChain?.instanceGeneration || null) !== claim.runtimeOwner.generation
      || !authorityRuntimeMatches(claim.nativeAuthority, identity)) return false;
    const facts = knownFacts || identities([identity.ownerPid, ...authorityPids(claim.nativeAuthority)]);
    const observed = known || facts[identity.ownerPid];
    return observed?.status === "alive" && observed.birth === claim.runtimeOwner.birth
      && authorityProcessesMatch(claim.nativeAuthority, facts);
  }
  // The worker guard uses this instead of strict runtimeAlive: a busy machine
  // can time out one query, and exiting then would lose the card for the rest
  // of the turn. Only definite "gone" answers return true; claim handoff keeps runtimeAlive.
  function runtimeGone(claim, { checkBirths = false } = {}) {
    if (!validRecord(claim)) return true;
    let identity = null;
    try { identity = readRuntime(); } catch {}
    if (identity?.ok) {
      if (identity.ownerPid !== claim.runtimeOwner.pid || identity.port !== claim.runtimeOwner.port
        || (identity.windowsProcessChain?.instanceGeneration || null) !== claim.runtimeOwner.generation
        || !authorityRuntimeMatches(claim.nativeAuthority, identity)) return true;
    }
    const pids = [...new Set([claim.runtimeOwner.pid, ...authorityPids(claim.nativeAuthority)])];
    for (const pid of pids) {
      try { killProcess(pid, 0); }
      catch (error) { if (error?.code === "ESRCH") return true; }
    }
    if (!checkBirths) return false;
    let facts;
    try { facts = identities(pids); } catch { return false; }
    const expected = [{ pid: claim.runtimeOwner.pid, birth: claim.runtimeOwner.birth }];
    if (claim.nativeAuthority) {
      expected.push(
        { pid: claim.nativeAuthority.agent.pid, birth: claim.nativeAuthority.agent.birth },
        { pid: claim.nativeAuthority.source.pid, birth: claim.nativeAuthority.source.birth },
      );
    }
    for (const { pid, birth } of expected) {
      const observed = facts?.[pid];
      if (observed?.status === "dead") return true;
      if (observed?.status === "alive" && observed.birth !== birth) return true;
    }
    return false;
  }
  function takeGuard(claim) {
    try { fsApi.mkdirSync(path.join(claim.dir, ".transition")); return true; }
    catch { return false; }
  }
  function dropGuard(claim) { try { fsApi.rmdirSync(path.join(claim.dir, ".transition")); } catch {} }
  function safeDirectory(dir, create = false, privateContents = true) {
    try {
      if (create) { try { fsApi.mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== "EEXIST") return false; } }
      const stat = fsApi.lstatSync(dir);
      return stat.isDirectory() && !stat.isSymbolicLink()
        && (process.platform === "win32" || (Number.isInteger(stat.mode) && Number.isInteger(stat.uid)
          && (stat.mode & (privateContents ? 0o077 : 0o022)) === 0
          && typeof process.getuid === "function" && stat.uid === process.getuid()));
    } catch { return false; }
  }

  function reserve(payload, nativeAuthority) {
    if (!payload || payload.client !== "CodeBuddyIDE" || !SESSION_RE.test(payload.session_id || "")
      || !TURN_RE.test(payload.generation_id || "") || typeof payload.transcript_path !== "string"
      || !path.isAbsolute(payload.transcript_path) || path.basename(payload.transcript_path) !== payload.session_id + ".jsonl") return null;
    const identity = readRuntime();
    if (!identity?.ok || !pidValid(identity.ownerPid) || !authorityRuntimeMatches(nativeAuthority, identity)
      || (nativeAuthority && nativeAuthority.hook.pid !== currentPid)) return null;
    // Authoritative handoff pins the old runtime and the exact process births
    // in the existing identity batch. It does not add a hook ancestry snapshot.
    const facts = identities([currentPid, identity.ownerPid, ...authorityPids(nativeAuthority)]);
    const self = facts[currentPid], owner = facts[identity.ownerPid];
    if (self?.status !== "alive" || owner?.status !== "alive" || !authorityProcessesMatch(nativeAuthority, facts, true)) return null;
    selfBirth = self.birth;
    const runtimeOwner = { pid: identity.ownerPid, birth: owner.birth, port: identity.port,
      generation: identity.windowsProcessChain?.instanceGeneration || null };
    if (!validOwner(runtimeOwner)) return null;
    const namespace = digest(runtimeOwner), key = digest({ client: payload.client, sid: payload.session_id,
      turn: payload.generation_id, transcript: payload.transcript_path });
    const dir = expectedDir(namespace, key);
    const root = path.dirname(path.dirname(dir));
    // Existing runtime homes can be 0755: the standard publisher does not
    // chmod them on upgrade. Refuse foreign/writable parents while keeping the
    // claim root and namespace private, without modifying the user's home.
    if (!safeDirectory(path.dirname(runtimePath), false, false)
      || !safeDirectory(root, true) || !safeDirectory(path.dirname(dir), true)) return null;
    // A parent that disappears before consuming ready leaves an uncertain
    // handoff. Keep that exact turn native; a new turn/runtime has a new key.
    try { if (fsApi.readdirSync(path.dirname(dir)).some(name => name.startsWith(".ready-" + key + "-"))) return null; }
    catch { return null; }
    try { fsApi.mkdirSync(dir, { mode: 0o700 }); }
    catch { return null; }
    const claim = { version: 1, runtime: runtimePath, namespace, key, dir, token: crypto.randomBytes(32).toString("hex"),
      stage: "reserved", pid: currentPid, birth: self.birth, hookPid: currentPid, hookBirth: self.birth, runtimeOwner,
      ...(nativeAuthority ? { nativeAuthority: JSON.parse(JSON.stringify(nativeAuthority)) } : {}) };
    try { fsApi.writeFileSync(path.join(dir, "owner.json"), JSON.stringify(claim), { flag: "wx", mode: 0o600 }); return claim; }
    catch { try { fsApi.rmdirSync(dir); } catch {} return null; }
  }
  function activate(claim) {
    if (!validRecord(claim) || !takeGuard(claim)) return false;
    let activePublished = false, completed = false;
    const temp = path.join(claim.dir, ".publish-" + claim.token);
    try {
      const before = readRecord(claim);
      if (!before || before.stage !== "reserved") return false;
      const facts = identities([currentPid, before.hookPid, before.runtimeOwner.pid, ...authorityPids(before.nativeAuthority)]);
      const self = facts[currentPid], hook = facts[before.hookPid];
      if (self?.status !== "alive" || hook?.status !== "alive" || hook.birth !== before.hookBirth
        || !runtimeMatches(before, facts[before.runtimeOwner.pid], facts)
        || !authorityProcessesMatch(before.nativeAuthority, facts, true)) return false;
      const current = readRecord(claim);
      if (!current || current.stage !== "reserved" || current.pid !== before.pid || current.birth !== before.birth) return false;
      selfBirth = self.birth;
      const next = { ...current, stage: "worker", pid: currentPid, birth: self.birth };
      fsApi.writeFileSync(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
      fsApi.renameSync(temp, path.join(claim.dir, "owner.json"));
      activePublished = true;
      fsApi.writeFileSync(readyFile(claim), JSON.stringify(next), { flag: "wx", mode: 0o600 });
      completed = true;
      return true;
    } catch { return false; }
    finally {
      if (!completed) {
        try { fsApi.unlinkSync(temp); } catch {}
        if (activePublished) {
          const current = readRecord(claim);
          if (current?.stage === "worker" && current.pid === currentPid && current.birth === selfBirth) {
            try { fsApi.unlinkSync(path.join(claim.dir, "owner.json")); } catch {}
          }
        }
      }
      dropGuard(claim);
      if (!completed && activePublished) { try { fsApi.rmdirSync(claim.dir); } catch {} }
    }
  }
  function release(claim, stage) {
    if (!validRecord(claim) || !takeGuard(claim)) return false;
    let removed = false;
    try {
      const value = readRecord(claim), self = selfIdentity();
      if (!value || value.stage !== stage || self?.status !== "alive" || value.pid !== currentPid || value.birth !== self.birth) return false;
      if (stage === "reserved" && (value.hookPid !== currentPid || value.hookBirth !== self.birth)) return false;
      fsApi.unlinkSync(path.join(claim.dir, "owner.json")); removed = true;
    } catch { return false; }
    finally { dropGuard(claim); }
    if (removed) { try { fsApi.rmdirSync(claim.dir); } catch {} }
    return removed;
  }
  function acknowledgement(claim, childPid) {
    if (!validRecord(claim) || !pidValid(childPid) || claim.hookPid !== currentPid || selfIdentity()?.birth !== claim.hookBirth) return null;
    try {
      const file = readyFile(claim), stat = fsApi.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8192) return null;
      const record = JSON.parse(fsApi.readFileSync(file, "utf8"));
      if (!validRecord(record) || record.stage !== "worker" || record.pid !== childPid || record.token !== claim.token
        || record.hookPid !== claim.hookPid || record.hookBirth !== claim.hookBirth
        || record.namespace !== claim.namespace || record.key !== claim.key || record.runtime !== claim.runtime || record.dir !== claim.dir
        || JSON.stringify(record.runtimeOwner) !== JSON.stringify(claim.runtimeOwner)) return null;
      fsApi.unlinkSync(file);
      return record;
    } catch { return null; }
  }
  return { reserve, activate, releaseReserved: claim => release(claim, "reserved"),
    releaseWorker: claim => release(claim, "worker"), validate: readRecord, runtimeAlive: runtimeMatches,
    runtimeGone, acknowledgement };
}

const defaultClaims = createNativeWorkerClaims();
module.exports = { ...defaultClaims, createNativeWorkerClaims, processIdentities };
