// Local clipboard history (up to 250 text entries and 30 images) with secret filtering.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MAX_TEXT = 100 * 1024;
const KEEP_TEXT = 250;
const KEEP_IMAGES = 30;

function looksLikeSecret(t) {
  const s = String(t || "").trim();
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(s)) return true;
  if (/\b(?:authorization\s*:\s*)?(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{12,}/i.test(s)) return true;
  if (/https?:\/\/(?:hooks\.slack\.com\/services|discord(?:app)?\.com\/api\/webhooks)\//i.test(s)) return true;
  if (/https?:\/\/\S+(?:[/?&](?:token|apikey|api_key|secret|reset|password|auth)[=/][A-Za-z0-9._~+/=-]{12,})/i.test(s)) return true;
  if (s.length < 10 || s.length > 4000) return false;
  const lines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > 6) return false;
  for (const line of lines) {
    const val = line.includes("=") ? line.slice(line.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "") : line;
    if (val.length < 10 || val.length > 220 || /\s/.test(val)) continue;
    if (/^(https?:\/\/|www\.|[~./]|[A-Za-z0-9 _-]+\.[a-z]{2,5}$)/i.test(val)) continue;
    const classes =
      Number(/[A-Z]/.test(val)) +
      Number(/[a-z]/.test(val)) +
      Number(/\d/.test(val)) +
      Number(/[^A-Za-z0-9]/.test(val));
    // Single-token passwords with mixed digits/symbols (e.g. Tr0ub4dor&3)
    if (classes >= 3 && val.length >= 10 && !/^[A-Za-z]+[,.:;!?]+$/.test(val)) return true;
    // High-entropy API keys / opaque tokens
    if (
      val.length >= 16 &&
      /^[A-Za-z0-9+/=_\-.:]+$/.test(val) &&
      (/[A-Z]/.test(val) + /[a-z]/.test(val) + /\d/.test(val) >= 2 || val.length >= 32)
    ) {
      return true;
    }
  }
  return false;
}

class ClipboardHistory {
  constructor(dir, electronClipboard, nativeImage) {
    this.dir = path.join(dir, "clipboard");
    this.file = path.join(this.dir, "history.json");
    this.cb = electronClipboard;
    this.nativeImage = nativeImage;
    this.items = [];
    this.lastHash = "";
    this.lastRawImgSig = "";
    this.timer = null;
    fs.mkdirSync(this.dir, { recursive: true });
    this._load();
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (Array.isArray(raw)) this.items = raw;
    } catch {
      this.items = [];
    }
  }

  _save() {
    try {
      fs.writeFileSync(this.file, JSON.stringify(this.items.slice(0, KEEP_TEXT + KEEP_IMAGES)));
    } catch {}
  }

  start() {
    if (this.timer) return;
    void this._poll();
    this.timer = setInterval(() => void this._poll(), 1200);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  async _poll() {
    if (this._polling) return;
    this._polling = true;
    try {
      // Electron 45+ uses async W3C-style clipboard (has/readText/read/write with ClipboardItem).
      const isAsyncApi = typeof this.cb.availableFormats !== "function" && typeof this.cb.has === "function";
      if (isAsyncApi) {
        const hasText = await this.cb.has("text/plain").catch(() => false);
        if (hasText) {
          const text = await this.cb.readText().catch(() => "");
          if (text && text.trim()) {
            if (text.length > MAX_TEXT || looksLikeSecret(text)) return;
            const hash = "t:" + crypto.createHash("sha1").update(text).digest("hex").slice(0, 16);
            if (hash === this.lastHash) return;
            this.lastHash = hash;
            this._upsert({ hash, kind: "text", text, at: Date.now() });
            return;
          }
        }
        const hasPng = await this.cb.has("image/png").catch(() => false);
        if (hasPng && typeof this.cb.read === "function") {
          const items = await this.cb.read().catch(() => []);
          for (const item of items) {
            if (!item?.types?.includes("image/png")) continue;
            const blob = await item.getType("image/png").catch(() => null);
            if (!blob) continue;
            const png = Buffer.from(await blob.arrayBuffer());
            if (!png.length || png.length > 20 * 1024 * 1024) return;
            const hash = "i:" + crypto.createHash("sha1").update(png).digest("hex").slice(0, 16);
            if (hash === this.lastHash) return;
            this.lastHash = hash;
            const imgPath = path.join(this.dir, `${hash.slice(2)}.png`);
            if (!fs.existsSync(imgPath)) fs.writeFileSync(imgPath, png);
            const img = this.nativeImage ? this.nativeImage.createFromBuffer(png) : null;
            const sz = img && !img.isEmpty() ? img.getSize() : { width: 0, height: 0 };
            this._upsert({
              hash,
              kind: "image",
              text: sz.width && sz.height ? `Image (${sz.width}×${sz.height})` : "Image",
              path: imgPath,
              at: Date.now(),
            });
            return;
          }
        }
        return;
      }

      const formats = this.cb.availableFormats();
      if (!formats.length) return;
      const text = await Promise.resolve(this.cb.readText());
      if (text && text.trim()) {
        if (text.length > MAX_TEXT || looksLikeSecret(text)) return;
        const hash = "t:" + crypto.createHash("sha1").update(text).digest("hex").slice(0, 16);
        if (hash === this.lastHash) return;
        this.lastHash = hash;
        this._upsert({ hash, kind: "text", text, at: Date.now() });
        return;
      }
      if (formats.some((f) => f.startsWith("image/"))) {
        const raw = this.cb.readBuffer("public.png");
        const sample = raw.length ? raw : this.cb.readBuffer("public.tiff");
        if (sample.length) {
          const rawSig =
            "r:" +
            crypto
              .createHash("sha1")
              .update(sample.subarray(0, 262144))
              .update(String(sample.length))
              .digest("hex")
              .slice(0, 16);
          if (rawSig === this.lastRawImgSig) return;
          this.lastRawImgSig = rawSig;
        }
        const img = this.cb.readImage();
        if (img.isEmpty()) return;
        const png = img.toPNG();
        if (!png.length || png.length > 20 * 1024 * 1024) return;
        const hash = "i:" + crypto.createHash("sha1").update(png).digest("hex").slice(0, 16);
        if (hash === this.lastHash) return;
        this.lastHash = hash;
        const imgPath = path.join(this.dir, `${hash.slice(2)}.png`);
        if (!fs.existsSync(imgPath)) fs.writeFileSync(imgPath, png);
        const sz = img.getSize();
        this._upsert({ hash, kind: "image", text: `Image (${sz.width}×${sz.height})`, path: imgPath, at: Date.now() });
      }
    } catch {
    } finally {
      this._polling = false;
    }
  }

  _upsert(entry) {
    this.items = [entry, ...this.items.filter((x) => x.hash !== entry.hash)];
    let imgCount = 0;
    const kept = [];
    for (const it of this.items) {
      if (it.kind === "image") {
        if (++imgCount > KEEP_IMAGES) {
          if (it.path) fs.unlink(it.path, () => {});
          continue;
        }
      }
      if (kept.length < KEEP_TEXT + KEEP_IMAGES) kept.push(it);
    }
    this.items = kept;
    this._save();
  }

  search(query = "", limit = 12) {
    const q = String(query || "").trim().toLowerCase();
    const list = q ? this.items.filter((x) => (x.text || "").toLowerCase().includes(q)) : this.items;
    return list.slice(0, limit);
  }

  _safeUnlinkImage(imgPath) {
    if (!imgPath) return;
    try {
      const baseReal = fs.realpathSync(this.dir);
      const lst = fs.lstatSync(imgPath);
      if (lst.isSymbolicLink()) return;
      const real = fs.realpathSync(imgPath);
      if (real.startsWith(baseReal + path.sep)) fs.unlinkSync(real);
    } catch {}
  }

  pruneOlderThan(cutoffMs) {
    if (typeof cutoffMs !== "number" || !Number.isFinite(cutoffMs)) return 0;
    let removed = 0;
    const kept = [];
    for (const it of this.items) {
      if (typeof it?.at === "number" && it.at >= cutoffMs) {
        kept.push(it);
      } else {
        removed++;
        if (it?.kind === "image" && it?.path) {
          this._safeUnlinkImage(it.path);
        }
      }
    }
    if (removed > 0) {
      this.items = kept;
      // Preserve lastHash/lastRawImgSig so the current pasteboard is not re-captured on the next poll.
      this._save();
    }
    return removed;
  }

  restore(item) {
    if (!item) return false;
    if (item.kind === "image" && item.path && fs.existsSync(item.path)) {
      if (typeof this.cb.writeImage === "function" && this.nativeImage) {
        const img = this.nativeImage.createFromPath(item.path);
        if (!img.isEmpty()) {
          this.cb.writeImage(img);
          return true;
        }
      } else if (typeof this.cb.write === "function") {
        try {
          const { ClipboardItem } = require("electron");
          const png = fs.readFileSync(item.path);
          void this.cb.write([new ClipboardItem({ "image/png": new Blob([png], { type: "image/png" }) })]).catch(() => {});
          return true;
        } catch {}
      }
    }
    if (typeof item.text === "string") {
      void Promise.resolve(this.cb.writeText(item.text)).catch(() => {});
      return true;
    }
    return false;
  }
}

module.exports = { ClipboardHistory, looksLikeSecret };
