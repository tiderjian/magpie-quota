// A-15 / D-60 (SPEC 70f4c4a, v0.6.0): a data epoch means cycle() no longer
// pulls vendor history. Four guards, each with a negative control (D-38):
//   1. an epoch cycle sends ZERO /magpie/quotas/history requests and writes
//      zero vendor_history rows; summary.history = 0 with history_skipped.
//   2. negative control — a NO-epoch collector still pulls history (the golden
//      / snapshot-conversion / reference path stays backward compatible).
//   3. zero behaviour change — the same live store, with and without an extra
//      vendor_history row, produces bit-identical report.v2 numbers (D-57:
//      history never prices an interval). v1/diagnostics do not crash on a
//      store with no history at all, and their reason codes stay explainable.
//   4. source-level negative control — put the collectHistory() call back into
//      the epoch path and the guard goes RED.
//
// No real gateway, no key, no vendor usage: minimal fake responses only.

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '../src/fetch.js';
import { Collector } from '../src/collect.js';
import { Store } from '../src/store.js';
import { buildReport } from '../src/reportbuild.js';

const PIN = 'vendor-a/acc-1';
const WINDOW = 'Month';
const EPOCH = '2026-12-07T01:42:21Z';
const T0 = '2026-12-08T02:00:00Z';
const T1 = '2026-12-08T02:30:00Z';
const T2 = '2026-12-08T03:00:00Z';
const RESET = '2027-01-01T00:00:00Z';
const startUs = Date.parse(EPOCH) * 1000;

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json', ...headers },
  });
}

/** Minimal gateway that COUNTS history requests so "sent zero" is assertable. */
function fakeGateway() {
  const state = { historyRequests: 0 };
  const fetch = async (url) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/v1/, '');
    if (path === '/') return json({ name: 'magpie', version: '0.1.5559' });
    if (path === '/magpie/accounts') {
      return json({ data: [{ id: 'real-1', pin: 'real-1', provider: 'vendor-a',
        label: 'acc-1', kind: 'key', on: true }] });
    }
    if (path === '/magpie/quotas') {
      return json({ data: [{ pin: 'real-1', provider: 'vendor-a', kind: 'key', plan: null,
        readAt: T1, join: 'exact', error: null,
        windows: [{ name: WINDOW, used: 13, remaining: 87, limit: null, unit: null,
          resetsAt: RESET }] }] });
    }
    if (path === '/magpie/quotas/history') {
      state.historyRequests += 1;
      return json({ data: [{ provider: 'vendor-a', user: 'acc-1', join: 'exact',
        lines: [{ name: WINDOW, points: [
          { at: T0, left: 87, start: EPOCH, resetsAt: RESET },
          { at: T1, left: 74, start: EPOCH, resetsAt: RESET },
        ] }] }] });
    }
    if (path === '/magpie/usage/requests') {
      const asked = u.searchParams.get('period');
      return json({ rows: [], period: asked, total: 0, limit: 500, offset: 0 });
    }
    return json({ error: 'not found', path }, 404);
  };
  return { state, fetch };
}

function makeCollector({ dataSinceUs = null } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'mq-d60-'));
  const store = new Store(home);
  const gw = fakeGateway();
  const client = new Client({
    base: 'http://127.0.0.1:9/v1', timeout: 5, retries: 1,
    fetchImpl: gw.fetch, sleep: async () => {},
  });
  const collector = new Collector({ base: 'http://127.0.0.1:9/v1', store, client,
    pagination: 'offset', log: () => {}, dataSinceUs });
  return { home, store, gw, collector };
}

let ctx;
afterEach(() => {
  if (ctx) { ctx.store.close(); rmSync(ctx.home, { recursive: true, force: true }); ctx = null; }
});

// ---------------------------------------------------------------------------
// 1. The epoch path: zero history requests, zero vendor_history rows.
// ---------------------------------------------------------------------------
describe('D-60: epoch cycle skips vendor history', () => {
  test('① an epoch cycle sends no /magpie/quotas/history request and writes no vendor_history row', async () => {
    ctx = makeCollector({ dataSinceUs: startUs });
    const summary = await ctx.collector.cycle();
    expect(summary.errors).toEqual([]);
    expect(ctx.gw.state.historyRequests).toBe(0);
    expect(summary.history).toBe(0);
    expect(summary.history_skipped).toBe('epoch');
    const n = ctx.store.db.query(
      "SELECT COUNT(*) AS n FROM quota_samples WHERE source = 'vendor_history'",
    ).get().n;
    expect(n).toBe(0);
    // the rest of the cycle still ran — only history was skipped
    expect(summary.accounts).toBe(1);
    expect(summary.cards).toBe(1);
    expect(summary.usage).toBeTruthy();
  });

  test('② negative control (D-38): a NO-epoch collector still pulls history', async () => {
    ctx = makeCollector({ dataSinceUs: null });
    const summary = await ctx.collector.cycle();
    expect(ctx.gw.state.historyRequests).toBeGreaterThan(0);
    expect(summary.history).toBe(2);
    expect(summary.history_skipped).toBeUndefined();
    const n = ctx.store.db.query(
      "SELECT COUNT(*) AS n FROM quota_samples WHERE source = 'vendor_history'",
    ).get().n;
    expect(n).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 3. Zero behaviour change: with and without a vendor_history row, report.v2
//    is identical. v1 / diagnostics never crash and stay explainable.
// ---------------------------------------------------------------------------
function makeLiveStore(withHistory) {
  const dir = mkdtempSync(join(tmpdir(), 'mq-d60-v2-'));
  const s = new Store(dir);
  s.setEpochStart(startUs);
  s.setAccounts([{ pin: PIN, provider: 'vendor-a', kind: 'key', on: 1, label_alias: 'acc-1' }]);
  s.saveCards([{ pin: PIN, provider: 'vendor-a', kind: 'key', plan: null,
    read_at: T1, read_at_us: Date.parse(T1) * 1000,
    windows: [{ name: WINDOW, used: 13, remaining: 87, start: T0,
      start_source: 'vendor_deduced', resets_at: RESET, limit: null, unit: null }] }]);
  // A-17 transition pairing: baseline + two transition points -> one interval.
  const live = [
    { pin: PIN, window: WINDOW, at_us: Date.parse(T0) * 1000, left: 95, source: 'live',
      start_source: 'vendor_deduced', resets_us: Date.parse(RESET) * 1000 },
    { pin: PIN, window: WINDOW, at_us: Date.parse(T1) * 1000, left: 87, source: 'live',
      start_source: 'vendor_deduced', resets_us: Date.parse(RESET) * 1000 },
    { pin: PIN, window: WINDOW, at_us: Date.parse(T2) * 1000, left: 74, source: 'live',
      start_source: 'vendor_deduced', resets_us: Date.parse(RESET) * 1000 },
  ];
  s.addSamples(live);
  if (withHistory) {
    // a vendor reading at the SAME instants, at or after the epoch, so it is
    // stored as vendor_history; D-60 stops it being collected, D-57 stops it
    // being priced. (historyForEstimate de-dups by (pin,window,at), so the
    // meaningful assertion is the store row count, not the merged count.)
    s.addSamples(live.map((p) => ({ ...p, source: 'vendor_history' })));
  }
  s.upsertRows([{ id: 'k1', k: 'k1', t: '2026-12-08T02:45:00Z',
    t_us: (Date.parse(T1) + 15 * 60_000) * 1000, pin: PIN, pin_source: 'key_id',
    provider: 'vendor-a', model: 'kimi-k3.1-pro', in: 65_000, out: 65_000,
    cache_read: 1_170_000, cache_write: 0, status: 200 }],
    { nowUs: Date.parse(T2) * 1000 });
  s.setCertifiedWindow({ from_us: (Date.parse(T0) - 60000) * 1000,
    to_us: Date.parse(T2) * 1000, total: 1, at_us: Date.parse(T2) * 1000, kind: 'full' });
  s.setPullStats({ total: 1, rows_fetched: 1, deduped: 0, pages: 1, pagination: 'offset',
    reconciled_by: 'delivered', window: { kind: 'full', from_us: (Date.parse(T0) - 60000) * 1000,
      to_us: Date.parse(T2) * 1000, from: T0, to: T2, total_reported: 1,
      rows_in_store: 1, reconciled: true } });
  return s;
}

describe('D-60: stopping history leaves v2 numbers untouched', () => {
  test('③ the same live store with and without a vendor_history row has bit-identical report.v2', () => {
    const a = makeLiveStore(false);
    const b = makeLiveStore(true);
    try {
      const ra = buildReport(a, { dataSinceUs: startUs, runtime: () => ({ sustained_interval_seconds: 1800 }) }).report;
      const rb = buildReport(b, { dataSinceUs: startUs, runtime: () => ({ sustained_interval_seconds: 1800 }) }).report;
      expect(ra.meta.report_schema).toBe('magpie-quota.report/7');
      const va = ra.v2.accounts.find((x) => x.pin === PIN);
      const vb = rb.v2.accounts.find((x) => x.pin === PIN);
      // the number and its provenance are unchanged by the extra history row
      expect(va.quota_month).toBe(10_000_000);
      expect(vb.quota_month).toBe(10_000_000);
      for (const k of ['quota_month', 'intervals', 'sum_delta', 'sum_tokens', 'status',
        'low_sample', 'multiplier', 'window']) {
        expect(va[k]).toEqual(vb[k]);
      }
      expect(va.sources).toEqual(vb.sources);
      expect(va.models).toEqual(vb.models);
      expect(ra.v2.ready).toBe(rb.v2.ready);
      // history rows DID enter store b — so the equality is meaningful
      const histRows = (s) => s.db.query(
        "SELECT COUNT(*) AS n FROM quota_samples WHERE source = 'vendor_history'",
      ).get().n;
      expect(histRows(a)).toBe(0);
      expect(histRows(b)).toBe(3);
      // yet v2 never counted it
      expect(va.sources.vendor_history).toBe(0);
      expect(vb.sources.vendor_history).toBe(0);
    } finally { a.close(); b.close(); }
  });

  test('④ a store with NO history at all builds v1 + diagnostics without crashing', () => {
    const s = makeLiveStore(false);
    try {
      const report = buildReport(s, { dataSinceUs: startUs, runtime: () => ({ sustained_interval_seconds: 1800 }) }).report;
      expect(report.monthly).toBeTruthy();
      expect(report.diagnostics).toBeTruthy();
      expect(report.v2).toBeTruthy();
      // no history row => empty snapshot.history, and no history_* reason is
      // thrown as a hard error: the epoch is exactly why history is absent
      const reasons = JSON.stringify(report.monthly.map((m) => m.reasons || []));
      expect(reasons).not.toContain('history_duplicate_entry_fatal');
      expect(report.v2.accounts.find((x) => x.pin === PIN).quota_month).toBe(10_000_000);
    } finally { s.close(); }
  });
});

// ---------------------------------------------------------------------------
// 5. Source-level negative control: put the collectHistory() call back in the
//    epoch path and the guard goes RED.
// ---------------------------------------------------------------------------
const COLLECT_SRC = join(process.cwd(), 'src', 'collect.js');

/** The history block inside cycle(), from the D-60 marker to the usage step. */
function cycleHistoryBlock(src) {
  const start = src.indexOf('// A-15 / D-60');
  const end = src.indexOf('summary.usage = await this.collectUsage', start);
  return start >= 0 && end > start ? src.slice(start, end) : null;
}

/** True only when the epoch check exists and the single pull sits in its else. */
function epochGuardPasses(src) {
  const block = cycleHistoryBlock(src);
  if (!block) return false;
  const pulls = [...block.matchAll(/await this\.collectHistory\(/g)];
  if (pulls.length !== 1) return false;            // exactly one call site
  const epochIdx = block.indexOf('this.dataSinceUs !== null');
  if (epochIdx < 0) return false;                   // epoch check present
  return pulls[0].index > epochIdx;                // call is after it (else branch)
}

describe('D-60 source guard with D-38 negative control', () => {
  const src = readFileSync(COLLECT_SRC, 'utf8');

  test('⑤ the shipped source passes the epoch guard', () => {
    expect(epochGuardPasses(src)).toBe(true);
  });

  test('⑤ negative control (D-38): restoring the bare collectHistory call turns the guard RED', () => {
    // Remove the epoch branch entirely: this is literally "put the call back
    // into the epoch path". The same guard must now fail.
    const tampered = src.replace(
      /if \(this\.dataSinceUs !== null && this\.dataSinceUs !== undefined\) \{\n\s*summary\.history = 0;\n\s*summary\.history_skipped = 'epoch';\n\s*\} else if \(!fatal\) try \{/,
      'if (!fatal) try {',
    );
    expect(tampered).not.toBe(src);                  // the patch really applied
    expect(epochGuardPasses(tampered)).toBe(false);  // guard is not vacuous
    // and a second way to break it: keep the branch but add an extra pull in
    // the epoch path (two call sites) — also RED.
    const extra = src.replace(
      "summary.history_skipped = 'epoch';",
      "summary.history_skipped = 'epoch';\n      const leak = await this.collectHistory(this.days); summary.leak = leak.points;",
    );
    expect(extra).not.toBe(src);
    expect(epochGuardPasses(extra)).toBe(false);
  });
});
