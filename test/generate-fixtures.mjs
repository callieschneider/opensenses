#!/usr/bin/env node
// Synthesizes clean, neutral 16 kHz mono Int16 WAV fixtures locally using macOS `say` + `afconvert`.
// Fixtures are gitignored so no binary audio is committed to the repository.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, "fixtures");
fs.mkdirSync(dir, { recursive: true });

const CLIPS = [
  ["dictation.wav", "Samantha", "Please send the quarterly budget report before Friday afternoon."],
  ["others.wav", "Daniel", "The revenue forecast for next quarter looks very strong."],
  ["wake.wav", "Samantha", "Hey computer, what is on my schedule tomorrow?"],
];

for (const [name, voice, text] of CLIPS) {
  const out = path.join(dir, name);
  if (fs.existsSync(out)) continue;
  const aiff = `${out}.aiff`;
  try {
    execFileSync("/usr/bin/say", ["-v", voice, "-o", aiff, text], { stdio: "ignore" });
  } catch {
    execFileSync("/usr/bin/say", ["-o", aiff, text], { stdio: "ignore" });
  }
  execFileSync("/usr/bin/afconvert", ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", aiff, out], { stdio: "ignore" });
  fs.rmSync(aiff, { force: true });
  console.log(`generated test/fixtures/${name}`);
}
