"use strict";

(function initSettingsTabAgents(root) {
  const {
    getAgentEventSourceBadgeKey,
    sortAgentMetadataForSettings,
  } = root.ClawdSettingsAgentOrder || {};
  let state = null;
  let runtime = null;
  let readers = null;
  let helpers = null;
  let ops = null;
  let coreRef = null;
  const INSTALL_HINT_CONFIDENCES = new Set(["high", "medium"]);
  const CUSTOM_TOOL_SCAN_STATUS_MIN_MS = 1200;
  let agentHintActionPending = false;
  // Claude config folders as main resolves them ({ dir, label, primary, exists }).
  // null until the first fetch; refreshed after every add/remove/rename.
  let claudeConfigDirs = null;
  let claudeConfigDirsLoading = false;
  let agentInstallHintResetPending = false;
  let agentCleanupHintResetPending = false;
  const permissionModePending = new Set();
  let dshNoticesRequestSeq = 0;
  const dshNoticeContainers = new Set();
  const installSkippedNoticeContainers = new Map();

  function getInstallSkippedMap() {
    if (!runtime.agentInstallSkipped || typeof runtime.agentInstallSkipped !== "object") {
      runtime.agentInstallSkipped = {};
    }
    return runtime.agentInstallSkipped;
  }

  function isGenericNotInstalledReason(reason) {
    if (!reason || typeof reason !== "string") return true;
    // Keep the not-installed reasons aligned with isNotInstalledReason in src/integration-sync.js.
    return (
      reason === "not-found" ||
      reason === "not-installed" ||
      reason === "grok-home-missing" ||
      reason.endsWith("-not-found") ||
      reason.endsWith("-not-installed")
    );
  }

  function detectorSourceLabel(hint) {
    if (!hint || !hint.detectedInstalled) return "";
    const reason = typeof hint.reason === "string" ? hint.reason : "";
    let label = t("agentInstallSkippedDetectorGeneric");
    if (reason === "desktop-app") label = t("agentInstallSkippedDetectorDesktopApp");
    else if (reason === "command-path") label = t("agentInstallSkippedDetectorCommand");
    else if (reason === "parent-dir") label = t("agentInstallSkippedDetectorParentDir");
    else if (reason === "custom-path") label = t("agentInstallSkippedDetectorCustomPath");
    const detail = typeof hint.detail === "string" ? hint.detail.trim() : "";
    return detail ? `${label} (${detail})` : label;
  }

  function skippedTargetReasonText(entry) {
    if (!entry || typeof entry !== "object") return "";
    const reason = typeof entry.reason === "string" ? entry.reason : "";
    if (reason === "web-not-used") return t("agentInstallSkippedTargetWebNotUsed");
    if (reason === "desktop-profile-uninitialized") return t("agentInstallSkippedTargetDesktopUninitialized");
    if (reason === "desktop-not-installed") return t("agentInstallSkippedTargetDesktopNotInstalled");
    if (typeof entry.resultMessage === "string" && entry.resultMessage.trim()) return entry.resultMessage.trim();
    if (typeof entry.resultReason === "string" && entry.resultReason.trim()) return entry.resultReason.trim();
    return reason;
  }

  function formatSkippedTargetsSummary(targets) {
    if (!targets || typeof targets !== "object") return "";
    const orderedKeys = [
      "web",
      "desktop",
      ...Object.keys(targets).filter((key) => key !== "web" && key !== "desktop"),
    ];
    const parts = [];
    for (const profile of orderedKeys) {
      const entry = targets[profile];
      if (!entry) continue;
      const text = skippedTargetReasonText(entry);
      if (!text) continue;
      const profileLabel = profile === "web" || profile === "desktop"
        ? dshNoticeProfileLabel(profile)
        : profile;
      parts.push(fillTemplate(t("dshNoticeLine"), { profile: profileLabel, text }));
    }
    return parts.join(" · ");
  }

  function buildSkippedInstallFeedback(agent, result) {
    const agentId = agent && agent.id;
    const agentName = (agent && (agent.name || agent.id)) || "";
    const reason = result && typeof result.reason === "string" ? result.reason : "";
    const rawMessage = result && typeof result.message === "string" ? result.message.trim() : "";
    const syntheticFallback = agentId ? `Skipped installing ${agentId}` : "";
    const specificMessage = rawMessage && rawMessage !== syntheticFallback ? rawMessage : "";
    const targets = result && result.targets && typeof result.targets === "object" ? result.targets : null;
    const desktopReason = targets && targets.desktop && typeof targets.desktop.reason === "string"
      ? targets.desktop.reason
      : "";
    const hint = agentId ? getInstallationHint(agentId) : null;
    const detectedInstalled = Boolean(hint && hint.detectedInstalled);
    const genericMissing = isGenericNotInstalledReason(reason);
    const targetsSummary = formatSkippedTargetsSummary(targets);
    const hasSpecificDetail = Boolean(targetsSummary || !genericMissing);
    const isDshDesktopUninitialized = (
      reason === "no-applicable-target" && desktopReason === "desktop-profile-uninitialized"
    );
    const detectorConflict = detectedInstalled && !isDshDesktopUninitialized && (
      genericMissing || reason === "no-applicable-target"
    );

    let primaryText = "";
    let toastDetail = "";
    if (isDshDesktopUninitialized) {
      primaryText = t("agentInstallSkippedDshDesktopUninitialized");
      toastDetail = primaryText;
    } else if (genericMissing) {
      if (detectedInstalled) {
        primaryText = t("agentInstallSkippedInstallerNotFound");
        toastDetail = primaryText;
      }
    } else {
      primaryText = specificMessage || reason;
      toastDetail = primaryText;
    }

    const secondaryLines = [];
    if (targetsSummary) secondaryLines.push(targetsSummary);
    if (detectedInstalled) {
      const source = detectorSourceLabel(hint);
      if (source) {
        secondaryLines.push(formatHintResult(t("agentInstallSkippedDetectedSource"), { source }));
      }
    }

    let toast;
    if (!hasSpecificDetail && !detectedInstalled) {
      toast = formatHintResult(t("agentIntegrationInstallSkipped"), { agents: agentName });
    } else if (detectorConflict) {
      toast = formatHintResult(t("agentIntegrationInstallSkippedDetectorConflict"), {
        agents: agentName,
        detail: toastDetail,
      });
    } else {
      toast = formatHintResult(t("agentIntegrationInstallSkippedWithReason"), {
        agents: agentName,
        detail: toastDetail,
      });
    }

    const showInline = Boolean(primaryText && (hasSpecificDetail || detectedInstalled));
    return {
      toast,
      hasSpecificDetail,
      detectorConflict,
      showInline,
      notice: showInline ? { primaryText, secondaryLines } : null,
    };
  }

  function renderSkippedInstallNotice(container, agentId) {
    const entry = agentId ? getInstallSkippedMap()[agentId] : null;
    container.textContent = "";
    if (!entry || !entry.primaryText) {
      container.hidden = true;
      return;
    }
    container.hidden = false;
    const item = document.createElement("div");
    item.className = "agent-dsh-notice agent-install-skipped-notice";
    item.dataset.kind = "skipped-install";
    const line = document.createElement("div");
    line.className = "agent-dsh-notice-line";
    line.textContent = entry.primaryText;
    item.appendChild(line);
    for (const detail of entry.secondaryLines || []) {
      const detailLine = document.createElement("div");
      detailLine.className = "agent-dsh-notice-line agent-install-skipped-detail";
      detailLine.textContent = detail;
      item.appendChild(detailLine);
    }
    const actions = document.createElement("div");
    actions.className = "agent-dsh-notice-actions";
    const dismissBtn = helpers.buildButton({
      labelKey: "dshNoticeAcknowledge",
      size: "compact",
      className: "agent-install-skipped-ack",
    });
    dismissBtn.addEventListener("click", (ev) => {
      if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
      clearAgentInstallSkipped(agentId);
    });
    actions.appendChild(dismissBtn);
    item.appendChild(actions);
    container.appendChild(item);
  }

  function refreshMountedInstallSkippedNotices(targetAgentId = null) {
    for (const [agentId, container] of [...installSkippedNoticeContainers.entries()]) {
      if (typeof container.isConnected === "boolean" && !container.isConnected) {
        installSkippedNoticeContainers.delete(agentId);
        continue;
      }
      if (targetAgentId && agentId !== targetAgentId) continue;
      renderSkippedInstallNotice(container, agentId);
    }
  }

  function recordSkippedInstall(agent, result) {
    const feedback = buildSkippedInstallFeedback(agent, result);
    const agentId = agent && agent.id;
    if (agentId) {
      if (feedback.showInline && feedback.notice) {
        getInstallSkippedMap()[agentId] = feedback.notice;
      } else {
        delete getInstallSkippedMap()[agentId];
      }
      refreshMountedInstallSkippedNotices(agentId);
    }
    return feedback;
  }

  function clearAgentInstallSkipped(agentId) {
    if (!agentId) return;
    const map = getInstallSkippedMap();
    if (!(agentId in map)) return;
    delete map[agentId];
    refreshMountedInstallSkippedNotices(agentId);
  }
  const deepseekBalanceCards = new Set();

  function t(key) {
    return helpers.t(key);
  }

  function render(parent) {
    if (ops && typeof ops.fetchAgentInstallationHints === "function") {
      ops.fetchAgentInstallationHints();
    }
    resetMissingInstallDismissals();
    resetRestoredCleanupDismissals();

    const h1 = document.createElement("h1");
    h1.textContent = t("agentsTitle");
    parent.appendChild(h1);

    const subtitle = document.createElement("p");
    subtitle.className = "subtitle";
    subtitle.textContent = t("agentsSubtitle");
    parent.appendChild(subtitle);

    const metadata = runtime.agentMetadata || [];
    const agents = typeof sortAgentMetadataForSettings === "function"
      ? sortAgentMetadataForSettings(metadata)
      : metadata;
    const categorized = categorizeAgentsForSections(agents);
    const subtab = resolveAgentsSubtab(categorized);

    const switcher = buildAgentSubtabRow(subtab, categorized);
    parent.appendChild(switcher.row);
    for (const panel of switcher.control.panels.values()) parent.appendChild(panel);
    parent = switcher.control.panels.get(subtab);

    // Each banner lives in the subtab it acts on: "your integration outlived
    // its agent" is about the connected list. Discover has no install banner:
    // the detected section and every row already carry the same Install action.
    if (subtab === "discover") {
      renderDiscoverSubtab(parent, categorized);
      return;
    }

    const cleanupHints = getRecommendedCleanupHints();
    if (cleanupHints.length > 0) {
      parent.appendChild(buildAgentCleanupHintBanner(cleanupHints));
    }
    renderConnectedSubtab(parent, categorized, metadata.length === 0);
  }

  // "connected" unless nothing is connected yet — a first run would otherwise
  // open on an empty list instead of the agents it could add. Once the user
  // picks a subtab their choice is pinned for the rest of the session.
  function resolveAgentsSubtab(categorized) {
    if (runtime.agentsSubtab === "connected" || runtime.agentsSubtab === "discover") {
      return runtime.agentsSubtab;
    }
    return categorized.connected.length > 0 ? "connected" : "discover";
  }

  function renderConnectedSubtab(parent, categorized, noAgentsAtAll) {
    if (categorized.connected.length > 0) {
      // No section title: the subtab pill already says "Connected".
      const section = helpers.buildSection("", buildAgentRows(categorized.connected));
      section.classList.add("agent-section", "agent-section-connected");
      parent.appendChild(section);
      return;
    }
    const empty = document.createElement("div");
    empty.className = "placeholder";
    const message = noAgentsAtAll ? t("agentsEmpty") : t("agentsConnectedEmpty");
    empty.innerHTML = `<div class="placeholder-desc">${helpers.escapeHtml(message)}</div>`;
    parent.appendChild(empty);
  }

  function renderDiscoverSubtab(parent, categorized) {
    parent.appendChild(buildDetectedSection(categorized));
    if (categorized.unavailable.length > 0) {
      parent.appendChild(buildUnavailableSection(categorized.unavailable));
    }
    parent.appendChild(buildCustomToolsSection());
  }

  // The actionable half of Discover: everything the detector found locally but
  // that is not integrated yet. The title carries the same count as the subtab
  // pill, and "Install all" only appears when there is more than one to batch.
  function buildDetectedSection(categorized) {
    const recommended = categorized.recommended;
    const heading = document.createElement("h2");
    heading.className = "section-title agent-detected-title";
    const headingText = document.createElement("span");
    headingText.textContent = `${t("agentSectionRecommended")} · ${recommended.length}`;
    heading.appendChild(headingText);
    if (recommended.length >= 2) {
      const installAll = helpers.buildButton({
        labelKey: agentHintActionPending ? "agentIntegrationWorking" : "agentInstallAllDetected",
        size: "compact",
        className: "agent-install-all",
        disabled: !!agentHintActionPending,
        pending: !!agentHintActionPending,
      });
      installAll.addEventListener("click", () => {
        installRecommendedHints(recommended.map((agent) => agent.id));
      });
      heading.appendChild(installAll);
    }

    const rows = recommended.length > 0
      ? buildAgentRows(recommended)
      : [buildEmptyDetectedRow()];
    const section = helpers.buildSection("", rows);
    section.classList.add("agent-section", "agent-section-recommended");
    section.insertBefore(heading, section.children[0] || null);
    return section;
  }

  // Placeholder row for the Discover "Detected locally" section at N = 0.
  function buildEmptyDetectedRow() {
    const empty = document.createElement("div");
    empty.className = "placeholder agent-detected-empty";
    const desc = document.createElement("div");
    desc.className = "placeholder-desc";
    desc.textContent = t("agentDetectedEmpty");
    empty.appendChild(desc);
    return empty;
  }

  // A catalog of what Clawd supports, not a to-do list — collapsed by default
  // so the two actionable blocks above it stay in view, and searchable because
  // it is long enough that scanning it by eye is the slow path.
  function buildUnavailableSection(agents) {
    const rows = agents.map((agent) => {
      const row = buildAgentGroup(agent);
      row.dataset.agentSearch = `${agent.name || ""} ${agent.id || ""}`.toLowerCase();
      return row;
    });

    const count = document.createElement("span");
    count.className = "agent-section-count";

    function applyFilter() {
      const query = (runtime.agentsUnavailableQuery || "").trim().toLowerCase();
      let shown = 0;
      for (const row of rows) {
        const matches = !query || String(row.dataset.agentSearch || "").includes(query);
        row.classList.toggle("agent-row-filtered-out", !matches);
        if (matches) shown += 1;
      }
      // Counts what is on screen, so the number always matches what you see.
      count.textContent = String(shown);
    }

    const search = helpers.buildTextInput({
      type: "search",
      size: "compact",
      className: "agent-section-search",
      placeholder: t("agentSearchPlaceholder"),
      ariaLabel: t("agentSearchPlaceholder"),
      value: runtime.agentsUnavailableQuery || "",
      stopPropagation: true,
    });
    // The input sits inside the collapsible header, so the shared primitive
    // stops click/keydown propagation before the header can toggle.
    function commitQuery(event) {
      runtime.agentsUnavailableQuery = (event && event.target && event.target.value) || "";
      applyFilter();
      // Typing into a collapsed catalog would filter rows nobody can see.
      if (runtime.agentsUnavailableQuery && group.classList.contains("collapsed")) {
        const header = group.querySelector(".collapsible-group-header");
        // HTMLElement.click() in the browser; the test DOM has no click(), but
        // its dispatchEvent takes a plain descriptor.
        if (header && typeof header.click === "function") header.click();
        else if (header) header.dispatchEvent({ type: "click", bubbles: false });
      }
    }

    // Mid-composition the field holds pinyin/kana keystrokes rather than a
    // query, and filtering on those empties the list under the candidate
    // window while the user is still picking a character.
    let composing = false;
    search.addEventListener("compositionstart", () => { composing = true; });
    search.addEventListener("compositionend", (event) => {
      composing = false;
      commitQuery(event);
    });
    search.addEventListener("input", (event) => {
      if (composing) return;
      commitQuery(event);
    });

    const summary = document.createElement("div");
    summary.className = "agent-section-summary";
    summary.appendChild(search);
    summary.appendChild(count);

    const group = helpers.buildCollapsibleGroup({
      id: "agents:unavailable",
      title: t("agentSectionUnavailable"),
      summary,
      children: rows,
      defaultCollapsed: true,
      className: "agent-unavailable-group",
    });
    applyFilter();

    const section = helpers.buildSection("", [group]);
    section.classList.add("agent-section", "agent-section-unavailable");
    return section;
  }

  function getAgentMetadata(agentId) {
    return (runtime.agentMetadata || []).find((agent) => agent && agent.id === agentId) || null;
  }

  function getAgentDisplayName(agentId) {
    const agent = getAgentMetadata(agentId);
    return (agent && (agent.name || agent.id)) || agentId;
  }

  function formatAgentNames(agentIds) {
    const names = agentIds.map(getAgentDisplayName);
    if (typeof Intl !== "undefined" && typeof Intl.ListFormat === "function") {
      try {
        return new Intl.ListFormat((state.snapshot && state.snapshot.lang) || "en", {
          style: "short",
          type: "conjunction",
        }).format(names);
      } catch {
        // Fall back to the explicit locale separator below.
      }
    }
    return names.join(t("agentListSeparator"));
  }

  function getRecommendedCleanupHints() {
    const hints = runtime.agentInstallationHints;
    const entries = hints && Array.isArray(hints.agents) ? hints.agents : [];
    const dismissed = state.snapshot && state.snapshot.dismissedAgentCleanupHints;
    return entries.filter((entry) => {
      if (!entry || typeof entry.agentId !== "string") return false;
      // #895: strict false only. A detector entry that never reported on this
      // agent is unknown, and proposing a deletion on unknown is how a working
      // integration gets torn out.
      if (entry.detectedInstalled !== false) return false;
      const meta = getAgentMetadata(entry.agentId);
      // Fail closed: metadata that predates cleanupSuggestionExempt, or that
      // failed to load at all, must not be read as "safe to remove".
      if (!meta || meta.cleanupSuggestionExempt !== false) return false;
      if (!readers.readAgentIntegrationInstalled(entry.agentId)) return false;
      if (dismissed && dismissed[entry.agentId] === true) return false;
      return true;
    });
  }

  function categorizeAgentsForSections(agents) {
    const sections = {
      connected: [],
      recommended: [],
      unavailable: [],
    };
    for (const agent of agents) {
      if (!agent || !agent.id) continue;
      // A custom agent only exists in metadata once it has been registered,
      // and registering is what connects it — there is nothing left to install,
      // so it belongs with the connected agents whether or not its path still
      // resolves. A vanished path surfaces through its own row, not by
      // demoting the agent into the discover subtab.
      if (agent.custom) {
        sections.connected.push(agent);
        continue;
      }
      if (agent.eventSource === "log-poll") {
        const available = agent.localLogAvailable || readers.readAgentFlagValue(agent.id, "enabled");
        sections[available ? "connected" : "unavailable"].push(agent);
      } else if (readers.readAgentIntegrationInstalled(agent.id)) {
        sections.connected.push(agent);
      } else if (hasRecommendedLocalInstall(agent.id)) {
        sections.recommended.push(agent);
      } else {
        sections.unavailable.push(agent);
      }
    }
    return sections;
  }

  function hasRecommendedLocalInstall(agentId) {
    const entry = getInstallationHint(agentId);
    return !!(
      entry
      && entry.detectedInstalled === true
      && INSTALL_HINT_CONFIDENCES.has(entry.confidence)
    );
  }

  function getInstallationHint(agentId, custom = false) {
    const hints = runtime.agentInstallationHints;
    const entries = custom
      ? (hints && Array.isArray(hints.customAgents) ? hints.customAgents : [])
      : (hints && Array.isArray(hints.agents) ? hints.agents : []);
    return entries.find((entry) => entry && entry.agentId === agentId) || null;
  }

  function getCustomAgentUnavailableLabelKey(hint) {
    if (hint && hint.reason === "not-executable") return "customToolDetectionNotExecutable";
    if (hint && hint.reason === "not-file") return "customToolDetectionNotFile";
    return "customToolDetectionMissing";
  }

  function buildAgentRows(agents) {
    return agents.map((agent) => buildAgentGroup(agent));
  }

  // Splits the tab into "agent list" and "discover and add". The list is the
  // default because it is what the tab is for; manual discovery is the fallback
  // for when the built-in scan came up empty.
  function buildAgentSubtabRow(current, categorized) {
    const row = document.createElement("div");
    row.className = "agents-subtabs";

    const entries = [
      { key: "connected", label: t("agentsSubtabConnected"), count: 0 },
      // Counts what the user can act on right now, so the badge stays a
      // to-do marker: agents detected locally but not connected yet.
      { key: "discover", label: t("agentsSubtabDiscover"), count: categorized.recommended.length },
    ];
    const control = helpers.buildTabs({
      id: "settings-agents",
      ariaLabel: t("agentsTitle"),
      value: current,
      options: entries.map((entry) => ({ ...entry, value: entry.key })),
      renderLabel(btn, entry) {
        if (entry.count > 0) {
          const badge = document.createElement("span");
          badge.className = "agents-subtab-count";
          badge.textContent = String(entry.count);
          btn.appendChild(badge);
        }
      },
      onChange(value) {
        runtime.agentsSubtab = value;
        ops.requestRender({ content: true });
      },
    });
    helpers.registerMountedDisposable(control);
    row.appendChild(control.element);

    // WSL rescan belongs to the connected subtab: it re-detects built-in
    // agents installed inside distros, and its results render as instance rows
    // inside the agent cards — not as custom-tool discovery hits.
    if (current === "connected") {
      const wslScanControl = buildWslScanControl();
      if (wslScanControl) row.appendChild(wslScanControl);
    } else {
      row.appendChild(buildRescanControl());
    }
    return { row, control };
  }

  // Discover's mirror of "Scan WSL": one button plus the last-scan clock, on
  // the right of the subtab row. It rescans every built-in and custom tool; the
  // custom-tool card below is only for registering a new folder.
  function buildRescanControl() {
    const control = document.createElement("div");
    control.className = "agent-rescan";
    const status = document.createElement("span");
    status.className = "agent-scan-status";
    status.textContent = getCustomToolScanStatusText();
    const scanButton = helpers.buildButton({
      labelKey: "customToolRescan",
      size: "compact",
      className: "agent-rescan-button",
    });
    scanButton.addEventListener("click", async () => {
      const scanStartedAt = Date.now();
      helpers.setButtonState(scanButton, { pending: true });
      status.classList.remove("failed");
      status.classList.add("pending");
      status.textContent = t("customToolScanStatusScanning");
      try {
        if (ops && typeof ops.fetchAgentInstallationHints === "function") {
          await ops.fetchAgentInstallationHints({ force: true });
        }
        const remainingStatusMs = CUSTOM_TOOL_SCAN_STATUS_MIN_MS - (Date.now() - scanStartedAt);
        if (remainingStatusMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, remainingStatusMs));
        }
        status.textContent = getCustomToolScanStatusText();
      } catch (err) {
        status.classList.add("failed");
        status.textContent = t("customToolScanStatusFailed");
      } finally {
        status.classList.remove("pending");
        helpers.setButtonState(scanButton, { pending: false });
      }
    });
    control.appendChild(status);
    control.appendChild(scanButton);
    return control;
  }

  function buildCustomToolsSection() {
    const row = document.createElement("div");
    row.className = "row-sub custom-tool-discovery-row";
    const text = document.createElement("div");
    text.className = "row-text";
    const label = document.createElement("span");
    label.className = "row-label";
    label.textContent = t("customToolDiscoveryTitle");
    const desc = document.createElement("span");
    desc.className = "row-desc";
    desc.textContent = t("rowCustomToolsDiscoveryPathsDesc");
    text.appendChild(label);
    text.appendChild(desc);
    row.appendChild(text);

    const control = document.createElement("div");
    control.className = "custom-tool-discovery-control custom-tool-discovery-actions";
    const addButton = helpers.buildButton({
      labelKey: "customToolManualAdd",
      size: "compact",
      className: "custom-tool-path-picker",
    });
    addButton.addEventListener("click", () => addPickedCustomDiscoveryPath(addButton));
    control.appendChild(addButton);
    row.appendChild(control);
    const rows = [row, ...buildCustomToolResultRows()];
    // No section title: the subtab pill already names this half of the tab.
    const section = helpers.buildSection("", rows);
    section.classList.add("agent-custom-tools-section");
    return section;
  }

  function buildWslScanControl() {
    const hints = runtime.agentInstallationHints;
    const wslDistros = hints && Array.isArray(hints.wslDistros) ? hints.wslDistros : [];
    const wslPending = !!(hints && hints.wslPending);
    const wslSupported = !!(hints && hints.wslSupported);
    if (!(wslSupported || wslDistros.length > 0 || wslPending)) return null;

    const control = document.createElement("div");
    control.className = "custom-tool-wsl-scan";
    const scanButton = helpers.buildButton({
      labelKey: "agentInstanceScanWsl",
      size: "compact",
      className: "agent-instance-scan-btn",
      title: t("agentInstanceScanWslDesc"),
    });
    scanButton.addEventListener("click", async () => {
      helpers.setButtonState(scanButton, {
        pending: true,
        labelKey: "agentInstanceScanning",
      });
      try {
        if (ops && typeof ops.fetchAgentInstallationHints === "function") {
          await ops.fetchAgentInstallationHints({ refreshWsl: true });
        }
        ops.requestRender({ content: true });
      } catch (err) {
        console.warn("WSL scan failed:", err && err.message);
      } finally {
        helpers.setButtonState(scanButton, {
          pending: false,
          labelKey: "agentInstanceScanWsl",
        });
      }
    });
    control.appendChild(scanButton);

    if (wslPending) {
      const status = document.createElement("span");
      status.className = "agent-scan-status";
      status.textContent = t("agentInstanceScanning") + "...";
      control.appendChild(status);
    }
    return control;
  }

  function getCustomToolScanStatusText() {
    if (runtime.agentInstallationHintsPending) return t("customToolScanStatusScanning");
    const checkedAt = runtime.agentInstallationHints && runtime.agentInstallationHints.checkedAt;
    if (!Number.isFinite(checkedAt)) return t("customToolScanStatusIdle");
    let time = new Date(checkedAt).toLocaleTimeString();
    try {
      time = new Intl.DateTimeFormat((state.snapshot && state.snapshot.lang) || "en", {
        hour: "2-digit",
        minute: "2-digit",
      }).format(new Date(checkedAt));
    } catch {}
    return t("customToolScanStatusComplete").replace("{time}", time);
  }

  async function addPickedCustomDiscoveryPath(button) {
    if (!window.settingsAPI || typeof window.settingsAPI.pickAgentDiscoveryPath !== "function") {
      ops.showToast(t("toastSaveFailed") + "path picker unavailable", { error: true });
      return;
    }
    if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") {
      ops.showToast(t("toastSaveFailed") + "settings API unavailable", { error: true });
      return;
    }
    const labelElement = button.querySelector(".settings-button-label");
    const originalLabel = labelElement ? labelElement.textContent : "";
    helpers.setButtonState(button, {
      pending: true,
      labelKey: "customToolScanStatusScanning",
    });
    try {
      const result = await window.settingsAPI.pickAgentDiscoveryPath("directory");
      if (!result || result.status === "cancel") return;
      if (result.status !== "ok" || typeof result.path !== "string" || !result.path) {
        ops.showToast(t("toastSaveFailed") + ((result && result.message) || "path picker failed"), { error: true });
        return;
      }
      const paths = readers.readAgentCustomDiscoveryPaths("custom").slice();
      if (!paths.includes(result.path)) paths.push(result.path);
      const response = await window.settingsAPI.command("setAgentCustomDiscoveryPaths", {
        agentId: "custom",
        value: paths,
      });
      if (!response || response.status !== "ok") {
        throw new Error((response && response.message) || "failed to save discovery path");
      }
      if (ops && typeof ops.fetchAgentInstallationHints === "function") {
        await ops.fetchAgentInstallationHints({ force: true });
      }
      ops.requestRender({ content: true });
    } catch (err) {
      ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
    } finally {
      helpers.setButtonState(button, {
        pending: false,
        label: originalLabel,
      });
    }
  }

  function buildCustomToolResultRows() {
    const configuredPaths = readers.readAgentCustomDiscoveryPaths("custom");
    const results = typeof readers.readCustomToolDetectionResults === "function"
      ? readers.readCustomToolDetectionResults()
      : [];
    if (configuredPaths.length === 0 && results.length === 0) return [];
    if (results.length === 0) {
      return configuredPaths.map((path) => buildCustomToolResultRow({
        path,
        detectedInstalled: null,
      }));
    }
    return results.map(buildCustomToolResultRow);
  }

  function getCustomToolResultStatusText(result) {
    if (result.detectedInstalled === true) return t("customToolNotRecognized");
    if (result.detectedInstalled === false) return t("customToolDetectionMissing");
    return t("customToolDetectionPending");
  }

  function buildCustomToolResultRow(result) {
    const row = document.createElement("div");
    // `.row` so the path and its action share one line, like every other row.
    row.className = "row row-sub custom-tool-result-row";
    row.classList.toggle("custom-tool-result-found", result.detectedInstalled === true);
    row.classList.toggle("custom-tool-result-missing", result.detectedInstalled === false);

    const text = document.createElement("div");
    text.className = "row-text";
    const label = document.createElement("span");
    label.className = "row-label";
    if (result.application) {
      label.textContent = result.application.name;
    } else {
      // Raw path, not a name — mono + truncated, with the full value on hover.
      label.classList.add("custom-tool-result-path");
      label.textContent = result.path || "";
      if (result.path) label.title = result.path;
    }
    text.appendChild(label);
    const desc = document.createElement("span");
    desc.className = "row-desc custom-tool-result-detail";
    // result.detail is an untranslated detector string that restates the
    // status, so unrecognized paths explain themselves here instead — one
    // sentence, one language, no trailing badge repeating it.
    desc.textContent = result.application
      ? `${result.application.executablePath} · ${result.application.id}`
      : getCustomToolResultStatusText(result);
    text.appendChild(desc);
    row.appendChild(text);

    if (result.application) {
      const status = result.application.added
        ? document.createElement("span")
        : helpers.buildButton({
          labelKey: "customToolAdd",
          tone: "accent",
          size: "compact",
          className: "custom-tool-add",
        });
      if (result.application.added) {
        status.className = "custom-tool-result-status";
        status.textContent = t("customToolAdded");
      } else {
        status.addEventListener("click", () => addCustomApplication(result, status));
      }
      row.appendChild(status);
    }
    if (result.path) {
      const removePathButton = helpers.buildButton({
        labelKey: "customToolRemovePath",
        tone: "danger",
        size: "compact",
        className: "custom-tool-remove-path",
      });
      removePathButton.addEventListener("click", () => removeCustomDiscoveryPath(result.path, removePathButton));
      row.appendChild(removePathButton);
    }
    return row;
  }

  async function removeCustomDiscoveryPath(pathToRemove, button) {
    if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") return;
    helpers.setButtonState(button, { pending: true });
    try {
      const paths = readers.readAgentCustomDiscoveryPaths("custom")
        .filter((entry) => entry !== pathToRemove);
      const response = await window.settingsAPI.command("setAgentCustomDiscoveryPaths", {
        agentId: "custom",
        value: paths,
      });
      if (!response || response.status !== "ok") {
        throw new Error((response && response.message) || "failed to remove discovery path");
      }
      if (ops && typeof ops.fetchAgentInstallationHints === "function") {
        await ops.fetchAgentInstallationHints({ force: true });
      }
      ops.requestRender({ content: true });
    } catch (err) {
      helpers.setButtonState(button, { pending: false });
      ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
    }
  }

  async function refreshCustomAgentUi() {
    if (window.settingsAPI && typeof window.settingsAPI.listAgents === "function") {
      const list = await window.settingsAPI.listAgents();
      if (ops && typeof ops.applyAgentMetadata === "function") ops.applyAgentMetadata(list);
      else runtime.agentMetadata = Array.isArray(list) ? list : [];
    }
    if (ops && typeof ops.fetchAgentInstallationHints === "function") {
      await ops.fetchAgentInstallationHints({ force: true });
    }
    ops.requestRender({ content: true });
  }

  async function addCustomApplication(result, button) {
    helpers.setButtonState(button, { pending: true });
    try {
      const response = await window.settingsAPI.command("addCustomApplication", { path: result.path });
      if (!response || response.status !== "ok") throw new Error((response && response.message) || "add failed");
      ops.showToast(t("customToolAdded"));
      // The AI is now a connected agent, so land the user where it appears
      // and where its toggles live.
      runtime.agentsSubtab = "connected";
      await refreshCustomAgentUi();
    } catch (err) {
      ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
      helpers.setButtonState(button, { pending: false });
    }
  }

  function getRestoredCleanupDismissalAgentIds() {
    const hints = runtime.agentInstallationHints;
    const entries = hints && Array.isArray(hints.agents) ? hints.agents : [];
    const dismissed = state.snapshot && state.snapshot.dismissedAgentCleanupHints;
    if (!dismissed || typeof dismissed !== "object") return [];
    return entries
      .filter((entry) =>
        entry
        && typeof entry.agentId === "string"
        && entry.detectedInstalled === true
        && dismissed[entry.agentId] === true
      )
      .map((entry) => entry.agentId);
  }

  function getMissingInstallDismissalAgentIds() {
    const hints = runtime.agentInstallationHints;
    const entries = hints && Array.isArray(hints.agents) ? hints.agents : [];
    const dismissed = state.snapshot && state.snapshot.dismissedAgentInstallHints;
    if (!dismissed || typeof dismissed !== "object") return [];
    return entries
      .filter((entry) =>
        entry
        && typeof entry.agentId === "string"
        && entry.detectedInstalled === false
        && dismissed[entry.agentId] === true
      )
      .map((entry) => entry.agentId);
  }

  function resetMissingInstallDismissals() {
    if (agentInstallHintResetPending) return;
    if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") return;
    const agentIds = getMissingInstallDismissalAgentIds();
    if (agentIds.length === 0) return;
    agentInstallHintResetPending = true;
    window.settingsAPI.command("clearAgentInstallHints", { agentIds }).catch((err) => {
      console.warn("settings: clearAgentInstallHints failed", err);
    }).finally(() => {
      agentInstallHintResetPending = false;
    });
  }

  function resetRestoredCleanupDismissals() {
    if (agentCleanupHintResetPending) return;
    if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") return;
    const agentIds = getRestoredCleanupDismissalAgentIds();
    if (agentIds.length === 0) return;
    agentCleanupHintResetPending = true;
    window.settingsAPI.command("clearAgentCleanupHints", { agentIds }).catch((err) => {
      console.warn("settings: clearAgentCleanupHints failed", err);
    }).finally(() => {
      agentCleanupHintResetPending = false;
    });
  }

  function buildAgentCleanupHintBanner(hints) {
    const agentIds = hints.map((entry) => entry.agentId);
    const banner = document.createElement("section");
    banner.className = "agent-hint-banner agent-cleanup-hint-banner";

    const text = document.createElement("div");
    text.className = "agent-hint-text agent-cleanup-hint-text";
    const title = document.createElement("div");
    title.className = "agent-hint-title agent-cleanup-hint-title";
    title.textContent = t("agentCleanupHintTitle");
    const desc = document.createElement("div");
    desc.className = "agent-hint-desc agent-cleanup-hint-desc";
    desc.textContent = t("agentCleanupHintDesc").replace("{agents}", formatAgentNames(agentIds));
    text.appendChild(title);
    text.appendChild(desc);
    banner.appendChild(text);

    const actions = document.createElement("div");
    actions.className = "agent-hint-actions agent-cleanup-hint-actions";
    const removeBtn = helpers.buildButton({
      labelKey: agentHintActionPending ? "agentIntegrationWorking" : "agentCleanupHintRemove",
      tone: "accent",
      size: "compact",
      className: "agent-cleanup-hint-remove",
      disabled: !!agentHintActionPending,
      pending: !!agentHintActionPending,
    });
    removeBtn.addEventListener("click", () => removeCleanupHints(agentIds));

    const dismissBtn = helpers.buildButton({
      labelKey: "agentCleanupHintDismiss",
      size: "compact",
      className: "agent-cleanup-hint-dismiss",
      disabled: !!agentHintActionPending,
    });
    dismissBtn.addEventListener("click", () => dismissCleanupHints(agentIds));

    actions.appendChild(removeBtn);
    actions.appendChild(dismissBtn);
    banner.appendChild(actions);
    return banner;
  }

  function refreshInstallationHints() {
    if (ops && typeof ops.fetchAgentInstallationHints === "function") {
      return ops.fetchAgentInstallationHints({ force: true });
    }
    return Promise.resolve();
  }

  async function installRecommendedHints(agentIds) {
    if (agentHintActionPending) return;
    if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") {
      ops.showToast(t("toastSaveFailed") + "settings API unavailable", { error: true });
      return;
    }
    agentHintActionPending = true;
    ops.requestRender({ content: true });
    let installed = 0;
    let skipped = 0;
    const skippedAgentIds = [];
    let failed = 0;
    let firstError = "";
    try {
      const skippedFeedbacks = [];
      for (const agentId of agentIds) {
        const result = await window.settingsAPI.command("installAgentIntegration", { agentId });
        if (result && result.status === "ok") {
          installed++;
          clearAgentInstallSkipped(agentId);
        } else if (result && result.status === "skipped") {
          skipped++;
          skippedAgentIds.push(agentId);
          const agent = getAgentMetadata(agentId) || { id: agentId, name: agentId };
          skippedFeedbacks.push(recordSkippedInstall(agent, result));
        } else {
          failed++;
          clearAgentInstallSkipped(agentId);
          if (!firstError) firstError = (result && result.message) || "unknown error";
        }
      }
      if (failed > 0) {
        ops.showToast(formatHintResult(t("toastAgentInstallHintPartial"), {
          success: installed,
          failed,
          message: firstError,
        }), { error: true });
      } else if (installed > 0) {
        if (skipped > 0) {
          const hasInlineSkipped = skippedFeedbacks.some((item) => item.showInline);
          ops.showToast(formatHintResult(
            t(hasInlineSkipped ? "toastAgentInstallHintPartialSkippedDetailed" : "toastAgentInstallHintPartialSkipped"),
            {
              success: installed,
              agents: formatAgentNames(skippedAgentIds),
            }
          ), { ttl: 5000 });
        } else {
          ops.showToast(t("toastAgentInstallHintInstalled"));
        }
      } else if (skipped > 0) {
        if (
          skippedFeedbacks.length === 1 &&
          (skippedFeedbacks[0].hasSpecificDetail || skippedFeedbacks[0].detectorConflict)
        ) {
          ops.showToast(skippedFeedbacks[0].toast, { ttl: 5000 });
        } else {
          const hasInlineSkipped = skippedFeedbacks.some((item) => item.showInline);
          ops.showToast(formatHintResult(
            t(hasInlineSkipped ? "toastAgentInstallHintSkippedDetailed" : "toastAgentInstallHintSkipped"),
            { agents: formatAgentNames(skippedAgentIds) }
          ), { ttl: 5000 });
        }
      }
    } catch (err) {
      ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
    } finally {
      agentHintActionPending = false;
      refreshInstallationHints().finally(() => ops.requestRender({ content: true })).catch(() => {});
    }
  }

  async function removeCleanupHints(agentIds) {
    if (agentHintActionPending) return;
    if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") {
      ops.showToast(t("toastSaveFailed") + "settings API unavailable", { error: true });
      return;
    }
    agentHintActionPending = true;
    ops.requestRender({ content: true });
    let removed = 0;
    let failed = 0;
    let firstError = "";
    try {
      for (const agentId of agentIds) {
        const result = await window.settingsAPI.command("uninstallAgentIntegration", {
          agentId,
          dismissInstallHint: false,
        });
        if (result && result.status === "ok") {
          removed++;
          clearAgentInstallSkipped(agentId);
        } else {
          failed++;
          if (!firstError) firstError = (result && result.message) || "unknown error";
        }
      }
      if (failed > 0) {
        ops.showToast(formatHintResult(t("toastAgentCleanupHintPartial"), {
          success: removed,
          failed,
          message: firstError,
        }), { error: true });
      } else if (removed > 0) {
        ops.showToast(t("toastAgentCleanupHintRemoved"));
      }
    } catch (err) {
      ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
    } finally {
      agentHintActionPending = false;
      refreshInstallationHints().finally(() => ops.requestRender({ content: true })).catch(() => {});
    }
  }

  function dismissCleanupHints(agentIds) {
    if (agentHintActionPending) return;
    if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") {
      ops.showToast(t("toastSaveFailed") + "settings API unavailable", { error: true });
      return;
    }
    agentHintActionPending = true;
    ops.requestRender({ content: true });
    window.settingsAPI.command("dismissAgentCleanupHints", { agentIds }).then((result) => {
      if (!result || result.status !== "ok") {
        const msg = (result && result.message) || "unknown error";
        ops.showToast(t("toastSaveFailed") + msg, { error: true });
      }
    }).catch((err) => {
      ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
    }).finally(() => {
      agentHintActionPending = false;
      ops.requestRender({ content: true });
    });
  }

  function fillTemplate(template, values) {
    return String(template).replace(/\{(\w+)\}/g, (placeholder, key) => (
      Object.prototype.hasOwnProperty.call(values, key) ? values[key] : placeholder
    ));
  }

  function formatHintResult(template, values) {
    return fillTemplate(template, {
      success: String(values.success),
      failed: String(values.failed),
      agents: values.agents || "",
      detail: values.detail || "",
      source: values.source || "",
      message: values.message || "unknown error",
    });
  }

  function showClaudeHooksDisableConfirmModal() {
    return helpers.showSettingsConfirmModal({
      title: t("claudeHooksDisableConfirmTitle"),
      detail: t("claudeHooksDisableConfirmDetail"),
      actions: [
        { id: "keep", label: t("claudeHooksDisableConfirmKeep"), tone: "neutral", defaultFocus: true },
        { id: "disable", label: t("claudeHooksDisableConfirmDisableOnly"), tone: "neutral" },
        { id: "disconnect", label: t("claudeHooksDisableConfirmDisconnect"), tone: "danger" },
      ],
    });
  }

  function confirmDisableClaudeHookManagement(nextRaw) {
    if (nextRaw) return window.settingsAPI.update("manageClaudeHooksAutomatically", true);
    return showClaudeHooksDisableConfirmModal().then((actionId) => {
      if (!actionId || actionId === "keep") return { status: "ok", noop: true };
      if (actionId === "disconnect") return window.settingsAPI.command("uninstallHooks");
      return window.settingsAPI.update("manageClaudeHooksAutomatically", false);
    });
  }

  function buildClaudeHookManagementRows() {
    const manageHooksEnabled = !!(state.snapshot && state.snapshot.manageClaudeHooksAutomatically);
    const manageRow = helpers.buildSwitchRow({
      key: "manageClaudeHooksAutomatically",
      labelKey: "rowManageClaudeHooks",
      descKey: "rowManageClaudeHooksDesc",
      onToggle: ({ nextRaw }) => confirmDisableClaudeHookManagement(nextRaw),
    });
    manageRow.classList.add("row-sub");
    helpers.attachDescriptionDisclosure(manageRow);
    const autoStartRow = helpers.buildSwitchRow({
      key: "autoStartWithClaude",
      labelKey: "rowStartWithClaude",
      descKey: "rowStartWithClaudeDesc",
      descExtraKey: manageHooksEnabled ? null : "rowStartWithClaudeDisabledDesc",
      disabled: !manageHooksEnabled,
    });
    autoStartRow.classList.add("row-sub");
    helpers.attachDescriptionDisclosure(autoStartRow);
    return [manageRow, autoStartRow, ...buildClaudeConfigDirRows()];
  }

  function refreshClaudeConfigDirs() {
    if (claudeConfigDirsLoading) return Promise.resolve();
    if (!window.settingsAPI || typeof window.settingsAPI.getClaudeConfigDirs !== "function") {
      return Promise.resolve();
    }
    claudeConfigDirsLoading = true;
    return Promise.resolve(window.settingsAPI.getClaudeConfigDirs())
      .then((result) => {
        // A failed read still settles to a list, or every render would refetch.
        claudeConfigDirs = result && result.status === "ok" && Array.isArray(result.dirs)
          ? result.dirs
          : (claudeConfigDirs || []);
      })
      .catch(() => { claudeConfigDirs = claudeConfigDirs || []; })
      .finally(() => {
        claudeConfigDirsLoading = false;
        ops.requestRender({ content: true });
      });
  }

  async function runClaudeConfigDirCommand(action, payload, button) {
    if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") {
      ops.showToast(t("toastSaveFailed") + "settings API unavailable", { error: true });
      return null;
    }
    if (button) helpers.setButtonState(button, { pending: true });
    try {
      const result = await window.settingsAPI.command(action, payload);
      if (!result || result.status !== "ok") {
        ops.showToast(t("toastSaveFailed") + ((result && result.message) || "unknown error"), { error: true });
        return result;
      }
      return result;
    } catch (err) {
      ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
      return null;
    } finally {
      if (button && button.isConnected) helpers.setButtonState(button, { pending: false });
      await refreshClaudeConfigDirs();
    }
  }

  async function addPickedClaudeConfigDir(button) {
    if (!window.settingsAPI || typeof window.settingsAPI.pickClaudeConfigDir !== "function") {
      ops.showToast(t("toastSaveFailed") + "folder picker unavailable", { error: true });
      return;
    }
    const picked = await window.settingsAPI.pickClaudeConfigDir();
    if (!picked || picked.status === "cancel") return;
    if (picked.status !== "ok" || typeof picked.path !== "string" || !picked.path) {
      ops.showToast(t("toastSaveFailed") + ((picked && picked.message) || "folder picker failed"), { error: true });
      return;
    }
    const result = await runClaudeConfigDirCommand("addClaudeConfigDir", { dir: picked.path }, button);
    if (result && result.status === "ok" && !result.noop) {
      ops.showToast(t(result.installed ? "toastClaudeConfigDirAdded" : "toastClaudeConfigDirListed"));
    }
  }

  function buildClaudeConfigDirRows() {
    if (claudeConfigDirs === null) refreshClaudeConfigDirs();
    const dirs = Array.isArray(claudeConfigDirs) ? claudeConfigDirs : [];

    const headerParts = helpers.buildSettingRow({
      labelKey: "rowClaudeConfigDirs",
      descriptionKey: "rowClaudeConfigDirsDesc",
      className: "row-sub claude-config-dirs-row",
    });
    const addButton = helpers.buildButton({
      labelKey: "claudeConfigDirAdd",
      size: "compact",
      className: "claude-config-dir-add",
    });
    addButton.addEventListener("click", () => addPickedClaudeConfigDir(addButton));
    headerParts.controlElement.appendChild(addButton);
    helpers.attachDescriptionDisclosure(headerParts.element);

    return [headerParts.element, ...dirs.map(buildClaudeConfigDirRow)];
  }

  function buildClaudeConfigDirRow(entry) {
    const descParts = [entry.primary ? t("claudeConfigDirPrimary") : null];
    if (entry.exists === false) descParts.push(t("claudeConfigDirMissing"));
    const rowParts = helpers.buildSettingRow({
      label: entry.dir,
      description: descParts.filter(Boolean).join(" · ") || null,
      className: "row-sub claude-config-dir-row",
      controlClassName: "claude-config-dir-control",
    });
    rowParts.labelElement.classList.add("claude-config-dir-path");
    rowParts.labelElement.title = entry.dir;

    const input = helpers.buildTextInput({
      type: "text",
      size: "compact",
      value: entry.label || "",
      placeholder: t("claudeConfigDirLabelPlaceholder"),
      spellcheck: false,
      ariaLabel: t("claudeConfigDirLabelAria").replace("{dir}", entry.dir),
      stopPropagation: true,
      onEnter: () => input.blur(),
    });
    input.maxLength = 24;
    input.addEventListener("change", () => {
      runClaudeConfigDirCommand("setClaudeConfigDirLabel", { dir: entry.dir, label: input.value });
    });
    rowParts.controlElement.appendChild(input);

    if (!entry.primary) {
      const removeButton = helpers.buildButton({
        labelKey: "claudeConfigDirRemove",
        tone: "danger",
        size: "compact",
        className: "claude-config-dir-remove",
      });
      removeButton.addEventListener("click", () => {
        runClaudeConfigDirCommand("removeClaudeConfigDir", { dir: entry.dir }, removeButton);
      });
      rowParts.controlElement.appendChild(removeButton);
    }
    return rowParts.element;
  }

  function buildAgentGroup(agent) {
    const masterRow = buildAgentMasterRow(agent);
    // Connected cards expand into grouped settings plus the disconnect block.
    // Unintegrated cards expand into a short install note and the intake-only
    // switch; they never reuse the connected card's approval/alert rows.
    const detailRows = agent.eventSource === "log-poll"
      ? [helpers.buildSettingRow({
        labelKey: "rowClaudeDesktopLogPoll",
        descriptionKey: "rowClaudeDesktopLogPollDesc",
        className: "row-sub agent-log-poll-detail",
      }).element]
      : isAgentConnected(agent)
      ? buildAgentDetailRows(agent)
      : buildAgentDiscoverRows(agent);
    masterRow.classList.add("agent-summary-row");
    return helpers.buildCollapsibleGroup({
      id: `agents:${agent.id}`,
      headerContent: masterRow,
      headerAction: isAgentConnected(agent) ? root.ClawdSettingsCompanions?.assignmentControl(agent, { helpers, ops }) : null,
      children: detailRows,
      defaultCollapsed: true,
      className: "agent-subgroup",
    });
  }

  function isAgentConnected(agent) {
    return !!agent.custom || readers.readAgentIntegrationInstalled(agent.id);
  }

  // Body of an unintegrated card in Discover: one sentence, the intake-only
  // switch, and any WSL instances. No greyed-out approval/alert sub-switches.
  function buildAgentDiscoverRows(agent) {
    const note = document.createElement("div");
    note.className = "row row-sub agent-discover-note";
    const noteText = document.createElement("div");
    noteText.className = "row-text";
    const noteLabel = document.createElement("span");
    noteLabel.className = "row-label";
    noteLabel.textContent = t("agentDiscoverBodyNote");
    noteText.appendChild(noteLabel);
    note.appendChild(noteText);

    const intakeRow = buildAgentSwitchRow({
      agent,
      flag: "enabled",
      extraClass: "row-sub",
      buildText: (text) => {
        const label = document.createElement("span");
        label.className = "row-label";
        label.textContent = t("rowAgentEnableWithoutInstall");
        text.appendChild(label);
        const desc = document.createElement("span");
        desc.className = "row-desc";
        desc.textContent = t("rowAgentEnableWithoutInstallDesc");
        text.appendChild(desc);
      },
    });
    return [note, intakeRow, ...buildAgentInstanceRows(agent)];
  }

  // Failure reasons a Repair run can actually resolve; anything else needs
  // manual inspection, so promising a Fix would be misleading.
  const DSH_REPAIRABLE_FAILURE_REASONS = new Set([
    "plugin-disabled-in-dsh",
    "repair-pending",
    "inspection-required",
  ]);

  function dshNoticeProfileLabel(profile) {
    return t(profile === "desktop" ? "dshNoticeProfileDesktop" : "dshNoticeProfileWeb");
  }

  function dshNoticeBody(notice) {
    switch (notice.kind) {
      case "restart-required":
        return t("dshNoticeRestartRequired");
      case "first-install":
        return t("dshNoticeFirstInstall");
      case "manual-command":
        return t("dshNoticeManualCommand");
      case "failed-target": {
        if (notice.reason === "generation-conflict") return t("dshNoticeGenerationConflict");
        const message = notice.message == null ? "" : String(notice.message);
        const key = notice.operation === "uninstall" ? "dshNoticeUninstallFailed" : "dshNoticeInstallFailed";
        let body = fillTemplate(t(key), { message });
        if (DSH_REPAIRABLE_FAILURE_REASONS.has(notice.reason)) {
          body = `${body} ${t("dshNoticeOpenDoctor").replace("{fix}", t("doctorFix"))}`;
        }
        return body;
      }
      default:
        return "";
    }
  }

  function buildDshNoticeActions(container, notice) {
    const actions = document.createElement("div");
    actions.className = "agent-dsh-notice-actions";
    if (notice.kind === "manual-command") {
      const copy = helpers.buildButton({
        labelKey: "dshNoticeCopy",
        size: "compact",
        className: "agent-dsh-notice-copy",
      });
      copy.addEventListener("click", (ev) => {
        ev.stopPropagation();
        copyDshNoticeCommands(notice, copy);
      });
      actions.appendChild(copy);
    }
    const ack = helpers.buildButton({
      labelKey: "dshNoticeAcknowledge",
      size: "compact",
      className: "agent-dsh-notice-ack",
    });
    ack.addEventListener("click", (ev) => {
      ev.stopPropagation();
      acknowledgeDshNoticeRow(container, notice, ack);
    });
    actions.appendChild(ack);
    return actions;
  }

  function buildDshNoticeRow(container, notice) {
    const row = document.createElement("div");
    row.className = "agent-dsh-notice";
    row.setAttribute("data-kind", notice.kind);
    row.setAttribute("data-profile", notice.profile);
    const line = document.createElement("div");
    line.className = "agent-dsh-notice-line";
    line.textContent = fillTemplate(t("dshNoticeLine"), {
      profile: dshNoticeProfileLabel(notice.profile),
      text: dshNoticeBody(notice),
    });
    row.appendChild(line);
    if (notice.kind === "manual-command") {
      const commands = document.createElement("pre");
      commands.className = "agent-dsh-notice-commands";
      commands.textContent = (notice.commands || []).join("\n");
      row.appendChild(commands);
    }
    row.appendChild(buildDshNoticeActions(container, notice));
    container.appendChild(row);
  }

  // Copy-only by design: the command mutates the user's DSH install, so Clawd
  // hands it over instead of running it.
  async function copyDshNoticeCommands(notice, button) {
    helpers.setButtonState(button, { pending: true });
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
        throw new Error("clipboard unavailable");
      }
      await navigator.clipboard.writeText((notice.commands || []).join("\n"));
      ops.showToast(t("dshNoticeCopied"));
    } catch (err) {
      ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
    } finally {
      helpers.setButtonState(button, { pending: false });
    }
  }

  async function acknowledgeDshNoticeRow(container, notice, button) {
    helpers.setButtonState(button, { pending: true });
    try {
      const result = await window.settingsAPI.acknowledgeDshNotice(notice.profile, notice.id);
      if (!result || result.status !== "ok") throw new Error((result && result.message) || "acknowledge failed");
      await refreshDshNotices(container);
    } catch (err) {
      ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
      helpers.setButtonState(button, { pending: false });
    }
  }

  async function refreshDshNotices(container) {
    // The initial fetch starts while the row is still detached, so only the
    // response is gated on the container still being on the page.
    if (!container) return;
    const seq = String(++dshNoticesRequestSeq);
    container.dataset.dshNoticeSeq = seq;
    try {
      const result = await window.settingsAPI.getDshNotices();
      if (container.isConnected === false) return;
      if (container.dataset.dshNoticeSeq !== seq) return;
      const notices = result && Array.isArray(result.notices) ? result.notices : [];
      container.textContent = "";
      for (const notice of notices) buildDshNoticeRow(container, notice);
    } catch {
      // Keep whatever is already shown; a transient IPC failure is not a row.
    }
  }

  function refreshMountedDshNotices() {
    for (const container of [...dshNoticeContainers]) {
      if (container.isConnected === false) {
        dshNoticeContainers.delete(container);
        continue;
      }
      refreshDshNotices(container);
    }
  }

  function buildDshNotices(agent, text) {
    if (agent.custom || agent.id !== "deepseek-harness") return;
    const container = document.createElement("div");
    container.className = "agent-dsh-notices";
    text.appendChild(container);
    dshNoticeContainers.add(container);
    refreshDshNotices(container);
  }

  function buildAgentInstallSkippedNotices(agent, text) {
    if (!agent || agent.custom || !agent.id) return;
    const container = document.createElement("div");
    container.className = "agent-install-skipped-notices";
    text.appendChild(container);
    // Replacing by agent id keeps only the latest row container across renders.
    installSkippedNoticeContainers.set(agent.id, container);
    renderSkippedInstallNotice(container, agent.id);
  }

  // Card header: name + one status sentence + exactly one control. Connected
  // cards keep their master switch; unintegrated cards get only Install. The
  // control choice follows categorizeAgentsForSections: connected vs not.
  function buildAgentMasterRow(agent) {
    const withSwitch = isAgentConnected(agent) || agent.eventSource === "log-poll";
    return buildAgentSwitchRow({
      agent,
      flag: "enabled",
      extraClass: null,
      disabled: false,
      withSwitch,
      buildText: (text) => {
        const label = document.createElement("span");
        label.className = "row-label";
        label.textContent = agent.name || agent.id;
        text.appendChild(label);
        text.appendChild(buildAgentStatusLine(agent).element);
        // TraeCode requires a manual enable step inside Trae that Clawd cannot
        // do for the user — surface it right on the card once the integration
        // is installed so nobody installs it and sees "nothing happens".
        if (!agent.custom && agent.id === "traecode" && readers.readAgentIntegrationInstalled(agent.id)) {
          const hint = document.createElement("div");
          hint.className = "row-desc agent-traecode-hint";
          hint.textContent = t("traecodeEnableHint");
          text.appendChild(hint);
        }
        if (agent.capabilities?.approvalReminder && readers.readAgentIntegrationInstalled(agent.id)) {
          const hint = document.createElement("div");
          hint.className = "row-desc agent-kiro-desktop-hint";
          hint.textContent = t("kiroDesktopEnableHint");
          text.appendChild(hint);
        }
        // MiniMax Code has the same manual-enable gap: the plugin directory
        // is on disk but the app decides whether hooks fire.
        if (!agent.custom && agent.id === "minimax" && readers.readAgentIntegrationInstalled(agent.id)) {
          const hint = document.createElement("div");
          hint.className = "row-desc agent-minimax-hint";
          hint.textContent = t("minimaxEnableHint");
          text.appendChild(hint);
        }
        buildDshNotices(agent, text);
        buildAgentInstallSkippedNotices(agent, text);
      },
      buildExtraControls: (ctrl) => {
        // Connected cards have no button here; Uninstall/Remove lives in the
        // card's footer block. Only the not-yet-installed card carries Install.
        if (withSwitch) return;
        ctrl.appendChild(buildAgentIntegrationActionButton(agent));
      },
    });
  }

  // Whole-sentence status keys keep CJK from inserting spaces around a
  // placeholder; anything besides the four known sources falls back to Hook.
  function getAgentStatusReceivesKey(agent) {
    const sourceKey = typeof getAgentEventSourceBadgeKey === "function"
      ? getAgentEventSourceBadgeKey(agent)
      : (agent.eventSource === "log-poll" ? "eventSourceLogPoll"
        : agent.eventSource === "plugin-event" ? "eventSourcePlugin"
        : agent.eventSource === "extension" ? "eventSourceExtension"
        : "eventSourceHook");
    if (sourceKey === "eventSourcePlugin") return "agentStatusReceivesPlugin";
    if (sourceKey === "eventSourceExtension") return "agentStatusReceivesExtension";
    if (sourceKey === "eventSourceLogPoll") return "agentStatusReceivesLogPoll";
    return "agentStatusReceivesHook";
  }

  // One status sentence under the card name. It is a capability summary:
  // the approval half only reads capabilities, never the permission sub-switch.
  // Returns { element, sync } so in-place agent broadcasts can recompute it.
  function buildAgentStatusLine(agent) {
    const element = document.createElement("div");
    element.className = "agent-status";
    const dot = document.createElement("span");
    dot.className = "agent-status-dot";
    const text = document.createElement("span");
    text.className = "agent-status-text";
    element.appendChild(dot);
    element.appendChild(text);

    let requestSeq = 0;

    function clearHealth() {
      element.classList.remove("warn", "off");
      const fix = element.querySelector(".agent-status-fix");
      if (fix) fix.remove();
    }

    function renderBase() {
      clearHealth();
      if (agent.custom) {
        const hint = getInstallationHint(agent.id, true);
        if (hint && hint.detectedInstalled === false) {
          element.classList.add("warn");
          text.textContent = t("agentStatusCustomMissing")
            .replace("{reason}", t(getCustomAgentUnavailableLabelKey(hint)));
        } else {
          text.textContent = t("agentStatusCustom");
        }
        return;
      }
      const ready = agent.eventSource === "log-poll" || readers.readAgentIntegrationInstalled(agent.id);
      const enabled = readers.readAgentFlagValue(agent.id, "enabled");
      if (ready && !enabled) {
        element.classList.add("off");
        text.textContent = t("agentStatusPaused");
        return;
      }
      if (!ready) element.classList.add("off");
      const capability = (agent.capabilities && agent.capabilities.permissionApproval)
        ? t("agentStatusApprovalByPet")
        : t("agentStatusStateOnly");
      text.textContent = `${t(getAgentStatusReceivesKey(agent))} · ${capability}`;
    }

    function addFixLink() {
      if (element.querySelector(".agent-status-fix")) return;
      const fix = helpers.buildButton({
        label: t("agentStatusFixLink"),
        tone: "quiet",
        size: "compact",
        className: "agent-status-fix",
      });
      fix.addEventListener("click", (ev) => {
        ev.stopPropagation();
        openDoctorModal();
      });
      element.appendChild(fix);
    }

    function applyHealth(health, seq) {
      if (seq !== requestSeq) return;
      if (element.isConnected === false) return;
      if (!readers.readAgentIntegrationInstalled(agent.id)) return;
      if (!readers.readAgentFlagValue(agent.id, "enabled")) return;
      if (!health || health.healthy || !health.signature) return;
      element.classList.remove("off");
      element.classList.add("warn");
      text.textContent = t(health.reasonKey);
      addFixLink();
    }

    function sync() {
      // Every sync invalidates in-flight probes: a paused card must not be
      // repainted by a late "unhealthy" reply, and B beats A when replies race.
      const seq = ++requestSeq;
      renderBase();
      if (agent.custom) return;
      if (!readers.readAgentIntegrationInstalled(agent.id)) return;
      if (!readers.readAgentFlagValue(agent.id, "enabled")) return;
      if (agent.id === "codex") {
        if (!window.doctor || typeof window.doctor.codexHookHealth !== "function") return;
        window.doctor.codexHookHealth()
          .then((health) => applyHealth(health, seq))
          .catch(() => {});
      } else if (agent.id === "claude-code") {
        if (!window.doctor || typeof window.doctor.claudeHookHealth !== "function") return;
        window.doctor.claudeHookHealth()
          .then((health) => applyHealth(health, seq))
          .catch(() => {});
      }
    }

    state.mountedControls.agentStatusLines.set(agent.id, { element, sync, agentId: agent.id });
    sync();
    return { element, sync };
  }

  function openDoctorModal() {
    const modal = typeof globalThis !== "undefined" ? globalThis.ClawdSettingsDoctorModal : null;
    if (!modal || typeof modal.open !== "function" || !coreRef) return;
    modal.open(coreRef);
  }

  // Card body of a connected agent, in display order: Approvals → Alerts →
  // Connection → WSL → Quota → Advanced → Info, then the quiet disconnect/remove block.
  // Groups with no rows are dropped, so no agent renders an empty label.
  function buildAgentDetailRows(agent) {
    const caps = agent.capabilities || {};
    const approvals = [];
    const alerts = [];
    const connection = [];
    const quota = [];
    const advanced = [];
    const info = [];

    if (agent.custom) {
      info.push(...buildCustomAgentInfoRows(agent));
    }

    if (agent.id === "codex") {
      const routing = buildCodexApprovalRoutingRow();
      approvals.push(routing.row);
      advanced.push(buildCodexInterceptApprovalsRow(agent, routing.syncMode));
      approvals.push(buildAgentSwitchRow({
        agent,
        flag: "nativeNotificationSoundEnabled",
        extraClass: "row-sub",
        disabled: computeAgentSubSwitchDisabled(agent.id, "nativeNotificationSoundEnabled"),
        buildText: (text) => {
          const label = document.createElement("span");
          label.className = "row-label";
          label.textContent = t("rowCodexNativeNotificationSound");
          text.appendChild(label);
          const desc = document.createElement("span");
          desc.className = "row-desc";
          desc.textContent = t("rowCodexNativeNotificationSoundDesc");
          text.appendChild(desc);
        },
        buildExtraControls: (ctrl) => {
          const note = document.createElement("span");
          note.className = "row-note";
          note.textContent = t("rowCodexNativeNotificationSoundNote");
          ctrl.appendChild(note);
        },
      }));
    }

    if (caps.approvalReminder) {
      approvals.push(buildAgentSwitchRow({
        agent,
        flag: "permissionsEnabled",
        extraClass: "row-sub",
        disabled: computeAgentSubSwitchDisabled(agent.id, "permissionsEnabled"),
        buildText: (text) => {
          const label = document.createElement("span");
          label.className = "row-label";
          label.textContent = t("rowKiroReminder");
          text.appendChild(label);
          const desc = document.createElement("span");
          desc.className = "row-desc";
          desc.textContent = t("rowKiroReminderDesc");
          text.appendChild(desc);
        },
      }));
    }
    if (caps.permissionApproval || caps.interactiveBubble) {
      approvals.push(buildAgentSwitchRow({
        agent,
        flag: "permissionsEnabled",
        extraClass: "row-sub",
        disabled: computeAgentSubSwitchDisabled(agent.id, "permissionsEnabled"),
        buildText: (text) => {
          const label = document.createElement("span");
          label.className = "row-label";
          label.textContent = t("rowAgentPermissions");
          text.appendChild(label);
          const desc = document.createElement("span");
          desc.className = "row-desc";
          desc.textContent = t("rowAgentPermissionsDesc");
          text.appendChild(desc);
        },
      }));
      // #451: only Claude Code marks subagent-origin permission requests
      // (agent_id in the common hook fields), so only it gets the sub-gate.
      if (agent.id === "claude-code") {
        approvals.push(buildAgentSwitchRow({
          agent,
          flag: "subagentPermissionsEnabled",
          extraClass: "row-sub",
          disabled: computeAgentSubSwitchDisabled(agent.id, "subagentPermissionsEnabled"),
          buildText: (text) => {
            const label = document.createElement("span");
            label.className = "row-label";
            label.textContent = t("rowAgentSubagentPermissions");
            text.appendChild(label);
            const desc = document.createElement("span");
            desc.className = "row-desc";
            desc.textContent = t("rowAgentSubagentPermissionsDesc");
            text.appendChild(desc);
          },
        }));
      }
    }

    if (caps.httpHook && caps.customPermissionUrl) {
      approvals.push(buildAgentTextInputRow({
        agentId: agent.id,
        command: "setAgentCustomPermissionUrl",
        labelKey: "rowCodeBuddyCompatiblePermissionUrl",
        descKey: "rowCodeBuddyCompatiblePermissionUrlDesc",
        placeholderKey: "rowCodeBuddyCompatiblePermissionUrlPlaceholder",
        value: () => readers.readAgentCustomPermissionUrl(agent.id),
      }));
    }

    if (caps.notificationHook) {
      alerts.push(buildAgentSwitchRow({
        agent,
        flag: "notificationHookEnabled",
        extraClass: "row-sub",
        disabled: computeAgentSubSwitchDisabled(agent.id, "notificationHookEnabled"),
        buildText: (text) => {
          const label = document.createElement("span");
          label.className = "row-label";
          label.textContent = t("rowAgentIdleAlerts");
          text.appendChild(label);
          const desc = document.createElement("span");
          desc.className = "row-desc";
          desc.textContent = t("rowAgentIdleAlertsDesc");
          text.appendChild(desc);
        },
      }));
    }

    if (agent.id === "claude-code") {
      connection.push(...buildClaudeHookManagementRows());
      // Quota collection belongs to the provider, not to the ring that draws
      // it. This switch used to sit in General's quota-ring group while Kimi's
      // equivalent sat here, so turning collection off meant a different tab
      // depending on the provider, and no page could answer "who am I reading
      // from". Every provider's collection opt-in now lives on its own card.
      const claudeQuotaRow = helpers.buildSwitchRow({
        key: "claudeQuotaCollectionEnabled",
        labelKey: "rowClaudeQuotaCollection",
        descKey: "rowClaudeQuotaCollectionDesc",
      });
      claudeQuotaRow.classList.add("row-sub");
      helpers.attachDescriptionDisclosure(claudeQuotaRow);
      quota.push(claudeQuotaRow);
    }
    if (agent.id === "codex") {
      const codexAutoStartRow = helpers.buildSwitchRow({
        key: "autoStartWithCodex",
        labelKey: "rowStartWithCodex",
        descKey: "rowStartWithCodexDesc",
      });
      codexAutoStartRow.classList.add("row-sub");
      helpers.attachDescriptionDisclosure(codexAutoStartRow);
      connection.push(codexAutoStartRow);
      // Startup nudge gate: warn (once per breakage) when the official hook —
      // now the ONLY Codex approval path — is disabled / needs review / inactive.
      const codexHookNotifyRow = helpers.buildSwitchRow({
        key: "codexHookHealthNotifyEnabled",
        labelKey: "rowCodexHookHealthNotify",
        descKey: "rowCodexHookHealthNotifyDesc",
      });
      codexHookNotifyRow.classList.add("row-sub");
      helpers.attachDescriptionDisclosure(codexHookNotifyRow);
      connection.push(codexHookNotifyRow);
    }
    if (agent.id === "kimi-cli") {
      quota.push(...buildKimiQuotaRows());
    }
    if (agent.id === "deepseek-harness") {
      quota.push(...buildDeepseekBalanceRows());
    }

    const groups = [
      buildAgentDetailGroup("agentGroupApproval", approvals),
      buildAgentDetailGroup("agentGroupAlerts", alerts),
      buildAgentDetailGroup("agentGroupConnection", connection),
      buildAgentDetailGroup("agentGroupWsl", buildAgentInstanceRows(agent)),
      buildAgentDetailGroup("agentGroupQuota", quota),
      buildAgentDetailGroup("agentGroupAdvanced", advanced),
      buildAgentDetailGroup("agentGroupInfo", info),
    ].filter(Boolean);
    const body = [];
    if (groups.length > 0) {
      // The groups share one label column (CSS subgrid), so a long localized
      // label widens it for the whole card instead of running into the rows.
      const list = document.createElement("div");
      list.className = "agent-detail-groups";
      for (const group of groups) list.appendChild(group);
      body.push(list);
    }
    body.push(buildAgentDisconnectBlock(agent));
    return body;
  }

  // One labelled column of card-body rows. The label sits in the narrow left
  // gutter; rows keep only name + control so the card stays scannable.
  function buildAgentDetailGroup(labelKey, rows) {
    if (!rows || rows.length === 0) return null;
    const group = document.createElement("div");
    group.className = "agent-detail-group";
    const label = document.createElement("div");
    label.className = "agent-detail-group-label";
    label.textContent = t(labelKey);
    const body = document.createElement("div");
    body.className = "agent-detail-group-rows";
    for (const row of rows) body.appendChild(row);
    group.appendChild(label);
    group.appendChild(body);
    return group;
  }

  // Card-body "Info" group for a registered custom HTTP tool: its seven rows.
  function buildCustomAgentInfoRows(agent) {
    const rows = [];
    const payloadExample = JSON.stringify({
      agent_id: agent.id,
      session_id: "your-session-id",
      state: "working",
      event: "PreToolUse",
    });
    const lastStateEvent = agent.lastStateEvent && Number.isFinite(agent.lastStateEvent.timestamp)
      ? agent.lastStateEvent
      : null;
    const activityText = formatCustomAgentActivity(lastStateEvent);
    for (const [labelKey, value] of [
      ["customAgentRegisteredDesc", t("customAgentRegisteredExternal")],
      ["customToolAgentId", agent.id],
      ["customAgentStateEndpoint", agent.stateEndpoint || "http://127.0.0.1:<runtime-port>/state"],
      ["customAgentPayloadExample", payloadExample],
      ["customAgentActivity", activityText],
      ["customToolExecutable", agent.executablePath],
      ["customToolSourcePath", agent.sourcePath],
    ]) {
      const row = document.createElement("div");
      row.className = "row row-sub custom-agent-detail";
      const text = document.createElement("div");
      text.className = "row-text";
      const label = document.createElement("span");
      label.className = "row-label";
      label.textContent = t(labelKey);
      const desc = document.createElement("span");
      desc.className = "row-desc";
      if (labelKey === "customAgentPayloadExample") desc.classList.add("custom-agent-payload");
      if (labelKey === "customAgentActivity") {
        desc.classList.add("custom-agent-activity");
        desc.dataset.agentId = agent.id;
      }
      desc.textContent = value || "";
      text.appendChild(label);
      text.appendChild(desc);
      row.appendChild(text);
      if (["customToolAgentId", "customAgentStateEndpoint", "customAgentPayloadExample"].includes(labelKey)) {
        const copyButton = helpers.buildButton({
          labelKey: "customAgentCopy",
          size: "compact",
          className: "custom-agent-copy",
        });
        copyButton.addEventListener("click", async () => {
          try {
            if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
              throw new Error("clipboard unavailable");
            }
            await navigator.clipboard.writeText(value || "");
            ops.showToast(t("customAgentCopied"));
          } catch (err) {
            ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
          }
        });
        row.appendChild(copyButton);
      }
      rows.push(row);
    }
    return rows;
  }

  // Footer of every connected card: a quiet "Disconnect …" link that reveals
  // the consequence and the original Uninstall (or Remove) button only on click.
  function buildAgentDisconnectBlock(agent) {
    const wrapper = document.createElement("div");
    wrapper.className = "agent-disconnect";
    const row = document.createElement("div");
    row.className = "agent-disconnect-row";
    const link = document.createElement("button");
    link.type = "button";
    link.className = "agent-disconnect-link";
    link.textContent = agent.custom
      ? t("agentRemoveCustomLink").replace("{agent}", agent.name || agent.id)
      : t("agentDisconnectLink").replace("{agent}", agent.name || agent.id);
    link.setAttribute("aria-expanded", "false");

    const detail = document.createElement("div");
    detail.className = "agent-disconnect-detail";
    detail.hidden = true;
    const explain = document.createElement("span");
    explain.textContent = agent.custom
      ? t("agentRemoveCustomDetail")
      : t("agentDisconnectDetail").replace("{agent}", agent.name || agent.id);
    detail.appendChild(explain);
    detail.appendChild(agent.custom
      ? buildCustomRemoveButton(agent)
      : buildAgentIntegrationActionButton(agent, { tone: "danger" }));

    link.addEventListener("click", (ev) => {
      ev.stopPropagation();
      detail.hidden = !detail.hidden;
      link.setAttribute("aria-expanded", detail.hidden ? "false" : "true");
    });
    row.appendChild(link);
    wrapper.appendChild(row);
    wrapper.appendChild(detail);
    return wrapper;
  }

  // Remove button revealed inside a custom card's disconnect block.
  function buildCustomRemoveButton(agent) {
    const button = helpers.buildButton({
      labelKey: "customToolRemove",
      tone: "danger",
      size: "compact",
      className: "custom-agent-remove",
    });
    button.addEventListener("click", async () => {
      helpers.setButtonState(button, { pending: true });
      try {
        const result = await window.settingsAPI.command("removeCustomApplication", { id: agent.id });
        if (!result || result.status !== "ok") throw new Error((result && result.message) || "remove failed");
        await refreshCustomAgentUi();
      } catch (err) {
        ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
        helpers.setButtonState(button, { pending: false });
      }
    });
    return button;
  }

  function applyDeepseekBalanceStatus(status) {
    if (!status || status.status !== "ok") return;
    for (const applyStatus of deepseekBalanceCards) applyStatus(status);
  }

  function deepseekBalanceStatusText(status) {
    const keys = {
      unconfigured: "Unconfigured",
      "configured-disabled": "ConfiguredDisabled",
      "agent-disabled": "AgentDisabled",
      "credential-rejected": "Rejected",
      "secure-storage-unavailable": "StorageUnavailable",
      "credential-unreadable": "StorageUnavailable",
      "rate-limited": "RateLimited",
      "payment-required": "PaymentRequired",
      timeout: "Timeout",
      "network-error": "NetworkError",
      "server-error": "ServerError",
      "malformed-response": "MalformedResponse",
      "response-too-large": "MalformedResponse",
      "http-error": "HttpError",
      refreshing: "Refreshing",
      fresh: "Fresh",
      ready: "Ready",
      paused: "Paused",
    };
    const key = keys[status?.state];
    return key ? t(`deepseekBalanceStatus${key}`)
      : t("deepseekBalanceStatusError").replace("{reason}", status?.reason || "runtime-unavailable");
  }

  function buildDeepseekBalanceRows() {
    const parts = helpers.buildSettingRow({
      labelKey: "deepseekBalanceTitle",
      descriptionKey: "deepseekBalanceDesc",
      className: "row-sub deepseek-balance-row",
      controlClassName: "kimi-quota-row-control",
    });
    helpers.attachDescriptionDisclosure(parts.element);
    const action = helpers.buildButton({
      labelKey: "deepseekBalanceManage",
      size: "compact",
      className: "deepseek-balance-row-action",
    });
    parts.controlElement.appendChild(action);
    const panel = document.createElement("div");
    panel.className = "kimi-quota-panel";
    panel.hidden = true;
    // Both key workflows use the same row/card styles. The independent owner
    // keeps DeepSeek's periodic collection separate from Kimi's manual policy.
    const card = document.createElement("div");
    card.className = "row row-sub kimi-quota-card deepseek-balance-card";
    panel.appendChild(card);
    const statusLine = document.createElement("span");
    statusLine.className = "row-desc deepseek-balance-status";
    card.appendChild(statusLine);
    const note = document.createElement("span");
    note.className = "row-desc";
    note.textContent = t("deepseekBalanceSecurity");
    card.appendChild(note);
    const connectRow = document.createElement("div");
    connectRow.className = "kimi-quota-connect-row";
    const input = helpers.buildTextInput({
      type: "password",
      autocomplete: "new-password",
      className: "kimi-quota-key-input",
      placeholder: t("deepseekBalanceKeyPlaceholder"),
      ariaLabel: t("deepseekBalanceKeyPlaceholder"),
      spellcheck: false,
      stopPropagation: true,
      onEnter: () => submitKey(),
    });
    const connect = helpers.buildButton({
      labelKey: "deepseekBalanceConnect",
      tone: "accent",
      className: "deepseek-balance-connect",
    });
    connectRow.append(input, connect);
    card.appendChild(connectRow);
    const controls = document.createElement("div");
    controls.className = "kimi-quota-primary-row";
    const reconnect = helpers.buildButton({
      labelKey: "deepseekBalanceReconnect",
      className: "deepseek-balance-reconnect",
    });
    const disconnect = helpers.buildButton({
      labelKey: "deepseekBalanceDisconnect",
      className: "deepseek-balance-disconnect",
    });
    const forget = helpers.buildButton({
      labelKey: "deepseekBalanceForget",
      tone: "danger",
      className: "deepseek-balance-forget",
    });
    controls.append(reconnect, disconnect, forget);
    card.appendChild(controls);
    const foot = document.createElement("span");
    foot.className = "row-desc";
    foot.textContent = t("deepseekBalanceDisconnectDesc");
    card.appendChild(foot);
    const link = helpers.buildButton({
      labelKey: "deepseekBalanceConsole",
      tone: "quiet",
      size: "compact",
      className: "deepseek-balance-console",
    });
    card.appendChild(link);
    let currentStatus = null;
    let busy = false;
    let feedback = null;
    let disposed = false;
    let statusRevision = 0;
    deepseekBalanceCards.add(applyStatus);
    helpers.registerMountedDisposable({
      dispose() {
        disposed = true;
        statusRevision++;
        deepseekBalanceCards.delete(applyStatus);
        input.value = "";
      },
    });

    function applyStatus(status) {
      if (disposed) return;
      statusRevision++;
      currentStatus = status;
      feedback = null;
      sync();
    }

    function sync() {
      const configured = currentStatus?.configured === true;
      const enabled = currentStatus?.collectionEnabled === true;
      statusLine.textContent = feedback || (currentStatus
        ? deepseekBalanceStatusText(currentStatus) : t("deepseekBalanceStatusLoading"));
      helpers.setButtonState(connect, {
        disabled: busy || !currentStatus,
        labelKey: configured ? "deepseekBalanceReplace" : "deepseekBalanceConnect",
        pending: busy,
      });
      helpers.setTextInputState(input, { pending: busy });
      helpers.setButtonState(reconnect, { disabled: busy || !configured || !currentStatus?.decryptable });
      reconnect.hidden = !configured;
      helpers.setButtonState(disconnect, { disabled: busy || !enabled });
      disconnect.hidden = !configured;
      helpers.setButtonState(forget, { disabled: busy || !configured || enabled });
      forget.hidden = !configured;
    }
    async function reloadStatus() {
      const revision = ++statusRevision;
      let status;
      try {
        status = await window.settingsAPI.getDeepseekBalanceStatus();
      } catch {
        status = {
          state: "error",
          reason: "runtime-unavailable",
        };
      }
      // A background push is newer than a status read started before it.
      // Removed cards must not update the replacement card through old work.
      if (disposed || revision !== statusRevision) return;
      currentStatus = status;
      sync();
    }
    async function runAction(invoke) {
      if (busy) return;
      busy = true;
      feedback = null;
      sync();
      let result;
      try {
        result = await invoke();
      } catch {
        result = {
          status: "error",
          reason: "runtime-unavailable",
        };
      }
      if (disposed) return;
      busy = false;
      if (result?.status !== "ok") {
        feedback = deepseekBalanceStatusText({
          state: result?.reason,
          reason: result?.reason || "runtime-unavailable",
        });
      }
      await reloadStatus();
    }
    function submitKey() {
      const apiKey = input.value;
      input.value = "";
      if (!apiKey) {
        helpers.setTextInputState(input, { invalid: true });
        return;
      }
      void runAction(() => window.settingsAPI.connectDeepseekBalance(apiKey));
    }
    connect.addEventListener("click", (event) => {
      event.stopPropagation();
      submitKey();
    });
    reconnect.addEventListener("click", (event) => {
      event.stopPropagation();
      void runAction(() => window.settingsAPI.reconnectDeepseekBalance());
    });
    disconnect.addEventListener("click", (event) => {
      event.stopPropagation();
      void runAction(() => window.settingsAPI.disconnectDeepseekBalance());
    });
    forget.addEventListener("click", (event) => {
      event.stopPropagation();
      if (typeof window.confirm === "function" && !window.confirm(t("deepseekBalanceForgetConfirm"))) return;
      void runAction(() => window.settingsAPI.forgetDeepseekBalanceCredential());
    });
    link.addEventListener("click", (event) => {
      event.stopPropagation();
      window.settingsAPI.openExternal("https://platform.deepseek.com/api_keys");
    });
    action.addEventListener("click", (event) => {
      event.stopPropagation();
      panel.hidden = !panel.hidden;
      if (!panel.hidden) void reloadStatus();
    });
    sync();
    void reloadStatus();
    return [parts.element, panel];
  }

  function kimiQuotaStatusText(status) {
    const stateName = status && status.state;
    if (stateName === "unconfigured") return t("kimiQuotaStatusUnconfigured");
    if (stateName === "configured-disabled") return t("kimiQuotaStatusConfiguredDisabled");
    if (stateName === "agent-disabled") return t("kimiQuotaStatusAgentDisabled");
    if (stateName === "secure-storage-unavailable" || stateName === "credential-unreadable") {
      return t("kimiQuotaStatusSecureStorageUnavailable");
    }
    if (stateName === "refreshing") return t("kimiQuotaStatusRefreshing");
    if (stateName === "fresh" && Number.isFinite(status.lastQuotaCapturedAt)) {
      return t("kimiQuotaStatusFresh").replace(
        "{time}",
        new Date(status.lastQuotaCapturedAt).toLocaleString()
      );
    }
    if (stateName === "ready") return t("kimiQuotaStatusReady");
    if (status && status.reason) {
      return t("kimiQuotaStatusError").replace("{reason}", String(status.reason));
    }
    return t("kimiQuotaStatusLoading");
  }

  // Quota group for Kimi: one summary row whose button reveals the existing
  // quota card. The card itself is untouched; it just reports its state back so
  // the row's note and button always match the panel.
  function buildKimiQuotaRows() {
    const rowParts = helpers.buildSettingRow({
      labelKey: "kimiQuotaTitle",
      descriptionKey: "kimiQuotaDesc",
      className: "row-sub kimi-quota-row",
      controlClassName: "kimi-quota-row-control",
    });
    const row = rowParts.element;
    helpers.attachDescriptionDisclosure(row);
    const note = document.createElement("span");
    note.className = "row-note kimi-quota-note";
    note.textContent = t("kimiQuotaStatusLoading");
    rowParts.controlElement.appendChild(note);
    const action = helpers.buildButton({
      labelKey: "kimiQuotaRowConnect",
      size: "compact",
      className: "kimi-quota-row-action",
      disabled: true,
    });
    rowParts.controlElement.appendChild(action);

    const panel = document.createElement("div");
    panel.className = "kimi-quota-panel";
    panel.hidden = true;
    const card = buildKimiQuotaCard({
      onStatus(status) {
        const loaded = !!status.loaded;
        const configured = !!status.configured;
        const collectionEnabled = !!status.collectionEnabled;
        if (!loaded) {
          note.textContent = t("kimiQuotaStatusLoading");
          helpers.setButtonState(action, {
            labelKey: "kimiQuotaRowConnect",
            disabled: true,
            pending: false,
          });
          return;
        }
        if (!configured) {
          note.textContent = t("kimiQuotaRowUnconfigured");
        } else if (collectionEnabled) {
          note.textContent = t("kimiQuotaRowConnected");
        } else {
          note.textContent = t("kimiQuotaRowDisconnected");
        }
        helpers.setButtonState(action, {
          labelKey: (configured ? "kimiQuotaRowManage" : "kimiQuotaRowConnect"),
          disabled: false,
          pending: !!status.busy,
        });
      },
    });
    panel.appendChild(card);
    action.addEventListener("click", (ev) => {
      ev.stopPropagation();
      panel.hidden = !panel.hidden;
    });
    return [row, panel];
  }

  function buildKimiQuotaCard(options = {}) {
    const onStatus = typeof options.onStatus === "function" ? options.onStatus : null;
    const card = document.createElement("div");
    card.className = "row row-sub kimi-quota-card";

    const heading = document.createElement("div");
    heading.className = "kimi-quota-heading";
    const label = document.createElement("span");
    label.className = "row-label";
    label.textContent = t("kimiQuotaTitle");
    const desc = document.createElement("span");
    desc.className = "row-desc";
    desc.textContent = t("kimiQuotaDesc");
    heading.appendChild(label);
    heading.appendChild(desc);
    card.appendChild(heading);

    const statusLine = document.createElement("span");
    statusLine.className = "row-desc kimi-quota-status";
    statusLine.textContent = t("kimiQuotaStatusLoading");
    card.appendChild(statusLine);

    function makePasswordInput(onEnter) {
      return helpers.buildTextInput({
        type: "password",
        className: "kimi-quota-key-input",
        placeholder: t("kimiQuotaApiKeyPlaceholder"),
        autocomplete: "new-password",
        spellcheck: false,
        ariaLabel: t("kimiQuotaApiKeyPlaceholder"),
        stopPropagation: true,
        onEnter,
        onInput: (event) => helpers.setTextInputState(event.currentTarget, { invalid: false }),
      });
    }

    function makeConsoleLink() {
      const link = helpers.buildButton({
        labelKey: "kimiQuotaOpenConsole",
        tone: "quiet",
        size: "compact",
        className: "kimi-quota-console-link",
      });
      link.addEventListener("click", (event) => {
        event.stopPropagation();
        if (window.settingsAPI && typeof window.settingsAPI.openExternal === "function") {
          window.settingsAPI.openExternal("https://www.kimi.com/code/console");
        }
      });
      return link;
    }

    // ── Unconnected: one input, one primary action, quiet notes. The full
    // safety disclosure stays, but as a footnote instead of a wall above the
    // buttons; the Console link is a quiet link, not a competing button. ──
    const connectSection = document.createElement("div");
    connectSection.className = "kimi-quota-connect";
    connectSection.hidden = true;
    const connectRow = document.createElement("div");
    connectRow.className = "kimi-quota-connect-row";
    const connectInput = makePasswordInput((_event, input) => {
      submitKey(input, (apiKey) => window.settingsAPI.connectKimiQuota(apiKey));
    });
    const connectButton = helpers.buildButton({
      labelKey: "kimiQuotaConnect",
      tone: "accent",
      className: "kimi-quota-primary",
    });
    connectRow.appendChild(connectInput);
    connectRow.appendChild(connectButton);
    connectSection.appendChild(connectRow);
    const securityNote = document.createElement("span");
    securityNote.className = "row-desc kimi-quota-note";
    securityNote.textContent = t("kimiQuotaSecurityWarning");
    connectSection.appendChild(securityNote);
    const connectFoot = document.createElement("div");
    connectFoot.className = "kimi-quota-foot";
    const manualNote = document.createElement("span");
    manualNote.className = "row-desc";
    manualNote.textContent = t("kimiQuotaManualOnly");
    connectFoot.appendChild(manualNote);
    connectFoot.appendChild(makeConsoleLink());
    connectSection.appendChild(connectFoot);
    card.appendChild(connectSection);

    // ── Connected: account/status first, one primary action (Refresh, or
    // Reconnect while disconnected). Replace folds away behind a toggle; the
    // destructive/low-frequency actions live below a hairline, each with its
    // consequence spelled out — never beside the primary button. ──
    const manageSection = document.createElement("div");
    manageSection.className = "kimi-quota-manage";
    manageSection.hidden = true;

    const badges = document.createElement("div");
    badges.className = "kimi-quota-badges";
    const connBadge = document.createElement("span");
    connBadge.className = "kimi-quota-badge";
    connBadge.textContent = t("kimiQuotaConnectedBadge");
    const modeBadge = document.createElement("span");
    modeBadge.className = "kimi-quota-badge muted";
    modeBadge.textContent = t("kimiQuotaManualOnlyBadge");
    badges.appendChild(connBadge);
    badges.appendChild(modeBadge);
    manageSection.appendChild(badges);

    const primaryRow = document.createElement("div");
    primaryRow.className = "kimi-quota-primary-row";
    const refreshButton = helpers.buildButton({
      tone: "accent",
      className: "kimi-quota-primary",
    });
    const replaceToggle = helpers.buildButton({
      labelKey: "kimiQuotaReplace",
      tone: "quiet",
      size: "compact",
      ariaPressed: false,
    });
    primaryRow.appendChild(refreshButton);
    primaryRow.appendChild(replaceToggle);
    manageSection.appendChild(primaryRow);

    const replacePanel = document.createElement("div");
    replacePanel.className = "kimi-quota-replace";
    replacePanel.hidden = true;
    const replaceInput = makePasswordInput((_event, input) => {
      submitKey(input, (apiKey) => window.settingsAPI.connectKimiQuota(apiKey));
    });
    replacePanel.appendChild(replaceInput);
    const replaceActions = document.createElement("div");
    replaceActions.className = "kimi-quota-replace-actions";
    const replaceConfirm = helpers.buildButton({
      labelKey: "kimiQuotaReplaceConfirm",
      tone: "accent",
      size: "compact",
    });
    const replaceCancel = helpers.buildButton({
      labelKey: "kimiQuotaCancel",
      tone: "quiet",
      size: "compact",
    });
    replaceActions.appendChild(replaceConfirm);
    replaceActions.appendChild(replaceCancel);
    replacePanel.appendChild(replaceActions);
    manageSection.appendChild(replacePanel);

    const dangerZone = document.createElement("div");
    dangerZone.className = "kimi-quota-danger";
    const disconnectRow = document.createElement("div");
    disconnectRow.className = "kimi-quota-danger-row";
    const disconnectButton = helpers.buildButton({
      labelKey: "kimiQuotaDisconnect",
      size: "compact",
    });
    const disconnectDesc = document.createElement("span");
    disconnectDesc.className = "row-desc kimi-quota-danger-desc";
    disconnectDesc.textContent = t("kimiQuotaDisconnectDesc");
    disconnectRow.appendChild(disconnectButton);
    disconnectRow.appendChild(disconnectDesc);
    dangerZone.appendChild(disconnectRow);
    const forgetRow = document.createElement("div");
    forgetRow.className = "kimi-quota-danger-row";
    const forgetButton = helpers.buildButton({
      labelKey: "kimiQuotaForgetLocal",
      tone: "danger",
      size: "compact",
    });
    const forgetDesc = document.createElement("span");
    forgetDesc.className = "row-desc kimi-quota-danger-desc";
    forgetDesc.textContent = t("kimiQuotaForgetDesc");
    forgetRow.appendChild(forgetButton);
    forgetRow.appendChild(forgetDesc);
    dangerZone.appendChild(forgetRow);
    const revokeLine = document.createElement("div");
    revokeLine.className = "kimi-quota-foot";
    const revokeNote = document.createElement("span");
    revokeNote.className = "row-desc kimi-quota-revoke-note";
    revokeNote.textContent = t("kimiQuotaRevokeNote");
    revokeLine.appendChild(revokeNote);
    revokeLine.appendChild(makeConsoleLink());
    dangerZone.appendChild(revokeLine);
    manageSection.appendChild(dangerZone);
    card.appendChild(manageSection);

    let currentStatus = null;
    let statusLoaded = false;
    let busy = false;
    let replaceOpen = false;
    let pendingButton = null;

    function setReplaceOpen(open) {
      replaceOpen = open;
      replacePanel.hidden = !open;
      helpers.setButtonState(replaceToggle, {
        disabled: busy || open,
        ariaPressed: open,
      });
      if (!open) replaceInput.value = "";
    }

    function syncControls() {
      const configured = !!(currentStatus && currentStatus.configured);
      const decryptable = !!(currentStatus && currentStatus.decryptable);
      const collectionEnabled = !!(currentStatus && currentStatus.collectionEnabled);
      const agentEnabled = !currentStatus || currentStatus.agentEnabled !== false;

      // No flash of the wrong view: both sections stay hidden until the first
      // status read, and the connect card never shows a status line.
      connectSection.hidden = !statusLoaded || configured;
      manageSection.hidden = !statusLoaded || !configured;
      statusLine.hidden = statusLoaded && !configured && !busy;

      // The single primary action: Refresh while connected, Reconnect with
      // the stored key while disconnected. Reconnect/Refresh both stay
      // manual-only user actions, exactly like Connect.
      helpers.setButtonState(refreshButton, {
        labelKey: collectionEnabled ? "kimiQuotaRefresh" : "kimiQuotaReconnect",
        disabled: busy || !decryptable || (collectionEnabled && !agentEnabled),
        pending: pendingButton === refreshButton,
      });
      helpers.setButtonState(connectButton, {
        disabled: busy,
        pending: pendingButton === connectButton,
      });
      helpers.setTextInputState(connectInput, { pending: busy });
      helpers.setTextInputState(replaceInput, { pending: busy });
      helpers.setButtonState(replaceConfirm, {
        disabled: busy,
        pending: pendingButton === replaceConfirm,
      });
      helpers.setButtonState(replaceCancel, { disabled: busy });
      helpers.setButtonState(replaceToggle, {
        disabled: busy || replaceOpen,
        ariaPressed: replaceOpen,
      });
      replacePanel.hidden = !replaceOpen;
      disconnectRow.hidden = !collectionEnabled;
      helpers.setButtonState(disconnectButton, {
        disabled: busy,
        pending: pendingButton === disconnectButton,
      });
      // Forget is only legal once collection is off (the runtime enforces
      // "disconnect-required"); the disabled state plus its desc says so.
      helpers.setButtonState(forgetButton, {
        disabled: busy || collectionEnabled,
        pending: pendingButton === forgetButton,
      });
      statusLine.textContent = busy
        ? t("kimiQuotaStatusRefreshing")
        : kimiQuotaStatusText(currentStatus);
      if (onStatus) onStatus({ loaded: statusLoaded, configured, collectionEnabled, busy });
    }

    async function reloadStatus() {
      if (!window.settingsAPI || typeof window.settingsAPI.getKimiQuotaStatus !== "function") {
        currentStatus = { status: "error", reason: "runtime-unavailable" };
      } else {
        try { currentStatus = await window.settingsAPI.getKimiQuotaStatus(); }
        catch { currentStatus = { status: "error", reason: "runtime-unavailable" }; }
      }
      statusLoaded = true;
      if (card.isConnected === false) return;
      syncControls();
    }

    async function runAction(invoke, sourceButton) {
      if (busy) return;
      busy = true;
      pendingButton = sourceButton || null;
      setReplaceOpen(false);
      syncControls();
      let result;
      try { result = await invoke(); }
      catch { result = { status: "error", reason: "runtime-unavailable" }; }
      busy = false;
      pendingButton = null;
      await reloadStatus();
      if (!result || result.status !== "ok") {
        const reason = (result && (result.reason || result.message)) || "unknown-error";
        ops.showToast(t("kimiQuotaStatusError").replace("{reason}", reason), { error: true });
      }
      return result;
    }

    function submitKey(input, invoke) {
      const apiKey = input.value;
      input.value = "";
      if (!apiKey) {
        helpers.setTextInputState(input, { invalid: true });
        input.focus();
        ops.showToast(t("kimiQuotaKeyRequired"), { error: true });
        return;
      }
      runAction(() => invoke(apiKey), input === connectInput ? connectButton : replaceConfirm);
    }

    connectButton.addEventListener("click", (event) => {
      event.stopPropagation();
      submitKey(connectInput, (apiKey) => window.settingsAPI.connectKimiQuota(apiKey));
    });
    refreshButton.addEventListener("click", (event) => {
      event.stopPropagation();
      const collectionEnabled = !!(currentStatus && currentStatus.collectionEnabled);
      runAction(() => (collectionEnabled
        ? window.settingsAPI.refreshKimiQuota()
        : window.settingsAPI.reconnectKimiQuota()), refreshButton);
    });
    replaceToggle.addEventListener("click", (event) => {
      event.stopPropagation();
      setReplaceOpen(true);
    });
    replaceCancel.addEventListener("click", (event) => {
      event.stopPropagation();
      setReplaceOpen(false);
    });
    replaceConfirm.addEventListener("click", (event) => {
      event.stopPropagation();
      submitKey(replaceInput, (apiKey) => window.settingsAPI.connectKimiQuota(apiKey));
    });
    disconnectButton.addEventListener("click", (event) => {
      event.stopPropagation();
      runAction(() => window.settingsAPI.disconnectKimiQuota(), disconnectButton);
    });
    forgetButton.addEventListener("click", (event) => {
      event.stopPropagation();
      if (typeof window.confirm === "function" && !window.confirm(t("kimiQuotaForgetConfirm"))) return;
      runAction(() => window.settingsAPI.forgetKimiQuotaCredential(), forgetButton);
    });
    syncControls();
    void reloadStatus();
    return card;
  }

  function formatCustomAgentActivity(lastStateEvent) {
    return lastStateEvent && Number.isFinite(lastStateEvent.timestamp)
      ? t("customAgentLastState")
        .replace("{event}", lastStateEvent.eventType || "state")
        .replace("{time}", new Date(lastStateEvent.timestamp).toLocaleTimeString())
      : t("customAgentWaiting");
  }

  function applyAgentActivity(payload) {
    if (
      !payload
      || typeof payload.agentId !== "string"
      || !Number.isFinite(payload.timestamp)
    ) return false;
    const index = (runtime.agentMetadata || []).findIndex((agent) => (
      agent && agent.custom === true && agent.id === payload.agentId
    ));
    if (index < 0) return false;
    const lastStateEvent = {
      timestamp: payload.timestamp,
      eventType: typeof payload.eventType === "string" ? payload.eventType : null,
    };
    runtime.agentMetadata[index] = {
      ...runtime.agentMetadata[index],
      lastStateEvent,
    };
    if (state.activeTab !== "agents") return true;
    const content = document.getElementById("content");
    if (!content || typeof content.querySelectorAll !== "function") return true;
    for (const element of content.querySelectorAll(".custom-agent-activity")) {
      if (element.dataset && element.dataset.agentId === payload.agentId) {
        element.textContent = formatCustomAgentActivity(lastStateEvent);
      }
    }
    return true;
  }

  // ── WSL instance rows ─────────────────────────────────────────────

  function getWslAgentInstances(agentId) {
    const hints = runtime.agentInstallationHints;
    if (!hints || !Array.isArray(hints.wslAgents)) return [];
    return hints.wslAgents.filter(
      (entry) => entry && entry.agentId === agentId && entry.detectedInstalled === true
    );
  }

  function buildAgentInstanceRows(agent) {
    const rows = [];
    const wslInstances = getWslAgentInstances(agent.id);
    if (wslInstances.length === 0) return rows;

    for (const inst of wslInstances) {
      rows.push(buildWslInstanceRow(agent, inst));
    }
    return rows;
  }

  function buildWslInstanceRow(agent, wslEntry) {
    const row = document.createElement("div");
    row.className = "row row-sub agent-instance-row";

    const text = document.createElement("div");
    text.className = "row-text";

    const label = document.createElement("span");
    label.className = "row-label";
    label.textContent = `WSL: ${wslEntry.distro}`;
    text.appendChild(label);

    const hasIntegrationEvidence = Object.prototype.hasOwnProperty.call(
      wslEntry,
      "integrationFilesPresent"
    );

    function refreshWslHints() {
      if (typeof ops.fetchAgentInstallationHints !== "function") return;
      ops.fetchAgentInstallationHints({ refreshWsl: true }).then(() => {
        ops.requestRender({ content: true });
      }).catch(() => {
        // DOM may be torn down if the user navigated away before refresh.
      });
    }

    // Distro-level marker: hook files are present AND claude-code's
    // settings.json references them (hooksDeployed = DEPFILE && DEPREG).
    // Not per-agent pairing truth — that would require inspecting each
    // agent's config inside WSL — but enough to show Pair took effect and
    // to go dark after a claude-code Unpair.
    if (!hasIntegrationEvidence && wslEntry.hooksDeployed) {
      const deployed = document.createElement("span");
      deployed.className = "agent-instance-deployed";
      deployed.textContent = t("agentInstanceDeployedBadge");
      label.appendChild(deployed);
    }

    const desc = document.createElement("span");
    desc.className = "row-desc";
    desc.textContent = wslEntry.wslParentDir || "";
    text.appendChild(desc);

    row.appendChild(text);

    const ctrl = document.createElement("div");
    ctrl.className = "row-control";

    const button = helpers.buildButton({
      labelKey: "agentInstancePair",
      size: "compact",
      className: "agent-instance-action",
      title: `WSL: ${wslEntry.distro}`,
    });
    button.addEventListener("click", async () => {
      helpers.setButtonState(button, {
        pending: true,
        labelKey: "agentInstancePairing",
      });
      try {
        if (window.settingsAPI && typeof window.settingsAPI.command === "function") {
          const result = await window.settingsAPI.command("deployToWsl", {
            agentId: agent.id,
            distro: wslEntry.distro,
          });
          if (result && result.status === "ok") {
            const warnings = [];
            if (typeof result.warning === "string" && result.warning) warnings.push(result.warning);
            if (result.wslConnectivity === false) {
              // Hooks installed, but the distro cannot reach Clawd (NAT
              // networking) — sessions would silently never appear.
              warnings.push(t("agentInstancePairedNoConnectivity"));
            }
            if (warnings.length) {
              ops.showToast(warnings.join("\n"), { error: true });
            } else {
              ops.showToast(result.message || t("agentInstancePaired"));
            }
          } else {
            const msg = (result && result.message) || "WSL deploy failed";
            ops.showToast(msg, { error: true });
          }
        }
      } catch (err) {
        ops.showToast(
          String(err && err.message ? err.message : err),
          { error: true }
        );
      } finally {
        // Refresh after both success and failure: an installer can leave
        // managed files that the user must be able to Unpair/repair.
        refreshWslHints();
        helpers.setButtonState(button, {
          pending: false,
          labelKey: "agentInstancePair",
        });
      }
    });
    ctrl.appendChild(button);

    // Asset-backed integrations provide per-agent cleanup evidence. Only
    // legacy persistent-hook agents fall back to the distro-level shared
    // hooksFilesPresent marker; an explicit false/null must never inherit a
    // Claude pairing and expose a fake Unpair action.
    const canUnpair = hasIntegrationEvidence
      ? wslEntry.integrationFilesPresent === true
      : wslEntry.hooksFilesPresent === true;
    if (canUnpair) {
      const unpairBtn = helpers.buildButton({
        labelKey: "agentInstanceUnpair",
        size: "compact",
        className: "agent-instance-action",
        title: `WSL: ${wslEntry.distro}`,
      });
      unpairBtn.addEventListener("click", async () => {
        helpers.setButtonState(unpairBtn, {
          pending: true,
          labelKey: "agentInstanceUnpairing",
        });
        try {
          if (window.settingsAPI && typeof window.settingsAPI.command === "function") {
            const result = await window.settingsAPI.command("removeFromWsl", {
              agentId: agent.id,
              distro: wslEntry.distro,
            });
            if (result && result.status === "ok") {
              ops.showToast(
                result.warning || result.message || t("agentInstanceUnpaired"),
                result.warning ? { error: true } : undefined
              );
            } else {
              ops.showToast((result && result.message) || "WSL unpair failed", { error: true });
            }
          }
        } catch (err) {
          ops.showToast(String(err && err.message ? err.message : err), { error: true });
        } finally {
          refreshWslHints();
          helpers.setButtonState(unpairBtn, {
            pending: false,
            labelKey: "agentInstanceUnpair",
          });
        }
      });
      ctrl.appendChild(unpairBtn);
    }

    row.appendChild(ctrl);

    return row;
  }

  function computeAgentSubSwitchDisabled(
    agentId,
    flag,
    permissionMode = readers.readAgentPermissionMode(agentId)
  ) {
    if (flag === "enabled") return false;
    const masterOn = readers.readAgentFlagValue(agentId, "enabled");
    if (!masterOn) return true;
    if (agentId === "codex" && flag === "nativeNotificationSoundEnabled") {
      return permissionMode !== "auto";
    }
    // Subagent sub-gate sits under the permission switch: pointless to toggle
    // while the parent permission gate already suppresses every CC bubble.
    if (flag === "subagentPermissionsEnabled") {
      return !readers.readAgentFlagValue(agentId, "permissionsEnabled");
    }
    return false;
  }

  function buildCodexApprovalRoutingRow() {
    const parts = helpers.buildSettingRow({
      labelKey: "rowCodexApprovalRouting",
      descriptionKey: "rowCodexApprovalRoutingAutoDesc",
      className: "row-sub codex-approval-routing-row",
    });
    const syncMode = (mode) => {
      parts.descriptionElement.textContent = t(mode === "intercept"
        ? "rowCodexApprovalRoutingInterceptDesc" : "rowCodexApprovalRoutingAutoDesc");
    };
    syncMode(readers.readAgentPermissionMode("codex"));
    // Keep approval routing visible so users can understand where to respond
    // without opening an extra disclosure.
    return { row: parts.element, syncMode };
  }

  function buildCodexInterceptApprovalsRow(agent, syncApprovalRouting) {
    const parts = helpers.buildSettingRow({
      labelKey: "rowCodexInterceptApprovals",
      descriptionKey: "rowCodexInterceptApprovalsDesc",
      className: "row-sub",
    });
    const control = helpers.buildSwitch({
      checked: readers.readAgentPermissionMode(agent.id) === "intercept",
      disabled: computeAgentSubSwitchDisabled(agent.id, "permissionMode"),
      pending: permissionModePending.has(agent.id),
      ariaLabelledBy: parts.labelElement.id,
      ariaDescribedBy: parts.descriptionElement.id,
      stopPropagation: true,
      async onToggle({ nextChecked }) {
        if (permissionModePending.has(agent.id)) return;
        permissionModePending.add(agent.id);
        control.setState({ checked: nextChecked, pending: true });
        const snapshotBeforeSave = state.snapshot;
        const nextMode = nextChecked ? "intercept" : "auto";
        let saved = false;
        // Failure settles all mode displays from the snapshot.
        // Success without a newer snapshot settles them from the optimistic mode.
        // Success with a newer snapshot settles them from that snapshot.
        // Reference equality relies on settings-ui-core.js replacing state.snapshot on each update.
        try {
          const result = await window.settingsAPI.command("setAgentPermissionMode", { agentId: agent.id, mode: nextMode });
          saved = !!(result && result.status === "ok");
          if (!saved) {
            ops.showToast(t("toastSaveFailed") + ((result && result.message) || "unknown error"), { error: true });
          }
        } catch (err) {
          ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
        } finally {
          permissionModePending.delete(agent.id);
          // The card may have been rebuilt while saving. Settle the currently
          // mounted switch so it does not stay busy after the old one is gone.
          const mounted = state.mountedControls.agentPermissionModes.get(agent.id);
          const mode = saved && state.snapshot === snapshotBeforeSave
            ? nextMode : readers.readAgentPermissionMode(agent.id);
          mounted?.syncMode(mode);
        }
      },
    });
    function syncMode(mode) {
      control.setState({
        checked: mode === "intercept",
        disabled: computeAgentSubSwitchDisabled(agent.id, "permissionMode"),
        pending: permissionModePending.has(agent.id),
      });
      syncApprovalRouting(mode);
      const soundSwitch = state.mountedControls.agentSwitches.get(
        readers.agentSwitchStateId(agent.id, "nativeNotificationSoundEnabled")
      );
      soundSwitch?.syncDisabledState(computeAgentSubSwitchDisabled(agent.id, "nativeNotificationSoundEnabled", mode));
    }

    control.element.setAttribute("data-settings-focus-key", "codex-intercept-approvals");
    parts.controlElement.appendChild(control.element);
    state.mountedControls.agentPermissionModes.set(agent.id, {
      row: parts.element,
      control,
      agentId: agent.id,
      syncMode,
      syncFromSnapshot() {
        syncMode(readers.readAgentPermissionMode(agent.id));
      },
    });
    helpers.attachDescriptionDisclosure(parts.element);
    return parts.element;
  }

  function syncAgentSwitchDisabledState(meta, disabled) {
    meta.disabled = !!disabled;
    meta.control.setState({ disabled: !!disabled });
  }

  function syncAgentIntegrationAction(meta) {
    if (!meta || !meta.button) return;
    const installed = readers.readAgentIntegrationInstalled(meta.agentId);
    helpers.setButtonState(meta.button, {
      disabled: false,
      pending: false,
      labelKey: installed ? "agentIntegrationUninstall" : "agentIntegrationInstall",
    });
    meta.button.setAttribute(
      "aria-label",
      t(installed ? "agentIntegrationUninstall" : "agentIntegrationInstall")
    );
    // The card header status line is the only other place that mirrors the
    // installed flag, so an install/uninstall result has to recompute it too.
    state.mountedControls.agentStatusLines.get(meta.agentId)?.sync();
  }

  function buildAgentIntegrationActionButton(agent, { tone } = {}) {
    const button = helpers.buildButton({
      tone,
      size: "compact",
      className: "agent-integration-action",
    });
    const meta = {
      button,
      agentId: agent.id,
    };
    meta.syncFromSnapshot = () => syncAgentIntegrationAction(meta);
    syncAgentIntegrationAction(meta);
    button.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      if (button.disabled) return;
      const installed = readers.readAgentIntegrationInstalled(agent.id);
      const command = installed ? "uninstallAgentIntegration" : "installAgentIntegration";
      if (installed) {
        const hasModalRoot = typeof document !== "undefined"
          && typeof document.getElementById === "function"
          && !!document.getElementById("modalRoot");
        if (hasModalRoot && helpers && typeof helpers.showSettingsConfirmModal === "function") {
          const actionId = await helpers.showSettingsConfirmModal({
            title: t("agentIntegrationUninstallConfirmTitle"),
            detail: t("agentIntegrationUninstallConfirm"),
            actions: [
              { id: "cancel", label: t("agentIntegrationUninstallCancel"), tone: "neutral", defaultFocus: true },
              { id: "uninstall", label: t("agentIntegrationUninstall"), tone: "danger" },
            ],
          });
          if (actionId !== "uninstall") return;
        } else if (typeof window !== "undefined" && typeof window.confirm === "function" && !window.confirm(t("agentIntegrationUninstallConfirm"))) {
          return;
        }
      }
      helpers.setButtonState(button, {
        pending: true,
        labelKey: "agentIntegrationWorking",
      });
      window.settingsAPI.command(command, { agentId: agent.id }).then((result) => {
        if (result && result.status === "skipped") {
          const feedback = recordSkippedInstall(agent, result);
          ops.showToast(feedback.toast, { ttl: 5000 });
          refreshInstallationHints();
          syncAgentIntegrationAction(meta);
          return;
        }
        if (!result || result.status !== "ok") {
          clearAgentInstallSkipped(agent.id);
          const msg = (result && result.message) || "unknown error";
          ops.showToast(t("toastSaveFailed") + msg, { error: true });
          syncAgentIntegrationAction(meta);
          return;
        }
        clearAgentInstallSkipped(agent.id);
        const key = installed ? "toastAgentIntegrationUninstalled" : "toastAgentIntegrationInstalled";
        ops.showToast(t(key));
        refreshInstallationHints();
      }).catch((err) => {
        clearAgentInstallSkipped(agent.id);
        ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
      }).finally(() => {
        syncAgentIntegrationAction(meta);
        // Install/uninstall rewrites the notices; refresh the DSH row whether
        // the command succeeded or failed.
        if (agent.id === "deepseek-harness") refreshMountedDshNotices();
      });
    });
    state.mountedControls.agentIntegrationActions.set(agent.id, meta);
    return button;
  }

  function buildAgentSwitchRow({
    agent,
    flag,
    extraClass,
    disabled = false,
    withSwitch = true,
    buildText,
    buildExtraControls,
  }) {
    const row = document.createElement("div");
    row.className = extraClass ? `row ${extraClass}` : "row";

    const text = document.createElement("div");
    text.className = "row-text";
    buildText(text);
    row.appendChild(text);

    const ctrl = document.createElement("div");
    ctrl.className = "row-control";
    if (typeof buildExtraControls === "function") {
      buildExtraControls(ctrl);
    }
    const stateId = readers.agentSwitchStateId(agent.id, flag);
    const override = state.transientUiState.agentSwitches.get(stateId);
    const committedVisual = readers.readAgentFlagValue(agent.id, flag);
    // Unintegrated discovery cards have no master switch. The intake-only
    // switch lives in the card body and is the only one registered for them,
    // so the header must not claim the switch's label/description ids.
    if (!withSwitch) {
      row.appendChild(ctrl);
      if (extraClass && extraClass.split(/\s+/).includes("row-sub")) helpers.attachDescriptionDisclosure(row);
      return row;
    }
    const label = text.querySelector(".row-label");
    const desc = text.querySelector(".row-desc");
    const controlId = `settings-agent-${agent.id}-${flag}`;
    if (label) label.id = `${controlId}-label`;
    if (desc) desc.id = `${controlId}-description`;
    const switchControl = helpers.buildSwitch({
      checked: override ? override.visualOn : committedVisual,
      pending: override ? override.pending : false,
      disabled,
      ariaLabelledBy: label ? label.id : null,
      ariaDescribedBy: desc ? desc.id : null,
      stopPropagation: true,
    });
    const meta = {
      control: switchControl,
      element: switchControl.element,
      agentId: agent.id,
      flag,
      disabled,
      syncDisabledState: (nextDisabled) => syncAgentSwitchDisabledState(meta, nextDisabled),
    };
    state.mountedControls.agentSwitches.set(stateId, meta);
    syncAgentSwitchDisabledState(meta, disabled);
    helpers.attachOptimisticSwitch(switchControl, {
      getCommittedVisual: () => readers.readAgentFlagValue(agent.id, flag),
      getTransientState: () => state.transientUiState.agentSwitches.get(stateId) || null,
      setTransientState: (value) => state.transientUiState.agentSwitches.set(stateId, value),
      clearTransientState: (seq) => {
        const current = state.transientUiState.agentSwitches.get(stateId);
        if (!current || (seq !== undefined && current.seq !== seq)) return;
        state.transientUiState.agentSwitches.delete(stateId);
      },
      invoke: () =>
        window.settingsAPI.command("setAgentFlag", {
          agentId: agent.id,
          flag,
          value: !readers.readAgentFlagValue(agent.id, flag),
        }),
    });
    ctrl.appendChild(switchControl.element);
    row.appendChild(ctrl);
    if (extraClass && extraClass.split(/\s+/).includes("row-sub")) helpers.attachDescriptionDisclosure(row);
    return row;
  }

  function buildAgentTextInputRow({
    agentId,
    command,
    labelKey,
    descKey,
    placeholderKey,
    value,
  }) {
    const rowParts = helpers.buildSettingRow({
      labelKey,
      descriptionKey: descKey,
      className: "row-sub agent-text-input-row",
      controlClassName: "agent-text-input-control",
    });
    const row = rowParts.element;
    const ctrl = rowParts.controlElement;
    const input = helpers.buildTextInput({
      type: "text",
      value: typeof value === "function" ? value() : "",
      placeholder: t(placeholderKey),
      spellcheck: false,
      labelledBy: rowParts.labelElement.id,
      describedBy: rowParts.descriptionElement ? rowParts.descriptionElement.id : null,
      stopPropagation: true,
      onEnter: () => input.blur(),
      onInput: (event) => helpers.setTextInputState(event.currentTarget, { invalid: false }),
    });
    input.addEventListener("change", () => {
      saveAgentTextInput(input, { agentId, command });
    });
    ctrl.appendChild(input);
    row._settingsInput = input;
    row._settingsControl = ctrl;
    helpers.attachDescriptionDisclosure(row);
    return row;
  }

  async function saveAgentTextInput(input, { agentId, command }) {
    if (!window.settingsAPI || typeof window.settingsAPI.command !== "function") {
      ops.showToast(t("toastSaveFailed") + "settings API unavailable", { error: true });
      return { status: "error", message: "settings API unavailable" };
    }
    const nextValue = input.value;
    helpers.setTextInputState(input, { pending: true });
    try {
      const result = await window.settingsAPI.command(command, {
        agentId,
        value: nextValue,
      });
      if (!result || result.status !== "ok") {
        const msg = (result && result.message) || "unknown error";
        // A pending field is disabled and cannot take focus; clear it first.
        helpers.setTextInputState(input, { pending: false, invalid: true });
        input.focus();
        ops.showToast(t("toastSaveFailed") + msg, { error: true });
        return result || { status: "error", message: msg };
      }
      helpers.setTextInputState(input, { invalid: false });
      ops.showToast(t("toastAgentCustomSaved"));
      if (command === "setAgentCustomDiscoveryPaths" && typeof ops.fetchAgentInstallationHints === "function") {
        await ops.fetchAgentInstallationHints({ force: true });
      }
      return result;
    } catch (err) {
      helpers.setTextInputState(input, { pending: false, invalid: true });
      input.focus();
      ops.showToast(t("toastSaveFailed") + (err && err.message), { error: true });
      return { status: "error", message: err && err.message };
    } finally {
      helpers.setTextInputState(input, { pending: false });
    }
  }

  function patchInPlace(changes) {
    const keys = changes ? Object.keys(changes) : [];
    if (!(keys.length === 1 && keys[0] === "agents")) return false;
    if (state.mountedControls.agentSwitches.size === 0) return false;
    for (const [, meta] of state.mountedControls.agentSwitches) {
      if (!meta || !document.body.contains(meta.element)) return false;
    }
    for (const [, meta] of state.mountedControls.agentStatusLines) {
      if (!meta || !document.body.contains(meta.element)) return false;
    }
    for (const [, meta] of state.mountedControls.agentPermissionModes) {
      if (!meta || !meta.row || !document.body.contains(meta.row)) return false;
    }
    for (const [, meta] of state.mountedControls.agentIntegrationActions) {
      if (!meta || !meta.button || !document.body.contains(meta.button)) return false;
    }
    for (const [id, meta] of state.mountedControls.agentSwitches) {
      state.transientUiState.agentSwitches.delete(id);
      if (meta.flag !== "enabled") {
        meta.syncDisabledState(computeAgentSubSwitchDisabled(meta.agentId, meta.flag));
      }
      meta.control.setState({
        checked: readers.readAgentFlagValue(meta.agentId, meta.flag),
        pending: false,
      });
    }
    for (const [, meta] of state.mountedControls.agentStatusLines) {
      meta.sync();
    }
    for (const [, meta] of state.mountedControls.agentPermissionModes) {
      meta.syncFromSnapshot();
    }
    for (const [, meta] of state.mountedControls.agentIntegrationActions) {
      meta.syncFromSnapshot();
    }
    return true;
  }

  function init(core) {
    coreRef = core;
    state = core.state;
    runtime = core.runtime;
    readers = core.readers;
    helpers = core.helpers;
    ops = core.ops;
    // Startup sync and Doctor repairs write notices while the window is open;
    // refetching on focus is how those surface without a live push channel.
    if (typeof window !== "undefined" && window && typeof window.addEventListener === "function") {
      window.addEventListener("focus", () => refreshMountedDshNotices());
    }
    core.tabs.agents = {
      render,
      patchInPlace,
      applyAgentActivity,
      applyDeepseekBalanceStatus,
    };
  }

  root.ClawdSettingsTabAgents = { init };
})(globalThis);
