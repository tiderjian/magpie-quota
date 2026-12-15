// v1.2.0 (A-23) screenshot source: the REAL panel — the built DaisyUI
// app.css + the layout style.css + real `renderReport()` output. No gateway,
// no credentials, no network.
//
// The frame has to show, in one viewport:
//   ① a CREDIT card with its model rows on the first screen,
//   ② a READ-FAILED (401) card whose layer 1 says re-login and nothing else.
// The report is trimmed to those two accounts (golden rows for the credit
// account, a production-shaped credits block + error diagnostic) so both
// fit the desktop viewport. The narrow frame uses the cards-only variant
// written below (full panel measured 970px at 390 CSS px).
import { readFileSync, writeFileSync } from 'node:fs';
import { renderReport, renderCreditCard, renderReadFailedCard } from '../src/render.js';
import { loadGolden } from '../tests/helpers.js';

const OPTS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-09T12:00:00Z') };
const vendor-a = 'vendor-a/acc-1';
const CREDIT = 'vendor-e/acc-1';
const FAIL = 'vendor-e/acc-5';
const ERR401 = 'vendor-e refused this account sign-in (401); refresh token revoked';

const golden = loadGolden();
const keep = new Set([CREDIT]);
const report = structuredClone(golden);
report.accounts = report.accounts.filter((a) => keep.has(a.pin));
report.monthly = report.monthly.filter((m) => keep.has(m.pin));
report.windows = report.windows.filter((w) => keep.has(w.pin));
report.models = (report.models || []).filter((m) => keep.has(m.pin));
report.diagnostics = (report.diagnostics || []).filter((d) => keep.has(d.pin));
for (const w of report.windows) {
  if (w.pin === CREDIT && w.name === 'Total credits') { w.limit = 3600; w.used_pct = 44.78; }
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
<title>订阅额度 · v1.2.0 UI shot</title>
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
writeFileSync('out/ui-1.2.0-shot.html', html);
console.log('wrote out/ui-1.2.0-shot.html', Buffer.byteLength(html), 'bytes');

// Narrow variant: the full panel (header + KPI stack + both cards) measures
// 970px tall at 390 CSS px, so a 390x844 viewport cannot hold the 401 card.
// This second page is the same two real cards rendered by the same
// functions (the states.mjs precedent: card-level pages), headed only by
// the panel container — it exists so the narrow frame can contain both
// cards at their real width instead of cropping one away.
const creditMonthly = report.monthly.find((m) => m.pin === CREDIT);
const failMonthly = report.monthly.find((m) => m.pin === FAIL);
const narrowBody = `<main class="cards">`
  + renderCreditCard(creditMonthly, report.windows.filter((w) => w.pin === CREDIT),
    report.credits.entries, OPTS)
  + renderReadFailedCard(failMonthly, ERR401, OPTS)
  + `</main>`;
const narrowHtml = html.replace(`<div class="app">${body}</div>`, `<div class="app">${narrowBody}</div>`);
writeFileSync('out/ui-1.2.0-shot-narrow.html', narrowHtml);
console.log('wrote out/ui-1.2.0-shot-narrow.html', Buffer.byteLength(narrowHtml), 'bytes');
