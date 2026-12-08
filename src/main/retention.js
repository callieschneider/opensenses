// Configurable local log & capture retention ("timeline") manager for OpenSenses.
// Supports three modes:
//   - "infinite": keep everything forever (no automatic deletion)
//   - "days": keep records and files for an arbitrary number of days (1..3650)
//   - "ephemeral": keep only for a short handoff TTL (default 60s) so triggered apps/MCP
//     clients can read them, and purge completely on clean shutdown.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const DAY_MS = 24 * 60 * 60 * 1000;

// Symlink-safe containment check using canonical realpaths.
function isInsideReal(baseDir, candidate) {
  let baseReal;
  try {
    baseReal = fs.realpathSync(baseDir);
  } catch {
    return false;
  }
  try {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink()) return false;
    const real = fs.realpathSync(candidate);
    return real === baseReal || real.startsWith(baseReal + path.sep);
  } catch {
    return false;
  }
}

// Exclusive-create atomic write (refuses pre-existing symlinks at temp path).
function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, content, { flag: "wx", mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    throw err;
  }
}

function newestMtimeInDir(dir) {
  let newest = 0;
  try {
    newest = fs.statSync(dir).mtimeMs;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs > newest) newest = st.mtimeMs;
      } catch {}
    }
  } catch {}
  return newest;
}

function cutoffFor(retention, now = Date.now(), forceEphemeralAll = false) {
  const mode = retention?.mode || "infinite";
  if (mode === "infinite") return null;
  if (mode === "ephemeral") {
    if (forceEphemeralAll) return now + 1;
    const sec = Math.max(5, Math.min(3600, Math.round(Number(retention?.ephemeralSeconds) || 60)));
    return now - sec * 1000;
  }
  if (mode === "days") {
    const days = Math.max(1, Math.min(3650, Math.round(Number(retention?.days) || 30)));
    return now - days * DAY_MS;
  }
  return null;
}

function pruneEarFiles(dataDir, cutoff) {
  let removed = 0;
  const jsonl = path.join(dataDir, "ear.jsonl");
  if (fs.existsSync(jsonl)) {
    try {
      const lines = fs.readFileSync(jsonl, "utf8").split("\n").filter(Boolean);
      const kept = [];
      for (const line of lines) {
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        const ts = Date.parse(obj?.at || "");
        if (!Number.isFinite(ts) || ts < cutoff) removed++;
        else kept.push(line);
      }
      if (kept.length !== lines.length) {
        writeAtomic(jsonl, kept.length ? kept.join("\n") + "\n" : "");
      }
    } catch {}
  }
  const logFile = path.join(dataDir, "ear.log");
  if (fs.existsSync(logFile)) {
    try {
      const lines = fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean);
      const kept = [];
      let keepContinuation = true;
      for (const line of lines) {
        const ts = Date.parse(line.split(" ", 1)[0]);
        if (Number.isFinite(ts)) {
          keepContinuation = ts >= cutoff;
          if (keepContinuation) kept.push(line);
          else removed++;
        } else if (keepContinuation) {
          kept.push(line);
        } else {
          removed++;
        }
      }
      if (kept.length !== lines.length) {
        writeAtomic(logFile, kept.length ? kept.join("\n") + "\n" : "");
      }
    } catch {}
  }
  return removed;
}

function pruneDictationLogFile(dataDir, cutoff) {
  const file = path.join(dataDir, "dictation.jsonl");
  if (!fs.existsSync(file)) return 0;
  let removed = 0;
  try {
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    const kept = [];
    for (const line of lines) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const ts = Date.parse(obj?.at || "");
      if (!Number.isFinite(ts) || ts < cutoff) removed++;
      else kept.push(line);
    }
    if (kept.length !== lines.length) {
      writeAtomic(file, kept.length ? kept.join("\n") + "\n" : "");
    }
  } catch {}
  return removed;
}

function pruneClipsDir(dataDir, cutoff, { allowPending = false } = {}) {
  let removed = 0;
  const lastWav = path.join(dataDir, "last-dictation.wav");
  if (fs.existsSync(lastWav)) {
    try {
      if (allowPending || fs.statSync(lastWav).mtimeMs < cutoff) {
        fs.rmSync(lastWav, { force: true });
        removed++;
      }
    } catch {}
  }
  const clipsDir = path.join(dataDir, "clips");
  if (!fs.existsSync(clipsDir)) return removed;
  try {
    for (const f of fs.readdirSync(clipsDir)) {
      if (!f.endsWith(".wav")) continue;
      const full = path.join(clipsDir, f);
      if (!allowPending && fs.existsSync(full + ".pending")) continue;
      try {
        if (fs.statSync(full).mtimeMs < cutoff) {
          fs.rmSync(full, { force: true });
          fs.rmSync(full + ".pending", { force: true });
          fs.rmSync(full + ".failed", { force: true });
          removed++;
        }
      } catch {}
    }
  } catch {}
  return removed;
}

class RetentionManager {
  constructor({
    dataDir,
    getRetention,
    clipHistory = null,
    isMeetingActive = null,
    pruneDaemon = null,
    onSweep = null,
    onLog = null,
  }) {
    this.dataDir = dataDir;
    this.getRetention = getRetention;
    this.clipHistory = clipHistory;
    this.isMeetingActive = isMeetingActive;
    this.pruneDaemon = pruneDaemon;
    this.onSweep = onSweep;
    this.onLog = onLog;
    this.timer = null;
  }

  _cfg() {
    const raw = (typeof this.getRetention === "function" ? this.getRetention() : null) || {};
    const mode = ["infinite", "days", "ephemeral"].includes(raw.mode) ? raw.mode : "infinite";
    return {
      mode,
      days: Math.max(1, Math.min(3650, Math.round(Number(raw.days) || 30))),
      ephemeralSeconds: Math.max(5, Math.min(3600, Math.round(Number(raw.ephemeralSeconds) || 60))),
      includeMeetings: Boolean(raw.includeMeetings),
    };
  }

  start() {
    const cfg = this._cfg();
    // On startup, honor pending crash-recovery clips and untranscribed meetings cleanly.
    if (cfg.mode === "ephemeral") this.sweep({ forceEphemeralAll: true, preservePending: true });
    else if (cfg.mode === "days") this.sweep({ preservePending: true });
    this.reschedule();
  }

  reschedule() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const cfg = this._cfg();
    if (cfg.mode === "infinite") return;
    const intervalMs = cfg.mode === "ephemeral" ? 10_000 : 15 * 60 * 1000;
    this.timer = setInterval(() => {
      try {
        this.sweep();
      } catch {}
    }, intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this._cfg().mode === "ephemeral") {
      try {
        this.sweep({ forceEphemeralAll: true, preservePending: false, silent: true, daemonStopped: true });
      } catch {}
    }
  }

  sweep({ now = Date.now(), forceEphemeralAll = false, preservePending = true, silent = false, daemonStopped = false } = {}) {
    const cfg = this._cfg();
    const cutoff = cutoffFor(cfg, now, forceEphemeralAll);
    const removed = { camera: 0, dictations: 0, clips: 0, clipboard: 0, logs: 0, meetings: 0 };
    if (cutoff === null) return { mode: cfg.mode, cutoff: null, removed };

    removed.camera = this._pruneCamera(cutoff) + this._pruneSnips(cutoff);

    // Delegate dictation.jsonl / clips / ear.recent / failedStore pruning to the daemon
    // when it is alive so only one process writes dictation.jsonl.
    const delegated = !daemonStopped && typeof this.pruneDaemon === "function" && this.pruneDaemon({ cutoff, allowPending: !preservePending });
    if (!delegated) {
      removed.dictations = pruneDictationLogFile(this.dataDir, cutoff);
      removed.clips = pruneClipsDir(this.dataDir, cutoff, { allowPending: !preservePending });
      removed.ear = pruneEarFiles(this.dataDir, cutoff);
    }

    removed.clipboard = this._pruneClipboard(cutoff);
    removed.logs = this._pruneAppLog(cutoff, forceEphemeralAll);
    if (cfg.includeMeetings) {
      removed.meetings = this._pruneMeetings(cutoff);
    }

    this.onSweep?.({ mode: cfg.mode, cutoff, removed, forceEphemeralAll });

    const total = Object.values(removed).reduce((a, b) => a + b, 0);
    if (total > 0 && !silent && !forceEphemeralAll) {
      this.onLog?.(`retention sweep (${cfg.mode}): removed ${JSON.stringify(removed)}`);
    }
    return { mode: cfg.mode, cutoff, removed };
  }

  _pruneCamera(cutoff) {
    const camDir = path.join(this.dataDir, "captures", "camera");
    if (!fs.existsSync(camDir)) return 0;
    let removed = 0;
    const indexFile = path.join(camDir, "index.jsonl");
    if (fs.existsSync(indexFile)) {
      try {
        const lines = fs.readFileSync(indexFile, "utf8").split("\n").filter(Boolean);
        const kept = [];
        for (const line of lines) {
          let rec;
          try {
            rec = JSON.parse(line);
          } catch {
            continue;
          }
          const ts = Date.parse(rec?.at || "");
          const expired = !Number.isFinite(ts) || ts < cutoff;
          if (expired) {
            if (rec?.path && isInsideReal(camDir, rec.path)) {
              try {
                fs.rmSync(rec.path, { force: true });
              } catch {}
            }
            removed++;
          } else {
            kept.push(line);
          }
        }
        if (kept.length !== lines.length) {
          writeAtomic(indexFile, kept.length ? kept.join("\n") + "\n" : "");
        }
      } catch {}
    }

    try {
      for (const ent of fs.readdirSync(camDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
        const sub = path.join(camDir, ent.name);
        if (!isInsideReal(camDir, sub)) continue;
        let files = [];
        try {
          files = fs.readdirSync(sub);
        } catch {
          continue;
        }
        for (const f of files) {
          const full = path.join(sub, f);
          if (!isInsideReal(sub, full)) continue;
          try {
            const st = fs.statSync(full);
            if (st.isFile() && st.mtimeMs < cutoff) {
              fs.rmSync(full, { force: true });
              removed++;
            }
          } catch {}
        }
        try {
          if (fs.readdirSync(sub).length === 0) fs.rmdirSync(sub);
        } catch {}
      }
    } catch {}
    return removed;
  }

  _pruneSnips(cutoff) {
    const snipDir = path.join(this.dataDir, "captures", "snips");
    if (!fs.existsSync(snipDir)) return 0;
    let removed = 0;
    try {
      for (const ent of fs.readdirSync(snipDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
        const sub = path.join(snipDir, ent.name);
        if (!isInsideReal(snipDir, sub)) continue;
        let files = [];
        try {
          files = fs.readdirSync(sub);
        } catch {
          continue;
        }
        for (const f of files) {
          const full = path.join(sub, f);
          if (!isInsideReal(sub, full)) continue;
          try {
            const st = fs.statSync(full);
            if (st.isFile() && st.mtimeMs < cutoff) {
              fs.rmSync(full, { force: true });
              removed++;
            }
          } catch {}
        }
        try {
          if (fs.readdirSync(sub).length === 0) fs.rmdirSync(sub);
        } catch {}
      }
    } catch {}
    return removed;
  }

  _pruneClipboard(cutoff) {
    if (this.clipHistory && typeof this.clipHistory.pruneOlderThan === "function") {
      return this.clipHistory.pruneOlderThan(cutoff);
    }
    const clipDir = path.join(this.dataDir, "clipboard");
    const file = path.join(clipDir, "history.json");
    if (!fs.existsSync(file)) return 0;
    let removed = 0;
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!Array.isArray(raw)) return 0;
      const kept = [];
      for (const it of raw) {
        if (typeof it?.at === "number" && it.at >= cutoff) {
          kept.push(it);
        } else {
          removed++;
          if (it?.path && isInsideReal(clipDir, it.path)) {
            try {
              fs.rmSync(it.path, { force: true });
            } catch {}
          }
        }
      }
      if (removed > 0) writeAtomic(file, JSON.stringify(kept));
    } catch {}
    return removed;
  }

  _pruneAppLog(cutoff, forceAll = false) {
    const file = path.join(this.dataDir, "opensenses.log");
    if (!fs.existsSync(file)) return 0;
    try {
      const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
      if (forceAll) {
        if (lines.length) writeAtomic(file, "");
        return lines.length;
      }
      const kept = [];
      let removed = 0;
      let keepContinuation = true;
      for (const line of lines) {
        const tsStr = line.split(" ", 1)[0];
        const ts = Date.parse(tsStr);
        if (Number.isFinite(ts)) {
          keepContinuation = ts >= cutoff;
          if (keepContinuation) kept.push(line);
          else removed++;
        } else if (keepContinuation) {
          kept.push(line);
        } else {
          removed++;
        }
      }
      if (removed > 0) writeAtomic(file, kept.length ? kept.join("\n") + "\n" : "");
      return removed;
    } catch {
      return 0;
    }
  }

  _pruneMeetings(cutoff) {
    const root = path.join(this.dataDir, "meetings");
    if (!fs.existsSync(root)) return 0;
    let removed = 0;
    try {
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
        if (this.isMeetingActive && this.isMeetingActive(ent.name)) continue;
        const dir = path.join(root, ent.name);
        if (!isInsideReal(root, dir)) continue;
        try {
          const recPath = path.join(dir, "recording.json");
          const hasTranscript = fs.existsSync(path.join(dir, "transcript.md"));
          if (fs.existsSync(recPath)) {
            const rec = JSON.parse(fs.readFileSync(recPath, "utf8"));
            const st = String(rec?.state || "");
            if (["recording", "starting", "stopping", "transcribing"].includes(st)) continue;
            if ((st === "stopped" || st === "recovered") && !hasTranscript) continue;
          }
          const mtime = newestMtimeInDir(dir);
          if (mtime > 0 && mtime < cutoff) {
            fs.rmSync(dir, { recursive: true, force: true });
            removed++;
          }
        } catch {}
      }
    } catch {}
    return removed;
  }

  stats() {
    const countLines = (file) => {
      try {
        return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).length;
      } catch {
        return 0;
      }
    };
    const countDirs = (dir) => {
      try {
        return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).length;
      } catch {
        return 0;
      }
    };
    let clipboard = 0;
    if (this.clipHistory && Array.isArray(this.clipHistory.items)) {
      clipboard = this.clipHistory.items.length;
    } else {
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(this.dataDir, "clipboard", "history.json"), "utf8"));
        clipboard = Array.isArray(parsed) ? parsed.length : 0;
      } catch {}
    }
    let logBytes = 0;
    try {
      logBytes = fs.statSync(path.join(this.dataDir, "opensenses.log")).size;
    } catch {}
    return {
      ...this._cfg(),
      counts: {
        cameraCaptures: countLines(path.join(this.dataDir, "captures", "camera", "index.jsonl")),
        dictations: countLines(path.join(this.dataDir, "dictation.jsonl")),
        earUtterances: countLines(path.join(this.dataDir, "ear.jsonl")),
        clipboard,
        meetings: countDirs(path.join(this.dataDir, "meetings")),
        logBytes,
      },
    };
  }
}

module.exports = { RetentionManager, cutoffFor, pruneDictationLogFile, pruneClipsDir, pruneEarFiles, isInsideReal };
