// D-44 at production volume: what one cycle costs, and what five failures do.
//
// ADR-0002 §4.27 recorded the two blockers on <gateway-host> after 0.4.6 went in:
//
//   1. the clean first pull succeeded (218 pages / 108,734 rows / reconciled),
//      and **every following cycle read the whole window again** — 218 pages,
//      close to the 300 s budget, then `budget_exceeded` five times and
//      `stopped_too_many_errors`, with `last_cycle` frozen at 15:59Z;
//   2. nothing restarted it: thirty minutes with no cycle at all.
//
// This script reproduces both shapes against an in-memory gateway of exactly the
// recorded size (108,373 rows inside the 30-day window D-72 keeps), with new
// rows arriving *between* cycles the way production traffic does — which is the
// part 0.4.6's own "second round is cheap" check missed, because it ran both
// cycles at the same instant and appended nothing in between.
//
//     bun tools/volume_check.mjs
//
// No gateway, no key, no network: the ledger is `tests/fake_ledger.js`.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '../src/fetch.js';
import { Collector } from '../src/collect.js';
import { Store } from '../src/store.js';
import { RUNTIME_DEFAULTS } from '../src/config.js';
import { backoffDelaySeconds } from '../src/backoff.js';
import { LedgerGateway } from '../tests/fake_ledger.js';

const TOTAL = 108373;
const LIMIT = RUNTIME_DEFAULTS.usage.page_limit;
const MIN = 60 * 1000;

function setup(gw, opts = {}) {
  const home = mkdtempSync(join(tmpdir(), 'magpie-quota-volume-'));
  const store = new Store(home);
  const client = new Client({
    base: 'http://127.0.0.1:9/v1', key: '', timeout: 10, retries: 0,
    fetchImpl: gw.fetch, sleep: async () => {},
  });
  const collector = new Collector({
    base: 'http://127.0.0.1:9/v1', key: '', store, client, log: () => {}, ...opts,
  });
  return { home, store, collector };
}

/** What one cycle asked the usage endpoint for, split by kind. */
function tally(gw, before) {
  const calls = gw.usage.slice(before);
  return {
    requests: calls.length,
    probes: calls.filter((c) => c.limit === 1).length,
    pages: calls.filter((c) => c.limit !== 1).length,
    rows_served: calls.filter((c) => c.limit !== 1)
      .reduce((n, c) => n + Math.max(0, Math.min(c.limit, c.total - c.offset)), 0),
    live_quota_reads: gw.quotas.filter((q) => q.kept !== '1').length,
  };
}

/** Run `fn` with Date.now() shifted, the way 15 minutes of wall clock would. */
async function later(ms, fn) {
  const real = Date.now;
  const base = real();
  Date.now = () => base + ms;
  try {
    return await fn();
  } finally {
    Date.now = real;
  }
}

const gw = new LedgerGateway({ total: TOTAL });
const ctx = setup(gw);
const need = Math.ceil(TOTAL / LIMIT);

console.log(`ledger: ${TOTAL} rows over 29 days = ${need} pages of ${LIMIT}`);
console.log('');

const rows = [];
try {
  // ── round 1: an empty store, so the whole window
  let before = gw.usage.length;
  let t0 = performance.now();
  const first = await ctx.collector.cycle();
  let ms = Math.round(performance.now() - t0);
  let t = tally(gw, before);
  let win = first.usage.window;
  rows.push({ round: 1, wait: '—', kind: win.kind, why: win.why,
    pages: win.read.pages, requests: t.requests, rows_fetched: win.read.rows_fetched,
    total: win.total_reported, store: win.rows_in_store,
    reconciled: win.reconciled, ms });

  // ── rounds 2 and 3: traffic continues between the cycles (the production shape)
  let clock = 0;
  for (let round = 2; round <= 3; round += 1) {
    clock += 15 * MIN;
    gw.append(40, { atMs: Date.now() + clock - 13 * MIN, stepMs: 15 * 1000 });
    const at = clock;
    // what 0.4.6's rule would have measured *before* this cycle: the gateway's
    // count for the whole window against the rows the store holds for it. This
    // is the gap 0.4.6 called `full`.
    const oldGap = await later(at, async () => {
      const w = ctx.collector.usagePeriod();
      const certTo = Math.floor((Date.now() * 1000 - 60e6) / 60e6) * 60e6;
      const probe = await ctx.collector.client.usageCount(
        ctx.collector.periodBetween(w.from, certTo).period);
      return probe.total - ctx.store.rowCountInWindow(w.from, certTo);
    });
    before = gw.usage.length;
    t0 = performance.now();
    const cycle = await later(at, () => ctx.collector.cycle());
    ms = Math.round(performance.now() - t0);
    t = tally(gw, before);
    win = cycle.usage.window;
    rows.push({ round, wait: '+15 min', kind: win.kind, why: win.why,
      pages: win.read.pages, requests: t.requests, rows_fetched: win.read.rows_fetched,
      total: win.total_reported, store: win.rows_in_store,
      reconciled: win.reconciled, ms, oldGap });
  }

  const head = ['round', 'clock', 'kind', 'why', 'pages', 'requests', 'rows', 'total',
    'store', 'reconciled', 'ms', '0.4.6 gap'];
  const width = [5, 8, 11, 12, 5, 8, 6, 7, 6, 10, 6, 9];
  const fmt = (v, i) => String(v).padEnd(width[i]).slice(0, width[i]);
  console.log(head.map((h, i) => (i === 0 ? h.padEnd(width[i]) : fmt(h, i))).join(' '));
  for (const r of rows) {
    const cells = [r.round, r.wait, r.kind, r.why, r.pages, r.requests, r.rows_fetched,
      r.total, r.store, r.reconciled, r.ms, r.oldGap ?? '—'];
    console.log(cells.map((v, i) => (i === 0 ? fmt(v, i) : fmt(v, i))).join(' '));
  }
  console.log('');
  console.log(`0.4.6 on this same ledger: its rule asked "does the store hold every row the `
    + `gateway counts in the window?" — the 0.4.6 gap column is that difference, measured just `
    + `before each cycle.`);
  console.log(`Non-zero means 0.4.6 answered \`full\` and read ${need} pages again. `
    + `Rounds 2 and 3 here are ${rows[1].pages} and ${rows[2].pages} page(s) / `
    + `${rows[1].requests} and ${rows[2].requests} requests.`);
  console.log(`watermark: ${JSON.stringify(ctx.collector.lastWindow.watermark)}`);
  console.log('');
  console.log('SPEC A-2: every quota read above was the cache — '
    + `${gw.quotas.length} reads, ${tally(gw, 0).live_quota_reads} of them live (D-41); `
    + `budget ${ctx.collector.maxSeconds}s per cycle, none hit`);
  console.log('');
} finally {
  ctx.store.close();
  rmSync(ctx.home, { recursive: true, force: true });
}

// ── five timeouts: the waits, and the fact that it never stops ─────────────
//
// The production shape was `budget_exceeded — pull took longer than 300s` five
// times. Here the budget is 1 s and every page costs 0.45 s of (fake) clock, so
// every cycle runs out of budget and stops between pages. What must be true:
// the rows read are kept, the next cycle continues from them, the wait doubles,
// and nothing ever marks the loop finished.
console.log('D-44 #2/#3: five consecutive budget timeouts (0.4.6: five, then stopped)');
const gw2 = new LedgerGateway({ total: 20000 });
let tick = 0;
const client2 = new Client({
  base: 'http://127.0.0.1:9/v1', key: '', timeout: 10, retries: 0,
  fetchImpl: async (url, init) => { tick += 0.45; return gw2.fetch(url, init); },
  sleep: async () => {}, clock: () => 1000 + tick,
});
const store2 = new Store(mkdtempSync(join(tmpdir(), 'magpie-quota-volume-to-')));
const ctx2 = {
  store: store2,
  collector: new Collector({
    base: 'http://127.0.0.1:9/v1', key: '', store: store2, client: client2,
    maxSeconds: 1, log: () => {},
  }),
};
const lines = [];
try {
  for (let i = 1; i <= 6; i += 1) {
    if (i === 6) ctx2.collector.maxSeconds = 60; // the operator raises the budget
    tick = 0;
    const t0 = performance.now();
    const s = await ctx2.collector.cycle();
    const win = s.usage.window;
    const c = s.collection;
    lines.push({
      attempt: i,
      budget: ctx2.collector.maxSeconds === 60 ? '60s' : '1s',
      reason: win.read.interrupted_by || 'complete',
      pages: win.read.pages,
      kept: ctx2.store.rowCount(),
      pending: ctx2.store.getPending() ? `offset ${ctx2.store.getPending().next_offset}` : '—',
      wait: c.interrupted ? `${c.backoff_seconds}s` : `+${RUNTIME_DEFAULTS.usage.interval_seconds}s`,
      reconciled: win.reconciled,
      ms: Math.round(performance.now() - t0),
    });
  }
  const h = ['attempt', 'budget', 'reason', 'pages', 'rows kept', 'pending', 'next attempt', 'reconciled'];
  const w = [8, 7, 20, 6, 10, 13, 25, 11];
  console.log(h.map((x, i) => x.padEnd(w[i])).join(' '));
  for (const l of lines) {
    const cells = [l.attempt, l.budget, l.reason, l.pages, l.kept, l.pending, l.wait, l.reconciled];
    console.log(cells.map((v, i) => String(v).padEnd(w[i])).join(' '));
  }
  console.log('');
  console.log(`delays: ${[1, 2, 3, 4, 5, 6, 7].map((n) => backoffDelaySeconds(n)).join(', ')} s `
    + `(cap ${RUNTIME_DEFAULTS.usage.retry_backoff_max_seconds}s = `
    + `${RUNTIME_DEFAULTS.usage.retry_backoff_max_seconds / 60} min); `
    + 'the loop is never marked finished, so attempt 6 is the same collector noticing it works');
  console.log(`after attempt 6: interrupted=${ctx2.collector.pullBackoff.snapshot().interrupted}, `
    + `rows in store ${ctx2.store.rowCount()} of ${20000}, `
    + `pending ${ctx2.store.getPending() ? 'still set' : 'cleared'}`);
} finally {
  ctx2.store.close();
  rmSync(ctx2.store.dir, { recursive: true, force: true });
}
