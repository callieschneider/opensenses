// Narrow contextBridge preload for the local Settings & Onboarding window.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("opensensesSettings", {
  getState: () => ipcRenderer.invoke("settings:get-state"),
  update: (patch) => ipcRenderer.invoke("settings:update", patch),
  requestPermission: (kind) => ipcRenderer.invoke("settings:request-permission", kind),
  resetAccessibility: () => ipcRenderer.invoke("settings:reset-accessibility"),
  refreshPermissions: () => ipcRenderer.invoke("settings:refresh-permissions"),
  setHotkeyCapture: (id) => ipcRenderer.invoke("settings:hotkey-capture", id),
  downloadModel: () => ipcRenderer.invoke("settings:model-download"),
  cancelModelDownload: () => ipcRenderer.invoke("settings:model-cancel"),
  dictList: () => ipcRenderer.invoke("settings:dict-list"),
  dictUpsert: (entry) => ipcRenderer.invoke("settings:dict-upsert", entry),
  dictRemove: (id) => ipcRenderer.invoke("settings:dict-remove", id),
  setSecret: (key, value) => ipcRenderer.invoke("settings:secret-set", { key, value }),
  testAi: () => ipcRenderer.invoke("settings:ai-test"),
  retentionSweep: () => ipcRenderer.invoke("settings:retention-sweep"),
  getMcpConfig: () => ipcRenderer.invoke("settings:mcp-config"),
  cameraList: () => ipcRenderer.invoke("settings:camera-list"),
  cameraPreview: (deviceId) => ipcRenderer.invoke("settings:camera-preview", deviceId),
  cameraRecent: (limit) => ipcRenderer.invoke("settings:camera-recent", limit),
  copyText: (text) => ipcRenderer.invoke("settings:copy-text", text),
  openFolder: (which) => ipcRenderer.invoke("settings:open-folder", which),
  openLog: (which) => ipcRenderer.invoke("settings:open-log", which),
  readLog: (which, lines) => ipcRenderer.invoke("settings:read-log", { which, lines }),
  earRecent: (limit) => ipcRenderer.invoke("settings:ear-recent", limit),
  earRestart: () => ipcRenderer.invoke("settings:ear-restart"),
  revealApp: () => ipcRenderer.invoke("settings:reveal-app"),
  restartApp: () => ipcRenderer.invoke("settings:restart-app"),
  openExternal: (url) => ipcRenderer.send("settings:open-external", url),
  on: (channel, cb) => {
    const allowed = [
      "settings:model-progress",
      "settings:tab",
      "settings:hotkeys-updated",
      "settings:permissions-updated",
      "settings:ear-updated",
      "settings:hotkey-captured",
    ];
    if (!allowed.includes(channel)) return;
    ipcRenderer.on(channel, (_e, payload) => cb(payload));
  },
});
