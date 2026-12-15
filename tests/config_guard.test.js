// D-28 / D-37 #2: a config key that nothing reads is a lie with a default.
//
// The first time this defect appeared (D-28) three switches were declared, dumped
// into `meta.config`, documented — and read by nothing, so "on" and "off" were
// the same run. The ruling is the same as for arguments: a key is **read by code**
// or it does not exist. There is no third state called "declared for the report".
//
// The check is mechanical: the key names come from the two frozen objects by
// reflection; the source is scanned with comments and string literals blanked
// out; and a key counts as read only when it is *accessed as a property*
// (`cfg.pagination`, `u.first_run_max_pages`, `cfg['window_per_month']`). A bare
// mention is not a read — D-28's keys appeared in the report blob and in prose,
// which is exactly the shape this must not accept.
//
// One exemption list remains, with reasons, and a stale entry in it is a failure
// too: when a key starts being read the exemption has to go, or the next dead key
// hides behind it.

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { DEFAULT_CONFIG, RUNTIME_DEFAULTS } from '../src/config.js';
import { REPO } from './helpers.js';

const SRC = join(REPO, 'src');
const FILES = ['caveats.js', 'collect.js', 'commands.js', 'config.js', 'estimate.js',
  'fetch.js', 'freshness.js', 'humanize.js', 'intervals.js', 'plugin.js', 'port.js',
  'render.js',
  'report.js', 'reportbuild.js', 'runtime.js', 'sampler.js', 'service.js',
  'snapshot.js', 'store.js', 'time.js', 'unavailable.js', 'version.js',
  'cli.mjs', 'host.mjs'];

/**
 * Source with comments and string literals blanked out.
 *
 * A character scanner, not a chain of regexes: this repository has strings like
 * `'/magpie/*'`, and a regex that strips `/* … *\/` as a comment eats the code
 * after it (measured: 8 KB of `collect.js` vanished, hiding a real reader and
 * failing a key that is in fact read). A scanner cannot make that mistake.
 */
function blankLiterals(src) {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && n === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      i += 1;
      while (i < src.length) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      out += ' "" ';
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

function corpus() {
  return FILES.map((name) => blankLiterals(readFileSync(join(SRC, name), 'utf8'))).join('\n');
}

/**
 * Declared but read by no code, with the reason each one is allowed to stay.
 *
 * Empty is the goal: an entry here is a recognised debt, not a permission slip.
 * A key that is only *reported* (`meta.config`) belongs to the ADR, not to this
 * map — the report is not a consumer.
 */
const EXEMPT = Object.freeze({
  // (none at v0.4.4: `instance_band_min_instances` was the last one, and the
  // estimator reads it now — see intervals.js and mqproto/intervals.py)
});

/** A key counts as read when it is accessed as a property, and not otherwise. */
function reader(name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\.\\s*${escaped}\\b|\\[\\s*["']${escaped}["']\\s*\\]`);
}

function unread(names, text) {
  return names.filter((name) => !EXEMPT[name] && !reader(name).test(text));
}

function staleExemptions(names, text) {
  return Object.keys(EXEMPT).filter((name) => !names.includes(name) || reader(name).test(text));
}

describe('D-28 / D-37 #2: every declared config key is read by code', () => {
  const text = corpus();
  const estimator = Object.keys(DEFAULT_CONFIG);
  const groups = Object.entries(RUNTIME_DEFAULTS).map(([group, values]) => (
    [group, Object.keys(values)]
  ));

  test('the estimator config: no key is declared and never read', () => {
    const dead = unread(estimator, text);
    if (dead.length) {
      throw new Error(`\n  declared in DEFAULT_CONFIG, read by no code: ${dead.join(', ')}\n`
        + '  a key with a default and no reader is a switch that is on and off at the same\n'
        + '  time (D-28); either read it where it decides behaviour, or delete it — and if it\n'
        + '  is genuinely report-only, say why in EXEMPT above.\n');
    }
    expect(dead).toEqual([]);
  });

  test('the runtime defaults: no key is declared and never read', () => {
    for (const [group, names] of groups) {
      const dead = unread(names, text);
      if (dead.length) {
        throw new Error(`\n  declared in RUNTIME_DEFAULTS.${group}, read by no code: `
          + `${dead.join(', ')}\n`);
      }
      expect(dead).toEqual([]);
    }
  });

  test('the exemptions are still needed (a stale one hides the next dead key)', () => {
    const names = [...estimator, ...groups.flatMap(([, ks]) => ks)];
    expect(staleExemptions(names, text)).toEqual([]);
  });

  test('reflection and the scanner both see real keys (not vacuously green)', () => {
    // `pagination` is the key with a second life: `meta.config` records it and
    // `RUNTIME_DEFAULTS.usage.pagination` is what the collector obeys. Two list
    // entries are not a reader; `runtime.js` (`u.pagination`) is.
    expect(estimator).toContain('pagination');
    expect(estimator.length).toBeGreaterThan(30);
    // v0.4.6 adds `freshness` (D-42 #4): two thresholds, both read by
    // `freshness.js` — a group the scanner has to see, not a comment
    expect(groups.map(([g]) => g)).toEqual(['quota', 'usage', 'freshness']);
    expect(reader('pagination').test(text)).toBe(true);
    // the declaration itself does not count, and neither does prose about it
    expect(reader('not_a_declared_key_anywhere').test(text)).toBe(false);
    // blanking literals cannot hide a property access on the same line
    expect(blankLiterals("const a = '/magpie/*'; const b = cfg.f_floor;"))
      .toContain('cfg.f_floor');
    expect(blankLiterals('const a = 1; // cfg.f_floor\nconst b = 2;')).not.toContain('f_floor');
  });
});
