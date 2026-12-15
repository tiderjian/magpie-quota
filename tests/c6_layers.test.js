// C-6 as a *scan*, not as a list of remembered strings (v0.5.5, R-054-02).
//
// Why this file exists: 0.5.4's reason-code tests checked the code table, the
// Chinese notes, and a few "does this sentence contain that phrase" cases — and
// still shipped a page whose first layer said `pagination_unverified`, because
// nobody had asked "does *any* text a reader sees in layers 1 or 2 look like a
// code?". A per-sentence test can only prove the sentences someone thought of.
// This one renders the panel in every degraded state the estimator can report,
// strips the tags, and matches the bare-code regex against what is left.
//
// What counts as layers 1 and 2 (the definition is the panel's, not this file's):
//   * the first line (before the ⓘ fold),
//   * every alert between the header and the first card,
//   * each card's open part — summary and `why` — up to its technical fold.
// The ⓘ fold, the card's `<details class="collapse collapse-arrow tech">` and the diagnostics fold are
// layer 3: C-6 keeps the raw codes there, each with a Chinese note.
//
// The negative control at the bottom puts `pagination_unverified` back into the
// first layer of a rendered page. If the scan cannot go red, it proves nothing.

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { renderReport } from '../src/render.js';
import { applyEpochGate } from '../src/epoch.js';
import { REPO, loadGolden } from './helpers.js';

const golden = loadGolden();
const OPS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-06T04:40:07Z') };

/** A lower-case identifier with at least one underscore: `rate_unstable`. */
const BARE_CODE = /\b[a-z]{2,}(?:_[a-z0-9]+)+\b/g;

const strip = (html) => html
  .replace(/<[^>]+>/g, ' ')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/\s+/g, ' ')
  .trim();

/** `[where, html]` for the first line, the alerts, and each card's open part. */
export function firstTwoLayers(documentHtml) {
  const out = [];
  // A-22 ①: the first screen is the header as a whole — the <h1> and the KPI
  // strip (title + three cells). The ⓘ fold that used to end it is gone; the
  // audit wall now lives at the foot of the page, so the header slice is what
  // a reader sees before any card.
  const headerEnd = documentHtml.indexOf('</header>');
  out.push(['first line', documentHtml.slice(0, headerEnd < 0 ? documentHtml.length : headerEnd)]);
  const firstCard = documentHtml.indexOf('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct"');
  if (headerEnd >= 0) {
    out.push(['alerts', documentHtml.slice(headerEnd, firstCard < 0 ? documentHtml.length : firstCard)]);
  }
  let from = 0;
  let n = 0;
  for (;;) {
    const at = documentHtml.indexOf('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct"', from);
    if (at < 0) break;
    const tech = documentHtml.indexOf('<details class="collapse collapse-arrow tech"', at);
    out.push([`card ${n}`, documentHtml.slice(at, tech < 0 ? documentHtml.length : tech)]);
    n += 1;
    from = at + 10;
  }
  return out;
}

/**
 * Content that may contain a lower-case underscore identifier without being a
 * reason code. Each entry says why it is legitimate; nothing else is allowed.
 */
function allowedTokens(report) {
  const out = [
    // the cache-floor flag the ⓘ line quotes verbatim (`kept=0`, D-47): it is a
    // query parameter an operator can type, not a word the estimator invented
    'kept=0',
  ];
  // vendor model ids are *data*. `deepseek-v4.1-flash` has no underscore today,
  // but a vendor may ship `qwen_max` tomorrow and the panel must be able to name
  // the model it is talking about without tripping a code scan.
  for (const m of report.models || []) {
    if (m && typeof m.model === 'string' && m.model) out.push(m.model);
  }
  // account pins (`vendor-a/acc-1`) — the name the gateway gave, printed as-is
  for (const m of report.monthly || []) {
    if (m && typeof m.pin === 'string' && m.pin) out.push(m.pin);
  }
  return out;
}

/** Bare codes visible in layers 1/2, as `[{where, code, text}]`. */
export function bareCodesInLayers12(documentHtml, report) {
  const allowed = allowedTokens(report);
  const hits = [];
  for (const [where, html] of firstTwoLayers(documentHtml)) {
    let text = strip(html);
    for (const token of allowed) text = text.split(token).join(' ');
    for (const code of text.match(BARE_CODE) || []) hits.push({ where, code, text });
  }
  return hits;
}

const withMeta = (report, patch) => ({ ...report, meta: { ...report.meta, ...patch } });

/** One state per way the report can be degraded, each rendered for real. */
function variants() {
  const base = structuredClone(golden);
  const degradedPages = withMeta(base, {
    request: { ...(base.meta.request || {}), coverage_short: true },
  });
  // the estimator reports coverage_short as a diagnostic; the code belongs in
  // the diagnostics fold (layer 3), next to its Chinese note
  degradedPages.diagnostics = [...(degradedPages.diagnostics || []),
    { code: 'pagination_unverified', level: 'warn', detail: 'no total_reported' }];
  const snapshotFailed = withMeta(structuredClone(golden), { snapshot_complete: false });
  snapshotFailed.monthly = snapshotFailed.monthly.map((m) => ({
    ...m, status: 'not_estimable', quota_month: null,
    reasons: ['snapshot_incomplete', ...(m.reasons || [])],
  }));
  const samplingDown = withMeta(structuredClone(golden), {
    runtime: {
      sampling: {
        sustained_live: true, live_mode: 'sustained', interval_seconds: 65,
        live_reads_today: 12, degraded: true,
        // a reason no one has translated yet: the first-layer sentence must say
        // "read failed" and keep the code in the ⓘ fold
        degraded_reason: 'brand_new_vendor_state',
        next_retry_at: '2026-12-06T04:41:07Z', seconds_until_retry: 60,
        backoff: { consecutive_failures: 3 },
      },
    },
  });
  const unknownReason = structuredClone(golden);
  unknownReason.monthly = [{
    pin: 'new-vendor/acc-1', status: 'not_estimable', reasons: ['brand_new_reason'],
    quota_month: null,
  }, ...unknownReason.monthly];
  const accumulating = withMeta(structuredClone(golden), { snapshot_complete: false });
  accumulating.monthly = accumulating.monthly.map((m) => ({
    ...m, status: 'accumulating', quota_month: null,
    quota_month_low: null, quota_month_high: null, reference_only: true,
    reasons: ['epoch_accumulating', 'epoch_certificate_pending'],
    epoch: { start: '2026-12-07T01:42:21Z', age_seconds: 600, intervals: 1, points: 0.4, ready: false },
  }));
  accumulating.diagnostics = [{ code: 'epoch_certificate_pending', level: 'warn', detail: 'x' }];
  const empty = { monthly: [], windows: [], models: [], accounts: [], meta: { counts: {} } };
  // QA Q-2 (v0.5.6): a cycle that stopped halfway. `last_error` is the
  // collector's own line (`partial: server_error after 1 pages; resumes at
  // offset 1`), so it carries a real reason code: layer 2 must say what happened
  // in Chinese and the original must stay in the ⓘ fold.
  const interrupted = withMeta(structuredClone(golden), {
    runtime: {
      collection: {
        interrupted: true, consecutive_failures: 2,
        last_error: 'partial: server_error after 1 pages; resumes at offset 1',
        next_attempt_at: '2026-12-06T04:41:07Z', seconds_until_retry: 60,
        backoff_base_seconds: 30, backoff_max_seconds: 900,
      },
    },
  });
  // QA Q-1 (v0.5.6): the transitional board — ten cards, two of them refused only
  // by codes the *uncertified* batch produced. The fixture goes through the real
  // gate, so a regression in `applyEpochGate` shows up here as visible text;
  // 0.5.5 rendered those two as 「不可估 · 快照没有对账 · snapshot_incomplete」.
  const transitional = withMeta(structuredClone(golden), { snapshot_complete: false });
  const pins = ['vendor-a/acc-1', 'vendor-b/acc-1', 'vendor-d/acc-1', 'vendor-d/acc-2',
    'vendor-c/acc-1', 'vendor-c/acc-2', 'vendor-e/acc-1', 'vendor-e/acc-2',
    'vendor-e/acc-3', 'vendor-e/acc-4'];
  transitional.monthly = pins.map((pin) => ({
    pin, status: 'not_estimable', quota_month: null, quota_month_low: null,
    quota_month_high: null, reference_only: true, confidence: 'none', method: 'interval',
    source_window: 'Month', reasons: ['snapshot_incomplete', 'too_few_calls'],
    interval: { n: 1, sum_delta: 0.02, sum_tokens: 500_000, usable: true },
  }));
  transitional.monthly[2].reasons = ['snapshot_incomplete', 'history_gap', 'coverage_short',
    'primary_window_unusable'];
  transitional.monthly[3].reasons = ['snapshot_incomplete', 'history_gap', 'rate_unstable',
    'primary_window_unusable'];
  applyEpochGate(transitional, {
    startUs: Date.parse('2026-12-07T01:42:21Z') * 1000,
    nowUs: Date.parse('2026-12-07T01:52:21Z') * 1000,
    certificatePreEpoch: true,
  });
  transitional.diagnostics = [{ code: 'epoch_certificate_pending', level: 'warn', detail: 'x' }];
  return {
    golden: base,
    'coverage short': degradedPages,
    'snapshot not reconciled': snapshotFailed,
    'a sustained read failing with an untranslated reason': samplingDown,
    'an account with a brand-new reason code': unknownReason,
    'every card accumulating under a pending epoch certificate': accumulating,
    'an interrupted collection whose last_error carries a code': interrupted,
    'a pending certificate on ten cards, two refused by the uncertified batch': transitional,
    'no accounts at all': empty,
  };
}

describe('C-6: layers 1 and 2 contain no bare reason code', () => {
  test('every degraded state, scanned with a regex instead of a phrase list', () => {
    const offenders = [];
    for (const [name, report] of Object.entries(variants())) {
      const doc = renderReport({ report }, OPS);
      for (const hit of bareCodesInLayers12(doc, report)) {
        offenders.push(`${name} / ${hit.where}: ${hit.code} — «${hit.text.slice(0, 200)}»`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('the scan reads the layers it claims to read', () => {
    // not "the renderer is nice": the extractor must actually see the three
    // surfaces, or an empty offender list would mean nothing
    const doc = renderReport({ report: golden }, OPS);
    const where = firstTwoLayers(doc).map(([w]) => w);
    expect(where[0]).toBe('first line');
    expect(where[1]).toBe('alerts');
    // A-22 ④: only the four cards that carry a number are cards now; the six
    // structural no-number accounts are compact rows inside the same page.
    expect(where.length).toBe(2 + 4);
    const [first] = firstTwoLayers(doc);
    expect(strip(first[1])).toContain('数据截至');
  });

  test('the code the 0.5.4 review found is gone from the layer that showed it', () => {
    const page = variants()['coverage short'];
    const doc = renderReport({ report: page }, OPS);
    const notices = strip(firstTwoLayers(doc)[1][1]);
    expect(notices).toContain('这次记录不完整');
    expect(notices).not.toContain('pagination_unverified');
    // …and it is still readable where C-6 allows it: the technical details
    // A-19: reason codes gone from the page; they stay in the report JSON
    expect(JSON.stringify(page)).toContain('pagination_unverified');
  });

  test('negative control: putting the code back in the first layer turns it red', () => {
    const doc = renderReport({ report: variants()['coverage short'] }, OPS);
    const tampered = doc.replace('这次记录不完整',
      '这次记录不完整（pagination_unverified）');
    expect(tampered).not.toBe(doc);
    const hits = bareCodesInLayers12(tampered, variants()['coverage short']);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].code).toBe('pagination_unverified');
  });

  test('QA Q-2: the interruption alert speaks Chinese, code stays out of the page', () => {
    const report = variants()['an interrupted collection whose last_error carries a code'];
    const doc = renderReport({ report }, OPS);
    const alert = strip(firstTwoLayers(doc)[1][1]);
    expect(alert).toContain('上次采集只完成了一部分');
    expect(alert).not.toContain('server_error');
    expect(alert).not.toContain('partial:');
    // A-19 ⑪: the ⓘ fold is now four plain sentences — the collector's raw
    // line is no longer printed anywhere on the page; the FACT stays in the
    // report JSON (troubleshooting reads it there).
    expect(doc).not.toContain('server_error after 1 pages');
    expect(JSON.stringify(report)).toContain('server_error after 1 pages');
  });

  test('QA Q-2 negative control: the raw error in layer 2 turns the scan red', () => {
    // the shape 0.5.5 printed: the collector's line, verbatim, in the alert
    const report = variants()['an interrupted collection whose last_error carries a code'];
    const doc = renderReport({ report }, OPS);
    const tampered = doc.replace('上次采集只完成了一部分，已从中断处续读',
      'partial: server_error after 1 pages; resumes at offset 1');
    expect(tampered).not.toBe(doc);
    const hits = bareCodesInLayers12(tampered, report);
    expect(hits.map((h) => h.code)).toContain('server_error');
  });

  test('QA Q-1: no card says 「快照没有对账」 while the certificate is pending', () => {
    const report = variants()['a pending certificate on ten cards, two refused by the uncertified batch'];
    expect(report.monthly.length).toBe(10);
    expect(report.monthly.every((m) => m.status === 'accumulating')).toBe(true);
    const doc = renderReport({ report }, OPS);
    for (const [where, html] of firstTwoLayers(doc)) {
      const text = strip(html);
      expect([where, text.includes('快照没有对账')]).toEqual([where, false]);
      expect([where, text.includes('snapshot_incomplete')]).toEqual([where, false]);
    }
  });

  test('the whitelist is narrow: a code that merely looks like a model is still one', () => {
    // a model named `qwen_max` is data and may be printed; `model_share` is not a
    // model, it is a field name, and the scan must still see it
    const report = { ...structuredClone(golden), models: [] };
    const doc = renderReport({ report }, OPS);
    const tampered = doc.replace('数据截至', '数据截至 model_share');
    const hits = bareCodesInLayers12(tampered, report);
    expect(hits.map((h) => h.code)).toContain('model_share');
    const allowed = renderReport({ report: {
      ...structuredClone(golden),
      models: [{ model: 'qwen_max', pin: 'p/acc-1' }],
    } }, OPS).replace('数据截至', '数据截至 qwen_max');
    expect(bareCodesInLayers12(allowed, {
      ...structuredClone(golden), models: [{ model: 'qwen_max', pin: 'p/acc-1' }],
    })).toEqual([]);
  });
});

const appCss = readFileSync(join(REPO, 'page', 'app.css'), 'utf8');
test('the alert style exists (the scan reads text, not layout)', () => {
  // A-21⑨: alert visuals now come from DaisyUI in the built app.css, not from
  // a hand-written rule in style.css.
  expect(appCss).toContain('.alert');
  expect(appCss).toContain('.alert-warning');
});
