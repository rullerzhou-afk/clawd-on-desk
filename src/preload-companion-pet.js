"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("companionPet", {
  onVisual(callback) {
    ipcRenderer.on("companion:visual", (_event, visual) => callback(visual));
  },
  drag(phase, x, y) {
    ipcRenderer.send("companion:drag", phase, { x, y });
  },
  setHit(onBody) {
    ipcRenderer.send("companion:hit", !!onBody);
  },
  onPointer(callback) {
    ipcRenderer.on("companion:pointer", (_event, pointer) => callback(pointer));
  },
  onEye(callback) {
    ipcRenderer.on("companion:eye", (_event, dx, dy) => callback(dx, dy));
  },
  onMiniClip(callback) {
    ipcRenderer.on("companion:mini-clip", (_event, clip) => callback(clip));
  },
  onMiniMode(callback) {
    ipcRenderer.on("companion:mini-mode-change", (_event, enabled, edge) => callback(enabled, edge));
  },
  click(payload) {
    ipcRenderer.send("companion:click", { kind: payload && payload.kind, side: payload && payload.side });
  },
});
