"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { app, BrowserWindow, ipcMain } = require("electron");
const loader = require("../../src/theme-loader");
const { collectRequiredAssetFiles } = require("../../src/theme-schema");
const { createRendererConfigChannel } = require("../../src/renderer-config-channel");
const { resolvePetOutfitPayload, resolvePetTintPayload, buildPetAccessoryPayload,
  buildPetMouthAccessoryPayload } = require("../../src/pet-customization-catalog");

async function run() {
  const src = path.join(__dirname, "../../src");
  loader.init(src, app.getPath("userData"));
  const theme = loader.loadTheme("clawd", { strict: true });
  const work = resolvePetOutfitPayload({ clawd: "work" }, theme);
  const none = resolvePetOutfitPayload({}, theme);
  const tint = resolvePetTintPayload("gold", theme);
  const config = loader.createThemeContext(theme).getRendererConfig();
  config.petOutfitPayload = work;
  config.petTintPayload = tint;
  config.accessorySlots = {
    themeId: "clawd", accessoryGeneration: 1,
    head: { supported: true, attachments: config.accessoryAttachments,
      payload: buildPetAccessoryPayload("cowboy-hat", theme) },
    mouth: { supported: true, attachments: config.mouthAccessoryAttachments,
      payload: buildPetMouthAccessoryPayload("cigarette", theme) },
  };
  createRendererConfigChannel({ ipcMain }).setPetConfig(config);
  const win = new BrowserWindow({ show: false, width: 240, height: 240,
    webPreferences: { preload: path.join(src, "preload.js"), backgroundThrottling: false } });
  const wc = win.webContents;
  const read = code => wc.executeJavaScript(code);
  const wait = condition => read(`new Promise((resolve, reject) => {
    const end = Date.now() + 5000;
    function poll() {
      if (${condition}) return resolve(true);
      if (Date.now() > end) return reject(new Error("Timed out: " + ${JSON.stringify(condition)}));
      setTimeout(poll, 15);
    }
    poll();
  })`);
  const errors = [];
  wc.on("console-message", (_event, details) => {
    if (details.level === "error") errors.push(details.message);
  });
  const eyes = 'clawdEl.contentDocument.getElementById("eyes-js").getAttribute("transform")';
  const pattern = 'clawdEl.contentDocument.querySelector("pattern")';
  try {
    await win.loadFile(path.join(src, "index.html"));
    await wait('currentDisplayedSvg === "clawd-idle-follow.svg" && !pendingNext');
    assert.equal(await read("clawdEl.style.filter"), "");
    assert.ok(await read(`!!${pattern}`));
    await wait('[...document.querySelectorAll(".clawd-accessory")].every(el => el.getBoundingClientRect().width > 0)');
    wc.send("eye-move", 3, -3);
    await wait(`${eyes} === "translate(0.5, -0.5)"`);
    assert.equal(await read('clawdEl.contentDocument.getElementById("body-js").getAttribute("transform")'),
      "translate(1, -1)");
    wc.send("pet-outfit-change", none);
    await wait(`!${pattern} && ${eyes} === "translate(3, -3)"`);
    assert.match(await read("clawdEl.style.filter"), /sepia/);
    wc.send("pet-outfit-change", work);
    wc.send("pet-outfit-change", work);
    await wait(`${eyes} === "translate(0.5, -0.5)"`);
    const files = collectRequiredAssetFiles(theme);
    assert.equal(files.length, 50);
    for (const file of files) {
      const mini = file.startsWith("clawd-mini-");
      wc.send("mini-mode-change", mini, "left");
      wc.send("state-change", file === "clawd-mini-idle.svg" ? "mini-idle" : "working", file);
      await wait(`currentDisplayedSvg === ${JSON.stringify(file)} && !pendingNext`);
      const result = await read(`(() => {
        const doc = clawdEl.contentDocument;
        if (!doc) return null;
        const patterns = doc.querySelectorAll("pattern");
        const p = patterns[0];
        return {
          count: patterns.length,
          painted: !!p && !!doc.querySelector('[fill="url(#' + p.id + ')"]'),
          tie: p?.querySelector('[fill="#C8323C"]')?.getAttribute("y"),
          skin: doc.querySelectorAll('[fill="#DE886D"]').length,
          frames: !!p?.querySelector('[fill="#15151A"]'),
        };
      })()`);
      const flat = ["clawd-error.svg", "clawd-sleeping.svg"].includes(file);
      assert.deepEqual(result, { count: 1, painted: true, tie: flat ? "14" : "11", skin: 1, frames: !flat }, file);
      if (file === "clawd-mini-idle.svg") {
        wc.send("eye-move", 3, 3);
        await wait(`${eyes} === "translate(-0.5, 0.25)"`);
      }
      if (file === "clawd-collapse-sleep.svg" || file === "clawd-wake.svg") {
        const aligned = await read(`(() => {
          const doc = clawdEl.contentDocument;
          const torso = doc.querySelector("rect.rest-torso, rect.torso-shape");
          const eyes = doc.querySelector(".rest-eye-l, .eye-shape");
          const animations = doc.getAnimations();
          for (const ms of [0, 100, 150, 500, 1000]) {
            for (const a of animations) { a.pause(); a.currentTime = ms; }
            const group = eyes.closest("[clip-path]");
            if (!group) return false;
            const m = torso.getCTM().inverse().multiply(group.getCTM());
            if (Math.max(Math.abs(m.e), Math.abs(m.f), Math.abs(m.a - 1), Math.abs(m.d - 1)) > 0.001) return false;
          }
          return true;
        })()`);
        assert.ok(aligned, file + " eye clip must follow the flattening torso");
      }
      if (file === "clawd-idle-look.svg") {
        const dx = await read(`(() => {
          const doc = clawdEl.contentDocument;
          const animation = doc.getAnimations().find(a => a.animationName === "eye-track");
          animation.pause();
          animation.currentTime = 1600;
          const torso = doc.querySelector("#torso").getCTM();
          const eye = doc.querySelector(".eyes-look").getCTM();
          return torso.inverse().multiply(eye).e;
        })()`);
        assert.ok(Math.abs(dx - 0.5) < 0.001, "authored gaze should reach the right lens edge");
      }
      if (file === "clawd-mini-crabwalk.svg") {
        const stray = await read(`(() => {
          const doc = clawdEl.contentDocument;
          const body = doc.getElementById("body-color-group");
          const pupils = [...doc.querySelectorAll("#eyes rect")];
          const lenses = ${JSON.stringify(work.lenses)};
          const animations = doc.getAnimations();
          const times = [0, 150, 300, 1000, 3400, 3600, 3800, 4050, 4300, 4550, 5250, 5300];
          const tol = 0.01;
          for (const ms of times) {
            for (const a of animations) { a.pause(); a.currentTime = ms; }
            for (let i = 0; i < pupils.length; i++) {
              const rect = pupils[i];
              const m = body.getCTM().inverse().multiply(rect.getCTM());
              const x = rect.x.baseVal.value;
              const y = rect.y.baseVal.value;
              const w = rect.width.baseVal.value;
              const h = rect.height.baseVal.value;
              const points = [[x, y], [x + w, y], [x, y + h], [x + w, y + h]]
                .map(([px, py]) => [m.a * px + m.c * py + m.e, m.b * px + m.d * py + m.f]);
              const left = Math.min(...points.map(p => p[0]));
              const top = Math.min(...points.map(p => p[1]));
              const right = Math.max(...points.map(p => p[0]));
              const bottom = Math.max(...points.map(p => p[1]));
              const [lx, ly, lw, lh] = lenses[i];
              if (left < lx - tol || top < ly - tol || right > lx + lw + tol || bottom > ly + lh + tol) {
                return { ms, pupil: i, box: [left, top, right, bottom], lens: lenses[i] };
              }
            }
          }
          return null;
        })()`);
        assert.equal(stray, null, "crabwalk pupils must stay inside the lenses");
      }
    }
    wc.send("state-change", "idle", "clawd-idle-follow.svg");
    await wait('currentDisplayedSvg === "clawd-idle-follow.svg" && !pendingNext');
    wc.send("theme-config", config);
    wc.send("state-change", "idle", "clawd-idle-follow.svg");
    await wait(`!!${pattern} && !pendingNext`);
    wc.send("pet-accessory-slots-change", {
      themeId: "clawd", accessoryGeneration: 2,
      payloads: { head: buildPetAccessoryPayload("none", theme), mouth: buildPetMouthAccessoryPayload("none", theme) },
    });
    wc.send("state-change", "attention", "clawd-happy.svg");
    wc.send("pet-outfit-change", none);
    await wait('currentDisplayedSvg === "clawd-happy.svg" && clawdEl.tagName === "IMG" && !pendingNext');
    wc.send("pet-outfit-change", work);
    await wait(`clawdEl.tagName === "OBJECT" && !!${pattern} && !pendingNext`);
    for (const width of [600, 960]) {
      win.setContentSize(width, 720);
      await win.loadFile(path.join(src, "settings.html"));
      const layout = await read(`(async () => {
        const c = window.ClawdSettingsCore;
        c.state.activeTab = "theme";
        c.state.snapshot = { lang: "en", petTint: { clawd: "gold" } };
        c.runtime.themeList = [{ id: "clawd", name: "Clawd", builtin: true, active: true,
          capabilities: ${JSON.stringify(theme._capabilities)} }];
        c.runtime.officialThemeList = [];
        c.runtime.officialThemeListFetched = true;
        c.runtime.petTintOptions = [{ id: "gold", labelKey: "tintGold" }];
        window.settingsAPI = { update: async (key, value) => {
          c.ops.applyChanges({ changes: { [key]: value }, snapshot: { ...c.state.snapshot, [key]: value } });
          return { status: "ok" };
        } };
        renderSidebar();
        renderContent();
        document.querySelector(".theme-customize-btn").click();
        const picker = document.querySelector(".pet-outfit-select");
        picker.scrollIntoView({ block: "center" });
        picker.querySelector("button").click();
        picker.querySelector('[data-lang="work"]').click();
        await new Promise(resolve => requestAnimationFrame(resolve));
        const box = picker.getBoundingClientRect();
        return [box.width > 0 && box.right <= innerWidth + 1,
          document.querySelector(".pet-tint-select button").disabled, c.state.snapshot.petOutfit?.clawd];
      })()`);
      assert.deepEqual(layout, [true, true, "work"]);
    }
    assert.deepEqual(errors, []);
  } finally {
    win.destroy();
  }
}

app.whenReady().then(run).then(() => app.quit(), error => {
  console.error(error);
  app.exit(1);
});
