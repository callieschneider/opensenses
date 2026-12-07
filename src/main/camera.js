// Multi-camera Agent Eyes manager: allowlist-gated webcam discovery, privacy switch,
// per-device serialized capture, and permanent on-disk capture log.
const fs = require("node:fs");
const path = require("node:path");
const defaultNative = require("../daemon/native");
const { slugifyCameraAlias } = require("./config");

function formatDayAndStamp(d = new Date()) {
  const pad = (n, len = 2) => String(n).padStart(len, "0");
  const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const stamp = `${day}T${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`;
  return { day, stamp };
}

function defaultAliasForHardware(dev, existingAliases) {
  let base = slugifyCameraAlias(dev.name || dev.kind || "camera", "camera");
  if (dev.kind === "built-in" && /macbook|facetime/i.test(dev.name || "")) base = "macbook";
  else if (dev.kind === "desk-view") base = "desk-view";
  else if (dev.kind === "continuity") base = "iphone";
  let alias = base;
  let n = 2;
  while (existingAliases.has(alias)) {
    alias = `${base.slice(0, 28)}-${n++}`;
  }
  return alias;
}

class CameraManager {
  constructor({ dataDir, getConfig, nativeApi = defaultNative, appName = "OpenSenses", onBeforeCapture = null, onAfterCapture = null }) {
    this.dataDir = dataDir;
    this.getConfig = getConfig;
    this.native = nativeApi;
    this.appName = appName;
    this.onBeforeCapture = onBeforeCapture;
    this.onAfterCapture = onAfterCapture;
    this._locks = new Map();
  }

  capturesDir() {
    return path.join(this.dataDir, "captures", "camera");
  }

  indexFile() {
    return path.join(this.capturesDir(), "index.jsonl");
  }

  _cfg() {
    const raw = (typeof this.getConfig === "function" ? this.getConfig() : null) || {};
    return {
      enabled: Boolean(raw.enabled),
      defaultSource: typeof raw.defaultSource === "string" ? raw.defaultSource.trim().toLowerCase() : "",
      maxWidth: typeof raw.maxWidth === "number" ? Math.max(400, Math.min(2400, Math.round(raw.maxWidth))) : 1600,
      sources: Array.isArray(raw.sources) ? raw.sources : [],
    };
  }

  async _withDeviceLock(deviceId, fn) {
    const prev = this._locks.get(deviceId) || Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const cleanup = run
      .finally(() => {
        if (this._locks.get(deviceId) === cleanup) this._locks.delete(deviceId);
      })
      .catch(() => {});
    this._locks.set(deviceId, cleanup);
    return run;
  }

  async listHardware() {
    const list = await this.native.cameras().catch(() => []);
    return Array.isArray(list) ? list : [];
  }

  async permissionStatus() {
    const res = await this.native.cameraStatus().catch(() => ({ camera: "unknown" }));
    return res?.camera || "unknown";
  }

  // Settings view: all detected hardware devices merged with any saved (including offline) sources.
  async listForSettings() {
    const cfg = this._cfg();
    const [hardware, permission] = await Promise.all([this.listHardware(), this.permissionStatus()]);
    const hwById = new Map(hardware.map((h) => [h.id, h]));
    const savedById = new Map(cfg.sources.map((s) => [s.deviceId, s]));
    const usedAliases = new Set(cfg.sources.map((s) => s.alias));
    const items = [];

    for (const hw of hardware) {
      const saved = savedById.get(hw.id);
      const alias = saved ? saved.alias : defaultAliasForHardware(hw, usedAliases);
      usedAliases.add(alias);
      items.push({
        deviceId: hw.id,
        deviceName: hw.name,
        kind: hw.kind || "external",
        position: hw.position || "unspecified",
        manufacturer: hw.manufacturer || "",
        online: hw.connected !== false && !hw.suspended,
        configured: Boolean(saved),
        enabled: Boolean(saved?.enabled),
        alias,
        notes: saved?.notes || "",
        isDefault: Boolean(saved?.enabled && cfg.defaultSource === saved.alias),
      });
    }

    for (const saved of cfg.sources) {
      if (hwById.has(saved.deviceId)) continue;
      items.push({
        deviceId: saved.deviceId,
        deviceName: saved.deviceName || "Saved Camera",
        kind: "external",
        position: "unspecified",
        manufacturer: "",
        online: false,
        configured: true,
        enabled: Boolean(saved.enabled),
        alias: saved.alias,
        notes: saved.notes || "",
        isDefault: Boolean(saved.enabled && cfg.defaultSource === saved.alias),
      });
    }

    return {
      enabled: cfg.enabled,
      permission,
      defaultSource: cfg.defaultSource,
      maxWidth: cfg.maxWidth,
      capturesDir: this.capturesDir(),
      cameras: items,
    };
  }

  // Agent view: strictly only user-enabled cameras. Unlisted hardware devices are never exposed.
  async listEnabledForAgents() {
    const cfg = this._cfg();
    const [hardware, permission] = await Promise.all([this.listHardware(), this.permissionStatus()]);
    const hwById = new Map(hardware.map((h) => [h.id, h]));
    const enabledSources = cfg.sources.filter((s) => s.enabled);
    const cameras = enabledSources.map((s) => {
      const hw = hwById.get(s.deviceId);
      const online = Boolean(hw && hw.connected !== false && !hw.suspended);
      return {
        alias: s.alias,
        deviceName: hw?.name || s.deviceName || "Camera",
        kind: hw?.kind || "external",
        notes: s.notes || "",
        online,
        isDefault: cfg.defaultSource ? cfg.defaultSource === s.alias : enabledSources.length === 1,
      };
    });
    return {
      enabled: cfg.enabled,
      privacyBlocked: !cfg.enabled,
      permission,
      defaultSource: cfg.defaultSource || (enabledSources.length === 1 ? enabledSources[0].alias : ""),
      capturesDir: this.capturesDir(),
      cameras,
    };
  }

  async status() {
    const info = await this.listEnabledForAgents();
    const cfg = this._cfg();
    const onlineCount = info.cameras.filter((c) => c.online).length;
    return {
      enabled: info.enabled,
      privacyBlocked: info.privacyBlocked,
      permission: info.permission,
      defaultSource: info.defaultSource,
      configuredCount: cfg.sources.length,
      enabledCount: info.cameras.length,
      onlineCount,
      capturesDir: info.capturesDir,
      cameras: info.cameras,
    };
  }

  resolveSource(requestedAlias, sources) {
    const enabledSources = (Array.isArray(sources) ? sources : []).filter((s) => s.enabled);
    if (!enabledSources.length) {
      throw new Error(`No cameras are enabled in ${this.appName}. Open Settings -> Cameras to enable and name a camera.`);
    }
    const req = String(requestedAlias || "").trim().toLowerCase();
    if (req) {
      const match = enabledSources.find((s) => s.alias.toLowerCase() === req);
      if (!match) {
        const names = enabledSources.map((s) => s.alias).join(", ");
        throw new Error(`Unknown or disabled camera "${requestedAlias}". Enabled cameras: ${names}.`);
      }
      return match;
    }
    const cfg = this._cfg();
    if (cfg.defaultSource) {
      const def = enabledSources.find((s) => s.alias.toLowerCase() === cfg.defaultSource);
      if (def) return def;
    }
    if (enabledSources.length === 1) return enabledSources[0];
    const names = enabledSources.map((s) => s.alias).join(", ");
    throw new Error(`Multiple cameras are enabled (${names}) and no default is set. Pass source with one of those aliases.`);
  }

  async capture({ source = "", reason = "", maxWidth, warmupMs = 650, caller = "mcp" } = {}) {
    const cfg = this._cfg();
    if (!cfg.enabled) {
      throw new Error(`Cameras (Agent Eyes) are turned off in ${this.appName}. Ask the user to enable Cameras in the menu bar or Settings.`);
    }
    const permission = await this.permissionStatus();
    if (permission !== "granted") {
      throw new Error(`Camera permission is ${permission} for ${this.appName}. Grant Camera access in macOS System Settings -> Privacy & Security -> Camera.`);
    }
    const target = this.resolveSource(source, cfg.sources);
    const hardware = await this.listHardware();
    const hw = hardware.find((h) => h.id === target.deviceId);
    if (!hw || hw.connected === false || hw.suspended) {
      throw new Error(`Camera "${target.alias}" (${target.deviceName}) is currently offline or unplugged.`);
    }

    const widthLimit = Math.max(400, Math.min(2400, Math.round(Number(maxWidth) || cfg.maxWidth || 1600)));
    const settleMs = Math.max(0, Math.min(4000, Math.round(Number(warmupMs ?? 650))));
    const timeoutMs = hw.kind === "continuity" ? 16000 : 12000;
    const cleanReason = String(reason || "").replace(/\s+/g, " ").trim().slice(0, 160);

    return this._withDeviceLock(target.deviceId, async () => {
      // Re-verify privacy switch and per-camera allowlist after acquiring the lock so
      // turning Cameras off stops queued captures before opening the device.
      const liveCfg = this._cfg();
      if (!liveCfg.enabled) {
        throw new Error(`Cameras (Agent Eyes) are turned off in ${this.appName}. Ask the user to enable Cameras in the menu bar or Settings.`);
      }
      const liveTarget = liveCfg.sources.find((s) => s.deviceId === target.deviceId && s.enabled);
      if (!liveTarget) {
        throw new Error(`Camera "${target.alias}" was disabled before capture started.`);
      }

      const now = new Date();
      const { day, stamp } = formatDayAndStamp(now);
      const dayDir = path.join(this.capturesDir(), day);
      fs.mkdirSync(dayDir, { recursive: true });
      const safeAlias = slugifyCameraAlias(liveTarget.alias, "camera");
      const outPath = path.join(dayDir, `${stamp}-${safeAlias}.jpg`);

      this.onBeforeCapture?.({ alias: liveTarget.alias, deviceName: hw.name, reason: cleanReason, caller });
      let res;
      let capturedOk = false;
      let errMsg = "";
      try {
        res = await this.native.cameraCapture({
          deviceId: liveTarget.deviceId,
          outPath,
          maxWidth: widthLimit,
          quality: 85,
          warmupMs: settleMs,
          timeoutMs,
        });
        capturedOk = Boolean(res?.ok && fs.existsSync(outPath));
        if (!capturedOk) errMsg = res?.error || `Camera "${liveTarget.alias}" failed to capture a frame.`;
      } catch (err) {
        errMsg = err?.message || String(err);
        throw err;
      } finally {
        this.onAfterCapture?.({ alias: liveTarget.alias, deviceName: hw.name, reason: cleanReason, caller, ok: capturedOk, error: errMsg });
      }

      if (!capturedOk) {
        throw new Error(errMsg);
      }
      const bytesBuf = fs.readFileSync(outPath);
      const base64 = bytesBuf.toString("base64");
      const capturedAt = now.toISOString();
      const record = {
        at: capturedAt,
        alias: liveTarget.alias,
        deviceName: hw.name || liveTarget.deviceName,
        notes: liveTarget.notes || "",
        width: res.width || 0,
        height: res.height || 0,
        bytes: bytesBuf.length,
        reason: cleanReason,
        caller,
        path: outPath,
      };
      try {
        fs.mkdirSync(this.capturesDir(), { recursive: true });
        fs.appendFileSync(this.indexFile(), JSON.stringify(record) + "\n");
      } catch {}

      return {
        ...record,
        frames: res.frames || 0,
        elapsedMs: res.elapsedMs || 0,
        mimeType: "image/jpeg",
        base64,
        dataUrl: `data:image/jpeg;base64,${base64}`,
      };
    });
  }

  // Framing test inside Settings: works even while the agent privacy switch is OFF and does not write to index.jsonl.
  async previewDevice({ deviceId, maxWidth = 1024 } = {}) {
    const id = String(deviceId || "").trim();
    if (!id) throw new Error("Missing deviceId.");
    const permission = await this.permissionStatus();
    if (permission !== "granted") {
      throw new Error(`Camera permission is ${permission}. Click Grant on Camera in Setup & Permissions first.`);
    }
    const hardware = await this.listHardware();
    const hw = hardware.find((h) => h.id === id);
    if (!hw || hw.connected === false || hw.suspended) {
      throw new Error("That camera is currently offline or unplugged.");
    }
    return this._withDeviceLock(id, async () => {
      fs.mkdirSync(this.capturesDir(), { recursive: true });
      const tmpPath = path.join(this.capturesDir(), `.preview-${Date.now()}.jpg`);
      this.onBeforeCapture?.({ alias: hw.name, deviceName: hw.name, reason: "Settings preview", caller: "settings" });
      let ok = false;
      let errMsg = "";
      try {
        const res = await this.native.cameraCapture({
          deviceId: id,
          outPath: tmpPath,
          maxWidth: Math.max(400, Math.min(1600, Math.round(Number(maxWidth) || 1024))),
          quality: 82,
          warmupMs: 650,
          timeoutMs: hw.kind === "continuity" ? 16000 : 12000,
        });
        if (!res?.ok || !fs.existsSync(tmpPath)) {
          errMsg = res?.error || "Camera preview capture failed.";
          throw new Error(errMsg);
        }
        ok = true;
        const buf = fs.readFileSync(tmpPath);
        const base64 = buf.toString("base64");
        return {
          deviceId: id,
          deviceName: hw.name,
          width: res.width || 0,
          height: res.height || 0,
          bytes: buf.length,
          dataUrl: `data:image/jpeg;base64,${base64}`,
        };
      } catch (err) {
        if (!errMsg) errMsg = err?.message || String(err);
        throw err;
      } finally {
        this.onAfterCapture?.({ alias: hw.name, deviceName: hw.name, reason: "Settings preview", caller: "settings", ok, error: errMsg });
        try {
          fs.unlinkSync(tmpPath);
        } catch {}
      }
    });
  }

  recentCaptures({ source = "", limit = 20, forAgents = false } = {}) {
    const max = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
    const filterAlias = String(source || "").trim().toLowerCase();
    let allowedAliases = null;
    if (forAgents) {
      const cfg = this._cfg();
      if (!cfg.enabled) return [];
      allowedAliases = new Set(cfg.sources.filter((s) => s.enabled).map((s) => s.alias.toLowerCase()));
      if (!allowedAliases.size) return [];
    }
    let lines = [];
    try {
      lines = fs.readFileSync(this.indexFile(), "utf8").split("\n").filter(Boolean);
    } catch {
      return [];
    }
    const out = [];
    for (let i = lines.length - 1; i >= 0 && out.length < max; i--) {
      let rec;
      try {
        rec = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      if (!rec?.path) continue;
      const aliasLower = String(rec.alias || "").toLowerCase();
      if (allowedAliases && !allowedAliases.has(aliasLower)) continue;
      if (filterAlias && aliasLower !== filterAlias) continue;
      out.push({ ...rec, exists: fs.existsSync(rec.path) });
    }
    return out;
  }
}

module.exports = { CameraManager, defaultAliasForHardware };
