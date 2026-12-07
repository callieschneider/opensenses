// Local Settings & First-Run Onboarding window controller.
const { BrowserWindow, ipcMain, shell } = require("electron");
const path = require("node:path");

class SettingsWindow {
  constructor(handlers) {
    this.handlers = handlers;
    this.win = null;
    this._ipcBound = false;
    this._capturingHotkeyId = null;
  }

  _inputToAccelerator(input) {
    if (input.type !== "keyDown") return null;
    if (input.key === "Escape") return { cancelled: true };
    const bareMods = new Set(["Meta", "Control", "Alt", "Shift", "CapsLock", "Dead", "Unidentified", "Process"]);
    const mods = [];
    if (input.control) mods.push("Control");
    if (input.alt) mods.push("Option");
    if (input.shift) mods.push("Shift");
    if (input.meta) mods.push("Command");
    if (bareMods.has(input.key)) {
      return { preview: mods.join("+") };
    }
    const code = input.code || "";
    let key = "";
    if (code === "Space" || input.key === " ") key = "Space";
    else if (/^Key([A-Z])$/.test(code)) key = code.slice(3);
    else if (/^Digit([0-9])$/.test(code)) key = code.slice(5);
    else if (/^F([1-9]|1[0-9])$/.test(code)) key = code;
    else if (/^F([1-9]|1[0-9])$/.test(input.key || "")) key = input.key;
    else if (code === "Slash") key = "/";
    else if (code === "Period") key = ".";
    else if (code === "Comma") key = ",";
    else if (code === "Semicolon") key = ";";
    else if (code === "Enter") key = "Return";
    else if (code === "Tab") key = "Tab";
    if (!key) return null;
    if (!/^F\d+$/.test(key) && mods.length === 0) return { needsModifier: true };
    return { accelerator: [...mods, key].join("+") };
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
    ipcMain.handle("settings:reset-accessibility", (e) => (assertSender(e), this.handlers.resetAccessibility()));
    ipcMain.handle("settings:refresh-permissions", (e) => (assertSender(e), this.handlers.refreshPermissions()));
    ipcMain.handle("settings:hotkey-capture", (e, id) => {
      assertSender(e);
      this._capturingHotkeyId = typeof id === "string" && id ? id : null;
      return { capturing: this._capturingHotkeyId };
    });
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
    w.webContents.on("before-input-event", (event, input) => {
      if (!this._capturingHotkeyId) return;
      if (input.type !== "keyDown") return;
      const res = this._inputToAccelerator(input);
      if (!res) return;
      event.preventDefault();
      const targetId = this._capturingHotkeyId;
      if (res.cancelled) {
        this._capturingHotkeyId = null;
        this.notify("settings:hotkey-captured", { id: targetId, cancelled: true });
      } else if (res.preview) {
        this.notify("settings:hotkey-captured", { id: targetId, preview: res.preview });
      } else if (res.needsModifier) {
        this.notify("settings:hotkey-captured", { id: targetId, needsModifier: true });
      } else if (res.accelerator) {
        this._capturingHotkeyId = null;
        this.notify("settings:hotkey-captured", { id: targetId, accelerator: res.accelerator });
      }
    });
    w.once("ready-to-show", () => {
      w.show();
      w.focus();
    });
    w.on("blur", () => {
      if (this._capturingHotkeyId) {
        const targetId = this._capturingHotkeyId;
        this._capturingHotkeyId = null;
        this.notify("settings:hotkey-captured", { id: targetId, cancelled: true });
      }
    });
    w.on("focus", () => {
      this.handlers.onFocus?.();
    });
    w.on("closed", () => {
      this._capturingHotkeyId = null;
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
