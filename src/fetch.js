// Read-only HTTP access to a magpie gateway — a port of mqproto/fetch.py.
//
// Rules encoded here (measured on the prototype, and they still hold):
// * only GETs, and only the read-only `/magpie/*` paths this collector needs;
// * the gateway key is read once, sent as a header, and never written to disk,
//   logged or echoed — errors name the path and the status only;
// * a timeout plus a small bounded retry, and a 429 honours Retry-After once;
// * `usage/requests` returns at most 500 rows a page. **Offset is the default**
//   (SPEC A-3): an offset pull is accepted only when the rows received reconcile
//   with the server's `total`, by distinct or by delivered rows. The keyset
//   change feed (`?cursor=`) is opt-in and is never the default — with it a row
//   deleted and a row re-delivered between pages keep the counts equal and the
//   missing row is invisible (D-12), which is why it cannot be what an audit
//   runs on unless the operator asked for it;
// * `/magpie/quotas` is read `?kept=1` (magpie's own cache) unless the caller
//   explicitly asks for a vendor read (SPEC A-2: no path may touch a vendor by
//   default).

import { createHash } from 'node:crypto';

export const PAGE_LIMIT_MAX = 500;

export class FetchError extends Error {
  constructor(path, code, detail = '') {
    super(`${path}: ${code}${detail ? ` — ${detail}` : ''}`);
    this.name = 'FetchError';
    this.path = path;
    this.code = code;
    this.detail = detail;
    this.stats = null;
  }
}

function headersFor(key) {
  const h = { Accept: 'application/json' };
  if (key) h.Authorization = `Bearer ${key}`;
  return h;
}

function scrubBase(base) {
  // `http://host:port/v1` -> `http://<gateway>/v1` for anything printed
  const m = /^([a-z]+):\/\/([^/]+)(\/.*)?$/.exec(base);
  if (!m) return base;
  const host = m[2].split(':')[0];
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]') return base;
  return `${m[1]}://<gateway>${m[3] || ''}`;
}

export { scrubBase };

function retryAfter(headers, dflt = 1.0, cap = 30.0) {
  const raw = headers.get('retry-after');
  const wait = Number.parseFloat(String(raw ?? '').trim());
  if (!Number.isFinite(wait)) return dflt;
  return Math.min(Math.max(wait, 0), cap);
}

function expectDict(obj, path) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new FetchError(path, 'bad_shape', `expected an object, got ${obj === null ? 'null' : typeof obj}`);
  }
  return obj;
}

function expectDataList(obj, path) {
  expectDict(obj, path);
  const data = obj.data;
  if (data === undefined || data === null) return obj;
  if (!Array.isArray(data)) throw new FetchError(path, 'bad_shape', 'expected `data` to be a list');
  for (const item of data) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new FetchError(path, 'bad_shape', '`data[]` holds a non-object');
    }
  }
  return obj;
}

function expectUsagePage(obj, feed = false) {
  const path = '/magpie/usage/requests';
  expectDict(obj, path);
  const rows = obj.rows;
  if (rows !== undefined && rows !== null && !Array.isArray(rows)) {
    throw new FetchError(path, 'bad_shape', '`rows` is not a list');
  }
  for (const r of rows || []) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      throw new FetchError(path, 'bad_shape', '`rows[]` holds a non-object');
    }
  }
  if (!feed && obj.total !== undefined && obj.total !== null && typeof obj.total !== 'number') {
    throw new FetchError(path, 'bad_shape', '`total` is not a number');
  }
  if (obj.period !== undefined && obj.period !== null && typeof obj.period !== 'string') {
    throw new FetchError(path, 'bad_shape', '`period` is not a string');
  }
  if (feed) {
    if (obj.deleted !== undefined && obj.deleted !== null && !Array.isArray(obj.deleted)) {
      throw new FetchError(path, 'bad_shape', '`deleted` is not a list');
    }
    if (obj.has_more !== undefined && obj.has_more !== null && typeof obj.has_more !== 'boolean') {
      throw new FetchError(path, 'bad_shape', '`has_more` is not a boolean');
    }
  }
  return obj;
}

/** Identity of a usage row (mqproto.fetch.row_key), hashed as the snapshot's `k`. */
export function rowKey(r) {
  const fid = r._feed_id;
  if (typeof fid === 'string' && fid) return `feed:${fid}`;
  if (r.rid) return `rid:${r.rid}`;
  return `c:${['route_id', 't', 'provider', 'providerKeyId', 'providerAccount', 'model',
    'in', 'out', 'status', 'ep', 'session'].map((k) => String(r[k] ?? '')).join('|')}`;
}

export function rowFingerprint(raw) {
  return `h:${createHash('sha256').update(rowKey(raw)).digest('hex').slice(0, 12)}`;
}

export class Client {
  constructor({ base, key = '', timeout = 30.0, retries = 2, backoff = 1.0,
    maxSeconds = 300.0, fetchImpl = null, sleep = null, clock = null } = {}) {
    this.base = String(base || '').replace(/\/+$/, '');
    this._key = key || '';
    this.timeout = timeout;
    this.retries = Math.max(0, retries);
    this.backoff = backoff;
    this.calls = 0;
    this.retryAfterHonoured = 0;
    this._fetch = fetchImpl || globalThis.fetch;
    this._sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this._clock = clock || ((ms) => Date.now() / 1000);
    // D-44 #3: this is the *default budget of one pull*, not a deadline for the
    // process. 0.4.6 set `this._deadline = now + maxSeconds` here — once per
    // client, and the client lives as long as the process — so five minutes
    // after start-up every request threw `budget_exceeded`, the pull wrote
    // nothing, and the sampler counted five errors and stopped. The deadline is
    // now passed per pull (`budget: {at, seconds}`), rearmed at every cycle by
    // the caller that knows where a cycle begins.
    this.maxSeconds = maxSeconds;
    this.origin = scrubBase(this.base);
  }

  /**
   * A budget for one pull, in the shape the requests take.
   *
   * `seconds <= 0` means "no budget": a single request still has its own
   * `timeout`, so an unbounded pull is bounded per request, never forever.
   */
  budgetOf(seconds = this.maxSeconds, now = this._clock()) {
    const s = Number(seconds);
    if (!Number.isFinite(s) || s <= 0) return null;
    return { at: now + s, seconds: s };
  }

  _checkDeadline(budget, path = '/magpie/usage/requests') {
    if (budget && this._clock() > budget.at) {
      throw new FetchError(path, 'budget_exceeded',
        `this pull exceeded its ${budget.seconds}s budget; the rows read so far are kept `
        + 'and the next cycle continues from that offset (D-42(c))');
    }
  }

  async _getJson(path, query = null, { budget = null, retries = null } = {}) {
    const url = new URL(this.base + path);
    if (query) {
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
    }
    // A caller that owns the retry policy (the sampler, D-46/A-10) passes 0:
    // one reading is then exactly one GET, so `/health`'s request counters are
    // the number of requests the gateway saw, not a number that hides two
    // silent retries behind a 429.
    const attempts = Math.max(0, Math.trunc(Number(retries ?? this.retries) || 0));
    let last = null;
    for (let attempt = 0; attempt <= attempts; attempt += 1) {
      this._checkDeadline(budget, path);
      if (attempt) await this._sleep(this.backoff * attempt * 1000);
      this.calls += 1;
      let res;
      try {
        res = await this._fetch(url, {
          method: 'GET',
          headers: headersFor(this._key),
          signal: AbortSignal.timeout(this.timeout * 1000),
        });
      } catch (e) {
        last = new FetchError(path, 'network', String(e && e.message ? e.message : e).slice(0, 160));
        continue;
      }
      const status = res.status;
      if (status === 429) {
        const wait = retryAfter(res.headers, this.backoff);
        last = new FetchError(path, 'rate_limited', `429 retry_after=${wait}s`);
        this._sleep(wait * 1000);
        this.retryAfterHonoured += 1;
        continue;
      }
      if (status >= 500 && status < 600) {
        last = new FetchError(path, 'server_error', String(status));
        continue;
      }
      const text = await res.text();
      if (status !== 200) {
        throw new FetchError(path, `http_${status}`, text.slice(0, 160));
      }
      try {
        return JSON.parse(text);
      } catch (e) {
        throw new FetchError(path, 'bad_json', String(e.message).slice(0, 160));
      }
    }
    throw last || new FetchError(path, 'network');
  }

  root() {
    return expectDict(this._getJson('/'), '/').then((d) => d);
  }

  async accounts() {
    return expectDataList(await this._getJson('/magpie/accounts'), '/magpie/accounts');
  }

  /**
   * The quota cards. `kept` defaults to **true** (SPEC A-2): `?kept=1` answers
   * from magpie's own cache and touches no vendor. A live read is something a
   * caller asks for by passing `false`/`kept: 0`, never something it gets by
   * forgetting an argument — the old default here (`false`) is exactly how
   * `cli collect` came to read every provider without saying so.
   */
  async quotas(kept = true, { retries = null, budget = null } = {}) {
    // D-46/A-9: the live read says so on the wire — `kept=0`, not "no query
    // parameter". Both mean "ask the vendors" to this gateway, but only the
    // explicit 0 lets a reader of the request log tell a live read from a
    // cached one without knowing what an absent parameter means.
    return expectDataList(await this._getJson('/magpie/quotas', { kept: kept ? 1 : 0 },
      { retries, budget }), '/magpie/quotas');
  }

  async history(days = 45) {
    return expectDataList(await this._getJson('/magpie/quotas/history', { days: String(days) }),
      '/magpie/quotas/history');
  }

  /**
   * The one request SPEC A-3 allows as a probe: the real `period`, one row, and
   * both answers read back.
   *
   * The old probe asked `?cursor=now&limit=1` and looked only for a
   * `next_cursor`. That answers "does a change feed exist", which is a different
   * question from "can this pull be reconciled": a snapshot taken that way had
   * `total_reported=null` with `rows_fetched=22 / rows_kept=102732` (D-15, R2)
   * and still looked complete. So the probe asks for the period it is about to
   * ask for, and reads back the echo **and** the count; either one missing means
   * the pull cannot be audited, and the caller falls back to offset pages.
   */
  async probeUsage(period, { budget = null } = {}) {
    const d = await this._getJson('/magpie/usage/requests', { period, limit: 1, offset: 0 }, { budget });
    const obj = d && typeof d === 'object' ? d : {};
    const echo = typeof obj.period === 'string' ? obj.period : null;
    const total = obj.total === null || obj.total === undefined ? null : Number(obj.total);
    const totalOk = total !== null && Number.isFinite(total);
    return {
      period_asked: period,
      period_echo: echo,
      period_echo_ok: echo !== null && echo === period,
      total_reported: totalOk ? total : null,
      total_ok: totalOk,
      feed_available: Object.prototype.hasOwnProperty.call(obj, 'next_cursor'),
      audited: echo !== null && echo === period && totalOk,
    };
  }

  /**
   * The gateway's own count for one absolute `period` — one cheap request.
   *
   * D-42: an incremental pull reads only the newest slice of the window, so the
   * number that certifies the *window* has to come from somewhere other than the
   * slice's own page count. This is that request: `limit=1&offset=0`, the same
   * period the pull uses, and the same two answers SPEC A-3 asks for (the echo
   * and the count). It returns no rows to keep — the caller already knows them.
   */
  async usageCount(period, { budget = null } = {}) {
    const d = expectUsagePage(await this._getJson('/magpie/usage/requests',
      { period, limit: 1, offset: 0 }, { budget }));
    if (d.period !== period) {
      throw new FetchError('/magpie/usage/requests', 'period_not_honoured',
        `asked ${JSON.stringify(period)}, echoed ${JSON.stringify(d.period)}`);
    }
    const total = d.total === null || d.total === undefined ? null : Number(d.total);
    return {
      period, period_echo: d.period, period_echo_ok: true,
      total: Number.isFinite(total) ? total : null,
    };
  }

  /**
   * All rows of one absolute `period`, offset pages; only when provably complete.
   *
   * **D-42, three things this loop now does that it did not at 0.4.5:**
   *
   *   (a) *adaptive pages* — the allowance is `ceil(total / limit) + margin`
   *       once the first page reports a `total`, clamped by `hardPages`. The old
   *       fixed 40 pages (20,000 rows) could not read a real 108,373-row window
   *       and failed every cycle. The blind cap (`maxPages`) only applies until
   *       a total is known, because before that nothing can be computed.
   *   (b) *resumable progress* — an interruption (the time budget, a timeout, a
   *       5xx that outlives the retries) no longer throws the rows away. The
   *       caller gets the rows fetched so far **and** `stats.resume_offset`, so
   *       the next run continues from that offset instead of starting over.
   *       A `period_not_honoured` or `bad_shape` answer still fails closed: an
   *       answer that does not honour the request cannot be resumed into trust.
   *   (c) *truncation is still recorded* — hitting either cap sets
   *       `truncated_reason`/`partial`, never "complete". The difference from
   *       0.4.5 is that the rows are kept.
   *
   * `startOffset`/`prior*` let a later run continue a period already begun; the
   * counts it returns are cumulative for that period (`rows_kept` includes
   * `priorKept`), so the reconciliation rule of SPEC A-3 is unchanged.
   */
  async usageRows(period, {
    pageLimit = PAGE_LIMIT_MAX, maxPages = 500, pageMargin = 3, hardPages = 400,
    startOffset = 0, priorKept = 0, priorPages = 0, priorFetched = 0,
    priorDeduped = 0, onProgress = null, budget = null,
  } = {}) {
    const limit = Math.min(Number(pageLimit), PAGE_LIMIT_MAX);
    const blindCap = Math.max(1, Number(maxPages));
    const ceiling = Math.max(1, Number(hardPages) || blindCap);
    const margin = Math.max(0, Number(pageMargin) || 0);
    const rows = [];
    const stats = {
      pagination: 'offset', period, limit, pages: 0, total: null, deduped: 0,
      rows_fetched: 0, rows_kept: 0, dup_same_page: 0, dup_cross_page: 0,
      hit_cap: false, reconciled_by: null, complete: false, truncated_reason: null,
      total_first: null, total_last: null, total_grew: 0,
      // P3-1 / A-3: the pull *verifies* the period echo on every page (a
      // mismatch throws above) but used to throw the evidence away, leaving
      // `request.period_echoed` a field that could only ever be null. It is
      // recorded now, with where it came from.
      period_echoed: null, period_source: null,
      // D-42: how the page allowance was derived, and whether this run stopped
      // early with work left over (`partial` + `resume_offset`).
      adaptive: {
        blind_pages: blindCap, hard_pages: ceiling, page_margin: margin,
        pages_needed: null, allowance: blindCap, total_known: false,
      },
      start_offset: Math.max(0, Math.trunc(Number(startOffset) || 0)),
      prior_pages: Math.max(0, Math.trunc(Number(priorPages) || 0)),
      prior_rows_kept: Math.max(0, Math.trunc(Number(priorKept) || 0)),
      prior_rows_fetched: Math.max(0, Math.trunc(Number(priorFetched) || 0)),
      prior_deduped: Math.max(0, Math.trunc(Number(priorDeduped) || 0)),
      partial: false, interrupted_by: null, resume_offset: null,
      certified_to: null,
    };
    // D-44 #3: the budget belongs to *this pull*; it was armed by the caller
    // that knows where a cycle begins (a client-wide deadline is what made
    // every pull after five minutes of uptime fail instantly in 0.4.6).
    const startedAt = this._clock();
    const overBudget = () => budget !== null && budget !== undefined
      && this._clock() > budget.at;
    stats.budget = {
      seconds: budget ? budget.seconds : null,
      remaining_seconds: budget ? Math.max(0, Math.round(budget.at - startedAt)) : null,
      elapsed_seconds: 0, hit: false,
    };
    const seen = new Map();
    let offset = stats.start_offset;
    let count = 0; // pages read in *this* run
    while (true) {
      if (overBudget()) {
        // D-44 #3 / D-42(c): stop *between* pages, keep what was read and hand
        // the caller the offset to continue from. Never throw the rows away.
        stats.partial = true;
        stats.interrupted_by = 'budget_exceeded';
        stats.truncated_reason = 'budget_exceeded';
        stats.resume_offset = offset;
        stats.budget.hit = true;
        break;
      }
      const allowance = stats.adaptive.allowance;
      if (count >= allowance) {
        stats.hit_cap = true;
        stats.truncated_reason = stats.adaptive.total_known
          ? 'pagination_truncated' : 'max_pages_reached';
        break;
      }
      let d;
      try {
        d = expectUsagePage(await this._getJson('/magpie/usage/requests',
          { period, limit, offset }, { budget }));
      } catch (e) {
        // nothing read yet: there is no progress to keep, so the error stands
        if (count === 0 && stats.prior_pages === 0) throw e;
        // D-42(c): keep what the earlier pages delivered and hand the caller the
        // offset to resume from. The reason is recorded either way.
        stats.partial = true;
        stats.interrupted_by = e && e.code ? e.code : 'error';
        stats.truncated_reason = stats.interrupted_by;
        offset = stats.resume_offset === null ? offset : stats.resume_offset;
        break;
      }
      if (d.period !== period) {
        throw new FetchError('/magpie/usage/requests', 'period_not_honoured',
          `asked ${JSON.stringify(period)}, echoed ${JSON.stringify(d.period)}`);
      }
      if (stats.period_echoed === null && typeof d.period === 'string') {
        // the echo is the same on every page by the check above; the first one
        // is the evidence
        stats.period_echoed = d.period;
        stats.period_source = 'vendor_echoed';
      }
      count += 1;
      stats.pages = stats.prior_pages + count;
      const totalNow = d.total ?? null;
      if (totalNow !== null) {
        if (stats.total_last !== null && Number(totalNow) > Number(stats.total_last)) stats.total_grew += 1;
        if (stats.total_first === null) stats.total_first = totalNow;
        stats.total_last = totalNow;
        // D-42(a): from the first page that reports a total, the allowance is
        // the number of pages this answer actually needs plus a margin, and the
        // hard ceiling is the only thing that may cut it short.
        const need = Math.ceil(Number(totalNow) / limit);
        stats.adaptive.total_known = true;
        stats.adaptive.pages_needed = need;
        stats.adaptive.allowance = Math.min(Math.max(1, need + margin), ceiling);
      }
      if (Number(totalNow) < Number(stats.total || 0)) {
        stats.total = totalNow;
        stats.truncated_reason = 'rows_disappeared';
        break;
      }
      stats.total = totalNow;
      const page = d.rows || [];
      stats.rows_fetched += page.length;
      for (const r of page) {
        const k = rowKey(r);
        const first = seen.get(k);
        if (first !== undefined) {
          stats.deduped += 1;
          if (first === stats.pages) stats.dup_same_page += 1;
          else stats.dup_cross_page += 1;
          continue;
        }
        seen.set(k, stats.pages);
        rows.push(r);
      }
      offset += page.length;
      stats.resume_offset = offset;
      const keptNow = stats.prior_rows_kept + rows.length;
      stats.rows_kept = keptNow;
      if (totalNow !== null && keptNow >= Number(totalNow)) break;
      if (page.length < limit) break;
      if (typeof onProgress === 'function') {
        onProgress({ pages: stats.pages, rows_fetched: stats.rows_fetched,
          allowance, total: stats.total });
      }
    }
    stats.budget.elapsed_seconds = Math.max(0, Math.round(this._clock() - startedAt));
    if (stats.interrupted_by === 'budget_exceeded') stats.budget.hit = true;
    // cumulative for the period: what earlier runs delivered plus this run's
    // distinct rows. `rows_fetched` stays *this run's* count (the report says
    // so), and `prior_rows_fetched` carries the rest.
    stats.rows_kept = stats.prior_rows_kept + rows.length;
    const total = stats.total;
    if (stats.truncated_reason === null) {
      const kept = stats.rows_kept;
      const dupAll = stats.deduped + stats.prior_deduped;
      if (total === null) stats.truncated_reason = 'total_missing';
      else if (kept === Math.trunc(total)) stats.reconciled_by = 'distinct';
      else if (kept + dupAll === Math.trunc(total)) stats.reconciled_by = 'delivered';
      else if (kept < Math.trunc(total)) stats.truncated_reason = 'pagination_truncated';
      else stats.truncated_reason = 'reconciliation_failed';
      if (stats.truncated_reason === null && stats.hit_cap) stats.capped_but_complete = true;
    }
    stats.complete = stats.truncated_reason === null;
    if (stats.truncated_reason === 'pagination_truncated') {
      // D-42(b)/(c): the hard ceiling cut the pull short (a window larger than
      // 200,000 rows). That is still `truncated` — but the rows are kept and the
      // offset is recorded, so the window is read across runs instead of never.
      stats.partial = true;
    }
    if (!stats.complete && !stats.partial) {
      // `total_missing` / `reconciliation_failed` / `rows_disappeared`: an answer
      // that cannot be audited is refused the way it always was. Only an
      // interruption (D-42(c)) keeps its rows.
      const err = new FetchError('/magpie/usage/requests', stats.truncated_reason,
        `rows_fetched=${stats.rows_fetched} rows_kept=${stats.rows_kept} total_reported=${total} `
        + `pages=${stats.pages} limit=${limit} max_pages=${stats.adaptive.allowance} `
        + `hard_pages=${ceiling}`);
      err.stats = stats;
      throw err;
    }
    return [rows, stats];
  }

  /** Every change after a cursor (D-12); completeness is the journal's end. */
  async usageRowsKeyset({ pageLimit = PAGE_LIMIT_MAX, maxPages = 500, cursor = 'start',
    onProgress = null, budget = null } = {}) {
    const limit = Math.min(Number(pageLimit), PAGE_LIMIT_MAX);
    const cap = Math.max(1, Number(maxPages));
    const path = '/magpie/usage/requests';
    const stats = {
      pagination: 'keyset', limit, pages: 0, total: null, deleted: 0, deleted_unseen: 0,
      rows_fetched: 0, rows_kept: 0,
      // R2: the count of *distinct ids* read (after upserts were collapsed); the
      // old name read as if it counted rows delivered. The alias stays for one
      // schema version (D-22).
      rows_unique_before_period: 0, rows_read_before_period: 0,
      deduped: 0, dup_same_page: 0, dup_cross_page: 0,
      hit_cap: false, reconciled_by: 'feed', complete: false, truncated_reason: null,
      cursor_end_reached: false, period: null, period_echoed: null, period_source: null,
      rows_outside_period: 0, count_corroborated: false,
      tombstone_count: 0,
      last_cursor: cursor, deleted_ids: [],
    };
    const seen = new Map();
    let cur = cursor;
    while (true) {
      if (stats.pages >= cap) {
        stats.hit_cap = true;
        stats.truncated_reason = 'max_pages_reached';
        break;
      }
      if (budget && this._clock() > budget.at) {
        stats.truncated_reason = 'budget_exceeded';
        break;
      }
      const d = expectUsagePage(await this._getJson(path, { cursor: cur, limit }, { budget }), true);
      if (!('next_cursor' in d)) {
        throw new FetchError(path, 'feed_not_supported',
          'the answer carries no next_cursor; this gateway does not serve the change feed');
      }
      stats.pages += 1;
      for (const r of d.rows || []) {
        const fid = r.id;
        if (typeof fid !== 'string' || !fid) throw new FetchError(path, 'bad_shape', 'a feed row has no id');
        const row = { ...r, _feed_id: fid };
        if (seen.has(fid)) stats.deduped += 1;
        seen.set(fid, row);
      }
      for (const gone of d.deleted || []) {
        if (!gone || typeof gone.id !== 'string') throw new FetchError(path, 'bad_shape', 'a tombstone has no id');
        if (seen.delete(gone.id)) stats.deleted += 1;
        // a tombstone for a row we never held changes nothing; it is counted so
        // the reconciliation can explain the difference (C5)
        else stats.deleted_unseen += 1;
        stats.deleted_ids.push(gone.id);
      }
      if (d.total !== null && d.total !== undefined) stats.total = d.total;
      stats.rows_fetched += (d.rows || []).length;
      if (typeof onProgress === 'function') {
        onProgress({ pages: stats.pages, rows_fetched: stats.rows_fetched, first: stats.pages === 1 });
      }
      const nxt = d.next_cursor;
      if (typeof nxt !== 'string' || !nxt) {
        throw new FetchError(path, 'feed_cursor_missing', 'has_more is set but no next_cursor came with it');
      }
      cur = nxt;
      stats.last_cursor = nxt;
      if (!d.has_more) {
        stats.cursor_end_reached = true;
        break;
      }
    }
    const rows = [...seen.values()];
    stats.rows_unique_before_period = rows.length;
    stats.rows_read_before_period = stats.rows_unique_before_period;
    stats.tombstone_count = stats.deleted + stats.deleted_unseen;
    stats.rows_kept = rows.length;
    if (stats.total !== null) {
      // C5: the gateway's own count corroborates (or refuses) the cursor's end
      const before = stats.rows_unique_before_period;
      const total = Math.trunc(stats.total);
      stats.count_corroborated = true;
      if (before === total || before + stats.deleted === total) {
        // consistent
      } else if (before > total) {
        stats.truncated_reason = 'reconciliation_failed';
      } else {
        stats.truncated_reason = 'feed_counts_disagree';
      }
    }
    stats.complete = stats.truncated_reason === null;
    if (!stats.complete) {
      const err = new FetchError(path, stats.truncated_reason,
        `the change feed did not reconcile (${stats.truncated_reason}) within ${cap} pages `
        + `(pages=${stats.pages} rows=${stats.rows_kept} total=${stats.total})`);
      err.stats = stats;
      throw err;
    }
    return [rows, stats];
  }
}
