// test/shared-process.test.js — Unit tests for hooks/shared-process.js
const { describe, it, beforeEach, mock } = require("node:test");
const assert = require("node:assert");

const { PassThrough } = require("node:stream");

const {
  getPlatformConfig,
  createPidResolver,
  DEFAULT_AGENT_CMDLINE_NAMES,
  readStdinJsonDetailed,
  DEFAULT_STDIN_READ_TIMEOUT_MS,
  buildElectronLaunchConfig,
  tmuxSocketFromEnv,
  processAlive,
} = require("../hooks/shared-process");

// #681: the Windows resolver refuses to spawn unless it can read a runtime.json
// naming a LIVE Clawd. Every test below that exercises the WALK (rather than the
// gate itself) must therefore declare a passing gate — otherwise it silently
// stops testing the walk and starts testing the gate.
//
// ownerPid is this test process, which is trivially alive, and the identity is
// injected rather than read: a test must never depend on the developer's real
// ~/.clawd/runtime.json (whose contents change with whether Clawd is running).
// env:{} keeps a CLAWD_REMOTE in the developer's shell from skipping the walk.
const LIVE_GATE = {
  readRuntimeIdentity: () => ({ ok: true, reason: null, port: 23333, ownerPid: process.pid }),
  env: {},
};

// ═════════════════════════════════════════════════════════════════════════════
// getPlatformConfig()
// ═════════════════════════════════════════════════════════════════════════════

describe("getPlatformConfig()", () => {
  it("returns terminalNames, systemBoundary, editorMap, editorPathChecks", () => {
    const cfg = getPlatformConfig();
    assert.ok(cfg.terminalNames instanceof Set);
    assert.ok(cfg.systemBoundary instanceof Set);
    assert.ok(typeof cfg.editorMap === "object");
    assert.ok(Array.isArray(cfg.editorPathChecks));
  });

  it("base terminal names include common terminals", () => {
    const cfg = getPlatformConfig();
    // At least one terminal should be present regardless of platform
    const all = [...cfg.terminalNames];
    assert.ok(all.length > 5, "should have several terminals");
  });

  it("recognizes Windows console hosts as terminal anchors", { skip: process.platform !== "win32" }, () => {
    const cfg = getPlatformConfig();
    assert.ok(cfg.terminalNames.has("conhost.exe"));
    assert.ok(cfg.terminalNames.has("openconsole.exe"));
  });

  it("merges extraTerminals into base set", () => {
    const cfg = getPlatformConfig({
      extraTerminals: { win: ["custom.exe"], mac: ["custom"], linux: ["custom"] },
    });
    // The extra should be present (exact key depends on platform)
    const isWin = process.platform === "win32";
    const isLinux = process.platform === "linux";
    if (isWin) assert.ok(cfg.terminalNames.has("custom.exe"));
    else if (isLinux) assert.ok(cfg.terminalNames.has("custom"));
    else assert.ok(cfg.terminalNames.has("custom"));
  });

  it("merges extraEditors into base map", () => {
    const cfg = getPlatformConfig({
      extraEditors: { win: { "foo.exe": "foo" }, mac: { "foo": "foo" }, linux: { "foo": "foo" } },
    });
    // Base editors should still be present
    const isWin = process.platform === "win32";
    if (isWin) {
      assert.strictEqual(cfg.editorMap["code.exe"], "code");
      assert.strictEqual(cfg.editorMap["foo.exe"], "foo");
    } else {
      assert.strictEqual(cfg.editorMap["code"], "code");
      assert.strictEqual(cfg.editorMap["foo"], "foo");
    }
  });

  it("prepends extraEditorPathChecks before defaults", () => {
    const cfg = getPlatformConfig({
      extraEditorPathChecks: [["myeditor", "mine"]],
    });
    assert.deepStrictEqual(cfg.editorPathChecks[0], ["myeditor", "mine"]);
    // Default checks still present after
    assert.ok(cfg.editorPathChecks.some(([p]) => p === "visual studio code"));
  });

  it("returns defaults when no options given", () => {
    const cfg = getPlatformConfig();
    assert.ok(cfg.editorPathChecks.length === 2); // visual studio code + cursor.app
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// createPidResolver() — factory + caching behavior
// ═════════════════════════════════════════════════════════════════════════════

describe("createPidResolver()", () => {
  it("returns a function", () => {
    const cfg = getPlatformConfig();
    const resolve = createPidResolver({ ...LIVE_GATE, platformConfig: cfg });
    assert.strictEqual(typeof resolve, "function");
  });

  it("caches result after first call", () => {
    const cfg = getPlatformConfig();
    const resolve = createPidResolver({ ...LIVE_GATE, platformConfig: cfg, startPid: process.pid });
    const r1 = resolve();
    const r2 = resolve();
    assert.strictEqual(r1, r2, "should return same object reference");
  });

  it("result has expected shape", () => {
    const cfg = getPlatformConfig();
    const resolve = createPidResolver({ ...LIVE_GATE, platformConfig: cfg, startPid: process.pid });
    const result = resolve();
    assert.ok("stablePid" in result);
    assert.ok("agentPid" in result);
    assert.ok("detectedEditor" in result);
    assert.ok(Array.isArray(result.pidChain));
  });

  it("walks from startPid and populates pidChain", () => {
    const cfg = getPlatformConfig();
    // Keep this walk-semantic unit test independent of the live WMI service.
    // Under the full parallel suite, Get-CimInstance can exceed the production
    // three-second budget and correctly return an unavailable snapshot.
    const windowsSnapshot = process.platform === "win32"
      ? {
          getWindowsProcessSnapshot: () => ({
            processes: new Map([[process.pid, {
              name: "node.exe",
              ppid: 0,
              commandLine: "node --test",
              startIdentity: "test-process-start",
            }]]),
            foregroundWtHwnd: null,
          }),
        }
      : {};
    const resolve = createPidResolver({
      ...LIVE_GATE,
      ...windowsSnapshot,
      platformConfig: cfg,
      startPid: process.pid,
    });
    const { pidChain } = resolve();
    // pidChain should contain at least the start PID (our own process)
    assert.ok(pidChain.length >= 1);
    assert.ok(pidChain.includes(process.pid));
  });

  it("respects maxDepth", () => {
    const cfg = getPlatformConfig();
    const resolve = createPidResolver({ ...LIVE_GATE, platformConfig: cfg, startPid: process.pid, maxDepth: 1 });
    const { pidChain } = resolve();
    assert.ok(pidChain.length <= 1);
  });

  it("identifies t3code ancestor as terminal and stable pid on Linux", () => {
    const { loadSharedProcessWithMock } = require("./helpers/load-shared-process-with-mock");
    const { mod, cleanup } = loadSharedProcessWithMock({
      platform: "linux",
      execFileSyncMock: (command, args) => {
        const invocation = `${command} ${args.join(" ")}`;
        if (invocation === "ps -o ppid= -p 100") return "200\n";
        if (invocation === "ps -o comm= -p 100") return "bash\n";
        if (invocation === "ps -o ppid= -p 200") return "300\n";
        if (invocation === "ps -o comm= -p 200") return "claude\n";
        if (invocation === "ps -o ppid= -p 300") return "400\n";
        if (invocation === "ps -o comm= -p 300") return "t3code\n";
        if (invocation === "ps -o ppid= -p 400") return "500\n";
        if (invocation === "ps -o comm= -p 400") return "t3code\n";
        if (invocation === "ps -o ppid= -p 500") return "600\n";
        if (invocation === "ps -o comm= -p 500") return "gnome-shell\n";
        if (invocation === "ps -o ppid= -p 600") return "1\n";
        if (invocation === "ps -o comm= -p 600") return "systemd\n";
        const err = new Error(`unexpected command: ${invocation}`);
        err.code = "ENOENT";
        throw err;
      },
    });
    try {
      const cfg = mod.getPlatformConfig();
      assert.ok(cfg.terminalNames.has("t3code"));
      const resolve = mod.createPidResolver({
        ...LIVE_GATE,
        platformConfig: cfg,
        agentNames: { mac: new Set(["claude"]), linux: new Set(["claude"]) },
        startPid: 100,
      });
      const result = resolve();
      assert.strictEqual(result.terminalPid, 400);
      assert.strictEqual(result.stablePid, 400);
    } finally {
      cleanup();
    }
  });
});

describe("createPidResolver() — POSIX Desktop preference boundary", () => {
  const { loadSharedProcessWithMock } = require("./helpers/load-shared-process-with-mock");
  const pidCache = require("../hooks/pid-cache");

  for (const platform of ["darwin", "linux"]) {
    it(`keeps the ${platform} terminal anchor before reading the Windows-only preference`, (t) => {
      let preferenceReads = 0;
      let windowsSnapshots = 0;
      const tree = new Map([
        [610, { name: "sh", parent: 620, command: "hook" }],
        [620, { name: "codex", parent: 630, command: "codex app-server" }],
        [630, { name: "terminal", parent: 640, command: "terminal" }],
        [640, { name: "init", parent: 0, command: "init" }],
      ]);
      t.mock.method(pidCache, "cacheFilePathV2", () => { throw new Error("POSIX must not enter the V2 disk cache"); });
      const { mod, cleanup } = loadSharedProcessWithMock({
        platform,
        env: { TMUX: undefined, TMUX_PANE: undefined },
        execFileSyncMock(command, args) {
          assert.strictEqual(command, "ps", "no real process command is allowed");
          const row = tree.get(Number(args[3]));
          assert.ok(row, `unexpected synthetic PID ${args[3]}`);
          if (args[1] === "ppid=") return `${row.parent}\n`;
          if (args[1] === "comm=") return `${row.name}\n`;
          if (args[1] === "command=") return `${row.command}\n`;
          throw new Error(`unexpected ps probe ${args[1]}`);
        },
      });
      try {
        const resolve = mod.createPidResolver({
          startPid: 610,
          platformConfig: { terminalNames: new Set(["terminal"]), systemBoundary: new Set(["init"]), editorMap: {}, editorPathChecks: [] },
          agentNames: { mac: new Set(["codex"]), linux: new Set(["codex"]) },
          readRuntimeIdentity: () => { throw new Error("POSIX must not read a Windows cache owner"); },
          getWindowsProcessSnapshot: () => { windowsSnapshots++; throw new Error("POSIX must not take a Windows snapshot"); },
        });
        for (const lifecycle of ["start", "event", "prompt", "end"]) {
          const result = resolve({ namespace: "codex", sessionId: "codex:posix-desktop", cacheCwd: "/synthetic/project",
            cacheable: true, lifecycle, get preferAgentPid() { preferenceReads++; return true; } });
          assert.strictEqual(result.stablePid, 630, lifecycle);
          assert.strictEqual(result.terminalPid, 630, lifecycle);
          assert.strictEqual(result.agentPid, 620, lifecycle);
        }
        assert.strictEqual(resolve().stablePid, 630);
        assert.strictEqual(preferenceReads, 0, "!isWin must return before interpreting the preference");
        assert.strictEqual(windowsSnapshots, 0);
      } finally { cleanup(); }
    });
  }
});

describe("createPidResolver() — POSIX non-Node command-line probe", () => {
  const { loadSharedProcessWithMock } = require("./helpers/load-shared-process-with-mock");

  function workBuddyProcessMock(onCommandProbe = () => {}) {
    return (command, args) => {
      const invocation = `${command} ${args.join(" ")}`;
      if (invocation === "ps -o ppid= -p 610") return "1\n";
      if (invocation === "ps -o comm= -p 610") {
        return "/Applications/WorkBuddy AI.app/Contents/MacOS/Electron\n";
      }
      if (invocation === "ps -o command= -p 610") {
        onCommandProbe();
        return "/Applications/WorkBuddy AI.app/Contents/MacOS/Electron "
          + "/Applications/WorkBuddy AI.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy "
          + "--serve --session-id session-1\n";
      }
      const err = new Error(`unexpected command: ${invocation}`);
      err.code = "ENOENT";
      throw err;
    };
  }

  it("sets agentPid for an explicitly scoped Electron command-line match on macOS", () => {
    let commandProbes = 0;
    const { mod, cleanup } = loadSharedProcessWithMock({
      execFileSyncMock: workBuddyProcessMock(() => { commandProbes++; }),
      platform: "darwin",
    });
    try {
      const resolve = mod.createPidResolver({
        ...LIVE_GATE,
        platformConfig: mod.getPlatformConfig(),
        startPid: 610,
        agentCmdlineCheck: (cmdline) => cmdline.includes("/cli/bin/codebuddy")
          && cmdline.includes("--session-id"),
        agentCmdlineNames: new Set(["electron"]),
      });
      const result = resolve();
      assert.strictEqual(result.agentPid, 610);
      assert.strictEqual(commandProbes, 1);
      assert.ok(result.agentCommandLine.includes("--session-id"));
    } finally {
      cleanup();
    }
  });

  it("does not probe Electron command lines unless the caller opts in", () => {
    let commandProbes = 0;
    const { mod, cleanup } = loadSharedProcessWithMock({
      execFileSyncMock: workBuddyProcessMock(() => { commandProbes++; }),
      platform: "darwin",
    });
    try {
      const resolve = mod.createPidResolver({
        ...LIVE_GATE,
        platformConfig: mod.getPlatformConfig(),
        startPid: 610,
        agentCmdlineCheck: () => true,
      });
      const result = resolve();
      assert.strictEqual(result.agentPid, null);
      assert.strictEqual(commandProbes, 0);
    } finally {
      cleanup();
    }
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// createPidResolver() — default command-line process names
// ═════════════════════════════════════════════════════════════════════════════

// On Linux, current Node is not "node" to `ps -o comm=` unless it set
// process.title: 23.8+ names its main thread "MainThread" (25.5+
// "node-MainThread"), and Linux reports the main thread's name as the process
// name. With only node/node.exe in the default, no adapter relying on it ever
// ran its command-line check there (seen on Linux CI in PR #1049).
describe("createPidResolver() — default command-line process names", () => {
  const { loadSharedProcessWithMock } = require("./helpers/load-shared-process-with-mock");

  it("lists every name of a node process that never set process.title, in lowercase", () => {
    for (const name of ["node", "node.exe", "mainthread", "node-mainthread"]) {
      assert.ok(DEFAULT_AGENT_CMDLINE_NAMES.includes(name), name);
    }
    for (const name of DEFAULT_AGENT_CMDLINE_NAMES) {
      assert.strictEqual(name, name.toLowerCase(), `${name} can never match a lowercased basename`);
    }
    assert.ok(Object.isFrozen(DEFAULT_AGENT_CMDLINE_NAMES), "adapters spread it; none may change it");
  });

  // What Linux `ps -o comm=` prints for such a process: Node <= 23.7, 23.8–25.4,
  // and >= 25.5.
  for (const comm of ["node", "MainThread", "node-MainThread"]) {
    it(`runs the command-line check for a Linux node process listed as ${comm}`, () => {
      let commandProbes = 0;
      const { mod, cleanup } = loadSharedProcessWithMock({
        execFileSyncMock: (command, args) => {
          const invocation = `${command} ${args.join(" ")}`;
          if (invocation === "ps -o ppid= -p 700") return "1\n";
          if (invocation === "ps -o comm= -p 700") return `${comm}\n`;
          if (invocation === "ps -o command= -p 700") {
            commandProbes++;
            return "node /usr/lib/node_modules/@example/agent-cli/cli.js\n";
          }
          const err = new Error(`unexpected command: ${invocation}`);
          err.code = "ENOENT";
          throw err;
        },
        platform: "linux",
      });
      try {
        const result = mod.createPidResolver({
          ...LIVE_GATE,
          platformConfig: mod.getPlatformConfig(),
          startPid: 700,
          agentCmdlineCheck: (cmdline) => cmdline.includes("@example/agent-cli"),
        })();
        assert.strictEqual(result.agentPid, 700);
        assert.strictEqual(commandProbes, 1);
      } finally {
        cleanup();
      }
    });
  }

  // The same through the real `ps` and the Node running this suite, so Linux
  // CI notices if Node renames its main thread again. The probe runs as a
  // short `node <marker>.js`, keeping the marker near the front of
  // `ps -o command=`, and without COLUMNS, which procps otherwise applies as
  // the width of piped output.
  it("finds a real node process that never set process.title by its command line", {
    skip: process.platform === "win32",
  }, () => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const { spawnSync } = require("node:child_process");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-cmdline-"));
    const probe = `clawd-cmdline-probe-${process.pid}.js`;
    fs.writeFileSync(path.join(dir, probe), [
      `const sp = require(${JSON.stringify(path.join(__dirname, "..", "hooks", "shared-process.js"))});`,
      "const { agentPid } = sp.createPidResolver({",
      "  platformConfig: sp.getPlatformConfig(),",
      "  startPid: process.pid,",
      "  maxDepth: 1,",
      `  agentCmdlineCheck: (cmdline) => cmdline.includes(${JSON.stringify(probe)}),`,
      "})();",
      "const comm = require(\"node:child_process\")",
      "  .execFileSync(\"ps\", [\"-o\", \"comm=\", \"-p\", String(process.pid)], { encoding: \"utf8\" }).trim();",
      "process.stdout.write(JSON.stringify({ pid: process.pid, agentPid, comm }));",
    ].join("\n"));
    const env = { ...process.env };
    delete env.NODE_OPTIONS; // a --title there would rename the process
    delete env.COLUMNS;
    try {
      const child = spawnSync(process.execPath, [probe], { cwd: dir, encoding: "utf8", env, timeout: 10000 });
      assert.strictEqual(child.status, 0, child.stderr);
      const { pid, agentPid, comm } = JSON.parse(child.stdout);
      assert.strictEqual(agentPid, pid,
        `ps lists this node process as ${JSON.stringify(comm)}, which DEFAULT_AGENT_CMDLINE_NAMES lacks`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Passing agentCmdlineNames replaces the default, so an adapter that only
  // means to add a name must spread the default back in; a hand-written or
  // trimmed node list silently goes stale again on Linux. This is a text
  // check, not a parser, so it accepts one shape and reports everything else:
  // `agentCmdlineNames: new Set([..., ...DEFAULT_AGENT_CMDLINE_NAMES])`, where
  // the brackets hold only plain string literals and the spread itself (one
  // line or several, no comments). A shorthand property, a variable, or any
  // other mention not in that shape (one in a comment included) is reported,
  // not guessed at; deliberately disguised keys (a computed property name) are
  // beyond a text check. The one exception is a probe deliberately scoped to a
  // non-Node host process.
  it("keeps every adapter that passes agentCmdlineNames on the shared node names", () => {
    const fs = require("node:fs");
    const path = require("node:path");
    const hooksDir = path.join(__dirname, "..", "hooks");
    // WorkBuddy's check only matches its bundled macOS Electron task runner.
    const scopedToNonNodeHost = new Set(["workbuddy-hook.js"]);
    // The bracket contents: anything but "]" or a comment opener.
    const setLiteral = /^agentCmdlineNames\s*:\s*new Set\(\[((?:(?!\/[/*])[^\]])*)\]\)/;
    const stringLiteral = /^(?:"[^"\\\n]*"|'[^'\\\n]*')$/;
    const spread = "...DEFAULT_AGENT_CMDLINE_NAMES";
    const spreadsDefault = (contents) => {
      const elements = contents.split(",").map((element) => element.trim());
      if (elements[elements.length - 1] === "") elements.pop(); // trailing comma
      return elements.includes(spread)
        && elements.every((element) => element === spread || stringLiteral.test(element));
    };
    const stale = [];
    for (const file of fs.readdirSync(hooksDir).sort()) {
      if (!file.endsWith(".js") || file === "shared-process.js" || scopedToNonNodeHost.has(file)) continue;
      const src = fs.readFileSync(path.join(hooksDir, file), "utf8");
      for (const { index } of src.matchAll(/\bagentCmdlineNames\b/g)) {
        const rest = src.slice(index);
        const set = setLiteral.exec(rest);
        if (!set || !spreadsDefault(set[1])) stale.push(`${file}: ${rest.split("\n", 1)[0].trim()}`);
      }
    }
    assert.deepStrictEqual(stale, []);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// createPidResolver() — tmux resolution
// ═════════════════════════════════════════════════════════════════════════════

// Mocked tmux bridge tests. The previous { skip: !process.env.TMUX } block
// required a running tmux server with a GUI terminal in the client's ancestry,
// so it never ran in CI and failed silently for tmux users in ssh / IDE
// terminals. These mocked variants always run.
describe("createPidResolver() — tmux bridge (mocked)", () => {
  const { loadSharedProcessWithMock } = require("./helpers/load-shared-process-with-mock");

  function makeMock(routes) {
    return function execFileSync(cmd, args /*, opts */) {
      const key = cmd + " " + args.join(" ");
      for (const [pattern, value] of routes) {
        const match = pattern instanceof RegExp ? pattern.test(key) : pattern === key;
        if (!match) continue;
        if (typeof value === "function") return value();
        return value;
      }
      const err = new Error("ENOENT: no route for " + key);
      err.code = "ENOENT";
      throw err;
    };
  }

  it("(a) walk reaches tmux server; list-clients yields client pid → stablePid is terminal", () => {
    const routes = [
      ["ps -o ppid= -p 100", "200\n"],
      ["ps -o comm= -p 100", "zsh\n"],
      ["ps -o ppid= -p 200", "1\n"],
      ["ps -o comm= -p 200", "tmux\n"],
      ["tmux list-clients -t %1 -F #{client_pid}\t#{client_tty}", "300\t/dev/pts/7\n"],
      ["ps -o comm= -p 300", "alacritty\n"],
      ["ps -o ppid= -p 300", "1\n"],
    ];
    const { mod, cleanup } = loadSharedProcessWithMock({
      execFileSyncMock: makeMock(routes),
      env: { TMUX: "/tmp/tmux-1000/default,200,5", TMUX_PANE: "%1" },
      platform: "linux",
    });
    try {
      const cfg = mod.getPlatformConfig();
      const resolve = mod.createPidResolver({ ...LIVE_GATE, platformConfig: cfg, startPid: 100 });
      const { stablePid, pidChain, tmuxSocket, tmuxClient } = resolve();
      assert.strictEqual(stablePid, 300, "stablePid should be the terminal pid");
      assert.ok(pidChain.includes(200), "pidChain should include tmux server pid");
      assert.ok(pidChain.includes(300), "pidChain should include terminal pid");
      assert.strictEqual(tmuxSocket, "/tmp/tmux-1000/default");
      assert.strictEqual(tmuxClient, "/dev/pts/7");
    } finally {
      cleanup();
    }
  });

  it("(b) walk does not reach tmux server → bridge skipped", () => {
    const routes = [
      ["ps -o ppid= -p 100", "1\n"],
      ["ps -o comm= -p 100", "zsh\n"],
    ];
    const { mod, cleanup } = loadSharedProcessWithMock({
      execFileSyncMock: makeMock(routes),
      env: { TMUX: "/tmp/tmux-1000/default,200,5", TMUX_PANE: "%1" },
      platform: "linux",
    });
    try {
      const cfg = mod.getPlatformConfig();
      const { stablePid, pidChain } = mod.createPidResolver({ ...LIVE_GATE,
        platformConfig: cfg, startPid: 100, maxDepth: 1,
      })();
      assert.strictEqual(stablePid, 100);
      assert.strictEqual(pidChain.length, 1, "no extra hops appended");
    } finally {
      cleanup();
    }
  });

  it("(c) list-clients empty (detached) → bridge skipped, stablePid falls back", () => {
    const routes = [
      ["ps -o ppid= -p 100", "200\n"],
      ["ps -o comm= -p 100", "zsh\n"],
      ["ps -o ppid= -p 200", "1\n"],
      ["ps -o comm= -p 200", "tmux\n"],
      ["tmux list-clients -t %1 -F #{client_pid}\t#{client_tty}", "\n"],
    ];
    const { mod, cleanup } = loadSharedProcessWithMock({
      execFileSyncMock: makeMock(routes),
      env: { TMUX: "/tmp/tmux-1000/default,200,5", TMUX_PANE: "%1" },
      platform: "linux",
    });
    try {
      const cfg = mod.getPlatformConfig();
      const { stablePid, pidChain } = mod.createPidResolver({ ...LIVE_GATE,
        platformConfig: cfg, startPid: 100,
      })();
      assert.ok(!pidChain.some(p => p > 200), "no client pids appended past tmux server");
      assert.strictEqual(stablePid, 200, "falls back to lastGoodPid (tmux server)");
    } finally {
      cleanup();
    }
  });

  it("(d) tmuxSocket parsed from $TMUX exposed on resolver result", () => {
    const routes = [
      ["ps -o ppid= -p 100", "200\n"],
      ["ps -o comm= -p 100", "zsh\n"],
      ["ps -o ppid= -p 200", "1\n"],
      ["ps -o comm= -p 200", "tmux\n"],
      ["tmux list-clients -t %1 -F #{client_pid}\t#{client_tty}", "\n"],
    ];
    const { mod, cleanup } = loadSharedProcessWithMock({
      execFileSyncMock: makeMock(routes),
      env: { TMUX: "/tmp/tmux-1000/work,200,5", TMUX_PANE: "%1" },
      platform: "linux",
    });
    try {
      const cfg = mod.getPlatformConfig();
      const result = mod.createPidResolver({ ...LIVE_GATE, platformConfig: cfg, startPid: 100 })();
      assert.strictEqual(result.tmuxSocket, "/tmp/tmux-1000/work");
    } finally {
      cleanup();
    }
  });

  it("(e) default socket path is preserved for -S focus", () => {
    const routes = [
      ["ps -o ppid= -p 100", "1\n"],
      ["ps -o comm= -p 100", "zsh\n"],
    ];
    const { mod, cleanup } = loadSharedProcessWithMock({
      execFileSyncMock: makeMock(routes),
      env: { TMUX: "/tmp/tmux-1000/default,200,5", TMUX_PANE: "%1" },
      platform: "linux",
    });
    try {
      const cfg = mod.getPlatformConfig();
      const result = mod.createPidResolver({ ...LIVE_GATE,
        platformConfig: cfg, startPid: 100, maxDepth: 1,
      })();
      assert.strictEqual(result.tmuxSocket, "/tmp/tmux-1000/default");
    } finally {
      cleanup();
    }
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// createPidResolver() — herdr bridge (#1139)
// ═════════════════════════════════════════════════════════════════════════════

describe("createPidResolver() — herdr bridge (mocked, #1139)", () => {
  const { loadSharedProcessWithMock } = require("./helpers/load-shared-process-with-mock");

  // claude (100) -> zsh (150) -> herdr server (200, re-parented to launchd).
  const WALK = [
    ["ps -o ppid= -p 100", "150\n"],
    ["ps -o comm= -p 100", "claude\n"],
    ["ps -o ppid= -p 150", "200\n"],
    ["ps -o comm= -p 150", "-zsh\n"],
    ["ps -o ppid= -p 200", "1\n"],
    ["ps -o comm= -p 200", "/opt/homebrew/bin/herdr\n"],
  ];

  function run(table, env = { HERDR_ENV: "1" }) {
    const calls = [];
    const routes = new Map(WALK);
    routes.set("ps -A -o pid=,ppid=,comm=", table);
    const execFileSyncMock = (cmd, args) => {
      const key = cmd + " " + args.join(" ");
      calls.push(key);
      if (routes.has(key)) return routes.get(key);
      const err = new Error("ENOENT: no route for " + key);
      err.code = "ENOENT";
      throw err;
    };
    const { mod, cleanup } = loadSharedProcessWithMock({
      execFileSyncMock,
      env: { HERDR_ENV: undefined, ...env },
      platform: "darwin",
    });
    try {
      const cfg = mod.getPlatformConfig();
      const result = mod.createPidResolver({ ...LIVE_GATE, platformConfig: cfg, startPid: 100 })();
      return { result, calls };
    } finally {
      cleanup();
    }
  }

  it("one client: stablePid is its terminal and the client walk joins pidChain", () => {
    const { result } = run([
      "  1 0 /sbin/launchd",
      "200 1 /opt/homebrew/bin/herdr",
      "150 200 -zsh",
      "100 150 claude",
      "900 1 /Applications/Ghostty.app/Contents/MacOS/ghostty",
      "910 900 -zsh",
      "920 910 /opt/homebrew/bin/herdr",
    ].join("\n"));
    assert.strictEqual(result.stablePid, 900);
    assert.deepStrictEqual(result.pidChain, [100, 150, 200, 920, 910, 900]);
  });

  it("several clients in one terminal app: raise the app without picking a client", () => {
    const { result } = run([
      "200 1 herdr",
      "900 1 /Applications/Ghostty.app/Contents/MacOS/ghostty",
      "910 900 -zsh",
      "920 910 herdr",
      "930 900 -zsh",
      "940 930 herdr",
    ].join("\n"));
    assert.strictEqual(result.stablePid, 900);
    assert.deepStrictEqual(result.pidChain, [100, 150, 200, 900]);
  });

  it("clients in different terminals: refuse to guess", () => {
    const { result } = run([
      "200 1 herdr",
      "900 1 ghostty",
      "920 900 herdr",
      "800 1 /Applications/iTerm.app/Contents/MacOS/iTerm2",
      "820 800 herdr",
    ].join("\n"));
    assert.strictEqual(result.stablePid, 200, "falls back to lastGoodPid (herdr server)");
    assert.deepStrictEqual(result.pidChain, [100, 150, 200]);
  });

  it("ignores other detached herdr servers and clients that reach no terminal", () => {
    const { result } = run([
      "200 1 herdr",
      "300 1 herdr",
      "900 1 ghostty",
      "920 900 herdr",
      "700 1 sshd",
      "720 700 herdr",
    ].join("\n"));
    assert.strictEqual(result.stablePid, 900);
    assert.deepStrictEqual(result.pidChain, [100, 150, 200, 920, 900]);
  });

  it("does not read the process table without HERDR_ENV", () => {
    const { result, calls } = run("900 1 ghostty\n920 900 herdr\n", {});
    assert.strictEqual(result.stablePid, 200);
    assert.ok(!calls.includes("ps -A -o pid=,ppid=,comm="), "no process-table read outside herdr");
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// createPidResolver() — cmux 2.0 wrapper chain (#1506)
// ═════════════════════════════════════════════════════════════════════════════

describe("createPidResolver() — cmux 2.0 wrapper chain (#1506)", () => {
  const { loadSharedProcessWithMock } = require("./helpers/load-shared-process-with-mock");

  it("issue #1506: keeps cmux-tui as stablePid and includes it in pidChain", () => {
    const tree = new Map([
      [100, { ppid: 110, comm: "/Users/me/.local/bin/node", command: "node hooks/clawd-hook.js" }],
      [110, { ppid: 200, comm: "/Users/me/.local/bin/claude", command: "claude" }],
      [200, { ppid: 300, comm: "/bin/zsh", command: "-zsh" }],
      [300, { ppid: 400, comm: "cmux-holder", command: "cmux-holder" }],
      [400, { ppid: 1, comm: "/Applications/cmux RC.app/Contents/Resources/bin/cmux-tui", command: "cmux-tui" }],
    ]);
    const { mod, cleanup } = loadSharedProcessWithMock({
      platform: "darwin",
      env: { TMUX: undefined, TMUX_PANE: undefined, HERDR_ENV: undefined },
      execFileSyncMock(command, args) {
        assert.strictEqual(command, "ps", `unexpected command ${command}`);
        const row = tree.get(Number(args[3]));
        if (!row) {
          const err = new Error(`unexpected PID ${args[3]}`);
          err.code = "ENOENT";
          throw err;
        }
        if (args[1] === "ppid=") return `${row.ppid}\n`;
        if (args[1] === "comm=") return `${row.comm}\n`;
        if (args[1] === "command=") return `${row.command}\n`;
        throw new Error(`unexpected ps probe ${args[1]}`);
      },
    });
    try {
      const resolve = mod.createPidResolver({
        ...LIVE_GATE,
        platformConfig: mod.getPlatformConfig(),
        agentNames: { mac: new Set(["claude"]), linux: new Set(["claude"]) },
        startPid: 100,
      });
      const result = resolve();
      assert.strictEqual(result.agentPid, 110);
      assert.strictEqual(result.stablePid, 400);
      assert.deepStrictEqual(result.pidChain, [100, 110, 200, 300, 400]);
    } finally {
      cleanup();
    }
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// buildElectronLaunchConfig()
// ═════════════════════════════════════════════════════════════════════════════

describe("buildElectronLaunchConfig()", () => {
  it("strips ELECTRON_RUN_AS_NODE and preserves forwarded args", () => {
    const sourceEnv = {
      ELECTRON_RUN_AS_NODE: "1",
      CLAWD_DISABLE_SANDBOX: "0",
      KEEP_ME: "yes",
    };

    const cfg = buildElectronLaunchConfig("D:\\app", {
      platform: "win32",
      env: sourceEnv,
      forwardedArgs: ["--register-protocol"],
    });

    assert.deepStrictEqual(cfg.args, [".", "--register-protocol"]);
    assert.strictEqual(cfg.cwd, "D:\\app");
    assert.strictEqual(cfg.env.ELECTRON_RUN_AS_NODE, undefined);
    assert.strictEqual(cfg.env.KEEP_ME, "yes");
    assert.strictEqual(sourceEnv.ELECTRON_RUN_AS_NODE, "1");
  });

  it("keeps the Linux sandbox fallback when requested", () => {
    const cfg = buildElectronLaunchConfig("/app", {
      platform: "linux",
      env: {
        CLAWD_DISABLE_SANDBOX: "1",
        ELECTRON_RUN_AS_NODE: "1",
      },
      forwardedArgs: ["--foo"],
    });

    assert.deepStrictEqual(cfg.args, [".", "--no-sandbox", "--disable-setuid-sandbox", "--foo"]);
    assert.strictEqual(cfg.env.ELECTRON_RUN_AS_NODE, undefined);
    assert.strictEqual(cfg.env.ELECTRON_DISABLE_SANDBOX, "1");
    assert.strictEqual(cfg.env.CHROME_DEVEL_SANDBOX, "");
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// createPidResolver() — Windows PowerShell / native ancestry path (win32 only)
// ═════════════════════════════════════════════════════════════════════════════

describe("createPidResolver() — Windows PowerShell path", { skip: process.platform !== "win32" }, () => {
  const childProcess = require("child_process");

  function withMockedExec(mockFn, cb) {
    const orig = childProcess.execFileSync;
    childProcess.execFileSync = mockFn;
    try { cb(); } finally { childProcess.execFileSync = orig; }
  }

  // Builds the JSON the snapshot helper expects: one ConvertTo-Json array of
  // process records. Each record: { pid, name, ppid, cmd? }
  function snapshotJson(procs) {
    return JSON.stringify(procs.map((p) => ({
      ProcessId: p.pid,
      Name: p.name,
      ParentProcessId: p.ppid,
      CommandLine: typeof p.cmd === "string" ? p.cmd : null,
      StartIdentity: typeof p.startIdentity === "string" ? p.startIdentity : null,
    })));
  }

  function snapshotEnvelopeJson(procs, foreground) {
    return JSON.stringify({
      processes: JSON.parse(snapshotJson(procs)),
      foreground,
    });
  }

  it("keeps snapshot overrides bounded and invalid values on the default deadline", () => {
    const seen = [];
    const cfg = getPlatformConfig();
    withMockedExec((_file, _args, options) => {
      seen.push(options.timeout);
      return snapshotJson([{ pid: 1000, name: "cmd.exe", ppid: 0 }]);
    }, () => {
      for (const value of [undefined, 0, -1, Infinity, "5000", 3000.5, 5000, 60000]) {
        createPidResolver({ ...LIVE_GATE, platformConfig: cfg, startPid: 1000,
          windowsSnapshotTimeoutMs: value })();
      }
    });
    assert.deepStrictEqual(seen, [3000, 3000, 3000, 3000, 3000, 3000, 5000, 5000]);
  });

  it("uses bounded native Win32/NT ancestry walk without WMI while preserving full CLI and foreground metadata", () => {
    let seen;
    withMockedExec((file, args, options) => {
      seen = { file, args, options };
      return snapshotEnvelopeJson([
        { pid: 300, name: "powershell.exe", ppid: 301, startIdentity: "wrapper-start" },
        { pid: 301, name: "codex.exe", ppid: 302, cmd: "codex --model test", startIdentity: "agent-start" },
        { pid: 302, name: "windowsterminal.exe", ppid: 303, startIdentity: "terminal-start" },
        { pid: 303, name: "explorer.exe", ppid: 0 },
      ], { hwnd: "123456", pid: 302, className: "CASCADIA_HOSTING_WINDOW_CLASS", processName: "WindowsTerminal.exe" });
    }, () => {
      const result = createPidResolver({ ...LIVE_GATE, platformConfig: getPlatformConfig(), startPid: 300,
        agentNames: { win: new Set(["codex.exe"]) } })();
      assert.strictEqual(seen.file, "powershell.exe");
      assert.deepStrictEqual(seen.args.slice(0, 5), ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command"]);
      const script = seen.args[5];
      assert.strictEqual(script.includes("Get-CimInstance"), false, "must not query WMI Get-CimInstance");
      assert.strictEqual(script.includes("Win32_Process"), false, "must not enumerate Win32_Process");
      assert.match(script, /NtQueryInformationProcess/);
      assert.match(script, /QueryFullProcessImageName/);
      assert.match(script, /GetProcessTimes/);
      assert.match(script, /\[ClawdWin32\]::Walk\(300, 8\)/);
      assert.match(script, /Add-Type -TypeDefinition \$typeDef/);
      assert.match(script, /GetForegroundWindow\(\)/);
      assert.match(script, /GetWindowThreadProcessId/);
      assert.strictEqual(result.stablePid, 302, "CLI/noarg retains the terminal anchor");
      assert.strictEqual(result.agentPid, 301);
      assert.strictEqual(result.agentCommandLine, "codex --model test");
      assert.strictEqual(result.foregroundWtHwnd, "123456");
      assert.deepStrictEqual(result.pidChain, [300, 301, 302, 303]);
      assert.strictEqual(result.agentProcessStartIdentity, "win32:agent-start");
      assert.strictEqual(result.sourceProcessStartIdentity, "win32:terminal-start");
      assert.strictEqual(Object.getOwnPropertyDescriptor(result, "agentProcessStartIdentity").enumerable, false);
      assert.strictEqual(Object.getOwnPropertyDescriptor(result, "sourceProcessStartIdentity").enumerable, false);
      assert.strictEqual(seen.options.timeout, 3000, "generic default is unchanged");
      assert.strictEqual(seen.options.windowsHide, true);
      assert.strictEqual(seen.options.maxBuffer, 8 * 1024 * 1024);
    });
  });

  it("populates pidChain by walking the snapshot Map", () => {
    const cfg = getPlatformConfig();
    const resolve = createPidResolver({ ...LIVE_GATE, platformConfig: cfg, startPid: 1000 });
    withMockedExec(() => snapshotJson([
      { pid: 1000, name: "cmd.exe", ppid: 1001 },
      { pid: 1001, name: "explorer.exe", ppid: 0 },
    ]), () => {
      const { pidChain } = resolve();
      assert.ok(pidChain.includes(1000));
      assert.ok(pidChain.includes(1001));
    });
  });

  it("breaks the walk immediately when the snapshot is empty", () => {
    const cfg = getPlatformConfig();
    const resolve = createPidResolver({ ...LIVE_GATE, platformConfig: cfg, startPid: 9999 });
    withMockedExec(() => "", () => {
      const { pidChain } = resolve();
      assert.strictEqual(pidChain.length, 0);
    });
  });

  it("breaks the walk cleanly when ConvertTo-Json outputs 'null'", () => {
    const cfg = getPlatformConfig();
    const resolve = createPidResolver({ ...LIVE_GATE, platformConfig: cfg, startPid: 9000 });
    withMockedExec(() => "null", () => {
      const { pidChain } = resolve();
      assert.strictEqual(pidChain.length, 0, "'null' PS output must abort the walk");
    });
  });

  it("sets stablePid to the terminal PID when a terminal process is found", () => {
    const cfg = getPlatformConfig();
    const resolve = createPidResolver({ ...LIVE_GATE, platformConfig: cfg, startPid: 500 });
    withMockedExec(() => snapshotJson([
      { pid: 500, name: "windowsterminal.exe", ppid: 0 },
    ]), () => {
      const { stablePid } = resolve();
      assert.strictEqual(stablePid, 500);
    });
  });

  it("captures the foreground Windows Terminal HWND from the same snapshot", () => {
    const cfg = getPlatformConfig();
    const resolve = createPidResolver({ ...LIVE_GATE, platformConfig: cfg, startPid: 500 });
    withMockedExec(() => snapshotEnvelopeJson([
      { pid: 500, name: "powershell.exe", ppid: 501 },
      { pid: 501, name: "explorer.exe", ppid: 0 },
      { pid: 700, name: "WindowsTerminal.exe", ppid: 0 },
    ], {
      hwnd: "123456",
      pid: 700,
      className: "CASCADIA_HOSTING_WINDOW_CLASS",
    }), () => {
      const { foregroundWtHwnd } = resolve();
      assert.strictEqual(foregroundWtHwnd, "123456");
    });
  });

  it("rejects foreground HWNDs that are not Windows Terminal host windows", () => {
    const cfg = getPlatformConfig();
    const resolve = createPidResolver({ ...LIVE_GATE, platformConfig: cfg, startPid: 500 });
    withMockedExec(() => snapshotEnvelopeJson([
      { pid: 500, name: "powershell.exe", ppid: 501 },
      { pid: 501, name: "explorer.exe", ppid: 0 },
      { pid: 700, name: "WindowsTerminal.exe", ppid: 0 },
    ], {
      hwnd: "123456",
      pid: 700,
      className: "PseudoConsoleWindow",
    }), () => {
      const { foregroundWtHwnd } = resolve();
      assert.strictEqual(foregroundWtHwnd, null);
    });
  });

  it("detects editor from process name", () => {
    const cfg = getPlatformConfig();
    const resolve = createPidResolver({ ...LIVE_GATE, platformConfig: cfg, startPid: 200 });
    withMockedExec(() => snapshotJson([
      { pid: 200, name: "code.exe", ppid: 0 },
    ]), () => {
      const { detectedEditor } = resolve();
      assert.strictEqual(detectedEditor, "code");
    });
  });

  it("stops the walk at a system boundary process (explorer.exe)", () => {
    const cfg = getPlatformConfig();
    const resolve = createPidResolver({ ...LIVE_GATE, platformConfig: cfg, startPid: 300 });
    withMockedExec(() => snapshotJson([
      { pid: 300, name: "cmd.exe", ppid: 301 },
      { pid: 301, name: "explorer.exe", ppid: 302 },
      { pid: 302, name: "unreachable.exe", ppid: 0 },
    ]), () => {
      const { pidChain } = resolve();
      assert.ok(pidChain.includes(301), "explorer.exe must be in the chain");
      assert.ok(!pidChain.includes(302), "walk must stop after the system boundary");
    });
  });

  it("uses a single PowerShell spawn for the snapshot regardless of chain depth", () => {
    const cfg = getPlatformConfig();
    const resolve = createPidResolver({ ...LIVE_GATE, platformConfig: cfg, startPid: 100 });
    let spawnCount = 0;
    withMockedExec(() => {
      spawnCount++;
      return snapshotJson([
        { pid: 100, name: "cmd.exe", ppid: 101 },
        { pid: 101, name: "powershell.exe", ppid: 102 },
        { pid: 102, name: "windowsterminal.exe", ppid: 0 },
      ]);
    }, () => {
      resolve();
      assert.strictEqual(spawnCount, 1, "snapshot must be taken exactly once");
    });
  });

  it("detects agentPid when agentNameSet matches a process name", () => {
    const cfg = getPlatformConfig();
    const resolve = createPidResolver({ ...LIVE_GATE,
      platformConfig: cfg,
      startPid: 400,
      agentNames: { win: new Set(["claude.exe"]), mac: new Set(["claude"]) },
    });
    withMockedExec(() => snapshotJson([
      { pid: 400, name: "node.exe", ppid: 401 },
      { pid: 401, name: "claude.exe", ppid: 0, cmd: "C:\\Program Files\\claude\\claude.exe" },
    ]), () => {
      const { agentPid, agentCommandLine } = resolve();
      assert.strictEqual(agentPid, 401);
      assert.ok(agentCommandLine.includes("claude.exe"), "agentCommandLine must come from the snapshot");
    });
  });

  it("carries recovery identities privately from the same Windows snapshot", () => {
    const cfg = getPlatformConfig();
    const resolve = createPidResolver({ ...LIVE_GATE,
      platformConfig: cfg,
      startPid: 400,
      agentNames: { win: new Set(["claude.exe"]), mac: new Set(["claude"]) },
    });
    let spawnCount = 0;
    withMockedExec(() => {
      spawnCount++;
      return snapshotJson([
        { pid: 400, name: "node.exe", ppid: 401, startIdentity: "node" },
        { pid: 401, name: "claude.exe", ppid: 402, startIdentity: "agent" },
        { pid: 402, name: "windowsterminal.exe", ppid: 0, startIdentity: "source" },
      ]);
    }, () => {
      const result = resolve();
      assert.strictEqual(spawnCount, 1);
      assert.strictEqual(result.agentProcessStartIdentity, "win32:agent");
      assert.strictEqual(result.sourceProcessStartIdentity, "win32:source");
      assert.strictEqual(Object.keys(result).includes("agentProcessStartIdentity"), false);
      assert.strictEqual(Object.keys(result).includes("sourceProcessStartIdentity"), false);
    });
  });

  it("preserves private recovery identities through lifecycle metadata", () => {
    const cfg = getPlatformConfig();
    const resolve = createPidResolver({ ...LIVE_GATE,
      platformConfig: cfg,
      startPid: 400,
      agentNames: { win: new Set(["claude.exe"]), mac: new Set(["claude"]) },
    });
    withMockedExec(() => snapshotJson([
      { pid: 400, name: "node.exe", ppid: 401, startIdentity: "node" },
      { pid: 401, name: "claude.exe", ppid: 402, startIdentity: "agent" },
      { pid: 402, name: "windowsterminal.exe", ppid: 0, startIdentity: "source" },
    ]), () => {
      const result = resolve({
        namespace: "claude-code",
        sessionId: "recovery-identity-session",
        cacheCwd: "C:/work/project",
        lifecycle: "start",
        cacheable: false,
      });
      assert.strictEqual(result.agentProcessStartIdentity, "win32:agent");
      assert.strictEqual(result.sourceProcessStartIdentity, "win32:source");
      assert.strictEqual(Object.keys(result).includes("agentProcessStartIdentity"), false);
      assert.strictEqual(Object.keys(result).includes("sourceProcessStartIdentity"), false);
    });
  });

  it("detects agentPid via agentCmdlineCheck on node.exe using snapshot CommandLine", () => {
    const cfg = getPlatformConfig();
    const resolve = createPidResolver({ ...LIVE_GATE,
      platformConfig: cfg,
      startPid: 600,
      agentCmdlineCheck: (cmdline) => cmdline.includes("claude-code"),
    });
    withMockedExec(() => snapshotJson([
      { pid: 600, name: "node.exe", ppid: 0, cmd: "node C:\\Users\\x\\AppData\\Local\\claude-code\\index.js" },
    ]), () => {
      const { agentPid, agentCommandLine } = resolve();
      assert.strictEqual(agentPid, 600);
      assert.ok(agentCommandLine.includes("claude-code"));
    });
  });

  it("supports an explicitly scoped non-Node command-line probe", () => {
    const cfg = getPlatformConfig();
    const resolve = createPidResolver({ ...LIVE_GATE,
      platformConfig: cfg,
      startPid: 610,
      agentCmdlineCheck: (cmdline) => cmdline.includes("/cli/bin/codebuddy --serve --session-id"),
      agentCmdlineNames: new Set(["electron.exe"]),
    });
    withMockedExec(() => snapshotJson([
      { pid: 610, name: "electron.exe", ppid: 0, cmd: "C:/WorkBuddy/Electron C:/WorkBuddy/cli/bin/codebuddy --serve --session-id s-1" },
    ]), () => {
      const { agentPid, agentCommandLine } = resolve();
      assert.strictEqual(agentPid, 610);
      assert.ok(agentCommandLine.includes("--session-id"));
    });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// readStdinJsonDetailed() — injectable stream + timeout (#583)
// ═════════════════════════════════════════════════════════════════════════════

describe("readStdinJsonDetailed()", () => {
  it("parses a complete JSON payload on EOF and reports bytes", async () => {
    const stream = new PassThrough();
    const pending = readStdinJsonDetailed({ stream });
    stream.end('{"session_id":"abc-123","cwd":"D:\\\\x"}');

    const result = await pending;
    assert.strictEqual(result.payload.session_id, "abc-123");
    assert.strictEqual(result.bytes, Buffer.byteLength('{"session_id":"abc-123","cwd":"D:\\\\x"}'));
    assert.strictEqual(result.timedOut, false);
    assert.strictEqual(result.parseError, null);
  });

  it("strips a leading UTF-8 BOM before parsing (#638)", async () => {
    const stream = new PassThrough();
    const pending = readStdinJsonDetailed({ stream });
    stream.end('\uFEFF{"session_id":"bom-sid"}');

    const result = await pending;
    assert.strictEqual(result.payload.session_id, "bom-sid");
    assert.strictEqual(result.parseError, null);
  });

  it("treats a lone UTF-8 BOM as an empty payload, not a parse error (#638)", async () => {
    const stream = new PassThrough();
    const pending = readStdinJsonDetailed({ stream });
    stream.end("\uFEFF");

    const result = await pending;
    assert.deepStrictEqual(result.payload, {});
    assert.strictEqual(result.parseError, null);
  });

  it("concatenates chunked writes before parsing", async () => {
    const stream = new PassThrough();
    const pending = readStdinJsonDetailed({ stream });
    stream.write('{"session_id":');
    stream.write('"chunked"');
    stream.end("}");

    const result = await pending;
    assert.strictEqual(result.payload.session_id, "chunked");
    assert.strictEqual(result.timedOut, false);
  });

  it("returns empty payload with bytes:0 when stdin closes with no data", async () => {
    const stream = new PassThrough();
    const pending = readStdinJsonDetailed({ stream });
    stream.end();

    const result = await pending;
    assert.deepStrictEqual(result.payload, {});
    assert.strictEqual(result.bytes, 0);
    assert.strictEqual(result.timedOut, false);
    assert.strictEqual(result.parseError, null);
  });

  it("reports a parse error for malformed JSON but still resolves {}", async () => {
    const stream = new PassThrough();
    const pending = readStdinJsonDetailed({ stream });
    stream.end('{"session_id":"broken"');

    const result = await pending;
    assert.deepStrictEqual(result.payload, {});
    assert.strictEqual(result.bytes, 22);
    assert.ok(typeof result.parseError === "string" && result.parseError.length > 0);
  });

  it("times out when EOF never arrives, keeping any bytes received so far", async () => {
    const stream = new PassThrough();
    const pending = readStdinJsonDetailed({ stream, timeoutMs: 40 });
    stream.write('{"half":');
    // no end() — simulates an intermediary swallowing EOF

    const result = await pending;
    assert.strictEqual(result.timedOut, true);
    assert.strictEqual(result.bytes, 8);
    assert.deepStrictEqual(result.payload, {});
    assert.ok(typeof result.parseError === "string" && result.parseError.length > 0);
  });

  it("parses data that arrived in full even when EOF is swallowed", async () => {
    const stream = new PassThrough();
    const pending = readStdinJsonDetailed({ stream, timeoutMs: 40 });
    stream.write('{"session_id":"no-eof"}');

    const result = await pending;
    assert.strictEqual(result.timedOut, true);
    assert.strictEqual(result.payload.session_id, "no-eof");
    assert.strictEqual(result.parseError, null);
  });

  it("keeps the shared default timeout at 400ms — other agent hooks run ~800ms stdout safety timers that must win the race", () => {
    assert.strictEqual(DEFAULT_STDIN_READ_TIMEOUT_MS, 400);
  });

  it("resolves (instead of crashing) when the stream errors mid-read, reporting a stream error", async () => {
    const stream = new PassThrough();
    const pending = readStdinJsonDetailed({ stream });
    stream.write('{"half":');
    stream.emit("error", new Error("boom"));

    const result = await pending;
    assert.deepStrictEqual(result.payload, {});
    assert.strictEqual(result.bytes, 8);
    assert.strictEqual(result.timedOut, false);
    assert.strictEqual(result.parseError, "stream error: boom");
  });

  it("handles multi-megabyte stdin without truncation", async () => {
    const stream = new PassThrough();
    const pending = readStdinJsonDetailed({ stream });
    const big = JSON.stringify({ session_id: "big-sid", blob: "z".repeat(3 * 1024 * 1024) });
    // write in 64KB slices like a real pipe would
    for (let i = 0; i < big.length; i += 65536) stream.write(big.slice(i, i + 65536));
    stream.end();

    const result = await pending;
    assert.strictEqual(result.payload.session_id, "big-sid");
    assert.strictEqual(result.bytes, Buffer.byteLength(big));
    assert.strictEqual(result.parseError, null);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// #627 provenance: snapshotOk / terminalPid — the fields the pid cache uses to
// refuse caching a degraded Windows snapshot instead of reverse-inferring from
// stablePid. Uses the mock loader so it runs on any platform.
// ═════════════════════════════════════════════════════════════════════════════

describe("createPidResolver() — snapshot provenance (#627, mocked win32)", () => {
  const { loadSharedProcessWithMock } = require("./helpers/load-shared-process-with-mock");

  function snapshotJson(procs) {
    return JSON.stringify(procs.map((p) => ({
      ProcessId: p.pid,
      Name: p.name,
      ParentProcessId: p.ppid,
      CommandLine: typeof p.cmd === "string" ? p.cmd : null,
    })));
  }

  it("snapshotOk true + terminalPid set when the walk reaches a terminal", () => {
    const { mod, cleanup } = loadSharedProcessWithMock({
      execFileSyncMock: () => snapshotJson([
        { pid: 500, name: "node.exe", ppid: 600, cmd: "node C:/x/claude-code/cli.js" },
        { pid: 600, name: "windowsterminal.exe", ppid: 0 },
      ]),
      platform: "win32",
    });
    try {
      const cfg = mod.getPlatformConfig();
      const r = mod.createPidResolver({ ...LIVE_GATE,
        platformConfig: cfg,
        startPid: 500,
        agentNames: { win: new Set(["claude.exe"]), mac: new Set(["claude"]) },
        agentCmdlineCheck: (c) => c.includes("claude-code"),
      })();
      assert.strictEqual(r.snapshotOk, true);
      assert.strictEqual(r.terminalPid, 600);
      assert.strictEqual(r.stablePid, 600);
      assert.strictEqual(r.agentPid, 500);
    } finally {
      cleanup();
    }
  });

  // BASELINE INVERTED BY #681. This case used to assert stablePid === startPid
  // ("decays to the ephemeral start pid — must not be cached"). Refusing to
  // CACHE that pid was never enough: the degraded pid was still SHIPPED as
  // source_pid on that very event, so terminal focus targeted the per-event hook
  // wrapper, which is dead by the time anyone clicks. An attempted-but-failed
  // snapshot now yields the same unavailable shape as the offline gate, with
  // attempted:true to distinguish "tried and failed" from "never tried".
  it("snapshotOk false + NO degraded pid on an empty snapshot (attempted, but nothing to report)", () => {
    const { mod, cleanup } = loadSharedProcessWithMock({
      execFileSyncMock: () => "", // empty PS output → getWindowsProcessSnapshot yields an empty Map
      platform: "win32",
    });
    try {
      const cfg = mod.getPlatformConfig();
      const r = mod.createPidResolver({ ...LIVE_GATE, platformConfig: cfg, startPid: 4242 })();
      assert.strictEqual(r.snapshotOk, false);
      assert.strictEqual(r.terminalPid, null);
      assert.strictEqual(r.stablePid, null, "must NOT decay to the ephemeral start pid (#681)");
      assert.notStrictEqual(r.stablePid, 4242);
      assert.strictEqual(r.agentPid, null);
      assert.strictEqual(r.detectedEditor, null);
      assert.deepStrictEqual(r.pidChain, [], "must be [] — six adapters do a bare pidChain.length");
      assert.strictEqual(r.attempted, true, "the snapshot DID run; it just came back empty");
      assert.strictEqual(r.skipReason, "snapshot-failed");
    } finally {
      cleanup();
    }
  });
});

describe("tmuxSocketFromEnv()", () => {
  it("parses the socket path from $TMUX", () => {
    const saved = process.env.TMUX;
    process.env.TMUX = "/tmp/tmux-1000/work,200,5";
    try {
      assert.strictEqual(tmuxSocketFromEnv(), "/tmp/tmux-1000/work");
    } finally {
      if (saved === undefined) delete process.env.TMUX;
      else process.env.TMUX = saved;
    }
  });

  it("returns null when $TMUX is unset", () => {
    const saved = process.env.TMUX;
    delete process.env.TMUX;
    try {
      assert.strictEqual(tmuxSocketFromEnv(), null);
    } finally {
      if (saved !== undefined) process.env.TMUX = saved;
    }
  });
});

describe("processAlive()", () => {
  it("true for the current process", () => {
    assert.strictEqual(processAlive(process.pid), true);
  });

  it("false for a pid that does not exist", () => {
    assert.strictEqual(processAlive(2147483646), false);
  });

  it("false for non-positive / non-numeric input", () => {
    assert.strictEqual(processAlive(0), false);
    assert.strictEqual(processAlive(-1), false);
    assert.strictEqual(processAlive(null), false);
    assert.strictEqual(processAlive("nope"), false);
  });
});
