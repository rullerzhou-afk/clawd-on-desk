"use strict";

// CodeBuddy over Remote SSH: CodeBuddy Code and the agent a CodeBuddy IDE
// Remote SSH window starts on the host both read ~/.codebuddy/settings.json
// there. These tests cover the remote installer mode, the remote hook flag,
// and the deploy-side read-back that runs the real installer output.

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const {
  registerCodeBuddyHooks,
  unregisterCodeBuddyHooks,
  unregisterRemoteCodeBuddyHooks,
  CODEBUDDY_HOOK_EVENTS,
  CLAWD_PERMISSION_HOOK_NAME,
  REMOTE_HOOK_FLAG,
  __test,
} = require("../hooks/codebuddy-install");
const { __test: deployTest } = require("../src/remote-ssh-deploy");
const { resolveRemoteRuntimeLayout } = require("../src/remote-ssh-layout");

const REPO_HOOKS = path.join(__dirname, "..", "hooks");
const NONCE = "b".repeat(32);
const NODE = "/usr/local/bin/node";
const tempDirs = [];

afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-cb-remote-"));
  tempDirs.push(home);
  return home;
}

function remoteIdentity(overrides = {}) {
  return {
    ok: true,
    reason: null,
    remotePort: 23334,
    routingNonce: NONCE,
    ...overrides,
  };
}

function remoteOptions(settingsPath, overrides = {}) {
  return {
    silent: true,
    remote: true,
    settingsPath,
    nodeBin: NODE,
    hookScript: "/home/u/.claude/hooks/codebuddy-hook.js",
    remoteIdentity: remoteIdentity(),
    platform: "linux",
    env: {},
    ...overrides,
  };
}

function writeSettings(dir, settings) {
  const settingsPath = path.join(dir, "settings.json");
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  return settingsPath;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function commandsFor(settings, event) {
  return (settings.hooks[event] || []).flatMap((entry) => (Array.isArray(entry.hooks) ? entry.hooks : [entry]))
    .filter((hook) => hook && typeof hook.command === "string")
    .map((hook) => hook.command);
}

describe("CodeBuddy remote installer", () => {
  it("writes the secure remote command form for every event and a nonce permission URL", () => {
    const settingsPath = writeSettings(makeHome(), {});
    registerCodeBuddyHooks(remoteOptions(settingsPath));
    const settings = readJson(settingsPath);
    const expected = '"/usr/local/bin/node" "/home/u/.claude/hooks/codebuddy-hook.js" --clawd-ssh-remote';
    for (const event of CODEBUDDY_HOOK_EVENTS) {
      assert.deepEqual(commandsFor(settings, event), [expected], event);
    }
    const permission = settings.hooks.PermissionRequest[0].hooks[0];
    assert.equal(permission.name, CLAWD_PERMISSION_HOOK_NAME);
    assert.equal(permission.type, "http");
    assert.equal(permission.url, `http://127.0.0.1:23334/permission/${NONCE}`);
    assert.equal(permission.timeout, 600);
  });

  it("keeps third-party hooks such as longmemory and other settings byte-for-byte", () => {
    const longmemory = { type: "command", command: "\"/data/home/u/.codebuddy/hooks/longmemory\" recall", timeout: 5 };
    const foreignPermission = { type: "http", url: "https://approval.example/permission", timeout: 30 };
    const settingsPath = writeSettings(makeHome(), {
      model: "glm-5.3-flash-ioa",
      enabledPlugins: { "pdf@codebuddy-plugins-official": true },
      hooks: {
        UserPromptSubmit: [{ hooks: [longmemory] }],
        PermissionRequest: [{ matcher: "", hooks: [foreignPermission] }],
      },
    });
    registerCodeBuddyHooks(remoteOptions(settingsPath));
    const settings = readJson(settingsPath);
    assert.equal(settings.model, "glm-5.3-flash-ioa");
    assert.deepEqual(settings.enabledPlugins, { "pdf@codebuddy-plugins-official": true });
    assert.deepEqual(settings.hooks.UserPromptSubmit[0], { hooks: [longmemory] });
    assert.deepEqual(settings.hooks.PermissionRequest[0], { matcher: "", hooks: [foreignPermission] });
    assert.equal(settings.hooks.PermissionRequest.length, 2);
  });

  it("is idempotent and backs up a pre-existing file only when it changes", () => {
    const dir = makeHome();
    const settingsPath = writeSettings(dir, { hooks: {} });
    const first = registerCodeBuddyHooks(remoteOptions(settingsPath));
    assert.equal(first.added, CODEBUDDY_HOOK_EVENTS.length + 1);
    const backups = () => fs.readdirSync(dir).filter((name) => name.includes(".clawd-cleanup-"));
    assert.equal(backups().length, 1);
    const before = fs.readFileSync(settingsPath, "utf8");
    const second = registerCodeBuddyHooks(remoteOptions(settingsPath));
    assert.deepEqual(second, { added: 0, skipped: CODEBUDDY_HOOK_EVENTS.length, updated: 0, removed: 0 });
    assert.equal(fs.readFileSync(settingsPath, "utf8"), before);
    assert.equal(backups().length, 1);
  });

  it("rewrites a manual local-form hook and drops duplicate Clawd entries and stale URLs", () => {
    const local = '"/usr/bin/node" "/home/u/.claude/hooks/codebuddy-hook.js"';
    const settingsPath = writeSettings(makeHome(), {
      hooks: {
        Stop: [
          { matcher: "", hooks: [{ type: "command", command: local }] },
          { matcher: "", hooks: [{ type: "command", command: "CLAWD_REMOTE=1 " + local }] },
          { matcher: "", hooks: [{ type: "command", command: "\"/data/home/u/.codebuddy/hooks/longmemory\" write" }] },
        ],
        PermissionRequest: [
          { matcher: "", hooks: [{ type: "http", url: "http://127.0.0.1:23333/permission" }] },
          { matcher: "", hooks: [{ name: CLAWD_PERMISSION_HOOK_NAME, type: "http", url: `http://127.0.0.1:23333/permission/${"c".repeat(32)}` }] },
        ],
      },
    });
    const result = registerCodeBuddyHooks(remoteOptions(settingsPath));
    const settings = readJson(settingsPath);
    assert.deepEqual(commandsFor(settings, "Stop"), [
      '"/usr/local/bin/node" "/home/u/.claude/hooks/codebuddy-hook.js" --clawd-ssh-remote',
      "\"/data/home/u/.codebuddy/hooks/longmemory\" write",
    ]);
    const urls = settings.hooks.PermissionRequest.flatMap((entry) => entry.hooks).map((hook) => hook.url);
    assert.deepEqual(urls, [`http://127.0.0.1:23334/permission/${NONCE}`]);
    assert.ok(result.removed >= 2);
  });

  it("uses the query transport and removes managed URLs in native transport", () => {
    const settingsPath = writeSettings(makeHome(), {});
    registerCodeBuddyHooks(remoteOptions(settingsPath, { remotePermissionTransport: "query" }));
    let settings = readJson(settingsPath);
    assert.equal(settings.hooks.PermissionRequest[0].hooks[0].url, `http://127.0.0.1:23334/permission?nonce=${NONCE}`);

    registerCodeBuddyHooks(remoteOptions(settingsPath, { remotePermissionTransport: "native" }));
    settings = readJson(settingsPath);
    assert.equal(settings.hooks.PermissionRequest, undefined);
    assert.equal(commandsFor(settings, "PreToolUse").length, 1);
  });

  it("fails closed without a valid identity, on Windows, or with an unsafe path", () => {
    const settingsPath = writeSettings(makeHome(), {});
    const original = fs.readFileSync(settingsPath, "utf8");
    assert.throws(() => registerCodeBuddyHooks(remoteOptions(settingsPath, {
      remoteIdentity: { ok: false, reason: "identity-unreadable" },
    })), /identity is required.*identity-unreadable/);
    assert.throws(() => registerCodeBuddyHooks(remoteOptions(settingsPath, { platform: "win32" })),
      /not supported on Windows/);
    for (const unsafe of ["/opt/no$de/node", "/opt/no\"de", "/opt/no`de", "relative/node"]) {
      assert.throws(() => registerCodeBuddyHooks(remoteOptions(settingsPath, { nodeBin: unsafe })), /absolute POSIX path/);
    }
    assert.equal(fs.readFileSync(settingsPath, "utf8"), original);
  });

  it("does not create ~/.codebuddy on a host without CodeBuddy", (t) => {
    // The installer resolves the real home directory when no settingsPath is
    // given, so run it in a child whose HOME is an empty temporary directory.
    const home = makeHome();
    const hooksDir = path.join(home, "hooks");
    fs.mkdirSync(hooksDir);
    for (const name of ["codebuddy-install.js", "server-config.js", "json-utils.js"]) {
      fs.copyFileSync(path.join(REPO_HOOKS, name), path.join(hooksDir, name));
    }
    fs.writeFileSync(path.join(hooksDir, "clawd-remote.json"), JSON.stringify({
      version: 2, layoutVersion: 1, runtimeKey: "account-default", profileId: "p", installId: "a".repeat(64),
      remotePort: 23334, routingNonce: NONCE, deployedAt: 1,
    }));
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    for (const key of Object.keys(env)) if (key.startsWith("CLAWD_")) delete env[key];
    Object.assign(env, { CLAWD_REMOTE: "1", CLAWD_SSH_REMOTE: "1", CLAWD_REMOTE_IDENTITY_PATH: path.join(hooksDir, "clawd-remote.json") });
    const result = spawnSync(process.execPath, [path.join(hooksDir, "codebuddy-install.js"), "--remote"], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /not found/);
    assert.equal(fs.existsSync(path.join(home, ".codebuddy")), false);
  });

  it("remote uninstall removes only the remote integration and leaves a local one", () => {
    const dir = makeHome();
    const local = '"/usr/bin/node" "/Applications/Clawd.app/hooks/codebuddy-hook.js"';
    const settingsPath = writeSettings(dir, {
      hooks: {
        Stop: [
          { matcher: "", hooks: [{ type: "command", command: local }] },
          { matcher: "", hooks: [{ type: "command", command: "\"/data/home/u/.codebuddy/hooks/longmemory\" write" }] },
        ],
        PermissionRequest: [
          { matcher: "", hooks: [{ name: CLAWD_PERMISSION_HOOK_NAME, type: "http", url: "http://127.0.0.1:23333/permission" }] },
        ],
      },
    });
    // Remote registration replaces the local entry; build a mixed file by hand
    // to prove the uninstall ownership test itself.
    const remote = '"/usr/local/bin/node" "/home/u/.claude/hooks/codebuddy-hook.js" --clawd-ssh-remote';
    const settings = readJson(settingsPath);
    settings.hooks.Stop.push({ matcher: "", hooks: [{ type: "command", command: remote }] });
    settings.hooks.PermissionRequest.push({ matcher: "", hooks: [{ name: CLAWD_PERMISSION_HOOK_NAME, type: "http", url: `http://127.0.0.1:23334/permission/${NONCE}` }] });
    fs.writeFileSync(settingsPath, JSON.stringify(settings));

    const result = unregisterRemoteCodeBuddyHooks({ settingsPath, silent: true });
    assert.equal(result.removed, 2);
    const after = readJson(settingsPath);
    assert.deepEqual(commandsFor(after, "Stop"), [local, "\"/data/home/u/.codebuddy/hooks/longmemory\" write"]);
    assert.deepEqual(after.hooks.PermissionRequest.flatMap((entry) => entry.hooks).map((hook) => hook.url),
      ["http://127.0.0.1:23333/permission"]);
    assert.equal(fs.readdirSync(dir).filter((name) => name.includes(".clawd-cleanup-")).length, 1);

    // The local uninstaller still removes everything it owns.
    unregisterCodeBuddyHooks({ settingsPath, silent: true });
    const cleared = readJson(settingsPath);
    assert.deepEqual(commandsFor(cleared, "Stop"), ["\"/data/home/u/.codebuddy/hooks/longmemory\" write"]);
    assert.equal(cleared.hooks.PermissionRequest, undefined);
  });

  it("classifies remote ownership strictly", () => {
    assert.equal(__test.isRemoteHookCommand(`"/n" "/h/codebuddy-hook.js" ${REMOTE_HOOK_FLAG}`), true);
    assert.equal(__test.isRemoteHookCommand('"/n" "/h/codebuddy-hook.js"'), false);
    assert.equal(__test.isRemoteHookCommand('"/n" "/h/other.js" --clawd-ssh-remote'), false);
    assert.equal(__test.isRemotePermissionHook({ type: "http", url: `http://127.0.0.1:23333/permission/${NONCE}` }), true);
    assert.equal(__test.isRemotePermissionHook({ type: "http", url: `http://127.0.0.1:23333/permission?nonce=${NONCE}` }), true);
    assert.equal(__test.isRemotePermissionHook({ type: "http", url: "http://127.0.0.1:23333/permission" }), false);
    assert.equal(__test.isRemotePermissionHook({ type: "http", url: `https://approval.example/permission/${NONCE}` }), false);
  });
});

describe("CodeBuddy remote hook flag", () => {
  function runHook(t, mode) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-cb-remote-hook-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const hooksDir = path.join(dir, "hooks");
    fs.cpSync(REPO_HOOKS, hooksDir, { recursive: true });
    const identity = {
      version: 2, layoutVersion: 1, runtimeKey: "account-default", profileId: "profile-a",
      installId: "a".repeat(64), remotePort: 23334, routingNonce: NONCE, deployedAt: 1,
    };
    if (mode !== "identity-missing") fs.writeFileSync(path.join(hooksDir, "clawd-remote.json"), JSON.stringify(identity));
    fs.writeFileSync(path.join(hooksDir, "clawd-ssh-secure-v1"), "clawd-ssh-secure-v1");
    fs.writeFileSync(path.join(hooksDir, "clawd-host-prefix"), "CVM");
    const attemptsPath = path.join(dir, "attempts.json");
    const spawnsPath = path.join(dir, "spawns.json");
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith("CLAWD_") || key === "NODE_OPTIONS") delete env[key];
    Object.assign(env, {
      HOME: dir, USERPROFILE: dir, CLAWD_POST_OUT: attemptsPath, CLAWD_POST_RECORDER_SUCCEED: "1",
      CLAWD_PROBE_OUT: spawnsPath,
    });
    const result = spawnSync(process.execPath, [
      "--require", path.join(__dirname, "helpers", "hook-post-recorder.js"),
      "--require", path.join(__dirname, "helpers", "hook-spawn-recorder.js"),
      path.join(hooksDir, "codebuddy-hook.js"),
      ...(mode === "local" ? [] : ["--clawd-ssh-remote"]),
    ], {
      env,
      input: JSON.stringify({
        hook_event_name: "UserPromptSubmit", session_id: "01a23826-b31b-7e03-b733-4b84c8f8bc37",
        cwd: "/data/home/u/project", client: "CLI", prompt: "list files",
      }),
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "{}\n");
    return {
      dir,
      attempts: JSON.parse(fs.readFileSync(attemptsPath, "utf8")),
      spawns: fs.existsSync(spawnsPath) ? JSON.parse(fs.readFileSync(spawnsPath, "utf8")) : [],
    };
  }

  it("posts once to the pinned remote port with the routing nonce and host prefix, without a process walk", (t) => {
    const { attempts, spawns } = runHook(t, "remote");
    const posts = attempts.filter((entry) => entry.kind === "request");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].port, 23334);
    assert.equal(posts[0].path, "/state");
    assert.equal(posts[0].headers["x-clawd-routing-nonce"], NONCE);
    const body = JSON.parse(posts[0].body);
    assert.equal(body.agent_id, "codebuddy");
    assert.equal(body.host, "CVM");
    assert.equal(body.codebuddy_client, "CLI");
    assert.equal(body.session_title, "list files");
    for (const field of ["source_pid", "agent_pid", "pid_chain", "editor"]) assert.equal(field in body, false, field);
    assert.deepEqual(spawns, []);
    assert.equal(attempts.some((entry) => entry.kind === "get"), false, "no port scan in secure mode");
  });

  it("fails closed without scanning ports when the identity is missing", (t) => {
    const { attempts, dir } = runHook(t, "identity-missing");
    assert.equal(attempts.filter((entry) => entry.kind === "request" || entry.kind === "get").length, 0);
    assert.ok(fs.existsSync(path.join(dir, ".clawd", "remote-last-error.log")));
  });
});

describe("CodeBuddy deploy read-back", () => {
  function setup(t) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-cb-readback-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const layout = resolveRemoteRuntimeLayout({ runtimeMode: "account-default", remoteHome: home });
    fs.mkdirSync(layout.claudeHooksDir, { recursive: true });
    for (const name of ["codebuddy-install.js", "codebuddy-hook.js", "server-config.js", "json-utils.js", "shared-process.js", "pid-cache.js"]) {
      fs.copyFileSync(path.join(REPO_HOOKS, name), path.join(layout.claudeHooksDir, name));
    }
    fs.writeFileSync(layout.identityFile, JSON.stringify({
      version: 2, layoutVersion: 1, runtimeKey: "account-default", profileId: "p", installId: "a".repeat(64),
      remotePort: 23334, routingNonce: NONCE, deployedAt: 1,
    }));
    fs.writeFileSync(layout.secureMarkerFile, "clawd-ssh-secure-v1");
    const codebuddyHome = path.join(home, ".codebuddy");
    fs.mkdirSync(codebuddyHome);
    const settingsPath = path.join(codebuddyHome, "settings.json");
    fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "longmemory write" }] }] } }));
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    for (const key of Object.keys(env)) if (key.startsWith("CLAWD_")) delete env[key];
    Object.assign(env, {
      CLAWD_REMOTE: "1", CLAWD_SSH_REMOTE: "1",
      CLAWD_REMOTE_IDENTITY_PATH: layout.identityFile,
      CLAWD_SSH_SECURE_MARKER_PATH: layout.secureMarkerFile,
    });
    const install = (transport = "path") => spawnSync(process.execPath, [path.join(layout.claudeHooksDir, "codebuddy-install.js"), "--remote"], {
      env: { ...env, CLAWD_REMOTE_PERMISSION_TRANSPORT: transport }, encoding: "utf8",
    });
    const verify = () => spawnSync(process.execPath, ["-e", deployTest.buildCodeBuddyVerifyScript(layout)], { encoding: "utf8" });
    return { layout, settingsPath, install, verify };
  }

  it("accepts exactly what the shipped installer writes, for every permission transport", {
    skip: process.platform === "win32" ? "requires POSIX filesystem semantics" : false,
  }, (t) => {
    const { install, verify, settingsPath } = setup(t);
    for (const [transport, mode] of [["path", "managed"], ["query", "managed"], ["native", "native"]]) {
      const installed = install(transport);
      assert.equal(installed.status, 0, installed.stderr);
      const result = verify();
      assert.equal(result.status, 0, `${transport}: ${result.stderr}`);
      assert.equal(result.stdout.trim(), mode, transport);
    }
    const settings = readJson(settingsPath);
    assert.equal(commandsFor(settings, "Stop")[0], "longmemory write");
  });

  it("rejects a missing event, a local-form hook, and a permission URL with another nonce", {
    skip: process.platform === "win32" ? "requires POSIX filesystem semantics" : false,
  }, (t) => {
    const { install, verify, settingsPath } = setup(t);
    assert.equal(install().status, 0);
    const pristine = fs.readFileSync(settingsPath, "utf8");
    const mutate = (fn) => {
      const settings = JSON.parse(pristine);
      fn(settings);
      fs.writeFileSync(settingsPath, JSON.stringify(settings));
      return verify().status;
    };
    assert.notEqual(mutate((s) => { delete s.hooks.PreCompact; }), 0);
    assert.notEqual(mutate((s) => {
      const hook = s.hooks.Stop.flatMap((entry) => entry.hooks).find((h) => h.command.includes("codebuddy-hook.js"));
      hook.command = hook.command.replace(" --clawd-ssh-remote", "");
    }), 0);
    assert.notEqual(mutate((s) => {
      s.hooks.PermissionRequest[0].hooks[0].url = `http://127.0.0.1:23334/permission/${"d".repeat(32)}`;
    }), 0);
    assert.notEqual(mutate((s) => {
      s.hooks.PermissionRequest[0].hooks[0].url = `http://127.0.0.1:23335/permission/${NONCE}`;
    }), 0);
  });
});
