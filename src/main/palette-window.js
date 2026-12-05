// Multi-display Command Palette window controller with Echoes on secondary displays,
// drag handoff, and inline streaming BYOK AI conversation thread.
const { BrowserWindow, ipcMain, screen } = require("electron");
const path = require("node:path");

const PALETTE_W = 720;

function frameOn(display, height) {
  const wa = display.workArea;
  const h = Math.round(height);
  let top = Math.round(wa.y + wa.height * 0.38);
  if (top + h > wa.y + wa.height) top = wa.y + wa.height - h;
  return { x: Math.round(wa.x + (wa.width - PALETTE_W) / 2), y: Math.max(wa.y, top), width: PALETTE_W, height: h };
}

class PaletteController {
  constructor(handlers) {
    this.handlers = handlers;
    this.win = null;
    this.echoes = [];
    this.echoDisplayMap = new Map();
    this.liveDisplayId = null;
    this.lastMirror = null;
    this.pendingOpen = null;
    this.openedAt = 0;
    this.pinned = false;
    this.dragged = false;
    this.programmaticMove = false;
    this.echoesDismissed = false;
    this.activeEchoDrag = null;
    this.sessionId = 0;
    this.askAbort = null;
    this.chatHistory = [];
    this._ipcBound = false;
  }

  bindIpc() {
    if (this._ipcBound) return;
    this._ipcBound = true;

    const isPaletteSender = (e) => Boolean(this.win && !this.win.isDestroyed() && e.sender === this.win.webContents);
    const isEchoSender = (e) => this.echoes.some((w) => !w.isDestroyed() && w.webContents === e.sender);

    ipcMain.handle("palette:search", (e, payload) => {
      if (!isPaletteSender(e)) return [];
      const q = typeof payload?.q === "string" ? payload.q.slice(0, 1000) : "";
      return this.handlers.search(q, Boolean(payload?.files));
    });
    ipcMain.handle("palette:run", (e, item, extra) => {
      if (!isPaletteSender(e)) throw new Error("Unauthorized IPC sender.");
      return this.handlers.runItem(item, extra);
    });
    ipcMain.handle("palette:copy", (e, text) => {
      if (!isPaletteSender(e)) return false;
      return this.handlers.copyText(text);
    });
    ipcMain.handle("palette:opened", (e) => {
      if (!isPaletteSender(e)) return null;
      const o = this.pendingOpen;
      this.pendingOpen = null;
      return o;
    });
    ipcMain.on("palette:open-external", (e, url) => {
      if (!isPaletteSender(e)) return;
      this.handlers.openExternal(url);
    });
    ipcMain.on("palette:open-settings", (e, tab) => {
      if (!isPaletteSender(e)) return;
      this.hide();
      this.handlers.openSettings(tab || "ai");
    });
    ipcMain.on("palette:hide", (e) => {
      if (!isPaletteSender(e)) return;
      this.hide();
    });
    ipcMain.on("palette:dismiss-echoes", (e) => {
      if (!isPaletteSender(e)) return;
      if (this.echoesDismissed) return;
      this.echoesDismissed = true;
      this._dropEchoes();
    });
    ipcMain.on("palette:claim-display", (e) => {
      if (!isEchoSender(e)) return;
      if (!this.win || this.win.isDestroyed()) return;
      const targetId = this.echoDisplayMap.get(e.sender.id);
      this.echoesDismissed = true;
      this._dropEchoes();
      if (targetId != null) {
        const d = screen.getAllDisplays().find((x) => x.id === targetId);
        if (d) {
          this.liveDisplayId = d.id;
          this.dragged = false;
          this._setBoundsSafe(frameOn(d, this.win.getBounds().height));
        }
      }
      this.win.show();
      this.win.webContents.focus();
    });
    ipcMain.on("palette:echo-drag-start", (e) => {
      if (!this.win || this.win.isDestroyed()) return;
      const echoWin = this.echoes.find((w) => !w.isDestroyed() && w.webContents.id === e.sender.id);
      if (!echoWin) return;
      this.activeEchoDrag = { echoWin, startBounds: echoWin.getBounds() };
      this.echoesDismissed = true;
      this.win.hide();
      for (const w of this.echoes) if (w !== echoWin && !w.isDestroyed()) w.hide();
    });
    ipcMain.on("palette:echo-drag-move", (e, { dx = 0, dy = 0 } = {}) => {
      if (!this.activeEchoDrag || this.activeEchoDrag.echoWin.isDestroyed() || this.activeEchoDrag.echoWin.webContents.id !== e.sender.id) {
        return;
      }
      const b = this.activeEchoDrag.startBounds;
      this.activeEchoDrag.echoWin.setBounds({
        x: Math.round(b.x + Number(dx || 0)),
        y: Math.round(b.y + Number(dy || 0)),
        width: b.width,
        height: b.height,
      });
    });
    ipcMain.on("palette:echo-drag-end", (e, { dx = 0, dy = 0, dragged = false } = {}) => {
      if (!this.activeEchoDrag || this.activeEchoDrag.echoWin.webContents.id !== e.sender.id) return;
      const { echoWin, startBounds } = this.activeEchoDrag;
      this.activeEchoDrag = null;
      if (!this.win || this.win.isDestroyed()) {
        if (!echoWin.isDestroyed()) echoWin.hide();
        return;
      }
      const finalBounds = {
        x: Math.round(startBounds.x + Number(dx || 0)),
        y: Math.round(startBounds.y + Number(dy || 0)),
        width: PALETTE_W,
        height: this.win.getBounds().height || startBounds.height,
      };
      const matched = screen.getDisplayMatching(finalBounds);
      if (matched) this.liveDisplayId = matched.id;
      this.dragged = Boolean(dragged);
      this._setBoundsSafe(finalBounds);
      this.win.show();
      this.win.webContents.focus();
      if (!echoWin.isDestroyed()) echoWin.hide();
    });
    ipcMain.on("palette:resize", (e, height) => {
      if (!this.win || this.win.isDestroyed() || e.sender !== this.win.webContents) return;
      const b = this.win.getBounds();
      const live = screen.getAllDisplays().find((d) => d.id === this.liveDisplayId) || screen.getDisplayMatching(b);
      const h = Math.max(70, Math.min(Math.round(Number(height) || 0), Math.round(live.workArea.height * 0.75)));
      if (h !== b.height) {
        if (this.dragged) {
          const wa = live.workArea;
          let y = b.y;
          if (y + h > wa.y + wa.height) y = Math.max(wa.y, wa.y + wa.height - h);
          this._setBoundsSafe({ x: b.x, y, width: PALETTE_W, height: h });
        } else {
          this._setBoundsSafe(frameOn(live, h));
          this._refreshEchoes();
        }
      }
    });
    ipcMain.on("palette:mirror", (e, state) => {
      if (!this.win || this.win.isDestroyed() || e.sender !== this.win.webContents) return;
      this.lastMirror = state;
      if (this.echoesDismissed) return;
      for (const echo of this.echoes) if (!echo.isDestroyed() && echo.isVisible()) echo.webContents.send("palette:mirror", state);
    });
  }

  _setBoundsSafe(bounds) {
    if (!this.win || this.win.isDestroyed()) return;
    this.programmaticMove = true;
    try {
      this.win.setBounds(bounds);
    } finally {
      setTimeout(() => {
        this.programmaticMove = false;
      }, 30);
    }
  }

  _lockNavigation(win) {
    const allowedFile = path.resolve(__dirname, "../renderer/palette.html");
    const isAllowed = (url) => {
      try {
        const u = new URL(url);
        return u.protocol === "file:" && decodeURIComponent(u.pathname) === allowedFile;
      } catch {
        return false;
      }
    };
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event, url) => {
      if (!isAllowed(url)) event.preventDefault();
    });
    win.webContents.on("will-attach-webview", (event) => event.preventDefault());
  }

  ensure() {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const w = new BrowserWindow({
      width: PALETTE_W,
      height: 110,
      frame: false,
      transparent: true,
      resizable: false,
      movable: true,
      skipTaskbar: true,
      alwaysOnTop: true,
      type: "panel",
      show: false,
      hasShadow: false,
      webPreferences: {
        preload: path.resolve(__dirname, "../renderer/preload-palette.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    this._lockNavigation(w);
    w.setAlwaysOnTop(true, "pop-up-menu");
    w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    w.on("move", () => {
      if (this.programmaticMove || !this.win || this.win.isDestroyed() || !this.win.isVisible()) return;
      this.dragged = true;
      const d = screen.getDisplayMatching(this.win.getBounds());
      if (d) this.liveDisplayId = d.id;
      if (!this.echoesDismissed) {
        this.echoesDismissed = true;
        this._dropEchoes();
      }
    });
    w.on("blur", () => {
      if (this.pinned || this.dragged || this.activeEchoDrag) return;
      if (Date.now() - this.openedAt < 350) return;
      this.hide();
    });
    w.loadFile(path.resolve(__dirname, "../renderer/palette.html"));
    this.win = w;
    return w;
  }

  _makeEcho() {
    const e = new BrowserWindow({
      width: PALETTE_W,
      height: 110,
      frame: false,
      transparent: true,
      resizable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      type: "panel",
      focusable: false,
      show: false,
      hasShadow: false,
      webPreferences: {
        preload: path.resolve(__dirname, "../renderer/preload-palette.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    e.setAlwaysOnTop(true, "pop-up-menu");
    e.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    e.setIgnoreMouseEvents(false);
    this._lockNavigation(e);
    e.loadFile(path.resolve(__dirname, "../renderer/palette.html"), { query: { mirror: "1" } });
    e.webContents.on("did-finish-load", () => {
      if (this.lastMirror && !this.echoesDismissed) e.webContents.send("palette:mirror", this.lastMirror);
    });
    return e;
  }

  _refreshEchoes() {
    if (this.echoesDismissed || !this.win || this.win.isDestroyed() || !this.win.isVisible()) return;
    const others = screen.getAllDisplays().filter((d) => d.id !== this.liveDisplayId);
    this.echoes = this.echoes.filter((e) => !e.isDestroyed());
    while (this.echoes.length > others.length) {
      const old = this.echoes.pop();
      this.echoDisplayMap.delete(old.webContents.id);
      old.destroy();
    }
    while (this.echoes.length < others.length) this.echoes.push(this._makeEcho());
    const height = this.win.getBounds().height;
    others.forEach((d, i) => {
      const e = this.echoes[i];
      this.echoDisplayMap.set(e.webContents.id, d.id);
      e.setBounds(frameOn(d, height));
      if (this.lastMirror && !e.webContents.isLoading()) e.webContents.send("palette:mirror", this.lastMirror);
      if (!e.isVisible()) e.showInactive();
    });
  }

  _dropEchoes() {
    for (const e of this.echoes) if (!e.isDestroyed()) e.hide();
  }

  isVisible() {
    return Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible());
  }

  open(opts = {}) {
    const w = this.ensure();
    this.openedAt = Date.now();
    this.sessionId++;
    this.askAbort?.abort();
    this.askAbort = null;
    this.chatHistory = [];
    this.pinned = opts.mode === "snip" || opts.mode === "answer";
    this.dragged = false;
    this.echoesDismissed = false;
    this.activeEchoDrag = null;
    const live = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    this.liveDisplayId = live.id;
    this._setBoundsSafe(frameOn(live, Math.max(w.getBounds().height || 110, 100)));
    this.lastMirror = null;
    const payload = { ...opts, aiConfigured: Boolean(this.handlers.isAiConfigured?.()) };
    this.pendingOpen = payload;
    if (!w.webContents.isLoading()) {
      this.pendingOpen = null;
      w.webContents.send("palette:open", payload);
    }
    w.show();
    setTimeout(() => this._refreshEchoes(), 50);
  }

  toggle() {
    if (this.isVisible()) this.hide();
    else this.open();
  }

  hide() {
    if (!this.win || this.win.isDestroyed()) return;
    if (!this.win.isVisible() && !this.activeEchoDrag) return;
    this.sessionId++;
    this.askAbort?.abort();
    this.askAbort = null;
    this.chatHistory = [];
    this.pinned = false;
    this.dragged = false;
    this.echoesDismissed = false;
    this.activeEchoDrag = null;
    this._dropEchoes();
    this.win.hide();
  }

  sendAnswer(payload) {
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send("palette:answer", payload);
  }

  destroy() {
    this.askAbort?.abort();
    for (const e of this.echoes) if (!e.isDestroyed()) e.destroy();
    this.echoes = [];
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }
}

module.exports = { PaletteController };
