// v1.2.2 — A-23 ⑫: a credit card is keyed on the main credits window
// (`unit === 'credits' && aside === false` in windows[]), NOT on a
// credits.entries[] row. An account with a main window but no gateway token
// rows (production vendor-e/acc-2: Total credits 2200 at 59.49%, zero usage
// rows) still renders a credit card — used/limit, bar, reset day, and one
// muted sentence where the model rows would be — instead of degrading to a
// compact "不可估" row. A read failure outranks the credit card, and the KPI
// counts these no-token-rows credit cards as accounts showing a number.
import { describe, expect, test } from 'bun:test';

import { renderReport } from '../src/render.js';
import { kpi, loadGolden, noNumberRow, visible } from './helpers.js';

const OPTS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-09T12:00:00Z') };
const TOKEN_PIN = loadGolden().monthly.find((m) => m.quota_month != null).pin;
const CREDIT_WITH_ENTRY = 'vendor-e/acc-1';
const CREDIT_NO_ROWS = 'vendor-e/acc-2';
const FAIL_PIN = 'vendor-e/acc-3';
const ERR401 = 'vendor-e refused this account sign-in (401); refresh token revoked';
const NO_ROWS = '网关内还没有这个账号的 token 流水，算不出 token/积分';
const FIXED = '积分按量计费，token 含输入、输出与缓存读写，只统计网关内，不折算成 token 月额度';

function entry(pin) {
  return {
    pin, model: 'deepseek-v4.1-flash', status: 'low_sample',
    tokens_per_credit: null, p50: 12_500, min: 131, max: 734_935,
    samples: 3239, cv: 2.59, limit: 3600, quota_month_tokens: null,
    window: 'Total credits', note: '',
  };
}

/**
 * 1 token-month account + acc-1 (main window + entry) + acc-2 (main window,
 * NO entry, production shape 2200 @ 59.49%) + acc-3 (401 by default).
 */
function buildReport({ failPins = [FAIL_PIN], acc2AsideOnly = false, acc2Entry = false } = {}) {
  const keep = new Set([TOKEN_PIN, CREDIT_WITH_ENTRY, CREDIT_NO_ROWS, FAIL_PIN]);
  const r = structuredClone(loadGolden());
  r.accounts = r.accounts.filter((a) => keep.has(a.pin));
  r.monthly = r.monthly.filter((m) => keep.has(m.pin));
  r.windows = r.windows.filter((w) => keep.has(w.pin));
  r.models = (r.models || []).filter((m) => keep.has(m.pin));
  r.diagnostics = (r.diagnostics || []).filter((d) => d && keep.has(d.pin));
  for (const w of r.windows) {
    if (w.pin === CREDIT_WITH_ENTRY && w.name === 'Total credits') {
      w.limit = 3600; w.used_pct = 44.78; w.aside = false;
    }
    if (w.pin === CREDIT_NO_ROWS && w.name === 'Total credits') {
      w.limit = 2200; w.used_pct = 59.49;
      if (acc2AsideOnly) w.aside = true;
    }
  }
  const entries = [entry(CREDIT_WITH_ENTRY)];
  if (acc2Entry) entries.push(entry(CREDIT_NO_ROWS));
  r.credits = { method: 'credit-equivalent-in-out-v1', entries, diagnostics: [] };
  for (const pin of failPins) {
    r.diagnostics.push({ code: 'window_failed', level: 'error', pin, detail: ERR401 });
  }
  return r;
}

const PAGE = renderReport({ report: buildReport(), caveats: [] }, OPTS);

function cardSection(html, id) {
  const at = html.indexOf(`id="${id}"`);
  expect(at).toBeGreaterThan(-1);
  const start = html.lastIndexOf('<div class="collapse', at);
  const next = html.indexOf('<div class="collapse collapse-arrow card', start + 10);
  const end = Math.min(next < 0 ? html.length : next, html.indexOf('</main>', start));
  return html.slice(start, end < 0 ? html.length : end);
}
const layer1 = (card) => card.slice(
  card.indexOf('<div class="collapse-title'), card.indexOf('<div class="collapse-content'));
const count = (html, needle) => html.split(needle).length - 1;

describe('A-23 ⑫: main credits window without token rows still renders a credit card', () => {
  const card = cardSection(PAGE, 'credit-vendor-e-acc-2');
  const one = layer1(card);
  const text = visible(one);

  test('it is a credit card, not a compact row', () => {
    expect(card).toContain('credit-card');
    expect(noNumberRow(PAGE, CREDIT_NO_ROWS)).toBe('');
    expect(count(PAGE, 'class="collapse collapse-arrow card')).toBeGreaterThan(0);
  });

  test('used credits come from the main window: 2200 x 59.49% = 1,309', () => {
    expect(text).toContain('1,309 / 2,200 积分');
    expect(text).toContain('59.5%');
    expect(one).toContain('<progress class="progress progress-primary mt-1 w-full" value="59.5" max="100" aria-valuenow="59.5"></progress>');
    expect(text).toContain('重置于 7月11日');
  });

  test('model area is the one muted no-token-rows sentence, on the first screen', () => {
    expect(text).toContain(NO_ROWS);
    expect(one).toContain(NO_ROWS);
    expect(text).not.toContain('还没有积分样本');
    expect(text).not.toContain('中位');
    expect(text).toContain(FIXED);
  });

  test('no estimate verdict is left on the card', () => {
    expect(text).not.toContain('不可估');
    expect(text).not.toContain('积累中');
    expect(text).not.toContain('推算月额度');
  });
});

describe('A-23 ⑫ regression: main window WITH an entry still shows model rows', () => {
  test('acc-1 keeps its model row and shows no no-token-rows sentence', () => {
    const card = cardSection(PAGE, 'credit-vendor-e-acc-1');
    const text = visible(layer1(card));
    expect(text).toContain('deepseek-v4.1-flash');
    expect(text).toContain('中位 12,500 token/积分');
    expect(text).not.toContain(NO_ROWS);
  });

  test('acc-2 with an entry added flips from the sentence to model rows', () => {
    const html = renderReport({ report: buildReport({ acc2Entry: true }), caveats: [] }, OPTS);
    const text = visible(layer1(cardSection(html, 'credit-vendor-e-acc-2')));
    expect(text).toContain('中位 12,500 token/积分');
    expect(text).not.toContain(NO_ROWS);
  });
});

describe('A-23 ⑫ precedence: a 401 read failure outranks the credit card', () => {
  test('pin with both a main credits window and window_failed shows 读取失败', () => {
    const html = renderReport(
      { report: buildReport({ failPins: [CREDIT_WITH_ENTRY] }), caveats: [] }, OPTS);
    expect(html).toContain('id="readfailed-vendor-e-acc-1"');
    expect(html).not.toContain('id="credit-vendor-e-acc-1"');
    const text = visible(layer1(cardSection(html, 'readfailed-vendor-e-acc-1')));
    expect(text).toContain('读取失败，需要在 magpie 重新登录该账号');
    expect(text).not.toContain('已用积分');
    expect(text).not.toContain('不可估');
  });
});

describe('A-23 ⑫ regression: aside-only credits windows stay compact rows', () => {
  test('no main window (aside=true only) and no entry -> compact row, no credit card', () => {
    const html = renderReport(
      { report: buildReport({ failPins: [], acc2AsideOnly: true }), caveats: [] }, OPTS);
    expect(html).not.toContain('id="credit-vendor-e-acc-2"');
    const row = noNumberRow(html, CREDIT_NO_ROWS);
    expect(row).not.toBe('');
    expect(visible(row)).toContain(CREDIT_NO_ROWS);
  });
});

describe('A-23 ⑫ KPI: no-token-rows credit cards count as showing a number', () => {
  test('1 token + 2 credits (one without token rows) + 1x401 -> value 3', () => {
    const cells = kpi(PAGE);
    expect(count(PAGE, 'id="credit-vendor-e-acc-1"')).toBe(1);
    expect(count(PAGE, 'id="credit-vendor-e-acc-2"')).toBe(1);
    expect(count(PAGE, 'id="readfailed-vendor-e-acc-3"')).toBe(1);
    expect(cells.accounts.title).toBe('出数账号');
    expect(cells.accounts.value).toBe('3');
    expect(cells.accounts.desc).toBe('共 4 个账号 · 读取失败 1');
  });
});
