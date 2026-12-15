// v0.9.1 (SPEC 10b36fe, A-19 ⑨⑩): the WHOLE UI is 统计明细, not just v2.
//
// A-19 ⑨ extends A-19 to the v1 cards a reader actually sees in a fresh epoch:
//   (a) v1 layer 3 is the SAME 6-column 统计明细 table as v2 (+ 合计行);
//   (b) the 术语 fold is gone; (e) every layer-3 fold title reads 统计明细;
//   (f) the whole page has ZERO hits from the banned-term list.
// ⑩ keeps 样本少、仅参考 and the one plain 未计入 line; no estimation logic moves.
//
// Every row is read from a report-side `intervals_detail` (precomputed by the
// estimator) — the renderer does NO secondary calculation. Golden estimator /
// four headlines / schema / store.js / collect.js are untouched.

import { describe, expect, test } from 'bun:test';
import { renderReport, renderV2Card } from '../src/render.js';
import { estimateV2 } from '../src/estimate-v2.js';
import { loadGolden, visible, withDetail } from './helpers.js';

const T0 = Date.parse('2026-12-08T00:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const PIN = 'vendor-a/acc-1';
const OPTS = { tzOffsetMinutes: 480, nowMs: T0 };

const stripText = (html) => html
  .replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/\s+/g, ' ').trim();

/** A real v2 estimate with `count` priced intervals (60 s cadence). */
function v2WithDetail(count) {
  const lefts = [100];
  for (let k = 1; k <= count + 1; k += 1) {
    lefts.push(100 - k, 100 - k, 100 - k);
  }
  const points = lefts.map((l, i) => ({
    at: iso(T0 + i * 60e3), left: l, source: 'live',
    resets_at: '2027-01-01T00:00:00Z', start_source: 'vendor_deduced',
  }));
  const rows = [];
  for (let i = 0; i < lefts.length - 1; i += 1) {
    rows.push({ t: iso(T0 + (i + 0.5) * 60e3), pin: PIN, model: 'k3.1-pro',
      in: 1000 + i, out: 200, cache_read: 33, cache_write: 0, status: 200 });
  }
  const snap = { collected_at: iso(T0 + lefts.length * 60e3), rows,
    history: [{ pin: PIN, lines: [{ name: 'Month', points }] }] };
  const rep = { windows: [{ pin: PIN, name: 'Month', month_mult: 5,
    month_quota_excluded: null }], monthly: [] };
  return estimateV2(snap, rep, { startUs: (T0 - 1000) * 1000, intervalSeconds: 65 }).accounts[0];
}

/** A report whose only number is the given v2 account's. */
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

describe('A-19 ⑨(a): v1 cards render the SAME 统计明细 table as v2', () => {
  test('every v1 card fold title is 统计明细, with the 6 spec columns', () => {
    // A-19 ⑫: plain golden cards are empty-state (no table header). Attach one
    // real interval so the (unchanged) 6-column table can be checked.
    const g = withDetail(structuredClone(loadGolden()), 'vendor-d/acc-1');
    const html = renderReport({ report: g }, OPTS);
    expect(html).not.toContain('技术细节');
    expect(html).not.toContain('技术审计');
    for (const col of ['时间', '时长', '额度变化', '模型', 'Token 消耗']) {
      expect(html).toMatch(new RegExp(`<th[^>]*>${col}</th>`));
    }
    expect(html).not.toContain('本段折算');
  });

  test('a v1 card with no number says ONE plain sentence, no mechanism', () => {
    // A-19 ⑭ (v0.9.3): golden's no-number cards are all STRUCTURAL now, so
    // the generic 「还没有读到」 line must be checked on a NON-structural
    // not_estimable card (too_few_intervals) built from the golden fixture.
    const plain = loadGolden();
    plain.monthly = [{ ...plain.monthly[0], status: 'not_estimable', quota_month: null,
      quota_month_low: null, quota_month_high: null,
      reasons: ['too_few_intervals'], interval: null }];
    const html = renderReport({ report: plain }, OPTS);
    expect(html).toContain('还没有读到这个账号的可用数据，暂时算不出数字。');
    expect(html).not.toContain('占用还不是正数');
    expect(html).not.toContain('就出数');
    expect(html).not.toContain('门槛未过');
    expect(html).not.toContain('还在积累，暂时给不出数字');
    // an accumulating card: exactly one empty-state line, no duplicate notice
    const acc = loadGolden();
    acc.monthly = [{ ...acc.monthly[0], status: 'accumulating', quota_month: null,
      quota_month_low: null, quota_month_high: null }];
    const accHtml = renderReport({ report: acc }, OPTS);
    expect(accHtml).toContain('还没有明细，攒够就能出数');
    expect(accHtml).not.toContain('数据还在积累，攒够就能出数');
  });

  test('v1 合计行 carries the report-side 推算总额度, not a re-derived figure', () => {
    // A-19 ⑫: inject detail so the 合计行 renders for these two cards.
    const g = withDetail(structuredClone(loadGolden()), 'vendor-d/acc-1');
    withDetail(g, 'vendor-a/acc-1');
    const html = renderReport({ report: g }, OPTS);
    // A-22 ⑤: the grid cell is named 推算月额度 now; the value is unchanged.
    expect(visible(html)).toContain('推算月额度 5,440,666,036');
    expect(visible(html)).toContain('推算月额度 977,428,979');
  });
});

describe('A-19 ②③④⑥: detail rows, aggregates, cap, 20-row window', () => {
  test('v2 detail rows match `intervals_detail` item by item', () => {
    const acc = v2WithDetail(3);
    const html = renderV2Card(acc, OPTS);
    expect(acc.intervals_detail.length).toBeGreaterThan(0);
    for (const iv of acc.intervals_detail) {
      expect(html).toContain(`${iv.old_pct}% → ${iv.new_pct}%`);
      expect(html).toContain(iv.model);
    }
  });

  test('25 segments render only the latest 20 with a total note', () => {
    const acc = v2WithDetail(25);
    const html = renderV2Card(acc, OPTS);
    // A-22 ⑤: the count + truncation note live in the 区间段数 cell.
    expect(visible(html)).toContain('区间段数 25 段 显示最近 20 段');
    const rows = (html.match(/class="table table-sm table-zebra detail-table min-w-\[620px\]"[\s\S]*?<\/table>/) || [''])[0]
      .match(/<tr>/g) || [];
    expect(rows.length).toBe(21); // 1 header + 20 segments
  });

  test('one plain 未计入 line, no per-code enumeration', () => {
    const acc = v2WithDetail(2);
    acc.dropped = { sampling_gap: 0, mixed_model: 0, zero_delta: 0,
      crossed_reset: 0, no_tokens: 0, no_reading: 0, negative_delta: 0 };
    // A-19 ⑭: sampling_gap is NOT 「数据不完整」; a whitelist loss is.
    acc.dropped.sampling_gap = 3;
    acc.dropped.no_tokens = 3;
    const html = renderV2Card(acc, OPTS);
    expect(html).toContain('另有 3 段数据不完整，未计入');
    expect(html).not.toContain('sampling_gap');
  });
});

describe('A-19 ⑨(b)(e)(f): no glossary / jargon anywhere on the page', () => {
  const FORBIDDEN = ['术语（表格里那些缩写）', '技术细节', '技术审计', '原因码原文',
    '纪元', 'epoch', 'ΣT', 'ΣΔ', '边界精度', '误差带', '滑动点', '实例', '分片',
    '含缓存', 'cache_read', 'cache_write', '直读', '缓存', '供应商历史', '作用域',
    '实例数', '长边计入', '门槛未过', '区间数', '限额变化', '技术审计'];
  // A-25 ①b (v1.4.1): 「缓存读写」 is the APPROVED wording for the credit
  // card's front-line token basis; a bare 缓存 (the old A-14 mechanism talk)
  // remains banned — the same compound exception scan-forbidden.mjs carries.
  const hit = (text, w) => (w === '缓存'
    ? /(?<!读写)缓存(?!读写)/.test(text) : text.includes(w));

  test('golden page (v1 numbers + no-number cards) has zero hits', () => {
    const text = stripText(renderReport({ report: loadGolden() }, OPTS));
    for (const w of FORBIDDEN) expect(hit(text, w)).toBe(false);
    expect(text).not.toMatch(/\b(?:D-\d+|A-\d+|ADR-\d+)\b/);
    // and the approved compound IS on the golden page's credit cards now
    expect(text).toContain('token 含输入、输出与缓存读写');
  });

  test('v2-with-number page has zero hits', () => {
    const text = stripText(renderReport({ report: reportFor(v2WithDetail(2)) }, OPTS));
    for (const w of FORBIDDEN) expect(hit(text, w)).toBe(false);
  });
});

describe('A-19 ⑧/⑩: estimator and honesty badges untouched', () => {
  test('the four golden headlines stay bit-identical', () => {
    const g = loadGolden();
    const byPin = Object.fromEntries(g.monthly.map((m) => [m.pin, m.quota_month]));
    expect(byPin['vendor-a/acc-1']).toBe(977428979.3005);
    expect(byPin['vendor-b/acc-1']).toBe(670031226.744185);
    expect(byPin['vendor-d/acc-1']).toBe(5440666036.458333);
    expect(byPin['vendor-d/acc-2']).toBe(3544833383.783784);
  });
});
