"use strict";

(() => {
  const { ExternalSessionClient } = globalThis.ClawdExternalSessionClient;
  const byId = id => document.getElementById(id);
  let client = null;
  let selectedId = null;
  let data = null;
  const expandedSessions = new Set();
  const drafts = new Map();
  const pendingActions = new Map();
  let latestCommand = null;
  let pendingTrust = null;
  byId("endpoint").value = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/v1/ws`;

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function feedback(text) { byId("feedback").textContent = text; }
  function pendingCard(card, key) {
    const action = pendingActions.get(key);
    if (action) {
      for (const control of card.querySelectorAll("button, input, textarea")) control.disabled = true;
      card.appendChild(node("p", "hint", action.unknown
        ? "Outcome unknown. Check the original request before reconnecting." : "Sending…"));
    }
    return card;
  }

  async function command(name, args, quiet = false) {
    // Opposing decisions (e.g. accept vs feedback) share one lock. DOM nodes
    // are replaced on every snapshot, so they cannot own the in-flight state.
    const key = args.requestId || (args.grantId && "grant:" + args.grantId);
    if (!data || pendingActions.has(key)) return null;
    const action = {};
    latestCommand = action;
    if (key) { pendingActions.set(key, action); render(); }
    try {
      const result = await client.command(name, args);
      // The host often retracts a card before its command result arrives.
      // Keep the latest receipt, but never reopen a withdrawn trust prompt.
      if (latestCommand !== action || (quiet && pendingActions.get(key) !== action)) return null;
      const messages = { dispatched: "Jump dispatched to the host.", applied: "Decision sent.", submitted: "Answer submitted; waiting for the native harness to confirm it.",
        already_active: "This session is already trusted. Manage the existing grant in Dashboard.",
        invalid: "Complete every answer or feedback field using the displayed choices.",
        invalid_confirmation: "This confirmation expired or no longer belongs to this connection. Start again.",
        stale: "The session automation setting changed. Review it again before confirming.", resolved: "This request has already ended.",
        forbidden: "This client needs the capability and its global switch enabled in Clawd Settings.", unavailable: "This action is currently unavailable.", not_found: "The session is no longer live." };
      if (!quiet) feedback(messages[result.status] || result.status);
      return result;
    } catch (error) {
      // A timeout is not a rejection. Keep the card locked until withdrawn
      // or replaced by a fresh connection; never retry a decision here.
      action.unknown = true;
      if (latestCommand === action) feedback(error.message);
      return null;
    } finally {
      if (key && pendingActions.get(key) === action) {
        if (!action.unknown) pendingActions.delete(key);
        render();
      }
    }
  }

  function dismissTrust() {
    if (!pendingTrust) return;
    clearTimeout(pendingTrust.timer); pendingTrust.dialog.close(); pendingTrust.dialog.remove(); pendingTrust = null;
  }
  async function startTrust(request) {
    const currentClient = client;
    const result = await command("permission.beginSessionTrust", { requestId: request.requestId }, true);
    if (!result || result.status !== "confirmation_required" || client !== currentClient) {
      if (result) feedback(result.status); return;
    }
    if (!data?.permissions.some(record => record.requestId === request.requestId && record.actions.includes("session-trust"))) return;
    dismissTrust();
    const dialog = node("dialog", "trust-dialog"); dialog.id = "trust-confirmation";
    dialog.append(node("h2", "", result.confirmation.title), node("p", "request-summary", result.confirmation.detail));
    const actions = node("div", "permission-actions");
    const cancel = node("button", "secondary", "Cancel"); cancel.type = "button";
    const confirm = node("button", "", "Allow and trust this session"); confirm.type = "button";
    actions.append(cancel, confirm); dialog.appendChild(actions); document.body.appendChild(dialog);
    const confirmation = { requestId: request.requestId, confirmationId: result.confirmation.id, dialog, confirming: false };
    pendingTrust = confirmation;
    cancel.addEventListener("click", dismissTrust);
    dialog.addEventListener("cancel", event => { event.preventDefault(); if (!confirmation.confirming) dismissTrust(); });
    confirm.addEventListener("click", async () => {
      if (pendingTrust !== confirmation || client !== currentClient || confirmation.confirming) return;
      confirmation.confirming = true; confirm.disabled = cancel.disabled = true;
      clearTimeout(confirmation.timer);
      await command("permission.confirmSessionTrust", { requestId: request.requestId, confirmationId: result.confirmation.id });
      if (pendingTrust === confirmation) dismissTrust();
    });
    confirmation.timer = setTimeout(() => { if (pendingTrust === confirmation) { dismissTrust(); feedback("Session trust confirmation expired."); } },
      Math.max(0, result.confirmation.expiresAt - Date.now()));
    dialog.showModal(); cancel.focus();
  }

  function renderQuestion(request, card, draft) {
    const form = node("form", "answer-form");
    for (const question of request.questions) {
      const fieldset = node("fieldset", "answer-question");
      fieldset.appendChild(node("legend", "", question.header || "Question"));
      fieldset.appendChild(node("p", "request-summary", question.question));
      if (question.truncated || question.options.some(option => option.truncated)) fieldset.appendChild(node("p", "hint", "Some text was shortened. Check the original question in your harness before answering."));
      const answer = draft.answers[question.id] ||= { optionIds: [], other: "" };
      for (const option of question.options) {
        const label = node("label", "answer-option");
        const input = node("input"); input.type = question.multiSelect ? "checkbox" : "radio";
        input.dataset.controlId = "option_" + question.id + "_" + option.id;
        input.name = request.requestId + "_" + question.id; input.value = option.id; input.checked = answer.optionIds.includes(option.id);
        const caption = node("span"); caption.append(node("strong", "", option.label), node("span", "hint", option.description));
        label.append(input, caption); fieldset.appendChild(label);
        input.addEventListener("change", () => {
          answer.optionIds = question.multiSelect
            ? input.checked ? [...answer.optionIds.filter(id => id !== option.id), option.id] : answer.optionIds.filter(id => id !== option.id)
            : [option.id];
          if (!question.multiSelect) { answer.other = ""; const other = fieldset.querySelector("textarea"); if (other) other.value = ""; }
        });
      }
      if (question.allowOther) {
        const label = node("label", "answer-other", question.options.length ? "Other answer" : "Your answer");
        const input = node("textarea"); input.maxLength = 4000; input.rows = 2; input.value = answer.other;
        input.dataset.controlId = "other_" + question.id;
        label.appendChild(input); fieldset.appendChild(label);
        input.addEventListener("input", () => {
          answer.other = input.value;
          if (!question.multiSelect && answer.other.trim()) { answer.optionIds = []; for (const radio of fieldset.querySelectorAll('input[type="radio"]')) radio.checked = false; }
        });
      }
      form.appendChild(fieldset);
    }
    const submit = node("button", "", "Submit answers"); submit.type = "submit";
    submit.dataset.controlId = "answer_submit";
    form.appendChild(submit);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const answers = {};
      for (const question of request.questions) {
        const answer = draft.answers[question.id];
        if (!answer || (!answer.optionIds.length && !answer.other.trim())) { feedback("Answer every question before submitting."); return; }
        answers[question.id] = { optionIds: [...answer.optionIds], ...(answer.other.trim() ? { other: answer.other } : {}) };
      }
      await command("permission.answer", { requestId: request.requestId, answers });
    });
    card.appendChild(form);
  }

  function renderPlan(request, card, draft) {
    card.appendChild(node("pre", "plan-text", request.plan.text || "This payload has no plan text. Review the plan in your harness before approving."));
    if (request.plan.truncated) card.appendChild(node("p", "hint", "This plan preview was shortened. Review the complete plan in your harness before approving."));
    const actions = node("div", "permission-actions");
    if (request.actions.includes("plan-accept")) {
      const accept = node("button", "", "Approve plan"); accept.type = "button";
      accept.dataset.controlId = "plan_accept";
      accept.addEventListener("click", () => command("permission.reviewPlan", { requestId: request.requestId, decision: "accept" }));
      actions.appendChild(accept);
    }
    card.appendChild(actions);
    if (request.actions.includes("plan-feedback")) {
      const form = node("form", "plan-feedback-form");
      const label = node("label", "answer-other", "What should change?");
      const input = node("textarea"); input.rows = 3; input.maxLength = 4000; input.required = true; input.value = draft.feedback;
      input.dataset.controlId = "plan_feedback";
      input.addEventListener("input", () => { draft.feedback = input.value; }); label.appendChild(input); form.appendChild(label);
      const submit = node("button", "secondary", "Request plan changes"); submit.type = "submit"; form.appendChild(submit);
      submit.dataset.controlId = "plan_submit";
      form.addEventListener("submit", async event => {
        event.preventDefault(); if (!input.value.trim()) { feedback("Describe the plan changes before submitting."); return; }
        await command("permission.reviewPlan", { requestId: request.requestId, decision: "feedback", feedback: input.value });
      });
      card.appendChild(form);
    }
  }

  function orderedSessions() {
    const rows = new Map((data?.sessions || []).map(row => [row.id, row]));
    return (data?.orderedIds || []).map(id => rows.get(id)).filter(Boolean);
  }

  function render() {
    const active = document.activeElement;
    const activeRequest = active?.closest("[data-request-id]");
    const focusState = activeRequest && active.dataset.controlId ? {
      requestId: activeRequest.dataset.requestId, controlId: active.dataset.controlId,
      start: active.selectionStart, end: active.selectionEnd, direction: active.selectionDirection,
      scrollTop: active.scrollTop,
    } : null;
    const sessions = orderedSessions();
    if (!sessions.some(row => row.id === selectedId)) selectedId = sessions[0]?.id || null;
    for (const id of expandedSessions) if (!sessions.some(row => row.id === id)) expandedSessions.delete(id);
    const visibleIds = new Set((data?.permissions || []).map(request => request.requestId));
    for (const id of drafts.keys()) if (!visibleIds.has(id)) drafts.delete(id);
    for (const grant of data?.sessionGrants || []) visibleIds.add("grant:" + grant.id);
    for (const key of pendingActions.keys()) if (!visibleIds.has(key)) pendingActions.delete(key);
    if (!data) latestCommand = null;
    if (pendingTrust && !data?.permissions.some(request => request.requestId === pendingTrust.requestId
      && request.actions.includes("session-trust"))) dismissTrust();
    const allowed = ["Read sessions", ...(data?.capabilities.focus ? ["Open sessions"] : []), ...(data?.capabilities.approve ? ["Approve tools"] : []),
      ...(data?.capabilities.answer ? ["Answer questions"] : []), ...(data?.capabilities.plan ? ["Review plans"] : []), ...(data?.capabilities.trust ? ["Trust sessions"] : [])];
    byId("client-info").textContent = data?.client ? `Connected as ${data.client.name} · ${allowed.join(" · ")}` : "";
    byId("harnesses").replaceChildren(...(data?.harnesses || []).map(harness => node("span", "harness", `${harness.name || harness.id} · ${harness.state} · ${harness.sessionIds.length}`)));
    const sessionNodes = sessions.map(row => {
      const card = node("article", `session${row.id === selectedId ? " selected" : ""}`);
      card.dataset.sessionId = row.id;
      card.tabIndex = 0;
      card.addEventListener("click", () => {
        selectedId = row.id;
        for (const element of byId("sessions").children) element.classList.toggle("selected", element.dataset.sessionId === selectedId);
      });
      const top = node("div", "session-top");
      top.append(node("span", "session-title", row.title || row.id), node("span", "badge", row.pendingPermissionIds.length ? "Needs action"
        : row.pendingAttention ? "Needs input" : row.requiresCompletionAck ? "Completion unread" : row.badge || row.effectiveState));
      const harnessLabel = row.agentId === "codebuddy" && row.codebuddyClient
        ? row.codebuddyClient === "CLI" ? "CodeBuddy CLI" : row.codebuddyClient === "CodeBuddyIDE" ? "CodeBuddy IDE" : "CodeBuddy · " + row.codebuddyClient
        : row.agentName || row.agentId;
      const meta = [harnessLabel, row.effectiveState || row.state, row.source.displayLabel || "Local", row.folder, row.model,
        row.contextUsage?.percent !== undefined ? `Context ${row.contextUsage.percent}%` : null,
        row.activeSubagentCount > 0 ? `${row.activeSubagentCount} active subagents` : null, row.lastEvent?.name].filter(Boolean).join(" · ");
      const open = node("button", "secondary", row.focus.type === "terminal" ? "Open terminal" : "Open session");
      open.type = "button"; open.disabled = row.focus.available !== true;
      open.title = row.focus.reason || "Ask the host to open this session";
      open.addEventListener("click", event => { event.stopPropagation(); command("session.focus", { sessionId: row.id }); });
      card.append(top, node("p", "meta", meta), open);
      if (row.planProgress) {
        const plan = node("div", "plan-progress");
        plan.appendChild(node("span", "meta", `Plan ${row.planProgress.completed}/${row.planProgress.total} · ${row.planProgress.percent}%`));
        const progress = node("progress"); progress.max = row.planProgress.total; progress.value = row.planProgress.completed;
        progress.setAttribute("aria-label", "Codex plan progress"); plan.appendChild(progress); card.appendChild(plan);
      }
      if (row.recentEvents?.length) {
        const details = node("details", "recent-events"); details.open = expandedSessions.has(row.id);
        details.appendChild(node("summary", "hint", `Recent events (${row.recentEvents.length})`));
        const events = node("ol");
        for (const event of row.recentEvents) {
          const time = event.at === null ? "—" : new Date(event.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
          events.appendChild(node("li", "meta", `${time} · ${event.name || "Event"}${event.state ? " · " + event.state : ""}`));
        }
        details.appendChild(events); details.addEventListener("toggle", () => {
          if (details.open) expandedSessions.add(row.id); else expandedSessions.delete(row.id);
        });
        card.appendChild(details);
      }
      return card;
    });
    byId("sessions").replaceChildren(...(sessionNodes.length ? sessionNodes : [node("p", "empty", data ? "No live sessions." : "Connect to see live sessions.")]));
    const permissionNodes = (data?.permissions || []).map(request => {
      const card = node("article", "permission");
      card.dataset.requestId = request.requestId;
      card.append(node("div", "session-title", `${request.agentId} · ${request.toolName}`), node("p", "meta", request.folder), node("p", "request-summary", request.summary));
      for (const notice of request.notices || []) card.appendChild(node("p", "meta", notice));
      const draft = drafts.get(request.requestId) || { answers: {}, feedback: "" }; drafts.set(request.requestId, draft);
      if (request.actions.includes("answer")) { renderQuestion(request, card, draft); return pendingCard(card, request.requestId); }
      if (request.kind === "plan-review") { renderPlan(request, card, draft); return pendingCard(card, request.requestId); }
      const actions = node("div", "permission-actions");
      for (const decision of ["allow", "deny"]) {
        if (!request.actions.includes(decision)) continue;
        const button = node("button", decision === "deny" ? "secondary" : "", decision === "allow" ? "Allow once" : "Deny");
        button.type = "button"; button.disabled = data?.capabilities.approve !== true || !request.actions.includes(decision);
        button.addEventListener("click", () => command("permission.decide", { requestId: request.requestId, decision }));
        actions.appendChild(button);
      }
      if (request.actions.includes("session-trust")) {
        const trust = node("button", "secondary", "Trust this session…"); trust.type = "button";
        trust.addEventListener("click", () => startTrust(request)); actions.appendChild(trust);
      }
      card.appendChild(actions); return pendingCard(card, request.requestId);
    });
    byId("permissions").replaceChildren(...(permissionNodes.length ? permissionNodes : [node("p", "empty",
      ["approve", "answer", "plan", "trust"].some(scope => data?.capabilities[scope]) ? "No requests." : "This client has no active interaction access.")]));
    const grantNodes = (data?.sessionGrants || []).map(grant => {
      const card = node("article", "permission"); card.dataset.grantId = grant.id;
      card.append(node("div", "session-title", grant.title || grant.sessionId), node("p", "meta", "Auto tools · " + grant.agentId));
      const revoke = node("button", "secondary", "Stop trusting this session"); revoke.type = "button";
      revoke.addEventListener("click", () => command("permission.revokeSessionTrust", { grantId: grant.id }));
      card.appendChild(revoke); return pendingCard(card, "grant:" + grant.id);
    });
    byId("session-grants").replaceChildren(...(grantNodes.length ? grantNodes : [node("p", "empty", "No active session grants from this client.")]));
    if (focusState) {
      const request = Array.from(byId("permissions").children).find(card => card.dataset.requestId === focusState.requestId);
      const control = request && Array.from(request.querySelectorAll("[data-control-id]")).find(element => element.dataset.controlId === focusState.controlId);
      if (control && !control.disabled) {
        control.focus({ preventScroll: true });
        if (typeof focusState.start === "number" && typeof control.setSelectionRange === "function") {
          control.setSelectionRange(focusState.start, focusState.end, focusState.direction);
        }
        control.scrollTop = focusState.scrollTop;
      }
    }
  }

  function disconnect() {
    const previous = client;
    client = null; data = null; render();
    previous?.close();
    byId("status").textContent = "Disconnected";
  }
  byId("connection").addEventListener("submit", event => {
    event.preventDefault(); disconnect();
    try {
      const next = new ExternalSessionClient({ url: byId("endpoint").value.trim(), token: byId("token").value.trim(),
        onState: state => { if (client === next) { data = state; render(); } },
        onStatus: status => {
          if (client !== next) return;
          const labels = { connected: "Connected", connecting: "Connecting…", disconnected: "Disconnected", resyncing: "Refreshing snapshot…", connection_error: "Connection failed", access_changed: "Access changed · reconnect with the current token" };
          byId("status").textContent = labels[status] || status;
        },
      });
      client = next; client.connect(); feedback("");
    } catch (error) { feedback(error.message); }
  });
  byId("disconnect").addEventListener("click", disconnect);
  document.addEventListener("keydown", event => {
    if (["INPUT", "BUTTON", "TEXTAREA", "SUMMARY", "SELECT", "A"].includes(document.activeElement?.tagName)) return;
    const sessions = orderedSessions();
    if (!sessions.length) return;
    const index = sessions.findIndex(row => row.id === selectedId);
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      selectedId = sessions[(index + (event.key === "ArrowDown" ? 1 : sessions.length - 1)) % sessions.length].id;
      render();
      byId("sessions").children[(sessions.findIndex(row => row.id === selectedId))]?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter" && sessions[index]?.focus.available) {
      event.preventDefault(); command("session.focus", { sessionId: selectedId });
    }
  });
})();
