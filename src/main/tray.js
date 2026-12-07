// macOS menu bar tray for OpenSenses.
const { Tray, Menu, nativeImage, clipboard, app } = require("electron");
const path = require("node:path");

const STATUS_LABELS = {
  idle: "Ready",
  listening: "Dictating…",
  processing: "Transcribing…",
  meeting: "Recording meeting…",
  error: "Error",
};

function truncate(text, max = 52) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

class SensesTray {
  constructor(handlers) {
    this.handlers = handlers;
    this.tray = null;
    this.state = "idle";
    this.icons = {};
    this.recentDictations = [];
    this.failedDictations = [];
    this.retryingId = null;
    this.hotkeys = {};
    this.meetingActive = false;
    this.earEnabled = false;
    this.cameraEnabled = false;
    this.cameraCount = 0;
    this.cameraList = [];
    this.wakeEnabled = false;
    this.wakePhrase = "hey computer";
    this.dictationHud = true;
    this.handsFree = true;
    this.modelReady = false;
    this.mcpEnabled = true;
  }

  loadIcons() {
    const dir = path.resolve(__dirname, "../../assets/icons");
    for (const name of ["idle", "listening", "processing", "meeting", "error"]) {
      const p2x = path.join(dir, `tray-${name}@2x.png`);
      const p1x = path.join(dir, `tray-${name}.png`);
      let img = nativeImage.createFromPath(p2x);
      if (img.isEmpty()) img = nativeImage.createFromPath(p1x);
      if (!img.isEmpty()) {
        img = img.resize({ width: 18, height: 18 });
        if (name === "idle") img.setTemplateImage(true);
        this.icons[name] = img;
      }
    }
  }

  start() {
    if (this.tray) return;
    this.loadIcons();
    this.tray = new Tray(this.icons.idle || nativeImage.createEmpty());
    this.tray.setToolTip("OpenSenses");
    this.tray.on("mouse-down", () => this.handlers.refreshCameras?.());
    this.refreshMenu();
  }

  setState(next) {
    if (!this.tray) return;
    const s = STATUS_LABELS[next] ? next : "idle";
    this.state = s;
    if (this.icons[s]) this.tray.setImage(this.icons[s]);
    this.tray.setToolTip(`OpenSenses · ${STATUS_LABELS[s]}`);
    this.refreshMenu();
  }

  setHistory({ recent, failed } = {}) {
    if (Array.isArray(recent)) {
      this.recentDictations = recent
        .map((r) => (typeof r === "string" ? r : r?.text || ""))
        .map((t) => String(t).trim())
        .filter(Boolean)
        .slice(0, 8);
    }
    if (Array.isArray(failed)) {
      this.failedDictations = failed.slice(0, 8);
    }
    this.refreshMenu();
  }

  setRetrying(id) {
    this.retryingId = id || null;
    this.refreshMenu();
  }

  addDictation(text) {
    const clean = String(text || "").trim();
    if (!clean) return;
    this.recentDictations = [clean, ...this.recentDictations.filter((t) => t !== clean)].slice(0, 8);
    this.refreshMenu();
  }

  updateMeta(meta = {}) {
    if (meta.hotkeys) this.hotkeys = meta.hotkeys;
    if (typeof meta.meetingActive === "boolean") this.meetingActive = meta.meetingActive;
    if (typeof meta.earEnabled === "boolean") this.earEnabled = meta.earEnabled;
    if (typeof meta.cameraEnabled === "boolean") this.cameraEnabled = meta.cameraEnabled;
    if (typeof meta.cameraCount === "number") this.cameraCount = meta.cameraCount;
    if (Array.isArray(meta.cameraList)) this.cameraList = meta.cameraList;
    if (typeof meta.wakeEnabled === "boolean") this.wakeEnabled = meta.wakeEnabled;
    if (typeof meta.wakePhrase === "string") this.wakePhrase = meta.wakePhrase;
    if (typeof meta.dictationHud === "boolean") this.dictationHud = meta.dictationHud;
    if (typeof meta.handsFree === "boolean") this.handsFree = meta.handsFree;
    if (typeof meta.modelReady === "boolean") this.modelReady = meta.modelReady;
    if (typeof meta.mcpEnabled === "boolean") this.mcpEnabled = meta.mcpEnabled;
    this.refreshMenu();
  }

  fmtKey(id) {
    const k = this.hotkeys?.[id];
    if (!k) return "";
    return ` (${k.replace(/Command/g, "⌘").replace(/Option/g, "⌥").replace(/Control/g, "⌃").replace(/Shift/g, "⇧").replace(/\+/g, "")})`;
  }

  refreshMenu() {
    if (!this.tray) return;
    const h = this.handlers;
    const items = [
      { label: `OpenSenses · ${this.modelReady ? STATUS_LABELS[this.state] : "Model download needed"}`, enabled: false },
      { type: "separator" },
      { label: `Dictate${this.fmtKey("dictate")}`, enabled: this.modelReady, click: () => h.dictate() },
      { label: `Command Palette${this.fmtKey("palette")}`, click: () => h.palette() },
      { label: `Snip Screen${this.fmtKey("snip")}`, click: () => h.snip() },
      { type: "separator" },
      {
        label: this.meetingActive ? "Stop Meeting Recording" : "Record a Meeting",
        enabled: this.meetingActive || this.modelReady,
        click: () => (this.meetingActive ? h.meetingStop() : h.meetingStart()),
      },
      {
        label: "Shared Ear (Ambient Listening)",
        type: "checkbox",
        enabled: this.modelReady,
        checked: this.earEnabled,
        click: (mi) => h.toggleEar(Boolean(mi.checked)),
      },
      {
        label: `Cameras (Agent Eyes) · ${this.cameraEnabled ? `On (${this.cameraCount})` : "Off"}`,
        submenu: [
          {
            label: "Allow Agents to Use Cameras",
            type: "checkbox",
            checked: this.cameraEnabled,
            click: (mi) => h.toggleCamera?.(Boolean(mi.checked)),
          },
          { type: "separator" },
          ...(this.cameraList.length
            ? this.cameraList.map((cam) => ({
                label: `${cam.deviceName} (${cam.alias})${cam.online ? "" : " · offline"}`,
                type: "checkbox",
                checked: Boolean(cam.enabled),
                click: (mi) => h.toggleCameraDevice?.(cam, Boolean(mi.checked)),
              }))
            : [{ label: "No cameras detected", enabled: false }]),
          { type: "separator" },
          { label: "Open Camera Captures Folder", click: () => h.openCameraCaptures?.() },
          { label: "Open Settings → Cameras", click: () => h.openSettings("cameras") },
        ],
      },
      {
        label: `Wake Word (${truncate(this.wakePhrase || "hey computer", 24)})`,
        type: "checkbox",
        enabled: this.modelReady,
        checked: this.wakeEnabled,
        click: (mi) => h.toggleWake(Boolean(mi.checked)),
      },
      { type: "separator" },
      {
        label: "Show Dictation Pill",
        type: "checkbox",
        checked: this.dictationHud,
        click: (mi) => h.toggleDictationHud(Boolean(mi.checked)),
      },
      {
        label: "Double-Tap Fn for Hands-Free",
        type: "checkbox",
        checked: this.handsFree,
        click: (mi) => h.toggleHandsFree(Boolean(mi.checked)),
      },
      {
        label: `MCP Server · ${this.mcpEnabled ? "Listening" : "Off"}`,
        submenu: [
          { label: "Copy MCP Config JSON", click: () => h.copyMcpConfig() },
          { label: "Open Settings → MCP", click: () => h.openSettings("mcp") },
        ],
      },
    ];

    if (this.failedDictations.length) {
      items.push({ type: "separator" }, { label: "Failed Dictations (click to retry)", enabled: false });
      for (const f of this.failedDictations) {
        const dur = typeof f.audioSec === "number" ? `${f.audioSec.toFixed(1)}s · ` : "";
        const busy = this.retryingId === f.id;
        items.push({
          label: busy ? `Retrying (${dur}${truncate(f.error, 34)})…` : `Retry (${dur}${truncate(f.error, 34)})`,
          enabled: !this.retryingId,
          click: () => h.retryDictation(f.id),
        });
      }
      items.push({
        label: `Dismiss Failed (${this.failedDictations.length})`,
        enabled: !this.retryingId,
        click: () => h.clearFailedDictations(),
      });
    }

    if (this.recentDictations.length) {
      items.push({ type: "separator" }, { label: "Recent Dictations (click to copy)", enabled: false });
      for (const txt of this.recentDictations) {
        items.push({
          label: truncate(txt, 52),
          click: () => {
            clipboard.writeText(txt);
            h.copied?.("Copied dictation to clipboard");
          },
        });
      }
    }

    items.push(
      { type: "separator" },
      { label: "Settings & Setup…", click: () => h.openSettings("general") },
      { label: "Quit OpenSenses", click: () => app.quit() },
    );

    this.tray.setContextMenu(Menu.buildFromTemplate(items));
  }

  destroy() {
    this.tray?.destroy();
    this.tray = null;
  }
}

module.exports = { SensesTray };
