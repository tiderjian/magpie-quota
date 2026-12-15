// The sampler's budget and its two-tempo loop, with a fake clock.
//
// A sampler that overspends is a sampler that gets the user rate limited, and a
// burst that silently never ends is a sampler that reads 120 times an hour for
// no reason. Both are arithmetic, so both are tested without a network.

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HourBudget, QuotaSampler } from '../src/sampler.js';
import { RUNTIME_DEFAULTS } from '../src/config.js';

const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function home() {
  const d = mkdtempSync(join(tmpdir(), 'magpie-quota-sampler-'));
  dirs.push(d);
  return d;
}

class FakeCollector {
  constructor() {
    this.calls = 0;
    this.percent = 100;
    this.store = { latestSampleByWindow: () => this.map };
    this.map = new Map();
    this.fail = false;
  }

  async collectCards(opts = {}) {
    this.calls += 1;
    // D-41: what each reading asked for — `kept: true` is magpie's cache,
    // `kept: false` is a vendor read
    this.kept = this.kept || [];
    this.kept.push(opts.kept);
    if (this.onCall) this.onCall(this.calls);
    if (this.fail) throw new Error('gateway said no');
    this.map = new Map([['prov-a/acc-1\u0000Month', this.percent]]);
    return { cards: 1, samples: 1, unjoined: 0 };
  }
}

describe('the hourly budget', () => {
  test('requests and bursts are counted in a sliding hour', () => {
    let now = 1000;
    const b = new HourBudget(3, 1, () => now);
    expect(b.waitSeconds(now)).toBe(0);
    b.takeRequest(now);
    b.takeRequest(now);
    b.takeRequest(now);
    expect(b.canRequest(now)).toBe(false);
    expect(b.waitSeconds(now)).toBe(3600);
    now += 1800;
    expect(b.canRequest(now)).toBe(false);
    expect(b.waitSeconds(now)).toBe(1800);
    now += 1801;
    expect(b.canRequest(now)).toBe(true);
    b.takeBurst(now);
    expect(b.canBurst(now)).toBe(false);
    expect(b.snapshot(now)).toEqual({
      requests_this_hour: 0, max_requests_per_hour: 3,
      bursts_this_hour: 1, max_bursts_per_hour: 1,
    });
  });
});

describe('the plan', () => {
  test('a dry run states its own numbers and touches nothing', async () => {
    const d = home();
    const collector = new FakeCollector();
    const sampler = new QuotaSampler({ collector, home: d, idle: 600, burst: 5, burstWindow: 90,
      maxRequests: 120, maxBursts: 12, burstSwitch: true });
    const plan = sampler.plan({ duration: 120 });
    expect(plan.requests_made).toBe(0);
    expect(plan.idle_interval_seconds).toBe(600);
    expect(plan.burst_interval_seconds).toBe(5);
    expect(plan.budget.requests_per_burst).toBe(19);
    expect(plan.budget.requests_if_all_bursts).toBe(228);
    expect(plan.note).toContain('nothing was written');
    const summary = await sampler.run({ duration: 120, dryRun: true });
    expect(summary.dry_run).toBe(true);
    expect(collector.calls).toBe(0);
    expect(summary.requests_made).toBe(0);
  });

  test('D-41: the burst arithmetic fits inside the hourly ceiling', () => {
    // The old numbers did not: 12 bursts x 19 requests = 228 > 120, so the cap
    // silently cut bursts short. D-41 chose 10-second reads inside a 60-second
    // window (7 reads incl. the change-detecting one), i.e. 12 x 7 = 84 of the
    // 120 requests an hour allows — the plan states both numbers.
    const sampler = new QuotaSampler({
      collector: new FakeCollector(), home: null, idle: 900, maxBursts: 12,
      burstWindow: 60, burst: 10, burstSwitch: true,
    });
    const plan = sampler.plan();
    expect(plan.budget.requests_per_burst).toBe(7);
    expect(plan.budget.requests_if_all_bursts).toBe(84);
    expect(plan.budget.requests_if_all_bursts).toBeLessThanOrEqual(plan.budget.max_requests_per_hour);
    // and the part that costs a vendor read is smaller still: 12 x 6 = 72
    expect(plan.live_reads_per_burst).toBe(7);
    expect(plan.live_reads_per_hour_max).toBe(84);
    expect(plan.live_in_burst).toBe(true);
  });

  test('D-41: the defaults are the ruling — 10s in a 60s window, 12 bursts an hour', () => {
    const sampler = new QuotaSampler({ collector: new FakeCollector(), home: null });
    expect(RUNTIME_DEFAULTS.quota.burst_interval_seconds).toBe(10);
    expect(RUNTIME_DEFAULTS.quota.burst_window_seconds).toBe(60);
    expect(RUNTIME_DEFAULTS.quota.max_bursts_per_hour).toBe(12);
    expect(RUNTIME_DEFAULTS.quota.live_by_default).toBe(false);
    const plan = sampler.plan();
    // off by default, and the numbers are still there to read
    expect(plan.burst_enabled).toBe(false);
    expect(plan.live_in_burst).toBe(false);
    expect(plan.burst_interval_seconds).toBe(10);
    expect(plan.burst_window_seconds).toBe(60);
    expect(plan.live_reads_per_hour_max).toBe(0);
  });

  test('burst is off by default and is recorded as such, not silently skipped', () => {
    const sampler = new QuotaSampler({ collector: new FakeCollector(), home: null });
    const plan = sampler.plan();
    expect(plan.burst_enabled).toBe(false);
    expect(plan.burst_requested).toBe(false);
    // the ceiling is a real number; the switch is what decides whether it is used
    expect(plan.budget.max_bursts_per_hour).toBe(12);
    expect(plan.budget.requests_if_all_bursts).toBe(0);
    // the default idle rhythm is >= 15 minutes of cached reads
    expect(plan.idle_interval_seconds).toBeGreaterThanOrEqual(900);
    expect(plan.live_interval_seconds).toBeGreaterThanOrEqual(600);
    expect(plan.budget.max_requests_per_hour).toBe(120);
  });

  test('A-6: `burst_enabled` is a switch something reads, in both positions', () => {
    // off: the same sampler, same numbers, no bursts
    const off = new QuotaSampler({ collector: new FakeCollector(), home: null, idle: 600 });
    expect(off.plan().burst_enabled).toBe(false);
    // on: the burst exists, and its cost is stated
    const on = new QuotaSampler({
      collector: new FakeCollector(), home: null, idle: 600, burstSwitch: true,
    });
    const plan = on.plan();
    expect(plan.burst_enabled).toBe(true);
    expect(plan.burst_requested).toBe(true);
    // D-41 numbers: 60 s / 10 s = 6 live reads + the change-detecting cache read
    expect(plan.budget.requests_per_burst).toBe(7);
    expect(plan.budget.requests_if_all_bursts).toBe(84);
    expect(plan.live_in_burst).toBe(true);
    // a budget of zero still wins over the switch: no window, no bursts
    const capped = new QuotaSampler({
      collector: new FakeCollector(), home: null, maxBursts: 0, burstSwitch: true,
    });
    expect(capped.plan().burst_enabled).toBe(false);
  });

  test('A-6: `live_by_default` decides `live` when the caller says nothing', () => {
    const idle = new QuotaSampler({ collector: new FakeCollector(), home: null });
    expect(idle.liveByDefault).toBe(false);
    expect(idle.plan().live_vendor_reads).toBe(false);
    const live = new QuotaSampler({
      collector: new FakeCollector(), home: null, liveByDefault: true,
    });
    expect(live.plan().live_vendor_reads).toBe(true);
    // an explicit answer still wins, in both directions
    expect(live.plan({ live: false }).live_vendor_reads).toBe(false);
    expect(idle.plan({ live: true }).live_vendor_reads).toBe(true);
  });
});

describe('the loop', () => {
  test('a movement starts one burst, then the loop returns to idle', async () => {
    let now = 0;
    const collector = new FakeCollector();
    const d = home();
    // every tick moves the percentage, so every tick wants a burst
    collector.collectCards = async () => {
      collector.calls += 1;
      collector.percent -= 1;
      collector.map = new Map([['prov-a/acc-1\u0000Month', collector.percent]]);
      return { cards: 1, samples: 1, unjoined: 0 };
    };
    const sampler = new QuotaSampler({
      collector, home: d, idle: 10, burst: 5, burstWindow: 10,
      maxRequests: 20, maxBursts: 1, burstSwitch: true,
      clock: () => now, sleep: async (ms) => { now += ms / 1000; },
    });
    const summary = await sampler.run({ duration: 26, dryRun: false });
    expect(summary.errors).toBe(0);
    expect(summary.requests).toBeGreaterThan(1);
    expect(summary.bursts).toBe(1); // the budget allows one burst per hour
    expect(summary.events.map((e) => e.event)).toContain('burst_start');
    expect(summary.events.map((e) => e.event)).toContain('burst_end');
    expect(summary.budget_snapshot.bursts_this_hour).toBe(1);
    // the file has one JSON object per line, and no header-shaped text
    const lines = readFileSync(join(d, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.length).toBe(summary.events.length);
    expect(statSync(join(d, 'events.jsonl')).mode & 0o777).toBe(0o600);
  }, 30_000);

  test('repeated failures back off and never stop (D-44 #2)', async () => {
    // 0.4.6 broke out of the loop after five errors. On the real box that was the
    // outage: five `budget_exceeded` at 16:12Z, then no sampling at all until
    // the plugin was restarted. The loop must keep trying, at a capped interval.
    let now = 0;
    const collector = new FakeCollector();
    collector.fail = true;
    const sampler = new QuotaSampler({
      collector, home: null, idle: 10, burst: 5, burstWindow: 10,
      clock: () => now, sleep: async (ms) => { now += ms / 1000; },
    });
    const summary = await sampler.run({ duration: 1200, dryRun: false });
    expect(summary.errors).toBeGreaterThan(5); // it kept trying past the old limit
    expect(summary.events.map((e) => e.event)).not.toContain('stopped_too_many_errors');
    const retries = summary.events.filter((e) => e.event === 'retry_backoff');
    expect(retries.length).toBe(summary.errors);
    // 30, 60, 120, 240, 480, then the 900 s cap
    expect(retries.slice(0, 6).map((e) => e.delay_seconds)).toEqual([30, 60, 120, 240, 480, 900]);
    expect(retries[retries.length - 1].delay_seconds).toBe(900);
    expect(retries[0].policy).toContain('never stops');
    // and the state says "interrupted", not "stopped"
    const state = sampler.state(now);
    expect(state.backoff.interrupted).toBe(true);
    expect(state.backoff.consecutive_failures).toBe(summary.errors);
    expect(state.backoff.backoff_max_seconds).toBe(900);
  });

  test('one success resets the wait to the base (a flap does not inherit the cap)', async () => {
    let now = 0;
    let failures = 3;
    const collector = new FakeCollector();
    collector.collectCards = async () => {
      collector.calls += 1;
      if (failures > 0) { failures -= 1; throw new Error('boom'); }
      return { cards: 1, samples: 1, unjoined: 0, changed: [], windows: 0 };
    };
    const sampler = new QuotaSampler({
      collector, home: null, idle: 10, burst: 5, burstWindow: 10,
      clock: () => now, sleep: async (ms) => { now += ms / 1000; },
    });
    // 30 + 60 + 120 = 210 s of backoff, then the fourth reading succeeds
    const summary = await sampler.run({ duration: 400, dryRun: false });
    expect(summary.errors).toBe(3);
    expect(summary.samples).toBeGreaterThan(0);
    expect(sampler.state(now).backoff.interrupted).toBe(false);
    expect(sampler.state(now).backoff.next_attempt_at).toBeNull();
  });

  test('header-shaped text never lands in events.jsonl', () => {
    const d = home();
    const sampler = new QuotaSampler({ collector: new FakeCollector(), home: d });
    sampler._event('error', { detail: 'Authorization: Bearer abc.def' });
    sampler._event('ok', { detail: 'ordinary' });
    const text = readFileSync(join(d, 'events.jsonl'), 'utf8');
    expect(text).not.toContain('Bearer');
    expect(text).toContain('ordinary');
  });
});

describe('D-41: busy reads the vendor, idle reads the cache', () => {
  /** A sampler whose clock is a number and whose readings are recorded. */
  function rig({ changes = 1, idle = 10, burst = 10, burstWindow = 25 } = {}) {
    let now = 0;
    let left = changes;
    const collector = new FakeCollector();
    collector.kept = [];
    collector.collectCards = async (opts = {}) => {
      collector.calls += 1;
      collector.kept.push(opts.kept);
      // the first reading establishes the baseline; the next `changes` readings
      // move it, so a burst starts exactly once
      if (collector.calls > 1 && left > 0) {
        left -= 1;
        collector.percent -= 1;
      }
      collector.map = new Map([['prov-a/acc-1\u0000Month', collector.percent]]);
      if (collector.onCall) collector.onCall(collector.calls);
      return { cards: 1, samples: 1, unjoined: 0 };
    };
    const clock = () => now;
    const sleep = async (ms) => { now += ms / 1000; };
    const make = (extra = {}) => new QuotaSampler({
      collector, home: null, idle, burst, burstWindow,
      maxRequests: 120, maxBursts: 12, burstSwitch: true,
      clock, sleep, ...extra,
    });
    return { sampler: make(), make, collector, at: () => now, clock };
  }

  test('inside the window every reading is live; outside it every reading is kept=1', async () => {
    const { sampler, collector } = rig({ changes: 1, idle: 10, burst: 10, burstWindow: 25 });
    const seen = [];
    collector.onCall = () => seen.push(sampler.state().live_now);
    const summary = await sampler.run({ duration: 40, dryRun: false });
    expect(summary.errors).toBe(0);
    expect(summary.bursts).toBe(1);
    // readings 1 and 2 are cached (2 sees the move and opens the window at
    // t=10s); readings 3 and 4 are vendor reads (t=20s, t=30s inside the 25s
    // window); reading 5 is cached again once the window has closed
    expect(collector.kept.slice(0, 2)).toEqual([true, true]);
    expect(collector.kept.slice(2, 4)).toEqual([false, false]);
    expect(collector.kept[4]).toBe(true);
    expect(summary.live_reads).toBe(2);
    // the state the panel reads: the last reading's mode, per reading
    expect(seen.slice(0, 2)).toEqual([false, false]);
    expect(seen.slice(2, 4)).toEqual([true, true]);
    expect(seen[4]).toBe(false);
  }, 30_000);

  test('`live_by_default` stays false: nothing touches a vendor unless a burst is on', async () => {
    const { sampler, make, collector } = rig({ changes: 3 });
    expect(sampler.liveByDefault).toBe(false);
    const off = make({ burstSwitch: false });
    const summary = await off.run({ duration: 40, dryRun: false });
    expect(summary.bursts).toBe(0);
    // burst off: every reading is the cache, and the reading that *noticed* the
    // move says so instead of silently doing nothing
    expect(collector.kept.every((k) => k === true)).toBe(true);
    expect(summary.events.map((e) => e.event)).toContain('burst_disabled');
    expect(sampler).toBeDefined();
  }, 30_000);

  test('the live floor does not blunt the burst cadence it replaced', async () => {
    // `live_interval_seconds` (600s) exists for an operator-requested live read;
    // applying it inside a burst would turn 10-second reads into one per ten
    // minutes, which is not what D-41 chose
    const { sampler, collector } = rig({ changes: 1, idle: 10, burst: 10, burstWindow: 25 });
    sampler.liveInterval = 600;
    const summary = await sampler.run({ duration: 40, dryRun: false });
    expect(summary.live_reads).toBe(2);
    expect(summary.live_throttled).toBe(0);
    expect(collector.kept.slice(2, 4)).toEqual([false, false]);
  }, 30_000);

  test('state(): the panel can see the mode, the window and the ceilings', async () => {
    const { sampler, collector, at } = rig({ changes: 1, idle: 10, burst: 10, burstWindow: 25 });
    let during = null;
    collector.onCall = () => {
      if (collector.calls === 3) during = sampler.state(at());
    };
    await sampler.run({ duration: 40, dryRun: false });
    expect(during).not.toBeNull();
    expect(during.burst_active).toBe(true);
    expect(during.live_now).toBe(true);
    expect(during.mode).toBe('live');
    expect(during.limits.burst_interval_seconds).toBe(10);
    expect(during.limits.burst_window_seconds).toBe(25);
    expect(during.limits.max_bursts_per_hour).toBe(12);
    expect(during.limits.live_by_default).toBe(false);
    const after = sampler.state(at());
    expect(after.burst_active).toBe(false);
    expect(after.live_now).toBe(false);
  }, 30_000);
});
