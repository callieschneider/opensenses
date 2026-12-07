#!/usr/bin/env node
// Packages OpenSenses.app using @electron/packager and signs inside-out.
// Signing modes:
//   - Set APPLE_SIGN_IDENTITY="Developer ID Application: Name (TEAMID)" for Hardened Runtime release builds
//   - Set APPLE_SIGN_IDENTITY="<local cert>" for persistent local TCC permissions
//   - Leave unset for ad-hoc ("-") local contributor builds
// Pass --install to copy to /Applications/OpenSenses.app.
import { packager } from "@electron/packager";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP_NAME = "OpenSenses";
const BUNDLE_ID = process.env.OPENSENSES_BUNDLE_ID || "dev.opensenses.app";
const SIGN_IDENTITY = process.env.APPLE_SIGN_IDENTITY || "-";
const HARDENED = SIGN_IDENTITY.startsWith("Developer ID Application:");
const ENTITLEMENTS = path.join(root, "packaging/entitlements.plist");
const ARCH = process.env.OPENSENSES_ARCH || process.arch;
const INSTALL = process.argv.includes("--install");

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });
}

// Optional: unlock a dedicated keychain that holds the Developer ID identity, so signing
// runs unattended. Set OPENSENSES_SIGNING_KEYCHAIN and OPENSENSES_SIGNING_KEYCHAIN_PASS_FILE.
function unlockSigningKeychain() {
  const keychain = process.env.OPENSENSES_SIGNING_KEYCHAIN;
  const passFile = process.env.OPENSENSES_SIGNING_KEYCHAIN_PASS_FILE;
  if (!keychain || !passFile || !fs.existsSync(keychain) || !fs.existsSync(passFile)) return;
  run("security", ["unlock-keychain", "-p", fs.readFileSync(passFile, "utf8").trim(), keychain]);
}

unlockSigningKeychain();
console.log(`Building ${APP_NAME} (${ARCH}, identity=${SIGN_IDENTITY}, hardened=${HARDENED})`);
execFileSync(process.execPath, [path.join(root, "scripts/build-native.mjs")], { stdio: "inherit" });
execFileSync(process.execPath, [path.join(root, "scripts/make-icon.mjs")], { stdio: "inherit" });

const icon = path.join(root, "dist/icon.icns");

const [outDir] = await packager({
  dir: root,
  name: APP_NAME,
  appBundleId: BUNDLE_ID,
  helperBundleId: `${BUNDLE_ID}.helper`,
  platform: "darwin",
  arch: ARCH,
  out: path.join(root, "dist"),
  overwrite: true,
  prune: true,
  icon,
  appCategoryType: "public.app-category.productivity",
  // Native binaries, ONNX libraries, bundled VAD, and the stdio MCP shim must stay unpacked on disk.
  asar: {
    unpack: "**/{*.node,*.dylib,opensenses-helper,opensenses-recorder,*.onnx}",
    unpackDir: "{bin,src/mcp}",
  },
  ignore: [
    /^\/dist($|\/)/,
    /^\/scripts($|\/)/,
    /^\/test($|\/)/,
    /^\/packaging($|\/)/,
    /^\/\.github($|\/)/,
    /^\/\.env/,
    /^\/native\/helper($|\/)/,
    /^\/native\/recorder($|\/)/,
  ],
  extendInfo: {
    LSUIElement: true,
    LSMinimumSystemVersion: "14.2",
    NSMicrophoneUsageDescription: "OpenSenses uses your microphone for offline dictation, optional Shared Ear, and meeting recording.",
    NSCameraUsageDescription: "OpenSenses uses cameras you explicitly enable when you or a local agent requests a snapshot.",
    NSAudioCaptureUsageDescription: "OpenSenses captures macOS system audio when you start a 2-channel meeting recording.",
    NSAppleEventsUsageDescription: "OpenSenses runs optional macOS actions from the Command Palette such as toggling Dark Mode or opening Terminal.",
  },
});

const appPath = path.join(outDir, `${APP_NAME}.app`);

function signItem(target, extraArgs = []) {
  const args = ["--force", "--sign", SIGN_IDENTITY];
  if (HARDENED) args.push("--options", "runtime", "--timestamp", "--entitlements", ENTITLEMENTS);
  args.push(...extraArgs, target);
  run("codesign", args);
}

// Apple rejects a notarization for any Mach-O file in the bundle that lacks a Developer ID
// signature, the hardened runtime, and a secure timestamp. That includes loose executables
// nested inside frameworks (Electron's app_shim_loader, Squirrel's ShipIt), so every binary
// in Contents is found by its file signature rather than by name.
const MACHO_MAGIC = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca]);

function isMachO(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const head = Buffer.alloc(4);
    if (fs.readSync(fd, head, 0, 4, 0) < 4) return false;
    return MACHO_MAGIC.has(head.readUInt32LE(0)) || MACHO_MAGIC.has(head.readUInt32BE(0));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const depth = (p) => p.split(path.sep).length;
const allFiles = run("find", [path.join(appPath, "Contents"), "-type", "f"]).split("\n").filter(Boolean);

// 1. Loose binaries, deepest first, so each one is signed before the bundle that seals it.
const machoFiles = allFiles.filter((f) => !f.endsWith(".app") && isMachO(f)).sort((a, b) => depth(b) - depth(a));
for (const file of machoFiles) signItem(file);

// 2. Nested bundles (helper apps and frameworks), deepest first.
const nestedBundles = run("find", [
  path.join(appPath, "Contents/Frameworks"),
  "-depth",
  "-type",
  "d",
  "(",
  "-name",
  "*.app",
  "-o",
  "-name",
  "*.framework",
  ")",
])
  .split("\n")
  .filter(Boolean);

for (const bundle of nestedBundles) {
  signItem(bundle);
}
signItem(appPath, ["--identifier", BUNDLE_ID]);
run("codesign", ["--verify", "--deep", "--strict", appPath]);
console.log(`built & signed ${appPath}`);

if (INSTALL) {
  const target = `/Applications/${APP_NAME}.app`;
  fs.mkdirSync(target, { recursive: true });
  execFileSync("rsync", ["-a", "--delete", `${appPath}/`, `${target}/`], { stdio: "inherit" });
  run("codesign", ["--verify", "--deep", "--strict", target]);
  console.log(`installed ${target}`);
}
