#!/usr/bin/env node
// Automated public-release hygiene check:
// Fails if any tracked or source file contains local user paths, Tailscale/private network
// addresses, personal emails, hardcoded API secrets, private keys, or committed build artifacts.
// Optionally reads extra line-separated patterns from a gitignored .public-blocklist.txt.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "native/bin"]);
const BINARY_EXTS = new Set([".png", ".icns", ".onnx", ".wav", ".dmg", ".zip", ".bz2"]);

const RULES = [
  { label: "local-macos-path", re: /\/Users\/[A-Za-z0-9_.-]+\// },
  { label: "local-linux-path", re: /\/home\/(?!user\/)[A-Za-z0-9_.-]+\// },
  { label: "tailscale-host", re: /\b[a-z0-9-]+\.[a-z0-9-]+\.ts\.net\b/i },
  { label: "private-lan-ip", re: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})\b/ },
  { label: "personal-email", re: /\b[A-Za-z0-9._%+-]+@(?:gmail|yahoo|hotmail|icloud|me|proton|protonmail|fastmail)\.[A-Za-z]{2,}\b/i },
  { label: "api-key-literal", re: /\b(?:sk-or-v1-[A-Za-z0-9]{20,}|sk-proj-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xoxb-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16})\b/ },
  { label: "private-key-header", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
];

// Optional local-only blocklist (never committed).
const blocklistPath = path.join(root, ".public-blocklist.txt");
if (fs.existsSync(blocklistPath)) {
  const extra = fs
    .readFileSync(blocklistPath, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  for (const term of extra) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    RULES.push({ label: "local-blocklist", re: new RegExp(escaped, "i") });
  }
}

const findings = [];

function walk(relDir = "") {
  const fullDir = path.join(root, relDir);
  for (const ent of fs.readdirSync(fullDir, { withFileTypes: true })) {
    const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
    if (SKIP_DIRS.has(ent.name) || SKIP_DIRS.has(rel)) continue;
    if (ent.isDirectory()) {
      walk(rel);
      continue;
    }
    if (rel === "scripts/check-public.mjs" || rel === ".public-blocklist.txt" || rel === "package-lock.json") continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (BINARY_EXTS.has(ext)) continue;

    const text = fs.readFileSync(path.join(root, rel), "utf8");
    const lines = text.split("\n");
    lines.forEach((line, idx) => {
      for (const rule of RULES) {
        if (rule.label === "private-key-header" && rel === "src/palette/clipboard.js") continue;
        if (rule.re.test(line)) {
          findings.push(`${rel}:${idx + 1} [${rule.label}] ${line.trim().slice(0, 120)}`);
        }
      }
    });
  }
}

walk();

// Ensure compiled binaries, test audio, and local blocklists are never tracked in git.
try {
  const tracked = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean);
  for (const f of tracked) {
    if (f.startsWith("native/bin/") || /^test\/fixtures\/.*\.wav$/i.test(f) || f === ".public-blocklist.txt" || /^\.env/.test(f)) {
      findings.push(`${f} [tracked-artifact] generated or local-only file must not be tracked in git`);
    }
  }
} catch {}

if (findings.length) {
  console.error(`Public hygiene check FAILED (${findings.length} issue(s)):`);
  for (const f of findings) console.error("  - " + f);
  process.exit(1);
}

console.log("Public hygiene check PASSED (0 personal, internal, or secret leaks found).");
