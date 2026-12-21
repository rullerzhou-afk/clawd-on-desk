"use strict";

const { after, describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Kimi resolves its config paths from the home dir once at module load, so the
// isolated home has to be in place before any installer is required.
const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-startup-node-"));
process.env.HOME = homeDir;
process.env.USERPROFILE = homeDir;
process.env.XDG_CONFIG_HOME = path.join(homeDir, ".config");
process.env.XDG_DATA_HOME = path.join(homeDir, ".local/share");
process.env.XDG_STATE_HOME = path.join(homeDir, ".local/state");
process.env.CODEX_HOME = path.join(homeDir, ".codex");
process.env.KIMI_CODE_HOME = path.join(homeDir, ".kimi-code");
// Qoder prefers these over ~/.qoder and ~/.qoder-cn, so an inherited value
// would make the test rewrite the real Qoder config.
process.env.QODER_CONFIG_DIR = path.join(homeDir, ".qoder");
process.env.QODERCN_CONFIG_DIR = path.join(homeDir, ".qoder-cn");
// Inherited values of these change how the installers behave.
delete process.env.CLAWD_SSH_REMOTE;
delete process.env.CLAWD_KIMI_PERMISSION_MODE;

// No installer may start a real child process from this file: the login-shell
// probes and kiro-cli seeding would otherwise run unbounded on a dev machine.
const childProcess = require("child_process");
const blockedSpawns = [];
for (const name of ["spawnSync", "execFileSync", "execSync", "spawn", "execFile", "exec"]) {
  childProcess[name] = (command) => {
    blockedSpawns.push(`${name} ${command}`);
    throw new Error("child process blocked by startup-node-lookup test");
  };
}

// Installers destructure resolveNodeBin when they load, so the counter must be
// installed before integration-sync pulls the installers in.
const serverConfig = require("../hooks/server-config");
let syncLookups = 0;
serverConfig.resolveNodeBin = () => {
  syncLookups += 1;
  return "/sync-lookup/node";
};

const { createIntegrationSyncRuntime } = require("../src/integration-sync");
const { readStableCodexHookManifest, stableCodexHookPaths } = require("../hooks/codex-install-utils");

const SHARED_NODE = "/shared/node-bin/node";

after(() => {
  fs.rmSync(homeDir, { recursive: true, force: true });
  assert.deepStrictEqual(blockedSpawns, [], "a real installer tried to start a child process");
});

function makeRuntime(agentId, resolveNodeBinAsync = async () => SHARED_NODE) {
  return createIntegrationSyncRuntime({
    ctx: {},
    getHookServerPort: () => 24444,
    shouldManageClaudeHooks: () => false,
    shouldSyncAgentIntegration: (id) => id === agentId,
    // Keeps the win32 DSH discovery preheat out of these tests.
    platform: "darwin",
    resolveNodeBinAsync,
  });
}

function mkdir(...segments) {
  fs.mkdirSync(path.join(homeDir, ...segments), { recursive: true });
}

function readText(...segments) {
  return fs.readFileSync(path.join(homeDir, ...segments), "utf8");
}

function readJson(...segments) {
  return JSON.parse(readText(...segments));
}

function hookCommandsFromFile(file) {
  return Object.values(file.hooks).flatMap((entries) => (
    entries.map((entry) => entry.hooks[0].command)
  ));
}

const REAL_INSTALLER_CASES = [
  {
    agentId: "gemini-cli",
    seed: () => mkdir(".gemini"),
    writtenCommands: () => hookCommandsFromFile(readJson(".gemini", "settings.json")),
  },
  {
    // The stable launcher's command is a /bin/sh wrapper; the shared path is
    // what its manifest records as the interpreter.
    agentId: "codex",
    seed: () => mkdir(".codex"),
    writtenCommands: () => {
      const manifest = readStableCodexHookManifest(
        stableCodexHookPaths(path.join(homeDir, ".codex"), { platform: "darwin" }).manifestPath
      );
      return [manifest.ok ? manifest.record.nodeBin : null];
    },
  },
  {
    agentId: "antigravity-cli",
    seed: () => {
      mkdir(".gemini", "config");
      // The statusline slot is only taken when the CLI settings folder exists.
      mkdir(".gemini", "antigravity-cli");
    },
    writtenCommands: () => [
      readText(".gemini", "config", "hooks.json"),
      readText(".gemini", "antigravity-cli", "settings.json"),
    ],
  },
  {
    agentId: "kimi-cli",
    seed: () => {
      mkdir(".kimi");
      mkdir(".kimi-code");
    },
    writtenCommands: () => [readText(".kimi", "config.toml"), readText(".kimi-code", "config.toml")],
  },
  {
    agentId: "qoder",
    seed: () => {
      mkdir(".qoder");
      mkdir(".qoder-cn");
    },
    writtenCommands: () => [
      hookCommandsFromFile(readJson(".qoder", "settings.json")),
      hookCommandsFromFile(readJson(".qoder-cn", "settings.json")),
    ].flat(),
  },
];

// The fixtures seed POSIX home paths and the darwin Codex launcher manifest;
// on Windows the installers read the real platform and write other shapes.
describe("startup node lookup: real installers", {
  skip: process.platform === "win32" ? "POSIX fixtures and the darwin Codex launcher do not match the Windows install path" : false,
}, () => {
  for (const testCase of REAL_INSTALLER_CASES) {
    it(`startup node lookup: ${testCase.agentId} writes the shared Node path without a synchronous lookup`, async () => {
      testCase.seed();
      syncLookups = 0;

      await makeRuntime(testCase.agentId).syncEnabledStartupIntegrations();

      const commands = testCase.writtenCommands();
      assert.ok(commands.length > 0, `${testCase.agentId} registered nothing`);
      for (const command of commands) {
        assert.ok(command.includes(SHARED_NODE), `${testCase.agentId} command lacks the shared path: ${command}`);
      }
      assert.strictEqual(syncLookups, 0, `${testCase.agentId} fell back to a synchronous lookup`);
    });
  }

  it("startup node lookup: kiro-cli still writes its agent config when the template seed cannot run", async () => {
    mkdir(".kiro", "agents");
    // A custom agent config and clawd.json are both registered separately.
    fs.writeFileSync(path.join(homeDir, ".kiro", "agents", "custom.json"), JSON.stringify({ name: "custom" }), "utf8");
    syncLookups = 0;

    await makeRuntime("kiro-cli").syncEnabledStartupIntegrations();

    // The seed tries kiro-cli first; the blocked spawn makes the installer fall
    // back to a minimal clawd agent, which still receives the hooks.
    assert.strictEqual(blockedSpawns.length, 1);
    assert.ok(blockedSpawns[0].includes("kiro-cli"), blockedSpawns[0]);
    blockedSpawns.length = 0;
    for (const file of ["custom.json", "clawd.json"]) {
      const commands = Object.values(readJson(".kiro", "agents", file).hooks).flat().map((entry) => entry.command);
      assert.ok(commands.length > 0, `${file} registered nothing`);
      assert.ok(commands.every((command) => command.includes(SHARED_NODE)), file);
    }
    assert.strictEqual(syncLookups, 0);
  });

  it("startup node lookup: an unresolvable path leaves each installer to its own lookup", async () => {
    mkdir(".gemini");
    syncLookups = 0;

    await makeRuntime("gemini-cli", async () => null).syncEnabledStartupIntegrations();

    assert.ok(hookCommandsFromFile(readJson(".gemini", "settings.json")).every((command) => (
      command.includes("/sync-lookup/node")
    )));
    assert.strictEqual(syncLookups, 1);
  });
});
