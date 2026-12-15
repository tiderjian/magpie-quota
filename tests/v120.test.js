// v1.2.0 — credit accounts show their models + token/credit distribution,
// and a failed quota-card read says "re-login" instead of waiting forever.
//
// The estimator keeps withholding a single rate below its gate; what changes
// is that the observed median (`p50`) survives the gate, the panel renders a
// credit account as its own card (credits used / bar / reset day / one row
// per model), and a card that the vendor refused to read is a sign-in
// problem on the first screen — its error text stays behind the fold.
import { describe, expect, test } from 'bun:test';

import { estimateCredits, summarizeCredits } from '../src/credits.js';
import { applyEpochGate } from '../src/epoch.js';
import { renderReport } from '../src/render.js';
import { loadGolden, noNumberRow, visible } from './helpers.js';
import { parseTs } from '../src/time.js';

const OPTS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-09T12:00:00Z') };
const PIN = 'vendor-e/acc-1';
const FAIL_PIN = 'vendor-e/acc-5';
const ERR401 = 'vendor-e refused this account sign-in (401); refresh token revoked';
const FIXED = '积分按量计费，token 含输入、输出与缓存读写，只统计网关内，不折算成 token 月额度';
const T = (h) => Date.parse(`2026-12-06T${String(h).padStart(2, '0')}:00:00Z`);
const us = (ms) => ms * 1000;
const pt = (at, amount, limit = 3600) => ({
  pin: PIN, window: 'Total credits', at_us: us(at), amount, limit,
  resets_us: us(Date.parse('2026-12-31T15:59:59Z')), unit: 'credits', source: 'live',
});
const row = (at, io) => ({
  t: new Date(at).toISOString(), pin: PIN, model: 'deepseek-v4.1-flash',
  in: Math.round(io * 0.4), out: io - Math.round(io * 0.4),
  cache_read: 0, cache_write: 0, reasoning: 0, status: 200,
});

/** Rates -> one (account, model) entry through the real estimator. */
function entryForRates(rates) {
  const points = [pt(T(0), 0)];
  const rows = [];
  let amount = 0;
  rates.forEach((rate, i) => {
    amount += 1000;
    points.push(pt(T(i + 1), amount));
    rows.push(row(T(i) + 60_000, rate * 1000));
  });
  return estimateCredits({
    creditPoints: new Map([[`${PIN}\u0000Total credits`, points]]), rows,
  }).entries[0];
}

describe('A-23 ⑤: p50 survives the gate, the published rate does not', () => {
  test('volatile series (CV > 0.3): p50 is the median, tokens_per_credit stays null', () => {
    const e = entryForRates([1_000, 100_000, 1_000]);
    expect(e.status).toBe('low_sample');
    expect(e.samples).toBe(3);
    expect(e.cv).toBeGreaterThan(0.3);
    expect(e.p50).toBe(1_000);
    expect(e.tokens_per_credit).toBeNull();
    expect(e.quota_month_tokens).toBeNull();
  });

  test('thin series (samples < 3): p50 is still there, no rate is published', () => {
    const e = entryForRates([15_399]);
    expect(e.status).toBe('accumulating');
    expect(e.samples).toBe(1);
    expect(e.p50).toBe(15_399);
    expect(e.tokens_per_credit).toBeNull();
    expect(e.quota_month_tokens).toBeNull();
  });

  test('no samples at all: p50 is null, never 0', () => {
    const e = summarizeCredits({ pin: PIN, model: 'm', intervals: [], limit: 3600 });
    expect(e.samples).toBe(0);
    expect(e.p50).toBeNull();
    expect(e.tokens_per_credit).toBeNull();
  });

  test('gate passed: p50 and tokens_per_credit are the same median', () => {
    const e = entryForRates([15_399, 14_026, 18_126]);
    expect(e.status).toBe('ok');
    expect(e.p50).toBe(15_399);
    expect(e.tokens_per_credit).toBe(15_399);
    expect(e.p50).toBe(e.tokens_per_credit);
  });

  test('the no-main-window entry also carries the field, as null', () => {
    const asidePt = { ...pt(T(1), 100), aside: true };
    const got = estimateCredits({
      creditPoints: new Map([[`${PIN}\u0000Credits`, [asidePt]]]), rows: [],
    });
    const e = got.entries.find((x) => x.status === 'no_main_window');
    expect(e).toBeDefined();
    expect('p50' in e).toBe(true);
    expect(e.p50).toBeNull();
  });
});

/** The golden report with a production-shaped credits block and a 401 card. */
function pageReport() {
  const r = structuredClone(loadGolden());
  for (const w of r.windows) {
    if (w.pin === PIN && w.name === 'Total credits') { w.limit = 3600; w.used_pct = 44.78; }
  }
  r.credits = {
    method: 'credit-equivalent-in-out-v1',
    entries: [
      { pin: PIN, model: 'deepseek-v4.1-flash', status: 'low_sample', tokens_per_credit: null, p50: 12_500, min: 131, max: 734_935, samples: 3239, cv: 2.59, limit: 3600, quota_month_tokens: null, window: 'Total credits', note: '' },
      { pin: PIN, model: 'hy4flash-free', status: 'accumulating', tokens_per_credit: null, p50: 9_000, min: 8_000, max: 10_000, samples: 2, cv: null, limit: 3600, quota_month_tokens: null, window: 'Total credits', note: '' },
      { pin: PIN, model: 'k3.1-pro', status: 'ok', tokens_per_credit: 15_399, p50: 15_399, min: 14_026, max: 18_126, samples: 3, cv: 0.132, limit: 3600, quota_month_tokens: 55_436_400, window: 'Total credits', note: '' },
    ],
    diagnostics: [],
  };
  r.accounts.push({ pin: FAIL_PIN, provider: 'vendor-e', kind: 'account', on: true, plan: 'Free plan', label_alias: 'acc-5' });
  r.monthly.push({
    pin: FAIL_PIN, status: 'not_estimable', quota_month: null, quota_month_low: null,
    quota_month_high: null, reasons: ['no_quota_card'], confidence: 'none',
    reference_only: true, source_mult: null, basis_window: null,
  });
  r.diagnostics.push({ code: 'window_failed', level: 'error', pin: FAIL_PIN, detail: ERR401 });
  return r;
}

const PAGE = renderReport({ report: pageReport(), caveats: [] }, OPTS);

function cardOf(html, id) {
  const at = html.indexOf(`id="${id}"`);
  expect(at).toBeGreaterThan(-1);
  const start = html.lastIndexOf('<div class="collapse', at);
  const next = html.indexOf('<div class="collapse collapse-arrow card', start + 10);
  const end = Math.min(next < 0 ? html.length : next, html.indexOf('</main>', start));
  return html.slice(start, end < 0 ? html.length : end);
}
const layer1 = (card) => card.slice(
  card.indexOf('<div class="collapse-title'), card.indexOf('<div class="collapse-content'));

describe('A-23 ①-③: the credit card', () => {
  const card = cardOf(PAGE, 'credit-vendor-e-acc-1');
  const one = layer1(card);
  const text = visible(one);

  test('it is a card, not a compact row, and carries the neutral badge', () => {
    expect(noNumberRow(PAGE, PIN)).toBe('');
    expect(card).toContain('credit-card');
    expect(one).toContain('<span class="badge badge-ghost shrink-0 whitespace-nowrap">积分口径</span>');
    expect(text).toContain('按量积分');
  });

  test('used credits are the main window converted once: 3600 x 44.78% = 1,612', () => {
    expect(text).toContain('1,612 / 3,600 积分');
    expect(text).toContain('44.8%');
    expect(one).toContain('<progress class="progress progress-primary mt-1 w-full" value="44.8" max="100" aria-valuenow="44.8"></progress>');
    expect(text).toContain('重置于 7月11日');
  });

  test('no token month slot, no waiting/no-number verdicts on the first screen', () => {
    expect(text).not.toContain('推算月额度');
    expect(text).not.toContain('积累中');
    expect(text).not.toContain('不可估');
    expect(text).not.toContain('55,436,400');
    expect(text).not.toContain('月等效');
  });

  test('the fixed sentence is on the first screen exactly once per credit card', () => {
    // v1.2.2 (A-23 ⑫): every vendor-e account in the golden report has a
    // main credits window, so all of them now render credit cards and each
    // carries the fixed sentence once — "exactly once" is per card now.
    expect(text.split(FIXED).length - 1).toBe(1);
    expect(PAGE.split(FIXED).length - 1).toBeGreaterThan(1);
  });

  test('A-25 ①b (v1.4.1): the front sentence states the basis, and the fold keeps its own', () => {
    // the numbers moved 20× under tokens_total (v1.4.0), so the FIRST screen
    // must say what the tokens include — not only the layer-3 fold.
    expect(text).toContain('含输入、输出与缓存读写');
    expect(FIXED).toContain('含输入、输出与缓存读写');
    // the fold's basis sentence is still there too (render.js, layer 3)
    expect(PAGE).toContain('口径：输入 + 输出 + 缓存读写（网关内全部 token）');
    // and the old front sentence is gone
    expect(PAGE).not.toContain('只统计网关内的 token，不折算');
  });

  test('one row per model: median + range + samples, thin and volatile marked', () => {
    expect(text).toContain('deepseek-v4.1-flash');
    expect(text).toContain('中位 12,500 token/积分');
    expect(text).toContain('区间 131–734,935');
    expect(text).toContain('3,239 样本');
    expect(text).toContain('波动大 · 仅参考');
    expect(text).toContain('hy4flash-free');
    expect(text).toContain('样本不足（2 个）');
    // gate passed: the row shows the published rate itself
    expect(text).toContain('中位 15,399 token/积分');
  });

  test('the fold keeps the existing credit notes; no duplicate standalone section', () => {
    expect(card).toContain('data-layer="3"');
    expect(visible(card)).toContain('积分换算');
    expect(PAGE).not.toContain('credit-tech');
  });

  test('A-23 ⑫ (v1.2.2): a credits window WITHOUT a credits entry now renders a credit card', () => {
    // Supersedes the v1.2.0 conjunction assert: vendor-e/acc-2 has a main
    // credits window in the golden report but no credits entry here (no
    // gateway token rows), and SPEC 3c2084f keys the credit card on the
    // window alone, with the no-token-rows sentence in the model area.
    expect(noNumberRow(PAGE, 'vendor-e/acc-2')).toBe('');
    expect(PAGE).toContain('id="credit-vendor-e-acc-2"');
    const text = visible(layer1(cardOf(PAGE, 'credit-vendor-e-acc-2')));
    expect(text).toContain('网关内还没有这个账号的 token 流水，算不出 token/积分');
    expect(text).not.toContain('不可估');
  });
});

describe('A-23 ⑥: the failed-read (401) card', () => {
  const card = cardOf(PAGE, 'readfailed-vendor-e-acc-5');
  const one = layer1(card);
  const text = visible(one);

  test('badge and first-screen guidance say re-login, in one sentence', () => {
    expect(card).toContain('read-failed-card');
    expect(one).toContain('<span class="badge badge-error shrink-0 whitespace-nowrap">读取失败</span>');
    expect(text).toContain('读取失败，需要在 magpie 重新登录该账号');
    expect(noNumberRow(PAGE, FAIL_PIN)).toBe('');
  });

  test('no waiting promise and no estimate verdict anywhere on the card', () => {
    expect(visible(card)).not.toContain('积累中');
    expect(text).not.toContain('不可估');
    expect(text).not.toContain('没有数字');
  });

  test('the vendor error text is behind the fold only (layer 3)', () => {
    expect(text).not.toContain('401');
    expect(text).not.toContain('revoked');
    expect(layer1(card)).not.toContain('refresh token');
    expect(visible(card)).toContain(ERR401);
    const foldAt = card.indexOf('data-layer="3"');
    expect(foldAt).toBeGreaterThan(-1);
    expect(card.slice(foldAt)).toContain(ERR401);
  });
});

describe('A-23 ⑥: the epoch gate never softens a failed card read', () => {
  const START = parseTs('2026-12-07T01:42:21Z');
  const NOW = Date.parse('2026-12-09T00:00:00Z') * 1000;
  const gated = (reasons, diags = [], dropped = []) => {
    const report = {
      meta: { counts: {} },
      monthly: [{ pin: FAIL_PIN, status: 'not_estimable', quota_month: null, reasons, interval: null }],
      models: [], windows: [],
      diagnostics: diags,
    };
    applyEpochGate(report, { startUs: START, nowUs: NOW, cardsDropped: dropped });
    return report.monthly[0];
  };
  const diag401 = [{ code: 'window_failed', level: 'error', pin: FAIL_PIN, detail: ERR401 }];

  test('a dropped pre-epoch ERROR card is not "waiting for its card"', () => {
    const e = gated(['no_quota_card'], diag401, [FAIL_PIN]);
    expect(e.status).not.toBe('accumulating');
    expect(e.status).toBe('not_estimable');
  });

  test('a window_failed refusal on an empty batch is not softened either', () => {
    const e = gated(['window_failed', 'primary_window_unusable'], diag401);
    expect(e.status).toBe('not_estimable');
  });

  test('control: the same dropped card WITHOUT an error still accumulates', () => {
    const e = gated(['no_quota_card'], [], [FAIL_PIN]);
    expect(e.status).toBe('accumulating');
  });
});

describe('A-23: structural no-number accounts without either signal are unchanged', () => {
  test('vendor-c/acc-1 (no credits entry, no card error) is still one compact row', () => {
    const row = noNumberRow(PAGE, 'vendor-c/acc-1');
    expect(row).not.toBe('');
    expect(visible(row)).toContain('没有额度窗口');
    expect(PAGE).not.toContain('id="readfailed-magpie-2-acc-1"');
    expect(PAGE).not.toContain('id="credit-magpie-2-acc-1"');
  });
});
