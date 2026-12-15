// One local SQLite file for everything the plugin knows. Bun's built-in
// `bun:sqlite` means no native dependency and no build step.
//
// What is stored: the raw read-only facts (usage rows, quota cards, quota and
// history readings, pull watermarks, run log). What is *not* stored: the
// gateway key, any header, any request/response body. The directory is 0700
// and the file 0600, so another local user cannot read a user's usage either.
//
// The row, card and sample shapes are the estimator's own (`snapshot.js` builds
// the snapshot from them), so the store does not invent a second vocabulary.

import { Database } from 'bun:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { rowFingerprint } from './fetch.js';
import { isSliding } from './sampler.js';
import { WINDOW_SECONDS } from './config.js';
import { fmtTsSeconds } from './time.js';

export function defaultHome() {
  return process.env.MAGPIE_QUOTA_HOME || join(homedir(), '.magpie-quota');
}

/**
 * The bounds a retention pass is actually allowed to use (v0.5.6, SPEC A-11 /
 * D-55; this supersedes the R-054-01 wording and its `min` clamp).
 *
 * One pure function, two callers: `Store.prune` obeys these bounds, and the
 * collector writes them into `retention` (`lower_bound` / `horizon_wanted` /
 * `horizon_applied` / `clamped` / `pruning_disabled`) — the audit line and the
 * delete can therefore not disagree, which is exactly how 0.5.3's guard stayed
 * green while the rule it was guarding had changed shape.
 *
 *   wanted            what the retention rule asked for (`certified window start - 24 h`)
 *   applied           `max(wanted, epoch)` — "if pruning were allowed, where would it
 *                     cut". Without an epoch it is `wanted` itself
 *   lower             the epoch, or `null` when there is none
 *   clamped           `applied != wanted` — the epoch *lifted* the horizon (D-55)
 *   pruning_disabled  true exactly when an epoch is in force: D-54 keeps the era too,
 *                     so the delete is gated on this flag and `removed` is 0 in all
 *                     three states, not only where the interval happens to be empty
 *
 * `null` means "no usable horizon" (missing/NaN), which is also 0 rows.
 */
export function pruneBounds(beforeUs, keepBeforeUs = null) {
  if (beforeUs === null || beforeUs === undefined || beforeUs === '' || beforeUs === 0) return null;
  const wanted = Number(beforeUs);
  if (!Number.isFinite(wanted)) return null;
  const floor = keepBeforeUs === null || keepBeforeUs === undefined
    ? null : Number(keepBeforeUs);
  const lower = floor === null || !Number.isFinite(floor) ? null : floor;
  const applied = lower === null ? wanted : Math.max(wanted, lower);
  return {
    wanted_us: wanted,
    applied_us: applied,
    lower_us: lower,
    clamped: lower !== null && applied !== wanted,
    pruning_disabled: lower !== null,
  };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS accounts (
  pin TEXT PRIMARY KEY, provider TEXT, kind TEXT, plan TEXT, on_ INTEGER,
  label_alias TEXT, display_name TEXT, updated_us INTEGER
);
CREATE TABLE IF NOT EXISTS usage_rows (
  id TEXT PRIMARY KEY, k TEXT, t TEXT, t_us INTEGER, pin TEXT, pin_source TEXT,
  provider TEXT, model TEXT, in_ INTEGER, out_ INTEGER, cache_read INTEGER,
  cache_write INTEGER, reasoning INTEGER, status INTEGER, raw TEXT,
  -- SPEC A-11 / D-49: 1 when the row is at or after the data epoch (only those
  -- rows are estimated from), 0 when it is older. Nothing is deleted: the old
  -- era stays readable, and it is the reason the numbers moved.
  epoch INTEGER
);
CREATE INDEX IF NOT EXISTS usage_rows_t ON usage_rows(t_us);
CREATE INDEX IF NOT EXISTS usage_rows_pin_t ON usage_rows(pin, t_us);
CREATE TABLE IF NOT EXISTS quota_cards (
  pin TEXT PRIMARY KEY, provider TEXT, kind TEXT, plan TEXT, read_at TEXT,
  read_at_us INTEGER, join_ TEXT, error TEXT, windows_json TEXT
);
CREATE TABLE IF NOT EXISTS quota_samples (
  pin TEXT NOT NULL, window TEXT NOT NULL, at_us INTEGER NOT NULL,
  left_ REAL, resets_us INTEGER, start_us INTEGER, percent REAL,
  source TEXT NOT NULL, start_source TEXT,
  -- SPEC A-11 / D-49: same marker as usage_rows. A pre-epoch reading is kept
  -- (it is the history that made the old numbers) and marked 0.
  epoch INTEGER,
  PRIMARY KEY (pin, window, at_us, source)
);
CREATE INDEX IF NOT EXISTS quota_samples_pin_window ON quota_samples(pin, window, at_us);
-- A-16 / D-61: credits windows are account-level absolute amounts and must
-- NOT enter quota_samples (that would move v1/v2 and the golden). They live
-- in this side table, which older databases simply do not have: opening one
-- creates it empty, so no migration of existing rows is needed.
CREATE TABLE IF NOT EXISTS credit_samples (
  pin TEXT NOT NULL, window TEXT NOT NULL, at_us INTEGER NOT NULL,
  amount REAL, limit_ REAL, resets_us INTEGER, unit TEXT, aside INTEGER,
  source TEXT NOT NULL,
  epoch INTEGER,
  PRIMARY KEY (pin, window, at_us, source)
);
CREATE INDEX IF NOT EXISTS credit_samples_pin_window ON credit_samples(pin, window, at_us);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, started_us INTEGER,
  ended_us INTEGER, ok INTEGER, detail TEXT
);
`;

export class Store {
  constructor(dirOrPath, { create = true } = {}) {
    const given = resolve(dirOrPath || defaultHome());
    this.dir = given;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.dir, 0o700);
    } catch {
      // a directory we do not own: leave it as it is and say so through stat
    }
    this.path = join(this.dir, 'quota.db');
    this.db = new Database(this.path, create ? { create: true } : { readwrite: false });
    try {
      chmodSync(this.path, 0o600);
    } catch {
      // as above
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    // a database written by an earlier build has no `k` column: add it rather
    // than ask for a migration the plugin's first users cannot perform
    try {
      this.db.exec('ALTER TABLE usage_rows ADD COLUMN k TEXT');
    } catch {
      // already there
    }
    try {
      // D-13: a point that came from the sampler must keep its start_source, or
      // the estimator would derive a start and manufacture a window instance
      this.db.exec('ALTER TABLE quota_samples ADD COLUMN start_source TEXT');
    } catch {
      // already there
    }
    for (const table of ['usage_rows', 'quota_samples']) {
      try {
        // SPEC A-11 / D-49: added rather than recreated. An existing database
        // keeps every row it has; the migration only *marks* which era each row
        // belongs to (`backfillEpoch`, called once `dataSince` is known — a
        // Store on its own cannot know the operator's epoch).
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN epoch INTEGER`);
      } catch {
        // already there
      }
    }
    try {
      // v0.7.2 (A-16 ②): a pre-0.7.2 credit_samples table has no `aside`.
      // Add it in place; a NULL marker means "not known to be a side window"
      // and is priced as a main window (the pre-0.7.2 behaviour), so opening an
      // old database never voids its samples silently.
      this.db.exec('ALTER TABLE credit_samples ADD COLUMN aside INTEGER');
    } catch {
      // already there
    }
    // A-24 / D-69 (v1.3.0): a pre-1.3.0 accounts table has no `display_name`.
    // Same additive pattern as every column above: check `PRAGMA table_info`,
    // add the column in place, keep every existing row. Idempotent — a second
    // open finds the column and does nothing — and never a rebuild.
    const accountCols = this.db.query('PRAGMA table_info(accounts)').all()
      .map((c) => c.name);
    if (!accountCols.includes('display_name')) {
      this.db.exec('ALTER TABLE accounts ADD COLUMN display_name TEXT');
    }
    /** The epoch in force, in microseconds; set by `setEpochStart`. */
    this.epochStartUs = null;
  }

  close() {
    this.db.close();
  }

  getMeta(k) {
    const row = this.db.query('SELECT v FROM meta WHERE k = ?').get(k);
    return row ? row.v : null;
  }

  /**
   * The evidence the last pull gave for its own completeness (D-12 / C5).
   *
   * The rows alone cannot prove the feed was read to its end or that the count
   * agreed, and a report built from the store without the pull's word would be
   * refused (`feed_end_reached` false). So the pull's stats are kept beside the
   * rows they describe.
   */
  setPullStats(stats) {
    if (!stats) return;
    const { deleted_ids, last_cursor, ...keep } = stats;
    this.setMeta('usage.pull_stats', JSON.stringify(keep));
  }

  pullStats() {
    const raw = this.getMeta('usage.pull_stats');
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  setMeta(k, v) {
    this.db.query('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
      .run(k, String(v));
  }

  setAccounts(accounts) {
    const stmt = this.db.query(`INSERT INTO accounts
      (pin, provider, kind, plan, on_, label_alias, display_name, updated_us)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pin) DO UPDATE SET provider = excluded.provider, kind = excluded.kind,
        plan = excluded.plan, on_ = excluded.on_, label_alias = excluded.label_alias,
        display_name = excluded.display_name, updated_us = excluded.updated_us`);
    const tx = this.db.transaction((rows) => {
      for (const a of rows) {
        stmt.run(a.pin, a.provider ?? null, a.kind ?? null, a.plan ?? null,
          a.on ? 1 : 0, a.label_alias ?? null,
          // A-24 / D-69: display-only, NULL-safe — absent or non-string is NULL
          typeof a.display_name === 'string' ? a.display_name : null,
          a.updated_us ?? null);
      }
    });
    tx(accounts);
  }

  accounts() {
    return this.db.query('SELECT * FROM accounts ORDER BY pin').all();
  }

  /** Insert or replace usage rows by their stable id (feed id, else fingerprint). */
  upsertRows(rows, { nowUs = null } = {}) {
    if (!rows.length) return 0;
    const stmt = this.db.query(`INSERT INTO usage_rows
      (id, k, t, t_us, pin, pin_source, provider, model, in_, out_, cache_read, cache_write,
       reasoning, status, raw, epoch)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET k = COALESCE(excluded.k, usage_rows.k),
        pin = excluded.pin, pin_source = excluded.pin_source,
        model = excluded.model, in_ = excluded.in_, out_ = excluded.out_,
        cache_read = excluded.cache_read, cache_write = excluded.cache_write,
        reasoning = excluded.reasoning, status = excluded.status, raw = excluded.raw`);
    const tx = this.db.transaction((list) => {
      let n = 0;
      for (const r of list) {
        const id = r.id || rowFingerprint(r);
        stmt.run(id, r.k ?? null, r.t ?? null, r.t_us ?? nowUs, r.pin ?? null, r.pin_source ?? null,
          r.provider ?? null, r.model ?? null, r.in ?? null, r.out ?? null,
          r.cache_read ?? null, r.cache_write ?? null, r.reasoning ?? null,
          r.status ?? null, JSON.stringify(r), this.epochMark(r.t_us ?? nowUs));
        n += 1;
      }
      return n;
    });
    return tx(rows);
  }

  /**
   * The era marker for an instant: 1 at or after the epoch, 0 before it.
   *
   * `null` when the epoch is not known yet (a Store used without
   * `setEpochStart`): an unmarked row is a row whose era nobody established, and
   * writing `1` there would claim it belongs to the epoch.
   */
  epochMark(us) {
    if (this.epochStartUs === null || this.epochStartUs === undefined) return null;
    if (us === null || us === undefined || !Number.isFinite(Number(us))) return null;
    return Number(us) >= this.epochStartUs ? 1 : 0;
  }

  deleteRows(ids) {
    if (!ids || !ids.length) return 0;
    const stmt = this.db.query('DELETE FROM usage_rows WHERE id = ?');
    const tx = this.db.transaction((list) => {
      let n = 0;
      for (const id of list) n += stmt.run(id).changes;
      return n;
    });
    return tx(ids);
  }

  /**
   * Delete usage rows older than `beforeUs`, unless an epoch is in force
   * (SPEC A-11 / D-49 #3, and D-54 / D-55).
   *
   * `keepBeforeUs` is the epoch. v0.5.6 (D-55) states the rule once, as a table:
   * `lower_bound` is the epoch, `horizon_applied` is `max(horizon_wanted, epoch)`
   * (the boundary pruning *would* use), and pruning itself is **disabled**
   * whenever an epoch exists — D-54 keeps the era as well, not only the
   * pre-epoch history. So with an epoch this call removes nothing whatever the
   * horizon is, and `retention.removed` is 0 by construction rather than by an
   * interval that happens to be empty and that a later horizon could widen.
   *
   * `horizon_applied` is therefore a bookkeeping value, not a delete bound: when
   * D-54 #3's condition is met and in-era pruning is switched on, only
   * `pruning_disabled` flips and `[epoch, horizon_applied)` becomes the live
   * interval — no other field changes meaning. Stores without an epoch (the CLI
   * on a converted snapshot, the old test path) keep the 0.4.6 behaviour: delete
   * older than the wanted horizon and report the real count.
   */
  pruneRows(beforeUs, { keepBeforeUs = null } = {}) {
    const bounds = pruneBounds(beforeUs, keepBeforeUs);
    if (bounds === null || bounds.pruning_disabled) return 0;
    return this.db.query('DELETE FROM usage_rows WHERE t_us IS NOT NULL AND t_us < ?')
      .run(bounds.applied_us).changes;
  }

  /**
   * Rows in `[fromUs, toUs]`, split by era (v0.5.3, SPEC A-11 / D-49).
   *
   * The gateway counts in whole minutes (`period` is minute-granularity), so a
   * window that starts at the epoch is *asked for* from the minute the epoch
   * falls in — up to 59 s before it. Rows in that sliver are in the gateway's
   * count and in the store, but the era filter keeps them out of the estimate.
   * Counting both here is what lets each equation close on its own terms:
   * `in_window` is what the gateway counted (`total_reported`), `in_era` is what
   * the estimate may use, and the difference is what the epoch set aside
   * (`excluded_before_epoch`) instead of an unexplained permanent gap.
   */
  windowRowCounts(fromUs, toUs, epochUs = this.epochStartUs) {
    if (fromUs === null || fromUs === undefined || toUs === null || toUs === undefined) {
      return { in_window: 0, in_era: 0, excluded_before_epoch: 0 };
    }
    const floor = epochUs === null || epochUs === undefined ? null : Number(epochUs);
    const args = [Number(fromUs), Number(toUs)];
    const row = floor === null
      ? this.db.query('SELECT COUNT(*) AS total FROM usage_rows '
        + 'WHERE t_us IS NOT NULL AND t_us >= ? AND t_us <= ?').get(...args)
      : this.db.query('SELECT COUNT(*) AS total,\n'
        + '          SUM(CASE WHEN t_us >= ? THEN 1 ELSE 0 END) AS in_era\n'
        + '        FROM usage_rows WHERE t_us IS NOT NULL AND t_us >= ? AND t_us <= ?')
        .get(floor, ...args);
    const total = Number((row && row.total) || 0);
    const inEra = floor === null ? total : Number((row && row.in_era) || 0);
    return { in_window: total, in_era: inEra, excluded_before_epoch: total - inEra };
  }

  /**
   * The tokens one era holds, straight from the table (v0.5.3, SPEC A-11).
   *
   * The report's `epoch.sum_tokens` is the sum over the *valid intervals* the
   * estimate rests on — a much smaller number than the era's whole traffic
   * (583,857 vs 108,941,801 on the real host, 186x). Both are true statements
   * about different sets, so both are published under names that say which one
   * they are. This is the store side, on the report's own basis (B-1/D-24:
   * in + out + cache_read + cache_write, reasoning already inside `out`), and it
   * is the same expression an operator types into the database.
   */
  eraTokenTotals(epochUs = this.epochStartUs) {
    if (epochUs === null || epochUs === undefined) return null;
    // the operator's own query, with a NULL read as "no cache": a row whose cache
    // columns were never recorded (`in + out + NULL` is NULL in SQLite, which
    // would make the whole era sum vanish) still consumed its in+out tokens
    const r = this.db.query('SELECT COUNT(*) AS n,\n'
      + '        SUM(COALESCE(in_, 0) + COALESCE(out_, 0)\n'
      + '            + COALESCE(cache_read, 0) + COALESCE(cache_write, 0)) AS tokens_total,\n'
      + '        SUM(COALESCE(in_, 0) + COALESCE(out_, 0)) AS tokens_io\n'
      + '      FROM usage_rows WHERE t_us IS NOT NULL AND t_us >= ?').get(Number(epochUs));
    const n = (x) => (x === null || x === undefined ? null : Number(x));
    return {
      rows: n(r && r.n) ?? 0,
      tokens_total: n(r && r.tokens_total),
      tokens_io: n(r && r.tokens_io),
    };
  }

  /**
   * What the retention did last time it ran, recorded by the collector.
   *
   * "Nothing is ever deleted" is a claim; this is the audit line beside it: the
   * horizon it wanted, the horizon it was allowed, how many rows went, and how
   * many pre-epoch rows the guard kept out of its reach.
   */
  setRetention(info) {
    if (!info) return;
    this.setMeta('usage.prune', JSON.stringify(info));
  }

  retention() {
    const raw = this.getMeta('usage.prune');
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch (e) {
      return { unreadable: String(e && e.message ? e.message : e), raw };
    }
  }

  /**
   * The estimator's row shape (mqproto.redact.project_row).
   *
   * Unattributed rows are included (`pin = null`): they consume nothing from any
   * account, but they are part of the log the pull counted, and dropping them
   * here would make the snapshot disagree with `total_reported` — the estimator
   * would then refuse the whole snapshot (C5).
   */
  rowsForEstimate({ fromUs = null, toUs = null, epochUs = this.epochStartUs } = {}) {
    // D-42: an accumulating store holds rows from many pulls. The snapshot may
    // only speak for the window it certified (its own count against the
    // gateway's), so the row set is selected by that window — the same bounds
    // `rowCountInWindow` counts. A row with no parseable `t` cannot be placed in
    // any window; it is excluded from both sides, so the two still agree.
    //
    // A-11 / D-49: and never a row from before the data epoch, even when the
    // certified window still reaches back there (the collector clamps its window
    // at the epoch, so this is the belt beside the suspenders). The bound is a
    // timestamp comparison, not the stored `epoch` column: an option changed
    // after the last `setEpochStart` must not be able to serve stale rows.
    const bounded = fromUs !== null && fromUs !== undefined
      && toUs !== null && toUs !== undefined;
    const floored = epochUs !== null && epochUs !== undefined;
    const where = [];
    const params = [];
    if (bounded) {
      where.push('t_us IS NOT NULL AND t_us >= ? AND t_us <= ?');
      params.push(Number(fromUs), Number(toUs));
    }
    if (floored) {
      where.push('t_us IS NOT NULL AND t_us >= ?');
      params.push(Number(epochUs));
    }
    const sql = `SELECT k, t, provider, pin, pin_source, model, in_ AS in_, out_ AS out,
      cache_read, cache_write, reasoning, status FROM usage_rows
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY pin, model, t`;
    const rows = params.length ? this.db.query(sql).all(...params) : this.db.query(sql).all();
    return rows.map((r) => ({
      k: r.k ?? null,
      t: r.t, provider: r.provider, pin: r.pin, pin_source: r.pin_source, model: r.model,
      in: r.in_, out: r.out, cache_read: r.cache_read, cache_write: r.cache_write,
      reasoning: r.reasoning, status: r.status,
    }));
  }

  /**
   * Mark which era every stored row belongs to, and remember the epoch (A-11).
   *
   * Called once, as soon as the operator's `dataSince` is known (the constructor
   * cannot know it: the same database may be opened by `collect`, `serve` or the
   * host, and the epoch is an option, not a property of the file). Rows written
   * before this call get their marker here; rows written afterwards carry it
   * from `addSamples` / `upsertRows`.
   *
   * **Nothing is deleted.** A pre-epoch row keeps its values and gets
   * `epoch = 0`; that is what makes the difference between "we do not use it"
   * and "it never existed". Re-marking happens when the epoch moves (a new
   * `dataSince` means a new era), and the number of rows that changed is
   * returned so `/health` and the tests can see it instead of assuming.
   */
  setEpochStart(startUs) {
    const start = startUs === null || startUs === undefined ? null : Number(startUs);
    this.epochStartUs = start;
    if (start === null) return { start: null, remark: 0, backfilled: 0 };
    const previous = this.getMeta('epoch.start_us');
    const unused = this.db.query(
      'SELECT COUNT(*) AS n FROM usage_rows WHERE epoch IS NULL',
    ).get().n
      + this.db.query('SELECT COUNT(*) AS n FROM quota_samples WHERE epoch IS NULL').get().n;
    const moved = previous !== null && previous !== String(start);
    // `previous === null` is the first call: the start has to be recorded even
    // when there is nothing to mark yet, or the *next* call cannot tell that the
    // epoch moved and the rows keep a marker from an era nobody chose any more.
    if (!moved && !unused && previous !== null) {
      return { start, remark: 0, backfilled: 0, moved: false };
    }
    const mark = (table, column) => this.db.query(
      `UPDATE ${table} SET epoch = CASE WHEN ${column} >= ? THEN 1 ELSE 0 END`,
    ).run(start).changes;
    const tx = this.db.transaction(() => {
      const rows = mark('usage_rows', 't_us');
      const samples = mark('quota_samples', 'at_us');
      // A-16: mark the credits side table too, so a credit sample taken before
      // the epoch can never price an interval. Not added to `unused`/the audit
      // return: those counts are a v1/v2 contract and must not move.
      mark('credit_samples', 'at_us');
      this.setMeta('epoch.start_us', String(start));
      this.setMeta('epoch.marked_at_us', String(Date.now() * 1000));
      return rows + samples;
    });
    const changed = tx();
    return {
      start, moved, backfilled: unused, remark: changed,
    };
  }

  /**
   * How many rows each era holds, and whether any row is still unmarked.
   *
   * The audit the epoch column exists for: "the old rows are still here" is a
   * claim, so `/health` prints the counts and a test asserts them.
   */
  epochAudit() {
    const one = (table) => {
      const r = this.db.query(`SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN epoch = 1 THEN 1 ELSE 0 END) AS era1,
        SUM(CASE WHEN epoch = 0 THEN 1 ELSE 0 END) AS era0,
        SUM(CASE WHEN epoch IS NULL THEN 1 ELSE 0 END) AS unmarked
        FROM ${table}`).get();
      return {
        total: Number(r.total || 0),
        epoch_1: Number(r.era1 || 0),
        epoch_0: Number(r.era0 || 0),
        unmarked: Number(r.unmarked || 0),
      };
    };
    const stored = this.getMeta('epoch.start_us');
    return {
      // the same instant in the two forms a reader needs: microseconds for code,
      // the ISO text for a log line or a human
      start: stored === null ? null : fmtTsSeconds(Number(stored)),
      start_us: stored === null ? null : Number(stored),
      in_force_us: this.epochStartUs,
      usage_rows: one('usage_rows'),
      quota_samples: one('quota_samples'),
    };
  }

  /**
   * What each era holds, counted for the epoch block (A-11).
   *
   * Three bases, named so they cannot be confused: `in_store` is everything the
   * database holds (both eras, which is why nothing is ever deleted), `in_era`
   * is what `>= start` holds, and the snapshot adds `used` — what this report
   * actually read. "83082 in store, 24618 in era, 24618 used" is an audit trail;
   * a single "filtered" count would only be a claim.
   */
  epochCounts(startUs) {
    if (startUs === null || startUs === undefined) return null;
    const start = Number(startUs);
    const rows = this.db.query(`SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN t_us >= ? THEN 1 ELSE 0 END) AS in_era
        FROM usage_rows`).get(start);
    const samples = this.db.query(`SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN at_us >= ? THEN 1 ELSE 0 END) AS in_era
        FROM quota_samples`).get(start);
    const cards = this.db.query(`SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN read_at_us IS NULL OR read_at_us >= ? THEN 1 ELSE 0 END) AS in_era
        FROM quota_cards`).get(start);
    return {
      start,
      rows_in_store: Number(rows.total || 0),
      rows_in_era: Number(rows.in_era || 0),
      samples_in_store: Number(samples.total || 0),
      samples_in_era: Number(samples.in_era || 0),
      // an undated card cannot be placed in either era, so it counts as usable
      cards_in_store: Number(cards.total || 0),
      cards_in_era: Number(cards.in_era || 0),
    };
  }

  rowCount() {
    return this.db.query('SELECT COUNT(*) AS n FROM usage_rows').get().n;
  }

  /** How many rows sit below the epoch (the history the retention must keep). */
  rowsBeforeEpoch(epochUs = this.epochStartUs) {
    if (epochUs === null || epochUs === undefined) return null;
    const r = this.db.query(
      'SELECT COUNT(*) AS n FROM usage_rows WHERE t_us IS NOT NULL AND t_us < ?',
    ).get(Number(epochUs));
    return Number((r && r.n) || 0);
  }

  /**
   * The newest row's time, or `null` for an empty store (D-42).
   *
   * This is the incremental watermark: the next pull starts a little before it,
   * not at the start of the `days` window. `MAX(t_us)` is over an index
   * (`usage_rows_t`), so it is a lookup, not a scan.
   */
  latestRowTimeUs() {
    const row = this.db.query('SELECT MAX(t_us) AS t FROM usage_rows').get();
    return row && row.t !== null && row.t !== undefined ? Number(row.t) : null;
  }

  /** How many rows the store holds inside `[fromUs, toUs]` — the certified window. */
  rowCountInWindow(fromUs, toUs) {
    if (fromUs === null || fromUs === undefined || toUs === null || toUs === undefined) return 0;
    const row = this.db.query(
      'SELECT COUNT(*) AS n FROM usage_rows WHERE t_us IS NOT NULL AND t_us >= ? AND t_us <= ?',
    ).get(Number(fromUs), Number(toUs));
    return row ? row.n : 0;
  }

  /**
   * A window assembly that stopped before its end (D-42(c)).
   *
   * Kept in `meta` beside the pull statistics: the next run needs the period it
   * was reading (offsets only mean something inside one period), where it
   * stopped, and when. A stale entry is discarded by the collector, never
   * silently resumed into a different window.
   */
  setPending(pending) {
    if (!pending) return this.clearPending();
    this.setMeta('usage.pending', JSON.stringify(pending));
    return pending;
  }

  getPending() {
    const raw = this.getMeta('usage.pending');
    if (!raw) return null;
    try {
      const p = JSON.parse(raw);
      return p && typeof p === 'object' ? p : null;
    } catch {
      return null;
    }
  }

  clearPending() {
    this.db.query("DELETE FROM meta WHERE k = 'usage.pending'").run();
  }

  /**
   * The window the last **reconciled** pull certified (D-44 #1).
   *
   * This is the watermark the next cycle starts from. Why a stored certificate
   * and not "the newest row in the store": the newest row is a fact about the
   * data, not about what was *verified*. On the real box the two differ by
   * minutes, and 0.4.6's rule ("the store's row count for the window equals the
   * gateway's count for it") could therefore never hold on a gateway that keeps
   * receiving traffic — every cycle saw a non-zero gap, concluded `gap`, and
   * re-read 217 pages. The certificate is written only when a pull ended with
   * `rows_in_store == total_reported` for exactly these bounds, so it says: up to
   * `to_us`, the store holds everything the gateway counted, and here is the
   * number it counted.
   *
   * `from_us` travels with it so the next cycle can tell how many rows aged out
   * of the sliding window since (those may not be counted against the
   * certificate); `total` is the gateway's own count for `[from_us, to_us]`.
   */
  setCertifiedWindow({ from_us: fromUs, to_us: toUs, total, at_us: atUs, kind = null } = {}) {
    if (!Number.isFinite(Number(fromUs)) || !Number.isFinite(Number(toUs))
      || !Number.isFinite(Number(total))) return null;
    const rec = {
      from_us: Number(fromUs), to_us: Number(toUs), total: Number(total),
      at_us: Number.isFinite(Number(atUs)) ? Number(atUs) : Date.now() * 1000,
      kind,
    };
    this.setMeta('usage.certified', JSON.stringify(rec));
    return rec;
  }

  /** The last certified window, or `null` when nothing has been certified yet. */
  certifiedWindow() {
    const raw = this.getMeta('usage.certified');
    if (!raw) return null;
    try {
      const c = JSON.parse(raw);
      if (!c || typeof c !== 'object') return null;
      const from = Number(c.from_us);
      const to = Number(c.to_us);
      const total = Number(c.total);
      if (!Number.isFinite(from) || !Number.isFinite(to) || !Number.isFinite(total)) return null;
      return { from_us: from, to_us: to, total, at_us: Number(c.at_us) || null, kind: c.kind ?? null };
    } catch {
      return null;
    }
  }

  clearCertifiedWindow() {
    this.db.query("DELETE FROM meta WHERE k = 'usage.certified'").run();
  }

  /** Latest quota card per pin, in the estimator's scrubbed shape. */
  saveCards(cards) {
    const stmt = this.db.query(`INSERT INTO quota_cards
      (pin, provider, kind, plan, read_at, read_at_us, join_, error, windows_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pin) DO UPDATE SET provider = excluded.provider, kind = excluded.kind,
        plan = excluded.plan, read_at = excluded.read_at, read_at_us = excluded.read_at_us,
        join_ = excluded.join_, error = excluded.error, windows_json = excluded.windows_json`);
    const tx = this.db.transaction((list) => {
      for (const c of list) {
        stmt.run(c.pin, c.provider ?? null, c.kind ?? null, c.plan ?? null, c.read_at ?? null,
          c.read_at_us ?? null, c.join_ ?? null, c.error ?? null, JSON.stringify(c.windows || []));
      }
    });
    tx(cards);
  }

  cardsForEstimate() {
    return this.db.query('SELECT * FROM quota_cards ORDER BY pin').all().map((c) => ({
      pin: c.pin, provider: c.provider, kind: c.kind, plan: c.plan,
      read_at: c.read_at, error: c.error, join: c.join_,
      windows: JSON.parse(c.windows_json || '[]'),
    }));
  }

  /**
   * One reading of one window. `source` is `poll` (a cached read, `?kept=1`),
   * `live` (a vendor read, `?kept=0`, D-46) or `vendor_history` (the gateway's
   * own history line). It is derived from the request in `collectCards`, never
   * passed in, so a cached value cannot be recorded as a live one (SPEC A-9).
   */
  addSamples(samples) {
    if (!samples.length) return 0;
    const stmt = this.db.query(`INSERT INTO quota_samples
      (pin, window, at_us, left_, resets_us, start_us, percent, source, start_source, epoch)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pin, window, at_us, source) DO UPDATE SET left_ = excluded.left_,
        resets_us = excluded.resets_us, start_us = excluded.start_us, percent = excluded.percent,
        epoch = excluded.epoch,
        start_source = COALESCE(excluded.start_source, quota_samples.start_source)`);
    const tx = this.db.transaction((list) => {
      for (const s of list) {
        stmt.run(s.pin, s.window, s.at_us, s.left ?? null, s.resets_us ?? null,
          s.start_us ?? null, s.percent ?? null, s.source, s.start_source ?? null,
          this.epochMark(s.at_us));
      }
    });
    return tx(samples);
  }

  /**
   * A-16 / D-61: absolute used-credit readings. Written to their own table so
   * nothing here can enter `quota_samples` (and therefore v1/v2/golden stay
   * bit-identical). A row needs an absolute `amount`: a credits window that
   * only reports a percentage is refused, because the daily +100 check-in
   * moves the percentage without spending a credit.
   */
  addCreditSamples(samples) {
    if (!samples.length) return 0;
    const stmt = this.db.query(`INSERT INTO credit_samples
      (pin, window, at_us, amount, limit_, resets_us, unit, aside, source, epoch)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pin, window, at_us, source) DO UPDATE SET
        amount = excluded.amount, limit_ = excluded.limit_,
        resets_us = excluded.resets_us, unit = excluded.unit,
        aside = excluded.aside, epoch = excluded.epoch`);
    const tx = this.db.transaction((list) => {
      for (const s of list) {
        stmt.run(s.pin, s.window, s.at_us, s.amount ?? null, s.limit ?? null,
          s.resets_us ?? null, s.unit ?? null,
          s.aside === null || s.aside === undefined ? null : (s.aside ? 1 : 0),
          s.source, this.epochMark(s.at_us));
      }
    });
    return tx(samples);
  }

  /**
   * The credits estimator's input: one absolute-amount series per (pin, window).
   * Only `source=live` and at/after the epoch are returned — a cached read or a
   * pre-era point cannot price a credit interval (D-57 / A-16).
   */
  creditPointsForEstimate({ epochUs = this.epochStartUs } = {}) {
    const floored = epochUs !== null && epochUs !== undefined;
    const rows = (floored
      ? this.db.query(`SELECT pin, window, at_us, amount, limit_, resets_us, unit, aside, source
          FROM credit_samples WHERE source = 'live' AND amount IS NOT NULL AND at_us >= ?
          ORDER BY pin, window, at_us`).all(Number(epochUs))
      : this.db.query(`SELECT pin, window, at_us, amount, limit_, resets_us, unit, aside, source
          FROM credit_samples WHERE source = 'live' AND amount IS NOT NULL
          ORDER BY pin, window, at_us`).all());
    const out = new Map();
    for (const r of rows) {
      const key = `${r.pin}\u0000${r.window}`;
      if (!out.has(key)) out.set(key, []);
      out.get(key).push({
        pin: r.pin, window: r.window, at_us: r.at_us, amount: r.amount,
        limit: r.limit_, resets_us: r.resets_us, unit: r.unit,
        aside: r.aside === null || r.aside === undefined ? null : Boolean(r.aside),
        source: r.source,
      });
    }
    return out;
  }

  /**
   * The estimator's history shape, one line per (pin, window).
   *
   * Both sources are merged: the vendor's own `/quotas/history` points (which
   * carry `start` and `resetsAt` as the vendor stamped them) and our own
   * polled readings (which carry only `resetsAt`). A point present in both is
   * kept once, preferring the vendor's richer stamp — the same de-duplication
   * the prototype's `export` does, but by `at` and not by day directory.
   */
  historyForEstimate(cfg = null, { epochUs = this.epochStartUs } = {}) {
    // A-11 / D-49: only readings at or after the epoch. The pre-epoch points
    // stay in the table (they are the evidence for the numbers this replaces)
    // and are simply not part of any batch — which is what keeps the instance
    // series, the stability split and the sensitivity tiers inside one era.
    const floored = epochUs !== null && epochUs !== undefined;
    const rows = (floored
      ? this.db.query(`SELECT pin, window, at_us, left_, resets_us, start_us, percent,
      source, start_source FROM quota_samples WHERE at_us >= ?
      ORDER BY pin, window, at_us, source`).all(Number(epochUs))
      : this.db.query(`SELECT pin, window, at_us, left_, resets_us, start_us, percent,
      source, start_source FROM quota_samples ORDER BY pin, window, at_us, source`).all());
    const byPin = new Map();
    for (const r of rows) {
      if (!byPin.has(r.pin)) byPin.set(r.pin, new Map());
      const byWindow = byPin.get(r.pin);
      if (!byWindow.has(r.window)) byWindow.set(r.window, new Map());
      const at = r.at_us;
      const have = byWindow.get(r.window).get(at);
      const candidate = {
        at, left: r.left_, resets_us: r.resets_us, start_us: r.start_us, source: r.source,
        start_source: r.start_source ?? null,
      };
      if (!have) {
        byWindow.get(r.window).set(at, candidate);
      } else if (have.start_us === null && candidate.start_us !== null) {
        // the vendor's history point knows the instance start; ours does not
        byWindow.get(r.window).set(at, candidate);
      }
    }
    const out = [];
    for (const [pin, byWindow] of byPin) {
      const lines = [];
      for (const [name, points] of byWindow) {
        const list = [...points.values()].sort((a, b) => a.at - b.at).map((p) => ({
          at: p.at, left: p.left,
          start: p.start_us, resets_at: p.resets_us, start_source: p.start_source,
          // D-57 (v0.5.7): carry the read's provenance into the snapshot so the
          // v2 estimator can use `source=live` only. v1 ignores an extra field;
          // the golden fixture is a file and never passes through here.
          source: p.source,
        }));
        // D-19: a line assembled from our own polls has no vendor marker to
        // trust, so the sampler's rule decides whether it rolls. It is the same
        // rule the estimator applies (`intervals.slidingLine`), and stamping it
        // here makes the decision visible in the snapshot instead of leaving it
        // to a reader of the readings.
        if (!list.some((p) => p.start_source === 'sliding_window')
            && isSliding(list, WINDOW_SECONDS[name] ?? null, cfg) === true) {
          for (const p of list) p.start_source = 'sliding_window';
        }
        lines.push({ name, points: list });
      }
      lines.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      out.push({ pin, provider: null, join: 'native', lines });
    }
    out.sort((a, b) => (a.pin < b.pin ? -1 : a.pin > b.pin ? 1 : 0));
    return out;
  }

  /** The newest reading per (pin, window) — what the burst trigger compares.
   *
   * A-11: the comparison is inside the epoch as well. A pre-epoch reading as the
   * baseline would make the first real step of the new era look like "still the
   * same as before" and suppress the burst that exists to pin it down.
   */
  latestSampleByWindow({ epochUs = this.epochStartUs } = {}) {
    const floored = epochUs !== null && epochUs !== undefined;
    const rows = this.db.query(`SELECT s.pin, s.window, s.percent FROM quota_samples s
      WHERE s.at_us = (SELECT MAX(x.at_us) FROM quota_samples x
                       WHERE x.pin = s.pin AND x.window = s.window AND x.percent IS NOT NULL)
      AND s.percent IS NOT NULL${floored ? ' AND s.at_us >= ?' : ''}`)
      .all(...(floored ? [Number(epochUs)] : []));
    const out = new Map();
    for (const r of rows) out.set(`${r.pin}\u0000${r.window}`, r.percent);
    return out;
  }

  sampleStats() {
    return this.db.query(`SELECT COUNT(*) AS n, MIN(at_us) AS first_us, MAX(at_us) AS last_us
      FROM quota_samples`).get();
  }

  recordRun(kind, startedUs, endedUs, ok, detail) {
    this.db.query('INSERT INTO runs (kind, started_us, ended_us, ok, detail) VALUES (?, ?, ?, ?, ?)')
      .run(kind, startedUs, endedUs, ok ? 1 : 0, detail ?? null);
  }

  lastRun(kind) {
    return this.db.query('SELECT * FROM runs WHERE kind = ? ORDER BY id DESC LIMIT 1').get(kind) || null;
  }
}
