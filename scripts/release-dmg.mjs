#!/usr/bin/env node
// Builds a signed & Apple-notarized OpenSenses-<version>-<arch>.dmg ready for GitHub Releases
// and Homebrew Cask distribution.
//
// Required environment variables for notarized release:
//   APPLE_SIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)"
//   Either:
//     APPLE_NOTARY_PROFILE="opensenses-notary"   (created via: xcrun notarytool store-credentials)
//   Or:
//     APPLE_ID="you@example.com"
//     APPLE_TEAM_ID="YOURTEAMID"
//     APPLE_APP_PASSWORD="xxxx-xxxx-xxxx-xxxx"
//
// Optional:
//   SKIP_NOTARIZE=1  (build & sign DMG only, skip Apple notarytool submission)
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const arch = process.env.OPENSENSES_ARCH || process.arch;
const identity = process.env.APPLE_SIGN_IDENTITY || "";
const skipNotarize = process.env.SKIP_NOTARIZE === "1";

if (!skipNotarize && !identity.startsWith("Developer ID Application:")) {
  console.error('Set APPLE_SIGN_IDENTITY="Developer ID Application: ..." (or pass SKIP_NOTARIZE=1 for unsigned local DMG).');
  process.exit(1);
}

execFileSync(process.execPath, [path.join(root, "scripts/build-app.mjs")], { stdio: "inherit" });

const appPath = path.join(root, `dist/OpenSenses-darwin-${arch}/OpenSenses.app`);
if (!fs.existsSync(appPath)) {
  console.error(`Expected built app at ${appPath}`);
  process.exit(1);
}

const stageDir = path.join(root, "dist/dmg-stage");
const dmgName = `OpenSenses-${pkg.version}-${arch}.dmg`;
const dmgPath = path.join(root, "dist", dmgName);

fs.rmSync(stageDir, { recursive: true, force: true });
fs.rmSync(dmgPath, { force: true });
fs.mkdirSync(stageDir, { recursive: true });

execFileSync("cp", ["-R", appPath, path.join(stageDir, "OpenSenses.app")], { stdio: "inherit" });
fs.symlinkSync("/Applications", path.join(stageDir, "Applications"));

execFileSync(
  "hdiutil",
  ["create", "-volname", "OpenSenses", "-srcfolder", stageDir, "-ov", "-format", "UDZO", dmgPath],
  { stdio: "inherit" },
);
fs.rmSync(stageDir, { recursive: true, force: true });

if (identity) {
  execFileSync("codesign", ["--force", "--sign", identity, "--timestamp", dmgPath], { stdio: "inherit" });
}

if (!skipNotarize) {
  const notaryArgs = ["notarytool", "submit", dmgPath, "--wait"];
  if (process.env.APPLE_NOTARY_PROFILE) {
    notaryArgs.push("--keychain-profile", process.env.APPLE_NOTARY_PROFILE);
  } else if (process.env.APPLE_ID && process.env.APPLE_TEAM_ID && process.env.APPLE_APP_PASSWORD) {
    notaryArgs.push(
      "--apple-id",
      process.env.APPLE_ID,
      "--team-id",
      process.env.APPLE_TEAM_ID,
      "--password",
      process.env.APPLE_APP_PASSWORD,
    );
  } else {
    console.error("Set APPLE_NOTARY_PROFILE or APPLE_ID + APPLE_TEAM_ID + APPLE_APP_PASSWORD to notarize.");
    process.exit(1);
  }
  execFileSync("xcrun", notaryArgs, { stdio: "inherit" });
  execFileSync("xcrun", ["stapler", "staple", dmgPath], { stdio: "inherit" });
  execFileSync("xcrun", ["stapler", "validate", dmgPath], { stdio: "inherit" });
}

const sha256 = crypto.createHash("sha256").update(fs.readFileSync(dmgPath)).digest("hex");
console.log(`\nRelease DMG ready: ${dmgPath}`);
console.log(`SHA256: ${sha256}`);
console.log("Update packaging/homebrew/opensenses.rb with the version and sha256 above.");
