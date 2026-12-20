// From stored facts to the estimator's snapshot — the same document the Python
// prototype's `pull` writes, built from the local database instead of four
// endpoint bodies.
//
// Two things are copied from mqproto/snapshot.py on purpose, because the
// estimator depends on them:
//
// * attribution: a row names its account by `providerKeyId` (best), by
//   `providerAccount` label (a label match, therefore an inference), or, when
//   its provider has exactly one account, by that sole account. `pin_source`
//   records which, and the report's `attribution` block shows it.
// * the scrubbed quota window: numeric fields only (`used`, `remaining`,
//   `limit`, `unit`, `resets_at`, `aside`, `magpie_holds`). A prose field a
//   future magpie adds cannot leak into a report by default.
//
// Accounts are aliased `provider/acc-N`. A-28 / D-73 makes the mapping stable
// across account-set changes: the collector passes the persisted pin -> alias
// map (from `account_aliases`) into `Aliaser`; only the pre-A-28 seeding path
// and snapshot tests without a store still fall back to sorting the live list.
// The report, the page and any log line never carry a real key label.

import { parseTs, fmtTs, pyRound } from './time.js';
import { dataSinceText } from './epoch.js';
import { SCHEMA } from './version.js';

// D1 / C5: below this share of the requested period the pull is *degraded*, not
// refused (`coverage_short`, `complete` stays true: the journal may
// legitimately start later than the range). Same constant as mqproto/fetch.py.
const FEED_COVERAGE_MIN_FRACTION = 0.9;
import { rowFingerprint } from './fetch.js';

function intOrNull(v) {
  if (typeof v === 'boolean' || v === null || v === undefined) return null;
  if (typeof v === 'number') return Math.trunc(v);
  if (typeof v === 'string') {
    const n = Number.parseFloat(v);
    return Number.isFinite(n) ? Math.trunc(n) : null;
  }
  return null;
}

function numOrNull(v) {
  if (typeof v === 'boolean' || v === null || v === undefined) return null;
  return typeof v === 'number' ? v : null;
}

// the only legal values of a history point's `start_source` (D-13 / ADR-0002)
export const START_SOURCES = ['vendor_observed', 'vendor_deduced', 'derived_from_resets',
  'sliding_window'];

export class Aliaser {
  constructor(accounts, { aliases = null } = {}) {
    this.alias = new Map();
    this.accountByPin = new Map();
    this.byLabel = new Map();
    const mapping = aliases instanceof Map
      ? aliases
      : (aliases && typeof aliases === 'object' ? new Map(Object.entries(aliases)) : null);
    const ordered = [...accounts].sort((a, b) => {
      const pa = String(a.provider ?? '');
      const pb = String(b.provider ?? '');
      if (pa !== pb) return pa < pb ? -1 : 1;
      const ia = String(a.id ?? a.pin ?? '');
      const ib = String(b.id ?? b.pin ?? '');
      return ia < ib ? -1 : ia > ib ? 1 : 0;
    });
    const counters = new Map();
    if (mapping) {
      // A-28: a pin the map somehow misses still gets an unused number rather
      // than colliding with a persisted alias.
      for (const al of mapping.values()) {
        const m = /^(.*)\/acc-(\d+)$/.exec(String(al ?? ''));
        if (!m) continue;
        const n = Number(m[2]);
        if (n > (counters.get(m[1]) || 0)) counters.set(m[1], n);
      }
    }
    for (const a of ordered) {
      const pin = a.pin;
      if (!pin) continue;
      const prov = String(a.provider ?? '');
      let alias;
      if (mapping && mapping.has(pin)) {
        alias = mapping.get(pin);
      } else {
        const n = (counters.get(prov) || 0) + 1;
        counters.set(prov, n);
        alias = `${prov}/acc-${n}`;
      }
      this.alias.set(pin, alias);
      this.accountByPin.set(pin, a);
      const label = a.label;
      if (typeof label === 'string' && label) {
        const key = `${prov}\u0000${label.toLowerCase()}`;
        if (!this.byLabel.has(key)) this.byLabel.set(key, []);
        this.byLabel.get(key).push(pin);
      }
    }
    this.byId = new Map();
    for (const a of accounts) {
      if (a.id && a.pin) this.byId.set(`${String(a.provider ?? '')}\u0000${String(a.id)}`, a.pin);
    }
    this.perProvider = new Map();
    for (const a of accounts) {
      if (!a.pin) continue;
      const prov = String(a.provider ?? '');
      if (!this.perProvider.has(prov)) this.perProvider.set(prov, []);
      this.perProvider.get(prov).push(a.pin);
    }
  }

  forPin(pin) {
    return pin ? (this.alias.get(pin) ?? null) : null;
  }

  pinForLabel(provider, label) {
    if (!label) return [null, 'none'];
    const pins = this.byLabel.get(`${provider}\u0000${String(label).toLowerCase()}`) || [];
    if (pins.length === 1) {
      const a = this.accountByPin.get(pins[0]);
      return [pins[0], a && a.label === label ? 'exact' : 'casefold'];
    }
    if (pins.length > 1) {
      const exact = pins.filter((p) => this.accountByPin.get(p)?.label === label);
      return exact.length === 1 ? [exact[0], 'exact'] : [null, 'ambiguous'];
    }
    return [null, 'none'];
  }
}

export function scrubQuotaWindow(w) {
  const out = {
    name: w.name ?? null,
    used: numOrNull(w.used),
    remaining: numOrNull(w.remaining),
    limit: numOrNull(w.limit),
    unit: typeof w.unit === 'string' ? w.unit : null,
    resets_at: fmtTs(parseTs(w.resetsAt ?? w.resets_at)),
    aside: Boolean(w.aside),
    holds_why: typeof w.holdsWhy === 'string' ? w.holdsWhy : null,
  };
  if (numOrNull(w.amount) !== null) out.amount = w.amount;
  const h = w.holds;
  if (h && typeof h === 'object') {
    out.magpie_holds = {
      tokens: intOrNull(h.tokens),
      used: numOrNull(h.used),
      cost: numOrNull(h.cost),
      priced: Boolean(h.priced),
      since: fmtTs(parseTs(h.since)),
    };
  }
  return out;
}

/** One raw usage row -> the snapshot's projected row plus its attribution. */
export function projectRow(raw, aliaser, provider, pinSource) {
  const issues = [];
  const t = parseTs(raw.t);
  if (t === null) issues.push('row_bad_t');
  const row = {
    t: fmtTs(t),
    provider: provider ?? raw.provider ?? null,
    pin: aliaser.forPin(raw.pin) || null,
    pin_source: pinSource,
    model: raw.model ?? null,
  };
  for (const k of ['in', 'out', 'cache_read', 'cache_write', 'reasoning']) {
    const v = intOrNull(raw[k]);
    if (v === null && raw[k] !== null && raw[k] !== undefined) issues.push(`row_bad_${k}`);
    row[k] = v;
  }
  const st = intOrNull(raw.status);
  if (st === null) issues.push('row_bad_status');
  row.status = st;
  row.access = typeof raw.access === 'string' && /^[a-z0-9._-]{1,32}$/.test(raw.access) ? raw.access : null;
  row.agent = typeof raw.agent === 'string' && /^[a-z0-9._-]{1,32}$/.test(raw.agent) ? raw.agent : 'other';
  row.k = rowFingerprint(raw);
  return [row, issues];
}

/** Attribute one raw row to a pin: key id, then label, then the sole account. */
export function attribute(raw, aliaser) {
  const provider = raw.provider;
  const pk = raw.providerKeyId;
  const pa = raw.providerAccount;
  let pin = null;
  let source = 'none';
  if (pk) {
    pin = aliaser.byId.get(`${String(provider ?? '')}\u0000${String(pk)}`) || null;
    source = pin ? 'key_id' : 'none';
  }
  if (!pin && pa) {
    const [found] = aliaser.pinForLabel(String(provider ?? ''), String(pa));
    pin = found;
    if (pin) source = 'label';
  }
  if (!pin) {
    const sole = aliaser.perProvider.get(String(provider ?? '')) || [];
    if (sole.length === 1) {
      pin = sole[0];
      source = 'sole';
    }
  }
  return [pin, source];
}

function addDiag(out, code, level = 'info', extra = {}) {
  out.push({ code, level, ...extra });
}

/**
 * Build the snapshot the estimator eats from the store's facts.
 *
 * `request.reconciled_by = "feed"` is not a shortcut: the usage rows were read
 * from the keyset change feed by `collect.js`, and the estimator accepts that
 * evidence instead of a row count (D-12). If the collector fell back to offset
 * pages, it says so and the counts reconcile the old way.
 */
export function buildSnapshot(store, {
  collectedAtUs, gateway = {}, requestRange = {}, rowStats = null,
  historyDays = 45, accountsRaw = null, diags = null, cfg = null,
  // SPEC A-11 / D-49: the data epoch. Rows and readings older than this are not
  // part of any batch. The window/period the collector asked for starts here too
  // (`collect.js`), so the counts still reconcile: the pull's `total` describes
  // the same era the snapshot holds.
  dataSinceUs = null,
} = {}) {
  const accountsStored = store.accounts();
  const allCards = store.cardsForEstimate();
  // SPEC A-11 / D-49: a quota card is a reading of "how much is used" at
  // `read_at`, so a card read before the epoch is pre-epoch evidence. It is kept
  // in the table (nothing is deleted) and left out of the snapshot until the
  // next read arrives — which, with sustained live on, is one cadence away.
  const cardsDropped = [];
  const cards = dataSinceUs === null || dataSinceUs === undefined
    ? allCards : allCards.filter((c) => {
      const readAt = parseTs(c.read_at);
      if (readAt === null || readAt >= Number(dataSinceUs)) return true;
      if (c.pin) cardsDropped.push(c.pin);
      return false;
    });
  // what each era holds, counted from the store: the epoch block's audit
  const epochCounts = dataSinceUs === null || dataSinceUs === undefined
    ? null : store.epochCounts(dataSinceUs);
  const accountsOut = accountsStored.map((a) => ({
    pin: a.pin,
    provider: a.provider ?? null,
    kind: a.kind ?? null,
    on: Boolean(a.on_),
    plan: a.plan ?? null,
    label_alias: a.label_alias ?? (a.pin ? a.pin.split('/').pop() : null),
    // A-24 / D-69: the stored display name rides along, display-only. It is
    // NOT used by any estimator, and the pure converter (`estimate()`, the
    // golden path) does not copy it into its own `accounts` output — the
    // reference shape stays byte-identical. It also never enters diagnostics,
    // meta or any log line: the card header is its only destination.
    display_name: a.display_name ?? null,
  })).sort((x, y) => (x.pin < y.pin ? -1 : x.pin > y.pin ? 1 : 0));
  const accountsForCards = new Set(accountsOut.map((a) => a.pin));
  const diagnostics = diags ? [...diags] : [];
  if (accountsRaw) {
    addDiag(diagnostics, 'accounts_seen', 'info', { count: accountsRaw.length });
  }
  const cardPins = new Set(cards.map((c) => c.pin));
  for (const pin of [...accountsForCards].sort()) {
    if (!cardPins.has(pin)) addDiag(diagnostics, 'account_without_quota_card', 'info', { pin });
  }

  const quotas = [];
  for (const card of cards) {
    if (!card.pin) continue;
    quotas.push({
      pin: card.pin, provider: card.provider, kind: card.kind, plan: card.plan,
      read_at: card.read_at, error: card.error, join: card.join,
      windows: card.windows || [],
    });
  }

  // D-42: the pull's own evidence, kept beside the rows it wrote (see
  // store.setPullStats). It is read *before* the rows because the certified
  // window decides which rows the snapshot may speak for: an accumulating store
  // holds rows from many pulls, and only those inside the window whose count the
  // gateway gave can reconcile with that count.
  const stats = rowStats || store.pullStats() || {};
  const win = stats.window
    && Number.isFinite(Number(stats.window.from_us)) && Number.isFinite(Number(stats.window.to_us))
    ? stats.window : null;
  const rows = store.rowsForEstimate({ ...(win
    ? { fromUs: Number(win.from_us), toUs: Number(win.to_us) } : {}), epochUs: dataSinceUs });
  // B-1 (v0.5.3): the certified window is asked for in whole minutes, so when it
  // starts at the epoch its floored start sits a few seconds *before* it, and the
  // gateway's `total_reported` counts the rows in that sliver. They are in the
  // store and in the count but not in `rows` (the era filter). Counting them here
  // is what closes the equation instead of leaving a permanent 2-3 row gap that
  // suppressed every number on the page.
  const windowCounts = win && store.windowRowCounts
    ? store.windowRowCounts(Number(win.from_us), Number(win.to_us), dataSinceUs)
    : null;
  const excludedBeforeEpoch = windowCounts === null
    ? null : Math.max(0, windowCounts.in_window - rows.length);
  const history = store.historyForEstimate(cfg, { epochUs: dataSinceUs }).map((h) => ({
    pin: h.pin,
    provider: h.provider,
    join: h.join,
    lines: h.lines.map((line) => ({
      name: line.name,
      points: line.points.map((p) => ({
        at: fmtTs(p.at), left: p.left,
        start: fmtTs(p.start), resets_at: fmtTs(p.resets_at),
        // D-13: the estimator must see whether this point's start was arithmetic
        // or whether the window slides with the clock
        start_source: START_SOURCES.includes(p.start_source) ? p.start_source : null,
        // D-57 (v0.5.7): read provenance, so v2 can price intervals from live
        // (?kept=0) readings only. v1 ignores it; the golden snapshot is a file.
        source: p.source === 'live' || p.source === 'poll' || p.source === 'vendor_history'
          ? p.source : null,
      })),
    })),
  }));

  const rowTimes = rows.map((r) => parseTs(r.t)).filter((t) => t !== null);
  let rowsMin = null;
  let rowsMax = null;
  for (const t of rowTimes) {
    if (rowsMin === null || t < rowsMin) rowsMin = t;
    if (rowsMax === null || t > rowsMax) rowsMax = t;
  }

  // D1 / C5: a keyset pull on a gateway that reports no `total` has only the
  // cursor as completeness evidence. The keyset feed has no period to compare
  // against, so the honest comparator is the range the report will claim: do
  // the rows we hold span it? A journal that stops three days into a thirty-day
  // range is a prefix whatever the cursor says.
  const rangeFrom = parseTs(requestRange.from) ?? rowsMin;
  const rangeTo = parseTs(requestRange.to) ?? collectedAtUs;
  // A feed snapshot is built from a *cumulative* store, so the rows it can
  // speak for are the ones it holds, not the last increment's count. The pull's
  // own increment stays visible as `rows_fetched`.
  // same fail-closed direction as `pagination` above: only a pull that actually
  // read the change feed may be treated as one
  const feedMode = (stats.reconciled_by
    || ((stats.pagination || 'offset') === 'keyset' ? 'feed' : 'delivered')) === 'feed';
  const rowsRead = feedMode ? rows.length
    : (Number.isFinite(stats.rows_unique_before_period) ? stats.rows_unique_before_period
      : (Number.isFinite(stats.rows_read_before_period) ? stats.rows_read_before_period : rows.length));
  const cov = periodCoverage(rows, rangeFrom, rangeTo, rowsRead);
  const tombstonesSeen = Number.isFinite(stats.tombstone_count)
    ? stats.tombstone_count
    : (stats.deleted ?? 0) + (stats.deleted_unseen ?? 0);
  let completeness = null;
  let coverageShort = false;
  if (stats.total !== null && stats.total !== undefined) {
    completeness = 'count+coverage';
  } else if (cov.covered_fraction === null) {
    // nothing to measure: an empty answer over a real period is allowed, but it
    // is *not* evidence of completeness
    completeness = 'cursor_only';
  } else if (cov.covered_fraction >= FEED_COVERAGE_MIN_FRACTION) {
    completeness = 'cursor+coverage';
  } else {
    completeness = 'cursor_only_coverage_short';
    // degraded, not refused: the journal may legitimately start later than the
    // range, so `complete` stays true and the estimator refuses to call the
    // snapshot verified
    coverageShort = true;
  }
  return {
    schema: SCHEMA,
    collected_at: fmtTs(collectedAtUs),
    source: { base: gateway.base || null, version: gateway.version ?? null, name: gateway.name ?? null },
    request: {
      range: { from: requestRange.from ?? fmtTs(rowsMin), to: requestRange.to ?? fmtTs(collectedAtUs) },
      page_limit: stats.limit ?? null,
      pages: stats.pages ?? null,
      // D-28 / A-3: the missing case fails open to `offset`, never to `keyset`.
      // A default that names the unaudited mode claims an evidence trail the
      // pull may not have (`keyset` needs no `total` to reconcile against).
      pagination: stats.pagination || 'offset',
      reconciled_by: stats.reconciled_by
        || ((stats.pagination || 'offset') === 'keyset' ? 'feed' : 'delivered'),
      feed_end_reached: Boolean(stats.cursor_end_reached),
      feed_tombstones: stats.deleted ?? 0,
      // C5: a tombstone for a row never delivered changes nothing, but it is
      // counted so the reconciliation can explain a gap
      feed_tombstones_unseen: stats.deleted_unseen ?? null,
      mode_chosen: stats.mode_chosen ?? null,
      feed_probe: stats.feed_probe ?? null,
      period_echoed: stats.period_echoed ?? null,
      period_source: stats.period_source ?? null,
      // R2/D1: for a feed snapshot this is the row set the snapshot holds (the
      // store is cumulative); an offset pull keeps its own count. A store
      // written before v0.2.3 recorded the old name only.
      // F1: an offset pull writes its distinct-row count too (mqproto/fetch.py
      // `usage_rows` sets it from rows_kept), so an offset snapshot is not left
      // with a null where the evidence belongs.
      rows_unique_before_period: feedMode ? rows.length
        : (stats.rows_unique_before_period ?? stats.rows_read_before_period
          ?? stats.rows_kept ?? rows.length),
      // deprecated alias, same value, kept for one schema version (D-22)
      rows_read_before_period: feedMode ? rows.length
        : (stats.rows_unique_before_period ?? stats.rows_read_before_period
          ?? stats.rows_kept ?? rows.length),
      rows_outside_period: stats.rows_outside_period ?? null,
      count_corroborated: stats.count_corroborated ?? null,
      // D1: what completeness rests on when the gateway reports no total, and
      // how much of the requested period the rows actually span
      period_coverage: cov,
      completeness_evidence: completeness,
      tombstones_seen: tombstonesSeen,
      coverage_short: coverageShort,
      // D-42: with a certified window, the count that reconciles is the one the
      // gateway gave for *that window*, not for the last increment.
      total_reported: win ? (win.total_reported ?? null) : (stats.total ?? null),
      rows_fetched: stats.rows_fetched ?? rows.length,
      rows_kept: rows.length,
      // D-42: the audit trail of the increment — which kind of read this was,
      // where it stopped, and whether the window's count agreed with the store.
      window: win ? {
        from: win.from ?? null,
        to: win.to ?? null,
        kind: win.kind ?? null,
        why: win.why ?? null,
        resumed: Boolean(win.resumed),
        total_reported: win.total_reported ?? null,
        rows_in_store: win.rows_in_store ?? null,
        gap: win.gap ?? null,
        reconciled: Boolean(win.reconciled),
        // B-1 (v0.5.3): the counted rows the epoch set aside, and the ones the
        // estimate used — `total_reported = rows_used_in_era +
        // excluded_before_epoch` is the equation the page prints
        rows_used_in_era: win.rows_used_in_era ?? null,
        excluded_before_epoch: win.excluded_before_epoch ?? null,
        edge_before_epoch_seconds: win.edge_before_epoch_seconds ?? null,
        // B-2 (v0.5.3): non-null when the log could not reach the window end
        tail_short: win.tail_short ?? null,
        // set when a partial tail kept the previous certificate: the numbers are
        // still the certified ones, the window end simply did not move
        fallback: win.fallback ?? null,
        read: win.read ?? null,
      } : null,
      // B-1 (v0.5.3): what the epoch set aside *inside the certified window*, in
      // the estimator's own terms. The reconciliation equation is
      // `rows_kept + excluded_before_epoch (+ deduped) == total_reported`.
      rows_in_window: windowCounts === null ? null : windowCounts.in_window,
      excluded_before_epoch: excludedBeforeEpoch,
      // SPEC A-3 stays satisfied for the *pull*: `segment_reconciled_by` is how
      // the pages of this run reconciled among themselves, and it is recorded
      // beside the window's answer instead of replacing it.
      segment_reconciled_by: stats.segment_reconciled_by ?? null,
      // D-44 #1: `tail` was 0.4.6's name for this read; the ruling names the
      // value `incremental`, so the snapshot accepts both spellings for old
      // stores and writes the new one.
      incremental: Boolean(win && (win.kind === 'incremental' || win.kind === 'tail')),
      rows_deduped: stats.deduped ?? 0,
      dup_same_page: stats.dup_same_page ?? 0,
      dup_cross_page: stats.dup_cross_page ?? 0,
      rows_min_t: fmtTs(rowsMin),
      rows_max_t: fmtTs(rowsMax),
      head_gap_seconds: requestRange.head_gap_seconds ?? null,
      tail_gap_seconds: requestRange.tail_gap_seconds ?? null,
      // T1: the zone a naive `period` is written in. `null` when unknown — the
      // old literal 'UTC' claimed a zone nobody had established.
      tz: requestRange.tz ?? null,
      // A-11 / D-49: what the epoch filter set aside. `rows_before/after` and
      // `samples_before/after` are raw counts from the store (the same basis on
      // both sides), so a reader can see how much of the history is outside the
      // era instead of having to trust that it was ignored.
      epoch: epochCounts ? {
        start: dataSinceText(dataSinceUs),
        // in_store / in_era / used, in that order: how much exists, how much is
        // in the era, and how much this snapshot read (A-11)
        rows_in_store: epochCounts.rows_in_store,
        rows_in_era: epochCounts.rows_in_era,
        rows_used: rows.length,
        samples_in_store: epochCounts.samples_in_store,
        samples_in_era: epochCounts.samples_in_era,
        cards_in_store: epochCounts.cards_in_store,
        cards_in_era: epochCounts.cards_in_era,
        cards_used: cards.length,
        cards_dropped: cardsDropped.slice().sort(),
      } : null,
      period: requestRange.period ?? null,
      // the proto side parses the period back and can cross-check it against
      // `range`; this side derives the period from the range, so it has no
      // second account to check and says so instead of inventing one
      period_bounds: requestRange.period_bounds ?? null,
      rows_by_pin_source: countBy(rows, 'pin_source'),
      history_days: historyDays,
    },
    accounts: accountsOut,
    quotas,
    history,
    rows,
    diagnostics,
  };
}

/**
 * How much of the requested period do the rows we hold actually span? (D1)
 *
 * Same shape as mqproto/fetch.py `_period_coverage`. On a gateway that reports
 * no `total` the cursor is the only completeness evidence there is, and "we
 * reached the end of the journal" is not the same claim as "the journal covers
 * the range".
 */
function periodCoverage(rows, lo, hi, rowsRead) {
  const times = rows.map((r) => (Number.isFinite(r.t_us) ? r.t_us : parseTs(r.t)))
    .filter((t) => t !== null && t !== undefined);
  const out = {
    period_from: lo === null || lo === undefined ? null : fmtTs(lo),
    period_to: hi === null || hi === undefined ? null : fmtTs(hi),
    rows_read: rowsRead,
    rows_in_period: rows.length,
    rows_from: null,
    rows_to: null,
    edge_gap_from_seconds: null,
    edge_gap_to_seconds: null,
    covered_fraction: null,
  };
  if (!times.length || lo === null || lo === undefined || hi === null || hi === undefined) {
    return out;
  }
  let first = times[0];
  let last = times[0];
  for (const t of times) {
    if (t < first) first = t;
    if (t > last) last = t;
  }
  out.rows_from = fmtTs(first);
  out.rows_to = fmtTs(last);
  out.edge_gap_from_seconds = pyRound((first - lo) / 1e6, 3);
  out.edge_gap_to_seconds = pyRound((hi - last) / 1e6, 3);
  const span = (hi - lo) / 1e6;
  if (span > 0) {
    out.covered_fraction = pyRound(Math.max(0.0, Math.min(1.0, (last - first) / 1e6 / span)), 6);
  }
  return out;
}

function countBy(rows, key) {
  const out = {};
  for (const r of rows) {
    const k = r[key] || 'none';
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

/** Raw `/magpie/accounts` entries -> the aliased accounts the store keeps. */
export function aliasAccounts(accountsRaw, aliasMap = null) {
  const aliaser = new Aliaser(accountsRaw, aliasMap ? { aliases: aliasMap } : {});
  return accountsRaw.map((a) => ({
    pin: aliaser.alias.get(a.pin),
    provider: a.provider ?? null,
    kind: a.kind ?? null,
    on: Boolean(a.on),
    plan: typeof a.plan === 'string' ? a.plan : null,
    label_alias: aliaser.alias.get(a.pin) ? aliaser.alias.get(a.pin).split('/').pop() : null,
    // A-24 / D-69: the real account name, shown on the card. Only a
    // conversational account has one; a key account's `label` IS the masked
    // key, and the old rule ("no key label in report/page/log") still holds,
    // so `kind === 'key'` is null even when `label` is present. No `user` on
    // an account falls back to `label`; neither is null.
    display_name: a.kind === 'account'
      ? (typeof a.user === 'string' && a.user ? a.user
        : (typeof a.label === 'string' && a.label ? a.label : null))
      : null,
  })).filter((a) => a.pin);
}
