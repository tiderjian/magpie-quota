// F-1 / F-2 (v0.5.4): the numbers and the sentence must be about the same thing.
//
// On the real host (<gateway-host>, 0.5.3, 2026-12-07 14:22 +08:00) the panel's
// first line said, in one breath:
//
//   「5 个账号，都还不能估 · 纪元 12月7日 09:42（4.7 小时前）开始，合计已累计 5.5 点 / 每账号需 3 点」
//
// The 5.53 points came from `vendor-a/acc-1` — the account with no month window,
// the one whose own card says 「不可估」. `epoch.ready` was `true` while
// `counts.accounts_estimable` was `0`: the aggregate promised a number no
// account could produce. F-1 is the ruling that the meter only stands for
// accounts that can *structurally* hold a month number, and that `ready` means
// "at least one of them has one".
//
// F-2 is the same class of bug in the offline preview: the header read
// `collected_at` / `counts.rows` / `counts.accounts` from one place only, so a
// `/summary`-shaped body previewed as 「采样时刻 —，? 行，0 个账号」. A missing
// fact now says 未知; `?` and a fabricated 0 are gone.
//
// Fixture: `tests/fixtures/report-host-0.5.3.json` — the real report's shape and
// the measured numbers (provenance inside the file), not a byte copy of the host
// body. The tests replay the gate on it and read what the panel would print.

import { describe, expect, test, afterAll } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { applyEpochGate } from '../src/epoch.js';
import { epochLineText, epochProgressText } from '../src/humanize.js';
import { renderReport } from '../src/render.js';
import { parseTs } from '../src/time.js';
import { VERSION } from '../src/version.js';
import { kpiText, REPO } from './helpers.js';

const FIXTURE = join(REPO, 'tests', 'fixtures', 'report-host-0.5.3.json');
const loaded = JSON.parse(readFileSync(FIXTURE, 'utf8'));
const NOW = Date.parse('2026-12-07T06:22:11Z');
const START_US = parseTs(loaded.report.epoch.start);
const OPS = { tzOffsetMinutes: 480, nowMs: NOW };

const tmps = [];
afterAll(() => {
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tmpDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmps.push(dir);
  return dir;
}

/** A fresh copy of the real report body, as 0.5.3 served it. */
function hostReport() {
  return JSON.parse(JSON.stringify(loaded.report));
}

/** The report as the fixed gate would publish it. */
function gatedReport(mutate = null) {
  const report = hostReport();
  if (mutate) mutate(report);
  applyEpochGate(report, { startUs: START_US, nowUs: NOW * 1000 });
  return report;
}

const entryOf = (report, pin) => report.monthly.find((m) => m.pin === pin);

/** First screen, as text: A-22's three-cell KPI strip (was one banner line). */
function firstLine(html) {
  const text = kpiText(html);
  expect(text).not.toBe('');
  return text;
}

describe('F-1: the epoch meter only stands for accounts that can hold a month number', () => {
  test('the fixture reproduces the host state that produced the contradiction', () => {
    // the input is the report 0.5.3 really served: one cleared pair from an
    // account with no month window, four accounts with nothing, and an aggregate
    // that called itself ready
    const report = hostReport();
    expect(report.meta.counts.accounts_estimable).toBe(0);
    expect(report.meta.counts.accounts_accumulating).toBe(4);
    expect(report.epoch).toMatchObject({ intervals: 28, points: 5.53, accounts_ready: 1, ready: true });
    expect(entryOf(report, 'vendor-a/acc-1').status).toBe('not_estimable');
    expect(entryOf(report, 'vendor-a/acc-1').epoch).toMatchObject({ intervals: 28, points: 5.53, ready: true });
    // D-59: the banner no longer prints the epoch's 「已累计 5.5 点」 /
    // 「都还不能估」 mechanism — it says only how many accounts publish a
    // number. Neither account has one here, so 出数 0, with no contradiction.
    const line = firstLine(renderReport({ report, caveats: [] }, OPS));
    expect(line).toContain('出数账号 0');
    expect(line).not.toContain('都还不能估');
    expect(line).not.toContain('已累计');
  });

  test('after the gate the aggregate counts only the eligible accounts', () => {
    const report = gatedReport();
    const vendorA = entryOf(report, 'vendor-a/acc-1');
    // the refusal is not softened and its own reading is still inspectable —
    // it just does not speak for the meter any more
    expect(vendorA.status).toBe('not_estimable');
    expect(vendorA.reasons).toContain('primary_window_unusable');
    expect(vendorA.quota_month).toBeNull();
    expect(vendorA.epoch).toMatchObject({ intervals: 28, points: 5.53, ready: false });
    expect(report.epoch).toMatchObject({
      intervals: 0,
      points: 0,
      sum_tokens: 0,
      accounts: 4,
      accounts_accumulating: 4,
      accounts_refused: 1,
      accounts_ready: 0,
      ready: false,
    });
    // the two counts are one fact: this is the assertion the host violated
    expect(report.epoch.accounts_ready).toBe(report.meta.counts.accounts_estimable);
    expect(report.meta.counts.accounts_estimable).toBe(0);
    expect(report.meta.counts.accounts_accumulating).toBe(4);
    // every card of the report is accounted for: 4 in the meter + 1 refused
    expect(report.epoch.accounts + report.epoch.accounts_refused).toBe(report.monthly.length);
    // and no accountable card claims to have cleared the gate while holding no
    // number: `epoch.ready` on a card implies a number
    for (const m of report.monthly) {
      if (m.epoch.ready) expect(m.status).toBe('ok');
    }
  });

  test('the banner says the same thing the cards say (D-59: conclusions only)', () => {
    const report = gatedReport();
    const line = firstLine(renderReport({ report, caveats: [] }, OPS));
    // no account holds a number, so the banner says so plainly — and never
    // falls back to the old 「都还不能估」 / 「已累计 5.5 点」 wording
    expect(line).toContain('出数账号 0');
    expect(line).not.toContain('都还不能估');
    expect(line).not.toContain('已累计');
    expect(line).not.toContain('5.5');
    // the epoch's own progress is still computed by its helper (shown in the
    // ⓘ fold), not lost — only moved off the first screen
    const epoch = epochLineText(report.epoch, OPS);
    expect(epoch).toContain('已累计 0 点');
    expect(epoch).toContain('（4 个账号在积累）');
  });

  test('any structural refusal keeps an account out of the meter, not just this one', () => {
    // the rule is read off the same set the estimator uses (`NEVER_ACCUMULATES`),
    // so it must not be tuned to `amount_window` or to vendor-a
    for (const code of ['amount_window', 'no_quota_card', 'sliding_window', 'window_failed',
      'reading_unknown', 'instance_inconsistent', 'snapshot_incomplete', 'start_stale']) {
      const report = gatedReport((r) => {
        const vendorA = r.monthly.find((m) => m.pin === 'vendor-a/acc-1');
        vendorA.reasons = [code, 'primary_window_unusable'];
      });
      expect(report.epoch.intervals, code).toBe(0);
      expect(report.epoch.points, code).toBe(0);
      expect(report.epoch.accounts, code).toBe(4);
      expect(report.epoch.accounts_refused, code).toBe(1);
      expect(report.epoch.ready, code).toBe(false);
      expect(entryOf(report, 'vendor-a/acc-1').status, code).toBe('not_estimable');
    }
  });

  test('the meter still works for an account that can produce a number', () => {
    // the guard must not turn every young era into a permanent 0/3: an eligible
    // account's pair still moves the meter, and reaching 3/3 with a number
    // turns `ready` on
    const moving = gatedReport((r) => {
      const acc = r.monthly.find((m) => m.pin === 'vendor-d/acc-1');
      acc.interval = { ...acc.interval, n: 6, sum_delta: 0.034, sum_tokens: 12_000_000 };
      acc.status = 'accumulating';
    });
    expect(moving.epoch).toMatchObject({ intervals: 6, points: 3.4, ready: false });
    // the meter still computes progress (in its helper / ⓘ fold); D-59 only
    // moved it off the banner, it did not delete the calculation
    expect(epochLineText(moving.epoch, OPS)).toContain('已累计 3.4 点');

    const estimated = gatedReport((r) => {
      const acc = r.monthly.find((m) => m.pin === 'vendor-d/acc-1');
      acc.interval = { ...acc.interval, n: 12, sum_delta: 0.052, sum_tokens: 20_000_000 };
      acc.status = 'ok';
      acc.quota_month = 384_615_384;
      acc.quota_month_low = 370_000_000;
      acc.quota_month_high = 400_000_000;
      acc.reasons = [];
      acc.reference_only = false;
      acc.confidence = 'direct';
      acc.basis_window = 'Month';
    });
    expect(estimated.epoch).toMatchObject({ intervals: 12, points: 5.2, accounts_ready: 1, ready: true });
    expect(estimated.epoch.accounts_ready).toBe(estimated.meta.counts.accounts_estimable);
    expect(entryOf(estimated, 'vendor-d/acc-1').status).toBe('ok');
    expect(entryOf(estimated, 'vendor-d/acc-1').quota_month).toBe(384_615_384);
  });

  test('a refused account is counted exactly once, in `accounts_refused`', () => {
    const report = gatedReport((r) => {
      // two refused accounts: the meter shrinks, the accounting still closes
      const other = r.monthly.find((m) => m.pin === 'vendor-e/acc-3');
      other.reasons = ['no_quota_card'];
    });
    expect(report.epoch.accounts).toBe(3);
    expect(report.epoch.accounts_refused).toBe(2);
    expect(report.epoch.accounts_accumulating).toBe(3);
    expect(report.epoch.accounts + report.epoch.accounts_refused).toBe(5);
    expect(report.meta.counts.accounts_estimable).toBe(0);
  });

  test('a meter nobody can move says so, instead of printing 0 / 3', () => {
    // every card structurally refused: 「已累计 0 点 / 需 3 点」 would promise
    // progress no account can make — the same defect family as F-1
    const report = gatedReport((r) => {
      for (const m of r.monthly) m.reasons = ['no_quota_card'];
    });
    expect(report.epoch.accounts).toBe(0);
    expect(report.epoch.accounts_refused).toBe(5);
    expect(report.epoch.accounts_ready).toBe(0);
    // the banner says 出数 0 plainly; the epoch helper still names the state,
    // but neither wording belongs on the D-59 first screen any more
    const line = firstLine(renderReport({ report, caveats: [] }, OPS));
    expect(line).toContain('出数账号 0');
    expect(line).not.toContain('已累计');
    expect(epochLineText(report.epoch, OPS)).toContain('5 个账号都出不了月额度');
  });

  test('the sentence helpers say it in one line, whole points without a .0', () => {
    const line = epochLineText({
      start: '2026-12-07T01:42:21Z', age_seconds: 16920, points: 0, accounts_accumulating: 4,
    }, OPS);
    expect(line).toContain('已累计 0 点');
    expect(line).not.toContain('需 3 点');
    expect(line).toContain('（4 个账号在积累）');
    expect(line).not.toContain('合计');
    expect(line).not.toContain('0.0');
    expect(epochProgressText({ points: 5.53 })).toBe('已累计 5.5 点（1 个有效区间、占用>0 即出数）');
    expect(epochProgressText({ points: 3 })).toBe('已累计 3 点（1 个有效区间、占用>0 即出数）');
    // an account-side (single) meter keeps the same wording; the aggregate tail
    // is simply absent when nobody is waiting
    expect(epochLineText({ start: '2026-12-07T01:42:21Z', age_seconds: 60, points: 3 },
      OPS)).not.toContain('在积累');
  });
});

// --- F-2: the offline preview's header ---------------------------------------

/** Run the real tool, then read the header line out of the file it wrote. */
async function previewNote(body, extra = []) {
  const dir = tmpDir('magpie-quota-preview-');
  const reportPath = join(dir, 'input.json');
  writeFileSync(reportPath, JSON.stringify(body));
  const outDir = join(dir, 'out');
  const proc = Bun.spawn([process.execPath, 'tools/preview.mjs', '--report', reportPath,
    '--out', outDir, '--now', String(NOW), ...extra], {
    cwd: REPO, stdout: 'pipe', stderr: 'pipe',
  });
  const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  expect(err).toBe('');
  expect(code).toBe(0);
  const panel = join(outDir, `panel-${VERSION}.html`);
  expect(existsSync(panel)).toBe(true);
  const html = readFileSync(panel, 'utf8');
  const m = /<div class="preview-note">([\s\S]*?)<\/div>/.exec(html);
  expect(m).not.toBeNull();
  return m[1];
}

describe('F-2: the preview header reads the facts where they are', () => {
  test('a /report body: real numbers in the header', async () => {
    const note = await previewNote(loaded);
    expect(note).toContain('采样时刻 2026-12-07T06:22:11.481022Z');
    expect(note).toContain('8812 行');
    expect(note).toContain('5 个账号');
  });

  test('a /summary-shaped body: the same numbers, not 「—」 and 「?」', async () => {
    // this is the shape that previewed as 「采样时刻 —，? 行，0 个账号」: counts and
    // collected_at at the top level, the way /summary returns them
    const summary = {
      collected_at: loaded.report.meta.collected_at,
      counts: loaded.report.meta.counts,
      accounts: loaded.report.monthly.map((m) => ({ pin: m.pin, status: m.status })),
      epoch: loaded.report.epoch,
    };
    const note = await previewNote(summary);
    expect(note).toContain('采样时刻 2026-12-07T06:22:11.481022Z');
    expect(note).toContain('8812 行');
    expect(note).toContain('5 个账号');
    expect(note).not.toContain('?');
    expect(note).not.toContain('—');
  });

  test('a body with no counts at all says 未知, never 「?」 or a zero', async () => {
    const note = await previewNote({ accounts: [] });
    expect(note).toContain('采样时刻 未知');
    expect(note).toContain('行数未知');
    expect(note).toContain('账号数未知');
    expect(note).not.toContain('?');
  });
});
