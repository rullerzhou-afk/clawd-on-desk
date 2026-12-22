"use strict";

let kind = null;
let i18nPayload = { lang: "en", translations: {} };
const shell = document.getElementById("badgeShell");

function t(key) {
  const dict = i18nPayload && i18nPayload.translations ? i18nPayload.translations : {};
  return dict[key] || key;
}

function render() {
  shell.replaceChildren();
  if (kind !== "attention" && kind !== "done") return;
  const badge = document.createElement("button");
  badge.type = "button";
  badge.className = `status-badge marker-${kind}`;
  badge.textContent = kind === "attention" ? "!" : "\u2713";
  badge.title = kind === "attention" ? t("sessionHudStatusAttention") : t("sessionStatusBadgeDoneTooltip");
  badge.setAttribute("aria-label", badge.title);
  badge.addEventListener("click", () => {
    window.sessionStatusBadgeAPI.openDashboard().catch((err) => console.warn("open dashboard failed:", err));
  });
  shell.appendChild(badge);
}

async function init() {
  window.sessionStatusBadgeAPI.onSnapshot((next) => {
    kind = next?.kind;
    render();
  });
  window.sessionStatusBadgeAPI.onLangChange((next) => {
    i18nPayload = next || i18nPayload;
    render();
  });
  i18nPayload = await window.sessionStatusBadgeAPI.getI18n() || i18nPayload;
  render();
}

init().catch((err) => console.warn("session attention marker failed:", err));
