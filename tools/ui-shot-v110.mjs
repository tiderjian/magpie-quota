// v1.1.0 (A-22 / D-67) screenshot source: the REAL panel — the built DaisyUI
// app.css + the layout style.css + real `renderReport()` output over the golden
// report. No gateway, no credentials, no network.
//
// The shot has to show, in one frame, the four things A-22 was about:
//   ① the three-cell KPI strip,
//   ② a CLOSED numbered card with its usage bar,
//   ③ an OPEN numbered card with the 4-cell summary grid + the 5-column
//      detail table (the fold that replaced the second totals table),
//   ④ the compact 「暂无数字」 rows for the six structural accounts.
// So exactly one card is opened (the one that has detail rows), the rest stay
// closed. Dev-only: `out/` is git-ignored and this file is not packed.
import { readFileSync, writeFileSync } from 'node:fs';
import { renderReport } from '../src/render.js';
import { estimateV2 } from '../src/estimate-v2.js';
import { loadGolden } from '../tests/helpers.js';

const OPTS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-09T12:00:00Z') };
const T0 = Date.parse('2026-12-08T00:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const PIN = 'vendor-c/acc-1';

/** A v2 account with N real intervals, so layer 3 has a table to show. */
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
report.meta = { ...(report.meta || {}), collected_at: iso(T0 + 32 * 60e3) };

const appCss = readFileSync('page/app.css', 'utf8');
const layoutCss = readFileSync('page/style.css', 'utf8');
const body = renderReport({ report, caveats: [] }, OPTS);

const html = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>订阅额度 · v1.1.0 UI shot</title>
<style>${appCss}</style><style>${layoutCss}</style></head>
<body><div class="app">${body}</div>
<div id="measure" hidden></div>
<script>
  // Screenshot-only, and it only touches the native open state — no data, no
  // formatter, nothing a reader could not do with a click:
  //  • open the FIRST card that has detail rows (the v2 card) so ③ is visible,
  //  • leave every other card closed so ② stays visible beside it,
  //  • measure the horizontal overflow at the current viewport width.
  var opened = 0;
  var cards = document.querySelectorAll('.collapse.acct');
  for (var i = 0; i < cards.length; i += 1) {
    var card = cards[i];
    if (opened === 0 && card.querySelector('table.detail-table')) {
      var cb = card.querySelector(':scope > input[type=checkbox]');
      if (cb) cb.checked = true;
      var d = card.querySelector('details.tech');
      if (d) d.open = true;
      opened += 1;
    }
  }
  var doc = document.documentElement;
  var sw = Math.max(doc.scrollWidth, document.body ? document.body.scrollWidth : 0);
  var m = document.getElementById('measure');
  m.textContent = JSON.stringify({
    innerWidth: window.innerWidth, scrollWidth: sw,
    overflow: sw - window.innerWidth, opened: opened,
    cards: cards.length,
    rows: document.querySelectorAll('.no-number-row').length,
    bars: document.querySelectorAll('.usage-bar').length,
    kpi: document.querySelectorAll('#kpi [data-kpi]').length
  });
  document.title = 'm:' + m.textContent;
</script></body></html>`;
writeFileSync('out/ui-1.1.0-shot.html', html);

// The 390 px measurement, done WITHOUT trusting the headless window: the probe
// page pins the panel to exactly 390 CSS px, so `scrollWidth` answers the only
// question that matters — does anything inside the panel need more than 390?
// (Headless Chrome's `--window-size` is not reliable for DOM-dump runs, and a
// measurement that depends on it would be an unverifiable number.)
const probe = html.replace('</head>', `<style>
  /* Pin the panel to a 390 CSS px box. The rules after it mirror the
   * @media (max-width: 640px) branch of page/style.css: headless Chrome refuses
   * a DOM-dump window narrower than 500 px, so without them the probe would
   * measure the DESKTOP layout squeezed to 390 (the ⓘ popover is absolutely
   * positioned there) — an answer to a question nobody asked. A change to that
   * media query must be mirrored here. */
  html,body{width:390px}
  .app{width:390px;max-width:390px;padding:16px 12px 40px}
  .info-body{position:static;width:auto;max-height:none;margin-top:8px}
  </style></head>`)
  .replace('</body>', `<script>
  // What "fits at 390" means, measured rather than asserted:
  //   body.scrollWidth === body.clientWidth  → the page itself does not scroll
  //                                            sideways (documentElement's own
  //                                            scrollWidth is unreliable when
  //                                            html is pinned inside a wider
  //                                            headless viewport);
  //   strays: elements sticking out of the panel that are NOT inside a
  //           deliberate scroll box — those are the real defects.
  (function () {
    var app = document.querySelector('.app');
    var body = document.body;
    function inScrollBox(el) {
      for (var p = el.parentElement; p && p !== app; p = p.parentElement) {
        var ox = getComputedStyle(p).overflowX;
        if (ox === 'auto' || ox === 'scroll' || ox === 'hidden') return true;
      }
      return false;
    }
    var strays = [];
    app.querySelectorAll('*').forEach(function (el) {
      var r = el.getBoundingClientRect();
      if (r.right > 391 && !inScrollBox(el)) {
        strays.push(el.tagName + '.' + String(el.className || '').slice(0, 30)
          + '@' + Math.round(r.right));
      }
    });
    var boxes = [];
    app.querySelectorAll('table').forEach(function (t) {
      var box = t.parentElement;
      boxes.push({ table: t.scrollWidth, box: box.clientWidth, scrolls: box.scrollWidth > box.clientWidth });
    });
    document.getElementById('measure').textContent = JSON.stringify({
      app: app.clientWidth,
      bodyClient: body.clientWidth, bodyScroll: body.scrollWidth,
      overflow: body.scrollWidth - body.clientWidth,
      strays: strays.slice(0, 6), scrollBoxes: boxes,
      counts: { cards: app.querySelectorAll('.collapse.acct').length,
        rows: app.querySelectorAll('.no-number-row').length,
        bars: app.querySelectorAll('.usage-bar').length,
        kpi: app.querySelectorAll('#kpi [data-kpi]').length }
    });
  })();
  </script></body>`);
writeFileSync('out/ui-1.1.0-probe.html', probe);

console.log('wrote out/ui-1.1.0-shot.html', Buffer.byteLength(html), 'bytes');
console.log('wrote out/ui-1.1.0-probe.html', Buffer.byteLength(probe), 'bytes');
console.log('v2 headline:', acc.quota_month, 'intervals:', (acc.intervals_detail || []).length,
  'current_used_pct:', acc.current_used_pct);
