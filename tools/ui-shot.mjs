// v0.9.5 (A-20) screenshot source: one offline HTML with the REAL panel CSS
// and REAL renderReport output — a top stat line, a with-number card whose
// 统计明细 fold is open (detail table + total row), and no-number cards.
// No gateway, no credentials: the data is the committed golden report plus one
// constructed v2 account carrying precomputed intervals. Dev-only (not packed).
import { readFileSync, writeFileSync } from 'node:fs';
import { renderReport } from '../src/render.js';
import { estimateV2 } from '../src/estimate-v2.js';
import { loadGolden } from '../tests/helpers.js';
import { VERSION } from '../src/version.js';

const OPTS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-09T12:00:00Z') };
const T0 = Date.parse('2026-12-08T00:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const PIN = 'vendor-c/acc-1'; // golden v1 card here has no number → v2 card replaces it (D-33)

// A with-number v2 account with 5 real intervals so the detail table has body.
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
// Golden report supplies the top stat line + several no-number cards. Attach a
// with-number v2 account on top so renderReport draws both kinds on one page.
const report = structuredClone(loadGolden());
report.v2 = {
  method: 'v2-cumulative-live', gate: { intervals: 1, sum_delta_gt: 0 },
  basis: 'tokens_total', interval_seconds: 65, accounts: [acc],
  source_excluded_totals: {}, ready: true,
};
// Show the constructed data's own "as of" time on the stat line, consistently.
report.meta = { ...(report.meta || {}), collected_at: iso(T0 + 22 * 60e3) };

const css = readFileSync('page/style.css', 'utf8');
const body = renderReport({ report, caveats: [] }, OPTS);
const html = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>v0.9.5 UI shot</title><style>${css}</style></head>
<body><main class="app">${body}</main>
<script>
  // Screenshot-only: open every card and every 统计明细 fold so the detail
  // table and total row are visible in the full-page capture.
  document.querySelectorAll('details').forEach(function (d) { d.open = true; });
</script></body></html>`;
writeFileSync('out/ui-0.9.5-shot.html', html);
console.log('wrote out/ui-0.9.5-shot.html', Buffer.byteLength(html), 'bytes');
console.log('v2 headline:', acc.quota_month, 'intervals:', (acc.intervals_detail || []).length);
