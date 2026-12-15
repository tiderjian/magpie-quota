// Bake the panel into a single offline HTML file, from a report on disk.
//
// The panel is normally served by the plugin's own service, one fetch away from
// the browser. A preview is the opposite: one file, no network, no JavaScript —
// the same markup from the same `renderReport()` and the same stylesheet, with
// the report's real numbers already in it. That is what a reviewer (or the user)
// can open on a desktop, drop into chat, or keep after the service is gone.
//
//   bun tools/preview.mjs --report out/report.json --out out/preview
//
// Two files come out:
//   panel-<version>.html   the real panel, with the real data
//   states-<version>.html  the same card in its three states (可信 / 参考 / 不可估)
//                          from constructed samples, labelled as such — the real
//                          report may have no 可信 card at all on a given day,
//                          and a UI review needs to see all three
//
// Nothing here talks to a gateway: the input is a report JSON file.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderAccountCard, renderReport } from '../src/render.js';
import { VERSION } from '../src/version.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');

const arg = (name, dflt = null) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
};

const reportPath = arg('report', join(REPO, 'out', 'report.json'));
const caveatsPath = arg('caveats', join(REPO, 'data', 'caveats.json'));
const outDir = arg('out', join(REPO, 'out', 'preview'));
const tz = Number(arg('tz', '480')); // +08:00: the host the panel runs on
const nowMs = Number(arg('now', '0')) || Date.now();

const raw = JSON.parse(readFileSync(reportPath, 'utf8'));
const report = raw.report || raw;
let caveats = [];
try {
  const file = JSON.parse(readFileSync(caveatsPath, 'utf8'));
  const reviewedAt = file.reviewed_at || null;
  const source = file.source || null;
  caveats = Object.entries(file.accounts || {})
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([pin, entry]) => ({ pin, ...entry, reviewed_at: reviewedAt, source }));
} catch {
  caveats = [];
}

const options = { tzOffsetMinutes: tz, nowMs };
const css = readFileSync(join(REPO, 'page', 'style.css'), 'utf8');

// F-2 (v0.5.4): the header facts, read where they actually are.
//
// The preview used to look only in `report.meta` and print `?` / `0 个账号` /
// `采样时刻 —` when they were elsewhere — and a `/summary` answer (or any body
// that carries `counts` and `collected_at` at the top level) put them exactly
// there, so a real report previewed as "—, ? 行, 0 个账号". Nothing in the panel
// was wrong; the one line a reviewer reads first was. So: both shapes, and when
// a fact is really missing it says 未知 — never `?`, never `0` (zero rows and
// "nobody recorded the row count" are different things).
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const meta = isObj(report.meta) ? report.meta : {};
const counts = isObj(meta.counts) ? meta.counts : (isObj(report.counts) ? report.counts : {});
const fact = (...vals) => {
  for (const v of vals) {
    if (v !== null && v !== undefined && v !== '') return v;
  }
  return null;
};
const countText = (v, unit) => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return Number.isFinite(n) ? `${Number(n)} ${unit}` : null;
};
const collectedAt = fact(meta.collected_at, report.collected_at, raw.collected_at,
  raw.built_at, report.built_at);
const rowsText = countText(fact(counts.rows, report.rows), '行');
const accountsText = countText(fact(counts.accounts, report.accounts_total), '个账号');
const gatewayVersion = ((isObj(meta.source) ? meta.source : {}) || {}).version
  || (isObj(report.gateway) ? report.gateway.version : null)
  || (isObj(raw.gateway) ? raw.gateway.version : null) || null;

function page({ title, note, body }) {
  return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
${css}
/* preview-only chrome: this box does not exist in the installed panel */
.preview-note {
  max-width: 62rem;
  margin: 16px auto -4px;
  padding: 8px 12px;
  font-size: 12px;
  color: #5b6474;
  background: #fff;
  border: 1px dashed #c8ccd6;
  border-radius: 8px;
}
.preview-note b { color: #1d2330; }
.demo-label { max-width: 62rem; margin: 26px auto 0; font-size: 13px; color: #5b6474; }
</style>
</head>
<body>
<div class="preview-note">${note}</div>
${body}
</body>
</html>
`;
}

const note = arg('note', null) || (`<b>离线预览</b> · 数据来自 ${gatewayVersion ? `magpie ${gatewayVersion}` : '网关'} 的一次真实快照`
  + `（采样时刻 ${collectedAt || '未知'}，${rowsText || '行数未知'}，${accountsText || '账号数未知'}）· `
  + `点卡片展开「为什么」，点「技术细节」看全部表格与原因码 · `
  + `装到 magpie 后这一条提示不存在。`);

const body = `<main class="app">${renderReport({ report, caveats }, options)}</main>`;
mkdirSync(outDir, { recursive: true });
const panelFile = join(outDir, `panel-${VERSION}.html`);
writeFileSync(panelFile, page({ title: `订阅额度（离线预览 ${VERSION}）`, note, body }));

// ---- the same card in its three states, from constructed samples ----
const windowOf = (tokens, pct) => ({
  pin: 'demo/acc-1', name: 'Month', start: '2026-11-06T00:00:00Z', start_source: 'vendor_deduced',
  resets_at: '2026-12-06T00:00:00Z', used_pct: pct, f: pct / 100, tokens_io: tokens,
  calls: 12345, calls_non_success: 3, whole: tokens / (pct / 100), whole_low: null, whole_high: null,
  status: 'ok', reasons: [], interval: null,
});

const trusted = {
  pin: 'demo-trusted/acc-1', status: 'ok', reference_only: false, confidence: 'direct',
  quota_month: 180_000_000, quota_month_low: 172_000_000, quota_month_high: 188_000_000,
  basis_window: 'Month', source_mult: 1, normalisation_assumed: false, reasons: [],
  consistency: { verdict: 'agree', ratio: 1.01, window_method_whole: 178_200_000 },
  stability: { verdict: 'stable', ratio: 1.06 },
  interval: { n: 48, sum_delta: 0.51, sum_tokens: 91_800_000, whole: 180_000_000, band_low: 172_000_000, band_high: 188_000_000 },
};
const reference = {
  pin: 'demo-reference/acc-1', status: 'ok', reference_only: true, confidence: 'conflict',
  quota_month: 169_714_861.458333, quota_month_low: 53_563_075, quota_month_high: 170_535_214.583333,
  basis_window: 'Month', source_mult: 1, normalisation_assumed: false,
  reasons: ['instance_dispersion', 'rate_unstable'],
  basis_note: '区间前半段速率与后半段相差 1.5161x（>0.2），期内速率不稳定，该数字仅作参考，不是整月额度',
  consistency: { verdict: 'agree', ratio: 1.005, window_method_whole: 168_825_409.183673 },
  stability: { verdict: 'conflict', ratio: 1.516131, reason: 'rate_unstable', first: { n: 32, rate: 136_064_388 }, second: { n: 32, rate: 206_291_463 } },
  interval: { n: 64, sum_delta: 0.96, sum_tokens: 162_926_267, whole: 169_714_861.458, band_low: 53_563_075, band_high: 170_535_214.583 },
};
const unknown = {
  pin: 'demo-unknown/acc-1', status: 'not_estimable', reference_only: true, confidence: 'none',
  quota_month: null, quota_month_low: null, quota_month_high: null,
  basis_window: null, source_mult: null, reasons: ['no_quota_card'],
};

// ④ the account this release is about: a 7-day window that just rolled over.
// Its numbers are the real ones from the committed snapshot's vendor-b account
// (36 intervals, 86% used, 3.47M tokens in the finished instance).
const rolled = {
  pin: 'demo-rolled/acc-1', status: 'not_estimable', reference_only: true, confidence: 'none',
  quota_month: null, quota_month_low: null, quota_month_high: null,
  source_window: '7 days', source_mult: 5,
  reasons: ['too_few_intervals', 'f_zero', 'primary_window_unusable'],
  interval: {
    n: 0, sum_delta: 0, sum_tokens: 0, whole: null, scope: 'current_instance',
    current_instance: '2026-12-18T02:02:10Z',
    instance_series: [{
      instance: '2026-12-11T02:02:10Z', n: 36, sum_delta: 0.86,
      sum_tokens: 3_472_534, whole: 4_037_830.232558,
    }],
  },
};

const demoCard = (monthly, note, account = {}, windows = []) => `
  <p class="demo-label"><b>${note}</b></p>
  <div class="cards">${renderAccountCard(monthly, windows, [], account, null, options)}</div>`;

const demoBody = `<main class="app">
  <header class="topline">
    <h1 class="topline-text">三种状态示例（构造样本，不是真实数据）</h1>
  </header>
  ${demoCard(trusted, '① 有可信数：徽章「可信」，绿；中间是大字月额度 + 区间；卡底一句话',
    { provider: 'demo-trusted', kind: 'key', on: true }, [windowOf(91_800_000, 98)])}
  ${demoCard(reference, '② 只有参考数：徽章「参考」，琥珀；数字照给，卡底说明为什么只作参考',
    { provider: 'demo-reference', kind: 'key', on: true }, [windowOf(162_926_267, 96)])}
  ${demoCard(unknown, '③ 不可估：徽章「不可估」，灰；中间不出现数字也不出现 —，卡底一句原因',
    { provider: 'demo-unknown', kind: 'key', on: true }, [])}
  ${demoCard(rolled, '④ 不可估但刚重置：主位置仍无数字，底下多一行灰字「上一期约 …（…重置，仅供参考）」——上一期不是本期',
    { provider: 'demo-rolled', kind: 'subscription', on: true }, [])}
</main>`;

const statesFile = join(outDir, `states-${VERSION}.html`);
writeFileSync(statesFile, page({
  title: `订阅额度：三种状态（${VERSION}）`,
  note: '<b>状态示例</b> · 三个构造样本，只为展示徽章与折叠结构；真实数字见 panel 预览。',
  body: demoBody,
}));

process.stdout.write(`${panelFile}\n${statesFile}\n`);
