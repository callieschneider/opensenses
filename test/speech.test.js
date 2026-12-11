// On-device Silero VAD + Parakeet TDT tests (offline, >100s chunking, live streaming, worker thread).
// Auto-skips cleanly if Parakeet weights are not installed locally yet.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const speech = require("../src/daemon/speech");
const { createLiveStream } = require("../src/daemon/live-stream");
const { SpeechWorker } = require("../src/daemon/speech-worker");

const fixture = (name) => path.join(__dirname, "fixtures", name);
const hasModel = Boolean(speech.parakeetDir());
const hasFixture = fs.existsSync(fixture("dictation.wav"));
const skipReason = !hasModel ? "Parakeet model not downloaded locally" : !hasFixture ? "Run npm run test:fixtures first" : false;

function padded(pcm, beforeSec, afterSec, noise = 40) {
  const before = Math.round(beforeSec * speech.RATE);
  const after = Math.round(afterSec * speech.RATE);
  const out = new Int16Array(before + pcm.length + after);
  for (let i = 0; i < out.length; i++) out[i] = Math.round((Math.random() - 0.5) * noise);
  out.set(pcm, before);
  return out;
}

test("speech: noise words are dropped", () => {
  assert.equal(speech.isNoise("Thank you."), true);
  assert.equal(speech.isNoise("Thank you for the notes"), false);
});

test("speech: offline transcription trims silence and recognizes speech", { skip: skipReason }, () => {
  const { pcm } = speech.readWav(fixture("dictation.wav"));
  const r = speech.transcribe(padded(pcm, 2, 3));
  assert.equal(r.reason, "ok");
  assert.match(r.text.toLowerCase(), /quarterly|budget|report/);
  assert.match(r.text.toLowerCase(), /friday/);
  assert.ok(r.speechSec < r.audioSec - 3, "leading/trailing silence trimmed");
});

test("speech: room noise alone returns empty transcript", { skip: skipReason }, () => {
  const r = speech.transcribe(padded(new Int16Array(0), 3, 0, 200));
  assert.equal(r.text, "");
});

test("speech: >100s continuous speech chunks safely within ONNX memory limits", { skip: skipReason }, () => {
  const { pcm } = speech.readWav(fixture("dictation.wav"));
  const repeats = 30;
  const gap = Math.round(0.4 * speech.RATE);
  const stride = pcm.length + gap;
  const longPcm = new Int16Array(stride * repeats);
  for (let i = 0; i < repeats; i++) longPcm.set(pcm, i * stride);
  const r = speech.transcribe(longPcm);
  assert.equal(r.reason, "ok");
  assert.ok(r.chunks >= 4, `expected >=4 chunks, got ${r.chunks}`);
  assert.match(r.text.toLowerCase(), /budget|report/);
});

test("speech: progressive live stream decodes pauses in background and handles errors cleanly", { skip: skipReason }, () => {
  const { pcm } = speech.readWav(fixture("dictation.wav"));
  const pause = Math.round(1.0 * speech.RATE);
  const stride = pcm.length + pause;
  const multi = new Int16Array(stride * 5);
  for (let i = 0; i < 5; i++) multi.set(pcm, i * stride);

  const stream = createLiveStream();
  const frameSize = Math.round(0.2 * speech.RATE);
  for (let off = 0; off < multi.length; off += frameSize) {
    stream.push(multi.subarray(off, Math.min(off + frameSize, multi.length)));
  }
  const r = stream.finish();
  assert.equal(r.reason, "ok");
  assert.ok(r.streamedChunks >= 1, `expected >=1 background-streamed chunks, got ${r.streamedChunks}`);
  assert.ok(r.bgSttMs > 0);
  const hits = (r.text.toLowerCase().match(/friday/g) || []).length;
  assert.equal(hits, 5, `expected all 5 utterances transcribed, got ${hits}: ${r.text}`);

  // Short 0.6s thinking pause stays inside one unified pass instead of splitting mid-sentence.
  const shortPause = Math.round(0.6 * speech.RATE);
  const shortMulti = new Int16Array((pcm.length + shortPause) * 2);
  shortMulti.set(pcm, 0);
  shortMulti.set(pcm, pcm.length + shortPause);
  const sShort = createLiveStream();
  for (let off = 0; off < shortMulti.length; off += frameSize) {
    sShort.push(shortMulti.subarray(off, Math.min(off + frameSize, shortMulti.length)));
  }
  const sr = sShort.finish();
  assert.equal(sr.chunks, 1, `expected 1 unified chunk across 0.6s pause, got ${sr.chunks}`);

  const broken = createLiveStream();
  broken.vad = { acceptWaveform() { throw new Error("boom-vad"); }, isEmpty: () => true, reset() {} };
  broken.push(pcm.subarray(0, frameSize));
  assert.throws(() => broken.finish(), /boom-vad/);
});

test("speech-worker: off-thread worker transcribes FIFO without blocking the event loop", { skip: skipReason }, async () => {
  const sw = new SpeechWorker();
  try {
    const { pcm } = speech.readWav(fixture("dictation.wav"));
    let ticks = 0;
    const iv = setInterval(() => ticks++, 15);
    const [r1, r2] = await Promise.all([sw.transcribe(pcm), sw.transcribe(pcm)]);
    clearInterval(iv);
    assert.equal(r1.reason, "ok");
    assert.equal(r2.text, r1.text);
    assert.ok(ticks >= 5, `expected responsive event loop, got ${ticks} ticks`);
  } finally {
    await sw.close();
  }
});
