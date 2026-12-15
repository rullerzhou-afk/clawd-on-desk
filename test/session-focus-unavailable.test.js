"use strict";

const assert = require("node:assert");
const test = require("node:test");
const { i18n, SUPPORTED_LANGS } = require("../src/i18n");

const {
  canOfferLocalFolder,
  focusUnavailableReasonKey,
} = require("../src/session-focus-unavailable");

test("focusUnavailableReasonKey distinguishes webui, remote, and missing terminal info", () => {
  assert.strictEqual(
    focusUnavailableReasonKey({ sourceType: "local", host: null, platform: "webui" }),
    "sessionFocusUnavailableWebui"
  );
  assert.strictEqual(
    focusUnavailableReasonKey({ sourceType: "ssh", host: "server", platform: null }),
    "sessionFocusUnavailableRemote"
  );
  assert.strictEqual(
    focusUnavailableReasonKey({ sourceType: "local", host: null, platform: null }),
    "sessionFocusUnavailableMissingTerminalInfo"
  );
  assert.strictEqual(
    focusUnavailableReasonKey({ host: null, platform: null }),
    "sessionFocusUnavailableMissingTerminalInfo"
  );
});

test("a live local window check explains blocked jumps, even for a remote CodeBuddy IDE", () => {
  const remote = { sourceType: "ssh", host: "server", agentId: "codebuddy", codebuddyClient: "CodeBuddyIDE" };
  const local = { sourceType: "local", agentId: "codebuddy", codebuddyClient: "CLI" };
  for (const [entry, reason, expected] of [
    [remote, "codebuddy-ambiguous", "sessionFocusCodeBuddyAmbiguous"],
    [remote, "codebuddy-not-found", "sessionFocusCodeBuddyNotFound"],
    [remote, "unconfirmed", "sessionFocusCheckingWindow"],
    [remote, "query-failed", "sessionFocusWindowCheckFailed"],
    [local, "unconfirmed", "sessionFocusCheckingWindow"],
    [local, "query-failed", "sessionFocusWindowCheckFailed"],
    [local, "not-found", "sessionFocusTerminalNotFound"],
    [local, "tmux-client-not-found", "sessionFocusTmuxNotAttached"],
  ]) {
    const key = focusUnavailableReasonKey({ ...entry, focusUnavailableReason: "local-frontend-" + reason });
    assert.strictEqual(key, expected);
    for (const lang of SUPPORTED_LANGS) assert.ok(i18n[lang][key]?.trim(), lang + "." + key);
  }
  assert.strictEqual(focusUnavailableReasonKey({ ...remote, focusUnavailableReason: "unknown" }), "sessionFocusUnavailableRemote");
});

test("additional Codex profiles explain why focus is unavailable", () => {
  assert.strictEqual(
    focusUnavailableReasonKey({ agentId: "codex", codexProfileId: "company", platform: null }),
    "sessionFocusUnavailableCodexProfile"
  );
  assert.strictEqual(
    focusUnavailableReasonKey({ agentId: "codex", codexProfileId: "default", platform: null }),
    "sessionFocusUnavailableMissingTerminalInfo"
  );
  assert.strictEqual(
    focusUnavailableReasonKey({ agentId: "codex", codexProfileId: "company", platform: "webui" }),
    "sessionFocusUnavailableWebui"
  );
});

test("focusUnavailableReasonKey explains a Wayland desktop that cannot raise windows", () => {
  assert.strictEqual(
    focusUnavailableReasonKey({ sourceType: "local", host: null, focusUnavailableReason: "linux-wayland-window-raise" }),
    "sessionFocusUnavailableLinuxWayland"
  );
});

test("webui reason takes precedence when a web session also carries a remote host", () => {
  assert.strictEqual(
    focusUnavailableReasonKey({ sourceType: "ssh", host: "server", platform: "webui" }),
    "sessionFocusUnavailableWebui"
  );
});

test("canOfferLocalFolder allows only local non-webui sessions with cwd", () => {
  assert.strictEqual(canOfferLocalFolder({ sourceType: "local", host: null, platform: null, cwd: "/project" }), true);
  assert.strictEqual(canOfferLocalFolder({ sourceType: "ssh", host: "server", platform: null, cwd: "/project" }), false);
  assert.strictEqual(canOfferLocalFolder({ sourceType: "local", host: null, platform: "webui", cwd: "/project" }), false);
  assert.strictEqual(canOfferLocalFolder({ sourceType: "local", host: null, platform: null, cwd: "" }), false);
});
