// v1.0.1 (A-21⑨) screenshot source: the REAL panel with the built DaisyUI
// app.css + the 40-line layout style.css, and REAL renderReport output. One
// with-number v2 card (its collapse checkbox CHECKED so 统计明细 + 合计行 show),
// top `stats` block, and no-number cards. No gateway, no credentials: golden
// report + one constructed v2 account. Dev-only (not packed).
import { readFileSync, writeFileSync } from 'node:fs';
import { renderReport } from '../src/render.js';
import { estimateV2 } from '../src/estimate-v2.js';
import { loadGolden } from '../tests/helpers.js';

const OPTS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-09T12:00:00Z') };
const T0 = Date.parse('2026-12-08T00:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const PIN = 'vendor-c/acc-1';

function v2WithDetail(count) {
  const lefts = [100];
  for (let k = 1; k <= count + 1; k += 1) lefts.push(100 - k, 100 - k, 100 - k);
  const points = lefts.map((l, i) => ({
    at: iso(T0 + i * 60e3), left: l, source: 'live',
    resets_at: '2027-01-01T00:00:00Z', start_source: 'vendor_deduced',
  }));
  const rows = [];
  for (let i = 0; i < lefts.length - 1; i += 1) {
    rows.push({ t: iso(T0 + (i + 0.5) * 60e3), pin: PIN, model: 'k3.1-pro',
      in: 1000 + i * 7, out: 200, cache_read: 33, cache_write: 0, status: 200 });
  }
  const snap = { collected_at: iso(T0 + lefts.length * 60e3), rows,
    history: [{ pin: PIN, lines: [{ name: 'Month', points }] }] };
  const rep = { windows: [{ pin: PIN, name: 'Month', month_mult: 5, month_quota_excluded: null }], monthly: [] };
  return estimateV2(snap, rep, { startUs: (T0 - 1000) * 1000, intervalSeconds: 65 }).accounts[0];
}

const acc = v2WithDetail(5);
const report = structuredClone(loadGolden());
report.v2 = {
  method: 'v2-cumulative-live', gate: { intervals: 1, sum_delta_gt: 0 },
  basis: 'tokens_total', interval_seconds: 65, accounts: [acc],
  source_excluded_totals: {}, ready: true,
};
report.meta = { ...(report.meta || {}), collected_at: iso(T0 + 22 * 60e3) };

const appCss = readFileSync('page/app.css', 'utf8');
const layoutCss = readFileSync('page/style.css', 'utf8');
const body = renderReport({ report, caveats: [] }, OPTS);
const html = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>订阅额度 · v1.0.1 UI shot</title>
<style>${appCss}</style><style>${layoutCss}</style></head>
<body><main class="app">${body}</main>
<script>
  // Screenshot-only: check the with-number v2 card's collapse so its
  // 统计明细 fold + 合计行 are visible; leave the other cards closed so the
  // first screen stays a first screen. The v2 card is the one whose fold
  // contains table.detail-table. Also open that inner details fold.
  document.querySelectorAll('.collapse.acct').forEach(function (card) {
    if (card.querySelector('table.detail-table')) {
      var cb = card.querySelector(':scope > input[type=checkbox]');
      if (cb) cb.checked = true;
      var d = card.querySelector('details.tech');
      if (d) d.open = true;
    }
  });
</script></body></html>`;
writeFileSync('out/ui-1.0.1-shot.html', html);
console.log('wrote out/ui-1.0.1-shot.html', Buffer.byteLength(html), 'bytes');
console.log('v2 headline:', acc.quota_month, 'intervals:', (acc.intervals_detail || []).length);
