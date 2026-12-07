// Pure-Node Command Palette ranking engine.
// Zero cloud dependencies: apps, System Settings, macOS actions, calculator, URLs,
// Spotlight files, local OpenSenses actions, and optional BYOK AI.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { calc } = require("./calc");
const { matchPanes, matchActions, ACTION_CMDS } = require("./panes");
const extras = require("./extras");
const { searchFiles } = require("./filesearch");

const HOME = os.homedir();
const tilde = (p) => (p.startsWith(HOME) ? "~" + p.slice(HOME.length) : p);

const SENSES = [
  { id: "dictate", name: "Dictate", subtitle: "Type by voice at the cursor (offline)", keywords: "dictate dictation voice type speech" },
  { id: "meeting-start", name: "Record a meeting", subtitle: "Mic + system audio with offline Markdown transcript", keywords: "record meeting recorder start audio" },
  { id: "meeting-stop", name: "Stop meeting recording", subtitle: "Saves recording and transcribes offline", keywords: "stop meeting recording end" },
  { id: "snip", name: "Snip screen", subtitle: "Capture a screen region (and ask AI if configured)", keywords: "snip screenshot capture region select" },
  { id: "look", name: "Look at my screens", subtitle: "Capture every display and ask AI", keywords: "look screens sight see display monitor" },
  { id: "camera-snap", name: "Snap from camera", subtitle: "Take a photo with your enabled Agent Eyes camera", keywords: "camera webcam photo snap agent eyes look picture" },
  { id: "camera-toggle", name: "Toggle Cameras (Agent Eyes)", subtitle: "Allow or block webcam snapshots for local agents", keywords: "camera webcam agent eyes privacy toggle enable disable" },
  { id: "ear-toggle", name: "Toggle Shared Ear", subtitle: "Start or stop ambient transcription + wake word", keywords: "ear ambient wake word listen room" },
  { id: "settings", name: "OpenSenses Settings", subtitle: "Permissions, models, cameras, dictionary, MCP, optional AI", keywords: "settings preferences hotkeys wake word cameras dictionary mcp api key" },
];

function scoreName(q, name, keywords = "") {
  const n = name.toLowerCase();
  if (n === q) return 100;
  if (n.startsWith(q)) return 90 - n.length * 0.1;
  if (n.split(/[\s-]+/).some((w) => w.startsWith(q))) return 72;
  if (n.includes(q)) return 55;
  const kw = keywords.toLowerCase().split(" ");
  if (q.length >= 2 && kw.some((w) => w.startsWith(q))) return 60;
  if (q.includes(" ") && q.split(" ").every((t) => (n + " " + keywords).includes(t))) return 45;
  return 0;
}

const APP_DIRS = [
  "/Applications",
  "/Applications/Utilities",
  "/System/Applications",
  "/System/Applications/Utilities",
  path.join(HOME, "Applications"),
];

let apps = [];
let appsAt = 0;
function appCatalog() {
  if (apps.length && Date.now() - appsAt < 5 * 60 * 1000) return apps;
  const seen = new Map();
  for (const dir of APP_DIRS) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.endsWith(".app")) continue;
      const name = e.slice(0, -4);
      if (!seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), { name, path: path.join(dir, e) });
    }
  }
  apps = [...seen.values()];
  appsAt = Date.now();
  return apps;
}

function fuzzy(q, lower) {
  let qi = 0;
  let streak = 0;
  let score = 0;
  for (let i = 0; i < lower.length && qi < q.length; i++) {
    if (lower[i] !== q[qi]) {
      streak = 0;
      continue;
    }
    const boundary = i === 0 || /[^a-z0-9]/.test(lower[i - 1]);
    if (qi === 0 && !boundary && i > 1) return 0;
    streak++;
    score += 3 + streak * 2 + (boundary ? 6 : 0);
    qi++;
  }
  return qi < q.length ? 0 : Math.min(45, score);
}

function matchApps(q, limit = 5) {
  const out = [];
  const qCompact = q.replace(/[\s_-]+/g, "");
  for (const a of appCatalog()) {
    const lower = a.name.toLowerCase();
    const compact = lower.replace(/[\s_-]+/g, "");
    let score = 0;
    if (lower === q || (qCompact.length >= 2 && compact === qCompact)) score = 104;
    else if (lower.startsWith(q) || (qCompact.length >= 2 && compact.startsWith(qCompact))) score = 94 - lower.length * 0.1;
    else if (lower.split(/[\s-]+/).some((w) => w.startsWith(q))) score = 74;
    else if (lower.includes(q) || (qCompact.length >= 3 && compact.includes(qCompact))) score = 70;
    else if (q.length >= 2) {
      const fz = fuzzy(qCompact || q, compact);
      if (fz >= 30) score = 60 + Math.round((fz - 30) * 0.5);
    }
    if (score >= 60) out.push({ ...a, score });
  }
  return out.sort((x, y) => y.score - x.score || x.name.length - y.name.length).slice(0, limit);
}

function urlFor(q) {
  const s = q.trim();
  if (/^https?:\/\/\S+$/i.test(s)) return s;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}(:\d+)?(\/\S*)?$/i.test(s) && !s.includes(" ")) return `https://${s}`;
  if (/^(localhost|127\.0\.0\.1)(:\d+)?(\/\S*)?$/i.test(s)) return `http://${s}`;
  return null;
}

async function files(q, limit = 8) {
  if (q.trim().length < 2) return [];
  return searchFiles(q.trim(), { k: limit });
}

function instant(raw) {
  const query = String(raw || "").trim();
  const q = query.toLowerCase();
  const items = [];
  if (!q) {
    for (const s of SENSES.slice(0, 5)) {
      items.push({ type: "sense", title: s.name, subtitle: s.subtitle, arg: s.id, score: 40 });
    }
    return items;
  }

  const term = extras.terminalItem(raw);
  if (term) return [term];

  const c = calc(query);
  if (c) items.push({ type: "calc", title: c.value, subtitle: `${c.detail} · Return copies`, arg: String(c.value), score: 99 });

  const url = urlFor(query);
  if (url) items.push({ type: "url", title: url, subtitle: "Open in default browser", arg: url, score: 96 });

  for (const s of SENSES) {
    const sc = scoreName(q, s.name, s.keywords);
    if (sc) items.push({ type: "sense", title: s.name, subtitle: s.subtitle, arg: s.id, score: sc + 2 });
  }
  for (const a of matchApps(q)) items.push({ type: "app", title: a.name, subtitle: tilde(path.dirname(a.path)), arg: a.path, score: a.score });
  for (const p of matchPanes(query)) items.push({ type: "pane", title: p.name, subtitle: "System Settings", arg: p.url, score: p.score - 5 });
  for (const a of matchActions(query)) items.push({ type: "action", title: a.name, subtitle: "macOS", arg: a.name, score: a.score - 5 });

  items.sort((a, b) => b.score - a.score);
  return items.slice(0, 9);
}

const QUESTION = /^(what|whats|when|where|who|why|how|is|are|was|were|can|could|should|would|will|does|do|did|has|have|explain|summarize|write|draft|translate)\b/;

function wantsAnswer(query, items = []) {
  const q = query.trim();
  if (q.endsWith("?") || (QUESTION.test(q.toLowerCase()) && q.split(/\s+/).length >= 3)) return true;
  if (!items.length) return true;
  return !items.some((i) => i.type !== "file" || (i.lanes || []).includes("name"));
}

function askItem(query, items = [], aiLabel = "AI") {
  const q = query.trim();
  const top = wantsAnswer(q, items);
  return {
    type: "ai",
    title: `Ask ${aiLabel}: ${q}`,
    subtitle: "Answer inline",
    arg: q,
    score: top ? 105 : 1,
  };
}

async function search(
  raw,
  { withFiles = true, clipboardHistory = null, searchMeetings = null, searchDictations = null, aiConfigured = false, aiLabel = "AI" } = {},
) {
  const query = String(raw || "").trim();
  if (!query) {
    const shelf = await extras.homeShelf(clipboardHistory);
    if (shelf.length) return shelf;
    return instant("");
  }
  if (query.startsWith("/")) {
    return extras.slashSearch(query, clipboardHistory, { searchMeetings, searchDictations, aiConfigured });
  }
  const items = instant(raw);
  if (items.length === 1 && items[0].type === "term") return items;
  if (withFiles) {
    const fileHits = await files(query);
    items.push(...fileHits);
  }
  if (aiConfigured) {
    items.push(askItem(query, items, aiLabel));
  }
  return items.sort((a, b) => b.score - a.score).slice(0, 12);
}

module.exports = { SENSES, instant, search, askItem, urlFor, matchApps, files, ACTION_CMDS, extras };
