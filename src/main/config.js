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
    hud: true,
    handsFree: true,
    holdMs: 350,
  },
  ear: {
    enabled: false,
  },
  wake: {
    enabled: false,
    phrase: "hey computer",
  },
  ai: {
    provider: "none", // "none" | "openrouter" | "local"
    openrouterModel: "google/gemini-2.5-flash",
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

function sanitizePatch(current, patch) {
  if (!patch || typeof patch !== "object") throw new Error("Invalid settings patch.");
  const next = merge(current, {
    ...(patch.hotkeys && typeof patch.hotkeys === "object" ? { hotkeys: patch.hotkeys } : {}),
    ...(patch.dictation && typeof patch.dictation === "object"
      ? {
          dictation: {
            ...(patch.dictation.enabled !== undefined ? { enabled: Boolean(patch.dictation.enabled) } : {}),
            ...(patch.dictation.cleanup !== undefined ? { cleanup: Boolean(patch.dictation.cleanup) } : {}),
            ...(patch.dictation.hud !== undefined ? { hud: Boolean(patch.dictation.hud) } : {}),
            ...(patch.dictation.handsFree !== undefined ? { handsFree: Boolean(patch.dictation.handsFree) } : {}),
            ...(typeof patch.dictation.holdMs === "number"
              ? { holdMs: Math.max(150, Math.min(800, Math.round(patch.dictation.holdMs))) }
              : {}),
          },
        }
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

module.exports = { DEFAULTS, merge, load, save, normalize, knownTakers, conflicts, sanitizePatch };
