// D-37 / SPEC A-7: every declared argument and every declared host option must
// be **consumed** somewhere, or **refused by name**. Nothing in between.
//
// Why a reflection test and not a checklist: this defect has now happened three
// times — D-28 (a config key nothing read), A-7 (the host forwarded only the
// port) and F-2 (`collect --pagination` accepted, printed by `--dry-run`, and
// dropped before the collector was built). Each time the fix was one line and
// the *class* survived, because a hand-written list of "things that are wired
// up" is written by the same person who forgot to wire one up. So:
//
//   * the argument names come from `COMMAND_ARGS`, which is derived from the
//     per-command plans — add an argument and this test sees it;
//   * the host option names come from `RUNTIME_KEYS` — add an option and this
//     test sees it;
//   * each name gets one probe value, and the probe must change something in the
//     object graph the command actually executes (`plan -> wiring -> Collector /
//     QuotaSampler / startPlugin options`), or make the command refuse the value
//     by name;
//   * a probe table that misses a name is itself a failure, so "I could not
//     prove it" cannot be spelled "I did not look".
//
// The failure message names the argument and the hop that did not happen, which
// is the only thing that makes this worth having.

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Collector } from '../src/collect.js';
import { QuotaSampler } from '../src/sampler.js';
import { startPlugin } from '../src/plugin.js';
import { portIsFree } from '../src/port.js';
import { RUNTIME_KEYS } from '../src/runtime.js';
import {
  ARG_PLANS, CliArgumentError, COMMAND_ARGS, collectDryRun, collectPlan, collectWiring,
  pluginOptions, samplePlan, sampleWiring, servePlan,
} from '../src/commands.js';

// --- reading an object graph -------------------------------------------------

const SKIP = new Set(['store', 'log', 'clock', 'sleep', 'fetch']);

/**
 * Every scalar reachable in `value`, as `path -> value`.
 *
 * Functions are skipped (they are behaviour, not state), depth is capped, and a
 * property that throws (a native handle, a sqlite object) is skipped rather than
 * failing the guard: this reads *state*, it does not poke at drivers.
 */
function leaves(value, path = '$', out = new Map(), seen = new WeakSet(), depth = 0) {
  if (depth > 5) return out;
  if (value === null || value === undefined) {
    out.set(path, value === undefined ? '<undefined>' : null);
    return out;
  }
  const t = typeof value;
  if (t === 'function') return out;
  if (t !== 'object') {
    out.set(path, value);
    return out;
  }
  if (seen.has(value)) return out;
  seen.add(value);
  if (value instanceof Map || value instanceof Set) return out;
  if (Array.isArray(value)) {
    value.forEach((v, i) => leaves(v, `${path}[${i}]`, out, seen, depth + 1));
    return out;
  }
  let keys = [];
  try {
    keys = Object.keys(value);
  } catch {
    return out;
  }
  for (const k of keys) {
    if (SKIP.has(k)) continue;
    let next;
    try {
      next = value[k];
    } catch {
      continue;
    }
    leaves(next, `${path}.${k}`, out, seen, depth + 1);
  }
  return out;
}

/** The leaves that differ between two graphs, as `path: a -> b` strings. */
function diffLeaves(a, b) {
  const out = [];
  for (const path of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(path);
    const y = b.get(path);
    if (x !== y) out.push(`${path}: ${JSON.stringify(x)} -> ${JSON.stringify(y)}`);
  }
  return out;
}

/** Just the paths, as a Set — the shape the noise filter needs. */
function changedPaths(a, b) {
  const out = new Set();
  for (const path of new Set([...a.keys(), ...b.keys()])) if (a.get(path) !== b.get(path)) out.add(path);
  return out;
}

/**
 * A frozen clock, because "something moved" is otherwise satisfied by a clock.
 *
 * Measured, twice: with `pagination` deliberately deleted from `collectWiring`,
 * this guard *passed* — `client._deadline` is `now + timeout`, so it ticks
 * between two constructions and counts as proof of flow. Subtracting
 * self-measured noise was not enough either: two assemblies inside the same
 * millisecond produce an empty noise set and the tick is back. A guard a
 * timestamp can satisfy guards nothing, so time is pinned for the duration of an
 * assembly and every comparison becomes deterministic.
 */
const FROZEN_NOW = 1_765_000_000_123;

function frozen(build) {
  const real = Date.now;
  Date.now = () => FROZEN_NOW;
  try {
    return build();
  } finally {
    Date.now = real;
  }
}

/** The same, for the async half (a real `startPlugin`, which awaits). */
async function frozenAsync(build) {
  const real = Date.now;
  Date.now = () => FROZEN_NOW;
  try {
    return await build();
  } finally {
    Date.now = real;
  }
}

/**
 * The leaves that move when *nothing* changes — and the subtraction of exactly
 * those, so a counter added later cannot stand in for a wired argument.
 */
function noiseOf(build, stages) {
  const a = frozen(() => build({}));
  const b = frozen(() => build({}));
  const noise = new Map();
  for (const stage of stages) noise.set(stage, changedPaths(leaves(a[stage]), leaves(b[stage])));
  return noise;
}

// --- the assembly the guard reads: the same code the commands run ------------

const BASE = 'http://127.0.0.1:8090/v1';
const TZ = '+00:00';

const assembled = {
  collect(args) {
    const plan = collectPlan({ serverTzOffset: TZ, ...args });
    const wiring = collectWiring(plan);
    const collector = new Collector({ ...wiring.collector, base: BASE, store: null });
    return {
      plan,
      wiring,
      collector,
      dryRun: collectDryRun(plan, { collector, key: wiring.keyFile ? 'guard-key' : '' }),
    };
  },
  serve(args) {
    const plan = servePlan({ serverTzOffset: TZ, ...args });
    // the object `startPlugin` takes; nothing is started here
    return { plan, options: pluginOptions(plan) };
  },
  sample(args) {
    const plan = samplePlan({ serverTzOffset: TZ, ...args });
    const wiring = sampleWiring(plan);
    const sampler = new QuotaSampler({ ...wiring.sampler, collector: {}, home: null });
    return {
      plan,
      wiring,
      sampler,
      view: sampler.plan({ duration: wiring.flags.duration, live: wiring.flags.live }),
    };
  },
};

/**
 * One probe value per argument. `null`/absent is the baseline, so every probe
 * has to be a *different* value.
 *
 * A new argument with no entry here fails the coverage test below — that is the
 * point: the table cannot silently fall behind the vocabulary.
 */
const PROBES = {
  collect: {
    base: 'http://127.0.0.1:8091/v1',
    keyFile: '/tmp/magpie-quota-guard-gone.key',
    db: '/tmp/magpie-quota-guard-db',
    days: 7,
    pageLimit: 137,
    maxPages: 13,
    timeout: 11,
    maxSeconds: 77,
    dryRun: true,
    live: true,
    pagination: 'keyset',
    serverTzOffset: '+05:30',
    dataSince: '2026-12-01T00:00:00Z',
  },
  serve: {
    base: 'http://127.0.0.1:8091/v1',
    keyFile: '/tmp/magpie-quota-guard-gone.key',
    db: '/tmp/magpie-quota-guard-db',
    port: 35999,
    portAuto: true,
    host: '127.0.0.2',
    idle: 601,
    burst: 7,
    noBurst: true,
    burstWindow: 44,
    maxRequests: 91,
    maxBursts: 3,
    liveInterval: 451,
    liveByDefault: true,
    noLiveByDefault: true,
    // D-46: sustained live (a switch, no value)
    sustainedLive: true,
    pagination: 'keyset',
    collectInterval: 1801,
    days: 6,
    noCollect: true,
    // D-44 #3: one cycle's ledger budget
    maxSeconds: 123,
    serverTzOffset: '+05:30',
    dataSince: '2026-12-01T00:00:00Z',
  },
  sample: {
    base: 'http://127.0.0.1:8091/v1',
    keyFile: '/tmp/magpie-quota-guard-gone.key',
    db: '/tmp/magpie-quota-guard-db',
    idle: 601,
    burst: 7,
    noBurst: true,
    burstWindow: 44,
    maxRequests: 91,
    maxBursts: 3,
    liveInterval: 451,
    live: true,
    noLive: true,
    // D-46: sustained live (a switch, no value)
    sustainedLive: true,
    pagination: 'keyset',
    days: 6,
    duration: 55,
    noDryRun: true,
    serverTzOffset: '+05:30',
    // SPEC A-11 / D-49: the data epoch, not the built-in one
    dataSince: '2026-12-01T00:00:00Z',
  },
};

describe('D-37: every CLI argument is consumed, or refused by name', () => {
  for (const cmd of Object.keys(ARG_PLANS)) {
    test(`${cmd}: the probe table covers exactly the accepted arguments`, () => {
      const accepted = [...COMMAND_ARGS[cmd]].sort();
      const probed = Object.keys(PROBES[cmd] || {}).sort();
      expect(probed).toEqual(accepted);
      // and the argument table is derived from the plans, so it cannot be stale
      expect(accepted).toEqual(Object.keys(ARG_PLANS[cmd]({})).sort());
    });

    test(`${cmd}: every accepted argument moves the code that executes it`, () => {
      const failures = [];
      const baseline = frozen(() => assembled[cmd]({}));
      const stages = Object.keys(baseline).filter((s) => s !== 'plan');
      const noise = noiseOf(assembled[cmd], stages);
      for (const name of COMMAND_ARGS[cmd]) {
        let probed;
        try {
          probed = frozen(() => assembled[cmd]({ [name]: PROBES[cmd][name] }));
        } catch (e) {
          // refused by name is a legitimate answer (D-37: "consumed, or
          // explicitly refused"); anything else is not, and a refusal that does
          // not name the argument is indistinguishable from an accident
          if (e instanceof CliArgumentError && String(e.message).includes(name)) continue;
          failures.push(`${cmd}/--${kebab(name)}: refused, but not by name: ${e.message}`);
          continue;
        }
        // 1. the plan must carry it (a value read into nothing is the shrug)
        const planBefore = leaves(baseline.plan);
        const planAfter = leaves(probed.plan);
        if (diffLeaves(planBefore, planAfter).length === 0) {
          failures.push(`${cmd}/--${kebab(name)}: accepted, but the plan does not carry it `
            + `(probe ${JSON.stringify(PROBES[cmd][name])} left plan.${name} at `
            + `${JSON.stringify(planBefore.get(`$.${name}`))}) — the argument is read by nothing `
            + 'before the first hop.');
          continue;
        }
        // 2. and it must reach the objects (or the dry-run view) that execute it,
        //    beyond what two identical assemblies differ in anyway
        const moved = [];
        for (const stage of stages) {
          const before = leaves(baseline[stage]);
          const after = leaves(probed[stage]);
          const paths = changedPaths(before, after);
          for (const path of paths) {
            if (noise.get(stage).has(path)) continue;
            moved.push(`${stage} ${path}: ${JSON.stringify(before.get(path))} -> `
              + `${JSON.stringify(after.get(path))}`);
          }
        }
        if (!moved.length) {
          failures.push(`${cmd}/--${kebab(name)}: the plan carries it `
            + `(${JSON.stringify(planBefore.get(`$.${name}`))} -> `
            + `${JSON.stringify(planAfter.get(`$.${name}`))}) but nothing downstream changed `
            + `(checked: ${stages.join(', ')}, noise ignored: `
            + `${[...noise.values()].reduce((n, set) => n + set.size, 0)} leaves). `
            + 'This is the F-2 shape: a value that stops between the plan and the object '
            + 'that uses it.');
        }
      }
      if (failures.length) throw new Error(`\n  ${failures.join('\n  ')}\n`);
      expect(failures.length).toBe(0);
    });
  }
});

function kebab(name) {
  return name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

// --- the host path: the same rule, one layer up ------------------------------

const NON_LOOPBACK = 'http://203.0.113.9/v1';
const tempDir = mkdtempSync(join(tmpdir(), 'magpie-quota-guard-'));
const keyFile = join(tempDir, 'guard.key');
writeFileSync(keyFile, 'guard-key-from-file\n', { mode: 0o600 });

function silent() {}

function freePort(from) {
  for (let p = from; p < from + 200; p += 1) if (portIsFree(p)) return p;
  throw new Error('no free port in range');
}

let portCursor = 36200;

/**
 * A fixed context is fixed for *every* run that uses it — same port, same data
 * directory. Otherwise the baseline pair itself differs in a port number and a
 * temp path, those leaves land in the noise set, and the noise filter then
 * subtracts the very evidence `port` / `home` / `dbDir` would have provided.
 */
const CONTEXTS = new Map();

function contextFor(context) {
  const key = JSON.stringify(context);
  if (!CONTEXTS.has(key)) {
    const taken = portCursor;
    portCursor += 1;
    CONTEXTS.set(key, {
      dir: mkdtempSync(join(tempDir, 'ctx-')),
      port: freePort(taken),
    });
  }
  return CONTEXTS.get(key);
}

/** One `startPlugin` with the option under test set, everything else fixed. */
async function hostWitness(option = null, value = undefined, context = {}) {
  const fixed = contextFor(context);
  const state = await frozenAsync(() => startPlugin({
    base: NON_LOOPBACK,
    dbDir: fixed.dir,
    port: fixed.port,
    autoCollect: false,
    log: silent,
    ...context,
    ...(option === null ? {} : { [option]: value }),
  }));
  const witness = {
    runtime: state.runtime(),
    options: state.options,
    collector: state.collector,
    sampler: state.sampler,
    service: state.service,
  };
  state.stop();
  return witness;
}

/**
 * One probe value per host option, plus the fixed context a probe needs when the
 * option only means something next to another value (a key file needs a gateway
 * that needs a key).
 */
const OPTION_PROBES = {
  base: { value: 'http://203.0.113.10/v1' },
  key: { value: 'guard-key-inline' },
  keyFile: { value: keyFile, context: { base: NON_LOOPBACK } },
  // `home` only decides anything when `dbDir` is absent (`dbDir || home ||
  // defaultHome()`), so its probe has to run in a context that passes `dbDir:null`
  home: { value: join(tempDir, 'home-probe'), context: { dbDir: null, home: join(tempDir, 'home-fixed') } },
  dbDir: { value: join(tempDir, 'db-probe') },
  host: { value: '127.0.0.2' },
  port: { value: 36901 },
  portAuto: { value: true },
  serverTzOffset: { value: '+05:30' },
  pagination: { value: 'keyset' },
  burstSwitch: { value: true },
  liveByDefault: { value: true },
  // D-46: sustained live reaches the sampler and `/health.runtime.sampling`
  sustainedLive: { value: true },
  // D-47: the cadence is a real option (above the floor it is obeyed; below it
  // the sampler clamps and says so). The probe is above the floor so the value
  // has to reach the sampler, not just the option record.
  sustainedInterval: { value: 120 },
  idle: { value: 611 },
  burst: { value: 7 },
  burstWindow: { value: 44 },
  maxRequests: { value: 91 },
  maxBursts: { value: 3 },
  liveInterval: { value: 451 },
  collectInterval: { value: 1801 },
  days: { value: 6 },
  // D-44 #3: the pull budget, accepted by the host path as well (a value the
  // option object carries but the collector ignores is the A-7 shape)
  maxSeconds: { value: 123 },
  // SPEC A-11 / D-49: the epoch has to reach the collector (which clamps its
  // windows to it), the sampler and the report — a different value from the
  // built-in one, or the probe would prove nothing.
  dataSince: { value: '2026-12-01T00:00:00Z' },
  autoCollect: { value: true, context: { base: 'http://127.0.0.1:1/v1' } },
};

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('D-37 / SPEC A-7: every host option is consumed, or refused by name', () => {
  test('the probe table covers exactly RUNTIME_KEYS', () => {
    expect(Object.keys(OPTION_PROBES).sort()).toEqual([...RUNTIME_KEYS].sort());
  });

  // 21 options x a real `startPlugin` (which binds a port and creates a store):
  // ~150 ms each, and the baseline is shared per context. The deadline is stated
  // here rather than inherited, because this is the one test whose cost is
  // "leaves of the process", not "leaves of an object".
  test('every accepted option reaches the objects startPlugin builds', async () => {
    // a baseline per context, measured twice so its own noise (timestamps, socket
    // handles) is not mistaken for evidence — see `noiseOf`
    const baselines = new Map();
    const baselineFor = async (context) => {
      const key = JSON.stringify(context);
      if (!baselines.has(key)) {
        const first = await hostWitness(null, undefined, context);
        const second = await hostWitness(null, undefined, context);
        const noise = new Map();
        for (const stage of Object.keys(first)) {
          noise.set(stage, changedPaths(leaves(first[stage]), leaves(second[stage])));
        }
        baselines.set(key, { witness: first, noise });
      }
      return baselines.get(key);
    };
    const failures = [];
    for (const name of RUNTIME_KEYS) {
      const probe = OPTION_PROBES[name];
      if (!probe) {
        failures.push(`option ${name}: accepted by RUNTIME_KEYS, but the guard has no probe for it `
          + '— add one (or drop the option)');
        continue;
      }
      const context = probe.context || {};
      const { witness: before, noise } = await baselineFor(context);
      let after;
      try {
        after = await hostWitness(name, probe.value, context);
      } catch (e) {
        failures.push(`option ${name}: accepted by checkOptionNames but startPlugin refuses it: `
          + `${e.message}`);
        continue;
      }
      const moved = [];
      for (const stage of Object.keys(before)) {
        const old = leaves(before[stage]);
        const next = leaves(after[stage]);
        for (const path of changedPaths(old, next)) {
          if (noise.get(stage).has(path)) continue;
          moved.push(`${stage} ${path}`);
        }
      }
      if (!moved.length) {
        failures.push(`option ${name}: accepted, but nothing changed when it was set to `
          + `${JSON.stringify(probe.value)} (checked: ${Object.keys(before).join(', ')}). `
          + 'An option the running plugin does not read is the A-7 defect.');
      }
    }
    if (failures.length) throw new Error(`\n  ${failures.join('\n  ')}\n`);
    expect(failures.length).toBe(0);
  }, 120_000);
});
