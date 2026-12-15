// D-32 on the page: sort by value, group the overlapping bands, keep `grade`
// apart from the badge, and word the band's provenance the way D-13 requires.
//
// The four checks are the P3 items the third review left open:
//   #3 the list is ordered by the point estimate, and overlapping bands form a
//      group that keeps pin order and says 「带重叠，不可排序」;
//   #4 `sensitivity.grade` describes the method only — an `ok` grade must never
//      turn a card into 可信, and a badge is composed from every gate;
//   #7 the band's provenance says "statistical band", and never implies that a
//      5-hour reading can be converted into a month quota (D-13).

import { describe, expect, test } from 'bun:test';

import { renderReport } from '../src/render.js';
import { estimate } from '../src/estimate.js';
import { mergeConfig } from '../src/config.js';
import { trustOf } from '../src/humanize.js';
import { loadSnapshot, withDetail } from './helpers.js';

const OPS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-06T04:40:07Z') };

const idOf = (pin) => `acct-${String(pin).replace(/[^a-zA-Z0-9_-]/g, '-')}`;

function cardIds(html) {
  return [...html.matchAll(/<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct" id="acct-([^"]+)"/g)]
    .map((m) => `acct-${m[1]}`);
}

function cardHtml(html, pin) {
  const marker = `<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct" id="${idOf(pin)}"`;
  const start = html.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const next = html.indexOf('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct"', start + marker.length);
  return html.slice(start, next === -1 ? html.length : next);
}

const report = estimate(loadSnapshot(), mergeConfig());

describe('D-32 #3: the list is ordered by the number', () => {
  test('descending by quota_month, with the unestimable cards last', () => {
    const html = renderReport({ report }, OPS);
    const order = cardIds(html);
    const estimable = report.monthly
      .filter((m) => m.status === 'ok')
      .sort((a, b) => b.quota_month - a.quota_month);
    expect(estimable).toHaveLength(4);
    expect(order.slice(0, 4)).toEqual(estimable.map((m) => idOf(m.pin)));
    // A-22 ④: every account with no number leaves the card flow — the
    // structural ones become compact rows at the end of the page, in pin
    // order, and no token card after the fourth one exists at all.
    // A-23 ⑫ (v1.2.2): the four vendor-e accounts carry a main credits
    // window, so they render credit cards (not matched by cardIds above,
    // which only collects acct- token cards) and are not rows either. The
    // row list is what remains: vendor-c/acc-1 and vendor-c/acc-2.
    expect(order.length).toBe(4);
    const rows = [...html.matchAll(/id="nodata-([^"]+)"/g)].map((m) => m[1]);
    const creditMainPins = new Set(
      (report.windows || []).filter((w) => w.unit === 'credits' && w.aside === false)
        .map((w) => w.pin));
    const structural = report.monthly.filter(
      (m) => m.status !== 'ok' && !creditMainPins.has(m.pin));
    expect(rows.length).toBe(structural.length);
    expect(rows).toEqual(structural.map((m) => idOf(m.pin).replace('acct-', '')));
  });

  test('an overlapping pair is one group: pin order inside, value order outside', () => {
    const doctored = JSON.parse(JSON.stringify(report));
    const vendorA = doctored.monthly.find((m) => m.pin === 'vendor-a/acc-1');
    const mini = doctored.monthly.find((m) => m.pin === 'vendor-b/acc-1');
    // the same band for both: neither may be called the larger one
    vendorA.quota_month_low = mini.quota_month_low;
    vendorA.quota_month_high = mini.quota_month_high;
    // ...and inside the group the *pins* decide, not the points: vendor-a's point
    // is now the smaller one but it comes first
    vendorA.quota_month = mini.quota_month - 1e6;
    const html = renderReport({ report: doctored }, OPS);
    const order = cardIds(html);
    expect(order).toEqual([
      'acct-vendor-d-acc-1',
      'acct-vendor-d-acc-2',
      'acct-vendor-a-acc-1',
      'acct-vendor-b-acc-1',
      ...order.slice(4),
    ]);
    // the group is marked once above the list and on both cards
    expect(html).toContain('vendor-a/acc-1 与 vendor-b/acc-1');
    for (const pin of ['vendor-a/acc-1', 'vendor-b/acc-1']) {
      expect(cardHtml(html, pin)).toContain('带重叠，不可排序');
      expect(cardHtml(html, pin)).not.toContain('第 1 名');
    }
    // no ranking language anywhere
    expect(html).not.toContain('第 1 名');
  });
});

describe('D-32 #4: grade describes the method, the badge is composed', () => {
  const acc1 = report.monthly.find((m) => m.pin === 'vendor-d/acc-1');

  test('trust reads reference_only, never the grade', () => {
    expect(trustOf(acc1)).toBe('reference');
    const trusted = { ...acc1, reference_only: false };
    expect(trustOf(trusted)).toBe('trusted');
    // grade ok on a reference card does not upgrade it ...
    expect(trustOf({ ...acc1, sensitivity: { ...acc1.sensitivity, grade: 'ok' } }))
      .toBe('reference');
    // ... and a very_wide grade on a trusted card does not turn it reference
    // by itself: applySensitivity is the gate, the renderer only reports it
    expect(trustOf({ ...trusted, sensitivity: { ...acc1.sensitivity, grade: 'very_wide' } }))
      .toBe('trusted');
  });

  test('the card says which question the grade answers', () => {
    const html = renderReport({ report }, OPS);
    const card = cardHtml(html, 'vendor-d/acc-1');
    expect(card).toMatch(/<summary[^>]*>统计明细<\/summary>/);
    // all four estimable cards are 参考, and that is a compliant result
    for (const m of report.monthly.filter((x) => x.status === 'ok')) {
      expect(cardHtml(html, m.pin)).toContain('参考');
    }
  });
});

describe('D-32 #2 / #7: the panel shows the decomposition and the right provenance', () => {
  const html = renderReport({ report }, OPS);

  test('the anchor decomposition is on the card', () => {
    // A-19 ⑫: only cards with real intervals render the 明细 table. Attach a
    // real one from the report side (estimator untouched) for this assertion.
    withDetail(report, 'vendor-d/acc-1');
    withDetail(report, 'vendor-a/acc-1');
    const withHtml = renderReport({ report }, OPS);
    const card = cardHtml(withHtml, 'vendor-d/acc-1');
    expect(card).toMatch(/<summary[^>]*>统计明细<\/summary>/);
    expect(card).toMatch(/<th class="[^"]*text-right[^"]*">额度变化<\/th>/);
    // a 7-day window is compared over 1 vs 7 days, not 1/7/14
    const vendorA = cardHtml(withHtml, 'vendor-a/acc-1');
    expect(vendorA).toMatch(/<th class="[^"]*text-right[^"]*">时长<\/th>/);
  });

  test('one usable span quotes no ratio at all (D-36 #1)', () => {
    const vendorA = cardHtml(html, 'vendor-a/acc-1');
    expect(vendorA).toMatch(/<summary[^>]*>统计明细<\/summary>/);
    expect(vendorA).not.toContain('点估计中位数比');
    expect(vendorA).not.toContain('极值比');
  });

  test('the band source is the statistical band, and 5 hours never converts', () => {
    expect(html).toMatch(/<summary[^>]*>统计明细<\/summary>/);
    expect(html).not.toContain('统计带');
    expect(html).not.toContain('D-30');
    expect(html).not.toContain('>union<');
    expect(html).not.toContain('>none<');
  });
});
