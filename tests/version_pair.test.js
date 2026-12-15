// SPEC A-1 / ADR-0002 D-38 #4, D-39 #2: the version pair, from two places.
//
// The running product and the recorded baseline each have to answer "which
// versions are these two?" without a human consulting a changelog:
//
//   * `/health.tool_version` was `null` in 0.4.4 — a field that is always null
//     is a field that is missing, so the product could not name the reference
//     implementation it reproduces;
//   * `golden/provenance.json` named only the proto side, so the artifact could
//     not say which JS port produced the expected report.
//
// Two versions, deliberately different (0.4.5 / 0.4.3.1): the plugin's surface
// moved, the estimator and the reference implementation did not.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startPlugin } from '../src/plugin.js';
import { portIsFree } from '../src/port.js';
import { PROTO_VERSION, REPORT_SCHEMA, SPEC_COMMIT, VERSION } from '../src/version.js';
import { loadGolden, loadProvenance } from './helpers.js';

// two shapes, because the pair has two: the package is `x.y.z`, the proto patch
// carries a fourth number (`0.4.3.1`)
const SEMVER = /^\d+\.\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.]+)?$/;

function freePort(from) {
  for (let p = from; p < from + 40; p += 1) if (portIsFree(p)) return p;
  throw new Error('no free port in range');
}

let home;
let state;
let healthJson;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'magpie-quota-versions-'));
  // no gateway is dialled: nothing collects, the question is only what the
  // process says about itself
  state = await startPlugin({
    base: 'http://127.0.0.1:1/v1',
    dbDir: home,
    port: freePort(36500),
    autoCollect: false,
    log: () => {},
  });
  const res = await fetch(`http://127.0.0.1:${state.service.port}/health`);
  expect(res.status).toBe(200);
  healthJson = await res.json();
});

afterAll(() => {
  state?.stop?.();
  rmSync(home, { recursive: true, force: true });
});

describe('D-39 #2: `/health` carries both versions', () => {
  test('`tool_version` is no longer null, and it is the declared proto version', () => {
    expect(healthJson.tool_version).not.toBeNull();
    expect(healthJson.tool_version).toBe(PROTO_VERSION);
    expect(healthJson.tool_version).toMatch(SEMVER);
  });

  test('`version` is still this package — the two fields are not the same number', () => {
    expect(healthJson.version).toBe(VERSION);
    expect(healthJson.version).not.toBe(healthJson.tool_version);
  });

  test('the pair is what the report itself would claim', () => {
    // `/health` and the report must not disagree about which reference
    // implementation is being reproduced
    expect(loadGolden().meta.tool_version).toBe(healthJson.tool_version);
    expect(loadGolden().meta.report_schema).toBe(REPORT_SCHEMA);
  });
});

describe('D-39 #2: `golden/provenance.json` records both halves', () => {
  const provenance = loadProvenance();

  test('the reference side is the proto version', () => {
    expect(provenance.reference.version).toBe(PROTO_VERSION);
    expect(provenance.report.tool_version).toBe(PROTO_VERSION);
  });

  test('the plugin side names this repository, its version and its commit', () => {
    expect(provenance.plugin).toBeDefined();
    expect(provenance.plugin.repo).toContain('magpie-quota');
    expect(provenance.plugin.version).toMatch(SEMVER);
    expect(provenance.plugin.commit).toMatch(/^(?:[0-9a-f]{7,}(?:-dirty)?|public-export)$/);
  });

  test('spec_commit names the SPEC baseline the code claims (D-33)', () => {
    expect(SPEC_COMMIT).toMatch(/^(?:[0-9a-f]{7,40}|public-export)$/);
    expect(SPEC_COMMIT).toBe('public-export');
    // the pin lives beside plugin version/commit — the version ↔ SPEC pair
    // (D-33) must be readable from one block of the artifact.
    expect(provenance.plugin.spec_commit).toBe(SPEC_COMMIT);
    expect(provenance.plugin.version).toBe(VERSION);
  });

  test('the recorded plugin version is the one being released, not a stale note', () => {
    // bumping `VERSION` means re-recording the baseline (`sh tools/golden.sh
    // --update`): the numbers stay identical, only this block moves. A stale
    // value here would make the artifact's self-report wrong, which is the
    // whole point of D-38 #4.
    expect(provenance.plugin.version).toBe(VERSION);
  });
});
