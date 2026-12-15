// D-42 #4 / D-41 #3+#6: age and mode are facts, and every surface says them.
//
// The production failure this file exists for is not a wrong number: the
// collector was dead for five hours and the panel kept showing numbers, so a
// reader concluded the accounts "cannot be estimated" instead of "nobody has
// read the ledger since 10:15Z" (ADR-0002 §4.25). So age is computed once
// (`src/freshness.js`) from the newest usage row, and `/health`, `/summary` and
// the panel's first line render that one decision — never their own thresholds,
// never the report's build time.

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { dataFreshness, ageTextZh } from '../src/freshness.js';
import { QuotaService } from '../src/service.js';
import { runtimeSummary } from '../src/runtime.js';
import { renderReport } from '../src/render.js';
import { Store } from '../src/store.js';
import { RUNTIME_DEFAULTS } from '../src/config.js';
import { fmtTs } from '../src/time.js';
import { kpi, loadGolden } from './helpers.js';

const MIN_US = 60 * 1e6;
const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* already gone */ }
  }
}, 60_000);

/** A store holding rows whose newest one is `ageMinutes` old. */
function storeWithRows(ageMinutes, { count = 3 } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'magpie-quota-fresh-'));
  dirs.push(home);
  const store = new Store(home);
  const nowUs = Date.now() * 1000;
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    const t = nowUs - ageMinutes * MIN_US - i * MIN_US;
    rows.push({
      id: `r${i}`, k: `h:${i}`, t: fmtTs(t), t_us: t, pin: 'prov-a/acc-1', pin_source: 'key_id',
      provider: 'prov-a', model: 'm1', in_: 10, out_: 2, cache_read: 0, cache_write: 0,
      reasoning: 0, status: 200,
    });
  }
  store.upsertRows(rows);
  return store;
}

describe('the age of the data, said one way', () => {
  test('three states with numbers, from the newest row and not the build time', () => {
    const fresh = dataFreshness({ store: storeWithRows(2) });
    expect(fresh.state).toBe('fresh');
    expect(fresh.stale).toBe(false);
    expect(fresh.age_seconds).toBeGreaterThan(60);
    expect(fresh.age_seconds).toBeLessThan(5 * 60);
    expect(fresh.sentence).toContain('数据停在');
    expect(fresh.sentence).not.toContain('数据不新');
    expect(fresh.fresh_within_seconds).toBe(RUNTIME_DEFAULTS.freshness.fresh_within_seconds);
    expect(fresh.stale_after_seconds).toBe(RUNTIME_DEFAULTS.freshness.stale_after_seconds);

    const lagging = dataFreshness({ store: storeWithRows(20) });
    expect(lagging.state).toBe('lagging');
    expect(lagging.stale).toBe(false);

    const stale = dataFreshness({ store: storeWithRows(143) });
    expect(stale.state).toBe('stale');
    expect(stale.stale).toBe(true);
    expect(stale.sentence).toContain('数据不新');
    // the phrase a reader sees: minutes, not a code, not a raw timestamp alone
    expect(stale.age_text).toContain('小时');
  });

  test('an empty store says so instead of pretending to be fresh', () => {
    const home = mkdtempSync(join(tmpdir(), 'magpie-quota-fresh-empty-'));
    dirs.push(home);
    const store = new Store(home);
    const f = dataFreshness({ store });
    expect(f.state).toBe('empty');
    expect(f.data_through).toBeNull();
    expect(f.age_seconds).toBeNull();
    expect(f.sentence).toContain('还没有采到');
    expect(f.stale).toBe(false); // nothing to be stale about; "unknown", not "bad"
  });

  test('a half-finished assembly is visible as a resume point', () => {
    const store = storeWithRows(2);
    store.setPending({ period: 'a..b', next_offset: 5000, rows_kept: 5000, total: 108373,
      reason: 'budget_exceeded' });
    const f = dataFreshness({ store });
    expect(f.resume.next_offset).toBe(5000);
    expect(f.resume.total).toBe(108373);
    expect(f.resume.reason).toBe('budget_exceeded');
  });

  test('the phrasing stays human at every magnitude', () => {
    expect(ageTextZh(12)).toBe('不到 1 分钟前');
    expect(ageTextZh(90)).toBe('2 分钟前');
    expect(ageTextZh(3 * 3600)).toBe('3 小时前');
    expect(ageTextZh(3 * 86400)).toBe('3 天前');
    expect(ageTextZh(null)).toBe('时间未知');
  });
});

describe('every surface renders the same decision', () => {
  test('/health carries the freshness block and the pull numbers', () => {
    const store = storeWithRows(200);
    const cache = { get: () => ({ report: { meta: {} } }), cached: null, lastError: null, maxAgeMs: 0 };
    const service = new QuotaService({ store, collector: null, cache, port: 1, log: () => {} });
    const h = service.health();
    expect(h.freshness.state).toBe('stale');
    expect(h.freshness.stale).toBe(true);
    expect(h.freshness.data_through).toBeTruthy();
    expect(h.freshness.age_seconds).toBeGreaterThan(1800);
    expect(h.freshness.stale_after_seconds).toBe(1800);
    // `/health.runtime` is where an operator reads the mode; a null runtime
    // says "this process did not describe itself", not a fabricated default
    expect(h.runtime).toBeNull();
  });

  test('/summary carries it too, so a reader of the numbers cannot miss it', () => {
    const store = storeWithRows(5);
    const report = {
      meta: {
        collected_at: fmtTs(Date.now() * 1000), snapshot_complete: true,
        source: { base: null, version: null, name: null }, counts: {}, coverage: {},
        tokens_basis: 'tokens_total',
      },
      monthly: [], diagnostics: [],
    };
    const cache = { get: () => ({ report, built_at: report.meta.collected_at }), cached: null,
      lastError: null, maxAgeMs: 0 };
    const service = new QuotaService({ store, collector: null, cache, port: 1, log: () => {} });
    const s = service.summary();
    expect(s.freshness.state).toBe('fresh');
    expect(s.freshness.sentence).toContain('数据停在');
    // and the collected_at it still reports is the build time — the two are not
    // confused, which is exactly the bug this block exists to prevent
    expect(s.collected_at).toBe(report.meta.collected_at);
  });

  test('runtimeSummary echoes the pull numbers and the sampler mode as effective values', () => {
    const collector = {
      serverTzOffset: null, gatewayTzOffset: 28800, pagination: 'offset', days: 45,
      pageLimit: 500, pageMargin: 3, hardPages: 400, overlapSeconds: 7200,
      resumeMaxAgeSeconds: 3600, certifyLagSeconds: 60,
      lastWindow: {
        kind: 'tail', why: 'incremental', from: 'a', to: 'b',
        rows_in_store: 1083, total_reported: 1083, reconciled: true,
        read: { pages: 1, rows_fetched: 12, rows_kept: 12, partial: false,
          truncated_reason: null,
          adaptive: { allowance: 4, pages_needed: 1, hard_pages: 400, page_limit: 500 } },
      },
      store: storeWithRows(3),
    };
    const sampler = {
      state: () => ({ mode: 'live', live_now: true, burst_active: true,
        limits: { burst_interval_seconds: 10, burst_window_seconds: 60,
          max_bursts_per_hour: 12, max_requests_per_hour: 120, live_by_default: false } }),
      burstEnabled: true, burstRequested: true, liveByDefault: false,
      idle: 900, burst: 10, burstWindow: 60, maxRequests: 120, maxBursts: 12,
      liveInterval: 600,
    };
    const r = runtimeSummary({ collector, sampler, source: 'cli' });
    expect(r.usage_pull.kind).toBe('tail');
    expect(r.usage_pull.hard_pages).toBe(400);
    expect(r.usage_pull.incremental_overlap_seconds).toBe(7200);
    expect(r.usage_pull.certify_lag_seconds).toBe(60);
    expect(r.sampling.burst_active).toBe(true);
    expect(r.sampling.live_now).toBe(true);
    expect(r.sampling.limits.burst_interval_seconds).toBe(10);
    expect(r.data_freshness.state).toBe('fresh');
  });

  test('the panel says "data stopped at X, not fresh" and "reading the vendor now"', () => {
    const golden = loadGolden();
    const nowMs = Date.parse('2026-12-06T04:40:07Z');
    const stale = structuredClone(golden);
    stale.meta.runtime = {
      data_freshness: {
        data_through: '2026-12-06T02:00:00.000000Z', age_seconds: 9600, age_text: '3 小时前',
        state: 'stale', stale: true, fresh_within_seconds: 900, stale_after_seconds: 1800,
        sentence: '数据停在 2026-12-06T02:00:00.000000Z（3 小时前） · 数据不新',
        window: null, resume: null,
      },
      sampling: { mode: 'live', live_now: true, burst_active: true, burst_seconds_left: 30,
        limits: { burst_interval_seconds: 10, burst_window_seconds: 60,
          max_bursts_per_hour: 12, max_requests_per_hour: 120 } },
    };
    // A-22 ①: the strip is three cells; "data stopped" is the 数据截至 cell's
    // own title, "not fresh" its secondary line, the mode its own cell.
    const html = renderReport({ report: stale }, { tzOffsetMinutes: 480, nowMs });
    const top = kpi(html);
    expect(top.through.title).toBe('数据停在');
    expect(top.through.value).toBe('10:00');
    expect(top.through.desc).toContain('3 小时前');
    expect(top.through.desc).toContain('数据不新');
    // D-59: the strip says just the mode, not the cache-floor mechanism
    expect(top.status.value).toBe('正在更新');
    // no code, no bare timestamp in the first screen
    const text = Object.values(top).map((c) => `${c.title} ${c.value} ${c.desc}`).join(' ');
    expect(text).not.toMatch(/[a-z_]{4,}_[a-z_]+/);
    expect(text).not.toContain('2026-');

    const cached = structuredClone(stale);
    cached.meta.runtime.sampling = { mode: 'cache', live_now: false, burst_active: false,
      limits: {} };
    const html2 = renderReport({ report: cached }, { tzOffsetMinutes: 480, nowMs });
    const top2 = kpi(html2);
    expect(top2.status.value).toBe('等待更新');
    expect(top2.status.value).not.toContain('直读');
  });
});
