"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("companionPet", {
  onVisual(callback) {
    ipcRenderer.on("companion:visual", (_event, visual) => callback(visual));
  },
  drag(phase, x, y) {
    ipcRenderer.send("companion:drag", phase, { x, y });
  },
});
