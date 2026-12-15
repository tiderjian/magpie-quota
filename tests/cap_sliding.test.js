// v0.2.3 semantics that the real snapshot only half exercises.
//
// Two rulings are tested here, because both are cases where a wrong answer is
// invisible in a number and only shows up as a *false explanation*:
//
// * D-19 — is a window rolling? A fixed window sampled slower than 60s used to
//   be stamped rolling (the old tolerance was larger than the drift it judged),
//   which nulled its start and dropped the whole line.
// * D-20 — a reading that rises, or falls too far in one edge to be
//   consumption, is a scale change. Its tokens must not be entered, and flat
//   tokens waiting at the scale change must be discarded rather than repriced.
//
// The rules are checked on the estimator's side *and* on the sampler's side,
// because a disagreement between the two stamps the export wrong.

import { describe, expect, test } from 'bun:test';
import { estimate } from '../src/estimate.js';
import { mergeConfig } from '../src/config.js';
import { annotate, slidingLine, splitIntervals } from '../src/intervals.js';
import { isSliding } from '../src/sampler.js';
import { loadSnapshot } from './helpers.js';
import { parseTs } from '../src/time.js';
import { toText } from '../src/report.js';

const CFG = mergeConfig();
const T0 = Date.UTC(2026, 11, 1, 0, 0, 0) * 1000; // epoch µs
const SEC = 1e6;

function pt(atSec, left, resetsSec, startSec = null) {
  return {
    at: T0 + atSec * SEC, left,
    start: startSec === null ? null : T0 + startSec * SEC,
    resets: resetsSec === null ? null : T0 + resetsSec * SEC,
    start_source: null,
  };
}

function row(atSec, tokens, model = 'm') {
  return { status: 200, in: Math.trunc(tokens / 2), out: tokens - Math.trunc(tokens / 2), model,
    t: new Date((T0 + atSec * SEC) / 1000).toISOString() };
}

/** Estimator and sampler must give the same answer on the same readings. */
function bothAgree(points, lengthSeconds) {
  const a = slidingLine(points, CFG);
  const b = isSliding(points.map((p) => ({ at: p.at, resets: p.resets })), lengthSeconds);
  return [a, b];
}

describe('D-19: the rolling-window rule (estimator and sampler are one rule)', () => {
  test('a fixed window sampled every 45s is NOT rolling (the old 60s floor said it was)', () => {
    const reset = T0 + 7 * 86400 * SEC;
    const points = [0, 45, 90, 135, 180, 225, 270].map((s) => pt(s, 90 - s / 45, reset / SEC));
    const [est, sampler] = bothAgree(points, 7 * 86400);
    expect(est).toBe(false);
    expect(sampler).toBe(false);
  });

  test('a rolling window (the reset moves with the clock) IS rolling', () => {
    const points = [0, 45, 90, 135].map((s) => pt(s, 90, 7 * 86400 + s));
    const [est, sampler] = bothAgree(points, 7 * 86400);
    expect(est).toBe(true);
    expect(sampler).toBe(true);
  });

  test('a fixed window sampled across an instance boundary is NOT rolling', () => {
    // first-vs-last over one boundary looks exactly like a roll: reset jumps a
    // whole window while the clock moved two hours
    const points = [
      pt(0, 95, 7200), pt(3600, 90, 7200),
      pt(7200, 85, 14400), pt(10800, 80, 14400),
    ];
    const [est, sampler] = bothAgree(points, 7 * 86400);
    expect(est).toBe(false);
    expect(sampler).toBe(false);
  });

  test('the tolerance never reaches half the drift it judges', () => {
    // drift 4s, reset moved 3s: |3-4| = 1s <= min(max(5, 1%*len), drift/2=2)
    const points = [pt(0, 90, 1000), pt(4, 89, 1003)];
    expect(slidingLine(points, CFG)).toBe(true); // 1s <= 2s drift/2 cap
    const far = [pt(0, 90, 1000), pt(4, 89, 1100)];
    expect(slidingLine(far, CFG)).toBe(false);
  });

  test('one dated reading is an honest "unknown" on the sampler side', () => {
    expect(isSliding([{ at: T0, resets: T0 }], 7 * 86400)).toBeNull();
  });
});

describe('D-20: a reading that moves against consumption is a scale change', () => {
  test('a rise is cap_rise: counted, marked, its tokens not entered', () => {
    const points = [pt(0, 90, 5000), pt(60, 89, 5000), pt(120, 94, 5000)];
    const series = splitIntervals(points, CFG);
    expect(series.dropped.cap_rise).toBe(1);
    expect(series.cap_changed).toEqual({ rise: 1, cut: 0 });
    const rise = series.intervals.find((iv) => iv.cap_changed === 'rise');
    expect(rise.delta).toBe(0);
    expect(rise.cap_delta).toBe(0.05);
    const rows = [row(30, 1000), row(90, 1000), row(150, 4000)];
    const ann = annotate(series.intervals, rows, rows.map((r) => parseTs(r.t)), null, null, CFG);
    // only the ordinary edge is entered; the rising edge keeps its tokens out
    expect(ann.dropped.cap_rise).toBe(1);
    expect(ann.cap_events.length).toBe(1);
    expect(ann.cap_events[0].direction).toBe('rise');
    // the rising edge is (60s, 120s]: only that edge's tokens stay out
    expect(ann.cap_events[0].tokens_not_entered).toBe(1000);
    expect(ann.intervals.length).toBe(1);
  });

  test('a big fall is only a cap change when the tokens say so', () => {
    // ordinary steps 0.01; one step of 0.50 (>25 points, >4x the median step)
    const points = [
      pt(0, 90, 5000), pt(60, 89, 5000), pt(120, 88, 5000), pt(180, 38, 5000),
    ];
    const series = splitIntervals(points, CFG);
    expect(series.cap_suspects).toBe(1);
    const sus = series.intervals.find((iv) => iv.cap_suspect);
    expect(sus.delta).toBe(0.5);
    // tokens on the suspicious edge are ordinary for the instance => the rate
    // collapses => a lowered cap, not consumption
    const rows = [row(30, 1000), row(90, 1000), row(150, 1000)];
    const ann = annotate(series.intervals, rows, rows.map((r) => parseTs(r.t)), null, null, CFG);
    expect(ann.dropped.cap_cut).toBe(1);
    expect(ann.cap_suspect_cleared).toBe(0);
    expect(ann.cap_events[0].direction).toBe('cut');
  });

  test('a heavy burst is kept as consumption and the check is recorded', () => {
    const points = [
      pt(0, 90, 5000), pt(60, 89, 5000), pt(120, 88, 5000), pt(180, 38, 5000),
    ];
    const series = splitIntervals(points, CFG);
    // the burst's implied rate is ordinary for the instance (big drop, big
    // tokens) => the tokens veto the cap guess
    const rows = [row(30, 50), row(90, 50), row(150, 5000)];
    const ann = annotate(series.intervals, rows, rows.map((r) => parseTs(r.t)), null, null, CFG);
    expect(ann.dropped.cap_cut).toBe(0);
    expect(ann.cap_suspect_cleared).toBe(1);
    expect(ann.cap_events.length).toBe(0);
    expect(ann.intervals.length).toBe(3);
  });

  test('flat tokens waiting at the scale change are discarded, not repriced', () => {
    const points = [
      pt(0, 90, 5000), pt(60, 90, 5000), // flat edge carrying tokens
      pt(120, 95, 5000), // the cap moved up
      pt(180, 94, 5000),
    ];
    const series = splitIntervals(points, CFG);
    const rows = [row(30, 240000), row(90, 240000), row(150, 240000)];
    const ann = annotate(series.intervals, rows, rows.map((r) => parseTs(r.t)), null, null, CFG);
    expect(ann.dropped.cap_rise).toBe(1);
    expect(ann.cap_events[0].flat_tokens_discarded).toBe(240000);
    expect(ann.flat_tokens_carried).toBe(0);
    // the following ordinary move is priced on its own tokens only
    expect(ann.intervals[0].tokens).toBe(240000);
  });
});

describe('the report carries the new evidence, not just the new words', () => {
  const base = loadSnapshot();

  test('schema /3 names the fields it renamed and no longer emits the old ones', () => {
    const report = estimate(base, mergeConfig());
    expect(report.meta.report_schema).toBe('magpie-quota.report/4');
    expect(Object.keys(report.meta.deprecated_fields)).toContain('models[].monthly_interval');
    // D-24: `reasoning` is inside `out`, so `tokens_all` was a double count
    expect(Object.keys(report.meta.deprecated_fields)).toContain('windows[].tokens_all');
    expect(Object.keys(report.meta.deprecated_fields)).toContain('models[].tokens_all');
    for (const w of report.windows) {
      expect(w.tokens_all).toBeUndefined();
      expect('tokens_total' in w).toBe(true);
    }
    for (const m of report.models) {
      expect(m.monthly_interval).toBeUndefined();
      expect(m.cross_check).toBeUndefined();
      expect('monthly_share_low' in m).toBe(true);
      expect('four_way' in m).toBe(true);
    }
    for (const m of report.monthly) {
      expect('confidence_kind' in m).toBe(true);
      expect('conflict_sources' in m).toBe(true);
    }
  });

  test('cap_changed is shown where the reading moved against consumption', () => {
    // mutate vendor-a's 7-day line: make the last-but-one reading *higher* than the
    // last one, so the final edge is a rise inside the current instance
    const snap = JSON.parse(JSON.stringify(base));
    const line = snap.history.find((x) => x.pin === 'vendor-a/acc-1')
      .lines.find((l) => l.name === '7 days');
    const last = line.points[line.points.length - 1];
    const prev = line.points[line.points.length - 2];
    prev.left = Math.min(100, last.left + 5);
    const report = estimate(snap, mergeConfig());
    const w = report.windows.find((x) => x.pin === 'vendor-a/acc-1' && x.name === '7 days');
    // the counters are line-wide; the number is scoped to the current instance,
    // so a rise on an older instance is reported as evidence and in words, and
    // never silently mixed into this instance's delta (D-20)
    expect(w.interval.dropped.cap_rise).toBeGreaterThan(0);
    const text = toText(report);
    expect(text).toContain('elsewhere in this line: cap_rise');
    expect(text).toContain('none inside this instance');
    const m = report.monthly.find((x) => x.pin === 'vendor-a/acc-1');
    expect(Array.isArray(m.conflict_sources)).toBe(true);
  });

  test('completeness evidence names what the snapshot can prove (four tiers)', () => {
    const snap = JSON.parse(JSON.stringify(base));
    snap.request.total_reported = null;
    snap.request.reconciled_by = 'feed';
    snap.request.feed_end_reached = true;
    snap.request.rows_unique_before_period = 83082;
    delete snap.request.period_coverage;
    delete snap.request.completeness_evidence;
    let report = estimate(snap, mergeConfig());
    let diag = report.diagnostics.find((d) => d.code === 'pagination_unverified');
    expect(diag.detail).toContain('completeness rests on cursor_only');

    snap.request.completeness_evidence = 'cursor_only_coverage_short';
    snap.request.period_coverage = { covered_fraction: 0.34 };
    snap.request.coverage_short = true;
    report = estimate(snap, mergeConfig());
    diag = report.diagnostics.find((d) => d.code === 'pagination_unverified');
    expect(diag.detail).toContain('cursor_only_coverage_short');
    expect(diag.detail).toContain('34%');
    expect(diag.detail).toContain('SHORT');
    // degraded, not refused: the snapshot still estimates, and says so
    expect(report.meta.snapshot_complete).toBe(true);
  });
});

describe('F5: the sampling rule reads the same config as the estimator', () => {
  // five pairs at a 40s rhythm, four of which move exactly with the clock:
  // 4/5 = 0.80 passes the default `sliding_close_fraction`, and fails 1.0.
  const t0 = Date.UTC(2026, 11, 6, 3, 30, 0) * 1000;
  const recs = [
    [0, 0], [40, 40], [80, 40], [120, 80], [160, 120], [200, 160],
  ].map(([dtSec, movedSec]) => ({
    at: t0 + dtSec * 1e6,
    resets: t0 + (5 * 3600 + movedSec) * 1e6,
  }));

  test('the default config calls it rolling', () => {
    expect(isSliding(recs, 5 * 3600, mergeConfig())).toBe(true);
  });

  test('an overridden threshold moves the sampler too, not only the estimator', () => {
    const cfg = mergeConfig({ sliding_close_fraction: 1.0 });
    expect(isSliding(recs, 5 * 3600, cfg)).toBe(false);
    // and the estimator, given the same object, agrees
    const pts = recs.map((p) => ({
      at: p.at, resets: p.resets, left: 100, start: null, start_source: null,
    }));
    expect(slidingLine(pts, mergeConfig())).toBe(true);
    expect(slidingLine(pts, cfg)).toBe(false);
  });
});
