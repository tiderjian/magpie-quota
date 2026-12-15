// v0.9.0 (SPEC 167a89c, A-19/D-64) — the v2 `dropped` counters NO LONGER appear
// as reason codes / Chinese long notes on the page. They still ride in report
// JSON (for troubleshooting), but the UI prints ONE plain-Chinese line:
// 「另有 N 段数据不完整，未计入」 (N = sum of all dropped counters, N=0 -> no
// line). A-14 still holds: that line sits strictly inside the `<details
// data-layer="3">` fold; layers 1/2 stay conclusion-only.
//
// 0.8.5 (SPEC 403da9f) had the opposite display — it printed every dropped
// reason code with its Chinese note in layer 3. A-19 reverses that display;
// this file now pins the reversal. The estimator's dropped object itself is
// untouched (asserted here from a REAL estimate), only its presentation changed.
//
// The real tamper-source / run-tests / raw-RED negative controls are in
// tools/nc/run-nc.sh (NC-layer = A-14, NC-codes = reason-code list regression).

import { describe, expect, test } from 'bun:test';
import { estimateV2 } from '../src/estimate-v2.js';
import { renderReport } from '../src/render.js';

const PIN = 'vendor-a/acc-1';
const RESET = '2027-01-01T00:00:00Z';
const T0 = Date.parse('2026-12-08T00:00:00Z') / 1000;
const T0_MS = T0 * 1000;

const pt = (atSec, left) => ({
  at: new Date(atSec * 1000).toISOString(), left, source: 'live',
  resets_at: RESET, start_source: 'vendor_deduced',
});

/**
 * 24 transition points 200 s apart (> 3×65 = 195 s gap threshold). Every one
 * of the 23 priced intervals spans a sampling hole, so the guard drops ALL:
 * 0 intervals, `status='not_estimable'`, `dropped.sampling_gap=23`.
 */
function allDroppedSeries() {
  const pts = [pt(T0, 100)];
  for (let k = 1; k <= 24; k += 1) pts.push(pt(T0 + 200 * k, 100 - k));
  return pts;
}

function snapWith(points, rows = []) {
  return {
    collected_at: new Date((T0 + 10 * 3600) * 1000).toISOString(), rows,
    history: [{ pin: PIN, lines: [{ name: 'Month', points }] }],
  };
}
const REP0 = { windows: [{ pin: PIN, name: 'Month', month_mult: 1,
  month_quota_excluded: null }], monthly: [] };

/** A REAL estimator account from the all-dropped series (not a hand-typed one). */
function allDroppedAccount() {
  return estimateV2(snapWith(allDroppedSeries()), REP0,
    { startUs: (T0 - 1000) * 1e6, intervalSeconds: 65 })
    .accounts.find((a) => a.pin === PIN);
}

/** A-19 ⑭: the estimator's raw gap stays; the DISPLAY N now counts only
 *  whitelist loss. Add real data loss so the human line still has a count. */
function withLoss(acc, n = 23) {
  return { ...acc, dropped: { ...acc.dropped, outside_log: n } };
}

function reportFor(v2Acc, { v1Status = 'not_estimable', v1Quota = null,
  v1Reasons = ['too_few_intervals'] } = {}) {
  return {
    meta: { collected_at: new Date(T0_MS).toISOString(),
      counts: { accounts: 1, accounts_estimable: 0 },
      tokens_basis: 'tokens_total', snapshot_complete: true },
    accounts: [{ pin: PIN, provider: 'vendor-a', kind: 'key', on: true }],
    windows: [], models: [], diagnostics: [],
    monthly: [{ pin: PIN, status: v1Status, quota_month: v1Quota,
      quota_month_low: null, quota_month_high: null, reasons: v1Reasons,
      confidence: 'none', reference_only: true, source_mult: null, basis_window: null }],
    v2: { method: 'v2-cumulative-live', gate: { intervals: 1, sum_delta_gt: 0 },
      basis: 'tokens_total', interval_seconds: 65, accounts: [v2Acc],
      source_excluded_totals: {}, ready: v2Acc.status === 'ok' },
  };
}
const OPTS = { tzOffsetMinutes: 0, nowMs: T0_MS };

/** Layers 1+2 of the single card: its open part, up to the layer-3 fold. */
function openPart(html) {
  const at = html.indexOf('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct"');
  const tech = html.indexOf('<details class="collapse collapse-arrow tech"', at);
  return html.slice(at, tech < 0 ? html.length : tech);
}

/** The `<details ...>` tag that directly encloses `html[idx]`. */
function enclosingDetails(html, idx) {
  const before = html.slice(0, idx);
  const open = before.lastIndexOf('<details');
  return before.slice(open, before.indexOf('>', open) + 1);
}

const REASON_CODES = ['sampling_gap', 'mixed_model', 'zero_delta', 'crossed_reset',
  'no_tokens', 'no_reading', 'negative_delta'];

// ===========================================================================
// (b) — the exact review scenario: guard drops everything, not_estimable, gap=23
// ===========================================================================
describe('v0.9.0 (b) — a guard that drops ALL intervals still reports the count', () => {
  test('the estimator really produces not_estimable + sampling_gap=23', () => {
    const acc = allDroppedAccount();
    expect(acc.status).toBe('not_estimable');
    expect(acc.quota_month).toBeNull();
    expect(acc.intervals).toBe(0);
    expect(acc.dropped.sampling_gap).toBe(23);
    expect(acc.reasons).toContain('too_few_intervals');
  });

  test('the no-number page shows ONE human line, no reason codes', () => {
    const acc = withLoss(allDroppedAccount());
    const html = renderReport({ report: reportFor(acc), caveats: [] }, OPTS);

    expect(html).toContain('另有 23 段数据不完整，未计入');
    expect(html).not.toContain('这段数据被丢弃的区间');
    expect(html).not.toContain('采样中断，这段数据不配对故丢弃');
    expect(html).not.toContain('× 23');
    for (const code of REASON_CODES) expect(html).not.toContain(code);
  });

  test('A-14: layers 1/2 stay conclusion-only — zero mechanism hits', () => {
    const acc = withLoss(allDroppedAccount());
    const html = renderReport({ report: reportFor(acc), caveats: [] }, OPTS);
    const open = openPart(html);
    expect(open).toContain('没有数字');
    expect(open).not.toContain('未计入');
    for (const code of REASON_CODES) expect(open).not.toContain(code);
  });

  test('A-14: the human line sits inside a data-layer="3" element', () => {
    const acc = withLoss(allDroppedAccount());
    const html = renderReport({ report: reportFor(acc), caveats: [] }, OPTS);
    const idx = html.indexOf('另有 23 段数据不完整，未计入');
    expect(idx).toBeGreaterThan(-1);
    const tag = enclosingDetails(html, idx);
    expect(tag).toContain('data-layer="3"');
    // removing data-layer="3" (or moving the block up to layers 1/2) goes RED
  });
});

// ===========================================================================
// accumulating — the other v2 no-number state
// ===========================================================================
describe('v0.9.0 — accumulating no-number card also uses the human line', () => {
  test('a v1 accumulating card shows the count in layer 3, not on first screen', () => {
    const acc = { ...withLoss(allDroppedAccount()), status: 'accumulating',
      reasons: ['epoch_accumulating', 'too_few_intervals'] };
    const html = renderReport({ report: reportFor(acc, {
      v1Status: 'accumulating', v1Reasons: ['epoch_accumulating'],
    }), caveats: [] }, OPTS);
    expect(html).toContain('另有 23 段数据不完整，未计入');
    for (const code of REASON_CODES) expect(html).not.toContain(code);
    expect(openPart(html)).not.toContain('未计入');
  });
});

// ===========================================================================
// (c) — v1 has a number; the v2 path is blank and still reports the count
// ===========================================================================
describe('v0.9.0 (c) — a v1 card with a number still shows the human line', () => {
  test('the count is in layer 3 even though v1 publishes a number', () => {
    const acc = withLoss(allDroppedAccount());
    const html = renderReport({ report: reportFor(acc, {
      v1Status: 'ok', v1Quota: 5_825_302_943, v1Reasons: [],
    }), caveats: [] }, OPTS);
    expect(html).toContain('另有 23 段数据不完整，未计入');
    expect(html).not.toContain('× 23');
    for (const code of REASON_CODES) expect(html).not.toContain(code);
    expect(openPart(html)).not.toContain('未计入');
  });
});

// ===========================================================================
// no noise — a clean v1 card with no v2 dropped counters prints nothing extra
// ===========================================================================
describe('v0.9.0 — zero dropped counters means no line', () => {
  test('a v2 account with zero dropped adds no cause line', () => {
    const acc = { ...allDroppedAccount(), status: 'ok', quota_month: 5_825_302_943,
      dropped: { mixed_model: 0, sampling_gap: 0 } };
    const html = renderReport({ report: reportFor(acc, {
      v1Status: 'ok', v1Quota: 5_825_302_943, v1Reasons: [],
    }), caveats: [] }, OPTS);
    expect(html).not.toContain('未计入');
  });
});
