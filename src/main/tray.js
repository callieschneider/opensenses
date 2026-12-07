// macOS menu bar tray for OpenSenses: structured per-sense submenus, live Shared Ear log
// access, recent meetings & clipboard, Cameras privacy controls, Logs, and Restart OpenSenses.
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

function fmtKey(accel) {
  if (!accel) return "Off";
  return String(accel)
    .replace(/CommandOrControl|Command|Cmd/gi, "⌘")
    .replace(/Option|Alt/gi, "⌥")
    .replace(/Control|Ctrl/gi, "⌃")
    .replace(/Shift/gi, "⇧")
    .replace(/\+/g, "");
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
    this.hotkeyStatus = {};
    this.dictationEnabled = true;
    this.dictationCleanup = true;
    this.dictationHud = true;
    this.handsFree = true;
    this.paletteEnabled = true;
    this.snipEnabled = true;
    this.permissions = {};
    this.meetingActive = false;
    this.recentMeetings = [];
    this.recentClipboard = [];
    this.earEnabled = false;
    this.earStatus = null;
    this.earRecent = [];
    this.wakeEnabled = false;
    this.wakePhrase = "hey computer";
    this.cameraEnabled = false;
    this.cameraCount = 0;
    this.cameraList = [];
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
    this.tray.on("mouse-down", () => this.handlers.refreshTray?.());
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
    if (meta.hotkeyStatus) this.hotkeyStatus = meta.hotkeyStatus;
    if (typeof meta.dictationEnabled === "boolean") this.dictationEnabled = meta.dictationEnabled;
    if (typeof meta.dictationCleanup === "boolean") this.dictationCleanup = meta.dictationCleanup;
    if (typeof meta.dictationHud === "boolean") this.dictationHud = meta.dictationHud;
    if (typeof meta.handsFree === "boolean") this.handsFree = meta.handsFree;
    if (typeof meta.paletteEnabled === "boolean") this.paletteEnabled = meta.paletteEnabled;
    if (typeof meta.snipEnabled === "boolean") this.snipEnabled = meta.snipEnabled;
    if (meta.permissions) this.permissions = meta.permissions;
    if (typeof meta.meetingActive === "boolean") this.meetingActive = meta.meetingActive;
    if (Array.isArray(meta.recentMeetings)) this.recentMeetings = meta.recentMeetings;
    if (Array.isArray(meta.recentClipboard)) this.recentClipboard = meta.recentClipboard;
    if (typeof meta.earEnabled === "boolean") this.earEnabled = meta.earEnabled;
    if (meta.earStatus !== undefined) this.earStatus = meta.earStatus;
    if (Array.isArray(meta.earRecent)) this.earRecent = meta.earRecent;
    if (typeof meta.wakeEnabled === "boolean") this.wakeEnabled = meta.wakeEnabled;
    if (typeof meta.wakePhrase === "string") this.wakePhrase = meta.wakePhrase;
    if (typeof meta.cameraEnabled === "boolean") this.cameraEnabled = meta.cameraEnabled;
    if (typeof meta.cameraCount === "number") this.cameraCount = meta.cameraCount;
    if (Array.isArray(meta.cameraList)) this.cameraList = meta.cameraList;
    if (typeof meta.modelReady === "boolean") this.modelReady = meta.modelReady;
    if (typeof meta.mcpEnabled === "boolean") this.mcpEnabled = meta.mcpEnabled;
    this.refreshMenu();
  }

  _dictationMenu() {
    const h = this.handlers;
    const st = this.hotkeyStatus?.dictate;
    const needsAx =
      this.dictationEnabled &&
      (st?.reason === "accessibility" || st?.reason === "input-monitoring" || (this.permissions?.accessibility === false && this.hotkeys?.dictate));
    const needsMic = this.permissions?.mic && this.permissions.mic !== "granted";
    const badge = !this.modelReady
      ? "Model needed"
      : !this.dictationEnabled
        ? "○ Off"
        : needsMic
          ? "⚠ Grant Mic"
          : needsAx
            ? "⚠ Fix Accessibility"
            : st?.ok
              ? `● ${fmtKey(this.hotkeys?.dictate)}`
              : fmtKey(this.hotkeys?.dictate);

    const sub = [
      { label: "Enable Voice Dictation", type: "checkbox", checked: this.dictationEnabled, click: (mi) => h.toggleDictation?.(Boolean(mi.checked)) },
      { label: `Shortcut: ${fmtKey(this.hotkeys?.dictate)}${st?.ok ? " (Active)" : st?.reason ? ` (${st.reason})` : ""}`, enabled: false },
    ];
    if (needsMic) {
      sub.push({ label: "⚠ Grant Microphone Permission…", click: () => h.requestPermission?.("mic") });
    }
    if (needsAx) {
      sub.push(
        { label: "⚠ Grant Accessibility Permission…", click: () => h.requestPermission?.("accessibility") },
        { label: "Reset Stale Accessibility Entry & Re-Add…", click: () => h.resetAccessibility?.() },
      );
    }
    sub.push(
      { type: "separator" },
      { label: "Double-Tap Fn for Hands-Free", type: "checkbox", checked: this.handsFree, click: (mi) => h.toggleHandsFree(Boolean(mi.checked)) },
      { label: "Show Top-Center Status Pill", type: "checkbox", checked: this.dictationHud, click: (mi) => h.toggleDictationHud(Boolean(mi.checked)) },
      { label: "Fast Offline Cleanup", type: "checkbox", checked: this.dictationCleanup, click: (mi) => h.toggleDictationCleanup?.(Boolean(mi.checked)) },
    );
    if (this.failedDictations.length) {
      sub.push({ type: "separator" }, { label: "Failed Clips (click to retry)", enabled: false });
      for (const f of this.failedDictations) {
        const dur = typeof f.audioSec === "number" ? `${f.audioSec.toFixed(1)}s · ` : "";
        const busy = this.retryingId === f.id;
        sub.push({
          label: busy ? `Retrying (${dur}${truncate(f.error, 30)})…` : `Retry (${dur}${truncate(f.error, 30)})`,
          enabled: !this.retryingId,
          click: () => h.retryDictation(f.id),
        });
      }
      sub.push({ label: `Dismiss Failed (${this.failedDictations.length})`, enabled: !this.retryingId, click: () => h.clearFailedDictations() });
    }
    if (this.recentDictations.length) {
      sub.push({ type: "separator" }, { label: "Recent Dictations (click to copy)", enabled: false });
      for (const txt of this.recentDictations) {
        sub.push({
          label: truncate(txt, 50),
          click: () => {
            clipboard.writeText(txt);
            h.copied?.("Copied dictation to clipboard");
          },
        });
      }
    }
    sub.push({ type: "separator" }, { label: "Dictation & Shortcut Settings…", click: () => h.openSettings("general") });
    return { label: `Dictation · ${badge}`, submenu: sub };
  }

  _paletteMenu() {
    const h = this.handlers;
    const st = this.hotkeyStatus?.palette;
    const active = this.paletteEnabled && Boolean(this.hotkeys?.palette);
    const badge = !active ? "○ Off" : st?.ok ? `● ${fmtKey(this.hotkeys?.palette)}` : fmtKey(this.hotkeys?.palette);
    const sub = [
      { label: "Enable Command Palette", type: "checkbox", checked: active, click: (mi) => h.togglePalette?.(Boolean(mi.checked)) },
      { label: `Shortcut: ${fmtKey(this.hotkeys?.palette)}${active && st?.ok ? " (Active)" : active ? ` (${st?.reason || "inactive"})` : " (Off)"}`, enabled: false },
      { type: "separator" },
      ...(this.recentClipboard.length
        ? [
            { label: "Recent Clipboard (click to copy)", enabled: false },
            ...this.recentClipboard.slice(0, 6).map((c) => ({
              label: truncate(c.text || "Image", 48),
              click: () => h.restoreClipboard?.(c),
            })),
            { type: "separator" },
          ]
        : []),
      { label: "Configure Shortcut…", click: () => h.openSettings("general") },
    ];
    return { label: `Command Palette · ${badge}`, submenu: sub };
  }

  _snipMenu() {
    const h = this.handlers;
    const st = this.hotkeyStatus?.snip;
    const active = this.snipEnabled && Boolean(this.hotkeys?.snip);
    const needsScreen = active && this.permissions?.screen === false;
    const badge = !active ? "○ Off" : needsScreen ? "⚠ Grant Screen Recording" : st?.ok ? `● ${fmtKey(this.hotkeys?.snip)}` : fmtKey(this.hotkeys?.snip);
    const sub = [
      { label: "Enable Snip Screen", type: "checkbox", checked: active, click: (mi) => h.toggleSnip?.(Boolean(mi.checked)) },
      { label: `Shortcut: ${fmtKey(this.hotkeys?.snip)}${active && st?.ok ? " (Active)" : active ? ` (${st?.reason || "inactive"})` : " (Off)"}`, enabled: false },
    ];
    if (needsScreen || this.permissions?.screen === false) {
      sub.push({ label: "⚠ Grant Screen Recording Permission…", click: () => h.requestPermission?.("screen") });
    }
    sub.push({ type: "separator" }, { label: "Configure Shortcut & Permissions…", click: () => h.openSettings("general") });
    return { label: `Snip & Screen · ${badge}`, submenu: sub };
  }

  _meetingsMenu() {
    const h = this.handlers;
    const badge = this.meetingActive ? "● Recording" : this.recentMeetings.length ? `${this.recentMeetings.length} saved` : "Idle";
    const sub = [
      {
        label: this.meetingActive ? "Stop Meeting Recording" : "Start Meeting Recording",
        enabled: this.meetingActive || this.modelReady,
        click: () => (this.meetingActive ? h.meetingStop() : h.meetingStart()),
      },
      { type: "separator" },
      ...(this.recentMeetings.length
        ? [
            { label: "Recent Meetings (open transcript)", enabled: false },
            ...this.recentMeetings.slice(0, 6).map((m) => ({
              label: `${m.id}${m.hasTranscript ? "" : " (pending)"}`,
              click: () => h.openMeeting?.(m.id),
            })),
            { type: "separator" },
          ]
        : [{ label: "No recorded meetings yet", enabled: false }, { type: "separator" }]),
      { label: "Open Meetings Folder", click: () => h.openFolder?.("meetings") },
    ];
    return { label: `Meetings · ${badge}`, submenu: sub };
  }

  _earMenu() {
    const h = this.handlers;
    const running = Boolean(this.earStatus?.running);
    const badge = running ? `● Listening (${this.earStatus?.recentCount || 0})` : this.earEnabled ? "Starting…" : "○ Off";
    const last = this.earStatus?.lastHeard?.text || this.earRecent[0]?.text || "";
    const sub = [
      {
        label: running
          ? `Listening · ${this.earStatus?.subscribers || 0} subscriber(s) · focus: ${(this.earStatus?.focus || []).join(", ") || "none"}`
          : "Shared Ear is off",
        enabled: false,
      },
      {
        label: "Enable Shared Ear (Ambient Listening)",
        type: "checkbox",
        enabled: this.modelReady,
        checked: this.earEnabled,
        click: (mi) => h.toggleEar(Boolean(mi.checked)),
      },
      {
        label: `Wake Word (${truncate(this.wakePhrase || "hey computer", 24)})`,
        type: "checkbox",
        enabled: this.modelReady,
        checked: this.wakeEnabled,
        click: (mi) => h.toggleWake(Boolean(mi.checked)),
      },
      { type: "separator" },
      ...(last
        ? [
            {
              label: `Last heard: “${truncate(last, 42)}”`,
              click: () => {
                clipboard.writeText(last);
                h.copied?.("Copied last heard text");
              },
            },
          ]
        : [{ label: "Last heard: nothing yet", enabled: false }]),
      ...(this.earRecent.length > 1
        ? [
            {
              label: `Recent Utterances (${this.earRecent.length})`,
              submenu: this.earRecent.slice(0, 10).map((u) => ({
                label: truncate(u.text, 54),
                click: () => {
                  clipboard.writeText(u.text);
                  h.copied?.("Copied utterance to clipboard");
                },
              })),
            },
          ]
        : []),
      { type: "separator" },
      { label: "Restart Shared Ear", enabled: this.earEnabled && this.modelReady, click: () => h.restartEar?.() },
      { label: "Open Shared Ear Log", click: () => h.openLog?.("ear") },
      { label: "Shared Ear Settings…", click: () => h.openSettings("ear") },
    ];
    return { label: `Shared Ear · ${badge}`, submenu: sub };
  }

  _camerasMenu() {
    const h = this.handlers;
    const needsCam = this.cameraEnabled && this.permissions?.camera && this.permissions.camera !== "granted";
    return {
      label: `Cameras (Agent Eyes) · ${needsCam ? "⚠ Grant Camera" : this.cameraEnabled ? `● On (${this.cameraCount})` : "○ Off"}`,
      submenu: [
        {
          label: "Allow Agents to Use Cameras",
          type: "checkbox",
          checked: this.cameraEnabled,
          click: (mi) => h.toggleCamera?.(Boolean(mi.checked)),
        },
        ...(needsCam ? [{ label: "⚠ Grant Camera Permission…", click: () => h.requestPermission?.("camera") }] : []),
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
        { label: "Snap from Default Camera", enabled: this.cameraEnabled && this.cameraCount > 0, click: () => h.snapCamera?.() },
        { label: "Open Camera Captures Folder", click: () => h.openCameraCaptures?.() },
        { label: "Camera Settings…", click: () => h.openSettings("cameras") },
      ],
    };
  }

  refreshMenu() {
    if (!this.tray) return;
    const h = this.handlers;
    const items = [
      { label: `OpenSenses · ${this.modelReady ? STATUS_LABELS[this.state] : "Model download needed"}`, enabled: false },
      { type: "separator" },
      this._dictationMenu(),
      this._paletteMenu(),
      this._snipMenu(),
      this._meetingsMenu(),
      this._earMenu(),
      this._camerasMenu(),
      {
        label: `MCP Server · ${this.mcpEnabled ? "● Listening" : "○ Off"}`,
        submenu: [
          { label: "Run Local MCP Bridge", type: "checkbox", checked: this.mcpEnabled, click: (mi) => h.toggleMcp?.(Boolean(mi.checked)) },
          { label: "Copy MCP Config JSON", click: () => h.copyMcpConfig() },
          { label: "MCP Settings…", click: () => h.openSettings("mcp") },
        ],
      },
      { type: "separator" },
      {
        label: "Logs & Data",
        submenu: [
          { label: "Open App Log (opensenses.log)", click: () => h.openLog?.("app") },
          { label: "Open Shared Ear Log (ear.log)", click: () => h.openLog?.("ear") },
          { type: "separator" },
          { label: "Open Camera Captures Folder", click: () => h.openCameraCaptures?.() },
          { label: "Open Meetings Folder", click: () => h.openFolder?.("meetings") },
          { label: "Open Data Folder", click: () => h.openFolder?.("data") },
          { type: "separator" },
          { label: "Logs & Retention Settings…", click: () => h.openSettings("retention") },
        ],
      },
      { label: "Settings & Setup…", click: () => h.openSettings("setup") },
      { type: "separator" },
      { label: "Restart OpenSenses", click: () => h.restartApp?.() },
      { label: "Quit OpenSenses", click: () => app.quit() },
    ];
    this.tray.setContextMenu(Menu.buildFromTemplate(items));
  }

  destroy() {
    this.tray?.destroy();
    this.tray = null;
  }
}

module.exports = { SensesTray };
