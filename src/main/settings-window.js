// Local Settings & First-Run Onboarding window controller.
const { BrowserWindow, ipcMain, shell } = require("electron");
const path = require("node:path");

class SettingsWindow {
  constructor(handlers) {
    this.handlers = handlers;
    this.win = null;
    this._ipcBound = false;
  }

  bindIpc() {
    if (this._ipcBound) return;
    this._ipcBound = true;

    const assertSender = (e) => {
      if (!this.win || this.win.isDestroyed() || e.sender !== this.win.webContents) {
        throw new Error("Unauthorized settings IPC sender.");
      }
    };

    ipcMain.handle("settings:get-state", (e) => (assertSender(e), this.handlers.getState()));
    ipcMain.handle("settings:update", (e, patch) => (assertSender(e), this.handlers.updateSettings(patch)));
    ipcMain.handle("settings:request-permission", (e, kind) => (assertSender(e), this.handlers.requestPermission(kind)));
    ipcMain.handle("settings:refresh-permissions", (e) => (assertSender(e), this.handlers.refreshPermissions()));
    ipcMain.handle("settings:model-download", (e) => (assertSender(e), this.handlers.downloadModel()));
    ipcMain.handle("settings:model-cancel", (e) => (assertSender(e), this.handlers.cancelModelDownload()));
    ipcMain.handle("settings:dict-list", (e) => (assertSender(e), this.handlers.dictList()));
    ipcMain.handle("settings:dict-upsert", (e, entry) => (assertSender(e), this.handlers.dictUpsert(entry)));
    ipcMain.handle("settings:dict-remove", (e, id) => (assertSender(e), this.handlers.dictRemove(id)));
    ipcMain.handle("settings:secret-set", (e, { key, value }) => (assertSender(e), this.handlers.setSecret(key, value)));
    ipcMain.handle("settings:ai-test", (e) => (assertSender(e), this.handlers.testAi()));
    ipcMain.handle("settings:retention-sweep", (e) => (assertSender(e), this.handlers.retentionSweep()));
    ipcMain.handle("settings:mcp-config", (e) => (assertSender(e), this.handlers.getMcpConfig()));
    ipcMain.handle("settings:camera-list", (e) => (assertSender(e), this.handlers.cameraList()));
    ipcMain.handle("settings:camera-preview", (e, deviceId) => (assertSender(e), this.handlers.cameraPreview(deviceId)));
    ipcMain.handle("settings:camera-recent", (e, limit) => (assertSender(e), this.handlers.cameraRecent(limit)));
    ipcMain.handle("settings:copy-text", (e, text) => (assertSender(e), this.handlers.copyText(text)));
    ipcMain.handle("settings:open-folder", (e, which) => (assertSender(e), this.handlers.openFolder(which)));
    ipcMain.handle("settings:open-log", (e, which) => (assertSender(e), this.handlers.openLog(which)));
    ipcMain.handle("settings:read-log", (e, { which, lines }) => (assertSender(e), this.handlers.readLog(which, lines)));
    ipcMain.handle("settings:ear-recent", (e, limit) => (assertSender(e), this.handlers.earRecent(limit)));
    ipcMain.handle("settings:ear-restart", (e) => (assertSender(e), this.handlers.earRestart()));
    ipcMain.handle("settings:reveal-app", (e) => (assertSender(e), this.handlers.revealApp()));
    ipcMain.handle("settings:restart-app", (e) => (assertSender(e), this.handlers.restartApp()));
    ipcMain.on("settings:open-external", (e, url) => {
      if (!this.win || this.win.isDestroyed() || e.sender !== this.win.webContents) return;
      if (typeof url === "string" && /^https?:\/\//i.test(url)) void shell.openExternal(url);
    });
  }

  open(tab = "general") {
    if (this.win && !this.win.isDestroyed()) {
      if (this.win.isMinimized()) this.win.restore();
      this.win.show();
      this.win.focus();
      this.win.webContents.send("settings:tab", tab);
      return;
    }
    const allowedFile = path.resolve(__dirname, "../renderer/settings.html");
    const w = new BrowserWindow({
      width: 820,
      height: 660,
      minWidth: 680,
      minHeight: 520,
      title: "OpenSenses Settings",
      titleBarStyle: "hiddenInset",
      backgroundColor: "#14161a",
      show: false,
      webPreferences: {
        preload: path.resolve(__dirname, "../renderer/preload-settings.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    w.webContents.on("will-navigate", (event, url) => {
      try {
        const u = new URL(url);
        if (u.protocol === "file:" && decodeURIComponent(u.pathname) === allowedFile) return;
      } catch {}
      event.preventDefault();
    });
    w.webContents.on("will-attach-webview", (event) => event.preventDefault());
    w.once("ready-to-show", () => {
      w.show();
      w.focus();
    });
    w.on("focus", () => {
      this.handlers.onFocus?.();
    });
    w.on("closed", () => {
      this.win = null;
    });
    w.loadFile(path.resolve(__dirname, "../renderer/settings.html"), { query: { tab } });
    this.win = w;
  }

  notify(channel, payload) {
    if (this.win && !this.win.isDestroyed() && !this.win.webContents.isLoading()) {
      this.win.webContents.send(channel, payload);
    }
  }

  destroy() {
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }
}

module.exports = { SettingsWindow };
