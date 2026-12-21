"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { inspectTerminalFocusAvailability } = require("../src/terminal-focus-availability");

const socket = "/tmp/tmux-test/first";
const cli = { id: "cli", agentId: "codebuddy", sourcePid: 200, agentPid: 101,
  pidChain: [102, 101, 100, 200], tmuxSocket: socket };
const processTable = [
  "101 100 node", "100 200 /bin/zsh", "200 900 /opt/homebrew/bin/tmux",
  "900 1 /System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
  "301 300 /opt/homebrew/bin/tmux", "300 901 /bin/zsh",
  "901 1 /Applications/iTerm.app/Contents/MacOS/iTerm2",
].join("\n");
const pane = [100, "%7", "$2", 200, socket].join("\t");
const client = [301, "/dev/ttys007", "$2", 0].join("\t");

async function inspect(entries = [cli], { processes = processTable, panes = pane, clients = client,
  platform = "darwin", fail = false, noTmux = false } = {}) {
  const calls = [];
  const results = await inspectTerminalFocusAvailability(entries, {
    platform, resolveTmuxBin: () => noTmux ? "" : "/opt/homebrew/bin/tmux",
    buildTmuxSocketArgs: value => value ? ["-S", value] : [],
    execFile(command, args, options, callback) {
      calls.push({ command, args, options });
      const output = command === "ps" ? processes : args.includes("list-panes")
        ? (typeof panes === "function" ? panes(args) : panes)
        : (typeof clients === "function" ? clients(args) : clients);
      queueMicrotask(() => callback(fail ? new Error("query failed") : null, output));
    },
  });
  return { results, calls };
}

describe("local terminal frontend availability", () => {
  it("finds the attached GUI client and supplies current focus metadata", async () => {
    const before = JSON.stringify(cli);
    const { results, calls } = await inspect();
    const result = results.get("cli");
    assert.equal(result.canFocus, true);
    assert.equal(result.focusMetadata.sourcePid, 901);
    assert.equal(result.focusMetadata.tmuxClient, "/dev/ttys007");
    assert.equal(result.focusMetadata.tmuxSocket, socket);
    assert.deepEqual(result.focusMetadata.pidChain, [101, 100, 200, 301, 300, 901]);
    assert.equal(JSON.stringify(cli), before, "navigation must not change lifecycle metadata");
    assert.deepEqual(calls.map(call => call.command), ["ps", "/opt/homebrew/bin/tmux", "/opt/homebrew/bin/tmux"]);
    assert.ok(calls.every(call => call.options.timeout <= 1000 && call.options.maxBuffer <= 2 * 1024 * 1024));
    assert.ok(calls.every(call => !call.args.some(arg => ["switch-client", "select-window", "select-pane"].includes(arg))));
  });

  it("rejects a detached server even when its original parent is a GUI terminal", async () => {
    const { results } = await inspect([cli], { clients: "" });
    assert.equal(results.get("cli").canFocus, false);
  });

  it("does not trust a cached GUI source PID or an old tmux client after detaching", async () => {
    const entry = { ...cli, sourcePid: 901, agentPid: null,
      pidChain: [102, 101, 100, 200, 301, 300, 901], tmuxClient: "/dev/ttys007" };
    const { results } = await inspect([entry], { clients: "" });
    assert.equal(results.get("cli").canFocus, false);
  });

  it("recovers on attach without a new hook or a recorded client", async () => {
    const { results } = await inspect([{ ...cli, sourcePid: 200, tmuxClient: null, pidChain: null }]);
    assert.equal(results.get("cli").canFocus, true, "fresh agent ancestry identifies the pane");
  });

  it("rejects SSH-only and control-mode clients", async () => {
    const remoteProcesses = processTable + "\n401 400 tmux\n400 399 sshd\n399 1 sshd";
    for (const clients of [[401, "/dev/ttys008", "$2", 0].join("\t"), [301, "/dev/ttys007", "$2", 1].join("\t")]) {
      const { results } = await inspect([cli], { processes: remoteProcesses, clients });
      assert.equal(results.get("cli").canFocus, false);
    }
  });

  it("requires a matching pane and server in the correct socket", async () => {
    for (const panes of [[999, "%7", "$2", 200, socket], [100, "%7", "$2", 999, socket],
      [100, "%7", "$3", 200, socket]]) {
      const { results } = await inspect([cli], { panes: panes.join("\t") });
      assert.equal(results.get("cli").canFocus, false);
    }
  });

  it("shares the process and socket queries across harnesses", async () => {
    const entries = ["codebuddy", "claude-code", "codex", "gemini-cli", "qwen-code"].map((agentId, index) => ({
      ...cli, agentId, id: "session-" + index,
    }));
    const { results, calls } = await inspect(entries);
    assert.equal(calls.length, 3);
    assert.ok(entries.every(entry => results.get(entry.id).canFocus));
  });

  it("keeps multiple tmux sockets separate", async () => {
    const secondSocket = "/tmp/tmux-test/second";
    const processes = processTable + "\n501 500 node\n500 400 bash\n400 1 tmux\n601 600 tmux\n600 901 zsh";
    const second = { ...cli, id: "second", sourcePid: 400, agentPid: 501, tmuxSocket: secondSocket };
    const { results, calls } = await inspect([cli, second], { processes,
      panes: args => args.includes(secondSocket) ? [500, "%8", "$4", 400, secondSocket].join("\t") : pane,
      clients: args => args.includes(secondSocket) ? [601, "/dev/ttys009", "$4", 0].join("\t") : client });
    assert.equal(results.get("cli").focusMetadata.tmuxSocket, socket);
    assert.equal(results.get("second").focusMetadata.tmuxSocket, secondSocket);
    assert.equal(calls.filter(call => call.command === "ps").length, 1);
    assert.equal(calls.length, 5);
  });

  it("selects the recorded client only while it still has a local GUI parent", async () => {
    const processes = processTable + "\n302 303 tmux\n303 900 zsh";
    const clients = client + "\n" + [302, "/dev/ttys010", "$2", 0].join("\t");
    const { results } = await inspect([{ ...cli, tmuxClient: "/dev/ttys010", ghosttyTerminalId: "old-window" }], { processes, clients });
    assert.equal(results.get("cli").focusMetadata.sourcePid, 900);
    assert.equal(results.get("cli").focusMetadata.tmuxClient, "/dev/ttys010");
    assert.equal(results.get("cli").focusMetadata.ghosttyTerminalId, null);
  });

  it("drops an old Ghostty window id when the attached client changes within the same GUI process", async () => {
    const { results } = await inspect([{ ...cli, sourcePid: 901, tmuxClient: "/dev/ttys010", ghosttyTerminalId: "old-window" }]);
    assert.equal(results.get("cli").focusMetadata.sourcePid, 901);
    assert.equal(results.get("cli").focusMetadata.tmuxClient, "/dev/ttys007");
    assert.equal(results.get("cli").focusMetadata.ghosttyTerminalId, null);
  });

  it("ignores inherited tmux metadata inside a newly opened terminal", async () => {
    const processes = processTable + "\n501 500 node\n500 901 zsh";
    const { results, calls } = await inspect([{ ...cli, agentPid: 501 }], { processes, clients: "" });
    assert.equal(results.get("cli").canFocus, true);
    assert.equal(results.get("cli").focusMetadata.tmuxSocket, null);
    assert.equal(calls.length, 1);
  });

  it("allows a normal GUI terminal but rejects a shell daemon", async () => {
    const entries = [{ id: "terminal", sourcePid: 901 }, { id: "background", sourcePid: 700 }];
    const { results } = await inspect(entries, { processes: processTable + "\n700 1 /bin/zsh" });
    assert.equal(results.get("terminal").canFocus, true);
    assert.equal(results.get("background").canFocus, false);
  });

  it("does not mistake ChatGPT, Clawd or an unrelated GUI parent for a terminal", async () => {
    for (const bundle of ["ChatGPT", "Clawd on Desk", "Unrelated App"]) {
      const processes = "101 900 node\n900 1 /Applications/" + bundle + ".app/Contents/MacOS/Electron";
      const { results } = await inspect([{ ...cli, sourcePid: 900 }], { processes });
      assert.equal(results.get("cli").canFocus, false, bundle + " has no CLI terminal frontend");
    }
  });

  it("rejects a tmux client launched by a background desktop tool server", async () => {
    const processes = processTable.replace("/Applications/iTerm.app/Contents/MacOS/iTerm2", "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT");
    const { results } = await inspect([cli], { processes });
    assert.equal(results.get("cli").canFocus, false);
  });

  it("preserves editor-hosted terminals and known agent desktop apps", async () => {
    for (const [agentId, bundle] of [["codebuddy", "CodeBuddy CN Insiders"], ["codex", "Visual Studio Code"],
      ["workbuddy", "WorkBuddy"], ["qwenwork", "千问办公"]]) {
      const processes = "101 900 node\n900 1 /Applications/" + bundle + ".app/Contents/MacOS/Electron";
      const { results } = await inspect([{ ...cli, sourcePid: 900, agentId }], { processes });
      assert.equal(results.get("cli").canFocus, true, bundle + " still has its own frontend");
    }
  });

  it("preserves tmux clients attached through an editor or WeTERM", async () => {
    for (const image of ["/Applications/CodeBuddy CN Insiders.app/Contents/MacOS/Electron", "/Applications/WeTERM.app/Contents/MacOS/WeTERM",
      "/Applications/WezTerm.app/Contents/MacOS/WezTerm"]) {
      const processes = processTable.replace("/Applications/iTerm.app/Contents/MacOS/iTerm2", image);
      const { results } = await inspect([cli], { processes });
      assert.equal(results.get("cli").canFocus, true);
    }
  });

  it("preserves the existing cmux and Superset GUI carriers", async () => {
    for (const app of ["cmux", "Superset"]) {
      const processes = "101 100 claude\n100 901 zsh\n901 1 /Applications/" + app + ".app/Contents/MacOS/" + app;
      const { results } = await inspect([{ ...cli, agentId: "claude-code", tmuxSocket: null }], { processes });
      assert.equal(results.get("cli").canFocus, true);
      assert.equal(results.get("cli").focusMetadata.sourcePid, 901);
      assert.deepEqual(results.get("cli").focusMetadata.pidChain, [101, 100, 901]);
    }
  });

  it("does not infer a cmux tab from a daemon ancestor or its launcher", async () => {
    const source = "101 100 node\n100 200 zsh\n200 900 /Applications/cmux.app/Contents/Resources/bin/cmux-tui"
      + "\n900 1 /Applications/iTerm.app/Contents/MacOS/iTerm2";
    const processes = source + "\n901 1 /Applications/cmux.app/Contents/MacOS/cmux";
    const entry = { ...cli, tmuxSocket: null, cmuxTerminalId: "term_" + "a".repeat(32) };
    const running = await inspect([entry], { processes });
    assert.equal(running.results.get("cli").focusMetadata.sourcePid, 200);
    const stopped = await inspect([entry], { processes: source });
    assert.equal(stopped.results.get("cli").canFocus, false);
    for (const change of [{ sourcePid: 100 }, { cmuxTerminalId: null }, { cmuxTerminalId: "term_bad" }]) {
      const { results } = await inspect([{ ...entry, ...change }], { processes });
      assert.equal(results.get("cli").canFocus, false);
    }
  });

  it("does not mistake a cmux or Superset CLI helper for its GUI", async () => {
    for (const app of ["cmux", "Superset"]) {
      const processes = "101 100 claude\n100 901 zsh\n901 1 /Applications/" + app + ".app/Contents/Resources/bin/" + app;
      const { results } = await inspect([{ ...cli, agentId: "claude-code" }], { processes });
      assert.equal(results.get("cli").canFocus, false);
    }
  });

  it("preserves Linux IDEs without granting a standalone CodeBuddy CLI a frontend", async () => {
    for (const [agentId, name, codebuddyClient] of [["kiro-desktop", "kiro", null],
      ["codebuddy", "codebuddy", "CodeBuddyIDE"], ["qoder", "qoder", null], ["traecode", "trae", null]]) {
      const processes = "101 100 node\n100 901 bash\n901 1 /opt/ide/" + name;
      const { results } = await inspect([{ ...cli, agentId, codebuddyClient }], { processes, platform: "linux" });
      assert.equal(results.get("cli").canFocus, true, name + " keeps its existing Linux focus");
      assert.equal(results.get("cli").focusMetadata.sourcePid, 901);
    }
    for (const codebuddyClient of [null, "CLI"]) {
      const { results } = await inspect([{ ...cli, codebuddyClient }], {
        processes: "101 901 node\n901 1 /usr/bin/codebuddy", platform: "linux" });
      assert.equal(results.get("cli").canFocus, false);
    }
  });

  it("supports Linux tmux server names and terminal clients", async () => {
    const processes = processTable.replace("/opt/homebrew/bin/tmux", "tmux: server")
      .replace("/Applications/iTerm.app/Contents/MacOS/iTerm2", "alacritty");
    const { results } = await inspect([cli], { processes, platform: "linux" });
    assert.equal(results.get("cli").canFocus, true);
  });

  it("fails closed on process-query failure or an unavailable tmux binary", async () => {
    const failed = await inspect([cli], { fail: true });
    assert.equal(failed.results.get("cli").canFocus, false);
    const missing = await inspect([cli], { noTmux: true });
    assert.equal(missing.results.get("cli").canFocus, false);
  });
});
