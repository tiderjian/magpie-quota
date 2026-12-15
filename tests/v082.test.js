// v0.8.2 (SPEC cccac34) — QA F-5 correction. Three additive changes:
//   ① sampling_gap hard guard — derived from consecutive live at_us, NO new
//      collector/snapshot/column/schema field; an interval whose sample series
//      spans a gap is dropped whole and counted in dropped.sampling_gap.
//   ② the 「样本少、仅参考」 badge keys off span_MAX_seconds > 21600, not the
//      median (QA F-5 C: median 1820 s but −54.5% error).
//   ③ `long_span_intervals` (>6 h interval count) added; `same_value_run_max`
//      is now a NEUTRAL statement (no "not fresh / untrustworthy" judgement).
//
// The real negative controls (tamper source, run tests, raw RED) live in
// tools/nc/run-nc.sh; the "wrong path" witnesses here are pure arithmetic and
// do NOT count as negative controls on their own (SPEC D-38).

import { describe, expect, test } from 'bun:test';
import {
  estimateV2, lowSample, markSamplingGaps, gapThresholdSeconds,
  LOW_SAMPLE_SPAN_SECONDS, SAMPLING_GAP_FACTOR,
} from '../src/estimate-v2.js';
import { renderReport } from '../src/render.js';

const PIN = 'vendor-a/acc-1';
const RESET = '2027-01-01T00:00:00Z';

function pt(atSec, left, extra = {}) {
  return { at: new Date(atSec * 1000).toISOString(), left, source: 'live',
    resets_at: RESET, start_source: 'vendor_deduced', ...extra };
}
// markSamplingGaps consumes the SAME shape livePoints emits: `at` is numeric
// microseconds (parseTs output), not an ISO string.
function ptUs(atSec, left) {
  return { at: atSec * 1e6, left };
}
function row(tSec, tokens, model = 'm') {
  return { t: new Date(tSec * 1000).toISOString(), pin: PIN, model,
    in: tokens, out: 0, cache_read: 0, cache_write: 0, status: 200 };
}
const T0 = Date.parse('2026-12-08T00:00:00Z') / 1000;

function snapWith(points, rows) {
  return { collected_at: new Date((T0 + 10 * 3600) * 1000).toISOString(), rows,
    history: [{ pin: PIN, lines: [{ name: 'Month', points }] }] };
}
const REPORT = { windows: [{ pin: PIN, name: 'Month', month_mult: 1,
  month_quota_excluded: null }], monthly: [] };
const OPTS = { startUs: (T0 - 1000) * 1e6 };

// ===========================================================================
// ① gap derived from at_us — no new field; hard drop; count sampling_gap
// ===========================================================================
describe('A-17 (v0.8.2) — sampling_gap hard guard from at_us', () => {
  test('threshold is 3 x interval_seconds (default 195 s)', () => {
    expect(SAMPLING_GAP_FACTOR).toBe(3);
    expect(gapThresholdSeconds(65)).toBe(195);
    expect(gapThresholdSeconds(120)).toBe(360);
    expect(gapThresholdSeconds(null)).toBe(195); // defaults to 65 s
  });

  test('markSamplingGaps stamps only the point AFTER a >3x at_us step', () => {
    const pts = [ptUs(0, 99), ptUs(65, 98), ptUs(195 + 10, 97), ptUs(260 + 10, 96)];
    const marked = markSamplingGaps(pts, 65);
    // 0->65 ok, 65->205 is 140 s ok, 205->270 is 65 s ok → no gap at 65 s.
    expect(marked.filter((p) => p.gap_before).length).toBe(0);
    const withGap = [ptUs(0, 99), ptUs(65, 98),
      ptUs(65 + 6 * 3600, 97), ptUs(65 + 6 * 3600 + 65, 96)];
    const marked2 = markSamplingGaps(withGap, 65);
    // the 6 h step lands on index 2 only; its stamp is derived from at_us.
    expect(marked2.filter((p) => p.gap_before).length).toBe(1);
    expect(marked2[2].gap_before).toBe(true);
    // exactly at the threshold is NOT a gap (strictly greater).
    const atEdge = [ptUs(0, 99), ptUs(195, 98)];
    expect(markSamplingGaps(atEdge, 65)[1].gap_before).toBeUndefined();
  });

  test('normal 65 s series: no drop, quota priced', () => {
    const pts = [pt(T0, 99), pt(T0 + 65, 98), pt(T0 + 130, 97), pt(T0 + 195, 96)];
    const rows = [row(T0 + 65 + 1, 30_000), row(T0 + 130 + 1, 30_000),
      row(T0 + 195 + 1, 30_000)];
    const acc = estimateV2(snapWith(pts, rows), REPORT, OPTS).accounts.find((a) => a.pin === PIN);
    expect(acc.dropped.sampling_gap).toBe(0);
    expect(acc.intervals).toBe(2);
    expect(acc.status).toBe('ok');
    expect(acc.quota_month).toBe(3_000_000); // ΣT=90k, ΣΔ=0.03
  });

  test('a 6 h hole mid-series drops the spanning interval, sampling_gap=1', () => {
    const pts = [pt(T0, 99), pt(T0 + 65, 98),
      pt(T0 + 65 + 6 * 3600, 97), pt(T0 + 130 + 6 * 3600, 96)];
    const rows = [row(T0 + 65 + 1, 1_000_000), row(T0 + 65 + 6 * 3600 + 1, 1_000_000),
      row(T0 + 130 + 6 * 3600 + 1, 1_000_000)];
    const v2 = estimateV2(snapWith(pts, rows), REPORT, OPTS);
    const acc = v2.accounts.find((a) => a.pin === PIN);
    // the 98->97 transition is preceded by a 6 h gap → that interval is dropped;
    // the 97->96 transition (65 s later) is clean and survives.
    expect(acc.dropped.sampling_gap).toBeGreaterThanOrEqual(1);
    expect(acc.intervals).toBeLessThan(2);
    expect(acc.quota_month).not.toBe(3_000_000);
  });

  test('QA F-5 scenario C witness: gap guard removes the −54.5% error', () => {
    // Truth = 3,000,000 token / 100 pt = 30,000 token per percentage point.
    // Recovery interval carries 13 points of Δ but only ~6 h of token rows
    // (the other ~6 h are missing during our outage) → naive ΣT/ΣΔ ≈ 1.36M.
    const pts = [pt(T0, 99), pt(T0 + 65, 98), pt(T0 + 65 + 6 * 3600, 85)];
    // only 0.5 h of rows after recovery (the 6 h hole is missing rows)
    const rows = [row(T0 + 65 + 6 * 3600 + 30, 1_363_636)];
    const snap = snapWith(pts, rows);
    const guarded = estimateV2(snap, REPORT, OPTS).accounts.find((a) => a.pin === PIN);
    // with the guard: the 98->85 interval spans the gap → dropped; only the
    // first (clean) interval prices, so no bogus large-Δ ratio leaks in.
    expect(guarded.dropped.sampling_gap).toBeGreaterThanOrEqual(1);
    // The "wrong path" (no guard) 1.36M / 0.13 ≈ 10.5M is a 250% over-shoot,
    // while QA's fuller fixture produced −54.5% (1.36M with the FULL 13 pt Δ
    // spread over doubled time). Either way the guard MUST drop it: assert the
    // gap-bearing interval is not among the priced ones.
    expect(guarded.intervals).toBeLessThanOrEqual(1);
  });

  test('no new field is required: only at_us (parsed at) drives the guard', () => {
    const pts = [ptUs(0, 99), ptUs(6 * 3600, 98)];
    // a raw point has no gap_before/gap field at all
    expect(Object.keys(pts[1])).not.toContain('gap_before');
    expect(markSamplingGaps(pts, 65)[1].gap_before).toBe(true); // still detected
  });
});

// ===========================================================================
// ② span_max gate (not median)
// ===========================================================================
describe('A-17 (v0.8.2) — span_MAX, not median, triggers the badge', () => {
  test('threshold constant stays 21600 s', () => {
    expect(LOW_SAMPLE_SPAN_SECONDS).toBe(21600);
  });

  test('span_max=21601 with normal median still triggers; 21600 does not', () => {
    // n>=2 and ΣΔ>=0.1 so only the span term decides.
    expect(lowSample(5, 0.5, 21601)).toBe(true);
    expect(lowSample(5, 0.5, 21600)).toBe(false); // strictly greater
  });

  test('QA F-5 dilution witness: normal median cannot trigger a max-only gate', () => {
    // the median of [65, 65, 65, 23400] is 65 s — the old median gate saw
    // nothing; the max (23400 s) must badge it.
    const spans = [65, 65, 65, 23400].sort((a, b) => a - b);
    const median = (spans[1] + spans[2]) / 2;
    expect(median).toBe(65);
    expect(lowSample(4, 0.5, median)).toBe(false);
    expect(lowSample(4, 0.5, 23400)).toBe(true);
  });

  test('the two original terms still hold', () => {
    expect(lowSample(1, 0.5)).toBe(true);
    expect(lowSample(5, 0.05)).toBe(true);
    expect(lowSample(5, 0.5)).toBe(false);
  });
});

// ===========================================================================
// ③ long_span_intervals + neutral same_value_run_max text
// ===========================================================================
describe('A-17 (v0.8.2) — long_span_intervals + neutral run text', () => {
  test('estimateV2 publishes long_span_intervals (additive, per account)', () => {
    const STEP = 22000; // > 6 h span
    // Two intervals with big deltas (0.10 + 0.10 = 0.20 >= LOW_SAMPLE_SUM_DELTA)
    // and n>=2, so NEITHER of the other two gate terms can force the badge —
    // only the span term decides. This makes the median→max negative control
    // discriminating: reverting to the median turns low_sample false.
    const pts = [pt(T0, 99), pt(T0 + 65, 80),
      pt(T0 + 65 + STEP, 70), pt(T0 + 130 + STEP, 60)];
    const rows = [row(T0 + 65 + 1, 1_000_000), row(T0 + 65 + STEP + 1, 1_000_000)];
    // 9000 s cadence → 3x=27000 s, so the 22000 s step is not a gap; the
    // 80->70 interval spans 22000 s (>6 h) and counts as one long interval.
    const acc = estimateV2(snapWith(pts, rows), REPORT,
      { ...OPTS, intervalSeconds: 9000 }).accounts.find((a) => a.pin === PIN);
    expect(acc.long_span_intervals).toBe(1);
    expect(acc.intervals).toBe(2);
    expect(acc.sum_delta).toBeCloseTo(0.20, 6);
    // QA F-5 shape: one 65 s interval + one >6 h interval → normal median
    // (~11033 s) but an abnormal max (22000 s). The badge MUST key off the
    // max; reverting to the median here is the median→max negative control.
    expect(acc.span_median_seconds).toBeLessThan(21600);
    expect(acc.span_max_seconds).toBeGreaterThan(21600);
    expect(acc.low_sample).toBe(true);
  });

  function rendered(runMax, longSpan) {
    const v2Acc = {
      pin: PIN, window: 'Month', multiplier: 1, intervals: 2, sum_delta: 0.2,
      sum_tokens: 1_300_000, quota_month: 6_500_000, low_sample: true,
      sample_note: null, status: 'ok', reasons: [],
      sources: { live: 3, poll: 0, vendor_history: 0 },
      dropped: { mixed_model: 0 }, same_value_run_max: runMax,
      long_span_intervals: longSpan,
      span_median_seconds: 65, span_max_seconds: 65,
      models: [{ model: 'kimi-k3.1-pro', tokens: 1_300_000, sum_delta: 0.2,
        intervals: 2, share_pct: 100, quota_month: 6_500_000, low_sample: true,
        withdrawn_for_exceeding_account: false }],
    };
    return renderReport({
      report: {
        meta: { collected_at: new Date(T0 * 1000).toISOString(),
          counts: { accounts: 1, accounts_estimable: 0 }, tokens_basis: 'tokens_total',
          snapshot_complete: true },
        accounts: [{ pin: PIN, provider: 'vendor-a', kind: 'key', on: true }],
        windows: [], monthly: [{ pin: PIN, status: 'accumulating', quota_month: null,
          quota_month_low: null, quota_month_high: null,
          reasons: ['epoch_accumulating'], confidence: 'none', reference_only: true,
          source_mult: null, basis_window: null }],
        models: [], diagnostics: [],
        v2: { method: 'v2-cumulative-live', gate: { intervals: 1, sum_delta_gt: 0 },
          basis: 'tokens_total', interval_seconds: 65, accounts: [v2Acc],
          source_excluded_totals: {}, ready: true },
      }, caveats: [],
    }, { tzOffsetMinutes: 0, nowMs: T0 * 1000 });
  }

  // A-19 / D-64 (v0.9.0): these two statistics still ride in the report JSON
  // (the estimator assertions above are untouched), but they are NO LONGER
  // printed in the UI — 第 3 层 became a 统计明细 table, not a 论证文.
  test('layer 3 no longer prints the neutral-run count (A-19)', () => {
    const html = rendered(28, 0);
    expect(html).not.toContain('同一占用值连续读到');
    expect(html).not.toContain('same_value_run_max');
  });

  test('layer 3 no longer prints long_span_intervals (A-19)', () => {
    const html = rendered(28, 2);
    expect(html).not.toContain('跨度超过 6 小时的区间');
    expect(html).not.toContain('long_span_intervals');
  });
});
