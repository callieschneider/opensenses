// Two-channel stereo meeting transcription, echo suppression, crash header repair, and search tests.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const speech = require("../src/daemon/speech");
const meeting = require("../src/daemon/meeting");

const fxPath = (n) => path.join(__dirname, "fixtures", n);
const hasModel = Boolean(speech.parakeetDir());
const hasFixtures = fs.existsSync(fxPath("dictation.wav")) && fs.existsSync(fxPath("others.wav"));
const skipStt = !hasModel ? "Parakeet model not downloaded locally" : !hasFixtures ? "Run npm run test:fixtures first" : false;

function stereoWav(file, left, right) {
  const n = Math.max(left.length, right.length);
  const data = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    data.writeInt16LE(left[i] || 0, i * 4);
    data.writeInt16LE(right[i] || 0, i * 4 + 2);
  }
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(2, 22);
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(64000, 28);
  h.writeUInt16LE(4, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
  return data.length;
}

function place(total, at, pcm, gain = 1) {
  const out = new Int16Array(total);
  out.set(pcm.map((v) => Math.round(v * gain)), at);
  return out;
}

test("meeting: repairs truncated WAV headers after an unexpected crash", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensenses-crash-"));
  const file = path.join(dir, "audio.wav");
  const bytes = stereoWav(file, new Int16Array(16000 * 6), new Int16Array(16000 * 6));
  const fd = fs.openSync(file, "r+");
  const b = Buffer.alloc(4);
  b.writeUInt32LE(16000 * 2 * 4);
  fs.writeSync(fd, b, 0, 4, 40);
  fs.closeSync(fd);
  const fix = meeting.repairWav(file);
  assert.equal(fix.repaired, true);
  assert.equal(fix.secondsBefore, 2);
  assert.equal(fix.seconds, bytes / 4 / 16000);
  assert.equal(meeting.readStereo(file).seconds, 6);
  assert.throws(() => meeting.readMeeting(dir, ".."), /Invalid meeting id/);
  assert.throws(() => meeting.readMeeting(dir, "."), /Invalid meeting id/);
});

test("meeting: transcribes 2-channel recording, drops mic echo, and supports list/read/search", { skip: skipStt }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opensenses-meetings-"));
  const dir = path.join(root, "2026-12-05T10-30-00");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "recording.json"), JSON.stringify({ state: "stopped", seconds: 16 }));

  const me = speech.readWav(fxPath("dictation.wav")).pcm;
  const them = speech.readWav(fxPath("others.wav")).pcm;
  const total = 16000 * 16;
  const leftMe = place(total, 16000, me);
  const leak = place(total, 16000 * 7, them, 0.25);
  const left = leftMe.map((v, i) => Math.max(-32768, Math.min(32767, v + leak[i])));
  const right = place(total, 16000 * 7, them);
  stereoWav(path.join(dir, "audio.wav"), left, right);

  const r = meeting.transcribe(dir);
  assert.ok(r.lines >= 2);
  const rows = fs
    .readFileSync(path.join(dir, "transcript.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.equal(rows[0].who, "Me");
  assert.match(rows[0].text.toLowerCase(), /budget|report|friday/);
  assert.ok(rows.some((l) => l.who === "Others" && /revenue|forecast/i.test(l.text)));
  assert.ok(!rows.some((l) => l.who === "Me" && /revenue/i.test(l.text)), "speaker bleed into mic is dropped");

  const listed = meeting.listMeetings(root);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].hasTranscript, true);

  const read = meeting.readMeeting(root, "2026-12-05T10-30-00");
  assert.match(read.markdown, /\*\*Me\*\*/);
  assert.match(read.markdown, /\*\*Others\*\*/);

  const hits = meeting.searchMeetings(root, "revenue");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].who, "Others");
});
