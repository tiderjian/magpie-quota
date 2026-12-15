// v0.9.4 (SPEC 4bbe76b, A-19 ⑬ follow-up): the 合计行 must state the
// window→month factor in plain words so a reader who divides Token合计 by
// 额度变化合计 by hand does not come out N-times too small. The factor is read
// from the report field (v2 `multiplier`, v1 `source_mult`) — never hardcoded.

import { describe, expect, test } from 'bun:test';
import { renderV2Card, renderAccountCard } from '../src/render.js';
import { visible } from './helpers.js';

const OPTS = { tzOffsetMinutes: 480 };
const DETAIL = [{
  t0: '2026-12-08T00:00:00Z', t1: '2026-12-08T00:30:00Z',
  old_pct: 1, new_pct: 8, delta_pct: 7,
  model: 'k3.1-pro', tokens: 700_000, span_seconds: 1800,
}];

function v2Acc(overrides = {}) {
  return {
    pin: 'vendor-a/acc-1', window: '7 days', multiplier: 5,
    intervals: 1, sum_delta: 0.07, sum_tokens: 700_000, quota_month: 5_000_000_000,
    low_sample: true, status: 'ok', reasons: [], dropped: null,
    intervals_detail: DETAIL,
    models: [{ model: 'k3.1-pro', quota_month: 5_000_000_000,
      intervals: 1, share_pct: 100, withdrawn_for_exceeding_account: false }],
    ...overrides,
  };
}

function v1Card(overrides = {}) {
  const monthly = {
    pin: 'vendor-d/acc-1', status: 'ok', quota_month: 5_440_666_036,
    source_mult: 1, basis_window: 'Month', confidence: 'high', reference_only: false,
    reasons: [], interval: { sum_delta: 0.96, sum_tokens: 3_812_437_248 },
    intervals_detail: DETAIL,
    ...overrides,
  };
  return renderAccountCard(monthly, [], [],
    { pin: 'vendor-d/acc-1', provider: 'vendor-d', on: true },
    null, OPTS);
}

describe('v0.9.4 — 合计行 multiplier note (A-19 ⑬ follow-up)', () => {
  test('v2 card: factor comes from acc.multiplier and the window name', () => {
    const html = renderV2Card(v2Acc(), OPTS);
    const text = visible(html);
    expect(text).toContain('推算月额度 5,000,000,000');
    expect(text).toContain('（= 7 天额度 × 5）');
  });

  test('v2 card: a different report factor renders a different note (not hardcoded)', () => {
    const html = renderV2Card(v2Acc({ multiplier: 1, window: 'Month' }), OPTS);
    expect(html).toContain('（= 30 天额度 × 1）');
    expect(html).not.toContain('× 5');
  });

  test('v1 card: factor comes from monthly.source_mult / basis_window', () => {
    const html = v1Card();
    expect(visible(html)).toContain('推算月额度 5,440,666,036');
    expect(visible(html)).toContain('（= 30 天额度 × 1）');
  });

  test('v1 card: a 7-day factor of 5 is read from the report field', () => {
    const html = v1Card({ source_mult: 5, basis_window: '7 days' });
    expect(html).toContain('（= 7 天额度 × 5）');
  });

  test('no note when the report has no multiplier (never invent a factor)', () => {
    const html = renderV2Card(v2Acc({ multiplier: null }), OPTS);
    expect(visible(html)).toContain('推算月额度 5,000,000,000');
    expect(html).not.toMatch(/（= [^）]*额度 × [0-9.]+）/);
  });

  test('the note uses no A-19 forbidden jargon', () => {
    const html = renderV2Card(v2Acc(), OPTS);
    for (const w of ['ΣT', 'ΣΔ', '累计法', '倍数', '缓存', '直读']) {
      expect(html).not.toContain(w);
    }
  });
});
