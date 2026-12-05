"use strict";

(function initExternalApiSettings(root) {
  let core;

  function buildChannelCard() {
    const { helpers, state } = core;
    const t = helpers.t;
    if (!state.snapshot) {
      const pending = document.createElement("p"); pending.textContent = t("externalApiDesc"); return pending;
    }
    const enabled = state.snapshot.externalApiEnabled === true;
    const scopeKeys = { state: "externalApiScopeState", focus: "externalApiScopeFocus", approve: "externalApiScopeApprove",
      answer: "externalApiScopeAnswer", plan: "externalApiScopePlan", trust: "externalApiScopeTrust", pet: "externalApiScopePet" };
    const scopePrefs = { focus: "externalApiFocusEnabled", approve: "externalApiApprovalEnabled",
      answer: "externalApiAnswerEnabled", plan: "externalApiPlanReviewEnabled", trust: "externalApiSessionTrustEnabled", pet: "externalApiPetEnabled" };
    const header = helpers.buildSwitchRow({ key: "externalApiEnabled", labelKey: "externalApiName", descKey: "externalApiDesc" });
    header.querySelector(".switch")?.addEventListener("click", event => event.stopPropagation());
    const body = document.createElement("div");
    const status = document.createElement("p"); status.className = "channel-foot-hint"; status.setAttribute("role", "status");
    status.textContent = t(enabled ? "externalApiStatusStarting" : "externalApiStatusOff"); body.appendChild(status);
    const port = helpers.buildNumberInputRow({ key: "externalApiPort", labelKey: "externalApiPort", descKey: "externalApiPortDesc",
      toDisplay: value => value, fromDisplay: value => value, min: 1, max: 65535 });
    const rows = [port.row,
      helpers.buildSwitchRow({ key: "externalApiLanEnabled", labelKey: "externalApiLan", descKey: "externalApiLanDesc", disabled: !enabled }),
      helpers.buildSwitchRow({ key: "externalApiFocusEnabled", labelKey: "externalApiFocus", descKey: "externalApiFocusDesc", disabled: !enabled }),
      helpers.buildSwitchRow({ key: "externalApiApprovalEnabled", labelKey: "externalApiApproval", descKey: "externalApiApprovalDesc", disabled: !enabled }),
      helpers.buildSwitchRow({ key: "externalApiAnswerEnabled", labelKey: "externalApiAnswer", descKey: "externalApiAnswerDesc", disabled: !enabled }),
      helpers.buildSwitchRow({ key: "externalApiPlanReviewEnabled", labelKey: "externalApiPlanReview", descKey: "externalApiPlanReviewDesc", disabled: !enabled }),
      helpers.buildSwitchRow({ key: "externalApiSessionTrustEnabled", labelKey: "externalApiSessionTrust", descKey: "externalApiSessionTrustDesc", disabled: !enabled }),
      helpers.buildSwitchRow({ key: "externalApiPetEnabled", labelKey: "externalApiPet", descKey: "externalApiPetDesc", disabled: !enabled }),
    ];
    for (const row of rows) helpers.attachDescriptionDisclosure(row);
    body.appendChild(helpers.buildDetailGroup(t("externalApiConnection"), rows));
    const endpointRow = helpers.buildSettingRow({ labelKey: "externalApiEndpoint" });
    const endpoint = document.createElement("code"); endpoint.className = "mobile-conn-value"; endpointRow.textElement.appendChild(endpoint);
    const example = helpers.buildButton({ labelKey: "externalApiOpenExample", size: "compact", disabled: true });
    const pet = helpers.buildButton({ labelKey: "externalApiOpenPet", size: "compact", disabled: true });
    endpointRow.controlElement.append(example, pet); body.appendChild(endpointRow.element);

    const clientSection = document.createElement("section"); clientSection.className = "external-api-clients";
    const heading = document.createElement("h3"); heading.textContent = t("externalApiClients");
    const description = document.createElement("p"); description.className = "channel-foot-hint"; description.textContent = t("externalApiClientsDesc");
    const clientList = document.createElement("div"); clientList.className = "external-api-client-list";
    clientSection.append(heading, description, clientList); body.appendChild(clientSection);
    const form = document.createElement("form"); form.className = "external-api-client-form";
    const nameRow = helpers.buildSettingRow({ labelKey: "externalApiClientName" });
    const nameInput = helpers.buildTextInput({ type: "text", maxLength: 80, autocomplete: "off", spellcheck: false,
      placeholder: t("externalApiClientNamePlaceholder"), labelledBy: nameRow.labelElement.id });
    nameInput.name = "clientName"; nameRow.controlElement.appendChild(nameInput); form.appendChild(nameRow.element);
    const scopes = document.createElement("fieldset"); scopes.className = "external-api-client-scopes";
    const legend = document.createElement("legend"); legend.textContent = t("externalApiClientScopes"); scopes.appendChild(legend);
    const checks = {};
    for (const [scope, key] of Object.entries(scopeKeys)) {
      const label = document.createElement("label"); const input = document.createElement("input"); input.type = "checkbox";
      input.name = scope; input.checked = scope === "state"; input.disabled = scope === "state";
      const text = document.createElement("span"); text.textContent = t(key); label.append(input, text); scopes.appendChild(label); checks[scope] = input;
    }
    form.appendChild(scopes);
    const actions = document.createElement("div"); actions.className = "external-api-client-form-actions";
    const submit = helpers.buildButton({ type: "submit", labelKey: "externalApiClientCreate", size: "compact", tone: "accent" });
    const cancel = helpers.buildButton({ labelKey: "externalApiClientCancelEdit", size: "compact" }); cancel.hidden = true;
    actions.append(submit, cancel); form.appendChild(actions); clientSection.appendChild(form);
    const tokenHint = document.createElement("p"); tokenHint.className = "channel-foot-hint"; tokenHint.textContent = t("externalApiClientTokenDesc");
    clientSection.appendChild(tokenHint);

    let active = true, timer, exampleUrl = null, petUrl = null, editingClient = null, busy = false;
    let clientRevision = 0, lastClientSignature = null, clientCount = 0, maxClients = 20;
    function displayName(client) { return client.origin === "legacy" && client.name === "Legacy shared client" ? t("externalApiLegacyClientName") : client.name; }
    function updateSubmit() {
      helpers.setButtonState(submit, { labelKey: editingClient ? "externalApiClientSave" : "externalApiClientCreate",
        disabled: busy || (!editingClient && clientCount >= maxClients), pending: busy });
      nameInput.disabled = busy; for (const scope of Object.keys(scopePrefs)) checks[scope].disabled = busy; cancel.disabled = busy;
    }
    function resetEditor() {
      editingClient = null; nameInput.value = ""; for (const scope of Object.keys(scopePrefs)) checks[scope].checked = false; cancel.hidden = true; updateSubmit();
    }
    cancel.addEventListener("click", resetEditor);
    function errorMessage(result) {
      const keys = { CLIENT_NAME_INVALID: "externalApiClientErrorName", CLIENT_SCOPES_INVALID: "externalApiClientErrorScopes",
        CLIENT_LIMIT: "externalApiClientErrorLimit", CLIENT_NOT_FOUND: "externalApiClientErrorNotFound", TOKEN_COPY_FAILED: "externalApiClientErrorCopy",
        TOKEN_INVALID: "externalApiClientErrorStorage", TOKEN_UNREADABLE: "externalApiClientErrorStorage", TOKEN_WRITE_FAILED: "externalApiClientErrorStorage" };
      return t(keys[result?.code] || "externalApiClientErrorGeneric");
    }
    async function command(action, payload, successKey, button = submit) {
      if (busy) return null;
      busy = true; updateSubmit(); if (button !== submit) helpers.setButtonState(button, { disabled: true, pending: true });
      let result;
      try {
        result = await window.settingsAPI.command(action, payload);
        core.ops.showToast(result?.status === "ok" ? t(successKey) : errorMessage(result), { error: result?.status !== "ok" });
        if (result?.status === "ok" || result?.credentialIssued) {
          if (action === "externalApi.createClient" || action === "externalApi.updateClient"
            || (action === "externalApi.revokeClient" && editingClient?.id === payload.id)) resetEditor();
        }
      } catch { core.ops.showToast(t("externalApiClientErrorGeneric"), { error: true }); }
      finally {
        busy = false;
        if (active) {
          updateSubmit();
          if (button !== submit && button.isConnected) helpers.setButtonState(button, { disabled: false, pending: false });
          lastClientSignature = null; await refreshClients();
        }
      }
      return result;
    }
    form.addEventListener("submit", event => {
      event.preventDefault();
      const selectedScopes = Object.keys(scopeKeys).filter(scope => scope === "state" || checks[scope].checked);
      const payload = { name: nameInput.value.trim(), scopes: selectedScopes };
      if (editingClient) payload.id = editingClient.id;
      void command(editingClient ? "externalApi.updateClient" : "externalApi.createClient", payload,
        editingClient ? "externalApiClientUpdated" : "externalApiClientCreated");
    });

    function renderClient(client) {
      const row = helpers.buildSettingRow({ label: displayName(client), className: "external-api-client-row" });
      row.element.dataset.clientId = client.id;
      const info = document.createElement("p"); info.className = "row-desc";
      const scopesText = client.scopes.map(scope => {
        const label = t(scopeKeys[scope]);
        const effective = state.snapshot.externalApiEnabled && (scope === "state"
          || state.snapshot[scopePrefs[scope]] === true);
        return effective ? label : label + " " + t("externalApiScopeInactive");
      }).join(" · ");
      info.textContent = scopesText + " · " + (client.connections > 0
        ? t("externalApiClientConnected").replace("{n}", String(client.connections)) : t("externalApiClientDisconnected"));
      row.textElement.appendChild(info);
      if (client.origin === "legacy") { const note = document.createElement("p"); note.className = "row-desc"; note.textContent = t("externalApiLegacyClientDesc"); row.textElement.appendChild(note); }
      const edit = helpers.buildButton({ labelKey: "externalApiClientEdit", size: "compact", disabled: busy });
      const rotate = helpers.buildButton({ labelKey: "externalApiClientRotate", size: "compact", disabled: busy });
      const revoke = helpers.buildButton({ labelKey: "externalApiClientRevoke", size: "compact", tone: "danger", disabled: busy });
      row.controlElement.append(edit, rotate, revoke);
      edit.addEventListener("click", () => {
        if (busy) return;
        editingClient = client; nameInput.value = displayName(client);
        for (const scope of Object.keys(scopePrefs)) checks[scope].checked = client.scopes.includes(scope);
        cancel.hidden = false; updateSubmit(); nameInput.focus();
      });
      rotate.addEventListener("click", () => void command("externalApi.rotateClientToken", { id: client.id }, "externalApiClientRotated", rotate));
      revoke.addEventListener("click", async () => {
        if (busy) return;
        const choice = await helpers.showSettingsDialog({ title: t("externalApiClientRevokeTitle"),
          detail: t("externalApiClientRevokeConfirm").replace("{name}", displayName(client)), actions: [
            { id: "cancel", label: t("permissionAutomationCancel"), defaultFocus: true },
            { id: "revoke", label: t("externalApiClientRevoke"), tone: "danger" },
          ] });
        if (choice === "revoke" && active) await command("externalApi.revokeClient", { id: client.id }, "externalApiClientRevoked", revoke);
      });
      return row.element;
    }
    async function refreshClients() {
      const revision = ++clientRevision;
      let result; try { result = await window.settingsAPI.getExternalApiClients(); } catch { result = { status: "error" }; }
      if (!active || revision !== clientRevision) return;
      if (result?.status !== "ok") { clientList.textContent = errorMessage(result); lastClientSignature = null; return; }
      const signature = JSON.stringify(result.clients);
      clientCount = result.clients.length; maxClients = result.maxClients || 20; updateSubmit();
      if (signature === lastClientSignature) return;
      lastClientSignature = signature;
      const elements = result.clients.map(renderClient);
      if (!elements.length) { const empty = document.createElement("p"); empty.className = "channel-foot-hint"; empty.textContent = t("externalApiNoClients"); elements.push(empty); }
      clientList.replaceChildren(...elements);
    }
    async function poll() {
      let info; try { info = await window.settingsAPI.getExternalApiStatus(); } catch { info = { status: "error" }; }
      if (!active) return;
      if (info.status === "running") {
        status.textContent = t("externalApiStatusRunning").replace("{n}", String(info.clients));
        const host = info.host === "0.0.0.0" ? info.lanAddresses[0] : "127.0.0.1";
        endpoint.textContent = host ? `ws://${host}:${info.port}${info.wsPath}` : "—";
        exampleUrl = host ? `http://${host}:${info.port}${info.examplePath}` : null;
      } else {
        const key = info.status === "off" ? "externalApiStatusOff" : info.status === "starting" ? "externalApiStatusStarting"
          : info.errorCode === "PORT_IN_USE" ? "externalApiErrorPort" : info.errorCode?.startsWith("TOKEN_") ? "externalApiErrorToken" : "externalApiErrorGeneric";
        status.textContent = t(key); endpoint.textContent = "—"; exampleUrl = null;
      }
      example.disabled = !exampleUrl;
      petUrl = exampleUrl ? new URL("../pet/", exampleUrl).href : null;
      pet.disabled = !petUrl || !state.snapshot.externalApiPetEnabled;
      await refreshClients(); if (active) timer = setTimeout(poll, 2000);
    }
    void poll();
    helpers.registerMountedDisposable({ dispose() { active = false; clientRevision += 1; clearTimeout(timer); } });
    example.addEventListener("click", () => { if (exampleUrl) helpers.openExternalSafe(exampleUrl); });
    pet.addEventListener("click", () => { if (petUrl) helpers.openExternalSafe(petUrl); });
    return helpers.buildCollapsibleGroup({ id: "external-api", headerContent: header, defaultCollapsed: false,
      className: "remote-approval-channel-card external-api-channel-card", children: [body] });
  }

  root.ClawdSettingsTabExternalApi = { init(value) { core = value; }, buildChannelCard };
})(globalThis);
