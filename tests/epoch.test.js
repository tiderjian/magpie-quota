// SPEC A-11 / ADR-0002 §4.32 D-49 — the data epoch, in units.
//
// The ruling: estimate only from what the sustained-live release saw after it
// went live. Everything older stays in the database (marked `epoch = 0`, never
// deleted) and is not part of any batch — not the interval segments, not the
// sensitivity tiers, not the instance series, not the stability split.
//
// This file is the *unit* half: parsing and refusing `dataSince`, the snapshot
// filter, the era column in the store, and the readiness gate. The half that
// runs a real store, a real service and a real page is `epoch_window.test.js`.
//
// Every guard here has a negative control in the delivery report (D-38): the
// patch that breaks it is named, and the test fails when it is applied. A guard
// nobody has watched fail is a guard nobody knows is there.

import { describe, expect, test, afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_DATA_SINCE, EPOCH_GATE, DataSinceError, applyEpochGate, dataSinceText,
  epochStartBlock, filterSnapshot, parseDataSince, progressOf,
} from '../src/epoch.js';
import { Store } from '../src/store.js';
import { parseTs } from '../src/time.js';

const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(tag = 'epoch') {
  const d = mkdtempSync(join(tmpdir(), `magpie-quota-${tag}-`));
  dirs.push(d);
  return d;
}

const EPOCH = '2026-12-07T01:42:21Z';
const EPOCH_US = parseTs(EPOCH);

describe('A-11: `dataSince` is an instant, or it is refused', () => {
  test('the default is the moment 0.5.1 went live, and it is a date not a knob', () => {
    // D-49 #2: a "now minus N days" default would slide forward on every restart
    // and quietly drop the data being accumulated — so the value is a literal.
    expect(DEFAULT_DATA_SINCE).toBe('2026-12-07T01:42:21Z');
    expect(parseDataSince(null)).toBe(parseTs('2026-12-07T01:42:21Z'));
    expect(parseDataSince(undefined)).toBe(parseTs('2026-12-07T01:42:21Z'));
    expect(parseDataSince(EPOCH)).toBe(EPOCH_US);
    // microseconds are accepted and kept
    expect(parseDataSince('2026-12-07T01:42:21.250000Z')).toBe(EPOCH_US + 250_000);
  });

  test('every unreadable value is refused by name — never replaced by the default', () => {
    const bad = [
      '', '   ', 'default', '2026-12-07', '2026-12-07T01:42', '2026-12-07 01:42:21',
      '2026-12-07T01:42:21', '2026-12-07T01:42:21+08:00', '2026-12-07t01:42:21z',
      '2026-13-07T01:42:21Z', '2026-12-32T01:42:21Z', 'yesterday', 0, 5, true, {},
    ];
    for (const value of bad) {
      let error = null;
      try {
        parseDataSince(value);
      } catch (e) {
        error = e;
      }
      expect({ value, refused: Boolean(error) }).toEqual({ value, refused: true });
      expect(error instanceof DataSinceError).toBe(true);
      // the message is the fix: it names the shape and says why silence is worse
      expect(String(error.message)).toContain('ISO-8601 UTC');
    }
    // a wall-clock stamp without a zone is the specific mistake T1 fixed for the
    // usage period; the message has to say so rather than just "invalid"
    expect(() => parseDataSince('2026-12-07T01:42:21')).toThrow(/trailing Z/);
  });

  test('the echo is the canonical instant, whole seconds where it can be', () => {
    expect(dataSinceText(EPOCH_US)).toBe('2026-12-07T01:42:21Z');
    expect(dataSinceText(EPOCH_US + 1)).toBe('2026-12-07T01:42:21.000001Z');
    expect(dataSinceText(null)).toBe(null);
  });

  test('age is signed: a future epoch has not started', () => {
    const past = epochStartBlock(EPOCH_US, EPOCH_US + 95 * 60 * 1e6);
    expect(past.start).toBe('2026-12-07T01:42:21Z');
    expect(past.age_seconds).toBe(5700);
    const future = epochStartBlock(EPOCH_US, EPOCH_US - 600 * 1e6);
    // not clamped to 0: "not started" and "just started" are different states
    expect(future.age_seconds).toBe(-600);
  });
});

describe('A-11: the snapshot filter', () => {
  const snapshot = {
    schema: 'magpie-quota.snapshot/1',
    collected_at: '2026-12-07T03:00:00.000000Z',
    request: { range: { from: 'x', to: 'y' }, total_reported: 3 },
    accounts: [{ pin: 'a/acc-1' }],
    quotas: [
      { pin: 'a/acc-1', read_at: '2026-12-07T02:59:00.000000Z', windows: [] },
      { pin: 'b/acc-1', read_at: '2026-12-06T23:00:00.000000Z', windows: [] },
      { pin: 'c/acc-1', read_at: null, windows: [] },
    ],
    history: [
      {
        pin: 'a/acc-1',
        lines: [
          {
            name: 'Month',
            points: [
              { at: '2026-12-06T20:00:00.000000Z', left: 40 },
              { at: '2026-12-07T02:00:00.000000Z', left: 39 },
              { at: '2026-12-07T02:30:00.000000Z', left: 38 },
            ],
          },
          // a window whose every point is pre-epoch: it has no evidence in this
          // era, so the line goes away rather than becoming a line of zeros
          { name: '5 hours', points: [{ at: '2026-12-06T19:00:00.000000Z', left: 5 }] },
        ],
      },
    ],
    rows: [
      { t: '2026-12-06T20:00:00Z', pin: 'a/acc-1' },
      { t: '2026-12-07T02:00:00Z', pin: 'a/acc-1' },
      { t: 'not a timestamp', pin: 'a/acc-1' },
    ],
  };

  test('old rows, old readings and old cards are left out — and counted', () => {
    const { snapshot: out, audit } = filterSnapshot(structuredClone(snapshot), { startUs: EPOCH_US });
    expect(out.rows.map((r) => r.t)).toEqual(['2026-12-07T02:00:00Z']);
    expect(audit.rows_before).toBe(3);
    expect(audit.rows_after).toBe(1);
    expect(audit.rows_undated).toBe(1);
    expect(audit.points_before).toBe(4);
    expect(audit.points_after).toBe(2);
    const lines = out.history[0].lines;
    expect(lines.map((l) => l.name)).toEqual(['Month']);
    expect(lines[0].points.map((p) => p.at)).toEqual([
      '2026-12-07T02:00:00.000000Z', '2026-12-07T02:30:00.000000Z',
    ]);
    // an undated card cannot be placed in either era and is kept (the estimator
    // already treats a missing read_at as "as of the snapshot")
    expect(out.quotas.map((c) => c.pin)).toEqual(['a/acc-1', 'c/acc-1']);
    expect(audit.cards_dropped).toEqual(['b/acc-1']);
    // the tally travels with the snapshot, not only in a log line
    expect(out.request.epoch).toMatchObject({ start: EPOCH, rows_before: 3, rows_after: 1 });
    expect(out.request.total_reported).toBe(3); // never rewritten: see the refusal note
  });

  test('the input snapshot is not mutated (a cache may hold the same object)', () => {
    const before = JSON.parse(JSON.stringify(snapshot));
    filterSnapshot(snapshot, { startUs: EPOCH_US });
    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(before);
  });

  test('an epoch at the beginning of time changes nothing that has a time', () => {
    const longBefore = parseTs('2000-01-01T00:00:00Z');
    const { snapshot: out, audit } = filterSnapshot(structuredClone(snapshot), { startUs: longBefore });
    // every dated row and reading survives; only the undatable one is set aside
    // (it belongs to no era, so it cannot be placed in this one)
    expect(out.rows.length).toBe(2);
    expect(audit.rows_after).toBe(2);
    expect(audit.rows_undated).toBe(1);
    expect(audit.points_after).toBe(audit.points_before);
    expect(audit.cards_dropped).toEqual([]);
    expect(out.history[0].lines.length).toBe(2);
  });
});

describe('A-11: the era column in the store', () => {
  test('rows and readings get their marker, and nothing is deleted', () => {
    const store = new Store(tempDir('epoch-store'));
    // rows written *before* the epoch is known: unmarked, the honest state
    store.upsertRows([
      { id: 'old', t: '2026-12-06T10:00:00Z', t_us: parseTs('2026-12-06T10:00:00Z'), pin: 'a/acc-1' },
    ]);
    store.addSamples([{
      pin: 'a/acc-1', window: 'Month', at_us: parseTs('2026-12-06T10:00:00Z'),
      left: 10, resends: null, resets_us: null, start_us: null, percent: 90, source: 'poll',
    }]);
    expect(store.epochAudit().usage_rows.unmarked).toBe(1);
    expect(store.epochAudit().quota_samples.unmarked).toBe(1);

    const marked = store.setEpochStart(EPOCH_US);
    expect(marked.backfilled).toBe(2);
    const audit = store.epochAudit();
    expect(audit.usage_rows).toEqual({ total: 1, epoch_1: 0, epoch_0: 1, unmarked: 0 });
    expect(audit.quota_samples).toEqual({ total: 1, epoch_1: 0, epoch_0: 1, unmarked: 0 });
    // the old row is still there — that is the difference between "not used" and
    // "never existed"
    expect(store.rowCount()).toBe(1);

    // and a new row carries its era from the write
    store.upsertRows([
      { id: 'new', t: '2026-12-07T02:00:00Z', t_us: parseTs('2026-12-07T02:00:00Z'), pin: 'a/acc-1' },
    ]);
    store.addSamples([{
      pin: 'a/acc-1', window: 'Month', at_us: parseTs('2026-12-07T02:00:00Z'),
      left: 9, resets_us: null, start_us: null, percent: 91, source: 'live',
    }]);
    const after = store.epochAudit();
    expect(after.usage_rows).toEqual({ total: 2, epoch_1: 1, epoch_0: 1, unmarked: 0 });
    expect(after.quota_samples).toEqual({ total: 2, epoch_1: 1, epoch_0: 1, unmarked: 0 });

    // re-opening with the same epoch re-marks nothing (idempotent)
    expect(store.setEpochStart(EPOCH_US).remark).toBe(0);
    store.close();

    const again = new Store(store.dir);
    const reopened = again.setEpochStart(EPOCH_US);
    expect(reopened.moved).toBe(false);
    expect(reopened.remark).toBe(0);
    again.close();
  });

  test('moving the epoch re-marks every row and keeps them all', () => {
    const store = new Store(tempDir('epoch-move'));
    store.setEpochStart(EPOCH_US);
    store.upsertRows([
      { id: 'a', t: '2026-12-06T10:00:00Z', t_us: parseTs('2026-12-06T10:00:00Z'), pin: 'a/acc-1' },
      { id: 'b', t: '2026-12-07T02:00:00Z', t_us: parseTs('2026-12-07T02:00:00Z'), pin: 'a/acc-1' },
    ]);
    expect(store.epochAudit().usage_rows).toEqual({ total: 2, epoch_1: 1, epoch_0: 1, unmarked: 0 });
    // a new epoch is a new game: both rows are re-marked, neither is dropped
    store.setEpochStart(parseTs('2026-12-08T00:00:00Z'));
    expect(store.epochAudit().usage_rows).toEqual({ total: 2, epoch_1: 0, epoch_0: 2, unmarked: 0 });
    expect(store.rowCount()).toBe(2);
    store.close();
  });

  test('the queries are era-bounded even when the caller passes a wider window', () => {
    const store = new Store(tempDir('epoch-query'));
    store.setEpochStart(EPOCH_US);
    store.upsertRows([
      { id: 'a', t: '2026-12-06T10:00:00Z', t_us: parseTs('2026-12-06T10:00:00Z'), pin: 'a/acc-1' },
      { id: 'b', t: '2026-12-07T02:00:00Z', t_us: parseTs('2026-12-07T02:00:00Z'), pin: 'a/acc-1' },
    ]);
    store.addSamples([
      { pin: 'a/acc-1', window: 'Month', at_us: parseTs('2026-12-06T10:00:00Z'), left: 10,
        resets_us: null, start_us: null, percent: 90, source: 'poll' },
      { pin: 'a/acc-1', window: 'Month', at_us: parseTs('2026-12-07T02:00:00Z'), left: 9,
        resets_us: null, start_us: null, percent: 91, source: 'live' },
    ]);
    const wide = { fromUs: parseTs('2026-12-01T00:00:00Z'), toUs: parseTs('2026-12-09T00:00:00Z') };
    expect(store.rowsForEstimate(wide).map((r) => r.t))
      .toEqual(['2026-12-07T02:00:00Z']);
    expect(store.rowsForEstimate({ ...wide, epochUs: EPOCH_US }).map((r) => r.t))
      .toEqual(['2026-12-07T02:00:00Z']);
    const points = store.historyForEstimate(null, { epochUs: EPOCH_US });
    expect(points[0].lines[0].points.map((p) => p.at)).toEqual([parseTs('2026-12-07T02:00:00Z')]);
    // the burst baseline is era-only too, or the first real step of the new era
    // would look like "the same as before"
    const latest = store.latestSampleByWindow({ epochUs: EPOCH_US });
    expect([...latest.entries()]).toEqual([['a/acc-1\u0000Month', 91]]);
    store.close();
  });
});

// --- the readiness gate -----------------------------------------------------

function reportWith(monthly, extra = {}) {
  return {
    meta: {
      report_schema: 'magpie-quota.report/4',
      counts: { accounts: monthly.length, accounts_estimable: 0, accounts_reference_only: 0 },
    },
    monthly,
    windows: [],
    models: [],
    diagnostics: [],
    ...extra,
  };
}

function entry(over = {}) {
  return {
    pin: 'a/acc-1',
    status: 'not_estimable',
    quota_month: null,
    quota_month_low: null,
    quota_month_high: null,
    reasons: ['sum_delta_low', 'too_few_intervals'],
    reference_only: true,
    confidence: 'none',
    method: 'interval',
    source_window: 'Month',
    interval: { n: 2, sum_delta: 0.02, sum_tokens: 1_000_000, usable: true },
    ...over,
  };
}

describe('A-11: below the gate there is no number', () => {
  test('D-57 lowered the gate to one interval and strictly positive ΣΔ', () => {
    expect(EPOCH_GATE).toEqual({ intervals: 1, points: 0 });
    // v1's 3/3 ruling is gone: a single 30-minute interval with movement now
    // clears the gate (the strict >0 is enforced in readyAt).
  });

  test('progress is read off the estimator own batch, in percentage points', () => {
    const p = progressOf(entry());
    expect(p).toEqual({ intervals: 2, points: 2.0, sum_tokens: 1_000_000 });
    expect(progressOf({ pin: 'x', interval: null })).toEqual({ intervals: 0, points: 0, sum_tokens: 0 });
  });

  test('a young epoch turns an unestimable account into "accumulating"', () => {
    const report = reportWith([entry()]);
    const out = applyEpochGate(report, { startUs: EPOCH_US, nowUs: EPOCH_US + 95 * 60 * 1e6 });
    expect(out.accumulating).toBe(1);
    const m = report.monthly[0];
    expect(m.status).toBe('accumulating');
    expect(m.quota_month).toBeNull();
    expect(m.reasons[0]).toBe('epoch_accumulating');
    expect(m.reference_only).toBe(true);
    expect(m.epoch).toEqual({
      start: EPOCH,
      age_seconds: 5700,
      intervals: 2,
      points: 2.0,
      // B-3 (v0.5.3): the interval basis is named, and the store's own era total
      // sits beside it — `null` here because this call has no store
      sum_tokens: 1_000_000,
      sum_tokens_basis: 'valid_intervals',
      // D-57: 2 intervals / 2 points clears the 1/0+ gate. The account still
      // holds no number (its estimator status was not_estimable), so it is
      // relabelled 积累中 and the aggregate's accounts_ready stays 0.
      ready: true,
    });
    // the aggregate block: a progress meter, and `ready` is the same rule.
    // `accounts`/`accounts_ready` say how many cards the meter stands for — the
    // aggregate is one account's pair, not a sum across accounts (30/3 is not a
    // meter anyone can read). F-1 (v0.5.4): only the accounts that can hold a
    // month number are counted, and `accounts_ready` is that subset which has a
    // number (the same expression as `counts.accounts_estimable`).
    expect(report.epoch).toEqual({
      start: EPOCH,
      age_seconds: 5700,
      intervals: 2,
      points: 2.0,
      sum_tokens: 1_000_000,
      sum_tokens_basis: 'valid_intervals',
      era_rows: null,
      era_tokens_total: null,
      era_tokens_io: null,
      era_tokens_basis: null,
      accounts: 1,
      accounts_ready: 0,
      accounts_accumulating: 1,
      accounts_refused: 0,
      ready: false,
    });
    expect(report.meta.counts.accounts_accumulating).toBe(1);
  });

  test('once the gate is met nothing is relabelled', () => {
    const report = reportWith([entry({
      status: 'ok', quota_month: 123, quota_month_low: 100, quota_month_high: 150,
      reasons: [],
      interval: { n: 5, sum_delta: 0.05, sum_tokens: 5_000_000, usable: true },
    })]);
    const out = applyEpochGate(report, { startUs: EPOCH_US, nowUs: EPOCH_US + 600e6 });
    expect(out.accumulating).toBe(0);
    expect(out.ready).toBe(1);
    expect(report.monthly[0].status).toBe('ok');
    expect(report.monthly[0].quota_month).toBe(123);
    expect(report.epoch.ready).toBe(true);
  });

  test('a number that slipped past the gate is withdrawn, with the model shares', () => {
    // The estimator's own gates make this unreachable today; the guard exists so
    // a later change to those gates cannot leak a number past the epoch gate.
    // D-57: the gate is 1/0+, so to be *below* it the batch must have zero valid
    // intervals (two intervals / two points now clear the gate).
    const report = reportWith([
      entry({ status: 'ok', quota_month: 999, quota_month_low: 900, quota_month_high: 1100,
        interval: { n: 0, sum_delta: 0, sum_tokens: 0, usable: false } }),
    ]);
    report.models = [{ pin: 'a/acc-1', monthly_share: 500, account_monthly_quota: 999 }];
    const out = applyEpochGate(report, { startUs: EPOCH_US, nowUs: EPOCH_US + 600e6 });
    expect(out.withdrawn).toEqual(['a/acc-1']);
    expect(report.monthly[0].status).toBe('accumulating');
    expect(report.monthly[0].quota_month).toBe(null);
    expect(report.monthly[0].quota_month_low).toBe(null);
    expect(report.models[0].monthly_share).toBe(null);
    expect(report.models[0].account_monthly_quota).toBe(null);
    expect(report.diagnostics.map((d) => d.code)).toContain('epoch_gate_withdrew_number');
  });

  test('a structural refusal is never dressed up as "accumulating"', () => {
    // credits-only: there will never be a month number, so promising one is worse
    // than refusing (D-49 #5's sentence is about waiting for data)
    const credits = entry({ reasons: ['amount_window'], interval: null });
    const noCard = entry({ pin: 'b/acc-1', reasons: ['no_quota_card'], interval: null });
    const sliding = entry({ pin: 'c/acc-1', reasons: ['sliding_window'], interval: null });
    const incomplete = entry({ pin: 'd/acc-1', reasons: ['snapshot_incomplete'], interval: null });
    const report = reportWith([credits, noCard, sliding, incomplete]);
    applyEpochGate(report, { startUs: EPOCH_US, nowUs: EPOCH_US + 600e6 });
    expect(report.monthly.map((m) => m.status))
      .toEqual(['not_estimable', 'not_estimable', 'not_estimable', 'not_estimable']);
    expect(report.monthly.map((m) => m.reasons[0]))
      .toEqual(['amount_window', 'no_quota_card', 'sliding_window', 'snapshot_incomplete']);
    // the block is still attached: the reason has a number behind it
    expect(report.monthly[0].epoch.ready).toBe(false);
  });

  test('an account whose card was dropped by the epoch is waiting, not impossible', () => {
    const report = reportWith([entry({ reasons: ['no_quota_card'], interval: null })]);
    applyEpochGate(report, {
      startUs: EPOCH_US, nowUs: EPOCH_US + 60e6, cardsDropped: ['a/acc-1'],
    });
    expect(report.monthly[0].status).toBe('accumulating');
    expect(report.monthly[0].quota_month).toBeNull();
  });

  test('D-52 #1: a pending certificate is one wording on all ten cards (QA Q-1)', () => {
    // the real board: eight cards waiting on the certificate, and two
    // (`vendor-d/acc-1|2`) refused only because a *non-empty but uncertified*
    // batch cannot tell era youth from a structural verdict. 0.5.5 rewrote
    // `snapshot_incomplete` in a local variable and wrote it back only on the
    // accumulating path, so those two said 「不可估 · 快照没有对账」 beside eight
    // that said 「积累中 · 纪元证书待更新」.
    const cards = [];
    for (let i = 0; i < 8; i += 1) {
      cards.push(entry({ pin: `ok-${i}/acc-1`,
        reasons: ['snapshot_incomplete', 'too_few_calls'] }));
    }
    cards.push(entry({ pin: 'vendor-d/acc-1',
      reasons: ['snapshot_incomplete', 'history_gap', 'coverage_short',
        'primary_window_unusable'] }));
    cards.push(entry({ pin: 'vendor-d/acc-2',
      reasons: ['snapshot_incomplete', 'history_gap', 'rate_unstable',
        'primary_window_unusable'] }));
    const report = reportWith(cards);
    applyEpochGate(report, {
      startUs: EPOCH_US, nowUs: EPOCH_US + 600e6, certificatePreEpoch: true,
    });
    // one wording: all ten are waiting, none is refused
    expect(report.monthly.map((m) => m.status)).toEqual(new Array(10).fill('accumulating'));
    expect(report.monthly.every((m) => m.reasons[0] === 'epoch_accumulating')).toBe(true);
    for (const m of report.monthly) {
      expect(m.reasons).not.toContain('snapshot_incomplete');
      expect(m.reasons).toContain('epoch_certificate_pending');
    }
    expect(report.epoch.accounts).toBe(10);
    expect(report.epoch.accounts_accumulating).toBe(10);
    expect(report.epoch.accounts_refused).toBe(0);
  });

  test('D-52 #1: a card-decidable refusal still refuses under a pending certificate', () => {
    // the rule the fix must not break (cardinal rule #2): an epoch cannot turn
    // "this account has no month window" into "wait a while" — only the reasons
    // the uncertified batch itself produced are provisional
    const report = reportWith([
      entry({ reasons: ['snapshot_incomplete', 'no_quota_card'], interval: null }),
      entry({ pin: 'b/acc-1', reasons: ['snapshot_incomplete', 'amount_window'], interval: null }),
    ]);
    applyEpochGate(report, {
      startUs: EPOCH_US, nowUs: EPOCH_US + 600e6, certificatePreEpoch: true,
    });
    expect(report.monthly.map((m) => m.status)).toEqual(['not_estimable', 'not_estimable']);
    expect(report.monthly.map((m) => m.reasons)).toEqual([
      expect.arrayContaining(['no_quota_card']),
      expect.arrayContaining(['amount_window']),
    ]);
    for (const m of report.monthly) expect(m.reasons).not.toContain('snapshot_incomplete');
    expect(report.epoch.accounts_refused).toBe(2);
  });
});
