// v1.1.0 — A-22 / ADR D-67 (SPEC 67064b1).
//
// The first screen became readable instead of byte-frozen: a three-cell KPI
// strip, a usage bar per numbered card, a four-cell summary grid where a second
// totals table used to be, and compact rows for the accounts that structurally
// cannot hold a month number. These tests pin the BEHAVIOUR of that redesign —
// where each fact comes from, what is deliberately absent, and that no value is
// re-derived on the render side. The structural assertions live in v101.test.js.
//
// Everything here is read from the committed golden report, so a change in the
// data cannot quietly turn an assertion into a tautology: the expected values
// are the report's own fields, computed the same way a reader would check them.
import { describe, expect, test } from 'bun:test';

import { estimateV2 } from '../src/estimate-v2.js';
import { renderAccountCard, renderReport, renderV2Card } from '../src/render.js';
import { kpi, loadGolden, noNumberRow, visible } from './helpers.js';

const OPTS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-09T12:00:00Z') };
const golden = loadGolden();
const PAGE = renderReport({ report: golden, caveats: [] }, OPTS);

const idOf = (pin) => String(pin).replace(/[^a-zA-Z0-9_-]/g, '-');

/** One card: from its opening tag to the next card (or the end of the list). */
function cardOf(html, pin) {
  const key = idOf(pin);
  const at = Math.max(html.indexOf(`id="v2-${key}"`), html.indexOf(`id="acct-${key}"`));
  expect(at).toBeGreaterThan(-1);
  const start = html.lastIndexOf('<div class="collapse', at);
  const next = html.indexOf('<div class="collapse collapse-arrow card', start + 10);
  const end = Math.min(next < 0 ? html.length : next, html.indexOf('</main>', start));
  return html.slice(start, end < 0 ? html.length : end);
}

/** Layer 1 only: the collapse-title block. */
function layer1(card) {
  const start = card.indexOf('<div class="collapse-title');
  const end = card.indexOf('<div class="collapse-content');
  return card.slice(start, end < 0 ? card.length : end);
}

/** Layer 2: the why grid, up to the fold. */
function layer2(card) {
  const at = card.indexOf('data-layer="2"');
  const tech = card.indexOf('<details class="collapse collapse-arrow tech"');
  return card.slice(at, tech < 0 ? card.length : tech);
}

const numbered = golden.monthly.filter((m) => m.status === 'ok');
// A-23 ⑫ (v1.2.2): a main credits window alone renders a credit card that
// shows a number, so those accounts leave the structural row list and add
// to the KPI count. In the golden report that is the four vendor-e pins.
const creditMainPins = new Set(
  golden.windows.filter((w) => w.unit === 'credits' && w.aside === false).map((w) => w.pin));
const structural = golden.monthly.filter(
  (m) => m.status !== 'ok' && !creditMainPins.has(m.pin));

describe('A-22 ① — the KPI strip counts what it can actually stand behind', () => {
  const cells = kpi(PAGE);

  test('出数账号 is the number of accounts with a number, not the account count', () => {
    expect(cells.accounts.title).toBe('出数账号');
    // 4 token-month accounts + 4 credit cards keyed on the main window (⑫)
    expect(cells.accounts.value).toBe(String(numbered.length + creditMainPins.size));
    expect(cells.accounts.value).toBe('8');
    expect(cells.accounts.desc).toBe(`共 ${golden.monthly.length} 个账号`);
    expect(cells.accounts.desc).toBe('共 10 个账号');
  });

  test('数据截至 is a clock reading plus how old it is — never an ISO stamp', () => {
    expect(cells.through.title).toBe('数据截至');
    expect(cells.through.value).toMatch(/^\d\d:\d\d$/);
    expect(cells.through.desc).toMatch(/前$/);
    expect(cells.through.value).not.toContain('T');
  });

  test('更新状态 is a state word, and a report with no runtime says 只读', () => {
    // the golden report carries no `meta.runtime`: nothing claims to be sampling
    expect(cells.status.value).toBe('只读');
    expect(cells.status.desc).toMatch(/每 \d+ 秒读一次/);
  });

  test('an empty report draws no strip at all — a missing number is not 0', () => {
    const empty = {
      meta: { collected_at: null, snapshot_complete: false, counts: { accounts: 0 },
        tokens_basis: 'tokens_total' },
      accounts: [], windows: [], models: [], diagnostics: [], monthly: [],
    };
    const html = renderReport({ report: empty, caveats: [] }, OPTS);
    expect(html).not.toContain('id="kpi"');
    expect(visible(html)).toContain('没有数据不是 0');
  });
});

describe('A-22 ② — the usage bar reads the report, never re-derives', () => {
  const WIN = {
    pin: 't/acc-1', name: 'Month', status: 'ok', used_pct: 42.1,
    resets_at: '2027-01-01T00:00:00Z', limit: 1e8, used: 4.21e7,
  };
  const monthly = {
    pin: 't/acc-1', status: 'ok', quota_month: 1e8, quota_month_low: 9.9e7,
    quota_month_high: 1.01e8, reasons: [], basis_window: 'Month', source_mult: 1,
    interval: { n: 3, sum_delta: 0.3, sum_tokens: 30000 },
  };
  const v1 = (win = WIN, over = {}) => renderAccountCard(
    { ...monthly, ...over }, [win], [], {}, null, OPTS,
  );

  test('v1: the basis window used_pct drives value/aria, and the reset date is local', () => {
    const card = v1();
    expect(card).toContain('usage-bar');
    expect(card).toContain('<progress class="progress progress-primary mt-1 w-full" value="42.1" max="100" aria-valuenow="42.1"></progress>');
    const text = visible(card);
    expect(text).toContain('本窗口已用');
    expect(text).toContain('42.1%');
    expect(text).toContain('重置于 2027年1月1日');
  });

  test('v1: the colour is a whole literal class per band (<80 / 80–94 / ≥95)', () => {
    const cls = (pct) => /<progress class="([^"]+)"/.exec(v1({ ...WIN, used_pct: pct }))[1];
    expect(cls(79.9)).toBe('progress progress-primary mt-1 w-full');
    expect(cls(80)).toBe('progress progress-warning mt-1 w-full');
    expect(cls(94.9)).toBe('progress progress-warning mt-1 w-full');
    expect(cls(95)).toBe('progress progress-error mt-1 w-full');
    expect(cls(100)).toBe('progress progress-error mt-1 w-full');
  });

  test('an unknown usage draws NO bar; a real zero still does', () => {
    for (const bad of [null, undefined, NaN]) {
      const card = v1({ ...WIN, used_pct: bad });
      expect(card).not.toContain('usage-bar');
      expect(card).not.toContain('本窗口已用');
    }
    const zero = v1({ ...WIN, used_pct: 0 });
    expect(zero).toContain('<progress class="progress progress-primary mt-1 w-full" value="0.0" max="100" aria-valuenow="0.0"></progress>');
    expect(visible(zero)).toContain('0.0%');
  });

  test('a no-number card has no basis window, so no bar — and no invented 0%', () => {
    const card = renderAccountCard(
      { pin: 't/acc-2', status: 'not_estimable', quota_month: null, quota_month_low: null,
        quota_month_high: null, reasons: ['amount_window'], confidence: 'none',
        reference_only: true, source_mult: null, basis_window: null },
      [], [], {}, null, OPTS,
    );
    expect(card).not.toContain('usage-bar');
    expect(card).not.toContain('本窗口已用');
  });

  test('v2: current_used_pct / resets_at come straight off the account', () => {
    const acc = {
      pin: 't/acc-1', status: 'ok', window: 'Month', multiplier: 1,
      quota_month: 1e8, quota_month_low: 9.9e7, quota_month_high: 1.01e8,
      reasons: [], sample_note: null, intervals: 3,
      current_used_pct: 42.1, resets_at: '2027-01-01T00:00:00Z',
      models: [{ model: 'k3.1-pro', quota_month: 1e8, share_pct: 100, low: 9.9e7, high: 1.01e8 }],
      intervals_detail: [],
    };
    const card = renderV2Card(acc, OPTS);
    expect(card).toContain('value="42.1" max="100" aria-valuenow="42.1"');
    expect(visible(card)).toContain('重置于 2027年1月1日');
    const bare = renderV2Card({ ...acc, current_used_pct: null, resets_at: null }, OPTS);
    expect(bare).not.toContain('usage-bar');
  });

  test('every numbered golden card carries exactly one bar', () => {
    for (const m of numbered) {
      const card = cardOf(PAGE, m.pin);
      expect(card.match(/usage-bar/g).length).toBe(1);
    }
  });
});

describe('A-22 ③ — layer 1 is the conclusion, layer 2 keeps the long sentence', () => {
  test('the layer-1 sentence is gone from layer 1 and intact at the top of layer 2', () => {
    for (const m of numbered) {
      const card = cardOf(PAGE, m.pin);
      const one = layer1(card);
      const two = layer2(card);
      // layer 1: name, badge, kind, number, band, bar — no paragraph of prose
      expect(one).not.toContain('why-summary');
      expect(one).not.toMatch(/<p[ >]/);
      // layer 2 opens with a sentence, then the fact cells
      expect(two).toContain('<p class="why-summary text-sm">');
      expect(two).toContain('why-fact');
      const summary = visible(/<p class="why-summary[^"]*">([\s\S]*?)<\/p>/.exec(two)[1]);
      expect(summary.length).toBeGreaterThan(10);
      expect(summary).toMatch(/推算|额度/);
    }
  });

  test('the fact cells are labelled, in the same order on every card', () => {
    const labels = (pin) => [...layer2(cardOf(PAGE, pin)).matchAll(/class="sub">([^<]*)<\/div>/g)]
      .map((m) => m[1]);
    for (const m of numbered) {
      const got = labels(m.pin);
      expect(got).toContain('用量');
      expect(got).toContain('窗口');
      expect(got).toContain('可靠性');
      // the order is 用量 → 窗口 → 可靠性 (usage first: it is what the bar shows)
      expect(got.indexOf('用量')).toBeLessThan(got.indexOf('窗口'));
      expect(got.indexOf('窗口')).toBeLessThan(got.indexOf('可靠性'));
    }
  });
});

describe('A-22 ⑤ — the summary grid carries the report aggregates, no second table', () => {
  /** A v1 account with real detail rows, so every cell has a value. */
  function withDetail() {
    const monthly = {
      pin: 't/acc-1', status: 'ok', quota_month: 5e8, quota_month_low: 4.9e8,
      quota_month_high: 5.1e8, reasons: [], basis_window: '7 days', source_mult: 5,
      interval: { n: 2, sum_delta: 0.07, sum_tokens: 2_000_000 },
      intervals_detail: [
        { from: '2026-12-08T00:00:00Z', to: '2026-12-08T01:00:00Z', duration_s: 3600,
          old_pct: 1, new_pct: 4, model: 'k3.1-pro', tokens: 1_000_000 },
        { from: '2026-12-08T01:00:00Z', to: '2026-12-08T02:00:00Z', duration_s: 3600,
          old_pct: 4, new_pct: 8, model: 'k3.1-pro', tokens: 1_000_000 },
      ],
    };
    return { monthly, card: renderAccountCard(monthly, [], [], {}, null, OPTS) };
  }

  test('all four cells equal the fields they claim to show', () => {
    const { monthly, card } = withDetail();
    const text = visible(card.slice(0, card.indexOf('</details>')));
    expect(text).toContain(`区间段数 ${monthly.intervals_detail.length} 段`);
    expect(text).toContain(`额度变化合计 ${Number((monthly.interval.sum_delta * 100).toFixed(3))} 个百分点`);
    expect(text).toContain(`Token 合计 ${monthly.interval.sum_tokens.toLocaleString('en-US')}`);
    expect(text).toContain(`推算月额度 ${monthly.quota_month.toLocaleString('en-US')}`);
    expect(text).toContain(`（= 7 天额度 × ${monthly.source_mult}）`);
  });

  test('the 20-row window still says how many exist, in the same cell', () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({
      from: `2026-12-08T00:${String(i).padStart(2, '0')}:00Z`,
      to: `2026-12-08T00:${String(i).padStart(2, '0')}:30Z`,
      duration_s: 1800, old_pct: i, new_pct: i + 1, model: 'k3.1-pro', tokens: 1000,
    }));
    const monthly = {
      pin: 't/acc-1', status: 'ok', quota_month: 5e8, quota_month_low: 4.9e8,
      quota_month_high: 5.1e8, reasons: [], basis_window: 'Month', source_mult: 1,
      interval: { n: 25, sum_delta: 0.25, sum_tokens: 25000 }, intervals_detail: rows,
    };
    const card = renderAccountCard(monthly, [], [], {}, null, OPTS);
    expect(visible(card)).toContain('区间段数 25 段 显示最近 20 段');
    const body = card.match(/<table class="table table-sm table-zebra detail-table[\s\S]*?<\/table>/)[0];
    expect((body.match(/<tr>/g) || []).length).toBe(21); // 20 rows + the header row
  });

  test('the old totals row is gone: one detail table, no tfoot, no 合计 row', () => {
    const { card } = withDetail();
    const fold = card.slice(card.indexOf('<details'));
    expect(fold).toContain('summary-grid');
    expect(fold).not.toContain('<tfoot');
    expect(fold).not.toContain('合计</th>');
    // exactly one table here (the account×model table only exists with models)
    expect(fold.match(/<table/g).length).toBe(1);
    // the detail table is 5 columns, as A-19 ⑬ fixed it
    const detail = fold.match(/<table class="table table-sm table-zebra detail-table[\s\S]*?<\/table>/)[0];
    expect((detail.match(/<th[ >]/g) || []).length).toBe(5);
  });

  test('a card with no multiplier states the number without inventing a factor', () => {
    const monthly = {
      pin: 't/acc-1', status: 'ok', quota_month: 5e8, quota_month_low: 4.9e8,
      quota_month_high: 5.1e8, reasons: [], basis_window: 'Month', source_mult: null,
      interval: { n: 1, sum_delta: 0.01, sum_tokens: 1000 },
      intervals_detail: [{ from: '2026-12-08T00:00:00Z', to: '2026-12-08T01:00:00Z',
        duration_s: 3600, old_pct: 1, new_pct: 2, model: 'm', tokens: 1000 }],
    };
    const card = renderAccountCard(monthly, [], [], {}, null, OPTS);
    expect(visible(card)).toContain('推算月额度 500,000,000');
    expect(card).not.toMatch(/（= [^）]*额度 × [0-9.]+）/);
  });
});

describe('A-22 ④ — structural no-number accounts are compact rows', () => {
  const from = PAGE.indexOf('id="no-number"');
  const section = PAGE.slice(from, PAGE.indexOf('</section>', from));

  test('one list, one counter, no fold and no bar', () => {
    expect(from).toBeGreaterThan(-1);
    expect(section).toContain(`暂无数字 · ${structural.length} 个账号`);
    expect((section.match(/class="no-number-row/g) || []).length).toBe(structural.length);
    expect(section).not.toContain('<details');
    expect(section).not.toContain('acct-toggle');
    expect(section).not.toContain('usage-bar');
  });

  test('each row names the account and its reason, in plain Chinese', () => {
    for (const m of structural) {
      const row = noNumberRow(PAGE, m.pin);
      expect(row).not.toBe('');
      expect(row).toContain('acct-name');
      expect(visible(row)).toContain(m.pin);
      // the reason is a phrase, not a code: no snake_case anywhere in the row
      expect(visible(row)).not.toMatch(/[a-z]+_[a-z]+/);
      expect(visible(row)).not.toContain('—');
    }
    // the worked example, verbatim. (vendor-e/acc-1 used to be the second
    // one; since A-23 ⑫ it renders a credit card on its main window alone —
    // the next test pins the entry-bearing shape instead.)
    expect(visible(noNumberRow(PAGE, 'vendor-c/acc-1'))).toContain('没有额度窗口');
  });

  test('A-23 supersedes the vendor-e row: with a credits entry it is a card', () => {
    // Since A-23 ⑫ the golden PAGE above (no credits block at all) already
    // renders vendor-e from its main window alone. Give the same report the
    // credits entry the store-backed report carries and the account must
    // still render as the credit card — not disappear, not stay a row.
    const report = structuredClone(golden);
    report.credits = {
      entries: [{
        pin: 'vendor-e/acc-1', model: 'deepseek-v4.1-flash', status: 'low_sample',
        tokens_per_credit: null, p50: 12_500, min: 131, max: 734_935, samples: 3239,
        cv: 2.59, limit: 3000, quota_month_tokens: null, window: 'Total credits', note: '',
      }],
      diagnostics: [],
    };
    const html = renderReport({ report, caveats: [] }, OPTS);
    expect(noNumberRow(html, 'vendor-e/acc-1')).toBe('');
    expect(html).toContain('id="credit-vendor-e-acc-1"');
    expect(visible(html)).toContain('按量积分');
  });

  test('the numbered cards are NOT in that list, and never will be twice', () => {
    for (const m of numbered) {
      expect(noNumberRow(PAGE, m.pin)).toBe('');
    }
  });
});

describe('A-22 — the v2 estimator carries the two additive fields', () => {
  const PIN = golden.monthly.find((m) => m.status === 'ok' && /vendor-a/.test(m.pin)).pin;
  const WINDOW = 'Month';
  const T0 = Date.parse('2026-12-08T02:00:00Z');
  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
  const RESET = '2027-01-01T00:00:00Z';

  /** `lefts` are the REMAINING percentages, oldest first, one per 30 min. */
  function snapshotWith(lefts, resets = []) {
    const points = lefts.map((left, i) => ({
      at: iso(T0 + i * 30 * 60e3), left, source: 'live',
      resets_at: resets[i] === undefined ? RESET : resets[i],
      start_source: 'vendor_deduced',
    }));
    const rows = lefts.map((_l, i) => ({
      t: iso(T0 + i * 30 * 60e3 + 15 * 60e3), pin: PIN, model: 'k3.1-pro',
      in: 50, out: 50, cache_read: 0, cache_write: 0, status: 200,
    }));
    return {
      collected_at: iso(T0 + lefts.length * 30 * 60e3),
      rows,
      history: [{ pin: PIN, lines: [{ name: WINDOW, points }] }],
    };
  }

  const report = {
    windows: [{ pin: PIN, name: WINDOW, month_mult: 1, month_quota_excluded: null }],
    monthly: [],
  };
  const run = (snap) => estimateV2(snap, report,
    { startUs: (T0 - 1000) * 1000, intervalSeconds: 65 }).accounts[0];

  test('the newest point decides the used percentage', () => {
    expect(run(snapshotWith([60, 57.9])).current_used_pct).toBe(42.1);
    // the LAST point, not the first: reverse the order and the number follows
    expect(run(snapshotWith([57.9, 60])).current_used_pct).toBe(40);
  });

  test('a series with no reset stamp reports null, never a guess', () => {
    expect(run(snapshotWith([60, 57.9], [null, null])).resets_at).toBeNull();
  });

  test('the newest reset stamp that exists is the one reported', () => {
    // fmtTs is the report's own microsecond format — the page prints the day
    expect(run(snapshotWith([60, 57.9], [null, RESET])).resets_at).toBe('2027-01-01T00:00:00.000000Z');
  });

  test('every skeleton account carries the fields as null, not as 0', () => {
    // an account that exists but has no live point: a skeleton, not a number
    const acc = estimateV2({
      collected_at: iso(T0),
      rows: [{ t: iso(T0), pin: PIN, model: 'k3.1-pro', in: 10, out: 10, cache_read: 0,
        cache_write: 0, status: 200 }],
      history: [],
    }, { windows: [{ pin: PIN, name: WINDOW, month_mult: 1, month_quota_excluded: null }],
      monthly: [] }, { startUs: (T0 - 1000) * 1000, intervalSeconds: 65 }).accounts[0];
    expect('current_used_pct' in acc).toBe(true);
    expect('resets_at' in acc).toBe(true);
    expect(acc.current_used_pct).toBeNull();
    expect(acc.resets_at).toBeNull();
  });
});
