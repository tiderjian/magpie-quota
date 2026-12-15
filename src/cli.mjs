#!/usr/bin/env bun
// Standalone entry point: `estimate` (pure, for the golden comparison) and,
// later, `collect` / `serve` / `sample`.
//
// Runs on Bun, which is what magpie's plugin host runs too. Nothing here needs
// the plugin host: `bun src/cli.mjs estimate --snapshot <file>` is the same
// estimator the page reads, on a file.

import { readFileSync } from 'node:fs';
import { mergeConfig } from './config.js';
import { applyEpochGate, dataSinceText, filterSnapshot, parseDataSince } from './epoch.js';
import { estimate } from './estimate.js';
import { toJson, toText } from './report.js';
import { CliArgumentError, switchOf } from './flags.js';

function usage(code = 0) {
  const text = `magpie-quota — read-only subscription quota estimator (ADR-0002)

  bun src/cli.mjs estimate --snapshot <snapshot.json> [--json] [--out-dir DIR]
                          [--tokens io|total] [--set key=value ...]
                          [--data-since <ISO-8601 UTC>]
  bun src/cli.mjs collect  [--base URL] [--db DIR] [--data-since ...]  (see collect.js)
  bun src/cli.mjs serve    [--base URL] [--port N] [--data-since ...]  (see service.js)

No command spends tokens, writes to magpie, or needs a key on loopback.
`;
  const stream = code === 0 ? process.stdout : process.stderr;
  stream.write(text);
  process.exit(code);
}

function argList(argv) {
  const out = { _: [], set: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const key = (eq >= 0 ? a.slice(2, eq) : a.slice(2)).replace(/-([a-z])/g, (m, c) => c.toUpperCase());
    if (eq >= 0) {
      if (key === 'set') out.set.push(a.slice(eq + 1));
      else out[key] = a.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      if (key === 'set') out.set.push(next);
      else out[key] = next;
      i += 1;
    } else {
      out[key] = true;
    }
  }
  return out;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = argList(rest);
  if (!cmd || cmd === 'help' || cmd === '--help') usage(0);

  if (cmd === 'estimate') {
    // D-39 #1: `--json` is a switch here too. `estimate --json 5` used to print
    // JSON and swallow the `5`; now the value is refused by name.
    const asJson = switchOf('estimate', 'json', args.json);
    if (!args.snapshot) usage(2);
    let snap;
    try {
      snap = JSON.parse(readFileSync(String(args.snapshot), 'utf8'));
    } catch (e) {
      process.stderr.write(`cannot read snapshot ${args.snapshot}: ${e.message}\n`);
      process.exit(2);
    }
    if (!snap || !snap.schema) {
      process.stderr.write(`snapshot ${args.snapshot} has no schema field; not a mqproto snapshot\n`);
      process.exit(2);
    }
    const overrides = {};
    if (args.tokens) overrides.tokens_basis = args.tokens === 'io' ? 'tokens_io' : 'tokens_total';
    for (const item of args.set) {
      const eq = item.indexOf('=');
      if (eq < 0) {
        process.stderr.write(`--set expects key=value, got ${item}\n`);
        process.exit(3);
      }
      const k = item.slice(0, eq);
      const raw = item.slice(eq + 1);
      try {
        overrides[k] = JSON.parse(raw);
      } catch {
        overrides[k] = raw;
      }
    }
    const report = estimateSnap(snap, overrides, args.dataSince);
    if (args.outDir) {
      const { mkdirSync, writeFileSync } = await import('node:fs');
      const { resolve, join } = await import('node:path');
      const out = resolve(String(args.outDir));
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, 'report.json'), toJson(report), { mode: 0o644 });
      writeFileSync(join(out, 'report.txt'), toText(report), { mode: 0o644 });
    }
    process.stdout.write(asJson ? toJson(report) : toText(report));
    return;
  }

  if (cmd === 'collect' || cmd === 'serve' || cmd === 'sample') {
    const mod = await import('./commands.js');
    const code = await mod.runCommand(cmd, args);
    process.exit(code);
  }

  process.stderr.write(`unknown command: ${cmd}\n`);
  usage(3);
}

/**
 * One snapshot in, one report out — with the data epoch applied when asked.
 *
 * SPEC A-11: the filter and the readiness gate belong to *every* path that
 * estimates, including this one, or `cli estimate` would be a way to read a
 * number the service refuses to show. What this path does **not** do is attach
 * the `epoch` block or move `meta.report_schema` to `/5`: this is the reference
 * reproduction of the Python report for one snapshot (SPEC B-7, `rtol 0`), and a
 * block the reference cannot produce would make that comparison meaningless.
 * The service's `/report` is where the epoch block lives, because it is the only
 * place that knows the store's epoch and the current clock.
 *
 * `--data-since` absent means the built-in epoch (D-49 #2). That is why
 * `tools/golden.sh` passes an early start explicitly: the committed fixture is
 * pre-epoch data, and the harness wants the *estimator* compared, not the era.
 */
function estimateSnap(snap, overrides, dataSinceArg) {
  const cfg = mergeConfig(overrides);
  let startUs = null;
  try {
    startUs = dataSinceArg === undefined || dataSinceArg === null
      ? null : parseDataSince(dataSinceArg, { where: 'estimate: --data-since' });
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exit(3);
  }
  if (startUs === null) return estimate(snap, cfg);
  const { snapshot, audit } = filterSnapshot(snap, { startUs, annotate: false });
  const report = estimate(snapshot, cfg);
  // `blocks: false`: no `epoch` field and no `counts.accounts_accumulating` — the
  // reference report has neither, and this command's output is compared with it
  // key-for-key (`tools/golden.sh`). The withholding below the gate still
  // applies; the numbers and statuses are what the operator reads.
  const gate = applyEpochGate(report, {
    startUs, cardsDropped: audit.cards_dropped || [], blocks: false, nowUs: Date.now() * 1000,
  });
  process.stderr.write(`[quota] data epoch ${dataSinceText(startUs)}: `
    + `rows ${audit.rows_before}->${audit.rows_after}, points ${audit.points_before}->`
    + `${audit.points_after}, ${gate.accumulating} account(s) accumulating `
    + '(the reference report shape has no epoch block; the service /report carries it)\n');
  return report;
}

main().catch((e) => {
  // a diagnosed failure (a busy port) already printed the sentence with the fix
  // in it; a stack trace on top of that is noise where a person is reading
  // (the message carries the sentence; nothing here printed it yet)
  if (e instanceof CliArgumentError) {
    process.stderr.write(`${e.message}\n`);
    process.exit(3);
  }
  if (e && e.diagnosed) process.exit(2);
  process.stderr.write(`${e && e.stack ? e.stack : e}\n`);
  process.exit(2);
});
