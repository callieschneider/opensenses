// Progressive live transcription stream: runs Silero VAD on 200ms incoming mic chunks
// and decodes completed speech segments in the background so hotkey release only decodes the tail.
const speech = require("./speech");
const { isIncompleteClause, stitchChunks } = require("./punctuation");

const { RATE, VAD_WINDOW, PAD_START_MS, PAD_END_MS, MAX_CHUNK_SAMPLES, toFloat, concatParts, findQuietCut, recognize, transcribe, isNoise } = speech;
const LIVE_MIN_SILENCE_SEC = 0.85;
const LIVE_MAX_SPEECH_SEC = 24;
const LIVE_MIN_FLUSH_SAMPLES = Math.round(12 * RATE);
const LIVE_SILENCE_FLUSH_SAMPLES = Math.round(6 * RATE);
const LIVE_SILENCE_TRIGGER_SAMPLES = Math.round(1.6 * RATE);
const LIVE_HARD_FLUSH_SAMPLES = Math.round(22 * RATE);
const LIVE_HOLD_RECHECK_SAMPLES = Math.round(4 * RATE);
const LIVE_ROLLING_WINDOW_SAMPLES = 40 * RATE;

const liveVadPool = [];

function acquireLiveVad() {
  if (liveVadPool.length > 0) return liveVadPool.pop();
  return speech.createVadInstance({
    threshold: 0.25,
    minSilenceDuration: LIVE_MIN_SILENCE_SEC,
    minSpeechDuration: 0.08,
    maxSpeechDuration: LIVE_MAX_SPEECH_SEC,
  });
}

function releaseLiveVad(v) {
  if (!v) return;
  try {
    v.reset();
    if (liveVadPool.length < 3) liveVadPool.push(v);
  } catch {}
}

class LiveTranscriptionStream {
  constructor() {
    this.vad = acquireLiveVad();
    this.ringChunks = [];
    this.fallbackChunks = [];
    this.totalSamples = 0;
    this.vadRemainder = new Float32Array(0);
    this.lastEmitted = 0;
    this.pendingParts = [];
    this.pendingLen = 0;
    this.speechSamples = 0;
    this.texts = [];
    this.chunks = 0;
    this.streamedChunks = 0;
    this.heldBoundaries = 0;
    this._lastHoldCheckLen = 0;
    this.bgVadMs = 0;
    this.bgSttMs = 0;
    this._tailSttMs = 0;
    this.failedError = null;
    this.closed = false;
  }

  _sliceRange(absStart, absEnd) {
    const start = Math.max(0, absStart);
    const end = Math.min(this.totalSamples, absEnd);
    const expected = end - start;
    if (expected <= 0) return null;
    const out = new Int16Array(expected);
    let written = 0;
    for (const c of this.ringChunks) {
      const cEnd = c.start + c.pcm.length;
      if (cEnd <= start) continue;
      if (c.start >= end) break;
      const from = Math.max(0, start - c.start);
      const to = Math.min(c.pcm.length, end - c.start);
      const len = to - from;
      if (len > 0) {
        out.set(c.pcm.subarray(from, to), c.start + from - start);
        written += len;
      }
    }
    return written === expected ? out : null;
  }

  _pruneRing() {
    const keepFrom = Math.max(0, this.totalSamples - LIVE_ROLLING_WINDOW_SAMPLES);
    while (this.ringChunks.length > 0) {
      const head = this.ringChunks[0];
      if (head.start + head.pcm.length < keepFrom) this.ringChunks.shift();
      else break;
    }
  }

  _flushPending(isBackground, force = false, minSamples = LIVE_MIN_FLUSH_SAMPLES) {
    if (!this.pendingParts.length) return;
    if (isBackground && !force && this.pendingLen < minSamples) return;
    if (
      isBackground &&
      !force &&
      this.pendingLen < LIVE_HARD_FLUSH_SAMPLES &&
      this.pendingLen - this._lastHoldCheckLen < LIVE_HOLD_RECHECK_SAMPLES
    ) {
      return;
    }
    const merged = concatParts(this.pendingParts);
    const t0 = Date.now();
    const text = recognize(merged);
    const dt = Date.now() - t0;
    if (isBackground) this.bgSttMs += dt;
    else this._tailSttMs += dt;

    // Hold mid-clause pauses while under the hard chunk cap so Parakeet decodes
    // the finished sentence in one pass instead of dropping a fake period.
    if (isBackground && !force && this.pendingLen < LIVE_HARD_FLUSH_SAMPLES && isIncompleteClause(text)) {
      this.heldBoundaries += 1;
      this._lastHoldCheckLen = this.pendingLen;
      return;
    }

    this.pendingParts = [];
    this.pendingLen = 0;
    this._lastHoldCheckLen = 0;
    this.chunks += 1;
    if (isBackground) this.streamedChunks += 1;
    if (text) this.texts.push(text);
  }

  _drainVad(isFinal) {
    const padS = Math.round((PAD_START_MS / 1000) * RATE);
    const padE = Math.round((PAD_END_MS / 1000) * RATE);
    while (!this.vad.isEmpty()) {
      const seg = this.vad.front(false);
      const segStart = Math.max(0, seg.start);
      const segSamples = seg.samples;
      const segLen = segSamples.length;
      const segEnd = segStart + segLen;
      this.vad.pop();

      const start = Math.max(this.lastEmitted, segStart - padS);
      let end = Math.min(this.totalSamples, segEnd + padE);

      if (!isFinal && segLen >= (LIVE_MAX_SPEECH_SEC - 0.5) * RATE) {
        const searchStart = Math.max(start, segEnd - Math.round(0.35 * RATE));
        const tailSlice = this._sliceRange(searchStart, segEnd);
        if (tailSlice && tailSlice.length > Math.round(0.1 * RATE)) {
          const targetInSlice = Math.max(0, tailSlice.length - Math.round(0.12 * RATE));
          const localCut = findQuietCut(tailSlice, targetInSlice);
          const candidateEnd = searchStart + localCut;
          if (candidateEnd > start && candidateEnd <= segEnd && segEnd - candidateEnd <= padS) {
            end = candidateEnd;
          }
        }
      }

      let piece = this._sliceRange(start, end);
      if ((!piece || piece.length === 0) && segLen > 0) {
        piece = new Int16Array(segLen);
        for (let i = 0; i < segLen; i++) {
          const s = Math.max(-1, Math.min(1, segSamples[i]));
          piece[i] = Math.round(s * 32767);
        }
        end = Math.max(this.lastEmitted, segEnd);
      }

      if (piece && piece.length > 0) {
        if (!isFinal && this.pendingLen > 0 && this.pendingLen + piece.length > MAX_CHUNK_SAMPLES) {
          this._flushPending(true, true);
        }
        this.pendingParts.push(piece);
        this.pendingLen += piece.length;
        this.speechSamples += piece.length;
        this.lastEmitted = Math.max(this.lastEmitted, end);
      }
      if (!isFinal && this.pendingLen >= LIVE_MIN_FLUSH_SAMPLES) {
        this._flushPending(true, this.pendingLen >= LIVE_HARD_FLUSH_SAMPLES);
      }
    }
  }

  push(int16) {
    if (this.closed || this.failedError || !int16 || int16.length === 0) return;
    if (!this.vad) {
      this.fallbackChunks.push(int16);
      this.totalSamples += int16.length;
      return;
    }
    const t0 = Date.now();
    const bgSttBefore = this.bgSttMs;
    try {
      this.ringChunks.push({ start: this.totalSamples, pcm: int16 });
      this.totalSamples += int16.length;
      const incoming = toFloat(int16);
      let combined = incoming;
      if (this.vadRemainder.length > 0) {
        combined = new Float32Array(this.vadRemainder.length + incoming.length);
        combined.set(this.vadRemainder, 0);
        combined.set(incoming, this.vadRemainder.length);
      }
      let off = 0;
      while (off + VAD_WINDOW <= combined.length) {
        this.vad.acceptWaveform(combined.subarray(off, off + VAD_WINDOW));
        off += VAD_WINDOW;
      }
      this.vadRemainder = off < combined.length ? combined.slice(off) : new Float32Array(0);
      this._drainVad(false);
      if (
        this.pendingLen >= LIVE_SILENCE_FLUSH_SAMPLES &&
        this.totalSamples - this.lastEmitted >= LIVE_SILENCE_TRIGGER_SAMPLES &&
        this.pendingLen > this._lastHoldCheckLen
      ) {
        this._flushPending(true, false, LIVE_SILENCE_FLUSH_SAMPLES);
      }
      const sttSpent = this.bgSttMs - bgSttBefore;
      this.bgVadMs += Math.max(0, Date.now() - t0 - sttSpent);
      this._pruneRing();
    } catch (err) {
      this.failedError = err instanceof Error ? err : new Error(String(err));
      releaseLiveVad(this.vad);
      this.vad = null;
      this.ringChunks = [];
      this.pendingParts = [];
      this.pendingLen = 0;
    }
  }

  finish() {
    if (this.failedError) {
      this.closed = true;
      const err = this.failedError;
      this.failedError = null;
      throw err;
    }
    if (this.closed) {
      return { text: "", reason: "no-audio", audioSec: 0, speechSec: 0, chunks: 0, streamedChunks: 0, vadMs: 0, sttMs: 0 };
    }
    this.closed = true;
    if (!this.vad) {
      const full = concatParts(this.fallbackChunks);
      this.fallbackChunks = [];
      return transcribe(full);
    }
    const t0 = Date.now();
    this._tailSttMs = 0;
    try {
      if (this.vadRemainder.length > 0) {
        this.vad.acceptWaveform(this.vadRemainder);
        this.vadRemainder = new Float32Array(0);
      }
      this.vad.flush();
      this._drainVad(true);
      const t1 = Date.now();
      this._flushPending(false, true);
      const tailVadMs = t1 - t0;
      const tailSttMs = this._tailSttMs;
      if (this.speechSamples === 0) {
        return {
          text: "",
          reason: "no-speech",
          audioSec: this.totalSamples / RATE,
          speechSec: 0,
          chunks: 0,
          streamedChunks: 0,
          heldBoundaries: this.heldBoundaries,
          vadMs: tailVadMs,
          sttMs: 0,
          bgVadMs: this.bgVadMs,
          bgSttMs: this.bgSttMs,
        };
      }
      const text = stitchChunks(this.texts);
      const noise = !text || (this.chunks === 1 && isNoise(text));
      return {
        text: noise ? "" : text,
        reason: noise ? "noise" : "ok",
        audioSec: this.totalSamples / RATE,
        speechSec: this.speechSamples / RATE,
        chunks: this.chunks,
        streamedChunks: this.streamedChunks,
        heldBoundaries: this.heldBoundaries,
        vadMs: tailVadMs,
        sttMs: tailSttMs,
        bgVadMs: this.bgVadMs,
        bgSttMs: this.bgSttMs,
      };
    } finally {
      releaseLiveVad(this.vad);
      this.vad = null;
      this.ringChunks = [];
      this.pendingParts = [];
    }
  }

  cancel() {
    if (this.closed) return;
    this.closed = true;
    releaseLiveVad(this.vad);
    this.vad = null;
    this.ringChunks = [];
    this.pendingParts = [];
    this.fallbackChunks = [];
  }
}

function createLiveStream() {
  return new LiveTranscriptionStream();
}

function warmLiveVad() {
  releaseLiveVad(acquireLiveVad());
}

module.exports = { LiveTranscriptionStream, createLiveStream, warmLiveVad };
