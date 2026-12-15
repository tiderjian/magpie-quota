// D-59 #6 / A-14 (v0.5.9): the display-only guard, tightened.
//
// 0.5.8's guard scanned ONLY 「有数字」 v2 cards. The 0.5.8 screenshot review
// found that 「积累中」/「不可估/没有额度窗口」 cards still carried the gate
// mechanism on their first screen (「1 个有效区间且占用大于 0 就出数」「不拿旧
// 数据顶」). D-59 #6 rules: a no-number card's first screen is ONE conclusion,
// and every mechanism word belongs behind the layer-3 fold.
//
// So this fixture renders a REAL-SHAPED report with all three card types at
// once:
//   1. 有数字   — a v2 small-interval card (vendor-a/acc-1, low_sample badge on)
//   2. 积累中   — an epoch-accumulating v1 card (vendor-b/acc-1)
//   3. 不可估/没有额度窗口 — a no-quota-card v1 card (vendor-c/acc-1)
// and scans the open layers (1+2) of EVERY card as plain text. The mechanism
// must be absent from all of them and present in layer 3 of the right ones.
// A negative control (D-38) puts the old 0.5.8 no-number wording back and
// asserts the very same scan goes RED — the guard is not vacuous.

import { describe, expect, test } from 'bun:test';
import { renderReport } from '../src/render.js';
import { humanTokens } from '../src/time.js';
import { kpi, noNumberRow, visible } from './helpers.js';

const T1 = '2026-12-08T03:00:00Z';
const OPS = { tzOffsetMinutes: 0, nowMs: Date.parse(T1) };
const QUOTA = 5_825_302_943;

/** A v2 account that publishes a number, in `report.v2.accounts[]` shape. */
function v2Account(pin, model, lowSample) {
  return {
    pin, window: '7 days', multiplier: 5, intervals: 1, sum_delta: 0.13,
    sum_tokens: 1_300_000, quota_month: QUOTA, low_sample: lowSample,
    // A-19 ⑫: a v2 card only renders the (unchanged) 6-column 明细 table when
    // it carries real intervals; this fixture publishes a number, so give it
    // one priced interval matching sum_delta / sum_tokens.
    intervals_detail: [{
      t0: '2026-12-07T02:00:00Z', t1: '2026-12-07T03:00:00Z',
      old_pct: 1, new_pct: 14, delta_pct: 13, model, tokens: 1_300_000,
      folded: QUOTA, span_seconds: 3600,
    }],
    sample_note: lowSample
      ? '样本少、仅参考：只用 1 个有效区间，ΣΔ=13 个百分点' : null,
    status: 'ok', reasons: [],
    sources: { live: 3, poll: 0, vendor_history: 0 },
    dropped: { mixed_model: 0 },
    models: [{
      model, tokens: 1_300_000, sum_delta: 0.13, intervals: 1, share_pct: 100,
      quota_month: QUOTA, low_sample: lowSample, withdrawn_for_exceeding_account: false,
    }],
  };
}

/** A v1 account inside a young epoch: no number, still accumulating. */
function accumulatingOf(pin) {
  return {
    pin, status: 'accumulating', quota_month: null, quota_month_low: null,
    quota_month_high: null, reasons: ['epoch_accumulating'], confidence: 'none',
    reference_only: true, source_mult: null, basis_window: null,
    epoch: {
      start: T1, age_seconds: 600, intervals: 0, points: 0, ready: false,
      accounts: 3, accounts_accumulating: 1, accounts_refused: 1, accounts_ready: 1,
    },
  };
}

/** A v1 account with no quota window at all: structurally unestimable. */
function noQuotaOf(pin) {
  return {
    pin, status: 'not_estimable', quota_month: null, quota_month_low: null,
    quota_month_high: null, reasons: ['no_quota_card'], confidence: 'none',
    reference_only: true, source_mult: null, basis_window: null,
  };
}

/**
 * One real-shaped report carrying all three card types. The vendor-a pin has a v2
 * number (its v1 entry is a null placeholder, swapped out at render time); the
 * other two pins keep their v1 no-number cards. Sustained-live sampling.
 */
function realShaped() {
  const v2 = v2Account('vendor-a/acc-1', 'k3.1-pro', true);
  return {
    report: {
      meta: {
        collected_at: T1, counts: { accounts: 3, accounts_estimable: 0 },
        snapshot_complete: true,
        runtime: { sampling: {
          sustained_live: true, live_mode: 'sustained', interval_seconds: 65,
          live_reads_today: 1329, degraded: false,
        } },
      },
      accounts: [
        { pin: 'vendor-a/acc-1', provider: 'vendor-a', kind: 'key', on: true },
        { pin: 'vendor-b/acc-1', provider: 'vendor-b', kind: 'key', on: true },
        { pin: 'vendor-c/acc-1', provider: 'vendor-c', kind: 'key', on: true },
      ],
      windows: [], models: [], diagnostics: [],
      monthly: [
        noQuotaOf('vendor-a/acc-1'), // null placeholder → replaced by the v2 card
        accumulatingOf('vendor-b/acc-1'),
        noQuotaOf('vendor-c/acc-1'),
      ],
      v2: {
        method: 'v2-cumulative-live', gate: { intervals: 1, sum_delta_gt: 0 },
        basis: 'tokens_total', interval_seconds: 65, accounts: [v2],
        source_excluded_totals: {}, ready: true,
      },
    },
    caveats: [],
  };
}

const strip = (html) => html
  .replace(/<[^>]+>/g, ' ')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/\s+/g, ' ').trim();

/**
 * Each card's open part — layers 1 and 2 — up to the layer-3 fold. Handles both
 * card shapes: the v2 card (`acct v2-card`) and the v1 card (`card acct`). Both
 * close their open layers with the same `<details class="collapse collapse-arrow tech" ...>` fold.
 */
function openLayers(html) {
  const out = [];
  let from = 0;
  for (;;) {
    const a = html.indexOf('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct v2-card"', from);
    const b = html.indexOf('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct"', from);
    const at = a < 0 ? b : b < 0 ? a : Math.min(a, b);
    if (at < 0) break;
    const tech = html.indexOf('<details class="collapse collapse-arrow tech"', at);
    out.push(html.slice(at, tech < 0 ? html.length : tech));
    from = at + 10;
  }
  return out;
}

/** A v2 card's full markup, balanced from its <div> to its matching close. */
function v2Card(html, pin) {
  const key = pin.replace(/[^a-zA-Z0-9_-]/g, '-');
  const start = html.lastIndexOf('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct v2-card"', html.indexOf(`id="v2-${key}"`));
  expect(start).toBeGreaterThan(-1);
  const re = /<div\b|<\/div>/g;
  let depth = 0;
  let m;
  re.lastIndex = start;
  while ((m = re.exec(html)) !== null) {
    if (m[0] !== '</div>') depth += 1;
    else { depth -= 1; if (depth === 0) return html.slice(start, re.lastIndex); }
  }
  return html.slice(start);
}

/** The folded (layer 3) part of the card whose open text contains `pin`. */
function techOf(html, pin) {
  const key = pin.replace(/[^a-zA-Z0-9_-]/g, '-');
  const at = html.indexOf(`id="v2-${key}"`);
  const at2 = html.indexOf(`id="acct-${key}"`);
  const found = at < 0 ? at2 : at2 < 0 ? at : Math.min(at, at2);
  expect(found).toBeGreaterThan(-1);
  const tech = html.indexOf('<details class="collapse collapse-arrow tech"', found);
  expect(tech).toBeGreaterThan(-1);
  return html.slice(tech);
}

// Every mechanism word the SPEC A-14 test names, plus the no-number gate words
// that D-59 #6 added (the 0.5.8 screenshot bug). All must stay above the fold.
const BANNED = [
  'ΣT', '累计法', 'source=live', '缓存', '供应商历史',
  '个有效区间', 'ΣΔ', 'magpie 的缓存下限',
  '就出数', '不拿旧数据', '占用大于 0', '占用还不是正数',
  '有效区间', '占用合计',
];

/** The banned words that leaked into a piece of text. */
function bannedHits(text) {
  return BANNED.filter((w) => text.includes(w));
}

/** A-22 ①: the first screen is a three-cell KPI strip, read cell by cell. */
function banner(html) {
  return kpi(html);
}

describe('D-59 #6 / A-14: all three card types show conclusions only on layers 1/2', () => {
  const html = renderReport(realShaped(), OPS);
  const cards = openLayers(html).map(strip);
  // the panel sorts cards by pin, so find each type by what it contains
  const numbered = cards.find((t) => t.includes(humanTokens(QUOTA)));
  // A-19 ⑫: the accumulating card now says only 「积累中」 (one notice);
  // 「还在积累」 was removed as a duplicate.
  const accumulating = cards.find((t) => t.includes('vendor-b/acc-1'));
  // A-22 ④: the no_quota_card account is a compact row now, not a card
  const unestimable = strip(noNumberRow(html, 'vendor-c/acc-1'));

  test('the fixture really carries 有数字 / 积累中 cards and one 不可估 row', () => {
    expect(cards.length).toBe(2);
    expect(numbered).toContain('vendor-a/acc-1');               // 有数字
    expect(accumulating).toContain('vendor-b/acc-1');   // 积累中
    expect(accumulating).toContain('积累中');
    expect(unestimable).toContain('不可估');                // 不可估/没有额度窗口
  });

  test('no banned mechanism word appears in ANY card open layers', () => {
    for (const text of cards) expect(bannedHits(text)).toEqual([]);
  });

  test('each no-number card first screen is ONE short conclusion', () => {
    // A-19 ⑫: the accumulating card carries exactly one accumulation notice.
    expect(accumulating).toContain('积累中');
    expect(accumulating).not.toContain('还在积累，暂时给不出数字');
    expect(accumulating).not.toContain('数据还在积累，攒够就能出数');
    expect(unestimable).toContain('没有额度窗口');
    // and neither drags the gate / old-data wording onto the first screen
    expect(accumulating).not.toContain('不拿旧数据');
    expect(accumulating).not.toContain('就出数');
    expect(unestimable).not.toContain('就出数');
  });

  test('the honesty badge 样本少、仅参考 survives on the numbered card', () => {
    expect(numbered).toContain('样本少、仅参考');
    expect(numbered).toContain('k3.1-pro');
  });

  test('A-19: the v2 numbered card layer 3 is a 统计明细 table, no mechanism text', () => {
    // Scope to the v2 card only (balanced <details> walk); the following v1
    // cards and the ⓘ/footer are a DIFFERENT frozen fold that A-14 protects.
    const numbered = v2Card(html, 'vendor-a/acc-1');
    expect(numbered).toContain('统计明细');
    expect(numbered).not.toContain('本段折算'); // A-19 ⑬ v0.9.3: 5-column table
    // A-22 ⑤: the aggregate is a 4-cell grid; the value keeps its name.
    expect(visible(numbered)).toContain('推算月额度');
    // A-19 ④: all the old mechanism words are gone from the v2 card's layer 3
    for (const w of ['ΣT', '累计法', 'source=live', '个有效区间', 'ΣΔ', '供应商历史']) {
      expect(numbered).not.toContain(w);
    }
    // A-14: the v1 no-number cards' layer 3 is a DIFFERENT (frozen) fold — it
    // still carries its own audit text; this clause does not touch those cards.
    // A-19 ⑨: the v1 fold is now the same 统计明细 table, no audit text
    const accumulating = techOf(html, 'vendor-b/acc-1');
    expect(accumulating).toMatch(/<summary[^>]*>统计明细<\/summary>/);
    expect(accumulating).not.toContain('占用还不是正数');
    // A-22 ④ / A-19 ⑭ (v0.9.3): a no_quota_card account is structural — the
    // compact row has no fold at all, so no false 「攒够就能出数」 promise.
    const row = noNumberRow(html, 'vendor-c/acc-1');
    expect(row).not.toContain('还没有读到这个账号的可用数据');
    expect(row).not.toContain('攒够就能出数');
  });

  test('negative control (D-38): the 0.5.8 accumulating wording turns the scan RED', () => {
    // the exact sentence the 0.5.8 screenshot showed on the accumulating card
    const old = '积累中：还没有有效区间，占用还不是正数；1 个有效区间且占用大于 0 就出数，'
      + '现在给不出数字，也不拿旧数据顶。';
    // the old sentence carries the very words D-59 #6 bans on the first screen
    const hitsOld = bannedHits(old);
    expect(hitsOld.length).toBeGreaterThan(4);
    // put it back into a clean open card and re-run the SAME scan
    const tampered = `${accumulating} ${old}`;
    const hits = bannedHits(tampered);
    expect(hits).toContain('有效区间');
    expect(hits).toContain('占用还不是正数');
    expect(hits).toContain('个有效区间');
    expect(hits).toContain('占用大于 0');
    expect(hits).toContain('就出数');
    expect(hits).toContain('不拿旧数据');
    expect(hits.length).toBeGreaterThan(5); // sensitive, not vacuously green
  });

  test('negative control (D-38): numbered-card mechanism also trips the scan', () => {
    const tampered = `${numbered} 1 个有效区间，ΣΔ 13 个百分点；只用直读（source=live）的读数`
      + '；缓存与供应商历史均未参与估算；ΣT/ΣΔ × 5（累计法）。';
    const hits = bannedHits(tampered);
    for (const w of ['个有效区间', 'ΣΔ', 'source=live', '缓存', '供应商历史', 'ΣT', '累计法']) {
      expect(hits).toContain(w);
    }
  });
});

describe('D-59 / A-14: the top banner is self-consistent', () => {
  const html = renderReport(realShaped(), OPS);
  const top = banner(html);

  test('the KPI strip is the four-part conclusion, counting only numbered cards', () => {
    expect(top.through.title).toBe('数据截至');
    expect(top.accounts.value).toBe('1'); // only vendor-a/acc-1 publishes a number
    expect(top.accounts.desc).toBe('共 3 个账号');
    expect(top.status.value).toBe('正在更新');
    expect(top.status.desc).toContain('今日 1329 次');
  });

  test('no mechanism word, and never 「都还不能估」 above a numbered card', () => {
    const text = Object.values(top).map((c) => `${c.title} ${c.value} ${c.desc}`).join(' ');
    for (const w of ['都还不能估', '已累计', '占用>0 即出数', 'magpie 的缓存下限',
      'cache', '个能估', '纪元']) {
      expect(text).not.toContain(w);
    }
  });

  test('negative control (D-38): the old banner wording is caught', () => {
    const old = '数据截至 03:00 · 5 个账号，都还不能估 · 已累计 0 点（1 个有效区间、占用>0 即出数）';
    expect(old).toContain('都还不能估');
    expect(old).toContain('已累计');
    const text = Object.values(top).map((c) => `${c.title} ${c.value} ${c.desc}`).join(' ');
    expect(text).not.toContain('都还不能估');
    expect(text).not.toContain('已累计');
  });
});
