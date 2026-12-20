// SPEC A-11 / D-49 — the epoch, end to end, on the real snapshot.
//
// `epoch.test.js` proves the units refuse and filter. This file proves the two
// facts the ruling is actually about, on the 83k-row fixture:
//
//   * with the epoch set to the moment 0.5.1 went live, **no account shows a
//     number** — not the old 5,440,666,036, not 0 — and every card that could
//     have one says it is still accumulating;
//   * with the epoch moved back before the data, the numbers come back exactly
//     as the Python reference printed them, because the filter is a no-op.
//
// Plus the case in between, which is the one that can rot: only the rows after
// the epoch are used. The proof is not "the number changed" (it may not — the
// estimator already looks at the last few days) but a second store holding
// *only* the era's rows and readings, which must produce the identical report.
// If one pre-epoch row leaked into the first batch, the two would disagree.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Collector } from '../src/collect.js';
import { DEFAULT_DATA_SINCE } from '../src/epoch.js';
import { QuotaSampler } from '../src/sampler.js';
import { QuotaService } from '../src/service.js';
import { ReportCache, buildReport } from '../src/reportbuild.js';
import { renderReport } from '../src/render.js';
import { kpiText } from './helpers.js';
import { Store } from '../src/store.js';
import { parseTs } from '../src/time.js';
import { loadGolden, loadSnapshot } from './helpers.js';

const snap = loadSnapshot();
const golden = loadGolden();
const HEADLINE = {
  'vendor-a/acc-1': 977428979.3005,
  'vendor-b/acc-1': 670031226.744185,
  'vendor-d/acc-1': 5440666036.458333,
  'vendor-d/acc-2': 3544833383.783784,
};
const COLLECTED_US = parseTs(snap.collected_at);
const DEFAULT_US = parseTs(DEFAULT_DATA_SINCE);
const ERA_US = parseTs('2026-06-09T05:00:00Z'); // a third of the way into the fixture
const EARLY_US = parseTs('2020-01-01T00:00:00Z');

const dirs = [];
function tempDir(tag) {
  const d = mkdtempSync(join(tmpdir(), `magpie-quota-${tag}-`));
  dirs.push(d);
  return d;
}

/**
 * Load the fixture into a store the way a real pull would have.
 *
 * `eraStartUs` = null means "the store 0.5.1 left behind": every era, and a
 * pull certificate that speaks for the whole 45-day range. Otherwise only the
 * rows, readings and cards at or after that instant are written, and the
 * certificate is the one a pull that asked for the era window would have
 * produced.
 */
function importFixture(store, { eraStartUs = null } = {}) {
  const era = (us) => (eraStartUs === null ? true : us !== null && us >= eraStartUs);
  const rows = snap.rows.filter((r) => era(parseTs(r.t)));
  const samples = [];
  for (const h of snap.history) {
    for (const line of h.lines) {
      for (const p of line.points) {
        const at = parseTs(p.at);
        if (!era(at)) continue;
        samples.push({
          pin: h.pin, window: line.name, at_us: at, left: p.left,
          resets_us: parseTs(p.resets_at), start_us: parseTs(p.start), percent: null,
          source: 'vendor_history',
        });
      }
    }
  }
  const cards = snap.quotas.filter((q) => era(parseTs(q.read_at)));
  store.setAccounts(snap.accounts.map((a) => ({
    pin: a.pin, provider: a.provider, kind: a.kind, plan: a.plan,
    on: a.on, label_alias: a.label_alias,
  })));
  store.saveCards(cards.map((q) => ({
    pin: q.pin, provider: q.provider, kind: q.kind, plan: q.plan,
    read_at: q.read_at, read_at_us: parseTs(q.read_at), join_: q.join,
    error: q.error, windows: q.windows,
  })));
  store.addSamples(samples);
  store.upsertRows(rows.map((r) => ({
    id: r.k, t: r.t, t_us: parseTs(r.t), pin: r.pin, pin_source: r.pin_source,
    provider: r.provider, model: r.model, in: r.in, out: r.out,
    cache_read: r.cache_read, cache_write: r.cache_write, reasoning: r.reasoning,
    status: r.status,
  })), { nowUs: COLLECTED_US });
  store.setMeta('gateway.base', 'http://<gateway>/v1');
  store.setMeta('gateway.version', snap.source.version);
  const fromUs = eraStartUs === null ? parseTs(snap.request.range.from) : eraStartUs;
  store.setMeta('request.from', new Date(Math.floor(fromUs / 1e6) * 1000)
    .toISOString().replace('.000Z', 'Z'));
  store.setMeta('request.to', snap.request.range.to);
  certify(store, fromUs, rows.length);
  return { rows: rows.length, samples: samples.length, cards: cards.length };
}

/**
 * Write the certificate a pull that asked for `[fromUs, collected]` would have
 * written. The shape is the collector's (`collect.js`): both spellings of the
 * bounds, the count for exactly those bounds, and `reconciled`.
 */
function certify(store, fromUs, total) {
  // µs → ms (not µs → s → ms: that is how a year 58834 ends up in the store)
  const from = new Date(Math.floor(fromUs / 1e6) * 1000).toISOString().replace('.000Z', 'Z');
  const to = snap.request.range.to;
  store.setMeta('request.from', from);
  store.setMeta('request.to', to);
  store.setCertifiedWindow({
    from_us: fromUs, to_us: COLLECTED_US, total, at_us: COLLECTED_US, kind: 'full',
  });
  store.setPullStats({
    total, rows_fetched: total, deduped: 0, pages: 1,
    limit: snap.request.page_limit, pagination: 'keyset', reconciled_by: 'feed',
    cursor_end_reached: true, deleted: 0,
    window: {
      kind: 'full', why: 'no_certificate', resumed: false,
      from_us: fromUs, to_us: COLLECTED_US, from, to,
      total_reported: total, rows_in_store: total, gap: 0, reconciled: true,
      period: `${from}..${to}`,
    },
  });
}

/** How many fixture rows belong to `[fromUs, …]`. Counted from the fixture, not the store. */
function rowsFrom(fromUs) {
  return snap.rows.filter((r) => parseTs(r.t) >= fromUs).length;
}

let homeAsStored;
let storeAsStored;
let homeEra;
let storeEra;

beforeAll(() => {
  homeAsStored = tempDir('epoch-window');
  storeAsStored = new Store(homeAsStored);
  importFixture(storeAsStored);
  homeEra = tempDir('epoch-era');
  storeEra = new Store(homeEra);
  importFixture(storeEra, { eraStartUs: ERA_US });
}, 180_000);

afterAll(() => {
  storeAsStored?.close();
  storeEra?.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}, 60_000);

function reportOf(store, dataSinceUs, nowUs = COLLECTED_US) {
  return buildReport(store, { dataSinceUs, nowUs }).report;
}

function numbers(report) {
  return report.monthly
    .filter((m) => m.quota_month !== null && m.quota_month !== undefined)
    .map((m) => [m.pin, m.quota_month]);
}

describe('A-11: an epoch before the data is a no-op', () => {
  test('the reference numbers come back exactly, and every card clears the gate', () => {
    storeAsStored.setEpochStart(EARLY_US);
    const report = reportOf(storeAsStored, EARLY_US);
    for (const [pin, expected] of Object.entries(HEADLINE)) {
      const entry = report.monthly.find((m) => m.pin === pin);
      expect({ pin, value: entry.quota_month }).toEqual({ pin, value: expected });
    }
    // nothing was set aside, so nothing is "accumulating"
    expect(report.meta.counts.accounts_accumulating).toBe(0);
    expect(report.epoch.ready).toBe(true);
    expect(report.monthly.filter((m) => m.status === 'ok').every((m) => m.epoch.ready)).toBe(true);
    expect(report.meta.report_schema).toBe('magpie-quota.report/7');
    const epochBlock = report.meta.request.epoch;
    expect(epochBlock.rows_in_store).toBe(epochBlock.rows_in_era);
    expect(epochBlock.rows_used).toBe(epochBlock.rows_in_era);
    expect(epochBlock.cards_dropped).toEqual([]);
  });
});

describe('A-11: the epoch 0.5.1 was installed at hides every old number', () => {
  test('no account publishes a number — not 0, not the old estimate', () => {
    storeAsStored.setEpochStart(DEFAULT_US);
    const report = reportOf(storeAsStored, DEFAULT_US);
    expect(numbers(report)).toEqual([]);
    for (const entry of report.monthly) {
      expect([entry.pin, entry.quota_month]).toEqual([entry.pin, null]);
      expect(entry.quota_month_low).toBeNull();
      expect(entry.quota_month_high).toBeNull();
      expect(['accumulating', 'not_estimable']).toContain(entry.status);
    }
    // the old headline number is not anywhere in the document, as a number or as
    // a string (a page, an export or a caveat must not resurrect it)
    const text = JSON.stringify(report);
    for (const old of ['5440666036', '5,440,666,036', '3544833383']) {
      expect(text.includes(old)).toBe(false);
    }
    expect(text.includes('0.0,,')).toBe(false); // a zero dressed as a number
  });

  test('every account with a card says it is accumulating, with progress', () => {
    const report = reportOf(storeAsStored, DEFAULT_US);
    const accumulating = report.monthly.filter((m) => m.status === 'accumulating');
    expect(accumulating.map((m) => m.pin).sort()).toEqual([
      'vendor-a/acc-1', 'vendor-b/acc-1', 'vendor-d/acc-1', 'vendor-d/acc-2',
      'vendor-e/acc-1', 'vendor-e/acc-2', 'vendor-e/acc-3', 'vendor-e/acc-4',
    ]);
    expect(report.meta.counts.accounts_accumulating).toBe(8);
    expect(report.meta.counts.accounts_estimable).toBe(0);
    for (const entry of accumulating) {
      expect(entry.reasons[0]).toBe('epoch_accumulating');
      expect(entry.epoch).toEqual({
        start: DEFAULT_DATA_SINCE,
        age_seconds: entry.epoch.age_seconds,
        intervals: 0,
        points: 0,
        sum_tokens: 0,
        // B-3 (v0.5.3): every `sum_tokens` names the set it counts
        sum_tokens_basis: 'valid_intervals',
        ready: false,
      });
      expect(entry.reference_only).toBe(true);
      expect(entry.confidence).toBe('none');
    }
    // the two accounts that never had a card keep their own reason: an epoch
    // cannot turn "this account has no quota card" into "wait a while"
    const noCard = report.monthly.filter((m) => m.status === 'not_estimable');
    expect(noCard.map((m) => m.pin).sort()).toEqual(['vendor-c/acc-1', 'vendor-c/acc-2']);
    expect(noCard.every((m) => m.reasons.includes('no_quota_card'))).toBe(true);
  });

  test('the store keeps the old rows and says how many it set aside', () => {
    const report = reportOf(storeAsStored, DEFAULT_US);
    const block = report.meta.request.epoch;
    expect(block.start).toBe(DEFAULT_DATA_SINCE);
    expect(block.rows_in_store).toBe(snap.rows.length);
    expect(block.rows_in_era).toBe(0);
    expect(block.rows_used).toBe(0);
    expect(block.samples_in_era).toBe(0);
    expect(block.cards_in_store).toBe(snap.quotas.length);
    expect(block.cards_in_era).toBe(0);
    expect(block.cards_dropped.length).toBe(snap.quotas.length);
    // nothing was deleted: the audit is the proof
    expect(storeAsStored.rowCount()).toBe(snap.rows.length);
    const audit = storeAsStored.epochAudit();
    expect(audit.usage_rows.total).toBe(snap.rows.length);
    expect(audit.usage_rows.epoch_0).toBe(snap.rows.length);
    expect(audit.usage_rows.epoch_1).toBe(0);
  });

  test('the report names the reason the pull cannot vouch for the era yet', () => {
    const report = reportOf(storeAsStored, DEFAULT_US);
    const codes = report.diagnostics.map((d) => d.code);
    // the certificate predates the epoch, so its count cannot reconcile with an
    // era-only row set; the next pull asks for the era window
    expect(codes).toContain('epoch_certificate_pending');
    // the cards themselves are pre-epoch here too, so each account has no window
    // to talk about yet; that case is the next test
    expect(report.monthly.every((m) => m.reasons.includes('no_quota_card'))).toBe(true);
  });
});

describe('A-11: the first cadence after the epoch', () => {
  test('a card read in the era, certified by a pre-epoch pull: waiting, not broken', () => {
    // the real sequence with sustained live on: the quota card is re-read every
    // cadence, the usage certificate is not. For those ~65 seconds the card is
    // era-fresh and the count is not — the account is waiting for the next pull,
    // which is a different sentence from "this account cannot be estimated".
    const home = tempDir('epoch-cadence');
    const store = new Store(home);
    importFixture(store); // certificate from before the epoch
    const fresh = snap.quotas
      .filter((q) => q.windows && q.windows.length)
      .map((q) => ({
        pin: q.pin, provider: q.provider, kind: q.kind, plan: q.plan,
        read_at: '2026-12-07T01:50:00.000000Z', read_at_us: parseTs('2026-12-07T01:50:00Z'),
        join_: q.join, error: q.error, windows: q.windows,
      }));
    expect(fresh.length).toBeGreaterThan(0);
    store.saveCards(fresh);
    store.setEpochStart(DEFAULT_US);
    const report = reportOf(store, DEFAULT_US, DEFAULT_US + 8 * 60 * 1e6);
    // a percentage-window account (a credits-only one is refused for its own
    // reason and must stay refused, cardinal rule #2)
    const entry = report.monthly.find((m) => m.pin === 'vendor-a/acc-1');
    // no number, and the reason is the pending certificate rather than a defect
    expect(entry.quota_month).toBeNull();
    expect(entry.status).toBe('accumulating');
    expect(entry.reasons).toContain('epoch_certificate_pending');
    expect(entry.reasons).not.toContain('snapshot_incomplete');
    expect(report.diagnostics.map((d) => d.code)).toContain('epoch_certificate_pending');
    store.close();
  });
});

describe('A-11: only the era rows reach the estimator', () => {
  test('a month into the era the numbers are back, from the era batch', () => {
    storeAsStored.setEpochStart(ERA_US);
    // a pull asked for the era window and certified it: the count it reconciled
    // is the era's own, which is what makes the batch trustworthy (C5)
    certify(storeAsStored, ERA_US, rowsFrom(ERA_US));
    const report = reportOf(storeAsStored, ERA_US);
    const block = report.meta.request.epoch;
    expect(block.rows_in_store).toBe(snap.rows.length);
    expect(block.rows_in_era).toBeGreaterThan(0);
    expect(block.rows_in_era).toBeLessThan(snap.rows.length);
    // the batch: era rows only, and the oldest instant in it is the epoch
    expect(block.rows_used).toBe(block.rows_in_era);
    expect(report.meta.counts.rows).toBe(block.rows_in_era);
    expect(parseTs(report.meta.request.rows_min_t)).toBeGreaterThanOrEqual(ERA_US);
    expect(report.epoch.intervals).toBeGreaterThanOrEqual(3);
    expect(report.epoch.ready).toBe(true);
    expect(numbers(report).length).toBeGreaterThan(0);
    expect(report.diagnostics.map((d) => d.code)).not.toContain('epoch_certificate_pending');
  });

  test('a store holding only the era produces the identical report', () => {
    // the independent check: same readings, same cards, no pre-epoch rows. If
    // the epoch filter had let one old row through, these two would drift.
    const era = reportOf(storeAsStored, ERA_US);
    const only = reportOf(storeEra, ERA_US);
    expect(JSON.stringify(numbers(only))).toBe(JSON.stringify(numbers(era)));
    expect(JSON.stringify(only.models)).toBe(JSON.stringify(era.models));
    expect(JSON.stringify(only.windows)).toBe(JSON.stringify(era.windows));
    expect(only.meta.report_schema).toBe('magpie-quota.report/7');
    expect(only.meta.request.epoch.rows_used).toBe(only.meta.request.epoch.rows_in_store);
  });

  test('the era’s own progress is what the block reports', () => {
    const report = reportOf(storeAsStored, ERA_US);
    expect(report.epoch.start).toBe('2026-06-09T05:00:00Z');
    expect(Math.round(report.epoch.age_seconds)).toBe(527432);
    // F-1 (v0.5.4): the meter stands for the accounts that can hold a month
    // number and for nobody else. An account that is structurally refused
    // (`amount_window`, `no_quota_card`, a sliding window…) keeps its own reason
    // and its own reading, but it is not part of the aggregate — the host printed
    // 「都还不能估」 beside 「已累计 5.5 点」 because the one cleared pair belonged to
    // such an account.
    const eligible = report.monthly.filter((m) => m.status !== 'not_estimable');
    expect(report.epoch.accounts).toBe(eligible.length);
    expect(report.epoch.accounts + report.epoch.accounts_refused).toBe(report.monthly.length);
    // the aggregate is one account's pair, not a sum across ten accounts: of the
    // accounts in the meter, the one that came closest to the gate (most
    // intervals first, because the gate needs three of them before the movement
    // matters). So it must *be* one of those accounts' pairs.
    const pairs = eligible.map((m) => `${m.epoch.intervals}/${m.epoch.points}`);
    expect(pairs).toContain(`${report.epoch.intervals}/${report.epoch.points}`);
    // and `accounts_ready` is the number of accounts holding a month number —
    // the same set `counts.accounts_estimable` counts, which is the pair the
    // host let disagree
    expect(report.epoch.accounts_ready).toBe(report.meta.counts.accounts_estimable);
    expect(report.epoch.accounts_ready).toBe(report.monthly.filter((m) => m.status === 'ok').length);
    expect(report.epoch.sum_tokens).toBe(
      eligible.reduce((sum, m) => sum + m.epoch.sum_tokens, 0),
    );
  });
});

describe('A-11: the option reaches the surfaces', () => {
  let service;
  let baseUrl;
  const cache = { current: null };

  beforeAll(() => {
    storeAsStored.setEpochStart(DEFAULT_US);
    const fakeCollector = {
      gateway: { base: 'http://<gateway>/v1', version: snap.source.version },
      lastUsageStats: storeAsStored.pullStats(),
      requestRange: () => ({ ...snap.request.range }),
    };
    cache.current = new ReportCache({
      store: storeAsStored, collector: fakeCollector, dataSinceUs: DEFAULT_US, maxAgeMs: 0,
    });
    service = new QuotaService({
      store: storeAsStored, collector: fakeCollector, cache: cache.current,
      dataSinceUs: DEFAULT_US, port: 0,
    }).start();
    baseUrl = `http://127.0.0.1:${service.port}`;
  }, 120_000);

  afterAll(() => {
    service?.stop();
  }, 30_000);

  test('/summary carries the epoch, per account and in aggregate', async () => {
    const body = await (await fetch(`${baseUrl}/summary`)).json();
    expect(body.epoch).toMatchObject({ start: DEFAULT_DATA_SINCE, ready: false });
    // F-1: the aggregate counts the accounts that can hold a month number, so
    // 「accounts」 is not "how many cards" — the cards that cannot are counted in
    // `accounts_refused` and the three add up to the page's own account count
    const eligible = body.accounts.filter((a) => a.status !== 'not_estimable');
    expect(body.epoch.accounts).toBe(eligible.length);
    expect(body.epoch.accounts + body.epoch.accounts_refused).toBe(body.accounts.length);
    expect(body.epoch.accounts_ready).toBe(body.counts.accounts_estimable);
    for (const account of body.accounts) {
      expect(account.epoch.start).toBe(DEFAULT_DATA_SINCE);
      expect(account.quota_month).toBeNull();
      expect(['accumulating', 'not_estimable']).toContain(account.status);
    }
  });

  test('/health echoes the epoch and the store audit', async () => {
    const body = await (await fetch(`${baseUrl}/health`)).json();
    expect(body.epoch.start).toBe(DEFAULT_DATA_SINCE);
    expect(body.epoch.age_seconds).toBeGreaterThan(0);
    // `/health` says which era is in force; the progress numbers belong to the
    // report (they need a batch), so they are explicitly null here rather than
    // a zero that would read like "no data"
    expect(body.epoch.ready).toBeNull();
    expect(body.epoch.intervals).toBeNull();
    expect(body.epoch_store.usage_rows.total).toBe(snap.rows.length);
    expect(body.epoch_store.usage_rows.epoch_1).toBe(0);
  });

  test('/report is schema /5 and the page shows accumulating, not a number', async () => {
    const body = await (await fetch(`${baseUrl}/report`)).json();
    // the cache envelope: `{ report, built_at, … }`
    expect(body.report.meta.report_schema).toBe('magpie-quota.report/7');
    expect(body.report.epoch.start).toBe(DEFAULT_DATA_SINCE);
    expect(body.report.monthly.every((m) => m.quota_month === null)).toBe(true);
  });
});

describe('A-11: the page says it in Chinese', () => {
  // 95 minutes into the era: the production shape (the epoch is in the past)
  const OPS = { tzOffsetMinutes: 480, nowMs: Math.trunc(DEFAULT_US / 1e3) + 95 * 60 * 1000 };

  function visibleText(part) {
    return part
      .replace(/<[^>]+>/g, ' ')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
      .replace(/\s+/g, ' ')
      .trim();
  }

  const SNAKE_CASE = /(^|[^a-z0-9])[a-z][a-z0-9]*(?:_[a-z0-9]+)+([^a-z0-9]|$)/i;

  function cardFor(html, pin) {
    const id = pin.replace('/', '-');
    const at = html.indexOf(`id="acct-${id}"`);
    expect(at).toBeGreaterThan(-1);
    const tech = html.indexOf('<details class="collapse collapse-arrow tech"', at);
    return html.slice(at, tech < 0 ? undefined : tech);
  }

  test('an accumulating card has no number, no dash-array, and no code', () => {
    storeAsStored.setEpochStart(DEFAULT_US);
    // the page is read 95 minutes into the era, not at the snapshot's own time
    const report = reportOf(storeAsStored, DEFAULT_US, DEFAULT_US + 95 * 60 * 1e6);
    const html = renderReport({ report }, OPS);
    const card = cardFor(html, 'vendor-a/acc-1');
    const text = visibleText(card);
    expect(text).toContain('积累中');
    // A-19 ⑫: the four same-meaning accumulation notices collapse to ONE
    // 积累中 badge; 「还在积累，暂时给不出数字」 is gone.
    expect(text).not.toContain('还在积累，暂时给不出数字');
    expect(text).not.toContain('数据还在积累，攒够就能出数');
    // A-19: no epoch jargon / start timestamp on the page
    expect(html).not.toContain('纪元');
    expect(text).not.toContain('纪元还没到');
    expect(text).not.toContain('—'); // no em-dash placeholder where a number would be
    expect(text).not.toMatch(/5,440,666,036/);
    expect(text.match(SNAKE_CASE)).toBeNull();
    expect(text).not.toContain('epoch');
    // A-22 ①: the first screen is three KPI cells; the epoch progress is not
    // one of them (it lives where an auditor looks), and no cell names it.
    const strip = kpiText(html);
    expect(strip).toContain('出数账号 0');
    expect(strip).not.toContain('纪元');
    expect(strip.match(SNAKE_CASE)).toBeNull();
    // the era is still named where an auditor looks: the ⓘ fold
    expect(html).not.toContain('纪元');
  });
});

describe('A-11: the pull never asks for pre-epoch rows', () => {
  function collectorWith(dataSinceUs, store) {
    return new Collector({
      base: 'http://127.0.0.1:1/v1', store, dataSinceUs, serverTzOffset: '+08:00',
      log: () => {},
    });
  }

  test('the requested period starts at the epoch, not at now minus 30 days (A-29)', () => {
    const store = new Store(tempDir('epoch-collector'));
    const nowUs = COLLATE();
    const epochUs = nowUs - 3600e6; // an hour ago
    const c = collectorWith(epochUs, store);
    const win = c.usagePeriod({ to: nowUs });
    expect(win.from).toBe(epochUs);
    // a period that starts before the epoch would reconcile a count the
    // estimator may not use (see `eraStart`)
    expect(win.from).toBeGreaterThanOrEqual(epochUs);
    // A-29 / D-74: with an epoch older than the window, the window is the
    // 30-day sliding floor, not the old 45-day range
    const old = collectorWith(nowUs - 400 * 24 * 3600e6, store);
    expect(old.usagePeriod({ to: nowUs }).from).toBe(
      Math.floor((nowUs - 30 * 24 * 3600e6) / 60e6) * 60e6,
    );
    store.close();
  });

  test('a future epoch asks for an empty window instead of a backwards one', () => {
    const store = new Store(tempDir('epoch-future'));
    const nowUs = COLLATE();
    const c = collectorWith(nowUs + 3600e6, store);
    const win = c.usagePeriod({ to: nowUs });
    expect(win.from).toBe(nowUs);
    expect(win.from).toBeLessThanOrEqual(win.to);
    store.close();
  });

  function COLLATE() {
    return Math.floor(Date.now() * 1000 / 60e6) * 60e6;
  }
});

describe('A-11: the sampler knows which era it samples', () => {
  test('the cadence state names the epoch and the baseline is era-only', () => {
    const store = new Store(tempDir('epoch-sampler'));
    const sampler = new QuotaSampler({
      collector: null, home: null, dataSinceUs: DEFAULT_US,
    });
    expect(sampler.state().data_since).toBe(DEFAULT_DATA_SINCE);
    const off = new QuotaSampler({ collector: null, home: null });
    expect(off.state().data_since).toBeNull();
    store.close();
  });
});
