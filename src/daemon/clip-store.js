// Rolling 20-clip WAV persistence and crash recovery for interrupted dictations.
const fs = require("node:fs");
const path = require("node:path");
const speech = require("./speech");

const MAX_KEPT_CLIPS = 20;

class ClipStore {
  constructor(dataDir, failedStore) {
    this.dataDir = dataDir;
    this.failedStore = failedStore;
    this.clipFiles = new Map();
    this.clipMeta = new Map();
    this.recovered = false;
  }

  clipsDir() {
    return this.dataDir ? path.join(this.dataDir, "clips") : null;
  }

  save(seq, pcm) {
    if (!this.dataDir || !pcm || pcm.length === 0) return;
    try {
      speech.writeWav(path.join(this.dataDir, "last-dictation.wav"), pcm);
    } catch {}
    const dir = this.clipsDir();
    if (!dir) return;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const wavPath = path.join(dir, `clip-${stamp}-${String(seq || 0).padStart(4, "0")}.wav`);
      speech.writeWav(wavPath, pcm);
      fs.writeFileSync(wavPath + ".pending", JSON.stringify({ attempts: 0, createdAt: Date.now() }));
      if (seq) {
        this.clipFiles.set(seq, wavPath);
        this.clipMeta.set(seq, { audioSec: pcm.length / speech.RATE });
      }
    } catch {}
  }

  markDone(seq) {
    if (!seq) return null;
    const wavPath = this.clipFiles.get(seq) || null;
    this.clipFiles.delete(seq);
    this.clipMeta.delete(seq);
    if (wavPath) {
      try {
        fs.rmSync(wavPath + ".pending", { force: true });
      } catch {}
    }
    this.prune();
    return wavPath;
  }

  recordFailed(seq, errorMsg, audioSecOverride) {
    if (!this.failedStore || !seq) return null;
    const wavPath = this.clipFiles.get(seq);
    const meta = this.clipMeta.get(seq);
    if (!wavPath) return null;
    return this.failedStore.add({
      wavPath,
      error: errorMsg,
      audioSec: typeof audioSecOverride === "number" ? audioSecOverride : meta?.audioSec ?? null,
    });
  }

  prune() {
    const dir = this.clipsDir();
    if (!dir) return;
    try {
      const protectedWavs = this.failedStore ? this.failedStore.protectedWavNames() : new Set();
      const entries = fs.readdirSync(dir);
      const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
      for (const f of entries) {
        if (f.endsWith(".failed") || f.endsWith(".pending")) {
          const full = path.join(dir, f);
          try {
            if (fs.statSync(full).mtimeMs < weekAgo) fs.rmSync(full, { force: true });
          } catch {}
        }
      }
      const wavs = entries
        .filter((f) => f.endsWith(".wav") && !protectedWavs.has(f) && !fs.existsSync(path.join(dir, f + ".pending")))
        .sort();
      while (wavs.length > MAX_KEPT_CLIPS) {
        fs.rmSync(path.join(dir, wavs.shift()), { force: true });
      }
    } catch {}
  }

  async recoverInterrupted({ speechWorker, cleanTranscript, onLog }) {
    if (this.recovered) return [];
    this.recovered = true;
    const dir = this.clipsDir();
    if (!dir || !fs.existsSync(dir)) return [];
    let pendingFiles = [];
    try {
      pendingFiles = fs.readdirSync(dir).filter((f) => f.endsWith(".wav.pending")).sort();
    } catch {
      return [];
    }
    const recoveredResults = [];
    for (const pf of pendingFiles) {
      const pendingPath = path.join(dir, pf);
      const wavPath = pendingPath.slice(0, -".pending".length);
      if (!fs.existsSync(wavPath)) {
        fs.rmSync(pendingPath, { force: true });
        continue;
      }
      let meta = { attempts: 0, createdAt: Date.now() };
      try {
        const parsed = JSON.parse(fs.readFileSync(pendingPath, "utf8").trim());
        if (parsed && typeof parsed === "object") {
          meta = { attempts: Number(parsed.attempts) || 0, createdAt: Number(parsed.createdAt) || Date.now() };
        }
      } catch {}

      if (meta.attempts >= 2) {
        try {
          fs.renameSync(pendingPath, wavPath + ".failed");
        } catch {
          fs.rmSync(pendingPath, { force: true });
        }
        onLog?.(`skipping ${pf} after ${meta.attempts} failed recovery attempts`);
        continue;
      }
      try {
        fs.writeFileSync(pendingPath, JSON.stringify({ attempts: meta.attempts + 1, createdAt: meta.createdAt }));
      } catch {}

      try {
        const stt = await speechWorker.transcribeFile(wavPath);
        fs.rmSync(pendingPath, { force: true });
        if (stt && stt.text) {
          const cleaned = await cleanTranscript(stt.text);
          const result = {
            ...stt,
            rawText: stt.text,
            text: cleaned.text,
            cleanMs: cleaned.ms,
            why: "recovered",
            recoveredFrom: path.basename(wavPath),
          };
          fs.appendFile(
            path.join(this.dataDir, "dictation.jsonl"),
            JSON.stringify({
              at: new Date().toISOString(),
              text: result.text,
              rawText: result.rawText,
              sec: result.audioSec,
              typed: false,
              recovered: true,
            }) + "\n",
            () => {},
          );
          recoveredResults.push(result);
        } else if (this.failedStore && stt && typeof stt.audioSec === "number" && stt.audioSec >= 2.0) {
          this.failedStore.add({ wavPath, error: "Interrupted clip had no speech", audioSec: stt.audioSec });
        }
      } catch (err) {
        onLog?.(`could not recover ${pf}: ${err.message}`);
        if (meta.attempts + 1 >= 2) {
          try {
            fs.renameSync(pendingPath, wavPath + ".failed");
          } catch {
            fs.rmSync(pendingPath, { force: true });
          }
        }
      }
    }
    this.prune();
    return recoveredResults;
  }
}

module.exports = { ClipStore, MAX_KEPT_CLIPS };
