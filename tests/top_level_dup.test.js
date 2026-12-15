// A-19 ⑮ (v0.9.3) — static guard against the 0.9.2 P0 white-screen.
//
// 0.9.2 shipped src/render.js with TWO top-level `export function
// renderCreditsSection`. Bun tolerates duplicate function declarations (last
// one wins), so `bun test` was green, but V8 rejects it as a SyntaxError and
// the real browser rendered a blank page. This test does NOT rely on runtime
// tolerance: it reads each source file as TEXT and asserts that no top-level
// export/function declaration name occurs twice. `tools/check-syntax.sh`
// (node --check, V8 module semantics) is the complementary runtime-parser gate.
//
// Estimator / schema / store.js / collect.js / golden numbers are untouched.

import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

function jsFiles(dir) {
  return readdirSync(join(REPO, dir))
    .filter((f) => f.endsWith('.js'))
    .map((f) => join(dir, f));
}

// Match top-level declarations only: no leading whitespace (a 0-indent line in
// these files is module scope). Covers `export function f`, `function f`,
// `export const/let/var x`, `class C`.
function topLevelNames(src) {
  const names = [];
  const patterns = [
    /^export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm,
    /^function\s+([A-Za-z_$][\w$]*)/gm,
    /^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/gm,
    /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)/gm,
    /^export\s+class\s+([A-Za-z_$][\w$]*)/gm,
    /^class\s+([A-Za-z_$][\w$]*)/gm,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(src)) !== null) names.push(m[1]);
  }
  return names;
}

function duplicates(names) {
  const seen = new Set();
  const dup = new Set();
  for (const n of names) {
    if (seen.has(n)) dup.add(n);
    seen.add(n);
  }
  return [...dup];
}

describe('A-19 ⑮: no duplicate top-level declaration (V8-white-screen guard)', () => {
  const files = [...jsFiles('src'), ...jsFiles('page')];

  test('at least the expected source files are scanned', () => {
    expect(files.length).toBeGreaterThan(10);
    expect(files).toContain(join('src', 'render.js'));
    expect(files).toContain(join('page', 'ui.js'));
  });

  test('every .js has zero duplicate top-level names', () => {
    const offenders = [];
    for (const f of files) {
      const src = readFileSync(join(REPO, f), 'utf8');
      const dup = duplicates(topLevelNames(src));
      if (dup.length) offenders.push(`${f}: ${dup.join(', ')}`);
    }
    expect(offenders).toEqual([]);
  });

  test('renderCreditsSection is declared exactly once in render.js', () => {
    const src = readFileSync(join(REPO, 'src', 'render.js'), 'utf8');
    const hits = src.match(/^export function renderCreditsSection\s*\(/gm) || [];
    expect(hits.length).toBe(1);
    // and the old 0.9.1 copy's title is gone for good
    expect(src).not.toContain('更多技术细节（技术审计）');
  });

  test('negative control: the detector actually flags a duplicate', () => {
    const fake = 'export function f() {}\nexport function f() {}\n';
    expect(duplicates(topLevelNames(fake))).toContain('f');
  });
});
