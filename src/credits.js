// A-16 / D-61 (v0.7.0), basis revised by A-25 / D-70 (v1.4.0) — credit-
// equivalent token estimation.
//
// Separate module, pure functions only: no clock, no store, no network. It is
// attached as `report.credits` beside the untouched v1/v2 numbers (D-33), so
// neither the golden baseline nor the four headlines can move.
//
// The measured facts this encodes (ADR-0002 §4.44 and D-70, verified on real
// data):
//   1. the token basis is `in + out + cache_read + cache_write` — the gateway's
//      `tokens_total`, the same basis the token quota path counts (D-24). The
//      old in+out-only ruling (D-61) was reversed by user decision on
//      2026-12-14: re-measured per entry on post-epoch data, CV sits far above
//      the gate under BOTH bases (0.67–2.61), so "excluding cache makes the
//      ratio converge" was an aggregate-level illusion — cache is 95% of the
//      tokens, and a rate that ignores it describes almost nothing the user
//      spent. `reasoning` is still not added: it is a subset of `out`.
//   2. the spend is the ABSOLUTE used amount (`amount`), never `used%`: the
//      daily +100 check-in inflates `limit` and mechanically deflates the
//      percentage without spending a credit.
//
// Every interval is one (account, window) adjacent pair with a strictly
// positive Δamount. Tokens in the half-open segment (t0, t1] must belong to
// EXACTLY ONE model, else the whole segment is dropped (D-57 mixed principle).
// A non-positive Δamount is a month reset / flat reading and breaks the
// series — it is never spliced across.

import { fmtTs, parseTs, pyRound } from './time.js';

const r6 = (x) => (x === null || x === undefined || !Number.isFinite(Number(x))
  ? null : pyRound(Number(x), 6));

/** One timestamp on a microsecond axis: a store `at_us`, an ISO text, or null. */
function atUs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  const parsed = parseTs(v);
  return parsed === null || parsed === undefined ? null : parsed;
}

function num(v, dflt = null) {
  if (typeof v === 'boolean' || v === null || v === undefined) return dflt;
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

/** The minimum evidence before a credit rate is published (SPEC A-16 ③). */
export const CREDIT_GATE = Object.freeze({ samples: 3, cv_max: 0.3 });

/**
 * Tokens counted to one row under the credit basis: the gateway's
 * `tokens_total` — in + out + cache_read + cache_write (A-25 / D-70).
 * `reasoning` is NOT added: it is a subset of `out` (D-24), adding it would
 * count those tokens twice. A missing field counts as 0.
 *
 * Kept as a named function so the negative control ("drop cache from the
 * conversion") has one unambiguous place to break, and so a reader can audit
 * that the credit basis and the token-quota basis are the same four fields.
 */
export function creditBasisTokens(row) {
  return num(row && row.in, 0) + num(row && row.out, 0)
    + num(row && row.cache_read, 0) + num(row && row.cache_write, 0);
}

/**
 * Build the priced intervals of one credit-amount series.
 *
 * `points` are already filtered to `source=live` and at/after the data epoch
 * by `Store.creditPointsForEstimate`; this function re-checks both so a direct
 * caller cannot price a cached or pre-era point by accident.
 *
 * Returns `{ intervals, dropped }`; an interval carries
 * `{ t0, t1, delta_amount, tokens_io, model, limit }`.
 */
export function creditIntervals({ points = [], rows = [], startUs = null } = {}) {
  const intervals = [];
  const dropped = { mixed_model: 0, reset_or_flat: 0, no_tokens: 0,
    no_amount: 0, pre_epoch: 0, not_live: 0, bad_time: 0 };
  const series = [...points]
    .filter((p) => {
      if (p && p.source !== 'live') { dropped.not_live += 1; return false; }
      const at = atUs(p && (p.at !== undefined ? p.at : p.at_us));
      if (at === null) { dropped.bad_time += 1; return false; }
      if (startUs !== null && startUs !== undefined && at < Number(startUs)) {
        dropped.pre_epoch += 1;
        return false;
      }
      if (num(p && p.amount, null) === null) { dropped.no_amount += 1; return false; }
      return true;
    })
    .map((p) => ({
      at: atUs(p.at !== undefined ? p.at : p.at_us), amount: num(p.amount, null),
      limit: num(p.limit, null), window: p.window || null,
      resets_us: atUs(p.resets_us),
    }))
    .sort((a, b) => a.at - b.at);

  for (let i = 1; i < series.length; i += 1) {
    const p0 = series[i - 1];
    const p1 = series[i];
    const delta = p1.amount - p0.amount;
    // amount is absolute USED credit: it rises as credits are spent; a drop is
    // the monthly reset and a flat reading has no spend to price. Break here,
    // never carry the previous segment's carry across.
    if (!(delta > 0)) { dropped.reset_or_flat += 1; continue; }
    const models = new Set();
    let tokens = 0;
    for (const row of rows) {
      const t = atUs(row && row.t);
      if (t === null) continue;
      if (t <= p0.at || t > p1.at) continue;
      const m = row.model;
      if (typeof m === 'string' && m) models.add(m);
      tokens += creditBasisTokens(row); // tokens_total: in+out+cache (A-25)
    }
    // A mixed-model segment cannot attribute the credit spend; drop the whole
    // thing (D-57 mixed principle, ADR §4.44.6(b) reverse-solve differs 80×).
    if (models.size > 1) { dropped.mixed_model += 1; continue; }
    if (models.size === 0 || !(tokens > 0)) { dropped.no_tokens += 1; continue; }
    intervals.push({
      t0: p0.at, t1: p1.at, delta_amount: r6(delta), tokens_io: Math.trunc(tokens),
      model: [...models][0], limit: p1.limit, window: p1.window,
    });
  }
  return { intervals, dropped };
}

/** Population standard deviation / mean, rounded; null for n<1 or mean<=0. */
export function coefficientOfVariation(values) {
  const xs = values.filter((v) => Number.isFinite(v) && v > 0);
  if (xs.length === 0) return null;
  const mean = xs.reduce((s, v) => s + v, 0) / xs.length;
  if (!(mean > 0)) return null;
  const variance = xs.reduce((s, v) => s + (v - mean) ** 2, 0) / xs.length;
  return Math.sqrt(variance) / mean;
}

/**
 * Summarize one (account, model) rate series: median, min, max, samples, CV.
 *
 * Below the gate the status is `accumulating` (<3 samples) or `low_sample`
 * (CV above 0.3); `tokens_per_credit` and `quota_month_tokens` stay null — we
 * never publish a single number from too little or too unstable evidence.
 */
export function summarizeCredits({ pin, model, intervals = [], limit = null, window = 'Credits' } = {}) {
  const base = {
    pin: pin ?? null, model: model ?? null, status: 'accumulating',
    tokens_per_credit: null, p50: null, min: null, max: null, samples: 0, cv: null,
    limit: num(limit, null), quota_month_tokens: null, window: window ?? 'Credits',
    since: null, note: '',
  };
  const values = intervals
    .map((iv) => (Number(iv.tokens_io) > 0 && Number(iv.delta_amount) > 0
      ? Number(iv.tokens_io) / Number(iv.delta_amount) : null))
    .filter((v) => v !== null && Number.isFinite(v));
  base.samples = values.length;
  if (values.length) {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    base.tokens_per_credit = r6(median);
    // A-23 (v1.2.0): p50 is the same median, but it is NOT withheld by the gate
    // below — a volatile or thin series still has an observed distribution to
    // show, even though no single rate may be published from it.
    base.p50 = r6(median);
    base.min = r6(sorted[0]);
    base.max = r6(sorted[sorted.length - 1]);
    base.cv = r6(coefficientOfVariation(values));
    base.since = fmtTs(Math.min(...intervals.map((iv) => iv.t0)));
  }
  if (values.length < CREDIT_GATE.samples) {
    // A-16 ③: below the gate there is NO number at all — not even a
    // `tokens_per_credit` the UI could be tempted to print. Keep min/max/since
    // as audit evidence, but withhold the rate and the month equivalent.
    base.status = 'accumulating';
    base.tokens_per_credit = null;
    base.quota_month_tokens = null;
    base.note = `积分样本不足（${values.length} 个，需 ≥${CREDIT_GATE.samples}），暂不出数`;
    return base;
  }
  if (base.cv === null || base.cv > CREDIT_GATE.cv_max) {
    base.status = 'low_sample';
    base.tokens_per_credit = null;
    base.quota_month_tokens = null;
    base.note = `积分样本波动过大（CV ${base.cv === null ? '不可算' : base.cv}，`
      + `需 ≤${CREDIT_GATE.cv_max}），暂不出数`;
    return base;
  }
  base.status = 'ok';
  if (base.limit !== null && base.limit > 0) {
    base.quota_month_tokens = Math.round(base.limit * base.tokens_per_credit);
  }
  // A-16 / D-61 (v0.7.1): render.js already prints the token basis once in
  // the fixed clause, so the note carries only the remaining caveat. Keeping
  // it here (not only in the renderer) preserves the pure estimator's audit note.
  base.note = '区间估计，仅供技术审计';
  return base;
}

/**
 * Estimate credit equivalence from the store's credit series and the snapshot
 * usage rows. Grouped by (account, window), then by model; only single-model
 * intervals price a rate. Pure: no I/O, no mutation of inputs.
 */
export function estimateCredits({ creditPoints = new Map(), rows = [], startUs = null } = {}) {
  const byPin = new Map();
  for (const row of rows) {
    const pin = row && row.pin;
    if (!pin) continue;
    if (!byPin.has(pin)) byPin.set(pin, []);
    byPin.get(pin).push(row);
  }
  const entries = [];
  const dropped = { mixed_model: 0, reset_or_flat: 0, no_tokens: 0,
    no_amount: 0, pre_epoch: 0, not_live: 0, bad_time: 0 };
  // A-16 ② (v0.7.2, SPEC cdc0bb4): only the account-level MAIN credits window
  // (`aside !== true`) is priced. Side windows (vendor-e's `Credits` and
  // `Extra credits`) share the same delta as `Total credits`, so pricing them
  // prints the same spend twice with a different limit. They are SKIPPED here
  // (not a pricing failure, hence not `dropped`) and counted in `skipped.aside`.
  // A pin with nothing but side windows gets one auditable Chinese reason.
  // `aside` is a marker: absent on legacy rows means "not known to be a side
  // window", which keeps the pre-0.7.2 behaviour instead of silently voiding
  // every sample collected before the column existed.
  // N-1 (v0.7.3): a series is priceable ONLY if its unit is `credits`, or it is
  // the pre-0.7.2 legacy shape (unit unknown/null but a `limit` was present —
  // those rows were stored before the gateway began labelling the unit). Any
  // other unit (`bytes`, `tokens`, ...) is NOT a credit amount and must never be
  // priced, even if it carries an `amount` and a valid-looking delta. This is a
  // HARD check in the estimator: it holds for direct callers and hand-built
  // Maps, not just for what collect.js happened to store.
  const priceableUnit = (p) => {
    if (!p) return false;
    if (p.unit === 'credits') return true;
    return (p.unit === null || p.unit === undefined) && p.limit !== null
      && p.limit !== undefined;
  };
  const skipped = { aside: 0, other_unit: 0 };
  const diagnostics = [];
  const pinsWithSeries = new Set();
  const pinsWithMain = new Set();
  // N-2: a pin can have several (pin,window) series; count the MAIN ones across
  // ALL series, not just within one, so two main windows on one pin are seen.
  const mainWindowsByPin = new Map();
  for (const [key, points] of creditPoints) {
    const pin = points && points[0] && points[0].pin;
    if (!pin) continue;
    // N-1: drop non-credit units BEFORE the aside test. A `bytes` window must
    // not become a `no_main_window` reason or be counted as a skipped side
    // window — it was never credit evidence at all.
    const creditPointsOnly = points.filter(priceableUnit);
    if (creditPointsOnly.length !== points.length) skipped.other_unit += 1;
    // A pin enters the no_main_window accounting only if it had real credit
    // evidence (credits/legacy-limit points); a bytes-only pin is not a credit
    // account at all and must get NO entry, not a misleading Chinese reason.
    if (!creditPointsOnly.length) continue;
    pinsWithSeries.add(pin);
    const main = creditPointsOnly.filter((p) => !(p && p.aside === true));
    if (!main.length) {
      if (creditPointsOnly.length) skipped.aside += 1;
      continue;
    }
    pinsWithMain.add(pin);
    // N-2 (v0.7.3): a NULL `aside` is deliberately treated as a main window
    // (legacy compatibility — old rows have no marker). But if the gateway
    // marker disappears/renames, several same-pin series can all look main and
    // be priced several times with no signal. Accumulate the main window names
    // per pin; the invariant check runs after the loop.
    if (!mainWindowsByPin.has(pin)) mainWindowsByPin.set(pin, new Set());
    for (const p of main) {
      if (p.window !== null && p.window !== undefined) mainWindowsByPin.get(pin).add(p.window);
    }
    const window = main[main.length - 1].window || null;
    const { intervals, dropped: d } = creditIntervals({ points: main, rows: byPin.get(pin) || [], startUs });
    for (const k of Object.keys(dropped)) dropped[k] += d[k] || 0;
    const byModel = new Map();
    for (const iv of intervals) {
      if (!byModel.has(iv.model)) byModel.set(iv.model, []);
      byModel.get(iv.model).push(iv);
    }
    const limit = num(main[main.length - 1].limit, null);
    for (const [model, mvs] of [...byModel].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
      entries.push(summarizeCredits({ pin, model, intervals: mvs, limit, window }));
    }
  }
  for (const pin of [...pinsWithSeries].filter((p) => !pinsWithMain.has(p)).sort()) {
    entries.push({
      pin, model: null, status: 'no_main_window', tokens_per_credit: null, p50: null,
      min: null, max: null, samples: 0, cv: null, limit: null,
      quota_month_tokens: null, window: null, since: null,
      note: '没有主额度窗口（仅有旁挂积分窗口），不做积分换算',
    });
  }
  // N-2: one warn diagnostic per pin whose number of MAIN credit windows
  // exceeds one. Both windows keep their numbers (we do not silently change
  // what is priced); the point is to make the duplicate-pricing default LOUD.
  for (const [pin, wins] of [...mainWindowsByPin].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    if (wins.size > 1) {
      diagnostics.push({
        code: 'credit_main_window_ambiguous', level: 'warn', pin,
        window: [...wins].sort().join(' | '), count: wins.size,
        detail: `主积分窗口：${[...wins].sort().join('、')}`,
      });
    }
  }
  entries.sort((a, b) => (a.pin < b.pin ? -1 : a.pin > b.pin ? 1 : 0)
    || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
  return {
    method: 'credit-equivalent-tokens-total-v1',
    gate: { samples: CREDIT_GATE.samples, cv_max: CREDIT_GATE.cv_max },
    basis: 'in+out+cache (tokens_total)',
    entries,
    dropped,
    skipped,
    diagnostics,
    ready: entries.some((e) => e.status === 'ok'),
  };
}
