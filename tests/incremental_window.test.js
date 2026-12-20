// D-42 + D-44: the pull must finish at production volume, and the *next* ones
// must not re-read the window to do it — on a gateway that never stops writing.
//
// ADR-0002 §4.25 measured the failure on the real box: 108,373 usage rows in
// the 30-day retention window (A-27 / D-72; the original measurement was over
// 45 days before retention existed), 217 pages of 500, against a fixed 40-page
// cap (20,000 rows) — every
// cycle ended in `pagination_truncated`, and 0.2.7 died of the same thing
// (`budget_exceeded`, five times, then `stopped_too_many_errors`). 0.4.6 fixed
// the page count and still read 218 pages every cycle, because its watermark
// rule was "does the store hold everything the gateway counts in the window?" —
// which on a busy gateway is never true (D-44 #1). So this file builds the same
// shape of ledger in memory and asks four questions:
//
//   1. does one cycle read it? (adaptive pages, no silent truncation)
//   2. does the *next* cycle read only the tail, when new rows arrived between
//      the two cycles? (watermark = the previous cycle's certified window end)
//   3. is the watermark that certificate, and not the newest row / "now"?
//   4. does an interrupted cycle keep what it read and continue? (D-42(c))
//
// Nothing here touches a gateway, and `/magpie/quotas` is asserted to be read
// `?kept=1` in every cycle (SPEC A-2): incremental and burst logic must not
// open a vendor path.

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '../src/fetch.js';
import { Collector } from '../src/collect.js';
import { Store } from '../src/store.js';
import { buildReport } from '../src/reportbuild.js';
import { runtimeSummary } from '../src/runtime.js';
import { RUNTIME_DEFAULTS } from '../src/config.js';
import { LedgerGateway, json } from './fake_ledger.js';

const MIN = 60 * 1000;
const DAY = 86400 * 1000;

const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}, 60_000);

/** Run `fn` with `Date.now()` pinned `ms` after the real now (production time). */
async function atClock(ms, fn) {
  const real = Date.now;
  const base = real();
  Date.now = () => base + ms;
  try {
    return await fn(base);
  } finally {
    Date.now = real;
  }
}

/** What one cycle asked the usage endpoint for, split by kind. */
function tally(gw, from = 0) {
  const calls = gw.usage.slice(from);
  return {
    requests: calls.length,
    probes: calls.filter((c) => c.limit === 1).length,
    pages: calls.filter((c) => c.limit !== 1).length,
    rows_served: calls.filter((c) => c.limit !== 1)
      .reduce((n, c) => n + Math.max(0, Math.min(c.limit, c.total - c.offset)), 0),
  };
}

function makeCollector(gw, opts = {}) {
  const home = mkdtempSync(join(tmpdir(), 'magpie-quota-incr-'));
  dirs.push(home);
  const store = new Store(home);
  const client = new Client({
    base: 'http://127.0.0.1:9/v1', key: '', timeout: 10, retries: 0,
    fetchImpl: gw.fetch, sleep: async () => {},
  });
  const collector = new Collector({
    base: 'http://127.0.0.1:9/v1', key: '', store, client, log: () => {}, ...opts,
  });
  return { home, store, client, collector };
}

describe('D-42: a production-sized window is read in one cycle', () => {
  test('108,373 rows / 217 pages finish, reconcile, and keep every quota read cached', async () => {
    const gw = new LedgerGateway();
    const ctx = makeCollector(gw);
    try {
      const summary = await ctx.collector.cycle();
      expect(summary.errors).toEqual([]);
      expect(summary.usage.mode).toBe('offset');
      const win = summary.usage.window;
      expect(win.kind).toBe('full');
      expect(win.why).toBe('empty_store');
      // adaptive pages: ceil(total/limit) + margin, and the cap was not the
      // thing that decided it
      const need = Math.ceil(gw.rows.length / 500);
      expect(need).toBe(217);
      expect(win.read.adaptive.pages_needed).toBe(need);
      expect(win.read.adaptive.allowance).toBe(need + RUNTIME_DEFAULTS.usage.page_margin);
      expect(win.read.adaptive.hard_pages).toBe(RUNTIME_DEFAULTS.usage.max_pages_hard);
      expect(win.read.pages).toBe(need);
      expect(win.read.partial).toBe(false);
      expect(win.read.truncated_reason).toBeNull();
      // the count the gateway gave for the certified window is the count the
      // store holds for it (SPEC A-3, one level up)
      expect(win.rows_in_store).toBe(win.total_reported);
      expect(win.reconciled).toBe(true);
      expect(summary.usage.reconciled_by).toBe('distinct');
      expect(summary.partial).toBeUndefined();
      // a report built from this store is complete by its own evidence
      const built = buildReport(ctx.store, { collector: ctx.collector });
      expect(built.report.meta.snapshot_complete).toBe(true);
      expect(built.report.meta.request.incremental).toBe(false);
      // SPEC A-2: every quota read was the cache
      expect(gw.quotas.length).toBe(1);
      for (const q of gw.quotas) expect(q.kept).toBe('1');
    } finally {
      ctx.store.close();
    }
  }, 120_000);

  test('the next cycle reads the tail only, and says so', async () => {
    const gw = new LedgerGateway();
    const ctx = makeCollector(gw);
    try {
      await ctx.collector.cycle();
      const firstPull = gw.usage.length;
      gw.usage.length = 0;

      const second = await ctx.collector.cycle();
      expect(second.errors).toEqual([]);
      const win = second.usage.window;
      // D-44 names the value: `incremental`, from the previous certified end
      expect(win.kind).toBe('incremental');
      expect(win.why).toBe('watermark');
      expect(win.watermark.source).toBe('previous_cycle_certified_to');
      expect(win.read.pages).toBeLessThanOrEqual(2);
      // one prefix count + one page + one window count, against 218 requests
      expect(gw.usage.length).toBeLessThanOrEqual(3);
      expect(gw.usage.length).toBeLessThan(firstPull / 50);
      // the tail starts at the previous certified end, less the 2h overlap —
      // the read bound is derived from the certificate, and the certificate is
      // the window end the first cycle reconciled
      const asked = gw.usage.find((r) => r.offset === 0 && r.limit === 500);
      const askedFrom = Date.parse(`${asked.period.split('..')[0]}:00Z`);
      const expectedFrom = Math.floor((win.watermark.to_us - 7200 * 1e6) / (60 * 1e6)) * 60 * 1e3;
      expect(Math.abs(askedFrom - expectedFrom)).toBeLessThan(2 * MIN);
      expect(win.read.from_us).toBeGreaterThan(win.watermark.to_us - 7200 * 1e6 - 60 * 1e6);
      // and the window still reconciles against the gateway's own count
      expect(win.rows_in_store).toBe(win.total_reported);
      expect(win.reconciled).toBe(true);
      const built = buildReport(ctx.store, { collector: ctx.collector });
      expect(built.report.meta.snapshot_complete).toBe(true);
      expect(built.report.meta.request.incremental).toBe(true);
      for (const q of gw.quotas) expect(q.kept).toBe('1');
    } finally {
      ctx.store.close();
    }
  }, 120_000);

  test('new traffic is picked up by the tail, not by re-reading the window', async () => {
    const gw = new LedgerGateway({ total: 5000 });
    const ctx = makeCollector(gw);
    try {
      await ctx.collector.cycle();
      const before = ctx.store.rowCount();
      gw.append(7);
      const summary = await ctx.collector.cycle();
      expect(summary.errors).toEqual([]);
      expect(summary.usage.window.kind).toBe('incremental');
      expect(ctx.store.rowCount()).toBeGreaterThan(before);
      expect(ctx.store.rowCount() - before).toBeLessThanOrEqual(7);
    } finally {
      ctx.store.close();
    }
  }, 120_000);
});

describe('D-44 #1: the watermark is the previous cycle\'s certified window end', () => {
  test('three rounds at production volume: full, then incremental, with new rows every round', async () => {
    // the real shape: 108,373 rows inside the 30-day window (the old 45-day
    // ledger trimmed to what D-72 keeps), and traffic that does not stop
    // between two cycles. 0.4.6 re-read 218 pages every round for exactly this
    // reason — its rule asked "does the store hold everything the gateway counts
    // in the window", and the rows written since the last pull never are.
    const base = Date.now();
    const gw = new LedgerGateway({ total: 108373, nowMs: base });
    const ctx = makeCollector(gw);
    const table = [];
    try {
      // ── round 1: empty store -> the whole window
      let t0 = performance.now();
      const first = await ctx.collector.cycle();
      let win = first.usage.window;
      expect(first.errors).toEqual([]);
      expect(win.kind).toBe('full');
      expect(win.why).toBe('empty_store');
      expect(win.reconciled).toBe(true);
      let t = tally(gw, 0);
      table.push({ round: 1, kind: win.kind, why: win.why, pages: win.read.pages,
        requests: t.requests, reconciled: win.reconciled,
        ms: Math.round(performance.now() - t0) });
      expect(win.read.pages).toBe(217);
      // and it certified the window for the next round
      const cert = ctx.store.certifiedWindow();
      expect(cert).not.toBeNull();
      expect(cert.total).toBe(win.total_reported);

      // ── round 2: 14 minutes later, 40 rows arrived in between
      gw.append(40, { atMs: base + 2 * MIN, stepMs: 15 * 1000 });
      gw.usage.length = 0;
      t0 = performance.now();
      const second = await atClock(15 * MIN, () => ctx.collector.cycle());
      win = second.usage.window;
      expect(second.errors).toEqual([]);
      expect(win.kind).toBe('incremental');
      expect(win.why).toBe('watermark');
      expect(win.read.pages).toBeLessThanOrEqual(3);
      expect(win.reconciled).toBe(true);
      expect(win.rows_in_store).toBe(win.total_reported);
      t = tally(gw, 0);
      expect(t.requests).toBeLessThanOrEqual(4);
      table.push({ round: 2, kind: win.kind, why: win.why, pages: win.read.pages,
        requests: t.requests, reconciled: win.reconciled,
        ms: Math.round(performance.now() - t0) });
      // the 40 rows are in the store, and the certified end moved forward
      expect(ctx.store.certifiedWindow().to_us).toBeGreaterThan(cert.to_us);

      // ── round 3: same again, 15 minutes on
      gw.append(35, { atMs: base + 16 * MIN, stepMs: 15 * 1000 });
      gw.usage.length = 0;
      t0 = performance.now();
      const third = await atClock(30 * MIN, () => ctx.collector.cycle());
      win = third.usage.window;
      expect(third.errors).toEqual([]);
      expect(win.kind).toBe('incremental');
      expect(win.read.pages).toBeLessThanOrEqual(3);
      expect(win.reconciled).toBe(true);
      t = tally(gw, 0);
      expect(t.requests).toBeLessThanOrEqual(4);
      table.push({ round: 3, kind: win.kind, why: win.why, pages: win.read.pages,
        requests: t.requests, reconciled: win.reconciled,
        ms: Math.round(performance.now() - t0) });

      // the acceptance table, asserted rather than described
      expect(table.map((r) => r.kind)).toEqual(['full', 'incremental', 'incremental']);
      expect(table.slice(1).every((r) => r.pages <= 3)).toBe(true);
      expect(table[0].pages).toBe(217);
      // every quota read in all three rounds was the cache (SPEC A-2)
      for (const q of gw.quotas) expect(q.kept).toBe('1');
    } finally {
      ctx.store.close();
    }
  }, 180_000);

  test('the tail starts at the certified end, not at the newest row in the store', async () => {
    // the two candidate watermarks are minutes apart in production, so make
    // them minutes apart here: the ledger ends ~5 minutes before the clock, the
    // certificate stops 1 minute before it. A rule that used the newest row
    // would ask for a window starting ~4 minutes earlier than this one does.
    const gw = new LedgerGateway({ total: 5000 });
    const ctx = makeCollector(gw);
    try {
      await ctx.collector.cycle();
      const cert = ctx.store.certifiedWindow();
      const newest = ctx.store.latestRowTimeUs();
      expect(cert.to_us - newest).toBeGreaterThan(3 * MIN * 1000);
      gw.usage.length = 0;
      const second = await ctx.collector.cycle();
      const win = second.usage.window;
      expect(win.kind).toBe('incremental');
      expect(win.watermark.to_us).toBe(cert.to_us);
      expect(win.watermark.total).toBe(cert.total);
      expect(win.watermark.source).toBe('previous_cycle_certified_to');
      // the read starts at the certificate less the overlap (floored to a
      // minute) — *later* than the newest-row rule would have asked, by the
      // distance between the certificate and the last row
      const floorMin = (us) => Math.floor(us / (60 * 1e6)) * 60 * 1e6;
      expect(win.read.from_us).toBe(Math.max(win.from_us, floorMin(cert.to_us - 7200 * 1e6)));
      const newestRuleFrom = Math.max(win.from_us, floorMin(newest - 7200 * 1e6));
      expect(win.read.from_us - newestRuleFrom).toBeGreaterThan(3 * MIN * 1000);
    } finally {
      ctx.store.close();
    }
  }, 120_000);

  test('a hole inside the certified prefix falls back to a full read, and heals it', async () => {
    const gw = new LedgerGateway({ total: 5000 });
    const ctx = makeCollector(gw);
    try {
      await ctx.collector.cycle();
      const before = ctx.store.rowCount();
      // lose one row inside the certified prefix: the store can no longer claim
      // it holds everything up to the watermark
      ctx.store.db.query(
        'DELETE FROM usage_rows WHERE k = (SELECT k FROM usage_rows ORDER BY t_us DESC LIMIT 1)',
      ).run();
      expect(ctx.store.rowCount()).toBe(before - 1);
      gw.usage.length = 0;
      const second = await ctx.collector.cycle();
      const win = second.usage.window;
      expect(win.kind).toBe('full');
      expect(win.why).toBe('gap');
      expect(win.watermark.checked).toContain('does NOT equal');
      expect(win.read.pages).toBeGreaterThan(1);
      // the full read put the row back and reconciled
      expect(ctx.store.rowCount()).toBe(before);
      expect(win.reconciled).toBe(true);
      // and the next cycle is incremental again: the certificate was rewritten
      gw.usage.length = 0;
      const third = await ctx.collector.cycle();
      expect(third.usage.window.kind).toBe('incremental');
    } finally {
      ctx.store.close();
    }
  }, 120_000);

  test('a new database (D-43) has no certificate, so its first read is full', async () => {
    const gw = new LedgerGateway({ total: 3000 });
    const fresh = makeCollector(gw);
    const old = makeCollector(gw);
    try {
      // the old store is warm and certified; the fresh one has neither rows nor
      // a certificate, which is the shape of an upgrade into a new dbDir
      await old.collector.cycle();
      const first = await fresh.collector.cycle();
      expect(first.usage.window.kind).toBe('full');
      expect(first.usage.window.why).toBe('empty_store');
      expect(first.usage.window.watermark).toBeNull();
      expect(fresh.store.certifiedWindow()).not.toBeNull();
    } finally {
      fresh.store.close();
      old.store.close();
    }
  }, 120_000);
});

describe('D-42: a cap or an interruption keeps what was read and resumes', () => {
  test('the hard ceiling truncates loudly, keeps the rows and the offset', async () => {
    // a window larger than the hard ceiling can (400 pages x 500 = 200,000
    // rows): the pull must stop, say `truncated`, keep the rows and resume.
    const gw = new LedgerGateway({ total: 30000 });
    const ctx = makeCollector(gw, { hardPages: 10, pageMargin: 0 });
    try {
      const first = await ctx.collector.cycle();
      const win = first.usage.window;
      expect(win.read.partial).toBe(true);
      expect(win.read.truncated_reason).toBe('pagination_truncated');
      expect(win.read.adaptive.allowance).toBe(10);
      expect(win.read.pages).toBe(10);
      // not a silent success: the run log says the cycle did not finish
      expect(ctx.store.lastRun('cycle').ok).toBe(0);
      expect(ctx.store.lastRun('cycle').detail).toContain('partial');
      expect(win.rows_in_store).toBe(10 * 500);
      expect(win.reconciled).toBe(false);
      const pending = ctx.store.getPending();
      expect(pending.next_offset).toBe(10 * 500);
      expect(pending.rows_kept).toBe(10 * 500);
      // the rows are in the store (they were not thrown away)
      expect(ctx.store.rowCount()).toBe(10 * 500);

      // the next cycle continues inside the same period, from that offset
      gw.usage.length = 0;
      const second = await ctx.collector.cycle();
      expect(second.usage.window.kind).toBe('full');
      expect(second.usage.window.resumed).toBe(true);
      expect(gw.usage[0].offset).toBe(10 * 500);
      expect(gw.usage[0].period).toBe(pending.period);
      expect(ctx.store.rowCount()).toBe(20 * 500);
      expect(ctx.store.getPending().next_offset).toBe(20 * 500);
    } finally {
      ctx.store.close();
    }
  }, 120_000);

  test('an interrupted page keeps the pages before it, then resumes from there', async () => {
    const gw = new LedgerGateway({ total: 4000 });
    gw.failAfterPage = 2; // pages 0 and 1 answer, page 2 is a 503
    const ctx = makeCollector(gw);
    try {
      const first = await ctx.collector.cycle();
      const win = first.usage.window;
      expect(win.read.partial).toBe(true);
      expect(win.read.interrupted_by).toBe('server_error');
      expect(win.rows_in_store).toBe(1000);
      expect(ctx.store.rowCount()).toBe(1000);
      const pending = ctx.store.getPending();
      expect(pending.next_offset).toBe(1000);
      expect(pending.reason).toBe('server_error');

      // the gateway recovers: the next cycle continues, it does not start over
      gw.failAfterPage = null;
      gw.usage.length = 0;
      const second = await ctx.collector.cycle();
      expect(second.usage.window.resumed).toBe(true);
      expect(gw.usage[0].offset).toBe(1000);
      expect(ctx.store.getPending()).toBeNull();
      expect(ctx.store.rowCount()).toBe(4000);
      expect(second.usage.window.reconciled).toBe(true);
    } finally {
      ctx.store.close();
    }
  }, 120_000);

  test('a pending assembly resumes inside its own period after the clock has moved', async () => {
    // the production shape of this: the first read of 217 pages takes longer
    // than a minute, so the *next* cycle's window has already slid forward. An
    // offset only counts rows inside the period it was counted in, so the
    // resume must carry that period with it — not recompute one and splice.
    const gw = new LedgerGateway({ total: 4000 });
    gw.failAfterPage = 1;
    const ctx = makeCollector(gw);
    try {
      await ctx.collector.cycle();
      const pending = ctx.store.getPending();
      expect(pending).not.toBeNull();
      // pretend five minutes went by: shift the assembly's window back, keeping
      // the same period string it was counted in
      const shift = 5 * MIN * 1000;
      const from = Number(pending.from_us) - shift;
      const to = Number(pending.to_us) - shift;
      const period = ctx.collector.periodBetween(from, to).period;
      ctx.store.setPending({ ...pending, from_us: from, to_us: to, period });
      gw.usage.length = 0;
      gw.failAfterPage = null;

      const second = await ctx.collector.cycle();
      expect(second.usage.window.resumed).toBe(true);
      expect(second.usage.window.kind).toBe('full');
      // every request of the resumed read used the frozen period, and the
      // window it certifies still speaks for the *analysis* window (not for the
      // slice it read), ending `certify_lag_seconds` behind the assembly's end —
      // the last moment whose page count proved completion
      const pages = gw.usage.filter((c) => c.limit !== 1);
      expect(pages.length).toBeGreaterThan(0);
      for (const call of pages) expect(call.period).toBe(period);
      const claimTo = Math.floor((to - 60e6) / 60e6) * 60e6;
      expect(second.usage.window.to_us).toBe(claimTo);
      expect(second.usage.window.period).not.toBe(period);
      // the claim's count is asked for the claim's bounds, not for the slice
      const probes = gw.usage.filter((c) => c.limit === 1);
      expect(probes.length).toBe(1);
      expect(probes[0].period).toBe(second.usage.window.period);
      expect(second.usage.window.reconciled).toBe(true);
      expect(ctx.store.getPending()).toBeNull();
    } finally {
      ctx.store.close();
    }
  }, 120_000);

  test('a pending assembly older than its deadline is dropped, not resumed into a moved window', async () => {
    const gw = new LedgerGateway({ total: 4000 });
    gw.failAfterPage = 1;
    const ctx = makeCollector(gw, { resumeMaxAgeSeconds: 60 });
    try {
      await ctx.collector.cycle();
      expect(ctx.store.getPending()).not.toBeNull();
      // age the entry past the deadline (the window slides forward, so the
      // offsets no longer mean the same rows)
      const pending = ctx.store.getPending();
      ctx.store.setPending({ ...pending, updated_us: Date.now() * 1000 - 3600 * 1e6 });
      gw.failAfterPage = null;
      const second = await ctx.collector.cycle();
      expect(second.usage.window.resumed).toBe(false);
      expect(second.usage.window.kind).toBe('full');
      expect(gw.usage.filter((r) => r.offset === 0 && r.limit === 500).length).toBeGreaterThan(0);
    } finally {
      ctx.store.close();
    }
  }, 120_000);
});

describe('D-42: the certified window is what the snapshot speaks for', () => {
  test('rows outside the certified window are stored but not claimed', async () => {
    const gw = new LedgerGateway({ total: 1200 });
    const ctx = makeCollector(gw);
    try {
      await ctx.collector.cycle();
      const win = ctx.collector.lastUsageStats.window;
      // the newest row is fetched (it is inside the pulled period) but the
      // certified window stops a minute behind the clock
      expect(win.to_us).toBeLessThanOrEqual(Date.now() * 1000);
      const built = buildReport(ctx.store, { collector: ctx.collector });
      const req = built.report.meta.request;
      expect(req.window.kind).toBe('full');
      expect(req.window.total_reported).toBe(req.total_reported);
      expect(req.total_reported).toBe(win.total_reported);
      expect(req.segment_reconciled_by).toBeTruthy();
      // the row set the estimator sees is the certified one
      expect(built.report.meta.counts.rows).toBe(win.rows_in_store);
      expect(built.report.meta.snapshot_complete).toBe(true);
    } finally {
      ctx.store.close();
    }
  }, 120_000);

  test('a tail that times out keeps the previous certificate instead of blanking the numbers', async () => {
    // One tail page that never returns must not withdraw a window that was
    // already reconciled: those rows are still in the store, only the window end
    // stops moving. The claim falls back to the certificate we have, `freshness`
    // says how old that is, and the next cycle resumes the tail.
    const gw = new LedgerGateway({ total: 3000 });
    const ctx = makeCollector(gw);
    try {
      const first = await ctx.collector.cycle();
      const good = first.usage.window;
      expect(good.reconciled).toBe(true);
      expect(good.fallback).toBeNull();

      // five minutes later, four minutes of heavy traffic: the tail needs
      // several pages, and the second one is a 503 that outlives the retries
      await atClock(5 * MIN, async () => {
        gw.append(1200, { atMs: good.to_us / 1000 + 30_000, stepMs: 150 });
        gw.failAfterPage = 1;
        const second = await ctx.collector.cycle();
        const w = second.usage.window;
        expect(w.read.partial).toBe(true);
        expect(w.read.interrupted_by).toBe('server_error');
        // the claim falls back to the window that was certified, and reconciles
        expect(w.fallback).toBe('previous_certificate');
        expect(w.to_us).toBe(good.to_us);
        expect(w.total_reported).toBe(good.total_reported);
        expect(w.rows_in_store).toBe(good.total_reported);
        expect(w.reconciled).toBe(true);
        expect(second.collection.interrupted).toBe(true);
        // so the report still has numbers, dated by its own window end
        const built = buildReport(ctx.store, { collector: ctx.collector });
        expect(built.report.meta.snapshot_complete).toBe(true);
        expect(built.report.meta.request.window.fallback).toBe('previous_certificate');
        expect(built.report.meta.request.window.to).toBe(good.to);
        // `/health` names it too, so an operator can tell "old data because the
        // tail is stuck" from "old data because nothing happened"
        const r = runtimeSummary({ collector: ctx.collector, source: 'cli' });
        expect(r.usage_pull.window_fallback).toBe('previous_certificate');
      });

      // and the tail really is still owed: the next healthy cycle reads it
      await atClock(5 * MIN, async () => {
        gw.failAfterPage = null;
        const third = await ctx.collector.cycle();
        const w = third.usage.window;
        expect(third.errors).toEqual([]);
        expect(w.fallback).toBeNull();
        expect(w.reconciled).toBe(true);
        // 3000 original + 1200 new; the window end moved past them
        expect(w.rows_in_store).toBe(4200);
        expect(ctx.store.rowCount()).toBe(4200);
      });
    } finally {
      ctx.store.close();
    }
  }, 120_000);
});
