// What the page says when the service is not there.
//
// "The service did not answer" used to be a spinner that never stopped, and on
// the real host it was a blank frame: the whole panel was served by a service
// whose paths did not resolve. A person looking at that needs three things —
// which port, why, and the one line that fixes it — and must never see a number
// that reads like a measurement. Both surfaces (the panel and the doorway) are
// checked here, as strings, because that is the part a browser would show.

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  doorwayNotice, optionCommand, portCheckCommand, portFallbackHtml, serviceUnavailableHtml,
} from '../src/unavailable.js';
import { DEFAULT_PORT } from '../src/port.js';
import { QuotaService } from '../src/service.js';
import { REPO } from './helpers.js';

// what a person reads: the markup's entities decoded, the way a browser does it
const decode = (html) => html
  .replace(/&quot;/g, '"')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&amp;/g, '&');

// the doorway is a plain browser script; importing it runs its IIFE, which
// stops before touching the DOM when there is none
import '../page/redirect.js';

describe('the panel, when the service does not answer', () => {
  test('says where the service should be, why it is not, and the one-line fix', () => {
    const html = serviceUnavailableHtml({ port: 3497, reason: 'health: HTTP 502' });
    const text = decode(html);
    expect(text).toContain('127.0.0.1:3497');
    expect(text).toContain('health: HTTP 502');
    expect(text).toContain(optionCommand(3498));
    expect(text).toContain(portCheckCommand(3497));
    expect(html).toContain('docs/INSTALL.md');
    expect(html).toContain('不是 0');
    expect(html).toContain('id="retry"');
    // nothing here may look like a measurement
    expect(html).not.toMatch(/\d+\.\d+\s*M/);
    expect(html).not.toMatch(/>\s*0(\.0+)?\s*</);
  });

  test('escapes a reason instead of injecting it', () => {
    const html = serviceUnavailableHtml({ port: 3497, reason: '<img src=x onerror=alert(1)>' });
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img');
  });

  test('still reads as a sentence when the port is unknown', () => {
    const html = serviceUnavailableHtml({ reason: 'network error' });
    expect(html).toContain('127.0.0.1:&lt;port&gt;');
    expect(html).toContain('network error');
  });
});

describe('the panel, when the service moved', () => {
  test('names both ports and the command that re-points magpie', () => {
    const html = portFallbackHtml({ port: 3500, requested: 3497 });
    expect(decode(html)).toContain('<code>3497</code>');
    expect(decode(html)).toContain('<code>3500</code>');
    expect(decode(html)).toContain(optionCommand(3500));
    expect(html).toContain('MAGPIE_QUOTA_PORT_AUTO');
  });

  test('says nothing when nothing moved', () => {
    expect(portFallbackHtml({ port: 3497, requested: 3497 })).toBe('');
    expect(portFallbackHtml({})).toBe('');
  });
});

describe('the doorway', () => {
  test('is wired to the same three facts before it navigates', () => {
    const api = globalThis.__quotaDoorway;
    expect(api).toBeDefined();
    expect(api.DEFAULT_PORT).toBe(DEFAULT_PORT);
    const notice = api.buildNotice({ port: 3497, target: 'http://127.0.0.1:3497/' });
    expect(notice.status).toContain('http://127.0.0.1:3497/');
    expect(notice.where).toContain('127.0.0.1:3497');
    expect(notice.fix).toBe("magpie plugin options magpie-quota '{\"port\": 3498}'");
    expect(notice.check).toContain("ss -ltnp 'sport = :3497'");
    expect(notice.docs).toBe('docs/INSTALL.md');
    expect(notice.why).toContain('端口');
    expect(notice.why).toContain('busy');
  });

  test('builds the same notice as the panel module does', () => {
    const fromModule = doorwayNotice({ port: DEFAULT_PORT, target: 'x' });
    const fromPage = globalThis.__quotaDoorway.buildNotice({ port: DEFAULT_PORT, target: 'x' });
    expect(fromPage.fix).toBe(fromModule.fix);
    expect(fromPage.check).toBe(fromModule.check);
    expect(fromPage.docs).toBe(fromModule.docs);
  });

  test('shows its hint from the first paint, not after a timeout', () => {
    const html = readFileSync(join(REPO, 'page', 'index.html'), 'utf8');
    // the ids the doorway fills, and no `hidden` on the help block
    for (const id of ['msg', 'where', 'why', 'fix', 'check', 'shell', 'docs']) {
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).not.toMatch(/id="help"[^>]*hidden/);
    const script = readFileSync(join(REPO, 'page', 'redirect.js'), 'utf8');
    expect(script).toContain('location.replace(target)');
    expect(script).toContain('globalThis.__quotaDoorway');
  });
});

describe('the panel module is served', () => {
  test('the browser can fetch every module the panel imports', async () => {
    const service = new QuotaService({ port: 0, log: () => {}, version: 'test' }).start();
    try {
      for (const path of ['/src/unavailable.js', '/src/render.js', '/src/time.js', '/app.js', '/app.css', '/style.css', '/icon.svg']) {
        const res = await fetch(`http://127.0.0.1:${service.port}${path}`);
        expect(`${path} ${res.status}`).toBe(`${path} 200`);
      }
    } finally {
      service.stop();
    }
  });

  test('ui.js asks for health first and draws the unavailable box when it fails', () => {
    const js = readFileSync(join(REPO, 'page', 'ui.js'), 'utf8');
    expect(js).toContain("getJson('health')");
    expect(js).toContain("getJson('report')");
    // the service's port, never the GUI's: under magpie's proxy location.port is
    // the GUI's, and /health is what knows the real one
    expect(js).toContain('ownPort()');
    expect(js).toContain('Number(health.port) || ownPort()');
    expect(js).toContain('serviceUnavailableHtml(');
    expect(js).toContain('portFallbackHtml(');
  });
});
