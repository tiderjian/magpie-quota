// v0.8.1 (SPEC d2755df) — review + QA follow-ups, algorithm body untouched.
//
// This file concentrates the NEW assertions so the real negative controls in
// tools/nc/run-nc.sh can point at one target:
//   NC-2a — same-left samples wrongly paired must change ΣT/Δ/quota (numeric).
//   NC-C1 — the v2 card cadence phrase must read report.v2.interval_seconds,
//           never a typed-in "65 秒".
//   NC-span — span_median > 21600 must force the 样本少 badge.
//   NC-samerun — same_value_run_max must count the longest same-left run,
//                including the first segment.
// A-17 body (transition pairing, at_us boundary, mixed-model drop, cumulative
// method), v1, golden headlines and lastServedAt zero-reference are NOT here.

import { describe, expect, test } from 'bun:test';
import {
  estimateV2, lowSample, sameValueRunMax, v2Intervals,
  LOW_SAMPLE_SPAN_SECONDS,
} from '../src/estimate-v2.js';
import { renderReport } from '../src/render.js';

const PIN = 'vendor-a/acc-1';
const T2 = '2026-12-08T03:00:00Z';

// ---------------------------------------------------------------------------
// NC-2a — same-left wrongly paired is a NUMERIC defect, not just a stat line.
// left = 99,99,98,98,97,96. Correct pairing gives 2 priced intervals
// (ΣT=60, ΣΔ=0.02, quota=3000); pairing same-left points too (the NC-2 tamper)
// drops to 1 interval (ΣT=40, ΣΔ=0.01) and INFLATES quota to 4000. These exact
// numbers make the negative control RED on the number face, not only on a
// transition_count statistic.
// ---------------------------------------------------------------------------
function nc2aFixture() {
  const base = Date.parse('2026-12-08T00:00:00Z') * 1000;
  const ats = [0, 65, 130, 195, 260, 325].map((s) => base + s * 1e6);
  const lefts = [99, 99, 98, 98, 97, 96];
  const points = ats.map((at, i) => ({ at, left: lefts[i], resets_at: null, start: null }));
  const rows = [];
  for (let i = 1; i < ats.length; i += 1) {
    // 20 tokens in each (at[i-1], at[i]] window, one model.
    const t = new Date((ats[i - 1] + ats[i]) / 2 / 1000).toISOString();
    rows.push({ t, pin: PIN, model: 'm', in: 20, out: 0,
      cache_read: 0, cache_write: 0, status: 200 });
  }
  return { points, rows };
}

function totals(intervals) {
  const tokens = intervals.reduce((s, iv) => s + iv.tokens, 0);
  const delta = intervals.reduce((s, iv) => s + iv.delta, 0);
  return { tokens, delta: Math.round(delta * 1e6) / 1e6,
    quota: delta > 0 ? Math.round(tokens / delta * 1e6) / 1e6 : null };
}

describe('NC-2a — numeric guard against same-left mis-pairing', () => {
  test('correct transition pairing prices ΣT=60 / ΣΔ=0.02 / quota=3000', () => {
    const { points, rows } = nc2aFixture();
    const res = v2Intervals({ points, rows, basis: 'tokens_total' });
    expect(res.transition_points).toBe(3);   // 99→98 @2, 98→97 @4, 97→96 @5
    expect(res.intervals.length).toBe(2);
    const t = totals(res.intervals);
    expect(t.tokens).toBe(60);
    expect(t.delta).toBeCloseTo(0.02, 6);
    expect(t.quota).toBeCloseTo(3000, 6);
  });

  test('the wrong path (same-left also pairs) would be ΣT=40 / ΣΔ=0.01 / quota=4000 — guard is non-vacuous', () => {
    // This is a pure arithmetic witness of what the NC-2 tamper produces; the
    // tamper itself is executed in tools/nc/run-nc.sh against the real source.
    const { points, rows } = nc2aFixture();
    // Reproduce the NC-2 tamper exactly: a point becomes a "transition" when
    // its left EQUALS the previous sample (instead of differing). Here those
    // are indices 1 (99==99) and 3 (98==98); they pair into ONE interval
    // (at1, at3] whose window holds rows 2 and 3 = 40 tokens, Δ=(99-98)/100.
    const transitions = [];
    for (let i = 1; i < points.length; i += 1) {
      if (Number(points[i].left) === Number(points[i - 1].left)) transitions.push(points[i]);
    }
    const naive = [];
    for (let j = 1; j < transitions.length; j += 1) {
      const p0 = transitions[j - 1];
      const p1 = transitions[j];
      const d = (p0.left - p1.left) / 100;
      if (d <= 0) continue;
      let tokens = 0;
      for (const r of rows) {
        const t = Date.parse(r.t) * 1000;
        if (t > p0.at && t <= p1.at) tokens += r.in + r.out + r.cache_read + r.cache_write;
      }
      naive.push({ delta: d, tokens });
    }
    const t = totals(naive);
    expect(t.tokens).toBe(40);
    expect(t.delta).toBeCloseTo(0.01, 6);
    expect(t.quota).toBeCloseTo(4000, 6);
    // the incorrect path INFLATES the quota (understates consumption) — the
    // concrete harm the reviewer's token-attribution probe exposed.
    expect(t.quota).toBeGreaterThan(3000);
  });
});

// ---------------------------------------------------------------------------
// A-17⑥ — span_median > 21600 (>6 h) forces 样本少, even with many intervals
// and a large ΣΔ. The 21599/21601 boundary is the guard.
// ---------------------------------------------------------------------------
describe('A-17⑥ — long median span forces the 样本少 badge', () => {
  test('threshold constant is 21600 s (6 h)', () => {
    expect(LOW_SAMPLE_SPAN_SECONDS).toBe(21600);
  });

  test('span 21601 (>6 h) -> low_sample true; 21599 -> false (n>=2, ΣΔ>=0.1)', () => {
    expect(lowSample(5, 0.5, 21601)).toBe(true);
    expect(lowSample(5, 0.5, 21599)).toBe(false);
    expect(lowSample(5, 0.5, 21600)).toBe(false); // strictly greater
  });

  test('the two original terms still hold without a span', () => {
    expect(lowSample(1, 0.5)).toBe(true);       // too few
    expect(lowSample(5, 0.05)).toBe(true);      // small ΣΔ
    expect(lowSample(5, 0.5)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// same_value_run_max — longest run of consecutive samples with the SAME left.
// ---------------------------------------------------------------------------
describe('v0.8.1 — same_value_run_max', () => {
  test('99,99,99,98,98,97 -> 3', () => {
    const pts = [99, 99, 99, 98, 98, 97].map((left) => ({ left }));
    expect(sameValueRunMax(pts)).toBe(3);
  });
  test('all equal 99,99,99 -> 3 (and 0 priced intervals)', () => {
    const pts = [99, 99, 99].map((left) => ({ left }));
    expect(sameValueRunMax(pts)).toBe(3);
    const res = v2Intervals({ points: pts.map((p, i) => ({ ...p, at: i })), rows: [] });
    expect(res.intervals.length).toBe(0);
  });
  test('99,98,97 -> 1', () => {
    const pts = [99, 98, 97].map((left) => ({ left }));
    expect(sameValueRunMax(pts)).toBe(1);
  });
  test('no points -> 0; non-numeric left is skipped', () => {
    expect(sameValueRunMax([])).toBe(0);
    expect(sameValueRunMax([{ left: null }, { left: 99 }, { left: 98 }])).toBe(1);
  });
  test('estimateV2 publishes same_value_run_max on the account', () => {
    const base = Date.parse('2026-12-08T00:00:00Z') * 1000;
    const ats = [0, 65, 130, 195, 260, 325].map((s) => base + s * 1e6);
    const lefts = [99, 99, 99, 98, 98, 97];
    const points = ats.map((at, i) => ({ at: new Date(at / 1000).toISOString(),
      left: lefts[i], source: 'live',
      resets_at: '2027-01-01T00:00:00Z', start_source: 'vendor_deduced' }));
    const rows = [{ t: '2026-12-08T00:05:00Z', pin: PIN, model: 'm',
      in: 1_300_000, out: 0, cache_read: 0, cache_write: 0, status: 200 }];
    const snap = { collected_at: T2, rows,
      history: [{ pin: PIN, lines: [{ name: 'Month', points }] }] };
    const report = { windows: [{ pin: PIN, name: 'Month', month_mult: 1,
      month_quota_excluded: null }], monthly: [] };
    const v2 = estimateV2(snap, report, { startUs: base - 1000 * 1000 });
    const acc = v2.accounts.find((a) => a.pin === PIN);
    expect(acc.same_value_run_max).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// C1 — the cadence phrase comes from report.v2.interval_seconds.
// ---------------------------------------------------------------------------
function reportWithInterval(intervalSeconds) {
  const v2Acc = {
    pin: PIN, window: 'Month', multiplier: 1, intervals: 2, sum_delta: 0.2,
    sum_tokens: 1_300_000, quota_month: 6_500_000, low_sample: true,
    sample_note: null, status: 'ok', reasons: [],
    sources: { live: 3, poll: 0, vendor_history: 0 },
    dropped: { mixed_model: 0 }, same_value_run_max: 2,
    span_median_seconds: 65, span_max_seconds: 65,
    models: [{ model: 'kimi-k3.1-pro', tokens: 1_300_000, sum_delta: 0.2,
      intervals: 2, share_pct: 100, quota_month: 6_500_000, low_sample: true,
      withdrawn_for_exceeding_account: false }],
  };
  const v1 = { pin: PIN, status: 'accumulating', quota_month: null,
    quota_month_low: null, quota_month_high: null, reasons: ['epoch_accumulating'],
    confidence: 'none', reference_only: true, source_mult: null, basis_window: null };
  return {
    report: {
      meta: { collected_at: T2, counts: { accounts: 1, accounts_estimable: 0 },
        tokens_basis: 'tokens_total', snapshot_complete: true },
      accounts: [{ pin: PIN, provider: 'vendor-a', kind: 'key', on: true }],
      windows: [], monthly: [v1], models: [], diagnostics: [],
      v2: { method: 'v2-cumulative-live', gate: { intervals: 1, sum_delta_gt: 0 },
        basis: 'tokens_total', interval_seconds: intervalSeconds, accounts: [v2Acc],
        source_excluded_totals: {}, ready: true },
    },
    caveats: [],
  };
}

// A-19 / D-64 (v0.9.0): the cadence phrase was a 「数据怎么算的」 mechanism
// note. The 统计明细 fold no longer prints it at all — interval_seconds still
// rides in report.v2 (and the estimator still marks gaps with it), it just no
// longer occupies the user's view. These guards now pin its ABSENCE in the UI.
describe('A-19 — v2 card no longer prints the cadence/source mechanism', () => {
  const ops = { tzOffsetMinutes: 0, nowMs: Date.parse(T2) };

  const v2Card = (html) => html.slice(html.indexOf('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct v2-card"'));
  for (const sec of [120, 1800, 65, null]) {
    test(`interval_seconds=${sec}: no cadence phrase reaches the v2 card`, () => {
      const card = v2Card(renderReport(reportWithInterval(sec), ops));
      expect(card).not.toContain('直读');
      expect(card).not.toContain('未知间隔');
      expect(card).not.toContain('65 秒');
      expect(card).toContain('统计明细');
    });
  }
});
