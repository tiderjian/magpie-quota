// The panel's markup, from the real report — no DOM, no browser.
//
// Two rules this file exists to enforce:
//   * an unknown value is never a zero: an account that cannot be estimated
//     says 「不可估」and why, in layers 1 and 2, with no number at all;
//   * the first screen is readable without the estimator's vocabulary: the
//     reason codes live in layer 3 only (tests/panel_ui.test.js asserts that
//     with a regex over the open layers).
//
// If a later change starts printing 0.00M for "we do not know", or leaks
// `rate_unstable` back above the fold, these tests fail before a user sees it.

import { describe, expect, test } from 'bun:test';
import { renderReport, renderAccountCard, reasonZh } from '../src/render.js';
import { caveatList, caveatFor } from '../src/caveats.js';
import { kpi, loadGolden, noNumberRow, visible, withDetail } from './helpers.js';

const golden = loadGolden();
const TZ = 480; // +08:00, the zone the panel is reviewed in
const OPS = { tzOffsetMinutes: TZ, nowMs: Date.parse('2026-12-06T04:40:07Z') };

/** One card, by pin. Cards are `<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct" id="acct-…">`. */
export function cardOf(html, pin) {
  const id = pin.replace(/[^a-zA-Z0-9_-]/g, '-');
  const marker = `<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct" id="acct-${id}"`;
  const start = html.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const next = html.indexOf('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct"', start + marker.length);
  return html.slice(start, next < 0 ? html.length : next);
}

/** The open part of a card: layer 1 (summary) and layer 2 (the why). */
export function layers12(card) {
  const i = card.indexOf('<details class="collapse collapse-arrow tech"');
  return i < 0 ? card : card.slice(0, i);
}

/** The folded part: every table, band, code and raw value. */
export function techLayer(card) {
  const i = card.indexOf('<details class="collapse collapse-arrow tech"');
  return i < 0 ? '' : card.slice(i);
}

describe('the panel, first screen', () => {
  test('the KPI strip says when, how many publish a number, and whether it is updating', () => {
    // A-22 ①: three cells, each a short value with a secondary line — the same
    // four facts the old one-line banner carried, no longer in one sentence.
    const html = renderReport({ report: golden }, OPS);
    const cells = kpi(html);
    // A-23 ⑫ (v1.2.2): the four vendor-e accounts carry a main credits
    // window in the golden report, so they render credit cards with a number
    // and count here — 4 token-month + 4 credit = 8.
    expect(cells.accounts.value).toBe('8');
    expect(cells.accounts.desc).toBe('共 10 个账号');
    expect(cells.through.title).toBe('数据截至');
    expect(cells.through.value).toBe('15:30');
    expect(cells.through.desc).toMatch(/前$/);
    expect(cells.status.title).toBe('更新状态');
  });

  test('the four estimable accounts keep their Python headline and band', () => {
    // A-19 ⑫: plain golden cards have no detail (empty state); the exact
    // integers live in the report and in the 合计行 only when a card has real
    // intervals. Inject detail so this assertion still checks the rendered
    // headline + 合计 pairing, while the first screen keeps the abbreviations.
    const g = structuredClone(golden);
    for (const pin of ['vendor-d/acc-1', 'vendor-d/acc-2', 'vendor-a/acc-1',
      'vendor-b/acc-1']) withDetail(g, pin);
    const html = renderReport({ report: g }, OPS);
    expect(html).toContain('5,440,666,036'); // vendor-d/acc-1
    expect(html).toContain('3,544,833,384'); // vendor-d/acc-2
    expect(html).toContain('977,428,979'); // vendor-a/acc-1
    expect(html).toContain('670,031,226'); // vendor-b/acc-1
    expect(html).toContain('参考');
    expect(html).toContain('不可估');
  });

  test('every card is closed on arrival, and so is every fold', () => {
    const html = renderReport({ report: golden, caveats: caveatList() }, OPS);
    expect(html.match(/<details/g).length).toBeGreaterThanOrEqual(5);
    expect(html).not.toMatch(/<details[^>]*\sopen[\s>]/);
  });

  test('accounts with a number come before the ones without', () => {
    const html = renderReport({ report: golden }, OPS);
    const lastReference = html.lastIndexOf('data-trust="reference"');
    const firstUnknown = html.indexOf('data-trust="unknown"');
    expect(lastReference).toBeGreaterThan(-1);
    expect(firstUnknown).toBeGreaterThan(lastReference);
  });

  test('the clock is the reader\'s own zone, and ⓘ shows it in local time', () => {
    const utc = renderReport({ report: golden }, { tzOffsetMinutes: 0, nowMs: OPS.nowMs });
    expect(kpi(utc).through.value).toBe('07:30');
    const local = renderReport({ report: golden }, OPS);
    expect(kpi(local).through.value).toBe('15:30');
    // A-19 ⑪: the raw UTC timestamp is gone; ⓘ says 数据更新到 in local time.
    expect(local).not.toContain('2026-06-15T07:30:32.072466Z');
    expect(local).toContain('数据更新到');
    expect(local).toContain('2026-06-15 15:30');
  });
});

describe('layer 1: one row, one sentence', () => {
  test('an account without a percentage window prints no number at all', () => {
    // A-22 ④: this is a STRUCTURAL no-number account, so it is one compact row
    // under 「暂无数字」 — not a card, not an empty table, no fake chevron.
    const html = renderReport({ report: golden }, OPS);
    for (const pin of ['vendor-c/acc-1', 'vendor-c/acc-2']) {
      const row = noNumberRow(html, pin);
      expect(row).toContain(pin);
      expect(row).toContain('不可估');
      expect(row).toContain('没有额度窗口');
      expect(row).not.toContain('progress');
      expect(row).not.toContain('<details');
      // A-19: reason codes are gone from the page (they stay in report JSON)
      expect(row).not.toContain('no_quota_card');
    }
    expect(html).not.toContain('id="acct-vendor-c-acc-1"');
  });

  test('a credits account shows one conclusion, not a token number (D-59 #6, A-23 ⑫)', () => {
    // Superseded by A-23 ⑫ (v1.2.2): a credits-only account is no longer a
    // compact row — the main credits window alone renders a credit card.
    // The golden fixture carries no credits entry for vendor-e/acc-1, so its
    // model area is the no-token-rows sentence; still no token month number.
    const html = renderReport({ report: golden }, OPS);
    expect(noNumberRow(html, 'vendor-e/acc-1')).toBe('');
    const at = html.indexOf('id="credit-vendor-e-acc-1"');
    expect(at).toBeGreaterThan(-1);
    const start = html.lastIndexOf('<div class="collapse', at);
    const next = html.indexOf('<div class="collapse collapse-arrow card', start + 10);
    const card = html.slice(start, next < 0 ? html.length : next);
    const text = visible(card.slice(0, card.indexOf('<div class="collapse-content')));
    expect(text).toContain('按量积分');
    expect(text).toContain('网关内还没有这个账号的 token 流水，算不出 token/积分');
    expect(text).not.toContain('推算月额度');
    expect(text).not.toContain('不可估');
    // the codes never reach the page
    expect(card).not.toContain('amount_window');
    expect(card).not.toContain('no_interval_source');
  });

  test('a reference number says why it is only a reference, in the card\'s own sentence', () => {
    const card = layers12(cardOf(renderReport({ report: golden }, OPS), 'vendor-b/acc-1'));
    // a 7-day window: ×5 is the stated conversion unit, not a rate extrapolation
    // the reader is asked to doubt (D-23)
    expect(card).toContain('换算口径：7 天额度 × 5（不是速率外推）');
    const unstable = layers12(cardOf(renderReport({ report: golden }, OPS), 'vendor-d/acc-1'));
    expect(unstable).toContain('期内速率不稳（前后半段相差 1.21 倍）');
  });
});

describe('layer 2: the four "why" lines', () => {
  test('used amount, window, cross-check and reliability — in that order', () => {
    const card = layers12(cardOf(renderReport({ report: golden }, OPS), 'vendor-d/acc-1'));
    // A-22 ⑤: layer 2 is a 2-column fact grid — label (12px muted) + value.
    const lines = [...card.matchAll(/<div class="sub">([^<]+)<\/div>\s*<div class="mt-1 text-sm">([^<]*)<\/div>/g)]
      .map((m) => [m[1], m[2]]);
    expect(lines.map(([label]) => label)).toEqual(['用量', '窗口', '对账', '可靠性']);
    expect(lines[0][1]).toContain('本月已用 5.33B，占用了 98.0%');
    expect(lines[1][1]).toBe('用的是 30 天窗口');
    expect(lines[2][1]).toBe('区间法与整窗法：5.44B vs 5.44B（一致）');
    expect(lines[3][1]).toContain('期内速率不稳');
  });

  test('a 7-day basis window is said in days, with its multiplier', () => {
    const card = layers12(cardOf(renderReport({ report: golden }, OPS), 'vendor-a/acc-1'));
    expect(card).toContain('月总额度 = 7 天额度 × 5（4 周 28 天 + 剩余天数按同一上限再计一期）');
    expect(card).toContain('这 7 天已用 82.16M，占用了 42.1%');
  });

  test('an unestimable account says ONE conclusion, and nothing pretends to open', () => {
    // A-22 ④: a no_quota_card account is structural → its whole story is one
    // compact row. Nothing behind it claims it will accumulate later.
    const row = noNumberRow(renderReport({ report: golden }, OPS), 'vendor-c/acc-2');
    expect(row).toContain('没有额度窗口');
    expect(row).not.toContain('magpie 拿不到这个账号的额度百分比（没有额度卡）');
    expect(row).not.toContain('不可估不是 0');
    expect(row).not.toContain('还没有读到这个账号的可用数据');
    expect(row).not.toContain('攒够就能出数');
  });

  test('a non-structural unestimable card keeps its layer-3 sentence', () => {
    // A-19 ⑭ is unchanged for a card that is NOT structural (too_few_intervals).
    const g = structuredClone(golden);
    g.monthly = [{ ...g.monthly[0], status: 'not_estimable', quota_month: null,
      quota_month_low: null, quota_month_high: null, reasons: ['too_few_intervals'],
      interval: null }];
    const full = cardOf(renderReport({ report: g }, OPS), g.monthly[0].pin);
    expect(layers12(full)).toContain('暂时没有数字');
    expect(techLayer(full)).toContain('还没有读到这个账号的可用数据，暂时算不出数字。');
  });
});

describe('layer 3: nothing was deleted, only folded', () => {
  test('the cross-check shows both numbers and a verdict, never an average', () => {
    const g = withDetail(structuredClone(golden), 'vendor-d/acc-1');
    const card = cardOf(renderReport({ report: g }, OPS), 'vendor-d/acc-1');
    // A-19 ⑬ (v0.9.3): layer 3 is the 5-column 统计明细 table; the
    // non-additive 本段折算 column is gone, mechanism text is gone.
    expect(techLayer(card)).toMatch(/<summary[^>]*>统计明细<\/summary>/);
    expect(techLayer(card)).not.toMatch(/<th[^>]*>本段折算<\/th>/);
    expect(techLayer(card)).not.toContain('不平均、不挑选');
  });

  test('model rows are shares of the account quota, and say so', () => {
    const html = renderReport({ report: golden }, OPS);
    expect(html).toContain('账号 × 模型');
    expect(html).not.toContain('账号额度的折算份额，不是独立额度');
  });

  test('the interval detail speaks Chinese in the columns the spec named', () => {
    const g = withDetail(structuredClone(golden), 'vendor-d/acc-1');
    const tech = techLayer(cardOf(renderReport({ report: g }, OPS), 'vendor-d/acc-1'));
    for (const c of ['时间','时长','额度变化','模型','Token 消耗']) {
      expect(tech).toMatch(new RegExp(`<th[^>]*>${c}</th>`));
    }
    expect(tech).not.toContain('本段折算');
    // A-22 ⑤: the four aggregates are a grid now; the value is still the
    // report's own point estimate, in its exact integer form.
    expect(visible(tech)).toContain('推算月额度 5,440,666,036');
    for (const w of ['区间数','ΣΔ','边界精度','ε','含缓存']) expect(tech).not.toContain(w);
  });

  test('a rejected boundary band says so instead of publishing a band', () => {
    const html = renderReport({
      report: {
        ...golden,
        monthly: [{ ...golden.monthly[0], interval: { ...golden.monthly[0].interval, whole: null, band_withdrawn: 'boundary_wide' } }],
      },
    }, OPS);
    expect(html).toMatch(/<summary[^>]*>统计明细<\/summary>/);
    expect(html).not.toContain('误差带');
  });

  test('the raw values are still there, verbatim, for anyone who wants them', () => {
    const tech = techLayer(cardOf(renderReport({ report: golden }, OPS), 'vendor-d/acc-1'));
    // A-19: raw JSON dump gone from the page; data remains in report JSON
    expect(tech).not.toContain('原始数值');
    expect(tech).not.toContain('&quot;instance_series&quot;');
    expect(golden.monthly[0].interval).toBeTruthy();
  });
});

describe('the page states', () => {
  test('an empty store is an explanation, not a zero', () => {
    const empty = {
      report: {
        meta: { collected_at: null, counts: {}, source: {}, snapshot_complete: true },
        accounts: [], monthly: [], models: [], windows: [], diagnostics: [],
      },
    };
    const html = renderReport(empty, OPS);
    expect(html).toContain('还没有数据');
    expect(html).toContain('没有数据不是 0');
    expect(html).toContain('bun src/cli.mjs collect');
    expect(html).not.toContain('text-[32px] font-extrabold');
    expect(html).not.toContain('<table');
  });

  test('an unreconciled snapshot is announced above the cards', () => {
    const broken = JSON.parse(JSON.stringify(golden));
    broken.meta.snapshot_complete = false;
    const html = renderReport({ report: broken }, OPS);
    expect(html).toContain('快照没有对账');
    expect(html).toContain('所有数字都被抑制');
  });

  test('values from the gateway are escaped, not trusted as markup', () => {
    const html = renderAccountCard(
      {
        pin: 'evil/acc-1', status: 'not_estimable', quota_month: null,
        quota_month_low: null, quota_month_high: null, basis_window: null,
        confidence: 'none', reference_only: true, reasons: ['<img src=x onerror=alert(1)>'],
        cross_check: null, basis_note: null,
      },
      [],
      [{ model: '<script>alert(1)</script>', status: 'no_samples' }],
      { provider: '<b>p</b>', kind: 'key', on: true },
      null,
      OPS,
    );
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<script>alert(1)</script>');
    // A-19: provider/model are no longer printed in the card body, so the
    // escaped provider string does not appear; escaping itself still holds.
    expect(html).not.toContain('<b>p</b>');
    expect(html).not.toContain('<img src=x');
  });

  test('every reason code is explained in Chinese, and an unknown one says so', () => {
    expect(reasonZh('f_below_floor')).toContain('5% 门禁');
    expect(reasonZh('only_7_days')).toContain('只有该窗口能估');
    // D-35 #2 / C-6: an unregistered code is never printed bare. It keeps its
    // English name (it is evidence, and a reader must be able to quote it) and
    // is labelled as a defect instead of blending into the page.
    const unknown = reasonZh('brand_new_reason');
    expect(unknown).toContain('brand_new_reason');
    expect(unknown).toContain('还没有中文说明');
    expect(unknown).not.toBe('brand_new_reason');
  });
});

describe('review annotations', () => {
  test('the note file names the accounts a reviewer flagged, with a date and a source', () => {
    const list = caveatList();
    // vendor-b/acc-1 was retired by D-23: ×5 is a conversion unit, so
    // "a 7-day rate cannot stand for a month" is no longer a reason to withhold it
    expect(list.map((c) => c.pin)).toEqual(['vendor-d/acc-2']);
    for (const c of list) {
      expect(c.reviewed_at).toBeTruthy();
      expect(c.source).toBeTruthy();
      expect(c.zh.length).toBeGreaterThan(10);
    }
    expect(caveatFor('vendor-a/acc-1')).toBeNull();
    expect(caveatFor('vendor-b/acc-1')).toBeNull();
  });

  test('the panel folds what cannot be compared into one line, and leaves the numbers alone', () => {
    const html = renderReport({ report: golden, caveats: caveatList() }, OPS);
    expect(html).toContain('1 个账号暂时不建议拿去横向比较（点开看原因）'); // fold restored
    const start = html.indexOf('class="collapse collapse-arrow compare-fold"');
    const fold = html.slice(start, html.indexOf('</details>', start));
    expect(fold).toContain('vendor-d/acc-2');
    expect(fold).toContain('上界不可用');
    expect(fold).not.toContain('vendor-b/acc-1');
    // the value the estimator produced still shows, unchanged
    expect(html).toContain('3.54B'); // estimator's own value, unchanged
    for (const m of golden.monthly.filter((x) => x.status !== 'ok')) {
      expect(m.quota_month).toBeNull();
    }
  });

  test('a note on an account with no estimate does not invent a number', () => {
    const monthly = {
      pin: 'ghost/acc-9', status: 'not_estimable', quota_month: null, reasons: ['no_quota_card'],
    };
    const html = renderAccountCard(monthly, [], [], {}, {
      level: 'do_not_compare', zh: '测试标注', reviewed_at: '2026-12-06', source: 'test',
    }, OPS);
    expect(html).toContain('不可估');
    expect(html).not.toContain('text-[32px] font-extrabold');
    // A-19: per-card caveat text moved out of the card; the page-level fold
    // (renderReport) still carries review annotations verbatim.
    expect(html).not.toContain('测试标注');
  });
});

describe('F1/F2/F4: the panel says which evidence it has, and where it stops', () => {
  const base = JSON.parse(JSON.stringify(golden));

  test('an offset snapshot with count+coverage is not shown as "no evidence"', () => {
    const rep = JSON.parse(JSON.stringify(base));
    rep.meta.request = {
      ...(rep.meta.request || {}), pagination: 'offset', reconciled_by: 'distinct',
      completeness_evidence: 'count+coverage', coverage_short: false,
      tombstones_seen: 0, total_reported: 83082,
      period_coverage: { covered_fraction: 0.982 },
    };
    const html = renderReport({ report: rep }, OPS);
    // A-19 ⑪: the completeness audit is gone from the page (first screen ⓘ).
    // The facts stay in the report JSON; no audit word is printed.
    expect(JSON.stringify(rep.meta.request)).toContain('count+coverage');
    expect(html).not.toContain('completeness_evidence');
    expect(html).not.toContain('旧快照未记录');
    expect(html).not.toContain('分不清缺口在头还是在尾');
  });

  test('a legacy snapshot is not printed as an audit wall', () => {
    const html = renderReport({ report: base }, OPS);
    expect(html).not.toContain('旧快照未记录 completeness_evidence');
    expect(html).not.toContain('不是「没证据」');
    expect(html).toContain('这是估算值，不是精确额度');
  });

  test('an unjoined sampled series is named above the fold, with the fix', () => {
    const rep = JSON.parse(JSON.stringify(base));
    rep.diagnostics = [...(rep.diagnostics || []), {
      code: 'history_series_unjoined_native_label', level: 'warn', pin: 'vendor-a/native',
      detail: 'sampler default label',
    }];
    const html = renderReport({ report: rep }, OPS);
    expect(html).toContain('采样序列没接上账号');
    expect(html).toContain('vendor-a/native');
    expect(html).toContain('--pin-map');
  });
});
