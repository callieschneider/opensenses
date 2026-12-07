// Renderer controller for the local OpenSenses Settings & First-Run Onboarding window.
const api = window.opensensesSettings;

const PERM_SPECS = [
  { key: "mic", req: "mic", name: "Microphone", desc: "Required for offline dictation, Shared Ear, and meeting recording." },
  { key: "camera", req: "camera", name: "Camera", desc: "Optional. Needed only for webcams you enable in Cameras (Agent Eyes)." },
  { key: "input", req: "input", name: "Input Monitoring", desc: "Required for the global Fn push-to-talk hotkey." },
  { key: "accessibility", req: "accessibility", name: "Accessibility", desc: "Required to auto-paste dictated text into the active app." },
  { key: "screen", req: "screen", name: "Screen Recording", desc: "Optional. Needed only for Snip, Look at Screens, and capture_screen MCP tool." },
  { key: "systemAudio", req: "system-audio", name: "System Audio Recording", desc: "Optional. Needed only to capture remote voices during 2-channel meetings." },
];

let state = null;
let dictTerms = [];
let cameraState = null;

function selectTab(tab) {
  const valid = ["setup", "general", "cameras", "ear", "dictionary", "retention", "mcp", "ai"].includes(tab) ? tab : "setup";
  document.querySelectorAll("#nav button").forEach((b) => b.classList.toggle("active", b.dataset.tab === valid));
  document.querySelectorAll(".tab-panel").forEach((p) => (p.hidden = p.dataset.panel !== valid));
  if (valid === "cameras") void loadCameras();
}

function fmtBytes(n) {
  if (!n) return "0 MB";
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function renderModel(m) {
  if (!m) return;
  const badge = document.getElementById("modelBadge");
  const wrap = document.getElementById("modelProgressWrap");
  const fill = document.getElementById("modelProgressFill");
  const meta = document.getElementById("modelProgressMeta");
  const errEl = document.getElementById("modelError");
  const dlBtn = document.getElementById("downloadModelBtn");
  const cancelBtn = document.getElementById("cancelModelBtn");

  errEl.hidden = !m.error;
  errEl.textContent = m.error || "";

  if (m.installed || m.phase === "ready") {
    badge.textContent = "Ready";
    badge.className = "badge ok";
    wrap.hidden = true;
    dlBtn.hidden = true;
    cancelBtn.hidden = true;
  } else if (["downloading", "verifying", "extracting"].includes(m.phase)) {
    badge.textContent = m.phase === "verifying" ? "Verifying SHA256…" : m.phase === "extracting" ? "Extracting…" : `${m.percent}%`;
    badge.className = "badge warn";
    wrap.hidden = false;
    fill.style.width = `${m.percent}%`;
    meta.textContent =
      m.phase === "downloading"
        ? `${fmtBytes(m.downloadedBytes)} / ${fmtBytes(m.totalBytes)} (${m.percent}%)`
        : m.phase === "verifying"
          ? "Verifying SHA256 integrity checksum…"
          : "Extracting ONNX model files…";
    dlBtn.hidden = true;
    cancelBtn.hidden = m.phase !== "downloading";
  } else {
    badge.textContent = "Not downloaded";
    badge.className = "badge warn";
    wrap.hidden = true;
    dlBtn.hidden = false;
    cancelBtn.hidden = true;
  }
}

function renderPermissions(perms) {
  const list = document.getElementById("permList");
  list.textContent = "";
  for (const spec of PERM_SPECS) {
    const val = perms?.[spec.key];
    const granted = val === true || val === "granted";
    const row = document.createElement("div");
    row.className = "perm-row";
    const info = document.createElement("div");
    info.className = "perm-info";
    const name = document.createElement("span");
    name.className = "perm-name";
    name.textContent = spec.name;
    const desc = document.createElement("span");
    desc.className = "perm-desc";
    desc.textContent = spec.desc;
    info.append(name, desc);

    const right = document.createElement("div");
    right.className = "perm-right";
    const badge = document.createElement("span");
    badge.className = "badge " + (granted ? "ok" : "warn");
    badge.textContent = granted ? "Granted" : val === "not-asked" ? "Not asked" : "Required";
    right.append(badge);
    if (!granted) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn";
      btn.textContent = "Grant";
      btn.addEventListener("click", async () => {
        const next = await api.requestPermission(spec.req);
        renderPermissions(next);
      });
      right.append(btn);
    }
    row.append(info, right);
    list.append(row);
  }
}

function renderDictionary() {
  const box = document.getElementById("dictList");
  box.textContent = "";
  if (!dictTerms.length) {
    const p = document.createElement("p");
    p.className = "muted small";
    p.textContent = "No custom terms yet. Add names, projects, or jargon above.";
    box.append(p);
    return;
  }
  for (const t of dictTerms) {
    const row = document.createElement("div");
    row.className = "dict-row";
    const left = document.createElement("div");
    const canon = document.createElement("div");
    canon.className = "dict-canon";
    canon.textContent = t.canonical + (t.muted ? " (muted)" : "");
    const alias = document.createElement("div");
    alias.className = "dict-alias";
    alias.textContent = `${t.mode === "always" ? "Always (offline)" : "Context (AI)"} · ${(t.aliases || []).join(", ") || "no aliases"}`;
    left.append(canon, alias);

    const actions = document.createElement("div");
    actions.className = "row-actions";
    const muteBtn = document.createElement("button");
    muteBtn.type = "button";
    muteBtn.className = "btn";
    muteBtn.textContent = t.muted ? "Unmute" : "Mute";
    muteBtn.addEventListener("click", async () => {
      await api.dictUpsert({ ...t, muted: !t.muted });
      dictTerms = await api.dictList();
      renderDictionary();
    });
    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn danger";
    delBtn.textContent = "Delete";
    delBtn.addEventListener("click", async () => {
      await api.dictRemove(t.id);
      dictTerms = await api.dictList();
      renderDictionary();
    });
    actions.append(muteBtn, delBtn);
    row.append(left, actions);
    box.append(row);
  }
}

function setCameraError(msg) {
  const el = document.getElementById("cameraError");
  if (!el) return;
  const clean = String(msg || "").replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, "");
  el.hidden = !clean;
  el.textContent = clean;
}

async function saveCameraSources(nextSources, { defaultSource, defaultDeviceId } = {}) {
  const patch = { camera: { sources: nextSources } };
  if (typeof defaultDeviceId === "string" && defaultDeviceId) patch.camera.defaultDeviceId = defaultDeviceId;
  else if (typeof defaultSource === "string") patch.camera.defaultSource = defaultSource;
  await savePatch(patch);
  await loadCameras();
}

function renderCameras() {
  if (!cameraState) return;
  document.getElementById("optCameraEnabled").checked = Boolean(cameraState.enabled);
  const meta = document.getElementById("cameraMetaLine");
  const permLabel = cameraState.permission === "granted" ? "Permission granted" : `Camera permission: ${cameraState.permission}`;
  meta.textContent = `${permLabel} · Captures saved in ${cameraState.capturesDir}`;

  const box = document.getElementById("cameraList");
  box.textContent = "";
  const list = cameraState.cameras || [];
  if (!list.length) {
    const p = document.createElement("p");
    p.className = "muted small";
    p.textContent = "No cameras detected yet. Plug in a webcam or enable Continuity Camera, then click Refresh Cameras.";
    box.append(p);
    return;
  }

  const buildPayload = (overrideDeviceId, updater, forgetId = null) => {
    const saved = Array.isArray(state?.settings?.camera?.sources) ? state.settings.camera.sources : [];
    const byId = new Map(saved.map((s) => [s.deviceId, { ...s }]));
    if (forgetId) {
      byId.delete(forgetId);
    } else if (overrideDeviceId) {
      const uiCam = list.find((c) => c.deviceId === overrideDeviceId);
      const cur = byId.get(overrideDeviceId) || {
        deviceId: overrideDeviceId,
        deviceName: uiCam?.deviceName || "Camera",
        alias: uiCam?.alias || "camera",
        notes: uiCam?.notes || "",
        enabled: false,
      };
      byId.set(overrideDeviceId, updater(cur));
    }
    return [...byId.values()];
  };

  for (const cam of list) {
    const row = document.createElement("div");
    row.className = "cam-row";

    const head = document.createElement("div");
    head.className = "cam-head";
    const title = document.createElement("div");
    title.className = "cam-title";

    const enableWrap = document.createElement("label");
    enableWrap.className = "toggle";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = Boolean(cam.enabled);
    cb.addEventListener("change", async () => {
      setCameraError("");
      const sources = buildPayload(cam.deviceId, (c) => ({ ...c, enabled: cb.checked }));
      await saveCameraSources(sources, !cb.checked && cam.isDefault ? { defaultSource: "" } : {});
    });
    const nameSpan = document.createElement("span");
    nameSpan.textContent = cam.deviceName;
    nameSpan.style.fontWeight = "600";
    enableWrap.append(cb, nameSpan);

    const statusBadge = document.createElement("span");
    statusBadge.className = "badge " + (cam.online ? "ok" : "warn");
    statusBadge.textContent = cam.online ? `${cam.kind || "camera"} · online` : "offline";
    title.append(enableWrap, statusBadge);

    const actions = document.createElement("div");
    actions.className = "row-actions";

    const defBtn = document.createElement("button");
    defBtn.type = "button";
    defBtn.className = "btn" + (cam.isDefault ? " primary" : "");
    defBtn.textContent = cam.isDefault ? "Default" : "Set Default";
    defBtn.disabled = !cam.enabled || cam.isDefault;
    defBtn.addEventListener("click", async () => {
      setCameraError("");
      await savePatch({ camera: { defaultDeviceId: cam.deviceId } });
      await loadCameras();
    });

    const snapBtn = document.createElement("button");
    snapBtn.type = "button";
    snapBtn.className = "btn";
    snapBtn.textContent = "Test Snap";
    snapBtn.disabled = !cam.online;
    snapBtn.addEventListener("click", async () => {
      setCameraError("");
      snapBtn.disabled = true;
      snapBtn.textContent = "Snapping…";
      try {
        const res = await api.cameraPreview(cam.deviceId);
        document.getElementById("cameraPreviewTitle").textContent = `${cam.alias} (${res.deviceName} · ${res.width}×${res.height})`;
        document.getElementById("cameraPreviewImg").src = res.dataUrl;
        document.getElementById("cameraPreviewCard").hidden = false;
      } catch (err) {
        setCameraError(err.message || "Preview failed.");
      } finally {
        snapBtn.disabled = !cam.online;
        snapBtn.textContent = "Test Snap";
      }
    });

    actions.append(defBtn, snapBtn);
    if (!cam.online && cam.configured) {
      const forgetBtn = document.createElement("button");
      forgetBtn.type = "button";
      forgetBtn.className = "btn danger";
      forgetBtn.textContent = "Forget";
      forgetBtn.addEventListener("click", async () => {
        const sources = buildPayload(null, null, cam.deviceId);
        await saveCameraSources(sources, cam.isDefault ? { defaultSource: "" } : {});
      });
      actions.append(forgetBtn);
    }

    head.append(title, actions);

    const fields = document.createElement("div");
    fields.className = "cam-fields";

    const aliasLbl = document.createElement("label");
    aliasLbl.textContent = "Agent alias";
    const aliasInput = document.createElement("input");
    aliasInput.type = "text";
    aliasInput.value = cam.alias || "";
    aliasInput.placeholder = "desk";
    aliasLbl.append(aliasInput);

    const notesLbl = document.createElement("label");
    notesLbl.textContent = "What this camera points at (read by agents)";
    const notesInput = document.createElement("input");
    notesInput.type = "text";
    notesInput.value = cam.notes || "";
    notesInput.placeholder = "e.g. Overhead workbench cam or MacBook desk cam";
    notesLbl.append(notesInput);

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "btn";
    saveBtn.textContent = "Save";
    const commitMeta = async () => {
      setCameraError("");
      const wasDefault = cam.isDefault;
      const prevAlias = cam.alias;
      const nextAlias = aliasInput.value.trim() || prevAlias;
      const sources = buildPayload(cam.deviceId, (c) => ({ ...c, alias: nextAlias, notes: notesInput.value.trim() }));
      await saveCameraSources(sources, wasDefault ? { defaultDeviceId: cam.deviceId } : {});
    };
    saveBtn.addEventListener("click", commitMeta);
    aliasInput.addEventListener("change", commitMeta);
    notesInput.addEventListener("change", commitMeta);

    fields.append(aliasLbl, notesLbl, saveBtn);
    row.append(head, fields);
    box.append(row);
  }
}

async function loadCameras() {
  try {
    cameraState = await api.cameraList();
    renderCameras();
  } catch (err) {
    setCameraError(err.message || "Could not list cameras.");
  }
}

function syncRetentionVisibility(mode) {
  document.getElementById("retentionDaysRow").hidden = mode !== "days";
  document.getElementById("retentionEphemeralRow").hidden = mode !== "ephemeral";
}

function renderRetention(ret) {
  if (!ret) return;
  const mode = ret.mode || "infinite";
  document.getElementById("retentionMode").value = mode;
  document.getElementById("retentionDays").value = String(ret.days || 30);
  document.getElementById("retentionEphemeralSec").value = String(ret.ephemeralSeconds || 60);
  document.getElementById("optRetentionMeetings").checked = Boolean(ret.includeMeetings);
  syncRetentionVisibility(mode);
  const c = ret.counts || {};
  const kb = c.logBytes ? `${(c.logBytes / 1024).toFixed(1)} KB` : "0 KB";
  document.getElementById("retentionStatsLine").textContent =
    `Stored now: ${c.cameraCaptures || 0} camera snap(s) · ${c.dictations || 0} dictation(s) · ${c.clipboard || 0} clipboard item(s) · ${c.meetings || 0} meeting(s) · ${kb} app log`;
}

function syncAiVisibility(provider) {
  document.getElementById("openrouterFields").hidden = provider !== "openrouter";
  document.getElementById("localAiFields").hidden = provider !== "local";
  document.getElementById("aiCleanupRow").hidden = provider === "none";
  document.getElementById("aiTestRow").hidden = provider === "none";
}

function renderHotkeyStatuses(hotkeys, conflicts) {
  const map = [
    ["dictate", "hkDictateBadge"],
    ["palette", "hkPaletteBadge"],
    ["snip", "hkSnipBadge"],
  ];
  let needsInput = false;
  for (const [id, badgeId] of map) {
    const el = document.getElementById(badgeId);
    if (!el) continue;
    const hk = hotkeys?.[id];
    if (hk?.ok) {
      el.textContent = "Active";
      el.className = "badge ok";
    } else if (hk?.reason === "input-monitoring") {
      needsInput = true;
      el.textContent = "Needs Input Monitoring";
      el.className = "badge warn";
    } else if (!hk || hk.reason === "off" || hk.reason === "dictation off" || !hk.accelerator) {
      el.textContent = hk?.reason === "dictation off" ? "Dictation Off" : "Off";
      el.className = "badge";
    } else {
      el.textContent = hk.reason || "Inactive";
      el.className = "badge warn";
    }
  }
  const banner = document.getElementById("hkPermBanner");
  if (banner) banner.hidden = !needsInput;
  const conflictEntries = Object.entries(conflicts || {});
  document.getElementById("hotkeyStatusLine").textContent = conflictEntries.length
    ? "Conflicts: " + conflictEntries.map(([k, v]) => `${k} (${v})`).join(", ")
    : needsInput
      ? "Grant Input Monitoring to activate Fn push-to-talk; OpenSenses will arm it automatically as soon as you toggle it on."
      : "Leave a shortcut blank to disable it.";
}

function hydrate(st) {
  state = st;
  const s = st.settings;
  renderModel(st.model);
  renderPermissions(st.permissions);

  document.getElementById("hkDictate").value = s.hotkeys.dictate || "";
  document.getElementById("hkPalette").value = s.hotkeys.palette || "";
  document.getElementById("hkSnip").value = s.hotkeys.snip || "";
  renderHotkeyStatuses(st.hotkeys, st.conflicts);

  document.getElementById("optDictEnabled").checked = Boolean(s.dictation.enabled);
  document.getElementById("optDictCleanup").checked = s.dictation.cleanup !== false;
  document.getElementById("optHandsFree").checked = s.dictation.handsFree !== false;
  document.getElementById("optHud").checked = s.dictation.hud !== false;
  document.getElementById("optDock").checked = Boolean(s.ui.showDockIcon);

  document.getElementById("optEarEnabled").checked = Boolean(s.ear.enabled);
  document.getElementById("optWakeEnabled").checked = Boolean(s.wake.enabled);
  document.getElementById("wakePhrase").value = s.wake.phrase || "hey computer";
  document.getElementById("earSocketBox").textContent = `Shared Ear socket: ${st.mcp.earSocketPath}\nTest stream: nc -U "${st.mcp.earSocketPath}"`;

  document.getElementById("optMcpEnabled").checked = Boolean(s.mcp.enabled);
  document.getElementById("mcpSocketMeta").textContent = `Bridge socket: ${st.mcp.socketPath} (auth token in ${st.mcp.tokenPath}, mode 0600)`;
  document.getElementById("mcpConfigCode").textContent = JSON.stringify(st.mcp.configObject, null, 2);

  document.getElementById("aiProvider").value = s.ai.provider || "none";
  document.getElementById("openrouterModel").value = s.ai.openrouterModel || "google/gemini-3.8-flash";
  document.getElementById("localBaseUrl").value = s.ai.localBaseUrl || "http://127.0.0.1:11434/v1";
  document.getElementById("localModel").value = s.ai.localModel || "llama3.2";
  document.getElementById("optAiCleanup").checked = s.ai.cleanupWithAi !== false;
  const kb = document.getElementById("keyBadge");
  kb.textContent = st.hasOpenrouterKey ? "Saved in Keychain" : "Not set";
  kb.className = "badge " + (st.hasOpenrouterKey ? "ok" : "");
  const lkb = document.getElementById("localKeyBadge");
  if (lkb) {
    lkb.textContent = st.hasLocalKey ? "Saved in Keychain" : "Not set";
    lkb.className = "badge " + (st.hasLocalKey ? "ok" : "");
  }
  syncAiVisibility(s.ai.provider || "none");
  renderRetention(st.retention || s.retention);
}

async function savePatch(patch) {
  await api.update(patch);
  hydrate(await api.getState());
}

document.querySelectorAll("#nav button").forEach((b) => b.addEventListener("click", () => selectTab(b.dataset.tab)));
document.getElementById("openCapturesBtn").addEventListener("click", () => api.openFolder("captures"));
document.getElementById("openCameraCapturesBtn").addEventListener("click", () => api.openFolder("captures"));
document.getElementById("refreshCamerasBtn").addEventListener("click", () => void loadCameras());
document.getElementById("closeCameraPreviewBtn").addEventListener("click", () => {
  document.getElementById("cameraPreviewCard").hidden = true;
});
document.getElementById("optCameraEnabled").addEventListener("change", async (e) => {
  await savePatch({ camera: { enabled: e.target.checked } });
  await loadCameras();
});
document.getElementById("openMeetingsBtn").addEventListener("click", () => api.openFolder("meetings"));
document.getElementById("openDataBtn").addEventListener("click", () => api.openFolder("data"));
document.getElementById("openModelsDirBtn").addEventListener("click", () => api.openFolder("models"));
document.getElementById("refreshPermsBtn").addEventListener("click", async () => renderPermissions(await api.refreshPermissions()));
document.getElementById("downloadModelBtn").addEventListener("click", () => void api.downloadModel().catch(() => null));
document.getElementById("cancelModelBtn").addEventListener("click", () => void api.cancelModelDownload());

["hkDictate", "hkPalette", "hkSnip"].forEach((id) => {
  document.getElementById(id).addEventListener("change", () =>
    savePatch({
      hotkeys: {
        dictate: document.getElementById("hkDictate").value,
        palette: document.getElementById("hkPalette").value,
        snip: document.getElementById("hkSnip").value,
      },
    }),
  );
});
document.getElementById("hkUseFnBtn").addEventListener("click", () => {
  document.getElementById("hkDictate").value = "Fn";
  void savePatch({ hotkeys: { dictate: "Fn" }, dictation: { enabled: true } });
});
document.getElementById("hkDefaultsBtn").addEventListener("click", () => {
  void savePatch({ hotkeys: { dictate: "Fn", palette: "Command+Space", snip: "Command+Shift+2" }, dictation: { enabled: true } });
});
document.getElementById("hkGrantInputBtn").addEventListener("click", async () => {
  const next = await api.requestPermission("input");
  renderPermissions(next);
});

document.getElementById("optDictEnabled").addEventListener("change", (e) => savePatch({ dictation: { enabled: e.target.checked } }));
document.getElementById("optDictCleanup").addEventListener("change", (e) => savePatch({ dictation: { cleanup: e.target.checked } }));
document.getElementById("optHandsFree").addEventListener("change", (e) => savePatch({ dictation: { handsFree: e.target.checked } }));
document.getElementById("optHud").addEventListener("change", (e) => savePatch({ dictation: { hud: e.target.checked } }));
document.getElementById("optDock").addEventListener("change", (e) => savePatch({ ui: { showDockIcon: e.target.checked } }));

document.getElementById("optEarEnabled").addEventListener("change", (e) =>
  savePatch({ ear: { enabled: e.target.checked }, ...(!e.target.checked ? { wake: { enabled: false } } : {}) }),
);
document.getElementById("optWakeEnabled").addEventListener("change", (e) =>
  savePatch({ wake: { enabled: e.target.checked }, ...(e.target.checked ? { ear: { enabled: true } } : {}) }),
);
document.getElementById("wakePhrase").addEventListener("change", (e) => savePatch({ wake: { phrase: e.target.value } }));
document.getElementById("optMcpEnabled").addEventListener("change", (e) => savePatch({ mcp: { enabled: e.target.checked } }));

document.getElementById("copyMcpBtn").addEventListener("click", async () => {
  const txt = document.getElementById("mcpConfigCode").textContent;
  await api.copyText(txt);
  const el = document.getElementById("copyMcpStatus");
  el.textContent = "Copied to clipboard";
  setTimeout(() => (el.textContent = ""), 2000);
});

document.getElementById("dictAddBtn").addEventListener("click", async () => {
  const canonical = document.getElementById("dictCanonical").value.trim();
  if (!canonical) return;
  const aliases = document.getElementById("dictAliases").value.split(",").map((s) => s.trim()).filter(Boolean);
  const mode = document.getElementById("dictMode").value;
  await api.dictUpsert({ canonical, aliases, mode });
  document.getElementById("dictCanonical").value = "";
  document.getElementById("dictAliases").value = "";
  dictTerms = await api.dictList();
  renderDictionary();
});

document.getElementById("aiProvider").addEventListener("change", (e) => savePatch({ ai: { provider: e.target.value } }));
document.getElementById("openrouterModel").addEventListener("change", (e) => savePatch({ ai: { openrouterModel: e.target.value } }));
document.getElementById("localBaseUrl").addEventListener("change", (e) => savePatch({ ai: { localBaseUrl: e.target.value } }));
document.getElementById("localModel").addEventListener("change", (e) => savePatch({ ai: { localModel: e.target.value } }));
document.getElementById("optAiCleanup").addEventListener("change", (e) => savePatch({ ai: { cleanupWithAi: e.target.checked } }));

document.getElementById("saveKeyBtn").addEventListener("click", async () => {
  const val = document.getElementById("openrouterKey").value.trim();
  if (!val) return;
  await api.setSecret("openrouterApiKey", val);
  document.getElementById("openrouterKey").value = "";
  hydrate(await api.getState());
});
document.getElementById("clearKeyBtn").addEventListener("click", async () => {
  await api.setSecret("openrouterApiKey", "");
  hydrate(await api.getState());
});
document.getElementById("saveLocalKeyBtn").addEventListener("click", async () => {
  const val = document.getElementById("localApiKey").value.trim();
  if (!val) return;
  await api.setSecret("localApiKey", val);
  document.getElementById("localApiKey").value = "";
  hydrate(await api.getState());
});
document.getElementById("clearLocalKeyBtn").addEventListener("click", async () => {
  await api.setSecret("localApiKey", "");
  hydrate(await api.getState());
});
document.getElementById("retentionMode").addEventListener("change", (e) => {
  syncRetentionVisibility(e.target.value);
});
document.getElementById("retentionSaveBtn").addEventListener("click", async () => {
  const mode = document.getElementById("retentionMode").value;
  const days = Math.max(1, Math.min(3650, Math.round(Number(document.getElementById("retentionDays").value) || 30)));
  const ephemeralSeconds = Math.max(5, Math.min(3600, Math.round(Number(document.getElementById("retentionEphemeralSec").value) || 60)));
  const includeMeetings = document.getElementById("optRetentionMeetings").checked;
  document.getElementById("retentionDays").value = String(days);
  document.getElementById("retentionEphemeralSec").value = String(ephemeralSeconds);

  const cur = state?.settings?.retention || { mode: "infinite", days: 30, ephemeralSeconds: 60, includeMeetings: false };
  const shortening =
    (cur.mode === "infinite" && mode !== "infinite") ||
    (cur.mode === "days" && mode === "ephemeral") ||
    (cur.mode === "days" && mode === "days" && days < (cur.days || 30)) ||
    (cur.mode === "ephemeral" && mode === "ephemeral" && ephemeralSeconds < (cur.ephemeralSeconds || 60)) ||
    (!cur.includeMeetings && includeMeetings && mode !== "infinite");

  if (shortening) {
    const c = state?.retention?.counts || {};
    const summary = `${c.cameraCaptures || 0} camera snap(s), ${c.dictations || 0} dictation(s), ${c.clipboard || 0} clipboard item(s)` +
      (includeMeetings ? `, ${c.meetings || 0} meeting(s)` : "");
    const desc = mode === "ephemeral" ? `ephemeral (${ephemeralSeconds}s handoff)` : `${days} day(s)`;
    if (!window.confirm(`Switch retention to ${desc} and immediately delete expired items?\n\nCurrently stored: ${summary}.`)) {
      renderRetention(state?.retention || cur);
      return;
    }
  }
  await savePatch({ retention: { mode, days, ephemeralSeconds, includeMeetings } });
  const el = document.getElementById("retentionStatusLine");
  el.textContent = "Retention policy saved.";
  setTimeout(() => (el.textContent = ""), 2500);
});
document.getElementById("retentionOpenDataBtn").addEventListener("click", () => api.openFolder("data"));
document.getElementById("retentionPurgeBtn").addEventListener("click", async () => {
  const el = document.getElementById("retentionStatusLine");
  const res = await api.retentionSweep();
  const total = Object.values(res.removed || {}).reduce((a, b) => a + b, 0);
  el.textContent = res.mode === "infinite" ? "Infinite mode keeps everything." : `Purged ${total} expired item(s).`;
  if (res.stats) renderRetention(res.stats);
  setTimeout(() => (el.textContent = ""), 3000);
});
document.getElementById("testAiBtn").addEventListener("click", async () => {
  const el = document.getElementById("aiTestResult");
  el.textContent = "Testing…";
  const res = await api.testAi();
  el.textContent = res.ok ? `Connected (${res.model})` : `Failed: ${res.error}`;
});

window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => e.preventDefault());

api.on("settings:model-progress", (m) => renderModel(m));
api.on("settings:tab", (tab) => selectTab(tab));
api.on("settings:hotkeys-updated", (hotkeys) => {
  if (state) state.hotkeys = hotkeys;
  renderHotkeyStatuses(hotkeys, state?.conflicts);
});

(async () => {
  const initialTab = new URLSearchParams(location.search).get("tab") || "setup";
  selectTab(initialTab);
  const [st, terms] = await Promise.all([api.getState(), api.dictList()]);
  dictTerms = terms;
  hydrate(st);
  renderDictionary();
  void loadCameras();
})();
