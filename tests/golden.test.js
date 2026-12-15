// The golden test: same snapshot in, same report out — Python vs JS.
//
// `golden/report-python.json` is *generated*, not written: `sh tools/golden.sh
// --update` exports one prototype commit (`git archive`), runs it in
// `python:3.12`, and records the report plus `golden/provenance.json` (the
// commit, the image, the snapshot's sha256, the report's sha256 and the four
// headline numbers). This test runs the JS estimator on the same snapshot and
// demands equality of every key, string, array order, integer *and* float.
//
// So the numbers below come from `provenance.json`, never from this file: when
// the prototype ships a correction, `PROTO_COMMIT=<sha> sh tools/golden.sh
// --update` moves the baseline and the JS side is not touched to make it fit.
// `MAGPIE_GOLDEN_RTOL` may loosen the float tolerance for a manual comparison,
// but the committed gate runs at 0: the port is bit-identical, not "close".

import { describe, expect, test } from 'bun:test';
import { estimate } from '../src/estimate.js';
import { mergeConfig } from '../src/config.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  loadGolden, loadProvenance, loadSnapshot, fixturePath, diffJson, headlines, REPO,
} from './helpers.js';

const RTOL = Number(process.env.MAGPIE_GOLDEN_RTOL || 0);

describe('golden report (python vs js, one snapshot)', () => {
  const provenance = loadProvenance();
  const golden = loadGolden();
  const report = estimate(loadSnapshot(), mergeConfig());

  test('every key, string, int and float matches the Python report', () => {
    const diffs = diffJson(golden, report, '$', [], RTOL, 25);
    if (diffs.length) {
      throw new Error(`golden mismatch (${diffs.length} shown):\n  ${diffs.join('\n  ')}`);
    }
    expect(diffs.length).toBe(0);
  });

  test('the baseline is the one the provenance names, byte for byte', () => {
    // A hand-edited golden report would pass a comparison against itself; this
    // makes the committed report prove it came from the recorded commit.
    const bytes = readFileSync(join(REPO, 'golden', 'report-python.json'));
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(provenance.report.sha256);
    expect(bytes.length).toBe(provenance.report.bytes);
    expect(golden.meta.tool_version).toBe(provenance.reference.version);
    expect(provenance.reference.version).toBe(provenance.report.tool_version);
    const snap = readFileSync(fixturePath());
    expect(createHash('sha256').update(snap).digest('hex')).toBe(provenance.snapshot.sha256);
  });

  test('the headline month quotas match the recorded baseline to the last digit', () => {
    // the numbers are a net under the deep comparison, recorded at generation
    // time — not typed into this file
    const expected = provenance.headline;
    expect(Object.keys(expected).sort()).toEqual(
      ['vendor-a/acc-1', 'vendor-b/acc-1', 'vendor-d/acc-1', 'vendor-d/acc-2'],
    );
    const got = headlines(report);
    for (const [pin, value] of Object.entries(expected)) {
      expect(got[pin]).toBe(value);
    }
    // and still the numbers this port was accepted with; a baseline move has to
    // say so in the provenance rather than quietly change the table
    expect(golden.monthly.filter((m) => m.status === 'ok').map((m) => m.pin).sort())
      .toEqual(Object.keys(got).sort());
  });

  test('the report is complete by its own evidence (reconciled by the feed)', () => {
    expect(report.meta.snapshot_complete).toBe(true);
    expect(report.meta.counts.rows).toBe(83082);
    expect(report.meta.counts.accounts).toBe(10);
    expect(report.meta.counts.accounts_estimable).toBe(4);
  });

  test('accounts without a percentage window carry a reason, never a number', () => {
    for (const m of report.monthly.filter((x) => x.status !== 'ok')) {
      expect(m.quota_month).toBeNull();
      expect(m.reasons.length).toBeGreaterThan(0);
      expect(m.reference_only).toBe(true);
    }
    const vendorE = report.monthly.filter((m) => m.pin.startsWith('vendor-e/'));
    expect(vendorE.length).toBe(4);
    for (const m of vendorE) expect(m.reasons).toContain('amount_window');
  });

  test('model monthly_share never exceeds the account quota (D-10/D-22)', () => {
    for (const m of report.models) {
      if (m.monthly_share === null) continue;
      expect(m.monthly_share).toBeLessThanOrEqual(m.account_monthly_quota);
    }
  });

  test('determinism: a second run on the same snapshot is identical', () => {
    const again = estimate(loadSnapshot(), mergeConfig());
    expect(JSON.stringify(again)).toBe(JSON.stringify(report));
  });
});
