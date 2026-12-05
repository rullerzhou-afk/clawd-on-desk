"use strict";

const { prepareElicitationToolInput } = require("./server-permission-utils");
const { prepareQuestionRequest } = require("./agent-question-wire");

const ACTION_SCOPES = Object.freeze({ allow: "approve", deny: "approve", answer: "answer",
  "plan-accept": "plan", "plan-feedback": "plan", "session-trust": "trust" });
const CONTROL_SCOPES = Object.freeze(["approve", "answer", "plan", "trust"]);
const MAX_ANSWER_LENGTH = 4000;
const MAX_PLAN_TEXT_LENGTH = 32000;
const MAX_FEEDBACK_LENGTH = 4000;

function safeText(value, maximum) {
  if (typeof value !== "string") return { text: "", truncated: false };
  const clean = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e-\u200f\u202a-\u202e\u2066-\u2069]/g, " ");
  const points = Array.from(clean);
  return { text: points.slice(0, maximum).join(""), truncated: points.length > maximum };
}

function questionSource(entry) {
  if (entry.isFamilyQuestion) {
    const prepared = prepareQuestionRequest(entry.familyQuestionWire);
    return prepared ? { wire: entry.familyQuestionWire.questions, display: prepared.displayInput.questions, family: true } : null;
  }
  const input = entry.elicitationWireInput || entry.toolInput;
  const prepared = prepareElicitationToolInput(input);
  return prepared.canAnswer ? { wire: prepared.wireInput.questions,
    display: prepared.detailDisplayInput.questions, family: false } : null;
}

// Indices are stable answer identities; displayed question text is not a wire
// key, and option descriptions never become answers.
function describeExternalQuestions(entry) {
  const source = questionSource(entry);
  if (!source) return null;
  // An option label is an answer identity. Stripping control/bidi characters
  // can make two different options appear identical even with stable IDs.
  // Do not offer an external answer when its labels cannot be shown verbatim.
  for (const question of source.wire) for (const option of question.options || []) {
    if (safeText(option.label, 80).text !== option.label
      || /[\u0000-\u001f\u007f-\u009f\u061c\u200e-\u200f\u202a-\u202e\u2066-\u2069]/.test(option.label)
      || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(option.label)) return null;
  }
  return source.display.map((question, index) => {
    const prompt = safeText(question.question, 4000);
    return { id: String(index), header: safeText(question.header, 48).text,
      question: prompt.text, multiSelect: question.multiSelect === true,
      allowOther: source.family ? source.wire[index].custom !== false : true,
      truncated: prompt.truncated || question.detailTruncated === true,
      options: question.options.map((option, optionIndex) => {
        const description = safeText(option.description, 4000);
        return { id: String(optionIndex), label: safeText(option.label, 80).text,
          description: description.text, truncated: description.truncated || option.detailTruncated === true };
      }),
    };
  });
}

function mapExternalAnswers(entry, indexed) {
  const source = questionSource(entry);
  if (!source || !describeExternalQuestions(entry) || !indexed || typeof indexed !== "object" || Array.isArray(indexed)
    || Object.keys(indexed).length !== source.wire.length) return null;
  const answers = {};
  for (const [index, question] of source.wire.entries()) {
    if (!Object.hasOwn(indexed, String(index))) return null;
    const submitted = indexed[String(index)];
    const options = Array.isArray(question.options) ? question.options : [];
    if (!submitted || typeof submitted !== "object" || Array.isArray(submitted)
      || Object.keys(submitted).some(key => key !== "optionIds" && key !== "other")
      || !Array.isArray(submitted.optionIds) || submitted.optionIds.length > options.length
      || new Set(submitted.optionIds).size !== submitted.optionIds.length
      || submitted.optionIds.some(id => typeof id !== "string" || !/^(0|[1-9]\d*)$/.test(id)
        || Number(id) >= options.length)) return null;
    const values = submitted.optionIds.map(id => options[Number(id)].label);
    if (submitted.other !== undefined && submitted.other !== "") {
      if (typeof submitted.other !== "string" || !submitted.other.trim()
        || submitted.other.length > MAX_ANSWER_LENGTH || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(submitted.other)
        || (source.family && question.custom === false)) return null;
      values.push(submitted.other.trim());
    }
    const multiple = source.family ? question.multiple === true : question.multiSelect === true;
    if (!values.length || (!multiple && values.length !== 1) || new Set(values).size !== values.length) return null;
    // The reviewed native question adapter uses ordered string[][]; the
    // Claude-compatible elicitation owner uses its existing comma-joined wire.
    answers[String(index)] = source.family ? values : values.join(", ");
  }
  return answers;
}

function describeExternalPlan(entry) {
  const wire = entry.planReviewWireInput;
  if (!wire || typeof wire !== "object" || Array.isArray(wire)) return null;
  // Generic local detail may include paths/permissions/other tool input. Only
  // the named plan field is a plan preview authorized for this transport.
  const rawText = typeof wire.plan === "string" ? wire.plan : null;
  const projected = safeText(rawText, MAX_PLAN_TEXT_LENGTH);
  return { text: projected.text || null, truncated: projected.truncated,
    contentAvailable: !!projected.text };
}

function validateExternalPlanFeedback(value) {
  return typeof value === "string" && value.trim() && value.length <= MAX_FEEDBACK_LENGTH
    && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value) ? value.trim() : null;
}

function filterExternalInteraction(record, capabilities) {
  if (!record) return null;
  const actions = record.actions.filter(action => capabilities[ACTION_SCOPES[action]] === true);
  return actions.length ? { ...record, actions } : null;
}

module.exports = { ACTION_SCOPES, CONTROL_SCOPES, describeExternalQuestions, mapExternalAnswers,
  describeExternalPlan, validateExternalPlanFeedback, filterExternalInteraction };
