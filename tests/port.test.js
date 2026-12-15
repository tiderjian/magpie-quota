// The port, and what a person is told when it is taken.
//
// The real host this version exists for had 3477 held by another community
// plugin: the bind failed inside magpie's Bun host, the log said nothing a user
// could act on, and the page drew nothing. So these tests hold the line on three
// things: the default is not 3477, a busy port is one sentence with the option
// in it (plus the command), and moving the port is opt-in and said out loud in
// the log, in /health and on the page.

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_PORT, DEFAULT_PORT_FORMERLY, PortBusyError, busyMessage, describeOccupant,
  isAddressInUse, normalizePort, portIsFree, portOf, suggestFreePort,
} from '../src/port.js';
import { RETRY_DELAYS_MS, retryServiceStart, startPlugin } from '../src/plugin.js';
import { QuotaService } from '../src/service.js';
import { Store } from '../src/store.js';
import { REPO } from './helpers.js';

const held = [];
const homes = [];

function holdServer(port) {
  const server = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response('held') });
  held.push(server);
  return server;
}

function hold(port) {
  return holdServer(port).port;
}

function freePort(from) {
  const port = suggestFreePort({ from, limit: 40 });
  if (!port) throw new Error(`no free port near ${from}`);
  return port;
}

function tempStore() {
  const home = mkdtempSync(join(tmpdir(), 'magpie-quota-port-'));
  homes.push(home);
  return new Store(home);
}

afterAll(() => {
  for (const server of held) {
    try {
      server.stop(true);
    } catch {
      // already gone
    }
  }
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

describe('the default port', () => {
  test('is not the one the other community plugin holds', () => {
    expect(DEFAULT_PORT).toBe(3497);
    expect(DEFAULT_PORT).not.toBe(DEFAULT_PORT_FORMERLY);
    expect(DEFAULT_PORT).not.toBe(3495);
    expect(DEFAULT_PORT).toBeGreaterThan(1023);
    expect(DEFAULT_PORT).toBeLessThan(65536);
  });

  test('is the same number in the manifest, the doorway and the code', () => {
    const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
    expect(pkg.magpie.page.service.port).toBe(DEFAULT_PORT);
    const doorway = readFileSync(join(REPO, 'page', 'redirect.js'), 'utf8');
    const literal = /const DEFAULT_PORT = (\d+);/.exec(doorway);
    expect(literal).not.toBeNull();
    expect(Number(literal[1])).toBe(DEFAULT_PORT);
  });
});

describe('a busy port', () => {
  test('is one sentence with the option in it, the command, and the docs', () => {
    const busy = hold(freePort(37100));
    const logs = [];
    const service = new QuotaService({ port: busy, log: (line) => logs.push(line), version: 'test' });

    let error = null;
    try {
      service.start();
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(PortBusyError);
    // the line the task asks for, verbatim: port, option JSON, docs
    expect(error.message).toMatch(
      new RegExp(`^port ${busy} busy: set the plugin option \\{"port": \\d+\\} —— see docs/INSTALL\\.md$`),
    );
    // the suggested port was free a moment ago, and is not the busy one
    expect(error.candidate).toBeGreaterThan(busy);
    expect(error.candidate).not.toBe(busy);
    expect(portIsFree(error.candidate)).toBe(true);
    // and the log carries the copy-paste fix, not an errno
    expect(logs[0]).toBe(error.message);
    const text = logs.join('\n');
    expect(text).toContain(`magpie plugin options magpie-quota '{"port": ${error.candidate}}'`);
    expect(text).toContain("ss -ltnp 'sport = :");
    expect(text).toContain('not moving on its own');
    expect(text).not.toContain('EADDRINUSE');
    // nothing was bound
    expect(service.server).toBeNull();
  });

  test('keeps the placeholder when nothing nearby is free', () => {
    expect(busyMessage({ requested: 3497, candidate: null })).toBe(
      'port 3497 busy: set the plugin option {"port": <free>} —— see docs/INSTALL.md',
    );
  });

  test('is recognised as a bind failure by code and by message', () => {
    const busy = hold(freePort(37200));
    let error = null;
    try {
      Bun.serve({ hostname: '127.0.0.1', port: busy, fetch: () => new Response('') });
    } catch (e) {
      error = e;
    }
    expect(isAddressInUse(error)).toBe(true);
    expect(isAddressInUse(new Error('nope'))).toBe(false);
    expect(isAddressInUse(null)).toBe(false);
  });

  test('names the occupant when it answers, and says so when it does not', async () => {
    const plain = hold(freePort(37300));
    expect(await describeOccupant({ port: plain, timeoutMs: 500 })).toContain('not JSON');

    const port = freePort(37400);
    held.push(Bun.serve({
      hostname: '127.0.0.1',
      port,
      fetch: () => Response.json({ ok: true, plugin: 'magpie-quota', version: '0.2.5' }),
    }));
    expect(await describeOccupant({ port })).toContain('another magpie-quota service');

    const silent = freePort(37500);
    expect(await describeOccupant({ port: silent, timeoutMs: 300 })).toContain('unknown');
  });
});

describe('portAuto (opt-in)', () => {
  test('binds the next free port and says both numbers in the log', () => {
    const busy = hold(freePort(37600));
    const logs = [];
    const service = new QuotaService({
      port: busy, portAuto: true, log: (line) => logs.push(line), version: 'test',
    });
    try {
      service.start();
      expect(service.port).not.toBe(busy);
      expect(service.portFallback).toBe(true);
      expect(service.requestedPort).toBe(busy);
      const text = logs.join('\n');
      expect(text).toContain(`port ${busy} busy: bound ${service.port} instead (port_fallback)`);
      expect(text).toContain(`the port option still says ${busy}`);
      expect(text).toContain(`magpie plugin options magpie-quota '{"port": ${service.port}}'`);
    } finally {
      service.stop();
    }
  });

  test('/health names the port and whether it moved', async () => {
    const store = tempStore();
    const cache = { get: () => ({ report: { meta: {} }, built_at: '' }), cached: null, lastError: null, maxAgeMs: 0 };
    const service = new QuotaService({ store, cache, port: 0, log: () => {}, version: '0.2.6' }).start();
    try {
      const res = await fetch(`http://127.0.0.1:${service.port}/health`);
      const health = await res.json();
      expect(health.plugin).toBe('magpie-quota');
      expect(health.version).toBe('0.2.6');
      expect(health.port).toBe(service.port);
      expect(health.requested_port).toBe(service.port);
      expect(health.port_fallback).toBe(false);
      expect(health.port_auto).toBe(false);
    } finally {
      service.stop();
      store.close();
    }
  });
});

describe('an option that is not a port', () => {
  test('falls back to the default and says so, instead of crashing', () => {
    expect(normalizePort('3501')).toEqual({ port: 3501, raw: '3501', problem: null, defaulted: false });
    expect(normalizePort(3501).port).toBe(3501);
    for (const bad of ['abc', 70000, 0, -1, 3.5, '']) {
      const chosen = normalizePort(bad);
      expect(chosen.port).toBe(DEFAULT_PORT);
    }
    expect(normalizePort('abc').problem).toContain('is not a port');
    expect(normalizePort(null).defaulted).toBe(true);
    expect(portOf(' 3501 ')).toBe(3501);
    expect(portOf(0)).toBeNull();
  });
});

describe('a port that frees a moment later (the host restart case)', () => {
  test('the backoff is the documented 1s..60s ramp', () => {
    expect(RETRY_DELAYS_MS[0]).toBe(1000);
    expect(RETRY_DELAYS_MS.at(-1)).toBe(60000);
    for (let i = 1; i < RETRY_DELAYS_MS.length; i += 1) {
      expect(RETRY_DELAYS_MS[i]).toBeGreaterThan(RETRY_DELAYS_MS[i - 1]);
    }
  });

  test('the service comes up by itself once the old instance lets go', async () => {
    const previous = holdServer(freePort(37700));
    const busy = previous.port;
    const logs = [];
    const service = new QuotaService({ port: busy, log: (line) => logs.push(line) });
    let error = null;
    try {
      service.start();
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(PortBusyError);

    let freed = false;
    const retry = retryServiceStart({
      service,
      log: (line) => logs.push(line),
      delays: [20, 20, 20, 20],
      wait: async (ms) => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        if (!freed) {
          freed = true;
          previous.stop(true); // the previous instance finishes shutting down
        }
      },
      maxAttempts: 4,
    });
    const stats = await retry.done;
    try {
      expect(stats.started).toBe(true);
      expect(stats.attempts).toBeGreaterThanOrEqual(1);
      expect(service.port).toBe(busy);
      expect(logs.join('\n')).toContain(`service is up on http://127.0.0.1:${busy}`);
    } finally {
      service.stop();
    }
  });

  test('a port held for good is an actionable line, not silence', async () => {
    const occupant = holdServer(freePort(37800));
    const service = new QuotaService({ port: occupant.port, log: () => {} });
    try {
      service.start();
    } catch {
      // the diagnosis is the first attempt's, logged by start()
    }
    const logs = [];
    const retry = retryServiceStart({
      service,
      log: (line) => logs.push(line),
      delays: [5],
      wait: async () => {},
      maxAttempts: 3,
    });
    const stats = await retry.done;
    expect(stats.started).toBe(false);
    expect(stats.attempts).toBe(3);
    const text = logs.join('\n');
    expect(text).toContain(`port ${occupant.port} still busy (attempt 1)`);
    expect(text).toContain('fix now: magpie plugin options magpie-quota');
    expect(text).toContain(`service never bound port ${occupant.port}`);
  });

  test('startPlugin keeps the plugin up and joins the port when it frees', async () => {
    const previous = holdServer(freePort(37900));
    const busy = previous.port;
    const home = mkdtempSync(join(tmpdir(), 'magpie-quota-retry-'));
    homes.push(home);
    const logs = [];
    let freed = false;
    const state = await startPlugin({
      port: busy,
      home,
      autoCollect: false,
      retryDelays: [10, 10, 10],
      retryWait: async (ms) => {
        await new Promise((resolve) => setTimeout(resolve, ms));
        if (!freed) {
          freed = true;
          previous.stop(true);
        }
      },
      log: (line) => logs.push(line),
    });
    try {
      expect(state.portIssue).toBeInstanceOf(PortBusyError);
      expect(state.retrying).toBe(true);
      const stats = await state.retry.done;
      expect(stats.started).toBe(true);
      expect(state.service.port).toBe(busy);
      const res = await fetch(`http://127.0.0.1:${busy}/health`);
      const health = await res.json();
      expect(health.ok).toBe(true);
      expect(health.port).toBe(busy);
      expect(logs.join('\n')).toContain('the plugin itself stays up (collecting) and keeps trying');
    } finally {
      state.stop();
    }
  });
});
