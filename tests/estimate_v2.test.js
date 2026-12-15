// D-57 (v0.5.7) / SPEC A-13 / A-17 (v0.8.0) — the v2 small-interval estimator.
//
// One clean live interval with ΣΔ>0 must publish a number (labelled 样本少、仅参考).
// A-17 / D-62 changes interval construction to TRANSITION-POINT PAIRING:
//   - a transition point is a sample whose `left` differs from the immediately
//     preceding sample; same-left consecutive samples are never paired;
//   - an interval spans two ADJACENT TRANSITION POINTS (baseline excluded):
//     7:36=1% / 7:37=2% / 7:39=3% -> ONE interval (7:37, 7:39], Δ=1 pt.
//   - the interval boundary is the LOCAL sample time at_us; lastServedAt is
//     NOT used anywhere (final user ruling).
//
// The fixture is a REAL-SHAPED snapshot (same keys as a store snapshot) but a
// hand-built single account — no 23 MB golden file, no network. Negative
// controls (D-38) live in tools/nc/ and tamper real source files.

import { afterAll, describe, expect, test } from 'bun:test';
import {
  estimateV2, livePoints, v2Intervals, lowSample, V2_GATE,
} from '../src/estimate-v2.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EPOCH_GATE } from '../src/epoch.js';
import { Store } from '../src/store.js';
import { buildReport } from '../src/reportbuild.js';
import { renderReport } from '../src/render.js';

const PIN = 'vendor-a/acc-1';
const WINDOW = 'Month';
const EPOCH = '2026-12-07T01:42:21Z';
const T0 = '2026-12-08T02:00:00Z';       // baseline sample
const T1 = '2026-12-08T02:30:00Z';       // transition point #1
const T2 = '2026-12-08T03:00:00Z';       // transition point #2
const RESET = '2027-01-01T00:00:00Z';

function pt(at, left, source = 'live', extra = {}) {
  return { at, left, source, resets_at: RESET, start_source: 'vendor_deduced', ...extra };
}
function row(t, model, tokens, extra = {}) {
  return { t, pin: PIN, model, in: Math.round(tokens * 0.05), out: Math.round(tokens * 0.05),
    cache_read: Math.round(tokens * 0.9), cache_write: 0, status: 200, ...extra };
}

/**
 * THREE samples: baseline 95% -> transition 87% -> transition 74%. The one
 * priced interval is (T1, T2] with Δ=0.13 (13 points), one model, 1.3M tokens.
 * The baseline 95->87 step is NOT an interval (it has no preceding transition).
 */
function baseFixture() {
  const snap = {
    collected_at: T2,
    rows: [row('2026-12-08T02:45:00Z', 'kimi-k3.1-pro', 1_300_000)],
    history: [{ pin: PIN, lines: [{ name: WINDOW, points: [
      pt(T0, 95), pt(T1, 87), pt(T2, 74),
    ] }] }],
  };
  const report = {
    windows: [{ pin: PIN, name: WINDOW, month_mult: 1, month_quota_excluded: null }],
    monthly: [{ pin: PIN, status: 'not_estimable', basis_window: null, source_mult: null }],
  };
  return { snap, report };
}

const startUs = Date.parse(EPOCH) * 1000;

describe('A-17 / D-62 — transition-point pairing (v0.8.0)', () => {
  test('② 7:36=1% / 7:37=2% / 7:39=3% -> exactly ONE interval, Δ=1 pt, window (t1,t2]', () => {
    // `left` is REMAINING %, so the user's usage 1%->2%->3% is left 99->98->97.
    const points = [
      { at: Date.parse('2026-12-08T07:36:00Z') * 1000, left: 99 },
      { at: Date.parse('2026-12-08T07:37:00Z') * 1000, left: 98 },
      { at: Date.parse('2026-12-08T07:39:00Z') * 1000, left: 97 },
    ];
    const rows = [
      { t: '2026-12-08T07:38:00Z', pin: PIN, model: 'm', in: 100, out: 0,
        cache_read: 0, cache_write: 0, status: 200 },
    ];
    const direct = v2Intervals({ points, rows, basis: 'tokens_total' });
    expect(direct.transition_points).toBe(2);   // 7:37, 7:39 (not 7:36)
    expect(direct.intervals.length).toBe(1);
    expect(direct.intervals[0].delta).toBeCloseTo(0.01, 9); // 1 percentage point
    expect(direct.intervals[0].t0).toBe(points[1].at);      // (7:37,
    expect(direct.intervals[0].t1).toBe(points[2].at);      //  7:39]
  });

  test('② same-left consecutive samples never pair (no interval from a flat run)', () => {
    // 1% -> 1% -> 1% : zero transition points, zero intervals — this is a
    // STRUCTURAL rule, not a Δ=0 test.
    const points = [
      { at: 1000, left: 1 }, { at: 2000, left: 1 }, { at: 3000, left: 1 },
    ];
    const direct = v2Intervals({ points, rows: [], basis: 'tokens_total' });
    expect(direct.transition_points).toBe(0);
    expect(direct.intervals.length).toBe(0);
    // a run that goes 1 -> 2 -> 2 -> 3 still has exactly 2 transition points
    const points2 = [
      { at: 1000, left: 1 }, { at: 2000, left: 2 },
      { at: 3000, left: 2 }, { at: 4000, left: 3 },
    ];
    const direct2 = v2Intervals({ points: points2, rows: [], basis: 'tokens_total' });
    expect(direct2.transition_points).toBe(2);
    expect(direct2.intervals.length).toBe(0); // no token in the empty rows
  });

  test('② baseFixture: 3 samples -> one interval, Δ=0.13, publishes 10M', () => {
    const { snap, report } = baseFixture();
    const v2 = estimateV2(snap, report, { startUs, intervalSeconds: 1800 });
    const acc = v2.accounts.find((a) => a.pin === PIN);
    expect(acc.transition_points).toBe(2);
    expect(acc.intervals).toBe(1);
    expect(acc.sum_delta).toBeCloseTo(0.13, 6);
    expect(acc.quota_month).toBe(10_000_000);  // 1.3M / 0.13, Month ×1
    expect(acc.low_sample).toBe(true);
    expect(acc.status).toBe('ok');
  });

});

describe('A-13 / D-57 — v2 small-interval estimate (cumulative method)', () => {
  test('① one live interval, Δ=0.13, publishes a number with 样本少仅参考', () => {
    const { snap, report } = baseFixture();
    const v2 = estimateV2(snap, report, { startUs, intervalSeconds: 1800 });
    const acc = v2.accounts.find((a) => a.pin === PIN);
    expect(acc.status).toBe('ok');
    expect(acc.intervals).toBe(1);
    expect(acc.sum_delta).toBeCloseTo(0.13, 6);
    expect(acc.quota_month).toBe(10_000_000);
    expect(acc.low_sample).toBe(true);
    expect(acc.sample_note).toContain('样本少、仅参考');
    expect(acc.sample_note).toContain('1 个有效区间');
    expect(acc.sample_note).toContain('13');
    expect(acc.models.length).toBe(1);
    expect(acc.models[0].model).toBe('kimi-k3.1-pro');
    expect(acc.models[0].quota_month).toBe(10_000_000);
    expect(v2.ready).toBe(true);
    expect(acc.sources.live).toBe(3);
    expect(acc.sources.poll).toBe(0);
    expect(acc.sources.vendor_history).toBe(0);
    expect(v2.method).toBe('v2-cumulative-live');
    expect(v2.gate).toEqual({ intervals: 1, sum_delta_gt: 0 });
  });

  test('⑤ the gate is genuinely 1 interval / ΣΔ>0 (not the old 3/3)', () => {
    expect(V2_GATE).toEqual({ intervals: 1, points: 0 });
    expect(EPOCH_GATE).toEqual({ intervals: 1, points: 0 });
    const oldGate = { intervals: 3, points: 3.0 };
    const { snap, report } = baseFixture();
    const acc = estimateV2(snap, report, { startUs, intervalSeconds: 1800 }).accounts.find((a) => a.pin === PIN);
    expect(acc.intervals < oldGate.intervals).toBe(true);
    expect(acc.status).toBe('ok');
  });

  test('③ a segment whose interval mixes two models is dropped whole (no share split)', () => {
    const { snap, report } = baseFixture();
    snap.rows.push(row('2026-12-08T02:55:00Z', 'kimi-for-coding', 500_000));
    const acc = estimateV2(snap, report, { startUs, intervalSeconds: 1800 }).accounts.find((a) => a.pin === PIN);
    expect(acc.dropped.mixed_model).toBe(1);
    expect(acc.intervals).toBe(0);
    expect(acc.quota_month).toBeNull();
    expect(acc.models.length).toBe(0);
    expect(acc.reasons).toContain('too_few_intervals');
    const pts = livePoints(snap, PIN, WINDOW, startUs).points;
    const direct = v2Intervals({ points: pts, rows: snap.rows, basis: 'tokens_total' });
    expect(direct.intervals.length).toBe(0);
    expect(direct.dropped.mixed_model).toBe(1);
  });

  test('② poll and vendor_history points never price an interval', () => {
    const { snap, report } = baseFixture();
    snap.history[0].lines[0].points.push(pt('2026-12-08T01:45:00Z', 99, 'poll'));
    snap.history[0].lines[0].points.push(pt('2026-12-08T01:50:00Z', 99, 'vendor_history'));
    const { points, excluded } = livePoints(snap, PIN, WINDOW, startUs);
    expect(points.length).toBe(3);
    expect(excluded.poll).toBe(1);
    expect(excluded.vendor_history).toBe(1);
    const v2 = estimateV2(snap, report, { startUs, intervalSeconds: 1800 });
    const acc = v2.accounts.find((a) => a.pin === PIN);
    expect(acc.sources.poll).toBe(1);
    expect(acc.sources.vendor_history).toBe(1);
    expect(acc.intervals).toBe(1);
    expect(acc.quota_month).toBe(10_000_000);
    expect(v2.source_excluded_totals.poll).toBe(1);
    expect(v2.source_excluded_totals.vendor_history).toBe(1);
  });

  test('④ cumulative ΣT/ΣΔ, never the mean of per-segment T/Δ', () => {
    const { snap, report } = baseFixture();
    // 4 live points, all transitions: 90 -> 80 -> 67 -> 50. Three intervals:
    // (t1,t2]=10pt/1M, (t2,t3]=13pt/1.3M, (t3,t4]=17pt/2M. ΣΔ=0.40, ΣT=4.3M.
    // 5 points -> 4 transitions -> 3 priced intervals (baseline excluded).
    snap.history[0].lines[0].points = [
      pt('2026-12-08T01:00:00Z', 95), pt('2026-12-08T01:30:00Z', 90),
      pt('2026-12-08T02:00:00Z', 80), pt('2026-12-08T02:30:00Z', 67),
      pt('2026-12-08T03:00:00Z', 50),
    ];
    snap.rows = [
      row('2026-12-08T01:35:00Z', 'kimi-k3.1-pro', 1_000_000),
      row('2026-12-08T02:05:00Z', 'kimi-k3.1-pro', 1_300_000),
      row('2026-12-08T02:35:00Z', 'kimi-k3.1-pro', 2_000_000),
    ];
    const v2 = estimateV2(snap, report, { startUs, intervalSeconds: 1800 });
    const acc = v2.accounts.find((a) => a.pin === PIN);
    expect(acc.intervals).toBe(3);
    expect(acc.sum_delta).toBeCloseTo(0.40, 6);
    expect(acc.quota_month).toBeCloseTo(4_300_000 / 0.40, 0);
    const meanWrong = (1_000_000 / 0.10 + 1_300_000 / 0.13 + 2_000_000 / 0.17) / 3;
    expect(acc.quota_month).not.toBeCloseTo(meanWrong, -2); // RED if averaging
  });

  test('⑤ ΣΔ=0 / rebound cannot be divided: no number', () => {
    const { snap, report } = baseFixture();
    snap.history[0].lines[0].points = [pt(T0, 95), pt(T1, 87), pt(T2, 90)]; // rebound pair
    const acc = estimateV2(snap, report, { startUs, intervalSeconds: 1800 }).accounts.find((a) => a.pin === PIN);
    expect(acc.quota_month).toBeNull();
    expect(acc.reasons).toContain('sum_delta_non_positive');
    expect(acc.dropped.negative_delta).toBe(1);
  });

  test('⑦ model quota never exceeds the account quota (D-10 carried)', () => {
    const { snap, report } = baseFixture();
    snap.history[0].lines[0].points = [
      pt('2026-12-08T01:00:00Z', 95), pt('2026-12-08T01:30:00Z', 90),
      pt('2026-12-08T02:00:00Z', 80), pt('2026-12-08T02:30:00Z', 67),
    ];
    snap.rows = [
      row('2026-12-08T01:35:00Z', 'slow-model', 100_000),
      row('2026-12-08T02:05:00Z', 'fast-model', 5_000_000),
    ];
    const acc = estimateV2(snap, report, { startUs, intervalSeconds: 1800 }).accounts.find((a) => a.pin === PIN);
    expect(acc.models.length).toBe(2);
    for (const m of acc.models) {
      if (m.quota_month !== null) {
        expect(m.quota_month).toBeLessThanOrEqual(acc.quota_month * 1.001);
      }
    }
    const fast = acc.models.find((m) => m.model === 'fast-model');
    expect(fast.withdrawn_for_exceeding_account).toBe(true);
    expect(fast.quota_month).toBeNull();
  });

  test('⑥ honesty: span median/max + long_span_intervals reported', () => {
    const { snap, report } = baseFixture();
    // A-17 (v0.8.2): a sampling gap is now a HARD drop. This legacy span-
    // honesty fixture predates the 65 s cadence; run it at a cadence whose
    // 3x threshold (3 x 9000 s = 6.75 h) exceeds the 6.5 h step, so the gap
    // guard is a no-op and the span/long_span fields are what is under test.
    snap.history[0].lines[0].points = [
      pt('2026-12-08T01:00:00Z', 95), pt('2026-12-08T01:30:00Z', 90),
      pt('2026-12-08T02:00:00Z', 80),
      pt('2026-12-08T08:30:00Z', 67), // 6.5h span, no gap at 9000 s cadence
    ];
    snap.rows = [
      row('2026-12-08T01:35:00Z', 'kimi-k3.1-pro', 1_000_000),
      row('2026-12-08T05:00:00Z', 'kimi-k3.1-pro', 1_300_000),
    ];
    const acc = estimateV2(snap, report, { startUs, intervalSeconds: 9000 }).accounts.find((a) => a.pin === PIN);
    expect(acc.intervals).toBe(2);
    expect(acc.span_max_seconds).toBeCloseTo(6.5 * 3600, 0);
    expect(acc.span_median_seconds).toBeGreaterThanOrEqual(1800);
    expect(acc.span_median_seconds).toBeLessThanOrEqual(acc.span_max_seconds);
    // A-17 (v0.8.2): exactly one interval exceeds the 6 h long-span threshold.
    expect(acc.long_span_intervals).toBe(1);
    // median (here ~3.4 h) stays below 6 h — the QA F-5 dilution that made the
    // old median gate miss this; the new MAX gate must still badge it.
    expect(acc.span_median_seconds).toBeLessThan(21600);
    expect(acc.low_sample).toBe(true);
  });

  test('lowSample marks small ΣΔ even with many intervals', () => {
    expect(lowSample(1, 0.13)).toBe(true);
    expect(lowSample(5, 0.05)).toBe(true);
    expect(lowSample(5, 0.5)).toBe(false);
  });

  test('pre-epoch points are excluded (A-11 continues to hold)', () => {
    const { snap, report } = baseFixture();
    snap.history[0].lines[0].points.unshift(pt('2026-12-06T00:00:00Z', 99));
    const { points, excluded } = livePoints(snap, PIN, WINDOW, startUs);
    expect(points.length).toBe(3);
    expect(excluded.pre_epoch).toBe(1);
  });
});

// --- store-backed path ------------------------------------------------------
const e2eDirs = [];
afterAll(() => { for (const d of e2eDirs) rmSync(d, { recursive: true, force: true }); });

describe('A-13 end to end — buildReport publishes report.v2 from a live store', () => {
  const t0Ms = Date.parse(T0), t1Ms = Date.parse(T1), t2Ms = Date.parse(T2);
  const t0 = t0Ms * 1000, t1 = t1Ms * 1000, t2 = t2Ms * 1000;

  function liveStore() {
    const dir = mkdtempSync(join(tmpdir(), 'mq-v2-e2e-'));
    e2eDirs.push(dir);
    const s = new Store(dir);
    s.setEpochStart(startUs);
    s.setAccounts([{ pin: PIN, provider: 'vendor-a', kind: 'key', on: 1, label_alias: 'acc-1' }]);
    s.saveCards([{ pin: PIN, provider: 'vendor-a', kind: 'key', plan: null,
      read_at: new Date(t2Ms).toISOString(), read_at_us: t2,
      windows: [{ name: WINDOW, used: 13, remaining: 87, start: new Date(t0Ms).toISOString(),
        start_source: 'vendor_deduced', resets_at: RESET, limit: null, unit: null }] }]);
    s.addSamples([
      { pin: PIN, window: WINDOW, at_us: t0, left: 95, source: 'live',
        start_source: 'vendor_deduced', resets_us: Date.parse(RESET) * 1000 },
      { pin: PIN, window: WINDOW, at_us: t1, left: 87, source: 'live',
        start_source: 'vendor_deduced', resets_us: Date.parse(RESET) * 1000 },
      { pin: PIN, window: WINDOW, at_us: t2, left: 74, source: 'live',
        start_source: 'vendor_deduced', resets_us: Date.parse(RESET) * 1000 },
    ]);
    s.upsertRows([{ id: 'k1', k: 'k1', t: new Date(t1Ms + 15 * 60_000).toISOString(),
      t_us: t1 + 15 * 60_000 * 1000, pin: PIN, pin_source: 'key_id', provider: 'vendor-a',
      model: 'kimi-k3.1-pro', in: 65_000, out: 65_000, cache_read: 1_170_000,
      cache_write: 0, status: 200 }], { nowUs: t2 });
    const from = new Date(t0Ms - 60_000).toISOString();
    const to = new Date(t2Ms).toISOString();
    s.setCertifiedWindow({ from_us: t0 - 60_000 * 1000, to_us: t2, total: 1,
      at_us: t2, kind: 'full' });
    s.setPullStats({ total: 1, rows_fetched: 1, deduped: 0, pages: 1, pagination: 'offset',
      reconciled_by: 'delivered', window: { kind: 'full', from_us: t0 - 60_000 * 1000,
        to_us: t2, from, to, total_reported: 1, rows_in_store: 1, reconciled: true } });
    return s;
  }

  test('buildReport attaches report.v2 with a number on a single live interval', () => {
    const s = liveStore();
    const built = buildReport(s, { dataSinceUs: startUs, runtime: () => ({ sustained_interval_seconds: 1800 }) });
    expect(built.report.meta.report_schema).toBe('magpie-quota.report/7');
    expect(built.report.v2).toBeTruthy();
    expect(built.report.v2.method).toBe('v2-cumulative-live');
    const acc = built.report.v2.accounts.find((a) => a.pin === PIN);
    expect(acc.window).toBe(WINDOW);
    expect(acc.multiplier).toBe(1);
    expect(acc.sources.live).toBe(3);
    expect(acc.intervals).toBe(1);
    expect(acc.sum_delta).toBeCloseTo(0.13, 6);
    expect(acc.quota_month).toBe(10_000_000);
    expect(acc.low_sample).toBe(true);
    expect(acc.sample_note).toContain('样本少、仅参考');
    expect(acc.models[0].model).toBe('kimi-k3.1-pro');
    expect(built.report.v2.ready).toBe(true);
    s.close();
  });

  test('a vendor_history-only store stays blank in v2 (D-57: never priced)', () => {
    const s = liveStore();
    s.db.query("UPDATE quota_samples SET source = 'vendor_history' WHERE pin = ?").run(PIN);
    const built = buildReport(s, { dataSinceUs: startUs, runtime: () => ({ sustained_interval_seconds: 1800 }) });
    const acc = built.report.v2.accounts.find((a) => a.pin === PIN);
    expect(acc.sources.live).toBe(0);
    expect(acc.sources.vendor_history).toBe(3);
    expect(acc.quota_month).toBeNull();
    expect(acc.reasons).toContain('no_live_interval_source');
    s.close();
  });
});

// --- the page must actually SHOW the v2 number ------------------------------
describe('A-13 page — a single-interval account is not blank', () => {
  const v2Acc = {
    pin: PIN, window: 'Month', multiplier: 1, intervals: 1, sum_delta: 0.13,
    sum_tokens: 1_300_000, quota_month: 10_000_000, low_sample: true,
    sample_note: '样本少、仅参考：只用 1 个有效区间，ΣΔ=13 个百分点',
    status: 'ok', reasons: [],
    sources: { live: 3, poll: 0, vendor_history: 0 },
    dropped: { mixed_model: 0 },
    models: [{ model: 'kimi-k3.1-pro', tokens: 1_300_000, sum_delta: 0.13,
      intervals: 1, share_pct: 100, quota_month: 10_000_000, low_sample: true,
      withdrawn_for_exceeding_account: false }],
  };
  function loadedWithV2() {
    const v1 = {
      pin: PIN, status: 'accumulating', quota_month: null, quota_month_low: null,
      quota_month_high: null, reasons: ['epoch_accumulating'], confidence: 'none',
      reference_only: true, epoch: { start: EPOCH, age_seconds: 60, points: 13,
        intervals: 1, ready: true, accounts: 1, accounts_accumulating: 1,
        accounts_refused: 0, accounts_ready: 0 },
      source_mult: null, basis_window: null,
    };
    return {
      report: {
        meta: { collected_at: T2, counts: { accounts: 1, accounts_estimable: 0 },
          tokens_basis: 'tokens_total', snapshot_complete: true },
        accounts: [{ pin: PIN, provider: 'vendor-a', kind: 'key', on: true }],
        windows: [], monthly: [v1], models: [], diagnostics: [],
        epoch: v1.epoch,
        v2: { method: 'v2-cumulative-live', gate: { intervals: 1, sum_delta_gt: 0 },
          basis: 'tokens_total', interval_seconds: 65, accounts: [v2Acc],
          source_excluded_totals: {}, ready: true },
      },
      caveats: [],
    };
  }
  const OPS = { tzOffsetMinutes: 0, nowMs: Date.parse(T2) };

  test('the v2 card shows the number and 样本少、仅参考, replacing the blank v1 card', () => {
    const html = renderReport(loadedWithV2(), OPS);
    expect(html).toContain('v2-card');
    expect(html).toContain('10.00M');
    expect(html).toContain('样本少、仅参考');
    expect(html).toContain('kimi-k3.1-pro');
    expect(html).not.toContain('<span class="acct-none">没有数字</span>');
  });

  // A-19 / D-64 (v0.9.0): the mechanism is no longer merely 「behind the
  // fold」 — it is DELETED from the v2 card entirely; layer 3 is a 统计明细
  // table. Both the open card and the fold must be free of the old words.
  test('A-19: the v2 card has no mechanism text in either the open part or layer 3', () => {
    const html = renderReport(loadedWithV2(), OPS);
    const at = html.indexOf('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct v2-card"');
    // balanced <div> walk to the v2 card's own close (card outer is now a div)
    const re = /<div\b|<\/div>/g;
    let depth = 0; let m; let cardEnd = html.length;
    re.lastIndex = at;
    while ((m = re.exec(html)) !== null) {
      if (m[0] !== '</div>') depth += 1;
      else if (--depth === 0) { cardEnd = re.lastIndex; break; }
    }
    const tech = html.indexOf('<details class="collapse collapse-arrow tech"', at);
    const card = html.slice(at, cardEnd);
    const open = html.slice(at, tech);
    const fold = html.slice(tech, cardEnd);
    for (const w of ['累计法', 'ΣΔ', '有效区间', 'source=live', '缓存', '供应商历史']) {
      expect(open).not.toContain(w);
      expect(fold).not.toContain(w);
    }
    expect(card).toContain('统计明细');
  });

  test('a v2 number never replaces a v1 number (D-33)', () => {
    const loaded = loadedWithV2();
    loaded.report.monthly[0].status = 'ok';
    loaded.report.monthly[0].quota_month = 999_999_999;
    loaded.report.monthly[0].quota_month_low = 999_000_000;
    loaded.report.monthly[0].quota_month_high = 1_000_000_000;
    loaded.report.monthly[0].reasons = [];
    loaded.report.monthly[0].reference_only = false;
    const html = renderReport(loaded, OPS);
    expect(html).not.toContain('v2-card');
  });

  test('layer 1/2 carry no bare reason codes', () => {
    const html = renderReport(loadedWithV2(), OPS);
    const at = html.indexOf('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct v2-card"');
    const tech = html.indexOf('<details class="collapse collapse-arrow tech"', at);
    expect(html.slice(at, tech)).not.toMatch(/sum_delta_non_positive|too_few_intervals/);
  });
});
