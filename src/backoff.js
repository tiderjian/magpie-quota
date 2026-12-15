// Consecutive failures back off; they never stop the collector (D-44 #2).
//
// Why this module exists. v0.4.6's sampler had the shape everybody writes
// first: count consecutive errors, and after the fifth one `break` out of the
// loop with a `stopped_too_many_errors` event. On the real box (<gateway-host>)
// that is *exactly* what happened — five `budget_exceeded` events at 16:12Z,
// then nothing for thirty minutes, `last_cycle` frozen at 15:59Z, and the only
// way back was restarting the plugin. D-44's ruling is the one sentence that
// kills this whole class of design: **any "give up after N" must answer "who
// restarts it?" — and if nobody does, it may not be written as a stop.**
//
// So the policy here is:
//
//   * the wait grows 30 s, 60 s, 120 s, 240 s, 480 s, then 900 s (15 minutes)
//     and stays there — a gateway that has been down for an hour is asked once
//     every 15 minutes, not hammered and not forgotten;
//   * one success resets it to zero, and the next failure starts at the base
//     again (a flapping link must not inherit yesterday's 15-minute wait);
//   * the state is a *snapshot* that `/health`, `/summary` and the panel's
//     first line all read, so "interrupted, backing off, next try in N" is one
//     decision rendered three ways — never three thresholds.
//
// Nothing in this file touches the network, the clock or the filesystem: it is
// arithmetic over timestamps the callers pass in, which is what makes it
// testable without waiting 15 minutes.

import { RUNTIME_DEFAULTS } from './config.js';
import { fmtTs } from './time.js';

/**
 * The wait before the next attempt after `failures` consecutive failures.
 *
 * `failures = 1` is the first failure, so the first wait is the base (30 s).
 * `2 ** (n - 1)` on purpose: doubling is the shape that is cheap to reason
 * about, and the cap is a number an operator can recognise in `/health`.
 */
export function backoffDelaySeconds(failures, {
  base = RUNTIME_DEFAULTS.usage.retry_backoff_base_seconds,
  max = RUNTIME_DEFAULTS.usage.retry_backoff_max_seconds,
} = {}) {
  const b = Math.max(1, Number(base) || 1);
  const m = Math.max(b, Number(max) || b);
  const n = Math.max(0, Math.trunc(Number(failures) || 0));
  if (n <= 0) return 0;
  return Math.min(b * 2 ** (n - 1), m);
}

/**
 * The failure counter, the wait it implies, and the next attempt's stamp.
 *
 * `now` is seconds since the epoch (the same unit `Client` uses), because every
 * other timing decision in this plugin is in seconds. The stamps it hands out
 * are microseconds, because that is what the report and `/health` speak.
 */
export class RetryBackoff {
  constructor({
    base = RUNTIME_DEFAULTS.usage.retry_backoff_base_seconds,
    max = RUNTIME_DEFAULTS.usage.retry_backoff_max_seconds,
    now = () => Date.now() / 1000,
    what = 'collection',
  } = {}) {
    this.base = Math.max(1, Number(base) || 1);
    this.max = Math.max(this.base, Number(max) || this.base);
    this.now = now;
    this.what = what;
    this.consecutive = 0;
    this.lastError = null;
    this.lastFailureAt = null;
    this.lastSuccessAt = null;
    this.nextAttemptAt = null;
    this.failuresTotal = 0;
    this.successesTotal = 0;
  }

  delaySeconds() {
    return backoffDelaySeconds(this.consecutive, { base: this.base, max: this.max });
  }

  /** One attempt worked: the counter and the wait go back to zero. */
  recordSuccess(at = this.now()) {
    this.consecutive = 0;
    this.nextAttemptAt = null;
    this.lastSuccessAt = at;
    this.successesTotal += 1;
    return this;
  }

  /**
   * One attempt failed: count it, and schedule the next one.
   *
   * Note what this does *not* do: it never marks the loop finished. The caller
   * keeps its `while`, waits `delaySeconds()` and tries again — forever.
   */
  recordFailure(at = this.now(), detail = null) {
    this.consecutive += 1;
    this.failuresTotal += 1;
    this.lastFailureAt = at;
    if (detail !== null && detail !== undefined) this.lastError = String(detail).slice(0, 500);
    this.nextAttemptAt = at + this.delaySeconds();
    return this;
  }

  /** Called by a loop that is about to wait out a failure. */
  waitSeconds(now = this.now()) {
    if (this.consecutive <= 0) return 0;
    if (this.nextAttemptAt === null) return this.delaySeconds();
    return Math.max(0, this.nextAttemptAt - now);
  }

  /**
   * The block `/health.collection`, `/summary.collection` and the panel read.
   *
   * `interrupted` is the question a reader actually has ("is anything still
   * collecting?"), `next_attempt_at`/`seconds_until_retry` are the answer to
   * "when will it try again", and `policy` is there so nobody has to read the
   * source to learn that the loop does not give up.
   */
  snapshot(now = this.now(), extra = {}) {
    const interrupted = this.consecutive > 0;
    const delay = this.delaySeconds();
    const wait = this.waitSeconds(now);
    const us = (sec) => (sec === null || sec === undefined ? null
      : Math.round(Number(sec) * 1e6));
    const iso = (v) => (v === null || v === undefined ? null : fmtTs(v));
    return {
      interrupted,
      consecutive_failures: this.consecutive,
      failures_total: this.failuresTotal,
      successes_total: this.successesTotal,
      last_error: this.lastError,
      last_failure_at_us: us(this.lastFailureAt),
      last_success_at_us: us(this.lastSuccessAt),
      last_failure_at: iso(us(this.lastFailureAt)),
      last_success_at: iso(us(this.lastSuccessAt)),
      next_attempt_at_us: interrupted ? us(this.nextAttemptAt) : null,
      next_attempt_at: interrupted ? iso(us(this.nextAttemptAt)) : null,
      seconds_until_retry: interrupted ? Math.max(0, Math.round(wait)) : null,
      backoff_seconds: interrupted ? delay : 0,
      backoff_base_seconds: this.base,
      backoff_max_seconds: this.max,
      never_stops: true,
      policy: `exponential backoff from ${this.base}s, capped at ${this.max}s; `
        + 'collection is never stopped — a stop would need someone to restart it',
      ...extra,
    };
  }
}

/**
 * "采集中断，正在退避：下次重试 12 秒后" — layers 1 and 2 may not show a code
 * (SPEC C-6), so the one sentence a reader needs is built here, from the same
 * numbers `/health` answers with.
 *
 * The clock time of the retry is the panel's business (it knows the reader's
 * zone); this sentence stays relative, which cannot be wrong.
 */
export function backoffSentenceZh(collection) {
  if (!collection || !collection.interrupted) {
    return collection && collection.never_run
      ? '还没有跑过一轮采集'
      : '采集正常';
  }
  const secs = collection.seconds_until_retry;
  const wait = secs === null || secs === undefined
    ? '稍后'
    : (secs < 60 ? `${Math.max(1, Math.round(secs))} 秒后` : `${Math.round(secs / 60)} 分钟后`);
  return `采集中断，正在退避，下次重试 ${wait}`;
}
