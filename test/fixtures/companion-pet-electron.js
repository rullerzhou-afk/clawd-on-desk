"use strict";

const { app, BrowserWindow, nativeTheme } = require("electron");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const root = path.resolve(__dirname, "../..");
app.setPath("userData", process.env.CLAWD_COMPANION_RENDER_PROFILE);

// Chromium paints an opaque backdrop behind an embedded SVG document whose color scheme
// differs from its page's, which only shows while the system is in dark mode (#1550).
nativeTheme.themeSource = "dark";

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 200, height: 200, frame: false, transparent: true,
    webPreferences: { preload: path.join(root, "src/preload-companion-pet.js"), sandbox: true, contextIsolation: true } });
  await win.loadFile(path.join(root, "src/companion-pet.html"));

  async function render(asset, object, paused, ready) {
    win.webContents.send("companion:visual", { url: pathToFileURL(path.join(root, asset)).href,
      object, paused, left: 0, top: 0, width: 1, height: 1 });
    for (let attempt = 0; attempt < 160; attempt++) {
      if (await win.webContents.executeJavaScript(ready)) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw Error("Companion asset did not render: " + asset);
  }

  // Electron treats a trusted local SVG <object> as a frame for CSP purposes.
  // It is rendered first, so that no earlier visual can be mistaken for it in the capture below.
  await render("themes/cloudling/assets/cloudling-thinking.svg", true, false,
    "document.querySelector('object')?.contentDocument?.getElementById('cloud-group') != null");

  let corner;
  let center;
  for (let attempt = 0; attempt < 160 && !center; attempt++) {
    const image = await win.webContents.capturePage(undefined, { stayHidden: true });
    const { width, height } = image.getSize();
    const bitmap = image.toBitmap();
    const alphaAt = (x, y) => bitmap[(Math.floor(y * height) * width + Math.floor(x * width)) * 4 + 3];
    corner = alphaAt(0.02, 0.02);
    center = alphaAt(0.5, 0.5);
    if (!center) await new Promise(resolve => setTimeout(resolve, 25));
  }
  if (!center) throw Error("The companion was never painted");
  if (corner !== 0) throw Error("The companion has an opaque background in dark mode");

  await render("themes/cloudling/assets/cloudling-idle.svg", false, true, "document.querySelector('canvas')?.width > 0");
  win.destroy();
  app.exit(0);
}).catch(err => { console.error(err); app.exit(1); });
