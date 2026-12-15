// Starting the plugin's service outside the magpie host as well as inside it.
//
// Both the Bun host entry (`host.mjs`) and the standalone CLI (`cli.mjs serve`)
// go through this file, so there is exactly one definition of "the plugin is
// running": a store, a collector, a report cache, a sampler loop and an HTTP
// server on loopback.
//
// The loop is honest about what it can and cannot prove: it records each cycle
// in the `runs` table, keeps a failed pull's error in `last_error`, and never
// presents a stale report as a fresh one (the page shows `collected_at`).

import { Collector } from './collect.js';
import { ReportCache } from './reportbuild.js';
import { QuotaSampler } from './sampler.js';
import { QuotaService } from './service.js';
import { Store, defaultHome } from './store.js';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { VERSION } from './version.js';
import { RUNTIME_DEFAULTS } from './config.js';
import {
  checkOptionNames, offsetText, runtimeOptions, runtimeSummary,
} from './runtime.js';
import {
  DEFAULT_PORT, PortBusyError, describeOccupant, normalizePort, portOf,
} from './port.js';

export { DEFAULT_PORT };
export const KEY_FILE = '/root/.pi/agent/magpie.key';

/**
 * Backoff for a service that could not bind: 1s, 2s, 4s, … capped at 60s.
 *
 * The real host showed why this is not optional. A host restart while the old
 * instance still held the port made the bind fail once, and v0.2.5 took that as
 * final — the process stayed up, magpie's proxy kept dialling a dead port, the
 * page showed "The plugin's service isn't answering yet. Trying again…" forever,
 * and only `magpie plugin off/on` brought it back. A port that frees a second
 * later (the usual case: our own previous instance shutting down) must not need
 * a human.
 */
export const RETRY_DELAYS_MS = Object.freeze([1000, 2000, 4000, 8000, 16000, 30000, 60000]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function resolveBase(explicit = null) {
  if (explicit) return String(explicit).replace(/\/+$/, '');
  if (process.env.MAGPIE_BASE) return String(process.env.MAGPIE_BASE).replace(/\/+$/, '');
  const addr = process.env.MAGPIE_ADDR;
  if (addr) return `http://${addr}/v1`;
  return 'http://127.0.0.1:8090/v1';
}

/** The key, when a non-loopback base needs one; never logged, never stored. */
export function readKey({ keyFile = KEY_FILE, base = '' } = {}) {
  const fromEnv = (process.env.MAGPIE_GATEWAY_KEY || '').trim();
  if (fromEnv) return fromEnv;
  if (isLoopback(base)) return '';
  for (const f of [keyFile, join(process.env.HOME || '', '.pi/agent/magpie.key')]) {
    try {
      if (f && existsSync(f)) {
        const k = readFileSync(f, 'utf8').trim();
        if (k) return k;
      }
    } catch {
      // an unreadable key file is the same as no key: the gateway will answer 401
    }
  }
  return '';
}

export function isLoopback(base) {
  try {
    const u = new URL(base);
    const h = u.hostname;
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

/**
 * Start everything for one base. Returns the handles, and is safe to call once
 * per process (magpie's host calls it on load; the CLI calls it on `serve`).
 */
export async function startPlugin({
  base = null, key = null, keyFile = null, home = null, port = null, host = null, dbDir = null,
  idle = null, burst = null, burstWindow = null,
  maxRequests = null, maxBursts = null, liveInterval = null,
  collectInterval = null, days = null, log = defaultLog, autoCollect = true, portAuto = null,
  // D-44 #3: one cycle's ledger budget (seconds). Named here so the host option
  // object's `maxSeconds` reaches the collector instead of being silently kept.
  maxSeconds = null,
  retryDelays = RETRY_DELAYS_MS, retryWait = sleep, retryAttempts = Infinity,
  // SPEC A-7: everything a running plugin understands is accepted *here*, not
  // only in the CLI — `magpie plugin install` is the path that actually runs,
  // and v0.4.0 declared these in `startPlugin`'s caller but forwarded only the
  // port from the Bun host entry, so every switch was silently dropped.
  pagination = null, burstSwitch = null, liveByDefault = null,
  // D-46: sustained live — every reading a vendor read (?kept=0), every 60 s
  // (D-47: magpie's cache floor). An option (host or `serve --sustained-live`),
  // never a default (A-2).
  sustainedLive = null,
  // D-47: the cadence is a floor, not a suggestion. An operator may raise it
  // through the host option; a value below 60 s is clamped up and echoed as
  // `interval_clamped_from` instead of being obeyed.
  sustainedInterval = null,
  // T1: the zone the gateway parses its `period` in. The host cannot know it,
  // so it is an option/env var, never a default: on a +08:00 gateway a period
  // formatted as UTC asks for a window eight hours old.
  serverTzOffset = null,
  // SPEC A-11 / D-49: the data epoch. An ISO-8601 UTC instant; absent means the
  // built-in one (the moment 0.5.1 went live). It has to reach the sampler *and*
  // the report builder, so it is threaded from here and echoed by `/health` —
  // an option that only exists in this signature is the A-7 shape.
  dataSince = null,
  // where these options came from, for `/health`; not an option itself
  runtimeSource = 'cli',
  // anything else is a name no code reads (SPEC A-7: never ignore one)
  ...rest
} = {}) {
  checkOptionNames(rest, { where: 'startPlugin options' });
  // T1: the option wins over MAGPIE_SERVER_TZ; neither falls back to UTC. The
  // source is kept because `/health` has to say *where* the zone came from.
  const tzFromEnv = process.env.MAGPIE_SERVER_TZ || null;
  const tzRaw = serverTzOffset ?? tzFromEnv;
  const serverTzSource = serverTzOffset !== null && serverTzOffset !== undefined
    ? 'option' : (tzFromEnv ? 'env' : 'none');
  const rt = runtimeOptions({
    pagination, burstSwitch, liveByDefault, idle, burst, burstWindow,
    maxRequests, maxBursts, liveInterval, collectInterval, days, autoCollect, maxSeconds,
    serverTzOffset: tzRaw,
    // D-46: the switch is three-state (`null` = runtime default), like burstSwitch;
    // `runtimeOptions.bool` is the one place that decides what a value means.
    sustainedLive, sustainedInterval,
    // A-11: validated here (an unreadable epoch is refused before anything runs)
    dataSince,
  }, { where: 'startPlugin options' });
  serverTzOffset = rt.serverTzOffset;
  const resolvedBase = resolveBase(base);
  const dataHome = dbDir || home || defaultHome();
  // SPEC A-7 / D-37: `keyFile` is an accepted option name here, so it must be
  // *read* here. v0.4.3 listed it in `RUNTIME_KEYS` and never touched it: an
  // operator who pointed the plugin at a key file got the default path with no
  // line saying so — the same "allowed but unread" shape the guard test now
  // fails on.
  if (!key && keyFile) key = readKey({ keyFile: String(keyFile), base: resolvedBase });
  if (!isLoopback(resolvedBase) && !key) key = readKey({ base: resolvedBase });
  if (!isLoopback(resolvedBase) && !key) {
    log('no gateway key: a non-loopback gateway will answer 401; set MAGPIE_GATEWAY_KEY or --key-file');
  }
  const store = new Store(dataHome);
  // A-11: mark the eras once, before anything is written or estimated from this
  // store. The returned counts are logged because "the old rows are still there"
  // is a claim, and a migration nobody can see is a migration nobody can trust.
  const epochMarked = store.setEpochStart(rt.dataSinceUs);
  if (epochMarked && (epochMarked.backfilled || epochMarked.remark)) {
    log(`data epoch ${rt.dataSince}: marked ${epochMarked.remark} row(s) `
      + `(${epochMarked.backfilled} were unmarked); nothing was deleted — rows before the `
      + 'epoch stay in the store as epoch=0 (A-11)');
  }
  const collector = new Collector({
    base: resolvedBase, key, store, days: rt.days, log, serverTzOffset,
    // SPEC A-3: the pagination mode the operator named, not a probe result
    pagination: rt.pagination,
    // D-44 #3: the ledger budget, per cycle, from the option — never a constant
    maxSeconds: rt.maxSeconds,
    // A-11: every window this collector asks for starts at the epoch
    dataSinceUs: rt.dataSinceUs,
  });
  const runtime = () => runtimeSummary({
    source: runtimeSource, config: rt, collector, sampler, serverTzSource,
    autoCollect: rt.autoCollect, collectInterval: rt.collectInterval, days: rt.days,
  });
  const cache = new ReportCache({
    store, collector, maxAgeMs: 60_000, log, runtime, dataSinceUs: rt.dataSinceUs,
  });
  const bindHost = host || '127.0.0.1';
  const wanted = resolvePort({ explicit: port });
  if (wanted.problem) log(wanted.problem);
  // off unless asked for: magpie's page service proxies the port the option
  // names, so a service that moves on its own is a page magpie cannot reach
  const autoPort = portAuto ?? (process.env.MAGPIE_QUOTA_PORT_AUTO === '1');
  const service = new QuotaService({
    store, collector, cache,
    hostname: bindHost, port: wanted.port, portAuto: autoPort, log, version: VERSION,
    // SPEC A-7: `/health` answers with the values in force, not with the request
    runtime,
    // A-11: `/health.epoch` and `/health.epoch_store`
    dataSinceUs: rt.dataSinceUs,
  });
  let portIssue = null;
  try {
    service.start();
  } catch (e) {
    if (!(e instanceof PortBusyError)) throw e;
    // the sentence with the fix is logged by start(); what is left to say is who
    // holds the port (a short network question) and that this is not final
    portIssue = e;
    const who = await describeOccupant({ hostname: bindHost, port: e.requested });
    if (who) log(`port ${e.requested}: ${who}`);
    log(`  the plugin itself stays up (collecting) and keeps trying: retry in `
      + `${RETRY_DELAYS_MS[0] / 1000}s, then ${RETRY_DELAYS_MS.slice(1).map((ms) => `${ms / 1000}s`).join('/')}`
      + ' — no magpie restart needed if the port frees');
  }
  const sampler = new QuotaSampler({
    collector, home: dataHome, idle: rt.idle, burst: rt.burst, burstWindow: rt.burstWindow,
    maxRequests: rt.maxRequests, maxBursts: rt.maxBursts, liveInterval: rt.liveInterval,
    // SPEC A-6: the three-state switches (`null` = the runtime default) and the
    // one that decides whether any read asks a vendor at all (SPEC A-2)
    burstSwitch: rt.burstSwitch, liveByDefault: rt.liveByDefault, log,
    // D-46: sustained live reaches the sampler here, or the option is a lie;
    // D-47: the interval travels with it and is clamped inside the sampler.
    sustained: rt.sustainedLive,
    sustainedInterval: rt.sustainedInterval,
    // A-11: the burst baseline and `/health.runtime.sampling.data_since`
    dataSinceUs: rt.dataSinceUs,
  });

  const state = { running: true, busy: false, lastCycle: null, lastError: null,
    // D-44 #2: the pull loop's own state, so `/health` can say "interrupted,
    // backing off, next try in N" instead of leaving a reader to infer it from
    // a frozen `last_cycle`
    collection: collector.pullBackoff.snapshot(), pullLoop: null, timer: null, waiting: null,
    startedAt: Date.now(), collector, store, cache, service, sampler,
    options: rt, runtime,
    port: service.port, requestedPort: service.requestedPort, portFallback: service.portFallback,
    portIssue, retry: null, retrying: Boolean(portIssue) };
  if (portIssue) {
    // data keeps flowing while the port is taken; the service joins when it frees
    state.retry = retryServiceStart({
      service, log, delays: retryDelays,
      wait: retryWait, maxAttempts: retryAttempts,
    });
    state.retry.done.then((stats) => {
      state.retrying = false;
      if (stats.started) {
        state.port = service.port;
        state.portFallback = service.portFallback;
      }
    });
  }

  async function cycle() {
    if (!state.running || state.busy) return null;
    state.busy = true;
    try {
      const summary = await collector.cycle({ kept: true });
      state.lastCycle = summary;
      state.collection = collector.pullBackoff.snapshot();
      cache.get({ force: true });
      log(`cycle: accounts=${summary.accounts} cards=${summary.cards} samples=${summary.samples} `
        + `history=${summary.history} usage=${summary.usage ? summary.usage.rows : 'skipped'}`
        + `${summary.errors.length ? ` errors=${summary.errors.join('; ')}` : ''}`);
      return summary;
    } catch (e) {
      state.lastError = String(e && e.message ? e.message : e);
      log(`cycle failed: ${state.lastError}`);
      return null;
    } finally {
      state.busy = false;
    }
  }

  if (rt.autoCollect) {
    // the page's first paint must not wait for 83k rows: start the pull in the
    // background and let the page show the honest "no data yet" state
    state.pullLoop = pullLoop();
    sampler.run({ duration: 0, dryRun: false }).catch((e) => log(`sampler stopped: ${e.message}`));
  }

  /**
   * The pull loop: every `collect_interval_seconds` while it works, and an
   * exponential backoff while it does not — **never a stop** (D-44 #2).
   *
   * 0.4.6 used `setInterval(cycle, 900s)` for the pull and `break`-on-five-
   * failures for the sampler. Both halves were wrong on the real box: the pull
   * kept firing into a dead budget (so every attempt failed instantly and none
   * of them was recorded as a run), and the sampler gave up for good. A stop
   * has to answer "who restarts it?" — nobody did — so the loop owns the next
   * attempt:
   *
   *   * healthy cycle  -> `collect_interval_seconds` (the documented rhythm);
   *   * failed/partial -> 30 s, 60 s, 120 s, … capped at 15 minutes;
   *   * one success    -> back to the rhythm, counter at zero.
   *
   * `state.collection` and `/health.collection` read the same counter, so a
   * reader can see "interrupted, next try in 4 minutes" instead of a page that
   * silently shows numbers from an hour ago.
   */
  async function pullLoop() {
    let delayMs = 0;
    while (state.running) {
      if (delayMs > 0) {
        await sleepFor(delayMs);
        if (!state.running) break;
      }
      const summary = await cycle();
      const healthy = summary !== null && summary.errors.length === 0 && !summary.partial;
      const b = collector.pullBackoff;
      state.collection = b.snapshot();
      const seconds = healthy ? rt.collectInterval : Math.max(1, b.delaySeconds());
      if (!healthy) {
        log(`next pull in ${seconds}s (${b.consecutive} consecutive failure(s), `
          + `cap ${b.max}s, never stops): ${state.lastError || (summary && summary.errors[0]) || 'partial'}`);
      }
      delayMs = seconds * 1000;
    }
  }

  /** A sleep the service can cut short on `stop()` (no timer left behind). */
  function sleepFor(ms) {
    return new Promise((resolve) => {
      state.waiting = resolve;
      state.timer = setTimeout(() => { state.timer = null; state.waiting = null; resolve(); }, ms);
    });
  }

  state.stop = () => {
    state.running = false;
    if (state.timer) clearTimeout(state.timer);
    if (state.waiting) {
      const wake = state.waiting;
      state.waiting = null;
      wake();
    }
    if (state.retry) state.retry.stop();
    service.stop();
    store.close();
  };
  return state;
}

/**
 * Keep trying to bind, with backoff, until it works or the caller stops it.
 *
 * `start()` already logged the sentence with the fix on the first failure; a
 * retry logs one line per attempt (always the first five, then every tenth, so a
 * port held for a day is not a log flood) and the line that says it came up.
 * `wait`, `delays` and `maxAttempts` are injectable so a test does not spend the
 * backoff.
 */
export function retryServiceStart({
  service, log = defaultLog, delays = RETRY_DELAYS_MS, wait = sleep, maxAttempts = Infinity,
} = {}) {
  const stats = { attempts: 0, started: false, done: false, stopped: false, error: null };
  const done = (async () => {
    for (let i = 0; i < maxAttempts; i += 1) {
      const delay = delays[Math.min(i, delays.length - 1)];
      await wait(delay);
      if (stats.stopped) break;
      stats.attempts += 1;
      try {
        service.start({ quiet: true });
        stats.started = true;
        log(`service is up on http://127.0.0.1:${service.port} (attempt ${stats.attempts}, `
          + `${service.requestedPort === service.port ? 'the port the option names' : 'a fallback port'})`);
        break;
      } catch (e) {
        if (!(e instanceof PortBusyError)) {
          stats.error = e;
          log(`retry ${stats.attempts} failed: ${e && e.message ? e.message : e}`);
          break;
        }
        if (stats.attempts <= 5 || stats.attempts % 10 === 0) {
          const next = delays[Math.min(i + 1, delays.length - 1)];
          log(`port ${service.requestedPort} still busy (attempt ${stats.attempts}); next try in ${next / 1000}s`
            + ` —— fix now: ${e.command ?? 'set the port option, see docs/INSTALL.md'}`);
        }
      }
    }
    stats.done = true;
    if (!stats.started && !stats.stopped) {
      log(`service never bound port ${service.requestedPort}: options are exhausted here, `
        + 'see docs/INSTALL.md (or stop the other instance)');
    }
    return stats;
  })();
  return {
    stats,
    done,
    stop: () => { stats.stopped = true; },
  };
}

/**
 * The port to bind: the option (or `--port`), else `MAGPIE_QUOTA_PORT`, else the
 * default — never the gateway's own port, which magpie's page proxy refuses to
 * serve (internal/gui/pageservice.go, servicePort).
 *
 * Returns the port and, when the value had to be replaced, a line to log: a bad
 * option is a sentence, not a crash.
 */
export function resolvePort({ explicit = null, env = process.env.MAGPIE_QUOTA_PORT } = {}) {
  const chosen = normalizePort(explicit ?? env ?? null);
  const gateway = (() => {
    const m = /:(\d+)$/.exec(process.env.MAGPIE_ADDR || '');
    return m ? portOf(Number(m[1])) : null;
  })();
  if (gateway && chosen.port === gateway) {
    return {
      port: chosen.port + 1,
      problem: `${chosen.port} is the gateway's own port, which magpie's page service will not proxy; using ${chosen.port + 1}`,
    };
  }
  return { port: chosen.port, problem: chosen.problem };
}

function defaultLog(msg) {
  // the magpie host reads the plugin's stdout as its log; a key never appears here
  process.stdout.write(`[quota] ${msg}\n`);
}
