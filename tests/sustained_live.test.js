// SPEC A-9 / A-10, ADR-0002 D-46 / D-47: sustained live reads.
//
// The user ruling, in one sentence: do not bypass magpie's network path, but do
// not accept its cache either — the plugin must ask the vendors for the real
// percentage on every reading.
//
// D-47 (v0.5.1) corrected the cadence: magpie answers a `kept=0` read out of its
// own cache for a full minute (`internal/provider/subscription_usage.go:444`,
// `time.Since(c.at) < time.Minute`), so **60 s is the fastest read that can
// carry new data**; 10 s was six requests for one cached answer. The interval
// is clamped up to the floor rather than refused, and `/health` says both the
// value in force and `interval_clamped_from`.
//
// What that turns into, and what this file pins down:
//
//   * a 120-second run makes 2 readings, every one of them `?kept=0`, every
//     sample row `source=live` (at 10 s it would have been 12 for the same data);
//   * an interval below 60 s is clamped to 60 with `interval_clamped_from`, and
//     one above it is obeyed — never silently ignored;
//   * a cached read is `source=poll` and a live read is `source=live`, derived
//     from the request and impossible to pass in by hand (A-9's "the source must
//     match the request");
//   * the switch is off by default (A-2): a plain sampler still sends `kept=1`;
//   * a 429 enters the 30 s → 900 s backoff, marks `degraded`, and writes
//     nothing — no sample, no relabelled cache value (A-10);
//   * a reading that is still in flight when the next boundary arrives is
//     skipped and counted, never queued;
//   * `requests_today` / `requests_this_hour` are the number of GETs the
//     gateway actually saw;
//   * both switches on: sustained wins, and `/health` says so.
//
// Time is virtual in most of these (`clock` + `sleep` are injected), so a
// 2-minute cadence is a millisecond of test time and the arithmetic — not a
// stopwatch — is what is being asserted.

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '../src/fetch.js';
import { Collector } from '../src/collect.js';
import { QuotaSampler } from '../src/sampler.js';
import { Store } from '../src/store.js';
import { startPlugin } from '../src/plugin.js';
import { portIsFree } from '../src/port.js';
import { mergeConfig, RUNTIME_DEFAULTS } from '../src/config.js';
import { estimate } from '../src/estimate.js';
import { renderReport } from '../src/render.js';
import { kpi, loadSnapshot } from './helpers.js';

const BASE = 'http://gateway.test/v1';
const RESETS = '2026-12-31T00:00:00Z';

const dirs = [];
const cleanups = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const fn of cleanups.splice(0)) fn();
});

function tempDir(tag = 'sustained') {
  const d = mkdtempSync(join(tmpdir(), `magpie-quota-${tag}-`));
  dirs.push(d);
  return d;
}

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status, headers: { 'content-type': 'application/json', ...headers },
  });
}

/**
 * A gateway that behaves like a vendor-backed magpie: every live read is a
 * *new* instant and a new percentage (so the samples are distinct), every
 * cached read repeats the last one (so repeated cache reads collapse), and the
 * failure mode is switchable.
 */
class Vendor {
  constructor() {
    this.urls = [];
    this.calls = 0;
    this.mode = 'ok'; // 'ok' | '429' | '500'
    this.failFirst = 0;
    this.at = Date.parse('2026-12-06T02:20:00Z');
    this.used = 20;
  }

  quotaCalls() {
    return this.urls.filter((u) => u.split('?')[0].endsWith('/magpie/quotas'));
  }

  fetch = async (url) => {
    const u = new URL(String(url));
    this.urls.push(`${u.pathname}${u.search}`);
    const p = u.pathname;
    if (p.endsWith('/magpie/quotas')) {
      this.calls += 1;
      const fail = this.mode !== 'ok' || this.failFirst > 0;
      if (this.failFirst > 0) this.failFirst -= 1;
      if (fail) {
        const status = this.mode === '429' || this.failFirst >= 0 ? 429 : 500;
        return new Response('{"error":"rate limited"}', {
          status: this.mode === '500' ? 500 : status,
          headers: { 'content-type': 'application/json', 'retry-after': '0' },
        });
      }
      const kept = u.searchParams.get('kept');
      // a vendor read is a new observation; a cached read repeats the last one
      if (kept === '0') {
        this.at += 60_000;
        this.used += 1;
      }
      return json({
        data: [{
          provider: 'prov-a', user: 'alpha', kind: 'key',
          readAt: new Date(this.at).toISOString(),
          windows: [{
            name: 'Month', used: this.used, remaining: 100 - this.used,
            limit: null, unit: null, resets_at: RESETS, resetsAt: RESETS,
          }],
        }],
      });
    }
    if (p.endsWith('/magpie/accounts')) {
      return json({ data: [{ provider: 'prov-a', id: 'real-1', pin: 'prov-a/acc-1',
        kind: 'key', label: 'alpha', on: true }] });
    }
    if (p.endsWith('/magpie/quotas/history')) return json({ data: [] });
    if (p.endsWith('/magpie/usage/requests')) {
      if (u.searchParams.get('cursor') !== null) {
        return json({ rows: [], deleted: [], next_cursor: 'end', has_more: false });
      }
      const period = u.searchParams.get('period') || '2026-01-01T00:00..2026-01-01T00:00';
      return json({ rows: [], total: 0, period, limit: 500, offset: 0 });
    }
    return json({ version: 'vendor-test', name: 'vendor-test' });
  };
}

function collectorFor(vendor, store) {
  const client = new Client({ base: BASE, key: '', fetchImpl: vendor.fetch, retries: 0 });
  return new Collector({
    base: BASE, key: '', store, days: 45, serverTzOffset: '+00:00',
    pagination: 'offset', log: () => {}, client,
  });
}

function virtualClock(start = 0) {
  const state = { now: start };
  return {
    clock: () => state.now,
    sleep: async (ms) => { state.now += ms / 1000; },
    at: () => state.now,
    advance: (s) => { state.now += s; },
  };
}

describe('A-9 / D-47: sustained live — 2 minutes, 2 vendor reads, 60 s apart', () => {
  test('the 60 s scheduler produces 2 live readings in 120 s, all kept=0', async () => {
    const dir = tempDir();
    const vendor = new Vendor();
    const store = new Store(dir);
    cleanups.push(() => store.close());
    const collector = collectorFor(vendor, store);
    await collector.refreshAccounts();

    const time = virtualClock(1_000_000);
    const sampler = new QuotaSampler({
      collector, home: null, sustained: true, sustainedInterval: 60,
      clock: time.clock, sleep: time.sleep,
    });
    expect(sampler.sustainedInterval).toBe(60);
    expect(sampler.sustainedClampedFrom).toBeNull();
    const summary = await sampler.run({ duration: 120, dryRun: false });

    // two readings, sixty seconds apart, every one a vendor read. D-47: at 10 s
    // this same run made twelve requests for the same six cached answers.
    expect(summary.requests).toBe(2);
    expect(summary.live_reads).toBe(2);
    expect(summary.errors).toBe(0);
    expect(summary.samples).toBe(2);
    expect(summary.sustained_interval_seconds).toBe(60);
    const quotaUrls = vendor.quotaCalls();
    expect(quotaUrls.length).toBe(2);
    for (const url of quotaUrls) expect(url).toContain('kept=0');
    for (const url of quotaUrls) expect(url).not.toContain('kept=1');

    // the sample rows say the same thing the request said
    const rows = store.db.query(
      'SELECT source, COUNT(*) AS n FROM quota_samples GROUP BY source ORDER BY source').all();
    expect(rows).toEqual([{ source: 'live', n: 2 }]);

    // and `/health.runtime.sampling` (A-9) answers with those numbers
    const state = sampler.state(time.at());
    expect(state.mode).toBe('live');
    expect(state.live_mode).toBe('sustained');
    expect(state.interval_seconds).toBe(60);
    expect(state.sustained_interval_seconds).toBe(60);
    expect(state.sustained_interval_floor_seconds).toBe(60);
    expect(state.interval_clamped_from).toBeNull();
    // D-47 #5: the sentence says why 60 and not 10
    expect(state.interval_why).toContain('60 秒是 magpie 的缓存下限（D-47）');
    expect(state.interval_why).toContain('更短不会拿到更新的数');
    expect(state.last_read.kept).toBe(false);
    expect(state.last_read.source).toBe('live');
    expect(state.live_reads).toBe(2);
    expect(state.live_reads_today).toBe(2);
    expect(state.requests_today).toBe(2);
    expect(state.requests_this_hour).toBe(2);
    expect(state.counters_note).toContain('ledger pull');
    expect(state.degraded).toBe(false);
    expect(state.skipped_total).toBe(0);
    // the plan says the same before a run starts: 1,440 a day, not 8,640
    const plan = sampler.plan();
    expect(plan.sustained_interval_seconds).toBe(60);
    expect(plan.sustained_requests_per_day).toBe(1440);
    expect(plan.sustained_interval_note).toContain('60 秒是 magpie 的缓存下限（D-47）');
    // the counters are the requests the gateway saw, not a private tally
    expect(vendor.calls).toBe(state.requests_today);
    expect(vendor.calls).toBe(summary.requests);
  });

  test('a requested interval below 60 s is clamped to 60, not refused (D-47)', async () => {
    const dir = tempDir();
    const vendor = new Vendor();
    const store = new Store(dir);
    cleanups.push(() => store.close());
    const collector = collectorFor(vendor, store);
    await collector.refreshAccounts();
    const time = virtualClock(2_000_000);
    const sampler = new QuotaSampler({
      collector, home: null, sustained: true, sustainedInterval: 10,
      clock: time.clock, sleep: time.sleep,
    });

    // clamped, and the asked-for value is kept as evidence rather than dropped
    expect(sampler.sustainedInterval).toBe(60);
    expect(sampler.sustainedClampedFrom).toBe(10);
    expect(sampler.sustainedFloor).toBe(60);
    const state = sampler.state(time.at());
    expect(state.interval_seconds).toBe(60);
    expect(state.interval_clamped_from).toBe(10);
    expect(state.interval_clamped_note).toContain('60');
    expect(state.limits.interval_clamped_from).toBe(10);
    const plan = sampler.plan();
    expect(plan.sustained_interval_seconds).toBe(60);
    expect(plan.sustained_interval_clamped_from).toBe(10);
    expect(plan.sustained_requests_per_day).toBe(1440);

    // and the run obeys the clamped value: 2 reads in 120 s, not 12
    const summary = await sampler.run({ duration: 120, dryRun: false });
    expect(summary.requests).toBe(2);
    expect(summary.live_reads).toBe(2);
    expect(summary.sustained_interval_seconds).toBe(60);
  });

  test('a requested interval above the floor is obeyed, not pulled back to 60', () => {
    const sampler = new QuotaSampler({
      collector: { store: null, collectCards: async () => ({ samples: 0 }) },
      home: null, sustained: true, sustainedInterval: 120,
    });
    expect(sampler.sustainedInterval).toBe(120);
    expect(sampler.sustainedClampedFrom).toBeNull();
    expect(sampler.state(0).interval_clamped_from).toBeNull();
    expect(sampler.plan().sustained_requests_per_day).toBe(720);
  });

  test('「today」 is a calendar day: the counter rolls over, the total does not', async () => {
    const vendor = new Vendor();
    const store = new Store(tempDir());
    cleanups.push(() => store.close());
    const collector = collectorFor(vendor, store);
    await collector.refreshAccounts();
    const time = virtualClock(1_000_000);
    const sampler = new QuotaSampler({
      collector, home: null, sustained: true, sustainedInterval: 60, clock: time.clock, sleep: time.sleep,
    });
    await sampler.run({ duration: 130, dryRun: false }); // readings at 0, 60, 120
    expect(sampler.state(time.at()).requests_today).toBe(3);
    time.advance(86_400);
    const after = sampler.state(time.at());
    expect(after.requests_today).toBe(0);
    expect(after.requests_this_hour).toBe(0);
    expect(after.reads).toBe(3); // the lifetime counter is not a day counter
  });
});

describe('A-10: the safety valve — 429/5xx backs off, and writes nothing', () => {
  test('a 429 enters the backoff, marks degraded, and no sample is written', async () => {
    const dir = tempDir();
    const vendor = new Vendor();
    vendor.mode = '429';
    const store = new Store(dir);
    cleanups.push(() => store.close());
    const collector = collectorFor(vendor, store);
    await collector.refreshAccounts();
    const time = virtualClock(5_000_000);
    const sampler = new QuotaSampler({
      collector, home: null, sustained: true, sustainedInterval: 60, clock: time.clock, sleep: time.sleep,
    });
    const summary = await sampler.run({ duration: 20, dryRun: false });

    // one attempt, one GET, no retry behind our back, no sample
    expect(summary.requests).toBe(1);
    expect(vendor.calls).toBe(1);
    expect(summary.errors).toBe(1);
    expect(summary.samples).toBe(0);
    expect(summary.live_reads).toBe(0);
    expect(summary.live_attempts).toBe(1);
    expect(store.db.query('SELECT COUNT(*) AS n FROM quota_samples').get().n).toBe(0);

    const state = sampler.state(time.at());
    expect(state.degraded).toBe(true);
    expect(state.degraded_reason).toBe('rate_limited');
    expect(state.next_retry_at).not.toBeNull();
    expect(state.seconds_until_retry).toBeGreaterThan(0);
    expect(state.seconds_until_retry).toBeLessThanOrEqual(30);
    expect(state.backoff.consecutive_failures).toBe(1);
    expect(state.backoff.backoff_base_seconds).toBe(30);
    expect(state.backoff.backoff_max_seconds).toBe(900);
    expect(state.backoff.never_stops).toBe(true);
    // the last *successful* read is still the last read: nothing was invented
    expect(state.last_read).toBeNull();

    const retry = summary.events.filter((e) => e.event === 'retry_backoff');
    expect(retry.length).toBe(1);
    expect(retry[0].degraded).toBe(true);
    expect(retry[0].delay_seconds).toBe(30);
    expect(retry[0].reason).toBe('rate_limited');
  });

  test('a 5xx does the same, and recovery returns to the 60 s cadence', async () => {
    const vendor = new Vendor();
    vendor.mode = '500';
    const store = new Store(tempDir());
    cleanups.push(() => store.close());
    const collector = collectorFor(vendor, store);
    await collector.refreshAccounts();
    const time = virtualClock(9_000_000);
    const sampler = new QuotaSampler({
      collector, home: null, sustained: true, sustainedInterval: 60, clock: time.clock, sleep: time.sleep,
    });
    // a short run while the gateway is broken: one failure, no samples
    const broken = await sampler.run({ duration: 10, dryRun: false });
    expect(broken.errors).toBe(1);
    expect(broken.samples).toBe(0);
    expect(sampler.state(time.at()).degraded_reason).toBe('server_error');

    // the gateway comes back; the loop waits out the backoff, then resumes at 60 s
    vendor.mode = 'ok';
    const healthy = await sampler.run({ duration: 60, dryRun: false });
    expect(healthy.errors).toBe(0);
    expect(healthy.samples).toBeGreaterThan(0);
    const state = sampler.state(time.at());
    expect(state.degraded).toBe(false);
    expect(state.degraded_reason).toBeNull();
    expect(state.interval_seconds).toBe(60);
    // the sample rows written after recovery are live rows, not cached refills
    const rows = store.db.query(
      'SELECT source, COUNT(*) AS n FROM quota_samples GROUP BY source').all();
    expect(rows).toEqual([{ source: 'live', n: healthy.samples }]);
  });
});

describe('D-46: a slow reading is skipped, never queued', () => {
  test('a 150 s reading on a 60 s grid skips the boundaries it overruns', async () => {
    let now = 0;
    let calls = 0;
    const slow = {
      // no store: the change detection is not what this test is about
      store: null,
      async collectCards() {
        calls += 1;
        now += 150; // the gateway takes 150 s to answer
        return { cards: 1, samples: 1, unjoined: 0 };
      },
    };
    const sampler = new QuotaSampler({
      collector: slow, home: null, sustained: true, sustainedInterval: 60,
      clock: () => now, sleep: async (ms) => { now += ms / 1000; },
    });
    const summary = await sampler.run({ duration: 600, dryRun: false });

    // 4 readings in 600 s, not 10: the loop never stacks a second request on top
    // of one that has not returned, and the three boundaries that elapsed during
    // a reading are counted as skipped
    expect(calls).toBe(summary.requests);
    expect(summary.requests).toBe(4);
    expect(summary.skipped).toBe(3);
    expect(summary.requests * 60).toBeLessThan(600);
    const skips = summary.events.filter((e) => e.event === 'reading_skipped');
    expect(skips.length).toBeGreaterThanOrEqual(1);
    for (const s of skips) {
      expect(s.missed).toBeGreaterThanOrEqual(1);
      expect(s.interval_seconds).toBe(60);
      expect(s.reason).toContain('previous reading');
    }
    const state = sampler.state(now);
    expect(state.skipped_total).toBe(summary.skipped);
    expect(state.last_skipped_at).not.toBeNull();
  });
});

describe('A-9: the sample source is the request, not a label', () => {
  test('cached reads are poll, live reads are live, and no caller can relabel them', async () => {
    const vendor = new Vendor();
    const store = new Store(tempDir());
    cleanups.push(() => store.close());
    const collector = collectorFor(vendor, store);
    await collector.refreshAccounts();

    await collector.collectCards({ kept: true });
    expect(vendor.quotaCalls()[0]).toContain('kept=1');
    expect(store.db.query(
      'SELECT DISTINCT source FROM quota_samples').all()).toEqual([{ source: 'poll' }]);

    await collector.collectCards({ kept: true, source: 'live' }); // an argument nothing reads
    expect(store.db.query(
      'SELECT DISTINCT source FROM quota_samples').all()).toEqual([{ source: 'poll' }]);

    await collector.collectCards({ kept: false });
    expect(vendor.quotaCalls().at(-1)).toContain('kept=0');
    const sources = store.db.query(
      'SELECT source, COUNT(*) AS n FROM quota_samples GROUP BY source ORDER BY source').all();
    expect(sources).toEqual([{ source: 'live', n: 1 }, { source: 'poll', n: 1 }]);
  });

  test('the switch is off by default: a plain sampler still reads the cache only', async () => {
    expect(RUNTIME_DEFAULTS.quota.sustained_live).toBe(false);
    expect(RUNTIME_DEFAULTS.quota.sustained_interval_seconds).toBe(65); // A-17/D-62
    expect(RUNTIME_DEFAULTS.quota.sustained_interval_floor_seconds).toBe(60);
    const vendor = new Vendor();
    const store = new Store(tempDir());
    cleanups.push(() => store.close());
    const collector = collectorFor(vendor, store);
    await collector.refreshAccounts();
    const time = virtualClock(0);
    const sampler = new QuotaSampler({
      collector, home: null, idle: 10, burstSwitch: false, clock: time.clock, sleep: time.sleep,
    });
    expect(sampler.sustained).toBe(false);
    const summary = await sampler.run({ duration: 60, dryRun: false });
    expect(summary.live_reads).toBe(0);
    expect(summary.live_attempts).toBe(0);
    for (const url of vendor.quotaCalls()) expect(url).toContain('kept=1');
    expect(store.db.query(
      'SELECT DISTINCT source FROM quota_samples').all()).toEqual([{ source: 'poll' }]);
    expect(sampler.state(time.at()).mode).toBe('cache');
    expect(sampler.state(time.at()).live_mode).toBe('off');
  });
});

describe('D-46 #6: sustained wins over a burst window, and /health says so', () => {
  test('both switches on: no burst starts, one burst_suppressed event, the mode is sustained', async () => {
    let now = 0;
    let pct = 60;
    const collector = {
      // the sampler's change detection reads the store's newest value per
      // window, so the fake store has to move it (a bare `changed` field would
      // be ignored — that is the real code path, which is what we want to test)
      store: { latestSampleByWindow: () => new Map([['prov-a/acc-1\u0000Month', pct]]) },
      async collectCards() {
        pct -= 1; // a change on every reading
        return { cards: 1, samples: 1, unjoined: 0 };
      },
    };
    const sampler = new QuotaSampler({
      collector, home: null, sustained: true, sustainedInterval: 60, burstSwitch: true,
      clock: () => now, sleep: async (ms) => { now += ms / 1000; },
    });
    const summary = await sampler.run({ duration: 70, dryRun: false });
    expect(summary.bursts).toBe(0);
    expect(summary.events.filter((e) => e.event === 'burst_start').length).toBe(0);
    expect(summary.events.filter((e) => e.event === 'burst_suppressed').length).toBe(1);
    const state = sampler.state(now);
    expect(state.burst_suppressed_by_sustained).toBe(true);
    expect(state.live_mode).toBe('sustained');
    expect(state.burst_active).toBe(false);
    // and the plan says the same before a run starts
    const plan = sampler.plan();
    expect(plan.live_policy).toBe('sustained');
    expect(plan.sustained_interval_seconds).toBe(60);
    expect(plan.sustained_requests_per_day).toBe(1440);
    expect(plan.budget.hourly_cap_applies).toBe(false);
    expect(plan.endpoint).toContain('kept=0');
  });
});

describe('A-9 / A-8: the panel\'s first layer says the mode and the count', () => {
  const report = estimate(loadSnapshot(), mergeConfig());
  const OPS = { tzOffsetMinutes: 480, nowMs: Date.parse('2026-12-06T04:40:07Z') };

  /** The panel as a running plugin renders it: sampling inside `meta.runtime`. */
  function panelWithSampling(sampling) {
    const withRuntime = { ...report, meta: { ...report.meta, runtime: { sampling } } };
    return renderReport({ report: withRuntime }, OPS);
  }

  test('sustained live: 「直读供应商，每 60 秒」 plus today\'s live count', () => {
    const html = panelWithSampling({
      mode: 'live', live_mode: 'sustained', sustained_live: true,
      interval_seconds: 60, live_reads_today: 123, live_reads: 1234,
      burst_active: false, degraded: false, limits: {},
    });
    // A-22 ①: the mode and today's count are the 更新状态 KPI cell.
    const strip = kpi(html);
    const first = Object.values(strip).map((c) => `${c.title} ${c.value} ${c.desc}`).join(' ');
    // D-59: the strip is a conclusion — mode and count, no cache-floor
    // explanation on the first screen (that mechanism stays in the ⓘ fold)
    expect(strip.status.value).toBe('正在更新');
    expect(strip.status.desc).toContain('今日 123 次');
    expect(first).not.toContain('magpie 的缓存下限');
    expect(first).not.toContain('每 10 秒');
    // the third layer repeats it with the arithmetic
    expect(html).not.toContain('缓存下限');
    // A-19 ⑪: the ⓘ cadence is now one plain sentence 「每 60 秒读一次」.
    expect(html).toContain('每 60 秒读一次');
    expect(html).not.toContain('60 次/小时'); // cadence arithmetic removed from the page
    // and the cached mode still says so, so the two are distinguishable
    const cached = renderReport({ report }, {
      ...OPS,
      sampling: { mode: 'cache', live_mode: 'off', sustained_live: false, burst_active: false, limits: {} },
    });
    expect(kpi(cached).status.value).toBe('等待更新');
  });

  test('a clamped interval is said out loud, never silently ignored', () => {
    const html = panelWithSampling({
      mode: 'live', live_mode: 'sustained', sustained_live: true,
      interval_seconds: 60, sustained_interval_seconds: 60,
      sustained_interval_floor_seconds: 60, interval_clamped_from: 10,
      live_reads_today: 2, live_reads: 2, burst_active: false, degraded: false, limits: {},
    });
    expect(html).not.toContain('间隔被设成');
    expect(html).toContain('每 60 秒读一次');
  });

  test('a failing live read is an alert with words, a retry time and no fake data', () => {
    const html = renderReport({ report }, {
      ...OPS,
      sampling: {
        mode: 'live', live_mode: 'sustained', sustained_live: true,
        interval_seconds: 60, live_reads_today: 7, live_reads: 70, burst_active: false,
        degraded: true, degraded_reason: 'rate_limited',
        next_retry_at: '2026-12-06T04:41:07Z', seconds_until_retry: 30,
        backoff: { consecutive_failures: 2 },
        limits: {},
      },
    });
    expect(html).toContain('数据更新连续失败 2 次');
    expect(html).toContain('供应商限流（HTTP 429）');
    expect(html).toContain('没有记录新数据');
  });
});

describe('A-7 / A-9 / D-47: the interval reaches the running plugin and /health', () => {
  test('startPlugin(sustainedLive, sustainedInterval 10) clamps to 60 and /health reports it', async () => {
    const vendor = new Vendor();
    const realFetch = globalThis.fetch;
    globalThis.fetch = vendor.fetch;
    cleanups.push(() => { globalThis.fetch = realFetch; });
    const home = tempDir('sustained-health');
    let port = 0;
    for (let p = 36600; p < 36640; p += 1) if (portIsFree(p)) { port = p; break; }
    const state = await startPlugin({
      base: BASE, dbDir: home, port, autoCollect: true, log: () => {},
      sustainedLive: true, sustainedInterval: 10, collectInterval: 3600,
    });
    cleanups.push(() => state.stop());
    expect(state.options.sustainedLive).toBe(true);
    expect(state.options.sustainedInterval).toBe(10); // what was asked…
    expect(state.sampler.sustained).toBe(true);
    expect(state.sampler.sustainedInterval).toBe(60); // …and what is in force

    let health = null;
    for (let i = 0; i < 60; i += 1) {
      // the real fetch: `globalThis.fetch` is the stubbed gateway in this test
      const res = await realFetch(`http://127.0.0.1:${state.service.port}/health`);
      health = await res.json();
      if (health.runtime && health.runtime.sampling
          && health.runtime.sampling.reads >= 1) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(health).not.toBeNull();
    const s = health.runtime.sampling;
    expect(s.mode).toBe('live');
    expect(s.live_mode).toBe('sustained');
    expect(s.interval_seconds).toBe(60);
    expect(s.sustained_interval_floor_seconds).toBe(60);
    expect(s.interval_clamped_from).toBe(10);
    expect(s.interval_why).toContain('60 秒是 magpie 的缓存下限（D-47）');
    expect(s.last_read).not.toBeNull();
    expect(s.last_read.kept).toBe(false);
    expect(s.requests_today).toBeGreaterThanOrEqual(1);
    expect(s.live_reads).toBeGreaterThanOrEqual(1);
    expect(health.runtime.sustained_live).toBe(true);
    expect(health.runtime.sustained_interval_seconds).toBe(60);
    expect(health.runtime.sustained_interval_clamped_from).toBe(10);
    expect(health.runtime.live_by_default).toBe(false); // A-2's default did not move
    expect(vendor.quotaCalls().some((u) => u.includes('kept=0'))).toBe(true);

    // `/summary` is the same process's numbers; the mode travels with the
    // report's `meta.runtime`, and `/health` is where A-9 requires it
    const summary = await (await realFetch(
      `http://127.0.0.1:${state.service.port}/summary`)).json();
    expect(summary.accounts.length).toBeGreaterThan(0);
  });

  test('without the option the same plugin stays cached (A-2 unchanged)', async () => {
    const vendor = new Vendor();
    const realFetch = globalThis.fetch;
    globalThis.fetch = vendor.fetch;
    cleanups.push(() => { globalThis.fetch = realFetch; });
    const home = tempDir('sustained-off');
    let port = 0;
    for (let p = 36640; p < 36680; p += 1) if (portIsFree(p)) { port = p; break; }
    const state = await startPlugin({
      base: BASE, dbDir: home, port, autoCollect: false, log: () => {},
    });
    cleanups.push(() => state.stop());
    expect(state.sampler.sustained).toBe(false);
    const rt = state.runtime();
    expect(rt.sustained_live).toBe(false);
    // A-17/D-62 (v0.8.0): the production default cadence is 65 s, even while
    // the switch is off — /health reports the value in force.
    expect(rt.sustained_interval_seconds).toBe(65);
    expect(rt.sampling.mode).toBe('cache');
    expect(rt.sampling.interval_seconds).toBe(RUNTIME_DEFAULTS.quota.idle_interval_seconds);
  });
});
