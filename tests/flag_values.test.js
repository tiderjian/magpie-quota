// SPEC A-7 / ADR-0002 D-39 #1: a switch takes no value, and says so by name.
//
// The defect this file pins down is a *semantic flip*, not a missing feature:
//
//   0.4.3  `collect --dry-run 5`  ->  the switch is present, `5` is a positional
//                                      nobody reads, nothing is requested
//   0.4.4  `collect --dry-run 5`  ->  `5` becomes the switch's value, `flag('5')`
//                                      is false, and the command does the real
//                                      thing: five requests and a snapshot in
//                                      the database
//
// With `--live` beside it, one of those five is the vendor read (`/magpie/quotas`
// without `kept=1`) — QA reproduced exactly that. So the refusals below are
// asserted end to end (a real child process, a real loopback gateway that counts
// requests, a real database path that must stay absent), not only at the plan
// layer: the flip happened *between* argv and the plan.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ARG_PLANS, CliArgumentError, collectPlan, runCommand, samplePlan, servePlan,
} from '../src/commands.js';
import { BOOLEAN_ARGS, kebab, switchOf } from '../src/flags.js';
import { REPO } from './helpers.js';
import { Store } from '../src/store.js';
import { RUNTIME_DEFAULTS } from '../src/config.js';

const READ_AT = '2026-12-06T02:20:00+00:00';
const RESETS = '2026-12-11T02:20:00+00:00';
const TZ = '+00:00';

let requests;
let server;
let base;
let tmp;

function json(body) {
  return new Response(JSON.stringify(body), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
}

/** The gateway: records every request line, answers the four shapes. */
function gatewayFetch(req) {
  const u = new URL(req.url);
  requests.push(`${u.pathname}${u.search}`);
  if (u.pathname.endsWith('/magpie/usage/requests')) {
    if (u.searchParams.get('cursor') !== null) {
      return json({ rows: [], deleted: [], next_cursor: 'end', has_more: false });
    }
    const period = u.searchParams.get('period') || '2026-01-01T00:00..2026-01-01T00:00';
    return json({ rows: [], total: 0, period, limit: 500, offset: 0 });
  }
  if (u.pathname.endsWith('/magpie/accounts')) {
    return json({ data: [{ provider: 'prov-a', id: 'real-1', pin: 'prov-a/acc-1',
      kind: 'key', label: 'alpha', on: true }] });
  }
  if (u.pathname.endsWith('/magpie/quotas/history')) return json({ data: [] });
  if (u.pathname.endsWith('/magpie/quotas')) {
    return json({ data: [{ provider: 'prov-a', user: 'alpha', kind: 'key', readAt: READ_AT,
      windows: [{ name: '7 days', used: 90, remaining: 10, limit: null, unit: null,
        resets_at: RESETS, resetsAt: RESETS }] }] });
  }
  return json({ version: 'stub', name: 'stub' });
}

beforeAll(() => {
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: gatewayFetch });
  base = `http://127.0.0.1:${server.port}/v1`;
});

afterAll(() => {
  server?.stop?.(true);
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  requests = [];
});

/** One real CLI child process: argv in, code + streams out. */
async function cli(argv, { db = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'magpie-quota-flags-'));
  const args = [process.execPath, 'src/cli.mjs', ...argv.slice(0, 1),
    ...(db ? ['--db', dir, '--server-tz-offset', TZ] : []), ...argv.slice(1)];
  const proc = Bun.spawn(args, { cwd: REPO, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const files = readdirSync(dir);
  const dbFile = join(dir, 'quota.db');
  // a run that opened the store leaves quota.db behind (0.4.4 did, for a command
  // the operator believed was a preview); a refused one leaves the directory as
  // it was handed over
  const wrote = existsSync(dbFile);
  let rows = null;
  if (wrote) {
    rows = {};
    const store = new Store(dir);
    for (const t of ['accounts', 'quota_cards', 'usage_rows', 'quota_samples', 'runs']) {
      rows[t] = store.db.query(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
    }
    store.close();
  }
  rmSync(dir, { recursive: true, force: true });
  return { code, stdout: out, stderr: err, files, wrote, rows };
}

describe('D-39 #1: `--dry-run 5` is refused, not interpreted', () => {
  test('`collect --dry-run 5`: exit 3, zero requests, no database', async () => {
    const r = await cli(['collect', '--base', base, '--dry-run', '5']);
    expect(r.code).toBe(3);
    expect(requests).toEqual([]);
    expect(r.wrote).toBe(false);
    expect(r.files).toEqual([]);
    // the sentence names the switch and what to write instead
    expect(r.stderr).toContain('--dry-run');
    expect(r.stderr).toContain('takes no value');
    expect(r.stderr).toContain('sample --duration');
    // and it is not the "unknown argument" refusal: the switch is known
    expect(r.stderr).not.toContain('unknown argument');
  });

  test('`collect --dry-run=5` (the `=` form) is refused the same way', async () => {
    const r = await cli(['collect', '--base', base, '--dry-run=5']);
    expect(r.code).toBe(3);
    expect(requests).toEqual([]);
    expect(r.wrote).toBe(false);
    expect(r.stderr).toContain('takes no value');
  });

  test('`collect --dry-run 5 --live` never reaches the vendor read', async () => {
    // QA's reproduction: 0.4.4 sent `GET /magpie/quotas` *without* `kept=1` here
    const r = await cli(['collect', '--base', base, '--dry-run', '5', '--live']);
    expect(r.code).toBe(3);
    expect(requests).toEqual([]);
    expect(r.wrote).toBe(false);
    expect(r.stderr).toContain('--dry-run');
  });

  test('the bare switch still is a preview: zero requests, zero rows', async () => {
    // the control for the three refusals above. A dry run still opens the store
    // (the file and its schema appear — `collect` has to know where it *would*
    // write), so "nothing written" here means: no request and no row.
    const r = await cli(['collect', '--base', base, '--dry-run']);
    expect(r.code).toBe(0);
    expect(requests).toEqual([]);
    expect(r.rows).not.toBeNull();
    for (const [table, n] of Object.entries(r.rows)) expect([table, n]).toEqual([table, 0]);
    const dry = JSON.parse(r.stdout);
    expect(dry.dry_run).toBe(true);
    expect(dry.note).toContain('nothing was requested and nothing was written');
    // D-42 #2: the caps are numbers before the run, not a surprise in the log
    expect(dry.usage.page_limit).toBe(RUNTIME_DEFAULTS.usage.page_limit);
    expect(dry.usage.page_margin).toBe(RUNTIME_DEFAULTS.usage.page_margin);
    expect(dry.usage.max_pages_hard).toBe(RUNTIME_DEFAULTS.usage.max_pages_hard);
    expect(dry.usage.incremental_overlap_seconds)
      .toBe(RUNTIME_DEFAULTS.usage.incremental_overlap_seconds);
    expect(dry.usage.hard_cap_note).toContain(
      String(RUNTIME_DEFAULTS.usage.max_pages_hard * RUNTIME_DEFAULTS.usage.page_limit),
    );
  });

  test('a real run is still a real run (the control the flip used to hide)', async () => {
    const r = await cli(['collect', '--base', base]);
    expect(r.code).toBe(0);
    expect(requests.length).toBeGreaterThan(0);
    expect(r.wrote).toBe(true);
    expect(r.rows.accounts).toBeGreaterThan(0);
  });
});

describe('D-39 #1: every switch in the table refuses a value, by name', () => {
  // `estimate` is handled by `cli.mjs` itself (it needs no plan object), so the
  // table is checked against the plan table wherever a plan exists, and through
  // `switchOf` for the one command that has none.
  const planned = Object.keys(ARG_PLANS);

  test('the table names only arguments the command actually accepts', () => {
    expect(Object.keys(BOOLEAN_ARGS).sort()).toEqual([...planned, 'estimate'].sort());
    for (const cmd of planned) {
      const accepted = Object.keys(ARG_PLANS[cmd]({}));
      for (const name of Object.keys(BOOLEAN_ARGS[cmd])) {
        expect(accepted).toContain(name);
      }
    }
  });

  test('each switch throws CliArgumentError naming `--<kebab>` when given a value', () => {
    for (const cmd of planned) {
      for (const name of Object.keys(BOOLEAN_ARGS[cmd])) {
        for (const value of ['5', 'true', '0', 'yes']) {
          let thrown = null;
          try {
            ARG_PLANS[cmd]({ [name]: value });
          } catch (e) {
            thrown = e;
          }
          expect(thrown).toBeInstanceOf(CliArgumentError);
          expect(thrown.message).toContain(`--${kebab(name)}`);
          expect(thrown.message).toContain('takes no value');
        }
      }
    }
    for (const value of ['5', 'true']) {
      expect(() => switchOf('estimate', 'json', value)).toThrow(/--json is a switch/);
    }
  });

  test('absent, true and false are still the three states a caller may pass', () => {
    expect(switchOf('collect', 'dryRun', undefined)).toBe(false);
    expect(switchOf('collect', 'dryRun', true)).toBe(true);
    expect(switchOf('collect', 'dryRun', false)).toBe(false);
  });

  test('`--burst 5` stays legal: it is a switch *and* an interval by design', () => {
    // ADR-0002 D-38 #5 — the one documented exception, and the reason the table
    // is per command instead of a regexp over "sounds boolean"
    expect(BOOLEAN_ARGS.sample.burst).toBeUndefined();
    expect(samplePlan({ burst: 5 }).burst).toBe(5);
    expect(servePlan({ burst: 5 }).burst).toBe(5);
    expect(samplePlan({ burst: true }).burst).toBe(true);
  });

  test('a value on a switch is refused before the plan is returned, not after', () => {
    // `collectPlan` is the first thing a command does: nothing has been
    // connected, opened or read at that point
    expect(() => collectPlan({ dryRun: '5' })).toThrow(CliArgumentError);
    expect(() => collectPlan({ live: '5' })).toThrow(/--live is a switch/);
    expect(() => servePlan({ noCollect: '5' })).toThrow(/--no-collect is a switch/);
    expect(() => samplePlan({ noDryRun: '5' })).toThrow(/--no-dry-run is a switch/);
  });

  test('through `runCommand` the refusal is exit 3 and one sentence', async () => {
    const err = [];
    const realErr = process.stderr.write;
    process.stderr.write = (chunk) => { err.push(String(chunk)); return true; };
    try {
      const code = await runCommand('collect', { base, db: null, serverTzOffset: TZ, dryRun: '5' });
      expect(code).toBe(3);
    } finally {
      process.stderr.write = realErr;
    }
    expect(err.join('')).toContain('--dry-run');
    expect(requests).toEqual([]);
  });

  test('`estimate --json 5` is refused too (the switch on the pure command)', async () => {
    const r = await cli(['estimate', '--json', '5', '--snapshot', join(REPO, 'fixture', 'snapshot.json')], { db: false });
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('--json');
    expect(r.stdout).toBe('');
  });
});
