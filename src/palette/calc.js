// Inline calculator and unit converter (shunting-yard parser, zero eval, zero deps).
const UNITS = {
  length: {
    mm: 0.001, cm: 0.01, m: 1, km: 1000, in: 0.0254, inch: 0.0254, inches: 0.0254,
    ft: 0.3048, feet: 0.3048, foot: 0.3048, yd: 0.9144, yard: 0.9144,
    mi: 1609.344, mile: 1609.344, miles: 1609.344,
  },
  mass: {
    mg: 0.001, g: 1, kg: 1000, oz: 28.3495, ounce: 28.3495,
    lb: 453.592, lbs: 453.592, pound: 453.592, pounds: 453.592,
    st: 6350.29, ton: 907184.74,
  },
  data: { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4, pb: 1024 ** 5 },
  time: {
    ms: 0.001, s: 1, sec: 1, secs: 1, second: 1, seconds: 1,
    min: 60, mins: 60, minute: 60, minutes: 60,
    h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600,
    day: 86400, days: 86400, week: 604800, weeks: 604800,
  },
  volume: {
    ml: 0.001, l: 1, floz: 0.0295735, cup: 0.236588, cups: 0.236588,
    pt: 0.473176, qt: 0.946353, gal: 3.78541, gallon: 3.78541, gallons: 3.78541,
  },
};

function unitFamily(u) {
  for (const [fam, tbl] of Object.entries(UNITS)) if (u in tbl) return fam;
  return null;
}

function convertTemp(v, from, to) {
  const c = from === "c" ? v : from === "f" ? ((v - 32) * 5) / 9 : v - 273.15;
  return to === "c" ? c : to === "f" ? (c * 9) / 5 + 32 : c + 273.15;
}

function fmt(n) {
  if (!Number.isFinite(n)) return String(n);
  const abs = Math.abs(n);
  if (abs !== 0 && (abs >= 1e12 || abs < 1e-6)) return n.toExponential(6);
  const r = Math.round(n * 1e8) / 1e8;
  return String(Number.isInteger(r) ? r : parseFloat(r.toPrecision(10)));
}

const OPS = {
  "+": [1, (a, b) => a + b],
  "-": [1, (a, b) => a - b],
  "*": [2, (a, b) => a * b],
  "/": [2, (a, b) => a / b],
  "^": [3, (a, b) => Math.pow(a, b)],
};

function tokenize(s) {
  const toks = [];
  const re = /\d[\d,]*\.?\d*|[+\-*/^()]|pi|e\b|%/gi;
  let m;
  let last = 0;
  while ((m = re.exec(s))) {
    if (s.slice(last, m.index).trim()) return null;
    last = m.index + m[0].length;
    toks.push(m[0]);
  }
  if (s.slice(last).trim()) return null;
  return toks;
}

function evaluate(expr) {
  const toks = tokenize(expr);
  if (!toks || !toks.some((t) => /\d/.test(t))) return null;
  const out = [];
  const ops = [];
  let prev = null;
  for (const t of toks) {
    if (/^\d/.test(t)) {
      out.push(parseFloat(t.replace(/,/g, "")));
      prev = "n";
      continue;
    }
    const lt = t.toLowerCase();
    if (lt === "pi") {
      out.push(Math.PI);
      prev = "n";
      continue;
    }
    if (lt === "e") {
      out.push(Math.E);
      prev = "n";
      continue;
    }
    if (t === "%") {
      if (prev !== "n" || !out.length) return null;
      out.push(out.pop() / 100);
      continue;
    }
    if (t === "(") {
      ops.push(t);
      prev = null;
      continue;
    }
    if (t === ")") {
      while (ops.length && ops[ops.length - 1] !== "(") out.push(ops.pop());
      if (!ops.length) return null;
      ops.pop();
      prev = "n";
      continue;
    }
    if (t in OPS) {
      if (t === "-" && prev !== "n") {
        ops.push("u-");
        prev = "op";
        continue;
      }
      while (
        ops.length &&
        (ops[ops.length - 1] === "u-" ||
          (ops[ops.length - 1] in OPS && (t === "^" ? OPS[ops[ops.length - 1]][0] > OPS[t][0] : OPS[ops[ops.length - 1]][0] >= OPS[t][0])))
      ) {
        out.push(ops.pop());
      }
      ops.push(t);
      prev = "op";
      continue;
    }
    return null;
  }
  while (ops.length) {
    const o = ops.pop();
    if (o === "(") return null;
    out.push(o);
  }
  const st = [];
  for (const t of out) {
    if (typeof t === "number") {
      st.push(t);
      continue;
    }
    if (t === "u-") {
      const a = st.pop();
      if (a === undefined) return null;
      st.push(-a);
      continue;
    }
    const b = st.pop();
    const a = st.pop();
    if (a === undefined || b === undefined) return null;
    st.push(OPS[t][1](a, b));
  }
  return st.length === 1 && Number.isFinite(st[0]) ? st[0] : null;
}

function calc(qRaw) {
  const q = String(qRaw || "").trim().replace(/^=\s*/, "").replace(/\s+/g, " ");
  if (!q || q.length > 120) return null;

  let m = q.match(/^(-?[\d.,]+)\s*%\s+of\s+(-?[\d.,]+)$/i);
  if (m) {
    const v = (parseFloat(m[1].replace(/,/g, "")) / 100) * parseFloat(m[2].replace(/,/g, ""));
    return { value: fmt(v), detail: q };
  }

  m = q.match(/^(-?[\d.,]+)\s*°?([a-zµ]+)\s+(?:to|in|as)\s+°?([a-zµ]+)$/i);
  if (m) {
    const v = parseFloat(m[1].replace(/,/g, ""));
    const from = m[2].toLowerCase();
    const to = m[3].toLowerCase();
    if (["c", "f", "k"].includes(from) && ["c", "f", "k"].includes(to)) {
      const t = Math.round(convertTemp(v, from, to) * 100) / 100;
      return { value: `${fmt(t)}°${to.toUpperCase()}`, detail: `${fmt(v)}°${from.toUpperCase()}` };
    }
    const fam = unitFamily(from);
    if (fam && unitFamily(to) === fam) {
      const out = (v * UNITS[fam][from]) / UNITS[fam][to];
      return { value: `${fmt(out)} ${to}`, detail: `${fmt(v)} ${from}` };
    }
    return null;
  }

  if (!/[+\-*/^%]|pi\b/i.test(q.slice(1))) return null;
  const v = evaluate(q);
  if (v === null) return null;
  return { value: fmt(v), detail: q };
}

module.exports = { calc };
