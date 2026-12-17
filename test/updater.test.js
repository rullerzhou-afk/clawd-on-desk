const { describe, it, beforeEach, mock } = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { AUTO_START_ARG } = require("../hooks/auto-start");
const { createHttpError, HttpExecutor, newError } = require(require.resolve("builder-util-runtime", {
  paths: [path.dirname(require.resolve("electron-updater"))],
}));

let initUpdater = require("../src/updater");

it("allows ten minutes for git-source dependency installation", () => {
  assert.strictEqual(initUpdater.__test.DEPENDENCY_INSTALL_TIMEOUT_MS, 10 * 60 * 1000);
});

it("classifies stable update error codes from codes, HTTP status, phase, and confirmed releases", () => {
  const classify = initUpdater.__test.classifyUpdateError;
  assert.equal(classify(Object.assign(new Error("offline"), { code: "ENETUNREACH" })), "NETWORK_OFFLINE");
  assert.equal(classify(Object.assign(new Error("dns"), { code: "ENOTFOUND" })), "DNS_FAILED");
  assert.equal(classify(Object.assign(new Error("slow"), { code: "ETIMEDOUT" })), "CONNECTION_TIMEOUT");
  assert.equal(classify(Object.assign(new Error("rate"), { statusCode: 429 })), "GITHUB_RATE_LIMIT");
  assert.equal(classify(new Error("fetch failed"), { phase: "git-fetch", mode: "git" }), "GIT_FETCH_FAILED");
  assert.equal(classify(new Error("checksum mismatch"), { phase: "integrity" }), "INTEGRITY_FAILED");
  assert.equal(classify(new Error("Cannot find latest.yml (404)"), {
    phase: "availability-check",
    releaseConfirmed: true,
  }), "NO_COMPATIBLE_ASSET");
  assert.equal(classify(Object.assign(
    new Error("ZIP file is missing even though metadata contains sha512: example"),
    { code: "ERR_UPDATER_ZIP_FILE_NOT_FOUND" }
  ), { phase: "integrity" }), "NO_COMPATIBLE_ASSET");
  assert.equal(classify(Object.assign(
    new Error("No compatible update files were provided"),
    { code: "ERR_UPDATER_NO_FILES_PROVIDED" }
  )), "NO_COMPATIBLE_ASSET");
  assert.equal(initUpdater.__test.isUpdate404Error(new Error("Cannot find latest-mac.yml (404)")), true);
});

function makeGatewayTimeoutError() {
  return Object.assign(new Error([
    "504",
    'method: GET url: https://example.test/releases/download/v9.9.9/latest.yml',
    '<html><body><h1>504 Gateway Time-out</h1></body></html>',
    'Headers: { "x-github-request-id": "F404:EXAMPLE" }',
  ].join("\n")), { code: "HTTP_ERROR_504", statusCode: 504 });
}

it("reports a gateway timeout whose response headers contain 404 as a service error", () => {
  const err = makeGatewayTimeoutError();
  assert.equal(initUpdater.__test.isUpdate404Error(err), false);
  assert.equal(initUpdater.__test.classifyUpdateError(err, {
    phase: "availability-check", mode: "packaged", releaseConfirmed: true,
  }), "HTTP_SERVICE_ERROR");
});

it("uses structured HTTP status before missing-channel text", () => {
  for (const fields of [
    { statusCode: 504 },
    { status: "503" },
    { response: { status: 502 } },
    { code: "HTTP_ERROR_504" },
  ]) {
    const err = Object.assign(new Error("Cannot find latest.yml (404)"), fields);
    assert.equal(initUpdater.__test.isUpdate404Error(err), false, JSON.stringify(fields));
    assert.equal(initUpdater.__test.classifyUpdateError(err, {
      releaseConfirmed: true,
    }), "HTTP_SERVICE_ERROR", JSON.stringify(fields));
  }
});

it("does not infer missing updater metadata from 404 in diagnostic data", () => {
  for (const message of [
    'Request failed\nHeaders: { "x-github-request-id": "F404:EXAMPLE" }',
    "Request failed for https://example.test/404/latest.yml",
    "Request failed\n<html><h1>404 Not Found</h1></html>",
    "Request failed\nCannot find latest.yml (404)",
  ]) {
    const err = new Error(message);
    assert.equal(initUpdater.__test.isUpdate404Error(err), false, message);
    assert.notEqual(initUpdater.__test.classifyUpdateError(err, {
      releaseConfirmed: true,
    }), "NO_COMPATIBLE_ASSET", message);
  }
});

it("keeps genuine HTTP 404 and explicit missing-channel errors compatible", () => {
  for (const err of [
    Object.assign(new Error("Not Found"), { statusCode: 404 }),
    Object.assign(new Error("Not Found"), { status: "404" }),
    Object.assign(new Error("Not Found"), { response: { status: 404 } }),
    Object.assign(new Error("Not Found"), { code: "HTTP_ERROR_404" }),
    Object.assign(new Error("Missing channel"), { code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" }),
    new Error("404 Not Found"),
    new Error("HTTP 404: Not Found"),
    new Error("Cannot find latest.yml (404)"),
    new Error("Cannot find latest-mac.yml (404)"),
  ]) {
    assert.equal(initUpdater.__test.isUpdate404Error(err), true, err.message);
    assert.equal(initUpdater.__test.classifyUpdateError(err, {
      releaseConfirmed: true,
    }), "NO_COMPATIBLE_ASSET", err.message);
  }
});

// doDownload is internal to electron-updater's dependency; if this helper fails,
// recheck its download error format against getUpdateHttpStatus.
function makeDownloadError(statusCode, statusMessage) {
  const executor = new class extends HttpExecutor {
    createRequest(_options, callback) {
      callback({ statusCode, statusMessage });
      return {
        on() { return this; },
        end() {},
        setTimeout() {},
        abort() {},
      };
    }
  }();
  let error;
  // builder-util-runtime HttpExecutor.doDownload creates the real error before any file IO.
  executor.doDownload({
    hostname: "github.com",
    path: "/example/clawd/releases/download/v1.0.0/Clawd.exe",
  }, { callback: (err) => { error = err; } }, 0);
  assert.ok(error instanceof Error);
  return error;
}

// Production embeds e.stack; tests use the error header without stack frames so checkout
// paths containing "offline", "timeout", or "proxy" cannot affect keyword checks.
function makeLatestVersionError(err) {
  const url = "https://github.com/example/clawd/releases/latest";
  // electron-updater GitHubProvider.getLatestTagName ("Unable to find latest version on GitHub ...").
  return newError(`Unable to find latest version on GitHub (${url}), please ensure a production release exists: ${err.name}: ${err.message}`,
    "ERR_UPDATER_LATEST_VERSION_NOT_FOUND");
}

function makeReleaseFeedError(err, feedXml = "<feed/>") {
  // electron-updater GitHubProvider.getLatestVersion ("Cannot parse releases feed: ...").
  return newError(`Cannot parse releases feed: ${err.name}: ${err.message},\nXML:\n${feedXml}`,
    "ERR_UPDATER_INVALID_RELEASE_FEED");
}

describe("dependency HTTP update errors", () => {
  const availabilityMeta = { phase: "availability-check", releaseConfirmed: true };
  const downloadMeta = { phase: "download", releaseConfirmed: true };

  it("recognizes a real download 404 as a missing compatible asset", () => {
    const err = makeDownloadError(404, "Not Found");
    assert.equal(initUpdater.__test.isUpdate404Error(err), true);
    assert.equal(initUpdater.__test.classifyUpdateError(err, downloadMeta), "NO_COMPATIBLE_ASSET");
  });

  it("classifies a real download 504 Gateway Timeout as a service error", () => {
    const err = makeDownloadError(504, "Gateway Timeout");
    assert.equal(initUpdater.__test.classifyUpdateError(err, downloadMeta), "HTTP_SERVICE_ERROR");
  });

  it("keeps a real GitHub download 403 as a download failure", () => {
    const err = makeDownloadError(403, "Forbidden");
    assert.equal(initUpdater.__test.classifyUpdateError(err, downloadMeta), "DOWNLOAD_FAILED");
  });

  it("prioritizes HttpError 504 over Gateway Timeout and keep-alive timeout text", () => {
    const err = createHttpError({
      statusCode: 504, statusMessage: "Gateway Timeout", headers: { "keep-alive": "timeout=5" },
    });
    assert.equal(initUpdater.__test.classifyUpdateError(err, availabilityMeta), "HTTP_SERVICE_ERROR");
  });

  it("prioritizes HttpError 429 over keep-alive timeout text", () => {
    const err = createHttpError({
      statusCode: 429, statusMessage: "Too Many Requests", headers: { "keep-alive": "timeout=5" },
    });
    assert.equal(initUpdater.__test.classifyUpdateError(err, availabilityMeta), "GITHUB_RATE_LIMIT");
  });

  it("recovers HTTP 504 through both GitHubProvider wrappers", () => {
    const inner = createHttpError({ statusCode: 504, statusMessage: "Gateway Time-out", headers: {} });
    const err = makeReleaseFeedError(makeLatestVersionError(inner),
      "<feed><entry>offline proxy timeout download</entry></feed>");
    assert.equal(initUpdater.__test.classifyUpdateError(err, availabilityMeta), "HTTP_SERVICE_ERROR");
  });

  it("recovers HTTP 404 through both GitHubProvider wrappers", () => {
    const inner = createHttpError({ statusCode: 404, statusMessage: "Not Found", headers: {} });
    const err = makeReleaseFeedError(makeLatestVersionError(inner));
    assert.equal(initUpdater.__test.isUpdate404Error(err), true);
    assert.equal(initUpdater.__test.classifyUpdateError(err, availabilityMeta), "NO_COMPATIBLE_ASSET");
  });

  it("recovers HTTP 503 from the latest-version wrapper alone", () => {
    const inner = createHttpError({ statusCode: 503, statusMessage: "Service Unavailable", headers: {} });
    const err = makeLatestVersionError(inner);
    assert.equal(initUpdater.__test.classifyUpdateError(err, availabilityMeta), "HTTP_SERVICE_ERROR");
  });

  it("ignores offline and HttpError text in feed XML around a DNS failure", () => {
    const err = makeReleaseFeedError(makeLatestVersionError(new Error("getaddrinfo ENOTFOUND github.com")),
      "<feed><entry>offline HttpError: 404</entry></feed>");
    assert.equal(initUpdater.__test.isUpdate404Error(err), false);
    assert.equal(initUpdater.__test.classifyUpdateError(err, availabilityMeta), "DNS_FAILED");
  });

  it("ignores a download status appearing only on the second line", () => {
    const err = new Error(`Request failed\n${makeDownloadError(404, "Not Found").message}`);
    assert.equal(initUpdater.__test.isUpdate404Error(err), false);
  });

  it("ignores a wrapped HttpError appearing only on the second line", () => {
    const inner = createHttpError({ statusCode: 404, statusMessage: "Not Found", headers: {} });
    const err = newError(`Cannot parse releases feed\n: ${inner.name}: ${inner.message}`,
      "ERR_UPDATER_INVALID_RELEASE_FEED");
    assert.equal(initUpdater.__test.isUpdate404Error(err), false);
  });

  it("ignores quoted HttpError text inside a wrapped SyntaxError", () => {
    const inner = new SyntaxError(`Unexpected token 'H', "HttpError: 404" is not valid JSON`);
    const err = makeReleaseFeedError(makeLatestVersionError(inner));
    assert.equal(initUpdater.__test.isUpdate404Error(err), false);
    assert.equal(initUpdater.__test.classifyUpdateError(err, availabilityMeta), "UNKNOWN");
  });

  it("ignores quoted wrapped HttpError text inside a wrapped SyntaxError", () => {
    const inner = new SyntaxError(`Unexpected token 'x', "x: HttpError: 404" is not valid JSON`);
    const err = makeReleaseFeedError(makeLatestVersionError(inner));
    assert.equal(initUpdater.__test.isUpdate404Error(err), false);
    assert.equal(initUpdater.__test.classifyUpdateError(err, availabilityMeta), "UNKNOWN");
  });

  it("ignores quoted wrapped HttpError text inside an invalid version", () => {
    // electron-updater AppUpdater.isUpdateAvailable uses this message for an invalid version.
    const err = newError(
      'This file could not be downloaded, or the latest version (from update server) '
        + 'does not have a valid semver version: "x: HttpError: 404"',
      "ERR_UPDATER_INVALID_VERSION"
    );
    assert.equal(initUpdater.__test.isUpdate404Error(err), false);
    assert.equal(initUpdater.__test.classifyUpdateError(err, availabilityMeta), "DOWNLOAD_FAILED");
  });

  it("recovers wrapped HTTP 503 with an empty reason phrase", () => {
    const inner = createHttpError({ statusCode: 503, statusMessage: "", headers: {} });
    const err = makeReleaseFeedError(makeLatestVersionError(inner));
    assert.equal(initUpdater.__test.classifyUpdateError(err, availabilityMeta), "HTTP_SERVICE_ERROR");
  });

  it("keeps HTTP 408 Request Timeout classified as a timeout", () => {
    const err = createHttpError({ statusCode: 408, statusMessage: "Request Timeout", headers: {} });
    assert.equal(initUpdater.__test.classifyUpdateError(err, availabilityMeta), "CONNECTION_TIMEOUT");
  });

  it("keeps download 408 Request Timeout classified as a timeout", () => {
    const err = makeDownloadError(408, "Request Timeout");
    assert.equal(initUpdater.__test.classifyUpdateError(err, downloadMeta), "CONNECTION_TIMEOUT");
  });

  it("keeps HTTP 407 Proxy Authentication Required classified as a proxy error", () => {
    const err = createHttpError({
      statusCode: 407, statusMessage: "Proxy Authentication Required", headers: {},
    });
    assert.equal(initUpdater.__test.classifyUpdateError(err, availabilityMeta), "TLS_OR_PROXY");
  });

  it("prioritizes Forbidden by proxy over the GitHub 403 rate-limit rule", () => {
    const err = createHttpError({
      statusCode: 403, statusMessage: "Forbidden by proxy", headers: {},
    }, "method: GET url: https://github.com/example/clawd/releases/download/v1.0.0/latest.yml");
    assert.equal(initUpdater.__test.classifyUpdateError(err, availabilityMeta), "TLS_OR_PROXY");
  });

  it("keeps download 410 Gone classified as a download failure", () => {
    const err = makeDownloadError(410, "Gone");
    assert.equal(initUpdater.__test.classifyUpdateError(err, downloadMeta), "DOWNLOAD_FAILED");
  });

  it("classifies a GitHub check-stage 403 as rate limiting without rate text", () => {
    const err = createHttpError({ statusCode: 403, statusMessage: "Forbidden", headers: {} },
      { url: "https://github.com/example/clawd/releases/latest" });
    assert.equal(initUpdater.__test.classifyUpdateError(err, availabilityMeta), "GITHUB_RATE_LIMIT");
  });

  it("recognizes a wrapped HttpError even when the outer error has no updater code", () => {
    const inner = createHttpError({ statusCode: 503, statusMessage: "Service Unavailable", headers: {} });
    const err = new Error(makeLatestVersionError(inner).message);
    assert.equal(initUpdater.__test.classifyUpdateError(err, availabilityMeta), "HTTP_SERVICE_ERROR");
  });
});

it("redacts credentials and URL queries and bounds copied update details", () => {
  const sanitize = initUpdater.__test.sanitizeUpdateErrorDetail;
  const secret = "super-secret-value";
  const output = sanitize([
    "Authorization: Bearer abc123",
    "Cookie: session=abc123",
    `token=${secret}`,
    "GITHUB_TOKEN=ghp_SUPERSECRET",
    "OPENAI_API_KEY=sk-supersecret",
    "AWS_SECRET_ACCESS_KEY=aws-supersecret",
    '"company_api_token": "quoted secret with spaces"',
    "customCredential='single quoted credential'",
    "raw provider token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ",
    "remote=https://alice:password123@example.test/repo.git",
    "proxy=socks5://bob:p@ssword@proxy.example.test:1080",
    "`https://carol:backtick-password@example.test/private?token=hidden#fragment`",
    '`company_api_token="backticked secret phrase"`',
    "https://example.test/releases/latest?token=abc123#private",
    "x".repeat(20_000),
  ].join("\n"));
  assert.doesNotMatch(
    output,
    /Bearer abc123|session=abc123|super-secret-value|ghp_SUPERSECRET|sk-supersecret|aws-supersecret|quoted secret with spaces|single quoted credential|backticked secret phrase|ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ|alice|password123|bob|p@ssword|carol|backtick-password|\?token=|#private|#fragment/
  );
  assert.match(output, /\[REDACTED\]/);
  assert.match(output, /GITHUB_TOKEN=\[REDACTED\]/);
  assert.match(output, /OPENAI_API_KEY=\[REDACTED\]/);
  assert.match(output, /AWS_SECRET_ACCESS_KEY=\[REDACTED\]/);
  assert.match(output, /company_api_token=\[REDACTED\]/);
  assert.match(output, /customCredential=\[REDACTED\]/);
  assert.match(output, /https:\/\/\[REDACTED\]@example\.test\/repo\.git/);
  assert.match(output, /socks5:\/\/\[REDACTED\]@proxy\.example\.test:1080/);
  assert.match(output, /https:\/\/example\.test\/releases\/latest/);
  assert.ok(output.length <= initUpdater.__test.UPDATE_ERROR_DETAIL_MAX_LENGTH);
  assert.match(output, /truncated/);
});

it("sanitizes punctuation-heavy diagnostics without pathological backtracking", { timeout: 250 }, () => {
  const sanitize = initUpdater.__test.sanitizeUpdateErrorDetail;
  for (const input of ["a-".repeat(10_000), "a.".repeat(10_000)]) {
    const output = sanitize(input);
    assert.ok(output.length <= initUpdater.__test.UPDATE_ERROR_DETAIL_MAX_LENGTH);
    assert.match(output, /truncated/);
  }
});

function makeCtx(overrides = {}) {
  return {
    doNotDisturb: false,
    miniMode: false,
    rebuildAllMenus() {},
    updateLog() {},
    t: (k) => k,
    showUpdateBubble() {},
    hideUpdateBubble() {},
    setUpdateVisualState() {},
    applyState() {},
    resolveDisplayState: () => "idle",
    ...overrides,
  };
}

function makeDeps(overrides = {}) {
  const app = {
    isPackaged: true,
    getVersion: () => "0.5.10",
    relaunch() {},
    exit() {},
  };
  return {
    app,
    platform: "win32",
    dialog: {
      showMessageBox: async () => ({ response: 1 }),
    },
    shell: {
      openExternal() {},
    },
    Notification: class {
      constructor() {}
      show() {}
    },
    httpsGetImpl: null,
    execFileImpl: null,
    fsImpl: null,
    autoUpdaterFactory: () => ({
      autoDownload: false,
      autoInstallOnAppQuit: true,
      on() {},
      checkForUpdates: async () => null,
      quitAndInstall() {},
      downloadUpdate() {},
    }),
    ...overrides,
  };
}

function makeLatestReleaseResponse(release) {
  return (options, cb) => {
    const res = {
      statusCode: 200,
      on(event, handler) {
        if (event === "data") handler(Buffer.from(JSON.stringify(release)));
        if (event === "end") handler();
        return this;
      },
    };
    cb(res);
    return { on() { return this; }, setTimeout() {} };
  };
}

function makePendingReleaseResponse(queue) {
  return (options, cb) => {
    queue.push((release) => {
      const res = {
        statusCode: 200,
        on(event, handler) {
          if (event === "data") handler(Buffer.from(JSON.stringify(release)));
          if (event === "end") handler();
          return this;
        },
      };
      cb(res);
    });
    return { on() { return this; }, setTimeout() {} };
  };
}

describe("Linux package update routing", () => {
  function externalFixture({ marker = "deb", env = {}, context = {}, openExternal } = {}) {
    const bubbles = [];
    const opened = [];
    let factoryCalls = 0;
    const ctx = makeCtx({
      showUpdateBubble: async (payload) => { bubbles.push(payload); return { action: "primary", source: "user" }; },
      ...context,
    });
    const updater = initUpdater(ctx, makeDeps({
      platform: "linux", resourcesPath: "/opt/Clawd/resources", env,
      fsImpl: { existsSync: () => false, readFileSync: () => marker },
      shell: { openExternal: async (url) => { opened.push(url); if (openExternal) await openExternal(url); } },
      httpsGetImpl: makeLatestReleaseResponse({ tag_name: "v1.4.0", html_url: "https://untrusted.invalid" }),
      autoUpdaterFactory: () => { factoryCalls++; throw new Error("Unexpected updater construction"); },
    }));
    return { ctx, updater, bubbles, opened, factoryCalls: () => factoryCalls };
  }

  it("deb startup, manual/About, and tray checks only open the fixed APT guide and remain retryable", async () => {
    const f = externalFixture({ env: { APPIMAGE: "/foreign.AppImage", APPDIR: "/tmp/foreign" } });
    f.updater.setupAutoUpdater();
    await f.updater.checkForUpdates(true);
    assert.equal(f.factoryCalls(), 0);
    assert.deepEqual(f.opened, ["https://apt.clawdondesk.com/"]);
    const available = f.bubbles.find((b) => b.mode === "available");
    assert.equal(available.actions[0].label, "Update with APT");
    assert.match(available.message, /quit Clawd/);
    assert.equal(f.updater.getUpdateCheckSnapshot().state, "available");
    assert.equal(f.updater.getPendingUpdateVersion(), "v1.4.0");
    assert.equal(f.updater.getUpdateMenuItem().enabled, true);
    await f.updater.getUpdateMenuItem().click();
    assert.equal(f.opened.length, 2);
    assert.equal(f.factoryCalls(), 0);
    assert.ok(!f.bubbles.some((b) => ["ready", "downloading", "success"].includes(b.mode)));
  });

  it("deb scheduler primary uses APT and silent mode defers the same prompt", async () => {
    const f = externalFixture({ context: { doNotDisturb: true } });
    f.updater.setupAutoUpdater();
    await f.updater.handlePendingVersion("v1.4.0", { tag_name: "v1.4.0" });
    assert.equal(f.bubbles.length, 0);
    f.ctx.doNotDisturb = false;
    await f.updater.onSilentModeExit();
    // onSilentModeExit starts a deferred async prompt without returning it.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.bubbles.filter((b) => b.mode === "available").length, 1);
    assert.equal(f.bubbles[0].actions[0].label, "Update with APT");
    assert.equal(f.opened.length, 1);
    assert.equal(f.factoryCalls(), 0);
  });

  it("a browser-open error releases the active check for retry", async () => {
    const f = externalFixture({ openExternal: async () => { throw new Error("No browser"); } });
    await f.updater.checkForUpdates({ trigger: "manual", intent: "download" });
    assert.equal(f.updater.getUpdateMenuItem().enabled, true);
    assert.equal(f.factoryCalls(), 0);
    assert.equal(f.updater.getPendingUpdateVersion(), "v1.4.0");
  });

  it("unknown Linux formats never guess DebUpdater or an inherited AppImage", async () => {
    const f = externalFixture({ marker: "rpm", env: { APPIMAGE: "/other.AppImage", APPDIR: "/tmp/other" } });
    f.updater.setupAutoUpdater();
    await f.updater.checkForUpdates(true);
    assert.deepEqual(f.opened, ["https://github.com/rullerzhou-afk/clawd-on-desk/releases/latest"]);
    assert.equal(f.factoryCalls(), 0);
    assert.equal(f.bubbles.find((b) => b.mode === "available").actions[0].label, "Open Downloads");
  });

  it("verified AppImage keeps download and install-on-quit, even if a deb marker leaked into the mount", async () => {
    const events = {};
    const selected = [];
    let downloads = 0;
    const autoUpdater = {
      on: (event, callback) => { events[event] = callback; },
      checkForUpdates: async () => { await events["update-available"]({ version: "1.4.0" }); },
      downloadUpdate: () => { downloads++; },
    };
    const updater = initUpdater(makeCtx({ showUpdateBubble: async () => "primary" }), makeDeps({
      platform: "linux", resourcesPath: "/tmp/.mount_Clawd/resources",
      env: { APPIMAGE: "/home/me/Clawd.AppImage", APPDIR: "/tmp/.mount_Clawd" },
      fsImpl: { existsSync: () => false, readFileSync: () => "deb" },
      autoUpdaterFactory: (options) => { selected.push(options.format); return autoUpdater; },
      httpsGetImpl: makeLatestReleaseResponse({ tag_name: "v1.4.0" }),
    }));
    updater.setupAutoUpdater();
    await updater.checkForUpdates(true);
    assert.deepEqual(selected, ["appimage"]);
    assert.equal(downloads, 1);
    assert.equal(autoUpdater.autoInstallOnAppQuit, true);
  });
});

function makeHttpResponse({ statusCode, headers = {}, body = "" }) {
  return {
    statusCode,
    headers,
    on(event, handler) {
      if (event === "data" && body) {
        process.nextTick(() => handler(Buffer.from(body)));
      }
      if (event === "end") process.nextTick(() => handler());
      return this;
    },
    resume() {},
  };
}

function makeSequencedHttpsGet(responses, requests = []) {
  const queue = [...responses];
  return (options, cb) => {
    requests.push(`${options.hostname}${options.path}`);
    const next = queue.shift();
    if (next instanceof Error) {
      return {
        on(event, handler) {
          if (event === "error") process.nextTick(() => handler(next));
          return this;
        },
        setTimeout() {},
      };
    }
    cb(makeHttpResponse(next));
    return { on() { return this; }, setTimeout() {} };
  };
}

describe("updater visual flow", () => {
  beforeEach(() => {
    mock.restoreAll();
    delete require.cache[require.resolve("../src/updater")];
    initUpdater = require("../src/updater");
  });

  it("shows checking state and up-to-date bubble when latest version matches", async () => {
    const visualStates = [];
    const bubbles = [];
    const applied = [];
    let overlayState = null;
    const ctx = makeCtx({
      setUpdateVisualState: (state) => {
        visualStates.push(state);
        overlayState = state;
      },
      applyState: (state, svgOverride) => applied.push({ state, svgOverride }),
      resolveDisplayState: () => overlayState === "checking" ? "thinking" : (overlayState ? "notification" : "idle"),
      getSvgOverride: (state) => state === "thinking" ? "clawd-working-debugger.svg" : null,
      showUpdateBubble: (payload) => bubbles.push(payload),
    });
    const updater = initUpdater(ctx, makeDeps({
      httpsGetImpl: (options, cb) => {
        const res = {
          statusCode: 200,
          on(event, handler) {
            if (event === "data") handler(Buffer.from(JSON.stringify({ tag_name: "v0.5.10" })));
            if (event === "end") handler();
            return this;
          },
        };
        cb(res);
        return { on() { return this; }, setTimeout() {} };
      },
    }));

    await updater.checkForUpdates(true);

    assert.deepStrictEqual(visualStates, ["checking", null]);
    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking", "up-to-date"]);
    assert.ok(
      applied.some((entry) => entry.state === "thinking" && entry.svgOverride === "clawd-working-debugger.svg")
    );
  });

  it("does not assume a clawd-specific checking override when the current theme has none", async () => {
    const visualStates = [];
    const bubbles = [];
    const applied = [];
    let overlayState = null;
    const ctx = makeCtx({
      setUpdateVisualState: (state) => {
        visualStates.push(state);
        overlayState = state;
      },
      applyState: (state, svgOverride) => applied.push({ state, svgOverride }),
      resolveDisplayState: () => overlayState === "checking" ? "thinking" : (overlayState ? "notification" : "idle"),
      getSvgOverride: () => null,
      showUpdateBubble: (payload) => bubbles.push(payload),
    });
    const updater = initUpdater(ctx, makeDeps({
      httpsGetImpl: (options, cb) => {
        const res = {
          statusCode: 200,
          on(event, handler) {
            if (event === "data") handler(Buffer.from(JSON.stringify({ tag_name: "v0.5.10" })));
            if (event === "end") handler();
            return this;
          },
        };
        cb(res);
        return { on() { return this; }, setTimeout() {} };
      },
    }));

    await updater.checkForUpdates(true);

    assert.deepStrictEqual(visualStates, ["checking", null]);
    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking", "up-to-date"]);
    assert.ok(
      applied.some((entry) => entry.state === "thinking" && entry.svgOverride == null)
    );
  });

  it("switches to available -> notification when a newer packaged release is found", async () => {
    const visualStates = [];
    const bubbles = [];
    const applied = [];
    let overlayState = null;
    const handlers = {};
    const ctx = makeCtx({
      setUpdateVisualState: (state) => {
        visualStates.push(state);
        overlayState = state;
      },
      applyState: (state, svgOverride) => applied.push({ state, svgOverride }),
      resolveDisplayState: () => {
        if (overlayState === "checking") return "thinking";
        if (overlayState === "available") return "notification";
        return overlayState || "idle";
      },
      getSvgOverride: (state) => state === "thinking" ? "clawd-working-debugger.svg" : null,
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        if (payload.mode === "available") return "later";
        return payload.defaultAction || null;
      },
    });
    const updater = initUpdater(ctx, makeDeps({
      autoUpdaterFactory: () => ({
        autoDownload: false,
        autoInstallOnAppQuit: true,
        on(event, handler) { handlers[event] = handler; },
        checkForUpdates: async () => ({ updateInfo: { version: "0.5.11" } }),
        quitAndInstall() {},
        downloadUpdate() {},
      }),
      httpsGetImpl: (options, cb) => {
        const res = {
          statusCode: 200,
          on(event, handler) {
            if (event === "data") handler(Buffer.from(JSON.stringify({ tag_name: "v0.5.11" })));
            if (event === "end") handler();
            return this;
          },
        };
        cb(res);
        return { on() { return this; }, setTimeout() {} };
      },
    }));

    updater.setupAutoUpdater();
    await updater.checkForUpdates(true);
    await handlers["update-available"]({ version: "0.5.11" });

    assert.deepStrictEqual(visualStates, ["checking", "available", null]);
    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking", "available"]);
    assert.ok(applied.some((entry) => entry.state === "thinking" && entry.svgOverride === "clawd-working-debugger.svg"));
    assert.ok(applied.some((entry) => entry.state === "notification" && entry.svgOverride == null));
  });

  it("does not let a repeated check replace a pending available-update flow", async () => {
    const handlers = {};
    let releaseLookups = 0;
    let updaterChecks = 0;
    let resolveAvailable;
    const availableResult = new Promise((resolve) => { resolveAvailable = resolve; });
    const updater = initUpdater(makeCtx({
      showUpdateBubble: (payload) => {
        if (payload.mode === "available") return availableResult;
        return payload.defaultAction || null;
      },
    }), makeDeps({
      autoUpdaterFactory: () => ({
        autoDownload: false,
        autoInstallOnAppQuit: true,
        on(event, handler) { handlers[event] = handler; },
        checkForUpdates: async () => {
          updaterChecks += 1;
          return { updateInfo: { version: "0.5.11" } };
        },
        quitAndInstall() {},
        downloadUpdate() {},
      }),
      httpsGetImpl: (options, cb) => {
        releaseLookups += 1;
        return makeLatestReleaseResponse({ tag_name: "v0.5.11" })(options, cb);
      },
    }));

    updater.setupAutoUpdater();
    await updater.checkForUpdates(true);
    const prompt = handlers["update-available"]({ version: "0.5.11" });
    await Promise.resolve();

    assert.equal(updater.getUpdateCheckSnapshot().state, "available");
    assert.equal(updater.getUpdateMenuItem().enabled, false);
    const repeated = await updater.checkForUpdates(true);
    assert.equal(repeated.state, "available");
    assert.equal(releaseLookups, 1);
    assert.equal(updaterChecks, 1);

    resolveAvailable("later");
    await prompt;
    assert.equal(updater.getUpdateCheckSnapshot().state, "idle");
  });

  it("does not flash available overlay for non-manual checks during mini mode", async () => {
    const visualStates = [];
    const bubbles = [];
    const handlers = {};
    let hideCount = 0;
    let overlayState = null;
    const ctx = makeCtx({
      miniMode: true,
      setUpdateVisualState: (state) => {
        visualStates.push(state);
        overlayState = state;
      },
      resolveDisplayState: () => overlayState === "checking" ? "thinking" : (overlayState || "idle"),
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        return payload.defaultAction || null;
      },
      hideUpdateBubble: () => { hideCount += 1; },
    });
    const updater = initUpdater(ctx, makeDeps({
      autoUpdaterFactory: () => ({
        autoDownload: false,
        autoInstallOnAppQuit: true,
        on(event, handler) { handlers[event] = handler; },
        checkForUpdates: async () => ({ updateInfo: { version: "0.5.11" } }),
        quitAndInstall() {},
        downloadUpdate() {},
      }),
      httpsGetImpl: (options, cb) => {
        const res = {
          statusCode: 200,
          on(event, handler) {
            if (event === "data") handler(Buffer.from(JSON.stringify({ tag_name: "v0.5.11" })));
            if (event === "end") handler();
            return this;
          },
        };
        cb(res);
        return { on() { return this; }, setTimeout() {} };
      },
    }));

    updater.setupAutoUpdater();
    await updater.checkForUpdates(false);
    await handlers["update-available"]({ version: "0.5.11" });

    assert.deepStrictEqual(visualStates, ["checking", null]);
    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking"]);
    assert.strictEqual(hideCount, 1);
  });

  it("rebuilds git-mode menus after silent available check returns to idle", async () => {
    const visualStates = [];
    const bubbles = [];
    const menuLabels = [];
    let hideCount = 0;
    let overlayState = null;
    let updater;
    const ctx = makeCtx({
      miniMode: true,
      rebuildAllMenus: () => {
        if (updater) menuLabels.push(updater.getUpdateMenuLabel());
      },
      setUpdateVisualState: (state) => {
        visualStates.push(state);
        overlayState = state;
      },
      resolveDisplayState: () => overlayState === "checking" ? "thinking" : (overlayState || "idle"),
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        return payload.defaultAction || null;
      },
      hideUpdateBubble: () => { hideCount += 1; },
    });
    const stdoutByArgs = new Map([
      ["rev-parse --abbrev-ref HEAD", "main"],
      ["fetch origin main", ""],
      ["rev-parse HEAD", "aaaaaaaa"],
      ["rev-parse origin/main", "bbbbbbbb"],
      ["show origin/main:package.json", JSON.stringify({ version: "0.5.11" })],
    ]);
    updater = initUpdater(ctx, makeDeps({
      app: {
        isPackaged: false,
        getVersion: () => "0.5.10",
        relaunch() {},
        exit() {},
      },
      fsImpl: {
        statSync: () => ({ isDirectory: () => true }),
      },
      execFileImpl: (_cmd, args, _options, cb) => {
        const key = args.join(" ");
        process.nextTick(() => cb(null, stdoutByArgs.get(key) || ""));
      },
    }));

    await updater.checkForUpdates(false);

    assert.deepStrictEqual(visualStates, ["checking", null]);
    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking"]);
    assert.strictEqual(hideCount, 1);
    assert.strictEqual(menuLabels[menuLabels.length - 1], "Check for Updates");
  });

  it("shows error state and detail bubble when GitHub API check fails", async () => {
    const visualStates = [];
    const appliedStates = [];
    const bubbles = [];
    const requests = [];
    const ctx = makeCtx({
      setUpdateVisualState: (state) => visualStates.push(state),
      applyState: (state) => appliedStates.push(state),
      showUpdateBubble: (payload) => bubbles.push(payload),
    });
    const updater = initUpdater(ctx, makeDeps({
      httpsGetImpl: makeSequencedHttpsGet([new Error("network down")], requests),
    }));

    await updater.checkForUpdates(true);

    assert.deepStrictEqual(visualStates, ["checking", null]);
    assert.ok(appliedStates.includes("error"));
    assert.deepStrictEqual(requests, [
      "api.github.com/repos/rullerzhou-afk/clawd-on-desk/releases/latest",
    ]);
    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking", "error"]);
    assert.match(bubbles[1].detail, /Code: NETWORK_OFFLINE/);
    assert.match(bubbles[1].detail, /network down/);
    assert.deepStrictEqual(bubbles[1].actions.map((action) => action.id), ["copy-error", "dismiss"]);
    assert.match(bubbles[1].copyText, /NETWORK_OFFLINE/);
    assert.equal(updater.getUpdateCheckSnapshot().error.code, "NETWORK_OFFLINE");
  });

  it("falls back to releases/latest redirect when GitHub API is rate-limited", async () => {
    const bubbles = [];
    const requests = [];
    const ctx = makeCtx({
      showUpdateBubble: (payload) => bubbles.push(payload),
    });
    const updater = initUpdater(ctx, makeDeps({
      httpsGetImpl: makeSequencedHttpsGet([
        {
          statusCode: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-limit": "60",
          },
          body: JSON.stringify({ message: "API rate limit exceeded" }),
        },
        {
          statusCode: 302,
          headers: {
            location: "https://github.com/rullerzhou-afk/clawd-on-desk/releases/tag/v0.5.10",
          },
        },
      ], requests),
    }));

    await updater.checkForUpdates(true);

    assert.deepStrictEqual(requests, [
      "api.github.com/repos/rullerzhou-afk/clawd-on-desk/releases/latest",
      "github.com/rullerzhou-afk/clawd-on-desk/releases/latest",
    ]);
    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking", "up-to-date"]);
  });

  it("reports rate limiting when GitHub API and redirect fallback both return 403", async () => {
    const bubbles = [];
    const requests = [];
    const updater = initUpdater(makeCtx({
      showUpdateBubble: (payload) => bubbles.push(payload),
    }), makeDeps({
      httpsGetImpl: makeSequencedHttpsGet([
        {
          statusCode: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "60" },
          body: JSON.stringify({ message: "API rate limit exceeded" }),
        },
        { statusCode: 403, body: "Forbidden" },
      ], requests),
    }));

    const snapshot = await updater.checkForUpdates(true);

    assert.deepStrictEqual(requests, [
      "api.github.com/repos/rullerzhou-afk/clawd-on-desk/releases/latest",
      "github.com/rullerzhou-afk/clawd-on-desk/releases/latest",
    ]);
    assert.equal(snapshot.state, "error");
    assert.equal(snapshot.error.code, "GITHUB_RATE_LIMIT");
    assert.equal(snapshot.error.phase, "release-lookup");
    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking", "error"]);
  });

  it("continues into electron-updater when redirect fallback finds a newer version", async () => {
    const bubbles = [];
    const requests = [];
    const handlers = {};
    let updateChecks = 0;
    const ctx = makeCtx({
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        if (payload.mode === "available") return "later";
        return payload.defaultAction || null;
      },
    });
    const updater = initUpdater(ctx, makeDeps({
      autoUpdaterFactory: () => ({
        autoDownload: false,
        autoInstallOnAppQuit: true,
        on(event, handler) { handlers[event] = handler; },
        checkForUpdates: async () => {
          updateChecks += 1;
          return { updateInfo: { version: "0.5.11" } };
        },
        quitAndInstall() {},
        downloadUpdate() {},
      }),
      httpsGetImpl: makeSequencedHttpsGet([
        {
          statusCode: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "60" },
          body: JSON.stringify({ message: "API rate limit exceeded" }),
        },
        {
          statusCode: 302,
          headers: {
            location: "https://github.com/rullerzhou-afk/clawd-on-desk/releases/tag/v0.5.11",
          },
        },
      ], requests),
    }));

    updater.setupAutoUpdater();
    await updater.checkForUpdates(true);
    await handlers["update-available"]({ version: "0.5.11" });

    assert.strictEqual(updateChecks, 1);
    assert.deepStrictEqual(requests, [
      "api.github.com/repos/rullerzhou-afk/clawd-on-desk/releases/latest",
      "github.com/rullerzhou-afk/clawd-on-desk/releases/latest",
    ]);
    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking", "available"]);
  });

  it("shows an error when the GitHub API and redirect fallback both fail", async () => {
    const bubbles = [];
    const requests = [];
    const ctx = makeCtx({
      showUpdateBubble: (payload) => bubbles.push(payload),
    });
    const updater = initUpdater(ctx, makeDeps({
      httpsGetImpl: makeSequencedHttpsGet([
        {
          statusCode: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "60" },
          body: JSON.stringify({ message: "API rate limit exceeded" }),
        },
        {
          statusCode: 200,
          headers: {},
          body: "<html>no redirect</html>",
        },
      ], requests),
    }));

    await updater.checkForUpdates(true);

    assert.deepStrictEqual(requests, [
      "api.github.com/repos/rullerzhou-afk/clawd-on-desk/releases/latest",
      "github.com/rullerzhou-afk/clawd-on-desk/releases/latest",
    ]);
    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking", "error"]);
    assert.match(bubbles[1].detail, /GitHub releases redirect returned 200/);
  });

  it("reports a service error when GitHub API and redirect fallback both return 503", async () => {
    const bubbles = [];
    const requests = [];
    const updater = initUpdater(makeCtx({
      showUpdateBubble: (payload) => bubbles.push(payload),
    }), makeDeps({
      httpsGetImpl: makeSequencedHttpsGet([
        { statusCode: 503, body: "Service Unavailable" },
        { statusCode: 503, body: "Service Unavailable" },
      ], requests),
    }));

    const snapshot = await updater.checkForUpdates(true);

    assert.deepStrictEqual(requests, [
      "api.github.com/repos/rullerzhou-afk/clawd-on-desk/releases/latest",
      "github.com/rullerzhou-afk/clawd-on-desk/releases/latest",
    ]);
    assert.equal(snapshot.state, "error");
    assert.equal(snapshot.error.phase, "release-lookup");
    assert.equal(snapshot.error.code, "HTTP_SERVICE_ERROR");
    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking", "error"]);
    assert.match(bubbles[1].detail, /Code: HTTP_SERVICE_ERROR/);
  });

  it("does not fallback when GitHub reports that no releases exist", async () => {
    const bubbles = [];
    const requests = [];
    const ctx = makeCtx({
      showUpdateBubble: (payload) => bubbles.push(payload),
    });
    const updater = initUpdater(ctx, makeDeps({
      httpsGetImpl: makeSequencedHttpsGet([
        { statusCode: 404, headers: {} },
      ], requests),
    }));

    await updater.checkForUpdates(true);

    assert.deepStrictEqual(requests, [
      "api.github.com/repos/rullerzhou-afk/clawd-on-desk/releases/latest",
    ]);
    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking", "error"]);
    assert.match(bubbles[1].detail, /Code: UNKNOWN/);
    assert.match(bubbles[1].detail, /No releases found/);
  });

  it("reports a confirmed newer release with missing updater metadata as no compatible asset", async () => {
    const bubbles = [];
    const updater = initUpdater(makeCtx({
      showUpdateBubble: (payload) => bubbles.push(payload),
    }), makeDeps({
      autoUpdaterFactory: () => ({
        autoDownload: false,
        autoInstallOnAppQuit: true,
        on() {},
        checkForUpdates: async () => {
          const err = new Error("Cannot find latest.yml (404)");
          err.code = "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND";
          throw err;
        },
        quitAndInstall() {},
        downloadUpdate() {},
      }),
      httpsGetImpl: makeLatestReleaseResponse({ tag_name: "v0.5.11" }),
    }));

    const snapshot = await updater.checkForUpdates(true);

    assert.equal(snapshot.state, "error");
    assert.equal(snapshot.error.code, "NO_COMPATIBLE_ASSET");
    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking", "error"]);
    assert.match(bubbles[1].detail, /NO_COMPATIBLE_ASSET/);
  });

  for (const emitError of [false, true]) {
    it(`shows a service error for a confirmed release's HTTP 504${emitError ? " emitted before rejection" : " rejection"}`, async () => {
      const bubbles = [];
      const handlers = {};
      const updater = initUpdater(makeCtx({
        showUpdateBubble: (payload) => bubbles.push(payload),
      }), makeDeps({
        autoUpdaterFactory: () => ({
          on(event, handler) { handlers[event] = handler; },
          async checkForUpdates() {
            const err = makeGatewayTimeoutError();
            if (emitError) await handlers.error(err);
            throw err;
          },
        }),
        httpsGetImpl: makeLatestReleaseResponse({ tag_name: "v0.5.11" }),
      }));
      updater.setupAutoUpdater();

      const snapshot = await updater.checkForUpdates(true);

      assert.equal(snapshot.state, "error");
      assert.equal(snapshot.error.code, "HTTP_SERVICE_ERROR");
      assert.equal(snapshot.error.phase, "availability-check");
      assert.match(snapshot.error.message, /temporary server error/);
      assert.match(snapshot.error.copyText, /HTTP Status: 504/);
      assert.match(snapshot.error.copyText, /HTTP_ERROR_504/);
      assert.equal(bubbles[0].mode, "checking");
      assert.ok(bubbles.length >= 2);
      for (const bubble of bubbles.slice(1)) {
        assert.equal(bubble.mode, "error");
        assert.match(bubble.detail, /HTTP_SERVICE_ERROR/);
        assert.doesNotMatch(bubble.detail, /NO_COMPATIBLE_ASSET/);
      }
    });
  }

  it("shows a real error bubble when packaged download fails after user starts it", async () => {
    const bubbles = [];
    const handlers = {};
    const ctx = makeCtx({
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        if (payload.mode === "available") return "primary";
        if (payload.mode === "error") return "dismiss";
        return payload.defaultAction || null;
      },
    });
    const updater = initUpdater(ctx, makeDeps({
      platform: "win32",
      autoUpdaterFactory: () => ({
        autoDownload: false,
        autoInstallOnAppQuit: true,
        on(event, handler) { handlers[event] = handler; },
        checkForUpdates: async () => ({ updateInfo: { version: "0.5.11" } }),
        quitAndInstall() {},
        downloadUpdate() {
          return Promise.resolve().then(() => handlers.error(new Error("download exploded")));
        },
      }),
      httpsGetImpl: (options, cb) => {
        const res = {
          statusCode: 200,
          on(event, handler) {
            if (event === "data") handler(Buffer.from(JSON.stringify({ tag_name: "v0.5.11" })));
            if (event === "end") handler();
            return this;
          },
        };
        cb(res);
        return { on() { return this; }, setTimeout() {} };
      },
    }));

    updater.setupAutoUpdater();
    await updater.checkForUpdates(true);
    await handlers["update-available"]({ version: "0.5.11" });
    await Promise.resolve();
    await Promise.resolve();

    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking", "available", "downloading", "error"]);
    assert.match(bubbles[3].detail, /download exploded/);
  });

  it("reports a real download 404 in the error bubble and snapshot after the user starts downloading", async () => {
    const bubbles = [];
    const handlers = {};
    const downloadError = makeDownloadError(404, "Not Found");
    const updater = initUpdater(makeCtx({
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        if (payload.mode === "available") return "primary";
        return payload.defaultAction || null;
      },
    }), makeDeps({
      autoUpdaterFactory: () => ({
        on(event, handler) { handlers[event] = handler; },
        checkForUpdates: async () => ({ updateInfo: { version: "0.5.11" } }),
        downloadUpdate() {
          return Promise.resolve().then(() => handlers.error(downloadError));
        },
      }),
      httpsGetImpl: makeLatestReleaseResponse({ tag_name: "v0.5.11" }),
    }));

    updater.setupAutoUpdater();
    await updater.checkForUpdates(true);
    await handlers["update-available"]({ version: "0.5.11" });
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), [
      "checking", "available", "downloading", "error",
    ]);
    const snapshot = updater.getUpdateCheckSnapshot();
    assert.equal(snapshot.state, "error");
    assert.equal(snapshot.error.phase, "download");
    assert.equal(snapshot.error.code, "NO_COMPATIBLE_ASSET");
    assert.match(bubbles[3].detail, /Code: NO_COMPATIBLE_ASSET/);
  });

  it("keeps confirmed-release context when a packaged download fails with 404", async () => {
    const bubbles = [];
    const handlers = {};
    const updater = initUpdater(makeCtx({
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        if (payload.mode === "available") return "primary";
        return payload.defaultAction || null;
      },
    }), makeDeps({
      platform: "win32",
      autoUpdaterFactory: () => ({
        autoDownload: false,
        autoInstallOnAppQuit: true,
        on(event, handler) { handlers[event] = handler; },
        checkForUpdates: async () => ({ updateInfo: { version: "0.5.11" } }),
        quitAndInstall() {},
        downloadUpdate() {
          return Promise.resolve().then(() => {
            const err = new Error("Cannot find latest.yml (404)");
            err.code = "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND";
            return handlers.error(err);
          });
        },
      }),
      httpsGetImpl: makeLatestReleaseResponse({ tag_name: "v0.5.11" }),
    }));

    updater.setupAutoUpdater();
    await updater.checkForUpdates(true);
    await handlers["update-available"]({ version: "0.5.11" });
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), [
      "checking",
      "available",
      "downloading",
      "error",
    ]);
    assert.equal(updater.getUpdateCheckSnapshot().state, "error");
    assert.equal(updater.getUpdateCheckSnapshot().error.code, "NO_COMPATIBLE_ASSET");
  });

  it("prompts x64 Windows-on-ARM users to download the native ARM64 installer", async () => {
    const bubbles = [];
    const openedUrls = [];
    let autoUpdateChecks = 0;
    const ctx = makeCtx({
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        if (payload.mode === "available") return "primary";
        if (payload.mode === "ready") return "dismiss";
        return payload.defaultAction || null;
      },
    });
    const updater = initUpdater(ctx, makeDeps({
      platform: "win32",
      arch: "x64",
      app: {
        isPackaged: true,
        runningUnderARM64Translation: true,
        getVersion: () => "0.6.1",
        relaunch() {},
        exit() {},
      },
      shell: {
        openExternal(url) {
          openedUrls.push(url);
        },
      },
      autoUpdaterFactory: () => ({
        autoDownload: false,
        autoInstallOnAppQuit: true,
        on() {},
        checkForUpdates: async () => {
          autoUpdateChecks += 1;
          return null;
        },
        quitAndInstall() {},
        downloadUpdate() {},
      }),
      httpsGetImpl: makeLatestReleaseResponse({
        tag_name: "v0.6.1",
        assets: [
          {
            name: "Clawd-on-Desk-Setup-0.6.1-x64.exe",
            browser_download_url: "https://example.invalid/x64.exe",
          },
          {
            name: "Clawd-on-Desk-Setup-0.6.1-arm64.exe",
            browser_download_url: "https://example.invalid/arm64.exe",
          },
        ],
      }),
    }));

    const snapshot = await updater.checkForUpdates(true);
    assert.equal(snapshot.state, "available");
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking", "available", "ready"]);
    assert.match(bubbles[1].title, /ARM64/);
    assert.match(bubbles[1].message, /native Windows ARM64 installer/i);
    assert.match(bubbles[1].message, /Clawd v0\.6\.1/);
    assert.doesNotMatch(bubbles[1].message, /vv0\.6\.1/);
    assert.strictEqual(openedUrls[0], "https://example.invalid/arm64.exe");
    assert.strictEqual(autoUpdateChecks, 0);
  });

  it("does not advertise an older ARM64 release to a newer x64-on-ARM build", async () => {
    const bubbles = [];
    const openedUrls = [];
    const updater = initUpdater(makeCtx({
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        return payload.defaultAction || null;
      },
    }), makeDeps({
      platform: "win32",
      arch: "x64",
      app: {
        isPackaged: true,
        runningUnderARM64Translation: true,
        getVersion: () => "0.6.2",
        relaunch() {},
        exit() {},
      },
      shell: {
        openExternal(url) { openedUrls.push(url); },
      },
      httpsGetImpl: makeLatestReleaseResponse({
        tag_name: "v0.6.1",
        assets: [{
          name: "Clawd-on-Desk-Setup-0.6.1-arm64.exe",
          browser_download_url: "https://example.invalid/arm64.exe",
        }],
      }),
    }));

    const snapshot = await updater.checkForUpdates(true);
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(snapshot.state, "up-to-date");
    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking", "up-to-date"]);
    assert.deepStrictEqual(openedUrls, []);
  });

  it("falls back to normal up-to-date handling when no ARM64 installer asset exists", async () => {
    const bubbles = [];
    const ctx = makeCtx({
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        return payload.defaultAction || null;
      },
    });
    const updater = initUpdater(ctx, makeDeps({
      platform: "win32",
      arch: "x64",
      app: {
        isPackaged: true,
        runningUnderARM64Translation: true,
        getVersion: () => "0.6.1",
        relaunch() {},
        exit() {},
      },
      httpsGetImpl: makeLatestReleaseResponse({
        tag_name: "v0.6.1",
        assets: [
          {
            name: "Clawd-on-Desk-Setup-0.6.1-x64.exe",
            browser_download_url: "https://example.invalid/x64.exe",
          },
        ],
      }),
    }));

    await updater.checkForUpdates(true);

    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking", "up-to-date"]);
  });

  it("lets Windows-on-ARM64 fall back to the normal updater when redirect fallback has no asset metadata", async () => {
    const bubbles = [];
    const requests = [];
    const openedUrls = [];
    const ctx = makeCtx({
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        return payload.defaultAction || null;
      },
    });
    const updater = initUpdater(ctx, makeDeps({
      platform: "win32",
      arch: "x64",
      app: {
        isPackaged: true,
        runningUnderARM64Translation: true,
        getVersion: () => "0.6.1",
        relaunch() {},
        exit() {},
      },
      shell: {
        openExternal(url) {
          openedUrls.push(url);
        },
      },
      httpsGetImpl: makeSequencedHttpsGet([
        {
          statusCode: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "60" },
          body: JSON.stringify({ message: "API rate limit exceeded" }),
        },
        {
          statusCode: 302,
          headers: {
            location: "https://github.com/rullerzhou-afk/clawd-on-desk/releases/tag/v0.6.1",
          },
        },
      ], requests),
    }));

    await updater.checkForUpdates(true);

    assert.deepStrictEqual(requests, [
      "api.github.com/repos/rullerzhou-afk/clawd-on-desk/releases/latest",
      "github.com/rullerzhou-afk/clawd-on-desk/releases/latest",
    ]);
    assert.deepStrictEqual(openedUrls, []);
    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking", "up-to-date"]);
  });

  it("lets Windows-on-ARM64 use the normal updater for newer redirect fallback releases without asset metadata", async () => {
    const bubbles = [];
    const requests = [];
    const openedUrls = [];
    let updateChecks = 0;
    const ctx = makeCtx({
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        return payload.defaultAction || null;
      },
    });
    const updater = initUpdater(ctx, makeDeps({
      platform: "win32",
      arch: "x64",
      app: {
        isPackaged: true,
        runningUnderARM64Translation: true,
        getVersion: () => "0.6.0",
        relaunch() {},
        exit() {},
      },
      shell: {
        openExternal(url) {
          openedUrls.push(url);
        },
      },
      autoUpdaterFactory: () => ({
        autoDownload: false,
        autoInstallOnAppQuit: true,
        on() {},
        checkForUpdates: async () => {
          updateChecks += 1;
          return { updateInfo: { version: "0.6.1" } };
        },
        quitAndInstall() {},
        downloadUpdate() {},
      }),
      httpsGetImpl: makeSequencedHttpsGet([
        {
          statusCode: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-limit": "60" },
          body: JSON.stringify({ message: "API rate limit exceeded" }),
        },
        {
          statusCode: 302,
          headers: {
            location: "https://github.com/rullerzhou-afk/clawd-on-desk/releases/tag/v0.6.1",
          },
        },
      ], requests),
    }));

    await updater.checkForUpdates(true);

    assert.strictEqual(updateChecks, 1);
    assert.deepStrictEqual(requests, [
      "api.github.com/repos/rullerzhou-afk/clawd-on-desk/releases/latest",
      "github.com/rullerzhou-afk/clawd-on-desk/releases/latest",
    ]);
    assert.deepStrictEqual(openedUrls, []);
    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking"]);
  });

  it("auto-prompts translated x64 Windows-on-ARM users during updater setup", async () => {
    const bubbles = [];
    const ctx = makeCtx({
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        return "later";
      },
    });
    const updater = initUpdater(ctx, makeDeps({
      platform: "win32",
      arch: "x64",
      app: {
        isPackaged: true,
        runningUnderARM64Translation: true,
        getVersion: () => "0.6.1",
        relaunch() {},
        exit() {},
      },
      httpsGetImpl: makeLatestReleaseResponse({
        tag_name: "v0.6.1",
        assets: [
          {
            name: "Clawd-on-Desk-Setup-0.6.1-arm64.exe",
            browser_download_url: "https://example.invalid/arm64.exe",
          },
        ],
      }),
    }));

    updater.setupAutoUpdater();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["available"]);
  });

  it("does not let the startup ARM64 prompt overwrite an active manual update check", async () => {
    const bubbles = [];
    const pendingResponses = [];
    const ctx = makeCtx({
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        return payload.defaultAction || null;
      },
    });
    const updater = initUpdater(ctx, makeDeps({
      platform: "win32",
      arch: "x64",
      app: {
        isPackaged: true,
        runningUnderARM64Translation: true,
        getVersion: () => "0.6.1",
        relaunch() {},
        exit() {},
      },
      httpsGetImpl: makePendingReleaseResponse(pendingResponses),
    }));

    updater.setupAutoUpdater();
    await Promise.resolve();
    assert.strictEqual(pendingResponses.length, 1);

    const manualCheck = updater.checkForUpdates(true);
    await Promise.resolve();
    assert.strictEqual(pendingResponses.length, 2);

    pendingResponses[0]({
      tag_name: "v0.6.1",
      assets: [
        {
          name: "Clawd-on-Desk-Setup-0.6.1-arm64.exe",
          browser_download_url: "https://example.invalid/arm64.exe",
        },
      ],
    });
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking"]);

    pendingResponses[1]({
      tag_name: "v0.6.1",
      assets: [
        {
          name: "Clawd-on-Desk-Setup-0.6.1-arm64.exe",
          browser_download_url: "https://example.invalid/arm64.exe",
        },
      ],
    });
    await manualCheck;

    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking", "available"]);
  });

  it("does not let a visible startup ARM64 prompt clear a later manual update check", async () => {
    const bubbles = [];
    const visualStates = [];
    const pendingResponses = [];
    let activeAction = null;
    let activePayload = null;
    let hideCount = 0;
    const ctx = makeCtx({
      setUpdateVisualState: (state) => visualStates.push(state),
      hideUpdateBubble: () => { hideCount += 1; },
      showUpdateBubble: (payload) => {
        if (activeAction) {
          const fallback = activePayload && activePayload.defaultAction != null
            ? activePayload.defaultAction
            : null;
          const resolve = activeAction;
          activeAction = null;
          activePayload = null;
          resolve(fallback);
        }
        bubbles.push(payload);
        if (!payload.requireAction) {
          return Promise.resolve(payload.defaultAction != null ? payload.defaultAction : null);
        }
        activePayload = payload;
        return new Promise((resolve) => {
          activeAction = resolve;
        });
      },
    });
    const updater = initUpdater(ctx, makeDeps({
      platform: "win32",
      arch: "x64",
      app: {
        isPackaged: true,
        runningUnderARM64Translation: true,
        getVersion: () => "0.6.1",
        relaunch() {},
        exit() {},
      },
      httpsGetImpl: makePendingReleaseResponse(pendingResponses),
    }));

    updater.setupAutoUpdater();
    await Promise.resolve();
    pendingResponses[0]({
      tag_name: "v0.6.1",
      assets: [
        {
          name: "Clawd-on-Desk-Setup-0.6.1-arm64.exe",
          browser_download_url: "https://example.invalid/arm64.exe",
        },
      ],
    });
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["available"]);
    assert.deepStrictEqual(visualStates, ["available"]);

    const manualCheck = updater.checkForUpdates(true);
    await Promise.resolve();
    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["available", "checking"]);
    assert.deepStrictEqual(visualStates, ["available", "checking"]);
    assert.strictEqual(hideCount, 0);
    assert.strictEqual(pendingResponses.length, 2);

    pendingResponses[1]({
      tag_name: "v0.6.1",
      assets: [
        {
          name: "Clawd-on-Desk-Setup-0.6.1-x64.exe",
          browser_download_url: "https://example.invalid/x64.exe",
        },
      ],
    });
    await manualCheck;

    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["available", "checking", "up-to-date"]);
    assert.deepStrictEqual(visualStates, ["available", "checking", null]);
    assert.strictEqual(hideCount, 0);
  });

  it("downloads macOS packaged updates in app without opening the releases page", async () => {
    const bubbles = [];
    const handlers = {};
    const openedUrls = [];
    let downloadCalls = 0;
    const autoUpdater = {
      autoDownload: true,
      autoInstallOnAppQuit: false,
      on(event, handler) { handlers[event] = handler; },
      checkForUpdates: async () => ({ updateInfo: { version: "0.5.11" } }),
      quitAndInstall() {},
      downloadUpdate() { downloadCalls += 1; },
    };
    const updater = initUpdater(makeCtx({
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        if (payload.mode === "available") return "primary";
        return payload.defaultAction || null;
      },
    }), makeDeps({
      platform: "darwin",
      shell: {
        openExternal(url) {
          openedUrls.push(url);
        },
      },
      autoUpdaterFactory: () => autoUpdater,
      httpsGetImpl: makeLatestReleaseResponse({ tag_name: "v0.5.11" }),
    }));

    updater.setupAutoUpdater();
    await updater.checkForUpdates(true);
    await handlers["update-available"]({ version: "0.5.11" });

    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking", "available", "downloading"]);
    assert.strictEqual(downloadCalls, 1);
    assert.deepStrictEqual(openedUrls, []);
    assert.strictEqual(autoUpdater.autoDownload, false);
    assert.strictEqual(autoUpdater.autoInstallOnAppQuit, true);
  });

  it("does not download a macOS update when the user chooses Later at the available prompt", async () => {
    const bubbles = [];
    const handlers = {};
    let downloadCalls = 0;
    const updater = initUpdater(makeCtx({
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        if (payload.mode === "available") return "later";
        return payload.defaultAction || null;
      },
    }), makeDeps({
      platform: "darwin",
      autoUpdaterFactory: () => ({
        autoDownload: false,
        autoInstallOnAppQuit: true,
        on(event, handler) { handlers[event] = handler; },
        checkForUpdates: async () => ({ updateInfo: { version: "0.5.11" } }),
        quitAndInstall() {},
        downloadUpdate() { downloadCalls += 1; },
      }),
      httpsGetImpl: makeLatestReleaseResponse({ tag_name: "v0.5.11" }),
    }));

    updater.setupAutoUpdater();
    await updater.checkForUpdates(true);
    await handlers["update-available"]({ version: "0.5.11" });

    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking", "available"]);
    assert.strictEqual(downloadCalls, 0);
    assert.strictEqual(updater.getUpdateCheckSnapshot().state, "idle");
  });

  it("shows macOS missing-ZIP download failures as no compatible asset errors", async () => {
    const cases = [
      Object.assign(
        new Error("Cannot locate ZIP payload; metadata contains sha512: example"),
        { code: "ERR_UPDATER_ZIP_FILE_NOT_FOUND" }
      ),
      Object.assign(
        new Error("No compatible update files were provided"),
        { code: "ERR_UPDATER_NO_FILES_PROVIDED" }
      ),
      Object.assign(
        new Error("Cannot find latest-mac.yml (404)"),
        { code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" }
      ),
    ];

    for (const downloadError of cases) {
      const bubbles = [];
      const handlers = {};
      const updater = initUpdater(makeCtx({
        showUpdateBubble: async (payload) => {
          bubbles.push(payload);
          if (payload.mode === "available") return "primary";
          return payload.defaultAction || null;
        },
      }), makeDeps({
        platform: "darwin",
        autoUpdaterFactory: () => ({
          autoDownload: false,
          autoInstallOnAppQuit: true,
          on(event, handler) { handlers[event] = handler; },
          checkForUpdates: async () => ({ updateInfo: { version: "0.5.11" } }),
          quitAndInstall() {},
          downloadUpdate() {
            return Promise.resolve().then(() => handlers.error(downloadError));
          },
        }),
        httpsGetImpl: makeLatestReleaseResponse({ tag_name: "v0.5.11" }),
      }));

      updater.setupAutoUpdater();
      await updater.checkForUpdates(true);
      await handlers["update-available"]({ version: "0.5.11" });
      await new Promise((resolve) => setImmediate(resolve));

      assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), [
        "checking",
        "available",
        "downloading",
        "error",
      ]);
      assert.strictEqual(updater.getUpdateCheckSnapshot().state, "error");
      assert.strictEqual(updater.getUpdateCheckSnapshot().error.code, "NO_COMPATIBLE_ASSET");
      assert.ok(!bubbles.some((bubble) => bubble.mode === "up-to-date"));
    }
  });

  it("shows Installing before Restart Now requests installation and suppresses duplicate requests", async () => {
    const bubbles = [];
    const events = [];
    const handlers = {};
    let quitAndInstallCalls = 0;
    const updater = initUpdater(makeCtx({
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        events.push(`bubble:${payload.mode}`);
        if (payload.mode === "ready") return "primary";
        return payload.defaultAction || null;
      },
    }), makeDeps({
      platform: "darwin",
      autoUpdaterFactory: () => ({
        autoDownload: false,
        autoInstallOnAppQuit: true,
        on(event, handler) { handlers[event] = handler; },
        checkForUpdates: async () => null,
        quitAndInstall() {
          quitAndInstallCalls += 1;
          events.push("quitAndInstall");
        },
        downloadUpdate() {},
      }),
    }));

    updater.setupAutoUpdater();
    await handlers["update-downloaded"]({ version: "0.5.11" });
    await updater.getUpdateMenuItem().click();

    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["ready", "downloading"]);
    assert.match(bubbles[1].title, /Installing/i);
    assert.ok(events.indexOf("bubble:downloading") < events.indexOf("quitAndInstall"));
    assert.strictEqual(quitAndInstallCalls, 1);
  });

  it("lets the ready menu request installation without racing the visible Restart Now action", async () => {
    const handlers = {};
    let resolveReady;
    let quitAndInstallCalls = 0;
    const updater = initUpdater(makeCtx({
      showUpdateBubble(payload) {
        if (payload.mode === "ready") {
          return new Promise((resolve) => { resolveReady = resolve; });
        }
        return payload.defaultAction || null;
      },
    }), makeDeps({
      platform: "darwin",
      autoUpdaterFactory: () => ({
        autoDownload: false,
        autoInstallOnAppQuit: true,
        on(event, handler) { handlers[event] = handler; },
        checkForUpdates: async () => null,
        quitAndInstall() { quitAndInstallCalls += 1; },
        downloadUpdate() {},
      }),
    }));

    updater.setupAutoUpdater();
    const downloaded = handlers["update-downloaded"]({ version: "0.5.11" });
    await Promise.resolve();
    await updater.getUpdateMenuItem().click();
    resolveReady("primary");
    await downloaded;

    assert.strictEqual(quitAndInstallCalls, 1);
  });

  it("does not call quitAndInstall when Later is chosen after a macOS download", async () => {
    const bubbles = [];
    const handlers = {};
    let quitAndInstallCalls = 0;
    const autoUpdater = {
      autoDownload: true,
      autoInstallOnAppQuit: false,
      on(event, handler) { handlers[event] = handler; },
      checkForUpdates: async () => null,
      quitAndInstall() { quitAndInstallCalls += 1; },
      downloadUpdate() {},
    };
    const updater = initUpdater(makeCtx({
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        if (payload.mode === "ready") return "later";
        return payload.defaultAction || null;
      },
    }), makeDeps({
      platform: "darwin",
      autoUpdaterFactory: () => autoUpdater,
    }));

    updater.setupAutoUpdater();
    await handlers["update-downloaded"]({ version: "0.5.11" });

    assert.strictEqual(quitAndInstallCalls, 0);
    assert.strictEqual(autoUpdater.autoInstallOnAppQuit, true);
    assert.strictEqual(updater.getUpdateCheckSnapshot().state, "ready");
    assert.match(bubbles[0].message, /quit and reopen Clawd/i);
  });

  it("shows a visible error instead of up-to-date when macOS staging fails with 404", async () => {
    const bubbles = [];
    const handlers = {};
    const updater = initUpdater(makeCtx({
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        if (payload.mode === "ready") return "primary";
        return payload.defaultAction || null;
      },
    }), makeDeps({
      platform: "darwin",
      autoUpdaterFactory: () => ({
        autoDownload: false,
        autoInstallOnAppQuit: true,
        on(event, handler) { handlers[event] = handler; },
        checkForUpdates: async () => null,
        quitAndInstall() {
          return Promise.resolve().then(() => {
            const err = new Error("Cannot find latest-mac.yml during native staging (404)");
            err.code = "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND";
            return handlers.error(err);
          });
        },
        downloadUpdate() {},
      }),
    }));

    updater.setupAutoUpdater();
    await handlers["update-downloaded"]({ version: "0.5.11" });
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["ready", "downloading", "error"]);
    assert.strictEqual(updater.getUpdateCheckSnapshot().state, "error");
    assert.strictEqual(updater.getUpdateCheckSnapshot().error.code, "NO_COMPATIBLE_ASSET");
    assert.ok(!bubbles.some((bubble) => bubble.mode === "up-to-date"));
  });

  it("uses a friendly dirty-worktree message while keeping detailed file status", async () => {
    const bubbles = [];
    const ctx = makeCtx({
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        if (payload.mode === "available") return "primary";
        if (payload.mode === "error") return "dismiss";
        return payload.defaultAction || null;
      },
    });
    const updater = initUpdater(ctx, makeDeps({
      app: {
        isPackaged: false,
        getVersion: () => "0.5.10",
        relaunch() {},
        exit() {},
      },
      fsImpl: {
        statSync(file) {
          if (String(file).endsWith("\\.git") || String(file).endsWith("/.git")) {
            return { isDirectory: () => true };
          }
          throw new Error("unexpected stat");
        },
      },
      execFileImpl(command, args, options, callback) {
        const key = `${command} ${args.join(" ")}`;
        if (key === "git rev-parse --abbrev-ref HEAD") return callback(null, "main");
        if (key === "git fetch origin main") return callback(null, "");
        if (key === "git rev-parse HEAD") return callback(null, "localsha");
        if (key === "git rev-parse origin/main") return callback(null, "remotesha");
        if (key === "git show origin/main:package.json") return callback(null, JSON.stringify({ version: "0.5.11" }));
        if (key === "git status --porcelain") return callback(null, "M package-lock.json\nM src/main.js");
        return callback(new Error(`unexpected command: ${key}`));
      },
    }));

    const snapshot = await updater.checkForUpdates(true);
    assert.equal(snapshot.state, "available");
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepStrictEqual(bubbles.map((bubble) => bubble.mode), ["checking", "available", "error"]);
    assert.match(bubbles[2].message, /modified|commit|stash/i);
    assert.match(bubbles[2].detail, /GIT_DIRTY_WORKTREE/);
    assert.match(bubbles[2].detail, /package-lock\.json/);
  });

  it("strips the auto-start marker from explicit git-update relaunch arguments", async (t) => {
    const originalArgv = [...process.argv];
    const relaunchCalls = [];
    const exitCalls = [];
    t.mock.method(global, "setTimeout", (callback) => {
      callback();
      return null;
    });
    process.argv.splice(0, process.argv.length,
      "electron.exe", ".", AUTO_START_ARG, "--keep-this");

    try {
      const updater = initUpdater(makeCtx({
        showUpdateBubble: async (payload) => {
          if (payload.mode === "available") return "primary";
          return payload.defaultAction || null;
        },
      }), makeDeps({
        app: {
          isPackaged: false,
          getVersion: () => "0.5.10",
          relaunch(options) { relaunchCalls.push(options); },
          exit(code) { exitCalls.push(code); },
        },
        fsImpl: {
          statSync: () => ({ isDirectory: () => true }),
        },
        execFileImpl(command, args, _options, callback) {
          const key = `${command} ${args.join(" ")}`;
          const outputs = {
            "git rev-parse --abbrev-ref HEAD": "main",
            "git fetch origin main": "",
            "git rev-parse HEAD": "localsha",
            "git rev-parse origin/main": "remotesha",
            "git show origin/main:package.json": JSON.stringify({ version: "0.5.11" }),
            "git status --porcelain": "",
            "git pull origin main": "",
            "git diff --name-only localsha HEAD": "",
          };
          if (!(key in outputs)) return callback(new Error(`unexpected command: ${key}`));
          return callback(null, outputs[key]);
        },
      }));

      await updater.checkForUpdates(true);
      for (let attempt = 0; attempt < 20 && exitCalls.length === 0; attempt += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }

      assert.deepStrictEqual(relaunchCalls, [{ args: [".", "--keep-this"] }]);
      assert.deepStrictEqual(exitCalls, [0]);
    } finally {
      process.argv.splice(0, process.argv.length, ...originalArgv);
    }
  });

  it("pulses attention on packaged update download completion so the success sound path runs", async () => {
    const appliedStates = [];
    let resetSoundCooldownCalls = 0;
    const handlers = {};
    const ctx = makeCtx({
      resetSoundCooldown: () => { resetSoundCooldownCalls++; },
      applyState: (state) => appliedStates.push(state),
      showUpdateBubble: async (payload) => {
        if (payload.mode === "ready") return "later";
        return payload.defaultAction || null;
      },
    });
    const updater = initUpdater(ctx, makeDeps({
      autoUpdaterFactory: () => ({
        autoDownload: false,
        autoInstallOnAppQuit: true,
        on(event, handler) { handlers[event] = handler; },
        checkForUpdates: async () => null,
        quitAndInstall() {},
        downloadUpdate() {},
      }),
    }));

    updater.setupAutoUpdater();
    await handlers["update-downloaded"]({ version: "0.5.11" });

    assert.strictEqual(resetSoundCooldownCalls, 1);
    assert.ok(appliedStates.includes("attention"));
  });
});

describe("downloaded update reuse after the ready bubble closes", () => {
  function readyFixture({ platform = "win32", deferredRelease = false, deferredModes = ["ready"], install } = {}) {
    const handlers = {}, bubbles = [], prompts = [], requests = [];
    const counts = { release: 0, checks: 0, downloads: 0, installs: 0, hides: 0, celebrations: 0 };
    let visiblePrompt = null;
    const ctx = makeCtx({
      showUpdateBubble(payload) {
        if (visiblePrompt) visiblePrompt.resolve({ action: payload.defaultAction || null, source: "closed" });
        bubbles.push(payload);
        if (!deferredModes.includes(payload.mode)) return { action: payload.defaultAction || null, source: "autoClose" };
        const prompt = { payload };
        prompt.promise = new Promise(resolve => {
          prompt.resolve = result => {
            if (visiblePrompt === prompt) visiblePrompt = null;
            resolve(result);
          };
        });
        visiblePrompt = prompt;
        prompts.push(prompt);
        return prompt.promise;
      },
      hideUpdateBubble() { counts.hides += 1; },
      resetSoundCooldown() { counts.celebrations += 1; },
    });
    const autoUpdater = {
      autoDownload: true,
      autoInstallOnAppQuit: false,
      on(event, handler) { handlers[event] = handler; },
      async checkForUpdates() { counts.checks += 1; return { updateInfo: { version: "0.5.11" } }; },
      downloadUpdate() { counts.downloads += 1; },
      quitAndInstall() {
        counts.installs += 1;
        if (install) return install({ counts, handlers });
      },
    };
    const updater = initUpdater(ctx, makeDeps({
      platform,
      autoUpdaterFactory: () => autoUpdater,
      httpsGetImpl(options, callback) {
        counts.release += 1;
        if (!deferredRelease) return makeLatestReleaseResponse({ tag_name: "v0.5.11" })(options, callback);
        let rejectRequest;
        requests.push({
          resolve(release = { tag_name: "v0.5.11" }) { makeLatestReleaseResponse(release)(options, callback); },
          reject(error) { rejectRequest(error); },
        });
        return { on(event, handler) { if (event === "error") rejectRequest = handler; return this; }, setTimeout() {} };
      },
    }));
    updater.setupAutoUpdater();
    return { updater, handlers, bubbles, prompts, requests, counts, autoUpdater,
      downloaded: version => handlers["update-downloaded"]({ version: version || "0.5.11" }),
      settle: result => visiblePrompt.resolve(result),
      visible: () => visiblePrompt,
    };
  }

  for (const source of ["user", "autoClose", "policy", "closed"]) {
    it(`retains the downloaded installer after ${source} dismissal and reopens it without checking or downloading`, async () => {
      const h = readyFixture();
      const completed = h.downloaded();
      h.settle({ action: "later", source });
      await completed;
      assert.deepStrictEqual(h.updater.getUpdateCheckSnapshot(), { state: "ready", version: "0.5.11" });
      assert.strictEqual(h.updater.getUpdateMenuLabel(), "Update Ready");
      assert.strictEqual(h.updater.getUpdateMenuItem().enabled, true);
      assert.strictEqual(h.autoUpdater.autoInstallOnAppQuit, true);
      assert.strictEqual(h.counts.installs, 0);

      const first = await h.updater.checkForUpdates(true);
      const second = await h.updater.checkForUpdates({ trigger: "manual", intent: "check" });
      assert.strictEqual(first.state, "ready"); assert.strictEqual(second.state, "ready");
      assert.strictEqual(h.bubbles.filter(p => p.mode === "ready").length, 2, "concurrent manual entries reuse one open prompt");
      assert.strictEqual(h.counts.celebrations, 1, "reopening does not replay completion");
      assert.strictEqual(h.counts.release, 0); assert.strictEqual(h.counts.checks, 0); assert.strictEqual(h.counts.downloads, 0);
      h.settle({ action: "primary", source: "user" });
      await new Promise(resolve => setImmediate(resolve));
      await h.updater.getUpdateMenuItem().click();
      assert.strictEqual(h.counts.installs, 1, "only an explicit install action requests the cached installer once");
    });
  }

  it("never treats an automatic or replaced prompt's primary fallback as an installation decision", async () => {
    for (const source of ["autoClose", "policy", "closed"]) {
      const h = readyFixture({ platform: "darwin" });
      const completed = h.downloaded();
      h.settle({ action: "primary", source });
      await completed;
      assert.strictEqual(h.counts.installs, 0, source);
      assert.strictEqual(h.updater.getUpdateCheckSnapshot().state, "ready");
    }
  });

  it("deduplicates same-version download events and isolates an older ready continuation from a new version", async () => {
    const h = readyFixture();
    const old = h.downloaded("0.5.11");
    await h.downloaded("0.5.11");
    assert.strictEqual(h.prompts.length, 1);
    assert.strictEqual(h.counts.celebrations, 1);
    const current = h.downloaded("0.5.12");
    await old;
    assert.deepStrictEqual(h.updater.getUpdateCheckSnapshot(), { state: "ready", version: "0.5.12" });
    assert.strictEqual(h.visible().payload.version, "0.5.12");
    assert.strictEqual(h.counts.hides, 0, "the closed old prompt cannot hide the new one");
    h.settle({ action: "later", source: "user" });
    await current;
  });

  it("does not let scheduled discovery or late availability events replace a staged installer", async () => {
    const h = readyFixture({ deferredRelease: true });
    const discovery = h.updater.quietDiscover();
    const completed = h.downloaded();
    h.requests[0].resolve({ tag_name: "v0.5.12" });
    assert.deepStrictEqual(await discovery, { status: "ready", version: "0.5.11" });
    assert.deepStrictEqual(await h.updater.quietDiscover(), { status: "ready", version: "0.5.11" });
    await h.updater.handlePendingVersion("v0.5.12", { tag_name: "v0.5.12" });
    await h.handlers["update-available"]({ version: "0.5.12" });
    await h.handlers["update-not-available"]();
    assert.deepStrictEqual(h.bubbles.map(p => p.mode), ["ready"]);
    assert.strictEqual(h.counts.release, 1); assert.strictEqual(h.counts.checks, 0); assert.strictEqual(h.counts.downloads, 0);
    assert.strictEqual(h.updater.getPendingUpdateVersion(), "");
    h.settle({ action: "later", source: "autoClose" }); await completed;
  });

  it("does not let background discovery or duplicate availability replace an in-progress download", async () => {
    const h = readyFixture({ deferredModes: ["available"] });
    const available = h.handlers["update-available"]({ version: "0.5.11" });
    h.settle({ action: "primary", source: "user" });
    await available;
    assert.strictEqual(h.updater.getUpdateCheckSnapshot().state, "downloading");
    assert.strictEqual(h.counts.downloads, 1, "the first download must not be blocked by its own progress state");
    assert.deepStrictEqual(await h.updater.quietDiscover(), { status: "busy" });
    await h.updater.handlePendingVersion("v0.5.12", { tag_name: "v0.5.12" });
    await h.handlers["update-available"]({ version: "0.5.12" });
    assert.deepStrictEqual(h.bubbles.map(p => p.mode), ["available", "downloading"]);
    assert.strictEqual(h.counts.release, 0); assert.strictEqual(h.counts.downloads, 1);
    assert.deepStrictEqual(h.updater.getUpdateCheckSnapshot(), { state: "downloading", version: "0.5.11" });
  });

  it("ignores a quiet lookup result if an explicit download started while it was in flight", async () => {
    const h = readyFixture({ deferredRelease: true, deferredModes: ["available"] });
    const discovery = h.updater.quietDiscover();
    const available = h.handlers["update-available"]({ version: "0.5.11" });
    h.settle({ action: "primary", source: "user" });
    await available;
    h.requests[0].resolve({ tag_name: "v0.5.12" });
    assert.deepStrictEqual(await discovery, { status: "busy" });
    assert.strictEqual(h.counts.release, 1); assert.strictEqual(h.counts.downloads, 1);
    assert.deepStrictEqual(h.bubbles.map(p => p.mode), ["available", "downloading"]);
    assert.strictEqual(h.updater.getUpdateCheckSnapshot().state, "downloading");
  });

  for (const outcome of ["success", "error"]) {
    it(`ignores a manual lookup's late ${outcome} once download completion has established ready`, async () => {
      const h = readyFixture({ deferredRelease: true });
      const checking = h.updater.checkForUpdates(true);
      await new Promise(resolve => setImmediate(resolve));
      const completed = h.downloaded();
      if (outcome === "success") h.requests[0].resolve();
      else h.requests[0].reject(Object.assign(new Error("fixture offline"), { code: "ENETUNREACH" }));
      assert.deepStrictEqual(await checking, { state: "ready", version: "0.5.11" });
      assert.deepStrictEqual(h.bubbles.map(p => p.mode), ["checking", "ready"]);
      assert.strictEqual(h.counts.checks, 0); assert.strictEqual(h.counts.downloads, 0);
      h.settle({ action: "later", source: "user" }); await completed;
    });
  }

  it("does not let an old available prompt hide or demote a later ready prompt", async () => {
    const h = readyFixture({ deferredModes: ["available", "ready"] });
    const available = h.handlers["update-available"]({ version: "0.5.11" });
    const completed = h.downloaded();
    await available;
    assert.strictEqual(h.updater.getUpdateCheckSnapshot().state, "ready");
    assert.strictEqual(h.visible().payload.mode, "ready");
    assert.strictEqual(h.counts.hides, 0);
    h.settle({ action: "later", source: "user" }); await completed;
  });

  it("keeps an error replacing ready visible and checks and downloads again on retry", async () => {
    const h = readyFixture({ platform: "darwin", deferredModes: ["available", "ready"] });
    const completed = h.downloaded();
    await h.handlers.error(new Error("fixture installation preparation failed"));
    await completed;
    assert.strictEqual(h.updater.getUpdateCheckSnapshot().state, "error");
    assert.strictEqual(h.bubbles.at(-1).mode, "error");
    assert.strictEqual(h.counts.hides, 0);
    assert.strictEqual(h.updater.clearUpdateError().state, "idle");
    await h.updater.checkForUpdates(true);
    assert.strictEqual(h.counts.release, 1); assert.strictEqual(h.counts.checks, 1);
    const available = h.handlers["update-available"]({ version: "0.5.11" });
    h.settle({ action: "primary", source: "user" });
    await available;
    assert.strictEqual(h.counts.downloads, 1);
    const retried = h.downloaded();
    assert.strictEqual(h.updater.getUpdateCheckSnapshot().state, "ready");
    h.settle({ action: "primary", source: "user" });
    await retried;
    assert.strictEqual(h.counts.installs, 1);
  });

  it("checks again from the tray after an updater error without clearing it first", async () => {
    const h = readyFixture({ platform: "darwin" });
    const completed = h.downloaded();
    await h.handlers.error(new Error("fixture installation preparation failed"));
    await completed;
    assert.strictEqual(h.updater.getUpdateCheckSnapshot().state, "error");
    await h.updater.getUpdateMenuItem().click();
    assert.strictEqual(h.counts.installs, 0);
    assert.strictEqual(h.counts.checks, 1); assert.strictEqual(h.counts.release, 1);
    assert.strictEqual(h.counts.downloads, 0);
  });

  it("can retry an installer failure without another release check or download", async () => {
    const h = readyFixture({ install({ counts }) { if (counts.installs === 1) throw new Error("fixture temporary install failure"); } });
    const completed = h.downloaded();
    h.settle({ action: "primary", source: "user" });
    await completed;
    assert.strictEqual(h.updater.getUpdateCheckSnapshot().state, "error");
    await h.updater.checkForUpdates(true);
    h.settle({ action: "primary", source: "user" });
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(h.counts.installs, 2);
    assert.strictEqual(h.counts.release, 0); assert.strictEqual(h.counts.checks, 0); assert.strictEqual(h.counts.downloads, 0);
  });
});

describe("packaged update download progress", () => {
  const translations = {
    updating: "Updating…",
    updatePreparing: "Preparing Update…",
    updateDownloadingPercent: "Downloading Update… {percent}%",
    updateDownloadProgress: "{percent}% downloaded",
  };

  function progressFixture({ context = {}, deps = {}, autoUpdater = {}, availableResult = "primary" } = {}) {
    const handlers = {};
    const snapshots = [];
    const builtMenus = [];
    const bubbleProgress = [];
    const bubbles = [];
    const registrationOrder = [];
    const lookups = { release: 0 };
    let clock = 1_000_000;
    let updater;
    updater = initUpdater(makeCtx({
      t: (key) => translations[key] || key,
      onUpdateCheckStatusChanged: (snapshot) => snapshots.push(snapshot),
      rebuildAllMenus: () => {
        builtMenus.push({ state: updater.getUpdateCheckSnapshot().state, item: updater.getUpdateMenuItem() });
      },
      setUpdateBubbleProgress: (progress) => bubbleProgress.push(progress),
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        if (payload.mode === "available") return typeof availableResult === "function" ? availableResult() : availableResult;
        return payload.defaultAction || null;
      },
      ...context,
    }), makeDeps({
      now: () => clock,
      autoUpdaterFactory: () => ({
        on(event, handler) { registrationOrder.push(`on:${event}`); handlers[event] = handler; },
        checkForUpdates: async () => ({ updateInfo: { version: "0.5.11" } }),
        downloadUpdate() { registrationOrder.push("downloadUpdate"); },
        quitAndInstall() {},
        ...autoUpdater,
      }),
      httpsGetImpl: (options, callback) => {
        lookups.release += 1;
        makeLatestReleaseResponse({ tag_name: "v0.5.11" })(options, callback);
      },
      ...deps,
    }));
    updater.setupAutoUpdater();
    return {
      updater,
      handlers,
      snapshots,
      bubbles,
      bubbleProgress,
      registrationOrder,
      lookups,
      lastMenu: () => builtMenus.at(-1).item,
      everyMenuLabel: () => builtMenus.map((entry) => entry.item.label),
      percentHistory: () => snapshots.filter((snapshot) => "percent" in snapshot).map((snapshot) => snapshot.percent),
      activity: () => [snapshots.length, builtMenus.length, bubbleProgress.length],
      report: (value) => handlers["download-progress"](value),
      advance: (ms) => { clock += ms; },
    };
  }

  async function startDownload(harness) {
    await harness.handlers["update-available"]({ version: "0.5.11" });
  }

  for (const entry of ["manual confirmation", "scheduled download intent"]) {
    it(`shows the download as preparing before any progress arrives (${entry})`, async () => {
      const h = progressFixture();
      if (entry === "manual confirmation") await h.updater.checkForUpdates(true);
      else await h.updater.checkForUpdates({ trigger: "manual", intent: "download" });
      await h.handlers["update-available"]({ version: "0.5.11" });

      assert.deepStrictEqual(h.updater.getUpdateCheckSnapshot(), { state: "downloading", version: "0.5.11" });
      assert.strictEqual(h.lastMenu().label, "Preparing Update…");
      assert.strictEqual(h.lastMenu().enabled, false);
      const download = h.bubbles.at(-1);
      assert.strictEqual(download.mode, "downloading");
      assert.strictEqual(download.title, "Updating…");
      assert.strictEqual(download.message, "Preparing Update…");
      assert.strictEqual(download.version, "0.5.11");
      assert.deepStrictEqual(download.progress, { percent: null });
      assert.strictEqual(h.registrationOrder.filter((step) => step === "downloadUpdate").length, 1);
    });
  }

  it("publishes the floored percentage to the snapshot, menu, and bubble", async () => {
    const h = progressFixture();
    await startDownload(h);

    h.report({ percent: 42.7 });

    assert.deepStrictEqual(h.updater.getUpdateCheckSnapshot(), { state: "downloading", version: "0.5.11", percent: 42 });
    assert.strictEqual(h.lastMenu().label, "Downloading Update… 42%");
    assert.deepStrictEqual(h.bubbleProgress, [{ percent: 42, message: "42% downloaded" }]);
  });

  it("keeps an integer zero percent", async () => {
    const h = progressFixture();
    await startDownload(h);

    h.report({ percent: 0 });

    assert.strictEqual(h.updater.getUpdateCheckSnapshot().percent, 0);
    assert.strictEqual(h.lastMenu().label, "Downloading Update… 0%");
    assert.deepStrictEqual(h.bubbleProgress, [{ percent: 0, message: "0% downloaded" }]);
  });

  it("ignores a progress event that rounds to the percentage already shown", async () => {
    const h = progressFixture();
    await startDownload(h);
    h.report({ percent: 42.1 });
    const before = h.activity();

    h.advance(1_000);
    h.report({ percent: 42.9 });

    assert.deepStrictEqual(h.activity(), before);
    assert.deepStrictEqual(h.percentHistory(), [42]);
  });

  it("accepts at most one progress event per second, except for 100%", async () => {
    const h = progressFixture();
    await startDownload(h);

    h.report({ percent: 33 });
    h.advance(10);
    h.report({ percent: 66 });
    h.advance(10);
    h.report({ percent: 100 });
    assert.deepStrictEqual(h.percentHistory(), [33, 100]);

    h.advance(900);
    h.report({ percent: 50 });
    assert.deepStrictEqual(h.percentHistory(), [33, 100, 50], "a lower value after the interval is shown as-is");

    h.advance(899);
    h.report({ percent: 51 });
    assert.deepStrictEqual(h.percentHistory(), [33, 100, 50]);

    h.advance(1);
    h.report({ percent: 51 });
    assert.deepStrictEqual(h.percentHistory(), [33, 100, 50, 51]);

    // A system clock that moved backwards must not hold progress back.
    h.advance(-3_600_000);
    h.report({ percent: 52 });
    assert.deepStrictEqual(h.percentHistory(), [33, 100, 50, 51, 52]);
  });

  it("goes from preparing straight to ready without a percentage when the download is served from cache", async () => {
    const h = progressFixture();
    await startDownload(h);

    await h.handlers["update-downloaded"]({ version: "0.5.11" });

    assert.deepStrictEqual(h.updater.getUpdateCheckSnapshot(), { state: "ready", version: "0.5.11" });
    assert.deepStrictEqual(h.percentHistory(), []);
    assert.ok(h.everyMenuLabel().every((label) => !String(label).includes("%")));
    assert.deepStrictEqual(h.bubbleProgress, []);
    assert.strictEqual(h.lastMenu().label, "Update Ready");
    assert.strictEqual(h.lastMenu().enabled, true);
  });

  it("shows a single 100% before a fast download becomes ready", async () => {
    const h = progressFixture();
    await startDownload(h);

    h.report({ percent: 100 });
    await h.handlers["update-downloaded"]({ version: "0.5.11" });

    assert.deepStrictEqual(h.percentHistory(), [100]);
    assert.strictEqual(h.lastMenu().label, "Update Ready");
    assert.strictEqual(h.lastMenu().enabled, true);
  });

  it("leaves the percentage behind on ready and error and ignores progress outside downloading", async () => {
    const h = progressFixture({ availableResult: () => new Promise(() => {}) });
    await h.updater.checkForUpdates({ trigger: "manual", intent: "download" });
    await h.handlers["update-available"]({ version: "0.5.11" });
    h.report({ percent: 42 });

    const steps = [
      ["ready", () => h.handlers["update-downloaded"]({ version: "0.5.11" })],
      // The snapshot stays on ready while the installer quits the app.
      ["ready", () => h.updater.getUpdateMenuItem().click()],
      ["error", () => h.handlers.error(new Error("fixture staging failure"))],
      ["idle", () => h.updater.clearUpdateError()],
      // The prompt stays open; only the synchronous part up to its first await matters here.
      ["available", () => { h.handlers["update-available"]({ version: "0.5.12" }); }],
    ];
    for (const [state, step] of steps) {
      await step();
      assert.strictEqual(h.updater.getUpdateCheckSnapshot().state, state);
      assert.ok(!String(h.lastMenu().label).includes("%"), `${state} menu label must not keep a percentage`);
      const snapshot = h.updater.getUpdateCheckSnapshot();
      const before = h.activity();

      h.advance(1_000);
      h.report({ percent: 55 });

      assert.deepStrictEqual(h.activity(), before, state);
      assert.deepStrictEqual(h.updater.getUpdateCheckSnapshot(), snapshot, state);
    }
  });

  it("starts a fresh throttle window when the same version downloads again after an error", async () => {
    const h = progressFixture();
    await startDownload(h);
    h.report({ percent: 42 });
    await h.handlers.error(new Error("fixture download failure"));
    assert.strictEqual(h.updater.getUpdateCheckSnapshot().state, "error");

    await startDownload(h);
    h.advance(10);
    h.report({ percent: 0 });

    assert.strictEqual(h.updater.getUpdateCheckSnapshot().percent, 0);
    assert.strictEqual(h.lastMenu().label, "Downloading Update… 0%");
  });

  it("rebuilds the tray menu after a download error so it is clickable and has no percentage", async () => {
    const h = progressFixture();
    await startDownload(h);
    h.report({ percent: 42 });
    assert.strictEqual(h.lastMenu().enabled, false);

    await h.handlers.error(new Error("fixture download failure"));

    assert.strictEqual(h.updater.getUpdateCheckSnapshot().state, "error");
    assert.ok(!String(h.lastMenu().label).includes("%"));
    assert.strictEqual(h.lastMenu().enabled, true);
  });

  it("rebuilds the tray menu after a manual update check fails", async () => {
    const offline = (options, callback) => ({
      on(event, handler) {
        if (event === "error") handler(Object.assign(new Error("fixture offline"), { code: "ENETDOWN" }));
        return this;
      },
      setTimeout() {},
    });
    const h = progressFixture({ deps: { httpsGetImpl: offline } });

    await h.updater.checkForUpdates(true);

    assert.strictEqual(h.updater.getUpdateCheckSnapshot().state, "error");
    assert.strictEqual(h.lastMenu().label, "Check for Updates");
    assert.strictEqual(h.lastMenu().enabled, true);
  });

  const backgroundCheckFailures = [
    ["the release lookup fails", () => {
      const offline = (options, callback) => ({
        on(event, handler) {
          if (event === "error") handler(Object.assign(new Error("fixture offline"), { code: "ENETDOWN" }));
          return this;
        },
        setTimeout() {},
      });
      return progressFixture({ deps: { httpsGetImpl: offline } });
    }],
    ["the updater is unavailable", () => progressFixture({
      deps: { autoUpdaterFactory: () => null },
    })],
    ["the updater throws", () => progressFixture({
      autoUpdater: { checkForUpdates: () => Promise.reject(new Error("fixture updater failure")) },
    })],
    ["the source checkout cannot be read", () => progressFixture({
      deps: {
        app: { isPackaged: false, getVersion: () => "0.5.10", relaunch() {}, exit() {} },
        fsImpl: { statSync: () => ({ isDirectory: () => true }) },
        execFileImpl: (_command, _args, _options, callback) => {
          process.nextTick(() => callback(new Error("fixture git failure")));
        },
      },
    })],
  ];

  for (const [cause, createHarness] of backgroundCheckFailures) {
    it(`rebuilds the tray menu after a background update check fails because ${cause}`, async () => {
      const h = createHarness();

      await h.updater.checkForUpdates(false);

      assert.strictEqual(h.updater.getUpdateCheckSnapshot().state, "error");
      assert.ok(h.everyMenuLabel().includes("Checking for Updates..."), "the check must have built a checking menu first");
      assert.notStrictEqual(h.lastMenu().label, "Checking for Updates...");
      assert.strictEqual(h.lastMenu().enabled, true);
    });
  }

  it("rebuilds the tray menu after an installer failure and lets a click reopen the ready prompt", async () => {
    const h = progressFixture({
      autoUpdater: {
        quitAndInstall() { throw new Error("fixture temporary install failure"); },
      },
    });
    await h.handlers["update-downloaded"]({ version: "0.5.11" });
    const lookupsBefore = h.lookups.release;

    await h.updater.getUpdateMenuItem().click();

    assert.strictEqual(h.updater.getUpdateCheckSnapshot().state, "error");
    assert.notStrictEqual(h.lastMenu().label, "Update Ready");
    assert.strictEqual(h.lastMenu().enabled, true);

    const bubblesBefore = h.bubbles.length;
    await h.updater.getUpdateMenuItem().click();
    assert.ok(h.bubbles.slice(bubblesBefore).some((bubble) => bubble.mode === "ready"));
    assert.strictEqual(h.lookups.release, lookupsBefore);
  });

  it("returns the current percentage when a manual check arrives during a download", async () => {
    const h = progressFixture();
    await startDownload(h);
    h.report({ percent: 42 });
    const before = h.activity();
    const lookupsBefore = h.lookups.release;

    const snapshot = await h.updater.checkForUpdates(true);

    assert.deepStrictEqual(snapshot, { state: "downloading", version: "0.5.11", percent: 42 });
    assert.deepStrictEqual(h.activity(), before);
    assert.strictEqual(h.lookups.release, lookupsBefore);
  });

  it("registers the download-progress listener before the first download starts", async () => {
    const h = progressFixture();

    await startDownload(h);

    assert.ok(
      h.registrationOrder.indexOf("on:download-progress") < h.registrationOrder.indexOf("downloadUpdate"),
      "electron-updater only reports progress when a listener exists when the download begins"
    );
    h.report({ percent: 42 });
    assert.strictEqual(h.updater.getUpdateCheckSnapshot().percent, 42);
  });

  it("keeps the git-mode menu label unchanged while a source update runs", async () => {
    const builtMenus = [];
    const bubbles = [];
    const stdoutByArgs = new Map([
      ["rev-parse --abbrev-ref HEAD", "main"],
      ["fetch origin main", ""],
      ["rev-parse HEAD", "aaaaaaaa"],
      ["rev-parse origin/main", "bbbbbbbb"],
      ["show origin/main:package.json", JSON.stringify({ version: "0.5.11" })],
      ["status --porcelain", ""],
    ]);
    let updater;
    updater = initUpdater(makeCtx({
      t: (key) => (key === "updating" ? "Updating…" : key),
      rebuildAllMenus: () => {
        builtMenus.push({ state: updater.getUpdateCheckSnapshot().state, item: updater.getUpdateMenuItem() });
      },
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        if (payload.mode === "available") return "primary";
        return payload.defaultAction || null;
      },
    }), makeDeps({
      app: { isPackaged: false, getVersion: () => "0.5.10", relaunch() {}, exit() {} },
      fsImpl: { statSync: () => ({ isDirectory: () => true }) },
      execFileImpl: (_command, args, _options, callback) => {
        const key = args.join(" ");
        process.nextTick(() => {
          if (key === "pull origin main") callback(new Error("fixture pull failure"));
          else callback(null, stdoutByArgs.get(key) || "");
        });
      },
    }));

    await updater.checkForUpdates(true);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const downloading = builtMenus.find((entry) => entry.state === "downloading");
    assert.ok(downloading);
    assert.strictEqual(downloading.item.label, "Updating…");
    assert.ok(builtMenus.every((entry) => entry.item.label !== "Preparing Update…"));
    assert.strictEqual(bubbles.at(-1).mode, "error");
    assert.ok(!("progress" in bubbles.find((bubble) => bubble.mode === "downloading")));
  });
});

it("normalizes download progress into a clamped integer percentage", () => {
  const normalize = initUpdater.__test.normalizeDownloadPercent;

  assert.strictEqual(normalize({ percent: 0, transferred: 50, total: 100 }), 0);
  assert.strictEqual(normalize({ percent: 42.9 }), 42);
  assert.strictEqual(normalize({ transferred: 42, total: 100 }), 42);
  assert.strictEqual(normalize({ transferred: 1, total: 3 }), 33);
  assert.strictEqual(normalize({ percent: -5 }), 0);
  assert.strictEqual(normalize({ percent: 140 }), 100);
  assert.strictEqual(normalize({ transferred: 300, total: 200 }), 100);

  for (const progress of [
    null,
    undefined,
    "42",
    42,
    {},
    { percent: "42" },
    { percent: NaN },
    { percent: Infinity },
    { percent: null },
    { transferred: "42", total: 100 },
    { transferred: 42 },
    { transferred: 42, total: 0 },
    { transferred: 42, total: -100 },
    { transferred: -1, total: 100 },
    { transferred: NaN, total: 100 },
    { transferred: 42, total: Infinity },
  ]) {
    assert.strictEqual(normalize(progress), null, JSON.stringify(progress) || String(progress));
  }
});

describe("updater Windows ARM64 migration helpers", () => {
  beforeEach(() => {
    mock.restoreAll();
    delete require.cache[require.resolve("../src/updater")];
    initUpdater = require("../src/updater");
  });

  it("detects only packaged Windows x64 apps running under ARM64 translation", () => {
    const { shouldPromptNativeArm64 } = initUpdater.__test;

    assert.strictEqual(shouldPromptNativeArm64({
      platform: "win32",
      arch: "x64",
      isPackaged: true,
      runningUnderARM64Translation: true,
    }), true);
    assert.strictEqual(shouldPromptNativeArm64({
      platform: "win32",
      arch: "arm64",
      isPackaged: true,
      runningUnderARM64Translation: false,
    }), false);
    assert.strictEqual(shouldPromptNativeArm64({
      platform: "darwin",
      arch: "x64",
      isPackaged: true,
      runningUnderARM64Translation: true,
    }), false);
    assert.strictEqual(shouldPromptNativeArm64({
      platform: "win32",
      arch: "x64",
      isPackaged: false,
      runningUnderARM64Translation: true,
    }), false);
  });

  it("formats release tags for messages with a single hard-coded v prefix", () => {
    const { formatVersionForMessage } = initUpdater.__test;

    assert.strictEqual(formatVersionForMessage("v0.6.1"), "0.6.1");
    assert.strictEqual(formatVersionForMessage("0.6.1"), "0.6.1");
  });

  it("finds Windows ARM64 installer assets without matching blockmaps", () => {
    const { findWindowsArm64InstallerAsset } = initUpdater.__test;
    const asset = findWindowsArm64InstallerAsset({
      assets: [
        { name: "Clawd-on-Desk-Setup-0.6.1-arm64.exe.blockmap", browser_download_url: "blockmap" },
        { name: "Clawd-on-Desk-Setup-0.6.1-x64.exe", browser_download_url: "x64" },
        { name: "Clawd-on-Desk-Setup-0.6.1-arm64.exe", browser_download_url: "arm64" },
      ],
    });

    assert.strictEqual(asset.browser_download_url, "arm64");
  });
});

// ──────────────────────────────────────────────────────────────────────
// #329 background update scheduler coverage
//
// Exercises: quietDiscover() purity, scheduler guards (!isPackaged, git
// checkout, autoUpdateCheck off), source-tagged dedupe (user vs
// autoClose vs policy), DND/mini deferral, intent='download' round-trip
// auto-primary, ETag caching, and startup pending reconciliation.
// ──────────────────────────────────────────────────────────────────────
describe("updater #329 background scheduler", () => {
  beforeEach(() => {
    mock.restoreAll();
    delete require.cache[require.resolve("../src/updater")];
    initUpdater = require("../src/updater");
  });

  // Tiny in-memory prefs store. Mirrors the controller API surface the
  // updater touches (get / applyUpdate via setUpdatePref shim).
  function makePrefs(initial = {}) {
    const store = { autoUpdateCheck: true, pendingUpdateVersion: "", dismissedUpdateVersions: {}, ...initial };
    return {
      get: (k) => store[k],
      set: (k, v) => { store[k] = v; },
      snapshot: () => ({ ...store }),
    };
  }

  function makeCtxWithPrefs(prefs, overrides = {}) {
    return makeCtx({
      getUpdatePref: (k) => prefs.get(k),
      setUpdatePref: (k, v) => prefs.set(k, v),
      ...overrides,
    });
  }

  it("quietDiscover() does not touch any UI surface", async () => {
    const visualStates = [];
    const bubbles = [];
    const applied = [];
    const ctx = makeCtxWithPrefs(makePrefs(), {
      setUpdateVisualState: (s) => visualStates.push(s),
      applyState: (s) => applied.push(s),
      showUpdateBubble: (p) => bubbles.push(p),
    });
    const updater = initUpdater(ctx, makeDeps({
      app: { isPackaged: true, getVersion: () => "0.5.0", relaunch() {}, exit() {} },
      httpsGetImpl: makeLatestReleaseResponse({ tag_name: "v0.9.0", assets: [] }),
    }));

    const result = await updater.quietDiscover();
    assert.strictEqual(result.status, "new-update");
    assert.strictEqual(result.version, "v0.9.0");
    assert.deepStrictEqual(visualStates, []);
    assert.deepStrictEqual(applied, []);
    assert.deepStrictEqual(bubbles, []);
  });

  it("quietDiscover() returns no-update when running version is newer", async () => {
    const ctx = makeCtxWithPrefs(makePrefs());
    const updater = initUpdater(ctx, makeDeps({
      app: { isPackaged: true, getVersion: () => "0.9.0", relaunch() {}, exit() {} },
      httpsGetImpl: makeLatestReleaseResponse({ tag_name: "v0.8.0", assets: [] }),
    }));
    const result = await updater.quietDiscover();
    assert.strictEqual(result.status, "no-update");
  });

  it("startUpdateScheduler() skips when !app.isPackaged", () => {
    const ctx = makeCtxWithPrefs(makePrefs());
    const setTimeoutCalls = [];
    const updater = initUpdater(ctx, makeDeps({
      app: { isPackaged: false, getVersion: () => "0.5.0", relaunch() {}, exit() {} },
      setTimeoutImpl: (fn, ms) => { setTimeoutCalls.push(ms); return { id: 1 }; },
    }));
    updater.startUpdateScheduler();
    assert.strictEqual(updater.isSchedulerRunning(), false);
    assert.strictEqual(setTimeoutCalls.length, 0);
  });

  it("startUpdateScheduler() skips when getRepoRoot() finds a git checkout", () => {
    const ctx = makeCtxWithPrefs(makePrefs());
    const setTimeoutCalls = [];
    // Packaged build but pretend there's a .git dir adjacent (defensive guard).
    const updater = initUpdater(ctx, makeDeps({
      app: { isPackaged: false, getVersion: () => "0.5.0", relaunch() {}, exit() {} },
      fsImpl: { statSync: () => ({ isDirectory: () => true }) },
      setTimeoutImpl: (fn, ms) => { setTimeoutCalls.push(ms); return { id: 1 }; },
    }));
    updater.startUpdateScheduler();
    assert.strictEqual(updater.isSchedulerRunning(), false);
    assert.strictEqual(setTimeoutCalls.length, 0);
  });

  it("startUpdateScheduler() skips when autoUpdateCheck pref is false", () => {
    const prefs = makePrefs({ autoUpdateCheck: false });
    const ctx = makeCtxWithPrefs(prefs);
    const setTimeoutCalls = [];
    const updater = initUpdater(ctx, makeDeps({
      app: { isPackaged: true, getVersion: () => "0.5.0", relaunch() {}, exit() {} },
      setTimeoutImpl: (fn, ms) => { setTimeoutCalls.push(ms); return { id: 1 }; },
    }));
    updater.startUpdateScheduler();
    assert.strictEqual(updater.isSchedulerRunning(), false);
    assert.strictEqual(setTimeoutCalls.length, 0);
  });

  it("startUpdateScheduler() first-delay is in [2,5] minutes", () => {
    const ctx = makeCtxWithPrefs(makePrefs());
    const setTimeoutCalls = [];
    const updater = initUpdater(ctx, makeDeps({
      app: { isPackaged: true, getVersion: () => "0.5.0", relaunch() {}, exit() {} },
      setTimeoutImpl: (fn, ms) => { setTimeoutCalls.push(ms); return { id: 1 }; },
      randomImpl: () => 0,  // min boundary
    }));
    updater.startUpdateScheduler();
    assert.strictEqual(setTimeoutCalls.length, 1);
    assert.ok(setTimeoutCalls[0] >= 2 * 60 * 1000, `first delay too short: ${setTimeoutCalls[0]}`);
    assert.ok(setTimeoutCalls[0] <= 5 * 60 * 1000, `first delay too long: ${setTimeoutCalls[0]}`);

    delete require.cache[require.resolve("../src/updater")];
    initUpdater = require("../src/updater");
    const setTimeoutCalls2 = [];
    const updater2 = initUpdater(makeCtxWithPrefs(makePrefs()), makeDeps({
      app: { isPackaged: true, getVersion: () => "0.5.0", relaunch() {}, exit() {} },
      setTimeoutImpl: (fn, ms) => { setTimeoutCalls2.push(ms); return { id: 2 }; },
      randomImpl: () => 0.999999,  // max boundary
    }));
    updater2.startUpdateScheduler();
    assert.ok(setTimeoutCalls2[0] >= 2 * 60 * 1000);
    assert.ok(setTimeoutCalls2[0] <= 5 * 60 * 1000);
  });

  it("startUpdateScheduler() is idempotent under repeat calls", () => {
    const ctx = makeCtxWithPrefs(makePrefs());
    const setTimeoutCalls = [];
    const updater = initUpdater(ctx, makeDeps({
      app: { isPackaged: true, getVersion: () => "0.5.0", relaunch() {}, exit() {} },
      setTimeoutImpl: (fn, ms) => { setTimeoutCalls.push(ms); return { id: setTimeoutCalls.length }; },
    }));
    updater.startUpdateScheduler();
    updater.startUpdateScheduler();
    updater.startUpdateScheduler();
    assert.strictEqual(setTimeoutCalls.length, 1);
  });

  it("stopUpdateScheduler() cancels the pending timer", () => {
    const ctx = makeCtxWithPrefs(makePrefs());
    const cancelled = [];
    const updater = initUpdater(ctx, makeDeps({
      app: { isPackaged: true, getVersion: () => "0.5.0", relaunch() {}, exit() {} },
      setTimeoutImpl: () => ({ id: 1 }),
      clearTimeoutImpl: (t) => cancelled.push(t),
    }));
    updater.startUpdateScheduler();
    updater.stopUpdateScheduler();
    assert.strictEqual(updater.isSchedulerRunning(), false);
    assert.strictEqual(cancelled.length, 1);
  });

  it("handlePendingVersion: source=user later → dedupe entry; next call no bubble", async () => {
    const prefs = makePrefs();
    const bubbles = [];
    const ctx = makeCtxWithPrefs(prefs, {
      showUpdateBubble: (payload) => {
        bubbles.push(payload);
        if (!payload.requireAction) return Promise.resolve({ action: payload.defaultAction || null, source: "autoClose" });
        return Promise.resolve({ action: "later", source: "user" });
      },
    });
    const updater = initUpdater(ctx, makeDeps({
      app: { isPackaged: true, getVersion: () => "0.5.0", relaunch() {}, exit() {} },
    }));

    await updater.handlePendingVersion("v0.9.0", { tag_name: "v0.9.0" }, { trigger: "scheduled" });
    assert.strictEqual(bubbles.length, 1);
    assert.deepStrictEqual(prefs.snapshot().dismissedUpdateVersions, { "v0.9.0": true });

    await updater.handlePendingVersion("v0.9.0", { tag_name: "v0.9.0" }, { trigger: "scheduled" });
    assert.strictEqual(bubbles.length, 1);  // no second bubble
  });

  it("handlePendingVersion: source=autoClose later → NO dedupe entry", async () => {
    const prefs = makePrefs();
    const bubbles = [];
    const ctx = makeCtxWithPrefs(prefs, {
      showUpdateBubble: (payload) => {
        bubbles.push(payload);
        return Promise.resolve({ action: "later", source: "autoClose" });
      },
    });
    const updater = initUpdater(ctx, makeDeps({
      app: { isPackaged: true, getVersion: () => "0.5.0", relaunch() {}, exit() {} },
    }));

    await updater.handlePendingVersion("v0.9.0", { tag_name: "v0.9.0" }, { trigger: "scheduled" });
    assert.deepStrictEqual(prefs.snapshot().dismissedUpdateVersions, {});
    // Pending version is still recorded so the menu badge can show.
    assert.strictEqual(prefs.snapshot().pendingUpdateVersion, "v0.9.0");
  });

  it("macOS scheduler download round-trips once and cannot start a second download", async () => {
    const prefs = makePrefs();
    const bubbles = [];
    const handlers = {};
    let downloadCalls = 0;
    const updater = initUpdater(makeCtxWithPrefs(prefs, {
      showUpdateBubble: async (payload) => {
        bubbles.push(payload);
        if (payload.mode === "available") return { action: "primary", source: "user" };
        return payload.defaultAction || null;
      },
    }), makeDeps({
      platform: "darwin",
      app: { isPackaged: true, getVersion: () => "0.5.0", relaunch() {}, exit() {} },
      httpsGetImpl: makeLatestReleaseResponse({ tag_name: "v0.9.0", assets: [] }),
      autoUpdaterFactory: () => ({
        autoDownload: false,
        autoInstallOnAppQuit: true,
        on(event, handler) { handlers[event] = handler; },
        async checkForUpdates() {
          await handlers["update-available"]({ version: "0.9.0" });
          return { updateInfo: { version: "0.9.0" } };
        },
        quitAndInstall() {},
        downloadUpdate() { downloadCalls += 1; },
      }),
    }));

    updater.setupAutoUpdater();
    await updater.handlePendingVersion("v0.9.0", { tag_name: "v0.9.0" }, { trigger: "scheduled" });
    await updater.handlePendingVersion("v0.9.0", { tag_name: "v0.9.0" }, { trigger: "scheduled" });

    assert.strictEqual(downloadCalls, 1);
    assert.strictEqual(bubbles.filter((bubble) => bubble.mode === "downloading").length, 1);
    assert.strictEqual(bubbles.filter((bubble) => bubble.mode === "available").length, 1);
    assert.strictEqual(updater.getUpdateCheckSnapshot().state, "downloading");
  });

  it("formats pending update menu labels without duplicating the release tag v prefix", async () => {
    const prefs = makePrefs();
    const bubbles = [];
    const ctx = makeCtxWithPrefs(prefs, {
      t: (key) => key === "checkForUpdatesPending" ? "有新版本 · v{version}" : key,
      showUpdateBubble: (payload) => {
        bubbles.push(payload);
        return Promise.resolve({ action: "later", source: "autoClose" });
      },
    });
    const updater = initUpdater(ctx, makeDeps({
      app: { isPackaged: true, getVersion: () => "0.5.0", relaunch() {}, exit() {} },
    }));

    await updater.handlePendingVersion("v0.9.0", { tag_name: "v0.9.0" }, { trigger: "scheduled" });

    assert.strictEqual(prefs.snapshot().pendingUpdateVersion, "v0.9.0");
    assert.strictEqual(updater.getUpdateMenuLabel(), "有新版本 · v0.9.0");
    assert.doesNotMatch(updater.getUpdateMenuLabel(), /vv0\.9\.0/);
    assert.strictEqual(bubbles[0].version, "v0.9.0");
    assert.doesNotMatch(bubbles[0].message, /vv0\.9\.0/);
  });

  it("handlePendingVersion: source=policy later → NO dedupe entry", async () => {
    const prefs = makePrefs();
    const ctx = makeCtxWithPrefs(prefs, {
      showUpdateBubble: () => Promise.resolve({ action: "later", source: "policy" }),
    });
    const updater = initUpdater(ctx, makeDeps({
      app: { isPackaged: true, getVersion: () => "0.5.0", relaunch() {}, exit() {} },
    }));
    await updater.handlePendingVersion("v0.9.0", { tag_name: "v0.9.0" }, { trigger: "scheduled" });
    assert.deepStrictEqual(prefs.snapshot().dismissedUpdateVersions, {});
    assert.strictEqual(prefs.snapshot().pendingUpdateVersion, "v0.9.0");
  });

  it("handlePendingVersion: silent mode defers, onSilentModeExit fires bubble", async () => {
    const prefs = makePrefs();
    const bubbles = [];
    const ctx = makeCtxWithPrefs(prefs, {
      doNotDisturb: true,
      showUpdateBubble: (payload) => {
        bubbles.push(payload);
        return Promise.resolve({ action: "later", source: "user" });
      },
    });
    const updater = initUpdater(ctx, makeDeps({
      app: { isPackaged: true, getVersion: () => "0.5.0", relaunch() {}, exit() {} },
    }));

    await updater.handlePendingVersion("v0.9.0", { tag_name: "v0.9.0" }, { trigger: "scheduled" });
    assert.strictEqual(bubbles.length, 0);  // deferred, not shown
    assert.strictEqual(prefs.snapshot().pendingUpdateVersion, "v0.9.0");

    ctx.doNotDisturb = false;
    updater.onSilentModeExit();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(bubbles.length, 1);
  });

  it("onSilentModeExit: still in mini after DND off → defers again, no premature bubble", async () => {
    const prefs = makePrefs();
    const bubbles = [];
    const ctx = makeCtxWithPrefs(prefs, {
      doNotDisturb: true,
      miniMode: true,
      showUpdateBubble: (payload) => {
        bubbles.push(payload);
        return Promise.resolve({ action: "later", source: "user" });
      },
    });
    const updater = initUpdater(ctx, makeDeps({
      app: { isPackaged: true, getVersion: () => "0.5.0", relaunch() {}, exit() {} },
    }));

    await updater.handlePendingVersion("v0.9.0", { tag_name: "v0.9.0" }, { trigger: "scheduled" });
    assert.strictEqual(bubbles.length, 0);

    // DND off but mini still on — silent mode still active.
    ctx.doNotDisturb = false;
    updater.onSilentModeExit();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(bubbles.length, 0, "bubble should not fire while still in mini mode");

    // Now exit mini too — second silent-exit call fires the bubble.
    ctx.miniMode = false;
    updater.onSilentModeExit();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(bubbles.length, 1);
  });

  it("handlePendingVersion: already-dismissed version → no bubble but pending set", async () => {
    const prefs = makePrefs({ dismissedUpdateVersions: { "v0.9.0": true } });
    const bubbles = [];
    const ctx = makeCtxWithPrefs(prefs, {
      showUpdateBubble: (p) => { bubbles.push(p); return Promise.resolve({ action: "later", source: "user" }); },
    });
    const updater = initUpdater(ctx, makeDeps({
      app: { isPackaged: true, getVersion: () => "0.5.0", relaunch() {}, exit() {} },
    }));
    await updater.handlePendingVersion("v0.9.0", { tag_name: "v0.9.0" }, { trigger: "scheduled" });
    assert.strictEqual(bubbles.length, 0);
    assert.strictEqual(prefs.snapshot().pendingUpdateVersion, "v0.9.0");
  });

  it("download intent round-trip clears pendingUpdateVersion when latest is no longer newer", async () => {
    // Scenario: scheduler discovered v0.9.0, user clicked Download. The
    // manual round-trip with intent='download' hits GitHub and finds the
    // release got yanked (latest now older). Pending marker must be cleared
    // so the tray badge stops lying.
    const prefs = makePrefs({ pendingUpdateVersion: "v0.9.0" });
    const ctx = makeCtxWithPrefs(prefs);
    const updater = initUpdater(ctx, makeDeps({
      app: { isPackaged: true, getVersion: () => "1.0.0", relaunch() {}, exit() {} },
      httpsGetImpl: makeLatestReleaseResponse({ tag_name: "v0.5.0", assets: [] }),
    }));
    await updater.checkForUpdates({ trigger: "manual", intent: "download" });
    assert.strictEqual(prefs.snapshot().pendingUpdateVersion, "");
  });

  it("reconcilePendingOnStartup: clears pending when current >= pending", () => {
    const prefs = makePrefs({ pendingUpdateVersion: "v0.7.0", dismissedUpdateVersions: { "v0.6.0": true, "v0.8.0": true } });
    const ctx = makeCtxWithPrefs(prefs);
    const updater = initUpdater(ctx, makeDeps({
      app: { isPackaged: true, getVersion: () => "v0.7.0", relaunch() {}, exit() {} },
    }));
    updater.reconcilePendingOnStartup();
    assert.strictEqual(prefs.snapshot().pendingUpdateVersion, "");
    // v0.6.0 <= 0.7.0 dropped; v0.8.0 still pending so kept.
    assert.deepStrictEqual(prefs.snapshot().dismissedUpdateVersions, { "v0.8.0": true });
  });

  it("reconcilePendingOnStartup: leaves pending when current < pending", () => {
    const prefs = makePrefs({ pendingUpdateVersion: "v0.9.0" });
    const ctx = makeCtxWithPrefs(prefs);
    const updater = initUpdater(ctx, makeDeps({
      app: { isPackaged: true, getVersion: () => "v0.7.0", relaunch() {}, exit() {} },
    }));
    updater.reconcilePendingOnStartup();
    assert.strictEqual(prefs.snapshot().pendingUpdateVersion, "v0.9.0");
  });

  it("fetchLatestRelease sends If-None-Match on the second call and resolves 304 from cache", async () => {
    let callIndex = 0;
    const requestHeaders = [];
    const httpsGetImpl = (options, cb) => {
      requestHeaders.push(options.headers);
      const isSecond = callIndex === 1;
      callIndex += 1;
      const release = { tag_name: "v0.9.0", assets: [] };
      const res = {
        statusCode: isSecond ? 304 : 200,
        headers: { etag: '"abc123"' },
        on(event, handler) {
          if (event === "data" && !isSecond) handler(Buffer.from(JSON.stringify(release)));
          if (event === "end") handler();
          return this;
        },
        resume() {},
      };
      cb(res);
      return { on() { return this; }, setTimeout() {} };
    };

    const ctx = makeCtxWithPrefs(makePrefs());
    const updater = initUpdater(ctx, makeDeps({
      app: { isPackaged: true, getVersion: () => "0.5.0", relaunch() {}, exit() {} },
      httpsGetImpl,
    }));

    const first = await updater.quietDiscover();
    assert.strictEqual(first.status, "new-update");
    assert.strictEqual(first.version, "v0.9.0");
    assert.strictEqual(requestHeaders[0]["If-None-Match"], undefined);

    const second = await updater.quietDiscover();
    assert.strictEqual(second.status, "new-update");
    assert.strictEqual(second.version, "v0.9.0");
    assert.strictEqual(requestHeaders[1]["If-None-Match"], '"abc123"');
  });
});
