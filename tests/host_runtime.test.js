// SPEC A-7: the path that actually runs after `magpie plugin install` must
// forward every runtime option, and `/health` + the report must echo the values
// **in force** — not the ones requested.
//
// The v0.4.0 defect was not a wrong value, it was a dropped option: `host.mjs`
// handed `startPlugin` the port and nothing else, so on the installed plugin
// `--server-tz-offset +08:00` was silently ignored and the offset pull answered
// `server_tz_unknown` (while the same flag worked from the CLI, which is why it
// passed review the first time). This test goes through the host entry, with a
// real loopback gateway, and reads back what the process really did.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import magpieQuota from '../src/host.mjs';
import { startPlugin } from '../src/plugin.js';
import { portIsFree } from '../src/port.js';
import { runCommand } from '../src/commands.js';

const TZ = '+08:00';
const READ_AT = '2026-12-06T10:20:00+08:00';
const RESETS = '2026-12-09T10:20:00+08:00';

let home;
let gatewayServer;
let gatewayPort;
let gatewayUrls;
let servicePort;
let logs;

function freePort(from) {
  for (let p = from; p < from + 40; p += 1) if (portIsFree(p)) return p;
  throw new Error('no free port in range');
}

function json(body) {
  return new Response(JSON.stringify(body), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
}

/** The gateway: records every request and answers the shapes the collector reads. */
function gatewayFetch(req) {
  const u = new URL(req.url);
  gatewayUrls.push(`${u.pathname}${u.search}`);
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
}

async function health() {
  const res = await fetch(`http://127.0.0.1:${servicePort}/health`);
  return res.json();
}

async function waitFor(predicate, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const h = await health().catch(() => null);
    if (h && predicate(h)) return h;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('health never reached the expected state');
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'magpie-quota-host-'));
  gatewayUrls = [];
  gatewayPort = freePort(35200);
  gatewayServer = Bun.serve({ hostname: '127.0.0.1', port: gatewayPort, fetch: gatewayFetch });
  servicePort = freePort(gatewayPort + 20);
  logs = [];
});

afterAll(() => {
  gatewayServer?.stop?.(true);
  rmSync(home, { recursive: true, force: true });
});

describe('SPEC A-7: the host forwards, and the effective values are readable', () => {
  test('an option nothing reads is an error, not a shrug', async () => {
    // direct: `startPlugin` names the key and lists the accepted ones
    let thrown = null;
    try {
      await startPlugin({ base: `http://127.0.0.1:${gatewayPort}/v1`,
        port: freePort(servicePort + 20), dbDir: home, bogusSwitch: true });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).not.toBeNull();
    expect(String(thrown.message)).toContain('bogusSwitch');
    expect(String(thrown.message)).toContain('unknown option');
    // the value that cannot mean what it says is refused the same way
    let badPagination = null;
    try {
      await startPlugin({ base: `http://127.0.0.1:${gatewayPort}/v1`,
        port: freePort(servicePort + 22), dbDir: home, pagination: 'keyset-ish' });
    } catch (e) {
      badPagination = e;
    }
    expect(String(badPagination.message)).toContain('pagination must be one of');
  });

  test('the host entry refuses an unknown option out loud (and the page survives)', async () => {
    await magpieQuota({ magpie: { tag: (m) => logs.push(m) } }, {
      base: `http://127.0.0.1:${gatewayPort}/v1`, port: freePort(servicePort + 30),
      dbDir: home, notAThing: 1,
    });
    expect(logs.some((l) => l.includes('notAThing') && l.includes('unknown option'))).toBe(true);
  });

  test('through the host: tz / pagination / burst arrive, and /health says so', async () => {
    await magpieQuota({ magpie: { tag: (m) => logs.push(m) } }, {
      base: `http://127.0.0.1:${gatewayPort}/v1`,
      port: servicePort,
      dbDir: home,
      // the four options v0.4.0 dropped, plus the two that decide what is read
      serverTzOffset: TZ,
      pagination: 'keyset',
      burstSwitch: true,
      liveByDefault: false,
      collectInterval: 3600,
      days: 1,
    });
    const h = await waitFor((x) => x.runtime && x.runtime.pagination === 'keyset'
      && x.last_cycle && x.last_cycle.ok);
    // the zone: the option's value, and where it came from
    expect(h.runtime.server_tz_offset).toBe(TZ);
    expect(h.runtime.server_tz_label).toBe('UTC+08:00');
    expect(h.runtime.server_tz_source).toBe('option');
    expect(h.runtime.pagination).toBe('keyset');
    // burst: requested AND effective (a window and a budget exist)
    expect(h.runtime.burst_requested).toBe(true);
    expect(h.runtime.burst_enabled).toBe(true);
    expect(h.runtime.live_by_default).toBe(false);
    // A-2 on this path: nothing asked a vendor
    const cards = gatewayUrls.filter((u) => u.split('?')[0].endsWith('/magpie/quotas'));
    expect(cards.length).toBeGreaterThan(0);
    for (const url of cards) expect(url).toContain('kept=1');
    // A-3 / A-7: `pagination: keyset` really walked the change feed
    expect(gatewayUrls.some((u) => u.includes('/magpie/usage/requests')
      && u.includes('cursor='))).toBe(true);
    // and the log line a person reads says the same thing
    expect(logs.some((l) => l.includes('pagination=keyset')
      && l.includes(`server_tz=${TZ}`))).toBe(true);
  });

  test('the report echoes the same effective values', async () => {
    const res = await fetch(`http://127.0.0.1:${servicePort}/report`);
    const body = await res.json();
    // `/report` answers `{report, caveats, ...}`: the meta is the report's own
    const meta = body.report.meta;
    expect(meta.runtime.server_tz_offset).toBe(TZ);
    expect(meta.runtime.server_tz_source).toBe('option');
    expect(meta.runtime.pagination).toBe('keyset');
    expect(meta.runtime.burst_enabled).toBe(true);
    expect(meta.runtime.live_by_default).toBe(false);
    // never `server_tz_unknown` on a configured gateway (INSTALL.md §时区)
    expect(JSON.stringify(meta.runtime)).not.toContain('server_tz_unknown');
  });

  test('the sampler learns `liveByDefault` from the same option object', async () => {
    // host → startPlugin → sampler, without a second process: the switch is
    // carried as a three-state value (absent = the runtime default)
    const state = await startPlugin({
      base: `http://127.0.0.1:${gatewayPort}/v1`,
      port: freePort(servicePort + 40),
      dbDir: join(home, 'second'),
      liveByDefault: true,
      burstSwitch: false,
      serverTzOffset: '-05:00',
      autoCollect: false,
      runtimeSource: 'plugin-host',
    });
    expect(state.sampler.liveByDefault).toBe(true);
    expect(state.sampler.burstRequested).toBe(false);
    const rt = state.runtime();
    expect(rt.live_by_default).toBe(true);
    expect(rt.server_tz_offset).toBe('-05:00');
    expect(rt.source).toBe('plugin-host');
    expect(rt.auto_collect).toBe(false);
    state.stop();
  });

  test('the CLI refuses an argument nothing reads, too', async () => {
    const code = await runCommand('collect', { base: 'http://127.0.0.1:1/v1', nope: true });
    expect(code).toBe(3);
  });
});
