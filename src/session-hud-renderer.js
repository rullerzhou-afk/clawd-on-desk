"use strict";

const { canOfferLocalFolder, focusUnavailableReasonKey } = globalThis.ClawdSessionFocusUnavailable;
const { taggedFallbackTag } = globalThis.ClawdSessionHudTaggedFallback;
const { splitHudExpandedRows } = globalThis.ClawdSessionHudExpanded;

const HUD_MAX_EXPANDED_ROWS = 3;
const HUD_MAX_EXPANDED_ROWS_LABELS = 5;
const HUD_TITLE_MAX_UNITS = 15;
const RECENT_DONE_UNREAD_MS = 60 * 1000;
const SESSION_ACTION_FEEDBACK_MS = 4000;

let snapshot = { sessions: [], orderedIds: [], hudTotalNonIdle: 0, hudLastTitle: null, hudShowStateLabels: true, hudShowElapsed: true, hudShowContextUsage: true, hudShowQuota: true, hudPinned: false, accountQuota: [] };
let i18nPayload = { lang: "en", translations: {} };

const unreadSessions = new Set();
const prevBadges = new Map();
const pendingFolderSessions = new Set();
let sessionActionFeedback = null;
let sessionActionFeedbackTimer = null;

const hudEl = document.getElementById("hud");

function isHudSession(session) {
  return !!session && !session.headless && session.state !== "sleeping"
    && !session.hiddenFromHud && !session.hudHiddenByPreference;
}

function t(key) {
  const dict = i18nPayload && i18nPayload.translations ? i18nPayload.translations : {};
  return dict[key] || key;
}

function formatElapsed(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 5) return t("sessionJustNow");
  if (sec < 60) return t("sessionHudElapsedSec").replace("{n}", sec);
  const min = Math.floor(sec / 60);
  if (min < 5) {
    const secRem = sec % 60;
    return t("sessionHudElapsedMinSec")
      .replace("{m}", min)
      .replace("{s}", secRem);
  }
  if (min < 60) return t("sessionMinAgo").replace("{n}", min);
  const hr = Math.floor(min / 60);
  return t("sessionHrAgo").replace("{n}", hr);
}

function formatTokenCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return "";
  if (n >= 1000000) {
    const formatted = (n / 1000000).toFixed(n >= 10000000 ? 0 : 1);
    return `${formatted.replace(/\.0$/, "")}m`;
  }
  if (n >= 1000) {
    const formatted = (n / 1000).toFixed(n >= 10000 ? 0 : 1);
    return `${formatted.replace(/\.0$/, "")}k`;
  }
  return String(Math.round(n));
}

function titleFor(session) {
  return session.displayTitle || session.sessionTitle || session.id || "";
}

function titleUnits(value) {
  let units = 0;
  for (const ch of String(value || "")) {
    if (/\s/.test(ch)) units += 0.5;
    else units += ch.charCodeAt(0) > 0x7F ? 2 : 1;
  }
  return units;
}

function shortenHudTitle(value) {
  const full = String(value || "").replace(/\s+/g, " ").trim();
  if (!full || titleUnits(full) <= HUD_TITLE_MAX_UNITS) return full;

  let units = 0;
  let out = "";
  for (const ch of full) {
    const nextUnits = /\s/.test(ch) ? 0.5 : (ch.charCodeAt(0) > 0x7F ? 2 : 1);
    if (units + nextUnits > HUD_TITLE_MAX_UNITS) break;
    out += ch;
    units += nextUnits;
  }

  let trimmed = out.trimEnd();
  const next = full[trimmed.length] || "";
  if (/[A-Za-z0-9]/.test(trimmed.slice(-1)) && /[A-Za-z0-9]/.test(next)) {
    const wordTrimmed = trimmed.replace(/\s+\S*$/, "").trimEnd();
    if (wordTrimmed && titleUnits(wordTrimmed) >= HUD_TITLE_MAX_UNITS * 0.55) {
      trimmed = wordTrimmed;
    }
  }
  return `${trimmed}\u2026`;
}

function orderedHudSessions(currentSnapshot) {
  const sessions = Array.isArray(currentSnapshot.sessions) ? currentSnapshot.sessions : [];
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const ids = Array.isArray(currentSnapshot.orderedIds)
    ? currentSnapshot.orderedIds
    : sessions.map((session) => session.id);
  const ordered = ids.map((id) => byId.get(id)).filter(Boolean);
  const orderedIds = new Set(ordered.map((session) => session.id));
  const missing = sessions.filter((session) => !orderedIds.has(session.id));
  return ordered.concat(missing).filter(isHudSession);
}

const STATE_CHIP_MAP = {
  thinking: { key: "sessionThinking", cls: "chip-thinking" },
  working: { key: "sessionWorking", cls: "chip-working" },
  executing: { key: "sessionExecuting", cls: "chip-working" },
  juggling: { key: "sessionJuggling", cls: "chip-juggling" },
};

const EVENT_CHIP_MAP = {
  PreCompact: { key: "sessionSweeping", cls: "chip-sweeping" },
  PreCompress: { key: "sessionSweeping", cls: "chip-sweeping" },
  PermissionRequest: { key: "sessionNotification", cls: "chip-notification" },
  Elicitation: { key: "sessionNotification", cls: "chip-notification" },
  Notification: { key: "sessionNotification", cls: "chip-notification" },
  WorktreeCreate: { key: "sessionWorktree", cls: "chip-worktree" },
};

function makeChipInfo(entry) {
  return entry ? { label: t(entry.key), cls: entry.cls } : null;
}

function hasActiveSubagents(session) {
  return Number.isSafeInteger(session && session.activeSubagentCount) && session.activeSubagentCount > 0;
}

function showUnreadCompletion(session) {
  return !hasActiveSubagents(session) && !session.pendingAttention && session.badge === "done" && unreadSessions.has(session.id);
}

function stateLabelStyle() {
  const style = snapshot.hudStateLabelStyle;
  if (snapshot.hudShowStateLabels === false || (style !== "text" && style !== "dot-text")) return "classic";
  return style;
}

function stateChipInfo(session) {
  if (snapshot.hudShowStateLabels === false) {
    return session && session.startupRecovered
      ? { label: t("sessionRecovered"), cls: "chip-recovered" }
      : null;
  }
  if (session.badge === "interrupted") return { label: t("sessionBadgeInterrupted"), cls: "chip-interrupted" };
  if (session.pendingAttention) return makeChipInfo(EVENT_CHIP_MAP.PermissionRequest);
  const rawEvent = session && session.lastEvent && session.lastEvent.rawEvent;
  const eventChip = makeChipInfo(EVENT_CHIP_MAP[rawEvent]);
  if (eventChip && (hasActiveSubagents(session) || (session.badge !== "done" && session.badge !== "interrupted"))) return eventChip;
  if (hasActiveSubagents(session)) return makeChipInfo(STATE_CHIP_MAP[session.effectiveState] || STATE_CHIP_MAP.juggling);

  if (session.badge === "running") {
    const stateChip = makeChipInfo(STATE_CHIP_MAP[session.state]);
    if (stateChip) {
      return session.startupRecovered
        ? { label: `${t("sessionRecovered")} · ${stateChip.label}`, cls: `${stateChip.cls} chip-recovered` }
        : stateChip;
    }
    if (session.startupRecovered) return { label: t("sessionRecovered"), cls: "chip-recovered" };
    return { label: t("sessionBadgeRunning"), cls: "chip-working" };
  }
  if (stateLabelStyle() !== "classic") {
    if (session.badge === "done") return { label: t("sessionBadgeDone"), cls: "chip-done" };
    if (session.badge === "idle") return { label: t("sessionBadgeIdle"), cls: "chip-idle" };
  }
  return null;
}

function usageChipInfo(session) {
  if (snapshot.hudShowContextUsage === false) return null;
  const usage = session && session.contextUsage;
  if (!usage) return null;
  const usedKnown = Number.isFinite(Number(usage.used));
  const percentKnown = Number.isFinite(Number(usage.percent));
  if (!usedKnown && !percentKnown) return null;
  if (percentKnown) {
    const percent = Math.max(0, Math.min(100, Math.round(Number(usage.percent))));
    const hasLimit = Number.isFinite(Number(usage.limit));
    let title;
    if (usedKnown && hasLimit) {
      title = t("sessionHudContextUsageTooltip")
        .replace("{used}", formatTokenCount(usage.used))
        .replace("{limit}", formatTokenCount(usage.limit))
        .replace("{percent}", percent);
    } else if (usedKnown) {
      title = t("sessionHudContextUsageTooltipUnknownLimit").replace("{used}", formatTokenCount(usage.used));
    } else {
      // Token counts unavailable (e.g. Qoder tokenCountsAvailable:false):
      // show only the percentage, never a misleading "0 tokens" tooltip.
      title = `${percent}%`;
    }
    return {
      label: `${percent}%`,
      cls: percent >= 90 ? "usage-hot" : (percent >= 75 ? "usage-warm" : "usage-neutral"),
      title,
    };
  }
  const usedLabel = formatTokenCount(usage.used);
  return {
    label: usedLabel,
    cls: "usage-neutral",
    title: t("sessionHudContextUsageTooltipUnknownLimit").replace("{used}", usedLabel),
  };
}

const BELL_SVG = `<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 22c1.1 0 2-.9 2-2h-4c0 1.1.9 2 2 2zm6-6v-5c0-3.07-1.64-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.63 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z"/></svg>`;
const FOCUS_UNAVAILABLE_SVG = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4l16 16"/><path d="M9.5 5h5"/><path d="M7 9h10"/><path d="M5 14h9"/><path d="M12 19h5"/></svg>`;
const FOLDER_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7h6l2 2h10v9H3z"/><path d="M3 7V5h6l2 2"/></svg>`;
const PIN_SVG_FILLED = `<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M14 4l6 6-4 1-3 3 1 5-2 1-4-4-5 5-1-1 5-5-4-4 1-2 5 1 3-3 1-4z"/></svg>`;
const PIN_SVG_OUTLINE = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="M14 4l6 6-4 1-3 3 1 5-2 1-4-4-5 5-1-1 5-5-4-4 1-2 5 1 3-3 1-4z"/></svg>`;

function updateUnread(sessions) {
  const now = Date.now();
  const currentIds = new Set(sessions.map((s) => s.id));
  for (const id of unreadSessions) {
    if (!currentIds.has(id)) unreadSessions.delete(id);
  }
  for (const session of sessions) {
    const prev = prevBadges.get(session.id);
    const curr = session.badge;
    if (curr !== "done") {
      unreadSessions.delete(session.id);
    } else if (prev !== undefined && prev !== "done") {
      unreadSessions.add(session.id);
    } else if (prev === undefined) {
      const updatedAt = Number(session.updatedAt);
      if (Number.isFinite(updatedAt) && now - updatedAt <= RECENT_DONE_UNREAD_MS) {
        unreadSessions.add(session.id);
      }
    }
    // Let the manual reminder take over so clearing it can't reveal an older completion bell.
    if (session.manuallyUnread === true) unreadSessions.delete(session.id);
    prevBadges.set(session.id, curr);
  }
  for (const id of prevBadges.keys()) {
    if (!currentIds.has(id)) prevBadges.delete(id);
  }
}

function splitHudLayout(sessions) {
  const maxRows = snapshot.hudShowStateLabels === false
    ? HUD_MAX_EXPANDED_ROWS
    : HUD_MAX_EXPANDED_ROWS_LABELS;
  return splitHudExpandedRows(sessions, maxRows);
}

function focusUnavailableTooltip(session) {
  return t(focusUnavailableReasonKey(session));
}

function showSessionFeedback(sessionId, feedback) {
  if (sessionActionFeedbackTimer) clearTimeout(sessionActionFeedbackTimer);
  sessionActionFeedback = {
    sessionId,
    ...feedback,
    expiresAt: Date.now() + SESSION_ACTION_FEEDBACK_MS,
  };
  render();
  sessionActionFeedbackTimer = setTimeout(() => {
    sessionActionFeedbackTimer = null;
    sessionActionFeedback = null;
    render();
  }, SESSION_ACTION_FEEDBACK_MS);
}

function sessionFeedbackText(session, now) {
  if (!sessionActionFeedback || sessionActionFeedback.sessionId !== session.id || sessionActionFeedback.expiresAt <= now) return "";
  // Discovery can finish during the feedback interval. Use the latest snapshot
  // for focus hints, but retain the original error from a folder operation.
  return sessionActionFeedback.type === "focus" ? focusUnavailableTooltip(session) : sessionActionFeedback.message;
}

function openFolderFailureText(result) {
  if (result && result.status === "error" && result.message) {
    return t("sessionOpenFolderFailed").replace("{reason}", result.message);
  }
  return t("sessionOpenFolderUnavailable");
}

function appendStatusDot(left, badge) {
  if (stateLabelStyle() === "text") return;
  const dot = document.createElement("span");
  dot.className = "dot dot-" + badge;
  left.appendChild(dot);
}

function createRowForSession(session, now) {
  const row = document.createElement("div");
  row.className = "row";
  const canFocus = session.canFocus === true;
  const feedbackText = sessionFeedbackText(session, now);
  if (!canFocus) {
    row.classList.add("row-unfocusable");
    row.title = focusUnavailableTooltip(session);
  }

  const left = document.createElement("div");
  left.className = "left";

  const runningChildren = hasActiveSubagents(session) && session.badge !== "interrupted";
  appendStatusDot(left, runningChildren ? "running" : (session.badge || "idle"));

  if (session.iconUrl) {
    const img = document.createElement("img");
    img.className = "agent-icon";
    img.alt = "";
    img.src = session.iconUrl;
    left.appendChild(img);
  }

  // Source marker for non-local sessions (compact emoji indicator)
  if (session.sourceType && session.sourceType !== "local") {
    const sourceMarker = document.createElement("span");
    sourceMarker.className = `hud-source hud-source-${session.sourceType}`;
    sourceMarker.title = session.sourceDisplayLabel || session.sourceLabel || "";
    sourceMarker.textContent = session.sourceType === "wsl" ? "🐧" : "🔗";
    left.appendChild(sourceMarker);
  }

  const title = document.createElement("span");
  const sessionTitle = titleFor(session);
  const fullTitle = session.codexProfileLabel
    ? `${session.codexProfileLabel} · ${sessionTitle}`
    : sessionTitle;
  const shortTitle = shortenHudTitle(fullTitle);
  title.className = feedbackText ? "title session-inline-feedback" : "title";
  const fallbackTag = !feedbackText && taggedFallbackTag(session);
  if (fallbackTag) {
    // Reserve the entire separator/tag, yielding project text and elapsed time
    // first when the compact HUD cannot fit every secondary field.
    title.classList.add("title-tagged-fallback");
    left.classList.add("left-tagged-fallback");
    row.classList.add("row-tagged-fallback");
    const suffix = ` · ${fallbackTag}`;
    const label = document.createElement("span");
    label.className = "title-fallback-label";
    label.textContent = fullTitle.slice(0, -suffix.length);
    const tag = document.createElement("span");
    tag.className = "title-fallback-tag";
    tag.textContent = suffix;
    title.appendChild(label);
    title.appendChild(tag);
    title.title = fullTitle;
  } else {
    title.textContent = feedbackText || shortTitle;
  }
  if (feedbackText) {
    title.title = feedbackText;
    title.setAttribute("aria-live", "polite");
  } else if (shortTitle && shortTitle !== fullTitle) {
    title.title = fullTitle;
  }
  left.appendChild(title);

  const showElapsed = snapshot.hudShowElapsed !== false;
  const right = document.createElement("span");
  right.className = "right";
  let hasRightContent = false;

  if (!feedbackText && (session.manuallyUnread === true || showUnreadCompletion(session))) {
    const bell = document.createElement("span");
    bell.className = "completion-bell unread-bell";
    bell.innerHTML = BELL_SVG;
    if (session.manuallyUnread === true) {
      bell.title = t("sessionUnreadBadge");
      bell.setAttribute("aria-label", t("sessionUnreadBadge"));
    }
    right.appendChild(bell);
    hasRightContent = true;

  }

  if (!canFocus) {
    if (!feedbackText) {
      const marker = document.createElement("span");
      marker.className = "focus-unavailable";
      marker.innerHTML = FOCUS_UNAVAILABLE_SVG;
      marker.title = focusUnavailableTooltip(session);
      marker.setAttribute("aria-label", focusUnavailableTooltip(session));
      right.appendChild(marker);
      hasRightContent = true;
    }

    if (canOfferLocalFolder(session)) {
      const openFolder = document.createElement("button");
      openFolder.type = "button";
      openFolder.className = "open-folder-button";
      openFolder.innerHTML = FOLDER_SVG;
      openFolder.title = t("dashboardOpenFolder");
      openFolder.setAttribute("aria-label", t("dashboardOpenFolder"));
      openFolder.disabled = pendingFolderSessions.has(session.id);
      openFolder.addEventListener("click", async (event) => {
        event.stopPropagation();
        if (pendingFolderSessions.has(session.id)) return;
        pendingFolderSessions.add(session.id);
        openFolder.disabled = true;
        render();
        let feedbackMessage = "";
        try {
          const result = await window.sessionHudAPI.openSessionFolder(session.id);
          if (!result || result.status !== "ok") {
            feedbackMessage = openFolderFailureText(result);
          }
        } catch (err) {
          feedbackMessage = t("sessionOpenFolderFailed")
            .replace("{reason}", err && err.message ? err.message : String(err));
          console.warn("open session folder threw:", err);
        }
        pendingFolderSessions.delete(session.id);
        if (feedbackMessage) showSessionFeedback(session.id, { type: "folder", message: feedbackMessage });
        else render();
      });
      right.appendChild(openFolder);
      hasRightContent = true;
    }
  }

  if (!feedbackText && session.claudeProfileLabel) {
    const profileChip = document.createElement("span");
    profileChip.className = "profile-chip";
    profileChip.textContent = session.claudeProfileLabel;
    profileChip.title = session.claudeConfigDir
      ? `${t("sessionClaudeProfile")}: ${session.claudeConfigDir}`
      : t("sessionClaudeProfile");
    right.appendChild(profileChip);
    hasRightContent = true;
  }

  const chipInfo = feedbackText ? null : stateChipInfo(session);
  if (chipInfo) {
    const chip = document.createElement("span");
    chip.className = `state-chip ${chipInfo.cls}`;
    chip.textContent = chipInfo.label;
    right.appendChild(chip);
    hasRightContent = true;
  }

  const usageInfo = feedbackText ? null : usageChipInfo(session);
  if (usageInfo && usageInfo.label) {
    const chip = document.createElement("span");
    chip.className = `usage-chip ${usageInfo.cls}`;
    chip.textContent = usageInfo.label;
    chip.title = usageInfo.title;
    right.appendChild(chip);
    hasRightContent = true;
  }

  if (showElapsed && !feedbackText) {
    const updatedAt = Number(session.updatedAt) || now;
    const elapsed = document.createElement("span");
    elapsed.className = "elapsed";
    elapsed.dataset.updatedAt = String(updatedAt);
    elapsed.textContent = formatElapsed(now - updatedAt);
    right.appendChild(elapsed);
    hasRightContent = true;
  }

  row.appendChild(left);
  if (hasRightContent) {
    if (fallbackTag) {
      // The elapsed column contributes zero to the grid's intrinsic floor;
      // mandatory chips retain their complete width while time can ellipsize.
      right.classList.add("right-tagged-fallback");
      right.style.gridTemplateColumns = Array.from(right.children, (child) =>
        child.className === "elapsed" ? "minmax(0, 1fr)" : "max-content").join(" ");
    }
    row.appendChild(right);
  }

  if (!feedbackText && session.planProgress) {
    const plan = session.planProgress;
    const progressText = t("codexPlanProgress")
      .replace("{completed}", plan.completed)
      .replace("{total}", plan.total)
      .replace("{percent}", plan.percent);
    // An absolute 2px overlay uses no horizontal flex space, including at
    // 160% HUD scale. The full steps/percentage stay available on hover.
    const track = document.createElement("div");
    track.className = "plan-progress-track";
    track.setAttribute("aria-label", progressText);
    const fill = document.createElement("div");
    fill.className = "plan-progress-fill";
    fill.style.width = String(Math.max(0, Math.min(100, plan.percent))) + "%";
    track.appendChild(fill);
    row.appendChild(track);
    row.title = row.title ? row.title + " · " + progressText : progressText;
  }

  row.addEventListener("click", () => {
    unreadSessions.delete(session.id);
    if (canFocus) {
      render();
      window.sessionHudAPI.focusSession(session.id);
    } else {
      showSessionFeedback(session.id, { type: "focus" });
    }
    // Fire-and-forget: the row click's primary intent is focus / unread
    // dismissal. ack failure shouldn't block the UI — the next snapshot
    // will reconcile the lifecycle flag.
    if (window.sessionHudAPI && typeof window.sessionHudAPI.ackCompletion === "function") {
      Promise.resolve(window.sessionHudAPI.ackCompletion(session.id)).catch((err) => {
        console.warn("ack completion threw:", err);
      });
    }
  });

  row.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (session.manuallyUnread !== true && session.canMarkUnread !== true) return;
    if (window.sessionHudAPI && typeof window.sessionHudAPI.showSessionContextMenu === "function") {
      Promise.resolve(window.sessionHudAPI.showSessionContextMenu(session.id)).catch((err) => {
        console.warn("show session context menu threw:", err);
      });
    }
  });

  return row;
}

function createFoldedRow(count) {
  const row = document.createElement("div");
  row.className = "row row-folded";

  const left = document.createElement("div");
  left.className = "left";

  appendStatusDot(left, "idle");

  const title = document.createElement("span");
  title.className = "title";
  title.textContent = t("sessionHudOtherActive").replace("{n}", count);
  left.appendChild(title);

  row.appendChild(left);

  row.addEventListener("click", () => {
    window.sessionHudAPI.openDashboard();
  });

  return row;
}

function createPinButton(pinned) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = pinned ? "pin-btn pinned" : "pin-btn";
  btn.innerHTML = pinned ? PIN_SVG_FILLED : PIN_SVG_OUTLINE;
  const tipKey = pinned ? "sessionHudUnpinTooltip" : "sessionHudPinTooltip";
  btn.title = t(tipKey);
  btn.setAttribute("aria-label", t(tipKey));
  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    window.sessionHudAPI.setPinned(!pinned);
  });
  return btn;
}

function render() {
  const sessions = orderedHudSessions(snapshot);
  const currentIds = new Set(sessions.map((session) => session.id));
  for (const sessionId of pendingFolderSessions) {
    if (!currentIds.has(sessionId)) pendingFolderSessions.delete(sessionId);
  }
  if (sessionActionFeedback && (!currentIds.has(sessionActionFeedback.sessionId)
    || (sessionActionFeedback.type === "focus" && sessions.some(s => s.id === sessionActionFeedback.sessionId && s.canFocus)))) {
    if (sessionActionFeedbackTimer) clearTimeout(sessionActionFeedbackTimer);
    sessionActionFeedbackTimer = null;
    sessionActionFeedback = null;
  }
  updateUnread(sessions);
  hudEl.replaceChildren();
  hudEl.classList.add("has-pin");
  // The HUD shows sessions only; account quota now lives in the pet-attached
  // quota ring window (quota-ring.html).
  if (!sessions.length) return;

  const now = Date.now();
  const { expanded, folded } = splitHudLayout(sessions);

  for (const session of expanded) {
    hudEl.appendChild(createRowForSession(session, now));
  }
  if (folded.length > 0) {
    hudEl.appendChild(createFoldedRow(folded.length));
  }

  hudEl.appendChild(createPinButton(snapshot.hudPinned === true));
}

function updateElapsedLabels() {
  const now = Date.now();
  for (const elapsed of document.querySelectorAll(".elapsed[data-updated-at]")) {
    const updatedAt = Number(elapsed.dataset.updatedAt);
    if (!Number.isFinite(updatedAt)) continue;
    elapsed.textContent = formatElapsed(now - updatedAt);
  }
}

async function init() {
  window.sessionHudAPI.onLangChange((payload) => {
    i18nPayload = payload || i18nPayload;
    render();
  });
  window.sessionHudAPI.onSessionSnapshot((nextSnapshot) => {
    snapshot = nextSnapshot || snapshot;
    render();
  });

  i18nPayload = await window.sessionHudAPI.getI18n() || i18nPayload;
  render();
  setInterval(updateElapsedLabels, 1000);
}

init().catch((err) => {
  hudEl.textContent = err && err.message ? err.message : String(err);
});
