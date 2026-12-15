// Test helpers: where the fixture is, and a strict deep comparison.
//
// The fixture is the prototype repository's committed snapshot, by content hash
// (c2df31d3e86d009511f784e0a9cd4327c4b5d76781c74bbf89088693dcc6a0a5). It is not
// copied into this repository (23 MB of real usage), so a run needs either the
// sibling `proto/` checkout or `MAGPIE_FIXTURE=<path>`.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const FIXTURE_SHA256 = 'c2df31d3e86d009511f784e0a9cd4327c4b5d76781c74bbf89088693dcc6a0a5';

export function fixturePath() {
  const candidates = [
    process.env.MAGPIE_FIXTURE,
    join(REPO, 'fixture', 'snapshot.json'),
  ].filter(Boolean);
  for (const p of candidates) if (existsSync(p)) return p;
  throw new Error(`fixture not found; tried ${candidates.join(', ')} — set MAGPIE_FIXTURE`);
}

export function loadSnapshot() {
  return JSON.parse(readFileSync(fixturePath(), 'utf8'));
}

export function loadGolden() {
  return JSON.parse(readFileSync(join(REPO, 'golden', 'report-python.json'), 'utf8'));
}

/**
 * What the committed baseline is: the Python commit, the snapshot hash and the
 * report's own hash, recorded by `sh tools/golden.sh --update`.
 *
 * The test reads the expected headline numbers from here instead of carrying
 * them in source: when the prototype ships a correction, `--update` moves the
 * commit and re-records the numbers, and nothing in this repository is edited
 * to make the port "fit".
 */
export function loadProvenance() {
  return JSON.parse(readFileSync(join(REPO, 'golden', 'provenance.json'), 'utf8'));
}

function isNum(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

const SKIP_KEYS = new Set(['tool_version']);

/** Deep-compare two JSON trees; returns a list of differences (empty = equal). */
export function diffJson(a, b, path = '$', out = [], rtol = 0, max = 20) {
  if (out.length >= max) return out;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) {
      out.push(`${path}: ${Array.isArray(a) ? 'array' : typeof a} vs ${Array.isArray(b) ? 'array' : typeof b}`);
      return out;
    }
    if (a.length !== b.length) out.push(`${path}: length ${a.length} vs ${b.length}`);
    for (let i = 0; i < Math.min(a.length, b.length); i += 1) diffJson(a[i], b[i], `${path}[${i}]`, out, rtol, max);
    return out;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    for (const k of ka) if (!(k in b)) out.push(`${path}.${k}: only in py`);
    for (const k of kb) if (!(k in a)) out.push(`${path}.${k}: only in js`);
    for (const k of ka) {
      if (k in b && !SKIP_KEYS.has(k)) diffJson(a[k], b[k], `${path}.${k}`, out, rtol, max);
    }
    return out;
  }
  if (isNum(a) && isNum(b)) {
    if (a === b) return out;
    const rel = Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b), 1);
    if (rel > rtol) out.push(`${path}: ${a} vs ${b} (rel ${rel.toExponential(2)})`);
    return out;
  }
  if (a !== b) out.push(`${path}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
  return out;
}

/** `human` numbers from the golden report, for the acceptance table. */
export function headlines(report) {
  const out = {};
  for (const m of report.monthly) {
    if (m.status === 'ok') out[m.pin] = m.quota_month;
  }
  return out;
}

/**
 * A-19 ⑫ (v0.9.2): a plain golden card has no `intervals_detail`, so the 统计
 * 明细 table is correctly absent (empty state). Tests that need to verify the
 * unchanged 6-column table and its exact-integer 合计 row use this helper to
 * attach ONE real interval to a monthly entry — the same shape `estimateForPage()`
 * adds — without touching the estimator or the golden report on disk.
 */
export function withDetail(report, pin) {
  const m = report.monthly.find((x) => x && x.pin === pin);
  if (!m) return report;
  m.intervals_detail = [{
    t0: '2026-12-05T22:00:00Z', t1: '2026-12-05T23:00:00Z',
    old_pct: 1, new_pct: 2, delta_pct: 1, model: 'k3.1-pro',
    tokens: 1_000_000, folded: m.quota_month, span_seconds: 3600,
  }];
  m.interval = { n: 1, sum_delta: 0.01, sum_tokens: 1_000_000 };
  return report;
}

/**
 * A-22 (v1.1.0): the KPI strip is three `stat` cells now, not one sentence in a
 * `stat-value`. Tests that used to read the single banner read these instead:
 * `kpi(html).accounts.value === '4'`, `.through.desc`, `.status.value`, …
 * `through` keeps a stable name whether the cell is fresh or stale (the stale
 * cell's own attribute is `through-stale`, so a test can tell them apart).
 */
export function kpi(html) {
  const out = {};
  const from = html.indexOf('id="kpi"');
  if (from < 0) return out;
  const block = html.slice(from);
  const re = /<div class="stat" data-kpi="([a-z-]+)">\s*<div class="stat-title[^"]*">([^<]*)<\/div>\s*<div class="stat-value[^"]*">([^<]*)<\/div>\s*<div class="stat-desc[^"]*">([^<]*)<\/div>/g;
  for (const m of block.matchAll(re)) {
    const key = m[1].startsWith('through') ? 'through' : m[1];
    out[key] = { title: m[2], value: m[3], desc: m[4], kind: m[1] };
  }
  return out;
}

/** The whole KPI strip as a reader sees it (tags out, spaces collapsed). */
export function kpiText(html) {
  const from = html.indexOf('id="kpi"');
  if (from < 0) return '';
  const end = html.indexOf('</header>', from);
  return html.slice(from, end < 0 ? html.length : end)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** What a reader actually sees in a chunk of markup. */
export function visible(html) {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** One compact no-number row (A-22 ④), by pin. */
export function noNumberRow(html, pin) {
  const id = `nodata-${String(pin).replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  const at = html.indexOf(`id="${id}"`);
  if (at < 0) return '';
  const start = html.lastIndexOf('<li', at);
  const end = html.indexOf('</li>', at);
  return html.slice(start, end < 0 ? html.length : end + 5);
}
