// v0.9.0 (SPEC 167a89c, A-19/D-64) — 第 3 层 becomes 「统计明细」.
//
// The user asked: 「把技术细节的展示删掉 / 改成展示统计的明细数据，不要弄个
// 大量晦涩难懂的技术解析」. Layer 3 of the v2 card is now a per-interval table
// (时间 / 时长 / 额度变化 / 模型 / Token 消耗 / 本段折算) + a 合计 row + the
// account×model table, plus ONE human line for incomplete segments. Every cell
// comes from the estimator's additive `intervals_detail` field — the renderer
// does NO secondary calculation.
//
// This file pins all of A-19's acceptance criteria with REAL estimator output:
//   ② detail rows match `intervals_detail` item by item;
//   ③ 合计行 = the sum of rows (asserted);
//   ④ forbidden-term ZERO HIT in the v2 card (word-by-word from the SPEC list);
//   ⑤ dropped segments = one plain-Chinese line, no English codes;
//   ⑥ 25 intervals -> 20 rows + 「区间段数 25 段，显示最近 20 段」;
//   ⑦ A-14: stripping data-layer="3" is byte-identical to 0.8.5;
//   ⑧ the estimator's pricing numbers are unchanged (additive only).
//
// The two REAL negative controls (tamper source -> re-export -> run tests ->
// capture raw RED) are in tools/nc/run-nc.sh (NC-layer, NC-codes).

import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { estimateV2 } from '../src/estimate-v2.js';
import { renderReport } from '../src/render.js';
import { groupedInt } from '../src/humanize.js';
import { loadGolden, visible } from './helpers.js';

const PIN = 'vendor-a/acc-1';
const RESET = '2027-01-01T00:00:00Z';
const T0 = Date.parse('2026-12-08T00:00:00Z');
const iso = (ms) => new Date(ms).toISOString();

/**
 * A REAL estimate: 60 s cadence, `left` drops one point every 3 samples, so
 * every 3rd transition is a priced interval with a 3-minute span. `count`
 * controls the number of intervals (transition points = count + 1).
 */
function estimateWith(count, { gap = false } = {}) {
  // count priced intervals need count+1 transition points (baseline starts none)
  const lefts = [100];
  for (let k = 1; k <= count + 1; k += 1) {
    lefts.push(100 - k); lefts.push(100 - k); lefts.push(100 - k);
  }
  const points = lefts.map((l, i) => ({
    at: iso(T0 + i * 60e3), left: l, source: 'live',
    resets_at: RESET, start_source: 'vendor_deduced',
  }));
  const rows = [];
  for (let i = 0; i < lefts.length - 1; i += 1) {
    rows.push({ t: iso(T0 + (i + 0.5) * 60e3), pin: PIN, model: 'kimi-k2',
      in: 1000 + i, out: 200, cache_read: 33, cache_write: 0, status: 200 });
  }
  const snap = { collected_at: iso(T0 + lefts.length * 60e3), rows,
    history: [{ pin: PIN, lines: [{ name: 'Month', points }] }] };
  const rep = { windows: [{ pin: PIN, name: 'Month', month_mult: 1,
    month_quota_excluded: null }], monthly: [] };
  const acc = estimateV2(snap, rep,
    { startUs: (T0 - 1000) * 1000, intervalSeconds: 65 }).accounts[0];
  if (gap) acc.dropped = { mixed_model: 0, zero_delta: 0, negative_delta: 0,
    crossed_reset: 0, no_tokens: 0, no_reading: 0, sampling_gap: 2 };
  return acc;
}

/** A renderable report whose only priced account is the given v2 account. */
function reportFor(v2Acc) {
  return {
    meta: { collected_at: iso(T0), counts: { accounts: 1, accounts_estimable: 0 },
      tokens_basis: 'tokens_total', snapshot_complete: true },
    accounts: [{ pin: PIN, provider: 'vendor-a', kind: 'key', on: true }],
    windows: [], models: [], diagnostics: [],
    monthly: [{ pin: PIN, status: 'accumulating', quota_month: null,
      quota_month_low: null, quota_month_high: null, reasons: ['epoch_accumulating'],
      confidence: 'none', reference_only: true, source_mult: null, basis_window: null }],
    v2: { method: 'v2-cumulative-live', gate: { intervals: 1, sum_delta_gt: 0 },
      basis: 'tokens_total', interval_seconds: 65, accounts: [v2Acc],
      source_excluded_totals: {}, ready: v2Acc.status === 'ok' },
  };
}
const OPTS = { tzOffsetMinutes: 480, nowMs: T0 };

/** The v2 card's full markup (balanced <div> walk; the card outer is a div). */
function v2Card(html) {
  const at = html.indexOf('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct v2-card"');
  expect(at).toBeGreaterThan(-1);
  const re = /<div\b|<\/div>/g;
  let depth = 0; let m;
  re.lastIndex = at;
  while ((m = re.exec(html)) !== null) {
    if (m[0] !== '</div>') depth += 1;
    else if (--depth === 0) return html.slice(at, re.lastIndex);
  }
  return html.slice(at);
}

/** Strip balanced `<details data-layer="3"> ... </details>` blocks. */
function stripLayer3(html) {
  const re = /<details\b([^>]*)>|<\/details>/g;
  const spans = []; const st = []; let m;
  while ((m = re.exec(html)) !== null) {
    if (m[0].startsWith('<details')) st.push({ s: m.index, is3: /data-layer="3"/.test(m[1]) });
    else {
      const o = st.pop();
      if (o && o.is3) spans.push([o.s, re.lastIndex]);
    }
  }
  let out = html;
  for (const [s, e] of spans.sort((a, b) => b[0] - a[0])) out = out.slice(0, s) + out.slice(e);
  return out;
}

const stripText = (html) => html
  .replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/\s+/g, ' ').trim();

// A-19 ④ — every forbidden word on the SPEC list (word list, checked one by one).
const FORBIDDEN = [
  'ΣT', 'ΣΔ', 'ΣT/ΣΔ', '累计法', '倍数',
  '跃迁点', 'at_us', '纪元', 'epoch', '配对', '区间跨度中位', 'span',
  'source=live', '直读', '缓存', '供应商历史',
  'same_value_run_max', 'long_span_intervals', 'span_median', 'span_max',
  'sampling_gap', 'mixed_model', 'zero_delta', 'crossed_reset',
  'no_tokens', 'no_reading', 'negative_delta',
  '点开看这个数怎么算的', '这段数据被丢弃的区间',
];

// ===========================================================================
// estimator: intervals_detail is additive — pricing numbers are unchanged
// ===========================================================================
describe('A-19 ① ⑧ — the report carries intervals_detail, pricing unchanged', () => {
  test('each detail item is precomputed with the exact SPEC fields', () => {
    const acc = estimateWith(3);
    expect(acc.status).toBe('ok');
    expect(acc.intervals).toBe(3);
    expect(Array.isArray(acc.intervals_detail)).toBe(true);
    expect(acc.intervals_detail.length).toBe(acc.intervals);
    for (const d of acc.intervals_detail) {
      expect(d).toHaveProperty('t0'); expect(d).toHaveProperty('t1');
      expect(d).toHaveProperty('old_pct'); expect(d).toHaveProperty('new_pct');
      expect(d).toHaveProperty('delta_pct'); expect(d).toHaveProperty('model');
      expect(d).toHaveProperty('tokens'); expect(d).toHaveProperty('folded');
      expect(d).toHaveProperty('span_seconds');
      // 本段折算 = tokens / delta × multiplier — computed HERE, not in the UI
      expect(d.folded).toBeCloseTo(d.tokens / (d.delta_pct / 100) * acc.multiplier, 4);
    }
  });

  test('额度变化 come from used% (100-left): new-old === delta_pct', () => {
    const acc = estimateWith(3);
    for (const d of acc.intervals_detail) {
      // old/new are the USED percentages (100 - remaining `left`); their rise
      // is exactly the segment's delta in percentage points.
      expect(d.new_pct - d.old_pct).toBeCloseTo(d.delta_pct, 6);
      expect(d.old_pct).toBeGreaterThanOrEqual(0);
      expect(d.new_pct).toBeLessThanOrEqual(100);
    }
  });

  test('all additive detail fields leave the pricing numbers intact', () => {
    const acc = estimateWith(3);
    // cumulative quota = ΣT/ΣΔ still prices off the unchanged interval list
    const sumT = acc.intervals_detail.reduce((s, d) => s + d.tokens, 0);
    const sumD = acc.intervals_detail.reduce((s, d) => s + d.delta_pct, 0) / 100;
    expect(acc.sum_tokens).toBe(sumT);
    expect(acc.sum_delta).toBeCloseTo(sumD, 6);
    expect(acc.quota_month).toBeCloseTo(sumT / sumD * acc.multiplier, 4);
  });
});

// ===========================================================================
// render: the table matches intervals_detail item by item
// ===========================================================================
describe('A-19 ② ③ — 明细表 rows and 合计行', () => {
  test('every detail item renders as one row with precomputed values', () => {
    const acc = estimateWith(4);
    const card = v2Card(renderReport({ report: reportFor(acc), caveats: [] }, OPTS));
    // first <tbody> in the card is the detail table
    const tbody = card.match(/<tbody>([\s\S]*?)<\/tbody>/)[1];
    expect((tbody.match(/<tr>/g) || []).length).toBe(4);
    for (const d of acc.intervals_detail) {
      expect(card).toContain(`${d.old_pct}% → ${d.new_pct}%`);
      expect(card).toContain(`${d.model}</td>`);
      expect(card).toContain(groupedInt(d.tokens));
    }
    // A-19 ⑬ (v0.9.3): the non-additive 本段折算 column is gone — 5 columns.
    expect(card).not.toMatch(/<th[^>]*>本段折算<\/th>/);
  });

  test('the 合计行 equals the sum of rows and shows the estimator totals', () => {
    const acc = estimateWith(5);
    const card = v2Card(renderReport({ report: reportFor(acc), caveats: [] }, OPTS));
    const sumTokens = acc.intervals_detail.reduce((s, d) => s + d.tokens, 0);
    const sumDelta = acc.intervals_detail.reduce((s, d) => s + d.delta_pct, 0);
    expect(sumTokens).toBe(acc.sum_tokens);
    expect(sumDelta).toBeCloseTo(acc.sum_delta * 100, 6);
    // A-22 ⑤: the aggregates are a 4-cell grid (no second table); the same four
    // values, read from the report's own fields, are what a reader sees.
    const text = visible(card);
    expect(text).toContain(`区间段数 ${acc.intervals} 段`);
    expect(text).toContain(`额度变化合计 ${acc.sum_delta * 100} 个百分点`);
    expect(text).toContain(`Token 合计 ${groupedInt(acc.sum_tokens)}`);
    expect(text).toContain(`推算月额度 ${groupedInt(acc.quota_month)}`);
  });

  test('A-19 ⑬: Token 合计 ÷ 额度变化合计 × 倍数 = 推算总额度 (self-checkable)', () => {
    // The renderer never re-derives the number; the report's own totals must
    // satisfy the identity the reader is invited to verify by hand.
    const acc = estimateWith(5);
    const deltaPct = acc.sum_delta * 100; // 额度变化合计 (个百分点)
    const recomputed = acc.sum_tokens / (deltaPct / 100) * acc.multiplier;
    expect(recomputed).toBeCloseTo(acc.quota_month, 3);
  });

  test('the fold title is 统计明细; the 账号×模型 table survives', () => {
    const acc = estimateWith(2);
    const card = v2Card(renderReport({ report: reportFor(acc), caveats: [] }, OPTS));
    expect(card).toMatch(/<summary[^>]*>统计明细<\/summary>/);
    expect(card).toContain('账号 × 模型');
    expect(card).toContain('样本少、仅参考');
  });
});

// ===========================================================================
// 25 -> 20 truncation
// ===========================================================================
describe('A-19 ⑥ — only the latest 20 segments render', () => {
  test('25 intervals -> 20 detail rows + 「区间段数 25 段，显示最近 20 段」', () => {
    const acc = estimateWith(25);
    expect(acc.intervals_detail.length).toBe(25);
    const card = v2Card(renderReport({ report: reportFor(acc), caveats: [] }, OPTS));
    // A-22 ⑤: the count lives in the 区间段数 cell, with the truncation note.
    expect(visible(card)).toContain('区间段数 25 段 显示最近 20 段');
    const detailBody = card.match(/<tbody>([\s\S]*?)<\/tbody>/)[1];
    expect((detailBody.match(/<tr>/g) || []).length).toBe(20);
    // the 20 rendered are the LAST 20 (最近): the first detail's 额度变化 is absent
    expect(card).not.toContain(`${acc.intervals_detail[0].old_pct}% → ${acc.intervals_detail[0].new_pct}%`);
    // but the 21st (index 5) IS present
    const shown = acc.intervals_detail.slice(-20);
    expect(card).toContain(`${shown[0].old_pct}% → ${shown[0].new_pct}%`);
  });
});

// ===========================================================================
// forbidden words: zero hit in the v2 card
// ===========================================================================
describe('A-19 ④ — forbidden terms have ZERO hit in the v2 card', () => {
  test('word-by-word grep on the rendered card text', () => {
    const acc = estimateWith(5, { gap: true });
    const card = v2Card(renderReport({ report: reportFor(acc), caveats: [] }, OPTS));
    // visible text: word-by-word (the HTML itself has structural <span> tags)
    const text = stripText(card);
    for (const w of FORBIDDEN) expect(text).not.toContain(w);
    // raw HTML: only code-like identifiers (underscore/equals) that cannot be
    // a structural tag — a code leaking into an attribute would be caught here
    const CODE_TOKENS = FORBIDDEN.filter((w) => w.includes('_') || w.includes('='));
    for (const w of CODE_TOKENS) expect(card).not.toContain(w);
  });
});

// ===========================================================================
// incomplete segments: one human line only
// ===========================================================================
describe('A-19 ⑤ — incomplete segments become ONE plain-Chinese line', () => {
  test('A-19 ⑭: sampling_gap is NOT 数据不完整 — no line for gap-only drops', () => {
    const acc = estimateWith(5, { gap: true }); // dropped.sampling_gap = 2 only
    const card = v2Card(renderReport({ report: reportFor(acc), caveats: [] }, OPTS));
    expect(card).not.toContain('未计入');
    expect(card).not.toContain('sampling_gap');
  });

  test('A-19 ⑭: N = outside_log + no_tokens + no_reading only', () => {
    const acc = estimateWith(5);
    acc.dropped = { sampling_gap: 9, mixed_model: 4, zero_delta: 3, crossed_reset: 2,
      negative_delta: 1, flat: 50, no_instance: 2, sliding: 1, cap_rise: 1, cap_cut: 1,
      outside_log: 4, no_tokens: 2, no_reading: 1 };
    const card = v2Card(renderReport({ report: reportFor(acc), caveats: [] }, OPTS));
    expect(card).toContain('另有 7 段数据不完整，未计入'); // 4 + 2 + 1
    for (const code of ['sampling_gap', 'mixed_model', 'zero_delta', 'flat', 'cap_rise']) {
      expect(card).not.toContain(code);
    }
  });

  test('N=0 -> no such line at all', () => {
    const acc = estimateWith(3);
    const card = v2Card(renderReport({ report: reportFor(acc), caveats: [] }, OPTS));
    expect(card).not.toContain('未计入');
  });
});

// ===========================================================================
// A-14: first screen unchanged
// ===========================================================================
describe('A-14 — the first screen (layer 3 stripped) is pinned', () => {
  test('the golden report renders identically with every data-layer="3" removed', () => {
    const golden = loadGolden();
    const html = renderReport({ report: golden, caveats: [] },
      { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-09T12:00:00Z') });
    const stripped = stripLayer3(html);
    // HISTORY OF THIS PIN — read it before moving the number again.
    // A-14 froze this hash when "byte-identical to 0.8.5" was the point: layer 3
    // had just been folded away and the first screen was not allowed to move.
    // A-19 ⑪ moved it once (the ⓘ audit wall left the header). A-21 v1.0.1 moved
    // it once (the card outer became a DaisyUI `collapse` <div>). A-22 / D-67
    // (SPEC 67064b1) supersedes the byte-freeze outright: the first screen is a
    // three-cell KPI strip, every numbered card carries a usage bar, and the
    // structurally numberless accounts are compact rows — so the markup MUST
    // differ from 1.0.1.
    // The claim this test still makes is the one that keeps a regression
    // impossible: layer 3 is the only fold, and what is left above it is
    // exactly this page. If the number moves again, the diff has to be a
    // deliberate, reviewed change to the reader-facing first screen.
    // A-23 ⑩ (v1.2.1, SPEC 65e8b14) moved it once: the footer sentence.
    // A-23 ⑫ (v1.2.2, SPEC 3c2084f) moved it once: on the golden report the
    // four vendor-e accounts render credit cards (main credits window, no
    // token rows) instead of compact rows, and the KPI counts them.
    // A-24 / D-69 (v1.3.0, SPEC 759a6b2) moved it once: the card identity rows
    // adopt the v1.2.1 narrow-screen layout on every card (nowrap + truncate,
    // shrink-0 badge), so a long display name never pushes the badge off the
    // line. The golden report has no display_name (its fixture accounts carry
    // no `user`), so no visible text changed — only the wrapper spans and the
    // badge class lists.
    // A-25 ①b (v1.4.1, SPEC 8717a1f) moved it once: the credit cards' FRONT
    // sentence now states the token basis — 「积分按量计费，token 含输入、
    // 输出与缓存读写，只统计网关内，不折算成 token 月额度」. The numbers
    // moved 20× under tokens_total (v1.4.0); burying the basis in the fold
    // was the reviewer's finding. The golden report has four vendor-e
    // credit cards, so this changes visible first-screen text.
    // A-26 / D-71 (v1.4.2, SPEC fc8d667) moves the HTML hash WITHOUT moving the
    // text hash: the detail area gained Tailwind spacing classes (collapse-content
    // inset, fold-header row, table cell padding) and the 账号×模型 label changed
    // from <b> to <div>, so the markup differs while every visible character on
    // the first screen is identical (text sha below, proven on both builds).
    // Two numbers on purpose: a layout change re-pins only the first; any change
    // to what a reader reads trips the second.
    const sha = createHash('sha256').update(stripped).digest('hex');
    expect(sha).toBe('e5a0d2be3f3b3dd84e406c8cd718e026b1b077e38c0e7818243795dd1fedc750');
    const textSha = createHash('sha256').update(visible(stripped)).digest('hex');
    expect(textSha).toBe('ab0c15b98d77ed2ac8e4ed47f9ca2508989f6a39e86499379a5136ef8e9da96a');
  });

  test('A-19 ⑦: the 统计明细 fold carries data-layer="3" (never on layer 1)', () => {
    const acc = estimateWith(3);
    const html = renderReport({ report: reportFor(acc), caveats: [] }, OPTS);
    const idx = html.search(/<summary[^>]*>统计明细<\/summary>/);
    expect(idx).toBeGreaterThan(-1);
    // the <details> that directly encloses the summary must be layer 3
    const before = html.slice(0, idx);
    const open = before.lastIndexOf('<details');
    const tag = before.slice(open, before.indexOf('>', open) + 1);
    expect(tag).toContain('data-layer="3"');
    // and the open card (before that fold) shows the conclusion, not the table
    const cardStart = html.indexOf('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct v2-card"');
    expect(html.slice(cardStart, open)).not.toContain('本段折算');
  });
});
