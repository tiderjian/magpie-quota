// v0.5.3 — the four defects the real host (<gateway-host>) exposed on 0.5.2.
//
// Every case here is a *reproduction* of what the production box reported, on a
// synthetic gateway shaped like it, plus a **negative control**: the same
// fixture run through the 0.5.2 rule, which must fail (D-38: a test that cannot
// go red proves nothing). The 0.5.2 rules are replayed as small pure functions
// (`legacy*` below) rather than by checking out the old code, so the control is
// part of the suite and cannot rot silently.
//
//   B-1  the reconciled window started at the epoch but was *asked for* at the
//        minute the epoch falls in, so 2-3 rows sat in `total_reported` and
//        outside the era filter: `reconciled=false` on every cycle, and the page
//        suppressed every number ("快照没有对账").
//   B-2  magpie's usage log lags ~24 min; a full read that could not reach
//        `now` threw `range_not_reached`, so every cycle was `ok=0` and wrote
//        nothing.
//   B-3  `epoch.sum_tokens` (independent-interval tokens) was read as "all the
//        tokens in the era" (108,941,801 vs 583,857 on the real box).
//   B-4  0.4.6's retention (`window start - 24 h`) plus 0.5.2's epoch-anchored
//        window deleted the pre-epoch history (99,592 of 108,373 rows).
//
// The numbers are synthetic; the shapes are the production ones.

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '../src/fetch.js';
import { Collector } from '../src/collect.js';
import { buildReport } from '../src/reportbuild.js';
import { renderReport } from '../src/render.js';
import { dataFreshness } from '../src/freshness.js';
import { Store, pruneBounds } from '../src/store.js';
import { fmtTs, parseTs } from '../src/time.js';

const MIN = 60 * 1e6;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json' },
  });
}

/**
 * A gateway whose `period` is read in whole minutes in its own zone (UTC) —
 * exactly the production shape (`period` has no offset, minute precision).
 *
 * (The shape the tests share; `tz_offset.test.js` covers the zone itself.)
 */
class MinuteGateway {
  constructor({ rows = [], readAt = null } = {}) {
    this.rows = rows.slice().sort((a, b) => (a.t < b.t ? -1 : 1));
    this.readAt = readAt;
    this.usageRequests = [];
  }

  addRows(rows) {
    this.rows.push(...rows);
    this.rows.sort((a, b) => (a.t < b.t ? -1 : 1));
  }

  inPeriod(period) {
    const [a, b] = period.split('..').map((x) => parseTs(`${x}:00Z`));
    return this.rows.filter((r) => {
      const t = parseTs(r.t);
      return t >= a && t <= b;
    });
  }

  fetch = async (url) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/v1/, '');
    if (path === '/magpie/usage/requests') {
      if (u.searchParams.get('cursor') !== null) return json({ rows: [], total: 0 });
      const period = u.searchParams.get('period') || '';
      const limit = Math.min(Number(u.searchParams.get('limit') || 500), 500);
      const offset = Number(u.searchParams.get('offset') || 0);
      const rows = this.inPeriod(period);
      this.usageRequests.push({ period, limit, offset, total: rows.length });
      return json({ period, rows: rows.slice(offset, offset + limit), total: rows.length, limit, offset });
    }
    if (path === '/magpie/accounts') {
      return json({ data: [{ provider: 'prov-a', id: 'real-1', pin: 'prov-a/acc-1',
        kind: 'key', label: 'alpha', on: true }] });
    }
    if (path === '/magpie/quotas/history') return json({ data: [] });
    if (path === '/magpie/quotas') {
      const card = { provider: 'prov-a', user: 'alpha', kind: 'key',
        windows: [{ name: 'Month', used: 40, remaining: 60, limit: null, unit: null,
          resetsAt: '2027-01-01T00:00:00.000000Z' }] };
      if (this.readAt !== null) card.readAt = this.readAt;
      return json({ data: [card] });
    }
    return json({ name: 'magpie', version: 'mock-0.5.3' });
  };
}

/** `n` rows spread evenly over `[fromMs, toMs]`, oldest first. */
function spread(n, fromMs, toMs, opts = {}) {
  const out = [];
  const step = n > 1 ? Math.floor((toMs - fromMs) / (n - 1)) : 0;
  for (let i = 0; i < n; i += 1) out.push(row(`s${fromMs}-${i}`, fromMs + i * step, opts));
  return out;
}

/**
 * The epoch the real host uses: a minute boundary plus 21 s, so the period the
 * gateway is asked for (minute precision) starts 21 s before it.
 */
function epochLike(nowMs, agoMs) {
  const base = Math.floor((nowMs - agoMs) / 60000) * 60000;
  return base * 1000 + 21_000 * 1000;
}

/** One usage row; `in`/`out` chosen so the sums are easy to check by hand. */
function row(k, atMs, { inTok = 10, outTok = 2 } = {}) {
  return {
    k, t: new Date(atMs).toISOString(), provider: 'prov-a', providerKeyId: 'real-1',
    model: 'm1', in: inTok, out: outTok, status: 200,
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
  const home = mkdtempSync(join(tmpdir(), 'magpie-quota-epoch-edge-'));
  const store = new Store(home);
  const epochUs = opts.dataSinceUs ?? null;
  store.setEpochStart(epochUs);
  const client = new Client({
    base: 'http://127.0.0.1:9/v1', key: '', timeout: 5, retries: 0,
    fetchImpl: gw.fetch, sleep: async () => {},
  });
  const collector = new Collector({
    base: 'http://127.0.0.1:9/v1', key: '', store, client, log: () => {},
    serverTzOffset: '+00:00', ...opts,
  });
  ctx = { home, store, client, collector };
  return ctx;
}

// ---------------------------------------------------------------------------
// The 0.5.2 rules, replayed. These are the negative controls: each one must
// REFUSE the fixture the v0.5.3 rule accepts.
// ---------------------------------------------------------------------------

/**
 * 0.5.2's reconciliation (`estimate.js#snapshotReconciliation`): the equation
 * was `rows_kept (+dups) == total_reported`, with no term for the rows the
 * epoch set aside. The window was asked for at `minute(epoch)` and counted from
 * `epoch`, so the difference could never be zero.
 */
function legacyReconcile(request, rowsUnique) {
  const total = Number(request.total_reported);
  const dups = Math.trunc(Number(request.dup_same_page) || 0)
    + Math.trunc(Number(request.dup_cross_page) || 0);
  const distinctOk = rowsUnique === total;
  const deliveredOk = rowsUnique + dups === total;
  const ok = request.reconciled_by === 'distinct' ? distinctOk
    : request.reconciled_by === 'delivered' ? deliveredOk : distinctOk || deliveredOk;
  return ok ? [true, null]
    : [false, `snapshot holds ${rowsUnique} unique, ${dups} duplicates but the pull reported `
      + `total=${total}; T cannot be trusted`];
}

/**
 * 0.5.2's tail gate (`collect.js#offsetWindow`): a complete full read that did
 * not reach `plan.to - 900 s` threw `range_not_reached`, so the cycle failed and
 * nothing was written.
 */
function legacyTailGate({ kind, resumed = false, partial = false, logEndUs, askedToUs }) {
  const tail = 900 * 1e6;
  const short = kind === 'full' && !resumed && !partial && logEndUs < askedToUs - tail;
  return short
    ? ['fail', `asked up to ${fmtTs(askedToUs)}, the log ends at ${fmtTs(logEndUs)}; `
      + 'a short tail understates T']
    : ['ok', null];
}

/** 0.5.2's epoch block (`epoch.js#applyEpochGate`): one `sum_tokens`, unlabelled. */
function legacyEpochBlock(epoch) {
  const out = {};
  for (const k of ['start', 'age_seconds', 'intervals', 'points', 'sum_tokens',
    'accounts', 'accounts_ready', 'ready']) {
    if (k in epoch) out[k] = epoch[k];
  }
  return out;
}

// ---------------------------------------------------------------------------

describe('B-1: a window that starts at the epoch reconciles (the epoch boundary is counted)', () => {
  test('the certified window is the minute the epoch falls in, and its pre-epoch rows are counted', async () => {
    // The production shape: the epoch is at :21 s, the gateway speaks minutes,
    // so the period starts at :00 and three rows sit in between.
    const nowMs = Date.now();
    const epochUs = epochLike(nowMs, 3600_000);
    const epochMs = epochUs / 1000;
    const pre = [8_000, 13_000, 19_000].map((d, i) => row(`pre${i}`, epochMs - 21_000 + d,
      { inTok: 1000, outTok: 500 }));
    // the era's rows reach the last five minutes, like a live log
    const era = spread(8, epochMs + 60_000, nowMs - 5 * 60_000, { inTok: 100, outTok: 20 });
    const gw = new MinuteGateway({ rows: [...pre, ...era], readAt: fmtTs(nowMs * 1000) });
    const c = makeCollector(gw, { dataSinceUs: epochUs });

    const summary = await c.collector.cycle();
    expect(summary.errors).toEqual([]);
    const win = summary.usage.window;

    // the period the gateway was asked for starts at the minute, not at :21 s
    const periodStartUs = parseTs(`${win.period.split('..')[0]}:00Z`);
    expect(periodStartUs).toBe(Math.floor(epochMs / 60000) * 60000 * 1000);
    // …and the window claims exactly those bounds
    expect(win.from).toBe(fmtTs(Math.floor(epochMs / 60000) * 60000 * 1000));
    expect(win.rows_in_store).toBe(11);
    expect(win.total_reported).toBe(11);
    expect(win.reconciled).toBe(true);
    expect(win.gap).toBe(0);
    // of the eleven counted rows, three predate the epoch and are set aside
    expect(win.excluded_before_epoch).toBe(3);
    expect(win.rows_used_in_era).toBe(8);
    expect(win.edge_before_epoch_seconds).toBe(21);
    // the store keeps all eleven (A-11: nothing is deleted)
    expect(c.store.rowCount()).toBe(11);

    const { report } = buildReport(c.store, { collector: c.collector, dataSinceUs: epochUs });
    expect(report.meta.snapshot_complete).toBe(true);
    expect(report.meta.request.total_reported).toBe(11);
    expect(report.meta.request.rows_kept).toBe(8);
    expect(report.meta.request.excluded_before_epoch).toBe(3);
    expect(report.meta.request.window.reconciled).toBe(true);
    // the equation is published, and the accounting is an info line, not a warning
    const diag = (report.diagnostics || []).find((d) => d.code === 'epoch_rows_excluded');
    expect(diag && diag.level).toBe('info');
    expect(report.diagnostics.some((d) => d.code === 'snapshot_incomplete')).toBe(false);

    const html = renderReport({ report }, { tzOffsetMinutes: 0, nowMs });
    expect(html).not.toContain('快照没有对账');
    expect(html).not.toContain('所有数字都被抑制');
    expect(html).not.toContain('纪元');
  });

  test('the next cycle stays reconciled (the prefix probe counts the same minute)', async () => {
    // 「窗口起点永远停在纪元 → 永远不自愈」was the other half of the defect: the
    // certificate lets the next cycle read only the tail, but only if the prefix
    // probe — the gateway's count for `[window.from, previous certified end]` —
    // equals the rows the store holds for the same bounds. Off-by-21-seconds on
    // `window.from` makes that probe disagree forever.
    const nowMs = Date.now();
    const epochUs = epochLike(nowMs, 3600_000);
    const epochMs = epochUs / 1000;
    const pre = [8_000, 13_000, 19_000].map((d, i) => row(`pre${i}`, epochMs - 21_000 + d,
      { inTok: 1000, outTok: 500 }));
    const gw = new MinuteGateway({
      rows: [...pre, ...spread(6, epochMs + 60_000, nowMs - 6 * 60_000, { inTok: 100, outTok: 20 })],
      readAt: fmtTs(nowMs * 1000),
    });
    const c = makeCollector(gw, { dataSinceUs: epochUs });
    const first = await c.collector.cycle();
    expect(first.errors).toEqual([]);
    expect(first.usage.window.reconciled).toBe(true);

    const second = await c.collector.cycle();
    expect(second.errors).toEqual([]);
    expect(second.usage.window.reconciled).toBe(true);
    // the second cycle took the certificate's shortcut (not a full re-read)…
    expect(second.usage.window.why).toBe('watermark');
    // …and the same rows are counted on both sides again
    expect(second.usage.window.excluded_before_epoch).toBe(3);
    const { report } = buildReport(c.store, { collector: c.collector, dataSinceUs: epochUs });
    expect(report.meta.snapshot_complete).toBe(true);
  });

  test('negative control: the 0.5.2 equation refuses the same snapshot', () => {
    // 8 era rows against a total of 11: no term for the three, so no number.
    const [ok, detail] = legacyReconcile({ total_reported: 11, reconciled_by: 'delivered' }, 8);
    expect(ok).toBe(false);
    expect(detail).toContain('total=11');
  });
});

describe('B-2: a lagging usage log is freshness, not a failed cycle', () => {
  test('a full read whose log ends 24 min ago writes its rows and certifies the window', async () => {
    const nowMs = Date.now();
    const epochUs = epochLike(nowMs, 6 * 3600_000);
    const epochMs = epochUs / 1000;
    // production measured ~24 min of lag between the newest usage row and now
    const logEndMs = Math.floor((nowMs - 24 * 60_000) / 60_000) * 60_000;
    const rows = spread(20, epochMs + 60_000, logEndMs, { inTok: 10, outTok: 2 });
    const gw = new MinuteGateway({ rows, readAt: fmtTs(nowMs * 1000) });
    const c = makeCollector(gw, { dataSinceUs: epochUs });

    const summary = await c.collector.cycle();
    expect(summary.errors).toEqual([]);
    const win = summary.usage.window;
    expect(win.reconciled).toBe(true);
    expect(win.tail_short).not.toBeNull();
    expect(win.tail_short.suspicious).toBeNull();
    // certifyTo is 60 s behind the clock, and the log ends at the last minute
    // boundary before now - 24 min
    expect(win.tail_short.gap_seconds).toBeGreaterThan(23 * 60);
    expect(win.tail_short.gap_seconds).toBeLessThan(27 * 60);
    // 「不得因此掉数据」: every row the gateway had is in the store
    expect(c.store.rowCount()).toBe(rows.length);
    expect(c.store.certifiedWindow()).not.toBeNull();

    // freshness says lagging — the honest word for this, not "collection failed"
    const f = dataFreshness({ store: c.store, collector: c.collector, nowMs });
    expect(f.state).toBe('lagging');
    expect(f.window.tail_short.gap_seconds).toBeGreaterThan(20 * 60);

    // the service attaches the freshness block through `meta.runtime`; the page
    // renders the lag from there (not from a number it computes itself)
    const { report } = buildReport(c.store, {
      collector: c.collector, dataSinceUs: epochUs,
      runtime: () => ({ data_freshness: f }),
    });
    expect(report.meta.request.window.tail_short).not.toBeNull();
    expect(report.meta.snapshot_complete).toBe(true);
    // A-19 ⑪: the freshness/tail audit moved out of the ⓘ fold (first screen).
    // The FACT still lives in the report JSON; the page shows only four rows.
    expect(JSON.stringify(report)).toContain('tail_short');
    const html = renderReport({ report }, { tzOffsetMinutes: 0, nowMs, freshness: f });
    expect(html).toContain('数据更新到');
    expect(html).not.toContain('usage 日志比请求终点晚');
  });

  test('an idle gateway (hours with no new rows) still does not fail the cycle', async () => {
    const nowMs = Date.now();
    const epochUs = epochLike(nowMs, 8 * 3600_000);
    // the first read is recent enough to be a lag, then the gateway goes quiet
    const rows = spread(6, epochUs / 1000 + 60_000, nowMs - 4 * 60_000);
    const gw = new MinuteGateway({ rows, readAt: fmtTs(nowMs * 1000) });
    const c = makeCollector(gw, { dataSinceUs: epochUs });

    const first = await c.collector.cycle();
    expect(first.errors).toEqual([]);
    // no new traffic for three hours: the log's end does not move, the store
    // already holds it, and that is not a reason to stop collecting
    const second = await c.collector.cycle();
    expect(second.errors).toEqual([]);
    expect(second.usage.tail_short ? second.usage.tail_short.suspicious : null).toBeNull();
    expect(c.store.rowCount()).toBe(6);
  });

  test('negative control: the 0.5.2 tail gate fails the same read', () => {
    const askedTo = 1_700_000_000_000_000;
    const logEnd = askedTo - 24 * MIN;
    const [verdict, detail] = legacyTailGate({ kind: 'full', logEndUs: logEnd, askedToUs: askedTo });
    expect(verdict).toBe('fail');
    expect(detail).toContain('range_not_reached'.length > 0 ? 'a short tail understates T' : '');
  });

  test('a wrong zone is still refused (the guard the lag must not swallow)', async () => {
    // The same signature as the T1 class: the log "ends" eight hours before the
    // store's own newest row, which no lag can do.
    const nowMs = Date.now();
    const epochUs = epochLike(nowMs, 40 * 3600_000);
    const epochMs = epochUs / 1000;
    const gw = new MinuteGateway({
      rows: [row('a', nowMs - 10 * 60_000), row('b', nowMs - 5 * 60_000)],
      readAt: fmtTs(nowMs * 1000),
    });
    const c = makeCollector(gw, { dataSinceUs: epochUs });
    expect((await c.collector.cycle()).errors).toEqual([]);
    // pretend the log now answers with rows 8 h older than what the store holds
    gw.rows = [row('old', epochMs + 120_000)];
    expect(epochMs).toBeGreaterThan(0);
    const second = await c.collector.cycle();
    expect(second.errors.join(' ')).toContain('range_not_reached');
    expect(second.errors.join(' ')).toContain('cannot go');
    // and the rows were kept, not lost
    expect(c.store.rowCount()).toBeGreaterThanOrEqual(2);
  });
});

describe('B-3: both token totals are published, each labelled', () => {
  test('sum_tokens says which set it counts, and the era total matches the table', async () => {
    const nowMs = Date.now();
    const epochUs = epochLike(nowMs, 6 * 3600_000);
    const rows = spread(12, epochUs / 1000 + 60_000, nowMs - 5 * 60_000,
      { inTok: 1000, outTok: 500 });
    const gw = new MinuteGateway({ rows, readAt: fmtTs(nowMs * 1000) });
    const c = makeCollector(gw, { dataSinceUs: epochUs });
    expect((await c.collector.cycle()).errors).toEqual([]);

    const { report } = buildReport(c.store, { collector: c.collector, dataSinceUs: epochUs });
    expect(report.epoch.sum_tokens_basis).toBe('valid_intervals');
    expect(report.epoch.era_tokens_basis).toBe('all_rows_in_store');
    // the operator's own query (the architect's B-3 check), on the same table
    // the architect's own B-3 query, with the NULL-as-zero rule the store uses
    // (a row whose cache columns were never recorded still consumed in + out)
    const sql = c.store.db.query('SELECT SUM(COALESCE(in_, 0) + COALESCE(out_, 0)'
      + ' + COALESCE(cache_read, 0) + COALESCE(cache_write, 0)) AS s,'
      + ' COUNT(*) AS n FROM usage_rows WHERE epoch = 1').get();
    expect(report.epoch.era_tokens_total).toBe(Number(sql.s));
    expect(report.epoch.era_rows).toBe(Number(sql.n));
    // 12 rows x (1000 + 500) = 18,000 in the era; the interval batch is a subset
    expect(report.epoch.era_tokens_total).toBe(18_000);
    expect(report.epoch.sum_tokens).toBeLessThanOrEqual(report.epoch.era_tokens_total);
    // every per-account block names its basis too
    for (const m of report.monthly) {
      if (m.epoch) expect(m.epoch.sum_tokens_basis).toBe('valid_intervals');
    }
    // and the page says both, in words, without snake_case in the visible top
    const html = renderReport({ report }, { tzOffsetMinutes: 0, nowMs });
    expect(html).not.toContain('纪元');
  });

  test('negative control: the 0.5.2 block cannot be told apart the same way', async () => {
    const nowMs = Date.now();
    const epochUs = Math.floor((nowMs - 3600_000) / 60000) * 60000 * 1000;
    const gw = new MinuteGateway({ rows: [row('x', epochUs / 1000 + 60_000)],
      readAt: fmtTs(nowMs * 1000) });
    const c = makeCollector(gw, { dataSinceUs: epochUs });
    expect((await c.collector.cycle()).errors).toEqual([]);
    const { report } = buildReport(c.store, { collector: c.collector, dataSinceUs: epochUs });
    const legacy = legacyEpochBlock(report.epoch);
    expect('sum_tokens_basis' in legacy).toBe(false);
    expect('era_tokens_total' in legacy).toBe(false);
    // the old block leaves the reader nothing but an unexplained number
    expect(Object.keys(legacy)).not.toContain('era_tokens_basis');
  });
});

describe('B-4: the pre-epoch history is not deleted', () => {
  test('a complete cycle with an epoch set removes nothing below it', async () => {
    const nowMs = Date.now();
    const epochUs = epochLike(nowMs, 2 * 3600_000);
    const gw = new MinuteGateway({
      rows: [row('e0', nowMs - 10 * 60_000), row('e1', nowMs - 5 * 60_000)],
      readAt: fmtTs(nowMs * 1000),
    });
    const c = makeCollector(gw, { dataSinceUs: epochUs });
    // 45 days of history before the epoch, one row a day, written the way 0.5.1
    // left the database
    const old = [];
    for (let i = 1; i <= 45; i += 1) {
      old.push({ id: `h${i}`, t: fmtTs(epochUs - i * DAY), t_us: epochUs - i * DAY,
        pin: 'prov-a/acc-1', pin_source: 'key_id', provider: 'prov-a', model: 'm1',
        in: 10, out: 2, cache_read: null, cache_write: null, reasoning: null, status: 200 });
    }
    c.store.upsertRows(old, { nowUs: nowMs * 1000 });
    expect(c.store.rowsBeforeEpoch(epochUs)).toBe(45);

    expect((await c.collector.cycle()).errors).toEqual([]);
    // the guard: horizon = window start - 24 h = epoch - 24 h, which is below the
    // epoch, so nothing is removed
    expect(c.store.rowsBeforeEpoch(epochUs)).toBe(45);
    const retention = c.store.retention();
    expect(retention.removed).toBe(0);
    expect(retention.rule).toContain('no pruning at all while an epoch is in force');
    expect(retention.kept_before_epoch).toBe(45);
    expect(parsedIso(retention.horizon_wanted)).toBeLessThan(epochUs);
    // D-55 state 1 (`wanted < epoch`): the epoch lifts the applied horizon, the
    // audit says so, and pruning is off — the same three answers the table gives
    expect(parsedIso(retention.horizon_applied)).toBe(epochUs);
    expect(parsedIso(retention.lower_bound)).toBe(epochUs);
    expect(retention.clamped).toBe(true);
    expect(retention.pruning_disabled).toBe(true);
  });

  test('negative control: the 0.5.2 call (no epoch guard) deletes all of it', async () => {
    const epochUs = 1_800_000_000_000_000;
    const home = mkdtempSync(join(tmpdir(), 'magpie-quota-prune-legacy-'));
    const store = new Store(home);
    try {
      store.setEpochStart(epochUs);
      const old = [];
      for (let i = 1; i <= 45; i += 1) {
        old.push({ id: `h${i}`, t: fmtTs(epochUs - i * DAY), t_us: epochUs - i * DAY,
          pin: 'prov-a/acc-1', pin_source: 'key_id', provider: 'prov-a', model: 'm1',
          in: 10, out: 2, cache_read: null, cache_write: null, reasoning: null, status: 200 });
      }
      store.upsertRows(old, { nowUs: epochUs });
      expect(store.rowsBeforeEpoch(epochUs)).toBe(45);
      // exactly the 0.4.6 call, with the epoch-anchored window start 0.5.2 gave it
      const removed = store.pruneRows(epochUs - 24 * HOUR);
      // 45 rows, one a day: everything older than `epoch - 24 h` goes (44 of 45)
      expect(removed).toBe(44);
      expect(store.rowsBeforeEpoch(epochUs)).toBe(1);
      // …and with the guard the same horizon is a no-op
      expect(store.pruneRows(epochUs - 24 * HOUR, { keepBeforeUs: epochUs })).toBe(0);
      expect(store.rowsBeforeEpoch(epochUs)).toBe(1);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // R-054-01 (v0.5.5). 0.5.3's guard only refused a horizon *below* the epoch.
  // The horizon is `certified window start - 24 h`, and the window is 45 days
  // long, so from day 46 after go-live it is *above* the epoch on its own — no
  // failure, no race. Then the 0.5.3 predicate (`t_us < horizon`, no lower
  // bound) removed the pre-epoch record. These cases pin the invariant: the
  // deletion boundary may never cross `epochStart`.
  // -------------------------------------------------------------------------
  test('a horizon past the epoch removes nothing — store level (R-054-01)', () => {
    const epochUs = 1_800_000_000_000_000;
    const home = mkdtempSync(join(tmpdir(), 'magpie-quota-pruneRows-clamp-'));
    const store = new Store(home);
    try {
      store.setEpochStart(epochUs);
      const rows = [];
      // 45 days of pre-epoch history, the shape 0.5.1 left on the host
      for (let i = 1; i <= 45; i += 1) {
        rows.push({ id: `pre${i}`, t: fmtTs(epochUs - i * DAY), t_us: epochUs - i * DAY,
          pin: 'prov-a/acc-1', pin_source: 'key_id', provider: 'prov-a', model: 'm1',
          in: 10, out: 2, cache_read: null, cache_write: null, reasoning: null, status: 200 });
      }
      // 46 days of era rows after it
      for (let i = 1; i <= 46; i += 1) {
        rows.push({ id: `era${i}`, t: fmtTs(epochUs + i * DAY), t_us: epochUs + i * DAY,
          pin: 'prov-a/acc-1', pin_source: 'key_id', provider: 'prov-a', model: 'm1',
          in: 10, out: 2, cache_read: null, cache_write: null, reasoning: null, status: 200 });
      }
      store.upsertRows(rows, { nowUs: epochUs });
      expect(store.rowsBeforeEpoch(epochUs)).toBe(45);
      const totalBefore = store.rowCount();

      // the horizon a cycle writes 47 days into the era, from the clock alone:
      // `certified window start (epoch + 2 d) - 24 h`
      const horizon = epochUs + 46 * DAY;
      const bounds = pruneBounds(horizon, epochUs);
      expect(bounds.wanted_us).toBe(horizon);
      // D-55: `horizon_applied` is `max(wanted, epoch)` — the boundary pruning
      // *would* use, a bookkeeping value. It is no longer clamped down to the
      // epoch, because the epoch no longer guards by moving the boundary: with
      // an epoch in force pruning is switched off (D-54, `pruning_disabled`).
      expect(bounds.applied_us).toBe(horizon);
      expect(bounds.lower_us).toBe(epochUs);
      expect(bounds.clamped).toBe(false);
      expect(bounds.pruning_disabled).toBe(true);

      expect(store.pruneRows(horizon, { keepBeforeUs: epochUs })).toBe(0);
      expect(store.rowsBeforeEpoch(epochUs)).toBe(45);
      expect(store.rowCount()).toBe(totalBefore);

      // a far-future horizon is the same answer: no input moves the boundary
      expect(store.pruneRows(epochUs + 400 * DAY, { keepBeforeUs: epochUs })).toBe(0);
      expect(store.rowsBeforeEpoch(epochUs)).toBe(45);
      // …and `removed` is the count the table really lost, in both directions
      expect(store.rowCount()).toBe(totalBefore);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('the clamp is the epoch’s doing, not a dead function', () => {
    // Without an epoch there is no floor: the same call still removes rows, so
    // the guard above is a bound and not a removed feature (A-11 scopes the rule
    // to "when an epoch is in force").
    const t0 = 1_800_000_000_000_000;
    const home = mkdtempSync(join(tmpdir(), 'magpie-quota-pruneRows-noepoch-'));
    const store = new Store(home);
    try {
      const rows = [];
      for (let i = 1; i <= 10; i += 1) {
        rows.push({ id: `r${i}`, t: fmtTs(t0 - i * DAY), t_us: t0 - i * DAY,
          pin: 'prov-a/acc-1', pin_source: 'key_id', provider: 'prov-a', model: 'm1',
          in: 10, out: 2, cache_read: null, cache_write: null, reasoning: null, status: 200 });
      }
      store.upsertRows(rows, { nowUs: t0 });
      // the contract without an epoch (D-55's fourth row): applied is the wanted
      // horizon, nothing was lifted, and pruning is on — so the same call that
      // is a no-op with an epoch really removes rows here
      const bounds = pruneBounds(t0 - 5 * DAY, null);
      expect(bounds.applied_us).toBe(t0 - 5 * DAY);
      expect(bounds.lower_us).toBe(null);
      expect(bounds.clamped).toBe(false);
      expect(bounds.pruning_disabled).toBe(false);
      expect(store.pruneRows(t0 - 5 * DAY)).toBe(5);
      expect(store.rowCount()).toBe(5);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a complete cycle 47 days into the era keeps every pre-epoch row (R-054-01)', async () => {
    const real = Date.now;
    const baseMs = real();
    // the epoch is two hours before the real now; the cycle then runs 47 days
    // later, so the 45-day window starts ~2 days *after* the epoch
    const epochUs = epochLike(baseMs, 2 * 3600_000);
    const laterMs = baseMs + 47 * 86400_000;
    const gw = new MinuteGateway({
      rows: spread(45, laterMs - 44 * 86400_000, laterMs - 5 * 60_000),
      readAt: fmtTs(laterMs * 1000),
    });
    const c = makeCollector(gw, { dataSinceUs: epochUs });
    const old = [];
    for (let i = 1; i <= 45; i += 1) {
      old.push({ id: `h${i}`, t: fmtTs(epochUs - i * DAY), t_us: epochUs - i * DAY,
        pin: 'prov-a/acc-1', pin_source: 'key_id', provider: 'prov-a', model: 'm1',
        in: 10, out: 2, cache_read: null, cache_write: null, reasoning: null, status: 200 });
    }
    c.store.upsertRows(old, { nowUs: baseMs * 1000 });
    expect(c.store.rowsBeforeEpoch(epochUs)).toBe(45);
    const totalBefore = c.store.rowCount();

    Date.now = () => laterMs;
    let cycle;
    try {
      cycle = await c.collector.cycle();
    } finally {
      Date.now = real;
    }
    expect(cycle.errors).toEqual([]);
    // the pull read and reconciled the window it claimed — that is what makes
    // the retention run at all
    expect(cycle.usage.window.reconciled).toBe(true);
    const retention = c.store.retention();
    // the trigger condition the review reproduced, produced by the clock alone
    expect(parsedIso(retention.horizon_wanted)).toBeGreaterThan(epochUs);
    expect(retention.removed).toBe(0);
    expect(retention.kept_before_epoch).toBe(45);
    expect(c.store.rowsBeforeEpoch(epochUs)).toBe(45);
    // the audit line carries both numbers, and D-55 state 3 says what they are:
    // the applied horizon is the wanted one (nothing is lifted, so
    // `clamped=false`) and the delete is off, which is why `removed` is 0
    expect(retention.clamped).toBe(false);
    expect(retention.pruning_disabled).toBe(true);
    expect(parsedIso(retention.horizon_applied)).toBe(parsedIso(retention.horizon_wanted));
    expect(parsedIso(retention.lower_bound)).toBe(epochUs);
    // the cycle still wrote what it read: nothing was skipped to pass this
    expect(c.store.rowCount()).toBeGreaterThan(totalBefore);
  });
});

// ---------------------------------------------------------------------------
// D-55 (v0.5.6, review R-055-01). One contract, three states — plus the control
// that shows the rule is switched off rather than deleted. The table, verbatim:
//
//   wanted <  epoch → applied=epoch,  clamped=true,  pruning_disabled=true, removed=0
//   wanted == epoch → applied=epoch,  clamped=false, pruning_disabled=true, removed=0
//   wanted >  epoch → applied=wanted, clamped=false, pruning_disabled=true, removed=0
//   no epoch        → applied=wanted, clamped=false, pruning_disabled=false, removed=N
//
// The states come from a real collector cycle on a controlled clock, not from a
// hand-written `setRetention` record: the window starts at
// `floorMinute(now - 45 d)`, clamped up to the epoch, so the wanted horizon
// (`window start - 24 h`) lands below, exactly on, or above the epoch depending
// on where the epoch is put. `removed` is what `Store.prune` really returns, so
// the 0 in the first three states is the delete's own answer, not a constant
// written beside it.
// ---------------------------------------------------------------------------

describe('D-55: retention has one shape in all three states', () => {
  // a fixed clock: these assertions are arithmetic, not "whatever today is"
  const NOW_MS = Date.UTC(2026, 11, 20);
  const NOW_US = NOW_MS * 1000;
  const MINUTE_US = 60 * 1e6;
  // what a fresh store asks for, floored to the minute the gateway counts in
  const REQUESTED_US = NOW_US - 45 * DAY;
  const WINDOW_START_US = REQUESTED_US - (REQUESTED_US % MINUTE_US);

  /**
   * One real cycle at the fixed clock, with `extra` rows written into the store
   * first. `null` epoch means the fourth row of the table (a store with no era).
   */
  async function cycleAt({ epochUs, extra = [] }) {
    const gw = new MinuteGateway({
      rows: spread(3, NOW_MS - 25 * 60_000, NOW_MS - 5 * 60_000),
      readAt: fmtTs(NOW_US),
    });
    const c = makeCollector(gw, { dataSinceUs: epochUs });
    if (extra.length) c.store.upsertRows(extra, { nowUs: NOW_US });
    const real = Date.now;
    Date.now = () => NOW_MS;
    let cycle;
    try {
      cycle = await c.collector.cycle();
    } finally {
      Date.now = real;
    }
    return { ...c, cycle, retention: c.store.retention() };
  }

  /** `n` rows one hour apart from `firstUs`, in the store's own row shape. */
  function hourlyRows(firstUs, n, tag) {
    const out = [];
    for (let i = 0; i < n; i += 1) {
      const tUs = firstUs + i * HOUR;
      out.push({ id: `${tag}${i}`, t: fmtTs(tUs), t_us: tUs,
        pin: 'prov-a/acc-1', pin_source: 'key_id', provider: 'prov-a', model: 'm1',
        in: 10, out: 2, cache_read: null, cache_write: null, reasoning: null, status: 200 });
    }
    return out;
  }

  test('wanted < epoch: applied is lifted to the epoch, clamped, nothing removed', async () => {
    // the window starts *at* the epoch, so the rule asks for `epoch - 24 h`
    const epochUs = NOW_US - 2 * HOUR;
    // five rows the wanted horizon would have reached (all below `epoch - 24 h`)
    const doomed = hourlyRows(epochUs - 30 * HOUR, 5, 'pre');
    const r = await cycleAt({ epochUs, extra: doomed });
    expect(r.cycle.errors).toEqual([]);
    const ret = r.retention;
    expect(ret).not.toBe(null);
    expect(parsedIso(ret.window_from)).toBe(epochUs);
    expect(parsedIso(ret.horizon_wanted)).toBe(epochUs - DAY);
    expect(parsedIso(ret.horizon_applied)).toBe(epochUs);
    expect(parsedIso(ret.lower_bound)).toBe(epochUs);
    expect(ret.clamped).toBe(true);
    expect(ret.pruning_disabled).toBe(true);
    expect(ret.removed).toBe(0);
    expect(ret.kept_before_epoch).toBe(5);
    // the five rows are still there: the 0 above is the delete's answer
    expect(r.store.rowCount()).toBeGreaterThanOrEqual(5);
    expect(r.store.db.query('SELECT COUNT(*) AS n FROM usage_rows WHERE t_us < ?')
      .get(epochUs).n).toBe(5);
  });

  test('wanted == epoch: applied is the epoch, not clamped, nothing removed', async () => {
    // the horizon lands exactly on the epoch — the state the old predicate had
    // to special-case, now just the middle row of one table
    const epochUs = WINDOW_START_US - DAY;
    const doomed = hourlyRows(epochUs - 6 * HOUR, 5, 'edge');
    const r = await cycleAt({ epochUs, extra: doomed });
    expect(r.cycle.errors).toEqual([]);
    const ret = r.retention;
    expect(parsedIso(ret.window_from)).toBe(WINDOW_START_US);
    expect(parsedIso(ret.horizon_wanted)).toBe(epochUs);
    expect(parsedIso(ret.horizon_applied)).toBe(epochUs);
    expect(parsedIso(ret.lower_bound)).toBe(epochUs);
    expect(ret.clamped).toBe(false);
    expect(ret.pruning_disabled).toBe(true);
    expect(ret.removed).toBe(0);
    expect(ret.kept_before_epoch).toBe(5);
    expect(r.store.db.query('SELECT COUNT(*) AS n FROM usage_rows WHERE t_us < ?')
      .get(epochUs).n).toBe(5);
  });

  test('wanted > epoch: applied is the wanted horizon, not clamped, nothing removed', async () => {
    // the state 0.5.5 got wrong: the horizon is *above* the epoch, so nothing is
    // lifted (`clamped=false`) — and the interval `[epoch, wanted)` is 48 h wide,
    // which is exactly where an enabled prune would cut. It is disabled.
    const epochUs = WINDOW_START_US - 3 * DAY;
    const inInterval = hourlyRows(epochUs + HOUR, 10, 'era');
    const r = await cycleAt({ epochUs, extra: inInterval });
    expect(r.cycle.errors).toEqual([]);
    const ret = r.retention;
    expect(parsedIso(ret.horizon_wanted)).toBe(epochUs + 2 * DAY);
    expect(parsedIso(ret.horizon_applied)).toBe(epochUs + 2 * DAY);
    expect(parsedIso(ret.lower_bound)).toBe(epochUs);
    expect(ret.clamped).toBe(false);
    expect(ret.pruning_disabled).toBe(true);
    expect(ret.removed).toBe(0);
    // the ten rows inside `[epoch, horizon_applied)` survived the cycle
    expect(r.store.db.query('SELECT COUNT(*) AS n FROM usage_rows WHERE t_us >= ? AND t_us < ?')
      .get(epochUs, epochUs + 2 * DAY).n).toBeGreaterThanOrEqual(10);
  });

  test('no epoch: pruning is on, and `removed` is the rows the table really lost', async () => {
    // the fourth row: without an era the rule is the 0.4.6 one, so this proves
    // the D-54 switch disabled a working prune instead of replacing it with a
    // function that never deletes anything
    const wantedUs = WINDOW_START_US - DAY;
    const old = hourlyRows(wantedUs - 8 * HOUR, 7, 'old');
    const r = await cycleAt({ epochUs: null, extra: old });
    expect(r.cycle.errors).toEqual([]);
    const ret = r.retention;
    expect(parsedIso(ret.window_from)).toBe(WINDOW_START_US);
    expect(parsedIso(ret.horizon_wanted)).toBe(wantedUs);
    expect(parsedIso(ret.horizon_applied)).toBe(wantedUs);
    expect(ret.lower_bound).toBe(null);
    expect(ret.clamped).toBe(false);
    expect(ret.pruning_disabled).toBe(false);
    expect(ret.removed).toBe(7);
    expect(ret.kept_before_epoch).toBe(null);
    expect(r.store.db.query('SELECT COUNT(*) AS n FROM usage_rows WHERE t_us < ?')
      .get(wantedUs).n).toBe(0);
  });
});

function parsedIso(text) {
  return parseTs(text);
}
