// v1.4.0 (A-25 / D-70) screenshot source: the REAL panel — built app.css +
// style.css + real renderReport() output, on the golden report with a credits
// block that carries the NEW tokens_total basis: entries shaped like the
// 2026-12-14 production measurement (p50 334k/14.8k on deepseek/glm, CV far
// above the gate, so every entry is an observed distribution — no rate).
// No gateway, no credentials, no network.
//
// The frame must show, in one panel: the KPI strip, the credit card(s) with
// model rows at the new p50 magnitudes, the layer-3 fold opened with the new
// basis sentence 「口径：输入 + 输出 + 缓存读写（网关内全部 token）」, and the
// key-account token cards unchanged. Both widths shoot this full panel.
import { readFileSync, writeFileSync } from 'node:fs';
import { renderReport } from '../src/render.js';
import { loadGolden } from '../tests/helpers.js';

const OPTS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-09T12:00:00Z') };

// the 2026-12-14 production measurement (epoch 2026-12-09T03:56:38Z): every
// entry's CV is 0.67–2.61, far above the 0.3 gate — observed distribution only
const PROD = [
  { pin: 'vendor-e/acc-1', model: 'deepseek-v4.1-flash', p50: 333_823, min: 131, max: 734_935, samples: 746, cv: 1.728 },
  { pin: 'vendor-e/acc-1', model: 'glm-5.3', p50: 14_845, min: 500, max: 60_000, samples: 48, cv: 1.139 },
  { pin: 'vendor-e/acc-1', model: 'hy4flash-free', p50: 77_634, min: 20_000, max: 200_000, samples: 12, cv: 1.066 },
  { pin: 'vendor-e/acc-3', model: 'deepseek-v4.1-flash', p50: 424_862, min: 100_000, max: 900_000, samples: 6, cv: 0.698 },
  { pin: 'vendor-e/acc-4', model: 'deepseek-v4.1-flash', p50: 300_563, min: 50_000, max: 800_000, samples: 150, cv: 1.431 },
  { pin: 'vendor-e/acc-4', model: 'glm-5.3', p50: 20_618, min: 8_000, max: 50_000, samples: 10, cv: 0.673 },
  { pin: 'vendor-e/acc-5', model: 'deepseek-v4.1-flash', p50: 407_635, min: 120_000, max: 900_000, samples: 108, cv: 0.755 },
  { pin: 'vendor-e/acc-5', model: 'hy4flash-free', p50: 323_486, min: 300_000, max: 350_000, samples: 2, cv: 0.000 },
];

const report = structuredClone(loadGolden());
report.credits = {
  method: 'credit-equivalent-tokens-total-v1',
  gate: { samples: 3, cv_max: 0.3 },
  basis: 'in+out+cache (tokens_total)',
  entries: PROD.map((e) => ({
    ...e, status: 'low_sample', tokens_per_credit: null,
    limit: 3200, quota_month_tokens: null, window: 'Total credits', note: '',
  })),
  dropped: { mixed_model: 8, reset_or_flat: 4, no_tokens: 0, no_amount: 0,
    pre_epoch: 0, not_live: 0, bad_time: 0 },
  skipped: { aside: 0, other_unit: 0 },
  diagnostics: [],
  ready: false,
};

const appCss = readFileSync('page/app.css', 'utf8');
const layoutCss = readFileSync('page/style.css', 'utf8');
// open the credit cards' layer-3 folds: the task's screenshot must SHOW the
// new basis sentence 「口径：输入 + 输出 + 缓存读写（网关内全部 token）」, and
// that sentence lives behind the fold. v1.2.2's tooling did the same with
// `<details open>` for the badges; here the folds are the renderer's own
// markup, so the shot source opens them after rendering.
const body = renderReport({ report, caveats: [] }, OPTS)
  .replace(/<details class="collapse collapse-arrow tech" data-layer="3">/g,
    '<details class="collapse collapse-arrow tech" data-layer="3" open>');

const html = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>订阅额度 · v1.4.0 UI shot</title>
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
    basisSentence: (document.body.textContent.match(/口径：输入 \\+ 输出 \\+ 缓存读写（网关内全部 token）/g) || []).length,
    oldWording: (document.body.textContent.match(/cache 不计费|in\\+out/g) || []).length,
    medians: [...document.querySelectorAll('.credit-card .collapse-title')].map((c) =>
      c.textContent.replace(/\\s+/g, ' ').trim()).slice(0, 6)
  });
  document.title = 'm:' + m.textContent;
</script></body></html>`;
writeFileSync('out/ui-1.4.0-shot.html', html);
console.log('wrote out/ui-1.4.0-shot.html', Buffer.byteLength(html), 'bytes');
