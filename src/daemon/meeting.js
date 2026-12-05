// Local 2-channel meeting recorder, crash-safe WAV header repair, 10-minute windowed
// offline Parakeet transcription (Me vs Others), and local transcript list/read/search.
const { spawn } = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const speech = require("./speech");

const RECORDER = path
  .resolve(__dirname, "../../native/bin/opensenses-recorder")
  .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
const RATE = 16000;
const WINDOW_SECONDS = 600;

function repairWav(file) {
  const fd = fs.openSync(file, "r+");
  try {
    const size = fs.fstatSync(fd).size;
    const head = Buffer.alloc(44);
    fs.readSync(fd, head, 0, 44, 0);
    if (head.toString("ascii", 0, 4) !== "RIFF" || head.toString("ascii", 36, 40) !== "data") {
      return { repaired: false };
    }
    const dataBytes = Math.floor((size - 44) / 4) * 4;
    const before = head.readUInt32LE(40);
    if (before === dataBytes) return { repaired: false, seconds: dataBytes / 4 / RATE };
    const b = Buffer.alloc(4);
    b.writeUInt32LE(36 + dataBytes);
    fs.writeSync(fd, b, 0, 4, 4);
    b.writeUInt32LE(dataBytes);
    fs.writeSync(fd, b, 0, 4, 40);
    return { repaired: true, secondsBefore: before / 4 / RATE, seconds: dataBytes / 4 / RATE };
  } finally {
    fs.closeSync(fd);
  }
}

function readStereo(file) {
  const buf = fs.readFileSync(file);
  const data = new Int16Array(buf.buffer.slice(buf.byteOffset + 44, buf.byteOffset + 44 + Math.floor((buf.length - 44) / 4) * 4));
  const n = data.length / 2;
  const left = new Int16Array(n);
  const right = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    left[i] = data[i * 2];
    right[i] = data[i * 2 + 1];
  }
  return { left, right, seconds: n / RATE };
}

function* stereoWindows(file, windowSeconds = WINDOW_SECONDS) {
  const fd = fs.openSync(file, "r");
  try {
    const frames = Math.max(0, Math.floor((fs.fstatSync(fd).size - 44) / 4));
    const per = RATE * windowSeconds;
    for (let start = 0, index = 0; start < frames; start += per, index++) {
      const n = Math.min(per, frames - start);
      const buf = Buffer.alloc(n * 4);
      fs.readSync(fd, buf, 0, n * 4, 44 + start * 4);
      const data = new Int16Array(buf.buffer, buf.byteOffset, n * 2);
      const left = new Int16Array(n);
      const right = new Int16Array(n);
      for (let i = 0; i < n; i++) {
        left[i] = data[i * 2];
        right[i] = data[i * 2 + 1];
      }
      yield { index, left, right, offset: start / RATE, seconds: frames / RATE };
    }
  } finally {
    fs.closeSync(fd);
  }
}

const words = (t) =>
  new Set(
    String(t)
      .toLowerCase()
      .replace(/[^a-z0-9' ]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2),
  );

function lines(channel, who) {
  const spans = speech.speechSpans(channel) || [];
  const out = [];
  for (const s of spans) {
    const text = speech.recognize(channel.subarray(Math.max(0, s.start - 4000), Math.min(channel.length, s.end + 1600)));
    if (text && !speech.isNoise(text)) {
      out.push({ t0: +(s.start / RATE).toFixed(2), t1: +(s.end / RATE).toFixed(2), who, text });
    }
  }
  return out;
}

function dropEcho(mine, theirs) {
  return mine.filter((m) => {
    const mw = words(m.text);
    if (mw.size === 0) return true;
    return !theirs.some((o) => {
      if (o.t1 < m.t0 - 2 || o.t0 > m.t1 + 2) return false;
      const ow = words(o.text);
      let shared = 0;
      for (const w of mw) if (ow.has(w)) shared++;
      return shared / mw.size >= 0.6;
    });
  });
}

const clock = (s) => {
  const t = Math.floor(s);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
};

function transcribe(dir) {
  const t = Date.now();
  const partialFile = path.join(dir, "transcript.partial.jsonl");
  const progressFile = path.join(dir, "transcript.progress.json");
  let done = -1;
  let raw = [];
  try {
    done = JSON.parse(fs.readFileSync(progressFile, "utf8")).window;
    raw = fs
      .readFileSync(partialFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    done = -1;
    raw = [];
  }
  let seconds = 0;
  for (const w of stereoWindows(path.join(dir, "audio.wav"))) {
    seconds = w.seconds;
    if (w.index <= done) continue;
    const shift = (l) => ({ ...l, t0: +(l.t0 + w.offset).toFixed(2), t1: +(l.t1 + w.offset).toFixed(2) });
    const found = [...lines(w.left, "Me").map(shift), ...lines(w.right, "Others").map(shift)];
    if (found.length) fs.appendFileSync(partialFile, found.map((l) => JSON.stringify(l)).join("\n") + "\n");
    fs.writeFileSync(progressFile, JSON.stringify({ window: w.index }));
    raw.push(...found);
  }
  const others = raw.filter((l) => l.who === "Others");
  const me = dropEcho(
    raw.filter((l) => l.who === "Me"),
    others,
  );
  const all = [...me, ...others].sort((a, b) => a.t0 - b.t0);
  fs.writeFileSync(path.join(dir, "transcript.jsonl"), all.map((l) => JSON.stringify(l)).join("\n") + (all.length ? "\n" : ""));
  const md = [
    `# Meeting ${path.basename(dir)}`,
    "",
    `${clock(seconds)} recorded. **Me** = microphone, **Others** = system audio.`,
    "",
  ];
  for (const l of all) md.push(`**${l.who}** (${clock(l.t0)}): ${l.text}`, "");
  fs.writeFileSync(path.join(dir, "transcript.md"), md.join("\n"));
  for (const f of [partialFile, progressFile]) fs.rmSync(f, { force: true });
  return { lines: all.length, me: me.length, others: others.length, seconds, ms: Date.now() - t };
}

function listMeetings(rootDir, limit = 50) {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  const dirs = fs
    .readdirSync(rootDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name)
    .sort()
    .reverse();

  const out = [];
  for (const id of dirs.slice(0, limit)) {
    const dir = path.join(rootDir, id);
    let meta = {};
    try {
      meta = JSON.parse(fs.readFileSync(path.join(dir, "recording.json"), "utf8"));
    } catch {}
    const mdPath = path.join(dir, "transcript.md");
    const hasTranscript = fs.existsSync(mdPath);
    out.push({
      id,
      dir,
      state: meta.state || (hasTranscript ? "transcribed" : "unknown"),
      startedAt: meta.startedAt || null,
      stoppedAt: meta.stoppedAt || null,
      seconds: typeof meta.seconds === "number" ? Math.round(meta.seconds) : null,
      hasTranscript,
      transcriptPath: hasTranscript ? mdPath : null,
    });
  }
  return out;
}

function readMeeting(rootDir, id) {
  const rawId = String(id || "").trim();
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(rawId) || path.basename(rawId) !== rawId) {
    throw new Error("Invalid meeting id.");
  }
  const dir = path.join(rootDir, rawId);
  const mdPath = path.join(dir, "transcript.md");
  if (!fs.existsSync(mdPath)) throw new Error(`Transcript not found for meeting "${rawId}".`);
  let meta = {};
  try {
    meta = JSON.parse(fs.readFileSync(path.join(dir, "recording.json"), "utf8"));
  } catch {}
  return {
    id: rawId,
    dir,
    meta,
    markdown: fs.readFileSync(mdPath, "utf8"),
  };
}

function searchMeetings(rootDir, query, limit = 20) {
  const q = String(query || "").trim().toLowerCase();
  if (!q || !rootDir || !fs.existsSync(rootDir)) return [];
  const terms = q.split(/\s+/).filter(Boolean);
  const meetings = listMeetings(rootDir, 200);
  const hits = [];
  for (const m of meetings) {
    const jsonl = path.join(m.dir, "transcript.jsonl");
    if (!fs.existsSync(jsonl)) continue;
    try {
      const rows = fs.readFileSync(jsonl, "utf8").split("\n").filter(Boolean);
      for (const row of rows) {
        const obj = JSON.parse(row);
        const txt = String(obj?.text || "");
        const low = txt.toLowerCase();
        if (terms.every((t) => low.includes(t))) {
          hits.push({
            meetingId: m.id,
            transcriptPath: m.transcriptPath,
            who: obj.who || "Unknown",
            time: clock(obj.t0 || 0),
            t0: obj.t0 || 0,
            text: txt,
          });
          if (hits.length >= limit) return hits;
        }
      }
    } catch {}
  }
  return hits;
}

class Meetings extends EventEmitter {
  constructor(root, { transcribeFn } = {}) {
    super();
    this.root = root;
    this.transcribeFn = transcribeFn || ((dir) => Promise.resolve(transcribe(dir)));
    this.child = null;
    this.current = null;
    this.state = "idle";
  }

  ensure() {
    if (this.child) return;
    const child = spawn(RECORDER, [], { stdio: ["pipe", "pipe", "pipe"] });
    child.stdin?.on("error", () => {});
    child.on("error", (err) => {
      if (this.child === child) this.child = null;
      this.emit("problem", `Recorder failed to start: ${err.message}`);
      this.current = null;
      this.set("idle");
    });
    this.child = child;
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      if (ev.type === "rec" && ev.state === "started") this.set("recording", ev);
      else if (ev.type === "rec" && ev.state === "stopped") this.finished(ev);
      else if (ev.type === "level") this.emit("level", ev);
      else if (ev.type === "err") this.emit("problem", ev.msg);
    });
    child.stderr.on("data", () => {});
    child.on("exit", (code) => {
      this.child = null;
      if (this.state === "recording" || this.state === "starting" || this.state === "stopping") {
        this.emit("problem", `Recorder stopped unexpectedly (${code}). Audio saved up to last sync.`);
        const dir = this.current;
        this.current = null;
        this.set("idle");
        if (dir) void this.recoverOne(dir);
      }
    });
  }

  set(state, info = {}) {
    this.state = state;
    this.emit("state", { ...info, state, dir: this.current });
  }

  _writeCmd(payload) {
    if (!this.child?.stdin?.writable) return false;
    try {
      this.child.stdin.write(JSON.stringify(payload) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  start({ micOnly = false } = {}) {
    if (this.state !== "idle") return { ok: false, reason: this.state };
    this.ensure();
    const id = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    this.current = path.join(this.root, id);
    if (!this._writeCmd({ cmd: "start", dir: this.current, micOnly })) {
      this.current = null;
      return { ok: false, reason: "recorder-unavailable" };
    }
    this.set("starting");
    return { ok: true, id, dir: this.current };
  }

  stop() {
    if (this.state !== "recording" && this.state !== "starting") return { ok: false, reason: this.state };
    this._writeCmd({ cmd: "stop" });
    this.set("stopping");
    return { ok: true, dir: this.current };
  }

  finished(ev) {
    const dir = ev.dir;
    this.set("transcribing", { seconds: ev.seconds });
    void Promise.resolve()
      .then(() => this.transcribeFn(dir))
      .then((r) => {
        this.emit("transcribed", { id: path.basename(dir), dir, ...r });
      })
      .catch((err) => {
        this.emit("problem", `Could not create transcript: ${err.message}`);
      })
      .finally(() => {
        this.current = null;
        this.set("idle");
      });
  }

  async recoverOne(dir) {
    const wav = path.join(dir, "audio.wav");
    if (!fs.existsSync(wav)) return null;
    const fix = repairWav(wav);
    const statePath = path.join(dir, "recording.json");
    let st = {};
    try {
      st = JSON.parse(fs.readFileSync(statePath, "utf8"));
    } catch {}
    fs.writeFileSync(
      statePath,
      JSON.stringify({ ...st, state: "recovered", seconds: fix.seconds, recoveredAt: new Date().toISOString() }, null, 2),
    );
    let r = null;
    try {
      r = await this.transcribeFn(dir);
    } catch {}
    this.emit("recovered", { dir, ...fix, transcript: r });
    return { ...fix, transcript: r };
  }

  recover() {
    const found = [];
    let dirs = [];
    try {
      dirs = fs.readdirSync(this.root);
    } catch {
      return found;
    }
    for (const d of dirs) {
      const dir = path.join(this.root, d);
      try {
        const st = JSON.parse(fs.readFileSync(path.join(dir, "recording.json"), "utf8"));
        const untranscribed = !fs.existsSync(path.join(dir, "transcript.md"));
        if (st.state === "recording" || (st.state === "stopped" && untranscribed)) found.push(dir);
      } catch {}
    }
    const queue = found.slice();
    const next = async () => {
      const dir = queue.shift();
      if (!dir) return;
      try {
        await this.recoverOne(dir);
      } catch {}
      setTimeout(() => void next(), 1000);
    };
    if (queue.length) setTimeout(() => void next(), 20000);
    return found.slice();
  }

  quit() {
    if (this.child) this.child.stdin.end();
  }
}

module.exports = {
  Meetings,
  transcribe,
  repairWav,
  readStereo,
  dropEcho,
  listMeetings,
  readMeeting,
  searchMeetings,
};
