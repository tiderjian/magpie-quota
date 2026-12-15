// Addresses, in both shapes magpie serves a page in.
//
// v0.2.6 exists partly because v0.2.5 used root-absolute paths in the panel
// (`/app.js`, `/style.css`, `from '/src/render.js'`). In `magpie web` the page
// is not served from 127.0.0.1: it is reverse-proxied under the GUI's origin
// (`/_magpie/plugin/<token>/_magpie/service/`, internal/gui/pageservice.go
// `servePageService`, which strips the prefix), so `/app.js` resolved to the
// GUI's own root — on the real host, `GET http://127.0.0.1:3430/app.js`, CORS
// error, no panel at all.
//
// So this file does two things the code review cannot: it fails if a root
// absolute path comes back, and it runs the panel through a faithful copy of
// magpie's proxy (prefix stripping, `serviceSelf` on the policy, the added
// sandbox policy) and fetches every address the page and its modules name.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { DEFAULT_PORT } from '../src/port.js';
import { QuotaService } from '../src/service.js';
import { REPO } from './helpers.js';

const PAGE = join(REPO, 'page');

/** Everything a browser loads from this plugin. */
function browserFiles() {
  const files = readdirSync(PAGE)
    .filter((f) => /\.(html|js|css|svg)$/.test(f))
    .map((f) => join(PAGE, f));
  for (const f of ['render.js', 'humanize.js', 'config.js', 'time.js', 'unavailable.js']) files.push(join(REPO, 'src', f));
  return files;
}

const ROOT_ABSOLUTE = [
  [/href\s*=\s*["']\//g, 'href="/…'],
  [/src\s*=\s*["']\//g, 'src="/…'],
  [/\bfrom\s+["']\//g, 'from "/…'],
  [/\bimport\s*\(\s*["']\//g, 'import("/…'],
  [/\bfetch\s*\(\s*["'`]\//g, 'fetch("/…'],
  [/url\(\s*["']?\//g, 'url(/…'],
];

/** magpie's serviceSelf: name the proxy root beside every 'self'. */
function serviceSelf(policy, self) {
  return policy.split(';').map((directive) => {
    const fields = directive.trim().split(/\s+/);
    if (fields.length < 2) return directive.trim();
    const out = [fields[0]];
    let named = false;
    for (const source of fields.slice(1)) {
      out.push(source);
      if (!named && source.toLowerCase() === "'self'") {
        out.push(...self);
        named = true;
      }
    }
    return out.join(' ');
  }).join('; ');
}

function directive(policy, name) {
  const found = policy.split(';').map((d) => d.trim()).find((d) => d.toLowerCase().startsWith(`${name} `));
  return found || null;
}

/**
 * The ancestor rule, as a browser reads it: `'self'`, a scheme source
 * (`wails:`), or a host source whose path is ignored and whose port may be `*`.
 */
function allowsAncestor(policy, origin, { self = null } = {}) {
  const line = directive(policy, 'frame-ancestors');
  if (!line) return true;
  const sources = line.split(/\s+/).slice(1);
  const url = new URL(origin);
  return sources.some((source) => {
    const s = source.toLowerCase();
    if (s === "'self'") return self !== null && url.origin === self;
    if (/^[a-z][a-z0-9+.-]*:$/.test(s)) return `${url.protocol}` === s;
    if (s === '*') return true;
    if (!s.includes('://')) return false;
    const parsed = new URL(s.replace(':*', ''));
    if (parsed.protocol !== url.protocol) return false;
    if (parsed.hostname !== url.hostname) return false;
    if (s.endsWith(':*')) return true;
    return parsed.port === url.port;
  });
}

const TOKEN = 'tok123';
const PREFIX = `/_magpie/plugin/${TOKEN}/_magpie/service/`;

let service;
let proxy;
let base;

beforeAll(() => {
  service = new QuotaService({ port: 0, log: () => {}, version: 'test' }).start();
  proxy = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (!url.pathname.startsWith(PREFIX)) return new Response('not found', { status: 404 });
      const rest = url.pathname.slice(PREFIX.length);
      const upstream = await fetch(`http://127.0.0.1:${service.port}/${rest}${url.search}`);
      const headers = new Headers(upstream.headers);
      headers.delete('set-cookie');
      const own = upstream.headers.get('content-security-policy');
      if (own) {
        headers.set('content-security-policy',
          serviceSelf(own, [`http://127.0.0.1:${proxy.port}${PREFIX}`]));
      }
      headers.append('content-security-policy', "sandbox allow-scripts; frame-ancestors 'self'");
      headers.set('referrer-policy', 'no-referrer');
      return new Response(upstream.body, { status: upstream.status, headers });
    },
  });
  base = `http://127.0.0.1:${proxy.port}${PREFIX}`;
});

afterAll(() => {
  if (proxy) proxy.stop(true);
  if (service) service.stop();
});

describe('addresses the browser resolves', () => {
  test('nothing a browser loads uses a root-absolute path', () => {
    const hits = [];
    for (const file of browserFiles()) {
      const text = readFileSync(file, 'utf8');
      for (const [pattern, what] of ROOT_ABSOLUTE) {
        const match = text.match(pattern);
        if (match) hits.push(`${file.replace(`${REPO}/`, '')}: ${what} (${match[0]})`);
      }
    }
    expect(hits).toEqual([]);
  });

  test('the panel names its script, style and icon relatively', () => {
    const html = readFileSync(join(PAGE, 'ui.html'), 'utf8');
    expect(html).toContain('href="style.css"');
    expect(html).toContain('href="icon.svg"');
    expect(html).toContain('src="app.js"');
    const js = readFileSync(join(PAGE, 'ui.js'), 'utf8');
    expect(js).toContain("from './src/render.js'");
    expect(js).toContain("from './src/unavailable.js'");
    expect(js).toContain("fetch(path, { cache: 'no-store' })");
  });
});

describe('through magpie\'s reverse proxy (magpie web)', () => {
  test('the page and every address it names load under the prefix', async () => {
    const res = await fetch(base);
    expect(res.status).toBe(200);
    const html = await res.text();
    const refs = [...html.matchAll(/(?:href|src)="([^"]+)"/g)]
      .map((m) => m[1])
      .filter((ref) => !ref.startsWith('http') && !ref.startsWith('#') && !ref.startsWith('data:'));
    expect(refs.length).toBeGreaterThanOrEqual(3);
    for (const ref of refs) {
      const url = new URL(ref, base);
      // the v0.2.5 bug in one assertion: '/style.css' would leave the prefix
      expect(`${ref} -> ${url.pathname.startsWith(PREFIX)}`).toBe(`${ref} -> true`);
      const asset = await fetch(url);
      expect(`${ref} ${asset.status}`).toBe(`${ref} 200`);
    }
  });

  test('the module graph behind app.js stays under the prefix too', async () => {
    const seen = new Set();
    const queue = [new URL('app.js', base)];
    const loaded = [];
    while (queue.length) {
      const url = queue.shift();
      if (seen.has(url.pathname)) continue;
      seen.add(url.pathname);
      expect(`${url.pathname} under prefix`).toBe(
        `${url.pathname} ${url.pathname.startsWith(PREFIX) ? 'under prefix' : 'OUTSIDE prefix'}`,
      );
      const res = await fetch(url);
      expect(`${url.pathname} ${res.status}`).toBe(`${url.pathname} 200`);
      loaded.push(url.pathname);
      const text = await res.text();
      for (const match of text.matchAll(/from\s+'([^']+)'/g)) {
        queue.push(new URL(match[1], url));
      }
    }
    // app.js -> ./src/render.js -> ./time.js, ./humanize.js, ./config.js,
    // and ./src/unavailable.js
    expect(loaded.length).toBeGreaterThanOrEqual(3);
    expect(loaded.some((p) => p.endsWith('/src/time.js'))).toBe(true);
    expect(loaded.some((p) => p.endsWith('/src/humanize.js'))).toBe(true);
    expect(loaded.some((p) => p.endsWith('/src/config.js'))).toBe(true);
    expect(loaded.some((p) => p.endsWith('/src/unavailable.js'))).toBe(true);
  });
});

describe('what a sandboxed frame needs (three headers, or a blank panel)', () => {
  test('the page, its modules and its JSON all name the frame\'s origin (null)', async () => {
    for (const path of ['/', '/app.js', '/src/render.js', '/src/humanize.js', '/src/config.js', '/src/unavailable.js', '/style.css', '/report', '/health']) {
      const res = await fetch(`http://127.0.0.1:${service.port}${path}`);
      const acao = res.headers.get('access-control-allow-origin');
      // the sandboxed document's origin serialises to `null`; `*` would also
      // satisfy a browser but lets a normal site read it, so we name null
      expect(`${path} acao=${acao}`).toBe(`${path} acao=null`);
      expect(`${path} vary=${res.headers.get('vary')}`).toBe(`${path} vary=origin`);
      expect(res.headers.get('content-type')).toBeTruthy();
    }
  });

  test('a request carrying Origin: null is allowed to read it', async () => {
    const res = await fetch(`http://127.0.0.1:${service.port}/app.js`, { headers: { origin: 'null' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('null');
  });

  test('a normal site\'s origin gets no grant (still readable only by null)', async () => {
    const res = await fetch(`http://127.0.0.1:${service.port}/report`, {
      headers: { origin: 'https://evil.example' },
    });
    expect(res.headers.get('access-control-allow-origin')).toBe('null');
    expect(res.headers.get('access-control-allow-origin')).not.toBe('*');
  });

  test('the grant survives magpie\'s reverse proxy (it only rewrites the policy)', async () => {
    for (const path of ['', 'app.js', 'report']) {
      const res = await fetch(new URL(path, base));
      expect(`${path || '/'} ${res.headers.get('access-control-allow-origin')}`)
        .toBe(`${path || '/'} null`);
    }
  });

});

describe('the policy that decides who may load and frame the panel', () => {
  let policy;
  let proxied;

  beforeAll(async () => {
    policy = (await fetch(`http://127.0.0.1:${service.port}/`)).headers.get('content-security-policy');
    proxied = (await fetch(base)).headers.get('content-security-policy');
  });

  test('names its own origin, because a sandboxed document has an opaque one', () => {
    // the document is opaque in the direct shape too, so `'self'` alone would
    // block its own scripts, styles and fetches
    for (const name of ['default-src', 'script-src', 'style-src', 'img-src', 'font-src', 'connect-src']) {
      const line = directive(policy, name);
      expect(`${name}: ${line}`).toContain(`http://127.0.0.1:${service.port}`);
    }
  });

  test('lets magpie\'s window frame it, and refuses everyone else', () => {
    const self = `http://127.0.0.1:${service.port}`;
    // the desktop window: wails://localhost on macOS and Linux, http://wails.localhost on Windows
    expect(allowsAncestor(policy, 'wails://localhost', { self })).toBe(true);
    expect(allowsAncestor(policy, 'http://wails.localhost', { self })).toBe(true);
    expect(allowsAncestor(policy, 'http://wails.localhost:34115', { self })).toBe(true);
    expect(allowsAncestor(policy, self, { self })).toBe(true);
    // and not a random site, nor another machine's page
    expect(allowsAncestor(policy, 'https://evil.example', { self })).toBe(false);
    expect(allowsAncestor(policy, 'http://203.0.113.7:3430', { self })).toBe(false);
  });

  test('magpie\'s proxy adds its own origin to the ancestor list (magpie web)', () => {
    // serviceSelf names the proxy root beside 'self'; a browser compares host
    // and port, not the path, so the GUI origin is allowed there
    expect(allowsAncestor(proxied, `http://127.0.0.1:${proxy.port}`, { self: null })).toBe(true);
    expect(proxied).toContain('sandbox allow-scripts');
  });
});
