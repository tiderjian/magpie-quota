// The collector: everything a page needs to know, read over loopback.
//
// What it does, in order, once per cycle:
//   1. `/magpie/accounts`  — who the accounts are, and how a row names one;
//   2. `/magpie/quotas`    — the cards (cached reads by default: `?kept=1`);
//   3. `/magpie/quotas/history?days=45` — the vendor's own stamped series;
//   4. `/magpie/usage/requests` — the ledger, incrementally, by cursor.
//
// Step 4 is the one with a watermark. The first pull reads the change feed from
// `start` (the whole journal); every later pull reads from the last cursor and
// applies its upserts and tombstones, so nothing is re-read and nothing is
// re-counted. A gateway without the feed falls back to offset pages over the
// last `days`, de-duplicated by row fingerprint; the snapshot then says
// `reconciled_by: distinct|delivered` instead of `feed`.
//
// Read-only by construction: the only methods here are GETs, the only paths are
// `/magpie/*`, and no key is stored — it is held in memory for the process.

import { Client, FetchError, scrubBase } from './fetch.js';
import { RETENTION_RULE, RETENTION_SECONDS, appendEventRecord, retentionHorizon } from './store.js';
import { RetryBackoff } from './backoff.js';
import { Aliaser, aliasAccounts, attribute, projectRow, scrubQuotaWindow } from './snapshot.js';
import { addSeconds, ceilMinute, floorMinute, fmtMinuteAt, fmtTs, offsetFromTs,
  parseOffsetText, parseTs, tzLabel } from './time.js';
import { RUNTIME_DEFAULTS } from './config.js';

const DAY_US = 86400 * 1e6;

export class Collector {
  constructor({ base, key = '', store, days = 45, serverTzOffset = null,
    pageLimit = RUNTIME_DEFAULTS.usage.page_limit,
    maxPages = RUNTIME_DEFAULTS.usage.max_pages_per_run,
    firstRunMaxPages = RUNTIME_DEFAULTS.usage.first_run_max_pages,
    // D-42: adaptive pages, an overlap before the watermark, a resumption
    // deadline and how far behind the clock a window may be certified.
    pageMargin = RUNTIME_DEFAULTS.usage.page_margin,
    hardPages = RUNTIME_DEFAULTS.usage.max_pages_hard,
    overlapSeconds = RUNTIME_DEFAULTS.usage.incremental_overlap_seconds,
    resumeMaxAgeSeconds = RUNTIME_DEFAULTS.usage.resume_max_age_seconds,
    certifyLagSeconds = RUNTIME_DEFAULTS.usage.certify_lag_seconds,
    pagination = RUNTIME_DEFAULTS.usage.pagination,
    // D-44 #3: one cycle's ledger budget, rearmed at every pull. `null`/0 means
    // no budget (each request keeps its own timeout) — never "budget spent at
    // process start", which is what 0.4.6 accidentally shipped.
    maxSeconds = RUNTIME_DEFAULTS.usage.pull_budget_seconds,
    backoffBase = RUNTIME_DEFAULTS.usage.retry_backoff_base_seconds,
    backoffMax = RUNTIME_DEFAULTS.usage.retry_backoff_max_seconds,
    timeout = 30, retries = 2, log = () => {}, client = null,
    // SPEC A-11 / D-49: the data epoch (microseconds). Every window this
    // collector asks the gateway for starts at or after it, so the pull's own
    // `total` and the rows in the store describe the same era and still
    // reconcile (C5). `null` = no epoch (the snapshot converter's reference
    // path, and the golden harness).
    dataSinceUs = null,
    // A-27 / D-72: the instant the 30-day retention pass judges by. `null` =
    // this cycle's own clock (`ended_us`). Offline / golden replays pass the
    // snapshot's as_of so a fixture is judged in its own time — the wall clock
    // would delete a fixture's history.
    clock = null } = {}) {
    this.base = String(base || '').replace(/\/+$/, '');
    this.days = Math.min(Number(days) || 45, 45);
    this.store = store;
    this.pageLimit = Number(pageLimit) || RUNTIME_DEFAULTS.usage.page_limit;
    this.maxPages = Number(maxPages) || RUNTIME_DEFAULTS.usage.max_pages_per_run;
    this.firstRunMaxPages = Number(firstRunMaxPages) || RUNTIME_DEFAULTS.usage.first_run_max_pages;
    // `??` does not catch NaN (`Number(undefined)`), so these go through one
    // explicit "a finite number or the default" test instead
    const knob = (value, dflt, min = 0) => {
      const n = Number(value);
      if (!Number.isFinite(n)) return Number(dflt);
      return Math.max(min, n);
    };
    this.pageMargin = Math.trunc(knob(pageMargin, RUNTIME_DEFAULTS.usage.page_margin));
    this.hardPages = Math.trunc(knob(hardPages, RUNTIME_DEFAULTS.usage.max_pages_hard, 1));
    this.overlapSeconds = knob(overlapSeconds, RUNTIME_DEFAULTS.usage.incremental_overlap_seconds);
    this.resumeMaxAgeSeconds = knob(resumeMaxAgeSeconds,
      RUNTIME_DEFAULTS.usage.resume_max_age_seconds);
    this.certifyLagSeconds = knob(certifyLagSeconds, RUNTIME_DEFAULTS.usage.certify_lag_seconds);
    this.maxSeconds = Number(maxSeconds);
    if (!Number.isFinite(this.maxSeconds) || this.maxSeconds < 0) {
      this.maxSeconds = RUNTIME_DEFAULTS.usage.pull_budget_seconds;
    }
    /**
     * D-44 #2: consecutive failures back off exponentially and never stop.
     * The loop that owns the next attempt reads `pullBackoff.snapshot()`; the
     * collector counts the outcome of each `cycle()` here so every caller (CLI,
     * host, tests) reports the same state.
     */
    this.pullBackoff = new RetryBackoff({ base: backoffBase, max: backoffMax, what: 'collection' });
    /** The last certified window: what the snapshot may claim it holds. */
    this.lastWindow = null;
    // SPEC A-3: `offset` unless an operator asks otherwise; an unknown value is
    // not silently turned into a pull nobody chose
    this.pagination = ['offset', 'keyset', 'auto'].includes(pagination)
      ? pagination : RUNTIME_DEFAULTS.usage.pagination;
    this.lastProbe = null;
    this.log = log;
    // the client's `maxSeconds` is only a *default* budget now; each pull arms
    // its own (D-44 #3)
    this.client = client || new Client({
      base: this.base, key, timeout, retries, maxSeconds: this.maxSeconds,
    });
    this.gateway = { base: scrubBase(this.base), version: null, name: null };
    this.lastPeriod = null;
    this.aliaser = new Aliaser([]);
    this.lastUsageStats = null;
    // T1: the zone the gateway parses its `period` in, in seconds east. `null`
    // means "not configured" and is *not* UTC: the offset its own `readAt`
    // stamps carry is used instead, and with neither the offset pull refuses
    // (`server_tz_unknown`) rather than asking for a window eight hours old.
    this.serverTzOffset = serverTzOffset === null || serverTzOffset === undefined
      ? null : parseOffsetText(serverTzOffset);
    if (serverTzOffset !== null && serverTzOffset !== undefined && this.serverTzOffset === null) {
      throw new Error(`serverTzOffset is not a UTC offset: ${JSON.stringify(serverTzOffset)}`);
    }
    this.gatewayTzOffset = null;
    // A-11: the floor every requested window is clamped up to.
    this.dataSinceUs = dataSinceUs === null || dataSinceUs === undefined
      ? null : Number(dataSinceUs);
    this.clock = clock;
    // A-29 / D-74: the one `now` of a running cycle. `usagePeriod`, the window
    // certification and A-27 retention all read this same instant; `null` when
    // called outside a cycle (each read then uses its own clock as before).
    this._cycleNowUs = null;
  }

  /**
   * A window start clamped to the data epoch (A-11).
   *
   * This is where the epoch becomes real for the pull: the period the gateway
   * is asked for, the analysis window the snapshot speaks for, and the
   * certificate's bounds all start at `max(intended, epoch)`. Asking for the
   * old range and filtering afterwards would break the count reconciliation —
   * `total_reported` would count rows the estimator is not allowed to see, and
   * the honest answer to that mismatch is to refuse the whole snapshot.
   */
  eraStart(fromUs) {
    if (this.dataSinceUs === null) return fromUs;
    if (fromUs === null || fromUs === undefined) return this.dataSinceUs;
    return Math.max(Number(fromUs), this.dataSinceUs);
  }

  // -- step 1 -------------------------------------------------------------
  async refreshAccounts() {
    const d = await this.client.accounts();
    const raw = d.data || [];
    const now = this.nowUs();
    if (this.store && typeof this.store.syncAccountAliases === 'function') {
      // A-28 / D-73: allocate from the persisted pin -> alias mapping, not by
      // sorting the live list. The mapping is seeded once with that same sort
      // rule, then never renumbers.
      const info = this.store.syncAccountAliases(raw, { nowUs: now });
      this.aliaser = new Aliaser(raw, { aliases: info.map });
      this.store.setAccounts(aliasAccounts(raw, info.map).map((a) => ({ ...a, updated_us: now })));
      if (info.changed) this.emitAccountsChanged(info, now);
    } else {
      this.aliaser = new Aliaser(raw);
      this.store.setAccounts(aliasAccounts(raw).map((a) => ({ ...a, updated_us: now })));
    }
    return raw.length;
  }

  /**
   * A-28 / D-73: append one `accounts_changed` event when the active account
   * set changes (new or disappeared). Provider + alias list only: the raw pin
   * stays in `account_aliases` and must never reach this line.
   */
  emitAccountsChanged(info, nowUs) {
    const byProvider = info.by_provider || [];
    const providers = byProvider.map((p) => p.provider);
    const rec = {
      t: fmtTs(nowUs),
      event: 'accounts_changed',
      // `provider` mirrors the single-provider case (the common one) and stays
      // null for a multi-provider change; `providers` / `by_provider` always
      // carry the complete alias lists. Never a raw pin.
      provider: providers.length === 1 ? providers[0] : null,
      providers,
      aliases: info.active || [],
      by_provider: byProvider,
      added: info.added || [],
      removed: info.removed || [],
    };
    this.appendEvent(rec);
    this.log(`accounts changed: +${rec.added.length} -${rec.removed.length}`
      + `${rec.providers.length ? ` (${rec.providers.join(', ')})` : ''}`);
  }

  /**
   * A-29 / D-74: the one clock reading for the current cycle, in microseconds.
   *
   * Inside `cycle()` this is the captured cycle instant (also the A-27
   * retention `now`). Outside a cycle it falls back to the injected replay
   * clock, else the wall clock.
   */
  nowUs() {
    if (this._cycleNowUs !== null && this._cycleNowUs !== undefined) {
      return Number(this._cycleNowUs);
    }
    return this.retentionNowUs(Date.now() * 1000);
  }

  /**
   * A-29 / D-74: the lower bound of the sliding collection window.
   *
   *   max(dataSince, floorMinute(now - 30 * 86400 s))
   *
   * When `now - 30d` is at or before `dataSince` this is the epoch (then
   * `usagePeriod` floors it to the minute as A-11 always did), so that path is
   * bit-identical to the old 45-day bound clamped by the epoch.
   */
  windowStartUs(nowUs) {
    const floor = floorMinute(Number(nowUs) - RETENTION_SECONDS * 1e6);
    if (this.dataSinceUs === null || this.dataSinceUs === undefined) return floor;
    return Math.max(Number(this.dataSinceUs), floor);
  }

  async refreshRoot() {
    try {
      const d = await this.client.root();
      this.gateway.version = d.version ?? null;
      this.gateway.name = d.name ?? null;
      this.store.setMeta('gateway.version', this.gateway.version || '');
      this.store.setMeta('gateway.base', this.gateway.base);
    } catch (e) {
      this.log(`root: ${e.message}`);
    }
    return this.gateway;
  }

  // -- step 2 -------------------------------------------------------------
  /**
   * Read the quota cards and keep one sample per percentage window.
   *
   * `kept` is the default: `?kept=1` answers from magpie's own cache, which
   * touches no vendor. A live read (`kept: false`) asks every provider, and is
   * something the caller does rarely, if ever.
   */
  async collectCards({ kept = true, retries = null } = {}) {
    // SPEC A-9: the sample's `source` is **derived from the request**, never
    // passed in by a caller. A cached read is `poll`; a vendor read is `live`.
    // There is deliberately no argument that lets one label the other: the
    // defect the SPEC names ("a cached value marked as a live read") would then
    // be one forgotten parameter away, and a value that cannot be said cannot
    // be said wrongly.
    const ownSource = kept ? 'poll' : 'live';
    const d = await this.client.quotas(kept, { retries });
    const nowUs = Date.now() * 1000;
    const cards = [];
    const samples = [];
    // A-16: absolute credits go to their own side table; `samples` keeps its
    // v1/v2 meaning (percentage windows only), so no existing count moves.
    const creditSamples = [];
    const joinee = [];
    for (const q of d.data || []) {
      const prov = String(q.provider ?? '');
      const user = typeof q.user === 'string' ? q.user : '';
      let [pin, how] = this.aliaser.pinForLabel(prov, user);
      if (!pin && !user) {
        const sole = this.aliaser.perProvider.get(prov) || [];
        if (sole.length === 1) [pin, how] = [sole[0], 'sole'];
        else if (sole.length > 1) how = 'ambiguous_sole';
      }
      if (!pin) {
        joinee.push({ provider: prov, join: how });
      }
      const alias = pin ? this.aliaser.forPin(pin) : null;
      const readAt = parseTs(q.readAt);
      const at = readAt ?? nowUs;
      // T1: `readAt` is the only place the gateway says which zone it writes
      // wall-clock strings in; keep the offset, not just the instant.
      const stamped = offsetFromTs(q.readAt);
      if (stamped !== null && this.gatewayTzOffset === null) {
        this.gatewayTzOffset = stamped;
        this.store.setMeta('gateway.tz_offset', String(stamped));
      }
      const windows = (q.windows || []).filter((w) => w && typeof w === 'object')
        .map((w) => scrubQuotaWindow(w));
      for (const w of windows) {
        // A-16 / D-61 (v0.7.2): a credits/amount window is NOT a share of an
        // unknown total — it carries an absolute used amount (`amount`). It goes
        // to its OWN side table, never to `quota_samples`, so every v1/v2 number,
        // the schema and the golden stay bit-identical (pure addition).
        // P3-2: the gate is the ORIGINAL skip set (`unit !== null || limit !==
        // null`). The 0.7.1 form (`unit === 'credits' || limit !== null`) let a
        // window with a non-credits unit and no limit fall into the percentage
        // branch and pollute v1/v2 samples. `aside` comes from windows_json and
        // is carried through so the estimator prices only the main window.
        // A percentage-only credits window (no absolute amount) is refused:
        // the daily +100 check-in moves used% without spending a credit.
        if (w.unit !== null || w.limit !== null) {
          // N-1 (v0.7.3): only a credits unit — or the pre-0.7.2 legacy shape
          // (unit unknown/NULL but a limit was present) — is a priceable credit
          // amount. A non-credits unit with an `amount` (e.g. `bytes`) used to be
          // stored and then priced as token/积分; refuse it at write time. The
          // estimator hard-checks this too, for direct/hand-built callers.
          const priceable = w.unit === 'credits'
            || ((w.unit === null || w.unit === undefined) && w.limit !== null);
          if (priceable && w.amount !== null && w.amount !== undefined
              && Number.isFinite(Number(w.amount))) {
            creditSamples.push({
              pin: alias, window: w.name, at_us: at, amount: Number(w.amount),
              limit: w.limit, resets_us: parseTs(w.resets_at), unit: w.unit,
              aside: Boolean(w.aside), source: ownSource,
            });
          }
          continue;
        }
        if (w.used === null && w.remaining === null) continue;
        const percent = w.used !== null ? w.used : (w.remaining !== null ? 100 - w.remaining : null);
        const left = w.remaining !== null ? w.remaining : (w.used !== null ? 100 - w.used : null);
        samples.push({
          pin: alias, window: w.name, at_us: at, left, percent,
          resets_us: parseTs(w.resets_at), start_us: null, source: ownSource,
          // our own poll knows no instance start: the data decides, not a marker
          start_source: null,
        });
      }
      if (alias) {
        cards.push({
          pin: alias, provider: q.provider ?? null, kind: q.kind ?? null,
          plan: typeof q.plan === 'string' ? q.plan : null, read_at: fmtTs(readAt),
          read_at_us: at, join_: how, error: typeof q.error === 'string' ? q.error : null,
          windows,
        });
      }
    }
    this.store.saveCards(cards);
    const accepted = samples.filter((s) => s.pin && s.window);
    this.store.addSamples(accepted);
    const acceptedCredits = creditSamples.filter((s) => s.pin && s.window);
    this.store.addCreditSamples(acceptedCredits);
    return { cards: cards.length, samples: accepted.length,
      credits: acceptedCredits.length, unjoined: joinee.length };
  }

  // -- step 3 -------------------------------------------------------------
  async collectHistory(days = this.days) {
    const d = await this.client.history(days);
    const nowUs = Date.now() * 1000;
    const samples = [];
    let unjoined = 0;
    for (const h of d.data || []) {
      const prov = String(h.provider ?? '');
      const user = typeof h.user === 'string' ? h.user : '';
      let [pin] = this.aliaser.pinForLabel(prov, user);
      if (!pin && !user) {
        const sole = this.aliaser.perProvider.get(prov) || [];
        if (sole.length === 1) pin = sole[0];
      }
      if (!pin) {
        unjoined += 1;
        continue;
      }
      const alias = this.aliaser.forPin(pin);
      for (const line of h.lines || []) {
        for (const p of line.points || []) {
          const at = parseTs(p.at);
          if (at === null) continue;
          const left = typeof p.left === 'number' ? p.left : null;
          samples.push({
            pin: alias, window: line.name, at_us: at, left,
            percent: left === null ? null : 100 - left,
            resets_us: parseTs(p.resetsAt), start_us: parseTs(p.start),
            source: 'vendor_history',
            // D-13: a vendor point may say its start is a sliding-window artefact
            start_source: typeof p.start_source === 'string' ? p.start_source : null,
          });
        }
      }
    }
    this.store.addSamples(samples.filter((s) => s.pin && s.window));
    return { points: samples.length, unjoined, days, at: nowUs };
  }

  // -- step 4 -------------------------------------------------------------
  /**
   * Pull the ledger.
   *
   * SPEC A-3 / D-28: the default is `offset`, and nothing is probed to decide
   * it. An offset pull asks for one absolute `period`, gets that period echoed
   * back and a `total`, and reconciles its rows against the count — the three
   * things that let the estimator call a snapshot verified. The keyset feed
   * carries no total at all, so it can never be reconciled and is opt-in
   * (`pagination: 'keyset'`); its `cursor` still lives in the store, which makes
   * a crash between two pages harmless: the next pull resumes from the last
   * cursor the store committed.
   *
   * `auto` keeps a probe, but a stricter one than the old `next_cursor` check:
   * it asks for the period it is about to ask for and takes the feed only when
   * the answer echoes that period *and* reports a total (`probe.audited`).
   * Anything else falls back to offset pages, and the probe is recorded
   * (`usage.feed_probe`, `request.feed_probe`, `request.mode_chosen`) instead of
   * being trusted.
   */
  async collectUsage({ pagination = this.pagination } = {}) {
    let mode = pagination;
    let probe = null;
    // D-44 #3: the budget covers this cycle's whole ledger step (probe + pages)
    // and is armed here, at the start of the step — 0.4.6 armed it at process
    // start, so every pull after five minutes of uptime failed instantly.
    const budget = this.client.budgetOf ? this.client.budgetOf(this.maxSeconds) : null;
    if (mode === 'auto') {
      probe = await this.client.probeUsage(this.usagePeriod().period, { budget });
      this.store.setMeta('usage.feed_probe', JSON.stringify(probe));
      mode = probe.audited && probe.feed_available ? 'keyset' : 'offset';
      this.log(`pagination probe: period echo ${probe.period_echo_ok ? 'ok' : 'wrong-or-missing'},`
        + ` total ${probe.total_ok ? probe.total_reported : 'missing'} -> ${mode}`);
    }
    this.lastProbe = probe;
    if (mode === 'keyset') {
      const cursor = this.store.getMeta('usage.cursor') || 'start';
      // Incremental by watermark: `cursor` is the last id the store committed,
      // so a normal cycle reads only what arrived since. The *first* run has no
      // watermark (and no rows), so it may read the journal to its end — with
      // progress lines, because a silent 20-minute first pull looks like a hang.
      const firstRun = cursor === 'start';
      const cap = firstRun && RUNTIME_DEFAULTS.usage.first_run_allow_full
        ? this.firstRunMaxPages : this.maxPages;
      const [rows, stats] = await this.client.usageRowsKeyset({
        pageLimit: this.pageLimit, maxPages: cap, cursor, budget,
        onProgress: ({ pages, rows_fetched: fetched, first }) => {
          if (first || pages % 10 === 0) {
            this.log(`${first ? 'first run: reading the journal from its start' : 'incremental pull'}`
              + ` page ${pages}/${cap} rows ${fetched}`);
          }
        },
      });
      const projected = [];
      for (const raw of rows) {
        const [pin, source] = attribute(raw, this.aliaser);
        const [row] = projectRow({ ...raw, pin }, this.aliaser, raw.provider, source);
        row.id = raw._feed_id;
        row.t_us = parseTs(row.t);
        projected.push(row);
      }
      this.store.upsertRows(projected);
      const removed = this.store.deleteRows(stats.deleted_ids || []);
      this.store.setMeta('usage.cursor', stats.last_cursor);
      this.store.setPullStats(stats);
      this.store.setMeta('usage.last_pull_us', String(Date.now() * 1000));
      stats.mode_chosen = 'keyset';
      stats.feed_probe = probe;
      // the change feed carries no `period`; the only echo this pull can have
      // is the probe's (P3-1). Without a probe the two fields stay null, and
      // that means "this pull never asked for a period", not "not checked".
      stats.period_echoed = probe && typeof probe.period_echo === 'string'
        ? probe.period_echo : null;
      stats.period_source = stats.period_echoed === null ? null : 'vendor_echoed';
      this.lastUsageStats = stats;
      return { mode, rows: projected.length, removed, pages: stats.pages,
        rows_fetched: stats.rows_fetched, cursor: stats.last_cursor,
        feed_end_reached: stats.cursor_end_reached };
    }
    // Offset: the window assembly (D-42). It reads the tail of an already
    // certified window, or the window from its start when the store cannot show
    // it holds all of it — and either way the snapshot records how the counts
    // reconciled (`request.window`) so the estimator can judge it.
    const [rows, stats] = await this.offsetWindow({ budget });
    stats.mode_chosen = 'offset';
    stats.feed_probe = probe;
    this.lastUsageStats = stats;
    return { mode: 'offset', rows: rows.length, pages: stats.pages,
      rows_fetched: stats.rows_fetched, reconciled_by: stats.reconciled_by,
      partial: Boolean(stats.partial), window: stats.window };
  }

  /**
   * The gateway's UTC offset in seconds east, and where it came from.
   *
   * Configured beats stamped: an operator who knows the zone says so, otherwise
   * the offset on the gateway's own `readAt` is used (mqproto's `_server_tz`,
   * measured against the real gateway). There is no default (T1).
   */
  gatewayOffset() {
    if (this.serverTzOffset !== null) return { offset: this.serverTzOffset, source: 'configured' };
    if (this.gatewayTzOffset !== null) return { offset: this.gatewayTzOffset, source: 'read_at' };
    const stored = this.store.getMeta('gateway.tz_offset');
    if (stored !== null && stored !== '') {
      const off = Number(stored);
      if (Number.isFinite(off)) {
        this.gatewayTzOffset = Math.trunc(off);
        return { offset: this.gatewayTzOffset, source: 'read_at' };
      }
    }
    return { offset: null, source: 'unknown' };
  }

  /**
   * The absolute `period` to ask for, and the window it means.
   *
   * T1: `period` is minute-precision *gateway-local* wall clock with no offset,
   * and the gateway parses it in its own zone. Formatting it in UTC asks a
   * +08:00 gateway for a window eight hours old: the rows come back shifted and
   * the range gate in `offsetWindow` aborts the pull (it used to be the only
   * thing standing between the ledger and a wrong window). So the zone is
   * required, never assumed — and the probe asks for the same string, so the
   * echo it checks is the echo of the real request.
   */
  usagePeriod({ from: fromUs = null, to: toUs = null } = {}) {
    const nowUs = this.nowUs();
    // A-29 / D-74: the sliding window is 30 days, floored to the minute, and
    // still never earlier than the data epoch. `now` is the cycle's one clock,
    // the same instant A-27 retention judges by.
    const intended = fromUs === null || fromUs === undefined
      ? this.windowStartUs(nowUs) : fromUs;
    const to = toUs === null || toUs === undefined ? ceilMinute(nowUs) : toUs;
    // A-11: never ask for rows from before the epoch (see `eraStart`). A future
    // epoch ("not started yet") would otherwise ask for a period that runs
    // backwards; it asks for the empty window at `to` instead, and the report
    // then says the era has not begun rather than pretending to have read it.
    const fromExact = Math.min(this.eraStart(intended), to);
    const tz = this.gatewayOffset();
    if (tz.offset === null) {
      throw new FetchError('/magpie/usage/requests', 'server_tz_unknown',
        'the usage period is read in the gateway\'s local time and no zone is known: '
        + 'no quota card carries a `readAt` offset and `serverTzOffset` is not set '
        + '(pass e.g. "+08:00")');
    }
    // B-1 (v0.5.3): `period` is minute-granularity, so the instant the gateway
    // actually starts from is `fromExact` *floored to the minute* — and that is
    // the instant the window must claim, or the two sides count different
    // things. On <gateway-host> the epoch (`01:42:21Z`) was asked for as
    // `09:42` local, the gateway counted from `01:42:00Z`, and the 2-3 rows in
    // that sliver made `rows_in_store == total_reported` fail on every cycle —
    // for good, because the window never moves past the epoch.
    const from = floorMinute(fromExact);
    return { from, to, tz, from_unaligned_us: fromExact,
      period: `${fmtMinuteAt(from, tz.offset)}..${fmtMinuteAt(to, tz.offset)}` };
  }

  /** The `period` string for a pair of bounds, in the gateway's own zone (T1). */
  periodBetween(fromUs, toUs) {
    return this.usagePeriod({ from: fromUs, to: toUs });
  }

  /**
   * A pending assembly worth continuing, or `null` (D-42(c)).
   *
   * Resumption is only legal inside the period the offsets were counted in, and
   * only while that period is recent: an hour-old offset into a window that has
   * since slid forward would resume into a different row set. Past the deadline
   * the entry is dropped and the window is read again from its start — said out
   * loud (`usage.pending_discarded`), never silently.
   */
  resumablePending(nowUs) {
    const pending = this.store.getPending ? this.store.getPending() : null;
    if (!pending) return null;
    const ageUs = nowUs - Number(pending.updated_us ?? pending.started_us ?? 0);
    const fresh = Number.isFinite(ageUs) && ageUs >= 0
      && ageUs <= this.resumeMaxAgeSeconds * 1e6;
    const usable = typeof pending.period === 'string'
      && Number.isFinite(Number(pending.next_offset))
      && Number(pending.next_offset) > 0;
    if (fresh && usable) return pending;
    this.store.clearPending();
    this.log(`dropping a ${fresh ? 'malformed' : 'stale'} pending assembly `
      + `(age ${Math.round(ageUs / 1e6)}s, limit ${this.resumeMaxAgeSeconds}s)`);
    return null;
  }

  /**
   * The window assembly (D-42) with the watermark fixed at the *certified* end
   * (D-44 #1). One cycle no longer re-reads the whole window.
   *
   *  1. a half-finished assembly continues where it stopped — its own period,
   *     because an offset only means something inside the period it counted;
   *  2. otherwise the **previous cycle's certified window end** is the
   *     watermark. The store wrote that certificate only after a pull whose
   *     `rows_in_store == total_reported` for exactly those bounds, so it says
   *     "up to here the store holds everything the gateway counted, and here is
   *     the count". One cheap request re-checks the prefix
   *     `[window.from, watermark]` — the window has slid forward since, so the
   *     old count is not the answer any more, but the equality still must hold;
   *  3. prefix equal -> read only the tail, from the watermark less
   *     `incremental_overlap_seconds` to the current minute. On the production
   *     gateway that is one page instead of 217;
   *  4. prefix not equal, or no certificate (first run, a hole, a store that was
   *     reset) -> read the window from its start, with adaptive pages,
   *     resumable across cycles.
   *
   * **Why the watermark is not "the newest row in the store"** (0.4.6's rule,
   * and the reason D-44 exists): the newest row is a fact about the data, while
   * the certificate is a fact about what was *verified*. 0.4.6 asked "does the
   * store hold everything the gateway counts in `[window.from, now - 60s]`?"
   * — and on a gateway that keeps receiving traffic the answer is never yes,
   * because the rows written since the last pull are, by definition, not in the
   * store yet. Measured on <gateway-host>: 218 pages every cycle, 300 s, five
   * `budget_exceeded`, then a stopped collector.
   *
   * `certified_to` stops `certify_lag_seconds` behind the wall clock so a row
   * written while the pull is in flight cannot falsify "the count I reconciled".
   * The last minute is picked up by the next cycle.
   *
   * The snapshot may only speak for the certified window, which is why the
   * store is written *here* (the counts are read back from it).
   */
  async offsetWindow({ budget: armed = null } = {}) {
    const nowUs = this.nowUs();
    const win = this.usagePeriod();
    // Two ends, because they answer two questions (D-42):
    //   * `pullTo` is where the *reading* stops — the current minute, so the
    //     freshest rows are fetched and `data_through` moves;
    //   * `certifyTo` is where the *claim* stops — at least `certify_lag_seconds`
    //     behind the clock, so a row written while the pull is in flight cannot
    //     falsify "the count I reconciled". It is certified next cycle.
    const pullTo = win.to;
    const certifyTo = floorMinute(nowUs - this.certifyLagSeconds * 1e6);
    // D-44 #3: one budget per pull, armed here — not once per process. The
    // caller may already have armed it (the auto probe counts against it).
    const budget = armed !== null && armed !== undefined
      ? armed : (this.client.budgetOf ? this.client.budgetOf(this.maxSeconds) : null);
    let plan = null;
    let probe = null;
    const pending = this.resumablePending(nowUs);
    if (pending) {
      // A resumed read still speaks for the **whole analysis window**, not for
      // the slice it happens to be reading: the pending bounds say where the
      // rows come from, the claim says what the snapshot may assert. The claim
      // stops `certify_lag_seconds` behind the pending read's own end, because
      // that end is the last moment whose page count proved completion.
      const claimTo = Math.min(certifyTo,
        floorMinute(Number(pending.to_us) - this.certifyLagSeconds * 1e6));
      plan = {
        kind: 'full', resumed: true, why: 'resume',
        from: Number(pending.from_us), to: Number(pending.to_us), period: pending.period,
        startOffset: Number(pending.next_offset) || 0,
        priorKept: Number(pending.rows_kept) || 0,
        priorPages: Number(pending.pages) || 0,
        priorFetched: Number(pending.rows_fetched) || 0,
        started_us: Number(pending.started_us) || nowUs,
        window: { from_us: win.from, to_us: claimTo },
      };
    } else {
      const prev = this.store.certifiedWindow ? this.store.certifiedWindow() : null;
      if (prev && prev.to_us > win.from) {
        // D-44 #1: the watermark is the previous cycle's certified window end.
        // The prefix — everything up to it — is re-counted against the store,
        // because the window slid forward since and rows aged out of its front.
        probe = await this.client.usageCount(
          this.periodBetween(win.from, prev.to_us).period, { budget });
        this.lastProbe = probe;
        const held = this.store.rowCountInWindow(win.from, prev.to_us);
        this.store.setMeta('usage.window_probe', JSON.stringify({
          ...probe, held, bounds: 'prefix', watermark_to: fmtTs(prev.to_us),
          watermark_total: prev.total, at: fmtTs(certifyTo),
        }));
        if (probe.total !== null && probe.total === held) {
          const from = Math.max(win.from, floorMinute(prev.to_us - this.overlapSeconds * 1e6));
          plan = {
            kind: 'incremental', resumed: false, why: 'watermark',
            ...this.periodPlan(from, pullTo),
            window: { from_us: win.from, to_us: Math.max(prev.to_us, certifyTo) },
            // measured *after* the tail is written (see below), so the window
            // count and the store count are two readings of the same moment
            windowTotal: null,
            watermark: {
              from_us: prev.from_us, to_us: prev.to_us, total: prev.total,
              certified_at_us: prev.at_us, certified_at: prev.at_us ? fmtTs(prev.at_us) : null,
              source: 'previous_cycle_certified_to',
              checked: 'prefix count equals the rows the store holds for the same bounds',
            },
          };
        } else {
          plan = {
            kind: 'full', resumed: false, why: 'gap',
            ...this.periodPlan(win.from, pullTo),
            // the probe above counted the *prefix*; the claim's bounds are
            // `[win.from, certifyTo]`, so this read's exact count is taken after
            // the write like every other plan whose bounds differ
            window: { from_us: win.from, to_us: certifyTo }, windowTotal: null,
            gap_before: probe.total === null ? null : probe.total - held,
            watermark: {
              from_us: prev.from_us, to_us: prev.to_us, total: prev.total,
              certified_at_us: prev.at_us, certified_at: prev.at_us ? fmtTs(prev.at_us) : null,
              source: 'previous_cycle_certified_to',
              checked: 'prefix count does NOT equal the store: a hole, a reset, or rows dropped',
            },
          };
        }
      } else {
        // nothing certified yet: a fresh store, or a certificate older than the
        // window itself. Read the window from its start (adaptive pages,
        // resumable across cycles) after counting it.
        probe = await this.client.usageCount(
          this.periodBetween(win.from, certifyTo).period, { budget });
        this.lastProbe = probe;
        const held = this.store.rowCountInWindow(win.from, certifyTo);
        this.store.setMeta('usage.window_probe', JSON.stringify({
          ...probe, held, bounds: 'window', at: fmtTs(certifyTo),
        }));
        const newest = this.store.latestRowTimeUs();
        plan = {
          kind: 'full', resumed: false,
          why: prev ? 'certificate_expired'
            : (newest === null ? 'empty_store' : 'no_certificate'),
          ...this.periodPlan(win.from, pullTo),
          window: { from_us: win.from, to_us: certifyTo }, windowTotal: probe.total,
          gap_before: probe.total === null ? null : probe.total - held,
        };
      }
    }
    const [rows, stats] = await this.client.usageRows(plan.period, {
      pageLimit: this.pageLimit,
      maxPages: this.maxPages,
      pageMargin: this.pageMargin,
      hardPages: this.hardPages,
      startOffset: plan.startOffset,
      priorKept: plan.priorKept, priorPages: plan.priorPages, priorFetched: plan.priorFetched,
      budget,
      onProgress: ({ pages, rows_fetched: fetched, allowance, total }) => {
        if (pages === 1 || pages % 25 === 0) {
          this.log(`usage ${plan.kind}${plan.resumed ? ' (resumed)' : ''} page ${pages}/${allowance}`
            + ` rows ${fetched} of ${total === null ? '?' : total}`);
        }
      },
    });
    // N1: the rows themselves are the only evidence that the range was honoured
    const times = rows.map((r) => parseTs(r.t)).filter((t) => t !== null).sort((a, b) => a - b);
    // B-2 (v0.5.3): magpie's usage log lags the wall clock (measured ~24 min on
    // <gateway-host>: the log ends at `04:24` when asked up to `04:48`). A short
    // tail is a *freshness* fact, not a failed pull: an idle gateway writes no
    // rows for hours and a busy one is always ~24 min behind, so "asked up to
    // now" can never be reached. Failing here failed every cycle and wrote
    // nothing (the real `runs` table was a run of `ok=0`, all with this
    // message), and it could never self-heal.
    //
    // The guard is kept for the one signature a lag cannot produce: the same log
    // handing back rows *older* than the store already holds (`answered before
    // the store`). A shifted `period` (a wrong `--server-tz-offset`, the T1
    // class) does exactly that, and on an empty store — where there is nothing
    // to compare against — a shortfall above an hour is refused too
    // (`implausible lag`). Rows are written *before* either refusal, so a wrong
    // read cannot also cost data.
    let tailShort = null;
    let tailRefusal = null;
    if (times.length) {
      const earliest = times[0];
      const latest = times[times.length - 1];
      const slack = 60 * 1e6;
      const tail = 900 * 1e6;
      if (earliest < plan.from - slack || latest > plan.to + slack) {
        throw new FetchError('/magpie/usage/requests', 'range_not_honoured',
          `asked ${fmtTs(plan.from)}..${fmtTs(plan.to)}, rows are ${fmtTs(earliest)}..${fmtTs(latest)}; `
          + 'check --server-tz-offset');
      }
      // D-42: only a *complete* full read has to reach the period's end. An
      // incremental read may legitimately be empty (nothing happened in the
      // last minutes), and an interrupted run has not reached the end by
      // definition.
      if (plan.kind === 'full' && !plan.resumed && !stats.partial && latest < plan.to - tail) {
        const heldBefore = this.store.latestRowTimeUs();
        const gap = Math.round((plan.to - latest) / 1e6);
        tailShort = {
          asked_to: fmtTs(plan.to),
          log_end: fmtTs(latest),
          gap_seconds: gap,
          // the estimator's own tail rule (2% of a window, min 15 min) is
          // reported per window; this one answers "how far behind is the log"
          lag_seconds: Math.round((nowUs - latest) / 1e6),
          store_held_to: heldBefore === null ? null : fmtTs(heldBefore),
          suspicious: null,
        };
        if (heldBefore !== null && latest < heldBefore - slack) {
          tailShort.suspicious = 'answered_before_the_store';
          tailRefusal = `asked up to ${fmtTs(plan.to)}, the log ends at ${fmtTs(latest)}`
            + ` but the store already holds ${fmtTs(heldBefore)}: the same log cannot go`
            + ' backwards, so this is a period/zone problem, not a lag';
        } else if (heldBefore === null && gap > 3600) {
          // nothing to compare with on a fresh store: an hour is 2.5x the measured
          // lag, so a shortfall this large is not a lag until the store can show
          // that the log's own end has not moved
          tailShort.suspicious = 'implausible_lag_on_first_read';
          tailRefusal = `asked up to ${fmtTs(plan.to)}, the log ends at ${fmtTs(latest)}`
            + ` (${gap}s short) on an empty store: too far to be the log's lag, and there is`
            + ' no earlier read to prove the log simply stops there — refusing to certify it';
        }
        this.log(tailShort.suspicious
          ? `usage tail suspicious (${tailShort.suspicious}): ${tailShort.gap_seconds}s short of `
            + `${tailShort.asked_to} — the rows are kept, the window is not certified`
          : `usage log ends ${tailShort.gap_seconds}s before ${tailShort.asked_to}`
            + ` (${tailShort.lag_seconds}s behind the clock) -- lagging, not failed: rows kept,`
            + ' freshness says so');
      }
    }
    // written here, not by the caller: the certified counts are read back from
    // the store immediately below
    const projected = [];
    for (const raw of rows) {
      const [pin, source] = attribute(raw, this.aliaser);
      const [row] = projectRow({ ...raw, pin }, this.aliaser, raw.provider, source);
      row.t_us = parseTs(row.t);
      projected.push(row);
    }
    this.store.upsertRows(projected);
    this.lastPeriod = plan.period;
    // B-2 (v0.5.3): the refusal, if any, comes *after* the rows are stored — a
    // suspicious read must not also lose data. Nothing is certified and the next
    // cycle reads the window again from its start.
    if (tailRefusal) {
      throw new FetchError('/magpie/usage/requests', 'range_not_reached', tailRefusal);
    }

    // D-42(c): a partial pull leaves exactly what it needs to continue
    if (stats.complete) {
      this.store.clearPending();
    } else {
      this.store.setPending({
        from_us: plan.from, to_us: plan.to, period: plan.period,
        next_offset: stats.resume_offset,
        rows_kept: stats.rows_kept, pages: stats.pages, rows_fetched: stats.rows_fetched,
        total: stats.total, started_us: plan.started_us, updated_us: nowUs,
        reason: stats.truncated_reason,
      });
    }

    let cert = plan.window;
    /** Set when a partial tail falls back to the window already certified. */
    let windowFallback = null;
    // D-44 #1: an incremental cycle measures the window *after* the tail is
    // written, so `total_reported` and `rows_in_store` are two readings of the
    // same bounds at the same moment. Before 0.4.7 the count was always taken
    // before the read, over a window that kept moving, and could not agree.
    let certifiedTotal = plan.windowTotal !== null && plan.windowTotal !== undefined
      ? plan.windowTotal : null;
    // `plan.windowTotal` is the gateway's count for the *claim's* bounds, taken
    // before the read. A plan that does not carry one (a tail, a gap re-read, a
    // resumed read whose period is not the claim's bounds) has only a page
    // total, and a page total counts its slice — so the window is counted again,
    // after the write, for exactly the bounds the snapshot will assert.
    const exact = plan.windowTotal !== null && plan.windowTotal !== undefined;
    if (stats.complete && !exact) {
      probe = await this.client.usageCount(
        this.periodBetween(cert.from_us, cert.to_us).period, { budget });
      this.lastProbe = probe;
      certifiedTotal = probe.total;
      this.store.setMeta('usage.window_probe', JSON.stringify({
        ...probe, bounds: 'window', after_tail: true, at: fmtTs(cert.to_us),
      }));
    } else if (!exact && plan.watermark) {
      // The tail did not finish (budget, a 5xx that outlived the retries). The
      // rows the *previous* cycle certified are still in the store — a partial
      // read adds rows, it deletes none — so the numbers we already proved stay
      // readable instead of being withdrawn because one page timed out. The
      // window claim simply stops at the older certified end, `freshness` says
      // how old that is, and the next cycle resumes the tail.
      cert = { from_us: plan.watermark.from_us, to_us: plan.watermark.to_us };
      certifiedTotal = plan.watermark.total;
      windowFallback = 'previous_certificate';
    }
    const rowsInStore = this.store.rowCountInWindow(cert.from_us, cert.to_us);
    // B-1 (v0.5.3): the same bounds, split by era. `rows_in_store` stays the
    // gateway's own basis (every row inside the counted window, pre-epoch ones
    // included) and the difference is published as `excluded_before_epoch`: the
    // era filter set those rows aside, it did not lose them.
    const counted = this.store.windowRowCounts
      ? this.store.windowRowCounts(cert.from_us, cert.to_us, this.dataSinceUs)
      : { in_window: rowsInStore, in_era: rowsInStore, excluded_before_epoch: 0 };
    const certified = certifiedTotal !== null
      ? certifiedTotal : (plan.kind === 'incremental' ? null : (stats.total ?? null));
    const reconciled = certified !== null && rowsInStore === certified;
    const window = {
      kind: plan.kind,
      why: plan.why ?? null,
      resumed: Boolean(plan.resumed),
      from_us: cert.from_us,
      to_us: cert.to_us,
      from: fmtTs(cert.from_us),
      to: fmtTs(cert.to_us),
      // the count the gateway gave for *these same bounds*, and the rows the
      // store holds for them: SPEC A-3's equality, one level up from the page
      total_reported: certified,
      rows_in_store: rowsInStore,
      gap: certified === null ? null : certified - rowsInStore,
      reconciled,
      // B-1 (v0.5.3): of the rows the gateway counted, how many the estimate may
      // use and how many the epoch set aside — they still belong to the count,
      // so `total_reported = rows_used_in_era + excluded_before_epoch`.
      rows_used_in_era: counted.in_era,
      excluded_before_epoch: counted.excluded_before_epoch,
      // the period is minute-granularity: how far its floored start sits before
      // the instant the window means (the epoch, when the window starts there)
      edge_before_epoch_seconds: this.dataSinceUs === null || this.dataSinceUs === undefined
        ? null : Math.max(0, Math.round((Number(this.dataSinceUs) - cert.from_us) / 1e3) / 1000),
      // B-2 (v0.5.3): the log's own lag, when the read could not reach `to`
      tail_short: tailShort,
      // the period whose count reconciles is the claim's, not the read's: for a
      // tail (or a resumed tail) they are different bounds
      period: this.periodBetween(cert.from_us, cert.to_us).period,
      // the evidence for "where did this cycle start from": the previous
      // cycle's certified end, the count it had reconciled, and how it was
      // re-checked. `read.from_us` is the actual request bound, which must be
      // this value less the overlap (or the window start for a full read).
      watermark: plan.watermark || null,
      // non-null only when a partial tail kept the *previous* certificate (the
      // numbers stay, the window end does not move)
      fallback: windowFallback,
      read: {
        kind: plan.kind, period: plan.period,
        from_us: plan.from, to_us: plan.to,
        pages: stats.pages,
        adaptive: stats.adaptive,
        rows_fetched: stats.rows_fetched,
        rows_kept: stats.rows_kept,
        total: stats.total,
        segment_reconciled_by: stats.reconciled_by,
        partial: Boolean(stats.partial),
        truncated_reason: stats.truncated_reason,
        interrupted_by: stats.interrupted_by,
        resume_offset: stats.resume_offset,
        // D-44 #3: the budget this pull was given, and whether it ran out
        budget: stats.budget || null,
      },
      updated_us: nowUs,
    };
    // D-44 #1: the certificate the next cycle starts from. Written only for a
    // complete, reconciled read — a half-read window must not become a
    // watermark, or the hole would be certified as "everything up to here".
    if (stats.complete && reconciled) {
      this.store.setCertifiedWindow({
        from_us: cert.from_us, to_us: cert.to_us, total: certified,
        at_us: nowUs, kind: plan.kind,
      });
    }
    const tz = win.tz;
    const out = {
      ...stats,
      period: plan.period,
      tz: tzLabel(tz.offset),
      tz_source: tz.source,
      period_bounds: null,
      window,
      // the snapshot reconciles the *window*, not this run's slice: both of
      // these are read off the store after the write
      total_reported: certified,
      rows_in_store: rowsInStore,
      reconciled_by: reconciled ? 'distinct' : null,
      segment_reconciled_by: stats.reconciled_by,
      rows_kept: rowsInStore,
      // B-1/B-2 (v0.5.3): the two facts a reader needs beside the certificate —
      // how many counted rows the epoch set aside, and whether the log reached
      // the end asked for
      rows_used_in_era: counted.in_era,
      excluded_before_epoch: counted.excluded_before_epoch,
      tail_short: tailShort,
      complete: Boolean(stats.complete && reconciled),
      certified_us: nowUs,
      projected_rows: projected.length,
    };
    this.lastWindow = window;
    return [projected, out];
  }

  /** A pull plan for a pair of bounds (D-42), used by `offsetWindow`. */
  periodPlan(fromUs, toUs) {
    const { period } = this.periodBetween(fromUs, toUs);
    return {
      from: fromUs, to: toUs, period,
      startOffset: 0, priorKept: 0, priorPages: 0, priorFetched: 0, started_us: Date.now() * 1000,
    };
  }

  /**
   * One full cycle; returns a small summary and **never throws** (D-44 #2).
   *
   * It used to rethrow when `/magpie/accounts` failed, which had two effects on
   * the real box: the run log got no row at all (so `/health.last_cycle` froze
   * at the last *successful* cycle and read like "collection stopped at 15:59"),
   * and the caller's loop could not tell a failed cycle from a successful one
   * without a try/catch of its own. Now every attempt is recorded, the failure
   * is counted on the backoff, and the loop decides how long to wait from that
   * same state — one place, three readers.
   */
  async cycle({ kept = true, pagination = this.pagination } = {}) {
    const started = Date.now() * 1000;
    const summary = { started_us: started, accounts: 0, cards: 0, samples: 0,
      history: 0, usage: null, errors: [] };
    // A-29 / D-74: capture the cycle's `now` once. The sliding window lower
    // bound (usagePeriod) and A-27 retention both use this same instant; an
    // injected `clock` replaces it for offline / golden replays.
    const cycleNowUs = this.retentionNowUs(started);
    this._cycleNowUs = cycleNowUs;
    try {
      return await this._cycleBody(summary, started, cycleNowUs, { kept, pagination });
    } finally {
      this._cycleNowUs = null;
    }
  }

  async _cycleBody(summary, started, cycleNowUs, { kept = true, pagination = this.pagination } = {}) {
    let fatal = null;
    await this.refreshRoot();
    try {
      summary.accounts = await this.refreshAccounts();
    } catch (e) {
      summary.errors.push(`accounts: ${e.message}`);
      fatal = e;
    }
    if (!fatal) try {
      const c = await this.collectCards({ kept });
      summary.cards = c.cards;
      summary.samples = c.samples;
      // P3-1 (v0.7.2): collectCards already counts accepted credit samples;
      // surface it on cycle() so an operator/acceptance run can read it without
      // opening the side table. Pure addition to the run log.
      summary.credits = c.credits;
      summary.unjoined = c.unjoined;
    } catch (e) {
      summary.errors.push(`quotas: ${e.message}`);
    }
    // A-15 / D-60: 数据纪元启用后不再拉供应商历史。D-57 已裁定估算只用
    // source=live，vendor_history 对出数零贡献；继续拉只为占位、把库撑大，
    // 还会让人误以为「历史还在算」。有纪元（生产路径恒有 this.dataSinceUs）
    // 就整段跳过：不发 /magpie/quotas/history 请求、不写 vendor_history 行。
    // summary.history 记 0 并标注原因，便于运行日志解释「为什么是 0」。
    // 无纪元（快照转换/golden/参考夹具）保留旧行为，向后兼容。
    if (this.dataSinceUs !== null && this.dataSinceUs !== undefined) {
      summary.history = 0;
      summary.history_skipped = 'epoch';
    } else if (!fatal) try {
      const h = await this.collectHistory(this.days);
      summary.history = h.points;
    } catch (e) {
      summary.errors.push(`history: ${e.message}`);
    }
    if (!fatal) try {
      summary.usage = await this.collectUsage({ pagination });
    } catch (e) {
      summary.errors.push(`usage: ${e.message}`);
    }
    summary.ended_us = Date.now() * 1000;
    // A-27 / D-72: 30-day retention runs once per cycle, no switch. `now` is
    // this cycle's own clock (or the injected replay clock) — the same instant
    // the A-29 window lower bound used; an error is recorded on the cycle
    // rather than swallowed, so a failed delete cannot look like a clean run.
    try {
      summary.retention = this.pruneExpired(cycleNowUs);
    } catch (e) {
      summary.errors.push(`retention: ${e.message}`);
    }
    // D-42(c): a pull that stopped with work left over is *not* a finished
    // cycle. Its rows are in the store and the next cycle continues, but the run
    // log says `ok = 0` and names the reason instead of pretending.
    if (summary.usage && summary.usage.partial) {
      const read = (summary.usage.window || {}).read || {};
      summary.partial = {
        reason: read.truncated_reason || 'partial',
        pages: summary.usage.pages,
        resume_offset: read.resume_offset ?? null,
        window: summary.usage.window || null,
      };
    }
    const detail = summary.errors.length
      ? summary.errors.join(' | ').slice(0, 500)
      : (summary.partial
        ? `partial: ${summary.partial.reason} after ${summary.partial.pages} pages; `
          + `resumes at offset ${summary.partial.resume_offset}`.slice(0, 500)
        : null);
    const ok = summary.errors.length === 0 && !summary.partial;
    // D-44 #2: the loop's wait is a fact about this cycle, so it is recorded
    // here where the outcome is known — the pull loop, the host and the CLI all
    // read the same counter instead of each keeping their own.
    const endedAt = summary.ended_us / 1e6;
    if (ok) {
      this.pullBackoff.recordSuccess(endedAt);
    } else {
      this.pullBackoff.recordFailure(endedAt,
        summary.errors.length ? summary.errors[0] : (detail || 'partial'));
    }
    summary.collection = this.pullBackoff.snapshot(endedAt);
    this.store.recordRun('cycle', started, summary.ended_us, ok, detail);
    return summary;
  }

  /** The request range a report should claim it covered. */
  requestRange(nowUs = Date.now() * 1000) {
    const starts = [];
    for (const h of this.store.historyForEstimate()) {
      for (const line of h.lines) {
        for (const p of line.points) if (p.start) starts.push(p.start);
      }
    }
    for (const c of this.store.cardsForEstimate()) {
      for (const w of c.windows) {
        const r = parseTs(w.resets_at);
        const len = { '5 hours': 5 * 3600, '7 days': 7 * 86400, Month: 30 * 86400 }[w.name];
        if (r && len) starts.push(addSeconds(r, -len));
      }
    }
    // D-42: the range a report may claim is the window the pull *certified*
    // (its count reconciled against the store). Without one (keyset, or a build
    // before any pull) the old derivation stands.
    const cert = this.lastWindow;
    const nowWin = cert ? cert.to_us : nowUs;
    let lo = nowWin - RETENTION_SECONDS * 1e6;
    if (cert) lo = Math.max(lo, cert.from_us);
    if (starts.length) lo = Math.max(lo, Math.min(...starts) - 15 * 60 * 1e6);
    if (cert) lo = Math.max(lo, cert.from_us);
    const out = { from: fmtTs(floorMinute(lo)), to: fmtTs(cert ? cert.to_us : ceilMinute(nowUs)) };
    // T1: a naive `period` is meaningless without the zone it is written in, so
    // the snapshot records the zone beside it (`period_bounds` stays null here:
    // this side never parses a period back — it derives the period from the
    // range above, so there is no second account to check it against).
    const tz = this.gatewayOffset();
    if (tz.offset !== null) out.tz = tzLabel(tz.offset);
    if (this.lastPeriod) out.period = this.lastPeriod;
    return out;
  }

  /**
   * A-27 / D-72: the instant the retention pass uses.
   *
   * Default = the cycle's own end timestamp (the collection clock, `ended_us`).
   * An injected `clock` (function or microseconds) is the offline / golden
   * escape hatch: the replay judges a snapshot by its own as_of.
   */
  retentionNowUs(cycleEndedUs) {
    if (this.clock === null || this.clock === undefined) return Number(cycleEndedUs);
    const value = typeof this.clock === 'function' ? this.clock() : this.clock;
    return Number(value);
  }

  /**
   * A-27 / D-72: delete collection rows older than `now - 30 days`, record
   * `retention` (read back by `/health.retention`) and, when rows really went,
   * append one `retention_prune` event to `events.jsonl`.
   *
   * Only the four time-series tables are pruned (`Store.pruneBefore`);
   * `accounts`, `quota_cards` and `meta` are untouched, and neither the epoch
   * columns nor `dataSince` change.
   */
  pruneExpired(nowUs) {
    const h = retentionHorizon(nowUs);
    const zero = {
      removed: 0, usage_rows: 0, quota_samples: 0, credit_samples: 0, runs: 0,
    };
    if (h === null) {
      const rec = {
        rule: RETENTION_RULE, horizon: null, removed: 0, at: null, removed_by_table: zero,
      };
      this.store.setRetention(rec);
      return rec;
    }
    // A-29 / D-74: keep the rows the certified window still claims. A
    // minute-granularity window starting at floorMinute(horizon) contains up to
    // 59 s before the exact horizon; deleting that sliver after reconciliation
    // would make the next report's `rows_in_store == total_reported` false.
    // The floor can only spare rows inside the window (or, when dataSince is
    // newer than the horizon, delete exactly down to the horizon).
    const windowFloor = floorMinute(this.windowStartUs(h.now_us));
    const cutoff = Math.min(h.horizon_us, windowFloor);
    const counts = this.store.pruneBefore(cutoff);
    const rec = {
      rule: RETENTION_RULE,
      horizon: fmtTs(h.horizon_us),
      removed: counts.removed,
      at: fmtTs(h.now_us),
      removed_by_table: {
        usage_rows: counts.usage_rows,
        quota_samples: counts.quota_samples,
        credit_samples: counts.credit_samples,
        runs: counts.runs,
      },
    };
    const epoch = this.dataSinceUs ?? (this.store.epochStartUs ?? null);
    if (epoch !== null && epoch !== undefined) rec.epoch = fmtTs(Number(epoch));
    this.store.setRetention(rec);
    if (counts.removed > 0) {
      this.appendEvent({
        t: rec.at,
        event: 'retention_prune',
        removed: counts.removed,
        horizon: rec.horizon,
        removed_by_table: rec.removed_by_table,
      });
      this.log(`retention removed ${counts.removed} row(s) older than ${rec.horizon} `
        + `(usage_rows=${counts.usage_rows} quota_samples=${counts.quota_samples} `
        + `credit_samples=${counts.credit_samples} runs=${counts.runs})`);
    }
    return rec;
  }

  /**
   * Append one record to `<data dir>/events.jsonl` (0600), the same file and
   * the same shape the sampler writes. Header-shaped text is refused here too.
   */
  appendEvent(rec) {
    const dir = this.store && this.store.dir ? this.store.dir : null;
    if (!dir) return null;
    try {
      appendEventRecord(dir, rec);
    } catch (e) {
      this.log(`event write failed: ${e.message}`);
    }
    return rec;
  }
}
