// Thin Node wrappers around native/bin/opensenses-helper.
const { spawn, execFile } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const DEFAULT_HELPER = path
  .resolve(__dirname, "../../native/bin/opensenses-helper")
  .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);

const HELPER = process.env.OPENSENSES_HELPER || DEFAULT_HELPER;

function available() {
  return fs.existsSync(HELPER);
}

function runJson(args, input, timeout = 15000) {
  return new Promise((resolve) => {
    const child = execFile(HELPER, args, { timeout, encoding: "utf8" }, (err, stdout) => {
      const line = String(stdout || "").trim().split("\n").filter(Boolean).pop();
      try {
        resolve(line ? JSON.parse(line) : { ok: false, error: err ? err.message : "no output" });
      } catch {
        resolve({ ok: false, error: line });
      }
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

// Live 16 kHz mono Int16 microphone capture. start() resolves once audio flows; stop() returns PCM.
class Mic {
  constructor() {
    this.child = null;
    this.chunks = [];
    this.bytes = 0;
    this.stopping = false;
    this.stopPromise = null;
    this.meta = { events: [], stderr: [], exitCode: null, ready: false, durationMs: 0 };
    this.startedAt = 0;
    this.onData = null;
  }

  start() {
    if (this.child) return Promise.resolve();
    this.chunks = [];
    this.bytes = 0;
    this.stopping = false;
    this.stopPromise = null;
    this.startedAt = Date.now();
    this.meta = { events: [], stderr: [], exitCode: null, ready: false, durationMs: 0 };
    return new Promise((resolve, reject) => {
      const child = spawn(HELPER, ["mic"], { stdio: ["pipe", "pipe", "pipe"] });
      child.stdin?.on("error", () => {});
      child.on("error", (err) => {
        if (this.child === child) this.child = null;
        if (!settled) {
          settled = true;
          reject(new Error(`Microphone helper failed to launch: ${err.message}`));
        }
        this.onExit?.(err.code || -1, null);
        this.exited?.();
      });
      this.child = child;
      let settled = false;
      child.stdout.on("data", (d) => {
        if (!this.streamingOnly) this.chunks.push(d);
        this.bytes += d.length;
        this.onData?.(d);
      });
      readline.createInterface({ input: child.stderr }).on("line", (line) => {
        let msg = null;
        try {
          msg = JSON.parse(line);
        } catch {
          if (line.trim() && this.meta.stderr.length < 6) this.meta.stderr.push(line.trim().slice(0, 160));
          return;
        }
        if (this.meta.events.length < 8) this.meta.events.push(msg);
        if (msg.event === "ready") {
          this.meta.ready = true;
          this.meta.device = msg.device;
          this.meta.rate = msg.rate;
          this.meta.channels = msg.channels;
          if (!settled) {
            settled = true;
            resolve();
          }
        } else if (msg.event === "error" && !settled) {
          settled = true;
          reject(new Error(msg.reason === "denied" ? "Microphone permission is not granted for OpenSenses." : `Microphone: ${msg.message || msg.reason}`));
        }
      });
      // Wait for 'close' so buffered stdout PCM finishes draining before stop() resolves.
      child.on("close", (code, signal) => {
        this.meta.exitCode = code ?? signal;
        this.meta.durationMs = Date.now() - this.startedAt;
        if (this.child === child) this.child = null;
        if (!settled) {
          settled = true;
          if (this.stopping && (code === 0 || signal === "SIGTERM")) resolve();
          else reject(new Error(`Microphone helper exited before ready (code ${code ?? signal}${this.meta.stderr[0] ? `: ${this.meta.stderr[0]}` : ""}).`));
        }
        this.onExit?.(code, signal);
        this.exited?.();
      });
    });
  }

  stop() {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    const child = this.child;
    const finish = () => {
      const buf = Buffer.concat(this.chunks);
      this.chunks = [];
      return new Int16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + (buf.byteLength & ~1)));
    };
    if (!child) {
      this.stopPromise = Promise.resolve(finish());
      return this.stopPromise;
    }
    this.stopPromise = new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {}
      }, 1500);
      this.exited = () => {
        clearTimeout(timer);
        this.exited = null;
        resolve(finish());
      };
      try {
        child.stdin.end();
      } catch {
        this.exited?.();
      }
    });
    return this.stopPromise;
  }
}

// Persistent clipboard-preserving paste helper for queued back-to-back dictation bursts.
class Paster {
  constructor() {
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
  }

  _ensure() {
    if (this.closed) return null;
    if (this.child) return this.child;
    if (!available()) return null;
    const child = spawn(HELPER, ["paster"], { stdio: ["pipe", "pipe", "ignore"] });
    child.stdin?.on("error", () => {});
    child.on("error", () => {
      if (this.child === child) this.child = null;
    });
    this.child = child;
    readline.createInterface({ input: child.stdout }).on("line", (line) => {
      let msg = null;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p || p.child !== child) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      const { id: _drop, ...rest } = msg;
      p.resolve(rest);
    });
    child.on("exit", () => {
      if (this.child === child) this.child = null;
      for (const [id, p] of this.pending) {
        if (p.child !== child) continue;
        this.pending.delete(id);
        clearTimeout(p.timer);
        p.resolve({ ok: false, error: "Paste helper stopped." });
      }
    });
    return child;
  }

  paste(text, timeoutMs = 15000) {
    if (!text) return Promise.resolve({ ok: false, reason: "empty" });
    const child = this._ensure();
    if (!child || !child.stdin?.writable) return Promise.resolve({ ok: false, error: "Paste helper unavailable." });
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        resolve({ ok: false, error: "Paste timed out." });
        if (this.child === child) {
          this.child = null;
          try {
            child.kill("SIGTERM");
          } catch {}
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, timer, child });
      try {
        child.stdin.write(JSON.stringify({ id, text }) + "\n");
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        resolve({ ok: false, error: err.message });
      }
    });
  }

  stop() {
    this.closed = true;
    const child = this.child;
    this.child = null;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, error: "Paste helper closed." });
    }
    this.pending.clear();
    if (child) {
      try {
        child.stdin.end();
      } catch {}
    }
  }
}

function hotkeys(list, onEvent) {
  const child = spawn(HELPER, ["hotkeys", JSON.stringify(list)], { stdio: ["pipe", "pipe", "ignore"] });
  child.stdin?.on("error", () => {});
  child.on("error", () => {});
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      onEvent(JSON.parse(line));
    } catch {}
  });
  const playSound = (sound) => {
    try {
      if (child.stdin?.writable) child.stdin.write(JSON.stringify({ cmd: "play", sound }) + "\n");
    } catch {}
  };
  return { stop: () => child.stdin.end(), playSound, child };
}

const paste = (text) => runJson(["paste"], text);
const trust = (prompt = false) => runJson(prompt ? ["trust", "--prompt"] : ["trust"]);
const micStatus = () => runJson(["mic-status"]);
const micRequest = () => runJson(["mic-request"], undefined, 65000);
const cameraStatus = () => runJson(["camera-status"]);
const cameraRequest = () => runJson(["camera-request"], undefined, 65000);
const screenStatus = () => runJson(["screen-status"]);
const screenRequest = () => runJson(["screen-request"]);
const inputStatus = () => runJson(["input-status"]);
const inputRequest = () => runJson(["input-request"]);
const systemAudioStatus = () => runJson(["system-audio-status"]);
const systemAudioRequest = () => runJson(["system-audio-request"], undefined, 65000);
const frontApp = () => runJson(["frontapp"]);
const focusedField = () => runJson(["focused-field"], undefined, 800);
const displays = () =>
  new Promise((resolve) =>
    execFile(HELPER, ["displays"], { encoding: "utf8", timeout: 5000 }, (_err, out) => {
      try {
        resolve(JSON.parse(out));
      } catch {
        resolve([]);
      }
    }),
  );
const cameras = () =>
  new Promise((resolve) =>
    execFile(HELPER, ["cameras"], { encoding: "utf8", timeout: 5000 }, (_err, out) => {
      try {
        const parsed = JSON.parse(out);
        resolve(Array.isArray(parsed) ? parsed : []);
      } catch {
        resolve([]);
      }
    }),
  );
const cameraCapture = ({ deviceId, outPath, maxWidth = 1600, quality = 85, warmupMs = 650, timeoutMs = 12000 }) =>
  runJson(
    [
      "camera-capture",
      "--device",
      String(deviceId || ""),
      "--out",
      String(outPath || ""),
      "--max-width",
      String(maxWidth),
      "--quality",
      String(quality),
      "--warmup-ms",
      String(warmupMs),
      "--timeout-ms",
      String(timeoutMs),
    ],
    undefined,
    Math.max(15000, Number(timeoutMs || 12000) + 5000),
  );

module.exports = {
  HELPER,
  available,
  Mic,
  Paster,
  hotkeys,
  paste,
  trust,
  micStatus,
  micRequest,
  cameraStatus,
  cameraRequest,
  screenStatus,
  screenRequest,
  inputStatus,
  inputRequest,
  systemAudioStatus,
  systemAudioRequest,
  frontApp,
  focusedField,
  displays,
  cameras,
  cameraCapture,
};
