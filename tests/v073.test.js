// v0.7.3 (SPEC 8b15dc3): review P2 hardening.
//   N-1 — the estimator HARD-checks `unit === 'credits'` before pricing; other
//         units (bytes/tokens/...) are counted in `skipped.other_unit` and never
//         produce a token/积分 number. The collector also refuses to STORE
//         non-credit units, while keeping the original percentage gate (P3-2).
//   N-2 — more than one `aside=false` main credit window on one pin emits a
//         `credit_main_window_ambiguous` warn diagnostic, visible in layer 3.
//   P3 — ALTER TABLE credit_samples ADD COLUMN aside migration (old DB upgrade,
//         NULL == main); `status=no_main_window` end-to-end store->report->page.
//
// Everything is in-memory / fake-client / temp DB: no gateway, no key, no real
// token spend. D-38 real negative controls are a SEPARATE script that tampers a
// copy of the shipped source and runs this file; the "source guard" tests here
// assert the exact strings that script flips (they are NOT the negative control).

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { estimateCredits } from '../src/credits.js';
import { renderCreditsSection, renderReport } from '../src/render.js';
import { buildReport } from '../src/reportbuild.js';
import { Store } from '../src/store.js';
import { Collector } from '../src/collect.js';
import { Aliaser } from '../src/snapshot.js';

const PIN = 'vendor-e/acc-1';
const MODEL = 'deepseek-v4.1-flash';
const CREDITS_SRC = join(import.meta.dir, '..', 'src', 'credits.js');
const COLLECT_SRC = join(import.meta.dir, '..', 'src', 'collect.js');
const src = (p) => readFileSync(p, 'utf8');
const T = (h) => Date.parse(`2026-12-06T${String(h).padStart(2, '0')}:00:00Z`);
const us = (ms) => ms * 1000;

const pt = (h, amount, o = {}) => ({
  pin: PIN, window: o.window || 'Total credits', at_us: us(T(h)), amount,
  limit: o.limit === undefined ? 3000 : o.limit,
  resets_us: us(Date.parse('2026-12-31T15:59:59Z')),
  unit: o.unit === undefined ? 'credits' : o.unit,
  aside: o.aside === undefined ? false : o.aside, source: o.source || 'live',
});
const row = (h, io) => {
  const in_ = Math.round(io * 0.4);
  return { t: new Date(T(h) + 60_000).toISOString(), pin: PIN, model: MODEL,
    in: in_, out: io - in_, cache_read: 80_000_000, cache_write: 0,
    reasoning: 0, status: 200 };
};

/** Three single-model credits intervals that converge; with the 80M cache on
 * every row the tokens_total rates are 95,399 / 94,026 / 98,126 (A-25 / D-70). */
function goodCredits() {
  const rates = [15_399, 14_026, 18_126];
  const points = [pt(0, 0)];
  const rows = [];
  let amount = 0;
  rates.forEach((r, i) => {
    amount += 1000;
    points.push(pt(i + 1, amount));
    rows.push(row(i, r * 1000));
  });
  return { points, rows };
}

describe('N-1: estimator prices ONLY credits units (hard check)', () => {
  test('a bytes unit with valid-looking amount/deltas is NEVER priced', () => {
    const { points, rows } = goodCredits();
    const bytes = [pt(0, 0, { unit: 'bytes', window: 'Bytes absolute' }),
      pt(1, 5000, { unit: 'bytes', window: 'Bytes absolute' }),
      pt(2, 10000, { unit: 'bytes', window: 'Bytes absolute' }),
      pt(3, 15000, { unit: 'bytes', window: 'Bytes absolute' })];
    const got = estimateCredits({
      creditPoints: new Map([
        [`${PIN}\u0000Total credits`, points],
        [`${PIN}\u0000Bytes absolute`, bytes],
      ]), rows,
    });
    // the bytes series was skipped, not turned into a no_main_window entry
    expect(got.skipped.other_unit).toBe(1);
    expect(got.skipped.aside).toBe(0);
    expect(got.entries.length).toBe(1);
    expect(got.entries[0].status).toBe('ok');
    expect(got.entries[0].tokens_per_credit).toBe(95_399);
    expect(got.entries[0].window).toBe('Total credits');
    // no entry anywhere may claim a bytes window / a token-per-积分 for it
    expect(got.entries.some((e) => e.window === 'Bytes absolute')).toBe(false);
  });

  test('a bytes-only pin yields no number and no main-window entry', () => {
    const bytes = [pt(0, 0, { unit: 'bytes' }), pt(1, 5000, { unit: 'bytes' })];
    const got = estimateCredits({
      creditPoints: new Map([[`${PIN}\u0000Bytes absolute`, bytes]]),
      rows: [row(0, 15_399_000)],
    });
    expect(got.skipped.other_unit).toBe(1);
    expect(got.entries.length).toBe(0);
    expect(got.ready).toBe(false);
  });

  test('a mixed-unit series is filtered point-wise before pricing', () => {
    // One series whose points disagree about unit: only the credits ones price.
    const mixed = [pt(0, 0), pt(1, 1000, { unit: 'bytes' }),
      pt(2, 2000), pt(3, 3000)];
    const got = estimateCredits({
      creditPoints: new Map([[`${PIN}\u0000Total credits`, mixed]]),
      rows: [row(0, 100_000), row(2, 100_000)],
    });
    expect(got.skipped.other_unit).toBe(1);
    // 3 credits points (0,2000,3000) leave two adjacent pairs; the bytes point
    // was dropped, so both pairs price -> 2 samples (below gate, accumulating).
    expect(got.entries[0].samples).toBe(2); // below gate, accumulating
    expect(got.entries[0].status).toBe('accumulating');
    expect(got.entries[0].tokens_per_credit).toBeNull();
  });

  test('legacy null-unit + limit windows remain priceable (no silent data loss)', () => {
    const legacy = [pt(0, 0, { unit: null }), pt(1, 1000, { unit: null }),
      pt(2, 2000, { unit: null }), pt(3, 3000, { unit: null })];
    const got = estimateCredits({
      creditPoints: new Map([[`${PIN}\u0000Total credits`, legacy]]),
      rows: [row(0, 10_000), row(1, 10_000), row(2, 10_000)],
    });
    expect(got.skipped.other_unit).toBe(0);
    expect(got.entries[0].samples).toBe(3);
    expect(got.entries[0].status).toBe('ok');
  });

  test('a null-unit window WITHOUT a limit is not priceable legacy', () => {
    const odd = [pt(0, 0, { unit: null, limit: null }),
      pt(1, 1000, { unit: null, limit: null })];
    const got = estimateCredits({
      creditPoints: new Map([[`${PIN}\u0000Odd`, odd]]), rows: [row(0, 10_000)],
    });
    expect(got.skipped.other_unit).toBe(1);
    expect(got.entries.length).toBe(0);
  });
});

describe('N-1: collector refuses to store non-credit units', () => {
  test('a bytes+amount window is not written to credit_samples', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mq-v073-unit-'));
    try {
      const store = new Store(home);
      const client = { quotas: async () => ({ data: [{
        provider: 'vendor-e', user: 'acc-1', readAt: '2026-12-06T03:00:00.000000Z',
        windows: [
          { name: 'Bytes absolute', unit: 'bytes', amount: 42, limit: null, aside: false },
          { name: 'Total credits', unit: 'credits', amount: 419.39, limit: 3000, aside: false },
        ],
      }] }) };
      const collector = new Collector({ base: 'http://x/v1', store, client, log: () => {} });
      collector.aliaser = new Aliaser([]);
      collector.aliaser.byLabel.set(`vendor-e\u0000acc-1`, [PIN]);
      collector.aliaser.forPin = () => PIN;
      const c = await collector.collectCards({ kept: false });
      expect(c.credits).toBe(1);              // only Total credits stored
      const pts = store.creditPointsForEstimate({ epochUs: null });
      expect(pts.has(`${PIN}\u0000Bytes absolute`)).toBe(false);
      expect(pts.get(`${PIN}\u0000Total credits`).length).toBe(1);
      store.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('original percentage gate preserved: bytes with no limit is not a v1/v2 sample', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mq-v073-gate-'));
    try {
      const store = new Store(home);
      const client = { quotas: async () => ({ data: [{
        provider: 'vendor-e', user: 'acc-1', readAt: '2026-12-06T03:00:00.000000Z',
        windows: [
          { name: 'Bytes', used: 40, remaining: 60, limit: null, unit: 'bytes', amount: 42 },
          { name: 'Month', used: 40, remaining: 60, limit: null, unit: null },
        ],
      }] }) };
      const collector = new Collector({ base: 'http://x/v1', store, client, log: () => {} });
      collector.aliaser = new Aliaser([]);
      collector.aliaser.byLabel.set(`vendor-e\u0000acc-1`, [PIN]);
      collector.aliaser.forPin = () => PIN;
      const c = await collector.collectCards({ kept: false });
      expect(c.samples).toBe(1);   // only Month
      expect(c.credits).toBe(0);   // bytes+amount not stored either
      const names = store.db.query('SELECT window FROM quota_samples').all().map((r) => r.window);
      expect(names).toEqual(['Month']);
      store.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('N-2: more than one main window is observable', () => {
  test('two main windows on one pin -> warn diagnostic, both priced (no silent change)', () => {
    const { points, rows } = goodCredits();
    const second = points.map((p) => ({ ...p, window: 'Second main' }));
    const got = estimateCredits({
      creditPoints: new Map([
        [`${PIN}\u0000Total credits`, points],
        [`${PIN}\u0000Second main`, second],
      ]), rows,
    });
    expect(got.diagnostics.length).toBe(1);
    const d = got.diagnostics[0];
    expect(d.code).toBe('credit_main_window_ambiguous');
    expect(d.level).toBe('warn');
    expect(d.pin).toBe(PIN);
    expect(d.count).toBe(2);
    expect(d.detail).toContain('主积分窗口');
    // both entries are still priced (numbers unchanged) — only the ambiguity is new
    expect(got.entries.length).toBe(2);
    expect(got.entries.every((e) => e.status === 'ok')).toBe(true);
  });

  test('one main + one side window -> no ambiguity warning', () => {
    const { points, rows } = goodCredits();
    const side = points.map((p) => ({ ...p, window: 'Extra credits', aside: true }));
    const got = estimateCredits({
      creditPoints: new Map([
        [`${PIN}\u0000Total credits`, points],
        [`${PIN}\u0000Extra credits`, side],
      ]), rows,
    });
    expect(got.diagnostics.length).toBe(0);
    expect(got.skipped.aside).toBe(1);
  });

  test('two main windows of DIFFERENT pins -> no warning (scoped per pin)', () => {
    const { points, rows } = goodCredits();
    const otherPin = points.map((p) => ({ ...p, pin: 'vendor-e/acc-2', window: 'Total credits' }));
    const otherRows = rows.map((r) => ({ ...r, pin: 'vendor-e/acc-2' }));
    const got = estimateCredits({
      creditPoints: new Map([
        [`${PIN}\u0000Total credits`, points],
        ['vendor-e/acc-2\u0000Total credits', otherPin],
      ]), rows: [...rows, ...otherRows],
    });
    expect(got.diagnostics.length).toBe(0);
  });

  test('the ambiguity is visible behind the layer-3 fold, in Chinese', () => {
    const { points, rows } = goodCredits();
    const got = estimateCredits({
      creditPoints: new Map([
        [`${PIN}\u0000Total credits`, points],
        [`${PIN}\u0000Second main`, points.map((p) => ({ ...p, window: 'Second main' }))],
      ]), rows,
    });
    const html = renderCreditsSection(got);
    expect(html).toContain('<details class="collapse collapse-arrow tech credit-tech"');
    expect(html).toContain('credit_main_window_ambiguous');
    expect(html).toContain('主积分窗口');
    // it is inside the fold, never above it
    const before = html.slice(0, html.indexOf('</summary>'));
    expect(before).not.toContain('主积分窗口');
  });
});

describe('P3: ALTER TABLE aside migration on an old database', () => {
  test('a pre-0.7.2 credit_samples table without aside upgrades in place; NULL == main', () => {
    const home = mkdtempSync(join(tmpdir(), 'mq-v073-migrate-'));
    try {
      const store = new Store(home);
      // Recreate the shape a 0.7.1 DB had: no `aside` column, with an old row.
      const cols = store.db.query('PRAGMA table_info(credit_samples)').all().map((c) => c.name);
      expect(cols).toContain('aside'); // shipped store adds it
      // Simulate the legacy shape in a second DB by dropping/recreating without aside.
      store.db.exec('DROP TABLE credit_samples');
      store.db.exec(`CREATE TABLE credit_samples (
        pin TEXT NOT NULL, window TEXT NOT NULL, at_us INTEGER NOT NULL,
        amount REAL, limit_ REAL, resets_us INTEGER, unit TEXT, source TEXT NOT NULL,
        epoch INTEGER, PRIMARY KEY (pin, window, at_us, source))`);
      store.db.exec(`INSERT INTO credit_samples (pin, window, at_us, amount, limit_, unit, source) VALUES
        ('${PIN}', 'Total credits', ${us(T(0))}, 100, 3000, 'credits', 'live'),
        ('${PIN}', 'Total credits', ${us(T(1))}, 200, 3000, 'credits', 'live')`);
      // Opening a NEW Store on the same file applies the ALTER migration.
      store.close();
      const upgraded = new Store(home);
      const cols2 = upgraded.db.query('PRAGMA table_info(credit_samples)').all().map((c) => c.name);
      expect(cols2).toContain('aside');
      const pts = upgraded.creditPointsForEstimate({ epochUs: null }).get(`${PIN}\u0000Total credits`);
      expect(pts.length).toBe(2);
      expect(pts[0].amount).toBe(100);
      expect(pts[0].aside).toBeNull(); // legacy marker: NULL
      // NULL is priced as main (no silent void): estimator does not skip it
      const got = estimateCredits({
        creditPoints: upgraded.creditPointsForEstimate({ epochUs: null }),
        rows: [row(0, 15_399_000)],
      });
      expect(got.entries.length).toBe(1);
      expect(got.entries[0].samples).toBe(1);  // the 100->200 interval priced
      expect(got.entries[0].status).toBe('accumulating'); // below gate: no number, but present
      expect(got.skipped.aside).toBe(0);
      upgraded.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('P3: status=no_main_window end-to-end (store -> buildReport -> page)', () => {
  test('an aside-only store yields a no_main_window report entry and a layer-3 reason', () => {
    const home = mkdtempSync(join(tmpdir(), 'mq-v073-e2e-'));
    try {
      const store = new Store(home);
      store.saveCards([{ pin: PIN, provider: 'vendor-e', kind: 'key', plan: null,
        read_at: new Date(T(1)).toISOString(), read_at_us: us(T(1)), join_: 'sole',
        error: null, windows: [{ name: 'Month', used: 40, remaining: 60, limit: null,
          unit: null, resetsAt: null, amount: null, aside: false }] }]);
      store.addCreditSamples([
        { pin: PIN, window: 'Extra credits', at_us: us(T(0)), amount: 100,
          limit: 2500, resets_us: null, unit: 'credits', aside: true, source: 'live' },
        { pin: PIN, window: 'Extra credits', at_us: us(T(1)), amount: 200,
          limit: 2500, resets_us: null, unit: 'credits', aside: true, source: 'live' },
      ]);
      const built = buildReport(store, { collector: null, dataSinceUs: null });
      const report = built.report;
      const e = report.credits.entries.find((x) => x.pin === PIN);
      expect(e.status).toBe('no_main_window');
      expect(e.tokens_per_credit).toBeNull();
      expect(e.note).toContain('没有主额度窗口');
      expect(report.credits.ready).toBe(false);
      // buildReport produced the REAL credits block from the store. Give the
      // renderer a minimal account/monthly shell so it reaches that block (an
      // otherwise-empty store legitimately renders the empty-state page first).
      const html = renderReport({ report: {
        ...report,
        accounts: [{ pin: PIN, provider: 'vendor-e', kind: 'key', on: true }],
        monthly: [{ pin: PIN, status: 'not_estimable', quota_month: null,
          reasons: ['amount_window'], confidence: 'none', reference_only: true }],
      } });
      const foldAt = html.indexOf('<details class="collapse collapse-arrow tech credit-tech"');
      expect(foldAt).toBeGreaterThan(0);
      expect(html.slice(foldAt)).toContain('没有主额度窗口');
      store.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('D-38 source guards (the real negative controls flip these exact strings)', () => {
  test('estimator hard-check on unit is present (real NC removes it -> RED)', () => {
    const s = src(CREDITS_SRC);
    expect(s).toContain("if (p.unit === 'credits') return true;");
    expect(s).toContain('const skipped = { aside: 0, other_unit: 0 };');
  });

  test('collector priceable-unit gate is present (real NC relaxes it -> RED)', () => {
    const s = src(COLLECT_SRC);
    expect(s).toContain("const priceable = w.unit === 'credits'");
  });

  test('ambiguity diagnostic + reason code are present (real NC removes -> RED)', () => {
    const c = src(CREDITS_SRC);
    const r = src(join(import.meta.dir, '..', 'src', 'render.js'));
    expect(c).toContain("code: 'credit_main_window_ambiguous'");
    expect(r).toContain("credit_main_window_ambiguous:");
  });
});
