"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { execFileSync } = require("node:child_process");
const { i18n } = require("../src/i18n");

const {
  attachSessionMetadata,
  extractPromptTitle,
  normalizeTitle,
  resolveSessionTitle,
  SESSION_TITLE_MAX,
  PROMPT_TITLE_MAX,
} = require("../hooks/codebuddy-hook");
const {
  getDirectSendFocusTarget,
  getSessionFocusTarget,
  mergeSessionFocusEntry,
} = require("../src/session-focus");
const {
  createWindowsImagePathReader,
  createWindowsProcessIdReader,
  findCodeBuddyMacApp,
  findCodeBuddyWindowsApp,
  findRunningCodeBuddyMacApp,
  findRunningCodeBuddyWindowsApp,
  openCodeBuddyMacApp,
} = require("../src/process-app-focus");
const { focusCodeBuddyIdeTarget } = require("../src/session-focus-handoff");
const { buildSessionSnapshotEntry } = require("../src/state-session-snapshot");

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeExecFile(result) {
  const fn = (bin, args, options, done) => {
    fn.calls.push({ bin, args, options });
    const value = typeof result === "function" ? result(bin, args, fn.calls) : result;
    if (value && value.throwSync) throw value.throwSync;
    setImmediate(() => done(value && value.error || null, value && value.stdout || ""));
  };
  fn.calls = [];
  return fn;
}

function makeFs(files, stats = {}, readFailures = {}) {
  const reads = [];
  const remainingFailures = { ...readFailures };
  const fsApi = {
    reads,
    promises: {
      readFile: async (filePath) => {
        reads.push(filePath);
        if (remainingFailures[filePath] > 0) {
          remainingFailures[filePath] -= 1;
          throw new Error("temporary read failure");
        }
        if (!Object.hasOwn(files, filePath)) throw new Error("ENOENT");
        return files[filePath];
      },
      stat: async (filePath) => {
        if (!Object.hasOwn(stats, filePath)) throw new Error("ENOENT");
        return { mtimeMs: stats[filePath] };
      },
    },
  };
  return fsApi;
}

function codeBuddyFiles(bundlePath, {
  protocol = "codebuddycn",
  applicationName = "CodeBuddy",
  route = "x/conversation/open/y",
} = {}) {
  const appRoot = `${bundlePath}/Contents/Resources/app`;
  return {
    [`${appRoot}/product.json`]: JSON.stringify({ urlProtocol: protocol, applicationName }),
    [`${appRoot}/out/main.js`]: route,
  };
}

function codeBuddyStats(bundlePath, mtimeMs = 1) {
  const appRoot = `${bundlePath}/Contents/Resources/app`;
  return {
    [`${appRoot}/product.json`]: mtimeMs,
    [`${appRoot}/out/main.js`]: mtimeMs,
  };
}

function psLine(processId, image) {
  return `${processId} ${image}`;
}

function winCodeBuddyFiles(appDir, {
  protocol = "codebuddycn",
  nameShort = "CodeBuddy CN",
  applicationName = "buddycn",
  route = "x/conversation/open/y",
} = {}) {
  const appRoot = `${appDir}\\resources\\app`;
  return {
    [`${appRoot}\\product.json`]: JSON.stringify({ urlProtocol: protocol, nameShort, applicationName }),
    [`${appRoot}\\out\\main.js`]: route,
  };
}

function winCodeBuddyStats(appDir, mtimeMs = 1) {
  const appRoot = `${appDir}\\resources\\app`;
  return {
    [`${appRoot}\\product.json`]: mtimeMs,
    [`${appRoot}\\out\\main.js`]: mtimeMs,
  };
}

function winProcessLine(processId, image) {
  return `${processId}\t${image}`;
}

// A read of any path still yields a valid CodeBuddy app, so a rejection can
// only come from the image-path guards, not from a missing fixture.
function alwaysCodeBuddyWindowsFs() {
  return {
    promises: {
      readFile: async (filePath) => String(filePath).endsWith("product.json")
        ? JSON.stringify({ urlProtocol: "codebuddycn", nameShort: "CodeBuddy CN", applicationName: "buddycn" })
        : "x/conversation/open/y",
      stat: async () => ({ mtimeMs: 1 }),
    },
  };
}

function harnessImageFor(appDir) {
  return `${appDir}\\resources\\app\\extensions\\genie\\harness\\node_modules`
    + "\\@tencent-ai\\agent-harness-win32-x64\\bin\\agent-harness.exe";
}

describe("PR #1386 follow-up: CodeBuddy hook titles", () => {
  it("collapses control characters and consecutive whitespace", () => {
    assert.equal(normalizeTitle("  hello\u0000\n\t world  "), "hello world");
    assert.equal(normalizeTitle("\u0000\u0001"), null);
  });

  it("truncates native and prompt titles by Unicode code points", () => {
    const longPrompt = "ab ".repeat(30);
    const promptTitle = extractPromptTitle(longPrompt);
    assert.equal(Array.from(promptTitle).length, PROMPT_TITLE_MAX);
    assert.ok(promptTitle.endsWith("\u2026"));
    const longNative = "y".repeat(SESSION_TITLE_MAX + 5);
    assert.equal(
      resolveSessionTitle({ session_title: longNative }, "Stop").title,
      `${"y".repeat(SESSION_TITLE_MAX - 1)}\u2026`
    );
  });

  it("keeps an emoji on the truncation boundary whole", () => {
    const prefix = `${"ab ".repeat(12)}ab`;
    const title = extractPromptTitle(`${prefix}\u{1F600}tail`);
    assert.equal(Array.from(title).length, PROMPT_TITLE_MAX);
    assert.ok(title.includes("\u{1F600}"));
    assert.doesNotMatch(title, LONE_SURROGATE_RE);
  });

  it("rejects a secret that appears after the truncation point", () => {
    assert.equal(extractPromptTitle(`${"public text ".repeat(6)}password=hidden`), null);
  });

  it("does not look at the next line when the first non-empty line is secret-looking", () => {
    assert.equal(extractPromptTitle("\n  token=abc123\nsecond line is harmless"), null);
  });

  it("marks a prompt fallback when the native title only contains control characters", () => {
    assert.deepEqual(
      resolveSessionTitle({ session_title: "\u0000\u0001", prompt: "real prompt" }, "UserPromptSubmit"),
      { title: "real prompt", fromPrompt: true }
    );
    const body = attachSessionMetadata("UserPromptSubmit", {
      session_title: "\u0000\u0001",
      prompt: "real prompt",
    }, {});
    assert.equal(body.session_title, "real prompt");
    assert.equal(body.session_title_from_prompt, true);
  });
});

describe("PR #1386 follow-up: CodeBuddy hook metadata", () => {
  it("forwards the IDE client, prompt title and transcript path", () => {
    const body = attachSessionMetadata("UserPromptSubmit", {
      prompt: "分辨率分别是？",
      transcript_path: "/Users/me/.codebuddy/projects/p/s.jsonl",
      client: "CodeBuddyIDE",
    }, {});
    assert.deepEqual(body, {
      hook_source: "codebuddy-hook",
      codebuddy_client: "CodeBuddyIDE",
      session_title: "分辨率分别是？",
      session_title_from_prompt: true,
      transcript_path: "/Users/me/.codebuddy/projects/p/s.jsonl",
    });
  });

  it("keeps a native title formal and omits metadata from non-prompt events", () => {
    assert.deepEqual(attachSessionMetadata("UserPromptSubmit", {
      session_title: "正式标题", prompt: "ignored", client: "CLI",
    }, {}), {
      hook_source: "codebuddy-hook",
      codebuddy_client: "CLI",
      session_title: "正式标题",
      session_title_from_prompt: false,
    });
    assert.deepEqual(attachSessionMetadata("Stop", { client: "CLI" }, {}), {
      hook_source: "codebuddy-hook",
      codebuddy_client: "CLI",
    });
  });

  it("never writes the retired app bundle or URL scheme fields", () => {
    const body = attachSessionMetadata("UserPromptSubmit", {
      prompt: "hello",
      client: "CodeBuddyIDE",
      codebuddy_url_scheme: "codebuddycn",
      codebuddy_app_bundle: "/Applications/CodeBuddy CN.app",
    }, {});
    assert.equal(Object.hasOwn(body, "codebuddy_url_scheme"), false);
    assert.equal(Object.hasOwn(body, "codebuddy_app_bundle"), false);
  });
});

describe("PR #1386 follow-up: CodeBuddy focus target routing", () => {
  const base = {
    id: "cb",
    agentId: "codebuddy",
    codebuddyClient: "CodeBuddyIDE",
    sourcePid: 731,
    state: "working",
  };

  it("uses the app target for a local macOS IDE session", () => {
    assert.deepEqual(getSessionFocusTarget(base, { osPlatform: "darwin" }), {
      canFocus: true,
      type: "codebuddy-ide",
      url: null,
    });
  });

  it("uses the app target for a local Windows IDE session", () => {
    assert.deepEqual(getSessionFocusTarget(base, { osPlatform: "win32" }), {
      canFocus: true,
      type: "codebuddy-ide",
      url: null,
    });
  });

  it("keeps the terminal target on Linux", () => {
    assert.equal(getSessionFocusTarget(base, { osPlatform: "linux", env: {} }).type, "terminal");
  });

  it("does not use the app target for WSL, headless or PID-less sessions", () => {
    for (const osPlatform of ["darwin", "win32"]) {
      assert.equal(getSessionFocusTarget(
        { ...base, wslDistro: "Ubuntu", sourcePid: null },
        { osPlatform }
      ).canFocus, false);
      assert.notEqual(getSessionFocusTarget(
        { ...base, wslDistro: "Ubuntu" },
        { osPlatform }
      ).type, "codebuddy-ide");
      assert.notEqual(getSessionFocusTarget(
        { ...base, platform: "wsl" },
        { osPlatform }
      ).type, "codebuddy-ide");
      assert.notEqual(getSessionFocusTarget(
        { ...base, headless: true },
        { osPlatform }
      ).type, "codebuddy-ide");
      assert.notEqual(getSessionFocusTarget(
        { ...base, sourcePid: null },
        { osPlatform }
      ).type, "codebuddy-ide");
    }
  });

  it("keeps CLI and client-less sessions on the terminal path", () => {
    const { codebuddyClient, ...withoutClient } = base;
    for (const osPlatform of ["darwin", "win32"]) {
      assert.equal(getSessionFocusTarget(
        { ...base, codebuddyClient: "CLI" },
        { osPlatform }
      ).type, "terminal");
      assert.equal(getSessionFocusTarget(withoutClient, { osPlatform }).type, "terminal");
    }
  });

  it("routes through the real snapshot entry with an explicit host platform", () => {
    const session = {
      id: "codebuddy:cb",
      rawSessionId: "cb",
      agentId: "codebuddy",
      codebuddyClient: "CodeBuddyIDE",
      sourcePid: 12089,
      state: "working",
    };
    const darwinEntry = buildSessionSnapshotEntry(
      "codebuddy:cb",
      session,
      {},
      { focusHostPlatform: "darwin" }
    );
    assert.equal(darwinEntry.focusTarget.type, "codebuddy-ide");
    assert.equal(Object.hasOwn(darwinEntry, "codebuddyUrlScheme"), false);
    assert.equal(Object.hasOwn(darwinEntry, "codebuddyAppBundle"), false);
    assert.equal(
      buildSessionSnapshotEntry("codebuddy:cb", session, {}, { focusHostPlatform: "win32" })
        .focusTarget.type,
      "codebuddy-ide"
    );
    assert.equal(
      buildSessionSnapshotEntry("codebuddy:cb", session, {}, { focusHostPlatform: "linux" })
        .focusTarget.type,
      "terminal"
    );
  });
});

describe("PR #1386 follow-up: CodeBuddy direct send", () => {
  it("keeps IDE sessions on manual paste on every platform", () => {
    const entry = { id: "cb", agentId: "codebuddy", codebuddyClient: "CodeBuddyIDE", sourcePid: 731 };
    for (const osPlatform of ["darwin", "win32", "linux"]) {
      assert.deepEqual(getDirectSendFocusTarget(entry, { osPlatform }), {
        canFocus: false,
        type: "codebuddy-ide",
        url: null,
        reason: "codebuddy_ide_requires_manual_paste",
      });
    }
  });

  it("keeps CLI sessions on the terminal delivery path", () => {
    assert.equal(getDirectSendFocusTarget(
      { id: "cb", agentId: "codebuddy", codebuddyClient: "CLI", sourcePid: 731 },
      { osPlatform: "darwin" }
    ).type, "terminal");
  });
});

describe("PR #1386 follow-up: CodeBuddy app lookup", () => {
  const bundlePath = "/Applications/CodeBuddy CN.app";

  it("selects the outermost bundle for a helper image (and parses spaces)", async () => {
    const execFile = makeExecFile({
      stdout: `${psLine(100, `${bundlePath}/Contents/Frameworks/CodeBuddy Helper.app/Contents/MacOS/CodeBuddy Helper`)}\n`,
    });
    const result = await findCodeBuddyMacApp([100], {
      execFile,
      fs: makeFs(codeBuddyFiles(bundlePath), codeBuddyStats(bundlePath)),
    });
    assert.deepEqual(result, { bundlePath, urlScheme: "codebuddycn" });
    assert.deepEqual(execFile.calls[0].args, ["-ww", "-o", "pid=,comm=", "-p", "100"]);
  });

  it("skips a terminal in the chain and selects the CodeBuddy app", async () => {
    const terminalBundle = "/System/Applications/Utilities/Terminal.app";
    const result = await findCodeBuddyMacApp([200, 300], {
      execFile: makeExecFile({
        stdout: [
          psLine(200, `${terminalBundle}/Contents/MacOS/Terminal`),
          psLine(300, `${bundlePath}/Contents/MacOS/CodeBuddy CN`),
          "",
        ].join("\n"),
      }),
      fs: makeFs(codeBuddyFiles(bundlePath), codeBuddyStats(bundlePath)),
    });
    assert.deepEqual(result, { bundlePath, urlScheme: "codebuddycn" });
  });

  it("selects the bundle of the earlier PID even when ps prints rows in reverse", async () => {
    const insidersBundle = "/Applications/CodeBuddy CN Insiders.app";
    const stableBundle = "/Applications/CodeBuddy CN.app";
    const result = await findCodeBuddyMacApp([100, 200], {
      execFile: makeExecFile({
        stdout: [
          psLine(200, `${stableBundle}/Contents/MacOS/CodeBuddy CN`),
          psLine(100, `${insidersBundle}/Contents/Frameworks/CodeBuddy Helper.app/Contents/MacOS/CodeBuddy Helper`),
          "",
        ].join("\n"),
      }),
      fs: makeFs({
        ...codeBuddyFiles(insidersBundle),
        ...codeBuddyFiles(stableBundle),
      }, {
        ...codeBuddyStats(insidersBundle, 10),
        ...codeBuddyStats(stableBundle, 20),
      }),
    });
    assert.deepEqual(result, { bundlePath: insidersBundle, urlScheme: "codebuddycn" });
  });

  it("skips an app whose product.json does not name CodeBuddy", async () => {
    const otherBundle = "/Applications/Other.app";
    const result = await findCodeBuddyMacApp([400], {
      execFile: makeExecFile({
        stdout: `${psLine(400, `${otherBundle}/Contents/MacOS/Other`)}\n`,
      }),
      fs: makeFs(codeBuddyFiles(otherBundle, {
        protocol: "other",
        applicationName: "Other",
      }), codeBuddyStats(otherBundle)),
    });
    assert.equal(result, null);
  });

  it("parses live rows even when ps exits non-zero", async () => {
    const result = await findCodeBuddyMacApp([100], {
      execFile: makeExecFile({
        error: new Error("ps: one pid is gone"),
        stdout: `${psLine(100, `${bundlePath}/Contents/MacOS/CodeBuddy CN`)}\n`,
      }),
      fs: makeFs(codeBuddyFiles(bundlePath), codeBuddyStats(bundlePath)),
    });
    assert.equal(result.bundlePath, bundlePath);
  });

  it("rejects an image path that changes under posix.normalize", async () => {
    const result = await findCodeBuddyMacApp([100], {
      execFile: makeExecFile({
        stdout: `${psLine(100, `${bundlePath}/Contents//MacOS/CodeBuddy CN`)}\n`,
      }),
      fs: makeFs(codeBuddyFiles(bundlePath), codeBuddyStats(bundlePath)),
    });
    assert.equal(result, null);
  });

  it("returns null without output or candidates", async () => {
    assert.equal(await findCodeBuddyMacApp([100], {
      execFile: makeExecFile({ stdout: "" }),
      fs: makeFs({}),
    }), null);
    assert.equal(await findCodeBuddyMacApp([], {
      execFile: makeExecFile({ stdout: "" }),
      fs: makeFs({}),
    }), null);
  });

  it("reports a scheme only for builds with a valid protocol and the route", async () => {
    const withRoute = await findCodeBuddyMacApp([100], {
      execFile: makeExecFile({ stdout: `${psLine(100, `${bundlePath}/Contents/MacOS/CodeBuddy CN`)}\n` }),
      fs: makeFs(codeBuddyFiles(bundlePath), codeBuddyStats(bundlePath)),
    });
    assert.equal(withRoute.urlScheme, "codebuddycn");

    const withoutRoute = await findCodeBuddyMacApp([100], {
      execFile: makeExecFile({ stdout: `${psLine(100, `${bundlePath}/Contents/MacOS/CodeBuddy CN`)}\n` }),
      fs: makeFs(codeBuddyFiles(bundlePath, { route: "no route" }), codeBuddyStats(bundlePath, 2)),
    });
    assert.equal(withoutRoute.urlScheme, null);

    const invalidProtocol = await findCodeBuddyMacApp([100], {
      execFile: makeExecFile({ stdout: `${psLine(100, `${bundlePath}/Contents/MacOS/CodeBuddy CN`)}\n` }),
      fs: makeFs(codeBuddyFiles(bundlePath, { protocol: "1bad:" }), codeBuddyStats(bundlePath, 3)),
    });
    assert.equal(invalidProtocol.urlScheme, null);
  });

  it("caches the route per bundle and invalidates it when an mtime changes", async () => {
    const files = codeBuddyFiles(bundlePath);
    const stats = codeBuddyStats(bundlePath, 100);
    const fsApi = makeFs(files, stats);
    const execFile = makeExecFile({
      stdout: `${psLine(100, `${bundlePath}/Contents/MacOS/CodeBuddy CN`)}\n`,
    });
    const mainPath = `${bundlePath}/Contents/Resources/app/out/main.js`;
    const mainReads = () => fsApi.reads.filter((filePath) => filePath === mainPath).length;

    await findCodeBuddyMacApp([100], { execFile, fs: fsApi });
    await findCodeBuddyMacApp([100], { execFile, fs: fsApi });
    assert.equal(mainReads(), 1, "a warm cache must not re-read main.js");

    stats[mainPath] = 101;
    await findCodeBuddyMacApp([100], { execFile, fs: fsApi });
    assert.equal(mainReads(), 2, "an app update must invalidate the cached route");
  });

  it("rechecks when only product.json's mtime changes", async () => {
    const productBundle = "/Applications/CB ProductMtime.app";
    const files = codeBuddyFiles(productBundle);
    const stats = codeBuddyStats(productBundle, 10);
    const fsApi = makeFs(files, stats);
    const execFile = makeExecFile({
      stdout: `${psLine(100, `${productBundle}/Contents/MacOS/CodeBuddy CN`)}\n`,
    });
    const productPath = `${productBundle}/Contents/Resources/app/product.json`;
    const mainPath = `${productBundle}/Contents/Resources/app/out/main.js`;
    const mainReads = () => fsApi.reads.filter((filePath) => filePath === mainPath).length;

    await findCodeBuddyMacApp([100], { execFile, fs: fsApi });
    await findCodeBuddyMacApp([100], { execFile, fs: fsApi });
    assert.equal(mainReads(), 1);
    stats[productPath] = 11;
    await findCodeBuddyMacApp([100], { execFile, fs: fsApi });
    assert.equal(mainReads(), 2, "a product.json change must trigger a fresh decision");
  });

  it("does not return the old scheme when urlProtocol changes with unchanged mtimes", async () => {
    const protocolBundle = "/Applications/CB Protocol.app";
    const files = codeBuddyFiles(protocolBundle);
    const stats = codeBuddyStats(protocolBundle, 10);
    const fsApi = makeFs(files, stats);
    const execFile = makeExecFile({
      stdout: `${psLine(100, `${protocolBundle}/Contents/MacOS/CodeBuddy CN`)}\n`,
    });
    const productPath = `${protocolBundle}/Contents/Resources/app/product.json`;

    assert.equal((await findCodeBuddyMacApp([100], { execFile, fs: fsApi })).urlScheme, "codebuddycn");
    files[productPath] = JSON.stringify({
      urlProtocol: "codebuddycn2",
      applicationName: "CodeBuddy",
    });
    assert.equal((await findCodeBuddyMacApp([100], { execFile, fs: fsApi })).urlScheme, "codebuddycn2");
  });

  it("retries after a temporary main.js read failure", async () => {
    const retryBundle = "/Applications/CB Retry.app";
    const files = codeBuddyFiles(retryBundle);
    const stats = codeBuddyStats(retryBundle, 10);
    const mainPath = `${retryBundle}/Contents/Resources/app/out/main.js`;
    const fsApi = makeFs(files, stats, { [mainPath]: 1 });
    const execFile = makeExecFile({
      stdout: `${psLine(100, `${retryBundle}/Contents/MacOS/CodeBuddy CN`)}\n`,
    });

    assert.equal((await findCodeBuddyMacApp([100], { execFile, fs: fsApi })).urlScheme, null);
    assert.equal((await findCodeBuddyMacApp([100], { execFile, fs: fsApi })).urlScheme, "codebuddycn");
  });

  it("does not let a late concurrent failure replace a successful route", async () => {
    const concurrentBundle = "/Applications/CB Concurrent.app";
    const files = codeBuddyFiles(concurrentBundle);
    const stats = codeBuddyStats(concurrentBundle, 10);
    const productPath = `${concurrentBundle}/Contents/Resources/app/product.json`;
    const mainPath = `${concurrentBundle}/Contents/Resources/app/out/main.js`;
    let productReads = 0;
    let releaseProduct;
    const productGate = new Promise((resolve) => { releaseProduct = resolve; });
    let mainReads = 0;
    const fsApi = {
      promises: {
        readFile: (filePath) => {
          if (filePath === productPath) {
            productReads += 1;
            if (productReads === 2) releaseProduct();
            return productGate.then(() => files[filePath]);
          }
          if (filePath === mainPath) {
            mainReads += 1;
            if (mainReads === 1) return Promise.resolve(files[filePath]);
            // Settle after the successful read has written its cache entry.
            return new Promise((_resolve, reject) => {
              setImmediate(() => reject(new Error("temporary read failure")));
            });
          }
          return Promise.resolve(files[filePath]);
        },
        stat: async (filePath) => ({ mtimeMs: stats[filePath] }),
      },
    };
    const execFile = makeExecFile({
      stdout: `${psLine(100, `${concurrentBundle}/Contents/MacOS/CodeBuddy CN`)}\n`,
    });

    const [first, second] = await Promise.all([
      findCodeBuddyMacApp([100], { execFile, fs: fsApi }),
      findCodeBuddyMacApp([100], { execFile, fs: fsApi }),
    ]);
    assert.deepEqual(first, { bundlePath: concurrentBundle, urlScheme: "codebuddycn" });
    assert.deepEqual(second, { bundlePath: concurrentBundle, urlScheme: null });
    const after = await findCodeBuddyMacApp([100], { execFile, fs: fsApi });
    assert.equal(after.urlScheme, "codebuddycn");
  });
});

describe("CodeBuddy Windows app lookup", () => {
  const stableDir = "C:\\Users\\me\\AppData\\Local\\Programs\\CodeBuddy CN";
  const insidersDir = "C:\\Users\\me\\AppData\\Local\\Programs\\CodeBuddy CN Insiders";
  const stableExe = `${stableDir}\\CodeBuddy CN.exe`;
  const insidersExe = `${insidersDir}\\CodeBuddy CN Insiders.exe`;

  it("queries the recorded PIDs once through Get-Process without a visible window", async () => {
    const execFile = makeExecFile({ stdout: `${winProcessLine(45684, insidersExe)}\r\n` });
    const result = await findCodeBuddyWindowsApp([14172, 45684], {
      execFile,
      fs: makeFs(winCodeBuddyFiles(insidersDir, {
        protocol: "codebuddycn-insiders",
        nameShort: "CodeBuddy CN Insiders",
        applicationName: "buddycn-insiders",
      }), winCodeBuddyStats(insidersDir)),
    });
    assert.deepEqual(result, { bundlePath: insidersDir, urlScheme: "codebuddycn-insiders" });
    assert.equal(execFile.calls.length, 1);
    assert.equal(execFile.calls[0].bin, "powershell.exe");
    assert.equal(execFile.calls[0].options.windowsHide, true);
    assert.match(execFile.calls[0].args.at(-1), /Get-Process -Id 14172,45684 /);
  });

  it("selects the edition of the earliest recorded PID and skips helpers and shells", async () => {
    const harness = `${insidersDir}\\resources\\app\\extensions\\genie\\harness\\agent-harness.exe`;
    const result = await findCodeBuddyWindowsApp([10, 20, 30, 40], {
      execFile: makeExecFile({
        stdout: [
          winProcessLine(40, stableExe),
          winProcessLine(10, "C:\\Program Files\\Git\\usr\\bin\\bash.exe"),
          winProcessLine(20, harness),
          winProcessLine(30, insidersExe),
          "",
        ].join("\r\n"),
      }),
      fs: makeFs({
        ...winCodeBuddyFiles(stableDir),
        ...winCodeBuddyFiles(insidersDir, { protocol: "codebuddycn-insiders" }),
      }, {
        ...winCodeBuddyStats(stableDir, 10),
        ...winCodeBuddyStats(insidersDir, 20),
      }),
    });
    assert.deepEqual(result, { bundlePath: insidersDir, urlScheme: "codebuddycn-insiders" });
  });

  it("matches by product.json even though applicationName omits CodeBuddy", async () => {
    const result = await findCodeBuddyWindowsApp([38060], {
      execFile: makeExecFile({ stdout: `${winProcessLine(38060, stableExe)}\n` }),
      fs: makeFs(winCodeBuddyFiles(stableDir, { applicationName: "buddycn" }), winCodeBuddyStats(stableDir)),
    });
    assert.deepEqual(result, { bundlePath: stableDir, urlScheme: "codebuddycn" });
  });

  it("PR #1407 follow-up: matches the international CodeBuddy.exe main process", async () => {
    const intlDir = "C:\\Program Files\\CodeBuddy";
    const files = winCodeBuddyFiles(intlDir, {
      protocol: "codebuddy",
      nameShort: "CodeBuddy",
      applicationName: "buddy",
    });
    const stats = winCodeBuddyStats(intlDir);
    for (const image of [`${intlDir}\\CodeBuddy.exe`, `${intlDir}\\codebuddy.exe`]) {
      const result = await findCodeBuddyWindowsApp([17], {
        readImagePath: () => image,
        fs: makeFs(files, stats),
      });
      assert.deepEqual(result, { bundlePath: intlDir, urlScheme: "codebuddy" }, image);
    }
  });

  it("matches the renamed 5.1.0 main process and harness, but not WorkBuddy", async () => {
    const dir = "C:\\Users\\u\\AppData\\Local\\Programs\\WorkBuddy Code";
    const files = winCodeBuddyFiles(dir, { protocol: "codebuddy", nameShort: "CodeBuddy", applicationName: "buddy" });
    const find = image => findCodeBuddyWindowsApp([17], { readImagePath: () => image, fs: makeFs(files, winCodeBuddyStats(dir)) });
    for (const image of [`${dir}\\WorkBuddy Code.exe`, `${dir}\\resources\\app\\extensions\\genie\\harness\\node_modules`
      + "\\@tencent-ai\\agent-harness-win32-x64\\bin\\agent-harness.exe"]) {
      assert.deepEqual(await find(image), { bundlePath: dir, urlScheme: "codebuddy" }, image);
    }
    const other = "C:\\Program Files\\WorkBuddy";
    const otherFiles = winCodeBuddyFiles(other, { protocol: "workbuddy", nameShort: "WorkBuddy", applicationName: "workbuddy" });
    assert.equal(await findCodeBuddyWindowsApp([17], {
      readImagePath: () => `${other}\\WorkBuddy.exe`, fs: makeFs(otherFiles, winCodeBuddyStats(other)),
    }), null);
  });

  it("reports no scheme for a build without the conversation route", async () => {
    const legacyDir = "C:\\Program Files\\CodeBuddy CN";
    const result = await findCodeBuddyWindowsApp([7], {
      execFile: makeExecFile({ stdout: `${winProcessLine(7, `${legacyDir}\\CodeBuddy CN.exe`)}\n` }),
      fs: makeFs(winCodeBuddyFiles(legacyDir, { route: "no route" }), winCodeBuddyStats(legacyDir)),
    });
    assert.deepEqual(result, { bundlePath: legacyDir, urlScheme: null });
  });

  it("PR #1407 follow-up: rejects malformed images even when every read is a valid CodeBuddy app", async () => {
    for (const image of [
      "CodeBuddy CN\\CodeBuddy CN.exe",
      "\\\\server\\share\\CodeBuddy CN\\CodeBuddy CN.exe",
      "C:\\Apps\\..\\CodeBuddy CN\\CodeBuddy CN.exe",
      "C:/Apps/CodeBuddy CN/CodeBuddy CN.exe",
      `${stableDir}\\CodeBuddy CN.dll`,
      `${stableDir}\\Code\tBuddy\\CodeBuddy CN.exe`,
    ]) {
      const result = await findCodeBuddyWindowsApp([5], {
        readImagePath: () => image,
        fs: alwaysCodeBuddyWindowsFs(),
      });
      assert.equal(result, null, image);
    }

    const accepted = await findCodeBuddyWindowsApp([5], {
      readImagePath: () => stableExe,
      fs: alwaysCodeBuddyWindowsFs(),
    });
    assert.deepEqual(accepted, { bundlePath: stableDir, urlScheme: "codebuddycn" });
  });

  it("PR #1407 follow-up: maps a deep agent-harness image to its install directory", async () => {
    const root = "C:\\Users\\me\\AppData\\Local\\Programs\\CodeBuddy CN";
    const result = await findCodeBuddyWindowsApp([7], {
      readImagePath: () => harnessImageFor(root),
      fs: makeFs(winCodeBuddyFiles(root), winCodeBuddyStats(root)),
    });
    assert.deepEqual(result, { bundlePath: root, urlScheme: "codebuddycn" });
  });

  it("PR #1407 follow-up: matches the harness image without regard to case", async () => {
    const root = "C:\\Program Files\\CodeBuddy CN Mixed Case";
    const image = `${root}\\Resources\\App\\Extensions\\Genie\\Harness\\Agent-Harness.EXE`;
    const result = await findCodeBuddyWindowsApp([7], {
      readImagePath: () => image,
      fs: makeFs(winCodeBuddyFiles(root), winCodeBuddyStats(root)),
    });
    assert.deepEqual(result, { bundlePath: root, urlScheme: "codebuddycn" });
  });

  it("PR #1407 follow-up: supports an install directory with non-ASCII characters", async () => {
    const root = "C:\\程序\\CodeBuddy CN";
    const result = await findCodeBuddyWindowsApp([7], {
      readImagePath: () => harnessImageFor(root),
      fs: makeFs(winCodeBuddyFiles(root), winCodeBuddyStats(root)),
    });
    assert.deepEqual(result, { bundlePath: root, urlScheme: "codebuddycn" });
  });

  it("PR #1407 follow-up: returns the versioned app directory that owns resources\\app", async () => {
    const root = "C:\\Program Files\\CodeBuddy CN";
    const appDir = `${root}\\abc123`;
    const result = await findCodeBuddyWindowsApp([7], {
      readImagePath: () => harnessImageFor(appDir),
      fs: makeFs(winCodeBuddyFiles(appDir), winCodeBuddyStats(appDir)),
    });
    assert.deepEqual(result, { bundlePath: appDir, urlScheme: "codebuddycn" });
  });

  it("PR #1407 follow-up: keeps an install directory that itself contains resources\\app", async () => {
    const root = "C:\\Program Files\\resources\\app\\extensions\\CodeBuddy CN";
    const files = winCodeBuddyFiles(root);
    const stats = winCodeBuddyStats(root);

    const harness = await findCodeBuddyWindowsApp([7], {
      readImagePath: () => harnessImageFor(root),
      fs: makeFs(files, stats),
    });
    assert.deepEqual(harness, { bundlePath: root, urlScheme: "codebuddycn" });

    const main = await findCodeBuddyWindowsApp([8], {
      readImagePath: () => `${root}\\CodeBuddy CN.exe`,
      fs: makeFs(files, stats),
    });
    assert.deepEqual(main, { bundlePath: root, urlScheme: "codebuddycn" });
  });

  it("PR #1407 follow-up: never climbs out of a non-harness exe under extensions", async () => {
    const root = "C:\\Program Files\\CodeBuddy CN";
    const helperDir = `${root}\\resources\\app\\extensions\\genie\\harness\\bin`;
    const files = {
      ...winCodeBuddyFiles(root),
      ...winCodeBuddyFiles(helperDir),
    };
    const stats = {
      ...winCodeBuddyStats(root, 10),
      ...winCodeBuddyStats(helperDir, 20),
    };
    const result = await findCodeBuddyWindowsApp([7], {
      readImagePath: () => `${helperDir}\\helper.exe`,
      fs: makeFs(files, stats),
    });
    assert.deepEqual(result, { bundlePath: helperDir, urlScheme: "codebuddycn" });

    const suffixDir = `${root}\\resources\\app\\extensions\\x`;
    const suffixed = await findCodeBuddyWindowsApp([8], {
      readImagePath: () => `${suffixDir}\\agent-harness.exe.helper.exe`,
      fs: makeFs({
        ...files,
        ...winCodeBuddyFiles(suffixDir),
      }, {
        ...stats,
        ...winCodeBuddyStats(suffixDir, 30),
      }),
    });
    assert.deepEqual(suffixed, { bundlePath: suffixDir, urlScheme: "codebuddycn" });
  });

  it("PR #1407 follow-up: never climbs for an agent-harness.exe outside extensions", async () => {
    const root = "C:\\Program Files\\CodeBuddy CN";
    const binDir = `${root}\\bin`;
    const files = {
      ...winCodeBuddyFiles(root),
      ...winCodeBuddyFiles(binDir),
    };
    const stats = {
      ...winCodeBuddyStats(root, 10),
      ...winCodeBuddyStats(binDir, 20),
    };
    const result = await findCodeBuddyWindowsApp([7], {
      readImagePath: () => `${binDir}\\agent-harness.exe`,
      fs: makeFs(files, stats),
    });
    assert.deepEqual(result, { bundlePath: binDir, urlScheme: "codebuddycn" });

    const appBinDir = `${root}\\resources\\app\\bin`;
    const underApp = await findCodeBuddyWindowsApp([8], {
      readImagePath: () => `${appBinDir}\\agent-harness.exe`,
      fs: makeFs({
        ...files,
        ...winCodeBuddyFiles(appBinDir),
      }, {
        ...stats,
        ...winCodeBuddyStats(appBinDir, 30),
      }),
    });
    assert.deepEqual(underApp, { bundlePath: appBinDir, urlScheme: "codebuddycn" });
  });

  it("returns null without valid PIDs, output or a CodeBuddy product", async () => {
    const execFile = makeExecFile({ stdout: "" });
    assert.equal(await findCodeBuddyWindowsApp([], { execFile, fs: makeFs({}) }), null);
    assert.equal(await findCodeBuddyWindowsApp([0, -1, "x"], { execFile, fs: makeFs({}) }), null);
    assert.equal(execFile.calls.length, 0, "no process query without a valid PID");
    assert.equal(await findCodeBuddyWindowsApp([5], { execFile, fs: makeFs({}) }), null);
    const otherDir = "C:\\Apps\\Other";
    assert.equal(await findCodeBuddyWindowsApp([6], {
      execFile: makeExecFile({ stdout: `${winProcessLine(6, `${otherDir}\\Other.exe`)}\n` }),
      fs: makeFs(winCodeBuddyFiles(otherDir, { protocol: "other", nameShort: "Other", applicationName: "other" }),
        winCodeBuddyStats(otherDir)),
    }), null);
  });

  it("survives a process query that throws or fails", async () => {
    assert.equal(await findCodeBuddyWindowsApp([5], {
      execFile: makeExecFile({ throwSync: new Error("spawn failed") }),
      fs: makeFs({}),
    }), null);
    const result = await findCodeBuddyWindowsApp([38060], {
      execFile: makeExecFile({ error: new Error("one pid gone"), stdout: `${winProcessLine(38060, stableExe)}\n` }),
      fs: makeFs(winCodeBuddyFiles(stableDir), winCodeBuddyStats(stableDir)),
    });
    assert.equal(result.bundlePath, stableDir);
  });

  it("reads images in-process without spawning PowerShell when a reader is available", async () => {
    const execFile = makeExecFile({ stdout: "" });
    const asked = [];
    const result = await findCodeBuddyWindowsApp([10, 45684, 38060], {
      execFile,
      readImagePath: (processId) => {
        asked.push(processId);
        if (processId === 10) throw new Error("access denied");
        return processId === 45684 ? insidersExe : stableExe;
      },
      fs: makeFs({
        ...winCodeBuddyFiles(stableDir),
        ...winCodeBuddyFiles(insidersDir, { protocol: "codebuddycn-insiders" }),
      }, {
        ...winCodeBuddyStats(stableDir, 30),
        ...winCodeBuddyStats(insidersDir, 40),
      }),
    });
    assert.deepEqual(result, { bundlePath: insidersDir, urlScheme: "codebuddycn-insiders" });
    assert.deepEqual(asked, [10, 45684, 38060]);
    assert.equal(execFile.calls.length, 0, "the in-process reader replaces the Get-Process spawn");
  });

  it("builds a reader over OpenProcess/QueryFullProcessImageNameW and always closes the handle", () => {
    const calls = [];
    const image = "C:\\Apps\\CodeBuddy CN\\CodeBuddy CN.exe";
    const fakeKoffi = {
      load: (name) => {
        assert.equal(name, "kernel32.dll");
        return {
          func: (signature) => {
            if (signature.includes("OpenProcess")) {
              return (access, inherit, processId) => {
                calls.push(["open", access, inherit, processId]);
                return processId === 404 ? null : { processId };
              };
            }
            if (signature.includes("QueryFullProcessImageNameW")) {
              return (handle, flags, buffer, length) => {
                calls.push(["query", handle.processId]);
                if (handle.processId === 500) throw new Error("ffi failure");
                for (let i = 0; i < image.length; i++) buffer[i] = image.charCodeAt(i);
                length[0] = image.length;
                return true;
              };
            }
            return (handle) => { calls.push(["close", handle.processId]); return true; };
          },
        };
      },
    };
    const reader = createWindowsImagePathReader({ koffi: fakeKoffi });
    assert.equal(reader(7), image);
    assert.deepEqual(calls.slice(0, 3), [["open", 0x1000, false, 7], ["query", 7], ["close", 7]]);
    assert.equal(reader(404), null, "an unopenable process yields null");
    assert.equal(reader(500), null, "an FFI exception yields null");
    assert.deepEqual(calls.at(-1), ["close", 500], "the handle is closed after an FFI exception");
    assert.equal(reader(0), null);
    assert.equal(reader("12; x"), null);
  });

  it("returns no reader when the FFI cannot be loaded", () => {
    assert.equal(createWindowsImagePathReader({ koffi: { load: () => { throw new Error("no koffi"); } } }), null);
  });
});

describe("PR #1407 follow-up: CodeBuddy Windows focus end to end", () => {
  const stableDir = "C:\\Apps\\CodeBuddy CN";
  const insidersDir = "C:\\Apps\\CodeBuddy CN Insiders";
  const stableExe = `${stableDir}\\CodeBuddy CN.exe`;
  const insidersExe = `${insidersDir}\\CodeBuddy CN Insiders.exe`;
  const files = {
    ...winCodeBuddyFiles(stableDir),
    ...winCodeBuddyFiles(insidersDir, {
      protocol: "codebuddycn-insiders",
      nameShort: "CodeBuddy CN Insiders",
      applicationName: "buddycn-insiders",
    }),
  };
  const stats = {
    ...winCodeBuddyStats(stableDir, 10),
    ...winCodeBuddyStats(insidersDir, 20),
  };

  async function runFocus(entry, imageByPid) {
    const calls = { external: [], terminal: [], logs: [], find: [] };
    const result = focusCodeBuddyIdeTarget({
      shell: {
        openExternal(url) {
          calls.external.push(url);
          return Promise.resolve();
        },
      },
      focusEntry: {
        id: "codebuddy:cb",
        rawSessionId: "abc-123",
        agentId: "codebuddy",
        codebuddyClient: "CodeBuddyIDE",
        ...entry,
      },
      sessionId: "codebuddy:cb",
      requestSource: "dashboard",
      platform: "win32",
      focusLog: (line) => calls.logs.push(line),
      focusTerminalSession: () => {
        calls.terminal.push("terminal");
        return true;
      },
      findApp: (pids) => {
        calls.find.push(pids);
        return findCodeBuddyWindowsApp(pids, {
          readImagePath: (processId) => imageByPid.get(processId) || null,
          fs: makeFs(files, stats),
        });
      },
    });
    await result;
    return calls;
  }

  it("PR #1407 follow-up: finds the right edition from source plus a deep harness after a Clawd restart", async () => {
    const calls = await runFocus(
      { sourcePid: 9001, agentPid: 9002 },
      new Map([[9002, harnessImageFor(stableDir)]])
    );
    assert.deepEqual(calls.external, ["codebuddycn://codebuddy-ide/conversation/open?id=abc-123"]);
    assert.equal(calls.terminal.length, 0);
  });

  it("PR #1407 follow-up: ignores a reused chain-head wrapper that now belongs to another edition", async () => {
    const calls = await runFocus(
      { pidChain: [9003, 9002], sourcePid: 9001, agentPid: 9002 },
      new Map([
        [9003, insidersExe],
        [9001, stableExe],
        [9002, harnessImageFor(stableDir)],
      ])
    );
    assert.deepEqual(calls.external, ["codebuddycn://codebuddy-ide/conversation/open?id=abc-123"]);
    assert.equal(calls.terminal.length, 0);
  });

  it("PR #1407 follow-up: ignores a reused harness PID while the original main process is alive", async () => {
    const calls = await runFocus(
      { pidChain: [9003, 9002], sourcePid: 9001, agentPid: 9002 },
      new Map([
        [9001, stableExe],
        [9002, harnessImageFor(insidersDir)],
      ])
    );
    assert.deepEqual(calls.external, ["codebuddycn://codebuddy-ide/conversation/open?id=abc-123"]);
    assert.equal(calls.terminal.length, 0);
  });
});

describe("PR #1407 follow-up: CodeBuddy macOS focus end to end", () => {
  it("keeps the full chain so the inner Insiders app wins over the outer Stable app", async () => {
    const insidersBundle = "/Applications/CodeBuddy CN Insiders.app";
    const stableBundle = "/Applications/CodeBuddy CN.app";
    const execFile = makeExecFile({
      stdout: [
        psLine(100, `${insidersBundle}/Contents/MacOS/CodeBuddy CN Insiders`),
        psLine(200, `${stableBundle}/Contents/MacOS/CodeBuddy CN`),
        "",
      ].join("\n"),
    });
    const files = {
      ...codeBuddyFiles(insidersBundle, {
        protocol: "codebuddycn-insiders",
        applicationName: "CodeBuddy CN Insiders",
      }),
      ...codeBuddyFiles(stableBundle),
    };
    const stats = {
      ...codeBuddyStats(insidersBundle, 10),
      ...codeBuddyStats(stableBundle, 20),
    };
    const external = [];
    const terminals = [];
    const result = focusCodeBuddyIdeTarget({
      shell: {
        openExternal(url) {
          external.push(url);
          return Promise.resolve();
        },
      },
      focusEntry: {
        id: "codebuddy:cb",
        rawSessionId: "abc-123",
        agentId: "codebuddy",
        codebuddyClient: "CodeBuddyIDE",
        pidChain: [100, 200],
        sourcePid: 200,
        agentPid: 100,
      },
      sessionId: "codebuddy:cb",
      platform: "darwin",
      focusLog: () => {},
      focusTerminalSession: () => {
        terminals.push("terminal");
        return true;
      },
      findApp: (pids) => findCodeBuddyMacApp(pids, { execFile, fs: makeFs(files, stats) }),
    });
    await result;
    assert.deepEqual(external, ["codebuddycn-insiders://codebuddy-ide/conversation/open?id=abc-123"]);
    assert.equal(terminals.length, 0);
  });
});

describe("PR #1407 follow-up: CodeBuddy Windows focus wiring", () => {
  it("PR #1407 follow-up: uses the in-process image reader without spawning PowerShell", () => {
    const script = path.join(__dirname, "helpers", "codebuddy-windows-focus-wiring.js");
    const stdout = execFileSync(process.execPath, [script], { encoding: "utf8", timeout: 60_000 });
    const parsed = JSON.parse(stdout);
    assert.deepEqual(parsed.result, { bundlePath: "C:\\Apps\\CodeBuddy CN", urlScheme: "codebuddycn" });
    assert.equal(parsed.execCalls, 0, "the in-process reader must replace the Get-Process spawn");
    assert.deepEqual(parsed.closeCalls, [4242], "the Win32 handle must be closed");
  });
});

describe("PR #1386 follow-up: CodeBuddy app activation", () => {
  const bundlePath = "/Applications/CodeBuddy CN.app";

  it("submits the verified bundle through /usr/bin/open as one argv", async () => {
    const execFile = makeExecFile({ stdout: "" });
    const result = await openCodeBuddyMacApp(bundlePath, { execFile });
    assert.deepEqual(result, {
      confirmed: false,
      submitted: true,
      reason: "codebuddy-app-activation-submitted",
    });
    assert.deepEqual(execFile.calls.map((call) => [call.bin, call.args]), [
      ["/usr/bin/open", [bundlePath]],
    ]);
  });

  it("reports a failed submission", async () => {
    const result = await openCodeBuddyMacApp(bundlePath, {
      execFile: makeExecFile({ error: new Error("open failed") }),
    });
    assert.deepEqual(result, {
      confirmed: false,
      submitted: false,
      reason: "codebuddy-app-activation-failed",
    });
  });
});

function runCodeBuddyTarget(overrides = {}) {
  const calls = { external: [], open: [], terminal: [], find: [], logs: [] };
  const result = focusCodeBuddyIdeTarget({
    shell: {
      openExternal(url) {
        calls.external.push(url);
        return overrides.openExternal ? overrides.openExternal(url) : Promise.resolve();
      },
    },
    focusEntry: overrides.focusEntry || {
      id: "codebuddy:cb",
      rawSessionId: "abc-123",
      agentId: "codebuddy",
    },
    sessionId: "codebuddy:cb",
    requestSource: "dashboard",
    platform: overrides.platform || "win32",
    focusLog: overrides.focusLog || ((line) => calls.logs.push(line)),
    focusTerminalSession: () => {
      calls.terminal.push("terminal");
      return overrides.terminalResult !== undefined ? overrides.terminalResult : true;
    },
    findApp(pids) {
      calls.find.push(pids);
      if (overrides.findApp) return overrides.findApp(pids);
      return Promise.resolve(
        Object.hasOwn(overrides, "app")
          ? overrides.app
          : { bundlePath: "/Applications/CodeBuddy CN.app", urlScheme: "codebuddycn" }
      );
    },
    ...(overrides.withoutOpenApp ? {} : {
      openApp(bundlePath) {
        calls.open.push(bundlePath);
        if (overrides.openApp) return overrides.openApp(bundlePath);
        return Promise.resolve(
          overrides.openResult || {
            confirmed: false,
            submitted: true,
            reason: "codebuddy-app-activation-submitted",
          }
        );
      },
    }),
  });
  return { calls, result };
}

describe("PR #1386 follow-up: CodeBuddy click dispatch", () => {
  it("requests the conversation deep link when the verified build supports it", async () => {
    const { calls, result } = runCodeBuddyTarget();
    await result;
    assert.deepEqual(calls.external, [
      "codebuddycn://codebuddy-ide/conversation/open?id=abc-123",
    ]);
    assert.equal(calls.open.length, 0);
    assert.equal(calls.terminal.length, 0);
    assert.ok(calls.logs.some((line) => line.includes("branch=codebuddy-conversation reason=opened")));
  });

  it("falls back to app activation when the deep link rejects or throws synchronously", async () => {
    for (const openExternal of [
      () => Promise.reject(new Error("no handler")),
      () => { throw new Error("no handler"); },
    ]) {
      const { calls, result } = runCodeBuddyTarget({ openExternal });
      await result;
      assert.equal(calls.open.length, 1);
      assert.equal(calls.terminal.length, 0);
      assert.ok(calls.logs.some((line) => line.includes("branch=codebuddy-conversation reason=open-failed")));
      assert.ok(calls.logs.some((line) => line.includes("branch=codebuddy-app")));
    }
  });

  it("activates the app when the build has no conversation route", async () => {
    const { calls, result } = runCodeBuddyTarget({
      app: { bundlePath: "/Applications/CodeBuddy CN.app", urlScheme: null },
    });
    await result;
    assert.equal(calls.external.length, 0);
    assert.equal(calls.open.length, 1);
    assert.equal(calls.terminal.length, 0);
  });

  it("never builds a deep link from a default, blank, invalid or missing raw id", async () => {
    for (const rawSessionId of ["default", "", "bad id!", undefined]) {
      const { calls, result } = runCodeBuddyTarget({
        focusEntry: { id: "legal_ID-1", rawSessionId, agentId: "codebuddy" },
      });
      await result;
      assert.equal(calls.external.length, 0, `raw id ${String(rawSessionId)} must not open a URL`);
      assert.equal(calls.open.length, 1);
    }
  });

  it("falls back to the terminal when app activation is not submitted", async () => {
    for (const openApp of [
      () => Promise.resolve({ confirmed: false, submitted: false, reason: "codebuddy-app-activation-failed" }),
      () => Promise.reject(new Error("open failed")),
      () => { throw new Error("open failed"); },
    ]) {
      const { calls, result } = runCodeBuddyTarget({
        app: { bundlePath: "/Applications/CodeBuddy CN.app", urlScheme: null },
        openApp,
      });
      await result;
      assert.equal(calls.terminal.length, 1);
      assert.ok(calls.logs.some((line) => line.includes("branch=codebuddy-terminal-fallback")));
    }
  });

  it("treats submitted:true as success even though confirmed is false", async () => {
    const { calls, result } = runCodeBuddyTarget({
      app: { bundlePath: "/Applications/CodeBuddy CN.app", urlScheme: null },
      openResult: { confirmed: false, submitted: true, reason: "codebuddy-app-activation-submitted" },
    });
    await result;
    assert.equal(calls.terminal.length, 0);
    assert.ok(calls.logs.some((line) => line.includes("branch=codebuddy-app")));
  });

  it("falls back to the terminal when no running CodeBuddy app is found", async () => {
    const { calls, result } = runCodeBuddyTarget({ app: null });
    await result;
    assert.equal(calls.open.length, 0);
    assert.equal(calls.terminal.length, 1);
    assert.ok(calls.logs.some((line) =>
      line.includes("branch=codebuddy-terminal-fallback reason=codebuddy-app-not-found")));
  });

  it("uses window focus directly when no app activation is provided (Windows)", async () => {
    const windowsApp = { bundlePath: "C:\\Programs\\CodeBuddy CN", urlScheme: null };
    const noRoute = runCodeBuddyTarget({ withoutOpenApp: true, app: windowsApp });
    await noRoute.result;
    assert.equal(noRoute.calls.external.length, 0);
    assert.equal(noRoute.calls.terminal.length, 1);
    assert.ok(noRoute.calls.logs.some((line) =>
      line.includes("branch=codebuddy-terminal-fallback reason=codebuddy-app-activation-unavailable")));

    const failedLink = runCodeBuddyTarget({
      withoutOpenApp: true,
      app: { ...windowsApp, urlScheme: "codebuddycn" },
      openExternal: () => Promise.reject(new Error("no handler")),
    });
    await failedLink.result;
    assert.equal(failedLink.calls.external.length, 1);
    assert.equal(failedLink.calls.terminal.length, 1);

    const deepLink = runCodeBuddyTarget({
      withoutOpenApp: true,
      app: { ...windowsApp, urlScheme: "codebuddycn-insiders" },
    });
    await deepLink.result;
    assert.deepEqual(deepLink.calls.external, [
      "codebuddycn-insiders://codebuddy-ide/conversation/open?id=abc-123",
    ]);
    assert.equal(deepLink.calls.terminal.length, 0);
  });

  it("PR #1407 follow-up: queries the agent's ancestors, then source, then the agent", async () => {
    const cases = [
      { name: "agent in the middle", pidChain: [9, 7, 5, 3], sourcePid: 7, agentPid: 5, expected: [3, 7, 5] },
      { name: "agent at the chain head", pidChain: [5, 3, 2], sourcePid: 8, agentPid: 5, expected: [3, 2, 8, 5] },
      { name: "agent at the chain tail", pidChain: [9, 7, 5], sourcePid: 8, agentPid: 5, expected: [8, 5] },
      { name: "agent absent from the chain", pidChain: [9, 7], sourcePid: 8, agentPid: 5, expected: [8, 5] },
      { name: "no agent", pidChain: [9, 7, 9], sourcePid: 7, expected: [9, 7] },
      { name: "source equals agent", pidChain: [5, 3], sourcePid: 5, agentPid: 5, expected: [3, 5] },
      { name: "no pids", pidChain: [9, 7], sourcePid: null, agentPid: null, expected: [9, 7] },
    ];
    for (const { name, expected, ...entry } of cases) {
      const { calls, result } = runCodeBuddyTarget({
        focusEntry: {
          id: "codebuddy:cb",
          rawSessionId: "abc-123",
          agentId: "codebuddy",
          ...entry,
        },
        app: { bundlePath: "/Applications/CodeBuddy CN.app", urlScheme: null },
      });
      await result;
      assert.deepStrictEqual(calls.find[0], expected, name);
    }

    const darwin = runCodeBuddyTarget({
      platform: "darwin",
      focusEntry: {
        id: "codebuddy:cb",
        rawSessionId: "abc-123",
        agentId: "codebuddy",
        pidChain: [9, 7, 5, 3],
        sourcePid: 3,
        agentPid: 5,
      },
      app: { bundlePath: "/Applications/CodeBuddy CN.app", urlScheme: null },
    });
    await darwin.result;
    assert.deepStrictEqual(darwin.calls.find[0], [9, 7, 5, 3], "macOS keeps the full chain");

    for (const pidChain of ["97", {}]) {
      const darwinBadChain = runCodeBuddyTarget({
        platform: "darwin",
        focusEntry: {
          id: "codebuddy:cb",
          rawSessionId: "abc-123",
          agentId: "codebuddy",
          pidChain,
          sourcePid: 8,
          agentPid: 5,
        },
        app: { bundlePath: "/Applications/CodeBuddy CN.app", urlScheme: null },
      });
      await darwinBadChain.result;
      assert.deepStrictEqual(darwinBadChain.calls.find[0], [8, 5], JSON.stringify(pidChain));
    }

    const withoutChain = runCodeBuddyTarget({
      focusEntry: {
        id: "codebuddy:cb",
        rawSessionId: "abc-123",
        agentId: "codebuddy",
        sourcePid: 7,
        agentPid: 5,
      },
      app: { bundlePath: "/Applications/CodeBuddy CN.app", urlScheme: null },
    });
    await withoutChain.result;
    assert.deepStrictEqual(withoutChain.calls.find[0], [7, 5], "sourcePid must be tried before agentPid");
  });

  it("falls back to the terminal when app lookup throws or rejects", async () => {
    for (const findApp of [
      () => { throw new Error("walk failed"); },
      () => Promise.reject(new Error("walk failed")),
    ]) {
      const { calls, result } = runCodeBuddyTarget({ findApp });
      await result;
      assert.equal(calls.terminal.length, 1);
    }
  });

  it("keeps the dispatch unchanged when diagnostic logging throws", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const throwingLog = () => { throw new Error("log write failed"); };
      const deepLink = runCodeBuddyTarget({ focusLog: throwingLog });
      await deepLink.result;
      assert.equal(deepLink.calls.external.length, 1);
      assert.equal(deepLink.calls.open.length, 0);
      assert.equal(deepLink.calls.terminal.length, 0);

      const missingApp = runCodeBuddyTarget({ focusLog: throwingLog, app: null });
      await missingApp.result;
      assert.equal(missingApp.calls.terminal.length, 1);

      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(unhandled.length, 0);
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }
  });

  it("sanitizes newlines out of errors and never leaks an unhandled rejection", async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const deepLink = runCodeBuddyTarget({
        openExternal: () => Promise.reject(new Error("first\nsecond")),
      });
      await deepLink.result;
      const lookup = runCodeBuddyTarget({
        findApp: () => { throw new Error("walk\nfailed"); },
      });
      await lookup.result;
      await new Promise((resolve) => setImmediate(resolve));
      const logs = [...deepLink.calls.logs, ...lookup.calls.logs];
      assert.ok(logs.some((line) => line.includes("error=first second")));
      assert.ok(logs.some((line) => line.includes("error=walk failed")));
      assert.ok(logs.every((line) => !line.includes("\n")));
      assert.equal(unhandled.length, 0);
    } finally {
      process.removeListener("unhandledRejection", onUnhandled);
    }
  });
});

describe("PR #1386 follow-up: main CodeBuddy dispatch wiring", () => {
  function runMainDispatch(platform, overrides = {}) {
    const mainSource = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
    const begin = mainSource.indexOf("function focusDashboardSession(");
    const end = mainSource.indexOf("function hideDashboardSession(", begin);
    assert.ok(begin >= 0 && end > begin);

    const dispatched = [];
    const findApp = () => Promise.resolve(null);
    const findWindowsApp = () => Promise.resolve(null);
    const openApp = () => Promise.resolve({ submitted: true });
    const focusTerminalSession = () => true;
    const app = { bundlePath: "/Applications/CodeBuddy CN.app", urlScheme: "codebuddycn" };
    const verified = [];
    const context = {
      _sessionFocusRuntime: { getAvailability: () => ({ canFocus: true }),
        verify: async entry => { verified.push(entry); return app; } },
      sessions: new Map([["codebuddy:cb", {
        id: "codebuddy:cb",
        agentId: "codebuddy",
        codebuddyClient: "CodeBuddyIDE",
        sourcePid: 12089,
        state: "working",
        ...overrides,
      }]]),
      process: { platform },
      mergeSessionFocusEntry,
      getSessionFocusTarget,
      focusLog: () => {},
      focusTerminalSession,
      focusCodeBuddyIdeTarget: (args) => { dispatched.push(args); return Promise.resolve(); },
      findCodeBuddyMacApp: findApp,
      findCodeBuddyWindowsApp: findWindowsApp,
      openCodeBuddyMacApp: openApp,
      focusCodexThreadTarget: () => { throw new Error("unexpected codex dispatch"); },
      focusDshDesktopTarget: () => { throw new Error("unexpected dsh dispatch"); },
      focusProcessAppWindow: () => { throw new Error("unexpected codex app dispatch"); },
      publishDshFocus: () => false,
      shell: {},
    };
    vm.createContext(context);
    vm.runInContext(mainSource.slice(begin, end), context);
    const returned = context.focusDashboardSession("codebuddy:cb");
    return { returned, dispatched, findApp, findWindowsApp, openApp, focusTerminalSession, app, verified };
  }

  it("calls the handoff helper and returns true synchronously", () => {
    const { returned, dispatched, findApp, openApp, focusTerminalSession } = runMainDispatch("darwin");
    assert.equal(returned, true);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].sessionId, "codebuddy:cb");
    assert.equal(dispatched[0].findApp, findApp);
    assert.equal(dispatched[0].openApp, openApp);
    assert.equal(dispatched[0].focusTerminalSession, focusTerminalSession);
    assert.equal(dispatched[0].requestSource, "dashboard");
    assert.equal(dispatched[0].platform, "darwin");
  });

  it("uses the Windows finder and no app activation on a Windows host", () => {
    const { returned, dispatched, findWindowsApp, focusTerminalSession } = runMainDispatch("win32");
    assert.equal(returned, true);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].findApp, findWindowsApp);
    assert.equal(Object.hasOwn(dispatched[0], "openApp"), false);
    assert.equal(dispatched[0].focusTerminalSession, focusTerminalSession);
    assert.equal(dispatched[0].platform, "win32");
  });
  it("rechecks local app availability for a remote IDE click", async () => {
    for (const platform of ["darwin", "win32"]) {
      const { returned, dispatched, app, verified } = runMainDispatch(platform, {
        sourcePid: null, rawSessionId: "remote-conversation", host: "CVM", profileId: "remote-profile",
      });
      assert.equal(returned, true);
      assert.equal(await dispatched[0].findRunningApp(), app);
      assert.equal(verified.length, 1);
      assert.equal(verified[0].rawSessionId, "remote-conversation");
    }
  });
});

class FakeClassList {
  constructor(element) { this.element = element; }
  add(...names) {
    const set = new Set(this.element.className.split(/\s+/).filter(Boolean));
    for (const name of names) set.add(name);
    this.element.className = [...set].join(" ");
  }
  remove(...names) {
    const drop = new Set(names);
    this.element.className = this.element.className
      .split(/\s+/).filter((name) => name && !drop.has(name)).join(" ");
  }
  toggle(name, force) {
    if (force) this.add(name);
    else this.remove(name);
  }
  contains(name) { return this.element.className.split(/\s+/).includes(name); }
}

class FakeElement {
  constructor(tagName) {
    this.tagName = String(tagName).toUpperCase();
    this.className = "";
    this.classList = new FakeClassList(this);
    this.children = [];
    this.attributes = {};
    this.listeners = new Map();
    this.textContent = "";
    this.disabled = false;
    this.style = {};
  }
  appendChild(child) { this.children.push(child); return child; }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener(name, listener) {
    if (!this.listeners.has(name)) this.listeners.set(name, []);
    this.listeners.get(name).push(listener);
  }
  querySelector() { return null; }
  focus() {}
  select() {}
}

function descendants(root) {
  const out = [];
  for (const child of root.children || []) out.push(child, ...descendants(child));
  return out;
}

function byClass(root, className) {
  return descendants(root).filter((element) =>
    element.classList && element.classList.contains(className));
}

async function flush() {
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
}

async function renderDashboardButtons(session) {
  const elements = new Map(
    ["content", "title", "count", "quickBanner", "quotaSummary"]
      .map((id) => [id, new FakeElement("div")]),
  );
  const document = {
    title: "",
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => ({ textContent: String(text), children: [] }),
    createDocumentFragment: () => new FakeElement("fragment"),
    getElementById: (id) => elements.get(id) || null,
    querySelectorAll: () => [],
    contains: () => true,
  };
  const api = {
    getI18n: async () => ({ lang: "en", translations: { ...i18n.en } }),
    getSnapshot: async () => ({
      sessions: [session],
      groups: [{ host: null, displayHost: null, ids: [session.id] }],
    }),
    getKimiQuotaStatus: async () => null,
    onLangChange: () => {},
    onSessionSnapshot: () => {},
    focusSession: () => {},
    hideSession: async () => ({ status: "ok" }),
    openSessionFolder: async () => ({ status: "ok" }),
    setSessionAlias: async () => ({ status: "ok" }),
    setSessionAutomationOverride: async () => ({ status: "applied" }),
    clearSessionAutomationGrant: async () => ({ status: "applied" }),
    ackCompletion: async () => ({ status: "ok" }),
  };
  const context = vm.createContext({
    window: { dashboardAPI: api },
    document,
    console,
    Intl,
    Date,
    setInterval: () => 1,
    requestAnimationFrame: (callback) => callback(),
  });
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "../src/session-focus-unavailable.js"), "utf8"),
    context
  );
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "../src/language-picker.js"), "utf8"),
    context
  );
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "../src/dashboard-renderer.js"), "utf8"),
    context
  );
  await flush();
  await flush();
  const actions = byClass(elements.get("content"), "actions")[0];
  return descendants(actions).filter((element) => element.tagName === "BUTTON");
}

describe("Remote SSH CodeBuddy IDE navigation", () => {
  const remote = {
    id: "remote:cb", rawSessionId: "remote-conversation", agentId: "codebuddy",
    codebuddyClient: "CodeBuddyIDE", host: "CVM", profileId: "remote-profile",
    state: "working", sourcePid: null,
  };

  it("offers a conversation target on macOS and Windows after confirming a local app", () => {
    for (const osPlatform of ["darwin", "win32"]) {
      const getSessionFocusAvailability = () => ({ canFocus: true });
      assert.deepEqual(getSessionFocusTarget(remote, { osPlatform, getSessionFocusAvailability }), {
        canFocus: true, type: "codebuddy-ide", url: null,
      });
      const snapshot = buildSessionSnapshotEntry(remote.id, remote, {}, {
        focusHostPlatform: osPlatform, resolveAgentDisplayName: () => "CodeBuddy",
        getSessionFocusAvailability,
      });
      assert.equal(snapshot.canFocus, true);
      assert.equal(snapshot.focusTarget.type, "codebuddy-ide");
      assert.equal(getDirectSendFocusTarget(remote, { osPlatform }).canFocus, false);
    }
  });

  it("keeps the remote IDE action disabled until the local app has been verified", async () => {
    for (const osPlatform of ["darwin", "win32"]) {
      const pending = getSessionFocusTarget(remote, { osPlatform });
      assert.equal(pending.canFocus, false);
      assert.equal(pending.reason, "local-frontend-unconfirmed");
      const missing = buildSessionSnapshotEntry(remote.id, remote, {}, {
        focusHostPlatform: osPlatform,
        getSessionFocusAvailability: () => ({ canFocus: false, reason: "local-frontend-codebuddy-not-found" }),
      });
      assert.equal(missing.canFocus, false);
      assert.equal(missing.focusUnavailableReason, "local-frontend-codebuddy-not-found");
      const buttons = await renderDashboardButtons(missing);
      assert.equal(buttons.length, 1);
      assert.equal(buttons[0].disabled, true);
      assert.equal(buttons[0].title, i18n.en.sessionFocusCodeBuddyNotFound);
    }
  });

  it("keeps CLI, WSL, invalid IDs and unsupported hosts out of the remote exception", () => {
    for (const overrides of [
      { codebuddyClient: "CLI" }, { codebuddyClient: null }, { rawSessionId: "default" }, { rawSessionId: "DEFAULT" },
      { rawSessionId: "bad?id=other" }, { rawSessionId: null }, { headless: true },
      { wslDistro: "Ubuntu" }, { host: "wsl:Ubuntu" }, { platform: "webui" },
    ]) assert.equal(getSessionFocusTarget({ ...remote, ...overrides }, { osPlatform: "darwin" }).canFocus, false);
    assert.equal(getSessionFocusTarget(remote, { osPlatform: "linux" }).canFocus, false);
  });

  it("discovers a local app instead of looking up remote process numbers", async () => {
    const calls = [];
    await focusCodeBuddyIdeTarget({
      focusEntry: { ...remote, sourcePid: 12345, agentPid: 23456, pidChain: [34567] },
      platform: "darwin",
      findApp() { throw new Error("remote PIDs must not be queried"); },
      findRunningApp(...args) { assert.deepEqual(args, []); return { bundlePath: "/Applications/CodeBuddy CN Insiders.app", urlScheme: "codebuddycn-insiders" }; },
      shell: { openExternal: async url => calls.push(url) },
      focusTerminalSession() { throw new Error("no remote terminal fallback"); },
    });
    assert.deepEqual(calls, ["codebuddycn-insiders://codebuddy-ide/conversation/open?id=remote-conversation"]);
  });

  it("failed or ambiguous remote targets never activate an arbitrary app or terminal", async () => {
    for (const app of [null, { ambiguous: true }, { bundlePath: "/Applications/CodeBuddy CN.app", urlScheme: null },
      { bundlePath: "/Applications/CodeBuddy CN.app", urlScheme: "codebuddycn" }]) {
      const terminal = [], activation = [], logs = [];
      await focusCodeBuddyIdeTarget({
        focusEntry: { ...remote, sourcePid: 12345 }, platform: "darwin",
        findRunningApp: async () => app,
        shell: { openExternal: async () => { throw new Error("route failed"); } },
        openApp: async (...args) => { activation.push(args); return { submitted: true }; },
        focusTerminalSession: (...args) => terminal.push(args), focusLog: line => logs.push(line),
      });
      assert.deepEqual(terminal, []);
      assert.deepEqual(activation, []);
      assert.ok(logs.some(line => line.includes("branch=none")));
    }
  });
});

describe("Remote SSH local CodeBuddy app discovery", () => {
  const stable = "/Applications/CodeBuddy CN.app";
  const insiders = "/Applications/CodeBuddy CN Insiders.app";
  const files = { ...codeBuddyFiles(stable), ...codeBuddyFiles(insiders, { protocol: "codebuddycn-insiders" }) };
  const stats = { ...codeBuddyStats(stable), ...codeBuddyStats(insiders) };

  it("finds the one running verified macOS build and ignores helper and unrelated images", async () => {
    const execFile = makeExecFile({ stdout: [
      psLine(20, insiders + "/Contents/MacOS/Electron"),
      psLine(21, insiders + "/Contents/Frameworks/Helper.app/Contents/MacOS/Helper"),
      psLine(22, "/Applications/Other.app/Contents/MacOS/Other"),
    ].join("\n") });
    const app = await findRunningCodeBuddyMacApp({ execFile, fs: makeFs(files, stats) });
    assert.deepEqual(app, { bundlePath: insiders, urlScheme: "codebuddycn-insiders" });
    assert.ok(execFile.calls[0].args.includes("-axo"));
  });

  it("recognizes WorkBuddy Code by product metadata, not the macOS bundle name", async () => {
    const renamed = "/Applications/WorkBuddy Code.app";
    const other = "/Applications/WorkBuddy.app";
    const fs = makeFs({
      ...codeBuddyFiles(renamed, { protocol: "codebuddy", applicationName: "buddy" }),
      ...codeBuddyFiles(other, { protocol: "workbuddy", applicationName: "WorkBuddy" }),
      ...files,
    }, { ...codeBuddyStats(renamed), ...codeBuddyStats(other), ...stats });
    const images = [psLine(10, other + "/Contents/MacOS/Electron"),
      psLine(11, insiders + "/Contents/Frameworks/Helper.app/Contents/MacOS/Helper")];
    const discover = () => findRunningCodeBuddyMacApp({ fs, execFile: makeExecFile({ stdout: images.join("\n") }) });
    assert.equal(await discover(), null);
    images.push(psLine(12, renamed + "/Contents/MacOS/Electron"));
    assert.deepEqual(await discover(), { bundlePath: renamed, urlScheme: "codebuddy" });
    images.push(psLine(13, stable + "/Contents/MacOS/Electron"));
    assert.deepEqual(await discover(), { ambiguous: true });
  });

  it("recognizes the exact renamed Windows executable and deduplicates its launcher", async () => {
    const dir = "C:\\Program Files\\WorkBuddy Code";
    const other = "C:\\Program Files\\WorkBuddy";
    const fs = makeFs({ ...winCodeBuddyFiles(dir, { protocol: "codebuddy", applicationName: "buddy" }),
      ...winCodeBuddyFiles(other, { protocol: "workbuddy", nameShort: "WorkBuddy", applicationName: "workbuddy" }) },
      { ...winCodeBuddyStats(dir), ...winCodeBuddyStats(other) });
    const images = [dir + "\\WorkBuddy.exe", dir + "\\WorkBuddy Code Helper.exe", other + "\\WorkBuddy Code.exe"];
    const discover = () => findRunningCodeBuddyWindowsApp({ fs, readProcessIds: () => images.map((_, i) => i + 10),
      readImagePath: pid => images[pid - 10] });
    assert.equal(await discover(), null);
    images.push(dir + "\\WorkBuddy Code.exe", dir + "\\WORKBUDDY CODE.EXE");
    assert.deepEqual(await discover(), { bundlePath: dir, urlScheme: "codebuddy" });
  });

  it("finds the split Electron main route locally and remotely and rechecks it after updates", async () => {
    const bundlePath = "/Applications/CodeBuddy Split.app";
    const out = bundlePath + "/Contents/Resources/app/out";
    const launcher = out + "/mainImpl.js";
    const route = out + "/vs/code/electron-main/main.js";
    const files = codeBuddyFiles(bundlePath, { protocol: "codebuddycn-insiders", route: 'await import("./mainImpl.js")' });
    files[launcher] = 'await import("./vs/code/electron-main/main.js")';
    files[route] = 'const route = "/conversation/open"';
    const stats = { ...codeBuddyStats(bundlePath), [launcher]: 1, [route]: 1 };
    const fs = makeFs(files, stats);
    const execFile = makeExecFile({ stdout: psLine(20, bundlePath + "/Contents/MacOS/Electron") });
    const expected = { bundlePath, urlScheme: "codebuddycn-insiders" };
    assert.deepEqual(await findCodeBuddyMacApp([20], { execFile, fs }), expected);
    assert.deepEqual(await findRunningCodeBuddyMacApp({ execFile, fs }), expected);
    assert.equal(fs.reads.filter(file => file === route).length, 1);
    files[route] = "no conversation route";
    stats[route]++;
    assert.equal(await findRunningCodeBuddyMacApp({ execFile, fs }), null);
    files[route] = 'const route = "/conversation/open"';
    stats[route]++;
    assert.deepEqual(await findRunningCodeBuddyMacApp({ execFile, fs }), expected);
    files[launcher] = 'await import("./different.js")';
    stats[launcher]++;
    assert.equal(await findRunningCodeBuddyMacApp({ execFile, fs }), null, "a stale split bundle is not evidence");
  });

  it("refuses to select an edition if two running builds support the route", async () => {
    const execFile = makeExecFile({ stdout: [psLine(20, stable + "/Contents/MacOS/Electron"), psLine(30, insiders + "/Contents/MacOS/Electron")].join("\n") });
    assert.deepEqual(await findRunningCodeBuddyMacApp({ execFile, fs: makeFs(files, stats) }), { ambiguous: true });
  });

  it("ignores an unverified product or a build with no conversation route", async () => {
    const execFile = makeExecFile({ stdout: psLine(20, stable + "/Contents/MacOS/Electron") });
    const noRoute = codeBuddyFiles(stable, { route: "no route" });
    assert.equal(await findRunningCodeBuddyMacApp({ execFile, fs: makeFs(noRoute, codeBuddyStats(stable, 998)) }), null);
  });

  it("PR #1454 follow-up: reports incomplete Windows readers as a query error", async () => {
    await assert.rejects(findRunningCodeBuddyWindowsApp({ readProcessIds: null }), /unavailable/);
    await assert.rejects(findRunningCodeBuddyWindowsApp({ readProcessIds: () => null, readImagePath: () => null }), /unavailable/);
    await assert.rejects(findRunningCodeBuddyWindowsApp({
      readProcessIds: () => new Array(16385).fill(1), readImagePath: () => null,
    }), /too large/);
  });

  it("native Windows availability still rejects ambiguous editions", async () => {
    const dir = path.win32.join("C:\\", "CodeBuddy CN"), other = path.win32.join("C:\\", "CodeBuddy CN Insiders");
    const files = { ...winCodeBuddyFiles(dir), ...winCodeBuddyFiles(other, { protocol: "codebuddycn-insiders" }) };
    const stats = { ...winCodeBuddyStats(dir), ...winCodeBuddyStats(other) };
    assert.deepEqual(await findRunningCodeBuddyWindowsApp({ fs: makeFs(files, stats),
      readProcessIds: () => [20, 21], readImagePath: processId => path.win32.join(processId === 20 ? dir : other, "CodeBuddy.exe") }), { ambiguous: true });
  });

  it("enumerates Windows PIDs in-process with a bounded uint32 buffer", () => {
    const reader = createWindowsProcessIdReader({ koffi: { load: () => ({ func: signature => {
      assert.ok(signature.includes("K32EnumProcesses"));
      return (pids, bytes, needed) => { assert.equal(bytes, 16384 * 4); pids.set([0, 20, 30]); needed[0] = 12; return true; };
    } }) } });
    assert.deepEqual(reader(), [20, 30]);
  });

  it("rejects a truncated or failed Windows native enumeration", () => {
    for (const enumerate of [() => false, (_pids, bytes, needed) => { needed[0] = bytes; return true; }, () => { throw new Error("query failed"); }]) {
      const reader = createWindowsProcessIdReader({ koffi: { load: () => ({ func: () => enumerate }) } });
      assert.equal(reader(), null);
    }
    assert.equal(createWindowsProcessIdReader({ koffi: { load: () => { throw new Error("no native reader"); } } }), null);
  });

  it("PR #1454 follow-up: reports process discovery failures as query errors", async () => {
    const execFile = makeExecFile({ error: new Error("failed"), stdout: psLine(20, stable + "/Contents/MacOS/Electron") });
    await assert.rejects(findRunningCodeBuddyMacApp({ execFile, fs: makeFs(files, stats) }), /failed/);
    await assert.rejects(findRunningCodeBuddyWindowsApp({ readProcessIds: () => { throw new Error("unavailable"); }, readImagePath: () => null }), /unavailable/);
    const controller = new AbortController();
    controller.abort();
    assert.equal(await findRunningCodeBuddyWindowsApp({
      readProcessIds: () => { throw new Error("should not run"); }, readImagePath: () => null, signal: controller.signal,
    }), null);
  });
});

describe("PR #1386 follow-up: Dashboard CodeBuddy label", () => {
  it("labels the codebuddy-ide action with the Open CodeBuddy copy", async () => {
    const buttons = await renderDashboardButtons({
      id: "cb",
      agentId: "codebuddy",
      displayTitle: "CodeBuddy conversation",
      canFocus: true,
      focusTarget: { type: "codebuddy-ide", url: null },
      badge: "working",
      updatedAt: Date.now(),
    });
    assert.equal(buttons[0].textContent, i18n.en.dashboardOpenCodeBuddy);
  });

  it("keeps the terminal copy for a terminal target", async () => {
    const buttons = await renderDashboardButtons({
      id: "cb-terminal",
      agentId: "codebuddy",
      displayTitle: "CodeBuddy terminal",
      canFocus: true,
      focusTarget: { type: "terminal", url: null },
      badge: "idle",
      updatedAt: Date.now(),
    });
    assert.equal(buttons[0].textContent, i18n.en.dashboardJumpTerminal);
  });
});
