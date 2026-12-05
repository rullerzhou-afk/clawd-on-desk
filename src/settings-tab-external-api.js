"use strict";

(function initExternalApiSettings(root) {
  let core;

  function buildChannelCard() {
    const { helpers, state } = core;
    const t = helpers.t;
    if (!state.snapshot) {
      const pending = document.createElement("p");
      pending.textContent = t("externalApiDesc");
      return pending;
    }
    const enabled = state.snapshot.externalApiEnabled === true;
    const header = helpers.buildSwitchRow({ key: "externalApiEnabled", labelKey: "externalApiName", descKey: "externalApiDesc" });
    header.querySelector(".switch")?.addEventListener("click", event => event.stopPropagation());
    const body = document.createElement("div");
    const status = document.createElement("p");
    status.className = "channel-foot-hint";
    status.setAttribute("role", "status");
    status.textContent = t(enabled ? "externalApiStatusStarting" : "externalApiStatusOff");
    body.appendChild(status);
    const port = helpers.buildNumberInputRow({
      key: "externalApiPort", labelKey: "externalApiPort", descKey: "externalApiPortDesc",
      toDisplay: value => value, fromDisplay: value => value, min: 1, max: 65535,
    });
    const rows = [port.row,
      helpers.buildSwitchRow({ key: "externalApiLanEnabled", labelKey: "externalApiLan", descKey: "externalApiLanDesc", disabled: !enabled }),
      helpers.buildSwitchRow({ key: "externalApiFocusEnabled", labelKey: "externalApiFocus", descKey: "externalApiFocusDesc", disabled: !enabled }),
      helpers.buildSwitchRow({ key: "externalApiApprovalEnabled", labelKey: "externalApiApproval", descKey: "externalApiApprovalDesc", disabled: !enabled }),
    ];
    for (const row of rows) helpers.attachDescriptionDisclosure(row);
    body.appendChild(helpers.buildDetailGroup(t("externalApiConnection"), rows));

    const endpointRow = helpers.buildSettingRow({ labelKey: "externalApiEndpoint" });
    const endpoint = document.createElement("code");
    endpoint.className = "mobile-conn-value";
    endpointRow.textElement.appendChild(endpoint);
    const example = helpers.buildButton({ labelKey: "externalApiOpenExample", size: "compact", disabled: true });
    endpointRow.controlElement.appendChild(example);
    body.appendChild(endpointRow.element);
    const tokenRow = helpers.buildSettingRow({ labelKey: "externalApiToken", descriptionKey: "externalApiTokenDesc" });
    const copy = helpers.buildButton({ labelKey: "externalApiCopyToken", size: "compact" });
    const rotate = helpers.buildButton({ labelKey: "externalApiRotateToken", size: "compact" });
    tokenRow.controlElement.append(copy, rotate);
    body.appendChild(tokenRow.element);
    const rotateHint = document.createElement("p");
    rotateHint.className = "channel-foot-hint";
    rotateHint.textContent = t("externalApiRotateDesc");
    body.appendChild(rotateHint);

    let active = true;
    let timer;
    let exampleUrl = null;
    async function poll() {
      let info;
      try { info = await window.settingsAPI.getExternalApiStatus(); } catch { info = { status: "error" }; }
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
      timer = setTimeout(poll, 2000);
    }
    poll();
    helpers.registerMountedDisposable({ dispose() { active = false; clearTimeout(timer); } });
    example.addEventListener("click", () => { if (exampleUrl) helpers.openExternalSafe(exampleUrl); });
    async function run(button, operation, successKey) {
      button.disabled = true;
      try {
        const result = await operation();
        const message = result?.status === "ok" ? t(successKey) : t("externalApiErrorToken");
        core.ops.showToast(message, { error: result?.status !== "ok" });
      } catch { core.ops.showToast(t("externalApiErrorToken"), { error: true }); }
      finally { if (active) button.disabled = false; }
    }
    copy.addEventListener("click", () => run(copy, () => window.settingsAPI.copyExternalApiToken(), "externalApiTokenCopied"));
    rotate.addEventListener("click", () => run(rotate, () => window.settingsAPI.command("externalApi.rotateToken", {}), "externalApiTokenRotated"));
    return helpers.buildCollapsibleGroup({ id: "external-api", headerContent: header, defaultCollapsed: false,
      className: "remote-approval-channel-card external-api-channel-card", children: [body] });
  }

  root.ClawdSettingsTabExternalApi = { init(value) { core = value; }, buildChannelCard };
})(globalThis);
