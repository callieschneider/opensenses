// On-device Silero VAD + NVIDIA Parakeet TDT 0.6B v2 int8 speech recognition via sherpa-onnx-node.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const wav = require("./wav");
const { stitchChunks } = require("./punctuation");

const { RATE, PAD_START_MS, PAD_END_MS, MAX_CHUNK_SAMPLES, toFloat, concatParts, sliceLongPcm } = wav;
const VAD_WINDOW = 512;
const MAX_INTERNAL_SILENCE_MS = 1200;
const MAX_RECOGNIZE_SAMPLES = 30 * RATE;
const PARAKEET_FOLDER = "parakeet-tdt-0.6b-v2-int8";

let customModelsDir = null;
function setModelsDir(dir) {
  customModelsDir = dir || null;
}

function modelSearchDirs() {
  const home = os.homedir();
  return [
    process.env.OPENSENSES_PARAKEET_DIR,
    customModelsDir ? path.join(customModelsDir, PARAKEET_FOLDER) : null,
    path.join(home, "Library/Application Support/OpenSenses/models", PARAKEET_FOLDER),
    path.join(home, ".local/share/opensenses/models", PARAKEET_FOLDER),
  ].filter(Boolean);
}

let sherpa = null;
function lib() {
  if (!sherpa) sherpa = require("sherpa-onnx-node");
  return sherpa;
}

function hasParakeetFiles(dir) {
  return (
    Boolean(dir) &&
    fs.existsSync(path.join(dir, "encoder.int8.onnx")) &&
    fs.existsSync(path.join(dir, "decoder.int8.onnx")) &&
    fs.existsSync(path.join(dir, "joiner.int8.onnx")) &&
    fs.existsSync(path.join(dir, "tokens.txt"))
  );
}

function parakeetDir() {
  return modelSearchDirs().find(hasParakeetFiles) || null;
}

function vadModel() {
  const p = path
    .resolve(__dirname, "../../assets/models/silero_vad.onnx")
    .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  return fs.existsSync(p) ? p : null;
}

let recognizer = null;
function getRecognizer() {
  if (recognizer) return recognizer;
  const dir = parakeetDir();
  if (!dir) throw new Error("Parakeet speech model is not downloaded yet. Open Settings to download it.");
  recognizer = new (lib().OfflineRecognizer)({
    featConfig: { sampleRate: RATE, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: path.join(dir, "encoder.int8.onnx"),
        decoder: path.join(dir, "decoder.int8.onnx"),
        joiner: path.join(dir, "joiner.int8.onnx"),
      },
      tokens: path.join(dir, "tokens.txt"),
      modelType: "nemo_transducer",
      numThreads: 4,
      provider: "cpu",
      debug: 0,
    },
  });
  return recognizer;
}

let vad = null;
function getVad() {
  if (vad) return vad;
  const model = vadModel();
  if (!model) return null;
  vad = new (lib().Vad)(
    {
      sileroVad: {
        model,
        threshold: 0.25,
        minSilenceDuration: 0.25,
        minSpeechDuration: 0.08,
        maxSpeechDuration: 60,
        windowSize: VAD_WINDOW,
      },
      sampleRate: RATE,
      numThreads: 1,
      provider: "cpu",
      debug: 0,
    },
    60,
  );
  return vad;
}

function speechSpans(int16) {
  const v = getVad();
  if (!v) return null;
  const samples = toFloat(int16);
  const spans = [];
  const drain = () => {
    while (!v.isEmpty()) {
      const seg = v.front(false);
      const start = Math.max(0, seg.start);
      const end = Math.min(samples.length, seg.start + seg.samples.length);
      if (end > start) spans.push({ start, end });
      v.pop();
    }
  };
  v.reset();
  try {
    for (let i = 0; i < samples.length; i += VAD_WINDOW) {
      v.acceptWaveform(samples.subarray(i, Math.min(i + VAD_WINDOW, samples.length)));
      drain();
    }
    v.flush();
    drain();
  } finally {
    v.reset();
  }
  return spans;
}

function trim(int16) {
  const spans = speechSpans(int16);
  if (spans === null) return { vad: false, pcm: int16, spans: [], chunks: sliceLongPcm(int16) };
  if (spans.length === 0) return { vad: true, pcm: new Int16Array(0), spans, chunks: [] };
  const padS = Math.round((PAD_START_MS / 1000) * RATE);
  const padE = Math.round((PAD_END_MS / 1000) * RATE);
  const padAllowance = padS + padE;
  const maxGroupSpan = MAX_CHUNK_SAMPLES - padAllowance;
  const gap = Math.round((MAX_INTERNAL_SILENCE_MS / 1000) * RATE);
  const groups = [];
  for (const s of spans) {
    const prev = groups[groups.length - 1];
    if (prev && s.start - prev.end <= gap && Math.max(prev.end, s.end) - prev.start <= maxGroupSpan) {
      prev.end = Math.max(prev.end, s.end);
    } else {
      groups.push({ ...s });
    }
  }
  const parts = [];
  let last = -1;
  for (const g of groups) {
    const start = Math.max(0, g.start - padS, last);
    const end = Math.min(int16.length, g.end + padE);
    if (end > start) parts.push(int16.subarray(start, end));
    last = end;
  }
  const chunks = [];
  let curParts = [];
  let curLen = 0;
  const flush = () => {
    if (!curParts.length) return;
    chunks.push(concatParts(curParts));
    curParts = [];
    curLen = 0;
  };
  for (const p of parts) {
    if (p.length > MAX_CHUNK_SAMPLES + padAllowance) {
      flush();
      chunks.push(...sliceLongPcm(p, MAX_CHUNK_SAMPLES));
      continue;
    }
    if (curLen > 0 && curLen + p.length > MAX_CHUNK_SAMPLES + padAllowance) flush();
    curParts.push(p);
    curLen += p.length;
  }
  flush();
  return { vad: true, pcm: concatParts(parts), spans, chunks };
}

function recognizeOne(int16) {
  if (int16.length === 0) return "";
  const rec = getRecognizer();
  const stream = rec.createStream();
  stream.acceptWaveform({ sampleRate: RATE, samples: toFloat(int16) });
  rec.decode(stream);
  return String(rec.getResult(stream)?.text || "").trim();
}

function recognize(int16) {
  if (int16.length === 0) return "";
  if (int16.length <= MAX_RECOGNIZE_SAMPLES) return recognizeOne(int16);
  return stitchChunks(
    sliceLongPcm(int16, MAX_CHUNK_SAMPLES)
      .map((c) => recognizeOne(c))
      .filter(Boolean),
  );
}

const HALLUCINATIONS = new Set(["", "you", "thank you", "thanks for watching", "bye", "the", "uh", "um", "hmm", "mm"]);
function isNoise(text) {
  return HALLUCINATIONS.has(String(text || "").toLowerCase().replace(/[^a-z' ]/g, "").trim());
}

function transcribe(int16, { skipVad = false } = {}) {
  const t0 = Date.now();
  const trimmed = skipVad ? { vad: false, pcm: int16, spans: [], chunks: sliceLongPcm(int16) } : trim(int16);
  const t1 = Date.now();
  if (trimmed.vad && trimmed.pcm.length === 0) {
    return { text: "", reason: "no-speech", audioSec: int16.length / RATE, vadMs: t1 - t0, sttMs: 0 };
  }
  const chunks = trimmed.chunks && trimmed.chunks.length ? trimmed.chunks : [trimmed.pcm];
  const texts = chunks.map((c) => recognize(c)).filter((t) => t && (!skipVad || !isNoise(t)));
  const text = stitchChunks(texts);
  const t2 = Date.now();
  const noise = !text || (chunks.length === 1 && isNoise(text));
  return {
    text: noise ? "" : text,
    reason: noise ? "noise" : "ok",
    audioSec: int16.length / RATE,
    speechSec: trimmed.pcm.length / RATE,
    chunks: chunks.length,
    vadMs: t1 - t0,
    sttMs: t2 - t1,
  };
}

function createVadInstance(opts = {}) {
  const model = vadModel();
  if (!model) return null;
  return new (lib().Vad)(
    {
      sileroVad: {
        model,
        threshold: opts.threshold ?? 0.25,
        minSilenceDuration: opts.minSilenceDuration ?? 0.45,
        minSpeechDuration: opts.minSpeechDuration ?? 0.08,
        maxSpeechDuration: opts.maxSpeechDuration ?? 20,
        windowSize: VAD_WINDOW,
      },
      sampleRate: RATE,
      numThreads: 1,
      provider: "cpu",
      debug: 0,
    },
    60,
  );
}

function warm() {
  getVad();
  getRecognizer();
}

module.exports = {
  ...wav,
  VAD_WINDOW,
  PARAKEET_FOLDER,
  setModelsDir,
  hasParakeetFiles,
  parakeetDir,
  vadModel,
  createVadInstance,
  speechSpans,
  trim,
  recognize,
  transcribe,
  isNoise,
  warm,
};
