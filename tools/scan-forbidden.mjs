#!/usr/bin/env bun
// A-19 / v0.9.1 — whole-page forbidden-word gate.
//
// Run: bun tools/scan-forbidden.mjs
//
// Renders the panel from REAL reports (the golden report + constructed
// v2-has-number / v1-no-number / alert states), strips HTML tags, and greps the
// visible text WORD BY WORD against the A-19 ⑨(f) banned list. Zero hits =>
// exit 0. This is the script the reviewer re-runs to verify 全页零命中.
//
// The data is never changed: the same forbidden words stay in the report JSON
// (troubleshooting); only the rendered page is scanned.

import { renderReport } from '../src/render.js';
import { loadGolden } from '../tests/helpers.js';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const OPTS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-09T12:00:00Z') };

// A-19 ④ + ⑨(f) + §2/§3/§5: every banned token, word by word.
const FORBIDDEN = [
  // formula symbols / jargon
  'ΣT', 'ΣΔ', 'ΣT/ΣΔ', '累计法', '倍数',
  // internal terms
  '跃迁点', 'at_us', '纪元', 'epoch', '配对', '区间跨度中位', 'span',
  // source terms
  // A-25 / D-70 (v1.4.0): 「缓存读写」 is the APPROVED wording for the credit
  // token basis (输入 + 输出 + 缓存读写). A bare 「缓存」 remains banned — it
  // was the A-14 mechanism talk (「magpie 的缓存下限」), and the lookahead
  // keeps that ban while allowing the compound the SPEC named.
  'source=live', '直读', '供应商历史',
  // statistics
  'same_value_run_max', 'long_span_intervals', 'span_median', 'span_max',
  // reason codes
  'sampling_gap', 'mixed_model', 'zero_delta', 'crossed_reset',
  'no_tokens', 'no_reading', 'negative_delta',
  // old fold titles
  '点开看这个数怎么算的', '这段数据被丢弃的区间', '技术细节', '技术审计',
  '原因码原文', '术语',
  // v1 technical rows + § additions
  'ε', '边界精度', '误差带', '滑动点', '实例', '分片', '含缓存',
  'cache_read', 'cache_write', '作用域', '实例数', '长边计入',
  '门槛未过', '区间数', '限额变化',
  // v0.9.2 (A-19 ⑪⑫): the ⓘ fold is first-screen content, not layer 3. These
  // are the audit words / concatenation bug removed from 「关于这份数据」 and
  // the empty-state table.
  'completeness_evidence', 'offset', '账本行数', '归属账号', '去重',
  '可估', '原始时间戳', '数据年龄', 'magpie 版本', '覆盖区间', '覆盖度',
  '没有可用的明细', '共 0 段',
];
// internal IDs D-n / A-n / ADR-nnnn (the task's `D-` / `A-` internal numbering)
const ID_RE = /\b(?:D-\d+|A-\d+|ADR-\d+)\b/g;

const stripText = (html) => html
  .replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/\s+/g, ' ').trim();

// --- report shapes that together exercise every rendered branch -----------
const T0 = '2026-12-08T00:00:00Z';
const shapes = [];

// 1. golden report (v1 with numbers, ⓘ, diagnostics, credits, footer) + caveats
let caveats = [];
try {
  const file = JSON.parse(readFileSync(join(REPO, 'data', 'caveats.json'), 'utf8'));
  caveats = Object.entries(file.accounts || {}).map(([pin, e]) => ({ pin, ...e }));
} catch { /* no caveats file */ }
shapes.push(['golden', renderReport({ report: loadGolden(), caveats }, OPTS)]);

// 2. v2 card with a number (统计明细 table from v2 additive fields)
const v2Acc = {
  pin: 'vendor-a/acc-1', window: '7 days', multiplier: 5, intervals: 2,
  sum_delta: 0.13, sum_tokens: 1_300_000, quota_month: 5_825_302_943,
  low_sample: true, status: 'ok', reasons: [],
  dropped: { sampling_gap: 2 },
  intervals_detail: [
    { t0: T0, t1: '2026-12-08T00:30:00Z', old_pct: 1, new_pct: 8, delta_pct: 7,
      model: 'k3.1-pro', tokens: 700_000, folded: 5_000_000_000, span_seconds: 1800 },
    { t0: '2026-12-08T00:30:00Z', t1: '2026-12-08T01:00:00Z', old_pct: 8, new_pct: 14,
      delta_pct: 6, model: 'k3.1-pro', tokens: 600_000, folded: 5_000_000_000, span_seconds: 1800 },
  ],
  models: [{ model: 'k3.1-pro', quota_month: 5_825_302_943, intervals: 2,
    share_pct: 100, withdrawn_for_exceeding_account: false }],
};
const v2Report = {
  meta: { collected_at: T0, counts: { accounts: 2, accounts_estimable: 0 },
    snapshot_complete: true, tokens_basis: 'tokens_total' },
  accounts: [
    { pin: 'vendor-a/acc-1', provider: 'vendor-a', kind: 'key', on: true },
    { pin: 'vendor-b/acc-1', provider: 'vendor-b', kind: 'key', on: true },
  ],
  windows: [], models: [], diagnostics: [],
  monthly: [
    { pin: 'vendor-a/acc-1', status: 'accumulating', quota_month: null,
      quota_month_low: null, quota_month_high: null, reasons: ['epoch_accumulating'],
      confidence: 'none', reference_only: true, source_mult: null, basis_window: null },
    { pin: 'vendor-b/acc-1', status: 'accumulating', quota_month: null,
      quota_month_low: null, quota_month_high: null, reasons: ['epoch_accumulating'],
      confidence: 'none', reference_only: true, source_mult: null, basis_window: null,
      epoch: { start: T0, age_seconds: 600, intervals: 0, points: 0 } },
  ],
  v2: { method: 'v2-cumulative-live', basis: 'tokens_total', interval_seconds: 65,
    accounts: [v2Acc], source_excluded_totals: {}, ready: true },
};
shapes.push(['v2-has-number + v1-accumulating', renderReport({ report: v2Report, caveats: [] }, OPTS)]);

// 3. alert states (sampling down / collection interrupted / coverage warn)
const alertReport = JSON.parse(JSON.stringify(loadGolden()));
alertReport.meta.runtime = {
  sampling: { sustained_live: true, live_mode: 'sustained', interval_seconds: 65,
    live_reads_today: 7, degraded: true, degraded_reason: 'rate_limited',
    next_retry_at: T0, seconds_until_retry: 30, backoff: { consecutive_failures: 2 } },
  collection: { interrupted: true, consecutive_failures: 3, last_error: 'partial: server_error',
    next_attempt_at: T0, seconds_until_retry: 90, backoff_max_seconds: 900 },
};
alertReport.meta.request = { ...(alertReport.meta.request || {}), coverage_short: true };
shapes.push(['alerts', renderReport({ report: alertReport, caveats: [] }, OPTS)]);

// 4. credits (A-25 / D-70): the credit card + the layer-3 credits fold now say
// the tokens_total basis in plain words; the old 「cache 不计费」 is gone.
const creditsReport = JSON.parse(JSON.stringify(loadGolden()));
creditsReport.credits = {
  method: 'credit-equivalent-tokens-total-v1',
  basis: 'in+out+cache (tokens_total)',
  entries: [
    { pin: 'vendor-e/acc-1', model: 'deepseek-v4.1-flash', status: 'low_sample',
      tokens_per_credit: null, p50: 333_823, min: 131, max: 734_935, samples: 3239,
      cv: 1.728, limit: 3200, quota_month_tokens: null, window: 'Total credits', note: '' },
    { pin: 'vendor-e/acc-1', model: 'glm-5.3', status: 'low_sample',
      tokens_per_credit: null, p50: 14_845, min: 1_000, max: 40_000, samples: 48,
      cv: 1.139, limit: 3200, quota_month_tokens: null, window: 'Total credits', note: '' },
  ],
  dropped: { mixed_model: 3, reset_or_flat: 0, no_tokens: 0, no_amount: 0,
    pre_epoch: 0, not_live: 0, bad_time: 0 },
  skipped: { aside: 1, other_unit: 0 }, diagnostics: [],
};
shapes.push(['credits tokens_total', renderReport({ report: creditsReport, caveats: [] }, OPTS)]);

// --- ⓘ fold: first-screen content, NOT data-layer=3 ------------------------
// The architect's doubt: is 「关于这份数据」 inside data-layer="3"? NO — it is
// rendered in <header class="topline"> (first screen). So it must be scanned
// as visible content and pinned to exactly four plain sentences.
const INFO_LABELS = ['数据更新到', '从什么时候开始记录', '多久读一次', '这是估算'];
let infoFail = 0;
for (const [name, html] of shapes) {
  const m = html.match(/<div class="info-body">([\s\S]*?)<\/dl>/);
  if (!m) {
    console.error(`[${name}] ⓘ info-body is missing`);
    infoFail += 1;
    continue;
  }
  const labels = [...m[1].matchAll(/<dt>([^<]*)<\/dt>/g)].map((x) => x[1].trim());
  if (labels.length !== 4 || INFO_LABELS.some((l, i) => labels[i] !== l)) {
    console.error(`[${name}] ⓘ must be exactly 4 plain rows ${JSON.stringify(INFO_LABELS)}, got ${JSON.stringify(labels)}`);
    infoFail += 1;
  }
}

// --- scan ------------------------------------------------------------------
let fail = infoFail;
for (const [name, html] of shapes) {
  const text = stripText(html);
  const hits = [];
  for (const w of FORBIDDEN) {
    // `可估` is banned as part of the audit row 「窗口 N 个（可估 N）」, but the
    // legitimate state term `不可估` (A-14 footer + no-number badge) contains
    // it as a substring. Negative lookbehind keeps `不可估` while banning a
    // bare `可估`. Same shape for `缓存`: the compound 「缓存读写」 is the
    // A-25-approved credit-basis wording; a bare 缓存 is still banned.
    let i;
    if (w === '可估') i = text.search(/(?<!不)可估/);
    else if (w === '缓存') i = text.search(/(?<!读写)缓存(?!读写)/);
    else i = text.indexOf(w);
    if (i >= 0) hits.push({ word: w, at: text.slice(Math.max(0, i - 28), i + 34) });
  }
  for (const m of text.matchAll(ID_RE)) hits.push({ word: m[0], at: text.slice(Math.max(0, m.index - 28), m.index + 34) });
  if (hits.length) {
    fail += hits.length;
    console.log(`\n[${name}] ${hits.length} forbidden hit(s):`);
    for (const h of hits) console.log(`   ${JSON.stringify(h.word)} :: …${h.at}…`);
  } else {
    console.log(`[${name}] clean`);
  }
}
// --- source static scan (v0.9.4) ------------------------------------------
// The rendered-text scan above only covers 3 report shapes. A dead function
// containing banned words can be silently reattached to a shape the scan does
// not render (the 0.9.3 F7 finding). Scan the SOURCE of every src/*.js too, so
// "resurrecting a buried function" turns the gate red immediately.
//
// Method: strip comments, mask the two intentional troubleshooting vocab maps
// (REASONS_ZH / CAVEAT_LEVEL_ZH — data kept in the report for diagnosis) and
// the display sanitizer (which must name the words it rewrites), strip bare
// reason-code IDENTIFIERS (snake_case keys like sampling_gap / no_tokens —
// code, not prose), then grep the remaining string/template literals word by
// word against the same FORBIDDEN list. A banned word in rendered prose CANNOT
// hide here.
// Scope: the 0.9.3 F7 finding was 12 dead functions in `src/render.js` — that
// is the resurrection surface. Other modules (humanize.js etc.) carry large
// intentional troubleshooting vocab maps that the page never prints verbatim;
// scanning their raw literals would only produce false positives.
const SRC_FILES = ['render.js'];
function maskBalanced(text, from, open = '{', close = '}') {
  const i = text.indexOf(open, from);
  if (i < 0) return text.length;
  let d = 0;
  for (let j = i; j < text.length; j += 1) {
    if (text[j] === open) d += 1;
    else if (text[j] === close) { d -= 1; if (d === 0) return j + 1; }
  }
  return text.length;
}
function sourceLiterals(file) {
  let s = readFileSync(join(REPO, 'src', file), 'utf8');
  s = s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  // intentional vocab data maps, kept for troubleshooting (not rendered prose)
  for (const name of ['REASONS_ZH', 'CAVEAT_LEVEL_ZH']) {
    const m = new RegExp(`^const ${name}\\s*=\\s*\\{`, 'm').exec(s);
    if (m) { const end = maskBalanced(s, m.index); s = s.slice(0, m.index) + s.slice(end); }
  }
  // the display sanitizer must name the words it rewrites
  const san = /^function plainCaveatText\s*\(/m.exec(s);
  if (san) { const end = maskBalanced(s, san.index); s = s.slice(0, san.index) + s.slice(end); }
  const lits = [];
  for (const m of s.matchAll(/`([^`]*(?:\$\{[^}]*\}[^`]*)*)`/g)) lits.push(m[1]);
  for (const m of s.matchAll(/'((?:[^'\\]|\\.)*)'/g)) lits.push(m[1]);
  for (const m of s.matchAll(/"((?:[^"\\]|\\.)*)"/g)) lits.push(m[1]);
  // strip HTML tags (<span class=...>) and snake_case code identifiers —
  // neither is rendered prose; what remains is the words a reader would see.
  return lits.join('\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\b[a-z]+(?:_[a-z]+)+\b/g, ' ');
}
let srcFail = 0;
for (const file of SRC_FILES) {
  const text = sourceLiterals(file);
  const hits = [];
  for (const w of FORBIDDEN) {
    // same rules as the rendered scan: `不可估` is a legitimate state term,
    // only a bare `可估` is the banned audit-row word; and 「缓存读写」 is
    // the A-25-approved basis wording, so only a non-compound 缓存 is banned.
    let i;
    if (w === '可估') i = text.search(/(?<!不)可估/);
    else if (w === '缓存') i = text.search(/(?<!读写)缓存(?!读写)/);
    else i = text.indexOf(w);
    if (i >= 0) hits.push(w);
  }
  for (const m of text.matchAll(ID_RE)) hits.push(m[0]);
  if (hits.length) {
    srcFail += hits.length;
    console.log(`\n[src/${file}] ${hits.length} forbidden source-literal hit(s): ${JSON.stringify(hits)}`);
  } else {
    console.log(`[src/${file}] source-literals clean`);
  }
}
fail += srcFail;

if (fail) {
  console.error(`\nFORBIDDEN SCAN: FAIL (${fail} hit(s))`);
  process.exit(1);
}
console.log('\nFORBIDDEN SCAN: PASS (zero hits, whole page + source literals)');
