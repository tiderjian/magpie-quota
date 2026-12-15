// v0.9.2 (SPEC dfae54f, A-19 ⑪⑫): the three display fixes the 0.9.1 export
// got wrong — pinned as guards so a negative control can prove they bite.
//
//   ⑪ 「关于这份数据」 ⓘ is FOUR plain sentences, no technical audit wall,
//      no ISO-timestamp concatenation bug. It is FIRST-SCREEN content (in the
//      page header), NOT inside data-layer="3".
//   ⑫ no intervals → no table header / 「没有可用的明细」 / 「合计 共 0 段」;
//      one plain line instead. The accumulating card's four same-meaning
//      notices collapse to ONE 积累中.
//
// Estimator / schema / store.js / collect.js / the four golden headlines and
// the 首屏结论 + 样本少、仅参考 badge are untouched.

import { describe, expect, test } from 'bun:test';
import { renderReport, renderAccountCard } from '../src/render.js';
import { loadGolden } from './helpers.js';

const T1 = '2026-12-08T03:00:00Z';
const OPS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-09T12:00:00Z') };
const INFO_LABELS = ['数据更新到', '从什么时候开始记录', '多久读一次', '这是估算'];
const AUDIT_WORDS = [
  '完整性', 'completeness_evidence', 'offset', '账本行数', '归属账号', '去重',
  '可估', '原始时间戳', '数据年龄', 'magpie 版本', '覆盖区间', '覆盖度',
  '采样时刻', '更新方式', '记录起点',
];

function infoBlock(html) {
  const start = html.indexOf('<details class="info">');
  const end = html.indexOf('</dl>', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(-1);
  return html.slice(start, end);
}

function accumulatingCard() {
  const monthly = {
    pin: 'vendor-a/acc-1', status: 'accumulating', quota_month: null,
    quota_month_low: null, quota_month_high: null, reasons: ['epoch_accumulating'],
    confidence: 'none', reference_only: true, source_mult: null, basis_window: null,
    epoch: { start: '2026-12-07T03:56:00Z', age_seconds: 600, intervals: 0, points: 0, ready: false },
  };
  return renderAccountCard(monthly, [], [], {}, null, OPS);
}

describe('A-19 ⑪: ⓘ is four plain sentences on the first screen', () => {
  test('exactly four rows, in order, with the required wording', () => {
    const info = infoBlock(renderReport({ report: loadGolden() }, OPS));
    const labels = [...info.matchAll(/<dt>([^<]*)<\/dt>/g)].map((m) => m[1].trim());
    expect(labels).toEqual(INFO_LABELS);
    expect(info).toContain('这是估算值，不是精确额度');
    expect(info).toMatch(/每 \d+ 秒读一次/);
  });

  test('no audit word and no ISO timestamp / concatenation bug', () => {
    const info = infoBlock(renderReport({ report: loadGolden() }, OPS));
    for (const w of AUDIT_WORDS) expect(info).not.toContain(w);
    // a bare 可估 is banned; 不可估 is a different, legitimate state word
    expect(info).not.toMatch(/(?<!不)可估/);
    expect(info).not.toContain('T02:30:32');
    expect(info).not.toMatch(/Z覆盖/);
  });

  test('ⓘ is NOT inside data-layer="3" — it is first-screen content', () => {
    const html = renderReport({ report: loadGolden() }, OPS);
    const infoStart = html.indexOf('<details class="info">');
    const layer3 = html.indexOf('data-layer="3"');
    // the ⓘ fold opens before any layer-3 fold and is not itself tagged layer 3
    expect(infoStart).toBeGreaterThan(-1);
    expect(infoBlock(html)).not.toContain('data-layer="3"');
    expect(infoStart).toBeLessThan(layer3);
  });
});

describe('A-19 ⑫: no empty table, one accumulation notice', () => {
  test('an empty-state card renders no table head, no 合计, one plain line', () => {
    const card = accumulatingCard();
    expect(card).toContain('还没有明细，攒够就能出数');
    expect(card).not.toContain('<table');
    expect(card).not.toMatch(/<th[^>]*>时间<\/th>/);
    expect(card).not.toContain('没有可用的明细');
    expect(card).not.toContain('共 0 段');
    expect(card).not.toContain('合计');
  });

  test('the accumulating card says 积累中 exactly once', () => {
    const card = accumulatingCard();
    expect((card.match(/积累中/g) || []).length).toBe(1);
    expect(card).not.toContain('还在积累，暂时给不出数字');
    expect(card).not.toContain('数据还在积累，攒够就能出数');
  });
});
