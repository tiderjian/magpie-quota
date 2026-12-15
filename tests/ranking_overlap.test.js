// SPEC B-11: two published bands that overlap cannot be ordered.
//
// D-30 sent the band back to the statistical one, and the reviewer's data point
// is the point of the exercise: with the union, 4 of the 6 account pairs
// overlapped; with the statistical band all 6 are distinguishable again. So the
// real four accounts must come out *disjoint* and the page must say nothing
// about overlap — and a pair that does overlap must be marked 「带重叠，不可排序」
// on both cards and above the list, with no ranking language anywhere.

import { describe, expect, test } from 'bun:test';

import { renderReport } from '../src/render.js';
import { estimate } from '../src/estimate.js';
import { mergeConfig } from '../src/config.js';
import { loadGolden, loadSnapshot } from './helpers.js';

const OPS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-06T04:40:07Z') };

function estimableWithBands(report) {
  return report.monthly.filter((m) => m.status === 'ok'
    && m.quota_month_low !== null && m.quota_month_high !== null);
}

function pairs(report) {
  const rows = estimableWithBands(report);
  const out = [];
  for (let i = 0; i < rows.length; i += 1) {
    for (let j = i + 1; j < rows.length; j += 1) {
      const a = rows[i];
      const b = rows[j];
      const overlap = a.quota_month_low <= b.quota_month_high
        && b.quota_month_low <= a.quota_month_high;
      out.push([a.pin, b.pin, overlap]);
    }
  }
  return out;
}

describe('SPEC B-11: bands, not points, decide what may be ranked', () => {
  const report = estimate(loadSnapshot(), mergeConfig());

  test('the four estimable accounts are pairwise distinguishable again', () => {
    const all = pairs(report);
    expect(all.length).toBe(6);
    // D-30's whole point: the statistical band separates all six pairs
    expect(all.filter((p) => p[2])).toEqual([]);
    const html = renderReport({ report }, OPS);
    expect(html).not.toContain('带重叠，不可排序');
  });

  test('an overlapping pair is marked, and no ranking is given', () => {
    // widen one band until it shares values with another: exactly what v0.4.0's
    // sensitivity union did to 4 of these pairs
    const doctored = JSON.parse(JSON.stringify(report));
    const acc2 = doctored.monthly.find((m) => m.pin === 'vendor-d/acc-2');
    const acc1 = doctored.monthly.find((m) => m.pin === 'vendor-d/acc-1');
    acc2.quota_month_high = acc1.quota_month_high;
    acc2.quota_month_low = acc1.quota_month_low;
    const html = renderReport({ report: doctored }, OPS);
    expect(html).toContain('带重叠，不可排序');
    expect(html).toContain('vendor-d/acc-1 与 vendor-d/acc-2');
    // both cards carry it, in layer 1 — not only in a fold
    const cardOf = (pin) => {
      const marker = `<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct" id="acct-${pin.replace(/[^a-zA-Z0-9_-]/g, '-')}"`;
      const i = html.indexOf(marker);
      expect(i).toBeGreaterThan(-1);
      const end = html.indexOf('</summary>', i);
      return html.slice(i, end);
    };
    for (const pin of ['vendor-d/acc-1', 'vendor-d/acc-2']) {
      const head = cardOf(pin);
      expect(head).toContain('带重叠，不可排序');
      expect(head).not.toContain('第 1 名');
    }
    // the other two cards are not dragged into it
    expect(cardOf('vendor-a/acc-1')).not.toContain('带重叠');
  });

  test('a group of three is a group, not two sides', () => {
    // B-11 is a relation between bands, not a pair: A~B and B~C put three
    // accounts in one group even when A and C never overlap. v0.4.2 explained
    // that with 「两边的带共享同一段数值」, which is false as soon as the group
    // has three members (D-35 / review P3-3).
    const doctored = JSON.parse(JSON.stringify(report));
    const acc1 = doctored.monthly.find((m) => m.pin === 'vendor-d/acc-1');
    const acc2 = doctored.monthly.find((m) => m.pin === 'vendor-d/acc-2');
    const vendorA = doctored.monthly.find((m) => m.pin === 'vendor-a/acc-1');
    // acc-1 and acc-2 share a band; vendor-a's band sits inside that shared range
    // but not inside either one of them on its own
    const low = Math.min(acc1.quota_month_low, acc2.quota_month_low);
    const high = Math.max(acc1.quota_month_high, acc2.quota_month_high);
    acc1.quota_month_low = low; acc1.quota_month_high = high;
    acc2.quota_month_low = low; acc2.quota_month_high = high;
    vendorA.quota_month_low = (low + high) / 2 - 1.0;
    vendorA.quota_month_high = (low + high) / 2 + 1.0;
    const html = renderReport({ report: doctored }, OPS);
    const note = html.slice(html.indexOf('class="sub order-note"'));
    const line = note.slice(0, note.indexOf('</p>'));
    for (const pin of ['vendor-d/acc-1', 'vendor-d/acc-2', 'vendor-a/acc-1']) {
      expect(line).toContain(pin);
    }
    expect(line).toContain('这些账号的发布带互相重叠');
    expect(line).not.toContain('两边');
    // and each card says overlap without presuming how many are in the group
    for (const pin of ['vendor-d/acc-1', 'vendor-d/acc-2', 'vendor-a/acc-1']) {
      const marker = `<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct" id="acct-${pin.replace(/[^a-zA-Z0-9_-]/g, '-')}"`;
      const i = html.indexOf(marker);
      const head = html.slice(i, html.indexOf('</summary>', i));
      expect(head).toContain('带重叠，不可排序');
      expect(head).toContain('发布带互相重叠');
      expect(head).not.toContain('两边');
    }
  });

  test('the overlap rule reads the bands, not the badges', () => {
    // a reference-only account and a trusted one still overlap when their bands
    // do; trust is about the method, the band is about the number
    const doctored = JSON.parse(JSON.stringify(report));
    const vendorA = doctored.monthly.find((m) => m.pin === 'vendor-a/acc-1');
    const mini = doctored.monthly.find((m) => m.pin === 'vendor-b/acc-1');
    vendorA.reference_only = false;
    vendorA.quota_month_low = mini.quota_month_low;
    vendorA.quota_month_high = mini.quota_month_high;
    const html = renderReport({ report: doctored }, OPS);
    expect(html).toContain('vendor-a/acc-1 与 vendor-b/acc-1');
  });

  test('the golden baseline agrees with the live estimate on the bands', () => {
    const golden = loadGolden();
    const pairsGolden = pairs(golden);
    expect(pairsGolden.filter((p) => p[2])).toEqual([]);
    for (const m of estimableWithBands(golden)) {
      const mine = report.monthly.find((x) => x.pin === m.pin);
      expect(mine.quota_month_low).toBe(m.quota_month_low);
      expect(mine.quota_month_high).toBe(m.quota_month_high);
    }
  });
});
