// Region snip and multi-display screen capture via macOS /usr/sbin/screencapture.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { nativeImage } = require("electron");
const native = require("../daemon/native");

const SCREEN_WORDS =
  /\b(my|the|this|these|that|other|left|right|second|main|big|external)\s+(screen|screens|display|displays|monitor|monitors|window)\b|\bon (my )?screen\b|\blook at (this|that|it)\b|\bwhat am i looking at\b|\bcan you see\b/i;

function wantsScreens(text) {
  return SCREEN_WORDS.test(String(text || ""));
}

// Use spawn + resolve on "exit" (not execFile / "close") so interactive `screencapture -i`
// cannot hang forever if macOS UI/XPC helpers inherit open stdio file descriptors.
function screencapture(args, { bin = "/usr/sbin/screencapture", timeoutMs = 120000 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let stderr = "";
    const child = spawn(bin, args, { stdio: ["ignore", "ignore", "pipe"] });
    const done = (ok, errMsg = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stderr?.destroy();
      } catch {}
      resolve({ ok, stderr: (stderr || errMsg).trim() });
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {}
      done(false, "screencapture timed out");
    }, timeoutMs);
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (d) => {
      if (stderr.length < 2048) stderr += d;
    });
    child.on("error", (err) => done(false, err.message));
    child.on("exit", (code) => done(code === 0));
  });
}

function toJpegDataUrl(file, maxWidth = 1600) {
  let img = nativeImage.createFromPath(file);
  if (img.isEmpty()) return null;
  const origSize = img.getSize();
  if (origSize.width > maxWidth) img = img.resize({ width: maxWidth, quality: "good" });
  const base64 = img.toJPEG(82).toString("base64");
  return {
    dataUrl: `data:image/jpeg;base64,${base64}`,
    base64,
    mimeType: "image/jpeg",
    size: img.getSize(),
    origSize,
  };
}

function tmpCaptureFile(dataDir, name) {
  const dir = path.join(dataDir, "captures");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${Date.now()}-${name}`);
}

function savedSnipFile(dataDir) {
  const d = new Date();
  const pad = (n, l = 2) => String(n).padStart(l, "0");
  const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const stamp = `${day}T${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`;
  const dir = path.join(dataDir, "captures", "snips", day);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${stamp}-snip.png`);
}

async function snipRegion(dataDir, { maxWidth = 1600 } = {}) {
  const file = savedSnipFile(dataDir);
  const run = await screencapture(["-i", "-x", "-o", file]);
  if (!fs.existsSync(file)) {
    const permDenied = /could not create image|declined|permission|not permitted/i.test(run.stderr || "");
    return { cancelled: !permDenied, empty: permDenied, image: null, path: null, stderr: run.stderr };
  }
  const encoded = toJpegDataUrl(file, maxWidth);
  if (!encoded) {
    fs.unlink(file, () => {});
    return { cancelled: false, empty: true, image: null, path: null };
  }
  return {
    cancelled: false,
    empty: false,
    path: file,
    image: encoded.dataUrl,
    base64: encoded.base64,
    mimeType: encoded.mimeType,
    width: encoded.origSize.width,
    height: encoded.origSize.height,
  };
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

module.exports = { wantsScreens, screencapture, snipRegion, captureScreens };
