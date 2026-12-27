"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { app, BrowserWindow } = require("electron");
const { applyZoomToWindow } = require("../../src/text-scale");
const { i18n, SUPPORTED_LANGS } = require("../../src/i18n");
const geometry = require("../../src/session-status-badge-geometry");

const SRC = path.resolve(__dirname, "../../src");
const css = fs.readFileSync(path.join(SRC, "session-status-badge.html"), "utf8").match(/<style>([\s\S]*?)<\/style>/)[1];
const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head>
<body><div id="badgeShell" class="badge-shell" aria-live="polite"></div></body></html>`;
const ICON_URL = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 18"><rect width="18" height="18" rx="9" fill="#2563eb"/></svg>'
)}`;
const LONG_NAME = "Very long agent name with $& and $' tokens that must be ellipsized in the badge";
const SCALES = [0.8, 1, 1.3, 1.6];

function outerSize(kind, widthCss, scale) {
  const content = geometry.computeStatusBadgeContentSize(kind, widthCss);
  const shell = geometry.constants.STATUS_BADGE_SHELL;
  return {
    width: Math.round(content.width * scale)
      + Math.round(shell.left * scale)
      + Math.round(shell.right * scale),
    height: Math.round(content.height * scale)
      + Math.round(shell.top * scale)
      + Math.round(shell.bottom * scale),
  };
}

function expectedTooltip(language, agentName) {
  if (!agentName) return i18n[language].sessionStatusBadgeDoneTooltip;
  return i18n[language].sessionStatusBadgeDoneAgentTooltip.replace("{agent}", () => agentName);
}

function expectedUnreadTooltip(language, agentName) {
  if (!agentName) return i18n[language].sessionStatusBadgeUnreadTooltip;
  return i18n[language].sessionStatusBadgeUnreadAgentTooltip.replace("{agent}", () => agentName);
}

async function main() {
  app.setPath("userData", process.env.CLAWD_STATUS_BADGE_LAYOUT_PROFILE);
  await app.whenReady();
  const win = new BrowserWindow({
    show: false,
    width: 180,
    height: 70,
    webPreferences: {
      offscreen: true,
      nodeIntegration: false,
      contextIsolation: true,
      backgroundThrottling: false,
      sandbox: true,
    },
  });
  const failures = [];
  try {
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    win.webContents.debugger.attach("1.3");
    async function setReducedMotion(reduce) {
      await win.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value: reduce ? "reduce" : "no-preference" }],
      });
    }
    await setReducedMotion(true);
    await win.webContents.executeJavaScript(`window.sessionStatusBadgeAPI = {
      onSnapshot(fn) { this.snapshot = fn; },
      onLangChange(fn) { this.lang = fn; },
      getI18n: async () => ({ lang: "en", translations: ${JSON.stringify(i18n.en)} }),
      openDashboard: async () => { window.__opens = (window.__opens || 0) + 1; },
      reportWidth: async (width) => { (window.__widthReports ||= []).push(width); return { status: "ok" }; },
    };
    window.__opens = 0;
    window.__widthReports = [];
    window.__rect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    };
    window.__measure = (click) => {
      const shell = document.getElementById("badgeShell");
      const marker = document.querySelector(".marker, .status-badge");
      if (click) {
        window.__opens = 0;
        if (marker) marker.click();
      }
      const style = (selector) => {
        const el = document.querySelector(selector);
        return el ? getComputedStyle(el) : null;
      };
      const labelName = document.querySelector(".label-name");
      const img = document.querySelector(".ico img");
      const pathInfo = (selector) => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const b = el.getBBox();
        return { width: r.width, height: r.height, bboxWidth: b.width, bboxHeight: b.height };
      };
      return {
        reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
        cssZoom: Number.parseFloat(getComputedStyle(document.documentElement).zoom) || 1,
        shellRect: window.__rect(shell),
        bodyRect: window.__rect(document.body),
        markerRect: window.__rect(marker),
        markerOffsetWidth: marker ? marker.offsetWidth : 0,
        markerOffsetHeight: marker ? marker.offsetHeight : 0,
        markerClass: marker ? marker.className : "",
        markerTitle: marker ? marker.title : null,
        markerAria: marker ? marker.getAttribute("aria-label") : null,
        markerText: marker ? marker.textContent : null,
        markerSame: !!window.__markerRef && marker === window.__markerRef,
        iconRect: window.__rect(document.querySelector(".ico")),
        imgRect: window.__rect(img),
        imgSrc: img ? img.getAttribute("src") : null,
        labelRect: window.__rect(document.querySelector(".label")),
        labelOpacity: style(".label")?.opacity ?? null,
        labelTransitionDuration: style(".label")?.transitionDuration ?? null,
        labelNameText: labelName ? labelName.textContent : null,
        labelNameRect: window.__rect(labelName),
        labelNameScrollWidth: labelName ? labelName.scrollWidth : null,
        labelNameClientWidth: labelName ? labelName.clientWidth : null,
        tickRect: window.__rect(document.querySelector(".label .tick")),
        tickPath: pathInfo(".label .tick svg path"),
        miniRect: window.__rect(document.querySelector(".mini")),
        miniOpacity: style(".mini")?.opacity ?? null,
        miniTransitionDuration: style(".mini")?.transitionDuration ?? null,
        miniPath: pathInfo(".mini svg path"),
        soloRect: window.__rect(document.querySelector(".solo-check")),
        soloDisplay: style(".solo-check")?.display ?? null,
        soloBellRect: window.__rect(document.querySelector(".solo-bell")),
        soloBellPath: pathInfo(".solo-bell svg path"),
        shellScrollWidth: shell.scrollWidth,
        shellClientWidth: shell.clientWidth,
        shellScrollHeight: shell.scrollHeight,
        shellClientHeight: shell.clientHeight,
        htmlScrollWidth: document.documentElement.scrollWidth,
        htmlClientWidth: document.documentElement.clientWidth,
        htmlScrollHeight: document.documentElement.scrollHeight,
        htmlClientHeight: document.documentElement.clientHeight,
        widthReports: (window.__widthReports || []).slice(),
        opens: window.__opens || 0,
      };
    };
    void 0;`);
    await win.webContents.executeJavaScript(`${fs.readFileSync(path.join(SRC, "session-status-badge-renderer.js"), "utf8")}\nvoid 0;`);
    await win.webContents.executeJavaScript("new Promise(resolve => setTimeout(resolve, 0))");

    async function configureWindow(kind, widthCss, scale) {
      const size = outerSize(kind, widthCss, scale);
      win.setContentSize(size.width, size.height);
      applyZoomToWindow(win, scale);
      await win.webContents.__clawdTextZoomQueue;
    }

    async function applyAndMeasure(language, payload, { resetReports = false, click = false } = {}) {
      const translationPayload = { lang: language, translations: i18n[language] };
      return win.webContents.executeJavaScript(`(async () => {
        ${resetReports ? "window.__widthReports = [];" : ""}
        sessionStatusBadgeAPI.lang(${JSON.stringify(translationPayload)});
        sessionStatusBadgeAPI.snapshot(${JSON.stringify(payload)});
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return window.__measure(${JSON.stringify(click)});
      })()`);
    }

    async function measure(click = false) {
      return win.webContents.executeJavaScript(`(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return window.__measure(${JSON.stringify(click)});
      })()`);
    }

    function assertContained(metrics, label) {
      const eps = 0.75;
      const { shellRect, markerRect } = metrics;
      assert.ok(markerRect, `${label}: marker missing`);
      assert.ok(markerRect.left >= shellRect.left - eps,
        `${label}: marker clips left (${markerRect.left} < ${shellRect.left})`);
      assert.ok(markerRect.top >= shellRect.top - eps,
        `${label}: marker clips top (${markerRect.top} < ${shellRect.top})`);
      assert.ok(markerRect.right <= shellRect.right + eps,
        `${label}: marker clips right (${markerRect.right} > ${shellRect.right})`);
      assert.ok(markerRect.bottom <= shellRect.bottom + eps,
        `${label}: marker clips bottom (${markerRect.bottom} > ${shellRect.bottom})`);
      assert.ok(metrics.shellScrollWidth <= metrics.shellClientWidth + 1,
        `${label}: shell overflows horizontally (${metrics.shellScrollWidth} > ${metrics.shellClientWidth})`);
      assert.ok(metrics.shellScrollHeight <= metrics.shellClientHeight + 1,
        `${label}: shell overflows vertically (${metrics.shellScrollHeight} > ${metrics.shellClientHeight})`);
      assert.ok(metrics.htmlScrollWidth <= metrics.htmlClientWidth + 1,
        `${label}: document overflows horizontally (${metrics.htmlScrollWidth} > ${metrics.htmlClientWidth})`);
    }

    function assertRectInside(rect, container, label) {
      const eps = 0.75;
      assert.ok(rect, `${label}: missing`);
      assert.ok(rect.left >= container.left - eps && rect.right <= container.right + eps
        && rect.top >= container.top - eps && rect.bottom <= container.bottom + eps,
      `${label}: outside window`);
    }

    function assertMiniHaloInside(metrics, label) {
      const eps = 0.75;
      const unit = metrics.markerRect.width / metrics.markerOffsetWidth;
      const halo = 1.5 * unit;
      const mini = metrics.miniRect;
      assert.ok(mini, `${label}: corner tick missing`);
      assert.ok(mini.left - halo >= metrics.shellRect.left - eps, `${label}: corner tick clips left`);
      assert.ok(mini.top - halo >= metrics.shellRect.top - eps, `${label}: corner tick clips top`);
      assert.ok(mini.right + halo <= metrics.shellRect.right + eps, `${label}: corner tick clips right`);
      assert.ok(mini.bottom + halo <= metrics.shellRect.bottom + eps, `${label}: corner tick clips bottom`);
    }

    async function checkDoneCase({ language, scale, name, iconUrl, variant }) {
      const label = `${variant}/${language}/${scale}`;
      const expected = expectedTooltip(language, name);
      const payload = { kind: "done", agentName: name, iconUrl, expanded: true, side: "right" };
      try {
        await configureWindow("done", geometry.constants.STATUS_BADGE_DONE_MAX_WIDTH, scale);
        const initial = await applyAndMeasure(language, payload, { resetReports: true });
        assert.equal(initial.reducedMotion, true);
        assert.ok(Math.abs(initial.cssZoom - scale) < 0.001, `zoom ${initial.cssZoom} != ${scale}`);
        assert.equal(initial.widthReports.length, 1, "expanded done reports one width");
        const reported = initial.widthReports[0];
        assert.ok(Number.isFinite(reported) && reported >= 26 && reported <= 200,
          `reported width ${reported} outside 26..200`);
        assert.ok(reported >= Math.ceil(initial.markerOffsetWidth),
          `reported width ${reported} < measured ${initial.markerOffsetWidth}`);

        await configureWindow("done", reported, scale);
        const expanded = await measure(true);
        assert.ok(!expanded.markerClass.split(" ").includes("small"), "expanded marker lacks small");
        assert.ok(expanded.markerClass.split(" ").includes("marker-done"), "missing marker-done");
        assert.equal(expanded.markerOffsetHeight, 26);
        assert.ok(expanded.markerOffsetWidth <= 200, `expanded width ${expanded.markerOffsetWidth}`);
        assert.ok(reported >= Math.ceil(expanded.markerOffsetWidth),
          `reported width ${reported} < expanded ${expanded.markerOffsetWidth}`);
        assert.ok(expanded.labelOpacity === "1");
        assert.equal(expanded.labelNameText, name);
        assert.equal(expanded.markerTitle, expected);
        assert.equal(expanded.markerAria, expected);
        assert.equal(expanded.opens, 1, "expanded click opens dashboard");
        assert.equal(expanded.widthReports.length, 1, "resizing does not report again");
        assertContained(expanded, `${label}/expanded`);
        assertRectInside(expanded.labelRect, expanded.shellRect, `${label}/expanded label`);
        assertRectInside(expanded.tickRect, expanded.shellRect, `${label}/expanded tick`);
        assert.ok(expanded.tickPath, `${label}: expanded tick path missing`);
        assert.ok(expanded.tickPath.width > 0 && expanded.tickPath.height > 0,
          `${label}: expanded tick path has no size`);
        assert.ok(expanded.tickPath.bboxWidth > 0 && expanded.tickPath.bboxHeight > 0,
          `${label}: expanded tick path has no bbox`);
        if (name === LONG_NAME) {
          assert.ok(expanded.labelNameScrollWidth > expanded.labelNameClientWidth,
            "long name should ellipsize inside the label");
        } else {
          assert.ok(expanded.labelNameScrollWidth <= expanded.labelNameClientWidth + 1,
            "normal name should fit without ellipsis");
        }
        if (iconUrl) {
          assert.ok(expanded.markerClass.split(" ").includes("marker-done"));
          assert.ok(!expanded.markerClass.split(" ").includes("marker-no-icon"));
          assert.equal(expanded.imgSrc, iconUrl);
          assertRectInside(expanded.iconRect, expanded.shellRect, `${label}/expanded icon`);
          assertRectInside(expanded.imgRect, expanded.shellRect, `${label}/expanded image`);
          assert.ok(expanded.miniRect, "icon marker has a corner tick");
          assert.equal(expanded.miniOpacity, "0");
        } else {
          assert.ok(expanded.markerClass.split(" ").includes("marker-no-icon"));
          assert.equal(expanded.iconRect, null);
          assert.equal(expanded.soloDisplay, "none");
        }

        await win.webContents.executeJavaScript(`window.__markerRef = document.querySelector(".marker"); void 0;`);
        const collapsePayload = { ...payload, expanded: false };
        const hold = await applyAndMeasure(language, collapsePayload);
        assert.equal(hold.markerSame, true, "collapsing same content must not rebuild the DOM");
        assert.ok(hold.markerClass.split(" ").includes("small"), "collapsed marker missing small");
        assert.equal(hold.markerOffsetWidth, 26);
        assert.equal(hold.markerOffsetHeight, 26);
        assert.equal(hold.labelOpacity, "0");
        assert.equal(hold.markerTitle, expected);
        assert.equal(hold.markerAria, expected);
        assert.equal(hold.widthReports.length, 1, "collapse does not report another width");
        assertContained(hold, `${label}/collapse-hold`);
        if (iconUrl) {
          assert.equal(hold.miniOpacity, "1");
          assertMiniHaloInside(hold, `${label}/collapse-hold`);
        } else {
          assert.equal(hold.soloDisplay, "grid");
          assertRectInside(hold.soloRect, hold.shellRect, `${label}/collapse-hold solo`);
        }

        await configureWindow("done", null, scale);
        const collapsed = await measure(true);
        assert.equal(collapsed.markerSame, true);
        assert.ok(collapsed.markerClass.split(" ").includes("small"));
        assert.equal(collapsed.markerOffsetWidth, 26);
        assert.equal(collapsed.markerOffsetHeight, 26);
        assert.equal(collapsed.widthReports.length, 1, "narrowing does not report another width");
        assert.equal(collapsed.markerTitle, expected);
        assert.equal(collapsed.markerAria, expected);
        assert.equal(collapsed.opens, 1, "collapsed click opens dashboard");
        assertContained(collapsed, `${label}/collapsed`);
        if (iconUrl) {
          assert.equal(collapsed.miniOpacity, "1");
          assert.ok(collapsed.miniPath, `${label}: collapsed mini tick path missing`);
          assert.ok(collapsed.miniPath.width > 0 && collapsed.miniPath.height > 0,
            `${label}: collapsed mini tick path has no size`);
          assertMiniHaloInside(collapsed, `${label}/collapsed`);
        } else {
          assert.equal(collapsed.soloDisplay, "grid");
          assertRectInside(collapsed.soloRect, collapsed.shellRect, `${label}/collapsed solo`);
        }
      } catch (error) {
        failures.push({ label, reason: error.message });
      }
    }

    async function checkAttentionCase(language, scale) {
      const label = `attention/${language}/${scale}`;
      const expected = i18n[language].sessionHudStatusAttention;
      try {
        await configureWindow("attention", null, scale);
        const metrics = await applyAndMeasure(language, { kind: "attention" }, { resetReports: true, click: true });
        assert.equal(metrics.reducedMotion, true);
        assert.ok(Math.abs(metrics.cssZoom - scale) < 0.001, `zoom ${metrics.cssZoom} != ${scale}`);
        assert.ok(metrics.markerClass.split(" ").includes("marker-attention"));
        assert.equal(metrics.markerText, "!");
        assert.equal(metrics.markerOffsetWidth, 20);
        assert.equal(metrics.markerOffsetHeight, 20);
        assert.equal(metrics.markerTitle, expected);
        assert.equal(metrics.markerAria, expected);
        assert.equal(metrics.opens, 1, "attention click opens dashboard");
        assert.equal(metrics.widthReports.length, 0, "attention does not report a width");
        assertContained(metrics, label);
      } catch (error) {
        failures.push({ label, reason: error.message });
      }
    }

    async function checkLeftSide(scale) {
      const label = `left-side/en/${scale}`;
      const name = "Codex";
      const expected = expectedTooltip("en", name);
      const payload = { kind: "done", agentName: name, iconUrl: ICON_URL, expanded: true, side: "left" };
      try {
        // Same tool as the previous left-side scale: reset the content key so
        // the fresh page measurement this case audits actually runs.
        await configureWindow("attention", null, scale);
        await applyAndMeasure("en", { kind: "attention" }, { resetReports: true });
        await configureWindow("done", geometry.constants.STATUS_BADGE_DONE_MAX_WIDTH, scale);
        const initial = await applyAndMeasure("en", payload, { resetReports: true });
        assert.equal(initial.widthReports.length, 1, "left-side marker reports its expanded width");
        const reported = initial.widthReports[0];
        await configureWindow("done", reported, scale);
        const expanded = await measure();
        const shellClassExpanded = await win.webContents.executeJavaScript(
          `document.getElementById("badgeShell").classList.contains("side-left")`
        );
        assert.equal(shellClassExpanded, true, "left side class missing");
        assert.equal(expanded.markerTitle, expected);
        const padLeft = expanded.markerRect.left - expanded.shellRect.left;
        const padRight = expanded.shellRect.right - expanded.markerRect.right;
        assert.ok(padRight <= padLeft + 0.5 && padRight <= 1.5,
          `left-side marker should hug the right edge (left=${padLeft}, right=${padRight}, shell=${expanded.shellRect.width}, marker=${expanded.markerRect.width})`);
        assertContained(expanded, `${label}/expanded`);

        await win.webContents.executeJavaScript(`window.__markerRef = document.querySelector(".marker"); void 0;`);
        const collapsePayload = { ...payload, expanded: false };
        await applyAndMeasure("en", collapsePayload);
        await configureWindow("done", null, scale);
        const collapsed = await measure();
        assert.equal(collapsed.markerSame, true);
        assert.ok(collapsed.markerClass.split(" ").includes("small"));
        const collapsedPadLeft = collapsed.markerRect.left - collapsed.shellRect.left;
        const collapsedPadRight = collapsed.shellRect.right - collapsed.markerRect.right;
        assert.ok(collapsedPadRight <= collapsedPadLeft + 0.5 && collapsedPadRight <= 1.5,
          `left-side collapsed marker should hug the right edge (left=${collapsedPadLeft}, right=${collapsedPadRight}, shell=${collapsed.shellRect.width}, marker=${collapsed.markerRect.width})`);
        assertContained(collapsed, `${label}/collapsed`);
        assertMiniHaloInside(collapsed, `${label}/collapsed`);
      } catch (error) {
        failures.push({ label, reason: error.message });
      }
    }

    async function checkDirectCollapsedWithoutReducedMotion() {
      const label = "direct-collapsed-motion/en/1";
      try {
        await setReducedMotion(false);
        await configureWindow("attention", null, 1);
        await applyAndMeasure("en", { kind: "attention" }, { resetReports: true });
        await configureWindow("done", geometry.constants.STATUS_BADGE_DONE_MAX_WIDTH, 1);
        const payload = { kind: "done", agentName: "Codex", iconUrl: ICON_URL, expanded: false, side: "right" };
        const initial = await win.webContents.executeJavaScript(`(async () => {
          sessionStatusBadgeAPI.snapshot(${JSON.stringify(payload)});
          await new Promise(resolve => requestAnimationFrame(resolve));
          return window.__measure();
        })()`);
        assert.equal(initial.reducedMotion, false);
        assert.ok(initial.markerClass.split(" ").includes("small"), "collapsed marker missing small");
        assert.ok(!initial.markerClass.split(" ").includes("still"), "still class must be removed after measuring");
        assert.equal(initial.miniOpacity, "1", "the corner tick is visible on the first frame");
        assert.equal(initial.labelOpacity, "0", "the name is hidden on the first frame");
        assert.equal(initial.widthReports.length, 1, "a marker created collapsed still reports its expanded width");

        await win.webContents.executeJavaScript(`window.__markerRef = document.querySelector(".marker"); void 0;`);
        const expanded = await applyAndMeasure("en", { ...payload, expanded: true });
        assert.equal(expanded.markerSame, true, "expanding the same content keeps the DOM");
        assert.equal(expanded.widthReports.length, 2, "opening the same marker reports the remembered width again");
        assert.equal(expanded.widthReports[1], expanded.widthReports[0]);
        assert.ok(expanded.widthReports[0] >= Math.ceil(expanded.markerOffsetWidth),
          `remembered width ${expanded.widthReports[0]} < expanded ${expanded.markerOffsetWidth}`);
        const hasTransition = (value) => typeof value === "string"
          && value.split(",").some((part) => Number.parseFloat(part) > 0);
        assert.ok(hasTransition(expanded.labelTransitionDuration),
          `expanded label lost its transition (${expanded.labelTransitionDuration})`);
        assert.ok(hasTransition(expanded.miniTransitionDuration),
          `expanded mini tick lost its transition (${expanded.miniTransitionDuration})`);

        await configureWindow("done", expanded.widthReports[0], 1);
        await win.webContents.executeJavaScript("new Promise(resolve => setTimeout(resolve, 350))");
        const settled = await measure();
        assert.equal(settled.markerSame, true);
        assert.equal(settled.labelOpacity, "1");
        assert.equal(settled.miniOpacity, "0");

        const collapsed = await applyAndMeasure("en", { ...payload, expanded: false });
        assert.equal(collapsed.markerSame, true);
        assert.ok(collapsed.markerClass.split(" ").includes("small"));
        assert.ok(hasTransition(collapsed.labelTransitionDuration),
          `collapsing lost the label transition (${collapsed.labelTransitionDuration})`);
        assert.ok(hasTransition(collapsed.miniTransitionDuration),
          `collapsing lost the mini tick transition (${collapsed.miniTransitionDuration})`);
        assert.equal(collapsed.widthReports.length, 2, "collapse does not report another width");
      } catch (error) {
        failures.push({ label, reason: error.message });
      } finally {
        await setReducedMotion(true);
      }
    }

    async function checkUnreadCase({ language, scale, name, iconUrl, side = "right", variant }) {
      const label = `unread-${variant}-${side}/${language}/${scale}`;
      const expected = expectedUnreadTooltip(language, name);
      const payload = { kind: "unread", agentName: name, iconUrl, side };
      try {
        await configureWindow("unread", null, scale);
        const metrics = await applyAndMeasure(language, payload, { resetReports: true, click: true });
        assert.equal(metrics.reducedMotion, true);
        assert.ok(Math.abs(metrics.cssZoom - scale) < 0.001, `zoom ${metrics.cssZoom} != ${scale}`);
        assert.ok(metrics.markerClass.split(" ").includes("marker-unread"), "missing marker-unread");
        assert.ok(metrics.markerClass.split(" ").includes("small"), "unread marker must stay collapsed");
        assert.equal(metrics.markerOffsetWidth, 26);
        assert.equal(metrics.markerOffsetHeight, 26);
        assert.equal(metrics.markerTitle, expected);
        assert.equal(metrics.markerAria, expected);
        assert.equal(metrics.opens, 1, "unread click opens dashboard");
        assert.equal(metrics.widthReports.length, 0, "unread never reports an expanded width");
        assertContained(metrics, label);
        if (iconUrl) {
          assert.ok(!metrics.markerClass.split(" ").includes("marker-no-icon"));
          assert.equal(metrics.imgSrc, iconUrl);
          assertRectInside(metrics.iconRect, metrics.shellRect, `${label} icon`);
          assertRectInside(metrics.imgRect, metrics.shellRect, `${label} image`);
          assert.equal(metrics.miniOpacity, "1");
          assert.ok(metrics.miniPath && metrics.miniPath.width > 0 && metrics.miniPath.height > 0,
            `${label}: mini bell path has no size`);
          assert.ok(metrics.miniPath.bboxWidth > 0 && metrics.miniPath.bboxHeight > 0,
            `${label}: mini bell path has no bbox`);
          assertMiniHaloInside(metrics, label);
        } else {
          assert.ok(metrics.markerClass.split(" ").includes("marker-no-icon"));
          assert.equal(metrics.iconRect, null);
          assertRectInside(metrics.soloBellRect, metrics.shellRect, `${label} solo bell`);
          assert.ok(metrics.soloBellPath && metrics.soloBellPath.width > 0 && metrics.soloBellPath.height > 0,
            `${label}: solo bell path has no size`);
          assert.ok(metrics.soloBellPath.bboxWidth > 0 && metrics.soloBellPath.bboxHeight > 0,
            `${label}: solo bell path has no bbox`);
        }
        if (side === "left") {
          const padLeft = metrics.markerRect.left - metrics.shellRect.left;
          const padRight = metrics.shellRect.right - metrics.markerRect.right;
          assert.ok(padRight <= padLeft + 0.5 && padRight <= 1.5,
            `left-side unread marker should hug the right edge (left=${padLeft}, right=${padRight})`);
        }
      } catch (error) {
        failures.push({ label, reason: error.message });
      }
    }

    for (const language of SUPPORTED_LANGS) {
      for (const scale of SCALES) {
        await checkAttentionCase(language, scale);
        await checkDoneCase({
          language, scale, name: "Codex", iconUrl: ICON_URL, variant: "icon",
        });
        await checkDoneCase({
          language, scale, name: "DeepSeek Harness", iconUrl: null, variant: "no-icon",
        });
        await checkDoneCase({
          language, scale, name: LONG_NAME, iconUrl: ICON_URL, variant: "long-name",
        });
        await checkUnreadCase({
          language, scale, name: "Codex", iconUrl: ICON_URL, variant: "icon",
        });
        await checkUnreadCase({
          language, scale, name: "", iconUrl: null, variant: "no-icon",
        });
      }
    }
    for (const scale of SCALES) {
      await checkLeftSide(scale);
      await checkUnreadCase({
        language: "en", scale, name: "Codex", iconUrl: ICON_URL, side: "left", variant: "icon",
      });
    }

    // No name falls back to the original tooltip.
    try {
      await configureWindow("attention", null, 1);
      await applyAndMeasure("en", { kind: "attention" }, { resetReports: true });
      await configureWindow("done", geometry.constants.STATUS_BADGE_DONE_MAX_WIDTH, 1);
      const payload = { kind: "done", agentName: "", iconUrl: null, expanded: true, side: "right" };
      const initial = await applyAndMeasure("en", payload, { resetReports: true });
      const reported = initial.widthReports[0];
      await configureWindow("done", reported, 1);
      const metrics = await measure();
      assert.equal(metrics.markerTitle, i18n.en.sessionStatusBadgeDoneTooltip);
      assert.equal(metrics.markerAria, i18n.en.sessionStatusBadgeDoneTooltip);
      assertContained(metrics, "no-name/en/1");
    } catch (error) {
      failures.push({ label: "no-name/en/1", reason: error.message });
    }
    await checkDirectCollapsedWithoutReducedMotion();

    assert.deepStrictEqual(failures, []);
    if (process.env.CLAWD_STATUS_BADGE_SCREENSHOT) {
      await configureWindow("attention", null, 1);
      await applyAndMeasure("en", { kind: "attention" });
      const image = await win.webContents.capturePage();
      fs.writeFileSync(process.env.CLAWD_STATUS_BADGE_SCREENSHOT, image.toPNG());
    }
    console.log(`Status badge layout: ${SUPPORTED_LANGS.length * SCALES.length * 7 + SCALES.length + 2} states passed`);
  } finally {
    if (win.webContents.debugger.isAttached()) win.webContents.debugger.detach();
    if (!win.isDestroyed()) win.destroy();
  }
}

main().then(() => app.quit()).catch((error) => {
  console.error(error.stack || error);
  app.exit(1);
});
