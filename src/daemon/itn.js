// Fast deterministic offline Inverse Text Normalization (ITN) for OpenSenses dictation.
// Pure zero-dependency local module (~0.06ms per clip, zero cloud calls).

const {
  ONES,
  parseSpokenNumber,
  formatWithCommas,
  formatBareNumber,
  classifyFieldContext,
  isSingleLineFieldContext,
} = require("./itn-numbers");
const {
  W_ONE,
  W_TEEN,
  W_TEN,
  W_SCALE,
  W_DIGIT,
  W_ANY_NUM,
  NUM_PHRASE,
  UNIT_ALT,
  lookupUnit,
  formatParsedForProse,
  formatDollarAmount,
  parseDigitSequence,
  parseNumericFieldUtterance,
} = require("./itn-helpers");

const PROSE_IDIOM_PREV = new Set(["a", "an", "the", "my", "your", "his", "her", "our", "their", "every", "each", "this", "that", "no", "any"]);
const IDIOM_MONEY_PREV = /\b(?:my|your|his|her|our|their)\s+$/i;

const RE_GLUED_DOLLAR = /(?<![A-Za-z])(?!(?:US|CA|AU|NZ|HK|SG|MX|C|A|S)\$)([A-Za-z]+)\$(\d)/g;
const RE_DOLLARS_CENTS = new RegExp(`(?<![A-Za-z0-9$.])(a|an|one|${NUM_PHRASE})\\s+dollars?(?:[?.!,]\\s*|\\s+)(?:and\\s+)?(${NUM_PHRASE})\\s+cents?\\b`, "gi");
const RE_A_DOLLAR_SHORTHAND = new RegExp(`(?<![A-Za-z0-9$.])\\b(a|an|one)\\s+dollar\\s+(${W_TEN}(?:[\\s-]+${W_ONE})?|${W_TEEN})\\b`, "gi");
const RE_COORD_DOLLARS = new RegExp(
  `(?<![A-Za-z0-9$.])(${NUM_PHRASE})((?:\\s*,\\s*(?:(?:and|or)\\s+)?|\\s+(?:and|or|to|through)\\s+)(?:${NUM_PHRASE}))+\\s+(dollars?)\\b`,
  "gi",
);
const RE_SINGLE_DOLLAR = new RegExp(`(?<![A-Za-z0-9$.])(${NUM_PHRASE})\\s+(dollars?)\\b`, "gi");
const RE_A_DOLLAR = /(?<![A-Za-z0-9$.])\b(a)\s+dollars?\b/gi;
const RE_CENTS_ONLY = new RegExp(`(?<![A-Za-z0-9$.])(${NUM_PHRASE})\\s+cents?\\b`, "gi");
const RE_MONEY_SLANG = new RegExp(`(?<![A-Za-z0-9$.])(${NUM_PHRASE})\\s+(bucks?|grand)\\b`, "gi");
const RE_PERCENT = new RegExp(`(?<![A-Za-z0-9$.])(${NUM_PHRASE})\\s+percent\\b`, "gi");
const RE_UNIT = new RegExp(`(?<![A-Za-z0-9$.])(${NUM_PHRASE})[\\s-]+(${UNIT_ALT})\\b`, "gi");
const RE_ORDINAL_FOLLOW = /^\s+(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth)\b/i;
const RE_TENS_ONLY = new RegExp(`^${W_TEN}$`, "i");
const RE_DIM = new RegExp(`(?<![A-Za-z0-9$])(${W_ANY_NUM})\\s+by\\s+(${W_ANY_NUM})\\b`, "gi");
const RE_DECIMAL = new RegExp(
  `(?<![A-Za-z0-9$.])(${W_ANY_NUM}(?:\\s+${W_SCALE})?)\\s+point\\s+((?:${W_DIGIT}|${W_TEEN}|${W_TEN}|\\d+)(?:\\s+(?:${W_DIGIT}|\\d+))*(?:\\s+(?:thousand|million|billion|trillion))?)\\b`,
  "gi",
);
const RE_VERSION_V = new RegExp(`(?<![A-Za-z0-9])(v|version)\\s+(${W_ANY_NUM}(?:\\.\\d+)?)\\b`, "gi");
const RE_LABELED_NUM = new RegExp(
  `(?<![A-Za-z0-9])(step|round|tier|pass|option|phase|level|part|question|item|port|slide|page|chapter|section|track|number)\\s+(${W_ANY_NUM})\\b`,
  "gi",
);
const RE_HTTP_ERROR = new RegExp(`(?<![A-Za-z0-9])(${NUM_PHRASE})\\s+(error|errors)\\b`, "gi");
const RE_TIME_AMPM = new RegExp(
  `(?<![A-Za-z0-9:])(${W_ONE}|ten|eleven|twelve|\\d{1,2})(?:\\s+(thirty|fifteen|forty[\\s-]+five|oh\\s+${W_ONE}))?\\s*(a\\.m\\.|p\\.m\\.|am|pm)\\b`,
  "gi",
);
const RE_TIME_PREP = new RegExp(
  `\\b(at|around|by|until|before|after|from)\\s+(${W_ONE}|ten|eleven|twelve)\\s+(thirty|fifteen|forty[\\s-]+five|oh\\s+${W_ONE})\\b`,
  "gi",
);
const RE_YEAR = new RegExp(`(?<![A-Za-z0-9])(nineteen|twenty)\\s+(${W_TEN}(?:[\\s-]+${W_ONE})?|${W_TEEN}|oh\\s+${W_ONE})\\b`, "gi");
const RE_YEAR_200X = new RegExp(`(?<![A-Za-z0-9])two\\s+thousand(?:\\s+and)?\\s+(${W_ONE})\\b`, "gi");
const RE_DECADE_FOLLOW = /^\s+(?:twenties|thirties|forties|fifties|sixties|seventies|eighties|nineties)\b/i;
const RE_ONE_WORD = new RegExp(`^${W_ONE}$`, "i");
const RE_SUB100_TENS = new RegExp(`^${W_TEN}(?:[\\s-]+${W_ONE})?$`, "i");
const RE_COUNTED_NOUN_FOLLOW = /^\s+(?:dollars?|bucks?|cents?|grand|percent|items?|books?|songs?|people|users?|files?|lines?|words?|seconds?|minutes?|hours?|days?|weeks?|months?|years?|miles?|feet|meters?|mm|cm|in|inches|pounds?|grams?|kg|gb|tb|mb)\b/i;
const RE_DIGIT_RUN = new RegExp(`(?<![A-Za-z0-9-])((?:${W_DIGIT}|\\d)(?:(?:\\s+(?:dash|hyphen)\\s+|\\s+)(?:${W_DIGIT}|\\d)){2,})(?![A-Za-z0-9-])`, "gi");
const RE_RANGE_PAIR = new RegExp(`(?<![A-Za-z0-9$])(${W_ANY_NUM})\\s+(to|through|or|out\\s+of)\\s+(${W_ANY_NUM})\\b`, "gi");
const RE_PROSE_LARGE = new RegExp(`(?<![A-Za-z0-9$])(${NUM_PHRASE})(?![A-Za-z0-9])`, "gi");
const RE_NEGATIVE_PROSE = new RegExp(`(?<![A-Za-z0-9])negative\\s+(${NUM_PHRASE})\\b`, "gi");

function parseClockMinutes(raw) {
  if (!raw) return null;
  const s = raw.toLowerCase().replace(/-/g, " ").replace(/\s+/g, " ").trim();
  if (s === "thirty") return "30";
  if (s === "fifteen") return "15";
  if (s === "forty five") return "45";
  const oh = s.match(/^oh\s+(\w+)$/);
  if (oh && Object.prototype.hasOwnProperty.call(ONES, oh[1])) return `0${ONES[oh[1]]}`;
  return null;
}

function formatProseNumbers(rawText) {
  let out = String(rawText || "");
  if (!out.trim()) return out;

  out = out.replace(RE_GLUED_DOLLAR, "$1 $$$2");

  if (/\bdollars?\b/i.test(out)) {
    out = out.replace(RE_DOLLARS_CENTS, (match, dRaw, cRaw) => {
      const dParsed = /^(?:a|an)$/i.test(dRaw) ? { value: 1 } : parseSpokenNumber(dRaw, { allowLeadingA: true });
      const cParsed = parseSpokenNumber(cRaw);
      if (!dParsed || !cParsed || !Number.isInteger(cParsed.value) || cParsed.value < 0 || cParsed.value >= 100) return match;
      return `$${formatWithCommas(Math.trunc(dParsed.value))}.${String(cParsed.value).padStart(2, "0")}`;
    });

    out = out.replace(RE_A_DOLLAR_SHORTHAND, (match, _dRaw, cRaw, offset, str) => {
      const after = str.slice(offset + match.length, offset + match.length + 32);
      if (/^\s+(?:times|percent|dollars?|bucks?|grand|more|less)\b/i.test(after)) return match;
      const cParsed = parseSpokenNumber(cRaw);
      if (!cParsed || !Number.isInteger(cParsed.value) || cParsed.value < 10 || cParsed.value >= 100) return match;
      return `$1.${String(cParsed.value).padStart(2, "0")}`;
    });

    out = out.replace(RE_COORD_DOLLARS, (match) => {
      const withoutUnit = match.replace(/\s+dollars?$/i, "");
      const mark = "\u0000AND\u0000";
      const protectedStr = withoutUnit.replace(
        new RegExp(`\\b(${W_SCALE})\\s+and\\s+(${W_TEN}(?:[\\s-]+${W_ONE})?|${W_TEEN}|${W_ONE})\\b`, "gi"),
        `$1 ${mark} $2`,
      );
      const parts = protectedStr.split(/(\s*,\s*(?:(?:and|or)\s+)?|\s+(?:and|or|to|through)\s+)/i);
      if (parts.length < 3) return match;
      const rebuilt = [];
      let numCount = 0;
      for (let i = 0; i < parts.length; i++) {
        if (i % 2 === 1) {
          rebuilt.push(parts[i]);
          continue;
        }
        const p = parseSpokenNumber(parts[i].replaceAll(mark, "and"), { allowLeadingA: true });
        const fmt = formatDollarAmount(p);
        if (!fmt) return match;
        numCount++;
        rebuilt.push(fmt);
      }
      return numCount >= 2 ? rebuilt.join("") : match;
    });

    out = out.replace(RE_SINGLE_DOLLAR, (match, numRaw, unitWord, offset, str) => {
      const prevWord = str.slice(Math.max(0, offset - 20), offset).trim().split(/\s+/).pop()?.toLowerCase() || "";
      if (RE_ONE_WORD.test(prevWord) && RE_SUB100_TENS.test(numRaw.trim())) return match;
      const leadingA = /^(?:a|an)\s+/i.test(numRaw);
      const p = parseSpokenNumber(numRaw, { allowLeadingA: true });
      const fmt = formatDollarAmount(p);
      if (!fmt) return match;
      return leadingA && unitWord.toLowerCase() === "dollar" ? `a ${fmt}` : fmt;
    });

    out = out.replace(RE_A_DOLLAR, (match, _a, offset, str) =>
      /^\s+sign\b/i.test(str.slice(offset + match.length, offset + match.length + 16)) ? match : "$1",
    );
  }

  if (/\bcents?\b/i.test(out)) {
    out = out.replace(RE_CENTS_ONLY, (match, numRaw, offset, str) => {
      const before = str.slice(Math.max(0, offset - 20), offset);
      if (/^two$/i.test(numRaw.trim()) && IDIOM_MONEY_PREV.test(before)) return match;
      const p = parseSpokenNumber(numRaw);
      if (!p || !Number.isInteger(p.value) || p.value <= 0 || p.value >= 100) return match;
      return `$0.${String(p.value).padStart(2, "0")}`;
    });
  }

  if (/\b(?:bucks?|grand)\b/i.test(out)) {
    out = out.replace(RE_MONEY_SLANG, (match, numRaw, slang) => {
      const fmt = formatParsedForProse(parseSpokenNumber(numRaw, { allowLeadingA: true }));
      return fmt ? `${fmt} ${slang.toLowerCase()}` : match;
    });
  }

  if (/\bpercent\b/i.test(out)) {
    out = out.replace(RE_PERCENT, (match, numRaw) => {
      const fmt = formatParsedForProse(parseSpokenNumber(numRaw, { allowLeadingA: true }));
      return fmt ? `${fmt}%` : match;
    });
  }

  out = out.replace(RE_UNIT, (match, numRaw, unitRaw, offset, str) => {
    const spec = lookupUnit(unitRaw);
    if (!spec) return match;
    const trimmedNum = numRaw.trim().toLowerCase();
    const unitLow = unitRaw.trim().toLowerCase();
    const after = str.slice(offset + match.length, offset + match.length + 32);
    if (spec.guardSmallOne && (trimmedNum === "one" || trimmedNum === "a" || trimmedNum === "an")) return match;
    if (unitLow === "second" && (RE_TENS_ONLY.test(trimmedNum) || /^\s+of\b/i.test(after))) return match;
    if (spec.abbr === "min" && /^\s+of\s+fame\b/i.test(after)) return match;
    if (spec.abbr === "in" && /^[A-Z]/.test(unitRaw) && /^\s+[A-Z]/.test(after)) return match;
    const prevWord = str.slice(Math.max(0, offset - 20), offset).trim().split(/\s+/).pop()?.toLowerCase() || "";
    if (spec.abbr === "ft" && trimmedNum === "one" && prevWord === "on") return match;
    const p = parseSpokenNumber(numRaw, { allowLeadingA: true });
    if (!p) return match;
    if (spec.abbr === "°" && p.value > 0 && p.value < 10 && !p.isDecimal) return match;
    if (spec.abbr === "hr" && p.value >= 100 && /\bhundred\b/i.test(trimmedNum)) return match;
    const fmt = formatParsedForProse(p);
    if (!fmt) return match;
    return spec.noSpace ? `${fmt}${spec.abbr}` : `${fmt} ${spec.abbr}`;
  });

  out = out.replace(RE_DIM, (match, aRaw, bRaw) => {
    const a = parseSpokenNumber(aRaw);
    const b = parseSpokenNumber(bRaw);
    if (!a || !b || a.value <= 0 || b.value <= 0) return match;
    if (a.value === b.value && a.value <= 2 && !/^\d/.test(aRaw)) return match;
    return `${formatBareNumber(a)}x${formatBareNumber(b)}`;
  });

  out = out.replace(RE_DECIMAL, (match, intRaw, fracRaw) => formatParsedForProse(parseSpokenNumber(`${intRaw} point ${fracRaw}`)) || match);

  out = out.replace(RE_VERSION_V, (match, prefix, numRaw) => {
    const fmt = formatBareNumber(parseSpokenNumber(numRaw));
    if (!fmt) return match;
    const tag = prefix.toLowerCase() === "version" ? (prefix[0] === "V" ? "V" : "v") : prefix;
    return `${tag}${fmt}`;
  });

  out = out.replace(RE_LABELED_NUM, (match, label, numRaw, offset, str) => {
    const p = parseSpokenNumber(numRaw);
    if (!p) return match;
    if (label.toLowerCase() === "number" && p.value === 1) {
      const prev = str.slice(Math.max(0, offset - 20), offset).trim().split(/\s+/).pop()?.toLowerCase() || "";
      if (PROSE_IDIOM_PREV.has(prev)) return match;
    }
    return `${label} ${formatBareNumber(p)}`;
  });

  out = out.replace(RE_HTTP_ERROR, (match, numRaw, errWord) => {
    const p = parseSpokenNumber(numRaw);
    return p && p.value >= 100 && p.value <= 599 ? `${Math.trunc(p.value)} ${errWord}` : match;
  });

  out = out.replace(RE_TIME_AMPM, (match, hrRaw, minRaw, ampm) => {
    const hr = parseSpokenNumber(hrRaw);
    if (!hr || hr.value < 1 || hr.value > 12) return match;
    const mins = parseClockMinutes(minRaw);
    const suffix = ampm.toLowerCase().startsWith("a") ? "AM" : "PM";
    return mins ? `${hr.value}:${mins} ${suffix}` : `${hr.value} ${suffix}`;
  });

  out = out.replace(RE_TIME_PREP, (match, prep, hrRaw, minRaw) => {
    const hr = parseSpokenNumber(hrRaw);
    const mins = parseClockMinutes(minRaw);
    return hr && mins && hr.value >= 1 && hr.value <= 12 ? `${prep} ${hr.value}:${mins}` : match;
  });

  out = out.replace(RE_YEAR, (match, century, tailRaw, offset, str) => {
    if (
      /^\s+vision\b/i.test(str.slice(offset + match.length, offset + match.length + 16)) &&
      /^twenty$/i.test(century) &&
      /^twenty$/i.test(tailRaw.trim())
    )
      return "20/20";
    const cLow = century.toLowerCase();
    const tail = tailRaw.toLowerCase().replace(/-/g, " ").replace(/\s+/g, " ").trim();
    let yy = null;
    const oh = tail.match(/^oh\s+(\w+)$/);
    if (oh && Object.prototype.hasOwnProperty.call(ONES, oh[1]) && ONES[oh[1]] > 0) yy = `0${ONES[oh[1]]}`;
    else {
      const p = parseSpokenNumber(tail);
      if (p && Number.isInteger(p.value) && p.value >= 10 && p.value <= 99 && !(cLow === "twenty" && p.value > 39)) yy = String(p.value);
    }
    return yy ? `${cLow === "nineteen" ? "19" : "20"}${yy}` : match;
  });

  out = out.replace(RE_YEAR_200X, (match, onesWord, offset, str) => {
    const after = str.slice(offset + match.length, offset + match.length + 32);
    if (RE_COUNTED_NOUN_FOLLOW.test(after)) return match;
    const d = ONES[onesWord.toLowerCase()];
    return typeof d === "number" && d > 0 ? `200${d}` : match;
  });

  out = out.replace(RE_DIGIT_RUN, (match) => {
    const seq = parseDigitSequence(match);
    if (!seq) return match;
    const rawTokens = match.toLowerCase().split(/\s+/).filter((t) => t !== "dash" && t !== "hyphen");
    const realOnes = rawTokens.filter((t) => Object.prototype.hasOwnProperty.call(ONES, t) || /^\d$/.test(t)).length;
    return realOnes >= 2 && seq.replace(/-/g, "").length >= 3 ? seq : match;
  });

  out = out.replace(RE_RANGE_PAIR, (match, aRaw, sep, bRaw) => {
    const aIsDigits = /^\d+(?:,\d{3})*(?:\.\d+)?$/.test(aRaw.trim());
    const bIsDigits = /^\d+(?:,\d{3})*(?:\.\d+)?$/.test(bRaw.trim());
    if (aIsDigits && bIsDigits) return match;
    const a = parseSpokenNumber(aRaw);
    const b = parseSpokenNumber(bRaw);
    if (!a || !b || (a.value < 10 && b.value < 10)) return match;
    return `${aIsDigits ? aRaw.trim() : formatParsedForProse(a)} ${sep} ${bIsDigits ? bRaw.trim() : formatParsedForProse(b)}`;
  });

  out = out.replace(RE_NEGATIVE_PROSE, (match, numRaw) => {
    const fmt = formatParsedForProse(parseSpokenNumber(numRaw));
    return fmt ? `-${fmt}` : match;
  });

  out = out.replace(RE_PROSE_LARGE, (match, numRaw, offset, str) => {
    const trimmed = numRaw.trim();
    if (/^\d+(?:,\d{3})*(?:\.\d+)?$/.test(trimmed)) return match;
    const low = trimmed.toLowerCase();
    const after = str.slice(offset + match.length, offset + match.length + 32);
    const prevWord = str.slice(Math.max(0, offset - 20), offset).trim().split(/\s+/).pop()?.toLowerCase() || "";
    // Guard spoken "<one..nine> <tens>" pairs ("three thirty", "seven forty five") and decade plurals ("nineteen eighties")
    if (RE_ONE_WORD.test(prevWord) && RE_SUB100_TENS.test(low)) return match;
    if (RE_DECADE_FOLLOW.test(after)) return match;
    if (RE_TENS_ONLY.test(low) && RE_ORDINAL_FOLLOW.test(after)) return match;
    if (/^\s+minutes\s+of\s+fame\b/i.test(after)) return match;
    if (/\bhundred\b/i.test(low) && /^\s+hours\b/i.test(after)) return match;
    if (/^(?:a|an)\s+(?:thousand|million|billion)\b/i.test(low) && /^\s+times\b/i.test(after)) return match;
    if (/^(?:a|an)\s+million\b/i.test(low) && /\bin\s+$/i.test(str.slice(Math.max(0, offset - 6), offset))) return match;
    const p = parseSpokenNumber(trimmed, { allowLeadingA: false });
    if (!p || (p.value >= 0 && p.value < 10 && !p.isDecimal && !p.hasScale)) return match;
    return formatParsedForProse(p) || match;
  });

  return out;
}

function formatDictationNumbers(rawText, opts = {}) {
  const input = String(rawText || "").trim();
  const fieldMode = opts.fieldMode || classifyFieldContext(opts.fieldContext);
  if (!input || opts.enabled === false) {
    return { text: input, changed: false, suppressTrailingSpace: false, fieldMode };
  }

  if (fieldMode === "numeric") {
    const num = parseNumericFieldUtterance(input);
    if (num !== null) return { text: num, changed: num !== input, suppressTrailingSpace: true, fieldMode };
  }

  if (fieldMode === "digits") {
    const seq = parseDigitSequence(input);
    if (seq !== null) return { text: seq, changed: seq !== input, suppressTrailingSpace: true, fieldMode };
  }

  if (isSingleLineFieldContext(opts.fieldContext)) {
    const strippedTrail = input.replace(/[.?!]+$/, "").trim();
    if (strippedTrail && !/[$,]/.test(strippedTrail) && !/\b(?:dollars?|cents?|bucks?|grand|percent)\b/i.test(strippedTrail)) {
      const bareNum = parseSpokenNumber(strippedTrail, { allowLeadingA: false, allowBareDigitString: true });
      if (bareNum) {
        const fmt = formatBareNumber(bareNum);
        if (fmt !== null) return { text: fmt, changed: fmt !== input, suppressTrailingSpace: true, fieldMode };
      }
      const bareCode = parseDigitSequence(strippedTrail);
      if (bareCode && bareCode.replace(/-/g, "").length >= 3) {
        const rawToks = strippedTrail.toLowerCase().split(/\s+/).filter((t) => t !== "dash" && t !== "hyphen");
        const realOnes = rawToks.filter((t) => Object.prototype.hasOwnProperty.call(ONES, t) || /^\d+$/.test(t)).length;
        if (realOnes >= 2) return { text: bareCode, changed: bareCode !== input, suppressTrailingSpace: true, fieldMode };
      }
    }
  }

  const formatted = formatProseNumbers(input);
  return { text: formatted, changed: formatted !== input, suppressTrailingSpace: false, fieldMode };
}

module.exports = {
  formatDictationNumbers,
  formatProseNumbers,
  classifyFieldContext,
  isSingleLineFieldContext,
  parseSpokenNumber,
  parseDigitSequence,
  parseNumericFieldUtterance,
};
