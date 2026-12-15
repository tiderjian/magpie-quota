// Upgrading a real 0.5.1 database to 0.5.2 (SPEC A-11 / D-49 #3).
//
// The epoch is *added* to an existing store, never recreated: the old rows are
// the audit trail of why the numbers changed, and the user's ruling was "don't
// use the stale history", not "throw it away". So the migration has to be one
// `ALTER TABLE ADD COLUMN` per table plus one backfill, and it has to work on a
// database that was written by the previous release.
//
// The DDL below is copied verbatim from v0.5.1 (`git show 02afa6b:src/store.js`)
// because that is what a production store looks like before this upgrade —
// writing it out beats asking a test to check out an old commit (a tarball
// install has no history to check out).

import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Store } from '../src/store.js';
import { parseTs } from '../src/time.js';

const V051_SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS accounts (
  pin TEXT PRIMARY KEY, provider TEXT, kind TEXT, plan TEXT, on_ INTEGER,
  label_alias TEXT, updated_us INTEGER
);
CREATE TABLE IF NOT EXISTS usage_rows (
  id TEXT PRIMARY KEY, k TEXT, t TEXT, t_us INTEGER, pin TEXT, pin_source TEXT,
  provider TEXT, model TEXT, in_ INTEGER, out_ INTEGER, cache_read INTEGER,
  cache_write INTEGER, reasoning INTEGER, status INTEGER, raw TEXT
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
  PRIMARY KEY (pin, window, at_us, source)
);
CREATE INDEX IF NOT EXISTS quota_samples_pin_window ON quota_samples(pin, window, at_us);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, started_us INTEGER,
  ended_us INTEGER, ok INTEGER, detail TEXT
);
`;

const EPOCH = parseTs('2026-12-07T01:42:21Z');
const BEFORE = parseTs('2026-12-06T22:00:00Z'); // pre-epoch: 15-minute cache reads
const AFTER = parseTs('2026-12-07T02:10:00Z'); // post-epoch: sustained live

const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function oldDatabase() {
  const dir = mkdtempSync(join(tmpdir(), 'magpie-quota-epoch-mig-'));
  dirs.push(dir);
  const db = new Database(join(dir, 'quota.db'), { create: true });
  db.exec(V051_SCHEMA);
  const rows = [
    ['r1', '2026-12-06T22:00:00Z', BEFORE, 111],
    ['r2', '2026-12-06T23:00:00Z', BEFORE + 3600e6, 222],
    ['r3', '2026-12-07T02:10:00Z', AFTER, 333],
  ];
  for (const [id, t, tUs, tokens] of rows) {
    db.query(`INSERT INTO usage_rows (id, k, t, t_us, pin, pin_source, provider, model,
      in_, out_, cache_read, cache_write, reasoning, status)
      VALUES (?, ?, ?, ?, 'a/acc-1', 'key_id', 'a', 'm1', ?, 0, 0, 0, 0, 200)`)
      .run(id, id, t, tUs, tokens);
  }
  db.query(`INSERT INTO quota_samples (pin, window, at_us, left_, resets_us, start_us,
    percent, source) VALUES ('a/acc-1', 'Month', ?, 40.0, NULL, NULL, 60.0, 'poll')`)
    .run(BEFORE);
  db.query(`INSERT INTO quota_samples (pin, window, at_us, left_, resets_us, start_us,
    percent, source) VALUES ('a/acc-1', 'Month', ?, 37.0, NULL, NULL, 63.0, 'live')`)
    .run(AFTER);
  db.query(`INSERT INTO quota_cards (pin, provider, kind, plan, read_at, read_at_us,
    join_, error, windows_json) VALUES ('a/acc-1', 'a', 'subscription', 'pro',
    '2026-12-07T02:10:00.000000Z', ?, 'join', NULL, '[]')`).run(AFTER);
  db.query("INSERT INTO meta (k, v) VALUES ('usage.pull_stats', '{\"total\":3}')").run();
  db.close();
  return dir;
}

describe('A-11: a 0.5.1 database upgrades in place', () => {
  test('the rows survive, the column appears, and the backfill marks the eras', () => {
    const dir = oldDatabase();
    const store = new Store(dir);
    // nothing was recreated: the three rows the old release wrote are still here
    expect(store.rowCount()).toBe(3);
    expect(store.sampleStats().n).toBe(2);
    expect(store.getMeta('usage.pull_stats')).toBe('{"total":3}');
    // and until the operator's epoch is known nothing claims to be marked
    expect(store.epochAudit().usage_rows).toEqual({
      total: 3, epoch_1: 0, epoch_0: 0, unmarked: 3,
    });

    const marked = store.setEpochStart(EPOCH);
    expect(marked.backfilled).toBe(5); // 3 rows + 2 readings
    expect(store.epochAudit()).toMatchObject({
      start: '2026-12-07T01:42:21Z',
      usage_rows: { total: 3, epoch_1: 1, epoch_0: 2, unmarked: 0 },
      quota_samples: { total: 2, epoch_1: 1, epoch_0: 1, unmarked: 0 },
    });
    // still three rows: marking is not deleting
    expect(store.rowCount()).toBe(3);

    // the estimator now sees only the era's row and the era's reading
    const rows = store.rowsForEstimate({ epochUs: EPOCH });
    expect(rows.map((r) => r.t)).toEqual(['2026-12-07T02:10:00Z']);
    const history = store.historyForEstimate(null, { epochUs: EPOCH });
    expect(history[0].lines[0].points.length).toBe(1);
    expect(store.latestSampleByWindow({ epochUs: EPOCH }).get('a/acc-1\u0000Month')).toBe(63);
    store.close();
  });

  test('opening the upgraded database again is a no-op, and moving the epoch re-marks', () => {
    const dir = oldDatabase();
    const first = new Store(dir);
    first.setEpochStart(EPOCH);
    first.close();

    const again = new Store(dir);
    const noop = again.setEpochStart(EPOCH);
    expect(noop).toMatchObject({ moved: false, remark: 0, backfilled: 0 });
    expect(again.rowCount()).toBe(3);

    // a later epoch is a new game: both readings fall out of the era, none is lost
    const later = again.setEpochStart(parseTs('2026-12-08T00:00:00Z'));
    expect(later.moved).toBe(true);
    expect(again.epochAudit().usage_rows).toEqual({
      total: 3, epoch_1: 0, epoch_0: 3, unmarked: 0,
    });
    again.close();
  });
});
