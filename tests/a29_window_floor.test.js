// A-29 / D-74 (SPEC 018656e): the collection window is a 30-day sliding
// window, not an ever-expanding range back to `dataSince`.
//
//   from = max(dataSince, floorMinute(now - 30 * 86400 s))
//
// `now` is the cycle's one clock (the same instant A-27 retention judges by).
// The reconcile happens before the prune in the same cycle, and the next cycle
// must still be incremental: the retreat back to `dataSince` used to make the
// prefix probe miss every row the prune had just deleted, turning every cycle
// after day 30 into a full window read (P1-R, due 2027-01-08).

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Collector } from '../src/collect.js';
import { Client } from '../src/fetch.js';
import { attribute, projectRow } from '../src/snapshot.js';
import { Store } from '../src/store.js';
import { floorMinute, fmtTs, parseTs } from '../src/time.js';

const MIN = 60 * 1e6;
const DAY = 24 * 60 * MIN;
const DAY_MS = 24 * 60 * 60 * 1000;
// :37 seconds so floorMinute(now - 30d) is strictly before now - 30d
const NOW_MS = Date.UTC(2027, 0, 10, 12, 0, 37);
const NOW_US = NOW_MS * 1000;
const DATA_SINCE_US = NOW_US - 60 * DAY;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json' },
  });
}

/** A period-aware gateway with a ledger that starts 40 days before `now`. */
class WindowGateway {
  constructor(rows, nowFn) {
    this.rows = rows.slice().sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
    this.nowFn = nowFn;
    this.calls = [];
  }

  periodRows(period) {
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
      const period = u.searchParams.get('period') || '';
      const limit = Math.min(Number(u.searchParams.get('limit') || 500), 500);
      const offset = Number(u.searchParams.get('offset') || 0);
      const rows = this.periodRows(period);
      this.calls.push({ period, limit, offset, rows: rows.length });
      return json({ period, rows: rows.slice(offset, offset + limit),
        total: rows.length, limit, offset });
    }
    if (path === '/magpie/accounts') {
      return json({ data: [{ provider: 'prov-a', id: 'real-1', pin: 'prov-a/acc-1',
        kind: 'key', label: 'alpha', on: true }] });
    }
    if (path === '/magpie/quotas/history') return json({ data: [] });
    if (path === '/magpie/quotas') {
      const nowUs = this.nowFn();
      return json({ data: [{ provider: 'prov-a', user: 'alpha', kind: 'key',
        readAt: fmtTs(nowUs),
        windows: [{ name: 'Month', used: 40, remaining: 60, limit: null, unit: null,
          resetsAt: fmtTs(nowUs + 5 * DAY) }] }] });
    }
    return json({ name: 'magpie', version: 'test' });
  };
}

function ledgerRow(k, tMs) {
  return {
    k, t: new Date(tMs).toISOString(), provider: 'prov-a', providerKeyId: 'real-1',
    model: 'm1', in: 10, out: 2, status: 200,
  };
}

const cleanups = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

describe('A-29 / D-74: the window slides at 30 days and never re-reads after the prune', () => {
  test('40-day-old DB: window starts at floorMinute(now-30d), reconciles before prune, next cycle stays incremental', async () => {
    let nowUs = NOW_US;
    const rows = [];
    // one row a day for the last 40 days (all at :37 seconds)
    for (let i = 0; i < 40; i += 1) {
      rows.push(ledgerRow(`d-${String(i).padStart(2, '0')}`, NOW_MS - 40 * DAY_MS + i * DAY_MS));
    }
    // a row in the sub-minute sliver [floor(horizon), horizon): it is inside
    // the minute-granular window and must survive the prune long enough for
    // the same cycle's reconciliation to stay true
    rows.push(ledgerRow('sliver', NOW_MS - 30 * DAY_MS - 20_000));
    // a fresh row, so the window's tail is not idle
    rows.push(ledgerRow('fresh', NOW_MS - 5 * 60 * 1000));

    const gw = new WindowGateway(rows, () => nowUs);
    const home = mkdtempSync(join(tmpdir(), 'magpie-quota-a29-'));
    const store = new Store(home);
    store.setEpochStart(DATA_SINCE_US);
    const client = new Client({
      base: 'http://127.0.0.1:9/v1', key: '', timeout: 5, retries: 0,
      fetchImpl: gw.fetch, sleep: async () => {},
    });
    const collector = new Collector({
      base: 'http://127.0.0.1:9/v1', key: '', store, client,
      serverTzOffset: '+00:00', pagination: 'offset', dataSinceUs: DATA_SINCE_US,
      clock: () => nowUs, log: () => {},
    });
    cleanups.push(() => {
      try { store.close(); } catch { /* closed */ }
      rmSync(home, { recursive: true, force: true });
    });

    // seed the pre-existing 40-day database, as an upgraded store would hold it
    await collector.refreshAccounts();
    const projected = [];
    for (const raw of gw.rows) {
      const [pin, source] = attribute(raw, collector.aliaser);
      const [row] = projectRow({ ...raw, pin }, collector.aliaser, raw.provider, source);
      row.t_us = parseTs(row.t);
      projected.push(row);
    }
    store.upsertRows(projected);
    store.addSamples([{ pin: 'prov-a/acc-1', window: 'Month', at_us: NOW_US - 40 * DAY,
      left: 90, percent: 10, resets_us: null, start_us: null, source: 'poll' }]);
    store.addCreditSamples([{ pin: 'prov-a/acc-1', window: 'credits', at_us: NOW_US - 40 * DAY,
      amount: 1, limit: 100, resets_us: null, unit: 'credits', aside: false, source: 'live' }]);

    const floor1 = floorMinute(NOW_US - 30 * DAY);
    expect(floor1).toBe(floorMinute(NOW_MS * 1000 - 30 * DAY_MS * 1000));
    expect(floor1).toBeGreaterThan(DATA_SINCE_US);

    // ── cycle 1 at `now`: full window starts at now-30d floored, not dataSince
    const first = await collector.cycle();
    expect(first.errors).toEqual([]);
    const w1 = first.usage.window;
    expect(w1.kind).toBe('full');
    expect(w1.from_us).toBe(floor1);
    expect(w1.from_us).toBeGreaterThan(DATA_SINCE_US);
    expect(w1.period.startsWith('2026-12-11T12:00..')).toBe(true);
    expect(w1.reconciled).toBe(true);
    expect(w1.rows_in_store).toBe(w1.total_reported);
    // rows in the window: 30 daily rows (day 30..39) + sliver + fresh
    expect(w1.total_reported).toBe(32);
    // A-11 epoch fields unchanged: the epoch is older than the window
    expect(w1.excluded_before_epoch).toBe(0);
    expect(w1.rows_used_in_era).toBe(w1.total_reported);
    expect(w1.edge_before_epoch_seconds).toBe(0);

    // the prune runs in the same cycle, after the reconciliation above
    expect(first.retention.removed_by_table.usage_rows).toBe(10);
    expect(first.retention.removed_by_table.quota_samples).toBe(1);
    expect(first.retention.removed_by_table.credit_samples).toBe(1);
    expect(parseTs(first.retention.horizon)).toBe(NOW_US - 30 * DAY);
    expect(Number(store.db.query(
      'SELECT COUNT(*) AS n FROM usage_rows WHERE t_us < ?').get(floor1).n)).toBe(0);
    // the sliver row and the exact-horizon daily row are still there
    const sliverUs = NOW_MS * 1000 - 30 * DAY - 20_000 * 1000;
    expect(Number(store.db.query(
      'SELECT COUNT(*) AS n FROM usage_rows WHERE t_us = ?').get(sliverUs).n)).toBe(1);
    expect(Number(store.db.query(
      'SELECT COUNT(*) AS n FROM usage_rows WHERE t_us = ?').get(NOW_US - 30 * DAY).n)).toBe(1);

    // ── cycle 2: 10 minutes later, one new row; must be incremental
    const callsBefore2 = gw.calls.length;
    nowUs = NOW_US + 10 * MIN;
    const newMs = NOW_MS + 8 * 60 * 1000;
    gw.rows.push(ledgerRow('new-2', newMs));
    gw.rows.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
    const second = await collector.cycle();
    expect(second.errors).toEqual([]);
    const w2 = second.usage.window;
    expect(w2.kind).toBe('incremental');
    expect(w2.why).toBe('watermark');
    expect(w2.reconciled).toBe(true);
    expect(w2.rows_in_store).toBe(w2.total_reported);
    expect(w2.from_us).toBe(floorMinute(nowUs - 30 * DAY));
    expect(w2.from_us).toBeGreaterThan(w1.from_us);
    // the tail, not the whole window: no full re-read after the prune
    const cycle2Pages = gw.calls.slice(callsBefore2).filter((c) => c.limit !== 1);
    const served2 = cycle2Pages.reduce((n, c) => n + c.rows, 0);
    expect(served2).toBeLessThanOrEqual(5);
    expect(second.usage.pages).toBeLessThanOrEqual(3);

    // ── cycle 3: another 10 minutes on, still incremental and reconciled
    const callsBefore3 = gw.calls.length;
    nowUs += 10 * MIN;
    const third = await collector.cycle();
    expect(third.errors).toEqual([]);
    const w3 = third.usage.window;
    expect(w3.kind).toBe('incremental');
    expect(w3.reconciled).toBe(true);
    expect(w3.rows_in_store).toBe(w3.total_reported);
    const cycle3Pages = gw.calls.slice(callsBefore3).filter((c) => c.limit !== 1);
    expect(cycle3Pages.reduce((n, c) => n + c.rows, 0)).toBeLessThanOrEqual(5);
  });

  test('when now - 30d <= dataSince the lower bound is the epoch floor, exactly as before', () => {
    const home = mkdtempSync(join(tmpdir(), 'magpie-quota-a29-epoch-'));
    const store = new Store(home);
    cleanups.push(() => {
      try { store.close(); } catch { /* closed */ }
      rmSync(home, { recursive: true, force: true });
    });
    const nowUs = NOW_US;
    // epoch two days ago, with seconds so the minute floor is observable
    const dataSinceUs = nowUs - 2 * DAY - 17e6;
    const c = new Collector({
      base: 'http://127.0.0.1:9/v1', key: '', store,
      serverTzOffset: '+00:00', dataSinceUs, log: () => {},
    });
    const win = c.usagePeriod({ to: nowUs });
    // old behavior: intended was floor(now-45d), eraStart clamped to dataSince,
    // usagePeriod floored it to the minute
    expect(win.from).toBe(floorMinute(dataSinceUs));
    expect(win.from_unaligned_us).toBe(dataSinceUs);
    expect(win.from).toBeGreaterThan(floorMinute(nowUs - 30 * DAY));
  });
});
