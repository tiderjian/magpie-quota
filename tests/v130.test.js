// v1.3.0 — A-24 / D-69 (SPEC 759a6b2): the account cards show the REAL
// account name. The gateway's `/v1/magpie/accounts` carries `user`/`label`
// for `kind === 'account'` entries (a conversational account has no key to
// leak), while `kind === 'key` labels stay masked and must NOT travel. The
// chain is additive end to end:
//
//   aliasAccounts() -> accounts.display_name (column, idempotent migration)
//     -> buildSnapshot's accountsOut -> estimateForPage's report.accounts
//     -> the three card headers (token / credit / read-failed)
//
// The golden path is untouched: `estimate()` (the pure converter the Python
// baseline compares) never asks for detail, so the reference report keeps
// byte-for-byte shape and its four headline numbers cannot move.
import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { aliasAccounts } from '../src/snapshot.js';
import { Store } from '../src/store.js';
import { buildSnapshot } from '../src/snapshot.js';
import { estimate, estimateForPage } from '../src/estimate.js';
import { mergeConfig } from '../src/config.js';
import { renderReport } from '../src/render.js';
import { loadGolden, visible } from './helpers.js';

const OPTS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-09T12:00:00Z') };
const NAMES = ['账号戊', '账号甲', '账号丁', '账号丙', '账号乙'];

// the production shape measured on the gateway (A-24's field list): the pin is
// opaque, `user` and `label` carry the real name, and a key account's label is
// the masked key itself. The `id`s are ordered so the Aliaser's numbering
// (provider, then id) assigns acc-1..acc-5 in the measured order — the alias is
// what the whole pipeline keys on, so the fixture must produce it predictably.
function rawAccounts() {
  return [
    { pin: 'vendor-e/d7c5d9f715ad0340', id: '01', provider: 'vendor-e', kind: 'account',
      on: true, plan: 'Free plan', label: '账号戊', user: '账号戊' },
    { pin: 'vendor-e/3ba7ff6d0bba9617', id: '02', provider: 'vendor-e', kind: 'account',
      on: true, plan: 'Free plan', label: '账号甲', user: '账号甲' },
    { pin: 'vendor-e/c86722dac820b1a0', id: '03', provider: 'vendor-e', kind: 'account',
      on: true, plan: 'Free plan', label: '账号丁', user: '账号丁' },
    { pin: 'vendor-e/8636f0c0b4710bd2', id: '04', provider: 'vendor-e', kind: 'account',
      on: true, plan: 'Free plan', label: '账号丙', user: '账号丙' },
    { pin: 'vendor-e/6a01f4a3574004ee', id: '05', provider: 'vendor-e', kind: 'account',
      on: true, plan: 'Free plan', label: '账号乙', user: '账号乙' },
    { pin: 'vendor-b/6d4234fe60e6ee74', id: '06', provider: 'vendor-b', kind: 'account',
      on: true, plan: 'M Plan', label: '账号乙二号', user: '账号乙二号' },
    { pin: 'vendor-a/6d4234fe60e6ee74', id: '07', provider: 'vendor-a', kind: 'key',
      on: true, plan: null, label: 'sk-…ed19' },
    { pin: 'vendor-a/55aa0f19e2b34171', id: '08', provider: 'vendor-a', kind: 'key',
      on: true, plan: null, label: 'sk-…f4c2', user: 'sk-…f4c2' },
  ];
}

// -- 1. aliasAccounts: the field and its rules --------------------------------

describe('A-24 ①: aliasAccounts carries display_name', () => {
  const out = aliasAccounts(rawAccounts());

  test('an account takes its user name', () => {
    const byPin = new Map(out.map((a) => [a.pin, a]));
    // the Aliaser rewrites the pin to its alias; the fixture's ordered ids pin
    // the mapping down (acc-1..acc-5 in the measured order)
    expect(byPin.get('vendor-e/acc-1').display_name).toBe('账号戊');
    expect(byPin.get('vendor-e/acc-2').display_name).toBe('账号甲');
  });

  test('a key account never gets one, even with a label AND a user', () => {
    for (const a of out.filter((x) => x.kind === 'key')) {
      expect(a.display_name).toBeNull();
    }
    const withUser = out.find((a) => a.pin === 'vendor-a/acc-2');
    expect(withUser.display_name).toBeNull();
  });

  test('no user falls back to label; neither is null', () => {
    const rows = [
      { pin: 'x/1', id: '1', provider: 'x', kind: 'account', on: true, label: '只有label' },
      { pin: 'x/2', id: '2', provider: 'x', kind: 'account', on: true },
    ];
    const got = aliasAccounts(rows);
    expect(got.find((a) => a.pin === 'x/acc-1').display_name).toBe('只有label');
    expect(got.find((a) => a.pin === 'x/acc-2').display_name).toBeNull();
  });

  test('a non-string user/label is null, not an object or number', () => {
    const rows = [
      { pin: 'x/1', id: '1', provider: 'x', kind: 'account', on: true, user: 42, label: { o: 1 } },
    ];
    expect(aliasAccounts(rows)[0].display_name).toBeNull();
  });

  test('the alias map itself is untouched (pins, label_alias)', () => {
    const out2 = aliasAccounts(rawAccounts());
    expect(out2.filter((a) => a.kind === 'account').map((a) => a.pin))
      .toEqual(['vendor-e/acc-1', 'vendor-e/acc-2', 'vendor-e/acc-3',
        'vendor-e/acc-4', 'vendor-e/acc-5', 'vendor-b/acc-1']);
    expect(out2[0].label_alias).toBe('acc-1');
  });
});

// -- 2. the store: column, migration, round trip ------------------------------

describe('A-24 ②: the accounts table gains display_name', () => {
  const dirs = [];
  const freshDir = () => {
    const d = mkdtempSync(join(tmpdir(), 'magpie-quota-v130-'));
    dirs.push(d);
    return d;
  };
  // wrap in a cleanup that runs even when a test throws
  const cleanup = () => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); };
  if (typeof afterEach === 'function') afterEach(cleanup); // eslint-disable-line no-undef

  test('a fresh store writes and reads the column back', () => {
    const store = new Store(freshDir());
    store.setAccounts(aliasAccounts(rawAccounts()).map((a) => ({ ...a, updated_us: 1 })));
    const rows = store.accounts();
    const byPin = new Map(rows.map((a) => [a.pin, a]));
    expect(byPin.get('vendor-e/acc-1').display_name).toBe('账号戊');
    expect(byPin.get('vendor-b/acc-1').display_name).toBe('账号乙二号');
    expect(rows.filter((a) => a.kind === 'key').every((a) => a.display_name === null)).toBe(true);
    store.close();
  });

  test('a pre-1.3.0 database is migrated in place, idempotently, rows intact', () => {
    const dir = freshDir();
    // a v1.2.2 store: SCHEMA without display_name, two real rows
    const db = new Database(join(dir, 'quota.db'), { create: true });
    db.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS accounts (
        pin TEXT PRIMARY KEY, provider TEXT, kind TEXT, plan TEXT, on_ INTEGER,
        label_alias TEXT, updated_us INTEGER
      );`);
    db.query(`INSERT INTO accounts (pin, provider, kind, plan, on_, label_alias, updated_us)
      VALUES ('vendor-a/acc-1', 'vendor-a', 'key', NULL, 1, 'acc-1', 123)`).run();
    db.query(`INSERT INTO accounts (pin, provider, kind, plan, on_, label_alias, updated_us)
      VALUES ('vendor-e/acc-1', 'vendor-e', 'account', 'Free plan', 1, 'acc-1', 456)`).run();
    const colsBefore = db.query('PRAGMA table_info(accounts)').all().map((c) => c.name);
    db.close();
    expect(colsBefore).not.toContain('display_name');

    // first open migrates
    const store = new Store(dir);
    const cols1 = store.db.query('PRAGMA table_info(accounts)').all().map((c) => c.name);
    expect(cols1).toContain('display_name');
    const rows1 = store.accounts();
    expect(rows1.length).toBe(2);
    expect(rows1.find((a) => a.pin === 'vendor-e/acc-1').display_name).toBeNull(); // NULL until a pull
    expect(rows1.find((a) => a.pin === 'vendor-e/acc-1').label_alias).toBe('acc-1');

    // the next pull fills it, and the old row's other columns survive
    store.setAccounts([{ pin: 'vendor-e/acc-1', provider: 'vendor-e', kind: 'account',
      plan: 'Free plan', on: true, label_alias: 'acc-1', display_name: '账号戊', updated_us: 789 }]);
    const rows2 = store.accounts();
    expect(rows2.find((a) => a.pin === 'vendor-e/acc-1').display_name).toBe('账号戊');
    expect(rows2.find((a) => a.pin === 'vendor-a/acc-1').kind).toBe('key');
    store.close();

    // second open: idempotent — column still there, no error, no data loss
    const store2 = new Store(dir);
    const cols2 = store2.db.query('PRAGMA table_info(accounts)').all().map((c) => c.name);
    expect(cols2).toContain('display_name');
    expect(store2.accounts().length).toBe(2);
    expect(store2.accounts().find((a) => a.pin === 'vendor-e/acc-1').display_name).toBe('账号戊');
    store2.close();
    // exactly one display_name column — no duplicate ADD
    const check = new Database(join(dir, 'quota.db'), { create: true });
    expect(check.query('PRAGMA table_info(accounts)').all().filter((c) => c.name === 'display_name').length).toBe(1);
    check.close();
  });
});

// -- 3. snapshot → report: additive, golden-shaped ----------------------------

describe('A-24 ②③: display_name travels to the page report, never to the golden one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'magpie-quota-v130-snap-'));
  const store = new Store(dir);
  store.setAccounts(aliasAccounts(rawAccounts()).map((a) => ({ ...a, updated_us: 1 })));
  const snap = buildSnapshot(store, { collectedAtUs: Date.parse('2026-12-09T12:00:00Z') * 1000 });

  test("buildSnapshot's accountsOut carries it", () => {
    const byPin = new Map(snap.accounts.map((a) => [a.pin, a]));
    expect(byPin.get('vendor-e/acc-1').display_name).toBe('账号戊');
    expect(byPin.get('vendor-e/acc-2').display_name).toBe('账号甲');
    expect(byPin.get('vendor-a/acc-1').display_name).toBeNull();
  });

  test('the real name never enters diagnostics, meta or the request block', () => {
    const flat = JSON.stringify({ d: snap.diagnostics, m: snap.meta, r: snap.request });
    for (const name of NAMES) expect(flat).not.toContain(name);
  });

  test('estimateForPage (the store path) carries it; estimate (the golden path) does not', () => {
    const page = estimateForPage(snap, mergeConfig());
    const pure = estimate(snap, mergeConfig());
    const pageByPin = new Map(page.accounts.map((a) => [a.pin, a]));
    expect(pageByPin.get('vendor-e/acc-1').display_name).toBe('账号戊');
    expect(pageByPin.get('vendor-e/acc-2').display_name).toBe('账号甲');
    // the golden shape: the pure converter must NOT have the field at all
    for (const a of pure.accounts) expect('display_name' in a).toBe(false);
    // and neither report leaks the name outside accounts[]
    const pageFlat = JSON.stringify({ d: page.diagnostics, m: page.meta });
    for (const name of NAMES) expect(pageFlat).not.toContain(name);
  });

  test('the four golden headline numbers cannot move (same snapshot, both paths)', () => {
    const a = estimate(snap, mergeConfig());
    const b = estimateForPage(snap, mergeConfig());
    const headline = (r) => Object.fromEntries(
      r.monthly.filter((m) => m.status === 'ok').map((m) => [m.pin, m.quota_month]));
    expect(headline(a)).toEqual(headline(b));
  });

  test('the committed golden report keeps its byte shape: no display_name field', () => {
    const golden = loadGolden();
    for (const a of golden.accounts) expect('display_name' in a).toBe(false);
  });

  store.close();
  rmSync(dir, { recursive: true, force: true });
});

// -- 4. the three card headers -------------------------------------------------

const CREDIT_PIN = 'vendor-e/acc-1';
const FAIL_PIN = 'vendor-e/acc-5';
const CREDIT_ID = 'credit-vendor-e-acc-1';
const FAIL_ID = 'readfailed-vendor-e-acc-5';
const TOKEN_ID = 'acct-vendor-b-acc-1';
const KEY_ID = 'acct-vendor-d-acc-1';
const ERR401 = 'vendor-e refused this account sign-in (401); refresh token revoked';

function displayReport() {
  const r = structuredClone(loadGolden());
  const byPin = new Map(r.accounts.map((a) => [a.pin, a]));
  // token card: vendor-d/acc-1 is a key account — give the OTHER estimable
  // account vendor-b/acc-1 (kind account) the name, and keep a key account
  // named too, to prove key cards do not change.
  byPin.get('vendor-b/acc-1').display_name = '账号乙二号';
  byPin.get('vendor-d/acc-1').display_name = null; // key: stays the pin
  byPin.get('vendor-e/acc-1').display_name = '账号戊';
  byPin.get('vendor-e/acc-2').display_name = '账号甲';
  byPin.get('vendor-e/acc-3').display_name = '账号丁';
  byPin.get('vendor-e/acc-4').display_name = '账号丙';
  r.diagnostics.push({ code: 'window_failed', level: 'error', pin: FAIL_PIN, detail: ERR401 });
  r.accounts.push({ pin: FAIL_PIN, provider: 'vendor-e', kind: 'account', on: true,
    plan: 'Free plan', label_alias: 'acc-5', display_name: '账号乙' });
  r.monthly.push({
    pin: FAIL_PIN, status: 'not_estimable', quota_month: null, quota_month_low: null,
    quota_month_high: null, reasons: ['window_failed', 'primary_window_unusable'],
    confidence: 'none', reference_only: true, source_mult: null, basis_window: null,
  });
  return r;
}

function cardSection(html, id) {
  const at = html.indexOf(`id="${id}"`);
  expect(at).toBeGreaterThan(-1);
  const start = html.lastIndexOf('<div class="collapse', at);
  const next = html.indexOf('<div class="collapse collapse-arrow card', start + 10);
  const end = Math.min(next < 0 ? html.length : next, html.indexOf('</main>', start));
  return html.slice(start, end < 0 ? html.length : end);
}
const layer1 = (card) => card.slice(
  card.indexOf('<div class="collapse-title'), card.indexOf('<div class="collapse-content'));

describe('A-24 ③: the three card headers lead with the real name', () => {
  const PAGE = renderReport({ report: displayReport(), caveats: [] }, OPTS);

  test('credit card: name leads, alias rides the second line', () => {
    const one = layer1(cardSection(PAGE, CREDIT_ID));
    expect(one).toContain('class="acct-name min-w-0 truncate text-base font-semibold sm:text-xl">账号戊<');
    const text = visible(one);
    expect(text).toContain('账号戊');
    expect(text).toContain('按量积分 · vendor-e · acc-1');
  });

  test('read-failed card: name leads, alias visible, guidance unchanged', () => {
    const one = layer1(cardSection(PAGE, FAIL_ID));
    expect(one).toContain('>账号乙<');
    const text = visible(one);
    expect(text).toContain('账号乙');
    expect(text).toContain('vendor-e · acc-5');
    expect(text).toContain('读取失败，需要在 magpie 重新登录该账号');
  });

  test('token card (a named account): name leads, alias in the identity line', () => {
    const one = layer1(cardSection(PAGE, TOKEN_ID));
    const text = visible(one);
    expect(text).toContain('账号乙二号');
    expect(text).toContain('vendor-b · acc-1');
  });

  test('a key account with no display_name keeps the pin as its title, no alias line', () => {
    const one = layer1(cardSection(PAGE, KEY_ID));
    expect(one).toContain('>vendor-d/acc-1<');
    const text = visible(one);
    expect(text).not.toContain(' · vendor-d · acc-1'); // no duplicated alias
  });

  test('a report WITHOUT display_name (the golden fixture) renders exactly as before', () => {
    const plain = renderReport({ report: loadGolden(), caveats: [] }, OPTS);
    for (const name of NAMES) expect(plain).not.toContain(`>${name}<`);
    expect(visible(cardSection(plain, CREDIT_ID))).toContain(CREDIT_PIN);
  });

  test('all five production names are visible on one page', () => {
    const text = visible(PAGE);
    for (const name of ['账号戊', '账号甲', '账号丁', '账号丙', '账号乙']) {
      expect(text).toContain(name);
    }
  });

  test('narrow-screen layout: every card header is nowrap + truncate + shrink-0 badge', () => {
    for (const id of [CREDIT_ID, FAIL_ID, TOKEN_ID]) {
      const one = layer1(cardSection(PAGE, id));
      expect(one).toContain('flex flex-nowrap items-center gap-2');
      expect(one).toContain('min-w-0 truncate');
      // the badge is a complete literal with shrink-0, whatever its colour
      expect(one).toMatch(/<span class="badge (?:badge-\S+ ok|badge-\S+ warn|badge-\S+ muted|badge-error|badge-ghost) shrink-0 whitespace-nowrap">/);
    }
  });
});

// -- 5. the masked key never becomes a display name ----------------------------

describe('A-24 ④: the masked key label does not travel', () => {
  test('a key account renders its pin, and the masked label is nowhere on the page', () => {
    const PAGE = renderReport({ report: displayReport(), caveats: [] }, OPTS);
    expect(PAGE).not.toContain('sk-');
    const one = layer1(cardSection(PAGE, KEY_ID));
    expect(one).toContain('>vendor-d/acc-1<');
  });
});
