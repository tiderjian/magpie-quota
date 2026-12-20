#!/usr/bin/env bun
// A-28 / D-73: repeatable cleanup for one account's aliases.
//
//   node tools/reset-alias.mjs <home-or-quota.db> <alias> [alias...]
//
// Deletes every row of the named aliases from the four data tables
// (`usage_rows`, `quota_samples`, `credit_samples`, `quota_cards`), keeps the
// `account_aliases` mapping (the account keeps its number when recollected),
// touches no other alias, and appends one `alias_reset` event (aliases and
// counts only - never a raw pin). Safe to run twice: the second run removes 0.
//
// Node only hosts the file: `bun:sqlite` is Bun's, so under node the script
// re-execs bun (BUN env, /root/.bun/bin/bun, ~/.bun/bin/bun, or PATH).

if (typeof globalThis.Bun === 'undefined') {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const { homedir } = await import('node:os');
  const { join } = await import('node:path');
  const self = fileURLToPath(import.meta.url);
  const candidates = [
    process.env.BUN,
    '/root/.bun/bin/bun',
    join(homedir(), '.bun', 'bin', 'bun'),
    'bun',
  ].filter(Boolean);
  for (const bin of candidates) {
    const r = spawnSync(bin, [self, ...process.argv.slice(2)], { stdio: 'inherit' });
    if (!r.error) process.exit(r.status === null ? 1 : r.status);
  }
  process.stderr.write('reset-alias: bun not found (set BUN=/path/to/bun)\n');
  process.exit(2);
}

const { existsSync, statSync } = await import('node:fs');
const { basename, dirname, join, resolve } = await import('node:path');
const { Store, appendEventRecord } = await import('../src/store.js');
const { fmtTs } = await import('../src/time.js');

function fail(msg, code = 2) {
  process.stderr.write(`reset-alias: ${msg}\n`);
  process.exit(code);
}

const args = process.argv.slice(2);
if (args.length < 2) {
  fail('usage: node tools/reset-alias.mjs <home-dir|quota.db> <alias> [alias...]');
}
const given = resolve(args[0]);
const aliases = [...new Set(args.slice(1).map((a) => String(a).trim()).filter(Boolean))];
if (!aliases.length) fail('no alias given');

if (!existsSync(given)) fail(`database or home not found: ${given}`);
let home;
let dbPath;
if (statSync(given).isDirectory()) {
  home = given;
  dbPath = join(home, 'quota.db');
} else {
  home = dirname(given);
  dbPath = given;
  if (basename(dbPath) !== 'quota.db') {
    fail(`expected <home-dir> or <home-dir>/quota.db, got ${dbPath}`);
  }
}
if (!existsSync(dbPath)) fail(`database not found: ${dbPath}`);

const store = new Store(home);
let out;
try {
  out = store.resetAliases(aliases);
} finally {
  store.close();
}
const rec = {
  t: fmtTs(Date.now() * 1000),
  event: 'alias_reset',
  aliases,
  removed: out.removed,
  removed_by_table: {
    usage_rows: out.usage_rows,
    quota_samples: out.quota_samples,
    credit_samples: out.credit_samples,
    quota_cards: out.quota_cards,
  },
  by_alias: out.by_alias,
};
appendEventRecord(home, rec);
process.stdout.write(`${JSON.stringify({
  aliases,
  removed: out.removed,
  usage_rows: out.usage_rows,
  quota_samples: out.quota_samples,
  credit_samples: out.credit_samples,
  quota_cards: out.quota_cards,
  by_alias: out.by_alias,
}, null, 2)}\n`);
