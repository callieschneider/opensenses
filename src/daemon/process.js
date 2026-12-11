// Background senses daemon (Electron utilityProcess).
// Owns microphone capture, on-device Silero VAD + Parakeet STT, native hotkeys,
// clipboard-preserving paster, 2-channel meeting recorder, and opt-in Shared Ear + wake word.
const fs = require("node:fs");
const path = require("node:path");
const speech = require("./speech");
const { SpeechWorker } = require("./speech-worker");
const native = require("./native");
const { Dictation } = require("./dictation");
const { SharedEar } = require("./ear");
const wake = require("./wake");
const { Meetings } = require("./meeting");
const { loadRecentDictations, FailedDictations } = require("./history");
const { ClipStore } = require("./clip-store");
const { pruneDictationLogFile, pruneClipsDir } = require("../main/retention");

const port = process.parentPort;
const send = (msg) => port?.postMessage(msg);
const log = (...a) => send({ type: "log", line: a.join(" ") });

const STREAM_CHUNK_BYTES = 6400; // 200ms of 16 kHz mono Int16
const fakeMic = process.env.OPENSENSES_FAKE_MIC;
const dryType = process.env.OPENSENSES_DRY_TYPE === "1";

let settings = null;
let dataDir = null;
let modelsDir = null;
let hotkeyProc = null;
let hotkeysWanted = false;
let speechWarmed = false;
let activeCaptureCount = 0;
let nextLiveStreamId = 1;
let nextMainReqId = 1;

const activeMics = new Set();
const speechWorker = new SpeechWorker();
const paster = new native.Paster();
const pcmStreamIds = new WeakMap();
const pcmFieldContext = new WeakMap();
const seqStreamIds = new Map();
const mainRequests = new Map();

let meetings = null;
let failedStore = null;
let clipStore = null;
let ear = null;

function requestMain(msg, timeoutMs = 2800) {
  if (!port) return Promise.resolve(null);
  const id = nextMainReqId++;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      mainRequests.delete(id);
      resolve(null);
    }, timeoutMs);
    mainRequests.set(id, (res) => {
      clearTimeout(timer);
      resolve(res);
    });
    send({ ...msg, id });
  });
}

function earAcquire() {
  if (++activeCaptureCount === 1) ear?.setFocus("opensenses", true);
}

function earRelease() {
  activeCaptureCount = Math.max(0, activeCaptureCount - 1);
  if (activeCaptureCount === 0) ear?.setFocus("opensenses", false);
}

async function cleanTranscript(rawText, fieldContext = null) {
  if (!rawText || dryType) {
    return { text: rawText, ms: 0, mode: "off", appliedTerms: [], suppressTrailingSpace: false, fieldMode: "prose" };
  }
  if (settings?.dictation?.cleanup === false && settings?.dictation?.smartFormatting === false) {
    return { text: rawText, ms: 0, mode: "off", appliedTerms: [], suppressTrailingSpace: false, fieldMode: "prose" };
  }
  const timeoutMs = Math.min(12000, 4500 + Math.ceil(rawText.length / 1000) * 800);
  const reply = await requestMain({ type: "clean-dictation", rawText, fieldContext }, timeoutMs);
  if (reply && typeof reply.cleanedText === "string" && reply.cleanedText.trim()) {
    return {
      text: reply.cleanedText.trim(),
      ms: typeof reply.ms === "number" ? reply.ms : 0,
      mode: reply.mode || "local",
      appliedTerms: reply.appliedTerms || [],
      suppressTrailingSpace: Boolean(reply.suppressTrailingSpace),
      fieldMode: reply.fieldMode || "prose",
      fallback: reply.fallback,
    };
  }
  return { text: rawText, ms: 0, mode: "local", appliedTerms: [], suppressTrailingSpace: false, fieldMode: "prose", fallback: "ipc-timeout" };
}

function createMicCapture() {
  if (fakeMic) {
    return {
      async start() {},
      async stop() {
        return speech.readWav(fakeMic).pcm;
      },
    };
  }
  const streamId = nextLiveStreamId++;
  let fieldPromise = null;
  let live = null;
  let untap = null;
  let tapChunks = [];
  let acquired = false;
  let streamOpened = false;
  let streamCancelled = false;
  let accBufs = [];
  let accBytes = 0;

  const flushStreamBytes = (force = false) => {
    if (!streamOpened || streamCancelled || accBytes === 0) return;
    if (!force && accBytes < STREAM_CHUNK_BYTES) return;
    const merged = accBufs.length === 1 ? accBufs[0] : Buffer.concat(accBufs, accBytes);
    const evenLen = merged.length & ~1;
    if (evenLen > 0) {
      const ab = new ArrayBuffer(evenLen);
      merged.copy(Buffer.from(ab), 0, 0, evenLen);
      speechWorker.streamPush(streamId, new Int16Array(ab));
    }
    const rem = merged.length - evenLen;
    if (rem > 0 && !force) {
      accBufs = [merged.subarray(evenLen)];
      accBytes = rem;
    } else {
      accBufs = [];
      accBytes = 0;
    }
  };

  const onChunk = (d) => {
    if (!d || d.length === 0 || streamCancelled) return;
    if (untap) tapChunks.push(d);
    accBufs.push(d);
    accBytes += d.length;
    if (accBytes >= STREAM_CHUNK_BYTES) flushStreamBytes(false);
  };

  const cancelStream = () => {
    streamCancelled = true;
    accBufs = [];
    accBytes = 0;
    if (live) live.onData = null;
    if (untap) {
      untap();
      untap = null;
    }
    tapChunks = [];
    if (streamOpened) {
      streamOpened = false;
      speechWorker.streamCancel(streamId);
    }
  };

  const release = () => {
    if (live) activeMics.delete(live);
    if (!acquired) return;
    acquired = false;
    earRelease();
  };

  return {
    async start() {
      if (!acquired) {
        acquired = true;
        earAcquire();
      }
      fieldPromise = native.available() ? native.focusedField().catch(() => null) : Promise.resolve(null);
      if (!streamCancelled) {
        streamOpened = true;
        speechWorker.streamStart(streamId);
      }
      // If Shared Ear already owns the open mic stream, tap it directly for 0ms start latency.
      if (ear?.active) {
        tapChunks = [];
        untap = ear.addTap(onChunk);
        return;
      }
      live = new native.Mic();
      activeMics.add(live);
      live.onData = onChunk;
      try {
        await live.start();
      } catch (err) {
        cancelStream();
        release();
        throw err;
      }
    },
    async cancel() {
      cancelStream();
      try {
        if (live) await live.stop();
      } finally {
        release();
      }
    },
    async stop() {
      try {
        let pcm;
        if (untap) {
          untap();
          untap = null;
          const buf = Buffer.concat(tapChunks);
          tapChunks = [];
          pcm = new Int16Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + (buf.byteLength & ~1)));
        } else if (live) {
          pcm = await live.stop();
          live.onData = null;
        } else {
          pcm = new Int16Array(0);
        }
        if (pcm.length === 0) {
          cancelStream();
          if (live) log(`mic returned 0 bytes: ready=${live.meta.ready} dur=${live.meta.durationMs}ms code=${live.meta.exitCode}`);
          else {
            log("shared ear tap returned 0 bytes; restarting shared ear mic");
            if (ear?.wanted) void ear.restart().catch(() => {});
          }
        } else {
          if (streamOpened && !streamCancelled) {
            flushStreamBytes(true);
            pcmStreamIds.set(pcm, streamId);
          }
          if (fieldPromise) {
            let fieldTimer = null;
            const field = await Promise.race([
              fieldPromise,
              new Promise((r) => {
                fieldTimer = setTimeout(() => r(null), 60);
              }),
            ]);
            if (fieldTimer) clearTimeout(fieldTimer);
            if (field && typeof field === "object" && field.ok !== false) pcmFieldContext.set(pcm, field);
          }
        }
        return pcm;
      } finally {
        release();
      }
    },
  };
}

const dictation = new Dictation({
  capture: createMicCapture,
  transcribe: async (pcm, meta) => {
    const streamId = pcm && typeof pcm === "object" ? pcmStreamIds.get(pcm) : null;
    if (meta?.seq) seqStreamIds.delete(meta.seq);
    if (!pcm || pcm.length === 0) {
      if (streamId) speechWorker.streamCancel(streamId);
      return { text: "", reason: "no-audio", audioSec: 0, vadMs: 0, sttMs: 0 };
    }
    let stt;
    if (streamId) {
      try {
        stt = await speechWorker.streamFinish(streamId);
        const expectedSec = pcm.length / speech.RATE;
        if (Math.abs((stt?.audioSec || 0) - expectedSec) > 0.5) {
          stt = await speechWorker.transcribe(pcm);
        }
      } catch (err) {
        log(`live stream fallback (${err.message}); decoding clip offline`);
        stt = await speechWorker.transcribe(pcm);
      }
    } else {
      stt = await speechWorker.transcribe(pcm);
    }
    if (!stt.text) return stt;
    const fieldContext = pcm && typeof pcm === "object" ? pcmFieldContext.get(pcm) || null : null;
    const cleaned = await cleanTranscript(stt.text, fieldContext);
    return {
      ...stt,
      rawText: stt.text,
      text: cleaned.text,
      cleanMs: cleaned.ms,
      cleanMode: cleaned.mode,
      cleanApplied: cleaned.appliedTerms,
      suppressTrailingSpace: Boolean(cleaned.suppressTrailingSpace),
      fieldMode: cleaned.fieldMode || "prose",
      ...(cleaned.fallback ? { cleanFallback: cleaned.fallback } : {}),
    };
  },
  type: async (text, meta) => {
    const out = meta?.suppressTrailingSpace || /\s$/.test(text) ? text : `${text} `;
    return dryType ? { ok: true, dry: true } : paster.paste(out);
  },
  onSound: (kind) => {
    if (process.env.OPENSENSES_SILENT) return;
    if (meetings && meetings.state !== "idle") return;
    hotkeyProc?.playSound(kind);
  },
});

dictation.on("state", (state, meta) => send({ type: "state", sense: "dictation", state, queued: meta?.queued || 0 }));
dictation.on("cancelled", (info) => log(`dictation cancelled (${info?.reason || "manual"})`));
dictation.on("audio", (pcm, meta) => {
  const sid = pcm && typeof pcm === "object" ? pcmStreamIds.get(pcm) : null;
  if (meta?.seq && sid) seqStreamIds.set(meta.seq, sid);
  clipStore?.save(meta?.seq, pcm);
});
dictation.on("result", (r) => {
  if (!r.text && typeof r.audioSec === "number" && r.audioSec >= 2.0) {
    const saved = clipStore?.recordFailed(r.seq, r.reason === "noise" ? "Filtered as noise" : "No speech detected", r.audioSec);
    if (saved) send({ type: "dictation-failed", failed: failedStore.list() });
  }
  clipStore?.markDone(r.seq);
  send({ type: "dictated", result: r });
  if (dataDir && r.text) {
    fs.appendFile(
      path.join(dataDir, "dictation.jsonl"),
      JSON.stringify({
        at: new Date().toISOString(),
        text: r.text,
        ...(r.rawText && r.rawText !== r.text ? { rawText: r.rawText } : {}),
        sec: r.audioSec,
        typed: r.typed?.ok ?? false,
      }) + "\n",
      () => {},
    );
    ensureEar().recordExternal({ text: r.text, durationSec: r.audioSec, source: "dictation" });
  }
  const fieldInfo = r.fieldMode && r.fieldMode !== "prose" ? `, field=${r.fieldMode}` : "";
  log(`dictation ${r.why}: ${r.audioSec?.toFixed(1)}s, stt ${r.sttMs}ms, clean ${r.cleanMs || 0}ms${fieldInfo}, ${r.reason}`);
});
dictation.on("error", (err, meta) => {
  if (meta?.seq) {
    const straySid = seqStreamIds.get(meta.seq);
    if (straySid) {
      seqStreamIds.delete(meta.seq);
      speechWorker.streamCancel(straySid);
    }
    const saved = clipStore?.recordFailed(meta.seq, err.message || "Transcription failed");
    if (saved) send({ type: "dictation-failed", failed: failedStore.list() });
    clipStore?.markDone(meta.seq);
  }
  send({ type: "error", sense: "dictation", message: err.message });
});

function startHotkeys() {
  hotkeysWanted = false;
  hotkeyProc?.stop();
  hotkeyProc = null;
  if (!native.available()) return;
  const list = [];
  if (settings.hotkeys.dictate && settings.dictation.enabled) {
    list.push({ id: "dictate", accelerator: settings.hotkeys.dictate });
  }
  if (settings.hotkeys.palette && settings.palette?.enabled !== false) {
    list.push({ id: "palette", accelerator: settings.hotkeys.palette });
  }
  if (!list.length) return;
  hotkeyProc = native.hotkeys(list, (ev) => {
    if (ev.event === "registered") send({ type: "hotkey", id: ev.id, accelerator: ev.accelerator, ok: ev.ok, reason: ev.reason });
    else if (ev.id === "dictate" && ev.event === "down") dictation.down();
    else if (ev.id === "dictate" && ev.event === "up") dictation.up();
    else if (ev.id === "dictate" && ev.event === "cancel") dictation.cancel(ev.reason);
    else if (ev.id === "palette" && ev.event === "down") send({ type: "trigger", id: "palette" });
  });
  hotkeysWanted = true;
  const mine = hotkeyProc;
  mine.child.on("exit", () => {
    if (hotkeysWanted && hotkeyProc === mine) {
      setTimeout(() => hotkeysWanted && hotkeyProc === mine && startHotkeys(), 2000);
    }
  });
}

function ensureEar() {
  if (ear) return ear;
  const sockPath = process.env.OPENSENSES_EAR_SOCK || path.join(path.dirname(dataDir), "ear.sock");
  ear = new SharedEar({
    socketPath: sockPath,
    dataDir,
    createMic: () => new native.Mic(),
    speechWorker,
  });
  ear.on("state", (state) => send({ type: "state", sense: "ear", state, status: ear.status() }));
  ear.on("error", (err) => log(`shared ear error: ${err.message}`));
  ear.on("utterance", (entry) => {
    send({ type: "ear-utterance", entry, status: ear.status() });
    if (!settings?.wake?.enabled) return;
    if (dictation.state !== "idle") return;
    if (entry.focus.length > 0) return;
    const hit = wake.match(entry.text, settings.wake.phrase);
    if (hit) send({ type: "wake", text: entry.text, phrase: hit.phrase, question: hit.question || "" });
  });
  ear.on("external-utterance", (entry) => {
    send({ type: "ear-utterance", entry, status: ear.status() });
  });
  return ear;
}

function applyEar() {
  const wantEar = Boolean(settings?.ear?.enabled || settings?.wake?.enabled);
  const inst = ensureEar();
  if (wantEar && speech.parakeetDir()) void inst.start();
  else void inst.stop();
}

function ensureMeetings() {
  if (meetings) return;
  meetings = new Meetings(path.join(dataDir, "meetings"), {
    transcribeFn: (dir) => speechWorker.transcribeMeeting(dir),
  });
  meetings.on("state", (st) => {
    ear?.setFocus("opensenses-meeting", st.state === "recording" || st.state === "starting");
    send({ type: "state", sense: "meeting", state: st.state, dir: st.dir, seconds: st.seconds });
  });
  meetings.on("problem", (m) => send({ type: "error", sense: "meeting", message: m }));
  meetings.on("transcribed", (r) => {
    send({ type: "meeting-done", result: r });
    log(`meeting transcribed: ${r.lines} lines from ${r.seconds.toFixed(1)}s in ${r.ms}ms`);
  });
  meetings.on("recovered", (r) => log(`meeting recovered: ${r.dir}, ${r.seconds}s`));
  const found = meetings.recover();
  if (found.length) send({ type: "meeting-recovered", found });
}

function warmSpeechIfReady() {
  if (speechWarmed || !speech.parakeetDir()) return;
  speechWarmed = true;
  speechWorker
    .warm()
    .then(async ({ ms }) => {
      log(`speech models loaded in ${ms}ms`);
      send({ type: "speech-ready", ms, parakeet: speech.parakeetDir() });
      applyEar();
      if (clipStore) {
        const recovered = await clipStore.recoverInterrupted({ speechWorker, cleanTranscript, onLog: log });
        if (recovered.length) {
          for (const rec of recovered) {
            if (rec?.text) ensureEar().recordExternal({ text: rec.text, durationSec: rec.audioSec, source: "dictation" });
          }
          send({ type: "dictation-recovered", results: recovered });
        }
        if (failedStore) send({ type: "dictation-failed", failed: failedStore.list() });
      }
    })
    .catch((err) => {
      speechWarmed = false;
      send({ type: "error", sense: "speech", message: err.message });
    });
}

port?.on("message", async ({ data: msg }) => {
  if (!msg || typeof msg !== "object") return;
  switch (msg.type) {
    case "config":
      settings = msg.settings;
      dataDir = msg.dataDir;
      modelsDir = msg.modelsDir || modelsDir;
      fs.mkdirSync(dataDir, { recursive: true });
      if (modelsDir) {
        speech.setModelsDir(modelsDir);
        speechWorker.setModelsDir(modelsDir);
      }
      if (!failedStore) failedStore = new FailedDictations(dataDir);
      if (!clipStore) clipStore = new ClipStore(dataDir, failedStore);
      send({ type: "dictation-history-init", recent: loadRecentDictations(dataDir), failed: failedStore.list() });
      dictation.holdMs = settings.dictation.holdMs;
      dictation.maxSeconds = 0;
      dictation.handsFree = settings.dictation.handsFree !== false;
      startHotkeys();
      ensureMeetings();
      applyEar();
      setTimeout(warmSpeechIfReady, 150);
      break;
    case "model-ready":
      if (msg.modelsDir) {
        modelsDir = msg.modelsDir;
        speech.setModelsDir(modelsDir);
        speechWorker.setModelsDir(modelsDir);
      }
      speechWarmed = false;
      warmSpeechIfReady();
      break;
    case "clean-reply": {
      const done = mainRequests.get(msg.id);
      if (done) {
        mainRequests.delete(msg.id);
        done(msg);
      }
      break;
    }
    case "dictate":
      if (msg.action === "toggle") dictation.toggle();
      else if (msg.action === "cancel") dictation.cancel();
      break;
    case "retry-dictation": {
      try {
        if (!failedStore) throw new Error("History store not initialized.");
        const entry = failedStore.get(msg.failureId);
        if (!entry) throw new Error("Saved audio for that dictation is no longer available.");
        let stt = await speechWorker.transcribeFile(entry.wavPath);
        if (!stt?.text && (stt?.reason === "no-speech" || stt?.reason === "noise")) {
          stt = await speechWorker.transcribeFile(entry.wavPath, { skipVad: true });
        }
        if (!stt?.text) {
          failedStore.updateError(entry.id, "Retry still found no speech");
          send({ type: "dictation-failed", failed: failedStore.list() });
          send({ type: "reply", id: msg.id, result: { ok: false, reason: stt?.reason || "no-speech" } });
          break;
        }
        const cleaned = await cleanTranscript(stt.text, msg.fieldContext || null);
        const out = cleaned.suppressTrailingSpace || /\s$/.test(cleaned.text) ? cleaned.text : `${cleaned.text} `;
        let appChanged = false;
        if (!dryType && msg.expectedBundleId) {
          const frontNow = await native.frontApp().catch(() => null);
          if (frontNow?.bundleId && frontNow.bundleId !== msg.expectedBundleId) appChanged = true;
        }
        const typed = appChanged
          ? { ok: false, reason: "app-changed" }
          : dryType
            ? { ok: true, dry: true }
            : await paster.paste(out);
        const result = { ...stt, rawText: stt.text, text: cleaned.text, cleanMs: cleaned.ms, typed, why: "retry" };
        failedStore.remove(entry.id);
        clipStore?.prune();
        fs.appendFile(
          path.join(dataDir, "dictation.jsonl"),
          JSON.stringify({ at: new Date().toISOString(), text: result.text, sec: result.audioSec, typed: typed?.ok ?? false, retry: true }) + "\n",
          () => {},
        );
        ensureEar().recordExternal({ text: result.text, durationSec: result.audioSec, source: "dictation" });
        send({ type: "dictation-failed", failed: failedStore.list() });
        send({ type: "dictated", result });
        send({ type: "reply", id: msg.id, result: { ok: true, text: result.text, typed, copiedOnly: appChanged } });
      } catch (err) {
        if (failedStore && msg.failureId) {
          failedStore.updateError(msg.failureId, err.message || "Retry failed");
          send({ type: "dictation-failed", failed: failedStore.list() });
        }
        send({ type: "reply", id: msg.id, error: err.message });
      }
      break;
    }
    case "clear-failed-dictations":
      failedStore?.clear();
      clipStore?.prune();
      send({ type: "dictation-failed", failed: [] });
      break;
    case "meeting": {
      const r =
        msg.action === "start"
          ? meetings.start({ micOnly: Boolean(msg.micOnly) })
          : msg.action === "stop"
            ? meetings.stop()
            : { state: meetings.state, dir: meetings.current };
      send({ type: "reply", id: msg.id, result: r });
      break;
    }
    case "ear-recent":
      send({ type: "reply", id: msg.id, result: { enabled: Boolean(ear?.running), logFile: ear?.logFilePath?.() || "", items: ear ? ear.getRecent(msg.limit || 20) : [] } });
      break;
    case "ear-restart": {
      const inst = ensureEar();
      await inst.stop().catch(() => null);
      if (settings?.ear?.enabled || settings?.wake?.enabled) {
        if (speech.parakeetDir()) await inst.start().catch(() => null);
      }
      send({ type: "reply", id: msg.id, result: inst.status() });
      break;
    }
    case "retention-prune": {
      const cutoff = Number(msg.cutoff);
      if (dataDir && Number.isFinite(cutoff)) {
        pruneDictationLogFile(dataDir, cutoff);
        pruneClipsDir(dataDir, cutoff, { allowPending: Boolean(msg.allowPending) });
        failedStore?.pruneOlderThan(cutoff);
        ear?.pruneOlderThan(cutoff);
        send({
          type: "dictation-history-init",
          recent: loadRecentDictations(dataDir),
          failed: failedStore ? failedStore.list() : [],
        });
      }
      break;
    }
    case "status":
      send({
        type: "reply",
        id: msg.id,
        result: {
          pid: process.pid,
          dictation: dictation.state,
          dictationQueued: dictation.pendingCount,
          helper: native.available(),
          parakeet: speech.parakeetDir(),
          vad: speech.vadModel(),
          ear: ear ? ear.status() : { running: false },
          meeting: meetings?.state || "idle",
        },
      });
      break;
    case "quit":
      hotkeysWanted = false;
      hotkeyProc?.stop();
      await ear?.close().catch(() => null);
      meetings?.quit();
      paster.stop();
      await Promise.allSettled([...activeMics].map((m) => m.stop()));
      await speechWorker.close().catch(() => null);
      process.exit(0);
  }
});

send({ type: "ready", pid: process.pid });
