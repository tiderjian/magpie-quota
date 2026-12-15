// ADR-0002 edge-interval estimator — a port of mqproto/intervals.py.
//
// The estimator is the acceptance core of this plugin: it must produce the same
// numbers as the Python prototype on the same snapshot. Every function here is
// pure (no clock, no network, no environment) and the ordering of every list is
// fixed, because ordering is where a silent divergence would hide.
//
// Time is epoch microseconds (see time.js), so an interval's `t0`/`t1`,
// `delta` and `span_seconds` come out of the same arithmetic as CPython's
// `datetime` minus `datetime`.

import {
  addSeconds, median, pyRound, pySum, spanSeconds, sortedStrings, fmtTs, fmtTsSeconds,
} from './time.js';

export const DROPPED_KEYS = ['flat', 'outside_log', 'no_tokens', 'no_reading', 'no_instance', 'sliding',
  'cap_rise', 'cap_cut'];

function r6(x) {
  return x === null || x === undefined ? null : pyRound(x, 6);
}

function bisectRight(times, value) {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (value < times[mid]) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** epsilon for the boundary band: median gap between adjacent requests. */
export function requestGapEpsilon(times, cfg) {
  const n = times.length;
  if (n < Number(cfg.boundary_epsilon_min_requests)) {
    return [Number(cfg.boundary_epsilon_fallback_seconds), 'fallback_too_few_requests'];
  }
  const gaps = [];
  for (let i = 1; i < n; i += 1) {
    const g = spanSeconds(times[i - 1], times[i]);
    if (g > 0) gaps.push(g);
  }
  if (!gaps.length) return [Number(cfg.boundary_epsilon_fallback_seconds), 'fallback_no_gaps'];
  return [Math.max(median(gaps), 0), 'median_request_gap'];
}

/** Merge instance keys that differ by less than `tol` seconds (vendor jitter). */
function canonical(keys, tol) {
  const uniq = [];
  const out = [];
  for (const k of keys) {
    if (k === null || k === undefined) {
      out.push(null);
      continue;
    }
    let hit = null;
    for (const u of uniq) {
      if (Math.abs(spanSeconds(u, k)) <= tol) {
        hit = u;
        break;
      }
    }
    if (hit === null) {
      uniq.push(k);
      hit = k;
    }
    out.push(hit);
  }
  return out;
}

function emptyDropped() {
  return {
    flat: 0, outside_log: 0, no_tokens: 0, no_reading: 0, no_instance: 0, sliding: 0,
    cap_rise: 0, cap_cut: 0,
  };
}

/**
 * The vendor's own window length, read off `resets - start` when present (D-19).
 *
 * Only used to scale the rolling-window tolerance. A line that carries neither
 * stamp has no known length and the tolerance falls back to a fraction of the
 * drift itself, which is the conservative choice.
 */
function windowLengthSeconds(dated) {
  const lens = [];
  for (const p of dated) {
    if (p.resets !== null && p.resets !== undefined
        && p.start !== null && p.start !== undefined) {
      lens.push(spanSeconds(p.start, p.resets));
    }
  }
  if (!lens.length) return null;
  return Number(median(lens));
}

/**
 * Do the resets advance exactly with the clock? Then the window rolls (D-19).
 *
 * The sampler stamps `start_source = 'sliding_window'`, but the estimator cannot
 * depend on a marker an older export may not carry: the evidence is in the
 * readings themselves. A fixed window keeps its reset (moved 0) until the
 * instance boundary, where it jumps by a whole window length; a rolling one
 * moves by exactly the time that passed, on *every* pair.
 *
 * Every adjacent pair is judged, never the first and the last point: a fixed
 * window sampled sparsely enough to span one boundary has `last - first`
 * resets move by a whole window too, which reads as a roll.
 *
 * The tolerance is a fraction of the window's own length plus a small absolute
 * jitter floor, **capped at half the observed drift**. The cap is the point: an
 * absolute 60s floor is larger than the drift of a 30-59s sampling rhythm, so
 * `|0 - drift| <= 60` held for every pair of a fixed window and the whole line
 * was reported as rolling. A tolerance can never reach the drift it judges.
 */
export function slidingLine(points, cfg) {
  const dated = points.filter((p) => p.at !== null && p.at !== undefined
    && p.resets !== null && p.resets !== undefined);
  if (dated.length < 2) return false;
  dated.sort((a, b) => a.at - b.at);
  const jitter = Number(cfg.sliding_jitter_seconds);
  const fraction = Number(cfg.sliding_tolerance_fraction);
  const length = windowLengthSeconds(dated);
  let close = 0;
  let pairs = 0;
  for (let i = 1; i < dated.length; i += 1) {
    const a = dated[i - 1];
    const b = dated[i];
    const drift = spanSeconds(a.at, b.at);
    if (drift <= 0) continue;
    const moved = spanSeconds(a.resets, b.resets);
    let tol = Math.max(jitter, fraction * (length ?? drift));
    tol = Math.min(tol, drift / 2.0);
    pairs += 1;
    if (Math.abs(moved - drift) <= tol) close += 1;
  }
  if (!pairs) return false;
  return close / pairs >= Number(cfg.sliding_close_fraction);
}

/** Cut one history line into edge intervals, per window instance. */
export function splitIntervals(points, cfg) {
  const tol = Number(cfg.instance_tolerance_seconds);
  const maxIv = Number(cfg.max_interval_seconds);
  let pts = points.filter((p) => p.at !== null && p.at !== undefined);
  pts.sort((a, b) => a.at - b.at);
  // D-13: a rolling window has no instance, so cutting the series on `resets`
  // would manufacture one instance per burst. Those points are set aside and
  // produce no interval: a rolling window's percentage drop is consumption
  // *minus* the usage that expired.
  const sliding = slidingLine(pts, cfg) ? [...pts]
    : pts.filter((p) => p.start_source === 'sliding_window');
  if (sliding.length) pts = pts.filter((p) => !sliding.includes(p));
  const keys = pts.map((p) => (p.resets ?? p.start ?? null));
  const canon = canonical(keys, tol);

  const groups = new Map();
  const dropped = emptyDropped();
  dropped.sliding = sliding.length;
  for (let i = 0; i < pts.length; i += 1) {
    const k = canon[i];
    if (k === null) {
      dropped.no_instance += 1;
      continue;
    }
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(pts[i]);
  }

  // D-20: the reference step of an *instance*, used only to call a downward
  // jump an outlier. Never a gate on its own: a burst of real consumption is
  // still consumption unless it dwarfs every other step of the same instance.
  const medianStep = new Map();
  for (const [k, seq] of groups) {
    const steps = [];
    for (let i = 1; i < seq.length; i += 1) {
      const a = seq[i - 1].left;
      const b = seq[i].left;
      if (a === null || a === undefined || b === null || b === undefined) continue;
      const s = (Number(a) - Number(b)) / 100.0;
      if (s > 0) steps.push(s);
    }
    medianStep.set(k, steps.length ? Number(median(steps)) : null);
  }
  const cutMin = Number(cfg.cap_cut_min_delta);
  const cutRatio = Number(cfg.cap_cut_step_ratio);

  const intervals = [];
  let instances = 0;
  let longEdges = 0;
  const capChanged = { rise: 0, cut: 0 };
  let capSuspects = 0;
  for (const [k, seq] of groups) {
    instances += 1;
    seq.sort((a, b) => a.at - b.at);
    for (let i = 1; i < seq.length; i += 1) {
      const p0 = seq[i - 1];
      const p1 = seq[i];
      const l0 = p0.left ?? null;
      const l1 = p1.left ?? null;
      if (l0 === null || l1 === null) {
        dropped.no_reading += 1;
        continue;
      }
      const delta = (Number(l0) - Number(l1)) / 100.0;
      const span = spanSeconds(p0.at, p1.at);
      if (delta < 0) {
        // D-20: the reading went UP. Not a re-read and not consumption; its
        // tokens are not entered, nor carried (the next move is priced on the
        // new scale, so carrying would double the rate).
        dropped.cap_rise += 1;
        capChanged.rise += 1;
        intervals.push({ t0: p0.at, t1: p1.at, delta: 0.0, span_seconds: span,
          cap_changed: 'rise', cap_delta: r6(-delta),
          reading_from: Number(l0), reading_to: Number(l1), instance: k });
        continue;
      }
      if (delta === 0) {
        // no reading movement at all; the tokens spent here are real and
        // belong to the next move of the same instance
        dropped.flat += 1;
        intervals.push({ t0: p0.at, t1: p1.at, delta: 0.0, span_seconds: span, flat: true, instance: k });
        continue;
      }
      const med = medianStep.get(k) ?? null;
      // D-20, first of two stages: an outlier of its own instance is a
      // *suspect*. `annotate` decides, because the discriminator is the tokens:
      // a cap that was lowered inflates delta while the tokens of that interval
      // stay ordinary, so the implied rate collapses.
      const suspect = delta >= cutMin && (med === null || delta >= cutRatio * med);
      // D-9: a long edge is kept for the account level and counted separately;
      // only a model-level number refuses it. It is not "dropped".
      const longEdge = span > maxIv;
      if (longEdge) longEdges += 1;
      // A-19 / v0.9.1: additive display fields for the 统计明细 table. `left`
      // is the REMAINING percentage, so used = 100 - left. These ride beside
      // the priced fields and price nothing; the golden report never serialises
      // the raw interval objects, so the reference comparison is unaffected.
      const iv = { t0: p0.at, t1: p1.at, delta, span_seconds: span, instance: k, long: longEdge,
        old_pct: r6(100 - Number(l0)), new_pct: r6(100 - Number(l1)) };
      if (suspect) {
        iv.cap_suspect = true;
        iv.median_step = med === null ? null : r6(med);
        capSuspects += 1;
      }
      intervals.push(iv);
    }
  }
  intervals.sort((a, b) => (a.t0 - b.t0) || (a.t1 - b.t1));
  return {
    intervals, dropped, instances, long_edges: longEdges,
    sliding_points: sliding.length, points: pts.length + sliding.length,
    cap_changed: capChanged, cap_suspects: capSuspects,
    max_interval_used: maxIv,
  };
}

/** One row's tokens under `basis` (D-24: `reasoning` is never added). */
function rowTokens(r, basis) {
  const io = Number(r.in || 0) + Number(r.out || 0);
  if (basis === 'tokens_total') {
    return io + Number(r.cache_read || 0) + Number(r.cache_write || 0);
  }
  return io;
}

/**
 * Successful tokens per model in `(t0, t1]`, counted under `basis`.
 *
 * The interval set is defined by the readings (`delta`), not by the token
 * basis: the same edges are kept, only the numerator changes. That is what
 * makes `tokens_io` (the old basis) comparable with `tokens_total` on the same
 * batch instead of on a re-selected one.
 */
function modelTokens(rows, times, t0, t1, basis = 'tokens_total') {
  const i0 = bisectRight(times, t0);
  const i1 = bisectRight(times, t1);
  const per = new Map();
  for (let i = i0; i < i1; i += 1) {
    const r = rows[i];
    if (r.status !== 200) continue;
    const tok = rowTokens(r, basis);
    if (tok <= 0) continue;
    const m = r.model || '(unknown)';
    per.set(m, (per.get(m) || 0) + tok);
  }
  return per;
}

function sumValues(map) {
  let total = 0;
  for (const v of map.values()) total += v;
  return total;
}

/**
 * Attach per-model tokens to every interval and drop the unusable ones.
 *
 * Flat intervals (`delta == 0`) carry no reading movement, but the tokens spent
 * inside them belong to the *next* move of the same instance, so they are merged
 * into it (dropping them alone understated the Month by 39% on the real
 * snapshot).
 *
 * A `cap_changed` interval (D-20) is the opposite case: the scale moved, so
 * nothing spent inside it can be priced against either side. Its tokens are not
 * entered, and any tokens already waiting in the flat carry are discarded rather
 * than merged into the next move — merging them would price a whole burst at the
 * new cap.
 *
 * A downward outlier arrives as `cap_suspect` and is decided here, because the
 * discriminator needs the tokens: when the cap is lowered, `delta` is inflated
 * while the interval's tokens are unchanged, so `tokens/delta` collapses against
 * the same instance's median rate. Above that rate the edge is ordinary
 * consumption and is kept (`cap_suspect_cleared`). With no ordinary edge to
 * compare against, the edge cannot be shown to be a cap change and is kept.
 */
export function annotate(intervals, rows, times, logFrom, logTo, cfg) {
  const kept = [];
  const basis = cfg.tokens_basis || 'tokens_total';
  const dropped = { outside_log: 0, no_tokens: 0, cap_rise: 0, cap_cut: 0 };
  let deltaUnexplained = 0.0;
  const carry = new Map();
  let carriedTokens = 0;
  const capEvents = [];
  let capSuspectCleared = 0;

  // first pass: the reference rate of each instance, from its ordinary moving
  // edges only (a flat edge has no rate, a rising one has no meaning)
  const reference = new Map();
  for (const iv of intervals) {
    if (iv.cap_changed || iv.cap_suspect || iv.flat) continue;
    if (!iv.delta) continue;
    const per0 = modelTokens(rows, times, iv.t0, iv.t1, basis);
    const total0 = sumValues(per0);
    if (total0 > 0) {
      if (!reference.has(iv.instance)) reference.set(iv.instance, []);
      reference.get(iv.instance).push(total0 / iv.delta);
    }
  }
  const medianRate = new Map();
  for (const [k, v] of reference) medianRate.set(k, Number(median(v)));
  const cutRateRatio = Number(cfg.cap_cut_rate_ratio);

  for (const iv0 of intervals) {
    const inst = iv0.instance;
    if (logFrom !== null && logFrom !== undefined && iv0.t1 <= logFrom) {
      dropped.outside_log += 1;
      continue;
    }
    if (logTo !== null && logTo !== undefined && iv0.t0 >= logTo) {
      dropped.outside_log += 1;
      continue;
    }
    let iv = iv0;
    const per = modelTokens(rows, times, iv.t0, iv.t1, basis);
    let total = sumValues(per);
    if (iv.cap_suspect) {
      // D-20, second stage: is the delta inflated relative to the tokens?
      const ref = medianRate.has(inst) ? medianRate.get(inst) : null;
      const implied = (total > 0 && iv.delta) ? total / iv.delta : null;
      if (ref !== null && ref !== undefined && implied !== null && implied < ref / cutRateRatio) {
        iv = { ...iv, cap_changed: 'cut' };
      } else {
        capSuspectCleared += 1;
      }
    }
    if (iv.cap_changed) {
      // D-20: not entered, not carried. A rise says the cap moved; a suspicious
      // fall that the tokens confirm says the same; in both cases T/delta in
      // this interval has no meaning.
      dropped[`cap_${iv.cap_changed}`] += 1;
      const pending = carry.get(inst) ?? null;
      carry.delete(inst);
      capEvents.push({
        direction: iv.cap_changed,
        at: fmtInstance(iv.t1),
        instance: fmtInstance(inst),
        cap_delta: iv.cap_delta ?? null,
        reading_from: iv.reading_from ?? null,
        reading_to: iv.reading_to ?? null,
        span_seconds: iv.span_seconds ?? null,
        tokens_not_entered: total,
        // flat tokens waiting when the scale moved: they are discarded, not
        // carried (see docstring)
        flat_tokens_discarded: pending ? sumValues(pending) : 0,
      });
      continue;
    }
    if (iv.flat) {
      if (total) {
        const merged = carry.get(inst) || new Map();
        for (const [m, v] of per) merged.set(m, (merged.get(m) || 0) + v);
        carry.set(inst, merged);
      }
      continue;
    }
    if (total <= 0) {
      dropped.no_tokens += 1;
      deltaUnexplained += iv.delta;
      continue;
    }
    const pending = carry.get(inst);
    if (pending) {
      carry.delete(inst);
      for (const [m, v] of pending) per.set(m, (per.get(m) || 0) + v);
      total = sumValues(per);
      carriedTokens += sumValues(pending);
    }
    const out = { ...iv };
    out.tokens_by_model = per;
    out.tokens = total;
    const names = sortedStrings(per.keys());
    let dominant = names[0];
    for (const m of names) if (per.get(m) > per.get(dominant)) dominant = m;
    out.dominant_model = dominant;
    out.dominant_tokens = per.get(dominant);
    out.dominant_share = out.dominant_tokens / total;
    kept.push(out);
  }
  let trailing = 0;
  for (const v of carry.values()) trailing += sumValues(v);
  return { intervals: kept, dropped, delta_unexplained: deltaUnexplained,
    flat_tokens_carried: carriedTokens, flat_tokens_trailing: trailing,
    cap_events: capEvents, cap_suspect_cleared: capSuspectCleared };
}

/** `sum(T)/sum(delta)` per window instance — the dispersion D-8 needs. */
export function instanceGroups(intervals, model = null) {
  const groups = new Map();
  for (const iv of intervals) {
    if (!groups.has(iv.instance)) groups.set(iv.instance, { n: 0, sum_delta: 0.0, sum_tokens: 0 });
    const g = groups.get(iv.instance);
    g.n += 1;
    g.sum_delta += iv.delta;
    g.sum_tokens += model === null ? iv.tokens : (iv.tokens_by_model.get(model) || 0);
  }
  const out = [];
  for (const [k, g] of groups) {
    const whole = g.sum_delta ? g.sum_tokens / g.sum_delta : null;
    out.push({ instance: fmtInstance(k), n: g.n, sum_delta: r6(g.sum_delta),
      sum_tokens: Math.trunc(g.sum_tokens), whole: whole === null ? null : r6(whole) });
  }
  out.sort((a, b) => (a.instance === b.instance ? 0 : (a.instance || '') < (b.instance || '') ? -1 : 1));
  return out;
}

function fmtInstance(us) {
  if (us === null || us === undefined) return null;
  const sec = Math.floor(us / 1000000);
  const d = new Date(sec * 1000);
  const pad = (n, w) => String(n).padStart(w, '0');
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1, 2)}-${pad(d.getUTCDate(), 2)}`
    + `T${pad(d.getUTCHours(), 2)}:${pad(d.getUTCMinutes(), 2)}:${pad(d.getUTCSeconds(), 2)}Z`;
}

/** Boundary band over the aggregated tokens (ADR-0002 §1.6). */
function band(intervals, model, epsilon, rows, times, basis = 'tokens_total') {
  const sumDelta = pySum(intervals.map((iv) => iv.delta));
  if (!sumDelta) return [null, null, 0.0];
  let lowT = 0.0;
  let highT = 0.0;
  let corrections = 0.0;
  for (const iv of intervals) {
    const t = model === null ? iv.tokens : (iv.tokens_by_model.get(model) || 0);
    const bIn = modelTokens(rows, times, iv.t0, addSeconds(iv.t0, epsilon), basis);
    const bOut = modelTokens(rows, times, iv.t1 - addSeconds(0, epsilon), iv.t1, basis);
    let cIn;
    let cOut;
    if (model === null) {
      cIn = sumValues(bIn);
      cOut = sumValues(bOut);
    } else {
      cIn = bIn.get(model) || 0;
      cOut = bOut.get(model) || 0;
    }
    corrections += cIn + cOut;
    lowT += t - cIn - cOut;
    highT += t + cIn + cOut;
  }
  const low = lowT > 0 ? lowT / sumDelta : null;
  return [low, highT / sumDelta, corrections];
}

/** The intervals that belong to the current instance (D-8). */
export function scopeToInstance(intervals, targets, tol) {
  if (targets === null || targets === undefined) return [...intervals];
  let cands = Array.isArray(targets) ? targets : [targets];
  cands = cands.filter((c) => c !== null && c !== undefined);
  if (!cands.length) return [...intervals];
  return intervals.filter((iv) => cands.some((c) => Math.abs(spanSeconds(iv.instance, c)) <= tol));
}

/** How much of the batch rests on short edges vs the long layer (D-9). */
function classTotals(intervals, model) {
  const out = {};
  for (const [label, want] of [['short', false], ['long', true]]) {
    const sel = intervals.filter((iv) => Boolean(iv.long) === want);
    out[label] = {
      n: sel.length,
      sum_delta: r6(pySum(sel.map((iv) => iv.delta))),
      sum_tokens: Math.trunc(pySum(sel.map(
        (iv) => (model === null ? iv.tokens : (iv.tokens_by_model.get(model) || 0))))),
    };
  }
  return out;
}

/** One interval block: `sum(tokens)/sum(delta)` plus gates and band. */
export function summarise(intervals, opts) {
  const { cfg, model = null, epsilon = 60.0, rows = null, times = null, currentInstance = null } = opts;
  const dominance = Number(cfg.interval_dominance);
  let used;
  if (model === null) {
    used = [...intervals];
  } else {
    used = intervals.filter((iv) => !iv.long && iv.dominant_model === model
      && iv.dominant_share >= dominance);
  }
  const scoped = scopeToInstance(used, currentInstance, Number(cfg.instance_tolerance_seconds));
  const sumDelta = pySum(scoped.map((iv) => iv.delta));
  const sumTokens = pySum(scoped.map(
    (iv) => (model === null ? iv.tokens : (iv.tokens_by_model.get(model) || 0))));
  const n = scoped.length;
  const shareMedian = median(scoped.map((iv) => iv.dominant_share));
  const floor = Number(cfg.interval_sum_delta_floor);
  const minN = Number(cfg.interval_min_count);
  const reasons = [];
  const gates = {
    sum_delta_ok: sumDelta >= floor,
    interval_count_ok: n >= minN,
    share_ok: Boolean(scoped.length) && (model === null
      || (shareMedian !== null && shareMedian >= dominance)),
  };
  let whole = null;
  let low = null;
  let high = null;
  let boundaryWide = false;
  let instLow = null;
  let instHigh = null;
  if (!gates.sum_delta_ok) reasons.push('sum_delta_low');
  if (!gates.interval_count_ok) reasons.push('too_few_intervals');
  if (!gates.share_ok && model !== null) reasons.push('no_dominant_interval');
  const groups = instanceGroups(used, model);
  const vals = groups.filter((g) => g.whole !== null && g.sum_tokens > 0 && g.sum_delta > 0)
    .map((g) => g.whole);
  // D-37 #2 / D-28: the threshold is the declared config key, not a literal 2.
  // `instance_band_min_instances` was declared, dumped into `meta.config` and
  // read by nothing but… nothing. Same value, so no number moves; the knob is
  // simply real now (and `tests/config_guard.test.js` fails on a key like it).
  if (vals.length >= Number(cfg.instance_band_min_instances)) {
    instLow = Math.min(...vals);
    instHigh = Math.max(...vals);
  }
  if (gates.sum_delta_ok && gates.interval_count_ok && gates.share_ok) {
    whole = sumTokens / sumDelta;
    if (rows !== null && times !== null) {
      [low, high] = band(scoped, model, epsilon, rows, times,
        cfg.tokens_basis || 'tokens_total');
    }
    boundaryWide = low === null;
    if (boundaryWide) reasons.push('boundary_wide');
  }
  // D-8 / ADR-0002 §3: with no point estimate there is nothing to be uncertain
  // *about*, so no band is published at all — a null value with a 250x range
  // beside it reads as a result. The instance series stays as evidence.
  const classes = classTotals(scoped, model);
  let bandLow = null;
  let bandHigh = null;
  let bandWithdrawn = null;
  if (whole !== null) {
    const lows = [low, instLow].filter((x) => x !== null && x !== undefined);
    const highs = [high, instHigh].filter((x) => x !== null && x !== undefined);
    if (lows.length) bandLow = Math.min(...lows);
    if (highs.length) bandHigh = Math.max(...highs);
  } else {
    bandWithdrawn = 'no_point_estimate';
  }
  gates.boundary_ok = Boolean(whole !== null && !boundaryWide);
  const byModel = new Map();
  for (const iv of scoped) {
    for (const [m, v] of iv.tokens_by_model) byModel.set(m, (byModel.get(m) || 0) + v);
  }
  const byModelSorted = {};
  for (const m of sortedStrings(byModel.keys())) byModelSorted[m] = Math.trunc(byModel.get(m));
  return {
    method: 'interval',
    model,
    n,
    sum_delta: r6(sumDelta),
    sum_tokens: Math.trunc(sumTokens),
    sum_tokens_by_model: byModelSorted,
    // which basis those tokens are counted in (D-24): the block is the same
    // batch either way, only the numerator changes
    tokens_basis: cfg.tokens_basis || 'tokens_total',
    median_dominant_share: shareMedian === null ? null : r6(shareMedian),
    max_interval_used: cfg.max_interval_seconds,
    boundary_epsilon_seconds: pyRound(Number(epsilon), 3),
    whole: whole === null ? null : r6(whole),
    band_low: bandLow === null ? null : r6(bandLow),
    band_high: bandHigh === null ? null : r6(bandHigh),
    band_withdrawn: bandWithdrawn,
    boundary_wide: boundaryWide,
    band_source: {
      boundary: [low === null ? null : r6(low), high === null ? null : r6(high)],
      instances: whole !== null ? [instLow, instHigh] : [null, null],
      used: whole !== null ? 'union' : 'none',
    },
    scope: currentInstance !== null ? 'current_instance' : 'all_instances',
    current_instance: fmtInstance(currentInstance),
    // D-8 dispersion lives on the *window's* instances, not on the batch; it
    // stays visible when the batch itself cannot be estimated
    instance_series: groups,
    instance_count: groups.length,
    // C2: the classes describe the *same* batch as n / ΣΔ / ΣT (the headline),
    // so short.n + long.n == n and the sums add up
    classes,
    long_edges: classes.long.n,
    // D-14: the only independent check left — same rate in both halves?
    stability: stability(scoped, model, cfg),
    long_included: model === null,
    gates,
    reasons,
  };
}

/** D-27: the three spans, fixed by ruling — not a configurable knob.
 *
 * A configurable list would let a caller choose the three spans that happen to
 * agree, which is the false precision this rule exists to remove.
 */
export const SENSITIVITY_DAYS = [1, 7, 14];

/**
 * D-32 #1: a span longer than the window it measures cannot be a sample.
 *
 * A `7 days` account can never see a 14-day span that stays inside one instance
 * (an instance is at most one window long), so the 14-day row was a permanent
 * placeholder that only turned `ratio_median` into `null`. A span is kept only
 * when it fits in the window; `null` means "the window length is unknown", and
 * then the ruling's list is left untouched. `5 hours` keeps no span at all: a
 * 5-hour reading is never converted into a month (D-13), so it has no method
 * sensitivity either — `methodSensitivity` returns `null` rather than an empty
 * block of nulls.
 */
export function spansForWindow(windowSeconds) {
  if (windowSeconds === null || windowSeconds === undefined) return [...SENSITIVITY_DAYS];
  const limit = Number(windowSeconds);
  return SENSITIVITY_DAYS.filter((d) => Number(d) * 86400 <= limit);
}

function medianOf(values) {
  return values.length ? Number(median(values)) : null;
}

/**
 * How far the month quota moves when the analysis window changes (D-27).
 *
 * QA's independent recomputation showed the *same* data giving 0.55B-6.82B on a
 * 1-day window, 1.48B-6.13B on 7 days and 1.69B-4.26B on 14 days, while this
 * estimator published only the boundary/instance band of one window length
 * (+-0.27% on acc-1). That band is narrow because it answers "how precisely
 * were these edges read", not "does the method itself decide the answer".
 *
 * So each span is evaluated the way QA did: **at every position**, not only at
 * the reading. For span `D`, every interval end `a` is an anchor and the
 * estimate is `sum(T) / sum(delta) * mult` over the edges that end in
 * `(a - D days, a]` — "what would the number have been if I had used the last
 * D days, asked at each moment I could have asked". An anchor that does not
 * clear the ordinary gates (`n >= interval_min_count`,
 * `sum_delta >= interval_sum_delta_floor`, `sum(T) > 0`) is not a sample and is
 * counted nowhere: a short span is not a smaller answer, it is no answer.
 *
 * Per span: `quota_month` is the median across its anchors, `low`/`high` are
 * the min/max (so a span's band always contains its own point), `n` is the
 * number of *anchor positions* (not intervals), `sum_delta` is the median
 * Sigma-delta per anchor, and `cv` is the coefficient of variation of the
 * anchor estimates (population form). The reported `cv` is the **worst span's**:
 * the noisiest window length is what decides how much the method can be
 * trusted, and averaging three CVs would hide it.
 *
 * Why anchors instead of one trailing window: anchored at the reading only,
 * acc-1 gives 3.93B (7d) / 4.04B (14d) — a 1.03x spread, which would leave the
 * published band looking precise. The dispersion QA measured is real and it
 * lives *between positions*, so a span has to be sampled along the series.
 *
 * Each span's `low`/`high` is the spread of its *anchor estimates*, not a
 * boundary band: the boundary epsilon answers "how precisely was this edge
 * read" (a fraction of one percentage point), while this is about the method
 * itself.
 *
 * Two numbers, two questions (D-30 — this is where v0.4.0 went wrong):
 *
 *   * `ratio_median` = max/min of the three **spans' point estimates**. That
 *     answers "does the choice of window length move the answer", which is what
 *     a reader is being warned about, and on acc-1 it is 1.19x;
 *   * `ratio_extremes` = max(span high)/min(span low), i.e. the extreme of the
 *     anchor positions. That was v0.4.0's headline "11.85x", and it measures
 *     the *dispersion of position*, not the choice of span. It is kept, renamed
 *     and explained, and it never widens the published band. With fewer than
 *     two valid spans it is `null`: one span's own spread is not a difference
 *     between window lengths (D-36 #1 — earlier comments here cited D-31/D-35 #4,
 *     which is not where the ruling was made).
 *
 * `cv` (population form, worst span) is used for one thing only: the badge
 * (`sensitivity_cv_wide` / `sensitivity_cv_reference_only`).
 *
 * B-10 / D-30: a span may not reach across a window reset. The caller passes
 * the **current instance's** intervals (D-8 applies here too); an anchor whose
 * `(a - D days, a]` starts before the instance's own start, or whose selected
 * intervals belong to more than one instance, is not a sample — it is a span
 * that would count a previous period's quota as this one's consumption. Such an
 * anchor is skipped and counted in `crossed_resets`; a span with no valid
 * anchor left is `null` with reason `crosses_reset` — it is never given a
 * `x mult` conversion of a shorter span's number.
 */
export function methodSensitivity(intervals, cfg, opts = {}) {
  const asOf = opts.asOf ?? null;
  const mult = Number(opts.mult ?? 1);
  // the current instance's **start** (us). An instance is identified by its
  // reset stamp, so this cannot be inferred from the intervals themselves.
  const instStart = opts.instanceStart ?? null;
  // D-32 #1: the window this number is measured on, in seconds (`Month` is
  // nominal 30 days, `7 days`, `5 hours`), so the spans cannot be longer than
  // the period they describe
  const spans = spansForWindow(opts.windowSeconds ?? null);
  // D-32 #1 / D-13: no span fits inside this window -> nothing to compare.
  // `null`, never an empty block that reads as "0 samples".
  if (!spans.length) return null;
  const floor = Number(cfg.interval_sum_delta_floor);
  const minN = Number(cfg.interval_min_count);
  // vendor jitter, in seconds: two instance stamps closer than this are one
  const tol = Number(cfg.instance_tolerance_seconds) * 1e6;
  const raw = intervals.map((iv) => iv.t1);
  if (asOf !== null) raw.push(asOf);
  const anchors = [...new Set(raw)].sort((a, b) => a - b);
  const anchorsTotal = anchors.length;
  // how old the current instance is, in seconds: the reason a span can be
  // structurally void for a whole cycle (a 7-day span inside a 4-day-old
  // instance is `crosses_reset` at every anchor). Published so a reader can tell
  // that apart from "the data happened to cross a reset".
  const age = instStart === null || instStart === undefined
    || asOf === null || asOf === undefined
    ? null : Math.round((Number(asOf) - Number(instStart)) / 1e6);
  const windows = [];
  for (const days of spans) {
    const ests = [];
    const deltas = [];
    let crossed = 0;
    let skipped = 0;
    for (const a of anchors) {
      const cut = addSeconds(a, -1 * days * 86400);
      const sel = intervals.filter((iv) => iv.t1 > cut && iv.t1 <= a);
      // B-10: a span that crosses a window reset is not a sample. Two ways that
      // happens, and both are checked: the selected intervals come from more
      // than one instance, or the span's own lookback begins before the
      // instance it is measuring began (the data does not cover the span).
      const insts = [];
      for (const iv of sel) {
        if (iv.instance !== null && iv.instance !== undefined) insts.push(Number(iv.instance));
      }
      if (insts.length && Math.max(...insts) - Math.min(...insts) > tol) {
        crossed += 1;
        continue;
      }
      if (instStart !== null && instStart !== undefined && cut < Number(instStart) - tol) {
        crossed += 1;
        continue;
      }
      // `pySum`, not `+=`: CPython 3.12's sum() is compensated for floats
      // (gh-100425), so a naive loop here differs in the last digit and the
      // golden comparison runs at rtol 0
      const sumDelta = pySum(sel.map((iv) => iv.delta));
      const sumTokens = pySum(sel.map((iv) => iv.tokens));
      if (sel.length < minN || sumDelta < floor || sumTokens <= 0) {
        // D-32 #2: the third bucket has a counter. It is still not a sample (a
        // short span is not a smaller answer, it is no answer), but it is no
        // longer invisible.
        skipped += 1;
        continue;
      }
      ests.push(sumTokens / sumDelta);
      deltas.push(sumDelta);
    }
    const row = {
      days, quota_month: null, low: null, high: null, n: ests.length,
      // D-32 #2: n + skipped_insufficient + crossed_resets == anchors_total
      skipped_insufficient: skipped,
      // how many anchor positions B-10 removed (crossing a window reset)
      crossed_resets: crossed,
      // SPEC B-8 names this `delta`; `sum_delta` is the same number under the
      // name the rest of the report already uses for that quantity
      delta: deltas.length ? r6(medianOf(deltas)) : null,
      sum_delta: deltas.length ? r6(medianOf(deltas)) : null, cv: null, reason: null,
    };
    if (!ests.length) {
      // P2-1: say which bucket emptied the row, and say both when both did
      if (crossed && skipped) row.reason = 'crosses_reset_and_insufficient';
      else if (crossed) row.reason = 'crosses_reset';
      else if (skipped) row.reason = 'insufficient_samples';
      else row.reason = 'no_valid_anchors';
    } else {
      row.quota_month = r6(medianOf(ests) * mult);
      row.low = r6(Math.min(...ests) * mult);
      row.high = r6(Math.max(...ests) * mult);
      if (ests.length >= 2) {
        const mean = pySum(ests) / ests.length;
        if (mean) {
          const squares = pySum(ests.map((v) => (v - mean) * (v - mean)));
          row.cv = pyRound(Math.sqrt(squares / ests.length) / mean, 4);
        }
      }
    }
    windows.push(row);
  }
  const cvs = windows.filter((w) => w.cv !== null).map((w) => w.cv);
  const cv = cvs.length ? Math.max(...cvs) : null;
  const valid = windows.filter((w) => w.quota_month !== null);
  const points = valid.map((w) => w.quota_month);
  // D-30: the number the sentence quotes is the ratio of the spans' *point
  // estimates* (what a reader would be told depending on the span), not the
  // ratio of the farthest anchor positions.
  const ratioMedian = points.length >= 2
    ? pyRound(Math.max(...points) / Math.min(...points), 2) : null;
  // kept, renamed and explained: v0.4.0 called this "the answer differs 11.85x",
  // which measured position dispersion inside the spans, not the span choice.
  // D-36 #1: with fewer than two valid spans there is nothing to compare, so
  // both `ratio_median` and `ratio_extremes` are `null` and not published —
  // quoting one span's own high/low ratio would dress that span's spread up as a
  // difference between windows (vendor-a published 1.57x with a single 1-day span in
  // v0.4.2).
  const ratioExtremes = valid.length >= 2
    ? pyRound(Math.max(...valid.map((w) => w.high))
      / Math.min(...valid.map((w) => w.low)), 2) : null;
  const label = spans.map((d) => `${d} 天`).join(' / ');
  const count = { 1: '一', 2: '两', 3: '三' }[spans.length] || String(spans.length);
  let note;
  if (!valid.length) {
    note = '没有任何一档窗口长度能给出数字（跨重置或样本不足），方法敏感性无从谈起';
  } else if (ratioMedian === null) {
    // D-36 #1 (the ruled sentence): one span is not a method comparison, and
    // the remaining span's own spread must not stand in for it
    note = '只有 1 种窗口长度能给出数字，算不出方法差异';
  } else if (ratioMedian <= 1.0) {
    note = `${label}${count}种窗口长度的结论一致（点估计相差 1.00 倍）`;
  } else {
    note = `同一数据换窗口长度，点估计（每档中位数）最多相差 ${ratioMedian.toFixed(2)} 倍`
      + '（D-30；极值比是位置离散的另一回事）';
  }
  const wide = Number(cfg.sensitivity_cv_wide);
  const very = Number(cfg.sensitivity_cv_reference_only);
  let grade;
  if (cv === null) grade = 'unknown';
  else if (cv > very) grade = 'very_wide';
  else if (cv > wide) grade = 'wide';
  else grade = 'ok';
  return {
    windows,
    span_days: spans,
    anchors_total: anchorsTotal,
    instance_age_seconds: age,
    cv,
    ratio_median: ratioMedian,
    ratio_extremes: ratioExtremes,
    grade,
    note,
  };
}

function isoformatUs(us) {
  // Python `datetime.isoformat()` omits the fraction when the instant is whole
  return us % 1000000 === 0 ? fmtTsSeconds(us) : fmtTs(us);
}

/**
 * How far the interval number is from whole-window `T/f` (D-14).
 *
 * This used to be a cross-check, which flattered it: once the long edges are
 * included both methods are computed from the same tokens and the same deltas,
 * so they agree by construction. It stays as a *consistency* note — it tells a
 * reader the two paths were not mixed up — and is never quoted as independent
 * evidence. The independent check is `stability` below.
 */
export function consistency(intervalWhole, windowWhole, cfg) {
  const threshold = Number(cfg.interval_cross_check_threshold);
  if (intervalWhole === null || intervalWhole === undefined
      || windowWhole === null || windowWhole === undefined) {
    return {
      role: 'consistency', window_method_whole: windowWhole ?? null,
      ratio: null, verdict: 'insufficient', threshold,
    };
  }
  const ratio = intervalWhole / windowWhole;
  const verdict = Math.abs(ratio - 1.0) <= threshold ? 'agree' : 'conflict';
  return {
    role: 'consistency', window_method_whole: windowWhole,
    ratio: r6(ratio), verdict, threshold,
  };
}

/**
 * Is the rate the same in the first and the second half of the batch? (D-14)
 *
 * The one check left with real discriminating power. The batch is cut at the
 * midpoint of the interval timestamps; each half gets its own
 * `sum(tokens)/sum(delta)`. A rate that moves by more than `stability_threshold`
 * means the relationship the estimate relies on did not hold for the period — a
 * limit changed, a plan was upgraded, traffic moved to another model. That is a
 * conflict about the *quantity*, so it is reported and the month is demoted
 * rather than averaged away.
 *
 * `insufficient` when either half has no rate of its own.
 */
export function stability(intervals, model, cfg) {
  const threshold = Number(cfg.stability_threshold);
  const used = intervals.filter((iv) => iv.t1 !== null && iv.t1 !== undefined);
  const empty = {
    role: 'stability', verdict: 'insufficient', ratio: null,
    threshold, split_at: null, first: null, second: null,
  };
  if (used.length < 4) return empty;
  used.sort((a, b) => a.t1 - b.t1);
  const mid = used[Math.floor(used.length / 2)].t1;
  const rateOf = (group) => {
    const delta = pySum(group.map((iv) => iv.delta));
    const tokens = pySum(group.map(
      (iv) => (model === null ? iv.tokens : (iv.tokens_by_model.get(model) || 0))));
    return {
      n: group.length, sum_delta: r6(delta), sum_tokens: Math.trunc(tokens),
      rate: delta ? tokens / delta : null,
    };
  };
  const first = rateOf(used.filter((iv) => iv.t1 < mid));
  const second = rateOf(used.filter((iv) => iv.t1 >= mid));
  const out = { ...empty, split_at: isoformatUs(mid), first, second };
  if (!first.n || !second.n || !first.rate || !second.rate) return out;
  const hi = Math.max(first.rate, second.rate);
  const lo = Math.min(first.rate, second.rate);
  const ratio = hi / lo;
  out.ratio = r6(ratio);
  out.verdict = Math.abs(ratio - 1.0) > threshold ? 'conflict' : 'stable';
  if (out.verdict === 'conflict') out.reason = 'rate_unstable';
  return out;
}

/** Interval method vs whole-window `T/f`; never averaged, never picked. */
export function crossCheck(intervalWhole, windowWhole, cfg) {
  const threshold = Number(cfg.interval_cross_check_threshold);
  if (intervalWhole === null || intervalWhole === undefined
      || windowWhole === null || windowWhole === undefined) {
    return { window_method_whole: windowWhole ?? null, ratio: null, verdict: 'insufficient', threshold };
  }
  const ratio = intervalWhole / windowWhole;
  const verdict = Math.abs(ratio - 1.0) <= threshold ? 'agree' : 'conflict';
  return { window_method_whole: windowWhole, ratio: r6(ratio), verdict, threshold };
}
