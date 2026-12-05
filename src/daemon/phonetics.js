// Compact English phonetic key and bounded Levenshtein distance shared by
// the dictation dictionary matcher and the zero-training wake-phrase matcher.

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function lettersOnly(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function phoneticKey(raw) {
  let s = String(raw || "").toLowerCase().replace(/[^a-z]/g, "");
  if (!s) return "";
  if (s.length <= 2) return s.toUpperCase();

  const hasTrailingEe = /(?:ie|ee|ey|y|i)$/.test(s) && s.length >= 4;
  s = s
    .replace(/^kn/, "n")
    .replace(/^gn/, "n")
    .replace(/^wr/, "r")
    .replace(/^ps/, "s")
    .replace(/^wh/, "w")
    .replace(/ph/g, "f")
    .replace(/gh(?=[aeiou]|$)/g, "")
    .replace(/gh/g, "g")
    .replace(/tch/g, "ch")
    .replace(/sch/g, "sk")
    .replace(/sh|ch|ti(?=[ao])|ci(?=[ao])/g, "x")
    .replace(/th/g, "t")
    .replace(/ck/g, "k")
    .replace(/qu/g, "kw")
    .replace(/c(?=[eiy])/g, "s")
    .replace(/[cq]/g, "k")
    .replace(/g(?=[eiy])/g, "j")
    .replace(/dg/g, "j")
    .replace(/x/g, "ks")
    .replace(/z/g, "s")
    .replace(/v/g, "f")
    .replace(/b/g, "p")
    .replace(/d/g, "t")
    .replace(/[aeiou]r/g, "r")
    .replace(/(.)\1+/g, "$1");

  let out = "";
  let keptFirstVowel = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const isVowel = /[aeiouy]/.test(ch);
    if (i === 0) {
      if (isVowel) {
        out += ch === "o" || ch === "u" ? "o" : "a";
        keptFirstVowel = true;
      } else {
        out += ch;
      }
      continue;
    }
    if (isVowel) {
      if (!keptFirstVowel) {
        out += ch === "o" || ch === "u" ? "o" : "e";
        keptFirstVowel = true;
      }
      continue;
    }
    if (ch === "h" || ch === "w") continue;
    out += ch;
  }
  if (hasTrailingEe && !out.endsWith("i")) out += "i";
  return out.replace(/(.)\1+/g, "$1").toUpperCase();
}

function levenshtein(a, b, maxDist = 3) {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  if (la === 0) return lb;
  if (lb === 0) return la;

  let prev = new Array(lb + 1);
  let curr = new Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;

  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const v = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      curr[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[lb];
}

module.exports = { escapeRegex, lettersOnly, phoneticKey, levenshtein };
