// v0.9.3 (SPEC 3b0c393, A-19 ⑬⑭⑮ + P2): the P0 white-screen fix + the three
// display corrections. Pins the behaviour so a regression is loud.
//
//   ⑬ 明细表 5 columns — no non-additive 本段折算; 合计 self-checkable.
//   ⑭ N = outside_log + no_tokens + no_reading only; v1 cards show it too;
//      structural no-number cards never promise 「攒够就能出数」.
//   ⑮ no duplicate top-level renderCreditsSection (see top_level_dup.test.js,
//      tools/check-syntax.sh, tools/browser-check.sh).
//   P2-③ ⓘ「数据更新到」 comes from data_freshness.data_through, not
//      meta.collected_at (which keeps advancing after collection stalls).
//
// Estimator / schema / store.js / collect.js / golden headlines untouched.

import { describe, expect, test } from 'bun:test';
import { renderReport } from '../src/render.js';
import { loadGolden, noNumberRow } from './helpers.js';

const OPTS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-09T12:00:00Z') };

function infoBlock(html) {
  const start = html.indexOf('<div class="info-body">');
  const end = html.indexOf('</dl>', start);
  return html.slice(start, end);
}

/** Isolate the v1 card for one pin (up to the next card / fold). */
function cardOf(html, pin) {
  const at = html.indexOf(`id="acct-${pin.replace(/[^a-zA-Z0-9_-]/g, '-')}"`);
  expect(at).toBeGreaterThan(-1);
  const next = html.indexOf('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct"', at + 10);
  return html.slice(at, next < 0 ? html.length : next);
}

describe('P2-③: ⓘ 数据更新到 uses data_through, not collected_at', () => {
  const base = () => {
    const r = structuredClone(loadGolden());
    r.meta.collected_at = '2026-12-09T12:00:00Z'; // report build time
    return r;
  };
  const THROUGH = '2026-12-09T03:36:00Z'; // newest DATA row (8.4 h stale)

  test('when freshness carries data_through, ⓘ shows that — not collected_at', () => {
    const r = base();
    r.meta.runtime = { data_freshness: { data_through: THROUGH,
      state: 'stale', stale: true, age_text: '8 小时前' } };
    const info = infoBlock(renderReport({ report: r }, OPTS));
    // 03:36Z + 08:00 = 11:36 local; 12:00Z + 08:00 = 20:00 local
    expect(info).toContain('2026-12-09 11:36');
    expect(info).not.toContain('2026-12-09 20:00');
  });

  test('the value also arrives via options.freshness', () => {
    const r = base();
    const html = renderReport({ report: r }, { ...OPTS,
      freshness: { data_through: THROUGH, state: 'stale' } });
    expect(infoBlock(html)).toContain('2026-12-09 11:36');
  });

  test('no freshness block at all → fall back to collected_at (golden)', () => {
    const info = infoBlock(renderReport({ report: base() }, OPTS));
    expect(info).toContain('2026-12-09 20:00');
  });
});

describe('A-19 ⑭: v1 cards show the dropped-loss line, whitelist N', () => {
  test('golden v1 card with outside_log shows a line; flat/no_instance are excluded', () => {
    // vendor-a golden: outside_log=150, no_tokens=2, flat=65 → N=152 (flat excluded)
    const html = renderReport({ report: loadGolden() }, OPTS);
    const card = cardOf(html, 'vendor-a/acc-1');
    expect(card).toContain('另有 152 段数据不完整，未计入');
    expect(card).not.toContain('flat');
    expect(card).not.toContain('no_instance');
    expect(card).not.toContain('cap_rise');
  });

  test('vendor-d: outside_log=24 + no_tokens=1 → N=25 (no_instance excluded)', () => {
    const html = renderReport({ report: loadGolden() }, OPTS);
    expect(cardOf(html, 'vendor-d/acc-1')).toContain('另有 25 段数据不完整，未计入');
  });

  test('a v2 no-number card counts only whitelist keys', () => {
    const r = structuredClone(loadGolden());
    // clear vendor-a's v1 dropped so the v2 no-number counters are the source
    r.monthly = r.monthly.map((m) => m.pin === 'vendor-a/acc-1'
      ? { ...m, interval: null } : m);
    const acc = { pin: 'vendor-a/acc-1', status: 'not_estimable', quota_month: null,
      dropped: { sampling_gap: 20, mixed_model: 5, zero_delta: 3, outside_log: 6,
        no_tokens: 2, no_reading: 1, flat: 99 }, intervals_detail: [] };
    r.v2 = { ...(r.v2 || {}), accounts: [acc] };
    const html = renderReport({ report: r }, OPTS);
    expect(html).toContain('另有 9 段数据不完整，未计入'); // 6 + 2 + 1
    expect(html).not.toContain('sampling_gap');
  });
});

describe('A-19 ⑭ / P2-④: structural no-number cards tell no false story', () => {
  test('vendor-e (amount_window) and vendor-c (no_quota_card) show no 攒够 promise', () => {
    // A-22 ④: vendor-c is structural, so it is a compact row with no fold.
    // A-23 ⑫ (v1.2.2): vendor-e/acc-1 has a main credits window, so it is a
    // credit card instead — neither form may promise data that will not come.
    const html = renderReport({ report: loadGolden() }, OPTS);
    const row = noNumberRow(html, 'vendor-c/acc-1');
    expect(row).not.toBe('');
    expect(row).not.toContain('攒够就能出数');
    expect(row).not.toContain('还没有读到这个账号的可用数据');
    expect(noNumberRow(html, 'vendor-e/acc-1')).toBe('');
    const at = html.indexOf('id="credit-vendor-e-acc-1"');
    expect(at).toBeGreaterThan(-1);
    const start = html.lastIndexOf('<div class="collapse', at);
    const next = html.indexOf('<div class="collapse collapse-arrow card', start + 10);
    const card = html.slice(start, next < 0 ? html.length : next);
    expect(card).not.toContain('攒够就能出数');
    expect(card).not.toContain('还没有读到这个账号的可用数据');
    expect(card).not.toContain('不可估');
  });

  test('a NON-structural accumulating card still shows the one empty-state line', () => {
    const r = structuredClone(loadGolden());
    r.monthly = [{ ...r.monthly[0], status: 'accumulating', quota_month: null,
      quota_month_low: null, quota_month_high: null, reasons: ['epoch_accumulating'] }];
    const card = cardOf(renderReport({ report: r }, OPTS), r.monthly[0].pin);
    expect(card).toContain('还没有明细，攒够就能出数');
  });
});
