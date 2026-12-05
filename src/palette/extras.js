// Command Palette shelf (Clipboard, Screenshots, Recents) and slash commands
// (/clip, /shots, /meetings, /dictations, /sh, /ask, /cmds, terminal <cmd>).
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { searchFiles } = require("./filesearch");

const HOME = os.homedir();
const SHOT_EXT = new Set([".png", ".jpg", ".jpeg", ".heic"]);

const SLASH_HELP = [
  ["/clip ", "Clipboard history (text & images) - Return restores"],
  ["/shots ", "Recent macOS screenshots"],
  ["/meetings ", "Search local recorded meeting transcripts"],
  ["/dictations ", "Search recent local dictations"],
  ["/sh ", "Run a zsh command locally - output inline"],
  ["/ask ", "Ask your configured BYOK AI model inline"],
  ["terminal ", "Open Terminal.app and run a command"],
];

function ago(t) {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

let shotsDirCache = null;
async function screenshotsDir() {
  if (shotsDirCache !== null) return shotsDirCache;
  let found = "";
  try {
    const raw = await new Promise((resolve) => {
      execFile("defaults", ["read", "com.apple.screencapture", "location"], { encoding: "utf8", timeout: 1500 }, (err, out) =>
        resolve(err ? "" : String(out || "").trim()),
      );
    });
    const dir = raw.replace(/^~/, HOME);
    if (dir && fs.existsSync(dir)) found = dir;
  } catch {}
  if (!found && fs.existsSync(path.join(HOME, "Desktop"))) found = path.join(HOME, "Desktop");
  shotsDirCache = found;
  return found;
}

async function recentScreenshots(limit = 5) {
  const dir = await screenshotsDir();
  if (!dir) return [];
  try {
    let entries = (await fs.promises.readdir(dir, { withFileTypes: true })).filter(
      (e) => e.isFile() && !e.name.startsWith(".") && SHOT_EXT.has(path.extname(e.name).toLowerCase()),
    );
    if (entries.length > 60) entries = entries.sort((a, b) => b.name.localeCompare(a.name)).slice(0, 60);
    const statted = await Promise.all(
      entries.map(async (e) => {
        const p = path.join(dir, e.name);
        try {
          const st = await fs.promises.stat(p);
          return { name: e.name, path: p, at: st.mtimeMs };
        } catch {
          return null;
        }
      }),
    );
    return statted.filter(Boolean).sort((a, b) => b.at - a.at).slice(0, limit);
  } catch {
    return [];
  }
}

let recentsCache = null;
let recentsFile = "";
function setRecentsFile(file) {
  recentsFile = file;
  recentsCache = null;
}

function loadRecents() {
  if (recentsCache) return recentsCache;
  try {
    recentsCache = JSON.parse(fs.readFileSync(recentsFile, "utf8"));
    if (!Array.isArray(recentsCache)) recentsCache = [];
  } catch {
    recentsCache = [];
  }
  return recentsCache;
}

function rememberOpen(item) {
  if (!recentsFile || !item || !["file", "app", "folder"].includes(item.type)) return;
  const key = `${item.type}:${item.arg}`;
  const list = loadRecents().filter((r) => `${r.type}:${r.arg}` !== key);
  list.unshift({ type: item.type, title: item.title, subtitle: item.subtitle, arg: item.arg, kind: item.kind, at: Date.now() });
  recentsCache = list.slice(0, 30);
  try {
    fs.mkdirSync(path.dirname(recentsFile), { recursive: true });
    fs.writeFileSync(recentsFile, JSON.stringify(recentsCache));
  } catch {}
}

async function homeShelf(clipboardHistory) {
  const items = [];
  const clips = clipboardHistory ? clipboardHistory.search("", 5) : [];
  if (clips.length) {
    items.push({ type: "section", title: "Clipboard" });
    for (const c of clips) {
      const line = String(c.text || "").trim().replace(/\s+/g, " ");
      items.push({ type: "clip", kind: c.kind, title: line.slice(0, 90) || "Image", subtitle: ago(c.at), arg: c.hash, clip: c });
    }
  }
  const shots = await recentScreenshots(5);
  if (shots.length) {
    items.push({ type: "section", title: "Screenshots" });
    for (const s of shots) {
      items.push({
        type: "file",
        kind: "image",
        title: s.name.replace(/^Screenshot /, "").replace(/\.(png|jpe?g|heic)$/i, ""),
        subtitle: ago(s.at),
        arg: s.path,
      });
    }
  }
  const recents = loadRecents()
    .filter((r) => !r.arg?.startsWith("/") || fs.existsSync(r.arg))
    .slice(0, 5);
  if (recents.length) {
    items.push({ type: "section", title: "Recent" });
    for (const r of recents) items.push({ ...r, subtitle: r.subtitle || "" });
  }
  return items;
}

async function slashSearch(raw, clipboardHistory, { searchMeetings, searchDictations, aiConfigured = false } = {}) {
  const m = raw.match(/^\/(\w*)\s*(.*)$/s);
  const cmd = (m ? m[1] : "").toLowerCase();
  const rest = (m ? m[2] : "").trim();
  const items = [];

  if (!cmd || cmd === "cmds" || cmd === "help") {
    for (const [ex, desc] of SLASH_HELP) items.push({ type: "fill", title: ex.trim(), subtitle: desc, arg: ex });
    return items;
  }
  if (cmd === "clip") {
    const clips = clipboardHistory ? clipboardHistory.search(rest, 15) : [];
    for (const c of clips) {
      const line = String(c.text || "").trim().replace(/\s+/g, " ");
      items.push({ type: "clip", kind: c.kind, title: line.slice(0, 90) || "Image", subtitle: `copied ${ago(c.at)}`, arg: c.hash, clip: c });
    }
    if (!items.length) items.push({ type: "fill", title: "No matching clips yet", subtitle: "Copy text or images and they appear here", arg: "/clip " });
    return items;
  }
  if (cmd === "sh") {
    if (rest) items.push({ type: "sh", title: rest, subtitle: "Run in zsh - output inline", arg: rest });
    else items.push({ type: "fill", title: "/sh <command>", subtitle: "Type a shell command, then press Return", arg: "/sh " });
    return items;
  }
  if (cmd === "ask") {
    if (rest) {
      items.push({
        type: "ai",
        title: rest,
        subtitle: aiConfigured ? "Ask configured AI model inline" : "Configure an OpenRouter key or Ollama in Settings to use AI",
        arg: rest,
      });
    } else {
      items.push({ type: "fill", title: "/ask <question>", subtitle: "Ask your configured AI model inline", arg: "/ask " });
    }
    return items;
  }
  if (cmd === "dictations" || cmd === "dict") {
    const hits = typeof searchDictations === "function" ? searchDictations(rest, 12) : [];
    for (const h of hits) {
      items.push({
        type: "copy",
        title: h.text.slice(0, 90),
        subtitle: h.at ? `dictated ${ago(Date.parse(h.at))} · Return copies` : "Return copies",
        arg: h.text,
      });
    }
    if (!items.length) items.push({ type: "fill", title: "No matching dictations", subtitle: "Hold Fn to dictate anywhere on your Mac", arg: "/dictations " });
    return items;
  }
  if (cmd === "meetings") {
    const hits = typeof searchMeetings === "function" ? searchMeetings(rest, 12) : [];
    for (const h of hits) {
      if (h.transcriptPath) {
        items.push({
          type: "file",
          title: h.text ? h.text.slice(0, 86) : `Meeting ${h.meetingId}`,
          subtitle: h.who ? `${h.meetingId} · ${h.who} (${h.time})` : `${h.meetingId}`,
          arg: h.transcriptPath,
        });
      }
    }
    if (!items.length) items.push({ type: "sense", title: "Record a meeting", subtitle: "Start 2-channel mic + system audio recording", arg: "meeting-start" });
    return items;
  }
  if (cmd === "shots" || cmd === "img") {
    if (cmd === "img" && rest.length >= 2) {
      const hits = await searchFiles(rest, { k: 12, kinds: "image" });
      for (const h of hits) items.push(h);
    }
    if (!items.length) {
      const shots = await recentScreenshots(10);
      for (const s of shots) {
        if (!rest || s.name.toLowerCase().includes(rest.toLowerCase())) {
          items.push({ type: "file", kind: "image", title: s.name, subtitle: ago(s.at), arg: s.path });
        }
      }
    }
    if (!items.length) items.push({ type: "fill", title: `/${cmd} <name>`, subtitle: "Search screenshots or images", arg: `/${cmd} ` });
    return items;
  }

  for (const [ex, desc] of SLASH_HELP) {
    if (ex.slice(1).startsWith(cmd)) items.push({ type: "fill", title: ex.trim(), subtitle: desc, arg: ex });
  }
  return items;
}

function terminalItem(raw) {
  const m = String(raw || "").match(/^terminal\s([\s\S]*)$/i);
  if (!m) return null;
  const cmd = m[1].trim();
  return { type: "term", title: cmd || "Terminal", subtitle: cmd ? "Open in Terminal.app" : "Type a command, then press Return", arg: cmd, score: 100 };
}

function openInTerminal(cmd) {
  const cleaned = String(cmd || "").replace(/[\r\n]/g, " ").trim().slice(0, 4000);
  const esc = cleaned.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return new Promise((resolve) => {
    execFile("osascript", ["-e", 'tell application "Terminal"', "-e", "activate", "-e", `do script "${esc}"`, "-e", "end tell"], { timeout: 15000 }, (err) =>
      resolve(err ? { error: err.message } : { ok: true }),
    );
  });
}

function runShell(cmd) {
  return new Promise((resolve) => {
    execFile("/bin/zsh", ["-lc", String(cmd || "").slice(0, 4000)], { timeout: 20000, maxBuffer: 512 * 1024, cwd: HOME }, (err, stdout, stderr) => {
      const out = [stdout, stderr].filter(Boolean).join("\n").trim();
      resolve({ ok: !err, text: out || (err ? err.message : "(no output)") });
    });
  });
}

module.exports = { SLASH_HELP, setRecentsFile, rememberOpen, homeShelf, slashSearch, terminalItem, openInTerminal, runShell };
