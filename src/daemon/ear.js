// Built-in Shared Ear: one opt-in always-on local ambient transcription stream + Unix socket
// pub/sub broker using the existing Silero VAD + Parakeet worker (zero extra models).
//
// Socket protocol (NDJSON over ear.sock, mode 0600):
//   Daemon -> subscriber:
//     {"type":"utterance","text":"...","focus":["app"],"at":"..."}
//     {"type":"focus","app":"...","state":"held"|"released","apps":[...]}
//   Subscriber -> daemon:
//     {"type":"focus","app":"your-app","state":"held"|"released"}
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const CHUNK_BYTES = 6400; // 200ms of 16 kHz mono Int16
const MAX_RECENT_UTTERANCES = 50;
const DEDUPE_MS = 4000;
const MAX_CLIENT_BUFFER = 64 * 1024;
const RESERVED_FOCUS = new Set(["opensenses", "opensenses-meeting"]);

class SharedEar extends EventEmitter {
  constructor({ socketPath, dataDir = "", createMic, speechWorker }) {
    super();
    this.socketPath = socketPath;
    this.dataDir = dataDir;
    this.createMic = createMic;
    this.speechWorker = speechWorker;

    this.server = null;
    this.subscribers = new Set();
    this.focusHeld = new Set();
    this.mic = null;
    this.running = false;
    this.starting = false;
    this.wanted = false;
    this.startEpoch = 0;
    this.restartTimer = null;
    this.stallTimer = null;
    this.startedAt = 0;
    this.lastAudioAt = 0;
    this.taps = new Set();
    this.recent = [];
    this.accBufs = [];
    this.accBytes = 0;
    this.lastText = "";
    this.lastTextAt = 0;

    this._loadRecentFromDisk();
    this._onWorkerUtterance = (msg) => this._handleUtterance(msg);
    this.speechWorker?.on("ambient-utterance", this._onWorkerUtterance);
  }

  logFilePath() {
    return this.dataDir ? path.join(this.dataDir, "ear.log") : "";
  }

  jsonlFilePath() {
    return this.dataDir ? path.join(this.dataDir, "ear.jsonl") : "";
  }

  _loadRecentFromDisk() {
    const file = this.jsonlFilePath();
    if (!file || !fs.existsSync(file)) return;
    try {
      const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
      const out = [];
      for (let i = lines.length - 1; i >= 0 && out.length < MAX_RECENT_UTTERANCES; i--) {
        try {
          const obj = JSON.parse(lines[i]);
          if (obj?.text) out.push(obj);
        } catch {}
      }
      this.recent = out;
    } catch {}
  }

  startServer() {
    if (this.server || !this.socketPath) return;
    fs.mkdirSync(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
    try {
      fs.unlinkSync(this.socketPath);
    } catch {}
    const srv = net.createServer((socket) => {
      socket.setEncoding("utf8");
      this.subscribers.add(socket);
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk;
        if (buf.length > MAX_CLIENT_BUFFER) {
          socket.destroy();
          return;
        }
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) this._handleClientLine(line);
        }
      });
      socket.on("close", () => this.subscribers.delete(socket));
      socket.on("error", () => socket.destroy());
    });
    srv.on("error", (err) => this.emit("error", err));
    srv.listen(this.socketPath, () => {
      try {
        fs.chmodSync(this.socketPath, 0o600);
      } catch {}
      this.emit("socket-ready", this.socketPath);
    });
    this.server = srv;
  }

  _stopServer() {
    if (!this.server) return;
    for (const sock of this.subscribers) sock.destroy();
    this.subscribers.clear();
    this.server.close();
    this.server = null;
    if (this.socketPath) {
      try {
        fs.unlinkSync(this.socketPath);
      } catch {}
    }
  }

  _handleClientLine(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg?.type === "focus" && typeof msg.app === "string" && (msg.state === "held" || msg.state === "released")) {
      const appName = msg.app.trim().slice(0, 64);
      if (!appName || RESERVED_FOCUS.has(appName)) return;
      this.setFocus(appName, msg.state === "held");
    }
  }

  _broadcast(payload) {
    const line = JSON.stringify(payload) + "\n";
    for (const sock of this.subscribers) {
      if (!sock.destroyed && sock.writable) sock.write(line);
    }
  }

  setFocus(app, held) {
    if (!app) return;
    if (held) this.focusHeld.add(app);
    else this.focusHeld.delete(app);
    const apps = [...this.focusHeld];
    this._broadcast({ type: "focus", app, state: held ? "held" : "released", apps });
    this.emit("focus", { app, state: held ? "held" : "released", apps });
  }

  // Allows dictation to tap the already-open ambient mic with 0ms startup latency.
  addTap(fn) {
    this.taps.add(fn);
    return () => this.taps.delete(fn);
  }

  get active() {
    if (!this.running || !this.mic) return false;
    if ("child" in this.mic && !this.mic.child) return false;
    // Only let dictation tap Shared Ear if audio actually flowed within the last 3 seconds;
    // if the ambient mic stalled (e.g. after sleep or AirPods switch), dictation opens a fresh mic.
    return this.lastAudioAt > 0 && Date.now() - this.lastAudioAt < 3000;
  }

  _startStallWatch() {
    clearInterval(this.stallTimer);
    this.stallTimer = setInterval(() => {
      if (!this.running || !this.wanted || !this.mic) return;
      const ref = this.lastAudioAt || this.startedAt;
      if (ref > 0 && Date.now() - ref > 6500) {
        this.emit("error", new Error("Shared Ear mic stalled for >6.5s; restarting audio stream"));
        void this.restart();
      }
    }, 3000);
    this.stallTimer.unref?.();
  }

  async restart() {
    if (!this.wanted) return;
    await this.stop();
    await this.start();
  }

  async start() {
    this.wanted = true;
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.startServer();
    if (this.running || this.starting) return;
    const epoch = ++this.startEpoch;
    this.starting = true;
    const mic = this.createMic();
    mic.streamingOnly = true;
    try {
      this.accBufs = [];
      this.accBytes = 0;
      this.speechWorker.ambientStart();
      mic.onData = (buf) => {
        if (!buf || buf.length === 0) return;
        this.lastAudioAt = Date.now();
        for (const tap of this.taps) {
          try {
            tap(buf);
          } catch {}
        }
        if (this.focusHeld.has("opensenses")) return;
        this.accBufs.push(buf);
        this.accBytes += buf.length;
        if (this.accBytes >= CHUNK_BYTES) {
          const merged = this.accBufs.length === 1 ? this.accBufs[0] : Buffer.concat(this.accBufs, this.accBytes);
          const evenLen = merged.length & ~1;
          if (evenLen > 0) {
            const ab = new ArrayBuffer(evenLen);
            merged.copy(Buffer.from(ab), 0, 0, evenLen);
            this.speechWorker.ambientPush(new Int16Array(ab));
          }
          const rem = merged.length - evenLen;
          if (rem > 0) {
            this.accBufs = [merged.subarray(evenLen)];
            this.accBytes = rem;
          } else {
            this.accBufs = [];
            this.accBytes = 0;
          }
        }
      };
      mic.onExit = () => {
        if (this.mic !== mic) return;
        this.mic = null;
        this.running = false;
        this.speechWorker?.ambientStop();
        if (this.wanted) {
          this.emit("state", "restarting");
          this.restartTimer = setTimeout(() => this.wanted && void this.start(), 1500);
        } else {
          this.emit("state", "off");
        }
      };
      await mic.start();
      // If stop() ran while mic.start() was pending, tear down immediately instead of leaking an open mic.
      if (!this.wanted || this.startEpoch !== epoch) {
        mic.onData = null;
        mic.onExit = null;
        this.speechWorker.ambientStop();
        await mic.stop().catch(() => null);
        return;
      }
      this.mic = mic;
      this.running = true;
      this.startedAt = Date.now();
      this._startStallWatch();
      this.emit("state", "listening");
    } catch (err) {
      mic.onData = null;
      mic.onExit = null;
      this.speechWorker.ambientStop();
      this.emit("state", "error");
      this.emit("error", err);
    } finally {
      if (this.startEpoch === epoch) this.starting = false;
    }
  }

  async stop() {
    this.wanted = false;
    this.startEpoch++;
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    clearInterval(this.stallTimer);
    this.stallTimer = null;
    this.startedAt = 0;
    this.lastAudioAt = 0;
    this.running = false;
    this.starting = false;
    this.accBufs = [];
    this.accBytes = 0;
    this.speechWorker?.ambientStop();
    const mic = this.mic;
    this.mic = null;
    if (mic) {
      mic.onData = null;
      mic.onExit = null;
      await mic.stop().catch(() => null);
    }
    this._stopServer();
    this.emit("state", "off");
  }

  _handleUtterance({ text, durationSec }) {
    if (!this.running) return;
    const clean = String(text || "").trim();
    if (!clean) return;
    const now = Date.now();
    if (clean.toLowerCase() === this.lastText && now - this.lastTextAt < DEDUPE_MS) return;
    this.lastText = clean.toLowerCase();
    this.lastTextAt = now;

    const focus = [...this.focusHeld];
    const at = new Date(now).toISOString();
    const entry = { type: "utterance", text: clean, focus, durationSec, at };
    const record = { text: clean, focus, durationSec, at };
    this.recent.unshift(record);
    if (this.recent.length > MAX_RECENT_UTTERANCES) this.recent.length = MAX_RECENT_UTTERANCES;
    if (this.dataDir) {
      try {
        fs.mkdirSync(this.dataDir, { recursive: true });
        fs.appendFileSync(this.jsonlFilePath(), JSON.stringify(record) + "\n");
        const focusTag = focus.length ? ` [focus:${focus.join(",")}]` : "";
        fs.appendFileSync(this.logFilePath(), `${at}${focusTag} ${clean.replace(/\s+/g, " ")}\n`);
      } catch {}
    }
    this._broadcast(entry);
    this.emit("utterance", entry);
  }

  recordExternal({ text, durationSec = 0, source = "dictation" } = {}) {
    const clean = String(text || "").trim();
    if (!clean) return null;
    const at = new Date().toISOString();
    const record = { text: clean, focus: [source], source, durationSec, at };
    this.recent.unshift(record);
    if (this.recent.length > MAX_RECENT_UTTERANCES) this.recent.length = MAX_RECENT_UTTERANCES;
    if (this.dataDir) {
      try {
        fs.mkdirSync(this.dataDir, { recursive: true });
        fs.appendFileSync(this.jsonlFilePath(), JSON.stringify(record) + "\n");
        fs.appendFileSync(this.logFilePath(), `${at} [${source}] ${clean.replace(/\s+/g, " ")}\n`);
      } catch {}
    }
    const entry = { type: "utterance", ...record };
    this._broadcast(entry);
    this.emit("external-utterance", entry);
    return record;
  }

  getRecent(limit = 20) {
    return this.recent.slice(0, Math.max(1, Math.min(MAX_RECENT_UTTERANCES, limit)));
  }

  pruneOlderThan(cutoffMs) {
    if (typeof cutoffMs !== "number" || !Number.isFinite(cutoffMs)) return 0;
    const before = this.recent.length;
    this.recent = this.recent.filter((u) => {
      const ts = Date.parse(u?.at || "");
      return Number.isFinite(ts) && ts >= cutoffMs;
    });
    if (!this.recent.length) {
      this.lastText = "";
      this.lastTextAt = 0;
    }
    if (this.dataDir) {
      const { pruneEarFiles } = require("../main/retention");
      pruneEarFiles(this.dataDir, cutoffMs);
    }
    return before - this.recent.length;
  }

  status() {
    return {
      running: this.running,
      socketPath: this.socketPath,
      logFile: this.logFilePath(),
      subscribers: this.subscribers.size,
      focus: [...this.focusHeld],
      recentCount: this.recent.length,
      lastHeard: this.recent[0] || null,
    };
  }

  async close() {
    this.speechWorker?.off("ambient-utterance", this._onWorkerUtterance);
    await this.stop();
    if (this.server) {
      for (const sock of this.subscribers) sock.destroy();
      this.subscribers.clear();
      this.server.close();
      this.server = null;
    }
    if (this.socketPath) {
      try {
        fs.unlinkSync(this.socketPath);
      } catch {}
    }
  }
}

module.exports = { SharedEar };
