"use strict";

const { app, BrowserWindow } = require("electron");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const root = path.resolve(__dirname, "../..");
app.setPath("userData", process.env.CLAWD_COMPANION_RENDER_PROFILE);

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 200, height: 200, transparent: true,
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

  await render("themes/cloudling/assets/cloudling-idle.svg", false, true, "document.querySelector('canvas')?.width > 0");
  // Electron treats a trusted local SVG <object> as a frame for CSP purposes.
  await render("themes/cloudling/assets/cloudling-typing.svg", true, false,
    "document.querySelector('object')?.contentDocument?.getElementById('cloud-group') != null");
  win.destroy();
  app.exit(0);
}).catch(err => { console.error(err); app.exit(1); });
