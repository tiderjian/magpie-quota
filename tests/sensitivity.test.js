// D-30 / B-8 / B-10 / B-9 — sensitivity beside the band, not inside it.
//
// v0.4.0 (D-27) put the union of the three spans into `quota_month_low/high`.
// QA measured what that did: acc-1's band became 0.57B-6.82B, 4 of the 6 account
// pairs overlapped, every card read 参考 and the ordering stopped meaning
// anything. D-30 fixes the *placement*, not the measurement:
//
//   * the published band is the statistical one again (instance quantile band ∪
//     boundary band) and never contains the sensitivity;
//   * `sensitivity` is published beside it, with two ratios that answer two
//     different questions — `ratio_median` (the spans' point estimates) and
//     `ratio_extremes` (the anchor positions, v0.4.0's "11.85x");
//   * `cv` decides the badge only;
//   * a span that reaches across a window reset is void (`crosses_reset`), and
//     the sensitivity runs on the current instance's edges only (D-8).
//
// Plus B-9: cache reads are ~96% of the volume, and "5.44B tokens" must not read
// as "5.44B tokens of output".

import { describe, expect, test } from 'bun:test';

import { estimate } from '../src/estimate.js';
import { mergeConfig } from '../src/config.js';
import {
  SENSITIVITY_DAYS, methodSensitivity, spansForWindow,
} from '../src/intervals.js';
import { US_PER_SEC } from '../src/time.js';
import {
  cacheReadSentence, sensitivityRows, sensitivityText, trustOf,
} from '../src/humanize.js';
import { renderReport } from '../src/render.js';
import { loadGolden, loadSnapshot } from './helpers.js';

const CFG = mergeConfig();
const BASE = Date.UTC(2026, 10, 1) / 1000 * US_PER_SEC;
const DAY = 86400 * US_PER_SEC;

function interval(hours, delta, tokens, instance = BASE) {
  const t1 = BASE + Math.round(hours * 3600) * US_PER_SEC;
  return {
    t0: t1 - 3600 * US_PER_SEC, t1, delta, tokens: Math.trunc(tokens),
    instance, long: false, dominant_model: 'm', dominant_share: 1.0,
    tokens_by_model: new Map([['m', Math.trunc(tokens)]]),
  };
}

function series(stepHours, count, rate, delta = 0.01, instance = BASE) {
  const out = [];
  for (let i = 0; i < count; i += 1) {
    out.push(interval(stepHours * (i + 1), delta, delta * rate, instance));
  }
  return out;
}

function COMPANY_START(intervals) {
  return Math.min(...intervals.map((iv) => iv.instance));
}

function asOfOf(intervals) {
  return Math.max(...intervals.map((iv) => iv.t1)) + 3600 * US_PER_SEC;
}

function blocks(a, b, blockDays = 5, blocksN = 4) {
  const out = [];
  for (let i = 0; i < 24 * blockDays * blocksN; i += 1) {
    const rate = Math.floor(i / (24 * blockDays)) % 2 === 0 ? a : b;
    out.push(interval(i + 1, 0.01, 0.01 * rate));
  }
  return out;
}

describe('D-30 method sensitivity', () => {
  test('the three spans are fixed by the ruling, not a knob', () => {
    expect(SENSITIVITY_DAYS).toEqual([1, 7, 14]);
    expect('sensitivity_days' in CFG).toBe(false);
    const ivs = series(1, 24 * 20, 1.0e9);
    const sens = methodSensitivity(ivs, CFG, { asOf: asOfOf(ivs), mult: 1 });
    expect(sens.windows.map((w) => w.days)).toEqual([1, 7, 14]);
    for (const w of sens.windows) {
      // a constant rate cannot disagree with itself
      expect(w.quota_month).toBe(1.0e9);
      expect(w.reason).toBeNull();
      expect(w.n).toBeGreaterThanOrEqual(5);
      // SPEC B-8's own field name, and the same number the report calls sum_delta
      expect(w.delta).toBe(w.sum_delta);
      expect(w.sum_delta).toBeGreaterThanOrEqual(CFG.interval_sum_delta_floor);
      expect(w.crossed_resets).toBe(0);
    }
    expect(sens.cv).toBe(0);
    expect(sens.grade).toBe('ok');
    // two ratios, two questions: the spans agree on the point (1.00) and there
    // is no position spread either (1.00)
    expect(sens.ratio_median).toBe(1);
    expect(sens.ratio_extremes).toBe(1);
    // the fields v0.4.0 used to widen the band are gone, not renamed
    expect('band_low' in sens).toBe(false);
    expect('band_high' in sens).toBe(false);
    expect('ratio' in sens).toBe(false);
  });

  test('the two ratios answer two different questions', () => {
    // 14 days at 1e9 then 7 days at 3e9: the 1-day span sees only 3e9, the
    // 7-day span sees 3e9, the 14-day span mostly 1e9 — so the *point
    // estimates* disagree by ~3x while the anchor positions spread further
    const ivs = [];
    for (let i = 0; i < 24 * 21; i += 1) {
      ivs.push(interval(i + 1, 0.01, 0.01 * (i < 24 * 14 ? 1.0e9 : 3.0e9)));
    }
    const sens = methodSensitivity(ivs, CFG, { asOf: asOfOf(ivs), mult: 1 });
    const valid = sens.windows.filter((w) => w.quota_month !== null);
    expect(valid.length).toBe(3);
    const points = valid.map((w) => w.quota_month);
    expect(sens.ratio_median).toBeCloseTo(Math.max(...points) / Math.min(...points), 2);
    expect(sens.ratio_extremes)
      .toBeCloseTo(Math.max(...valid.map((w) => w.high))
        / Math.min(...valid.map((w) => w.low)), 2);
    // each span holds its own point, so a span's band is never outside it
    for (const w of valid) {
      expect(w.low).toBeLessThanOrEqual(w.quota_month);
      expect(w.high).toBeGreaterThanOrEqual(w.quota_month);
    }
    expect(sens.ratio_extremes).toBeGreaterThan(sens.ratio_median);
  });

  test('a span with no valid anchor is null with a reason, and is not counted', () => {
    // one edge every 30 hours: a 1-day span holds at most one edge, which is
    // not a sample (n >= 5). "no answer" may not enter cv as a zero.
    const ivs = series(30, 24, 1.0e9);
    const sens = methodSensitivity(ivs, CFG, { asOf: asOfOf(ivs), mult: 1 });
    const one = sens.windows[0];
    expect(one.quota_month).toBeNull();
    expect(one.low).toBeNull();
    expect(one.high).toBeNull();
    expect(one.n).toBe(0);
    expect(one.sum_delta).toBeNull();
    // P2-1 / D-32 #2: the empty row says *which* bucket emptied it
    expect(one.reason).toBe('insufficient_samples');
    expect(one.skipped_insufficient).toBe(sens.anchors_total);
    expect(one.crossed_resets).toBe(0);
    expect(sens.windows[1].reason).toBeNull();
    expect(sens.cv).toBe(0);
  });

  test('B-10: a span that reaches across a window reset is void', () => {
    // two instances back to back, the second at a different rate. The 7/14-day
    // spans of the second instance can only be filled with the *first*
    // instance's edges — that is the span QA measured still carrying x5.
    const first = series(1, 24 * 10, 1.0e9, 0.01, BASE);
    const secondStart = BASE + 10 * DAY;
    const second = [];
    for (let i = 0; i < 24 * 6; i += 1) {
      const t1 = secondStart + Math.round((i + 1) * 3600) * US_PER_SEC;
      second.push({
        t0: t1 - 3600 * US_PER_SEC, t1, delta: 0.01, tokens: Math.trunc(0.01 * 3.0e9),
        instance: secondStart, long: false, dominant_model: 'm', dominant_share: 1.0,
        tokens_by_model: new Map([['m', Math.trunc(0.01 * 3.0e9)]]),
      });
    }
    const ivs = [...first, ...second];
    const sens = methodSensitivity(ivs, CFG, {
      asOf: asOfOf(second), mult: 5, instanceStart: secondStart,
    });
    const [one, seven, fourteen] = sens.windows;
    // the 1-day span fits inside the second instance and still answers
    expect(one.reason).toBeNull();
    expect(one.quota_month).not.toBeNull();
    // 6 days of edges cannot fill 7 or 14 days of the same instance
    for (const w of [seven, fourteen]) {
      expect(w.quota_month).toBeNull();
      expect(w.reason).toBe('crosses_reset');
      expect(w.crossed_resets).toBeGreaterThan(0);
    }
    // ... and the void spans are not in the median: one point is no ratio
    expect(sens.ratio_median).toBeNull();
    expect(sens.note).toContain('只有 1 种窗口长度');
  });

  test('B-10: edges from two instances are never mixed silently', () => {
    // two 3-day instances back to back, at different rates, and no
    // `instanceStart`: the span of 7 days covers both, so every anchor of it
    // crosses. That is the shape QA caught still being converted with x5.
    const first = series(1, 24 * 3, 1.0e9, 0.01, BASE);
    const secondStart = BASE + 3 * DAY;
    const second = series(1, 24 * 3, 3.0e9, 0.01, secondStart)
      .map((iv) => ({ ...iv, t1: iv.t1 + 3 * DAY, t0: iv.t0 + 3 * DAY }));
    const ivs = [...first, ...second];
    // no `instanceStart`: the anchor's own selected intervals are all the
    // function has, and they are enough to refuse the mix
    const sens = methodSensitivity(ivs, CFG, { asOf: asOfOf(ivs), mult: 5 });
    const [one, seven, fourteen] = sens.windows;
    // a 1-day span lives inside one instance and answers
    expect(one.reason).toBeNull();
    expect(one.quota_month).not.toBeNull();
    // the long spans have anchors whose lookback covers both instances: those
    // anchors are skipped and counted, never averaged over the boundary
    for (const w of [seven, fourteen]) expect(w.crossed_resets).toBeGreaterThan(0);
    // whatever a long span still publishes comes from ONE instance: exactly the
    // first instance's rate x5, never a blend of 1e9 and 3e9
    for (const w of [seven, fourteen]) {
      if (w.quota_month === null) continue;
      expect(Math.abs(w.quota_month - 5.0e9)).toBeLessThan(1e-3);
    }
    // and with the instance boundary given, they are void instead (B-10)
    const scoped = methodSensitivity(ivs, CFG, {
      asOf: asOfOf(ivs), mult: 5, instanceStart: COMPANY_START(ivs),
    });
    for (const w of scoped.windows.slice(1)) {
      expect(w.quota_month).toBeNull();
      expect(w.reason).toBe('crosses_reset');
    }
    expect(scoped.ratio_median).toBeNull();
  });

  test('the month multiplier is applied to the whole span', () => {
    // a 7-day source window is x5 (D-23); the spans answer in month units too,
    // or their points could not be compared with the headline
    const ivs = series(1, 24 * 20, 1.0e9);
    const sens = methodSensitivity(ivs, CFG, { asOf: asOfOf(ivs), mult: 5 });
    for (const w of sens.windows) {
      // 1e9 x 5 lands one ULP under 5e9 (as in the prototype, which rounds the
      // product, not the quotient), so this is a closeness assertion, not ===
      expect(w.quota_month).toBeCloseTo(5.0e9, 0);
      expect(w.low).toBeCloseTo(5.0e9, 0);
    }
  });

  test('cv over 0.3 is `wide` and over 0.6 is `very_wide`', () => {
    // 5-day blocks alternating a/b make a 1-day span land inside one block, so
    // cv ~ (b - a) / (a + b): a knob for the two thresholds
    const wide = methodSensitivity(blocks(1.0e9, 2.0e9), CFG, { mult: 1, asOf: null });
    expect(wide.cv).toBeGreaterThan(CFG.sensitivity_cv_wide);
    expect(wide.cv).toBeLessThanOrEqual(CFG.sensitivity_cv_reference_only);
    expect(wide.grade).toBe('wide');
    const very = methodSensitivity(blocks(1.0e9, 5.0e9), CFG, { mult: 1, asOf: null });
    expect(very.cv).toBeGreaterThan(CFG.sensitivity_cv_reference_only);
    expect(very.grade).toBe('very_wide');
  });
});

describe('D-36 #1: one valid span publishes no median ratio and no extreme ratio', () => {
  test('a single valid span has ratio_median and ratio_extremes both null', () => {
    // v0.4.2 published the remaining span's own high/low spread as if it were a
    // difference between window lengths: vendor-a 1.57x, acc-2 2.33x, both from one
    // 1-day span and both under a note that says one span is no comparison.
    // Three days of an instance, half at 1e9 and half at 3e9: the 1-day span
    // answers with a real spread, the 7/14-day spans cross the instance start.
    const first = series(1, 18, 1.0e9);
    const rest = series(1, 18, 3.0e9).map((iv) => ({
      ...iv, t0: iv.t0 + 18 * 3600 * US_PER_SEC, t1: iv.t1 + 18 * 3600 * US_PER_SEC,
    }));
    const ivs = [...first, ...rest];
    const sens = methodSensitivity(ivs, CFG, {
      asOf: asOfOf(ivs), mult: 1, instanceStart: BASE,
    });
    const valid = sens.windows.filter((w) => w.quota_month !== null);
    expect(valid).toHaveLength(1);
    expect(sens.ratio_median).toBeNull();
    // the data is spread out — the null is the rule, not a flat series
    expect(valid[0].high / valid[0].low).toBeGreaterThan(1.5);
    expect(sens.ratio_extremes).toBeNull();
    expect(sens.note).toContain('只有 1 种窗口长度');
  });

  test('two valid spans still publish both ratios', () => {
    // the rule is "fewer than two", not "never"
    const ivs = series(1, 24 * 8, 1.0e9);
    const sens = methodSensitivity(ivs, CFG, {
      asOf: asOfOf(ivs), mult: 1, instanceStart: COMPANY_START(ivs),
    });
    const valid = sens.windows.filter((w) => w.quota_month !== null);
    expect(valid.length).toBeGreaterThanOrEqual(2);
    expect(sens.ratio_extremes).not.toBeNull();
  });

  test('the real report carries no extreme ratio on a single-span account', () => {
    const golden = loadGolden();
    for (const m of golden.monthly) {
      const sens = m.sensitivity;
      if (!sens) continue;
      const valid = sens.windows.filter((w) => w.quota_month !== null);
      if (valid.length >= 2) continue;
      expect(sens.ratio_extremes).toBeNull();
      // vendor-a and acc-2 are exactly these accounts in the pinned baseline
      expect(m.pin === 'vendor-a/acc-1' || m.pin === 'vendor-d/acc-2'
        || m.pin === 'vendor-b/acc-1').toBe(true);
    }
  });

  test('the panel prints neither ratio when only one span has a number', () => {
    const golden = loadGolden();
    const vendorA = golden.monthly.find((m) => m.pin === 'vendor-a/acc-1');
    const html = renderReport({ report: golden },
      { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-06T04:40:07Z') });
    expect(vendorA.sensitivity.ratio_extremes).toBeNull();
    // the sentence and the row line both say the ruled sentence, and the card
    // never prints a ratio for this account
    expect(html).not.toContain('只有 1 种窗口长度能给出数字');
    const kimiCard = html.split('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct" id="acct-vendor-a-acc-1"')[1];
    const card = kimiCard.slice(0, kimiCard.indexOf('</details>\n</details>'));
    expect(card).not.toContain('极值比');
  });
});

describe('the report carries D-30 and B-9', () => {
  const report = estimate(loadSnapshot(), mergeConfig());
  const byPin = new Map(report.monthly.map((m) => [m.pin, m]));
  const acc1 = byPin.get('vendor-d/acc-1');
  const acc2 = byPin.get('vendor-d/acc-2');

  test('the published band is the statistical band, not the sensitivity union', () => {
    // the interval band itself, x mult (D-30 = v0.3.1's band, back again)
    expect(acc1.interval.band_low).toBeCloseTo(5425896821.875, 1);
    expect(acc1.interval.band_high).toBeCloseTo(5455435251.041666, 1);
    expect(acc1.quota_month_low).toBe(5425896821.875);
    expect(acc1.quota_month_high).toBe(5455435251.041666);
    // the union that v0.4.0 published (0.57B .. 6.82B) is gone, and the point
    // still sits inside its own band
    expect(acc1.quota_month).toBeGreaterThan(acc1.quota_month_low);
    expect(acc1.quota_month).toBeLessThan(acc1.quota_month_high);
    for (const m of report.monthly) {
      if (m.status !== 'ok') continue;
      expect(m.quota_month).toBeGreaterThanOrEqual(m.quota_month_low);
      expect(m.quota_month).toBeLessThanOrEqual(m.quota_month_high);
      const sens = m.sensitivity || {};
      for (const w of sens.windows || []) {
        if (w.quota_month === null) continue;
        // the sensitivity is *not* inside the band: where the spans' extremes
        // lie outside it, the band must not have moved to reach them
        if (w.low < m.quota_month_low) expect(w.low).toBeLessThan(m.quota_month_low);
      }
    }
    // no diagnostic ever had to widen the band to its own point
    expect(report.diagnostics.filter((d) => d.code === 'band_excludes_point')).toEqual([]);
  });

  test('acc-1: ratio_median ~1.19, extremes 11.85, cv decides the badge', () => {
    expect(acc1.status).toBe('ok');
    expect(acc1.quota_month).toBe(5440666036.458333);
    expect(acc1.sensitivity.ratio_median).toBeCloseTo(1.19, 2);
    expect(acc1.sensitivity.ratio_extremes).toBeCloseTo(11.85, 2);
    expect(acc1.sensitivity.cv).toBeCloseTo(0.4232, 4);
    expect(acc1.sensitivity.grade).toBe('wide');
    expect(acc1.reasons).toContain('method_sensitivity_wide');
    expect(trustOf(acc1)).not.toBe('trusted');
    // cv > 0.3 may not be published as 可信 anywhere
    for (const m of report.monthly) {
      if (m.status !== 'ok' || !m.sensitivity) continue;
      if (m.sensitivity.grade === 'wide' || m.sensitivity.grade === 'very_wide') {
        expect(m.reference_only).toBe(true);
        expect(trustOf(m)).not.toBe('trusted');
      }
    }
  });

  test('acc-2: the `very_wide` badge was a cross-instance artefact', () => {
    // scoping the spans to the current instance (D-8 / B-10) removes it: only
    // the 1-day span fits in this instance, cv drops to 0.2721, grade `ok`
    expect(acc2.sensitivity.grade).toBe('ok');
    expect(acc2.sensitivity.cv).toBeCloseTo(0.2721, 4);
    expect(acc2.reasons).not.toContain('method_sensitivity_very_wide');
    expect(acc2.sensitivity.ratio_median).toBeNull();
    const windows = acc2.sensitivity.windows;
    expect(windows[0].quota_month).not.toBeNull();
    for (const w of windows.slice(1)) {
      expect(w.quota_month).toBeNull();
      expect(w.reason).toBe('crosses_reset');
    }
  });

  test('the four headline numbers did not move (D-30 changes publication only)', () => {
    const points = {
      'vendor-d/acc-1': 5440666036.458333,
      'vendor-d/acc-2': 3544833383.783784,
      'vendor-a/acc-1': 977428979.3005,
      'vendor-b/acc-1': 670031226.744185,
    };
    for (const [pin, value] of Object.entries(points)) {
      const m = byPin.get(pin);
      expect(m.quota_month).toBeCloseTo(value, 6);
    }
    // and the band is back to the pre-D-27 magnitude on the account that has one
    // instance: +-0.27%
    const half = (acc1.quota_month_high - acc1.quota_month_low) / 2 / acc1.quota_month;
    expect(half).toBeLessThan(0.005);
  });

  test('B-9: the mix is published, and the account is cache-dominated', () => {
    const mix = acc1.basis_mix;
    expect(mix.in + mix.out + mix.cache_read + mix.cache_write).toBe(mix.total);
    expect(mix.total).toBe(5332791619);
    expect(mix.cache_read_share).toBeCloseTo(0.9575, 4);
    // an account with no number has no mix, never a zero share
    for (const m of report.monthly) {
      if (m.status !== 'ok') {
        expect(m.sensitivity).toBeNull();
        expect(m.basis_mix).toBeNull();
      }
    }
  });
});

describe('the panel says it', () => {
  const golden = loadGolden();
  const report = estimate(loadSnapshot(), mergeConfig());
  const acc1 = report.monthly.find((m) => m.pin === 'vendor-d/acc-1');

  test('three rows, one per span, in the fixed order', () => {
    const rows = sensitivityRows(acc1.sensitivity);
    expect(rows.map((r) => r.label)).toEqual(['1 天', '7 天', '14 天']);
    expect(rows[0].quotaMonth).toBeCloseTo(6113788928.571428, 4);
    expect(rows[1].quotaMonth).toBeCloseTo(5122159251.923077, 4);
    expect(rows[2].quotaMonth).toBeCloseTo(5541225001.149426, 4);
    // the ± is the span's own spread, not a fraction of the point
    expect(rows[0].halfWidth)
      .toBeCloseTo((9338170530.76923 - 787737789.473684) / 2, 2);
  });

  test('a void span says why, and never shows a number', () => {
    const acc2 = report.monthly.find((m) => m.pin === 'vendor-d/acc-2');
    const rows = sensitivityRows(acc2.sensitivity);
    expect(rows[1].quotaMonth).toBeNull();
    expect(rows[1].reason).toBe('crosses_reset');
  });

  test('the sentence quotes the median ratio, and the extreme beside it', () => {
    const text = sensitivityText(acc1.sensitivity);
    expect(text).toContain('换窗口长度时，点估计中位数之比为 1.2 倍');
    // pyFixed rounds like Python: 11.85 -> 11.8 (half to even), so the example
    // in the task book ("极值 11.9 倍") is the same number, one digit off
    expect(text).toContain('极值 11.8 倍');
    expect(text).toContain('方法敏感性单列');
    // v0.4.0's sentence spoke of 11.85x as if that were the window effect
    expect(text).not.toContain('11.85');
    const steady = sensitivityText({
      windows: [{ days: 1, quota_month: 1 }, { days: 7, quota_month: 1 }],
      ratio_median: 1,
    });
    expect(steady).toContain('一致');
    expect(sensitivityText({ windows: [] })).toBeNull();
    // nothing valid at all: say so, do not divide by zero
    const none = sensitivityText({
      windows: [{ days: 1, quota_month: null, reason: 'crosses_reset' }],
    });
    expect(none).toContain('没有任何一档窗口长度能给出数字');
    // D-36 #1: one span is no method comparison, and the ruled sentence is used
    // verbatim — the remaining span's own spread must not stand in for it
    const one = sensitivityText({
      windows: [{ days: 1, quota_month: 1, low: 0.5, high: 2 },
        { days: 7, quota_month: null, reason: 'crosses_reset' }],
      ratio_median: null, ratio_extremes: 1.57,
    });
    expect(one).toBe('只有 1 种窗口长度能给出数字，算不出方法差异。');
    expect(one).not.toContain('倍');
  });

  test('the golden baseline carries the same shape the panel reads', () => {
    const m = golden.monthly.find((x) => x.pin === 'vendor-d/acc-1');
    expect(m.sensitivity.ratio_median).toBeCloseTo(1.19, 2);
    expect(m.sensitivity.ratio_extremes).toBeCloseTo(11.85, 2);
    expect('band_low' in m.sensitivity).toBe(false);
  });

  test('B-9 says 96% cache reading, and says what that means', () => {
    const text = cacheReadSentence(acc1.basis_mix.cache_read_share);
    expect(text).toContain('96%');
    expect(text).toContain('缓存读取');
    expect(text).toContain('能过多少上下文');
    expect(text).toContain('不是「能产出多少新内容」');
    expect(cacheReadSentence(0)).toBeNull();
    expect(cacheReadSentence(null)).toBeNull();
  });
});

describe('D-32 #1: the spans follow the window length', () => {
  test('the span list is bounded by the window', () => {
    expect(spansForWindow(null)).toEqual([1, 7, 14]);
    expect(spansForWindow(31 * 86400)).toEqual([1, 7, 14]);
    expect(spansForWindow(30 * 86400)).toEqual([1, 7, 14]);
    // a 7-day instance can never hold 14 days of edges
    expect(spansForWindow(7 * 86400)).toEqual([1, 7]);
    // D-13: a 5-hour reading is never a month, so it has no method either
    expect(spansForWindow(5 * 3600)).toEqual([]);
  });

  test('a 7-day window is compared over 1 day against 7', () => {
    const ivs = series(1, 24 * 8, 1.0e9);
    const sens = methodSensitivity(ivs, CFG, {
      asOf: asOfOf(ivs), mult: 1, instanceStart: BASE, windowSeconds: 7 * 86400,
    });
    expect(sens.span_days).toEqual([1, 7]);
    expect(sens.windows.map((w) => w.days)).toEqual([1, 7]);
    expect(sens.ratio_median).toBe(1.0);
    for (const w of sens.windows) {
      expect(w.quota_month).not.toBeNull();
      expect(w.n + w.skipped_insufficient + w.crossed_resets).toBe(sens.anchors_total);
    }
  });

  test('a 5-hour window has no sensitivity block at all', () => {
    const ivs = series(0.25, 48, 1.0e9);
    expect(methodSensitivity(ivs, CFG, {
      asOf: asOfOf(ivs), mult: 1, windowSeconds: 5 * 3600,
    })).toBeNull();
  });
});

describe('D-32 #2: the anchor decomposition closes', () => {
  test('every anchor lands in exactly one bucket', () => {
    const dense = series(1, 48, 1.0e9);
    const sparse = [];
    for (let i = 0; i < 4; i += 1) sparse.push(interval(48 + 30 * (i + 1), 0.01, 1.0e7));
    const ivs = [...dense, ...sparse];
    const asOf = asOfOf(ivs);
    const sens = methodSensitivity(ivs, CFG, {
      asOf, mult: 1, instanceStart: BASE + 3 * DAY,
    });
    const total = sens.anchors_total;
    expect(total).toBe(new Set([...ivs.map((iv) => iv.t1), asOf]).size);
    let crossedSeen = false;
    let skippedSeen = false;
    for (const w of sens.windows) {
      expect(w.n + w.skipped_insufficient + w.crossed_resets).toBe(total);
      crossedSeen = crossedSeen || w.crossed_resets > 0;
      skippedSeen = skippedSeen || w.skipped_insufficient > 0;
    }
    expect(crossedSeen).toBe(true);
    expect(skippedSeen).toBe(true);
    // both buckets emptied the 1-day row, and the code says so (P2-1)
    expect(sens.windows[0].n).toBe(0);
    expect(sens.windows[0].reason).toBe('crosses_reset_and_insufficient');
  });

  test('the golden report closes its anchors too', () => {
    const golden = loadGolden();
    let checked = 0;
    for (const m of golden.monthly) {
      const sens = m.sensitivity;
      if (!sens) continue;
      checked += 1;
      expect(sens.anchors_total).toBeGreaterThan(0);
      for (const w of sens.windows) {
        expect(w.n + w.skipped_insufficient + w.crossed_resets)
          .toBe(sens.anchors_total);
      }
      if (m.basis_window === '7 days') expect(sens.span_days).toEqual([1, 7]);
      if (m.basis_window === 'Month') expect(sens.span_days).toEqual([1, 7, 14]);
    }
    expect(checked).toBeGreaterThanOrEqual(3);
  });
});
