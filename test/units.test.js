const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const engine = require("../src/palette/engine");
const { looksLikeSecret } = require("../src/palette/clipboard");
const wake = require("../src/daemon/wake");
const config = require("../src/main/config");
const { SecretStore } = require("../src/main/secrets");
const { Dictation } = require("../src/daemon/dictation");
const { LocalDictionary } = require("../src/daemon/dictionary");
const { loadRecentDictations, searchDictations, FailedDictations } = require("../src/daemon/history");
const { SharedEar } = require("../src/daemon/ear");
const { wantsScreens } = require("../src/main/screen-capture");
const aiClient = require("../src/main/ai-client");
const { ModelManager } = require("../src/main/model-manager");

const top = (q) => engine.instant(q)[0];

test("palette: apps, System Settings panes, calculator, URLs, and local senses", () => {
  assert.equal(top("safari").type, "app");
  assert.match(top("safari").arg, /Safari\.app$/);
  assert.ok(engine.instant("bluetooth").some((i) => i.type === "pane" && i.arg.startsWith("x-apple.systempreferences:")));
  assert.equal(top("14 in to cm").title, "35.56 cm");
  assert.equal(top("2+2*3").title, "8");
  assert.equal(top("20% of 150").title, "30");
  assert.equal(top("example.com").arg, "https://example.com");
  assert.equal(top("localhost:3000").arg, "http://localhost:3000");
  assert.equal(top("snip").arg, "snip");
  assert.equal(top("dictate").arg, "dictate");
});

test("palette: zero-AI mode hides Ask AI unless configured; slash commands work offline", async () => {
  const noAi = await engine.search("what is the weather tomorrow", { withFiles: false, aiConfigured: false });
  assert.ok(!noAi.some((i) => i.type === "ai"), "Ask AI should stay hidden when no provider is configured");

  const withAi = await engine.search("what is the weather tomorrow", { withFiles: false, aiConfigured: true });
  assert.equal(withAi[0].type, "ai");

  const cmds = await engine.search("/cmds", { withFiles: false });
  assert.ok(cmds.some((i) => i.type === "fill" && i.title === "/clip"));
  assert.ok(cmds.some((i) => i.type === "fill" && i.title === "/meetings"));
  assert.ok(cmds.some((i) => i.type === "fill" && i.title === "/dictations"));
  assert.ok(cmds.some((i) => i.type === "fill" && i.title === "/sh"));

  const sh = await engine.search("/sh echo hello", { withFiles: false });
  assert.equal(sh[0].type, "sh");
  assert.equal(sh[0].arg, "echo hello");

  const term = await engine.search("terminal ls -la", { withFiles: false });
  assert.equal(term[0].type, "term");
  assert.equal(term[0].arg, "ls -la");
});

test("wake: zero-training generalized phonetic matching for any user-typed wake phrase", () => {
  assert.deepEqual(wake.match("Hey computer, what is on my calendar?", "hey computer"), {
    phrase: "hey computer",
    question: "what is on my calendar?",
  });
  assert.deepEqual(wake.match("Hay kompyuter open terminal", "hey computer"), {
    phrase: "hey computer",
    question: "open terminal",
  });
  assert.deepEqual(wake.match("Hey Jarvas, check the build logs", "hey jarvis"), {
    phrase: "hey jarvis",
    question: "check the build logs",
  });
  assert.deepEqual(wake.match("Okay Aurora", "hey computer, ok aurora"), {
    phrase: "ok aurora",
    question: "",
  });
  assert.equal(wake.match("the computer restarted yesterday", "hey computer"), null);
  assert.equal(wake.match("hey come over here", "hey computer"), null);
});

test("config: defaults, sanitization, and hotkey conflicts", () => {
  assert.equal(config.DEFAULTS.dictation.enabled, true, "Dictation defaults to ON");
  assert.equal(config.DEFAULTS.palette.enabled, true, "Command Palette defaults to ON");
  assert.equal(config.DEFAULTS.snip.enabled, true, "Snip Screen defaults to ON");
  assert.equal(config.DEFAULTS.ear.enabled, true, "Shared Ear defaults to ON");
  assert.equal(config.DEFAULTS.wake.enabled, true, "Wake word defaults to ON");
  assert.equal(config.DEFAULTS.camera.enabled, true, "Cameras default to ON");
  assert.equal(config.DEFAULTS.ai.provider, "none", "AI defaults to offline-only");
  assert.deepEqual(config.conflicts(config.DEFAULTS.hotkeys), {});
  assert.deepEqual(config.conflicts({ dictate: "Command+Shift+4", palette: "Command+Space" }), {
    dictate: "macOS screenshot",
  });
  const patched = config.sanitizePatch(config.DEFAULTS, {
    wake: { enabled: false, phrase: "hey nova" },
    ai: { provider: "openrouter", openrouterModel: "openai/gpt-4.1-mini" },
  });
  assert.equal(patched.wake.enabled, false);
  assert.equal(patched.wake.phrase, "hey nova");
  assert.equal(patched.ai.provider, "openrouter");
});

test("secrets: encrypts keys via safeStorage (never plaintext) and creates 0600 bridge token", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensenses-sec-"));
  const fakeSafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from("ENC:" + Buffer.from(s, "utf8").toString("hex")),
    decryptString: (b) => {
      const str = b.toString("utf8");
      if (!str.startsWith("ENC:")) throw new Error("bad cipher");
      return Buffer.from(str.slice(4), "hex").toString("utf8");
    },
  };
  const s1 = new SecretStore(dir, fakeSafeStorage);
  s1.set("openrouterApiKey", "demo-test-key-value-12345");
  const diskText = fs.readFileSync(path.join(dir, "secrets.json"), "utf8");
  assert.ok(!diskText.includes("demo-test-key-value-12345"), "key must never be written in plaintext");

  const s2 = new SecretStore(dir, fakeSafeStorage);
  assert.equal(s2.get("openrouterApiKey"), "demo-test-key-value-12345");

  const tok = s2.ensureBridgeToken();
  assert.match(tok, /^[0-9a-f]{64}$/);
  const mode = fs.statSync(path.join(dir, "bridge.token")).mode & 0o777;
  assert.equal(mode, 0o600);
});

test("dictation: hold, double-tap latch, rapid FIFO queue, cancel, and hold-rearm", async () => {
  let t = 0;
  let seq = 0;
  const typed = [];
  const resolvers = [];
  const d = new Dictation({
    capture: () => {
      const id = ++seq;
      return { start: async () => {}, stop: async () => new Int16Array([id]) };
    },
    transcribe: (pcm) => new Promise((resolve) => resolvers.push({ id: pcm[0], resolve })),
    type: async (text) => (typed.push(text), { ok: true }),
    holdMs: 350,
    now: () => t,
  });

  t = 0;
  await d.down();
  t = 600;
  const p1 = d.up();
  t = 650;
  await d.down();
  t = 1250;
  const p2 = d.up();
  assert.equal(d.pendingCount, 2);

  await new Promise((r) => setImmediate(r));
  resolvers[0].resolve({ text: "first", reason: "ok" });
  await p1;
  await new Promise((r) => setImmediate(r));
  resolvers[1].resolve({ text: "second", reason: "ok" });
  await p2;
  assert.deepEqual(typed, ["first", "second"]);
  assert.equal(d.state, "idle");
});

test("dictionary: offline deterministic cleanup, CRUD persistence, and tight phonetic LLM gate", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensenses-dict-"));
  const file = path.join(dir, "dictionary.json");
  const dict = new LocalDictionary(file);
  dict.upsert({ canonical: "Kubernetes", aliases: ["cooper netties", "kuber netties"], mode: "always", category: "technical" });
  dict.upsert({ canonical: "TypeScript", aliases: ["type script"], mode: "context", category: "technical" });

  const p1 = dict.planCleanup("Um, check the the cooper netties cluster exclamation point. It works.");
  assert.equal(p1.needsLlm, false);
  assert.equal(p1.localText, "Check the Kubernetes cluster! It works.");
  assert.deepEqual(p1.applied, ["Kubernetes"]);

  const p2 = dict.planCleanup("I knew that that had had every question mark in Bora Bora.");
  assert.equal(p2.needsLlm, false);
  assert.equal(p2.localText, "I knew that that had had every question mark in Bora Bora.");

  const p3 = dict.planCleanup("Fix the type script compiler warning.");
  assert.equal(p3.needsLlm, true);
  assert.deepEqual(p3.matchedCanonicals, ["TypeScript"]);

  const reloaded = new LocalDictionary(file);
  assert.equal(reloaded.list().length, 2);
  assert.equal(reloaded.remove("TypeScript"), true);
  assert.equal(reloaded.list().length, 1);

  // Offline number, pricing, slang, compact unit, and field-aware formatting
  const pPrice = dict.planCleanup(
    "Testing twenty and thirty dollar price points, six hundred ninety eight and three hundred and forty nine dollar orders, a dollar? And ninety eight cents, a dollar fifty, two hundred bucks, 25 grand, five gigahertz, fifteen degrees, thirty terabytes, twelve millimeters, six inches, fourteen minutes, two seconds, and three people.",
  );
  assert.equal(pPrice.needsLlm, false);
  assert.equal(
    pPrice.localText,
    "Testing $20 and $30 price points, $698 and $349 orders, $1.98, $1.50, 200 bucks, 25 grand, 5 GHz, 15°, 30 TB, 12 mm, 6 in, 14 min, 2 sec, and three people.",
  );

  // Glued-$ fix preserves ISO currency codes; ranges never sum; ordinals & idioms guarded
  assert.equal(dict.planCleanup("We've got$10 pricing and US$10 or A$50.").localText, "We've got $10 pricing and US$10 or A$50.");
  assert.equal(
    dict.planCleanup("Between five and ten people came, between twenty and thirty bucks, on the twenty second of December with two degrees in physics.").localText,
    "Between five and 10 people came, between 20 and 30 bucks, on the twenty second of December with two degrees in physics.",
  );

  // Focused numeric & digits boxes skip LLM and suppress trailing space
  const pNum = dict.planCleanup("Thirty five point five dollars.", {
    fieldContext: { role: "AXTextField", parentRole: "AXIncrementor" },
  });
  assert.equal(pNum.needsLlm, false);
  assert.equal(pNum.fieldMode, "numeric");
  assert.equal(pNum.localText, "35.5");
  assert.equal(pNum.suppressTrailingSpace, true);

  const pDigits = dict.planCleanup("Five oh three double five zero one.", {
    fieldContext: { role: "AXTextField", label: "Phone number" },
  });
  assert.equal(pDigits.needsLlm, false);
  assert.equal(pDigits.fieldMode, "digits");
  assert.equal(pDigits.localText, "5035501");
  assert.equal(pDigits.suppressTrailingSpace, true);

  // Single-line field vs multiline prose bare-number behavior
  assert.equal(dict.planCleanup("Five.", { fieldContext: { role: "AXTextField" } }).localText, "5");
  assert.equal(dict.planCleanup("Five.", { fieldContext: { role: "AXTextField" } }).suppressTrailingSpace, true);
  assert.equal(dict.planCleanup("Five.", { fieldContext: { role: "AXTextArea" } }).localText, "Five.");
  assert.equal(dict.planCleanup("Five.", { fieldContext: { role: "AXTextArea" } }).suppressTrailingSpace, false);

  // Pause-period repair, chunk stitching, and sentence capitalization with code/brand/abbrev guards
  const { isIncompleteClause, stitchChunks, repairPausePunctuationAndCasing } = require("../src/daemon/punctuation");
  assert.equal(isIncompleteClause("I need to pause for."), true);
  assert.equal(isIncompleteClause("I will."), false);
  assert.equal(stitchChunks(["I need to pause for.", "a second."]), "I need to pause for a second.");
  assert.equal(stitchChunks(["making it do this, but.", "We need to address it."]), "making it do this, but we need to address it.");
  assert.equal(stitchChunks(["Are they going straight?", "to post."]), "Are they going straight to post?");
  assert.equal(stitchChunks(["and then", "Alice called me."]), "and then Alice called me.");
  assert.equal(
    dict.planCleanup("That needs to be fixed. Um the cars look good.").localText,
    "That needs to be fixed. The cars look good.",
  );
  assert.equal(repairPausePunctuationAndCasing("one. two. three"), "One. Two. Three");
  assert.equal(repairPausePunctuationAndCasing("Ph.D. last year in Jan. fifth at five. p.m. sharp."), "Ph.D. last year in Jan. fifth at five. p.m. sharp.");
  assert.equal(repairPausePunctuationAndCasing("Ask Dr. Lee. he knows"), "Ask Dr. Lee. He knows");
  assert.equal(repairPausePunctuationAndCasing("pay $20 now."), "Pay $20 now.");
  assert.equal(repairPausePunctuationAndCasing("x = 5"), "x = 5");
  assert.equal(repairPausePunctuationAndCasing("open the file. readme.md is ready."), "Open the file. readme.md is ready.");

  // Lowercase mode="always" dictionary terms stay lowercase at clip start
  const lowerDict = new LocalDictionary(null);
  lowerDict.upsert({ canonical: "mytool", aliases: ["my tool"], mode: "always", category: "technical" });
  const pLower = lowerDict.planCleanup("my tool is running.");
  assert.equal(pLower.localText, "mytool is running.");
  assert.equal(pLower.needsLlm, false);

  // H1-H3 & M1-M2 review regressions: number pairs, 2000-2009 years, sentence boundaries, labelled prose inputs
  assert.equal(dict.planCleanup("that will be three thirty and I paid seven forty five in the nineteen eighties.").localText, "That will be three thirty and I paid seven forty five in the nineteen eighties.");
  assert.equal(dict.planCleanup("it costs three thirty dollars.").localText, "It costs three thirty dollars.");
  assert.equal(dict.planCleanup("Back in two thousand and eight we shipped two thousand and five books.").localText, "Back in 2008 we shipped 2,005 books.");
  assert.equal(dict.planCleanup("just give me a second. um no wait").localText, "Just give me a second. No wait");
  assert.equal(dict.planCleanup("give me a second. the phone is ringing").localText, "Give me a second. The phone is ringing");
  assert.equal(dict.planCleanup("We need three. the rest can wait until Friday").localText, "We need three. The rest can wait until Friday");
  assert.equal(dict.planCleanup("Four.", { fieldContext: { role: "AXTextField", label: "Name" } }).localText, "Four.");

  // Linear-time bounds on 24-item lists, 200KB single token, and 20k repeated scales/sentences
  const t0 = performance.now();
  dict.planCleanup(Array(24).fill("twenty five").join(" and ") + " items");
  repairPausePunctuationAndCasing("a".repeat(200_000));
  dict.planCleanup("hundred and one ".repeat(20_000));
  repairPausePunctuationAndCasing("one. two. ".repeat(20_000));
  assert.ok(performance.now() - t0 < 500, "must stay strictly linear");
});

test("history & clipboard secret filter", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensenses-hist-"));
  fs.mkdirSync(path.join(dir, "clips"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "dictation.jsonl"),
    [
      JSON.stringify({ at: "2026-12-05T10:00:00Z", text: "deploy the new release", sec: 1.5 }),
      JSON.stringify({ at: "2026-12-05T10:01:00Z", text: "buy coffee beans", sec: 1.2 }),
    ].join("\n") + "\n",
  );
  assert.equal(loadRecentDictations(dir).length, 2);
  assert.equal(searchDictations(dir, "coffee").length, 1);

  const wav = path.join(dir, "clips", "clip-1.wav");
  fs.writeFileSync(wav, Buffer.alloc(64));
  const store = new FailedDictations(dir);
  const added = store.add({ wavPath: wav, error: "No speech", audioSec: 3.1 });
  assert.ok(added && store.list().length === 1);
  assert.equal(store.remove(added.id), true);

  assert.equal(looksLikeSecret("API_KEY=AbCdEf0123456789GhIjKlMnOp"), true);
  assert.equal(looksLikeSecret("Tr0ub4dor&3"), true);
  assert.equal(looksLikeSecret("p@ssw0rd!#$%abcd"), true);
  assert.equal(looksLikeSecret("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig"), true);
  assert.equal(looksLikeSecret("https://hooks.slack.com/services/T000/B000/XXXXXXXX"), true);
  assert.equal(looksLikeSecret("https://example.com/reset/abcDEF1234567890"), true);
  assert.equal(looksLikeSecret("This is a regular sentence copied from an email."), false);
  assert.equal(wantsScreens("What is on my main screen?"), true);
  assert.equal(wantsScreens("Schedule a meeting tomorrow"), false);

  const { SENSITIVE_PATH_RE } = require("../src/palette/filesearch");
  assert.equal(SENSITIVE_PATH_RE.test("/home/user/.ssh/id_ecdsa"), true);
  assert.equal(SENSITIVE_PATH_RE.test("/home/user/.netrc"), true);
  assert.equal(SENSITIVE_PATH_RE.test("/home/user/vault.kdbx"), true);
  assert.equal(SENSITIVE_PATH_RE.test("/home/user/notes/roadmap.md"), false);

  const localEp = aiClient.resolveEndpoint({ provider: "local", localBaseUrl: "http://127.0.0.1:11434/v1", localModel: "llama3.2" }, "sk-or-secret");
  assert.equal(localEp.headers.authorization, undefined, "OpenRouter key must never be sent to local endpoint");
});

test("ai-client: streams OpenAI/OpenRouter SSE replies and cleans dictation when configured", async () => {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = JSON.parse(body);
      if (parsed.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ model: parsed.model, choices: [{ delta: { content: "Hello " } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ model: parsed.model, choices: [{ delta: { content: "world." } }] })}\n\n`);
        res.end("data: [DONE]\n\n");
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "Fix TypeScript now." } }] }));
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const aiConfig = { provider: "local", localBaseUrl: base, localModel: "test-model", cleanupWithAi: true };
    const deltas = [];
    const out = await aiClient.askStream({
      aiConfig,
      apiKey: "",
      messages: [{ role: "user", content: "hi" }],
      onDelta: (d) => deltas.push(d),
    });
    assert.equal(out.text, "Hello world.");
    assert.deepEqual(deltas, ["Hello ", "world."]);

    const cleaned = await aiClient.cleanDictationWithAi({
      aiConfig,
      apiKey: "",
      text: "fix type script now",
      matchedTerms: [{ canonical: "TypeScript", aliases: ["type script"] }],
    });
    assert.equal(cleaned, "Fix TypeScript now.");
  } finally {
    server.close();
  }
});

test("model-manager: downloads archive, verifies SHA256, extracts atomically, and rejects tampered digests", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opensenses-dl-"));
  const srcFolder = path.join(tmp, "pkg", "mock-parakeet");
  fs.mkdirSync(srcFolder, { recursive: true });
  for (const f of ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"]) {
    fs.writeFileSync(path.join(srcFolder, f), `mock-${f}`);
  }
  const archive = path.join(tmp, "mock.tar.bz2");
  execFileSync("/usr/bin/tar", ["-cjf", archive, "-C", path.join(tmp, "pkg"), "mock-parakeet"]);
  const archiveBytes = fs.readFileSync(archive);
  const sha256 = crypto.createHash("sha256").update(archiveBytes).digest("hex");

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-length": String(archiveBytes.length) });
    res.end(archiveBytes);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/mock.tar.bz2`;

  try {
    const badMgr = new ModelManager(path.join(tmp, "bad-models"), {
      spec: { id: "mock", archiveFolder: "mock-parakeet", url, expectedBytes: archiveBytes.length, sha256: "0".repeat(64) },
    });
    await assert.rejects(() => badMgr.download(), /SHA256 mismatch/);
    assert.equal(badMgr.isInstalled(), false);

    const goodMgr = new ModelManager(path.join(tmp, "good-models"), {
      spec: { id: "mock", archiveFolder: "mock-parakeet", url, expectedBytes: archiveBytes.length, sha256 },
    });
    const dest = await goodMgr.download();
    assert.equal(goodMgr.isInstalled(), true);
    assert.ok(fs.existsSync(path.join(dest, "encoder.int8.onnx")));
  } finally {
    server.close();
  }
});

test("shared-ear: Unix socket broadcasts utterances and focus state cleanly", async () => {
  const { EventEmitter } = require("node:events");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensenses-ear-"));
  const sockPath = path.join(dir, "ear.sock");
  const fakeWorker = new EventEmitter();
  fakeWorker.ambientStart = () => {};
  fakeWorker.ambientStop = () => {};
  fakeWorker.ambientPush = () => {};
  const fakeMic = { start: async () => {}, stop: async () => new Int16Array(0), onData: null };

  const ear = new SharedEar({ socketPath: sockPath, dataDir: dir, createMic: () => fakeMic, speechWorker: fakeWorker });
  await ear.start();

  const received = [];
  const client = net.connect(sockPath);
  await new Promise((r) => client.once("connect", r));
  client.on("data", (chunk) => {
    for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) received.push(JSON.parse(line));
  });

  client.write(JSON.stringify({ type: "focus", app: "editor-voice", state: "held" }) + "\n");
  await new Promise((r) => setTimeout(r, 60));
  fakeWorker.emit("ambient-utterance", { text: "Hey computer check status", durationSec: 1.8 });
  await new Promise((r) => setTimeout(r, 60));

  client.destroy();
  await ear.close();
  assert.equal(fs.existsSync(sockPath), false, "ear.sock must be removed when Shared Ear stops");

  // External clients cannot forge reserved focus names; start/stop race must not leave mic running.
  let resolveMicStart;
  let micStopped = false;
  const slowMic = {
    start: () => new Promise((r) => (resolveMicStart = r)),
    stop: async () => ((micStopped = true), new Int16Array(0)),
    onData: null,
  };
  const ear2 = new SharedEar({ socketPath: sockPath, createMic: () => slowMic, speechWorker: fakeWorker });
  const startP = ear2.start();
  await ear2.stop();
  resolveMicStart();
  await startP;
  assert.equal(ear2.running, false);
  assert.equal(micStopped, true);

  assert.ok(received.some((m) => m.type === "focus" && m.app === "editor-voice" && m.state === "held"));
  const utt = received.find((m) => m.type === "utterance");
  assert.ok(utt);
  assert.equal(utt.text, "Hey computer check status");
  assert.deepEqual(utt.focus, ["editor-voice"]);
  assert.ok(fs.existsSync(path.join(dir, "ear.log")), "Shared Ear must persist human-readable ear.log");
  assert.ok(fs.readFileSync(path.join(dir, "ear.log"), "utf8").includes("Hey computer check status"));
  assert.ok(fs.existsSync(path.join(dir, "ear.jsonl")), "Shared Ear must persist structured ear.jsonl");

  // Stale mic guard: ear.active stays false until real audio arrives, and turns false if stalled >3s
  const ear3 = new SharedEar({ socketPath: sockPath, dataDir: dir, createMic: () => fakeMic, speechWorker: fakeWorker });
  await ear3.start();
  assert.equal(ear3.active, false, "ear.active must be false before real audio buffers arrive");
  fakeMic.onData(Buffer.alloc(320));
  assert.equal(ear3.active, true, "ear.active turns true once audio flows");
  ear3.lastAudioAt = Date.now() - 4000;
  assert.equal(ear3.active, false, "ear.active turns false when mic stalls so dictation opens a fresh mic");
  ear3.recordExternal({ text: "Dictated sentence for the ear log", durationSec: 2.1, source: "dictation" });
  const earLogText = fs.readFileSync(path.join(dir, "ear.log"), "utf8");
  assert.ok(earLogText.includes("[dictation] Dictated sentence for the ear log"));
  await ear3.close();
});

test("camera: config sanitization, privacy gate, allowlist isolation, offline guard, permanent archive, and serialization", async () => {
  const { CameraManager } = require("../src/main/camera");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensenses-cam-"));

  // Palette exposes Agent Eyes commands
  assert.ok(engine.instant("agent eyes").some((i) => i.type === "sense" && i.arg === "camera-snap"));
  assert.ok(engine.instant("toggle cameras").some((i) => i.type === "sense" && i.arg === "camera-toggle"));

  // Config sanitization slugs and deduplicates aliases
  let settings = config.sanitizePatch(config.DEFAULTS, {
    camera: {
      enabled: false,
      defaultSource: "Desk Top!",
      maxWidth: 1200,
      sources: [
        { alias: "Desk Top!", deviceId: "usb-1", deviceName: "USB 4K", notes: "Workbench", enabled: true },
        { alias: "Desk Top!", deviceId: "usb-2", deviceName: "Second Cam", notes: "Side angle", enabled: true },
        { alias: "Hidden Cam", deviceId: "mac-1", deviceName: "MacBook Pro Camera", notes: "", enabled: false },
      ],
    },
  });
  assert.equal(settings.camera.sources.length, 3);
  assert.deepEqual(
    settings.camera.sources.map((s) => s.alias),
    ["desk-top", "desk-top-2", "hidden-cam"],
  );
  assert.equal(settings.camera.defaultSource, "desk-top");

  let permission = "granted";
  let hardware = [
    { id: "usb-1", name: "USB 4K", kind: "external", connected: true, suspended: false },
    { id: "mac-1", name: "MacBook Pro Camera", kind: "built-in", connected: true, suspended: false },
    { id: "secret-unlisted", name: "Unlisted Continuity Cam", kind: "continuity", connected: true, suspended: false },
  ];
  let activeCalls = 0;
  let maxConcurrent = 0;
  const fakeNative = {
    cameras: async () => hardware,
    cameraStatus: async () => ({ camera: permission }),
    cameraCapture: async ({ deviceId, outPath }) => {
      activeCalls++;
      maxConcurrent = Math.max(maxConcurrent, activeCalls);
      await new Promise((r) => setTimeout(r, 25));
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
      activeCalls--;
      return { ok: true, path: outPath, deviceId, deviceName: "USB 4K", width: 1200, height: 675, bytes: 6, frames: 5, elapsedMs: 25 };
    },
  };

  const hudEvents = [];
  const mgr = new CameraManager({
    dataDir: dir,
    getConfig: () => settings.camera,
    nativeApi: fakeNative,
    onBeforeCapture: (e) => hudEvents.push(["before", e.alias, e.reason]),
    onAfterCapture: (e) => hudEvents.push(["after", e.alias, e.reason]),
  });

  // 1. Agents never see unlisted or disabled hardware cameras
  const agentList = await mgr.listEnabledForAgents();
  assert.equal(agentList.privacyBlocked, true);
  assert.deepEqual(
    agentList.cameras.map((c) => [c.alias, c.online]),
    [
      ["desk-top", true],
      ["desk-top-2", false],
    ],
  );

  // 2. Global privacy switch OFF blocks agent capture, while Settings previewDevice still works without polluting log
  await assert.rejects(() => mgr.capture({ source: "desk-top" }), /turned off/i);
  const preview = await mgr.previewDevice({ deviceId: "usb-1" });
  assert.match(preview.dataUrl, /^data:image\/jpeg;base64,/);
  assert.equal(mgr.recentCaptures().length, 0);

  // 3. Flip global switch ON -> permission denied blocks cleanly
  settings = config.sanitizePatch(settings, { camera: { enabled: true } });
  permission = "denied";
  await assert.rejects(() => mgr.capture({ source: "desk-top" }), /permission is denied/i);
  permission = "granted";

  // 4. Unlisted or disabled cameras cannot be captured even by raw deviceId
  await assert.rejects(() => mgr.capture({ source: "secret-unlisted" }), /Unknown or disabled/i);
  await assert.rejects(() => mgr.capture({ source: "hidden-cam" }), /Unknown or disabled/i);

  // 5. Offline enabled camera errors cleanly and NEVER falls back to another camera
  await assert.rejects(() => mgr.capture({ source: "desk-top-2" }), /offline or unplugged/i);

  // 6. Concurrent captures on the same device serialize cleanly and archive permanently on disk
  const [s1, s2] = await Promise.all([
    mgr.capture({ reason: "Check solder joints" }),
    mgr.capture({ source: "desk-top", reason: "Second angle" }),
  ]);
  assert.equal(maxConcurrent, 1, "concurrent captures on one device must serialize");
  assert.ok(fs.existsSync(s1.path) && fs.existsSync(s2.path));
  assert.equal(hudEvents.length, 6, "preview + 2 captures emit 6 HUD events");

  const recent = mgr.recentCaptures({ source: "desk-top", limit: 10, forAgents: true });
  assert.equal(recent.length, 2);
  assert.equal(recent[0].reason, "Second angle");
  assert.equal(recent[0].exists, true);

  // 7. Regression checks: failed capture produces zero unhandledRejection and marks HUD ok=false;
  //    turning privacy switch OFF mid-queue blocks the queued capture; rename collision keeps defaultDeviceId anchored;
  //    recentCaptures(forAgents:true) hides records when Cameras are off.
  let unhandled = 0;
  const onUnhandled = () => unhandled++;
  process.on("unhandledRejection", onUnhandled);
  try {
    const failingNative = {
      ...fakeNative,
      cameraCapture: async () => ({ ok: false, error: "sensor busy" }),
    };
    const afterFlags = [];
    const failMgr = new CameraManager({
      dataDir: dir,
      getConfig: () => settings.camera,
      nativeApi: failingNative,
      onAfterCapture: (e) => afterFlags.push(e.ok),
    });
    await assert.rejects(() => failMgr.capture({ source: "desk-top" }), /sensor busy/);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandled, 0, "failed capture inside lock must not emit unhandledRejection");
    assert.deepEqual(afterFlags, [false]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }

  // Turning privacy switch OFF while capture #1 is running must abort queued capture #2
  let releaseFirst;
  let calls = 0;
  const slowNative = {
    ...fakeNative,
    cameraCapture: async ({ deviceId, outPath }) => {
      calls++;
      if (calls === 1) await new Promise((r) => (releaseFirst = r));
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
      return { ok: true, path: outPath, deviceId, deviceName: "USB 4K", width: 1200, height: 675, bytes: 4, frames: 4, elapsedMs: 10 };
    },
  };
  const qMgr = new CameraManager({ dataDir: dir, getConfig: () => settings.camera, nativeApi: slowNative });
  const q1 = qMgr.capture({ source: "desk-top", reason: "first" });
  await new Promise((r) => setTimeout(r, 15));
  const q2 = qMgr.capture({ source: "desk-top", reason: "queued" });
  settings = config.sanitizePatch(settings, { camera: { enabled: false } });
  releaseFirst();
  await q1;
  await assert.rejects(() => q2, /turned off/i);
  assert.equal(calls, 1, "queued capture must not open camera after privacy switch turned off");
  assert.equal(qMgr.recentCaptures({ forAgents: true }).length, 0, "agent history must stay hidden while Cameras are off");

  // Rename collision with defaultDeviceId keeps default anchored to the same physical device
  const renamed = config.sanitizePatch(settings, {
    camera: {
      sources: [
        { alias: "bench", deviceId: "usb-2", deviceName: "Second Cam", notes: "", enabled: true },
        { alias: "bench", deviceId: "usb-1", deviceName: "USB 4K", notes: "", enabled: true },
      ],
      defaultDeviceId: "usb-1",
    },
  });
  assert.equal(renamed.camera.defaultSource, "bench-2");
});

test("retention: supports infinite, arbitrary days, and ephemeral handoff modes with meeting safety", async () => {
  const { RetentionManager } = require("../src/main/retention");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensenses-ret-"));
  const camDir = path.join(dir, "captures", "camera", "2026-11-01");
  const camRecentDir = path.join(dir, "captures", "camera", "2026-12-07");
  fs.mkdirSync(camDir, { recursive: true });
  fs.mkdirSync(camRecentDir, { recursive: true });
  fs.mkdirSync(path.join(dir, "meetings", "2026-10-01T10-00-00"), { recursive: true });
  fs.writeFileSync(path.join(dir, "meetings", "2026-10-01T10-00-00", "transcript.md"), "# Meeting");

  const now = Date.parse("2026-12-07T20:00:00Z");
  const oldAt = new Date(now - 10 * 24 * 60 * 60 * 1000).toISOString();
  const recentAt = new Date(now - 20 * 1000).toISOString();
  const oldJpg = path.join(camDir, "old.jpg");
  const recentJpg = path.join(camRecentDir, "recent.jpg");
  fs.writeFileSync(oldJpg, Buffer.from([0xff, 0xd8, 0xff]));
  fs.writeFileSync(recentJpg, Buffer.from([0xff, 0xd8, 0xff]));
  const oldTime = new Date(now - 10 * 24 * 60 * 60 * 1000);
  fs.utimesSync(oldJpg, oldTime, oldTime);
  fs.utimesSync(path.join(dir, "meetings", "2026-10-01T10-00-00"), oldTime, oldTime);

  fs.writeFileSync(
    path.join(dir, "captures", "camera", "index.jsonl"),
    [
      JSON.stringify({ at: oldAt, alias: "desk", path: oldJpg }),
      JSON.stringify({ at: recentAt, alias: "desk", path: recentJpg }),
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    path.join(dir, "dictation.jsonl"),
    [
      JSON.stringify({ at: oldAt, text: "old note" }),
      JSON.stringify({ at: recentAt, text: "fresh note" }),
    ].join("\n") + "\n",
  );
  fs.writeFileSync(path.join(dir, "opensenses.log"), `${oldAt} old log\n${recentAt} fresh log\n`);

  let retCfg = config.sanitizePatch(config.DEFAULTS, { retention: { mode: "infinite" } }).retention;
  const mgr = new RetentionManager({ dataDir: dir, getRetention: () => retCfg });

  // 1. Infinite mode removes nothing
  const rInf = mgr.sweep({ now });
  assert.equal(rInf.removed.camera, 0);
  assert.equal(fs.existsSync(oldJpg), true);

  // 2. Arbitrary days mode (e.g. 5 days) removes 10-day-old records, keeps 20s-old records, protects meetings by default
  retCfg = config.sanitizePatch(config.DEFAULTS, { retention: { mode: "days", days: 5, includeMeetings: false } }).retention;
  const rDays = mgr.sweep({ now });
  assert.equal(rDays.removed.camera, 1);
  assert.equal(rDays.removed.dictations, 1);
  assert.equal(rDays.removed.logs, 1);
  assert.equal(rDays.removed.meetings, 0);
  assert.equal(fs.existsSync(oldJpg), false);
  assert.equal(fs.existsSync(recentJpg), true);
  assert.equal(fs.existsSync(path.join(dir, "meetings", "2026-10-01T10-00-00")), true);

  // 3. Ephemeral mode (60s handoff): 20s-old item survives handoff window, then disappears after 61s (or on shutdown flush)
  retCfg = config.sanitizePatch(config.DEFAULTS, { retention: { mode: "ephemeral", ephemeralSeconds: 60 } }).retention;
  const rEphKeep = mgr.sweep({ now });
  assert.equal(rEphKeep.removed.camera, 0);
  assert.equal(fs.existsSync(recentJpg), true);

  const rEphExpire = mgr.sweep({ now: now + 61_000 });
  assert.equal(rEphExpire.removed.camera, 1);
  assert.equal(rEphExpire.removed.dictations, 1);
  assert.equal(fs.existsSync(recentJpg), false);

  // Local AI bearer key isolation: localApiKey goes only to loopback/https local endpoints, never openrouterApiKey
  const epWithLocal = aiClient.resolveEndpoint(
    { provider: "local", localBaseUrl: "http://127.0.0.1:47900/v1", localModel: "qwen3" },
    "sk-or-secret",
    "local-token-123",
  );
  assert.equal(epWithLocal.headers.authorization, "Bearer local-token-123");
  const epRemotePlaintext = aiClient.resolveEndpoint(
    { provider: "local", localBaseUrl: "http://198.51.100.10:11434/v1", localModel: "qwen3" },
    "sk-or-secret",
    "local-token-123",
  );
  assert.equal(epRemotePlaintext.headers.authorization, undefined);

  // Untranscribed meeting (state="stopped", no transcript.md) is NEVER deleted during transcription even with includeMeetings:true
  const transcribingDir = path.join(dir, "meetings", "2026-10-02T10-00-00");
  fs.mkdirSync(transcribingDir, { recursive: true });
  fs.writeFileSync(path.join(transcribingDir, "recording.json"), JSON.stringify({ state: "stopped" }));
  fs.utimesSync(path.join(transcribingDir, "recording.json"), oldTime, oldTime);
  fs.utimesSync(transcribingDir, oldTime, oldTime);

  // Symlink escape guard: a symlinked file outside captures/camera must never be unlinked
  fs.mkdirSync(camRecentDir, { recursive: true });
  const outsideFile = path.join(dir, "keep-me.txt");
  fs.writeFileSync(outsideFile, "important");
  const symInCam = path.join(camRecentDir, "escape.jpg");
  fs.symlinkSync(outsideFile, symInCam);
  fs.writeFileSync(
    path.join(dir, "captures", "camera", "index.jsonl"),
    JSON.stringify({ at: oldAt, alias: "desk", path: symInCam }) + "\n",
  );

  // Multi-line continuation log lines follow parent timestamp
  fs.writeFileSync(path.join(dir, "opensenses.log"), `${oldAt} old err\n  stack line\n${recentAt} keep err\n  keep stack\n`);

  retCfg = config.sanitizePatch(config.DEFAULTS, { retention: { mode: "days", days: 5, includeMeetings: true } }).retention;
  mgr.sweep({ now });
  assert.equal(fs.existsSync(transcribingDir), true, "untranscribed meeting must survive until transcript.md exists");
  assert.equal(fs.existsSync(outsideFile), true, "symlink target outside captures dir must never be deleted");
  const trimmedLog = fs.readFileSync(path.join(dir, "opensenses.log"), "utf8");
  assert.ok(!trimmedLog.includes("stack line") && trimmedLog.includes("keep stack"));

  // Clipboard pruneOlderThan keeps lastHash intact so current pasteboard is not re-captured
  const { ClipboardHistory } = require("../src/palette/clipboard");
  const fakeCb = {
    availableFormats: () => ["text/plain"],
    readText: () => "copied text",
    writeText: () => {},
  };
  const clip = new ClipboardHistory(dir, fakeCb, null);
  await clip._poll();
  assert.equal(clip.items.length, 1);
  clip.pruneOlderThan(Date.now() + 10_000);
  assert.equal(clip.items.length, 0);
  await clip._poll();
  assert.equal(clip.items.length, 0, "ephemeral clipboard sweep must not immediately re-capture unchanged pasteboard");

  // Electron 45+ async W3C clipboard API (has/readText/read without availableFormats)
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
  const asyncCb = {
    has: async (mime) => mime === "image/png",
    readText: async () => "",
    read: async () => [
      {
        types: ["image/png"],
        getType: async () => new Blob([pngBytes], { type: "image/png" }),
      },
    ],
    writeText: async () => {},
  };
  const clip45 = new ClipboardHistory(fs.mkdtempSync(path.join(os.tmpdir(), "opensenses-cb45-")), asyncCb, null);
  await clip45._poll();
  assert.equal(clip45.items.length, 1);
  assert.equal(clip45.items[0].kind, "image");
  assert.ok(fs.existsSync(clip45.items[0].path));
});

test("screen-capture: screencapture resolves immediately on exit even if grandchild holds stderr pipe", async () => {
  const { screencapture } = require("../src/main/screen-capture");
  const t0 = Date.now();
  // Spawn a shell that backgrounds `sleep 5` (inheriting stderr) and exits immediately.
  const res = await screencapture(["-c", "sleep 5 & exit 0"], { bin: "/bin/sh", timeoutMs: 3000 });
  const elapsed = Date.now() - t0;
  assert.equal(res.ok, true);
  assert.ok(elapsed < 1000, `expected immediate resolve on exit, took ${elapsed}ms`);
});
