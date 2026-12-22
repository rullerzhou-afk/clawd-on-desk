"use strict";

const TICK_SVG = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6.4 5 8.8 9.5 3.6"/></svg>';
const MIN_WIDTH = 26;
const MAX_WIDTH = 200;

let payload = null;
let i18nPayload = { lang: "en", translations: {} };
let contentKey = null;
let marker = null;
let expandedWidth = null;
const shell = document.getElementById("badgeShell");

function t(key) {
  const dict = i18nPayload && i18nPayload.translations ? i18nPayload.translations : {};
  return dict[key] || key;
}

function keyFor(next) {
  if (!next) return null;
  if (next.kind === "attention") return "attention";
  return JSON.stringify(["done", next.agentName, next.iconUrl]);
}

function tooltipFor(next) {
  if (next.kind === "attention") return t("sessionHudStatusAttention");
  if (next.agentName) {
    return t("sessionStatusBadgeDoneAgentTooltip").replace("{agent}", () => next.agentName);
  }
  return t("sessionStatusBadgeDoneTooltip");
}

function createTick(extraClass) {
  const tick = document.createElement("span");
  tick.className = extraClass ? `tick ${extraClass}` : "tick";
  tick.setAttribute("aria-hidden", "true");
  tick.innerHTML = TICK_SVG;
  return tick;
}

function openDashboard() {
  window.sessionStatusBadgeAPI.openDashboard()
    .catch((err) => console.warn("open dashboard failed:", err));
}

function buildAttentionMarker() {
  const badge = document.createElement("button");
  badge.type = "button";
  badge.className = "status-badge marker-attention";
  badge.textContent = "!";
  badge.addEventListener("click", openDashboard);
  return badge;
}

function buildDoneMarker(next) {
  const badge = document.createElement("button");
  badge.type = "button";
  badge.className = next.iconUrl
    ? "marker marker-done"
    : "marker marker-done marker-no-icon";

  if (next.iconUrl) {
    const ico = document.createElement("span");
    ico.className = "ico";
    const img = document.createElement("img");
    img.src = next.iconUrl;
    img.alt = "";
    ico.appendChild(img);
    ico.appendChild(createTick("mini"));
    badge.appendChild(ico);
  }

  const label = document.createElement("span");
  label.className = "label";
  const name = document.createElement("span");
  name.className = "label-name";
  name.textContent = next.agentName;
  label.appendChild(name);
  label.appendChild(createTick());
  badge.appendChild(label);

  if (!next.iconUrl) {
    const solo = document.createElement("span");
    solo.className = "solo-check";
    solo.setAttribute("aria-hidden", "true");
    solo.textContent = "\u2713";
    badge.appendChild(solo);
  }

  badge.addEventListener("click", openDashboard);
  return badge;
}

function reportWidth(width) {
  window.sessionStatusBadgeAPI.reportWidth(width)
    .catch((err) => console.warn("report badge width failed:", err));
}

function buildMarker(next) {
  payload = next;
  contentKey = keyFor(next);
  shell.replaceChildren();
  marker = null;
  expandedWidth = null;
  if (!next) return;
  marker = next.kind === "attention" ? buildAttentionMarker() : buildDoneMarker(next);
  shell.appendChild(marker);
  if (next.kind === "done") {
    marker.classList.add("still");
    // Measure the expanded form before the collapsed class can shrink it.
    const width = Math.ceil(marker.offsetWidth) + 1;
    expandedWidth = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, width));
  }
}

function updateMarker(next = payload) {
  payload = next;
  if (!marker || !payload) {
    shell.replaceChildren();
    shell.classList.remove("side-left");
    return;
  }
  const done = payload.kind === "done";
  shell.classList.toggle("side-left", done && payload.side === "left");
  if (done) marker.classList.toggle("small", !payload.expanded);
  const tooltip = tooltipFor(payload);
  marker.title = tooltip;
  marker.setAttribute("aria-label", tooltip);
}

async function init() {
  window.sessionStatusBadgeAPI.onSnapshot((next) => {
    const rebuilt = keyFor(next) !== contentKey;
    if (rebuilt) buildMarker(next);
    updateMarker(next);
    if (rebuilt && marker) {
      // Settle the first look before transitions come back.
      void marker.offsetWidth;
      marker.classList.remove("still");
    }
    // Report a new marker even when it starts folded: a bubble may only be in
    // the way of the maximum width. Repeat on opening in case a report was refused.
    if (next && next.kind === "done" && (rebuilt || next.expanded)) reportWidth(expandedWidth);
  });
  window.sessionStatusBadgeAPI.onLangChange((next) => {
    i18nPayload = next || i18nPayload;
    updateMarker();
  });
  i18nPayload = await window.sessionStatusBadgeAPI.getI18n() || i18nPayload;
  updateMarker();
}

init().catch((err) => console.warn("session attention marker failed:", err));
