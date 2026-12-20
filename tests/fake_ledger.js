// A gateway shaped like the production one, for the volume work (D-42).
//
// The numbers it reproduces are the ones ADR-0002 §4.25 recorded on <gateway-host>:
// 108,373 usage rows, offset pages of at most 500 rows, one `total` per answer,
// `period` echoed verbatim, and `/magpie/quotas` answering from magpie's cache
// (`kept=1`). It is a fixture, not a model: it holds no real identifiers and
// makes no network calls.
//
// A-27 / D-72 (2026-12-20): the store keeps only 30 days, so the ledger spans
// the 30-day retention window that can actually exist (`days = 29`, one day of
// margin against the clock moving during a pull); the row count and page count
// are unchanged from the 45-day measurement.
//
// Shared by `tests/incremental_window.test.js` (the assertions) and
// `tools/volume_check.mjs` (the printed before/after numbers).

const MIN = 60 * 1000;
const DAY = 86400 * 1000;

export function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json' },
  });
}

/**
 * A gateway shaped like the production one: a ledger inside the 30-day window,
 * offset pages of at most `limit` rows, one `total` per answer, `period`
 * echoed verbatim, and `/magpie/quotas` answering from a cache (`kept=1`).
 */
export class LedgerGateway {
  constructor({ total = 108373, days = 29, nowMs = Date.now(), limitMax = 500 } = {}) {
    this.limitMax = limitMax;
    this.start = nowMs;
    this.rows = [];
    // spread evenly over the window, ending five minutes ago so the first row
    // is inside the certified window
    const span = days * DAY - 5 * MIN;
    for (let i = 0; i < total; i += 1) {
      const t = this.start - 5 * MIN - Math.round((span * i) / total);
      this.rows.push({
        rid: `r${i}`, t: new Date(t).toISOString(),
        provider: 'prov-a', providerKeyId: 'real-1', model: `m${i % 3}`,
        in: 100, out: 20, status: 200,
      });
    }
    this.rows.sort((a, b) => (a.t < b.t ? -1 : 1));
    this.usage = [];
    this.quotas = [];
    this.failAfterPage = null;
    // answer the count/cache probes but not the row reads: the shape of a tail
    // that times out while the previous certificate is still readable
    this.failPages = false;
    this.appended = 0;
  }

  /**
   * New traffic: `n` rows stamped in the last 30 seconds, i.e. *after* the point
   * the collector certifies (it stops at least a minute behind the clock). They
   * are fetched by the tail and certified next cycle — a row inside the
   * certified window that the store does not hold is a real gap, and the
   * collector would (rightly) re-read the window for it.
   *
   * `atMs` stamps them at an absolute time instead, which is how the production
   * shape is reproduced (D-44): rows arrive *between* two cycles, i.e. before
   * the next cycle's certify point but after the previous pull's end.
   */
  append(n, { atMs = null, stepMs = 1000 } = {}) {
    for (let i = 0; i < n; i += 1) {
      const t = atMs === null
        ? this.start - (30 * 1000) + i * stepMs
        : atMs + i * stepMs;
      this.rows.push({
        rid: `n${this.appended}-${i}`, t: new Date(t).toISOString(),
        provider: 'prov-a', providerKeyId: 'real-1', model: 'm1', in: 10, out: 2, status: 200,
      });
    }
    this.appended += n;
    this.rows.sort((a, b) => (a.t < b.t ? -1 : 1));
  }

  /** Rows inside a `period` (two `YYYY-MM-DDTHH:MM` wall stamps, zone = UTC). */
  inPeriod(period) {
    const [a, b] = period.split('..').map((x) => Date.parse(`${x}:00Z`));
    return this.rows.filter((r) => {
      const t = Date.parse(r.t);
      return t >= a && t <= b;
    });
  }

  fetch = async (url) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/v1/, '');
    if (path === '/magpie/usage/requests') {
      const period = u.searchParams.get('period');
      if (period === null) return json({ rows: [], total: 0, next_cursor: 'c', has_more: false });
      const limit = Math.min(Number(u.searchParams.get('limit') || 500), this.limitMax);
      const offset = Number(u.searchParams.get('offset') || 0);
      const rows = this.inPeriod(period);
      this.usage.push({ period, offset, limit, total: rows.length });
      if (this.failPages && limit !== 1) return json({ error: 'boom' }, 503);
      if (this.failAfterPage !== null) {
        const pagesServed = this.usage.filter(
          (r) => r.offset < offset && r.limit === limit,
        ).length;
        if (pagesServed >= this.failAfterPage) {
          return json({ error: 'boom' }, 503);
        }
      }
      return json({
        rows: rows.slice(offset, offset + limit),
        period, total: rows.length, limit, offset,
      });
    }
    if (path === '/magpie/accounts') {
      return json({ data: [{ provider: 'prov-a', id: 'real-1', pin: 'prov-a/acc-1',
        kind: 'key', label: 'alpha', on: true }] });
    }
    if (path === '/magpie/quotas/history') return json({ data: [] });
    if (path === '/magpie/quotas') {
      this.quotas.push(Object.fromEntries(u.searchParams));
      return json({ data: [{ provider: 'prov-a', user: 'alpha', kind: 'key',
        readAt: '2026-12-06T10:20:00.000000Z',
        windows: [{ name: 'Month', used: 40, remaining: 60, limit: null, unit: null,
          resetsAt: '2027-01-01T00:00:00.000000Z' }] }] });
    }
    if (path === '/') return json({ name: 'magpie', version: '0.1.5559' });
    return json({ error: 'not found', path }, 404);
  };
}
