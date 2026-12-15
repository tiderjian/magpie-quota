// The three card states v0.2.8 is about, one card per page, from real reports.
//
//   bun tools/states.mjs --report out/report-live.json --reset out/report-reset.json
//
// `--reset` is a report produced from the committed snapshot with one real
// 7-day window rotated (resets_at one period out, used → 0): the account the
// release exists for. `--report` is the ordinary report.
//
// Output (in `--out`, default out/preview):
//   state-a-previous-<version>.html   no number now, previous instance exists
//   state-b-no-previous-<version>.html no number now, and nothing older either
//   state-c-estimable-<version>.html   a number now (so no gray line: no double number)
//
// Each page is one file with the real stylesheet and the real markup from
// `renderAccountCard()`, so a screenshot of it is a screenshot of the panel.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderAccountCard } from '../src/render.js';
import { previousInstanceOf } from '../src/humanize.js';
import { caveatList } from '../src/caveats.js';
import { VERSION } from '../src/version.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');

function arg(name, dflt = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

function load(path) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  return raw.report || raw;
}

const reportPath = arg('report', join(REPO, 'out', 'report-live.json'));
const resetPath = arg('reset', join(REPO, 'out', 'report-reset.json'));
const outDir = arg('out', join(REPO, 'out', 'preview'));
const tz = Number(arg('tz', '480'));
const nowMs = Number(arg('now', '0')) || Date.now();

const options = { tzOffsetMinutes: tz, nowMs };
const live = load(reportPath);
const reset = load(resetPath);
const css = readFileSync(join(REPO, 'page', 'style.css'), 'utf8');
const caveats = caveatList();
const caveatFor = (pin) => caveats.find((c) => c.pin === pin) || null;

const byPin = (report, pin) => (report.monthly || []).find((m) => m.pin === pin);
const windowsOf = (report, pin) => (report.windows || []).filter((w) => w.pin === pin);
const accountOf = (report, pin) => (report.accounts || []).find((a) => a.pin === pin) || {};

const rolled = (reset.monthly || []).find(
  (m) => m.status !== 'ok' && previousInstanceOf(m) !== null,
);
if (!rolled) throw new Error(`no rolled-over account in ${resetPath}: nothing to screenshot`);
const noPrevious = (reset.monthly || []).find(
  (m) => m.status !== 'ok' && previousInstanceOf(m) === null && m.pin !== rolled.pin
    && windowsOf(reset, m.pin).length > 0,
) || (reset.monthly || []).find((m) => m.status !== 'ok' && previousInstanceOf(m) === null);
const estimable = (live.monthly || [])
  .filter((m) => m.status === 'ok')
  .sort((a, b) => (Number(a.reference_only) - Number(b.reference_only))
    || String(a.pin).localeCompare(String(b.pin)))[0];
if (!noPrevious || !estimable) throw new Error('the reports do not hold the three states');

function page({ title, label, monthly, report }) {
  const card = renderAccountCard(
    monthly, windowsOf(report, monthly.pin), (report.models || []).filter((m) => m.pin === monthly.pin),
    accountOf(report, monthly.pin), caveatFor(monthly.pin), options,
  );
  return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
${css}
.demo-label { max-width: 62rem; margin: 18px auto 10px; font-size: 13px; color: #5b6474; }
.demo-label b { color: #1d2330; }
</style>
</head>
<body>
<main class="app">
  <header class="topline"><h1 class="topline-text">${label}</h1></header>
  <p class="demo-label"><b>${title}</b> · 真实报告里的一张卡，原样渲染（${VERSION}）</p>
  <div class="cards">${card}</div>
</main>
</body>
</html>
`;
}

mkdirSync(outDir, { recursive: true });
const files = [
  ['state-a-previous', `不可估，但上一期有数：${rolled.pin}`, rolled, reset],
  ['state-b-no-previous', `不可估，且没有上一期：${noPrevious.pin}`, noPrevious, reset],
  ['state-c-estimable', `可估（有本期数字，所以没有灰字）：${estimable.pin}`, estimable, live],
].map(([slug, label, monthly, report]) => {
  const file = join(outDir, `${slug}-${VERSION}.html`);
  writeFileSync(file, page({ title: label, label, monthly, report }));
  return file;
});

process.stdout.write(`${files.join('\n')}\n`);
