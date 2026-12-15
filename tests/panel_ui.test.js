// The four hard rules of the panel's information architecture.
//
//   1. one badge per state, and exactly three states;
//   2. every card and every fold starts closed;
//   3. an account with no number shows no table and no dash-array;
//   4. layers 1 and 2 contain no reason code — asserted with a regex, not by
//      reading the renderer.
//
// Rule 4 is the one that rots silently: a new code, a renamed window, and the
// card says `rate_unstable` to a user again. So the assertion is a scan of the
// rendered text, with the tags stripped (an attribute may say `data-trust="reference"`;
// the words a reader sees may not say it).

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { renderAccountCard, renderReport } from '../src/render.js';
import {
  TRUST, bandText, billingOf, clockText, headlineSentence, primaryReasonPhrase,
  reasonPhrase, reliabilityPhrases, trustOf, unestimableWhy, whyLines, windowZh,
} from '../src/humanize.js';
import { kpiText, loadGolden, noNumberRow, REPO } from './helpers.js';

const golden = loadGolden();
const OPS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-06T04:40:07Z') };
const html = () => renderReport({ report: golden }, OPS);

/** Cards, as `[pin, html]`, sliced on the card marker. */
function cards(documentHtml) {
  const parts = documentHtml.split('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct" id="acct-');
  // the label is the sanitised id (`vendor-d-acc-1`): enough to name the card
  return parts.slice(1).map((part) => [part.slice(0, part.indexOf('"')), part]);
}

/** The open part of a card: layer 1 (the three columns) and layer 2 (the why). */
function openLayers(cardHtml) {
  const i = cardHtml.indexOf('<details class="collapse collapse-arrow tech"');
  return i < 0 ? cardHtml : cardHtml.slice(0, i);
}

/** What a reader actually sees: tags out, entities back to characters. */
function visibleText(part) {
  return part
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

// a reason code, a status word, a raw window name — none of these belong above
// the fold. `credits` is a vendor unit the spec itself prints; `vs` is the
// comparison word the spec itself gives.
const SNAKE_CASE = /(^|[^a-z0-9])[a-z][a-z0-9]*(?:_[a-z0-9]+)+([^a-z0-9]|$)/i;
const RAW_WORDS = ['not_estimable', 'reference_only', 'Month', 'days', 'hours',
  'agree', 'conflict', 'insufficient', 'stable', 'unstable', 'union', 'ok'];

function codesIn(text) {
  const hits = [];
  const snake = text.match(SNAKE_CASE);
  if (snake) hits.push(snake[0].trim());
  for (const word of RAW_WORDS) {
    if (new RegExp(`(^|[^A-Za-z])${word}([^A-Za-z]|$)`).test(text)) hits.push(word);
  }
  return hits;
}

describe('state → badge', () => {
  test('three states, one mapping: 可信 / 参考 / 不可估', () => {
    expect(TRUST).toEqual({ trusted: '可信', reference: '参考', unknown: '不可估' });
    expect(trustOf({ status: 'ok' })).toBe('trusted');
    expect(trustOf({ status: 'ok', reference_only: true })).toBe('reference');
    expect(trustOf({ status: 'not_estimable' })).toBe('unknown');
    expect(trustOf({ status: 'window_failed' })).toBe('unknown');
    expect(trustOf({})).toBe('unknown');
  });

  test('the badge in the markup follows the state, with the right colour', () => {
    const documentHtml = html();
    const opencode = openLayers(documentHtml.split('id="acct-vendor-d-acc-1"')[1]);
    expect(opencode).toContain('<span class="badge badge-warning warn shrink-0 whitespace-nowrap">参考</span>');
    // A-22 ④: vendor-c is a structural no-number account → a compact row.
    const magpie2 = noNumberRow(documentHtml, 'vendor-c/acc-1');
    expect(magpie2).toContain('<span class="badge badge-ghost muted">不可估</span>');
    // the golden report has no 可信 account today — the state still has to exist
    const trusted = renderAccountCard(
      { pin: 't/acc-1', status: 'ok', quota_month: 1e8, quota_month_low: 9e7, quota_month_high: 1.1e8, reasons: [] },
      [], [], {}, null, OPS,
    );
    expect(trusted).toContain('<span class="badge badge-success ok shrink-0 whitespace-nowrap">可信</span>');
    expect(trusted).toContain('data-trust="trusted"');
  });

  test('the three labels never overlap: one card, one badge, one state', () => {
    for (const [pin, cardHtml] of cards(html())) {
      const open = openLayers(cardHtml);
      const badges = [...open.matchAll(/<span class="badge (?:badge-(?:success|warning|ghost) (?:ok|warn|muted|awaiting)|badge-error|badge-ghost) shrink-0 whitespace-nowrap">([^<]+)<\/span>/g)]
        .map((m) => m[1]);
      expect(`${pin}: ${badges.length}`).toBe(`${pin}: 1`);
      expect(['可信', '参考', '不可估']).toContain(badges[0]);
    }
  });

  // v0.5.5, D-52 #1 / BACKLOG B-14: an account waiting for the epoch has no
  // number yet, but it is not 「不可估」 — the grey badge said the second thing
  // about the first case, beside a headline that said 积累中.
  test('an accumulating card is waiting, not unestimable', () => {
    const monthly = {
      pin: 'vendor-a/acc-1', status: 'accumulating', quota_month: null, reasons: ['epoch_accumulating'],
      epoch: { start: '2026-12-07T01:42:21Z', age_seconds: 600, intervals: 1, points: 0.4, ready: false },
    };
    const card = openLayers(renderAccountCard(monthly, [], [], {}, null, OPS));
    // A-19 ⑫: ONE accumulation notice — the 积累中 badge. The duplicate
    // value slot and first-screen sentence are gone.
    expect(card).toContain('<span class="badge badge-ghost awaiting shrink-0 whitespace-nowrap">积累中</span>');
    expect(card).not.toContain('<span class="acct-none acct-accumulating">积累中</span>');
    expect(visibleText(card)).not.toContain('不可估');
    expect(visibleText(card)).not.toContain('没有数字');
    expect(visibleText(card).match(/积累中/g)).toHaveLength(1);
  });
});

describe('D-52 #1: the transitional state says one thing', () => {
  const transitional = () => {
    const report = structuredClone(golden);
    report.meta.snapshot_complete = false;
    report.diagnostics = [...(report.diagnostics || []),
      { code: 'epoch_certificate_pending', level: 'warn', detail: 'certificate predates the epoch' }];
    report.monthly = report.monthly.map((m) => ({
      ...m, status: 'accumulating', quota_month: null, quota_month_low: null,
      quota_month_high: null, reference_only: true,
      reasons: ['epoch_accumulating', 'epoch_certificate_pending'],
      epoch: { start: '2026-12-07T01:42:21Z', age_seconds: 600, intervals: 1, points: 0.4, ready: false },
    }));
    return report;
  };

  test('no card and no alert says 快照没有对账 while every card says 积累中', () => {
    const report = transitional();
    const doc = renderReport({ report }, OPS);
    const open = doc.slice(0, doc.indexOf('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct"'));
    expect(visibleText(open)).not.toContain('快照没有对账');
    expect(visibleText(open)).not.toContain('快照未对账');
    // the one wording for the state is the transitional one, in the ⓘ label
    expect(visibleText(open)).toContain('数据刚更新，还在核对');
    for (const [, cardHtml] of cards(doc)) {
      expect(visibleText(openLayers(cardHtml))).not.toContain('快照没有对账');
      expect(openLayers(cardHtml)).toContain('积累中');
    }
    // A-19: reason codes + epoch jargon gone from the page (JSON keeps them)
    expect(JSON.stringify(report)).toContain('epoch_certificate_pending');
    expect(doc).not.toContain('拉取凭证还是纪元之前的');
  });

  test('a snapshot that really did not reconcile still says so in the first layer', () => {
    // the suppression is scoped to the transitional cause: without the epoch
    // diagnostic the alert must stay, or a real pagination defect would hide
    const report = transitional();
    report.diagnostics = [];
    const doc = renderReport({ report }, OPS);
    const open = doc.slice(0, doc.indexOf('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct"'));
    expect(visibleText(open)).toContain('快照没有对账');
  });
});

describe('nothing is open on arrival', () => {
  test('no <details> anywhere carries `open`', () => {
    const documentHtml = html();
    expect(documentHtml).toContain('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct"');
    expect(documentHtml).toContain('<details class="collapse collapse-arrow tech"');
    expect(documentHtml).toContain('<details class="info"');
    expect(documentHtml).not.toMatch(/<details[^>]*\sopen[\s>]/);
  });

  test('the technical layers are nested inside the cards, not beside them', () => {
    const documentHtml = html();
    for (const [, cardHtml] of cards(documentHtml)) {
      const i = cardHtml.indexOf('<details class="collapse collapse-arrow tech"');
      expect(i).toBeGreaterThan(-1);
      // the tech fold closes before the card does
      expect(cardHtml.lastIndexOf('</details>')).toBeGreaterThan(i);
    }
  });
});

describe('an account with no number is a sentence, not an empty table', () => {
  test('no card renders an empty table, and no open card shows a dash at all', () => {
    const documentHtml = html();
    expect(documentHtml).not.toMatch(/<table[^>]*>\s*<\/table>/);
    for (const [pin, cardHtml] of cards(documentHtml)) {
      expect(`${pin}: ${visibleText(openLayers(cardHtml)).includes('—')}`).toBe(`${pin}: false`);
    }
  });

  test('an account the gateway never gave a quota card for is one compact row', () => {
    // A-22 ④: structural accounts (no_quota_card) leave the card flow. No card,
    // no empty table, no fold, and no false 「攒够就能出数」 promise.
    const documentHtml = html();
    for (const pin of ['vendor-c/acc-1', 'vendor-c/acc-2']) {
      const row = noNumberRow(documentHtml, pin);
      expect(row).toContain('不可估');
      expect(row).toContain('没有额度窗口');
      expect(row).not.toContain('<table');
      expect(row).not.toContain('统计明细');
      expect(row).not.toContain('攒够就能出数');
      expect(row).not.toContain('没有可用的明细');
      expect(row).not.toContain('共 0 段');
      expect(documentHtml).not.toContain(`id="acct-${pin.replace(/[^a-zA-Z0-9_-]/g, '-')}"`);
    }
  });

  test('a credits account is a credit card, not an empty-table card (A-23 ⑫)', () => {
    // Supersedes the A-22 ④ compact-row pin: the main credits window alone
    // renders the card (v1.2.2). The golden fixture has no credits entry for
    // vendor-e/acc-1, so the model area is the no-token-rows sentence.
    const documentHtml = html();
    expect(noNumberRow(documentHtml, 'vendor-e/acc-1')).toBe('');
    const at = documentHtml.indexOf('id="credit-vendor-e-acc-1"');
    expect(at).toBeGreaterThan(-1);
    const start = documentHtml.lastIndexOf('<div class="collapse', at);
    const next = documentHtml.indexOf('<div class="collapse collapse-arrow card', start + 10);
    const card = documentHtml.slice(start, next < 0 ? documentHtml.length : next);
    const text = visibleText(card.slice(0, card.indexOf('<div class="collapse-content')));
    expect(text).toContain('按量积分');
    expect(text).toContain('网关内还没有这个账号的 token 流水，算不出 token/积分');
    expect(card).not.toContain('<table');
    expect(card).not.toContain('攒够就能出数');
    expect(card).not.toContain('没有可用的明细');
    expect(card).not.toContain('不可估');
  });
});

describe('layers 1 and 2 speak Chinese — asserted with a regex', () => {
  test('no card above the fold contains a reason code or a raw window name', () => {
    const offenders = [];
    for (const [pin, cardHtml] of cards(html())) {
      const hits = codesIn(visibleText(openLayers(cardHtml)));
      if (hits.length) offenders.push(`${pin}: ${hits.join(', ')}`);
    }
    expect(offenders).toEqual([]);
  });

  test('the KPI strip has no code either — the codes live inside ⓘ', () => {
    const documentHtml = html();
    const strip = kpiText(documentHtml);
    expect(codesIn(strip)).toEqual([]);
    expect(strip).toContain('数据截至');
    expect(strip).toContain('出数账号');
  });

  test('a brand-new code does not leak: it is one generic clause, counted', () => {
    const monthly = {
      pin: 'new/acc-1', status: 'not_estimable', reasons: ['brand_new_reason', 'other_new_one'],
    };
    const sentence = primaryReasonPhrase(monthly.reasons, monthly);
    expect(sentence).toContain('这个账号现在给不出数字');
    expect(sentence).toContain('2 项原因');
    expect(codesIn(sentence)).toEqual([]);
    const card = openLayers(renderAccountCard(monthly, [], [], {}, null, OPS));
    expect(codesIn(visibleText(card))).toEqual([]);
  });

  test('every curated sentence stays free of codes too', () => {
    const codes = new Set();
    for (const m of golden.monthly) {
      for (const r of m.reasons || []) codes.add(r);
    }
    for (const w of golden.windows) {
      for (const r of w.reasons || []) codes.add(r);
    }
    for (const code of codes) {
      const phrase = reasonPhrase(code);
      if (!phrase) continue; // counted generically instead
      expect(`${code}: ${codesIn(phrase).join(',')}`).toBe(`${code}: `);
    }
  });
});

describe('the words the panel uses', () => {
  test('window names and billing modes are said in Chinese', () => {
    expect(windowZh('Month')).toBe('30 天');
    expect(windowZh('7 days')).toBe('7 天');
    expect(windowZh('5 hours')).toBe('5 小时');
    expect(billingOf({}, [{ name: 'Month' }])).toBe('订阅额度');
    expect(billingOf({}, [{ name: 'Credits' }])).toBe('按量额度（credits）');
    expect(billingOf({ on: false }, [{ name: 'Month' }])).toBe('订阅额度 · 已停用');
  });

  test('a trusted card says the rate held; a reference card says why it is one', () => {
    const trusted = headlineSentence({ status: 'ok', quota_month: 1.8e8, reasons: [] });
    expect(trusted).toContain('月额度约 180.00M');
    expect(trusted).toContain('期内速率平稳');
    const reference = headlineSentence({
      status: 'ok', reference_only: true, quota_month: 1.7e8,
      stability: { verdict: 'conflict', ratio: 1.516131, reason: 'rate_unstable' },
      reasons: ['rate_unstable'],
    }, { reliability: reliabilityPhrases({ reasons: ['rate_unstable'], stability: { verdict: 'conflict', ratio: 1.516131 } }) });
    expect(reference).toContain('期内速率不稳（前后半段相差 1.52 倍）');
    const unknown = headlineSentence({ status: 'not_estimable', reasons: ['no_quota_card'] });
    expect(unknown).toBe('magpie 拿不到这个账号的额度百分比（没有额度卡）');
  });

  test('the band is shown as its own numbers, never merged into the point estimate', () => {
    expect(bandText({ quota_month_low: 1.6e8, quota_month_high: 1.8e8 })).toBe('160.00M – 180.00M');
    expect(bandText({ quota_month_low: null, quota_month_high: 1.8e8 })).toBeNull();
  });

  test('clock time follows the zone it is given', () => {
    expect(clockText('2026-12-06T04:40:07Z', 480)).toBe('12:40');
    expect(clockText('2026-12-06T04:40:07Z', 0)).toBe('04:40');
    expect(clockText(null, 480)).toBeNull();
  });

  test('an unestimable account lists at most three reasons, then counts the rest', () => {
    const lines = unestimableWhy({ reasons: ['amount_window', 'no_interval_source', 'history_gap', 'coverage_short'] });
    expect(lines.length).toBeLessThanOrEqual(4);
    expect(lines.join(' ')).toContain('另有 2 项原因');
    expect(lines[lines.length - 1]).toContain('不可估不是 0');
  });

  test('why-lines carry the estimator\'s own numbers', () => {
    const monthly = golden.monthly.find((m) => m.pin === 'vendor-d/acc-1');
    const windows = golden.windows.filter((w) => w.pin === monthly.pin);
    const lines = whyLines(monthly, windows);
    expect(lines[0].text).toContain('5.33B');
    expect(lines[0].text).toContain('98.0%');
    expect(lines[2].text).toContain('5.44B vs 5.44B（一致）');
  });
});

describe('the layout holds without a wide window', () => {
  const css = readFileSync(join(REPO, 'page', 'style.css'), 'utf8');

  test('narrow-screen layout is Tailwind utilities + a small style.css bridge', () => {
    // A-21⑨ (v1.0.1): the old account grid custom classes are GONE; the card
    // first screen uses flex / flex-wrap / justify-between / gap-* from
    // Tailwind (built into page/app.css). style.css keeps only the narrow
    // table-containment bridge and must stay <= 40 lines.
    const appCss = readFileSync(join(REPO, 'page', 'app.css'), 'utf8');
    expect(appCss).toMatch(/\.flex-wrap\s*\{/);
    expect(appCss).toMatch(/\.justify-between\s*\{/);
    expect(appCss).toMatch(/\.min-w-0\s*\{/);
    expect(css).toContain('@media (max-width: 640px)');
    // A-22 ⑤ raises the budget to 80 lines (still globals/container only).
    expect(css.trim().split('\n').length).toBeLessThanOrEqual(80);
    expect(css).not.toMatch(/acct-cols|acct-who|acct-value|acct-trust|topline-text/);
  });

  test('the page itself never scrolls sideways; only a table box may', () => {
    const body = css.slice(css.indexOf('body {'), css.indexOf('.app {'));
    expect(body).not.toContain('overflow-x');
    // A-22 ⑤: the old 10px + break-all narrow rule is GONE; the detail table
    // scrolls inside its own overflow-x-auto wrapper in render.js instead.
    expect(css).not.toContain('break-all');
    expect(css).not.toContain('font-size: 10px');
    const src = readFileSync(join(REPO, 'src', 'render.js'), 'utf8');
    expect(src).toContain('overflow-x-auto rounded-xl border border-base-300');
    expect(src).toContain('min-w-[620px]');
  });
});
