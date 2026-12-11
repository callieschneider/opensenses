// Unit definitions and currency/digit helpers for offline OpenSenses dictation ITN.
const {
  ONES,
  TEENS,
  TENS,
  DIGIT_WORDS,
  parseSpokenNumber,
  formatWithCommas,
  formatBareNumber,
  classifyFieldContext,
} = require("./itn-numbers");

const W_ONE = "(?:zero|one|two|three|four|five|six|seven|eight|nine)";
const W_TEEN = "(?:ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen)";
const W_TEN = "(?:twenty|thirty|forty|fourty|fifty|sixty|seventy|eighty|ninety)";
const W_SCALE = "(?:hundred|thousand|million|billion|trillion)";
const W_DIGIT = "(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)";
const W_SUB100 = `(?:${W_TEN}(?:[\\s-]+${W_ONE})?|${W_TEEN}|${W_ONE})`;
const W_ANY_NUM = `(?:${W_SUB100}|\\d+(?:,\\d{3})*(?:\\.\\d+)?)`;

const W_SCALE_TAIL = `(?:[\\s-]+${W_SCALE}(?:(?:\\s+and\\s+|[\\s-]+)${W_SUB100})?){0,9}`;
const W_DEC_TAIL = `(?:\\s+point\\s+(?:${W_DIGIT}|${W_TEEN}|${W_TEN}|\\d+)(?:\\s+(?:${W_DIGIT}|\\d+)){0,8}(?:\\s+(?:thousand|million|billion|trillion))?)?`;
const NUM_PHRASE = `(?:(?:a|an)\\s+${W_SCALE}(?:(?:\\s+and\\s+|[\\s-]+)${W_SUB100})?${W_SCALE_TAIL}|${W_ANY_NUM}${W_SCALE_TAIL}${W_DEC_TAIL})`;

const UNIT_SPECS = [
  { re: "degrees?\\s+fahrenheit", abbr: "°F", noSpace: true },
  { re: "degrees?\\s+celsius", abbr: "°C", noSpace: true },
  { re: "degrees?", abbr: "°", noSpace: true },
  { re: "petabytes?", abbr: "PB" },
  { re: "terabytes?", abbr: "TB" },
  { re: "gigabytes?", abbr: "GB" },
  { re: "megabytes?", abbr: "MB" },
  { re: "kilobytes?", abbr: "KB" },
  { re: "gigahertz", abbr: "GHz" },
  { re: "megahertz", abbr: "MHz" },
  { re: "kilohertz", abbr: "kHz" },
  { re: "hertz", abbr: "Hz" },
  { re: "millimeters?", abbr: "mm" },
  { re: "centimeters?", abbr: "cm" },
  { re: "kilometers?", abbr: "km" },
  { re: "meters?", abbr: "m" },
  { re: "inches?", abbr: "in" },
  { re: "inch", abbr: "in" },
  { re: "feet", abbr: "ft" },
  { re: "miles?\\s+per\\s+hour", abbr: "mph" },
  { re: "miles?", abbr: "mi" },
  { re: "pixels?", abbr: "px" },
  { re: "milligrams?", abbr: "mg" },
  { re: "kilograms?", abbr: "kg" },
  { re: "grams?", abbr: "g" },
  { re: "ounces?", abbr: "oz" },
  { re: "pounds?", abbr: "lb" },
  { re: "milliliters?", abbr: "mL" },
  { re: "liters?", abbr: "L" },
  { re: "gallons?", abbr: "gal" },
  { re: "kilowatts?", abbr: "kW" },
  { re: "milliwatts?", abbr: "mW" },
  { re: "watts?", abbr: "W" },
  { re: "millivolts?", abbr: "mV" },
  { re: "volts?", abbr: "V" },
  { re: "milliamps?", abbr: "mA" },
  { re: "amps?|amperes?", abbr: "A" },
  { re: "ohms?", abbr: "Ω" },
  { re: "frames?\\s+per\\s+second", abbr: "fps" },
  { re: "dots?\\s+per\\s+inch", abbr: "dpi" },
  { re: "words?\\s+per\\s+minute", abbr: "WPM" },
  { re: "microseconds?", abbr: "µs" },
  { re: "milliseconds?", abbr: "ms" },
  { re: "seconds?", abbr: "sec", guardSmallOne: true },
  { re: "minutes?", abbr: "min", guardSmallOne: true },
  { re: "hours?", abbr: "hr", guardSmallOne: true },
];

const UNIT_ALT = UNIT_SPECS.map((u) => u.re).join("|");
const UNIT_STRIP_RE = new RegExp(`\\s+(?:percent|${UNIT_ALT}|dollars?|bucks?|cents?|grand)\\s*$`, "i");

function lookupUnit(unitRaw) {
  const low = String(unitRaw || "").toLowerCase().replace(/\s+/g, " ").trim();
  for (const spec of UNIT_SPECS) {
    if (new RegExp(`^(?:${spec.re})$`, "i").test(low)) return spec;
  }
  return null;
}

function formatParsedForProse(parsed, { allowShortScale = false } = {}) {
  if (!parsed) return null;
  if (parsed.isDigitRun && parsed.digitString) return parsed.digitString;
  if (parsed.postDecimalScale) {
    const base = `${parsed.negative && parsed.intValue === 0 ? "-" : ""}${parsed.intValue}.${parsed.decimals}`;
    if (allowShortScale) {
      const short = { thousand: "K", million: "M", billion: "B", trillion: "T" }[parsed.postDecimalScale];
      if (short) return `${base}${short}`;
    }
    return `${base} ${parsed.postDecimalScale}`;
  }
  if (allowShortScale && parsed.scaleWord && Math.abs(parsed.value) >= 1_000_000) {
    const divMap = { million: [1_000_000, "M"], billion: [1_000_000_000, "B"], trillion: [1_000_000_000_000, "T"] };
    const entry = divMap[parsed.scaleWord];
    if (entry && Math.abs(parsed.value) % entry[0] === 0) return `${parsed.value / entry[0]}${entry[1]}`;
  }
  if (parsed.isDecimal) {
    const sign = parsed.negative && parsed.intValue === 0 ? "-" : "";
    return `${sign}${formatWithCommas(parsed.intValue)}.${parsed.decimals}`;
  }
  if (!allowShortScale && parsed.scaleWord && Math.abs(parsed.value) >= 1_000_000) {
    const divMap = { million: 1_000_000, billion: 1_000_000_000, trillion: 1_000_000_000_000 };
    const div = divMap[parsed.scaleWord];
    if (div && Math.abs(parsed.value) % div === 0) return `${parsed.value / div} ${parsed.scaleWord}`;
  }
  return formatWithCommas(parsed.value);
}

function formatDollarAmount(parsed) {
  if (!parsed) return null;
  const formatted = formatParsedForProse(parsed, { allowShortScale: true });
  if (!formatted) return null;
  return formatted.startsWith("-") ? `-$${formatted.slice(1)}` : `$${formatted}`;
}

function parseDigitSequence(text) {
  const cleaned = String(text || "").trim().replace(/[.?!]+$/, "").trim();
  if (!cleaned) return null;
  const rawTokens = cleaned.toLowerCase().replace(/,/g, " ").replace(/([a-z])-([a-z])/g, "$1 $2").split(/\s+/).filter(Boolean);
  if (!rawTokens.length) return null;

  let out = "";
  let realDigitCount = 0;
  let i = 0;
  while (i < rawTokens.length) {
    const w = rawTokens[i];
    if ((w === "double" || w === "triple") && i + 1 < rawTokens.length) {
      const next = rawTokens[i + 1];
      const d = /^\d$/.test(next) ? next : Object.prototype.hasOwnProperty.call(DIGIT_WORDS, next) ? String(DIGIT_WORDS[next]) : null;
      if (d !== null) {
        const rep = w === "double" ? 2 : 3;
        out += d.repeat(rep);
        realDigitCount += rep;
        i += 2;
        continue;
      }
    }
    if (w === "dash" || w === "hyphen" || w === "-") {
      if (!out || out.endsWith("-")) return null;
      out += "-";
      i++;
      continue;
    }
    if (/^\d+(?:-\d+)*$/.test(w)) {
      out += w;
      realDigitCount += w.replace(/-/g, "").length;
      i++;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(DIGIT_WORDS, w)) {
      out += String(DIGIT_WORDS[w]);
      if (Object.prototype.hasOwnProperty.call(ONES, w)) realDigitCount++;
      i++;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(TEENS, w)) {
      out += String(TEENS[w]);
      realDigitCount += 2;
      i++;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(TENS, w)) {
      let val = TENS[w];
      if (i + 1 < rawTokens.length && Object.prototype.hasOwnProperty.call(ONES, rawTokens[i + 1]) && ONES[rawTokens[i + 1]] > 0) {
        val += ONES[rawTokens[i + 1]];
        i += 2;
      } else {
        i++;
      }
      out += String(val);
      realDigitCount += 2;
      continue;
    }
    return null;
  }
  return out && !out.endsWith("-") && realDigitCount > 0 ? out : null;
}

function parseNumericFieldUtterance(rawText) {
  let s = String(rawText || "").trim().replace(/[.?!]+$/, "").trim();
  if (!s) return null;

  const bareLit = s.replace(/^\$/, "").replace(/%$/, "").replace(/,/g, "").trim();
  if (/^[+-]?\d+(?:\.\d+)?$/.test(bareLit)) return bareLit;

  const dcRe = new RegExp(`^(a|an|one|${NUM_PHRASE})\\s+dollars?(?:[?.!,]?\\s+)(?:and\\s+)?(${NUM_PHRASE})\\s+cents?$`, "i");
  const dc = s.match(dcRe);
  if (dc) {
    const dParsed = /^(?:a|an)$/i.test(dc[1]) ? { value: 1 } : parseSpokenNumber(dc[1], { allowLeadingA: true });
    const cParsed = parseSpokenNumber(dc[2]);
    if (dParsed && cParsed && cParsed.value >= 0 && cParsed.value < 100 && Number.isInteger(cParsed.value)) {
      return `${Math.trunc(dParsed.value)}.${String(cParsed.value).padStart(2, "0")}`;
    }
  }

  const centsOnly = s.match(new RegExp(`^(${NUM_PHRASE})\\s+cents?$`, "i"));
  if (centsOnly) {
    const cParsed = parseSpokenNumber(centsOnly[1]);
    if (cParsed && cParsed.value >= 0 && cParsed.value < 100 && Number.isInteger(cParsed.value)) {
      return `0.${String(cParsed.value).padStart(2, "0")}`;
    }
  }

  const stripped = s.replace(UNIT_STRIP_RE, "").replace(/^\$/, "").trim();
  if (!stripped) return null;
  if (/^(?:a|an)$/i.test(stripped) && /\bdollars?\b/i.test(s)) return "1";

  const parsed = parseSpokenNumber(stripped, { allowLeadingA: true, allowBareDigitString: true });
  if (parsed) {
    if (/\bgrand\s*$/i.test(s) && !parsed.hasScale) return String(parsed.value * 1000);
    return formatBareNumber(parsed);
  }
  return null;
}

module.exports = {
  W_ONE,
  W_TEEN,
  W_TEN,
  W_SCALE,
  W_DIGIT,
  W_ANY_NUM,
  NUM_PHRASE,
  UNIT_SPECS,
  UNIT_ALT,
  lookupUnit,
  formatParsedForProse,
  formatDollarAmount,
  parseDigitSequence,
  parseNumericFieldUtterance,
  classifyFieldContext,
};
