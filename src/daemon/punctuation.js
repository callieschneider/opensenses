// Semantic clause-completeness checks, multi-chunk stitching, and mid-sentence
// pause-period + sentence-capitalization repair for offline Parakeet dictation.
// Pure zero-dependency local module (~0.01ms per clip, zero cloud calls).

const ABBREV_RE =
  /(?:^|[\s("'])(?:(?:[A-Za-z]\.)+[A-Za-z]|co|inc|ltd|corp|llc|vs|etc|dr|mr|mrs|ms|prof|sr|jr|st|ave|blvd|rd|fig|vol|approx|dept|est|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun|ph\.d|m\.d|b\.a|b\.s|m\.a|m\.s|e\.g|i\.e|a\.m|p\.m|u\.s\.a?|u\.k)$/i;

const CAP_NO_ABBREV_RE = /(?:^|[\s("'])No$/;

const PRESERVE_LOWER_TOKENS = new Set([
  "pgvector", "ollama", "bun", "tmux",
  "npm", "npx", "pnpm", "yarn", "git", "ssh", "scp", "rsync", "curl", "wget",
  "http", "https", "www", "localhost", "sudo", "docker", "kubectl", "brew",
  "node", "python", "python3", "pip", "uv", "swiftc", "psql", "sqlite3",
  "const", "let", "var", "function", "import", "export", "return", "async", "await",
  "cd", "ls", "rm", "mv", "cp", "cat", "grep", "rg", "find", "mkdir", "chmod", "chown",
  "tail", "head", "echo", "env", "awk", "sed", "ios", "iphone", "ipad", "macos", "ebay",
]);

const CODE_FOLLOW_RE = /^\s*(?:[=+\-*/<>!|&]=?|\(|\[|\{|~\/|\.\.?\/|\/|--|\$[A-Za-z_])/;

const SAFE_LOWER_ON_JOIN = new Set([
  "a", "an", "the", "my", "your", "our", "their", "his", "her", "its",
  "this", "that", "these", "those", "we", "they", "he", "she", "it", "you",
  "there", "here", "and", "or", "but", "so", "if", "when", "where", "which",
  "who", "whom", "whose", "while", "because", "although", "unless", "until",
  "to", "of", "in", "on", "at", "for", "with", "from", "by", "about", "into",
  "as", "like", "than", "then", "now", "just", "also", "still", "even", "only",
  "not", "no", "yes", "well", "maybe", "probably", "actually", "really", "basically",
  "is", "are", "was", "were", "be", "been", "have", "has", "had", "do", "does", "did",
  "will", "would", "could", "should", "can", "might", "may", "must",
  "look", "make", "check", "put", "get", "go", "see", "tell", "ask", "give",
  "take", "keep", "let", "run", "use", "try", "fix", "add", "show", "find",
  "need", "want", "think", "know", "say", "work", "start", "stop", "open", "close",
  "send", "build", "render", "update", "remove", "delete", "create", "change",
]);

const KEEP_CAP_PROPER = new Set([
  "I", "I'm", "I've", "I'd", "I'll",
  "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday",
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
]);

const HOLD_TRAILING_RE =
  /(?:,\s*(?:and|or|but|so|because|if|when|while|where|which|that|like|then)|\b(?:a|an|the|my|your|our|their|his|her|its|and|or|but|because|whether|than|if|while|although|unless|until|since|very|really|for|with|from|to|of|into|onto|upon|between|among|during|without|through|toward|towards|against|every|each|another|whose|that's|it's|he's|she's|they're|we're|you're|i'm|is|are|was|were|be|been|being|have|has|had|gonna|wanna|gotta|like|sort of|kind of|other|certain|last|next|this|these|those|such))[.?]?$/i;

const STRICT_DANGLING_END_RE =
  /(?:,\s*(?:and|or|but|so|because|if|when|while|where|which|that|like|then)|\b(?:a|an|the|my|your|our|their|his|her|its|and|or|but|because|whether|than|while|although|unless|until|since|very|into|onto|upon|between|among|during|without|through|toward|towards|against|every|each|another|whose|to|of|for|with|from|sweetest|biggest|largest|smallest|fastest|slowest|oldest|newest|highest|lowest))\.$/i;

const UNPUNCTUATED_CONTINUATION_END_RE =
  /\b(?:a|an|the|my|your|our|their|his|her|its|and|or|but|so|then|because|if|when|while|where|which|that|to|of|in|on|at|for|with|from|by|about|into|as|like|than|is|are|was|were|be|been|have|has|had|will|would|could|should|can|gonna|wanna|gotta|not)$/i;

const PAUSE_PREV_DANGLING = new Set([
  "a", "an", "the", "my", "your", "our", "their", "his", "her", "its",
  "to", "of", "in", "on", "at", "for", "with", "from", "by", "into", "onto", "as", "like",
  "and", "or", "but", "because", "if", "when", "while", "where", "which", "whether", "than",
  "not", "be", "been", "being", "have", "has", "had", "is", "are", "was", "were",
  "will", "would", "could", "should", "can", "might", "may", "must",
  "very", "really", "certain", "three-dimensional", "two-dimensional", "gonna", "wanna", "gotta",
]);

const PAUSE_NEXT_CONTINUATION = new Set([
  "a", "an", "and", "or", "but", "so", "because", "that", "which", "who", "whom", "whose",
  "where", "when", "while", "why", "how", "whether", "as", "to", "for", "of", "in", "on", "at",
  "with", "from", "by", "about", "into", "onto", "than", "like", "only", "also", "actually",
  "etcetera", "etc", "sort", "kind", "have", "has", "had", "be", "been", "is", "are", "was", "were", "not",
]);

const COMMA_BEFORE_NEXT = new Set(["but", "which", "actually"]);
const TAG_QUESTION_PREV = new Set(["right", "yeah", "huh", "no", "okay", "ok", "what", "why", "how", "who", "where", "when"]);

function isAbbreviationAt(upToPunct) {
  return ABBREV_RE.test(upToPunct) || CAP_NO_ABBREV_RE.test(upToPunct);
}

function shouldPreserveLowerToken(token, extraLower = null) {
  const clean = String(token || "").replace(/^["'([{]+|["')\]}.,!?;:]+$/g, "");
  if (!clean) return true;
  const low = clean.toLowerCase();
  if (PRESERVE_LOWER_TOKENS.has(low)) return true;
  if (extraLower && extraLower.has(low)) return true;
  if (/^[a-z].*[A-Z]/.test(clean)) return true;
  if (/[a-z]\.[a-z]/i.test(clean)) return true;
  if (/[_/~@\\:]/.test(clean) || clean.startsWith("--") || clean.startsWith(".")) return true;
  return false;
}

function shouldKeepCapital(word) {
  if (!word) return true;
  if (KEEP_CAP_PROPER.has(word)) return true;
  if (/^[A-Z]{2,}$/.test(word)) return true;
  if (/^[A-Z][a-z]+[A-Z]/.test(word)) return true;
  return false;
}

function lowercaseSafeLeadingWord(s) {
  return String(s || "").replace(/^([A-Z][a-z']*)(?=\b)/, (w) => {
    if (shouldKeepCapital(w)) return w;
    return SAFE_LOWER_ON_JOIN.has(w.toLowerCase()) ? w[0].toLowerCase() + w.slice(1) : w;
  });
}

function capitalizeFirstProse(s, extraLower = null) {
  if (!s) return s;
  const m = s.match(/^([\s"'(\[]*)([a-z][^\s]*)/);
  if (!m) return s;
  const [, lead, firstTok] = m;
  if (shouldPreserveLowerToken(firstTok, extraLower)) return s;
  const rest = s.slice(lead.length + firstTok.length);
  if (CODE_FOLLOW_RE.test(rest)) return s;
  return lead + firstTok[0].toUpperCase() + firstTok.slice(1) + rest;
}

function isIncompleteClause(text) {
  const t = String(text || "").trim();
  if (!t) return false;
  if (!/[.!?]["')\]]*$/.test(t)) return true;
  if (/[,;:\-]$/.test(t)) return true;
  if (/\b(?:i|we|you|they|he|she|it)\s+(?:will|would|could|should|can|did|do|does)(?:\s+not)?\.$/i.test(t)) return false;
  return HOLD_TRAILING_RE.test(t);
}

function stitchChunks(chunks, opts = {}) {
  const extraLower = opts.preserveLowerWords instanceof Set ? opts.preserveLowerWords : null;
  const list = (Array.isArray(chunks) ? chunks : []).map((c) => String(c || "").trim()).filter(Boolean);
  if (list.length === 0) return "";
  if (list.length === 1) return list[0];

  let out = list[0];
  for (let i = 1; i < list.length; i++) {
    let next = list[i];
    if (!next) continue;

    if (!/[.!?]["')\]]*$/.test(out)) {
      if (!/[:;,]$/.test(out) && UNPUNCTUATED_CONTINUATION_END_RE.test(out)) {
        out = `${out} ${lowercaseSafeLeadingWord(next)}`;
      } else {
        out = `${out} ${next}`;
      }
      continue;
    }

    const firstNextTok = next.split(/\s+/)[0] || "";
    if (/^[a-z]/.test(next) && !isAbbreviationAt(out.slice(0, -1)) && !shouldPreserveLowerToken(firstNextTok, extraLower)) {
      const lastPunct = out[out.length - 1];
      const prevWord = out.slice(0, -1).trim().split(/\s+/).pop()?.toLowerCase().replace(/[^a-z']/g, "") || "";
      if (lastPunct === "?" && !TAG_QUESTION_PREV.has(prevWord)) {
        out = out.slice(0, -1);
        if (/^[^.!?]+\./.test(next)) next = next.replace(/^([^.!?]+)\./, "$1?");
        else if (!/[.!?]/.test(next)) next = `${next}?`;
        out = `${out} ${next}`;
        continue;
      }
      if (lastPunct === ".") {
        out = `${out.slice(0, -1)} ${next}`;
        continue;
      }
    }

    if (STRICT_DANGLING_END_RE.test(out) && !isAbbreviationAt(out.slice(0, -1))) {
      out = `${out.slice(0, -1)} ${lowercaseSafeLeadingWord(next)}`;
      continue;
    }

    if (
      out.endsWith(".") &&
      !isAbbreviationAt(out.slice(0, -1)) &&
      /^(?:Where|Which)\s+(?!(?:is|are|was|were|do|does|did|can|could|should|would|will)\b)/i.test(next) &&
      /^[^.!?]+\./.test(next)
    ) {
      out = `${out.slice(0, -1)}, ${lowercaseSafeLeadingWord(next)}`;
      continue;
    }

    out = `${out} ${next}`;
  }
  return out.trim();
}

function repairPausePunctuationAndCasing(text, opts = {}) {
  const capitalizeStart = opts.capitalizeStart !== false;
  const extraLower = opts.preserveLowerWords instanceof Set ? opts.preserveLowerWords : null;
  let out = String(text || "").trim();
  if (!out) return out;

  out = out.replace(
    /,\s*(and|or|but|so|because|while|although|if|whether|where|when|which)\.\s+([A-Z][A-Za-z']*)\b/g,
    (_, conj, nextWord) =>
      `, ${conj} ${shouldKeepCapital(nextWord) || !SAFE_LOWER_ON_JOIN.has(nextWord.toLowerCase()) ? nextWord : nextWord[0].toLowerCase() + nextWord.slice(1)}`,
  );

  out = out.replace(
    /(?<![A-Za-z0-9'’)-])([A-Za-z0-9'’)-]+)\?\s+([a-z][a-z'’-]*(?:\.[a-z]+)*)(?![A-Za-z0-9'’-])([^.!?]*)(\.(\s+)([a-z][a-z'’-]*(?:\.[a-z]+)*)|\.)?/g,
    (match, prevRaw, nextWord, rest, _tailPunct, tailSpace, afterWord) => {
      const prevLow = prevRaw.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9'-]+$/g, "");
      const nextLow = nextWord.toLowerCase();
      if (TAG_QUESTION_PREV.has(prevLow) || !PAUSE_NEXT_CONTINUATION.has(nextLow) || shouldPreserveLowerToken(nextWord, extraLower)) {
        return match;
      }
      if (afterWord) {
        const capAfter = shouldPreserveLowerToken(afterWord, extraLower) ? afterWord : afterWord[0].toUpperCase() + afterWord.slice(1);
        return `${prevRaw} ${nextWord}${rest}?${tailSpace}${capAfter}`;
      }
      return `${prevRaw} ${nextWord}${rest}?`;
    },
  );

  const RE_PUNCT_LOWER = /(?<![A-Za-z0-9'’)-])([A-Za-z0-9'’)-]+)([.?])\s+([a-z][a-z'’-]*(?:\.[a-z]+)*)(?![A-Za-z0-9'’-])/g;
  for (let pass = 0; pass < 4; pass++) {
    const beforePass = out;
    out = out.replace(RE_PUNCT_LOWER, (match, prevRaw, punct, nextWord, offset, str) => {
      const upToPunct = str.slice(Math.max(0, offset - 24), offset + prevRaw.length);
      if (punct === "." && isAbbreviationAt(upToPunct)) return match;
      if (shouldPreserveLowerToken(nextWord, extraLower)) return match;

      const prevLow = prevRaw.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9'-]+$/g, "");
      const nextLow = nextWord.toLowerCase();
      const afterNext = str.slice(offset + match.length, offset + match.length + 24);

      if (punct === "?") return `${prevRaw}? ${nextWord[0].toUpperCase()}${nextWord.slice(1)}`;

      const isYouKnow = nextLow === "you" && /^\s+know\b/i.test(afterNext);
      const isLyAdverb = nextLow.length >= 5 && nextLow.endsWith("ly");

      if (PAUSE_PREV_DANGLING.has(prevLow) || PAUSE_NEXT_CONTINUATION.has(nextLow) || isYouKnow || isLyAdverb) {
        return COMMA_BEFORE_NEXT.has(nextLow) || isYouKnow ? `${prevRaw}, ${nextWord}` : `${prevRaw} ${nextWord}`;
      }

      return `${prevRaw}. ${nextWord[0].toUpperCase()}${nextWord.slice(1)}`;
    });
    if (out === beforePass) break;
  }

  out = out.replace(/!\s+([a-z][^\s]*)/g, (match, nextTok) =>
    shouldPreserveLowerToken(nextTok, extraLower) ? match : `! ${nextTok[0].toUpperCase()}${nextTok.slice(1)}`,
  );

  if (capitalizeStart) out = capitalizeFirstProse(out, extraLower);
  return out;
}

module.exports = {
  isIncompleteClause,
  stitchChunks,
  repairPausePunctuationAndCasing,
  capitalizeFirstProse,
  shouldPreserveLowerToken,
  PAUSE_PREV_DANGLING,
};
