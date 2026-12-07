#!/usr/bin/env node
// Compiles the two native Swift helpers into native/bin/ (gitignored).
// Pass UNIVERSAL=1 to build arm64 + x86_64 fat binaries via lipo.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const binDir = path.join(root, "native/bin");
fs.mkdirSync(binDir, { recursive: true });

const universal = process.env.UNIVERSAL === "1" || process.argv.includes("--universal");

function swiftFiles(dir) {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".swift"))
    .sort()
    .map((f) => path.join(dir, f));
}

function compileBinary(name, sourceDir, frameworks) {
  const sources = swiftFiles(sourceDir);
  const out = path.join(binDir, name);
  const fwArgs = frameworks.flatMap((fw) => ["-framework", fw]);

  if (!universal) {
    execFileSync("swiftc", ["-O", "-o", out, ...sources, ...fwArgs], { stdio: "inherit" });
    console.log(`built ${path.relative(root, out)}`);
    return out;
  }

  const armOut = `${out}.arm64`;
  const x64Out = `${out}.x86_64`;
  execFileSync("swiftc", ["-O", "-target", "arm64-apple-macos14.2", "-o", armOut, ...sources, ...fwArgs], { stdio: "inherit" });
  execFileSync("swiftc", ["-O", "-target", "x86_64-apple-macos14.2", "-o", x64Out, ...sources, ...fwArgs], { stdio: "inherit" });
  execFileSync("lipo", ["-create", armOut, x64Out, "-output", out], { stdio: "inherit" });
  fs.rmSync(armOut, { force: true });
  fs.rmSync(x64Out, { force: true });
  console.log(`built universal ${path.relative(root, out)}`);
  return out;
}

compileBinary("opensenses-helper", path.join(root, "native/helper"), [
  "AVFoundation",
  "AppKit",
  "ApplicationServices",
  "Carbon",
  "CoreImage",
  "CoreMedia",
  "CoreVideo",
  "ImageIO",
  "UniformTypeIdentifiers",
]);

compileBinary("opensenses-recorder", path.join(root, "native/recorder"), [
  "AVFoundation",
  "CoreAudio",
  "AudioToolbox",
]);
