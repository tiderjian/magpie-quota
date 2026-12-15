// D-57 (v0.5.7) — v2 small-interval estimator, ACCOUNT × MODEL.
//
// This is deliberately a SEPARATE module from `estimate.js`. The latter is a
// bit-for-bit port of the Python reference (SPEC B-7): the golden harness runs
// it at rtol 0 and D-33 says an old baseline is never retroactively denied.
// D-57 replaces the *ruling* (30-minute live reads, drop mixed-model intervals,
// cumulative method, one interval to publish), so it is published as a new
// field `report.v2` beside the untouched v1 numbers rather than rewriting them.
//
// The user's pain, verbatim: "即使只有一个 30 分钟的区间，能算出估算的总 token
// 数，都给我展示" — an all-blank page is not the goal. A single clean interval
// with ΣΔ>0 must produce a (clearly labelled, low-confidence) number.
//
// Every function here is pure: no clock, no network, no store. Inputs are the
// same snapshot shape the v1 estimator reads, plus the data epoch in
// microseconds. Only `source === 'live'` quota readings enter an interval —
// `poll` (cached, ?kept=1) and `vendor_history` may still be collected for
// freshness/reconciliation, but D-57 forbids them in the estimate.

import { fmtTs, parseTs, pyRound } from './time.js';
import { DEFAULT_CONFIG } from './config.js';

/**
 * The v2 readiness gate (D-57 #4/#5): ONE valid interval and any positive ΣΔ.
 *
 * `points` is 0 so the v2 path reduces to "intervals >= 1 AND sum_delta > 0"
 * (the strict >0 is enforced by the interval builder — a zero-delta edge cannot
 * price a rate). This is a NEW gate for the new path, never a mutation of the
 * v1 `EPOCH_GATE` that guards the unchanged estimator (D-33).
 */
export const V2_GATE = Object.freeze({ intervals: 1, points: 0 });

/** Fewer than this many intervals, or less than this ΣΔ, is "样本少、仅参考". */
export const LOW_SAMPLE_INTERVALS = 2;
export const LOW_SAMPLE_SUM_DELTA = 0.1; // 10 percentage points
/** A-17⑥ (v0.8.1): a span beyond 6 h is a low-timeliness sample. */
export const LOW_SAMPLE_SPAN_SECONDS = 21600; // 6 * 3600
/**
 * A-17 (v0.8.2, SPEC cccac34): the low-sample badge keys off the MAX span,
 * not the median — a single 6 h gap is diluted by a healthy median (QA F-5
 * scenario C: median 1820 s, yet −54.5% error).
 */
export const SAMPLING_GAP_FACTOR = 3;
/**
 * A-17 (v0.8.2): a gap is derived from consecutive live sample at_us, never
 * stored: at[i] − at[i−1] > 3 × interval_seconds (default 3 × 65 = 195 s).
 */
export function gapThresholdSeconds(intervalSeconds = 65) {
  const iv = Number(intervalSeconds);
  const base = Number.isFinite(iv) && iv > 0 ? iv : 65;
  return SAMPLING_GAP_FACTOR * base;
}

function num(v, dflt = null) {
  if (typeof v === 'boolean' || v === null || v === undefined) return dflt;
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

function r6(x) {
  if (x === null || x === undefined || !Number.isFinite(Number(x))) return null;
  return pyRound(Number(x), 6);
}

/**
 * A-17 (v0.8.2, SPEC cccac34): stamp each in-memory live point with whether
 * the sample immediately before it arrived late — at_us[i] − at_us[i−1] >
 * 3 × interval_seconds. This is PURELY DERIVED from the at_us that is already
 * in every sample: no collector change, no new quota_samples column, no new
 * snapshot field, no schema change. `points` is sorted by at (livePoints does
 * that). The stamp is used ONLY to drop a priced interval whose series spans a
 * gap; it is never written back to the store or into a persisted fixture.
 */
export function markSamplingGaps(points, intervalSeconds = 65) {
  const thresholdUs = gapThresholdSeconds(intervalSeconds) * 1e6;
  const out = [];
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    let gapBefore = false;
    if (i > 0) {
      const dt = Number(p.at) - Number(points[i - 1].at);
      if (Number.isFinite(dt) && dt > thresholdUs) gapBefore = true;
    }
    // NOTE (v0.8.4): this in-memory `gap_before` is a SAMPLING hole derived
    // from consecutive at_us. It is NOT the same thing as the collector's
    // `plan.gap_before` (collect.js:595/622), which is a PAGINATION count of
    // rows reported-but-not-yet-held (probe.total - held). Same name, different
    // meaning; this stamp is never persisted. Kept distinct on purpose.
    out.push(gapBefore ? { ...p, gap_before: true } : p);
  }
  return out;
}

/** D-24: tokens_total = in+out+cache_read+cache_write, NEVER reasoning. */
function basisTokens(row, basis) {
  const io = num(row.in, 0) + num(row.out, 0);
  const total = io + num(row.cache_read, 0) + num(row.cache_write, 0);
  return basis === 'tokens_io' ? io : total;
}

/**
 * Keep only live quota readings (D-57 #1), at/after the epoch (A-11), for one
 * account and one window. A point needs a timestamp and a percentage reading.
 *
 * `source` is the derived provenance of the read: `live` = ?kept=0 vendor read,
 * `poll` = ?kept=1 cache, `vendor_history` = the gateway's own series. D-57:
 * only `live` may price an interval; the excluded tallies let the report say
 * what was left out rather than blending it in silently.
 */
export function livePoints(snap, pin, window, startUs = null) {
  const lines = (snap && Array.isArray(snap.history)) ? snap.history : [];
  const out = [];
  const excluded = { poll: 0, vendor_history: 0, other: 0, pre_epoch: 0, bad: 0 };
  for (const entry of lines) {
    if (!entry || entry.pin !== pin) continue;
    for (const line of (Array.isArray(entry.lines) ? entry.lines : [])) {
      if (window !== null && line.name !== window) continue;
      for (const p of (Array.isArray(line.points) ? line.points : [])) {
        const at = parseTs(p && p.at);
        if (at === null || at === undefined) { excluded.bad += 1; continue; }
        if (startUs !== null && startUs !== undefined && at < Number(startUs)) {
          excluded.pre_epoch += 1;
          continue;
        }
        const src = p && p.source;
        if (src !== 'live') {
          if (src === 'poll' || src === 'vendor_history') excluded[src] += 1;
          else excluded.other += 1;
          continue;
        }
        const left = num(p.left, null);
        if (left === null) { excluded.bad += 1; continue; }
        // A rolling window has no stable instance boundary; D-13 (carried by
        // D-57) refuses it. The sampler stamps it — honour the stamp.
        if (p.start_source === 'sliding_window') { excluded.other += 1; continue; }
        out.push({ at, left, window: line.name, start: parseTs(p.start),
          resets_at: parseTs(p.resets_at) });
      }
    }
  }
  out.sort((a, b) => a.at - b.at);
  return { points: out, excluded };
}

/**
 * The primary window + month multiplier for one account (D-57 keeps the v1
 * window semantics: Month beats 7 days; 5h/credits/sliding never give a month).
 *
 * Crucially this reads `report.windows`, NOT `monthly[].basis_window`: D-57's
 * whole point is a single interval that v1 refuses as `not_estimable`, so v1's
 * headline has no `basis_window`. The window observations are still in
 * `windows[]` (each carries `name`, `month_mult`, `month_quota_excluded`); the
 * v2 path picks the same primary window v1 *would* have used.
 */
export function primaryWindow(report, pin, cfg = null) {
  const windows = (report && Array.isArray(report.windows)) ? report.windows : [];
  const mine = windows.filter((w) => w && w.pin === pin && typeof w.name === 'string');
  const order = DEFAULT_CONFIG.primary_order || ['Month', '7 days', '5 hours'];
  mine.sort((a, b) => {
    const ai = order.indexOf(a.name) >= 0 ? order.indexOf(a.name) : 99;
    const bi = order.indexOf(b.name) >= 0 ? order.indexOf(b.name) : 99;
    return ai - bi;
  });
  // The multiplier comes from the window's DECLARED rhythm (SPEC R-1/R-2:
  // Month ×1, 7 days ×5), NOT from `windows[].month_mult`. That field is filled
  // by v1 only after its own gates pass — and D-57's whole point is to publish
  // precisely when v1 refuses (few intervals / short snapshot). Reading it here
  // would make the low-gate path blank on the real host, the bug we are fixing.
  const perMonth = (cfg && cfg.window_per_month) || DEFAULT_CONFIG.window_per_month;
  const excluded = (cfg && cfg.month_excluded_windows) || DEFAULT_CONFIG.month_excluded_windows;
  for (const w of mine) {
    // 5 hours and any credits/amount window cannot carry a month number.
    if (excluded.includes(w.name) || w.name === 'Credits' || w.month_quota_excluded) continue;
    const mult = num(perMonth[w.name], null);
    if (mult === null || !(mult > 0)) continue;
    return { window: w.name, mult };
  }
  // Fallback for a hand-built report with no `windows[]`: the v1 headline's own
  // choice, still deriving the multiplier from declared rhythm first.
  const monthly = (report && Array.isArray(report.monthly)) ? report.monthly : [];
  const entry = monthly.find((m) => m && m.pin === pin);
  if (entry && typeof entry.basis_window === 'string') {
    const mult = num(perMonth[entry.basis_window], num(entry.source_mult, null));
    if (mult !== null && mult > 0) return { window: entry.basis_window, mult };
  }
  return null;
}

function modelsOf(rows) {
  const set = new Set();
  for (const row of rows) {
    const m = row && row.model;
    if (typeof m === 'string' && m) set.add(m);
  }
  return [...set].sort();
}

/**
 * Build the v2 intervals for one (account, window).
 *
 * An interval is an ADJACENT pair of live readings (D-57 #2). Tokens in the
 * half-open window (t0, t1] are attributed to the models that ran inside it.
 * >1 model → the WHOLE segment is dropped (D-57 #3 — no proportional split,
 * continuing P3/D-9). Zero/negative Δ is not a rate and is dropped (ΣΔ>0,
 * D-57 #5). Crossing a window reset drops the segment (v1 reset rule kept).
 */
export function v2Intervals({ points, rows, basis = 'tokens_total' }) {
  const intervals = [];
  // QA F-4 (v0.8.1): `no_reading` is declared for shape parity with the v1
  // `intervals.js` dropped counters but is never incremented here — a v2 point
  // already required a left reading in `livePoints()`, so there is no reading
  // to miss. Kept (not removed) so the dropped shape stays identical to v1's
  // and the caller's reason mapping never changes. Zero behavior impact.
  // A-17 (v0.8.2): `sampling_gap` is the new additive drop counter for an
  // interval whose sample series contains a derived gap (see markSamplingGaps).
  const dropped = { mixed_model: 0, zero_delta: 0, negative_delta: 0,
    crossed_reset: 0, no_tokens: 0, no_reading: 0, sampling_gap: 0 };

  // A-17 / D-62 #2 — TRANSITION-POINT PAIRING. A transition point is a sample
  // whose `left` differs from the IMMEDIATELY preceding sample. Consecutive
  // same-left samples are not transition points and are not paired at all —
  // this is a structural rule, NOT a Δ=0 test further down. With 7:36=1% /
  // 7:37=2% / 7:39=3% the transition points are 7:37 and 7:39, giving exactly
  // ONE interval (7:37, 7:39], Δ=1 pt; the 7:36 baseline starts no interval.
  const transitions = [];
  for (let i = 1; i < points.length; i += 1) {
    if (Number(points[i].left) !== Number(points[i - 1].left)) transitions.push(points[i]);
  }
  // Intervals are between ADJACENT TRANSITION POINTS, never a fixed sample
  // grid. Pairing is decided before any drop filter: dropping one interval
  // never re-pairs the survivors.
  for (let j = 1; j < transitions.length; j += 1) {
    const p0 = transitions[j - 1];
    const p1 = transitions[j];
    // A-17 (v0.8.2, SPEC cccac34): HARD GUARD. The transition points are
    // samples t[j-1] and t[j] in the sorted series; any derived gap BETWEEN
    // them (inclusive of the later endpoint) means token and Δ cannot be
    // paired across the missing interval, so drop the WHOLE interval. QA F-5
    // scenario C (a 6 h outage) otherwise prices one interval carrying 13
    // points with 6 h of token rows missing → −54.5% error. The stamp is on
    // the point itself, so we locate p0/p1 by their `at` (at_us) and scan the
    // source series strictly between the two endpoints — the gap must lie
    // INSIDE the priced interval to invalidate it.
    const a0 = Number(p0.at);
    const a1 = Number(p1.at);
    let hasGap = false;
    for (const q of points) {
      const qa = Number(q.at);
      if (qa > a0 && qa <= a1 && q.gap_before) { hasGap = true; break; }
    }
    if (hasGap) { dropped.sampling_gap += 1; continue; }
    const delta = (Number(p0.left) - Number(p1.left)) / 100.0; // percent → fraction
    if (delta < 0) { dropped.negative_delta += 1; continue; }   // 回升 / 签到 +100
    // QA F-4 (v0.8.1): adjacent transition points always have DIFFERENT left
    // by construction, so `delta === 0` is unreachable here. Kept as a cheap
    // defensive guard (and the caller's reason mapping reads `zero_delta`)
    // rather than deleted — removing it changes no behavior either way.
    if (delta === 0) { dropped.zero_delta += 1; continue; }
    if (p0.resets_at !== null && p1.resets_at !== null
        && p0.resets_at !== p1.resets_at) {
      dropped.crossed_reset += 1;
      continue;
    }
    // A-17 / D-62 #3 — the interval boundary is the LOCAL sample time at_us:
    // (p0.at, p1.at]. Token attribution and Δ share this one time axis.
    const t0 = p0.at;
    const t1 = p1.at;
    const inSegment = [];
    for (const row of rows) {
      const t = parseTs(row && row.t);
      if (t === null || t === undefined) continue;
      if (t > t0 && t <= t1) inSegment.push(row);
    }
    const models = modelsOf(inSegment);
    if (models.length > 1) { dropped.mixed_model += 1; continue; }
    if (models.length === 0) { dropped.no_tokens += 1; continue; }
    const model = models[0];
    let tokens = 0;
    for (const row of inSegment) tokens += basisTokens(row, basis);
    if (!(tokens > 0)) { dropped.no_tokens += 1; continue; }
    // A-19 / D-64 (v0.9.0): display-only, additive. `left` is the REMAINING
    // percentage, so used = 100 - left; the layer-3 统计明细 table prints the
    // 「旧值% → 新值%」 column straight from these two numbers. No calculation
    // changes — these ride beside the priced fields and price nothing.
    intervals.push({ t0, t1, delta, model, tokens,
      span_seconds: (t1 - t0) / 1e6,
      old_pct: r6(100 - Number(p0.left)),
      new_pct: r6(100 - Number(p1.left)) });
  }
  return { intervals, dropped, transition_points: transitions.length };
}

/**
 * The cumulative method (D-57 #4): ΣT/ΣΔ × multiplier, over ALL valid
 * intervals — NOT the mean of each segment's T/Δ. Δ is the fraction (0.13 for
 * 13 points), so ΣT/ΣΔ is already the month quota; the ×100 in the SPEC is the
 * same arithmetic written with Δ measured in percentage points. `mult` is the
 * v1 window rhythm (1 for Month, 5 for 7 days), read from the report.
 */
function cumulativeQuota(intervals, mult) {
  let sumTokens = 0;
  let sumDelta = 0;
  for (const iv of intervals) { sumTokens += iv.tokens; sumDelta += iv.delta; }
  if (!(sumDelta > 0) || !(sumTokens > 0)) return null;
  return r6(sumTokens / sumDelta * mult);
}

/**
 * D-57 #6 + A-17⑥ (v0.8.2, SPEC cccac34): low sample = few intervals OR small
 * ΣΔ OR a stale MAX span (> 6 h). QA F-5 proved the median form missed a single
 * 6 h gap (median 1820 s, error −54.5%), so the trigger is now the max span.
 * `spanMaxSeconds` is optional so model-level calls (which have no single
 * span) keep their prior two-term rule; only a finite value beyond the
 * threshold adds the badge. Reuses the existing 「样本少、仅参考」 wording —
 * no new mechanism, no new first-screen text.
 */
export function lowSample(n, sumDelta, spanMaxSeconds = null) {
  const span = spanMaxSeconds;
  const longSpan = span !== null && span !== undefined
    && Number.isFinite(Number(span)) && Number(span) > LOW_SAMPLE_SPAN_SECONDS;
  return n < LOW_SAMPLE_INTERVALS || sumDelta < LOW_SAMPLE_SUM_DELTA || longSpan;
}

/**
 * v0.8.1 (QA F-2 follow-up): the longest run of consecutive live samples that
 * read the SAME `left` value — an observable signal that the vendor has not
 * refreshed. A tidy sampling span does not prove Δ really happened inside it:
 * if the vendor refreshes in a batch, many 65-second reads repeat one stale
 * value and then jump, so ΣT/ΣΔ is systematically LOW while the span looks
 * short. This field exposes that risk; it prices nothing.
 */
export function sameValueRunMax(points) {
  let best = 0;
  let run = 0;
  let prev = null;
  let have = false;
  for (const p of (Array.isArray(points) ? points : [])) {
    const v = num(p && p.left, null);
    if (v === null) continue;
    if (have && v === prev) run += 1;
    else run = 1;
    prev = v;
    have = true;
    if (run > best) best = run;
  }
  return best;
}

/**
 * Estimate the snapshot at v2 granularity (D-57 #7: one number per (account,
 * model) pair), from LIVE points only. Attached as `report.v2` by reportbuild.
 *
 * An account with no primary month window (5h/credits/sliding), no live points,
 * or ΣΔ=0 stays `quota_month: null` with reasons — not dressed up as a number
 * and not a v1 gate failure. Those are the honest remaining blanks.
 */
export function estimateV2(snap, report, {
  startUs = null, basis = 'tokens_total', cfg = null, intervalSeconds = 65,
} = {}) {
  const rowsByPin = new Map();
  for (const row of (snap && Array.isArray(snap.rows)) ? snap.rows : []) {
    const pin = row && row.pin;
    if (!pin) continue;
    if (!rowsByPin.has(pin)) rowsByPin.set(pin, []);
    rowsByPin.get(pin).push(row);
  }
  const accountPins = new Set([
    ...rowsByPin.keys(),
    ...((snap && Array.isArray(snap.history)) ? snap.history.map((h) => h && h.pin) : []),
  ].filter(Boolean));

  const sourceTotals = { poll: 0, vendor_history: 0, other: 0, pre_epoch: 0, bad: 0 };
  const accounts = [];
  for (const pin of [...accountPins].sort()) {
    const primary = primaryWindow(report, pin, cfg);
    const window = primary ? primary.window : null;
    const mult = primary ? primary.mult : null;
    const acc = {
      pin, window, multiplier: mult, intervals: 0, sum_delta: 0, sum_tokens: 0,
      quota_month: null, low_sample: true, sample_note: null, status: 'not_estimable',
      reasons: [], sources: { live: 0, poll: 0, vendor_history: 0 },
      dropped: null, models: [], same_value_run_max: 0,
      long_span_intervals: 0, intervals_detail: [],
      // A-22 / D-67 (v1.1.0): two ADDITIVE display fields for the usage
      // progress bar. They price nothing — the estimator computes them here so
      // the page never derives a number from raw points. Both start null and
      // every status branch below therefore carries them (null = 不渲染进度条,
      // 0 = a real 0% that must be shown).
      current_used_pct: null,
      resets_at: null,
    };
    if (!window || mult === null) {
      acc.reasons.push('no_month_window');
      accounts.push(acc);
      continue;
    }
    const { points: rawPoints, excluded } = livePoints(snap, pin, window, startUs);
    // A-17 (v0.8.2): derive gap_before from the at_us already on each point.
    // No collector/snapshot/schema change — the stamp lives only in memory.
    const points = markSamplingGaps(rawPoints, intervalSeconds);
    for (const key of Object.keys(sourceTotals)) sourceTotals[key] += excluded[key] || 0;
    acc.sources.live = points.length;
    acc.sources.poll = excluded.poll;
    acc.sources.vendor_history = excluded.vendor_history;
    acc.same_value_run_max = sameValueRunMax(points);
    // A-22 / D-67: the NEWEST live reading's usage, clamped to 0–100. `left` is
    // the REMAINING percentage, so used = 100 - left. `resets_at` is the last
    // point that actually carried a reset stamp (fmtTs), never invented for a
    // series that has none.
    if (points.length) {
      const last = points[points.length - 1];
      const used = 100 - Number(last.left);
      if (Number.isFinite(used)) {
        acc.current_used_pct = r6(Math.max(0, Math.min(100, used)));
      }
      for (let i = points.length - 1; i >= 0; i -= 1) {
        const rv = points[i].resets_at;
        if (rv !== null && rv !== undefined && Number.isFinite(Number(rv))) {
          acc.resets_at = fmtTs(Number(rv));
          break;
        }
      }
    }
    if (!points.length) {
      acc.reasons.push('no_live_interval_source');
      accounts.push(acc);
      continue;
    }
    const rows = rowsByPin.get(pin) || [];
    const { intervals, dropped, transition_points } = v2Intervals({ points, rows, basis });
    acc.dropped = dropped;
    acc.transition_points = transition_points;
    // A-19 / D-64 (v0.9.0): additive display field. Every number the layer-3
    // 统计明细 table shows is precomputed HERE so the renderer never derives a
    // number from raw data (SPEC: 「不要在前端二次计算」). `folded` = 本段折算
    // = tokens / delta × multiplier — the per-segment T/Δ that, summed, is the
    // cumulative month quota (it is NOT itself summed into the quota).
    acc.intervals_detail = intervals.map((iv) => ({
      t0: fmtTs(iv.t0), t1: fmtTs(iv.t1),
      old_pct: iv.old_pct, new_pct: iv.new_pct,
      delta_pct: r6(iv.delta * 100),
      model: iv.model, tokens: iv.tokens,
      folded: r6(iv.tokens / iv.delta * mult),
      span_seconds: iv.span_seconds,
    }));
    // A-17 / D-62 #7 honesty: interval count + span median/max. When spans
    // differ greatly the numbers here show it — never dressed as one precision.
    const spans = intervals.map((iv) => iv.span_seconds).sort((a, b) => a - b);
    acc.span_median_seconds = spans.length
      ? (spans.length % 2 ? spans[(spans.length - 1) / 2]
        : (spans[spans.length / 2 - 1] + spans[spans.length / 2]) / 2) : null;
    acc.span_max_seconds = spans.length ? spans[spans.length - 1] : null;
    // A-17 (v0.8.2, SPEC cccac34): additive per-account count of intervals
    // whose span exceeds 6 h — the signal QA F-5 wanted instead of a run.
    acc.long_span_intervals = spans
      .filter((s) => s > LOW_SAMPLE_SPAN_SECONDS).length;
    acc.intervals = intervals.length;
    acc.sum_delta = r6(intervals.reduce((s, iv) => s + iv.delta, 0));
    acc.sum_tokens = Math.trunc(intervals.reduce((s, iv) => s + iv.tokens, 0));
    if (intervals.length < V2_GATE.intervals || !(acc.sum_delta > 0)) {
      // Zero/negative-Δ segments are dropped by the interval builder, so a
      // flat or rebounding series ends here with 0 intervals. Name that
      // honestly: Δ<=0 cannot be priced regardless of the low gate.
      if ((dropped.zero_delta > 0 || dropped.negative_delta > 0)
          && intervals.length === 0) {
        acc.reasons.push('sum_delta_non_positive');
      } else {
        acc.reasons.push(intervals.length < V2_GATE.intervals
          ? 'too_few_intervals' : 'sum_delta_non_positive');
      }
      accounts.push(acc);
      continue;
    }
    acc.quota_month = cumulativeQuota(intervals, mult);
    acc.status = acc.quota_month === null ? 'not_estimable' : 'ok';
    if (acc.quota_month === null) {
      acc.reasons.push('no_positive_tokens');
      accounts.push(acc);
      continue;
    }
    // A-17 (v0.8.2): the badge now keys off the MAX span, not the median.
    acc.low_sample = lowSample(intervals.length, acc.sum_delta, acc.span_max_seconds);
    acc.sample_note = acc.low_sample
      ? `样本少、仅参考：只用 ${intervals.length} 个有效区间，`
        + `ΣΔ=${pyRound(acc.sum_delta * 100, 3)} 个百分点`
      : null;
    // Account × model: one number per model that owns at least one kept segment.
    const byModel = new Map();
    for (const iv of intervals) {
      if (!byModel.has(iv.model)) byModel.set(iv.model, []);
      byModel.get(iv.model).push(iv);
    }
    const tolerance = (cfg && cfg.model_over_account_tolerance)
      ? Number(cfg.model_over_account_tolerance) : 0.001;
    for (const [model, mvs] of [...byModel].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
      const mSumT = mvs.reduce((s, iv) => s + iv.tokens, 0);
      const mSumD = mvs.reduce((s, iv) => s + iv.delta, 0);
      const share = acc.sum_tokens ? mSumT / acc.sum_tokens : 0;
      let quota = cumulativeQuota(mvs, mult);
      // A model's quota is its share of the account quota and may never exceed
      // it (D-10/D-22, carried by D-57): withdraw, never publish an over-quota.
      let withdrawn = false;
      if (quota !== null && quota > acc.quota_month * (1 + tolerance)) {
        withdrawn = true;
        quota = null;
      }
      acc.models.push({
        model, tokens: Math.trunc(mSumT), sum_delta: r6(mSumD),
        intervals: mvs.length, share_pct: r6(share * 100),
        quota_month: quota, low_sample: lowSample(mvs.length, mSumD),
        withdrawn_for_exceeding_account: withdrawn,
      });
    }
    accounts.push(acc);
  }
  return {
    method: 'v2-cumulative-live',
    gate: { intervals: V2_GATE.intervals, sum_delta_gt: 0 },
    basis, interval_seconds: intervalSeconds,
    accounts, source_excluded_totals: sourceTotals,
    ready: accounts.some((a) => a.status === 'ok'),
  };
}
