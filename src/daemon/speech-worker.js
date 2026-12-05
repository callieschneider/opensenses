// Dedicated worker_threads host for Silero VAD + Parakeet TDT inference so synchronous
// ONNX work never stalls hotkey timing, audio cues, mic capture, or the Shared Ear socket.
const { Worker, isMainThread, parentPort } = require("node:worker_threads");

if (!isMainThread) {
  const speech = require("./speech");
  const { createLiveStream, warmLiveVad } = require("./live-stream");

  const streams = new Map();
  let ambientVad = null;
  let ambientRem = new Float32Array(0);
  let ambientActive = false;

  function stopAmbient() {
    ambientActive = false;
    ambientRem = new Float32Array(0);
    if (ambientVad) {
      try {
        ambientVad.reset();
      } catch {}
    }
  }

  function ensureAmbientVad() {
    if (!ambientVad) {
      ambientVad = speech.createVadInstance({
        threshold: 0.35,
        minSilenceDuration: 0.55,
        minSpeechDuration: 0.25,
        maxSpeechDuration: 12,
      });
    }
    return ambientVad;
  }

  function pushAmbient(int16) {
    if (!ambientActive || !int16 || int16.length === 0) return;
    const vad = ensureAmbientVad();
    if (!vad) return;
    const incoming = speech.toFloat(int16);
    let combined = incoming;
    if (ambientRem.length > 0) {
      combined = new Float32Array(ambientRem.length + incoming.length);
      combined.set(ambientRem, 0);
      combined.set(incoming, ambientRem.length);
    }
    let off = 0;
    const win = speech.VAD_WINDOW;
    while (off + win <= combined.length) {
      vad.acceptWaveform(combined.subarray(off, off + win));
      off += win;
    }
    ambientRem = off < combined.length ? combined.slice(off) : new Float32Array(0);

    while (!vad.isEmpty()) {
      const seg = vad.front(false);
      const samples = seg.samples;
      vad.pop();
      if (!samples || samples.length < speech.RATE * 0.25) continue;
      const pcm = new Int16Array(samples.length);
      for (let i = 0; i < samples.length; i++) {
        const s = Math.max(-1, Math.min(1, samples[i]));
        pcm[i] = Math.round(s * 32767);
      }
      const text = speech.recognize(pcm);
      if (text && !speech.isNoise(text)) {
        parentPort.postMessage({
          type: "ambient-utterance",
          text,
          durationSec: Number((samples.length / speech.RATE).toFixed(2)),
        });
      }
    }
  }

  parentPort.on("message", (msg) => {
    if (!msg || typeof msg !== "object") return;
    const { id, cmd } = msg;
    try {
      if (cmd === "set-models-dir") {
        speech.setModelsDir(msg.dir || null);
        if (id != null) parentPort.postMessage({ id, ok: true, result: { parakeet: speech.parakeetDir() } });
      } else if (cmd === "warm") {
        const t = Date.now();
        speech.warm();
        warmLiveVad();
        parentPort.postMessage({ id, ok: true, result: { ms: Date.now() - t, parakeet: speech.parakeetDir() } });
      } else if (cmd === "transcribe") {
        const pcm = msg.pcm instanceof Int16Array ? msg.pcm : new Int16Array(msg.pcm || 0);
        const result = speech.transcribe(pcm, { skipVad: Boolean(msg.skipVad) });
        parentPort.postMessage({ id, ok: true, result });
      } else if (cmd === "transcribe-file") {
        const result = speech.transcribe(speech.readWav(msg.path).pcm, { skipVad: Boolean(msg.skipVad) });
        parentPort.postMessage({ id, ok: true, result });
      } else if (cmd === "transcribe-meeting") {
        const { transcribe: transcribeMeeting } = require("./meeting");
        const result = transcribeMeeting(msg.dir);
        parentPort.postMessage({ id, ok: true, result });
      } else if (cmd === "stream-start") {
        const sid = msg.streamId;
        if (sid != null) {
          streams.get(sid)?.cancel();
          streams.set(sid, createLiveStream());
        }
      } else if (cmd === "stream-push") {
        const s = streams.get(msg.streamId);
        if (s && msg.pcm) {
          const pcm = msg.pcm instanceof Int16Array ? msg.pcm : new Int16Array(msg.pcm);
          s.push(pcm);
        }
      } else if (cmd === "stream-cancel") {
        const s = streams.get(msg.streamId);
        if (s) {
          streams.delete(msg.streamId);
          s.cancel();
        }
      } else if (cmd === "stream-finish") {
        const s = streams.get(msg.streamId);
        streams.delete(msg.streamId);
        if (!s) {
          parentPort.postMessage({ id, ok: false, error: "Unknown live stream." });
        } else {
          parentPort.postMessage({ id, ok: true, result: s.finish() });
        }
      } else if (cmd === "ambient-start") {
        stopAmbient();
        ensureAmbientVad();
        ambientActive = true;
      } else if (cmd === "ambient-push") {
        if (msg.pcm) {
          const pcm = msg.pcm instanceof Int16Array ? msg.pcm : new Int16Array(msg.pcm);
          pushAmbient(pcm);
        }
      } else if (cmd === "ambient-stop") {
        stopAmbient();
      } else if (id != null) {
        parentPort.postMessage({ id, ok: false, error: `Unknown speech worker command: ${cmd}` });
      }
    } catch (err) {
      if (id != null) {
        parentPort.postMessage({ id, ok: false, error: err && err.message ? err.message : String(err) });
      }
    }
  });
} else {
  const { EventEmitter } = require("node:events");

  class SpeechWorker extends EventEmitter {
    constructor() {
      super();
      this.worker = null;
      this.nextId = 1;
      this.pending = new Map();
      this.closed = false;
      this.modelsDir = null;
    }

    _ensure() {
      if (this.closed) throw new Error("Speech worker is closed.");
      if (this.worker) return this.worker;
      const w = new Worker(__filename);
      this.worker = w;
      if (this.modelsDir) w.postMessage({ cmd: "set-models-dir", dir: this.modelsDir });
      w.on("message", (msg) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "ambient-utterance") {
          this.emit("ambient-utterance", msg);
          return;
        }
        const p = this.pending.get(msg.id);
        if (!p || p.worker !== w) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new Error(msg.error || "Speech recognition failed."));
      });
      const failWorker = (reason) => {
        if (this.worker === w) this.worker = null;
        for (const [id, p] of this.pending) {
          if (p.worker !== w) continue;
          this.pending.delete(id);
          clearTimeout(p.timer);
          p.reject(new Error(reason));
        }
      };
      w.on("error", (err) => failWorker(err.message || "Speech worker error."));
      w.on("exit", (code) => failWorker(`Speech worker exited (${code}).`));
      return w;
    }

    _call(payload, timeoutMs = 180000) {
      const w = this._ensure();
      const id = this.nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const p = this.pending.get(id);
          if (!p) return;
          this.pending.delete(id);
          reject(new Error("Speech recognition timed out."));
          if (this.worker === w) this.worker = null;
          w.terminate().catch(() => {});
        }, timeoutMs);
        this.pending.set(id, { resolve, reject, worker: w, timer });
        w.postMessage({ ...payload, id });
      });
    }

    setModelsDir(dir) {
      this.modelsDir = dir || null;
      if (this.worker) this.worker.postMessage({ cmd: "set-models-dir", dir: this.modelsDir });
    }

    warm() {
      return this._call({ cmd: "warm" }, 60000);
    }

    transcribe(pcm, opts = {}) {
      return this._call({ cmd: "transcribe", pcm, skipVad: Boolean(opts.skipVad) });
    }

    transcribeFile(filePath, opts = {}) {
      return this._call({ cmd: "transcribe-file", path: filePath, skipVad: Boolean(opts.skipVad) });
    }

    transcribeMeeting(dir) {
      return this._call({ cmd: "transcribe-meeting", dir }, 30 * 60 * 1000);
    }

    streamStart(streamId) {
      if (this.closed) return;
      try {
        this._ensure().postMessage({ cmd: "stream-start", streamId });
      } catch {}
    }

    streamPush(streamId, int16) {
      if (this.closed || !int16 || int16.length === 0) return;
      try {
        const owned = int16.byteOffset === 0 && int16.byteLength === int16.buffer.byteLength ? int16 : int16.slice();
        this._ensure().postMessage({ cmd: "stream-push", streamId, pcm: owned }, [owned.buffer]);
      } catch {}
    }

    streamCancel(streamId) {
      if (this.closed || !this.worker) return;
      try {
        this.worker.postMessage({ cmd: "stream-cancel", streamId });
      } catch {}
    }

    streamFinish(streamId) {
      return this._call({ cmd: "stream-finish", streamId });
    }

    ambientStart() {
      if (this.closed) return;
      try {
        this._ensure().postMessage({ cmd: "ambient-start" });
      } catch {}
    }

    ambientPush(int16) {
      if (this.closed || !int16 || int16.length === 0) return;
      try {
        const owned = int16.byteOffset === 0 && int16.byteLength === int16.buffer.byteLength ? int16 : int16.slice();
        this._ensure().postMessage({ cmd: "ambient-push", pcm: owned }, [owned.buffer]);
      } catch {}
    }

    ambientStop() {
      if (this.closed || !this.worker) return;
      try {
        this.worker.postMessage({ cmd: "ambient-stop" });
      } catch {}
    }

    close() {
      this.closed = true;
      const w = this.worker;
      this.worker = null;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error("Speech worker is closed."));
      }
      this.pending.clear();
      return w ? w.terminate() : Promise.resolve(0);
    }
  }

  module.exports = { SpeechWorker };
}
