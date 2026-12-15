// The token ladder, and what a rounded number is allowed to look like.
//
// Three rules this file exists to hold (v0.3.1):
//
//   1. the ladder is M=1e6 / B=1e9 / T=1e12, and the real accounts live in the
//      M and B rungs — 5,440,666,036 is `5.44B`, never `5.44T` (that would be
//      a thousand times the number);
//   2. two decimals may not carry a rung: 999,995,000 is `1.00B`, not
//      `1000.00M` — no rung prints `1000.00` while a bigger one exists;
//   3. the abbreviation never reorders a band. `low ≤ point ≤ high` has to
//      survive rounding, because a band whose ends cross is a wrong number on
//      screen even when the underlying three values are right.
//
// The exact integer behind the abbreviation lives in layer 3 (the card's
// 「技术细节」) and is asserted here too: `5,440,666,036` with its separators.

import { describe, expect, test } from 'bun:test';

import { humanTokens } from '../src/time.js';
import { bandText, groupedInt } from '../src/humanize.js';
import { renderReport } from '../src/render.js';
import { loadGolden, visible, withDetail } from './helpers.js';

const golden = loadGolden();
const OPS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-06T04:40:07Z') };

/** `5.44B` → 3_970_000_000, for checking that a band still reads in order. */
function parseHuman(text) {
  const m = /^(-?\d+(?:\.\d+)?)([TBMK])?$/.exec(String(text).trim());
  if (!m) throw new Error(`not a token abbreviation: ${text}`);
  const scale = { T: 1e12, B: 1e9, M: 1e6, K: 1e3 }[m[2]] || 1;
  return Number(m[1]) * scale;
}

/** One card, by pin — the same slicing the render tests use. */
function cardOf(html, pin) {
  const id = pin.replace(/[^a-zA-Z0-9_-]/g, '-');
  const marker = `<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct" id="acct-${id}"`;
  const start = html.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const next = html.indexOf('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct"', start + marker.length);
  return html.slice(start, next < 0 ? html.length : next);
}

/** Layer 1 + 2 of a card; layer 3 starts at the 「技术细节」 fold. */
function techLayer(card) {
  const i = card.indexOf('<details class="collapse collapse-arrow tech"');
  return i < 0 ? '' : card.slice(i);
}

function layers12(card) {
  const i = card.indexOf('<details class="collapse collapse-arrow tech"');
  return i < 0 ? card : card.slice(0, i);
}

describe('the token ladder', () => {
  test('the four accounts on this snapshot, at their own scale', () => {
    // the numbers the architect listed for v0.3.1 — 10^9 is a B, not a T
    expect(humanTokens(5_440_666_036)).toBe('5.44B');
    expect(humanTokens(3_544_833_383)).toBe('3.54B');
    expect(humanTokens(977_428_979)).toBe('977.43M');
    expect(humanTokens(670_031_226)).toBe('670.03M');
  });

  test('T is 1e12 and is reached only above a thousand billion', () => {
    expect(humanTokens(1_200_000_000_000)).toBe('1.20T');
    expect(humanTokens(999_995_000_000)).toBe('1.00T'); // the carry, at the B|T edge
    expect(humanTokens(999_994_999_999)).toBe('999.99B'); // the largest B
    expect(humanTokens(1e12)).toBe('1.00T');
    // no P rung: the top of the ladder says so instead of inventing a unit
    expect(humanTokens(1e15)).toBe('1000.00T');
  });

  test('a carry never prints 1000.00 of a rung that has a bigger one', () => {
    expect(humanTokens(999_995_000)).toBe('1.00B'); // not 1000.00M
    expect(humanTokens(999_994_999)).toBe('999.99M');
    expect(humanTokens(999_995)).toBe('1.00M'); // not 1000.00K
    expect(humanTokens(999_994)).toBe('999.99K');
    expect(humanTokens(999)).toBe('999'); // below a thousand: an integer, as before
    expect(humanTokens(0)).toBe('0');
    expect(humanTokens(-1_200_000_000_000)).toBe('-1.20T');
    expect(humanTokens(null)).toBe('?');
  });

  test('the rungs below B are unchanged from v0.3.0', () => {
    expect(humanTokens(169_714_861.458333)).toBe('169.71M');
    expect(humanTokens(83082)).toBe('83.08K');
    expect(humanTokens(1.5e9)).toBe('1.50B');
  });
});

describe('a band keeps its order after rounding', () => {
  // every value is a point where a rung starts, ends, carries, or collides with
  // its neighbour's label — the four ways a band can look wrong
  const edges = [
    1, 999, 1_000, 1_001, 999_994, 999_995, 999_996, 1_000_000,
    999_994_999, 999_995_000, 999_995_001, 1_000_000_000,
    999_994_999_999, 999_995_000_000, 999_995_000_001, 1_000_000_000_000,
    1_200_000_000_000, 5_440_666_036,
  ];

  test('low ≤ point ≤ high holds on screen, for every neighbouring triple', () => {
    const inversions = [];
    let checked = 0;
    for (const low of edges) {
      for (const point of edges) {
        for (const high of edges) {
          if (!(low <= point && point <= high)) continue;
          checked += 1;
          const shown = [low, point, high].map((v) => parseHuman(humanTokens(v)));
          if (!(shown[0] <= shown[1] && shown[1] <= shown[2])) {
            inversions.push(`${humanTokens(low)} / ${humanTokens(point)} / ${humanTokens(high)}`);
          }
        }
      }
    }
    expect(inversions).toEqual([]);
    expect(checked).toBeGreaterThan(1000); // the grid was actually walked
  });

  test('the worst case is two labels meeting, never crossing', () => {
    // a low that rounds up to the next rung and a high just below it share the
    // label `1.00B`: that reads as "about the same", not as a backwards band
    expect(humanTokens(999_995_000)).toBe(humanTokens(1_000_000_000));
    expect(parseHuman(humanTokens(999_995_000))).toBe(parseHuman(humanTokens(1_000_000_000)));
  });

  test('bandText goes through the same ladder as the point value', () => {
    expect(bandText({ quota_month_low: 1.6e8, quota_month_high: 1.8e8 })).toBe('160.00M – 180.00M');
    expect(bandText({ quota_month_low: 999_995_000_000, quota_month_high: 1_200_000_000_000 }))
      .toBe('1.00T – 1.20T');
    expect(bandText({ quota_month_low: null, quota_month_high: 1.8e8 })).toBeNull();
  });
});

describe('the ladder and the Python baseline agree on the text they print', () => {
  // The estimator puts humanised token counts into its own report strings
  // (`basis_note`, `conflict_detail`, the model lines). mqproto's
  // `report.human_tokens` has no T rung and no carry, so the two texts are only
  // identical while every such number sits below the carry. This walks the
  // committed baseline and asks the formatter to reproduce each abbreviation it
  // finds: if a future snapshot carries `1000.00B` (or a value at the carry),
  // the assertion fails *here*, before the golden comparison blames the port.
  // The fix then is to port the rule to mqproto and re-pin, never to edit JS.
  function stringsOf(node, out = []) {
    if (typeof node === 'string') out.push(node);
    else if (Array.isArray(node)) node.forEach((x) => stringsOf(x, out));
    else if (node && typeof node === 'object') Object.values(node).forEach((x) => stringsOf(x, out));
    return out;
  }

  test('every abbreviation in golden/report-python.json is one v0.3.1 reproduces', () => {
    const mismatches = [];
    let seen = 0;
    for (const text of stringsOf(golden)) {
      // a token abbreviation, not a timestamp: `2026-12-06T` must not match
      for (const m of text.matchAll(/(?<![\w.:-])(-?\d+(?:\.\d+)?)([TBMK])(?![A-Za-z])/g)) {
        seen += 1;
        const value = parseHuman(`${m[1]}${m[2]}`);
        const again = humanTokens(value);
        if (again !== `${m[1]}${m[2]}`) mismatches.push(`${m[0]} → ${again}`);
      }
    }
    expect(mismatches).toEqual([]);
    // 9 today, all from the model lines (`pure interval 5.20B/month > account
    // 5.44B`); a floor keeps the scan from passing on an empty match set
    expect(seen).toBeGreaterThan(5);
  });
});

describe('the card on screen', () => {
  // a card whose numbers are in the T rung, to see the abbreviation the real
  // snapshot cannot produce (its accounts are all below 1e12)
  const tAccount = {
    pin: 'demo-t/acc-1', status: 'ok', reference_only: false, confidence: 'direct',
    quota_month: 1_200_000_000_000,
    quota_month_low: 999_995_000_000,
    quota_month_high: 1_320_000_000_000,
    basis_window: 'Month', source_mult: 1, normalisation_assumed: false, reasons: [],
    consistency: { verdict: 'agree', ratio: 1.01, window_method_whole: 1.18e12 },
    interval: { n: 48, sum_delta: 0.51, sum_tokens: 91_800_000_000, whole: 1.2e12 },
  };
  const tReport = {
    ...golden,
    accounts: [{ pin: 'demo-t/acc-1', provider: 'demo-t', kind: 'key', on: true }],
    windows: [], models: [], monthly: [tAccount],
  };

  test('the headline and the band use the T rung', () => {
    const card = cardOf(renderReport({ report: tReport }, OPS), 'demo-t/acc-1');
    // A-22 ②: the headline is 32px extrabold, the band a 12px secondary line.
    expect(layers12(card)).toMatch(/<span class="text-\[32px\] font-extrabold leading-none tabular-nums value">1\.20T<\/span>/);
    expect(layers12(card)).toMatch(/<span class="band sub tabular-nums">1\.00T – 1\.32T<\/span>/);
  });

  test('layer 3 keeps the exact integer with its separators', () => {
    // A-19 ⑫: attach one real interval so the (unchanged) 合计行 renders.
    withDetail(tReport, 'demo-t/acc-1');
    const tech = techLayer(cardOf(renderReport({ report: tReport }, OPS), 'demo-t/acc-1'));
    // A-19: the exact 合计 uses the point estimate; the low/high band moved to
    // the first screen in abbreviated form, no longer printed as raw integers.
    expect(visible(tech)).toContain('推算月额度 1,200,000,000,000');
  });

  test('the real snapshot keeps its integers in layer 3, and abbreviates above', () => {
    // A-19 ⑫: plain golden cards have no detail; inject it for this assertion.
    const g = structuredClone(golden);
    withDetail(g, 'vendor-d/acc-1');
    withDetail(g, 'vendor-b/acc-1');
    const html = renderReport({ report: g }, OPS);
    const card = cardOf(html, 'vendor-d/acc-1');
    expect(layers12(card)).toMatch(/<span class="text-\[32px\] font-extrabold leading-none tabular-nums value">5\.44B<\/span>/);
    expect(layers12(card)).not.toContain('5,440,666,036');
    expect(techLayer(card)).toContain('5,440,666,036');
    expect(techLayer(cardOf(html, 'vendor-b/acc-1'))).toContain('670,031,226');
  });

  test('groupedInt rounds like the report, not like Math.round', () => {
    expect(groupedInt(5_440_666_036)).toBe('5,440,666,036');
    expect(groupedInt(3_544_833_383.783784)).toBe('3,544,833,384');
    expect(groupedInt(1_000.5)).toBe('1,000'); // half to even: 1000, not 1001
    expect(groupedInt(0)).toBe('0');
    expect(groupedInt(-1_200_000)).toBe('-1,200,000');
    expect(groupedInt(null)).toBeNull();
  });
});
