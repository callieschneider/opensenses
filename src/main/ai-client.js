// Optional BYOK AI client (OpenRouter or local OpenAI-compatible Ollama / LM Studio).
// Completely dormant unless the user chooses a provider in Settings.
const OPENROUTER_BASE = "https://openrouter.ai/api/v1";

function resolveEndpoint(aiConfig, apiKey, localApiKey = "") {
  if (!aiConfig || aiConfig.provider === "none") return null;
  if (aiConfig.provider === "openrouter") {
    if (!apiKey) return null;
    return {
      provider: "openrouter",
      label: "OpenRouter",
      url: `${OPENROUTER_BASE}/chat/completions`,
      modelsUrl: `${OPENROUTER_BASE}/models`,
      model: aiConfig.openrouterModel || "google/gemini-3.8-flash",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
        "http-referer": "https://github.com/callieschneider/opensenses",
        "x-title": "OpenSenses",
      },
    };
  }
  if (aiConfig.provider === "local") {
    const base = String(aiConfig.localBaseUrl || "http://127.0.0.1:11434/v1").replace(/\/+$/, "");
    // Never forward the OpenRouter API key to the local endpoint; only attach localApiKey on HTTPS or loopback.
    const headers = { "content-type": "application/json" };
    if (localApiKey) {
      try {
        const u = new URL(base);
        const isLoopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1" || u.hostname === "[::1]";
        if (u.protocol === "https:" || isLoopback) headers.authorization = `Bearer ${localApiKey}`;
      } catch {}
    }
    return {
      provider: "local",
      label: "Local AI",
      url: `${base}/chat/completions`,
      modelsUrl: `${base}/models`,
      model: aiConfig.localModel || "llama3.2",
      headers,
    };
  }
  return null;
}

function isConfigured(aiConfig, apiKey, localApiKey = "") {
  return Boolean(resolveEndpoint(aiConfig, apiKey, localApiKey));
}

function buildUserContent(text, images = []) {
  if (!images || !images.length) return String(text || "");
  const parts = [];
  if (text) parts.push({ type: "text", text: String(text) });
  for (const url of images) {
    parts.push({ type: "image_url", image_url: { url } });
  }
  return parts;
}

async function askStream({
  aiConfig,
  apiKey,
  localApiKey = "",
  messages,
  onDelta = () => {},
  signal,
  fetchImpl = globalThis.fetch,
}) {
  const ep = resolveEndpoint(aiConfig, apiKey, localApiKey);
  if (!ep) {
    throw new Error("AI is not configured. Add an OpenRouter API key or select a local Ollama/LM Studio model in Settings.");
  }
  const res = await fetchImpl(ep.url, {
    method: "POST",
    headers: ep.headers,
    body: JSON.stringify({
      model: ep.model,
      stream: true,
      messages,
    }),
    signal,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`${ep.label} returned HTTP ${res.status}: ${detail.slice(0, 220)}`);
  }
  const reader = res.body?.getReader();
  if (!reader) throw new Error("AI response stream had no body.");

  const decoder = new TextDecoder();
  let buffer = "";
  let fullText = "";
  let resolvedModel = ep.model;

  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const raw = trimmed.slice(5).trim();
    if (!raw || raw === "[DONE]") return;
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed.model === "string" && parsed.model) resolvedModel = parsed.model;
      const delta = parsed?.choices?.[0]?.delta?.content;
      if (typeof delta === "string" && delta) {
        fullText += delta;
        onDelta(delta, fullText, resolvedModel);
      }
    } catch {}
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    lines.forEach(handleLine);
  }
  if (buffer) handleLine(buffer);

  return { text: fullText.trim(), model: resolvedModel };
}

async function cleanDictationWithAi({
  aiConfig,
  apiKey,
  localApiKey = "",
  text,
  matchedTerms = [],
  frontApp = "",
  fieldMode = "prose",
  smartFormatting = true,
  fetchImpl = globalThis.fetch,
  timeoutMs = 3500,
}) {
  const ep = resolveEndpoint(aiConfig, apiKey, localApiKey);
  if (!ep || aiConfig.cleanupWithAi === false) return null;

  const glossary = matchedTerms
    .map((t) => `- "${t.canonical}" (heard as: ${(t.aliases || []).join(", ") || "similar spelling"}${t.notes ? `; context: ${t.notes}` : ""})`)
    .join("\n");

  const safeMeta = (s, max) => String(s || "").replace(/[\r\n\t<>]+/g, " ").trim().slice(0, max);
  const systemPrompt = [
    "You clean up raw voice dictation transcripts.",
    "Preserve the speaker's exact wording, tone, and meaning. Do not add, paraphrase, or answer the text.",
    "Fix: (1) spoken punctuation commands when clearly intended as punctuation (comma, period, colon, semicolon, new line, new paragraph), (2) false mid-sentence pause periods and sentence-start capitalization, and (3) exact canonical spellings from the dictionary below when they fit context.",
    smartFormatting
      ? "Keep formatted numbers, dollar/cent prices ($20, $1.98), money slang without $ (200 bucks, 25 grand), and compact units (15°, 30 TB, 5 GHz, 17.7%, 14 min, 2 sec); leave plain 0-9 prose counts as words."
      : "",
    smartFormatting && fieldMode === "numeric"
      ? "Active input is a strict numeric box: if the speaker dictated a number/price/measurement, return ONLY bare digits with optional minus/decimal and no trailing period."
      : "",
    smartFormatting && fieldMode === "digits"
      ? "Active input is a digits/code box: return ONLY digits (and '-' if dash was spoken) with no trailing period."
      : "",
    "Return ONLY the cleaned transcript text, with no quotes or explanation.",
    frontApp ? `Active app (metadata): ${JSON.stringify(safeMeta(frontApp, 80))}` : "",
    glossary ? `Dictionary candidates:\n${glossary}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const res = await fetchImpl(ep.url, {
    method: "POST",
    headers: ep.headers,
    body: JSON.stringify({
      model: ep.model,
      temperature: 0,
      max_tokens: Math.max(128, Math.ceil(text.length * 1.4)),
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: text },
      ],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  const out = String(data?.choices?.[0]?.message?.content || "").trim();
  return out || null;
}

async function testConnection({ aiConfig, apiKey, localApiKey = "", fetchImpl = globalThis.fetch }) {
  const ep = resolveEndpoint(aiConfig, apiKey, localApiKey);
  if (!ep) return { ok: false, error: "Provider not configured." };
  try {
    const res = await fetchImpl(ep.modelsUrl, {
      headers: ep.headers.authorization ? { authorization: ep.headers.authorization } : {},
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const data = await res.json().catch(() => ({}));
    const list = Array.isArray(data?.data) ? data.data.map((m) => m.id).filter(Boolean).slice(0, 60) : [];
    return { ok: true, model: ep.model, models: list };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
}

module.exports = { resolveEndpoint, isConfigured, buildUserContent, askStream, cleanDictationWithAi, testConnection };
