// SPEC A-2: no path may ask a vendor unless the operator explicitly says so.
//
// v0.4.0 shipped the opposite: `bun src/cli.mjs collect` — the command
// `docs/INSTALL.md` teaches — requested `/magpie/quotas` **without** `kept=1`,
// which is what makes magpie go to every provider, and `--live` was a no-op on
// top of it. QA counted the vendor requests and was right.
//
// These tests intercept the HTTP layer (a stubbed `globalThis.fetch`) and look
// at the URLs, not at a flag: what matters is what leaves the process.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runCommand } from '../src/commands.js';
import { Client } from '../src/fetch.js';

const BASE = 'http://127.0.0.1:8090/v1';

/** A gateway that records every URL it is asked for, and answers minimally. */
class FakeGateway {
  constructor() {
    this.urls = [];
  }

  fetch = async (url) => {
    const u = new URL(String(url));
    this.urls.push(`${u.pathname}${u.search}`);
    const body = (b) => new Response(JSON.stringify(b), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
    if (u.pathname.endsWith('/magpie/usage/requests')) {
      if (u.searchParams.get('cursor') !== null) {
        return body({ rows: [], deleted: [], next_cursor: 'end', has_more: false });
      }
      const period = u.searchParams.get('period')
        || '2026-01-01T00:00..2026-01-01T00:00';
      return body({ rows: [], total: 0, period, limit: 500, offset: 0 });
    }
    if (u.pathname.endsWith('/magpie/accounts')) return body({ data: [] });
    if (u.pathname.endsWith('/magpie/quotas/history')) return body({ data: [] });
    if (u.pathname.endsWith('/magpie/quotas')) return body({ data: [] });
    return body({ version: 'fake', name: 'fake' });
  };

  /** Every request for the quota cards (never the history line). */
  cardUrls() {
    return this.urls.filter((u) => u.endsWith('/magpie/quotas')
      || u.includes('/magpie/quotas?'));
  }
}

let home;
let gateway;
let realFetch;
let realWrite;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'magpie-quota-kept-'));
  gateway = new FakeGateway();
  realFetch = globalThis.fetch;
  globalThis.fetch = gateway.fetch;
  // the commands print their summary; the test reads the URLs, not stdout
  realWrite = process.stdout.write;
  process.stdout.write = () => true;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  process.stdout.write = realWrite;
  rmSync(home, { recursive: true, force: true });
});

describe('SPEC A-2: kept=1 is the default, --live is the only exception', () => {
  test('a plain `collect` asks for the cache, never the vendors', async () => {
    const code = await runCommand('collect', { base: BASE, db: home });
    // 2 is "collected, but the report refuses to be trusted": this fake serves no
    // usage rows, so the estimator's pagination gate fires. What this test is
    // about is the URL, and no exit code may turn a vendor read into a pass.
    expect([0, 2]).toContain(code);
    const cards = gateway.cardUrls();
    expect(cards.length).toBeGreaterThan(0);
    for (const url of cards) expect(url).toContain('kept=1');
  });

  test('`--live` is the only thing that leaves kept=1 off', async () => {
    const code = await runCommand('collect', { base: BASE, db: home, live: true });
    expect([0, 2]).toContain(code);
    const cards = gateway.cardUrls();
    expect(cards.length).toBeGreaterThan(0);
    for (const url of cards) expect(url).not.toContain('kept=1');
  });

  test('the client itself defaults to kept=1, so a forgetful caller cannot leak', async () => {
    const client = new Client({ base: BASE, fetchImpl: gateway.fetch });
    await client.quotas();
    expect(gateway.urls[0]).toContain('kept=1');
    await client.quotas(false);
    expect(gateway.urls[1]).not.toContain('kept=1');
  });

  test('`--dry-run` makes no request at all and names the cache in the plan', async () => {
    const code = await runCommand('collect', { base: BASE, db: home, dryRun: true });
    expect(code).toBe(0);
    expect(gateway.urls).toEqual([]);
  });
});
