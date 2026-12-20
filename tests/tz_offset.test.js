// T1 on the JS side: the offset window's `period` is gateway-local wall clock.
//
// `mqproto` formats `period` in the gateway's zone (NOTES.md §4: the API parses
// it in *its own* local time, minute precision, no offset). This port formatted
// it in UTC, which on a +08:00 gateway asks for a window eight hours old: the
// rows come back shifted, and only the range gate downstream notices.
//
// The fake gateway below behaves like a +08:00 gateway: it reads the period it
// is given as +08:00 local time and answers with the rows inside *that* window.
// Nothing here touches the network.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '../src/fetch.js';
import { Collector } from '../src/collect.js';
import { Store } from '../src/store.js';
import { buildSnapshot } from '../src/snapshot.js';

const HOUR = 3600 * 1000;
const READ_AT_PLUS8 = '2026-12-06T10:20:00+08:00';

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json' },
  });
}

/** `YYYY-MM-DDTHH:MM` on the wall clock `offsetSec` east of UTC (independent of src/time.js). */
function wallClock(ms, offsetSec) {
  return new Date(ms + offsetSec * 1000).toISOString().slice(0, 16);
}

/** The same string read back as +08:00 local time -> epoch ms. */
function parsePlus8(text) {
  return Date.parse(`${text}:00+08:00`);
}

class Plus8Gateway {
  constructor({ readAt = READ_AT_PLUS8, rowHours = [1 / 60, 4, 8, 12, 24, 48] } = {}) {
    this.readAt = readAt;
    this.start = Date.now();
    this.rowHours = rowHours;
    this.usageRequests = [];
  }

  /** The page requests (the count probe is `limit=1`). */
  pulls() {
    return this.usageRequests.filter((r) => r.limit !== 1).map((r) => r.period);
  }

  rows() {
    const now = this.start;
    return this.rowHours.map((h, i) => ({
      k: `k${i}`, t: new Date(now - h * HOUR).toISOString(),
      provider: 'prov-a', providerKeyId: 'real-1', model: 'm1',
      in: 4, out: 2, status: 200,
    }));
  }

  fetch = async (url) => {
    const u = new URL(url);
    const path = u.pathname;
    if (path.endsWith('/magpie/usage/requests')) {
      // no change feed: the collector must fall back to the offset window
      if (u.searchParams.get('cursor') !== null) return json({ rows: [], total: 0 });
      const period = u.searchParams.get('period') || '';
      // D-42: a cycle now asks twice with a period — once for the count of the
      // certified window (`limit=1`, no rows kept) and once for the pages. The
      // fake records which is which, so a test can talk about the pull.
      this.usageRequests.push({ period, limit: Number(u.searchParams.get('limit') || 500) });
      const [a, b] = period.split('..').map(parsePlus8);
      const rows = this.rows().filter((r) => {
        const t = Date.parse(r.t);
        return t >= a && t <= b;
      });
      return json({ period, rows, total: rows.length, limit: 500, offset: 0 });
    }
    if (path.endsWith('/magpie/accounts')) {
      return json({ data: [{ provider: 'prov-a', id: 'real-1', pin: 'prov-a/acc-1',
        kind: 'key', label: 'alpha', on: true }] });
    }
    if (path.endsWith('/magpie/quotas/history')) return json({ data: [] });
    if (path.endsWith('/magpie/quotas')) {
      const card = { provider: 'prov-a', user: 'alpha', kind: 'key',
        windows: [{ name: 'Month', used: 90, remaining: 10, limit: null, unit: null,
          resetsAt: '2027-01-01T00:00:00.000000Z' }] };
      if (this.readAt) card.readAt = this.readAt;
      return json({ data: [card] });
    }
    return json({ name: 'magpie', version: 'mock' });
  };
}

function makeCollector(gw, opts = {}) {
  const home = mkdtempSync(join(tmpdir(), 'magpie-quota-tz-'));
  const store = new Store(home);
  const client = new Client({
    base: 'http://127.0.0.1:9/v1', key: '', timeout: 5, retries: 0,
    fetchImpl: gw.fetch, sleep: async () => {},
  });
  const collector = new Collector({ base: 'http://127.0.0.1:9/v1', key: '', store,
    client, pageLimit: 500, maxPages: 5, log: () => {}, ...opts });
  return { home, store, client, collector };
}

let ctx;
afterEach(() => {
  if (ctx) {
    ctx.store.close();
    rmSync(ctx.home, { recursive: true, force: true });
    ctx = null;
  }
}, 60_000);

describe('the offset window on a +08:00 gateway', () => {
  test('a period written in the gateway zone asks for the range that was meant', async () => {
    const gw = new Plus8Gateway();
    ctx = makeCollector(gw);
    const summary = await ctx.collector.cycle();
    expect(summary.errors).toEqual([]);
    expect(summary.usage.mode).toBe('offset');
    // the period, read back as +08:00 local time, is the window that was meant:
    // `to` is now (to the minute) and `from` is the A-29 30-day floor. Read as
    // UTC the same string would be eight hours older, which is what the next
    // test checks.
    const range = ctx.collector.requestRange();
    // one count request for the certified window, one page read
    expect(gw.usageRequests).toHaveLength(2);
    expect(gw.pulls()).toHaveLength(1);
    const [head, tail] = gw.pulls()[0].split('..').map(parsePlus8);
    expect(Math.abs(Date.now() - tail)).toBeLessThan(60 * 1000);
    expect(Math.abs((Date.now() - 30 * 86400 * 1000) - head)).toBeLessThan(120 * 1000);
    expect(gw.pulls()[0]).toBe(`${wallClock(head, 8 * 3600)}..${wallClock(tail, 8 * 3600)}`);
    expect(ctx.collector.lastUsageStats.tz).toBe('UTC+08:00');
    expect(ctx.collector.lastUsageStats.tz_source).toBe('read_at');
    expect(range.tz).toBe('UTC+08:00');
    // every row the gateway holds is inside the window and was kept
    expect(ctx.store.rowCount()).toBe(gw.rows().length);
  });

  test('the zone is taken from readAt, and an explicit option still wins', async () => {
    const gw = new Plus8Gateway({ readAt: null });
    ctx = makeCollector(gw, { serverTzOffset: '+08:00' });
    const summary = await ctx.collector.cycle();
    expect(summary.errors).toEqual([]);
    expect(ctx.collector.lastUsageStats.tz_source).toBe('configured');
    expect(ctx.collector.lastUsageStats.tz).toBe('UTC+08:00');
  });

  test('without a zone the offset pull refuses instead of assuming UTC', async () => {
    const gw = new Plus8Gateway({ readAt: null });
    ctx = makeCollector(gw);
    const summary = await ctx.collector.cycle();
    expect(summary.errors.join(' ')).toContain('server_tz_unknown');
    expect(gw.usageRequests).toEqual([]);      // nothing was asked for
    expect(ctx.store.rowCount()).toBe(0);
    expect(ctx.collector.requestRange().tz).toBeUndefined();
  });

  test('the old UTC formatting is caught by the range gate, not absorbed', async () => {
    // serverTzOffset: 0 is exactly what v0.2.4 did implicitly; against a real
    // +08:00 gateway the answer is a window eight hours old, and the collector
    // must abort (a short tail) rather than certify the short read.
    // v0.5.3 / B-2: the rows it did read are **written before** the refusal, so a
    // wrong read no longer also costs data — what is refused is the certificate,
    // which is what keeps the numbers off the page (`snapshot_incomplete`).
    const gw = new Plus8Gateway();
    ctx = makeCollector(gw, { serverTzOffset: 0 });
    const summary = await ctx.collector.cycle();
    expect(summary.errors.join(' ')).toContain('range_not_reached');
    expect(summary.usage).toBeNull();                   // nothing was certified
    expect(ctx.store.certifiedWindow()).toBeNull();
    // the four rows the shifted window returned are kept, not thrown away
    expect(ctx.store.rowCount()).toBe(4);
    // SPEC A-3: the range gate refuses; no window probe ran
    expect(ctx.store.getMeta('usage.feed_probe')).toBeNull();
  });

  test('the snapshot says which zone the period is written in', async () => {
    const gw = new Plus8Gateway();
    ctx = makeCollector(gw);
    await ctx.collector.cycle();
    const snap = buildSnapshot(ctx.store, {
      collectedAtUs: Date.now() * 1000,
      gateway: ctx.collector.gateway,
      requestRange: ctx.collector.requestRange(),
      rowStats: ctx.collector.lastUsageStats,
    });
    expect(snap.request.tz).toBe('UTC+08:00');
    expect(snap.request.period).toBe(gw.pulls()[0]);
    // this side derives the period from the range, so there is no second
    // account to cross-check: it says so rather than inventing a check
    expect(snap.request.period_bounds).toBeNull();
    expect(snap.request.range.from).toBe(ctx.collector.requestRange().from);
  });
});
