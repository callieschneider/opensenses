// 16 kHz mono Int16 PCM & WAV utilities shared across dictation, ambient ear, and meetings.
const fs = require("node:fs");

const RATE = 16000;
const PAD_START_MS = 250;
const PAD_END_MS = 100;
const MAX_CHUNK_SEC = 25;
const MAX_CHUNK_SAMPLES = MAX_CHUNK_SEC * RATE;

function toFloat(int16) {
  const out = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) out[i] = int16[i] / 32768;
  return out;
}

function pcmFromBuffer(buf) {
  return new Int16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + (buf.byteLength & ~1)));
}

function concatParts(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const pcm = new Int16Array(total);
  let at = 0;
  for (const p of parts) {
    pcm.set(p, at);
    at += p.length;
  }
  return pcm;
}

// Picks the quietest 50ms window within +/-250ms of target so long splits land at a breath.
function findQuietCut(int16, target) {
  const halfSearch = Math.round(0.25 * RATE);
  const win = Math.round(0.05 * RATE);
  const lo = Math.max(win, target - halfSearch);
  const hi = Math.min(int16.length - win, target + halfSearch);
  if (hi <= lo) return target;
  let bestAt = target;
  let bestEnergy = Infinity;
  const step = Math.round(0.01 * RATE);
  for (let pos = lo; pos <= hi; pos += step) {
    let energy = 0;
    const start = pos - (win >> 1);
    for (let j = 0; j < win; j++) {
      const s = int16[start + j];
      energy += s * s;
    }
    if (energy < bestEnergy) {
      bestEnergy = energy;
      bestAt = pos;
    }
  }
  return bestAt;
}

function sliceLongPcm(int16, maxSamples = MAX_CHUNK_SAMPLES) {
  const padAllowance = Math.round(((PAD_START_MS + PAD_END_MS) / 1000) * RATE);
  if (int16.length <= maxSamples + padAllowance) return [int16];
  const out = [];
  let start = 0;
  while (start < int16.length) {
    const remaining = int16.length - start;
    if (remaining <= maxSamples + padAllowance) {
      out.push(int16.subarray(start));
      break;
    }
    const cut = findQuietCut(int16, start + maxSamples);
    out.push(int16.subarray(start, cut));
    start = cut;
  }
  return out;
}

function resample(int16, from, to) {
  const n = Math.floor((int16.length * to) / from);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i * from) / to;
    const a = Math.floor(x);
    const b = Math.min(int16.length - 1, a + 1);
    out[i] = Math.round(int16[a] + (int16[b] - int16[a]) * (x - a));
  }
  return out;
}

function readWav(file) {
  const buf = fs.readFileSync(file);
  if (buf.toString("ascii", 0, 4) !== "RIFF") throw new Error("not a wav file");
  let off = 12;
  let fmt = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === "fmt ") {
      fmt = {
        channels: buf.readUInt16LE(off + 10),
        rate: buf.readUInt32LE(off + 12),
        bits: buf.readUInt16LE(off + 22),
      };
    }
    if (id === "data") {
      if (!fmt || fmt.bits !== 16) throw new Error("only 16-bit wav is supported");
      const data = pcmFromBuffer(buf.subarray(off + 8, off + 8 + size));
      const mono = new Int16Array(Math.floor(data.length / fmt.channels));
      for (let i = 0; i < mono.length; i++) mono[i] = data[i * fmt.channels];
      return { rate: fmt.rate, pcm: fmt.rate === RATE ? mono : resample(mono, fmt.rate, RATE) };
    }
    off += 8 + size + (size & 1);
  }
  throw new Error("wav has no data chunk");
}

function writeWav(file, int16, rate = RATE, channels = 1) {
  const header = Buffer.alloc(44);
  const bytes = int16.length * 2;
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + bytes, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2 * channels, 28);
  header.writeUInt16LE(2 * channels, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(bytes, 40);
  fs.writeFileSync(file, Buffer.concat([header, Buffer.from(int16.buffer, int16.byteOffset, bytes)]));
}

module.exports = {
  RATE,
  PAD_START_MS,
  PAD_END_MS,
  MAX_CHUNK_SEC,
  MAX_CHUNK_SAMPLES,
  toFloat,
  pcmFromBuffer,
  concatParts,
  findQuietCut,
  sliceLongPcm,
  resample,
  readWav,
  writeWav,
};
