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

const unpackedDir = path.join(appPath, "Contents/Resources/app.asar.unpacked");
const unpackedBins = fs.existsSync(unpackedDir)
  ? run("find", [
      unpackedDir,
      "-type",
      "f",
      "(",
      "-name",
      "*.node",
      "-o",
      "-name",
      "*.dylib",
      "-o",
      "-name",
      "opensenses-helper",
      "-o",
      "-name",
      "opensenses-recorder",
      ")",
    ])
      .split("\n")
      .filter(Boolean)
  : [];

const nestedFrameworks = run("find", [
  path.join(appPath, "Contents/Frameworks"),
  "-depth",
  "(",
  "-name",
  "*.app",
  "-o",
  "-name",
  "*.framework",
  "-o",
  "-name",
  "*.dylib",
  "-o",
  "-name",
  "chrome_crashpad_handler",
  ")",
])
  .split("\n")
  .filter(Boolean);

for (const item of [...unpackedBins, ...nestedFrameworks]) {
  signItem(item);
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
