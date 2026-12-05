// Generalized, zero-training custom wake-phrase matcher.
// Matches any user-configured wake phrase (or comma-separated list of phrases) against
// transcripts from the built-in Shared Ear using phonetic keys + bounded Levenshtein distance.
const { phoneticKey, levenshtein } = require("./dictionary");

const GREETING_VARIANTS = {
  hey: new Set(["hey", "hay", "hei", "hey"]),
  ok: new Set(["ok", "okay", "o", "k"]),
  okay: new Set(["ok", "okay"]),
  hi: new Set(["hi", "high"]),
};

function cleanToken(word) {
  return String(word || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function tokenizeWithOffsets(text) {
  const out = [];
  const re = /[A-Za-z0-9']+/g;
  let m;
  while ((m = re.exec(String(text || "")))) {
    const norm = cleanToken(m[0]);
    if (norm) out.push({ raw: m[0], norm, start: m.index, end: m.index + m[0].length });
  }
  return out;
}

function wordMatches(expected, heard) {
  if (!expected || !heard) return false;
  if (expected === heard) return true;
  if (GREETING_VARIANTS[expected]?.has(heard)) return true;

  // Short words (<=3 chars) must match exactly or via known greeting variants to avoid false triggers.
  if (expected.length <= 3 || heard.length <= 3) return false;

  // Allow simple plural or single-character edit drift on 5+ char words.
  if (expected.length >= 5 && levenshtein(expected, heard, 1) <= 1) return true;

  // Phonetic match verified by bounded edit distance handles ASR spelling variants
  // of uncommon names or coined wake words without any ML training.
  const pkExp = phoneticKey(expected);
  const pkHeard = phoneticKey(heard);
  if (pkExp.length >= 3 && pkExp === pkHeard) {
    const maxDist = expected.length >= 7 ? 3 : 2;
    if (levenshtein(expected, heard, maxDist) <= maxDist) return true;
  }

  return false;
}

function matchSinglePhrase(transcript, phrase) {
  const want = tokenizeWithOffsets(phrase).map((t) => t.norm);
  if (!want.length) return null;
  const tokens = tokenizeWithOffsets(transcript);
  if (tokens.length < want.length) return null;

  for (let i = 0; i + want.length <= tokens.length; i++) {
    if (want.every((w, j) => wordMatches(w, tokens[i + j].norm))) {
      const tailStart = tokens[i + want.length - 1].end;
      const tail = String(transcript || "")
        .slice(tailStart)
        .replace(/^[\s,.:;!?-]+/, "")
        .trim();
      return { phrase: String(phrase).trim(), question: tail };
    }
  }
  return null;
}

// Supports one phrase ("hey computer") or comma-separated alternatives ("hey computer, ok computer").
function match(transcript, phraseSpec = "hey computer") {
  const candidates = String(phraseSpec || "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  for (const phrase of candidates) {
    const hit = matchSinglePhrase(transcript, phrase);
    if (hit) return hit;
  }
  return null;
}

module.exports = { match, wordMatches };
