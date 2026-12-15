// SPEC A-1 / D-38 #4: a summary that says whether a key is in force.
//
// `serve`'s summary printed `collector: { key_sent: Boolean(state.collector._key) }`
// and the key lives on the HTTP client (`collector.client._key`), so the field
// was `false` in every run — a run against a keyed gateway reported "no key
// sent" while sending one. It is a boolean on purpose: the summary must never
// carry the key itself, so this file asserts both halves — true when a key is
// really on the wire, and never the plaintext.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { serveSummary } from '../src/commands.js';
import { portIsFree } from '../src/port.js';
import { startPlugin } from '../src/plugin.js';

// a key-shaped string that is not a key: this file must never carry a real one
const KEY = 'sk-unit-test-key-not-a-real-one';
const READ_AT = '2026-12-06T02:20:00+00:00';
const RESETS = '2026-12-11T02:20:00+00:00';

function freePort(from) {
  for (let p = from; p < from + 40; p += 1) if (portIsFree(p)) return p;
  throw new Error('no free port in range');
}

function json(body) {
  return new Response(JSON.stringify(body), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
}

let authHeaders;
let server;
let base;
let home;

function gatewayFetch(req) {
  const u = new URL(req.url);
  authHeaders.push(req.headers.get('authorization') || '');
  if (u.pathname.endsWith('/magpie/usage/requests')) {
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
  authHeaders = [];
});

afterAll(() => {
  server?.stop?.(true);
  if (home) rmSync(home, { recursive: true, force: true });
});

/** One plugin on its own port and store, with the key under test. */
async function started({ key }) {
  home = mkdtempSync(join(tmpdir(), 'magpie-quota-summary-'));
  const state = await startPlugin({
    base, key, dbDir: home, port: freePort(36600), autoCollect: false, log: () => {},
  });
  return state;
}

describe('N-2: `serve` says whether a key is on the wire, and never prints it', () => {
  test('a keyed run reports key_sent: true and the gateway saw the header', async () => {
    const state = await started({ key: KEY });
    try {
      authHeaders = [];
      await state.collector.cycle({ kept: true });
      expect(authHeaders.length).toBeGreaterThan(0);
      for (const h of authHeaders) expect(h).toBe(`Bearer ${KEY}`);

      const summary = serveSummary(state);
      expect(summary.collector.key_sent).toBe(true);
      // the boolean is the only trace: the key is not in the object that gets
      // printed to the terminal (or pasted into a report)
      expect(JSON.stringify(summary)).not.toContain(KEY);
      expect(JSON.stringify(summary)).not.toContain('Bearer');
    } finally {
      state.stop();
    }
  });

  test('without a key it says false — the field can still answer no', async () => {
    // the control: if `key_sent` were hard-wired true the first case would pass
    // for the wrong reason
    const state = await started({ key: '' });
    try {
      const summary = serveSummary(state);
      expect(summary.collector.key_sent).toBe(false);
    } finally {
      state.stop();
    }
  });
});
