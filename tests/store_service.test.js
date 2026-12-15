// Store → snapshot → estimate → HTTP, end to end, on the real snapshot.
//
// This is the layer the golden test cannot see: the same 83k rows go through
// SQLite, the scrubbed snapshot builder and the report cache, and the numbers
// must still be the Python numbers. It also checks the things that would be
// embarrassing rather than wrong: 0700/0600 on the data dir, idempotent
// inserts, and an HTTP surface that is read-only and not readable by another
// origin.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Store } from '../src/store.js';
import { buildReport } from '../src/reportbuild.js';
import { QuotaService } from '../src/service.js';
import { ReportCache } from '../src/reportbuild.js';
import { parseTs } from '../src/time.js';
import { loadGolden, loadSnapshot, diffJson } from './helpers.js';

let home;
let store;
let report;
let service;
let baseUrl;

function importSnapshot(snap) {
  store.setAccounts(snap.accounts.map((a) => ({
    pin: a.pin, provider: a.provider, kind: a.kind, plan: a.plan,
    on: a.on, label_alias: a.label_alias,
  })));
  store.saveCards(snap.quotas.map((q) => ({
    pin: q.pin, provider: q.provider, kind: q.kind, plan: q.plan,
    read_at: q.read_at, read_at_us: parseTs(q.read_at), join_: q.join,
    error: q.error, windows: q.windows,
  })));
  const samples = [];
  for (const h of snap.history) {
    for (const line of h.lines) {
      for (const p of line.points) {
        samples.push({
          pin: h.pin, window: line.name, at_us: parseTs(p.at), left: p.left,
          resets_us: parseTs(p.resets_at), start_us: parseTs(p.start), percent: null,
          source: 'vendor_history',
        });
      }
    }
  }
  store.addSamples(samples);
  store.upsertRows(snap.rows.map((r) => ({
    id: r.k, t: r.t, t_us: parseTs(r.t), pin: r.pin, pin_source: r.pin_source,
    provider: r.provider, model: r.model, in: r.in, out: r.out,
    cache_read: r.cache_read, cache_write: r.cache_write, reasoning: r.reasoning,
    status: r.status,
  })), { nowUs: parseTs(snap.collected_at) });
  store.setMeta('gateway.base', 'http://<gateway>/v1');
  store.setMeta('gateway.version', snap.source.version);
  store.setMeta('request.from', snap.request.range.from);
  store.setMeta('request.to', snap.request.range.to);
  return samples.length;
}

beforeAll(() => {
  const snap = loadSnapshot();
  home = mkdtempSync(join(tmpdir(), 'magpie-quota-test-'));
  store = new Store(home);
  importSnapshot(snap);
  const fakeCollector = {
    gateway: { base: 'http://<gateway>/v1', version: snap.source.version },
    lastUsageStats: {
      total: snap.request.total_reported, rows_fetched: snap.request.rows_fetched,
      deduped: 0, pages: snap.request.pages, limit: snap.request.page_limit,
      pagination: 'keyset', reconciled_by: 'feed', cursor_end_reached: true, deleted: 0,
    },
    requestRange: () => ({ ...snap.request.range }),
  };
  report = buildReport(store, { collector: fakeCollector });
  const cache = new ReportCache({ store, collector: fakeCollector, maxAgeMs: 0 });
  service = new QuotaService({ store, collector: fakeCollector, cache, port: 0 }).start();
  baseUrl = `http://127.0.0.1:${service.port}`;
}, 120_000);

afterAll(() => {
  service.stop();
  store.close();
  rmSync(home, { recursive: true, force: true });
}, 60_000);

describe('store → snapshot → estimate', () => {
  test('the numbers survive the round trip through SQLite unchanged', () => {
    const golden = loadGolden();
    // A-19 / v0.9.1: the store-backed report carries additive display-only
    // `monthly[].intervals_detail`; the pure estimate() golden does not.
    // Strip it from BOTH sides — every priced field must still round-trip.
    const stripDetail = (monthly) => (monthly || []).map((m) => {
      const c = { ...m }; delete c.intervals_detail; return c;
    });
    const hits = diffJson(
      { monthly: stripDetail(golden.monthly), models: golden.models, windows: golden.windows },
      { monthly: stripDetail(report.report.monthly), models: report.report.models, windows: report.report.windows },
      '$', [], 0, 20,
    );
    if (hits.length) throw new Error(`store round trip changed the report:\n  ${hits.join('\n  ')}`);
    expect(hits.length).toBe(0);
  });

  test('row insert is idempotent (the same pull twice does not double-count)', () => {
    const snap = loadSnapshot();
    const before = store.rowCount();
    store.upsertRows(snap.rows.slice(0, 50).map((r) => ({
      id: r.k, t: r.t, t_us: parseTs(r.t), pin: r.pin, pin_source: r.pin_source,
      provider: r.provider, model: r.model, in: r.in, out: r.out, status: r.status,
    })));
    expect(store.rowCount()).toBe(before);
  });

  test('one reading stored twice is kept once, and the vendor start stamp wins', () => {
    const at = 1796524232072466;
    store.addSamples([
      { pin: 'vendor-a/acc-1', window: 'synthetic', at_us: at, left: 50.0, resets_us: null,
        start_us: null, percent: 50.0, source: 'poll' },
      { pin: 'vendor-a/acc-1', window: 'synthetic', at_us: at, left: 50.0, resets_us: at,
        start_us: at - 3600_000000, percent: 50.0, source: 'vendor_history' },
    ]);
    const line = store.historyForEstimate()
      .find((h) => h.pin === 'vendor-a/acc-1').lines.find((l) => l.name === 'synthetic');
    expect(line.points.length).toBe(1);
    expect(line.points[0].start).toBe(at - 3600_000000);
  });

  test('the data dir is 0700 and the database 0600', () => {
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(statSync(store.path).mode & 0o777).toBe(0o600);
  });

  test('the snapshot names the gateway by placeholder, never by address', () => {
    expect(report.report.meta.source.base).toBe('http://<gateway>/v1');
    // the report is stamped with the moment it was built, not with the fixture's
    expect(report.report.meta.collected_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
  });
});

describe('read-only HTTP API', () => {
  const get = async (path, init = {}) => {
    const res = await fetch(`${baseUrl}${path}`, init);
    const text = await res.text();
    return { res, text, json: () => JSON.parse(text) };
  };

  test('/health answers with versions, counts and no key', async () => {
    const { res, json } = await get('/health');
    expect(res.status).toBe(200);
    const h = json();
    expect(h.ok).toBe(true);
    expect(h.rows).toBe(83082);
    expect(h.accounts).toBe(10);
    expect(typeof h.keys).toBe('string');
    expect(JSON.stringify(h)).not.toContain('Bearer');
  });

  test('/summary lists every account with a status and a reason, never a zero', async () => {
    const { res, json } = await get('/summary');
    expect(res.status).toBe(200);
    const s = json();
    expect(s.accounts.length).toBe(10);
    for (const a of s.accounts) {
      if (a.status === 'ok') expect(a.quota_month).toBeGreaterThan(0);
      else {
        expect(a.quota_month).toBeNull();
        expect(a.reasons.length).toBeGreaterThan(0);
      }
    }
    expect(s.counts.accounts_estimable).toBe(4);
  });

  test('/accounts, /models and /intervals serve the same report', async () => {
    const accounts = (await get('/accounts')).json();
    const models = (await get('/models')).json();
    const intervals = (await get('/intervals')).json();
    expect(accounts.monthly.length).toBe(10);
    expect(models.models.length).toBe(report.report.models.length);
    expect(intervals.windows.length).toBe(report.report.windows.length);
    const vendorA = accounts.monthly.find((m) => m.pin === 'vendor-a/acc-1');
    expect(vendorA.quota_month).toBe(977428979.3005);
    expect(intervals.windows.find((w) => w.pin === 'vendor-a/acc-1' && w.name === '7 days')
      .interval.n).toBeGreaterThan(0);
  });

  test('the page is served with a policy naming its own origin, and the CORS grant a sandboxed frame needs', async () => {
    const { res } = await get('/');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const csp = res.headers.get('content-security-policy');
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain(`http://127.0.0.1:${service.port}`);
    // v0.2.6: the page runs in a frame sandboxed to allow-scripts, so its origin
    // is opaque and a module script is fetched in CORS mode. The grant names
    // `null` (the opaque origin) rather than `*`, so a normal site's page is
    // still refused — see src/service.js.
    expect(res.headers.get('access-control-allow-origin')).toBe('null');
    expect(res.headers.get('vary').toLowerCase()).toBe('origin');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  test('a foreign Host is refused (DNS rebinding), writes are refused', async () => {
    const evil = await get('/health', { headers: { Host: 'evil.example' } });
    expect(evil.res.status).toBe(403);
    const post = await get('/health', { method: 'POST' });
    expect(post.res.status).toBe(405);
    expect(post.json().error).toContain('read-only');
  });

  test('an unknown path is a 404 in JSON, not an HTML accident', async () => {
    const { res, json } = await get('/nope');
    expect(res.status).toBe(404);
    expect(json().error).toBe('not found');
  });
});
