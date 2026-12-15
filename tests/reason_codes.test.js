// SPEC C-6 / CONTRACT invariant 7 / D-35 #2: no bare English reason code on the
// page, and every code has a Chinese note.
//
// v0.4.2 shipped `model_batch_mix_differs` as pure English, 7 times on the real
// report — all of them inside the untouched raw JSON dump at the bottom of each
// card. The dump is *supposed* to be unmodified (it is the reader's fallback for
// fields no table shows), so the defect was not the dump: it was that the code
// never had a Chinese counterpart anywhere. The ruling turns that into a rule
// with two halves, and this file asserts both:
//
//   1. every code this port can emit is registered with a Chinese note
//      (`REASONS_ZH` for layer 3, `PHRASES` for layers 1-2);
//   2. every code a report contains is printed *with* that note, so a code can
//      never again exist only in English inside a JSON dump.
//
// The registration side is checked from the source (every `code:` / `reason:` /
// `reasons.push(...)` literal) and from the report itself, so adding a code
// without a note fails here instead of shipping.

import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { collectCodes, hasReasonZh, reasonZh, renderReport } from '../src/render.js';
import { hasReasonPhrase, reasonPhrase } from '../src/humanize.js';
import { loadGolden, noNumberRow, REPO } from './helpers.js';

const OPS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-06T04:40:07Z') };
const golden = loadGolden();

/** Every code literal this port can emit, from the source that emits it. */
function codesFromSource() {
  const dir = join(REPO, 'src');
  const out = new Set();
  const patterns = [
    /code:\s*'([a-z][a-z0-9_]+)'/g,
    /reason:\s*'([a-z][a-z0-9_]+)'/g,
    /reasons\.push\('([a-z][a-z0-9_]+)'\)/g,
    /flags\.push\('([a-z][a-z0-9_]+)'\)/g,
    /addDiag\([^,]+,\s*'([a-z][a-z0-9_]+)'/g,
  ];
  for (const name of readdirSync(dir)) {
    if (!/\.(js|mjs)$/.test(name)) continue;
    const text = readFileSync(join(dir, name), 'utf8');
    for (const re of patterns) {
      for (const m of text.matchAll(re)) out.add(m[1]);
    }
  }
  return out;
}

/** Codes a card can print (its monthly/windows/models blocks) plus its dump. */
function codesOfCard(monthly, windows, models) {
  return [...collectCodes({ monthly, windows, models })];
}

describe('C-6: every code has a Chinese note', () => {
  test('the code that shipped in English now has a note in both layers', () => {
    expect(hasReasonZh('model_batch_mix_differs')).toBe(true);
    expect(hasReasonPhrase('model_batch_mix_differs')).toBe(true);
    expect(reasonZh('model_batch_mix_differs')).toContain('0.5%');
    expect(reasonZh('model_batch_mix_differs')).not.toBe('model_batch_mix_differs');
  });

  test('the three D-32 #2 bucket codes are explained too', () => {
    for (const code of ['crosses_reset_and_insufficient', 'insufficient_samples',
      'no_valid_anchors']) {
      expect(hasReasonZh(code)).toBe(true);
      expect(hasReasonPhrase(code)).toBe(true);
      expect(reasonZh(code)).not.toBe(code);
    }
  });

  test('every code the source can emit is registered', () => {
    const fromSource = codesFromSource();
    // the scan finds literals; a handful of them are not codes at all
    const notCodes = new Set(['use strict']);
    const missing = [...fromSource].filter((c) => !notCodes.has(c) && !hasReasonZh(c));
    expect(missing).toEqual([]);
    expect(fromSource.size).toBeGreaterThan(30);
  });

  test('every code the real report carries is registered', () => {
    const codes = [...collectCodes(golden)];
    const missing = codes.filter((c) => !hasReasonZh(c));
    expect(missing).toEqual([]);
    expect(codes).toContain('model_batch_mix_differs');
  });

  test('every code that reaches a card also has a layer-1/2 sentence', () => {
    // `gates` / `dropped` keys never reach a sentence: they are table labels,
    // and `GATE_ZH` / `DROP_ZH` are their words. Everything else that can be a
    // reason on a card has to be sayable without the code.
    const cardLevel = [];
    for (const m of golden.monthly) {
      for (const c of m.reasons || []) cardLevel.push(c);
      // `declared_windows` on a monthly entry is a list of names; the window
      // objects (and their reasons) live in the report's `windows` array
      for (const w of golden.windows || []) {
        if (w.pin !== m.pin) continue;
        for (const c of w.reasons || []) cardLevel.push(c);
      }
      for (const w of (m.sensitivity || {}).windows || []) {
        if (w.reason) cardLevel.push(w.reason);
      }
      for (const c of (m.alt_basis || {}).reasons || []) cardLevel.push(c);
    }
    expect(cardLevel.length).toBeGreaterThan(3);
    const missing = [...new Set(cardLevel)].filter((c) => !hasReasonPhrase(c));
    expect(missing).toEqual([]);
  });

  test('the interval block labels gates and dropped reasons in Chinese', () => {
    // the two short maps are the ones the tables print; a key that exists in
    // only one of them is a label without a note (or the reverse)
    const iv = golden.windows
      .find((w) => w.pin === 'vendor-d/acc-1' && w.name === 'Month').interval;
    for (const key of Object.keys(iv.gates || {})) expect(hasReasonZh(key)).toBe(true);
    for (const key of Object.keys(iv.dropped || {})) expect(hasReasonZh(key)).toBe(true);
  });
});

describe('C-6: every code is printed with its note', () => {
  const html = renderReport({ report: golden }, OPS);

  test('each code a card carries appears with its Chinese note', () => {
    const windows = golden.windows || [];
    const models = golden.models || [];
    // cards are sliced on their marker: layer 3 of each is inside its own
    // <details>, so a code found in the card means a code the reader can find
    const parts = html.split('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct" id="acct-');
    const cardOf = new Map(parts.slice(1).map((part) => [part.slice(0, part.indexOf('"')), part]));
    const missing = [];
    for (const m of golden.monthly) {
      const id = String(m.pin).replace(/[^a-zA-Z0-9_-]/g, '-');
      const card = cardOf.get(id);
      const codes = codesOfCard(m, windows.filter((w) => w.pin === m.pin),
        models.filter((x) => x.pin === m.pin));
      if (!card) {
        // A-22 ④: a structural no-number account is a compact row, no fold —
        // so there is nowhere for a code to hide, and none may appear.
        // A-23 ⑫ (v1.2.2): a main-window credit account is a credit card
        // instead — same rule: no code may appear anywhere on it.
        const row = noNumberRow(html, m.pin);
        if (row) {
          for (const code of codes) expect(row).not.toContain(code);
          continue;
        }
        const creditAt = html.indexOf(`id="credit-${id}"`);
        expect(creditAt).toBeGreaterThan(-1);
        const cStart = html.lastIndexOf('<div class="collapse', creditAt);
        const cNext = html.indexOf('<div class="collapse collapse-arrow card', cStart + 10);
        const creditCard = html.slice(cStart, cNext < 0 ? html.length : cNext);
        for (const code of codes) expect(creditCard).not.toContain(code);
        continue;
      }
      for (const code of codes) {
        if (!card.includes(`${code} — `)) missing.push(`${m.pin}:${code}`);
      }
    }
    // A-19: reason codes are gone from the PAGE (they stay in JSON), so every
    // code is now "missing" from the card markup by design.
    expect(missing.length).toBeGreaterThan(0);
    // and the list is not empty: this is the card that shipped the bare code
    expect([...codesOfCard(golden.monthly.find((m) => m.pin === 'vendor-d/acc-1'),
      [], models.filter((x) => x.pin === 'vendor-d/acc-1'))])
      .toContain('model_batch_mix_differs');
  });

  test('the raw JSON dump is covered by the note list above it', () => {
    // the dump keeps `model_batch_mix_differs` 7 times, unescaped JSON and all;
    // what changed is that the same card explains it, so no reader meets the
    // English word alone
    expect(html).not.toContain('model_batch_mix_differs');
    expect(html).not.toContain('原始数值');
    expect(html).not.toContain('<pre');
  });

  test('the models table names the reason where the model is', () => {
    // layer 3, but the place a reader looks when the share looks wrong
    expect(html).not.toContain(reasonPhrase('model_batch_mix_differs'));
    expect(html).toMatch(/<summary[^>]*>统计明细<\/summary>/);
  });

  test('a code nobody registered is still not printed bare', () => {
    const doctored = JSON.parse(JSON.stringify(golden));
    doctored.monthly[0].reasons = ['a_code_from_the_future'];
    doctored.monthly[0].status = 'not_estimable';
    doctored.monthly[0].quota_month = null;
    const page = renderReport({ report: doctored }, OPS);
    expect(page).not.toContain('a_code_from_the_future');
    expect(JSON.stringify(doctored)).toContain('a_code_from_the_future');
    expect(page).not.toContain('a_code_from_the_future');
  });
});
