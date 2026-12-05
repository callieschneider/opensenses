// Pure macOS Spotlight (mdfind) file search with zero external daemon dependencies.
const { execFile } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");

const HOME = os.homedir();
const tilde = (p) => (p.startsWith(HOME) ? "~" + p.slice(HOME.length) : p);
const SKIP_DIR_RE = /\/(Library|node_modules|\.git|\.Trash|\.cache|__pycache__|\.ssh|\.gnupg|\.aws|\.kube)\//;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|heic)$/i;
const SENSITIVE_PATH_RE =
  /(?:^|\/)(?:\.env(?:\.[^/]+)?|\.netrc|\.npmrc|\.pypirc|\.docker\/config\.json|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|secrets?\.[^/]+|vault\.[^/]+)|(?:\.(?:pem|p12|pfx|key|kdbx|keychain(?:-db)?)$)|(?:credential|keychain)/i;

function runMdfind(args, limit = 15, timeout = 1000) {
  return new Promise((resolve) => {
    execFile("/usr/bin/mdfind", args, { timeout, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) return resolve([]);
      resolve(
        String(stdout || "")
          .split("\n")
          .filter((p) => p && !SKIP_DIR_RE.test(p) && !p.endsWith(".app"))
          .slice(0, limit),
      );
    });
  });
}

async function searchFiles(q, { k = 8, kinds = null, scope = HOME } = {}) {
  const query = String(q || "").trim();
  if (query.length < 2) return [];
  const esc = query.replace(/["\\*]/g, "").trim();
  if (!esc) return [];

  const kindFilter = kinds === "image" ? ' && kMDItemContentTypeTree == "public.image"' : "";
  const nameQuery = `kMDItemFSName == "*${esc}*"cd${kindFilter}`;
  const contentQuery = `kMDItemTextContent == "*${esc}*"cd${kindFilter}`;

  const [nameHits, contentHits] = await Promise.all([
    runMdfind(["-onlyin", scope, nameQuery], Math.max(12, k * 2), 800),
    kinds === "image" || esc.length < 3 ? Promise.resolve([]) : runMdfind(["-onlyin", scope, contentQuery], k * 2, 900),
  ]);

  const seen = new Map();
  const qn = query.toLowerCase();
  const wantsExtension = qn.includes(".");

  const scoreFile = (filePath, lane, rank) => {
    const base = path.basename(filePath).toLowerCase();
    const stem = base.replace(/\.[^.]{1,8}$/, "");
    let score = lane === "name" ? 56 - Math.min(18, rank * 2) : 40 - Math.min(14, rank * 2);
    if (base === qn) score += wantsExtension ? 16 : 12;
    else if (stem === qn) score += 10;
    else if (stem.startsWith(qn)) score += 6;
    return score;
  };

  nameHits.forEach((p, i) => {
    seen.set(p, { path: p, lanes: ["name"], score: scoreFile(p, "name", i) });
  });
  contentHits.forEach((p, i) => {
    const prev = seen.get(p);
    if (prev) {
      prev.lanes.push("content");
      prev.score += 8;
    } else {
      seen.set(p, { path: p, lanes: ["content"], score: scoreFile(p, "content", i) });
    }
  });

  return [...seen.values()]
    .sort((a, b) => b.score - a.score || a.path.length - b.path.length)
    .slice(0, k)
    .map((f) => ({
      type: "file",
      kind: IMAGE_EXT_RE.test(f.path) ? "image" : "file",
      title: path.basename(f.path),
      subtitle: tilde(path.dirname(f.path)),
      arg: f.path,
      lanes: f.lanes,
      sensitive: SENSITIVE_PATH_RE.test(f.path),
      score: Math.min(72, f.score),
    }));
}

module.exports = { searchFiles, SENSITIVE_PATH_RE };
