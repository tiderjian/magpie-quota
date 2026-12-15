// Gate behaviour the real snapshot never exercises.
//
// The golden test proves the port agrees on the data we have; it cannot prove
// what happens at 3% remaining, or when the vendor's longest window has no
// history. Those states are built by mutating one account of the same snapshot,
// so the rows, windows and edges are still the real ones.
//
// The mutations also pin down *where* a number comes from: the headline is the
// interval method, while the card's `used`/`T/f` only cross-checks it. Editing
// the card's percentage alone therefore must not move the number — if it did,
// the headline would be coming from the wrong place.

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { estimate } from '../src/estimate.js';
import { mergeConfig } from '../src/config.js';
import { REPO, diffJson, loadSnapshot } from './helpers.js';

function clone(snap) {
  return JSON.parse(JSON.stringify(snap));
}

function monthFor(report, pin) {
  return report.monthly.find((m) => m.pin === pin);
}

function windowFor(report, pin, name) {
  return report.windows.find((w) => w.pin === pin && w.name === name);
}

describe('gates and window selection, on mutated real snapshots', () => {
  const base = loadSnapshot();
  const baseline = estimate(clone(base), mergeConfig());

  test('editing the card percentage alone does not move the headline (interval method is primary)', () => {
    const snap = clone(base);
    const q = snap.quotas.find((x) => x.pin === 'vendor-a/acc-1');
    q.windows.find((w) => w.name === '7 days').used = 97;
    const report = estimate(snap, mergeConfig());
    const before = monthFor(baseline, 'vendor-a/acc-1');
    const after = monthFor(report, 'vendor-a/acc-1');
    expect(after.status).toBe('ok');
    expect(after.quota_month).toBe(before.quota_month);
    expect(after.basis_window).toBe('7 days');
    // the card edit shows up only as a *consistency* conflict: the interval
    // number and the card's T/f now disagree, and the report says so instead of
    // averaging the two (D-14 renamed the check; it is no longer independent
    // evidence, which is why the headline does not move)
    expect(after.consistency.verdict).toBe('conflict');
    expect(after.consistency.role).toBe('consistency');
  });

  test('D-11: the longest declared window with no history is not_estimable, short windows never stand in', () => {
    const snap = clone(base);
    const h = snap.history.find((x) => x.pin === 'vendor-d/acc-1');
    h.lines = h.lines.filter((l) => l.name !== 'Month');
    const report = estimate(snap, mergeConfig());
    const m = monthFor(report, 'vendor-d/acc-1');
    expect(m.status).toBe('not_estimable');
    expect(m.quota_month).toBeNull();
    expect(m.reasons).toContain('primary_window_unusable');
    // Month stays the declared headline even though it failed …
    expect(m.declared_windows[0]).toBe('Month');
    // … and the 7-day window does have a number: it is just not allowed to be the month
    const seven = windowFor(report, 'vendor-d/acc-1', '7 days');
    expect(seven.status).toBe('ok');
    expect(seven.whole).toBeGreaterThan(0);
    expect(report.windows.find((w) => w.pin === 'vendor-d/acc-1' && w.name === 'Month').status)
      .toBe('history_gap');
  });

  test('a window under the 5% floor is not estimable and says so', () => {
    const snap = clone(base);
    const q = snap.quotas.find((x) => x.pin === 'vendor-a/acc-1');
    q.windows.find((w) => w.name === '7 days').used = 3.0;
    const h = snap.history.find((x) => x.pin === 'vendor-a/acc-1');
    const line = h.lines.find((l) => l.name === '7 days');
    for (const p of line.points) p.left = 3.0; // flat at 3% remaining
    const report = estimate(snap, mergeConfig());
    const m = monthFor(report, 'vendor-a/acc-1');
    const w = windowFor(report, 'vendor-a/acc-1', '7 days');
    expect(w.f).toBe(0.03);
    expect(w.f_source).toBe('quota_used');
    expect(w.reasons).toContain('f_below_floor');
    expect(w.status).toBe('f_below_floor');
    expect(w.whole).toBeNull();
    expect(m.status).toBe('not_estimable');
    expect(m.quota_month).toBeNull();
  });

  test('declared windows come from the card: drop Month and 7 days is legitimately the longest', () => {
    const snap = clone(base);
    const q = snap.quotas.find((x) => x.pin === 'vendor-d/acc-1');
    q.windows = q.windows.filter((w) => w.name !== 'Month');
    const report = estimate(snap, mergeConfig());
    const m = monthFor(report, 'vendor-d/acc-1');
    expect(m.status).toBe('ok');
    expect(m.basis_window).toBe('7 days');
    expect(m.normalisation_assumed).toBe(true);
    expect(m.reference_only).toBe(true);
    expect(m.confidence).toBe('assumed_normalisation');
    expect(m.reasons).toContain('only_7_days');
    expect(m.source_mult).toBe(5);
    expect(m.declared_windows).toEqual(['7 days', '5 hours']);
  });

  test('a mutation is local: every other account keeps its baseline number', () => {
    const snap = clone(base);
    snap.quotas.find((x) => x.pin === 'vendor-a/acc-1').windows
      .find((w) => w.name === '7 days').used = 3.0;
    const report = estimate(snap, mergeConfig());
    for (const m of report.monthly) {
      if (m.pin === 'vendor-a/acc-1') continue;
      const b = monthFor(baseline, m.pin);
      expect(m.status).toBe(b.status);
      expect(m.quota_month).toBe(b.quota_month);
      expect(m.reasons).toEqual(b.reasons);
    }
  });

  test('an incomplete snapshot suppresses every number (no estimate without reconciliation)', () => {
    const snap = clone(base);
    snap.rows.pop(); // one row short of the 83082 the pull reported
    const report = estimate(snap, mergeConfig());
    expect(report.meta.snapshot_complete).toBe(false);
    for (const m of report.monthly) {
      expect(m.quota_month).toBeNull();
      expect(m.status).toBe('not_estimable');
    }
    expect(report.diagnostics.some((d) => d.code === 'pagination_incomplete' && d.level === 'error'))
      .toBe(true);
  });
  test('reasoning_is_never_added_even_when_it_dominates', () => {
    // SPEC B-1. The gateway reports `reasoning` as its own token count although
    // it is already inside `out` (D-24), so adding it would double count. Made
    // harsh on purpose: every row's reasoning is set to 1000x the sum of its
    // real components, so a leak of even one row moves a number visibly.
    const snap = clone(base);
    let realSum = 0; let reasonSum = 0;
    for (const r of snap.rows) {
      if (!String(r.pin || '').startsWith('vendor-a')) continue;
      const comps = Number(r.in || 0) + Number(r.out || 0)
        + Number(r.cache_read || 0) + Number(r.cache_write || 0);
      realSum += comps;
      r.reasoning = 1000 * (comps + 1);
      reasonSum += r.reasoning;
    }
    expect(reasonSum).toBeGreaterThan(realSum);
    const report = estimate(snap, mergeConfig());
    const before = monthFor(baseline, 'vendor-a/acc-1');
    const after = monthFor(report, 'vendor-a/acc-1');
    const mix = after.basis_mix;
    // B-9's identity, on the real rows: the four components and nothing else
    expect(mix.in).toBe(before.basis_mix.in);
    expect(mix.out).toBe(before.basis_mix.out);
    expect(mix.cache_read).toBe(before.basis_mix.cache_read);
    expect(mix.cache_write).toBe(before.basis_mix.cache_write);
    expect(mix.total).toBe(mix.in + mix.out + mix.cache_read + mix.cache_write);
    expect(mix.total).toBe(before.basis_mix.total);
    expect(mix.total).toBeGreaterThan(0);
    expect(reasonSum).toBeGreaterThan(mix.total);
    // nothing moved anywhere else either: the report is byte-identical
    const hits = diffJson(baseline.monthly, report.monthly, '$.monthly', [], 0, 5);
    expect(hits).toEqual([]);
    expect(after.quota_month).toBe(before.quota_month);
    // and the reasoning total appears nowhere in the numbers: the window's own
    // token count is the four components, and it is smaller than the reasoning
    // total by more than a thousand times
    expect(mix.total).toBeLessThan(reasonSum);
    expect(JSON.stringify(report.monthly)).not.toContain(String(reasonSum));
  });

  test('the sampler default label is diagnosed with the fix in the detail', () => {
    const snap = clone(base);
    snap.history.push({
      pin: 'vendor-a/native', provider: 'vendor-a', join: 'native', sampled_as: 'vendor-a/native',
      lines: [{ name: 'Month', points: [{ at: '2026-11-02T00:00:00Z', left: 2.0,
        start: '2026-11-01T00:00:00Z', resets_at: '2026-11-30T00:00:00Z',
        start_source: 'vendor_deduced' }] }],
    });
    const report = estimate(snap, mergeConfig());
    const diag = (report.diagnostics || [])
      .find((d) => d.code === 'history_series_unjoined_native_label');
    expect(diag).toBeTruthy();
    expect(diag.pin).toBe('vendor-a/native');
    expect(diag.level).toBe('warn');
    expect(diag.detail).toContain('--pin-map');
    // the series is not estimated: the numbers do not move (nothing is spliced in)
    const before = monthFor(baseline, 'vendor-a/acc-1');
    const after = monthFor(report, 'vendor-a/acc-1');
    expect(after.quota_month).toBe(before.quota_month);
  });

  test('an unknown pin gets its own code', () => {
    const snap = clone(base);
    snap.history.push({ pin: 'nowhere/acc-9', provider: 'nowhere', lines: [] });
    const report = estimate(snap, mergeConfig());
    expect((report.diagnostics || []).map((d) => d.code))
      .toContain('history_series_unjoined_pin_unknown');
  });
});

describe('A-3: `period_source` has no third value', () => {
  // CONTRACT §2.2 fixes the enum at `vendor_echoed` / `null`. v0.4.2 still had a
  // branch here for `client_filtered` — a value the Python prototype writes on a
  // forced keyset pull and this port never writes at all — which let a snapshot
  // carrying it skip the `rows_kept` check. D-35 #3 ruled the branch out (a value
  // no code produces is not a branch, it is noise), so a foreign value must now
  // be reconciled like any other instead of being waved through.
  function feedSnapshot(periodSource) {
    const snap = clone(loadSnapshot());
    const read = Math.trunc(snap.request.rows_unique_before_period ?? snap.rows.length);
    snap.request = {
      pagination: 'keyset',
      reconciled_by: 'feed',
      feed_end_reached: true,
      rows_unique_before_period: read,
      rows_kept: read - 1, // self-reported kept count disagrees with what arrived
      total_reported: read,
      period_source: periodSource,
    };
    return snap;
  }

  const codesOf = (snap) => (estimate(snap, mergeConfig()).diagnostics || [])
    .map((d) => d.code);

  test('a snapshot that claims the dead value is checked like any other', () => {
    expect(codesOf(feedSnapshot('client_filtered'))).toContain('pagination_counts_disagree');
  });

  test('the contracted values behave the same way (the check is the rule)', () => {
    for (const value of ['vendor_echoed', null]) {
      expect(codesOf(feedSnapshot(value))).toContain('pagination_counts_disagree');
    }
  });

  test('the source no longer mentions the dead value at all', () => {
    // the behavioural half above would pass even with the branch left in, so the
    // absence is asserted directly: one enum, one code path
    const src = readFileSync(join(REPO, 'src', 'estimate.js'), 'utf8');
    const code = src.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    expect(code).not.toContain('client_filtered');
  });
});

describe('F3: the deprecated alias is listed in the report', () => {
  test('request.rows_read_before_period maps to rows_unique_before_period', () => {
    const report = estimate(clone(loadSnapshot()), mergeConfig());
    expect(report.meta.deprecated_fields['request.rows_read_before_period'])
      .toContain('rows_unique_before_period');
  });
});
