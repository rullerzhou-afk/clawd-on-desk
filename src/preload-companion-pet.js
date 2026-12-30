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
  click(payload) {
    ipcRenderer.send("companion:click", { kind: payload && payload.kind, side: payload && payload.side });
  },
});
