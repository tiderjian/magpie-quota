// The estimation itself — a port of mqproto/estimate.py (ADR-0001 + ADR-0002).
//
// D-24 (replaces ADR-0001 D-1's basis): the headline counts
// `tokens_total = in + out + cache_read + cache_write`. `reasoning` is never
// added — magpie computes the non-reasoning body as `output - reasoning`
// (`internal/usage/ledger.go:1159`), so it is a subset of `out`. `tokens_io`
// stays a first-class basis and rides along as `alt_basis` on every account and
// model, produced by a second run of this estimator with the knob flipped.
//
// Nothing here reads the clock, the network or the environment: `now` is the
// snapshot's `collected_at`, every window's `as_of` is that card's `read_at`,
// and all lists are sorted before they are returned, so the same snapshot
// always yields the same output — in Python and here.
//
// The port keeps Python's names where a name carries a decision (`f_hist`,
// `whole_io`, `start_source`), because the golden comparison is a comparison of
// those exact fields. Where JS cannot carry a Python type (a datetime), the
// value is epoch microseconds (see time.js), which is the same instant.

import { PROTO_VERSION, REPORT_SCHEMA } from './version.js';
import {
  WINDOW_SECONDS, calendarMult, mergeConfig, nominalSeconds, windowMult,
} from './config.js';
import {
  annotate, consistency, methodSensitivity, requestGapEpsilon, scopeToInstance,
  slidingLine, splitIntervals, summarise,
} from './intervals.js';
import {
  fmtTs, parseTs, addSeconds, pyRound, pyFixed, pyG, pyPercent, spanSeconds, cmpStrings,
  humanTokens, pyFloat,
} from './time.js';

const T_BASIS = ['tokens_total', 'tokens_io'];
// D-24: the other basis, attached to every account and model so a reader can
// see how much of a number is the basis itself. There is no `tokens_all`: it
// added `reasoning`, which already sits inside `out` (double counting).
const ALT_BASIS = { tokens_total: 'tokens_io', tokens_io: 'tokens_total' };
const STRUCTURAL_REASONS = new Set([
  'snapshot_incomplete', 'window_failed', 'reading_unknown', 'amount_window',
  'instance_inconsistent', 'not_read_since_reset', 'history_gap', 'start_stale',
  'coverage_short', 'coverage_short_end', 'sliding_window',
]);
const STAMP_TOLERANCE = 120; // seconds

function r(x, n = 6) {
  if (x === null || x === undefined) return null;
  return pyRound(Number(x), n);
}

function num(v, dflt = null) {
  if (typeof v === 'boolean' || v === null || v === undefined) return dflt;
  if (typeof v === 'number') return Number(v);
  return dflt;
}

/** One aggregate's tokens under `basis` (D-24). */
function basisTokens(d, basis) {
  return basis === 'tokens_total' ? Number(d.tokens_total || 0) : Number(d.tokens_io || 0);
}

function close(a, b) {
  return a !== null && a !== undefined && b !== null && b !== undefined
    && Math.abs(spanSeconds(a, b)) <= STAMP_TOLERANCE;
}

function sortKeys(pin, order, name) {
  return order.indexOf(name) >= 0 ? order.indexOf(name) : 99;
}

/** Sum one account's rows inside one window instance. */
function aggregate(rows, start, asOf) {
  const agg = {
    calls: 0, calls_empty: 0, calls_non_success: 0, calls_before_start: 0,
    calls_after_as_of: 0, tokens_io: 0, tokens_total: 0,
    // B-9: the four components of `tokens_total`, kept apart so the report can
    // say how much of a month quota is cache reading rather than output
    in: 0, out: 0, cache_read: 0, cache_write: 0,
    tokens_non_success_io: 0, tokens_non_success_total: 0, models: new Map(),
  };
  for (const row of rows) {
    const t = parseTs(row.t);
    if (t === null) continue;
    if (start !== null && start !== undefined && t < start) {
      agg.calls_before_start += 1;
      continue;
    }
    if (asOf !== null && asOf !== undefined && t > asOf) {
      agg.calls_after_as_of += 1;
      continue;
    }
    const ioIn = Number(row.in || 0);
    const ioOut = Number(row.out || 0);
    if (row.status !== 200) {
      agg.calls_non_success += 1;
      const ioNs = ioIn + ioOut;
      agg.tokens_non_success_io += ioNs;
      agg.tokens_non_success_total += ioNs + Number(row.cache_read || 0)
        + Number(row.cache_write || 0);
      continue;
    }
    const cr = Number(row.cache_read || 0);
    const cw = Number(row.cache_write || 0);
    if (ioIn + ioOut + cr + cw === 0) {
      // no tokens under any kept basis: magpie counts none for these either.
      // Kept apart so a window of empty rows cannot look like a window of work.
      // (This used to test `in + out` only, which would have hidden a
      // cache-only row now that cache is in the headline.)
      agg.calls_empty += 1;
      continue;
    }
    const io = ioIn + ioOut;
    const total = io + cr + cw;
    agg.calls += 1;
    agg.tokens_io += io;
    agg.tokens_total += total;
    agg.in += ioIn;
    agg.out += ioOut;
    agg.cache_read += cr;
    agg.cache_write += cw;
    const model = row.model || '(unknown)';
    if (!agg.models.has(model)) agg.models.set(model, { tokens_io: 0, tokens_total: 0, calls: 0 });
    const m = agg.models.get(model);
    m.tokens_io += io;
    m.tokens_total += total;
    m.calls += 1;
  }
  return agg;
}

function pointsFromLine(line) {
  const pts = [];
  for (const p of (line && line.points) || []) {
    const at = parseTs(p.at);
    if (at === null) continue;
    pts.push({
      at, left: num(p.left), start: parseTs(p.start), resets: parseTs(p.resets_at),
      // D-13: the sampler stamps `sliding_window`; losing it here is exactly how
      // a rolling window was turned back into a fixed instance
      start_source: typeof p.start_source === 'string' ? p.start_source : null,
    });
  }
  pts.sort((a, b) => a.at - b.at);
  return pts;
}

/** Which window instance the card's reading belongs to, and its evidence. */
function instanceOf(name, w, hist, cfg, asOf) {
  const out = {
    start: null, start_source: 'unknown', resets_at: null, resets_source: 'unknown',
    f_hist: null, history_points: 0, instance_points: 0, first_left: null,
    last_left: null, last_point_at: null, inconsistent: null, sliding: false,
  };
  const cardResets = parseTs(w.resets_at);
  const lines = (hist && hist.lines) || [];
  const line = lines.find((l) => l.name === name);
  const pts = line ? pointsFromLine(line) : [];
  out.history_points = pts.length;

  // D-13: a rolling window's reset moves with the clock, so the line has no
  // instance at all. Deriving `start = resets - length` here is exactly how a
  // burst of reads became five fake instances with 18 edges between them.
  out.sliding = Boolean((line && line.sliding)
    || pts.some((p) => p.start_source === 'sliding_window')
    || slidingLine(pts, cfg));
  if (out.sliding) {
    out.resets_at = cardResets;
    out.resets_source = cardResets !== null ? 'card' : 'unknown';
    out.start_source = 'sliding_window';
    if (pts.length) out.last_point_at = pts[pts.length - 1].at;
    return out;
  }

  let resets = cardResets;
  out.resets_source = cardResets !== null ? 'card' : 'unknown';
  if (resets === null) {
    for (let i = pts.length - 1; i >= 0; i -= 1) {
      if (pts[i].resets !== null) {
        resets = pts[i].resets;
        out.resets_source = 'history';
        break;
      }
    }
  }
  if (pts.length) out.last_point_at = pts[pts.length - 1].at;

  const starts = pts.filter((p) => p.start !== null
    && (resets === null || p.resets === null || close(p.resets, resets)));
  const nominal = nominalSeconds(name, cfg);
  if (starts.length) {
    const sp = starts[starts.length - 1];
    out.start = sp.start;
    if (nominal !== null && resets !== null
      && Math.abs(spanSeconds(addSeconds(sp.start, nominal), resets))
        <= Number(cfg.instance_tolerance_seconds)) {
      // the vendor writes start == resets - length on every point: arithmetic,
      // not an observation of when the instance began
      out.start_source = 'vendor_deduced';
    } else {
      out.start_source = 'vendor_observed';
    }
  }
  if (out.start === null && name in WINDOW_SECONDS && resets !== null) {
    out.start = addSeconds(resets, -Number(WINDOW_SECONDS[name]));
    out.start_source = 'derived_from_resets';
  }
  out.resets_at = resets;

  const start = out.start;
  if (start !== null && pts.length) {
    const inst = pts.filter((p) => p.at >= start
      && (resets === null || p.resets === null || close(p.resets, resets)));
    out.instance_points = inst.length;
    if (inst.length) {
      out.first_left = inst[0].left;
      out.last_left = inst[inst.length - 1].left;
      const eps = Number(cfg.full_left_epsilon);
      if (out.first_left !== null && out.last_left !== null
        && out.first_left >= 100.0 - eps && out.first_left > out.last_left) {
        out.f_hist = Math.max(0.0, (out.first_left - out.last_left) / 100.0);
      }
    }
  }

  if (start !== null && asOf !== null && start > asOf) {
    out.inconsistent = 'start_after_as_of';
  } else if (start !== null && resets !== null) {
    if (resets <= start) {
      out.inconsistent = 'reset_before_start';
    } else {
      const durMax = cfg.window_max_seconds[name];
      const margin = Number(cfg.stale_start_margin);
      if (durMax && resets > addSeconds(start, Number(durMax) * (1.0 + margin))) {
        out.inconsistent = 'reset_beyond_window_length';
      }
    }
  }
  return out;
}

/** Does the snapshot's actual row count reconcile with the server's total? */
function snapshotReconciliation(snap, rowsUnique) {
  const req = snap.request || {};
  const total = num(req.total_reported);
  const rowsIn = (snap.rows || []).length;
  const by = req.reconciled_by;
  const dups = Math.trunc(num(req.dup_same_page) || 0) + Math.trunc(num(req.dup_cross_page) || 0);
  if (by === 'feed') {
    // D-12 / C5: the feed's completeness evidence is the cursor reaching the end
    // of the journal, but that is not allowed to swallow a `total` the gateway
    // itself reported. An empty feed, or 3 rows against total_reported=83082,
    // used to pass because this branch returned true without looking.
    if (!req.feed_end_reached) {
      return [false, 'the change feed did not reach its end (feed_end_reached is not set), '
        + 'so the set is a prefix, not the journal', false];
    }
    const readRaw = num(req.rows_unique_before_period);
    // snapshots written before v0.2.3 called it rows_read_before_period
    const read = Math.trunc(readRaw !== null ? readRaw
      : (num(req.rows_read_before_period) !== null ? num(req.rows_read_before_period) : rowsIn));
    const gone = Math.trunc(num(req.feed_tombstones) || 0);
    if (total === null) {
      // no count to corroborate the cursor: allowed, but the snapshot says
      // exactly which completeness evidence it has (D1/C5).
      const cov = req.period_coverage || {};
      const frac = num(cov.covered_fraction);
      const evidence = req.completeness_evidence || 'cursor_only';
      let covered = frac !== null ? `, and the rows span ${pyPercent(frac, 0)} of the requested period` : '';
      if (req.coverage_short) {
        covered += ' -- SHORT: the cursor reached the end but the rows do not cover the range '
          + 'asked for, so this snapshot is degraded (pagination_unverified)';
      }
      const tombstones = num(req.tombstones_seen)
        ? `${Math.trunc(num(req.tombstones_seen))} tombstones seen`
        : 'no tombstones (a deleted row cannot be told from a row that was never read)';
      return [true, `the feed was read to its end (${read} rows)${covered} but carries no `
        + `total_reported; completeness rests on ${evidence} and ${tombstones}`, false];
    }
    if (read === Math.trunc(total) || read + gone === Math.trunc(total)) {
      const kept = num(req.rows_kept);
      // A-3 / CONTRACT §2.2: `period_source` is `vendor_echoed` or `null`.
      // There used to be a third value here (`client_filtered`, produced by
      // the Python prototype when a forced keyset pull filtered the range
      // client-side) and this guard skipped the `rows_kept` check for it.
      // This port never writes that value and the contract never listed
      // it, so the branch could not run: a value no code produces is not a
      // branch, it is noise. If a snapshot ever carries it, the row count is
      // checked like any other snapshot instead of being waved through.
      if (kept !== null && Math.trunc(kept) !== read) {
        return [true, `self-reported rows_kept=${Math.trunc(kept)} disagrees with the ${read} `
          + 'rows the feed delivered; the rows present are used', true];
      }
      return [true, null, true];
    }
    return [false, `the change feed delivered ${read} rows (${gone} tombstones) but the `
      + `gateway reported total=${Math.trunc(total)}; the cursor end cannot override a count `
      + 'that disagrees', true];
  }
  if (total === null) {
    // Q5: without the server's own total there is no completeness evidence at
    // all; a warning is not enough, the snapshot is refused
    return [false, `no total_reported in snapshot (${rowsIn} rows): pagination unverified, `
      + 'T cannot be trusted', false];
  }
  // B-1 (v0.5.3): rows the data epoch set aside but the gateway counted. The
  // window is asked for in whole minutes, so a window that starts at the epoch
  // begins up to 59 s before it; `total_reported` covers those rows and the
  // era filter keeps them out of `rowsUnique`. They are *known*, not missing: a
  // first-class term in the equation, never a reason to suppress every number.
  // (`null`/absent — an old snapshot — means 0, exactly as before.)
  const excluded = Math.trunc(num(req.excluded_before_epoch) || 0);
  const distinctOk = rowsUnique + excluded === Math.trunc(total);
  const deliveredOk = rowsUnique + excluded + dups === Math.trunc(total);
  let ok;
  if (by === 'distinct') ok = distinctOk;
  else if (by === 'delivered') ok = deliveredOk;
  else ok = distinctOk || deliveredOk;
  if (!ok) {
    return [false, `snapshot holds ${rowsIn} rows (${rowsUnique} unique, ${dups} duplicates`
      + `${excluded ? `, ${excluded} before the epoch` : ''}) `
      + `but the pull reported total=${Math.trunc(total)}; T cannot be trusted`, true];
  }
  const kept = num(req.rows_kept);
  if (kept !== null && Math.trunc(kept) !== rowsUnique) {
    return [true, `self-reported rows_kept=${Math.trunc(kept)} disagrees with the ${rowsUnique} `
      + 'rows present; the rows present are used', true];
  }
  return [true, null, true];
}

function declaredPercentWindows(card, order) {
  const names = [];
  for (const w of card.windows || []) {
    const name = w.name;
    if (!name || names.includes(name)) continue;
    if (w.limit !== null && w.limit !== undefined) continue;
    if (w.unit !== null && w.unit !== undefined) continue;
    if (num(w.used) === null) continue;
    names.push(name);
  }
  names.sort((a, b) => sortKeys(0, order, a) - sortKeys(0, order, b));
  return names;
}

function attribution(tokensBySource) {
  let total = 0;
  for (const v of Object.values(tokensBySource)) total += v;
  const order = Object.entries(tokensBySource).sort((a, b) => (b[1] - a[1]) || cmpStrings(a[0], b[0]));
  const basis = order.length && order[0][1] > 0 ? order[0][0] : 'none';
  const shares = {};
  for (const [k, v] of Object.entries(tokensBySource)) shares[k] = total ? v / total : 0.0;
  let inferred = 0;
  for (const k of ['label', 'sole']) inferred += shares[k] || 0;
  let note = null;
  if (inferred > 0) {
    const parts = ['label', 'sole']
      .filter((k) => (shares[k] || 0) > 0)
      .map((k) => `${k} ${pyPercent(shares[k], 2)}`);
    note = `this account's tokens are attached by inference, not by key id: ${parts.join(', ')} of tokens`;
  }
  const sortedTokens = {};
  for (const k of Object.keys(tokensBySource).sort(cmpStrings)) sortedTokens[k] = tokensBySource[k];
  const sortedShares = {};
  for (const k of Object.keys(shares).sort(cmpStrings)) sortedShares[k] = pyRound(shares[k], 6);
  return { basis, tokens_total_by_pin_source: sortedTokens, tokens_total_share: sortedShares,
    inferred_share: pyRound(inferred, 6), note };
}

function modelCrossCheck(shareV, pureV, windowV, cfg) {
  // D-22: the old four-way compared a value with itself (D-10 divides by the
  // account's own batch), so two of the four numbers could never disagree. The
  // distinct quantities are the share (headline), the model's own pure interval
  // (credibility) and its whole-window T/f.
  const threshold = Number(cfg.interval_cross_check_threshold);
  const vals = { share_method: shareV, pure_interval_method: pureV,
    window_method: windowV };
  const seen = Object.values(vals).filter((v) => v !== null && v !== undefined);
  if (seen.length < 2) {
    return { ...vals, min_value: null, max_value: null, ratio: null,
      verdict: 'insufficient', threshold };
  }
  const lo = Math.min(...seen);
  const hi = Math.max(...seen);
  const ratio = lo ? hi / lo : null;
  const verdict = ratio !== null && ratio <= 1.0 + threshold ? 'agree' : 'conflict';
  return { ...vals, min_value: r(lo), max_value: r(hi), ratio: r(ratio), verdict, threshold };
}

function intervalSource(blocks, cfg, order, declared) {
  if (!declared.length) return [null, null];
  const name = declared[0];
  return [name, blocks[name] ?? null];
}

function modelIntervalBlocks(sourceName, series, cfg, epsilon, rows, times) {
  const scoped = series[sourceName] || [];
  const models = [...new Set(scoped.map((iv) => iv.dominant_model))].sort(cmpStrings);
  const out = {};
  for (const m of models) {
    out[m] = summarise(scoped, { cfg, model: m, epsilon, rows, times });
  }
  return out;
}

function slug(name) {
  return Array.from(name.toLowerCase()).map((ch) => (/[a-z0-9]/.test(ch) ? ch : '_')).join('');
}

/**
 * Estimate one snapshot. Returns the report object (same shape as the Python
 * tool's `report.json`).
 */
/**
 * The window's own reasons first, then the interval batch's (C3).
 *
 * The window gates run before the batch: `coverage_short_end`, `history_gap`,
 * `start_stale` and `not_read_since_reset` are the *cause*; a thin or unusable
 * edge batch is the consequence. Publishing only `interval_insufficient` here
 * named the symptom and hid the cause.
 */
function mergeReasons(windowReasons, blockReasons) {
  const out = [];
  for (const r of [...(windowReasons || []), ...(blockReasons || [])]) {
    if (r && !out.includes(r)) out.push(r);
  }
  return out;
}

/**
 * The report for one snapshot under `cfg`'s token basis.
 *
 * The public entry point: it also attaches every account's and model's number
 * under the *other* basis (D-24), computed by this same function with one config
 * knob flipped. That second run is the only honest way to show "what the old
 * basis would have said": rescaling a headline by a token ratio would invent a
 * number, because the cache share differs by account, model and time.
 */
/**
 * D-23 wording for a short window converted into a month.
 *
 * xN is a **conversion**, not an extrapolation and not an assumption: the
 * window's quota is a per-window ceiling, so a month holds whole windows plus a
 * remainder that can be filled to the same ceiling again (7 days: 4 x 7 = 28
 * days, and the 2 leftover days can fill a fifth window, hence x5). The old
 * text said "assuming N homogeneous windows, so a single window's error is
 * amplified N times", which claimed something the ruling withdrew.
 */
function basisMix(agg) {
  // B-9: which of D-24's four fields the month quota's tokens came from.
  //
  // The month quota is a token *volume*, and cache reads dominate it (measured
  // on acc-1: 95.75% of Sigma-T). A reader who does not know that will read
  // "5.44B tokens/month" as "5.44B tokens of new output", which is off by more
  // than an order of magnitude. Same window and same basis as the headline: the
  // four fields sum to that window's `tokens_total` aggregate.
  const inTok = Number((agg && agg.in) || 0);
  const outTok = Number((agg && agg.out) || 0);
  const cacheRead = Number((agg && agg.cache_read) || 0);
  const cacheWrite = Number((agg && agg.cache_write) || 0);
  const total = inTok + outTok + cacheRead + cacheWrite;
  return {
    in: inTok, out: outTok, cache_read: cacheRead, cache_write: cacheWrite,
    cache_read_share: total ? r(cacheRead / total) : null,
    total,
  };
}

/**
 * D-30: the sensitivity is published **beside** the band, not inside it.
 *
 * v0.4.0 (D-27) widened `quota_month_low/high` with the union of the three
 * spans' anchor extremes. That union turned out to be the 1-day span's position
 * envelope — the wider spans are contained in it — so acc-1's band grew to
 * 0.57B–6.82B, 4 of the 6 account pairs overlapped, every card read 「参考」 and
 * the ordering stopped meaning anything. The number a reader wants to know when
 * it says "5.44B" is this reading's precision; the answer to "and if you had
 * used another window?" is a separate sentence, with its own two numbers
 * (`ratio_median`, `ratio_extremes`), and it is not an error bar.
 *
 * So the band stays the statistical one (instance quantile band ∪ boundary
 * band). Two things still hold:
 *   * the point estimate is never allowed outside its own band — a band that
 *     excludes its own point is a band *width* bug, and it is widened to the
 *     point with `band_excludes_point` saying so (this is the band's own
 *     arithmetic, not the sensitivity's);
 *   * `cv` decides the badge only: above `sensitivity_cv_wide` the number may
 *     not be called trustworthy, above `sensitivity_cv_reference_only` it is
 *     reference-only. This contract has no `confidence: high` value — trust is
 *     published as `reference_only` (the panel's 可信/参考 badge) — so that is
 *     where the gate is applied, with the grade, the reason code and the note
 *     saying which threshold was crossed.
 */
function applySensitivity(monthly, sens, cfg, diags, pin) {
  if (!sens) return;
  const point = monthly.quota_month;
  let low = monthly.quota_month_low;
  let high = monthly.quota_month_high;
  const corrected = [];
  if (point !== null && point !== undefined && low !== null && low !== undefined && point < low) {
    corrected.push('下沿');
    low = point;
  }
  if (point !== null && point !== undefined && high !== null && high !== undefined && point > high) {
    corrected.push('上沿');
    high = point;
  }
  if (corrected.length) {
    diags.push({
      code: 'band_excludes_point', level: 'warn', pin,
      detail: 'the published band did not contain its own point estimate; '
        + `${corrected.join('/')} widened to the point (a band that excludes its point `
        + 'is a band-width bug, not a different answer)',
    });
  }
  monthly.quota_month_low = r(low);
  monthly.quota_month_high = r(high);
  const cm = monthly.calendar_equiv_mult;
  const mult = monthly.source_mult;
  if (cm !== null && cm !== undefined && mult && low !== null && low !== undefined
      && high !== null && high !== undefined) {
    // the calendar reference is the same number under another multiplier; a
    // narrow band beside a wide one would be two answers. The month band is
    // already x`mult`, so it is divided out first — multiplying the month band
    // by the calendar factor again would be a double count (vendor-a: a 2.36B
    // "band" around a 611M number).
    monthly.calendar_equiv_low = r(low * cm / mult);
    monthly.calendar_equiv_high = r(high * cm / mult);
  }
  const grade = sens.grade;
  if (grade === 'wide' || grade === 'very_wide') {
    const code = grade === 'wide' ? 'method_sensitivity_wide' : 'method_sensitivity_very_wide';
    if (!monthly.reasons.includes(code)) monthly.reasons.push(code);
    monthly.reference_only = true;
    monthly.basis_note = [monthly.basis_note, sens.note]
      .filter(Boolean).join('；');
    diags.push({
      code, level: 'warn', pin,
      detail: 'the same data over the spans this window allows gives numbers the '
        + 'combination cannot reconcile (cv above the wide threshold); the number is '
        + 'reference-only and the disagreement is published on its own (D-30), it does '
        + 'not widen the band',
    });
  }
}

function rhythmNote(sourceName, mult, cfg) {
  const days = Number(cfg.month_nominal_seconds || 30 * 86400) / 86400.0;
  const win = WINDOW_SECONDS[sourceName] || nominalSeconds(sourceName, cfg);
  const k = win ? Math.floor(days / (win / 86400.0)) : null;
  const rem = k !== null ? days - k * (win / 86400.0) : null;
  const tail = (k !== null && k + 1 === Math.round(mult))
    ? `所以折成 ${k + 1} 期` : `本次配置按 ×${pyG(mult)} 换算`;
  const shape = k !== null
    ? `一个月按 ${pyG(days)} 天算 = ${k} 个完整窗口 + 余 ${pyG(rem)} 天，余数按同一上限再计一期，${tail}`
    : tail;
  return `该数字按 ${sourceName} ×${pyG(mult)} 换算，不是供应商声明的月额度；`
    + `×${pyG(mult)} 是换算口径而非外推（D-23）：${sourceName} 的额度是每窗口上限，`
    + `${shape}；口径含缓存读取/写入、不含 reasoning（D-24）`;
}

export function estimate(snap, cfgIn = null) {
  const report = estimateOne(snap, cfgIn, true);
  return report;
}

/**
 * A-19 / v0.9.1 (display only): the same estimate, plus additive per-segment
 * `monthly[].intervals_detail` fields the 统计明细 table reads. The golden path
 * (`estimate()` / the Python comparison) NEVER asks for detail, so its report
 * stays byte-for-byte identical (rtol 0). No pricing number is derived from the
 * detail — it rides beside the priced fields and prices nothing.
 */
export function estimateForPage(snap, cfgIn = null) {
  return estimateOne(snap, cfgIn, true, true);
}

function estimateOne(snap, cfgIn = null, withAlt = false, withDetail = false) {
  const cfg = cfgIn || mergeConfig();
  const collected = parseTs(snap.collected_at);
  const diags = (snap.diagnostics || []).map((d) => ({ ...d }));
  const req = snap.request || {};
  const logFrom = parseTs((req.range || {}).from);
  const logTo = parseTs((req.range || {}).to) ?? collected;
  const slack = Number(cfg.coverage_slack_seconds);
  const floor = Number(cfg.f_floor);
  const minCalls = Number(cfg.min_calls);
  const quantum = Number(cfg.quantum);
  const conflict = Number(cfg.conflict_threshold);
  const basis = cfg.tokens_basis;
  const order = [...cfg.primary_order];
  const shortFraction = Number(cfg.coverage_short_fraction);
  const tailFraction = Number(cfg.coverage_short_end_fraction);

  // ---- D4: de-duplicate rows by k before summing ------------------------
  const rowsIn = snap.rows || [];
  const rows = [];
  const seenK = new Set();
  let rowsDeduped = 0;
  for (const row of rowsIn) {
    const k = row.k;
    if (typeof k === 'string' && k) {
      if (seenK.has(k)) {
        rowsDeduped += 1;
        continue;
      }
      seenK.add(k);
    }
    rows.push(row);
  }

  // ---- B1 / N2 / G3: nothing is estimated from an unreconciled snapshot --
  const [complete, incompleteDetail, verified] = snapshotReconciliation(snap, rows.length);
  if (!complete) {
    diags.push({ code: verified ? 'pagination_incomplete' : 'pagination_unverified', level: 'error',
      detail: incompleteDetail || 'row count does not reconcile' });
  } else if (!verified) {
    diags.push({ code: 'pagination_unverified', level: 'warn', detail: incompleteDetail || 'no total_reported' });
  } else if (incompleteDetail) {
    diags.push({ code: 'pagination_counts_disagree', level: 'warn', detail: incompleteDetail });
  } else {
    // B-1 (v0.5.3): the equation closed *with* the epoch's share named. That is
    // not a warning — it is the audit line — but it must be visible, because
    // "we counted 984 and used 982" has to be readable somewhere.
    const excluded = Math.trunc(num(req.excluded_before_epoch) || 0);
    if (excluded > 0) {
      diags.push({ code: 'epoch_rows_excluded', level: 'info',
        detail: `${excluded} of the ${Math.trunc(num(req.total_reported))} rows the gateway counted `
          + `in the certified window predate the data epoch: counted in the reconciliation, `
          + 'left out of the estimate (A-11 / D-49)' });
    }
  }
  if (rowsDeduped) {
    diags.push({ code: 'row_duplicate_k', level: 'warn', count: rowsDeduped,
      detail: 'rows sharing the same k dropped before aggregation' });
  }
  const dupSplit = [num(req.dup_same_page), num(req.dup_cross_page)];
  if (dupSplit[0] !== null && dupSplit[1] !== null && rowsDeduped !== Math.trunc(dupSplit[0] + dupSplit[1])) {
    diags.push({ code: 'row_dedupe_mismatch', level: 'warn', count: rowsDeduped,
      detail: `snapshot says dup_same_page=${dupSplit[0]} dup_cross_page=${dupSplit[1]} but ${rowsDeduped} rows were dropped on k` });
  }
  if (dupSplit[0] !== null && dupSplit[1] !== null && (dupSplit[0] || dupSplit[1])) {
    diags.push({ code: 'pages_overlapped', level: 'warn', count: Math.trunc(dupSplit[0] + dupSplit[1]),
      detail: `dup_same_page=${Math.trunc(dupSplit[0])} dup_cross_page=${Math.trunc(dupSplit[1])}; rows repeated in the pull are counted once` });
  }

  const rowsByPin = new Map();
  const pinSourceCounts = {};
  const pinSourceTokens = {};
  const rowTimes = [];
  for (const row of rows) {
    const src = row.pin_source || (row.pin ? 'key_id' : 'none');
    pinSourceCounts[src] = (pinSourceCounts[src] || 0) + 1;
    const t = parseTs(row.t);
    if (t !== null) rowTimes.push(t);
    const pin = row.pin;
    if (pin) {
      if (!rowsByPin.has(pin)) rowsByPin.set(pin, []);
      rowsByPin.get(pin).push(row);
      // N3 attribution is measured in the headline basis (D-24): with cache
      // dominating the volume, an io-only share would hide a window whose rows
      // were mostly attached by inference.
      let tok = 0;
      if (row.status === 200) {
        tok = Number(row.in || 0) + Number(row.out || 0)
          + Number(row.cache_read || 0) + Number(row.cache_write || 0);
        if (tok < 0) tok = 0;
      }
      if (!pinSourceTokens[pin]) pinSourceTokens[pin] = {};
      pinSourceTokens[pin][src] = (pinSourceTokens[pin][src] || 0) + tok;
    }
  }

  // ---- S4 / N1: coverage is bounded by the rows we actually received -----
  let rowsMinT = null;
  let rowsMaxT = null;
  if (rowTimes.length) {
    rowsMinT = rowTimes[0];
    rowsMaxT = rowTimes[0];
    for (const t of rowTimes) {
      if (t < rowsMinT) rowsMinT = t;
      if (t > rowsMaxT) rowsMaxT = t;
    }
  }
  let coverageFrom = logFrom;
  if (rowsMinT !== null && (coverageFrom === null || rowsMinT > coverageFrom)) coverageFrom = rowsMinT;
  if (rowsMinT !== null && logFrom !== null && spanSeconds(logFrom, rowsMinT) > slack) {
    diags.push({ code: 'log_starts_after_request', level: 'info',
      detail: `asked from ${fmtTs(logFrom)}, first row ${fmtTs(rowsMinT)}; windows starting before that are gated as coverage_short` });
  }

  const cards = new Map();
  for (const q of snap.quotas || []) {
    if (!q.pin) continue;
    if (!cards.has(q.pin)) cards.set(q.pin, []);
    cards.get(q.pin).push(q);
  }

  // S3: one pin may carry several history entries; keep the fullest one
  const histByPin = new Map();
  const histEntries = {};
  for (const h of snap.history || []) {
    const pin = h.pin;
    histEntries[pin] = (histEntries[pin] || 0) + 1;
    let points = 0;
    for (const l of h.lines || []) points += (l.points || []).length;
    const best = histByPin.get(pin);
    if (!best || points > best[0]) histByPin.set(pin, [points, h]);
  }
  for (const pin of Object.keys(histEntries).sort(cmpStrings)) {
    const n = histEntries[pin];
    if (n > 1) {
      diags.push({ code: 'history_duplicate_entry', level: 'warn', pin, count: n,
        detail: 'the entry with the most points was used' });
    }
  }
  const hist = new Map();
  for (const [pin, pair] of histByPin) hist.set(pin, pair[1]);

  // F4 (v0.2.4): a history series no account owns used to be dropped here in
  // silence — and `sample export` names its series `<provider>/native` by
  // default, so the sampling chain was ignored without a single word. An
  // unjoined series is now named, with the fix in the detail.
  const accountPins = new Set((snap.accounts || []).map((a) => a.pin).filter(Boolean));
  for (const pin of [...hist.keys()].sort(cmpStrings)) {
    if (accountPins.has(pin)) continue;
    if (pin.endsWith('/native')) {
      diags.push({ code: 'history_series_unjoined_native_label', level: 'warn', pin,
        detail: 'this series carries the sampler\'s default label <provider>/native, not an '
          + `account pin, so no card can join it and it is not estimated; re-run `
          + `\`sample export --snapshot … --pin-map ${pin}=<account pin>\`` });
    } else {
      diags.push({ code: 'history_series_unjoined_pin_unknown', level: 'warn', pin,
        detail: 'no account in this snapshot has this pin, so the history series is not '
          + 'estimated' });
    }
  }

  const accountsOut = (snap.accounts || []).map((a) => ({
    pin: a.pin, provider: a.provider ?? null, kind: a.kind ?? null,
    on: Boolean(a.on), plan: a.plan ?? null, label_alias: a.label_alias ?? null,
    // A-24 / D-69 (v1.3.0), display only: the real account name rides beside
    // the priced fields and prices nothing. The golden path (`estimate()`, the
    // Python comparison) NEVER asks for detail, so the reference shape stays
    // byte-identical; only the store-backed report (`estimateForPage`) and
    // the panel read this field.
    ...(withDetail ? { display_name: a.display_name ?? null } : {}),
  })).sort((a, b) => cmpStrings(a.pin, b.pin));

  const windowsOut = [];
  const monthlyOut = [];
  const modelsOut = [];

  for (const acct of accountsOut) {
    const pin = acct.pin;
    const pinCards = (cards.get(pin) || []).slice().sort((a, b) => {
      const ra = a.read_at || '';
      const rb = b.read_at || '';
      if (ra !== rb) return cmpStrings(ra, rb);
      return cmpStrings(a.provider || '', b.provider || '');
    });
    if (!pinCards.length) {
      monthlyOut.push({
        pin, quota_month: null, quota_month_low: null, quota_month_high: null,
        basis_window: null, calendar_equiv: null, calendar_equiv_mult: null,
      calendar_equiv_low: null, calendar_equiv_high: null,
        conflict: false, conflict_detail: [], status: 'not_estimable',
        reasons: ['no_quota_card'], confidence: 'none', confidence_kind: 'none',
        conflict_sources: [], reference_only: true,
        basis_note: null, normalisation_assumed: false, card_join: null,
        method: 'none', source_window: null, interval: null, consistency: null,
      stability: null,
        window_method: null, sensitivity: null, basis_mix: null,
      });
      diags.push({ code: 'no_quota_card', level: 'info', pin });
      continue;
    }
    if (pinCards.length > 1) {
      diags.push({ code: 'quota_card_multiple', level: 'warn', pin, count: pinCards.length,
        detail: 'latest read_at used' });
    }
    const card = pinCards[pinCards.length - 1];
    const asOf = parseTs(card.read_at) ?? collected;
    const histEntry = hist.get(pin);
    const declared = declaredPercentWindows(card, order);
    let pinRows = rowsByPin.get(pin) || [];
    pinRows = pinRows.slice().sort((a, b) => {
      const ta = a.t || '';
      const tb = b.t || '';
      if (ta !== tb) return cmpStrings(ta, tb);
      return cmpStrings(a.k || '', b.k || '');
    });
    const pinTimes = pinRows.map((row) => parseTs(row.t)).filter((t) => t !== null);
    const [epsilon, epsilonSource] = requestGapEpsilon(pinTimes, cfg);
    const linePoints = new Map();
    for (const line of (histEntry && histEntry.lines) || []) {
      linePoints.set(line.name, pointsFromLine(line));
    }

    const monthCandidates = [];
    const intervalBlocks = {};
    const intervalScoped = {};
    // B-10: each window's current-instance **start**. The sensitivity spans are
    // measured inside this boundary: an instance is identified by its reset
    // stamp, so "where does this instance begin" has to be carried, not guessed.
    const instanceStarts = {};
    // every instance's edges, kept as evidence (the headline and the sensitivity
    // both use the scoped set since D-30)
    const intervalAll = {};
    const aggs = new Map();
    const modelsSeen = new Set();

    for (const w of card.windows || []) {
      const name = w.name || '(unnamed)';
      const usedPct = num(w.used);
      const entry = {
        pin, name, card_join: card.join ?? null, as_of: fmtTs(asOf),
        start: null, start_source: null, resets_at: null, resets_source: null,
        used_pct: usedPct, remaining_pct: num(w.remaining), unit: w.unit ?? null,
        limit: num(w.limit), aside: Boolean(w.aside), f: null, f_source: null,
        basis: null, f_hist: null, f_card: null, tokens_io: 0, tokens_total: 0,
        calls: 0, calls_empty: 0, calls_non_success: 0, calls_before_start: 0,
        calls_after_as_of: 0, tokens_non_success_io: 0, tokens_non_success_total: 0,
        whole: null, whole_low: null, whole_high: null, whole_io: null,
        whole_io_low: null, whole_io_high: null, whole_total: null,
        whole_total_low: null, whole_total_high: null, status: 'not_estimable',
        reasons: [], saturated: false, month_quota: null, month_quota_low: null,
        month_quota_high: null, month_quota_calendar: null, month_mult: null,
        calendar_mult: null, month_quota_excluded: null,
        normalisation_assumed: false, history_points: 0,
        instance_points: 0, coverage_gap_seconds: null, coverage_tail_gap_seconds: null,
        coverage_tail_tolerance_seconds: null, magpie_holds_tokens: null,
        attribution: null, interval: null, method: 'window',
      };
      const reasons = [];
      if (!complete) reasons.push('snapshot_incomplete');

      const inst = instanceOf(name, w, histEntry, cfg, asOf);
      entry.start = fmtTs(inst.start);
      entry.start_source = inst.start_source;
      entry.resets_at = fmtTs(inst.resets_at);
      entry.resets_source = inst.resets_source;
      entry.history_points = inst.history_points;
      entry.instance_points = inst.instance_points;
      const mh = w.magpie_holds || {};
      entry.magpie_holds_tokens = num(mh.tokens);
      if (inst.last_point_at !== null && asOf !== null) {
        const age = spanSeconds(inst.last_point_at, asOf);
        if (age > Number(cfg.history_stale_seconds)) {
          diags.push({ code: 'history_stale', level: 'info', pin, window: name,
            detail: `last history point ${pyFixed(age, 0)}s before read_at` });
        }
      }

      entry.attribution = attribution(pinSourceTokens[pin] || {});

      const agg = aggregate(pinRows, inst.start, asOf);
      aggs.set(name, agg);
      for (const m of agg.models.keys()) modelsSeen.add(m);
      entry.tokens_io = agg.tokens_io;
      entry.tokens_total = agg.tokens_total;
      entry.calls = agg.calls;
      entry.calls_empty = agg.calls_empty;
      entry.calls_non_success = agg.calls_non_success;
      entry.calls_before_start = agg.calls_before_start;
      entry.calls_after_as_of = agg.calls_after_as_of;
      entry.tokens_non_success_io = agg.tokens_non_success_io;
      entry.tokens_non_success_total = agg.tokens_non_success_total;

      const noLimit = w.limit === null || w.limit === undefined;
      const noUnit = w.unit === null || w.unit === undefined;
      const isPercent = noLimit && noUnit && usedPct !== null;
      if (card.error) reasons.push('window_failed');
      if ((w.limit === null || w.limit === undefined) && (w.unit === null || w.unit === undefined)
        && usedPct === null) {
        reasons.push('reading_unknown');
      }
      if (!isPercent && !(noLimit && noUnit)) reasons.push('amount_window');
      if (inst.sliding) {
        // D-13: the reset moves with the clock, so there is no instance to begin
        // with. Every start-relative gate is inapplicable and the window can only
        // ever be a current-rate reading.
        reasons.push('sliding_window');
        diags.push({ code: 'sliding_window', level: 'info', pin, window: name,
          detail: "the vendor's reset moves with the clock; no window instance exists, "
            + 'so no edge is attributed' });
      } else {
        if (inst.inconsistent) {
          reasons.push('instance_inconsistent');
          diags.push({ code: 'instance_inconsistent', level: 'warn', pin, window: name,
            detail: inst.inconsistent });
        }
        if (inst.resets_at !== null && asOf !== null && inst.resets_at <= asOf) {
          reasons.push('not_read_since_reset');
        }
        if (inst.start === null) reasons.push('history_gap');
        else if (logFrom !== null && inst.start < addSeconds(logFrom, -slack)) reasons.push('history_gap');
        if (inst.start !== null && asOf !== null) {
          const dur = cfg.window_max_seconds[name];
          if (dur && inst.start < addSeconds(asOf, -Number(dur) * (1.0 + Number(cfg.stale_start_margin)))) {
            reasons.push('start_stale');
          }
          if (coverageFrom !== null && inst.start < addSeconds(coverageFrom, -slack)) {
            const gap = spanSeconds(inst.start, coverageFrom);
            entry.coverage_gap_seconds = pyRound(gap, 3);
            if (dur && gap > Number(dur) * shortFraction) reasons.push('coverage_short');
          }
        }
      }

      // ---- N1: the tail of the log must reach the reading ----------------
      if (!inst.sliding && asOf !== null) {
        let instLen = null;
        if (inst.start !== null && inst.resets_at !== null) instLen = spanSeconds(inst.start, inst.resets_at);
        if (instLen === null) instLen = cfg.window_max_seconds[name] ?? null;
        if (instLen === null) instLen = nominalSeconds(name, cfg);
        let tailTol = Number(cfg.coverage_slack_seconds);
        if (instLen) tailTol = Math.max(tailTol, tailFraction * Number(instLen));
        entry.coverage_tail_tolerance_seconds = pyRound(tailTol, 3);
        if (rowsMaxT === null) {
          reasons.push('coverage_short_end');
        } else {
          const tailGap = spanSeconds(rowsMaxT, asOf);
          entry.coverage_tail_gap_seconds = pyRound(tailGap, 3);
          if (tailGap > tailTol) {
            reasons.push('coverage_short_end');
            diags.push({ code: 'coverage_short_end', level: 'warn', pin, window: name,
              detail: `log ends ${pyFixed(tailGap, 0)}s before read_at (tolerance ${pyFixed(tailTol, 0)}s = `
                + `${pyPercent(tailFraction, 0)} of the window); T is a short count of the same window` });
          }
        }
      }

      // ---- N4: the card's f and the history's f must agree ---------------
      let f = null;
      let fLo = null;
      let fHi = null;
      if (isPercent) {
        const fCard = usedPct / 100.0;
        f = fCard;
        let fsrc = 'quota_used';
        if (inst.f_hist !== null) {
          if (Math.abs(inst.f_hist - fCard) <= quantum) {
            f = inst.f_hist;
            fsrc = 'history_delta';
          } else {
            entry.f_hist = r(inst.f_hist);
            entry.f_card = r(fCard);
            fLo = Math.min(inst.f_hist, fCard);
            fHi = Math.max(inst.f_hist, fCard);
            diags.push({ code: 'percent_mismatch', level: 'warn', pin, window: name,
              detail: `history_delta=${r(inst.f_hist)} quota_used=${r(fCard)} differ by more than `
                + `${pyG(quantum)}; the interval spans both` });
          }
        }
        entry.f = r(f);
        entry.f_source = fsrc;
      }
      if (f !== null && f < floor) reasons.push('f_below_floor');
      if (f !== null && f <= 0) reasons.push('f_zero');
      if (agg.calls < minCalls) reasons.push('too_few_calls');

      // ---- ADR-0002: the interval method for this window -----------------
      if (isPercent) {
        const series = splitIntervals(linePoints.get(name) || [], cfg);
        const ann = annotate(series.intervals, pinRows, pinTimes, logFrom, logTo, cfg);
        const curTargets = inst.sliding ? []
          : (inst.resets_at !== null ? [inst.resets_at]
            : (inst.start !== null ? [inst.start] : []));
        const curKey = curTargets.length ? curTargets : null;
        const block = summarise(ann.intervals, {
          cfg, model: null, epsilon, rows: pinRows, times: pinTimes, currentInstance: curKey,
        });
        intervalScoped[name] = scopeToInstance(ann.intervals, curKey, Number(cfg.instance_tolerance_seconds));
        intervalAll[name] = ann.intervals;
        // the window's own start, derived the way its points are (vendor start,
        // else reset minus the declared length); null when neither is known
        const nameSeconds = WINDOW_SECONDS[name] || nominalSeconds(name, cfg);
        instanceStarts[name] = inst.start !== null && inst.start !== undefined
          ? inst.start
          : (inst.resets_at !== null && inst.resets_at !== undefined && nameSeconds
            ? addSeconds(inst.resets_at, -1 * nameSeconds) : null);
        block.dropped = { ...series.dropped, ...ann.dropped };
        block.delta_unexplained = r(ann.delta_unexplained);
        block.flat_tokens_carried = ann.flat_tokens_carried;
        block.flat_tokens_trailing = ann.flat_tokens_trailing;
        // D-20: a scale change only matters as evidence about *this* number, so
        // the events and their tokens are scoped to the current instance exactly
        // like n / Σdelta / ΣT. (The line-wide counters stay in `dropped`.)
        const curInstance = block.current_instance;
        const capEvents = ann.cap_events.filter((e) => curInstance === null
          || curInstance === undefined || e.instance === curInstance);
        block.cap_events = capEvents;
        block.cap_changed = {
          rise: capEvents.filter((e) => e.direction === 'rise').length,
          cut: capEvents.filter((e) => e.direction === 'cut').length,
        };
        block.cap_tokens_uncounted = capEvents
          .reduce((acc, e) => acc + (e.tokens_not_entered || 0), 0);
        block.flat_tokens_dropped_at_cap_change = capEvents
          .reduce((acc, e) => acc + (e.flat_tokens_discarded || 0), 0);
        // evidence that a big step was *checked*, not ignored (D-20)
        block.cap_suspect_cleared = ann.cap_suspect_cleared || 0;
        if (block.cap_suspect_cleared) {
          diags.push({ code: 'cap_step_checked', level: 'info', pin, window: name,
            detail: `${block.cap_suspect_cleared} step(s) of the same instance were large enough `
              + 'to be a lowered cap, but their tokens were ordinary for that instance: kept as '
              + 'consumption, not as `cap_changed`' });
        }
        block.instances = series.instances;
        block.points = series.points;
        block.long_edges = series.long_edges ?? block.long_edges;
        block.epsilon_source = epsilonSource;
        if (inst.sliding) {
          // D-13: the root cause is the window itself, not a thin batch
          block.sliding = true;
          block.reasons = ['sliding_window', ...block.reasons.filter((x) => x !== 'sliding_window')];
        }
        if (!complete) {
          block.whole = null;
          block.band_low = null;
          block.band_high = null;
          block.suppressed = 'snapshot_incomplete';
          block.gates = { ...block.gates, boundary_ok: false };
          block.reasons = ['snapshot_incomplete',
            ...block.reasons.filter((x) => x !== 'snapshot_incomplete')];
        }
        entry.interval = block;
        entry.method = block.whole !== null ? 'interval' : 'window';
        block.usable = !reasons.some((x) => STRUCTURAL_REASONS.has(x));
        if (!block.usable && !block.suppressed) {
          // C4 residual: an unusable window's batch numbers were still published
          // in JSON while the text hid them, so a JSON reader could take a
          // number the report itself disowns. Keep the evidence, withdraw the
          // number.
          Object.assign(block, { whole: null, band_low: null, band_high: null,
            band_withdrawn: 'window_unusable', suppressed: 'window_unusable' });
          block.band_source = { ...block.band_source, used: 'none' };
        }
        if (block.cap_changed.rise || block.cap_changed.cut) {
          // D-20: the code has to be visible to a machine consumer, not just as
          // a dropped counter.
          if (!block.reasons.includes('cap_changed')) block.reasons.push('cap_changed');
          diags.push({ code: 'cap_changed', level: 'warn', pin, window: name,
            detail: 'the reading moved against consumption '
              + `(rise=${block.cap_changed.rise} cut=${block.cap_changed.cut}); `
              + `${humanTokens(block.cap_tokens_uncounted)} tokens not entered and `
              + `${humanTokens(block.flat_tokens_dropped_at_cap_change)} flat tokens discarded `
              + 'at the scale change' });
        }
        intervalBlocks[name] = block;
        if (block.n && (block.dropped.outside_log || block.dropped.no_tokens)) {
          diags.push({ code: 'interval_edges_dropped', level: 'info', pin, window: name,
            detail: `outside_log=${block.dropped.outside_log} no_tokens=${block.dropped.no_tokens} `
              + `(delta ${pyFixed(block.delta_unexplained || 0, 3)} unexplained)` });
        }

        // R3 / D-13: the mark says the window *may never* become a month, so it
        // does not depend on that window's own gates.
        if ((cfg.month_excluded_windows || []).includes(name)) {
          entry.month_quota_excluded = 'five_hour_window';
          diags.push({ code: 'five_hour_window_excluded', level: 'info', pin, window: name,
            detail: 'a 5-hour reading is the current rate, not a month; no rhythm factor '
              + 'is ever applied (D-13)' });
        }
      }

      if (!reasons.length && f) {
        const tIo = agg.tokens_io;
        const tTotal = agg.tokens_total;
        entry.whole_io = r(tIo / f);
        entry.whole_io_low = r(tIo / (f + quantum));
        entry.whole_io_high = r(tIo / Math.max(f - quantum, 0.0001));
        entry.whole_total = r(tTotal / f);
        entry.whole_total_low = r(tTotal / (f + quantum));
        entry.whole_total_high = r(tTotal / Math.max(f - quantum, 0.0001));
        entry.basis = basis;
        if (basis === 'tokens_total') {
          entry.whole = entry.whole_total;
          entry.whole_low = entry.whole_total_low;
          entry.whole_high = entry.whole_total_high;
        } else {
          entry.whole = entry.whole_io;
          entry.whole_low = entry.whole_io_low;
          entry.whole_high = entry.whole_io_high;
        }
        if (fLo !== null && fHi !== null) {
          // N4: the interval must contain the value the card itself implies, so
          // it is widened to the union of both readings. The tokens are the
          // *selected* basis's, not always io — the old code overwrote a
          // tokens_all headline with an io value here (D-24 made it visible).
          const tSel = basis === 'tokens_total' ? tTotal : tIo;
          entry.whole_low = r(tSel / (fHi + quantum));
          entry.whole_high = r(tSel / Math.max(fLo - quantum, 0.0001));
          const key = basis === 'tokens_total' ? 'total' : 'io';
          entry[`whole_${key}_low`] = entry.whole_low;
          entry[`whole_${key}_high`] = entry.whole_high;
          entry.interval_f = { low: r(fLo), high: r(fHi) };
        }
        entry.status = 'ok';
        if (f >= 0.995) {
          entry.saturated = true;
          diags.push({ code: 'window_saturated', level: 'info', pin, window: name,
            detail: 'window read at 100% used; dryRuns is not implemented, treat as a reference value' });
        }
        const mult = windowMult(name, cfg);
        const cmult = calendarMult(name, cfg);
        entry.month_mult = mult;
        entry.calendar_mult = cmult;
        if (mult !== null) {
          entry.month_quota = r(entry.whole * mult);
          entry.month_quota_low = r(entry.whole_low * mult);
          entry.month_quota_high = r(entry.whole_high * mult);
          monthCandidates.push({ name, value: entry.month_quota,
            low: entry.month_quota_low, high: entry.month_quota_high });
        }
        if (name !== order[0] && mult !== null) {
          entry.normalisation_assumed = true;
          diags.push({ code: 'normalisation_assumed', level: 'info', pin, window: name,
            detail: `x${pyG(mult)} is a rhythm assumption, not a vendor-declared month quota` });
        }
        if (cmult !== null) entry.month_quota_calendar = r(entry.whole * cmult);
        const mhTokens = entry.magpie_holds_tokens;
        if (mhTokens) {
          // magpie's `holds.tokens` is `in + out` (io), so it may only be
          // compared with the io value. Comparing it with a cache-inclusive
          // headline would report a 24x "difference" on every account —
          // D-24's third consequence, in code.
          const oursIo = entry.whole_io;
          if (oursIo !== null && oursIo !== undefined) {
            const diff = oursIo / mhTokens - 1.0;
            if (Math.abs(diff) > conflict) {
              diags.push({ code: 'magpie_holds_differs', level: 'info', pin, window: name,
                detail: `ours_io=${r(oursIo)} magpie=${r(mhTokens)} diff=${r(diff, 4)} `
                  + '(io basis only; magpie counts no cache, D-24)' });
            }
          }
        }
      } else {
        if (!reasons.length) {
          reasons.push('not_estimable');
          diags.push({ code: 'gate_without_reason', level: 'warn', pin, window: name,
            detail: 'fallback reason applied' });
        }
        entry.status = reasons[0];
      }
      entry.reasons = reasons;
      if (entry.interval !== null) {
        entry.interval.consistency = consistency(entry.interval.whole, entry.whole, cfg);
        const stab = entry.interval.stability || {};
        if (stab.verdict === 'conflict') {
          // D-14: the half-over-half rate moved. This is the one check that can
          // still say the quantity itself changed.
          if (!reasons.includes('rate_unstable')) reasons.push('rate_unstable');
          diags.push({ code: 'rate_unstable', level: 'warn', pin, window: name,
            detail: `first half ${pyFloat(r(stab.first.rate))} vs second half ${pyFloat(r(stab.second.rate))} `
              + `(ratio ${stab.ratio}, >${pyG(cfg.stability_threshold)})` });
        }
        const cons = entry.interval.consistency || {};
        if (cons.verdict === 'conflict') {
          // D-21: consistency is an *alarm*, not evidence. It must never be
          // silent when the interval number and the whole window's T/f disagree
          // by more than the threshold.
          if (!reasons.includes('consistency_conflict')) reasons.push('consistency_conflict');
          diags.push({ code: 'consistency_conflict', level: 'warn', pin, window: name,
            detail: `interval ${r(entry.interval.whole)} vs whole-window T/f ${r(entry.whole)} `
              + `(ratio ${cons.ratio}, >${pyG(cfg.interval_cross_check_threshold)}); the two paths `
              + 'are not independent, so this is a diagnosis, not a proof' });
        }
      }
      const cap = (entry.interval || {}).cap_changed || {};
      if ((cap.rise || cap.cut) && !reasons.includes('cap_changed')) {
        // D-20 at window level: the number itself is now suspect, and the reason
        // list is where a machine consumer looks.
        reasons.push('cap_changed');
      }
      windowsOut.push(entry);
    }

    // ---- month: the interval method is the primary number ----------------
    const monthly = {
      pin, quota_month: null, quota_month_low: null, quota_month_high: null,
      basis_window: null, calendar_equiv: null, calendar_equiv_mult: null,
      calendar_equiv_low: null, calendar_equiv_high: null,
      conflict: false, conflict_detail: [], status: 'not_estimable', reasons: [],
      confidence: 'none', confidence_kind: 'none', conflict_sources: [],
      reference_only: true, basis_note: null,
      normalisation_assumed: false, card_join: card.join ?? null, method: 'none',
      source_window: null, interval: null, consistency: null, stability: null,
      window_method: null,
      boundary_epsilon_seconds: r(epsilon, 3), source_mult: null,
      declared_windows: [], window_method_whole: null,
      sensitivity: null, basis_mix: null,
    };
    const usable = monthCandidates.filter((c) => c.value !== null);
    if (usable.length) {
      let best = null;
      for (const name of order) {
        best = usable.find((c) => c.name === name) ?? null;
        if (best !== null) break;
      }
      if (best === null) best = usable[0];
      const winMult = windowMult(best.name, cfg) ?? 1.0;
      monthly.window_method = { window: best.name, quota_month: best.value,
        quota_month_low: best.low, quota_month_high: best.high, mult: winMult };
      if (usable.length > 1) {
        let lo = usable[0];
        let hi = usable[0];
        for (const c of usable) {
          if (c.value < lo.value) lo = c;
          if (c.value > hi.value) hi = c;
        }
        const ratio = lo.value ? hi.value / lo.value : null;
        if (ratio !== null && ratio > 1.0 + conflict) {
          monthly.conflict = true;
          monthly.conflict_detail = usable.slice().sort((a, b) => cmpStrings(a.name, b.name))
            .map((c) => ({ window: c.name, quota_month: c.value, low: c.low, high: c.high }));
          diags.push({ code: 'window_conflict', level: 'warn', pin,
            detail: `ratio=${pyG(r(ratio, 4))} windows=`
              + usable.map((c) => c.name).join(',') });
        }
      }
    }

    const [sourceName, sourceBlock] = intervalSource(intervalBlocks, cfg, order, declared);
    monthly.declared_windows = declared;
    if (cfg.interval_source_policy !== 'prefer_declared') {
      // D-11 / G5: say the switch was ignored even when the account declares a
      // single window (silence there reads as "applied")
      diags.push({ code: 'interval_source_policy_ignored', level: 'info', pin,
        detail: declared.length
          ? 'a declared window exists, so a shorter one cannot be the headline (D-11)'
          : 'no declared percentage window exists; the switch has nothing to choose between' });
    }
    if (sourceName !== null) {
      monthly.source_window = sourceName;
      monthly.interval = sourceBlock;
      if (withDetail) {
        // A-19 / v0.9.1: every cell the v1 统计明细 table shows is precomputed
        // HERE from the same scoped interval batch the block priced. The renderer
        // does no secondary calculation (SPEC 「不要在前端二次计算」). `scoped`
        // is the current-instance batch summarise() priced, so the row tokens
        // and deltas add up to sourceBlock.sum_tokens / sourceBlock.sum_delta.
        const scoped = intervalScoped[sourceName] || [];
        const imult = windowMult(sourceName, cfg);
        monthly.intervals_detail = scoped.map((iv) => {
          const deltaPct = Number(iv.delta) * 100;
          const tokens = Number(iv.tokens) || 0;
          return {
            t0: fmtTs(iv.t0), t1: fmtTs(iv.t1),
            old_pct: iv.old_pct ?? null, new_pct: iv.new_pct ?? null,
            delta_pct: r(deltaPct, 6),
            model: iv.dominant_model || '(unknown)',
            tokens,
            folded: (deltaPct > 0 && imult !== null && imult !== undefined)
              ? r(tokens / (Number(iv.delta)) * Number(imult), 6) : null,
            span_seconds: Number(iv.span_seconds) || 0,
          };
        });
      }
      const mult = windowMult(sourceName, cfg);
      monthly.source_mult = mult;
      const windowEntry = windowsOut.find((w) => w.pin === pin && w.name === sourceName) || null;
      const windowReasons = ((windowEntry && windowEntry.reasons) || []).slice();
      const windowWhole = windowEntry ? windowEntry.whole : null;
      const windowF = windowEntry ? windowEntry.f : null;
      monthly.window_method_whole = windowWhole;
      monthly.consistency = consistency(sourceBlock ? sourceBlock.whole : null, windowWhole, cfg);
      monthly.stability = sourceBlock ? (sourceBlock.stability ?? null) : null;
      const excluded = (cfg.month_excluded_windows || []).includes(sourceName);
      const gatesOk = Boolean(!excluded
        && mult !== null && mult !== undefined
        && sourceBlock !== null
        && sourceBlock.usable !== false
        && sourceBlock.whole !== null
        && sourceBlock.gates.sum_delta_ok
        && sourceBlock.gates.interval_count_ok
        && sourceBlock.gates.share_ok);
      const gateSpec = (mult !== null && mult !== undefined && mult !== 1.0)
        ? (cfg.short_window_gates || {})[sourceName] : null;
      const shortFails = [];
      if (gatesOk && gateSpec) {
        if (sourceBlock.sum_delta < gateSpec.sum_delta_min) shortFails.push('sum_delta');
        if (sourceBlock.n < gateSpec.min_intervals) shortFails.push('intervals');
      }
      if (excluded) {
        // D-13, in code: the longest declared window is one that may never become
        // a month. The account is not_estimable; the window itself still carries
        // the current rate and whether it is full.
        monthly.status = 'not_estimable';
        monthly.method = 'interval';
        monthly.reasons = [...mergeReasons(windowReasons, sourceBlock ? sourceBlock.reasons : null),
          'five_hour_window_excluded'];
        diags.push({ code: 'five_hour_window_excluded', level: 'warn', pin,
          detail: `${sourceName} is a rate window, not a month: no rhythm factor may be `
            + 'applied to it (D-13); the account has no month quota' });
      } else if (!gatesOk) {
        monthly.status = 'not_estimable';
        monthly.method = 'interval';
        let monthlyReasons;
        if (sourceBlock === null) {
          monthlyReasons = card.error ? ['window_failed'] : ['window_failed', 'no_interval_source'];
        } else {
          // C3: the window's own codes are the root cause (a short log tail, an
          // unknown start, a stale instance); the batch's codes describe the
          // consequence. Both are kept, root cause first.
          monthlyReasons = mergeReasons(windowReasons, sourceBlock.reasons);
          if (!monthlyReasons.length) {
            monthlyReasons = ['interval_insufficient'];
            diags.push({ code: 'gate_without_reason', level: 'warn', pin,
              detail: 'the headline window failed every gate without naming one' });
          }
        }
        monthlyReasons.push('primary_window_unusable');
        monthly.reasons = monthlyReasons;
        diags.push({ code: 'primary_window_unusable', level: 'warn', pin,
          detail: `${sourceName} is the longest declared window and cannot be estimated; no shorter window may stand in for it (D-11)` });
      } else if (shortFails.length) {
        monthly.status = 'not_estimable';
        monthly.method = 'interval';
        monthly.reasons = [...sourceBlock.reasons, 'short_window_insufficient'];
        diags.push({ code: 'short_window_insufficient', level: 'warn', pin,
          detail: `${sourceName} x${pyG(mult)}: ΣΔ=${pyG(sourceBlock.sum_delta)} `
            + `n=${sourceBlock.n} below ΣΔ>=${pyG(gateSpec.sum_delta_min)} `
            + `n>=${gateSpec.min_intervals}` });
      } else {
        const assumed = sourceName !== order[0];
        monthly.quota_month = r(sourceBlock.whole * mult);
        monthly.quota_month_low = sourceBlock.band_low !== null ? r(sourceBlock.band_low * mult) : null;
        monthly.quota_month_high = sourceBlock.band_high !== null ? r(sourceBlock.band_high * mult) : null;
        monthly.basis_window = sourceName;
        monthly.status = 'ok';
        monthly.method = 'interval';
        monthly.normalisation_assumed = assumed;
        monthly.confidence = assumed ? 'assumed_normalisation' : 'declared';
        monthly.reference_only = Boolean(assumed || monthly.conflict);
        if (assumed) {
          monthly.reasons.push('normalisation_assumed');
          monthly.basis_note = rhythmNote(sourceName, mult, cfg);
        }
        if (sourceName !== order[0]) monthly.reasons.push(`only_${slug(sourceName)}`);
        if (sourceBlock.boundary_wide) {
          monthly.reasons.push('boundary_wide');
          monthly.reference_only = true;
        }
        if ((sourceBlock.instance_series || []).length > 1) monthly.reasons.push('instance_dispersion');
        const cm = calendarMult(sourceName, cfg);
        if (cm !== null) {
          monthly.calendar_equiv_mult = r(cm, 6);
          monthly.calendar_equiv = r(sourceBlock.whole * cm);
          // ADR-0002 §3: a point estimate without a band is not a result — the
          // calendar reference carries the same band
          if (sourceBlock.band_low !== null) {
            monthly.calendar_equiv_low = r(sourceBlock.band_low * cm);
            monthly.calendar_equiv_high = r(sourceBlock.band_high * cm);
          }
        }
        const stab = monthly.stability || {};
        const notes = [];
        if (stab.verdict === 'conflict') {
          // D-14: the interval number is kept, demoted, and the reason is the two
          // half-batch rates — not a claim about the month
          monthly.confidence = 'conflict';
          monthly.reference_only = true;
          if (!monthly.reasons.includes('rate_unstable')) monthly.reasons.push('rate_unstable');
          notes.push(`区间前半段速率 ${pyFloat(r(stab.first.rate))} 与后半段 `
            + `${pyFloat(r(stab.second.rate))} 相差 ${r(stab.ratio, 4)}x`
            + `（>${pyG(cfg.stability_threshold)}），期内速率不稳定，该数字仅作参考，不是整月额度`);
        }
        if (monthly.consistency.verdict === 'conflict') {
          monthly.confidence = 'conflict';
          monthly.reference_only = true;
          const ratio = monthly.consistency.ratio;
          notes.push(`区间法与整窗 T/f 相差 ${r(ratio, 4)}x（>`
            + `${pyG(cfg.interval_cross_check_threshold)}），口径存疑；区间 `
            + `${humanTokens(sourceBlock.whole * mult)} 与整窗 ${humanTokens(windowWhole)} 并排，不平均、不挑选`);
        }
        if (notes.length) {
          monthly.basis_note = [monthly.basis_note, ...notes].filter(Boolean).join('；');
        }
      }
    } else {
      const inherited = [];
      for (const w of windowsOut) {
        if (w.pin !== pin) continue;
        for (const reason of w.reasons) {
          if (reason === 'amount_window' && !inherited.includes(reason)) inherited.push(reason);
        }
      }
      monthly.reasons = [...inherited, 'no_interval_source'];
    }
    if (monthly.status !== 'ok') {
      monthly.reasons = monthly.reasons.length ? monthly.reasons : ['not_estimable'];
      if (monthly.window_method !== null) {
        monthly.basis_note = '区间法未通过门槛，未给出月额度；整窗 T/f 的 '
          + `${humanTokens(monthly.window_method.quota_month)} 仅作交叉校验参考，不是结论`;
      }
      monthly.confidence = 'none';
      monthly.reference_only = true;
    } else if (monthly.conflict && monthly.confidence !== 'conflict') {
      monthly.confidence = 'conflict';
      monthly.reference_only = true;
      if (!monthly.basis_note) {
        const parts = monthly.conflict_detail
          .map((c) => `${c.window} ${humanTokens(c.quota_month)}`).join('；');
        monthly.basis_note = `声明窗口互相矛盾（${parts}），区间值 `
          + `${humanTokens(monthly.quota_month)} 取自 ${sourceName}，不平均、不挑选`;
      }
    }
    // ---- D-30 / B-9: method sensitivity and the basis composition --------
    // Only an account that published a number gets these two blocks; an account
    // with no number gets `null` for both, never a zero.
    //
    // The sensitivity runs on the **current instance's** intervals
    // (`intervalScoped`), not on the whole line: mixing a previous period's
    // edges into a span would count that period's quota as this one's
    // consumption and manufactures disagreement between spans that is not the
    // method's (D-8 applies here exactly as it does to the headline, and B-10
    // says so for the spans that still reach across a reset).
    if (monthly.status === 'ok' && sourceName !== null && sourceName !== undefined) {
      // B-10: a span may not reach back before this instance began (its start
      // was carried out of the window loop above, where the reset stamp is)
      // D-32 #1: the spans are capped by the window this number is measured on
      // (`Month` 30d -> 1/7/14, `7 days` -> 1/7, `5 hours` -> none). The same
      // nominal length the window's own start is derived from, so the cap
      // cannot disagree with it.
      monthly.sensitivity = methodSensitivity(intervalScoped[sourceName] || [], cfg, {
        asOf,
        instanceStart: instanceStarts[sourceName] ?? null,
        windowSeconds: WINDOW_SECONDS[sourceName] || nominalSeconds(sourceName, cfg),
        mult: monthly.source_mult === null || monthly.source_mult === undefined
          ? 1.0 : monthly.source_mult,
      });
      monthly.basis_mix = basisMix(aggs.get(sourceName) || {});
      applySensitivity(monthly, monthly.sensitivity, cfg, diags, pin);
    }
    monthlyOut.push(monthly);

    // ---- D-21 / D-20 / D-22: the alarms and the conflict register ----------
    const cons = monthly.consistency || {};
    const stab = monthly.stability || {};
    const sources = [];
    if (stab.verdict === 'conflict') sources.push('stability');
    if (cons.verdict === 'conflict' && !monthly.reasons.includes('consistency_conflict')) {
      monthly.reasons.push('consistency_conflict');
      sources.push('consistency');
      diags.push({ code: 'consistency_conflict', level: 'warn', pin,
        detail: `interval on ${sourceName} vs whole-window T/f differ by ratio ${cons.ratio} `
          + `(>${pyG(cfg.interval_cross_check_threshold)}); stability alone did not see it` });
    }
    if (monthly.conflict) sources.push('declared_windows');
    const mcap = (monthly.interval || {}).cap_changed || {};
    if (mcap.rise || mcap.cut) {
      if (!monthly.reasons.includes('cap_changed')) monthly.reasons.push('cap_changed');
      sources.push('cap_changed');
    }
    monthly.conflict_sources = sources;
    if (sources.length && monthly.status === 'ok') {
      monthly.reference_only = true;
      if (monthly.confidence !== 'conflict') monthly.confidence = 'conflict';
    }
    // `confidence` says *how* the number was obtained; which checks flagged it
    // used to be hidden inside the single word `conflict` (D-22).
    monthly.confidence_kind = monthly.status === 'ok'
      ? (monthly.normalisation_assumed ? 'assumed_normalisation' : 'declared')
      : 'none';
    if (sources.length && monthly.status === 'ok') {
      const note = monthly.basis_note;
      const extra = `；冲突来源：${sources.join(', ')}`;
      if (!(note || '').includes(extra)) {
        monthly.basis_note = note ? note + extra : extra.replace(/^；/, '');
      }
    }

    // ---- models: a share of the account quota, never a rival number ------
    let shareBasis = 'basis_window';
    let shareName = monthly.basis_window;
    if (shareName === null) {
      shareBasis = 'informational';
      shareName = order.find((n) => ((aggs.get(n) || {}).calls || 0) > 0) ?? null;
    }
    const shareAgg = shareName ? aggs.get(shareName) : null;
    if (shareAgg) {
      const weights = cfg.model_weights || {};
      const defaultW = Number(cfg.model_weight);
      let weightedTotal = 0.0;
      for (const [model, m] of shareAgg.models) {
        const toks = basisTokens(m, basis);
        weightedTotal += toks * Number(weights[model] ?? defaultW);
      }
      const scoped = intervalScoped[shareName] || [];
      const pureBlocks = modelIntervalBlocks(shareName, { [shareName]: scoped }, cfg, epsilon, pinRows, pinTimes);
      const batch = monthly.interval || {};
      const batchByModel = batch.sum_tokens_by_model || {};
      let batchTotal = 0;
      for (const v of Object.values(batchByModel)) batchTotal += v;
      const mult = monthly.source_mult ?? 1.0;
      const quota = monthly.quota_month;
      const winEntry = windowsOut.find((w) => w.pin === pin && w.name === shareName) || null;
      const winF = winEntry ? winEntry.f : null;
      const allModels = [...new Set([...modelsSeen, ...shareAgg.models.keys()])].sort(cmpStrings);
      for (const model of allModels) {
        const m = shareAgg.models.get(model) ?? null;
        const wgt = Number(weights[model] ?? defaultW);
        let blk = pureBlocks[model];
        if (blk === undefined) {
          blk = summarise([], { cfg, model, epsilon, rows: pinRows, times: pinTimes });
          blk.reasons = blk.reasons.length ? blk.reasons : ['no_dominant_interval'];
        }
        if (m === null) {
          modelsOut.push({
            pin, model, window: shareName, share_basis: shareBasis, status: 'no_samples',
            tokens_io: 0, tokens_total: 0, calls: 0, weight: wgt, share_pct: null,
            monthly_share: null, account_monthly_quota: quota, basis: 'share',
            method: 'share', interval: blk,
            monthly_share_low: null, monthly_share_high: null,
            monthly_share_band_basis: null,
            monthly_share_band_withdrawn: 'no_point_estimate',
            monthly_interval_pure: null, monthly_interval_pure_low: null,
            monthly_interval_pure_high: null, four_way: null, flags: [],
            reference_only: true, reasons: ['no_samples_in_basis_window'],
            note: `no sample in the ${shareName} window; this model is not part of the quota share`,
          });
          continue;
        }
        const toks = basisTokens(m, basis);
        const share = weightedTotal ? (toks * wgt / weightedTotal) : null;
        let shareV = share !== null && quota !== null ? r(quota * share) : null;
        const batchShare = batchTotal ? (batchByModel[model] || 0) / batchTotal : null;
        // D-22: the model's headline number *is* its share of the account quota
        // (`monthly_share`). There used to be a second field computed from the
        // same expression and printed as if it were another method; it is gone
        // and its band lives on as `monthly_share_low/high`.
        let shareLow = null;
        let shareHigh = null;
        let bandWithdrawn = null;
        if (shareV !== null && batch.band_low !== null && batch.band_low !== undefined) {
          // the band is the *account's* band scaled by the model's share, not an
          // independent observation of that model
          shareLow = r(batch.band_low * mult * share);
          shareHigh = r(batch.band_high * mult * share);
        } else if (shareV !== null) {
          // ADR-0002 §3: a point estimate without a band is not a result, so the
          // model says which band was withdrawn
          bandWithdrawn = 'account_band_withdrawn';
        }
        // D-16 as amended (ADR §4.11 item 3): the identity
        // `ΣT_m / ΣΔ_all == share` only holds *within* one batch. Across batches
        // the deviation is expected, and above 0.5% the model is reference-only
        // — named, never withdrawn: the number is still the best estimate we
        // have, it is just not a trustworthy share.
        let batchMixDiffers = false;
        if (batchShare !== null && share !== null && share > 0
          && Math.abs(batchShare - share) / share > 0.005) {
          batchMixDiffers = true;
          diags.push({ code: 'model_batch_mix_differs', level: 'info', pin, window: shareName,
            detail: `${model}: edge batch ${r(batchShare * 100, 3)}% vs `
              + `window ${r(share * 100, 3)}% of tokens `
              + '(>0.5%: the model is reference-only, not withdrawn)' });
        }
        let pureV = blk.whole !== null ? r(blk.whole * mult) : null;
        let pureLow = blk.band_low !== null && blk.band_low !== undefined ? r(blk.band_low * mult) : null;
        let pureHigh = blk.band_high !== null && blk.band_high !== undefined ? r(blk.band_high * mult) : null;
        const flags = [];
        const reasons = monthly.normalisation_assumed ? ['normalisation_assumed'] : [];
        if (batchMixDiffers) reasons.push('model_batch_mix_differs');
        let pureWithdrawn = null;
        if (pureV !== null && quota !== null
          && pureV > quota * (1.0 + Number(cfg.model_over_account_tolerance))) {
          flags.push('model_exceeds_account');
          reasons.push('model_exceeds_account');
          diags.push({ code: 'model_exceeds_account', level: 'warn', pin,
            detail: `${model}: pure interval ${humanTokens(pureV)}/month > account `
              + `${humanTokens(quota)}; withdrawn as a quota, the share ${humanTokens(shareV)} stands` });
          pureWithdrawn = pureV;
          pureV = null;
          pureLow = null;
          pureHigh = null;
        }
        if (shareV !== null && quota !== null
          && shareV > quota * (1.0 + Number(cfg.model_over_account_tolerance))) {
          flags.push('model_exceeds_account');
          reasons.push('model_exceeds_account');
          shareV = null;
          shareLow = null;
          shareHigh = null;
          bandWithdrawn = 'no_point_estimate';
        }
        let winV = null;
        // the model's whole-window T/f, in the *same* basis as its share —
        // mixing bases here made the four-way comparison report a 16x
        // "conflict" that was only the basis (D-24)
        if (winF && winF > 0 && basisTokens(m, basis)) {
          winV = r(basisTokens(m, basis) / winF * mult);
        }
        const xc = modelCrossCheck(shareV, pureV, winV, cfg);
        if (xc.verdict === 'conflict') {
          reasons.push('model_four_way_conflict');
          diags.push({ code: 'model_four_way_conflict', level: 'warn', pin,
            detail: `${model}: share=${humanTokens(shareV)} `
              + `pure=${humanTokens(pureV)} window=${humanTokens(winV)} ratio=${xc.ratio}` });
        }
        if (monthly.consistency !== null && monthly.consistency.verdict === 'conflict') {
          // D-21: same alarm, named the same way as at window level
          reasons.push('consistency_conflict');
        }
        modelsOut.push({
          pin, model, window: shareName, share_basis: shareBasis,
          status: shareV !== null ? 'ok' : 'not_estimable',
          tokens_io: m.tokens_io, tokens_total: m.tokens_total, calls: m.calls, weight: wgt,
          share_pct: share !== null ? r(share * 100.0, 3) : null,
          monthly_share: shareV, account_monthly_quota: quota, basis: 'share',
          method: 'share', interval: blk,
          // D-22: one number, one name.
          monthly_share_low: shareLow, monthly_share_high: shareHigh,
          monthly_share_band_basis: shareLow !== null ? 'account_band_x_share' : null,
          monthly_share_band_withdrawn: bandWithdrawn,
          monthly_interval_pure: pureV, monthly_interval_pure_low: pureLow,
          monthly_interval_pure_high: pureHigh,
          monthly_interval_pure_band_basis: pureV !== null ? 'model_band_x_rhythm' : null,
          pure_interval_withdrawn: pureWithdrawn,
          four_way: xc, flags,
          reference_only: Boolean(shareBasis !== 'basis_window' || monthly.reference_only
            || batchMixDiffers
            || flags.length || xc.verdict === 'conflict'),
          reasons,
          note: 'equivalent share, derived from this window\'s usage mix; not an independent quota',
        });
      }
    }
  }

  windowsOut.sort((a, b) => {
    if (a.pin !== b.pin) return cmpStrings(a.pin, b.pin);
    const ka = sortKeys(a.pin, order, a.name);
    const kb = sortKeys(b.pin, order, b.name);
    if (ka !== kb) return ka - kb;
    return cmpStrings(a.name, b.name);
  });
  monthlyOut.sort((a, b) => cmpStrings(a.pin, b.pin));
  modelsOut.sort((a, b) => {
    if (a.pin !== b.pin) return cmpStrings(a.pin, b.pin);
    const oa = a.status !== 'ok' ? 1 : 0;
    const ob = b.status !== 'ok' ? 1 : 0;
    if (oa !== ob) return oa - ob;
    const ta = -basisTokens(a, basis);
    const tb = -basisTokens(b, basis);
    if (ta !== tb) return ta - tb;
    return cmpStrings(a.model, b.model);
  });

  const tailGapSeconds = collected === null || rowsMaxT === null ? null : spanSeconds(rowsMaxT, collected);
  const meta = {
    report_schema: REPORT_SCHEMA,
    tool_version: PROTO_VERSION,
    // D-22: a renamed or withdrawn field is a schema change, so the version
    // moves with it and the old names are listed instead of silently
    // disappearing from a consumer's view.
    deprecated_fields: {
      'models[].monthly_interval': 'models[].monthly_share (same number); band is '
        + 'models[].monthly_share_low/_high',
      'models[].monthly_interval_band_basis': 'models[].monthly_share_band_basis',
      'models[].cross_check': 'models[].four_way (the duplicate interval_method entry is gone)',
      'monthly[].cross_check': 'monthly[].consistency (renamed in v0.2.2, schema now says so)',
      'diagnostics code interval_conflict': 'consistency_conflict (the old code was '
        + 'documented but never emitted)',
      'diagnostics code account_interval_conflict': 'consistency_conflict',
      'diagnostics code model_cross_check_conflict': 'model_four_way_conflict',
      'request.rows_read_before_period': 'request.rows_unique_before_period (it counts '
        + 'distinct rows after upserts, before the period filter)',
      // D-24: the tokens field changed name because its content changed:
      // `reasoning` is a subset of `out`, so adding it double counts.
      'windows[].tokens_all': 'windows[].tokens_total (in + out + cache_read + '
        + 'cache_write; reasoning is inside out, D-24)',
      'windows[].whole_all': 'windows[].whole_total (same reason)',
      // D-30 / B-8: renamed because the content is not what the old name said.
      // `calendar_equiv_value` was a multiplier, not a value (review #6), and
      // the three sensitivity band fields are gone because the band is no
      // longer their union — the ratios that replaced them are named for what
      // they measure.
      'monthly[].calendar_equiv_value': 'monthly[].calendar_equiv_mult (it is the '
        + 'multiplier, not a value)',
      'monthly[].sensitivity.band_low': 'monthly[].sensitivity.ratio_median / '
        + 'ratio_extremes (the band is no longer the sensitivity union, D-30)',
      'monthly[].sensitivity.band_high': 'monthly[].sensitivity.ratio_median / '
        + 'ratio_extremes (same reason)',
      'monthly[].sensitivity.ratio': 'monthly[].sensitivity.ratio_median (the '
        + "spans' point estimates) beside ratio_extremes (anchor positions); the "
        + 'old name quoted the extremes as if they were the answer (D-30)',
      'windows[].whole_all_low': 'windows[].whole_total_low',
      'windows[].whole_all_high': 'windows[].whole_total_high',
      'windows[].tokens_non_success_all': 'windows[].tokens_non_success_total',
      'windows[].attribution.tokens_io_by_pin_source':
        'windows[].attribution.tokens_total_by_pin_source (attribution is now measured '
        + 'in the headline basis)',
      'windows[].attribution.tokens_io_share': 'windows[].attribution.tokens_total_share',
      'models[].tokens_all': 'models[].tokens_total',
      'config.tokens_basis=tokens_all': 'tokens_total (D-24); tokens_io stays selectable '
        + 'for rollback and comparison',
    },
    snapshot_schema: snap.schema ?? null,
    collected_at: snap.collected_at ?? null,
    source: snap.source ?? null,
    request: snap.request ?? null,
    tokens_basis: basis,
    // D-24, in one sentence, next to the field that carries the basis.
    basis_note: '口径 = in + out + cache_read + cache_write（含缓存读取/写入），'
      + '不含 reasoning（它已含在 out 里，再加即重复计数）',
    config: cfg,
    snapshot_complete: complete,
    coverage: {
      requested_from: fmtTs(logFrom),
      requested_to: fmtTs(logTo),
      rows_min_t: fmtTs(rowsMinT),
      rows_max_t: fmtTs(rowsMaxT),
      used_from: fmtTs(coverageFrom),
      used_through: fmtTs(rowsMaxT),
      tail_gap_seconds: r(tailGapSeconds, 3),
      tail_checked: true,
    },
    counts: {
      accounts: accountsOut.length,
      rows: rowsIn.length,
      rows_used: rows.length,
      rows_deduped: rowsDeduped,
      rows_by_pin_source: sortedObject(pinSourceCounts),
      rows_attributed: [...rowsByPin.values()].reduce((acc, v) => acc + v.length, 0),
      windows: windowsOut.length,
      windows_ok: windowsOut.filter((w) => w.status === 'ok').length,
      windows_interval_ok: windowsOut.filter((w) => (w.interval || {}).whole !== null
        && (w.interval || {}).whole !== undefined).length,
      accounts_estimable: monthlyOut.filter((m) => m.status === 'ok').length,
      accounts_reference_only: monthlyOut.filter((m) => m.reference_only && m.status === 'ok').length,
    },
  };
  const report = { meta, accounts: accountsOut, windows: windowsOut, monthly: monthlyOut,
    models: modelsOut, diagnostics: diags };
  if (withAlt) attachAltBasis(report, snap, cfg);
  return report;
}

/**
 * D-24: every account and model also carries the *other* basis's number.
 *
 * Produced by re-running this estimator with `tokens_basis` flipped, never by
 * rescaling the headline: the cache share is not uniform across accounts,
 * models or time, so `quota_month x (T_io / T_total)` would be a fabricated
 * number wearing the old basis's name.
 */
function attachAltBasis(report, snap, cfg) {
  const other = ALT_BASIS[report.meta.tokens_basis];
  if (!other) return;
  const alt = estimateOne(snap, { ...cfg, tokens_basis: other }, false);
  report.meta.alt_tokens_basis = other;
  const altMonthly = new Map(alt.monthly.map((m) => [m.pin, m]));
  for (const m of report.monthly) {
    const src = altMonthly.get(m.pin) || {};
    m.alt_basis = {
      basis: other,
      status: src.status ?? null,
      method: src.method ?? null,
      quota_month: src.quota_month ?? null,
      quota_month_low: src.quota_month_low ?? null,
      quota_month_high: src.quota_month_high ?? null,
      basis_window: src.basis_window ?? null,
      reasons: [...(src.reasons || [])],
    };
  }
  const altModels = new Map(alt.models.map((x) => [`${x.pin}\u0000${x.model}`, x]));
  for (const x of report.models) {
    const src = altModels.get(`${x.pin}\u0000${x.model}`) || {};
    x.alt_basis = {
      basis: other,
      status: src.status ?? null,
      share_pct: src.share_pct ?? null,
      monthly_share: src.monthly_share ?? null,
      monthly_share_low: src.monthly_share_low ?? null,
      monthly_share_high: src.monthly_share_high ?? null,
    };
  }
}

function sortedObject(obj) {
  const out = {};
  for (const k of Object.keys(obj).sort(cmpStrings)) out[k] = obj[k];
  return out;
}

export { T_BASIS, STRUCTURAL_REASONS };
