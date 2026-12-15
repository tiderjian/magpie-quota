// The runtime options: one vocabulary for the CLI, magpie's plugin host and
// `/health`, and one place that refuses a name nothing reads (SPEC A-7).
//
// Why this file exists: v0.4.0's `startPlugin` took the port from the Bun host
// entry and nothing else, so every other switch an operator set was silently
// dropped on the path that actually runs after `magpie plugin install`.
//
// A switch that cannot be forwarded is worse than a missing one: the operator
// reads "on", the code does nothing, and nothing says so. So the options are
// named once here, validated at the boundary, and echoed back as *effective*
// values — what the process is really doing — never as what was asked for.

import { backoffSentenceZh } from './backoff.js';
import { RUNTIME_DEFAULTS } from './config.js';
import { DEFAULT_DATA_SINCE, parseDataSince, dataSinceText } from './epoch.js';
import { dataFreshness } from './freshness.js';
import { parseOffsetText, tzLabel } from './time.js';

/** Usage pagination (SPEC A-3): a named choice, never a probe result. */
export const PAGINATION_MODES = Object.freeze(['offset', 'keyset', 'auto']);

/**
 * Every option a running plugin understands.
 *
 * `port`/`portAuto`/`host`/`dbDir`/`home`/`key`/`keyFile` are process-level,
 * `pagination`/`days`/`collectInterval`/`autoCollect` decide what is read and
 * how, `burstSwitch`/`burstWindow`/`maxBursts`/`maxRequests`/`idle`/`burst`/
 * `liveInterval`/`liveByDefault`/`sustainedLive`/`sustainedInterval` decide how
 * often and whether a vendor is asked at all, and `serverTzOffset` is the
 * gateway's zone (SPEC A-3 / T1).
 */
export const RUNTIME_KEYS = Object.freeze([
  'base', 'key', 'keyFile', 'home', 'dbDir', 'host', 'port', 'portAuto',
  'serverTzOffset', 'pagination', 'burstSwitch', 'liveByDefault', 'sustainedLive',
  // D-47: the sustained cadence an operator may *raise*; anything below
  // magpie's 60 s cache floor is clamped up to it by `QuotaSampler` and echoed
  // as `interval_clamped_from` (an option, not a constant, so `/health` can say
  // which interval is in force).
  'sustainedInterval',
  'idle', 'burst', 'burstWindow', 'maxRequests', 'maxBursts', 'liveInterval',
  'collectInterval', 'days', 'autoCollect',
  // D-44 #3: one cycle's ledger budget in seconds. Accepted here — not only on
  // `collect` — because the option that runs in production is the one magpie's
  // host forwards, and a 300 s number typed into the source is not a knob.
  'maxSeconds',
  // SPEC A-11 / D-49: the data epoch. An option, not a constant: moving it
  // equals restarting the game, and an operator must be able to do that without
  // editing the source (the value in force is echoed by `/health` and the report).
  'dataSince',
]);

/** An option name nothing reads, or a value that cannot mean what it says. */
export class RuntimeOptionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RuntimeOptionError';
    // `diagnosed` is the plugin's marker for "this message is the fix, do not
    // print a stack trace on top of it"
    this.diagnosed = true;
  }
}

/**
 * Refuse an option nothing reads. `undefined` values are not an option (the
 * host sets every declared key), so they are not reported.
 */
export function checkOptionNames(raw = {}, { where = 'options', allow = RUNTIME_KEYS } = {}) {
  const unknown = Object.keys(raw || {})
    .filter((k) => raw[k] !== undefined && !allow.includes(k));
  if (unknown.length) {
    throw new RuntimeOptionError(
      `${where}: unknown option(s) ${unknown.join(', ')} — no code reads `
      + `${unknown.length > 1 ? 'them' : 'it'}, and a switch that is silently ignored is a switch `
      + `the operator believes is on. Accepted: ${allow.join(', ')}`,
    );
  }
  return unknown;
}

function num(name, value, { min = 0, fallback = null, where }) {
  if (value === null || value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min) {
    throw new RuntimeOptionError(`${where}: ${name} must be a number >= ${min}, got ${JSON.stringify(value)}`);
  }
  return n;
}

function bool(name, value, fallback, where) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'boolean') return value;
  if (value === '1' || value === 'true') return true;
  if (value === '0' || value === 'false') return false;
  throw new RuntimeOptionError(`${where}: ${name} must be true or false, got ${JSON.stringify(value)}`);
}

/**
 * Validate and normalize the runtime options into one object.
 *
 * `burstSwitch`/`liveByDefault` keep a third state (absent = "whatever the
 * runtime default says"), because passing `false` for "absent" is exactly how a
 * config key goes dead without anyone noticing (SPEC A-6).
 */
export function runtimeOptions(raw = {}, { where = 'options' } = {}) {
  checkOptionNames(raw, { where });
  const q = RUNTIME_DEFAULTS.quota;
  const u = RUNTIME_DEFAULTS.usage;

  const pagination = String(raw.pagination ?? u.pagination);
  if (!PAGINATION_MODES.includes(pagination)) {
    throw new RuntimeOptionError(
      `${where}: pagination must be one of ${PAGINATION_MODES.join('/')}, got `
      + `${JSON.stringify(raw.pagination)} — an unknown mode is not silently replaced by a `
      + 'pull nobody chose (SPEC A-3)',
    );
  }

  let serverTzOffset = null;
  if (raw.serverTzOffset !== null && raw.serverTzOffset !== undefined) {
    serverTzOffset = parseOffsetText(raw.serverTzOffset);
    if (serverTzOffset === null) {
      throw new RuntimeOptionError(
        `${where}: serverTzOffset must be a UTC offset like "+08:00", got `
        + `${JSON.stringify(raw.serverTzOffset)} (the gateway's zone is never assumed)`,
      );
    }
  }

  // SPEC A-11 / D-49: the epoch. Absent is the built-in start (the moment 0.5.1
  // went live); a value that is not an ISO-8601 UTC instant is refused by name
  // (D-39) — never replaced by the default, because that would mix two eras of
  // data while the operator believes the option took effect.
  let dataSinceUs = null;
  try {
    dataSinceUs = parseDataSince(raw.dataSince, { where: `${where}: dataSince` });
  } catch (e) {
    throw new RuntimeOptionError(e.message);
  }

  return {
    pagination,
    serverTzOffset,
    dataSinceUs,
    dataSince: dataSinceText(dataSinceUs),
    // where the value came from — an operator's option or the built-in ruling;
    // `/health` says which, so "why is my epoch not the one I typed" is a field
    dataSinceSource: raw.dataSince === null || raw.dataSince === undefined ? 'default' : 'option',
    burstSwitch: bool('burstSwitch', raw.burstSwitch, undefined, where),
    liveByDefault: bool('liveByDefault', raw.liveByDefault, q.live_by_default, where),
    // D-46: the operator's explicit "read the vendors every 60 s" switch. Off
    // by default (A-2); `null` means "whatever the runtime default says", the
    // same three-state shape `burstSwitch` has (A-6).
    sustainedLive: bool('sustainedLive', raw.sustainedLive, q.sustained_live, where),
    // D-47: `min: 0` on purpose — a value below magpie's floor is clamped up by
    // the sampler (and reported as `interval_clamped_from`), not refused here;
    // only a value that is not a number at all is an argument error.
    sustainedInterval: num('sustainedInterval', raw.sustainedInterval,
      { min: 0, fallback: q.sustained_interval_seconds, where }),
    idle: num('idle', raw.idle, { min: 1, fallback: q.idle_interval_seconds, where }),
    burst: num('burst', raw.burst, { min: 1, fallback: q.burst_interval_seconds, where }),
    burstWindow: num('burstWindow', raw.burstWindow, { min: 0, fallback: q.burst_window_seconds, where }),
    maxRequests: num('maxRequests', raw.maxRequests, { min: 1, fallback: q.max_requests_per_hour, where }),
    maxBursts: num('maxBursts', raw.maxBursts, { min: 0, fallback: q.max_bursts_per_hour, where }),
    liveInterval: num('liveInterval', raw.liveInterval, { min: 0, fallback: q.live_interval_seconds, where }),
    collectInterval: num('collectInterval', raw.collectInterval,
      { min: 1, fallback: u.interval_seconds, where }),
    days: num('days', raw.days, { min: 1, fallback: 45, where }),
    autoCollect: bool('autoCollect', raw.autoCollect, true, where),
    // 0 is legal and means "no budget": each request keeps its own timeout
    maxSeconds: num('maxSeconds', raw.maxSeconds,
      { min: 0, fallback: RUNTIME_DEFAULTS.usage.pull_budget_seconds, where }),
  };
}

/**
 * The pull loop's health, as one block (D-44 #2).
 *
 * `interrupted` + `next_attempt_at` + `seconds_until_retry` is the answer to
 * "is it still collecting?" and "when will it try again?"; `sentence` is the
 * same answer in the language layers 1 and 2 are allowed to speak (SPEC C-6),
 * and `never_stops` is there because it is the part that was wrong: 0.4.6
 * stopped after five failures and nothing restarted it.
 */
export function collectionSummary(collector) {
  const b = collector && collector.pullBackoff;
  if (!b || typeof b.snapshot !== 'function') return null;
  const snap = b.snapshot();
  return {
    ...snap,
    sentence: backoffSentenceZh(snap),
    what: b.what,
    // what the last attempt actually did, so "0 failures" cannot hide "never ran"
    last_cycle_kind: collector.lastWindow ? collector.lastWindow.kind : null,
    last_cycle_why: collector.lastWindow ? collector.lastWindow.why : null,
    last_cycle_partial: collector.lastWindow && collector.lastWindow.read
      ? Boolean(collector.lastWindow.read.partial) : null,
  };
}

/** `+08:00` — the form an operator typed and the form `/health` answers with. */
export function offsetText(sec) {
  if (sec === null || sec === undefined) return null;
  const off = Math.trunc(Number(sec));
  if (!Number.isFinite(off)) return null;
  const sign = off < 0 ? '-' : '+';
  const abs = Math.abs(off);
  const hh = String(Math.floor(abs / 3600)).padStart(2, '0');
  const mm = String(Math.floor((abs - Math.floor(abs / 3600) * 3600) / 60)).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

/**
 * The block `/health` (and the report's `meta.runtime`) answers with.
 *
 * Every value here is the one in force, read off the live objects — the
 * collector's pagination, the zone it resolved (option, env, or the gateway's
 * own `readAt`), the sampler's burst/live switches. Repeating the request back
 * would be the bug this exists to catch.
 */
export function runtimeSummary({
  source = 'cli', config = {}, collector = null, sampler = null,
  serverTzSource = 'none', autoCollect = true, collectInterval = null, days = null,
} = {}) {
  const configured = collector && collector.serverTzOffset !== null
    && collector.serverTzOffset !== undefined ? collector.serverTzOffset : config.serverTzOffset;
  const fromReadAt = collector ? collector.gatewayTzOffset : null;
  const hasConfigured = configured !== null && configured !== undefined;
  const effective = hasConfigured ? configured : fromReadAt;
  const tzSource = hasConfigured
    ? serverTzSource
    : (fromReadAt !== null && fromReadAt !== undefined ? 'readAt' : 'unknown');
  // A-11: the collector owns the value (it is the object that clamps its pull
  // windows to it), so it wins over the option record.
  const epochUs = collector && collector.dataSinceUs !== null && collector.dataSinceUs !== undefined
    ? collector.dataSinceUs
    : (config.dataSinceUs === null || config.dataSinceUs === undefined
      ? null : config.dataSinceUs);
  return {
    source,
    pagination: collector ? collector.pagination : config.pagination,
    // SPEC A-11: the epoch in force, as the object that received it knows it.
    // `data_since_source` says where it came from: the option (a value an
    // operator typed) or the built-in ruling (D-49 #2). A `null` means "this
    // runtime has no epoch" (the reference snapshot converter), never "use
    // whatever the default is today".
    data_since: dataSinceText(epochUs),
    data_since_source: epochUs === null ? 'none' : (config.dataSinceSource ?? 'option'),
    server_tz_offset: offsetText(effective),
    server_tz_label: effective === null || effective === undefined ? null : tzLabel(effective),
    server_tz_source: tzSource,
    burst_enabled: sampler ? Boolean(sampler.burstEnabled) : null,
    burst_requested: sampler ? Boolean(sampler.burstRequested) : null,
    live_by_default: sampler ? Boolean(sampler.liveByDefault) : config.liveByDefault,
    sustained_live: sampler ? Boolean(sampler.sustained) : Boolean(config.sustainedLive),
    sustained_interval_seconds: sampler ? sampler.sustainedInterval
      : config.sustainedInterval,
    // D-47: the floor magpie imposes, and what was asked for when the sampler
    // had to clamp up to it. `/health.runtime.sampling` repeats both beside the
    // cadence; here they sit with the other option echoes.
    sustained_interval_floor_seconds: sampler ? sampler.sustainedFloor
      : RUNTIME_DEFAULTS.quota.sustained_interval_floor_seconds,
    sustained_interval_clamped_from: sampler ? sampler.sustainedClampedFrom : null,
    idle_interval_seconds: sampler ? sampler.idle : config.idle,
    burst_interval_seconds: sampler ? sampler.burst : config.burst,
    burst_window_seconds: sampler ? sampler.burstWindow : config.burstWindow,
    max_requests_per_hour: sampler ? sampler.maxRequests : config.maxRequests,
    max_bursts_per_hour: sampler ? sampler.maxBursts : config.maxBursts,
    live_interval_seconds: sampler ? sampler.liveInterval : config.liveInterval,
    collect_interval_seconds: collectInterval === null ? null : Number(collectInterval),
    history_days: collector ? collector.days : days,
    auto_collect: Boolean(autoCollect),
    // D-42: the pull's own numbers, echoed as the values in force — an operator
    // reading "why did it read 217 pages" should not have to open the source.
    usage_pull: collector && collector.lastWindow ? {
      kind: collector.lastWindow.kind,
      why: collector.lastWindow.why,
      pages: collector.lastWindow.read ? collector.lastWindow.read.pages : null,
      allowance: collector.lastWindow.read && collector.lastWindow.read.adaptive
        ? collector.lastWindow.read.adaptive.allowance : null,
      pages_needed: collector.lastWindow.read && collector.lastWindow.read.adaptive
        ? collector.lastWindow.read.adaptive.pages_needed : null,
      hard_pages: collector.hardPages,
      page_limit: collector.pageLimit,
      page_margin: collector.pageMargin,
      incremental_overlap_seconds: collector.overlapSeconds,
      resume_max_age_seconds: collector.resumeMaxAgeSeconds,
      certify_lag_seconds: collector.certifyLagSeconds,
      // D-44 #3: the budget this pull was given (per cycle, configurable) and
      // whether it ran out — a 300 s constant in the source cannot be checked
      // by an operator, so the value in force is echoed here.
      pull_budget_seconds: collector.maxSeconds ?? RUNTIME_DEFAULTS.usage.pull_budget_seconds,
      // `previous_certificate` when this cycle's tail did not finish and the
      // claim held the window the last successful cycle certified (D-44 #1)
      window_fallback: collector.lastWindow ? (collector.lastWindow.fallback ?? null) : null,
      budget: collector.lastWindow.read ? collector.lastWindow.read.budget : null,
      watermark: collector.lastWindow.watermark || null,
      window_from: collector.lastWindow.from,
      window_to: collector.lastWindow.to,
      rows_in_store: collector.lastWindow.rows_in_store,
      total_reported: collector.lastWindow.total_reported,
      reconciled: Boolean(collector.lastWindow.reconciled),
      partial: Boolean(collector.lastWindow.read && collector.lastWindow.read.partial),
    } : {
      kind: null,
      hard_pages: collector ? collector.hardPages : RUNTIME_DEFAULTS.usage.max_pages_hard,
      page_limit: collector ? collector.pageLimit : RUNTIME_DEFAULTS.usage.page_limit,
      page_margin: collector ? collector.pageMargin : RUNTIME_DEFAULTS.usage.page_margin,
      incremental_overlap_seconds: collector ? collector.overlapSeconds
        : RUNTIME_DEFAULTS.usage.incremental_overlap_seconds,
      resume_max_age_seconds: collector ? collector.resumeMaxAgeSeconds
        : RUNTIME_DEFAULTS.usage.resume_max_age_seconds,
      certify_lag_seconds: collector ? collector.certifyLagSeconds
        : RUNTIME_DEFAULTS.usage.certify_lag_seconds,
      pull_budget_seconds: collector ? collector.maxSeconds
        : RUNTIME_DEFAULTS.usage.pull_budget_seconds,
      budget: null, watermark: null,
      window_from: null, window_to: null, rows_in_store: null,
      total_reported: null, reconciled: null, partial: null, pages: null, allowance: null,
    },
    // D-41 #3/#6: is it reading the vendor right now, and inside which limits
    sampling: sampler ? sampler.state() : null,
    // D-42 #4: how old the data is, in the same block the panel reads
    data_freshness: collector && collector.store
      ? dataFreshness({ store: collector.store, collector }) : null,
    // D-44 #2: is the pull still going, and when is its next attempt? Read off
    // the collector's own counter, so `/health`, `/summary` and the panel's
    // first line cannot disagree about whether collection is interrupted.
    collection: collectionSummary(collector),
    keys: 'accepted options: ' + RUNTIME_KEYS.join(', '),
  };
}
