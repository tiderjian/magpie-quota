// P3-1 / A-3: `request.period_echoed` must be evidence, not a field that can
// only ever be null.
//
// The offset pull asks for one absolute `period` and aborts when the answer
// echoes anything else (`period_not_honoured`), so it *does* check the echo on
// every page. What it did not do was keep the echo: the snapshot wrote `null`
// and the report carried a dead field. This test pins the real value down, at
// both ends of the pipe (snapshot → report) and for the one path that genuinely
// has no echo (the change feed, which carries no `period`).

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '../src/fetch.js';
import { Collector } from '../src/collect.js';
import { Store } from '../src/store.js';
import { buildSnapshot } from '../src/snapshot.js';
import { estimate } from '../src/estimate.js';
import { mergeConfig } from '../src/config.js';

const HOUR = 3600 * 1000;
const READ_AT_PLUS8 = '2026-12-06T10:20:00+08:00';

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json' },
  });
}

/** A +08:00 gateway: the pull has to be offset pages (or an empty feed). */
class EchoGateway {
  constructor({ feed = false } = {}) {
    this.start = Date.now();
    this.feed = feed;
    this.usageRequests = [];
  }

  /** The page reads (the count probe is `limit=1`); their periods, in order. */
  pulls() {
    return this.usageRequests.filter((r) => r.limit !== 1).map((r) => r.period);
  }

  rows() {
    return [1 / 60, 4, 8, 12, 24, 48].map((h, i) => ({
      k: `k${i}`,
      t: new Date(this.start - h * HOUR).toISOString(),
      provider: 'prov-a', providerKeyId: 'real-1', model: 'm1',
      in: 4, out: 2, status: 200,
    }));
  }

  fetch = async (url) => {
    const u = new URL(url);
    const path = u.pathname;
    if (path.endsWith('/magpie/usage/requests')) {
      if (u.searchParams.get('cursor') !== null) {
        if (!this.feed) return json({ rows: [], total: 0 });
        // the real feed always carries a cursor; `has_more` is what ends it
        return json({ rows: [], total: 0, has_more: false, next_cursor: 'c-end' });
      }
      const period = u.searchParams.get('period') || '';
      // D-42: two requests carry a period now — the count probe (`limit=1`) and
      // the page read. The echo this test is about belongs to the page read.
      this.usageRequests.push({ period, limit: Number(u.searchParams.get('limit') || 500) });
      const rows = this.rows();
      return json({ period, rows, total: rows.length, limit: 500, offset: 0 });
    }
    if (path.endsWith('/magpie/accounts')) {
      return json({ data: [{ provider: 'prov-a', id: 'real-1', pin: 'prov-a/acc-1',
        kind: 'key', label: 'alpha', on: true }] });
    }
    if (path.endsWith('/magpie/quotas/history')) return json({ data: [] });
    if (path.endsWith('/magpie/quotas')) {
      return json({ data: [{ provider: 'prov-a', user: 'alpha', kind: 'key',
        readAt: READ_AT_PLUS8,
        windows: [{ name: 'Month', used: 90, remaining: 10, limit: null, unit: null,
          resetsAt: '2027-01-01T00:00:00.000000Z' }] }] });
    }
    return json({ name: 'magpie', version: 'mock' });
  };
}

let ctx;
afterEach(() => {
  if (ctx) {
    ctx.store.close();
    rmSync(ctx.home, { recursive: true, force: true });
    ctx = null;
  }
}, 60_000);

function makeCollector(gw, opts = {}) {
  const home = mkdtempSync(join(tmpdir(), 'magpie-quota-echo-'));
  const store = new Store(home);
  const client = new Client({
    base: 'http://127.0.0.1:9/v1', key: '', timeout: 5, retries: 0,
    fetchImpl: gw.fetch, sleep: async () => {},
  });
  const collector = new Collector({ base: 'http://127.0.0.1:9/v1', key: '', store,
    client, pageLimit: 500, maxPages: 5, log: () => {}, ...opts });
  return { home, store, client, collector };
}

function snapshotOf() {
  return buildSnapshot(ctx.store, {
    collectedAtUs: Date.now() * 1000,
    gateway: ctx.collector.gateway,
    requestRange: ctx.collector.requestRange(),
    rowStats: ctx.collector.lastUsageStats,
  });
}

describe('the period echo survives the pipe (P3-1)', () => {
  test('the default offset pull records the echo it verified', async () => {
    const gw = new EchoGateway();
    ctx = makeCollector(gw);
    await ctx.collector.cycle();
    // one count probe (the certified window) + one page read
    expect(gw.usageRequests).toHaveLength(2);
    expect(gw.pulls()).toHaveLength(1);
    const snap = snapshotOf();
    // the same string the pull aborts on if it differs
    expect(snap.request.period_echoed).toBe(gw.pulls()[0]);
    expect(snap.request.period_source).toBe('vendor_echoed');
    expect(snap.request.pagination).toBe('offset');
    // ... and it is in the report, not only in the snapshot
    const report = estimate(snap, mergeConfig());
    expect(report.meta.request.period_echoed).toBe(gw.pulls()[0]);
    expect(report.meta.request.period_source).toBe('vendor_echoed');
  });

  test('a feed pull without a probe has nothing to echo, and says so', async () => {
    // the change feed carries no `period`; with `pagination: 'keyset'` no probe
    // runs, so both fields stay null — "this pull never asked for a period",
    // not "not checked". The distinction is what `period_source` is for.
    const gw = new EchoGateway({ feed: true });
    ctx = makeCollector(gw, { pagination: 'keyset' });
    const summary = await ctx.collector.cycle();
    expect(summary.usage.mode).toBe('keyset');
    const snap = snapshotOf();
    expect(snap.request.period_echoed).toBeNull();
    expect(snap.request.period_source).toBeNull();
    expect(snap.request.pagination).toBe('keyset');
  });
});
