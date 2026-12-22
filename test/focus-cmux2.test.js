// test/focus-cmux2.test.js — cmux 2.0 tab focus (#1506): hook-side capture of
// CMUX_TUI_TERMINAL_ID and the caller lookup and app-visible tab switch on click.
const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { loadFocusWithMock } = require("./helpers/load-focus-with-mock");

const { cmuxTerminalFromEnv, applyOrcaPaneKey } = require("../hooks/shared-process");

const TERMINAL_ID = "term_1ff0e0b12c4704fb9d5ec1cb4e27dbb7";
const TAB_ID = "tab_abc12345678901234567890123456789";
const CALLER = { id: TAB_ID, content_kind: "terminal", content_id: TERMINAL_ID, focused: false };
const SHOWN = { result: { app_shown: true, value: CALLER } };
const SOCKET = "/var/folders/5q/g96gxshn0_52qs0lvmc08dr40000gn/T/cmux-tui-501/cmux-app-rc.sock";
const CMUX_BIN_REL = "Contents/Resources/bin/cmux";

// makeCmuxBundle() builds a real macOS-style `.app` on disk and the cmux 2.0
// path only accepts POSIX comm paths, so a Windows host cannot stand in for it.
const posixOnly = { skip: process.platform === "win32" ? "the cmux 2.0 bundle fixture needs a POSIX path on disk" : false };

function makeCmuxBundle({ withCli = true } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cmux2-focus-"));
  const bundlePath = path.join(tmpDir, "cmux RC.app");
  const cliPath = path.join(bundlePath, CMUX_BIN_REL);
  if (withCli) {
    fs.mkdirSync(path.dirname(cliPath), { recursive: true });
    fs.writeFileSync(cliPath, "#!/bin/sh\n", { mode: 0o755 });
  }
  return { tmpDir, bundlePath, cliPath, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) };
}

function saveEnv(keys) {
  return Object.fromEntries(keys.map((key) => [
    key,
    Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined,
  ]));
}

function restoreEnv(saved) {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

// execFile mock for the cmux 2.0 path. `psComm` is what `ps -o pid=,comm=` reports:
// a string for every PID or a function of PID, `oldPathComm` makes the legacy
// workspace-switch probe look like cmux 0.x, and the two results model the lookup
// and the app-facing switch separately.
function mockExecFile({
  psComm = null, cliPath = null, oldPathComm = null,
  lookup = { stdout: JSON.stringify(CALLER) },
  focus = { stdout: JSON.stringify(SHOWN) },
} = {}) {
  const calls = [];
  const mock = function (cmd, args, options, cb) {
    if (typeof options === "function") { cb = options; options = {}; }
    calls.push({ cmd, args: [...args], options });
    if (cmd === "ps") {
      if (args[0] === "-o" && args[1] === "pid=,comm=") {
        const pids = String(args[3] || "").split(",").filter(Boolean);
        const rows = pids.map((pid) => {
          const comm = typeof psComm === "function" ? psComm(Number(pid)) : psComm;
          return `${pid} ${comm ?? ""}`;
        });
        if (cb) cb(null, rows.join("\n"), "");
        return;
      }
      if (args[0] === "-o" && args[1] === "comm=") {
        if (cb) cb(null, oldPathComm ?? "", "");
        return;
      }
      if (args[0] === "-o" && args[1] === "pid=,tty=") {
        if (cb) cb(null, "", "");
        return;
      }
      if (cb) cb(null, "", "");
      return;
    }
    if (cliPath && cmd === cliPath) {
      const cliResult = args.includes("show") ? lookup : focus;
      if (cb) cb(cliResult.err || null, cliResult.stdout || "", cliResult.stderr || "");
      return;
    }
    if (cmd === "mdfind") {
      if (cb) cb(null, "", "");
      return;
    }
    if (cb) cb(null, "", "");
  };
  return { mock, calls };
}

function withFocus(cli, fn, platform = "darwin") {
  const logs = [];
  const { initFocus, cleanup } = loadFocusWithMock(cli.mock, { platform });
  try {
    const api = initFocus({ focusLog: (m) => logs.push(String(m)) });
    return fn(api.__test, logs, api);
  } finally {
    cleanup();
  }
}

describe("cmuxTerminalFromEnv (hook side)", () => {
  it("issue #1506: captures the terminal id and socket inside a cmux pane", () => {
    assert.deepStrictEqual(
      cmuxTerminalFromEnv({
        TERM_PROGRAM: "cmux",
        TERM_PROGRAM_VERSION: "2.0.0",
        CMUX_TUI_TERMINAL_ID: TERMINAL_ID,
        CMUX_TUI_SOCKET: SOCKET,
      }),
      { terminalId: TERMINAL_ID, socket: SOCKET }
    );
    assert.deepStrictEqual(
      cmuxTerminalFromEnv({ TERM_PROGRAM: "cmux", CMUX_TUI_TERMINAL_ID: `  ${TERMINAL_ID}  ` }),
      { terminalId: TERMINAL_ID, socket: null }
    );
  });

  it("issue #1506: accepts ghostty with the Claude wrapper marker", () => {
    assert.deepStrictEqual(
      cmuxTerminalFromEnv({
        TERM_PROGRAM: "ghostty",
        CMUX_TUI_CLAUDE_WRAPPER_ACTIVE: "1",
        CMUX_TUI_TERMINAL_ID: TERMINAL_ID,
        CMUX_TUI_SOCKET: SOCKET,
      }),
      { terminalId: TERMINAL_ID, socket: SOCKET }
    );
  });

  it("issue #1506: accepts ghostty with the Codex wrapper marker", () => {
    assert.deepStrictEqual(
      cmuxTerminalFromEnv({
        TERM_PROGRAM: "ghostty",
        CMUX_TUI_CODEX_WRAPPER_ACTIVE: "1",
        CMUX_TUI_TERMINAL_ID: TERMINAL_ID,
        CMUX_TUI_SOCKET: SOCKET,
      }),
      { terminalId: TERMINAL_ID, socket: SOCKET }
    );
  });

  it("issue #1506: rejects ghostty without a cmux wrapper marker as a real Ghostty that inherited the variables", () => {
    assert.strictEqual(
      cmuxTerminalFromEnv({
        TERM_PROGRAM: "ghostty",
        CMUX_TUI_TERMINAL_ID: TERMINAL_ID,
        CMUX_TUI_SOCKET: SOCKET,
      }),
      null
    );
  });

  it("issue #1506: rejects non-ghostty TERM_PROGRAM values even with a wrapper marker", () => {
    for (const termProgram of ["vscode", "Apple_Terminal", "iTerm.app", undefined]) {
      for (const marker of ["CMUX_TUI_CLAUDE_WRAPPER_ACTIVE", "CMUX_TUI_CODEX_WRAPPER_ACTIVE"]) {
        assert.strictEqual(
          cmuxTerminalFromEnv({
            TERM_PROGRAM: termProgram,
            CMUX_TUI_TERMINAL_ID: TERMINAL_ID,
            CMUX_TUI_SOCKET: SOCKET,
            [marker]: "1",
          }),
          null,
          `${String(termProgram)} ${marker}`
        );
      }
    }
  });

  it("issue #1506: rejects an empty cmux wrapper marker on ghostty", () => {
    for (const marker of ["CMUX_TUI_CLAUDE_WRAPPER_ACTIVE", "CMUX_TUI_CODEX_WRAPPER_ACTIVE"]) {
      assert.strictEqual(
        cmuxTerminalFromEnv({
          TERM_PROGRAM: "ghostty",
          CMUX_TUI_TERMINAL_ID: TERMINAL_ID,
          CMUX_TUI_SOCKET: SOCKET,
          [marker]: "",
        }),
        null,
        marker
      );
    }
  });

  it("issue #1506: rejects an inherited CMUX_TUI_TERMINAL_ID from any inner host", () => {
    for (const termProgram of ["vscode", "Apple_Terminal", "iTerm.app", undefined]) {
      assert.strictEqual(
        cmuxTerminalFromEnv({
          TERM_PROGRAM: termProgram,
          CMUX_TUI_TERMINAL_ID: TERMINAL_ID,
          CMUX_TUI_SOCKET: SOCKET,
        }),
        null,
        String(termProgram)
      );
    }
  });

  it("issue #1506: vetoes the ghostty wrapper shape inside another host or remote mode", () => {
    const base = {
      TERM_PROGRAM: "ghostty",
      CMUX_TUI_CLAUDE_WRAPPER_ACTIVE: "1",
      CMUX_TUI_TERMINAL_ID: TERMINAL_ID,
      CMUX_TUI_SOCKET: SOCKET,
    };
    for (const key of ["TMUX", "STY", "WEZTERM_PANE"]) {
      assert.strictEqual(cmuxTerminalFromEnv({ ...base, [key]: "x" }), null, key);
    }
    assert.strictEqual(cmuxTerminalFromEnv({ ...base, HERDR_ENV: "1" }), null, "HERDR_ENV");
    assert.strictEqual(cmuxTerminalFromEnv({ ...base, CLAWD_REMOTE: "1" }), null, "remote");
    assert.strictEqual(
      cmuxTerminalFromEnv({ ...base, CLAWD_REMOTE: "1", CLAWD_SSH_REMOTE: "1" }),
      null,
      "remote ssh"
    );
  });

  it("issue #1506: rejects malformed terminal ids from the ghostty wrapper shape", () => {
    const badIds = [
      "term_1ff0",
      `term_${"1FF0E0B12C4704FB9D5EC1CB4E27DBB7"}`,
      "session_1ff0e0b12c4704fb9d5ec1cb4e27dbb7",
    ];
    for (const marker of ["CMUX_TUI_CLAUDE_WRAPPER_ACTIVE", "CMUX_TUI_CODEX_WRAPPER_ACTIVE"]) {
      for (const CMUX_TUI_TERMINAL_ID of badIds) {
        assert.strictEqual(
          cmuxTerminalFromEnv({
            TERM_PROGRAM: "ghostty",
            CMUX_TUI_TERMINAL_ID,
            [marker]: "1",
          }),
          null,
          `${marker} ${CMUX_TUI_TERMINAL_ID}`
        );
      }
    }
  });

  it("issue #1506: vetoes a multiplexer or terminal nested inside the pane", () => {
    for (const key of ["TMUX", "ZELLIJ", "STY", "KITTY_WINDOW_ID", "WEZTERM_PANE"]) {
      assert.strictEqual(
        cmuxTerminalFromEnv({
          TERM_PROGRAM: "cmux",
          CMUX_TUI_TERMINAL_ID: TERMINAL_ID,
          [key]: "x",
        }),
        null,
        key
      );
    }
  });

  it("issue #1506: vetoes the cmux terminal inside a herdr pane", () => {
    const env = {
      TERM_PROGRAM: "cmux",
      HERDR_ENV: "1",
      HERDR_PANE_ID: "w5:p4",
      HERDR_SOCKET_PATH: "/tmp/herdr.sock",
      CMUX_TUI_TERMINAL_ID: TERMINAL_ID,
      CMUX_TUI_SOCKET: SOCKET,
    };
    assert.strictEqual(cmuxTerminalFromEnv(env), null);
    assert.deepStrictEqual(applyOrcaPaneKey({ state: "working" }, env), {
      state: "working",
      herdr_pane_id: "w5:p4",
      herdr_socket: "/tmp/herdr.sock",
    });
  });

  it("issue #1506: never ships from a remote hook", () => {
    assert.strictEqual(
      cmuxTerminalFromEnv({ TERM_PROGRAM: "cmux", CMUX_TUI_TERMINAL_ID: TERMINAL_ID, CLAWD_REMOTE: "1" }),
      null
    );
    assert.strictEqual(
      cmuxTerminalFromEnv({ TERM_PROGRAM: "cmux", CMUX_TUI_TERMINAL_ID: TERMINAL_ID, CLAWD_REMOTE: "1", CLAWD_SSH_REMOTE: "1" }),
      null
    );
  });

  it("issue #1506: rejects malformed terminal ids", () => {
    const badIds = [
      "term_xyz",
      `-${TERMINAL_ID}`,
      `term_${"1FF0E0B12C4704FB9D5EC1CB4E27DBB7"}`,
      "term_1ff0e0b12c4704fb9d5ec1cb4e27dbb 7",
      "term_1ff0e0b12c4704fb9d5ec1cb4e27dbb",
      "term_1ff0e0b12c4704fb9d5ec1cb4e27dbb77",
      "session_1ff0e0b12c4704fb9d5ec1cb4e27dbb7",
      "",
    ];
    for (const CMUX_TUI_TERMINAL_ID of badIds) {
      assert.strictEqual(
        cmuxTerminalFromEnv({ TERM_PROGRAM: "cmux", CMUX_TUI_TERMINAL_ID }),
        null,
        CMUX_TUI_TERMINAL_ID
      );
    }
  });

  it("issue #1506: drops a relative or multiline socket but keeps the terminal id", () => {
    assert.deepStrictEqual(
      cmuxTerminalFromEnv({ TERM_PROGRAM: "cmux", CMUX_TUI_TERMINAL_ID: TERMINAL_ID, CMUX_TUI_SOCKET: "cmux.sock" }),
      { terminalId: TERMINAL_ID, socket: null }
    );
    assert.deepStrictEqual(
      cmuxTerminalFromEnv({ TERM_PROGRAM: "cmux", CMUX_TUI_TERMINAL_ID: TERMINAL_ID, CMUX_TUI_SOCKET: "/tmp/cmux\n.sock" }),
      { terminalId: TERMINAL_ID, socket: null }
    );
  });

  it("issue #1506: applyOrcaPaneKey adds cmux fields to the body only inside cmux", () => {
    const body = applyOrcaPaneKey({ state: "working" }, {
      TERM_PROGRAM: "cmux",
      CMUX_TUI_TERMINAL_ID: TERMINAL_ID,
      CMUX_TUI_SOCKET: SOCKET,
    });
    assert.deepStrictEqual(body, {
      state: "working",
      cmux_terminal_id: TERMINAL_ID,
      cmux_socket: SOCKET,
    });
    assert.deepStrictEqual(
      applyOrcaPaneKey({ state: "working" }, { TERM_PROGRAM: "cmux", CMUX_TUI_TERMINAL_ID: TERMINAL_ID }),
      { state: "working", cmux_terminal_id: TERMINAL_ID }
    );
    assert.deepStrictEqual(
      applyOrcaPaneKey({ state: "idle" }, { TERM_PROGRAM: "vscode", CMUX_TUI_TERMINAL_ID: TERMINAL_ID }),
      { state: "idle" }
    );
  });

  it("issue #1506: applyOrcaPaneKey forwards cmux fields from the ghostty wrapper shape", () => {
    assert.deepStrictEqual(
      applyOrcaPaneKey({ state: "working" }, {
        TERM_PROGRAM: "ghostty",
        CMUX_TUI_CLAUDE_WRAPPER_ACTIVE: "1",
        CMUX_TUI_TERMINAL_ID: TERMINAL_ID,
        CMUX_TUI_SOCKET: SOCKET,
      }),
      {
        state: "working",
        cmux_terminal_id: TERMINAL_ID,
        cmux_socket: SOCKET,
      }
    );
    assert.deepStrictEqual(
      applyOrcaPaneKey({ state: "working" }, {
        TERM_PROGRAM: "ghostty",
        CMUX_TUI_TERMINAL_ID: TERMINAL_ID,
        CMUX_TUI_SOCKET: SOCKET,
      }),
      { state: "working" }
    );
  });
});

describe("scheduleCmuxTabFocus (focus side)", () => {
  it("issue #1506: resolves the caller and shows its tab in the app using the same socket", posixOnly, async () => {
    const fixture = makeCmuxBundle();
    const saved = saveEnv(["CMUX_MUX_SOCKET", "CMUX_TUI_TERMINAL_ID", "CMUX_SOCKET_PATH", "CMUX_TUI_SOCKET"]);
    process.env.CMUX_MUX_SOCKET = "/tmp/old-mux.sock";
    process.env.CMUX_TUI_TERMINAL_ID = `term_${"0".repeat(32)}`;
    process.env.CMUX_SOCKET_PATH = "/tmp/old-cmux.sock";
    process.env.CMUX_TUI_SOCKET = "/tmp/old-tui.sock";
    try {
      const cli = mockExecFile({
        psComm: `${fixture.bundlePath}/Contents/Resources/bin/cmux-tui`,
        cliPath: fixture.cliPath,
      });
      await withFocus(cli, async (t, logs) => {
        const res = await t.scheduleCmuxTabFocus({
          sourcePid: 900,
          pidChain: [900, 920],
          cmuxTerminalId: TERMINAL_ID,
          cmuxSocket: SOCKET,
        });
        assert.deepStrictEqual(res, { ok: true, reason: "cmux2-tab-focused" });
        const calls = cli.calls.filter((c) => c.cmd === fixture.cliPath);
        assert.deepStrictEqual(calls.map(c => c.args), [
          ["--socket", SOCKET, "--json", "tab", "caller", "show"],
          ["--socket", SOCKET, "--json", "agents", "terminal", "focus", TAB_ID],
        ]);
        for (const call of calls) {
          assert.strictEqual(call.options.timeout, 6000);
          assert.strictEqual(call.options.env.CMUX_TUI_TERMINAL_ID, TERMINAL_ID);
          assert.strictEqual(call.options.env.CMUX_TUI_SOCKET, SOCKET);
          assert.strictEqual(call.options.env.CMUX_MUX_SOCKET, undefined);
          assert.strictEqual(call.options.env.CMUX_SOCKET_PATH, undefined);
        }
        assert.ok(
          logs.some((l) => l.includes("branch=cmux2 reason=cmux2-tab-focused")),
          JSON.stringify(logs)
        );
      });
    } finally {
      restoreEnv(saved);
      fixture.cleanup();
    }
  });

  it("issue #1506: omits --socket when the request has no socket", posixOnly, async () => {
    const fixture = makeCmuxBundle();
    const saved = saveEnv(["CMUX_TUI_SOCKET"]);
    process.env.CMUX_TUI_SOCKET = "/tmp/inherited.sock";
    try {
      const cli = mockExecFile({
        psComm: `${fixture.bundlePath}/Contents/Resources/bin/cmux-tui`,
        cliPath: fixture.cliPath,
      });
      await withFocus(cli, async (t) => {
        const res = await t.scheduleCmuxTabFocus({
          sourcePid: 900,
          pidChain: [],
          cmuxTerminalId: TERMINAL_ID,
          cmuxSocket: null,
        });
        assert.deepStrictEqual(res, { ok: true, reason: "cmux2-tab-focused" });
        const calls = cli.calls.filter((c) => c.cmd === fixture.cliPath);
        assert.deepStrictEqual(calls.map(c => c.args), [
          ["--json", "tab", "caller", "show"],
          ["--json", "agents", "terminal", "focus", TAB_ID],
        ]);
        for (const call of calls) assert.strictEqual(call.options.env.CMUX_TUI_SOCKET, undefined);
      });
    } finally {
      restoreEnv(saved);
      fixture.cleanup();
    }
  });

  it("issue #1506: never switches on an invalid or mismatched caller, even on exit 0", posixOnly, async () => {
    const fixture = makeCmuxBundle();
    try {
      for (const stdout of [
        "", "not JSON", "null", "{}",
        JSON.stringify({ ...CALLER, id: "--help" }),
        JSON.stringify({ ...CALLER, id: [TAB_ID] }),
        JSON.stringify({ ...CALLER, id: TERMINAL_ID }),
        JSON.stringify({ ...CALLER, content_kind: "browser" }),
        JSON.stringify({ ...CALLER, content_id: `term_${"0".repeat(32)}` }),
      ]) {
        const cli = mockExecFile({
          psComm: `${fixture.bundlePath}/Contents/Resources/bin/cmux-tui`,
          cliPath: fixture.cliPath, lookup: { stdout },
        });
        await withFocus(cli, async (t) => {
          const res = await t.scheduleCmuxTabFocus({ sourcePid: 900, cmuxTerminalId: TERMINAL_ID });
          assert.deepStrictEqual(res, { ok: false, reason: "cmux2-invalid-caller" }, stdout);
          assert.strictEqual(cli.calls.filter(c => c.cmd === fixture.cliPath).length, 1);
        });
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("issue #1506: even a daemon-focused tab needs app focus, and that step can fail", posixOnly, async () => {
    const fixture = makeCmuxBundle();
    try {
      for (const killed of [false, true]) {
        const cli = mockExecFile({
          psComm: `${fixture.bundlePath}/Contents/Resources/bin/cmux-tui`,
          cliPath: fixture.cliPath,
          lookup: { stdout: JSON.stringify({ ...CALLER, focused: true }) },
          focus: { err: Object.assign(new Error("failed"), { code: 1, killed }) },
        });
        await withFocus(cli, async (t, logs) => {
          const res = await t.scheduleCmuxTabFocus({ sourcePid: 900, cmuxTerminalId: TERMINAL_ID });
          assert.deepStrictEqual(res, { ok: false, reason: killed ? "cmux2-cli-timeout" : "cmux2-focus-failed" });
          assert.ok(cli.calls.some(c => c.cmd === fixture.cliPath && c.args.at(-1) === TAB_ID));
          assert.ok(!logs.some(line => line.includes("cmux2-tab-focused")));
        });
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("issue #1506: daemon success alone does not confirm the app showed the intended tab", posixOnly, async () => {
    const fixture = makeCmuxBundle();
    try {
      for (const stdout of [
        "not JSON", "{}",
        JSON.stringify({ result: { app_shown: false, app_not_shown: "app.not_found", value: CALLER } }),
        JSON.stringify({ result: { app_shown: true, value: { ...CALLER, id: `tab_${"1".repeat(32)}` } } }),
      ]) {
        const cli = mockExecFile({
          psComm: `${fixture.bundlePath}/Contents/Resources/bin/cmux-tui`,
          cliPath: fixture.cliPath, focus: { stdout },
        });
        await withFocus(cli, async (t, logs) => {
          const res = await t.scheduleCmuxTabFocus({ sourcePid: 900, cmuxTerminalId: TERMINAL_ID });
          assert.deepStrictEqual(res, { ok: false, reason: "cmux2-focus-unconfirmed" });
          assert.ok(!logs.some(line => line.includes("cmux2-tab-focused")));
        });
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("issue #1506: a request with a cmux terminal id skips the old workspace path", posixOnly, async () => {
    const fixture = makeCmuxBundle();
    try {
      const cli = mockExecFile({
        psComm: `${fixture.bundlePath}/Contents/Resources/bin/cmux-tui`,
        cliPath: fixture.cliPath,
        oldPathComm: "/Applications/cmux.app/Contents/MacOS/cmux\n",
      });
      await withFocus(cli, async (_t, logs, api) => {
        api.focusTerminalWindow({
          sourcePid: 900,
          pidChain: [100, 900],
          cwd: "/Users/me/repo",
          cmuxTerminalId: TERMINAL_ID,
          cmuxSocket: SOCKET,
          sessionId: "s1",
          agentId: "claude-code",
        });
        await new Promise((r) => setTimeout(r, 50));
        assert.ok(
          cli.calls.some((c) => c.cmd === fixture.cliPath && c.args.join(" ") === `--socket ${SOCKET} --json agents terminal focus ${TAB_ID}`),
          JSON.stringify(cli.calls.map((c) => [c.cmd, c.args]))
        );
        assert.ok(!cli.calls.some((c) => c.cmd === "mdfind"), "old cmux workspace path must not run");
        assert.ok(
          !cli.calls.some((c) => c.args.includes("focus-panel") || c.args.includes("select-workspace")),
          "old workspace commands must not run"
        );
        assert.ok(
          logs.some((l) => l.includes("cmuxTerm=") && !l.includes("cmuxTerm=-")),
          JSON.stringify(logs)
        );
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("issue #1506: a request without a cmux terminal id keeps the old workspace path", posixOnly, async () => {
    const fixture = makeCmuxBundle();
    try {
      const cli = mockExecFile({
        psComm: `${fixture.bundlePath}/Contents/Resources/bin/cmux-tui`,
        cliPath: fixture.cliPath,
        oldPathComm: "/Applications/cmux.app/Contents/MacOS/cmux\n",
      });
      await withFocus(cli, async (_t, _logs, api) => {
        api.focusTerminalWindow({
          sourcePid: 900,
          pidChain: [100, 900],
          cwd: "/Users/me/repo",
          sessionId: "s2",
          agentId: "claude-code",
        });
        await new Promise((r) => setTimeout(r, 50));
        assert.ok(cli.calls.some((c) => c.cmd === "mdfind"), JSON.stringify(cli.calls.map((c) => c.cmd)));
        assert.ok(!cli.calls.some((c) => c.cmd === fixture.cliPath));
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("issue #1506: falls back to the cmux 0.x workspace switch when cmux-tui is not sourcePid", posixOnly, async () => {
    const fixture = makeCmuxBundle();
    try {
      const cli = mockExecFile({
        psComm: (pid) => pid === 900
          ? "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal"
          : `${fixture.bundlePath}/Contents/Resources/bin/cmux-tui`,
        cliPath: fixture.cliPath,
        oldPathComm: "/Applications/cmux.app/Contents/MacOS/cmux\n",
      });
      await withFocus(cli, async (_t, logs, api) => {
        api.focusTerminalWindow({
          sourcePid: 900,
          pidChain: [900, 100],
          cwd: "/Users/me/repo",
          cmuxTerminalId: TERMINAL_ID,
          cmuxSocket: SOCKET,
          sessionId: "s-fallback",
          agentId: "claude-code",
        });
        await new Promise((r) => setTimeout(r, 50));
        assert.ok(
          cli.calls.some((c) => c.cmd === "ps" && c.args.join(" ") === "-o comm= -p 900,100"),
          JSON.stringify(cli.calls.map((c) => [c.cmd, c.args]))
        );
        assert.ok(cli.calls.some((c) => c.cmd === "mdfind"), JSON.stringify(cli.calls.map((c) => c.cmd)));
        assert.ok(!cli.calls.some((c) => c.cmd === fixture.cliPath));
        assert.ok(logs.some((l) => l.includes("branch=cmux2 reason=cmux2-app-not-found")), JSON.stringify(logs));
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("issue #1506: does not fall back to cmux 0.x when the cmux2 CLI fails", posixOnly, async () => {
    const fixture = makeCmuxBundle();
    try {
      const failed = Object.assign(new Error("exit 1"), { code: 1 });
      const cli = mockExecFile({
        psComm: `${fixture.bundlePath}/Contents/Resources/bin/cmux-tui`,
        cliPath: fixture.cliPath,
        lookup: { err: failed, stderr: '{"code":"selector.not_found","message":"terminal gone"}\n' },
        oldPathComm: "/Applications/cmux.app/Contents/MacOS/cmux\n",
      });
      await withFocus(cli, async (_t, logs, api) => {
        api.focusTerminalWindow({
          sourcePid: 900,
          pidChain: [900, 100],
          cwd: "/Users/me/repo",
          cmuxTerminalId: TERMINAL_ID,
          cmuxSocket: SOCKET,
          sessionId: "s-cli-failure",
          agentId: "claude-code",
        });
        await new Promise((r) => setTimeout(r, 50));
        assert.ok(cli.calls.some((c) => c.cmd === fixture.cliPath), JSON.stringify(cli.calls.map((c) => c.cmd)));
        assert.ok(!cli.calls.some((c) => c.cmd === "mdfind"), "0.x fallback must not run after a CLI failure");
        assert.ok(
          logs.some((l) => l.includes("branch=cmux2 reason=cmux2-lookup-failed")),
          JSON.stringify(logs)
        );
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("issue #1506: does not fall back to cmux 0.x when the cmux2 CLI is not found", posixOnly, async () => {
    const fixture = makeCmuxBundle({ withCli: false });
    try {
      const cli = mockExecFile({
        psComm: `${fixture.bundlePath}/Contents/Resources/bin/cmux-tui`,
        oldPathComm: "/Applications/cmux.app/Contents/MacOS/cmux\n",
      });
      await withFocus(cli, async (_t, logs, api) => {
        api.focusTerminalWindow({
          sourcePid: 900,
          pidChain: [900, 100],
          cwd: "/Users/me/repo",
          cmuxTerminalId: TERMINAL_ID,
          cmuxSocket: SOCKET,
          sessionId: "s-cli-not-found",
          agentId: "claude-code",
        });
        await new Promise((r) => setTimeout(r, 50));
        assert.ok(
          logs.some((l) => l.includes("branch=cmux2 reason=cmux2-cli-not-found")),
          JSON.stringify(logs)
        );
        assert.ok(
          !cli.calls.some((c) => c.cmd === "mdfind"),
          `0.x fallback must not run when the CLI is missing: ${JSON.stringify(cli.calls)}`
        );
        assert.ok(
          !cli.calls.some((c) => c.cmd === "ps" && c.args.join(" ") === "-o comm= -p 900,100"),
          `0.x probe must not run against pidChain: ${JSON.stringify(cli.calls)}`
        );
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("issue #1506: does not fall back to cmux 0.x when the cmux2 CLI times out", posixOnly, async () => {
    const fixture = makeCmuxBundle();
    try {
      const timeout = Object.assign(new Error("killed"), { killed: true, signal: "SIGTERM" });
      const cli = mockExecFile({
        psComm: `${fixture.bundlePath}/Contents/Resources/bin/cmux-tui`,
        cliPath: fixture.cliPath,
        lookup: { err: timeout },
        oldPathComm: "/Applications/cmux.app/Contents/MacOS/cmux\n",
      });
      await withFocus(cli, async (_t, logs, api) => {
        api.focusTerminalWindow({
          sourcePid: 900,
          pidChain: [900, 100],
          cwd: "/Users/me/repo",
          cmuxTerminalId: TERMINAL_ID,
          cmuxSocket: SOCKET,
          sessionId: "s-cli-timeout",
          agentId: "claude-code",
        });
        await new Promise((r) => setTimeout(r, 50));
        assert.ok(cli.calls.some((c) => c.cmd === fixture.cliPath), JSON.stringify(cli.calls.map((c) => c.cmd)));
        assert.ok(
          logs.some((l) => l.includes("branch=cmux2 reason=cmux2-cli-timeout")),
          JSON.stringify(logs)
        );
        assert.ok(
          !cli.calls.some((c) => c.cmd === "mdfind"),
          `0.x fallback must not run after a CLI timeout: ${JSON.stringify(cli.calls)}`
        );
        assert.ok(
          !cli.calls.some((c) => c.cmd === "ps" && c.args.join(" ") === "-o comm= -p 900,100"),
          `0.x probe must not run against pidChain: ${JSON.stringify(cli.calls)}`
        );
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("issue #1506: reports cmux2-app-not-found when no process lives in an app bundle", async () => {
    const cli = mockExecFile({ psComm: "/usr/local/bin/cmux-tui" });
    await withFocus(cli, async (t, logs) => {
      const res = await t.scheduleCmuxTabFocus({
        sourcePid: 900,
        pidChain: [900, 920],
        cmuxTerminalId: TERMINAL_ID,
      });
      assert.deepStrictEqual(res, { ok: false, reason: "cmux2-app-not-found" });
      assert.ok(logs.some((l) => l.includes("branch=cmux2 reason=cmux2-app-not-found")), JSON.stringify(logs));
      assert.ok(!cli.calls.some((c) => c.args.includes("tab")));
    });
  });

  it("issue #1506: checks only sourcePid and rejects an inner terminal above cmux-tui", posixOnly, async () => {
    const fixture = makeCmuxBundle();
    try {
      const cli = mockExecFile({
        psComm: (pid) => pid === 900
          ? "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal"
          : `${fixture.bundlePath}/Contents/Resources/bin/cmux-tui`,
        cliPath: fixture.cliPath,
      });
      await withFocus(cli, async (t, logs) => {
        const res = await t.scheduleCmuxTabFocus({
          sourcePid: 900,
          pidChain: [900, 920],
          cmuxTerminalId: TERMINAL_ID,
        });
        assert.deepStrictEqual(res, { ok: false, reason: "cmux2-app-not-found" });
        assert.ok(logs.some((l) => l.includes("branch=cmux2 reason=cmux2-app-not-found")), JSON.stringify(logs));
        const probes = cli.calls.filter((c) => c.cmd === "ps" && c.args[1] === "pid=,comm=");
        assert.deepStrictEqual(probes.map((c) => c.args), [["-o", "pid=,comm=", "-p", "900"]]);
        assert.ok(cli.calls.every((c) => c.cmd === "ps"), JSON.stringify(cli.calls.map((c) => c.cmd)));
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("issue #1506: logs only the source comm basename for cmux2-app-not-found", async () => {
    const cli = mockExecFile({
      psComm: "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
    });
    await withFocus(cli, async (t, logs) => {
      const res = await t.scheduleCmuxTabFocus({
        sourcePid: 900,
        pidChain: [900],
        cmuxTerminalId: TERMINAL_ID,
      });
      assert.deepStrictEqual(res, { ok: false, reason: "cmux2-app-not-found" });
      const line = logs.find((l) => l.includes("branch=cmux2 reason=cmux2-app-not-found"));
      assert.ok(line, JSON.stringify(logs));
      assert.ok(line.includes("source=Terminal"), line);
      assert.ok(!line.includes("/System/Applications"), line);
    });
  });

  it("issue #1506: an invalid sourcePid reports source=- without probing it", async () => {
    const cli = mockExecFile();
    await withFocus(cli, async (t, logs) => {
      for (const sourcePid of [undefined, 0, "abc"]) {
        logs.length = 0;
        cli.calls.length = 0;
        const request = { pidChain: [900, 100], cmuxTerminalId: TERMINAL_ID };
        if (sourcePid !== undefined) request.sourcePid = sourcePid;
        const res = await t.scheduleCmuxTabFocus(request);
        assert.deepStrictEqual(res, { ok: false, reason: "cmux2-app-not-found" }, String(sourcePid));
        const line = logs.find((l) => l.includes("branch=cmux2 reason=cmux2-app-not-found"));
        assert.ok(line && line.includes("source=-"), `${String(sourcePid)} ${JSON.stringify(logs)}`);
        assert.deepStrictEqual(cli.calls, [], String(sourcePid));
      }
    });
  });

  it("issue #1506: an invalid sourcePid still falls back to cmux 0.x against pidChain", async () => {
    const cli = mockExecFile({
      oldPathComm: "/Applications/cmux.app/Contents/MacOS/cmux\n",
    });
    await withFocus(cli, async (t, logs) => {
      for (const sourcePid of [undefined, 0, "abc"]) {
        logs.length = 0;
        cli.calls.length = 0;
        t.executeMacFocusRequest({
          key: `invalid-${String(sourcePid)}`,
          sourcePid,
          pidChain: [900, 100],
          cwd: "/Users/me/repo",
          cmuxTerminalId: TERMINAL_ID,
          cmuxSocket: SOCKET,
          sessionId: `s-invalid-${String(sourcePid)}`,
          agentId: "claude-code",
        });
        await new Promise((r) => setTimeout(r, 50));
        const line = logs.find((l) => l.includes("branch=cmux2 reason=cmux2-app-not-found"));
        assert.ok(line, `${String(sourcePid)} ${JSON.stringify(logs)}`);
        assert.ok(line.includes("source=-"), line);
        assert.ok(
          cli.calls.some((c) => c.cmd === "ps" && c.args.join(" ") === "-o comm= -p 900,100"),
          `${String(sourcePid)} ${JSON.stringify(cli.calls)}`
        );
        assert.ok(
          cli.calls.some((c) => c.cmd === "mdfind"),
          `${String(sourcePid)} ${JSON.stringify(cli.calls)}`
        );
      }
    });
  });

  it("issue #1506: ignores an earlier app bundle in pidChain and uses the cmux-tui bundle's CLI", posixOnly, async () => {
    const fixture = makeCmuxBundle();
    const otherCli = path.join(fixture.tmpDir, "Other.app", CMUX_BIN_REL);
    fs.mkdirSync(path.dirname(otherCli), { recursive: true });
    fs.writeFileSync(otherCli, "#!/bin/sh\n", { mode: 0o755 });
    try {
      const cli = mockExecFile({
        psComm: (pid) => pid === 900
          ? path.join(fixture.tmpDir, "Other.app", "Contents/MacOS/codex")
          : `${fixture.bundlePath}/Contents/Resources/bin/cmux-tui`,
        cliPath: fixture.cliPath,
      });
      await withFocus(cli, async (t) => {
        const res = await t.scheduleCmuxTabFocus({
          sourcePid: 920,
          pidChain: [900, 920],
          cmuxTerminalId: TERMINAL_ID,
        });
        assert.deepStrictEqual(res, { ok: true, reason: "cmux2-tab-focused" });
        assert.ok(cli.calls.some((c) => c.cmd === fixture.cliPath), JSON.stringify(cli.calls.map((c) => c.cmd)));
        assert.ok(!cli.calls.some((c) => c.cmd === otherCli), "another app's cmux must never run");
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("issue #1506: rejects another process from the cmux app bundle", posixOnly, async () => {
    const fixture = makeCmuxBundle();
    try {
      const comm = path.join(fixture.bundlePath, "Contents/MacOS/cmux");
      const cli = mockExecFile({
        psComm: comm,
        cliPath: fixture.cliPath,
      });
      await withFocus(cli, async (t, logs) => {
        const res = await t.scheduleCmuxTabFocus({
          sourcePid: 900,
          pidChain: [900, 920],
          cmuxTerminalId: TERMINAL_ID,
        });
        assert.deepStrictEqual(res, { ok: false, reason: "cmux2-app-not-found" });
        assert.ok(logs.some((l) => l.includes("branch=cmux2 reason=cmux2-app-not-found")), JSON.stringify(logs));
        assert.ok(cli.calls.every((c) => c.cmd === "ps"), JSON.stringify(cli.calls.map((c) => c.cmd)));
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("issue #1506: rejects a cmux-tui path outside an app bundle", posixOnly, async () => {
    const fixture = makeCmuxBundle();
    try {
      const comm = path.join(fixture.tmpDir, "notanapp", "Contents/Resources/bin/cmux-tui");
      const cli = mockExecFile({
        psComm: comm,
        cliPath: fixture.cliPath,
      });
      await withFocus(cli, async (t, logs) => {
        const res = await t.scheduleCmuxTabFocus({
          sourcePid: 900,
          cmuxTerminalId: TERMINAL_ID,
        });
        assert.deepStrictEqual(res, { ok: false, reason: "cmux2-app-not-found" });
        assert.ok(logs.some((l) => l.includes("branch=cmux2 reason=cmux2-app-not-found")), JSON.stringify(logs));
        assert.ok(cli.calls.every((c) => c.cmd === "ps"), JSON.stringify(cli.calls.map((c) => c.cmd)));
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("issue #1506: reports cmux2-app-not-found when only non-cmux apps are in the process table", posixOnly, async () => {
    const fixture = makeCmuxBundle();
    const otherCli = path.join(fixture.tmpDir, "Other.app", CMUX_BIN_REL);
    fs.mkdirSync(path.dirname(otherCli), { recursive: true });
    fs.writeFileSync(otherCli, "#!/bin/sh\n", { mode: 0o755 });
    try {
      const cli = mockExecFile({
        psComm: () => path.join(fixture.tmpDir, "Other.app", "Contents/MacOS/codex"),
        cliPath: fixture.cliPath,
      });
      await withFocus(cli, async (t, logs) => {
        const res = await t.scheduleCmuxTabFocus({
          sourcePid: 900,
          pidChain: [900, 920],
          cmuxTerminalId: TERMINAL_ID,
        });
        assert.deepStrictEqual(res, { ok: false, reason: "cmux2-app-not-found" });
        assert.ok(logs.some((l) => l.includes("branch=cmux2 reason=cmux2-app-not-found")), JSON.stringify(logs));
        assert.ok(!cli.calls.some((c) => c.cmd === fixture.cliPath || c.cmd === otherCli));
        assert.ok(!cli.calls.some((c) => c.args.includes("tab")));
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("issue #1506: reports cmux2-cli-not-found when the bundle has no bin/cmux", posixOnly, async () => {
    const fixture = makeCmuxBundle({ withCli: false });
    try {
      const cli = mockExecFile({
        psComm: `${fixture.bundlePath}/Contents/Resources/bin/cmux-tui`,
        cliPath: fixture.cliPath,
      });
      await withFocus(cli, async (t, logs) => {
        const res = await t.scheduleCmuxTabFocus({ sourcePid: 900, cmuxTerminalId: TERMINAL_ID });
        assert.deepStrictEqual(res, { ok: false, reason: "cmux2-cli-not-found" });
        assert.ok(logs.some((l) => l.includes("branch=cmux2 reason=cmux2-cli-not-found")), JSON.stringify(logs));
        assert.ok(!cli.calls.some((c) => c.cmd === fixture.cliPath));
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("issue #1506: reports CLI failure details and timeouts distinctly", posixOnly, async () => {
    const fixture = makeCmuxBundle();
    try {
      const failed = Object.assign(new Error("exit 1"), { code: 1 });
      const failureCli = mockExecFile({
        psComm: `${fixture.bundlePath}/Contents/Resources/bin/cmux-tui`,
        cliPath: fixture.cliPath,
        lookup: { err: failed, stderr: '{"code":"selector.not_found","message":"terminal gone"}\nsecond line\n' },
      });
      await withFocus(failureCli, async (t, logs) => {
        const res = await t.scheduleCmuxTabFocus({ sourcePid: 900, cmuxTerminalId: TERMINAL_ID });
        assert.deepStrictEqual(res, { ok: false, reason: "cmux2-lookup-failed" });
        assert.ok(
          logs.some((l) => l.includes('branch=cmux2 reason=cmux2-lookup-failed code=1 detail={"code":"selector.not_found","message":"terminal gone"}')),
          JSON.stringify(logs)
        );
      });

      const timeout = Object.assign(new Error("killed"), { killed: true, signal: "SIGTERM" });
      const timeoutCli = mockExecFile({
        psComm: `${fixture.bundlePath}/Contents/Resources/bin/cmux-tui`,
        cliPath: fixture.cliPath,
        lookup: { err: timeout },
      });
      await withFocus(timeoutCli, async (t, logs) => {
        const res = await t.scheduleCmuxTabFocus({ sourcePid: 900, cmuxTerminalId: TERMINAL_ID });
        assert.deepStrictEqual(res, { ok: false, reason: "cmux2-cli-timeout" });
        assert.ok(logs.some((l) => l.includes("branch=cmux2 reason=cmux2-cli-timeout")), JSON.stringify(logs));
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("issue #1506: never calls the CLI on Linux or Windows", posixOnly, async () => {
    for (const platform of ["linux", "win32"]) {
      const fixture = makeCmuxBundle();
      try {
        const cli = mockExecFile({
          psComm: `${fixture.bundlePath}/Contents/Resources/bin/cmux-tui`,
          cliPath: fixture.cliPath,
        });
        await withFocus(cli, async (t, logs) => {
          const res = await t.scheduleCmuxTabFocus({
            sourcePid: 900,
            cmuxTerminalId: TERMINAL_ID,
            cmuxSocket: SOCKET,
          });
          assert.deepStrictEqual(res, { ok: false, reason: "no-terminal-id" }, platform);
          assert.ok(!cli.calls.some((c) => c.cmd === fixture.cliPath), platform);
          assert.ok(!logs.some((l) => l.includes("branch=cmux2")), platform);
        }, platform);
      } finally {
        fixture.cleanup();
      }
    }
  });

  it("issue #1506: an invalid terminal id does nothing and logs nothing", async () => {
    const cli = mockExecFile();
    await withFocus(cli, async (t, logs) => {
      assert.deepStrictEqual(
        await t.scheduleCmuxTabFocus({ sourcePid: 900, cmuxTerminalId: "term_xyz" }),
        { ok: false, reason: "no-terminal-id" }
      );
      assert.deepStrictEqual(
        await t.scheduleCmuxTabFocus({ sourcePid: 900, cmuxTerminalId: `term_${"A".repeat(32)}` }),
        { ok: false, reason: "no-terminal-id" }
      );
      assert.strictEqual(cli.calls.length, 0);
      assert.ok(!logs.some((l) => l.includes("branch=cmux2")), JSON.stringify(logs));
    });
  });

  it("issue #1506: normalizeFocusRequest keeps valid cmux fields and drops invalid ones", async () => {
    const cli = mockExecFile();
    await withFocus(cli, async (t) => {
      const fromObject = t.normalizeFocusRequest({
        sourcePid: 900,
        pidChain: [900],
        cmuxTerminalId: `  ${TERMINAL_ID}  `,
        cmuxSocket: `  ${SOCKET}  `,
      });
      assert.strictEqual(fromObject.cmuxTerminalId, TERMINAL_ID);
      assert.strictEqual(fromObject.cmuxSocket, SOCKET);

      const fromSnake = t.normalizeFocusRequest({
        sourcePid: 900,
        cmux_terminal_id: TERMINAL_ID,
        cmux_socket: SOCKET,
      });
      assert.strictEqual(fromSnake.cmuxTerminalId, TERMINAL_ID);
      assert.strictEqual(fromSnake.cmuxSocket, SOCKET);

      const fromMeta = t.normalizeFocusRequest(900, "/tmp", null, [900], {
        cmuxTerminalId: TERMINAL_ID,
        cmuxSocket: SOCKET,
      });
      assert.strictEqual(fromMeta.cmuxTerminalId, TERMINAL_ID);
      assert.strictEqual(fromMeta.cmuxSocket, SOCKET);

      for (const [cmuxTerminalId, cmuxSocket] of [
        ["term_xyz", "relative.sock"],
        [`term_${"A".repeat(32)}`, "/tmp/cmux\n.sock"],
        [`-${TERMINAL_ID}`, ""],
      ]) {
        const invalidObject = t.normalizeFocusRequest({ sourcePid: 900, cmuxTerminalId, cmuxSocket });
        assert.strictEqual(invalidObject.cmuxTerminalId, null, cmuxTerminalId);
        assert.strictEqual(invalidObject.cmuxSocket, null, cmuxSocket);
        const invalidMeta = t.normalizeFocusRequest(900, "/tmp", null, [900], { cmuxTerminalId, cmuxSocket });
        assert.strictEqual(invalidMeta.cmuxTerminalId, null, `${cmuxTerminalId} meta`);
        assert.strictEqual(invalidMeta.cmuxSocket, null, `${cmuxSocket} meta`);
      }

      assert.strictEqual(t.normalizeCmuxTerminalId(`\n${TERMINAL_ID}\n`), TERMINAL_ID);
      assert.strictEqual(t.normalizeCmuxTerminalId("term_xyz"), null);
    });
  });
});
