// `collect`, `serve`, `sample` — the standalone side of the plugin.
//
// The service does not need magpie's plugin host to run: `bun src/cli.mjs serve`
// starts the same store, collector, estimator and HTTP API the host starts, so
// the page, the API and the numbers can be verified before anything is
// installed into magpie.
//
// Every command prints a summary that names the gateway as `http://<gateway>/v1`
// (never the real host) and never prints a key.
//
// D-37 (v0.4.4): an argument that reaches the CLI but not the code that executes
// it is a defect, and the third one of its kind — D-28 (a config key nothing
// read), A-7 (the host forwarded only the port), and F-2 (`collect --pagination`
// was accepted, printed by `--dry-run` as if it had been used, and then dropped
// before the collector was built, so `offset` and `keyset` sent byte-identical
// requests). The shape that prevents a fourth is here: each command has one
// **plan** (a pure record whose keys are exactly the arguments it accepts) and
// one **wiring** (what the command will do, as data), and the objects that
// execute a command are built from the wiring and from nothing else. A dropped
// value then has nowhere to hide, and `tests/args_guard.test.js` enumerates the
// argument table by reflection to make sure of it.

import { Store, defaultHome } from './store.js';
import { RUNTIME_DEFAULTS } from './config.js';
import { parseDataSince } from './epoch.js';
import { PAGINATION_MODES } from './runtime.js';
import { Collector } from './collect.js';
import { QuotaSampler } from './sampler.js';
import { ReportCache, buildReport } from './reportbuild.js';
import { QuotaService } from './service.js';
import { startPlugin, resolveBase, readKey, isLoopback } from './plugin.js';
import { fmtTs } from './time.js';
import { VERSION } from './version.js';
// D-39: a switch takes no value, and the refusal lives beside the table that
// says which names are switches (`src/flags.js`).
import { CliArgumentError, switchOf } from './flags.js';

/** Re-exported: this module is where every caller has always imported it. */
export { CliArgumentError } from './flags.js';

const log = (msg) => process.stderr.write(`[quota] ${msg}\n`);

const text = (v) => (v === null || v === undefined || v === '' ? null : String(v));

/**
 * SPEC A-3: the pagination mode is a named choice, validated where it is read.
 *
 * `--pagination keyset-ish` used to be passed to the `Collector`, which quietly
 * replaced it with `offset` (`['offset','keyset','auto'].includes(x) ? x : …`).
 * That is the same silence D-37 is about: the operator asked for one thing and
 * got another with no line anywhere saying so.
 */
function paginationOf(args, where) {
  const raw = text(args.pagination);
  if (raw === null) return RUNTIME_DEFAULTS.usage.pagination;
  if (!PAGINATION_MODES.includes(raw)) {
    throw new CliArgumentError(`${where}: --pagination must be one of ${PAGINATION_MODES.join('/')},`
      + ` got ${JSON.stringify(raw)} — an unknown mode is not silently replaced by a`
      + ' pull nobody chose (SPEC A-3)');
  }
  return raw;
}

/**
 * SPEC A-11 / D-49: the data epoch as the operator typed it.
 *
 * Left as text (not `parseTs`) on purpose: the plan is what the operator asked
 * for, and a value that does not parse has to be *refused by name* rather than
 * silently become `null` (which the runtime would then read as "the default").
 * The single place that validates it is `runtimeOptions` / `parseDataSince`,
 * shared with the host path so the CLI and the host cannot disagree.
 */
function dataSinceOf(args, where) {
  const raw = args.dataSince;
  if (raw === undefined || raw === null) return null;
  if (raw === true) {
    throw new CliArgumentError(`${where}: --data-since needs a value like `
      + '"2026-12-07T01:42:21Z" — a bare switch has no epoch in it (D-39)');
  }
  return String(raw);
}

/** Two arguments that contradict each other are refused by name, not merged (D-37). */
function refuseContradiction(where, a, aName, b, bName) {
  const given = (v) => v !== undefined && v !== null && v !== false;
  if (given(a) && given(b)) {
    throw new CliArgumentError(`${where}: ${aName} and ${bName} contradict each other — `
      + 'pass one, not both');
  }
}

// --- the plan: the arguments, as the command understands them ---------------
//
// One record per command, and its keys are *exactly* the arguments that command
// accepts (`COMMAND_ARGS` below is derived from these, so the help text, the
// unknown-argument refusal and the guard cannot disagree with each other).
// `null` means "not given"; nothing here reaches for the environment, the
// filesystem or the network except the two values a CLI always resolves from
// the process (`MAGPIE_SERVER_TZ`), and those are recorded in the plan so the
// wiring never reads the environment a second time.

/** `collect`: the ledger, the cards and the history, once. */
export function collectPlan(args = {}) {
  return {
    base: text(args.base),
    keyFile: text(args.keyFile),
    db: text(args.db),
    days: Number(args.days || 45),
    pageLimit: Number(args.pageLimit || RUNTIME_DEFAULTS.usage.page_limit),
    maxPages: Number(args.maxPages || RUNTIME_DEFAULTS.usage.max_pages_per_run),
    timeout: Number(args.timeout || 30),
    maxSeconds: Number(args.maxSeconds || 300),
    // D-39 #1: a switch carries no value. `--dry-run 5` is an argument error
    // here — before the store exists and before anything is requested — rather
    // than a request nobody asked for.
    dryRun: switchOf('collect', 'dryRun', args.dryRun),
    live: switchOf('collect', 'live', args.live),
    pagination: paginationOf(args, 'collect'),
    serverTzOffset: text(args.serverTzOffset ?? process.env.MAGPIE_SERVER_TZ ?? null),
    // SPEC A-11 / D-49: the data epoch, an ISO-8601 UTC instant. Absent means
    // the built-in one (the 0.5.1 go-live); a value that is not an instant is
    // refused in the plan, before a store is opened or a request is made.
    dataSince: dataSinceOf(args, 'collect'),
  };
}

/**
 * `serve`: the long-running service.
 *
 * `--burst` is a switch *and* an interval, which is why it is one plan value
 * rather than two: `true` when it was given bare, the number when it was given a
 * value, `null` when it was not given at all (A-6's third state).
 */
export function servePlan(args = {}) {
  const Q = RUNTIME_DEFAULTS.quota;
  const noBurst = switchOf('serve', 'noBurst', args.noBurst);
  const liveByDefault = switchOf('serve', 'liveByDefault', args.liveByDefault);
  const noLiveByDefault = switchOf('serve', 'noLiveByDefault', args.noLiveByDefault);
  refuseContradiction('serve', args.burst, '--burst', noBurst, '--no-burst');
  refuseContradiction('serve', liveByDefault, '--live-by-default',
    noLiveByDefault, '--no-live-by-default');
  return {
    base: text(args.base),
    keyFile: text(args.keyFile),
    db: text(args.db),
    port: args.port ? Number(args.port) : null,
    portAuto: switchOf('serve', 'portAuto', args.portAuto),
    host: text(args.host),
    idle: Number(args.idle || Q.idle_interval_seconds),
    burst: args.burst === true ? true : (args.burst ? Number(args.burst) : null),
    noBurst,
    burstWindow: Number(args.burstWindow ?? Q.burst_window_seconds),
    maxRequests: Number(args.maxRequests || Q.max_requests_per_hour),
    maxBursts: Number(args.maxBursts ?? Q.max_bursts_per_hour),
    liveInterval: Number(args.liveInterval || Q.live_interval_seconds),
    liveByDefault,
    noLiveByDefault,
    // D-46: sustained live — every reading `kept=0`, every 60 s (D-47: magpie's
    // cache floor). A switch with no value (`--sustained-live`); absent means
    // "the runtime default", which is off (A-2).
    sustainedLive: switchOf('serve', 'sustainedLive', args.sustainedLive),
    pagination: paginationOf(args, 'serve'),
    // D-44 #3: the ledger budget is an operator knob on the path that runs in
    // production (`serve`, and the same name through the host options), not a
    // constant in the source.
    maxSeconds: Number(args.maxSeconds ?? RUNTIME_DEFAULTS.usage.pull_budget_seconds),
    collectInterval: Number(args.collectInterval || RUNTIME_DEFAULTS.usage.interval_seconds),
    days: Number(args.days || 45),
    noCollect: switchOf('serve', 'noCollect', args.noCollect),
    serverTzOffset: text(args.serverTzOffset ?? process.env.MAGPIE_SERVER_TZ ?? null),
    dataSince: dataSinceOf(args, 'serve'),
  };
}

/** `sample`: the sampler alone, on a loopback gateway or a real one. */
export function samplePlan(args = {}) {
  const Q = RUNTIME_DEFAULTS.quota;
  const noBurst = switchOf('sample', 'noBurst', args.noBurst);
  const live = switchOf('sample', 'live', args.live);
  const noLive = switchOf('sample', 'noLive', args.noLive);
  refuseContradiction('sample', args.burst, '--burst', noBurst, '--no-burst');
  refuseContradiction('sample', live, '--live', noLive, '--no-live');
  return {
    base: text(args.base),
    keyFile: text(args.keyFile),
    db: text(args.db),
    idle: Number(args.idle || Q.idle_interval_seconds),
    burst: args.burst === true ? true : (args.burst ? Number(args.burst) : null),
    noBurst,
    burstWindow: Number(args.burstWindow ?? Q.burst_window_seconds),
    maxRequests: Number(args.maxRequests || Q.max_requests_per_hour),
    maxBursts: Number(args.maxBursts ?? Q.max_bursts_per_hour),
    liveInterval: Number(args.liveInterval || Q.live_interval_seconds),
    // A-6, three states: absent = the runtime default decides; `--live` yes;
    // `--no-live` no. `null` here means "absent" so the plan is JSON-shaped.
    live: noLive ? false : (live ? true : null),
    noLive,
    sustainedLive: switchOf('sample', 'sustainedLive', args.sustainedLive),
    pagination: paginationOf(args, 'sample'),
    days: Number(args.days || 45),
    duration: Number(args.duration || 0),
    // a sampler that writes without being told is the one thing it must not do.
    // `--dry-run` is *not* in the table on purpose: dry run is the default, so the
    // flag was accepted and read by nothing. It is refused by name now (the
    // unknown-argument list) instead of kept as a no-op that looks like a switch
    // (D-37 #2). That refusal case is also why `--dry-run 5` cannot reach a real
    // run here: the value is attached to a name this command does not have.
    noDryRun: switchOf('sample', 'noDryRun', args.noDryRun),
    serverTzOffset: text(args.serverTzOffset ?? process.env.MAGPIE_SERVER_TZ ?? null),
    dataSince: dataSinceOf(args, 'sample'),
  };
}

/** The command -> plan function table. The argument vocabulary lives here. */
export const ARG_PLANS = Object.freeze({
  collect: collectPlan, serve: servePlan, sample: samplePlan,
});

/**
 * The arguments each command understands (SPEC A-7: a name nothing reads is an
 * error, not a shrug). Derived from the plans, so this cannot drift from them.
 */
export const COMMAND_ARGS = Object.freeze(Object.fromEntries(
  Object.entries(ARG_PLANS).map(([cmd, plan]) => [cmd, Object.freeze(Object.keys(plan({})))]),
));

function rejectUnknownArgs(cmd, args) {
  const allow = COMMAND_ARGS[cmd] || [];
  const unknown = Object.keys(args || {})
    .filter((k) => k !== '_' && k !== 'set' && args[k] !== undefined && !allow.includes(k));
  if (args && args._ && args._.length) unknown.push(`positional ${args._.join(' ')}`);
  if (!unknown.length) return null;
  return `${cmd}: unknown argument(s) ${unknown.join(', ')} — nothing reads them. `
    + `Accepted: ${allow.map((k) => `--${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`).join(' ')}`;
}

export async function runCommand(cmd, args) {
  const problem = rejectUnknownArgs(cmd, args);
  if (problem) {
    process.stderr.write(`${problem}\n`);
    return 3;
  }
  try {
    if (cmd === 'collect') return await cmdCollect(args);
    if (cmd === 'serve') return await cmdServe(args);
    if (cmd === 'sample') return await cmdSample(args);
  } catch (e) {
    // a refused argument is a sentence with the fix in it, not a stack trace
    if (e instanceof CliArgumentError) {
      process.stderr.write(`${e.message}\n`);
      return 3;
    }
    throw e;
  }
  process.stderr.write(`unknown command: ${cmd}\n`);
  return 3;
}

// --- the wiring: what a command will do, as data ---------------------------
//
// Everything a command's arguments decide, in one plain object, which is what
// the executing objects are then built from. D-37: the drop that caused F-2 was
// a value that existed in `args`, was printed by `--dry-run`, and never appeared
// here (`pagination`, absent from the `new Collector({…})` call). Now it cannot
// be absent without `paginationOf` having produced it.

/** `--burst` bare is the documented 5 s rhythm, not `Number(true)` == 1 s. */
function burstSeconds(burst) {
  if (burst === true) return RUNTIME_DEFAULTS.quota.burst_interval_seconds;
  if (burst === null || burst === undefined) return RUNTIME_DEFAULTS.quota.burst_interval_seconds;
  return Number(burst);
}

/**
 * The burst switch, three states (A-6).
 *
 * Naming an interval is asking for bursts: `--burst 5` used to set the interval
 * and leave the switch at the default (off), because the switch was read as
 * `args.burst === true` — a flag that reads on and does nothing, which is the
 * same defect class one turn of the wheel away from F-2.
 */
function burstSwitchOf(plan) {
  if (plan.noBurst === true) return false;
  if (plan.burst === true || typeof plan.burst === 'number') return true;
  return null; // absent: the runtime default decides
}

/** `collect`: the objects, their configuration, and the control flags. */
export function collectWiring(plan) {
  return {
    base: plan.base,
    keyFile: plan.keyFile,
    storeDir: plan.db,
    flags: { dryRun: plan.dryRun, live: plan.live, kept: !plan.live },
    collector: {
      days: plan.days,
      pageLimit: plan.pageLimit,
      maxPages: plan.maxPages,
      timeout: plan.timeout,
      maxSeconds: plan.maxSeconds,
      pagination: plan.pagination,
      serverTzOffset: plan.serverTzOffset,
      // A-11: `dataSince` reaches the object whose windows it clamps; the date
      // is parsed here (once) so a bad value fails before the store is opened
      dataSinceUs: dataSinceUsOf(plan.dataSince, 'collect'),
    },
  };
}

/** `sample`: the collector it reads through, the sampler, and the run flags. */
export function sampleWiring(plan) {
  return {
    base: plan.base,
    keyFile: plan.keyFile,
    storeDir: plan.db,
    flags: {
      // dry run is the default; `--no-dry-run` is the only way out of it
      dryRun: plan.noDryRun !== true,
      duration: plan.duration,
      // `undefined`, not `null`: the sampler's own default is what "absent" means
      live: plan.live === null ? undefined : plan.live,
    },
    collector: {
      days: plan.days,
      pagination: plan.pagination,
      serverTzOffset: plan.serverTzOffset,
      dataSinceUs: dataSinceUsOf(plan.dataSince, 'sample'),
    },
    sampler: {
      idle: plan.idle,
      burst: burstSeconds(plan.burst),
      burstWindow: plan.burstWindow,
      maxRequests: plan.maxRequests,
      maxBursts: plan.maxBursts,
      liveInterval: plan.liveInterval,
      burstSwitch: burstSwitchOf(plan),
      // D-46: a switch, and the sampler reads it (A-6)
      sustained: plan.sustainedLive === true,
      // A-11: the burst baseline the sampler compares against
      dataSinceUs: dataSinceUsOf(plan.dataSince, 'sample'),
    },
  };
}

/**
 * `serve`: exactly the option object `startPlugin` takes.
 *
 * SPEC A-7: this is also the vocabulary the *host* path uses, so the CLI and the
 * installed plugin cannot disagree about what an option means. `keyFile` travels
 * as an option name here too — v0.4.3 accepted it in `RUNTIME_KEYS` and dropped
 * it in `startPlugin`, which is why the guard test now fails on a name that is
 * allowed but unread.
 */
export function pluginOptions(plan, { runtimeSource = 'cli', log: logFn = () => {} } = {}) {
  return {
    base: plan.base,
    keyFile: plan.keyFile,
    port: plan.port,
    portAuto: plan.portAuto,
    host: plan.host,
    dbDir: plan.db,
    idle: plan.idle,
    burst: burstSeconds(plan.burst),
    burstWindow: plan.burstWindow,
    maxRequests: plan.maxRequests,
    maxBursts: plan.maxBursts,
    burstSwitch: burstSwitchOf(plan),
    liveByDefault: plan.liveByDefault === true ? true
      : (plan.noLiveByDefault === true ? false : null),
    liveInterval: plan.liveInterval,
    // D-46: three-state, like `burstSwitch`: absent = the runtime default (off)
    sustainedLive: plan.sustainedLive === true ? true : null,
    pagination: plan.pagination,
    collectInterval: plan.collectInterval,
    days: plan.days,
    maxSeconds: plan.maxSeconds,
    autoCollect: plan.noCollect !== true,
    serverTzOffset: plan.serverTzOffset,
    // A-11: the host path takes the same option name the host forwards
    dataSince: plan.dataSince,
    runtimeSource,
    log: logFn,
  };
}

/**
 * `dataSince` text -> microseconds, refusing anything that is not an instant.
 *
 * The CLI and the host must answer identically, so both go through
 * `runtimeOptions`' `parseDataSince` rather than a local `Date.parse` (which
 * accepts "2026-12-07" and reads it as UTC midnight — a different epoch).
 */
function dataSinceUsOf(text, where) {
  try {
    return parseDataSince(text, { where: `${where}: --data-since` });
  } catch (e) {
    throw new CliArgumentError(e.message);
  }
}

/** The store a command writes into; `plan.db` or the plugin's own home. */
function storeFromPlan(plan) {
  return new Store(plan.db ? String(plan.db) : defaultHome());
}

/** The gateway and the key: the two values a CLI resolves from a plan once. */
function connect(wiring) {
  const base = resolveBase(wiring.base);
  const key = readKey(wiring.keyFile ? { keyFile: wiring.keyFile, base } : { base });
  return { base, key };
}

/**
 * `collect --dry-run`: the plan, in the words the operator asked for.
 *
 * The pagination line is `collector.pagination`, not what was typed: a dry run
 * that prints a mode the pull will not use is worse than no dry run at all (that
 * is F-2 itself — 0.4.3 printed `keyset` here while every cycle ran `auto`).
 */
export function collectDryRun(plan, { collector, key = '' }) {
  return {
    dry_run: true,
    base: collector.client.origin,
    key_present: Boolean(key),
    key_sent: !isLoopback(collector.client.origin || '') && Boolean(key),
    live_vendor_read: plan.live,
    pagination: collector.pagination,
    endpoints: ['GET /magpie/accounts',
      plan.live ? 'GET /magpie/quotas (live: no kept=1, this reads every vendor)'
        : 'GET /magpie/quotas?kept=1 (magpie cache, no vendor read)',
      'GET /magpie/quotas/history?days=45',
      `GET /magpie/usage/requests (${collector.pagination} pages)`],
    database: collector.store ? collector.store.path : null,
    // D-44 #3: the pull's budget, as the value in force
    pull_budget_seconds: collector.maxSeconds,
    // D-42 #2: the caps are numbers the operator can read *before* the run, not
    // a surprise in the log. `hard_pages` is the ceiling; `page_margin` is the
    // slack over `ceil(total/limit)`; the overlap is how far back an incremental
    // pull starts. All of them are also echoed by `/health.runtime.usage_pull`.
    usage: {
      page_limit: collector.pageLimit,
      page_margin: collector.pageMargin,
      max_pages_hard: collector.hardPages,
      max_pages_per_run: collector.maxPages,
      incremental_overlap_seconds: collector.overlapSeconds,
      resume_max_age_seconds: collector.resumeMaxAgeSeconds,
      certify_lag_seconds: collector.certifyLagSeconds,
      hard_cap_note: `${collector.hardPages} pages x ${collector.pageLimit} rows = `
        + `${collector.hardPages * collector.pageLimit} rows before truncation`,
    },
    note: 'dry run: nothing was requested and nothing was written',
  };
}

async function cmdCollect(args) {
  const plan = collectPlan(args);
  const wiring = collectWiring(plan);
  const { base, key } = connect(wiring);
  const store = storeFromPlan(plan);
  // A-11: mark the eras before the pull writes anything, so every row this run
  // writes already carries its marker (and the old rows keep theirs, marked 0).
  store.setEpochStart(wiring.collector.dataSinceUs);
  const collector = new Collector({
    ...wiring.collector, base, key, store, log,
  });
  if (wiring.flags.dryRun) {
    process.stdout.write(`${JSON.stringify(collectDryRun(plan, { collector, key }), null, 2)}\n`);
    store.close();
    return 0;
  }
  // SPEC A-3: the mode the plan names, passed to the execution point as well as
  // built into the collector — one of the two would have been enough, both is how
  // a reader can see it arrive.
  const summary = await collector.cycle({
    kept: wiring.flags.kept, pagination: wiring.collector.pagination,
  });
  const report = buildReport(store, { collector, dataSinceUs: wiring.collector.dataSinceUs });
  const monthly = report.report.monthly.map((m) => ({
    pin: m.pin, status: m.status, quota_month: m.quota_month,
    quota_month_low: m.quota_month_low, quota_month_high: m.quota_month_high,
    basis_window: m.basis_window, reasons: m.reasons,
    // A-11: why this account has (or has not) a number yet
    epoch: m.epoch ?? null,
  }));
  const out = {
    base: collector.client.origin,
    key_sent: !isLoopback(base) && Boolean(key),
    collected_at: fmtTs(summary.ended_us),
    cycle: summary,
    database: store.path,
    rows_in_db: store.rowCount(),
    // A-11: the epoch in force and what each era still holds
    epoch: report.report.epoch ?? null,
    epoch_store: store.epochAudit(),
    report: { counts: report.report.meta.counts, monthly },
    diagnostics: report.report.diagnostics.filter((d) => d.level === 'warn' || d.level === 'error'),
  };
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  store.close();
  return summary.errors.length ? 2 : 0;
}

/**
 * `serve`: what the command prints once the service is up.
 *
 * Extracted from `cmdServe` so the summary can be read by a test without
 * leaving a server running — and so the one thing it must never do (print the
 * key) has a place to be asserted.
 */
export function serveSummary(state) {
  return {
    version: VERSION,
    service: `http://127.0.0.1:${state.service.port}`,
    requested_port: state.requestedPort,
    port_fallback: state.portFallback,
    page: `http://127.0.0.1:${state.service.pagePort}/`,
    database: state.store.path,
    collector: {
      base: state.collector.client.origin,
      // The key lives on the HTTP client (`client._key`), not on the collector:
      // reading `collector._key` answered `false` for ever, so a summary that is
      // supposed to say "a key is in force" said it was not, in every run. The
      // boolean is all that is printed; the key itself stays in memory.
      key_sent: Boolean(state.collector.client._key),
    },
    sampler: state.sampler.plan({ live: false }),
    // SPEC A-7: the same effective values `/health` answers with
    runtime: state.runtime(),
    note: 'read-only: GET /magpie/* only; no key is stored',
  };
}

async function cmdServe(args) {
  const plan = servePlan(args);
  const options = pluginOptions(plan, { runtimeSource: 'cli' });
  const state = await startPlugin({ ...options, log });
  process.stdout.write(`${JSON.stringify(serveSummary(state), null, 2)}\n`);
  const bye = () => {
    state.stop();
    process.exit(0);
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
  await new Promise(() => {});
  return 0;
}

async function cmdSample(args) {
  const plan = samplePlan(args);
  const wiring = sampleWiring(plan);
  const { base, key } = connect(wiring);
  const store = storeFromPlan(plan);
  // A-11: the era the readings belong to (rows written here carry it)
  store.setEpochStart(wiring.collector.dataSinceUs);
  const collector = new Collector({ ...wiring.collector, base, key, store, log });
  const sampler = new QuotaSampler({ ...wiring.sampler, collector, home: store.dir, log });
  const { duration, live, dryRun } = wiring.flags;
  if (dryRun) {
    const samplerPlan = sampler.plan({ duration, live });
    process.stdout.write(`${JSON.stringify({
      dry_run: true, base: collector.client.origin, plan: samplerPlan,
      note: 'dry run: no request was made and nothing was written '
        + '(pass --no-dry-run to sample)',
    }, null, 2)}\n`);
    store.close();
    return 0;
  }
  // one cycle first: accounts and cards must exist before a reading is meaningful
  const first = await collector.cycle({ kept: true });
  const summary = await sampler.run({ duration, live, dryRun: false });
  const out = {
    base: collector.client.origin,
    first_cycle: first,
    summary,
    samples_in_db: store.sampleStats(),
    database: store.path,
    note: 'read-only sampling; the key (if any) stayed in memory',
  };
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  store.close();
  return summary.errors > 0 ? 2 : 0;
}

export { Store, QuotaService, ReportCache };
