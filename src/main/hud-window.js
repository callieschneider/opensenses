// Non-focusable top-center status HUD pill displayed on the cursor's screen.
const { BrowserWindow, screen } = require("electron");
const path = require("node:path");

class HudWindow {
  constructor() {
    this.win = null;
    this.timer = null;
  }

  _ensure() {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const w = new BrowserWindow({
      width: 560,
      height: 44,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      show: false,
      webPreferences: {
        preload: path.resolve(__dirname, "../renderer/preload-palette.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    w.setAlwaysOnTop(true, "screen-saver");
    w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    w.setIgnoreMouseEvents(true);
    const allowedFile = path.resolve(__dirname, "../renderer/hud.html");
    w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    w.webContents.on("will-navigate", (event, url) => {
      try {
        const u = new URL(url);
        if (u.protocol === "file:" && decodeURIComponent(u.pathname) === allowedFile) return;
      } catch {}
      event.preventDefault();
    });
    w.webContents.on("will-attach-webview", (event) => event.preventDefault());
    w.loadFile(allowedFile);
    this.win = w;
    return w;
  }

  show(tone, label, hideAfterMs = 0, onExpire = null) {
    const w = this._ensure();
    const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    w.setBounds({ x: Math.round(d.x + d.width / 2 - 280), y: Math.round(d.y + 8), width: 560, height: 44 });
    const send = () => w.webContents.send("hud:state", { tone, label });
    if (w.webContents.isLoading()) w.webContents.once("did-finish-load", send);
    else send();
    w.showInactive();
    clearTimeout(this.timer);
    if (hideAfterMs > 0) {
      this.timer = setTimeout(() => {
        if (!onExpire || !onExpire()) this.hide();
      }, hideAfterMs);
    }
  }

  hide() {
    clearTimeout(this.timer);
    if (this.win && !this.win.isDestroyed()) this.win.hide();
  }

  destroy() {
    clearTimeout(this.timer);
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }
}

module.exports = { HudWindow };
