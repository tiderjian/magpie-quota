// D-44: interruptions back off and never stop, and a cycle's budget belongs to
// that cycle.
//
// The two production failures this file pins down, both seen on <gateway-host>:
//
//   1. `budget_exceeded — pull took longer than 300s`, five times, then
//      `stopped_too_many_errors` and **no collection for thirty minutes**. The
//      300 s was a deadline fixed when the HTTP client was constructed — i.e.
//      when the *process* started — so every pull after five minutes of uptime
//      died on its first request. A budget that belongs to a process rather than
//      to a cycle is not a budget; it is a countdown to a silent outage.
//   2. nothing restarted the loop. Any "give up after N" design has to answer
//      "who restarts it?"; on the real box the answer was "nobody until a human
//      notices", which is exactly the shape D-44 #2 forbids.
//
// So: one test for the arithmetic, one for a pull loop that fails five times and
// keeps going, one for the per-cycle rearm, one for a mid-pull budget that keeps
// what it read, and one that reads the state off the three surfaces a person
// actually looks at (`/health`, `/summary`, the panel's first line).

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RetryBackoff, backoffDelaySeconds, backoffSentenceZh } from '../src/backoff.js';
import { Client } from '../src/fetch.js';
import { Collector } from '../src/collect.js';
import { QuotaService } from '../src/service.js';
import { Store } from '../src/store.js';
import { renderReport } from '../src/render.js';
import { runtimeSummary } from '../src/runtime.js';
import { startPlugin } from '../src/plugin.js';
import { portIsFree } from '../src/port.js';
import { RUNTIME_DEFAULTS } from '../src/config.js';
import { LedgerGateway, json } from './fake_ledger.js';
import { kpi, loadGolden } from './helpers.js';

const MIN = 60 * 1000;

const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}, 60_000);

function home() {
  const d = mkdtempSync(join(tmpdir(), 'magpie-quota-backoff-'));
  dirs.push(d);
  return d;
}

function freePort(from) {
  for (let p = from; p < from + 60; p += 1) if (portIsFree(p)) return p;
  throw new Error('no free port in range');
}

function makeCollector(gw, opts = {}) {
  const dir = home();
  const store = new Store(dir);
  const client = new Client({
    base: 'http://127.0.0.1:9/v1', key: '', timeout: 10, retries: 0,
    fetchImpl: gw.fetch, sleep: async () => {},
  });
  const collector = new Collector({
    base: 'http://127.0.0.1:9/v1', key: '', store, client, log: () => {}, ...opts,
  });
  return { dir, store, client, collector };
}

describe('D-44 #2: the backoff arithmetic', () => {
  test('doubles from 30 s and stops growing at 15 minutes', () => {
    const seq = [1, 2, 3, 4, 5, 6, 7, 20].map((n) => backoffDelaySeconds(n));
    expect(seq).toEqual([30, 60, 120, 240, 480, 900, 900, 900]);
    // the numbers are the runtime defaults, not literals in two places
    expect(RUNTIME_DEFAULTS.usage.retry_backoff_base_seconds).toBe(30);
    expect(RUNTIME_DEFAULTS.usage.retry_backoff_max_seconds).toBe(900);
    // zero failures means "no wait", which is what a healthy loop uses
    expect(backoffDelaySeconds(0)).toBe(0);
  });

  test('counts failures, schedules the next attempt, and resets on one success', () => {
    let now = 1_000;
    const b = new RetryBackoff({ now: () => now });
    for (let i = 0; i < 5; i += 1) {
      b.recordFailure(now, `boom ${i}`);
      now += b.delaySeconds();
    }
    const snap = b.snapshot(now);
    expect(snap.interrupted).toBe(true);
    expect(snap.consecutive_failures).toBe(5);
    expect(snap.last_error).toBe('boom 4');
    expect(snap.backoff_seconds).toBe(480);
    expect(snap.backoff_max_seconds).toBe(900);
    expect(snap.never_stops).toBe(true);
    expect(snap.next_attempt_at).toBeTruthy();
    expect(snap.seconds_until_retry).toBeGreaterThanOrEqual(0);
    // the sentence layers 1/2 use: no code, no bare timestamp
    expect(backoffSentenceZh(snap)).toContain('采集中断');
    expect(backoffSentenceZh(snap)).toContain('正在退避');
    expect(backoffSentenceZh(snap)).not.toMatch(/[a-z_]{4,}_[a-z_]+/);

    b.recordSuccess(now);
    const after = b.snapshot(now);
    expect(after.interrupted).toBe(false);
    expect(after.next_attempt_at).toBeNull();
    expect(after.consecutive_failures).toBe(0);
    expect(backoffSentenceZh(after)).toBe('采集正常');
    // and the next failure starts at the base again, not at 15 minutes
    b.recordFailure(now);
    expect(b.snapshot(now).backoff_seconds).toBe(30);
  });
});

describe('D-44 #2: a pull loop that fails five times keeps going', () => {
  test('five failed cycles do not stop anything, and the sixth succeeds', async () => {
    const gw = new LedgerGateway({ total: 800 });
    let broken = true;
    const fetchImpl = async (url, init) => {
      if (broken) return json({ error: 'gateway down' }, 503);
      return gw.fetch(url, init);
    };
    const dir = home();
    const store = new Store(dir);
    const client = new Client({
      base: 'http://127.0.0.1:9/v1', key: '', timeout: 5, retries: 0,
      fetchImpl, sleep: async () => {},
    });
    const collector = new Collector({
      base: 'http://127.0.0.1:9/v1', key: '', store, client, log: () => {},
    });
    try {
      // the old shape: this used to throw, the loop logged it and nothing moved
      for (let i = 0; i < 5; i += 1) {
        const s = await collector.cycle();
        expect(s.errors.length).toBeGreaterThan(0);
        expect(s.collection.interrupted).toBe(true);
        expect(s.collection.consecutive_failures).toBe(i + 1);
      }
      // every attempt was recorded as a run, so `last_cycle` moves even while
      // failing (it used to freeze at the last success and read like "stopped")
      const last = store.lastRun('cycle');
      expect(last.ok).toBe(0);
      expect(store.pullStats()).toBeNull(); // no pull stats from a dead gateway

      const fifth = collector.pullBackoff.snapshot();
      expect(fifth.backoff_seconds).toBe(480);
      expect(fifth.never_stops).toBe(true);

      // the gateway comes back: the same loop instance keeps trying and recovers
      broken = false;
      const ok = await collector.cycle();
      expect(ok.errors).toEqual([]);
      expect(ok.collection.interrupted).toBe(false);
      expect(store.lastRun('cycle').ok).toBe(1);
      expect(store.rowCount()).toBe(800);
    } finally {
      store.close();
    }
  }, 120_000);

  test('a partial pull counts as an interruption too, and resumes next cycle', async () => {
    const gw = new LedgerGateway({ total: 4000 });
    gw.failAfterPage = 2;
    const ctx = makeCollector(gw);
    try {
      const first = await ctx.collector.cycle();
      expect(first.partial).toBeTruthy();
      expect(first.collection.interrupted).toBe(true);
      expect(first.collection.last_error).toContain('partial');
      expect(ctx.store.getPending()).not.toBeNull();
      gw.failAfterPage = null;
      const second = await ctx.collector.cycle();
      expect(second.collection.interrupted).toBe(false);
      expect(ctx.store.getPending()).toBeNull();
    } finally {
      ctx.store.close();
    }
  }, 120_000);

  test('startPlugin keeps the plugin up while the gateway is dead (never stops)', async () => {
    const dir = home();
    const port = freePort(36400);
    const state = await startPlugin({
      // nothing listens on port 1: every request is a network error
      base: 'http://127.0.0.1:1/v1', dbDir: dir, port, autoCollect: true,
      collectInterval: 3600, maxSeconds: 5, log: () => {},
    });
    try {
      // one failed cycle is enough to show the loop did not stop itself
      const started = Date.now();
      // a refused connection still burns the client's retries (3 s per call)
      while (Date.now() - started < 15000 && !state.collection.interrupted) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(state.collection.interrupted).toBe(true);
      expect(state.collection.consecutive_failures).toBeGreaterThanOrEqual(1);
      expect(state.collection.next_attempt_at).toBeTruthy();
      expect(state.collection.never_stops).toBe(true);
      expect(state.running).toBe(true);
      // and `/health` answers with that state, not with a frozen last_cycle
      const res = await fetch(`http://127.0.0.1:${state.service.port}/health`);
      const h = await res.json();
      expect(h.collection.interrupted).toBe(true);
      expect(h.collection.next_attempt_at).toBeTruthy();
      expect(h.collection.sentence).toContain('采集中断');
      expect(h.runtime.collection.interrupted).toBe(true);
      expect(h.last_cycle).not.toBeNull();
      expect(h.last_cycle.ok).toBe(false);
    } finally {
      state.stop();
    }
  }, 60_000);
});

describe('D-44 #3: the budget belongs to one cycle', () => {
  test('a second cycle twenty minutes after the first is not born expired', async () => {
    // 0.4.6: the deadline was armed in the Client constructor, so this second
    // cycle failed instantly with `budget_exceeded` — the real-machine failure,
    // reproduced without a gateway.
    const gw = new LedgerGateway({ total: 5000 });
    const ctx = makeCollector(gw, { maxSeconds: 300 });
    try {
      const first = await ctx.collector.cycle();
      expect(first.errors).toEqual([]);
      const real = Date.now;
      Date.now = () => real() + 20 * MIN;
      try {
        gw.usage.length = 0;
        const second = await ctx.collector.cycle();
        expect(second.errors).toEqual([]);
        expect(second.usage.window.kind).toBe('incremental');
        expect(second.usage.window.read.budget.seconds).toBe(300);
        expect(second.usage.window.read.budget.hit).toBe(false);
      } finally {
        Date.now = real;
      }
    } finally {
      ctx.store.close();
    }
  }, 120_000);

  test('a budget that runs out mid-pull keeps the rows and resumes (D-42 #3)', async () => {
    const gw = new LedgerGateway({ total: 8000 });
    // a clock that advances 0.4 s per request: a 2 s budget allows a few pages
    let tick = 0;
    const client = new Client({
      base: 'http://127.0.0.1:9/v1', key: '', timeout: 5, retries: 0,
      fetchImpl: async (url, init) => { tick += 0.4; return gw.fetch(url, init); },
      sleep: async () => {}, clock: () => 1000 + tick,
    });
    const dir = home();
    const store = new Store(dir);
    const collector = new Collector({
      base: 'http://127.0.0.1:9/v1', key: '', store, client, log: () => {},
      maxSeconds: 2,
    });
    try {
      const first = await collector.cycle();
      const win = first.usage.window;
      expect(win.read.partial).toBe(true);
      expect(win.read.interrupted_by).toBe('budget_exceeded');
      expect(win.read.truncated_reason).toBe('budget_exceeded');
      expect(win.read.budget.hit).toBe(true);
      expect(win.read.budget.seconds).toBe(2);
      expect(win.read.resume_offset).toBeGreaterThan(0);
      // the rows read before the deadline are in the store, not thrown away
      expect(store.rowCount()).toBe(win.read.resume_offset);
      const pending = store.getPending();
      expect(pending.reason).toBe('budget_exceeded');
      expect(first.collection.interrupted).toBe(true);

      // the next cycle continues inside the same period, from that offset
      const offset = pending.next_offset;
      gw.usage.length = 0;
      tick = 0;
      const second = await collector.cycle();
      expect(gw.usage[0].offset).toBe(offset);
      expect(gw.usage[0].period).toBe(pending.period);
      expect(store.rowCount()).toBeGreaterThan(offset);
    } finally {
      store.close();
    }
  }, 120_000);

  test('the budget is a runtime option and /health echoes the value in force', async () => {
    const gw = new LedgerGateway({ total: 100 });
    const ctx = makeCollector(gw, { maxSeconds: 77 });
    try {
      await ctx.collector.cycle();
      const r = runtimeSummary({
        collector: ctx.collector, source: 'cli',
        config: { pagination: 'offset', liveByDefault: false, idle: 900, burst: 10,
          burstWindow: 60, maxRequests: 120, maxBursts: 12, liveInterval: 600 },
      });
      expect(r.usage_pull.pull_budget_seconds).toBe(77);
      expect(r.usage_pull.budget.seconds).toBe(77);
      expect(r.usage_pull.budget.hit).toBe(false);
      expect(r.collection.interrupted).toBe(false);
      expect(r.collection.never_stops).toBe(true);
    } finally {
      ctx.store.close();
    }
  }, 120_000);
});

describe('D-44: the three surfaces say "interrupted, backing off, next try"', () => {
  test('runtimeSummary / /health / /summary carry the same block', async () => {
    const gw = new LedgerGateway({ total: 50 });
    const ctx = makeCollector(gw);
    try {
      await ctx.collector.cycle();
      // five failures, as on the real box
      for (let i = 0; i < 5; i += 1) ctx.collector.pullBackoff.recordFailure(Date.now() / 1000, 'gateway down');
      const r = runtimeSummary({ collector: ctx.collector, source: 'cli' });
      expect(r.collection.interrupted).toBe(true);
      expect(r.collection.consecutive_failures).toBe(5);
      expect(r.collection.backoff_seconds).toBe(480);
      expect(r.collection.next_attempt_at).toBeTruthy();
      expect(r.collection.sentence).toContain('采集中断');

      const cache = { get: () => ({ report: { meta: {}, monthly: [], diagnostics: [] }, built_at: null }),
        cached: null, lastError: null, maxAgeMs: 0 };
      const service = new QuotaService({
        store: ctx.store, collector: ctx.collector, cache, port: 1, log: () => {},
        runtime: () => r,
      });
      const h = service.health();
      expect(h.collection.interrupted).toBe(true);
      expect(h.collection.seconds_until_retry).not.toBeNull();
      const s = service.summary();
      expect(s.collection.interrupted).toBe(true);
    } finally {
      ctx.store.close();
    }
  }, 120_000);

  test('the panel first line says it, above the cards, with the retry time', () => {
    const golden = loadGolden();
    const nowMs = Date.parse('2026-12-06T04:40:07Z');
    const report = structuredClone(golden);
    report.meta.runtime = {
      ...(report.meta.runtime || {}),
      collection: {
        interrupted: true, consecutive_failures: 5, last_error: 'budget_exceeded',
        next_attempt_at: '2026-12-06T04:48:07.000000Z',
        next_attempt_at_us: Date.parse('2026-12-06T04:48:07Z') * 1000,
        seconds_until_retry: 480, backoff_seconds: 480,
        backoff_base_seconds: 30, backoff_max_seconds: 900, never_stops: true,
        sentence: '采集已中断，正在退避，下次重试 8 分钟后',
      },
    };
    const html = renderReport({ report }, { tzOffsetMinutes: 480, nowMs });
    // A-22 ①: the KPI strip is the conclusion; the operational interruption
    // detail stays on the visible alert line right below it.
    const top = kpi(html);
    expect(top.status.value).toBe('采集中断');
    expect(top.status.desc).toContain('12:48');
    expect(top.status.desc).not.toContain('budget_exceeded'); // still no code
    // the alert, still on the first screen, says what happened and the retry
    const alert = /<p class="alert alert-warning">([\s\S]*?)<\/p>/.exec(html);
    expect(alert).not.toBeNull();
    expect(alert[1]).toContain('采集连续失败');
    expect(alert[1]).toContain('连续失败');
    expect(alert[1]).toContain('正在退避');
    expect(alert[1]).toContain('不会永久停止');
    // the retry clock is in the reader's own zone: 04:48Z is 12:48 at +08:00
    expect(alert[1]).toContain('12:48');

    // a healthy process says nothing about interruptions
    const ok = structuredClone(golden);
    ok.meta.runtime = {
      ...(ok.meta.runtime || {}),
      collection: { interrupted: false, consecutive_failures: 0, never_stops: true,
        backoff_max_seconds: 900, sentence: '采集正常' },
    };
    const html2 = renderReport({ report: ok }, { tzOffsetMinutes: 480, nowMs });
    const top2 = kpi(html2);
    expect(top2.status.value).not.toBe('采集中断');
    expect(html2).not.toContain('不会永久停止');
  });
});

afterAll(() => {
  for (const d of dirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* gone */ }
  }
});
