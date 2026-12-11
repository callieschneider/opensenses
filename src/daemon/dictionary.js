// Local dictation dictionary and fast deterministic cleanup (~2ms):
// strips spoken fillers, collapses function-word stutters, applies unambiguous spoken
// punctuation and mode="always" aliases, and gates optional BYOK LLM disambiguation.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { escapeRegex, lettersOnly, phoneticKey, levenshtein } = require("./phonetics");
const { formatDictationNumbers, classifyFieldContext } = require("./itn");
const { repairPausePunctuationAndCasing, PAUSE_PREV_DANGLING } = require("./punctuation");

const STUTTER_WORDS = new Set([
  "i", "we", "you", "they", "he", "she", "it", "the", "a", "an", "to", "in", "on", "at",
  "for", "of", "with", "from", "by", "about", "into", "this", "these", "those",
  "and", "or", "but", "if", "when", "while", "because", "just", "like",
  "is", "are", "was", "were", "be", "been", "have", "has", "do", "did", "can", "would", "could", "should",
  "what", "where", "who", "how", "why", "my", "our", "your", "their", "not", "all",
]);

function capitalizeFirst(s) {
  return s ? s.replace(/^([a-z])/, (m) => m.toUpperCase()) : s;
}

function cleanLocalText(rawText, opts = {}) {
  const input = String(rawText || "").trim();
  if (!input) return "";
  const capitalizeStart = opts.capitalizeStart !== false;
  const preserveLowerWords = opts.preserveLowerWords instanceof Set ? opts.preserveLowerWords : null;
  let out = input;

  const literalPrefix =
    "(?<!\\b(?:a|an|the|my|your|our|their|this|that|these|those|no|any|one|every|each|some|will|would|could|should|to)\\s+)";
  out = out.replace(new RegExp(`${literalPrefix}\\b(?:exclamation point|exclamation mark)\\b[.,;:]?(\\s+[a-z])?`, "gi"), (_, next) =>
    next ? `!${next.slice(0, -1)}${next.slice(-1).toUpperCase()}` : "!",
  );
  out = out.replace(new RegExp(`${literalPrefix}\\bquestion [m]ark\\b[.,;:]?(\\s+[a-z])?`, "g"), (_, next) =>
    next ? `?${next.slice(0, -1)}${next.slice(-1).toUpperCase()}` : "?",
  );
  out = out.replace(new RegExp(`${literalPrefix}\\bfull stop\\b[.,;:]?(\\s+[a-z])?`, "gi"), (_, next) =>
    next ? `.${next.slice(0, -1)}${next.slice(-1).toUpperCase()}` : ".",
  );

  out = out.replace(/^(?:(?:um+|uh+|hmm+|hm+)(?:,\s*|\s+)+)+/gi, "");
  out = out.replace(
    /(?<![A-Za-z0-9'’)-])([A-Za-z0-9'’)-]+)([.!?]\s+)(?:(?:um+|uh+|hmm+|hm+)(?:,\s*|\s+)+)+([a-z])?/gi,
    (_, prevWord, sep, nextChar) => {
      if (!nextChar) return prevWord + sep;
      const prevLow = prevWord.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9'-]+$/g, "");
      const keepLower = sep.startsWith(".") && PAUSE_PREV_DANGLING.has(prevLow);
      return prevWord + sep + (keepLower ? nextChar : nextChar.toUpperCase());
    },
  );
  out = out.replace(/,\s*\b(?:um+|uh+|hmm+|hm+)\b\s*,/gi, ",");
  out = out.replace(/(?:,\s*|\s+)\b(?:um+|uh+|hmm+|hm+)\b(?=[.!?,;:]|$)/gi, "");
  out = out.replace(/\b(?:um+|uh+|hmm+|hm+)\b(?:,\s*|\s+)/gi, "");

  for (let pass = 0; pass < 2; pass++) {
    out = out.replace(/\b([A-Za-z][A-Za-z']*)\s+\1\b/gi, (match, w, offset, str) => {
      const low = w.toLowerCase();
      if (!STUTTER_WORDS.has(low)) return match;
      if (low === "is" && /\bit\s+$/i.test(str.slice(Math.max(0, offset - 12), offset))) return match;
      return w;
    });
    out = out.replace(/\b([A-Za-z][A-Za-z']*),\s+\1\b/gi, (match, w) => (STUTTER_WORDS.has(w.toLowerCase()) ? w : match));
  }

  out = out
    .replace(/\s+([.!?,;])/g, "$1")
    .replace(/,\s*([.!?])/g, "$1")
    .replace(/([!?])\./g, "$1")
    .replace(/^[,;]+\s*/, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();

  if (!out) return input;
  return repairPausePunctuationAndCasing(out, { capitalizeStart, preserveLowerWords });
}

function normalizeTerm(entry) {
  const canonical = String(entry?.canonical || "").trim();
  if (!canonical) return null;
  const aliases = Array.isArray(entry?.aliases)
    ? [...new Set(entry.aliases.map((a) => String(a || "").trim()).filter(Boolean))]
    : [];
  return {
    id: String(entry?.id || `term-${crypto.randomBytes(4).toString("hex")}`),
    canonical,
    aliases,
    mode: entry?.mode === "always" ? "always" : "context",
    category: String(entry?.category || "general").trim() || "general",
    notes: String(entry?.notes || "").trim(),
    muted: Boolean(entry?.muted),
  };
}

class LocalDictionary {
  constructor(filePath) {
    this.filePath = filePath;
    this.terms = [];
    this.load();
  }

  load() {
    if (!this.filePath) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (Array.isArray(parsed?.terms)) {
        this.terms = parsed.terms.map(normalizeTerm).filter(Boolean);
      }
    } catch {}
  }

  _save() {
    if (!this.filePath) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = this.filePath + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), terms: this.terms }, null, 2) + "\n");
      fs.renameSync(tmp, this.filePath);
    } catch {}
  }

  list() {
    return this.terms.map((t) => ({ ...t, aliases: [...t.aliases] }));
  }

  update(terms) {
    if (!Array.isArray(terms)) return this.list();
    this.terms = terms.map(normalizeTerm).filter(Boolean);
    this._save();
    return this.list();
  }

  upsert(entry) {
    const clean = normalizeTerm(entry);
    if (!clean) throw new Error("Dictionary term requires a non-empty canonical spelling.");
    const idx = this.terms.findIndex(
      (t) => (entry.id && t.id === entry.id) || t.canonical.toLowerCase() === clean.canonical.toLowerCase(),
    );
    if (idx >= 0) {
      clean.id = this.terms[idx].id;
      this.terms[idx] = clean;
    } else {
      this.terms.unshift(clean);
    }
    this._save();
    return { ...clean, aliases: [...clean.aliases] };
  }

  remove(idOrCanonical) {
    const target = String(idOrCanonical || "").trim().toLowerCase();
    const before = this.terms.length;
    this.terms = this.terms.filter((t) => t.id.toLowerCase() !== target && t.canonical.toLowerCase() !== target);
    if (this.terms.length !== before) {
      this._save();
      return true;
    }
    return false;
  }

  applyOfflineAliases(rawText) {
    if (!rawText || !this.terms.length) return { text: rawText, applied: [] };
    const pairs = [];
    for (const t of this.terms) {
      if (!t || t.muted || t.mode !== "always" || !t.canonical) continue;
      for (const a of t.aliases || []) {
        const alias = String(a || "").trim();
        if (alias.length >= 4 && alias !== t.canonical) pairs.push({ alias, canonical: t.canonical });
      }
    }
    pairs.sort((a, b) => b.alias.length - a.alias.length);
    let out = rawText;
    const applied = new Set();
    for (const { alias, canonical } of pairs) {
      const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegex(alias)}(?![A-Za-z0-9])`, "gi");
      out = out.replace(re, () => {
        applied.add(canonical);
        return canonical;
      });
    }
    return { text: out, applied: [...applied] };
  }

  lowercaseCanonicals() {
    const out = new Set();
    for (const t of this.terms) {
      if (!t || t.muted || !t.canonical) continue;
      const first = String(t.canonical).trim().split(/\s+/)[0] || "";
      if (/^[a-z]/.test(first)) out.add(first.toLowerCase());
    }
    return out;
  }

  cleanLocal(rawText, opts = {}) {
    const input = String(rawText || "").trim();
    const fieldMode = opts.fieldMode || classifyFieldContext(opts.fieldContext);
    if (!input) {
      return { text: "", preItnText: "", applied: [], changed: false, suppressTrailingSpace: false, fieldMode };
    }
    const aliased = this.applyOfflineAliases(input);
    const cleaned = cleanLocalText(aliased.text, {
      capitalizeStart: fieldMode === "prose",
      preserveLowerWords: this.lowercaseCanonicals(),
    });
    const formatted = formatDictationNumbers(cleaned, {
      fieldMode,
      fieldContext: opts.fieldContext,
      enabled: opts.smartFormatting !== false,
    });
    return {
      text: formatted.text,
      preItnText: cleaned,
      applied: aliased.applied,
      changed: formatted.text !== input,
      suppressTrailingSpace: Boolean(formatted.suppressTrailingSpace),
      fieldMode: formatted.fieldMode,
    };
  }

  matchCandidates(rawText, maxMatches = 12) {
    const input = String(rawText || "").trim();
    if (!input || !this.terms.length) return [];

    const lowerText = input.toLowerCase();
    const rawWords = lowerText.replace(/[^a-z0-9'-]+/g, " ").trim().split(/\s+/).filter(Boolean);
    const unigrams = rawWords.map(lettersOnly).filter(Boolean);
    const unigramSet = new Set(unigrams);
    const singularSet = new Set(unigrams.filter((u) => u.length >= 4 && u.endsWith("s")).map((u) => u.slice(0, -1)));
    const bigrams = [];
    const trigrams = [];
    for (let i = 0; i < unigrams.length; i++) {
      if (i + 1 < unigrams.length) bigrams.push(unigrams[i] + unigrams[i + 1]);
      if (i + 2 < unigrams.length) trigrams.push(unigrams[i] + unigrams[i + 1] + unigrams[i + 2]);
    }
    const joinedSet = new Set([...unigrams, ...bigrams, ...trigrams]);

    const addPhon = (map, w, minLen) => {
      if (w.length < minLen) return;
      const pk = phoneticKey(w);
      if (pk.length < 4) return;
      const arr = map.get(pk);
      if (arr) arr.push(w);
      else map.set(pk, [w]);
    };
    const phonMap = new Map();
    for (const w of new Set(rawWords.filter((x) => !x.includes("'")).map(lettersOnly))) addPhon(phonMap, w, 5);
    const biPhonMap = new Map();
    for (const b of new Set(bigrams)) addPhon(biPhonMap, b, 6);
    const triPhonMap = new Map();
    for (const t of new Set(trigrams)) addPhon(triPhonMap, t, 9);

    const hits = [];
    for (const term of this.terms) {
      if (!term || term.muted || !String(term.canonical || "").trim()) continue;
      const canon = String(term.canonical).trim();
      const canonLow = canon.toLowerCase();
      const canonExactRe = new RegExp(`(?<![A-Za-z0-9])${escapeRegex(canon)}(?:'s|s)?(?![A-Za-z0-9])`);
      const forms = [{ text: canon, isCanonical: true }];
      let firstExact = false;
      if (term.category === "person" || term.category === "self") {
        const first = canon.split(/\s+/)[0];
        if (first && first.length >= 5 && first !== canon) {
          forms.push({ text: first, isCanonical: true });
          firstExact = new RegExp(`(?<![A-Za-z0-9])${escapeRegex(first)}(?:'s|s)?(?![A-Za-z0-9])`).test(input);
        }
      }
      const alreadyExact = canonExactRe.test(input) || firstExact;
      for (const a of term.aliases || []) {
        const trimmed = String(a || "").trim();
        if (trimmed.length >= 2) forms.push({ text: trimmed, isCanonical: false });
      }

      let best = 0;
      let nonCanonicalHit = false;
      let wrongCaseCanonicalHit = false;

      for (const { text, isCanonical } of forms) {
        const low = text.toLowerCase();
        const sq = lettersOnly(text);
        if (sq.length < 2) continue;
        const multi = text.includes(" ");

        let matched = 0;
        if (!multi && (unigramSet.has(sq) || (sq.length >= 4 && singularSet.has(sq)))) {
          matched = 100;
        } else if (multi && low.length >= 4 && new RegExp(`(?<![a-z0-9])${escapeRegex(low)}(?:'s|s)?(?![a-z0-9])`).test(lowerText)) {
          matched = 100;
        } else if (!alreadyExact || isCanonical) {
          if (sq.length >= 6 && (joinedSet.has(sq) || joinedSet.has(`${sq}s`))) {
            matched = 95;
          } else if (sq.length >= 6) {
            const pk = phoneticKey(sq);
            if (pk.length >= 4) {
              const distLimit = sq.length >= 11 ? 3 : 2;
              const pool = [
                ...(phonMap.get(pk) || []),
                ...(biPhonMap.get(pk) || []),
                ...(sq.length >= 10 ? triPhonMap.get(pk) || [] : []),
              ];
              for (const w of pool) {
                if (levenshtein(sq, w, distLimit) <= distLimit) {
                  matched = 65;
                  break;
                }
              }
            }
          }
        }

        if (matched > 0) {
          best = Math.max(best, matched);
          if (!isCanonical) {
            if (low !== canonLow) nonCanonicalHit = true;
            else if (!alreadyExact) wrongCaseCanonicalHit = true;
          } else {
            const exactRe = new RegExp(`(?<![A-Za-z0-9])${escapeRegex(text)}(?:'s|s)?(?![A-Za-z0-9])`);
            if (!exactRe.test(input)) wrongCaseCanonicalHit = true;
          }
        }
      }

      if (best > 0 && (nonCanonicalHit || wrongCaseCanonicalHit)) {
        hits.push({ term, score: best });
      }
    }

    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, maxMatches).map((h) => h.term);
  }

  planCleanup(rawText, opts = {}) {
    const local = this.cleanLocal(rawText, opts);
    if (!local.text) {
      return {
        localText: "",
        applied: [],
        changed: false,
        needsLlm: false,
        matchedTerms: [],
        matchedCanonicals: [],
        suppressTrailingSpace: false,
        fieldMode: local.fieldMode,
      };
    }
    if (local.suppressTrailingSpace && (local.fieldMode === "numeric" || local.fieldMode === "digits")) {
      return {
        localText: local.text,
        applied: local.applied,
        changed: local.changed,
        needsLlm: false,
        matchedTerms: [],
        matchedCanonicals: [],
        suppressTrailingSpace: true,
        fieldMode: local.fieldMode,
      };
    }
    const inspectText = local.preItnText || local.text;
    const matched = this.matchCandidates(inspectText);
    const hasAmbiguousSpokenPunct =
      /(?<!\b(?:a|an|the|my|your|our|their|this|that|these|those|no|any|one|every|each|some)\s+)\b(?:comma|period|colon|semicolon|new paragraph|new line)\b/i.test(
        inspectText,
      );
    return {
      localText: local.text,
      applied: local.applied,
      changed: local.changed,
      needsLlm: matched.length > 0 || hasAmbiguousSpokenPunct,
      matchedTerms: matched,
      matchedCanonicals: matched.map((t) => t.canonical),
      suppressTrailingSpace: local.suppressTrailingSpace,
      fieldMode: local.fieldMode,
    };
  }
}

module.exports = { LocalDictionary, cleanLocalText, formatDictationNumbers, classifyFieldContext, phoneticKey, levenshtein };
