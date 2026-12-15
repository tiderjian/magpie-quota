// A-22 (v1.1.0): the structural refactor is NOT class-sprinkling. These
// assertions pin the component structure itself, so a future "just paste the
// class back on the old DOM" regression turns red.
//
// v1.0.1's byte-frozen first screen is superseded by A-22 (D-67): the first
// screen is a real `<h1>` + a three-cell KPI strip, and the structurally
// numberless accounts are compact rows, not cards (since v1.2.2 / A-23 ⑫ the
// four vendor-e accounts render credit cards instead — see below). The
// numbers, bands and badges are unchanged — only where they sit.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderReport, renderAccountCard } from '../src/render.js';
import { kpi, loadGolden } from './helpers.js';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const OPTS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-09T12:00:00Z') };
const html = renderReport({ report: loadGolden(), caveats: [] }, OPTS);

describe('A-22: real DaisyUI structure, not classes pasted on old DOM', () => {
  test('cards are collapse > collapse-title[card-body>card-title], not <details class=card-body>', () => {
    expect(html).toContain('<div class="collapse collapse-arrow card rounded-2xl transition-shadow hover:shadow-md shadow-sm bg-base-100 acct"');
    expect(html).toContain('<div class="collapse-title card-body py-4 pl-4 pr-10">');
    expect(html).toContain('<h2 class="card-title flex flex-wrap items-start justify-between gap-3">');
    expect(html).not.toMatch(/<details[^>]*\bcard-body\b/);
  });

  test('every card carries a native checkbox toggle; a compact row carries none', () => {
    // the golden report has four token-month accounts plus four vendor-e
    // credit cards (main credits window, A-23 ⑫) → eight cards …
    expect(html.match(/<input type="checkbox" class="acct-toggle"/g).length).toBe(8);
    // … and the two remaining structural ones are single rows with nothing to open
    const rows = html.slice(html.indexOf('id="no-number"'));
    expect(rows).toContain('no-number-row');
    expect(rows).not.toContain('acct-toggle');
    expect(rows).not.toContain('<details');
  });

  test('the page has exactly one <h1>, and ⓘ shares its row', () => {
    expect(html.match(/<h1[ >]/g).length).toBe(1);
    expect(html).toContain('<h1 class="text-2xl font-bold tracking-tight">订阅额度</h1>');
    const head = html.slice(0, html.indexOf('id="kpi"'));
    expect(head).toContain('<details class="info">');
  });

  test('the KPI strip is three stats: title + a short value + a secondary line', () => {
    expect(html).toContain('<div class="stats stats-vertical sm:stats-horizontal mt-4 w-full shadow" id="kpi">');
    expect(html.match(/data-kpi="/g).length).toBe(3);
    const cells = kpi(html);
    expect(cells.accounts.title).toBe('出数账号');
    expect(cells.accounts.value).toBe('8'); // 4 token-month + 4 credit cards (A-23 ⑫)
    expect(cells.accounts.desc).toBe('共 10 个账号');
    expect(cells.through.title).toBe('数据截至');
    expect(cells.through.value).toMatch(/^\d\d:\d\d$/);
    expect(cells.status.title).toBe('更新状态');
    // A-22 ①: a whole sentence never sits in a stat-value
    for (const cell of Object.values(cells)) {
      expect(cell.value.length).toBeLessThanOrEqual(12);
    }
    expect(html).not.toContain('topline-text');
  });

  test('the banned legacy layout classes are ZERO hits in render.js', () => {
    const src = readFileSync(join(REPO, 'src', 'render.js'), 'utf8');
    expect(src).not.toMatch(/acct-cols|acct-who|acct-value|acct-trust|acct-none|topline-text/);
  });

  test('style.css is <= 80 lines and has no component-visual rules', () => {
    const css = readFileSync(join(REPO, 'page', 'style.css'), 'utf8');
    expect(css.trim().split('\n').length).toBeLessThanOrEqual(80);
    // A-22: the ban is on a bare component rule (`.card { … }`), not on every
    // selector that mentions the class — `details.tech.collapse { … }` is a
    // scoped structural fix, and the theme bridge that used to live here is now
    // DaisyUI's own `--fallback-*` hooks in page/tailwind.in.css.
    expect(css).not.toMatch(/(^|\n)\s*\.(badge|card|table|collapse|progress)\s*\{/);
  });

  test('a with-number card still uses the structural pieces', () => {
    const card = renderAccountCard(
      { pin: 't/acc-1', status: 'ok', quota_month: 1e8, quota_month_low: 9e7, quota_month_high: 1.1e8, reasons: [], basis_window: 'Month', source_mult: 1 },
      [{ pin: 't/acc-1', name: 'Month', status: 'ok', used_pct: 42.1, resets_at: '2027-01-01T00:00:00Z' }],
      [], {}, null, OPTS,
    );
    expect(card).toContain('acct-toggle');
    expect(card).toContain('progress');
    expect(card).toContain('text-[32px] font-extrabold leading-none tabular-nums value');
    expect(card).toContain('data-layer="2"');
    expect(card).toContain('data-layer="3"');
  });
});
