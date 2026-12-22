"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const { stripTypeScriptTypes, syncBuiltinESMExports } = require("node:module");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { after, before, mock, test } = require("node:test");
const { pathToFileURL } = require("node:url");
const { buildWindowsProcessSnapshotScript } = require("../hooks/shared-process");

const root = path.join(__dirname, "..");
const extensionFile = (agent) => `hooks/${agent}-extension.ts`;
const opencodeFile = "hooks/opencode-family-plugin/core.mjs";
const hermesFile = "hooks/hermes-plugin/__init__.py";
const hostPlatform = process.platform;
const self = process.pid;
const shell = self + 1;
const terminal = self + 2;
const psArgs = ["powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command"];
const refreshMs = 600_000;
let home;
let moduleId = 0;
const tmuxEnv = { TMUX: process.env.TMUX, TMUX_PANE: process.env.TMUX_PANE };
const networkAttempts = [];

function rejectNetworkCall(attempts, operation) {
  return () => {
    attempts.push(operation);
    assert.fail(`unexpected ${operation}`);
  };
}

before(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-plugin-win-walk-"));
  for (const key of Object.keys(tmuxEnv)) delete process.env[key];
  mock.method(os, "homedir", () => home);
  mock.method(net.Socket.prototype, "connect", rejectNetworkCall(networkAttempts, "socket connection"));
  mock.method(net.Server.prototype, "listen", rejectNetworkCall(networkAttempts, "server listener"));
  mock.method(http, "request", rejectNetworkCall(networkAttempts, "HTTP request"));
  mock.method(globalThis, "fetch", rejectNetworkCall(networkAttempts, "fetch"));
  syncBuiltinESMExports();
});
after(() => {
  try {
    assert.equal(networkAttempts.length, 0, `unexpected network calls: ${networkAttempts.join(", ")}`);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    for (const [key, value] of Object.entries(tmuxEnv)) {
      if (value !== undefined) process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("issue #1462: the network guard counts calls even when its error is caught", () => {
  const attempts = [];
  assert.throws(rejectNetworkCall(attempts, "server listener"), /unexpected server listener/);
  assert.deepEqual(attempts, ["server listener"]);
});

async function instrument(file, names) {
  let source = fs.readFileSync(path.join(root, file), "utf8");
  if (file.endsWith(".ts")) source = stripTypeScriptTypes(source);
  source = source.replace(/from "(\.\/[^"\n]+)"/g, (_match, relative) =>
    `from ${JSON.stringify(pathToFileURL(path.resolve(root, path.dirname(file), relative)).href)}`);
  // Each load gets its own module-level process metadata cache.
  const bytes = Buffer.from(`${source}\nexport { ${names} };\n// ${++moduleId}\n`);
  return import(`data:text/javascript;base64,${bytes.toString("base64")}`);
}

function selectExtensionPlatform(t, platform) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...descriptor, value: platform });
  t.after(() => Object.defineProperty(process, "platform", descriptor));
}

function mockProcessCommands(t, execute) {
  const command = t.mock.method(childProcess, "execFileSync", execute);
  const shellCommand = t.mock.method(childProcess, "execSync", () => assert.fail("unexpected shell command"));
  syncBuiltinESMExports();
  t.after(() => {
    const shellCalls = shellCommand.mock.callCount();
    command.mock.restore();
    shellCommand.mock.restore();
    syncBuiltinESMExports();
    assert.equal(shellCalls, 0, "unexpected shell command");
  });
  return command.mock;
}

function loadExtension(agent) {
  return instrument(extensionFile(agent), "buildWindowsProcessSnapshotScript, getWindowsProcessSnapshot, getProcessMetadata");
}

async function loadExtensionEvents(t, agent, now) {
  const handlers = new Map();
  const payloads = [];
  const core = require(`../hooks/${agent}-extension-core.js`);
  const attach = core.attach;
  t.mock.method(core, "attach", (api, deps) => attach(api, {
    ...deps,
    postState: async (payload) => { payloads.push(payload); return true; },
  }));
  t.mock.method(performance, "now", now);
  const extension = await loadExtension(agent);
  extension.default({ on: (name, handler) => handlers.set(name, handler) });
  return {
    payloads,
    async report(hasUI = true) {
      // Shutdown waits for delivery in both cores and rebuilds metadata.
      await handlers.get("session_shutdown")({}, { hasUI });
      return payloads.at(-1);
    },
  };
}

function runHermes(platform, code, fixture = {}, timeout = 20_000) {
  const python = hostPlatform === "win32" ? "python" : "python3";
  const result = childProcess.spawnSync(python, ["-"], {
    cwd: root,
    env: {
      ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
      HERMES_HOME: home, PYTHONDONTWRITEBYTECODE: "1",
    },
    windowsHide: true,
    timeout,
    input: String.raw`
import importlib.util
import json
import os
import socket
import sys
import types

network_attempts = []
def reject_network_call(operation):
    def reject(*args, **kwargs):
        network_attempts.append(operation)
        raise AssertionError(f"unexpected socket.{operation}")
    return reject

for operation in ("connect", "connect_ex", "bind", "listen"):
    setattr(socket.socket, operation, reject_network_call(operation))

os.environ.pop("TMUX", None)
os.environ.pop("TMUX_PANE", None)
spec = importlib.util.spec_from_file_location("hermes_plugin", ${JSON.stringify(hermesFile)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
mod._platform_key = lambda: ${JSON.stringify(platform)}
fixture = json.loads(${JSON.stringify(JSON.stringify(fixture))})
${code}
assert not network_attempts, f"unexpected network calls: {network_attempts}"
`,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

function row(pid, ppid = 0, name = "node.exe") {
  return { ProcessId: pid, ParentProcessId: ppid, Name: name, CommandLine: null, StartIdentity: "ignored" };
}
function snapshot(processes, selfNotFound = false) {
  return JSON.stringify({
    processes,
    selfNotFound,
    foreground: { pid: terminal + 100, className: "CASCADIA_HOSTING_WINDOW_CLASS", processName: "WindowsTerminal.exe" },
  });
}

const terminalChains = [
  { middle: "powershell.exe", outer: "WindowsTerminal.exe", extensionSource: shell },
  { middle: "bash.exe", outer: "mintty.exe", extensionSource: terminal },
  { middle: "", outer: "WindowsTerminal.exe", extensionSource: terminal },
];
const chainRows = ({ middle, outer }) => [row(self, shell), row(shell, terminal, middle), row(terminal, 0, outer)];
const completeChain = snapshot(chainRows(terminalChains[0]));
const parseFixtures = [
  { label: "array", output: snapshot([row(self, shell), row(shell, 0, "Cmd.exe")]), pids: [self, shell] },
  { label: "single object", output: snapshot(row(self)), pids: [self] },
  { label: "selfNotFound overrides rows", output: snapshot([row(self)], true), pids: [] },
  { label: "blank", output: " \n\t", pids: [] },
  { label: "malformed JSON", output: "{", pids: [] },
  { label: "empty processes", output: snapshot([]), pids: [] },
  { label: "missing start PID", output: snapshot([row(shell)]), pids: [] },
];

test("issue #1462: the four copies generate byte-identical scripts", async () => {
  const inputs = [
    [4321, 12], [999, 500], [0x80000000, 8], [0, 8], [12],
    [1.5, 8], ["12", 8], [12, 0], [12, 1.5], [12, "8"], [true, 8], [12, null],
  ];
  const modules = [
    await loadExtension("pi"),
    await loadExtension("omp"),
    await instrument(opencodeFile, "buildWindowsProcessSnapshotScript"),
  ];
  for (const args of inputs) {
    const expected = Buffer.from(buildWindowsProcessSnapshotScript(...args));
    for (const [index, module] of modules.entries()) {
      const actual = Buffer.from(module.buildWindowsProcessSnapshotScript(...args));
      assert.ok(actual.equals(expected), `${["Pi", "OMP", "OpenCode"][index]} script for ${JSON.stringify(args)} differs from shared-process.js`);
    }
  }
  const hermes = runHermes("win32", String.raw`
sys.stdout.buffer.write(b"\0".join(
    mod._build_windows_process_snapshot_script(*args).encode("utf-8") for args in fixture
))
`, inputs);
  const expected = Buffer.from(inputs.map((args) => buildWindowsProcessSnapshotScript(...args)).join("\0"));
  assert.ok(hermes.equals(expected), "Hermes scripts differ from shared-process.js");
});

test("issue #1462: the deployed plugin sources omit WMI and Pi/OMP stay aligned", () => {
  for (const file of [extensionFile("pi"), extensionFile("omp"), opencodeFile, hermesFile]) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, file), "utf8"), /Get-CimInstance|Get-WmiObject/i, file);
  }
  const body = (agent) => fs.readFileSync(path.join(root, extensionFile(agent)), "utf8")
    .split("const core = ")[1].split("\nexport default function ")[0];
  assert.equal(body("pi"), body("omp"));
});

function assertWindowsCommand(call, startPid, maxDepth) {
  const [command, args, options] = call.arguments;
  assert.deepEqual([command, ...args.slice(0, -1)], psArgs);
  assert.ok(Buffer.from(args.at(-1)).equals(Buffer.from(buildWindowsProcessSnapshotScript(startPid, maxDepth))),
    `expected the shared script for PID ${startPid}, depth ${maxDepth}`);
  assert.equal(options.timeout, 3000);
  assert.equal(options.windowsHide, true);
  assert.equal(options.encoding, "utf8");
}

for (const agent of ["pi", "omp"]) {
  test(`issue #1462: ${agent} runs the bounded command and parses the Windows result`, async (t) => {
    selectExtensionPlatform(t, "win32");
    let output;
    const calls = mockProcessCommands(t, () => {
      if (output instanceof Error) throw output;
      return output;
    });
    const extension = await loadExtension(agent);
    for (const { label, output: text, pids } of parseFixtures) {
      output = text;
      assert.deepEqual([...extension.getWindowsProcessSnapshot(self).keys()], pids, label);
    }
    for (const code of ["ETIMEDOUT", "ENOENT"]) {
      output = Object.assign(new Error(code), { code });
      assert.equal(extension.getWindowsProcessSnapshot(self).size, 0, code);
    }
    assert.equal(calls.callCount(), parseFixtures.length + 2);
    for (const call of calls.calls) assertWindowsCommand(call, self, 12);
  });

  for (const chain of terminalChains) {
    test(`issue #1462: ${agent} walks through ${chain.middle || "an unnamed process"} to ${chain.outer}`, async (t) => {
      selectExtensionPlatform(t, "win32");
      const calls = mockProcessCommands(t, () => snapshot(chainRows(chain)));
      const { report, payloads } = await loadExtensionEvents(t, agent, () => 0);
      assert.equal(calls.callCount(), 0, "module evaluation and registration");
      await report(false);
      assert.equal(calls.callCount(), 0, "shouldReport declined");
      assert.equal(payloads.length, 0);
      const payload = await report();
      assert.deepEqual(payload.pid_chain, [self, shell, terminal]);
      assert.equal(payload.source_pid, chain.extensionSource);
      assert.equal(calls.callCount(), 1);
    });
  }

  test(`issue #1462: ${agent} refreshes cwd on the outer TTL and rechecks a complete chain after ten minutes`, async (t) => {
    selectExtensionPlatform(t, "win32");
    let now = 0;
    let cwd = "C:\\first";
    t.mock.method(process, "cwd", () => cwd);
    const queryDuration = 900;
    const outputs = [completeChain, snapshot(row(self))];
    const calls = mockProcessCommands(t, () => {
      now += queryDuration;
      return outputs.shift();
    });
    const { report } = await loadExtensionEvents(t, agent, () => now);
    assert.equal((await report()).source_pid, shell);
    cwd = "C:\\second";
    now = 1999;
    assert.equal((await report()).cwd, "C:\\first");
    now = 2000;
    assert.equal((await report()).cwd, cwd);
    now = 10_000;
    assert.equal((await report()).source_pid, shell);
    now = refreshMs;
    assert.equal((await report()).source_pid, shell);
    assert.equal(calls.callCount(), 1, "refresh is measured from query completion");
    now = refreshMs + queryDuration;
    assert.equal((await report()).source_pid, shell, "outer TTL still applies");
    assert.equal(calls.callCount(), 1);
    now = refreshMs + 2000;
    await report(false);
    assert.equal(calls.callCount(), 1, "an expired cache is refreshed by eligible events only");
    const payload = await report();
    assert.deepEqual(payload.pid_chain, [self]);
    assert.equal(payload.source_pid, undefined);
    assert.equal(calls.callCount(), 2);
  });

  test(`issue #1462: ${agent} doubles backoff from the end of a timeout and caps it at ten minutes`, async (t) => {
    selectExtensionPlatform(t, "win32");
    let now = 0;
    const calls = mockProcessCommands(t, () => {
      now += 3000;
      throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
    });
    const { getProcessMetadata } = await loadExtension(agent);
    const read = () => getProcessMetadata(() => now);
    assert.deepEqual(read().pidChain, [self]);
    assert.equal(read().sourcePid, undefined);
    const delays = [30_000, 60_000, 120_000, 240_000, 480_000, refreshMs, refreshMs];
    for (const [index, delay] of delays.entries()) {
      const due = now + delay;
      now = due - 2000;
      read();
      assert.equal(calls.callCount(), index + 1, `before retry ${index + 1}`);
      now = due;
      read();
      assert.equal(calls.callCount(), index + 2, `at retry ${index + 1}`);
    }
  });

  test(`issue #1462: ${agent} retains the last observed chain across failures and resets backoff on recovery`, async (t) => {
    selectExtensionPlatform(t, "win32");
    let now = 0;
    let output = snapshot([row(self)]);
    const calls = mockProcessCommands(t, () => output);
    const { report } = await loadExtensionEvents(t, agent, () => now);
    assert.equal((await report()).source_pid, undefined);
    output = completeChain;
    now = 28_000;
    assert.equal((await report()).source_pid, undefined);
    assert.equal(calls.callCount(), 1);
    now = 30_000;
    assert.equal((await report()).source_pid, shell);
    assert.equal(calls.callCount(), 2);

    output = "";
    now += refreshMs;
    const failed = await report();
    assert.equal(failed.source_pid, shell);
    assert.deepEqual(failed.pid_chain, [self, shell, terminal]);
    assert.equal(calls.callCount(), 3);
    output = snapshot([row(self, shell), row(shell, terminal, "helper.exe")]);
    now += 28_000;
    assert.equal((await report()).source_pid, shell);
    assert.equal(calls.callCount(), 3);
    now += 2000;
    assert.deepEqual((await report()).pid_chain, [self, shell]);
    assert.equal((await report()).source_pid, undefined);
    assert.equal(calls.callCount(), 4);

    output = "";
    now += 60_000;
    const stillPartial = await report();
    assert.deepEqual(stillPartial.pid_chain, [self, shell]);
    assert.equal(stillPartial.source_pid, undefined);
    assert.equal(calls.callCount(), 5);
  });

  for (const [label, rows] of [
    ["editor", [row(self, shell), row(shell, 0, "Cursor.exe")]],
    ["system boundary", [row(self, shell), row(shell, 0, "explorer.exe")]],
    ["depth limit", Array.from({ length: 12 }, (_, i) => row(self + i, i === 11 ? 0 : self + i + 1))],
    ["depth limit with a further parent", Array.from({ length: 12 }, (_, i) => row(self + i, self + i + 1))],
  ]) {
    test(`issue #1462: ${agent} treats the ${label} as a complete walk`, async (t) => {
      selectExtensionPlatform(t, "win32");
      let now = 0;
      const calls = mockProcessCommands(t, () => snapshot(rows));
      const { getProcessMetadata } = await loadExtension(agent);
      const read = () => getProcessMetadata(() => now);
      assert.deepEqual(read().pidChain, rows.map((item) => item.ProcessId));
      assert.equal(read().sourcePid, label === "editor" ? shell : undefined);
      now = refreshMs - 2000;
      read();
      assert.equal(calls.callCount(), 1);
      now = refreshMs;
      read();
      assert.equal(calls.callCount(), 2);
    });
  }

  test(`issue #1462: ${agent} ignores wall-clock rollback`, async (t) => {
    selectExtensionPlatform(t, "win32");
    let now = 0;
    let wall = 1_000_000;
    t.mock.method(Date, "now", () => wall);
    const calls = mockProcessCommands(t, () => snapshot(row(self)));
    const { report } = await loadExtensionEvents(t, agent, () => now);
    await report();
    wall -= 500_000;
    now = 28_000;
    await report();
    assert.equal(calls.callCount(), 1);
    now = 30_000;
    await report();
    assert.equal(calls.callCount(), 2);
  });

  test(`issue #1462: ${agent} keeps the two-second POSIX ps cache`, async (t) => {
    selectExtensionPlatform(t, "linux");
    let now = 0;
    const calls = mockProcessCommands(t, (_, args) => ({
      [self]: `${shell} /usr/bin/node`,
      [shell]: `${terminal} /usr/bin/gnome-terminal`,
      [terminal]: "0 /usr/bin/systemd",
    })[args.at(-1)]);
    const { report } = await loadExtensionEvents(t, agent, () => now);
    const first = await report();
    assert.equal(first.source_pid, shell);
    assert.deepEqual(first.pid_chain, [self, shell]);
    now = 1999;
    assert.deepEqual(await report(), first);
    assert.equal(calls.callCount(), 3);
    now = 2000;
    assert.deepEqual(await report(), first);
    assert.equal(calls.callCount(), 6);
    for (const [index, call] of calls.calls.entries()) {
      const [command, args] = call.arguments;
      assert.equal(command, "ps");
      assert.deepEqual(args, ["-o", "ppid=", "-o", "comm=", "-p", String(self + index % 3)]);
    }
  });
}

function loadOpencodeCore(file = opencodeFile) {
  return import(pathToFileURL(path.resolve(root, file)).href);
}

function useWindowsOpencode(t, execute) {
  const platform = t.mock.method(os, "platform", () => "win32");
  const originalBun = Object.getOwnPropertyDescriptor(globalThis, "Bun");
  Object.defineProperty(globalThis, "Bun", {
    value: { serve: () => ({ port: 12345, stop() {} }) },
    configurable: true,
  });
  t.after(() => {
    platform.mock.restore();
    syncBuiltinESMExports();
    if (originalBun) Object.defineProperty(globalThis, "Bun", originalBun);
    else delete globalThis.Bun;
  });
  return mockProcessCommands(t, execute);
}

async function initOpencode(t, plugin) {
  const handlers = await plugin({});
  t.after(async () => {
    await handlers.dispose();
    await plugin.__test.closeBridgeForTest();
    await plugin.__test.flushDebugLog();
  });
  return handlers;
}

test("issue #1462: OpenCode preserves Windows ancestry nodes and ignores the foreground window", async () => {
  const { parseWindowsProcessSnapshot, resolveWindowsStableProcess } = await loadOpencodeCore();
  for (const { label, output, pids } of parseFixtures) {
    assert.deepEqual([...parseWindowsProcessSnapshot(output, self).keys()], pids, label);
  }
  for (const chain of terminalChains) {
    const map = parseWindowsProcessSnapshot(snapshot(chainRows(chain)), self);
    const result = resolveWindowsStableProcess(self, map);
    assert.deepEqual(result.pidChain, [self, shell, terminal]);
    assert.equal(result.stablePid, terminal);
  }
});

test("issue #1462: the OpenCode v1 and MiMo entrypoints each query once per factory", async (t) => {
  const calls = useWindowsOpencode(t, () => completeChain);
  const entries = ["opencode", "mimocode"];
  const plugins = await Promise.all(entries.map(async (agent) =>
    (await loadOpencodeCore(`hooks/${agent}-plugin/index.mjs`)).default));
  assert.equal(calls.callCount(), 0);
  for (const plugin of plugins) {
    await initOpencode(t, plugin);
    await initOpencode(t, plugin);
    assert.deepEqual(plugin.__test._pidChain, [self, shell, terminal]);
  }
  assert.equal(calls.callCount(), 2);
  for (const call of calls.calls) assertWindowsCommand(call, self, 10);
});

test("issue #1462: OpenCode v1 keeps its host PID fallback on a failed query", async (t) => {
  const calls = useWindowsOpencode(t, () => "");
  const { createOpencodeFamilyPlugin } = await loadOpencodeCore();
  for (const code of ["blank", "ETIMEDOUT", "ENOENT"]) {
    calls.mockImplementation(() => {
      if (code === "blank") return "";
      throw Object.assign(new Error(code), { code });
    });
    const plugin = createOpencodeFamilyPlugin({
      agentId: "opencode", hookSource: "opencode-plugin", logFileName: `fallback-${code}.log`, sessionIdPrefix: "opencode:",
    });
    await initOpencode(t, plugin);
    assert.deepEqual(plugin.__test._pidChain, []);
    await plugin.__test.flushDebugLog();
    assert.match(fs.readFileSync(plugin.__test._debugLogPath, "utf8"), new RegExp(`PID resolved stable=${self} `));
  }
  assert.equal(calls.callCount(), 3);
});

test("issue #1462: OpenCode v2 setup and inert v1 managed copies never query", async (t) => {
  const calls = useWindowsOpencode(t, () => "");
  const v2 = (await loadOpencodeCore("hooks/opencode-plugin-v2/index.mjs")).default;
  const dispose = await v2.setup({});
  await dispose();

  const familyDir = path.join(home, "generations", "a".repeat(64), "opencode-family-plugin");
  fs.mkdirSync(familyDir, { recursive: true });
  for (const file of ["core.mjs", "session-ids.mjs"]) {
    fs.copyFileSync(path.join(root, path.dirname(opencodeFile), file), path.join(familyDir, file));
  }
  const corePath = path.join(familyDir, "core.mjs");
  const { createOpencodeFamilyPlugin, evaluateManagedLayoutGate } = await loadOpencodeCore(corePath);
  assert.equal(evaluateManagedLayoutGate(pathToFileURL(corePath).href).reason, "owner-record-missing");
  const plugin = createOpencodeFamilyPlugin({
    agentId: "opencode", hookSource: "opencode-plugin", logFileName: "inert.log", sessionIdPrefix: "opencode:",
  });
  await initOpencode(t, plugin);
  assert.equal(calls.callCount(), 0);
  assert.equal(fs.existsSync(plugin.__test._debugLogPath), false);
});

test("issue #1462: Hermes invokes one hidden bounded command from the selected PID and handles native output", () => {
  const result = JSON.parse(runHermes("win32", String.raw`
import subprocess

calls = []
# Model Windows flags even when running the fixture on a POSIX test host.
mod.os = types.SimpleNamespace(name="nt", environ=os.environ)
subprocess.CREATE_NO_WINDOW = 0x08000000

def fake_run(args, **kwargs):
    calls.append([args, kwargs])
    if response == "ETIMEDOUT":
        raise subprocess.TimeoutExpired(args, kwargs["timeout"])
    if response == "ENOENT":
        raise FileNotFoundError(args[0])
    return types.SimpleNamespace(returncode=int(response == "nonzero"), stdout=output)

subprocess.run = fake_run
results = []
for response, output in fixture["responses"]:
    results.append(list(mod._query_windows_process_snapshot(fixture["pid"])))
print(json.dumps({"calls": calls, "results": results}))
`, {
    pid: self,
    responses: [
      ...parseFixtures.map(({ output }) => ["success", output]),
      ["ETIMEDOUT", ""], ["ENOENT", ""], ["nonzero", snapshot(row(self))],
    ],
  }));
  assert.deepEqual(result.results, [...parseFixtures.map(({ pids }) => pids), [], [], []]);
  assert.equal(result.calls.length, parseFixtures.length + 3);
  for (const [args, options] of result.calls) {
    assert.deepEqual(args.slice(0, -1), psArgs);
    assert.ok(Buffer.from(args.at(-1)).equals(Buffer.from(buildWindowsProcessSnapshotScript(self, 8))));
    assert.equal(options.timeout, 5);
    assert.equal(options.creationflags, 0x08000000);
    assert.equal(options.encoding, "utf-8");
  }
});

test("issue #1462: Hermes retains unnamed and root nodes and uses the native command line to detect editors", () => {
  const customEditor = row(shell, 0, "Electron.exe");
  const result = JSON.parse(runHermes("win32", String.raw`
calls = []
def fake_run(args, timeout):
    calls.append(args)
    return types.SimpleNamespace(returncode=0, stdout=output)
mod._run_process_command = fake_run

meta = []
for output in fixture["outputs"]:
    meta.append(mod._resolve_process_metadata(fixture["pid"]))
print(json.dumps({"calls": len(calls), "meta": meta}))
`, {
    pid: self,
    outputs: [
      ...terminalChains.map((chain) => snapshot(chainRows(chain))),
      snapshot([row(self, shell), row(shell, 0, "Code.exe")]),
      snapshot([row(self, shell), { ...customEditor, CommandLine: '"C:\\Apps\\Visual Studio Code\\Electron.exe"' }]),
      snapshot([row(self, shell), customEditor]),
    ],
  }));
  assert.equal(result.calls, 6);
  assert.deepEqual(result.meta, [
    ...terminalChains.map(() => ({ source_pid: terminal, pid_chain: [self, shell, terminal] })),
    { source_pid: shell, pid_chain: [self, shell], editor: "code" },
    { source_pid: shell, pid_chain: [self, shell], editor: "code" },
    { pid_chain: [self, shell] },
  ]);
});

test("issue #1462: Hermes publishes process metadata while debug logging is blocked", () => {
  const meta = JSON.parse(runHermes("win32", String.raw`
import threading

mod.os.getpid = lambda: fixture["pid"]
mod._run_process_command = lambda *args, **kwargs: types.SimpleNamespace(returncode=0, stdout=fixture["good"])
mod._debug_enabled = lambda: True
log_started = threading.Event()
append_log = mod._append_log

def observe_log(*args, **kwargs):
    log_started.set()
    append_log(*args, **kwargs)

mod._append_log = observe_log
worker = threading.Thread(target=mod._resolve_process_meta_background, daemon=True)
with mod._log_lock:
    worker.start()
    assert log_started.wait(5), "resolver did not reach debug logging"
    assert worker.is_alive(), "debug logging should wait for the lock"
    meta = mod._cached_process_meta()
worker.join(5)
assert not worker.is_alive(), "resolver did not finish after the log lock was released"
assert mod._log_path().is_file(), "resolver did not write the debug log"
print(json.dumps(meta))
`, { pid: self, good: completeChain }));
  assert.deepEqual(meta, { pid_chain: [self, shell, terminal], source_pid: terminal });
});

test("issue #1462: Hermes samples tmux once and stops its Windows retries on success or exhaustion", () => {
  const result = JSON.parse(runHermes("win32", String.raw`
import subprocess

os.environ["TMUX"] = "/tmp/test-tmux,7,0"
os.environ["TMUX_PANE"] = "%7"
mod.os.getpid = lambda: fixture["pid"]
mod._append_log = lambda *args, **kwargs: None

def run_attempts(outputs):
    calls = []
    tmux_calls = []
    waits = []
    mod._process_meta = {}
    mod._process_meta_resolved = False
    responses = iter(outputs)
    def fake_run(args, timeout):
        calls.append([args[0], timeout])
        assert args[0] == "powershell.exe" and "Get-Process" not in args[-1]
        return types.SimpleNamespace(returncode=0, stdout=next(responses))
    def fake_tmux(args, **kwargs):
        tmux_calls.append(args)
        if len(tmux_calls) > 1:
            raise subprocess.TimeoutExpired(args, kwargs["timeout"])
        return types.SimpleNamespace(stdout="/dev/pts/7\n")
    def wait(delay):
        waits.append([delay, mod._cached_process_meta()])
    subprocess.run = fake_tmux
    mod._run_process_command = fake_run
    mod._resolve_process_meta_background(wait)
    return {"calls": calls, "tmuxCalls": tmux_calls, "waits": waits, "meta": mod._cached_process_meta()}

good = fixture["good"]
print(json.dumps([
    run_attempts([good]),
    run_attempts(["", good]),
    run_attempts(["", "", ""]),
]))
`, { pid: self, good: completeChain }));
  const tmux = { tmux_socket: "/tmp/test-tmux", tmux_client: "/dev/pts/7" };
  const tmuxCalls = [["tmux", "list-clients", "-t", "%7", "-F", "#{client_tty}"]];
  const resolved = { ...tmux, pid_chain: [self, shell, terminal], source_pid: terminal };
  const query = ["powershell.exe", 5];
  assert.deepEqual(result, [
    { calls: [query], tmuxCalls, waits: [], meta: resolved },
    { calls: [query, query], tmuxCalls, waits: [[5, tmux]], meta: resolved },
    { calls: [query, query, query], tmuxCalls, waits: [[5, tmux], [15, tmux]], meta: tmux },
  ]);
});

test("issue #1462: Hermes keeps tmux fields on direct calls and resolves once in the POSIX background", () => {
  const result = JSON.parse(runHermes("darwin", String.raw`
import subprocess

os.environ["TMUX"] = "/tmp/test-tmux,7,0"
os.environ["TMUX_PANE"] = "%7"
calls = []

def fake_query(pid):
    calls.append(["walk", pid])
    return None

def fake_tmux(args, **kwargs):
    calls.append(args)
    return types.SimpleNamespace(stdout="/dev/pts/7\n")

mod.os.getpid = lambda: fixture
mod._query_process_info = fake_query
mod._append_log = lambda *args, **kwargs: None
subprocess.run = fake_tmux
direct = mod._resolve_process_metadata(fixture)
mod._resolve_process_meta_background(lambda delay: calls.append(["wait", delay]))
print(json.dumps({"calls": calls, "direct": direct, "background": mod._cached_process_meta()}))
`, self));
  const tmux = { tmux_socket: "/tmp/test-tmux", tmux_client: "/dev/pts/7" };
  const calls = [["walk", self], ["tmux", "list-clients", "-t", "%7", "-F", "#{client_tty}"]];
  assert.deepEqual(result, { calls: [...calls, ...calls], direct: tmux, background: tmux });
});

async function startLiveWalkChild(t) {
  const child = childProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], {
    stdio: "ignore", windowsHide: true,
  });
  t.after(() => child.kill());
  await once(child, "spawn");
  return child.pid;
}

function assertLiveWalk(map, pid, depth, diagnostic) {
  const info = map.get(pid);
  assert.match(info?.name ?? "", /\.exe$/i, `expected live child PID ${pid}: ${diagnostic}`);
  assert.equal(info.ppid ?? info.parent_pid, self, `expected a direct parent edge: ${diagnostic}`);
  assert.ok(map.has(self), `expected parent PID ${self}: ${diagnostic}`);
  assert.ok(map.size <= depth, `expected depth <= ${depth}: ${diagnostic}`);
}

for (const [agent, file, depth] of [
  ["pi", extensionFile("pi"), 12],
  ["omp", extensionFile("omp"), 12],
  ["opencode", opencodeFile, 10],
]) {
  test(`issue #1462: ${agent} walks a live Windows child back to its parent`, {
    skip: hostPlatform !== "win32",
  }, async (t) => {
    const pid = await startLiveWalkChild(t);
    const execute = childProcess.execFileSync;
    let commandError;
    let outputBytes = 0;
    const calls = mockProcessCommands(t, (command, args, options) => {
      try {
        assert.deepEqual([command, ...args.slice(0, -1)], psArgs);
        assert.equal(options.timeout, 3000, "production PowerShell timeout");
        assert.equal(options.windowsHide, true, "production PowerShell window visibility");
        // execFileSync forwards PowerShell stderr, even on a zero exit code.
        const output = execute(command, args, { ...options, timeout: 20_000 });
        outputBytes = Buffer.byteLength(output);
        return output;
      } catch (error) {
        commandError = error;
        throw error;
      }
    });
    const { getWindowsProcessSnapshot } = await instrument(file, "getWindowsProcessSnapshot");
    const started = performance.now();
    const map = getWindowsProcessSnapshot(pid);
    const elapsedMs = Math.round(performance.now() - started);
    const diagnostic = `${elapsedMs} ms, Map size ${map.size}`;
    assert.equal(calls.callCount(), 1, `expected one PowerShell invocation: ${diagnostic}`);
    if (commandError) {
      const status = commandError.code ?? `exit code ${commandError.status}`;
      const stderr = String(commandError.stderr ?? "").trim();
      const detail = stderr || (commandError.status == null ? commandError.message : "");
      assert.fail(`${diagnostic}, PowerShell ${status}${detail ? `: ${detail}` : ""}`);
    }
    const outcome = `PowerShell exited with code 0 and ${outputBytes} stdout bytes (see stderr for PowerShell errors)`;
    assertLiveWalk(map, pid, depth, `${diagnostic}, ${outcome}`);
  });
}

test("issue #1462: hermes walks a live Windows child back to its parent", {
  skip: hostPlatform !== "win32",
}, async (t) => {
  const pid = await startLiveWalkChild(t);
  const { records, elapsedMs, outcome, stderr } = JSON.parse(runHermes("win32", String.raw`
import subprocess
import time

real_command = mod._run_process_command
real_run = subprocess.run
outcome = "PowerShell was not invoked"
stderr = ""

def observe_subprocess(args, **kwargs):
    global outcome, stderr
    try:
        assert kwargs.get("creationflags") == subprocess.CREATE_NO_WINDOW, "expected CREATE_NO_WINDOW"
        result = real_run(args, **kwargs)
    except subprocess.TimeoutExpired:
        outcome = "PowerShell timed out (TimeoutExpired)"
        raise
    except Exception as error:
        outcome = f"{type(error).__name__}: {error}"
        raise
    outcome = f"PowerShell exited with code {result.returncode} and {len(result.stdout.encode('utf-8'))} stdout bytes"
    stderr = result.stderr.strip()
    return result

def run_with_test_budget(args, timeout):
    assert args[:-1] == ${JSON.stringify(psArgs)}, "expected hidden PowerShell command"
    assert timeout == 5.0, f"expected production PowerShell timeout of 5.0 s, got {timeout}"
    return real_command(args, timeout=20.0)

subprocess.run = observe_subprocess
mod._run_process_command = run_with_test_budget
started = time.monotonic()
try:
    snapshot = mod._query_windows_process_snapshot(fixture)
except AssertionError as error:
    snapshot = {}
    outcome = f"{type(error).__name__}: {error}"
print(json.dumps({
    "records": list(snapshot.items()),
    "elapsedMs": round((time.monotonic() - started) * 1000),
    "outcome": outcome,
    "stderr": stderr,
}))
`, pid, 30_000));
  const map = new Map(records);
  const diagnostic = `${elapsedMs} ms, Map size ${map.size}, ${outcome}`;
  assertLiveWalk(map, pid, 8, stderr ? `${diagnostic}: ${stderr}` : diagnostic);
});
