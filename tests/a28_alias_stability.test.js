// A-28 / D-73 (SPEC 3c59ade): account aliases are stable for the life of a
// gateway pin, not for one account set.
//
// Before v1.4.4 `Aliaser` numbered accounts by sorting the live list every
// cycle. On 2026-12-18 05:22 UTC a new vendor-d key (smallest id) shifted
// acc-1/2/3 and mixed one account's history with another's. The fix persists
// `account_aliases(pin, alias, provider, first_seen_us, last_seen_us)`:
//   - seed once by the old sort rule (so an upgraded DB keeps its page aliases);
//   - existing pin -> its alias forever, last_seen_us refreshed;
//   - new pin -> max used suffix + 1, never a disappeared pin's number;
//   - disappeared pin -> row stays, last_seen_us frozen;
//   - an account-set change appends one `accounts_changed` event (aliases only);
//   - the raw gateway pin exists only in `account_aliases`, never in events,
//     meta, logs, reports or the page;
//   - `tools/reset-alias.mjs <db> <alias>...` deletes only the named aliases'
//     rows from the four data tables, repeatably, and appends `alias_reset`.

import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Collector } from '../src/collect.js';
import { Client } from '../src/fetch.js';
import { Aliaser, aliasAccounts, attribute, projectRow } from '../src/snapshot.js';
import { Store } from '../src/store.js';
import { fmtTs, parseTs } from '../src/time.js';
import { REPO } from './helpers.js';

const MIN = 60 * 1e6;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW_US = Date.UTC(2026, 11, 21, 12, 0, 0) * 1000;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json' },
  });
}

/** Minimal gateway: dynamic accounts, a quota list and ledger rows by period. */
class AliasGateway {
  constructor() {
    this.accounts = [];
    this.quotas = [];
    this.rows = [];
    this.calls = [];
  }

  periodRows(period) {
    const [a, b] = period.split('..').map((x) => parseTs(`${x}:00Z`));
    return this.rows.filter((r) => {
      const t = parseTs(r.t);
      return t >= a && t <= b;
    });
  }

  fetch = async (url) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/v1/, '');
    if (path === '/magpie/accounts') return json({ data: this.accounts });
    if (path === '/magpie/quotas') return json({ data: this.quotas });
    if (path === '/magpie/quotas/history') return json({ data: [] });
    if (path === '/magpie/usage/requests') {
      const period = u.searchParams.get('period') || '';
      const limit = Math.min(Number(u.searchParams.get('limit') || 500), 500);
      const offset = Number(u.searchParams.get('offset') || 0);
      const rows = this.periodRows(period);
      this.calls.push({ period, limit, offset, rows: rows.length });
      return json({ period, rows: rows.slice(offset, offset + limit),
        total: rows.length, limit, offset });
    }
    return json({ name: 'magpie', version: 'test' });
  };
}

const acct = (id, label) => ({
  provider: 'vendor-d', id, pin: `raw-${id}`, kind: 'key', label, on: true,
});

function quota(user, nowUs = NOW_US) {
  return {
    provider: 'vendor-d', user, kind: 'key', readAt: fmtTs(nowUs),
    windows: [{ name: 'Month', used: 40, remaining: 60, limit: null, unit: null,
      resetsAt: fmtTs(nowUs + 5 * DAY) }],
  };
}

function row(keyId, tag, tUs) {
  return {
    k: tag, t: fmtTs(tUs), provider: 'vendor-d', providerKeyId: keyId,
    model: tag, in: 10, out: 2, status: 200,
  };
}

const cleanups = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function makeCollector(gw, { clock = null, store = null, home = null } = {}) {
  const dir = home || mkdtempSync(join(tmpdir(), 'magpie-quota-a28-'));
  const s = store || new Store(dir);
  const logs = [];
  const client = new Client({
    base: 'http://127.0.0.1:9/v1', key: '', timeout: 5, retries: 0,
    fetchImpl: gw.fetch, sleep: async () => {},
  });
  const collector = new Collector({
    base: 'http://127.0.0.1:9/v1', key: '', store: s, client, log: (m) => logs.push(m),
    serverTzOffset: '+00:00', pagination: 'offset', clock,
  });
  cleanups.push(() => {
    try { s.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  });
  return { home: dir, store: s, collector, logs };
}

function eventsOf(home) {
  const p = join(home, 'events.jsonl');
  if (!existsSync(p)) return [];
  return readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

describe('A-28 / D-73: a new gateway pin never renumbers existing aliases', () => {
  test('insert C with the smallest id: A/B keep their aliases, C gets a new one, samples do not mingle', async () => {
    const gw = new AliasGateway();
    let nowUs = NOW_US;
    gw.accounts = [acct('b', 'beta'), acct('c', 'gamma')];
    gw.quotas = [quota('beta')];
    gw.rows = [row('b', 'u-b', NOW_US - 10 * MIN)];
    const ctx = makeCollector(gw, { clock: () => nowUs });

    const first = await ctx.collector.cycle();
    expect(first.errors).toEqual([]);
    expect(ctx.collector.aliaser.forPin('raw-b')).toBe('vendor-d/acc-1');
    expect(ctx.collector.aliaser.forPin('raw-c')).toBe('vendor-d/acc-2');
    expect(ctx.store.accounts().map((a) => a.pin).sort())
      .toEqual(['vendor-d/acc-1', 'vendor-d/acc-2']);
    expect(ctx.store.db.query('SELECT pin FROM usage_rows WHERE model = ?').get('u-b').pin)
      .toBe('vendor-d/acc-1');
    expect(ctx.store.cardsForEstimate().map((c) => c.pin)).toEqual(['vendor-d/acc-1']);

    // the incident: C has id 'a', so sorting the live list would make it acc-1
    // and shift beta to acc-2 and gamma to acc-3
    gw.accounts = [acct('a', 'alpha'), acct('b', 'beta'), acct('c', 'gamma')];
    gw.quotas = [quota('alpha', NOW_US), quota('beta', NOW_US)];
    gw.rows.push(row('a', 'u-a', NOW_US - 20 * 1e6));
    const second = await ctx.collector.cycle();
    expect(second.errors).toEqual([]);

    expect(ctx.collector.aliaser.forPin('raw-b')).toBe('vendor-d/acc-1');
    expect(ctx.collector.aliaser.forPin('raw-c')).toBe('vendor-d/acc-2');
    expect(ctx.collector.aliaser.forPin('raw-a')).toBe('vendor-d/acc-3');

    const map = Object.fromEntries(
      ctx.store.accountAliases().map((r) => [r.pin, r.alias]),
    );
    expect(map).toEqual({
      'raw-a': 'vendor-d/acc-3',
      'raw-b': 'vendor-d/acc-1',
      'raw-c': 'vendor-d/acc-2',
    });
    expect(ctx.store.accounts().map((a) => a.pin).sort())
      .toEqual(['vendor-d/acc-1', 'vendor-d/acc-2', 'vendor-d/acc-3']);

    // the old row/card stay with beta's alias; alpha's new row/card land on acc-3
    expect(ctx.store.db.query('SELECT pin FROM usage_rows WHERE model = ?').get('u-b').pin)
      .toBe('vendor-d/acc-1');
    expect(ctx.store.db.query('SELECT pin FROM usage_rows WHERE model = ?').get('u-a').pin)
      .toBe('vendor-d/acc-3');
    const cards = ctx.store.cardsForEstimate().map((c) => c.pin).sort();
    expect(cards).toEqual(['vendor-d/acc-1', 'vendor-d/acc-3']);
    const samplePins = ctx.store.db.query(
      'SELECT DISTINCT pin FROM quota_samples ORDER BY pin',
    ).all().map((r) => r.pin);
    expect(samplePins).toEqual(['vendor-d/acc-1', 'vendor-d/acc-3']);
  });

  test('a disappeared pin keeps its row and number; a new pin gets max+1 and the old pin keeps acc-1 on return', async () => {
    const gw = new AliasGateway();
    let nowUs = NOW_US;
    const clock = () => nowUs;
    gw.accounts = [acct('b', 'beta'), acct('c', 'gamma')];
    const ctx = makeCollector(gw, { clock });

    await ctx.collector.refreshAccounts();
    const firstB = ctx.store.accountAliases().find((r) => r.pin === 'raw-b');
    expect(firstB).toMatchObject({
      alias: 'vendor-d/acc-1', provider: 'vendor-d',
      first_seen_us: NOW_US, last_seen_us: NOW_US,
    });

    // beta disappears
    nowUs = NOW_US + HOUR;
    gw.accounts = [acct('c', 'gamma')];
    await ctx.collector.refreshAccounts();
    const goneB = ctx.store.accountAliases().find((r) => r.pin === 'raw-b');
    expect(goneB.alias).toBe('vendor-d/acc-1');
    expect(goneB.last_seen_us).toBe(NOW_US); // frozen while absent
    expect(ctx.store.accountAliases().length).toBe(2);

    // new pins arrive while acc-1 is absent: one with the smallest id ('a')
    nowUs = NOW_US + 2 * HOUR;
    gw.accounts = [acct('a', 'alpha'), acct('c', 'gamma'), acct('d', 'delta')];
    await ctx.collector.refreshAccounts();
    const aliasOf = (pin) => ctx.store.accountAliases().find((r) => r.pin === pin)?.alias;
    expect(aliasOf('raw-a')).toBe('vendor-d/acc-3');
    expect(aliasOf('raw-d')).toBe('vendor-d/acc-4');
    expect(aliasOf('raw-a')).not.toBe('vendor-d/acc-1');
    expect(aliasOf('raw-c')).toBe('vendor-d/acc-2');

    // beta returns with the same pin: same alias, first_seen kept, last_seen moved
    nowUs = NOW_US + 3 * HOUR;
    gw.accounts = [acct('b', 'beta'), acct('c', 'gamma'), acct('a', 'alpha'), acct('d', 'delta')];
    await ctx.collector.refreshAccounts();
    const backB = ctx.store.accountAliases().find((r) => r.pin === 'raw-b');
    expect(backB.alias).toBe('vendor-d/acc-1');
    expect(backB.first_seen_us).toBe(NOW_US);
    expect(backB.last_seen_us).toBe(NOW_US + 3 * HOUR);
    expect(aliasOf('raw-a')).toBe('vendor-d/acc-3');
    expect(aliasOf('raw-d')).toBe('vendor-d/acc-4');
    expect(new Set(ctx.store.accountAliases().map((r) => r.alias)).size).toBe(4);

    // three set changes -> three events, each with providers + alias lists and
    // no raw pin anywhere in events / meta / other tables / logs
    const events = eventsOf(ctx.home);
    const changed = events.filter((e) => e.event === 'accounts_changed');
    expect(changed.length).toBe(3);
    expect(changed[0].provider).toBe('vendor-d');
    expect(changed[0].providers).toEqual(['vendor-d']);
    expect(changed[0].by_provider[0]).toEqual({
      provider: 'vendor-d', aliases: ['vendor-d/acc-2'],
    });
    expect(changed[0].removed).toEqual(['vendor-d/acc-1']);
    expect(changed[1].added).toEqual(['vendor-d/acc-3', 'vendor-d/acc-4']);
    expect(changed[2].added).toEqual(['vendor-d/acc-1']);
    for (const e of events) {
      const text = JSON.stringify(e);
      expect(text).not.toContain('raw-a');
      expect(text).not.toContain('raw-b');
      expect(text).not.toContain('raw-c');
      expect(text).not.toContain('raw-d');
    }
    const rawPins = ['raw-a', 'raw-b', 'raw-c', 'raw-d'];
    const metaDump = JSON.stringify(ctx.store.db.query('SELECT k, v FROM meta').all());
    const accountsDump = JSON.stringify(ctx.store.accounts());
    const logsDump = JSON.stringify(ctx.logs);
    for (const rawPin of rawPins) {
      expect(metaDump).not.toContain(rawPin);
      expect(accountsDump).not.toContain(rawPin);
      expect(logsDump).not.toContain(rawPin);
      for (const table of ['usage_rows', 'quota_samples', 'credit_samples', 'quota_cards']) {
        const dump = JSON.stringify(ctx.store.db.query(`SELECT * FROM ${table}`).all());
        expect(dump).not.toContain(rawPin);
      }
    }
    expect(statSync(join(ctx.home, 'events.jsonl')).mode & 0o777).toBe(0o600);
  });

  test('an old database with no mapping table seeds once from the old sort rule and never renumbers', async () => {
    const gw = new AliasGateway();
    const raw = [acct('b', 'beta'), acct('a', 'alpha')];
    const oldAliases = new Aliaser(raw);
    expect(oldAliases.forPin('raw-a')).toBe('vendor-d/acc-1');
    expect(oldAliases.forPin('raw-b')).toBe('vendor-d/acc-2');

    // build the pre-upgrade state: accounts + one sample under the old display
    // names, and NO account_aliases table
    const home = mkdtempSync(join(tmpdir(), 'magpie-quota-a28-legacy-'));
    const oldStore = new Store(home);
    oldStore.setAccounts(aliasAccounts(raw).map((a) => ({ ...a, updated_us: NOW_US })));
    oldStore.addSamples([{ pin: 'vendor-d/acc-1', window: 'Month', at_us: NOW_US - 60e6,
      left: 90, percent: 10, resets_us: null, start_us: null, source: 'poll' }]);
    oldStore.db.exec('DROP TABLE account_aliases');
    oldStore.close();

    // opening with the new code creates the table empty; the first refresh seeds
    const store = new Store(home);
    expect(store.accountAliases()).toEqual([]);
    gw.accounts = raw;
    const ctx = makeCollector(gw, { store, home });
    await ctx.collector.refreshAccounts();
    const seeded = Object.fromEntries(store.accountAliases().map((r) => [r.pin, r.alias]));
    expect(seeded).toEqual({ 'raw-a': 'vendor-d/acc-1', 'raw-b': 'vendor-d/acc-2' });
    expect(store.accounts().map((a) => a.pin).sort())
      .toEqual(['vendor-d/acc-1', 'vendor-d/acc-2']);
    // the pre-upgrade sample still belongs to the same alias
    expect(store.db.query('SELECT pin FROM quota_samples').get().pin)
      .toBe('vendor-d/acc-1');

    // a second round (even with the account list in another order) does not move
    gw.accounts = [acct('a', 'alpha'), acct('b', 'beta')];
    await ctx.collector.refreshAccounts();
    expect(Object.fromEntries(store.accountAliases().map((r) => [r.pin, r.alias])))
      .toEqual(seeded);
  });
});

describe('A-28 / D-73: raw pins stay only in account_aliases; reset-alias is repeatable', () => {
  test('projectRow/attribute attribute a row to the persisted alias even after a set change', async () => {
    const mapping = new Map([['raw-a', 'p/acc-3'], ['raw-b', 'p/acc-1']]);
    const accounts = [
      { provider: 'p', id: 'a', pin: 'raw-a', kind: 'key', label: 'alpha', on: true },
      { provider: 'p', id: 'b', pin: 'raw-b', kind: 'key', label: 'beta', on: true },
    ];
    const aliaser = new Aliaser(accounts, { aliases: mapping });
    const raw = { provider: 'p', providerKeyId: 'a', providerAccount: 'alpha', t: fmtTs(NOW_US),
      model: 'm', in: 1, out: 2, cache_read: 0, cache_write: 0, reasoning: 0, status: 200 };
    const [pin, source] = attribute(raw, aliaser);
    expect(source).toBe('key_id');
    expect(pin).toBe('raw-a');
    const [projected] = projectRow({ ...raw, pin }, aliaser, 'p', source);
    expect(projected.pin).toBe('p/acc-3');
  });

  test('reset-alias deletes only the named aliases across the four tables, keeps the mapping, and writes alias_reset', () => {
    const home = mkdtempSync(join(tmpdir(), 'magpie-quota-a28-reset-'));
    const store = new Store(home);
    cleanups.push(() => {
      try { store.close(); } catch { /* closed */ }
      rmSync(home, { recursive: true, force: true });
    });
    store.syncAccountAliases([
      acct('a', 'alpha'), acct('b', 'beta'),
    ], { nowUs: NOW_US });
    expect(store.accountAliases().length).toBe(2);

    const seedAlias = (pin, tag) => {
      store.upsertRows([{ id: `${tag}-u`, k: `${tag}-u`, t: fmtTs(NOW_US),
        t_us: NOW_US, pin, pin_source: 'key_id', provider: 'vendor-d', model: 'm1',
        in: 1, out: 1, cache_read: null, cache_write: null, reasoning: null, status: 200 }]);
      store.addSamples([{ pin, window: 'Month', at_us: NOW_US, left: 90,
        resets_us: null, start_us: null, percent: 10, source: 'poll' }]);
      store.addCreditSamples([{ pin, window: 'credits', at_us: NOW_US, amount: 1,
        limit: 100, resets_us: null, unit: 'credits', aside: false, source: 'live' }]);
      store.saveCards([{ pin, provider: 'vendor-d', kind: 'key', plan: null,
        read_at: fmtTs(NOW_US), read_at_us: NOW_US, join_: 'exact', error: null,
        windows: [] }]);
    };
    seedAlias('vendor-d/acc-1', 'a');
    seedAlias('vendor-d/acc-2', 'b');
    seedAlias('other/acc-1', 'o');

    const count = (table, pin) => store.db.query(
      `SELECT COUNT(*) AS n FROM ${table} WHERE pin = ?`).get(pin).n;
    const tables = ['usage_rows', 'credit_samples', 'quota_samples', 'quota_cards'];
    const beforeOther = Object.fromEntries(tables.map((t) => [t, count(t, 'vendor-d/acc-2')]));
    for (const t of tables) {
      expect(count(t, 'vendor-d/acc-1')).toBeGreaterThan(0);
      expect(beforeOther[t]).toBeGreaterThan(0);
    }

    const tool = join(REPO, 'tools', 'reset-alias.mjs');
    const first = spawnSync(process.execPath, [tool, home, 'vendor-d/acc-1'], {
      cwd: REPO, encoding: 'utf8',
    });
    expect(first.status).toBe(0);
    const out1 = JSON.parse(first.stdout);
    expect(out1.aliases).toEqual(['vendor-d/acc-1']);
    expect(out1.removed).toBe(4);
    expect(out1.usage_rows).toBe(1);
    expect(out1.quota_samples).toBe(1);
    expect(out1.credit_samples).toBe(1);
    expect(out1.quota_cards).toBe(1);

    // only the named alias lost rows; the other account and the mapping stay
    for (const t of tables) {
      expect(count(t, 'vendor-d/acc-1')).toBe(0);
      expect(count(t, 'vendor-d/acc-2')).toBe(beforeOther[t]);
      expect(count(t, 'other/acc-1')).toBe(1);
    }
    expect(store.accountAliases().map((r) => r.pin).sort())
      .toEqual(['raw-a', 'raw-b']);
    expect(Object.fromEntries(store.accountAliases().map((r) => [r.pin, r.alias])))
      .toEqual({ 'raw-a': 'vendor-d/acc-1', 'raw-b': 'vendor-d/acc-2' });
    let events = eventsOf(home).filter((e) => e.event === 'alias_reset');
    expect(events.length).toBe(1);
    expect(events[0].aliases).toEqual(['vendor-d/acc-1']);
    expect(events[0].removed).toBe(4);
    expect(events[0].removed_by_table).toEqual({
      usage_rows: 1, quota_samples: 1, credit_samples: 1, quota_cards: 1,
    });
    expect(JSON.stringify(events[0])).not.toContain('raw-a');
    expect(JSON.stringify(events[0])).not.toContain('raw-b');

    // repeatable: a second run (through `node`, which re-execs bun) removes 0
    // more rows and appends another alias_reset event; the other alias is untouched
    const second = spawnSync('node', [tool, home, 'vendor-d/acc-1'], {
      cwd: REPO, encoding: 'utf8', env: { ...process.env, BUN: process.execPath },
    });
    expect(second.status).toBe(0);
    const out2 = JSON.parse(second.stdout);
    expect(out2.removed).toBe(0);
    for (const t of tables) {
      expect(count(t, 'vendor-d/acc-2')).toBe(beforeOther[t]);
      expect(count(t, 'other/acc-1')).toBe(1);
    }
    events = eventsOf(home).filter((e) => e.event === 'alias_reset');
    expect(events.length).toBe(2);
    expect(events[1].removed).toBe(0);
  });
});
