// Push-to-talk + double-tap hands-free dictation state machine with FIFO transcription
// and pipelined end-to-end pasting. Zero dead zone between rapid consecutive clips.
const { EventEmitter } = require("node:events");

class Dictation extends EventEmitter {
  constructor({
    capture,
    transcribe,
    type,
    onSound = () => {},
    holdMs = 400,
    maxSeconds = 0,
    handsFree = true,
    now = () => Date.now(),
  }) {
    super();
    this._captureInput = capture;
    this.transcribeFn = transcribe;
    this.typeFn = type;
    this.onSound = onSound;
    this.doubleTapMs = holdMs;
    this.maxSeconds = maxSeconds;
    this.handsFree = handsFree;
    this.now = now;

    this._captureState = "idle"; // idle | listening | latched
    this._activeCapture = null;
    this._captureToken = 0;
    this._awaitingSecondTap = false;
    this._holdRearmTimer = null;
    this.lastDownAt = 0;
    this.doubleTapTimer = null;
    this.limit = null;

    this._pendingCount = 0;
    this._jobSeq = 0;
    this._transcribeTail = Promise.resolve();
    this._pasteTail = Promise.resolve();
    this._lastEmittedState = "idle";
    this._lastEmittedQueued = 0;
  }

  get holdMs() {
    return this.doubleTapMs;
  }

  set holdMs(v) {
    this.doubleTapMs = v;
  }

  get state() {
    if (this._captureState !== "idle") return this._captureState;
    return this._pendingCount > 0 ? "working" : "idle";
  }

  get pendingCount() {
    return this._pendingCount;
  }

  drain() {
    return this._pasteTail;
  }

  _makeCapture() {
    return typeof this._captureInput === "function" ? this._captureInput() : this._captureInput;
  }

  _syncState() {
    const next = this.state;
    const queued = this._pendingCount;
    if (next !== this._lastEmittedState || queued !== this._lastEmittedQueued) {
      this._lastEmittedState = next;
      this._lastEmittedQueued = queued;
      this.emit("state", next, { queued });
    }
  }

  _clearHoldRearm() {
    if (this._holdRearmTimer) {
      clearTimeout(this._holdRearmTimer);
      this._holdRearmTimer = null;
    }
  }

  _clearTimers() {
    this._awaitingSecondTap = false;
    this._clearHoldRearm();
    if (this.doubleTapTimer) {
      clearTimeout(this.doubleTapTimer);
      this.doubleTapTimer = null;
    }
    if (this.limit) {
      clearTimeout(this.limit);
      this.limit = null;
    }
  }

  async _startCapture(targetState, { silent = false } = {}) {
    this._clearTimers();
    const session = this._makeCapture();
    const token = ++this._captureToken;
    this._activeCapture = session;
    if (!silent) this.onSound("start");
    this._captureState = targetState;
    this._syncState();

    try {
      await session.start();
    } catch (err) {
      if (this._captureToken === token && this._activeCapture === session) {
        this._clearTimers();
        this._activeCapture = null;
        this._captureState = "idle";
        this._syncState();
      }
      this.emit("error", err);
      return;
    }

    if (this._captureToken !== token || this._activeCapture !== session) return;
    clearTimeout(this.limit);
    this.limit = null;
    if (this.maxSeconds > 0) {
      this.limit = setTimeout(() => {
        if (this._captureToken !== token) return;
        void this.finish("limit");
      }, this.maxSeconds * 1000);
      this.limit.unref?.();
    }
  }

  async down() {
    const t = this.now();
    const sinceLast = t - this.lastDownAt;
    this._clearHoldRearm();

    if (this._captureState === "latched") {
      this.lastDownAt = t;
      const done = this.finish("tap");
      const tapDownAt = t;
      const timer = setTimeout(() => {
        if (this._holdRearmTimer !== timer) return;
        this._holdRearmTimer = null;
        if (this._captureState !== "idle") return;
        if (this.now() - tapDownAt < Math.max(1, Math.floor(this.doubleTapMs * 0.8))) return;
        this.lastDownAt = this.now();
        void this._startCapture("listening");
      }, this.doubleTapMs);
      timer.unref?.();
      this._holdRearmTimer = timer;
      return done;
    }

    if (this.handsFree && this._captureState === "listening" && this._awaitingSecondTap && sinceLast < this.doubleTapMs) {
      this.lastDownAt = t;
      this._awaitingSecondTap = false;
      if (this.doubleTapTimer) {
        clearTimeout(this.doubleTapTimer);
        this.doubleTapTimer = null;
      }
      this._captureState = "latched";
      this.onSound("latch");
      this._syncState();
      return;
    }

    if (this._captureState === "listening" && this._awaitingSecondTap) {
      void this.finish("release");
    }

    if (this._captureState !== "idle") return;

    this.lastDownAt = t;
    await this._startCapture("listening");
  }

  async up() {
    this._clearHoldRearm();
    if (this._captureState !== "listening" || this._awaitingSecondTap) return;
    const elapsed = this.now() - this.lastDownAt;
    if (this.handsFree && elapsed < this.doubleTapMs) {
      const remaining = Math.max(0, this.doubleTapMs - elapsed);
      const token = this._captureToken;
      this._awaitingSecondTap = true;
      if (this.doubleTapTimer) clearTimeout(this.doubleTapTimer);
      this.doubleTapTimer = setTimeout(() => {
        if (this._captureToken !== token) return;
        this.doubleTapTimer = null;
        this._awaitingSecondTap = false;
        if (this._captureState === "listening") void this.finish("release");
      }, remaining);
      return;
    }
    return this.finish("release");
  }

  async toggle() {
    if (this._captureState === "idle") {
      this.lastDownAt = this.now();
      await this._startCapture("latched");
    } else if (this._captureState === "listening" || this._captureState === "latched") {
      return this.finish("toggle");
    }
  }

  async cancel(reason = "manual") {
    this._clearHoldRearm();
    if (this._captureState !== "listening" && this._captureState !== "latched") return;
    const heldMs = Math.max(0, this.now() - this.lastDownAt);
    this._clearTimers();
    const session = this._activeCapture;
    this._activeCapture = null;
    this._captureToken++;
    this._captureState = "idle";
    if (heldMs >= 1500) this.onSound("cancel");
    this._syncState();
    await (session?.cancel ? session.cancel() : session?.stop())?.catch(() => null);
    this.emit("cancelled", { reason, heldMs });
  }

  finish(why, { silent = false } = {}) {
    if (this._captureState !== "listening" && this._captureState !== "latched") return Promise.resolve(null);
    this._clearTimers();
    const session = this._activeCapture;
    this._activeCapture = null;
    this._captureToken++;
    if (!silent) this.onSound("stop");
    this._captureState = "idle";
    this._pendingCount++;
    this._syncState();

    const seq = ++this._jobSeq;
    const stopPromise = Promise.resolve().then(() => session.stop());
    const audioReady = stopPromise.then((pcm) => {
      this.emit("audio", pcm, { seq });
      return pcm;
    });

    const transcribeDone = this._transcribeTail
      .then(async () => {
        const pcm = await audioReady;
        const raw = await this.transcribeFn(pcm, { seq });
        return { ok: true, result: { ...raw, why, seq } };
      })
      .catch((err) => ({ ok: false, error: err }));
    this._transcribeTail = transcribeDone.then(() => {}, () => {});

    const prevPaste = this._pasteTail;
    const pasteDone = Promise.all([prevPaste, transcribeDone]).then(async ([, tr]) => {
      let decremented = false;
      const donePending = () => {
        if (decremented) return;
        decremented = true;
        this._pendingCount = Math.max(0, this._pendingCount - 1);
        this._syncState();
      };
      try {
        if (!tr.ok) {
          donePending();
          this.emit("error", tr.error, { seq });
          return null;
        }
        const result = tr.result;
        if (result.text) {
          result.typed = await this.typeFn(result.text, {
            seq,
            queued: Math.max(0, this._pendingCount - 1),
            suppressTrailingSpace: Boolean(result.suppressTrailingSpace),
            fieldMode: result.fieldMode || "prose",
          });
        }
        donePending();
        this.emit("result", result);
        return result;
      } catch (err) {
        donePending();
        this.emit("error", err, { seq });
        return null;
      } finally {
        donePending();
      }
    });
    this._pasteTail = pasteDone.then(() => {}, () => {});

    return pasteDone;
  }
}

module.exports = { Dictation };
