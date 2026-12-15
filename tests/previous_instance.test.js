// Two numbers a reader must never confuse: this period's and the last one's.
//
// When a 7-day window rolls over, the new instance starts at 0% and the account
// is correctly 「不可估」 (D-8: only the current instance is measured). To the
// person who was reading 20.19M a minute ago, that looks like a broken install.
// So the card says one gray line — 「上一期约 20.19M（…重置，仅供参考）」 — and the
// value column still says 「没有数字」.
//
// The rules these tests pin down:
//   ① no number now + a previous instance  → exactly one gray line, no headline;
//   ② no number now + no previous instance → no line at all;
//   ③ a number now                         → no line (never two numbers);
//   ④ the line always names 「上一期」 and the reset instant;
//   and the gray line only restores a number that could have been published in
//   the first place (its own n and ΣΔ clear the batch gates).
//
// The rollover case is built from the committed snapshot by rotating one real
// account's 7-day window — the rows, points and edges are the real ones.

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { mergeConfig } from '../src/config.js';
import { estimate } from '../src/estimate.js';
import { renderAccountCard, renderReport } from '../src/render.js';
import {
  monthMultiplierText, previousInstanceOf, previousInstanceText, resetDayText,
} from '../src/humanize.js';
import { caveatFor, caveatList } from '../src/caveats.js';
import { loadGolden, loadSnapshot, REPO } from './helpers.js';

const OPS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-06T04:40:07Z') };
const golden = loadGolden();

function resetReport() {
  const snap = loadSnapshot();
  const q = snap.quotas.find((x) => x.pin === 'vendor-b/acc-1');
  const w = q.windows.find((x) => x.name === '7 days');
  // the window rolls over: the reset instant moves one period out, used → 0
  w.resets_at = '2026-06-27T07:02:10.453000Z';
  w.used = 0;
  w.remaining = 100;
  const line = snap.history.find((x) => x.pin === 'vendor-b/acc-1').lines
    .find((l) => l.name === '7 days');
  line.points.push({
    at: '2026-06-15T07:16:11.000000Z', left: 100,
    resets_at: '2026-06-27T07:02:10.453000Z', start: '2026-06-20T07:02:10.000000Z',
  });
  return estimate(snap, mergeConfig());
}

const reset = resetReport();
const PIN = 'vendor-b/acc-1';
const resetMonth = reset.monthly.find((m) => m.pin === PIN);
const resetWins = reset.windows.filter((w) => w.pin === PIN);
const resetCard = () => renderAccountCard(
  resetMonth, resetWins, [], { provider: 'vendor-b', kind: 'subscription', on: true }, null, OPS,
);

function openLayers(card) {
  const i = card.indexOf('<details class="collapse collapse-arrow tech"');
  return i < 0 ? card : card.slice(0, i);
}

function techLayer(card) {
  const i = card.indexOf('<details class="collapse collapse-arrow tech"');
  return i < 0 ? '' : card.slice(i);
}

function visibleText(part) {
  return part.replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim();
}

describe('after a real window rollover, the current period has no number', () => {
  test('the account is 不可估, quota_month is null, and the reason is the new instance', () => {
    expect(resetMonth.status).toBe('not_estimable');
    expect(resetMonth.quota_month).toBeNull();
    expect(resetMonth.reasons).toContain('too_few_intervals');
    expect(resetMonth.source_window).toBe('7 days');
  });

  test('the estimator keeps the previous instance as evidence (nothing was trimmed)', () => {
    const iv = resetMonth.interval;
    expect(iv.instance_series.length).toBe(1);
    expect(iv.instance_series[0].instance).toBe('2026-06-20T07:02:10Z');
    expect(iv.current_instance).toBe('2026-06-27T07:02:10Z');
    expect(iv.instance_series[0].whole).toBeGreaterThan(0);
  });

  test('the value column still says 没有数字 — the previous number never becomes the headline', () => {
    const open = openLayers(resetCard());
    expect(open).toContain('没有数字');
    expect(open).toContain('不可估');
    expect(open).not.toContain('class="text-3xl font-bold tabular-nums value"');
  });
});

/** A-22 ②: the headline value block — 32px extrabold, tabular numerals. */
const VALUE_CLASS = /class="text-\[32px\] font-extrabold leading-none tabular-nums value"/;

describe('the gray line under an unestimable card', () => {
  test('① a previous instance exists → one line, with its own number and reset date', () => {
    const card = resetCard();
    // A-22 ②⑦: the gray line now shares the 12px secondary type with 区间带.
    expect(card).toContain('<span class="acct-prev sub">上一期约 670.03M（6月20日重置，仅供参考）</span>');
    // exactly one, and outside the value block
    expect(card.match(/acct-prev/g).length).toBe(1);
    expect(openLayers(card)).not.toMatch(VALUE_CLASS);
  });

  test('① the number is the previous instance ΣT/ΣΔ × the same ×5, not a new estimate', () => {
    const prev = previousInstanceOf(resetMonth);
    const series = resetMonth.interval.instance_series[0];
    expect(prev.n).toBe(series.n);
    expect(prev.whole).toBe(series.whole);
    expect(prev.quota_month).toBeCloseTo(series.whole * resetMonth.source_mult, 6);
    // and it is the exact headline the card showed before the rollover
    const before = golden.monthly.find((m) => m.pin === PIN);
    expect(before.status).toBe('ok');
    expect(prev.quota_month).toBeCloseTo(before.quota_month, 6);
  });

  test('④ the line names 上一期 and the reset instant, and never claims 本期', () => {
    const text = previousInstanceText(previousInstanceOf(resetMonth), OPS);
    expect(text).toContain('上一期');
    expect(text).toContain('6月20日重置');
    expect(text).toContain('仅供参考');
    expect(text).not.toContain('本期约');
    expect(text).not.toContain('月额度约');
  });

  test('④ the reset date is the reader\'s zone, not UTC', () => {
    // 2026-12-10T20:00:00Z is 12-11 04:00 at +08:00 and still 12-10 in UTC
    expect(resetDayText('2026-12-10T20:00:00Z', 480, OPS.nowMs)).toBe('12月11日');
    expect(resetDayText('2026-12-10T20:00:00Z', 0, OPS.nowMs)).toBe('12月10日');
    // a previous period from another year says so
    expect(resetDayText('2025-12-10T20:00:00Z', 480, OPS.nowMs)).toBe('2025年12月11日');
  });

  test('② no previous instance → no line (the reason sentence is the whole card)', () => {
    for (const pin of ['vendor-e/acc-1', 'vendor-c/acc-1']) {
      const m = golden.monthly.find((x) => x.pin === pin);
      expect(m.status).not.toBe('ok');
      const card = renderAccountCard(
        m, golden.windows.filter((w) => w.pin === pin), [], {}, null, OPS,
      );
      expect(card).not.toContain('acct-prev');
      expect(card).not.toContain('上一期');
    }
    // an instance series that holds only the current instance has nothing older
    const onlyCurrent = {
      ...resetMonth,
      interval: {
        ...resetMonth.interval,
        instance_series: [{ instance: '2026-06-27T07:02:10Z', n: 0, sum_delta: 0, sum_tokens: 0, whole: null }],
      },
    };
    expect(previousInstanceOf(onlyCurrent)).toBeNull();
    expect(renderAccountCard(onlyCurrent, resetWins, [], {}, null, OPS)).not.toContain('acct-prev');
  });

  test('③ an account with a number shows no gray line (no double number)', () => {
    const m = golden.monthly.find((x) => x.pin === PIN);
    expect(m.status).toBe('ok');
    expect(previousInstanceOf(m)).toBeNull();
    const card = renderAccountCard(
      m, golden.windows.filter((w) => w.pin === PIN), [], {}, null, OPS,
    );
    expect(card).not.toContain('acct-prev');
    expect(card).toMatch(VALUE_CLASS);
  });

  test('layers 1 and 2 of the rollover card carry no reason code either', () => {
    const text = visibleText(openLayers(resetCard()));
    expect(text).not.toMatch(/(^|[^a-z0-9])[a-z][a-z0-9]*(?:_[a-z0-9]+)+([^a-z0-9]|$)/);
    expect(text).not.toContain('not_estimable');
    expect(text).not.toContain('—');
  });

  test('layer 3 keeps the fact, its basis and the "not this period" reminder', () => {
    const tech = techLayer(resetCard());
    expect(tech).toMatch(/<summary[^>]*>统计明细<\/summary>/);
    expect(tech).not.toContain('tokens_io');
  });
});

describe('the gray line only restores a number that could have been published', () => {
  const withSeries = (series, patch = {}) => ({
    ...resetMonth,
    ...patch,
    interval: { ...resetMonth.interval, instance_series: series },
  });

  test('a previous instance under the batch gates is not published again', () => {
    const thin = withSeries([{
      instance: '2026-06-20T07:02:10Z', n: 2, sum_delta: 0.86, sum_tokens: 1000, whole: 1162.79,
    }]);
    expect(previousInstanceOf(thin)).toBeNull();
    const smallMove = withSeries([{
      instance: '2026-06-20T07:02:10Z', n: 40, sum_delta: 0.01, sum_tokens: 1000, whole: 100000,
    }]);
    expect(previousInstanceOf(smallMove)).toBeNull();
  });

  test('a window without a month multiplier (a 5-hour rate) is never dressed up as a period', () => {
    expect(previousInstanceOf(withSeries(resetMonth.interval.instance_series, { source_mult: null })))
      .toBeNull();
  });

  test('without a named current instance, "previous" would be a guess', () => {
    const iv = {
      ...resetMonth.interval, current_instance: null, scope: 'all_instances',
    };
    expect(previousInstanceOf({ ...resetMonth, interval: iv })).toBeNull();
  });

  test('the newest qualifying previous instance wins when there are several', () => {
    const two = withSeries([
      { instance: '2026-06-20T07:02:10Z', n: 36, sum_delta: 0.86, sum_tokens: 3472534, whole: 4037830.23 },
      { instance: '2026-12-04T02:02:10Z', n: 20, sum_delta: 0.40, sum_tokens: 900000, whole: 2250000 },
    ]);
    expect(previousInstanceOf(two).instance).toBe('2026-06-20T07:02:10Z');
  });
});

describe('D-23: ×5 is a conversion unit, not an estimate', () => {
  test('the 7-day card says × 5, and nothing says 4.29', () => {
    const html = renderReport({ report: golden }, OPS);
    const card = html.split('id="acct-vendor-b-acc-1"')[1].split('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct"')[0];
    const open = openLayers(card);
    expect(open).toContain('月总额度 = 7 天额度 × 5');
    expect(open).toContain('4 周 28 天 + 剩余天数按同一上限再计一期');
    expect(open).not.toContain('4.29');
    expect(open).not.toContain('4.2857');
    expect(open).not.toContain('不能代表整月');
  });

  test('the headline is the 7-day number × 5 (the same ×5 the estimator reports)', () => {
    const m = golden.monthly.find((x) => x.pin === PIN);
    expect(m.source_mult).toBe(5);
    expect(m.quota_month).toBeCloseTo(m.interval.whole * 5, 6);
    expect(monthMultiplierText('7 days', 5)).toContain('× 5');
    expect(monthMultiplierText('Month', 1)).toBeNull();
  });

  test('the reviewer note on vendor-b is withdrawn, not rewritten to "looks fine"', () => {
    expect(caveatFor('vendor-b/acc-1')).toBeNull();
    expect(caveatList().map((c) => c.pin)).toEqual(['vendor-d/acc-2']);
  });

  test('no note still argues that a 7-day rate cannot stand for a month', () => {
    const raw = readFileSync(join(REPO, 'data', 'caveats.json'), 'utf8');
    expect(raw).not.toContain('不能代表整月');
    expect(renderReport({ report: golden, caveats: caveatList() }, OPS)).not.toContain('不能代表整月');
  });
});

describe('the token basis is stated where the numbers are read', () => {
  test('ⓘ is four plain sentences: no basis jargon, no audit wall', () => {
    // A-19 ⑪: the ⓘ fold is first-screen content with exactly four rows; the
    // old token-basis / completeness audit moved out of the page entirely.
    const html = renderReport({ report: golden }, OPS);
    const info = html.slice(html.indexOf('<details class="info">'),
      html.indexOf('</dl>', html.indexOf('<details class="info">')));
    const text = visibleText(info);
    for (const label of ['数据更新到', '从什么时候开始记录', '多久读一次', '这是估算']) {
      expect(text).toContain(label);
    }
    expect(text).toContain('这是估算值，不是精确额度');
    expect(text).not.toContain('缓存');
    expect(text).not.toContain('cache_read');
    expect(text).not.toContain('完整性');
    expect(text).not.toContain('completeness_evidence');
  });

  test('layer 3 says the same thing beside ΣT, and carries the old basis', () => {
    const html = renderReport({ report: golden }, OPS);
    const card = html.split('id="acct-vendor-d-acc-1"')[1].split('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct"')[0];
    const tech = techLayer(card);
    expect(tech).toMatch(/<summary[^>]*>统计明细<\/summary>/);
    expect(tech).not.toContain('cache_read');
    expect(tech).not.toContain('旧口径');
    // nothing above the fold mentions a second number
    expect(card.split('<div class="why"')[0]).not.toContain('旧口径');
    expect(card.split('<div class="why"')[0]).not.toContain('169.71M');
  });
});
