// A-27 / D-72 (2026-12-20): collection data is kept for 30 days and older rows
// are physically deleted.
//
//   horizon = now - 30 * 86400 s
//   t <  horizon  -> physically deleted from usage_rows / quota_samples /
//                    credit_samples / runs
//   t >= horizon  -> kept (a row exactly on the horizon stays)
//
// The prune runs once every collection cycle with that cycle's own clock (an
// offline / golden replay passes the snapshot's as_of instead of the wall
// clock); it deletes even when an epoch is in force (D-54/D-55's "no pruning"
// table is void); `dataSince`, the epoch columns and the metadata tables
// (`accounts`, `quota_cards`, `meta`) are untouched. `/health.retention`
// reports `rule` / `horizon` / `removed` / `at`, and a non-empty prune appends
// one `retention_prune` record to `events.jsonl`.

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Collector } from '../src/collect.js';
import { Client } from '../src/fetch.js';
import { QuotaService } from '../src/service.js';
import {
  RETENTION_DAYS, RETENTION_RULE, Store, retentionHorizon,
} from '../src/store.js';
import { fmtTs, parseTs } from '../src/time.js';

const MIN = 60 * 1e6;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// a fixed clock: the assertions are arithmetic, not "whatever today is"
const NOW_MS = Date.UTC(2026, 11, 20, 12, 0, 0);
const NOW_US = NOW_MS * 1000;
const HORIZON_US = NOW_US - 30 * DAY;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json' },
  });
}

/** The smallest gateway the collector needs: accounts, one card, a row page. */
class TinyGateway {
  constructor(rows = []) {
    this.rows = rows.slice().sort((a, b) => (a.t < b.t ? -1 : 1));
  }

  fetch = async (url) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/v1/, '');
    if (path === '/magpie/usage/requests') {
      const period = u.searchParams.get('period') || '';
      const limit = Math.min(Number(u.searchParams.get('limit') || 500), 500);
      const offset = Number(u.searchParams.get('offset') || 0);
      const [a, b] = period.split('..').map((x) => parseTs(`${x}:00Z`));
      const rows = this.rows.filter((r) => {
        const t = parseTs(r.t);
        return t >= a && t <= b;
      });
      return json({ period, rows: rows.slice(offset, offset + limit), total: rows.length, limit, offset });
    }
    if (path === '/magpie/accounts') {
      return json({ data: [{ provider: 'prov-a', id: 'real-1', pin: 'prov-a/acc-1',
        kind: 'key', label: 'alpha', on: true }] });
    }
    if (path === '/magpie/quotas/history') return json({ data: [] });
    if (path === '/magpie/quotas') {
      return json({ data: [{ provider: 'prov-a', user: 'alpha', kind: 'key',
        readAt: fmtTs(NOW_US),
        windows: [{ name: 'Month', used: 40, remaining: 60, limit: null, unit: null,
          resetsAt: '2027-01-01T00:00:00Z' }] }] });
    }
    return json({ name: 'magpie', version: 'test' });
  };
}

/** One row in each of the four time-series tables, at `atUs`. */
function seed(store, { atUs, tag }) {
  store.upsertRows([{ id: `${tag}-u`, k: `${tag}-u`, t: fmtTs(atUs), t_us: atUs,
    pin: 'prov-a/acc-1', pin_source: 'key_id', provider: 'prov-a', model: 'm1',
    in: 10, out: 2, cache_read: null, cache_write: null, reasoning: null, status: 200 }]);
  store.addSamples([{ pin: 'prov-a/acc-1', window: 'Month', at_us: atUs, left: 90,
    resets_us: null, start_us: null, percent: 10, source: 'poll' }]);
  store.addCreditSamples([{ pin: 'prov-a/acc-1', window: 'credits', at_us: atUs, amount: 1,
    limit: 100, resets_us: null, unit: 'credits', aside: false, source: 'live' }]);
  store.recordRun('test', atUs, atUs, true, tag);
}

const countsOf = (store) => ({
  usage_rows: store.db.query('SELECT COUNT(*) AS n FROM usage_rows').get().n,
  quota_samples: store.db.query('SELECT COUNT(*) AS n FROM quota_samples').get().n,
  credit_samples: store.db.query('SELECT COUNT(*) AS n FROM credit_samples').get().n,
  runs: store.db.query('SELECT COUNT(*) AS n FROM runs').get().n,
});

const belowHorizon = (store, col, table) => Number(store.db.query(
  `SELECT COUNT(*) AS n FROM ${table} WHERE ${col} < ?`,
).get(HORIZON_US).n);

let ctx;
afterEach(() => {
  if (!ctx) return;
  ctx.store?.close();
  rmSync(ctx.home, { recursive: true, force: true });
  ctx = null;
});

function makeCollector(gw, { clock = null, dataSinceUs = null } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'magpie-quota-a27-'));
  const store = new Store(home);
  store.setEpochStart(dataSinceUs);
  const client = new Client({
    base: 'http://127.0.0.1:9/v1', key: '', timeout: 5, retries: 0,
    fetchImpl: gw.fetch, sleep: async () => {},
  });
  const collector = new Collector({
    base: 'http://127.0.0.1:9/v1', key: '', store, client, log: () => {},
    serverTzOffset: '+00:00', dataSinceUs, clock,
  });
  ctx = { home, store, collector };
  return ctx;
}

function freshRow(k, atMs) {
  return { k, t: new Date(atMs).toISOString(), provider: 'prov-a', providerKeyId: 'real-1',
    model: 'm1', in: 10, out: 2, status: 200 };
}

describe('A-27 / D-72: the horizon is `now - 30 days`, a pure function of the clock', () => {
  test('horizon = now - 30 * 86400 s; unusable now is null (0 rows), never a wall read', () => {
    expect(RETENTION_DAYS).toBe(30);
    expect(RETENTION_RULE).toContain('30 days');
    expect(retentionHorizon(NOW_US)).toEqual({
      now_us: NOW_US, horizon_us: NOW_US - 30 * 86400 * 1e6,
    });
    expect(retentionHorizon(NOW_US).horizon_us).toBe(HORIZON_US);
    expect(retentionHorizon(null)).toBe(null);
    expect(retentionHorizon(undefined)).toBe(null);
    expect(retentionHorizon('')).toBe(null);
    expect(retentionHorizon(Number.NaN)).toBe(null);
  });

  test('the store treats a null horizon as 0 rows (nothing deleted)', () => {
    const home = mkdtempSync(join(tmpdir(), 'magpie-quota-a27-null-'));
    const store = new Store(home);
    try {
      seed(store, { atUs: NOW_US - 40 * DAY, tag: 'x' });
      const before = countsOf(store);
      const out = store.pruneBefore(null);
      expect(out).toEqual({ removed: 0, usage_rows: 0, quota_samples: 0, credit_samples: 0, runs: 0 });
      expect(countsOf(store)).toEqual(before);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('A-27 / D-72: pruneBefore covers all four time-series tables', () => {
  test('31 days ago deleted, 29 days kept, exact horizon kept — in every table', () => {
    const home = mkdtempSync(join(tmpdir(), 'magpie-quota-a27-tables-'));
    const store = new Store(home);
    try {
      // an epoch in force, and metadata that must survive the prune
      const epochUs = NOW_US - 10 * DAY;
      store.setEpochStart(epochUs);
      store.setMeta('keep.me', 'yes');
      store.setAccounts([{ pin: 'prov-a/acc-1', provider: 'prov-a', kind: 'key', plan: null,
        on: true, label_alias: null, display_name: 'Alpha', updated_us: NOW_US }]);
      store.saveCards([{ pin: 'prov-a/acc-1', provider: 'prov-a', kind: 'key', plan: null,
        read_at: fmtTs(NOW_US), read_at_us: NOW_US, join_: 'native', error: null,
        windows: [{ name: 'Month', used: 40, remaining: 60, limit: null, unit: null,
          resets_at: '2027-01-01T00:00:00Z' }] }]);

      for (const [tag, atUs] of [
        ['old31', NOW_US - 31 * DAY],
        ['keep29', NOW_US - 29 * DAY],
        ['edge', HORIZON_US],
        // one microsecond below the horizon must go: the predicate is `t < horizon`
        ['edge_minus_1us', HORIZON_US - 1],
      ]) seed(store, { atUs, tag });

      const before = countsOf(store);
      expect(before).toEqual({ usage_rows: 4, quota_samples: 4, credit_samples: 4, runs: 4 });

      const out = store.pruneBefore(HORIZON_US);
      expect(out).toEqual({
        removed: 8, usage_rows: 2, quota_samples: 2, credit_samples: 2, runs: 2,
      });
      const after = countsOf(store);
      for (const k of Object.keys(before)) {
        // the `removed` count is the rows the table really lost
        expect(before[k] - after[k]).toBe(out[k]);
        expect(after[k]).toBe(2); // keep29 + edge
      }

      for (const table of ['usage_rows', 'quota_samples', 'credit_samples']) {
        const col = table === 'usage_rows' ? 't_us' : 'at_us';
        const times = store.db.query(`SELECT ${col} AS t FROM ${table} ORDER BY ${col}`)
          .all().map((r) => Number(r.t));
        expect(times).toEqual([HORIZON_US, NOW_US - 29 * DAY]);
      }
      const runTimes = store.db.query('SELECT COALESCE(ended_us, started_us) AS t FROM runs ORDER BY t')
        .all().map((r) => Number(r.t));
      expect(runTimes).toEqual([HORIZON_US, NOW_US - 29 * DAY]);

      // metadata is not deleted
      expect(store.accounts().length).toBe(1);
      expect(store.cardsForEstimate().length).toBe(1);
      expect(store.getMeta('keep.me')).toBe('yes');
      // dataSince and the surviving epoch markers keep their values
      expect(Number(store.getMeta('epoch.start_us'))).toBe(epochUs);
      expect(store.epochStartUs).toBe(epochUs);
      const epochs = store.db.query('SELECT epoch FROM usage_rows ORDER BY t_us')
        .all().map((r) => r.epoch);
      expect(epochs).toEqual([0, 0]); // both are before the epoch and stayed marked 0
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('runs are pruned by their time column (end when present, else start)', () => {
    const home = mkdtempSync(join(tmpdir(), 'magpie-quota-a27-runs-'));
    const store = new Store(home);
    try {
      store.recordRun('old-start-only', HORIZON_US - 1, null, true, 'old');
      store.recordRun('old-end', HORIZON_US - 10 * DAY, HORIZON_US - 1, true, 'old');
      store.recordRun('edge', HORIZON_US, HORIZON_US, true, 'edge');
      store.recordRun('new', NOW_US - HOUR, NOW_US - HOUR, true, 'new');
      const out = store.pruneBefore(HORIZON_US);
      expect(out.runs).toBe(2);
      expect(out.removed).toBe(2);
      const left = store.db.query('SELECT detail FROM runs ORDER BY id').all().map((r) => r.detail);
      expect(left).toEqual(['edge', 'new']);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('A-27 / D-72: every collection cycle prunes with its own clock', () => {
  test('cycle prunes all four tables, /health.retention matches the SQL diff, events records it', async () => {
    const gw = new TinyGateway([
      freshRow('g0', NOW_MS - 20 * 60_000),
      freshRow('g1', NOW_MS - 10 * 60_000),
      freshRow('g2', NOW_MS - 5 * 60_000),
    ]);
    const epochUs = NOW_US - 45 * DAY;
    const c = makeCollector(gw, { dataSinceUs: epochUs });
    seed(c.store, { atUs: NOW_US - 31 * DAY, tag: 'old' });
    seed(c.store, { atUs: NOW_US - 29 * DAY, tag: 'keep' });

    const belowBefore = {
      usage_rows: belowHorizon(c.store, 't_us', 'usage_rows'),
      quota_samples: belowHorizon(c.store, 'at_us', 'quota_samples'),
      credit_samples: belowHorizon(c.store, 'at_us', 'credit_samples'),
      runs: belowHorizon(c.store, 'COALESCE(ended_us, started_us)', 'runs'),
    };
    expect(belowBefore).toEqual({ usage_rows: 1, quota_samples: 1, credit_samples: 1, runs: 1 });

    const real = Date.now;
    Date.now = () => NOW_MS;
    let summary;
    try {
      summary = await c.collector.cycle();
    } finally {
      Date.now = real;
    }
    expect(summary.errors).toEqual([]);
    expect(summary.retention).toBeDefined();

    const ret = c.store.retention();
    expect(ret.rule).toBe(RETENTION_RULE);
    expect(ret.rule).toContain('30 days');
    expect(parseTs(ret.horizon)).toBe(HORIZON_US);
    expect(parseTs(ret.at)).toBe(NOW_US);
    // 1 row per table from 31 days ago; the 29-day rows survive
    expect(ret.removed_by_table).toEqual({
      usage_rows: 1, quota_samples: 1, credit_samples: 1, runs: 1,
    });
    expect(ret.removed).toBe(4);

    // `removed` equals the SQL `SELECT COUNT(*)` difference below the horizon
    const belowAfter = {
      usage_rows: belowHorizon(c.store, 't_us', 'usage_rows'),
      quota_samples: belowHorizon(c.store, 'at_us', 'quota_samples'),
      credit_samples: belowHorizon(c.store, 'at_us', 'credit_samples'),
      runs: belowHorizon(c.store, 'COALESCE(ended_us, started_us)', 'runs'),
    };
    expect(belowAfter).toEqual({ usage_rows: 0, quota_samples: 0, credit_samples: 0, runs: 0 });
    expect(Object.keys(belowBefore).reduce((n, k) => n + (belowBefore[k] - belowAfter[k]), 0))
      .toBe(ret.removed);

    // the 29-day rows are still there; the fresh cycle run row is there too
    expect(c.store.db.query('SELECT COUNT(*) AS n FROM usage_rows WHERE id = ?')
      .get('keep-u').n).toBe(1);
    expect(c.store.db.query('SELECT epoch FROM usage_rows WHERE id = ?').get('keep-u').epoch)
      .toBe(1); // in-era marker kept as-is by the prune
    expect(c.store.lastRun('cycle')).not.toBe(null);
    expect(c.store.db.query("SELECT COUNT(*) AS n FROM runs WHERE detail = 'old'").get().n).toBe(0);

    // dataSince did not change
    expect(c.store.epochStartUs).toBe(epochUs);
    expect(Number(c.store.getMeta('epoch.start_us'))).toBe(epochUs);

    // `/health.retention` carries rule / horizon / removed / at
    const service = new QuotaService({
      store: c.store, collector: c.collector,
      cache: { cached: null, maxAgeMs: 0 }, port: 0, dataSinceUs: epochUs,
    });
    const health = service.health();
    expect(health.retention.rule).toContain('30 days');
    expect(health.retention.horizon).toBe(ret.horizon);
    expect(health.retention.removed).toBe(ret.removed);
    expect(health.retention.at).toBe(ret.at);

    // events.jsonl (0600) holds one retention_prune record with removed + horizon
    const eventsPath = join(c.home, 'events.jsonl');
    expect(statSync(eventsPath).mode & 0o777).toBe(0o600);
    const readEvents = () => readFileSync(eventsPath, 'utf8').trim().split('\n')
      .map((l) => JSON.parse(l));
    const events = readEvents();
    const prune = events.filter((e) => e.event === 'retention_prune');
    expect(prune.length).toBe(1);
    expect(prune[0].removed).toBe(4);
    expect(prune[0].horizon).toBe(ret.horizon);
    expect(JSON.stringify(prune[0])).not.toMatch(/bearer |authorization|x-api-key/i);

    // second cycle, nothing old any more: removed is 0 and no new event is written
    Date.now = () => NOW_MS;
    let second;
    try {
      second = await c.collector.cycle();
    } finally {
      Date.now = real;
    }
    expect(c.store.retention().removed).toBe(0);
    expect(second.retention.removed).toBe(0);
    expect(readEvents().filter((e) => e.event === 'retention_prune').length).toBe(1);
  });

  test('offline / golden replay: the prune clock is the snapshot as_of, never the wall clock', async () => {
    const AS_OF = parseTs('2026-12-06T02:30:32Z');
    // rows shaped like the golden fixture: the oldest is 24 days before as_of,
    // inside the snapshot's own 30 days but 32 days before the wall clock
    const oldUs = AS_OF - 24 * DAY;
    const gw = new TinyGateway([
      { k: 's0', t: new Date(oldUs / 1000).toISOString(),
        provider: 'prov-a', providerKeyId: 'real-1', model: 'm1', in: 10, out: 2, status: 200 },
      freshRow('s1', AS_OF / 1000 - 5 * 60_000),
    ]);
    const c = makeCollector(gw, { clock: AS_OF, dataSinceUs: AS_OF - 60 * DAY });
    seed(c.store, { atUs: oldUs, tag: 'snap' });

    // the wall clock (2026-12-20) would put this row below its horizon; the
    // injected snapshot clock keeps it, which is the point of the escape hatch
    expect(oldUs).toBeLessThan(NOW_US - 30 * DAY);
    expect(oldUs).toBeGreaterThan(AS_OF - 30 * DAY);

    const real = Date.now;
    Date.now = () => NOW_MS;
    let summary;
    try {
      summary = await c.collector.cycle();
    } finally {
      Date.now = real;
    }
    expect(summary.errors).toEqual([]);
    const ret = c.store.retention();
    expect(parseTs(ret.horizon)).toBe(AS_OF - 30 * DAY);
    expect(parseTs(ret.at)).toBe(AS_OF);
    expect(ret.removed).toBe(0);
    expect(c.store.db.query('SELECT COUNT(*) AS n FROM usage_rows WHERE id = ?')
      .get('snap-u').n).toBe(1);
  });
});
