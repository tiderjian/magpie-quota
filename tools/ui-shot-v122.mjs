// v1.2.2 (A-23 ⑫) screenshot source: the REAL panel — the built
// DaisyUI app.css + the layout style.css + real `renderReport()` output.
// No gateway, no credentials, no network.
//
// The frame has to show, in one viewport:
//   ① a CREDIT card WITH model rows (vendor-e/acc-1, credits entry present),
//   ② a CREDIT card with NO gateway token rows (vendor-e/acc-2: main window
//      2200 @ 59.49%, no credits entry — the A-23 ⑫ production case), and
//   ③ a READ-FAILED (401) card whose layer 1 says re-login and nothing else.
// The KPI strip therefore reads 出数账号 2 / 共 3 个账号 · 读取失败 1.
// BOTH widths shoot this one full panel (A-23 ⑪): no cards-only variant.
// The panel is taller than the viewports, so the CDP tool also captures
// full-page shots and reports the page height.
import { readFileSync, writeFileSync } from 'node:fs';
import { renderReport } from '../src/render.js';
import { loadGolden } from '../tests/helpers.js';

const OPTS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-09T12:00:00Z') };
const vendor-a = 'vendor-a/acc-1';
const CREDIT = 'vendor-e/acc-1';
const CREDIT_NO_ROWS = 'vendor-e/acc-2';
const FAIL = 'vendor-e/acc-5';
const ERR401 = 'vendor-e refused this account sign-in (401); refresh token revoked';

const golden = loadGolden();
const keep = new Set([CREDIT, CREDIT_NO_ROWS]);
const report = structuredClone(golden);
report.accounts = report.accounts.filter((a) => keep.has(a.pin));
report.monthly = report.monthly.filter((m) => keep.has(m.pin));
report.windows = report.windows.filter((w) => keep.has(w.pin));
report.models = (report.models || []).filter((m) => keep.has(m.pin));
report.diagnostics = (report.diagnostics || []).filter((d) => keep.has(d.pin));
for (const w of report.windows) {
  if (w.pin === CREDIT && w.name === 'Total credits') { w.limit = 3600; w.used_pct = 44.78; }
  // production acc-2 shape: 2200 @ 59.49% -> 1,309 used; deliberately NO
  // credits entry for this pin below (zero gateway token rows).
  if (w.pin === CREDIT_NO_ROWS && w.name === 'Total credits') { w.limit = 2200; w.used_pct = 59.49; }
}
report.credits = {
  method: 'credit-equivalent-in-out-v1',
  entries: [
    { pin: CREDIT, model: 'deepseek-v4.1-flash', status: 'low_sample', tokens_per_credit: null, p50: 12_500, min: 131, max: 734_935, samples: 3239, cv: 2.59, limit: 3600, quota_month_tokens: null, window: 'Total credits', note: '' },
    { pin: CREDIT, model: 'hy4flash-free', status: 'accumulating', tokens_per_credit: null, p50: 9_000, min: 8_000, max: 10_000, samples: 2, cv: null, limit: 3600, quota_month_tokens: null, window: 'Total credits', note: '' },
  ],
  diagnostics: [],
};
report.accounts.push({ pin: FAIL, provider: 'vendor-e', kind: 'account', on: true, plan: 'Free plan', label_alias: 'acc-5' });
report.monthly.push({
  pin: FAIL, status: 'not_estimable', quota_month: null, quota_month_low: null,
  quota_month_high: null, reasons: ['window_failed', 'primary_window_unusable'],
  confidence: 'none', reference_only: true, source_mult: null, basis_window: null,
});
report.diagnostics.push({ code: 'window_failed', level: 'error', pin: FAIL, detail: ERR401 });

const appCss = readFileSync('page/app.css', 'utf8');
const layoutCss = readFileSync('page/style.css', 'utf8');
const body = renderReport({ report, caveats: [] }, OPTS);

const html = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>订阅额度 · v1.2.2 UI shot</title>
<style>${appCss}</style><style>${layoutCss}</style></head>
<body><div class="app">${body}</div>
<div id="measure" hidden></div>
<script>
  var doc = document.documentElement;
  var sw = Math.max(doc.scrollWidth, document.body ? document.body.scrollWidth : 0);
  var m = document.getElementById('measure');
  m.textContent = JSON.stringify({
    innerWidth: window.innerWidth, scrollWidth: sw,
    overflow: sw - window.innerWidth,
    creditCards: document.querySelectorAll('.credit-card').length,
    readFailedCards: document.querySelectorAll('.read-failed-card').length,
    compactRows: document.querySelectorAll('.no-number-row').length
  });
  document.title = 'm:' + m.textContent;
</script></body></html>`;
writeFileSync('out/ui-1.2.2-shot.html', html);
console.log('wrote out/ui-1.2.2-shot.html', Buffer.byteLength(html), 'bytes');
