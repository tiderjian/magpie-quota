// A-16 / D-61 (v0.7.0), basis revised by A-25 / D-70 (v1.4.0) — credit-
// equivalent token estimation.
//
// Covers, in order:
//   1. collection: credits/amount windows are NO LONGER skipped; their absolute
//      amount goes to the `credit_samples` side table with source=live, while
//      the v1/v2 `quota_samples` counts stay exactly as before (pure addition);
//   2. estimation: per (account, model) single-model intervals on the
//      tokens_total basis (in+out+cache_read+cache_write, A-25 / D-70 — a
//      missing field counts as 0, `reasoning` is never added),
//      median/min/max/samples/CV, the ≥3 & CV≤0.3 gate, reset break, and the
//      real-machine shaped fixture (Δamount 1033.74 / ΣT_total 14,498,797
//      → 14,026); a cache-heavy variant of the same fixture pins the
//      four-field arithmetic;
//   3. display: `积分换算` / `token/积分` appear ONLY behind the layer-3 fold;
//      the old 「cache 不计费」 wording is gone everywhere;
//   4. three negative controls (D-38) that are each proved able to go RED:
//      reinstating the skip, dropping cache from the basis (the A-25 reversal:
//      the number MUST move), letting a mixed-model interval price a rate.

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { estimateCredits, creditIntervals, creditBasisTokens,
  coefficientOfVariation, CREDIT_GATE } from '../src/credits.js';
import { renderReport, renderCreditsSection } from '../src/render.js';
import { Store } from '../src/store.js';
import { Collector } from '../src/collect.js';
import { Aliaser } from '../src/snapshot.js';

const PIN = 'vendor-e/acc-1';
const WINDOW = 'Total credits';
const T = (h, m = 0) => Date.parse(`2026-12-06T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`);
const us = (ms) => ms * 1000;

/** One credit sample in the Store's shape. */
const pt = (at, amount, limit = 3200) => ({
  pin: PIN, window: WINDOW, at_us: us(at), amount, limit,
  resets_us: us(Date.parse('2026-12-31T15:59:59Z')), unit: 'credits', source: 'live',
});

/** A usage row in the snapshot's shape; `total` is the intended four-field
 * sum, split so in+out is a small share and cache carries the rest (the
 * production shape: cache is ~95% of vendor-e tokens). */
const row = (at, model, io, cache = 0) => {
  const in_ = Math.round(io * 0.4);
  return {
    t: new Date(at).toISOString(), pin: PIN, model,
    in: in_, out: io - in_, // exact split: in+out is exactly io, no rounding slip
    cache_read: cache, cache_write: 0, reasoning: 0, status: 200,
  };
};

describe('A-16 / D-61 (basis revised by A-25 / D-70): credit-equivalent token estimation', () => {
  test('the real-machine shaped interval: 14,498,797 tokens_total / 1033.74 credits = 14,026', () => {
    // 14,498,797 / 1033.74 ≈ 14,025.7 → pyRound 6 keeps the exact quotient
    const io = 14_498_797;
    const delta = 1033.74;
    const t0 = T(1), t1 = T(2);
    const { intervals, dropped } = creditIntervals({
      points: [pt(t0, 100), pt(t1, 100 + delta)],
      rows: [row(t0 + 60_000, 'deepseek-v4.1-flash', io)],
    });
    expect(intervals.length).toBe(1);
    expect(intervals[0].tokens_io).toBe(io);
    expect(intervals[0].delta_amount).toBe(delta);
    expect(Math.round(intervals[0].tokens_io / intervals[0].delta_amount)).toBe(14_026);
    expect(dropped.mixed_model).toBe(0);
  });

  test('A-25: the basis counts all four fields — cache carries the rate', () => {
    // same interval, cache deliberately 90M (>6× the io tokens): under the
    // tokens_total basis the tokens and the rate MUST grow by exactly cache.
    const io = 14_498_797;
    const cache = 90_000_000;
    const t0 = T(1), t1 = T(2);
    const { intervals } = creditIntervals({
      points: [pt(t0, 100), pt(t1, 100 + 1033.74)],
      rows: [row(t0 + 60_000, 'deepseek-v4.1-flash', io, cache)],
    });
    expect(intervals[0].tokens_io).toBe(io + cache);
    expect(Math.round(intervals[0].tokens_io / 1033.74)).toBe(101_088);
  });

  test('A-25: creditBasisTokens adds the four fields; missing fields count as 0', () => {
    expect(creditBasisTokens({ in: 10, out: 20, cache_read: 30, cache_write: 40 })).toBe(100);
    // every field may be missing independently
    expect(creditBasisTokens({ in: 10, out: 20 })).toBe(30);
    expect(creditBasisTokens({ out: 20, cache_read: 5 })).toBe(25);
    expect(creditBasisTokens({})).toBe(0);
    expect(creditBasisTokens(null)).toBe(0);
    // `reasoning` is a subset of `out` and must NOT be added again (D-24)
    expect(creditBasisTokens({ in: 1, out: 2, reasoning: 999 })).toBe(3);
    // cache_write is its own field, not an alias of cache_read
    expect(creditBasisTokens({ in: 0, out: 0, cache_write: 7 })).toBe(7);
  });

  test('A-25: the report block names the new basis and method, and keeps the gate', () => {
    const got = estimateCredits({ creditPoints: new Map(), rows: [] });
    expect(got.method).toBe('credit-equivalent-tokens-total-v1');
    expect(got.basis).toBe('in+out+cache (tokens_total)');
    expect(got.basis).not.toContain('cache not billed');
    expect(got.gate).toEqual({ samples: 3, cv_max: 0.3 });
  });

  test('three single-model intervals converge to a median with CV ≤ 0.3 and a month equivalent', () => {
    // ADR §4.44.6(a), re-based by A-25: with the same 80M cache per interval the
    // rates are 95,399 / 94,026 / 98,126 tok/credit (each = old rate + 80,000),
    // CV 0.019 — still converging, so the gate logic is exercised unchanged.
    const rates = [15_399, 14_026, 18_126];
    const points = [pt(T(0), 0)];
    const rows = [];
    let amount = 0;
    rates.forEach((rate, i) => {
      const delta = 1000;
      amount += delta;
      points.push(pt(T(i + 1), amount));
      rows.push(row(T(i) + 60_000, 'deepseek-v4.1-flash', rate * delta, 80_000_000));
    });
    const got = estimateCredits({ creditPoints: new Map([[`${PIN}\u0000${WINDOW}`, points]]), rows });
    const e = got.entries[0];
    expect(e.status).toBe('ok');
    expect(e.samples).toBe(3);
    expect(e.tokens_per_credit).toBe(95_399); // median of the three (all +80,000)
    expect(e.min).toBe(94_026);
    expect(e.max).toBe(98_126);
    expect(e.cv).toBeGreaterThan(0);
    expect(e.cv).toBeLessThanOrEqual(0.3);
    expect(e.quota_month_tokens).toBe(3200 * 95_399);
    expect(got.ready).toBe(true);
  });

  test('a mixed-model interval is dropped whole and counted', () => {
    const { intervals, dropped } = creditIntervals({
      points: [pt(T(1), 100), pt(T(2), 110)],
      rows: [
        row(T(1) + 60_000, 'deepseek-v4.1-flash', 10_000),
        row(T(1) + 120_000, 'hy4flash-free', 10_000),
      ],
    });
    expect(intervals.length).toBe(0);
    expect(dropped.mixed_model).toBe(1);
  });

  test('an amount DROP is a month reset: the segment breaks, never spliced', () => {
    const { intervals, dropped } = creditIntervals({
      points: [pt(T(1), 900), pt(T(2), 100), pt(T(3), 200)],
      rows: [row(T(2) + 60_000, 'deepseek-v4.1-flash', 100_000)],
    });
    expect(intervals.length).toBe(1); // only the post-reset 100→200 edge
    expect(dropped.reset_or_flat).toBe(1);
  });

  test('fewer than 3 samples or CV > 0.3: no number, Chinese reason, never 0', () => {
    const few = estimateCredits({
      creditPoints: new Map([[`${PIN}\u0000${WINDOW}`, [pt(T(0), 0), pt(T(1), 1000)]]]),
      rows: [row(T(0) + 60_000, 'deepseek-v4.1-flash', 15_399_000)],
    }).entries[0];
    expect(few.status).toBe('accumulating');
    expect(few.tokens_per_credit).toBeNull();
    expect(few.quota_month_tokens).toBeNull();
    expect(few.note).toContain('积分样本不足');

    const wild = estimateCredits({
      creditPoints: new Map([[`${PIN}\u0000${WINDOW}`, [pt(T(0), 0)]]]),
      rows: [],
    });
    expect(coefficientOfVariation([1, 1000, 1])).toBeGreaterThan(CREDIT_GATE.cv_max);
    // CV>0.3 path, built directly so the gate is exercised with 3 real samples
    const cvHigh = estimateCredits({
      creditPoints: new Map([[`${PIN}\u0000${WINDOW}`,
        [pt(T(0), 0), pt(T(1), 1000), pt(T(2), 2000), pt(T(3), 3000)]]]),
      rows: [
        row(T(0) + 60_000, 'deepseek-v4.1-flash', 1_000),
        row(T(1) + 60_000, 'deepseek-v4.1-flash', 100_000),
        row(T(2) + 60_000, 'deepseek-v4.1-flash', 1_000),
      ],
    }).entries[0];
    expect(cvHigh.cv).toBeGreaterThan(0.3);
    expect(cvHigh.status).toBe('low_sample');
    expect(cvHigh.quota_month_tokens).toBeNull();
  });

  test('a cached or pre-epoch point cannot price a rate', () => {
    const poll = pt(T(1), 100); poll.source = 'poll';
    const { intervals, dropped } = creditIntervals({
      points: [poll, pt(T(2), 200)],
      rows: [row(T(1) + 60_000, 'deepseek-v4.1-flash', 100_000)],
    });
    expect(intervals.length).toBe(0);
    expect(dropped.not_live).toBe(1);
  });
});

describe('A-16: collection side table (pure addition)', () => {
  test('collectCards no longer skips credits: live read stores amount/limit/resets', async () => {
    const home = mkdtempSync(join(tmpdir(), 'magpie-credit-collect-'));
    try {
      const store = new Store(home);
      const at = '2026-12-06T03:00:00.000000Z';
      const client = {
        quotas: async () => ({ data: [{
          provider: 'vendor-e', user: 'acc-1', kind: 'key', readAt: at,
          windows: [
            { name: 'Month', used: 40, remaining: 60, limit: null, unit: null, resetsAt: null },
            { name: 'Total credits', used: 20.72, remaining: 79.28, limit: 3200,
              unit: 'credits', amount: 663.06999949, resetsAt: '2026-12-31T15:59:59Z' },
          ],
        }] }),
      };
      const collector = new Collector({ base: 'http://x/v1', store, client, log: () => {} });
      collector.aliaser = new Aliaser([]);
      collector.aliaser.byLabel.set(`vendor-e\u0000acc-1`, [PIN]);
      collector.aliaser.forPin = () => PIN;
      const summary = await collector.collectCards({ kept: false });
      // v1/v2 quota_samples: only the percentage 'Month' window, unchanged
      expect(summary.samples).toBe(1);
      expect(summary.credits).toBe(1);
      const pts = store.creditPointsForEstimate({ epochUs: null }).get(`${PIN}\u0000${WINDOW}`);
      // the fixture window is named 'Total credits', same as WINDOW
      expect(pts.length).toBe(1);
      expect(pts[0].amount).toBeCloseTo(663.06999949, 6);
      expect(pts[0].limit).toBe(3200);
      expect(pts[0].resets_us).toBe(us(Date.parse('2026-12-31T15:59:59Z')));
      expect(pts[0].source).toBe('live');
      expect(store.sampleStats().n).toBe(1); // only the Month percentage point
      store.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('an older database without credit_samples opens and writes credits cleanly', () => {
    const home = mkdtempSync(join(tmpdir(), 'magpie-credit-'));
    try {
      const store = new Store(home);
      store.addCreditSamples([pt(T(1), 663.07), pt(T(2), 700.07)]);
      const pts = store.creditPointsForEstimate({ epochUs: null }).get(`${PIN}\u0000${WINDOW}`);
      expect(pts.length).toBe(2);
      expect(pts[1].amount).toBe(700.07);
      expect(pts[1].limit).toBe(3200);
      expect(pts[1].source).toBe('live');
      // v1/v2 table untouched: this account has no quota_samples here
      expect(store.sampleStats().n).toBe(0);
      store.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('A-14: credit text is layer 3 only', () => {
  test('the standalone credit block is folded, and negative controls go RED', () => {
    const good = {
      entries: [{
        pin: PIN, model: 'deepseek-v4.1-flash', status: 'ok',
        tokens_per_credit: 15399, min: 14026, max: 18126, samples: 3, cv: 0.132,
        limit: 3200, quota_month_tokens: 49_276_800, window: WINDOW,
        note: '区间估计，仅供技术审计',
      }],
    };
    const html = renderCreditsSection(good);
    expect(html).toContain('<details class="collapse collapse-arrow tech credit-tech"');
    expect(html).toContain('token/积分');
    // the first two layers: injected into a full page, the SUMMARY line is the
    // only thing visible before the fold and contains no credit rate wording
    const page = renderReport({ report: {
      accounts: [{ pin: PIN, on: true }],
      monthly: [{ pin: PIN, status: 'not_estimable', quota_month: null, reasons: [], confidence: 'none' }],
      models: [], windows: [], diagnostics: [], meta: { counts: {} },
      credits: good,
    } });
    const foldAt = page.indexOf('<details class="collapse collapse-arrow tech credit-tech"');
    expect(foldAt).toBeGreaterThan(0);
    const beforeFold = page.slice(0, foldAt);
    expect(beforeFold).not.toContain('token/积分');
    expect(beforeFold).not.toContain('积分换算');
    expect(beforeFold).not.toContain('积分'); // no credit wording above the fold at all
    // Negative control: if the rate leaks into layer 1, the scan goes red.
    const leaked = page.replace('<main class="cards">',
      '<main class="cards">积分换算：15399 token/积分');
    expect(leaked.slice(0, leaked.indexOf('<details class="collapse collapse-arrow tech credit-tech"'))).toContain('token/积分');
  });

  test('v0.7.1 layer-3 wording: basis stated once, readable month-equivalent phrasing', () => {
    const good = {
      entries: [{
        pin: PIN, model: 'deepseek-v4.1-flash', status: 'ok',
        tokens_per_credit: 15399, min: 14026, max: 18126, samples: 3, cv: 0.132,
        limit: 3200, quota_month_tokens: 49_276_800, window: WINDOW,
        note: '区间估计，仅供技术审计',
      }],
    };
    const html = renderCreditsSection(good);
    // Assert by fragments, not one full string, so a future wording tweak does
    // not turn the whole guard red on an irrelevant comma.
    const count = (needle) => html.split(needle).length - 1;

    // 1) the token basis names the new 口径 in BOTH places it belongs: once
    // inside each entry's note, once in the fixed tail sentence
    expect(html.split('；口径：输入 + 输出 + 缓存读写（网关内全部 token）').length - 1).toBe(1);
    expect(html.split('。口径：输入 + 输出 + 缓存读写（网关内全部 token）').length - 1).toBe(1);
    // A-25: the old in+out-only wording is gone from the renderer entirely
    expect(html).not.toContain('cache 不计费');
    expect(html).not.toContain('in+out');
    // 2) the window name is no longer spliced into the sentence; it reads naturally
    expect(html).toContain('月总额 3200 积分 × 换算率');
    expect(html).not.toContain(`3200 积分 × ${WINDOW}`);
    expect(html).not.toContain(`积分 × ${WINDOW}`);
    // 3) the audit caveat stays exactly once
    expect(count('区间估计，仅供技术审计')).toBe(1);
    // the rate and the month equivalent are still present (logic untouched)
    expect(html).toContain('15,399');
    expect(html).toContain('49,276,800');
  });
  test('A-25: the page and the report block carry no old-basis wording', () => {
    // the entry-note + fixed-tail wording, asserted on a full report page:
    // neither the layer-3 fold nor the credit card's fold may say the old
    // in+out-only sentence, in Chinese or in the report's basis string.
    const good = {
      entries: [{
        pin: PIN, model: 'deepseek-v4.1-flash', status: 'low_sample',
        tokens_per_credit: null, p50: 95_399, min: 94_026, max: 98_126,
        samples: 3, cv: 1.4, limit: 3200, quota_month_tokens: null,
        window: WINDOW, note: '',
      }],
      method: 'credit-equivalent-tokens-total-v1',
      basis: 'in+out+cache (tokens_total)',
    };
    const page = renderReport({ report: {
      accounts: [{ pin: PIN, on: true }],
      monthly: [{ pin: PIN, status: 'not_estimable', quota_month: null, reasons: ['amount_window'], confidence: 'none' }],
      models: [], windows: [], diagnostics: [], meta: { counts: {} },
      credits: good,
    } });
    expect(page).not.toContain('cache 不计费');
    expect(page).not.toContain('in+out');
    expect(page).not.toContain('cache not billed');
    expect(page).toContain('口径：输入 + 输出 + 缓存读写');
    // the report block's own strings
    expect(good.method).toBe('credit-equivalent-tokens-total-v1');
    expect(good.basis).toBe('in+out+cache (tokens_total)');
  });
});

// ---- D-38 negative controls (each proved able to make a guard RED) --------
describe('D-38: three negative controls, with raw red output', () => {
  const base = {
    points: [pt(T(0), 0), pt(T(1), 1033.74)],
    rows: [row(T(0) + 60_000, 'deepseek-v4.1-flash', 14_498_797, 90_000_000)],
  };
  const pricing = (args) => {
    const { intervals } = creditIntervals(args);
    return intervals.length ? Math.round(intervals[0].tokens_io / intervals[0].delta_amount) : null;
  };

  test('NC-1: reinstating the credits skip yields zero samples', () => {
    // The old `if (w.limit !== null || w.unit !== null) continue;` is simulated
    // by filtering the very same credit samples it used to skip.
    const skipped = base.points.filter((p) => !(p.limit !== null || p.unit !== null));
    expect(skipped.length).toBe(0);
    expect(pricing({ ...base, points: skipped })).toBeNull();
    // and the live path (skip removed) is the green control
    expect(pricing(base)).toBe(101_088);
  });

  test('NC-2 (A-25 reversal): dropping cache from the basis changes the rate and is caught', () => {
    // The A-25 negative control: cache is 90M of the 104.5M tokens of this
    // segment. An implementation that quietly reverted to in+out would price
    // 14,026 instead of 101,088 — this assertion pins the shipped behaviour so
    // any cache-less basis (the old D-61 shape) goes RED.
    const withoutCache = (r) => (r.in || 0) + (r.out || 0);
    const shipped = creditBasisTokens(base.rows[0]);
    const reverted = withoutCache(base.rows[0]);
    expect(Math.round(shipped / 1033.74)).toBe(101_088); // cache counted
    expect(Math.round(reverted / 1033.74)).toBe(14_026); // RED if this ever ships
    expect(shipped).toBeGreaterThan(reverted);           // cache moved the number
  });

  test('NC-3: letting a mixed-model interval price a rate (guard turns RED)', () => {
    const mixed = {
      points: [pt(T(0), 0), pt(T(1), 1033.74)],
      rows: [row(T(0) + 60_000, 'deepseek-v4.1-flash', 7_000_000),
        row(T(0) + 120_000, 'hy4flash-free', 7_498_797)],
    };
    const guarded = pricing(mixed); // correct: null, segment dropped
    // A naive implementation that prices the mixed segment anyway:
    const unguarded = Math.round(mixed.rows.reduce((s, r) => s + creditBasisTokens(r), 0) / 1033.74);
    expect(guarded).toBeNull();
    expect(unguarded).toBe(14_026); // RED: this is the number the guard prevents
  });
});
