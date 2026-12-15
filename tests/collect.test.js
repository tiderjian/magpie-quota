// The collector against a fake gateway: watermarks, tombstones, retries.
//
// No real gateway is involved, and none can be: this suite must run without a
// key and must not produce usage. The fake answers with the shapes magpie
// serves (`{data: …}`, the keyset feed with `next_cursor`/`deleted`) and records
// every request so the tests can assert what was *not* sent as well as what was.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client, FetchError } from '../src/fetch.js';
import { DEFAULT_CONFIG, RUNTIME_DEFAULTS } from '../src/config.js';
import { Collector } from '../src/collect.js';
import { Store } from '../src/store.js';
import { buildSnapshot } from '../src/snapshot.js';
import { estimate } from '../src/estimate.js';

const T0 = '2026-12-06T02:00:00.000000Z';
const T1 = '2026-12-06T02:10:00.000000Z';
const T2 = '2026-12-06T02:20:00.000000Z';
const RESETS = '2026-12-09T00:00:00.000000Z';

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

class FakeGateway {
  constructor({ feed = true, keyed = false, periodEcho = 'echo', total = 1,
    auditedFeed = false } = {}) {
    this.feed = feed;
    this.keyed = keyed;
    // the two answers SPEC A-3 requires from a probe: the period echoed back,
    // and a count. `auditedFeed` is a gateway that can do both *and* hand out a
    // cursor, which is the only shape `auto` may turn into a keyset pull.
    this.periodEcho = periodEcho;
    this.total = total;
    this.auditedFeed = auditedFeed;
    this.requests = [];
    this.rateLimitOnce = false;
    this.feedPages = {
      start: {
        rows: [
          { id: 'r1', t: T0, provider: 'prov-a', providerKeyId: 'real-1', model: 'm1', in: 10, out: 5, status: 200 },
          { id: 'r2', t: T1, provider: 'prov-a', providerKeyId: 'real-1', model: 'm1', in: 7, out: 3, status: 200 },
        ],
        deleted: [],
        next_cursor: 'c1',
        has_more: true,
      },
      c1: {
        rows: [
          { id: 'r3', t: T2, provider: 'prov-a', providerKeyId: 'real-1', model: 'm2', in: 1, out: 1, status: 200 },
        ],
        deleted: [{ id: 'r2' }],
        next_cursor: 'c2',
        has_more: false,
      },
      c2: {
        rows: [
          { id: 'r1', t: T0, provider: 'prov-a', providerKeyId: 'real-1', model: 'm1', in: 10, out: 5, status: 200 },
        ],
        deleted: [],
        next_cursor: 'c3',
        has_more: false,
      },
    };
  }

  fetch = async (url, init = {}) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/v1/, '');
    this.requests.push({ path, query: Object.fromEntries(u.searchParams), init });
    if (this.keyed && init.headers?.Authorization !== 'Bearer test-key') {
      return json({ error: 'unauthorized' }, 401);
    }
    if (this.rateLimitOnce) {
      this.rateLimitOnce = false;
      return json({ error: 'slow down' }, 429, { 'retry-after': '0' });
    }
    if (path === '/') return json({ name: 'magpie', version: '0.1.5559' });
    if (path === '/magpie/accounts') {
      return json({
        data: [
          { id: 'real-1', pin: 'real-1', provider: 'prov-a', label: 'alpha', kind: 'key', on: true },
          { id: 'real-2', pin: 'real-2', provider: 'prov-b', kind: 'key', on: true },
        ],
      });
    }
    if (path === '/magpie/quotas') {
      return json({
        data: [
          {
            pin: 'real-1', provider: 'prov-a', kind: 'key', plan: 'Pro', readAt: T2, join: 'exact',
            error: null,
            windows: [
              { name: '7 days', used: 42.1, remaining: 57.9, limit: null, unit: null, resetsAt: RESETS },
              { name: 'Credits', used: 3, remaining: 7, limit: 10, unit: 'credits', resetsAt: null },
            ],
          },
          {
            pin: 'real-2', provider: 'prov-b', kind: 'key', plan: null, readAt: T2, join: 'sole',
            error: null,
            windows: [{ name: 'Month', used: 90, remaining: 10, limit: null, unit: null, resetsAt: RESETS }],
          },
        ],
      });
    }
    if (path === '/magpie/quotas/history') {
      return json({
        data: [{
          provider: 'prov-a', user: 'alpha', join: 'exact',
          lines: [{
            name: '7 days',
            points: [
              { at: T0, left: 60.0, start: '2026-12-02T00:00:00.000000Z', resetsAt: RESETS },
              { at: T1, left: 57.9, start: '2026-12-02T00:00:00.000000Z', resetsAt: RESETS },
            ],
          }],
        }],
      });
    }
    if (path === '/magpie/usage/requests') {
      const cursor = u.searchParams.get('cursor');
      if (this.feed && cursor !== null) {
        if (u.searchParams.get('limit') === '1' && cursor === 'now') {
          return json({ rows: [], deleted: [], next_cursor: 'c0', has_more: true });
        }
        const page = this.feedPages[cursor];
        if (!page) return json({ rows: [], deleted: [], next_cursor: cursor, has_more: false });
        return json(page);
      }
      // offset mode: one page, echoing the period, a matching total, and a row
      // near *now* because the collector asks for a range ending now
      const asked = u.searchParams.get('period');
      const period = this.periodEcho === 'echo' ? asked : '2026-01-01T00:00..2026-01-02T00:00';
      if (this.auditedFeed && u.searchParams.get('limit') === '1'
          && u.searchParams.get('offset') === '0') {
        return json({ rows: [], period, total: this.total, next_cursor: 'c0', has_more: true });
      }
      // A period-aware gateway, like the real one: it answers with the rows
      // inside the window it was asked for and the count of those rows. The row
      // sits five minutes back on purpose — D-42 certifies the window a minute
      // behind the clock, so a row stamped exactly `now` is *fetched* but only
      // certified next cycle, and a fixture built on `now` would assert the
      // wrong side of that boundary.
      const asked2 = String(period).split('..').map((x) => Date.parse(`${x}:00Z`));
      const all = [{
        k: 'k1', t: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
        provider: 'prov-a', providerKeyId: 'real-1', model: 'm1', in: 4, out: 2, status: 200,
      }];
      const inside = all.filter((r) => {
        const t = Date.parse(r.t);
        return t >= asked2[0] && t <= asked2[1];
      });
      const off = Number(u.searchParams.get('offset') || 0);
      const lim = Number(u.searchParams.get('limit') || 500);
      return json({
        rows: inside.slice(off, off + lim),
        period,
        total: this.total,
        limit: lim,
        offset: off,
      });
    }
    return json({ error: 'not found', path }, 404);
  };
}

function makeCollector(gw, {
  key = '', pageLimit = 2, maxPages = 10, firstRunMaxPages = maxPages,
  base = 'http://127.0.0.1:9/v1', pagination = 'offset',
} = {}) {
  const home = mkdtempSync(join(tmpdir(), 'magpie-quota-collect-'));
  const store = new Store(home);
  const client = new Client({
    base, key, timeout: 5, retries: 1,
    fetchImpl: gw.fetch, sleep: async () => {},
  });
  const collector = new Collector({ base, key, store, client,
    pageLimit, maxPages, firstRunMaxPages, pagination, log: () => {} });
  return { home, store, client, collector };
}

let ctx;
// docker on overlayfs makes each SQLite commit slow enough that the default
// hook budget is tight when every suite runs in parallel
afterEach(() => {
  if (ctx) {
    ctx.store.close();
    rmSync(ctx.home, { recursive: true, force: true });
    ctx = null;
  }
}, 60_000);

describe('the collector on the keyset feed (opt-in)', () => {
  beforeEach(() => {
    ctx = makeCollector(new FakeGateway(), { pagination: 'keyset' });
  });

  test('one cycle stores the journal, applies tombstones and keeps the cursor', async () => {
    const summary = await ctx.collector.cycle();
    expect(summary.errors).toEqual([]);
    expect(summary.accounts).toBe(2);
    expect(summary.cards).toBe(2);
    // one percentage window per card; the credits window is not a share
    expect(summary.samples).toBe(2);
    expect(summary.history).toBe(2);
    expect(summary.usage.mode).toBe('keyset');
    expect(summary.usage.rows).toBe(2); // r1 + r3; r2 was tombstoned before anything was written
    expect(summary.usage.removed).toBe(0); // nothing to delete: the feed's tombstone came first
    expect(ctx.store.db.query("SELECT COUNT(*) AS n FROM usage_rows WHERE id = 'r2'").get().n).toBe(0);
    expect(summary.usage.feed_end_reached).toBe(true);
    expect(ctx.store.rowCount()).toBe(2);
    expect(ctx.store.getMeta('usage.cursor')).toBe('c2');
    // an explicit keyset pull does not probe: it was asked for by name, and its
    // snapshot is the one that must say `reconciled_by: feed`
    expect(ctx.store.getMeta('usage.feed_probe')).toBeNull();
    expect(ctx.store.lastRun('cycle').ok).toBe(1);
  });

  test('a re-delivered row is stored once (idempotent), and the next cycle only reads the cursor', async () => {
    await ctx.collector.cycle();
    const before = ctx.store.rowCount();
    const gw = ctx.collector.client._fetch;
    const summary = await ctx.collector.cycle();
    expect(summary.usage.rows).toBe(1);
    expect(ctx.store.rowCount()).toBe(before);
    expect(ctx.store.getMeta('usage.cursor')).toBe('c3');
    expect(gw).toBeDefined();
  });

  test('attribution, aliasing and the snapshot say feed, not counts', async () => {
    await ctx.collector.cycle();
    const snap = buildSnapshot(ctx.store, {
      collectedAtUs: Date.now() * 1000,
      gateway: ctx.collector.gateway,
      requestRange: { from: T0, to: T2 },
      rowStats: ctx.collector.lastUsageStats,
    });
    expect(snap.request.reconciled_by).toBe('feed');
    expect(snap.request.feed_end_reached).toBe(true);
    expect(snap.request.feed_tombstones).toBe(1);
    expect(snap.accounts.map((a) => a.pin).sort()).toEqual(['prov-a/acc-1', 'prov-b/acc-1']);
    const row = snap.rows.find((r) => r.model === 'm1');
    expect(row.pin).toBe('prov-a/acc-1');
    expect(row.pin_source).toBe('key_id');
    expect(row.k).toMatch(/^h:[0-9a-f]{12,}$/);
    // the estimate runs and attributes the tokens to the aliased account
    const report = estimate(snap);
    expect(report.meta.counts.accounts).toBe(2);
    expect(report.monthly.length).toBe(2);
  });

  test('a feed that never ends writes nothing and says why', async () => {
    const gw = new FakeGateway();
    const endless = (i) => ({
      rows: [{ id: `x${i}`, t: T0, provider: 'prov-a', providerKeyId: 'real-1', model: 'm1', in: 1, out: 0, status: 200 }],
      deleted: [], next_cursor: `c${i + 1}`, has_more: true,
    });
    gw.feedPages = { start: endless(0), ...Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`c${i + 1}`, endless(i + 1)]),
    ) };
    const local = makeCollector(gw, { maxPages: 3, pagination: 'keyset' });
    try {
      const summary = await local.collector.cycle();
      expect(summary.errors.join(' ')).toContain('did not reconcile (max_pages_reached) within 3 pages');
      expect(local.store.rowCount()).toBe(0);
      expect(local.store.getMeta('usage.cursor')).toBeNull();
    } finally {
      local.store.close();
      rmSync(local.home, { recursive: true, force: true });
    }
  });
});

describe('the pagination probe (SPEC A-3 / D-28)', () => {
  test('the default is offset in the three places that have to agree', () => {
    // SPEC A-3: the default must not depend on a probe. It is spelled out in the
    // estimator config (which the report publishes in `meta.config`, so it is
    // compared with Python), in the runtime defaults (which the collector obeys)
    // and in the collector itself.
    ctx = makeCollector(new FakeGateway());
    expect(RUNTIME_DEFAULTS.usage.pagination).toBe('offset');
    expect(DEFAULT_CONFIG.pagination).toBe(RUNTIME_DEFAULTS.usage.pagination);
    expect(ctx.collector.pagination).toBe('offset');
    // an unknown value is not guessed into a pull nobody chose
    const odd = makeCollector(new FakeGateway(), { pagination: 'whatever' });
    try {
      expect(odd.collector.pagination).toBe('offset');
    } finally {
      odd.store.close();
      rmSync(odd.home, { recursive: true, force: true });
    }
  });

  test('the default pull is offset, asks nothing about the feed, and reconciles', async () => {
    // this gateway *has* a change feed; the default must not care
    const gw = new FakeGateway();
    ctx = makeCollector(gw);
    const summary = await ctx.collector.cycle();
    expect(summary.errors).toEqual([]);
    expect(summary.usage.mode).toBe('offset');
    expect(summary.usage.reconciled_by).toBe('distinct');
    // no probe ran, and no `cursor` request was sent at all
    expect(ctx.store.getMeta('usage.feed_probe')).toBeNull();
    expect(gw.requests.filter((r) => r.query.cursor !== undefined)).toEqual([]);

    const snap = buildSnapshot(ctx.store, {
      collectedAtUs: Date.now() * 1000,
      gateway: ctx.collector.gateway,
      requestRange: ctx.collector.requestRange(),
      rowStats: ctx.collector.lastUsageStats,
    });
    // F1: the fields the panel judges the evidence tier by are on the snapshot
    expect(snap.request.pagination).toBe('offset');
    expect(snap.request.mode_chosen).toBe('offset');
    expect(snap.request.total_reported).toBe(1);
    expect(snap.request.feed_probe).toBeNull();
    expect(snap.request.completeness_evidence).toBe('count+coverage');
    expect(snap.request.coverage_short).toBe(false);
    expect(snap.request.tombstones_seen).toBe(0);
    expect(snap.request.rows_unique_before_period).toBe(1);
  });

  test('a feed whose period echo is wrong is not chosen, even though the feed exists', async () => {
    // the old probe asked `?cursor=now` and saw `next_cursor`, so it took the
    // journal; the period it never checked belongs to a gateway that ignores it
    const gw = new FakeGateway({ periodEcho: 'ignore', auditedFeed: true });
    ctx = makeCollector(gw, { pagination: 'auto' });
    const summary = await ctx.collector.cycle();
    const probe = JSON.parse(ctx.store.getMeta('usage.feed_probe'));
    // the probe's own answer does carry a cursor (`feed_available`), which is
    // exactly the signal the old probe trusted — and it is not enough
    expect(probe.feed_available).toBe(true);
    expect(probe.period_echo_ok).toBe(false);
    expect(probe.audited).toBe(false);
    // it fell back to offset pages — which then refuse the wrong range rather
    // than persist it (the range gate is unchanged by D-28)
    expect(summary.errors.join(' ')).toContain('period_not_honoured');
    expect(gw.requests.filter((r) => r.query.cursor !== undefined)).toEqual([]);
    expect(ctx.store.rowCount()).toBe(0);
  });

  test('a feed that reports no total is not chosen: an uncounted pull is not auditable', async () => {
    const gw = new FakeGateway({ total: null });
    ctx = makeCollector(gw, { pagination: 'auto' });
    const summary = await ctx.collector.cycle();
    const probe = JSON.parse(ctx.store.getMeta('usage.feed_probe'));
    expect(probe.period_echo_ok).toBe(true);
    expect(probe.total_reported).toBeNull();
    expect(probe.total_ok).toBe(false);
    expect(probe.audited).toBe(false);
    expect(gw.requests.filter((r) => r.query.cursor !== undefined)).toEqual([]);
    // offset with no count says so instead of looking complete
    expect(summary.errors.join(' ')).toContain('total_missing');
    expect(summary.errors.join(' ')).toContain('total_reported=null');
    expect(ctx.store.rowCount()).toBe(0);
  });

  test('auto does take the feed when a gateway echoes the period and counts', async () => {
    // a positive control: the probe is a probe, not a shortcut to "always offset"
    const gw = new FakeGateway({ auditedFeed: true });
    ctx = makeCollector(gw, { pagination: 'auto' });
    const summary = await ctx.collector.cycle();
    const probe = JSON.parse(ctx.store.getMeta('usage.feed_probe'));
    expect(probe.audited).toBe(true);
    expect(summary.usage.mode).toBe('keyset');
    expect(summary.errors).toEqual([]);
  });
});

describe('transport behaviour', () => {
  test('a 429 is retried after Retry-After, without hammering', async () => {
    const gw = new FakeGateway();
    ctx = makeCollector(gw);
    gw.rateLimitOnce = true;
    await ctx.collector.client.root();
    expect(ctx.client.retryAfterHonoured).toBe(1);
    expect(ctx.client.calls).toBe(2);
  });

  test('the key travels in a header only, and never into the store or a log line', async () => {
    const gw = new FakeGateway({ keyed: true });
    ctx = makeCollector(gw, { key: 'test-key', base: 'http://gw.example:8090/v1' });
    await ctx.collector.cycle();
    for (const r of gw.requests) {
      if (r.query.limit === '1') continue;
      expect(r.init.headers.Authorization).toBe('Bearer test-key');
    }
    const dump = JSON.stringify(ctx.store.db.query('SELECT * FROM meta').all())
      + JSON.stringify(ctx.store.db.query('SELECT * FROM runs').all())
      + JSON.stringify(ctx.store.db.query('SELECT * FROM accounts').all());
    expect(dump).not.toContain('test-key');
    expect(ctx.collector.client.origin).toBe('http://<gateway>/v1');
  });

  test('a gateway without the feed still gets an offset window that proves its range', async () => {
    const gw = new FakeGateway({ feed: false });
    ctx = makeCollector(gw);
    const summary = await ctx.collector.cycle();
    expect(summary.usage.mode).toBe('offset');
    expect(summary.errors).toEqual([]);
    expect(summary.usage.reconciled_by).toBe('distinct');
    expect(ctx.store.rowCount()).toBe(1);
  });

  test('a period that the gateway does not honour is an error, not a silent short count', async () => {
    const client = new Client({
      base: 'http://127.0.0.1:9/v1',
      fetchImpl: async () => json({
        rows: [{ k: 'k1', t: T0, provider: 'prov-a', providerKeyId: 'real-1', model: 'm1', in: 1, out: 0, status: 200 }],
        period: '2026-01-01T00:00..2026-01-02T00:00',
        total: 1,
      }),
      sleep: async () => {},
    });
    const code = await client.usageRows('2026-12-01T00:00..2026-12-06T03:00').then(() => null, (e) => e.code);
    expect(code).toBe('period_not_honoured');
  });

  test('a 401 is reported as http_401 and not retried into a loop', async () => {
    const gw = new FakeGateway({ keyed: true });
    ctx = makeCollector(gw, { key: '' });
    const code = await ctx.collector.client.accounts().then(() => null, (e) => (e instanceof FetchError ? e.code : e));
    expect(code).toBe('http_401');
    expect(ctx.client.calls).toBe(1);
  });
});
