"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createExternalApiClientStore, MAX_CLIENTS } = require("../src/network/external-api-token-store");

function setup(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-api-client-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "credentials.json");
  return { filePath, directory, store: createExternalApiClientStore({ filePath, ...options }) };
}

test("each client has a distinct token, default read-only grants and hash-only private persistence", t => {
  const { store, filePath } = setup(t);
  const keyboard = store.create({ name: "Desk keyboard", scopes: ["state", "focus"] });
  const watcher = store.create({ name: "Read-only script" });
  assert.notEqual(keyboard.token, watcher.token);
  assert.notEqual(keyboard.client.id, watcher.client.id);
  assert.deepEqual(watcher.client.scopes, ["state"]);
  assert.deepEqual(store.authenticate(keyboard.token).client.scopes, ["state", "focus"]);
  assert.deepEqual(store.authenticate(watcher.token).client.scopes, ["state"]);
  const saved = fs.readFileSync(filePath, "utf8");
  assert.ok(!saved.includes(keyboard.token) && !saved.includes(watcher.token));
  assert.ok(!JSON.stringify(store.list()).includes("tokenHash"));
  if (process.platform !== "win32") assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  const reopened = createExternalApiClientStore({ filePath });
  assert.deepEqual(reopened.list(), store.list());
  assert.equal(reopened.authenticate(watcher.token).client.id, watcher.client.id);
});

test("targeted permission edits, rotation and revocation survive restart without changing another client", t => {
  const { store, filePath } = setup(t);
  const a = store.create({ name: "A", scopes: ["state", "focus", "approve"] });
  const b = store.create({ name: "B", scopes: ["state", "approve"] });
  store.update({ id: a.client.id, name: "A read-only", scopes: ["state"] });
  assert.deepEqual(store.authenticate(a.token).client.scopes, ["state"]);
  const rotated = store.rotate({ id: a.client.id });
  assert.equal(rotated.client.id, a.client.id);
  assert.equal(store.authenticate(a.token), null);
  assert.equal(store.authenticate(b.token).client.id, b.client.id);
  store.revoke({ id: a.client.id });
  const restarted = createExternalApiClientStore({ filePath });
  assert.equal(restarted.authenticate(rotated.token), null);
  assert.equal(restarted.authenticate(b.token).client.id, b.client.id);
  assert.equal(restarted.list().length, 1);
});

test("legacy migration preserves only the existing grants once and cannot resurrect a revoked shared token", t => {
  let legacyGrants = ["state", "focus"];
  const { store, filePath } = setup(t, { legacyScopes: () => legacyGrants });
  const oldToken = "a".repeat(64);
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, kind: "clawd.external-session-api", token: oldToken }));
  const migrated = store.ensure()[0];
  assert.equal(migrated.origin, "legacy");
  assert.deepEqual(migrated.scopes, ["state", "focus"]);
  assert.equal(store.authenticate(oldToken).client.id, migrated.id);
  assert.equal(JSON.parse(fs.readFileSync(filePath)).version, 2);
  assert.ok(!fs.readFileSync(filePath, "utf8").includes(oldToken));
  legacyGrants = ["state", "focus", "approve"];
  assert.deepEqual(store.ensure()[0].scopes, ["state", "focus"]);
  store.revoke({ id: migrated.id });
  const restarted = createExternalApiClientStore({ filePath, legacyScopes: () => legacyGrants });
  assert.deepEqual(restarted.ensure(), []);
  assert.equal(restarted.authenticate(oldToken), null);
});

test("failed rotation, permission edits and revocation leave the old credentials and grants intact", t => {
  const { store, filePath, directory } = setup(t);
  const issued = store.create({ name: "Keep working", scopes: ["state", "approve"] });
  const original = fs.readFileSync(filePath, "utf8");
  const failingFs = Object.create(fs); failingFs.renameSync = () => { throw new Error("test disk failure"); };
  const failing = createExternalApiClientStore({ filePath, fs: failingFs });
  for (const action of [() => failing.rotate({ id: issued.client.id }),
    () => failing.update({ id: issued.client.id, scopes: ["state"] }), () => failing.revoke({ id: issued.client.id })]) {
    assert.throws(action, { code: "TOKEN_WRITE_FAILED" });
    assert.equal(fs.readFileSync(filePath, "utf8"), original);
    assert.deepEqual(store.authenticate(issued.token).client.scopes, ["state", "approve"]);
    assert.deepEqual(fs.readdirSync(directory), ["credentials.json"]);
  }
});

test("invalid names and scopes cannot create broader access or overwrite a client", t => {
  const { store, filePath } = setup(t);
  const issued = store.create({ name: "Original" });
  const original = fs.readFileSync(filePath, "utf8");
  for (const name of ["", " ", "x".repeat(81), "hidden\u202eclient", "bad\ud800"]) assert.throws(() => store.create({ name }), { code: "CLIENT_NAME_INVALID" });
  for (const scopes of [["approve"], ["state", "admin"], ["state", "state"], "approve", null]) {
    assert.throws(() => store.update({ id: issued.client.id, scopes }), { code: "CLIENT_SCOPES_INVALID" });
  }
  assert.equal(fs.readFileSync(filePath, "utf8"), original);
  assert.equal(store.authenticate("invalid"), null);
  assert.throws(() => store.revoke({ id: "unknown" }), { code: "CLIENT_ID_INVALID" });
});

test("corrupt stores and symlinks fail closed and are preserved", t => {
  const { store, filePath } = setup(t);
  for (const corrupt of ["invalid record", "null", '{"version":2,"kind":"clawd.external-session-api","revision":1,"clients":"bad"}']) {
    fs.writeFileSync(filePath, corrupt);
    assert.throws(() => store.ensure());
    assert.throws(() => store.create({ name: "Must not overwrite" }));
    assert.equal(fs.readFileSync(filePath, "utf8"), corrupt);
  }
  if (process.platform !== "win32") {
    const link = filePath + ".link"; fs.symlinkSync(filePath, link);
    const linked = createExternalApiClientStore({ filePath: link });
    assert.throws(() => linked.ensure(), { code: "TOKEN_INVALID" });
  }
});

test("a client limit blocks new credentials without evicting an existing device", t => {
  const { store } = setup(t);
  const first = store.create({ name: "Client 1" });
  for (let i = 1; i < MAX_CLIENTS; i += 1) store.create({ name: "Client " + (i + 1) });
  assert.throws(() => store.create({ name: "Extra client" }), { code: "CLIENT_LIMIT" });
  assert.equal(store.authenticate(first.token).client.id, first.client.id);
  assert.equal(store.list().length, MAX_CLIENTS);
});
