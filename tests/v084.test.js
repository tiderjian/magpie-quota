// v0.8.4 (SPEC cccac34) — visibility + test-only follow-up to 0.8.3. NOT ONE
// line of estimation logic is changed here: these tests pin the behavior the
// 0.8.3 review found untested, so a future regression cannot slip through.
//
//   必修1  `sampling_gap` has a Chinese note (REASONS_ZH) and is printed in the
//          v2 card's layer-3 fold; A-14 keeps layers 1/2 conclusion-only.
//   必修2  a gap-spanning interval is dropped but CLEAN intervals still price —
//          a "drop everything once any gap exists" implementation goes RED.
//   必修3  a gap between the baseline and the FIRST transition is harmless
//          (that segment produces no interval anyway); an inclusive-left scan
//          (`qa >= a0`) goes RED.
//
// The real tamper-source / run-tests / raw-RED negative controls live in
// tools/nc/run-nc.sh (NC-allgap, NC-inclusive-left). These witnesses alone are
// not negative controls (SPEC D-38).

import { describe, expect, test } from 'bun:test';
import { estimateV2 } from '../src/estimate-v2.js';
import { hasReasonZh, reasonZh, renderReport } from '../src/render.js';

const PIN = 'vendor-a/acc-1';
const RESET = '2027-01-01T00:00:00Z';
const T0 = Date.parse('2026-12-08T00:00:00Z') / 1000; // seconds
const T0_MS = T0 * 1000;

function pt(atSec, left, extra = {}) {
  return { at: new Date(atSec * 1000).toISOString(), left, source: 'live',
    resets_at: RESET, start_source: 'vendor_deduced', ...extra };
}
function row(tSec, tokens, model = 'm') {
  return { t: new Date(tSec * 1000).toISOString(), pin: PIN, model,
    in: tokens, out: 0, cache_read: 0, cache_write: 0, status: 200 };
}
function snapWith(points, rows) {
  return { collected_at: new Date((T0 + 10 * 3600) * 1000).toISOString(), rows,
    history: [{ pin: PIN, lines: [{ name: 'Month', points }] }] };
}
const REPORT = { windows: [{ pin: PIN, name: 'Month', month_mult: 1,
  month_quota_excluded: null }], monthly: [] };
const EST_OPTS = { startUs: (T0 - 1000) * 1e6 };

/** The 必修2 series: 5 transitions, a 1000 s hole stamps the 1130 s point. */
function seriesWithGapAndCleanIntervals() {
  const pts = [pt(T0 + 0, 99), pt(T0 + 65, 98), pt(T0 + 130, 97),
    pt(T0 + 1130, 96), pt(T0 + 1195, 95), pt(T0 + 1260, 94)];
  const rows = [row(T0 + 100, 30_000), row(T0 + 500, 30_000),
    row(T0 + 1160, 30_000), row(T0 + 1225, 30_000)];
  return { pts, rows };
}
/** The 必修3 series: the hole lies on (baseline → first transition). */
function seriesWithGapBeforeFirstTransition() {
  const pts = [pt(T0 + 0, 99), pt(T0 + 1000, 98),
    pt(T0 + 1065, 97), pt(T0 + 1130, 96)];
  const rows = [row(T0 + 1030, 30_000), row(T0 + 1095, 30_000)];
  return { pts, rows };
}

/** A renderable report whose only priced account is the given v2 account. */
function v2Report(v2Acc) {
  return {
    meta: { collected_at: new Date(T0_MS).toISOString(),
      counts: { accounts: 1, accounts_estimable: 0 }, tokens_basis: 'tokens_total',
      snapshot_complete: true },
    accounts: [{ pin: PIN, provider: 'vendor-a', kind: 'key', on: true }],
    windows: [], models: [], diagnostics: [],
    monthly: [{ pin: PIN, status: 'accumulating', quota_month: null,
      quota_month_low: null, quota_month_high: null,
      reasons: ['epoch_accumulating'], confidence: 'none', reference_only: true,
      source_mult: null, basis_window: null }],
    v2: { method: 'v2-cumulative-live', gate: { intervals: 1, sum_delta_gt: 0 },
      basis: 'tokens_total', interval_seconds: 65, accounts: [v2Acc],
      source_excluded_totals: {}, ready: true },
  };
}
const RENDER_OPTS = { tzOffsetMinutes: 0, nowMs: T0_MS };

/** Layers 1+2 of a rendered page: the first line + each v2 card's open part. */
function layers12(html) {
  const info = html.indexOf('<details class="info">');
  const first = html.slice(0, info < 0 ? html.length : info);
  const card = html.indexOf('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct v2-card"');
  const tech = card < 0 ? -1 : html.indexOf('<details class="collapse collapse-arrow tech"', card);
  return first + (card < 0 ? '' : html.slice(card, tech < 0 ? html.length : tech));
}

// ===========================================================================
// 必修1 — sampling_gap is readable, and only where A-14 allows it
// ===========================================================================
describe('v0.8.4 必修1 — sampling_gap visible in layer 3, absent from layers 1/2', () => {
  test('REASONS_ZH has a human Chinese note for sampling_gap', () => {
    expect(hasReasonZh('sampling_gap')).toBe(true);
    const zh = reasonZh('sampling_gap');
    expect(zh).toContain('采样中断');
    expect(zh).not.toContain('还没有中文说明');
    expect(zh).not.toBe('sampling_gap');
  });

  test('A-19: the real estimator dropped count becomes ONE plain-Chinese line', () => {
    // Use a REAL estimate's dropped object, not a hand-typed count, so this
    // proves the guard's output still reaches the page — but now as the single
    // 「另有 N 段数据不完整，未计入」 line, never a per-code list (A-19 ⑤).
    const { pts, rows } = seriesWithGapAndCleanIntervals();
    const acc = estimateV2(snapWith(pts, rows), REPORT, EST_OPTS)
      .accounts.find((a) => a.pin === PIN);
    expect(acc.dropped.sampling_gap).toBe(1);
    const v2Acc = { ...acc, low_sample: true, sample_note: null,
      // A-19 ⑭: sampling_gap is NOT 「数据不完整」; inject a real loss counter
      // so the single human line still reports a truthful N.
      dropped: { ...acc.dropped, no_tokens: 1 },
      models: [{ model: 'm', quota_month: acc.quota_month, intervals: acc.intervals,
        share_pct: 100, withdrawn_for_exceeding_account: false }] };
    const html = renderReport({ report: v2Report(v2Acc), caveats: [] }, RENDER_OPTS);

    expect(html).toContain('另有 1 段数据不完整，未计入');
    // A-19 ④: no English reason code, no `<code>` wrapper, no Chinese long note
    expect(html).not.toContain('sampling_gap');
    expect(html).not.toContain('采样中断，这段数据不配对故丢弃');
    // v0.9.4: the old 本段折算 column was the reason `× 1` was banned here.
    // The only `× N` left is the 合计行 multiplier note (A-19 ⑬ follow-up),
    // which is intentional and reads from the report's multiplier field.
    // Assert the sole `× 1` is that note, not a resurrected 本段折算 column.
    expect(html.match(/× 1/g) || []).toEqual(['× 1']);
    expect(html).toContain('（= 30 天额度 × 1）');
    expect(html).not.toContain('本段折算');
    // A-14: layers 1 and 2 carry neither the count line nor any mechanism word
    const open = layers12(html);
    expect(open).not.toContain('未计入');
    expect(open).not.toContain('丢弃');
  });
});

// ===========================================================================
// 必修2 — drop only the gap-spanning interval, not everything
// ===========================================================================
describe('v0.8.4 必修2 — clean intervals survive a gap elsewhere in the series', () => {
  test('one gap-spanning interval dropped, clean intervals still publish a number', () => {
    const { pts, rows } = seriesWithGapAndCleanIntervals();
    const acc = estimateV2(snapWith(pts, rows), REPORT, EST_OPTS)
      .accounts.find((a) => a.pin === PIN);

    // exactly one interval spanned the hole; the other three are clean
    expect(acc.dropped.sampling_gap).toBe(1);
    expect(acc.intervals).toBe(3);
    // the clean ones still price — this is what separates "drop the crossing
    // interval" from "drop all intervals once any gap exists" (the latter
    // yields 0 intervals / quota_month null → RED here).
    expect(acc.intervals).toBeGreaterThanOrEqual(1);
    expect(acc.quota_month).not.toBeNull();
    expect(acc.quota_month).toBe(3_000_000);
    expect(acc.status).toBe('ok');
  });
});

// ===========================================================================
// 必修3 — pairing boundary: gap on baseline → first transition is harmless
// ===========================================================================
describe('v0.8.4 必修3 — (p0.at, p1.at] is exclusive on the left', () => {
  test('a gap before the first transition drops no priced interval', () => {
    const { pts, rows } = seriesWithGapBeforeFirstTransition();
    const acc = estimateV2(snapWith(pts, rows), REPORT, EST_OPTS)
      .accounts.find((a) => a.pin === PIN);

    // the 99→98 baseline transition starts no interval; the hole stamped on
    // that point is never INSIDE a priced interval → nothing is dropped.
    expect(acc.dropped.sampling_gap).toBe(0);
    expect(acc.intervals).toBe(2);
    expect(acc.quota_month).toBe(3_000_000);
    // an inclusive-left scan (`qa >= a0`) counts that same point as a gap in
    // the first priced interval (98→97) → 1 interval / sampling_gap 1 → RED.
  });
});
