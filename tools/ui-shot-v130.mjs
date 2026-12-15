// v1.3.0 (A-24 / D-69) screenshot source: the REAL panel — built app.css +
// style.css + real renderReport() output, on a report that carries
// display_name for the five production vendor-e accounts (账号戊, 账号甲,
// 账号丁, 账号丙, 账号乙) plus a named token card and a 401 read-failed card.
// No gateway, no credentials, no network.
//
// The frame must show, in one panel: the KPI strip, FOUR credit cards headed
// by real names with the alias on the second line, ONE read-failed card headed
// 账号乙, and one token card headed by a key account's pin (unchanged, proving
// kind=key keeps its masked identity). Both widths shoot this full panel.
import { readFileSync, writeFileSync } from 'node:fs';
import { renderReport } from '../src/render.js';
import { loadGolden } from '../tests/helpers.js';

const OPTS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-09T12:00:00Z') };
const FAIL = 'vendor-e/acc-5';
const ERR401 = 'vendor-e refused this account sign-in (401); refresh token revoked';

const golden = loadGolden();
// alias -> real name, exactly as production resolves it (2026-12-12 19:15):
// acc-1 账号甲, acc-2 账号乙, acc-3 账号丙, acc-4 账号丁, acc-5 账号戊 (401).
const NAMES = {
  'vendor-e/acc-1': '账号甲',
  'vendor-e/acc-2': '账号乙',
  'vendor-e/acc-3': '账号丙',
  'vendor-e/acc-4': '账号丁',
};
const report = structuredClone(golden);
for (const a of report.accounts) {
  if (NAMES[a.pin]) a.display_name = NAMES[a.pin];
}
report.diagnostics = (report.diagnostics || []).filter((d) => d && d.pin !== FAIL);
report.accounts.push({ pin: FAIL, provider: 'vendor-e', kind: 'account', on: true,
  plan: 'Free plan', label_alias: 'acc-5', display_name: '账号戊' });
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
<title>订阅额度 · v1.3.0 UI shot</title>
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
    cardTitles: [...document.querySelectorAll('.acct-name')].map((el) => el.textContent.trim()).slice(0, 24)
  });
  document.title = 'm:' + m.textContent;
</script></body></html>`;
writeFileSync('out/ui-1.3.0-shot.html', html);
console.log('wrote out/ui-1.3.0-shot.html', Buffer.byteLength(html), 'bytes');
