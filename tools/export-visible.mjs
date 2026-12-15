// Export visible plain text for the two states the user asked to see:
//   1. v1 no-number (fresh-epoch style: cards say 积累中 / 没有数字)
//   2. v2 with-number (统计明细 table with rows + 合计行)
// Writes out/visible-v1-no-number.txt and out/visible-v2-has-number.txt.
import { writeFileSync } from 'node:fs';
import { renderReport } from '../src/render.js';
import { estimateV2 } from '../src/estimate-v2.js';
import { loadGolden } from '../tests/helpers.js';

const OPTS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-09T12:00:00Z') };
const T0 = Date.parse('2026-12-08T00:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const PIN = 'vendor-a/acc-1';

// strip HTML to visible lines: block tags -> newline, cells -> " | "
function visibleText(html) {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/g, '')
    .replace(/<\/(div|p|li|tr|h1|h2|h3|h4|summary|details|dl|table|thead|tbody)>/g, '\n')
    .replace(/<\/(th|td|dt|dd)>/g, ' | ')
    .replace(/<br\s*\/?>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .split('\n').map((l) => l.replace(/\s*\|\s*/g, ' | ').replace(/\s{2,}/g, ' ').trim())
    .filter((l) => l && l !== '|').join('\n')
    .replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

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
      in: 1000 + i, out: 200, cache_read: 33, cache_write: 0, status: 200 });
  }
  const snap = { collected_at: iso(T0 + lefts.length * 60e3), rows,
    history: [{ pin: PIN, lines: [{ name: 'Month', points }] }] };
  const rep = { windows: [{ pin: PIN, name: 'Month', month_mult: 5, month_quota_excluded: null }], monthly: [] };
  return estimateV2(snap, rep, { startUs: (T0 - 1000) * 1000, intervalSeconds: 65 }).accounts[0];
}

// --- state 1: v1 no-number (fresh epoch: all v1 cards with no month number) ---
const g = loadGolden();
const fresh = structuredClone(g);
// A-19 ⑭ (v0.9.3): a structural no-number card (按量额度 / 没有额度窗口) is
// NEVER an accumulating card — it has nothing to accumulate. Keep its real
// status and reasons; only priced cards wait for the fresh epoch to fill up.
const STRUCTURAL = ['amount_window', 'no_quota_card', 'account_without_quota_card',
  'no_interval_source'];
fresh.monthly = fresh.monthly.map((m) => {
  const structural = (m.reasons || []).some((r) => STRUCTURAL.includes(r));
  return {
    ...m,
    status: structural ? m.status : 'accumulating',
    quota_month: null,
    quota_month_low: null, quota_month_high: null,
    confidence: 'none', reference_only: true,
    interval: null, // a fresh-epoch card has no priced interval batch yet
  };
});
fresh.v2 = null;
// a fresh-epoch report has no per-model month shares yet either
fresh.models = (fresh.models || []).map((m) => ({ ...m, monthly_share: null }));
const v1Html = renderReport({ report: fresh }, OPTS);
writeFileSync('out/visible-v1-no-number.txt', visibleText(v1Html));

// --- state 2: v2 with-number (统计明细 table with 3 real intervals) ---
const acc = v2WithDetail(3);
const v2Report = {
  meta: { collected_at: iso(T0), counts: { accounts: 1, accounts_estimable: 0 },
    tokens_basis: 'tokens_total', snapshot_complete: true },
  accounts: [{ pin: PIN, provider: 'vendor-a', kind: 'key', on: true }],
  windows: [], models: [], diagnostics: [],
  monthly: [{ pin: PIN, status: 'accumulating', quota_month: null,
    quota_month_low: null, quota_month_high: null, reasons: ['epoch_accumulating'],
    confidence: 'none', reference_only: true, source_mult: null, basis_window: null }],
  v2: { method: 'v2-cumulative-live', gate: { intervals: 1, sum_delta_gt: 0 },
    basis: 'tokens_total', interval_seconds: 65, accounts: [acc],
    source_excluded_totals: {}, ready: true },
};
const v2Html = renderReport({ report: v2Report }, OPTS);
writeFileSync('out/visible-v2-has-number.txt', visibleText(v2Html));

console.log('wrote out/visible-v1-no-number.txt and out/visible-v2-has-number.txt');
console.log('v1 bytes:', Buffer.byteLength(visibleText(v1Html)));
console.log('v2 bytes:', Buffer.byteLength(visibleText(v2Html)));
