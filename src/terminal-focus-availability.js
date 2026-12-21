"use strict";

const path = require("node:path");
const { getPlatformConfig, normalizePosixProcessName } = require("../hooks/shared-process");
const { getAgent } = require("../agents/registry");
const { normalizeCmuxTerminalId, extractCmuxTuiAppBundlePath } = require("./session-focus");

const MAX_DEPTH = 32;
const MAX_SOCKETS = 16;
const TMUX_PANE_FORMAT = "#{pane_pid}\t#{pane_id}\t#{session_id}\t#{pid}\t#{socket_path}";
const TMUX_CLIENT_FORMAT = "#{client_pid}\t#{client_tty}\t#{session_id}\t#{client_control_mode}";
const MAC_EDITOR_APP_RE = /^(visual studio code(?: - insiders)?|code(?: - insiders)?|cursor|codebuddy(?: cn)?(?: insiders)?|antigravity|kiro|qoder(?: cn)?|trae(?: cn)?)$/i;
// These carriers already have dedicated workspace/pane focus in focus.js.
// Require their GUI executable, not the similarly named command-line helper.
const MAC_TERMINAL_APP_NAMES = new Set(["cmux", "superset"]);

function positivePid(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 1 ? number : null;
}

function isTmux(info) {
  const name = normalizePosixProcessName(info && info.image);
  return name === "tmux" || name.startsWith("tmux: ");
}

function run(execFile, command, args, signal, maxBuffer = 512 * 1024) {
  return new Promise(resolve => {
    try {
      execFile(command, args, { encoding: "utf8", timeout: 1000, maxBuffer,
        env: { ...process.env, LC_ALL: "C" }, signal },
      (error, stdout) => resolve(error ? null : String(stdout || "")));
    } catch { resolve(null); }
  });
}

function parseProcesses(stdout) {
  const processes = new Map();
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
    if (match) processes.set(Number(match[1]), { pid: Number(match[1]), ppid: Number(match[2]), image: match[3] });
  }
  return processes;
}

function isAgentMacApp(appName, agentId) {
  const names = getAgent(agentId)?.processNames?.mac || [];
  return names.some(name => {
    const owner = String(name).toLowerCase().replace(/\s+helper(?:\s+\([^)]*\))?$/, "");
    return owner && (appName === owner || appName.startsWith(owner + " "));
  });
}

function walkToFrontend(startPid, processes, platform, fromTmuxClient = false, agentId = null, codebuddyClient = null) {
  const { terminalNames, systemBoundary, editorMap, editorPathChecks } = getPlatformConfig({
    platform, extraTerminals: { mac: ["weterm", "wezterm"] },
  });
  const pids = [];
  let editor = null;
  let nextPid = positivePid(startPid);
  for (let depth = 0; nextPid && depth < MAX_DEPTH && !pids.includes(nextPid); depth++) {
    const info = processes.get(nextPid);
    if (!info) break;
    pids.push(nextPid);
    const name = normalizePosixProcessName(info.image);
    if (systemBoundary.has(name)) break;
    // A server can have a terminal ancestor from when it was started. Only its
    // current attached clients prove a frontend; never walk through the server.
    if (isTmux(info) && !(fromTmuxClient && depth === 0)) return { tmuxPid: nextPid, pids };
    // A parent that launched the cmux 2.0 daemon does not own its tabs.
    if (platform === "darwin" && name === "cmux-tui" && extractCmuxTuiAppBundlePath(info.image)) {
      return { cmuxPid: nextPid, pids };
    }
    editor ||= editorMap[name] || editorPathChecks.find(([pattern]) => info.image.toLowerCase().includes(pattern))?.[1] || null;
    const appEnd = platform === "darwin" ? info.image.indexOf(".app/Contents/") : -1;
    const appName = appEnd >= 0 ? path.posix.basename(info.image.slice(0, appEnd)).toLowerCase() : "";
    // An arbitrary GUI ancestor is not a terminal. Background tool servers can
    // descend from ChatGPT or another desktop app without any terminal window.
    // Editors can host any CLI; other agent apps only identify their own rows.
    const macGui = appEnd >= 0 && info.image.startsWith(info.image.slice(0, appEnd + 4) + "/Contents/MacOS/")
      && (MAC_EDITOR_APP_RE.test(appName) || MAC_TERMINAL_APP_NAMES.has(appName)
        || (!fromTmuxClient && isAgentMacApp(appName, agentId)));
    // Kiro/Qoder/Trae/Antigravity are GUI editor names on Linux too. CodeBuddy
    // also uses its name for a standalone CLI, so that name alone is not a GUI
    // proof: only the explicitly identified IDE session can use this fallback.
    const linuxEditor = MAC_EDITOR_APP_RE.test(name)
      && (!name.startsWith("codebuddy") || (agentId === "codebuddy" && codebuddyClient === "CodeBuddyIDE"));
    const linuxGui = platform === "linux" && (editorMap[name] || linuxEditor
      || name === "gnome-terminal-server" || name === "gnome-terminal-");
    if (terminalNames.has(name) || macGui || linuxGui) return { terminalPid: nextPid, pids, editor };
    nextPid = positivePid(info.ppid);
  }
  return { pids };
}

function sessionWalk(entry, processes, platform) {
  if (processes.has(positivePid(entry.agentPid))) return walkToFrontend(entry.agentPid, processes, platform, false, entry.agentId, entry.codebuddyClient);
  if (!processes.has(positivePid(entry.sourcePid))) return { pids: [] };
  // Older cache hits can keep the attached terminal as sourcePid. Reconstruct
  // from the surviving pane ancestry instead, so detach/reattach needs no hook.
  const chain = Array.isArray(entry.pidChain) ? entry.pidChain.slice(0, MAX_DEPTH) : [];
  if (chain.some(pid => isTmux(processes.get(positivePid(pid))))) {
    const start = chain.find(pid => processes.has(positivePid(pid)));
    if (start) return walkToFrontend(start, processes, platform, false, entry.agentId, entry.codebuddyClient);
  }
  return walkToFrontend(entry.sourcePid, processes, platform, false, entry.agentId, entry.codebuddyClient);
}

function unavailable(reason) {
  return { canFocus: false, reason: "local-frontend-" + reason };
}

function frontendMetadata(entry, walk) {
  return { sourcePid: walk.terminalPid, pidChain: walk.pids, editor: walk.editor || null,
    tmuxSocket: null, tmuxClient: null,
    ...(walk.terminalPid !== Number(entry.sourcePid) ? { ghosttyTerminalId: null } : {}) };
}

// One asynchronous process table per scan, and one bounded query pair per
// socket. No session state, pane selection or terminal activation is changed.
async function inspectTerminalFocusAvailability(entries, { execFile, platform = process.platform,
  signal, resolveTmuxBin, buildTmuxSocketArgs } = {}) {
  const results = new Map();
  if (!entries.length) return results;
  const stdout = await run(execFile, "ps", ["-ww", "-axo", "pid=,ppid=,comm="], signal, 2 * 1024 * 1024);
  if (stdout === null) return new Map(entries.map(entry => [entry.id, unavailable("query-failed")]));
  const processes = parseProcesses(stdout);
  const runningBundles = new Set();
  if (platform === "darwin" && entries.some(entry => entry.cmuxTerminalId)) {
    for (const { image } of processes.values()) {
      const match = image.match(/^(\/.*\.app)\/Contents\/MacOS\/[^/]+$/);
      if (match) runningBundles.add(match[1]);
    }
  }
  const groups = new Map();
  for (const entry of entries) {
    const walk = sessionWalk(entry, processes, platform);
    // cmux 2.0's detached daemon is not itself a GUI. Keep its PID for the
    // tab lookup only if it is the session's source and its own app is live.
    if (walk.cmuxPid && walk.cmuxPid === positivePid(entry.sourcePid) && normalizeCmuxTerminalId(entry.cmuxTerminalId)
      && runningBundles.has(extractCmuxTuiAppBundlePath(processes.get(walk.cmuxPid).image))) {
      walk.terminalPid = walk.cmuxPid;
    }
    if (walk.terminalPid) {
      results.set(entry.id, { canFocus: true, focusMetadata: frontendMetadata(entry, walk) });
    } else if (walk.tmuxPid) {
      const args = buildTmuxSocketArgs(entry.tmuxSocket);
      const key = JSON.stringify(args);
      if (!groups.has(key)) groups.set(key, { args, entries: [] });
      groups.get(key).entries.push({ entry, walk });
      results.set(entry.id, unavailable("tmux-client-not-found"));
    } else {
      results.set(entry.id, unavailable("not-found"));
    }
  }
  if (!groups.size || signal?.aborted) return results;
  const tmuxBin = resolveTmuxBin();
  if (!tmuxBin) return results;
  const pendingGroups = [...groups.values()].slice(0, MAX_SOCKETS);
  // Four sockets at a time bounds subprocess fanout even with many sessions.
  for (let offset = 0; offset < pendingGroups.length && !signal?.aborted; offset += 4) {
    await Promise.all(pendingGroups.slice(offset, offset + 4).map(async group => {
      const [paneOut, clientOut] = await Promise.all([
        run(execFile, tmuxBin, [...group.args, "list-panes", "-a", "-F", TMUX_PANE_FORMAT], signal),
        run(execFile, tmuxBin, [...group.args, "list-clients", "-F", TMUX_CLIENT_FORMAT], signal),
      ]);
      if (paneOut === null || clientOut === null) return;
      const panes = paneOut.split(/\r?\n/).map(line => {
        const [panePid, paneId, sessionId, serverPid, socket] = line.split("\t");
        return { panePid: positivePid(panePid), paneId, sessionId, serverPid: positivePid(serverPid), socket };
      }).filter(pane => pane.panePid && /^%\d+$/.test(pane.paneId) && /^\$\d+$/.test(pane.sessionId)
        && pane.serverPid && typeof pane.socket === "string" && pane.socket.startsWith("/")
        && pane.socket.length <= 4096 && !/[\0\r\n]/.test(pane.socket));
      const clients = clientOut.split(/\r?\n/).slice(0, 256).map(line => {
        const [pidText, target, sessionId, controlMode] = line.split("\t");
        const pid = positivePid(pidText);
        return { pid, target, sessionId, controlMode, frontend: pid ? walkToFrontend(pid, processes, platform, true) : {} };
      }).filter(client => isTmux(processes.get(client.pid)) && client.frontend.terminalPid && client.controlMode !== "1"
        && /^\$\d+$/.test(client.sessionId) && typeof client.target === "string"
        && client.target.length <= 256 && client.target.startsWith("/dev/") && /^[\w./:-]+$/.test(client.target));
      clients.sort((a, b) => a.pid - b.pid);
      for (const { entry, walk } of group.entries) {
        const paneCandidates = panes.filter(pane => pane.serverPid === walk.tmuxPid && walk.pids.includes(pane.panePid));
        const choices = clients.flatMap(client => paneCandidates.filter(pane => pane.sessionId === client.sessionId)
          .map(pane => ({ client, pane })));
        const choice = choices.find(({ client }) => client.target === entry.tmuxClient) || choices[0];
        if (!choice) continue;
        const { client, pane } = choice;
        results.set(entry.id, { canFocus: true, focusMetadata: {
          ...frontendMetadata(entry, client.frontend),
          pidChain: [...walk.pids, ...client.frontend.pids],
          tmuxSocket: pane.socket, tmuxClient: client.target,
          ...(client.target !== entry.tmuxClient || pane.socket !== entry.tmuxSocket
            ? { ghosttyTerminalId: null } : {}),
        } });
      }
    }));
  }
  return results;
}

module.exports = { inspectTerminalFocusAvailability };
