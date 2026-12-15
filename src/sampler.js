// Quota sampling: notice the moment a percentage moves, without polling all day.
//
// Why the shape is what it is (measured on the prototype): a quota move is only
// knowable to the time between two readings, so the estimator's precision is
// the sampler's tempo. Polling as fast as possible would be rude to the vendor
// and useless for the 99% of the time nothing moves.
//
// **D-41 (user ruling, replaces D-25's open question): busy reads the vendor,
// idle reads magpie's cache.**
//
//   * idle — every 15 minutes (`idle_interval_seconds` = 900s), `?kept=1`, so
//     magpie's own cache answers and no vendor is touched;
//   * busy — a quota reading changed, so a **burst window** opens (60s) and
//     inside it every reading is a *live* vendor read (`kept: 0`) at
//     `burst_interval_seconds` (10s): six direct reads, then back to the cache;
//   * the hard numbers: at most 12 bursts/hour (12 x 6 = 72 vendor reads), and
//     the 120 requests/hour ceiling still applies to the whole loop;
//   * burst is OFF by default and `live_by_default` stays false: the operator
//     asks for busy-reads, the plugin never assumes them (SPEC A-2/D-41 #4).
//
// `live_interval_seconds` (600s) is the floor for an operator-requested live
// read *outside* a burst; it must not throttle the burst, or the cadence the
// user chose would be silently reduced to one read per ten minutes.
//
// When a budget is spent the sampler backs off and records `budget_exhausted`;
// it never silently keeps going and never silently stops. `state()` says which
// mode it is in right now, and `/health` and the panel show it (D-41 #3).
//
// D-44 #2: repeated *errors* back off exponentially (30 s … 15 min, reset by one
// success) and the loop **never ends**. 0.4.6 counted five consecutive errors
// and `break`-ed with `stopped_too_many_errors`; on <gateway-host> that is what
// happened at 16:12Z, and the only way back was restarting the plugin. A stop
// that nobody restarts is a silent outage, so there is no stop any more.
//
// Difference from the prototype's sampler, stated rather than hidden: the
// prototype read each provider's own usage endpoint through magpie's native
// passthrough. This one reads magpie's `/magpie/quotas?kept=1` (its cache), so
// one request covers every account and no vendor is asked at all. A burst
// therefore observes magpie's own refresh moments; it does not force a vendor
// read. `--live` exists for an operator who consciously wants fresh vendor
// reads, and it is off by default — that default is the real
// `RUNTIME_DEFAULTS.quota.live_by_default` key, not a comment.
//
// **D-46 (user ruling): sustained live.** The operator may ask for the other
// tempo entirely — every reading a vendor read (`?kept=0`), around the clock,
// never the cache. It is a switch (`sustained_live`, off by default: A-2 does
// not move) and it *supersedes* the burst window, because a window exists only
// to decide when to leave the cache and sustained mode has already left it.
//
// **D-47 (v0.5.1, measured + source): the cadence is 60 s, because magpie's own
// cache floor is 60 s.** `internal/provider/subscription_usage.go:444` answers a
// `kept=0` read from its cache while `time.Since(c.at) < time.Minute`; twelve
// reads in 25 s moved no provider's `readAt`. So 10 s was six requests for one
// cached answer — 8,640/day for data that changes at most once a minute. The
// interval is clamped up to `sustained_interval_floor_seconds` (60) rather than
// refused, and `interval_clamped_from` records what was asked, so an operator
// who types 10 sees 60 and a line that says why.
//
// At 60 s the loop asks the gateway 1,440 times a day, so three things are not
// optional: the request count is visible (`requests_today`), a 429/5xx backs
// off 30 s → 900 s instead of hammering (`degraded`), and a reading that has
// not returned when the next boundary arrives is **skipped and counted**, never
// queued. And the honest expectation: the interval reduces how long a change
// stays invisible, not how finely a vendor reports it (vendor-d answers in
// whole points; ±1 point stays ±1 point).
//
// Every reading is written to the database as a `quota_samples` row; events
// (`burst_start`, `budget_exhausted`, `error`, `reading_skipped`) are appended
// to `<home>/events.jsonl` (0600) so a gap in the samples can always be
// explained.

import { appendFileSync, chmodSync, existsSync, mkdirSync, openSync, closeSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { fmtTs } from './time.js';
import { dataSinceText } from './epoch.js';
import { DEFAULT_CONFIG, RUNTIME_DEFAULTS } from './config.js';
import { RetryBackoff } from './backoff.js';

export class SamplerError extends Error {}

/**
 * The *local* calendar day a timestamp falls in (`YYYY-MM-DD`), for "today".
 *
 * Not UTC: an operator in +08:00 reading "今日直读 0 次" at 09:00 local would be
 * looking at a counter that resets at 08:00 — the number would be true and the
 * day would be a lie. Local wall time is what the person reading `/health`
 * means by "today".
 */
export function localDayKey(seconds) {
  const d = new Date(Number(seconds) * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Did the vendor's reset advance exactly with our clock? (D-19)
 *
 * The sampler-side twin of `intervals.slidingLine`: same rule, same constants.
 * It is used where a history line is assembled from our own poll samples (no
 * vendor marker to trust): a line whose reset moves with the clock is stamped
 * `sliding_window`, because it then has no instance at all and every reading is
 * a current rate (D-13).
 *
 * The rule, in one sentence: judge *every adjacent pair* (a fixed window's
 * reset jumps by a whole window at the instance boundary, so first-vs-last over
 * one boundary looks exactly like a roll), with a tolerance that is a fraction
 * of the window's own length plus a stamp-jitter floor, **capped at half the
 * observed drift**, and call the line rolling when at least 80% of the pairs
 * pass. A tolerance may never be as large as the drift it judges; otherwise a
 * 30-59s sampling rhythm satisfies `|0 - drift| <= 60` on every pair and a
 * fixed window is stamped sliding (which nulls its start and drops the line).
 *
 * Returns null when there is nothing to judge — an honest "unknown", not a
 * guess.
 */
export function isSliding(points, lengthSeconds = null, cfg = null) {
  // F5 (v0.2.4): the three knobs come from the same config object the estimator
  // runs with, instead of module constants that had to be kept in sync by hand.
  const conf = cfg || DEFAULT_CONFIG;
  const jitter = Number(conf.sliding_jitter_seconds);
  const fraction = Number(conf.sliding_tolerance_fraction);
  const closeFraction = Number(conf.sliding_close_fraction);
  const dated = points.filter((p) => p.resets !== null && p.resets !== undefined
    && p.at !== null && p.at !== undefined);
  if (dated.length < 2) return null;
  let close = 0;
  let pairs = 0;
  for (let i = 1; i < dated.length; i += 1) {
    const a = dated[i - 1];
    const b = dated[i];
    const drift = (b.at - a.at) / 1e6;
    if (drift <= 0) continue;
    const moved = (b.resets - a.resets) / 1e6;
    let tol = Math.max(jitter, fraction * (lengthSeconds || drift));
    tol = Math.min(tol, drift / 2.0);
    pairs += 1;
    if (Math.abs(moved - drift) <= tol) close += 1;
  }
  if (!pairs) return null;
  return close / pairs >= closeFraction;
}

export class HourBudget {
  constructor(maxRequests, maxBursts, clock = () => Date.now() / 1000) {
    this.maxRequests = Math.max(1, Math.trunc(maxRequests));
    this.maxBursts = Math.max(0, Math.trunc(maxBursts));
    this.clock = clock;
    this.requests = [];
    this.bursts = [];
  }

  _prune(now) {
    const cut = now - 3600;
    this.requests = this.requests.filter((t) => t > cut);
    this.bursts = this.bursts.filter((t) => t > cut);
  }

  canRequest(now) {
    this._prune(now);
    return this.requests.length < this.maxRequests;
  }

  canBurst(now) {
    this._prune(now);
    return this.bursts.length < this.maxBursts;
  }

  takeRequest(now) {
    this._prune(now);
    this.requests.push(now);
  }

  takeBurst(now) {
    this._prune(now);
    this.bursts.push(now);
  }

  waitSeconds(now) {
    this._prune(now);
    if (this.requests.length < this.maxRequests) return 0;
    const oldest = Math.min(...this.requests);
    return Math.max(1, (oldest + 3600) - now);
  }

  snapshot(now) {
    this._prune(now);
    return {
      requests_this_hour: this.requests.length,
      max_requests_per_hour: this.maxRequests,
      bursts_this_hour: this.bursts.length,
      max_bursts_per_hour: this.maxBursts,
    };
  }
}

export class QuotaSampler {
  constructor({ collector, home, idle = RUNTIME_DEFAULTS.quota.idle_interval_seconds,
    burst = RUNTIME_DEFAULTS.quota.burst_interval_seconds,
    burstWindow = RUNTIME_DEFAULTS.quota.burst_window_seconds,
    maxRequests = RUNTIME_DEFAULTS.quota.max_requests_per_hour,
    maxBursts = RUNTIME_DEFAULTS.quota.max_bursts_per_hour,
    liveInterval = RUNTIME_DEFAULTS.quota.live_interval_seconds,
    // SPEC A-6: the two switches are read here, where they decide behaviour.
    // `burst_enabled` gates the burst (it also needs a window and a budget);
    // `live_by_default` is what `live` falls back to when the caller says
    // nothing, so the documented "off by default" is the code's default too.
    burstSwitch = RUNTIME_DEFAULTS.quota.burst_enabled,
    liveByDefault = RUNTIME_DEFAULTS.quota.live_by_default,
    // D-46: sustained live. A third switch, read in the same place for the same
    // reason — an option nothing reads is a lie (A-6).
    sustained = RUNTIME_DEFAULTS.quota.sustained_live,
    sustainedInterval = RUNTIME_DEFAULTS.quota.sustained_interval_seconds,
    // D-47: magpie answers `kept=0` from its cache for a full minute
    // (`subscription_usage.go:444`), so a shorter cadence cannot see a newer
    // number. The floor is a parameter so it can be named in `/health` and in
    // the tests instead of being a literal in two places.
    sustainedFloor = RUNTIME_DEFAULTS.quota.sustained_interval_floor_seconds,
    // SPEC A-11 / D-49: the data epoch, in microseconds. The sampler does not
    // write history — it writes *now* — but the era decides two things here:
    // the baseline a burst is compared against (`latestSampleByWindow`; a
    // pre-epoch reading would hide the first real step of the new era), and
    // what `/health.runtime.sampling` answers to "which era is being sampled".
    // A reading the gateway stamps before the epoch is still written (the store
    // keeps it with `epoch = 0`); estimation simply never sees it.
    dataSinceUs = null,
    log = () => {}, clock = null, sleep = null } = {}) {
    if (idle <= 0 || burst <= 0) throw new SamplerError('intervals must be positive');
    const askedInterval = Number(sustainedInterval);
    if (!Number.isFinite(askedInterval)) {
      throw new SamplerError(`the sustained-live interval must be a number, got ${JSON.stringify(sustainedInterval)}`);
    }
    const floorInterval = Math.max(1, Number(sustainedFloor) || 1);
    this.collector = collector;
    this.home = home;
    this.idle = idle;
    this.burst = burst;
    this.burstWindow = Math.max(0, Math.trunc(burstWindow));
    this.maxRequests = maxRequests;
    this.maxBursts = Math.max(0, Math.trunc(maxBursts));
    this.liveInterval = Math.max(0, Number(liveInterval));
    this.burstRequested = Boolean(burstSwitch);
    this.burstEnabled = this.burstRequested && this.burstWindow > 0 && this.maxBursts > 0;
    this.liveByDefault = Boolean(liveByDefault);
    // D-46: sustained live supersedes the burst window (`burst_suppressed` in
    // `/health` says which one is in effect).
    this.sustained = Boolean(sustained);
    // D-47: clamp, never refuse. A caller who asks for 10 s gets magpie's 60 s
    // floor and `interval_clamped_from: 10`, because the request itself is not
    // wrong — it is just faster than the gateway can answer with new data.
    this.sustainedFloor = floorInterval;
    this.sustainedClampedFrom = askedInterval < floorInterval ? askedInterval : null;
    this.sustainedInterval = Math.max(floorInterval, askedInterval);
    if (this.sustainedClampedFrom !== null) {
      log(`sustained live: ${this.sustainedClampedFrom}s is below magpie's ${floorInterval}s `
        + `cache floor (D-47); using ${this.sustainedInterval}s — a shorter interval only re-reads the same cached answer`);
    }
    this.log = log;
    // A-11: the epoch this sampler writes into (`null` = no epoch in force).
    this.dataSinceUs = dataSinceUs === null || dataSinceUs === undefined
      ? null : Number(dataSinceUs);
    this.clock = clock || (() => Date.now() / 1000);
    this._sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.last = new Map();
    this.lastLiveAt = null;
    /** D-44 #2: consecutive reading failures and the wait they imply. */
    this.backoff = new RetryBackoff({ now: this.clock, what: 'sampling' });
    // A-10: the request counters `/health` answers with. `requests_today` and
    // `live_reads_today` rotate at local midnight; `requests_this_hour` is the
    // same sliding hour the budget uses, so the number shown is the number the
    // loop gates on (in sustained mode the gate is off, the count is not).
    this.budget = new HourBudget(this.maxRequests, this.maxBursts, this.clock);
    this.day = { key: localDayKey(this.clock()), requests: 0, live: 0, skipped: 0 };
    // D-46: boundaries whose reading did not finish in time. A skipped tick is a
    // fact about the gateway's latency, so it is counted, not hidden.
    this.skipped = 0;
    this.lastSkippedAt = null;
    this.liveAttempts = 0;
    /** A-10: what the current failure streak is, and since when. */
    this.degradedReason = null;
    this.degradedSince = null;
    // D-41 #3: the sampler's own answer to "is it reading the vendor right now?"
    this.burstUntil = null;
    this.burstId = null;
    this.liveNow = false;
    this.lastKept = null;
    this.lastReadAt = null;
    this.reads = 0;
    this.liveReads = 0;
    this.events = [];
  }

  /**
   * The dry-run plan: what would be read, how often, under what budget.
   *
   * D-41 asked for numbers, so the burst numbers are arithmetic rather than
   * adjectives: a 60s window at a 10s interval is six vendor reads, twelve
   * bursts an hour is 72, and the idle rhythm adds four cache reads — 76 of the
   * 120 requests the ceiling allows.
   */
  plan({ duration = 0, live = this.liveByDefault } = {}) {
    const perBurst = this.burstEnabled ? Math.trunc(this.burstWindow / this.burst) + 1 : 0;
    const liveNow = this.sustained || Boolean(live);
    return {
      // D-41: a burst is a *live* window; this line is what a reader needs to
      // know that turning `burst_enabled` on is asking the vendors directly.
      live_in_burst: this.burstEnabled && !this.sustained,
      live_reads_per_burst: perBurst,
      live_reads_per_hour_max: this.sustained
        ? Math.round(3600 / this.sustainedInterval)
        : (this.burstEnabled ? this.maxBursts * perBurst : 0),
      burst_is_off_note: this.sustained
        ? 'sustained live is on: every reading is a live vendor read (D-46), the burst window has nothing to add'
        : (this.burstEnabled
          ? 'burst is on: inside each window every reading is a live vendor read'
          : 'burst is off: every reading is a cached read (?kept=1), no vendor is asked'),
      // D-46: sustained live is the one mode where the URL itself says `kept=0`
      endpoint: this.sustained
        ? 'GET <gateway>/v1/magpie/quotas?kept=0  (vendor read, D-46 sustained live)'
        : 'GET <gateway>/v1/magpie/quotas?kept=1  (magpie cache, no vendor read)',
      live_vendor_reads: liveNow,
      // D-46: which of the three policies is actually in force, and why.
      live_policy: this.sustained ? 'sustained' : (this.burstEnabled ? 'burst' : 'off'),
      sustained_live: this.sustained,
      sustained_interval_seconds: this.sustainedInterval,
      // D-47: what magpie can actually answer, and what was asked for when it
      // was faster than that. `null` = the request was already at or above the
      // floor.
      sustained_interval_floor_seconds: this.sustainedFloor,
      sustained_interval_clamped_from: this.sustainedClampedFrom,
      sustained_interval_note: this.sustained
        ? `sustained live (D-46): one vendor read every ${this.sustainedInterval}s, ?kept=0；`
          + `60 秒是 magpie 的缓存下限（D-47），更短不会拿到更新的数`
        : null,
      sustained_requests_per_day: this.sustained
        ? Math.round(86400 / this.sustainedInterval) : 0,
      burst_suppressed_by_sustained: this.sustained && this.burstRequested,
      live_interval_seconds: this.liveInterval,
      windows: ['5 hours', '7 days', 'Month', 'Credits'],
      idle_interval_seconds: this.idle,
      burst_enabled: this.burstEnabled,
      burst_requested: this.burstRequested,
      burst_interval_seconds: this.burst,
      burst_window_seconds: this.burstWindow,
      budget: {
        max_requests_per_hour: this.maxRequests,
        per_account_note: 'one GET /magpie/quotas?kept=1 covers every account, so this '
          + 'ceiling is both the global and the per-account ceiling',
        max_bursts_per_hour: this.maxBursts,
        requests_if_idle_all_hour: Math.round((3600 / this.idle) * 100) / 100,
        requests_per_burst: perBurst,
        requests_if_all_bursts: this.burstEnabled && !this.sustained ? this.maxBursts * perBurst : 0,
        // D-46 #1: at 60 s the cadence is 60/hour, *below* the cached ceiling.
        // It stays a switch, but the ceiling is not what makes it expensive —
        // the floor is why it is 60 s and not 10 (`hourly_cap_applies` keeps
        // saying true/false from the mode, not from the arithmetic).
        hourly_cap_applies: !this.sustained,
        hourly_cap_note: this.sustained
          ? `not applied in sustained live: ${this.sustainedInterval}s means `
            + `${Math.round(3600 / this.sustainedInterval)} readings/hour by design (D-46)`
          : 'applies: at most max_requests_per_hour readings in a sliding hour',
      },
      duration_seconds: duration,
      writes: 'quota_samples rows + events.jsonl (no key, no header)',
      requests_made: 0,
      note: 'dry run: no request was made and nothing was written',
    };
  }

  /**
   * The sampler's live state, for `/health.runtime.sampling` and the panel
   * (D-41 #3/: #6, A-9, A-10). `live_now` is what the last reading actually did
   * — not what it was configured to do; `mode` is the policy in force right now,
   * so sustained live answers `live` even between its own readings (and
   * `degraded` says when that promise is not being kept).
   */
  state(now = this.clock()) {
    const burstActive = this.burstUntil !== null && now < this.burstUntil;
    const day = this._rotateDay(now);
    const backoff = this.backoff.snapshot(now);
    const liveMode = this.sustained ? 'sustained' : (burstActive ? 'burst' : 'off');
    const interval = this.sustained
      ? this.sustainedInterval
      : (burstActive ? this.burst : this.idle);
    return {
      // D-46: `mode` says what the sampler is *doing*; `live_now` says what the
      // last reading was. In sustained mode the answer is live even in the 60 s
      // gap between two vendor reads (D-47: magpie cannot answer faster).
      mode: (this.sustained || this.liveNow) ? 'live' : 'cache',
      live_mode: liveMode,
      interval_seconds: interval,
      // D-47 #5: the sentence an operator reads when asking "why not 10 s".
      interval_why: this.sustained
        ? `sustained live (D-46): one vendor read every ${this.sustainedInterval}s, ?kept=0；`
          + '60 秒是 magpie 的缓存下限（D-47），更短不会拿到更新的数'
        : (burstActive
          ? `burst window: one vendor read every ${this.burst}s until the window closes`
          : `idle: one cached read every ${this.idle}s, ?kept=1`),
      sustained_live: this.sustained,
      sustained_interval_seconds: this.sustainedInterval,
      // A-11: the era this sampler is writing into, as the sampler itself knows
      // it (not as the option record asked) — the same value `/health.runtime`
      // and the report's `epoch.start` carry.
      data_since: this.dataSinceUs === null ? null : dataSinceText(this.dataSinceUs),
      // D-47: the floor, and what was asked for when the answer had to be
      // clamped up to it. `interval_clamped_from: null` means the request was
      // already at or above magpie's cache floor.
      sustained_interval_floor_seconds: this.sustainedFloor,
      interval_clamped_from: this.sustainedClampedFrom,
      interval_clamped_note: this.sustainedClampedFrom === null ? null
        : `asked for ${this.sustainedClampedFrom}s, magpie answers a kept=0 read from its own cache `
          + `for a full minute (D-47): using ${this.sustainedInterval}s`,
      // D-46 #6: both switches on — say which one wins instead of letting a
      // reader guess from two booleans.
      burst_suppressed_by_sustained: this.sustained && this.burstRequested,
      live_now: Boolean(this.liveNow),
      burst_active: burstActive,
      burst_until: this.burstUntil === null ? null : fmtTs(this.burstUntil * 1e6),
      burst_seconds_left: burstActive ? Math.max(0, Math.round(this.burstUntil - now)) : 0,
      burst_id: this.burstId,
      last_read: this.lastReadAt === null ? null : {
        at: fmtTs(this.lastReadAt * 1e6),
        kept: this.lastKept,
        vendor_read: this.lastKept === false,
        // A-9: the source the sample rows of that reading carry, derived from
        // the request exactly as `collectCards` derives it
        source: this.lastKept === false ? 'live' : 'poll',
      },
      reads: this.reads,
      live_reads: this.liveReads,
      // A-10: attempts, not just successes — a rate-limited minute still spent
      // requests on the gateway
      live_attempts: this.liveAttempts,
      requests_today: day.requests,
      live_reads_today: day.live,
      requests_this_hour: this.budget.snapshot(now).requests_this_hour,
      // A-10's "daily request volume" is this sampler's volume. The 15-minute
      // ledger pull is a different loop with its own state (`collection`), and
      // folding it in here would make the number impossible to check against the
      // gateway's quota-read count — so it is said, not merged.
      counters_note: 'requests_today / requests_this_hour count this sampler\'s readings '
        + '(one GET /magpie/quotas each, no hidden retries); the ledger pull is a separate loop '
        + 'and is not counted here',
      // D-46: boundaries whose reading was still in flight are counted, not
      // queued — the number is how a reader sees a slow gateway without
      // reading the event log
      skipped_total: this.skipped,
      skipped_today: day.skipped,
      last_skipped_at: this.lastSkippedAt === null ? null : fmtTs(this.lastSkippedAt * 1e6),
      last_live_at: this.lastLiveAt === null ? null : fmtTs(this.lastLiveAt * 1e6),
      // A-10: the safety valve, in the same block as the mode. `degraded` is
      // true while a failure streak is being backed off; the samples written
      // during it are none, and no cached value is relabelled to fill the gap.
      degraded: backoff.interrupted,
      degraded_reason: backoff.interrupted ? this.degradedReason : null,
      degraded_since: backoff.interrupted && this.degradedSince !== null
        ? fmtTs(this.degradedSince * 1e6) : null,
      next_retry_at: backoff.next_attempt_at,
      seconds_until_retry: backoff.seconds_until_retry,
      // D-44 #2: the reading loop's failures and its next attempt. `/health`
      // shows this beside the mode, and it never says "stopped".
      backoff,
      limits: {
        idle_interval_seconds: this.idle,
        burst_interval_seconds: this.burst,
        burst_window_seconds: this.burstWindow,
        max_bursts_per_hour: this.maxBursts,
        max_requests_per_hour: this.maxRequests,
        // A-10/D-46: the cached-read ceiling is about *cached* reads; the
        // sustained cadence is 60 s (D-47), so it never needs to bend it.
        hourly_cap_applies: !this.sustained,
        live_interval_seconds: this.liveInterval,
        live_by_default: this.liveByDefault,
        burst_enabled: this.burstEnabled,
        burst_requested: this.burstRequested,
        sustained_live: this.sustained,
        sustained_interval_seconds: this.sustainedInterval,
        sustained_interval_floor_seconds: this.sustainedFloor,
        interval_clamped_from: this.sustainedClampedFrom,
        sustained_requests_per_day: Math.round(86400 / this.sustainedInterval),
      },
      note: this.sustained
        ? `sustained live (D-46): every reading is ?kept=0 at ${this.sustainedInterval}s `
          + '(60 秒是 magpie 的缓存下限，D-47); a 429/5xx backs off 30s..900s'
        : 'live reads happen only inside a burst window (D-41); outside it every '
          + 'reading is ?kept=1',
    };
  }

  /** Rotate the "today" counters when the local calendar day changes. */
  _rotateDay(now) {
    const key = localDayKey(now);
    if (key !== this.day.key) {
      this.day = { key, requests: 0, live: 0, skipped: 0 };
    }
    return this.day;
  }

  /** A-10: count the request at the moment it is issued, success or not. */
  _countRequest(now, live) {
    const day = this._rotateDay(now);
    day.requests += 1;
    if (live) day.live += 1;
    return day;
  }

  /** D-46: boundaries that elapsed while the previous reading was in flight. */
  _skip(now, missed) {
    if (missed <= 0) return 0;
    const day = this._rotateDay(now);
    day.skipped += missed;
    this.skipped += missed;
    this.lastSkippedAt = now;
    return missed;
  }

  _event(code, extra = {}) {
    const rec = { t: fmtTs(Date.now() * 1000), event: code, ...extra };
    this.events.push(rec);
    if (!this.home) return rec;
    try {
      mkdirSync(this.home, { recursive: true, mode: 0o700 });
      const path = join(this.home, 'events.jsonl');
      const fresh = !existsSync(path);
      if (fresh) {
        const fd = openSync(path, 'a', 0o600);
        closeSync(fd);
      }
      const line = `${JSON.stringify(rec)}\n`;
      if (/bearer |authorization|x-api-key/i.test(line)) return rec; // never write header-shaped text
      appendFileSync(path, line, { mode: 0o600 });
      if (fresh) chmodSync(path, 0o600);
    } catch (e) {
      this.log(`event write failed: ${e.message}`);
    }
    return rec;
  }

  /** One reading. Returns which windows moved, and whether a burst started. */
  async tick({ live = false } = {}) {
    // A-10/D-46: one reading is one GET. The sampler owns the retry policy
    // (exponential backoff, 30 s … 900 s), so the HTTP client must not add two
    // of its own behind a 429 — that would turn one reading into three requests
    // and make `requests_today` a number that hides them.
    const res = await this.collector.collectCards({ kept: !live, retries: 0 });
    const latest = this.collector.store
      ? this.collector.store.latestSampleByWindow({ epochUs: this.dataSinceUs })
      : new Map();
    const changed = [];
    for (const [key, value] of latest) {
      const prev = this.last.get(key);
      if (prev !== undefined && prev !== value) changed.push(key);
      this.last.set(key, value);
    }
    return { ...res, changed, windows: latest.size };
  }

  /**
   * The loop. Two tempos (D-41) and, when the operator asks for it, a third:
   * sustained live (D-46) — a vendor read every 60 s (D-47: magpie's own cache
   * floor; a shorter interval is clamped up to it), on an absolute grid.
   *
   * `duration` bounds a run (0 = until interrupted), so a real short run can be
   * evidence without leaving a daemon behind.
   */
  async run({ duration = 0, live = this.liveByDefault, dryRun = true } = {}) {
    const summary = {
      dry_run: dryRun, live: this.sustained || Boolean(live), requests: 0, samples: 0,
      changes: 0, bursts: 0, budget_exhausted: 0, errors: 0, skipped: 0,
      live_reads: 0, live_attempts: 0, duration_seconds: duration, events: [],
      sustained_live: this.sustained, sustained_interval_seconds: this.sustainedInterval,
    };
    if (dryRun) {
      Object.assign(summary, this.plan({ duration, live }));
      summary.live_reads = 0;
      summary.live_attempts = 0;
      return summary;
    }
    const budget = this.budget = new HourBudget(this.maxRequests, this.maxBursts, this.clock);
    const started = this.clock();
    // D-46: sustained live runs on an absolute grid. `nextAt` is the next
    // boundary; a boundary that arrives while the previous reading is still in
    // flight is *skipped and counted*, never queued — a queue would turn a slow
    // gateway into a burst of piled-up requests the moment it answers.
    let nextAt = this.sustained ? started : null;
    let burstUntil = null;
    let burstId = null;
    let consecutive = 0;
    let liveThrottled = 0;
    let exhaustedReported = false;
    let sustainedBurstNoted = false;
    while (true) {
      let now = this.clock();
      if (duration && now - started >= duration) break;
      // D-47: a boundary at or past the deadline is not a reading — `duration`
      // bounds the run, and a timer that fires a millisecond early must not turn
      // "120 s at 60 s" into three reads (the wall clock, unlike the virtual
      // one, is allowed to be a hair short). Sleep out the remainder so a
      // 120 s run still lasts 120 s.
      if (this.sustained && nextAt !== null && duration && nextAt - started >= duration) {
        const left = duration - (now - started);
        if (left > 0) await this._sleep(left * 1000);
        break;
      }
      if (this.sustained && nextAt !== null) {
        if (now < nextAt) {
          let wait = nextAt - now;
          if (duration) wait = Math.min(wait, Math.max(0, duration - (now - started)));
          if (wait <= 0) break;
          await this._sleep(wait * 1000);
          now = this.clock();
          if (duration && now - started >= duration) break;
        } else if (now > nextAt) {
          // The reading planned for `nextAt` is happening late; every boundary
          // that elapsed *before* it (a whole interval or more) was skipped.
          const late = now - nextAt;
          if (late >= this.sustainedInterval) {
            const missed = Math.floor(late / this.sustainedInterval);
            summary.skipped += this._skip(now, missed);
            summary.events.push(this._event('reading_skipped', {
              missed,
              interval_seconds: this.sustainedInterval,
              late_seconds: Math.round(late),
              reason: 'the previous reading had not returned when this boundary arrived',
            }));
          }
        }
      }
      if (!this.sustained && !budget.canRequest(now)) {
        if (!exhaustedReported) {
          summary.events.push(this._event('budget_exhausted', budget.snapshot(now)));
          summary.budget_exhausted += 1;
          exhaustedReported = true;
        }
        let wait = budget.waitSeconds(now);
        if (duration) wait = Math.min(wait, Math.max(0, duration - (now - started)));
        if (wait <= 0) break;
        await this._sleep(wait * 1000);
        continue;
      }
      exhaustedReported = false;
      budget.takeRequest(now);
      summary.requests += 1;
      this.reads += 1;
      const readStart = now;
      let res;
      try {
        // D-41: inside a burst window every reading asks the vendors directly,
        // at the burst interval. Outside it, a reading is `?kept=1` unless the
        // operator asked for live and its own floor allows it — and that floor
        // must not blunt the burst, or the 10-second cadence the user chose
        // would quietly become one read per ten minutes.
        //
        // D-46: sustained live is neither of those. It is live on every
        // reading, so the burst window has nothing to add and the live floor
        // must not throttle it either.
        const inBurstWindow = burstUntil !== null && now < burstUntil;
        let effectiveLive = false;
        if (this.sustained) {
          effectiveLive = true;
        } else if (inBurstWindow) {
          effectiveLive = true;
        } else if (live && this.liveInterval > 0
            && this.lastLiveAt !== null && now - this.lastLiveAt < this.liveInterval) {
          effectiveLive = false;
          liveThrottled += 1;
          summary.events.push(this._event('live_throttled', {
            reason: 'live_interval',
            min_seconds_between_live_reads: this.liveInterval,
            seconds_since_last: Math.round(now - this.lastLiveAt),
          }));
        } else {
          effectiveLive = Boolean(live);
        }
        // A-10: count the request when it is issued, not when it succeeds
        this._countRequest(now, effectiveLive);
        if (effectiveLive) {
          this.lastLiveAt = now;
          this.liveAttempts += 1;
          summary.live_attempts += 1;
        }
        // the state the panel and /health read: the *last* reading's mode, not
        // the configured one
        this.liveNow = effectiveLive;
        this.stateNow = now;
        res = await this.tick({ live: effectiveLive });
        this.lastKept = !effectiveLive;
        this.lastReadAt = now;
        // A-9: `live_reads` counts readings that really were vendor reads and
        // really returned; an attempt that failed is `live_attempts`, not this.
        if (effectiveLive) {
          this.liveReads += 1;
          summary.live_reads += 1;
        }
      } catch (e) {
        consecutive += 1;
        summary.errors += 1;
        const code = (e && e.code) ? String(e.code) : 'error';
        // A-10: the failure streak and its reason, in the same block as the
        // mode. A 429/5xx lands here as `rate_limited` / `server_error`; both
        // back off (30 s … 900 s) and neither writes a sample.
        const wasClean = this.backoff.consecutive === 0;
        if (wasClean) this.degradedSince = now;
        this.degradedReason = code;
        summary.events.push(this._event('error', {
          detail: String(e.message).slice(0, 200), code,
        }));
        // D-44 #2: back off, never stop. The wait doubles from 30 s and is
        // capped at 15 minutes, so a gateway that is down for an hour is asked
        // once every 15 minutes — not hammered, and not forgotten either.
        this.backoff.recordFailure(now, e.message);
        const wait = Math.max(1, this.backoff.delaySeconds());
        summary.events.push(this._event('retry_backoff', {
          consecutive_errors: consecutive,
          delay_seconds: wait,
          next_retry_in_seconds: wait,
          backoff_max_seconds: this.backoff.max,
          degraded: true,
          reason: code,
          policy: 'never stops: the loop keeps trying at the capped interval',
        }));
        summary.backoff_seconds = wait;
        summary.backoff_max_seconds = this.backoff.max;
        let step = wait;
        if (duration) step = Math.min(step, Math.max(0, duration - (this.clock() - started)));
        if (step <= 0) break;
        await this._sleep(step * 1000);
        // D-46: after a backoff the next reading starts immediately; the 60 s
        // grid resumes from that reading.
        if (this.sustained) nextAt = this.clock();
        continue;
      }
      consecutive = 0;
      this.backoff.recordSuccess(now);
      this.degradedReason = null;
      this.degradedSince = null;
      summary.samples += res.samples;
      summary.windows = res.windows;
      if (res.changed.length) {
        summary.changes += 1;
        if (this.sustained) {
          // D-46 #6: both switches on — sustained wins, said once per run
          // instead of silently ignoring the burst switch.
          if (!sustainedBurstNoted) {
            sustainedBurstNoted = true;
            summary.events.push(this._event('burst_suppressed', {
              reason: 'sustained_live',
              windows: res.changed,
              detail: 'sustained live reads the vendor on every tick, so there is no window to open (D-46 #6)',
            }));
          }
        } else if (!this.burstEnabled) {
          // burst is off by default: edge precision is something an operator
          // asks for, not something the plugin does on its own
          summary.events.push(this._event('burst_disabled', { windows: res.changed }));
        } else if (budget.canBurst(now)) {
          budget.takeBurst(now);
          burstId = (burstId || 0) + 1;
          burstUntil = now + this.burstWindow;
          summary.bursts += 1;
          summary.events.push(this._event('burst_start', {
            windows: res.changed, burst_id: burstId, burst_window_seconds: this.burstWindow,
          }));
        } else {
          summary.budget_exhausted += 1;
          summary.events.push(this._event('budget_exhausted', {
            reason: 'bursts', windows: res.changed, ...budget.snapshot(now),
          }));
        }
      }
      const inBurst = burstUntil !== null && now < burstUntil;
      this.burstUntil = burstUntil;
      this.burstId = burstId;
      if (burstUntil !== null && !inBurst) {
        burstUntil = null;
        burstId = null;
        this.burstUntil = null;
        this.burstId = null;
        summary.events.push(this._event('burst_end'));
      }
      if (this.sustained) {
        // the next boundary is measured from when this reading *started*, so a
        // slow reading compresses nothing and overlapping nothing
        nextAt = readStart + this.sustainedInterval;
        continue;
      }
      let step = inBurst ? this.burst : this.idle;
      if (inBurst) step = Math.min(step, Math.max(0, burstUntil - now));
      if (duration) step = Math.min(step, Math.max(0, duration - (this.clock() - started)));
      if (step <= 0) break;
      await this._sleep(step * 1000);
    }
    summary.budget_snapshot = budget.snapshot(this.clock());
    summary.live_throttled = liveThrottled;
    // the loop has stopped, so nothing is being read right now
    this.liveNow = false;
    summary.state = this.state(this.clock());
    return summary;
  }
}
