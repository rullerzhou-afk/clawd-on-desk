"use strict";

// This file mocks process.platform while loading src/focus; keep those mocks contained here.
const { describe, it } = require("node:test");
const assert = require("node:assert");
const { EventEmitter } = require("node:events");

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function loadFocusWithMock(options = {}) {
  const cpKey = require.resolve("child_process");
  const focusKey = require.resolve("../src/focus");
  const origCp = require.cache[cpKey];
  const origFocus = require.cache[focusKey];
  const origPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const realCp = require("child_process");
  const execFile = options.execFile || ((_cmd, _args, opts, cb) => {
    if (typeof opts === "function") cb = opts;
    if (cb) cb(null, "", "");
  });
  const spawn = options.spawn || (() => ({
    pid: 4242,
    stdin: {
      writable: true,
      write() {},
      on() {},
    },
    on() {},
    unref() {},
    kill() {},
  }));

  require.cache[cpKey] = {
    id: cpKey,
    filename: cpKey,
    loaded: true,
    exports: { ...realCp, execFile, spawn },
  };
  Object.defineProperty(process, "platform", {
    ...origPlatform,
    value: options.platform || "win32",
  });
  delete require.cache[focusKey];

  let initFocus;
  try {
    initFocus = require("../src/focus");
  } finally {
    Object.defineProperty(process, "platform", origPlatform);
  }

  if (origCp) require.cache[cpKey] = origCp;
  else delete require.cache[cpKey];

  return {
    initFocus,
    cleanup: () => {
      if (origFocus) require.cache[focusKey] = origFocus;
      else delete require.cache[focusKey];
    },
  };
}

function editorFocusHarness() {
  const writes = [];
  const stdout = new EventEmitter();
  stdout.setEncoding = () => {};
  stdout.unref = () => {};
  const loaded = loadFocusWithMock({
    spawn: () => ({
      pid: 9994,
      stdin: { writable: true, write: (chunk) => writes.push(String(chunk)), on() {} },
      stdout, on() {}, unref() {}, kill() {},
    }),
  });
  const focus = loaded.initFocus({ focusLog: () => {} });
  focus.initFocusHelper();
  writes.length = 0;
  return {
    focus,
    finishRaise(reason) {
      assert.equal(writes.length, 1, "navigation must dispatch the Windows helper");
      const token = writes[0].match(/\$focusToken = '([^']+)'/)[1];
      assert.ok(writes[0].includes(`$reason = '${reason}'`));
      // The native helper can report foreground equality; Node must still
      // reject that as proof of an active composer/terminal input.
      stdout.emit("data", `__CLAWD_FOCUS_RESULT__ ${JSON.stringify({
        token, reason, targetHwnd: "101", foregroundHwnd: "101", confirmed: true, status: "confirmed",
      })}\n`);
    },
    cleanup() { focus.cleanup(); loaded.cleanup(); },
  };
}

describe("Windows terminal focus", () => {
  for (const cwd of ["D:\\repo", null]) {
    const reason = `editor-parent-pid-window${cwd ? "" : "-no-title"}`;
    for (const requestSource of ["hud", "dashboard"]) {
      it(`${requestSource} dispatches ${reason} but does not confirm a chat`, async () => {
        const harness = editorFocusHarness();
        try {
          const pending = harness.focus.focusTerminalWindow({
            sourcePid: 1234, cwd, sessionId: "cursor-session", agentId: "cursor-agent", requestSource,
          });
          harness.finishRaise(reason);
          const result = await pending;
          assert.equal(result.reason, reason);
          assert.equal(result.targetHwnd, "101");
          assert.equal(result.foregroundHwnd, "101");
          assert.equal(result.confirmed, false);
          assert.equal(result.status, "unconfirmed");
        } finally {
          harness.cleanup();
        }
      });
    }

    it(`Direct Send copies fallback after ${reason} without invoking paste`, async () => {
      const { createTelegramDirectSend, createClipboardFallbackDeliveryAdapter } = require("../src/telegram-direct-send");
      const harness = editorFocusHarness();
      const focusEntered = deferred();
      const copied = [];
      const delivered = [];
      const entry = { id: "cursor-session", agentId: "cursor-agent", sourcePid: 1234, state: "idle", badge: "done" };
      try {
        const direct = createTelegramDirectSend({
          isEnabled: () => true,
          getSessionSnapshot: () => ({ sessions: [entry] }),
          focusSession: (sessionId, options) => {
            assert.equal(sessionId, entry.id);
            assert.equal(options.requestSource, "telegram-direct-send");
            focusEntered.resolve();
            return harness.focus.focusTerminalWindow({ ...entry, sessionId, cwd, requestSource: options.requestSource });
          },
          deliveryAdapter: () => { delivered.push("paste"); return { status: "pasted", delivered: true }; },
          fallbackAdapter: createClipboardFallbackDeliveryAdapter({ clipboard: { writeText: (text) => copied.push(text) } }),
          osPlatform: "win32",
        });
        assert.equal(direct.registerCompletionNotification({ messageId: 806, sessionId: entry.id }), true);
        const pending = direct.handleTextMessage({ text: "continue", replyToMessageId: 806 });
        await focusEntered.promise;
        harness.finishRaise(reason);
        const result = await pending;
        assert.equal(result.status, "fallback_copied");
        assert.equal(result.focusResult.confirmed, false);
        assert.equal(result.focusResult.reason, reason);
        assert.equal(direct._deliveries.get(result.deliveryId).errorClass, "focus_unconfirmed");
        assert.deepEqual(copied, ["continue"]);
        assert.deepEqual(delivered, []);
      } finally {
        harness.cleanup();
      }
    });
  }

  it("does not generate the blind first-WindowsTerminal fallback", () => {
    const { initFocus, cleanup } = loadFocusWithMock();
    try {
      const focus = initFocus({});
      const cmd = focus.__test.makeFocusCmd(1234, ["repo"]);

      assert.match(cmd, /Get-Process -Name \$wtName/);
      assert.doesNotMatch(cmd, /Select-Object -First 1/);
    } finally {
      cleanup();
    }
  });

  it("keeps direct parent-window focus for single-window processes with cwd", () => {
    const { initFocus, cleanup } = loadFocusWithMock();
    try {
      const focus = initFocus({});
      const cmd = focus.__test.makeFocusCmd(1234, ["repo"]);

      assert.match(cmd, /FindByPidTitles/);
      assert.match(cmd, /\[WinFocus\]::Focus\(\$proc\.MainWindowHandle\)/);
      assert.match(cmd, /parent-direct/);
      assert.match(cmd, /WindowsTerminal/);
      assert.match(cmd, /\$editorProcessNames = @\('Code', 'Cursor'\)/);
      assert.match(cmd, /editor-parent-title-match/);
      assert.match(cmd, /editor-parent-title-ambiguous/);
      assert.match(cmd, /editor-parent-no-title-match/);
      assert.match(cmd, /editor-parent-no-title/);
    } finally {
      cleanup();
    }
  });

  it("requires unique title matches for Windows Terminal parent and fallback windows", () => {
    const { initFocus, cleanup } = loadFocusWithMock();
    try {
      const focus = initFocus({});
      const cmd = focus.__test.makeFocusCmd(1234, ["repo"]);
      const helperScript = focus.__test.PS_FOCUS_ADDTYPE;

      assert.match(helperScript, /FindVisibleWindowsForPid/);
      assert.match(helperScript, /GetClassName/);
      assert.match(helperScript, /CASCADIA_HOSTING_WINDOW_CLASS/);
      assert.match(helperScript, /GetWindow\(hWnd, 4\)/);
      assert.match(helperScript, /terminalHostTitled\.Count > 0/);
      assert.match(helperScript, /unownedTitled\.Count > 0/);
      assert.match(helperScript, /titled\.Count > 0/);
      assert.doesNotMatch(helperScript, /skip owned helper\/pop-up windows/);
      assert.match(cmd, /Get-ClawdVisiblePidWindows/);
      assert.match(cmd, /Get-ClawdWindowsTerminalWindows/);
      assert.match(cmd, /\$chainWindowsTerminalPids/);
      assert.match(cmd, /wt-parent-title-match/);
      assert.match(cmd, /wt-parent-title-ambiguous/);
      assert.doesNotMatch(cmd, /wt-parent-title-mismatch/);
      assert.doesNotMatch(cmd, /wt-parent-direct-fallback/);
      assert.match(cmd, /wt-parent-pid-window/);
      assert.match(cmd, /wt-parent-pid-window-ambiguous/);
      assert.match(cmd, /wt-parent-no-pid-window/);
      assert.match(cmd, /\$wtMatches = @\(\)/);
      assert.match(cmd, /\$wtMatches\.Count -eq 1/);
      assert.match(cmd, /wt-title-match/);
      assert.match(cmd, /wt-title-ambiguous/);
      assert.match(cmd, /wt-title-mismatch-pid-window/);
      assert.match(cmd, /wt-title-mismatch-pid-window-ambiguous/);
      assert.match(cmd, /wt-title-mismatch-single-wt-window/);
      assert.match(cmd, /wt-title-mismatch-single-wt-window-ambiguous/);
      assert.match(cmd, /wt-title-mismatch-no-pid-window/);
    } finally {
      cleanup();
    }
  });

  it("tries direct foreground activation before a masked Alt fallback", () => {
    const { initFocus, cleanup } = loadFocusWithMock();
    try {
      const focus = initFocus({});
      const helperScript = focus.__test.PS_FOCUS_ADDTYPE;
      const focusMethod = helperScript.slice(helperScript.indexOf("public static void Focus("));

      assert.match(helperScript, /GetAsyncKeyState\(int vKey\)/);
      assert.match(helperScript, /SendInput\(uint nInputs, INPUT\[\] pInputs, int cbSize\)/);
      assert.match(focusMethod, /if \(GetForegroundWindow\(\) == hWnd\) return;/);
      const directAt = focusMethod.indexOf("SetForegroundWindow(hWnd) && WaitForForeground(hWnd)");
      const fallbackAt = focusMethod.indexOf("SendMenuMaskedAlt()");
      assert.ok(directAt > 0 && fallbackAt > directAt,
        "direct foreground activation must happen before any keyboard fallback");
      assert.match(focusMethod, /GetAsyncKeyState\(0x12\) & 0x8000/);
      assert.match(helperScript, /inputs\[0\]\.u\.ki\.wVk = 0x12;/);
      assert.match(helperScript, /inputs\[1\]\.u\.ki\.wVk = 0xE8;/);
      assert.match(helperScript, /inputs\[2\]\.u\.ki\.wVk = 0xE8;\s*\n\s*inputs\[2\]\.u\.ki\.dwFlags = 2;/);
      assert.match(helperScript, /inputs\[3\]\.u\.ki\.wVk = 0x12;\s*\n\s*inputs\[3\]\.u\.ki\.dwFlags = 2;/);
      assert.match(helperScript, /SendInput\(4, inputs, Marshal\.SizeOf\(typeof\(INPUT\)\)\)/);
      assert.doesNotMatch(helperScript, /keybd_event/);
    } finally {
      cleanup();
    }
  });

  it("compiles the Windows focus helper PowerShell type", {
    skip: process.platform !== "win32" && "requires Windows PowerShell",
  }, () => {
    const { execFileSync } = require("node:child_process");
    const focus = require("../src/focus")({});
    const helperScript = focus.__test.PS_FOCUS_ADDTYPE;
    const script = `${helperScript}\n$ptrSize = [IntPtr]::Size\n$size = [System.Runtime.InteropServices.Marshal]::SizeOf([type][WinFocus+INPUT])\nWrite-Output "$ptrSize $size"\n`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const output = execFileSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded,
    ], { encoding: "utf8", windowsHide: true, timeout: 30000 });
    const [ptrSize, size] = output.trim().split(/\s+/).map(Number);
    const expectedSize = ptrSize === 8 ? 40 : 28;
    assert.strictEqual(size, expectedSize, `unexpected INPUT struct size for ptrSize=${ptrSize}: ${output}`);
  });

  it("reports Windows helper results through stdout instead of writing logs directly", () => {
    const { initFocus, cleanup } = loadFocusWithMock();
    try {
      const focus = initFocus({});
      const cmd = focus.__test.makeFocusCmd(1234, ["repo"], null, null, "tok-1");
      const helperScript = focus.__test.PS_FOCUS_ADDTYPE;

      assert.match(cmd, /Write-ClawdFocusResult/);
      assert.match(cmd, /\$focusToken = 'tok-1'/);
      assert.match(cmd, /\$selectedTargetHwnd = \[IntPtr\]::Zero/);
      assert.match(cmd, /GetForegroundWindow\(\)/);
      assert.match(cmd, /Start-Sleep -Milliseconds 25/);
      assert.match(helperScript, /__CLAWD_FOCUS_RESULT__/);
      assert.match(helperScript, /targetHwnd/);
      assert.match(helperScript, /foregroundHwnd/);
      assert.match(helperScript, /confirmed/);
      assert.doesNotMatch(cmd, /Add-Content/);
      assert.doesNotMatch(helperScript, /Add-Content/);
      assert.doesNotMatch(cmd, /focus-debug\.log/);
      assert.doesNotMatch(helperScript, /focus-debug\.log/);
    } finally {
      cleanup();
    }
  });

  it("caches successful Windows focus HWNDs by session key only with matching titles", () => {
    const { initFocus, cleanup } = loadFocusWithMock();
    try {
      const focus = initFocus({});
      const cmd = focus.__test.makeFocusCmd(1234, ["repo"], "claude-code|session-1");
      const helperScript = focus.__test.PS_FOCUS_ADDTYPE;

      assert.match(helperScript, /IsUsableWindow/);
      assert.match(cmd, /\$focusCacheKey = \(\[Text\.Encoding\]::UTF8\.GetString/);
      assert.match(cmd, /\$global:ClawdFocusWindowCache/);
      assert.match(cmd, /\$cacheTitleNames = @\(/);
      assert.match(cmd, /Test-ClawdWindowTitleMatch/);
      assert.match(cmd, /sourcePid = \$focusCacheSourcePid/);
      assert.match(cmd, /titleNames = @\(\$cacheTitleNames\)/);
      assert.match(cmd, /Get-ClawdCachedWindow/);
      assert.match(cmd, /reason = 'cached-window'/);
      assert.match(cmd, /Remove\(\$focusCacheKey\)/);
      assert.match(cmd, /Save-ClawdFocusCache \$matches\[0\]/);
      assert.match(cmd, /Save-ClawdFocusCache \$wtMatches\[0\]/);
      assert.match(cmd, /Save-ClawdFocusCache \$wtHwndFromHook/);
      assert.doesNotMatch(cmd, /Save-ClawdFocusCache \$pidWindows\[0\]/);
      assert.doesNotMatch(cmd, /Save-ClawdFocusCache \$singleWtWindows\[0\]/);
      assert.doesNotMatch(cmd, /Save-ClawdFocusCache \$pendingConsoleHwnd/);
    } finally {
      cleanup();
    }
  });

  it("focuses a hook-captured Windows Terminal HWND before guessing by title", () => {
    const { initFocus, cleanup } = loadFocusWithMock();
    try {
      const focus = initFocus({});
      const cmd = focus.__test.makeFocusCmd(1234, ["repo"], "claude-code|session-1", "123456");
      const helperScript = focus.__test.PS_FOCUS_ADDTYPE;

      assert.match(helperScript, /IsUsableWindowsTerminalWindow/);
      assert.match(cmd, /\$wtHwndFromHook = \[IntPtr\]\(\[int64\]123456\)/);
      assert.match(cmd, /IsUsableWindowsTerminalWindow\(\$wtHwndFromHook\)/);
      assert.match(cmd, /Save-ClawdFocusCache \$wtHwndFromHook/);
      assert.match(cmd, /reason = 'wt-hwnd-from-hook'/);
      assert.ok(cmd.indexOf("reason = 'wt-hwnd-from-hook'") < cmd.indexOf("for ($i = 0; $i -lt 8; $i++)"));
    } finally {
      cleanup();
    }
  });

  it("adds agent title candidates for Windows Terminal matching", () => {
    const { initFocus, cleanup } = loadFocusWithMock();
    try {
      const focus = initFocus({});

      assert.deepStrictEqual(
        focus.__test.buildWindowsTitleCandidates({ agentId: "claude-code" }, ["repo"]),
        ["repo", "Claude Code", "Claude"]
      );
      assert.deepStrictEqual(
        focus.__test.buildWindowsTitleCandidates({ agentId: "codex" }, ["cc-connect-codex"]),
        ["cc-connect-codex", "codex"]
      );
      assert.deepStrictEqual(
        focus.__test.buildWindowsTitleCandidates({ agentId: "claude-code" }, ["Claude"]),
        ["Claude", "Claude Code"]
      );
    } finally {
      cleanup();
    }
  });

  it("only focuses attached legacy conhost windows, not ConPTY shim windows", () => {
    const { initFocus, cleanup } = loadFocusWithMock();
    try {
      const focus = initFocus({});
      const cmd = focus.__test.makeFocusCmd(1234, ["repo"]);
      const helperScript = focus.__test.PS_FOCUS_ADDTYPE;

      assert.match(helperScript, /AttachConsole/);
      assert.match(helperScript, /GetConsoleWindow/);
      assert.match(helperScript, /FindConsoleWindowForPid/);
      assert.match(helperScript, /IsLegacyConsoleWindow/);
      assert.match(cmd, /FindConsoleWindowForPid\(\[uint32\]\$probePid\)/);
      assert.match(cmd, /\$consoleProbePids \+= \[int\]\$curPid/);
      assert.match(cmd, /\$pendingConsoleHwnd = \[IntPtr\]::Zero/);
      assert.match(cmd, /\$consoleShimSkipped = \$false/);
      assert.match(cmd, /IsLegacyConsoleWindow\(\$consoleHwnd\)/);
      assert.match(cmd, /\$pendingConsoleHwnd = \$consoleHwnd/);
      assert.match(cmd, /wt-title-mismatch-single-wt-window-ambiguous/);
      assert.match(cmd, /wt-title-mismatch-pid-window-ambiguous/);
      assert.match(cmd, /wt-title-mismatch-no-pid-window/);
      assert.match(cmd, /wt-parent-title-ambiguous/);
      assert.match(cmd, /reason = 'legacy-conhost-window'/);
      assert.match(cmd, /reason = 'console-window-shim-skip'/);
      assert.doesNotMatch(cmd, /reason = 'console-window'/);
    } finally {
      cleanup();
    }
  });

  it("probes consoles only after the process-tree walk and only for recovery reasons", () => {
    const { initFocus, cleanup } = loadFocusWithMock();
    try {
      const focus = initFocus({});
      const cmd = focus.__test.makeFocusCmd(1234, ["repo"]);
      const walkAt = cmd.indexOf("for ($i = 0; $i -lt 8; $i++) {");
      const wtTitleAt = cmd.indexOf("$wtProcs = @()");
      const gateAt = cmd.indexOf("if (-not $focused -and $consoleRecoveryReasons -contains $reason) {");
      const probeAt = cmd.indexOf("[WinFocus]::FindConsoleWindowForPid([uint32]$probePid)");

      assert.ok(walkAt > 0 && wtTitleAt > walkAt && gateAt > wtTitleAt && probeAt > gateAt,
        "the console probe must follow the walk and the WT title match, inside its reason gate");
      assert.match(cmd, /if \(-not \$focused -and \$consoleRecoveryReasons -contains \$reason\) \{\r?\n    foreach \(\$probePid in \$consoleProbePids\) \{/,
        "the console probe loop must be the first statement inside the reason gate");
      const walkBody = cmd.slice(walkAt, wtTitleAt);
      assert.doesNotMatch(walkBody, /FindConsoleWindowForPid/,
        "the walk must only record PIDs, never detach the helper's console");
      assert.match(walkBody, /\$consoleProbePids \+= \[int\]\$curPid/);
    } finally {
      cleanup();
    }
  });

  it("lists the console recovery reasons once and uses that list for both console branches", () => {
    const reasons = [
      "no-parent-window",
      "no-parent-window-no-title",
      "wt-parent-title-ambiguous",
      "wt-parent-pid-window-ambiguous",
      "wt-parent-no-pid-window",
      "wt-title-ambiguous",
      "wt-title-mismatch-pid-window-ambiguous",
      "wt-title-mismatch-single-wt-window-ambiguous",
      "wt-title-mismatch-no-pid-window",
      "orca-window-missing",
      "orca-window-ambiguous",
    ];
    const { initFocus, cleanup } = loadFocusWithMock();
    try {
      const focus = initFocus({});
      const cmd = focus.__test.makeFocusCmd(1234, ["repo"]);
      const listMatch = cmd.match(/\$consoleRecoveryReasons = @\(([\s\S]*?)\)/);
      assert.ok(listMatch, "the reasons must be defined in one list");
      const listed = listMatch[1].match(/'([^']+)'/g).map((quoted) => quoted.slice(1, -1));
      assert.deepStrictEqual(listed, reasons);
      assert.equal(listed.length, 11);
      const uses = cmd.match(/\$consoleRecoveryReasons -contains \$reason/g) || [];
      // One gate for the probe itself, then one for each console branch.
      assert.equal(uses.length, 3);
    } finally {
      cleanup();
    }
  });

  it("keeps the generated focus script free of blank lines", () => {
    const { initFocus, cleanup } = loadFocusWithMock();
    try {
      const focus = initFocus({});
      const scripts = {
        titled: focus.__test.makeFocusCmd(1234, ["repo"]),
        untitled: focus.__test.makeFocusCmd(1234, []),
        orca: focus.__test.makeFocusCmd(1234, ["repo"], null, null, "tok", ["repo"], true),
      };
      for (const [name, script] of Object.entries(scripts)) {
        for (const line of script.trim().split(/\r?\n/)) {
          assert.notEqual(line.trim(), "", `${name} script must not contain a blank line`);
        }
      }
    } finally {
      cleanup();
    }
  });

  it("caps CIM parent-process lookup time in the Windows focus helper", () => {
    const { initFocus, cleanup } = loadFocusWithMock();
    try {
      const focus = initFocus({});
      const cmd = focus.__test.makeFocusCmd(1234, ["repo"]);

      assert.match(cmd, /Get-CimInstance Win32_Process -Filter "ProcessId=\$curPid" -OperationTimeoutSec 2/);
    } finally {
      cleanup();
    }
  });

  it("logs Windows helper stdout through Node focus logging", () => {
    const logs = [];
    const { initFocus, cleanup } = loadFocusWithMock();
    try {
      const focus = initFocus({ focusLog: (msg) => logs.push(msg) });
      focus.__test.handleFocusHelperCompleteOutput("noise\n__CLAWD_FOCUS_RESULT__ parent-direct\n");

      assert.match(logs.join("\n"), /focus result branch=windows-helper reason=parent-direct/);
    } finally {
      cleanup();
    }
  });

  it("confirms foreground only for positive reasons with matching HWNDs", () => {
    const { initFocus, cleanup } = loadFocusWithMock();
    try {
      const focus = initFocus({});
      const { confirmForeground } = focus.__test;

      assert.equal(confirmForeground(
        { reason: "parent-direct", targetHwnd: "1001", foregroundHwnd: "1001" },
        { hwnd: "1001" }
      ), true);
      assert.equal(confirmForeground(
        { reason: "editor-parent-title-match", targetHwnd: "1002", foregroundHwnd: "1002" },
        { hwnd: "1002" }
      ), true);
      assert.equal(confirmForeground(
        { reason: "parent-direct", targetHwnd: "1001", foregroundHwnd: "2002" },
        { hwnd: "1001" }
      ), false);
      assert.equal(confirmForeground(
        { reason: "wt-title-ambiguous", targetHwnd: "1001", foregroundHwnd: "1001" },
        { hwnd: "1001" }
      ), false);
      assert.equal(confirmForeground(
        { reason: "wt-hwnd-from-hook", targetHwnd: "3003", foregroundHwnd: "3003" },
        { type: "windows-terminal", hwnd: "3003" }
      ), false);
      assert.equal(confirmForeground(
        { reason: "wt-parent-pid-window", targetHwnd: "4004", foregroundHwnd: "4004" },
        { type: "pid-window", hwnd: "4004" }
      ), false);
      assert.equal(confirmForeground(
        { reason: "wt-title-match", targetHwnd: "5005", foregroundHwnd: "5005" },
        { type: "windows-terminal", hwnd: "5005" }
      ), true);
      assert.equal(confirmForeground(
        { reason: "wt-parent-title-match", targetHwnd: "6006", foregroundHwnd: "6006" },
        { type: "windows-terminal", hwnd: "6006" }
      ), true);
      assert.equal(confirmForeground(
        { reason: "parent-direct", targetHwnd: "7007", foregroundHwnd: null },
        { hwnd: "7007" }
      ), false);
      assert.equal(confirmForeground(
        { reason: "parent-direct", targetHwnd: null, foregroundHwnd: "8008" },
        { hwnd: null }
      ), false);
    } finally {
      cleanup();
    }
  });

  it("enables the Orca gate in the generated script when the request carries a pane key", () => {
    const writes = [];
    const stdout = new EventEmitter();
    stdout.setEncoding = () => {};
    stdout.unref = () => {};
    const { initFocus, cleanup } = loadFocusWithMock({
      spawn: () => ({
        pid: 9998,
        stdin: {
          writable: true,
          write: (chunk) => writes.push(String(chunk)),
          on() {},
        },
        stdout,
        on() {},
        unref() {},
        kill() {},
      }),
    });

    try {
      const focus = initFocus({ focusLog: () => {} });
      focus.initFocusHelper();
      writes.length = 0;

      focus.focusTerminalWindow({
        sourcePid: 1111,
        cwd: "D:\\repo-a",
        sessionId: "session-orca",
        agentId: "claude-code",
        orcaPaneKey: "8ce1fff7-tab:9813824b-leaf",
      });
      // orcaHosted is makeFocusCmd's 7th positional argument, and both array
      // arguments are in scope at the call site — drop one and the gate silently
      // becomes $false, re-opening the window cache and the incidental wt_hwnd
      // that this branch exists to outrank, with the wrong window reported as a
      // confirmed focus.
      assert.match(writes.join(""), /\$orcaHosted = \$true/);

      writes.length = 0;
      focus.focusTerminalWindow({
        sourcePid: 2222,
        cwd: "D:\\repo-b",
        sessionId: "session-plain",
        agentId: "claude-code",
      });
      assert.match(writes.join(""), /\$orcaHosted = \$false/);
    } finally {
      cleanup();
    }
  });

  it("raises and switches an Orca-managed SSH pane without a local source PID", async () => {
    const calls = [];
    const writes = [];
    const stdout = new EventEmitter();
    stdout.setEncoding = () => {};
    stdout.unref = () => {};
    const { initFocus, cleanup } = loadFocusWithMock({
      execFile: (cmd, args, opts, cb) => {
        if (typeof opts === "function") cb = opts;
        calls.push({ cmd, args: [...(args || [])] });
        const joined = (args || []).join(" ");
        if (joined.startsWith("terminal list")) {
          return cb(null, JSON.stringify({
            ok: true,
            result: { terminals: [{ handle: "term_remote", tabId: "tab-remote", leafId: "leaf-remote" }] },
          }), "");
        }
        if (joined.startsWith("terminal switch")) return cb(null, JSON.stringify({ ok: true }), "");
        return cb(null, "", "");
      },
      spawn: () => ({
        pid: 9996,
        stdin: { writable: true, write: (chunk) => writes.push(String(chunk)), on() {} },
        stdout,
        on() {},
        unref() {},
        kill() {},
      }),
    });

    try {
      const focus = initFocus({ focusLog: () => {} });
      focus.initFocusHelper();
      writes.length = 0;
      focus.focusTerminalWindow({
        cwd: "/remote/worktree",
        sessionId: "remote:session-orca-win",
        agentId: "codex",
        orcaPaneKey: "tab-remote:leaf-remote",
      });
      await new Promise((resolve) => setTimeout(resolve, focus.__test.ORCA_PANE_FOCUS_DELAY_MS + 250));

      assert.match(writes.join(""), /\$orcaHosted = \$true/);
      assert.match(writes.join(""), /\$focusCacheSourcePid = \[int64\]0/);
      assert.equal(calls.filter((c) => c.args.join(" ").startsWith("terminal switch")).length, 1);
    } finally {
      cleanup();
    }
  });

  it("reaches the Orca pane switch from the Windows focus dispatch", async () => {
    const calls = [];
    const stdout = new EventEmitter();
    stdout.setEncoding = () => {};
    stdout.unref = () => {};
    const { initFocus, cleanup } = loadFocusWithMock({
      execFile: (cmd, args, opts, cb) => {
        if (typeof opts === "function") cb = opts;
        calls.push({ cmd, args: [...(args || [])] });
        const joined = (args || []).join(" ");
        if (joined.startsWith("terminal list")) {
          return cb(null, JSON.stringify({
            ok: true,
            result: { terminals: [{ handle: "term_live", tabId: "8ce1fff7-tab", leafId: "9813824b-leaf" }] },
          }), "");
        }
        if (joined.startsWith("terminal switch")) return cb(null, JSON.stringify({ ok: true }), "");
        return cb(null, "", "");
      },
      spawn: () => ({
        pid: 9997,
        stdin: { writable: true, write() {}, on() {} },
        stdout,
        on() {},
        unref() {},
        kill() {},
      }),
    });

    try {
      const focus = initFocus({ focusLog: () => {} });
      focus.initFocusHelper();
      focus.focusTerminalWindow({
        sourcePid: 3333,
        cwd: "D:\\Repos\\Apps\\clawd-on-desk",
        sessionId: "session-orca-switch",
        agentId: "claude-code",
        orcaPaneKey: "8ce1fff7-tab:9813824b-leaf",
      });
      // The switch sits behind a timer, so this has to wait it out. Asserting only
      // the generated script text leaves the Windows dispatch line free to be
      // deleted with the whole suite still green: the window would rise and the tab
      // would never change.
      await new Promise((r) => setTimeout(r, focus.__test.ORCA_PANE_FOCUS_DELAY_MS + 250));

      const switches = calls.filter((c) => c.args.join(" ").startsWith("terminal switch"));
      assert.equal(switches.length, 1);
      assert.deepEqual(switches[0].args, ["terminal", "switch", "--terminal", "term_live", "--json"]);
      // Windows raises inside the generated script, so Node must spawn no raise.
      assert.deepEqual(
        calls.filter((c) => ["/usr/bin/open", "wmctrl", "xdotool"].includes(c.cmd)),
        []
      );
    } finally {
      cleanup();
    }
  });

  it("holds the focus result until the Orca pane switch has answered", async () => {
    // Telegram Direct Send acts on this promise. Resolving it on the raise alone
    // let it press Ctrl+V while the switch was still in flight, so the reply landed
    // in whichever pane was previously active and was still reported as delivered.
    const stdout = new EventEmitter();
    stdout.setEncoding = () => {};
    stdout.unref = () => {};
    let releaseSwitch = null;
    const writes = [];
    const { initFocus, cleanup } = loadFocusWithMock({
      execFile: (cmd, args, opts, cb) => {
        if (typeof opts === "function") cb = opts;
        const joined = (args || []).join(" ");
        if (joined.startsWith("terminal list")) {
          return cb(null, JSON.stringify({
            ok: true,
            result: { terminals: [{ handle: "term_live", tabId: "8ce1fff7-tab", leafId: "9813824b-leaf" }] },
          }), "");
        }
        // Held open so the raise can be confirmed first — the exact ordering the
        // race depends on.
        if (joined.startsWith("terminal switch")) {
          releaseSwitch = () => cb(null, JSON.stringify({ ok: true }), "");
          return;
        }
        return cb(null, "", "");
      },
      spawn: () => ({
        pid: 9996,
        stdin: { writable: true, write: (chunk) => writes.push(String(chunk)), on() {} },
        stdout,
        on() {},
        unref() {},
        kill() {},
      }),
    });

    try {
      const focus = initFocus({ focusLog: () => {} });
      focus.initFocusHelper();
      writes.length = 0;

      const pending = focus.focusTerminalWindow({
        sourcePid: 3333,
        cwd: "D:\\Repos\\Apps\\clawd-on-desk",
        sessionId: "session-orca-gate",
        agentId: "claude-code",
        orcaPaneKey: "8ce1fff7-tab:9813824b-leaf",
        requestSource: "telegram-direct-send",
      });
      const token = writes[0].match(/\$focusToken = '([^']+)'/)[1];
      stdout.emit("data", `__CLAWD_FOCUS_RESULT__ {"token":"${token}","reason":"orca-window","targetHwnd":"787468","foregroundHwnd":"787468","confirmed":true,"status":"confirmed"}\n`);

      let settledEarly = false;
      pending.then(() => { settledEarly = true; });
      await new Promise((r) => setTimeout(r, focus.__test.ORCA_PANE_FOCUS_DELAY_MS + 150));
      assert.equal(settledEarly, false, "the raise alone must not settle the focus result");

      assert.ok(releaseSwitch, "the pane switch should have been dispatched");
      releaseSwitch();
      const result = await pending;
      assert.equal(result.confirmed, true);
      assert.deepEqual(result.orcaPane, { ok: true, match: "exact", reason: "orca-pane-switched" });
    } finally {
      cleanup();
    }
  });

  it("does not make non-Orca sessions wait on a pane switch", async () => {
    const stdout = new EventEmitter();
    stdout.setEncoding = () => {};
    stdout.unref = () => {};
    const writes = [];
    const { initFocus, cleanup } = loadFocusWithMock({
      spawn: () => ({
        pid: 9995,
        stdin: { writable: true, write: (chunk) => writes.push(String(chunk)), on() {} },
        stdout,
        on() {},
        unref() {},
        kill() {},
      }),
    });

    try {
      const focus = initFocus({ focusLog: () => {} });
      focus.initFocusHelper();
      writes.length = 0;

      const pending = focus.focusTerminalWindow({
        sourcePid: 4444,
        cwd: "D:\\Repos\\Apps\\clawd-on-desk",
        sessionId: "session-plain",
        agentId: "claude-code",
        requestSource: "telegram-direct-send",
      });
      const token = writes[0].match(/\$focusToken = '([^']+)'/)[1];
      stdout.emit("data", `__CLAWD_FOCUS_RESULT__ {"token":"${token}","reason":"parent-direct","targetHwnd":"111","foregroundHwnd":"111","confirmed":true,"status":"confirmed"}\n`);

      const result = await pending;
      assert.equal(result.confirmed, true);
      assert.equal(result.orcaPane, undefined);
    } finally {
      cleanup();
    }
  });

  it("correlates concurrent Windows helper results by token", async () => {
    const writes = [];
    const logs = [];
    const stdout = new EventEmitter();
    stdout.setEncoding = () => {};
    stdout.unref = () => {};
    const { initFocus, cleanup } = loadFocusWithMock({
      spawn: () => ({
        pid: 9999,
        stdin: {
          writable: true,
          write: (chunk) => writes.push(String(chunk)),
          on() {},
        },
        stdout,
        on() {},
        unref() {},
        kill() {},
      }),
    });

    try {
      const focus = initFocus({ focusLog: (msg) => logs.push(msg) });
      focus.initFocusHelper();
      writes.length = 0;

      const first = focus.focusTerminalWindow({
        sourcePid: 1111,
        cwd: "D:\\repo-a",
        sessionId: "session-a",
        agentId: "claude-code",
        requestSource: "telegram-direct-send",
      });
      const second = focus.focusTerminalWindow({
        sourcePid: 2222,
        cwd: "D:\\repo-b",
        sessionId: "session-b",
        agentId: "claude-code",
        requestSource: "telegram-direct-send",
      });

      assert.equal(writes.length, 2);
      const tokenA = writes[0].match(/\$focusToken = '([^']+)'/)[1];
      const tokenB = writes[1].match(/\$focusToken = '([^']+)'/)[1];
      assert.notEqual(tokenA, tokenB);

      stdout.emit("data", `__CLAWD_FOCUS_RESULT__ {"token":"${tokenB}","reason":"parent-direct","targetHwnd":"222","foregroundHwnd":"222","confirmed":true,"status":"confirmed"}\n`);
      const secondResult = await second;
      assert.equal(secondResult.token, tokenB);
      assert.equal(secondResult.confirmed, true);
      assert.equal(secondResult.targetHwnd, "222");

      stdout.emit("data", `__CLAWD_FOCUS_RESULT__ {"token":"${tokenA}","reason":"wt-title-ambiguous","targetHwnd":"111","foregroundHwnd":"111","confirmed":true,"status":"confirmed"}\n`);
      const firstResult = await first;
      assert.equal(firstResult.token, tokenA);
      assert.equal(firstResult.confirmed, false);
      assert.equal(firstResult.reason, "wt-title-ambiguous");
      assert.match(logs.join("\n"), new RegExp(`token=${tokenB}`));
      assert.match(logs.join("\n"), new RegExp(`token=${tokenA}`));
    } finally {
      cleanup();
    }
  });

  it("accepts options-object requests and redacts full cwd in focus logs", () => {
    const execCalls = [];
    const writes = [];
    const logs = [];
    const { initFocus, cleanup } = loadFocusWithMock({
      execFile: (cmd, args, opts, cb) => {
        if (typeof opts === "function") cb = opts;
        execCalls.push({ cmd, args: [...args] });
        if (cb) cb(null, "__CLAWD_FOCUS_RESULT__ parent-direct\n", "");
      },
      spawn: () => ({
        pid: 9999,
        stdin: {
          writable: true,
          write: (chunk) => writes.push(String(chunk)),
          on() {},
        },
        on() {},
        unref() {},
        kill() {},
      }),
    });

    try {
      const focus = initFocus({ focusLog: (msg) => logs.push(msg) });
      focus.focusTerminalWindow({
        sourcePid: 1234,
        cwd: "C:\\Users\\SecretUser\\project-a",
        editor: null,
        pidChain: [1234, 5678],
        wtHwnd: "98765",
        sessionId: "session-1",
        agentId: "claude-code",
        requestSource: "hud",
      });

      assert.strictEqual(execCalls[0].cmd, "powershell.exe");
      assert.ok(writes.length > 0, "fallback should reinitialize the persistent helper");
      const joined = logs.join("\n");
      assert.match(joined, /focus request/);
      assert.match(joined, /source=hud/);
      assert.match(joined, /sid=session-1/);
      assert.match(joined, /agent=claude-code/);
      assert.match(joined, /sourcePid=1234/);
      assert.match(joined, /cwdTail=\.\.\.\\project-a/);
      assert.match(joined, /cwdHash=[0-9a-f]{8}/);
      assert.match(joined, /chain=\[1234>5678\]/);
      assert.match(joined, /wtHwnd=1/);
      assert.match(joined, /focus result branch=windows-dispatched/);
      assert.match(joined, /focus result branch=windows-helper reason=parent-direct/);
      assert.ok(!joined.includes("C:\\Users\\SecretUser"), "full cwd must not be logged");
      assert.ok(!joined.includes("SecretUser"), "username must not be logged through cwd tail");
    } finally {
      cleanup();
    }
  });

  it("drops rapid duplicate Windows focus requests for the same session", () => {
    const writes = [];
    const logs = [];
    const { initFocus, cleanup } = loadFocusWithMock({
      spawn: () => ({
        pid: 9999,
        stdin: {
          writable: true,
          write: (chunk) => writes.push(String(chunk)),
          on() {},
        },
        stdout: {
          setEncoding() {},
          on() {},
          unref() {},
        },
        on() {},
        unref() {},
        kill() {},
      }),
    });

    try {
      const focus = initFocus({ focusLog: (msg) => logs.push(msg) });
      focus.initFocusHelper();
      writes.length = 0;
      focus.focusTerminalWindow({
        sourcePid: 1234,
        cwd: "D:\\repo",
        sessionId: "session-1",
        agentId: "claude-code",
        requestSource: "hud",
      });
      focus.focusTerminalWindow({
        sourcePid: 1234,
        cwd: "D:\\repo",
        sessionId: "session-1",
        agentId: "claude-code",
        requestSource: "hud",
      });

      assert.strictEqual(writes.length, 1);
      assert.match(logs.join("\n"), /focus result branch=windows reason=dropped-duplicate/);
    } finally {
      cleanup();
    }
  });

  it("keeps old positional focus requests compatible", () => {
    const execCalls = [];
    const { initFocus, cleanup } = loadFocusWithMock({
      execFile: (cmd, args, opts, cb) => {
        if (typeof opts === "function") cb = opts;
        execCalls.push({ cmd, args: [...args] });
        if (cb) cb(null, "", "");
      },
    });

    try {
      const focus = initFocus({});
      focus.focusTerminalWindow(2345, "D:\\work\\repo-b", null, [2345]);

      assert.strictEqual(execCalls.length, 1);
      assert.strictEqual(execCalls[0].cmd, "powershell.exe");
      assert.ok(execCalls[0].args.some((arg) => typeof arg === "string" && arg.includes("$curPid = 2345")));
    } finally {
      cleanup();
    }
  });

  it("logs non-Windows focus dispatch results without implying success", () => {
    const macLogs = [];
    const mac = loadFocusWithMock({ platform: "darwin" });
    try {
      const focus = mac.initFocus({ focusLog: (msg) => macLogs.push(msg) });
      focus.focusTerminalWindow({ sourcePid: 3456, requestSource: "hud" });

      assert.match(macLogs.join("\n"), /focus result branch=mac reason=submitted/);
    } finally {
      mac.cleanup();
    }

    const linuxLogs = [];
    const linux = loadFocusWithMock({ platform: "linux" });
    try {
      const focus = linux.initFocus({ focusLog: (msg) => linuxLogs.push(msg) });
      focus.focusTerminalWindow({ sourcePid: 4567, requestSource: "hud" });

      assert.match(linuxLogs.join("\n"), /focus result branch=linux-command-submitted/);
    } finally {
      linux.cleanup();
    }
  });
});

function helperLifecycleHarness(options = {}) {
  const helpers = [];
  const events = [];
  const allowCalls = [];
  const execCalls = [];
  let spawnAttempts = 0;

  const spawn = () => {
    spawnAttempts += 1;
    if (options.failSpawnOnCall === spawnAttempts) throw new Error("spawn failed");
    const index = helpers.length;
    const helper = new EventEmitter();
    helper.index = index;
    helper.pid = 9000 + index;
    helper.writes = [];
    helper.stdin = {
      writable: true,
      write(chunk) {
        events.push({ type: "write", helper: index, chunk: String(chunk) });
        helper.writes.push(String(chunk));
      },
      on() {},
    };
    helper.stdout = new EventEmitter();
    helper.stdout.setEncoding = () => {};
    helper.stdout.unref = () => {};
    helper.unref = () => {};
    helper.kill = () => {};
    helper.emitResult = (token, reason = "parent-direct", extra = {}) => {
      helper.stdout.emit("data", `__CLAWD_FOCUS_RESULT__ ${JSON.stringify({
        token,
        reason,
        targetHwnd: "101",
        foregroundHwnd: "101",
        confirmed: true,
        status: "confirmed",
        ...extra,
      })}\n`);
    };
    helpers.push(helper);
    return helper;
  };

  const loaded = loadFocusWithMock({
    spawn,
    execFile: (cmd, args, opts, cb) => {
      if (typeof opts === "function") cb = opts;
      execCalls.push({ cmd, args: [...(args || [])] });
      if (options.onExecFile) options.onExecFile(cmd, args, cb);
    },
  });
  const logs = [];
  const focus = loaded.initFocus({
    focusLog: (msg) => logs.push(msg),
    _allowSetForeground: (pid) => {
      allowCalls.push(pid);
      events.push({ type: "allow", pid });
    },
  });
  focus.initFocusHelper();

  let requestCount = 0;
  const commandWrites = (helper) => helper.writes.filter((write) => write.includes("$focusToken ="));
  const tokenOf = (write) => write.match(/\$focusToken = '([^']+)'/)[1];

  return {
    focus,
    helpers,
    events,
    allowCalls,
    execCalls,
    logs,
    request(overrides = {}) {
      requestCount += 1;
      return focus.focusTerminalWindow({
        sourcePid: 1000 + requestCount,
        cwd: `D:\\repo-${requestCount}`,
        sessionId: `session-${requestCount}`,
        agentId: "claude-code",
        requestSource: "hud",
        ...overrides,
      });
    },
    commandWrites,
    tokenOf,
    cleanup() {
      focus.cleanup();
      loaded.cleanup();
    },
  };
}

describe("Windows focus helper lifecycle", () => {
  it("spawns a replacement after a helper that produced a result exits", async () => {
    const harness = helperLifecycleHarness();
    try {
      const pending = harness.request();
      const h1 = harness.helpers[0];
      const token = harness.tokenOf(harness.commandWrites(h1)[0]);
      h1.emitResult(token);
      assert.equal((await pending).reason, "parent-direct");

      h1.emit("exit", 0);
      h1.emit("close", 0);

      assert.equal(harness.helpers.length, 2);
      assert.equal(harness.helpers[1].writes.length, 2, "replacement receives both initialization writes");
    } finally {
      harness.cleanup();
    }
  });

  it("redispatches an unanswered request to the replacement helper", async () => {
    const harness = helperLifecycleHarness();
    try {
      const first = harness.request();
      const second = harness.request();
      const h1 = harness.helpers[0];
      const writes = harness.commandWrites(h1);
      const tokenA = harness.tokenOf(writes[0]);
      const tokenB = harness.tokenOf(writes[1]);

      h1.emitResult(tokenA);
      await first;
      h1.emit("exit", 0);
      h1.emit("close", 0);

      const h2 = harness.helpers[1];
      const redispatch = harness.commandWrites(h2);
      assert.equal(redispatch.length, 1);
      assert.equal(harness.tokenOf(redispatch[0]), tokenB);
      assert.equal(redispatch[0], writes[1], "the same command text is resent");

      h2.emitResult(tokenB);
      const result = await second;
      assert.equal(result.token, tokenB);
      assert.equal(result.reason, "parent-direct");
    } finally {
      harness.cleanup();
    }
  });

  it("completes a result that arrives after exit and before close, then redispatches the rest", async () => {
    const harness = helperLifecycleHarness();
    try {
      const first = harness.request();
      const second = harness.request();
      const h1 = harness.helpers[0];
      const writes = harness.commandWrites(h1);
      const tokenA = harness.tokenOf(writes[0]);
      const tokenB = harness.tokenOf(writes[1]);

      const line = `__CLAWD_FOCUS_RESULT__ ${JSON.stringify({
        token: tokenA, reason: "parent-direct", targetHwnd: "101", foregroundHwnd: "101",
      })}\n`;
      const split = Math.floor(line.length / 2);
      h1.stdout.emit("data", line.slice(0, split));
      h1.emit("exit", 0);
      h1.stdout.emit("data", line.slice(split));

      assert.equal((await first).reason, "parent-direct");

      h1.emit("close", 0);
      const h2 = harness.helpers[1];
      const redispatch = harness.commandWrites(h2);
      assert.equal(redispatch.length, 1);
      assert.equal(harness.tokenOf(redispatch[0]), tokenB);

      h2.emitResult(tokenB);
      assert.equal((await second).reason, "parent-direct");
    } finally {
      harness.cleanup();
    }
  });

  it("redispatches a request only once", async () => {
    const harness = helperLifecycleHarness();
    try {
      const first = harness.request();
      const second = harness.request();
      const h1 = harness.helpers[0];
      const tokenA = harness.tokenOf(harness.commandWrites(h1)[0]);
      const tokenB = harness.tokenOf(harness.commandWrites(h1)[1]);

      h1.emitResult(tokenA);
      await first;
      h1.emit("exit", 0);
      h1.emit("close", 0);

      const h2 = harness.helpers[1];
      assert.equal(harness.commandWrites(h2).length, 1);
      h2.emit("exit", 0);
      h2.emit("close", 0);

      const result = await second;
      assert.equal(result.token, tokenB);
      assert.equal(result.reason, "focus-helper-exited");
      assert.equal(harness.helpers.length, 2, "a helper that never answered must not be replaced");
      assert.equal(harness.commandWrites(h2).length, 1, "no third write");
    } finally {
      harness.cleanup();
    }
  });

  it("fails a pending request immediately when the helper exits without a result", async () => {
    const harness = helperLifecycleHarness();
    try {
      const pending = harness.request();
      const h1 = harness.helpers[0];
      h1.emit("exit", 0);
      h1.emit("close", 0);

      const result = await pending;
      assert.equal(result.reason, "focus-helper-exited");
      assert.equal(harness.helpers.length, 1, "a helper that never answered must not be replaced");
    } finally {
      harness.cleanup();
    }
  });

  it("does not refill or redispatch after an explicit stop", async () => {
    const harness = helperLifecycleHarness();
    try {
      const first = harness.request();
      const h1 = harness.helpers[0];
      h1.emitResult(harness.tokenOf(harness.commandWrites(h1)[0]));
      await first;

      const second = harness.request();
      const writesBeforeStop = harness.commandWrites(h1).length;
      harness.focus.cleanup();

      const result = await second;
      assert.equal(result.reason, "focus-helper-stopped");

      h1.emit("exit", 0);
      h1.emit("close", 0);
      assert.equal(harness.helpers.length, 1, "no replacement after an explicit stop");
      assert.equal(harness.commandWrites(h1).length, writesBeforeStop, "no late write after an explicit stop");
    } finally {
      harness.cleanup();
    }
  });

  it("ignores a late exit from a helper that was replaced by the one-shot fallback", async () => {
    const harness = helperLifecycleHarness();
    try {
      harness.helpers[0].stdin.writable = false;
      const second = harness.request();
      assert.equal(harness.helpers.length, 2);
      assert.equal(harness.execCalls.length, 1);

      harness.helpers[0].emit("exit", 0);
      const third = harness.request();

      assert.equal(harness.execCalls.length, 1, "the replacement must keep handling requests");
      const h2Writes = harness.commandWrites(harness.helpers[1]);
      assert.equal(h2Writes.length, 1);
      assert.match(h2Writes[0], /\$focusToken = '[0-9a-f]+'/);
      void second;
      void third;
    } finally {
      harness.cleanup();
    }
  });

  it("keeps each helper's stdout buffer separate", async () => {
    const harness = helperLifecycleHarness();
    try {
      const first = harness.request();
      const h1 = harness.helpers[0];
      const tokenA = harness.tokenOf(harness.commandWrites(h1)[0]);
      const lineA = `__CLAWD_FOCUS_RESULT__ ${JSON.stringify({
        token: tokenA, reason: "parent-direct", targetHwnd: "101", foregroundHwnd: "101",
      })}\n`;
      const splitA = Math.floor(lineA.length / 2);
      h1.stdout.emit("data", lineA.slice(0, splitA));
      h1.emit("exit", 0);

      const second = harness.request();
      assert.equal(harness.helpers.length, 2, "a request without a current helper starts one through the one-shot path");
      const h2 = harness.helpers[1];

      const third = harness.request();
      const tokenC = harness.tokenOf(harness.commandWrites(h2)[0]);
      const lineC = `__CLAWD_FOCUS_RESULT__ ${JSON.stringify({
        token: tokenC, reason: "parent-direct", targetHwnd: "101", foregroundHwnd: "101",
      })}\n`;
      const splitC = Math.floor(lineC.length / 2);
      h2.stdout.emit("data", lineC.slice(0, splitC));
      h1.stdout.emit("data", lineA.slice(splitA));
      h2.stdout.emit("data", lineC.slice(splitC));

      assert.equal((await first).reason, "parent-direct");
      assert.equal((await third).reason, "parent-direct");

      // close means stdout is drained; the old helper's late close arrives last.
      h1.emit("close", 0);
      assert.equal(harness.helpers.length, 2, "the late close from the old helper must not start another helper");
      void second;
    } finally {
      harness.cleanup();
    }
  });

  it("redispatches only the newest unanswered request", async () => {
    const harness = helperLifecycleHarness();
    try {
      const first = harness.request();
      const second = harness.request();
      const third = harness.request();
      const h1 = harness.helpers[0];
      const writes = harness.commandWrites(h1);
      const tokenA = harness.tokenOf(writes[0]);
      const tokenB = harness.tokenOf(writes[1]);
      const tokenC = harness.tokenOf(writes[2]);

      h1.emitResult(tokenA);
      await first;
      h1.emit("exit", 0);
      h1.emit("close", 0);

      const h2 = harness.helpers[1];
      const redispatch = harness.commandWrites(h2);
      assert.equal(redispatch.length, 1);
      assert.equal(harness.tokenOf(redispatch[0]), tokenC);

      assert.equal((await second).reason, "focus-helper-exited");
      assert.equal((await second).token, tokenB);
      h2.emitResult(tokenC);
      assert.equal((await third).reason, "parent-direct");
    } finally {
      harness.cleanup();
    }
  });

  it("does not redispatch an older request when a newer one went out elsewhere", async () => {
    const harness = helperLifecycleHarness();
    try {
      const first = harness.request();
      const second = harness.request();
      const h1 = harness.helpers[0];
      const tokenA = harness.tokenOf(harness.commandWrites(h1)[0]);
      h1.emitResult(tokenA);
      await first;
      h1.emit("exit", 0);

      const third = harness.request();
      assert.equal(harness.helpers.length, 2, "the newer request starts a helper through the one-shot path");
      assert.equal(harness.execCalls.length, 1);

      h1.emit("close", 0);
      const result = await second;
      assert.equal(result.reason, "focus-helper-exited");
      assert.equal(harness.commandWrites(harness.helpers[1]).length, 0);
      void third;
    } finally {
      harness.cleanup();
    }
  });

  it("does not redispatch a request older than the retry window", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const harness = helperLifecycleHarness();
    try {
      const first = harness.request();
      const h1 = harness.helpers[0];
      h1.emitResult(harness.tokenOf(harness.commandWrites(h1)[0]));
      await first;

      const second = harness.request();
      t.mock.timers.tick(1600);
      h1.emit("exit", 0);
      h1.emit("close", 0);

      const h2 = harness.helpers[1];
      assert.equal(harness.commandWrites(h2).length, 0, "stale requests are not resent");
      assert.equal((await second).reason, "focus-helper-exited");
    } finally {
      harness.cleanup();
    }
  });

  it("does not redispatch a request that already timed out", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const harness = helperLifecycleHarness();
    try {
      const first = harness.request();
      const h1 = harness.helpers[0];
      h1.emitResult(harness.tokenOf(harness.commandWrites(h1)[0]));
      await first;

      const second = harness.request();
      let completions = 0;
      second.then(() => { completions += 1; });
      t.mock.timers.tick(3000);
      assert.equal((await second).reason, "focus-result-timeout");

      h1.emit("exit", 0);
      h1.emit("close", 0);
      const h2 = harness.helpers[1];
      assert.equal(harness.commandWrites(h2).length, 0);
      assert.equal(completions, 1);
    } finally {
      harness.cleanup();
    }
  });

  it("keeps the original deadline when a request is redispatched", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const harness = helperLifecycleHarness();
    try {
      const startedAt = Date.now();
      const pending = harness.request();
      const h1 = harness.helpers[0];
      const tokenB = harness.tokenOf(harness.commandWrites(h1)[0]);
      // An unrelated result proves the helper ran a command, so its close may
      // start a replacement.
      h1.emitResult("warmup-token");

      t.mock.timers.tick(1000);
      h1.emit("exit", 0);
      h1.emit("close", 0);

      const h2 = harness.helpers[1];
      assert.equal(harness.tokenOf(harness.commandWrites(h2)[0]), tokenB);

      let settledAt = null;
      pending.then(() => { settledAt = Date.now(); });

      t.mock.timers.tick(1999);
      await Promise.resolve();
      assert.equal(settledAt, null, "the request must not settle before the original 3s deadline");

      t.mock.timers.tick(1);
      await Promise.resolve();
      assert.equal(settledAt, startedAt + 3000, "the redispatch keeps the deadline from the original dispatch");
      assert.equal((await pending).reason, "focus-result-timeout");
    } finally {
      harness.cleanup();
    }
  });

  it("redispatches without repeating tab switches and re-arming the replacement's foreground grant", async (t) => {
    const http = require("node:http");
    const originalRequest = http.request;
    const tabRequests = [];
    http.request = (options) => {
      tabRequests.push(options);
      return { on() { return this; }, end() {}, destroy() {} };
    };
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const harness = helperLifecycleHarness();
    try {
      const first = harness.request();
      const h1 = harness.helpers[0];
      h1.emitResult(harness.tokenOf(harness.commandWrites(h1)[0]));
      await first;

      harness.allowCalls.length = 0;
      harness.events.length = 0;
      const second = harness.request({ editor: "code", pidChain: [1234, 5678] });
      const tokenB = harness.tokenOf(harness.commandWrites(h1)[1]);

      t.mock.timers.tick(800);
      assert.equal(tabRequests.length, 5, "the original dispatch requests a tab switch");

      h1.emit("exit", 0);
      h1.emit("close", 0);
      const h2 = harness.helpers[1];
      assert.deepEqual(harness.allowCalls, [h1.pid, h2.pid]);
      const allowH2At = harness.events.findIndex((e) => e.type === "allow" && e.pid === h2.pid);
      const writeBAt = harness.events.findIndex((e) => e.type === "write" && e.helper === h2.index && e.chunk.includes(tokenB));
      assert.ok(allowH2At >= 0 && writeBAt > allowH2At, "the replacement is granted foreground before the write");

      t.mock.timers.tick(800);
      assert.equal(tabRequests.length, 5, "a redispatch must not repeat the tab switch");

      h2.emitResult(tokenB);
      assert.equal((await second).reason, "parent-direct");
    } finally {
      http.request = originalRequest;
      harness.cleanup();
    }
  });

  it("reports focus-helper-exited when the replacement fails to spawn or start", async () => {
    const failing = helperLifecycleHarness();
    try {
      const first = failing.request();
      const h1 = failing.helpers[0];
      h1.emitResult(failing.tokenOf(failing.commandWrites(h1)[0]));
      await first;

      const second = failing.request();
      h1.emit("exit", 0);
      h1.emit("close", 0);
      const h2 = failing.helpers[1];
      assert.equal(failing.commandWrites(h2).length, 1);
      h2.emit("error", new Error("cannot start"));
      h2.emit("close", 0);

      assert.equal((await second).reason, "focus-helper-exited");

      const third = failing.request();
      assert.equal(failing.execCalls.length, 1, "the next request falls back to the one-shot path");
      assert.equal(failing.helpers.length, 3);
      void third;
    } finally {
      failing.cleanup();
    }
  });

  it("does not throw from the close handler when the replacement cannot be spawned", async () => {
    const harness = helperLifecycleHarness({ failSpawnOnCall: 2 });
    try {
      const first = harness.request();
      const h1 = harness.helpers[0];
      h1.emitResult(harness.tokenOf(harness.commandWrites(h1)[0]));
      await first;

      const second = harness.request();
      h1.emit("exit", 0);
      assert.doesNotThrow(() => h1.emit("close", 0));
      assert.equal((await second).reason, "focus-helper-exited");
      assert.equal(harness.helpers.length, 1);
    } finally {
      harness.cleanup();
    }
  });

  it("does not refill a helper that exited before an explicit stop", async () => {
    const harness = helperLifecycleHarness();
    try {
      const first = harness.request();
      const h1 = harness.helpers[0];
      h1.emitResult(harness.tokenOf(harness.commandWrites(h1)[0]));
      await first;

      h1.emit("exit", 0);
      harness.focus.cleanup();
      h1.emit("close", 0);

      assert.equal(harness.helpers.length, 1, "a helper that exited before the stop must not refill");
    } finally {
      harness.cleanup();
    }
  });

  it("does not refill an older exited helper after a later helper is stopped", async () => {
    const harness = helperLifecycleHarness();
    try {
      const first = harness.request();
      const h1 = harness.helpers[0];
      h1.emitResult(harness.tokenOf(harness.commandWrites(h1)[0]));
      await first;

      h1.emit("exit", 0);
      const second = harness.request();
      assert.equal(harness.helpers.length, 2, "the newer request starts a helper through the one-shot path");

      harness.focus.cleanup();
      h1.emit("close", 0);

      assert.equal(harness.helpers.length, 2, "stopping the newest helper must also cover the older one");
      assert.equal(harness.execCalls.length, 1);
      void second;
    } finally {
      harness.cleanup();
    }
  });

  it("redispatches a request at most once even when the replacement answered another request", async () => {
    const harness = helperLifecycleHarness();
    try {
      const first = harness.request();
      const second = harness.request();
      const h1 = harness.helpers[0];
      const tokenA = harness.tokenOf(harness.commandWrites(h1)[0]);
      const tokenB = harness.tokenOf(harness.commandWrites(h1)[1]);
      h1.emitResult(tokenA);
      await first;
      h1.emit("exit", 0);
      h1.emit("close", 0);

      const h2 = harness.helpers[1];
      assert.equal(harness.tokenOf(harness.commandWrites(h2)[0]), tokenB);
      h2.emitResult("unrelated-token");
      h2.emit("exit", 0);
      h2.emit("close", 0);

      assert.equal(harness.helpers.length, 3, "a replacement that answered something is still replaced");
      const h3 = harness.helpers[2];
      assert.equal(harness.commandWrites(h3).length, 0, "an already redispatched request must not be resent");
      assert.equal((await second).reason, "focus-helper-exited");
    } finally {
      harness.cleanup();
    }
  });

  it("ignores a late error from a helper that was replaced by the one-shot fallback", async () => {
    const harness = helperLifecycleHarness();
    try {
      harness.helpers[0].stdin.writable = false;
      const second = harness.request();
      assert.equal(harness.helpers.length, 2);
      assert.equal(harness.execCalls.length, 1);

      harness.helpers[0].emit("error", new Error("late failure"));
      const third = harness.request();

      assert.equal(harness.execCalls.length, 1, "the replacement must keep handling requests");
      assert.equal(harness.commandWrites(harness.helpers[1]).length, 1);
      void second;
      void third;
    } finally {
      harness.cleanup();
    }
  });

  it("settles only the requests written to the helper that closed", async () => {
    const harness = helperLifecycleHarness();
    try {
      const first = harness.request();
      const second = harness.request();
      const h1 = harness.helpers[0];
      h1.emitResult(harness.tokenOf(harness.commandWrites(h1)[0]));
      await first;
      h1.emit("exit", 0);

      const third = harness.request();
      const fourth = harness.request();
      assert.equal(harness.execCalls.length, 1);
      const h2 = harness.helpers[1];
      const tokenD = harness.tokenOf(harness.commandWrites(h2)[0]);
      let fourthSettled = false;
      fourth.then(() => { fourthSettled = true; });

      h1.emit("close", 0);
      assert.equal(harness.commandWrites(h2).length, 1, "another helper's request must not be resent");
      assert.equal(fourthSettled, false, "another helper's request must stay pending");
      assert.equal((await second).reason, "focus-helper-exited");

      h2.emitResult(tokenD);
      assert.equal((await fourth).reason, "parent-direct");
      void third;
    } finally {
      harness.cleanup();
    }
  });

  it("refills after an unconfirmed result", async () => {
    const harness = helperLifecycleHarness();
    try {
      const pending = harness.request();
      const h1 = harness.helpers[0];
      h1.emitResult(harness.tokenOf(harness.commandWrites(h1)[0]), "wt-title-mismatch-no-pid-window", {
        targetHwnd: null,
        foregroundHwnd: null,
      });

      const result = await pending;
      assert.equal(result.reason, "wt-title-mismatch-no-pid-window");
      assert.equal(result.confirmed, false);

      h1.emit("exit", 0);
      h1.emit("close", 0);
      assert.equal(harness.helpers.length, 2, "an unconfirmed result still proves the helper ran a command");
    } finally {
      harness.cleanup();
    }
  });
});
