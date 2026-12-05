// Narrow contextBridge preload for Command Palette and HUD windows.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("opensenses", {
  search: (q) => ipcRenderer.invoke("palette:search", q),
  run: (item, extra) => ipcRenderer.invoke("palette:run", item, extra),
  copy: (text) => ipcRenderer.invoke("palette:copy", text),
  opened: () => ipcRenderer.invoke("palette:opened"),
  resize: (height) => ipcRenderer.send("palette:resize", height),
  hide: () => ipcRenderer.send("palette:hide"),
  mirror: (state) => ipcRenderer.send("palette:mirror", state),
  dismissEchoes: () => ipcRenderer.send("palette:dismiss-echoes"),
  claimDisplay: () => ipcRenderer.send("palette:claim-display"),
  echoDragStart: () => ipcRenderer.send("palette:echo-drag-start"),
  echoDragMove: (dx, dy) => ipcRenderer.send("palette:echo-drag-move", { dx, dy }),
  echoDragEnd: (dx, dy, dragged) => ipcRenderer.send("palette:echo-drag-end", { dx, dy, dragged }),
  openExternal: (url) => ipcRenderer.send("palette:open-external", url),
  openSettings: (tab) => ipcRenderer.send("palette:open-settings", tab),
  on: (channel, cb) => {
    const allowed = ["palette:open", "palette:answer", "palette:mirror", "hud:state"];
    if (!allowed.includes(channel)) return;
    ipcRenderer.on(channel, (_e, payload) => cb(payload));
  },
});
