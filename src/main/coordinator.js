// Main-process coordinator tying together settings, secrets, Parakeet model downloads,
// the background senses utilityProcess, Command Palette, HUD, tray, Settings UI, and MCP bridge.
const { app, clipboard, ClipboardItem, globalShortcut, nativeImage, shell, utilityProcess } = require("electron");
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const config = require("./config");
const { SecretStore } = require("./secrets");
const { ModelManager } = require("./model-manager");
const { readPermissions, requestPermission, resetAccessibilityEntry } = require("./permissions");
const { wantsScreens, snipRegion, captureScreens } = require("./screen-capture");
const { CameraManager } = require("./camera");
const { RetentionManager } = require("./retention");
const aiClient = require("./ai-client");
const { SensesTray } = require("./tray");
const { HudWindow } = require("./hud-window");
const { PaletteController } = require("./palette-window");
const { SettingsWindow } = require("./settings-window");
const { BridgeServer } = require("./bridge-server");
const engine = require("../palette/engine");
const { ClipboardHistory } = require("../palette/clipboard");
const { searchFiles } = require("../palette/filesearch");
const { LocalDictionary, formatDictationNumbers, classifyFieldContext } = require("../daemon/dictionary");
const { loadRecentDictations, searchDictations } = require("../daemon/history");
const { listMeetings, readMeeting, searchMeetings } = require("../daemon/meeting");
const native = require("../daemon/native");

class Coordinator {
  constructor() {
    this.userDataDir = "";
    this.dataDir = "";
    this.modelsDir = "";
    this.settingsFile = "";
    this.settings = config.DEFAULTS;
    this.secrets = null;
    this.models = null;
    this.dictionary = null;
    this.clipHistory = null;
    this.camera = null;
    this.retention = null;
    this.tray = null;
    this.hud = new HudWindow();
    this.palette = null;
    this.settingsWin = null;
    this.bridge = null;
    this.child = null;
    this.quitting = false;
    this.nextId = 1;
    this.pending = new Map();
    this._inputPermTimer = null;
    this.earRecent = [];
    this.status = { hotkeys: {}, conflicts: {}, daemon: null, dictation: { state: "idle", queued: 0 }, meeting: { state: "idle" }, ear: { state: "off" }, log: [] };
  }

  async _writeClipboardImage({ filePath = "", dataUrl = "" } = {}) {
    let pngBuf = null;
    if (filePath && fs.existsSync(filePath)) {
      if (/\.png$/i.test(filePath)) {
        pngBuf = fs.readFileSync(filePath);
      } else {
        const img = nativeImage.createFromPath(filePath);
        if (!img.isEmpty()) pngBuf = img.toPNG();
      }
    }
    if (!pngBuf && dataUrl) {
      const img = nativeImage.createFromDataURL(dataUrl);
      if (!img.isEmpty()) pngBuf = img.toPNG();
    }
    if (!pngBuf || !pngBuf.length) return false;
    if (typeof clipboard.writeImage === "function") {
      const img = nativeImage.createFromBuffer(pngBuf);
      if (!img.isEmpty()) {
        clipboard.writeImage(img);
        return true;
      }
    }
    if (typeof clipboard.write === "function" && typeof ClipboardItem === "function") {
      await clipboard.write([new ClipboardItem({ "image/png": new Blob([pngBuf], { type: "image/png" }) })]);
      return true;
    }
    return false;
  }

  _writeClipboardText(text) {
    const s = String(text || "");
    if (!s) return;
    void Promise.resolve(clipboard.writeText(s)).catch(() => {});
  }

  log(line) {
    const entry = `${new Date().toISOString()} ${line}`;
    this.status.log.push(entry);
    if (this.status.log.length > 200) this.status.log.shift();
    try {
      fs.appendFileSync(path.join(this.dataDir, "opensenses.log"), entry + "\n");
    } catch {}
  }

  getApiKey() {
    return this.secrets ? this.secrets.get("openrouterApiKey") : "";
  }

  getLocalApiKey() {
    return this.secrets ? this.secrets.get("localApiKey") : "";
  }

  isAiConfigured() {
    return aiClient.isConfigured(this.settings.ai, this.getApiKey(), this.getLocalApiKey());
  }

  getMcpConfig() {
    const shimPath = path
      .resolve(__dirname, "../../bin/opensenses-mcp.js")
      .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
    // Using the app's own Electron binary with ELECTRON_RUN_AS_NODE=1 works in GUI MCP
    // clients (Claude Desktop, Cursor, OpenCode) with minimal PATH and zero Node install.
    const configObject = {
      mcpServers: {
        opensenses: {
          command: process.execPath,
          args: [shimPath],
          env: { ELECTRON_RUN_AS_NODE: "1" },
        },
      },
    };
    return {
      socketPath: path.join(this.userDataDir, "bridge.sock"),
      tokenPath: path.join(this.userDataDir, "bridge.token"),
      earSocketPath: path.join(this.userDataDir, "ear.sock"),
      shimPath,
      configObject,
    };
  }

  start() {
    const { safeStorage } = require("electron");
    this.userDataDir = app.getPath("userData");
    this.dataDir = path.join(this.userDataDir, "data");
    this.modelsDir = path.join(this.userDataDir, "models");
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.modelsDir, { recursive: true });

    const loaded = config.load(this.userDataDir);
    this.settings = loaded.settings;
    this.settingsFile = loaded.file;

    this.secrets = new SecretStore(this.userDataDir, safeStorage);
    this.secrets.ensureBridgeToken();

    this.models = new ModelManager(this.modelsDir);
    this.models.on("progress", (st) => this.settingsWin?.notify("settings:model-progress", st));
    this.models.on("ready", () => {
      this.tray?.updateMeta({ modelReady: true });
      this.child?.postMessage({ type: "model-ready", modelsDir: this.modelsDir });
      this.hud.show("", "Speech model ready · hold Fn to dictate", 3500);
    });

    engine.extras.setRecentsFile(path.join(this.dataDir, "recents.json"));
    this.dictionary = new LocalDictionary(path.join(this.dataDir, "dictionary.json"));
    this.clipHistory = new ClipboardHistory(this.dataDir, clipboard, nativeImage);
    this.clipHistory.start();
    this.camera = new CameraManager({
      dataDir: this.dataDir,
      getConfig: () => this.settings.camera,
      appName: "OpenSenses",
      onBeforeCapture: ({ alias, reason }) => {
        const suffix = reason ? ` · ${reason}` : "";
        this.hud.show("working", `Camera (${alias})${suffix}`);
      },
      onAfterCapture: ({ alias, reason, ok, error }) => {
        const suffix = reason ? ` · ${reason}` : "";
        if (ok) this.hud.show("", `Snapped camera (${alias})${suffix}`, 2200, () => this._showDictationHud());
        else this.hud.show("", `Camera (${alias}) failed${error ? ` · ${String(error).slice(0, 72)}` : ""}`, 3000, () => this._showDictationHud());
      },
    });
    this.retention = new RetentionManager({
      dataDir: this.dataDir,
      getRetention: () => this.settings.retention,
      clipHistory: this.clipHistory,
      isMeetingActive: (dirName) => {
        const st = this.status.meeting?.state;
        if (!st || st === "idle") return false;
        const activeDir = String(this.status.meeting?.dir || "");
        return !activeDir || activeDir.endsWith(dirName);
      },
      pruneDaemon: ({ cutoff, allowPending }) => {
        if (!this.child) return false;
        try {
          this.child.postMessage({ type: "retention-prune", cutoff, allowPending });
          return true;
        } catch {
          return false;
        }
      },
      onSweep: ({ cutoff, forceEphemeralAll }) => {
        if (forceEphemeralAll) {
          this.status.log = [];
          this.earRecent = [];
          this.tray?.setHistory({ recent: [], failed: [] });
          this.tray?.updateMeta({ earRecent: [] });
        } else if (typeof cutoff === "number") {
          this.status.log = this.status.log.filter((line) => {
            const ts = Date.parse(String(line).split(" ", 1)[0]);
            return Number.isFinite(ts) && ts >= cutoff;
          });
          this.earRecent = this.earRecent.filter((u) => {
            const ts = Date.parse(u?.at || "");
            return Number.isFinite(ts) && ts >= cutoff;
          });
          this.tray?.updateMeta({ earRecent: this.earRecent });
        }
      },
      onLog: (line) => this.log(line),
    });
    this.retention.start();

    this._initWindows();
    this._initTray();
    this._registerHotkeys();
    this._startDaemon();
    this._applyDockPolicy();
    if (this.settings.mcp.enabled) void this._startBridge();
    if (this.settings.camera?.enabled && (!Array.isArray(this.settings.camera.sources) || this.settings.camera.sources.length === 0)) {
      void this._autoSeedDefaultCamera();
    }

    this.palette.ensure();

    // Show onboarding/settings automatically on first launch if the Parakeet model is missing.
    if (!this.models.isInstalled() && !this.settings.ui.onboardingDismissed) {
      setTimeout(() => this.settingsWin.open("setup"), 350);
    }
  }

  _applyDockPolicy() {
    if (process.platform !== "darwin") return;
    if (this.settings.ui.showDockIcon) {
      app.setActivationPolicy?.("regular");
      void app.dock?.show();
    } else {
      app.setActivationPolicy?.("accessory");
      app.dock?.hide();
    }
  }

  _initWindows() {
    const meetingsRoot = path.join(this.dataDir, "meetings");
    this.palette = new PaletteController({
      isAiConfigured: () => this.isAiConfigured(),
      search: (q, withFiles) =>
        engine.search(q, {
          withFiles,
          clipboardHistory: this.clipHistory,
          searchMeetings: (mq, lim) => searchMeetings(meetingsRoot, mq, lim),
          searchDictations: (dq, lim) => searchDictations(this.dataDir, dq, lim),
          aiConfigured: this.isAiConfigured(),
          aiLabel: this.settings.ai.provider === "local" ? "Local AI" : "AI",
        }),
      runItem: (item, extra) => this._runPaletteItem(item, extra),
      copyText: (text) => {
        if (typeof text === "string" && text) clipboard.writeText(text);
        return true;
      },
      openExternal: (url) => {
        if (typeof url === "string" && /^https?:\/\//i.test(url)) void shell.openExternal(url);
      },
      openSettings: (tab) => this.settingsWin.open(tab),
    });
    this.palette.bindIpc();

    this.settingsWin = new SettingsWindow({
      getState: async () => this._fullState(),
      updateSettings: (patch) => this.updateSettings(patch),
      requestPermission: (kind) => this._requestPermission(kind),
      resetAccessibility: () => this._resetAccessibility(),
      refreshPermissions: () => this._refreshPermissions(),
      downloadModel: () => this.models.download().then(() => this.models.status()),
      cancelModelDownload: () => {
        this.models.cancel();
        return this.models.status();
      },
      dictList: () => this.dictionary.list(),
      dictUpsert: (entry) => this.dictionary.upsert(entry),
      dictRemove: (id) => this.dictionary.remove(id),
      setSecret: (key, value) => {
        if (!["openrouterApiKey", "localApiKey"].includes(key)) throw new Error(`Unknown secret key: ${key}`);
        this.secrets.set(key, value);
        return {
          hasOpenrouterKey: this.secrets.has("openrouterApiKey"),
          hasLocalKey: this.secrets.has("localApiKey"),
        };
      },
      testAi: () => aiClient.testConnection({ aiConfig: this.settings.ai, apiKey: this.getApiKey(), localApiKey: this.getLocalApiKey() }),
      retentionSweep: () => {
        const res = this.retention.sweep();
        return { ...res, stats: this.retention.stats() };
      },
      getMcpConfig: () => this.getMcpConfig(),
      cameraList: () => this.camera.listForSettings(),
      cameraPreview: (deviceId) => this.camera.previewDevice({ deviceId }),
      cameraRecent: (limit) => this.camera.recentCaptures({ limit }),
      copyText: (text) => {
        clipboard.writeText(String(text || ""));
        return true;
      },
      openFolder: (which) => {
        const target =
          which === "meetings"
            ? path.join(this.dataDir, "meetings")
            : which === "captures"
              ? this.camera.capturesDir()
              : which === "models"
                ? this.modelsDir
                : this.dataDir;
        fs.mkdirSync(target, { recursive: true });
        return shell.openPath(target);
      },
      openLog: (which) => this.openLogFile(which),
      readLog: (which, lines) => this.readLogTail(which, lines),
      earRecent: (limit) => this._request({ type: "ear-recent", limit: limit || 30 }, 5000).catch(() => ({ enabled: false, items: [] })),
      earRestart: () => this._restartEar(),
      revealApp: () => this.revealAppInFinder(),
      restartApp: () => this.restartApp(),
      onFocus: () => {
        void this._refreshPermissions().then((perms) => {
          this.settingsWin?.notify("settings:permissions-updated", perms);
        });
      },
    });
    this.settingsWin.bindIpc();
  }

  openLogFile(which) {
    const file = which === "ear" ? path.join(this.dataDir, "ear.log") : path.join(this.dataDir, "opensenses.log");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file)) fs.writeFileSync(file, "");
    return shell.openPath(file);
  }

  readLogTail(which, maxLines = 80) {
    const file = which === "ear" ? path.join(this.dataDir, "ear.log") : path.join(this.dataDir, "opensenses.log");
    try {
      const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
      return { file, lines: lines.slice(-Math.max(10, Math.min(300, Number(maxLines) || 80))) };
    } catch {
      return { file, lines: [] };
    }
  }

  revealAppInFinder() {
    const exe = process.execPath;
    const idx = exe.indexOf(".app/");
    const bundle = idx > 0 ? exe.slice(0, idx + 4) : exe;
    shell.showItemInFolder(bundle);
    return bundle;
  }

  restartApp() {
    app.relaunch();
    app.quit();
  }

  async _restartEar() {
    const res = await this._request({ type: "ear-restart" }, 15000).catch(() => null);
    if (res) {
      this.status.ear = { state: res.running ? "listening" : "off", ...res };
      this._refreshTrayLive();
    }
    return res;
  }

  async _autoSeedDefaultCamera() {
    if (!this.camera) return;
    if (Array.isArray(this.settings.camera?.sources) && this.settings.camera.sources.length > 0) return;
    const hw = await this.camera.listHardware().catch(() => []);
    if (!hw.length) return;
    const def = hw.find((d) => d.isDefault && d.connected !== false && !d.suspended) || hw.find((d) => d.connected !== false && !d.suspended) || hw[0];
    if (!def) return;
    const { defaultAliasForHardware } = require("./camera");
    const alias = defaultAliasForHardware(def, new Set());
    this.updateSettings({
      camera: {
        sources: [{ deviceId: def.id, deviceName: def.name, alias, notes: "", enabled: true }],
        defaultDeviceId: def.id,
      },
    });
  }

  _initTray() {
    this.tray = new SensesTray({
      dictate: () => this.child?.postMessage({ type: "dictate", action: "toggle" }),
      toggleDictation: (on) =>
        this.updateSettings({
          dictation: { enabled: on },
          ...(on && !this.settings.hotkeys.dictate ? { hotkeys: { dictate: config.DEFAULTS.hotkeys.dictate } } : {}),
        }),
      toggleDictationCleanup: (on) => this.updateSettings({ dictation: { cleanup: on } }),
      togglePalette: (on) =>
        this.updateSettings({
          palette: { enabled: on },
          ...(on && !this.settings.hotkeys.palette ? { hotkeys: { palette: config.DEFAULTS.hotkeys.palette } } : {}),
        }),
      toggleSnip: (on) =>
        this.updateSettings({
          snip: { enabled: on },
          ...(on && !this.settings.hotkeys.snip ? { hotkeys: { snip: config.DEFAULTS.hotkeys.snip } } : {}),
        }),
      requestPermission: (kind) => void this._requestPermission(kind),
      resetAccessibility: () => void this._resetAccessibility(),
      palette: () => this.palette.toggle(),
      restoreClipboard: (item) => {
        if (this.clipHistory?.restore(item)) this.hud.show("", "Copied to clipboard", 1500);
      },
      snip: () => void this.snip(),
      captureScreensClipboard: async () => {
        const shots = await captureScreens(this.dataDir);
        if (!shots.length) {
          this.hud.show("", "Grant Screen Recording permission in Settings first", 4000);
          return;
        }
        await this._writeClipboardImage({ dataUrl: shots[0].image }).catch(() => false);
        this.hud.show("", `Captured ${shots[0].name} to clipboard`, 2200);
      },
      meetingStart: () => void this._request({ type: "meeting", action: "start" }).catch(() => null),
      meetingStop: () => void this._request({ type: "meeting", action: "stop" }).catch(() => null),
      openMeeting: (id) => {
        const md = path.join(this.dataDir, "meetings", id, "transcript.md");
        const target = fs.existsSync(md) ? md : path.join(this.dataDir, "meetings", id);
        void shell.openPath(target);
      },
      toggleEar: (on) => this.updateSettings({ ear: { enabled: on }, ...(!on ? { wake: { enabled: false } } : {}) }),
      restartEar: () => void this._restartEar(),
      toggleCamera: (on) => {
        this.updateSettings({ camera: { enabled: on } });
        if (on) {
          if (!Array.isArray(this.settings.camera?.sources) || this.settings.camera.sources.length === 0) {
            void this._autoSeedDefaultCamera();
          }
          void native.cameraStatus().then((st) => {
            if (st?.camera === "not-asked") return this._requestPermission("camera");
          }).catch(() => {});
        }
      },
      toggleCameraDevice: (cam, enabled) => {
        const cur = Array.isArray(this.settings.camera?.sources) ? this.settings.camera.sources : [];
        const byId = new Map(cur.map((s) => [s.deviceId, { ...s }]));
        const existing = byId.get(cam.deviceId) || {
          deviceId: cam.deviceId,
          deviceName: cam.deviceName,
          alias: cam.alias,
          notes: cam.notes || "",
          enabled: false,
        };
        byId.set(cam.deviceId, { ...existing, deviceName: cam.deviceName, enabled });
        const patch = { camera: { sources: [...byId.values()] } };
        if (!enabled && cam.isDefault) patch.camera.defaultSource = "";
        this.updateSettings(patch);
      },
      snapCamera: () => void this.snapCamera({ caller: "tray", reason: "Menu bar snap" }),
      refreshTray: () => this._refreshTrayLive(),
      openCameraCaptures: () => {
        if (!this.camera) return;
        const dir = this.camera.capturesDir();
        fs.mkdirSync(dir, { recursive: true });
        void shell.openPath(dir);
      },
      openFolder: (which) => {
        const target = which === "meetings" ? path.join(this.dataDir, "meetings") : this.dataDir;
        fs.mkdirSync(target, { recursive: true });
        void shell.openPath(target);
      },
      openLog: (which) => void this.openLogFile(which),
      toggleWake: (on) => this.updateSettings({ wake: { enabled: on }, ...(on ? { ear: { enabled: true } } : {}) }),
      toggleDictationHud: (on) => this.updateSettings({ dictation: { hud: on } }),
      toggleHandsFree: (on) => this.updateSettings({ dictation: { handsFree: on } }),
      toggleMcp: (on) => this.updateSettings({ mcp: { enabled: on } }),
      retryDictation: (id) => void this._retryFailedDictation(id),
      clearFailedDictations: () => this.child?.postMessage({ type: "clear-failed-dictations" }),
      copied: (label) => this.hud.show("", label || "Copied to clipboard", 1500),
      copyMcpConfig: () => {
        clipboard.writeText(JSON.stringify(this.getMcpConfig().configObject, null, 2));
        this.hud.show("", "Copied MCP config to clipboard", 2000);
      },
      openSettings: (tab) => this.settingsWin.open(tab),
      restartApp: () => this.restartApp(),
    });
    this.tray.start();
    this._syncTrayMeta();
    this._refreshTrayLive();
  }

  _refreshTrayLive() {
    if (!this.tray) return;
    const meetingsRoot = path.join(this.dataDir, "meetings");
    const recentMeetings = listMeetings(meetingsRoot, 6);
    const recentClipboard = this.clipHistory ? this.clipHistory.search("", 6) : [];
    this.tray.updateMeta({ recentMeetings, recentClipboard, hotkeyStatus: this.status.hotkeys });
    this._refreshTrayCameras();
    void this._refreshPermissions()
      .then((permissions) => {
        this.tray?.updateMeta({ permissions, hotkeyStatus: this.status.hotkeys });
      })
      .catch(() => {});
    if (this.child) {
      void this._request({ type: "ear-recent", limit: 12 }, 3000)
        .then((res) => {
          if (res?.items) {
            this.earRecent = res.items.slice(0, 12);
            this.tray?.updateMeta({ earRecent: this.earRecent });
          }
        })
        .catch(() => {});
    }
  }

  _refreshTrayCameras() {
    if (!this.camera || !this.tray) return;
    void this.camera
      .listForSettings()
      .then((info) => {
        this.tray?.updateMeta({
          cameraEnabled: Boolean(info.enabled),
          cameraCount: info.cameras.filter((c) => c.enabled).length,
          cameraList: info.cameras,
        });
      })
      .catch(() => {});
  }

  _syncTrayMeta() {
    this.tray?.updateMeta({
      hotkeys: this.settings.hotkeys,
      hotkeyStatus: this.status.hotkeys,
      dictationEnabled: Boolean(this.settings.dictation.enabled),
      dictationCleanup: this.settings.dictation.cleanup !== false,
      paletteEnabled: this.settings.palette?.enabled !== false,
      snipEnabled: this.settings.snip?.enabled !== false,
      meetingActive: this.status.meeting?.state === "recording",
      earEnabled: Boolean(this.settings.ear.enabled),
      earStatus: this.status.ear,
      cameraEnabled: Boolean(this.settings.camera?.enabled),
      cameraCount: Array.isArray(this.settings.camera?.sources) ? this.settings.camera.sources.filter((s) => s.enabled).length : 0,
      wakeEnabled: Boolean(this.settings.wake.enabled),
      wakePhrase: this.settings.wake.phrase,
      dictationHud: this.settings.dictation.hud !== false,
      handsFree: this.settings.dictation.handsFree !== false,
      modelReady: this.models?.isInstalled() ?? false,
      mcpEnabled: Boolean(this.settings.mcp.enabled),
    });
    this._refreshTrayCameras();
  }

  async _startBridge() {
    if (this.bridge) return;
    const meetingsRoot = path.join(this.dataDir, "meetings");
    this.bridge = new BridgeServer({
      socketPath: path.join(this.userDataDir, "bridge.sock"),
      getToken: () => this.secrets.ensureBridgeToken(),
      handlers: {
        status: () => this._fullState(),
        recentDictations: (limit) => loadRecentDictations(this.dataDir, limit),
        searchDictations: (q, limit) => searchDictations(this.dataDir, q, limit),
        startMeeting: (opts) => {
          this.hud.show("listening", "MCP client started meeting recording", 3000);
          return this._request({ type: "meeting", action: "start", micOnly: Boolean(opts?.micOnly) });
        },
        stopMeeting: () => this._request({ type: "meeting", action: "stop" }),
        listMeetings: (limit) => listMeetings(meetingsRoot, limit),
        readMeeting: (id) => readMeeting(meetingsRoot, id),
        searchMeetings: (q, limit) => searchMeetings(meetingsRoot, q, limit),
        listDisplays: () => native.displays(),
        captureScreen: async (opts) => {
          const screens = await captureScreens(this.dataDir, opts);
          if (screens.length) this.hud.show("", "MCP client captured screen", 2000);
          return screens;
        },
        frontmostApp: () => native.frontApp(),
        clipboardHistory: (q, limit) => this.clipHistory.search(q, limit),
        searchFiles: async (q, { limit, kind }) => {
          const hits = await searchFiles(q, { k: limit, kinds: kind === "image" ? "image" : null });
          return hits.filter((h) => !h.sensitive).map((h) => ({ path: h.arg, title: h.title, kind: h.kind, lanes: h.lanes }));
        },
        manageDictionary: (args) => {
          if (args.action === "list") return { terms: this.dictionary.list() };
          if (args.action === "upsert") {
            const term = this.dictionary.upsert(args);
            this.hud.show("", `MCP updated dictionary: ${term.canonical}`, 2000);
            return { term };
          }
          if (args.action === "remove") return { removed: this.dictionary.remove(args.id || args.canonical) };
          throw new Error(`Unsupported dictionary action: ${args.action}`);
        },
        ambientEarRecent: (limit) => this._request({ type: "ear-recent", limit }),
        cameraStatus: () => this.camera.status(),
        listCameras: () => this.camera.listEnabledForAgents(),
        captureCamera: (opts) => this.camera.capture({ ...opts, caller: "mcp" }),
        recentCameraCaptures: (opts) => this.camera.recentCaptures({ ...opts, forAgents: true }),
      },
    });
    await this.bridge.start();
    this.log(`MCP bridge listening on ${this.bridge.socketPath}`);
  }

  async _stopBridge() {
    if (!this.bridge) return;
    await this.bridge.stop();
    this.bridge = null;
  }

  _startDaemon() {
    this.child = utilityProcess.fork(path.resolve(__dirname, "../daemon/process.js"), [], {
      serviceName: "OpenSenses Daemon",
      stdio: "pipe",
    });
    this.child.stdout?.on("data", (d) => this.log(`[daemon] ${String(d).trim()}`));
    this.child.stderr?.on("data", (d) => this.log(`[daemon:err] ${String(d).trim()}`));
    this.child.on("message", (msg) => this._onDaemonMessage(msg));
    this.child.on("exit", (code) => {
      this.log(`daemon exited (${code})`);
      this.child = null;
      this.status.dictation = { state: "idle", queued: 0 };
      this.status.meeting = { state: "idle" };
      this.status.ear = { state: "off" };
      this.tray?.setState("idle");
      this._syncTrayMeta();
      this.hud.hide();
      for (const [, p] of this.pending) p.reject(new Error("Daemon stopped."));
      this.pending.clear();
      if (!this.quitting) setTimeout(() => this._startDaemon(), 1500);
    });
    this.child.postMessage({ type: "config", settings: this._daemonSettings(), dataDir: this.dataDir, modelsDir: this.modelsDir });
  }

  _daemonSettings() {
    if (!this.status.conflicts.dictate) return this.settings;
    return { ...this.settings, hotkeys: { ...this.settings.hotkeys, dictate: "" } };
  }

  _request(msg, timeoutMs = 45000) {
    if (!this.child) return Promise.reject(new Error("OpenSenses daemon is not running."));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("OpenSenses daemon did not answer."));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      this.child.postMessage({ ...msg, id });
    });
  }

  _registerHotkeys() {
    globalShortcut.unregisterAll();
    this.status.hotkeys = {};
    this.status.conflicts = config.conflicts(this.settings.hotkeys);
    const snipOn = this.settings.snip?.enabled !== false;
    const snipAccel = this.settings.hotkeys.snip;
    if (!snipOn) {
      this.status.hotkeys.snip = { accelerator: snipAccel || "", ok: false, reason: "off" };
    } else if (snipAccel && !this.status.conflicts.snip) {
      let ok = false;
      try {
        ok = globalShortcut.register(snipAccel, () => void this.snip());
      } catch {}
      this.status.hotkeys.snip = { accelerator: snipAccel, ok, ...(ok ? {} : { reason: "failed" }) };
    } else {
      this.status.hotkeys.snip = { accelerator: snipAccel || "", ok: false, reason: this.status.conflicts.snip || "off" };
    }
    const paletteOn = this.settings.palette?.enabled !== false;
    if (!paletteOn || !this.settings.hotkeys.palette) {
      this.status.hotkeys.palette = { accelerator: this.settings.hotkeys.palette || "", ok: false, reason: "off" };
    } else if (this.status.conflicts.palette) {
      this.status.hotkeys.palette = { accelerator: this.settings.hotkeys.palette, ok: false, reason: `held by ${this.status.conflicts.palette}` };
    } else {
      this.status.hotkeys.palette = { accelerator: this.settings.hotkeys.palette, ok: false, reason: "starting" };
    }
    if (!this.settings.dictation.enabled) {
      this.status.hotkeys.dictate = { accelerator: this.settings.hotkeys.dictate || "", ok: false, reason: "dictation off" };
    } else if (!this.settings.hotkeys.dictate) {
      this.status.hotkeys.dictate = { accelerator: "", ok: false, reason: "off" };
    } else if (this.status.conflicts.dictate) {
      this.status.hotkeys.dictate = { accelerator: this.settings.hotkeys.dictate, ok: false, reason: `held by ${this.status.conflicts.dictate}` };
    } else {
      this.status.hotkeys.dictate = { accelerator: this.settings.hotkeys.dictate, ok: false, reason: "starting" };
    }
    if (!this.settings.hotkeys.dictate || !this.settings.dictation.enabled) this._stopInputPermWatch();
  }

  _stopInputPermWatch() {
    if (this._inputPermTimer) {
      clearInterval(this._inputPermTimer);
      this._inputPermTimer = null;
    }
  }

  // When Fn dictation is waiting on Accessibility (or Input Monitoring), poll lightly so
  // granting the switch in System Settings re-arms opensenses-helper immediately without restart.
  _watchInputPermission() {
    if (this._inputPermTimer || this.quitting) return;
    this._inputPermTimer = setInterval(async () => {
      const reason = this.status.hotkeys.dictate?.reason;
      if (this.quitting || (reason !== "accessibility" && reason !== "input-monitoring")) {
        this._stopInputPermWatch();
        return;
      }
      const perms = await readPermissions().catch(() => null);
      if (perms?.accessibilityHelper || perms?.input) {
        this._stopInputPermWatch();
        this.log("Accessibility/Input permission granted; re-arming Fn dictation hotkey");
        this.child?.postMessage({ type: "config", settings: this._daemonSettings(), dataDir: this.dataDir, modelsDir: this.modelsDir });
        this.settingsWin?.notify("settings:permissions-updated", perms);
      }
    }, 2000);
    this._inputPermTimer.unref?.();
  }

  _showDictationHud() {
    if (this.settings.dictation.hud === false) {
      this.hud.hide();
      return false;
    }
    const d = this.status.dictation;
    if (!d || d.state === "idle") return false;
    const queued = d.queued || 0;
    if (d.state === "listening" || d.state === "latched") {
      const base = d.state === "latched" ? "Dictating (hands-free) · press Fn to stop" : "Dictating";
      this.hud.show("listening", queued > 0 ? `${base} · ${queued} queued` : base);
      return true;
    }
    if (d.state === "working") {
      this.hud.show("working", queued > 1 ? `Transcribing (${queued} queued)` : "Transcribing");
      return true;
    }
    return false;
  }

  async _cleanDictation(rawText, fieldContext = null) {
    const t0 = Date.now();
    const smartFormatting = this.settings.dictation.smartFormatting !== false;
    const fieldMode = classifyFieldContext(fieldContext);
    if (this.settings.dictation.cleanup === false) {
      if (!smartFormatting) {
        return { cleanedText: rawText, appliedTerms: [], suppressTrailingSpace: false, fieldMode, ms: 0, mode: "off" };
      }
      const formatted = formatDictationNumbers(rawText, { fieldMode, fieldContext, enabled: true });
      return {
        cleanedText: formatted.text,
        appliedTerms: [],
        suppressTrailingSpace: Boolean(formatted.suppressTrailingSpace),
        fieldMode: formatted.fieldMode,
        ms: Date.now() - t0,
        mode: "local",
      };
    }
    const plan = this.dictionary.planCleanup(rawText, { fieldContext, smartFormatting });
    if (!plan.needsLlm || !this.isAiConfigured() || this.settings.ai.cleanupWithAi === false) {
      return {
        cleanedText: plan.localText,
        appliedTerms: plan.applied,
        suppressTrailingSpace: Boolean(plan.suppressTrailingSpace),
        fieldMode: plan.fieldMode,
        ms: Date.now() - t0,
        mode: "local",
      };
    }
    try {
      let resolvedField = fieldContext && typeof fieldContext === "object" ? fieldContext : null;
      if (!resolvedField) {
        let timer = null;
        resolvedField = await Promise.race([
          native.focusedField().catch(() => null),
          new Promise((r) => {
            timer = setTimeout(() => r(null), 60);
          }),
        ]);
        if (timer) clearTimeout(timer);
      }
      const effectiveFieldMode = resolvedField ? classifyFieldContext(resolvedField) : plan.fieldMode;
      const aiText = await aiClient.cleanDictationWithAi({
        aiConfig: this.settings.ai,
        apiKey: this.getApiKey(),
        localApiKey: this.getLocalApiKey(),
        text: plan.localText,
        matchedTerms: plan.matchedTerms,
        frontApp: resolvedField?.appName || resolvedField?.name || "",
        fieldMode: effectiveFieldMode,
        smartFormatting,
      });
      if (aiText) {
        return {
          cleanedText: aiText,
          appliedTerms: plan.matchedCanonicals,
          suppressTrailingSpace: Boolean(plan.suppressTrailingSpace),
          fieldMode: effectiveFieldMode,
          ms: Date.now() - t0,
          mode: "ai",
        };
      }
    } catch {}
    return {
      cleanedText: plan.localText,
      appliedTerms: plan.applied,
      suppressTrailingSpace: Boolean(plan.suppressTrailingSpace),
      fieldMode: plan.fieldMode,
      ms: Date.now() - t0,
      mode: "local",
      fallback: "ai-fallback",
    };
  }

  _onDaemonMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "reply": {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error));
        else p.resolve(msg.result);
        break;
      }
      case "ready":
        this.status.daemon = { pid: msg.pid, at: new Date().toISOString() };
        break;
      case "log":
        this.log(msg.line);
        break;
      case "hotkey":
        this.status.hotkeys[msg.id] = { accelerator: msg.accelerator, ok: msg.ok, ...(msg.reason && msg.reason !== "ok" ? { reason: msg.reason } : {}) };
        this.log(`hotkey ${msg.id} ${msg.accelerator}: ${msg.ok ? "registered" : `not registered (${msg.reason || "failed"})`}`);
        if (msg.id === "dictate" && !msg.ok && (msg.reason === "accessibility" || msg.reason === "input-monitoring")) {
          this._watchInputPermission();
        } else if (msg.id === "dictate" && msg.ok) {
          this._stopInputPermWatch();
        }
        this.tray?.updateMeta({ hotkeyStatus: this.status.hotkeys });
        this.settingsWin?.notify("settings:hotkeys-updated", this.status.hotkeys);
        break;
      case "trigger":
        if (msg.id === "palette") this.palette.toggle();
        break;
      case "state":
        if (msg.sense === "dictation") {
          this.status.dictation = { state: msg.state, queued: msg.queued || 0 };
          if (msg.state === "listening" || msg.state === "latched") {
            this.tray?.setState("listening");
            this._showDictationHud();
          } else if (msg.state === "working") {
            this.tray?.setState("processing");
            this._showDictationHud();
          } else {
            this.tray?.setState(this.status.meeting?.state === "recording" ? "meeting" : "idle");
            this.hud.hide();
          }
        } else if (msg.sense === "meeting") {
          this.status.meeting = { state: msg.state, dir: msg.dir };
          this._syncTrayMeta();
          if (msg.state === "recording") {
            this.tray?.setState("meeting");
            this.hud.show("listening", "Recording meeting (mic + system audio)", 3000, () => this._showDictationHud());
          } else if (msg.state === "transcribing") {
            this.tray?.setState("processing");
            this.hud.show("working", "Meeting saved · writing transcript offline", 3000, () => this._showDictationHud());
          } else {
            this.tray?.setState("idle");
          }
        } else if (msg.sense === "ear") {
          this.status.ear = { state: msg.state, ...(msg.status || {}) };
          this.tray?.updateMeta({ earStatus: this.status.ear });
          this.settingsWin?.notify("settings:ear-updated", this.status.ear);
        }
        break;
      case "ear-utterance":
        if (msg.entry?.text) {
          this.earRecent = [msg.entry, ...this.earRecent].slice(0, 12);
        }
        if (msg.status) {
          this.status.ear = { state: msg.status.running ? "listening" : "off", ...msg.status };
          this.tray?.updateMeta({ earStatus: this.status.ear, earRecent: this.earRecent });
          this.settingsWin?.notify("settings:ear-updated", this.status.ear);
        }
        break;
      case "clean-dictation":
        void this._cleanDictation(
          String(msg.rawText || ""),
          msg.fieldContext && typeof msg.fieldContext === "object" ? msg.fieldContext : null,
        ).then((res) => {
          this.child?.postMessage({ type: "clean-reply", id: msg.id, ...res });
        });
        break;
      case "dictation-history-init":
        this.tray?.setHistory({ recent: msg.recent, failed: msg.failed });
        break;
      case "dictation-failed":
        this.tray?.setHistory({ failed: msg.failed });
        break;
      case "dictation-recovered": {
        const texts = (msg.results || []).map((r) => r?.text).filter(Boolean);
        for (const t of texts) this.tray?.addDictation(t);
        if (texts.length) {
          clipboard.writeText(texts.join(" "));
          this.hud.show("", `Recovered ${texts.length} interrupted dictation(s) · copied to clipboard`, 5000);
        }
        break;
      }
      case "dictated": {
        const r = msg.result;
        if (r?.text) this.tray?.addDictation(r.text);
        if (r?.typed && r.typed.ok === false) {
          if (r.typed.reason === "accessibility") {
            this.hud.show("", "Copied to clipboard · grant Accessibility to auto-paste", 5500);
          } else if (r.text) {
            clipboard.writeText(r.text);
            this.hud.show("", "Paste failed · dictation copied to clipboard", 4000);
          }
        } else if (!r?.text && r?.reason === "no-audio") {
          this.hud.show("", "Mic captured no audio · check input device", 2500);
        }
        break;
      }
      case "speech-ready":
        this.tray?.updateMeta({ modelReady: true });
        break;
      case "meeting-recovered":
        this.log(`recovering ${(msg.found || []).length} interrupted meeting(s)`);
        break;
      case "meeting-done":
        this.hud.show("", `Meeting transcript ready (${msg.result?.lines || 0} lines)`, 3500);
        break;
      case "wake":
        this.log(`wake word matched (${msg.phrase})`);
        this.palette.open({ mode: "search", text: msg.question || "" });
        if (msg.question && this.isAiConfigured()) void this._askAiInPalette(msg.question);
        break;
      case "error":
        this.log(`error in ${msg.sense}: ${msg.message}`);
        this.hud.show("", msg.message, 4000);
        break;
    }
  }

  async _retryFailedDictation(failureId) {
    this.tray?.setRetrying(failureId);
    this.hud.show("working", "Retrying dictation…");
    const [frontBefore, fieldBefore] = await Promise.all([
      native.frontApp().catch(() => null),
      native.focusedField().catch(() => null),
    ]);
    try {
      const res = await this._request(
        {
          type: "retry-dictation",
          failureId,
          expectedBundleId: frontBefore?.bundleId || fieldBefore?.bundleId || "",
          fieldContext: fieldBefore && fieldBefore.ok !== false ? fieldBefore : null,
        },
        60000,
      );
      if (res?.ok) {
        if (res.copiedOnly && res.text) {
          clipboard.writeText(res.text);
          this.hud.show("", "Retried · copied to clipboard (active app changed)", 3000);
        } else {
          this.hud.show("", "Retried and pasted dictation", 2000);
        }
      } else {
        this.hud.show("", "Retry found no speech · audio kept", 3500);
      }
    } catch (err) {
      this.hud.show("", `Retry failed: ${err.message}`, 4000);
    } finally {
      this.tray?.setRetrying(null);
    }
  }

  async snip() {
    this.log("snip started");
    try {
      const res = await snipRegion(this.dataDir);
      if (res.cancelled) {
        this.log("snip cancelled");
        return null;
      }
      if (res.empty) {
        this.log(`snip failed: ${res.stderr || "empty image"}`);
        this.hud.show("", "Snip returned empty · grant Screen Recording permission in Settings", 5500);
        return null;
      }
      const copied = await this._writeClipboardImage({ filePath: res.path, dataUrl: res.image }).catch((err) => {
        this.log(`snip clipboard warning: ${err.message}`);
        return false;
      });
      this.log(`snip captured ${res.width || 0}x${res.height || 0} (clipboard=${copied}) -> ${res.path || "memory"}`);
      // Always open the Palette Snip preview (copied to clipboard + saved path + optional AI Q&A).
      this.palette.open({ mode: "snip", image: res.image, path: res.path || "", width: res.width || 0, height: res.height || 0 });
      return res.image;
    } catch (err) {
      this.log(`snip error: ${err.stack || err.message}`);
      this.hud.show("", `Snip error: ${err.message}`, 4000);
      return null;
    }
  }

  async look(question = "Here is what is on my screens right now. What am I looking at?") {
    this.palette.open({ mode: "answer" });
    const shots = await captureScreens(this.dataDir);
    if (!shots.length) {
      this.palette.sendAnswer({ error: "No screens captured. Grant Screen Recording permission in Settings.", done: true, pinned: true });
      return;
    }
    const names = shots.map((s) => `${s.display}: ${s.name}${s.main ? " (main)" : ""}`).join(", ");
    await this._askAiInPalette(`${question}\n\nDisplays: ${names}.`, { images: shots.map((s) => s.image) });
  }

  async snapCamera({ source = "", caller = "palette", reason = "Command Palette snap" } = {}) {
    try {
      const shot = await this.camera.capture({ source, reason, caller });
      await this._writeClipboardImage({ filePath: shot.path, dataUrl: shot.dataUrl }).catch(() => false);
      this.palette.open({ mode: "snip", image: shot.dataUrl, path: shot.path || "", width: shot.width || 0, height: shot.height || 0 });
      return shot;
    } catch (err) {
      this.palette.hide();
      this.hud.show("", err.message || "Camera capture failed", 4500);
      return null;
    }
  }

  async _askAiInPalette(text, { images = [], turnId } = {}) {
    const mySession = this.palette.sessionId;
    const tid = turnId || `t-${Date.now()}`;
    this.palette.askAbort?.abort();
    const ac = new AbortController();
    this.palette.askAbort = ac;
    this.palette.pinned = true;

    const firstImage = images.length === 1 ? images[0] : null;
    if (!this.isAiConfigured()) {
      this.palette.sendAnswer({
        turnId: tid,
        error: "No AI provider configured. Open OpenSenses Settings → Optional AI to add an OpenRouter key or connect local Ollama/LM Studio.",
        needsAiConfig: true,
        done: true,
        pinned: true,
        question: text,
        image: firstImage,
      });
      return;
    }

    this.palette.sendAnswer({ turnId: tid, text: "", status: "Thinking…", pinned: true, question: text, image: firstImage });
    const userMsg = { role: "user", content: aiClient.buildUserContent(text, images) };
    const messages = [
      { role: "system", content: "You are a concise, direct macOS desktop assistant inside OpenSenses. Answer clearly in plain Markdown." },
      ...this.palette.chatHistory,
      userMsg,
    ];

    try {
      const out = await aiClient.askStream({
        aiConfig: this.settings.ai,
        apiKey: this.getApiKey(),
        localApiKey: this.getLocalApiKey(),
        messages,
        signal: ac.signal,
        onDelta: (_d, full, model) => {
          if (mySession !== this.palette.sessionId) return;
          this.palette.sendAnswer({ turnId: tid, text: full, status: "", model, pinned: true, question: text, image: firstImage });
        },
      });
      if (mySession !== this.palette.sessionId) return;
      this.palette.chatHistory.push(userMsg, { role: "assistant", content: out.text });
      this.palette.sendAnswer({ turnId: tid, text: out.text, status: "", model: out.model, done: true, pinned: true, question: text, image: firstImage });
    } catch (err) {
      if (mySession !== this.palette.sessionId || ac.signal.aborted) return;
      this.palette.sendAnswer({ turnId: tid, error: err.message, status: "", done: true, pinned: true, question: text, image: firstImage });
    } finally {
      if (this.palette.askAbort === ac) this.palette.askAbort = null;
    }
  }

  async _runPaletteItem(item, extra = {}) {
    const ALLOWED_TYPES = new Set(["app", "folder", "file", "pane", "url", "clip", "copy", "copy-image", "calc", "action", "term", "sh", "ai", "ai-followup", "snip-send", "sense"]);
    if (!item || typeof item !== "object" || !ALLOWED_TYPES.has(item.type)) return;
    if (item.arg !== undefined && typeof item.arg !== "string") return;
    engine.extras.rememberOpen(item);
    const reveal = (p) => execFile("/usr/bin/open", ["-R", p], (err) => err && shell.showItemInFolder(p));
    switch (item.type) {
      case "app":
        this.palette.hide();
        return extra?.reveal ? reveal(item.arg) : execFile("open", ["-a", item.arg]);
      case "folder":
      case "file":
        this.palette.hide();
        return extra?.reveal ? reveal(item.arg) : shell.openPath(item.arg);
      case "pane":
      case "url":
        this.palette.hide();
        return shell.openExternal(item.arg);
      case "clip":
        if (extra?.reveal && item.clip?.path) {
          this.palette.hide();
          return reveal(item.clip.path);
        }
        if (item.clip) this.clipHistory.restore(item.clip);
        return this.palette.hide();
      case "copy":
      case "calc":
        clipboard.writeText(String(item.arg || ""));
        this.palette.hide();
        this.hud.show("", "Copied to clipboard", 1500);
        return;
      case "copy-image": {
        await this._writeClipboardImage({ filePath: item.arg, dataUrl: extra.image }).catch(() => false);
        this.palette.hide();
        this.hud.show("", "Copied image to clipboard", 1800);
        return;
      }
      case "action": {
        this.palette.hide();
        const cmd = engine.ACTION_CMDS[item.arg];
        if (cmd) execFile(cmd[0], cmd[1]);
        return;
      }
      case "term":
        this.palette.hide();
        return engine.extras.openInTerminal(item.arg);
      case "sh": {
        this.palette.sendAnswer({ text: "", steps: [`Running: ${item.arg}`] });
        const res = await engine.extras.runShell(item.arg);
        return this.palette.sendAnswer({ text: res.text, steps: [], done: true, ...(res.ok ? {} : { error: res.text }) });
      }
      case "ai":
      case "ai-followup": {
        const imgs = item.type === "ai" && wantsScreens(item.arg) ? (await captureScreens(this.dataDir)).map((x) => x.image) : [];
        return this._askAiInPalette(item.arg, { images: imgs, turnId: extra?.turnId });
      }
      case "snip-send":
        return this._askAiInPalette(item.arg || "What is in this image?", { images: extra.image ? [extra.image] : [], turnId: extra?.turnId });
      case "sense":
        return this._runSenseAction(item.arg);
    }
  }

  async _runSenseAction(id) {
    if (id === "dictate") {
      this.palette.hide();
      this.child?.postMessage({ type: "dictate", action: "toggle" });
    } else if (id === "meeting-start") {
      this.palette.hide();
      await this._request({ type: "meeting", action: "start" });
    } else if (id === "meeting-stop") {
      this.palette.hide();
      await this._request({ type: "meeting", action: "stop" });
    } else if (id === "snip") {
      this.palette.hide();
      await this.snip();
    } else if (id === "look") {
      await this.look();
    } else if (id === "camera-snap") {
      await this.snapCamera();
    } else if (id === "camera-toggle") {
      this.palette.hide();
      const next = !this.settings.camera?.enabled;
      this.updateSettings({ camera: { enabled: next } });
      this.hud.show("", `Cameras (Agent Eyes) ${next ? "enabled" : "disabled"}`, 2200);
    } else if (id === "ear-toggle") {
      this.palette.hide();
      const next = !this.settings.ear.enabled;
      this.updateSettings({ ear: { enabled: next }, ...(!next ? { wake: { enabled: false } } : {}) });
    } else if (id === "settings") {
      this.palette.hide();
      this.settingsWin.open("general");
    }
  }

  async _rearmIfInputGranted(perms) {
    const r = this.status.hotkeys.dictate?.reason;
    if ((perms?.accessibilityHelper || perms?.input) && this.status.hotkeys.dictate && !this.status.hotkeys.dictate.ok && (r === "accessibility" || r === "input-monitoring")) {
      this._stopInputPermWatch();
      this.child?.postMessage({ type: "config", settings: this._daemonSettings(), dataDir: this.dataDir, modelsDir: this.modelsDir });
    }
  }

  async _refreshPermissions() {
    const perms = await readPermissions();
    await this._rearmIfInputGranted(perms);
    return perms;
  }

  async _requestPermission(kind) {
    const perms = await requestPermission(kind);
    await this._rearmIfInputGranted(perms);
    if ((kind === "accessibility" || kind === "input") && !(perms.accessibilityHelper || perms.input) && this.settings.hotkeys.dictate) {
      this._watchInputPermission();
    }
    this.tray?.updateMeta({ permissions: perms });
    return perms;
  }

  async _resetAccessibility() {
    await resetAccessibilityEntry();
    const perms = await this._requestPermission("accessibility");
    this.settingsWin?.notify("settings:permissions-updated", perms);
    return perms;
  }

  updateSettings(patch) {
    const next = config.sanitizePatch(this.settings, patch);
    this.settings = next;
    config.save(this.settingsFile, this.settings);
    this._registerHotkeys();
    this._applyDockPolicy();
    this._syncTrayMeta();
    this.child?.postMessage({ type: "config", settings: this._daemonSettings(), dataDir: this.dataDir, modelsDir: this.modelsDir });
    if (this.settings.dictation.hud === false) this.hud.hide();
    if (this.settings.mcp.enabled) void this._startBridge();
    else void this._stopBridge();
    if (patch.retention && this.retention) {
      this.retention.reschedule();
      if (this.settings.retention?.mode !== "infinite") this.retention.sweep();
    }
    return { settings: this.settings, hotkeys: this.status.hotkeys, conflicts: this.status.conflicts };
  }

  async _fullState() {
    const [permissions, daemonStatus, camera] = await Promise.all([
      readPermissions(),
      this._request({ type: "status" }, 5000).catch(() => null),
      this.camera ? this.camera.status().catch(() => null) : Promise.resolve(null),
    ]);
    return {
      settings: this.settings,
      hotkeys: this.status.hotkeys,
      conflicts: this.status.conflicts,
      permissions,
      camera,
      retention: this.retention ? this.retention.stats() : null,
      model: this.models.status(),
      daemon: daemonStatus,
      hasOpenrouterKey: this.secrets.has("openrouterApiKey"),
      hasLocalKey: this.secrets.has("localApiKey"),
      aiConfigured: this.isAiConfigured(),
      mcp: this.getMcpConfig(),
      dataDir: this.dataDir,
    };
  }

  async shutdown() {
    this.quitting = true;
    this._stopInputPermWatch();
    globalShortcut.unregisterAll();
    this.clipHistory?.stop();
    try {
      this.child?.postMessage({ type: "quit" });
    } catch {}
    await this._stopBridge().catch(() => null);
    this.hud.destroy();
    this.palette?.destroy();
    this.settingsWin?.destroy();
    this.tray?.destroy();
    // Final ephemeral sweep runs last so daemon exit / bridge stop logs do not linger.
    this.retention?.stop();
  }
}

module.exports = { Coordinator };
