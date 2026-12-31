"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  LIMITS,
  normalizeCodexUserInputWire,
  parseCodexUserInputRecord,
} = require("../hooks/codex-user-input");

describe("Codex request_user_input transcript parsing", () => {
  it("normalizes a request and its matching output record", () => {
    const request = parseCodexUserInputRecord({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "request_user_input",
        call_id: "call_123",
        arguments: JSON.stringify({
          questions: [{
            id: "scope",
            header: "Scope",
            question: "Which scope should I use?",
            options: [
              { label: "Focused", description: "Only this module" },
              { label: "Broad", description: "All integrations" },
            ],
          }],
          autoResolutionMs: 60_000,
        }),
      },
    });

    assert.deepStrictEqual(request, {
      phase: "request",
      callId: "call_123",
      questions: [{
        id: "scope",
        header: "Scope",
        question: "Which scope should I use?",
        options: [
          { label: "Focused", description: "Only this module" },
          { label: "Broad", description: "All integrations" },
        ],
        isOther: false,
        isSecret: false,
      }],
      autoResolutionMs: 60_000,
    });
    assert.deepStrictEqual(parseCodexUserInputRecord({
      type: "response_item",
      payload: { type: "function_call_output", call_id: "call_123", output: "{}" },
    }), { phase: "resolved", callId: "call_123" });
  });

  it("rejects malformed records and clamps untrusted wire fields", () => {
    assert.strictEqual(parseCodexUserInputRecord({
      type: "response_item",
      payload: { type: "function_call", name: "request_user_input", call_id: "x", arguments: "{" },
    }), null);
    assert.strictEqual(parseCodexUserInputRecord({
      type: "response_item",
      payload: { type: "function_call", name: "unrelated", call_id: "x", arguments: "{}" },
    }), null);

    const wire = normalizeCodexUserInputWire({
      phase: "request",
      call_id: "c".repeat(500),
      questions: Array.from({ length: 8 }, (_, index) => ({
        id: `q${index}`,
        header: "h".repeat(100),
        question: "q".repeat(500),
        options: Array.from({ length: 8 }, () => ({ label: "l".repeat(100), description: "d".repeat(300) })),
      })),
      auto_resolution_ms: 999_999,
    });
    assert.strictEqual(wire.callId.length, LIMITS.callId);
    assert.strictEqual(wire.questions.length, LIMITS.questions);
    assert.strictEqual(wire.questions[0].options.length, LIMITS.options);
    assert.strictEqual(wire.questions[0].question.length, LIMITS.question);
    assert.strictEqual(wire.autoResolutionMs, LIMITS.autoResolutionMs);
  });
});

describe("Codex Desktop asynchronous questions", () => {
  const name = "request_user_input_async";
  const call_id = "call_example";
  const parse = payload => parseCodexUserInputRecord({ type: "response_item", payload });
  const request = {
    type: "function_call", name, call_id,
    arguments: JSON.stringify({ questions: [{ title: "Which scope?", options: ["Module", "Project"] }] }),
  };
  function reply(ids, role = "user") {
    const items = ids.map(id => ({ questionItemId: JSON.stringify(id), answer: "private answer" }));
    const text = "<send_user_message_question_reply>\n" + JSON.stringify(items) + "\n</send_user_message_question_reply>";
    return { type: "message", role, content: [{ type: "input_text", text }] };
  }

  it("keeps a question pending through delivery and closes it on the matching user reply", () => {
    const card = parse(request);
    assert.equal(card.phase, "request");
    assert.equal(card.questions[0].question, "Which scope?");
    assert.deepEqual(card.questions[0].options.map(o => o.label), ["Module", "Project"]);
    assert.deepEqual(normalizeCodexUserInputWire(card), card);
    const pending = new Set([card.callId]);
    const receipt = parse({ type: "function_call_output", call_id, output: '{"accepted":true}' });
    assert.equal(pending.delete(receipt.callId), false);
    assert.equal(pending.delete(parse(reply([[name, "call_other", 0]])).callId), false);
    const answer = parse(reply([[name, call_id, 0], [name, call_id, 1]]));
    assert.deepEqual(answer, { phase: "resolved", callId: card.callId });
    assert.equal(pending.delete(answer.callId), true);
  });

  it("ignores unrelated messages, malformed identifiers and mixed calls", () => {
    const id = [name, call_id, 0];
    assert.equal(parse(reply([id], "assistant")), null);
    assert.equal(parse(reply([id, [name, "other", 1]])), null);
    assert.equal(parse(reply([["request_user_input", call_id, 0]])), null);
    assert.equal(parse(reply([[name, call_id, -1]])), null);
    assert.equal(parse(reply([])), null);
    assert.equal(parse({ ...request, call_id: "x".repeat(LIMITS.callId) }), null);
    assert.equal(parse({ ...request, arguments: "{" }), null);
    const malformed = reply([id]);
    malformed.content[0].text = malformed.content[0].text.replace("[", "{");
    assert.equal(parse(malformed), null);
  });
});
