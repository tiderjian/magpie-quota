// How old the data is — said out loud (SPEC D-42 #4).
//
// Why this is a module and not a sentence in the page: the production gateway
// failed to collect for five hours (ADR-0002 §4.25) and the panel kept showing
// numbers, so a reader concluded "the accounts cannot be estimated" when the
// truth was "nobody has read the ledger since 10:15Z". Age is a *fact about the
// data*, computed in one place and reported by `/health`, `/summary` and the
// panel's first line alike — three renderings of one decision, never three
// thresholds.
//
// The two numbers are runtime defaults, not estimator knobs (SPEC A-6: a key
// nothing reads is a lie, so both are read here):
//   * `fresh_within_seconds` (900) — the pull interval: on schedule;
//   * `stale_after_seconds` (1800)  — two missed cycles: the data is not fresh,
//     and every surface has to say so.

import { fmtTs } from './time.js';
import { RUNTIME_DEFAULTS } from './config.js';

export const FRESHNESS_STATES = Object.freeze(['fresh', 'lagging', 'stale', 'empty']);

/** `3 分钟前` / `不到 1 分钟` — the phrase layers 1 and 2 are allowed to use. */
export function ageTextZh(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(Number(seconds))) return '时间未知';
  const s = Math.max(0, Math.round(Number(seconds)));
  if (s < 60) return '不到 1 分钟前';
  const m = Math.round(s / 60);
  if (m < 120) return `${m} 分钟前`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} 小时前`;
  return `${Math.round(h / 24)} 天前`;
}

/**
 * The data's age, its state, and the sentence that goes with it.
 *
 * `data_through` is the newest usage row the store holds — not the report's
 * build time. Those two were the same thing on the panel before v0.4.6, which is
 * exactly how five hours of dead collection looked like a fresh page.
 */
export function dataFreshness({
  store = null, nowMs = Date.now(), collector = null, pending = null,
} = {}) {
  const conf = RUNTIME_DEFAULTS.freshness;
  const freshWithin = Number(conf.fresh_within_seconds);
  const staleAfter = Number(conf.stale_after_seconds);
  const throughUs = store && typeof store.latestRowTimeUs === 'function'
    ? store.latestRowTimeUs() : null;
  const through = throughUs === null ? null : fmtTs(throughUs);
  const ageSeconds = throughUs === null ? null
    : Math.max(0, Math.round((nowMs * 1000 - throughUs) / 1e6));
  let state = 'empty';
  if (throughUs !== null) {
    if (ageSeconds <= freshWithin) state = 'fresh';
    else if (ageSeconds <= staleAfter) state = 'lagging';
    else state = 'stale';
  }
  const window = collector && collector.lastWindow ? collector.lastWindow : null;
  const resume = pending || (store && typeof store.getPending === 'function'
    ? store.getPending() : null);
  const rows = store && typeof store.rowCount === 'function' ? store.rowCount() : null;
  const sentence = state === 'empty'
    ? '还没有采到任何用量行'
    : `数据停在 ${through}（${ageTextZh(ageSeconds)}）${state === 'stale' ? ' · 数据不新' : ''}`;
  return {
    data_through: through,
    data_through_us: throughUs,
    age_seconds: ageSeconds,
    age_text: ageTextZh(ageSeconds),
    state,
    stale: state === 'stale',
    fresh_within_seconds: freshWithin,
    stale_after_seconds: staleAfter,
    sentence,
    rows_in_store: rows,
    // what the last pull certified: the window whose count it reconciled
    window: window ? {
      from: window.from, to: window.to, kind: window.kind, why: window.why ?? null,
      total_reported: window.total_reported ?? null,
      rows_in_store: window.rows_in_store ?? null,
      gap: window.gap ?? null,
      reconciled: Boolean(window.reconciled),
      // B-1/B-2 (v0.5.3): the epoch's share of the counted rows, and the log's
      // own lag — two facts that used to be invisible (one suppressed the page,
      // the other failed the cycle)
      excluded_before_epoch: window.excluded_before_epoch ?? null,
      tail_short: window.tail_short ?? null,
      read: window.read ? {
        pages: window.read.pages, allowance: window.read.adaptive?.allowance ?? null,
        hard_pages: window.read.adaptive?.hard_pages ?? null,
        rows_fetched: window.read.rows_fetched ?? null,
        partial: Boolean(window.read.partial),
        truncated_reason: window.read.truncated_reason ?? null,
      } : null,
    } : null,
    // a half-finished assembly: "this is still catching up, from offset N"
    resume: resume ? {
      period: resume.period ?? null,
      next_offset: resume.next_offset ?? null,
      rows_kept: resume.rows_kept ?? null,
      total: resume.total ?? null,
      reason: resume.reason ?? null,
    } : null,
    note: 'age is measured from the newest usage row in the store, not from when the '
      + 'report was built',
  };
}
