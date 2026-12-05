"use strict";

(() => {
  const { ExternalSessionClient } = globalThis.ClawdExternalSessionClient;
  const byId = id => document.getElementById(id);
  let client = null;
  let selectedId = null;
  let data = null;
  const expandedSessions = new Set();
  byId("endpoint").value = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/v1/ws`;

  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function feedback(text) { byId("feedback").textContent = text; }
  async function command(name, args) {
    try {
      const result = await client.command(name, args);
      const messages = { dispatched: "Jump dispatched to the host.", applied: "Decision sent.", resolved: "This request has already ended.",
        forbidden: "This client needs the capability and its global switch enabled in Clawd Settings.", unavailable: "This action is currently unavailable.", not_found: "The session is no longer live." };
      feedback(messages[result.status] || result.status);
    } catch (error) { feedback(error.message); }
  }

  function orderedSessions() {
    const rows = new Map((data?.sessions || []).map(row => [row.id, row]));
    return (data?.orderedIds || []).map(id => rows.get(id)).filter(Boolean);
  }

  function render() {
    const sessions = orderedSessions();
    if (!sessions.some(row => row.id === selectedId)) selectedId = sessions[0]?.id || null;
    for (const id of expandedSessions) if (!sessions.some(row => row.id === id)) expandedSessions.delete(id);
    const allowed = ["Read sessions", ...(data?.capabilities.focus ? ["Open sessions"] : []), ...(data?.capabilities.approve ? ["Approve tools"] : [])];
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
      top.append(node("span", "session-title", row.title || row.id), node("span", "badge", row.pendingPermissionIds.length ? "Needs approval"
        : row.pendingAttention ? "Needs input" : row.requiresCompletionAck ? "Completion unread" : row.badge || row.effectiveState));
      const meta = [row.agentName || row.agentId, row.source.displayLabel || "Local", row.folder, row.model,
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
      card.append(node("div", "session-title", `${request.agentId} · ${request.toolName}`), node("p", "meta", request.folder), node("p", "request-summary", request.summary));
      for (const notice of request.notices || []) card.appendChild(node("p", "meta", notice));
      const actions = node("div", "permission-actions");
      for (const decision of ["allow", "deny"]) {
        const button = node("button", decision === "deny" ? "secondary" : "", decision === "allow" ? "Allow once" : "Deny");
        button.type = "button"; button.disabled = data?.capabilities.approve !== true || !request.actions.includes(decision);
        button.addEventListener("click", async () => {
          for (const sibling of actions.querySelectorAll("button")) sibling.disabled = true;
          await command("permission.decide", { requestId: request.requestId, decision });
          render();
        });
        actions.appendChild(button);
      }
      card.appendChild(actions); return card;
    });
    byId("permissions").replaceChildren(...(permissionNodes.length ? permissionNodes : [node("p", "empty", data?.capabilities.approve ? "No requests." : "This client has no active approval access.")]));
  }

  byId("connection").addEventListener("submit", event => {
    event.preventDefault(); client?.close();
    try {
      const next = new ExternalSessionClient({ url: byId("endpoint").value.trim(), token: byId("token").value.trim(),
        onState: state => { if (client === next) { data = state; render(); } },
        onStatus: status => {
          if (client !== next) return;
          const labels = { connected: "Connected", connecting: "Connecting…", disconnected: "Disconnected", resyncing: "Refreshing snapshot…", connection_error: "Connection failed", access_changed: "Access changed · reconnect with the current token" };
          byId("status").textContent = labels[status] || status;
        },
      });
      client = next; data = null; render(); client.connect(); feedback("");
    } catch (error) { feedback(error.message); }
  });
  byId("disconnect").addEventListener("click", () => { client?.close(); data = null; render(); });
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
