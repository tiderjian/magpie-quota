// v1.2.1 — A-23 ⑨⑩⑪: the KPI strip counts every account that shows a
// number (token month accounts PLUS credit cards), names read failures in
// its desc line, and the footer stops claiming every no-number account
// says 「不可估」. The credit / read-failed badge also stays on the pin's
// line at narrow widths (pin truncates, badge never shrinks or wraps).
import { describe, expect, test } from 'bun:test';

import { renderReport } from '../src/render.js';
import { kpi, loadGolden, visible } from './helpers.js';

const OPTS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-09T12:00:00Z') };
const TOKEN_PIN = 'vendor-a/acc-1'; // golden: status ok, a month number
const CREDIT_A = 'vendor-e/acc-1';
const CREDIT_B = 'vendor-e/acc-2';
const FAIL_PIN = 'vendor-e/acc-3';
const ERR401 = 'vendor-e refused this account sign-in (401); refresh token revoked';
const FOOTER_NEW = '这一页只读：数据来自本地记录，不请求任何外部地址。'
  + '月额度是估算的可用量，不是月费；没有数字的账号会说明原因，绝不显示 0。';
const FOOTER_OLD = '所有「没有数字」都写「不可估」，绝不显示 0';

function entry(pin) {
  return {
    pin, model: 'deepseek-v4.1-flash', status: 'low_sample',
    tokens_per_credit: null, p50: 12_500, min: 131, max: 734_935,
    samples: 3239, cv: 2.59, limit: 3600, quota_month_tokens: null,
    window: 'Total credits', note: '',
  };
}

/** 1 token-month account + 2 credit accounts + 1 read-failed account. */
function buildReport({ withFailure = true } = {}) {
  const keep = new Set([TOKEN_PIN, CREDIT_A, CREDIT_B, FAIL_PIN]);
  const r = structuredClone(loadGolden());
  r.accounts = r.accounts.filter((a) => keep.has(a.pin));
  r.monthly = r.monthly.filter((m) => keep.has(m.pin));
  r.windows = r.windows.filter((w) => keep.has(w.pin));
  r.models = (r.models || []).filter((m) => keep.has(m.pin));
  r.diagnostics = (r.diagnostics || []).filter((d) => d && keep.has(d.pin));
  for (const w of r.windows) {
    if (w.name === 'Total credits') { w.limit = 3600; w.used_pct = 44.78; }
  }
  r.credits = {
    method: 'credit-equivalent-in-out-v1',
    entries: [entry(CREDIT_A), entry(CREDIT_B)],
    diagnostics: [],
  };
  if (withFailure) {
    r.diagnostics.push({ code: 'window_failed', level: 'error', pin: FAIL_PIN, detail: ERR401 });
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
const count = (html, needle) => html.split(needle).length - 1;

describe('A-23 ⑨: KPI counts every card that shows a number', () => {
  const cells = kpi(PAGE);

  test('fixture really renders 1 token card + 2 credit cards + 1 failed card', () => {
    expect(count(PAGE, 'id="credit-vendor-e-acc-1"')).toBe(1);
    expect(count(PAGE, 'id="credit-vendor-e-acc-2"')).toBe(1);
    expect(count(PAGE, 'id="readfailed-vendor-e-acc-3"')).toBe(1);
    expect(visible(cardSection(PAGE, 'credit-vendor-e-acc-1'))).toContain('1,612 / 3,600 积分');
  });

  test('stat-value = 3 (token + 2 credits; the 401 card is not a number)', () => {
    expect(cells.accounts.title).toBe('出数账号');
    expect(cells.accounts.value).toBe('3');
  });

  test('stat-desc = 共 4 个账号 · 读取失败 1', () => {
    expect(cells.accounts.desc).toBe('共 4 个账号 · 读取失败 1');
    expect(cells.accounts.desc).toContain('共 4 个账号');
    expect(cells.accounts.desc).toContain('读取失败 1');
  });

  test('no failure on the page -> no 读取失败 suffix; acc-3 becomes a credit card (⑫)', () => {
    // v1.2.2 (A-23 ⑫) supersedes the old "value unchanged" expectation:
    // FAIL_PIN (vendor-e/acc-3) carries a main credits window in the golden
    // report, so with no 401 diagnostic it now renders as a credit card and
    // counts as a number-bearing account — value 4, not 3.
    const html = renderReport({ report: buildReport({ withFailure: false }), caveats: [] }, OPTS);
    const c = kpi(html).accounts;
    expect(html).toContain('id="credit-vendor-e-acc-3"');
    expect(c.value).toBe('4');
    expect(c.desc).toBe('共 4 个账号');
  });
});

describe('A-23 ⑩: footer wording matches what the cards actually say', () => {
  test('the new sentence is on the page, the old claim is gone', () => {
    const text = visible(PAGE);
    expect(text).toContain(FOOTER_NEW);
    expect(text).not.toContain(FOOTER_OLD);
    expect(PAGE).not.toContain(FOOTER_OLD);
  });
});

describe('A-23 ⑪-adjacent: badge and pin share one line (narrow screens)', () => {
  const pinSpan = (card) => card.match(/<span class="acct-name[^"]*">[^<]*<\/span>/);

  test('credit card: nowrap row, truncating pin, shrink-0 badge', () => {
    const card = cardSection(PAGE, 'credit-vendor-e-acc-1');
    expect(card).toContain('flex flex-nowrap items-center gap-2');
    expect(pinSpan(card)[0]).toContain('truncate');
    expect(pinSpan(card)[0]).toContain('min-w-0');
    expect(card).toContain('<span class="badge badge-ghost shrink-0 whitespace-nowrap">积分口径</span>');
  });

  test('read-failed card: nowrap row, truncating pin, shrink-0 badge', () => {
    const card = cardSection(PAGE, 'readfailed-vendor-e-acc-3');
    expect(card).toContain('flex flex-nowrap items-center gap-2');
    expect(pinSpan(card)[0]).toContain('truncate');
    expect(card).toContain('<span class="badge badge-error shrink-0 whitespace-nowrap">读取失败</span>');
  });
});
