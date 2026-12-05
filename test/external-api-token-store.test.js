"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createExternalApiTokenStore, tokensEqual } = require("../src/network/external-api-token-store");

test("private atomic token storage persists independently and a failed rotation preserves the old token", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-api-token-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "token.json");
  const store = createExternalApiTokenStore({ filePath });
  const token = store.ensure();
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.equal(createExternalApiTokenStore({ filePath }).read(), token);
  if (process.platform !== "win32") assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  const failingFs = Object.create(fs);
  failingFs.renameSync = () => { throw new Error("test disk failure"); };
  const failing = createExternalApiTokenStore({ filePath, fs: failingFs });
  assert.throws(() => failing.rotate(), { code: "TOKEN_WRITE_FAILED" });
  assert.equal(store.read(), token);
  assert.deepEqual(fs.readdirSync(directory), ["token.json"]);
  const rotated = store.rotate();
  assert.notEqual(rotated, token);
  assert.ok(tokensEqual(rotated, store.read()));
  assert.ok(!tokensEqual(token, rotated));
});

test("corrupt credentials are preserved until explicit rotation, and symlinks are refused", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "clawd-api-token-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "token.json"); fs.writeFileSync(filePath, "invalid record");
  const store = createExternalApiTokenStore({ filePath });
  assert.throws(() => store.ensure(), { code: "TOKEN_UNREADABLE" });
  assert.equal(fs.readFileSync(filePath, "utf8"), "invalid record");
  assert.match(store.rotate(), /^[a-f0-9]{64}$/);
  if (process.platform !== "win32") {
    const link = path.join(directory, "link.json"); fs.symlinkSync(filePath, link);
    const linked = createExternalApiTokenStore({ filePath: link });
    assert.throws(() => linked.ensure(), { code: "TOKEN_INVALID" });
    assert.throws(() => linked.rotate(), { code: "TOKEN_INVALID" });
  }
});
