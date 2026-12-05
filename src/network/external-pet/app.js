"use strict";

(() => {
  const chinese = navigator.language.toLowerCase().startsWith("zh");
  const strings = chinese ? {
    connection: "连接", title: "让桌宠陪在这块屏幕上。", setupHint: "在 Clawd 设置的外部 API 中开启桌宠显示，并为此客户端授予“显示桌宠”权限。",
    endpoint: "Clawd 地址", token: "客户端令牌", connect: "连接", cancel: "取消", disconnect: "断开连接",
    connectHint: "连接 Clawd，让桌宠来到这块屏幕。", disconnected: "未连接", connecting: "连接中…", connected: "已连接", loading: "正在加载桌宠…",
    unavailable: "当前动画暂不可用", forbidden: "请开启桌宠显示，并检查客户端权限。", access_changed: "客户端访问已变更，请重新连接。",
    connection_error: "无法连接 Clawd", resyncing: "正在重新同步…", pause: "暂停", resume: "继续", paused: "已暂停", fullscreen: "全屏", exitFullscreen: "退出全屏", board: "会话",
    idle: "待机", thinking: "思考中", working: "工作中", executing: "处理工具", juggling: "子任务进行中", attention: "已完成", notification: "等你确认", sleeping: "休息中", error: "需要关注",
  } : {
    connection: "Connection", title: "Your desk pet, on this screen.", setupHint: "Enable pet sharing in Clawd's External API settings, then grant this client Show pet permission.",
    endpoint: "Clawd address", token: "Client token", connect: "Connect", cancel: "Cancel", disconnect: "Disconnect",
    connectHint: "Connect your screen to Clawd.", disconnected: "Not connected", connecting: "Connecting…", connected: "Connected", loading: "Loading your pet…",
    unavailable: "This animation is temporarily unavailable", forbidden: "Enable pet sharing and check this client's permission.", access_changed: "Client access changed. Connect again with its current token.",
    connection_error: "Could not connect to Clawd", resyncing: "Syncing again…", pause: "Pause", resume: "Resume", paused: "Paused", fullscreen: "Full screen", exitFullscreen: "Exit full screen", board: "Sessions",
    idle: "Idle", thinking: "Thinking", working: "Working", executing: "Handling tools", juggling: "Working with subagents", attention: "Done", notification: "Waiting for you", sleeping: "Resting", error: "Needs attention",
  };
  const t = key => strings[key] || key;
  document.documentElement.lang = chinese ? "zh" : "en";
  for (const element of document.querySelectorAll("[data-text]")) element.textContent = t(element.dataset.text);
  const byId = id => document.getElementById(id);
  const status = byId("status"), empty = byId("empty"), dialog = byId("connection"), tokenInput = byId("token"), endpoint = byId("endpoint");
  const pause = byId("pause"), form = byId("connect-form"), error = byId("connect-error");
  endpoint.value = location.origin + "/api/v1/ws";
  let client = null, subscribed = false, reconciling = false, reconcileAgain = false, paused = false, connected = false, latest = null;
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const { PetPlayer, MAX_ASSET_BYTES } = globalThis.ClawdPetPlayer;
  const player = new PetPlayer({ element: byId("pet-stage"), onStatus(value) {
    empty.hidden = value === "ready";
    if (!paused) status.textContent = t(value === "ready" ? "connected" : value);
    if (value !== "ready") empty.textContent = t(value);
  }, async getAsset(asset, signal) {
    const current = client;
    if (!current?.data?.capabilities.pet || !subscribed || document.hidden) throw new Error("Pet access ended");
    const url = new URL(current.url); url.protocol = url.protocol === "wss:" ? "https:" : "http:";
    url.pathname = "/api/v1/pet/assets/" + asset.id;
    // The URL contains only a content hash. Credentials are memory-only headers,
    // never query parameters, storage entries or part of a downloadable SVG.
    const response = await fetch(url, { headers: { Authorization: "Bearer " + current.token }, signal,
      credentials: "omit", cache: "no-cache", redirect: "error" });
    if (!response.ok || Number(response.headers.get("content-length")) > MAX_ASSET_BYTES) throw new Error("Image unavailable");
    return response.blob();
  } });

  async function reconcile() {
    if (reconciling) { reconcileAgain = true; return; }
    reconciling = true;
    try {
      do {
        reconcileAgain = false;
        const target = client;
        const wants = !!target?.data?.capabilities.pet && !paused && !document.hidden;
        pause.disabled = !connected || !target?.data?.capabilities.pet;
        if (!wants && subscribed) {
          subscribed = false;
          try { await target?.command("pet.unsubscribe", {}); } catch {}
        } else if (wants && !subscribed) {
          subscribed = true;
          try {
            const result = await target.command("pet.subscribe", {});
            if (client === target && result.status !== "subscribed") {
              subscribed = false; player.clear({ cache: true }); status.textContent = t("forbidden");
            }
          } catch { if (client === target) subscribed = false; }
        }
      } while (reconcileAgain);
    } finally { reconciling = false; }
  }
  function disconnect() {
    client?.close(); client = null; connected = false; subscribed = false; latest = null;
    player.dispose(); empty.hidden = false; empty.textContent = t("connectHint");
    status.textContent = t("disconnected"); pause.disabled = true; byId("disconnect").hidden = true;
  }
  form.addEventListener("submit", event => {
    event.preventDefault(); error.textContent = "";
    const token = tokenInput.value.trim(), address = endpoint.value.trim();
    let next;
    try {
      next = new globalThis.ClawdExternalSessionClient.ExternalSessionClient({ url: address, token,
        onStatus(value) { if (client === next) status.textContent = t(value); },
        onState(value) {
          if (client !== next) return;
          connected = !!value; byId("disconnect").hidden = !value;
          if (!value) { subscribed = false; latest = null; player.clear({ cache: true }); empty.hidden = false; }
          else if (!value.capabilities.pet) { subscribed = false; player.clear({ cache: true }); empty.hidden = false; empty.textContent = t("forbidden"); status.textContent = t("forbidden"); }
          void reconcile();
        }, onPet(message) {
          if (client !== next || paused || document.hidden || !next.data?.capabilities.pet) return;
          if (!message || message.status !== "ready") {
            player.clear({ cache: message?.status === "forbidden" }); empty.hidden = false;
            empty.textContent = t(message?.status || "disconnected"); return;
          }
          latest = message.pet; byId("theme-name").textContent = latest.theme.name || "Clawd";
          byId("state-label").textContent = t(latest.visual.logicalState || latest.visual.state);
          void player.show(latest, { still: reducedMotion.matches });
        },
      });
    } catch { error.textContent = t("connection_error"); return; }
    disconnect(); client = next; paused = false; pause.textContent = t("pause");
    tokenInput.value = ""; tokenInput.required = true;
    dialog.close(); client.connect();
  });
  byId("settings").addEventListener("click", () => { error.textContent = ""; dialog.showModal(); });
  byId("cancel").addEventListener("click", () => dialog.close());
  byId("disconnect").addEventListener("click", () => { disconnect(); dialog.close(); });
  pause.addEventListener("click", () => {
    paused = !paused; pause.textContent = t(paused ? "resume" : "pause");
    if (paused) { player.pause(); status.textContent = t("paused"); }
    else { player.clear(); latest = null; status.textContent = t("loading"); }
    void reconcile();
  });
  byId("fullscreen").addEventListener("click", async () => {
    try { if (document.fullscreenElement) await document.exitFullscreen(); else await document.documentElement.requestFullscreen(); } catch {}
  });
  document.addEventListener("fullscreenchange", () => { byId("fullscreen").textContent = t(document.fullscreenElement ? "exitFullscreen" : "fullscreen"); });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { player.clear(); latest = null; }
    void reconcile();
  });
  byId("pet-stage").addEventListener("click", () => document.body.classList.toggle("controls-visible"));
  reducedMotion.addEventListener("change", () => { if (latest && !paused && !document.hidden) void player.show(latest, { still: reducedMotion.matches }); });
  window.addEventListener("pagehide", () => { player.clear({ cache: true }); client?.close(); subscribed = false; });
  window.addEventListener("pageshow", event => { if (event.persisted) client?.connect(); });
  // Useful for the device UI and acceptance fixture, with no credentials or
  // decoded image objects in the published diagnostic value.
  globalThis.ClawdPetScreen = { getStatus: () => ({ connected, subscribed, paused,
    cachedBytes: player.cacheBytes, cacheEntries: player.cache.size, hasImage: !!player.current }) };
  dialog.showModal();
})();
