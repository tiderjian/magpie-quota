// Estimation knobs — a byte-for-byte port of mqproto/config.py.
//
// Nothing here is invented: every number has the ADR note that put it there.
// The JS and Python implementations must agree on this file or the golden
// comparison is meaningless, so `config.js` and `config.py` are changed
// together or not at all.

export const DEFAULT_CONFIG = Object.freeze({
  // D-13: the 5-hour window has no rhythm factor at all. A 5-hour reading is
  // the current rate of a rolling window; x144 turned a 1-point integer reading
  // into 4,608,000 tokens/month, so it is listed as excluded and never becomes
  // a month quota.
  window_per_month: { Month: 1.0, '7 days': 5.0 },
  calendar_equiv: { Month: 1.0, '7 days': 30.0 / 7.0 },
  month_excluded_windows: ['5 hours'],
  primary_order: ['Month', '7 days', '5 hours'],
  f_floor: 0.05,
  min_calls: 20,
  quantum: 0.005,
  conflict_threshold: 0.30,
  // D-24 (user ruling, replaces ADR-0001 D-1's choice): the external basis is
  // `tokens_total = in + out + cache_read + cache_write`. `reasoning` is never
  // added — magpie computes the non-reasoning body as `output - reasoning`
  // (`internal/usage/ledger.go:1159`), so it is a subset of `out` and adding it
  // would count the same tokens twice. `tokens_io` stays selectable: it is the
  // old basis, carried beside every number for rollback and comparison.
  tokens_basis: 'tokens_total',
  model_weight: 1.0,
  model_weights: {},
  coverage_slack_seconds: 60,
  coverage_short_fraction: 0.10,
  coverage_short_end_fraction: 0.02,
  month_nominal_seconds: 30 * 86400,
  instance_tolerance_seconds: 120,
  stale_start_margin: 0.10,
  window_max_seconds: { Month: 31 * 86400, '7 days': 7 * 86400, '5 hours': 5 * 3600 },
  full_left_epsilon: 0.05,
  history_stale_seconds: 900,

  max_interval_seconds: 6 * 3600,
  interval_dominance: 0.95,
  interval_sum_delta_floor: 0.05,
  interval_min_count: 5,
  boundary_epsilon_fallback_seconds: 60.0,
  boundary_epsilon_min_requests: 10,
  // D-14: interval-vs-whole-window T/f is a *consistency* note (both paths use
  // the same tokens and deltas, so they agree by construction); the independent
  // check is `stability`, the split of the batch into halves.
  interval_cross_check_threshold: 0.20,
  stability_threshold: 0.20,
  // D-19: is the window rolling? The tolerance is a fraction of the window's
  // own length plus a stamp-jitter floor, always capped at half the observed
  // drift (a tolerance may never be as large as the drift it judges). The old
  // absolute 60s floor was larger than a 30-59s rhythm's drift, so a fixed
  // window passed every pair and the whole line was stamped sliding.
  sliding_tolerance_fraction: 0.01,
  sliding_jitter_seconds: 5.0,
  sliding_close_fraction: 0.8,
  // D-20: a reading that jumps is a scale change, not consumption. A rise is
  // always cap_changed (its tokens are not entered); a fall must first be an
  // outlier of its own instance (>=25 points and >=4x the median step) and then
  // be confirmed by the tokens (implied rate < the instance's median rate / 3).
  cap_cut_min_delta: 0.25,
  cap_cut_step_ratio: 4.0,
  cap_cut_rate_ratio: 3.0,
  interval_source_policy: 'prefer_declared',

  short_window_gates: {
    '7 days': { sum_delta_min: 0.10, min_intervals: 5 },
  },
  instance_band_min_instances: 2,
  model_over_account_tolerance: 0.001,
  // --- D-27: method sensitivity ------------------------------------------
  // The *spans* are not here on purpose: 1 / 7 / 14 days are a ruling
  // (`intervals.SENSITIVITY_DAYS`), because a configurable list would let a
  // caller pick the three spans that happen to agree — exactly the false
  // precision this rule exists to remove. What is tunable is only how the
  // disagreement is *judged*: above the first value a number may not be called
  // trustworthy, above the second it is reference-only.
  sensitivity_cv_wide: 0.30,
  sensitivity_cv_reference_only: 0.60,
  // The report records this in `meta.config`, so it is part of the compared
  // baseline and has to match the reference implementation bit for bit. The
  // *runtime* default the collector obeys is `RUNTIME_DEFAULTS.usage.pagination`
  // below; the two must say the same thing, and `tests/collect.test.js` asserts
  // exactly that — a key that only ever appears in a report is the A-6 shape.
  pagination: 'offset',
});

// Window label -> length in seconds, only where the length is genuinely fixed.
export const WINDOW_SECONDS = Object.freeze({ '5 hours': 5 * 3600, '7 days': 7 * 86400 });

/**
 * Production runtime defaults — deliberately conservative, and the reason each
 * number is what it is.
 *
 * These are *not* estimator knobs (a change here cannot move a number); they
 * bound what the plugin asks of magpie. One GET of `/magpie/quotas?kept=1`
 * answers for every account from magpie's own cache, so a burst observes
 * magpie's refresh moments and never forces a vendor read; `live` does force
 * one and therefore has its own floor.
 */
export const RUNTIME_DEFAULTS = Object.freeze({
  quota: {
    // cached reads: >= 15 minutes apart. A percentage step is visible to the
    // time between two reads, but a 10-minute rhythm was already finer than the
    // vendor's own step and cost traffic for nothing.
    idle_interval_seconds: 900,
    // a real vendor read is the expensive one: >= 10 minutes, and never as the
    // default (`live` is an explicit operator choice)
    live_interval_seconds: 600,
    live_by_default: false,
    // one GET covers every account, so this global ceiling is also the
    // per-account ceiling: 120 requests/hour/account.
    max_requests_per_hour: 120,
    // burst is OFF by default, and `burst_enabled` is the switch that says so —
    // the sampler reads it (SPEC A-6: a key nothing reads is a lie, so it is
    // either wired up or deleted). Turning it on is asking for edge precision on
    // purpose; it still needs a window and a budget, so both are real numbers.
    //
    // D-41 (user ruling, replaces D-25's open question): **busy reads the vendor
    // directly, every 10 s**; idle reads magpie's cache. So inside a burst
    // window every reading is `kept: 0` at `burst_interval_seconds` (10 s), and
    // outside it every reading is `kept: 1` — the default posture does not move
    // (`live_by_default` stays false). The window is 60 s (six vendor reads),
    // and at most 12 bursts an hour, i.e. 72 vendor reads/hour against the
    // 120/hour ceiling, with the other 4-6 requests being idle cache reads.
    burst_enabled: false,
    // D-46 (user ruling): **sustained live** — the operator may ask for every
    // reading to be a vendor read, not only inside a burst window. Off by
    // default, because A-2 is the standing posture: a plugin that asks vendors
    // without being told is the defect this whole file guards against.
    //
    // D-47 (v0.5.1, measured on the real gateway + read off the source): **60 s
    // is magpie's own cache floor**, not a taste. `internal/provider/
    // subscription_usage.go:444` answers a `kept=0` read out of its cache while
    // `time.Since(c.at) < time.Minute` and does not start a vendor read at all;
    // twelve `kept=0` reads in 25 s moved no provider's `readAt`, and only a
    // read sent 80 s later saw a newer number. 60 s is therefore the fastest
    // cadence that can carry new information; anything shorter multiplies the
    // traffic (six reads of the same cached answer). 60 s is 1,440 reads/day;
    // the old 10 s default would have been 8,640 for no extra data.
    //
    // The cadence is still not the precision: vendor-d answers in whole
    // percentage points, so ±1 point stays ±1 point no matter how often we
    // read (D-46 #4). What the floor buys is *how soon* a change is seen.
    sustained_live: false,
    // A-17 / D-62 (v0.8.0, user ruling): the production cadence moves
    // 1800 s -> 65 s. Each read records (at_us, left, resets_us); interval
    // boundaries are the LOCAL sample time at_us. The 60 s value below is
    // still the CACHE FLOOR
    // (D-47) and the clamp target — this changes the chosen cadence, not the
    // gateway's cache TTL. 65 s ≈ 1329 reads/day/account; see the delivery
    // note for the volume and rate-limit assessment.
    sustained_interval_seconds: 65,
    // The floor is a value, not a comment: `QuotaSampler` clamps a requested
    // interval up to it and records what was asked (`interval_clamped_from`)
    // instead of refusing — an operator who types 10 gets 60 plus a line
    // saying why. No document or panel may claim a 10 s read (D-47 #5).
    sustained_interval_floor_seconds: 60,
    burst_interval_seconds: 10,
    burst_window_seconds: 60,
    max_bursts_per_hour: 12,
  },
  usage: {
    // incremental ledger pull: >= 15 minutes
    interval_seconds: 900,
    page_limit: 500,
    // D-42(a): the pull starts at the newest row already held, less this much
    // overlap (2 h), so a row on the boundary is never lost and a changed row is
    // re-read. Only an empty store reads the whole `days` window.
    incremental_overlap_seconds: 7200,
    // D-42(b): pages are *adaptive* — `ceil(total_reported / limit) + margin`,
    // bounded by a hard ceiling. `max_pages_per_run` is the blind cap used while
    // no total is known yet (a pull may not guess how long the answer is), and
    // `max_pages_hard` is the number that may never be exceeded: 400 pages x 500
    // rows = 200,000 rows. A real gateway with 108,373 rows over 45 days needs
    // 217 pages, so the ceiling is above the observed size and the adaptive
    // allowance is what actually bounds a cycle. Reaching either cap is recorded
    // as `truncated` and the pull resumes where it stopped (D-42(c)).
    max_pages_per_run: 40,
    page_margin: 3,
    max_pages_hard: 400,
    // D-42(c): a half-finished assembly may be resumed for this long (1 h); past
    // that it is discarded and the window is read again from its start.
    resume_max_age_seconds: 3600,
    // D-42(c): the certified window stops this far behind the wall clock (60 s),
    // so a row written while the pull is in flight can never turn "the count I
    // reconciled" into a lie. The last minute is fetched next cycle.
    certify_lag_seconds: 60,
    // D-44 #3: one cycle's time budget for the ledger step, in seconds. It is a
    // *per-cycle* number, rearmed at the start of every pull, and it is what an
    // operator sets when a gateway is slow. Before 0.4.7 the same 300 s was a
    // deadline fixed when the HTTP client was constructed — i.e. when the
    // *process* started — so every pull after five minutes of uptime failed
    // instantly with `budget_exceeded`, five times, and then the loop stopped.
    pull_budget_seconds: 300,
    // D-44 #2: consecutive failures back off exponentially (30 s, 60 s, 120 s,
    // … capped at 15 minutes) and never stop. A design that stops has to answer
    // "who restarts it?"; on the real box nobody did, and collection was dead
    // for half an hour while the panel kept showing numbers.
    retry_backoff_base_seconds: 30,
    retry_backoff_max_seconds: 900,
    // the first run has no cursor to resume from, so it may read the journal to
    // its end — with progress lines, and still bounded by the same page limit
    first_run_allow_full: true,
    first_run_max_pages: 500,
    // SPEC A-3 / D-28: offset pages are the default, because only they carry the
    // `period` echo and the `total` the snapshot reconciles against. The keyset
    // feed has neither, so it is opt-in (`pagination: 'keyset'`) and can never
    // be the reconciliation path.
    pagination: 'offset',
  },
  // D-42(d): how old the newest usage row may be before the data stops being
  // called fresh. The pull runs every 15 minutes, so a healthy store is a few
  // minutes behind; 15 minutes is "on schedule", and past 30 minutes the page
  // and `/health` say the data is not fresh instead of letting a reader assume
  // the numbers are current.
  freshness: {
    fresh_within_seconds: 900,
    stale_after_seconds: 1800,
  },
});

export function nominalSeconds(name, cfg) {
  if (name in WINDOW_SECONDS) return Number(WINDOW_SECONDS[name]);
  if (name === 'Month') return Number(cfg.month_nominal_seconds);
  return null;
}

/** A config with `overrides` applied; an unknown key is an error, as in Python. */
export function mergeConfig(overrides = null) {
  const cfg = structuredClone(DEFAULT_CONFIG);
  for (const [k, v] of Object.entries(overrides || {})) {
    if (!(k in cfg)) throw new Error(`unknown config key: ${k}`);
    cfg[k] = v;
  }
  return cfg;
}

export function windowMult(name, cfg) {
  return cfg.window_per_month[name] ?? null;
}

export function calendarMult(name, cfg) {
  return cfg.calendar_equiv[name] ?? null;
}
