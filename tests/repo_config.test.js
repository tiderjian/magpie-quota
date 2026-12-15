// D-35 #4: the test deadline lives in the repository, not in a command line.
//
// `tests/host_runtime.test.js` starts the real host entry (HTTP server, collector,
// page) and waits for a first cycle. Alone its cases take 0.1-0.3 s; with the
// other 21 files running they have been measured at 6.4-6.7 s, and bun's default
// 5 s deadline turns that into `2 tests failed` — a suite whose colour depends on
// how loaded the machine is. `bun test --timeout 30000` fixed it for whoever
// remembered to type it; the ruling is that a bare `bun test` must be green.
//
// bunfig has no `[test] timeout` key (bun 1.4.5 parses `timeout = 30000` and
// ignores it), so the deadline is set from a preloaded module. This file keeps
// that wiring from being deleted by accident: without it the two host cases go
// back to being false failures under load.

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { REPO } from './helpers.js';

const read = (name) => readFileSync(join(REPO, name), 'utf8');

describe('the repo, not the command line, sets the test deadline', () => {
  test('bunfig.toml preloads the setup file', () => {
    const bunfig = read('bunfig.toml');
    expect(bunfig).toContain('[test]');
    expect(bunfig).toContain('preload = ["./tests/setup.js"]');
    // the key that looks like it should work and silently does not
    expect(bunfig).not.toMatch(/^\s*timeout\s*=/m);
  });

  test('the preloaded file raises the deadline well above bun\'s 5 s', () => {
    const setup = read('tests/setup.js');
    const m = setup.match(/setDefaultTimeout\(\s*([0-9_]+)\s*\)/);
    expect(m).toBeTruthy();
    const ms = Number(m[1].replace(/_/g, ''));
    expect(ms).toBeGreaterThanOrEqual(20_000);
  });

  test('the package scripts do not paper over it with a flag', () => {
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.scripts.test).toBe('bun test');
    for (const [name, cmd] of Object.entries(pkg.scripts)) {
      expect(`${name}: ${cmd}`).not.toContain('--timeout');
    }
  });

  test('the host cases that needed the longer deadline are the ones named', () => {
    // the two names from the v0.4.2 review evidence, so this test fails loudly if
    // they are renamed away — the timeout config would then be guarding nothing
    const host = read('tests/host_runtime.test.js');
    expect(host).toContain('through the host: tz / pagination / burst arrive');
    expect(host).toContain('the sampler learns `liveByDefault`');
  });
});
