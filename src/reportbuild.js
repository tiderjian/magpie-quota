// One report from the local store, for the page and every API route.
//
// The estimator is pure, so this module is the only place that couples it to
// storage: build the snapshot, run `estimate`, remember when and from what.
//
// v0.5.2 (SPEC A-11 / D-49) adds the **data epoch** between those two steps:
// the snapshot is filtered to `dataSince` first (rows, readings and cards older
// than the epoch are left out, never deleted), the estimator then sees one
// coherent era, and the readiness gate is applied to what comes back — below
// "3 valid intervals and 3 percentage points" the account is `accumulating` with
// no number at all. The `epoch` block and schema `/5` are attached here rather
// than inside `estimate()` because the estimator is a bit-for-bit port of the
// Python reference (SPEC B-7): a field the reference cannot produce does not
// belong in its output.

import { caveatList } from './caveats.js';
import { DEFAULT_CONFIG, mergeConfig } from './config.js';
import { applyEpochGate, filterSnapshot, parseDataSince, epochStartBlock } from './epoch.js';
import { estimateForPage } from './estimate.js';
import { estimateV2 } from './estimate-v2.js';
import { estimateCredits } from './credits.js';
import { buildSnapshot } from './snapshot.js';
import { PROTO_VERSION, REPORT_SCHEMA_EPOCH, REPORT_SCHEMA_V2, REPORT_SCHEMA_CREDITS } from './version.js';
import { parseTs } from './time.js';

/**
 * Does the pull certificate start before the epoch?
 *
 * Then its `total_reported` counts rows the estimator may not see, the count can
 * never reconcile with an era-only row set, and the honest answer is "the era
 * has not been pulled yet" rather than a match failure. A certificate that
 * starts at or after the epoch is era-scoped and reconciles normally.
 */
function certificatePredatesEpoch(snap, dataSinceUs) {
  if (dataSinceUs === null || dataSinceUs === undefined) return false;
  const request = snap.request || {};
  const from = parseTs((request.window && request.window.from) ?? (request.range && request.range.from));
  if (from === null) return false;
  // B-1 (v0.5.3): the usage period is minute-granularity, so a window that
  // starts *at* the epoch is asked for from the minute the epoch falls in — up
  // to one minute earlier. That certificate is era-scoped: the rows in the
  // sliver are counted as `excluded_before_epoch` and the equation closes. Only
  // a window that reaches further back than the period's own grain predates the
  // epoch (0.5.1's 45-day certificate did).
  const grain = 60 * 1e6;
  return from < Number(dataSinceUs) - grain;
}

export function buildReport(store, {
  collector, cfgOverrides = null, nowUs = null, runtime = null,
  // SPEC A-11: the epoch in force. `null` means "no epoch" — the reference path
  // (a snapshot converter, the golden harness); the service and the CLI always
  // pass one, from the option or the built-in default.
  dataSinceUs = null,
} = {}) {
  const cfg = mergeConfig(cfgOverrides);
  const at = nowUs || Date.now() * 1000;
  const stats = collector ? collector.lastUsageStats : null;
  const gateway = collector ? collector.gateway : {
    base: store.getMeta('gateway.base') || null,
    version: store.getMeta('gateway.version') || null,
  };
  const requestRange = collector
    ? collector.requestRange(at)
    : { from: null, to: null };
  const built = buildSnapshot(store, {
    collectedAtUs: at,
    gateway,
    requestRange,
    rowStats: stats,
    historyDays: 45,
    // F5: the sliding rule in the snapshot builder and in the estimator must be
    // one decision, so both get the same config object
    cfg,
    dataSinceUs,
  });
  // A-11: everything older than the epoch leaves the snapshot before the
  // estimator sees it. The store already filtered by era (the SQL bound in
  // `store.js`), so this is the second half of the same guarantee — and if the
  // two ever disagree, the report says so instead of silently choosing one.
  const { snapshot: snap, audit } = filterSnapshot(built, { startUs: dataSinceUs });
  // A-19 / v0.9.1: the store-backed report carries the additive v1
  // `monthly[].intervals_detail` the 统计明细 table reads. The pure `estimate()`
  // (golden, Python comparison) is untouched and byte-identical; `estimateForPage`
  // is the same estimator with the display-only field switched on.
  const report = estimateForPage(snap, cfg);
  // D-57 (v0.5.7): the v2 small-interval estimate runs on the SAME filtered
  // snapshot, beside the untouched v1 report. It is a new field (`report.v2`),
  // never a rewrite of `monthly`/`models` — that keeps the Python golden at
  // rtol 0 and honours D-33 (old baselines are not retroactively denied).
  // The `estimate()` output feeds `primaryWindow` only as a fallback; the v2
  // path reads the authoritative window off `report.windows` so a single
  // interval that v1 refuses can still publish.
  report.v2 = estimateV2(snap, report, {
    startUs: dataSinceUs,
    basis: cfg && cfg.tokens_basis === 'tokens_io' ? 'tokens_io' : 'tokens_total',
    cfg,
    intervalSeconds: (runtime && typeof runtime === 'function'
      ? (runtime() || {}).sustained_interval_seconds : null) || 65,
  });
  // A-16 / D-61 (v0.7.0): credit-equivalent token rates, a PURE ADDITION in a
  // new `report.credits` block. The absolute-amount series comes from the
  // `credit_samples` side table (never quota_samples), so this cannot perturb
  // the v1 numbers, the v2 numbers or the golden. `snap.rows` is the same
  // epoch-filtered, certified ledger the v2 path priced; only in+out tokens
  // enter a credit rate (credits.js), never cache.
  report.credits = estimateCredits({
    creditPoints: store.creditPointsForEstimate
      ? store.creditPointsForEstimate({ epochUs: dataSinceUs }) : new Map(),
    rows: (snap && Array.isArray(snap.rows)) ? snap.rows : [],
    startUs: dataSinceUs,
  });
  // N-2 (v0.7.3): surface the credits estimator's invariant warnings (e.g. two
  // `aside=false` main windows on one pin) into the report diagnostics, so the
  // ambiguity is observable in the warn/error fold instead of pricing silently
  // twice. The estimator stays pure; the caller merges its diagnostics here.
  if (report.credits && Array.isArray(report.credits.diagnostics)) {
    for (const d of report.credits.diagnostics) report.diagnostics.push({ ...d });
  }
  // A-23 (v1.2.0): the estimator turns a failed quota card into the reason
  // code `window_failed` and drops the vendor's error text, so the panel
  // could never show WHICH failure it was (a revoked sign-in, a 401) even
  // behind a fold. Carry the card's own error string into the report
  // diagnostics — additive, only when a card actually carries one, so the
  // pure converter and the golden baseline are untouched. The epoch gate
  // below reads the same diagnostic: a read failure is a login problem, not
  // "waiting for data", and must never be relabelled accumulating.
  for (const q of (snap && Array.isArray(snap.quotas) ? snap.quotas : [])) {
    if (!q || !q.pin || typeof q.error !== 'string' || !q.error) continue;
    const dup = report.diagnostics.some((d) => d && d.pin === q.pin
      && d.code === 'window_failed' && typeof d.detail === 'string' && d.detail);
    if (!dup) {
      report.diagnostics.push({
        code: 'window_failed', level: 'error', pin: q.pin, detail: q.error,
      });
    }
  }
  if (dataSinceUs !== null && dataSinceUs !== undefined) {
    const droppedInMemory = audit.rows_before !== audit.rows_after
      || audit.points_before !== audit.points_after
      || audit.cards_before !== audit.cards_after;
    if (droppedInMemory) {
      report.diagnostics.push({
        code: 'epoch_filter_dropped_in_memory', level: 'warn',
        detail: `the store query and the in-memory epoch filter disagreed `
          + `(rows ${audit.rows_before}->${audit.rows_after}, points `
          + `${audit.points_before}->${audit.points_after}, cards `
          + `${audit.cards_before}->${audit.cards_after}); the filtered set was used and `
          + 'the counts are in request.epoch',
      });
    }
    applyEpochGate(report, {
      startUs: dataSinceUs,
      nowUs: at,
      cardsDropped: (snap.request && snap.request.epoch && snap.request.epoch.cards_dropped) || [],
      certificatePreEpoch: certificatePredatesEpoch(snap, dataSinceUs),
      // B-3 (v0.5.3): the store's own era total, so `epoch.sum_tokens` (the
      // intervals the estimate rests on) cannot be mistaken for "all tokens in
      // the era" — both are in the block, each says which set it counts.
      eraTokens: store.eraTokenTotals ? store.eraTokenTotals(dataSinceUs) : null,
    });
    if (certificatePredatesEpoch(snap, dataSinceUs)) {
      report.diagnostics.push({
        code: 'epoch_certificate_pending', level: 'warn',
        detail: 'the pull certificate was written before the data epoch, so its '
          + 'total_reported counts rows the estimator may not see and cannot reconcile; '
          + 'the next pull asks for the era window and re-certifies it',
      });
    }
    // A-16: the new `credits` block is additive; schema /7 names it on the
    // store-backed report only (the pure converter still writes /4).
    report.meta.report_schema = REPORT_SCHEMA_CREDITS;
  }
  if (runtime) {
    // SPEC A-7: the report echoes the same effective values `/health` does, so
    // a reader of the numbers can tell what produced them. Added here, outside
    // the estimator: the estimator is a pure function of a snapshot and must
    // stay identical to the Python reference (SPEC B-7).
    report.meta.runtime = typeof runtime === 'function' ? runtime() : runtime;
  }
  return {
    report,
    caveats: caveatList(),
    built_at_us: at,
    built_at: snap.collected_at,
    config: cfg,
    unknown_config_keys: unknownKeys(cfgOverrides),
    tool_version: PROTO_VERSION,
    default_config: DEFAULT_CONFIG,
    // `/summary` and the panel read the epoch without having to reach into the
    // report's `meta`; the same numbers, one object.
    epoch: report.epoch ?? null,
  };
}

/**
 * The epoch block for a store the report has not been built from yet (a cold
 * `/health`): the start and its age, with the counts left `null` — "not counted
 * yet" is a different thing from "zero", and `0` here would claim an epoch that
 * has gathered nothing rather than one nobody has asked about.
 */
export function epochPlaceholder(dataSinceUs, nowUs = Date.now() * 1000) {
  if (dataSinceUs === null || dataSinceUs === undefined) return null;
  return {
    ...epochStartBlock(dataSinceUs, nowUs),
    intervals: null, points: null, sum_tokens: null, ready: null,
    // B-3 (v0.5.3): the same two bases as a built report — and `null`, not 0:
    // "nobody has counted yet" is not "the era holds nothing".
    sum_tokens_basis: 'valid_intervals',
    era_rows: null, era_tokens_total: null, era_tokens_io: null,
    era_tokens_basis: 'all_rows_in_store',
  };
}

/** `dataSince` text -> microseconds, with the built-in default and refusals. */
export { parseDataSince };

function unknownKeys(overrides) {
  if (!overrides) return [];
  return Object.keys(overrides).filter((k) => !(k in DEFAULT_CONFIG));
}

export class ReportCache {
  constructor({ store, collector, maxAgeMs = 60_000, log = () => {}, runtime = null,
    dataSinceUs = null } = {}) {
    this.store = store;
    this.collector = collector;
    this.runtime = runtime;
    this.maxAgeMs = maxAgeMs;
    this.log = log;
    this.dataSinceUs = dataSinceUs;
    this.cached = null;
    this.lastError = null;
  }

  /** The cached report, rebuilt when older than `maxAgeMs` (or when asked). */
  get({ force = false } = {}) {
    const now = Date.now();
    if (!force && this.cached && now - this.cached.built_at_ms < this.maxAgeMs) {
      return this.cached.value;
    }
    try {
      const value = buildReport(this.store, {
        collector: this.collector, runtime: this.runtime, dataSinceUs: this.dataSinceUs,
      });
      this.cached = { built_at_ms: now, value };
      this.lastError = null;
      return value;
    } catch (e) {
      this.lastError = String(e && e.message ? e.message : e);
      this.log(`report build failed: ${this.lastError}`);
      if (this.cached) return this.cached.value;
      throw e;
    }
  }
}
