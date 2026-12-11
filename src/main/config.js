// Persistent local configuration (settings.json) and macOS hotkey conflict detection.
const fs = require("node:fs");
const path = require("node:path");

const DEFAULTS = {
  hotkeys: {
    dictate: "Fn",
    palette: "Command+Space",
    snip: "Command+Shift+2",
  },
  dictation: {
    enabled: true,
    cleanup: true,
    smartFormatting: true,
    hud: true,
    handsFree: true,
    holdMs: 350,
  },
  palette: {
    enabled: true,
  },
  snip: {
    enabled: true,
  },
  ear: {
    enabled: true,
  },
  wake: {
    enabled: true,
    phrase: "hey computer",
  },
  camera: {
    enabled: true,
    defaultSource: "",
    maxWidth: 1600,
    sources: [],
  },
  retention: {
    mode: "infinite", // "infinite" | "days" | "ephemeral"
    days: 30,
    ephemeralSeconds: 60,
    includeMeetings: false,
  },
  ai: {
    provider: "none", // "none" | "openrouter" | "local"
    openrouterModel: "google/gemini-3.8-flash",
    localBaseUrl: "http://127.0.0.1:11434/v1",
    localModel: "llama3.2",
    cleanupWithAi: true,
  },
  mcp: {
    enabled: true,
  },
  ui: {
    showDockIcon: false,
    onboardingDismissed: false,
  },
};

function merge(base, over) {
  if (!over || typeof over !== "object" || Array.isArray(over)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = base[k] && typeof base[k] === "object" && !Array.isArray(base[k]) ? merge(base[k], v) : v;
  }
  return out;
}

function load(dir) {
  const file = path.join(dir, "settings.json");
  let saved = null;
  try {
    saved = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") {
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, JSON.stringify(DEFAULTS, null, 2) + "\n");
      } catch {}
    }
  }
  return { file, settings: merge(DEFAULTS, saved) };
}

function save(file, settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

const MOD_ORDER = ["control", "option", "shift", "command"];

function normalize(accel) {
  const parts = String(accel || "")
    .split("+")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const mods = new Set();
  let key = "";
  for (const p of parts) {
    if (["cmd", "command", "commandorcontrol", "cmdorctrl", "super", "meta"].includes(p)) mods.add("command");
    else if (["ctrl", "control"].includes(p)) mods.add("control");
    else if (["alt", "option", "opt"].includes(p)) mods.add("option");
    else if (p === "shift") mods.add("shift");
    else key = p;
  }
  return [...MOD_ORDER.filter((m) => mods.has(m)), key].join("+");
}

const SYSTEM_SHORTCUTS = [
  ["control+space", "macOS input sources"],
  ["shift+command+3", "macOS screenshot"],
  ["shift+command+4", "macOS screenshot"],
  ["shift+command+5", "macOS screenshot"],
  ["control+command+q", "macOS lock screen"],
  ["option+command+space", "Finder search window"],
];

function knownTakers() {
  return new Map(SYSTEM_SHORTCUTS);
}

function conflicts(hotkeys, takers = knownTakers()) {
  const out = {};
  const seen = new Map();
  for (const [id, accel] of Object.entries(hotkeys || {})) {
    if (!accel) continue;
    const n = normalize(accel);
    if (takers.has(n)) out[id] = takers.get(n);
    else if (seen.has(n)) out[id] = `OpenSenses ${seen.get(n)} shortcut`;
    seen.set(n, id);
  }
  return out;
}

function slugifyCameraAlias(raw, fallback = "camera") {
  const cleaned = String(raw || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || fallback;
}

function sanitizeCameraSources(list) {
  if (!Array.isArray(list)) return [];
  const seenIds = new Set();
  const seenAliases = new Set();
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const deviceId = String(item.deviceId || "").trim().slice(0, 200);
    if (!deviceId || seenIds.has(deviceId)) continue;
    seenIds.add(deviceId);
    const deviceName = String(item.deviceName || "Camera").trim().slice(0, 120) || "Camera";
    let base = slugifyCameraAlias(item.alias || deviceName, "camera");
    let alias = base;
    let n = 2;
    while (seenAliases.has(alias)) {
      alias = `${base.slice(0, 28)}-${n++}`;
    }
    seenAliases.add(alias);
    out.push({
      alias,
      deviceId,
      deviceName,
      notes: String(item.notes || "").trim().slice(0, 200),
      enabled: Boolean(item.enabled),
    });
  }
  return out;
}

function sanitizePatch(current, patch) {
  if (!patch || typeof patch !== "object") throw new Error("Invalid settings patch.");
  const sanitizedSources = Array.isArray(patch.camera?.sources)
    ? sanitizeCameraSources(patch.camera.sources)
    : Array.isArray(current.camera?.sources)
      ? current.camera.sources
      : [];
  let nextDefaultSource;
  if (patch.camera && typeof patch.camera === "object") {
    if (typeof patch.camera.defaultDeviceId === "string" && patch.camera.defaultDeviceId.trim()) {
      const byDev = sanitizedSources.find((s) => s.deviceId === patch.camera.defaultDeviceId.trim() && s.enabled);
      nextDefaultSource = byDev ? byDev.alias : "";
    } else if (typeof patch.camera.defaultSource === "string") {
      const want = patch.camera.defaultSource.trim() ? slugifyCameraAlias(patch.camera.defaultSource, "") : "";
      nextDefaultSource = want && sanitizedSources.some((s) => s.alias === want && s.enabled) ? want : "";
    } else if (Array.isArray(patch.camera.sources)) {
      const curDef = current.camera?.defaultSource || "";
      nextDefaultSource = curDef && sanitizedSources.some((s) => s.alias === curDef && s.enabled) ? curDef : "";
    }
  }
  const cameraPatch =
    patch.camera && typeof patch.camera === "object"
      ? {
          camera: {
            ...(patch.camera.enabled !== undefined ? { enabled: Boolean(patch.camera.enabled) } : {}),
            ...(nextDefaultSource !== undefined ? { defaultSource: nextDefaultSource } : {}),
            ...(typeof patch.camera.maxWidth === "number"
              ? { maxWidth: Math.max(400, Math.min(2400, Math.round(patch.camera.maxWidth))) }
              : {}),
            ...(Array.isArray(patch.camera.sources) ? { sources: sanitizedSources } : {}),
          },
        }
      : {};
  const retentionPatch =
    patch.retention && typeof patch.retention === "object"
      ? {
          retention: {
            ...(["infinite", "days", "ephemeral"].includes(patch.retention.mode) ? { mode: patch.retention.mode } : {}),
            ...(typeof patch.retention.days === "number" && Number.isFinite(patch.retention.days)
              ? { days: Math.max(1, Math.min(3650, Math.round(patch.retention.days))) }
              : {}),
            ...(typeof patch.retention.ephemeralSeconds === "number" && Number.isFinite(patch.retention.ephemeralSeconds)
              ? { ephemeralSeconds: Math.max(5, Math.min(3600, Math.round(patch.retention.ephemeralSeconds))) }
              : {}),
            ...(patch.retention.includeMeetings !== undefined ? { includeMeetings: Boolean(patch.retention.includeMeetings) } : {}),
          },
        }
      : {};
  const next = merge(current, {
    ...(patch.hotkeys && typeof patch.hotkeys === "object" ? { hotkeys: patch.hotkeys } : {}),
    ...cameraPatch,
    ...retentionPatch,
    ...(patch.dictation && typeof patch.dictation === "object"
      ? {
          dictation: {
            ...(patch.dictation.enabled !== undefined ? { enabled: Boolean(patch.dictation.enabled) } : {}),
            ...(patch.dictation.cleanup !== undefined ? { cleanup: Boolean(patch.dictation.cleanup) } : {}),
            ...(patch.dictation.smartFormatting !== undefined ? { smartFormatting: Boolean(patch.dictation.smartFormatting) } : {}),
            ...(patch.dictation.hud !== undefined ? { hud: Boolean(patch.dictation.hud) } : {}),
            ...(patch.dictation.handsFree !== undefined ? { handsFree: Boolean(patch.dictation.handsFree) } : {}),
            ...(typeof patch.dictation.holdMs === "number"
              ? { holdMs: Math.max(150, Math.min(800, Math.round(patch.dictation.holdMs))) }
              : {}),
          },
        }
      : {}),
    ...(patch.palette && typeof patch.palette === "object" && patch.palette.enabled !== undefined
      ? { palette: { enabled: Boolean(patch.palette.enabled) } }
      : {}),
    ...(patch.snip && typeof patch.snip === "object" && patch.snip.enabled !== undefined
      ? { snip: { enabled: Boolean(patch.snip.enabled) } }
      : {}),
    ...(patch.ear && typeof patch.ear === "object" ? { ear: { enabled: Boolean(patch.ear.enabled) } } : {}),
    ...(patch.wake && typeof patch.wake === "object"
      ? {
          wake: {
            ...(patch.wake.enabled !== undefined ? { enabled: Boolean(patch.wake.enabled) } : {}),
            ...(typeof patch.wake.phrase === "string" && patch.wake.phrase.trim()
              ? { phrase: patch.wake.phrase.trim().slice(0, 120) }
              : {}),
          },
        }
      : {}),
    ...(patch.ai && typeof patch.ai === "object"
      ? {
          ai: {
            ...(["none", "openrouter", "local"].includes(patch.ai.provider) ? { provider: patch.ai.provider } : {}),
            ...(typeof patch.ai.openrouterModel === "string" && patch.ai.openrouterModel.trim()
              ? { openrouterModel: patch.ai.openrouterModel.trim().slice(0, 160) }
              : {}),
            ...(typeof patch.ai.localBaseUrl === "string" && patch.ai.localBaseUrl.trim()
              ? { localBaseUrl: patch.ai.localBaseUrl.trim().replace(/\/+$/, "").slice(0, 200) }
              : {}),
            ...(typeof patch.ai.localModel === "string" && patch.ai.localModel.trim()
              ? { localModel: patch.ai.localModel.trim().slice(0, 160) }
              : {}),
            ...(patch.ai.cleanupWithAi !== undefined ? { cleanupWithAi: Boolean(patch.ai.cleanupWithAi) } : {}),
          },
        }
      : {}),
    ...(patch.mcp && typeof patch.mcp === "object"
      ? { mcp: { ...(patch.mcp.enabled !== undefined ? { enabled: Boolean(patch.mcp.enabled) } : {}) } }
      : {}),
    ...(patch.ui && typeof patch.ui === "object"
      ? {
          ui: {
            ...(patch.ui.showDockIcon !== undefined ? { showDockIcon: Boolean(patch.ui.showDockIcon) } : {}),
            ...(patch.ui.onboardingDismissed !== undefined ? { onboardingDismissed: Boolean(patch.ui.onboardingDismissed) } : {}),
          },
        }
      : {}),
  });

  for (const k of Object.keys(DEFAULTS.hotkeys)) {
    next.hotkeys[k] = typeof next.hotkeys[k] === "string" ? next.hotkeys[k].trim().slice(0, 64) : "";
  }
  return next;
}

module.exports = { DEFAULTS, merge, load, save, normalize, knownTakers, conflicts, sanitizePatch, slugifyCameraAlias, sanitizeCameraSources };
