// Timestamps and number formatting, ported bit-for-bit from mqproto/timeutil.py
// and from Python's own `round()` / f-string rounding.
//
// A datetime is an integer count of microseconds since the Unix epoch. That is
// exact in a JS number (2^53 us ≈ 285 years) and it is the same quantity
// Python's `datetime` holds, so every comparison, bisect and span in the
// estimator matches the Python implementation instead of drifting at the
// millisecond boundary a JS `Date` would force.
//
// The rounding helpers look heavy for a reason: Python's `round(x, n)` and
// `f"{x:.2f}"` round the *exact binary value* of the double, half to even.
// `Math.round(x * 1e6) / 1e6` does not, and on a 169,714,861.458333 number the
// difference is visible in the last digit. `decRound()` therefore decomposes
// the double into mantissa × 2^exp with a BigInt and rounds that rational
// exactly, which is what CPython's float formatting does.

export const US_PER_SEC = 1_000_000;
export const US_PER_DAY = 86_400_000_000;

// ---------------------------------------------------------------------------
// civil date <-> days since 1970-01-01 (Howard Hinnant's algorithms)
// ---------------------------------------------------------------------------

function daysFromCivil(y, m, d) {
  y -= m <= 2 ? 1 : 0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function civilFromDays(z) {
  z += 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  );
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  return [y + (m <= 2 ? 1 : 0), m, d];
}

export function usFromParts(y, mo, d, h = 0, mi = 0, s = 0, frac = 0, offsetSec = 0) {
  return daysFromCivil(y, mo, d) * US_PER_DAY + h * 3600 * US_PER_SEC
    + mi * 60 * US_PER_SEC + s * US_PER_SEC + frac - offsetSec * US_PER_SEC;
}

const TS_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?)?(Z|z|[+-]\d{2}:?\d{2}|[+-]\d{2})?$/;

function parseOffset(text) {
  if (!text) return 0;
  if (text === 'Z' || text === 'z') return 0;
  const sign = text[0] === '-' ? -1 : 1;
  const body = text.slice(1).replace(':', '');
  const hh = Number(body.slice(0, 2));
  const mm = body.length > 2 ? Number(body.slice(2, 4)) : 0;
  return sign * (hh * 3600 + mm * 60);
}

/** Parse one magpie timestamp into epoch microseconds, or null.
 *
 * Same tolerance as mqproto.timeutil.parse_ts: RFC3339 with `Z` or an offset,
 * up to nanosecond fractions (truncated to microseconds, as Python does), a
 * date alone, and a bare hour:minute.
 */
export function parseTs(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s) return null;
  const m = TS_RE.exec(s);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = m[4] === undefined ? 0 : Number(m[4]);
  const mi = m[5] === undefined ? 0 : Number(m[5]);
  const sec = m[6] === undefined ? 0 : Number(m[6]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || sec > 59) return null;
  let frac = 0;
  if (m[7] !== undefined) {
    const digits = (m[7] + '000000').slice(0, 6);
    frac = Number(digits);
  }
  return usFromParts(y, mo, d, h, mi, sec, frac, parseOffset(m[8]));
}

function pad(n, w) {
  return String(n).padStart(w, '0');
}

function splitUs(us) {
  let sec = Math.floor(us / US_PER_SEC);
  let micro = us - sec * US_PER_SEC;
  if (micro < 0) {
    sec -= 1;
    micro += US_PER_SEC;
  }
  const days = Math.floor(sec / 86400);
  let rem = sec - days * 86400;
  const h = Math.floor(rem / 3600);
  rem -= h * 3600;
  const mi = Math.floor(rem / 60);
  const s = rem - mi * 60;
  const [y, mo, d] = civilFromDays(days);
  return { y, mo, d, h, mi, s, micro };
}

/** UTC ISO-8601 with microseconds and a `Z`; null passes through. */
export function fmtTs(us) {
  if (us === null || us === undefined) return null;
  const p = splitUs(us);
  return `${pad(p.y, 4)}-${pad(p.mo, 2)}-${pad(p.d, 2)}T${pad(p.h, 2)}:${pad(p.mi, 2)}:`
    + `${pad(p.s, 2)}.${pad(p.micro, 6)}Z`;
}

/** Whole seconds only: the shape an instance stamp takes in the report. */
export function fmtTsSeconds(us) {
  if (us === null || us === undefined) return null;
  const p = splitUs(us);
  return `${pad(p.y, 4)}-${pad(p.mo, 2)}-${pad(p.d, 2)}T${pad(p.h, 2)}:${pad(p.mi, 2)}:`
    + `${pad(p.s, 2)}Z`;
}

/** `YYYY-MM-DDTHH:MM` in UTC — the shape the usage API's `period` accepts. */
export function fmtMinute(us) {
  const p = splitUs(us);
  return `${pad(p.y, 4)}-${pad(p.mo, 2)}-${pad(p.d, 2)}T${pad(p.h, 2)}:${pad(p.mi, 2)}`;
}

/**
 * A UTC offset in seconds east, from `+08:00` / `-0530` / `Z` / a number; null
 * when the text does not carry one.
 *
 * This is the same set of spellings `mqproto.cli._parse_offset` accepts, because
 * the value means the same thing on both sides: the zone the gateway parses its
 * `period` in (T1).
 */
export function parseOffsetText(text) {
  if (typeof text === 'number') return Number.isFinite(text) ? Math.trunc(text) : null;
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (!t) return null;
  if (t === 'Z' || t === 'z' || t === 'UTC' || t === '+00:00') return 0;
  const m = /^([+-])(\d{2}):?(\d{2})?$/.exec(t);
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const hh = Number(m[2]);
  const mi = m[3] === undefined ? 0 : Number(m[3]);
  if (hh > 23 || mi > 59) return null;
  return sign * (hh * 3600 + mi * 60);
}

/** Python `str(datetime.timezone(timedelta(seconds=s)))`: `UTC`, `UTC+08:00`. */
export function tzLabel(offsetSec) {
  const off = Math.trunc(Number(offsetSec));
  if (!Number.isFinite(off) || off === 0) return 'UTC';
  const sign = off < 0 ? '-' : '+';
  const abs = Math.abs(off);
  const hh = Math.floor(abs / 3600);
  const mm = Math.floor((abs - hh * 3600) / 60);
  const ss = abs - hh * 3600 - mm * 60;
  const head = `UTC${sign}${pad(hh, 2)}:${pad(mm, 2)}`;
  return ss ? `${head}:${pad(ss, 2)}` : head;
}

/** The offset a timestamp string carries, in seconds east; null when it has none. */
export function offsetFromTs(value) {
  if (typeof value !== 'string') return null;
  const m = /(Z|z|[+-]\d{2}:?\d{2})$/.exec(value.trim());
  if (!m) return null;
  return parseOffsetText(m[1]);
}

/**
 * `YYYY-MM-DDTHH:MM` on the wall clock of `offsetSec` east of UTC — the shape
 * the usage API's `period` accepts, which it reads as *its own* local time.
 *
 * `fmtMinute` is the UTC special case of this and is kept because most of the
 * code formats UTC stamps; a `period` on a +08:00 gateway must use this one or
 * the window it asks for is eight hours old (T1).
 */
export function fmtMinuteAt(us, offsetSec) {
  const p = splitUs(us + Math.trunc(Number(offsetSec)) * US_PER_SEC);
  return `${pad(p.y, 4)}-${pad(p.mo, 2)}-${pad(p.d, 2)}T${pad(p.h, 2)}:${pad(p.mi, 2)}`;
}

export function floorMinute(us) {
  return us - (us % (60 * US_PER_SEC));
}

export function ceilMinute(us) {
  const f = floorMinute(us);
  return f === us ? f : f + 60 * US_PER_SEC;
}

export function addSeconds(us, seconds) {
  return us + Math.round(Number(seconds) * US_PER_SEC);
}

/** timedelta.total_seconds() as CPython computes it: days*86400 + sec + us*1e-6.
 *
 * `(b - a) / 1e6` is *usually* the same double, but not always: it rounds once
 * where CPython rounds twice, and a one-ulp difference in a gate comparison is
 * still a difference. This normalises the microsecond delta the same way.
 */
export function spanSeconds(a, b) {
  const d = b - a;
  const days = Math.floor(d / US_PER_DAY);
  let rem = d - days * US_PER_DAY;
  const sec = Math.floor(rem / US_PER_SEC);
  rem -= sec * US_PER_SEC;
  return days * 86400.0 + sec + rem * 1e-6;
}

/** datetime.min + timedelta(seconds=s) carries microseconds, not fractions. */
export function secondsBetween(a, b) {
  return spanSeconds(a, b);
}

// ---------------------------------------------------------------------------
// exact decimal rounding (CPython semantics)
// ---------------------------------------------------------------------------

const f64 = new DataView(new ArrayBuffer(8));

/** x = mantissa * 2^exponent exactly, as BigInts. */
function decompose(x) {
  f64.setFloat64(0, x);
  const hi = f64.getUint32(0);
  const lo = f64.getUint32(4);
  const sign = hi >>> 31 === 1 ? -1n : 1n;
  const expBits = (hi >>> 20) & 0x7ff;
  let mant = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let exp;
  if (expBits === 0) {
    exp = -1074;
  } else {
    mant += 1n << 52n;
    exp = expBits - 1075;
  }
  return { sign, mant, exp };
}

function bigPow2(n) {
  return 1n << BigInt(n);
}

function bigPow10(n) {
  return 10n ** BigInt(n);
}

/** Round a (sign, mant, exp) binary value to an integer, half to even. */
function roundToInt(sign, mant, exp) {
  let num = mant;
  let den = 1n;
  if (exp >= 0) num <<= BigInt(exp);
  else den = bigPow2(-exp);
  let q = num / den;
  const r = num % den;
  if (r !== 0n) {
    const twice = r * 2n;
    if (twice > den || (twice === den && q % 2n === 1n)) q += 1n;
  }
  return sign < 0n ? -q : q;
}

/**
 * round(x * 10^n) exactly, half to even, as a BigInt — Python's `round(x, n)`
 * before the division back into a float. `n` may be negative: `%g` needs the
 * value rounded to a multiple of a power of ten.
 */
function scaledRound(x, n) {
  const { sign, mant, exp } = decompose(x);
  let num = mant;
  let den = 1n;
  if (exp >= 0) num <<= BigInt(exp);
  else den = bigPow2(-exp);
  if (n >= 0) num *= bigPow10(n);
  else den *= bigPow10(-n);
  let q = num / den;
  const r = num % den;
  if (r !== 0n) {
    const twice = r * 2n;
    if (twice > den || (twice === den && q % 2n === 1n)) q += 1n;
  }
  return sign < 0n ? -q : q;
}

function scaledToString(q, n, neg = false) {
  let digits = q.toString();
  if (n === 0) return (neg ? '-' : '') + digits;
  digits = digits.padStart(n + 1, '0');
  const whole = digits.slice(0, digits.length - n);
  const frac = digits.slice(digits.length - n);
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

/** Python `round(x, n)` — returns a number, exactly as CPython does. */
export function pyRound(x, n = 0) {
  if (x === null || x === undefined) return null;
  const v = Number(x);
  if (!Number.isFinite(v)) return v;
  const neg = v < 0 || Object.is(v, -0);
  const q = scaledRound(Math.abs(v), n);
  let mag;
  if (n > 0) {
    // The scaled integer can exceed 2^53 — a 9.9e9 quota at 6 decimals is
    // 9.9e15 — and `Number(bigint)` would round it a second time, which is one
    // ULP of the result (D-24 exposed it: 1972697247.222222 x 5 came out
    // 9863486236.111113 instead of ...11111). Parsing the exact decimal string
    // is the correctly-rounded conversion Python's round() performs.
    mag = Number(scaledToString(q, n));
  } else {
    mag = n === 0 ? Number(q) : Number(q) / 10 ** n;
  }
  if (mag === 0 && neg) return -0;
  return neg ? -mag : mag;
}

/** Python `f"{x:.{n}f}"`. */
export function pyFixed(x, n = 0) {
  if (x === null || x === undefined) return 'None';
  const v = Number(x);
  const neg = v < 0 || Object.is(v, -0);
  return scaledToString(scaledRound(Math.abs(v), n), n, neg);
}

/**
 * The token ladder, largest unit first. `T` is 1e12, `B` 1e9 — a 1.2e12 token
 * month is `1.20T`; without the top rung it printed `1200.00B`, a number to
 * decode rather than read. Values below 1000 print as an integer, unchanged.
 */
const TOKEN_UNITS = [['T', 1e12], ['B', 1e9], ['M', 1e6], ['K', 1e3]];

/**
 * The smallest value that two decimals would print as `1000.00`, so a carry
 * into the next rung is a comparison, not a parse of the formatted string.
 */
const UNIT_CARRY = 999.995;

/**
 * Python `f"{x:.{n}f}"` for a token count (report.human_tokens), with the T rung.
 *
 * Two decimals can carry: 999,995,000 is 999.995M and formats as `1000.00M`,
 * which names a unit the number is not. So the value steps up a rung first, and
 * no rung ever prints `1000.00` while a bigger one exists — the largest B is
 * `999.99B`, the smallest T is `1.00T`. That is also what keeps a band's order
 * intact on screen: rounding is monotone inside a rung, and a rung only starts
 * at `1.00`, so `low ≤ point ≤ high` survives the abbreviation.
 *
 * Above 1e15 there is no P rung and the top one reads `1000.00T` — unreachable
 * for a monthly quota; adding rungs is a display decision, not a silent one.
 */
export function humanTokens(n) {
  if (n === null || n === undefined) return '?';
  const v = Number(n);
  let i = TOKEN_UNITS.findIndex(([, scale]) => Math.abs(v) >= scale);
  if (i < 0) return pyFixed(v, 0);
  while (i > 0 && Math.abs(v) / TOKEN_UNITS[i][1] >= UNIT_CARRY) i -= 1;
  return `${pyFixed(v / TOKEN_UNITS[i][1], 2)}${TOKEN_UNITS[i][0]}`;
}

/** Python `f"{x:.{n}%}"`. */
export function pyPercent(x, n = 1) {
  if (x === null || x === undefined) return '?';
  return `${pyFixed(Number(x) * 100, n)}%`;
}

/**
 * Python `f"{x:g}"` with the default precision of 6: round to six significant
 * digits, then choose fixed or exponent notation by the decimal exponent of the
 * *rounded* value (1e-5 is where `%g` switches to exponent form).
 */
export function pyG(x) {
  const v = Number(x);
  if (!Number.isFinite(v)) return String(v);
  if (v === 0) return '0';
  const precision = 6;
  const abs = Math.abs(v);
  let exp10 = Math.floor(Math.log10(abs));
  const scaledTo = (e) => abs / 10 ** e;
  while (scaledTo(exp10) >= 10) exp10 += 1;
  while (scaledTo(exp10) < 1) exp10 -= 1;
  let m = scaledRound(abs, precision - 1 - exp10);
  let digits = m.toString();
  if (digits.length > precision) {
    // the rounding carried into a new decade: 9.9999999 -> 10
    exp10 += 1;
    m /= 10n;
    digits = m.toString();
  }
  digits = digits.padStart(precision, '0');
  const neg = v < 0 ? '-' : '';
  if (exp10 < -4 || exp10 >= precision) {
    const head = digits[0];
    const tail = digits.slice(1).replace(/0+$/, '');
    const expText = `${exp10 >= 0 ? '+' : '-'}${pad(Math.abs(exp10), 2)}`;
    return `${neg}${head}${tail ? `.${tail}` : ''}e${expText}`;
  }
  if (exp10 >= 0) {
    const whole = digits.slice(0, exp10 + 1);
    const frac = digits.slice(exp10 + 1).replace(/0+$/, '');
    return `${neg}${frac ? `${whole}.${frac}` : whole}`;
  }
  const frac = `${'0'.repeat(-exp10 - 1)}${digits}`.replace(/0+$/, '');
  return `${neg}0.${frac}`;
}

/**
 * CPython 3.12's `sum()`: exact while the items are integers, then Neumaier
 * compensated float summation.
 *
 * This matters for the last digit: CPython 3.12 replaced naive float addition in
 * `sum()` with Neumaier summation, so `sum([0.1] * 10)` is not the same double as
 * adding them in a loop. A rate of `tokens / sum(delta)` therefore differs in the
 * final ulp unless the summation matches, and the golden comparison is exact.
 */
export function pySum(values) {
  let intSum = 0;
  let floatMode = false;
  let f = 0.0;
  let c = 0.0;
  for (const v of values) {
    if (!floatMode && typeof v === 'number' && Number.isInteger(v) && Number.isSafeInteger(v)) {
      intSum += v;
      continue;
    }
    if (!floatMode) {
      f = intSum;
      floatMode = true;
    }
    const t = f + v;
    if (Math.abs(f) >= Math.abs(v)) c += (f - t) + v;
    else c += (v - t) + f;
    f = t;
  }
  return floatMode ? f + c : intSum;
}

/** Python's `str(float)`: an integral float keeps its `.0`. */
export function pyFloat(x) {
  const v = Number(x);
  if (!Number.isFinite(v)) return String(v);
  if (Number.isInteger(v)) return `${v}.0`;
  return String(v);
}

/** statistics.median: the mean of the two middles for an even count. */
export function median(values) {
  if (!values.length) return null;
  const xs = [...values].sort((a, b) => a - b);
  const n = xs.length;
  if (n % 2 === 1) return Number(xs[(n - 1) / 2]);
  return (Number(xs[n / 2 - 1]) + Number(xs[n / 2])) / 2;
}

/** Python's string ordering (code point), not JS's UTF-16 unit ordering. */
export function cmpStrings(a, b) {
  if (a === b) return 0;
  const x = Array.from(a);
  const y = Array.from(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i += 1) {
    const ca = x[i].codePointAt(0);
    const cb = y[i].codePointAt(0);
    if (ca !== cb) return ca < cb ? -1 : 1;
  }
  return x.length < y.length ? -1 : x.length > y.length ? 1 : 0;
}

export function sortedStrings(values) {
  return [...values].sort(cmpStrings);
}
