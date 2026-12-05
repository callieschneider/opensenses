// First-run Parakeet TDT 0.6B v2 int8 model downloader with SHA256 verification,
// streaming progress reporting, cancellation, and atomic extraction via macOS tar.
const { execFile } = require("node:child_process");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { PARAKEET_FOLDER, hasParakeetFiles } = require("../daemon/speech");

const PARAKEET_SPEC = {
  id: "parakeet-tdt-0.6b-v2-int8",
  name: "NVIDIA Parakeet TDT 0.6B v2 (int8)",
  license: "CC-BY-4.0",
  archiveFolder: "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8",
  targetFolder: PARAKEET_FOLDER,
  url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2",
  expectedBytes: 482440461,
  sha256: "6fc4426b54aa549a0019b8a75b8dea59164e71790a37ac56a045ad57f915f714",
};

function extractTarBz2(archivePath, destDir) {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/tar", ["-xjf", archivePath, "-C", destDir], { timeout: 180000 }, (err, _stdout, stderr) => {
      if (err) reject(new Error(`Archive extraction failed: ${stderr || err.message}`));
      else resolve();
    });
  });
}

class ModelManager extends EventEmitter {
  constructor(modelsDir, opts = {}) {
    super();
    this.modelsDir = modelsDir;
    this.spec = { ...PARAKEET_SPEC, ...(opts.spec || {}) };
    this.fetchImpl = opts.fetchImpl || globalThis.fetch;
    this.state = {
      phase: this.isInstalled() ? "ready" : "missing",
      downloadedBytes: 0,
      totalBytes: this.spec.expectedBytes,
      percent: this.isInstalled() ? 100 : 0,
      error: null,
      modelDir: this.targetDir(),
    };
    this._abort = null;
    this._promise = null;
    this._cleanupStaleTempFiles();
  }

  _cleanupStaleTempFiles() {
    try {
      if (!fs.existsSync(this.modelsDir)) return;
      for (const name of fs.readdirSync(this.modelsDir)) {
        if (name.endsWith(".tar.bz2.part") || name.startsWith(".stage-")) {
          fs.rmSync(path.join(this.modelsDir, name), { recursive: true, force: true });
        }
      }
    } catch {}
  }

  targetDir() {
    return path.join(this.modelsDir, this.spec.targetFolder);
  }

  isInstalled() {
    return hasParakeetFiles(this.targetDir());
  }

  status() {
    const installed = this.isInstalled();
    if (installed && this.state.phase === "missing") {
      this.state = { ...this.state, phase: "ready", percent: 100, error: null };
    }
    return {
      ...this.state,
      installed,
      spec: {
        id: this.spec.id,
        name: this.spec.name,
        license: this.spec.license,
        expectedBytes: this.spec.expectedBytes,
        sha256: this.spec.sha256,
        url: this.spec.url,
      },
    };
  }

  _update(patch) {
    this.state = { ...this.state, ...patch };
    this.emit("progress", this.status());
  }

  cancel() {
    this._abort?.abort();
  }

  async download() {
    if (this.isInstalled()) {
      this._update({ phase: "ready", percent: 100, error: null });
      return this.targetDir();
    }
    if (this._promise) return this._promise;

    const ac = new AbortController();
    this._abort = ac;
    this._promise = this._runDownload(ac.signal).finally(() => {
      this._abort = null;
      this._promise = null;
    });
    return this._promise;
  }

  async _runDownload(signal) {
    fs.mkdirSync(this.modelsDir, { recursive: true });
    const archivePart = path.join(this.modelsDir, `${this.spec.id}.tar.bz2.part`);
    const stageDir = path.join(this.modelsDir, `.stage-${Date.now()}`);
    const finalDir = this.targetDir();

    this._update({ phase: "downloading", downloadedBytes: 0, totalBytes: this.spec.expectedBytes, percent: 0, error: null });

    try {
      const res = await this.fetchImpl(this.spec.url, { redirect: "follow", signal });
      if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}).`);
      if (!res.body) throw new Error("Empty response body from model server.");

      const totalBytes = Number(res.headers?.get?.("content-length")) || this.spec.expectedBytes;
      const maxDownloadBytes = Math.max(this.spec.expectedBytes * 1.25, 64 * 1024 * 1024);
      const hash = crypto.createHash("sha256");
      const out = fs.createWriteStream(archivePart);
      let streamErr = null;
      out.on("error", (err) => {
        streamErr = err;
      });
      let downloaded = 0;
      let lastEmit = 0;

      const waitForDrain = () =>
        new Promise((resolve, reject) => {
          if (streamErr) return reject(streamErr);
          if (signal?.aborted) return reject(Object.assign(new Error("Download cancelled"), { name: "AbortError" }));
          const onDrain = () => {
            cleanup();
            resolve();
          };
          const onErr = (err) => {
            cleanup();
            reject(err);
          };
          const onAbort = () => {
            cleanup();
            reject(Object.assign(new Error("Download cancelled"), { name: "AbortError" }));
          };
          const cleanup = () => {
            out.off("drain", onDrain);
            out.off("error", onErr);
            signal?.removeEventListener("abort", onAbort);
          };
          out.once("drain", onDrain);
          out.once("error", onErr);
          signal?.addEventListener("abort", onAbort, { once: true });
        });

      const reader = res.body.getReader();
      try {
        while (true) {
          if (streamErr) throw streamErr;
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.length) {
            downloaded += value.length;
            if (downloaded > maxDownloadBytes) {
              throw new Error("Download exceeded maximum expected archive size.");
            }
            hash.update(value);
            if (!out.write(value)) {
              await waitForDrain();
            }
            const now = Date.now();
            if (now - lastEmit >= 120) {
              lastEmit = now;
              const pct = Math.min(99, Math.round((downloaded / Math.max(1, totalBytes)) * 100));
              this._update({ phase: "downloading", downloadedBytes: downloaded, totalBytes, percent: pct });
            }
          }
        }
      } finally {
        reader.cancel().catch(() => null);
        await new Promise((resolve) => {
          if (out.destroyed) return resolve();
          out.once("error", () => resolve());
          out.end(resolve);
        });
      }
      if (streamErr) throw streamErr;

      this._update({ phase: "verifying", downloadedBytes: downloaded, totalBytes, percent: 99 });
      const actualSha = hash.digest("hex");
      if (this.spec.sha256 && actualSha !== this.spec.sha256) {
        throw new Error(`SHA256 mismatch (expected ${this.spec.sha256.slice(0, 12)}..., got ${actualSha.slice(0, 12)}...).`);
      }

      this._update({ phase: "extracting", downloadedBytes: downloaded, totalBytes, percent: 99 });
      fs.mkdirSync(stageDir, { recursive: true });
      await extractTarBz2(archivePart, stageDir);

      const extracted = path.join(stageDir, this.spec.archiveFolder);
      const sourceDir = hasParakeetFiles(extracted) ? extracted : hasParakeetFiles(stageDir) ? stageDir : null;
      if (!sourceDir) throw new Error("Downloaded archive did not contain expected Parakeet ONNX files.");

      fs.rmSync(finalDir, { recursive: true, force: true });
      fs.renameSync(sourceDir, finalDir);
      fs.rmSync(stageDir, { recursive: true, force: true });
      fs.rmSync(archivePart, { force: true });

      this._update({ phase: "ready", downloadedBytes: totalBytes, totalBytes, percent: 100, error: null });
      this.emit("ready", finalDir);
      return finalDir;
    } catch (err) {
      fs.rmSync(archivePart, { force: true });
      fs.rmSync(stageDir, { recursive: true, force: true });
      const cancelled = err?.name === "AbortError";
      this._update({
        phase: cancelled ? "missing" : "error",
        percent: 0,
        error: cancelled ? null : err.message || String(err),
      });
      throw err;
    }
  }
}

module.exports = { ModelManager, PARAKEET_SPEC };
