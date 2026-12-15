// Evidence from a real database: the API answers and the panel, as files.
//
// This is the "show me" tool: it opens a store read-write (Bun's sqlite wants a
// writable file), starts the same service the plugin starts, asks it the six
// questions the page asks, and writes both the JSON answers and the rendered
// panel to `--out`. No gateway is contacted: everything comes from the database
// a previous `collect` filled.
//
//   bun tools/evidence.mjs --db out/live-db --out out

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { ReportCache, buildReport } from '../src/reportbuild.js';
import { QuotaService } from '../src/service.js';
import { renderReport } from '../src/render.js';
import { PROTO_VERSION, VERSION } from '../src/version.js';

function arg(name, dflt = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

const db = arg('db', 'out/live-db');
const out = arg('out', 'out');
mkdirSync(out, { recursive: true });

const store = new Store(db);
const cache = new ReportCache({ store, collector: null, maxAgeMs: 0 });
const service = new QuotaService({ store, collector: null, cache, port: 0, version: VERSION }).start();
const base = `http://127.0.0.1:${service.port}`;

const paths = ['/health', '/summary', '/accounts', '/models', '/intervals', '/report'];
const answers = {};
for (const p of paths) {
  const res = await fetch(base + p);
  const body = await res.json();
  answers[p] = { status: res.status, bytes: JSON.stringify(body).length, body };
  writeFileSync(join(out, `api${p.replace(/\//g, '-') || '-root'}.json`),
    `${JSON.stringify(body, null, 2)}\n`);
}

const page = await fetch(`${base}/`);
const html = await page.text();
writeFileSync(join(out, 'panel.served.html'), html);
for (const asset of ['/app.js', '/style.css', '/src/render.js', '/src/time.js', '/icon.svg']) {
  const r = await fetch(base + asset);
  answers[asset] = { status: r.status, type: r.headers.get('content-type') };
}

const report = buildReport(store, { collector: null });
writeFileSync(join(out, 'panel.rendered.html'),
  `<!doctype html><html lang="zh"><head><meta charset="utf-8">`
  + `<link rel="stylesheet" href="https://example.invalid/style.css"></head><body>`
  + renderReport(report) + '</body></html>');
writeFileSync(join(out, 'report.json'), `${JSON.stringify(report.report, null, 2)}\n`);

const s = answers['/summary'].body;
const table = s.accounts.map((a) => ({
  pin: a.pin,
  status: a.status,
  quota_month: a.quota_month,
  band: a.band,
  basis_window: a.basis_window,
  confidence: a.confidence,
  reasons: a.reasons,
}));
const evidence = {
  tool_version: PROTO_VERSION,
  database: store.path,
  rows: store.rowCount(),
  samples: store.sampleStats(),
  gateway: { origin: store.getMeta('gateway.base'), version: store.getMeta('gateway.version') },
  counts: s.counts,
  page: {
    path: `${base}/`,
    status: page.status,
    csp: page.headers.get('content-security-policy'),
    bytes: html.length,
    rendered_bytes: renderReport(report).length,
  },
  endpoints: Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, { status: v.status, bytes: v.bytes }])),
  monthly: table,
};

for (const f of ['panel.served.html', 'panel.rendered.html']) {
  const text = (await import('node:fs')).readFileSync(join(out, f), 'utf8');
  // v0.2.7: a card is `<details class="card acct">`, and the headline is the
  // three-column middle cell — the old `class="card"` / `class="value"` markers
  // would report "0 cards" for a panel that drew ten
  evidence[f] = {
    bytes: text.length,
    has_headline: /class="acct-value"/.test(text),
    cards: (text.match(/<details class="card acct"/g) || []).length,
  };
}
writeFileSync(join(out, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
service.stop();
store.close();
