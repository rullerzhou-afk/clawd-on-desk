"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const { redactSecrets } = require("../src/secret-redact");

test("redactSecrets masks high-confidence secret shapes", () => {
  const sk = redactSecrets("rotate sk-abcdefghijklmnop1234 now");
  assert.match(sk, /<redacted:token>/);
  assert.doesNotMatch(sk, /sk-abcdefghijklmnop1234/);

  assert.match(redactSecrets("bot 123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef"), /<redacted:telegram-token>/);
  assert.match(redactSecrets("chat 1234567890"), /<redacted:id>/);

  // Provider token prefixes (high confidence).
  assert.match(redactSecrets("gh github_pat_11ABCDEFG0abcdefghijklmn"), /<redacted:token>/);
  assert.match(redactSecrets("key AIzaSyABCDEFGHIJKLMNOPQRSTUVWX1234567"), /<redacted:token>/);
  assert.match(redactSecrets("aws AKIAIOSFODNN7EXAMPLE"), /<redacted:token>/);
});

test("redactSecrets masks env-var, JSON-quoted, single-quoted, and Authorization secrets", () => {
  const cases = [
    "ANTHROPIC_API_KEY=supersecretvalue1234",
    "AWS_SECRET_ACCESS_KEY=supersecretvalue1234",
    "OPENAI_API_KEY=supersecretvalue1234",
    "GITHUB_TOKEN=supersecretvalue1234",
    "ANTHROPIC_API_KEY='shh-value1234'",           // single-quoted value
    '"api_key": "supersecretvalue1234"',            // JSON double-quoted
    "password: hunter2secretpass",
    "client_secret=supersecretvalue1234",
    "Authorization: Basic dXNlcjpwYXNzd29yZA==",    // scheme redacted only inside the header
    "Authorization: Bearer abcdef1234567890token",
    'Authorization: Digest username="Mufasa", realm="r", response="RESPSECRET1234"', // multi-param header
    '{"api_key":"abc\\"TAILSECRET1234"}',           // JSON value with an escaped quote
  ];
  for (const c of cases) {
    const r = redactSecrets(c);
    assert.doesNotMatch(
      r,
      /supersecretvalue1234|hunter2secretpass|shh-value1234|dXNlcjpwYXNzd29yZA|abcdef1234567890token|RESPSECRET1234|TAILSECRET1234/,
      `leaked: ${c} -> ${r}`,
    );
    assert.match(r, /redacted/i, `not redacted: ${c} -> ${r}`);
  }
});

test("redactSecrets does not over-redact ordinary prose or key=value text", () => {
  // There is NO bare Bearer/Basic rule (only inside an Authorization header), so
  // ordinary prose containing those words must survive verbatim.
  assert.equal(redactSecrets("Use basic authentication for the API"), "Use basic authentication for the API");
  assert.equal(redactSecrets("The bearer carries documents"), "The bearer carries documents");
  // Non-secret keys survive so summaries stay legible — including keys that only
  // *end* with a secret-ish word (no arbitrary-prefix redaction).
  assert.equal(redactSecrets("favorite_cookie=chocolate-chip"), "favorite_cookie=chocolate-chip");
  assert.equal(redactSecrets("my_token=some-config-value"), "my_token=some-config-value");
  assert.equal(redactSecrets("width=120"), "width=120");
  assert.equal(redactSecrets("timeout=30 retries=3"), "timeout=30 retries=3");
  assert.equal(redactSecrets("mode=intercept"), "mode=intercept");
  assert.equal(redactSecrets("Token Ring network"), "Token Ring network");
  assert.equal(redactSecrets("Run the test suite in ./src"), "Run the test suite in ./src");
});

test("redactSecrets coerces non-strings safely", () => {
  assert.equal(redactSecrets(null), "");
  assert.equal(redactSecrets(undefined), "");
  assert.equal(redactSecrets(42), "42");
});

// A Slack Incoming Webhook URL is a bearer credential: anyone holding it can
// post to that channel. Clawd's own Slack notifier posts *into* that channel,
// so an agent quoting the URL would publish the key to its own lock.
test("redactSecrets masks Slack webhook URLs", () => {
  const url = "https://hooks.slack.com/services/T00000000/B00000000/EXAMPLEexampleEXAMPLEexam";
  const out = redactSecrets(`deploy with ${url} now`);
  assert.doesNotMatch(out, /EXAMPLEexampleEXAMPLEexam/);
  assert.doesNotMatch(out, /T00000000/);
  assert.match(out, /<redacted:slack-webhook>/);

  // Also the workflow variant Slack issues for Workflow Builder.
  assert.match(
    redactSecrets("https://hooks.slack.com/workflows/T00000000/A00000000/1234567890/abcdefghijklmnop"),
    /<redacted:slack-webhook>/,
  );

  // Do not encode today's two documented path families into the safety net:
  // Slack can add a new opaque credential path without coordinating a Clawd
  // release, and diagnostics may preserve an explicit port.
  for (const variant of [
    "https://hooks.slack.com/custom/opaque/credential/value",
    "https://hooks.slack.com:8443/edge/T00000000/super-secret?token=also-secret",
    "http://hooks.slack.com/services/T00000000/B00000000/plaintext-bearer",
    "HTTPS://HOOKS.SLACK.COM/future/path/credential",
  ]) {
    const redacted = redactSecrets(`use ${variant} now`);
    assert.match(redacted, /<redacted:slack-webhook>/);
    assert.doesNotMatch(redacted, /opaque|super-secret|plaintext-bearer|credential/i);
  }

  // The bare host in prose is not a credential and must survive, or setup
  // instructions ("paste the https://hooks.slack.com/... URL") become unreadable.
  const prose = redactSecrets("open hooks.slack.com and create a webhook");
  assert.match(prose, /hooks\.slack\.com/);
});

test("redactSecrets masks the password in a URL and keeps the rest", () => {
  assert.equal(
    redactSecrets("psql postgres://admin:S3cretPw9@db.internal:5432/app"),
    "psql postgres://admin:[REDACTED]@db.internal:5432/app",
  );
  assert.equal(redactSecrets("redis://:p@ssw0rd@cache:6379"), "redis://:[REDACTED]@cache:6379");
  for (const plain of [
    "http://localhost:3000/users/@me",
    "http://localhost:3000?email=a@example.com",
    "ssh://git@github.com/owner/repo.git",
    "git clone git@github.com:owner/repo.git",
  ]) {
    assert.equal(redactSecrets(plain), plain);
  }
});

test("redactSecrets masks private key blocks", () => {
  const body = "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB";
  for (const text of [
    `-----BEGIN OPENSSH PRIVATE KEY-----\n${body}\n-----END OPENSSH PRIVATE KEY-----`,
    `-----BEGIN RSA PRIVATE KEY-----\r\nProc-Type: 4,ENCRYPTED\r\nDEK-Info: AES-128-CBC,0A1B\r\n\r\n${body}\r\n-----END RSA PRIVATE KEY-----`,
    `{"key":"-----BEGIN PRIVATE KEY-----\\n${body}\\n-----END PRIVATE KEY-----\\n"}`,
    `-----BEGIN PRIVATE KEY-----\n${body}`,
    // Flattened to one line, as the approval summary does before redacting.
    `cat <<EOF -----BEGIN RSA PRIVATE KEY----- Proc-Type: 4,ENCRYPTED DEK-Info: AES-128-CBC,0A1B ${body} -----END RSA PRIVATE KEY----- EOF`,
  ]) {
    const out = redactSecrets(text);
    assert.match(out, /<redacted:private-key>/, out);
    assert.doesNotMatch(out, /b3BlbnNzaC1rZXktdjEAAAAABG5vbmU|END [A-Z ]*PRIVATE KEY/, out);
  }
  assert.equal(
    redactSecrets(`echo done\n-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\nrm -rf build`),
    "echo done\n<redacted:private-key>\nrm -rf build",
  );
  const search = 'grep -r "-----BEGIN PRIVATE KEY-----" . && rm -rf build';
  assert.equal(redactSecrets(search), search);
});
