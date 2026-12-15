// Formatting and time arithmetic, against values CPython produced.
//
// These are not cosmetic: `f"{x:.2f}M"` is what the page shows, and
// `round(x, 6)` decides a gate comparison. Each expected value below was
// printed by python3 (see tools/golden.sh), so a change here is a change
// against Python, not against taste.

import { describe, expect, test } from 'bun:test';
import {
  pyRound, pyFixed, pyG, pyPercent, humanTokens, median, cmpStrings,
  parseTs, fmtTs, fmtTsSeconds, spanSeconds, addSeconds, ceilMinute, floorMinute,
  fmtMinute, fmtMinuteAt, parseOffsetText, tzLabel, offsetFromTs, usFromParts,
} from '../src/time.js';

describe('exact decimal rounding (CPython round(), half to even on the binary value)', () => {
  test('round(x, n)', () => {
    expect(pyRound(2.675, 2)).toBe(2.67); // 2.675 is 2.67499999999999982
    expect(pyRound(0.125, 2)).toBe(0.12); // exact tie -> even
    expect(pyRound(0.375, 2)).toBe(0.38);
    expect(pyRound(-2.675, 2)).toBe(-2.67);
    expect(pyRound(2.5)).toBe(2);
    expect(pyRound(3.5)).toBe(4);
    expect(Object.is(pyRound(-0.5), -0)).toBe(true);
    expect(pyRound(null, 2)).toBeNull();
  });

  test('f-strings keep every digit the double really has', () => {
    expect(pyFixed(169_714_861.4583335, 6)).toBe('169714861.458333');
    expect(pyFixed(2.675, 2)).toBe('2.67');
    expect(pyFixed(-0, 1)).toBe('-0.0');
    expect(pyFixed(1e21, 2)).toBe('1000000000000000000000.00');
    expect(pyFixed(0.5, 0)).toBe('0');
  });

  test('%g switches to exponent form at 1e-5 and 1e6', () => {
    expect(pyG(5)).toBe('5');
    expect(pyG(0.005)).toBe('0.005');
    expect(pyG(30 / 7)).toBe('4.28571');
    expect(pyG(1e-6)).toBe('1e-06');
    expect(pyG(123456789)).toBe('1.23457e+08');
    expect(pyG(9.9999999)).toBe('10');
    expect(pyG(0.0001234)).toBe('0.0001234');
    expect(pyG(10_189_151.16279)).toBe('1.01892e+07');
    expect(pyG(1.23456789e-5)).toBe('1.23457e-05');
  });

  test('percent and token formatting', () => {
    expect(pyPercent(0.02, 0)).toBe('2%');
    expect(pyPercent(0.949849, 2)).toBe('94.98%');
    expect(humanTokens(169_714_861.458333)).toBe('169.71M');
    expect(humanTokens(83082)).toBe('83.08K'); // python: f"{83082/1e3:.2f}K"
    expect(humanTokens(999)).toBe('999');
    expect(humanTokens(1.5e9)).toBe('1.50B');
    expect(humanTokens(null)).toBe('?');
  });

  test('median is the mean of the middles for an even count', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([1, 2])).toBe(1.5);
    expect(median([])).toBeNull();
  });

  test('string order is by code point, not UTF-16 unit', () => {
    // U+FF01 (！) is above U+1F600 (😀) by code point but below it by UTF-16 unit
    expect(cmpStrings('a！', 'a😀')).toBe(-1);
    expect(['b', 'A', 'a'].sort(cmpStrings)).toEqual(['A', 'a', 'b']);
  });
});

describe('timestamps', () => {
  test('parse: RFC3339, offsets, nanoseconds, date only, minute only', () => {
    expect(parseTs('2026-12-06T02:30:32.072466Z')).toBe(1796524232072466);
    expect(parseTs('2026-12-06T02:30:32+00:00')).toBe(1796524232000000);
    expect(parseTs('2026-12-06T10:30:32+08:00')).toBe(1796524232000000);
    expect(parseTs('2026-12-06')).toBe(1796515200000000);
    expect(parseTs('2026-12-06T02:30')).toBe(1796524200000000);
    expect(parseTs('2026-12-06T02:30:32.072466789Z')).toBe(1796524232072466); // ns truncated
    expect(parseTs('2026-12-06t02:30:32z')).toBe(1796524232000000);
    expect(parseTs(' 2026-12-06T02:30:32Z ')).toBe(1796524232000000);
  });

  test('parse: junk and impossible values are null, not NaN', () => {
    expect(parseTs('nope')).toBeNull();
    expect(parseTs('2026-13-01')).toBeNull();
    expect(parseTs('')).toBeNull();
    expect(parseTs(null)).toBeNull();
    expect(parseTs(1796524232000000)).toBeNull();
  });

  test('format: microseconds and whole seconds round-trip', () => {
    expect(fmtTs(1796524232072466)).toBe('2026-12-06T02:30:32.072466Z');
    expect(fmtTsSeconds(1796524232072466)).toBe('2026-12-06T02:30:32Z');
    expect(fmtTs(parseTs('2026-12-06T02:30:32.072466Z'))).toBe('2026-12-06T02:30:32.072466Z');
    expect(fmtTs(null)).toBeNull();
  });

  test('deltas use timedelta.total_seconds() arithmetic (days + sec + us*1e-6)', () => {
    const a = 1796524232072466;
    expect(spanSeconds(a, a + 7 * 86400_000000)).toBe(604800);
    expect(spanSeconds(a, a + 1_500_000)).toBe(1.5);
    expect(addSeconds(a, 5)).toBe(a + 5_000_000);
  });

  test('minute rounding is floor/ceil with no drift', () => {
    const t = 1796524232072466;
    expect(floorMinute(t)).toBe(1796524200000000);
    expect(ceilMinute(t)).toBe(1796524260000000);
    expect(ceilMinute(1796524200000000)).toBe(1796524200000000);
  });
});

describe('the gateway zone (T1: a `period` end carries no offset)', () => {
  test('offsets parse in every spelling the proto accepts', () => {
    expect(parseOffsetText('+08:00')).toBe(28800);
    expect(parseOffsetText('+0800')).toBe(28800);
    expect(parseOffsetText('-05:30')).toBe(-19800);
    expect(parseOffsetText('Z')).toBe(0);
    expect(parseOffsetText('UTC')).toBe(0);
    expect(parseOffsetText(28800)).toBe(28800);
    expect(parseOffsetText('')).toBeNull();
    expect(parseOffsetText('+8')).toBeNull();
    expect(parseOffsetText('+25:00')).toBeNull();
    expect(parseOffsetText(null)).toBeNull();
  });

  test('the label matches str(datetime.timezone(...)) in CPython', () => {
    expect(tzLabel(0)).toBe('UTC');
    expect(tzLabel(28800)).toBe('UTC+08:00');
    expect(tzLabel(-19800)).toBe('UTC-05:30');
    expect(tzLabel(7200)).toBe('UTC+02:00');
  });

  test('a timestamp says its own offset, or nothing', () => {
    expect(offsetFromTs('2026-12-06T10:20:00+08:00')).toBe(28800);
    expect(offsetFromTs('2026-12-06T02:20:00Z')).toBe(0);
    expect(offsetFromTs('2026-12-06T02:20:00-0530')).toBe(-19800);
    expect(offsetFromTs('2026-12-06T10:20')).toBeNull();
    expect(offsetFromTs('')).toBeNull();
  });

  test('a period end is written on the zone wall clock, minute precision', () => {
    const us = usFromParts(2026, 11, 12, 10, 22);   // 2026-11-12T10:22Z
    expect(fmtMinuteAt(us, 28800)).toBe('2026-11-12T18:22');
    expect(fmtMinuteAt(us, 0)).toBe('2026-11-12T10:22');
    expect(fmtMinuteAt(us, 28800)).toBe(fmtMinute(us + 28800 * 1e6));
    // the real pull's period, reproduced from its UTC range
    const from = usFromParts(2026, 11, 12, 10, 23);
    expect(fmtMinuteAt(from - 60 * 1e6, 28800)).toBe('2026-11-12T18:22');
    const to = usFromParts(2026, 12, 6, 2, 30);
    expect(fmtMinuteAt(to, 28800)).toBe('2026-12-06T10:30');
  });
});
