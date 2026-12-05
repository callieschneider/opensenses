// Region snip and multi-display screen capture via macOS /usr/sbin/screencapture.
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { nativeImage } = require("electron");
const native = require("../daemon/native");

const SCREEN_WORDS =
  /\b(my|the|this|these|that|other|left|right|second|main|big|external)\s+(screen|screens|display|displays|monitor|monitors|window)\b|\bon (my )?screen\b|\blook at (this|that|it)\b|\bwhat am i looking at\b|\bcan you see\b/i;

function wantsScreens(text) {
  return SCREEN_WORDS.test(String(text || ""));
}

function screencapture(args) {
  return new Promise((resolve) =>
    execFile("/usr/sbin/screencapture", args, { timeout: 120000 }, (err) => resolve(!err)),
  );
}

function toJpegDataUrl(file, maxWidth = 1600) {
  let img = nativeImage.createFromPath(file);
  if (img.isEmpty()) return null;
  const { width } = img.getSize();
  if (width > maxWidth) img = img.resize({ width: maxWidth, quality: "good" });
  const base64 = img.toJPEG(82).toString("base64");
  return {
    dataUrl: `data:image/jpeg;base64,${base64}`,
    base64,
    mimeType: "image/jpeg",
    size: img.getSize(),
  };
}

function tmpCaptureFile(dataDir, name) {
  const dir = path.join(dataDir, "captures");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${Date.now()}-${name}`);
}

async function snipRegion(dataDir, { maxWidth = 1600 } = {}) {
  const file = tmpCaptureFile(dataDir, "snip.png");
  try {
    await screencapture(["-i", "-x", "-o", file]);
    if (!fs.existsSync(file)) return { cancelled: true, image: null };
    const encoded = toJpegDataUrl(file, maxWidth);
    if (!encoded) return { cancelled: false, empty: true, image: null };
    return { cancelled: false, empty: false, image: encoded.dataUrl, base64: encoded.base64, mimeType: encoded.mimeType };
  } finally {
    fs.unlink(file, () => {});
  }
}

async function captureScreens(dataDir, { display, maxWidth = 1600 } = {}) {
  const perm = await native.screenStatus().catch(() => ({ granted: false }));
  if (!perm?.granted) return [];
  const list = await native.displays();
  const chosen = display ? list.filter((d) => d.index === Number(display)) : list;
  if (!list.length || !chosen.length) return [];
  const files = list.map((d) => tmpCaptureFile(dataDir, `display-${d.index}.png`));
  try {
    await screencapture(["-x", ...files]);
    const out = [];
    for (const d of chosen) {
      const f = files[d.index - 1];
      if (f && fs.existsSync(f)) {
        const encoded = toJpegDataUrl(f, maxWidth);
        if (encoded) {
          out.push({
            display: d.index,
            name: d.name,
            main: d.main,
            width: encoded.size.width,
            height: encoded.size.height,
            image: encoded.dataUrl,
            base64: encoded.base64,
            mimeType: encoded.mimeType,
          });
        }
      }
    }
    return out;
  } finally {
    for (const f of files) fs.unlink(f, () => {});
  }
}

module.exports = { wantsScreens, snipRegion, captureScreens };
