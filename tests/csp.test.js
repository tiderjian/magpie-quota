// SPEC C-11: every response carries a CSP with `frame-ancestors` (incl. `wails:`).
//
// The panel is served into magpie's desktop window, whose parent origin is
// `wails://localhost` (macOS/Linux) or `http://wails.localhost` (Windows). A
// response with no policy at all is not "harmless": it is the one shape nobody
// reviews, and until v0.4.0 only `/` had one — `/health`, `/summary`, `/report`
// and every `/src/*.js` went out bare, which is exactly what the first plugin
// review flagged as C-11. This test walks the surface, including the answers
// that are errors, because those are responses too.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Store } from '../src/store.js';
import { QuotaService } from '../src/service.js';
import { loadGolden } from './helpers.js';

let home;
let store;
let service;
let baseUrl;

const PATHS = [
  '/', '/ui.html', '/app.js', '/app.css', '/style.css', '/icon.svg',
  '/src/render.js', '/src/humanize.js', '/src/config.js', '/src/time.js', '/src/unavailable.js',
  '/health', '/summary', '/report', '/accounts', '/models', '/intervals',
  '/no-such-path',
];

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'magpie-quota-csp-'));
  store = new Store(home);
  const golden = loadGolden();
  // the surface under test is headers, not numbers: the report is handed to the
  // cache directly so this suite does not re-import 83k rows to check a header
  const cache = {
    get: () => ({ report: golden, built_at: golden.meta.collected_at, lastError: null }),
  };
  const collector = { gateway: { base: 'http://<gateway>/v1', version: '0.1.0' },
    requestRange: () => ({ from: golden.meta.collected_at, to: golden.meta.collected_at }) };
  service = new QuotaService({ store, collector, cache, port: 0 }).start();
  baseUrl = `http://127.0.0.1:${service.port}`;
}, 60_000);

afterAll(() => {
  service.stop();
  store.close();
  rmSync(home, { recursive: true, force: true });
});

function assertPolicy(res, label) {
  const csp = res.headers.get('content-security-policy');
  expect({ label, csp }).toEqual({ label, csp: expect.stringContaining('frame-ancestors') });
  expect(csp).toContain('wails:');
  expect(csp).toContain('http://wails.localhost');
  expect(csp).toContain("base-uri 'none'");
  expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  // the sandboxed frame's origin is `null`, and a module script needs this too
  expect(res.headers.get('access-control-allow-origin')).toBe('null');
  expect(res.headers.get('vary')).toBe('origin');
}

describe('every response carries the policy', () => {
  for (const path of PATHS) {
    test(`GET ${path}`, async () => {
      const res = await fetch(`${baseUrl}${path}`);
      expect([200, 404]).toContain(res.status);
      assertPolicy(res, path);
    });
  }

  test('the panel document keeps its own origin-named policy', async () => {
    const res = await fetch(`${baseUrl}/`);
    const csp = res.headers.get('content-security-policy');
    // C-11 does not replace the page policy: `'self'` alone matches nothing in a
    // sandboxed frame, so the service's own origin is named explicitly
    expect(csp).toContain("default-src 'self' http://127.0.0.1:");
    expect(csp).toContain("connect-src 'self' http://127.0.0.1:");
    expect(csp).toContain('frame-ancestors');
    expect(csp).toContain('wails:');
    expect(res.headers.get('content-type')).toContain('text/html');
  });

  test('a module script is `default-src none` with the same ancestors', async () => {
    const res = await fetch(`${baseUrl}/src/render.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/javascript');
    expect(res.headers.get('content-security-policy'))
      .toBe("default-src 'none'; frame-ancestors 'self' wails: http://wails.localhost "
        + "http://wails.localhost:*; base-uri 'none'; form-action 'none'");
  });

  test('a JSON answer is not left bare either', async () => {
    for (const path of ['/health', '/summary', '/report', '/accounts', '/models', '/intervals']) {
      const res = await fetch(`${baseUrl}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-security-policy')).toContain('wails:');
    }
  });
});

describe('the errors are responses too', () => {
  test('a 404 is JSON and carries the policy', async () => {
    const res = await fetch(`${baseUrl}/nope`);
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('not found');
    assertPolicy(res, '404');
  });

  test('a 405 is JSON and carries the policy', async () => {
    const res = await fetch(`${baseUrl}/health`, { method: 'POST' });
    expect(res.status).toBe(405);
    expect((await res.json()).error).toContain('read-only');
    assertPolicy(res, '405');
  });

  test('a 403 for a foreign Host carries the policy', async () => {
    const res = await fetch(`${baseUrl}/health`, { headers: { host: 'evil.example' } });
    expect(res.status).toBe(403);
    assertPolicy(res, '403');
  });

  test('a 500 from a broken cache carries the policy', async () => {
    // the failure path is wrapped too: an exception must not be the one response
    // that goes out without a policy
    service.cache = { get: () => { throw new Error('cache exploded'); } };
    try {
      const res = await fetch(`${baseUrl}/report`);
      expect(res.status).toBe(500);
      expect((await res.json()).error).toContain('cache exploded');
      assertPolicy(res, '500');
    } finally {
      service.cache = {
        get: () => ({ report: loadGolden(), built_at: loadGolden().meta.collected_at, lastError: null }),
      };
    }
  });
});
