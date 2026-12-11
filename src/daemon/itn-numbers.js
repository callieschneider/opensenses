// Spoken English number parser and macOS Accessibility focused-field classifier.
// Pure, zero-dependency local module (runs 100% offline in <1ms).

const ONES = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
};

const TEENS = {
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
};

const TENS = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fourty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};

const SCALES = {
  hundred: 100,
  thousand: 1_000,
  million: 1_000_000,
  billion: 1_000_000_000,
  trillion: 1_000_000_000_000,
};

const DIGIT_WORDS = { ...ONES, oh: 0, o: 0 };

function splitNumberPhrase(phrase) {
  return String(phrase || "")
    .toLowerCase()
    .replace(/-/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function parseCardinalTokens(tokens, allowLeadingA) {
  if (!tokens.length) return null;
  let total = 0;
  let current = 0;
  let hasNumber = false;
  let hasScale = false;
  let scaleWord = null;
  let lastKind = "start";

  for (let i = 0; i < tokens.length; i++) {
    const w = tokens[i];
    if (w === "and") {
      // Only allow "and" directly after a scale word so ranges ("between five and ten") never sum.
      if (!hasNumber || (lastKind !== "hundred" && lastKind !== "bigScale") || i === tokens.length - 1) return null;
      lastKind = "and";
      continue;
    }
    if (w === "a" || w === "an") {
      if (!allowLeadingA || i !== 0 || tokens.length < 2) return null;
      if (!SCALES[tokens[1]]) return null;
      current = 1;
      hasNumber = true;
      lastKind = "a";
      continue;
    }
    if (/^\d+(?:,\d{3})*(?:\.\d+)?$/.test(w)) {
      if (hasNumber && lastKind !== "bigScale") return null;
      current += Number(w.replace(/,/g, ""));
      hasNumber = true;
      lastKind = "num";
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(ONES, w)) {
      if (lastKind === "ones" || lastKind === "teens" || lastKind === "num") return null;
      current += ONES[w];
      hasNumber = true;
      lastKind = "ones";
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(TEENS, w)) {
      if (lastKind === "ones" || lastKind === "teens" || lastKind === "tens" || lastKind === "num") return null;
      current += TEENS[w];
      hasNumber = true;
      lastKind = "teens";
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(TENS, w)) {
      if (lastKind === "ones" || lastKind === "teens" || lastKind === "tens" || lastKind === "num") return null;
      current += TENS[w];
      hasNumber = true;
      lastKind = "tens";
      continue;
    }
    if (w === "hundred") {
      if (lastKind === "hundred" || lastKind === "and") return null;
      if (!hasNumber) {
        if (!allowLeadingA) return null;
        current = 100;
      } else {
        if (current === 0 || current >= 100) return null;
        current *= 100;
      }
      hasNumber = true;
      hasScale = true;
      scaleWord = scaleWord || "hundred";
      lastKind = "hundred";
      continue;
    }
    if (SCALES[w] && SCALES[w] >= 1000) {
      if (lastKind === "and" || lastKind === "bigScale") return null;
      if (!hasNumber) {
        if (!allowLeadingA) return null;
        current = 1;
      }
      if (current === 0) return null;
      total += current * SCALES[w];
      current = 0;
      hasNumber = true;
      hasScale = true;
      scaleWord = w;
      lastKind = "bigScale";
      continue;
    }
    return null;
  }

  if (!hasNumber || lastKind === "and" || lastKind === "a") return null;
  return { value: total + current, hasScale, scaleWord };
}

function parseSpokenNumber(rawPhrase, { allowLeadingA = false, allowBareDigitString = false } = {}) {
  const raw = String(rawPhrase || "").trim();
  if (!raw) return null;

  if (/^[+-]?\d+(?:,\d{3})*(?:\.\d+)?$/.test(raw)) {
    const clean = raw.replace(/,/g, "");
    const value = Number(clean);
    if (!Number.isFinite(value)) return null;
    const decPart = clean.includes(".") ? clean.split(".")[1] : "";
    return {
      value,
      intValue: Math.trunc(value),
      isDecimal: clean.includes("."),
      decimals: decPart,
      hasScale: false,
      scaleWord: null,
      postDecimalScale: null,
      negative: value < 0,
      wordCount: 1,
      isDigitRun: false,
    };
  }

  const numScaleMatch = raw.match(/^([+-]?\d+(?:,\d{3})*)\.(\d+)\s+(thousand|million|billion|trillion)$/i);
  if (numScaleMatch) {
    const intVal = Number(numScaleMatch[1].replace(/,/g, ""));
    const decStr = numScaleMatch[2];
    const scaleW = numScaleMatch[3].toLowerCase();
    const neg = intVal < 0 || numScaleMatch[1].startsWith("-");
    const absNum = Number(`${Math.abs(intVal)}.${decStr}`);
    const value = (neg ? -1 : 1) * absNum * SCALES[scaleW];
    if (Number.isFinite(value)) {
      return {
        value,
        intValue: intVal,
        isDecimal: true,
        decimals: decStr,
        hasScale: true,
        scaleWord: scaleW,
        postDecimalScale: scaleW,
        negative: neg,
        wordCount: 2,
        isDigitRun: false,
      };
    }
  }

  const tokens = splitNumberPhrase(raw);
  if (!tokens.length) return null;

  let negative = false;
  let idx = 0;
  if (tokens[0] === "negative" || tokens[0] === "minus") {
    negative = true;
    idx = 1;
    if (idx >= tokens.length) return null;
  }

  const pointIdx = tokens.indexOf("point", idx);
  const intTokens = pointIdx === -1 ? tokens.slice(idx) : tokens.slice(idx, pointIdx);
  const fracTokens = pointIdx === -1 ? [] : tokens.slice(pointIdx + 1);

  let postDecimalScale = null;
  if (fracTokens.length >= 2 && SCALES[fracTokens[fracTokens.length - 1]] >= 1000) {
    postDecimalScale = fracTokens.pop();
  }

  let decStr = "";
  if (pointIdx !== -1) {
    if (!fracTokens.length) return null;
    for (const ft of fracTokens) {
      if (/^\d+$/.test(ft)) decStr += ft;
      else if (Object.prototype.hasOwnProperty.call(DIGIT_WORDS, ft)) decStr += String(DIGIT_WORDS[ft]);
      else if (Object.prototype.hasOwnProperty.call(TEENS, ft)) decStr += String(TEENS[ft]);
      else if (Object.prototype.hasOwnProperty.call(TENS, ft)) decStr += String(TENS[ft]);
      else return null;
    }
  }

  let intValue = 0;
  let hasScale = Boolean(postDecimalScale);
  let scaleWord = postDecimalScale;

  if (intTokens.length === 0) {
    if (pointIdx === -1) return null;
    intValue = 0;
  } else if (intTokens.length === 1 && /^\d+(?:,\d{3})*$/.test(intTokens[0])) {
    intValue = Number(intTokens[0].replace(/,/g, ""));
  } else {
    if (
      allowBareDigitString &&
      pointIdx === -1 &&
      !negative &&
      intTokens.length >= 2 &&
      intTokens.every((t) => Object.prototype.hasOwnProperty.call(DIGIT_WORDS, t) || /^\d$/.test(t)) &&
      intTokens.some((t) => Object.prototype.hasOwnProperty.call(ONES, t) || /^\d$/.test(t))
    ) {
      const joined = intTokens.map((t) => (/^\d$/.test(t) ? t : String(DIGIT_WORDS[t]))).join("");
      return {
        value: Number(joined),
        intValue: Number(joined),
        isDecimal: false,
        decimals: "",
        hasScale: false,
        scaleWord: null,
        postDecimalScale: null,
        negative: false,
        wordCount: tokens.length,
        isDigitRun: true,
        digitString: joined,
      };
    }
    const parsedInt = parseCardinalTokens(intTokens, allowLeadingA);
    if (!parsedInt) return null;
    intValue = parsedInt.value;
    hasScale = hasScale || parsedInt.hasScale;
    scaleWord = scaleWord || parsedInt.scaleWord;
  }

  let value = decStr ? Number(`${intValue}.${decStr}`) : intValue;
  if (postDecimalScale) value *= SCALES[postDecimalScale];
  if (negative) value = -value;
  if (!Number.isFinite(value)) return null;

  return {
    value,
    intValue: negative ? -intValue : intValue,
    isDecimal: Boolean(decStr),
    decimals: decStr,
    hasScale,
    scaleWord,
    postDecimalScale,
    negative,
    wordCount: tokens.length,
    isDigitRun: false,
  };
}

function formatWithCommas(num, decimals = "") {
  const neg = num < 0;
  const abs = Math.abs(num);
  const intPart = Math.trunc(abs).toString();
  const grouped = intPart.length >= 4 ? intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",") : intPart;
  const sign = neg ? "-" : "";
  return decimals ? `${sign}${grouped}.${decimals}` : `${sign}${grouped}`;
}

function formatBareNumber(parsed) {
  if (!parsed) return null;
  if (parsed.isDigitRun && parsed.digitString) return parsed.digitString;
  if (parsed.postDecimalScale) return String(parsed.value);
  if (parsed.isDecimal) {
    const sign = parsed.negative && parsed.intValue === 0 ? "-" : "";
    return `${sign}${parsed.intValue}.${parsed.decimals}`;
  }
  return String(parsed.value);
}

const DIGITS_FIELD_RE =
  /\b(?:phone|telephone|tel|mobile|cell|zip|zipcode|zip\s*code|postal|pin|otp|passcode|verification\s*code|auth\s*code|2fa|mfa|security\s*code|cvv|cvc|routing|account\s*number|card\s*number|tracking|ssn|ein|ext|extension)\b/i;

const NUMERIC_FIELD_RE =
  /\b(?:price|amount|budget|cost|total|subtotal|salary|wage|rate|fee|limit|cap|spend|quantity|qty|count|width|height|depth|length|diameter|radius|thickness|offset|age|year|percent|percentage|pct|discount|tax|port|dpi|fps|bpm|mm|cm|inches|degrees|angle|minimum|maximum|duration|seconds|minutes|hours|timeout|delay)\b/i;

const NUMERIC_PLACEHOLDER_RE = /^\s*(?:\$|€|£|¥)?\s*\d[\d,.\s/%-]*\s*$/;
const PROSE_ROLES = new Set(["AXTextArea", "AXWebArea", "AXScrollArea", "AXStaticText"]);
const NUMERIC_BUNDLE_IDS = new Set(["com.apple.calculator"]);

const PROSE_FIELD_RE =
  /\b(?:name|first\s*name|last\s*name|full\s*name|username|email|e-mail|subject|title|heading|summary|message|comment|note|notes|description|bio|city|state|country|street|address|company|organization|search|query|filter|url|website|link|domain|slug|tag|tags|label|password)\b/i;

function isSingleLineFieldContext(field) {
  if (!field || typeof field !== "object") return false;
  const role = String(field.role || "").trim();
  const subrole = String(field.subrole || "").trim();
  if (subrole === "AXSearchField" || PROSE_ROLES.has(role)) return false;
  const isSingle =
    role === "AXTextField" ||
    role === "AXComboBox" ||
    role === "AXCell" ||
    role === "AXIncrementor" ||
    role === "AXSlider" ||
    subrole === "AXNumberField" ||
    subrole === "AXSecureTextField";
  if (!isSingle) return false;
  // Never treat explicitly prose-labelled fields ("Name", "Subject", "Email") as numeric boxes
  const meta = [field.label, field.title, field.description, field.placeholder, field.domId].filter(Boolean).join(" ");
  if (meta && PROSE_FIELD_RE.test(meta) && !NUMERIC_FIELD_RE.test(meta) && !DIGITS_FIELD_RE.test(meta)) return false;
  return true;
}

function classifyFieldContext(field) {
  if (!field || typeof field !== "object") return "prose";
  if (field.mode === "numeric" || field.mode === "digits" || field.mode === "prose") return field.mode;
  const bundleId = String(field.bundleId || "").trim();
  const role = String(field.role || "").trim();
  const subrole = String(field.subrole || "").trim();
  const parentRole = String(field.parentRole || "").trim();
  const roleDesc = String(field.roleDescription || "").trim();

  if (NUMERIC_BUNDLE_IDS.has(bundleId)) return "numeric";
  if (subrole === "AXSearchField" || PROSE_ROLES.has(role)) return "prose";

  if (
    subrole === "AXNumberField" ||
    role === "AXIncrementor" ||
    role === "AXSlider" ||
    parentRole === "AXIncrementor" ||
    /\b(?:number\s*field|numeric|stepper|spin\s*button|incrementor)\b/i.test(roleDesc)
  ) {
    return "numeric";
  }

  if (/\b(?:telephone|phone\s*number|tel)\b/i.test(roleDesc)) return "digits";

  const isSingleLineInput =
    role === "AXTextField" || role === "AXComboBox" || role === "AXCell" || subrole === "AXSecureTextField";
  if (!isSingleLineInput) return "prose";

  const meta = [field.label, field.title, field.description, field.placeholder, field.help, field.domId]
    .filter(Boolean)
    .join(" ");
  if (DIGITS_FIELD_RE.test(meta)) return "digits";

  const placeholder = String(field.placeholder || "").trim();
  if (placeholder && NUMERIC_PLACEHOLDER_RE.test(placeholder)) return "numeric";
  if (NUMERIC_FIELD_RE.test(meta)) return "numeric";
  return "prose";
}

module.exports = {
  ONES,
  TEENS,
  TENS,
  SCALES,
  DIGIT_WORDS,
  parseSpokenNumber,
  formatWithCommas,
  formatBareNumber,
  classifyFieldContext,
  isSingleLineFieldContext,
};
