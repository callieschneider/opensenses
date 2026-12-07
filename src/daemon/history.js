// Persistent dictation history and retryable failed-audio store.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MAX_RECENT = 8;
const MAX_FAILED = 8;
const FAILED_TTL_MS = 24 * 60 * 60 * 1000;

function readAllDictations(dataDir, limit = 500) {
  if (!dataDir) return [];
  const file = path.join(dataDir, "dictation.jsonl");
  if (!fs.existsSync(file)) return [];
  try {
    const raw = fs.readFileSync(file, "utf8");
    const lines = raw.trim().split("\n").filter(Boolean);
    const out = [];
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      try {
        const obj = JSON.parse(lines[i]);
        const text = String(obj?.text || "").trim();
        if (!text) continue;
        out.push({
          text,
          rawText: obj.rawText || undefined,
          at: obj.at || null,
          sec: typeof obj.sec === "number" ? obj.sec : null,
          typed: Boolean(obj.typed),
        });
      } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

function loadRecentDictations(dataDir, limit = MAX_RECENT) {
  const all = readAllDictations(dataDir, Math.max(limit * 4, 60));
  const seen = new Set();
  const out = [];
  for (const item of all) {
    if (seen.has(item.text)) continue;
    seen.add(item.text);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

function searchDictations(dataDir, query = "", limit = 20) {
  const q = String(query || "").trim().toLowerCase();
  const all = readAllDictations(dataDir, 1000);
  if (!q) return all.slice(0, limit);
  const terms = q.split(/\s+/).filter(Boolean);
  return all
    .filter((d) => {
      const hay = `${d.text} ${d.rawText || ""}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    })
    .slice(0, limit);
}

class FailedDictations {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.clipsDir = dataDir ? path.join(dataDir, "clips") : null;
    this.file = dataDir ? path.join(dataDir, "failed-dictations.json") : null;
    this.items = [];
    this.load();
  }

  _safeBasename(name) {
    const base = path.basename(String(name || ""));
    if (!base || base !== name || !base.endsWith(".wav")) return null;
    return base;
  }

  _wavExists(wavFile) {
    const base = this._safeBasename(wavFile);
    if (!base || !this.clipsDir) return false;
    return fs.existsSync(path.join(this.clipsDir, base));
  }

  load() {
    this.items = [];
    if (!this.file || !fs.existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (Array.isArray(parsed)) this.items = parsed;
    } catch {
      this.items = [];
    }
    this._prune();
  }

  _save() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(this.items, null, 2) + "\n");
      fs.renameSync(tmp, this.file);
    } catch {}
  }

  _prune() {
    const cutoff = Date.now() - FAILED_TTL_MS;
    const before = this.items.length;
    this.items = this.items
      .filter((it) => it && typeof it.id === "string" && (it.createdAt || 0) >= cutoff && this._wavExists(it.wavFile))
      .slice(0, MAX_FAILED);
    if (this.items.length !== before) this._save();
  }

  list() {
    this._prune();
    return this.items.map((it) => ({ ...it }));
  }

  protectedWavNames() {
    this._prune();
    return new Set(this.items.map((it) => it.wavFile));
  }

  add({ wavPath, error, audioSec }) {
    if (!wavPath || !this.clipsDir) return null;
    const wavFile = this._safeBasename(path.basename(wavPath));
    if (!wavFile || !this._wavExists(wavFile)) return null;
    const msg = String(error || "Transcription failed").trim().slice(0, 140);
    const existing = this.items.find((it) => it.wavFile === wavFile);
    if (existing) {
      existing.error = msg;
      this._save();
      return { ...existing };
    }
    const entry = {
      id: `fail-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
      wavFile,
      error: msg,
      audioSec: typeof audioSec === "number" ? Number(audioSec.toFixed(1)) : null,
      createdAt: Date.now(),
    };
    this.items.unshift(entry);
    this._prune();
    this._save();
    return { ...entry };
  }

  get(id) {
    this._prune();
    const item = this.items.find((it) => it.id === id);
    if (!item || !this.clipsDir) return null;
    const base = this._safeBasename(item.wavFile);
    if (!base) return null;
    return { ...item, wavPath: path.join(this.clipsDir, base) };
  }

  updateError(id, error) {
    const item = this.items.find((it) => it.id === id);
    if (!item) return null;
    item.error = String(error || "Retry failed").trim().slice(0, 140);
    this._save();
    return { ...item };
  }

  remove(id) {
    const before = this.items.length;
    this.items = this.items.filter((it) => it.id !== id);
    if (this.items.length !== before) this._save();
    return this.items.length !== before;
  }

  clear() {
    this.items = [];
    this._save();
  }

  pruneOlderThan(cutoffMs) {
    if (typeof cutoffMs !== "number" || !Number.isFinite(cutoffMs)) return 0;
    const before = this.items.length;
    this.items = this.items.filter((it) => (it?.createdAt || 0) >= cutoffMs && this._wavExists(it.wavFile));
    if (this.items.length !== before) this._save();
    return before - this.items.length;
  }
}

module.exports = {
  readAllDictations,
  loadRecentDictations,
  searchDictations,
  FailedDictations,
  MAX_RECENT,
  MAX_FAILED,
  FAILED_TTL_MS,
};
