"use strict";

(() => {
  const { ExternalSessionClient } = globalThis.ClawdExternalSessionClient;
  const byId = id => document.getElementById(id);
  let client = null;
  let selectedId = null;
  let data = null;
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
        forbidden: "Enable this capability in Clawd Settings.", unavailable: "This action is currently unavailable.", not_found: "The session is no longer live." };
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
    byId("harnesses").replaceChildren(...(data?.harnesses || []).map(harness => node("span", "harness", `${harness.name || harness.id} · ${harness.state} · ${harness.sessionIds.length}`)));
    const sessionNodes = sessions.map(row => {
      const card = node("article", `session${row.id === selectedId ? " selected" : ""}`);
      card.tabIndex = 0;
      card.addEventListener("click", () => { selectedId = row.id; render(); });
      const top = node("div", "session-top");
      top.append(node("span", "session-title", row.title || row.id), node("span", "badge", row.pendingPermissionIds.length ? "Needs approval" : row.badge || row.effectiveState));
      const meta = [row.agentName || row.agentId, row.source.displayLabel || "Local", row.folder, row.model,
        row.contextUsage?.percent !== undefined ? `Context ${row.contextUsage.percent}%` : null, row.lastEvent?.name].filter(Boolean).join(" · ");
      const open = node("button", "secondary", row.focus.type === "terminal" ? "Open terminal" : "Open session");
      open.type = "button"; open.disabled = row.focus.available !== true;
      open.title = row.focus.reason || "Ask the host to open this session";
      open.addEventListener("click", event => { event.stopPropagation(); command("session.focus", { sessionId: row.id }); });
      card.append(top, node("p", "meta", meta), open);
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
    byId("permissions").replaceChildren(...(permissionNodes.length ? permissionNodes : [node("p", "empty", data?.capabilities.approve ? "No requests." : "Approval sharing is disabled in Clawd.")]));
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
    if (["INPUT", "BUTTON", "TEXTAREA"].includes(document.activeElement?.tagName)) return;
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
