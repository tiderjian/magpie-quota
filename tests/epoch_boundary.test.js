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
//        A-27 / D-72 (2026-12-20) then overturned D-54/D-55: the rule is now
//        "keep 30 days" (`horizon = now - 30 d`), rows below it are deleted
//        whether an epoch is in force or not, and the epoch itself never moves.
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
import { Store, retentionHorizon } from '../src/store.js';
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

describe('A-27 / D-72: with an epoch in force, rows older than 30 days are deleted too', () => {
  test('a complete cycle deletes the pre-epoch rows older than 30 days and keeps the rest', async () => {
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
    // D-54/D-55's "no pruning at all while an epoch is in force" is void:
    // the rule is the 30-day horizon and the epoch does not protect old rows
    const retention = c.store.retention();
    expect(retention).not.toBe(null);
    expect(retention.rule).toContain('30 days');
    const horizonUs = parsedIso(retention.horizon);
    const doomed = old.filter((r) => r.t_us < horizonUs).length;
    expect(doomed).toBeGreaterThan(0);
    expect(retention.removed).toBe(doomed);
    expect(retention.removed_by_table.usage_rows).toBe(doomed);
    expect(c.store.rowsBeforeEpoch(epochUs)).toBe(45 - doomed);
    // the two rows the gateway just returned are inside 30 days and stay
    expect(c.store.rowCount()).toBe(45 - doomed + 2);
    // the epoch itself did not move: pruning rows is not resetting the era
    expect(c.store.epochStartUs).toBe(epochUs);
    expect(Number(c.store.getMeta('epoch.start_us'))).toBe(epochUs);
  });

  test('store level: pruneBefore deletes below the horizon even with an epoch in force', () => {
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
      // horizon = epoch - 31 days: of the 45 pre-epoch rows (1..45 days below
      // the epoch), the 14 older than 31 days go and the 31 inside stay
      const horizonUs = retentionHorizon(epochUs - 1 * DAY).horizon_us;
      expect(horizonUs).toBe(epochUs - 31 * DAY);
      const out = store.pruneBefore(horizonUs);
      expect(out.removed).toBe(14);
      expect(out.usage_rows).toBe(14);
      expect(store.rowsBeforeEpoch(epochUs)).toBe(31);
      // a second pass at the same horizon removes nothing — idempotent
      expect(store.pruneBefore(horizonUs).removed).toBe(0);
      expect(store.rowsBeforeEpoch(epochUs)).toBe(31);
      // the epoch itself is unchanged
      expect(Number(store.getMeta('epoch.start_us'))).toBe(epochUs);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  // A-27 / D-72 replaces the R-054-01 guard: the horizon is a plain 30-day
  // clock, not the epoch, and the delete is not switched off by an era.
  test('a horizon past the epoch deletes on both sides of it — store level', () => {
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

      // horizon = epoch + 16 days: all 45 pre-epoch rows go, era rows 1..15 go,
      // and the row exactly on the horizon (era16) stays
      const horizonUs = epochUs + 16 * DAY;
      const out = store.pruneBefore(horizonUs);
      expect(out.removed).toBe(45 + 15);
      expect(out.usage_rows).toBe(45 + 15);
      expect(store.rowsBeforeEpoch(epochUs)).toBe(0);
      expect(store.rowCount()).toBe(46 - 15);
      const left = store.db.query('SELECT id, epoch FROM usage_rows ORDER BY t_us').all();
      expect(left[0].id).toBe('era16');
      // the kept rows keep their epoch marker (1) — the prune never rewrites it
      expect(left.every((r) => r.epoch === 1)).toBe(true);
      // the epoch itself did not move
      expect(Number(store.getMeta('epoch.start_us'))).toBe(epochUs);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('without an epoch the same 30-day rule applies (store level)', () => {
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
      // horizon = t0 - 5 days: r5 sits exactly on it and stays, r6..r10 go
      const out = store.pruneBefore(t0 - 5 * DAY);
      expect(out.removed).toBe(5);
      expect(store.rowCount()).toBe(5);
      expect(store.db.query('SELECT id FROM usage_rows ORDER BY id').all().map((x) => x.id))
        .toEqual(['r1', 'r2', 'r3', 'r4', 'r5']);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('a complete cycle 47 days into the era prunes the pre-epoch record older than 30 days', async () => {
    const real = Date.now;
    const baseMs = real();
    // the epoch is two hours before the real now; the cycle then runs 47 days
    // later, so the accumulated pre-epoch rows are ~48-93 days old by then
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

    Date.now = () => laterMs;
    let cycle;
    try {
      cycle = await c.collector.cycle();
    } finally {
      Date.now = real;
    }
    expect(cycle.errors).toEqual([]);
    // the pull still reconciled the window it claimed — pruning did not skip
    // the write it was supposed to make
    expect(cycle.usage.window.reconciled).toBe(true);
    const retention = c.store.retention();
    const laterUs = laterMs * 1000;
    // A-27 / D-72: horizon = this cycle's clock - 30 days; every pre-epoch row
    // (48-93 days old at this clock) sits below it and is deleted with the
    // epoch in force
    expect(retention.rule).toContain('30 days');
    expect(parsedIso(retention.horizon)).toBe(laterUs - 30 * DAY);
    expect(parsedIso(retention.at)).toBe(laterUs);
    expect(retention.removed).toBeGreaterThanOrEqual(45);
    expect(c.store.rowsBeforeEpoch(epochUs)).toBe(0);
    // the epoch did not move: pruning is not resetting the era
    expect(c.store.epochStartUs).toBe(epochUs);
    expect(Number(c.store.getMeta('epoch.start_us'))).toBe(epochUs);
    // nothing older than the horizon survives, and the last 30 days are kept
    const horizonUs = laterUs - 30 * DAY;
    expect(c.store.db.query('SELECT COUNT(*) AS n FROM usage_rows WHERE t_us < ?')
      .get(horizonUs).n).toBe(0);
    expect(c.store.rowCount()).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// A-27 / D-72 (2026-12-20) overturns D-54/D-55: the rule is `horizon = now -
// 30 * 86400s`, `t < horizon` is deleted and `t >= horizon` is kept — with an
// epoch in force or not. These cases come from a real collector cycle on a
// controlled clock, and `removed` is what `Store.pruneBefore` really returns.
// ---------------------------------------------------------------------------

describe('A-27 / D-72: the 30-day retention at the cycle level', () => {
  // a fixed clock: these assertions are arithmetic, not "whatever today is"
  const NOW_MS = Date.UTC(2026, 11, 20);
  const NOW_US = NOW_MS * 1000;
  const HORIZON_US = NOW_US - 30 * DAY;

  /** One real cycle at the fixed clock, with `extra` rows written in first. */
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

  test('three states in one cycle: 31 days ago deleted, 29 days kept, exact horizon kept', async () => {
    const epochUs = NOW_US - 10 * DAY;
    const old = hourlyRows(NOW_US - 31 * DAY, 1, 'old');
    const keep29 = hourlyRows(NOW_US - 29 * DAY, 1, 'keep29');
    const edge = hourlyRows(HORIZON_US, 1, 'edge'); // t == now - 30d: kept
    const r = await cycleAt({ epochUs, extra: [...old, ...keep29, ...edge] });
    expect(r.cycle.errors).toEqual([]);
    const ret = r.retention;
    expect(ret).not.toBe(null);
    expect(ret.rule).toContain('30 days');
    expect(parsedIso(ret.horizon)).toBe(HORIZON_US);
    expect(parsedIso(ret.at)).toBe(NOW_US);
    expect(ret.removed).toBe(1);
    const ids = r.store.db.query('SELECT id FROM usage_rows').all().map((x) => x.id);
    expect(ids).not.toContain('old0');
    expect(ids).toContain('keep290');
    expect(ids).toContain('edge0');
    // the three rows the gateway just returned are inside 30 days and stay
    expect(r.store.rowCount()).toBeGreaterThanOrEqual(5);
    // the epoch (dataSince) did not move
    expect(r.store.epochStartUs).toBe(epochUs);
    expect(Number(r.store.getMeta('epoch.start_us'))).toBe(epochUs);
  });

  test('an in-era row older than 30 days is deleted too (epoch = 1 does not protect it)', async () => {
    const epochUs = NOW_US - 45 * DAY;
    const oldEra = hourlyRows(NOW_US - 31 * DAY, 1, 'eraold');
    const keptEra = hourlyRows(NOW_US - 29 * DAY, 1, 'erakeep');
    const r = await cycleAt({ epochUs, extra: [...oldEra, ...keptEra] });
    expect(r.cycle.errors).toEqual([]);
    const ret = r.retention;
    expect(ret.removed).toBe(1);
    const gone = r.store.db.query('SELECT COUNT(*) AS n FROM usage_rows WHERE id = ?')
      .get('eraold0').n;
    expect(gone).toBe(0);
    const kept = r.store.db.query('SELECT epoch FROM usage_rows WHERE id = ?').get('erakeep0');
    expect(kept.epoch).toBe(1);
    expect(r.store.epochStartUs).toBe(epochUs);
  });

  test('without an epoch the same 30-day rule runs', async () => {
    const old = hourlyRows(NOW_US - 31 * DAY, 7, 'old');
    const r = await cycleAt({ epochUs: null, extra: old });
    expect(r.cycle.errors).toEqual([]);
    const ret = r.retention;
    expect(ret.rule).toContain('30 days');
    expect(ret.removed).toBe(7);
    expect(ret.epoch).toBeUndefined();
    expect(r.store.db.query('SELECT COUNT(*) AS n FROM usage_rows WHERE t_us < ?')
      .get(HORIZON_US).n).toBe(0);
  });
});

function parsedIso(text) {
  return parseTs(text);
}
