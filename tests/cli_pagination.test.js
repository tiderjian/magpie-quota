// F-2 / D-37: `collect --pagination <mode>` must reach the execution point.
//
// In 0.4.3 `cmdCollect` built the `Collector` without `pagination`, so the switch
// fell back to the runtime default whatever the operator typed: `--pagination
// offset` and `--pagination keyset` produced **byte-identical** gateway requests,
// and `--dry-run` printed `keyset` anyway — a dry run that lies is worse than no
// dry run at all. Two facts are nailed down here:
//
//   1. the two modes now differ *at the wire* (not in the code, not in the help
//      text, not in the summary — in the request lines a fake gateway records);
//   2. the dry run names the mode the next real run then uses, and the mode the
//      real run uses is the one the dry run named.
//
// Nothing here talks to a gateway: `globalThis.fetch` is replaced and the base is
// a loopback address that is never dialled.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Collector } from '../src/collect.js';
import {
  CliArgumentError, collectPlan, collectWiring, runCommand,
} from '../src/commands.js';

const BASE = 'http://127.0.0.1:8090/v1';
const TZ = '+00:00';
const READ_AT = '2026-12-06T02:20:00+00:00';
const RESETS = '2026-12-11T02:20:00+00:00';

function json(body) {
  return new Response(JSON.stringify(body), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
}

/** The gateway: records the request line of every call, answers the four shapes. */
class FakeGateway {
  constructor() {
    this.urls = [];
  }

  fetch = async (url) => {
    const u = new URL(url);
    this.urls.push(`${u.pathname}${u.search}`);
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
    return json({ version: 'fake', name: 'fake' });
  };

  /** Only the ledger pulls: the lines whose mode is under test. */
  get usage() {
    return this.urls.filter((u) => u.includes('/magpie/usage/requests'));
  }
}

let home;
let gateway;
let realFetch;
let realWrite;
let realErr;
let out;
let err;

function capture() {
  out = [];
  err = [];
  process.stdout.write = (chunk) => {
    out.push(String(chunk));
    return true;
  };
  process.stderr.write = (chunk) => {
    err.push(String(chunk));
    return true;
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'magpie-quota-f2-'));
  gateway = new FakeGateway();
  realFetch = globalThis.fetch;
  realWrite = process.stdout.write;
  realErr = process.stderr.write;
  globalThis.fetch = gateway.fetch;
  capture();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  process.stdout.write = realWrite;
  process.stderr.write = realErr;
  rmSync(home, { recursive: true, force: true });
});

function safeJson(text, chunks) {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`stdout is not one JSON document (${text.length} bytes): `
      + JSON.stringify(text.slice(0, 200)));
  }
}

/** One `collect`, with the mode under test, against the recording fake. */
async function collect(mode, extra = {}) {
  gateway.urls = [];
  out.length = 0;
  err.length = 0;
  const code = await runCommand('collect', {
    base: BASE, db: home, serverTzOffset: TZ, pagination: mode, ...extra,
  });
  const text = out.join('');
  return {
    code,
    usage: gateway.usage,
    requests: gateway.urls,
    json: text ? safeJson(text, out) : null,
    stderr: err.join(''),
  };
}

describe('F-2: `collect --pagination` reaches the request line', () => {
  test('offset and keyset send different requests (0.4.3: byte-identical)', async () => {
    const offset = await collect('offset');
    const keyset = await collect('keyset');
    expect(offset.usage.length).toBeGreaterThan(0);
    expect(keyset.usage.length).toBeGreaterThan(0);
    // offset pages: an absolute period and an index
    for (const line of offset.usage) {
      expect(line).toContain('period=');
      expect(line).toContain('offset=');
      expect(line).not.toContain('cursor=');
    }
    // the change feed: a cursor, never an offset
    expect(keyset.usage.some((line) => line.includes('cursor='))).toBe(true);
    for (const line of keyset.usage) expect(line).not.toContain('offset=');
    // the whole point: the two runs are no longer the same sentence
    expect(offset.usage.join('\n')).not.toBe(keyset.usage.join('\n'));
  });

  test('the mode reaches the collector the command builds, not just the summary', () => {
    // the seam F-2 broke: plan -> wiring -> the object that executes
    for (const mode of ['offset', 'keyset', 'auto']) {
      const wiring = collectWiring(collectPlan({ pagination: mode, serverTzOffset: TZ }));
      const collector = new Collector({ ...wiring.collector, base: BASE, store: null });
      expect(collector.pagination).toBe(mode);
    }
  });

  test('--dry-run prints the mode the real run then uses, and makes no request', async () => {
    for (const mode of ['offset', 'keyset']) {
      const dry = await collect(mode, { dryRun: true });
      expect(dry.code).toBe(0);
      expect(dry.requests).toEqual([]);
      // the printed mode is the one in force (collector.pagination), not the
      // typed string echoed back — 0.4.3 printed `keyset` and then ran `auto`
      expect(dry.json.pagination).toBe(mode);
      expect(dry.json.endpoints.join(' ')).toContain(`(${mode} pages)`);

      const real = await collect(mode);
      if (mode === 'keyset') {
        expect(real.usage.some((line) => line.includes('cursor='))).toBe(true);
      } else {
        expect(real.usage.every((line) => line.includes('offset='))).toBe(true);
      }
    }
  });

  test('an unknown mode is refused by name, and nothing is requested', async () => {
    const bad = await collect('keyset-ish');
    expect(bad.code).toBe(3);
    expect(bad.stderr).toContain('--pagination');
    expect(bad.stderr).toContain('keyset-ish');
    expect(bad.requests).toEqual([]);
    // the same refusal is one function call away for a caller that skips the CLI
    expect(() => collectPlan({ pagination: 'keyset-ish' })).toThrow(CliArgumentError);
  });
});
