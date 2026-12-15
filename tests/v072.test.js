// v0.7.2 (SPEC cdc0bb4): P2 main-window-only pricing, P3 fixes, four guards.
// Everything here is built from in-memory shapes / a fake client: no gateway,
// no key, no real token spend. D-38 guards are proved able to go RED by
// tampering a copy of the shipped source, not by reading a comment.

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { estimateCredits } from '../src/credits.js';
import { renderReport, renderCreditsSection } from '../src/render.js';
import { Collector } from '../src/collect.js';
import { Store } from '../src/store.js';
import { Aliaser } from '../src/snapshot.js';

const PIN = 'vendor-e/acc-1';
const MODEL = 'deepseek-v4.1-flash';
const COLLECT_SRC = join(import.meta.dir, '..', 'src', 'collect.js');
const CREDITS_SRC = join(import.meta.dir, '..', 'src', 'credits.js');
const RENDER_SRC = join(import.meta.dir, '..', 'src', 'render.js');
const src = (p) => readFileSync(p, 'utf8');
const T = (h) => Date.parse(`2026-12-06T${String(h).padStart(2, '0')}:00:00Z`);
const us = (ms) => ms * 1000;

const pt = (h, amount, { limit = 3000, window = 'Total credits', aside = false } = {}) => ({
  pin: PIN, window, at_us: us(T(h)), amount, limit,
  resets_us: us(Date.parse('2026-12-31T15:59:59Z')), unit: 'credits', aside, source: 'live',
});
const row = (h, io) => {
  const in_ = Math.round(io * 0.4);
  return { t: new Date(T(h) + 60_000).toISOString(), pin: PIN, model: MODEL,
    in: in_, out: io - in_, cache_read: 80_000_000, cache_write: 0,
    reasoning: 0, status: 200 };
};

/** The three-window shape the review found on vendor-e/acc-1. */
function threeWindows() {
  const rates = [15_399, 14_026, 18_126];
  const points = { main: [pt(0, 0)], extra: [pt(0, 0, { limit: 2500, window: 'Extra credits', aside: true })] };
  const rows = [];
  let amount = 0;
  rates.forEach((rate, i) => {
    amount += 1000;
    points.main.push(pt(i + 1, amount));
    points.extra.push(pt(i + 1, amount, { limit: 2500, window: 'Extra credits', aside: true }));
    rows.push(row(i, rate * 1000));
  });
  const creditPoints = new Map([
    [`${PIN}\u0000Total credits`, points.main],
    [`${PIN}\u0000Extra credits`, points.extra],
  ]);
  return { creditPoints, rows };
}

describe('P2 (A-16 ②): price only the aside=false main credits window', () => {
  test('a 3-window account yields ONE result, from Total credits (amount/limit/window)', () => {
    const { creditPoints, rows } = threeWindows();
    const got = estimateCredits({ creditPoints, rows });
    expect(got.entries.length).toBe(1);
    const e = got.entries[0];
    expect(e.pin).toBe(PIN);
    expect(e.status).toBe('ok');
    expect(e.window).toBe('Total credits');
    expect(e.limit).toBe(3000);           // NOT the 2500 side-window limit
    // A-25 / D-70: the basis is tokens_total, so the 80M cache per interval
    // shifts every rate by +80,000 (15,399 -> 95,399 tok/credit)
    expect(e.tokens_per_credit).toBe(95_399);
    expect(e.quota_month_tokens).toBe(3000 * 95_399);
    expect(got.skipped.aside).toBe(1);    // the Extra credits series was skipped, not dropped
    expect(got.dropped.mixed_model).toBe(0);
    expect(got.ready).toBe(true);
  });

  test('an aside-only pin gets one Chinese reason, no number, and is never priced', () => {
    const onlyAside = new Map([[
      `${PIN}\u0000Extra credits`,
      [pt(0, 0, { limit: 2500, aside: true, window: 'Extra credits' }),
       pt(1, 1000, { limit: 2500, aside: true, window: 'Extra credits' })],
    ]]);
    const got = estimateCredits({ creditPoints: onlyAside, rows: [row(0, 15_399_000)] });
    expect(got.entries.length).toBe(1);
    const e = got.entries[0];
    expect(e.status).toBe('no_main_window');
    expect(e.tokens_per_credit).toBeNull();
    expect(e.quota_month_tokens).toBeNull();
    expect(e.note).toContain('没有主额度窗口');
    expect(got.ready).toBe(false);
    expect(got.skipped.aside).toBe(1);
    // and the reason is visible behind the layer-3 fold, never on layers 1/2
    const html = renderCreditsSection(got);
    expect(html).toContain('<details class="collapse collapse-arrow tech credit-tech"');
    expect(html).toContain('没有主额度窗口');
  });

  test('legacy points with no aside marker stay priceable (no silent data loss)', () => {
    const legacy = new Map([[`${PIN}\u0000Total credits`, [
      { ...pt(0, 0), aside: undefined }, { ...pt(1, 1000), aside: undefined },
    ]]]);
    const got = estimateCredits({ creditPoints: legacy, rows: [row(0, 15_399_000)] });
    expect(got.skipped.aside).toBe(0);
    expect(got.entries.some((e) => e.status !== 'no_main_window')).toBe(true);
  });
});

describe('P3: cycle summary + original 213 gate', () => {
  test('P3-1: cycle() surfaces collectCards credits count on summary.credits', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mq-v072-cycle-'));
    try {
      const store = new Store(home);
      const collector = new Collector({ base: 'http://x/v1', store, client: {},
        log: () => {}, dataSinceUs: 1 });
      collector.refreshRoot = async () => {};
      collector.refreshAccounts = async () => 1;
      collector.collectCards = async () => ({ cards: 0, samples: 0, credits: 2, unjoined: 0 });
      collector.collectUsage = async () => ({ partial: false });
      const summary = await collector.cycle();
      expect(summary.credits).toBe(2);
      store.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('P3-2: a non-credits unit with no limit is skipped, never a percentage sample', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mq-v072-gate-'));
    try {
      const store = new Store(home);
      const client = { quotas: async () => ({ data: [{
        provider: 'vendor-e', user: 'acc-1', readAt: '2026-12-06T03:00:00.000000Z',
        windows: [
          { name: 'Bytes', used: 40, remaining: 60, limit: null, unit: 'bytes' },
          { name: 'Month', used: 40, remaining: 60, limit: null, unit: null },
        ],
      }] }) };
      const collector = new Collector({ base: 'http://x/v1', store, client, log: () => {} });
      collector.aliaser = new Aliaser([]);
      collector.aliaser.byLabel.set(`vendor-e\u0000acc-1`, [PIN]);
      collector.aliaser.forPin = () => PIN;
      const c = await collector.collectCards({ kept: false });
      expect(c.samples).toBe(1);          // only Month, not Bytes
      expect(c.credits).toBe(0);
      expect(store.sampleStats().n).toBe(1);
      const names = store.db.query('SELECT window FROM quota_samples').all().map((r) => r.window);
      expect(names).toEqual(['Month']);
      store.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('aside is carried from windows_json through credit_samples into the estimator', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mq-v072-aside-'));
    try {
      const store = new Store(home);
      const client = { quotas: async () => ({ data: [{
        provider: 'vendor-e', user: 'acc-1', readAt: '2026-12-06T03:00:00.000000Z',
        windows: [
          { name: 'Extra credits', limit: 2500, unit: 'credits', amount: 419.39, aside: true },
          { name: 'Total credits', limit: 3000, unit: 'credits', amount: 419.39, aside: false },
        ],
      }] }) };
      const collector = new Collector({ base: 'http://x/v1', store, client, log: () => {} });
      collector.aliaser = new Aliaser([]);
      collector.aliaser.byLabel.set(`vendor-e\u0000acc-1`, [PIN]);
      collector.aliaser.forPin = () => PIN;
      const c = await collector.collectCards({ kept: false });
      expect(c.credits).toBe(2);
      const pts = store.creditPointsForEstimate({ epochUs: null });
      expect(pts.get(`${PIN}\u0000Extra credits`)[0].aside).toBe(true);
      expect(pts.get(`${PIN}\u0000Total credits`)[0].aside).toBe(false);
      store.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('QA: the layer-3 fold summary no longer adds 换算 to the first screen', () => {
  const good = {
    entries: [{ pin: PIN, model: MODEL, status: 'ok', tokens_per_credit: 15_399,
      min: 14_026, max: 18_126, samples: 3, cv: 0.107504, limit: 3200,
      quota_month_tokens: 49_276_800, window: 'Total credits',
      note: '区间估计，仅供技术审计' }],
  };
  const base = {
    accounts: [{ pin: PIN, provider: 'vendor-e', kind: 'key', on: true }],
    monthly: [{ pin: PIN, status: 'accumulating', quota_month: null, reasons: [],
      confidence: 'none', reference_only: true }],
    models: [], windows: [], diagnostics: [], meta: { counts: {} },
  };
  const strip = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const count = (s) => s.split('换算').length - 1;
  // visible = first screen + the (always-visible) folds' summary lines, but
  // never the folded content. QA counts the <summary> as on-screen text.
  const firstScreen = (page) => {
    const i = page.indexOf('<details class="collapse collapse-arrow tech credit-tech"');
    if (i < 0) return strip(page);
    const e = page.indexOf('</summary>', i) + '</summary>'.length;
    return strip(page.slice(0, i) + page.slice(i, e));
  };

  test('the 0.7.1 label is gone; adding the credits block adds ZERO 换算 to layers 1+2', () => {
    const html = renderCreditsSection(good);
    expect(html).toMatch(/<summary[^>]*>统计明细<\/summary>/);
    expect(html).not.toContain('更多技术细节');
    const before = renderReport({ report: base });
    const after = renderReport({ report: { ...base, credits: good } });
    expect(count(firstScreen(after))).toBe(count(firstScreen(before)));
  });

  test('D-38 negative control: a 换算-bearing credits summary would go RED', () => {
    // 0.9.3: the old 「更多技术细节（技术审计）」 label was DELETED in the P0
    // fix (it was the duplicate renderCreditsSection). The guard still bites:
    // it now tampers the LIVE summary 「统计明细」 into one that carries
    // 换算, and asserts that would raise the first-screen 换算 count.
    // A-26 (v1.4.2): this control used to tamper the SOURCE text and then
    // assert the tampered source contained 换算 — a tautology. The reviewer
    // proved it never went RED (shippedCount 0 / tamperedCount 0). It now
    // tampers the RENDERED summary, which is the thing the guard counts:
    // the shipped page carries 0, one word inside the summary line makes it 1.
    const before = renderReport({ report: base });
    const after = renderReport({ report: { ...base, credits: good } });
    expect(count(firstScreen(after))).toBe(count(firstScreen(before)));
    expect(count(firstScreen(after))).toBe(0);

    const tampered = after.replace(/(<summary[^>]*>)统计明细(<\/summary>)/,
      '$1统计明细（积分换算）$2');
    if (tampered === after) throw new Error('NC setup failed: credits summary not found in the page');
    expect(count(firstScreen(tampered))).toBe(1);          // the guard goes RED
    // and the shipped source never carries such a summary
    expect(src(RENDER_SRC)).not.toMatch(/统计明细（积分换算）/);
  });
});

describe('D-38 source guards (each able to go RED)', () => {
  test('NC-4: letting aside windows into pricing turns the P2 guard RED', () => {
    const { creditPoints, rows } = threeWindows();
    const priced = estimateCredits({ creditPoints, rows });
    expect(priced.entries.length).toBe(1);      // shipped guard: one result
    expect(priced.skipped.aside).toBe(1);
    // raw red output: flip the aside marker to false (what a "price everything"
    // build would do) and the SAME spend is printed twice with two limits
    const flipped = new Map([...creditPoints].map(([k, pts]) =>
      [k, pts.map((p) => ({ ...p, aside: false }))]));
    const red = estimateCredits({ creditPoints: flipped, rows });
    expect(red.entries.length).toBe(2);         // RED: duplicate result
    expect(red.entries.map((e) => e.limit).sort()).toEqual([2500, 3000]);
    expect(red.skipped.aside).toBe(0);
  });

  test('NC-5: restoring the 213 relaxation turns the source guard RED', () => {
    const collect = src(COLLECT_SRC);
    const shipped = "if (w.unit !== null || w.limit !== null) {";
    expect(collect).toContain(shipped);
    const red = collect.replace(shipped, "if (w.unit === 'credits' || w.limit !== null) {");
    expect(red).not.toBe(collect);
    expect(red).not.toContain(shipped);          // guard would now fail
    // and the behavioural consequence: the Bytes-shaped window would fall into
    // the percentage branch if the old condition were restored
    expect(red).toContain("if (w.used === null && w.remaining === null) continue;");
  });

  test('NC-1/2/3 (0.7.1 guards) still hold after the 0.7.2 changes', () => {
    // skip still means no price, cache is still counted (A-25), mixed still dropped
    const { creditPoints, rows } = threeWindows();
    const got = estimateCredits({ creditPoints, rows });
    expect(got.entries.length).toBe(1);
    const withCache = rows[0].cache_read;
    expect(withCache).toBe(80_000_000);
    expect(got.entries[0].tokens_per_credit).toBe(95_399); // cache counted (A-25)
    const creditsSrc = src(CREDITS_SRC);
    expect(creditsSrc).toContain('if (models.size > 1) { dropped.mixed_model += 1; continue; }');
    // A-25 / D-70: the basis is the four-field tokens_total, not in+out
    expect(creditsSrc).toContain('num(row && row.in, 0) + num(row && row.out, 0)');
    expect(creditsSrc).toContain('num(row && row.cache_read, 0) + num(row && row.cache_write, 0)');
    expect(creditsSrc).toContain("basis: 'in+out+cache (tokens_total)'");
  });
});
