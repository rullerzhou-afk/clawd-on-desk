"use strict";

const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const ROOT = path.join(__dirname, "..");
const AGENTS_MD = path.join(ROOT, "AGENTS.md");
const CODEX_PROJECT_DOC_MAX_BYTES = 32768;
const AGENTS_MD_BUDGET_BYTES = 30000;

function readTheseDocsSection(source) {
  const start = source.indexOf("## Read These Docs");
  assert.notStrictEqual(start, -1, "AGENTS.md should have a Read These Docs section");
  const end = source.indexOf("\n## ", start + 1);
  return source.slice(start, end === -1 ? source.length : end);
}

test("root AGENTS.md stays within the project-doc budget", () => {
  const byteLength = fs.readFileSync(AGENTS_MD).length;
  assert.ok(
    byteLength <= AGENTS_MD_BUDGET_BYTES,
    `AGENTS.md is ${byteLength} bytes, over the ${AGENTS_MD_BUDGET_BYTES}-byte budget. Codex only loads the first ` +
      `${CODEX_PROJECT_DOC_MAX_BYTES} bytes of project instructions by default, so anything past that line is dropped ` +
      `on every run. Move agent-specific details into the documents listed under "## Read These Docs".`
  );
});

test("every docs path listed under Read These Docs exists", () => {
  const section = readTheseDocsSection(fs.readFileSync(AGENTS_MD, "utf8"));
  const docsPaths = [...section.matchAll(/`(docs\/[^`\s]+)`/g)].map((match) => match[1]);
  assert.ok(docsPaths.length > 0, "Read These Docs should list at least one docs path");
  for (const docsPath of docsPaths) {
    assert.ok(fs.existsSync(path.join(ROOT, docsPath)), `${docsPath} is listed in Read These Docs but does not exist`);
  }
});
