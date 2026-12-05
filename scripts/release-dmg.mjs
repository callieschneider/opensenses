#!/usr/bin/env node
// Builds, signs, notarizes, and staples OpenSenses, then packages the release DMG for
// GitHub Releases and Homebrew Cask distribution.
//
// Required environment variables for a notarized release:
//   APPLE_SIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)"
//   Notarization credentials, either an App Store Connect API key (works unattended):
//     APPLE_NOTARY_KEY="/secure/path/AuthKey_KEYID.p8"
//     APPLE_NOTARY_KEY_ID="KEYID"
//     APPLE_NOTARY_ISSUER="issuer-uuid"
//   Or a notarytool keychain profile (created with: xcrun notarytool store-credentials):
//     APPLE_NOTARY_PROFILE="opensenses-notary"
//
// Optional:
//   SKIP_NOTARIZE=1  (build, sign, and package the DMG without submitting to Apple)
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const arch = process.env.OPENSENSES_ARCH || process.arch;
const identity = process.env.APPLE_SIGN_IDENTITY || "";
const skipNotarize = process.env.SKIP_NOTARIZE === "1";

function sleep(seconds) {
  execFileSync("sleep", [String(seconds)]);
}

function notaryAuthArgs() {
  if (process.env.APPLE_NOTARY_KEY && process.env.APPLE_NOTARY_KEY_ID && process.env.APPLE_NOTARY_ISSUER) {
    fs.accessSync(process.env.APPLE_NOTARY_KEY, fs.constants.R_OK);
    return ["--key", process.env.APPLE_NOTARY_KEY, "--key-id", process.env.APPLE_NOTARY_KEY_ID, "--issuer", process.env.APPLE_NOTARY_ISSUER];
  }
  if (process.env.APPLE_NOTARY_PROFILE) return ["--keychain-profile", process.env.APPLE_NOTARY_PROFILE];
  console.error("Set APPLE_NOTARY_KEY + APPLE_NOTARY_KEY_ID + APPLE_NOTARY_ISSUER (or APPLE_NOTARY_PROFILE) to notarize.");
  process.exit(1);
}

function unlockSigningKeychain() {
  const keychain = process.env.OPENSENSES_SIGNING_KEYCHAIN;
  const passFile = process.env.OPENSENSES_SIGNING_KEYCHAIN_PASS_FILE;
  if (!keychain || !passFile || !fs.existsSync(keychain) || !fs.existsSync(passFile)) return;
  execFileSync("security", ["unlock-keychain", "-p", fs.readFileSync(passFile, "utf8").trim(), keychain], { stdio: "ignore" });
}

function notarize(file) {
  const res = spawnSync("xcrun", ["notarytool", "submit", file, "--wait", "--output-format", "json", ...notaryAuthArgs()], {
    encoding: "utf8",
  });
  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout || "{}");
  } catch {}
  console.log(res.stdout || res.stderr || "");
  if (res.status !== 0 || parsed?.status !== "Accepted") {
    if (parsed?.id) {
      spawnSync("xcrun", ["notarytool", "log", parsed.id, ...notaryAuthArgs()], { stdio: "inherit" });
    }
    console.error(`Notarization failed for ${file} (status=${parsed?.status || "unknown"}).`);
    process.exit(1);
  }
}

function waitForSubmission(submissionId) {
  const res = spawnSync("xcrun", ["notarytool", "wait", submissionId, "--output-format", "json", ...notaryAuthArgs()], {
    encoding: "utf8",
  });
  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout || "{}");
  } catch {}
  console.log(res.stdout || res.stderr || "");
  if (res.status !== 0 || parsed?.status !== "Accepted") {
    spawnSync("xcrun", ["notarytool", "log", submissionId, ...notaryAuthArgs()], { stdio: "inherit" });
    console.error(`Notarization failed for submission ${submissionId} (status=${parsed?.status || "unknown"}).`);
    process.exit(1);
  }
}

// Apple's ticket can take a moment to become stapleable after acceptance.
function stapleWithRetry(target, attempts = 6) {
  for (let i = 1; i <= attempts; i++) {
    const res = spawnSync("xcrun", ["stapler", "staple", target], { encoding: "utf8" });
    if (res.status === 0) return;
    if (i < attempts) sleep(10);
  }
  console.error(`Could not staple a notarization ticket to ${target}`);
  process.exit(1);
}

if (!skipNotarize && !identity.startsWith("Developer ID Application:")) {
  console.error('Set APPLE_SIGN_IDENTITY="Developer ID Application: ..." (or pass SKIP_NOTARIZE=1 for an unsigned local DMG).');
  process.exit(1);
}

const resumeId = process.env.APPLE_RESUME_SUBMISSION_ID || "";

if (!resumeId) {
  execFileSync(process.execPath, [path.join(root, "scripts/build-app.mjs")], { stdio: "inherit" });
} else {
  console.log(`Resuming notarization submission ${resumeId} using existing built app...`);
}

const appPath = path.join(root, `dist/OpenSenses-darwin-${arch}/OpenSenses.app`);
if (!fs.existsSync(appPath)) {
  console.error(`Expected built app at ${appPath}`);
  process.exit(1);
}

// 1. Notarize the app itself and staple the ticket into the bundle, so the app passes
//    Gatekeeper even when it is copied off the disk image or opened without a network.
if (!skipNotarize) {
  if (resumeId) {
    waitForSubmission(resumeId);
  } else {
    const zipPath = path.join(root, "dist", "OpenSenses-notarize.zip");
    fs.rmSync(zipPath, { force: true });
    execFileSync("ditto", ["-c", "-k", "--keepParent", appPath, zipPath], { stdio: "inherit" });
    try {
      notarize(zipPath);
    } finally {
      fs.rmSync(zipPath, { force: true });
    }
  }
  stapleWithRetry(appPath);
  execFileSync("xcrun", ["stapler", "validate", appPath], { stdio: "inherit" });
}

// 2. Package the disk image (app + symlink to /Applications) and sign it.
const stageDir = path.join(root, "dist/dmg-stage");
const dmgName = `OpenSenses-${pkg.version}-${arch}.dmg`;
const dmgPath = path.join(root, "dist", dmgName);
fs.rmSync(stageDir, { recursive: true, force: true });
fs.rmSync(dmgPath, { force: true });
fs.mkdirSync(stageDir, { recursive: true });
execFileSync("cp", ["-R", appPath, path.join(stageDir, "OpenSenses.app")], { stdio: "inherit" });
fs.symlinkSync("/Applications", path.join(stageDir, "Applications"));
execFileSync("hdiutil", ["create", "-volname", "OpenSenses", "-srcfolder", stageDir, "-ov", "-format", "UDZO", dmgPath], {
  stdio: "inherit",
});
fs.rmSync(stageDir, { recursive: true, force: true });

if (identity) {
  unlockSigningKeychain();
  execFileSync("codesign", ["--force", "--sign", identity, "--timestamp", dmgPath], { stdio: "inherit" });
}

// 3. Notarize and staple the disk image as well.
if (!skipNotarize) {
  notarize(dmgPath);
  stapleWithRetry(dmgPath);
  execFileSync("xcrun", ["stapler", "validate", dmgPath], { stdio: "inherit" });
}

const verdict = spawnSync("spctl", ["-a", "-vvv", "-t", "exec", appPath], { encoding: "utf8" });
console.log(`Gatekeeper: ${(verdict.stderr || verdict.stdout || "").trim().split("\n").join(" | ")}`);

const sha256 = crypto.createHash("sha256").update(fs.readFileSync(dmgPath)).digest("hex");
const sizeMb = (fs.statSync(dmgPath).size / (1024 * 1024)).toFixed(0);
console.log(`\nRelease DMG ready: ${path.relative(root, dmgPath)} (${sizeMb} MB)`);
console.log(`SHA256: ${sha256}`);
console.log("Put this version and SHA256 into packaging/homebrew/opensenses.rb.");
