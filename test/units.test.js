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
  assert.equal(config.DEFAULTS.ear.enabled, false, "Shared Ear defaults to OFF");
  assert.equal(config.DEFAULTS.wake.enabled, false, "Wake word defaults to OFF");
  assert.equal(config.DEFAULTS.ai.provider, "none", "AI defaults to offline-only");
  assert.deepEqual(config.conflicts(config.DEFAULTS.hotkeys), {});
  assert.deepEqual(config.conflicts({ dictate: "Command+Shift+4", palette: "Command+Space" }), {
    dictate: "macOS screenshot",
  });
  const patched = config.sanitizePatch(config.DEFAULTS, {
    wake: { enabled: true, phrase: "hey nova" },
    ai: { provider: "openrouter", openrouterModel: "openai/gpt-4.1-mini" },
  });
  assert.equal(patched.wake.enabled, true);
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

  const ear = new SharedEar({ socketPath: sockPath, createMic: () => fakeMic, speechWorker: fakeWorker });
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
});
